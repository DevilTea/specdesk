# Merifold：投影的行為對齊

契約：[#112](https://github.com/DevilTea/deviltea-labs/issues/112) 第 2 項，依 2026-12-02 縮小後的範圍（見 `research/specdesk-lifecycle-spike/README.md`）。這是既有 R3 diff 契約的一般性缺陷：新增成員是最常見的 composition 修改，而在這次修改之前，它一律得到 `unaligned snapshot-shape`。摺疊、在路徑中隱藏事件和 refinement 檢查留在整合層。

## 契約

`compareBehavior` 和 `analyzeTestPlanImpact` 接受 `alignment: 'exact' | 'project'`（預設 `exact`，行為和成本不變）。兩者的結果現在都帶有 `alignment`。使用 `project` 時：

- **對齊。** 根 ID 和 kind 必須相同，而且 before 的快照結構必須包含在 after 的結構裡：在任何深度，before 的每個 key 都存在，種類（字串葉節點或物件）也相同。被拿掉或改變結構的路徑是 `snapshot-shape`。這條規則適用於兩種投影，所以 witness 快照的格式一定正確。使用 `projection: 'observables'` 時，before 的根至少要有一個 export。和 exact 對齊不同，export 集合可以不同：新增的 export 會隱藏，移除的算差異。
- **投影。** 每個 after 的觀察都對應到 before 的詞彙：
  - 快照限制在 before 的結構；
  - 可用事件和公開 signal 只留下 before 的根宣告過的名稱，保留順序和次數；
  - observable 是 after 裡仍然存在的 before export；
  - dead end 表示沒有任何 before 宣告的事件可用。

  所以移除的事件、signal 和 export 會出現在差異裡，新增的會隱藏。`interfaces` 仍然列出新增的部分。
- **探索。** 在完整的 before、after 快照上做成對 BFS，使用 before 的公開事件。before 快照到 after 快照之間沒有函數關係，所以兩邊都要追蹤，也不使用分割範圍。只能經由新增事件到達的行為不在投影裡。那是保守擴充（conservative extension）的問題，不是 weak bisimulation 或 refinement。
- **影響分析。** 用完整的 after 快照重播先前的計畫，和投影後的實際觀察比較。計畫的預期不變。移除的宣告事件仍然回報 `event-removed`。
- **上限。** 投影的 work 計入共用的帳本。每個上限都回傳 `incomplete`，附上一般的部分計數。

## 驗證

- `model-diff-projection.unit.test.ts` 新增 13 個測試，涵蓋：
  - exact 仍然是預設；
  - 獨立的新增成員比較結果是 `same`，包括也會驅動它的既有事件和它新的 signal；
  - 新增成員擋住既有事件時，精確的最短投影 witness；
  - 藏在同一個 before 快照後面的 after 狀態：一個擋住第三次 `open` 的計數器成員，只用 before 快照當 key 的 BFS 會漏掉；
  - 移除的事件、signal 和 export 回報成差異，以及投影後的 dead end；
  - 巢狀的新增成員、被拿掉的路徑、葉節點和 composition 互換結構，以及根 ID 不符；
  - 結構相同時，結果和 exact 相同；
  - composition 搭配 `projection: 'observables'`：強制結構包含、隱藏新增的 export、移除的 export 算差異，before 的 export 不能是空的；
  - 拒絕未知的 alignment；
  - 計畫影響分析回報精確的投影 `actual` 和 `event-removed`；
  - 每個比較小的 work 上限都回傳 `incomplete`，完整上限時精確重播，另外測快照和轉移的上限。
- fast-check 性質（seed 20261203，150 次）：任意隨機的 FSM 核心，加上任意使用全新事件的獨立額外成員，投影的結果都是 `same`，影響分析也讓 `includeDisabled` 計畫的每個案例都不變。
- 在 C3 fixture（`fixtures/specdesk-lifecycle/member-*.json`）上的 SpecDesk 驗收：

  | 查詢 | 基準 | `alignment: 'project'` |
  | --- | --- | --- |
  | `compareBehavior` | `unaligned snapshot-shape` | `same` |
  | 影響分析 | 68 個沒有分析 | `complete`，68 個不變 |

  新增的 claim 成員只在它的新事件觸發之後才擋住 merge，所以舊字母表上的行為不變。
- Merifold 測試 348/348；workspace 的單元測試 470 個通過（本機排除只能在 macOS 跑的 `scripts/release-ci` 路徑測試）；`model-diff.ts` 的覆蓋率 statements 98.87%、branches 96.03%；打包後的使用端契約通過。
- 對 `model-diff.ts` 跑 Stryker：這個分支 84.62%，main 84.56%。killed 的 mutant 多了 79 個，新的存活者有 14 個，分別是預算計費、恆等檢視的捷徑，以及投影模式保守地不使用分割範圍的選擇。
- 獨立 review 的 fuzzing（PR #115）拿這份實作和只用公開圖 API 寫的暴力成對 BFS oracle 比較。隨機語料涵蓋巢狀新增、閘門、雙向的路由、final 契約、signal 撞名，以及移除或新增的名稱。4,577 組裡，狀態、witness 事件、欄位和影響分析的計數全部一致。exact 模式的輸出（包括統計）和 main 逐行相同。
