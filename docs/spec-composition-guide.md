# 規格導覽：階層、格式與組合

這份文件是閱讀與撰寫地圖，不定義新的節點、欄位或驗證規則。格式、關聯和已定語意以 [RFC](rfc/README.md) 為準；要實際撰寫時，查 [Semantic Spec authoring](../skills/specdesk-semantic-spec/authoring.md)。下文的送審案例是教學示意，不是 SpecDesk 產品的規格。

## 先分清楚三種結構

1. **組織範圍。** Workspace 管理專案規格，~~可用 Partition 分組及指定適用設定。Partition 不是使用者需求的上下層。~~ 語意規格不分前後台，一律共用（2026-12-19 由 D475 修訂：拿掉核心的 Partition）。啟用 UI 模組時，View 依「應用」分組（例如前台、後台管理介面），應用指定 Design System 和字典；應用也不是使用者需求的上下層。[儲存與識別 RFC](rfc/cross-cutting/20-storage-identity.md)、[正式 UI 規格 RFC §2](rfc/domains/14-ui-spec.md)
2. **需求大綱。** 畫面看起來是 Story → Feature → Rule，但只有 **Rule 由 Feature 擁有**；Story 透過 `motivates` 連到 Feature。Scenario 是獨立資源，透過 `demonstrates` 連到 Feature 或 Rule，不是 Rule 的子節點。示範 Feature 不會自動替它的每條 Rule 算覆蓋。[Semantic Spec RFC §2、§6](rfc/domains/11-semantic-spec.md)
3. **規格組合。** Noun、Lifecycle、UI、API、測試案例各自有職責。有些邊是「這份規格示範／實現哪個義務」的語意關聯；有些邊只是內容需要的結構性引用，例如 `eventPath` 引用 Lifecycle 事件。兩種都可供影響分析，但不能把每種引用都當成驗證證據。[關聯 RFC §2–3](rfc/cross-cutting/21-relations.md)

## 核心規格放哪裡

| 構件 | 放什麼 | 可用的格式與檢查範圍 |
| --- | --- | --- |
| **Story** | 誰需要什麼、為什麼 | `actor`、`goal`、`value`，用 `motivates` 找到承接的 Feature。工具可檢查連結，不能判斷使用者需求有沒有被理解完整。 |
| **Feature** | 一項能說清楚的能力及其範圍 | 擁有 Rule；可用 `keyScenarios` 依序列出關鍵情境（Feature 頁的分頁，D460），用 `chapter` 歸到某一章。關鍵情境不是覆蓋聲明。 |
| **Rule** | 一個具體義務，包括必要時的適用條件 | 用 statement 說清楚；依需求附 Formula、Predicate、Property、決策表或 Lifecycle anchor。只把同一義務的結構化內容放在同一 Rule；共用定義用引用，不在別處重抄。 |
| **Noun** | 業務名詞及資料的意思；需要計算時再加型別、值域等 | 公式、決策或範例讀到的值才需要可用的型別。型別可檢查欄位形狀與值域，不能代替一條業務 Rule。 |
| **Lifecycle** | 一個對象可以在哪些狀態，公開事件如何讓它轉換 | 狀態、事件、轉換及模型 assertion。可檢查可達性、路徑或聲明的性質，結果取決於模型和分析範圍。Rule 的 anchor 把資料條件、呼叫者權限、資料內容／效果或不變條件連到對應的公開事件或狀態。 |
| **Scenario** | 一個具體情境，以及可觀察的預期結果 | `given`／`when`／`then`；可加 typed examples 或 `eventPath`。範例的 expected 從需求取得，不能用被驗證的公式倒填。Gherkin 是匯出格式，不是內部資料模型。 |

在一條 Rule 中，**Formula 算出值，Predicate 判斷真假，決策表依輸入決定結果，Property 表達應成立的性質**。例如先算「剩餘額度」，再判斷「額度足夠」，最後由決策表搭配其他條件回傳允許或拒絕。「提交後進入哪個狀態」則由 Lifecycle 描述。不要因為決策表能讀狀態，就把整段事件歷程塞進決策表。[Semantic Spec RFC §2、§6–8](rfc/domains/11-semantic-spec.md)

## UI、API 與測試怎麼接

這些是接在核心行為旁的規格或驗證資源，不是 Feature 底下另一串必填階層。依需要使用：

| 有這個需求 | 放哪裡、怎麼接 |
| --- | --- |
| 某個畫面如何呈現既有義務 | UI 的 View／Variant；用 `realizes` 連回 Rule 或 Feature。只屬於畫面的互動、版面或無障礙細節寫在 View；共通的設計政策查 Design System，不在每個畫面重寫。 |
| 一段可操作的畫面流程 | Flow 串起 View／Variant 與轉場，可以 `illustrates` 指向 Scenario。Flow 是互動版本，Scenario 保留業務情境與預期。 |
| HTTP 介面是什麼 | OpenAPI operation 描述傳輸契約。~~Rule 可用 `governedBy` 指向受約束的 operation；View 動作／Flow 轉場可用 `invokes` 指向所呼叫的 operation。~~ 2026-12-18 由 D463 修訂：這兩種關聯拿掉；Rule 錨在語意操作上，API operation、View 動作和 Flow 轉場用 `operation` 指向語意操作（[16](rfc/domains/16-api-contract.md) §1）。API operation 宣告實現某個語意操作、把每個結果對到 response，是規格上的對應；這不代表 API 的實作已經履行錨在這個操作上的 Rule。 |
| 要把上述規格組成產品測試依據 | 測試案例可包含 API、Flow 或文字步驟，並用 `verifies` 指向 Rule 或 Scenario。宣告測試意圖不等於產品測試已執行。 |

細節見 [UI Spec](rfc/domains/14-ui-spec.md)、[Design System](rfc/domains/13-design-system.md)、[API Contract](rfc/domains/16-api-contract.md) 和 [Test Cases](rfc/domains/19-test-cases.md)。

## 從一個例子組起來：文件送審

1. **Story → Feature**：提交者想送出草稿以供審查；Feature 承接「送審」，界定何時開始、成功與拒絕時各發生什麼。
2. **Feature → Rule**：拆成「缺少標題不得送審」與「送審失敗仍保留原草稿」等義務。前者可以用 typed Noun 與 Predicate（有多個條件及不同輸出時再用決策表）；後者可先用文字寫清楚應保留什麼。
3. **Rule ↔ Lifecycle**：用 Lifecycle 描述成功時從草稿進入待審；如有資料相依的條件事件，把對應 Rule 錨在實際公開事件。狀態沒有變，並不表示草稿的內容也沒有變。
4. **Scenario → Rule**：至少用「有標題，成功進入待審」與「缺標題，拒絕且應保留草稿」說明不同結果。若要驗證後者的保留義務，Then 必須明寫原內容不變；工具還要能從模型取得操作後的資料，否則這一項只記錄了預期。
5. **需要時接 UI、API、測試**：UI 規定錯誤訊息與焦點，Flow 示範互動；API 契約描述回應；產品測試實際送出缺標題的請求，並重新讀取草稿確認內容。這些規格引用同一條義務，各自不重定義它。

## 一個「通過」到底說明什麼

- **結構成立**：欄位、關聯或路徑有效；例如 Scenario 指向了 Rule，或事件路徑能重放。
- **範例相符**：模型能求得該欄位的結果，而且與從需求寫出的 expected 相同。要說清楚哪個結果被比對；只驗了拒絕條件，就不能聲稱保留草稿也驗過。
- **模型性質成立**：在聲明的模型、值域、假設與分析範圍內成立。抽樣、證明、未完成要分開。
- **產品或人工驗收**：要有對應的執行結果或驗收結果；不能拿結構或模型通過替代。

目前的規格覆蓋可納入結構證據，也會報 Rule 的最強證據層級；細節以 [Semantic Spec RFC §6](rfc/domains/11-semantic-spec.md) 為準。[Issue #251](https://github.com/DevilTea/specdesk/issues/251) 追蹤把範例是否命中、是否有斷言、是否真能檢查拆開，以及補足操作效果的表達。操作效果的表達由 [D463、D464](rfc/decisions.md) 決定，排在 [phase-1](plan/phase-1.md) 的「之後的工作」，還沒實作，不能當作目前已交付的格式。

## 怎麼維護這份導覽

- **先更新權威來源，再更新導覽。** 節點、格式、關聯或驗證語意有已定變更時，在同一份 PR 檢查本頁的表格和送審案例是否仍對得上。完整 schema、欄位限制和驗證旗標留在原 RFC、工具或 skill。
- **計畫要標成計畫。** 有 Issue、有 RFC 草案或通過某項模型檢查，都不等於已實作或已驗證產品。
