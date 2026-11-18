# 調查摘要：spec-tool（2026-11-18）

[← 索引](../README.md)

- 基準：deviltea-labs `main` c153b6b，`packages/spec-tool` 0.1.0。
- 範圍：Discussion #65（含 Thread 4 的 217 則回覆）、issue #74 和 #85。
- 唯讀調查，路徑都相對於 `packages/spec-tool/`。

## 權威來源

- canonical 是 #65 **Thread 4 的本文**（「v1 redesign frozen / canonical」，https://github.com/DevilTea/deviltea-labs/discussions/65#discussioncomment-18397423），加上 2026-09-19 到 09-22 被接受的回覆。
- #65 的本文和 Thread 1、2、3、5、6、7、8 是 v1 之前的歷史設計。
- Thread 2（targets）、Thread 3（authority）延後處理；Thread 6 規定實作連結不在範圍內。
- 之後沒有新的決策 Discussion；#74、#85 是使用回饋。

## 模型

- 6 種節點共用同一個 UUID 空間：Story、Feature、Rule、Scenario、Contract、Clause（`src/v1/types.ts:7`）。
- **關係**：
  - `motivates`：Story→Feature。
  - `demonstrates`：Scenario→Rule、Clause、Feature、Contract。
  - `constrains`：Contract→Feature；Clause→Feature 或 Rule。Clause 的覆寫會取代 Contract 的範圍，不是聯集。
- 關係存在來源節點上，只存目標的 UUID；IR 的 edge 只有 `{from,type,to}`。
- `demonstrates` 是規格關係，不代表覆蓋率。
- 規範內容只在 YAML frontmatter 和 Gherkin 的 tag、步驟裡；Markdown 內文和 `#` 註解不屬於規格。

## 識別

- 小寫 UUIDv7（`src/v1/identity.ts:4`），由工具配發，呼叫端不能指定。
- Story、Feature、Contract 的檔名就是 ID；Scenario 檔名用另一個 storage UUID，一個檔案可以放多個 Scenario。
- 改名、重排、換 owner、Rule 和 Clause 互轉，都不改 ID。

## 持久化

- **配置**：`.spec/spec.yaml` 內容必須是 `formatVersion: 1`；只有 `stories/`、`features/`、`contracts/`、`scenarios/` 四個目錄，封閉世界，未知的 frontmatter key 一律無效。
- **revision**：整個 workspace 一個 SHA-256（`workspace.ts:317-325`），不包含路徑、內文和順序。
- **寫入**：先寫暫存檔再 rename；跨檔寫入有記憶體內的回滾，但**不保證 crash-atomic**。
- **鎖**：在 repo 根目錄 `mkdir .spec-tool-v1.lock`，讀取者會在 `.spec-tool-v1.readers/` 留下記號；30 秒逾時；過期的鎖不會自動清除。
- 每次讀寫都要解析整個 workspace 兩次。

## 整合介面

- CLI 以資源分組，例如 `feature create|update|delete…`；輸入是 stdin 上的 JSON，每次修改都要帶 `expectedRevision`。
- 錯誤碼：`revision_conflict`、`not_found`、`validation_failed`、`relation_invalid`、`referenced_unit`、`invalid_request`。
- TypeScript：`createSpecClient(root)`；唯一的讀取路徑是 `graph.export()`，沒有公開的 parser。
- validate 只做結構檢查，語意品質交給審查 skill。
- **沒有任何擴充點**：不能自訂節點種類、欄位或 edge metadata。

## Gherkin

- 只允許英文關鍵字；只有一個 `Feature:` 標頭。
- tag 只能是 `@spec:id` 和 `@spec:demonstrates`。
- 步驟順序是 `Given* → When+ → Then+`，每一步一行。
- 不支援 Background、Outline、表格、DocString、描述文字。

## 已知缺口（#85，未回覆）

| 編號 | 內容 |
| --- | --- |
| D1 | stdin 會讓 CLI 卡住（已列為 bug） |
| D2 | 外部工具無法使用寫入鎖 |
| D3 | 沒有 Rule 或 Clause 層級的註記 |
| D4 | 沒有 dry-run 或批次操作 |
| D5 | 沒有 Scenario 的分組 |
| D6 | 協調檔案放在 repo 根目錄；寫入根目錄失敗時錯誤被掩蓋（已列為 bug） |
| D7 | IR 沒有 Rule 的順序，也沒有「覆寫或繼承」的旗標 |

## 對新工具的意義

- 語意模型、識別規則、Gherkin 限制和結構驗證都可以直接重用。
- 全域 revision、根目錄鎖檔、不保證 crash-atomic、沒有擴充點，這些在新工具裡都會由新的儲存引擎取代。
- spec-tool 的測試是語意模型很好的回歸基準。
