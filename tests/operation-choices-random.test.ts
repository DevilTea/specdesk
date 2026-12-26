import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { checkChoice, choiceSubjects } from '../src/platform/semantic/choice-checks'
import { clearClaimWorlds } from '../src/platform/semantic/claim-job'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { checkOperationInvariant, invariantSubject } from '../src/platform/semantic/operation-conclusions'
import { checkOutcomeSelection } from '../src/platform/semantic/outcome-selection'
import { expressionWorkspace, indexOf, write } from './support/expressions'

// 和逐一列舉的參考答案對照（11 §7.4〔共識：D524〕）：隨機的條件、`choice` 和 invariant，輸入和挑法都少到可以全部試過。前提常常加上很少輸入碰得到的條件，抽樣就遮不住證錯。
// - 說「每次都挑得到」時，選到結果的每一組輸入真的都有符合限制的值；說「挑不到」時，那組輸入真的選到結果、而且一個值都不收。
// - 挑的值有整數和一位小數兩種，限制也拿算出來的小數（整數乘小數、小數乘小數）和它比：另一邊不一定寫得成挑的值的型別。
// - 選不選得到一個結果（D531）只看條件：真的沒有輸入選得到才說選不到，和挑不挑得到無關。
// - invariant 說已證明時，每一種挑法都成立；說有反例時真的有。
// 預設跑 `CASES` 題；要多跑時設 `CHOICE_RANDOM_CASES`、`CHOICE_RANDOM_SEED`。

const CASES = Number(process.env.CHOICE_RANDOM_CASES ?? 20)
const SEED = Number(process.env.CHOICE_RANDOM_SEED ?? 1)

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearNameCache()
	clearClaimWorlds()
})

type Row = Readonly<{ id: number; on: boolean }>
type Values = Readonly<{ items: readonly Row[]; amount: number; rate: number; pick: number; kept: number }>
/** 一個條件：存放的寫法，和參考答案怎麼算。 */
type Condition = Readonly<{ node: unknown; holds: (values: Values) => boolean }>
type Random = (below: number) => number

function randomOf(seed: number): Random {
	let state = seed >>> 0
	return (below) => {
		state = (state + 0x6D2B79F5) >>> 0
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
		return ((mixed ^ (mixed >>> 14)) >>> 0) % below
	}
}

const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const decimal = (value: number) => ({ literal: { type: 'decimal', value: String(value) } })
const OPERATORS: Readonly<Record<string, (left: number, right: number) => boolean>> = { eq: (a, b) => a === b, neq: (a, b) => a !== b, lt: (a, b) => a < b, lte: (a, b) => a <= b, gt: (a, b) => a > b, gte: (a, b) => a >= b }
const operatorOf = (random: Random) => Object.entries(OPERATORS)[random(6)]!
const compared = (random: Random, left: unknown, right: unknown, a: (values: Values) => number, b: (values: Values) => number): Condition => {
	const [op, test] = operatorOf(random)
	return { node: { op, args: [left, right] }, holds: values => test(a(values), b(values)) }
}

/** 讀到挑的值的條件。 */
function onPick(random: Random): Condition {
	const pick = { noun: 'pick' }
	switch (random(7)) {
		case 6: {
			// 一位小數乘一位小數是兩位，多半寫不進一位小數的型別；每一個都在範圍裡，才只有小數位數不合。
			const factor = [undefined, 0.7, 0.9, 1.1][random(4)]
			const node = { op: 'mul', args: [{ noun: 'rate' }, factor === undefined ? { noun: 'rate' } : decimal(factor)] }
			const value = ({ rate }: Values) => Math.round(rate * (factor ?? rate) * 100) / 100
			return random(4) === 0 ? compared(random, pick, node, values => values.pick, value) : { node: { op: 'eq', args: [pick, node] }, holds: values => values.pick === value(values) }
		}
		case 5: {
			// 乘出來的值常常寫不成挑的值的型別；多半是等於，才會拿它當候選。
			const factor = [0.25, 0.5, 0.75, 1, 1.5, 2.5][random(6)]!
			const more = random(2)
			const node = { op: 'add', args: [{ op: 'mul', args: [{ noun: 'amount' }, decimal(factor)] }, int(more)] }
			const value = (values: Values) => values.amount * factor + more
			return random(4) === 0 ? compared(random, pick, node, values => values.pick, value) : { node: { op: 'eq', args: [pick, node] }, holds: values => values.pick === value(values) }
		}
		case 0: {
			const on = random(2) === 0
			const same = { op: 'eq', args: [{ field: 'id', of: 'i' }, pick] }
			const node = on ? { op: 'all', args: [same, { op: 'eq', args: [{ field: 'on', of: 'i' }, { literal: { type: 'boolean', value: true } }] }] } : same
			return { node: { op: 'exists', list: 'items', as: 'i', holds: node }, holds: values => values.items.some(item => item.id === values.pick && (!on || item.on)) }
		}
		case 1: {
			const [op, test] = operatorOf(random)
			return { node: { op: 'forall', list: 'items', as: 'i', holds: { op, args: [pick, { field: 'id', of: 'i' }] } }, holds: values => values.items.every(item => test(values.pick, item.id)) }
		}
		case 2: {
			const more = random(3)
			return compared(random, pick, { op: 'add', args: [{ noun: 'amount' }, int(more)] }, values => values.pick, values => values.amount + more)
		}
		case 3: return compared(random, pick, { op: 'count', list: 'items' }, values => values.pick, values => values.items.length)
		default: {
			const value = random(5)
			return compared(random, pick, int(value), values => values.pick, () => value)
		}
	}
}

/** 只讀輸入的條件；`rare` 是很少輸入碰得到的。 */
function onInputs(random: Random, rare = false): Condition {
	if (rare) {
		const id = 1 + random(3)
		return { node: { op: 'all', args: [{ op: 'eq', args: [{ op: 'count', list: 'items' }, int(2)] }, { op: 'eq', args: [{ noun: 'amount' }, int(2)] }, { op: 'exists', list: 'items', as: 'r', holds: { op: 'eq', args: [{ field: 'id', of: 'r' }, int(id)] } }] }, holds: values => values.items.length === 2 && values.amount === 2 && values.items.some(item => item.id === id) }
	}
	if (random(2) === 0) {
		const value = random(3)
		return compared(random, { noun: 'amount' }, int(value), values => values.amount, () => value)
	}
	const value = random(3)
	return compared(random, { op: 'count', list: 'items' }, int(value), values => values.items.length, () => value)
}

function joined(random: Random, left: Condition, right: Condition): Condition {
	switch (random(4)) {
		case 0: return { node: { op: 'any', args: [left.node, right.node] }, holds: values => left.holds(values) || right.holds(values) }
		case 1: return { node: { op: 'all', args: [left.node, { op: 'not', args: [right.node] }] }, holds: values => left.holds(values) && !right.holds(values) }
		default: return { node: { op: 'all', args: [left.node, right.node] }, holds: values => left.holds(values) && right.holds(values) }
	}
}

const IDS = [1, 2, 3, 4]
const RATES = [0.8, 0.9, 1, 1.1, 1.2]
/** 挑的值的型別和每一個值。 */
const PICKED = [
	{ type: { type: 'integer', min: '1', max: '4' }, kept: { type: 'integer', min: '0', max: '9' }, values: IDS },
	{ type: { type: 'decimal', scale: 1, min: '0.5', max: '1.5' }, kept: { type: 'decimal', scale: 1, min: '0', max: '9' }, values: Array.from({ length: 11 }, (_, at) => (5 + at) / 10) },
] as const
/** 最多幾筆的每一份清單（筆的順序不影響這裡的條件）。 */
const listsOf = (most: number): readonly (readonly Row[])[] => IDS.reduce<readonly (readonly Row[])[]>((lists, id) => lists.flatMap(list => list.length === most ? [list] : [list, [...list, { id, on: true }], [...list, { id, on: false }]]), [[]])

const noun = (key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', data: { key, title: key, definition: `${key}。`, type } } as unknown as SemanticOperation)
const rule = (key: string, anchor: object, expression: object): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${key}`, data: { parent: 'tmp:f', statement: `${key}。`, anchors: [{ operationId: 'go', ...anchor }], expression } } as unknown as SemanticOperation)
const predicated = (key: string, kind: string, outcome: string, predicate: unknown) => rule(key, { kind, outcome, predicate: key }, { predicates: { [key]: { predicate } } })

/** 一題：`fresh` 時挑的值是加進 `items` 的新識別值，不問 invariant。 */
function caseOf(random: Random) {
	const fresh = random(4) === 0
	const picked = PICKED[fresh ? 0 : random(2)]!
	const condition = joined(random, onInputs(random), onInputs(random, random(2) === 0))
	const limit = random(2) === 0 ? onPick(random) : joined(random, onPick(random), random(2) === 0 ? onPick(random) : onInputs(random))
	const more = random(2)
	const after: Condition = compared(random, { noun: 'kept' }, random(2) === 0 ? { noun: 'amount' } : int(random(5)), values => values.kept, values => values.amount)
	const operations: SemanticOperation[] = [
		noun('items', { type: 'list', identity: 'id', maxItems: fresh ? 3 : 2, fields: [{ key: 'id', type: { type: 'integer', min: '1', max: '4' } }, { key: 'on', type: { type: 'boolean' } }] }),
		noun('amount', { type: 'integer', min: '0', max: '2' }),
		noun('rate', { type: 'decimal', scale: 1, min: '0.8', max: '1.2' }),
		noun('pick', picked.type),
		noun('kept', picked.kept),
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
		{ op: 'create', kind: 'operation', alias: 'tmp:go', data: { key: 'go', title: 'go', params: ['amount'], outcomes: [{ key: 'full', code: 'FULL', title: 'full', kind: 'failure' }, { key: 'done', code: 'DONE', title: 'done', kind: 'success', changes: [fresh ? 'items' : 'kept'], choices: [{ noun: 'pick', ...(fresh ? { fresh: true } : {}) }] }] } } as unknown as SemanticOperation,
		predicated('allowed', 'condition', 'full', condition.node),
		predicated('limit', 'choice', 'done', limit.node),
		rule('sets', { kind: 'effect', outcome: 'done' }, { effects: [{ outcome: 'done', set: fresh ? { items: { edit: { add: [{ record: { id: { noun: 'pick' }, on: { literal: { type: 'boolean', value: true } } } }] } } } : { kept: { op: 'add', args: [{ noun: 'pick' }, int(more)] } } }] }),
	]
	return { fresh, values: picked.values, condition, limit, more, operations, after }
}

describe('picked values against every input and every pick', () => {
	it(`agrees on ${CASES} random operations`, async () => {
		const counts: Record<string, number> = {}
		const tally = (key: string) => counts[key] = (counts[key] ?? 0) + 1
		for (let number = 0; number < CASES; number += 1) {
			const random = randomOf(SEED * 100_003 + number)
			const question = caseOf(random)
			const constant = (question.after.node as { args: { literal?: { value: string } }[] }).args[1]!.literal?.value
			const [op] = [(question.after.node as { op: string }).op]
			const after = (values: Values) => OPERATORS[op]!(values.kept, constant === undefined ? values.amount : Number(constant))
			const { engine } = await expressionWorkspace(cleanup)
			const { aliases } = await write(engine, [...question.operations, ...(question.fresh ? [] : [predicated('after', 'invariant', 'done', question.after.node)])])
			const index = await indexOf(engine)
			const world = indexWorld(index)
			const lifecycles = indexLifecycleResolver(index)
			const lists = listsOf(question.fresh ? 3 : 2)
			const selected = lists.flatMap(items => [0, 1, 2].flatMap(amount => RATES.map(rate => ({ items, amount, rate, pick: 0, kept: 0 })))).filter(values => question.condition.holds(values))
			const picks = (values: Values) => question.values.filter(pick => question.limit.holds({ ...values, pick }) && (!question.fresh || values.items.every(item => item.id !== pick)))
			const { verdict } = await checkChoice(world, choiceSubjects(world, aliases['tmp:go']!)[0]!, lifecycles)
			const shown = JSON.stringify({ number, operations: question.operations.slice(2), verdict })
			tally(`choice ${verdict.status}`)
			if (verdict.status === 'proved' || verdict.status === 'vacuous') expect(selected.filter(values => picks(values).length === 0), shown).toEqual([])
			if (verdict.status === 'vacuous') expect(selected, shown).toEqual([])
			if (verdict.status === 'counterexample') expect(selected.some(values => picks(values).length === 0), shown).toBe(true)
			// 有範圍的整數、有上限的清單：一定要有答案。
			if (selected.some(values => picks(values).length === 0)) expect(['counterexample', 'incomplete'], shown).toContain(verdict.status)
			const every = lists.length * 3 * RATES.length
			const reachable = [every - selected.length, selected.length]
			for (const [at, item] of (await checkOutcomeSelection(world, { operation: aliases['tmp:go']! }, lifecycles)).outcomes.entries()) {
				tally(`selection ${item.status}`)
				// 條件都很小，一定要有答案。
				expect(item.status, `${shown} ${at}`).toBe(reachable[at] === 0 ? 'never' : 'selectable')
			}
			if (question.fresh) continue
			const claimed = (await checkOperationInvariant(world, invariantSubject(world, aliases['tmp:after']!, 0)!, lifecycles)).verdict
			tally(`invariant ${claimed.status}`)
			const broken = selected.some(values => picks(values).some(pick => !after({ ...values, kept: pick + question.more })
				&& Array.from({ length: 10 }, (_, kept) => kept).some(kept => after({ ...values, kept }))))
			if (claimed.status === 'proved') {
				expect(broken, `${shown} ${JSON.stringify(question.after.node)}`).toBe(false)
				// 限制讓一些輸入挑不到時，已證明的主張不能只靠排除它們：什麼值都可以時也要成立。
				if (selected.some(values => picks(values).length === 0)) expect(selected.some(values => question.values.some(pick => !after({ ...values, kept: pick + question.more }) && Array.from({ length: 10 }, (_, kept) => kept).some(kept => after({ ...values, kept })))), shown).toBe(false)
			}
			if (claimed.status === 'counterexample') expect(broken, `${shown} ${JSON.stringify(question.after.node)}`).toBe(true)
		}
		// 每一種結論都真的碰到，才算有對照。
		expect(counts['choice proved'] ?? 0).toBeGreaterThan(CASES / 10)
		expect(counts['choice counterexample'] ?? 0).toBeGreaterThan(CASES / 10)
		expect(counts['selection never'] ?? 0).toBeGreaterThan(0)
		if (process.env.CHOICE_RANDOM_CASES) process.stderr.write(`${JSON.stringify(counts)}\n`)
	}, 30_000 + CASES * 2_000)
})
