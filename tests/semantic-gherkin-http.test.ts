import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { AstBuilder, GherkinClassicTokenMatcher, Parser } from '@cucumber/gherkin'
import { IdGenerator } from '@cucumber/messages'
import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import signInRoute from '../server/api/auth/sign-in.post'
import tokensPostRoute from '../server/api/projects/[slug]/tokens.post'
import changeSetsPostRoute from '../server/api/projects/[slug]/change-sets.post'
import abandonRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/abandon.post'
import featureGherkinRoute from '../server/api/projects/[slug]/change-sets/[changeSetId]/semantic/features/[nodeId]/gherkin.get'
import { generateUuidV7 } from '../src/domain/uuid-v7'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { applySemanticBatch } from '../src/platform/semantic/batch'
import type { LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { lifecyclePathTag } from '../src/platform/semantic/lifecycle-path-tag'
import { createSemanticNode } from '../src/platform/semantic/nodes'
import { createAccessGuardHandler } from '../src/server/access/http'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { resetTokenFailureLimiter, resetTokenService } from '../src/server/platform-tokens'
import { closeServerRuntime, getServerRuntime, startServerRuntime } from '../src/server/runtime'
import { createPasswordAccount, signIn } from './support/accounts'
import { createTestDatabase, type TestDatabaseTarget } from './support/database'
import { createG0Project, type G0Project } from './support/g0'
import { keyViewOf, lifecycleIds } from './support/lifecycle-elements'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { currentManifest } from './support/workspace-layout'

// 驗收依據（P1-06，docs/plan/phase-1.md）：「匯出結果能被 `@cucumber/gherkin` 解析；tag 的寫法和 spec-tool 相同；關鍵字語言可以
// 切換」，經過 HTTP。11 §2「第 1 階段的最小匯出」（D250、D336）：透過 API 匯出，範圍是一個 Feature（沒有 Contract）；24 §1（D250）：
// 不另外提供 MCP 工具。讀取的權限照讀變更集（D122：所有成員都能讀；29 §3、22 §1.2：session cookie 或那個專案的 Bearer token；
// 不是成員的人得到 404，不能拿參數探測）。匯出本身的行為在 semantic-gherkin.test.ts。

let server: Server
let origin: string
let database: TestDatabaseTarget
let g0: G0Project
let adminHeaders: Record<string, string>
let adminId: string

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>

async function call(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Readonly<{ status: number; body: Json }>> {
	const response = await fetch(`${origin}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
	return { status: response.status, body: await response.json() as Json }
}

async function cookieOf(account: Readonly<{ username: string; password: string }>): Promise<Record<string, string>> {
	const cookie = await signIn(origin, account)
	return { 'cookie': `${cookie.name}=${cookie.value}`, origin, 'content-type': 'application/json' }
}

beforeAll(async () => {
	database = await createTestDatabase('sqlite')
	setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
	await startPlatformDatabase(database.config)
	const admin = await createPasswordAccount({ admin: false, accounts: await getAccountService() })
	adminId = admin.id
	const services = { projects: await getProjectService(), repositories: await getProjectRepositoryStore(), accounts: await getAccountService() }
	// main 上已經有 Workspace；專案管理另外拿 PM 範本（`semantic.write`），可以在變更集裡寫語意節點。
	g0 = await createG0Project(services, { adminAccountId: admin.id, templates: ['project-admin', 'project-settings', 'pm'], prepare: async (workTree) => {
		await mkdir(join(workTree, '.specdesk'), { recursive: true })
		await writeFile(join(workTree, '.specdesk', 'workspace.json'), resourceJsonBytes(currentManifest()))
	} })
	startServerRuntime({ projects: getProjectService, allowLocalRemotes: true, changeSetBackupDelayMs: 60_000 })
	await getServerRuntime().fetcher.fetchNow(g0.projectId)
	const app = createApp()
	app.use(createLoopbackGuardHandler({}))
	app.use(createAccessGuardHandler())
	const router = createRouter()
	router.post('/api/auth/sign-in', signInRoute)
	router.post('/api/projects/:slug/tokens', tokensPostRoute)
	router.post('/api/projects/:slug/change-sets', changeSetsPostRoute)
	router.post('/api/projects/:slug/change-sets/:changeSetId/abandon', abandonRoute)
	router.get('/api/projects/:slug/change-sets/:changeSetId/semantic/features/:nodeId/gherkin', featureGherkinRoute)
	app.use(router)
	server = createServer(toNodeListener(app))
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	adminHeaders = await cookieOf(admin)
})

afterAll(async () => {
	await new Promise<void>(resolve => server.close(() => resolve()))
	await closeServerRuntime()
	await closePlatformDatabase()
	resetProjectService()
	resetAccountService()
	resetTokenService()
	resetTokenFailureLimiter()
	await g0.remote.dispose()
	await database.dispose()
})

/** 開一個變更集，寫一個 Feature（一條 Rule）、一個政策 Feature（一條 constrains 第一個 Feature 的 Rule）和兩個 Scenario。寫入不經過 HTTP。 */
async function changeSetWithSpec() {
	const opened = await call('POST', `/api/projects/${g0.slug}/change-sets`, adminHeaders, { title: '語意規格' })
	expect(opened.status).toBe(201)
	const id = opened.body.changeSet.id as string
	const written = await getServerRuntime().changeSets.write(g0.projectId, id, { kind: 'account', accountId: adminId }, {
		categories: ['semantic'],
		run: async (engine) => {
			const feature = await createSemanticNode(engine, 'feature', { title: '變更集', summary: 'S' })
			const rule = (await createSemanticNode(engine, 'rule', { parent: feature.id, statement: [{ text: '標題必填' }] })).id
			const policy = await createSemanticNode(engine, 'feature', { title: 'CLI', summary: 'S' })
			const policyRule = (await createSemanticNode(engine, 'rule', { parent: policy.id, statement: [{ text: '輸出 JSON' }], constrains: [feature.id] })).id
			const onRule = await createSemanticNode(engine, 'scenario', { title: '沒有標題', steps: [{ keyword: 'given', text: '已登入' }, { keyword: 'when', text: '開變更集' }, { keyword: 'then', text: '被拒絕' }, { keyword: 'then', text: '看到原因' }], demonstrates: [rule] })
			const onPolicyRule = await createSemanticNode(engine, 'scenario', { title: '執行 CLI', steps: [{ keyword: 'when', text: '執行' }, { keyword: 'then', text: '輸出 JSON' }], demonstrates: [policyRule] })
			return { feature: feature.id, rule, policy: policy.id, policyRule, onRule: onRule.id, onPolicyRule: onPolicyRule.id }
		},
	})
	expect(written.written).toBe(true)
	return { id, ...written.result }
}

function parse(content: string) {
	return new Parser(new AstBuilder(IdGenerator.incrementing()), new GherkinClassicTokenMatcher()).parse(content)
}

describe('Gherkin export over HTTP', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, () => {
	it('exports a Feature of a change set as one .feature file in the chosen keyword language (acceptance; 11 §2, D250, D336)', async () => {
		const spec = await changeSetWithSpec()
		const base = `/api/projects/${g0.slug}/change-sets/${spec.id}/semantic`
		const english = await call('GET', `${base}/features/${spec.feature}/gherkin`, adminHeaders)
		expect(english).toMatchObject({ status: 200, body: { language: 'en', files: [{ name: `${spec.feature}.feature` }], diagnostics: [] } })
		expect(english.body.files).toHaveLength(1)
		expect(english.body.files[0].content).toBe([
			'Feature: 變更集',
			`  @spec:id:${spec.onRule}`,
			`  @spec:demonstrates:${spec.rule}`,
			'  Scenario: 沒有標題',
			'    Given 已登入',
			'    When 開變更集',
			'    Then 被拒絕',
			'    And 看到原因',
			'',
		].join('\n'))
		expect(parse(english.body.files[0].content).feature?.children.map(child => child.scenario?.name)).toEqual(['沒有標題'])

		const chinese = await call('GET', `${base}/features/${spec.feature}/gherkin?language=zh-TW`, adminHeaders)
		expect(chinese).toMatchObject({ status: 200, body: { language: 'zh-TW' } })
		expect(chinese.body.files[0].content).toMatch(/^# language: zh-TW\n功能: 變更集\n/u)
		expect(parse(chinese.body.files[0].content).feature?.children[0]?.scenario?.steps.map(step => step.keyword)).toEqual(['假如', '當', '那麼', '而且'])

		// 共用政策的 Feature 一樣用 features 路由匯出（D336 之後沒有 Contract 的路由）。
		const policy = await call('GET', `${base}/features/${spec.policy}/gherkin?language=de`, adminHeaders)
		expect(policy).toMatchObject({ status: 200, body: { language: 'de', files: [{ name: `${spec.policy}.feature` }] } })
		const document = parse(policy.body.files[0].content)
		expect(document.feature?.name).toBe('CLI')
		expect(document.feature?.children.map(child => child.scenario?.tags.map(tag => tag.name))).toEqual([[`@spec:id:${spec.onPolicyRule}`, `@spec:demonstrates:${spec.policyRule}`]])
	})

	// P1-22（11 §2、§7.5）：模型衍生的 Scenario 由參數另外要求，輸出成另一個檔案；參數不對時在權限檢查之後回 400。規則在 derived-paths.test.ts。
	it('adds the derived Scenarios of the anchored Lifecycle as another file when derived=true (P1-22, 11 §2, §7.5)', async () => {
		const opened = await call('POST', `/api/projects/${g0.slug}/change-sets`, adminHeaders, { title: '衍生' })
		const changeSetId = opened.body.changeSet.id as string
		const door = {
			subject: { title: '門', summary: '開、關' },
			model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } },
			events: { open: { title: '開門' }, close: { title: '關門' } },
			states: { closed: { narrative: '門是關的' }, opened: { narrative: '門是開的' } },
		}
		const written = await getServerRuntime().changeSets.write(g0.projectId, changeSetId, { kind: 'account', accountId: adminId }, {
			categories: ['semantic'],
			run: async engine => {
				const { aliases } = await applySemanticBatch(engine, { operations: [
				{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: keyViewOf(door) },
				{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門', summary: 'S' } },
				{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '關著的門可以開', anchors: [{ lifecycleId: 'tmp:l', event: 'open', kind: 'invariant' }] } },
			] })
				const ids = lifecycleIds((await engine.collection('lifecycle').read(aliases['tmp:l']!))!.data as unknown as LifecycleElements)
				return { ...aliases, 'event:open': ids.event('open'), 'event:close': ids.event('close') } as Record<string, string>
			},
		})
		const lifecycleId = written.result['tmp:l']!
		// @spec:path: 由 Lifecycle ID 和事件的元素 ID 算出（D348），改事件的 key 不變。
		const [openClose, open] = [lifecyclePathTag(lifecycleId, [written.result['event:open']!, written.result['event:close']!]), lifecyclePathTag(lifecycleId, [written.result['event:open']!])]
		const path = `/api/projects/${g0.slug}/change-sets/${changeSetId}/semantic/features/${written.result['tmp:f']!}/gherkin`
		const exported = await call('GET', `${path}?derived=true&language=zh-TW`, adminHeaders)
		expect(exported).toMatchObject({ status: 200, body: { language: 'zh-TW', diagnostics: [], files: [{ name: `${written.result['tmp:f']}.feature` }, { name: `${lifecycleId}.derived.feature`, derived: { lifecycleId, coverage: 'effects', compact: false, status: 'complete', cases: 2 } }] } })
		// 劇本的先後跟著衍生路徑在 ID 名稱上的順序（D337），元素 ID 是隨機的，所以逐段比對、不比先後。
		const content: string = exported.body.files[1].content
		expect(content.startsWith('# language: zh-TW\n功能: 門\n')).toBe(true)
		expect(content.slice('# language: zh-TW\n功能: 門\n'.length).split(/\n(?= {2}@spec:lifecycle:)/u).sort()).toEqual([
			[
				`  @spec:lifecycle:${lifecycleId}`,
				`  @spec:path:${openClose}`,
				'  劇本: 關門',
				'    假如門是開的',
				'    當關門',
				'    那麼門是關的',
				'',
			].join('\n'),
			[
				`  @spec:lifecycle:${lifecycleId}`,
				`  @spec:path:${open}`,
				'  劇本: 開門',
				'    假如門是關的',
				'    當開門',
				'    那麼門是開的',
				'',
			].join('\n'),
		].sort())
		expect(parse(content).feature?.children.map(child => child.scenario?.tags.map(tag => tag.name)).sort()).toEqual([[`@spec:lifecycle:${lifecycleId}`, `@spec:path:${openClose}`], [`@spec:lifecycle:${lifecycleId}`, `@spec:path:${open}`]].sort())
		expect((await call('GET', `${path}?derived=true&compact=true`, adminHeaders)).body.files[1].derived).toMatchObject({ compact: true, cases: 1 })
		expect((await call('GET', path, adminHeaders)).body.files).toHaveLength(1)
		for (const query of ['derived=maybe', 'coverage=effects', 'derived=true&coverage=edges', 'derived=true&derived=true'])
			expect(await call('GET', `${path}?${query}`, adminHeaders), query).toMatchObject({ status: 400, body: { code: 'gherkin.invalid_option' } })
		// 參數的檢查在權限之後：不是成員的人照樣得到 404。
		const outsider = await cookieOf(await createPasswordAccount({ accounts: await getAccountService() }))
		expect(await call('GET', `${path}?derived=maybe`, outsider)).toMatchObject({ status: 404, body: { code: 'project.not_found' } })
	})

	it('refuses an unofficial language code and reports missing or mistyped nodes as not found', async () => {
		const spec = await changeSetWithSpec()
		const base = `/api/projects/${g0.slug}/change-sets/${spec.id}/semantic`
		expect(await call('GET', `${base}/features/${spec.feature}/gherkin?language=zh-tw`, adminHeaders)).toMatchObject({ status: 400, body: { code: 'gherkin.unsupported_language' } })
		expect(await call('GET', `${base}/features/${spec.feature}/gherkin?language=en&language=fr`, adminHeaders)).toMatchObject({ status: 400, body: { code: 'gherkin.unsupported_language' } })
		expect(await call('GET', `${base}/features/${generateUuidV7()}/gherkin`, adminHeaders)).toMatchObject({ status: 404, body: { status: 'not_found', code: 'gherkin.node_not_found' } })
		expect(await call('GET', `${base}/features/${spec.rule}/gherkin`, adminHeaders)).toMatchObject({ status: 404, body: { code: 'gherkin.node_not_found' } })
		expect((await call('GET', `/api/projects/${g0.slug}/change-sets/${generateUuidV7()}/semantic/features/${spec.feature}/gherkin`, adminHeaders)).status).toBe(404)
	})

	it('lets every member and that project\'s token read the export, and nobody else, without probing by parameters (D122, 22 §1.2)', async () => {
		const spec = await changeSetWithSpec()
		const path = `/api/projects/${g0.slug}/change-sets/${spec.id}/semantic/features/${spec.feature}/gherkin`
		// 沒有任何語意權限的成員（只有「專案設定」）也能讀。
		const settingsOnly = await createPasswordAccount({ accounts: await getAccountService() })
		const projects = await getProjectService()
		const settingsRole = (await projects.listRoles(g0.projectId, { kind: 'cli', label: 'test' })).find(role => role.template === 'project-settings')!.id
		await projects.addMember(g0.projectId, { accountId: settingsOnly.id, roleIds: [settingsRole] }, { kind: 'cli', label: 'test' })
		expect(await call('GET', path, await cookieOf(settingsOnly))).toMatchObject({ status: 200, body: { language: 'en' } })
		const created = await call('POST', `/api/projects/${g0.slug}/tokens`, adminHeaders, { name: 'CI', type: 'agent', expiresInDays: 30, permissions: ['config.write'] })
		expect(created.status).toBe(201)
		expect(await call('GET', `${path}?language=fr`, { authorization: `Bearer ${created.body.secret as string}` })).toMatchObject({ status: 200, body: { language: 'fr' } })
		const outsider = await cookieOf(await createPasswordAccount({ accounts: await getAccountService() }))
		expect(await call('GET', path, outsider)).toMatchObject({ status: 404, body: { code: 'project.not_found' } })
		expect(await call('GET', `${path}?language=nope`, outsider)).toMatchObject({ status: 404, body: { code: 'project.not_found' } })
		const platformAdmin = await cookieOf(await createPasswordAccount({ admin: true, accounts: await getAccountService() }))
		expect(await call('GET', path, platformAdmin)).toMatchObject({ status: 404, body: { code: 'project.not_found' } })
		expect((await call('GET', path, {})).status).toBe(401)
	})
})
