# 16 API 契約

[← 索引](../README.md)

## 1. 定位〔共識：交接文件 §6.3〕

- 正式確認的 OpenAPI 文件，就是 HTTP API 契約的權威來源。
- 語意規格只寫行為和約束，不重複 request／response schema。
- 不假設每個 UI 動作都對應一個 HTTP API。

## 2. 草案

- **註冊**：在 manifest 列出 OpenAPI 文件，可以有多份，每份有一個 UUID。檔案本身就是權威來源。
- **識別**：用文件的 UUID 加上 `operationId`。`operationId` 必填且唯一；改名視為「刪除加新增」，由 API diff 偵測，再提示受影響的關聯。
- **驗證**：解析文件、解析 `$ref`。用成熟的函式庫，不自己寫 parser。
- **Diff 和 Impact**：在 Git 基準兩端比較 operation 和 schema，分類出破壞性變更，列出受影響的 `invokes` 和 `governedBy` 關聯。
- **關聯**：
  - Flow 轉場或 View 動作 `invokes` operation（選用）；
  - Rule、Clause `governedBy` operation。
- **排在第 3 階段**，等關聯模型穩定後再加入。

## 3. 待討論

1. OpenAPI 文件的寫入：由 Agent 透過 MCP（工具負責驗證），還是讓人和 Agent 直接編輯檔案，工具只負責讀取和驗證？
2. OpenAPI 函式庫的選型。
3. 除了 HTTP，其他協定（GraphQL、gRPC、事件）要不要預留位置？
