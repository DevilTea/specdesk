import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { factsOf } from '../src/platform/semantic/state-model/facts'
import { valuesOf } from '../src/platform/semantic/state-model/values'
import { all, any, claimSpace, does, FALSE, flag, happens, n, not, NUMBER, SYSTEM, TRUE } from './support/state-claim'
import { cmp, effect, field, int, type Json, lamp, lit, noun, operation, outcome, rule, yes } from './support/state-model'

// 「不同的編號之間當成不會重複」什麼時候列、列出哪幾種（17 §5.3〔D559、D587 (7)〕；docs/plan/state-model.md §3.3 要求的題目）。答案照 17 章手推。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const ID = { type: 'integer', min: '1' }
const CODE = { type: 'text' }
const fresh = (...keys: readonly string[]) => ({ extra: { choices: keys.map(key => ({ noun: key, fresh: true })) } })
const list = (key: string, type: Json, initial: readonly Json[] = [], more: readonly Json[] = []) => noun(key, { type: 'list', identity: 'id', fields: [field('id', type), ...more] }, { ...SYSTEM, initial })
const row = (record: Json): Json => ({ edit: { add: [{ record }] } })
const same = (left: unknown, right: unknown) => cmp('eq', left, right)
const never = (assert: unknown, extra: Json = {}): Json => ({ kind: 'invariant', assert: not(assert), ...extra })
const some = (key: string, as: string, holds: unknown): Json => ({ op: 'exists', list: key, as, holds })
const at = (as: string, id = 'id'): Json => ({ field: id, of: as })

/** 訂單和票各自挑編號，各放進一份清單。 */
const two = (type: Json): readonly SemanticOperation[] => [
	noun('newOrder', type), noun('newTicket', type), list('orders', type), list('tickets', type),
	...does('order', { orders: row({ id: n('newOrder') }) }, fresh('newOrder')), ...does('ticket', { tickets: row({ id: n('newTicket') }) }, fresh('newTicket')),
]
const LISTED = 'names_apart orders.id tickets.id'
/** 有一張訂單和一張票符合。 */
const pair = (holds: (order: Json, ticket: Json) => unknown): Json => some('orders', 'o', some('tickets', 't', holds(at('o'), at('t'))))
const SAME = pair(same)
const apart = (limits: readonly string[]) => limits.filter(item => item.startsWith('names_apart'))

describe('兩種編號拿來比', () => {
	/** 結論；成立時再加上列出來的那一項。 */
	const ask = async (operations: readonly SemanticOperation[], claim: Json) => {
		const space = await claimSpace(cleanup, operations, { c: claim })
		const answer = space.ask('c')
		return answer.startsWith('holds') ? [answer, ...apart(space.limits('c'))] : [answer]
	}

	it('各自遞增的兩種編號永遠不同：成立，限定大小；文字的是證明', async () => {
		expect(await ask(two(ID), never(SAME))).toEqual(['holds', LISTED])
		expect(await ask(two(NUMBER), never(SAME))).toEqual(['holds', LISTED])
		expect(await ask(two(CODE), never(SAME))).toEqual(['holds'])
	})

	it('走得到兩個編號相同：沒有查完；文字的是不成立', async () => {
		const reach = { kind: 'reachability', assert: SAME }
		expect((await ask(two(ID), reach))[0]).toMatch(/^undecided .*not_found_in_range\(orders\.id tickets\.id names_apart\)/u)
		expect((await ask(two(CODE), reach))[0]).not.toContain('names_apart')
	})

	it('挑的編號和同一次呼叫的數量比', async () => {
		const spec = (type: Json, start: string) => [noun('id', type), noun('qty', type), noun('lastId', type, { ...SYSTEM, initial: start }), noun('lastQty', type, { ...SYSTEM, initial: `${start}${start}` }), ...does('order', { lastId: n('id'), lastQty: n('qty') }, { params: ['qty'], ...fresh('id') })]
		expect(await ask(spec(ID, '1'), never(same(n('lastId'), n('lastQty'))))).toEqual(['holds', 'names_apart id lastQty'])
		expect(await ask(spec(CODE, 'a'), never(same(n('lastId'), n('lastQty'))))).toEqual(['holds'])
	})

	it('主張的 `for` 只負責連：各自和它比，不會同時相等', async () => {
		const spec = (type: Json) => [noun('p', type), ...two(type)]
		const both = never(all(some('orders', 'o', same(at('o'), n('p'))), some('tickets', 't', same(at('t'), n('p')))), { for: ['p'] })
		expect(await ask(spec(ID), both)).toEqual(['holds', LISTED])
		expect(await ask(spec(CODE), both)).toEqual(['holds'])
	})

	it('`for` 只和一種編號比：自己不算來源', async () => {
		const spec = [noun('p', ID), flag('sold'), ...two(ID), ...does('sell', { sold: TRUE }, { when: cmp('gt', { op: 'count', list: 'orders', as: 'o' }, int(0)) })]
		// 有賣出去就一定有訂單；問的時候順便和 `p` 比。
		expect(await ask(spec, { kind: 'invariant', for: ['p'], assert: any(not(yes(n('sold'))), some('orders', 'o', same(at('o'), n('p'))), some('orders', 'o', cmp('neq', at('o'), n('p')))) })).toEqual(['holds'])
	})

	it.each<readonly [string, () => readonly [readonly SemanticOperation[], Json]]>([
		['經過公式', () => [[rule('tmp:shown', { expression: { formulas: { clash: { type: { type: 'boolean' }, expression: { op: 'if', condition: SAME, then: TRUE, else: FALSE } } } } })], never(yes({ formula: 'clash' }))]],
		['經過 Predicate', () => [[rule('tmp:shown', { expression: { predicates: { clash: { predicate: SAME } } } })], never({ predicate: 'clash' })]],
		['寫在相關的操作的條件裡', () => [[flag('bad'), ...does('mark', { bad: TRUE }, { when: SAME })], never(yes(n('bad')))]],
		['先存進別的欄位再比', () => [[list('copies', NUMBER, [], [field('of', ID)]), noun('no', NUMBER), ...does('keep', { copies: row({ id: n('no'), of: n('newOrder') }), orders: row({ id: n('newOrder') }) }, fresh('no', 'newOrder'))], never(some('copies', 'c', some('tickets', 't', same(at('c', 'of'), at('t')))))]],
		['決策表的欄', () => [[rule('tmp:gaps', { expression: { formulas: { gap: { type: { type: 'boolean' }, expression: { op: 'if', condition: SAME, then: TRUE, else: FALSE } } } } }), noun('clashing', { type: 'boolean' }, { definedBy: { formula: 'gap' } }), rule('tmp:shown', { decisionTable: { key: 'sorted', inputs: ['clashing'], outputs: [{ key: 'bad', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'on', when: { clashing: true }, then: { bad: true } }, { key: 'off', when: {}, then: { bad: false } }] } })], never(yes({ output: 'sorted.bad' }))]],
	])('%s', async (_, make) => {
		const [more, claim] = make()
		expect(await ask([...two(ID), ...more], claim)).toEqual(['holds', LISTED])
	})

	it('另一邊是小數：5 和 5.0 是同一個值，也算', async () => {
		const spec = [noun('id', ID), noun('lastId', ID, { ...SYSTEM, initial: '1' }), noun('weight', { type: 'decimal', scale: 1 }, { ...SYSTEM, initial: '5.0' }), ...does('order', { lastId: n('id') }, { when: same(n('lastId'), int(1)), ...fresh('id') })]
		const space = await claimSpace(cleanup, spec, { never: never(same(n('lastId'), n('weight'))), reach: { kind: 'reachability', assert: same(n('lastId'), n('weight')) } })
		// `weight` 現在存著 5.0，挑不挑得到 5 有兩種讀法（D587 (13)）；走不到的原因裡要寫出是哪兩種。
		expect(space.ask('never')).toMatch(/^undecided/u)
		expect(space.ask('reach')).toMatch(/^undecided .*not_found_in_range\((?:id weight|weight id) names_apart\)/u)
	})

	it('集合的交集也是拿兩邊來比', async () => {
		const set = (of: Json): Json => ({ type: 'set', of })
		const spec = [
			...two(ID), noun('some', set({ type: 'ref', list: 'orders' })), noun('numbers', set(ID)), noun('mine', set({ type: 'ref', list: 'orders' }), { ...SYSTEM, initial: [] }), noun('theirs', set(ID), { ...SYSTEM, initial: [] }),
			...does('pick', { mine: n('some'), theirs: n('numbers') }, { params: ['some', 'numbers'] }),
		]
		const space = await claimSpace(cleanup, spec, { c: { kind: 'reachability', assert: not({ op: 'isEmpty', args: [{ op: 'intersect', args: [n('mine'), n('theirs')] }] }) } })
		// 集合裡有哪些，現在當成不知道，所以是沒有查完；原因裡要寫出另一邊的 `theirs`。
		expect(space.ask('c')).toMatch(/^undecided .*not_found_in_range\([^)]*orders\.id[^)]*theirs[^)]* names_apart\)|^undecided .*not_found_in_range\([^)]*theirs[^)]*orders\.id[^)]* names_apart\)/u)
	})

	it('`with` 比的也算', async () => {
		// 傳進來的是訂單編號；問的是拿票號來關。
		const spec = (type: Json) => [...two(type), noun('asked', type), noun('t', type), flag('closed'), ...does('close', { closed: TRUE }, { params: ['asked'], when: some('orders', 'o', same(at('o'), n('asked'))) })]
		const claim = never(all(happens('close', 'done', { asked: n('t') }), some('tickets', 'x', same(at('x'), n('t')))), { for: ['t'] })
		expect(await ask(spec(ID), claim)).toEqual(['holds', 'names_apart asked orders.id tickets.id'])
		expect(await ask(spec(CODE), claim)).toEqual(['holds'])
	})

	it('拿來比的是同一種編號（值會從一個流到另一個）：證明', async () => {
		const twice = [noun('id', ID), list('orders', ID), list('old', ID), ...does('order', { orders: row({ id: n('id') }) }, fresh('id')), ...does('archive', { old: row({ id: n('id') }) }, fresh('id'))]
		expect(await ask(twice, never(some('orders', 'o', some('old', 't', same(at('o'), at('t'))))))).toEqual(['holds'])
		const rows = [noun('id', ID), noun('seen', ID, { ...SYSTEM, initial: '1' }), list('orders', ID, [], [field('copy', ID)]), ...does('order', { orders: row({ id: n('id'), copy: n('id') }) }, fresh('id'))]
		expect(await ask(rows, { kind: 'invariant', assert: { op: 'forall', list: 'orders', as: 'o', holds: same(at('o'), at('o', 'copy')) } })).toEqual(['holds'])
	})

	it('沒有拿來比：兩種編號都在，也是證明', async () => {
		const spec = [...two(ID), flag('lit'), ...does('light', { lit: TRUE }, { when: pair((order, ticket) => all(cmp('neq', order, order), cmp('neq', ticket, ticket))) })]
		expect(await ask(spec, never(yes(n('lit'))))).toEqual(['holds'])
		// 沒有 `fresh`：參數本來就什麼值都給得進來。
		const given = [noun('a', ID), noun('b', ID), noun('x', ID, { ...SYSTEM, initial: '1' }), ...does('put', { x: n('a') }, { params: ['a', 'b'], when: same(n('a'), n('b')) })]
		expect((await ask(given, { kind: 'invariant', assert: any(same(n('x'), int(1)), cmp('neq', n('x'), int(1))) })).filter(item => item.startsWith('names_apart'))).toEqual([])
	})
})

describe('編號和規格寫死的數比', () => {
	const spec = (type: Json, start: string, rows: readonly Json[]) => [
		noun('id', type), noun('last', type, { ...SYSTEM, initial: start }), list('ts', type, rows), ...does('order', { last: n('id') }, fresh('id')),
	]
	const isOne = (value: Json) => never(same(n('last'), value))

	it('那個數是別的清單一開始的識別值：成立，限定大小；文字的是證明', async () => {
		const space = await claimSpace(cleanup, spec(ID, '9', [{ id: '1' }]), { c: isOne(int(1)) })
		expect([space.ask('c'), space.limits('c')]).toEqual(['holds', ['names_apart id ts.id']])
		const text = await claimSpace(cleanup, spec(CODE, 'z', [{ id: 'a' }]), { c: isOne(lit('text', 'a')) })
		expect([text.ask('c'), text.limits('c')]).toEqual(['holds', []])
	})

	it('是自己這一種一開始就有的：證明；沒有人占住的：不成立', async () => {
		const own = [noun('id', ID), noun('last', ID, { ...SYSTEM, initial: '9' }), list('ts', ID, [{ id: '1' }]), ...does('order', { last: n('id'), ts: row({ id: n('id') }) }, fresh('id'))]
		const space = await claimSpace(cleanup, own, { c: isOne(int(1)) })
		expect([space.ask('c'), space.limits('c').filter(item => item.startsWith('names_apart'))]).toEqual(['holds', []])
		expect((await claimSpace(cleanup, spec(ID, '9', [{ id: '2' }]), { c: isOne(int(1)) })).ask('c')).toBe('fails order(id=1):done')
	})

	it('和算出來的數比：剛好是那一個也算', async () => {
		// `us` 一直只有一筆，所以是拿 1 來比；`ts` 占住 1，工具才挑不到。
		const count = { op: 'count', list: 'us', as: 'u' }
		const more = [list('us', CODE, [{ id: 'a' }]), noun('size', ID, { ...SYSTEM, initial: '7' }), ...does('measure', { size: count })]
		const claims = { direct: isOne(count), minus: isOne(cmp('sub', int(2), count)), fixed: isOne(cmp('add', int(2), int(3))) }
		const listed = async (rows: readonly Json[], answer: RegExp) => {
			const space = await claimSpace(cleanup, [...spec(ID, '9', rows), ...more], claims)
			expect(space.ask('direct')).toMatch(answer)
			// 結論不一定會列出限定，所以直接看會列哪幾種。
			return Object.fromEntries(Object.keys(claims).map((key) => {
				const [relevant, claim] = [space.relevant(key), space.claim(key)]
				return [key, valuesOf(space.world, factsOf(space.world, relevant, claim), relevant, claim).apart.length]
			}))
		}
		// 算得出是 5 的不是「不知道是多少」，和 `ts` 的 1 無關。
		expect(await listed([{ id: '1' }], /^(?:holds|undecided)/u)).toEqual({ direct: 2, minus: 2, fixed: 0 })
		expect(await listed([], /^(?:fails|undecided)/u)).toEqual({ direct: 0, minus: 0, fixed: 0 })
	})

	it('放不進型別的數不算', async () => {
		const space = await claimSpace(cleanup, spec(ID, '9', [{ id: '1' }]), { c: isOne(int(0)) })
		expect([space.ask('c'), space.limits('c')]).toEqual(['holds', []])
	})

	it('一定要先做的那一步，把那個數放進別的清單，或當成同一次呼叫的參數', async () => {
		const LAID = yes(n('laid'))
		const base = [noun('id', ID), noun('q', ID), noun('last', ID, { ...SYSTEM, initial: '9' }), flag('laid')]
		const stored = [...base, list('ts', ID), ...does('lay', { laid: TRUE, ts: row({ id: int(5) }) }), ...does('order', { last: n('id') }, { when: LAID, ...fresh('id') })]
		const first = await claimSpace(cleanup, stored, { c: isOne(int(5)) })
		if (first.answer('c').status === 'holds') expect(first.limits('c')).toContain('names_apart id ts.id')
		const given = [...base, ...does('order', { last: n('id') }, { params: ['q'], when: same(n('q'), int(5)), ...fresh('id') })]
		const second = await claimSpace(cleanup, given, { c: isOne(int(5)) })
		expect(second.ask('c')).toBe('holds')
		expect(second.limits('c')).toContain('names_apart id q')
	})

	it('占住那個數的值是算出來的，規格裡沒有寫它是多少', async () => {
		const count = { op: 'count', list: 'us', as: 'u' }
		const base = [noun('id', ID), noun('q', ID), noun('last', ID, { ...SYSTEM, initial: '9' }), flag('laid'), list('us', CODE, [{ id: 'a' }]), list('ts', ID)]
		// 參數一定是 1，同一次挑的編號就不會是 1。
		const given = await claimSpace(cleanup, [...base, ...does('order', { last: n('id') }, { params: ['q'], when: same(n('q'), count), ...fresh('id') })], { c: isOne(int(1)) })
		expect([given.ask('c'), apart(given.limits('c'))]).toEqual(['holds', ['names_apart id q']])
		// 賣之前一定先把 1 放進別的清單。
		const stored = await claimSpace(cleanup, [...base, ...does('lay', { laid: TRUE, ts: row({ id: count }) }, { when: not(yes(n('laid'))) }), ...does('order', { last: n('id') }, { when: yes(n('laid')), ...fresh('id') })], { c: isOne(int(1)) })
		const [relevant, claim] = [stored.relevant('c'), stored.claim('c')]
		const kinds = valuesOf(stored.world, factsOf(stored.world, relevant, claim), relevant, claim).apart.map(key => stored.names([key.split('/')[0]!])[0])
		expect(kinds.sort()).toEqual(['id', 'ts'])
	})

	it('挑不挑得到靠這個前提：別的清單只放自己挑的編號，也可能先占住', async () => {
		const START = same(n('last'), int(77))
		const spec = (type: Json, start: string, value: Json) => [noun('id', type), noun('q', type), noun('newTicket', type), noun('last', type, { ...SYSTEM, initial: start }), list('tickets', type), ...does('pick', { last: n('id') }, { when: same(n('last'), value), ...fresh('id') }), ...does('ticket', { tickets: row({ id: n('newTicket') }) }, fresh('newTicket'))]
		const space = await claimSpace(cleanup, spec(ID, '77', int(77)), { c: { kind: 'recoverability', for: ['q'], when: START, assert: same(n('last'), n('q')) } })
		expect([space.ask('c'), apart(space.limits('c'))]).toEqual(['holds', ['names_apart id tickets.id']])
	})
})

/** 整筆 `record` 的比較，拿來比的是裡面的欄位：`id` 挑 1 時和 `ts` 一開始就有的 1 撞號，`ts` 也剛好只有一筆。 */
describe('編號在整筆 `record` 裡比', () => {
	const INT = { type: 'integer' }
	const A = { type: 'record', fields: [field('a', INT)] }
	const size = { op: 'count', list: 'ts', as: 'k' }
	const base = (type: Json, initial: Json, set: Json) => [noun('id', ID), list('ts', ID, [{ id: '1' }]), noun('rec', type, { ...SYSTEM, initial }), ...does('order', { rec: set }, fresh('id'))]
	const inA = base(A, { a: '-9' }, { record: { a: n('id') } })
	const IN = { type: 'record', fields: [field('o', A)] }
	const AB = { type: 'record', fields: [field('a', INT), field('b', INT)] }
	const formulas = rule('tmp:formulas', { expression: { formulas: { size: { type: INT, expression: size } } } })
	const weight = noun('weight', { type: 'decimal', scale: 1 }, { ...SYSTEM, initial: '1.0' })
	const cases: Readonly<Record<string, readonly [operations: readonly SemanticOperation[], clash: unknown]>> = {
		筆數: [inA, same(n('rec'), { record: { a: size } })],
		'筆數，`ts` 的別的欄位會變': [[noun('id', ID), list('ts', ID, [{ id: '1', v: '3' }], [field('v', INT)]), ...does('touch', { ts: { edit: { change: { set: { v: int(7) } } } } }), ...inA.slice(2)], same(n('rec'), { record: { a: size } })],
		經過公式: [[...inA, formulas], same(n('rec'), { record: { a: { formula: 'size' } } })],
		兩個欄位: [base(AB, { a: '-9', b: '5' }, { record: { a: n('id'), b: int(5) } }), same(n('rec'), { record: { a: size, b: int(5) } })],
		巢狀: [base(IN, { o: { a: '-9' } }, { record: { o: { record: { a: n('id') } } } }), same(n('rec'), { record: { o: { record: { a: size } } } })],
		小數: [[...inA, weight], same(n('rec'), { record: { a: n('weight') } })],
		寫死的: [inA, same(n('rec'), { record: { a: int(1) } })],
	}
	it.each(Object.entries(cases))('%s：要列，或沒有查完', async (_, [operations, clash]) => {
		const space = await claimSpace(cleanup, operations, { c: never(clash) })
		if (space.ask('c') === 'holds') expect(apart(space.limits('c')).join()).toMatch(/^names_apart .*ts\.id/u)
		else expect(space.ask('c')).toMatch(/^undecided /u)
		// 之後查得完時也不能漏，所以直接看會列哪幾種。
		const [relevant, claim] = [space.relevant('c'), space.claim('c')]
		expect(valuesOf(space.world, factsOf(space.world, relevant, claim), relevant, claim).apart.length).toBeGreaterThan(1)
	})

	it('整筆比逼出 1，先被別種編號占住', async () => {
		const spec = [
			noun('id', ID), noun('tid', ID), list('us', ID, [{ id: '50' }]), list('zs', ID), noun('rec', A, { ...SYSTEM, initial: { a: '-3' } }), noun('last', INT, { ...SYSTEM, initial: '-9' }),
			...does('put', { zs: row({ id: n('tid') }), rec: { record: { a: n('tid') } } }, { when: same({ op: 'count', list: 'zs', as: 'k' }, int(0)), ...fresh('tid') }),
			...does('order', { last: n('id') }, { when: same(n('rec'), { record: { a: { op: 'count', list: 'us', as: 'k' } } }), ...fresh('id') }),
		]
		const space = await claimSpace(cleanup, spec, { c: never(same(n('last'), int(1))) })
		if (space.ask('c') === 'holds') expect(apart(space.limits('c'))).not.toEqual([])
		else expect(space.ask('c')).toMatch(/^(?:undecided|fails) /u)
	})
})

describe('`ref` 和主體的名字', () => {
	it('`ref` 欄位存的是它指的那一種', async () => {
		const few = (key: string) => cmp('lt', { op: 'count', list: key, as: 'k' }, int(2))
		const spec = [
			noun('id', ID), noun('tid', ID), noun('lid', CODE), list('os', ID), list('ts', ID), list('ls', CODE, [], [field('ord', { type: 'ref', list: 'os' })]),
			...does('order', { os: row({ id: n('id') }), ls: row({ id: n('lid'), ord: n('id') }) }, { when: few('os'), ...fresh('id', 'lid') }),
			...does('ticket', { ts: row({ id: n('tid') }) }, { when: few('ts'), ...fresh('tid') }),
		]
		const claims = {
			other: never(some('ts', 't', some('ls', 'l', same(at('t'), at('l', 'ord'))))),
			own: { kind: 'invariant', assert: { op: 'forall', list: 'ls', as: 'l', holds: some('os', 'o', same(at('o'), at('l', 'ord'))) } },
		}
		const space = await claimSpace(cleanup, spec, claims)
		expect([space.ask('other'), apart(space.limits('other'))]).toEqual(['holds', ['names_apart os.id ts.id']])
		expect([space.ask('own'), apart(space.limits('own'))]).toEqual(['holds', []])
	})

	it('好幾種主體都用整數名字：存起來再和另一種比，或直接比', async () => {
		const kind = (key: string, by: string, stored: string) => [
			noun(by, ID), lamp(key, { per: { nounId: `tmp:${by}` } }), noun(stored, { type: 'integer' }, { ...SYSTEM, initial: '-1' }),
			operation(`open${key}`, [outcome('done', { creates: `tmp:${key}`, changes: [stored], choices: [{ noun: by, fresh: true }] })]), effect(`tmp:e_${key}`, `open${key}`, 'done', { [stored]: n(by) }),
		]
		const exists = (key: string) => ({ state: { lifecycleId: `tmp:${key}` }, in: ['off'] })
		const claims = { stored: never(all(same(n('va'), n('vb')), cmp('gt', n('va'), int(0)))), named: never(all(same(n('acc'), n('car')), exists('la'), exists('lb')), { for: ['acc', 'car'] }) }
		const space = await claimSpace(cleanup, [...kind('la', 'acc', 'va'), ...kind('lb', 'car', 'vb')], claims)
		for (const key of Object.keys(claims)) {
			if (space.ask(key) === 'holds') expect(apart(space.limits(key))).toEqual(['names_apart acc car'])
			else expect(space.ask(key)).toMatch(/^undecided /u)
		}
	})
})
