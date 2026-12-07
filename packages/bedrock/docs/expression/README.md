# Expression（`bedrock/expression`）

> **實驗性 API。** 形狀會依訂單付款 spike（`docs/research/2026-12-07-order-payment-spike/`）的結果調整；specdesk app 還沒有使用，也沒有寫進 Workspace 的格式。

有型別的名詞、公式（Formula）和判斷（Predicate）共用同一套 Expression（D306、D307）：Predicate 是回傳 Boolean 的 Expression，公式只定義一次，其他地方用名稱引用。數值是精確十進位，不經過 JS `number`；十進位的解析和比較和 `bedrock/decision` 共用 `src/core/decimal.ts`。

## 定義

```ts
import { defineExpression, evaluateExpression, getExpressionDependencies, proveExpression } from 'bedrock/expression'

const money = (value: string) => ({ literal: { type: 'money', currency: 'TWD', value } }) as const

const checked = defineExpression({
	nouns: {
		items: { type: { type: 'list', item: { unitPrice: { type: 'money', currency: 'TWD', scale: 0, min: '0' }, quantity: { type: 'integer', min: '1' } } } },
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

- **名詞的型別**：`boolean`、`integer`、`decimal`（帶 `scale`）、`money`（帶 `currency` 和 `scale`）、`enum`，以及明細這種 record 的 `list`（`item` 是欄位的型別，可以有 `maxItems`）。數值型別可以有 `min`、`max`（十進位字串）。
- **Expression**：字面值、`{ noun }`、`{ formula }`、只能在 `sum` 裡用的 `{ field }`；`add`、`sub`；`mul`、`div`（`div` 一定要給 `scale` 和 `rounding`，`mul` 給了 `scale` 就要給 `rounding`）；`round`；`min`、`max`；`if`（`condition` 是 Predicate）；`sum`（對 list 名詞加總，可以有 `where` 篩選，不能巢狀）。
- **捨入方式**：`half-up`、`half-even`、`down`、`up`、`floor`、`ceiling`。
- **Predicate**：和 `bedrock/decision` 的 Predicate 同一種形狀（`eq`、`neq`、`gt`、`gte`、`lt`、`lte`、`in`、`all`、`any`、`not`），運算元是 Expression；另外可以用 `{ predicate: <名稱> }` 引用別的 Predicate。
- **名稱**：名詞、公式和 Predicate 共用同一個 namespace，都是 camelCase。

## 寫入時的檢查

`defineExpression(input, { limits? })` 檢查形狀、引用、循環、型別和單位，錯誤全部列出（`valid: false`），成功時回傳不可變的 handle：

- 不同幣別不能相加、比較；金額乘金額、數值除以金額是型別錯誤。
- 公式宣告的型別要放得下推得的型別：同類、同幣別，小數位數不超過宣告（超過要明確 `round`），宣告 `integer` 時結果必須是整數。
- 超過上限（節點數、深度、字面值的位數）是 `DEFINITION_LIMIT`，severity 是 `incomplete`，不代表定義有錯。
- 公式和 Predicate 之間的引用依「被引用的先」排序後才推型別，引用鏈再長也不會越疊越深，只受節點總數限制；在循環上的每個公式或 Predicate 各報一次 `REFERENCE_CYCLE`。

diagnostic code 是 UPPER_SNAKE，不加 namespace（D311），型別是 `ExpressionDiagnosticCode`；`ExpressionDiagnostic` 延伸 core 的 `DiagnosticBase`，severity 是 `error` 或 `incomplete`。

## 求值

`evaluateExpression(handle, inputs, { formulas?, predicates? })`：數值輸入是十進位字串（money 的幣別由名詞的型別決定），list 是物件陣列。輸入錯誤時整體失敗；個別公式求不出值（`DIVISION_BY_ZERO`、`RESULT_OUT_OF_RANGE`、`EVALUATION_LIMIT`）時那一項是 `failed`，其他照算。結果的數值寫成宣告的 scale（例如 money scale 0 是 `"1080"`）。只要求部分公式時，只需要它們依賴的名詞。

## 依賴圖

`getExpressionDependencies(handle)` 回傳每個公式和 Predicate 直接、遞移依賴的名詞、公式和 Predicate，以及 `dependents`：每個名稱被哪些公式和 Predicate 遞移依賴（給 Impact 用）。

## 證明

`proveExpression(handle, predicate)` 一律回傳 `status: 'incomplete'` 和 `PROOF_UNSUPPORTED`：這個模組沒有接 solver。D306 的第 4 層證據只限 solver 處理得了的片段，處理不了時回報未完成、不放寬；能證明的部分交給 `bedrock/decision`。

## 上限

`DEFAULT_EXPRESSION_LIMITS`（數值是暫定的）：

- `maxNodes` 10,000：一份定義裡的運算式節點總數。
- `maxDepth` 64：一個運算式的巢狀深度（不含引用，引用照順序處理）。
- `maxWork` 1,000,000：一次求值的 work。每個節點算 1；每個數值運算的結果另外依位數扣，每 32 位數字算 1。
- `maxListItems` 10,000：一個 list 輸入最多幾筆。
- `maxDigits` 1,000：一個數值最多幾位數字（不算正負號和小數點）。輸入超過時整體失敗（`EVALUATION_LIMIT`）；運算結果超過時那個公式是 `failed`（`EVALUATION_LIMIT`），例如連續相乘造成的大數；定義裡的字面值超過時是 `DEFINITION_LIMIT`。

上限用完的結果都是 `incomplete`，不代表輸入或定義有錯。求值時引用的公式也依「被引用的先」的順序算好再用，不會沿著引用鏈遞迴。
