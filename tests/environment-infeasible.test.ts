import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearNameCache } from '../src/platform/semantic/names'
import { expressionWorkspace, revisionOf, validate, write } from './support/expressions'

// 驗收依據：11 §7.4〔共識：D517〕（補充 D463、D464 (2)）。檢查 `source: "environment"` 的結果時，前提加上這個操作的決策表沒有宣告為不可能的組合：
// (1) 四種檢查都算：兩個 `effect` 的比對、`effect` 之後的 invariant、讀到沒有給的值、操作後的值合不合型別（D519）；和例子列一致（那種列是 `example.infeasible`）。
// (2) 表的其他列（給別的結果、缺口、互相矛盾）不影響它發不發生；只適用別的操作的宣告、別的操作的表也不影響。
// (3) 宣告的組合讀到的值求不出時，不算落在裡面；看不懂的表宣告了什麼不知道，不報反例，也不說證明了。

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
/** `later` 是寫好之後再改的名詞：key → 新的型別。 */
async function found(rules: readonly SemanticOperation[], later: Json = {}) {
	const { engine } = await expressionWorkspace(cleanup)
	// 沒有值的欄位（`infeasible: undefined`）不寫。
	const { aliases } = await write(engine, JSON.parse(JSON.stringify([...BASE, ...rules])) as SemanticOperation[])
	for (const [key, type] of Object.entries(later)) {
		const id = aliases[`tmp:${key}`]!
		await write(engine, [{ op: 'update', id, data: { key, title: key, definition: `${key}。`, type } } as unknown as SemanticOperation], { [id]: await revisionOf(engine, 'noun', id) })
	}
	const list = await validate(engine)
	return { codes: list.filter(item => CODES.includes(item.code)).map(item => item.code), errors: list.filter(item => item.level === 'error').map(item => `${item.code} ${item.message}`), list }
}

/** 只在 `condition` 成立時有問題的內容，四種檢查各一種。 */
const CHECKS: readonly (readonly [string, string, (condition: unknown) => readonly SemanticOperation[]])[] = [
	['two effects', 'effect.conflict', condition => [effect('tmp:a', { count: int(1) }), effect('tmp:b', { count: when(condition, int(2), int(1)) })]],
	['an invariant', 'anchor.effect_breaks_invariant', condition => [effect('tmp:a', { count: when(condition, int(0), int(1)) }), invariant({ op: 'gte', args: [{ noun: 'count' }, int(1)] })]],
	['a value that is not given', 'effect.value_absent', condition => [effect('tmp:a', { count: when(condition, { noun: 'more' }, int(1)) })]],
	['a value out of range', 'effect.result_out_of_range', condition => [effect('tmp:a', { count: when(condition, { op: 'add', args: [{ noun: 'count' }, int(1)] }, int(1)) })]],
]

/** 同一種檢查沒有完成時的診斷；讀到沒有給的值只看合成確定的部分，和其他結果一樣不另外報。 */
const INCOMPLETE: Readonly<Record<string, readonly string[]>> = {
	'effect.conflict': ['effect.conflict_check_incomplete'], 'anchor.effect_breaks_invariant': ['anchor.invariant_proof_incomplete'],
	'effect.value_absent': [], 'effect.result_out_of_range': ['effect.result_check_incomplete'],
}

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
	type Box = Readonly<{ role?: string; payment?: string; big?: boolean }>
	const some = {
		box: (pick: (size: number) => number): Box => ({ ...(pick(2) ? { role: ['guest', 'member'][pick(2)]! } : {}), ...(pick(2) ? { payment: ['none', 'done'][pick(2)]! } : {}), ...(pick(2) ? { big: pick(2) === 1 } : {}) }),
		problem: (pick: (size: number) => number) => ({ role: [undefined, 'guest', 'member'][pick(3)], payment: [undefined, 'none', 'done'][pick(3)], given: [undefined, true, false][pick(3)] }),
	}
	/** 宣告的組合自己的欄都有值、而且都相同；`big` 是 `more > 0`，沒有給時沒有值。 */
	const inBox = (box: Box, input: Input) => (box.role === undefined || box.role === input.role) && (box.payment === undefined || box.payment === input.payment) && (box.big === undefined || (input.more !== undefined && box.big === input.more > 0))

	it.each([1, 2, 3, 4])('reports the invariant exactly when some possible input breaks it (part %i)', async (part) => {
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
				table({ inputs: ['role', 'payment', { predicate: 'big' }], infeasible: boxes.map(when => ({ when, why: [{ text: '不可能。' }] })) }),
				...CHECKS[1]![2](condition),
			])
			const about = JSON.stringify({ seed, boxes, wrong, errors })
			expect(codes.filter(code => code !== 'anchor.invariant_vacuous'), about).toEqual(breaks ? ['anchor.effect_breaks_invariant'] : [])
			seen[breaks ? 'broken' : 'holds']++
		}
		expect(Math.min(seen.broken, seen.holds)).toBeGreaterThan(1)
	}, 60_000)
})
