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
   - 低保真的手繪感和灰階；不需要 Design System 套件，就能渲染。
   - config 寬鬆，備註放在 `meta`。
2. **底層是 `stage: exploration` 的 View 和 Flow**：
   - 共用畫布、Widget 樹、留言 pin 和 Flow 播放器。
   - **草圖屬於 Partition**〔共識，2026-11-19，D64〕：依 D51，每個 View 都屬於一個 Partition，沒指定就屬於 `default`。轉正前可以改；轉正時使用那個 Partition 的 Design System 和字典。
   - **支援 Variant**〔共識，2026-11-19，D68〕：同一張草圖的幾種狀態，例如空狀態和錯誤狀態。底層就是 View，成本很低。
   - 草圖按鈕宣告 `press` 事件，接上 Flow 就能變成可點的原型（選用）。
3. **Agent 畫法**：
   - `sketch` 接受簡化的樹，ID 由伺服器配發，文字可以直接寫，不需要 i18n key。
   - `update_sketch` 接受 widget-core 的 SourcePatch（add、remove、replace、move、copy、test），在 `WidgetDocument` 上整批原子套用，帶 `expectedRevision`。
   - 之後要加人工編輯時，畫布產生同樣的 patch，走同一條寫入路徑。
4. **草圖板**：同一個主題的多張草圖並排顯示，方便比較。
5. **回饋**：留言 pin，只有開啟和解決兩種狀態。
6. **速度目標**：從 Agent 呼叫到人看到畫面，約 1 秒內。
7. **限制**：適合有結構的線框圖，不適合自由手繪；手繪稿可以先用圖片 Asset 放進來。

## 3. 轉正〔共識，2026-11-19，D63〕

- **不使用 Proposal**。人用留言告訴自己的 Agent 選哪一版，Agent 在變更集裡呼叫一個原子的轉正操作，在同一個交易裡完成：
  - **就地**把草圖 widget 換成所屬 Partition 的 Design System 的 widget，Widget ID 保留，留言串不會斷；
  - 啟用 i18n 模組時，依 D49 把文字抽成 key，寫進 Partition 的字典（見 [15 i18n](15-i18n.md)）；
  - 把 `stage` 改成 `formal`。
- 語意節點和關聯由 Agent 另外在同一個變更集裡建立或調整。
- 草圖板上沒被選中的其他版本，用軟刪除處理（D58），需要時可以在變更集裡復原。
- 權威來自 merge：merge 時由人審查轉正的結果（D22）。
- 轉正後的 View 必須遵守 G1 的不變式：只能使用所屬 Partition 的 Design System 的 widget（見 [13 Design System](13-design-system.md)）。

## 4. 待討論

1. **轉正的 edge case**（open-questions C6）：例如
   - 草圖 widget 在 Design System 裡找不到對應的 widget；
   - 只想轉正草圖的一部分；
   - 草圖的 Variant 和 Flow 怎麼一起轉正，Flow 同時連到草圖和正式 View 時怎麼辦；
   - 被換掉、沒有對應的 widget 上原本的留言串；
   - 抽出的 key 和字典裡既有的 key 衝突；
   - 所屬 Partition 還沒有可用的 Design System（G1 不通過）；
   - 轉正時另一個變更集也在修改同一張草圖。
