# Expression（`bedrock/expression`）

> 定義的格式見 [wire-format.md](wire-format.md)（格式版本 18）。

有型別的名詞、公式（Formula）和判斷（Predicate）共用同一套 Expression（D306、D307）：Predicate 是回傳 Boolean 的 Expression，公式只定義一次，其他地方用名稱引用。數值是精確十進位，不經過 JS `number`；十進位、純量型別、格點和單位的規則和 `bedrock/decision` 共用套件內部的 `src/core`。

## 定義

```ts
import { defineExpression, evaluateExpression, getExpressionDependencies, proveExpression } from 'bedrock/expression'

const money = (value: string) => ({ literal: { type: 'money', currency: 'TWD', value } }) as const

const checked = defineExpression({
	nouns: {
		items: { type: { type: 'list', fields: { unitPrice: { type: 'money', currency: 'TWD', scale: 0, min: '0' }, quantity: { type: 'integer', min: '1' } } } },
		coupon: { type: { type: 'money', currency: 'TWD', scale: 0, min: '0' } },
		paymentAmount: { type: { type: 'money', currency: 'TWD', scale: 0 } },
	},
	formulas: {
		subtotal: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'sum', list: 'items', of: { op: 'mul', args: [{ field: 'unitPrice' }, { field: 'quantity' }] } } },
		discounted: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'max', args: [money('0'), { op: 'sub', args: [{ formula: 'subtotal' }, { noun: 'coupon' }] }] } },
		shipping: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'if', condition: { op: 'gte', args: [{ formula: 'discounted' }, money('1000')] }, then: money('0'), else: money('80') } },
		total: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'add', args: [{ formula: 'discounted' }, { formula: 'shipping' }] } },
	},
	predicates: {
		amountMatchesTotal: { predicate: { op: 'eq', args: [{ noun: 'paymentAmount' }, { formula: 'total' }] } },
	},
})
```

- **名詞的型別**：`boolean`、`integer`、`decimal`（帶 `scale`）、`money`（帶 `currency` 和 `scale`）、`enum`（不重複的一行字串，去掉前後的空白之後不是空的），`duration`（期間，ISO 8601，帶 `scale`）、`instant`（UTC 的時間點，ISO 8601）、`text`（一行文字，可以有 `maxLength` 和整段要符合的 `pattern`）、`set`（`values` 的子集合，或用 `of` 寫的文字、整數、某份清單的識別值），以及明細這種 record 的 `list`（`fields` 以欄位的 key 識別，可以有 `maxItems`）。數值型別可以有 `min`、`max`（十進位字串）和 `unit`；duration、instant 的 `min`、`max` 寫 ISO 8601。時間、文字和集合的寫法和型別規則見 [wire-format.md](wire-format.md) 的「時間、文字和集合」和「型別規則」（D465、D466、D467）。
- **單位**：`unit` 是單位名稱 → 非零整數指數的物件，例如公斤是 `{ "kg": 1 }`、每公斤是 `{ "kg": -1 }`。單位名稱由作者自訂，沒有隱含的換算。細節見 [wire-format.md](wire-format.md#單位)。
- **Expression**：字面值、`{ noun }`、`{ formula }`、只能在逐筆的運算裡用的 `{ field }`；`add`、`sub`；`mul`、`div`（`div` 一定要給 `scale` 和 `rounding`，`mul` 給了 `scale` 就要給 `rounding`）；`round`；`min`、`max`；`if`（`condition` 是 Predicate）；`sum`（對清單加總，可以有 `where` 篩選）。逐筆的運算（`sum`、list 的 `count`、`forall`、`exists`、`unionOver`、`intersectOver`）可以放在另一個裡面，用 `as` 替每一筆取代號、欄位用 `of` 說讀的是哪一筆；`{ position }` 是那一筆在宣告了 `ordered` 的清單裡是第幾筆。`collect` 也是逐筆的運算：挑出 `where` 成立的筆，照 `orderBy` 排好，取第一筆（`first: true`）的 `of`；見 [wire-format.md](wire-format.md#取第一筆)。沒有 `first` 的 `collect` 給出一份清單，只能是型別為 list 的公式（清單公式）的整個運算式，可以用 `limit` 只留前幾筆；`concat` 把幾個這種 `collect` 依序接起來。其他運算用 `{ formula }` 逐筆讀它，見 [wire-format.md](wire-format.md#給出一份清單)。
- **捨入方式**：`half-up`、`half-even`、`down`、`up`、`floor`、`ceiling`。
- **Predicate**：和 `bedrock/decision` 的 Predicate 同一種形狀（`eq`、`neq`、`gt`、`gte`、`lt`、`lte`、`in`、`all`、`any`、`not`），運算元是 Expression；另外有 text 的 `matches`（整段符合樣式），可以用 `{ predicate: <名稱> }` 引用別的 Predicate。
- **名稱**：名詞、公式和 Predicate 共用同一個 namespace，都是 camelCase。
- **性質**：`properties` 裡是要對所有輸入成立的主張，見「性質」。

## 寫入時的檢查

`defineExpression(input, { limits? })` 先檢查形狀，再檢查引用、循環、型別、幣別和單位，錯誤全部列出（`valid: false`），成功時回傳不可變的 handle：

- 不同幣別不能相加、比較；金額乘金額、數值除以金額是型別錯誤。
- 加減、比較、`min`、`max`、`if` 的兩支、`in` 的選項要同單位，不同時是 `UNIT_MISMATCH`；乘除把指數相加減，`round`、`sum` 保留單位。
- 公式宣告的型別要放得下推得的型別：同類、同幣別、同單位，小數位數不超過宣告（超過要明確 `round`），宣告 `integer` 時結果必須是整數。
- 超過上限（節點數、深度、字面值和範圍端點的位數，以及 record 展開之後的節點數和深度）是 `DEFINITION_LIMIT`，severity 是 `incomplete`，不代表定義有錯。
- 公式和 Predicate 之間的引用依「被引用的先」排序後才推型別，引用鏈再長也不會越疊越深，只受節點總數限制；在循環上的每個公式或 Predicate 各報一次 `REFERENCE_CYCLE`。

diagnostic code 是 UPPER_SNAKE，不加 namespace（D311），型別是 `ExpressionDiagnosticCode`；`ExpressionDiagnostic` 延伸 core 的 `DiagnosticBase`，severity 是 `error` 或 `incomplete`。

### 只檢查形狀

`checkExpressionShape(input, kind?, { limits? })` 只檢查形狀，不讀引用和型別：JSON 相容、欄位齊全、數值和單位的文法、名稱、捨入的寫法、`field` 的位置、每一筆的代號。`kind` 是 `definition`（預設）、`type`、`expression` 或 `predicate`，可以只檢查一個片段；引用的名詞、公式和 Predicate 不必存在，幣別、單位和 scale 的相容性要等 `defineExpression`。

## 求值

`evaluateExpression(handle, inputs, { formulas?, predicates?, comparisons?, branches?, reads?, sourceOnly? })`：數值輸入是十進位字串，依數學上的值判斷是否在型別的格點上（scale 2 的 `"1.250"` 和 `"1.25"` 相同；money 的幣別和單位由名詞的型別決定），list 是物件陣列。輸入錯誤時整體失敗；個別公式求不出值（`DIVISION_BY_ZERO`、`VALUE_ABSENT`、`RESULT_OUT_OF_RANGE`、`collect` 並列的 `ORDER_TIED`、`EVALUATION_LIMIT`）時（清單公式的 `limit` 是負的、結果放不進宣告的型別，都是 `RESULT_OUT_OF_RANGE`）那一項是 `failed`，其他照算。結果的數值寫成宣告的 scale（例如 money scale 0 是 `"1080"`）。只要求部分公式時，只需要它們依賴的名詞。單位只是型別檢查，不影響求出的值。

### 編譯一次，重複求值

同一個運算式要對很多組輸入求值時，先編譯，再重複呼叫回傳的函式：

```ts
const evaluate = compileExpressionEvaluation(handle, { predicates: ['canRetry'], formulas: [] })
evaluate({ attempts: '1', limit: '3' })
evaluate({ attempts: '3', limit: '3' })
```

- `compileExpressionEvaluation(handle, { formulas?, predicates?, sourceOnly?, remember? })` 的函式和 `evaluateExpression(handle, inputs, request)` 的結果完全相同，包括求不出值的原因、位置和先後。
- `compileExpressionProperty(handle, property, { remember? })` 的函式和 `evaluateExpressionProperty(handle, property, inputs)` 的結果完全相同。
- 不記錄求值的過程：給 `comparisons`、`branches` 或 `reads` 時丟 `TypeError`，要記錄時用逐次的。
- 回傳的函式不留輸入的值，可以跟著索引一直放著。給 `remember: true` 時，每個地方最多記住 1,024 個讀過的值（日期、比對過的樣式等），值一再重複時（例如走狀態）比較快；記住的值要到函式不用了才放掉，所以只在用完就丟的函式上打開。結果相同。
- 求不出值的診斷連同裡面的 `path`、`absent` 都是凍結的，好幾次的結果可能共用同一份，不要改它。名稱不存在、handle 沒有驗證過時，每一次呼叫都回同樣的診斷。
- 輸入不合法，或可能用完上限時，那一次自動改用逐次的求值器重算；`maxDigits` 小於 16，或算式的小數位數超過 `maxDigits`（沒寫 `scale` 的 `mul` 一直相乘，位數會一直相加），或 `record` 展開之後的節點超過 `maxNodes` 的定義，每一次都用逐次的。結果相同，只是沒有比較快。
- 編譯一次大約是逐次求值一到數次的時間，只求一次的不必編譯。編譯的時間和留下來的記憶體跟著展開之後的節點數長，節點數和小數位數都有上限（上一點）。

做法在 `compiled.ts`：每個節點換成一個 closure，沒有 `eval`、`new Function`，定義的內容只當資料。數值的小數位數編譯時就知道，放得進安全整數時用 JS number 算，放不進時整步改用 bigint（`scaled.ts`），都是精確的。速度用 `pnpm --filter bedrock run benchmark:evaluation` 量（先 build）：純量、清單、金額的單次求值大約快 10 倍以上；讀寫 `record` 的只快 2 到 3 倍，時間花在輸入和結果的展開、收合，逐次的求值器也是同一份。

### 有不知道的值

`compileUncertainExpressionEvaluation(handle, request?)` 和 `compileUncertainExpressionProperty(handle, property)` 是三值（是、否、不知道）的版本，規則照 [RFC 17 章](../../../../docs/rfc/domains/17-state-model.md) §1.5。輸入裡不知道的值寫 `UNKNOWN_VALUE`：整個名詞、`record` 的一部分，或 list 的一筆的一個欄位（一筆不能整筆不知道）。

`UNKNOWN_VALUE` 照物件本身認，不能複製，也不能傳到另一個 worker（`structuredClone`、`JSON.parse` 之後就是另一個物件）。複製過的多半會被當成不合型別；但是剛好只有 `unknown: boolean` 一個欄位的 `record`，複製過的會被當成已知的值，不會報錯。

```ts
const evaluate = compileUncertainExpressionEvaluation(handle)
evaluate({ attempts: UNKNOWN_VALUE, limit: '3' })
// { success: true, formulas: {}, predicates: { canRetry: { status: 'unknown' } } }
```

- 結果多一種 `{ status: 'unknown' }`，和求不出值（`failed`，例如除以零、沒有值）分開。沒有不知道的輸入時，結果和上面的版本相同。
- 由左往右求，已經決定的不看後面（`all`、`any`、`if`、`in`、`coalesce`）。先遇到不知道的值就是不知道，後面有什麼都一樣：`any(不知道, 是)` 是不知道，`any(是, 不知道)` 是「是」。求不出值和不知道，先遇到哪一個就是哪一個。
- 用到不知道的值就是不知道，就算代哪一個值進去結果都相同：`cnt >= 0` 的 `cnt` 不知道時，型別寫 0 以上也一樣，因為它可能根本不合型別。`isPresent` 問一個不知道的純量、`values` 列出值的集合，或任何可以沒有值的地方，也是不知道；必填的清單、`record` 和用 `of` 寫的集合一定有值，不知道時 `isPresent` 回「是」。
- `eq(清單, 同一份清單)` 回「是」，清單不知道也一樣：兩邊是同一份，怎麼代入都相同。
- 逐筆的運算（`forall`、`exists`、`count`、`sum`、`collect` 等）只要有一筆不知道，整個就不知道，不管其他筆是什麼、有沒有求不出值。那一筆沒有讀到不知道的欄位就不算。
- 清單的一筆裡面的清單，有一筆的不知道，就當成每一筆的都不知道。例如「每張訂單：已關閉，或有明細」，關閉的那張明細不知道，其他的都看得到，照上面的規則應該是「是」，現在回不知道。只會多出不知道，不會把不知道的說成知道；裡面的清單知道、只有它的欄位不知道時不受影響。
- 沿 ref 走時，ref 不知道，或指不到而對方有不知道的識別值，是不知道。
- 清單公式、`record` 公式的結果有一個值不知道時，整個公式不知道。
- 性質的 `outcome` 多一種 `unknown`；第二組輸入算得出來時照樣寫在 `followUp`，不知道的地方是 `UNKNOWN_VALUE`。`followUp` 算出來的值不知道、可能不合型別時，就算 `holds` 沒有讀到它也是 `unknown`；照抄一個同型別的輸入時不會。
- `compileUncertainExpressionFollowUp(handle, property, { remember? })` 只算 `followUp`，每個名詞各自回答，所以一個名詞求不出值或不合型別時，其他的照樣有答案：`{ success: true, nouns: { <名詞>: … } }`。
  - `{ status: 'value', value, diagnostic? }`：做完之後的值，不知道的地方是 `UNKNOWN_VALUE`，求不出的也是（`diagnostic` 是其中一個原因）。`map`（和只有 `change` 的 `edit`）求不出的只有那一筆的那一格；有 `remove`、`add` 或整份換掉的是整份。不知道的地方合不合型別，由呼叫端判斷。
  - `{ status: 'outside', diagnostic }`：確定不合型別，包括一定要有值的地方算出來沒有值。拿沒有的值去算是求不出，不是這一種。
  - 不求 `assume` 和 `holds`，也不看做完之後 ref 指不指得到、`map` 改過的識別值有沒有重複。
- 知道的部分照樣檢查，不合法時是 `success: false`。有不知道的值又可能用完上限時，整個是 `success: false` 的 `EVALUATION_LIMIT`；`maxDigits` 太小或小數位數太多、沒有編譯的定義也一樣。展開之後的節點超過 `maxNodes` 時照樣編譯，因為沒有別的求值器可以用。

這裡只有公式、Predicate、性質和做完之後的名詞。RFC 17 章的決策表的一列（照 `inputs` 的順序看格子，§1.5）由使用端自己算。

逐次的求值器不認得 `UNKNOWN_VALUE`，當成不合型別的值（`INPUT_INVALID`）。

## 比較的位置和比較兩邊的值

邊界覆蓋要知道每個比較在哪裡、兩邊的值是多少：

- `getExpressionComparisons(handle)` 依文件順序（path 逐段比較，索引照數字大小）列出每個 `eq`、`neq`、`gt`、`gte`、`lt`、`lte`：運算元的種類（`number`、`boolean`、`enum`、`text`；duration、instant 是 `number`，另外有 `time` 標明哪一種，`scale` 是秒的小數位數）、數值比較兩邊較細的 `scale`（`10^-scale` 是兩邊的差翻轉的間距），以及比較是否在 `sum` 裡、每一筆明細各求一次（`perItem`）。
- `evaluateExpression(..., { comparisons: true })` 另外回傳 `comparisons`：這次求值實際算到的每個比較，依求值的順序列出兩邊的值和結果。數值是精確的十進位字串（去掉結尾的零），`sum` 裡的比較另外帶明細的索引 `item`。短路沒有算到的比較不列出。
- `evaluateExpression(..., { branches: true })` 另外回傳 `branches`：這次求值走到的每個 `if` 分支，每一項是 `{ path, branch }`（`path` 是那個 `if` 的位置，`branch` 是 `then` 或 `else`）。同一個分支只列一次，照第一次走到的順序；`sum` 裡的 `if` 只要有一筆明細走到就算。
- `evaluateExpression(..., { sourceOnly: [名詞] })`：輸入是改過之後的一組值，而這些名詞仍然是改之前的值時用（和性質的 `sourceOnly` 同一個意思）。不檢查它們的 ref 指不指得到，沿著指不到的 ref 讀的那一項是 `failed`（`INPUT_INVALID`）；識別值重複照樣是輸入錯誤。沒有這個名詞時是 `QUERY_INVALID`。
- `evaluateExpression(..., { reads: true })` 另外回傳 `reads`：每個公式、Predicate 的本體實際讀到的公式、Predicate 和名詞，每一項是 `{ from, to }`（`{ kind, name }`；`to` 的 `kind` 另外可以是 `noun`）。求值走到那個引用才算：`if` 沒走到的一邊、`any`、`all` 短路沒有算到的引用不列出。逐筆讀清單、沿 ref 讀到的清單名詞也算；讀 `record` 的一個欄位算讀到那個名詞。要求的項目依賴的定義照樣先算好，它們本體的讀取也會列出；某一項實際經過哪些定義，要從它沿著 `from` → `to` 走。同一組只列一次，照第一次讀到的順序。只記錄，不改變結果。

## 由型別產生 JSON Schema

`expressionValueSchema(type, { limits? })` 由名詞的型別產生值的 JSON Schema（draft 2020-12，不帶 `$schema`，可以放進 OpenAPI 3.1 的 component）。值的寫法和 `evaluateExpression` 的輸入相同：數值是十進位字串，格點和範圍寫成 `pattern`，所以標準的驗證器就會擋下格點之間、範圍外和位數超過 `maxDigits` 的值，格點上的值可以有結尾的零；enum 是 `enum`；list 是 `array`，項目是欄位齊全、沒有多餘欄位的 `object`；record 也是這種 `object`，裡面的清單是巢狀的 `array`，宣告 `ordered` 的帶 `"x-bedrock-ordered": true`。帶單位的數值另外有 `x-bedrock-unit` 標註，值是正規的單位字串（例如 `"1/kg"`，不含幣別）；嚴格模式的驗證器要先允許這個關鍵字（例如 Ajv 的 `addKeyword('x-bedrock-unit')`）。型別不合法時回傳形狀檢查的 diagnostics。

## 單位的正規化和格式化

- `normalizeExpressionUnit(input)`：物件或字串轉成正規的存放形式，回傳 `{ ok: true, unit? }`（無量綱時沒有 `unit`）或 `{ ok: false, message }`。字串用 `*` 相乘、`^` 寫指數，最多一個 `/`。
- `formatExpressionUnit(unit)`：正規的字串，名稱依碼位排序，負指數放到 `/` 後面，沒有分子時寫 `1`。

## 文字的樣式和不分大小寫

`matches`、型別的 `pattern` 和 `foldCase` 的寫法見 [wire-format.md](wire-format.md#文字的樣式)（D497）。

`describeExpressionPattern(pattern, { maxLength? })` 給人看的說明：`{ valid: true, part, matching, failing }`。`part` 是樣式的結構（`ExpressionPatternPart`：固定的文字、幾種字元之一、重複、依序、選擇、命名的一段），呼叫端用自己的語言寫成句子；`matching`、`failing` 是工具產生的符合和不符合的例子，由短到長，各最多三個，`failing` 和符合的只差一個字或一次重複。不收的樣式是 `{ valid: false, message }`。同一個樣式每次的結果相同。產生文字有固定的步數上限（見下面「上限」），樣式很大時例子可能比較少，但符合的至少一個。

`countExpressionPatternTexts(pattern, { maxLength?, atMost })` 數有幾段文字符合樣式、而且不超過 `maxLength` 個字元：數得出來時是 `bigint`；超過 `atMost` 時不往下數，回 `'more'`；可以一直加長、又沒有 `maxLength` 時是 `'infinite'`；樣式不收，或超過固定的步數（1,000,000）時是 `undefined`。空的文字也算一段，同一段文字有好幾種比對法時只算一次，代理對和換行字元不算。

`shareExpressionTexts(formats, atMost)` 看幾種文字（`{ pattern?, maxLength? }`，`pattern` 沒寫時是一行裡的任何字元）互相重疊成哪幾塊：每一塊是剛好符合其中幾種的文字（`members`），有幾段（`count`，寫法同上），`texts()` 由短到長、不重複地列出來。一段都沒有的和每一種都不符合的不列；樣式不收，或超過固定的步數（1,000,000）時是 `undefined`。

`matchesExpressionPattern(pattern, text)` 回答整段文字符不符合樣式；樣式不收時丟錯。

`EXPRESSION_UNICODE_VERSION` 是 `foldCase` 的 `unicode` 用的 case folding 資料的 Unicode 版本（D500）。資料是 `packages/scripts/generate-case-folding.mjs` 從 Unicode 的 `CaseFolding.txt` 產生的 `case-folding-data.ts`，不用執行環境的 ICU，所以同一份定義在不同版本的 Node 上結果相同；升級時重跑腳本。

## 數值的正規形式

`canonicalExpressionDecimal(value)`：十進位字串的正規形式（D369），去掉小數部分結尾的零，`-0` 寫成 `0`，例如 `"1.250"` 是 `"1.25"`。存放值的一方在寫入時用它，同一個值只有一種寫法；比較和格點的判斷都依數學上的值，不需要先轉換。

`parseExpressionDuration(text)`、`parseExpressionInstant(text)`：ISO 8601 的期間、UTC 時間點換成十進位的秒數（instant 從 1970-01-01T00:00:00Z 起算），寫法和輸入相同（見 [wire-format.md](wire-format.md) 的「時間、文字和集合」）；不合法時回傳 undefined。呼叫端比較兩個時間值（例如 `PT60S` 和 `PT1M`）時用它，依秒數比較。

## 依賴圖

`getExpressionDependencies(handle)` 回傳每個公式和 Predicate 直接、遞移依賴的名詞、公式和 Predicate，以及 `dependents`：每個名稱被哪些公式和 Predicate 遞移依賴（給 Impact 用）。

## 性質

性質是寫在定義裡、要對所有輸入成立的主張（`properties`，格式見 [wire-format.md](wire-format.md#性質)）。它可以比較同一份定義的兩次求值：`followUp` 說第二組輸入怎麼由第一組算出來，`holds` 裡加了 `run: 'followUp'` 的引用讀第二組的結果。

```ts
const moreCouponNeverRaisesTotal = {
	followUp: { coupon: { op: 'add', args: [{ noun: 'coupon' }, money('1')] } },
	holds: { op: 'lte', args: [{ formula: 'total', run: 'followUp' }, { formula: 'total' }] },
}
const moreQuantityNeverLowersSubtotal = {
	followUp: { items: { op: 'map', set: { quantity: { op: 'add', args: [{ field: 'quantity' }, { literal: { type: 'integer', value: '1' } }] } } } },
	holds: { op: 'gte', args: [{ formula: 'subtotal', run: 'followUp' }, { formula: 'subtotal' }] },
}
```

list 名詞除了 `map`，可以寫 `edit` 移除、改和新增幾筆，或寫 `{ formula }` 整份換成一個清單公式：

```ts
const revokeLeavesNoAccess = {
	followUp: { acl: { edit: { remove: { as: 'entry', where: { op: 'eq', args: [{ field: 'user', of: 'entry' }, { noun: 'revokee' }] } } } } },
	holds: { predicate: 'revokeeHasNoAccess', run: 'followUp' },
}
```

`evaluateExpressionProperty(handle, property, inputs)` 拿一組輸入算一個性質。輸入只需要性質用到的名詞；多給的名詞照樣檢查。結果的 `outcome`：

| `outcome` | 意思 |
|---|---|
| `holds` | `holds` 是 true |
| `violated` | `holds` 是 false，這組輸入是反例 |
| `unmet` | `assume` 是 false，這組輸入不在性質的範圍裡 |
| `discarded` | `followUp` 算出來的值超出名詞或欄位的範圍，這組輸入不算數。`diagnostic` 是 `INPUT_OUT_OF_RANGE`，`path` 指到 `followUp` 的那一項（`map` 和只有 `change` 的 `edit` 另外帶明細的索引和欄位；移除、新增或整份換掉的，哪個欄位、哪個識別值、幾筆寫在訊息裡）。有 ref 指不到任何一筆時是 `INPUT_INVALID`，`path` 指到那個 ref；`sourceOnly` 的名詞的 ref 不看 |
| `failed` | `assume`、`followUp` 或 `holds` 求值失敗（`DIVISION_BY_ZERO`、`VALUE_ABSENT`、`RESULT_OUT_OF_RANGE`、`ORDER_TIED`、`EVALUATION_LIMIT`），或沿著 `sourceOnly` 的名詞的 ref 讀到已經不在的筆（`INPUT_INVALID`）。`diagnostic` 是那個失敗 |

性質有 `followUp` 而且第二組輸入算得出來時，結果另外帶 `followUp`：第二組輸入，寫法和輸入相同，數值寫成宣告的 scale。上面第一個性質在小計 1000、`coupon` 是 0 時是 `violated`：折價券變成 1 之後折扣後是 999，運費從 0 變成 80，總額從 1000 變成 1079。輸入本身有錯、handle 沒有驗證過或性質不存在（`QUERY_INVALID`）時是 `success: false`。

第四個參數 `{ comparisons: true, reads: true }` 另外要求列出算到的東西，不影響結果：`comparisons` 是在來源輸入上算到的比較（寫法和 `evaluateExpression` 的相同，第二組輸入上的不列）；`reads` 以 `followUp` 的名詞為 key，列出算那個名詞的值時直接或經過別的定義實際讀到的公式、Predicate 和名詞（`{ kind, name }`，名詞是來源輸入的），`if` 沒走到的一邊不列；`holdsReads` 是求 `holds` 時在來源輸入上讀到的。中途求不出值或超出範圍時，只有算到那裡為止的。

`evaluateExpressionFollowUp(handle, claim, inputs)` 只問 `followUp` 算出來的第二組輸入合不合法，不求 `holds`；`claim` 是下面「證明」的 `fits` 或 `linked`。結果的 `outcome`：

| `outcome` | 意思 |
|---|---|
| `holds` | 合法 |
| `violated` | 不合法，`diagnostic` 指到第一個不合法的地方，寫法和上面的 `discarded` 相同 |
| `unmet` | `assume` 是 false |
| `discarded` | 只有問 `linked` 時有：值放不進型別，或識別值重複，由 `fits` 回報 |
| `failed` | `assume` 或 `followUp` 的一個運算式求值失敗。每個運算式都先算完，所以同時有放不進型別的值時也是 `failed` |

## 證明

`proveExpression(handle, claim, { limits? })` 判斷一個主張對型別允許的所有輸入是否成立（D306 的第 4 層證據）。它只處理得了一個片段，處理不了時回報沒有完成、不放寬（D345）。

主張（`ExpressionClaim`）都用名稱指到定義裡的公式或 Predicate：

- `{ kind: 'always', predicate }`：這個 Predicate 一定是 true。只寫名稱的字串是同一個意思。
- `{ kind: 'never', predicate }`：這個 Predicate 一定是 false。
- `{ kind: 'range', formula }`：這個公式的運算式算出來的值一定在公式宣告的 `min`、`max` 裡。沒有宣告範圍的公式一定成立。
- `{ kind: 'defined', formula }` 或 `{ kind: 'defined', predicate }`：求值不會因為除以零、讀到沒有的值或超出宣告的範圍而失敗，引用到的公式也一樣。反例是哪一種失敗，用 `evaluateExpression` 算那組輸入，看結果的 diagnostic。
- `{ kind: 'defined', property }`：前提成立、第二組輸入合法時，`followUp` 的每個運算式和 `holds` 都求得出值。`property` 證明的是「求得出時成立」：公式宣告的範圍可以直接用，所以每一組都除以零時照樣是 `proved`，要知道是不是每一組都求得出就另外問這個。前提求不出值的輸入不算（和 `given`、`settled` 不同）。反例的 `diagnostic` 寫出哪裡求不出、為什麼。
- `{ kind: 'given', formula }`、`{ kind: 'given', predicate }` 或 `{ kind: 'given', property }`：求值不會讀到沒有的值（D498 (1)）；性質包括前提、`followUp` 和 `holds`。反例是讀得到的一組輸入，例如沒有填到期日的折價券。`isPresent` 問過、`coalesce` 給了預設值、`where` 篩過的證得出來。證明證的是「求值不會失敗」，比主張強：因為別的原因（例如除以零）會失敗時證不出來，由抽樣找。
  加上 `own: true` 只問它自己直接讀到的：它引用的（遞移地）公式和 Predicate 讀到沒有的值時當成有任意的值，其餘照原本的求值（包括它們問的 `isPresent`）；前提不變。不寫時求值停在先遇到的那一個，引用的 Predicate 自己就會讀到沒有的值時，後面還讀了什麼要看寫的順序才看得到。反例的 `inputs` 只列作者寫的名詞，在那裡照原本的定義求值也是 `VALUE_ABSENT`，但可能停在引用的那一個；自己讀到的位置看反例的 `diagnostic`。
- `{ kind: 'settled', formula }`、`{ kind: 'settled', predicate }` 或 `{ kind: 'settled', property }`：求值不會因為 `collect` 並列第一的幾筆結果不同（`ORDER_TIED`）而失敗。反例是會並列的一組輸入，例如兩位主持人優先度相同、都沒被預約過。證明的做法和 `given` 相同，證的也是「求值不會失敗」：另外會讀到沒有的值時證不出來，由抽樣找。
  加上 `own: true` 的意思也相同：它引用的公式和 Predicate 並列時當成選了位置最前面的那一筆，只問它自己寫的 `collect`。
- `{ kind: 'divided', predicate }`：這個 Predicate 自己寫的除法不會除以 0。反例是會除以 0 的一組輸入，`diagnostic` 是那個 `DIVISION_BY_ZERO`，位置在這個 Predicate 裡。引用的公式和 Predicate 求不出值（不管什麼原因）、超出宣告的範圍，或自己讀到沒有的值時，都當成有某個型別允許的值，同一個東西讀幾次都是同一個值；它們有值時照原本的。所以先遇到別的失敗、寫的順序都不影響結果；反過來，反例在原本的定義裡可能先停在別的失敗。文字的長度和格式、清單的筆數和重複的識別值、`onlyIf` 讓求值失敗的輸入看不出來，算在 `counts.failed`。
- 除了性質，上面每一種都可以加 `assume: <Predicate 名稱>`：只看這個 Predicate 求值成功而且是 true 的輸入。
- `{ kind: 'property', property }`：這個性質對所有輸入都成立，也就是沒有一組輸入的 `outcome` 是 `violated`。`unmet`、`discarded`、`failed` 的輸入不在性質的範圍裡，不算反例。
- `{ kind: 'vacuous', property }`：這個性質什麼都檢查不到，也就是沒有一組輸入的 `outcome` 是 `holds` 或 `violated`（`assume` 不會成立、第二組輸入一定超出範圍，或求值一定失敗）。這種主張的「反例」是一組走得到 `holds` 的輸入。什麼都檢查不到的性質，`property` 的主張也會是 `proved`（沒有輸入可以反駁），所以兩個要一起看；`checkExpression` 會替你看。
- `{ kind: 'fits', property }`：這個性質的 `followUp` 算出來的值都放得進名詞的型別：範圍、長度和樣式、`onlyIf`、`maxItems`、識別值不重複。放進 ref 的值超出對方識別欄位的型別也算放不進去。
- `{ kind: 'linked', property, noun }`：值都放得進型別時，`noun` 的每個 ref 都指得到第二組輸入裡的一筆。別的名詞的 ref 不看；`noun` 可以是 `followUp` 沒有改的名詞（它指到的筆被移除）。`noun` 沒有 ref，或寫在 `sourceOnly` 時是 `QUERY_INVALID`。
- `fits`、`linked` 只看前提成立、`followUp` 的每個運算式都求得出值的輸入。`sampleExpression`、`checkExpression` 的反例附上指出哪裡不合法的 `diagnostic`；`proveExpression` 的沒有，把 `inputs` 拿去問 `evaluateExpressionFollowUp` 就看得到。證明一筆一筆問：任取改過的一筆（或新增的一筆），和筆數、有沒有 `maxItems` 無關；這樣證不出來時才拿整份清單問。沒有輸入檢查得到時照樣是 `proved`，`checkExpression` 會替你看（下面「先證明，證不出再抽樣」）。

「所有輸入」是每個名詞依型別允許的值：格點上、範圍裡的數值（duration、instant 是秒數），enum 的每個值，任意的 text（和定義裡的 text 字面值都不同的值當成同一類，反例裡寫成短字串；型別有 `pattern` 時是符合的文字），集合的每個子集合（`of` 寫的集合是 0 到 `maxItems` 個不同的值），`optional` 的名詞和欄位另外包括沒有值，有 `onlyIf` 的欄位照看的欄位決定有沒有值，list 的長度從 0 到 `maxItems`。`always`、`never`、`range` 只看求值成功的輸入，求值失敗的輸入不算反例；要知道會不會失敗，用 `defined`。

求值的上限（見「上限」：位數、work、list 的筆數）不在主張的範圍裡：這些主張都不把「超過求值上限」當成反例，`proved` 也不保證超過上限的輸入求得出值。例如名詞 `x` 是沒有範圍的 integer、公式是 `x × 10` 時，`defined` 是 `proved`，但 1,000 位數的 `x` 求值會是 `EVALUATION_LIMIT`。超過上限是工具的限制，不是定義的毛病。`assume` 對所有輸入都不成立時，主張成立（沒有輸入可以反駁），所以值得另外用 `never` 檢查 `assume` 的 Predicate。

結果（`ExpressionProofResult`）是三種之一：

- `{ status: 'proved', method }`：對所有輸入成立。
- `{ status: 'counterexample', method, inputs }`：`inputs` 是一組讓主張不成立的輸入，只列主張用到的名詞，寫法和 `evaluateExpression` 的輸入相同，數值是正規形式（D369）。反例回傳前一定用 `evaluateExpression` 重算過。
- `{ status: 'incomplete', reason, method?, diagnostics }`：沒有完成。`reason` 是原因，`diagnostics` 的 `path` 指到造成的位置。

`method` 是用到的方法，依序嘗試：

1. `interval`（區間分析）：由名詞的範圍算出每個公式的值的範圍、每個 Predicate 可能的真假。只能證明，不能給反例；不看 `assume`。
2. `linear`（線性整數算術）：主張的每個部分（`all` 攤開、引用的 Predicate 看它的內容）都原樣寫在 `assume` 裡時直接成立，不用解，清單沒有 `maxItems` 也一樣；性質照第二次求值改寫之後才比，`followUp` 沒有改到 `holds` 讀的名詞時就是這樣，改到時不會當成相同。其他的把值都換成格點上的整數，求主張的否定有沒有解。沒有解是證明；有解就是反例。list 依 `maxItems` 展開成每一筆各一組變數。集合拆成每個值一個 0/1 的變數（D466）：聯集、交集、差集用精確的線性限制定義，`subset`、`isEmpty` 逐值比，`contains` 的值是名詞或欄位時用每個值一個 0/1 的變數，`count` 是 0/1 的總和。逐值的主張在 36 個值、預設的上限內證得出來；逐值的恆等式加總之後的主張（例如排容原理 `count(a ∪ b) + count(a ∩ b) = count(a) + count(b)`）放鬆問題看不出來，會用完預算，回報沒有完成。
   list 的識別欄位和 ref（D467 (2)(3)）：識別值不重複寫成存在的筆依識別值嚴格遞增（結果和筆的順序無關，所以只看排好的順序不會漏掉反例；範圍兩端都有界時只限制存在的筆）；ref 對方也在主張用到的名詞裡時，每一筆 ref 對對方的每一筆一個 0/1 的變數，這一筆存在時剛好一個是 1、而且那一筆存在、識別值相等。`{ field, follow }` 讀到的值是新的變數，等於對到的那一筆的欄位。`count(list, where)`、`forall`、`exists` 是每一筆一個 0/1 的變數，`unionOver`、`intersectOver` 逐值。規模（每個 list 的 `maxItems` 都設成 n，預設的上限）：`forall` 推出較寬的 `forall`、`exists` 推出 `count(list, where)` 至少 1、沒有符合的推出帶 `where` 的 `sum` 等於 0，都到 100 筆以上（約 0.1 秒），沿 ref 讀（兩份各 n 筆的 list）到 40 筆（約 1 秒），識別值不重複本身到 40 筆都在 50 毫秒內。

   整份清單的 `eq`、`neq` 展開成巢狀的逐筆運算，求值和證明看同一個式子：筆數相同，再加上每個位置的那一筆相同（有 `ordered`）、每一筆在另一份裡有相同的（沒有 `ordered`、有識別欄位），或每一筆在兩份裡出現的次數相同（其他的）。讀 `position` 或照位置比的，宣告了 `ordered` 的清單不能照識別值排，改成每兩筆的識別值不同。規模（預設的上限，三個純量欄位）：相同推出筆數相同，有 `ordered` 的到 100 筆（約 0.6 秒），沒有的有識別欄位到 24 筆、沒有識別欄位到 17 筆（約 0.9 秒）；相同推出加總相同，有 `ordered` 的到 40 筆，沒有的有識別欄位到 7 筆、沒有識別欄位到 2 筆。放不下的是 `incomplete`，反例多半由抽樣找到。求值時有 `ordered` 的工作量和筆數成正比，沒有的和筆數的平方成正比：四個純量欄位的兩份清單，沒有識別欄位的約 300 筆、有識別欄位的約 400 筆以內算得完，再多是 `EVALUATION_LIMIT`。

   `collect`：每一筆一個 0/1 的變數是「`where` 成立」，每一層 `orderBy` 再各有一個是「到這一層為止還排在最前面」，和一個等於那一層最前面的值的變數；並列的幾筆 `of` 都相同才求得出值。限制的數量是筆數乘以層數。選到的 record 每個欄位共用同一次選擇。清單有宣告 `ordered`、照識別欄位排過、或 `of` 就是其中一層的 `by` 時不會並列，由區間分析直接證明。規模（限定大小，沒有範圍的欄位，兩層排序；括號裡是 `maxCases` 4,096、`maxWork` 8,000,000）：沒有人比選到的更該被選 5 筆（6 筆），選到的優先度最高 8 筆（13 筆），選到的 `where` 成立 9 筆（11 筆），有人符合就選得到 32 筆（50 筆）。照 text 排的一層比較貴：再加一層 text 的識別欄位時，依序是 4 筆（5 筆）、7 筆（11 筆）、8 筆（11 筆）、8 筆（44 筆）。這裡和下面的規模是每個大小都要核對、而且算進預算時量的；現在只核對幾個大小，查到的多半一樣或更多。

   清單公式：來源的每一筆一個 0/1 的變數是「留下來」，由兩件事決定：筆數是符合的筆數和 `limit` 較小的那一個，沒有留下來的不會排在留下來的前面。先後是每兩筆比一次，所以限制的數量是筆數的平方乘以層數；照來源排好的識別欄位排、或照原本的順序時先後是固定的，不用比。`position` 是排在前面的筆數。讀它的運算直接用來源那一筆算出來的 `of`，所以清單公式接清單公式不會多出新的一筆。規模（限定大小，沒有範圍的欄位；括號裡是 `maxCases` 4,096、`maxWork` 8,000,000）：

   | 主張（留金額最高的前 N 筆，相同的照整數的識別欄位） | N 是輸入 | N 是 3 | 另外有 `where`，N 是輸入 |
   |---|---|---|---|
   | 筆數不超過 N | 42 筆（42 筆） | 50 筆（50 筆） | 35 筆（35 筆） |
   | 筆數是符合的筆數和 N 較小的那一個 | 20 筆（29 筆） | 16 筆（23 筆） | 6 筆（7 筆） |
   | 每一筆都是來源的一筆（有 `where` 時也符合它） | 12 筆（18 筆） | 12 筆（17 筆） | 10 筆（16 筆） |
   | 沒有留下來的都不比留下來的更前面 | 8 筆（11 筆） | 7 筆（9 筆） | 8 筆（11 筆） |
   | 用 `position` 說留下來的照金額排好 | 9 筆（10 筆） | 9 筆（11 筆） | 6 筆（8 筆） |
   | 把金額都改成 0，留下來的筆數不變（性質） | 19 筆（28 筆） | 13 筆（19 筆） | 6 筆（6 筆） |

   50 筆是 `checkExpression` 查的最大的大小。直接照識別欄位排（例如最新的 N 版）時依序是 50、39、17、14、17、35 筆（`maxCases` 4,096、`maxWork` 8,000,000）。最後一層改成 text 的識別欄位、又有 `where` 時貴得多，依序是 27、3、12、5、5、3 筆。兩份各自排序、有宣告 `ordered` 的清單公式整份比，4 筆就可能用完預設的預算。

   `concat`：每一份各自照上面的寫法翻，再把每一份的每一筆接成一份；讀它的運算大小照各份筆數的和算。識別值要兩筆兩筆比不同，只有同一份裡直接取自來源識別欄位的那幾對不用比。`position` 是前面每一份留下來的筆數，加上在自己那一份裡的名次。規模（「移除這一批取代的，再加上這一批裡有寫鍵的」，兩份清單各 n 筆，text 的識別欄位；括號裡是 `maxCases` 4,096、`maxWork` 8,000,000）：求得出值，也就是識別值不重複，9 筆（13 筆）；用 `count` 說每個識別值只有一筆，4 筆（5 筆）；寫了鍵的每一筆都在結果裡，19 筆（25 筆）。

   裝文字、整數和識別值的集合：每一個值是清單的一筆，照上面清單的寫法翻，所以 `contains` 是 `exists`，`subset` 是 `forall` 裡面有 `exists`。寫出來的 `union`、`intersect`、`difference` 和 `if` 直接換成元素要符合的條件，一個套一個時大小照加的，不會相乘；同一個運算式自己寫兩次還是兩份。規模（每個集合 n 個值；依序是文字、整數、識別值，最後一欄是 `maxCases` 4,096、`maxWork` 8,000,000）：

   | 主張 | 預設的上限 | 放大的上限 |
   |---|---|---|
   | `a ⊆ a ∪ b`、`a ∩ b ⊆ a` | 35、35、35 | 35、35、35 |
   | `w` 在 `a ∪ b` 裡，就在 `a` 或 `b` 裡 | 100、60、100 | 100、100、100 |
   | `count(a ∪ b) ≤ count(a) + count(b)`、`count(a − b) ≤ count(a)` | 20、28、20 | 25、35、25 |
   | `a ⊆ b`、`b ⊆ c` 推出 `a ⊆ c` | 3、3、3 | 4、4、4 |
   | n 筆、每筆最多 2 個值：每一筆的集合都在 `unionOver` 裡 | 26、26、26 | 30、30、30 |
   | 性質：`a` 換成 `a ∪ b` 之後 `b ⊆ a` | 9、11、9 | 13、14、13 |
   | 性質：`a` 換成 `a − b` 之後和 `b` 沒有交集 | 10、12、10 | 14、16、14 |

   都在 1.4 秒（放大的上限 2 秒）以內。求值時兩個集合的運算工作量和兩邊個數的乘積成正比，`subset` 大約各 550 個值以內算得完，再多是 `EVALUATION_LIMIT`。

   逐筆的運算放在另一個裡面時，裡面那一個對外面的每一筆各展開一次，所以大小相乘。規模（預設的上限，每份清單都 n 筆）：「每個檔案都有一位已核准的 owner」推出「每個檔案都有 owner」（三份清單，三層）到 11 筆（約 0.3 秒）；每一筆裡面的清單，兩層 `forall` 推出較寬的兩層 `forall` 到 20 筆（約 0.5 秒）。

   文字的樣式、`foldCase` 和先後（D497）：對字面值直接算；對「和字面值都不同」的文字，符不符合一個樣式、`foldCase` 的結果和先後的名次是未知數，只保證同一段文字、同一個樣式的結果相同，加上 `foldCase` 換過再換不變、先後是全序。**兩個不同的樣式之間的關係不推**：`[a-m]+` 符合時 `[a-z]+` 一定符合，證不出來，只到抽樣。反例要換回實際的文字，湊不出來時是 `unconfirmed`。規模（`maxCases` 4,096、`maxWork` 8,000,000，識別欄位是有 `pattern` 的 text）：「有一筆的 `key` 等於 x，x 就符合同一個樣式」到 80 筆（約 0.7 秒）；兩邊都 `foldCase` 再比「有一筆和 x 相同」只到 1 筆，2 筆以上只到抽樣。用到的名詞合起來超過 100 段文字（list 的每一筆、每個 text 欄位各算一段）時不寫出證明，直接是 `budget`。

   text 公式的值可能超過宣告的 `maxLength` 時，每一段「和字面值都不同」的文字另外有長度，超過的輸入是 `range`、`defined` 的反例；抽樣也會試長度剛好在上限和多一個字元的文字，定義用到 `unicode` 時加上本來放得進、換過才超過的（`ß`、`ΐ`；`maxLength` 在 1,000 以內時）。用完預算時會再用比較寬的寫法找一到三次（主張只問「求值成功」的公式不寫長度和樣式的限制；只看主張；只看前提），採用其中的證明和求值器確認過的反例，所以這種主張用完預算的時間最多是四倍。

   證出來的主張（兩種方法都是）回傳前先核對：拿 10 組合法的輸入（每個位置的兩端、空的和取滿的 list、可以沒有值的全部沒有值，最多 7 組，其餘隨機；同一份定義每次都一樣），求值的結果不能是反例；`linear` 另外把名詞的變數定成這組輸入，編碼的限制要有解。編碼寫錯時限制會排除一部分或全部的合法輸入，剩下的裡面找不到反例，什麼都「證得出來」；核對不過時回報 `unconfirmed`，不當成證明。照位置比兩份清單的，核對也要不少工作量：每一組最多 1,000,000，合起來最多 2,000,000，算進主張的 `maxWork`，用完就不再核對剩下的；一組都沒有核對完時回報 `budget`。限定大小的證明一個大小一個大小往上做，更大的大小涵蓋小的，所以只在兩種大小核對：有一組輸入剛好取滿的（取滿時才看得出來的錯在這裡），和最後的結論用的大小；最後的沒過時再做一次，在每個大小都核對，停在沒過的前一個。最後那一次的工作量不算進 `maxWork`（照樣最多 2,000,000）。這是抽查：只排除少數輸入、10 組裡剛好沒有的，看不出來。量到的成本：隨機的小定義每個主張平均 0.4–0.7 毫秒，用到 list、時間的測試平均 4–7 毫秒，最慢的一個約 0.09 秒；同一份定義的輸入只產生一次。

沒有完成的原因（`reason`）：

| `reason` | diagnostic code | 意思 |
|---|---|---|
| `invalid` | `DEFINITION_NOT_VALIDATED`、`QUERY_INVALID` | handle 不是 `defineExpression` 回傳的，或主張指到不存在的名稱。沒有 `method` |
| `nonlinear` | `PROOF_UNSUPPORTED` | 主張依賴兩個都隨輸入改變的值相乘，或除以隨輸入改變的值，而且區間分析證不出來 |
| `unbounded-list` | `PROOF_UNSUPPORTED` | 主張依賴的 `sum`、`count`、`forall`、`exists`、`unionOver`、`intersectOver`、`collect` 用到沒有 `maxItems` 的 list，或沿 ref 讀到這樣的 list；`of` 寫的集合沒有上限時也是 |
| `unsupported` | `PROOF_UNSUPPORTED` | 性質的第二次求值沿 ref 讀，而 `followUp` 改到它讀到的 list 或 ref 欄位（第二組輸入的參照完整性不在證明裡）。抽樣照常檢查 |
| `budget` | `PROOF_LIMIT` | 用完上限（見下） |
| `unconfirmed` | `PROOF_LIMIT` | 找到的反例用 `evaluateExpression` 重算時沒有成立，例如反例的 list 比求值的 `maxListItems` 長，或性質的 `followUp` 改了識別欄位或 ref、第二組輸入違反參照完整性而被捨棄。證明沒有通過上面的核對時也是，訊息會寫明是證明層的錯 |

乘以常數、除以常數、`round`（六種捨入方式）、`min`、`max`、`if`、`sum`（含 `where`）、list 的 `count`、`unionOver`、`intersectOver`、`collect`、`{ field, follow }` 和所有的 Predicate（包括 `forall`、`exists`）都在片段裡。「常數」是不隨輸入改變的值：字面值，以及字面值的加減乘除、`round`、`min`、`max`。沒有完成不代表主張不成立，只代表這一層證據拿不到。

`DEFAULT_EXPRESSION_PROOF_LIMITS`（數值是暫定的），一次 `proveExpression` 的上限：

- `maxNodes` 10,000：搜尋的節點數。
  先拆哪個情況決定要找幾種，沒有一種拆法對所有的主張都好，所以兩種輪流做，先有答案的算數：一種選項少的先拆、照寫的順序（巢狀的逐筆運算和 `collect` 是先拆最不容易成立的），加總類靠它；另一種只拆放鬆問題的解還不滿足的，量詞、沿 ref 讀和集合靠它。輪流照工作量算，不看時間，結果固定。`maxNodes` 和 `maxCases` 每一種各算各的，`maxWork` 是合計。
- `maxCases` 1,024：拆情況的次數（比較、捨入、`if`、`min`、`max`、`any` 各拆成幾種情況）。情況是照公式的結構拆的，和輸入有幾組無關，所以值域很小的定義也可能用完：隨機產生的小定義上量到大約千分之一的主張會這樣。
- `maxWork` 2,000,000：解線性限制式和用界收緊的運算量（每動或每看一個係數算 1）。
- `maxVariables` 2,000：整數變數的個數：名詞、list 展開的每一筆（有沒有這一筆、每個欄位各一個）和捨入、`min`、`max`、`if`、`sum` 用到的輔助變數。
- `maxSize` 100,000：主張換成的限制式的節點數。

在新編譯的 handle 上，同樣的主張和上限，結果一定相同，包含反例的內容。同一個 handle 上問過的問題會沿用上次的搜尋和核對，不重算（「求值不會失敗」、`given` 和 `settled` 問的是同一個問題，限定大小時也常常重問同樣的大小）：上限相同，或 `maxVariables`、`maxSize` 相同、上次沒有碰到上限、這次的上限也放得下它用掉的才沿用，所以沿用的結果和重算相同。只有 `fits`、`linked` 會受先前問過的影響：證過一次之後，用更小的上限再問也回報 `proved`。

### 值的範圍

`analyzeExpressionRanges(handle)` 回傳區間分析的結果：`formulas` 裡每個公式是 `{ type: 'number', min?, max? }`（沒有 `min` 或 `max` 是那一邊沒有界）、`{ type: 'duration' | 'instant', min?, max? }`（兩端寫 ISO 8601）、`{ type: 'boolean', mayBeTrue, mayBeFalse }`、`{ type: 'enum', values }`、`{ type: 'text', values? }`（只有知道可能的值時才有 `values`）或 `{ type: 'set', values }`（可能放進去的值），公式是 list 時是 `{ type: 'list' }`（不列每個欄位的範圍），公式是 record 時是 `{ type: 'record', fields }`，每個欄位各一個，裡面的清單只寫 `{ type: 'list' }`（不分析有哪幾筆）。`predicates` 裡每個 Predicate 是 `{ mayBeTrue, mayBeFalse }`。範圍是保守的：求值成功時的值一定在裡面，但範圍裡的值不一定都出現。數值公式的範圍不會超出宣告的 `min`、`max`。

## 抽樣檢查

證明層處理不了的主張（例如單價乘數量）用抽樣補：`sampleExpression(handle, claim, { seed?, samples?, shrinkSteps?, thresholds? })` 依型別產生合法的輸入，一組一組用求值器檢查同一種主張（寫法和 `proveExpression` 的主張相同），找到反例時縮小（D347 第 1 點）。抽樣通過只是沒有找到反例，不是證明。

樣本依序是：

1. 角落：每個名詞都取範圍的下界或上界，list 是空的、一筆或取到上限（`maxItems`，最多 32 筆；沒有 `maxItems` 時 8 筆）。有 `optional` 的名詞或欄位時，另外有全部沒有值的。
2. 一次只動一個位置：其他名詞留在下界，一個數值的名詞或欄位輪流取它的候選值。候選值是範圍的兩端、0、`thresholds` 給的門檻和定義裡每個數值常數（比較的門檻、宣告的範圍），各取格點上的本身和兩側；幣別和單位跟這個位置相同的常數排在前面。定義用到樣式或 `foldCase` 時，text 的名詞或欄位也輪流取：每個樣式的重複次數剛好在上下限和差一次的文字，和只差大小寫的字面值（D497）。`optional` 的位置先試沒有值。這一段最多用一半的 `samples`。
3. 隨機：每個數值一半的機會取候選值，其餘取靠近 0 的值或整個範圍裡的值；沒有界的那一邊最遠到 18 位數。純量的 enum 和 boolean 輪流取每個值。duration、instant 照秒數產生；text 從定義裡的 text 字面值和幾個不同的短字串裡取，定義用到樣式時加上由樣式反過來產生的文字（符合的、次數剛好在重複的下限和上限的、差一個字的），用到 `foldCase` 時加上只差大小寫的，型別有 `pattern` 時只留符合的（D497）；集合是任意的子集合。`optional` 的一半沒有值。被 `collect` 排序的 list 一半的機會讓一些筆照抄前一筆排序用的欄位，並列時的樣子才抽得到。

每個樣本都先修成符合參照完整性的輸入（D467 (2)）：識別值重複的筆從原本的值往上、往下輪流找最近沒用過的值（enum、text 依候選值的順序），找不到時拿掉那一筆；ref 指不到的筆依筆的位置改指對方的某一筆，對方沒有任何一筆時拿掉；拿掉一筆可能讓指到它的 ref 指不到，所以重複到沒有變化為止。只有對方也在樣本裡時才修 ref，和求值相同。

門檻只認定義裡寫出來的數值：比較的一邊是算式時（例如 `x × 3 ≥ 100`），候選值是 100 的兩側，不會反推成 `x` 的 33 和 34。這種門檻落在線性的片段裡時由證明層處理；其餘的可以用 `thresholds` 補。`thresholds` 是呼叫端另外知道的門檻（十進位字串），例如決策表的區間端點。亂數只由 `seed` 決定：同一個 handle、主張和設定，樣本、反例和縮小的結果一定相同。沒給 `seed` 時用定義的內容算（key 的順序不影響），所以同一份定義每次檢查的結果相同（D328）。定義裡的名稱也算內容：名稱是隨機的 ID 時，呼叫端要先換成由內容決定的名稱，結果才不會隨 ID 改變。

前提很少成立時（「指到同一間」「時間相接」這種條件要好幾個值剛好對得上），照範圍抽的樣本幾乎都檢查不到主張。前提擋掉樣本、檢查到的不到一半時，另外從前提成立的輸入出發：由證明層找每份 list 最多 1、2、4 筆的輸入（`limits` 的八分之一），加上已經檢查到的樣本，每次改一到三個地方（換一個值、照抄別的欄位的值、文字換掉或多寫少寫一個字、多一筆、少一筆），重複的不算，直到檢查到的有 `samples` 的一半，或多試了 `samples` 的四倍。照範圍抽的那一輪照舊，所以原本找得到的反例都還在。

檢查到主張的樣本至少要有 `MIN_CHECKED_SAMPLES`（10，D526）個才算抽樣通過；總共抽的比它少時，每一個都要檢查到。前提擋掉一部分樣本時，重複的只算一個。不夠時，讀的名詞都是純量的主張再看還有沒有別種：合法的輸入在樣本數的 10 倍以內就全部檢查一次，否則一組一組問證明層還有沒有別種前提成立的輸入，找到的也檢查；證明了沒有別種時是通過，另外寫 `exhausted: true`。讀到 list 時不判斷，讀到集合、又列不完時也不問，照報沒有完成。

結果（`ExpressionSampleResult`）：

- `{ status: 'passed', counts, distinct?, exhausted? }`：檢查到的樣本都沒有反例。前提擋掉一部分樣本、檢查到的又有重複時，`distinct` 是有幾種不同的輸入。
- `{ status: 'counterexample', inputs, followUp?, diagnostic?, minimal, counts }`：`inputs` 是縮小之後的反例，寫法和 `proveExpression` 的反例相同；主張是性質時 `followUp` 是它的第二組輸入；主張是 `given`、`settled`、`divided` 時 `diagnostic` 是在那裡讀到沒有的值、並列、除以 0 的診斷，問性質的 `defined` 時是求不出值的診斷，`fits`、`linked` 時是不合法的地方。`minimal` 是 true 時反例是局部最小：拿掉 list 的任何一筆、任何一個數值往 0 走一格（範圍不含 0 時往最靠近 0 的一端）、enum 換成排在前面的值、boolean 從 true 換成 false，都不再是反例。縮小最多試 `shrinkSteps` 個候選，先用完時 `minimal` 是 false。
- `{ status: 'incomplete', reason, counts?, distinct?, diagnostics }`：沒有完成。`few-samples` 一定有 `distinct`。

`counts` 是樣本的去向：`samples` 是總數，`checked` 是檢查到主張的，`unmet` 是前提不成立的，`discarded` 是性質的第二組輸入超出範圍的（D361），`failed` 是求值失敗而主張不把它當反例的，`limited` 是超過求值上限的。

| `reason` | diagnostic code | 意思 |
|---|---|---|
| `invalid` | `DEFINITION_NOT_VALIDATED`、`QUERY_INVALID` | handle 不是 `defineExpression` 回傳的，或主張指到不存在的名稱 |
| `no-samples` | `SAMPLE_LIMIT` | 沒有任何樣本檢查到主張：全部是前提不成立、被捨棄或求值失敗（D361）。合法的輸入不多（最多樣本數的 10 倍，沒有 list）而且每一種都看過、前提都不成立時，另外有 `exhausted: true`：沒有任何輸入符合前提 |
| `few-samples` | `SAMPLE_LIMIT` | 檢查到主張的樣本太少（`MIN_CHECKED_SAMPLES`），沒有反例，也不知道還有沒有別種（D526） |
| `limit` | `EVALUATION_LIMIT` | 主張是 `defined`，而且有樣本超過求值的上限。上限不在主張的範圍裡，所以這個樣本沒有檢查到，不能算通過（D395） |
| `budget` | `SAMPLE_LIMIT` | 比對樣式的步數用完（見下面「上限」），沒有檢查完全部的樣本，檢查過的也沒有反例。`counts.samples` 是檢查了幾個（D497） |

`DEFAULT_EXPRESSION_SAMPLING`（數值是暫定的）：`samples` 200、`shrinkSteps` 500。

### 先證明，證不出再抽樣

`checkExpression(handle, claim, { limits?, seed?, samples?, shrinkSteps?, thresholds? })` 把兩層接起來（D347 第 4 點）：先呼叫 `proveExpression`（`limits` 是它的上限），證不出來才抽樣。證明先用八分之一的上限試一次，做不完就先抽樣，抽樣沒有反例才用完整的上限再證；證得出什麼不受影響，難證的錯主張不用等預算用完。結果（`ExpressionCheckResult`）：

- `{ status: 'proved', method }`：證明。
- `{ status: 'counterexample', found, inputs, followUp?, diagnostic?, minimal, counts? }`：反例，縮小過。`found` 是 `proof`（證明層找到的）或 `sample`（抽樣找到的，另外帶 `counts`）。
- `{ status: 'sampled', proof, counts, distinct?, exhausted?, bounded? }`：證不出來，抽樣沒有反例；或限定大小全部成立（`bounded` 沒有 `unreached`），這時抽樣碰不碰得到前提都一樣，`counts.checked` 可能是 0。`proof` 是證不出來的原因：`{ reason, diagnostics }`，和 `proveExpression` 沒有完成時相同。
  - `bounded` 是限定大小（D496 (2)）：`{ size, unreached? }`，每份 list 最多 `size` 筆的合法輸入裡主張全部成立，更多筆沒有查完。原因是 `budget` 或 `unbounded-list`、主張讀 list、而且至少查完 1 筆時才有。
  - 做法：從 0 筆往上一個大小一個大小證明，所有的大小共用一份 `limits`，最多查到 50 筆。數值照舊是整個範圍；限定的是輸入，不是 `maxItems`，也不限制性質的第二組輸入。途中找到的反例筆數最少，回報成 `counterexample`（`found: 'proof'`）。
  - `unreached` 有寫時不能當成查到了：這個大小裡，前提沒有成立過（`premise`），或有和 list 有關的門檻碰不到（`threshold`），或在另一份 `limits` 裡沒有確認碰得到。門檻是比較（`in` 的每個數值各算一個）的兩邊相等，或兩邊各有輸入（嚴格的比較和 `neq` 差一格也算）、`min`／`max` 換運算元的地方、捨入的結果離開 0、`collect` 有兩筆符合（只有一筆時看不出排序和並列）、清單公式的 `limit` 真的截掉過、`range` 和 `defined` 的主張看的公式宣告的上下界。逐筆的比較讀到 list 的值時問有沒有一筆碰得到，只讀欄位和純量的不算；區間分析已經排除的也不算。例子：名額至少 60 個時，50 筆以內怎樣都不會超收。
  - 已知的限制：門檻一個一個問，合起來才要緊的看不出來，捨入也看不完整（兩邊相等之後還要再很多筆才跨過去，例如 `ceil(n/60) <= 1`，1 筆就相等、61 筆才超過；或捨入同時加了別的數）。這兩種可能沒有寫 `unreached`；被前提擋住的門檻、兩邊永遠差一截的比較會寫成碰不到。
- `{ status: 'incomplete', reason, proof?, counts?, distinct?, bounded?, diagnostics }`：主張不合法，或證不出來、抽樣也沒有完成。`bounded` 這時一定有 `unreached`。
- `{ status: 'incomplete', reason: 'vacuous', method }`：主張是性質，而且證明了它什麼都檢查不到（`vacuous` 的主張是 `proved`，`method` 是那個證明的方法）：前提不會成立、第二組輸入一定超出範圍，或求值一定失敗（D360 第 2 點、D361）。這種性質沒有反例，但不算證明。

性質是 `proved` 時只保證沒有反例，不保證有輸入走得到 `holds`：證不出「什麼都檢查不到」時照樣是 `proved`。要確定走得到，問 `vacuous` 的主張，它的反例就是一組走得到的輸入。

`fits`、`linked` 是 `proved` 時保證真的有輸入檢查得到：證明了沒有這種輸入時是 `vacuous`；證不出來時另外用證明層和抽樣找一組，找不到就是 `{ status: 'incomplete', reason: 'no-samples' }`。

## `if` 的分支走不走得到

`analyzeExpressionBranches(handle, { seed?, samples?, thresholds?, limits? })` 對每個公式和 Predicate 裡的每個 `if`，回答兩個分支各自走不走得到（D347 第 1 點 (b)）。「走得到」是指有一組合法輸入，直接求這個公式（或 Predicate）求得出值，而且求值時走過這個分支；求值失敗的輸入不算。所以只有求值失敗的輸入才走得進去的分支（例如這個分支算出來的值一定超出公式宣告的範圍）也是走不到：它不會出現在任何結果裡，那個失敗本身由 `range`、`defined` 的主張回報。性質裡的 `if` 不看。

先抽樣（設定和抽樣檢查相同，每個公式各抽一次，只給它用到的名詞），沒走到的分支再問證明層（`limits` 是證明的上限）。結果是 `{ success: true, branches }`，照公式、Predicate 在定義裡的順序和 `if` 在運算式裡的順序排，每個 `if` 先 `then` 再 `else`。每一項（`ExpressionBranch`）有 `path`（那個 `if` 的位置）和 `branch`，再加上：

- `{ status: 'reached', found, inputs }`：走得到。`inputs` 是一組走得到的輸入，`found` 是 `sample` 或 `proof`。
- `{ status: 'unreachable', method }`：證明沒有輸入走得到，`method` 和 `proveExpression` 的相同。這個分支寫了等於沒寫。
- `{ status: 'unknown', reason, diagnostics }`：抽樣沒走到，也證不出走不到；`reason` 和 `diagnostics` 是證明沒有完成的原因。只是還不知道，不代表走不到。

handle 不合法時是 `{ success: false, diagnostics }`（`DEFINITION_NOT_VALIDATED`）。


## 落在比較的切換點上的輸入

`findExpressionBoundaryInputs(handle, points, { seed?, samples?, thresholds?, shrinkSteps?, limits? })` 對每個切換點各找一組合法輸入。一個切換點是 `{ path, step }`：`path` 是公式或 Predicate 裡一個數值比較的位置（`getExpressionComparisons` 列的、`operand` 是 `number` 的那些；性質裡的和 `in` 不算），`step` 是 `-1`、`0` 或 `1`。「落在切換點上」是指直接求比較所在的公式（或 Predicate）求得出值，求值時算到這個比較，而且兩邊的差（左邊減右邊）剛好是 `step × 10^-scale`，`scale` 是 `getExpressionComparisons` 給的那個。例如 `amount ≥ 1000`（整數）的三個切換點是 `amount` 等於 999、1000、1001。比較在 `sum` 裡時，只要有一筆明細落在上面就算。

作法和 `if` 的分支相同：先抽樣（每個公式各抽一次），沒碰到的再問證明層，證明層找到的輸入用求值器確認過才回報。結果是 `{ success: true, points }`，順序和要求的相同，每一項（`ExpressionBoundaryInputs`）是：

- `{ status: 'found', found, inputs, minimal }`：`inputs` 是落在切換點上的一組輸入（那個公式或 Predicate 用到的名詞），已經縮小；縮到局部最小時 `minimal` 是 true。`found` 是 `sample` 或 `proof`。
- `{ status: 'unreachable', method }`：證明沒有合法輸入落在這個切換點上（例如名詞的下限是 0，`amount ≥ 0` 的 `-1` 就沒有），`method` 和 `proveExpression` 的相同。
- `{ status: 'unknown', reason, diagnostics }`：抽樣沒碰到，也證不出沒有；只是還不知道。

`points` 裡有不是數值比較的位置、或 `step` 不是這三個值時，整個要求不成立：`{ success: false, diagnostics }`，診斷碼是 `QUERY_INVALID`。同一份定義、要求和設定，結果一定相同。

## 結構上的單調性

`analyzeExpressionMonotonicity(handle)` 從公式的結構推出「這個輸入變大，結果不會變小（或不會變大）」（D347 第 1 點 (b)）。推得出來的就是證明：不抽樣，也不會有反例。結果是 `{ success: true, monotonic }`，照公式在定義裡的順序排，每一項（`ExpressionMonotonicity`）是 `{ formula, noun, field?, direction }`：

- `noun` 是數值名詞：它的值變大。
- `noun` 是 list、有 `field`：其中一筆的這個數值欄位變大。
- `noun` 是 list、沒有 `field`：多一筆明細。
- `noun` 是 `of` 寫的集合：多一個值（例如 `count` 這個集合）。`values` 寫的集合不列。

`direction` 是 `nondecreasing`（結果不會變小）或 `nonincreasing`（結果不會變大）。意思是：任兩組合法輸入只差在這個輸入，公式在兩組上都求得出值時，結果照這個方向排。例如各項不是負數的 `sum`，多一筆明細、或任何一筆的金額變大，結果都不會變小。

沒有列的組合是推不出來，或公式和那個輸入無關，不代表不單調。`position` 不推：在前面插一筆時後面的位置都會變。公式是 record 的，和 record 裡面的欄位不列（讀這些欄位的數值公式照樣列它和其他輸入的關係）。推不出來的情況：`if` 的條件或 `sum` 的篩選條件和這個輸入有關；乘除的另一邊可能是正的也可能是負的；同一個輸入在兩邊的方向相反。只看數值的公式。

## Mutant

Mutant 是把定義改一處的版本，用來問「手上的測試向量分不分得出這個改動」（D345 第 4 點）。分不出來的 mutant 存活，表示門檻或常數附近少了向量。

`generateExpressionMutants(handle, { limit?, within? })` 產生 mutant，回傳 `{ success: true, mutants, truncated }`。每個 mutant（`ExpressionMutant`）有 `path`（改的位置）、`change`、`before`、`after` 和 `definition`（改過的整份定義，可以直接交給 `defineExpression`）。一次只改一處：

- 數值字面值減一個格點（`decrease`）或加一個格點（`increase`）；`before` 和 `after` 是字面值。字面值直接是比較的一邊時，格點取另一邊的小數位數：另一邊的值只落在那個格點上，移得比它細分不出來（整數和 `1.5` 比，移成 `1.4`、`1.6` 都和原本的等價，所以移成 `0.5`、`2.5`）；`in` 的選項照被測的那一邊。這裡的小數位數是型別上的：另一邊是 `x × 10` 這種實際上只落在更粗的格點上的算式時，移一格可能還是等價。其他位置（算式裡的常數）用字面值的值自己的小數位數（`2.0` 是 0 位）。整數字面值移到小數格點上時型別改成 decimal；幣別和單位不變。duration、instant 的字面值也算數值字面值：依秒數移一個格點（例如和 scale 0 的 instant 比較時移一秒），`after` 寫成正規的 ISO 8601（`P1D` 移成 `PT23H59M59S`、`P1DT1S`）；instant 移出可以寫的範圍（0001–9999 年）的那一邊不產生。
- 大小比較互換比較子（`toggle`）：`gte` 和 `gt` 互換、`lte` 和 `lt` 互換；`before` 和 `after` 是比較子。只在比較的兩邊都不直接是數值字面值時產生：有字面值時，在格點上 `gte v` 就是 `gt v − 格點`，和改字面值是同一個 mutant。`eq`、`neq` 不換。
- 量詞互換（`quantifier`）：`forall` 和 `exists` 互換，其他照舊；`before` 和 `after` 是量詞（D487 (2)）。
- `matches` 的樣式改一處重複的次數（`pattern`）：下限、上限各少一次、多一次（`{2,20}` 改成 `{1,20}`、`{3,20}`、`{2,19}`、`{2,21}`，`+` 改成 `*`、`{2,}`）；`before` 和 `after` 是整個樣式。改了之後符合的文字完全相同的，和展開後太大、收不下的都不產生。型別的 `pattern` 不改（D497）。
- 拿掉 `foldCase`（`caseSensitive`）：`before` 是它的 `letters`，`after` 是 `none`（D497）。
- `collect`（取第一筆的和清單公式的）少一層排序（`orderKey`，`before` 是那一層的方向，`after` 是 `none`）、一層排序反向（`direction`，`before` 和 `after` 是 `asc`、`desc`）、拿掉 `where`（`where`，`before` 是 `where`，`after` 是 `none`）。前兩種的 `path` 是 `orderBy` 的那一項，第三種是 `where`；拿掉的內容在原本的定義裡同一個位置。只有一層、清單又沒有宣告 `ordered` 時不產生「少一層」（清單公式要有 `limit` 或型別有 `ordered` 時才需要順序）。`concat` 的每一份各自這樣改，不改份數和先後。`limit` 裡的字面值照數值字面值改，改成負的不產生。

順序是公式在前、Predicate 在後，各照定義裡的順序；同一個運算式裡由外到內、由左到右。性質不改，改過的定義裡性質照舊。改了之後通不過 `defineExpression` 的不產生；除數改成 0 通得過，照樣產生，它在每一組輸入上都是求值失敗。最多產生 `limit` 個（預設 `DEFAULT_EXPRESSION_MUTANT_LIMIT`，200，數值是暫定的），還有更多時 `truncated` 是 true。

`within` 是 `{ formulas?, predicates? }`，各是名稱的陣列：給了的話只改列出的公式和 Predicate 裡的位置（沒列的那一種一個都不改），`limit` 只算它們的。一份定義裡只有一部分是要量的對象、其餘是它依賴的東西時用它；判斷時向量照樣看整份定義，所以依賴它的公式的預期值也抓得到它的 mutant。

`assessExpressionMutants(handle, vectors, { limit?, within?, limits?, seed?, samples?, shrinkSteps?, thresholds? })` 判斷每個 mutant 的下場。`vectors` 是測試向量，每個是 `{ inputs, formulas?, predicates? }`：一組輸入，加上預期的公式值（十進位字串、enum 值、text、ISO 8601 的時間、集合的值的陣列、boolean，record 是列出有值的欄位的物件，清單公式的結果和 record 裡面的清單是物件的陣列）和 Predicate 值（boolean）。向量在一份定義上「一致」是指寫到的每個公式和 Predicate 都求得出值，而且和預期相同；數值依數學上的值比較（`'500.0'` 等於 `500`），時間依秒數比較（`PT24H` 等於 `P1D`），集合不管順序。record 裡的清單照它自己有沒有宣告 `ordered` 比：有宣告的順序不同就是不一致，沒有宣告的只有順序不同還是一致。在原本的定義上就不一致的向量不用。同一套比法另外匯出成 `compareExpressionValue(handle, formula, value, expected)`，結果是 `same`、`unordered` 或 `different`。`unordered` 也算相同：只有沒有宣告 `ordered` 的清單順序不同，另外分出來讓呼叫端可以提醒「這份清單沒有宣告順序」。向量從哪裡來是呼叫端的事。

結果是 `{ success: true, status, truncated, results }`，`results` 照產生的順序，每一項是 `mutant`（`path`、`change`、`before`、`after`）加上：

- `{ verdict: 'killed', vector }`：抓到了。`vector` 是第一個在 mutant 上變成不一致的向量的索引。
- `{ verdict: 'equivalent', method }`：等價，不算存活。「等價」是指原本求得出值的每一組合法輸入，mutant 也求得出相同的值，所以沒有向量抓得到。`method` 是 `interval`（區間分析看得出來：改的位置求值時走不到，或它外面有一層的值在兩邊都確定而且相同、改過之後也不會失敗）或 `linear`（證明層用線性整數算術證出來的）。
- `{ verdict: 'survived', found, witness, minimal }`：存活。`witness` 是一組分得出兩邊的輸入：`inputs`、`formula` 或 `predicate`（看哪一個）、`before`（原本的值）和 `after`（mutant 的結果，可能是求值失敗）。可以拿它補成向量（D360）。`found` 是 `sample`（抽樣找到的）或 `proof`（證明層找到的），`minimal` 的意思和抽樣檢查的反例相同。
- `{ verdict: 'unknown', reason, diagnostics }`：抽樣沒找到分得出來的輸入，也證不出等價；`reason` 和 `diagnostics` 是證明沒有完成的原因。比對樣式的步數在輪到這個 mutant 之前就用完時也是（`budget`、`SAMPLE_LIMIT`）。

判斷的順序是向量、區間分析、抽樣、證明。抽樣只給被改的那個公式（或 Predicate）用到的名詞，設定和抽樣檢查相同；`limits` 是證明的上限。有任何一個 `unknown` 時 `status` 是 `incomplete`，否則是 `complete`。同一個 handle、向量和設定，結果一定相同。

handle 不合法時兩個函式都是 `{ success: false, diagnostics }`（`DEFINITION_NOT_VALIDATED`）；向量的寫法不對，或指到不存在的公式、Predicate 時是 `QUERY_INVALID`，`path` 從 `vectors` 開始；`within` 的寫法不對，或列了不存在的名稱時也是 `QUERY_INVALID`，`path` 從 `within` 開始。`limit` 不是非負整數時丟出 `RangeError`。

## record 的做法

型別檢查看得懂巢狀的 record；求值、值域、證明、抽樣、性質、分支、切換點和 mutant 都在展開成純量的定義上算（`src/expression/lowering.ts`），對外的函式把輸入、結果、反例和診斷的位置換回作者寫的（`record-map.ts`、`recorded.ts`）。沒有用到 record 和清單公式的定義不經過這一層。

- 名詞 `r` 的欄位變成 `r.a`、`r.c.d`，可以不給的 record 多一個標記 `r#record`。裡面的欄位用型別的 `within`（外層的標記）和 `tied`（必填，和外層一起有或沒有）記住限制；抽樣、縮小反例和線性編碼都照它，產生的輸入才合法。
- 公式 `f` 的每個欄位各一個公式，加上 `f#body`（整筆有沒有給）和 `f#record`（求得出值就是整筆求得出值）；讀 `f` 的任何欄位都先要 `f#record`。好幾個欄位都求不出值時，回報的原因和清單的好幾筆相同（讀到沒有的值、除以 0、超出範圍依序；同一種時固定取其中一個），和欄位寫的順序無關。
- record 名詞 `order` 裡的清單 `lines` 變成 list 名詞 `order.lines`，逐筆的運算直接讀它；經過的 record 和清單自己有沒有給，由運算外面的檢查先問。整份清單當成一個值時用代號 `order.lines#list`：一個 enum，值是清單的名稱，有值就是有給，公式選到哪一份就是哪一個名稱，求完值再換成那一份的每一筆。運算式不會改清單的內容，所以知道是哪一份就夠了。
- list 的每一筆裡面的清單，全部的筆接成一份 list 名詞（`orders.lines`），每一筆多一個欄位記住自己屬於外面第幾筆（`#owner`）；逐筆的運算讀它時只看屬於外面那一筆的。識別值和 `maxItems` 照每一份各自算。沒有運算式讀到內容時，反例和樣本裡寫成空的；性質的第二組輸入照原本的內容寫。
- 公式一個接一個組 `record` 時，線性編碼裡同樣的條件只留一份，太大的「或」用一個變數代表，大小不會隨層數相乘。每一層都可以不給的疊到十幾層時，證明仍可能用完預算（`incomplete`）。
- `range` 對每個欄位各問一次，每個都證得出來才是證明。只看那個欄位自己的運算式：別的欄位求不出值的輸入照樣算，所以反例的輸入整筆求值可能先因為別的原因失敗（那個原因由 `defined` 報）；其他主張問 `f#record`。`if` 的分支和比較可能展開成好幾份：走到其中一份就是走到，每一份都證明走不到才是走不到。巢狀的整筆比較份數會相乘，所以最多逐份問 8 次，更多時合成一個問題（走到其中任何一份）：次數有上限，但合成的比較難證，可能是 `unknown`。

- `collect` 選到的一筆，每個欄位各是一個只有 `of` 不同的 `collect`；求值和證明都只選一次，所以每個欄位一定是同一筆的。並列時每個欄位各自看相不相同，整筆求得出值要每個欄位都相同。
- 清單公式 `f` 還是一個公式，型別的欄位和 list 名詞一樣展開，`of` 是每個展開的欄位各一個運算式；讀它的運算和讀 list 名詞一樣寫 `"list": "f"`。`concat` 的每一份各自這樣展開，留在 `args` 裡。

這些名稱都不會出現在對外的結果裡。

## `edit` 的做法

型別檢查看的是作者寫的 `edit`；通過之後，`src/expression/edits.ts` 在改寫集合和展開 record 之前把它換成既有的東西，後面沒有另外的語意和編碼。沒有用到 `edit` 和整份換掉的定義不經過這一層。

- 只有 `change` 的是 `map`，每個欄位寫成「`where` 成立是新的值，否則照抄」。筆數和順序不變，第二次求值一筆對一筆，證明的強度和 `map` 相同。
- 有 `remove` 或 `add` 的是清單公式：留下來的（改過的在同一份裡，順序才不會變）一份，`add` 的每一筆各一份只有一筆的 `collect`，用 `concat` 接起來。型別就是名詞的型別，所以範圍、`maxItems`、識別值重複都由清單公式檢查；證明把它們當前提，求值時那一組輸入不算數。
- 整份換掉的是照抄那個公式的每一筆的清單公式，型別也是名詞的。

已知的限制：

- 清單沒有 `maxItems` 時，跨筆的主張和 `map` 一樣最多只到限定大小。加總在 `edit` 前後相等這類恆等式，筆數一多就用完預算。
- 第二次求值沿 ref 讀、而那個 ref 是改過或新增的，或讀到的 list 被改了時，證明是 `unsupported`：指不到任何一筆的 ref 不能寫成證明的限制，否則那些輸入會被當成不存在。照抄的 ref 照常證明。
- 別的 list 有 ref 指到被移除的筆時那組輸入不算數，證明沒有用這個前提：靠它才成立的主張會回報 `unconfirmed`，不會證錯。那個 list 只屬於改之前（例如一次呼叫的參數）時寫在 `sourceOnly`，它的 ref 就不擋。證明本來就不看第二組輸入的 ref 指不指得到，所以有沒有寫，證明的問題都一樣；不同的是求值，所以也是抽樣、確認反例和「走不走得到」。沿著它的 ref 讀被改的 list 時照上一點，證明是 `unsupported`。
- 每一組走得到的輸入都因為這樣不算數時，主張是空的，`checkExpression` 卻可能回報沒有標示的 `proved`。例如前提是 `access` 有一筆的 `user` 是 `who`，`followUp` 從 `users` 移除 `who`，主張「移除之後 `access` 仍有 `who`」：`access` 沒有改，所以主張直接證得出來；實際上那一筆 ref 一定指不到，每一組都是 `discarded`，這個性質什麼都沒檢查到。`checkExpression` 看不出來，因為它問「走不走得到」時，證明同樣不知道參照完整性，找到的輸入求值後又是 `discarded`，只得到 `unconfirmed`，不足以說是空的。`map` 改識別值時也一樣。
  呼叫端對 `followUp` 移除筆、整份換掉或改識別值，而別的 list 有 ref 指過來的性質，要另外用 `proveExpression` 問 `{ kind: 'vacuous', property }`：`counterexample` 表示真的有輸入檢查得到；`incomplete` 表示不知道，這時的 `proved` 不能當成檢查過了，可以再用例子的輸入跑 `evaluateExpressionProperty`，看有沒有不是 `discarded` 的。
- 同一筆裡有的欄位超出範圍、有的求不出值時，`map` 和只有 `change` 的 `edit` 照 `set` 寫的順序，先遇到哪一個就是哪一個；有 `remove` 或 `add` 的一律是求不出值。不同名詞之間照 `followUp` 寫的順序，先遇到哪一個就是哪一個。兩種都不是成立，也不是反例。

## 裝文字、整數和識別值的集合的做法

型別檢查看的是作者寫的集合；在展開 record 之前，`src/expression/open-sets.ts` 先把它們改寫成清單，後面的求值、值域、證明、抽樣和分支都用清單現成的做法，沒有另外的編碼。沒有用到這種集合的定義不經過這一層。

- 集合是只有一個識別欄位的清單（`#item`），不重複由識別欄位的規則保證；ref 的識別欄位同時是 ref。可以不給的名詞放進只有這一個欄位的 record，list 和 record 的欄位是裡面的清單。
- `contains`、`subset`、`isEmpty`、`count` 改寫成 `exists`、`forall` 和 list 的 `count`：`union`、`intersect`、`difference`、`if` 變成「這個值在不在裡面」的條件，直接放在用到的地方。`count` 有好幾個來源時，每個來源只算前面的來源沒有的值。寫出來的值由只有一筆的內部清單（`#one`）給。
- 宣告成集合的公式才真的列出每一個值：變成 `concat` 的清單公式，每個來源一份，去掉前面有的。
- 改寫時每一個節點記得作者寫的位置，診斷、比較和分支的 `path` 由它換回；輸入、反例、樣本和結果在 `record-map.ts` 換回陣列並排好順序。化簡掉的名詞另外記住，反例和樣本照樣給它們的值，才能直接拿去求值。

已知的限制：分支分析看直接寫在 Predicate 裡的 `{ "record" }` 的集合欄位時，裡面的 `if` 可能是 `unknown`；寫成公式就看得到。

## 格式版本

`EXPRESSION_FORMAT_VERSION` 是 `defineExpression` 接受的格式的版本（D366），目前是 18。呼叫端的編譯器以這個版本為目標，物件本身不帶版本；主張（例如 `fits`、`linked`）不是定義的格式，增加時版本不變。格式改變時版本號加一，並更新 [wire-format.md](wire-format.md)。

## 上限

`DEFAULT_EXPRESSION_LIMITS`（數值是暫定的）：

- `maxNodes` 10,000：一份定義裡的運算式節點總數。
- `maxDepth` 64：一個運算式，或 record 和 list 型別的巢狀深度（不含引用，引用照順序處理）。
- 用到 record 或 `of` 寫的集合的定義在內部展開成純量的定義再算（見下面「record 的做法」），展開之後的節點數和深度各是上面兩個上限的 8 倍。
- `maxWork` 1,000,000：一次求值的 work。每個節點算 1；每個數值運算的結果另外依位數扣，每 32 位數字算 1。求一個性質時，來源輸入和第二組輸入各算一次求值，各有這麼多。
- `maxListItems` 10,000：一個 list 輸入最多幾筆；每一筆裡面的清單，同一個欄位加起來也是這麼多。
- `maxDigits` 1,000：一個數值最多幾位數字（不算正負號和小數點）。輸入超過時整體失敗（`EVALUATION_LIMIT`）；運算結果超過時那個公式是 `failed`（`EVALUATION_LIMIT`），例如連續相乘造成的大數；定義裡的字面值超過時是 `DEFINITION_LIMIT`。

比對樣式的工作量另外有固定的上限，不能調，也不看時間，所以結果和機器多快無關。單位是一步：比對一段文字的步數最多是「文字長度 × 樣式展開後的步數」的幾倍。

| 工作 | 步數 | 用完時 |
|---|---|---|
| 產生一個樣式的文字（說明、抽樣和找反例用） | 1,000,000 | 只有用完之前產生的；最短的符合的文字一定有 |
| 抽樣檢查一個主張；`if` 的分支、比較的切換點，每個公式或 Predicate 各一份 | 10,000,000 | 抽樣是 `budget`；分支和切換點改問證明層 |
| 縮小一個反例 | 10,000,000 | 停在目前最小的，`minimal` 是 `false` |
| 判斷一個 mutant；一次 `assessExpressionMutants` 全部 | 5,000,000；50,000,000 | 沒有做完的是 `unknown`（`budget`） |
| 找出改了也沒差的樣式；每一次比較，和全部 | 100,000；5,000,000 | 當成有差 |
| 一次證明裡比對定義的字面值；把解換回實際的文字 | 2,000,000；2,000,000 | 證明是 `budget`；反例是 `unconfirmed` |
| 值域分析比對一段字面值 | 200,000 | 當成可能符合、也可能不符合 |

上限用完的結果都是 `incomplete`，不代表輸入或定義有錯。求值時引用的公式也依「被引用的先」的順序算好再用，不會沿著引用鏈遞迴。
