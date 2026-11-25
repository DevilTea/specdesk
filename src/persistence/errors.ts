import type { Diagnostic } from '../domain/validation'

export type PersistenceErrorCode =
	| 'persistence.invalid_identity'
	| 'persistence.path_rejected'
	| 'persistence.invalid_json'
	| 'persistence.invalid_resource'
	| 'persistence.identity_mismatch'
	| 'persistence.resource_not_found'
	| 'persistence.resource_exists'
	/** 資源已軟刪除（D58），要先復原才能改寫或再刪除。 */
	| 'persistence.resource_deleted'
	/** 復原一個沒有被刪除的資源。 */
	| 'persistence.resource_not_deleted'
	| 'persistence.write_failed'
	| 'persistence.lock_busy'
	| 'persistence.recovery_failed'
	/** 儲存引擎的狀態目錄位置或內容不安全（在 worktree 或 `.git` 裡、屬於別的 worktree、是符號連結）。 */
	| 'persistence.state_directory_rejected'
	/** 這個儲存引擎實例已經關閉（專案封存或刪除時卸載，P0-06）。 */
	| 'persistence.closed'
	| 'workspace.manifest_missing'
	| 'workspace.schema_unsupported'

export class PersistenceError extends Error {
	readonly code: PersistenceErrorCode
	readonly diagnostics: readonly Diagnostic[]
	override readonly cause?: unknown

	constructor(code: PersistenceErrorCode, message: string, options: { diagnostics?: readonly Diagnostic[]; cause?: unknown } = {}) {
		super(message)
		this.name = 'PersistenceError'
		this.code = code
		this.diagnostics = options.diagnostics ?? []
		this.cause = options.cause
	}
}
