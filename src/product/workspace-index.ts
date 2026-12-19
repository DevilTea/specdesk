import type { DerivedIndex, IndexedResource, WorkspaceIndexConfig } from '../platform/derived-index/index'
import { FIXTURE_INDEX_CONTRIBUTOR } from '../platform/fixtures/fixture'
import { CHAPTERS_PATH, CHAPTERS_RESOURCE_KIND, validateChaptersData } from '../platform/semantic/chapters'
import { fixtureNounFindings } from '../platform/semantic/fixture-noun'
import { indexLifecycleResolver, LIFECYCLE_INDEX_CONTRIBUTOR, SEMANTIC_INDEX_CONTRIBUTORS } from '../platform/semantic/index-contributors'
import { TOPIC_INDEX_CONTRIBUTOR } from '../platform/topics/topic'

/**
 * 產品的衍生索引和 `validate` 的設定（P1-04，`src/platform/derived-index/`）：每個登記在 `workspace-collections.ts`、會持有或
 * 成為引用目標的集合，在這裡登記一個 contributor。Asset 是固定的版面，不用登記。
 *
 * - 語意節點（P1-01、F-01、F-02）：`story`、`feature`、`rule`、`scenario`、`noun`（名詞也進名稱索引，`validate` 報重複的名稱）。
 * - Lifecycle（P1-17）：`lifecycle`，另外在 `context.lifecycles` 提供決策表條件的 domain。
 * - 範例資料（P1-08）：`fixture`，被 Scenario 的 `fixtures` 引用（結構性引用，21 §2），範例資料之間不互相引用（D114）。W-03d 加上 `noun`
 *   （以名詞當型別，19 §4）：值不符合名詞是 validate 的 error（`fixture-noun.ts`）。集合目錄 `fixtures/` 底下不符合版面的檔案照樣擋 merge
 *   （集合目錄一律檢查）。
 * - 主題（P1-09）：`topic`，被語意節點的 `derivedFrom` 指向（21 §3）；參考資料是指向 Asset 的結構性引用（21 §2、20 §8）。
 * - 之後的集合各自加上自己的 contributor。
 */
export const PRODUCT_WORKSPACE_INDEX: WorkspaceIndexConfig = Object.freeze({
	contributors: Object.freeze([...SEMANTIC_INDEX_CONTRIBUTORS, LIFECYCLE_INDEX_CONTRIBUTOR, Object.freeze({ ...FIXTURE_INDEX_CONTRIBUTOR, check: (resource: IndexedResource, index: DerivedIndex) => fixtureNounFindings(resource, index) }), TOPIC_INDEX_CONTRIBUTOR]),
	// 章的清單（D460）：`semantic/chapters.json` 合乎版面，內容不合法是 error。
	documents: Object.freeze([Object.freeze({ kind: CHAPTERS_RESOURCE_KIND, path: CHAPTERS_PATH, validate: validateChaptersData })]),
	// 決策表條件引用的 Lifecycle 從索引裡的 Lifecycle 資源解析（P1-17）。
	context: Object.freeze({ lifecycles: indexLifecycleResolver }),
	// 語意資料夾整個歸語意集合管（20 §2）：底下不符合版面的檔案擋 merge（21 §4〔推得：D250、22 §3〕）。
	layoutRoots: Object.freeze(['semantic']),
})
