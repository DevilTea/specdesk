# 12 線框草圖

[← 索引](../README.md)

## 1. 定位〔共識，2026-11-18〕

- 發想階段的**粗略介面想像**：人描述想法，Agent 快速畫出幾版線框圖，人用留言回饋，Agent 修改。
- 用工具**內建的通用草圖 widget**，基於 widget-core。
- 第一版人只用留言回饋；編輯只由 Agent 透過 MCP 進行。
- 草圖不是規格，可以隨時丟棄。

## 2. 草案細節

1. **內建草圖 widget**：
   - frame、box、text、button、input、image placeholder、list、annotation，型別加上命名空間，例如 `sketch.Box`。
   - 低保真的手繪感和灰階；不需要 Design System 或 kit build，就能渲染。
   - config 寬鬆，備註放在 `meta`。
2. **底層是 `stage: exploration` 的 View 和 Flow**：
   - 共用畫布、Widget 樹、留言 pin 和 Flow 播放器。
   - 草圖按鈕宣告 `press` 事件，接上 Flow 就能變成可點的原型（選用）。
3. **Agent 畫法**：
   - `sketch` 接受簡化的樹，ID 由伺服器配發，文字可以直接寫，不需要 i18n key。
   - `update_sketch` 接受 widget-core 的 SourcePatch（add、remove、replace、move、copy、test），在 `WidgetDocument` 上整批原子套用，帶 `expectedRevision`。
   - 之後要加人工編輯時，畫布產生同樣的 patch，走同一條寫入路徑。
4. **草圖板**：同一個主題的多張草圖並排顯示，方便比較。
5. **回饋**：留言 pin，只有開啟和解決兩種狀態。
6. **速度目標**：從 Agent 呼叫到人看到畫面，約 1 秒內。
7. **限制**：適合有結構的線框圖，不適合自由手繪；手繪稿可以先用圖片 Asset 放進來。

## 3. 轉正〔草案〕

- 人選定一版後，Agent 起草 Proposal，內容包括：
  - 把草圖 widget 換成 Design System 的 widget，Widget ID 保留，留言串不會斷；
  - 把文字抽成 i18n key（見 [15 i18n](15-i18n.md)）；
  - 整理出語意節點並加上關聯；
  - 把 `stage` 改成 `formal`。
- 人審查後一次原子套用。
- 必須先通過 G1：Workspace 要有可用的 Design System（見 [13 Design System](13-design-system.md)）。

## 4. 待討論

1. 草圖主題和想法區塊要不要合併（見 [10 想法與草稿](10-ideas.md)）。
2. 草圖要不要支援 Variant（同一張草圖的幾種狀態，例如空狀態和錯誤狀態）？我建議支援，因為底層就是 View，成本很低。
