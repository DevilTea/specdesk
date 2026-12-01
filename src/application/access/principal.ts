import type { PermissionKey } from './keys'
import type { MemberLabel } from './labels'

/**
 * Authenticated principals (accepted identity decision 1). Every request on `/api/*` and `/projects/<slug>/mcp`
 * resolves to exactly one principal or to none; the shared application layer authorizes and
 * stamps from it, so transports never decide permissions themselves.
 */
export const MEMBER_KINDS = ['human', 'agent'] as const
export type MemberKind = typeof MEMBER_KINDS[number]

/** How the request authenticated: a browser cookie session, a bearer token, or an in-process system credential. */
export type PrincipalCredential = 'session' | 'token' | 'system'

export type MemberPrincipal = Readonly<{
	type: 'member'
	memberId: string
	nickname: string
	kind: MemberKind
	/**
	 * The member's permission keys, resolved from its stored keys on every request (Rule
	 * 01a11485-ebdd-70fc-b853-0621caf056b8): catalog keys only, and never a `humanOnly` key for an
	 * Agent (`grantedKeys`). Which of them take effect depends on the credential: see
	 * `effectiveKeys` in `policy.ts`.
	 */
	keys: readonly PermissionKey[]
	/**
	 * The member's label (Clause 01a11c09-a49b-78c7-9304-7b8239f8a8cf), computed from its stored
	 * keys when the request authenticates and never stored (Rule 01a11c09-c9be-736b-95a4-0b39d6f64cf0).
	 * It authorizes nothing.
	 */
	label: MemberLabel
	credential: 'session' | 'token'
	/** Public id of the token or session that authenticated the request. */
	credentialId: string
	/**
	 * 用平台帳號的 cookie session 登入時，那個帳號（P0-05）。bearer token 沒有這個欄位。
	 */
	account?: SessionAccount
	/**
	 * cookie session 的帳號在這個專案的成員資格（P0-06，平台資料庫）：職責和實際的專案權限（22 §1.1 的 key）。
	 * 過渡期路由的 `keys` 另外計算（`src/server/access/project-members.ts`）。bearer token 沒有這個欄位。
	 */
	project?: ProjectMembershipSummary
	/**
	 * 平台資料庫裡的專案 token（P0-07，22 §1.2）驗證的請求：token 本身和擁有者。這時 `project.permissions` 是這個
	 * token 這次請求有效的權限，`keys` 是從它推出來的過渡期名冊 key（`transitional-keys.ts`）。
	 */
	token?: TokenPrincipalInfo
}>

/**
 * token 驗證的請求是誰（P0-07）：P0-12 依 D23、D178 判斷作者時，token 寫的內容算擁有者（`accountId`）寫的；trailer 的
 * `via agent-token:ID`、`via personal-token:ID`（D129）用 `id` 和 `type`。
 */
export type TokenPrincipalInfo = Readonly<{
	id: string
	type: 'agent' | 'personal'
	accountId: string
	/** 限定職責的 Agent token 代表的職責（擁有者目前仍然擁有的）；沒有限定時是 null。 */
	roleIds: readonly string[] | null
}>

/** 專案成員資格的摘要（P0-06）：權限 key 是 22 §1.1 的那一套（`src/platform/projects/permissions.ts`）。 */
export type ProjectMembershipSummary = Readonly<{ id: string; roleIds: readonly string[]; permissions: readonly string[] }>

/** cookie session 登入的平台帳號（P0-05、D118）。 */
export type SessionAccount = Readonly<{ id: string; username: string; displayName: string; admin: boolean }>

/**
 * 已經用平台帳號登入、但不是這個專案成員的人（P0-06 起依平台資料庫的專案成員判斷）。沒有任何權限 key，只能讀
 * 自己的 session 和登出；專案管理把帳號加進專案，或平台管理員把帳號加成專案管理（29 §2）。平台和專案管理的路由
 * （`/api/platform/*`、`/api/projects/*`）也用這個 principal，由各自的服務判斷權限。
 */
export type AccountPrincipal = Readonly<{
	type: 'account'
	account: SessionAccount
	credential: 'session'
	/** 平台 session 的 ID。 */
	credentialId: string
}>

export const SYSTEM_PRINCIPAL_IDS = ['system:capture'] as const
export type SystemPrincipalId = typeof SYSTEM_PRINCIPAL_IDS[number]

/**
 * Server-internal clients (formal capture): never members, never actors, holding no permission key
 * and no label (Clause 01a114ec-ea96-764e-876b-464e3319b3db); they may perform only a fixed
 * operation allowlist (Clause 01a11c09-a3bb-7ad4-a889-d50b124d3679).
 */
export type SystemPrincipal = Readonly<{
	type: 'system'
	id: SystemPrincipalId
	credential: 'system'
}>

export type Principal = MemberPrincipal | SystemPrincipal | AccountPrincipal

export function isMemberKind(value: unknown): value is MemberKind {
	return typeof value === 'string' && (MEMBER_KINDS as readonly string[]).includes(value)
}

/** The server-stamped Review/Decision actor (decision 6). */
export type StampedActor = Readonly<{ type: MemberKind; id: string; displayName: string }>

export function principalActor(principal: MemberPrincipal): StampedActor {
	return { type: principal.kind, id: `member:${principal.memberId}`, displayName: principal.nickname }
}
