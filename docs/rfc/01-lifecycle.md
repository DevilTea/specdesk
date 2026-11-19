# 01 生命週期

[← 索引](README.md)

## 1. owner 描述的流程〔共識：方向，2026-11-18〕

1. 起點是**粗略的想法和 user story 之類的描述**。
2. 這些內容會被整理成**底層的規格文件**，同時產生**線框草圖**。
3. 開始畫正式 UI 之前有一個**必要步驟**：建立 Design System，包括 DESIGN.md、design tokens、widgets、主題和 viewport。
4. 之後才是正式 UI 規格、審查、交接給 Developer Agent 實作。實作回報的缺口，會回到前面的階段。

所有撰寫都由人指揮自己的 Agent 透過 MCP 進行；specdesk 本身不執行 Agent（D18）。

**選配模組**（D46）：下面的階段 2b、3、4 屬於 UI 模組，沒啟用 UI 模組時就沒有這些階段，也沒有 G1。例如做 JS library 時，流程就是想法 → 語意規格（可以加上 API 契約、測試案例）→ 審查、核准並 merge → 交接。

## 2. 階段劃分〔草案〕

```text
0. 服務設定〔G0〕：repo 遠端和認證；完成前其他功能都不能用
                                                  │
                                                  ▼
1. 想法 ──整理──► 2a. 語意規格 ◄──互相修正──► 2b. 線框草圖
                       │                          │
                       │   3. Design System ──────┤  （可以從第 1 階段就開始）
                       │                          ▼
                       │          〔G1〕formal 的 View 只能用 Design System 的 widget
                       │                          │
                       └──────────────► 4. 正式 UI 規格
                                                  │
                                                  ▼
                              5. 審查、核准並 merge（變更集 → 目標分支）
                                                  │ 〔G2〕readiness
                                                  ▼
                              6. 交接 → 人指揮的 Developer Agent
                                                  │ 實作回報：缺口、衝突
                                                  └──► 回到 1、2、3、4
```

每個階段的寫入都發生在變更集裡；任何內容要成為權威，都要經過第 5 階段的核准並 merge（D21、D22，見 [23 Git](cross-cutting/23-git-team-server.md)）。

### 各階段的產出

| 階段 | 產出 | 權威性 |
| --- | --- | --- |
| 1 想法 | 想法簡述、user story 草稿、待確認問題 | 非權威草稿 |
| 2a 語意規格 | Story、Feature、Rule、Scenario、Contract、Clause | 權威（merge 進目標分支後） |
| 2b 線框草圖 | 低保真草圖（`stage: exploration` 的 View 和 Flow） | 非權威 |
| 3 Design System | Design System 套件：DESIGN.md、tokens、widgets、主題、viewport 都包在裡面（D33），在 specdesk 之外產製後上傳 | 權威（切換 Design System 版本的變更集 merge 進目標分支後） |
| 4 正式 UI 規格 | 正式 View、Variant、Flow，以及和語意規格的關聯 | 權威（merge 進目標分支後） |
| 5 審查、核准並 merge | Review thread、決策紀錄、渲染證據、merge commit | 審查紀錄和證據；核准由 specdesk 的 merge 表達，記錄在 Git 歷史 |
| 6 交接 | Implementation Context、Issue 草稿 | 衍生（不另外存權威） |

## 3. 關卡〔草案〕

| 關卡 | 位置 | 條件 | 為什麼 |
| --- | --- | --- | --- |
| G0 | 服務啟動後 | owner 設定好 repo 遠端和認證，服務 clone 完成（D25，見 [23 Git](cross-cutting/23-git-team-server.md)）；接著完成初始化流程（D56，見 [20](cross-cutting/20-storage-identity.md)） | 所有寫入都要落在變更集、經過 merge，沒有 repo 就無法運作 |
| G1（UI 模組） | 任何 `stage: formal` 的 View | 只能使用所屬 Partition 的 Design System 的 widget；那個 Design System 的目前版本要通過 manifest 驗證，而且所有範例都能渲染（D38、D52） | 正式 View 的 widget 必須來自 Design System。沒有它，畫出來的就只是草圖 |
| 核准並 merge | 變更集 → 目標分支 | 由人執行，通過合併前的限制（見 [22 核准](cross-cutting/22-access-approval.md)） | 權威只來自 merge，確保人看過 Agent 寫的內容（D22） |
| G2 | 交接之前 | 範圍內沒有開著的 Review、沒有失效的關聯、正式證據是最新的、沒有殘留的草圖 widget | 交給 Developer Agent 的必須是一致、完整的規格 |
| （轉正） | 草圖 → 正式 UI | 由人套用 Proposal | 是否保留 Proposal 見 [open-questions A4](open-questions.md) |

〔草案〕A2 的建議：G1 寫成一條不變式「`stage: formal` 的 View 只能使用 Design System 的 widget」，「建立正式 View」和「草圖轉正」被擋住都只是它的結果。Design System 演進時移除或改名 widget，會讓既有的正式 View 違反這條不變式；這時不擋 Design System 的修改，而是在驗證報告和 G2 裡列為問題，交給影響分析處理。

〔草案〕G2 的補充建議（見 [open-questions A5](open-questions.md)）：

- 交接只讀目標分支上已經 merge 的內容。變更集上可以產生預覽，但要標明「未核准」。
- 需求覆蓋：範圍內每條 Rule 都有 UI 關聯，或明確標為 `noUi`。uiux 的 `dogfood:check` 已經有這項檢查。

## 4. 這不是瀑布〔共識：交接文件〕

- 各階段可以並行。例如 Design System 可以在想法階段就開始；語意規格和草圖也會互相修正。
- 任何階段都可以回到前面。例如實作時發現缺口，就回到語意規格補 Rule。
- 關卡只擋「進入權威狀態」，不擋探索。草圖永遠可以畫。

## 5. 待討論

- 「想法」和「語意規格」之間的界線：user story 草稿什麼時候算正式的 Story？見 [10-ideas.md](domains/10-ideas.md)。
- 每個階段在 Workbench 上要有什麼畫面？這部分留到各區塊確定後再談。
