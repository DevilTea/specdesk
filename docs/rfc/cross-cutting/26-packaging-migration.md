# 26 新 repo、舊套件、分階段

[← 索引](../README.md)

## 1. 已確認〔共識，2026-11-18〕

- 合併成一套新工具，取代 uiux 和 spec-tool。
- 新工具完成後，`@deviltea/uiux` 和 `@deviltea/spec-tool` 一起標註為已併入，並 archive。
- 新 repo 是 private，內容從 uiux 複製後修改。
- **分階段的順序**：
  1. 新 repo、#491 的 P2–P4；
  2. 語意模型、關聯、交接；
  3. 草圖和轉正；
  4. OpenAPI；
  5. 平台整合和 skills。

## 2. 分階段（依 v3 的討論調整，待確認）

| 階段 | 內容 |
| --- | --- |
| 0 | 建立新 repo（從 uiux 1e82b6db 之後複製）；完成 #491 P2、P3、P4；新的序列化格式和 schemaVersion 1；服務設定（G0）、變更集、核准並 merge、push（D21、D22、D25）；Dockerfile |
| 1 | 語意模型搬入儲存引擎、語意節點的 MCP 工具、關聯、衍生索引、交接 |
| 1.5〔新增，待討論〕 | 模組啟用機制（D46）；Design System 成為獨立區塊、Design System 套件的格式和上傳（D30）、G1 關卡；Partition（D51）；i18n 改成具名字典、拿掉 uiux 自建的 runtime（D53） |
| 2 | 主題、草圖 widget、草圖板、原子轉正（D63、D64） |
| 3 | OpenAPI、`invokes`／`governedBy`、API diff |
| 4 | `prepare_work_items`、skills（npm 加上 SEP-2640）；archive 舊套件。D22 之後不再需要 provider adapter 和開 PR |
| 5〔新增，待討論〕 | 測試案例模組（D47） |

release 快照（D60）和 schema 升級機制（D62）屬於哪個階段，待討論；schema 升級機制至少要在第一次 schema 變更之前完成。

Design System 和 i18n 是這次新增的議題。轉正後的 View 要在 merge 時通過 G1（D81、D94），所以 Design System 至少要排在草圖轉正之前。

## 3. 起點資料〔草案〕

uiux dogfood 的 `.uiux/` 和工具自己的 `.spec/`，用一次性的轉換腳本轉成新格式，當作起點。新格式從 schemaVersion 1 開始，不承諾和舊格式相容。

View Spec 的轉換（D104，依據見 [14](../domains/14-ui-spec.md) §2.1）：`requirements` 轉成 `realizes`；套話直接丟掉；建模說明放進 `notes`；和 Rule 重複的文字改成 `realizes`；混合的內容和導覽要由人或 Agent 拆開，不由腳本自動處理。切得很細的 View 合併成大顆粒（D106）、平面的 Variant 整理成樹（D108），同樣由人或 Agent 處理。

## 4. 待討論

1. ~~產品名稱、CLI 名稱~~：產品名稱是 specdesk（D16）。CLI 指令是 `specdesk`，npm 套件發佈成沒有 scope 的 `specdesk`，`@deviltea/specdesk` 先不使用；容器映像是 `ghcr.io/deviltea/specdesk`；環境變數 `SPECDESK_HOME`；MCP server 名稱 `specdesk`（D88）。程式碼裡的名稱在實作時才改。
2. ~~新 repo 的建立時機~~：2026-11-18 已建立（D16、D17）。
3. spec-tool 的測試和 fixture 要不要搬來當作語意模型的回歸基準？我建議要。
