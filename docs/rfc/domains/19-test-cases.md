# 19 測試案例（選配模組）與範例資料

[← 索引](../README.md)

## 1. 定位〔共識：D90〕

- specdesk 只負責規格，所以在測試這件事上只提供**測試依據**：要測什麼、用什麼資料測。前端、後端、PM、QA 等角色透過 MCP 取得各自需要的依據，再自己撰寫測試。
- **不管怎麼跑、結果如何**：執行結果匯入、測試回合、手動執行紀錄、不穩定的測試、測試報告格式，都屬於 CI 和測試工具，specdesk 不做。
- 測試案例是選配模組，在 Workspace 設定啟用（D46、D47）。範例資料屬於核心（§4）。

## 2. 測試依據的來源〔共識：D90〕

大部分素材已經是規格的一部分，測試案例模組只負責把它們組合起來：

| 層次 | 資源 | 模組 | 誰會用 |
| --- | --- | --- | --- |
| 規則邏輯 | Rule 和 Scenario（可以匯出成 Gherkin，D59、D66） | 核心 | 前後端寫單元測試、整合測試 |
| 操作流程 | UX Flow：步驟和轉場 | UI | e2e 測試 |
| API 呼叫 | OpenAPI 的 operation | API | 後端、API 測試 |
| 組合 | 測試案例（§3） | 測試案例 | QA、e2e 測試 |
| 資料 | 範例資料（§4） | 核心 | 所有角色 |

## 3. 測試案例〔共識：D92〕

- **內容**：
  - 一串有順序的步驟，每個步驟指向下面其中一種：Flow 的某個步驟或轉場、某個 API operation、一段文字（給手動測試或補充說明）；
  - `verifies`：指向它驗證的 Rule~~、Clause~~ 或 Scenario（見 [21 關聯](../cross-cutting/21-relations.md)）；
  - 前置條件；
  - 要用的範例資料。
- **只引用，不複製**：測試案例引用 Scenario 和 Flow，不複製它們的內容。單純驗證規則邏輯的測試直接用 Scenario 就夠了，不必另外建立測試案例；測試案例只用在需要把多個東西串起來的時候，例如一條 e2e 流程。Scenario、Flow、測試案例的分工見 [02](../02-domain-map.md) §1.1（D140）。
- **不依賴其他選配模組**：沒有 UI 模組時，測試案例就只有 API 步驟或文字步驟；兩者都沒有時，只有文字步驟和 `verifies`。
- **撰寫**：測試案例是規格內容，依 D9 由 Agent 透過 MCP 撰寫，落在變更集裡，經過核准並 merge。
- **和產品測試的對應**：產品的測試可以在名稱裡帶上測試案例的 ID，方便追溯。這只是建議的慣例，specdesk 不檢查。
- **測試依據覆蓋**（D84 的修訂）：範圍內每條 Rule 都有 Scenario `demonstrates` 它，或有測試案例 `verifies` 它（直接驗證，或驗證一個 `demonstrates` 它的 Scenario）。是否列為 G2 的阻擋條件，由 Workspace 設定決定。
  - ~~〔D242〕另外承認模型衍生的路徑：錨定在 Lifecycle 轉換上的 permission、invariant Rule 由衍生路徑示範，顯示成「衍生」（D248）~~：2026-12-03 依 D264 改成下一條。
  - 〔共識：D264〕覆蓋的單位是 Rule~~ 和 Clause~~，條件是至少有一個被接受的驗證依據，並回報依據的種類：Scenario 示範、測試案例驗證（上一條），以及通過檢查器的決策表、Lifecycle 檢查通過的 invariant 錨點、人在 review 接受的其他依據（例如指標和門檻、人工檢查）。permission Rule 的事件可達只顯示「事件可達」，不算覆蓋。Workspace 設定的預設是不阻擋（見 [11](11-semantic-spec.md) §6）。

## 4. 範例資料（核心共用資源）〔共識：D91〕

- **內容**：具名的 JSON 資料集，有內部 ID（D57），可以軟刪除（D58）。
- ~~**schema**：啟用 API 模組時，可以指定資料集符合 OpenAPI 裡的某個 schema，寫入時驗證；沒有指定就不驗證。~~ 2026-12-07 由 D317 改成下一條。
- **schema**〔共識：D317〕：資料集的 schema 引用名詞（[11](11-semantic-spec.md) §2「名詞、公式和 Predicate」），或由名詞產生的 schema，~~寫入時驗證~~；不再只指向手寫的 OpenAPI schema。名詞是資料形狀的唯一來源，範例資料各自的額外設定放在引用名詞的那一層（D313）。沒有指定就不驗證。
- **以名詞當型別**〔共識：D333〕：2026-12-07 修訂上一條的「寫入時驗證」：範例資料以名詞當型別，W-03 就做；名詞在另一個資源，所以值不符合名詞是 validate 的錯誤（擋 merge），不在寫入時檢查。例子表的列可以引用範例資料當值（[11](11-semantic-spec.md) §2）。~~欄位的寫法由 W-03 的設計定案〔待討論〕。~~
  - 寫法（2026-12-09）〔推得：D110、D147、D324、D330、D333、D358〕：範例資料加選填的 `noun`，存名詞 ID，MCP 寫名稱。`value` 照由名詞產生的 JSON Schema 寫，欄位和 enum 值用 `key`、`value`（D358）。值不符合名詞、名詞不存在是 validate 的 error，擋 merge；名詞已刪除只警告。名詞改了型別，以它當型別的範例資料受影響，開 `fixture` 分類的影響確認串。例子列的 `{ "fixture": <範例資料 ID> }` 指向的範例資料，`noun` 要是那個欄的名詞，否則是 validate 的 error。
- **建模擴充的新型別**〔共識：D467〕：由名詞產生的 JSON Schema 加上 `text`、`duration`、`instant`、`set`、list 的識別欄位和 `ref` 欄位的對應（補充 D333 第 (2) 點、D358）。`ref` 一定要指到存在的那一筆：範例資料和例子列違反時是 B 級的資料不一致（[21](../cross-cutting/21-relations.md) §4），validate 報 error、擋 merge；D333 的「值符合名詞」包括這一條〔推得：D333、D467、D472〕。
  - **檢查的範圍**〔共識：D487〕：例子列裡的 ref 對同一列裡目標 list 名詞的值檢查（直接寫的值或 `{ fixture }`），這一列沒有給目標的值時不檢查；範例資料單獨存在時只檢查識別值重複和指向自己這個 list 的 ref，指向別的 list 的 ref 等被例子列引用時才在那一列檢查。不加持久欄位。
  - 現況〔實作：#291〕：JSON Schema 的 list 帶 `x-bedrock-identity`（識別欄位的 `key`），ref 欄位是對方識別欄位的值的 schema 加上 `x-bedrock-ref`（對方 list 名詞的 `key`）；宣告順序有意義的 list 帶 `x-bedrock-ordered: true`（補格式組 2b）；`description` 寫明標準驗證器不檢查識別值不重複和 ref 指得到，這兩項由 specdesk 的檢查補上。範例資料違反時是 `fixture.value_mismatch`，例子列是 `example.value_invalid`，訊息分別寫「The identity … is also the identity of item …」和「The ref … is …, but no item of … has that identity」。
- **誰會引用它**：

  | 引用方 | 用途 |
  | --- | --- |
  | Scenario | Given 用到的資料 |
  | API operation | request 和 response 的範例。匯出 OpenAPI 時把引用展開成 `examples`，同一份資料不用寫兩次（見 [16 API 契約](16-api-contract.md)） |
  | View 的 Variant | 渲染時用的資料，例如列表和表格的內容；預覽和正式證據都用它（見 [14 正式 UI 規格](14-ui-spec.md)） |
  | 測試案例 | 初始資料和輸入資料 |

- ~~**不屬於任何 Partition**：同一份資料可能同時被前台的 View 和後端的 API 使用，和主題一樣（D64）。~~ 2026-12-19 由 D475 修訂：核心沒有 Partition。範例資料是核心資源，不屬於任何應用；同一份資料可能同時被前台的 View 和後端的 API 使用〔推得：D91、D475〕。
- **不做 mock server**：產品可以拿匯出的 OpenAPI 加上範例資料，交給現成的工具產生 mock。這和不內嵌 x18n 是同一個原則：specdesk 提供資料，不提供執行環境。

## 5. 透過 MCP 取得〔共識：D93〕

- 沿用交接的 Implementation Context（見 [18 交接](18-handoff.md)），不另外做新機制：`tests[]` 是範圍內的測試案例，另外新增 `fixtures[]`；Scenario 和 Flow 本來就已經在裡面。
- ~~新增 MCP 工具 `get_test_basis(scope)`，只回傳和測試有關的部分。範圍可以是 Feature、Flow、Partition 或 API operation，讓不同角色各取所需。~~ 2026-12-18 由 D461 修訂：不另外做 `get_test_basis`。測試依據是取用規格材料的工具 `get_spec_materials` 的一種材料 `tests`，用 `materials` 只取和測試有關的部分；範圍的種類（Flow、~~Partition~~ 應用、API operation、服務；2026-12-19 由 D475 修訂）隨各自的模組加上，讓不同角色各取所需（[18](18-handoff.md) §2「材料種類」）〔共識：D461〕。
- 需要 `.feature` 檔的團隊，透過 API 匯出 Gherkin（D59）。

## 6. 不做的部分〔共識：D90〕

原本草案裡的這些項目，因為屬於測試執行而不是規格，全部拿掉：

- 從 CI 匯入 JUnit XML 等測試報告；
- 測試回合和手動測試的執行紀錄（原本的 F2、F3）；
- 報告格式和不穩定的測試（原本的 F4）；
- 以最新執行結果計算的覆蓋率。

## 7. 問題紀錄

1. ~~範例資料之間要不要能互相引用~~：第一版每份資料集各自獨立，互相引用列入 [backlog](../backlog.md)（D114）。
2. ~~多語系的範例資料~~：範例資料裡的文字是產品資料，不是 UI 文案，不走 i18n 字典。第一版的範例資料不分語系，多語系列入 backlog（D114）。
