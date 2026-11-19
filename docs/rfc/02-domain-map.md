# 02 區塊地圖

[← 索引](README.md)

每個區塊都要回答四件事：**管理什麼內容**、**誰是權威來源**、**有什麼生命週期**、**依賴哪些區塊**。下表是草案總覽，細節見各章。

所有區塊的寫入都發生在變更集裡，經過核准並 merge 才成為權威（D21、D22，見 [23 Git](cross-cutting/23-git-team-server.md)）。各區塊共用的機制不算區塊：Review 和決策紀錄（[27](cross-cutting/27-review.md)）、Asset 和 Workspace 設定（[20](cross-cutting/20-storage-identity.md)）、關聯（[21](cross-cutting/21-relations.md)）。

## 1. 總覽〔草案〕

| 區塊 | 管理的內容 | 權威來源 | 生命週期 | 依賴 |
| --- | --- | --- | --- | --- |
| [想法與草稿](domains/10-ideas.md) | 粗略想法、user story 草稿、待確認問題 | 非權威 | open → 整理中 → 已整理／放棄 | — |
| [語意規格](domains/11-semantic-spec.md) | Story、Feature、Rule、Scenario、Contract、Clause | 新工具（重用 spec-tool 模型） | 草稿 → 已核准（merge 進目標分支） | 想法 |
| [線框草圖](domains/12-wireframes.md) | Agent 畫的低保真草圖 | 非權威 | 草圖 → 選定／放棄 → 轉正 | 想法、語意規格（參照） |
| [Design System](domains/13-design-system.md) | Design System 套件：DESIGN.md、tokens、widgets、主題、viewport（D33） | Design System 套件本身；specdesk 只讀取、驗證和瀏覽（D30、D33） | 建立中 → 可用 → 演進 | — |
| [正式 UI 規格](domains/14-ui-spec.md) | View、Variant、Flow、渲染證據 | 新工具（證據是衍生資料） | 正式 → 審查 → 已核准 | Design System、語意規格、i18n |
| [i18n](domains/15-i18n.md) | 字典和 key（範圍待討論；可能改成跨區塊機制，見 B6） | 待討論 | 待討論 | Design System（renderer） |
| [API 契約](domains/16-api-contract.md) | OpenAPI 文件 | OpenAPI 檔 | 草稿 → 已核准 | — |
| [交接](domains/18-handoff.md) | Implementation Context、Issue 草稿 | 衍生 | 每次產生 | 所有權威區塊 |

## 2. 依賴方向〔草案〕

```text
           想法 ──► 語意規格 ◄──────────────┐
             │         ▲                    │
             ▼         │ 參照               │
           線框草圖 ────┘                    │
             │ 轉正                         │ realizes / illustrates
             ▼                              │
Design System ──► 正式 UI 規格 ──────────────┘
     │                 │ invokes
     │ renderer        ▼
     └──► i18n       API 契約 ◄── governedBy ── 語意規格

Review（跨區塊，見 27）：可以錨定在任何區塊
變更集（跨區塊，見 23）：所有區塊的寫入都發生在變更集裡
交接：從語意規格或 UI 規格出發，沿關聯讀取所有區塊
```

## 3. 不由我們管理的東西〔共識：交接文件；2026-11-19 依 D20、D22 修訂〕

| 內容 | 由誰管 |
| --- | --- |
| 版本歷史的儲存 | Git。分支、merge 和核准建立在 Git 上，但由 specdesk 執行（見 [23 Git](cross-cutting/23-git-team-server.md)） |
| 工作分配、進度、CI | GitHub／GitLab |
| 產品的實作程式碼 | 產品的 repo，由人指揮的 Developer Agent 撰寫，走平台的 PR／MR |
| i18n 的 runtime 實作 | 〔待討論〕renderer 選用的 i18n 框架，見 [15-i18n.md](domains/15-i18n.md) |

## 4. 待討論

- i18n 字典到底由誰管：我們，還是產品程式碼？見 [15-i18n.md](domains/15-i18n.md)。
- viewport 和主題要從 Workspace 設定搬進 Design System 嗎？見 [13-design-system.md](domains/13-design-system.md)。
- 想法草稿和線框草圖要不要合成同一個區塊？見 [10-ideas.md](domains/10-ideas.md)。
