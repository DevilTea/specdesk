import { defineWorkspaceSchemaPolicy } from '../persistence/schema-policy'
import packageJson from '../../package.json' with { type: 'json' }

/**
 * Workspace 檔案格式的版本，由產品決定（D62、D112：第一次公開發佈前維持 schemaVersion 1）。
 *
 * 儲存引擎接受注入的 policy；runtime 和 init 一律從這裡取得版本，不從開啟的 Workspace 推測。
 */
export const CURRENT_WORKSPACE_SCHEMA_VERSION = packageJson.specdeskWorkspaceSchemaVersion

/**
 * 沒有 Workspace 升級程式（D62、D112）：policy 只認得目前的 `schemaVersion`，其他版本一律不支援。
 */
export const PRODUCT_WORKSPACE_SCHEMA_POLICY = defineWorkspaceSchemaPolicy({
	currentVersion: CURRENT_WORKSPACE_SCHEMA_VERSION,
})
