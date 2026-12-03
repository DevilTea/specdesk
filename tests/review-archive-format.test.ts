import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'

import { withGitSession } from '../src/platform/git/isolated-git'
import { ARCHIVE_THREAD_MAX_MESSAGES, archiveBytes, messageFile, threadFile, tombstoneFile, validateArchiveFile, type ArchivedMessage, type ArchivedThread } from '../src/platform/reviews/archive-format'
import { archiveCommitViolations, createArchiveCommit, writeArchiveBlobs } from '../src/platform/reviews/archive-git'
import { REVIEW_MENTION_MAX } from '../src/platform/reviews/mentions'
import { REVIEW_ARCHIVE_COMMIT_MAX_BYTES, REVIEW_MESSAGE_MAX_LENGTH } from '../src/platform/reviews/threads'
import { nextArchiveRun, packArchiveCommits } from '../src/server/projects/review-archive'
import { git, initGit } from './support/git'

// 歸檔檔案的格式和強制檢查（P1-11；27 §4 第 5 點、20 §2，D74、D99）：大小上限的數值讓每個檔案都放得進一個 commit；schema 驗證
// 嚴格（同一份內容只有一種寫法）；強制檢查照 commit 實際的內容擋住修改、刪除、歸檔路徑以外的檔案和驗不過的檔案。

const THREAD = '01936b3e-7d2a-7c4e-8f00-0000000000d1'
const MESSAGE = '01936b3e-7d2a-7c4e-8f00-0000000000d2'
const TOMBSTONE = '01936b3e-7d2a-7c4e-8f00-0000000000d3'
const AUTHOR = { accountId: 'acc-1', displayName: '王小明', via: '', tokenName: null, agent: false } as const
const AT = '2026-12-04T03:00:00.000Z'

function message(overrides: Partial<ArchivedMessage> = {}): ArchivedMessage {
	return { format: 1, thread: THREAD, position: 0, id: MESSAGE, kind: 'comment', body: '上限要再確認', state: null, blocking: null, author: AUTHOR, seen: { changeSetId: null, branch: 'main', commit: 'a'.repeat(40), writeSequence: null, anchor: 'present', digest: `sha256:${'b'.repeat(64)}` }, createdAt: AT, editedAt: null, withdrawnAt: null, mentions: [], ...overrides }
}

function thread(overrides: Partial<ArchivedThread> = {}): ArchivedThread {
	return { format: 1, id: THREAD, kind: 'review', anchorKind: 'node', anchorId: 'rule-1', anchorNodeKind: 'rule', state: 'resolved', blocking: true, changeSetId: null, openedBranch: 'main', openedBy: { accountId: 'acc-1', via: '', agent: false }, messageCount: 1, createdAt: AT, updatedAt: AT, closedAt: AT, closedBy: 'acc-2', decision: { body: '維持 50 個', author: AUTHOR, seen: null, recordedAt: AT, editedAt: null }, ...overrides }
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
		const good = JSON.parse(file.bytes.toString('utf8')) as Record<string, unknown>
		const withdrawn = JSON.parse(messageFile(message({ body: null, withdrawnAt: AT })).bytes.toString('utf8')) as Record<string, unknown>
		const bad = (value: unknown) => validateArchiveFile(file.path, archiveBytes(value)).ok
		// 空的、撤回的訊息帶 mention、重複、兩種都寫、名稱太長、超過上限、不認得的欄位。
		for (const value of [
			{ ...good, mentions: [] },
			{ ...withdrawn, mentions: good.mentions },
			{ ...good, mentions: [{ accountId: 'acc-2', name: 'a' }, { accountId: 'acc-2', name: 'b' }] },
			{ ...good, mentions: [{ accountId: 'acc-2', roleId: 'role-1', name: 'a' }] },
			{ ...good, mentions: [{ roleId: 'role-1', name: 'x'.repeat(101) }] },
			{ ...good, mentions: [{ roleId: 'role-1', name: '😀'.repeat(101) }] },
			{ ...good, mentions: [{ roleId: 'role-1', name: 'a\u0007b' }] },
			{ ...good, mentions: Array.from({ length: REVIEW_MENTION_MAX + 1 }, (_, index) => ({ roleId: `r${index}`, name: 'r' })) },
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

	it('packs files into commits under the limit in order (D99)', () => {
		const entry = (path: string, size: number) => ({ path, oid: path, size })
		const groups = packArchiveCommits([
			{ owner: { kind: 'thread', id: 'a' }, entries: [entry('a/0', 40), entry('a/1', 40), entry('a/thread', 30)] },
			{ owner: { kind: 'thread', id: 'b' }, entries: [entry('b/0', 90), entry('b/thread', 10)] },
		], 100)
		expect(groups.map(group => group.map(item => item.path))).toEqual([['a/0', 'a/1'], ['a/thread'], ['b/0', 'b/thread']])
		for (const group of groups) expect(group.reduce((sum, item) => sum + item.size, 0)).toBeLessThanOrEqual(100)
	})

	it('runs once a day at the off-peak hour in UTC, whatever the server time zone (D99)', () => {
		// 伺服器在 UTC 以外的時區時結果一樣（CI 和容器是 UTC，換成別的時區才驗得出來）。
		const zone = process.env.TZ
		process.env.TZ = 'Asia/Taipei'
		onTestFinished(() => { if (zone === undefined) delete process.env.TZ
		else process.env.TZ = zone })
		const at = (day: number, h: number, m = 0) => Date.UTC(2026, 11, day, h, m)
		expect(nextArchiveRun(at(7, 1), 3)).toBe(at(7, 3))
		expect(nextArchiveRun(at(7, 3), 3)).toBe(at(8, 3))
		expect(nextArchiveRun(at(7, 10, 30), 3)).toBe(at(8, 3))
		expect(nextArchiveRun(at(31, 23, 59), 0)).toBe(Date.UTC(2027, 0, 1, 0))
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
