import { createHash, randomUUID } from 'node:crypto'

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

import { BUILT_IN_ACCESS_PRESETS, keysOfPreset, type BuiltInPresetId, type PermissionKey } from '../../src/application/access/keys'
import { memberLabel } from '../../src/application/access/labels'
import { createLeaseManager, type LeaseManager } from '../../src/application/access/leases'
import type { MemberKind, MemberPrincipal } from '../../src/application/access/principal'
import { createScopedWorkspaceSession, type AccessTransport, type ScopedWorkspaceSession } from '../../src/application/access/scoped-session'
import type { WorkspaceApplicationSession } from '../../src/application/services/workspace-session'
import { createSpecdeskMcpHttpHandler, principalAuthInfo } from '../../src/mcp/server'
import { TRANSITIONAL_KEY_SOURCES } from '../../src/application/access/transitional-keys'
import { withPlatformProjects } from '../../src/cli/platform-database'
import type { AccountService } from '../../src/platform/accounts/service'
import { platformDatabaseReadiness } from '../../src/platform/database/runtime'
import type { ProjectService } from '../../src/platform/projects/service'
import type { TokenService } from '../../src/platform/projects/tokens'
import { getAccountService } from '../../src/server/platform-accounts'
import { getProjectService } from '../../src/server/platform-projects'
import { getTokenService } from '../../src/server/platform-tokens'
import { AGENT_TOKEN_UNGRANTABLE_KEYS } from '../../src/platform/projects/permissions'
import { addMember, findMemberByNickname } from '../../src/server/access/roster'
import { AccessStore } from '../../src/server/access/store'
import { projectIdOfClonePath } from '../../src/server/projects/layout'
import { realFuturePath } from '../../src/server/access/store'

/**
 * The keys that applying the built-in Access preset `id` gives a member of `kind`: the preset's
 * keys, without the `humanOnly` keys for an Agent (`keysOfPreset`).
 */
export function presetKeys(id: BuiltInPresetId, kind: MemberKind = 'human'): PermissionKey[] {
	return keysOfPreset(kind, BUILT_IN_ACCESS_PRESETS.find(preset => preset.id === id)!.keys)
}

/**
 * Tests inject a principal (accepted identity migration plan): in-process HTTP helpers get a
 * scoped session and the MCP handler gets `authInfo`, exactly as the live routes pass them.
 * Unless `keys` is given, the member holds the keys of the built-in preset `preset`
 * (`presetKeys`; Owner for a human and Editor for an Agent by default). The label is computed from
 * those keys unless given.
 */
export function testMember(overrides: Partial<Omit<MemberPrincipal, 'type'>> & Readonly<{ preset?: BuiltInPresetId }> = {}): MemberPrincipal {
	const kind: MemberKind = overrides.kind ?? 'human'
	const keys = overrides.keys ?? presetKeys(overrides.preset ?? (kind === 'agent' ? 'editor' : 'owner'), kind)
	return {
		type: 'member',
		memberId: overrides.memberId ?? randomUUID(),
		nickname: overrides.nickname ?? (kind === 'agent' ? 'claude' : 'owner'),
		kind,
		keys,
		label: overrides.label ?? memberLabel({ kind, keys }),
		credential: overrides.credential ?? (kind === 'agent' ? 'token' : 'session'),
		credentialId: overrides.credentialId ?? 'aaaaaaaaaa',
	}
}

/** The Workbench default: a human Owner on a cookie session. */
export const HUMAN_OWNER = testMember({ nickname: 'owner', kind: 'human', preset: 'owner', credential: 'session' })
/** The usual agent: an Editor with a bearer token. */
export const AGENT_EDITOR = testMember({ nickname: 'claude', kind: 'agent', preset: 'editor', credential: 'token' })

export function scoped(
	app: WorkspaceApplicationSession,
	principal: MemberPrincipal = HUMAN_OWNER,
	options: Readonly<{ leases?: LeaseManager; transport?: AccessTransport }> = {},
): ScopedWorkspaceSession {
	return createScopedWorkspaceSession(app, principal, { transport: options.transport ?? 'http', leases: options.leases ?? createLeaseManager() })
}

/** An MCP client connected in-process to the stateless handler as `principal`. */
export async function connectMcp(
	app: WorkspaceApplicationSession,
	principal: MemberPrincipal = AGENT_EDITOR,
	options: Readonly<{ leases?: LeaseManager }> = {},
) {
	const handler = createSpecdeskMcpHttpHandler(app, { leases: options.leases ?? createLeaseManager() })
	const client = new Client({ name: 'specdesk-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto', probe: { timeoutMs: 2_000 } } })
	const transport = new StreamableHTTPClientTransport(new URL('http://specdesk.test/mcp'), {
		fetch: async (input, init) => handler.fetch(new Request(input, init), { authInfo: principalAuthInfo(principal) }),
	})
	await client.connect(transport)
	return {
		client,
		handler,
		async close() {
			await client.close()
			await handler.close()
		},
	}
}

/**
 * 在測試的平台資料庫裡替一個帳號建立專案的 token（P0-07；名冊不再發 token）。帳號以 `nickname` 和 Workspace 推導出的
 * 帳號名稱建立（同一個 nickname 第二次呼叫時沿用同一個帳號），加進過渡期的專案，並給它一個職責：職責的權限照
 * `transitional-keys.ts` 從名冊 key（`keys`，或 `preset` 的 key）推出來，所以 token 在過渡期路由上拿到的名冊 key
 * 和以前的名冊成員一樣（`workspace.read` 這類所有成員都有的 key 除外）。`kind: agent` 建立 Agent token，否則是個人 token。
 */
export async function provisionToken(
	workspaceRoot: string,
	member: Readonly<{ nickname?: string; kind?: MemberKind; preset?: BuiltInPresetId; keys?: readonly string[]; accountId?: string }> = {},
	/** 平台資料庫所在的資料目錄；預設是測試共用的 `SPECDESK_HOME`。啟動真正伺服器的測試各自給一個（實例守衛，P0-08）。 */
	options: Readonly<{ home?: string }> = {},
): Promise<string> {
	return (await provisionTokenDetails(workspaceRoot, member, options)).token
}

/**
 * 平台帳號、專案和 token 的服務：給了 `home` 就打開那個資料目錄的平台資料庫；測試在程序內開了平台資料庫時用伺服器共用
 * 的那一份；都沒有時打開測試的 `SPECDESK_HOME`。
 */
export async function withTokenServices<T>(options: Readonly<{ home?: string }>, run: (services: Readonly<{ accounts: AccountService; projects: ProjectService; tokens: TokenService }>) => Promise<T>): Promise<T> {
	if (options.home === undefined && platformDatabaseReadiness() !== 'not_started')
		return run({ accounts: await getAccountService(), projects: await getProjectService(), tokens: await getTokenService() })
	return withPlatformProjects({ ...process.env, ...(options.home ? { SPECDESK_HOME: options.home } : {}) }, run)
}

export type ProvisionedToken = Readonly<{ token: string; tokenId: string; accountId: string; username: string; projectId: string }>

export async function provisionTokenDetails(
	workspaceRoot: string,
	member: Readonly<{ nickname?: string; kind?: MemberKind; preset?: BuiltInPresetId; keys?: readonly string[]; accountId?: string }> = {},
	options: Readonly<{ home?: string }> = {},
): Promise<ProvisionedToken> {
	const kind = member.kind ?? 'human'
	const nickname = member.nickname ?? (kind === 'agent' ? 'claude' : 'tester')
	const rosterKeys = member.keys ? [...member.keys] : presetKeys(member.preset ?? (kind === 'agent' ? 'editor' : 'owner'), kind)
	const permissions = [...new Set(rosterKeys.flatMap((key) => {
		const source = TRANSITIONAL_KEY_SOURCES[key as PermissionKey]
		return source === undefined || source === 'member' ? [] : [source[0]!]
	}))].filter(key => kind !== 'agent' || !AGENT_TOKEN_UNGRANTABLE_KEYS.includes(key))
	const username = `t-${nickname.replace(/[^a-z0-9._-]/gu, '-').slice(0, 16)}-${createHash('sha256').update(workspaceRoot).digest('hex').slice(0, 8)}`
	return withTokenServices(options, async ({ accounts, projects, tokens }) => {
		// P0-09：Workspace 在專案的 clone 裡（`tests/support/g0.ts` 建立），專案 ID 從路徑推出來。
		const projectId = projectIdOfClonePath(realFuturePath(options.home ?? process.env.SPECDESK_HOME!), realFuturePath(workspaceRoot))
		if (projectId === undefined) throw new Error(`${workspaceRoot} is not in a project's clone.`)
		const cli = { kind: 'cli' as const, label: 'test' }
		if (member.accountId !== undefined) {
			// 既有的帳號（例如已經登入的人）：照它目前在專案裡的職責發 token。
			if (!(await projects.membership(projectId, member.accountId))) await projects.addMember(projectId, { accountId: member.accountId }, cli)
			const created = await tokens.create(projectId, { name: `test ${nickname}`, type: kind === 'agent' ? 'agent' : 'personal', expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000 }, { kind: 'account', accountId: member.accountId })
			return { token: created.secret, tokenId: created.token.id, accountId: member.accountId, username: (await accounts.accountsById([member.accountId])).get(member.accountId)!.username, projectId }
		}
		let accountId: string
		try { accountId = (await accounts.findByUsername(username)).id }
		catch { accountId = (await accounts.createAccount({ username, displayName: nickname }, { kind: 'system' })).account.id }
		const roleName = `test ${nickname}`.slice(0, 50)
		const roles = await projects.listRoles(projectId, cli)
		const role = roles.find(item => item.name === roleName)
			? await projects.updateRole(projectId, roles.find(item => item.name === roleName)!.id, { permissions }, cli)
			: await projects.createRole(projectId, { name: roleName, permissions }, cli)
		const members = await projects.listMembers(projectId, cli)
		const existing = members.find(item => item.accountId === accountId)
		if (existing) await projects.setMemberRoles(projectId, accountId, [...new Set([...existing.roleIds, role.id])], cli)
		else await projects.addMember(projectId, { accountId, roleIds: [role.id] }, cli)
		const created = await tokens.create(projectId, { name: `test ${nickname}`, type: kind === 'agent' ? 'agent' : 'personal', expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000, permissions }, { kind: 'account', accountId })
		return { token: created.secret, tokenId: created.token.id, accountId, username, projectId }
	})
}

/**
 * 名冊裡的成員（過渡期的名冊，P0-07 之後沒有任何憑證）：給 Workbench 的成員頁和 Access presets 頁的測試用。沒有就
 * 建立，keys 照 `preset` 或 `keys`。
 */
export async function provisionRosterMember(
	workspaceRoot: string,
	member: Readonly<{ nickname: string; kind?: MemberKind; preset?: BuiltInPresetId; keys?: readonly string[] }>,
	options: Readonly<{ home?: string }> = {},
): Promise<void> {
	const store = (await AccessStore.open({ workspaceRoot, create: true, ...(options.home ? { home: options.home } : {}) }))!
	const kind = member.kind ?? 'human'
	const keys = member.keys ? [...member.keys] : presetKeys(member.preset ?? (kind === 'agent' ? 'editor' : 'owner'), kind)
	if (!findMemberByNickname(store.data, member.nickname)) await store.update(file => addMember(file, { nickname: member.nickname, keys, kind }))
}

export function bearer(token: string): Record<string, string> {
	return { authorization: `Bearer ${token}` }
}
