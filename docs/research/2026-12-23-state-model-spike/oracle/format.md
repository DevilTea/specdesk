# 規格的 JSON 格式（只列驗算用得到的部分）

一份規格是陣列 `batch`，每一項是 `{ kind, data }`。

**沒寫到的欄位一律沒有查完，不會忽略**：只認得這份文件和 `known.mjs` 列出來的寫法，遇到別的就回 `unfinished`，`reason` 寫是哪一種、在哪裡，例如「沒有做的設定：x 的型別 instant 的 min」「沒有做的運算：mul」。`replay` 也一樣，回 `{ ok: false, why }`。
- 型別、運算式、決策表、主張：只看和主張有關的。無關的地方看不懂，不影響。
- 操作、結果、錨點、Lifecycle、effect 的骨架和資源的 `kind`：這些決定誰和主張有關，所以有一個看不懂，整份都沒有查完。
- `id`、`key`、`title`、`description` 不影響結論，寫了沒關係。
- 沒有做的例如：`duration`、`instant` 的 `min`／`max`，欄位的 `onlyIf`，`record` 名詞，清單裡的清單，`money`、`uuid`，小數的加減和加總，不是寫死的集合（存下來的、清單的集合欄位、`union`、`intersect`，`in` 的選項有名詞），`mul`、`matches`，決策表的 `guards` 和 `unique` 以外的 `hitPolicy`。

**輸入要合法**：驗算只檢查下面「主體」列的那幾種寫錯（`invalid`）和少寫的 `per`（`undeclared`）。其他的寫錯，例如指到不存在的 `key`、型別對不起來、`creates` 用在寫了 `"system"` 或 `{ lifecycleId }` 的 Lifecycle、同一個操作的一個結果建立一種主體、另一個結果又改到同一種主體，前提是呼叫的人已經擋掉，結果沒有定義，不能拿來比對。

## `kind: "noun"`
`{ key, type, initial?, outside?, definedBy? }`
- `type`：
  - `{ type: "integer", min?, max? }`：`min`、`max` 是字串，例如 `"0"`。
  - `{ type: "boolean" }`、`{ type: "enum", values: [...] }`、`{ type: "text" }`、`{ type: "duration" }`、`{ type: "instant" }`。
  - `text` 可以加 `pattern`（`"[A-Z]{3}"`，語法照 `packages/bedrock/docs/expression/wire-format.md`「文字的樣式」）、`maxLength`（數字或數字的字串，算 Unicode 碼位）。值有幾個照 17 章 §1.1 算；看不懂的樣式算不出來，和主張有關的地方用到它（沒有地方讀的參數不算）時回 `unfinished`，已經找得到的反例也不回。和主張有關的地方拿文字、`enum`、`boolean` 比先後（`lt`、`lte`、`gt`、`gte`、決策表的區間）時也一律回 `unfinished`。金額這些沒有做的型別，和大到 JavaScript 分不出來的整數（超過 2^53 − 1），和主張有關時同樣回 `unfinished`，原因寫是哪一個。整數可以加 `unit`，只影響型別檢查，這裡不看。
  - `{ type: "decimal", scale, min?, max? }`：只做比較、存入、參數、不是 `fresh` 的挑值、起始值和清單的欄位；5 和整數的 5 是同一個值（D587）。有加減或加總、用 `fresh` 挑小數、小數當識別欄位或指出主體、決策表的輸入是小數、寫了 `unit`，和主張有關時照沒有做的型別回 `unfinished`。
  - 產品沒有 `uuid` 型別，這裡也不認得；編號寫成帶 `pattern` 的 `text`。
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
`{ key, kind: "success" | "failure", source?: "environment", changes: [名詞], events?: [{ lifecycleId, event, whenUnavailable? }], creates?: "<Lifecycle 的 key>", whenExists?: "<結果的 key>", choices?: [{ noun, fresh?: true }] }`。
- `whenUnavailable` 和 `whenExists` 都是同一個操作的失敗結果的 `key`，意思見 semantics.md §1.4 第 2、3 點。`whenExists` 和 `creates` 並排，寫在建立主體的那個結果上。
- `choices` 的每一項都是物件；同一個名詞不會同時是這個操作的 `params` 和 `choices`。

## `kind: "lifecycle"`
`{ key, initial: "<狀態>", states: { <狀態>: { on?: { <事件>: "<下一個狀態>" }, type?: "final" } } }`

合成的寫 `{ key, per?, kind: "composition", defs, members, events, routes?, emits?, finalMembers? }`，欄位和 `bedrock/lifecycle` 的 Config 相同（`packages/bedrock/docs/lifecycle/README.md`「Composition」），`defs` 裡的單一狀態圖可以帶 `emits`。`lifecycle.mjs` 把走得到的每一個快照各當成一個狀態，攤平成一張單一的狀態圖：
- 操作的 `events`、環境事件只能是根的公開事件。
- 衝突、必要的投遞不可用、停不下來，不管主張有沒有用到，都是 `invalid`；`problems` 那一項是 `{ operation: null, outcome: null, lifecycle, problem: "lifecycle_invalid", reason }`。
- 走得到的快照超過 20,000 個時是 `unfinished`，`complete: false`。
- 條件、權限和當條件的決策表讀了這個操作送得到的 member，或讀了它 `creates` 建立的那一份，是 `invalid`，`problem` 是 `condition_reads_changed`（17 章 §8.1）。單一狀態圖不檢查這一項，前提是呼叫的人已經擋掉。

## `kind: "rule"`
`{ anchors?: [...], expression?: { predicates?, formulas?, effects?, claims? }, decisionTable? }`
- `expression.predicates[key] = { predicate: <運算式> }`、`formulas[key] = { expression: <運算式> }`。它們的 key 在整份規格共用。
- 錨點：
  - 條件：`{ operationId, kind: "condition" | "permission", outcome, predicate: "<Predicate 的 key>" }`。Predicate 不成立時給出 `outcome`。`predicate` 可以省略，是只有文字的條件：每一次都可能通過，也可能不通過，不通過時給出 `outcome`（semantics.md §1.5）。
  - 決策表當條件：`{ operationId, kind: "condition" }`，沒有 `outcome` 和 `predicate`，用同一條 Rule 的 `decisionTable`。
  - `{ operationId, kind: "effect", outcome }`：用同一條 Rule 的 `expression.effects` 裡 `outcome` 相同的那幾筆。同一個結果可以有好幾條，改到同一個名詞時照 17 章 §1.4 第 6 點合併（D570 (2)）；一個整份換掉、另一個逐筆改，或兩個都往 `ordered` 的清單新增，是 `invalid`（下面的 `effects_clash`）。改到的名詞和主張無關時，算出來不同也不影響那一步確不確定（§6：不相關的名詞，算它的 `effect` 也不算）。
  - `{ operationId, kind: "choice", outcome, predicate }`：挑的值要符合的限制。
  - `{ operationId, kind: "mustRun", within?, outcome?, each?: [參數] }`。
  - 環境事件的條件：`{ lifecycleId, event, kind: "condition", predicate? }`。同一個事件有好幾個時都要成立。`predicate` 可以省略，是只有文字的條件：可能成立，也可能不成立（semantics.md §1.3、§1.5）。有操作觸發的事件不看這種條件。
- `effects`：`[{ outcome, set: { <名詞>: <運算式> 或 <改清單> } }]`。
  - 改清單：`{ edit: { remove?: { as, where }, change?: { as, where, set: { <欄位>: <運算式> } }, add?: [<運算式>...] } }`。都讀操作之前的值；先移除、再改、再新增；`where` 省略是全部。
- `decisionTable`：`{ key, inputs: [名詞、公式或 Predicate 的 key], rules: [{ when: { <輸入>: <格子> }, then: { result: "<結果的 key>" } }] }`。一列的格子全部符合才算選到；沒寫的輸入不管是什麼。格子是布林、字串（整數也寫字串）、區間 `{ gt?|gte?, lt?|lte? }`（端點是字串），或它們的陣列（符合任何一個）。
- `claims[key]`：`{ kind, for?: [名詞], assume?, when?, assert?, after?, until?, never? }`，欄位的意思見 semantics.md §2；條件都是運算式。

## 運算式
- `{ literal: { type, value } }`：整數的 `value` 是字串，布林是 `true`／`false`，期間是 `"PT1H"`，時間點是 ISO 字串。`{ absent: true }` 是沒有值。
- `{ noun }`、`{ formula }`、`{ predicate }`：值都是 key。
- `{ field, of }`：代號 `of` 那一筆的欄位。`{ record: { <欄位>: <運算式> } }`：一筆資料。
- `{ state: { lifecycleId, member? }, in: [狀態...] }`。合成的一定要寫 `member`：從根往下到那張狀態圖的路徑，寫成 `"outer.inner"` 或 `["outer", "inner"]`。
- `{ happens: { operationId, outcome?, with?: { <名詞>: <運算式> } } }`。
- `{ op, args: [...] }`：`all`、`any`、`not`、`eq`、`neq`、`lt`、`lte`、`gt`、`gte`、`add`、`sub`、`isPresent`。
- 寫死的集合：`{ op: 'contains', args: [{ literal: { type: 'set', of?: 'text' | 'integer', values: [...] } }, x] }`（沒寫 `of` 是 enum，可以是空的），`{ op: 'in', args: [x, [<固定的值>...]] }`（整數、enum，至少一個；不收文字，11 章 D484）。讀進來時換成一個一個比。`x` 沒有值時求不出值，空的集合也是。`x` 和集合的值型別或單位不合（例如文字配整數的集合）是型別錯誤的規格，回沒有查完。
- `{ op: "if", condition: <運算式>, then: <運算式>, else: <運算式> }`。
- 對清單逐筆：`{ op: "exists" | "forall" | "count" | "sum", list: "<清單名詞>", as: "<代號>", where?, holds?, of? }`。`exists`、`forall` 用 `holds`（`exists` 省略 `holds` 是有沒有任何一筆），`sum` 用 `of`。
- 沒有值拿去比較或計算是求不出值；`isPresent` 可以問。期間最大單位是天（`P1D` 是 24 小時）。

## 呼叫驗算（這次新增的部分）
- **`truth(batch, claimKey, options, range)` 的 `range` 整個可以不給**，每一項沒給時照 17 章自己決定，用了多少寫在結果的 `chosen` 和 `tickSeconds`：

  | 沒給的 | 怎麼決定 | 給得太緊時 |
  | --- | --- | --- |
  | `only` | 只放和主張有關的操作和名詞（§6）。寫 `only: "all"` 才是整份都放 | 整份都放、而且有步驟被無關的清單或數擋下來過，不說成立 |
  | `max`、`min` | 「和它比的最大（最小）的數」加減 2；一次不只加一時，2 換成一次最多會加的數的兩倍；起始值更大時從起始值算（§5.1）。操作會直接設成的數也要放得下（D571 (4)），包括設成別的數算出來的（`n := m + 8` 時照 `m` 自己的上限算），而且從那個數再加、再減一次也要放得下：設成 10、有操作加一時至少到 11。和 `fixed`、`free`、參數、挑的值比時，用試過的最大的。比較有主張、操作的條件、決策表的格子和 effect 裡的。先存進別的名詞再比的，換算回來。只給會自己加減、沒有封頂、型別那一邊也沒有上下限的整數；只會設成某個數的不用上限 | 真的擋下來過，就不說成立：「上限給得太小：used 最多只看到 5，至少要 54」。已經找到的反例照回 |
  | `size` | 每份清單先 2 筆，而且至少比起始清單多出一次操作最多會加的筆數（D571 (4)；文字只寫「先都試 N 筆」，2 是這裡取的）。再加一次就到得了 `maxItems` 時，直接放 `maxItems` 筆（D584 (4)）。§5.1「筆數怎麼選」的三種情況一次只把一份清單加一筆再問，最多加 5 次；`reachability` 走不到時從每份的最少筆數（起始加上一次最多會加的）開始；`recoverability` 走不回去時只從原本的筆數往上加（D586 (1)） | 比最少筆數還小時自動提高到最少筆數，實際用的寫在 `chosen.size`；其他照「碰得到門檻才算數」 |
  | `subjects` | 先放 1 個。沒有查完、而且別的主體有關係時放 2 個，再放 3 個。存著 `ref` 的那種主體只有 3 個以內時，也往上加到全部放進來（D573 (2)）。說成立、而個數還是限定時，不到 3 個的再多放一個找一次反例（D585 (1)）：不成立或沒有查完就照那個結論，仍然成立或用完預算就照原本的 | 照「要放幾個主體」 |
  | `tickSeconds` | 所有期間（寫死的日期兩兩的差也算）的最大公因數，除以（同時存在的時間點 ＋ 期限的計時 ＋ 1）（§5.2）。一個期間都沒有時取一分鐘 | 比算出來的粗，不說成立：「時間一格給得太長：3600 秒，照 17 章 §5.2 最多 1200 秒」。不是期間的因數時也沒有查完 |
  | `numbers`、`wide` | 候選值，見下面 | 照 D566 |

  - 和時間有關、結論是成立時，另外用細一倍的格子再問一次：兩種都成立才成立，細的有反例就是不成立，細的沒走完就是沒有查完。這時 `tickSeconds` 是兩種格子的陣列。
  - 後面放得更多的那幾次用完預算時，回前面那一次的原因，`complete` 是 `false`。重試的那幾次，`maxStates` 沒給時是 20000。
  - 反例裡 `cex.tickSeconds`、`cex.only` 是驗算自己決定的格子和範圍，`replay` 直接用，不用另外給。
- **限定擋下來的一步**（17 章 §5.1，D584 (1)、D585 (3)、D586 (4)），範圍有沒有給都一樣：
  - 做完會讓比較翻面，或做完主張就不成立、變成不知道時（D587 (10)），把擋下它的那一組限定（清單、整數的上下限、主體）放大一次重走，一次一組，最多 20000 個狀態。找到反例就回那個反例，`chosen` 是放大之後的範圍，所以可能比給的大；翻面往同一個方向、沒被擋時看過，放大之後也沒有反例，才說成立。不然是沒有查完，範圍沒給時擋住的清單和主體照上表繼續一次加一份（D587 (8)）。
  - `recoverability` 剛好只有一組限定擋下過步驟時（完全包含在另一組裡的併成大的那一組，D587 (4)）也這樣放大一次，最多 5000 個狀態，只有找到反例才改結論。
- 整數只寫型別自己的上下限、範圍又很大時，先看一小段；真的擋下來過才走到型別的底，走不完是沒有查完（D584 (2)）。
- `when`、`after`（一次都不可能成立過以外的 `until` 也是）裡的比較也要碰得到門檻，主體的個數也看同樣的位置（D587 (2)）；某一組 `for`、`fixed` 或沒寫的起始值的 `when`、`after` 一次都沒有確定成立、而有操作被限定擋下來過時，是沒有查完，`reason` 用「碰不到門檻：when、after」開頭（D586 (2)(3)、D587 (9)）。被限定擋下來的一步做完 `until` 就可能成立的，也算可能成立過。
- 照數字處理的 `fresh` 試的值用完時是沒有查完，`reason` 寫 `fresh_not_exhausted`，不算有操作被限定擋下來（D587 (5)）。
- `fresh` 挑的文字要避開的值照字面比，`enum` 的 `a` 和文字的 `a` 是同一個；參數或識別欄位的值有限、卻超過 64 個試不完，而且會改變答案時是沒有查完（D587 (1)）。
- 一般的文字（參數、挑的值、`for`、`fixed`、主體名字、存下來的）和值有限的位置有比過、互相存入或用 `with` 接起來時，不管有沒有 `fresh`、不分哪一種主張，那些有限的值都會試進來；試不完而且會改變答案時是沒有查完。
  - 產品在寫入時就拒絕 `enum` 和文字直接比（`TYPE_MISMATCH`），所以 `enum` 直接拿來和文字比的規格寫不進產品，這裡照通則算，只用來檢查驗算自己。產品裡碰得到的是有樣式的文字，和沒有直接比的 `enum`，例如 `fresh` 要避開 `enum` 的主體名字。
- `range.size` 可以是數字（每份清單都一樣），也可以是物件 `{ "<清單名詞>": 筆數 }`（各自的筆數；沒列到的用物件裡最小的值）。
- 檢查的限定影響到什麼，給人看的三項（17 章 §5.1：不改結論，寫進限定旁邊）。沒有就沒有這個欄位；有步驟被限定擋下來過，或主體只放了幾個（`limits` 有 `subjects`）時才有：
  - `held: [{ operation, by }]`：做得到、但是做完會超出限定，所以沒有往下走的操作。`by` 是被哪一份清單、哪一個數（寫名詞的 key）或哪一種主體（`"主體 <那一種>"`）擋下來。
  - `never: [操作的 key]`：和主張有關、放進來了，卻從來沒有做成過（沒有選到過任何一個成功的結果）的操作。不一定是限定造成的，條件本來就不會成立的也在裡面。只有連著加好幾次才做得成的，在這裡看得到：`refill` 設成 10，`a1`、`a2` 各加一，上限自己算是 11，`a2` 被擋下來，`held` 有 `{ operation: "a2", by: ["n"] }`，`never` 有 `a2`。
  - `unmet`：從來沒做成的操作（和從來沒發生的環境事件），它的條件裡碰不到的門檻，一個門檻一項。`{ operation, noun, seen, need }` 或 `{ operation, list, seen, need }`：`seen` 是走到過最接近的（從來沒有值時是 `null`），`need` 是條件剛好相等時的數。清單是因為這次放的筆數不夠時寫 `{ operation, list, size, need }`，`size` 是這次放幾筆，`need` 是要放幾筆才看得完。環境事件寫 `{ lifecycle, event, … }`。例如每輛車讓 `n` 加一，`go` 要 `n` 到 5 才能做，主體只放 2 個時是 `{ operation: "go", noun: "n", seen: 2, need: 5 }`。做成過的操作不寫，就算它的條件裡有碰不到的門檻。
  - 操作的條件要的筆數放不下時（不管做成過沒有），驗算會把那一份清單各多放一筆再問一次，找得到反例就回反例。
- `strays`：操作讓清單少了一筆，而存著指到它的 `ref` 的這幾種主體沒有全部放進來，所以那些步驟只算可能（17 章 §1.5，D573 (2)）。沒有就沒有這個欄位。結論是沒有查完時，`reason` 也會寫，`limits` 有 `subjects`；沒有查完不一定只因為它。
- `range.tickSeconds` 是一格幾秒。時間點的候選值（§5.1）和起點（§5.2）由驗算自己照文字推，不從外面給。
- 結果的 `vacuous` 是 `true`：前提（`when`、`after`）從來沒有**確定**成立過，只有不知道、或只在可能走得到的時刻成立的也算；或主張說的主體從來沒有建立過（17 章 §2，D570 (4)、(8)）。只在結論是成立時看。
- 門檻（17 章 §5.1，D570 (7)、D571）：每一組 `fixed`、`free`、沒有寫 `initial` 的起始值、`for` 和存下來的值各自要碰到。「會改到它的操作」一路往上算時，除了存進它的式子和條件讀到的名詞、清單，驗算另外也算：條件讀到的 Lifecycle 狀態由哪些操作的事件改、碰到的主體由哪些操作建立。
- 和主張有關的比較沒有加減出來的整數、只比清單的筆數和參數存進去的值時，不分組，會說錯成立（17 章 §5.1「仍然抓不到的」）。
- `truth` 回 `holds` 時多一個 `unseen`：`[{ operationId, over: [...] }]`，系統保證會做的哪個操作，會超出哪幾份清單的筆數、哪幾個數字的上限，或哪幾種主體的個數（寫成 `"主體 L:<Lifecycle>"`、`"主體 N:<名詞>"`）；超出之後的走法沒有看（semantics.md §5.1）。沒有就是 `[]`。
- `limits` 有 `ids`：靠「不同的編號之間當成不會重複」（17 章 §5.3，D559）。和主張有關的比較拿不同組的整數編號來比就會有，不看結論有沒有真的靠它。挑的編號的值有地方拿去比，或用它指出主張說的主體，而相關的操作還會用掉別的整數（用 `fresh` 挑、建立主體、放進清單的識別欄位、存進有關的名詞，或當這次的參數），兩邊的值又不會從一個流到另一個時也有（D587 (13)）。`for` 的編號也會問到別組的編號裡寫出來的數（包括起始資料裡的識別值）；那個數是別組的、因此走不到時，結論是沒有查完，不是確定的反例。編號（文字和整數）可能被和主張無關的操作用掉，或一開始就在沒有寫起始值的清單裡，這裡看不到時也有（D585 (6)(7)、D587 (7)）。
- 結果有 `unborn`（一組一組的 `for` 和主體名字）：在每一種走法上都不可能都存在，所以沒有拿來問的那幾組主體（17 章 §2，D588、D592）。不分是用 `fresh` 還是參數建立，也不分為什麼建立不了。沒有就沒有這個欄位。整數的名字因為 `fresh` 要避開才沒有的，也會在 `limits` 列 `ids`；只被條件或 `choices` 的限制擋掉的不列。看不出來是不是永遠建立不了（沒有走完、有時間，或有關的主體沒有全部放進來）、而結論靠它時是沒有查完。`for` 的每一個值照舊都要問：某個值的每一組都不可能時，那個值照 D570 (8) 問。
- 整數的 `fresh`：清單的識別欄位一開始的值，刪掉之後也不能再挑；有關的單一名詞和別的欄位的起始值，還存著時才避開，改掉之後就挑得到（D590）。文字寫出來的有關的值照舊一直避開。
- 結果有 `assumes`（名詞的陣列）：這些文字的值有限、但至少有 2 的 63 次方個，當成用不完（17 章 §5.3，D564 (4)、D579 (11)）。和主張有關的操作用 `fresh` 挑它、它指出相關的主體，或相關的保證的 `each` 列了它時就有，不看結論有沒有真的靠它。它不是限定，不放在 `limits`；有它就不能標證明。
- `limits` 有 `numbers/start` 也包括文字：值有限、多到列不完（超過 64 個）的參數或挑的值，只試了規格寫出來的和幾個別的。規格寫出來的包括起始值、固定的值、決策表、`enum` 的每一個值、只有 64 個值以內的樣式的每一個值，和幾種樣式都裝得下的幾個。
- `replay(batch, claimKey, options, cex, { tickSeconds, only })`：`only` 是 `{ operations: [...], nouns: [...] }`，只放這些操作（和它們的保證）；省略時用反例的 `cex.only`，也沒有就是全部。`truth` 的 `range.only` 是同一個形狀、同一個意思，省略時只放和主張有關的。沒有列在 `nouns` 的名詞只是不放值、不算它的 `effect`：操作碰到哪幾種主體、要不要先存在、知不知道是哪一對，照整份規格看（semantics.md §6「篩掉的是值，不是碰到了誰」）。
- 反例裡的時間點（起始值、參數、挑的值）一律寫成從 1970-01-01T00:00:00Z 起算的秒數（數字）。`cex.start.now` 是一開始的現在，也是同一種數字；省略當成 0。
- 反例裡時間的步驟寫 `{ kind: "time", ticks: 幾格 }`，`ticks` 是 0 以上的整數；0 是時間沒有往前走的「沒有人做事」（semantics.md §1.3），自己是一個時刻，不和前後的合起來。有時間的規格，`loop` 裡至少要有一步大於 0。
- 反例裡照名字處理的整數（§5.1），值是任意不重複的整數。

- `range` 裡數字的候選值，都可以省略：
  - 都沒給時，照 semantics.md §5.1「數字的候選值」：規格裡出現的每一個數和前後各一格，加上 0、1、2 和型別的上下限。上下限都有寫、而且最多 64 個值的，全部都試，不算限定。另外照 17 章 §5.1（D566）加上解出來的值：比較和存入寫成一次式，先算只有一個未知數的（`q > 30 + 40` 是 69、70、71），再一輪一輪代進別的比較，一個接一個比的（`a > 2`、`b > a`、`c > b`）往上、往下都推得到。一次呼叫的組合超過 `maxCombos`（預設 4000）時只從門檻往下推，再太多就改給每一個比較剛好成立的那一個值，和最大的門檻之後、最小的門檻之前連續的幾個。時間點也一樣。給了 `numbers`、`wide` 的不加。
  - `numbers`：`{ "<名詞>": [值, ...] }`，這個名詞只試這幾個。期間的單位是秒；沒列到的期間一律不知道。
  - `wide`：`[最小, 最大]`，沒有列在 `numbers` 的整數改成試這一段的每一個；型別寫了上下限的那一邊用型別的；因此超過 64 個值時，只試兩端和這一段。上下限都有寫、最多 64 個值的不受影響。
- 結論是成立（`reachability` 除外）之前，只試了幾個值的要符合 17 章 §5.1（D566）的兩件事，不然回 `unfinished`，`reason` 用「碰不到門檻：」開頭，對應產品的 `threshold_not_reached`：
  - 每一個讀到它的比較，成立和不成立都看過（`只看過成立的那一邊`）。試過的每一個值和走過的時刻的值自由搭配；存下來的另外代存進去之前試過的值，被條件擋掉的也算。型別已經決定真假的（存下來的看來源的型別，只看一層；`free`、`fixed` 和沒寫起始值的看自己的）、清單一直是空的不用看。兩筆的同一個欄位是兩個值。
  - 相關操作的成功結果、有改東西的結果，把那些比較當成不知道時可能選到，實際卻一次都沒有選到，就不能說成立（`一次都沒有選到`）。相關的環境事件也一樣（`一次都沒有發生`）。只看符合 `assume` 的起點走得到的時刻。
  - 會變的整數和只試了幾個值的比時，D564 (1) 的也要符合。上限（`max`、`min`）沒給時自己算，給得太小時不說成立，見上面的表。
- `range` 裡的上限，都可以省略：
  - `maxStates`：每一張圖最多幾個狀態，預設 100000。`for` 的每一組值、每一種主體個數各是一張圖。
  - `maxMs`：這一次呼叫最多幾毫秒，預設沒有上限。`globalThis.DEADLINE` 是同一種上限，寫 `performance.now()` 的哪一刻；兩個都有時取早的。
  - `maxBytes`：最多用多少記憶體，預設 600000000。是照字串長度估的位元組，不是真的用量，所以同一份規格每次停在同一個地方。
- 用完任何一個上限、還沒有結論時，`truth` 回 `verdict: "unfinished"`、`complete: false`，`reason` 寫是哪一種用完；不會丟出例外。已經找到確定的反例時照樣回 `fails` 和 `cex`，圖沒有展開完的 `complete` 也是 `false`。
- `truth` 的結果多一個 `endless: [{ operation: "<操作的 key>", each: [...] }]`：和主張無關、可能永遠做不完的保證（semantics.md §6），沒有就是空陣列；那條保證沒有寫 `each` 時，`each` 是空陣列。`invalid` 和整次用完上限時沒有這個欄位。
- `replay` 最多 20 秒，可以用 `maxMs`、`maxBytes` 改（和 `tickSeconds` 寫在一起）。用完時回 `{ ok: false, budget: true, why }`，意思是沒有重放完，不是反例不對。

## 主體（第三版新增）
- 名詞和 `lifecycle` 的 `data` 多一個可省略的 `per`：`{ lifecycleId: "<Lifecycle 的 key>" }`、`{ noun: "<名詞的 key>" }`（也可以寫成 17 章的 `nounId`）或 `"system"`。意思見 semantics.md §1.1。Lifecycle 的 `per` 可以指到另一份 Lifecycle，最多一層（指到的那一份自己沒有寫 `per`，或寫 `{ noun }`）。
- `mustRun` 的 `each` 除了參數，還可以有 `{ lifecycleId: "<Lifecycle 的 key>" }`。
- 指出主體的名詞可以是選填的。「沒有」不是一個主體：不當成主張說的那一個去問，`for` 列了它也一樣；操作這次沒有給值、或挑到「沒有」時照 §1.5，步驟的參數或挑的值寫 `null`，不寫 `who`。
- `truth(batch, claimKey, options, range)` 的 `range` 多兩個可省略的欄位：
  - `subjects`：每一種主體最多幾個；沒給時先 1 個，不夠再 2 個、3 個。沒有 `creates` 的主體一開始就全部都在（semantics.md §1.2），圖裡只放 `subjects` 個，不能當成不會再有別的主體；沒放進來的那些，圈裡沒有做它們有保證的事時，是不是確定的反例照 semantics.md §5.3，有期限的照 §5.1「別的主體有期限的保證，會擋住時間」；有 `creates` 的最多建立到 `subjects` 個；別的主體有關係、個數又不夠時（一開始就全部都在，或擋下了建立的操作），`subjects` 是 1 時 `reachability` 以外的主張不會回 `holds`，2 以上要碰得到門檻，也要能把用得完的 `fresh` 用完（semantics.md §5.1「要放幾個主體」）。指出主體的名詞只有有限個值、`subjects` 又放得下每一個值時，這些都不適用，`limits` 也不列 `subjects`。
  - `max`：`{ "<整數名詞>": 最大值 }`、`min`：同樣的寫法。超出的走法照 §5.1 的規則處理。`assert`、`never` 拿會變的整數去比，而那個整數被這兩個擋下來過時，要碰得到門檻才會回 `holds`，不然是 `unfinished`，`reason` 寫哪一個數碰不到（17 章 §5.1，D555 (10)）。
- 該寫 `per` 而沒寫時（semantics.md §1.1，牽連到的定義在 §6），`truth` 回 `{ verdict: "undeclared", missing: ["<名詞>", ...] }`，列出全部該寫的。先少放資料那一段（§6）不用做，所以一律照「牽連到的都要寫」。
- 建立主體的寫法不對時（A 級或 B 級，semantics.md §5.4），`truth` 不往下查，回 `{ verdict: "invalid", problems: [{ operation: "<操作的 key>", outcome: "<結果的 key>", problem: "<下面的名稱>" }, ...] }`。整份規格的每一個操作都檢查，和主張有沒有關係都一樣；同時也該寫 `per` 而沒寫時，回這一種。

  | `problem` | 什麼時候 |
  | --- | --- |
  | `creates_unnamed` | `creates` 的主體由名詞指出來，那個名詞卻不在這個操作的 `params`，也不在這個結果的 `choices` |
  | `when_exists_target` | `whenExists` 指到不存在的結果，或不是失敗的結果（A 級，這裡一樣回 `invalid`） |
  | `when_exists_effects` | `whenExists` 指的失敗結果列了 `changes`、`events`、`creates` 或 `choices` |
  | `when_exists_not_named` | 這個結果 `creates` 的主體不是由名詞指出來的 |
  | `when_exists_unused` | 這個結果沒有 `creates`，或那個名詞是這個結果 `fresh` 挑的 |
  | `effects_clash` | 同一個結果的好幾條 `effect` 改同一個名詞：一個整份換掉、另一個逐筆改，或兩個都往 `ordered` 的清單新增（17 章 §1.4 第 6 點，D570 (2)） |
  | `each_created` | `mustRun` 的 `each` 列了一種主體，這個操作碰到的卻只有它新建立的那一個，又不是由參數或非 `fresh` 的值指出來的（semantics.md §3.1）。這時 `outcome` 是 `null` |

  「由名詞指出來」是指那份 Lifecycle 寫了 `per: { noun }`。一個結果同時有好幾種時全部列出來。
- 反例的寫法：
  - 主體編號：主張說的那一個是 `1`，其他的是 `2`、`3`…。同一種主體的編號各自算。`{ noun }` 的主體用那個名詞的值認，不用編號。
  - `cex.start.nouns`：`"cnt"` 是第 1 個主體（或整個系統）的，`"cnt#2"` 是第 2 個的；`{ noun }` 主體的寫 `"cnt#=<值>"`。沒有 `creates` 的主體才需要；省略的照文字的規則推。`cex.start.subjects`：`{ "<Lifecycle 的 key>": 個數 }`，沒有 `creates` 的主體放了幾個，預設 1。寫出來的以外還有別的，重放判斷公平時也算進去。
  - 建立用名詞指出來的主體時，那一個已經有了而換成 `whenExists` 的結果，步驟寫換過之後的結果；主體照那個名詞的值認，是已經有的那一個。
  - 呼叫的步驟多一個 `who: { "<主體那一種的 Lifecycle 的 key>": 編號 }`。建立的操作寫新的那一個的編號。`{ noun }` 的主體寫 `who: { "<名詞的 key>": 值 }`，值就是它的編號；那個名詞已經在 `params` 或 `choices` 裡時可以省略。環境事件和 `change` 的步驟多一個 `subject: 編號`（省略是 1）。
