import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { all, any, claimSpace, does, FALSE, flag, happens, n, NATURAL, not, NUMBER, number, plus, SYSTEM, TRUE } from './support/state-claim'
import { cmp, effect, failure, field, int, type Json, lit, noun, operation, outcome, predicated, rule, yes } from './support/state-model'

// 碰得到門檻才算數（17 §5.1〔共識：D555 (10)、D564 (1)、D570 (7)、D571〕）。計畫 §3.3 列的每一題；答案照 17 章手推。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const ask = async (operations: readonly SemanticOperation[], assert: Json, extra: Json = {}) => (await claimSpace(cleanup, operations, { c: { kind: 'invariant', assert, ...extra } })).ask()

const LOG = noun('log', { type: 'list', fields: [field('x', NUMBER)] }, { initial: [], ...SYSTEM })
const count = (list: string, where?: unknown): Json => ({ op: 'count', list, as: 'r', ...(where === undefined ? {} : { where }) })
const add = (...values: readonly number[]): Json => ({ edit: { add: values.map(value => ({ record: { x: int(value) } })) } })
const fixed = (key: string, type: unknown = NATURAL, extra: Json = {}) => noun(key, type, { outside: 'fixed', ...SYSTEM, ...extra })
const param = (key: string, type: unknown = NATURAL) => noun(key, type)
const has = (value: number): Json => ({ op: 'exists', list: 'log', as: 'r', holds: cmp('eq', { field: 'x', of: 'r' }, int(value)) })
const repeat = (step: string, times: number) => Array.from({ length: times }, () => step).join(' ')

describe('清單的筆數', () => {
	it('碰不到的不說成立，加幾筆就碰得到的會加', async () => {
		expect(await ask([LOG, ...does('add', { log: add(1) })], cmp('lte', count('log'), int(500)))).toMatch(/^undecided (budget\(states\), )?threshold_not_reached\(log assert#0\)$/u)
		expect(await ask([LOG, ...does('add', { log: add(1) })], cmp('lte', count('log'), int(3)))).toBe(`fails ${repeat('add:done', 4)}`)
		expect(await ask([LOG, ...does('add', { log: add(1) }, { when: cmp('lt', count('log'), int(3)) })], cmp('lte', count('log'), int(3)))).toBe('holds')
	})

	it('一次加好幾筆：至少放得下一次', async () => {
		expect(await ask([LOG, flag('done'), ...does('import', { log: add(1, 2, 3), done: TRUE })], not(yes(n('done'))))).toBe('fails import:done')
		// 別的操作讀得到清單時，清單才放進來。
		expect(await ask([LOG, flag('done'), ...does('import', { log: add(1, 2, 3), done: TRUE }), ...does('reset', { done: FALSE }, { when: cmp('gt', count('log'), int(0)) })], not(yes(n('done'))))).toBe('fails import:done')
	})

	it('recoverability 的 assert 和 when 也看', async () => {
		const space = await claimSpace(cleanup, [LOG, ...does('add', { log: add(1) })], {
			low: { kind: 'recoverability', assert: cmp('lte', count('log'), int(100)) },
			// D586 (2)：前提要 100 筆才成立，看不到，不能說成立。
			when: { kind: 'recoverability', when: cmp('gte', count('log'), int(100)), assert: cmp('eq', count('log'), int(0)) },
			after: { kind: 'absence', after: cmp('gte', count('log'), int(100)), never: happens('add') },
		})
		expect(space.ask('low')).toMatch(/^undecided .*threshold_not_reached\(log assert#0\)/u)
		expect(space.ask('when')).toMatch(/^undecided .*threshold_not_reached\(log when#0\)/u)
		expect(space.ask('after')).toMatch(/^undecided .*threshold_not_reached\(log after#0\)/u)
	})
})

describe('會加減的整數', () => {
	it('兩邊要相等而且放得下，或成立和不成立都看過', async () => {
		expect(await ask([number('a', 0), number('b', 0), ...does('go', { a: plus('a', 2), b: plus('b', 1) })], cmp('lte', n('a'), plus('b', 5)))).toBe('undecided threshold_not_reached(a assert#0)')
		expect(await ask([number('a', 0), number('b', 1), ...does('go', { a: plus('a', 1), b: plus('b', 1) })], cmp('lt', n('a'), n('b')))).toBe('undecided threshold_not_reached(a b assert#0)')
		expect(await ask([number('a', 0), ...does('up', { a: plus('a', 1) }, { when: cmp('lt', n('a'), int(3)) }), ...does('down', { a: plus('a', -1) }, { when: cmp('gt', n('a'), int(0)) })], all(cmp('lte', n('a'), int(3)), cmp('gte', n('a'), int(0))))).toBe('holds')
	})

	it('直接設成的數也放得下，再加一次也是', async () => {
		expect(await ask([number('n', 0), flag('g'), ...does('refill', { n: int(10), g: TRUE }), ...does('use', { n: plus('n', -1) }, { when: cmp('gt', n('n'), int(0)) })], not(yes(n('g'))))).toBe('fails refill:done')
		expect(await ask([number('n', 0), flag('bad'), ...does('refill', { n: int(10) }), ...does('inc', { n: plus('n', 1), bad: TRUE }, { when: cmp('gt', n('n'), int(5)) })], not(yes(n('bad'))))).toBe('fails refill:done inc:done')
	})
})

describe('被別的限定擋下來（D571）', () => {
	it('擋的是另一份清單、另一個數', async () => {
		expect(await ask([number('n', 0), LOG, ...does('put', { n: plus('n', 1), log: add(1) }, { when: cmp('neq', count('log'), int(1000)) })], cmp('lte', n('n'), int(5)))).toMatch(/^fails (put:done ?){6}$|^undecided .*threshold_not_reached\(log assert#0\)$/u)
		expect(await ask([number('n', 0), number('m', 0), ...does('put', { n: plus('n', 1), m: plus('m', -1) }, { when: cmp('neq', n('m'), int(-100)) })], cmp('lte', n('n'), int(5)))).toMatch(/^fails (put:done ?){6}$|^undecided threshold_not_reached/u)
		expect(await ask([number('n', 0), LOG, ...does('put', { n: plus('n', 1), log: add(1) }, { when: cmp('lt', n('n'), int(3)) })], cmp('lte', n('n'), int(3)))).toBe('holds')
	})

	it('先存到別的名詞再比：一路往上算', async () => {
		expect(await ask([number('n', 0), number('a', 0), LOG, ...does('inc', { a: plus('a', 1), log: add(1) }), ...does('copy', { n: n('a') })], cmp('lte', n('n'), int(4)))).toMatch(/^fails (inc:done ?){5}copy:done$|^undecided .*threshold_not_reached/u)
	})

	/** `go` 每次讓 `m` 少一，`m` 和另一個會變的數比，所以只看得到 -2：第三次就被擋。真的做得到，所以都不能說成立。 */
	const short = (set: Json) => [number('m', 0), number('z', 0), ...does('zed', { z: plus('z', 1) }), ...does('go', { ...set, m: plus('m', -1) }, { when: cmp('neq', n('m'), plus('z', 1)) })]

	it('擋的是一路往上的操作：從來沒有碰到，和碰到的那一刻被擋', async () => {
		const copied = (most: number) => ask([number('n', 0), number('a', 0), ...short({ a: plus('a', 1) }), ...does('copy', { n: n('a') })], cmp('lte', n('n'), int(most)))
		expect(await copied(4)).toBe('undecided threshold_not_reached(m z assert#0)')
		expect(await copied(3)).toBe('undecided threshold_not_reached(m z assert#0)')
	})

	it('`fixed` 的每一個值各自要碰到', async () => {
		// `k` 是 0 時一開始就相等，`k` 是 2 時要第 7 次才超過。
		const spec = [number('a', 0), number('b', 0), fixed('k', { type: 'integer', min: '0', max: '2' }), ...short({ a: plus('a', n('k')), b: plus('b', 1) })]
		expect(await ask(spec, cmp('lte', n('a'), plus(plus('b', n('k')), plus('k', n('k')))))).toMatch(/^undecided .*threshold_not_reached\(a m z assert#0\)$/u)
	})

	it('差一步就翻面的當成沒有碰到', async () => {
		const spec = [number('a', 5), LOG, ...does('one', { log: add(1) }, { when: not(has(1)) }), ...does('two', { log: add(2) }, { when: not(has(2)) }), ...does('inc', { a: plus('a', 1), log: add(3) }, { when: all(has(1), has(2), not(has(3))) })]
		expect(await ask(spec, cmp('lte', n('a'), int(5)))).toMatch(/^fails (one:done two|two:done one):done inc:done$/u)
	})
})

describe('每一組值各自要碰到（D570 (7)）', () => {
	const RATIO = cmp('lte', n('a'), plus(plus('b', n('k')), plus('k', n('k'))))
	const inc = does('inc', { a: plus('a', n('k')), b: plus('b', 1) })
	const both = [number('a', 0), number('b', 0)]
	// 計畫：這幾題是沒有查完，看到第 7 步的是不成立；都不能說成立。
	const open = /^fails|^undecided .*threshold_not_reached/u

	it('fixed、沒寫起始值、存進去的', async () => {
		expect(await ask([...both, fixed('k'), ...inc], RATIO)).toMatch(open)
		expect(await ask([...both, noun('k', NATURAL, SYSTEM), flag('never'), ...does('set', { k: int(0) }, { when: yes(n('never')) }), ...inc], RATIO)).toBe('undecided start_guessed(k)')
		expect(await ask([...both, noun('k', NATURAL, { initial: '0', ...SYSTEM }), flag('set'), param('q'), ...does('setup', { k: n('q'), set: TRUE }, { params: ['q'], when: not(yes(n('set'))) }), ...inc], RATIO)).toMatch(open)
		expect(await ask([...both, noun('k', NATURAL, { initial: '0', ...SYSTEM }), flag('set'), ...does('fast', { k: int(2), set: TRUE }, { when: not(yes(n('set'))) }), ...inc], RATIO)).toMatch(open)
	})

	it('free 會變：不成立', async () => {
		expect(await ask([...both, noun('k', NATURAL, { outside: 'free', initial: '0', ...SYSTEM }), ...inc], RATIO)).toMatch(/^fails/u)
	})

	it('for', async () => {
		expect(await ask([...both, param('k'), ...does('go', { a: plus('a', 1), b: plus('b', 1) })], cmp('lte', n('a'), plus('b', n('k'))), { for: ['k'] })).toMatch(/^undecided threshold_not_reached\(a b assert#0\)$/u)
	})

	it('自己會加減的不分組，直接存的和直接存的比也不受影響', async () => {
		expect(await ask([...both, param('q'), ...does('set', { a: n('q') }, { params: ['q'], when: cmp('lte', n('q'), n('b')) }), ...does('inc', { a: plus('a', 1), b: plus('b', 1) })], cmp('lte', n('a'), n('b')))).toBe('holds')
		expect(await ask([number('x', 0), number('y', 0), param('q'), ...does('put', { x: n('q'), y: n('q') }, { params: ['q'] })], any(cmp('lte', n('x'), n('y')), yes(FALSE)))).toMatch(/^holds|^undecided/u)
	})

	it('不符合 assume 的不看', async () => {
		const spec = [number('a', 0), fixed('k'), ...does('inc', { a: plus('a', 1) }, { when: any(cmp('gt', n('k'), int(0)), cmp('lt', n('a'), int(3))) })]
		expect(await ask(spec, cmp('lte', n('a'), int(3)))).toMatch(/^fails/u)
		expect(await ask(spec, cmp('lte', n('a'), int(3)), { assume: cmp('eq', n('k'), int(0)) })).toBe('holds')
	})
})

describe('前提一次都沒有成立（D586 (3)）', () => {
	it('範圍裡從來沒有成立過，而有操作被擋下來', async () => {
		// `op0` 把 `a` 減到比 `b` 小之後改成加 `b`；`b` 超過 3 之後 `op1` 才能加 `a`：要走很久 `b < a` 才成立。
		const spec = [
			number('a', 0), number('b', 0),
			operation('op0', [failure('refused', { changes: ['b'] }), outcome('done', { changes: ['a'] })]), predicated('condition', 'tmp:op0When', 'op0', 'refused', cmp('gte', n('a'), n('b'))),
			effect('tmp:op0Done', 'op0', 'done', { a: plus('a', -1) }), effect('tmp:op0Refused', 'op0', 'refused', { b: plus('b', 1) }),
			...does('op1', { a: plus('a', 1) }, { when: cmp('gt', n('b'), int(3)) }),
		]
		const space = await claimSpace(cleanup, spec, { c: { kind: 'absence', after: cmp('lt', n('b'), n('a')), never: happens('op0', 'done') } })
		expect(space.ask()).toBe('undecided threshold_not_reached(a b after)')
	})

	it('沒有被擋過時照樣是成立', async () => {
		const space = await claimSpace(cleanup, [number('a', 0), ...does('inc', { a: plus('a', 1) }, { when: cmp('lt', n('a'), int(3)) })], { c: { kind: 'absence', after: cmp('gt', n('a'), int(3)), never: happens('inc') } })
		expect(space.ask()).toBe('holds (premise)')
	})

	describe('只有「不知道」、沒有確定成立過', () => {
		// `kd` 存進來的期間當成不知道；`sf` 要 9 筆才做得到，做完就回不去。
		const DURATION = { type: 'duration' }
		const unsure = cmp('gt', n('kd'), lit('duration', 'PT5H'))
		const kept = [noun('kd', DURATION, { ...SYSTEM, initial: 'PT1H' }), noun('pd', DURATION), ...does('sd', { kd: n('pd') }, { params: ['pd'] }), flag('f1'), flag('lost')]
		const late = [LOG, ...does('ad', { log: add(1) }), ...does('sf', { f1: TRUE, lost: TRUE }, { when: cmp('gte', count('log'), int(9)) })]
		const LOST = yes(n('lost'))

		it.each<readonly [string, Json]>([
			['recoverability', { kind: 'recoverability', when: any(unsure, yes(n('f1'))), assert: not(LOST) }],
			['recoverability 的前提整個不知道', { kind: 'recoverability', when: unsure, assert: not(LOST) }],
		])('有操作被擋下來：%s', async (_, claim) => {
			expect((await claimSpace(cleanup, [...kept, ...late], { c: claim })).ask()).toMatch(/^undecided /u)
		})

		it('有操作被擋下來：只確定不了走不走得到，也一樣', async () => {
			// `mark` 有一條文字條件，做不做得到不知道：`x` 只在可能走得到的時刻成立。
			const words = rule('tmp:words', { anchors: [{ operationId: 'mark', kind: 'condition', outcome: 'refused' }] })
			const spec = [LOG, ...does('ad', { log: add(1) }), flag('x'), operation('mark', [failure('refused'), outcome('done', { changes: ['x'] })]), words, effect('tmp:markDone', 'mark', 'done', { x: TRUE })]
			const marked = all(yes(n('x')), cmp('gte', count('log'), int(0)))
			for (const claim of [{ kind: 'recoverability', when: marked, assert: yes(n('x')) }, { kind: 'absence', after: marked, never: yes(FALSE) }]) expect((await claimSpace(cleanup, spec, { c: claim })).ask()).toMatch(/^undecided .*threshold_not_reached\(log (?:when|after)\)/u)
		})

		it('沒有操作被擋下來時照舊', async () => {
			const spec = [...kept, ...does('sf', { f1: TRUE, lost: TRUE }, { when: yes(FALSE) })]
			expect((await claimSpace(cleanup, spec, { c: { kind: 'recoverability', when: any(unsure, yes(n('f1'))), assert: not(LOST) } })).ask()).toBe('holds (unsure)')
		})

		it('每一組 `for` 各自看：別組確定成立過也一樣', async () => {
			// `q` 是 `no` 時，要 9 筆才會成立；`yes` 一開始就成立。
			const Q = { type: 'enum', values: ['yes', 'no'] }
			const claim = (own: Json) => ({ kind: 'recoverability', for: ['q'], when: any(cmp('eq', n('q'), lit('enum', 'yes')), own), assert: not(LOST) })
			const space = await claimSpace(cleanup, [...kept, ...late, noun('q', Q)], { sure: claim(yes(n('f1'))), unsure: claim(any(unsure, yes(n('f1')))) })
			for (const key of ['sure', 'unsure']) expect(space.ask(key)).toMatch(/^undecided /u)
		})
	})
})

describe('`until` 在範圍裡可能成立過，就看門檻（D586 (2)）', () => {
	const A = yes(n('a'))
	const spec = [LOG, flag('a'), ...does('add', { log: add(1) }), ...does('seta', { a: TRUE }), ...does('setb', { a: FALSE }, { when: A })]
	const watched = (until: Json, extra: Json = {}): Json => ({ kind: 'absence', after: happens('seta'), never: happens('setb', 'done'), until, ...extra })
	const most = (value: Json) => cmp('lte', count('log'), value)
	const own = (predicate: Json) => rule('tmp:own', { expression: { predicates: { own: { predicate } } } })
	const wrong = /^fails |^undecided .*threshold_not_reached\(log until#\d\)/u

	it.each<readonly [string, readonly SemanticOperation[], Json]>([
		['直接寫', [], most(int(10))],
		['Predicate', [own(most(int(10)))], { predicate: 'own' }],
		['公式裡的 `count`', [rule('tmp:size', { expression: { formulas: { size: { type: NUMBER, expression: count('log') } } } })], cmp('lte', { formula: 'size' }, int(10))],
		['反過來寫', [], not(cmp('gt', count('log'), int(10)))],
		['`sum`', [], cmp('lte', { op: 'sum', list: 'log', as: 'r', of: { field: 'x', of: 'r' } }, int(10))],
		['和別的條件一起', [], all(most(int(10)), any(A, not(A)))],
		['加幾筆就看得到', [], most(int(2))],
	])('範圍裡一直成立，每次都馬上停止看：%s', async (_, extra, until) => {
		expect((await claimSpace(cleanup, [...spec, ...extra], { c: watched(until) })).ask()).toMatch(wrong)
	})

	it('自己加減的數', async () => {
		const numbers = [number('m', 0), flag('a'), ...does('inc', { m: plus('m', 1) }), ...does('seta', { a: TRUE }), ...does('setb', { a: FALSE }, { when: A })]
		expect((await claimSpace(cleanup, numbers, { c: watched(cmp('lte', n('m'), int(100))) })).ask()).toMatch(/^fails |^undecided .*threshold_not_reached\(m until#0\)/u)
	})

	it('只有「不知道」也算可能成立過', async () => {
		// `never` 一直不成立，所以 `until` 不知道時不會直接變成沒有查完。
		const kept = [noun('kd', { type: 'duration' }, { ...SYSTEM, initial: 'PT1H' }), noun('pd', { type: 'duration' }), ...does('sd', { kd: n('pd') }, { params: ['pd'] })]
		const until = all(cmp('gt', n('kd'), lit('duration', 'PT5H')), most(int(10)))
		expect((await claimSpace(cleanup, [...spec, ...kept], { c: watched(until) })).ask()).toMatch(/^fails |^undecided /u)
	})

	it('範圍裡不可能成立的不看', async () => {
		const never = all(A, not(A))
		for (const until of [cmp('gte', count('log'), int(100)), all(most(int(10)), yes(FALSE))]) {
			const space = await claimSpace(cleanup, spec, { c: watched(until, { never }) })
			expect(space.ask()).toBe('holds')
			expect(space.limits()).toEqual(['log<=2'])
		}
	})

	it('範圍裡不可能成立的：反例照樣找得到；`never` 的操作永遠做不到就是成立', async () => {
		const until = cmp('gte', count('log'), int(100))
		expect((await claimSpace(cleanup, spec, { c: watched(until) })).ask()).toBe('fails seta:done setb:done')
		// 沒有操作把 `a` 設成 true：`setb` 做不到，範圍外面也一樣。
		const closed = await claimSpace(cleanup, [LOG, flag('a'), flag('b'), ...does('add', { log: add(1) }), ...does('seta', { b: TRUE }), ...does('setb', { a: FALSE }, { when: A })], { c: watched(until) })
		expect(closed.ask()).toBe('holds')
		expect(closed.limits()).toEqual(['log<=2'])
	})

	it('被擋的一步做完就會成立的也看：差一步就翻面', async () => {
		// 滿 4 筆才能 `clear`，清空之後 `until` 不成立，`x` 是 true，才做得到 `hit`。
		const steps = [
			LOG, flag('w'), flag('x'), ...does('add', { log: add(1) }, { when: cmp('lt', count('log'), int(4)) }), ...does('watch', { w: TRUE }, { when: cmp('lt', count('log'), int(2)) }),
			...does('clear', { x: TRUE, log: { edit: { remove: { where: cmp('gte', { field: 'x' }, int(0)) } } } }, { when: cmp('gt', count('log'), int(3)) }), ...does('hit', { w: FALSE }, { when: yes(n('x')) }),
		]
		const space = await claimSpace(cleanup, steps, { c: { kind: 'absence', after: happens('watch', 'done'), until: cmp('gte', count('log'), int(3)), never: happens('hit', 'done') } })
		expect(space.ask()).toBe('fails add:done add:done add:done add:done clear:done watch:done hit:done')
	})

	it('讀 `for` 的 Predicate：用在 `until` 和 `never`', async () => {
		const Q = noun('q', { type: 'enum', values: ['yes', 'no'] })
		const asked = cmp('eq', n('q'), lit('enum', 'yes'))
		// 只有 `q` 是 `yes` 的那一組會一直停止看，另一組是 `never` 不成立。
		const held = await claimSpace(cleanup, [...spec, Q, own(all(asked, most(int(10))))], { c: watched({ predicate: 'own' }, { for: ['q'], never: all(asked, happens('setb', 'done')) }) })
		expect(held.ask()).toMatch(wrong)
		const late = await claimSpace(cleanup, [...spec, Q, own(all(asked, cmp('gte', count('log'), int(100))))], { c: watched(cmp('gte', count('log'), int(100)), { for: ['q'], never: { predicate: 'own' } }) })
		expect(late.ask()).toMatch(/^undecided threshold_not_reached\(log never#\d\)$/u)
		// 換成這一組的值：每一組各有自己的門檻。
		const cap = await claimSpace(cleanup, [...spec, param('cap'), own(cmp('gt', count('log'), n('cap')))], { until: watched(not({ predicate: 'own' }), { for: ['cap'] }), never: watched(yes(FALSE), { for: ['cap'], never: { predicate: 'own' } }) })
		for (const key of ['until', 'never']) expect(cap.ask(key)).toMatch(/^fails |^undecided /u)
	})
})

describe('比較寫在 Predicate 裡：照它是哪一個條件讀到的看', () => {
	const many = cmp('gte', count('log'), int(100))
	const few = cmp('lte', count('log'), int(100))
	const spec = [LOG, flag('x'), ...does('add', { log: add(1) }), ...does('mark', { x: TRUE }), ...does('clear', { x: FALSE })]
	const x = yes(n('x'))
	/** 同一個比較的四種寫法。由 Predicate 算出的名詞自己也是一個比較（`isOwn = true`），所以位置的編號不同。 */
	const cases: Readonly<Record<string, readonly [claim: (condition: Json) => Json, condition: Json, answer: RegExp]>> = {
		assert: [assert => ({ kind: 'invariant', assert }), few, /^undecided threshold_not_reached\(log assert#\d\)$/u],
		'recoverability 的 assert': [assert => ({ kind: 'recoverability', assert }), few, /^undecided threshold_not_reached\(log assert#\d\)/u],
		when: [when => ({ kind: 'recoverability', when, assert: cmp('eq', count('log'), int(0)) }), many, /^undecided threshold_not_reached\(log when#\d\), threshold_not_reached\(log when\)$/u],
		after: [after => ({ kind: 'absence', after, never: happens('add') }), many, /^undecided threshold_not_reached\(log after#\d\), threshold_not_reached\(log after\)$/u],
		never: [never => ({ kind: 'absence', after: happens('mark'), never }), many, /^undecided threshold_not_reached\(log never#\d\)$/u],
		// `until` 不看門檻（17 §5.1）：只列限定。
		until: [until => ({ kind: 'absence', after: happens('mark'), until, never: all(x, not(x)) }), many, /^holds$/u],
	}
	const ways: Readonly<Record<string, (condition: Json) => readonly [readonly SemanticOperation[], Json]>> = {
		直接寫: condition => [[], condition],
		Predicate: condition => [[rule('tmp:own', { expression: { predicates: { own: { predicate: condition } } } })], { predicate: 'own' }],
		Predicate再讀Predicate: condition => [[rule('tmp:own', { expression: { predicates: { own: { predicate: { predicate: 'inner' } }, inner: { predicate: condition } } } })], { predicate: 'own' }],
		由Predicate算出的名詞: condition => [[rule('tmp:own', { expression: { predicates: { own: { predicate: condition } } } }), noun('isOwn', { type: 'boolean' }, { definedBy: { predicate: 'own' } })], yes(n('isOwn'))],
	}

	it.each(Object.entries(cases))('%s', async (_, [claim, condition, answer]) => {
		for (const way of Object.values(ways)) {
			const [extra, own] = way(condition)
			const space = await claimSpace(cleanup, [...spec, ...extra], { c: claim(own) })
			expect(space.ask()).toMatch(answer)
			if (space.ask() === 'holds') expect(space.limits()).toEqual(['log<=2'])
		}
	})

	it('同一個 Predicate 兩個條件都讀到時，要看門檻的那一個照樣看', async () => {
		const [extra, own] = ways.Predicate!(many)
		const space = await claimSpace(cleanup, [...spec, ...extra], { c: { kind: 'absence', after: happens('mark'), until: own, never: own }, d: { kind: 'absence', after: happens('mark'), until: all(own, x), never: all(own, not(x)) } })
		for (const key of ['c', 'd']) expect(space.ask(key)).toMatch(/^undecided threshold_not_reached\(log never#\d\)$/u)
	})
})
