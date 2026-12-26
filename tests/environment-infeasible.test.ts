import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearNameCache } from '../src/platform/semantic/names'
import { expressionWorkspace, revisionOf, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據：11 §7.4〔共識：D517〕（補充 D463、D464 (2)）。檢查 `source: "environment"` 的結果時，前提加上這個操作的決策表沒有宣告為不可能的組合：
// (1) 四種檢查都算：兩個 `effect` 的比對、`effect` 之後的 invariant、讀到沒有給的值、操作後的值合不合型別（D519）；和例子列一致（那種列是 `example.infeasible`）。
// (2) 表的其他列（給別的結果、缺口、互相矛盾）不影響它發不發生；只適用別的操作的宣告、別的操作的表也不影響。
// (3) 事件不可用時換成外部結果的那條路也一樣（D463 (3)、D495 (1)）。
// (4) 宣告的組合讀到的值求不出時，不算落在裡面；看不懂的表宣告了什麼不知道，不報反例，也不說證明了。
// (5) 其他結果也排除宣告的組合，同樣只看宣告自己寫的欄（11 §7.4：決定結果的表宣告的組合，對這個操作的每個結果都排除）；看不懂的表不影響別的來源已經確定的結果。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})

type Json = Readonly<Record<string, unknown>>
const noun = (key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: `${key}。`, type } } as unknown as SemanticOperation)
const rule = (alias: string, data: Json): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias}。`, ...data } } as unknown as SemanticOperation)
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const word = (value: string) => ({ literal: { type: 'enum', value } })
const eq = (left: unknown, right: unknown) => ({ op: 'eq', args: [left, right] })
const all = (...args: readonly unknown[]) => ({ op: 'all', args })
const when = (condition: unknown, then: unknown, other: unknown) => ({ op: 'if', condition, then, else: other })

const OUTCOMES = [
	{ key: 'paid', code: 'PAID', title: '付款', kind: 'success', changes: ['count'] },
	{ key: 'refused', code: 'REFUSED', title: '拒絕', kind: 'failure', changes: ['count'] },
	{ key: 'timedOut', code: 'TIMED_OUT', title: '付款閘道逾時', kind: 'failure', source: 'environment', changes: ['count'] },
]
const operation = (key: string): SemanticOperation => ({ op: 'create', kind: 'operation', alias: `tmp:${key}`, data: { key, title: key, outcomes: OUTCOMES } } as unknown as SemanticOperation)
const BASE: readonly SemanticOperation[] = [
	noun('role', { type: 'enum', values: ['guest', 'member'] }), noun('payment', { type: 'enum', values: ['none', 'done'] }),
	noun('count', { type: 'integer', min: '0', max: '9' }), noun('more', { type: 'integer', min: '0', max: '9', optional: true }),
	noun('hint', { type: 'integer', min: '0', max: '9', optional: true }),
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '付款', summary: '付款。' } }, operation('pay'), operation('refund'),
]
const IMPOSSIBLE = { when: { role: 'guest', payment: 'done' }, why: [{ text: '訪客沒有已付款的。' }] }
const RULES = [{ key: 'member', when: { role: 'member' }, then: { result: 'paid' } }, { key: 'guest', when: { role: 'guest', payment: 'none' }, then: { result: 'refused' } }]
/** 決定付款結果的表：訪客不可能已付款。 */
const table = (extra: Json = {}, operations: readonly string[] = ['pay']): SemanticOperation => rule('tmp:table', {
	anchors: operations.map(operationId => ({ operationId, kind: 'condition' })),
	decisionTable: { key: 'entry', inputs: ['role', 'payment'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: RULES, infeasible: [IMPOSSIBLE], ...extra },
})
const effect = (alias: string, set: Json, outcome = 'timedOut') => rule(alias, { anchors: [{ operationId: 'pay', kind: 'effect', outcome }], expression: { effects: [{ outcome, set }] } })
const invariant = (predicate: unknown, outcome = 'timedOut') => rule('tmp:inv', { anchors: [{ operationId: 'pay', kind: 'invariant', outcome, predicate: 'keeps' }], expression: { predicates: { keeps: { predicate } } } })

const GUEST = eq({ noun: 'role' }, word('guest'))
const DONE = eq({ noun: 'payment' }, word('done'))
const PAID_GUEST = all(GUEST, DONE)

const CODES = ['effect.conflict', 'effect.conflict_check_incomplete', 'effect.value_absent', 'effect.value_check_incomplete', 'effect.result_out_of_range', 'effect.result_check_incomplete', 'anchor.effect_breaks_invariant', 'anchor.invariant_proof_incomplete', 'anchor.invariant_vacuous']
type Table = Record<string, unknown>
/** `later` 是寫好之後再改的名詞：key → 新的型別；`patch` 直接改表的檔案（繞過寫入時的檢查）；`base` 是其他內容。 */
async function found(rules: readonly SemanticOperation[], later: Json = {}, { patch, base = BASE }: Readonly<{ patch?: (table: Table) => void; base?: readonly SemanticOperation[] }> = {}) {
	const { engine, root } = await expressionWorkspace(cleanup)
	// 沒有值的欄位（`infeasible: undefined`）不寫。
	const { aliases } = await write(engine, JSON.parse(JSON.stringify([...base, ...rules])) as SemanticOperation[])
	for (const [key, type] of Object.entries(later)) {
		const id = aliases[`tmp:${key}`]!
		await write(engine, [{ op: 'update', id, data: { key, title: key, definition: `${key}。`, type } } as unknown as SemanticOperation], { [id]: await revisionOf(engine, 'noun', id) })
	}
	if (patch) {
		const path = join(root, 'semantic', 'rules', `${aliases['tmp:table']!}.json`)
		const stored = JSON.parse(await readFile(path, 'utf8')) as { decisionTable: Table }
		patch(stored.decisionTable)
		await writeFile(path, JSON.stringify(stored, null, '\t'))
	}
	const list = await validate(engine)
	return { codes: list.filter(item => CODES.includes(item.code)).map(item => item.code), errors: list.filter(item => item.level === 'error').map(item => `${item.code} ${item.message}`), list }
}

/** 固定的亂數（mulberry32）。 */
const randomOf = (seed: number) => {
	let state = seed
	return (size: number) => {
		state = (state + 0x6D2B79F5) | 0
		let value = Math.imul(state ^ (state >>> 15), 1 | state)
		value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
		return ((value ^ (value >>> 14)) >>> 0) % size
	}
}

/** 只在 `condition` 成立時有問題的內容（`outcome` 是哪個結果），四種檢查各一種。 */
const CHECKS: readonly (readonly [string, string, (condition: unknown, outcome?: string) => readonly SemanticOperation[]])[] = [
	['two effects', 'effect.conflict', (condition, outcome) => [effect('tmp:a', { count: int(1) }, outcome), effect('tmp:b', { count: when(condition, int(2), int(1)) }, outcome)]],
	['an invariant', 'anchor.effect_breaks_invariant', (condition, outcome) => [effect('tmp:a', { count: when(condition, int(0), int(1)) }, outcome), invariant({ op: 'gte', args: [{ noun: 'count' }, int(1)] }, outcome)]],
	['a value that is not given', 'effect.value_absent', (condition, outcome) => [effect('tmp:a', { count: when(condition, { noun: 'hint' }, int(1)) }, outcome)]],
	['a value out of range', 'effect.result_out_of_range', (condition, outcome) => [effect('tmp:a', { count: when(condition, { op: 'add', args: [{ noun: 'count' }, int(1)] }, int(1)) }, outcome)]],
]

/** 同一種檢查沒有完成時的診斷；讀到沒有給的值只看合成確定的部分，和其他結果一樣不另外報。 */
const INCOMPLETE: Readonly<Record<string, readonly string[]>> = {
	'effect.conflict': ['effect.conflict_check_incomplete'], 'anchor.effect_breaks_invariant': ['anchor.invariant_proof_incomplete'],
	'effect.value_absent': [], 'effect.result_out_of_range': ['effect.result_check_incomplete'],
}

/** `paid` 先要上膛；不能上膛時（已經上膛）換成逾時。 */
const GATE = { subject: { title: '閘', summary: '先上膛再擊發' }, model: { kind: 'fsm', id: 'gate', initial: 'idle', states: { idle: { on: { arm: 'armed' } }, armed: { on: { fire: 'fired' } }, fired: {} } } }
const REPLACED: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: keyViewOf(GATE as never) } as unknown as SemanticOperation,
	...BASE.map(item => (item as unknown as { alias: string }).alias !== 'tmp:pay' ? item : { ...item, data: { key: 'pay', title: 'pay', outcomes: OUTCOMES.map(outcome => outcome.key === 'paid' ? { ...outcome, events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'timedOut' }] } : outcome) } } as unknown as SemanticOperation),
]
/** `more` 沒給時求不出值的欄。 */
const BIG = rule('tmp:big', { expression: { predicates: { big: { predicate: { op: 'gt', args: [{ noun: 'more' }, int(1)] } } } } })

describe.each(CHECKS)('an outcome an outside system decides: %s (D517)', (_, code, problem) => {
	it('leaves out the combinations the table declares infeasible, and nothing else the table says', async () => {
		const impossible = await found([table(), ...problem(PAID_GUEST)])
		expect(impossible.errors).toEqual([])
		expect(impossible.codes).toEqual([])
		// 沒有宣告時那是真的輸入。
		expect((await found([table({ infeasible: undefined }), ...problem(PAID_GUEST)])).codes).toEqual([code])
		// 表給別的結果的輸入、沒有列的輸入照樣可能逾時。
		expect((await found([table(), ...problem(GUEST)])).codes).toEqual([code])
		expect((await found([table({ rules: RULES.slice(0, 1) }), ...problem(GUEST)])).codes).toEqual([code])
	})

	it('does not know what a table that does not compile declares', async () => {
		// 表的一欄之後改成不能當欄的型別，整張表算不出來。
		const extra = noun('extra', { type: 'boolean' })
		const inputs = ['role', 'payment', 'extra']
		const text = { extra: { type: 'text', maxLength: 5 } }
		const wrong = await found([extra, table({ inputs }), ...problem(PAID_GUEST)], text)
		expect(wrong.errors.length).toBeGreaterThan(0)
		expect(wrong.codes).toEqual(INCOMPLETE[code])
		// 沒有宣告不可能的組合時，表寫錯不影響。
		expect((await found([extra, table({ inputs, infeasible: undefined }), ...problem(PAID_GUEST)], text)).codes).toEqual([code])
	})

	it.each([['only gives paid', 'paid'], ['also gives refused', 'refused']])('leaves them out too when another outcome is replaced by it, for a table that %s', async (_name, result) => {
		// 第三欄在 `more` 沒給時求不出值：表說不出選到哪個結果，宣告的組合照樣不可能。
		const inputs = ['role', 'payment', { predicate: 'big' }]
		const rules = [RULES[0]!, { ...RULES[1]!, then: { result } }]
		const codes = async (condition: unknown, extra: Json = {}) => (await found([BIG, table({ inputs, rules, ...extra }), ...problem(condition)], {}, { base: REPLACED })).codes
		expect(await codes(PAID_GUEST)).toEqual([])
		expect(await codes(eq(int(1), int(2)))).toEqual([])
		expect(await codes(GUEST)).toEqual([code])
		expect(await codes(PAID_GUEST, { infeasible: undefined })).toEqual([code])
	})

	it('does not know it either when another outcome is replaced by it and the table does not compile', async () => {
		// 只給 `paid` 的表：換過來的那條路沒有更前面的失敗，照樣不知道宣告了什麼。
		const inputs = ['role', 'payment', 'extra']
		const wrong = await found([noun('extra', { type: 'boolean' }), table({ inputs, rules: RULES.slice(0, 1) }), ...problem(PAID_GUEST)], { extra: { type: 'text', maxLength: 5 } }, { base: REPLACED })
		expect(wrong.errors.length).toBeGreaterThan(0)
		expect(wrong.codes).toEqual(INCOMPLETE[code])
	})

	it.each([['only gives paid', false], ['also gives refused', true]])('leaves them out of an outcome the table gives, also when another column has no value, for a table that %s', async (_name, refuses) => {
		// `more` 超過 1 時 `sum` 求不出值，也正好是宣告不可能的；宣告只看 `large`。
		const given = { op: 'coalesce', args: [{ noun: 'more' }, int(0)] }
		const columns = rule('tmp:columns', { expression: { predicates: { large: { predicate: { op: 'gt', args: [given, int(1)] } } }, formulas: { sum: { type: { type: 'integer', min: '0', max: '2' }, expression: { op: 'add', args: [given, int(1)] } } } } })
		const rules = [{ key: 'low', when: { sum: '1' }, then: { result: 'paid' } }, { key: 'high', when: { sum: { gte: '2' } }, then: { result: refuses ? 'refused' : 'paid' } }]
		const more = (value: number) => all({ op: 'isPresent', args: [{ noun: 'more' }] }, eq({ noun: 'more' }, int(value)))
		const codes = async (condition: unknown, when: unknown) => (await found([columns, table({ inputs: [{ predicate: 'large' }, { formula: 'sum' }], rules, infeasible: [{ ...IMPOSSIBLE, when }] }), ...problem(condition, 'paid')])).codes
		expect(await codes(more(2), { large: true })).toEqual([])
		expect(await codes(more(0), { large: true })).toEqual([code])
		// 宣告自己的欄求不出值時，不算落在裡面：表只給 `paid` 時確定是它，不然表沒有答案。
		expect(await codes(more(2), { sum: { gte: '2' } })).toEqual(refuses ? INCOMPLETE[code] : [code])
	})

	it('does not doubt an outcome another Rule surely gives because of a table that does not compile', async () => {
		// 訪客一定被拒絕，不管看不懂的表給什麼、宣告了什麼。
		const member = rule('tmp:member', { anchors: [{ operationId: 'pay', kind: 'condition', outcome: 'refused', predicate: 'member' }], expression: { predicates: { member: { predicate: eq({ noun: 'role' }, word('member')) } } } })
		const { codes, errors } = await found([member, noun('extra', { type: 'boolean' }), table({ inputs: ['role', 'payment', 'extra'], rules: RULES.slice(0, 1) }), ...problem(PAID_GUEST, 'refused')], { extra: { type: 'text', maxLength: 5 } })
		expect(errors.length).toBeGreaterThan(0)
		expect(codes).toEqual([code])
	})

	it('does not ask about an output that has no answer only in a declared combination', async () => {
		const grading = rule('tmp:grading', { decisionTable: { key: 'grading', inputs: ['role', 'payment'], outputs: [{ key: 'grade', type: { type: 'enum', values: ['gold', 'basic'] } }], hitPolicy: 'unique', rules: [{ key: 'member', when: { role: 'member' }, then: { grade: 'gold' } }, { key: 'guest', when: { role: 'guest', payment: 'none' }, then: { grade: 'gold' } }] } })
		const basic = eq({ output: 'grading.grade' }, word('basic'))
		expect((await found([grading, table(), ...problem(basic)])).codes).toEqual([])
		expect((await found([grading, table({ infeasible: undefined }), ...problem(basic)])).codes).not.toEqual([])
	})
})

describe('which declarations count (D517)', () => {
	const problem = CHECKS[1]![2]

	it('counts the declarations for this operation only', async () => {
		const shared = (applies: string) => table({
			inputs: [{ operation: true }, 'role', 'payment'],
			rules: ['pay', 'refund'].flatMap(operation => RULES.map(item => ({ ...item, key: `${operation}${item.key === 'member' ? 'Member' : 'Guest'}`, when: { ...item.when, operation } }))),
			infeasible: [{ ...IMPOSSIBLE, when: { ...IMPOSSIBLE.when, operation: applies } }],
		}, ['pay', 'refund'])
		expect((await found([shared('pay'), ...problem(PAID_GUEST)])).codes).toEqual([])
		expect((await found([shared('refund'), ...problem(PAID_GUEST)])).codes).toEqual(['anchor.effect_breaks_invariant'])
		expect((await found([table({}, ['refund']), ...problem(PAID_GUEST)])).codes).toEqual(['anchor.effect_breaks_invariant'])
	})

	/** 逾時也要上膛；不能上膛時換成 `refused`（不是外部系統決定的）。 */
	const FALLBACK = REPLACED.map(item => (item as unknown as { alias: string }).alias !== 'tmp:pay' ? item : { ...item, data: { key: 'pay', title: 'pay', outcomes: OUTCOMES.map(outcome => outcome.key === 'timedOut' ? { ...outcome, events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'refused' }] } : outcome) } } as unknown as SemanticOperation)

	it('leaves them out of another outcome too when that one only replaces it', async () => {
		// 表不給 `refused`；逾時的事件不可用時才換成它。
		const codes = async (condition: unknown) => (await found([table({ rules: RULES.slice(0, 1) }), effect('tmp:a', { count: when(condition, int(0), int(1)) }, 'refused'), invariant({ op: 'gte', args: [{ noun: 'count' }, int(1)] }, 'refused')], {}, { base: FALLBACK })).codes
		expect(await codes(PAID_GUEST)).toEqual([])
		expect(await codes(GUEST)).toEqual(['anchor.effect_breaks_invariant'])
	})

	it('does not know what is left out of an outcome that only replaces it when the table does not compile', async () => {
		// 換成 `refused` 的輸入是逾時的輸入：不知道表宣告了什麼，就不知道哪些不可能。
		const wrong = await found([
			noun('extra', { type: 'boolean' }), table({ inputs: ['role', 'payment', 'extra'], rules: RULES.slice(0, 1) }), ...problem(PAID_GUEST, 'refused'),
		], { extra: { type: 'text', maxLength: 5 } }, { base: FALLBACK })
		expect(wrong.errors.length).toBeGreaterThan(0)
		expect(wrong.codes).toEqual(['anchor.invariant_proof_incomplete'])
	})

	it('counts the declarations of every table of the operation', async () => {
		const second = rule('tmp:second', {
			anchors: [{ operationId: 'pay', kind: 'condition' }],
			decisionTable: { key: 'second', inputs: ['role', 'payment'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'none', when: { payment: 'none' }, then: { result: 'paid' } }], infeasible: [{ when: { role: 'member', payment: 'done' }, why: [{ text: '會員也沒有。' }] }] },
		})
		expect((await found([table(), second, ...problem(DONE)])).codes).toEqual([])
		expect((await found([table(), ...problem(DONE)])).codes).toEqual(['anchor.effect_breaks_invariant'])
	})

	it('does not know what a table edited by hand declares, unless it declares nothing', async () => {
		const edited = async (patch: (table: Table) => void) => {
			const { codes, errors } = await found([table(), ...problem(PAID_GUEST)], {}, { patch })
			expect(errors.length).toBeGreaterThan(0)
			return codes
		}
		const unknown = ['anchor.invariant_proof_incomplete']
		expect(await edited((stored) => { stored.infeasible = {} })).toEqual(unknown)
		expect(await edited((stored) => { stored.infeasible = null })).toEqual(unknown)
		expect(await edited((stored) => { stored.hitPolicy = 'nope' })).toEqual(unknown)
		expect(await edited((stored) => { stored.hitPolicy = 'nope'; stored.infeasible = [] })).toEqual(['anchor.effect_breaks_invariant'])
	})

	it('does not know what a table that is too large to analyze declares', async () => {
		const pick = randomOf(3)
		const keys = ['x0', 'x1', 'x2', 'x3', 'x4', 'x5', 'x6']
		const between = () => {
			const from = pick(99)
			return { gte: String(from), lte: String(from + pick(99 - from)) }
		}
		const large = (extra: Json) => table({ inputs: [...keys, 'role', 'payment'], rules: Array.from({ length: 150 }, (_, index) => ({ key: `r${index}`, when: Object.fromEntries(keys.map(key => [key, between()])), then: { result: index % 2 ? 'paid' : 'refused' } })), ...extra })
		const nouns = keys.map(key => noun(key, { type: 'integer', min: '0', max: '99' }))
		const declared = await found([...nouns, large({}), ...problem(PAID_GUEST)])
		expect(declared.list.map(item => item.code)).toContain('decision_table.check_incomplete')
		expect(declared.codes).toEqual(['anchor.invariant_proof_incomplete'])
		expect((await found([...nouns, large({ infeasible: undefined }), ...problem(PAID_GUEST)])).codes).toEqual(['anchor.effect_breaks_invariant'])
	}, 60_000)

	it('still treats inputs outside the declarations as possible when another column has no value', async () => {
		// `more` 沒給時第三欄求不出值；宣告的組合不看它，照樣不可能。訪客沒付款時照樣可能。
		const big = rule('tmp:big', { expression: { predicates: { big: { predicate: { op: 'gt', args: [{ noun: 'more' }, int(3)] } } } } })
		const wide = table({ inputs: ['role', 'payment', { predicate: 'big' }] })
		const lacking = (condition: unknown) => all(condition, { op: 'not', args: [{ op: 'isPresent', args: [{ noun: 'more' }] }] })
		expect((await found([big, wide, ...problem(lacking(PAID_GUEST))])).codes).toEqual([])
		expect((await found([big, wide, ...problem(lacking(GUEST))])).codes).toEqual(['anchor.effect_breaks_invariant'])
		// 宣告的組合看它時，求不出值就不在裡面。
		const narrow = table({ inputs: ['role', 'payment', { predicate: 'big' }], infeasible: [{ ...IMPOSSIBLE, when: { ...IMPOSSIBLE.when, big: true } }] })
		expect((await found([big, narrow, ...problem(lacking(PAID_GUEST))])).codes).toEqual(['anchor.effect_breaks_invariant'])
	})

	it('does not count a declaration that reads an output with no answer', async () => {
		// 上游的表沒有寫「已付款的訪客」是哪一級，輸出沒有答案，所以不在宣告的組合裡，即使組合寫了每一級。
		const grading = (rules: readonly unknown[]) => rule('tmp:grading', { decisionTable: { key: 'grading', inputs: ['role', 'payment'], outputs: [{ key: 'grade', type: { type: 'enum', values: ['gold', 'basic'] } }], hitPolicy: 'unique', rules } })
		const known = [{ key: 'member', when: { role: 'member' }, then: { grade: 'gold' } }, { key: 'guest', when: { role: 'guest', payment: 'none' }, then: { grade: 'basic' } }]
		const wide = table({ inputs: ['role', 'payment', { output: 'grading.grade' }], infeasible: [{ ...IMPOSSIBLE, when: { ...IMPOSSIBLE.when, 'grading.grade': ['gold', 'basic'] } }] })
		expect((await found([grading(known), wide, ...problem(PAID_GUEST)])).codes).toEqual(['anchor.effect_breaks_invariant'])
		expect((await found([grading([...known, { key: 'odd', when: { role: 'guest', payment: 'done' }, then: { grade: 'basic' } }]), wide, ...problem(PAID_GUEST)])).codes).toEqual([])
	})

	it('agrees with an examples row: one that times out in a declared combination conflicts with the declaration', async () => {
		const row = (payment: string): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '逾時', when: ['跑 {{ref:pay}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:table'], examples: { inputs: ['role', 'payment'], expects: [{ outcome: true }], rows: [{ source: 'requirement', values: { role: 'guest', payment }, expect: { outcome: 'timedOut' } }] } } } as unknown as SemanticOperation)
		const reported = async (payment: string) => (await found([table(), row(payment)])).list.map(item => item.code)
		expect(await reported('done')).toContain('example.infeasible')
		expect(await reported('none')).not.toContain('example.infeasible')
	})

	it('has nothing to check when every combination is declared infeasible', async () => {
		const none = await found([table({ rules: [], infeasible: [{ when: {}, why: [{ text: '都不可能。' }] }] }), ...problem(GUEST)])
		expect(none.codes.filter(item => item !== 'anchor.invariant_vacuous')).toEqual([])
	})
})

describe('compared with every input counted one by one (D517)', () => {
	type Input = Readonly<{ role: string; payment: string; more?: number }>
	const INPUTS: readonly Input[] = ['guest', 'member'].flatMap(role => ['none', 'done'].flatMap(payment => [undefined, 0, 1, 2].map(more => ({ role, payment, ...(more === undefined ? {} : { more }) }))))
	type Box = Readonly<{ role?: string; payment?: string; big?: boolean }>
	const some = {
		box: (pick: (size: number) => number): Box => ({ ...(pick(2) ? { role: ['guest', 'member'][pick(2)]! } : {}), ...(pick(2) ? { payment: ['none', 'done'][pick(2)]! } : {}), ...(pick(2) ? { big: pick(2) === 1 } : {}) }),
		problem: (pick: (size: number) => number) => ({ role: [undefined, 'guest', 'member'][pick(3)], payment: [undefined, 'none', 'done'][pick(3)], given: [undefined, true, false][pick(3)] }),
	}
	/** 宣告的組合自己的欄都有值、而且都相同；`big` 是 `more > 0`，沒有給時沒有值。 */
	const inBox = (box: Box, input: Input) => (box.role === undefined || box.role === input.role) && (box.payment === undefined || box.payment === input.payment) && (box.big === undefined || (input.more !== undefined && box.big === input.more > 0))

	// 後兩部分的 `paid` 在事件不可用時換成逾時：宣告以外的輸入本來就可能逾時，所以答案相同。
	it.each([1, 2, 3, 4, 5, 7])('reports the invariant exactly when some possible input breaks it (part %i)', async (part) => {
		const seen = { broken: 0, holds: 0 }
		for (let seed = part * 1000; seed < part * 1000 + 10; seed++) {
			const pick = randomOf(seed)
			const boxes = Array.from({ length: 1 + pick(2) }, () => some.box(pick))
			const wrong = some.problem(pick)
			const breaks = INPUTS.some(input => (wrong.role ?? input.role) === input.role && (wrong.payment ?? input.payment) === input.payment && (wrong.given ?? (input.more !== undefined)) === (input.more !== undefined) && !boxes.some(box => inBox(box, input)))
			const given = { op: 'isPresent', args: [{ noun: 'more' }] }
			const condition = all(eq(int(1), int(1)), ...(wrong.role ? [eq({ noun: 'role' }, word(wrong.role))] : []), ...(wrong.payment ? [eq({ noun: 'payment' }, word(wrong.payment))] : []), ...(wrong.given === undefined ? [] : [wrong.given ? given : { op: 'not', args: [given] }]))
			const { codes, errors } = await found([
				rule('tmp:big', { expression: { predicates: { big: { predicate: { op: 'gt', args: [{ noun: 'more' }, int(0)] } } } } }),
				table({ inputs: ['role', 'payment', { predicate: 'big' }], infeasible: boxes.map(when => ({ when, why: [{ text: '不可能。' }] })), ...(part > 4 && seed % 2 === 0 ? { rules: RULES.map(item => ({ ...item, then: { result: 'paid' } })) } : {}) }),
				...CHECKS[1]![2](condition),
			], {}, part > 4 ? { base: REPLACED } : {})
			const about = JSON.stringify({ seed, boxes, wrong, errors })
			expect(codes.filter(code => code !== 'anchor.invariant_vacuous'), about).toEqual(breaks ? ['anchor.effect_breaks_invariant'] : [])
			seen[breaks ? 'broken' : 'holds']++
		}
		expect(Math.min(seen.broken, seen.holds)).toBeGreaterThan(1)
	}, 60_000)

	it.each([1, 2, 3])('does the same for the outcome the table gives, when a column no declaration has to read has no value (part %i)', async (part) => {
		// `sum` 是 `more + 1`，超過 2 時求不出值；`more` 是 2 的代表 2 以上。表對每一組輸入都給 `paid`。
		const seen = { broken: 0, holds: 0, unread: 0 }
		const sumOf = (input: Input) => input.more === undefined || input.more > 1 ? undefined : input.more + 1
		for (let seed = part * 1000 + 500; seed < part * 1000 + 512; seed++) {
			const pick = randomOf(seed)
			const boxes = Array.from({ length: 1 + pick(2) }, () => ({ ...some.box(pick), ...(pick(3) ? {} : { sum: 1 + pick(2) }) }))
			const wrong = { ...some.problem(pick), more: [undefined, 0, 1, 2][pick(4)] }
			const declared = (input: Input) => boxes.some(box => inBox(box, input) && (box.sum === undefined || box.sum === sumOf(input)))
			const chosen = INPUTS.filter(input => (wrong.role ?? input.role) === input.role && (wrong.payment ?? input.payment) === input.payment && (wrong.more ?? input.more) === input.more)
			const breaks = chosen.some(input => !declared(input))
			if (chosen.some(input => declared(input) && sumOf(input) === undefined)) seen.unread++
			const condition = all(eq(int(1), int(1)), ...(wrong.role ? [eq({ noun: 'role' }, word(wrong.role))] : []), ...(wrong.payment ? [eq({ noun: 'payment' }, word(wrong.payment))] : []), ...(wrong.more === undefined ? [] : [{ op: 'isPresent', args: [{ noun: 'more' }] }, wrong.more < 2 ? eq({ noun: 'more' }, int(wrong.more)) : { op: 'gte', args: [{ noun: 'more' }, int(2)] }]))
			const { codes, errors } = await found([
				rule('tmp:big', { expression: { predicates: { big: { predicate: { op: 'gt', args: [{ noun: 'more' }, int(0)] } } }, formulas: { sum: { type: { type: 'integer', min: '0', max: '2' }, expression: { op: 'add', args: [{ noun: 'more' }, int(1)] } } } } }),
				table({ inputs: ['role', 'payment', { predicate: 'big' }, { formula: 'sum' }], rules: [{ key: 'any', when: {}, then: { result: 'paid' } }], infeasible: boxes.map(({ sum, ...box }) => ({ when: { ...box, ...(sum === undefined ? {} : { sum: String(sum) }) }, why: [{ text: '不可能。' }] })) }),
				...CHECKS[1]![2](condition, 'paid'),
			])
			expect(codes.filter(code => code !== 'anchor.invariant_vacuous'), JSON.stringify({ seed, boxes, wrong, errors })).toEqual(breaks ? ['anchor.effect_breaks_invariant'] : [])
			seen[breaks ? 'broken' : 'holds']++
		}
		expect(Math.min(seen.broken, seen.holds, seen.unread)).toBeGreaterThan(0)
	}, 60_000)
})
