/**
 * 實例守衛的錯誤（D191、D194）。伺服器啟動時遇到這些錯誤，印出訊息後以狀態碼 2 結束。
 *
 * - `instance.data_directory_held`：同一個資料目錄已經有實例在執行。
 * - `instance.data_directory_unavailable`：資料目錄的守衛檔案無法建立或上鎖（權限、檔案系統不支援鎖）。
 * - `instance.data_directory_owner`：資料目錄或專案的 clone、worktree 屬於其他使用者（D215，`ownership.ts`）。
 * - `instance.database_lease_held`：平台資料庫的租約屬於另一個實例，而且還沒到期。
 * - `instance.database_lease_lost`：執行中的實例失去了租約（續約失敗太久，或被其他實例接手）。
 */
export type InstanceGuardErrorCode
	= | 'instance.data_directory_held'
		| 'instance.data_directory_unavailable'
		| 'instance.data_directory_owner'
		| 'instance.database_lease_held'
		| 'instance.database_lease_lost'

export class InstanceGuardError extends Error {
	readonly code: InstanceGuardErrorCode

	constructor(code: InstanceGuardErrorCode, message: string, options?: ErrorOptions) {
		super(message, options)
		this.name = 'InstanceGuardError'
		this.code = code
	}
}
