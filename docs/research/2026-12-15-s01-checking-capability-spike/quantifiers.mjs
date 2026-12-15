// S-01 實驗 2：跨 aggregate 的 ref、forall 和外層引用。
// bedrock/expression 沒有量詞，`sum` 不能巢狀、也讀不到外層的那一筆（D313）。這裡在 bedrock 外面做一個試作的展開：
// 被量詞綁定的 list（訂單）依 maxItems 展開成固定個數的「格子」（每格是幾個純量名詞加上「有沒有這一筆」），
// 內層的 list（退款）照舊是 list，內層 `sum` 的 `where` 讀外層那一格的名詞。展開後是一般的 bedrock 定義，bedrock 不用改。
import { performance } from 'node:perf_hooks'
import { checkExpression, defineExpression, evaluateExpression, proveExpression } from 'bedrock/expression'

const twd = value => ({ literal: { type: 'money', currency: 'TWD', value: String(value) } })
const int = value => ({ literal: { type: 'integer', value: String(value) } })
const yes = { literal: { type: 'boolean', value: true } }
const money = { type: 'money', currency: 'TWD', scale: 0, min: '0', max: '100000' }
const all = args => args.length === 1 ? args[0] : { op: 'all', args }
const any = args => args.length === 1 ? args[0] : { op: 'any', args }

/** K 張訂單（外層，展開成格子）、最多 M 筆退款（內層 list，用 orderId 指向訂單：這就是 `ref`）。 */
export function orders(K, M) {
	const nouns = { refunds: { type: { type: 'list', maxItems: M, fields: { orderId: { type: 'integer', min: '1', max: '999' }, amount: money } } } }
	const formulas = {}
	const predicates = {}
	const present = i => ({ op: 'eq', args: [{ noun: `order${i}Present` }, yes] })
	for (let i = 0; i < K; i++) {
		nouns[`order${i}Present`] = { type: { type: 'boolean' } }
		nouns[`order${i}Id`] = { type: { type: 'integer', min: '1', max: '999' } }
		nouns[`order${i}Paid`] = { type: money }
		// 外層引用：內層的 sum 用外層那一格的 id 篩選。
		formulas[`refunded${i}`] = { type: { ...money, max: String(100000 * M) }, expression: { op: 'sum', list: 'refunds', of: { field: 'amount' }, where: { op: 'eq', args: [{ field: 'orderId' }, { noun: `order${i}Id` }] } } }
		predicates[`refundWithinPaid${i}`] = { predicate: any([{ op: 'not', args: [present(i)] }, { op: 'lte', args: [{ formula: `refunded${i}` }, { noun: `order${i}Paid` }] }]) }
	}
	// forall order：每張訂單的退款合計不超過已付。
	predicates.everyOrderRefundWithinPaid = { predicate: all(Array.from({ length: K }, (_, i) => ({ predicate: `refundWithinPaid${i}` }))) }
	// 訂單的 id 不重複（兩兩不同）。
	const pairs = []
	for (let i = 0; i < K; i++) for (let j = i + 1; j < K; j++) pairs.push(any([{ op: 'not', args: [present(i)] }, { op: 'not', args: [present(j)] }, { op: 'neq', args: [{ noun: `order${i}Id` }, { noun: `order${j}Id` }] }]))
	predicates.orderIdsDistinct = { predicate: pairs.length > 0 ? all(pairs) : { op: 'eq', args: [int(0), int(0)] } }
	// forall refund exists order：每筆退款都指得到一張訂單（ref 的完整性）。不需要展開內層：數「指不到的筆數」等於 0。
	formulas.danglingRefunds = { type: { type: 'integer', min: '0', max: String(M) }, expression: { op: 'sum', list: 'refunds', of: int(1), where: { op: 'not', args: [any(Array.from({ length: K }, (_, i) => all([present(i), { op: 'eq', args: [{ field: 'orderId' }, { noun: `order${i}Id` }] }])))] } } }
	predicates.everyRefundHasOrder = { predicate: { op: 'eq', args: [{ formula: 'danglingRefunds' }, int(0)] } }
	formulas.totalRefund = { type: { ...money, max: String(100000 * M) }, expression: { op: 'sum', list: 'refunds', of: { field: 'amount' } } }
	const paidTerms = Array.from({ length: K }, (_, i) => ({ op: 'if', condition: present(i), then: { noun: `order${i}Paid` }, else: twd(0) }))
	formulas.totalPaid = { type: { ...money, max: String(100000 * K) }, expression: paidTerms.reduce((left, right) => ({ op: 'add', args: [left, right] })) }
	predicates.totalRefundWithinTotalPaid = { predicate: { op: 'lte', args: [{ formula: 'totalRefund' }, { formula: 'totalPaid' }] } }
	predicates.wellFormed = { predicate: all([{ predicate: 'everyOrderRefundWithinPaid' }, { predicate: 'orderIdsDistinct' }, { predicate: 'everyRefundHasOrder' }]) }
	return { nouns, formulas, predicates }
}

/** 最多 M 筆核可（展開成格子）：某個類別有沒有兩個不同的人核可（w06-record §5 的 rApprovals）。 */
export function approvals(M) {
	const nouns = {}
	const present = i => ({ op: 'eq', args: [{ noun: `approval${i}Present` }, yes] })
	const isSecurity = i => ({ op: 'eq', args: [{ noun: `approval${i}Category` }, { literal: { type: 'enum', value: 'security' } }] })
	for (let i = 0; i < M; i++) {
		nouns[`approval${i}Present`] = { type: { type: 'boolean' } }
		nouns[`approval${i}Category`] = { type: { type: 'enum', values: ['security', 'product', 'legal'] } }
		nouns[`approval${i}Person`] = { type: { type: 'integer', min: '1', max: '999' } }
	}
	const pairs = []
	for (let i = 0; i < M; i++) for (let j = i + 1; j < M; j++) pairs.push(all([present(i), present(j), isSecurity(i), isSecurity(j), { op: 'neq', args: [{ noun: `approval${i}Person` }, { noun: `approval${j}Person` }] }]))
	const count = Array.from({ length: M }, (_, i) => ({ op: 'if', condition: all([present(i), isSecurity(i)]), then: int(1), else: int(0) })).reduce((left, right) => ({ op: 'add', args: [left, right] }))
	return {
		nouns,
		formulas: { securityApprovals: { type: { type: 'integer', min: '0', max: String(M) }, expression: count } },
		predicates: {
			// exists a、b：同類別、不同人。
			twoDistinctSecurityApprovers: { predicate: pairs.length > 0 ? any(pairs) : { op: 'eq', args: [int(0), int(1)] } },
			atLeastTwoSecurityApprovals: { predicate: { op: 'gte', args: [{ formula: 'securityApprovals' }, int(2)] } },
		},
	}
}

function nodes(value) {
	if (Array.isArray(value)) return value.reduce((n, item) => n + nodes(item), 0)
	if (value && typeof value === 'object') return ('op' in value || 'literal' in value || 'noun' in value || 'field' in value || 'formula' in value || 'predicate' in value ? 1 : 0) + Object.values(value).reduce((n, item) => n + nodes(item), 0)
	return 0
}

function timed(fn) {
	const t = performance.now()
	const value = fn()
	return [value, performance.now() - t]
}

function show(result) {
	if (result.status === 'proved') return `證明（${result.method}）`
	if (result.status === 'counterexample') return `反例（${result.method ?? result.found}）`
	if (result.status === 'sampled') return `證不出（${result.proof.reason}），抽樣沒有反例`
	return `沒有完成（${result.reason}）`
}

const BIG = { maxNodes: 1_000_000, maxCases: 1_000_000, maxWork: 200_000_000, maxVariables: 20_000, maxSize: 5_000_000 }

console.log(`node ${process.version}`)
console.log('== 求值：一組有 3 張訂單、4 筆退款的資料')
{
	const handle = defineExpression(orders(3, 4)).data
	const inputs = {
		order0Present: true, order0Id: '1', order0Paid: '1000',
		order1Present: true, order1Id: '2', order1Paid: '500',
		order2Present: false, order2Id: '3', order2Paid: '0',
		refunds: [{ orderId: '1', amount: '400' }, { orderId: '1', amount: '700' }, { orderId: '2', amount: '100' }, { orderId: '9', amount: '5' }],
	}
	const result = evaluateExpression(handle, inputs)
	console.log(' ', JSON.stringify(result.success ? { refunded0: result.formulas.refunded0, refunded1: result.formulas.refunded1, danglingRefunds: result.formulas.danglingRefunds, predicates: result.predicates } : result).slice(0, 700))
}

console.log('== 證明 A（成立）：每張訂單退款不超過已付、id 不重複、每筆退款指得到訂單 ⇒ 退款合計不超過已付合計')
console.log('== 證明 B（不成立）：只假設每張訂單退款不超過已付 ⇒ 退款合計不超過已付合計（反例：指不到訂單的退款）')
for (const [K, M] of [[1, 1], [1, 2], [2, 2], [2, 3], [3, 3], [2, 4], [3, 4], [4, 4], [4, 6], [6, 6], [8, 8]]) {
	const definition = orders(K, M)
	const [defined, tDefine] = timed(() => defineExpression(definition))
	if (!defined.valid) {
		console.log(`K=${K} M=${M} 定義不合法`, JSON.stringify(defined.diagnostics).slice(0, 300))
		continue
	}
	const handle = defined.data
	const a = { kind: 'always', predicate: 'totalRefundWithinTotalPaid', assume: 'wellFormed' }
	const b = { kind: 'always', predicate: 'totalRefundWithinTotalPaid', assume: 'everyOrderRefundWithinPaid' }
	const [pa, ta] = timed(() => proveExpression(handle, a))
	const [pb, tb] = timed(() => proveExpression(handle, b))
	let line = `K=${K} M=${M} | 節點 ${nodes(definition)} | define ${tDefine.toFixed(0)} ms | A 預設上限：${show(pa)} ${ta.toFixed(0)} ms | B 預設上限：${show(pb)} ${tb.toFixed(0)} ms`
	if (pa.status === 'incomplete') {
		const [ca, tca] = timed(() => checkExpression(handle, a))
		line += ` | A 證明加抽樣：${show(ca)}（檢查到 ${ca.counts?.checked ?? '?'} 組、前提不成立 ${ca.counts?.unmet ?? '?'} 組）${tca.toFixed(0)} ms`
	}
	if (pa.status === 'incomplete' && K * M <= 9) {
		const [pa2, ta2] = timed(() => proveExpression(handle, a, { limits: BIG }))
		line += ` | A 放大上限：${show(pa2)} ${ta2.toFixed(0)} ms`
	}
	if (pb.status === 'incomplete') {
		const [cb, tcb] = timed(() => checkExpression(handle, b))
		line += ` | B 證明加抽樣：${show(cb)} ${tcb.toFixed(0)} ms`
	}
	console.log(line)
}

console.log('== 核可：有兩個不同的人核可 security ⇒ security 的核可至少 2 筆（成立）；反過來（不成立：同一個人核可兩次）')
for (const M of [2, 3, 4, 5, 6, 8]) {
	const definition = approvals(M)
	const handle = defineExpression(definition).data
	const forward = { kind: 'always', predicate: 'atLeastTwoSecurityApprovals', assume: 'twoDistinctSecurityApprovers' }
	const backward = { kind: 'always', predicate: 'twoDistinctSecurityApprovers', assume: 'atLeastTwoSecurityApprovals' }
	const [pf, tf] = timed(() => proveExpression(handle, forward))
	const [pk, tk] = timed(() => proveExpression(handle, backward))
	const extra = pk.status === 'incomplete' ? (() => { const [ck, tck] = timed(() => checkExpression(handle, backward)); return ` | 不成立的，證明加抽樣：${show(ck)} ${tck.toFixed(0)} ms` })() : ''
	let line = `M=${M} | 節點 ${nodes(definition)} | 成立的：${show(pf)} ${tf.toFixed(0)} ms | 不成立的：${show(pk)} ${tk.toFixed(0)} ms`
	if (pf.status === 'incomplete') {
		const [pf2, tf2] = timed(() => proveExpression(handle, forward, { limits: BIG }))
		line += ` | 成立的，放大上限：${show(pf2)} ${tf2.toFixed(0)} ms`
	}
	console.log(line + extra)
}

// 對照 1：只有一張訂單（K=1，沒有跨 aggregate 的量詞），同一個主張 A。看證不出是不是展開造成的。
console.log('== 對照 1：K=1（單一 aggregate，D313 現在就支援的片段），主張 A')
for (const M of [2, 3, 4, 6, 8]) {
	const handle = defineExpression(orders(1, M)).data
	const a = { kind: 'always', predicate: 'totalRefundWithinTotalPaid', assume: 'wellFormed' }
	const [pa, ta] = timed(() => proveExpression(handle, a))
	let line = `K=1 M=${M} | A 預設上限：${show(pa)} ${ta.toFixed(0)} ms`
	if (pa.status === 'incomplete') {
		const [pa2, ta2] = timed(() => proveExpression(handle, a, { limits: BIG }))
		line += ` | A 放大上限：${show(pa2)} ${ta2.toFixed(0)} ms`
	}
	console.log(line)
}

// 對照 2：展開後，不牽涉加總分攤的主張。forall 的一個實例：每張訂單都成立 ⇒ 第 0 張訂單成立。
console.log('== 對照 2：每張訂單退款不超過已付 ⇒ 第 0 張訂單退款不超過已付（成立，不用把退款分攤到各張訂單）')
for (const [K, M] of [[2, 2], [3, 3], [4, 4], [8, 8]]) {
	const handle = defineExpression(orders(K, M)).data
	const [p, t] = timed(() => proveExpression(handle, { kind: 'always', predicate: 'refundWithinPaid0', assume: 'everyOrderRefundWithinPaid' }))
	console.log(`K=${K} M=${M} | 預設上限：${show(p)} ${t.toFixed(0)} ms`)
}
