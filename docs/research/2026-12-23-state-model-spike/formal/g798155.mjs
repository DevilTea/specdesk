// g798155 的變化：save 挑的 fresh 編號可以比 `last` 的下限小，存進去不合型別，之後不知道（17 章 §1.5）。正確答案都是沒有查完，除非另外註明。
import { both } from './both.mjs'
import { to4a } from './spec.mjs'
const n = noun => ({ noun }), op = (o, ...args) => ({ op: o, args }), int = v => ({ literal: { type: 'integer', value: String(v) } }), sys = { per: 'system' }, have = op('isPresent', n('last'))
const spec = (claim, { fresh = true, min = '3' } = {}) => [{ kind: 'noun', data: { key: 'a', type: { type: 'integer', min: '0' } } }, { kind: 'noun', data: { key: 'last', type: { type: 'integer', min }, initial: '5', ...sys } },
	{ kind: 'operation', data: { key: 'save', params: fresh ? [] : ['a'], outcomes: [{ key: 'ok', kind: 'success', changes: ['last'], ...(fresh ? { choices: [{ noun: 'a', fresh: true }] } : {}) }] } },
	{ kind: 'rule', data: { anchors: [{ operationId: 'save', kind: 'effect', outcome: 'ok' }], expression: { effects: [{ outcome: 'ok', set: { last: n('a') } }] } } }, { kind: 'rule', data: { expression: { claims: { c: claim } } } }]
const CASES = { '原題：absence，isPresent': [{ kind: 'absence', after: op('not', have), never: have }], 'invariant，isPresent': [{ kind: 'invariant', assert: have }], 'invariant，last ≥ 3': [{ kind: 'invariant', assert: op('gte', n('last'), int(3)) }], 'invariant，isPresent，a 是參數': [{ kind: 'invariant', assert: have }, { fresh: false }], 'absence，a 是參數': [{ kind: 'absence', after: op('not', have), never: have }, { fresh: false }], 'last 從 0 起（正確答案是成立）': [{ kind: 'invariant', assert: have }, { min: '0' }] }
for (const [name, [claim, x]] of Object.entries(CASES)) { const r = await both(to4a(spec(claim, x))); console.log(name.padEnd(24), '引擎', r.product?.verdict ?? r.why, (r.product?.reasons ? r.product.reasons.map(y => y.code) : r.product?.limits ?? []).join(), `｜驗算 ${r.oracle?.verdict} ${r.oracle?.verdict === 'unfinished' ? r.oracle.reason.slice(0, 50) : ''}`) }
process.exit(0)
