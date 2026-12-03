import type { WorkspaceIndexConfig } from '../platform/derived-index/index'
import { SEMANTIC_INDEX_CONTRIBUTORS } from '../platform/semantic/index-contributors'

/**
 * 產品的衍生索引和 `validate` 的設定（P1-04，`src/platform/derived-index/`）：每個登記在 `workspace-collections.ts`、會持有或
 * 成為引用目標的集合，在這裡登記一個 contributor。Asset 是固定的版面，不用登記。
 *
 * - 語意節點（P1-01）：`story`、`feature`、`contract`、`scenario`。
 * - 之後的集合（Lifecycle P1-17、範例資料 P1-08、主題 P1-09）各自加上自己的 contributor；Lifecycle 另外在 `context.lifecycles`
 *   提供決策表條件的 domain。
 */
export const PRODUCT_WORKSPACE_INDEX: WorkspaceIndexConfig = Object.freeze({
	contributors: Object.freeze([...SEMANTIC_INDEX_CONTRIBUTORS]),
	context: Object.freeze({}),
	// 語意資料夾整個歸語意集合管（20 §2）：底下不符合版面的檔案擋 merge（21 §4〔推得：D250、22 §3〕）。
	layoutRoots: Object.freeze(['semantic']),
})
