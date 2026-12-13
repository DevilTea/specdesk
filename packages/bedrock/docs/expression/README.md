# Expression（`bedrock/expression`）

> 定義的格式見 [wire-format.md](wire-format.md)（格式版本 2）。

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

- **名詞的型別**：`boolean`、`integer`、`decimal`（帶 `scale`）、`money`（帶 `currency` 和 `scale`）、`enum`（不重複的一行字串，去掉前後的空白之後不是空的），以及明細這種 record 的 `list`（`fields` 以欄位的 key 識別，可以有 `maxItems`）。數值型別可以有 `min`、`max`（十進位字串）和 `unit`。
- **單位**：`unit` 是單位名稱 → 非零整數指數的物件，例如公斤是 `{ "kg": 1 }`、每公斤是 `{ "kg": -1 }`。單位名稱由作者自訂，沒有隱含的換算。細節見 [wire-format.md](wire-format.md#單位)。
- **Expression**：字面值、`{ noun }`、`{ formula }`、只能在 `sum` 裡用的 `{ field }`；`add`、`sub`；`mul`、`div`（`div` 一定要給 `scale` 和 `rounding`，`mul` 給了 `scale` 就要給 `rounding`）；`round`；`min`、`max`；`if`（`condition` 是 Predicate）；`sum`（對 list 名詞加總，可以有 `where` 篩選，不能巢狀）。
- **捨入方式**：`half-up`、`half-even`、`down`、`up`、`floor`、`ceiling`。
- **Predicate**：和 `bedrock/decision` 的 Predicate 同一種形狀（`eq`、`neq`、`gt`、`gte`、`lt`、`lte`、`in`、`all`、`any`、`not`），運算元是 Expression；另外可以用 `{ predicate: <名稱> }` 引用別的 Predicate。
- **名稱**：名詞、公式和 Predicate 共用同一個 namespace，都是 camelCase。
- **性質**：`properties` 裡是要對所有輸入成立的主張，見「性質」。

## 寫入時的檢查

`defineExpression(input, { limits? })` 先檢查形狀，再檢查引用、循環、型別、幣別和單位，錯誤全部列出（`valid: false`），成功時回傳不可變的 handle：

- 不同幣別不能相加、比較；金額乘金額、數值除以金額是型別錯誤。
- 加減、比較、`min`、`max`、`if` 的兩支、`in` 的選項要同單位，不同時是 `UNIT_MISMATCH`；乘除把指數相加減，`round`、`sum` 保留單位。
- 公式宣告的型別要放得下推得的型別：同類、同幣別、同單位，小數位數不超過宣告（超過要明確 `round`），宣告 `integer` 時結果必須是整數。
- 超過上限（節點數、深度、字面值和範圍端點的位數）是 `DEFINITION_LIMIT`，severity 是 `incomplete`，不代表定義有錯。
- 公式和 Predicate 之間的引用依「被引用的先」排序後才推型別，引用鏈再長也不會越疊越深，只受節點總數限制；在循環上的每個公式或 Predicate 各報一次 `REFERENCE_CYCLE`。

diagnostic code 是 UPPER_SNAKE，不加 namespace（D311），型別是 `ExpressionDiagnosticCode`；`ExpressionDiagnostic` 延伸 core 的 `DiagnosticBase`，severity 是 `error` 或 `incomplete`。

### 只檢查形狀

`checkExpressionShape(input, kind?, { limits? })` 只檢查形狀，不讀引用和型別：JSON 相容、欄位齊全、數值和單位的文法、名稱、捨入的寫法、`field` 和巢狀 `sum` 的位置。`kind` 是 `definition`（預設）、`type`、`expression` 或 `predicate`，可以只檢查一個片段；引用的名詞、公式和 Predicate 不必存在，幣別、單位和 scale 的相容性要等 `defineExpression`。

## 求值

`evaluateExpression(handle, inputs, { formulas?, predicates?, comparisons? })`：數值輸入是十進位字串，依數學上的值判斷是否在型別的格點上（scale 2 的 `"1.250"` 和 `"1.25"` 相同；money 的幣別和單位由名詞的型別決定），list 是物件陣列。輸入錯誤時整體失敗；個別公式求不出值（`DIVISION_BY_ZERO`、`RESULT_OUT_OF_RANGE`、`EVALUATION_LIMIT`）時那一項是 `failed`，其他照算。結果的數值寫成宣告的 scale（例如 money scale 0 是 `"1080"`）。只要求部分公式時，只需要它們依賴的名詞。單位只是型別檢查，不影響求出的值。

## 比較的位置和比較兩邊的值

邊界覆蓋要知道每個比較在哪裡、兩邊的值是多少：

- `getExpressionComparisons(handle)` 依文件順序（path 逐段比較，索引照數字大小）列出每個 `eq`、`neq`、`gt`、`gte`、`lt`、`lte`：運算元的種類（`number`、`boolean`、`enum`）、數值比較兩邊較細的 `scale`（`10^-scale` 是兩邊的差翻轉的間距），以及比較是否在 `sum` 裡、每一筆明細各求一次（`perItem`）。
- `evaluateExpression(..., { comparisons: true })` 另外回傳 `comparisons`：這次求值實際算到的每個比較，依求值的順序列出兩邊的值和結果。數值是精確的十進位字串（去掉結尾的零），`sum` 裡的比較另外帶明細的索引 `item`。短路沒有算到的比較不列出。

## 由型別產生 JSON Schema

`expressionValueSchema(type, { limits? })` 由名詞的型別產生值的 JSON Schema（draft 2020-12，不帶 `$schema`，可以放進 OpenAPI 3.1 的 component）。值的寫法和 `evaluateExpression` 的輸入相同：數值是十進位字串，格點和範圍寫成 `pattern`，所以標準的驗證器就會擋下格點之間、範圍外和位數超過 `maxDigits` 的值，格點上的值可以有結尾的零；enum 是 `enum`；list 是 `array`，項目是欄位齊全、沒有多餘欄位的 `object`。帶單位的數值另外有 `x-bedrock-unit` 標註，值是正規的單位字串（例如 `"1/kg"`，不含幣別）；嚴格模式的驗證器要先允許這個關鍵字（例如 Ajv 的 `addKeyword('x-bedrock-unit')`）。型別不合法時回傳形狀檢查的 diagnostics。

## 單位的正規化和格式化

- `normalizeExpressionUnit(input)`：物件或字串轉成正規的存放形式，回傳 `{ ok: true, unit? }`（無量綱時沒有 `unit`）或 `{ ok: false, message }`。字串用 `*` 相乘、`^` 寫指數，最多一個 `/`。
- `formatExpressionUnit(unit)`：正規的字串，名稱依碼位排序，負指數放到 `/` 後面，沒有分子時寫 `1`。

## 數值的正規形式

`canonicalExpressionDecimal(value)`：十進位字串的正規形式（D369），去掉小數部分結尾的零，`-0` 寫成 `0`，例如 `"1.250"` 是 `"1.25"`。存放值的一方在寫入時用它，同一個值只有一種寫法；比較和格點的判斷都依數學上的值，不需要先轉換。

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

`evaluateExpressionProperty(handle, property, inputs)` 拿一組輸入算一個性質。輸入只需要性質用到的名詞；多給的名詞照樣檢查。結果的 `outcome`：

| `outcome` | 意思 |
|---|---|
| `holds` | `holds` 是 true |
| `violated` | `holds` 是 false，這組輸入是反例 |
| `unmet` | `assume` 是 false，這組輸入不在性質的範圍裡 |
| `discarded` | `followUp` 算出來的值超出名詞或欄位的範圍，這組輸入不算數。`diagnostic` 是 `INPUT_OUT_OF_RANGE`，`path` 指到 `followUp` 的那一項（list 另外帶明細的索引和欄位） |
| `failed` | `assume`、`followUp` 或 `holds` 求值失敗（`DIVISION_BY_ZERO`、`RESULT_OUT_OF_RANGE`、`EVALUATION_LIMIT`）。`diagnostic` 是那個失敗 |

性質有 `followUp` 而且第二組輸入算得出來時，結果另外帶 `followUp`：第二組輸入，寫法和輸入相同，數值寫成宣告的 scale。上面第一個性質在小計 1000、`coupon` 是 0 時是 `violated`：折價券變成 1 之後折扣後是 999，運費從 0 變成 80，總額從 1000 變成 1079。輸入本身有錯、handle 沒有驗證過或性質不存在（`QUERY_INVALID`）時是 `success: false`。

## 證明

`proveExpression(handle, claim, { limits? })` 判斷一個主張對型別允許的所有輸入是否成立（D306 的第 4 層證據）。它只處理得了一個片段，處理不了時回報沒有完成、不放寬（D345）。

主張（`ExpressionClaim`）都用名稱指到定義裡的公式或 Predicate：

- `{ kind: 'always', predicate }`：這個 Predicate 一定是 true。只寫名稱的字串是同一個意思。
- `{ kind: 'never', predicate }`：這個 Predicate 一定是 false。
- `{ kind: 'range', formula }`：這個公式的運算式算出來的值一定在公式宣告的 `min`、`max` 裡。沒有宣告範圍的公式一定成立。
- `{ kind: 'defined', formula }` 或 `{ kind: 'defined', predicate }`：求值不會因為除以零或超出宣告的範圍而失敗，引用到的公式也一樣。反例是哪一種失敗，用 `evaluateExpression` 算那組輸入，看結果的 diagnostic。
- 每一種都可以加 `assume: <Predicate 名稱>`：只看這個 Predicate 求值成功而且是 true 的輸入。

「所有輸入」是每個名詞依型別允許的值：格點上、範圍裡的數值，enum 的每個值，list 的長度從 0 到 `maxItems`。`always`、`never`、`range` 只看求值成功的輸入，求值失敗的輸入不算反例；要知道會不會失敗，用 `defined`。

求值的上限（見「上限」：位數、work、list 的筆數）不在主張的範圍裡：四種主張都不把「超過求值上限」當成反例，`proved` 也不保證超過上限的輸入求得出值。例如名詞 `x` 是沒有範圍的 integer、公式是 `x × 10` 時，`defined` 是 `proved`，但 1,000 位數的 `x` 求值會是 `EVALUATION_LIMIT`。超過上限是工具的限制，不是定義的毛病。`assume` 對所有輸入都不成立時，主張成立（沒有輸入可以反駁），所以值得另外用 `never` 檢查 `assume` 的 Predicate。

結果（`ExpressionProofResult`）是三種之一：

- `{ status: 'proved', method }`：對所有輸入成立。
- `{ status: 'counterexample', method, inputs }`：`inputs` 是一組讓主張不成立的輸入，只列主張用到的名詞，寫法和 `evaluateExpression` 的輸入相同，數值是正規形式（D369）。反例回傳前一定用 `evaluateExpression` 重算過。
- `{ status: 'incomplete', reason, method?, diagnostics }`：沒有完成。`reason` 是原因，`diagnostics` 的 `path` 指到造成的位置。

`method` 是用到的方法，依序嘗試：

1. `interval`（區間分析）：由名詞的範圍算出每個公式的值的範圍、每個 Predicate 可能的真假。只能證明，不能給反例；不看 `assume`。
2. `linear`（線性整數算術）：把值都換成格點上的整數，求主張的否定有沒有解。沒有解是證明；有解就是反例。list 依 `maxItems` 展開成每一筆各一組變數。

沒有完成的原因（`reason`）：

| `reason` | diagnostic code | 意思 |
|---|---|---|
| `invalid` | `DEFINITION_NOT_VALIDATED`、`QUERY_INVALID` | handle 不是 `defineExpression` 回傳的，或主張指到不存在的名稱。沒有 `method` |
| `nonlinear` | `PROOF_UNSUPPORTED` | 主張依賴兩個都隨輸入改變的值相乘，或除以隨輸入改變的值，而且區間分析證不出來 |
| `unbounded-list` | `PROOF_UNSUPPORTED` | 主張依賴的 `sum` 用到沒有 `maxItems` 的 list |
| `budget` | `PROOF_LIMIT` | 用完上限（見下） |
| `unconfirmed` | `PROOF_LIMIT` | 找到的反例用 `evaluateExpression` 重算時沒有成立，例如反例的 list 比求值的 `maxListItems` 長 |

乘以常數、除以常數、`round`（六種捨入方式）、`min`、`max`、`if`、`sum`（含 `where`）和所有的 Predicate 都在片段裡。「常數」是不隨輸入改變的值：字面值，以及字面值的加減乘除、`round`、`min`、`max`。沒有完成不代表主張不成立，只代表這一層證據拿不到。

`DEFAULT_EXPRESSION_PROOF_LIMITS`（數值是暫定的），一次 `proveExpression` 的上限：

- `maxNodes` 10,000：搜尋的節點數。
- `maxCases` 1,024：拆情況的次數（比較、捨入、`if`、`min`、`max`、`any` 各拆成幾種情況）。情況是照公式的結構拆的，和輸入有幾組無關，所以值域很小的定義也可能用完：隨機產生的小定義上量到大約千分之一的主張會這樣。
- `maxWork` 2,000,000：解線性限制式的運算量。
- `maxVariables` 2,000：整數變數的個數：名詞、list 展開的每一筆（有沒有這一筆、每個欄位各一個）和捨入、`min`、`max`、`if`、`sum` 用到的輔助變數。
- `maxSize` 100,000：主張換成的限制式的節點數。

同一個 handle、主張和上限，結果一定相同，包含反例的內容。

### 值的範圍

`analyzeExpressionRanges(handle)` 回傳區間分析的結果：`formulas` 裡每個公式是 `{ type: 'number', min?, max? }`（沒有 `min` 或 `max` 是那一邊沒有界）、`{ type: 'boolean', mayBeTrue, mayBeFalse }` 或 `{ type: 'enum', values }`，`predicates` 裡每個 Predicate 是 `{ mayBeTrue, mayBeFalse }`。範圍是保守的：求值成功時的值一定在裡面，但範圍裡的值不一定都出現。數值公式的範圍不會超出宣告的 `min`、`max`。

## 格式版本

`EXPRESSION_FORMAT_VERSION` 是 `defineExpression` 接受的格式的版本（D366），目前是 2。呼叫端的編譯器以這個版本為目標，物件本身不帶版本；格式改變時版本號加一，並更新 [wire-format.md](wire-format.md)。

## 上限

`DEFAULT_EXPRESSION_LIMITS`（數值是暫定的）：

- `maxNodes` 10,000：一份定義裡的運算式節點總數。
- `maxDepth` 64：一個運算式的巢狀深度（不含引用，引用照順序處理）。
- `maxWork` 1,000,000：一次求值的 work。每個節點算 1；每個數值運算的結果另外依位數扣，每 32 位數字算 1。
- `maxListItems` 10,000：一個 list 輸入最多幾筆。
- `maxDigits` 1,000：一個數值最多幾位數字（不算正負號和小數點）。輸入超過時整體失敗（`EVALUATION_LIMIT`）；運算結果超過時那個公式是 `failed`（`EVALUATION_LIMIT`），例如連續相乘造成的大數；定義裡的字面值超過時是 `DEFINITION_LIMIT`。

上限用完的結果都是 `incomplete`，不代表輸入或定義有錯。求值時引用的公式也依「被引用的先」的順序算好再用，不會沿著引用鏈遞迴。
