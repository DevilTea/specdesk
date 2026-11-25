import { inCatalogOrder, type PermissionKey } from '../../application/access/keys'
import { memberLabel, type LabelPreset } from '../../application/access/labels'
import type { MemberPrincipal, SessionAccount } from '../../application/access/principal'
import type { Membership } from '../../platform/projects/service'
import type { StoredMember } from './roster'
import { memberKeys } from './service'

/**
 * 人在過渡期路由上的身分（P0-06 取代 P0-05 的名冊銜接）。
 *
 * - **誰是成員**由平台資料庫的專案成員決定（`project_members`，帳號要啟用中）：用 cookie session 登入的帳號不是
 *   過渡期專案的成員時，就沒有任何權限，名冊有沒有連結都一樣。專案層級的權限（`project.admin` 等，22 §1.1）也
 *   只來自資料庫的職責（{@link MemberPrincipal.project}）。
 * - **過渡期路由的名冊 key**（`workspace.read` 這一套，P0-17 依 RFC 的 key 重建之後移除）：
 *   - 所有成員都能讀取專案的全部內容（D122），所以成員一律有讀取的 key（{@link MEMBER_BASELINE_KEYS}）；
 *   - 其他名冊 key（例如 `members.manage`、`presets.manage`、`views.write`）沒有對應的 RFC 權限，這裡不翻譯：
 *     名冊裡連結到這個帳號的成員有的話照樣生效（「只在過渡期專案保留名冊銜接」），沒有連結就沒有。所以成員資格
 *     由資料庫決定，名冊只決定過渡期路由還能多做什麼。
 * - 名冊 token 留給 P0-07：連結到帳號的成員的 token，在帳號不是專案成員時一併失效（22 §1.2），權限仍然是名冊的
 *   key；Agent 成員（沒有連結帳號）的 token 不受影響。
 */

/** 專案成員在過渡期路由上一定有的名冊 key：讀取（D122）。 */
export const MEMBER_BASELINE_KEYS: readonly PermissionKey[] = Object.freeze(['workspace.read', 'product-kit.source.read'])

/** 沒有連結名冊成員時，principal 的 `memberId`（不會和名冊成員的 ID 撞在一起）。 */
export function accountMemberId(accountId: string): string {
	return `account:${accountId}`
}

/** 專案成員在過渡期路由上的名冊 key：基本的讀取，加上名冊裡連結的成員的 key。 */
export function projectMemberKeys(rosterMember: Pick<StoredMember, 'kind' | 'keys'> | undefined): PermissionKey[] {
	return inCatalogOrder([...MEMBER_BASELINE_KEYS, ...(rosterMember ? memberKeys(rosterMember) : [])])
}

/** 用 cookie session 登入、而且是過渡期專案成員的人。 */
export function projectMemberPrincipal(input: Readonly<{
	account: SessionAccount
	sessionId: string
	membership: Membership
	rosterMember: StoredMember | undefined
	presets: readonly LabelPreset[]
}>): MemberPrincipal {
	const keys = projectMemberKeys(input.rosterMember)
	return {
		type: 'member',
		memberId: input.rosterMember?.id ?? accountMemberId(input.account.id),
		nickname: input.rosterMember?.nickname ?? input.account.displayName,
		kind: 'human',
		keys,
		label: memberLabel({ kind: 'human', keys }, input.presets),
		credential: 'session',
		credentialId: input.sessionId,
		account: input.account,
		project: { id: input.membership.projectId, roleIds: input.membership.roleIds, permissions: input.membership.permissions },
	}
}
