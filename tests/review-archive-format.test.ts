import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'

import { diagnostics } from '../src/logging/diagnostics'
import { withGitSession } from '../src/platform/git/isolated-git'
import { ARCHIVE_THREAD_MAX_MESSAGES, archiveBytes, messageFile, threadFile, tombstoneFile, validateArchiveFile, type ArchivedMessage, type ArchivedThread } from '../src/platform/reviews/archive-format'
import { archiveCommitViolations, createArchiveCommit, writeArchiveBlobs } from '../src/platform/reviews/archive-git'
import { DECISION_BINDS_MAX } from '../src/platform/reviews/decision-binding'
import { IMPACT_ARCHIVE_OVERHEAD_BYTES, IMPACT_VIA_MAX, impactArchiveBytes, impactThreadBudget, impactThreadJson, parseImpactThreadData, splitImpactListing, type ImpactListedNode, type ImpactThreadData } from '../src/platform/reviews/impact-threads'
import { REVIEW_MENTION_MAX, REVIEW_MENTION_STORED_MAX } from '../src/platform/reviews/mentions'
import { REVIEW_ARCHIVE_COMMIT_MAX_BYTES, REVIEW_MESSAGE_MAX_LENGTH } from '../src/platform/reviews/threads'
import { applySettingsChange, REVIEW_ARCHIVE_SETTING_LIMITS, reviewArchiveSettingsOf, validateWorkspaceSettings } from '../src/platform/workspace/settings'
import { archiveDue, createReviewArchiver, latestArchiveSlot, packArchiveCommits } from '../src/server/projects/review-archive'
import { currentManifest } from './support/workspace-layout'
import { git, initGit } from './support/git'

// 歸檔檔案的格式和強制檢查（P1-11；27 §4 第 5 點、20 §2，D74、D99）：大小上限的數值讓每個檔案都放得進一個 commit；schema 驗證
// 嚴格（同一份內容只有一種寫法）；強制檢查照 commit 實際的內容擋住修改、刪除、歸檔路徑以外的檔案和驗不過的檔案。

const THREAD = '01936b3e-7d2a-7c4e-8f00-0000000000d1'
const MESSAGE = '01936b3e-7d2a-7c4e-8f00-0000000000d2'
const TOMBSTONE = '01936b3e-7d2a-7c4e-8f00-0000000000d3'
const AUTHOR = { accountId: 'acc-1', displayName: '王小明', via: '', tokenName: null, agent: false } as const
const AT = '2026-12-04T03:00:00.000Z'

function message(overrides: Partial<ArchivedMessage> = {}): ArchivedMessage {
	return { format: 1, thread: THREAD, position: 0, id: MESSAGE, kind: 'comment', body: '上限要再確認', state: null, blocking: null, author: AUTHOR, seen: { changeSetId: null, branch: 'main', commit: 'a'.repeat(40), writeSequence: null, anchor: 'present', digest: `sha256:${'b'.repeat(64)}` }, createdAt: AT, editedAt: null, withdrawnAt: null, redactedAt: null, mentions: [], ...overrides }
}

function thread(overrides: Partial<ArchivedThread> = {}): ArchivedThread {
	return { format: 1, id: THREAD, kind: 'review', anchorKind: 'node', anchorId: 'rule-1', anchorNodeKind: 'rule', state: 'resolved', blocking: true, changeSetId: null, openedBranch: 'main', openedBy: { accountId: 'acc-1', via: '', agent: false }, messageCount: 1, createdAt: AT, updatedAt: AT, closedAt: AT, closedBy: 'acc-2', decision: { body: '維持 50 個', author: AUTHOR, seen: null, recordedAt: AT, editedAt: null, redactedAt: null }, ...overrides }
}

describe('review archive files (P1-11)', () => {
	it('fits the largest possible message file into a commit at least eight times (D74: per-message and per-archive limits)', () => {
		// 最壞的情況：每個字元都要寫成 `\u00XX`（6 個位元組）。
		const worst = messageFile(message({ body: '\u0001'.repeat(REVIEW_MESSAGE_MAX_LENGTH) }))
		expect(worst.bytes.length).toBeLessThan(REVIEW_ARCHIVE_COMMIT_MAX_BYTES / 8)
		expect(validateArchiveFile(worst.path, worst.bytes).ok).toBe(true)
		// 比上限多一個字元就驗不過。
		const over = archiveBytes({ ...JSON.parse(worst.bytes.toString('utf8')), body: 'x'.repeat(REVIEW_MESSAGE_MAX_LENGTH + 1) })
		expect(validateArchiveFile(worst.path, over).ok).toBe(false)
	})

	// P1-12：mention 是訊息內容，跟著訊息歸檔（送出當時的名稱、依 mention 的順序）；沒有 mention 時不寫這個欄位。
	it('archives mentions with their sent-time names, only when there are any, never on withdrawn messages (P1-12)', () => {
		const mentions = [{ kind: 'account' as const, id: 'acc-2', name: '林小美' }, { kind: 'role' as const, id: 'role-1', name: 'QA' }]
		const file = messageFile(message({ mentions }))
		expect(JSON.parse(file.bytes.toString('utf8')).mentions).toEqual([{ accountId: 'acc-2', name: '林小美' }, { name: 'QA', roleId: 'role-1' }])
		const parsed = validateArchiveFile(file.path, file.bytes)
		expect(parsed.ok && parsed.file.kind === 'message' ? parsed.file.message.mentions : undefined).toEqual(mentions)
		expect(JSON.parse(messageFile(message()).bytes.toString('utf8'))).not.toHaveProperty('mentions')
		expect(JSON.parse(messageFile(message({ mentions, body: null, withdrawnAt: AT })).bytes.toString('utf8'))).not.toHaveProperty('mentions')
		// 歸檔前標記刪除的訊息（D297）：只留已刪除、誰刪的和時間，mention 也不寫。
		expect(JSON.parse(messageFile(message({ mentions, body: null, redactedAt: AT })).bytes.toString('utf8'))).not.toHaveProperty('mentions')
		const redacted = JSON.parse(messageFile(message({ body: null, redactedAt: AT })).bytes.toString('utf8')) as Record<string, unknown>
		expect(redacted).toMatchObject({ redacted: true })
		const good = JSON.parse(file.bytes.toString('utf8')) as Record<string, unknown>
		const withdrawn = JSON.parse(messageFile(message({ body: null, withdrawnAt: AT })).bytes.toString('utf8')) as Record<string, unknown>
		const bad = (value: unknown) => validateArchiveFile(file.path, archiveBytes(value)).ok
		// 空的、撤回的訊息帶 mention、重複、兩種都寫、名稱太長、超過上限、不認得的欄位。
		for (const value of [
			{ ...good, mentions: [] },
			{ ...withdrawn, mentions: good.mentions },
			{ ...redacted, mentions: good.mentions },
			{ ...good, mentions: [{ accountId: 'acc-2', name: 'a' }, { accountId: 'acc-2', name: 'b' }] },
			{ ...good, mentions: [{ accountId: 'acc-2', roleId: 'role-1', name: 'a' }] },
			{ ...good, mentions: [{ roleId: 'role-1', name: 'x'.repeat(101) }] },
			{ ...good, mentions: [{ roleId: 'role-1', name: '😀'.repeat(101) }] },
			{ ...good, mentions: [{ roleId: 'role-1', name: 'a\u0007b' }] },
			{ ...good, mentions: Array.from({ length: REVIEW_MENTION_STORED_MAX + 1 }, (_, index) => ({ roleId: `r${index}`, name: 'r' })) },
			{ ...good, mentions: [{ roleId: 'role-1' }] },
		]) expect(bad(value), JSON.stringify(value.mentions).slice(0, 80)).toBe(false)
		// 名稱照 code point 算，和顯示名稱的上限相同：100 個 emoji（UTF-16 是 200 個單位）照樣驗得過（審查發現：照 UTF-16 算會讓留言串
		// 永遠無法歸檔）。
		const astral = messageFile(message({ mentions: [{ kind: 'account', id: 'acc-2', name: '😀'.repeat(100) }] }))
		expect(validateArchiveFile(astral.path, astral.bytes).ok).toBe(true)
		// 帶滿 mention 的最大訊息（內文最壞的跳脫寫法、名稱每個字元 4 個位元組）仍然放得進一個 commit 至少四次。
		const worst = messageFile(message({ body: '\u0001'.repeat(REVIEW_MESSAGE_MAX_LENGTH), mentions: Array.from({ length: REVIEW_MENTION_MAX }, (_, index) => ({ kind: 'role' as const, id: `${index}`.padStart(100, '\u0001'), name: '😀'.repeat(100) })) }))
		expect(validateArchiveFile(worst.path, worst.bytes).ok).toBe(true)
		expect(worst.bytes.length).toBeLessThan(REVIEW_ARCHIVE_COMMIT_MAX_BYTES / 4)
	})

	it('round-trips threads, messages and tombstones and validates them strictly', () => {
		for (const file of [threadFile(thread()), messageFile(message()), messageFile(message({ position: 1, body: null, withdrawnAt: AT })), tombstoneFile({ format: 1, id: TOMBSTONE, thread: THREAD, target: { message: 0 }, author: AUTHOR, createdAt: AT })]) {
			const checked = validateArchiveFile(file.path, file.bytes)
			expect(checked.ok, file.path).toBe(true)
		}
		const parsed = validateArchiveFile(`reviews/${THREAD}/messages/1.json`, messageFile(message({ position: 1, body: null, withdrawnAt: AT })).bytes)
		expect(parsed.ok && parsed.file.kind === 'message' ? parsed.file.message : undefined).toMatchObject({ body: null, withdrawnAt: AT })
		const bad = (path: string, value: unknown) => validateArchiveFile(path, archiveBytes(value))
		const good = JSON.parse(threadFile(thread()).bytes.toString('utf8')) as Record<string, unknown>
		// 不認得的欄位、和路徑不一致的 ID、dismiss 帶 Decision、不是定案的狀態、不是規範寫法的位元組、不是歸檔路徑。
		expect(bad(`reviews/${THREAD}/thread.json`, { ...good, extra: 1 }).ok).toBe(false)
		expect(bad(`reviews/${MESSAGE}/thread.json`, good).ok).toBe(false)
		expect(bad(`reviews/${THREAD}/thread.json`, { ...good, state: 'dismissed' }).ok).toBe(false)
		expect(bad(`reviews/${THREAD}/thread.json`, { ...good, state: 'open', decision: null }).ok).toBe(false)
		expect(validateArchiveFile(`reviews/${THREAD}/thread.json`, Buffer.from(JSON.stringify(good))).ok).toBe(false)
		expect(validateArchiveFile(`reviews/${THREAD}/notes.json`, threadFile(thread()).bytes).ok).toBe(false)
		expect(bad(`reviews/${THREAD}/messages/0.json`, { ...JSON.parse(messageFile(message()).bytes.toString('utf8')), position: 3 }).ok).toBe(false)
	})

	// P1-14（審查的裁定 3）：清單照歸檔 commit 的上限拆成好幾串，每一串確認之後的 `thread.json` 放得進去，所有清單都在 schema 的上限裡；
	// 原因太多的節點拆到好幾串，不截斷，每一對「節點 × 上游」剛好在一串裡。
	it('splits impact listings to fit the archive commit limit and the schema caps without truncating (P1-14)', () => {
		const upstreamIds = Array.from({ length: 450 }, (_, index) => `rule-${String(index).padStart(4, '0')}`)
		// 第 200 個上游有兩個引用（不同的關係），剛好落在 200 筆的邊界上：兩筆要在同一段，這一對才只在一串裡。
		const wide = { id: 'story-wide', kind: 'story', file: 'semantic/stories/story-wide.json', deleted: false, via: upstreamIds.flatMap((changed, index) => [{ changed, relation: 'motivates', direction: 'referrer' as const }, ...(index === IMPACT_VIA_MAX - 1 ? [{ changed, relation: 'governedBy', direction: 'target' as const }] : [])]) }
		const many = Array.from({ length: 300 }, (_, index) => ({ id: `scenario-${String(index).padStart(4, '0')}`, kind: 'scenario', file: `semantic/scenarios/scenario-${String(index).padStart(4, '0')}.json`, deleted: false, via: [{ changed: upstreamIds[index % 7]!, relation: 'demonstrates', direction: 'referrer' as const }] }))
		const build = (listed: readonly ImpactListedNode[]): ImpactThreadData => ({ category: 'semantic', affected: listed, upstream: [...new Set(listed.flatMap(node => node.via.map(via => via.changed)))].map(id => ({ id, kind: 'rule', category: 'semantic' })) })
		const maxCommitBytes = REVIEW_ARCHIVE_SETTING_LIMITS.maxCommitBytes.min
		const chunks = splitImpactListing([wide, ...many], impactThreadBudget(maxCommitBytes), build)
		expect(chunks.length).toBeGreaterThan(2)
		const pairs: string[] = []
		for (const chunk of chunks) {
			expect(new Set(chunk.map(node => node.id)).size).toBe(chunk.length)
			for (const node of chunk) expect(node.via.length).toBeLessThanOrEqual(IMPACT_VIA_MAX)
			for (const node of chunk) for (const via of node.via) pairs.push(`${node.id}>${via.changed}`)
			// 確認之後（最壞的紀錄）加上 Decision 最壞的大小，仍然放得進一個歸檔 commit；schema 驗得過。
			expect(impactArchiveBytes(build(chunk)) + IMPACT_ARCHIVE_OVERHEAD_BYTES).toBeLessThanOrEqual(maxCommitBytes)
			const data = build(chunk)
			const confirmed = { ...data, confirmation: { base: 'a'.repeat(40), head: 'a'.repeat(40), writeSequence: 1, targetGeneration: 0, adjusted: [], unaffected: chunk.map(node => node.id), causes: chunk.map(node => ({ node: node.id, upstream: node.via.map(via => via.changed) })) } }
			const issues: string[] = []
			expect(parseImpactThreadData(impactThreadJson(confirmed), '/impact', path => issues.push(path)), issues.join(', ')).toBeDefined()
		}
		expect(pairs.sort()).toEqual([wide, ...many].flatMap(node => node.via.map(via => `${node.id}>${via.changed}`)).sort())
		// 每一對「節點 × 上游」剛好在一串裡。
		const owners = new Map<string, Set<number>>()
		chunks.forEach((chunk, position) => { for (const node of chunk) for (const via of node.via) owners.set(`${node.id}>${via.changed}`, new Set([...(owners.get(`${node.id}>${via.changed}`) ?? []), position])) })
		expect([...owners.values()].filter(set => set.size !== 1)).toEqual([])
	})

	// P1-14（審查的裁定 6）：系統自動 mention 的定案職責不算進使用者加的 50 個，歸檔照樣驗得過。
	it('archives more than 50 mentions when the system added them (P1-14)', () => {
		const file = messageFile(message({ mentions: Array.from({ length: REVIEW_MENTION_MAX + 10 }, (_, index) => ({ kind: 'role' as const, id: `role-${index}`, name: `定案 ${index}` })) }))
		expect(validateArchiveFile(file.path, file.bytes).ok).toBe(true)
	})

	// P1-14：影響確認串的資料（分類、清單、確認的時間點和兩組結果、被取代的舊確認）跟著歸檔，merge 前的檢查之後從歸檔分支讀
	// （27 §3.1、§4 第 8 點）。同一份內容只有一種寫法。
	it('archives the data of an impact confirmation thread and validates it strictly (P1-14)', () => {
		const commit = 'c'.repeat(40)
		const impact = {
			category: 'semantic',
			affected: [{ id: 'scenario-1', kind: 'scenario', file: 'semantic/scenarios/scenario-1.json', deleted: false, via: [{ changed: 'rule-1', relation: 'demonstrates', direction: 'referrer' as const }] }],
			upstream: [{ id: 'rule-1', kind: 'rule', category: 'semantic' }],
			reopened: { previous: [{ thread: MESSAGE, base: commit, head: commit }], modified: [{ id: 'rule-1', kind: 'rule', category: 'semantic', status: 'modified', before: `sha256:${'d'.repeat(64)}`, after: `sha256:${'e'.repeat(64)}` }] },
			confirmation: { base: commit, head: commit, writeSequence: 3, targetGeneration: 0, adjusted: [], unaffected: ['scenario-1'], causes: [{ node: 'scenario-1', upstream: ['rule-1'] }] },
		}
		const impactThread = thread({ kind: 'impact', anchorKind: 'change_set', anchorId: TOMBSTONE, anchorNodeKind: 'change-set', changeSetId: TOMBSTONE, openedBranch: null, decision: null, impact })
		const file = threadFile(impactThread)
		const parsed = validateArchiveFile(file.path, file.bytes)
		expect(parsed.ok && parsed.file.kind === 'thread' ? parsed.file.thread.impact : undefined).toEqual(impact)
		const good = JSON.parse(file.bytes.toString('utf8')) as Record<string, unknown> & { impact: typeof impact }
		const bad = (value: unknown) => validateArchiveFile(file.path, archiveBytes(value)).ok
		for (const value of [
			// 影響確認串沒有資料；一般的留言串帶資料。
			Object.fromEntries(Object.entries(good).filter(([key]) => key !== 'impact')),
			{ ...JSON.parse(threadFile(thread()).bytes.toString('utf8')), impact: good.impact },
			// 不是內容分類、清單是空的、不認得的欄位、順序不是規範的順序、確認的 commit 不完整。
			{ ...good, impact: { ...good.impact, category: 'nope' } },
			{ ...good, impact: { ...good.impact, affected: [] } },
			{ ...good, impact: { ...good.impact, extra: 1 } },
			{ ...good, impact: { ...good.impact, affected: [{ ...good.impact.affected[0], file: 'semantic/scenarios/z.json' }, good.impact.affected[0]] } },
			{ ...good, impact: { ...good.impact, confirmation: { ...good.impact.confirmation, head: 'abc' } } },
			// 確認沒有記下當時的上游原因（D302）。
			{ ...good, impact: { ...good.impact, confirmation: Object.fromEntries(Object.entries(good.impact.confirmation).filter(([key]) => key !== 'causes')) } },
		]) expect(bad(value), JSON.stringify(value).slice(0, 120)).toBe(false)
	})

	// W-03f（27 §3〔推得：D155、D329、D357〕、§4：歸檔格式照現在的規則，第一次公開發佈前維持 1）：錨定在例子表的列上的留言串寫 `{ node, row }`；影響確認串的
	// 清單上的列帶持有它的 Scenario（「Scenario 加列」）。
	it('archives a thread anchored on an examples table row as { node, row }, and impact listings of rows with their Scenario (W-03f, D357)', () => {
		const row = '01936b3e-7d2a-7c4e-8f00-0000000000c9'
		const onRow = thread({ anchorId: 'scenario-1', anchorNodeKind: 'scenario', anchorRow: row })
		const file = threadFile(onRow)
		expect(JSON.parse(file.bytes.toString('utf8')).anchor).toEqual({ node: 'scenario-1', row })
		const parsed = validateArchiveFile(file.path, file.bytes)
		expect(parsed.ok && parsed.file.kind === 'thread' ? parsed.file.thread : undefined).toEqual(onRow)
		// 沒有列的錨點照舊只有一個欄位；row 只能跟 node、要是 UUIDv7。
		expect(JSON.parse(threadFile(thread()).bytes.toString('utf8')).anchor).toEqual({ node: 'rule-1' })
		const good = JSON.parse(file.bytes.toString('utf8')) as Record<string, unknown>
		for (const anchor of [{ topicId: 'topic-1', row }, { node: 'scenario-1', row: 'not-a-uuid' }, { row }])
			expect(validateArchiveFile(file.path, archiveBytes({ ...good, anchor })).ok, JSON.stringify(anchor)).toBe(false)
		const commit = 'c'.repeat(40)
		const impact = {
			category: 'semantic',
			affected: [{ id: row, kind: 'exampleRow', file: 'semantic/scenarios/scenario-1.json', deleted: false, holder: 'scenario-1', via: [{ changed: 'rule-1', relation: 'examples.dependency', direction: 'referrer' as const }] }],
			upstream: [{ id: 'rule-1', kind: 'rule', category: 'semantic' }],
			confirmation: { base: commit, head: commit, writeSequence: 3, targetGeneration: 0, adjusted: [], unaffected: [row], causes: [{ node: row, upstream: ['rule-1'] }] },
		}
		const impactThread = thread({ kind: 'impact', anchorKind: 'change_set', anchorId: TOMBSTONE, anchorNodeKind: 'change-set', changeSetId: TOMBSTONE, openedBranch: null, decision: null, impact })
		const impactFile = threadFile(impactThread)
		const back = validateArchiveFile(impactFile.path, impactFile.bytes)
		expect(back.ok && back.file.kind === 'thread' ? back.file.thread.impact : undefined).toEqual(impact)
	})

	// W-03h2（11 §7.4〔共識：D278、D329〕〔推得：D357〕，27 §4：「Decision 的檔案寫種類、綁定和 finding」；歸檔格式第一次公開發佈前維持 1）：
	// 有種類的 Decision 在 `decision` 裡多寫 `kind`、`binds[]` 和選填的 `finding`；一般的 Decision 照舊沒有這些欄位。
	it('archives the kind, the bound digests and the finding of a waiver or an accepted-evidence Decision, and validates them (W-03h2, D278, D329)', () => {
		const row = '01936b3e-7d2a-7c4e-8f00-0000000000c9'
		const digest = (fill: string) => `sha256:${fill.repeat(64)}`
		const plain = thread().decision!
		const check = (value: ArchivedThread) => {
			const file = threadFile(value)
			return { file, json: JSON.parse(file.bytes.toString('utf8')) as Record<string, unknown> & { decision: Record<string, unknown> }, parsed: validateArchiveFile(file.path, file.bytes) }
		}
		// 一般的 Decision：沒有種類的欄位。
		expect(Object.keys(check(thread()).json.decision)).not.toEqual(expect.arrayContaining(['kind']))
		for (const field of ['kind', 'binds', 'finding']) expect(check(thread()).json.decision).not.toHaveProperty(field)

		// 單一節點的豁免（沒寫 finding）、接受為驗證依據。
		for (const kind of ['waive', 'accept_as_evidence'] as const) {
			const value = thread({ decision: { ...plain, binding: { kind, binds: [{ node: 'rule-1', digest: digest('a') }] } } })
			const { json, parsed } = check(value)
			expect(json.decision).toMatchObject({ kind, binds: [{ node: 'rule-1', digest: digest('a') }] })
			expect(json.decision).not.toHaveProperty('finding')
			expect(parsed.ok && parsed.file.kind === 'thread' ? parsed.file.thread : undefined, kind).toEqual(value)
		}
		// Rule 的錨點上的矛盾：位置是那筆錨點內容的 digest（錨點沒有元素 ID，〔判讀〕），照樣歸檔、驗得過、讀得回來。
		const onAnchor = thread({ decision: { ...plain, binding: { kind: 'waive', binds: [{ node: 'lifecycle-1', digest: digest('e') }, { node: 'rule-1', digest: digest('a') }], finding: { code: 'anchor.assume_counterexample', node: 'rule-1', path: `/anchors/${digest('f')}/assume` } } } })
		const anchored = check(onAnchor)
		expect(anchored.json.decision.finding).toEqual({ code: 'anchor.assume_counterexample', node: 'rule-1', path: `/anchors/${digest('f')}/assume` })
		expect(anchored.parsed.ok && anchored.parsed.file.kind === 'thread' ? anchored.parsed.file.thread : undefined).toEqual(onAnchor)
		// 多節點的豁免：錨定在例子列上，綁定那一列、持有公式的 Rule 和名詞，寫明是哪一個矛盾；`binds` 依節點、列排序。
		const finding = { code: 'example.mismatch', node: 'scenario-1', path: `/examples/rows/${row}/expect/col` }
		const multi = thread({ anchorId: 'scenario-1', anchorNodeKind: 'scenario', anchorRow: row, decision: { ...plain, binding: { kind: 'waive', binds: [{ node: 'scenario-1', row, digest: digest('c') }, { node: 'rule-1', digest: digest('a') }, { node: 'noun-1', digest: digest('b') }], finding } } })
		const archived = check(multi)
		expect(archived.json.decision).toMatchObject({ kind: 'waive', binds: [{ node: 'noun-1', digest: digest('b') }, { node: 'rule-1', digest: digest('a') }, { node: 'scenario-1', row, digest: digest('c') }], finding })
		const back = archived.parsed.ok && archived.parsed.file.kind === 'thread' ? archived.parsed.file.thread : undefined
		expect(back?.decision?.binding).toEqual({ kind: 'waive', binds: [{ node: 'noun-1', digest: digest('b') }, { node: 'rule-1', digest: digest('a') }, { node: 'scenario-1', row, digest: digest('c') }], finding })
		// 說明被標記刪除（D298）：種類、綁定和 finding 還在。
		const redacted = check(thread({ ...multi, decision: { ...multi.decision!, body: null, redactedAt: AT } }))
		expect(redacted.json.decision).toMatchObject({ kind: 'waive', finding })
		expect(redacted.parsed.ok && redacted.parsed.file.kind === 'thread' ? redacted.parsed.file.thread.decision?.binding?.binds : undefined).toHaveLength(3)

		const good = archived.json
		const bad = (decision: Record<string, unknown>, rest: Record<string, unknown> = {}) => validateArchiveFile(archived.file.path, archiveBytes({ ...good, ...rest, decision })).ok
		expect(bad(good.decision)).toBe(true)
		// 錨定在整個 Scenario 上的留言串可以豁免它其中一列的矛盾（綁定裡有 Scenario 自己）。
		expect(bad({ ...good.decision, binds: [...(good.decision.binds as Record<string, unknown>[]), { node: 'scenario-1', digest: digest('d') }].sort((a, b) => `${String(a.node)}\u0000${String(a.row ?? '')}` < `${String(b.node)}\u0000${String(b.row ?? '')}` ? -1 : 1) }, { anchor: { node: 'scenario-1' } })).toBe(true)
		const binds = good.decision.binds as Record<string, unknown>[]
		const without = (field: string) => Object.fromEntries(Object.entries(good.decision).filter(([key]) => key !== field))
		for (const [name, decision, rest] of [
			// 種類、綁定要一起寫；多節點一定要有 finding；`accept_as_evidence` 沒有 finding。
			['kind without binds', without('binds')],
			['binds without kind', without('kind')],
			['finding alone', { ...without('kind'), binds: undefined }],
			['several nodes without finding', without('finding')],
			['unknown kind', { ...good.decision, kind: 'approve' }],
			['accepted evidence with a finding', { ...good.decision, kind: 'accept_as_evidence', binds: [binds[1]] }],
			// 同一份內容只有一種寫法：沒排序、重複的不收。
			['unsorted', { ...good.decision, binds: [binds[1], binds[0], binds[2]] }],
			['duplicate', { ...good.decision, binds: [binds[0], binds[0], binds[1], binds[2]] }],
			['bad digest', { ...good.decision, binds: [{ ...binds[0], digest: 'sha256:1' }, binds[1], binds[2]] }],
			['unknown bind field', { ...good.decision, binds: [{ ...binds[0], revision: 'r' }, binds[1], binds[2]] }],
			// 綁定要包含留言串自己的錨點；finding 要在錨點的節點上。
			['anchor not bound', { ...good.decision, binds: [binds[0], binds[1]] }],
			['anchor row not bound', { ...good.decision, binds: [binds[0], binds[1], { node: 'scenario-1', digest: digest('c') }] }],
			['finding on another node', { ...good.decision, finding: { ...finding, node: 'rule-1' } }],
			// 和記錄時相同：列上的留言串豁免的是那一列的矛盾；接受為驗證依據記在 Rule 上（不是列、不是 Scenario）。
			['finding on another row', { ...good.decision, finding: { ...finding, path: '/examples/rows/01936b3e-7d2a-7c4e-8f00-0000000000ca/expect/col' } }],
			['finding on the Scenario, not the row', { ...good.decision, finding: { ...finding, path: '/eventPath/events/0' } }],
			['accepted evidence on a row', { ...good.decision, kind: 'accept_as_evidence', binds: [binds[2]], finding: undefined }],
			['accepted evidence on a Scenario', { ...good.decision, kind: 'accept_as_evidence', binds: [{ node: 'scenario-1', digest: digest('c') }], finding: undefined }, { anchor: { node: 'scenario-1' } }],
			// 只記在錨定節點（或例子列）的留言串上。
			['on a topic thread', { ...good.decision, binds: [binds[1]], finding: undefined }, { anchor: { topicId: 'rule-1' } }],
		] as const) {
			const cleaned = Object.fromEntries(Object.entries(decision).filter(([, value]) => value !== undefined))
			expect(bad(cleaned, rest ?? {}), name).toBe(false)
		}

		// 最大的一份（綁定到上限、說明最長而且每個字元都要跳脫）放得進一個歸檔 commit。
		const most = Array.from({ length: DECISION_BINDS_MAX - 1 }, (_, index) => ({ node: `${index}`.padStart(100, '\u0001'), digest: digest('f') }))
		const worst = threadFile(thread({ decision: { ...plain, body: '\u0001'.repeat(REVIEW_MESSAGE_MAX_LENGTH), binding: { kind: 'waive', binds: [{ node: 'rule-1', digest: digest('a') }, ...most], finding: { code: 'c'.repeat(200), node: 'rule-1', path: `/${'\u0001'.repeat(1999)}` } } } }))
		expect(validateArchiveFile(worst.path, worst.bytes).ok).toBe(true)
		expect(worst.bytes.length).toBeLessThan(REVIEW_ARCHIVE_COMMIT_MAX_BYTES)
	})

	it('packs files into commits under the limit in order (D99)', () => {
		const entry = (path: string, size: number) => ({ path, oid: path, size })
		const groups = packArchiveCommits([
			{ owner: { kind: 'thread', id: 'a' }, entries: [entry('a/0', 40), entry('a/1', 40), entry('a/thread', 30)] },
			{ owner: { kind: 'thread', id: 'b' }, entries: [entry('b/0', 90), entry('b/thread', 10)] },
		], 100)
		expect(groups.map(group => group.map(item => item.path))).toEqual([['a/0', 'a/1'], ['a/thread'], ['b/0', 'b/thread']])
		for (const group of groups) expect(group.reduce((sum, item) => sum + item.size, 0)).toBeLessThanOrEqual(100)
	})

	it('is due once per UTC day at or after the off-peak hour, catching up missed hours, whatever the server time zone (D99, D291)', () => {
		// 伺服器在 UTC 以外的時區時結果一樣（CI 和容器是 UTC，換成別的時區才驗得出來）。
		const zone = process.env.TZ
		process.env.TZ = 'Asia/Taipei'
		onTestFinished(() => { if (zone === undefined) delete process.env.TZ
		else process.env.TZ = zone })
		const at = (day: number, h: number, m = 0) => Date.UTC(2026, 11, day, h, m)
		expect(latestArchiveSlot(at(7, 3), 3)).toBe(at(7, 3))
		expect(latestArchiveSlot(at(7, 2, 59), 3)).toBe(at(6, 3))
		expect(latestArchiveSlot(at(31, 23, 59), 23)).toBe(at(31, 23))
		// 第一次看到這個專案（沒有紀錄）：只算最近一小時內的時段；早就過了的時段不補跑。
		expect(archiveDue(at(7, 1), 3, undefined)).toBe(false)
		expect(archiveDue(at(7, 3), 3, undefined)).toBe(true)
		expect(archiveDue(at(7, 3, 59), 3, undefined)).toBe(true)
		expect(archiveDue(at(7, 5), 3, undefined)).toBe(false)
		// 處理過的時段不再跑（不論當時有沒有東西要歸檔）；下一個時段（或之後補跑）再處理。
		expect(archiveDue(at(7, 5), 3, at(7, 3))).toBe(false)
		expect(archiveDue(at(7, 15), 3, at(7, 3))).toBe(false)
		expect(archiveDue(at(8, 2), 3, at(7, 3))).toBe(false)
		expect(archiveDue(at(8, 4), 3, at(7, 3))).toBe(true)
		// 離峰時段是 23 點、前一批跑過午夜：第二天凌晨照樣補跑前一天的。
		expect(archiveDue(at(8, 0), 23, at(6, 23))).toBe(true)
	})

	it('still runs every project daily when the batch before it overruns its hour (fake timers; D291)', async () => {
		vi.useFakeTimers({ now: Date.UTC(2026, 11, 5, 2, 59) })
		onTestFinished(() => { vi.useRealTimers() })
		const runs: string[] = []
		const hours: Record<string, number> = { p1: 3, p2: 4 }
		const slots = new Map<string, number>()
		const settings = { ...currentManifest(), review: { archive: {} } }
		const archiver = createReviewArchiver({
			projects: async () => ({ projectState: async () => ({ phase: 'ready', archived: false, credentialsFailed: false, deleted: false }) }) as never,
			repositories: async () => ({}) as never,
			reviews: async () => ({ projectsWithArchiveWork: async () => ['p1', 'p2'], liveProjectIds: async () => Object.keys(hours), lastArchiveSlot: async (id: string) => slots.get(id), recordArchiveSlot: async (id: string, slot: number) => { slots.set(id, Math.max(slots.get(id) ?? 0, slot)) } }) as never,
			workspaceSettings: () => ({
				projectSettings: async (projectId: string) => ({ state: 'valid', settings: { ...settings, review: { archive: { offPeakHour: hours[projectId] } } } }),
				longLivedBranches: async () => ['main'],
			}) as never,
			merges: () => ({
				runTracked: async (projectId: string) => {
					runs.push(`${projectId}@${new Date().toISOString()}`)
					// p1 每次跑 70 分鐘，蓋過 p2 的 4 點。
					if (projectId === 'p1') await new Promise(resolve => setTimeout(resolve, 70 * 60 * 1000))
					return { kind: 'nothing', branch: 'main', commits: [], archivedThreads: [], archivedTombstones: [], held: [] }
				},
				withTargetQueue: async () => { throw new Error('not used') },
			}) as never,
			dataDirectory: '/nonexistent',
			writeGate: {} as never,
			gitLock: {} as never,
			fetchNow: async () => ({ fetched: true }),
			mergeSigner: () => ({}) as never,
		})
		archiver.start()
		await vi.advanceTimersByTimeAsync(2 * 24 * 3_600_000)
		await archiver.close()
		// p2 的 4 點被 p1 蓋過：p1 一結束就補跑（同一次排程照現在的時間判斷），每天一次。
		expect(runs).toEqual([
			'p1@2026-12-05T03:00:00.000Z',
			'p2@2026-12-05T04:10:00.000Z',
			'p1@2026-12-06T03:00:00.000Z',
			'p2@2026-12-06T04:10:00.000Z',
		])
	})

	it('reads the settings of a project it cannot read once an hour and logs the skip once a day (D291)', async () => {
		vi.useFakeTimers({ now: Date.UTC(2026, 11, 5, 0, 30) })
		const logged = vi.spyOn(diagnostics, 'info').mockImplementation(() => {})
		onTestFinished(() => {
			logged.mockRestore()
			vi.useRealTimers()
		})
		let reads = 0
		const hours: Record<string, number> = { p3: 3 }
		const slots = new Map<string, number>()
		const archiver = createReviewArchiver({
			projects: async () => ({ projectState: async () => ({ phase: 'ready', archived: false, credentialsFailed: false, deleted: false }) }) as never,
			repositories: async () => ({}) as never,
			reviews: async () => ({ projectsWithArchiveWork: async () => ['p3'], liveProjectIds: async () => Object.keys(hours), lastArchiveSlot: async (id: string) => slots.get(id), recordArchiveSlot: async (id: string, slot: number) => { slots.set(id, Math.max(slots.get(id) ?? 0, slot)) } }) as never,
			workspaceSettings: () => ({
				projectSettings: async () => {
					reads++
					return { state: 'invalid', diagnostics: [] }
				},
				longLivedBranches: async () => ['main'],
			}) as never,
			merges: () => ({ runTracked: async () => { throw new Error('not reached') }, withTargetQueue: async () => { throw new Error('not reached') } }) as never,
			dataDirectory: '/nonexistent',
			writeGate: {} as never,
			gitLock: {} as never,
			fetchNow: async () => ({ fetched: true }),
			mergeSigner: () => ({}) as never,
		})
		archiver.start()
		await vi.advanceTimersByTimeAsync(2 * 24 * 3_600_000)
		await archiver.close()
		// 48 次整點（12/5 01:00 到 12/7 00:00）：每次讀一次設定；跨了三個 UTC 日期，每天記一次。
		expect(reads).toBe(48)
		expect(logged.mock.calls.filter(call => String(call[0]).includes('project p3 is skipped'))).toHaveLength(3)
	})

	it('bounds the message count of an archived thread and the message positions (availability)', () => {
		const file = threadFile(thread({ messageCount: ARCHIVE_THREAD_MAX_MESSAGES }))
		expect(validateArchiveFile(file.path, file.bytes).ok).toBe(true)
		const over = threadFile(thread({ messageCount: ARCHIVE_THREAD_MAX_MESSAGES + 1 }))
		expect(validateArchiveFile(over.path, over.bytes).ok).toBe(false)
		const huge = threadFile(thread({ messageCount: Number.MAX_SAFE_INTEGER }))
		expect(validateArchiveFile(huge.path, huge.bytes).ok).toBe(false)
		expect(validateArchiveFile(`reviews/${THREAD}/messages/${ARCHIVE_THREAD_MAX_MESSAGES}.json`, messageFile(message({ position: ARCHIVE_THREAD_MAX_MESSAGES })).bytes).ok).toBe(false)
		const mark = tombstoneFile({ format: 1, id: TOMBSTONE, thread: THREAD, target: { message: ARCHIVE_THREAD_MAX_MESSAGES }, author: AUTHOR, createdAt: AT })
		expect(validateArchiveFile(mark.path, mark.bytes).ok).toBe(false)
	})
})

describe('the review archive settings in the Workspace (D291)', () => {
	const withArchive = (archive: unknown) => currentManifest({ review: { archive } })

	it('accepts the three fields in range, each optional, and applies the defaults', () => {
		expect(validateWorkspaceSettings(currentManifest()).ok).toBe(true)
		expect(reviewArchiveSettingsOf({})).toEqual({ waitHours: 24, offPeakHour: 3, maxCommitBytes: 1024 * 1024 })
		for (const archive of [{}, { waitHours: 1 }, { waitHours: 168, offPeakHour: 0, maxCommitBytes: 256 * 1024 }, { offPeakHour: 23, maxCommitBytes: 8 * 1024 * 1024 }]) {
			const checked = validateWorkspaceSettings(withArchive(archive))
			expect(checked.ok, JSON.stringify(archive)).toBe(true)
			if (checked.ok) expect(reviewArchiveSettingsOf(checked.settings)).toEqual({ waitHours: 24, offPeakHour: 3, maxCommitBytes: 1024 * 1024, ...archive })
		}
		expect(validateWorkspaceSettings(currentManifest({ review: {} })).ok).toBe(true)
	})

	it('refuses values out of range, non-integers and unknown fields', () => {
		for (const archive of [{ waitHours: 0 }, { waitHours: 169 }, { waitHours: 1.5 }, { offPeakHour: -1 }, { offPeakHour: 24 }, { offPeakHour: '3' }, { maxCommitBytes: 256 * 1024 - 1 }, { maxCommitBytes: 8 * 1024 * 1024 + 1 }, { timeZone: 'Asia/Taipei' }]) {
			const checked = validateWorkspaceSettings(withArchive(archive))
			expect(checked.ok, JSON.stringify(archive)).toBe(false)
		}
		expect(validateWorkspaceSettings(currentManifest({ review: { other: true } })).ok).toBe(false)
	})

	it('fits the largest message file into the smallest allowed commit (D74, D291)', () => {
		const worst = messageFile(message({ body: '\u0001'.repeat(REVIEW_MESSAGE_MAX_LENGTH) }))
		expect(worst.bytes.length).toBeLessThan(REVIEW_ARCHIVE_SETTING_LIMITS.maxCommitBytes.min)
	})

	it('changes only the given archive fields with update { review } (D291)', () => {
		const current = withArchive({ waitHours: 48, offPeakHour: 5 }) as never
		const changed = applySettingsChange(current, { op: 'update', review: { archive: { offPeakHour: 1 } } }, () => '01936b3e-7d2a-7c4e-8f00-0000000000a9')
		expect(changed.settings.review).toEqual({ archive: { waitHours: 48, offPeakHour: 1 } })
		expect(() => applySettingsChange(current, { op: 'update', review: { archive: { offPeakHour: 24 } } }, () => 'x')).toThrow(/offPeakHour/u)
	})
})

describe('the enforced archive check (P1-11; 27 §4 §5, 22 §3)', () => {
	let repo: string
	let base: string

	beforeAll(async () => {
		repo = await mkdtemp(join(tmpdir(), 'specdesk-archive-check-'))
		initGit(repo)
		await mkdir(join(repo, '.specdesk'), { recursive: true })
		await writeFile(join(repo, '.specdesk', 'workspace.json'), '{}\n')
		git(repo, 'add', '-A')
		git(repo, 'commit', '-q', '-m', 'base')
		base = git(repo, 'rev-parse', 'HEAD').trim()
	})

	afterAll(async () => {
		await rm(repo, { recursive: true, force: true })
	})

	async function check(files: readonly Readonly<{ path: string; content: Buffer | string }>[]): Promise<readonly string[]> {
		return withGitSession({ kind: 'none' }, async (session) => {
			const oids = await writeArchiveBlobs(session, repo, files.map(file => ({ path: file.path, bytes: Buffer.from(file.content) })))
			const commit = await createArchiveCommit(session, repo, { parent: base, entries: files.map((file, index) => ({ path: file.path, oid: oids[index]! })), message: () => 'Archive review threads\n', identity: { name: 'specdesk', email: 'specdesk@specdesk.invalid' } })
			return [...new Set((await archiveCommitViolations(session, repo, { parent: base, commit, workspacePath: '.specdesk' })).map(item => item.code))]
		})
	}

	it('accepts a commit that only adds valid files under reviews/', async () => {
		const file = messageFile(message())
		expect(await check([{ path: `.specdesk/${file.path}`, content: file.bytes }, { path: `.specdesk/${threadFile(thread()).path}`, content: threadFile(thread()).bytes }])).toEqual([])
	})

	it('refuses modifying an existing file, adding outside reviews/ and files that fail the schema', async () => {
		const file = messageFile(message())
		expect(await check([{ path: '.specdesk/workspace.json', content: '{"changed":true}\n' }])).toEqual(['review_archive.modifies_existing'])
		expect(await check([{ path: '.specdesk/notes.md', content: 'x' }])).toEqual(['review_archive.outside_archive'])
		expect(await check([{ path: `.specdesk/${file.path}`, content: '{"not":"valid"}\n' }])).toEqual(['review_archive.invalid_schema'])
		expect(await check([{ path: `.specdesk/reviews/${THREAD}/messages/0.json`, content: Buffer.concat([file.bytes, Buffer.from(' ')]) }])).toEqual(['review_archive.invalid_schema'])
	})

	it('refuses a commit that is not directly on the archive branch, and files that are not regular files', async () => {
		const file = messageFile(message())
		const codes = await withGitSession({ kind: 'none' }, async (session) => {
			const [oid] = await writeArchiveBlobs(session, repo, [{ path: file.path, bytes: file.bytes }])
			const commit = await createArchiveCommit(session, repo, { parent: base, entries: [{ path: `.specdesk/${file.path}`, oid: oid! }], message: () => 'Archive review threads\n', identity: { name: 'specdesk', email: 'specdesk@specdesk.invalid' } })
			// 不在 `base` 上：拿它自己當 parent 檢查。
			const elsewhere = (await archiveCommitViolations(session, repo, { parent: commit, commit, workspacePath: '.specdesk' })).map(item => item.code)
			// 可執行檔（不是一般檔案）。
			const index = join(session.directory, 'mode.index')
			await session.run(['read-tree', base], { cwd: repo, indexFile: index })
			await session.run(['update-index', '--add', '--cacheinfo', `100755,${oid},.specdesk/${file.path}`], { cwd: repo, indexFile: index })
			const tree = (await session.run(['write-tree'], { cwd: repo, indexFile: index })).stdout.trim()
			const executable = (await session.run(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit-tree', tree, '-p', base, '-m', 'x'], { cwd: repo })).stdout.trim()
			const mode = (await archiveCommitViolations(session, repo, { parent: base, commit: executable, workspacePath: '.specdesk' })).map(item => item.code)
			return { elsewhere, mode }
		})
		expect(codes.elsewhere).toContain('review_archive.not_on_branch')
		expect(codes.mode).toEqual(['review_archive.invalid_schema'])
	})
})
