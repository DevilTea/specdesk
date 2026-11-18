# 已確認的決定

[← 索引](README.md)

依確認時間排序。每一條都附上所屬的章節。

## 2026-11-18（owner 在 Claude Code 對話中確認）

| # | 決定 | 章節 |
| --- | --- | --- |
| D1 | 合併成一套新工具，取代 uiux 和 spec-tool；不再分成兩個工具 | [26](cross-cutting/26-packaging-migration.md) |
| D2 | 新工具完成後，`@deviltea/uiux` 和 `@deviltea/spec-tool` 一起標註為已併入，並 archive | [26](cross-cutting/26-packaging-migration.md) |
| D3 | 新 repo 是 private，內容從 uiux 複製後修改 | [26](cross-cutting/26-packaging-migration.md) |
| D4 | 一個 Workspace、一套儲存引擎（沿用 uiux 的引擎） | [20](cross-cutting/20-storage-identity.md) |
| D5 | 語意檔案保留 Markdown + frontmatter 和 Gherkin；結構化資源用 pretty-printed JSON，拿掉 `-merge` | [20](cross-cutting/20-storage-identity.md) |
| D6 | 結合 #491 精簡計畫：P1 已完成並帶入；P2–P8 都帶進新工具 | 各章 |
| D7 | 分階段順序：新 repo 加上 #491 P2–P4 → 語意、關聯、交接 → 草圖 → OpenAPI → 平台整合和 skills | [26](cross-cutting/26-packaging-migration.md) |
| D8 | 線框草圖是 Agent 快速畫的低保真草圖，用工具內建的通用草圖 widget（基於 widget-core） | [12](domains/12-wireframes.md) |
| D9 | 第一版和 uiux 一樣：人只透過留言給回饋，規格的撰寫只由 Agent 透過 MCP 進行 | [22](cross-cutting/22-access-approval.md) |
| D10 | 提供官方 Dockerfile 和 compose 範例 | [25](cross-cutting/25-deployment.md) |
| D11 | Skills 隨套件發布，同時透過 MCP 的 SEP-2640 提供 | [24](cross-cutting/24-mcp-skills.md) |
| D12 | 團隊伺服器採用 (a)：在工作分支累積變更，由 Workbench 執行「commit 並開 PR」 | [23](cross-cutting/23-git-team-server.md) |
| D13 | 生命週期的方向：想法和 user story → 語意規格加線框草圖 → 建立 Design System（必要關卡）→ 正式 UI → 審查 → 交接 | [01](01-lifecycle.md) |
| D14 | Design System 包含 DESIGN.md、design tokens、widgets、主題和 viewport | [13](domains/13-design-system.md) |
| D15 | 不再自己實作 i18n 機制：widget 只帶 i18n key，翻譯由 renderer 選用的 i18n 框架處理 | [15](domains/15-i18n.md) |
| D16 | 產品和 repo 名稱是 **specdesk**；private repo `DevilTea/specdesk` | [26](cross-cutting/26-packaging-migration.md) |
| D17 | 從 uiux 複製時保留完整 Git 歷史；等到不再需要對照舊 commit 時，再決定要不要 squash 或改用其他方式整理 | [26](cross-cutting/26-packaging-migration.md) |

## 既有、可以重用的決策

| 來源 | 內容 |
| --- | --- |
| deviltea-labs Discussion #65 Thread 4 | spec-tool v1 的語意模型（見 [research/spec-tool.md](research/spec-tool.md)） |
| uiux Discussion #491（P1–P8） | 精簡計畫，2026-11-18 接受 |
| uiux Discussion #379 | Git 是必要條件；Git 能做的不做 |
| widget Discussion #12 | widget-core 的節點欄位、有效性、價值契約等（見 [research/widget.md](research/widget.md)） |
