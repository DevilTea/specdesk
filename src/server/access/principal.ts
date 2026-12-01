/**
 * 請求驗證後的身分（29 §3、D186）：存取守衛（`http.ts`）放在 `event.context.specdeskPrincipal`，權限由各服務判斷。
 *
 * - `account`：平台帳號的 Workbench session cookie（P0-05）。帳號本身還沒有任何專案權限；專案的服務照平台資料庫裡的
 *   成員資格判斷（P0-06）。
 * - `token`：這個專案的 Bearer token（P0-07，22 §1.2）。`project.permissions` 是 token 這次請求有效的權限（選定的權限和
 *   擁有者目前上限的交集，D198）；token 寫的內容算擁有者（`token.accountId`）寫的（D85）。
 */

/** cookie session 登入的平台帳號（P0-05、D118）。 */
export type SessionAccount = Readonly<{ id: string; username: string; displayName: string; admin: boolean }>

export type AccountPrincipal = Readonly<{
	type: 'account'
	account: SessionAccount
	credential: 'session'
	/** 平台 session 的 ID。 */
	credentialId: string
}>

/** token 驗證的請求是誰：trailer 的 `via agent-token:ID`、`via personal-token:ID`（D129）用 `id` 和 `type`。 */
export type TokenPrincipalInfo = Readonly<{
	id: string
	type: 'agent' | 'personal'
	accountId: string
	/** 限定職責的 Agent token 代表的職責（擁有者目前仍然擁有的）；沒有限定時是 null（D179）。 */
	roleIds: readonly string[] | null
}>

export type TokenPrincipal = Readonly<{
	type: 'token'
	credential: 'token'
	/** token 的內部 ID。 */
	credentialId: string
	token: TokenPrincipalInfo
	/** token 所屬的專案、擁有者在專案裡的職責，以及 token 這次請求有效的權限（22 §1.1 的 key）。 */
	project: Readonly<{ id: string; roleIds: readonly string[]; permissions: readonly string[] }>
}>

export type Principal = AccountPrincipal | TokenPrincipal
