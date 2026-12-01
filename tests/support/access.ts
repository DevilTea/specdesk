import { createHash } from 'node:crypto'

import { withPlatformProjects } from '../../src/cli/platform-database'
import type { AccountService } from '../../src/platform/accounts/service'
import { platformDatabaseReadiness } from '../../src/platform/database/runtime'
import { AGENT_TOKEN_UNGRANTABLE_KEYS, CONTENT_CATEGORIES, type ProjectPermissionKey } from '../../src/platform/projects/permissions'
import type { ProjectService } from '../../src/platform/projects/service'
import type { TokenService } from '../../src/platform/projects/tokens'
import { getAccountService } from '../../src/server/platform-accounts'
import { getProjectService } from '../../src/server/platform-projects'
import { getTokenService } from '../../src/server/platform-tokens'
import { projectIdOfWorkspace } from './accounts'

/** 預設的 token 權限：每個內容分類的撰寫（Agent token 也能帶的權限，22 §1.1）。 */
export const WRITE_PERMISSIONS: readonly ProjectPermissionKey[] = Object.freeze(CONTENT_CATEGORIES.map(category => `${category}.write` as const))

/**
 * 平台帳號、專案和 token 的服務：給了 `home` 就打開那個資料目錄的平台資料庫；測試在程序內開了平台資料庫時用伺服器共用
 * 的那一份；都沒有時打開測試的 `SPECDESK_HOME`。
 */
export async function withTokenServices<T>(options: Readonly<{ home?: string }>, run: (services: Readonly<{ accounts: AccountService; projects: ProjectService; tokens: TokenService }>) => Promise<T>): Promise<T> {
	if (options.home === undefined && platformDatabaseReadiness() !== 'not_started')
		return run({ accounts: await getAccountService(), projects: await getProjectService(), tokens: await getTokenService() })
	return withPlatformProjects({ ...process.env, ...(options.home ? { SPECDESK_HOME: options.home } : {}) }, run)
}

export type TokenMember = Readonly<{
	nickname?: string
	/** `agent` 建立 Agent token，否則是個人 token。 */
	kind?: 'agent' | 'personal'
	/** token 和它擁有者的職責帶的專案權限（22 §1.1）；預設是 {@link WRITE_PERMISSIONS}。Agent token 扣掉不能授予的權限。 */
	permissions?: readonly ProjectPermissionKey[]
	/** 既有的帳號（例如已經登入的人）：照它目前在專案裡的職責發 token，不另外建立帳號和職責。 */
	accountId?: string
}>

export type ProvisionedToken = Readonly<{ token: string; tokenId: string; accountId: string; username: string; projectId: string }>

/** {@link provisionTokenDetails} 的 token 字串。 */
export async function provisionToken(workspaceRoot: string, member: TokenMember = {}, options: Readonly<{ home?: string }> = {}): Promise<string> {
	return (await provisionTokenDetails(workspaceRoot, member, options)).token
}

/**
 * 在測試的平台資料庫裡替一個帳號建立專案的 token（P0-07）。帳號以 `nickname` 和 Workspace 推導出的帳號名稱建立（同一個
 * nickname 第二次呼叫時沿用同一個帳號），加進 Workspace 所屬的專案，並給它一個帶 `permissions` 的職責；token 選定同樣的
 * 權限（D198）。`home` 是平台資料庫所在的資料目錄，預設是測試共用的 `SPECDESK_HOME`；啟動真正伺服器的測試各自給一個
 * （實例守衛，P0-08）。
 */
export async function provisionTokenDetails(workspaceRoot: string, member: TokenMember = {}, options: Readonly<{ home?: string }> = {}): Promise<ProvisionedToken> {
	const kind = member.kind ?? 'personal'
	const nickname = member.nickname ?? (kind === 'agent' ? 'claude' : 'tester')
	const permissions = [...(member.permissions ?? WRITE_PERMISSIONS)].filter(key => kind !== 'agent' || !AGENT_TOKEN_UNGRANTABLE_KEYS.includes(key))
	const username = `t-${nickname.replace(/[^a-z0-9._-]/gu, '-').slice(0, 16)}-${createHash('sha256').update(workspaceRoot).digest('hex').slice(0, 8)}`
	const expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000
	return withTokenServices(options, async ({ accounts, projects, tokens }) => {
		// P0-09：Workspace 在專案的 clone 裡（`tests/support/g0.ts` 建立），專案 ID 從路徑推出來。
		const projectId = projectIdOfWorkspace(workspaceRoot, options.home)
		const cli = { kind: 'cli' as const, label: 'test' }
		if (member.accountId !== undefined) {
			if (!(await projects.membership(projectId, member.accountId))) await projects.addMember(projectId, { accountId: member.accountId }, cli)
			const created = await tokens.create(projectId, { name: `test ${nickname}`, type: kind, expiresAt }, { kind: 'account', accountId: member.accountId })
			return { token: created.secret, tokenId: created.token.id, accountId: member.accountId, username: (await accounts.accountsById([member.accountId])).get(member.accountId)!.username, projectId }
		}
		let accountId: string
		try { accountId = (await accounts.findByUsername(username)).id }
		catch { accountId = (await accounts.createAccount({ username, displayName: nickname }, { kind: 'system' })).account.id }
		const roleName = `test ${nickname}`.slice(0, 50)
		const roles = await projects.listRoles(projectId, cli)
		const existingRole = roles.find(item => item.name === roleName)
		const role = existingRole
			? await projects.updateRole(projectId, existingRole.id, { permissions }, cli)
			: await projects.createRole(projectId, { name: roleName, permissions }, cli)
		const members = await projects.listMembers(projectId, cli)
		const existing = members.find(item => item.accountId === accountId)
		if (existing) await projects.setMemberRoles(projectId, accountId, [...new Set([...existing.roleIds, role.id])], cli)
		else await projects.addMember(projectId, { accountId, roleIds: [role.id] }, cli)
		const created = await tokens.create(projectId, { name: `test ${nickname}`, type: kind, expiresAt, permissions }, { kind: 'account', accountId })
		return { token: created.secret, tokenId: created.token.id, accountId, username, projectId }
	})
}

export function bearer(token: string): Record<string, string> {
	return { authorization: `Bearer ${token}` }
}
