import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { ValidationDiagnostic } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { checkOperationInvariant, invariantSubject, outcomePremise, type ConclusionVerdict } from '../src/platform/semantic/operation-conclusions'
import { expressionWorkspace, indexOf, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 操作有好幾個 `success` 時的 invariant（specdesk#347 的缺口 34、39）。驗收依據是 11 §7.4「給結果的表沒有答案的輸入」〔D463 (3)、D489 (2)、D495 (1)〕：
// - 決策表決定得出是哪個 `success` 時，檢查和只有一個 `success` 時一樣；不看別的條件和 invariant 讀什麼（清單、相乘是證明層做不完的）。
// - 沒有表決定、好幾張表決定不同的、表有缺口或互相矛盾，而且那些輸入會發生時，沒有反例是檢查沒有完成，不是證明，也不是抽樣通過。
// 最後一組用窮舉核對：不確定是哪個結果的輸入，一定列在前提求不出的部分裡。

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const int = (value: string) => ({ literal: { type: 'integer', value } })
const is = (key: string, value: boolean) => ({ op: 'eq', args: [{ noun: key }, { literal: { type: 'boolean', value } }] })
const atLeast = (key: string, value: string) => ({ op: 'gte', args: [{ noun: key }, int(value)] })
const small = { type: 'integer', min: '0', max: '99' }
const noun = (key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: `${key}。`, type } } as SemanticOperation)
const rule = (key: string, data: Readonly<Record<string, unknown>>): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${key}`, data: { parent: 'tmp:f', statement: `${key}。`, ...data } } as SemanticOperation)
const outcome = (key: string, kind: 'success' | 'failure', extra: Readonly<Record<string, unknown>> = {}) => ({ key, code: key.toUpperCase(), title: key, kind, ...extra })
const operation = (outcomes: readonly unknown[], key = 'resolve'): SemanticOperation => ({ op: 'create', kind: 'operation', alias: `tmp:${key}`, data: { key, title: key, outcomes } } as SemanticOperation)

/** 處理一個衝突：`last` 是不是最後一個；`log` 是操作紀錄。 */
const BASE: readonly SemanticOperation[] = [
	noun('last', { type: 'boolean' }), noun('ready', { type: 'boolean' }), noun('left', small), noun('size', small),
	noun('log', { type: 'list', fields: [{ key: 'left', title: 'left', type: small }] }),
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '衝突', summary: '處理衝突。' } } as SemanticOperation,
]
const REFUSED = outcome('refused', 'failure')
const RESOLVED = outcome('resolved', 'success', { changes: ['left', 'log'] })
const FINISHED = outcome('finished', 'success', { changes: ['left', 'log'] })
const RESOLVE = operation([REFUSED, RESOLVED, FINISHED])

type Row = readonly [when: Readonly<Record<string, unknown>>, result: string]
/** 錨在操作上、決定結果的表。 */
const decides = (key: string, inputs: readonly unknown[], rows: readonly Row[], on: Readonly<Record<string, unknown>> = {}, more: Readonly<Record<string, unknown>> = {}) => rule(key, { anchors: [{ operationId: 'resolve', kind: 'condition' }], ...on, decisionTable: { key, inputs, outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: rows.map(([when, result], at) => ({ key: `r${at}`, when, then: { result } })), ...more } })
const BY_LAST = decides('byLast', ['last'], [[{ last: true }, 'finished'], [{ last: false }, 'resolved']])
/** `predicate` 不成立時是 refused。 */
const requires = (key: string, predicate: unknown) => rule(key, { anchors: [{ operationId: 'resolve', kind: 'condition', outcome: 'refused', predicate: key }], expression: { predicates: { [key]: { predicate } } } })
/** 結果把 `left` 設成 `value`，並且留一筆紀錄。 */
const sets = (target: string, value: string) => rule(`${target}Effect`, { anchors: [{ operationId: 'resolve', kind: 'effect', outcome: target }], expression: { effects: [{ outcome: target, set: { left: int(value), log: { edit: { add: [{ record: { left: int(value) } }] } } } }] } })
/** 燈：off -turnOn-> on -turnOff-> off。 */
const LAMP = { op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never) } as SemanticOperation
const EFFECTS = [sets('resolved', '7'), sets('finished', '0')]
const holdsAfter = (target: string, predicate: unknown) => rule('kept', { anchors: [{ operationId: 'resolve', kind: 'invariant', outcome: target, predicate: 'kept' }], expression: { predicates: { kept: { predicate } } } })

/** 每一筆紀錄的 `left` 都不超過 50。 */
const LOG_SMALL = { op: 'forall', list: 'log', holds: { op: 'lte', args: [{ field: 'left' }, int('50')] } }
/** 相乘的條件：證明層證不出和它有關的事。 */
const NONLINEAR = { op: 'gte', args: [{ op: 'mul', args: [{ noun: 'size' }, { noun: 'left' }] }, int('10')] }

async function workspace(extra: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	return { engine, ids: (await write(engine, [...BASE, ...extra])).aliases }
}

async function verdictOf(...extra: readonly SemanticOperation[]): Promise<ConclusionVerdict> {
	const { engine, ids } = await workspace(extra)
	const index = await indexOf(engine)
	const world = indexWorld(index)
	return (await checkOperationInvariant(world, invariantSubject(world, ids['tmp:kept']!, 0)!, indexLifecycleResolver(index))).verdict
}

const reasonOf = (verdict: ConclusionVerdict) => 'reason' in verdict ? verdict.reason : verdict.status
const codesOf = (list: readonly ValidationDiagnostic[]) => list.map(item => item.code).filter(code => /^anchor\.(?:invariant_(?!examples)|effect)|^operation\./u.test(code))

describe('a decision table that decides between the success outcomes', () => {
	it('lets the invariant be checked whatever it reads', async () => {
		for (const target of ['resolved', 'finished']) {
			expect(await verdictOf(RESOLVE, BY_LAST, ...EFFECTS, holdsAfter(target, LOG_SMALL))).toMatchObject({ status: 'sampled', bounded: { size: expect.any(Number) as number } })
			expect(await verdictOf(RESOLVE, BY_LAST, ...EFFECTS, holdsAfter(target, { op: 'gte', args: [{ op: 'count', list: 'log' }, int('0')] }))).toEqual({ status: 'proved' })
		}
	})

	it('lets the invariant be checked whatever the other conditions read', async () => {
		expect(await verdictOf(RESOLVE, BY_LAST, requires('enough', NONLINEAR), ...EFFECTS, holdsAfter('resolved', atLeast('left', '1')))).toEqual({ status: 'proved' })
		expect(await verdictOf(RESOLVE, BY_LAST, requires('allSmall', LOG_SMALL), ...EFFECTS, holdsAfter('resolved', atLeast('left', '1')))).toEqual({ status: 'proved' })
	})

	it('reports nothing on the operation or the invariant', async () => {
		const { engine } = await workspace([RESOLVE, BY_LAST, requires('isReady', is('ready', true)), ...EFFECTS, holdsAfter('finished', LOG_SMALL)])
		expect(codesOf(await validate(engine))).toEqual([])
	})

	it('decides with a condition as a column, and with a table several operations share', async () => {
		const byPredicate = decides('byPredicate', [{ predicate: 'allSmall' }], [[{ allSmall: true }, 'finished'], [{ allSmall: false }, 'resolved']], { expression: { predicates: { allSmall: { predicate: LOG_SMALL } } } })
		expect(await verdictOf(RESOLVE, byPredicate, ...EFFECTS, holdsAfter('resolved', atLeast('left', '1')))).toEqual({ status: 'proved' })
		const shared = decides('shared', [{ operation: true }, 'last'], [
			[{ operation: 'resolve', last: true }, 'finished'], [{ operation: 'resolve', last: false }, 'resolved'], [{ operation: 'other' }, 'done'],
		], { anchors: [{ operationId: 'resolve', kind: 'condition' }, { operationId: 'other', kind: 'condition' }] })
		expect(await verdictOf(RESOLVE, operation([outcome('done', 'success')], 'other'), shared, ...EFFECTS, holdsAfter('resolved', LOG_SMALL))).toMatchObject({ status: 'sampled' })
	})

	it('finds a counterexample that only the second success outcome has', async () => {
		const broken = [RESOLVE, BY_LAST, requires('isReady', is('ready', true)), sets('resolved', '7'), sets('finished', '60')]
		expect(await verdictOf(...broken, holdsAfter('resolved', LOG_SMALL))).toMatchObject({ status: 'sampled' })
		expect(await verdictOf(...broken, holdsAfter('finished', LOG_SMALL))).toMatchObject({ status: 'counterexample' })
		const { engine } = await workspace([...broken, holdsAfter('finished', LOG_SMALL)])
		expect(codesOf(await validate(engine))).toEqual(['anchor.effect_breaks_invariant'])
	})
})

describe('inputs for which the success outcome is not decided', () => {
	it('stays incomplete when only conditions are written and no table decides', async () => {
		const verdict = await verdictOf(RESOLVE, requires('isReady', is('ready', true)), ...EFFECTS, holdsAfter('resolved', LOG_SMALL))
		expect(verdict).toMatchObject({ status: 'incomplete', certain: true })
		expect(reasonOf(verdict)).toContain('no decision table decides between the success outcomes resolved, finished (give one condition or permission Rule')
	})

	it('stays incomplete where the table has a gap, unless another condition refuses those inputs', async () => {
		const gap = decides('withGap', ['last', 'ready'], [[{ last: true, ready: true }, 'finished'], [{ last: false, ready: true }, 'resolved']])
		const open = await verdictOf(RESOLVE, gap, ...EFFECTS, holdsAfter('resolved', LOG_SMALL))
		expect(open).toMatchObject({ status: 'incomplete', certain: true })
		expect(reasonOf(open)).toContain('the decision table withGap has no single answer for some inputs (no rule answers them)')
		// `ready` 是 false 時一定是 refused：缺口碰不到。
		expect(await verdictOf(RESOLVE, gap, requires('isReady', is('ready', true)), ...EFFECTS, holdsAfter('resolved', LOG_SMALL))).toMatchObject({ status: 'sampled' })
	})

	it('stays incomplete where the rules of the table contradict each other', async () => {
		const overlap = decides('overlapping', ['last', 'ready'], [[{ last: true }, 'finished'], [{ last: false }, 'resolved'], [{ ready: true }, 'resolved']])
		for (const target of ['resolved', 'finished']) {
			const verdict = await verdictOf(RESOLVE, overlap, ...EFFECTS, holdsAfter(target, LOG_SMALL))
			expect(verdict).toMatchObject({ status: 'incomplete', certain: true })
			expect(reasonOf(verdict)).toContain('its rules contradict each other')
		}
	})

	it('stays incomplete where two tables decide different ones, and is checked where they agree', async () => {
		const byReady = decides('byReady', ['ready'], [[{ ready: true }, 'finished'], [{ ready: false }, 'resolved']])
		const differ = await verdictOf(RESOLVE, BY_LAST, byReady, ...EFFECTS, holdsAfter('resolved', LOG_SMALL))
		expect(differ).toMatchObject({ status: 'incomplete', certain: true })
		expect(reasonOf(differ)).toMatch(/the decision table by(?:Last|Ready) and the decision table by(?:Last|Ready) give different success outcomes/u)
		const again = decides('again', ['last'], [[{ last: true }, 'finished'], [{ last: false }, 'resolved']])
		expect(await verdictOf(RESOLVE, BY_LAST, again, requires('enough', NONLINEAR), ...EFFECTS, holdsAfter('resolved', atLeast('left', '1')))).toEqual({ status: 'proved' })
	})

	it('says that whether there is any such input is not settled when it cannot prove there is none', async () => {
		// 沒有整數乘自己是 2：缺口其實碰不到，證明層證不出來。
		const square = { op: 'eq', args: [{ op: 'mul', args: [{ noun: 'size' }, { noun: 'size' }] }, int('2')] }
		const gap = decides('withGap', [{ predicate: 'square' }, 'last'], [[{ square: false, last: true }, 'finished'], [{ square: false, last: false }, 'resolved']], { expression: { predicates: { square: { predicate: square } } } })
		const verdict = await verdictOf(RESOLVE, gap, ...EFFECTS, holdsAfter('resolved', LOG_SMALL))
		expect(verdict).toMatchObject({ status: 'incomplete' })
		expect(reasonOf(verdict)).toContain('whether there is any such input could not be settled')
	})

	it('stays incomplete where the gap is reached but neither found nor excluded together with the other conditions', async () => {
		// 缺口是 `ready` 是 false。`rare` 只有 size、left 是 97、89（或反過來）時成立：抽樣找不到，證明層也證不完，但真的有這種輸入。只看缺口時一找就有，不能因此當成沒有。
		const rare = { op: 'eq', args: [{ op: 'mul', args: [{ noun: 'size' }, { noun: 'left' }] }, int('8633')] }
		const gap = decides('withGap', ['last', 'ready'], [[{ last: true, ready: true }, 'finished'], [{ last: false, ready: true }, 'resolved']])
		const verdict = await verdictOf(RESOLVE, gap, requires('isRare', rare), ...EFFECTS, holdsAfter('resolved', atLeast('left', '1')))
		expect(verdict).toMatchObject({ status: 'incomplete' })
		expect(reasonOf(verdict)).toContain('the decision table withGap has no single answer for some inputs')
		expect(reasonOf(verdict)).toContain('whether there is any such input could not be settled')
	})

	it('knows that nothing is left open when no input selects any outcome', async () => {
		// 前兩張表在相乘的公式上決定不同的 `success`，但 `impossible` 宣告了全部的組合都不會發生：每個原因連同別的條件都證不完，拿掉原因之後證得出沒有輸入。
		const area = rule('area', { expression: { formulas: { area: { type: { type: 'integer', min: '0', max: '6' }, expression: { op: 'mul', args: [{ noun: 'width' }, { noun: 'height' }] } } } } })
		const byArea = decides('byArea', ['last', { formula: 'area' }], [[{ last: true, area: { lte: '4' } }, 'finished'], [{ last: true, area: { gte: '5' } }, 'resolved'], [{ last: false }, 'finished']])
		const always = decides('always', ['last', { formula: 'area' }], [[{ last: true }, 'resolved'], [{ last: false }, 'resolved']])
		const impossible = decides('impossible', ['last'], [[{ last: true }, 'finished'], [{ last: false }, 'finished']], {}, { infeasible: [true, false].map(last => ({ when: { last }, why: [{ text: '不會發生。' }] })) })
		expect(await verdictOf(noun('width', { type: 'integer', min: '0', max: '3' }), noun('height', { type: 'integer', min: '0', max: '2' }), RESOLVE, area, byArea, impossible, always, holdsAfter('resolved', { op: 'lt', args: [{ noun: 'width' }, { noun: 'height' }] }))).toEqual({ status: 'vacuous' })
	})

	it('does not count an anchor that wrongly names a success outcome as decided', async () => {
		// 錨點的 `outcome` 是成功的結果（`anchor.outcome_kind`，擋 merge）：給不給都可能，所以表給 finished 時也可能是 resolved。
		const text = rule('text', { anchors: [{ operationId: 'resolve', kind: 'condition', outcome: 'resolved' }] })
		const verdict = await verdictOf(RESOLVE, BY_LAST, text, ...EFFECTS, holdsAfter('resolved', LOG_SMALL))
		expect(verdict).toMatchObject({ status: 'incomplete' })
		// 有完整的表，所以不說沒有表決定。
		expect(reasonOf(verdict)).toContain('an anchor with text only is anchored with a success outcome')
		expect(reasonOf(verdict)).not.toContain('no decision table decides')
	})
})

describe('outcomes given by something else than the tables', () => {
	it('is not changed by an outcome an outside system decides', async () => {
		const offline = outcome('offline', 'failure', { source: 'environment', changes: ['left', 'log'] })
		const all = (offlineLeft: string, target: string) => verdictOf(operation([REFUSED, RESOLVED, FINISHED, offline]), BY_LAST, ...EFFECTS, sets('offline', offlineLeft), holdsAfter(target, LOG_SMALL))
		expect(await all('60', 'resolved')).toMatchObject({ status: 'sampled' })
		expect(await all('5', 'offline')).toMatchObject({ status: 'sampled' })
		expect(await all('60', 'offline')).toMatchObject({ status: 'counterexample' })
	})

	it('follows a success outcome replaced by its whenUnavailable', async () => {
		const closed = outcome('closed', 'failure', { changes: ['left', 'log'] })
		const lit = operation([REFUSED, RESOLVED, { ...FINISHED, events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'closed' }] }, closed])
		const all = (closedLeft: string, target: string, ...rules: readonly SemanticOperation[]) => verdictOf(LAMP, lit, ...rules, ...EFFECTS, sets('closed', closedLeft), holdsAfter(target, LOG_SMALL))
		for (const target of ['resolved', 'finished', 'closed']) expect(await all('5', target, BY_LAST)).toMatchObject({ status: 'sampled' })
		expect(await all('60', 'closed', BY_LAST)).toMatchObject({ status: 'counterexample' })
		// 沒有表決定時，換成的結果也不知道會不會選到。
		expect(await all('5', 'closed')).toMatchObject({ status: 'incomplete' })
	})

	it('stays incomplete when whether the outcome is replaced is not known, and no input was found', async () => {
		// 開始和取消都只能在 idle：接連做兩個從任何狀態都做不到，又沒有寫 `whenUnavailable`：不知道結果是什麼，不是永遠選不到。
		const job = { op: 'create', kind: 'lifecycle', alias: 'tmp:job', data: keyViewOf({ subject: { title: '工作', summary: '開始或取消' }, model: { kind: 'fsm', id: 'job', initial: 'idle', states: { idle: { on: { start: 'over', cancel: 'over' } }, over: {} } } } as never) } as SemanticOperation
		const both = operation([REFUSED, { ...RESOLVED, events: ['start', 'cancel'].map(event => ({ lifecycleId: 'tmp:job', event })) }, FINISHED])
		const rare = { op: 'eq', args: [{ op: 'mul', args: [{ noun: 'size' }, { noun: 'left' }] }, int('8633')] }
		expect(await verdictOf(job, both, BY_LAST, requires('isRare', rare), ...EFFECTS, holdsAfter('resolved', atLeast('left', '1')))).toMatchObject({ status: 'incomplete' })
	})
})

// ---- 窮舉 ----

type Inputs = Readonly<Record<string, boolean>>
/** 前提用得到的運算，自己算一次。 */
function holds(node: unknown, inputs: Inputs, predicates: ReadonlyMap<string, unknown>): boolean {
	const item = node as Readonly<{ op?: string; args?: readonly unknown[]; predicate?: string }>
	const value = (operand: unknown): unknown => {
		const { noun: read, literal } = operand as Readonly<{ noun?: string; literal?: Readonly<{ value: unknown }> }>
		return read === undefined ? literal!.value : inputs[read]!
	}
	if (item.predicate !== undefined) return holds(predicates.get(item.predicate), inputs, predicates)
	if (item.op === 'not') return !holds(item.args![0], inputs, predicates)
	if (item.op === 'all') return item.args!.every(arg => holds(arg, inputs, predicates))
	if (item.op === 'any') return item.args!.some(arg => holds(arg, inputs, predicates))
	if (item.op === 'eq') return value(item.args![0]) === value(item.args![1])
	if (item.op === 'in') return (item.args![1] as readonly unknown[]).some(option => value(option) === value(item.args![0]))
	throw new Error(`unexpected ${JSON.stringify(node)}`)
}

describe('the premise of each outcome, compared with every input', () => {
	const COLUMNS = ['last', 'ready', 'flag'] as const
	const OUTCOMES = ['refused', 'resolved', 'finished', 'partly', 'late'] as const
	const SUCCESSES: ReadonlySet<string> = new Set(['resolved', 'finished', 'partly'])
	type Table = readonly Readonly<{ when: Readonly<Partial<Record<string, boolean>>>; result: string }>[]

	/** 一組輸入選到什麼：表照列，條件不成立時是它的失敗（D463 (3)）。有一張表沒有列或列不一致，或沒有決定是哪個 `success` 時是 undefined。 */
	function selected(tables: readonly Table[], conditions: readonly Readonly<{ column: string; result: string }>[], inputs: Inputs): string | undefined {
		const given = tables.map((table) => {
			const found = new Set(table.filter(row => Object.entries(row.when).every(([column, value]) => inputs[column] === value)).map(row => row.result))
			return found.size === 1 ? [...found][0]! : undefined
		})
		if (given.includes(undefined)) return undefined
		const failures = [...given, ...conditions.filter(({ column }) => !inputs[column]).map(({ result }) => result)].filter(result => !SUCCESSES.has(result!))
		if (failures.length > 0) return OUTCOMES.find(result => failures.includes(result))
		const successes = new Set(given)
		return successes.size === 1 ? [...successes][0] : undefined
	}

	it('gives a reason for every input that is not decided, and is never certain of another outcome', async () => {
		let seed = 34
		const random = (below: number) => {
			seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
			return Math.floor(seed / 65_536) % below
		}
		// 每一輪是同一份 Workspace 裡的一個操作：建立 Workspace 比核對久得多。
		const rounds = Array.from({ length: 40 }, () => {
			const tables: readonly Table[] = Array.from({ length: random(4) === 0 ? 0 : 1 + random(2) }, () => Array.from({ length: 2 + random(3) }, (_, at) => {
				const when: Partial<Record<string, boolean>> = { last: at % 2 === 0 }
				for (const column of ['ready', 'flag']) if (random(3) === 0) when[column] = random(2) === 0
				return { when, result: OUTCOMES[random(OUTCOMES.length)]! }
			}))
			return { tables, conditions: COLUMNS.filter(() => random(3) === 0).map(column => ({ column, result: random(2) === 0 ? 'refused' : 'late' })) }
		})
		const { engine, ids } = await workspace([noun('flag', { type: 'boolean' }), ...rounds.flatMap(({ tables, conditions }, round) => [
			operation(OUTCOMES.map(key => outcome(key, SUCCESSES.has(key) ? 'success' : 'failure')), `op${round}`),
			...tables.map((table, at) => decides(`t${round}x${at}`, [...COLUMNS], table.map(({ when, result }) => [when, result] as const), { anchors: [{ operationId: `op${round}`, kind: 'condition' }] })),
			...conditions.map(({ column, result }) => rule(`c${round}${column}`, { anchors: [{ operationId: `op${round}`, kind: 'condition', outcome: result, predicate: `on${round}${column}` }], expression: { predicates: { [`on${round}${column}`]: { predicate: is(column, true) } } } })),
		])])
		const index = await indexOf(engine)
		const world = indexWorld(index)
		const lifecycles = indexLifecycleResolver(index)
		const predicates = new Map(world.rules().flatMap(item => Object.entries((item.data.expression as Readonly<{ predicates?: Readonly<Record<string, Readonly<{ predicate: unknown }>>> }> | undefined)?.predicates ?? {}).map(([id, stored]) => [id, stored.predicate] as const)))
		const seen = { decided: 0, open: 0 }
		for (const [round, { tables, conditions }] of rounds.entries()) {
			const target = ids[`tmp:op${round}`]!
			for (const { id, key } of world.operation(target)!.outcomes) {
				const premise = await outcomePremise(world, target, id, lifecycles)
				if (premise.status !== 'complete') throw new Error(premise.reason)
				for (let bits = 0; bits < 8; bits++) {
					const inputs: Inputs = Object.fromEntries(COLUMNS.map((column, at) => [column, (bits & (1 << at)) !== 0]))
					const stored: Inputs = Object.fromEntries(COLUMNS.map(column => [ids[`tmp:${column}`]!, inputs[column]!]))
					const at = (node: unknown) => holds(node, stored, predicates)
					const where = JSON.stringify({ round, tables, conditions, inputs, key })
					const actual = selected(tables, conditions, inputs)
					const [certain, possible, open] = [at(premise.certain), at(premise.possible), premise.open.some(part => at(part.predicate))]
					if (actual === key) expect(certain, where).toBe(true)
					if (actual !== undefined && actual !== key) expect(certain || possible, where).toBe(false)
					// 可能、但不確定是它的輸入一定有一個原因；少看一部分條件的兩種問法也都包含那個輸入。
					if (possible && !certain) expect(open, where).toBe(true)
					for (const part of premise.open) if (at(part.predicate)) for (const wider of [part.alone, part.within]) if (wider !== undefined) expect(at(wider), where).toBe(true)
					if (certain) seen.decided++
					if (open) seen.open++
				}
			}
		}
		expect(seen.decided).toBeGreaterThan(100)
		expect(seen.open).toBeGreaterThan(100)
	}, 60_000)
})
