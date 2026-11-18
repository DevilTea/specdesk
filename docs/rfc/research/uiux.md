# 調查摘要：uiux（2026-11-18）

[← 索引](../README.md)

基準：uiux `main` 82f4f456，之後 P1（#495）已 merge，現在是 1e82b6db。唯讀調查。

## Workspace 配置

- **用 UUID 命名的檔案**：`views/<uuid>.view.json`、`flows/<uuid>.flow.json`、`reviews/<uuid>.review.json`、`assets/<uuid>/`。
- **固定名稱的檔案**：`workspace.json`、`product-kit.json`、`access-presets.json`（P2 會移除）、`i18n/<BCP47>.json`。
- **依內容定址**：`artifacts/sha256/<2hex>/<hex>`。
- **程式碼**：`kit/`。
- **執行期檔案**：`.server-hold.json`、`.transactions/`、`.persistence.lock`。
- **序列化**：排序過、壓成一行的 JSON；`.gitattributes` 設定 `-merge`。
- **schemaVersion**：目前是 7，只讀這個版本，沒有 migration。

## 識別

- View、Flow、Review、Asset 的 UUID 等於檔名，不可變。
- 實作上不檢查 UUID 版本，產生的是 v4，呼叫端可以自己指定。
- 非 UUID 的識別：Locale（BCP 47 標籤）、Variant（View 內的名稱）、Widget ID（作者自訂）、viewport 和 theme（manifest 裡的 key）、證據（sha256）。

## 持久化與並行

- 每個資源一個 revision：`r_` 加上檔案內容的 sha256（`file-native.ts:2348`）。
- 每次修改都要帶 `expectedRevision`，不一致就回 `conflict`。
- atomic write（temp → fsync → rename → fsync 目錄）。
- 跨程序鎖是 `.persistence.lock`，依 pid 和 boot ID 判斷是否過期。
- Agent edit lease：存在伺服器記憶體，有效 5 分鐘。
- 交易日誌 `.transactions/<uuid>/`：未 commit 的回滾，已 commit 的清除。
- impact acknowledgement：刪除或改名時先列出影響，不連鎖刪除。

## View Spec

| 欄位 | 內容 | 和語意規格的重疊 |
| --- | --- | --- |
| `intent` | 畫面目的 | Story、Feature |
| `entryConditions` | 前置條件 | Scenario `Given` |
| `interactionRules` | 行為描述 | Rule、Scenario（重疊最多） |
| `constraints` | 限制 | Rule、Clause |
| `accessibility` | 無障礙 | Rule |
| `references` | 指向其他 View 或外部連結 | — |
| `requirements` | spec ID（只認 Rule） | 參照 |
| `decisions` | 決策 | spec-tool 沒有 |

dogfood 有 83 個 View，共 372 條 `interactionRules`、391 條 `constraints`、207 個 requirement 參照。

## Requirement 參照

- View Spec、Variant、Flow 都有 `requirements: string[]`。
- runtime 依賴 spec-tool 0.1.0：用 `graph.export()` 讀取，只保留 Rule。
- 失效的參照只產生診斷；`uiux://requirements` 提供覆蓋率。

## UX Flow

- 結構：`{id, name, scenarioRef?, entryStepId, steps, requirements}`。
- 步驟指向 View 或 Variant；轉場由 `(widgetId, event)` 觸發，沒有 ID。
- `scenarioRef` 是不解析的不透明物件。

## i18n

- `i18n/<tag>.json` 是扁平的 key 對照，key 是全域的。
- 綁定 `{ "$i18n": key }` 只能用在 Adapter Catalog 宣告過的欄位。
- Widget 透過翻譯結果 Property 呼叫 RootShell 的 `t(key, args)`。
- 缺翻譯時退回預設 Locale 並警告；未定義的 key 和缺少的參數會在畫面上顯示標記。
- 沒有靜態的「沒用到的 key」檢查。

## Product Kit、Handoff、MCP

- **Product Kit**：`product-kit.json` 有 `designSystems`、`adapters`、`styles`、`themes`、`components`、`widgets`。Widget 的定義和 catalog 在 Adapter 程式碼裡。
- **Handoff**：
  - 確定性的 closure；`bundleIdentity`；provenance。
  - readiness 檢查開著的留言串、Flow 診斷和正式證據。
  - 每種 Widget 都有 implementation references；不含 Widget 能力資料。
  - `gitCommit` 欄位從沒填過。
- **MCP**：唯讀的 `uiux://` Resources、依領域劃分的撰寫工具、cursor 分頁的 `list/search_resources`。沒有依範圍取得實作上下文的工具。

## 衝突與重疊

- revision 粒度不同（每個資源一個 vs. 整個 workspace 一個）。
- ID 配發方式不同。
- 檔案格式不同。
- 鎖和並行模型不同。
- View Spec 的自由文字和 Rule、Scenario 重疊。
- `feature` 標籤和語意的 Feature 同名，但不是同一件事。
- 沒有 OpenAPI（規格明定「沒有 HTTP Contract」，指的是 uiux 自己的 API）。
