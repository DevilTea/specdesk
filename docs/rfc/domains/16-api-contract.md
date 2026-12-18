# 16 API 契約

[← 索引](../README.md)

## 1. 定位〔共識：交接文件 §6.3〕

- 正式確認的 OpenAPI 文件，就是 HTTP API 契約的權威來源。
- 語意規格只寫行為和約束，不重複 request／response schema。HTTP 介面的形狀一律寫在 OpenAPI，不另外寫成 ~~Contract~~ 語意規格；schema 表達不了的 HTTP 行為約束屬於 OpenAPI 表達不了的外部契約（[11](11-semantic-spec.md) §2「Contract 的使用時機」的第 1 種，D260），寫成 ~~Clause~~ Rule（D336），~~用 `governedBy` 指向 operation（D141）~~（2026-12-18 由 D463 修訂：Rule 錨在語意操作上，見下一條）。
- **API operation 實現語意操作**〔共識：D463〕：語意操作（[11](11-semantic-spec.md) §2「操作」）是權威。API operation 用結構性引用 `operation` 宣告它實現的語意操作，把每個結果對到 HTTP 的 status 和 response；有結果沒有對到是 B 級（[21](../cross-cutting/21-relations.md) §4）。API operation 的條件、錯誤碼都從語意操作來。`governedBy`、`invokes` 拿掉；「UI 呼叫哪個 API」由「轉場 → 語意操作 → 實現它的 API operation」推出來。Impact：錨在操作上的 Rule 改了，實現這個操作的 API operation 受影響；API operation 改了，錨在它實現的操作上的 Rule 也受影響。實作跟著第 4 階段的 API 模組（D473）。細節見 [research/modeling-extension](../research/modeling-extension.md) §1.8。
- 不假設每個 UI 動作都對應一個 HTTP API。MCP 工具、沒有 HTTP 的平台行為也是語意操作，不必先寫成 API〔推得：D463〕。
- **和名詞的分工**〔共識：D317〕：HTTP 介面的路徑、參數、狀態碼、序列化等細節仍以 OpenAPI 為準，上面的分工不變；領域資料的 component schema 由名詞（[11](11-semantic-spec.md) §2「名詞、公式和 Predicate」）產生，不手改（D313）。API 專用的額外設定放在引用名詞的那一層。
- **產生的部分不存檔**〔共識：D333〕：由名詞產生的 component schema 不存進 OpenAPI 文件，匯出時才和手寫的介面細節組合；文件裡存的只有引用哪個名詞和 API 自己的設定（補充 D313、D317 和 §2 的 D79）。2026-12-18 由 D467 補充：由名詞產生的 schema 加上新型別（`text`、`duration`、`instant`、`set`、`ref` 等）的對應〔共識：D467〕。實作跟著第 4 階段的 API 模組；引用名詞的寫法在那時決定〔待討論〕。基礎重構（F-00）只定下原則：檔案裡引用名詞時存名詞的內部 ID，MCP 和顯示用名稱（D324，[21](../cross-cutting/21-relations.md) §2）。

## 2. 撰寫和儲存〔共識：D79、D80〕

- **規格優先**：第一版 OpenAPI 在 specdesk 裡撰寫，specdesk 是權威來源。程式碼優先（由後端程式碼產生 OpenAPI）的外部來源記為未來議題，和 i18n 的外部唯讀來源（B13）同一個模式。
- **只透過 MCP 寫入**（D54）：寫入工具接受 JSON Patch，帶 `expectedRevision`，整批原子套用；另外提供整份取代。寫入時用成熟的函式庫驗證，包括解析 `$ref`，不自己寫 parser。
- **儲存**：以 JSON 儲存（D59），OpenAPI 3.x 本來就支援 JSON 格式。
- **輸出**：產品透過 API 取得整份文件，用來產生程式碼（D55）。
- **範例**〔共識：D91〕：operation 的 request 和 response 範例可以引用範例資料，匯出時展開成 `examples`，同一份資料不用寫兩次。範例資料也可以指定符合某個 schema，~~寫入時驗證~~（見 [19](19-test-cases.md) §4；2026-12-18 依 D472 改正：不符合是 B 級，寫入不擋，validate 報 error、擋 merge，下一條的 D333）。specdesk 不提供 mock server。
  - 範例資料的 schema 改成引用名詞，或由名詞產生的 schema，不再只指向手寫的 OpenAPI schema（19 §4）〔共識：D317〕。不符合名詞是 validate 的錯誤，不在寫入時檢查（19 §4）〔共識：D333〕。
- **多份文件**：一個 Workspace 可以有多份 API 契約文件，每份有內部 ID（D57），並帶 `kind` 欄位；第一版只有 `openapi`（D80）。
- **operation 的識別**：文件的內部 ID 加上 `operationId`。`operationId` 必填且唯一，屬於「名稱就是契約」的識別，透過原子改名修改，同時更新所有指向它的 `invokes`、`governedBy` 關聯（D57）（2026-12-18 由 D463 修訂：這兩種關聯拿掉了；API operation 指向語意操作，改名不影響語意操作）。有人繞過 specdesk 直接修改檔案時，由 API diff 偵測。

## 2.1 Diff、Impact 和關聯〔共識：D165；由 D80、D95、D147 推得〕
- **Diff 和 Impact**：在 Git 基準兩端比較 operation 和 schema，分類出破壞性變更，列出受影響的 ~~`invokes` 和 `governedBy` 關聯~~（2026-12-18 由 D463 修訂：實現的語意操作，和錨在它上面的 Rule、引用它的轉場、View 的動作、Variant）。
- **關聯**：
  - ~~Flow 轉場或 View 動作 `invokes` operation（選用）~~；
  - Rule~~、Clause~~ ~~`governedBy` operation~~。
  - 2026-12-18 由 D463 修訂：上面兩種關聯拿掉，改成 API operation 的結構性引用 `operation`（§1）〔共識：D463〕。
- **排在第 4 階段**（D111），等關聯模型穩定後再加入。

## 3. 問題紀錄

1. ~~OpenAPI 文件的寫入方式~~：只透過 MCP（D79）。
2. 〔時機已定：D116〕OpenAPI 函式庫的選型：第 4 階段實作時決定（D116）。
3. ~~其他協定要不要預留位置~~：資料模型預留 `kind` 和通用的 operation 引用，第一版只實作 OpenAPI；未來可以加入 AsyncAPI（事件）、GraphQL SDL、protobuf（gRPC）（D80）。
4. ~~程式碼優先的外部來源~~：第一版不做，列入 [backlog](../backlog.md)（D79）。
