import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { all, claimSpace, does, FALSE, flag, happens, n, NATURAL, not, NUMBER, number, plus, SYSTEM, TRUE } from './support/state-claim'
import { cmp, effect, failure, field, int, type Json, lit, noun, operation, outcome, predicated, rule, yes } from './support/state-model'

// 「只試了幾個值」的比較，兩邊都要看過（17 §5.1〔共識：D566〕）。計畫 §3.3 列的每一題；答案照 17 章手推。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const at = (operations: readonly SemanticOperation[], claims: Json) => claimSpace(cleanup, operations, claims)
const invariant = (assert: Json, extra: Json = {}): Json => ({ c: { kind: 'invariant', assert, ...extra } })
const ask = async (operations: readonly SemanticOperation[], claim: Json) => (await at(operations, claim)).ask()

const param = (key: string, type: unknown = NUMBER) => noun(key, type)
const fixed = (key: string, type: unknown = NUMBER, extra: Json = {}) => noun(key, type, { outside: 'fixed', ...SYSTEM, ...extra })
const between = (min: number, max: number) => ({ type: 'integer', min: String(min), max: String(max) })
const from = (min: number) => ({ type: 'integer', min: String(min) })
const off = invariant(not(yes(n('on'))))
const SUM = plus(int(30), 40)
const DAY = '2030-01-01T00:00:00Z'
const HOUR = lit('duration', 'PT1H')
/** `go` 的條件成立時把 `on` 設成 true；主張「`on` 一直是 false」。 */
const go = (when: Json, params: readonly string[]) => [flag('on'), ...params.map(key => param(key)), ...does('go', { on: TRUE }, { params, when })]

describe('正確的答案是不成立', () => {
	it.each<readonly [string, () => readonly SemanticOperation[], string]>([
		['等於算出來的常數', () => go(cmp('eq', n('q'), SUM), ['q']), 'fails go(q=70):done'],
		['大於算出來的常數', () => go(cmp('gt', n('q'), SUM), ['q']), 'fails go(q=71):done'],
		['大於設定加 10', () => [number('k', 5), ...go(cmp('gt', n('q'), plus('k', 10)), ['q'])], 'fails go(q=16):done'],
		['型別有上下限', () => [flag('on'), param('q', between(0, 500)), ...does('go', { on: TRUE }, { params: ['q'], when: cmp('eq', n('q'), SUM) })], 'fails go(q=70):done'],
	])('%s', async (_, spec, answer) => {
		expect(await ask(spec(), off)).toBe(answer)
	})

	it('挑的值', async () => {
		const spec = [flag('on'), noun('q', NUMBER), operation('go', [failure('none'), outcome('done', { changes: ['on'], choices: [{ noun: 'q' }] })]), effect('tmp:goEffect', 'go', 'done', { on: TRUE }), predicated('choice', 'tmp:limit', 'go', 'done', cmp('eq', n('q'), SUM))]
		expect(await ask(spec, off)).toMatch(/^fails go\(q=70\):done$|^undecided/u)
	})

	it('三個一起比', async () => {
		expect(await ask(go(all(cmp('gt', n('a'), int(2)), cmp('gt', n('b'), n('a')), cmp('gt', n('c'), n('b'))), ['a', 'b', 'c']), off)).toBe('fails go(a=3 b=4 c=5):done')
		expect(await ask(go(all(cmp('lt', n('c'), int(2)), cmp('lt', n('b'), n('c')), cmp('lt', n('a'), n('b'))), ['a', 'b', 'c']), off)).toMatch(/^fails go/u)
		const low = [flag('on'), ...['a', 'b', 'c'].map(key => param(key, from(-1))), ...does('go', { on: TRUE }, { params: ['a', 'b', 'c'], when: all(cmp('lt', n('c'), int(2)), cmp('lt', n('b'), n('c')), cmp('lt', n('a'), n('b'))) })]
		expect(await ask(low, off)).toMatch(/^fails go\(a=-1 b=0 c=1\)/u)
	})

	it('時間點往後和往前', async () => {
		const day = lit('instant', DAY)
		const moments = (when: Json, make = param) => [flag('on'), ...['x', 'y', 'z'].map(key => make(key, { type: 'instant' })), ...does('go', { on: TRUE }, { params: make === param ? ['x', 'y', 'z'] : [], when })]
		const later = all(cmp('gt', n('x'), plus(day, HOUR)), cmp('gt', n('y'), n('x')), cmp('gt', n('z'), n('y')))
		const earlier = all(cmp('lt', n('x'), day), cmp('lt', n('y'), n('x')), cmp('lt', n('z'), n('y')))
		const hourly = all(cmp('gt', n('x'), plus(day, HOUR)), cmp('gt', n('y'), plus(n('x'), HOUR)), cmp('gt', n('z'), plus(n('y'), HOUR)))
		expect(await ask(moments(later), off)).toMatch(/^fails go/u)
		expect(await ask(moments(earlier), off)).toMatch(/^fails go/u)
		expect(await ask(moments(hourly), off)).toMatch(/^fails go|^undecided threshold_not_reached/u)
		expect(await ask(moments(later, (key, type) => fixed(key, type)), off)).toMatch(/^fails go:done/u)
	})

	it('沒寫起始值的 fixed、for 和 with', async () => {
		expect(await ask([flag('on'), fixed('k'), ...does('go', { on: TRUE }, { when: cmp('eq', n('k'), SUM) })], off)).toBe('fails go:done')
		expect(await ask([number('x', 70), param('p')], invariant(cmp('neq', n('p'), SUM), { for: ['p'] }))).toMatch(/^fails/u)
		expect(await ask([param('q'), ...does('go', {}, { params: ['q'] })], invariant(not(happens('go', 'done', { q: SUM }))))).toBe('fails go(q=70):done')
	})

	it('先存起來再比', async () => {
		expect(await ask([number('x', 0), param('q'), ...does('put', { x: n('q') }, { params: ['q'] })], invariant(cmp('neq', n('x'), SUM)))).toBe('fails put(q=70):done')
		const rows = noun('rows', { type: 'list', fields: [field('qty', NUMBER)] }, { initial: [], ...SYSTEM })
		expect(await ask([rows, param('q'), ...does('add', { rows: { edit: { add: [{ record: { qty: n('q') } }] } } }, { params: ['q'] })], invariant({ op: 'forall', list: 'rows', as: 'r', holds: cmp('neq', { field: 'qty', of: 'r' }, SUM) }))).toBe('fails add(q=70):done')
		expect(await ask([number('x', 0), number('y', 0), param('p'), param('q'), ...does('put', { x: n('p') }, { params: ['p'] }), ...does('set', { y: n('q') }, { params: ['q'] })], invariant(cmp('lte', n('x'), plus('y', 70))))).toMatch(/^fails put/u)
	})

	it('free 的值沒有操作改，也不是固定的', async () => {
		expect(await ask([noun('k', NATURAL, { outside: 'free', initial: '0', ...SYSTEM })], invariant(cmp('lte', n('k'), int(5))))).toMatch(/^fails k=/u)
	})

	it('同一個欄位、不是同一筆', async () => {
		const rows = noun('rows', { type: 'list', fields: [field('qty', NATURAL)] }, { initial: [], ...SYSTEM })
		const spec = [rows, param('q', NATURAL), ...does('add', { rows: { edit: { add: [{ record: { qty: n('q') } }] } } }, { params: ['q'] })]
		const claim = invariant({ op: 'forall', list: 'rows', as: 'r', holds: { op: 'forall', list: 'rows', as: 's', holds: cmp('lte', cmp('sub', { field: 'qty', of: 'r' }, { field: 'qty', of: 's' }), int(9)) } })
		expect(await ask(spec, claim)).toMatch(/^fails add/u)
	})
})

describe('沒有試到關鍵的值：沒有查完，說得出是哪個結果', () => {
	it('兩個參數相減', async () => {
		const spec = [flag('on'), param('a'), param('b', from(10)), ...does('go', { on: TRUE }, { params: ['a', 'b'], when: cmp('gt', cmp('sub', n('a'), n('b')), int(17)) })]
		expect(await ask(spec, off)).toMatch(/^fails go|^undecided threshold_not_reached/u)
	})

	it('每個比較各自看過，合起來沒有試到', async () => {
		// 換算得出來的試得到（`state-model-claims-param-gap.test.ts`）；相乘的換算不出來。
		expect(await ask(go(all(cmp('gt', n('a'), int(50)), cmp('gt', n('b'), plus('a', 10))), ['a', 'b']), off)).toBe('fails go(a=51 b=62):done')
		expect(await ask(go(all(cmp('gt', n('a'), int(50)), cmp('gt', n('b'), plus(cmp('mul', n('a'), n('a')), 10))), ['a', 'b']), off)).toBe('undecided threshold_not_reached(go done)')
		expect(await ask(go(all(cmp('gt', n('a'), int(2)), cmp('gt', n('b'), plus('a', 1)), cmp('gt', n('c'), plus('b', 1))), ['a', 'b', 'c']), off)).toMatch(/^fails go|^undecided threshold_not_reached\(go done\)$/u)
		const closing = [flag('on'), flag('closed'), number('k', 0), param('q'), ...does('close', { k: int(100), closed: TRUE }), ...does('go', { on: TRUE }, { params: ['q'], when: all(yes(n('closed')), cmp('gt', n('q'), plus('k', 10))) })]
		expect(await ask(closing, off)).toMatch(/^fails close:done go|^undecided threshold_not_reached\(go done\)$/u)
	})

	it('同時有會變的整數', async () => {
		const quota = fixed('quota', from(10))
		expect(await ask([quota, noun('used', NATURAL, { initial: '0', ...SYSTEM }), param('q', NATURAL), ...does('put', { used: plus('used', 'q') }, { params: ['q'] })], invariant(cmp('lte', n('used'), n('quota'))))).toMatch(/^fails put|^undecided threshold_not_reached/u)
		expect(await ask([quota, noun('used', NATURAL, { initial: '0', ...SYSTEM }), ...does('put', { used: plus('used', 1) })], invariant(cmp('lte', n('used'), n('quota'))))).toMatch(/^fails put|^undecided threshold_not_reached/u)
	})
})

describe('對的規格要說成立', () => {
	it('存進去的值照條件擋掉', async () => {
		expect(await ask([number('qty', 0), param('q'), ...does('set', { qty: n('q') }, { params: ['q'], when: cmp('lte', n('q'), int(100)) })], invariant(cmp('lte', n('qty'), int(100))))).toBe('holds')
	})

	it('到期晚於建立', async () => {
		const spec = [noun('made', { type: 'instant' }, { initial: DAY, ...SYSTEM }), noun('due', { type: 'instant' }, { initial: '2030-04-01T00:00:00Z', ...SYSTEM }), param('t', { type: 'instant' }), ...does('create', { made: n('t'), due: plus(n('t'), lit('duration', 'P90D')) }, { params: ['t'] })]
		expect(await ask(spec, invariant(cmp('gt', n('due'), n('made'))))).toBe('holds')
	})

	it('型別已經決定', async () => {
		expect(await ask([flag('on'), param('q', from(3)), ...does('go', { on: TRUE }, { params: ['q'], when: cmp('lt', n('q'), int(2)) })], off)).toBe('holds')
		expect(await ask([fixed('a', NATURAL), fixed('b', NATURAL)], invariant(cmp('gte', plus('a', 'b'), int(0))))).toBe('holds')
		const old = (type: unknown) => noun('old', type, { initial: '5', ...SYSTEM })
		expect(await ask([old(from(1)), param('a', from(2)), ...does('put', { old: n('a') }, { params: ['a'] })], invariant(cmp('neq', n('old'), int(1))))).toBe('holds')
		// 另一個來源沒有下限：不能當成已經決定。
		expect(await ask([old(NUMBER), param('a', from(2)), param('b'), ...does('put', { old: n('a') }, { params: ['a'] }), ...does('other', { old: n('b') }, { params: ['b'], when: cmp('gt', n('b'), int(1)) })], invariant(cmp('neq', n('old'), int(1))))).toBe('holds')
	})

	it('額度', async () => {
		const quota = fixed('quota', from(1))
		const used = noun('used', NATURAL, { initial: '0', ...SYSTEM })
		expect(await ask([quota, used, ...does('put', { used: plus('used', 1) }, { when: cmp('lt', n('used'), n('quota')) })], invariant(cmp('lte', n('used'), n('quota'))))).toBe('holds')
		expect(await ask([quota, used, param('q', from(1)), ...does('put', { used: plus('used', 'q') }, { params: ['q'], when: cmp('lte', plus('used', 'q'), n('quota')) })], invariant(cmp('lte', n('used'), n('quota'))))).toBe('holds')
	})

	it('前面的條件永遠不成立、清單一直是空的、assume 排除掉的', async () => {
		const closed = (...order: readonly Json[]) => [flag('on'), flag('closed'), number('k', 0), param('q'), ...does('go', { on: TRUE }, { params: ['q'], when: all(...order) })]
		const [first, second] = [yes(n('closed')), cmp('gt', n('q'), plus('k', 10))]
		expect(await ask(closed(first, second), off)).toBe('holds')
		const rows = noun('rows', { type: 'list', fields: [field('qty', NUMBER)] }, { initial: [], ...SYSTEM })
		expect(await ask([rows, fixed('k')], invariant({ op: 'forall', list: 'rows', as: 'r', holds: cmp('gt', { field: 'qty', of: 'r' }, n('k')) }))).toBe('holds')
		expect(await ask([fixed('k')], invariant(cmp('lte', n('k'), int(100)), { assume: cmp('lte', n('k'), int(100)) }))).toBe('holds')
		// 順序反過來，或條件本來就互相矛盾：照規則就是沒有查完。
		expect(await ask([...closed(second, first)], off)).toBe('undecided threshold_not_reached(go done)')
		expect(await ask([flag('on'), number('k', 0), param('q'), ...does('go', { on: TRUE }, { params: ['q'], when: all(cmp('gt', n('q'), plus('k', 10)), cmp('lt', n('q'), n('k'))) })], off)).toBe('undecided threshold_not_reached(go done)')
	})

	it('來源只看一層', async () => {
		const spec = [noun('last', from(1), { initial: '5', ...SYSTEM }), noun('old', from(1), { initial: '5', ...SYSTEM }), param('a', from(2)), ...does('put', { last: n('a') }, { params: ['a'] }), ...does('copy', { old: n('last') })]
		expect(await ask(spec, invariant(cmp('neq', n('old'), int(1))))).toBe('undecided threshold_not_reached(old assert#0)')
	})
})

describe('寫在決策表裡的比較', () => {
	/** 一欄（可以是公式）和一格，輸出 `gate.o`。 */
	const gate = (column: string, cell: Json, formula?: Json) => [
		...(formula ? [rule('tmp:formula', { expression: { formulas: { [column]: { type: NUMBER, expression: formula } } } })] : []),
		rule('tmp:gate', { decisionTable: { key: 'gate', inputs: [formula ? { formula: column } : column], outputs: [{ key: 'o', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'in', when: { [column]: cell }, then: { o: true } }, { key: 'rest', then: { o: false } }] } }),
	]
	const open = yes({ output: 'gate.o' })

	it('格子的數，和格子對的公式', async () => {
		expect(await ask([...gate('q', { gt: '70' }), ...go(open, ['q'])], off)).toBe('fails go(q=71):done')
		expect(await ask([...gate('k', { gt: '70' }), fixed('k'), ...go(open, [])], off)).toBe('fails go:done')
		const far = [...gate('gap', { gt: '17' }, cmp('sub', n('a'), n('b'))), flag('on'), param('a', between(0, 30)), param('b', from(10)), ...does('go', { on: TRUE }, { params: ['a', 'b'], when: open })]
		expect(await ask(far, off)).toBe('fails go(a=29 b=10):done')
	})

	it('合起來要的那一組沒有試到：指出那個操作的結果', async () => {
		const spec = [...gate('gap', { gt: '10' }, cmp('sub', n('b'), cmp('mul', n('a'), n('a')))), ...go(all(cmp('gt', n('a'), int(50)), open), ['a', 'b'])]
		expect(await ask(spec, off)).toBe('undecided threshold_not_reached(go done)')
	})

	it('主張讀的表也看碰不碰得到門檻', async () => {
		const log = noun('log', { type: 'list', fields: [field('x', NUMBER)] }, { initial: [], ...SYSTEM })
		const spec = [log, number('n', 0), ...gate('n', { gt: '5' }), ...does('put', { n: plus('n', 1), log: { edit: { add: [{ record: { x: int(1) } }] } } }, { when: cmp('neq', { op: 'count', list: 'log', as: 'r' }, int(1000)) })]
		expect(await ask(spec, invariant(not(open)))).toMatch(/^fails (?:put:done ?){6}$/u)
	})
})

describe('限定', () => {
	it('只跟寫死的數比的、沒有地方讀的參數不算', async () => {
		const space = await at([flag('on'), param('q'), param('memo'), ...does('go', { on: FALSE }, { params: ['q', 'memo'], when: cmp('lte', n('q'), int(100)) })], off)
		expect([space.ask(), space.limits()]).toEqual(['holds', []])
	})

	it('存起來的算', async () => {
		const space = await at([number('qty', 0), param('q'), ...does('set', { qty: n('q') }, { params: ['q'], when: cmp('lte', n('q'), int(100)) })], invariant(cmp('lte', n('qty'), int(100))))
		expect(space.limits()).toEqual(['values set.q'])
	})

	it('設定列成限定', async () => {
		const space = await at([number('k', 5), number('x', 0), ...does('put', { x: n('k') })], invariant(cmp('lte', n('x'), n('k'))))
		expect([space.ask(), space.limits()]).toEqual(['holds', ['setting k']])
	})
})
