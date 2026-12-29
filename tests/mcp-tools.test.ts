import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { createSpecdeskMcpHttpHandler, mcpAuthInfo } from '../src/mcp/server'
import { MCP_TOOLS, RENAMED_MCP_TOOLS, toolCallRefusal, toolListed, type McpCallContext, type McpServices, type McpTool } from '../src/mcp/tools'
import { AGENT_TOKEN_UNGRANTABLE_KEYS } from '../src/platform/projects/permissions'
import type { OptionalModule } from '../src/platform/workspace/settings'
import { closeServerRuntime, onServerRuntimeClose, startServerRuntime } from '../src/server/runtime'

// 驗收依據：24 §1（依權限列出工具 D122、依模組列出工具 D46；核准和 merge 不提供 MCP 工具）、22 §1.2（Agent token 拿不到的權限）、
// 29 §8（各狀態開放的介面）、D223（寫入和變更集操作的工具一律帶變更集 ID）。

function context(overrides: Partial<Readonly<{ permissions: readonly string[]; modules: readonly OptionalModule[]; archived: boolean; credentialsFailed: boolean; phase: 'uninitialized' | 'ready' }>> = {}): McpCallContext {
	const permissions = (overrides.permissions ?? ['config.write']) as McpCallContext['identity']['permissions']
	return {
		projectId: 'project-1',
		slug: 'demo',
		actor: { kind: 'account', accountId: 'account-1', via: { tokenId: 'token-1', projectId: 'project-1', permissions } },
		identity: { tokenId: 'token-1', type: 'agent', name: 'Agent', projectId: 'project-1', account: { id: 'account-1', username: 'mei', displayName: 'Mei' }, roleIds: null, memberRoleIds: [], permissions, expiresAt: Date.now() + 60_000 },
		state: { phase: overrides.phase ?? 'ready', archived: overrides.archived ?? false, credentialsFailed: overrides.credentialsFailed ?? false, deleted: false },
		modules: overrides.modules ?? [],
	}
}

/** UI 模組的工具（第 0 階段還沒有，測試用的合成工具）。 */
const uiTool: McpTool = {
	name: 'list_views',
	title: 'List views',
	description: 'test',
	module: 'ui',
	operation: 'content.read',
	listing: 'everyone',
	readOnly: true,
	input: z.object({}).strict(),
	run: async () => ({ views: [] }),
}

const services = {} as McpServices

describe('the MCP tool catalog (P0-17)', () => {
	it('names every tool once, and offers nothing an Agent token may never do (22 §1.2, §2)', () => {
		const names = MCP_TOOLS.map(item => item.name)
		expect(new Set(names).size).toBe(names.length)
		for (const definition of MCP_TOOLS) {
			expect(AGENT_TOKEN_UNGRANTABLE_KEYS as readonly string[], definition.name).not.toContain(definition.listing)
			expect(['changeset.approve', 'changeset.merge', 'branch.merge', 'branch.create', 'release.tag', 'thread.finalize', 'project.admin', 'project.setup']).not.toContain(definition.operation)
		}
	})

	it('says nothing about Partitions in any title, description or input schema: the core has none (D475)', () => {
		for (const definition of MCP_TOOLS) {
			const advertised = JSON.stringify({ title: definition.title, description: definition.description, input: z.toJSONSchema(definition.input, { io: 'input', unrepresentable: 'any' }) })
			expect(advertised, definition.name).not.toMatch(/partition/iu)
		}
	})

	it('takes a changeSetId on every tool that acts on a change set; there is no default change set (D223)', () => {
		// Review 留言串（P1-10）不綁分支和變更集（27 §1）：看的版本寫在 `at`，不是 `changeSetId` 參數。收件匣和 mention 的對象（P1-12）
		// 是整個專案的。交接（W-03h1）和測試依據覆蓋（D425）的來源也寫在 `at`：長期分支或變更集，由呼叫端指定，沒有預設值（D84），所以什麼都不給時拒絕。
		const projectWide = new Set(['get_identity', 'list_change_sets', 'open_change_set', 'list_change_set_backups', 'get_workspace_settings', 'list_review_threads', 'get_review_thread', 'open_review_thread', 'reply_review_thread', 'mark_review_thread_ready', 'reopen_review_thread', 'list_mention_targets', 'list_inbox', 'get_spec_materials', 'get_coverage'])
		const handoff = MCP_TOOLS.find(item => item.name === 'get_spec_materials')!
		expect(handoff.input.safeParse({}).success).toBe(false)
		expect(handoff.input.safeParse({ scope: 'f' }).success).toBe(false)
		expect(handoff.input.safeParse({ at: { branch: 'main' }, scope: 'f' }).success).toBe(true)
		expect(handoff.input.safeParse({ at: { changeSetId: 'c' }, scope: 'f' }).success).toBe(true)
		expect(handoff.input.safeParse({ at: { branch: 'main', changeSetId: 'c' }, scope: 'f' }).success).toBe(false)
		for (const definition of MCP_TOOLS) {
			const shape = definition.input.shape as Record<string, z.ZodType>
			if (projectWide.has(definition.name)) expect(Object.hasOwn(shape, 'changeSetId') && definition.name !== 'list_review_threads', definition.name).toBe(false)
			else expect(definition.input.safeParse({}).success, definition.name).toBe(false)
			// 讀內容的工具寫在 `at`（Issue #265，下一題列出是哪些），其他的是頂層的 `changeSetId`；兩個不會都有。
			if (!projectWide.has(definition.name)) expect(['changeSetId', 'at'].filter(field => Object.hasOwn(shape, field)), definition.name).toHaveLength(1)
		}
	})

	// Issue #265（owner 2026-12-17 選定的 B3 a'）：讀內容的工具統一收 `at: { changeSetId } | { branch }`；舊的頂層 `changeSetId`
	// 曾經是別名，2026-12-29 拿掉（D477 (4)，spec-migration-record §4.8），拒絕時訊息指向 `at`；以變更集為對象的工具（validate、get_changes、get_impact、寫入等）維持頂層 `changeSetId`（D223）。
	// 兩邊都列出來：新增一個收 changeSetId 的工具時，要決定它屬於哪一邊。
	it('takes at on the tools that read content, refuses the old top-level changeSetId there and says to use at, and keeps changeSetId on the tools about a change set (Issue #265)', async () => {
		const reads = ['get_semantic_outline', 'get_semantic_node', 'search_semantic_nodes', 'find_semantic_names', 'evaluate_expressions', 'get_derived_scenarios', 'replay_event_path', 'list_fixtures', 'get_fixture', 'list_topics', 'get_topic', 'list_assets', 'get_asset']
		const changeSetTools = ['get_change_set', 'get_change_set_conflicts', 'rename_change_set', 'mark_change_set_ready', 'abandon_change_set', 'cancel_merge_wait', 'retarget_change_set', 'sync_change_set', 'accept_target_version', 'restore_change_set_backup', 'get_change_set_workspace_settings', 'update_workspace_settings', 'upload_asset', 'replace_asset', 'rename_asset', 'delete_asset', 'restore_asset', 'validate_change_set', 'get_changes', 'get_impact', 'write_semantic_nodes', 'create_fixture', 'update_fixture', 'delete_fixture', 'restore_fixture', 'create_topic', 'update_topic', 'delete_topic', 'restore_topic', 'get_impact_confirmations', 'open_impact_thread']
		const shapeOf = (definition: McpTool) => definition.input.shape as Record<string, z.ZodType>
		expect(MCP_TOOLS.filter(definition => Object.hasOwn(shapeOf(definition), 'changeSetId') && definition.name !== 'list_review_threads').map(definition => definition.name).sort()).toEqual([...changeSetTools].sort())
		const extra: Readonly<Record<string, Readonly<Record<string, unknown>>>> = { get_semantic_node: { id: 'n' }, search_semantic_nodes: { query: 'q' }, get_derived_scenarios: { lifecycleId: 'l' }, replay_event_path: { lifecycleId: 'l', events: ['e'] }, get_fixture: { fixtureId: 'f' }, get_topic: { topicId: 't' }, get_asset: { assetId: 'a' } }
		for (const name of reads) {
			const definition = MCP_TOOLS.find(item => item.name === name)!
			const args = extra[name] ?? {}
			expect(Object.hasOwn(shapeOf(definition), 'at'), name).toBe(true)
			expect(definition.input.safeParse({ ...args, at: { branch: 'main' } }).success, name).toBe(true)
			expect(definition.input.safeParse({ ...args, at: { changeSetId: 'c' } }).success, name).toBe(true)
			// 頂層的 changeSetId 不能默默忽略：單獨給、和 at 一起給都拒絕，訊息說改用 at。
			for (const legacy of [{ changeSetId: 'c' }, { at: { changeSetId: 'c' }, changeSetId: 'c' }, { at: { branch: 'main' }, changeSetId: 'c' }]) {
				const refused = definition.input.safeParse({ ...args, ...legacy })
				expect(refused.error?.issues.map(issue => issue.message), name).toContainEqual(expect.stringMatching(/changeSetId.*at: \{ changeSetId \}/u))
			}
			// 沒有預設值（D84）。
			expect(definition.input.safeParse(args).success, name).toBe(false)
			expect(definition.input.safeParse({ ...args, at: { branch: 'main', changeSetId: 'c' } }).success, name).toBe(false)
			expect(definition.input.safeParse({ ...args, at: {} }).success, name).toBe(false)
			// 交給服務的來源就是 at。
			const seen: unknown[] = []
			const record = (...callArgs: unknown[]) => { seen.push(callArgs[1]); return Promise.resolve({ asset: {}, content: Buffer.alloc(0) }) }
			const service = new Proxy({}, { get: () => record })
			const fake = { semantic: () => service, fixtures: () => service, topics: () => service, assets: () => service } as unknown as McpServices
			await definition.run(definition.input.parse({ ...args, at: { changeSetId: 'c' } }) as never, context(), fake)
			await definition.run(definition.input.parse({ ...args, at: { branch: 'main' } }) as never, context(), fake)
			expect(seen, name).toEqual([{ changeSetId: 'c' }, { branch: 'main' }])
		}
		for (const name of changeSetTools) {
			const definition = MCP_TOOLS.find(item => item.name === name)!
			expect(Object.hasOwn(shapeOf(definition), 'at'), name).toBe(false)
			expect(definition.input.safeParse({ at: { changeSetId: 'c' } }).success, name).toBe(false)
		}
	})

	it('lists a write tool only with its permission, and the change set tools only with some write permission (D122)', () => {
		const byName = (name: string) => MCP_TOOLS.find(item => item.name === name)!
		expect(toolListed(byName('update_workspace_settings'), context({ permissions: ['config.write'] }))).toBe(true)
		expect(toolListed(byName('update_workspace_settings'), context({ permissions: ['ui.write'] }))).toBe(false)
		expect(toolListed(byName('open_change_set'), context({ permissions: ['ui.write'] }))).toBe(true)
		expect(toolListed(byName('open_change_set'), context({ permissions: [] }))).toBe(false)
		expect(toolListed(byName('get_identity'), context({ permissions: [] }))).toBe(true)
		// 改標題、放棄、取消「算完後 merge」也接受 changeset.merge；標成可以審查只看撰寫權限（22 §1.2〔推得：D198〕）。
		for (const name of ['rename_change_set', 'abandon_change_set', 'cancel_merge_wait']) {
			expect(toolListed(byName(name), context({ permissions: ['changeset.merge'] })), name).toBe(true)
			expect(toolListed(byName(name), context({ permissions: [] })), name).toBe(false)
		}
		expect(toolListed(byName('mark_change_set_ready'), context({ permissions: ['changeset.merge'] }))).toBe(false)
		expect(toolListed(byName('mark_change_set_ready'), context({ permissions: ['config.write'] }))).toBe(true)
		// 語意節點（P1-03）：批次寫入只列給有 `semantic.write` 的 token，讀取工具所有成員都看得到。
		expect(toolListed(byName('write_semantic_nodes'), context({ permissions: ['semantic.write'] }))).toBe(true)
		expect(toolListed(byName('write_semantic_nodes'), context({ permissions: ['config.write', 'ui.write'] }))).toBe(false)
		for (const name of ['get_semantic_outline', 'get_semantic_node', 'search_semantic_nodes', 'validate_change_set']) expect(toolListed(byName(name), context({ permissions: [] })), name).toBe(true)
		// 查名稱和試算（W-03d；D328 第 3 點：不寫入）：所有成員都看得到。
		for (const name of ['find_semantic_names', 'evaluate_expressions']) expect(toolListed(byName(name), context({ permissions: [] })), name).toBe(true)
		// Lifecycle 的改名只改元素的 `key`（D323），沒有原子改名的工具（F-04b 拿掉 `rename_contract_names`）。
		expect(MCP_TOOLS.some(item => item.name === 'rename_contract_names')).toBe(false)
		// 語意 diff 和 Impact（P1-13）：所有成員都能查（D147：撰寫期間隨時可以查；D122）。
		for (const name of ['get_changes', 'get_impact']) expect(toolListed(byName(name), context({ permissions: [] })), name).toBe(true)
		// 範例資料（P1-08）：24 §1 自己的一組寫入工具，只列給有 `fixture.write` 的 token（只有它、沒有 `semantic.write` 也列得出來）。
		for (const name of ['create_fixture', 'update_fixture', 'delete_fixture', 'restore_fixture']) {
			expect(toolListed(byName(name), context({ permissions: ['fixture.write'] })), name).toBe(true)
			expect(toolListed(byName(name), context({ permissions: ['semantic.write', 'api.write'] })), name).toBe(false)
		}
		for (const name of ['list_fixtures', 'get_fixture']) expect(toolListed(byName(name), context({ permissions: [] })), name).toBe(true)
		// 主題（P1-09）：24 §1 自己的一組寫入工具，只列給有 `topic.write` 的 token。
		for (const name of ['create_topic', 'update_topic', 'delete_topic', 'restore_topic']) {
			expect(toolListed(byName(name), context({ permissions: ['topic.write'] })), name).toBe(true)
			expect(toolListed(byName(name), context({ permissions: ['semantic.write', 'fixture.write'] })), name).toBe(false)
		}
		for (const name of ['list_topics', 'get_topic']) expect(toolListed(byName(name), context({ permissions: [] })), name).toBe(true)
		// Review 留言串（P1-10）：所有成員都能留言（D122）；resolve、dismiss、改阻擋性沒有 MCP 工具（24 §1）。
		for (const name of ['list_review_threads', 'get_review_thread', 'open_review_thread', 'reply_review_thread', 'mark_review_thread_ready']) expect(toolListed(byName(name), context({ permissions: ['semantic.write'] })), name).toBe(true)
		expect(MCP_TOOLS.filter(item => /resolve|dismiss/u.test(item.name)).map(item => item.name)).toEqual([])
		// 權限是空的 token 只能讀（22 §1.2〔推得：D198〕）：留言的工具不列，讀取的照列。
		for (const name of ['open_review_thread', 'reply_review_thread', 'mark_review_thread_ready', 'reopen_review_thread']) expect(toolListed(byName(name), context({ permissions: [] })), name).toBe(false)
		for (const name of ['list_review_threads', 'get_review_thread']) expect(toolListed(byName(name), context({ permissions: [] })), name).toBe(true)
		// mention 和收件匣（P1-12、24 §1「mention 成員或職責、讀取收件匣」）：讀取的工具所有成員都看得到；mention 跟著留言的工具；
		// 標成已讀沒有 MCP 工具（通知是給擁有者本人的）。
		for (const name of ['list_mention_targets', 'list_inbox']) expect(toolListed(byName(name), context({ permissions: [] })), name).toBe(true)
		for (const name of ['open_review_thread', 'reply_review_thread', 'mark_review_thread_ready', 'reopen_review_thread']) expect(Object.hasOwn(byName(name).input.shape, 'mentions'), name).toBe(true)
		// 影響確認串（P1-14，27 §3.1）：人和 Agent 都能開（權限和留言相同），讀所有人都能；確認只在 Workbench。
		expect(toolListed(byName('open_impact_thread'), context({ permissions: ['semantic.write'] }))).toBe(true)
		expect(toolListed(byName('open_impact_thread'), context({ permissions: [] }))).toBe(false)
		expect(toolListed(byName('get_impact_confirmations'), context({ permissions: [] }))).toBe(true)
		expect(Object.hasOwn(byName('open_impact_thread').input.shape, 'mentions')).toBe(true)
		expect(MCP_TOOLS.filter(item => /inbox|mention/u.test(item.name) && !item.readOnly).map(item => item.name)).toEqual([])
		// 衍生的 Scenario（P1-22，24 §1）：只讀、不寫入，所有成員都能用。
		for (const name of ['get_derived_scenarios', 'replay_event_path']) expect(toolListed(byName(name), context({ permissions: [] })), name).toBe(true)
		// 交接（W-03h1，24 §1）：只讀，所有成員都能用（D122）。
		expect(toolListed(byName('get_spec_materials'), context({ permissions: [] }))).toBe(true)
		expect(byName('get_spec_materials')).toMatchObject({ readOnly: true, operation: 'content.read' })
		// D461：舊名 `get_implementation_context` 不留別名，不在目錄裡；改名的對照指向存在的工具。`materials` 是白名單，空陣列、不認得的值和跟 `uri` 一起給都拒絕。
		expect(MCP_TOOLS.map(item => item.name)).not.toContain('get_implementation_context')
		expect(RENAMED_MCP_TOOLS).toEqual({ get_implementation_context: 'get_spec_materials' })
		for (const name of Object.values(RENAMED_MCP_TOOLS)) expect(byName(name)).toBeDefined()
		const materials = byName('get_spec_materials').input
		expect(materials.safeParse({ at: { branch: 'main' }, scope: 'f', materials: ['rules', 'scenarios', 'rules'] }).success).toBe(true)
		for (const bad of [[], ['tests'], ['rule'], 'rules']) expect(materials.safeParse({ at: { branch: 'main' }, scope: 'f', materials: bad }).success, JSON.stringify(bad)).toBe(false)
		expect(materials.safeParse({ uri: 'specdesk://handoff?branch=main&scope=s&context=c&ref=r', materials: ['rules'] }).success).toBe(false)
		// 權限只影響列出：呼叫時交給服務判斷，這裡不先拒絕。
		expect(toolCallRefusal(byName('update_workspace_settings'), context({ permissions: [] }))).toBeUndefined()
	})

	it('lists only reading tools while the project is archived or its credentials failed (then also cancelling a merge that waits), and refuses the rest with the state code (29 §8)', () => {
		for (const [overrides, code] of [[{ archived: true }, 'project.archived'], [{ credentialsFailed: true }, 'project.credentials_invalid']] as const) {
			const listed = MCP_TOOLS.filter(item => toolListed(item, context(overrides))).map(item => item.name)
			// 取消「算完後 merge」只會讓 merge 不發生：認證失效時照常，封存時不行（D547 (8)）。
			expect(listed).toEqual(MCP_TOOLS.filter(item => item.readOnly ? item.operation !== 'changeset.manage' : code === 'project.credentials_invalid' && item.name === 'cancel_merge_wait').map(item => item.name))
			expect(toolCallRefusal(MCP_TOOLS.find(item => item.name === 'open_change_set')!, context(overrides))).toMatchObject({ code })
		}
		// 未初始化：初始化變更集要的工具（配置寫入、變更集）和身分都開放（29 §8、D181）；內容的寫入（例如 Asset、語意節點，P1-07、P1-03）、
		// 留言串的讀取和留言（P1-10，D236：未初始化時不開放讀取、留言）要等專案正常。
		const uninitialized = context({ phase: 'uninitialized', permissions: ['config.write', 'semantic.write'] })
		expect(MCP_TOOLS.filter(item => !toolListed(item, uninitialized)).map(item => item.name)).toEqual(MCP_TOOLS.filter(item => ['content.write', 'content.read', 'content.comment'].includes(item.operation)).map(item => item.name))
		expect(MCP_TOOLS.some(item => item.operation === 'content.write')).toBe(true)
	})

	it('hides the tools of a module that is not enabled and refuses a call to them with a code (D46, D82)', async () => {
		expect(toolListed(uiTool, context())).toBe(false)
		expect(toolCallRefusal(uiTool, context())).toMatchObject({ code: 'workspace.module_disabled' })
		expect(toolListed(uiTool, context({ modules: ['ui'] }))).toBe(true)

		const handler = createSpecdeskMcpHttpHandler(services, [...MCP_TOOLS, uiTool])
		const connect = async (call: McpCallContext) => {
			const client = new Client({ name: 'specdesk-mcp-tools-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2_000 } } })
			await client.connect(new StreamableHTTPClientTransport(new URL('http://specdesk.test/projects/demo/mcp'), {
				fetch: async (input, init) => {
					const request = new Request(input, init)
					const body = await request.clone().text()
					let requestedTool: string | undefined
					try {
						const message = JSON.parse(body) as { method?: string; params?: { name?: string } }
						if (message.method === 'tools/call') requestedTool = message.params?.name
					}
					catch { /* 沒有 body */ }
					return handler.fetch(request, { authInfo: mcpAuthInfo({ context: call, ...(requestedTool ? { requestedTool } : {}) }) })
				},
			}))
			return client
		}
		const disabled = await connect(context())
		try {
			expect((await disabled.listTools()).tools.map(item => item.name)).not.toContain('list_views')
			const refused = await disabled.callTool({ name: 'list_views', arguments: {} })
			expect(refused).toMatchObject({ isError: true, structuredContent: { code: 'workspace.module_disabled' } })
		}
		finally { await disabled.close() }
		const enabled = await connect(context({ modules: ['ui'] }))
		try {
			expect((await enabled.listTools()).tools.map(item => item.name)).toContain('list_views')
			expect(await enabled.callTool({ name: 'list_views', arguments: {} })).toMatchObject({ structuredContent: { views: [] } })
		}
		finally { await enabled.close() }
		// SDK 那一層也不開訂閱（路由之外的第二道）：直接交給 handler 的 subscriptions/listen 被拒絕，不是開著的串流。
		const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} }
		const listen = await handler.fetch(new Request('http://specdesk.test/projects/demo/mcp', {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'accept': 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen' },
			body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'subscriptions/listen', params: { _meta: meta, notifications: { toolsListChanged: true } } }),
		}), { authInfo: mcpAuthInfo({ context: context() }) })
		expect(JSON.parse(await listen.text())).toMatchObject({ id: 9, error: { code: -32603, message: 'Subscription limit reached' } })
		// 沒有驗證過的請求一律 401（不會不經驗證碰到工具）。
		expect((await handler.fetch(new Request('http://specdesk.test/projects/demo/mcp', { method: 'POST', body: '{}' }))).status).toBe(401)
		await handler.close()
	})
})

describe('the MCP handler and the server runtime', () => {
	it('closes with the runtime (review)', async () => {
		const home = await mkdtemp(join(tmpdir(), 'specdesk-mcp-close-'))
		try {
			const runtime = startServerRuntime({ dataDirectory: home })
			const closed: string[] = []
			onServerRuntimeClose(runtime, async () => { closed.push('mcp') })
			await closeServerRuntime()
			expect(closed).toEqual(['mcp'])
		}
		finally { await rm(home, { recursive: true, force: true }) }
	})
})

// F-02 驗收 3（D341）、24 §1「讀寫工具接受和回傳名稱」：get_semantic_node 用 id 或名詞的 key 擇一；用 key 時交給名稱的讀取（只看沒有刪除
// 的名詞，同名超過一個時拒絕，見 platform-projects-semantic.test.ts、semantic-nouns.test.ts）。
describe('reading a noun by key (F-02 acceptance 3; 24 §1, D341)', () => {
	it('takes id or key, not both and not neither, and reads by key through the name lookup', async () => {
		const definition = MCP_TOOLS.find(item => item.name === 'get_semantic_node')!
		const at = { changeSetId: '0193f1a0-0000-7000-8000-000000000001' }
		const nodeId = '0193f1a0-0000-7000-8000-000000000002'
		expect(definition.input.safeParse({ at }).success).toBe(false)
		expect(definition.input.safeParse({ at, id: nodeId, key: 'orderId' }).success).toBe(false)
		expect(definition.input.safeParse({ at, key: 'orderId' }).success).toBe(true)
		expect(definition.input.safeParse({ at, id: nodeId }).success).toBe(true)
		const calls: unknown[][] = []
		const fake = { semantic: () => ({ node: async (...args: unknown[]) => calls.push(['node', ...args]), nodeByKey: async (...args: unknown[]) => calls.push(['nodeByKey', ...args]) }) } as unknown as McpServices
		await definition.run(definition.input.parse({ at, key: 'orderId' }) as never, context(), fake)
		await definition.run(definition.input.parse({ at, id: nodeId }) as never, context(), fake)
		expect(calls.map(call => [call[0], call[2], call[3]])).toEqual([['nodeByKey', at, 'orderId'], ['node', at, nodeId]])
	})
})

// trywrite-record.md §4：寫的工作階段要從 write_semantic_nodes 的說明知道 Lifecycle key 檢視的寫法、根是 FSM 時狀態欄的名稱、enum 值和 `in` 的寫法
// （skill authoring.md §14 指向這份說明）。寫法本身的行為由 lifecycle-key-view、examples-columns、decision-table-key-view、expression-key-view 的測試鎖住。
describe('the write_semantic_nodes description (trywrite-record §4)', () => {
	it('spells out Lifecycle keys, the state column name, enum values and in', () => {
		const description = MCP_TOOLS.find(item => item.name === 'write_semantic_nodes')!.description
		// Lifecycle 的 key 檢視和 key 的規則（11 §7.2，D342）。
		expect(description).toContain('root: <machine key>')
		expect(description).toContain('The Lifecycle itself has no key')
		expect(description).toContain('English camelCase name starting with a lowercase letter')
		// 根是 FSM 時狀態欄的名稱是根機器的 key（examples-columns.ts、decision-table-key-view.ts 的 lifecycleColumnDisplay）。
		expect(description).toContain('by the root machine\'s key when the root is an FSM')
		// enum 字面值和儲存格的寫法（D358、D374）。
		expect(description).toContain('{ literal: { type: enum, value: "IN_PROGRESS" } }')
		expect(description).toContain('the plain value string ("IN_PROGRESS")')
		// in 的形狀（bedrock/expression：第二個引數是不空的陣列）。
		expect(description).toContain('in is { op: in, args: [<expression>, [<option>, …]] }')
	})
})
