# Merifold：以事件 effect 為單位的測試計畫覆蓋

契約：[#112](https://github.com/DevilTea/deviltea-labs/issues/112) 第 4 項，依 2026-12-02 縮小後的範圍（見 `research/specdesk-lifecycle-spike/README.md`）。這一項由 Merifold 負責，因為它擴充既有的產生器。在 merifold 外面算出來的計畫不能傳給 `analyzeTestPlanImpact`，它只接受真正的計畫。

## 契約

`generateTestPlan(definition, { coverage: { kind: 'effects' } })` 用和 global 覆蓋相同的 BFS 和 UTF-16 事件順序，探索已驗證的根圖。每個不同的事件 effect 產生一個案例。

- **Effect。** effect 是公開事件，加上每個直接成員事前和事後的狀態；這裡的成員指接收到這個事件，或狀態在 macrostep 的來源和目標快照之間不同的成員。路由造成的淨改變算在內，自我迴圈也算。在一個 macrostep 內改變又變回來的成員，在 step 層級觀察不到，所以不算。成員狀態是 FSM 的狀態，或巢狀 composition 的快照。FSM 根的 effect 是事件加上根狀態的來源和目標。
- **路徑。** effect 依 BFS 順序第一次出現的位置就是最短路徑，平手時依字典序決定。
- **初始案例。** 沒有初始的空案例。
- **負向探測。** 有 `includeDisabled` 時，每個不可用的事件和接收它的成員的目前狀態各產生一個終端探測。
- **壓縮。** `compact` 會丟掉路徑是另一個案例的嚴格前綴的合法案例。和 global 壓縮一樣，探測的合法前綴也算。探測一律保留。每個案例的路徑都是它來源項目的 BFS 樹路徑加上一個事件，所以只需要兩件事：標記每個案例的來源路徑，再丟掉邊是某個被標記項目的樹邊的合法案例。work 是線性的，而且會計費。
- **回報。**
  - 計畫回報單一的 `global` 範圍，使用全域的分母。
  - `planned` 計算保留案例每一步裡不重複的狀態、邊和探測，意思和其他 kind 相同。部分的計畫也保有這個性質。
  - 步驟的 key 在候選案例發布之前就收集好，所以因為預算停下時，不會留下只有一部分的案例。
  - `statistics.generatedCases` 是壓縮前的 effect 數（加上探測）。
- **不變的部分。** Config、schema、runtime、其他覆蓋 kind 和計畫的格式版本（2）都不變。

effect 的定義是量測之後選的。在 SpecDesk 的 change-set fixture 上，spike 只看接收者的定義和這裡「接收者或有改變的成員」的定義都得到 52；這個 fixture 沒有路由。有路由時，「接收者或有改變的成員」的定義還能分辨同一個事件因路由而不同的結果。

## 驗證

- `model-test-plan-effects.unit.test.ts` 新增 11 個測試，涵蓋：
  - 有自我迴圈的 FSM 和有路由的 composition 的精確案例路徑；
  - 巢狀 composition 成員以整個成員快照為 key；
  - 路由在一個 macrostep 內改變成員又變回來時，以淨改變為 key；
  - 探測，FSM 根和 composition 根都和 oracle 比對；
  - 壓縮，包括只被探測前綴涵蓋的合法案例，以及線性、有計費的壓縮 work（在 200 步的鏈上，每個被標記的項目剛好 1 個單位）；
  - 用公開 API 獨立重播來檢查 `planned`，包括完整的計畫，以及在幾個不同的 `maxCases`、`maxSnapshots`、`maxTransitions` 值停下的部分計畫；
  - 每個比較小的 work 上限都回傳 `incomplete`，在剛好的上限時重播結果相同；
  - 拒絕空的模型和未知的 kind；
  - 影響分析接受這種計畫。
- 獨立的 oracle：用公開的圖 API 做 BFS，再為每個特徵選最短路徑，平手時依字典序。它在有路由的 fixture 和 SpecDesk 的 fixture 上結果一致。兩個 fast-check 性質都用 seed 20261203，各跑 200 次：一個用隨機的 FSM，一個用有選用路由和巢狀成員的隨機 composition（有探測和沒有探測都跑），後者也檢查壓縮計畫的 `planned`。
- 獨立 review 的 fuzzing（PR #116）拿這份實作和只用公開 API 的暴力 oracle 比較。跑了 4,608 個有巢狀成員和路由的隨機合法模型，每種旗標組合都跑，另外跑了 42,656 種部分上限的設定。案例路徑、`generatedCases`、`planned` 和分母全部一致，global 和 groups 的輸出和 main 逐 byte 相同。review 也發現壓縮是三次方而且沒有計費。現在壓縮改成標記樹路徑：在 1,500 步的鏈上從 31 秒降到 0.4 秒，增加的 work 等於鏈的長度。
- SpecDesk 的驗收（`fixtures/specdesk-lifecycle/rename-before.json`）：

  | 計畫 | 案例數 |
  | --- | --- |
  | Global、compact | 160 |
  | Effects | 52（最長路徑 10） |
  | Effects、compact | 40 |

  52 個案例的 effects 計畫約 159 KB 的 JSON，global 是 468 KB。它保留的案例走過 187 條根邊裡的 54 條。
- Merifold 測試：rebase 到 #114 和 #115 之後 373/373。打包後的使用端契約包含一份 effects 計畫，型別契約拒絕在 effects 覆蓋上使用 `pairs`。
- 對 `model-test-plan.ts` 跑 Stryker：這個分支 86.92%，main 85.13%。
