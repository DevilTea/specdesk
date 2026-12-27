import { describe, expect, it } from 'vitest'

import { MCP_TOOLS, toolListed, type McpCallContext } from '../src/mcp/tools'
import { ASSET_RESOURCE_KIND } from '../src/persistence/assets'
import { categoryOfResource, isAssetResource } from '../src/platform/change-sets/categories'
import { AGENT_TOKEN_UNGRANTABLE_KEYS, CONTENT_ACTIONS, CONTENT_CATEGORIES, PROJECT_PERMISSION_KEYS, type ContentCategory } from '../src/platform/projects/permissions'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'

// 驗收依據（P1-28，docs/plan/phase-1.md）：「每個分類 × 撰寫、核准、定案的權限矩陣測試；沒有分類權限的 token 看不到也呼叫不了對應的
// 寫入工具」。這個檔案是不需要資料庫的部分：資源種類對到哪個分類（22 §1.1、D130、D243），和每個寫入工具列給誰看（24 §1〔共識：D122〕、
// D154）。呼叫時的拒絕、核准和定案在 `platform-projects-reviews.test.ts` 的 P1-28 矩陣（和服務接在一起）。

/** 產品登記的每種集合資源所屬的分類。新增集合資源時要在這裡寫下它的分類，下面的測試才會過。 */
const EXPECTED_CATEGORIES: Readonly<Record<string, ContentCategory>> = {
	story: 'semantic',
	feature: 'semantic',
	rule: 'semantic',
	scenario: 'semantic',
	noun: 'semantic',
	operation: 'semantic',
	lifecycle: 'semantic',
	fixture: 'fixture',
	topic: 'topic',
}

/**
 * 每個會寫入的 MCP 工具列給誰看（24 §1）：分類的工具只列給有那個分類撰寫權限的 token；Asset 的工具和變更集的工具列給有任何一個撰寫
 * 權限的 token（D154、22 §1.2〔推得：D198〕）；改標題、放棄和取消「算完後 merge」另外接受 `changeset.merge`；留言的工具列給權限不是空的 token（D122）。
 * 新增寫入工具時要在這裡寫下它的範圍。
 */
type Scope = ContentCategory | 'asset' | 'change-set' | 'change-set-or-merge' | 'comment'
const WRITE_TOOL_SCOPES: Readonly<Record<string, Scope>> = {
	open_change_set: 'change-set',
	mark_change_set_ready: 'change-set',
	retarget_change_set: 'change-set',
	sync_change_set: 'change-set',
	accept_target_version: 'change-set',
	restore_change_set_backup: 'change-set',
	rename_change_set: 'change-set-or-merge',
	abandon_change_set: 'change-set-or-merge',
	cancel_merge_wait: 'change-set-or-merge',
	update_workspace_settings: 'config',
	write_semantic_nodes: 'semantic',
	create_fixture: 'fixture',
	update_fixture: 'fixture',
	delete_fixture: 'fixture',
	restore_fixture: 'fixture',
	create_topic: 'topic',
	update_topic: 'topic',
	delete_topic: 'topic',
	restore_topic: 'topic',
	upload_asset: 'asset',
	replace_asset: 'asset',
	rename_asset: 'asset',
	delete_asset: 'asset',
	restore_asset: 'asset',
	open_review_thread: 'comment',
	reply_review_thread: 'comment',
	mark_review_thread_ready: 'comment',
	reopen_review_thread: 'comment',
	open_impact_thread: 'comment',
}

function context(permissions: readonly string[]): McpCallContext {
	const granted = permissions as McpCallContext['identity']['permissions']
	return {
		projectId: 'project-1',
		slug: 'demo',
		actor: { kind: 'account', accountId: 'account-1', via: { tokenId: 'token-1', projectId: 'project-1', permissions: granted } },
		identity: { tokenId: 'token-1', type: 'agent', name: 'Agent', projectId: 'project-1', account: { id: 'account-1', username: 'mei', displayName: 'Mei' }, roleIds: null, memberRoleIds: [], permissions: granted, expiresAt: Date.now() + 60_000 },
		state: { phase: 'ready', archived: false, credentialsFailed: false, deleted: false },
		modules: [],
	}
}

const writeTools = MCP_TOOLS.filter(tool => !tool.readOnly)
const listedWriteTools = (permissions: readonly string[]): string[] => writeTools.filter(tool => toolListed(tool, context(permissions))).map(tool => tool.name).sort()
const toolsOf = (...scopes: readonly Scope[]): string[] => Object.entries(WRITE_TOOL_SCOPES).filter(([, scope]) => scopes.includes(scope)).map(([name]) => name).sort()
const isCategory = (scope: Scope): scope is ContentCategory => (CONTENT_CATEGORIES as readonly string[]).includes(scope)

describe('the content category of every resource (P1-28; 22 §1.1, D130, D243)', () => {
	it('maps every collection the product registers, and the Workspace settings, to one content category', () => {
		expect(Object.fromEntries(PRODUCT_RESOURCE_COLLECTIONS.map(collection => [collection.kind, categoryOfResource(collection.kind)]))).toEqual(EXPECTED_CATEGORIES)
		expect(categoryOfResource('workspace')).toBe('config')
		for (const category of Object.values(EXPECTED_CATEGORIES)) expect(CONTENT_CATEGORIES).toContain(category)
	})

	it('gives an Asset no category, and an unknown kind none either (D154; fail closed)', () => {
		expect(categoryOfResource(ASSET_RESOURCE_KIND)).toBeUndefined()
		expect(isAssetResource(ASSET_RESOURCE_KIND)).toBe(true)
		for (const kind of ['file', 'contract', 'view', 'toString', 'constructor', '__proto__']) {
			expect(categoryOfResource(kind), kind).toBeUndefined()
			expect(isAssetResource(kind), kind).toBe(false)
		}
	})

	it('has write, approve and finalize for every category, and no Agent token holds approve or finalize (22 §1.1, §1.2)', () => {
		expect(CONTENT_ACTIONS).toEqual(['write', 'approve', 'finalize'])
		for (const category of CONTENT_CATEGORIES) {
			for (const action of CONTENT_ACTIONS) expect(PROJECT_PERMISSION_KEYS as readonly string[], `${category}.${action}`).toContain(`${category}.${action}`)
			expect(AGENT_TOKEN_UNGRANTABLE_KEYS as readonly string[]).not.toContain(`${category}.write`)
			expect(AGENT_TOKEN_UNGRANTABLE_KEYS as readonly string[]).toContain(`${category}.approve`)
			expect(AGENT_TOKEN_UNGRANTABLE_KEYS as readonly string[]).toContain(`${category}.finalize`)
		}
	})
})

describe('which write tools a token sees, by category (P1-28; 24 §1, D122, D154)', () => {
	it('declares a scope for every tool that writes, and each category tool is listed by that category\'s write permission', () => {
		expect(writeTools.map(tool => tool.name).sort()).toEqual(Object.keys(WRITE_TOOL_SCOPES).sort())
		for (const tool of writeTools) {
			const scope = WRITE_TOOL_SCOPES[tool.name]!
			const listing = isCategory(scope) ? `${scope}.write` : ({ 'asset': 'any-write', 'change-set': 'any-write', 'change-set-or-merge': 'any-write-or-merge', 'comment': 'any-permission' } as const)[scope]
			expect(tool.listing, tool.name).toBe(listing)
		}
	})

	it.each(CONTENT_CATEGORIES)('lists for a token with only %s.write that category\'s tools, the Asset tools and the change set tools, and no other category\'s', (category) => {
		expect(listedWriteTools([`${category}.write`])).toEqual(toolsOf(category, 'asset', 'change-set', 'change-set-or-merge', 'comment'))
	})

	it.each(CONTENT_CATEGORIES)('hides the %s write tools from a token with every write permission but that one', (category) => {
		const others = CONTENT_CATEGORIES.filter(other => other !== category).map(other => `${other}.write`)
		const listed = listedWriteTools(others)
		for (const name of toolsOf(category)) expect(listed, name).not.toContain(name)
		expect(listed).toEqual(toolsOf(...CONTENT_CATEGORIES.filter(other => other !== category), 'asset', 'change-set', 'change-set-or-merge', 'comment'))
	})

	it('lists no content or Asset write tool without a write permission: approve, finalize and process permissions do not count', () => {
		const noWrite = PROJECT_PERMISSION_KEYS.filter(key => !key.endsWith('.write'))
		// 改標題和放棄接受 `changeset.merge`（22 §1.2〔推得：D198〕），留言接受任何權限（D122）；其餘的寫入工具都不列。
		expect(listedWriteTools(noWrite)).toEqual(toolsOf('change-set-or-merge', 'comment'))
		expect(listedWriteTools(noWrite.filter(key => key !== 'changeset.merge'))).toEqual(toolsOf('comment'))
		expect(listedWriteTools([])).toEqual([])
	})
})
