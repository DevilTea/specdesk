# 規格的 JSON 格式（只列驗算用得到的部分）

一份規格是陣列 `batch`，每一項是 `{ kind, data }`。文字裡沒寫到的欄位可以忽略。

## `kind: "noun"`
`{ key, type, initial?, outside?, definedBy? }`
- `type`：
  - `{ type: "integer", min?, max? }`：`min`、`max` 是字串，例如 `"0"`。
  - `{ type: "boolean" }`、`{ type: "enum", values: [...] }`、`{ type: "text" }`、`{ type: "duration" }`、`{ type: "instant" }`。
  - `{ type: "ref", list: "<清單名詞的 key>" }`：值是那份清單某一筆的識別欄位的值。
  - `{ type: "list", identity?: "<欄位>", ordered?: true, maxItems?, fields: { <欄位>: <型別> } }`。
  - `{ noun: "<另一個名詞的 key>" }`：型別和它相同。
  - 任何型別都可以加 `optional: true`：可以沒有值。
- `initial`：整數寫字串（`"3"`），布林寫 `true`，enum 和 text 寫字串，期間寫 `"PT30M"`，清單寫陣列（每一筆是物件，欄位照同樣的寫法），沒有值寫 `null`。
- `initial` 是時間點時寫 ISO 字串（`"2026-12-31T00:00:00Z"`）。
- `outside`：`"fixed"`、`"free"`、`"increasing"`。
- `definedBy`：`{ formula: "<公式的 key>" }` 或 `{ predicate: "<Predicate 的 key>" }`。

## `kind: "operation"`
`{ key, params: [名詞的 key...], outcomes: [...] }`，結果是
`{ key, kind: "success" | "failure", source?: "environment", changes: [名詞], events?: [{ lifecycleId, event, whenUnavailable? }], creates?: "<Lifecycle 的 key>", choices?: [{ noun, fresh?: true }] }`。

## `kind: "lifecycle"`
`{ key, initial: "<狀態>", states: { <狀態>: { on?: { <事件>: "<下一個狀態>" }, type?: "final" } } }`

## `kind: "rule"`
`{ anchors?: [...], expression?: { predicates?, formulas?, effects?, claims? }, decisionTable? }`
- `expression.predicates[key] = { predicate: <運算式> }`、`formulas[key] = { expression: <運算式> }`。它們的 key 在整份規格共用。
- 錨點：
  - 條件：`{ operationId, kind: "condition" | "permission", outcome, predicate: "<Predicate 的 key>" }`。Predicate 不成立時給出 `outcome`。
  - 決策表當條件：`{ operationId, kind: "condition" }`，沒有 `outcome` 和 `predicate`，用同一條 Rule 的 `decisionTable`。
  - `{ operationId, kind: "effect", outcome }`：用同一條 Rule 的 `expression.effects` 裡 `outcome` 相同的那幾筆。
  - `{ operationId, kind: "choice", outcome, predicate }`：挑的值要符合的限制。
  - `{ operationId, kind: "mustRun", within?, outcome?, each?: [參數] }`。
  - 環境事件的條件：`{ lifecycleId, event, kind: "condition", predicate }`。同一個事件有好幾個時都要成立。
- `effects`：`[{ outcome, set: { <名詞>: <運算式> 或 <改清單> } }]`。
  - 改清單：`{ edit: { remove?: { as, where }, change?: { as, where, set: { <欄位>: <運算式> } }, add?: [<運算式>...] } }`。都讀操作之前的值；先移除、再改、再新增；`where` 省略是全部。
- `decisionTable`：`{ key, inputs: [名詞、公式或 Predicate 的 key], rules: [{ when: { <輸入>: <格子> }, then: { result: "<結果的 key>" } }] }`。一列的格子全部符合才算選到；沒寫的輸入不管是什麼。格子是布林、字串（整數也寫字串）、區間 `{ gt?|gte?, lt?|lte? }`（端點是字串），或它們的陣列（符合任何一個）。
- `claims[key]`：`{ kind, for?: [名詞], assume?, when?, assert?, after?, until?, never? }`，欄位的意思見 semantics.md §2；條件都是運算式。

## 運算式
- `{ literal: { type, value } }`：整數的 `value` 是字串，布林是 `true`／`false`，期間是 `"PT1H"`，時間點是 ISO 字串。`{ absent: true }` 是沒有值。
- `{ noun }`、`{ formula }`、`{ predicate }`：值都是 key。
- `{ field, of }`：代號 `of` 那一筆的欄位。`{ record: { <欄位>: <運算式> } }`：一筆資料。
- `{ state: { lifecycleId }, in: [狀態...] }`。
- `{ happens: { operationId, outcome?, with?: { <名詞>: <運算式> } } }`。
- `{ op, args: [...] }`：`all`、`any`、`not`、`eq`、`neq`、`lt`、`lte`、`gt`、`gte`、`add`、`sub`、`isPresent`。
- `{ op: "if", condition: <運算式>, then: <運算式>, else: <運算式> }`。
- 對清單逐筆：`{ op: "exists" | "forall" | "count" | "sum", list: "<清單名詞>", as: "<代號>", where?, holds?, of? }`。`exists`、`forall` 用 `holds`（`exists` 省略 `holds` 是有沒有任何一筆），`sum` 用 `of`。
- 沒有值拿去比較或計算是求不出值；`isPresent` 可以問。期間最大單位是天（`P1D` 是 24 小時）。

## 呼叫驗算（這次新增的部分）
- `truth(batch, claimKey, options, range)` 的 `range.size` 可以是數字（每份清單都一樣），也可以是物件 `{ "<清單名詞>": 筆數 }`（各自的筆數；沒列到的用物件裡最小的值）。
- `range.tickSeconds` 照舊是一格幾秒。時間點的候選值（§5.1）和起點（§5.2）由驗算自己照文字推，不從外面給。
- `replay(batch, claimKey, options, cex, { tickSeconds, only })`：`only` 是 `{ operations: [...], nouns: [...] }`，只放這些操作（和它們的保證）；省略是全部。
- 反例裡的時間點（起始值、參數、挑的值）一律寫成從 1970-01-01T00:00:00Z 起算的秒數（數字）。`cex.start.now` 是一開始的現在，也是同一種數字；省略當成 0。
- 反例裡照名字處理的整數（§5.1），值是任意不重複的整數。

## 主體（第三版新增）
- 名詞和 `lifecycle` 的 `data` 多一個可省略的 `per`：`{ lifecycleId: "<Lifecycle 的 key>" }`、`{ noun: "<名詞的 key>" }` 或 `"system"`。意思見 semantics.md §1.1。Lifecycle 的 `per` 可以指到另一份 Lifecycle，最多一層（指到的那一份自己沒有寫 `per`，或寫 `{ noun }`）。
- `mustRun` 的 `each` 除了參數，還可以有 `{ lifecycleId: "<Lifecycle 的 key>" }`。
- `truth(batch, claimKey, options, range)` 的 `range` 多兩個可省略的欄位：
  - `subjects`：每一種主體最多幾個，預設 1。沒有 `creates` 的主體，一開始有幾個都是真的可能，所以要試 1 個到 `subjects` 個，全部成立才成立，任何一種有確定的反例就不成立；有 `creates` 的最多建立到 `subjects` 個。
  - `max`：`{ "<整數名詞>": 最大值 }`、`min`：同樣的寫法。超出的走法照 §5.1 的規則處理。
- 該寫 `per` 而沒寫時，`truth` 回 `{ verdict: "undeclared", missing: ["<名詞>", ...] }`。先少放資料那一段（§6）不用做。
- 反例的寫法：
  - 主體編號：主張說的那一個是 `1`，其他的是 `2`、`3`…。同一種主體的編號各自算。`{ noun }` 的主體用那個名詞的值認，不用編號。
  - `cex.start.nouns`：`"cnt"` 是第 1 個主體（或整個系統）的，`"cnt#2"` 是第 2 個的；`{ noun }` 主體的寫 `"cnt#=<值>"`。沒有 `creates` 的主體才需要；省略的照文字的規則推。`cex.start.subjects`：`{ "<Lifecycle 的 key>": 個數 }`，沒有 `creates` 的主體一開始有幾個，預設 1。
  - 呼叫的步驟多一個 `who: { "<主體那一種的 Lifecycle 的 key>": 編號 }`。建立的操作寫新的那一個的編號。環境事件和 `change` 的步驟多一個 `subject: 編號`（省略是 1）。
