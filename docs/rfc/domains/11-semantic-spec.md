# 11 語意規格

[← 索引](../README.md)

## 1. 定位〔共識：2026-11-18〕

- 新工具直接內建語意規格，**重用 spec-tool 的模型**，不再依賴 spec-tool 套件。
- 新工具完成後，spec-tool 標註為已併入並 archive。
- ~~語意檔案保留 spec-tool 的 Markdown + frontmatter 和 Gherkin 格式~~：2026-11-19 改成和其他資源一樣用 pretty-printed JSON 儲存；Gherkin 透過 API 匯出，給需要 `.feature` 檔的測試工具使用；原本 Markdown 內文的備註改成 `notes` 欄位（D59）。

## 2. 重用的模型〔共識：D165；沿用 spec-tool #65 Thread 4〕

細節和證據見 [research/spec-tool.md](../research/spec-tool.md)。

| 節點 | 欄位 | 存放（spec-tool 現況；新格式一律是 JSON，見 D59、[20](../cross-cutting/20-storage-identity.md) §2） |
| --- | --- | --- |
| Story | title、actor、goal、value | 自己的檔案 |
| Feature | title、summary | 自己的檔案；Rule 內嵌在裡面 |
| Rule | statement；「不需要 UI」標示（D84，UI 模組的需求覆蓋用） | 內嵌在 Feature |
| Scenario | title、Gherkin 步驟；引用的範例資料（D91） | `.feature` 檔，一個檔案可以放多個 |
| Contract | title、summary | 自己的檔案；Clause 內嵌在裡面 |
| Clause | statement | 內嵌在 Contract |

- Rule 和 Clause 可以選擇用決策表當內文，D232 的 condition Rule 也接受決策表〔共識：D235〕；細節待第 1 階段規劃時補進本章。
- **第 1 階段新增的欄位**〔草案〕：表格的欄位之外，Rule 和 Clause 選填 `anchors`（錨定到 Lifecycle 的事件或狀態，見 §7.3）和 `decisionTable`（決策表內文，見 §8）；Scenario 選填 `eventPath`（Lifecycle 的事件序列，見 §7.5）。三者都是結構性引用或資源內容，不是新的關係（[21](../cross-cutting/21-relations.md) §2）。

- **關係**：
  - `motivates`：Story→Feature。
  - `demonstrates`：Scenario→Rule、Clause、Feature、Contract。這是規格關係，不代表測試覆蓋。
  - `constrains`：Contract／Clause→Feature／Rule。
- **規則**：Rule 和 Clause 有明確的 owner；Feature 不一定要有 Story 或 Scenario；獨立的 Contract 只用在跨 Feature、又需要獨立治理的情況。
- **Contract 的使用時機**〔共識：D141〕：HTTP 介面一律寫在 OpenAPI（見 [16](16-api-contract.md)）；Contract 只用在 OpenAPI 表達不了的外部契約，例如 CLI、檔案格式、SDK 介面、事件。Clause 寫 schema 表達不了的行為約束，HTTP 相關的用 `governedBy` 指向 operation。
- **Gherkin 限制**：步驟順序是 `Given* → When+ → Then+`，每一步一行；不支援 Background、Outline、表格。
  - 〔共識：D66〕D59 之後 Gherkin 只是匯出格式。內部用 JSON 儲存步驟，關鍵字是一個不帶語言的欄位（例如 `"keyword": "given"`）；匯出時可以選擇關鍵字的語言，預設英文；步驟文字不限語言。
  - **第 1 階段的最小匯出**〔草案〕：
    - 透過 API 匯出，範圍是一個 Feature 或一個 Contract；一個範圍一個 `.feature` 檔，`Feature:` 標頭用 Feature 或 Contract 的 title。
    - 內容是 `demonstrates` 範圍內節點的手寫 Scenario。每個 Scenario 帶 `@spec:<id>` 和每個 `demonstrates` 目標的 `@spec:demonstrates:<id>` tag，沿用 spec-tool 只有這兩種 tag 的限制。
    - 關鍵字語言是參數，預設英文；只接受 Gherkin 官方支援的語言代碼。
    - 步驟順序不合法的 Scenario 不匯出，回應裡列出診斷，不讓整個匯出失敗。
    - 匯出結果要能被標準的 Gherkin parser 解析。
    - 模型衍生的 Scenario（§7.5）由參數另外要求，不和手寫的混在一起；這部分等 merifold 0.2.0（D234）。
    - 不做 Background、Outline、表格和反向匯入。
- **刻意排除的範圍**：實作、測試狀態、任務、生命週期、證據。
  - 這裡的「生命週期」指語意節點本身的狀態（§4）；產品裡主體的狀態和事件用 §7 的 Lifecycle 資源〔共識：D243〕。

## 3. 不沿用的部分〔共識：D153〕

改用新工具的儲存引擎之後，以下 spec-tool 的機制不再適用：
- 封閉世界的 `.spec/` 目錄；
- 整個 workspace 共用一個 revision；
- repo 根目錄的鎖檔；
- 不保證 crash-atomic 的跨檔寫入；
- 「節點不能帶外部關聯」：在新工具裡，Rule 可以直接帶 `governedBy` 這類關聯，見 [21 關聯](../cross-cutting/21-relations.md)。

## 4. 生命週期〔共識：D153〕

- 語意節點**沒有狀態欄位**（沿用 spec-tool 排除 lifecycle 的原則）。這裡的「生命週期」指節點本身的狀態；描述產品裡某個主體的狀態和事件，用選用的 Lifecycle 資源（D231、D232），細節待第 1 階段規劃時補進本章。
- 「已核准」就是已經 merge 進目標分支（D22）。
- 草稿階段的內容在主題裡（見 [10 想法與主題](10-ideas.md)）。Agent 直接在變更集裡建立語意節點，用 `derivedFrom` 指向主題（D63）。

## 5. 粒度原則〔共識：交接文件 §4.3〕

- 不同的實作都能滿足同一份產品規格，而且差異不違反任何已核准的要求時，語意規格就不替實作決定細節。
- 不把每個 Widget 狀態都轉成 Rule，也不替每個 UI Variant 都建立 Scenario。
- **歸屬原則**〔共識：D103〕：不論畫面怎麼呈現都必須成立的行為，以及跨多個 View 的產品 UI 要求，才寫成 Rule；只屬於某個 View 的呈現寫在 View 的 `behaviors`。每件事只寫一次，見 [14 正式 UI 規格](14-ui-spec.md) §2.1。

## 6. 視覺化〔共識：D142〕

語意規格是核心，畫面提前決定，不等 D116。三種畫面都從語意圖和衍生索引計算，不另外存資料：

| 畫面 | 內容 | 用途 |
| --- | --- | --- |
| 大綱樹 | Story → Feature → Rule；Contract → Clause；Scenario 列在它 `demonstrates` 的節點底下 | 瀏覽和撰寫時掌握整體結構 |
| 追溯矩陣 | 每條 Rule（和 Clause）一列，欄位是 `demonstrates` 它的 Scenario、`realizes` 它的 View 或 Flow、`governedBy` 的 API operation、`verifies` 它的測試案例；空格就是缺口，和 D84 的需求覆蓋、測試依據覆蓋用同一份計算 | 審查和 G2 前找缺口；可以用 Feature、Partition 篩選 |
| 局部關聯圖 | 以一個節點為中心，畫出一到兩層的關聯和結構性引用 | 看某條 Rule 或某個 View 牽動哪些資源；和 Impact（[21](../cross-cutting/21-relations.md) §5）共用衍生索引 |

- 不做全域關聯圖：節點一多就無法閱讀。
- 沒啟用的模組，追溯矩陣不顯示對應的欄位（D46）。
- **「有宣告」和「經過檢查」**〔草案〕：追溯矩陣和覆蓋計算把每一格分成兩種標示，不混成一個「有覆蓋」：
  - **有宣告**：有關聯指向這條 Rule 或 Clause，例如 Scenario `demonstrates` 它。只代表有人宣告，不代表通過驗證（[21](../cross-cutting/21-relations.md) §1 第 4 點）。
  - **經過檢查**：有機械檢查支撐。第 1 階段的來源只有三種：
    - 帶 `eventPath` 的 Scenario 在 Lifecycle 上重放成功；
    - 錨定的轉換出現在模型衍生的測試路徑上，而且錨定處沒有 assertion FAIL；
    - 決策表通過檢查器，沒有缺口和矛盾（§8）。
  - 一格可以同時有兩種標示。只有「有宣告」的格子，在畫面上和完全空白的格子分開顯示。
  - D84、D90 的測試依據覆蓋照原本的定義只看「有宣告」；Workspace 設定「測試依據覆蓋是否阻擋 G2」的預設值是不阻擋〔共識：D242〕。
  - **衍生路徑算進測試依據覆蓋**〔共識：D242〕：錨定在轉換上的 permission、invariant Rule，可以由模型衍生的路徑示範，顯示成「衍生」，和手寫 Scenario 分開；condition、data Rule 仍然要有 Scenario 或測試案例。

## 7. Lifecycle〔草案〕

### 7.1 定位

- 有生命週期的主體（例如變更集、專案、Review 留言串）可以建一個選用的一等資源 Lifecycle，用 merifold 的有限狀態行為模型描述主體的狀態和事件；它不是整個語意模型必經的骨幹，沒有生命週期的內容維持 Rule、Clause 和 Contract〔共識：D231〕。
- 有 Lifecycle 的範圍裡，模型管順序，Rule 管條件：哪些事件在哪個狀態能發生、會到哪裡，以 Lifecycle 為準；條件和資料以錨定在那個轉換上的 Rule 為準〔共識：D232〕。
- **什麼時候用**〔草案〕：主體有會停留的狀態，而且同一個事件在不同狀態下能不能發生、結果不同。試作裡模型找得到的是順序和可達性的缺口；資料條件、安全、兩份儲存不一致、崩潰復原這幾類模型幫不上，仍然只寫 Rule。
- **細化的方式**〔草案〕：大多是加正交的面向（member）、把一個轉換展開成子流程，或拆開一個狀態。抽象版不另外手寫，而是投影到某個 member、再把細狀態併進粗狀態的折疊檢視（§7.5）。
- **分類**〔共識：D243〕：Lifecycle 屬於語意規格分類（`semantic`），不新增分類 ID（D130 的分類 ID 是持久識別名稱）。

### 7.2 內容

| 欄位 | 內容 |
| --- | --- |
| `subject` | 主體的 title、summary |
| `model` | merifold 的 Config（單一 FSM 或合成），照 merifold 的格式原樣存放 |
| `events` | 每個公開事件的 title（Gherkin 用語）、發動者（`user`、`service`、`environment`）、是否條件事件 |
| `states` | 每個 member 狀態的敘述、是否過渡步驟（會停留的狀態和中途步驟分開） |
| `fold` | 抽象檢視的設定：投影到哪個 member、哪些細狀態併進哪個粗狀態 |
| `notes` | 和其他語意節點一樣不屬於規格（D69） |

- 每個 Lifecycle 一個檔案，有內部 ID（D57），可以軟刪除（D58）；放在 `semantic/lifecycles/<id>.json`（[20](../cross-cutting/20-storage-identity.md) §2）。
- 狀態、事件和 member 的名稱是英文識別名稱，屬於保留名稱，只能透過原子改名修改（§7.6、[20](../cross-cutting/20-storage-identity.md) §3）；中文放在 title 和敘述欄位。
- **撰寫格式**〔共識：D243〕：第 1 階段直接寫 merifold 的合成加上上表的外殼。有 guard 寫法、再編譯成 merifold Config 的撰寫格式，等重寫完 specdesk 自己的規格再考慮。試作量到新增一條路徑要手改約 15 處（等價的文字版約 4 行），guard 寫法能減少其中一部分，代價是多一層編譯器和兩份格式。

### 7.3 錨點

- Rule 和 Clause 可以錨定到 Lifecycle 的狀態或轉換〔共識：D231〕。
- **寫法**〔草案〕：Rule 和 Clause 上的 `anchors[]`，每一筆是 `{ lifecycleId, event }` 或 `{ lifecycleId, state: "<member>=<state>" }`，加上種類：

  | 種類 | 意思 |
  | --- | --- |
  | `condition` | 決定某個條件事件會不會發生 |
  | `data` | 事件帶的資料，或資料上的後果 |
  | `permission` | 誰能發動這個事件 |
  | `invariant` | 在這個狀態下一定成立 |

- 錨點存在 Rule、Clause 上（D95 的原則 1），是結構性引用，不是第十種關係〔推得：D95〕；目標檢查、衍生索引、Impact 照 [21](../cross-cutting/21-relations.md) 處理。
- 一條 Rule 可以錨定多個事件，例如同一個條件的「發生」和「不發生」兩個條件事件〔草案〕。
- 每個條件事件都要連到一條 condition Rule〔共識：D232〕；沒有的話產生診斷（§7.4）。
- Rule 的文字和模型對順序的說法不一致時，以模型為準，要修的是 Rule 或模型其中之一〔推得：D232〕。

### 7.4 檢查

| 檢查 | 誰做 | 結果 |
| --- | --- | --- |
| merifold `define()` 的 error | merifold | 擋寫入，和 schema 錯誤一樣 |
| `define()` 的 warning（例如 dead end） | merifold | 診斷 |
| assertion FAIL（`verifyAssertions`） | merifold | 診斷 |
| 錨點的目標不存在、已軟刪除 | specdesk | 照 D110（[21](../cross-cutting/21-relations.md) §4） |
| 條件事件沒有 condition Rule；事件沒有 title 或發動者；狀態沒有敘述 | specdesk 整合層 | 診斷 |
| 空的狀態機（沒有會改變狀態的轉換）：應該改寫成 Contract、Clause | specdesk 整合層 | 診斷 |
| 過渡步驟只有一種結果（等於宣稱這一步不會失敗，要人確認） | specdesk 整合層 | 診斷 |
| 只用使用者能無條件發動的事件，走不到 final 的可達狀態 | specdesk 整合層 | 診斷 |
| 折疊和細化：折疊檢視出現非決定性，或和宣告的抽象模型不一致 | specdesk 整合層 | 診斷 |

- 能力的歸屬照 D234：上表 merifold 那幾列和原子改名、新增 member 時的比較對齊、依事件效果選的測試覆蓋在 merifold；其餘在 specdesk 的整合層，用 merifold 的公開 API 實作〔推得：D234〕。
- 上表的「診斷」在寫入和 merge 時都只是診斷，在交接範圍內列進 `readiness.advisory`；`define()` 的 error 擋寫入；目標不存在照 D110〔共識：D241〕。

### 7.5 衍生物

- **檢視**〔草案〕：每個 member 一張狀態圖；依 `fold` 算出的抽象圖；可用事件表（狀態 × 事件，每格是能不能發生、會到哪裡）。這些都從模型計算，不另外存。
- 「狀態 × 操作」這類表屬於 Lifecycle 的權威範圍，只當 Lifecycle 的呈現或撰寫方式〔共識：D235〕。不要求每格都有答案，沒有答案的格子是診斷〔共識：D241〕。
- **Gherkin 和測試路徑**：從模型的路徑衍生〔共識：D231〕。
  - 衍生的 Scenario 不儲存，匯出和檢視時計算〔草案〕。
  - 覆蓋方式由 specdesk 選定，預設是「每個公開事件 × 它在 member 層造成的每個轉換」一個案例，用 merifold 0.2.0 的 `{ kind: 'effects' }`（D234）。試作的變更集模型用 merifold 預設的全部可達邊是 160 個案例，用這個覆蓋是 52 個〔草案〕。
- **手寫 Scenario**〔草案〕：保留。帶資料的例子照樣手寫，可以帶 `eventPath`（Lifecycle ID 和事件序列）；工具在模型上重放，走不通時產生診斷。
- **次數和時間**〔共識：D243〕：模型數不了次數，也沒有時間。次數、重試和時間一律用具名事件代表結果（例如「已到重試上限」「已逾時」），這條指引寫進 skill。
- **數量不固定的主體**（例如 N 個變更集）由 specdesk 的整合層處理（D234）；做法還沒定〔草案〕。

### 7.6 改名〔草案〕

- 狀態、事件、member 名稱被錨點、決策表的條件、`eventPath`、衍生的 Gherkin 和產品測試使用，所以是契約（[20](../cross-cutting/20-storage-identity.md) §3）。
- 改名透過通用的原子改名（D57）：merifold 0.2.0 的 `renameConfig` 改模型，同一個交易裡更新外殼的 key、所有錨點、決策表的條件和 `eventPath`（D234）。

## 8. 決策表〔草案〕

- Rule 和 Clause 可以選擇用決策表當內文：條件有有限的 domain，可以引用 Lifecycle 的成員狀態；輸出有 domain；hit policy 只有 unique、first、deny-overrides〔共識：D235〕。
- **格式**〔草案〕：

  | 部分 | 內容 |
  | --- | --- |
  | `conditions[]` | `name`、`domain`；引用 Lifecycle 時加上 `{ lifecycleId, member }`，domain 必須是那個 member 的狀態 |
  | `outputs[]` | `name`、`domain` |
  | `hitPolicy` | `unique`、`first`、`deny-overrides`；deny-overrides 另外指定哪個輸出的哪些值算 deny |
  | `infeasible[]` | 宣告不可能的組合和理由 |
  | `rules[]` | `id`、`when`（單一值、值的陣列，或省略代表任何值）、`then` |

- Rule 的 statement 照樣必填，寫一句話的摘要；決策表是內文〔草案〕。
- **檢查**：完整性（宣告為不可能的組合除外）、矛盾和重疊、到不了的規則；引用的 Lifecycle 狀態不存在時報錯〔共識：D235〕。
  - 引用的 Lifecycle 或狀態不存在，照結構性引用的目標檢查處理（D110）〔草案〕。
  - 缺口、矛盾、到不了的規則產生診斷；在這個 hit policy 下永遠不會生效的規則也列出來〔草案〕。這些診斷不擋寫入和 merge，在交接範圍內列進 `readiness.advisory`〔共識：D241〕。
- **和 Lifecycle 的連結**：D232 的 condition Rule 也接受決策表，用指定的輸出值當條件事件的 guard，並檢查「發生」和「不發生」都有規則產生〔共識：D235〕。
  - 寫法〔草案〕：condition Rule 的錨點指向條件事件，決策表另外寫 `guards[]`：`{ event, output, values }`。檢查器確認每個條件事件至少有一個組合產生它，也至少有一個組合不產生它。
- **Gherkin**〔草案〕：決策表的列不自動轉成 Scenario（D66 不支援表格）；交接和 MCP 直接提供表格本身。

## 9. 問題紀錄

1. ~~Gherkin 要不要支援中文關鍵字~~：內部不帶語言，匯出時選擇（D66）。
2. ~~`notes` 要不要結構化~~：維持不屬於規格。來源用 `derivedFrom` 加上 Git 歷史；實作缺口不由 specdesk 追蹤（D69，D90 修訂）。
3. ~~撰寫工具的粒度~~：一個原子的批次寫入工具，加上幾個聚焦的讀取工具（D67，見 [24 MCP](../cross-cutting/24-mcp-skills.md)）。
4. ~~Lifecycle 和決策表的診斷擋不擋 merge、擋不擋 G2~~：寫入和 merge 時都只是診斷，在交接範圍內列進 `readiness.advisory`；`define()` 的 error 擋寫入；目標不存在照 D110（D241）。
5. ~~G2 的測試依據覆蓋要不要承認模型衍生的路徑~~：承認，只限錨定在轉換上的 permission、invariant Rule，顯示成「衍生」；condition、data Rule 仍然要有 Scenario 或測試案例；預設不阻擋（D242）。
6. ~~Lifecycle 的撰寫格式~~：第 1 階段直接寫 merifold 的合成加外殼，guard 寫法等重寫完 specdesk 自己的規格再考慮（D243）。
7. ~~次數、重試、時間怎麼表達~~：一律用具名事件，寫進 skill（D243）。數量不固定的主體仍是 §7.5 的草案。
8. ~~「狀態 × 操作」表是否要求每格都有答案~~：不要求，沒有答案的格子是診斷（D241）。
9. ~~§2「刻意排除的範圍」裡的「生命週期」~~：指語意節點本身的狀態，§2 已寫明（D243）。
