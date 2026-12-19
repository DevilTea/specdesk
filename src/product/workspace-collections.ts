import type { ResourceCollectionDefinition, ResourceDocumentDefinition } from '../persistence/file-native'
import { FIXTURE_COLLECTION } from '../platform/fixtures/fixture'
import { CHAPTERS_DOCUMENT, LIFECYCLE_COLLECTION, SEMANTIC_COLLECTIONS } from '../platform/semantic/collections'
import { TOPIC_COLLECTION } from '../platform/topics/topic'

/**
 * 產品的儲存引擎登記的集合資源（20 §2）。專案的每個 worktree 開引擎時都登記同一份（`src/server/projects/context.ts`），
 * 所以變更集的寫入、分類（`src/platform/change-sets/categories.ts`）和衝突的判斷都認得這些資源。每個集合的分類要在
 * `categories.ts` 登記，否則寫入一律拒絕。
 *
 * - 語意節點（P1-01、F-01、F-02）：`semantic/stories`、`features`、`rules`、`scenarios`、`nouns`，分類 `semantic`（D321：每條 Rule、每個名詞一個檔案）。
 * - Lifecycle（P1-17）：`semantic/lifecycles`，分類 `semantic`（D243）。
 * - 範例資料（P1-08）：`fixtures`，分類 `fixture`（20 §2、22 §1.1、D91）。
 * - 主題（P1-09）：`topics`，分類 `topic`（20 §2、22 §1.1、D64）。
 */
export const PRODUCT_RESOURCE_COLLECTIONS: readonly ResourceCollectionDefinition[] = Object.freeze([
	...SEMANTIC_COLLECTIONS,
	LIFECYCLE_COLLECTION,
	FIXTURE_COLLECTION,
	TOPIC_COLLECTION,
])

/**
 * 產品的儲存引擎登記的文件資源（單檔、沒有 ID）：章的清單 `semantic/chapters.json`（11 §6「章」〔共識：D460〕），分類 `semantic`。
 */
export const PRODUCT_RESOURCE_DOCUMENTS: readonly ResourceDocumentDefinition[] = Object.freeze([CHAPTERS_DOCUMENT])
