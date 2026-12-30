import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import type { ClaimCheckOptions } from '../src/platform/semantic/state-model/check-claim'
import { all, any, claimSpace, does, FALSE, flag, n, not, number, NUMBER, plus, SYSTEM, TRUE } from './support/state-claim'
import { cmp, field, int, type Json, lit, noun, rule, TEXT, yes } from './support/state-model'

// 檢查的範圍和型別自己的上下限（17 §5.1〔共識：D584〕）。答案照 17 章手推。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const at = (operations: readonly SemanticOperation[], assert: Json, kind = 'invariant') => claimSpace(cleanup, operations, { c: { kind, assert } })
const ask = async (operations: readonly SemanticOperation[], assert: Json, kind?: string, options?: ClaimCheckOptions) => (await at(operations, assert, kind)).ask('c', options)

const between = (min: number | undefined, max: number | undefined) => ({ type: 'integer', ...(min === undefined ? {} : { min: String(min) }), ...(max === undefined ? {} : { max: String(max) }) })
const typed = (type: Json, initial = 0) => noun('n', type, { initial: String(initial), ...SYSTEM })
const off = not(yes(n('g')))

describe('型別有上下限的整數，走到型別的上下限（D584 (2)）', () => {
	it.each<readonly [string, Json, number]>([['上限', between(0, 3), 1], ['比檢查的範圍大的上限', between(0, 40), 1], ['下限', between(-5, undefined), -1], ['一次加二', between(0, 11), 2]])('沒有條件的加減一定會超出：%s', async (_, type, by) => {
		expect(await ask([typed(type), flag('g'), ...does('inc', { n: plus('n', by), g: FALSE })], off)).toBe('undecided value_out_of_type(inc done n)')
		expect(await ask([typed(type), flag('g'), ...does('inc', { n: plus('n', by), g: FALSE })], off, 'recoverability')).toBe('undecided value_out_of_type(inc done n)')
	})

	it('record 的欄位也一樣：小的走得到，太大的一開始就知道走不完', async () => {
		const record = (max: number) => [noun('r', { type: 'record', fields: [field('c', between(0, max)), field('d', NUMBER)] }, { initial: { c: '0', d: '0' }, ...SYSTEM }), flag('g'), ...does('inc', { r: { record: { c: plus({ noun: 'r', follow: ['c'] }, 1), d: int(0) } }, g: FALSE })]
		expect(await ask(record(9), off)).toBe('undecided value_out_of_type(inc done r)')
		const space = await at(record(1_000_000_000), off)
		expect(space.ask('c')).toMatch(/^undecided threshold_not_reached\(r\S*\)$/u)
		expect(space.answer('c').states).toBeLessThan(100)
	})

	it('有條件擋住的，走完就是證明；走不到的也確定', async () => {
		const spec = [typed(between(0, 40)), ...does('inc', { n: plus('n', 1) }, { when: cmp('lt', n('n'), int(40)) }), ...does('dec', { n: plus('n', -1) }, { when: cmp('gt', n('n'), int(0)) })]
		const space = await at(spec, cmp('lte', n('n'), int(40)))
		expect([space.ask('c'), space.limits('c')]).toEqual(['holds', []])
		// 上限寫在另一個數裡，不是和 `n` 直接比的常數。
		const capped = [typed(between(0, 40)), number('m', 0), ...does('inc', { n: plus('n', 1), m: plus('m', 1) }, { when: cmp('lt', cmp('add', n('n'), n('m')), int(20)) }), ...does('dec', { n: plus('n', -1), m: plus('m', -1) }, { when: cmp('gt', n('n'), int(0)) })]
		expect(await ask(capped, cmp('eq', n('n'), int(35)), 'reachability')).toBe('fails')
	})

	it('沒有上限的照舊封頂，寫成限定；只有下限的往上也是', async () => {
		for (const type of [NUMBER, between(0, undefined)]) {
			const space = await at([typed(type), flag('g'), ...does('inc', { n: plus('n', 1) }), ...does('look', { g: FALSE }, { when: cmp('gt', n('n'), int(1)) })], off)
			expect([space.ask('c'), space.limits('c')]).toEqual(['holds', ['n capped']])
		}
	})

	it('只有另一邊有寫、而且沒有被擋的，不影響', async () => {
		const space = await at([typed(between(-1_000_000_000, undefined)), flag('g'), ...does('inc', { n: plus('n', 1) }), ...does('look', { g: FALSE }, { when: cmp('gt', n('n'), int(1)) })], off)
		expect([space.ask('c'), space.limits('c')]).toEqual(['holds', ['n capped']])
	})

	it('太大走不完：不說成立，指到那個名詞；找得到的反例照樣算', async () => {
		const wide = [typed(between(0, 1_000_000_000)), flag('g'), ...does('inc', { n: plus('n', 1), g: FALSE })]
		expect(await ask(wide, off)).toBe('undecided threshold_not_reached(n)')
		expect(await ask([typed(between(0, 5_000)), flag('g'), ...does('inc', { n: plus('n', 1), g: FALSE })], off, 'invariant', { maxStates: 100 })).toBe('undecided threshold_not_reached(n)')
		expect(await ask(wide, cmp('lt', n('n'), int(3)))).toBe('fails inc:done inc:done inc:done')
	})
})

describe('要存進去的名詞的上下限也試（D584 (3)）', () => {
	const put = (value: Json, type: Json = NUMBER) => [typed(between(0, 100)), noun('q', type), flag('g'), ...does('put', { n: value, g: FALSE }, { params: ['q'] })]

	it('剛好超出的那一個', async () => {
		expect(await ask(put(n('q')), off)).toBe('undecided value_out_of_type(put done n)')
		expect(await ask(put(n('q'), between(0, undefined)), off)).toBe('undecided value_out_of_type(put done n)')
		expect(await ask(put(plus('q', 5), between(0, undefined)), off)).toBe('undecided value_out_of_type(put done n)')
		// 減五之後才存的要試到 106。
		expect(await ask([typed(between(0, 100)), noun('q', NUMBER), flag('g'), ...does('put', { n: cmp('sub', n('q'), int(5)), g: FALSE }, { params: ['q'], when: cmp('gte', n('q'), int(5)) })], off)).toBe('undecided value_out_of_type(put done n)')
		// 95 以內加五不會超出。
		expect(await ask(put(plus('q', 5), between(0, 95)), off)).toBe('holds')
		expect(await ask(put(plus('q', 5), between(0, 96)), off)).toBe('undecided value_out_of_type(put done n)')
	})

	it('先存在別的名詞，再抄過去', async () => {
		expect(await ask([typed(between(0, 100)), noun('m', between(0, undefined), { initial: '0', ...SYSTEM }), noun('q', between(0, undefined)), flag('g'), ...does('put', { m: n('q') }, { params: ['q'] }), ...does('copy', { n: n('m'), g: FALSE })], off)).toBe('undecided value_out_of_type(copy done n)')
	})

	describe('沿著「存進去」的關係往回傳（D587 (11)）', () => {
		const top = typed(between(undefined, 100))
		/** 對每一個放得下的 `n` 都成立，只有超出型別時才不知道。 */
		const always = any(cmp('lte', n('n'), int(3)), cmp('gt', n('n'), int(3)))
		const m = (extra: Json) => noun('m', NUMBER, { ...SYSTEM, ...extra })
		const k = number('k', 0)
		const starts = { free: { outside: 'free', initial: '0' }, fixed: { outside: 'fixed' }, 沒寫起始值: {} } as const

		it.each(Object.entries(starts))('%s 的名詞：直接存、加一再存、隔一個名詞', async (_, extra) => {
			for (const value of [n('m'), plus('m', 1)]) expect(await ask([m(extra), top, ...does('b', { n: value })], always)).toMatch(/^undecided .*value_out_of_type\(b done n\)/u)
			expect(await ask([m(extra), k, top, ...does('a', { k: n('m') }), ...does('b', { n: n('k') })], always)).toMatch(/^undecided .*value_out_of_type\(b done n\)/u)
		})

		it('參數隔著別的名詞或清單的欄位', async () => {
			const given = (value: Json) => [noun('q', NUMBER), m({ initial: '0' }), top, ...does('a', { m: n('q') }, { params: ['q'] }), ...does('b', { n: value })]
			for (const value of [n('m'), plus('m', 1), cmp('sub', int(7), n('m'))]) expect(await ask(given(value), always)).toMatch(/^undecided .*value_out_of_type\(b done n\)/u)
			const list = [noun('q', NUMBER), noun('ls', { type: 'list', fields: [field('x', NUMBER)] }, { initial: [], ...SYSTEM }), top, ...does('a', { ls: { edit: { add: [{ record: { x: n('q') } }] } } }, { params: ['q'] }), ...does('b', { n: { op: 'sum', list: 'ls', as: 'r', of: { field: 'x', of: 'r' } } })]
			expect(await ask(list, always)).toMatch(/^undecided .*value_out_of_type\(b done n\)/u)
		})
	})
})

const ROWS = (extra: Json = {}) => noun('rows', { type: 'list', fields: [field('id', TEXT)], identity: 'id', ...extra }, { initial: [], ...SYSTEM })
const own = (id: string): Json => lit('text', id)
const has = (id: string): Json => ({ op: 'exists', list: 'rows', as: 'r', holds: cmp('eq', { field: 'id', of: 'r' }, own(id)) })
const adding = (...ids: readonly unknown[]): Json => ({ edit: { add: ids.map(id => ({ record: { id } })) } })

describe('型別自己的 `maxItems`（D584 (4)）', () => {
	const fill = (maxItems: number) => [noun('rid', TEXT), ROWS({ maxItems }), flag('g'), ...does('add', { rows: adding(n('rid')), g: FALSE }, { extra: { choices: [{ noun: 'rid', fresh: true }] } })]

	it('再做一次就到得了的，看得到超出的那一步', async () => {
		for (const most of [1, 2, 3]) expect(await ask(fill(most), off)).toBe('undecided value_out_of_type(add done rows)')
	})

	it('更大的只列限定（strictness 第 68 列）', async () => {
		const space = await at(fill(9), off)
		expect([space.ask('c'), space.limits('c')]).toEqual(['holds', ['rows<=2']])
	})
})

describe('被擋的一步會翻面，但是同一個方向看過了（D584 (1)）', () => {
	const steady = any(yes(n('safe')), cmp('lte', n('a'), int(5)))
	const one = (id: string) => does(`add${id}`, { rows: adding(own(id)) }, { when: not(has(id)) })
	const full = all(has('1'), has('2'), not(has('3')))
	const enter = does('enter', { safe: TRUE })
	const incSafe = does('incSafe', { a: plus('a', 1) }, { when: all(yes(n('safe')), cmp('lte', n('a'), int(5))) })
	/** `inc` 要兩筆都在才做得到，順便放第三筆：只放 2 筆時被擋下來。 */
	const inc = (when: Json) => does('inc', { a: plus('a', 1), rows: adding(own('3')) }, { when: all(full, when) })
	const base = (safe = false) => [ROWS(), number('a', 5), flag('safe', safe), ...one('1'), ...one('2')]

	it('清單：在別的地方看過不算，放大一次會找到反例', async () => {
		expect(await ask([...base(), ...inc(not(yes(n('safe')))), ...enter, ...incSafe], steady)).toMatch(/^fails (add1:done add2|add2:done add1):done inc:done$/u)
		// 做完翻面，整個主張仍然成立；再走一步才錯。
		const later = [...base(true), flag('stuck'), ...inc(all(yes(n('safe')), cmp('lte', n('a'), int(5)))), ...does('incStuck', { a: plus('a', 1), stuck: TRUE }, { when: all(yes(n('safe')), cmp('lte', n('a'), int(5))) }), ...does('leave', { safe: FALSE }, { when: not(yes(n('stuck'))) })]
		expect(await ask(later, steady)).toMatch(/^fails (add1:done add2|add2:done add1):done inc:done leave:done$/u)
	})

	it('清單：放大一次仍然沒有反例，說成立；沒看過同一個方向的照舊加筆數', async () => {
		const space = await at([...base(), ...inc(all(yes(n('safe')), cmp('lte', n('a'), int(5)))), ...enter, ...incSafe], steady)
		expect(space.ask('c')).toBe('holds')
		expect(space.answer('c').states).toBeGreaterThan(space.answer('c', { rows: 3 }).states)
		expect(await ask([...base(), ...inc(yes(n('safe'))), ...enter], steady)).toMatch(/^holds|^undecided/u)
	})

	it('同一個方向沒有看過的，照舊加筆數，加到的那一次再看一遍門檻', async () => {
		// `inc` 要第三筆、`leave` 要第四筆；`leave` 在只放 2 筆時還看不到。
		const spec = [...base(), number('b', 0), ...inc(cmp('lte', n('a'), int(5))), ...does('leave', { b: plus('b', 1), rows: adding(own('4')) }, { when: all(has('3'), not(has('4'))) })]
		expect(await ask(spec, any(cmp('lte', n('a'), int(5)), cmp('lte', n('b'), int(0))))).toMatch(/^fails (add1:done add2|add2:done add1):done inc:done leave:done$/u)
	})

	it('同一步被兩個限定擋住時要一起放大：只放大其中一個還是被擋', async () => {
		// 第三筆和 `m` 的 -3 同時超出範圍。
		const both = (when: Json) => [
			...base(), number('m', 0), ...does('down', { m: plus('m', -1) }), ...enter, ...incSafe,
			number('z', 0), ...does('zed', { z: plus('z', 1) }, { when: cmp('lt', n('z'), int(1)) }),
			...does('inc', { a: plus('a', 1), m: plus('m', -1), rows: adding(own('3')) }, { when: all(full, cmp('eq', n('z'), int(1)), cmp('eq', cmp('add', n('m'), cmp('add', n('z'), n('z'))), int(0)), when) }),
		]
		expect((await ask(both(not(yes(n('safe')))), steady)).split(' ').sort()).toEqual(['fails', 'add1:done', 'add2:done', 'down:done', 'down:done', 'inc:done', 'zed:done'].sort())
	})

	/** `m` 只看得到 -2：`inc` 在 `m` 是 -2 時才做得到，做完 -3 就被擋。 */
	const counted = (when: Json) => [
		number('a', 5), number('m', 0), number('z', 0), flag('safe'), ...enter, ...incSafe,
		...does('zed', { z: plus('z', 1) }, { when: cmp('lt', n('z'), int(1)) }), ...does('down', { m: plus('m', -1) }),
		...does('inc', { a: plus('a', 1), m: plus('m', -1) }, { when: all(cmp('eq', n('z'), int(1)), cmp('eq', cmp('add', n('m'), cmp('add', n('z'), n('z'))), int(0)), when) }),
	]

	it('被擋的一步直接設成別的值：放大到放得下做完的樣子', async () => {
		const [zero, unsafe] = [cmp('lte', n('a'), int(0)), not(yes(n('safe')))]
		const low = any(yes(n('safe')), zero)
		const three = (value: Json): Json => plus(plus(value, value), value)
		const flipping = [number('a', 0), number('m', 0), flag('safe'), ...enter, ...does('incSafe', { a: plus('a', 1) }, { when: all(yes(n('safe')), zero) }), ...does('minc', { m: plus('m', 1) })]
		// `k` 一次加五，`m` 一次只加一；`inc` 把 `m` 直接設成 `k` 的三倍。
		const direct = [...flipping, number('k', 0), number('w', 0), ...does('kinc', { k: plus('k', 5) }), ...does('winc', { w: plus('w', 5) }), ...does('inc', { a: plus('a', 1), m: three(n('k')) }, { when: all(cmp('gt', n('w'), int(0)), cmp('gte', n('m'), int(0)), cmp('eq', n('k'), plus('w', n('w'))), unsafe) })]
		expect((await ask(direct, low)).split(' ').sort()).toEqual(['fails', 'inc:done', 'kinc:done', 'kinc:done', 'winc:done'])
		// 設成的值存在另一個名詞裡，由參數乘三存進去。
		const stored = [...flipping, noun('q', NUMBER), number('s', 0), ...does('put', { s: three(n('q')) }, { params: ['q'] }), ...does('inc', { a: plus('a', 1), m: three(n('s')) }, { when: all(cmp('gt', n('s'), int(3)), cmp('gte', n('m'), int(0)), unsafe) })]
		expect(await ask(stored, low)).toMatch(/^fails put\(q=\d+\):done inc:done$/u)
		// 設成清單的加總。
		const sum: Json = { op: 'sum', list: 'rows', as: 'r', of: { field: 'v', of: 'r' } }
		const summed = [...flipping, noun('q', between(0, 3)), noun('rid', TEXT), noun('rows', { type: 'list', fields: [field('id', TEXT), field('v', NUMBER)], identity: 'id' }, { initial: [], ...SYSTEM }), ...does('add', { rows: { edit: { add: [{ record: { id: n('rid'), v: n('q') } }] } } }, { params: ['q'], extra: { choices: [{ noun: 'rid', fresh: true }] } }), ...does('inc', { a: plus('a', 1), m: three(sum) }, { when: all(cmp('gte', n('m'), int(0)), cmp('gte', sum, int(3)), unsafe) })]
		expect(await ask(summed, low)).toMatch(/^fails add\(q=3 rid=\S+\):done inc:done$/u)
	})

	it('放大之後才做得到的操作，翻面還是被同一個限定擋住：不說成立', async () => {
		// `m` 先看到 2，放大看到 3。`bad` 要 `m` 是 `w` 的三倍（1 和 3）才做得到，做完 `m` 是 4，又放不下。真的會錯。
		const zero = cmp('lte', n('a'), int(0))
		const moving = [number('a', 0), number('m', 0), number('w', 0), flag('safe'), ...enter, ...does('minc', { m: plus('m', 1) }), ...does('winc', { w: plus('w', 1) }, { when: cmp('lt', n('w'), int(1)) }),
			...does('incSafe', { a: plus('a', 1), m: plus('m', 1) }, { when: all(yes(n('safe')), zero) }),
			...does('bad', { a: plus('a', 1), m: plus('m', 1) }, { when: all(cmp('eq', n('w'), int(1)), cmp('eq', n('m'), plus('w', plus('w', n('w')))), not(yes(n('safe')))) })]
		expect(await ask(moving, any(yes(n('safe')), zero))).toBe('undecided threshold_not_reached(m assert#1)')
		// 清單：加到放得下第四筆就看得到。
		const listed = [...base(), ...one('3'), ...enter, ...does('incSafe', { a: plus('a', 1), rows: adding(own('9')) }, { when: all(yes(n('safe')), cmp('lte', n('a'), int(5)), not(has('9'))) }), ...does('bad', { a: plus('a', 1), rows: adding(own('4')) }, { when: all(has('1'), has('2'), has('3'), not(has('4')), not(yes(n('safe')))) })]
		expect(await ask(listed, steady)).toMatch(/^fails (add[123]:done ){3}bad:done$/u)
	})

	it('這個方向的翻面沒有在別處看過的，不放大：做完主張還成立也一樣', async () => {
		// `a` 變成 1 的只有 `up`，要 `m` 是 2 才做得到，做完 `m` 超出檢查的範圍；那時 `safe` 是 true，主張沒有錯。
		const spec = [number('a', 0), number('m', 0), number('w', 0), flag('safe'), ...enter, ...does('minc', { m: plus('m', 1) }), ...does('winc', { w: plus('w', 1) }, { when: cmp('lt', n('w'), int(1)) }),
			...does('up', { a: plus('a', 1), m: plus('m', 1) }, { when: all(yes(n('safe')), cmp('eq', n('w'), int(1)), cmp('eq', n('m'), plus('w', n('w')))) })]
		expect(await ask(spec, any(yes(n('safe')), cmp('lte', n('a'), int(0))))).toBe('undecided threshold_not_reached(m assert#1)')
	})

	/** 安全和不安全的兩支寫在同一個操作裡：照操作和結果看，分不出放大之後看到的是哪一支。反例是 `winc`、三次 `minc`、`inc`。 */
	const merged = () => {
		const zero = cmp('lte', n('a'), int(0))
		const [once, thrice] = [cmp('eq', n('w'), int(1)), cmp('eq', n('m'), int(3))]
		const spec = [number('a', 0), number('m', 0), number('w', 0), flag('safe'), ...enter, ...does('minc', { m: plus('m', 1) }), ...does('winc', { w: plus('w', 1) }, { when: cmp('lt', n('w'), int(1)) }),
			...does('inc', { a: plus('a', 1), m: plus('m', 1) }, { when: any(all(yes(n('safe')), zero), all(once, cmp('eq', n('m'), plus('w', plus('w', n('w')))), not(yes(n('safe'))))) })]
		return { spec, right: any(yes(n('safe')), zero), once, thrice }
	}
	const claimed = async (spec: readonly SemanticOperation[], claim: Json) => {
		const space = await claimSpace(cleanup, spec, { c: claim })
		return space.ask('c')
	}

	it('被限定擋住的一步，做完主張就不成立：不說成立', async () => {
		const { spec, right } = merged()
		expect(await ask(spec, right)).toBe('undecided threshold_not_reached(m)')
		// 主張沒有拿數字比較，沒有門檻可看；放大一次就找得到反例。
		const plain = [number('m', 0), number('w', 0), flag('g'), ...does('minc', { m: plus('m', 1) }), ...does('winc', { w: plus('w', 1) }, { when: cmp('lt', n('w'), int(1)) }), ...does('bad', { g: TRUE, m: plus('m', 1) }, { when: all(cmp('eq', n('w'), int(1)), cmp('eq', n('m'), plus('w', n('w')))) })]
		expect((await ask(plain, off)).split(' ').sort()).toEqual(['fails', 'bad:done', 'minc:done', 'minc:done', 'winc:done'].sort())
	})

	it('被擋的一步只是可能做得到：也不說成立，原因列出那條文字條件', async () => {
		const { spec, right } = merged()
		const words = rule('tmp:incWords', { anchors: [{ operationId: 'inc', kind: 'condition', outcome: 'refused' }] })
		const answer = await ask([...spec, words], right)
		expect(answer).toMatch(/^undecided /u)
		expect(answer).toContain('threshold_not_reached(m')
		expect(answer).toContain('outcome_undecided(inc)')
	})

	describe('`recoverability`：做完就永遠回不去的那一步被擋住時，放大一次找反例（D585 (3)）', () => {
		const BACK = not(yes(n('lost')))
		const rows = (key: string) => noun(key, { type: 'list', fields: [field('x', NUMBER)] }, { initial: [], ...SYSTEM })
		const size = (key: string): Json => ({ op: 'count', list: key, as: 'r' })
		const put = (key: string): Json => ({ [key]: { edit: { add: [{ record: { x: int(1) } }] } } })
		/** 滿 2 筆時 `bad` 加第 3 筆，之後什麼都做不到。 */
		const fill = (key: string) => does(`fill${key}`, put(key), { when: cmp('lt', size(key), int(2)) })
		const trap = (key: string, change: Json = {}, when: readonly Json[] = []) => does('bad', { lost: TRUE, ...put(key), ...change }, { when: all(cmp('eq', size(key), int(2)), ...when) })

		it('擋住的是清單', async () => {
			expect(await ask([rows('ls'), flag('lost'), ...fill('ls'), ...trap('ls')], BACK, 'recoverability')).toBe('fails fillls:done fillls:done bad:done')
		})

		it('擋住的是數字', async () => {
			const spec = [number('m', 0), number('w', 0), flag('lost'), ...does('minc', { m: plus('m', 1) }, { when: cmp('lt', n('m'), plus('w', n('w'))) }), ...does('winc', { w: plus('w', 1) }, { when: cmp('lt', n('w'), int(1)) }), ...does('bad', { lost: TRUE, m: plus('m', 1) }, { when: all(cmp('eq', n('w'), int(1)), cmp('eq', n('m'), plus('w', n('w')))) })]
			expect(await ask(spec, BACK, 'recoverability')).toBe('fails winc:done minc:done minc:done bad:done')
		})

		it('同一步被兩份清單擋住時一起放大；不同步的還是有限定，照原本的答案', async () => {
			const both = [rows('ls'), rows('other'), flag('lost'), ...fill('ls'), ...fill('other'), ...trap('ls', put('other'), [cmp('eq', size('other'), int(2))])]
			expect(await ask(both, BACK, 'recoverability')).toMatch(/^fails (fill\w+:done ){4}bad:done$/u)
			// `ls` 放大之後 `more` 照樣被 `other` 擋住，沒有確定的反例（strictness 第 55 列）。
			const more = does('more', put('other'), { when: cmp('lt', size('other'), int(3)) })
			const bad = trap('ls', {}, [cmp('gte', size('other'), int(0))])
			const space = await claimSpace(cleanup, [rows('other'), rows('ls'), flag('lost'), ...more, ...fill('ls'), ...bad], { c: { kind: 'recoverability', assert: BACK } })
			expect(space.ask()).toBe('holds')
			expect([...space.limits()].sort()).toEqual(['ls<=2', 'other<=2'])
		})

		it('一步的限定完全包含在另一步的裡面，併成大的那一組（D587 (4)）', async () => {
			// `more` 只被 `other` 擋，`bad` 被兩份一起擋：一起放大，兩步都走得過去。
			const more = does('more', put('other'), { when: all(cmp('eq', size('other'), int(2)), not(BACK)) })
			const alone = does('again', put('other'), { when: all(cmp('eq', size('other'), int(2)), cmp('eq', size('ls'), int(0))) })
			const spec = [rows('ls'), rows('other'), flag('lost'), ...fill('ls'), ...fill('other'), ...trap('ls', put('other'), [cmp('eq', size('other'), int(2))]), ...alone, ...more]
			expect(await ask(spec, BACK, 'recoverability')).toMatch(/^fails (fill\w+:done ){4}bad:done$/u)
		})

		it('做完回得去的，照原本的答案和限定', async () => {
			const space = await claimSpace(cleanup, [rows('ls'), flag('lost'), ...fill('ls'), ...trap('ls'), ...does('fix', { lost: FALSE }, { when: yes(n('lost')) })], { c: { kind: 'recoverability', assert: BACK } })
			expect(space.ask()).toBe('holds')
			expect(space.limits()).toEqual(['ls<=2'])
		})

		it('用完上限：照原本的答案', async () => {
			// 每多一個旗標，狀態多一倍：第一次走得完，放大之後超過 5,000 個。
			const flags = Array.from({ length: 11 }, (_, index) => `f${index}`)
			const spec = [rows('ls'), flag('lost'), ...fill('ls'), ...trap('ls'), ...flags.flatMap(key => [flag(key), ...does(`do${key}`, { [key]: TRUE })])]
			const space = await claimSpace(cleanup, spec, { c: { kind: 'recoverability', assert: any(BACK, not(all(...flags.map(key => yes(n(key)))))) } })
			expect(space.ask()).toBe('holds')
			expect(space.limits()).toEqual(['ls<=2'])
			expect(space.answer('c').states).toBeGreaterThan(3 * 2 ** 11)
		})
	})

	it('`recoverability`：放大之後還是有限定的，不是確定的反例，照原本的答案（strictness 第 55 列）', async () => {
		// `minc` 沒有上限，放大幾次都會被擋。`bad` 要 `m` 是 `w` 的兩倍才做得到，做完 `m` 超出檢查的範圍，`lost` 再也不會變回來。
		const stuck = [number('m', 0), number('w', 0), flag('lost'), ...does('minc', { m: plus('m', 1) }), ...does('winc', { w: plus('w', 1) }, { when: cmp('lt', n('w'), int(1)) }), ...does('bad', { lost: TRUE, m: plus('m', 1) }, { when: all(cmp('eq', n('w'), int(1)), cmp('eq', n('m'), plus('w', n('w')))) })]
		expect(await ask(stuck, not(yes(n('lost'))), 'recoverability')).toBe('holds')
		expect(await ask(stuck, not(yes(n('lost'))))).toMatch(/^fails /u)
	})

	it('`absence`：在看的時候，被擋的一步做完 `never` 就成立，也不說成立；沒有在看的不算', async () => {
		const { spec, right, once, thrice } = merged()
		const start = all(once, cmp('eq', n('m'), int(0)))
		expect(await claimed(spec, { kind: 'absence', after: start, never: not(right) })).toBe('undecided threshold_not_reached(m)')
		// 做完那一刻才開始看，`never` 當下就成立。
		expect(await claimed(spec, { kind: 'absence', after: all(once, cmp('gte', n('a'), int(1))), never: not(right) })).toBe('undecided threshold_not_reached(m)')
		expect(await claimed(spec, { kind: 'absence', after: start, until: thrice, never: not(right) })).toBe('holds')
	})

	it('`reachability`：被擋的一步做完就到得了目標，不說走不到', async () => {
		const { spec, right } = merged()
		expect(await ask(spec, not(right), 'reachability')).toBe('undecided not_found_in_range(inc done m), not_found_in_range(minc done m)')
	})

	it('數字的上下限：一樣放大一次', async () => {
		expect((await ask(counted(not(yes(n('safe')))), steady)).split(' ').sort()).toEqual(['fails', 'down:done', 'down:done', 'inc:done', 'zed:done'].sort())
		expect(await ask(counted(all(yes(n('safe')), cmp('lte', n('a'), int(5)))), steady)).toBe('holds')
	})
})
