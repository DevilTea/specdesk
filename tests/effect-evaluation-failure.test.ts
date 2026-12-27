import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { mayDivideByZero } from '../src/platform/semantic/expression-check'
import type { LegacyLifecycleInput } from '../src/platform/semantic/lifecycle-import'
import { keyViewOf } from './support/lifecycle-elements'
import { expressionWorkspace, validate, write } from './support/expressions'

// 直接寫在 `effect` 和 `assume` 裡的除法求不出值要提醒（D540；比照 `formula.evaluation_failure`，前提是選得到那個結果的輸入）。
// 預期值照求值的規則手算：`count` 是 0..2，6 除以 `count` 只有在 `count` 是 0 時求不出。

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

type Json = Readonly<Record<string, unknown>>
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const range = (min: number, max: number, more: Json = {}) => ({ type: 'integer', min: String(min), max: String(max), ...more })
const op = (name: string, ...args: readonly unknown[]) => ({ op: name, args })
const n = (key: string) => ({ noun: key })
const COUNT = n('count')
const over = (amount: unknown, divisor: unknown) => ({ op: 'div', args: [amount, divisor], scale: 0, rounding: 'floor' })
const SHARE = over(int(6), COUNT)
const some = op('gte', COUNT, int(1))
const guarded = (value: unknown) => ({ op: 'if', condition: some, then: value, else: int(0) })

const noun = (key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: `${key}。`, type } } as SemanticOperation)
const rule = (key: string, data: Json): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${key}`, data: { parent: 'tmp:f', statement: `${key}。`, ...data } } as SemanticOperation)
const operation = (changes: readonly string[]): SemanticOperation => ({ op: 'create', kind: 'operation', alias: 'tmp:go', data: { key: 'go', title: 'go', outcomes: [{ key: 'refused', code: 'REFUSED', title: 'refused', kind: 'failure' }, { key: 'done', code: 'DONE', title: 'done', kind: 'success', changes }] } } as SemanticOperation)
const effect = (set: Json) => rule('effect', { anchors: [{ operationId: 'go', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set }] } })
const requires = (predicate: unknown) => rule('requires', { anchors: [{ operationId: 'go', kind: 'condition', outcome: 'refused', predicate: 'requires' }], expression: { predicates: { requires: { predicate } } } })
const shareFormula = rule('shareRule', { expression: { formulas: { share: { type: range(0, 6), expression: SHARE } } } })
const SPARE = noun('spare', range(0, 2, { optional: true }))
/** 兩個成功結果，沒有決策表決定是哪一個：不知道選到的是不是 done。 */
const UNDECIDED = { op: 'create', kind: 'operation', alias: 'tmp:go', data: { key: 'go', title: 'go', outcomes: [{ key: 'done', code: 'DONE', title: 'done', kind: 'success', changes: ['last'] }, { key: 'other', code: 'OTHER', title: 'other', kind: 'success' }] } } as SemanticOperation
const LINES = noun('lines', { type: 'list', identity: 'line', maxItems: 2, fields: [{ key: 'line', title: 'line', type: range(1, 9) }, { key: 'amount', title: 'amount', type: range(0, 6) }, { key: 'parts', title: 'parts', type: range(0, 2) }] })

/** 兩個運算元的兩種順序。 */
const BOTH_WAYS = (a: unknown, b: unknown) => [[a, b], [b, a]]
/** 超過一個字時公式沒有值，那些輸入看不出來；其他的 `count` 都大於 0。 */
const TEXTS = [noun('words', { type: 'text', maxLength: 3 }), rule('short', { expression: { formulas: { short: { type: { type: 'text', maxLength: 1 }, expression: n('words') } } } })]
const SHORT = op('all', op('eq', { formula: 'short' }, n('words')), op('gte', COUNT, int(1)))
/** 十個公式，各自有一組輸入除以 0。 */
const MANY = Array.from({ length: 10 }, (_, at) => rule(`many${at}`, { expression: { formulas: { [`many${at}`]: { type: range(0, 6), expression: over(int(6), op('sub', n('last'), int(at % 6))) } } } }))
/** 在 `tmp:<alias>` 上的建議性診斷。 */
async function found(alias: string, ...operations: readonly SemanticOperation[]) {
	const { list, ...rest } = await checked(alias, ...operations)
	expect(list.filter(item => item.level === 'error')).toEqual([])
	return { list, ...rest }
}
/** 同上，內容有錯也可以。 */
async function checked(alias: string, ...operations: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	const { aliases } = await write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '分組', summary: '分組。' } } as SemanticOperation, noun('count', range(0, 2)), noun('last', range(0, 6)), ...operations])
	const list = await validate(engine)
	return { list, own: list.filter(item => item.node === aliases[`tmp:${alias}`] && item.level === 'advisory'), ids: aliases }
}
const codes = (items: readonly { code: string }[]) => items.map(item => item.code)

describe('a division written directly in an effect (D540)', () => {
	it('is reported with an input that selects the outcome, as unfinished and not blocking', async () => {
		const { own, ids } = await found('effect', operation(['last']), effect({ last: SHARE }))
		expect(own.map(item => [item.code, item.kind, item.level, item.path])).toEqual([['effect.evaluation_failure', 'unfinished', 'advisory', '/expression/effects/0']])
		expect(own[0]!.sampling).toMatchObject({ claim: 'effect', inputs: { [ids['tmp:count']!]: '0' } })
		expect(own[0]!.message).toContain('For inputs that select the outcome done, evaluating this effect fails: it divides by zero for')
		expect(own[0]!.target).toBeDefined()
	})

	it.each([
		['in a branch that is taken', ['last'], { last: { op: 'if', condition: some, then: int(1), else: SHARE } }],
		['by a noun that is always zero in part of the inputs', ['last'], { last: op('min', over(int(6), op('sub', COUNT, int(1))), int(6)) }],
		['in one of two nouns', ['last', 'count'], { count: int(1), last: SHARE }],
	])('is reported %s', async (_, changes, set) => {
		expect(codes((await found('effect', operation(changes), effect(set))).own)).toContain('effect.evaluation_failure')
	})

	it.each([
		['a field of every item', { lines: { op: 'map', set: { amount: over(int(6), { field: 'parts' }) } } }],
		['which items are removed', { lines: { edit: { remove: { where: op('gt', over(int(6), { field: 'parts' }), int(3)) } } } }],
		['a value an item is changed to', { lines: { edit: { change: { set: { amount: over(int(6), { field: 'parts' }) } } } } }],
		['a field of an item that is added', { lines: { edit: { add: [{ record: { line: int(9), amount: SHARE, parts: int(1) } }] } } }],
	])('is reported in a change of a list: %s', async (_, set) => {
		expect(codes((await found('effect', LINES, operation(['lines']), effect(set))).own)).toContain('effect.evaluation_failure')
	})

	it.each([
		['a condition refuses those inputs', [operation(['last']), requires(some), effect({ last: SHARE })]],
		['the effect tests the divisor first', [operation(['last']), effect({ last: guarded(SHARE) })]],
		['a value that may be missing is tested before it is the divisor', [SPARE, operation(['last']), effect({ last: { op: 'if', condition: op('isPresent', n('spare')), then: { op: 'if', condition: op('gt', n('spare'), int(0)), then: over(int(6), n('spare')), else: int(0) }, else: int(0) } })]],
		['the divisor is a fixed number', [operation(['last']), effect({ last: over(COUNT, int(2)) })]],
		['the divisor is never zero', [noun('groups', range(1, 3)), operation(['last']), effect({ last: over(int(6), n('groups')) })]],
	])('is not reported when %s', async (_, operations) => {
		expect((await found('effect', ...operations)).own).toEqual([])
	})

	it('is not settled when only inputs that may select the outcome fail', async () => {
		const { own } = await found('effect', UNDECIDED, effect({ last: SHARE }))
		expect(own.map(item => [item.code, item.kind])).toEqual([['effect.value_check_incomplete', 'checkIncomplete']])
		expect(own[0]!.message).toContain('no decision table decides between the success outcomes')
		expect(own[0]!.message).toContain('it divides by zero for')
		expect((await found('effect', UNDECIDED, effect({ last: guarded(SHARE) }))).own).toEqual([])
		// 先讀到沒有給的值也一樣說，沒有給的值那一種照舊不看這些輸入（D498）。
		for (const args of BOTH_WAYS(SHARE, op('add', n('spare'), int(1)))) {
			const { own } = await found('effect', SPARE, UNDECIDED, effect({ last: op('min', ...args) }))
			expect(own.map(item => [item.code, item.kind])).toEqual([['effect.value_check_incomplete', 'checkIncomplete']])
			expect(own[0]!.message).toContain('it divides by zero for')
		}
	})

	it.each<readonly [string, readonly SemanticOperation[], readonly string[], readonly Json[], readonly string[]]>([
		// 公式求不出值的輸入，和自己寫的除法求不出值的輸入，是同一組。
		['a formula that fails on the same inputs, in another noun', [shareFormula, noun('other', range(0, 6))], ['last', 'other'], [{ last: SHARE, other: { formula: 'share' } }, { other: SHARE, last: { formula: 'share' } }], ['effect.evaluation_failure']],
		['a formula that fails, in the other branch', [shareFormula], ['last'], [{ last: { op: 'if', condition: op('eq', n('last'), int(0)), then: { formula: 'share' }, else: SHARE } }, { last: { op: 'if', condition: op('neq', n('last'), int(0)), then: SHARE, else: { formula: 'share' } } }], ['effect.evaluation_failure']],
		['a value that is not given', [SPARE], ['last'], BOTH_WAYS(SHARE, op('add', n('spare'), int(1))).map(args => ({ last: op('min', ...args) })), ['effect.evaluation_failure', 'effect.value_absent']],
		['a formula that is always out of its range', [rule('big', { expression: { formulas: { big: { type: range(9, 9), expression: COUNT } } } })], ['last'], BOTH_WAYS(SHARE, { formula: 'big' }).map(args => ({ last: op('min', ...args) })), ['effect.evaluation_failure']],
		['many formulas that each fail', MANY, ['last'], BOTH_WAYS(SHARE, op('max', ...MANY.map((_, at) => ({ formula: `many${at}` })))).map(args => ({ last: op('min', ...args) })), ['effect.evaluation_failure']],
		['a Predicate that fails', [rule('risky', { expression: { predicates: { risky: { predicate: op('gte', SHARE, int(3)) } } } })], ['last'], [{ last: { op: 'if', condition: op('all', op('gte', n('last'), int(7)), { predicate: 'risky' }), then: int(1), else: SHARE } }, { last: { op: 'if', condition: { predicate: 'risky' }, then: SHARE, else: SHARE } }], ['effect.evaluation_failure']],
	])('is reported next to %s, however it is written', async (_, more, changes, ways, expected) => {
		for (const set of ways) {
			const { own, ids } = await found('effect', ...more, operation(changes), effect(set))
			expect(codes(own).sort()).toEqual(expected)
			expect(own.find(item => item.code === 'effect.evaluation_failure')!.sampling!.inputs).toMatchObject({ [ids['tmp:count']!]: '0' })
		}
	})

	it('is reported after a noun that never has its value', async () => {
		// 條件只讓沒有給的過：讀它的名詞一定沒有值，另一個名詞的除法還是要說。名詞照 ID 的順序看，所以兩個都試。
		const two = [SPARE, noun('other', range(0, 6)), operation(['last', 'other']), requires(op('not', op('isPresent', n('spare'))))]
		for (const set of [{ last: SHARE, other: n('spare') }, { other: SHARE, last: n('spare') }])
			expect(codes((await found('effect', ...two, effect(set))).own).sort()).toEqual(['effect.evaluation_failure', 'effect.value_absent'])
	})

	it('is not settled where a text that it reads is too long', async () => {
		const { own } = await found('effect', ...TEXTS, operation(['last']), effect({ last: { op: 'if', condition: SHORT, then: SHARE, else: int(0) } }))
		expect(own.map(item => [item.code, item.kind])).toEqual([['effect.value_check_incomplete', 'checkIncomplete']])
		expect(own[0]!.message).toContain('a list or text that it reads is longer than its type allows')
	})

	it.each(['record', 'list'])('is reported behind a field that is missing for the same inputs: %s', async (type) => {
		// `count` 是 0 時 `kind` 是 PAID，`price` 一定要有卻沒有給；後面的除法照樣要看。
		const fields = [{ key: 'line', title: 'line', type: range(1, 9) }, { key: 'kind', title: 'kind', type: { type: 'enum', values: ['FREE', 'PAID'] } }, { key: 'price', title: 'price', type: range(0, 6, { onlyIf: { kind: ['PAID'] } }) }, { key: 'share', title: 'share', type: range(0, 6) }]
		const word = (value: string) => ({ literal: { type: 'enum', value } })
		const item = { line: int(1), kind: { op: 'if', condition: some, then: word('FREE'), else: word('PAID') }, share: SHARE }
		const bill = noun('bill', type === 'record' ? { type, fields } : { type, identity: 'line', maxItems: 2, fields })
		const set = type === 'record' ? { record: item } : { edit: { add: [{ record: item }] } }
		const { list, own } = await checked('effect', bill, operation(['bill']), effect({ bill: set }))
		expect(list.filter(entry => entry.level === 'error').map(entry => entry.message)).toEqual([])
		expect(codes(own)).toContain('effect.evaluation_failure')
	})

	it('is reported for a divisor that is written as 0', async () => {
		expect(codes((await found('effect', operation(['last']), effect({ last: over(int(6), int(0)) }))).own)).toEqual(['effect.evaluation_failure'])
	})

	it('looks at the values that the system may pick, not at others', async () => {
		// `last` 由系統選，選的條件讓它一定大於 0；放寬成可以是 0 時才會除以 0。
		const picks = (least: number) => [
			noun('kept', range(0, 6)),
			{ op: 'create', kind: 'operation', alias: 'tmp:go', data: { key: 'go', title: 'go', outcomes: [{ key: 'done', code: 'DONE', title: 'done', kind: 'success', changes: ['kept'], choices: ['last'] }] } } as SemanticOperation,
			rule('limit', { anchors: [{ operationId: 'go', kind: 'choice', outcome: 'done', predicate: 'limit' }], expression: { predicates: { limit: { predicate: op('gte', n('last'), int(least)) } } } }),
			effect({ kept: over(int(6), n('last')) }),
		]
		expect((await found('effect', ...picks(1))).own).toEqual([])
		const { own, ids } = await found('effect', ...picks(0))
		expect(codes(own)).toEqual(['effect.evaluation_failure'])
		expect(own[0]!.sampling!.inputs).toMatchObject({ [ids['tmp:last']!]: '0' })
	})

	it('is not settled, once, when it is not known which inputs select the outcome', async () => {
		// 條件讀操作回傳的名詞（另外報錯）：前提算不出來。證明了每一組合法的輸入都求得出時才算查完。
		const returns = { op: 'create', kind: 'operation', alias: 'tmp:go', data: { key: 'go', title: 'go', outcomes: [{ key: 'refused', code: 'REFUSED', title: 'refused', kind: 'failure' }, { key: 'done', code: 'DONE', title: 'done', kind: 'success', changes: ['last'], returns: ['token'] }] } } as SemanticOperation
		const base = [noun('token', range(0, 2)), noun('spare', range(0, 2, { optional: true })), returns, requires(op('gte', n('token'), int(1)))]
		const notSettled = [['effect.value_check_incomplete', 'checkIncomplete']]
		const kinds = async (value: unknown) => (await checked('effect', ...base, effect({ last: value }))).own.filter(item => item.code.startsWith('effect.') && !item.code.startsWith('effect.result_')).map(item => [item.code, item.level === 'advisory' && item.kind])
		expect(await kinds(SHARE)).toEqual(notSettled)
		expect(await kinds(over(COUNT, op('max', int(2), int(1))))).toEqual([])
		// `count` 是 0 時先除以 0，看不出後面會不會讀到沒有給的 `spare`，那一題也沒有查完：只列一筆。
		expect(await kinds(op('min', SHARE, { op: 'if', condition: some, then: int(1), else: n('spare') }))).toEqual(notSettled)
	})

	it('leaves a formula to report itself', async () => {
		const only = await found('effect', shareFormula, operation(['last']), effect({ last: { formula: 'share' } }))
		expect(only.own).toEqual([])
		expect(codes(only.list)).toContain('formula.evaluation_failure')
		// 自己也寫了一個除法時，寫的順序不影響報不報。
		const parts = noun('parts', range(0, 2))
		const [theirs, ours] = [{ formula: 'share' }, over(int(6), n('parts'))]
		for (const args of [[theirs, ours], [ours, theirs]]) {
			const { own, ids } = await found('effect', shareFormula, parts, operation(['last']), effect({ last: op('min', ...args) }))
			expect(codes(own)).toEqual(['effect.evaluation_failure'])
			expect(own[0]!.sampling!.inputs).toMatchObject({ [ids['tmp:parts']!]: '0' })
		}
		// 自己的除法沒有問題時，不因為公式的多報。
		const fine = await found('effect', shareFormula, parts, operation(['last']), requires(op('gte', n('parts'), int(1))), effect({ last: op('min', theirs, ours) }))
		expect(fine.own).toEqual([])
	})

	it('reports a missing value on its own, and the division too when it is met first', async () => {
		const spare = noun('spare', range(0, 2, { optional: true }))
		const absent = await found('effect', spare, operation(['last']), effect({ last: over(int(6), op('add', n('spare'), int(1))) }))
		expect(codes(absent.own)).toEqual(['effect.value_absent'])
		const both = await found('effect', spare, operation(['last']), effect({ last: op('min', SHARE, op('add', n('spare'), int(1))) }))
		expect(codes(both.own)).toEqual(expect.arrayContaining(['effect.evaluation_failure', 'effect.value_absent']))
	})
})

describe('what the message says when evaluation stops before the division (D540)', () => {
	const OPTIONAL = noun('o', range(0, 2, { optional: true }))
	const big = rule('bigRule', { expression: { formulas: { big: { type: range(0, 5), expression: op('add', int(6), COUNT) } } } })
	const AFTER = 'evaluation stops before the division, because'
	const ONLY = 'only once that has a value can a division written here divide by zero'
	const cases: readonly (readonly [string, readonly SemanticOperation[], unknown, string])[] = [
		['a formula that is always out of its range', [big], over(int(6), { formula: 'big' }), 'the formula big is outside its declared range'],
		['a missing value that is only read where it is missing', [OPTIONAL], { op: 'if', condition: op('isPresent', n('o')), then: int(1), else: over(int(6), n('o')) }, 'uses a value that is not given (o)'],
		['a formula that divides by zero for the same inputs', [shareFormula], { op: 'if', condition: op('eq', { formula: 'share' }, int(3)), then: SHARE, else: int(0) }, 'the formula share divides by zero'],
	]

	it.each(cases)('is where it stops, not that it divides by zero: %s', async (_, more, value, why) => {
		const { own } = await found('effect', ...more, operation(['last']), effect({ last: value }))
		const { message } = own.find(item => item.code === 'effect.evaluation_failure')!
		expect(message).toContain(AFTER)
		expect(message).toContain(why)
		expect(message).toContain(ONLY)
		expect(message).not.toContain('it divides by zero')
	})

	it.each(cases)('is the same for an assume: %s', async (_, more, value, why) => {
		const { own } = await found('p', ...more, rule('p', { expression: { properties: { p: { assume: op('gte', value, int(0)), holds: op('lte', COUNT, int(2)) } } } }))
		const { message } = own.find(item => item.code === 'property.evaluation_failure')!
		expect(message).toContain(AFTER)
		expect(message).toContain(why)
		expect(message).not.toContain('it divides by zero')
	})

	it('is about an input that really divides by zero when there is one close by', async () => {
		// `parts` 是 0 就除以 0；`count` 也是 0 時會先停在公式。
		const parts = noun('parts', range(0, 2))
		const { own, ids } = await found('effect', shareFormula, parts, operation(['last']), effect({ last: op('min', { formula: 'share' }, over(int(6), n('parts'))) }))
		expect(own[0]!.message).toContain('it divides by zero for')
		expect(own[0]!.sampling!.inputs).toMatchObject({ [ids['tmp:parts']!]: '0', [ids['tmp:count']!]: '1' })
		// 換過的輸入也要符合前提：只有 `count` 是 0 選得到這個結果時，不換。
		const only = await found('effect', shareFormula, parts, operation(['last']), requires(op('eq', COUNT, int(0))), effect({ last: op('min', { formula: 'share' }, over(int(6), n('parts'))) }))
		expect(only.own[0]!.message).toContain(AFTER)
		expect(only.own[0]!.sampling!.inputs).toMatchObject({ [only.ids['tmp:count']!]: '0' })
	})

	it('says that it divides by zero when only another noun of the effect stops first', async () => {
		// 名詞照 ID 的順序看，ID 每次不同：放很多個讀公式的，自己的除法幾乎不會排第一。
		const others = Array.from({ length: 12 }, (_, at) => `other${at}`)
		const { own } = await found('effect', shareFormula, ...others.map(key => noun(key, range(0, 6))), operation(['last', ...others]), effect({ last: SHARE, ...Object.fromEntries(others.map(key => [key, { formula: 'share' }])) }))
		expect(own[0]!.message).toContain('it divides by zero for')
	})

	it('still lists inputs that may select the outcome when whether a missing value is used was not settled', async () => {
		// `count` 是 0 時不知道條件成不成立；`parts` 是 0 時公式除以 0，看不出後面會不會讀到沒有的值。
		const other = rule('otherRule', { expression: { formulas: { other: { type: range(0, 8), expression: over(int(8), n('parts')) } } } })
		const { own } = await found('effect', OPTIONAL, noun('parts', range(0, 2)), other, operation(['last']), requires(op('gte', SHARE, int(1))), effect({ last: op('min', { formula: 'other' }, op('coalesce', n('o'), int(1)), SHARE) }))
		const listed = own.filter(item => item.code === 'effect.value_check_incomplete').map(item => item.message)
		expect(listed).toHaveLength(2)
		expect(listed.filter(message => message.includes('divides by zero was not settled') && message.includes('; there, it divides by zero for'))).toHaveLength(1)
		expect(listed.filter(message => message.includes('uses a value that is not given was not settled'))).toHaveLength(1)
	})
})

describe('a division written directly in an assume (D540)', () => {
	const property = (assume: unknown) => rule('p', { expression: { properties: { p: { assume, holds: op('lte', COUNT, int(2)) } } } })
	const enough = op('gte', SHARE, int(3))

	it('is reported for a property, because those inputs are left out without a word', async () => {
		const { own, ids } = await found('p', property(enough))
		expect(own.map(item => [item.code, item.kind])).toEqual([['property.evaluation_failure', 'unfinished']])
		expect(own[0]!.sampling).toMatchObject({ claim: 'defined', inputs: { [ids['tmp:count']!]: '0' } })
		expect(own[0]!.message).toContain('it divides by zero')
		expect((await found('p', property(op('all', some, enough)))).own).toEqual([])
		// 公式自己報。
		const other = await found('p', shareFormula, property(op('gte', { formula: 'share' }, int(3))))
		expect(other.own).toEqual([])
		expect(codes(other.list)).toContain('formula.evaluation_failure')
	})

	it('is reported with its own inputs when a formula that fails is met first, and not for that formula', async () => {
		const parts = noun('parts', range(0, 2))
		const [theirs, ours] = [op('gte', { formula: 'share' }, int(3)), op('gte', over(int(6), n('parts')), int(3))]
		for (const args of [[theirs, ours], [ours, theirs]]) {
			const { own, ids } = await found('p', shareFormula, parts, property(op('all', ...args)))
			expect(codes(own)).toEqual(['property.evaluation_failure'])
			expect(own[0]!.sampling!.inputs).toMatchObject({ [ids['tmp:parts']!]: '0' })
		}
		// 自己的除法有先排除 0：求不出的只有公式，它自己報。
		const safe = op('all', op('gte', n('parts'), int(1)), theirs, ours)
		expect((await found('p', shareFormula, parts, property(safe))).own).toEqual([])
	})

	it('is reported for an anchor', async () => {
		const LAMP: LegacyLifecycleInput = { subject: { title: '燈', summary: '燈。' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } }, events: {} }
		const anchored = (assume: unknown) => [{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: keyViewOf(LAMP) } as SemanticOperation, rule('inv', { anchors: [{ lifecycleId: 'tmp:lamp', state: 'on', kind: 'invariant', predicate: 'small', assume }], expression: { predicates: { small: { predicate: op('lte', COUNT, int(2)) } } } })]
		const { own } = await found('inv', ...anchored(enough))
		expect(own.map(item => [item.code, item.kind, item.path]).filter(([code]) => code !== 'anchor.sampling_incomplete')).toEqual([['anchor.evaluation_failure', 'unfinished', '/anchors/0/assume']])
		expect(codes((await found('inv', ...anchored(op('all', some, enough)))).own)).not.toContain('anchor.evaluation_failure')
	})
})

describe('an assume next to something else that fails (D540)', () => {
	const property = (assume: unknown) => rule('p', { expression: { properties: { p: { assume, holds: op('lte', COUNT, int(2)) } } } })
	const enough = op('gte', SHARE, int(3))

	it.each<readonly [string, readonly SemanticOperation[], readonly unknown[], readonly string[]]>([
		['a formula that fails, in the other branch', [shareFormula], [op('gte', { op: 'if', condition: op('eq', n('last'), int(0)), then: { formula: 'share' }, else: SHARE }, int(3))], ['property.evaluation_failure']],
		['a value that is not given', [SPARE], BOTH_WAYS(SHARE, op('add', n('spare'), int(1))).map(args => op('gte', op('min', ...args), int(1))), ['property.evaluation_failure', 'property.value_absent']],
		['many formulas that each fail', MANY, BOTH_WAYS(enough, op('gte', op('max', ...MANY.map((_, at) => ({ formula: `many${at}` }))), int(-99))).map(args => op('all', ...args)), ['property.evaluation_failure']],
	])('is reported next to %s, however it is written', async (_, more, ways, expected) => {
		for (const assume of ways) {
			const { own, ids } = await found('p', ...more, property(assume))
			expect(codes(own).sort()).toEqual(expected)
			expect(own.find(item => item.code === 'property.evaluation_failure')!.sampling!.inputs).toMatchObject({ [ids['tmp:count']!]: '0' })
		}
	})

	it('is not settled when too few inputs were looked at, for a property and an anchor', async () => {
		// 每一組輸入都超過求值的上限：性質自己的檢查也沒有查完時只列一筆，錨點也是。
		const huge = noun('huge', { type: 'integer', min: '10' })
		let power: unknown = n('huge')
		for (let at = 0; at < 10; at++) power = op('mul', power, power)
		const never = op('all', op('gte', power, int(0)), enough)
		const { own } = await found('p', huge, property(never))
		expect(own.map(item => [item.code, item.kind])).toEqual([['property.sampling_incomplete', 'checkIncomplete']])
	})

	it('is not settled where a text that it reads is too long', async () => {
		const { own } = await found('p', ...TEXTS, property(op('all', SHORT, enough)))
		expect(own.map(item => [item.code, item.kind, item.sampling?.claim])).toEqual([['property.sampling_incomplete', 'checkIncomplete', 'defined']])
		expect(own[0]!.message).toContain('a list or text that it reads is longer than its type allows')
	})

	it('takes the outputs of a decision table from the table (D542)', async () => {
		// 表給的 `by` 一定不是 0；改成會給 0 時，附的是表的輸入。
		const table = (zero: number) => [
			noun('by', range(0, 6)),
			rule('pick', { decisionTable: { key: 'pick', inputs: ['count'], outputs: [{ key: 'by', type: range(0, 6) }], hitPolicy: 'unique', rules: [{ key: 'none', when: { count: '0' }, then: { by: String(zero) } }, { key: 'some', when: { count: { gte: '1' } }, then: { by: '2' } }] } }),
		]
		const assume = op('gte', over(int(6), { output: 'pick.by' }), int(3))
		expect(codes((await found('p', ...table(1), property(assume))).own)).not.toContain('property.evaluation_failure')
		// 表說不會發生、沒有答案的輸入不算，雖然除數就是 0。
		const leaving = (more: Json) => rule('pick', { decisionTable: { key: 'pick', inputs: ['count'], outputs: [{ key: 'by', type: range(0, 6) }], hitPolicy: 'unique', rules: [{ key: 'some', when: { count: { gte: '1' } }, then: { by: '2' } }], ...more } })
		const direct = op('gte', SHARE, { output: 'pick.by' })
		expect(codes((await found('p', leaving({ infeasible: [{ when: { count: '0' }, why: '不會發生。' }] }), property(direct))).own)).not.toContain('property.evaluation_failure')
		expect(codes((await found('p', leaving({}), property(direct))).own)).not.toContain('property.evaluation_failure')
		const { own, ids } = await found('p', ...table(0), property(assume))
		expect(codes(own)).toContain('property.evaluation_failure')
		expect(own.find(item => item.code === 'property.evaluation_failure')!.sampling!.inputs).toMatchObject({ [ids['tmp:count']!]: '0' })
	})
})

describe('places that already report it', () => {
	it('is a Predicate, also one that limits what the system picks', async () => {
		const picks = [
			{ op: 'create', kind: 'operation', alias: 'tmp:go', data: { key: 'go', title: 'go', outcomes: [{ key: 'done', code: 'DONE', title: 'done', kind: 'success', choices: ['last'] }] } } as SemanticOperation,
			rule('limit', { anchors: [{ operationId: 'go', kind: 'choice', outcome: 'done', predicate: 'limit' }], expression: { predicates: { limit: { predicate: op('lte', n('last'), SHARE) } } } }),
		]
		expect(codes((await found('limit', ...picks)).own)).toContain('formula.evaluation_failure')
	})
})

it('asks only for a divisor that is not a fixed number', () => {
	expect([SHARE, over(int(6), int(2)), { set: { a: [guarded(SHARE)] } }, op('mul', COUNT, COUNT), over(SHARE, int(2)), undefined].map(mayDivideByZero)).toEqual([true, false, true, false, true, false])
})
