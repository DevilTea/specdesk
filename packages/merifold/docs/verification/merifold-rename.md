# Merifold：明確的詞法重新命名

契約：[#112](https://github.com/DevilTea/deviltea-labs/issues/112) 第 1 項，依 2026-12-02 縮小後的範圍（見 `research/specdesk-lifecycle-spike/README.md`）。這一項由 Merifold 負責，因為引用的位置是 merifold 的 Config 語法。使用端自己複製一份的話，語法擴充時會悄悄漏掉新的引用種類。行為比較不需要新選項：先重新命名舊的 Config，再比較。

## 契約

`renameConfig(input, renames, options?)` 是純粹的轉換。它不建立 Definition，不驗證行為，也不改變任何 Config、schema、排程器、runtime 或 diff 的語意。

1. 用共用的 `validation` 上限（`maxWork`、`maxDataNodes`、`maxDepth`）編譯輸入。編譯器的診斷原樣回傳。
2. 用編譯器的資料快照擷取 renames。只接受自有、可列舉的純 JSON；每個節點都計費，上限是 `maxDataNodes`。accessor 和繼承的欄位在讀任何欄位之前就會被拒絕。每個宣告的名稱集合只建立和計費一次。下列情況會拒絕重新命名（`INVALID_RENAME`）：
   - 格式錯誤；
   - `path` 沒有指到宣告的模型（根是 `[]`；巢狀的模型是 `["defs", key, …]`）；
   - 那種模型沒有這個 kind（`state` 需要 FSM，`member` 需要 composition）；
   - `from` 不存在，或被重新命名兩次；
   - 同一個宣告、同一個 kind 的兩個名稱變得相同。每個撞名的項目各回報一次。
3. 所有重新命名都從原本的名稱同時套用，所以可以互換。
4. 用一趟線性的走訪改寫，計費量是編譯後的資料節點數。這一趟涵蓋被重新命名的宣告，以及直接成員在詞法上解析到它的每個 composition。它重用編譯時的成員解析結果，所以被遮蔽、key 相同的宣告不受影響。每個命名空間各自獨立：重新命名子層的事件，絕對不會改到父層同名的公開事件。
5. 把結果重新編譯成凍結的快照。重新編譯只會因為用完共用預算而失敗。

| 被重新命名的名稱 | 改寫的引用 |
| --- | --- |
| FSM 狀態 | 狀態 key、`initial`、`on` 的目標、emits 的 `source`、`target`、predicate 的 `is`（自己的，或父層經由 `member` 的） |
| event | FSM 的 `on` key、emits 的 `event`、composition 的 `events` key、transition assertion 的 `event`、predicate 的 `event`；父層 `events`、`routes` 的目的地 |
| signal | `emits` 的 key、transition predicate 的 `signal`；父層的 `routes.from` 和 `emits` 選擇器 |
| observable | `observables` 的 key、predicate 的 `name`（自己的 assertion，或父層經由 `member` 的） |
| member | `members` 的 key、`events`、`routes`、`emits` 的成員欄位、`finalMembers`、predicate 的 `member`（包括 `unchanged`、`final`、`deadEnd`） |

未知的 metadata 欄位（例如 `title`、`transient`）和 assertion 的 key 照原樣複製。`changes` 依走訪順序列出每個改寫的 key 或值在回傳的 Config 裡的路徑。JavaScript 把看起來像整數的 key 排在前面，所以 key 的位置只在其他 key 之間保持不變。

## 驗證

- `model-rename.unit.test.ts` 新增 14 個測試，涵蓋：
  - FSM 和巢狀 composition 每一種 kind 的重新命名，比對完整的輸出和 `changes`，包括 `implies`、`not` predicate 和各種成員欄位的寫法；
  - 命名空間分離、詞法遮蔽、同時互換，以及 `__proto__` 當自有 key；
  - 沒有作用的重新命名，以及每一條拒絕路徑的確切代碼、路徑和訊息；
  - accessor、繼承的和過大的 rename 資料；
  - 三方撞名；
  - 編譯器錯誤優先；
  - 輸入不被修改，輸出是凍結的；
  - 低於量到的最小值的每個 work 上限都回傳 `incomplete`、沒有部分結果，以及每個項目的計費。
- 獨立的完整性 oracle。它從原始 Config 列舉每個宣告裡每一種 kind 的所有宣告名稱，全部重新命名成不重複的名稱，檢查結果能合法 define，而且反向重新命名能精確還原。它在四個 SpecDesk fixture 上執行，也在一個巢狀 Config 上執行，這個 Config 有外層範圍的成員解析、遮蔽外層的本地宣告、父層引用的巢狀公開名稱、路由、final signal，以及自己的 `observable`、`final`、`deadEnd` predicate。
- fast-check 性質（seed 20261202，300 次），用有特殊 key 的隨機 FSM，和獨立產生的邊清單比較。它涵蓋任意的單射狀態重新命名（全新的名稱和排列），檢查每條邊和 `initial` 都正確對應，而且反向重新命名能還原內容。
- 在 C2 fixture（`fixtures/specdesk-lifecycle/rename-*.json`）上的 SpecDesk 驗收。基準的 `compareBehavior` 回傳 `different`，測試計畫影響分析 160 個案例裡有 22 個改變。用 `renameConfig` 重新命名一個狀態之後，結果是 `same`，影響分析 160 個不變、0 個改變、0 個沒有分析。
- Merifold 測試：349/349。對 `model-rename.ts` 跑 Stryker：97.86%（320 個 killed，7 個存活）。存活的都是等價 mutant，例如：
  - 多餘的陣列 guard；
  - 一開始的資料節點計費，最小 work 的搜尋會吸收掉；
  - `{ final: true }` 選擇器的分支，兩條路徑都原樣回傳它；
  - 重新丟出非預算錯誤的地方，這種錯誤不會發生。
