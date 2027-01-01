import { validateAssetMetadata } from '../../domain/assets'
import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { isUuidV7 } from '../../domain/uuid-v7'
import { isJsonObject, jsonNestingExceeds, MAX_JSON_DEPTH, type Diagnostic, type JsonObject } from '../../domain/validation'
import { ASSET_CONTENT_FILENAME, ASSET_DIRECTORY, ASSET_METADATA_FILENAME, ASSET_RESOURCE_KIND } from '../../persistence/assets'
import { breather } from '../semantic/breather'
import type { AssetDigest, SnapshotEntry, WorkspaceSnapshot } from './snapshot'

/**
 * 衍生索引（P1-04；21 §1 第 3 點、§2–§4，D95、D72）：從 Workspace 的檔案算出來的節點表和引用表，加上反向查詢（誰引用了這個
 * ID）。21 §1：反向關聯只靠可以重建的衍生索引計算，不寫進任何權威檔案。
 *
 * **放在哪裡**：只在記憶體裡，每次從一個 {@link WorkspaceSnapshot} 建出來，不寫進 Git，也不寫進資料庫。D72 允許可以重建的索引
 * 放資料庫，但每個變更集、每個長期分支的 commit 各有一份內容，放資料庫要處理每一次寫入、同步、fetch 的失效；建一次只是讀一遍
 * Workspace 的語意檔案（O(檔案數)），不值得那些失效的風險。Git 的 commit 不會變，所以 {@link buildDerivedIndex} 照
 * `snapshot.identity`（Workspace 的 tree OID）快取最近幾份，merge 前的驗證反覆讀同一個目標分支時不重算。刪掉快取重建的結果
 * 一定相同（{@link clearDerivedIndexCache}，測試比對）。
 *
 * **可以插拔**：每種集合登記一個 {@link IndexContributor}（目錄、怎麼從一個檔案取出節點和引用、需要整個索引的檢查）。目前是
 * 語意節點的四個集合（`src/platform/semantic/index-contributors.ts`）；Lifecycle（P1-17）、主題（P1-09）等新的集合各自登記，
 * 片段陣列的引用（F-03）、錨點（P1-18）、`eventPath`（P1-21）由所在集合的 contributor 多取出幾種引用。Asset
 * （`assets/<id>/`，20 §8）是儲存引擎固定的版面，不用登記：它的節點和中繼資料、內容的一致性在這裡處理。
 *
 * **節點**：每個資源（D321 之後 Rule 也是自己的資源）和每個 Asset 是一個節點，以內部 ID 查。同一個 ID 可以有好幾個節點（繞過服務
 * 的檔案，20 §7 的「ID 唯一」），由驗證報出來。節點的 `deleted` 是「實際上已刪除」：自己帶刪除標記，或 contributor 給的 `parent`
 * （Rule 所屬的 Feature）已軟刪除（11 §2〔推得：D58、D321〕）。
 *
 * **引用**：關聯（21 §3 的關係詞彙）和結構性引用（21 §2）都是一筆 {@link IndexedReference}，記來源節點、在來源檔案裡的位置
 * （JSON pointer）、關係名稱、目標 ID，以及允許的目標種類。目標的存在、種類和是否已軟刪除由驗證（`validate.ts`）照 D110
 * 判斷；兩層解析的引用（Lifecycle 的 member、狀態名稱，21 §2）由所在集合自己的檢查處理（`resolvedBy: 'contributor'`），
 * 索引照樣記下，給 Impact（P1-13）用。
 */

/** 驗證診斷的等級：`error` 擋 merge（D110 的目標不存在、圖完整性、schema）；`warning` 只警告（D58、D110 的已軟刪除）；`advisory` 從不擋（D241）。 */
export type ValidationLevel = 'error' | 'warning' | 'advisory'

/**
 * 一筆驗證診斷：`path` 是在 `file`（Workspace 裡的相對路徑）裡的 JSON pointer；`node` 是相關的節點 ID（引用的來源、重複的 ID），
 * `target` 是引用的目標。`kind` 是建議性診斷的種類（11 §7.4，D265、D276，`src/domain/diagnostic-kinds.ts`），目前只有 Lifecycle 的
 * 整合層檢查標上（P1-19）。
 */
/** `reasons`、`claims`：狀態模型的主張沒有查完的原因，和這筆提醒牽連到的主張（17 §5.6、§9.2，`state-claim-findings.ts`）。 */
/** `reached`：檢查主張時確定走到了這個不合型別，和怎麼走到（17 §9.2）；沒有不代表走不到。 */
/** `example`：例子表一致性檢查的附加資訊（哪一列、哪個欄、哪一層、列的來源和提示，W-03f）。 */
export type ValidationDiagnostic = Diagnostic & Readonly<{ level: ValidationLevel; file?: string; node?: string; target?: string; missing?: string; unmatched?: string; kind?: DiagnosticKind; example?: import('../semantic/examples-check').ExampleFindingDetail; sampling?: import('../semantic/expression-sampling').SamplingDetail; reasons?: readonly import('../semantic/claim-evidence').ClaimReason[]; claims?: readonly import('../semantic/state-claim-findings').NamedClaim[]; reached?: import('../semantic/claim-evidence').OutOfRangeView }>

export type IndexedNode = Readonly<{
	id: string
	/** 節點種類：集合的種類（`story`、`feature`、`rule`…）或 `asset`。 */
	kind: string
	/** 實際上已軟刪除：自己帶刪除標記，或 `parent` 是允許的種類而且已軟刪除（Rule 所屬的 Feature，11 §2〔推得：D58、D321〕）。 */
	deleted: boolean
	/** 所在的檔案（Workspace 裡的相對路徑）。 */
	file: string
	/** contributor 給的上層資源 ID（Rule 的 `parent`）；沒有時不出現。 */
	parent?: string
}>

export type IndexedReference = Readonly<{
	/** 持有這個引用的節點（資源本身）。`deleted` 是實際上已刪除（{@link IndexedNode.deleted}）。 */
	source: Readonly<{ id: string; kind: string; deleted: boolean }>
	file: string
	/** 在來源檔案裡的 JSON pointer，例如 `/demonstrates/0`。 */
	path: string
	/** 關係（`motivates`、`demonstrates`、`constrains`）或結構性引用的名稱（例如 `decisionTable.lifecycle`）。 */
	relation: string
	category: 'relation' | 'structural'
	target: string
	/** 允許的目標種類；`undefined` 是不檢查種類。 */
	allowed?: readonly string[]
	/** `generic`（預設）：驗證照 D110 檢查目標；`contributor`：所在集合自己的檢查做兩層解析（21 §2），驗證不重複報。 */
	resolvedBy?: 'generic' | 'contributor'
	/** 這個引用是資源的上層（Rule 的 `parent`）：上層已軟刪除時，驗證每個上層合併成一筆警告，不每個資源各報一筆。 */
	container?: true
	/** 目標是內嵌元素（公式、Predicate、欄位、enum 值，W-03d）：只看幾個資源的驗證要從 `elementSource` 集合找持有它的檔案。 */
	element?: true
}>

/** contributor 從一個檔案取出的內容。引用的 `file`、`source` 由索引補上（來源一律是這個資源）。 */
export type ContributedResource = Readonly<{
	/** 內容本身的檢查（schema；只有繞過服務的檔案才會有），一律是 `error`。位置相對於檔案。 */
	diagnostics: readonly Diagnostic[]
	/** 引用。 */
	references: readonly Readonly<Omit<IndexedReference, 'source' | 'file'>>[]
	/**
	 * 這個資源跟著哪個資源一起算已刪除（Rule 所屬的 Feature，11 §2〔推得：D58、D321〕）：`id` 解析到 `kinds` 裡的種類、而且已軟刪除時，
	 * 這個資源實際上算已刪除。只看一層。引用本身另外放在 {@link references}（照 D110 檢查目標）。
	 */
	parent?: Readonly<{ id: string; kinds: readonly string[] }>
	/**
	 * 這個資源定義的名稱（Workspace 的名稱空間，D324 第 3 點；F-02 只有名詞的 `key`，W-03d 加上公式、Predicate、決策表）。`id` 是定義的
	 * ID（名詞是資源本身，內嵌的定義是自己的 ID），`match` 是比對用的形式（ASCII 小寫，D341），`path` 是名稱在檔案裡的位置。
	 */
	names?: readonly ContributedName[]
	/**
	 * 這個資源的檢查也讀引用它的這些種類的資源（例如名詞寫了 `per` 或 `outside` 時，要看哪些操作會改它，17 §9.2）：只看幾個資源的驗證寫到它時一起讀。和 {@link IndexContributor.checksReferrers} 不同，內容用得到時才讀。
	 */
	readReferrers?: readonly string[]
	/** 只看幾個資源的驗證寫到這個資源時，和 {@link IndexContributor.closureReferrers} 一樣讀這幾種引用方，不論它有哪些關係（Rule 的主張，17 §2）。 */
	closureReferrers?: readonly string[]
	/**
	 * 這個資源裡帶 ID 的內嵌元素（W-03d：Rule 的公式、Predicate 和公式直接寫的 enum 值，名詞的欄位和 enum 值；21 §2〔推得：D110、D323〕）。
	 * 它們是衍生索引的節點，記下所在的資源：引用它們的一方照一般規則判斷目標不存在（元素不在了）和已刪除（所在的資源實際上已刪除），
	 * 同一個元素 ID 出現在兩個檔案時 validate 報 error（11 §2〔推得：D57、D321〕）。
	 */
	elements?: readonly ContributedElement[]
}>

/** 一個內嵌元素（{@link ContributedResource.elements}）：元素 ID、種類（`formula`、`predicate`、`nounField`、`enumValue`）和在檔案裡的位置。 */
export type ContributedElement = Readonly<{ id: string; kind: string; path: string }>

/** 索引裡的一個內嵌元素：所在的資源、檔案，和實際上是否已刪除（所在的資源實際上已刪除）。 */
export type IndexedElement = ContributedElement & Readonly<{ file: string; holder: Readonly<{ id: string; kind: string }>; deleted: boolean }>

/** 一個定義的名稱（{@link ContributedResource.names}）。 */
export type ContributedName = Readonly<{ id: string; kind: string; key: string; match: string; path: string }>

/** 索引裡的一個名稱：定義它的資源、檔案，和定義實際上是否已刪除（所在的資源實際上已刪除，{@link IndexedNode.deleted}）。 */
export type IndexedName = ContributedName & Readonly<{ file: string; source: Readonly<{ id: string; kind: string }>; deleted: boolean }>

/** 讀得懂的一個集合資源（檔案是 JSON 物件、`id` 和檔名相同、刪除標記合法）。 */
export type IndexedResource = Readonly<{ kind: string; id: string; deleted: boolean; data: JsonObject; file: string }>

/**
 * 讀得懂、中繼資料合法的一個 Asset（`asset.json` 去掉 `id` 和刪除標記，20 §8）。語意 diff 和 Impact（P1-13）照它判斷 Asset 改了
 * 沒有：替換內容一定改到 `digest`（D154）。
 */
export type IndexedAsset = Readonly<{ id: string; deleted: boolean; data: JsonObject; file: string }>

/** 驗證時交給 contributor 的檢查的東西。 */
export type ValidationContext = Readonly<{
	/**
	 * 引用 Lifecycle 的條件怎麼解析 domain（決策表，`decision-table-check.ts` 的 `LifecycleDomainResolver`）。Lifecycle 資源
	 * （P1-17）之前一律不存在。
	 */
	lifecycles?: (index: DerivedIndex) => import('../semantic/decision-table-check').LifecycleDomainResolver
	/** 每次 validate 一個物件（`validate.ts` 給），check 用它共用一次 validate 的狀態，例如例子表的求值預算（W-03f）。 */
	run?: object
	/** {@link IndexContributor.claims} 用的閘門（`semantic/claim-plan.ts`）：哪些主張超過上限，和現在還沒有結果的怎麼記。 */
	claims?: import('../semantic/claim-plan').ClaimGate
	/** {@link IndexContributor.claims} 用：這份索引不是主張的診斷（`validate.ts`，每份索引算一次）。狀態模型的主張要知道規格哪裡有錯（17 §5.4）；沒有人叫就不算。 */
	content?: () => Promise<readonly ValidationDiagnostic[]>
	/**
	 * 只看幾個資源的驗證（`focused.ts`，寫入的回應）：索引只有部分的資源。要讀整個 Workspace 才算得對的檢查照原本的分析，例如 Lifecycle 的
	 * guard 抽象（W-05：決策表讀的名詞不一定在索引裡；11 §7.4〔推得：D405〕寫入的回應照舊只附原本的分析）。
	 */
	focused?: boolean
	/** {@link focused} 時寫到的檔案：診斷只列這些檔案的，很貴的檢查可以不算其他檔案。 */
	written?: ReadonlySet<string>
	/** 主張的診斷要不要看例子列算出的結果（D531）。只問哪些主張還沒有結果時不要，才不必檢查例子表（`claimDiagnostics`）。 */
	exampleRows?: boolean
}>

/**
 * 一種集合怎麼進索引。`directory` 底下的每個 `<UUIDv7>.json` 是一個資源（和儲存引擎的集合相同，`file-native.ts`）；其他檔案
 * 不符合版面，驗證報 `validation.off_layout_file`（21 §4〔推得：D250、22 §3〕）。
 */
export type IndexContributor = Readonly<{
	kind: string
	directory: string
	/**
	 * 這種資源持有的引用會被 {@link checksReferrers} 的檢查讀（例如 Rule 的錨點）：只看幾個資源的驗證（`focused.ts`）寫到
	 * `checksReferrers` 的資源時，要掃這種集合的全部檔案找出引用方（依內容戳記快取）。
	 */
	referrerSource?: boolean
	/** 從一個讀得懂的資源取出引用、`parent` 和 schema 診斷（純函式）。內容不合法時盡量照樣取出，引用的目標只收 UUIDv7。 */
	extract(resource: IndexedResource): ContributedResource
	/** 需要整個索引的檢查（例如決策表引用的 Lifecycle）。 */
	check?(resource: IndexedResource, index: DerivedIndex, context: ValidationContext): Promise<readonly ValidationDiagnostic[]>
	/**
	 * 主張（證明和抽樣，D499）的診斷。和 {@link check} 分開：check 的結果只看內容，每份索引算一次；主張在背景算，同一份索引會看好幾次，每次用當時已經有的結果。
	 */
	claims?(resource: IndexedResource, index: DerivedIndex, context: ValidationContext): Promise<readonly ValidationDiagnostic[]>
	/**
	 * {@link check} 也讀引用這個資源的其他資源（例如 Lifecycle 的條件事件要有 Rule 的 condition 錨點，P1-18）。只看幾個資源的驗證
	 * 寫到這種資源時，一起讀引用它的資源；引用方只能在 {@link referrerSource} 的集合裡。
	 */
	checksReferrers?: boolean
	/**
	 * 和 {@link checksReferrers} 一起用：{@link check} 也讀引用方再往外的引用（操作的結果的合成要編譯錨在操作上的 Rule 的決策表，D463 (3)）。只看幾個資源的驗證
	 * 寫到這種資源時，引用它的檔案也沿它們的引用往下讀（決策表的欄引用的公式、名詞和 Lifecycle，內嵌元素再沿閉包往下讀）。
	 */
	followsReferrers?: boolean
	/**
	 * 這種資源會定義名稱（{@link ContributedResource.names}，例如名詞，F-02）：只看幾個資源的驗證寫到定義名稱的資源時，要掃這種集合的
	 * 全部檔案找出同名的定義（依內容戳記快取），重複的診斷才和整個 Workspace 的驗證相同。名稱算不算數看定義所在的資源實際上是否已刪除
	 * （{@link IndexedNode.deleted}，包括 `parent` 已軟刪除）；寫入時的檢查（`src/platform/semantic/names.ts`）用同一個語意。
	 */
	nameSource?: boolean
	/**
	 * 這種資源帶內嵌元素（{@link ContributedResource.elements}，例如 Rule 的公式、名詞的欄位，W-03d）：只看幾個資源的驗證寫到引用內嵌元素、
	 * 或自己帶元素的資源時，要掃這種集合的全部檔案找出持有那些元素的檔案和同一個元素 ID 的檔案（依內容戳記快取）。
	 */
	elementSource?: boolean
	/**
	 * {@link check} 也讀引用這些關係的目標的其他資源（W-03f：Scenario 的例子表要讀錨定在 `eventPath` 那份 Lifecycle 上的 condition Rule 和它的決策表）。
	 * 只看幾個資源的驗證寫到這種資源時，`referrerSource` 集合裡引用同一個目標的檔案也一起讀進索引（再沿它們的元素引用往下讀）。
	 */
	targetReferrers?: readonly string[]
	/**
	 * 和 {@link targetReferrers} 一樣，但只讀這些種類的集合裡的引用方（key 是這種資源持有的關係，值是引用方的種類）：例如 Rule 的事件錨點要知道同一份 Lifecycle 的
	 * 事件有沒有由操作觸發（D463 (4)），只要讀觸發它的操作，不必讀錨在同一份 Lifecycle 上的其他 Rule。引用方照樣沿它們的引用往下讀。
	 */
	targetReferrerKinds?: Readonly<Record<string, readonly string[]>>
	/**
	 * {@link claims} 也讀這些關係的目標的持有者：`kind` 種類裡引用目標的資源，和一路引用它們的同種資源；再加上引用這些持有者的 `referrers` 種類的資源（只要它本身）。
	 * 例如操作改了一份清單時，要看哪些名詞有 ref 指到它（可能經由另一個名詞的型別），和那些名詞的值有沒有別的地方用到（D519、D520）。
	 */
	targetHolders?: Readonly<Record<string, Readonly<{ kind: string; referrers: readonly string[] }>>>
	/**
	 * {@link claims} 也看這些種類的引用方自己的檢查結果（D531：沒查完選不選得到的結果，看測這個操作的 Scenario 的列算出什麼）。只看幾個資源的驗證寫到這種資源時，引用它的這幾種資源
	 * 當成也寫到了：它們的檢查要讀的全部讀進來，但不列它們的診斷。
	 */
	checkedWithReferrers?: readonly string[]
	/**
	 * {@link check} 也讀經由某些關係引用的目標再往外的引用（W-03g1：Scenario 的例子表要讀它 `demonstrates` 的 Rule 的錨點的 Lifecycle 和 Predicate）。
	 * key 是這種資源持有的關係，值是目標的哪些關係也要讀進索引：只看幾個資源的驗證寫到這種資源時，那些目標檔案的這些引用的目標也一起讀（內嵌元素再沿閉包往下讀）。
	 */
	targetReferences?: Readonly<Record<string, readonly string[]>>
	/**
	 * 和 {@link targetReferences} 一起用：經由這些關係（目標的關係）讀進來的檔案，引用它們的檔案也一起讀進索引，再沿引用往下讀（例如 Scenario 的受測的操作觸發的
	 * Lifecycle 上錨在狀態的 invariant，操作後的快照算列經過的快照，D493 (1)）。
	 */
	targetReferencesReferrers?: readonly string[]
	/**
	 * 只看幾個資源的驗證寫到這種資源、而且它有這些關係時，閉包（公式、`definedBy` 沿路）讀進來的檔案被這些種類的資源引用的，那些資源也讀進索引，只讀它本身（例如錨在操作上的 Rule 讀到的
	 * 名詞，是不是別的操作挑的，D528）。
	 */
	closureReferrers?: Readonly<Record<string, readonly string[]>>
	/**
	 * 只看幾個資源的驗證讀進這種資源（寫到的、引用的目標或閉包裡的）時，這些關係的目標也一起讀進索引（例如集合名詞 `of` 指的 enum 名詞，D466）：
	 * 這種資源的檢查和用到它的資源的檢查都要讀那些目標。目標是內嵌元素時（名詞的 `definedBy` 指的公式、Predicate 或決策表的輸出，D468），持有它的檔案讀進來，
	 * 再沿閉包往下讀（和元素引用一樣）。
	 */
	followedRelations?: readonly string[]
}>

/**
 * 索引和驗證用的設定：登記的 contributor 加上驗證的 context。`layoutRoots` 是整個資料夾都歸集合管的地方（例如 `semantic`）：
 * 底下不在任何集合目錄、不是 `<UUIDv7>.json` 的檔案都不符合版面。產品的設定在 `src/product/workspace-index.ts`。
 */
/**
 * 單檔的文件資源怎麼進索引（例如章的清單 `semantic/chapters.json`，D460）：固定路徑的一個 JSON 物件，沒有 ID、不是節點。它合乎版面；讀不懂或
 * `validate` 回報問題時是 error（`validation.unreadable_resource` 或 `validate` 的代碼）。讀得懂的物件放在 {@link DerivedIndex.documents}。
 */
export type IndexDocument = Readonly<{
	kind: string
	path: string
	validate(data: JsonObject): readonly Diagnostic[]
}>

/** 索引裡讀得懂的一份文件資源（內容不一定合法，問題另有 error）。 */
export type IndexedDocument = Readonly<{ kind: string; file: string; data: JsonObject }>

export type WorkspaceIndexConfig = Readonly<{
	contributors: readonly IndexContributor[]
	/** 單檔的文件資源（{@link IndexDocument}）。 */
	documents?: readonly IndexDocument[]
	context?: ValidationContext
	layoutRoots?: readonly string[]
	/** 上限（預設 {@link MAX_RESOURCE_BYTES}、{@link MAX_SNAPSHOT_JSON_BYTES}）；只給測試調小。 */
	limits?: Readonly<{ resourceBytes?: number; snapshotBytes?: number; assetBytes?: number }>
}>

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

/** 一個 Asset 的內容要比對的大小和 digest（{@link BuildOptions.deferAssetContent} 時先記下來，之後再比對）。 */
export type PendingAssetContent = Readonly<{ id: string; file: string; size: number; digest: string }>

export class DerivedIndex {
	/** ID → 節點（重複時有好幾個，依檔案排序）。 */
	readonly nodes: ReadonlyMap<string, readonly IndexedNode[]>
	/** 所有引用，依檔案、位置排序。 */
	readonly references: readonly IndexedReference[]
	/** 讀得懂的集合資源，依檔案排序。 */
	readonly resources: readonly IndexedResource[]
	/** 建索引時就看得出來的問題：讀不懂的檔案、schema、Asset 的一致性。 */
	readonly diagnostics: readonly ValidationDiagnostic[]
	readonly config: WorkspaceIndexConfig
	/** 讀進來的 JSON 位元組數（快取照它限制記憶體）。 */
	readonly bytes: number
	/** 還沒比對內容的 Asset（只有 `deferAssetContent` 時才有）。 */
	readonly pendingAssetContent: readonly PendingAssetContent[]
	/** 讀得懂、中繼資料合法的 Asset，依 ID 查（P1-13 的語意 diff）。 */
	readonly assets: ReadonlyMap<string, IndexedAsset>
	/**
	 * 名稱索引（11 §2「名詞、公式和 Predicate」〔共識：D324、D341〕）：比對用的名稱（ASCII 小寫）→ 定義這個名稱的定義（包括實際上已刪除
	 * 的，依檔案、位置排序）。沒有刪除的定義在同一個名稱下超過一個時，`validate` 報 `validation.name_duplicate`。
	 */
	readonly names: ReadonlyMap<string, readonly IndexedName[]>
	/** 內嵌元素：元素 ID → 元素（同一個 ID 在好幾個地方時有好幾筆，依檔案、位置排序）。 */
	readonly elements: ReadonlyMap<string, readonly IndexedElement[]>
	private readonly byTarget: ReadonlyMap<string, readonly IndexedReference[]>
	private readonly bySource: ReadonlyMap<string, readonly IndexedReference[]>

	private readonly byHolder: ReadonlyMap<string, readonly IndexedElement[]>
	/** 讀得懂的文件資源，依種類查（{@link IndexDocument}）。 */
	readonly documents: ReadonlyMap<string, IndexedDocument>

	constructor(input: Readonly<{ nodes: readonly IndexedNode[]; references: readonly IndexedReference[]; resources: readonly IndexedResource[]; diagnostics: readonly ValidationDiagnostic[]; config: WorkspaceIndexConfig; bytes?: number; pendingAssetContent?: readonly PendingAssetContent[]; assets?: readonly IndexedAsset[]; names?: readonly IndexedName[]; elements?: readonly IndexedElement[]; documents?: readonly IndexedDocument[] }>) {
		this.documents = new Map((input.documents ?? []).map(document => [document.kind, document]))
		const nodes = new Map<string, IndexedNode[]>()
		for (const node of [...input.nodes].sort((a, b) => compareCodeUnits(a.file, b.file))) {
			const list = nodes.get(node.id)
			if (list) list.push(node)
			else nodes.set(node.id, [node])
		}
		this.nodes = nodes
		this.references = Object.freeze([...input.references].sort((a, b) => compareCodeUnits(a.file, b.file) || compareCodeUnits(a.path, b.path)))
		this.resources = Object.freeze([...input.resources].sort((a, b) => compareCodeUnits(a.file, b.file)))
		this.diagnostics = Object.freeze([...input.diagnostics])
		this.config = input.config
		this.bytes = input.bytes ?? 0
		this.pendingAssetContent = Object.freeze([...input.pendingAssetContent ?? []])
		this.assets = new Map((input.assets ?? []).map(asset => [asset.id, asset]))
		const names = new Map<string, IndexedName[]>()
		for (const name of [...input.names ?? []].sort((a, b) => compareCodeUnits(a.file, b.file) || compareCodeUnits(a.path, b.path))) {
			const list = names.get(name.match)
			if (list) list.push(name)
			else names.set(name.match, [name])
		}
		this.names = names
		const elements = new Map<string, IndexedElement[]>()
		const byHolder = new Map<string, IndexedElement[]>()
		for (const element of [...input.elements ?? []].sort((a, b) => compareCodeUnits(a.file, b.file) || compareCodeUnits(a.path, b.path))) {
			const list = elements.get(element.id)
			if (list) list.push(element)
			else elements.set(element.id, [element])
			const held = byHolder.get(element.holder.id)
			if (held) held.push(element)
			else byHolder.set(element.holder.id, [element])
		}
		this.elements = elements
		this.byHolder = byHolder
		const group =(key: (reference: IndexedReference) => string) => {
			const map = new Map<string, IndexedReference[]>()
			for (const reference of this.references) {
				const list = map.get(key(reference))
				if (list) list.push(reference)
				else map.set(key(reference), [reference])
			}
			return map
		}
		this.byTarget = group(reference => reference.target)
		this.bySource = group(reference => reference.source.id)
	}

	/** 這個 ID 的節點（沒有時是空的；重複時有好幾個）。 */
	resolve(id: string): readonly IndexedNode[] {
		return this.nodes.get(id) ?? []
	}

	/**
	 * 引用的目標：這個 ID 的節點，沒有時是同 ID 的內嵌元素（換成節點的形狀：種類是元素的種類，檔案和刪除狀態是所在的資源的，21 §2
	 * 〔推得：D110、D323〕）。驗證照它判斷目標存在、種類和已刪除。
	 */
	resolveTarget(id: string): readonly IndexedNode[] {
		const nodes = this.nodes.get(id)
		if (nodes) return nodes
		return (this.elements.get(id) ?? []).map(element => ({ id, kind: element.kind, deleted: element.deleted, file: element.file }))
	}

	/** 一個資源裡的內嵌元素（依位置）。 */
	elementsIn(resourceId: string): readonly IndexedElement[] {
		return this.byHolder.get(resourceId) ?? []
	}

	/** 反向查詢：引用這個 ID 的引用（Impact、未被引用的 Asset 從這裡查）。 */
	referencesTo(id: string): readonly IndexedReference[] {
		return this.byTarget.get(id) ?? []
	}

	/** 這個節點持有的引用。 */
	referencesFrom(id: string): readonly IndexedReference[] {
		return this.bySource.get(id) ?? []
	}

	/** 補上延後比對的 Asset 內容（`digests` 是內容檔案 → 大小和 digest，讀不到的不在裡面），回傳新的索引。 */
	withAssetContent(digests: ReadonlyMap<string, AssetDigest>): DerivedIndex {
		const diagnostics = [...this.diagnostics]
		for (const pending of this.pendingAssetContent) diagnostics.push(...assetContentDiagnostics(pending, digests.get(pending.file)))
		return new DerivedIndex({ nodes: [...this.nodes.values()].flat(), references: this.references, resources: this.resources, diagnostics, config: this.config, bytes: this.bytes, assets: [...this.assets.values()], names: [...this.names.values()].flat(), elements: [...this.elements.values()].flat(), documents: [...this.documents.values()] })
	}

	/** 可以比對的形式（排序過的節點和引用）：同樣的 Workspace 建出同樣的結果。 */
	toJSON(): Readonly<{ nodes: readonly IndexedNode[]; references: readonly IndexedReference[]; names: readonly IndexedName[]; diagnostics: readonly ValidationDiagnostic[] }> {
		return { nodes: [...this.nodes.values()].flat(), references: this.references, names: [...this.names.values()].flat(), diagnostics: this.diagnostics }
	}
}

function unreadable(file: string, reason: string): ValidationDiagnostic {
	return { level: 'error', code: 'validation.unreadable_resource', path: '/', file, message: `${file} cannot be read (${reason}); it was changed outside specdesk.` }
}

/**
 * 繞過服務的內容的上限（21 §4〔推得：D250、22 §3〕：超過的檔案算讀不懂，驗證本身不崩潰、不耗盡記憶體）：
 *
 * - 一個集合資源或 `asset.json` 最多 {@link MAX_RESOURCE_BYTES}：服務寫出的最大的檔案（帶決策表的 Rule、Lifecycle）遠小於這個
 *   數字。
 * - 一次建索引最多讀 {@link MAX_SNAPSHOT_JSON_BYTES} 的 JSON、{@link MAX_SNAPSHOT_ASSET_BYTES} 的 Asset 內容：超過時其餘的不讀，報一筆
 *   `validation.too_large`（fail closed）。
 * - 巢狀深度上限是 `MAX_JSON_DEPTH`（`src/domain/validation.ts`），解析之前先掃過文字。
 * - 每批最多讀 {@link READ_BATCH_BYTES}，解析完就丟掉位元組。
 */
export const MAX_RESOURCE_BYTES = 4 * 1024 * 1024
export const MAX_SNAPSHOT_JSON_BYTES = 256 * 1024 * 1024
/**
 * Asset 內容的上限：大於它的內容不讀（比對結果一定是不一致）。平台設定的單一 Asset 上限最多是 `ASSET_MAX_BYTES_CEILING`
 * （`src/platform/config.ts`，約 3 MiB），服務寫不出更大的 Asset（測試確認這個數字不小於它）。
 */
export const MAX_ASSET_CONTENT_BYTES = 4 * 1024 * 1024
/** 一次驗證最多讀多少 Asset 內容來算 digest；超過時報 `validation.too_large`（fail closed）。 */
export const MAX_SNAPSHOT_ASSET_BYTES = 2 * 1024 * 1024 * 1024
const READ_BATCH_BYTES = 16 * 1024 * 1024

/** 解析一個集合資源的檔案（和儲存引擎讀資源相同的規則，`file-native.ts` 的 `decode`）；讀不懂時回傳原因。 */
function decodeResource(bytes: Uint8Array, id: string): Readonly<{ deleted: boolean; data: JsonObject }> | string {
	let text: string
	try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
	catch { return 'not valid UTF-8' }
	if (jsonNestingExceeds(text)) return `it nests deeper than ${MAX_JSON_DEPTH} levels`
	let value: unknown
	try { value = JSON.parse(text) }
	catch { return 'not valid JSON' }
	if (!isJsonObject(value)) return 'not a JSON object'
	if (value.id !== id) return 'its id is not its file name'
	if (Object.hasOwn(value, 'deleted') && value.deleted !== true) return 'its deleted marker is not true'
	const { id: _id, deleted: _deleted, ...data } = value
	void _id
	void _deleted
	return { deleted: value.deleted === true, data: data as JsonObject }
}

/** 照 `config.contributors` 檢查登記：種類和目錄都不能重複。 */
function assertContributors(contributors: readonly IndexContributor[]): void {
	const kinds = new Set<string>()
	const directories = new Set<string>()
	for (const contributor of contributors) {
		if (kinds.has(contributor.kind) || contributor.kind === ASSET_RESOURCE_KIND) throw new TypeError(`Index contributor kind ${contributor.kind} is registered twice.`)
		if (directories.has(contributor.directory) || contributor.directory === ASSET_DIRECTORY) throw new TypeError(`Index contributor directory ${contributor.directory} is registered twice.`)
		kinds.add(contributor.kind)
		directories.add(contributor.directory)
	}
}

/**
 * 照 `snapshot.identity` 快取的索引：設定 → 識別 → 索引（最近用過的放後面）。設定是模組裡的常數，數量很少。
 *
 * 每次寫入都是一份新的內容，所以快取會一直加到上限。上限照實際佔用的記憶體算：索引活著時，照它快取的公式、檢查和覆蓋也都活著（`WeakMap`），遠比讀進來的 JSON 大。
 */
const indexCache = new Map<WorkspaceIndexConfig, Map<string, Promise<DerivedIndex>>>()
const cachedBytes = new Map<Promise<DerivedIndex>, number>()
/**
 * 一份索引連同照它快取的東西佔的記憶體，是 JSON 位元組數的幾倍。
 * `bytes` 1.86 MB 的規格跑過 validate 和 coverage 之後量到 10 到 11 倍（#347）；檢查多的規格可能更多，所以這是估計，不是保證。
 */
const RETAINED_PER_BYTE = 12
const INDEX_CACHE_MEMORY = 256 * 1024 * 1024
/** 快取得了的，超過上限也留最近用過的這幾份：驗證一個變更集要它和 base。帶 `since` 的比較要 4 份，`bytes` 超過約 5 MB 時就留不下。 */
const KEPT_INDEXES = 2
/** JSON 超過這麼大的索引不快取，每次重建。 */
const LARGEST_CACHED_INDEX = 32 * 1024 * 1024

/** 測試用：清掉索引的快取（重建的結果要和快取的相同）。 */
export function clearDerivedIndexCache(): void {
	indexCache.clear()
	cachedBytes.clear()
}

function evict(): void {
	let total = [...cachedBytes.values()].reduce((sum, value) => sum + value, 0) * RETAINED_PER_BYTE
	for (const cache of indexCache.values()) {
		for (const [key, entry] of cache) {
			if (total <= INDEX_CACHE_MEMORY || cachedBytes.size <= KEPT_INDEXES) return
			if (!cachedBytes.has(entry)) continue
			total -= cachedBytes.get(entry)! * RETAINED_PER_BYTE
			cachedBytes.delete(entry)
			cache.delete(key)
		}
	}
}

export type BuildOptions = Readonly<{
	/**
	 * 先不比對 Asset 的內容，記在 `pendingAssetContent`，由呼叫端之後補上（{@link DerivedIndex.withAssetContent}）：worktree 上的讀取
	 * 不在引擎的鎖裡算 digest（`src/server/projects/change-sets.ts` 的 `derivedIndex`）。只用在沒有識別的快照（不快取）。
	 */
	deferAssetContent?: boolean
}>

/**
 * 從一個 Workspace 建衍生索引。`snapshot.identity` 有值時（Git 的 tree）照它快取，同一份內容只建一次。
 */
export function buildDerivedIndex(snapshot: WorkspaceSnapshot, config: WorkspaceIndexConfig, options: BuildOptions = {}): Promise<DerivedIndex> {
	if (snapshot.identity === undefined || options.deferAssetContent === true) return buildUncached(snapshot, config, options)
	let cache = indexCache.get(config)
	if (!cache) indexCache.set(config, cache = new Map())
	const key = snapshot.identity
	const hit = cache.get(key)
	if (hit) {
		cache.delete(key)
		cache.set(key, hit)
		return hit
	}
	const built = buildUncached(snapshot, config, options)
	cache.set(key, built)
	const settled = cache
	built.then((index) => {
		if (settled.get(key) !== built) return
		if (index.bytes > LARGEST_CACHED_INDEX) settled.delete(key)
		else {
			cachedBytes.set(built, index.bytes)
			evict()
		}
	}, () => {
		// 失敗的不留在快取裡（例如 Git 暫時讀不到）。
		if (settled.get(key) === built) settled.delete(key)
	})
	return built
}

async function buildUncached(snapshot: WorkspaceSnapshot, config: WorkspaceIndexConfig, options: BuildOptions): Promise<DerivedIndex> {
	assertContributors(config.contributors)
	const nodes: IndexedNode[] = []
	const references: IndexedReference[] = []
	const resources: IndexedResource[] = []
	/** 定義的名稱（`deleted` 在算出實際上已刪除之後補上）。 */
	const names: Omit<IndexedName, 'deleted'>[] = []
	/** 內嵌元素（`deleted` 同上）。 */
	const elements: Omit<IndexedElement, 'deleted'>[] = []
	/** 檔案 → contributor 給的 `parent`（實際上已刪除用）。 */
	const parents = new Map<string, Readonly<{ id: string; kinds: readonly string[] }>>()
	const diagnostics: ValidationDiagnostic[] = []
	const maxResource = config.limits?.resourceBytes ?? MAX_RESOURCE_BYTES
	const budget = { remaining: config.limits?.snapshotBytes ?? MAX_SNAPSHOT_JSON_BYTES, read: 0, exceeded: false }
	/** 照預算讀一組檔案；超過預算的不讀（`budget.exceeded`）。 */
	const take = (size: number) => {
		if (budget.exceeded || size > budget.remaining) {
			budget.exceeded = true
			return false
		}
		budget.remaining -= size
		budget.read += size
		return true
	}

	// 解析很多檔案時分段做，中間讓別的請求做事；內容已經讀進來，讓出不影響結果。
	const breathe = breather()
	for (const contributor of config.contributors) {
		const prefix = `${contributor.directory}/`
		const files: { file: string; id: string; size: number }[] = []
		for (const entry of await snapshot.list(contributor.directory)) {
			const name = entry.path.slice(prefix.length)
			// 不是 `<UUIDv7>.json` 一般檔案的項目不符合版面，由 checkLayout 報（21 §4）。
			if (!entry.regular || name.includes('/') || !name.endsWith('.json')) continue
			const id = name.slice(0, -'.json'.length)
			if (!isUuidV7(id)) continue
			const size = entry.size ?? 0
			// 檔名就是 ID：讀不懂照樣算這個種類的資源（和寫入時的種類解析一致，`collections.ts`）。
			if (size > maxResource || !take(size)) {
				if (size > maxResource) diagnostics.push(unreadable(entry.path, `it is larger than ${maxResource} bytes`))
				nodes.push({ id, kind: contributor.kind, deleted: false, file: entry.path })
				continue
			}
			files.push({ file: entry.path, id, size })
		}
		for (const batch of batches(files)) {
			const contents = await snapshot.read(batch.map(item => item.file))
			for (const { file, id } of batch) {
				await breathe()
				const bytes = contents.get(file)
				const decoded = bytes ? decodeResource(bytes, id) : 'the file could not be read'
				if (typeof decoded === 'string') {
					diagnostics.push(unreadable(file, decoded))
					nodes.push({ id, kind: contributor.kind, deleted: false, file })
					continue
				}
				const resource: IndexedResource = Object.freeze({ kind: contributor.kind, id, deleted: decoded.deleted, data: decoded.data, file })
				resources.push(resource)
				const extracted = contributor.extract(resource)
				nodes.push({ id, kind: contributor.kind, deleted: decoded.deleted, file, ...(extracted.parent ? { parent: extracted.parent.id } : {}) })
				if (extracted.parent) parents.set(file, extracted.parent)
				for (const item of extracted.diagnostics) diagnostics.push({ ...item, level: 'error', file })
				for (const reference of extracted.references) references.push({ ...reference, source: { id, kind: contributor.kind, deleted: decoded.deleted }, file })
				for (const name of extracted.names ?? []) names.push({ ...name, file, source: { id, kind: contributor.kind } })
				for (const element of extracted.elements ?? []) elements.push({ ...element, file, holder: { id, kind: contributor.kind } })
			}
		}
	}
	const effective = effectivelyDeleted(nodes, parents)
	const deletedFiles = new Set(effective.nodes.filter(node => node.deleted).map(node => node.file))

	const documents = await indexDocuments(snapshot, config, diagnostics, take, maxResource)
	await checkLayout(snapshot, config, diagnostics)
	const assetBudget = { remaining: config.limits?.assetBytes ?? MAX_SNAPSHOT_ASSET_BYTES }
	const takeAsset = (size: number) => {
		if (budget.exceeded || size > assetBudget.remaining) {
			budget.exceeded = true
			return false
		}
		assetBudget.remaining -= size
		return true
	}
	const assets: IndexedAsset[] = []
	const pendingAssetContent = await indexAssets(snapshot, effective.nodes as IndexedNode[], diagnostics, take, takeAsset, maxResource, options, assets)
	if (budget.exceeded) diagnostics.push({ level: 'error', code: 'validation.too_large', path: '/', message: `The Workspace has more than ${config.limits?.snapshotBytes ?? MAX_SNAPSHOT_JSON_BYTES} bytes of resource files, so some were not read or checked; the merge is blocked until it is smaller (21 §4).` })
	return new DerivedIndex({ nodes: effective.nodes, references: effective.references(references), resources, diagnostics, config, bytes: budget.read, pendingAssetContent, assets, names: names.map(name => ({ ...name, deleted: deletedFiles.has(name.file) })), elements: elements.map(element => ({ ...element, deleted: deletedFiles.has(element.file) })), documents })
}

/** 文件資源（{@link IndexDocument}）：存在就讀，讀不懂或內容不合法是 error。 */
async function indexDocuments(snapshot: WorkspaceSnapshot, config: WorkspaceIndexConfig, diagnostics: ValidationDiagnostic[], take: (size: number) => boolean, maxResource: number): Promise<readonly IndexedDocument[]> {
	const found: IndexedDocument[] = []
	for (const document of config.documents ?? []) {
		// 直接讀這個路徑，不列整個資料夾（只看幾個資源的驗證也讀它，`focused.ts`）；讀不到（不存在、符號連結）時略過，不是一般檔案由 checkLayout 報。
		const bytes = (await snapshot.read([document.path])).get(document.path)
		if (bytes === undefined) continue
		if (bytes.length > maxResource) {
			diagnostics.push(unreadable(document.path, `it is larger than ${maxResource} bytes`))
			continue
		}
		if (!take(bytes.length)) continue
		let value: unknown
		try { value = bytes === undefined ? undefined : JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
		catch { value = undefined }
		if (!isJsonObject(value)) {
			diagnostics.push(unreadable(document.path, 'it is not a JSON object'))
			continue
		}
		for (const item of document.validate(value as JsonObject)) diagnostics.push({ ...item, level: 'error', file: document.path })
		found.push(Object.freeze({ kind: document.kind, file: document.path, data: value as JsonObject }))
	}
	return found
}

/**
 * 實際上已刪除（11 §2〔推得：D58、D321〕）：資源自己帶刪除標記，或 `parent` 解析到允許的種類、而且那個節點已軟刪除（只看一層；
 * 同一個 ID 有好幾個節點時，任何一個符合就算）。節點和引用的來源都換成實際的狀態，D257 的降級和讀取的排除才一致。
 */
function effectivelyDeleted(nodes: readonly IndexedNode[], parents: ReadonlyMap<string, Readonly<{ id: string; kinds: readonly string[] }>>): Readonly<{ nodes: readonly IndexedNode[]; references: (list: readonly IndexedReference[]) => readonly IndexedReference[] }> {
	if (parents.size === 0) return { nodes, references: list => list }
	const byId = new Map<string, IndexedNode[]>()
	for (const node of nodes) {
		const list = byId.get(node.id)
		if (list) list.push(node)
		else byId.set(node.id, [node])
	}
	const deletedFiles = new Set<string>()
	const result = nodes.map((node) => {
		const parent = parents.get(node.file)
		if (node.deleted || !parent || !(byId.get(parent.id) ?? []).some(item => item.deleted && parent.kinds.includes(item.kind))) return node
		deletedFiles.add(node.file)
		return { ...node, deleted: true }
	})
	return { nodes: result, references: list => list.map(reference => deletedFiles.has(reference.file) && !reference.source.deleted ? { ...reference, source: { ...reference.source, deleted: true } } : reference) }
}

/** 每批最多 {@link READ_BATCH_BYTES}（至少一個檔案）。 */
function batches<Item extends Readonly<{ size: number }>>(items: readonly Item[]): Item[][] {
	const result: Item[][] = []
	let current: Item[] = []
	let bytes = 0
	for (const item of items) {
		if (current.length > 0 && bytes + item.size > READ_BATCH_BYTES) {
			result.push(current)
			current = []
			bytes = 0
		}
		current.push(item)
		bytes += item.size
	}
	if (current.length > 0) result.push(current)
	return result
}

function offLayout(file: string): ValidationDiagnostic {
	return { level: 'error', code: 'validation.off_layout_file', path: '/', file, message: `${file} is not part of the Workspace layout (a resource is <collection>/<internal ID>.json, an Asset is assets/<internal ID>/asset.json and content); remove or move it (21 §4).` }
}

/**
 * 語意資料夾和集合目錄底下不符合版面的項目（21 §4〔推得：D250、22 §3〕）：只有登記的集合目錄的直接子項、是一般檔案的
 * `<UUIDv7>.json` 合法；README、`.gitkeep`、子資料夾裡的檔案、符號連結、gitlink 都不合法。worktree 裡空的集合目錄不算（Git 不記空資料夾）。
 */
async function checkLayout(snapshot: WorkspaceSnapshot, config: WorkspaceIndexConfig, diagnostics: ValidationDiagnostic[]): Promise<void> {
	const directories = new Set(config.contributors.map(contributor => contributor.directory))
	const documentPaths = new Set((config.documents ?? []).map(document => document.path))
	const seen = new Set<string>()
	for (const root of [...config.layoutRoots ?? [], ...directories]) {
		for (const entry of await snapshot.list(root)) {
			if (seen.has(entry.path)) continue
			seen.add(entry.path)
			// 文件資源（D460 的章清單）合乎版面；不是一般檔案時照樣不符合。
			if (entry.regular && documentPaths.has(entry.path)) continue
			// 集合資料夾本身不是資料夾（一般檔案、符號連結、gitlink）時，快照列出它自己：不符合版面（21 §4〔推得：D250、22 §3〕）。
			// 真的資料夾不會出現在列表裡，空的也不會。上一層已經報過（例如 `semantic` 是一個檔案，worktree 列 `semantic/features`
			// 時也列出它自己）就不重複報。
			if (!entry.regular && directories.has(entry.path) && [...seen].some(path => entry.path.startsWith(`${path}/`))) continue
			const slash = entry.path.lastIndexOf('/')
			const name = entry.path.slice(slash + 1)
			const valid = entry.regular && directories.has(entry.path.slice(0, slash)) && name.endsWith('.json') && isUuidV7(name.slice(0, -'.json'.length))
			if (!valid) diagnostics.push(offLayout(entry.path))
		}
	}
}

function assetContentDiagnostics(pending: PendingAssetContent, content: AssetDigest | undefined): readonly ValidationDiagnostic[] {
	if (!content) return [{ level: 'error', code: 'validation.unreadable_resource', path: '/', file: pending.file, node: pending.id, message: `${pending.file} cannot be read; it was changed outside specdesk.` }]
	if (content.size !== pending.size || content.digest !== pending.digest)
		return [{ level: 'error', code: 'asset.content_mismatch', path: '/', file: pending.file, node: pending.id, message: `The content of Asset ${pending.id} does not match the size and digest in ${ASSET_METADATA_FILENAME} (20 §8).` }]
	return []
}

/**
 * Asset（20 §8）：每個 `assets/<UUIDv7>/` 是一個節點（種類 `asset`，刪除標記在 `asset.json`）。merge 前的驗證檢查中繼資料和
 * 內容一致〔推得：D249〕：`asset.json` 讀得懂、`id` 和資料夾相同、中繼資料合法；`content` 存在，大小和 digest 和記下的相同（所有
 * Asset 的內容一次交給 `snapshot.digests`）。不是 `<UUIDv7>/asset.json`、`<UUIDv7>/content` 一般檔案的項目不符合版面
 * （`validation.off_layout_file`，21 §4〔推得：D250、22 §3〕）。回傳延後比對的內容（`deferAssetContent` 時）。
 */
async function indexAssets(snapshot: WorkspaceSnapshot, nodes: IndexedNode[], diagnostics: ValidationDiagnostic[], take: (size: number) => boolean, takeAsset: (size: number) => boolean, maxResource: number, options: BuildOptions, assets: IndexedAsset[]): Promise<readonly PendingAssetContent[]> {
	const directories = new Map<string, { metadata?: SnapshotEntry; content?: SnapshotEntry }>()
	for (const entry of await snapshot.list(ASSET_DIRECTORY)) {
		const [, id, name, ...rest] = entry.path.split('/')
		if (!entry.regular || !id || !isUuidV7(id) || rest.length > 0 || (name !== ASSET_METADATA_FILENAME && name !== ASSET_CONTENT_FILENAME)) {
			diagnostics.push(offLayout(entry.path))
			continue
		}
		const item = directories.get(id) ?? {}
		directories.set(id, item)
		if (name === ASSET_METADATA_FILENAME) item.metadata = entry
		else item.content = entry
	}
	const ids = [...directories.keys()].sort(compareCodeUnits)
	const readable = ids.filter((id) => {
		const metadata = directories.get(id)!.metadata
		return metadata !== undefined && (metadata.size ?? 0) <= maxResource && take(metadata.size ?? 0)
	})
	const metadataFiles = new Map<string, Uint8Array>()
	for (const batch of batches(readable.map(id => ({ id, size: directories.get(id)!.metadata!.size ?? 0 })))) {
		for (const [path, bytes] of await snapshot.read(batch.map(item => `${ASSET_DIRECTORY}/${item.id}/${ASSET_METADATA_FILENAME}`))) metadataFiles.set(path, bytes)
	}
	const pending: PendingAssetContent[] = []
	for (const id of ids) {
		const state = directories.get(id)!
		const file = `${ASSET_DIRECTORY}/${id}/${ASSET_METADATA_FILENAME}`
		const contentFile = `${ASSET_DIRECTORY}/${id}/${ASSET_CONTENT_FILENAME}`
		const fail = (code: string, message: string, at = file) => diagnostics.push({ level: 'error', code, path: '/', file: at, node: id, message })
		if (state.metadata === undefined) {
			fail('asset.metadata_missing', `Asset ${id} has no ${ASSET_METADATA_FILENAME} (20 §8).`)
			nodes.push({ id, kind: ASSET_RESOURCE_KIND, deleted: false, file })
			continue
		}
		const bytes = metadataFiles.get(file)
		const decoded = (state.metadata.size ?? 0) > maxResource ? `it is larger than ${maxResource} bytes` : bytes ? decodeResource(bytes, id) : 'the file could not be read'
		if (typeof decoded === 'string') {
			fail('validation.unreadable_resource', `${file} cannot be read (${decoded}); it was changed outside specdesk.`)
			nodes.push({ id, kind: ASSET_RESOURCE_KIND, deleted: false, file })
			continue
		}
		nodes.push({ id, kind: ASSET_RESOURCE_KIND, deleted: decoded.deleted, file })
		const metadata = validateAssetMetadata(decoded.data)
		if (!metadata.ok) {
			for (const item of metadata.diagnostics) diagnostics.push({ ...item, level: 'error', file, node: id })
			continue
		}
		assets.push(Object.freeze({ id, deleted: decoded.deleted, data: decoded.data, file }))
		if (state.content === undefined) {
			fail('asset.content_missing', `Asset ${id} has no ${ASSET_CONTENT_FILENAME} (20 §8).`, contentFile)
			continue
		}
		// 列出的大小和記下的不同時不必讀就知道不一致；太大的內容不讀（21 §4〔推得：D250、22 §3〕）。
		if (state.content.size !== metadata.value.size || metadata.value.size > MAX_ASSET_CONTENT_BYTES) {
			fail('asset.content_mismatch', `The content of Asset ${id} does not match the size and digest in ${ASSET_METADATA_FILENAME} (20 §8).`, contentFile)
			continue
		}
		if (!takeAsset(metadata.value.size)) continue
		pending.push({ id, file: contentFile, size: metadata.value.size, digest: metadata.value.digest })
	}
	if (options.deferAssetContent === true) return pending
	const digests = await snapshot.digests(pending.map(item => item.file), MAX_ASSET_CONTENT_BYTES)
	for (const item of pending) diagnostics.push(...assetContentDiagnostics(item, digests.get(item.file)))
	return []
}
