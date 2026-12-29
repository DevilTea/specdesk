import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { AstBuilder, GherkinClassicTokenMatcher, Parser } from '@cucumber/gherkin'
import { IdGenerator } from '@cucumber/messages'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { EXAMPLE_ROW_KIND } from '../src/product/workspace-impact'
import { resetAccountService } from '../src/server/platform-accounts'
import { getProjectService, getReviewThreadStore, resetProjectService } from '../src/server/platform-projects'
import { resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { createReviewArchiver, latestArchiveSlot } from '../src/server/projects/review-archive'
import { closeServerRuntime, startServerRuntime } from '../src/server/runtime'
import { REVIEW_ARCHIVE_SETTING_LIMITS } from '../src/platform/workspace/settings'
import { connectMcp, createAccountWithCli, startAcceptanceServer, type AcceptanceServer, type Json, type SignedInAccount } from './support/acceptance-server'
import { uniqueUsername } from './support/accounts'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { createBareRepository, type BareRepository } from './support/g0'
import { git } from './support/git'
import { keyViewOf } from './support/lifecycle-elements'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 第 1 階段結束條件 2 的端到端驗收（P1-31，docs/plan/phase-1.md 的結束條件 2、D430、D431；26 §3「specdesk 可以管理自己的規格」）。
// 用暫時的 `SPECDESK_HOME`、暫時的本機 bare repo（D26），平台資料庫是 SQLite 或 PostgreSQL（`pnpm test:postgres`），兩邊各跑一次（D430）。
//
// 怎麼跑（驗收報告照這裡寫，docs/plan/p1-31-acceptance.md）：
// - 第 1–4、7 步：打包後的伺服器當子行程（`.output`，`pnpm build` 產生；tests/support/acceptance-server.ts），人透過 HTTP、Agent 透過
//   MCP（Agent token）。畫面上的操作（Workbench 在節點上開留言串、resolve 並記 Decision）只在 SQLite 的瀏覽器測試跑
//   （tests/workbench-spec-threads-browser.test.ts，D430），這裡打同一組 HTTP 路由。
// - 第 5、6 步（D431）：子行程伺服器停掉之後，在同一個資料目錄和資料庫、同一個測試行程裡起伺服器的 runtime，另外建一個帶測試時鐘
//   （`now`）的歸檔器，照 tests/platform-projects-review-archive.test.ts 的做法；等待時間和離峰時段照 Workspace 設定（預設 24 小時、
//   UTC 3 點），不加產品的測試開關。runtime 不啟動排程（`start` 沒有呼叫），所以歸檔器另外用一把新的 git 鎖也只有它在動這個 clone；
//   第 6 步的交接也在同一個行程裡讀（`runtime.handoff`）。
// - 第 7 步在第 4 步之後、停掉子行程之前跑（Gherkin 匯出不受第 5、6 步影響）。
//
// 斷言照 handoff.md §2.1 第 11 點的讀法（D426）：
// (1) 第 2 步 `validate` 沒有錯誤之外，另外斷言交接的 `readiness.blocking` 是空的，第 3 步開了阻擋性留言串之後只有那一串；
// (2) 第 4 步的 Impact 算到節點：改 Rule 的決策表，示範它的 Scenario 和例子表的每一列都列出來、每列一個原因；影響確認照內容分類一串，
//     確認前 merge 被擋；
// (3) 第 6 步的 `readiness`：情境裡的 Lifecycle 和決策表都不會擋（決策表沒有缺口、沒有矛盾），`blocking` 是空的；
// (4) 情境很小，碰不到 D415、D421 的上限。

/** 整條流程有兩次 merge、一次重啟成同一個行程的 runtime：CI 比本機慢很多。 */
const FLOW_MS = 240_000
const DAY_MS = 24 * 3_600_000
const MINUTE_MS = 60_000

const R2_STATEMENT = '{{ref:role}}是管理員才能開門，訪客不行。'

/** 門（FSM）：closed —open→ opened —close→ closed。 */
const DOOR = { subject: { title: '門', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } }
const roleTable = (rules: JsonObject[]): JsonObject => ({ key: 'access', inputs: ['role'], outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }], hitPolicy: 'unique', rules })
const ACCESS_RULES: JsonObject[] = [
	{ key: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } },
	{ key: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } },
]

/**
 * 第 2 步一次寫入的規格（全部用暫時代號互相引用）：Story 的動機是 Feature「門禁」；門禁的 Rule r1 錨定在門的 `open` 事件、r2 是一張決策表；
 * 介面 Feature「門禁 API」的 Rule 用 `constrains` 約束門禁（D336）；名詞「角色」；Scenario s1 示範 r1、走門的 Lifecycle，s2 示範 r2、帶例子表。
 */
function seed(topicId: string): JsonObject[] {
	return [
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: { ...keyViewOf(DOOR as never), derivedFrom: [topicId] } },
		{ op: 'create', kind: 'noun', alias: 'tmp:role', data: { key: 'role', title: '角色', definition: '使用者的角色。', type: { type: 'enum', values: ['admin', 'guest'] } } },
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門禁', summary: '誰能開門。', derivedFrom: [topicId] } },
		{ op: 'create', kind: 'rule', alias: 'tmp:r1', data: { parent: 'tmp:f', statement: '只有住戶能開門。', anchors: [{ lifecycleId: 'tmp:door', event: 'open', kind: 'permission' }] } },
		{ op: 'create', kind: 'rule', alias: 'tmp:r2', data: { parent: 'tmp:f', statement: R2_STATEMENT, decisionTable: roleTable(ACCESS_RULES) } },
		{ op: 'create', kind: 'feature', alias: 'tmp:api', data: { title: '門禁 API', summary: '門禁對外的介面。' } },
		{ op: 'create', kind: 'rule', alias: 'tmp:c1', data: { parent: 'tmp:api', statement: '開門的請求一律回傳結果代碼。', constrains: ['tmp:f'] } },
		{ op: 'create', kind: 'scenario', alias: 'tmp:s1', data: { title: '住戶刷卡開門', when: ['住戶刷卡'], then: ['門打開'], demonstrates: ['tmp:r1'], eventPath: { lifecycleId: 'tmp:door', events: ['open'] } } },
		{ op: 'create', kind: 'scenario', alias: 'tmp:s2', data: { title: '依角色開門', when: ['刷卡'], then: ['看到結果'], demonstrates: ['tmp:r2'], examples: { inputs: ['role'], expects: ['access.allowed'], rows: [
			{ title: '管理員', source: 'requirement', values: { role: 'admin' }, expect: { 'access.allowed': 'yes' } },
			{ title: '訪客', source: 'requirement', values: { role: 'guest' }, expect: { 'access.allowed': 'no' } },
		] } } },
		{ op: 'create', kind: 'story', alias: 'tmp:st', data: { title: '管好出入口', actor: '管理員', goal: '控制誰能進門', value: '辦公室安全', motivates: ['tmp:f'] } },
	]
}

function parseGherkin(content: string) {
	return new Parser(new AstBuilder(IdGenerator.incrementing()), new GherkinClassicTokenMatcher()).parse(content)
}

describe.each(TEST_DATABASE_KINDS)('phase 1 exit condition 2 end to end on %s (P1-31)', { timeout: FLOW_MS }, (kind) => {
	let target: TestDatabaseTarget
	let server: AcceptanceServer
	let admin: SignedInAccount
	let remote: BareRepository
	let runtimeStarted = false

	beforeAll(async () => {
		target = await createTestDatabase(kind)
		server = await startAcceptanceServer(target)
		admin = await createAccountWithCli(server, uniqueUsername('owner'), { admin: true })
	}, FLOW_MS)

	afterAll(async () => {
		if (runtimeStarted) {
			await closeServerRuntime()
			await closePlatformDatabase()
			resetProjectService()
			resetAccountService()
			resetTokenService()
			resetTokenFailureLimiter()
			setPlatformConfig(undefined)
		}
		await server?.close()
		await remote?.dispose()
		await target?.dispose()
	}, FLOW_MS)

	it('runs steps 1 to 7: topic, batch write, blocking thread with a Decision, impact confirmation, archive after the wait, handoff, Gherkin', async () => {
		// ---- 準備：專案走完 G0（遠端已經有 Workspace，clone 之後是「正常」），專案管理加上 PM 職責（語意規格的撰寫、核准、定案）。
		remote = await createBareRepository({ prepare: async (workTree) => {
			await writeFile(join(workTree, 'README.md'), '# spec\n')
			await writeCurrentWorkspace(join(workTree, '.specdesk'))
		} })
		const slug = `p1-${randomBytes(4).toString('hex')}`
		const created = await admin.http('POST', '/api/projects', { name: 'Phase 1 acceptance', slug })
		expect(created.status, JSON.stringify(created.body)).toBe(201)
		const projectId = created.body.project.id as string
		for (const [method, path, body] of [['PUT', 'repository', { remoteUrl: remote.path }], ['PUT', 'repository/credential', { kind: 'none' }], ['POST', 'repository/verify', undefined], ['POST', 'repository/clone', undefined]] as const) {
			const answered = await admin.http(method, `/api/projects/${slug}/${path}`, body)
			expect(answered.status, `${method} ${path}: ${JSON.stringify(answered.body)}`).toBe(200)
		}
		const roles = (await admin.http('GET', `/api/projects/${slug}/roles`)).body.roles as Json[]
		const roleOf = (template: string) => roles.find(role => role.template === template)!.id as string
		const roleIds = ['project-admin', 'project-settings', 'pm'].map(roleOf)
		expect((await admin.http('PATCH', `/api/projects/${slug}/members/${admin.id}`, { roleIds })).status).toBe(200)
		const pm = roleOf('pm')

		// Agent 用專案管理發的 token，透過 MCP 寫（D20）。
		const token = await admin.http('POST', `/api/projects/${slug}/tokens`, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions: ['topic.write', 'semantic.write'] })
		expect(token.status, JSON.stringify(token.body)).toBe(201)
		const agent = await connectMcp(server.origin, slug, token.body.secret as string)
		const call = async (name: string, args: Json): Promise<Json> => {
			const result = await agent.call(name, args)
			expect(result.isError, `${name}: ${JSON.stringify(result.body)}`).toBe(false)
			return result.body
		}
		let ids: Record<string, string> = {}
		let threadId!: string
		let editableUntil!: number
		const tip = () => git(remote.path, 'rev-parse', 'refs/heads/main').trim()
		const changeSetOf = async (id: string): Promise<Json> => {
			const answered = await admin.http('GET', `/api/projects/${slug}/change-sets/${id}`)
			expect(answered.status, JSON.stringify(answered.body)).toBe(200)
			return answered.body.changeSet as Json
		}
		const merge = (id: string) => admin.http('POST', `/api/projects/${slug}/change-sets/${id}/merge`, {})
		const mergeCodes = async (id: string) => {
			const answered = await merge(id)
			expect(answered.status, JSON.stringify(answered.body)).toBe(409)
			return (answered.body.diagnostics as Json[]).map(item => item.code as string)
		}
		const approve = async (id: string) => {
			const current = await changeSetOf(id)
			const approved = await admin.http('POST', `/api/projects/${slug}/change-sets/${id}/approvals`, { writeSequence: current.writeSequence, targetGeneration: current.targetGeneration, roleIds: [pm] })
			expect(approved.status, JSON.stringify(approved.body)).toBe(201)
		}
		const mergeAndPush = async (id: string) => {
			const before = tip()
			const merged = await merge(id)
			expect(merged, JSON.stringify(merged.body)).toMatchObject({ status: 200, body: { changeSet: { id, state: 'merged' } } })
			// push：遠端的 main 前進到 merge 的 commit，唯一的 parent 是原本的 main（D86）。
			expect(tip()).toBe(merged.body.commit)
			expect(git(remote.path, 'rev-parse', `${merged.body.commit as string}^@`).trim()).toBe(before)
			return merged.body.commit as string
		}

		try {
			// ---- 第 1 步：建立主題，用只含主題的變更集 merge（D143：主題不需要核准；D144）。
			const topicSet = (await call('open_change_set', { title: '門禁的想法' })).changeSet.id as string
			const topic = await call('create_topic', { changeSetId: topicSet, title: '門禁', summary: '誰能開門、怎麼記錄。' })
			const topicId = topic.topic.id as string
			await call('mark_change_set_ready', { changeSetId: topicSet })
			await mergeAndPush(topicSet)
			expect(git(remote.path, 'ls-tree', '-r', '--name-only', 'refs/heads/main', '.specdesk/topics').trim()).toBe(`.specdesk/topics/${topicId}.json`)
			expect(git(remote.path, 'show', '-s', '--format=%B', 'refs/heads/main')).not.toContain('Specdesk-Approved-By')

			// ---- 第 2 步：開變更集，一次批次寫入 Story、Feature 和它的 Rule、Scenario、介面 Feature 和帶 `constrains` 的 Rule、名詞、Lifecycle、
			// 錨點、決策表，同一批用暫時代號互相引用；`validate` 沒有錯誤。
			const specSet = (await call('open_change_set', { title: '門禁的規格' })).changeSet.id as string
			const written = await call('write_semantic_nodes', { changeSetId: specSet, operations: seed(topicId) })
			ids = Object.fromEntries(Object.entries(written.aliases as Record<string, string>).map(([alias, id]) => [alias.slice(4), id]))
			expect(Object.keys(ids).sort()).toEqual(['api', 'c1', 'door', 'f', 'r1', 'r2', 'role', 's1', 's2', 'st'])
			const validation = await call('validate_change_set', { changeSetId: specSet })
			expect((validation.diagnostics as Json[]).filter(item => item.level === 'error'), JSON.stringify(validation.diagnostics)).toEqual([])
			// 讀法 (1)：`validate` 沒有錯誤不代表沒有已知矛盾，另外看交接的 `readiness.blocking`：這時候沒有東西擋。
			const preview = async () => (await call('get_spec_materials', { at: { changeSetId: specSet }, scope: ids.f })) as Json
			const blockingOf = (context: Json) => (context.readiness.blocking as Json[]).map(entry => [entry.kind, entry.finding.code, entry.finding.node, entry.thread ?? null])
			expect(blockingOf(await preview())).toEqual([])

			// ---- 第 3 步：人在節點上開阻擋性留言串（Workbench 的語意規格分頁打同一個路由，D422），Agent 修改後標成 ready，人 resolve 並記錄
			// Decision；核准、merge、push。
			const opened = await admin.http('POST', `/api/projects/${slug}/review-threads`, { anchor: { node: ids.r1 }, at: { changeSetId: specSet }, body: '「住戶」包不包含租客？', blocking: true })
			expect(opened, JSON.stringify(opened.body)).toMatchObject({ status: 201, body: { thread: { blocking: true, state: 'open', changeSetId: specSet } } })
			threadId = opened.body.thread.id as string
			expect(blockingOf(await preview())).toEqual([['openBlockingThread', 'review.open_blocking_thread', ids.r1, threadId]])
			await call('mark_change_set_ready', { changeSetId: specSet })
			await approve(specSet)
			// 留言串還沒解決：merge 被擋（27 §3、22 §3）。
			expect(await mergeCodes(specSet)).toContain('merge.review_threads')
			// Agent 讀到留言串、改 r1、回覆並標成 ready。
			const listed = await call('list_review_threads', { anchorKind: 'node', anchorId: ids.r1 })
			expect((listed.threads as Json[]).map(thread => thread.id)).toEqual([threadId])
			const r1 = await call('get_semantic_node', { at: { changeSetId: specSet }, id: ids.r1 })
			await call('write_semantic_nodes', { changeSetId: specSet, operations: [{ op: 'update', id: ids.r1, data: { statement: '只有住戶（含租客）能開門。', anchors: [{ lifecycleId: ids.door, event: 'open', kind: 'permission' }] } }], expectedRevisions: { [ids.r1!]: r1.resource.revision } })
			await call('mark_review_thread_ready', { threadId, body: '改成「住戶（含租客）」。', at: { changeSetId: specSet } })
			expect((await admin.http('GET', `/api/projects/${slug}/review-threads/${threadId}`)).body.thread).toMatchObject({ state: 'ready' })
			// 人 resolve 並記錄 Decision（D76）。寫入讓核准作廢（D182），重新核准之後 merge。
			const decision = '住戶包含租客，不含訪客。'
			const resolved = await admin.http('POST', `/api/projects/${slug}/review-threads/${threadId}/resolve`, { at: { changeSetId: specSet }, decision })
			expect(resolved, JSON.stringify(resolved.body)).toMatchObject({ status: 200, body: { thread: { state: 'resolved', decision: { body: decision } } } })
			editableUntil = Date.parse(resolved.body.thread.archive.editableUntil as string)
			expect(blockingOf(await preview())).toEqual([])
			await approve(specSet)
			const specCommit = await mergeAndPush(specSet)
			expect(git(remote.path, 'show', `${specCommit}:.specdesk/semantic/rules/${ids.r1}.json`)).toContain('住戶（含租客）')

			// ---- 第 4 步：第二個變更集改被 Scenario 引用的 Rule（r2 的決策表）：Impact 列出那個 Scenario 和它的例子表每一列；開影響確認串之前
			// merge 被擋，確認之後可以 merge。
			const impactSet = (await call('open_change_set', { title: '決策表的規則改名' })).changeSet.id as string
			const r2 = await call('get_semantic_node', { at: { changeSetId: impactSet }, id: ids.r2 })
			const renamed = ACCESS_RULES.map(rule => ({ ...rule, key: `${rule.key as string}Role` }))
			await call('write_semantic_nodes', { changeSetId: impactSet, operations: [{ op: 'update', id: ids.r2, data: { statement: R2_STATEMENT, decisionTable: roleTable(renamed) } }], expectedRevisions: { [ids.r2!]: r2.resource.revision } })
			const impact = await call('get_impact', { changeSetId: impactSet })
			const affected = impact.affected as Json[]
			const s2 = await call('get_semantic_node', { at: { changeSetId: impactSet }, id: ids.s2 })
			const rowIds = (s2.node.data.examples.rows as Json[]).map(row => row.id as string)
			expect(rowIds).toHaveLength(2)
			// 讀法 (2)：算到節點（D247），r1 沒有改，示範 r1 的 s1 不受影響；s2 受影響，例子表的每一列都列出來，每列只有一個原因。
			expect(affected.filter(node => node.kind !== EXAMPLE_ROW_KIND).map(node => [node.kind, node.id, node.category, node.changed])).toEqual([['scenario', ids.s2, 'semantic', false]])
			const rows = affected.filter(node => node.kind === EXAMPLE_ROW_KIND)
			expect(rows.map(node => node.id as string).sort()).toEqual([...rowIds].sort())
			for (const row of rows) expect(row, JSON.stringify(row)).toMatchObject({ holder: ids.s2, category: 'semantic', via: [{ changed: ids.r2 }] })
			await call('mark_change_set_ready', { changeSetId: impactSet })
			await approve(impactSet)
			expect(await mergeCodes(impactSet)).toEqual(['merge.impact_confirmations', 'merge.impact_confirmations', 'merge.impact_confirmations'])
			// Agent 開影響確認串：照內容分類一串（27 §3.1），一定是阻擋性；人看過清單的寫入序號之後確認。
			const impactThread = await call('open_impact_thread', { changeSetId: impactSet, category: 'semantic', body: '決策表的規則改了名字，結果不變。' })
			expect(impactThread.threads as Json[]).toHaveLength(1)
			expect(impactThread.thread).toMatchObject({ kind: 'impact', blocking: true, impact: { category: 'semantic' } })
			// 開了、還沒確認：照樣擋（影響確認那一列，22 §3、D149）。
			expect(new Set(await mergeCodes(impactSet))).toEqual(new Set(['merge.impact_confirmations']))
			const confirmations = await call('get_impact_confirmations', { changeSetId: impactSet })
			expect((confirmations.resources as Json[]).map(item => item.status)).toEqual(['pending', 'pending', 'pending'])
			const confirmed = await admin.http('POST', `/api/projects/${slug}/review-threads/${impactThread.thread.id as string}/resolve`, { writeSequence: (await changeSetOf(impactSet)).writeSequence })
			expect(confirmed, JSON.stringify(confirmed.body)).toMatchObject({ status: 200, body: { thread: { state: 'resolved' } } })
			await mergeAndPush(impactSet)

			// ---- 第 7 步：Gherkin 匯出能被 `@cucumber/gherkin` 解析（在 main 上開一個只讀的變更集匯出 Feature，D250）。
			const readSet = (await call('open_change_set', { title: '匯出' })).changeSet.id as string
			const exported = await admin.http('GET', `/api/projects/${slug}/change-sets/${readSet}/semantic/features/${ids.f}/gherkin`)
			expect(exported.status, JSON.stringify(exported.body)).toBe(200)
			const document = parseGherkin(exported.body.files[0].content as string)
			expect(document.feature?.name).toBe('門禁')
			const scenarios = (document.feature?.children ?? []).flatMap(child => child.scenario ? [child.scenario] : [])
			// s1 一個 Scenario；s2 每一列一個（@spec:id:<列>、@spec:examples:<Scenario>，D321）。
			const tagsOf = (name: string) => scenarios.filter(item => item.tags.some(tag => tag.name === name)).length
			expect(tagsOf(`@spec:id:${ids.s1}`)).toBe(1)
			expect(tagsOf(`@spec:examples:${ids.s2}`)).toBe(2)
			for (const row of rowIds) expect(tagsOf(`@spec:id:${row}`)).toBe(1)
			expect((await admin.http('POST', `/api/projects/${slug}/change-sets/${readSet}/abandon`)).status).toBe(200)

			// 建置後的伺服器把證明交給 worker thread（D499，`server/plugins/05-claim-worker.ts`）：伺服器沒有別的地方可以算，worker 起不來時等也等不到結果。寫入不等，它的回應要嘛已經有這個矛盾，要嘛說還沒算完。
			const formulaSet = (await call('open_change_set', { title: '公式' })).changeSet.id as string
			const formula = await call('write_semantic_nodes', { changeSetId: formulaSet, operations: [
				{ op: 'create', kind: 'noun', data: { key: 'doorCount', title: '門數', definition: '門的數量。', type: { type: 'integer', min: '0', max: '9' } } },
				{ op: 'create', kind: 'rule', data: { parent: ids.f, statement: '多一扇門。', expression: { formulas: { moreDoors: { type: { type: 'integer', min: '0', max: '9' }, expression: { op: 'add', args: [{ noun: 'doorCount' }, { literal: { type: 'integer', value: '1' } }] } } } } } },
			] })
			const outOfRange = (list: unknown) => (list as Json[]).filter(item => item.code === 'formula.result_out_of_range').length
			expect(outOfRange(formula.validation) === 1 || formula.checks.complete === false, JSON.stringify(formula.checks)).toBe(true)
			const validated = await call('validate_change_set', { changeSetId: formulaSet, wait: true })
			expect(validated.checks.complete, JSON.stringify(validated.checks)).toBe(true)
			expect(outOfRange(validated.diagnostics)).toBe(1)
			expect((await admin.http('POST', `/api/projects/${slug}/change-sets/${formulaSet}/abandon`)).status).toBe(200)
		}
		finally {
			await agent.close()
		}

		// ---- 第 5、6 步（D431）：停掉子行程伺服器，同一個資料目錄和資料庫在這個行程裡起 runtime。
		const before = git(remote.path, 'rev-parse', 'refs/heads/main').trim()
		await server.stop()
		setPlatformConfig(loadPlatformConfig({ ...process.env, ...server.env }))
		await startPlatformDatabase(target.config)
		const runtime = startServerRuntime({ dataDirectory: server.dataDirectory, projects: getProjectService, allowLocalRemotes: true })
		runtimeStarted = true
		const clock = { now: Date.now() }
		// runtime 的排程沒有啟動；這個歸檔器是唯一動這個 clone 的歸檔，另外給一把 git 鎖（ServerRuntime 沒有公開它的鎖）。
		const archiver = createReviewArchiver({
			projects: getProjectService,
			repositories: runtime.repositories,
			reviews: getReviewThreadStore,
			workspaceSettings: () => runtime.workspaceSettings,
			merges: () => runtime.merges,
			dataDirectory: runtime.dataDirectory,
			writeGate: runtime.writeGate,
			gitLock: createProjectGitLock(),
			allowLocalRemotes: true,
			fetchNow: id => runtime.fetcher.fetchNow(id),
			mergeSigner: () => loadPlatformConfig({ ...process.env, ...server.env }).secretKey.changeSetMerges,
			now: () => clock.now,
			listProjects: async () => [projectId],
		})
		try {
			const store = await getReviewThreadStore()
			const hour = REVIEW_ARCHIVE_SETTING_LIMITS.offPeakHour.default
			// ---- 第 5 步：等待時間（Workspace 預設 24 小時）還沒過：到了離峰時段也不歸檔，留言串還在資料庫裡。時鐘撥到等待時間結束之前
			// 最近一次離峰時段的下一分鐘：第一次看到這個專案時只算最近一小時內的時段（`archiveDue`），所以這一輪真的會看等待時間。
			clock.now = latestArchiveSlot(editableUntil - MINUTE_MS, hour) + MINUTE_MS
			expect(clock.now).toBeLessThan(editableUntil)
			await archiver.runDue()
			expect(await store.get(projectId, threadId)).toBeDefined()
			expect(git(remote.path, 'rev-parse', 'refs/heads/main').trim()).toBe(before)
			// 等待時間過後的下一個離峰時段（UTC 3 點）：歸檔落在歸檔分支（預設是專案預設分支 main）。
			clock.now = latestArchiveSlot(editableUntil, hour) + DAY_MS + MINUTE_MS
			await archiver.runDue()
			expect(await store.get(projectId, threadId)).toBeUndefined()
			const archiveCommit = git(remote.path, 'rev-parse', 'refs/heads/main').trim()
			expect(archiveCommit).not.toBe(before)
			expect(git(remote.path, 'show', '-s', '--format=%(trailers:key=Specdesk-Kind,valueonly)', archiveCommit).trim()).toBe('archive')
			expect(git(remote.path, 'ls-tree', '-r', '--name-only', archiveCommit, `.specdesk/reviews/${threadId}`).trim()).toContain(`.specdesk/reviews/${threadId}/thread.json`)

			// ---- 第 6 步：對長期分支（main）產生 Feature 的 Implementation Context。
			await runtime.fetcher.fetchNow(projectId)
			const actor = { kind: 'account', accountId: admin.id } as const
			const context = await runtime.handoff.context(slug, actor, { at: { branch: 'main' }, scope: ids.f!, detail: 'summary' })
			expect(context.pinned.gitCommit).toBe(archiveCommit)
			// decisions 讀得到已經歸檔的 Decision（D76）。
			expect(context.decisions).toEqual([expect.objectContaining({ ref: threadId, anchor: { node: ids.r1 }, text: '住戶包含租客，不含訪客。' })])
			// lifecycles 有門的 Lifecycle（r1 錨定在它上面），readiness 有內容、沒有東西擋（讀法 (3)）。
			expect((context.lifecycles as readonly Json[]).map(item => item.ref)).toContain(ids.door)
			expect(context.readiness!.blocking).toEqual([])
			// advisory 有內容：門的事件和狀態沒有用語（未完成），介面 Feature 那條還沒有驗證依據的 Rule（覆蓋缺口）；都不擋（18 §2、11 §7.4）。
			const advisory = context.readiness!.advisory.map(entry => [entry.kind, entry.finding.code, entry.finding.node])
			expect(advisory).toEqual(expect.arrayContaining([
				['unfinished', 'lifecycle.event_wording_missing', ids.door],
				['unfinished', 'lifecycle.state_wording_missing', ids.door],
				['coverageGap', 'coverage.no_evidence', ids.c1],
			]))
			// items 分頁（MCP 的 `get_spec_materials` 用的分頁）：一頁一項，照 nextCursor 讀完和整份一樣。
			const paged: string[] = []
			let cursor: string | undefined
			do {
				const page = await runtime.handoff.page(slug, actor, { at: { branch: 'main' }, scope: ids.f!, limit: 1, ...(cursor ? { cursor } : {}) })
				// 第一頁帶整份的其他欄位（`pinned` 等），之後的頁只帶 `contextId`：都是同一份交接。
				expect(page.contextId).toBe(context.contextId)
				if (!cursor) expect(page).toMatchObject({ pinned: { gitCommit: archiveCommit }, totalItems: context.items.length })
				else expect(page).not.toHaveProperty('pinned')
				paged.push(...page.items.map(item => item.ref))
				cursor = page.nextCursor
			} while (cursor)
			expect(paged).toEqual(context.items.map(item => item.ref))
			expect(paged.length).toBeGreaterThan(1)
			expect(paged).toEqual(expect.arrayContaining([ids.f, ids.r1, ids.r2, ids.s1, ids.s2, ids.c1]))
		}
		finally {
			await archiver.close()
		}
	})
})
