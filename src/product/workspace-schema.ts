import { WORKSPACE_LAYOUT } from '../persistence/paths'
import { defineWorkspaceSchemaPolicy } from '../persistence/schema-policy'
import packageJson from '../../package.json' with { type: 'json' }

/**
 * Workspace 檔案格式的版本，由產品決定（D62、D112：第一次公開發佈前維持 schemaVersion 1）。
 *
 * 儲存引擎接受注入的 policy；runtime 和 init 一律從這裡取得版本，不從開啟的 Workspace 推測。
 */
export const CURRENT_WORKSPACE_SCHEMA_VERSION = packageJson.specdeskWorkspaceSchemaVersion

/**
 * `specdesk init` 寫進 Workspace `.gitignore` 的規則：server hold 和它的暫存檔。交易日誌和鎖不在
 * Workspace 裡（D115），不需要規則。
 */
export const WORKSPACE_GITIGNORE_RULES: readonly string[] = Object.freeze([
	WORKSPACE_LAYOUT.serverHoldPath,
	WORKSPACE_LAYOUT.metadataFilePath('.server-hold-*.tmp'),
])

/**
 * 沒有 Workspace 升級程式（D62、D112）：policy 只認得目前的 `schemaVersion`，其他版本一律不支援。
 */
export const PRODUCT_WORKSPACE_SCHEMA_POLICY = defineWorkspaceSchemaPolicy({
	currentVersion: CURRENT_WORKSPACE_SCHEMA_VERSION,
})
