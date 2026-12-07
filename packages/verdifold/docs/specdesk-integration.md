# SpecDesk 整合指南

這是整合的做法，不是對 SpecDesk 既有 RFC 或持久化契約的修改。
Verdifold 是同步、不依賴框架的決策圖函式庫；應用程式的政策和撰寫 UI
留在 SpecDesk。

## 為草稿建模，不假設它一致

持久保存符合 wire format 的純 JSON，不要保存已驗證的 handle 或內部的
lowering 輸出。編輯時執行 `inspectDefinition`，候選準備好要驗證時再執行
`createDefinition`。結構合法的草稿仍然可能是 invalid 或 unverified。
這兩種結果都不會給執行用的 handle。業務上的缺口或衝突可以改用合法的
result 值表示；強制驗證管的是決策的完整性，不是業務政策。

範例：兩條規則，各自回傳自己的布林比對結果。各自獨立求值所有規則，
不要用有順序的 branch 把重疊藏起來。

```ts
import type { Definition, Predicate } from '@deviltea/verdifold'
import { analyze, createDefinition, evaluate } from '@deviltea/verdifold'

const inputs = { eligible: { type: 'boolean' } } as const
function match(condition: Predicate): Definition {
	return {
		inputs,
		output: { type: 'boolean' },
		entry: 'check',
		nodes: {
			check: {
				kind: 'branch',
				cases: [{ condition, then: 'yes' }],
				fallback: 'no',
			},
			yes: { kind: 'result', value: { type: 'boolean', value: true } },
			no: { kind: 'result', value: { type: 'boolean', value: false } },
		},
	}
}

const definition: Definition = {
	inputs,
	output: {
		type: 'record',
		fields: {
			ruleA: { type: 'boolean' },
			ruleB: { type: 'boolean' },
		},
	},
	defs: {
		ruleA: match({
			op: 'eq',
			args: [{ input: 'eligible' }, { type: 'boolean', value: true }],
		}),
		ruleB: match({ op: 'all', args: [] }),
	},
	entry: 'end',
	nodes: {
		end: {
			kind: 'result',
			value: {
				record: {
					ruleA: { op: 'call', decision: 'ruleA', args: { eligible: { input: 'eligible' } } },
					ruleB: { op: 'call', decision: 'ruleB', args: { eligible: { input: 'eligible' } } },
				},
			},
		},
	},
	assertions: {
		overlap: {
			kind: 'exists',
			assert: {
				op: 'all',
				args: [
					{ op: 'eq', args: [{ field: 'ruleA', of: { result: true } }, { type: 'boolean', value: true }] },
					{ op: 'eq', args: [{ field: 'ruleB', of: { result: true } }, { type: 'boolean', value: true }] },
				],
			},
		},
	},
}

const checked = createDefinition(definition)
if (checked.valid) {
	const execution = evaluate(checked.data, {
		eligible: { type: 'boolean', value: true },
	})
	const overlap = analyze(checked.data, {
		kind: 'assertion',
		targets: [{ path: ['assertions', 'overlap'], invocationPath: [] }],
	})
	// execution：兩個規則欄位都是 true。
	// overlap：satisfied（存在 witness）。只有應用程式的 hit policy 和
	// 規則輸出這麼認定時，這才是業務衝突。
}
```

規則的識別名稱應該對應到穩定、撰寫時給定的 ID；絕對不要把產生的節點身分
當成持久保存的 UI 列身分。建構之前先解析 Lifecycle 的引用。不可行的組合
可以保留一個獨立的標記欄位（用於探索草稿），或使用根的限制條件（用於受限的
允許值域）。如果所有輸入都不可行，建立時會拒絕這個空的契約；請把它當成
應用程式的結果明確處理。

偵測缺口、成對重疊和成對衝突時，使用布林比對 predicate 和存在 assertion。
存在的 witness 不是受影響組合的完整清單；需要完整的表格形式報告時，在使用端
列舉有界的有限乘積。first、unique、deny-overrides、分組的重疊分類、輸出特徵
和跨模型的可達性都留在使用端。不要把 `unknown` 當成不存在，也不要把 `invalid`
當成業務 assertion 為 false 的證明。

## 版本比較和轉換

用 `compareDefinitions` 比較兩個另外驗證過的 handle。宣告的值域必須相符
（enum 順序和欄位順序不重要）。每個方向各有自己的判定。即使另一個義務是
unknown，確認的差異仍然有意義。比較使用數學上的數值相等，不是序列化的
字面值寫法或 trace 的身分。

`flattenDefinition` 只用來產生衍生、沒有 call 的成品，
`optimizeDefinition` 只用在已驗證、沒有 call 的圖。兩者都只在完整、獨立的
語意驗證成功時才回傳新的 handle。保留撰寫的圖和來源。最佳化是選用的，
攤平後比較大的圖可能比較慢。報告可能是 unsupported 或 incomplete，
這不代表撰寫的 definition 有錯。

## 運作上的邊界

- 目前所有 API 都是同步的；solver 或 runtime 相依都不會非同步載入。
  在互動式的應用程式裡，把昂貴的驗證和分析放到 Worker 執行，傳輸序列化的
  definition 和結果，不要傳加了 brand 的 handle。在要求值的 realm 裡重新建立 handle。
- 精確的有限後端受組合數和求值器 work 限制；符號後端有另外的資源上限。
  上限不是證明，必須在 UI 上保持可見。
- 數值字面值是精確的十進位字串。重視精確度時，不要讓它們經過 JavaScript
  Number 來回轉換。
- assertion 是選用的分析查詢；建立成功不代表所有 assertion 都成立。
  來源路徑指出宣告的出現位置；呼叫路徑區分巢狀的 call。
- fixture 測試釘住的是 SpecDesk 66cb012d 的使用端資料，不是和最新應用程式的
  即時整合。基準和驗收條件見[準備度評估](specdesk-readiness.md)。
