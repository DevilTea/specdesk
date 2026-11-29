import {
	isRecord,
	type JsonValue,
	validateJsonValue,
	Validator,
	type ValidationResult,
} from '../validation'

/**
 * Workspace manifest（`workspace.json`）在儲存引擎眼中的樣子：一個 JSON 物件，帶整數的 `schemaVersion`（D62、D112）。
 *
 * 內容是 Workspace 設定（20 §2：manifest、Workspace 設定、啟用的模組、Partition 和指派），模型和驗證在
 * `src/platform/workspace/settings.ts`（P0-15）。儲存引擎只管外殼：讀寫、revision CAS、schemaVersion 的判斷；不檢查設定的
 * 內容，服務寫入前和 merge 前另外驗證。uiux 的 `i18n`、`viewports`、`themes` 已經不屬於 Workspace 設定（D33、D52、D53：
 * viewport 和主題放進 Design System 套件，預設 Locale 屬於字典）。
 */
export type WorkspaceManifest = { schemaVersion: number; [key: string]: JsonValue }

/** manifest 的外殼：JSON 物件、`schemaVersion` 是正整數。設定的內容不在這裡檢查。 */
export function validateWorkspaceManifest(input: unknown): ValidationResult<WorkspaceManifest> {
	const v = new Validator()
	const root = v.object(input, '')
	if (!root)
		return v.finish<WorkspaceManifest>(input)
	validateJsonValue(input, '', v)
	if (!isRecord(root) || !Number.isInteger(root.schemaVersion) || typeof root.schemaVersion !== 'number' || root.schemaVersion < 1)
		v.issue('workspace.invalid_schema_version', '/schemaVersion', 'Workspace schemaVersion must be a positive integer.')
	return v.finish<WorkspaceManifest>(input)
}
