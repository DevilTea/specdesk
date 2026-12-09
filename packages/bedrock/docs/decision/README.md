# Verdifold（`bedrock/decision`）

可以組合、可以驗證的決策圖。

依 D310，原本的 `@deviltea/verdifold` 併進 private 套件 `bedrock`，從 `bedrock/decision` 匯入，不發布到 npm。行為照舊；公開名稱依 D311 加上模組前綴（例如 `createDefinition` 改成 `defineDecision`、`Definition` 改成 `DecisionDefinition`，對照表見 `docs/packages/bedrock-inventory.md` 第 6 節），下面的範例已經是新名稱。

**R0.5 開發預覽版。** R0 的 wire schema 已經接受。結構檢視不會給已驗證的 runtime handle。公開的求值和 trace 之前，必須先做同步的語意驗證。已經提供圖的投影、路徑列舉、可達性、遮蔽和 assertion，以及行為比較和驗證過的轉換。

見 [R0 基準](https://github.com/DevilTea/specdesk/blob/main/packages/bedrock/docs/decision/r0-spec.md)、[R0 wire format](https://github.com/DevilTea/specdesk/blob/main/packages/bedrock/docs/decision/wire-format.md)、[M2 結構檢視](https://github.com/DevilTea/specdesk/blob/main/packages/bedrock/docs/decision/m2-inspection.md)、[M3 求值](https://github.com/DevilTea/specdesk/blob/main/packages/bedrock/docs/decision/m3-evaluation.md)、[M4 驗證](https://github.com/DevilTea/specdesk/blob/main/packages/bedrock/docs/decision/m4-verification.md)和 [M5 分析](https://github.com/DevilTea/specdesk/blob/main/packages/bedrock/docs/decision/m5-analysis.md)。

## 快速開始

```ts
import type { DecisionDefinition } from 'bedrock/decision'
import { analyzeDecision, defineDecision, evaluateDecision } from 'bedrock/decision'

const definition = {
	inputs: { eligible: { type: 'boolean' } },
	output: { type: 'boolean' },
	entry: 'result',
	nodes: {
		result: { kind: 'result', value: { input: 'eligible' } },
	},
	assertions: {
		identity: {
			kind: 'forall',
			assert: { op: 'eq', args: [{ result: true }, { input: 'eligible' }] },
		},
	},
} satisfies DecisionDefinition

const checked = defineDecision(definition)
if (checked.valid) {
	evaluateDecision(checked.data, { eligible: { type: 'boolean', value: true } })
	analyzeDecision(checked.data, {
		kind: 'assertion',
		targets: [{ path: ['assertions', 'identity'], invocationPath: [] }],
	})
}
```

建立時可能回傳 `invalid` 或 `unverified`；兩者都不會給執行用的 handle。
所有公開 API 都是同步的。數值字面值用精確的十進位字串，不是 JavaScript
的浮點數。檢視草稿用 `inspectDecision`。驗證證據、資源上限和品質門檻的
結果見 [M6 驗證紀錄](https://github.com/DevilTea/specdesk/blob/main/packages/bedrock/docs/decision/m6-validation.md)。

## 分支和分析

決策是有向無環圖。case 依序求值，第一個為 true 的條件勝出。只有所有 case
都是 false 時才走 fallback。回傳否定的業務決策不算執行失敗。

```ts
import type { DecisionDefinition } from 'bedrock/decision'
import { analyzeDecision, defineDecision, getDecisionGraph, getDecisionPaths, traceDecision } from 'bedrock/decision'

const discount = {
	inputs: { total: { type: 'number' } },
	constraints: [
		{ op: 'gte', args: [{ input: 'total' }, { type: 'integer', value: '0' }] },
	],
	output: { type: 'number' },
	entry: 'choose',
	nodes: {
		choose: {
			kind: 'branch',
			cases: [
				{ condition: { op: 'gte', args: [{ input: 'total' }, { type: 'integer', value: '1000' }] }, then: 'preferred' },
			],
			fallback: 'regular',
		},
		preferred: { kind: 'result', value: { type: 'number', value: '0.1' } },
		regular: { kind: 'result', value: { type: 'integer', value: '0' } },
	},
	assertions: {
		nonNegative: {
			kind: 'forall',
			assert: { op: 'gte', args: [{ result: true }, { type: 'integer', value: '0' }] },
		},
	},
} satisfies DecisionDefinition

const checked = defineDecision(discount)
if (checked.valid) {
	const { data } = checked
	const execution = traceDecision(data, { total: { type: 'number', value: '1000' } })
	// execution.result：成功，輸出 { type: 'number', value: '0.1' }
	// execution.events：呼叫、輸入檢查、branch 和 result 事件

	const graph = getDecisionGraph(data, 'control-flow')
	const paths = getDecisionPaths(data, { maxPaths: 10 })
	// 兩條結構路徑；每條都有有效條件和終端。

	const reachability = analyzeDecision(data, {
		kind: 'reachability',
		targets: [
			{ path: ['nodes', 'preferred'], invocationPath: [] },
			{ path: ['nodes', 'regular'], invocationPath: [] },
		],
	})
	// 兩個節點都可達，各自附上獨立重播過的 witness。

	const assertions = analyzeDecision(data, {
		kind: 'assertion',
		targets: [{ path: ['assertions', 'nonNegative'], invocationPath: [] }],
	})
	// 全稱 assertion 成立，而且不是空真。
}
```

結構路徑和證明的可達性回答的是不同的問題：即使沒有任何合法輸入會走某條
宣告的路徑，那條路徑仍然可以存在。組合的決策裡，分析目標同時包含絕對的
宣告路徑，以及指出實際那次呼叫的 call 運算式路徑。見
[組合的 order-discount fixture](https://github.com/DevilTea/specdesk/blob/main/packages/bedrock/fixtures/decision/order-discount.ts) 和
[分析指南](https://github.com/DevilTea/specdesk/blob/main/packages/bedrock/docs/decision/m5-analysis.md)。

## 公開 API

| API | 用途 |
| --- | --- |
| `decisionSchema` | 序列化 definition 的 JSON Schema |
| `inspectDecision` | 草稿的結構診斷和圖投影 |
| `defineDecision` | 驗證強制的契約，取得不可變、受信任的 handle |
| `evaluateDecision` | 執行已驗證的 definition |
| `traceDecision` | 求值並產生決定性的執行事件 |
| `getDecisionGraph` | 檢視控制流、資料和決策的相依 |
| `getDecisionPaths` | 列舉結構路徑和有效條件 |
| `analyzeDecision` | 檢查可達性、遮蔽和量化的 assertion |
| `compareDecisions` | 證明接受集合和輸出行為等價，或回傳附 witness 的有方向差異 |
| `flattenDecision` | 產生另外驗證、沒有 call 的 definition，附上貢獻來源 |
| `optimizeDecision` | 保守地改寫沒有 call 的圖，回傳驗證過的快照和節點數 |
| `defineDecisionTable` | 檢查決策表的格式，取得不可變、受信任的 handle；缺口和矛盾不影響結果 |
| `matchDecisionTable` | 對一組輸入回傳命中的規則、依 hit policy 決定的狀態（決定、缺口、矛盾）和輸出 |
| `DECISION_FORMAT_VERSION` | 決策圖和決策表的格式版本，目前是 1 |

建立時會區分不合法的 definition 和沒有驗證的 definition
（例如資源用完）。兩者都不能透過公開 API 求值。
valid 的 definition 表示強制驗證確認了合法輸入值域非空，而且在這些合法
輸入上的執行是完整的；一般的 assertion 另外分析。runtime 值是不可變、
和 JSON 相容的快照；不要假設它們繼承 Object.prototype。

分析可能回傳 unknown 的判定，路徑和 trace 報告在碰到資源上限時可能不完整。
不要把不完整的證明解讀成目標不可達、assertion 成立或決策失敗。

## 決策表

除了決策圖，decision 也接受決策表：每一列是一條規則，hit policy 是 `unique`、`first` 或 `deny-overrides`，可以宣告不可能的組合。輸入和輸出用和 `bedrock/expression` 相同的純量型別（boolean、integer、decimal、money、enum），數值條件寫成格點上的區間。

```ts
import type { DecisionTable } from 'bedrock/decision'
import { defineDecisionTable, matchDecisionTable } from 'bedrock/decision'

const shipping = {
	inputs: { weight: { type: 'decimal', scale: 1, min: '0' } },
	outputs: { fee: { type: 'integer' } },
	hitPolicy: 'unique',
	rules: [
		{ id: 'light', when: { weight: { lte: '5' } }, then: { fee: '60' } },
		{ id: 'heavy', when: { weight: { gt: '5' } }, then: { fee: '120' } },
	],
} satisfies DecisionTable

const checked = defineDecisionTable(shipping)
if (checked.valid) {
	matchDecisionTable(checked.data, { weight: { type: 'decimal', value: '5.1' } })
	// { success: true, status: 'decided', matched: ['heavy'], deciding: ['heavy'],
	//   outputs: { fee: { type: 'integer', value: '120' } } }
}
```

格式、hit policy 的語意和 match 的結果見[決策表的格式](table-format.md)。

define 之後可以用方塊代數分析整張表，結果是完整列出的區域，不列舉組合：

- `analyzeDecisionTable`：缺口、重疊、矛盾、到不了和不會生效的規則、每條規則和每個輸出值的區域；可以另外排除一些區域。超過預算時缺口和矛盾改用 solver 判斷並附見證。
- `compareDecisionTables`：兩張表在相同的輸入值域上結果不同的區域（輸出改變、新增或失去覆蓋等）。
- `generateDecisionTableMutants`、`assessDecisionTableMutants`：只改一處數值端點的 mutant，和它們被一組測試向量抓到、存活或等價的判斷。

結果的形狀、預算和量測見[決策表的分析、比較和 mutant](table-analysis.md)。

## 行為比較

比較兩個另外驗證、宣告的輸入和輸出值域相同的 definition。報告區分被移除的
合法輸入、新增的合法輸入和改變的輸出。即使另一個義務沒有結論，差異也可能
已經確定。只有 equivalent 的報告證明三種情況都不存在。
契約和證明的邊界見 [M8 比較](m8-comparison.md)。

## 整合

為草稿規則建模、偵測重疊、處理不完整的驗證和保留撰寫時的身分，見 [SpecDesk 整合指南](https://github.com/DevilTea/specdesk/blob/main/packages/bedrock/docs/decision/specdesk-integration.md)。
