# 21 跨區塊關聯

[← 索引](../README.md)

## 1. 原則〔共識：D95〕

1. **每個關聯都存在來源資源上**，跟著來源資源一起寫入、一起刪除；關聯一律用目標的內部 ID（D57）。
2. **關係種類固定而且很少**，每一種都有明確語意。
3. **反向關聯只靠可重建的衍生索引計算**，不寫進任何權威檔案。
4. **有關聯不代表通過驗證**：關聯只是宣告，和審查、測試是兩回事。
5. **不假設一對一**：不是每個 Feature 都有 UI，也不是每個 UI 動作都有 API。

不建立中央關聯檔，原因有三：多人修改時容易 Git 衝突；刪除資源後會留下殘骸；同一個事實會存在兩個地方。

## 2. 關聯和結構性引用〔共識：D95〕

| | 關聯（§3 的關係詞彙） | 結構性引用 |
| --- | --- | --- |
| 性質 | 跨區塊的語意宣告，例如「這個 View 實現了這條 Rule」 | 資源內容的一部分，少了它資源就不完整 |
| 例子 | `realizes`、`verifies`、`governedBy` | Flow 步驟 → View、Variant；轉場的 `(widgetId, event)`；View 的導覽：widget 事件 → View、Variant（D105）；`behaviors` 的 `elaborates` 和 widget（D104）；測試案例的步驟 → Flow、API operation；View → Partition；Partition → Design System、字典；Scenario、Variant、API operation 的範例、測試案例 → 範例資料（D91） |
| 共通點 | 都用內部 ID；都檢查目標是否存在、是否已軟刪除；都進衍生索引，做影響分析 | 同左 |
| 差別 | 用來算需求覆蓋和測試依據覆蓋（D84、D90），並作為交接的展開規則 | 不參與覆蓋率計算 |

Review 的錨點（[27](27-review.md) §3）兩者都不算，由審查機制自己處理。

## 3. 關係詞彙〔共識：D95〕

| 關係 | 來源 → 目標 | 存放位置 | 語意 |
| --- | --- | --- | --- |
| `motivates` | Story → Feature | Story | 沿用 spec-tool |
| `demonstrates` | Scenario → Rule、Clause、Feature、Contract | Scenario | 沿用 spec-tool |
| `constrains` | Contract／Clause → Feature／Rule | Contract／Clause | 沿用 spec-tool |
| `realizes` | View／Variant／Flow → Rule、Clause、Feature | View、Flow | 這個 UI 實現了該行為義務；View 上的 `realizes` 可以限定在某些 Variant 或 widget（D104） |
| `illustrates` | Flow → Scenario | Flow | 這條 Flow 是該 Scenario 的互動版本 |
| `invokes` | Flow 轉場、View 動作 → API operation | View、Flow | 這個操作會呼叫該 API（選用）；目標用通用的「文件內部 ID 加 operation」引用（D80） |
| `governedBy` | Rule、Clause → API operation | Rule、Clause | 這條規範約束該 API 的行為 |
| `derivedFrom` | 資源 → 主題、草圖、View | 來源資源 | 來源和理由（D63）；大改正式 View 時，新草圖指向原本的 View（D94） |
| `verifies` | 測試案例 → Rule、Clause、Scenario | 測試案例 | 這個測試案例驗證該行為義務（D92，見 [19](../domains/19-test-cases.md)） |
| （衍生） | View → Widget 類型、i18n key、Asset | 不存，從 IR 計算 | 由 IR 決定 |

這九種之外不再新增，除非有新的跨區塊語意無法用既有的關係表達。引用範例資料是結構性引用，不是關聯（§2）。

## 4. 驗證〔共識：D95、D110、D165〕

- **確定性的結構檢查**：目標存在、種類符合關係的允許範圍、沒有重複。
  - 兩種情況都產生診斷，不擋寫入〔共識：D110〕：

    | 情況 | merge | G2 |
    | --- | --- | --- |
    | 目標根本不存在（解析不到任何資源，代表有人繞過工具改檔案或有 bug） | 擋 | 擋 |
    | 目標已被軟刪除（例如變更集 A 刪除 X，變更集 B 同時新增指向 X 的引用，D58） | 只警告 | 在交接範圍內就擋 |

  - 結構性引用（§2）套用同樣的規則。
- **語意一致性**：由 Agent 審查，結果標為 review finding，不算驗證結果。

## 5. Semantic Diff 和 Change Impact〔共識：見各條〕

- 擴充 P1 的「Changes since Git base」〔已接受：#491 P1〕：語意檔案、View、Flow、OpenAPI、Design System 都用語意層級呈現差異。
- **Impact**〔共識：D95、D165〕：從變更的資源出發，沿衍生索引列出受影響的關聯和結構性引用的另一端。
- **誰算受影響**〔共識：D147〕：
  - 原則是「引用被改資源的一方受影響」。例如改了 Rule，用 `realizes`、`demonstrates`、`verifies` 指向它的 View、Flow、Scenario、測試案例受影響；改了 API operation，`invokes` 它的 View、Flow 受影響；改了 widget、範例資料或 Asset，用到它的資源受影響（Asset 見 D154）。
  - `governedBy` 兩個方向都算：Rule 改了，後端也要知道。
  - 不算：`derivedFrom`（只記來源）；主題和草圖（不是權威內容）。
  - 只改 `notes` 不讓引用方受影響；其他任何修改都算，改動者不能宣告「不影響下游」。
- **事先知道**〔共識：D147〕：變更集撰寫期間，Workbench 的變更集頁和 MCP 都能隨時查詢目前的 Impact。skill 教 Agent 改上游前先查 Impact，再決定一起修改下游，或開影響確認串（見 [27](27-review.md) §3.1）。
- **納入 Design System 的變更**〔共識：D95〕：例如新版本刪掉一個 widget，列出用到它的 View（從 IR 計算，見 [13](../domains/13-design-system.md) §6）。切換 Design System 版本時，指定它的 Partition 底下所有正式 View 都算受影響，因為從 manifest 看不出哪個 widget 的實作改了（D161）。Partition 指定 Design System 和字典是結構性引用，照 D147 一樣算受影響：切換 Design System 版本或修改字典時，指定它的 Partition 算受影響，開 `config` 分類的影響確認串（D172）。結構性引用也一起納入，例如刪掉一份範例資料時，列出引用它的 Scenario 和 Variant。

## 6. 問題紀錄

1. ~~關係詞彙是否足夠，或有沒有多餘的~~：固定為九種（D95）。
2. ~~Design System 的變更要不要也納入 Impact~~：要，結構性引用也一起納入（D95）。
