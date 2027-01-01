import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { claimInSlice, claimWorld } from '../src/platform/semantic/claim-job'
import { setClaimExecutor } from '../src/platform/semantic/claim-runner'
import { answerStateClaim, askedClaim, stoppedStateClaim } from '../src/platform/semantic/state-claim'
import { constructsUsed } from '../src/platform/semantic/state-model/constructs'
import { relevantTo } from '../src/platform/semantic/state-model/relevant'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { closeServerRuntime, startServerRuntime } from '../src/server/runtime'
import { connectMcp, httpClient, type HttpClient, type Json } from './support/acceptance-server'
import { createPasswordAccount, signIn } from './support/accounts'
import { startApiApp } from './support/api-app'
import { createTestDatabase, type TestDatabaseTarget } from './support/database'
import { useSlicedClaims } from './support/expressions'
import { createG0Project, type G0Project } from './support/g0'
import { does, flag, n, number, plus, TRUE } from './support/state-claim'
import { cmp, FEATURE, int, lit, noun, rule, yes } from './support/state-model'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 狀態模型的主張走一次真的服務（17 §5.4、§9，計畫 4a (3)）：同一個行程的 HTTP 和 MCP，開放主張的開關只有這裡打開。驗收：
// (V1) Agent 透過 MCP 寫主張，`validate` 帶 `wait` 看到反例和走法，merge 被擋；改好之後 merge 得了。
// (V2) 走得到的不合型別是這次造成的、既有的那一筆不是時，merge 只擋前者（D594 (4)）；人在節點的清單裡選得到它，豁免之後 merge 得了。
// (V3) 讀取和交接在 HTTP 和 MCP 給同一份；交接列出受影響的主張。
// (V4) 用完 CPU 時間的主張，`recheck` 經 HTTP 和 MCP 都真的再算一次；只帶 `wait` 最多自動再算一次。

vi.mock('../src/platform/semantic/claims-open', () => ({ CLAIMS_OPEN: true }))

const FLOW_MS = 300_000
/** 寫了這個數的主張一律用完 CPU 時間。 */
const SLOW = 987_654

describe('claims through the real services (17 §9)', { timeout: FLOW_MS }, () => {
	let database: TestDatabaseTarget
	let project: G0Project
	let app: Awaited<ReturnType<typeof startApiApp>>
	let http: HttpClient
	let agent: Awaited<ReturnType<typeof connectMcp>>
	let pm: string
	let base: string
	let slowRuns = 0

	beforeAll(async () => {
		database = await createTestDatabase('sqlite')
		setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
		await startPlatformDatabase(database.config)
		const admin = await createPasswordAccount({ accounts: await getAccountService() })
		const projects = await getProjectService()
		project = await createG0Project({ projects, repositories: await getProjectRepositoryStore() }, { adminAccountId: admin.id, templates: ['project-admin', 'project-settings', 'pm'], prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk')) })
		startServerRuntime({ projects: getProjectService, allowLocalRemotes: true, changeSetBackupDelayMs: 60_000 })
		// 沒有對照過的寫法在產品裡一律沒有查完；這裡全部當成對照過。
		setClaimExecutor(async (job) => {
			if (job.subject.kind !== 'stateClaim') return structuredClone(await claimInSlice(structuredClone(job)))
			if (JSON.stringify(job.subject.content).includes(String(SLOW))) {
				slowRuns++
				return stoppedStateClaim('cpu')
			}
			const world = claimWorld(structuredClone(job))
			const claim = askedClaim(job.subject)
			return structuredClone(answerStateClaim(world, job.subject, { maxTime: 20_000, compared: new Set(constructsUsed(world, relevantTo(world, claim), claim, job.subject.rule).keys()) }))
		})
		app = await startApiApp()
		const cookie = await signIn(app.origin, admin)
		http = httpClient(app.origin, { cookie: `${cookie.name}=${cookie.value}` })
		base = `/api/projects/${project.slug}`
		pm = ((await http('GET', `${base}/roles`)).body.roles as Json[]).find(role => role.template === 'pm')!.id as string
		const token = await http('POST', `${base}/tokens`, { name: 'Agent', type: 'agent', expiresInDays: 30, permissions: ['semantic.write'] })
		agent = await connectMcp(app.origin, project.slug, token.body.secret as string)
	}, FLOW_MS)

	afterAll(async () => {
		await agent?.close()
		await app?.close()
		await closeServerRuntime()
		await closePlatformDatabase()
		useSlicedClaims()
		resetProjectService()
		resetAccountService()
		resetTokenService()
		resetTokenFailureLimiter()
		setPlatformConfig(undefined)
		await project?.remote.dispose()
		await database?.dispose()
	}, FLOW_MS)

	async function call(name: string, args: Json): Promise<Json> {
		const { isError, body } = await agent.call(name, args)
		expect(isError, `${name}: ${JSON.stringify(body)}`).toBe(false)
		return body
	}
	async function ok(method: string, path: string, body?: unknown): Promise<Json> {
		const answered = await http(method, `${base}/${path}`, body)
		expect([200, 201], `${method} ${path}: ${JSON.stringify(answered.body)}`).toContain(answered.status)
		return answered.body
	}
	async function approve(id: string) {
		const { writeSequence, targetGeneration } = (await ok('GET', `change-sets/${id}`)).changeSet as Json
		await ok('POST', `change-sets/${id}/approvals`, { writeSequence, targetGeneration, roleIds: [pm] })
	}
	const refused = async (id: string) => {
		const answered = await http('POST', `${base}/change-sets/${id}/merge`, {})
		expect(answered.status, JSON.stringify(answered.body)).toBe(409)
		return (answered.body.diagnostics as Json[]).map(item => item.code as string)
	}
	/** 擋 merge 的診斷：代碼和走法有幾步。 */
	const blocking = (validation: Json) => (validation.diagnostics as Json[]).filter(item => item.blocksMerge).map(item => [item.code, item.reached?.path.steps.length])
	/** 人在節點上開留言串、挑清單裡的那一筆豁免（Workbench 打同一組路由）。 */
	async function waive(id: string, node: string, code: string) {
		const at = { changeSetId: id }
		const view = await ok('GET', `semantic/nodes/${node}?changeSetId=${id}`)
		const finding = ((view.contradictions ?? []) as Json[]).find(item => item.code === code)
		expect(finding, JSON.stringify(view)).toBeDefined()
		const { thread } = await ok('POST', 'review-threads', { anchor: { node }, at, body: '先留著。', blocking: false })
		const resolved = await ok('POST', `review-threads/${thread.id as string}/resolve`, { at, decision: { body: '下一版改。', kind: 'waive', finding: { code, node, path: finding!.path } } })
		expect(resolved.thread.decision).toMatchObject({ kind: 'waive', finding: { code } })
		return finding!
	}
	const claimOf = (most: number) => ({ claims: { cap: { kind: 'invariant', title: '數量有上限', assert: cmp('lte', n('a'), int(most)) } } })

	it('writes, validates, blocks, fixes or waives, merges and hands off', async () => {
		// ---- (V1) MCP
		const first = (await call('open_change_set', { title: '主張' })).changeSet.id as string
		const written = await call('write_semantic_nodes', { changeSetId: first, operations: [
			FEATURE, number('a', 0), ...does('add', { a: plus('a', 1) }, { when: cmp('lt', n('a'), int(2)) }),
			// 賣出要先開門，但是沒有操作會開：庫存扣到負的在模型上找得到，從一開始走不到。
			flag('open'), ...does('shut', { open: lit('boolean', false) }), noun('stock', { type: 'integer', min: '0', max: '3' }, { initial: '1', per: 'system' }), ...does('sell', { stock: plus('stock', -1) }, { when: yes(n('open')) }),
			rule('tmp:cap', { statement: '數量有上限。', expression: claimOf(1) }),
			rule('tmp:few', { statement: '庫存不多。', expression: { claims: { few: { kind: 'invariant', assert: cmp('lte', n('stock'), int(3)) } } } }),
		] })
		const ids = written.aliases as Record<string, string>
		const found = await call('validate_change_set', { changeSetId: first, wait: true })
		expect((found.diagnostics as Json[]).filter(item => item.level === 'error'), JSON.stringify(found.diagnostics)).toEqual([])
		expect(blocking(found).sort()).toEqual([['claim.counterexample', undefined], ['effect.result_out_of_range', undefined]])
		const read = await call('get_semantic_node', { at: { changeSetId: first }, id: ids['tmp:cap'] })
		expect(read.claims[0]).toMatchObject({ key: 'cap', checked: true, result: { conclusion: 'fails', path: { steps: [{ operation: { key: 'add' } }, { operation: { key: 'add' } }] } } })
		// 讀取和匯出也照開放的規則檢查，不說主張還不能寫。
		expect(read.diagnostics).toEqual([])
		expect(JSON.stringify(await ok('GET', `change-sets/${first}/semantic/features/${ids['tmp:f']}/gherkin`))).not.toContain('not_supported_yet')
		await call('mark_change_set_ready', { changeSetId: first })
		await approve(first)
		expect((await refused(first)).sort()).toEqual(['claim.counterexample', 'effect.result_out_of_range', 'merge.new_contradiction'])
		await call('write_semantic_nodes', { changeSetId: first, operations: [{ op: 'update', id: ids['tmp:cap'], data: { statement: '數量有上限。', expression: claimOf(2) } }], expectedRevisions: { [ids['tmp:cap']!]: read.resource.revision } })
		expect(blocking(await call('validate_change_set', { changeSetId: first, wait: true }))).toEqual([['effect.result_out_of_range', undefined]])
		await waive(first, ids['tmp:sell']!, 'effect.result_out_of_range')
		await approve(first)
		expect(await ok('POST', `change-sets/${first}/merge`, {})).toMatchObject({ changeSet: { state: 'merged' } })

		// ---- (V2) HTTP：加一個會開門的操作，庫存就真的扣得到負的。
		const second = (await ok('POST', 'change-sets', { title: '開門' })).changeSet.id as string
		await call('write_semantic_nodes', { changeSetId: second, operations: JSON.parse(JSON.stringify(does('start', { open: TRUE })).replaceAll('tmp:f"', `${ids['tmp:f']}"`)) as Json[] })
		const again = await ok('GET', `change-sets/${second}/validation?wait=true&recheck=true`)
		expect(blocking(again)).toEqual([['claim.out_of_range_reached', 3]])
		expect(await call('validate_change_set', { changeSetId: second, wait: true, recheck: true })).toEqual(again)
		await ok('POST', `change-sets/${second}/ready`)
		const confirm = await ok('GET', `change-sets/${second}/impact-confirmations`)
		for (const category of new Set((confirm.resources as Json[]).filter(item => item.status !== 'confirmed').map(item => item.category as string))) {
			const { thread } = await ok('POST', `change-sets/${second}/impact-threads`, { category, body: '看過了。' })
			await ok('POST', `review-threads/${thread.id as string}/resolve`, { writeSequence: ((await ok('GET', `change-sets/${second}`)).changeSet as Json).writeSequence })
		}
		await approve(second)
		expect(await refused(second)).toEqual(['merge.new_contradiction', 'claim.out_of_range_reached'])
		// 豁免既有的那一筆（在現在的內容上，綁定有效）不會連走得到的那一筆一起豁免。
		await waive(second, ids['tmp:sell']!, 'effect.result_out_of_range')
		const waived = ((await ok('GET', `handoff?changeSetId=${second}&scope=${ids['tmp:f']}`)).readiness.advisory as Json[]).filter(item => item.waiver)
		expect(waived.map(item => item.finding.code)).toEqual(['effect.result_out_of_range'])
		expect(await refused(second)).toEqual(['merge.new_contradiction', 'claim.out_of_range_reached'])
		expect(blocking(await ok('GET', `change-sets/${second}/validation?wait=true`))).toEqual([['claim.out_of_range_reached', 3]])
		expect((await waive(second, ids['tmp:sell']!, 'claim.out_of_range_reached')).reached).toHaveLength(1)
		expect(blocking(await ok('GET', `change-sets/${second}/validation?wait=true`))).toEqual([])
		expect(await ok('POST', `change-sets/${second}/merge`, {})).toMatchObject({ changeSet: { state: 'merged' } })

		// ---- (V3) 合併之後的交接
		const handoff = await ok('GET', `handoff?branch=main&scope=${ids['tmp:f']}`)
		expect((handoff.affectedClaims as Json[]).map(item => [item.key, item.checked, item.conclusion]).sort()).toEqual([['cap', true, 'holds'], ['few', true, 'undecided']])
		const entries = [...handoff.readiness.blocking, ...handoff.readiness.advisory] as Json[]
		expect(entries.filter(item => item.finding.node === ids['tmp:sell'] && item.kind === 'knownContradiction').map(item => [item.finding.code, item.reached?.path.steps.length])).toEqual([['effect.result_out_of_range', 3]])
		const materials = await call('get_spec_materials', { at: { branch: 'main' }, scope: ids['tmp:f'] })
		expect([materials.affectedClaims, materials.readiness]).toEqual([handoff.affectedClaims, handoff.readiness])
		// 範圍只有主張、沒有賣出這個操作時，準備度不列；主張自己的結果照樣帶走法（D596 (2)）。
		const alone = await call('get_spec_materials', { at: { branch: 'main' }, scope: ids['tmp:few'], detail: 'full' })
		expect([...alone.readiness.blocking, ...alone.readiness.advisory].filter((item: Json) => item.finding.node === ids['tmp:sell'])).toEqual([])
		expect((alone.items as Json[])[0]!.content.claims[0].result.outOfRange.map((item: Json) => [item.operation.key, item.path.steps.length])).toEqual([['sell', 3]])

		// ---- (V4) 用完 CPU 時間的主張
		const third = (await ok('POST', 'change-sets', { title: '再算一次' })).changeSet.id as string
		await call('write_semantic_nodes', { changeSetId: third, operations: [{ op: 'create', kind: 'rule', alias: 'tmp:slow', data: { parent: ids['tmp:f'], statement: '要算很久。', expression: claimOf(SLOW) } }] })
		const waiting = `change-sets/${third}/validation?wait=true`
		for (let at = 0; at < 2; at++) expect((await ok('GET', waiting)).checks.complete).toBe(true)
		expect(slowRuns).toBe(2)
		await ok('GET', waiting)
		await call('validate_change_set', { changeSetId: third, wait: true })
		expect(slowRuns).toBe(2)
		await ok('GET', `${waiting}&recheck=true`)
		expect(slowRuns).toBe(3)
		await call('validate_change_set', { changeSetId: third, wait: true, recheck: true })
		expect(slowRuns).toBe(4)
	})
})
