/**
 * 登入提供者（29 §3、D118）。帳號和登入方式分開：提供者只負責「這個人是誰」，回答一個平台帳號或一個
 * 外部身分；session 和 token 一律由平台自己發，下游不知道使用者是怎麼登入的。
 *
 * 提供者分成兩類，介面一開始就照這兩類設計，平台可以同時啟用多種（`SPECDESK_AUTH_PROVIDERS`）：
 * - **輸入帳號密碼的**（`credentials`）：本機密碼（第一版唯一的實作）、之後的 LDAP bind。Workbench 的
 *   登入表單把帳號名稱或 email 和密碼交給它。
 * - **轉址的**（`redirect`）：之後的 OIDC（authorization code 加上 PKCE）。Workbench 把瀏覽器導到
 *   `begin` 給的網址，提供者回呼時由 `complete` 驗證。
 *
 * 外部提供者回答的是 `(provider, subject)`，平台用 `account_identities` 對應到帳號（一個帳號可以連結
 * 多個外部身分），所以之後加上 OIDC 或 LDAP 時，帳號、成員關係和 token 都不用動，schema 也不用改。
 */

/** 提供者驗證通過時回答的身分。 */
export type ProviderIdentity
	/** 提供者直接認得的平台帳號（本機密碼）。 */
	= | Readonly<{
		type: 'account'
		accountId: string
		/**
		 * 驗證時用到的憑證狀態（本機密碼是那時的雜湊）。平台建立 session 的交易裡再比對一次，驗證期間密碼被
		 * 重設（重新產生設定連結）的話，這次登入不算數。
		 */
		credential?: string
	}>
	/** 外部身分，平台透過 `account_identities` 對應到帳號。 */
		| Readonly<{ type: 'external'; provider: string; subject: string }>

export type ProviderOutcome = Readonly<{ ok: true; identity: ProviderIdentity }> | Readonly<{ ok: false }>

/** 輸入帳號密碼的提供者。 */
export interface CredentialsProvider {
	readonly id: string
	readonly kind: 'credentials'
	/**
	 * 驗證帳號名稱（或 email）和密碼。帳號不存在、停用或沒有密碼時，花的時間要和密碼錯誤相同，
	 * 失敗的原因也不對外區分。
	 */
	authenticate(input: Readonly<{ identifier: string; password: string }>): Promise<ProviderOutcome>
}

/** 轉址的提供者（第一版沒有實作，之後的 OIDC 照這個介面）。 */
export interface RedirectProvider {
	readonly id: string
	readonly kind: 'redirect'
	/** 開始登入：回傳要把瀏覽器導去的網址，以及回呼時要比對的狀態（state、PKCE verifier）。 */
	begin(input: Readonly<{ origin: string; returnTo: string }>): Promise<Readonly<{ location: string; state: string }>>
	/** 提供者回呼：驗證 `query` 和 `begin` 留下的狀態，回答外部身分。 */
	complete(input: Readonly<{ origin: string; query: URLSearchParams; state: string }>): Promise<ProviderOutcome>
}

export type SignInProvider = CredentialsProvider | RedirectProvider

/** Workbench 用來畫登入畫面的提供者描述（`GET /api/auth/providers`）。 */
export type ProviderDescription = Readonly<{ id: string; kind: SignInProvider['kind'] }>

export function describeProvider(provider: SignInProvider): ProviderDescription {
	return { id: provider.id, kind: provider.kind }
}
