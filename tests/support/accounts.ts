import { randomBytes } from 'node:crypto'

import type { BuiltInPresetId } from '../../src/application/access/keys'
import type { MemberKind } from '../../src/application/access/principal'
import { cliActor, withPlatformAccounts, withPlatformProjects } from '../../src/cli/platform-database'
import type { AccountService } from '../../src/platform/accounts/service'
import type { RoleTemplateId } from '../../src/platform/projects/permissions'
import type { ProjectService } from '../../src/platform/projects/service'
import { getProjectService } from '../../src/server/platform-projects'
import { projectIdOfClonePath } from '../../src/server/projects/layout'
import { addMember, findMemberByNickname, setMember } from '../../src/server/access/roster'
import { AccessStore, realFuturePath } from '../../src/server/access/store'
import { presetKeys } from './access'

/**
 * 平台帳號的測試輔助（P0-05）：建立帳號、用設定連結設定密碼、連結到名冊成員，再透過 HTTP 登入拿到 session
 * cookie。人在 Workbench 登入只剩這條路（邀請連結和用 token 換 session 已經拿掉）。
 *
 * - 沒有給 `accounts` 時，打開 `home`（預設是測試的 `SPECDESK_HOME`；測試啟動的伺服器各有自己的資料目錄，
 *   見 `workbench-server.ts`）裡的平台資料庫，伺服器執行中也可以寫（D193）。名冊也放在同一個 `home`。
 * - 帳號名稱每次隨機產生，同一次執行裡的測試共用資料庫也不會撞名。
 */
export type TestAccount = Readonly<{ id: string; username: string; password: string; nickname: string }>

export const TEST_PASSWORD_LENGTH = 24

export function uniqueUsername(prefix = 'user'): string {
	return `${prefix}-${randomBytes(5).toString('hex')}`
}

/** 平台帳號服務：給了 `accounts` 就用它，否則打開 `home`（預設是測試的 `SPECDESK_HOME`）裡的平台資料庫。 */
async function withAccounts<T>(target: Readonly<{ accounts?: AccountService; home?: string }>, run: (service: AccountService) => Promise<T>): Promise<T> {
	return target.accounts ? run(target.accounts) : withPlatformAccounts({ ...process.env, ...(target.home ? { SPECDESK_HOME: target.home } : {}) }, run)
}

/** 建立一個已經設定好密碼的平台帳號（不連結名冊）。 */
export async function createPasswordAccount(options: Readonly<{ username?: string; admin?: boolean; accounts?: AccountService; home?: string }> = {}): Promise<Omit<TestAccount, 'nickname'>> {
	const username = options.username ?? uniqueUsername()
	const password = randomBytes(TEST_PASSWORD_LENGTH).toString('base64url').slice(0, TEST_PASSWORD_LENGTH)
	return withAccounts(options, async (service) => {
		const created = await service.createAccount({ username, admin: options.admin === true }, { kind: 'system' })
		await service.setPasswordWithLink(created.setupLink.token, password, { clientAddress: 'test' })
		return { id: created.account.id, username, password }
	})
}

/**
 * 專案服務：給了 `home` 就打開那個資料目錄的平台資料庫；給了 `accounts`（測試在程序內開了平台資料庫）就用
 * 伺服器共用的那一份；都沒給時打開測試的 `SPECDESK_HOME`。
 */
async function withProjects<T>(target: Readonly<{ accounts?: AccountService; home?: string }>, run: (projects: ProjectService) => Promise<T>): Promise<T> {
	if (target.home === undefined && target.accounts) return run(await getProjectService())
	return withPlatformProjects({ ...process.env, ...(target.home ? { SPECDESK_HOME: target.home } : {}) }, ({ projects }) => run(projects))
}

/**
 * clone 裡的 Workspace 屬於哪個專案（P0-09：專案的 Workspace 在 `$SPECDESK_HOME/projects/<id>/clone/` 裡，
 * `tests/support/g0.ts` 建立）。`home` 是伺服器的資料目錄，預設是測試的 `SPECDESK_HOME`。
 */
export function projectIdOfWorkspace(workspaceRoot: string, home: string = process.env.SPECDESK_HOME!): string {
	const projectId = projectIdOfClonePath(realFuturePath(home), realFuturePath(workspaceRoot))
	if (projectId === undefined) throw new Error(`${workspaceRoot} is not in a project's clone under ${home}.`)
	return projectId
}

/**
 * 把帳號加進 Workspace 所屬的專案（P0-06：誰是成員由平台資料庫決定），給它 `templates` 範本建立的職責。已經是
 * 成員時換掉它的職責。
 */
export async function addWorkspaceProjectMember(
	workspaceRoot: string,
	accountId: string,
	options: Readonly<{ templates?: readonly RoleTemplateId[]; accounts?: AccountService; home?: string }> = {},
): Promise<void> {
	await withProjects(options, async (projects) => {
		const projectId = projectIdOfWorkspace(workspaceRoot, options.home)
		const roles = await projects.listRoles(projectId, cliActor())
		const roleIds = (options.templates ?? []).map(template => roles.find(role => role.template === template)!.id)
		const members = await projects.listMembers(projectId, cliActor())
		if (members.some(item => item.accountId === accountId)) await projects.setMemberRoles(projectId, accountId, roleIds, cliActor())
		else await projects.addMember(projectId, { accountId, roleIds }, cliActor())
	})
}

/**
 * 名冊裡的人類成員（沒有就建立，keys 照 `preset` 或 `keys`）連結到一個新的平台帳號，回傳帳號名稱和密碼。帳號同時
 * 加進 Workspace 所屬專案的成員（P0-06）；名冊是 Owner 或有 members.manage 時也給「專案管理」，`project: false` 時不加。
 */
export async function provisionAccount(
	workspaceRoot: string,
	member: Readonly<{ nickname?: string; preset?: BuiltInPresetId; keys?: readonly string[]; admin?: boolean; accounts?: AccountService; home?: string; project?: boolean; existing?: Omit<TestAccount, 'nickname'> }> = {},
): Promise<TestAccount> {
	const nickname = member.nickname ?? 'tester'
	const kind: MemberKind = 'human'
	const account = member.existing ?? await createPasswordAccount({ ...(member.admin !== undefined ? { admin: member.admin } : {}), ...(member.accounts ? { accounts: member.accounts } : {}), ...(member.home ? { home: member.home } : {}) })
	const store = (await AccessStore.open({ workspaceRoot, create: true, ...(member.home ? { home: member.home } : {}) }))!
	const keys = member.keys ? [...member.keys] : presetKeys(member.preset ?? 'owner', kind)
	if (findMemberByNickname(store.data, nickname)) await store.update(file => setMember(file, nickname, { accountId: account.id }))
	else await store.update(file => addMember(file, { nickname, keys, kind, accountId: account.id }))
	if (member.project !== false) {
		// 名冊管理者（Owner 或有 members.manage）在專案裡也是專案管理：members.manage 只在有 project.admin 時生效。
		const owner = (member.preset ?? (member.keys ? undefined : 'owner')) === 'owner' || member.keys?.includes('members.manage') === true
		await addWorkspaceProjectMember(workspaceRoot, account.id, { templates: owner ? ['project-admin'] : [], ...(member.accounts ? { accounts: member.accounts } : {}), ...(member.home ? { home: member.home } : {}) })
	}
	return { ...account, nickname }
}

/** 透過 `POST /api/auth/sign-in` 登入，回傳 session cookie（`name=value` 的兩半）。 */
export async function signIn(origin: string, account: Readonly<{ username: string; password: string }>): Promise<{ name: string; value: string }> {
	const response = await fetch(`${origin}/api/auth/sign-in`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', origin },
		body: JSON.stringify({ identifier: account.username, password: account.password }),
	})
	if (!response.ok) throw new Error(`Sign-in failed: ${response.status} ${await response.text()}`)
	const setCookie = response.headers.get('set-cookie') ?? ''
	const pair = setCookie.split(';', 1)[0] ?? ''
	const index = pair.indexOf('=')
	return { name: pair.slice(0, index), value: pair.slice(index + 1) }
}

/** `cookie` header 和改變狀態的請求需要的 `origin` header。 */
export function sessionHeaders(origin: string, cookie: Readonly<{ name: string; value: string }>): Record<string, string> {
	return { cookie: `${cookie.name}=${cookie.value}`, origin }
}
