# 21 跨區塊關聯

[← 索引](../README.md)

## 1. 原則〔草案，待確認〕

1. **每個關聯都存在來源資源上**，跟著來源資源一起寫入、一起刪除；關聯一律用目標的內部 ID（D57）。
2. **關係種類固定而且很少**，每一種都有明確語意。
3. **反向關聯只靠可重建的衍生索引計算**，不寫進任何權威檔案。
4. **有關聯不代表通過驗證**：關聯只是宣告，和審查、測試是兩回事。
5. **不假設一對一**：不是每個 Feature 都有 UI，也不是每個 UI 動作都有 API。

不建立中央關聯檔，原因有三：多人修改時容易 Git 衝突；刪除資源後會留下殘骸；同一個事實會存在兩個地方。

## 2. 關係詞彙（候選）

| 關係 | 來源 → 目標 | 存放位置 | 語意 |
| --- | --- | --- | --- |
| `motivates` | Story → Feature | Story | 沿用 spec-tool |
| `demonstrates` | Scenario → Rule、Clause、Feature、Contract | Scenario | 沿用 spec-tool |
| `constrains` | Contract／Clause → Feature／Rule | Contract／Clause | 沿用 spec-tool |
| `realizes` | View／Variant／Flow → Rule、Clause、Feature | View、Flow | 這個 UI 實現了該行為義務 |
| `illustrates` | Flow → Scenario | Flow | 這條 Flow 是該 Scenario 的互動版本 |
| `invokes` | Flow 轉場、View 動作 → API operation | View、Flow | 這個操作會呼叫該 API（選用）；目標用通用的「文件內部 ID 加 operation」引用（D80） |
| `governedBy` | Rule、Clause → API operation | Rule、Clause | 這條規範約束該 API 的行為 |
| `derivedFrom` | 正式資源 → 主題、草圖 | 正式資源 | 來源和理由（D63） |
| `verifies` | 測試案例 → Rule、Clause、Scenario | 測試案例 | 這個測試案例驗證該行為義務（D92，見 [19](../domains/19-test-cases.md)） |
| `usesFixture`〔名稱草案〕 | Scenario、Variant、API operation、測試案例 → 範例資料 | 引用方 | 使用這份範例資料（D91） |
| （衍生） | View → Widget 類型、i18n key、Asset | 不存，從 IR 計算 | 由 IR 決定 |

## 3. 驗證

- **確定性的結構檢查**：目標存在、種類符合關係的允許範圍、沒有重複。
  - 目標已被軟刪除時產生警告；在交接範圍內則讓 G2 不通過（D58）。
  - 失效的關聯產生診斷，不擋寫入。
  - 在交接範圍內的失效關聯，會讓 G2 不通過。
- **語意一致性**：由 Agent 審查，結果標為 review finding，不算驗證結果。

## 4. Semantic Diff 和 Change Impact

- 擴充 P1 的「Changes since Git base」：語意檔案、View、Flow、OpenAPI、Design System 都用語意層級呈現差異。
- **Impact**：從變更的資源出發，沿衍生索引列出受影響的關聯另一端。

## 5. 待討論

1. 關係詞彙是否足夠，或有沒有多餘的。
2. Design System 的變更（例如刪掉一個 widget）要不要也納入 Impact？我建議要，因為這是從 IR 計算出來的衍生關聯，成本不高。
