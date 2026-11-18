# 01 生命週期

[← 索引](README.md)

## 1. owner 描述的流程〔共識：方向，2026-11-18〕

1. 起點是**粗略的想法和 user story 之類的描述**。
2. 這些內容會被整理成**底層的規格文件**，同時產生**線框草圖**。
3. 開始畫正式 UI 之前有一個**必要步驟**：建立 Design System，包括 DESIGN.md、design tokens、widgets、主題和 viewport。
4. 之後才是正式 UI 規格、審查、交接給 Developer Agent 實作。實作回報的缺口，會回到前面的階段。

## 2. 階段劃分〔草案〕

```text
 ┌──────────────┐
 │ 1. 想法       │  粗略想法、user story 草稿、待確認問題
 └──────┬───────┘
        │ 整理
        ▼
 ┌──────────────┐     ┌──────────────┐
 │ 2a. 語意規格   │◄───►│ 2b. 線框草圖   │  兩者並行、互相修正
 └──────┬───────┘     └──────┬───────┘
        │                    │
        │        ┌───────────┴────────┐
        │        │ 關卡 G1：Design System │  沒有 Design System 就不能建立正式 UI
        │        └───────────┬────────┘
        │                    ▼
        │            ┌──────────────┐
        │            │ 3. Design     │  DESIGN.md、tokens、widgets、主題、viewport
        │            │    System     │  （可以在 1、2 階段就同時進行）
        │            └──────┬───────┘
        │                   ▼
        │            ┌──────────────┐
        └───────────►│ 4. 正式 UI 規格 │  View、Variant、Flow，用 Design System 的 widget
                     └──────┬───────┘
                            ▼
                     ┌──────────────┐
                     │ 5. 審查與核准   │  Review、證據、PR／MR
                     └──────┬───────┘
                            │ 關卡 G2：readiness
                            ▼
                     ┌──────────────┐
                     │ 6. 交接        │  Implementation Context → Developer Agent
                     └──────┬───────┘
                            │ 實作回報：缺口、衝突
                            └──────────► 回到 1、2、3、4
```

### 各階段的產出

| 階段 | 產出 | 權威性 |
| --- | --- | --- |
| 1 想法 | 想法簡述、user story 草稿、待確認問題 | 非權威草稿 |
| 2a 語意規格 | Story、Feature、Rule、Scenario、Contract、Clause | 權威（進入預設分支後） |
| 2b 線框草圖 | 低保真草圖（`stage: exploration` 的 View 和 Flow） | 非權威 |
| 3 Design System | DESIGN.md、tokens、widgets（Adapter 和元件）、主題、viewport | 權威 |
| 4 正式 UI 規格 | 正式 View、Variant、Flow，以及和語意規格的關聯 | 權威 |
| 5 審查與核准 | Review thread、決策紀錄、渲染證據、PR／MR | 審查紀錄和證據；核准由 Git 表達 |
| 6 交接 | Implementation Context、Issue 草稿 | 衍生（不另外存權威） |

## 3. 關卡〔草案〕

| 關卡 | 位置 | 條件 | 為什麼 |
| --- | --- | --- | --- |
| G1 | 建立正式 UI 之前 | Workspace 有一個可用的 Design System：至少一個能建置的 Adapter，加上 tokens、主題和 viewport | 正式 View 的 widget 必須來自 Design System。沒有它，畫出來的就只是草圖 |
| G2 | 交接之前 | 範圍內沒有開著的 Review、沒有失效的關聯、正式證據是最新的、沒有殘留的草圖 widget | 交給 Developer Agent 的必須是一致、完整的規格 |
| （轉正） | 草圖 → 正式 UI | 由人套用 Proposal | 防止 Agent 產生的內容自動變成權威 |

〔待討論〕G1 擋的是「建立正式 View」，還是「把草圖轉正」？我的建議是兩者都擋：只要 `stage` 是 `formal`，就必須用 Design System 的 widget。

## 4. 這不是瀑布〔共識：交接文件〕

- 各階段可以並行。例如 Design System 可以在想法階段就開始；語意規格和草圖也會互相修正。
- 任何階段都可以回到前面。例如實作時發現缺口，就回到語意規格補 Rule。
- 關卡只擋「進入權威狀態」，不擋探索。草圖永遠可以畫。

## 5. 待討論

- 「想法」和「語意規格」之間的界線：user story 草稿什麼時候算正式的 Story？見 [10-ideas.md](domains/10-ideas.md)。
- Design System 的「可用」要達到什麼程度，才算通過 G1？見 [13-design-system.md](domains/13-design-system.md)。
- 每個階段在 Workbench 上要有什麼畫面？這部分留到各區塊確定後再談。
