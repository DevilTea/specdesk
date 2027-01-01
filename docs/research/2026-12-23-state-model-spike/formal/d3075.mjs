// d3075 的變化：哪些寫法引擎會錯說成立。每一題的正確答案都是不成立（把 a 取在門檻上，b、d 跟著算，就是反例）。
import { both } from './both.mjs'
import { to4a } from './spec.mjs'
const n = noun => ({ noun }), op = (o, ...args) => ({ op: o, args }), int = v => ({ literal: { type: 'integer', value: String(v) } }), T = { literal: { type: 'boolean', value: true } }, sys = { per: 'system' }, I = { type: 'integer' }
const spec = ({ kind = 'absence', claimOp = 'gte', limit = 4099, chain = [['eq', 500], ['gte', 40]], computed = false }) => {
	const names = ['a', 'b', 'd', 'e'].slice(0, chain.length + 1), N = (key, type, x = {}) => ({ kind: 'noun', data: { key, type, ...x } })
	const never = op(claimOp, n('x'), computed ? { formula: 'f1' } : int(limit)), flag = op('eq', n('flag'), T)
	return [...names.map(k => N(k, I)), N('x', I, { initial: '0', ...sys }), N('flag', { type: 'boolean' }, { initial: false, ...sys }),
		{ kind: 'operation', data: { key: 'go', params: names, outcomes: [{ key: 'no', kind: 'failure', changes: [] }, { key: 'ok', kind: 'success', changes: ['flag', 'x'] }] } },
		{ kind: 'rule', data: { anchors: [{ operationId: 'go', kind: 'condition', outcome: 'no', predicate: 'p0' }, { operationId: 'go', kind: 'effect', outcome: 'ok' }], expression: { effects: [{ outcome: 'ok', set: { flag: T, x: n('a') } }] } } },
		{ kind: 'rule', data: { expression: { predicates: { p0: { predicate: op('all', ...chain.map(([o, k], i) => op(o, n(names[i + 1]), k ? op('add', n(names[i]), int(k)) : n(names[i])))) } }, ...(computed ? { formulas: { f1: { expression: op('add', int(4096), int(limit - 4096)) } } } : {}), claims: { c: kind === 'absence' ? { kind, after: op('not', flag), never } : { kind, assert: kind === 'reachability' ? never : op('not', never) } } } } }]
}
const CASES = { '原題（公式的門檻）': { computed: true }, '門檻直接寫數字': {}, 'invariant': { kind: 'invariant' }, '走得到（正確答案是成立）': { kind: 'reachability' }, '兩個參數 b＝a＋500': { chain: [['eq', 500]] }, '三個，都是 ≥': { chain: [['gte', 500], ['gte', 40]] }, '三個，都是 ＝': { chain: [['eq', 500], ['eq', 40]] }, '三個，沒有加': { chain: [['eq', 0], ['gte', 0]] }, '三個，門檻 12': { limit: 12 }, '三個，主張用 ＝': { claimOp: 'eq' }, '三個，主張用 ＞': { claimOp: 'gt' }, '四個': { chain: [['eq', 500], ['gte', 40], ['gte', 7]] } }
for (const [name, x] of Object.entries(CASES)) { const r = await both(to4a(spec(x))); console.log(name.padEnd(18), '引擎', r.product?.verdict ?? r.why, (r.product?.reasons ? r.product.reasons.map(y => y.code) : r.product?.limits ?? []).join(), `｜驗算 ${r.oracle?.verdict} ${r.oracle?.verdict === 'unfinished' ? r.oracle.reason.slice(0, 60) : ''}`) }
process.exit(0)
