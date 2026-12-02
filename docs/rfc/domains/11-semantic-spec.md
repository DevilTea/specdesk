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

- **關係**：
  - `motivates`：Story→Feature。
  - `demonstrates`：Scenario→Rule、Clause、Feature、Contract。這是規格關係，不代表測試覆蓋。
  - `constrains`：Contract／Clause→Feature／Rule。
- **規則**：Rule 和 Clause 有明確的 owner；Feature 不一定要有 Story 或 Scenario；獨立的 Contract 只用在跨 Feature、又需要獨立治理的情況。
- **Contract 的使用時機**〔共識：D141〕：HTTP 介面一律寫在 OpenAPI（見 [16](16-api-contract.md)）；Contract 只用在 OpenAPI 表達不了的外部契約，例如 CLI、檔案格式、SDK 介面、事件。Clause 寫 schema 表達不了的行為約束，HTTP 相關的用 `governedBy` 指向 operation。
- **Gherkin 限制**：步驟順序是 `Given* → When+ → Then+`，每一步一行；不支援 Background、Outline、表格。
  - 〔共識：D66〕D59 之後 Gherkin 只是匯出格式。內部用 JSON 儲存步驟，關鍵字是一個不帶語言的欄位（例如 `"keyword": "given"`）；匯出時可以選擇關鍵字的語言，預設英文；步驟文字不限語言。
- **刻意排除的範圍**：實作、測試狀態、任務、生命週期、證據。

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

## 7. 問題紀錄

1. ~~Gherkin 要不要支援中文關鍵字~~：內部不帶語言，匯出時選擇（D66）。
2. ~~`notes` 要不要結構化~~：維持不屬於規格。來源用 `derivedFrom` 加上 Git 歷史；實作缺口不由 specdesk 追蹤（D69，D90 修訂）。
3. ~~撰寫工具的粒度~~：一個原子的批次寫入工具，加上幾個聚焦的讀取工具（D67，見 [24 MCP](../cross-cutting/24-mcp-skills.md)）。
