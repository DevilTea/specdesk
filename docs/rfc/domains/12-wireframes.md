# 12 線框草圖〔已轉移、待同步：specdesk-spec c01cf96〕

[← 索引](../README.md)

## 1. 定位〔共識：2026-11-18〕

- 發想階段的**粗略介面想像**：人描述想法，Agent 快速畫出幾版線框圖，人用留言回饋，Agent 修改。
- 用工具**內建的通用草圖 widget**，基於 widget-core。
- 第一版人只用留言回饋；編輯只由 Agent 透過 MCP 進行。
- 草圖不是規格，可以隨時丟棄。

## 2. 細節〔共識：D163〕

1. **內建草圖 widget**：
   - frame、box、text、button、input、image placeholder、list、annotation，型別加上命名空間，例如 `sketch.Box`。
   - 低保真的手繪感和灰階；不需要 Design System 套件，就能渲染。
   - config 寬鬆，備註放在 `meta`。
2. **底層是 `stage: exploration` 的 View（以及連到它們的 Flow；Flow 本身沒有 `stage`，可以同時連到草圖和正式 View，由 D94 推得）**：
   - 共用畫布、Widget 樹、留言 pin 和 Flow 播放器。
   - ~~**草圖屬於 Partition**〔共識：D64〕：依 D51，每個 View 都屬於一個 Partition，沒指定就屬於 `default`。轉正前可以改；轉正時使用那個 Partition 的 Design System 和字典。~~
   - **草圖屬於應用**〔推得：D64、D475〕：2026-12-19 由 D475 修訂。每個 View 屬於一個應用（D475 (2)），草圖也是。轉正前可以改；轉正時使用那個應用的 Design System 和字典。
     - 每個 View 都屬於一個應用，所以草圖一定有所屬的應用〔推得：D475 (2)〕。
     - 初始化不再建立 `default`，要定的只剩建立草圖時沒有指定應用的預設值，以及 Workspace 還沒有任何應用時怎麼辦，第 2 階段設計應用時定〔待討論〕。
   - **支援 Variant**〔共識：D68〕：同一張草圖的幾種狀態，例如空狀態和錯誤狀態。底層就是 View，成本很低；Variant 用和正式 View 一樣的樹狀結構（D108）。
   - 草圖按鈕宣告 `press` 事件，接上 Flow 就能變成可點的原型（選用）。
3. **Agent 畫法**：
   - `sketch` 接受簡化的樹，ID 由伺服器配發，文字可以直接寫，不需要 i18n key。
   - `update_sketch` 接受 widget-core 的 SourcePatch（add、remove、replace、move、copy、test），在 `WidgetDocument` 上整批原子套用，帶 `expectedRevision`。
   - 正式 View 已改用以 ID 指定 widget 的操作（D445）；`update_sketch` 要不要改用同一組操作，讓草圖和正式 View 的寫法一致，還沒有決定〔待討論〕。
   - 之後要加人工編輯時，畫布產生同樣的 patch，走同一條寫入路徑（第一版依 D9 不做，列入 [backlog](../backlog.md)）。
4. **草圖板**：同一個主題的多張草圖並排顯示，方便比較；屬於哪個主題，由草圖 View 的 `derivedFrom` 反查（D153）。
5. **回饋**：留言 pin，只有開啟和解決兩種狀態。
6. **速度目標**：從 Agent 呼叫到人看到畫面，約 1 秒內。這是效能目標，不是 G 檢查，也不是驗收門檻。
7. **限制**：適合有結構的線框圖，不適合自由手繪；手繪稿可以先用圖片 Asset 放進來。

## 3. 轉正〔共識：D63〕

- **不使用 Proposal**。人用留言告訴自己的 Agent 選哪一版，Agent 在變更集裡呼叫一個原子的轉正操作，在同一個交易裡完成：
  - **就地**把草圖 widget 換成所屬 ~~Partition~~ 應用的 Design System 的 widget（2026-12-19 由 D475 修訂），Widget ID 保留，留言串不會斷；
  - 啟用 i18n 模組時，依 D49 把文字抽成 key，寫進 ~~Partition 的字典~~ 所屬應用的字典（見 [15 i18n](15-i18n.md)）；2026-12-19 由 D475 修訂：一個應用可以用多份字典，抽出的 key 寫進哪一份由 Agent 每次指定，共用和專屬的文字可以分開放〔共識：D549〕；指定了應用沒有用的字典時，整個轉正拒絕〔共識：D579〕；
  - 把 `stage` 改成 `formal`。
- 語意節點和關聯由 Agent 另外在同一個變更集裡建立或調整。
- 草圖板上沒被選中的其他版本，用軟刪除處理（D58），需要時可以在變更集裡復原。要刪哪些由 Agent 在轉正時列出，只刪列出的，和轉正在同一個交易裡完成〔共識：D549〕；清單裡有不能刪的草圖時，整個轉正拒絕〔共識：D579〕。
- 權威來自 merge：merge 時由人審查轉正的結果（D22）。
- 轉正後的 View 必須遵守 G1 的不變式：只能使用所屬 ~~Partition~~ 應用的 Design System 的 widget（見 [13 Design System](13-design-system.md)）（2026-12-19 由 D475 修訂：Partition 改成應用）。

### 3.1 邊界情況〔共識：D94〕

**原則**：沿用 D81。轉正操作只在資料完整性出問題時拒絕；轉正得不完整（例如還留著草圖 widget）只產生診斷，merge 時由 G1 擋下。

**輸入**：Agent 替每個草圖 widget 指定一種處理方式：

| 處理 | Widget ID | 用途 |
| --- | --- | --- |
| 換成一個 Design System widget | 保留 | 最常見的情況 |
| 換成一組 Design System widget（子樹） | 根節點保留原 ID，子節點配新 ID | 一個草圖方塊對應到好幾個元件 |
| 刪除 | 消失 | 草圖上的註記、佔位 |
| 不指定 | 保留，仍然是草圖 widget | 產生 G1 診斷，merge 前要處理 |

**各種情況**：

| 情況 | 處理方式 |
| --- | --- |
| Design System 裡找不到對應的 widget | 先不指定，保留為草圖 widget，產生 G1 診斷。這代表 Design System 有缺口：在同一個變更集上傳新版本補上，或改設計。Agent 可以在那個 widget 上開 Review thread 說明缺口 |
| 只想轉正一部分 | 變更集裡可以分好幾步轉正，中間狀態允許暫時違反 G1，merge 時整個 View 都要轉完。從草圖切一部分變成新的正式 View，第一版不做；需要時，Agent 直接建立正式 View，用 `derivedFrom` 指向草圖 |
| Variant | 就地轉正，Variant 的 ID、名稱和樹狀結構保留；Widget ID 保留，所以 Variant 的覆寫跟著保留；新 widget 沒有的屬性列為診斷。Variant 的對應可以在同一次轉正呼叫裡一起提供 |
| Flow | View 的 ID 不變，Flow 的步驟自動指向轉正後的 View。轉場由 `(widgetId, event)` 觸發，事件名稱可能不同，轉正呼叫可以帶事件對應；對不上的列為診斷 |
| Flow 同時連到草圖和正式 View | 允許，這是探索時的正常狀態；G2 檢查範圍內的 Flow 只能連到正式 View（見 [01](../01-lifecycle.md) §3） |
| 被刪除的 widget 上的留言串 | 留言串保留，錨點顯示「widget 已移除」，在 View 層級看得到（比照 [27](../cross-cutting/27-review.md) §4 第 7 點） |
| 草圖的留言串 | 變更集轉正了某張草圖時，那張草圖上還開著的留言串擋 merge，迫使人在轉正前處理掉；只修改草圖、沒有轉正的變更集不受影響（見 27 §3） |
| 抽出的 key 已經存在 | 字典裡的文字（以預設 Locale 比對）相同時重用那個 key；不同時**拒絕整個轉正操作**並列出所有衝突，避免改到其他 View 的文案。Agent 改用別的 key，或明確選擇沿用字典裡既有的文字 |
| ~~Partition~~ 應用沒有指定 Design System | 拒絕，因為沒有可以對應的 widget。可以在同一個變更集裡先替 ~~Partition~~ 應用指定 Design System，再轉正（2026-12-19 由 D475 修訂：Partition 改成應用）。有指定但目前的版本沒通過 G1 的可用條件時，照 D81 只產生診斷 |
| 另一個變更集也在改同一張草圖 | 不需要新規則：提早提示會先警告（[23](../cross-cutting/23-git-team-server.md) §4）；先 merge 的成功，後一個在同步時列出衝突，重新撰寫。被轉正操作軟刪除的其他草圖版本照 D58 處理 |

**第一版不做**：退回草圖（把正式 View 改回 `exploration`）。需要大改時，開新的草圖，用 `derivedFrom` 指向原本的 View。

## 4. 問題紀錄

1. ~~**轉正的 edge case**（open-questions C6）~~：見 §3.1（D94）。
