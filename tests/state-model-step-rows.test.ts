import { rm } from 'node:fs/promises'

import { UNKNOWN_VALUE } from 'bedrock/expression'
import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { exampleRowResults } from '../src/platform/semantic/examples-check'
import { indexExamplesContext, indexWorld } from '../src/platform/semantic/index-contributors'
import { stateAt } from '../src/platform/semantic/operation-lifecycle'
import { hasUnknown, reachOf } from '../src/platform/semantic/state-model/moment'
import { createStepper, type Step } from '../src/platform/semantic/state-model/step'
import { cmp, effect, failure, FEATURE, field, int, type Json, lamp, lit, noun, operation, outcome, pair, predicated, rule, stateIndex, stateWorkspace, TEXT, yes } from './support/state-model'
import { given, shown } from './support/state-step'
import { rng, type Rng } from './support/random-spec'

/**
 * 走一步的答案和產品的例子列相同（docs/plan/state-model.md §3.3 第 3 項的驗收）：隨機的規格和隨機的「操作之前」，例子列算出的結果（`outcome` 欄）和做完的值（`after` 欄）和
 * 引擎的一步逐一比。例子列是產品另外寫的一份（`examples-check.ts`），答案都知道的時候兩邊應該一樣；例子列算不出來的，引擎也不能說確定。
 *
 * 另外把一部分的值換成不知道再走一次（17 §1.5）：實際的那一步一定要在列出來的可能裡，說「確定做得到」的也要真的確定。
 */

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const SMALL = { type: 'integer', min: '0', max: '4' }
const COLORS = ['red', 'green', 'blue']
const SYSTEM = { per: 'system' }
const n = (key: string): Json => ({ noun: key })
const f = (key: string): Json => ({ field: key })
const STORED = ['a', 'b', 'maybe', 'color', 'flag', 'rows', 'box'] as const
const PARAMS = ['p', 'o', 's', 'yes'] as const

/** 一份隨機的規格；`params` 是操作的參數。 */
function specOf({ n: below, chance, pick }: Rng): readonly SemanticOperation[] {
	const number = (depth: number, inRow = false): unknown => {
		const leaf = () => pick([() => int(below(5)), () => n(pick(['a', 'b', 'p'])), () => ({ op: 'coalesce', args: [n(pick(['maybe', 'o'])), int(below(3))] }), () => n(pick(['maybe', 'o'])), () => ({ noun: 'box', follow: ['size'] }), ...inRow ? [() => f('v'), () => f('v')] : []])()
		if (depth === 0 || chance(0.3)) return leaf()
		return pick([
			() => cmp(pick(['add', 'sub', 'min', 'max']), number(depth - 1, inRow), number(depth - 1, inRow)),
			() => ({ op: 'if', condition: truth(depth - 1, inRow), then: number(depth - 1, inRow), else: number(depth - 1, inRow) }),
			...inRow ? [] : [() => ({ op: 'count', list: 'rows', as: 'x', where: cmp('gt', { field: 'v', of: 'x' }, int(below(4))) }), () => ({ op: 'sum', list: 'rows', of: f('v') })],
		])()
	}
	const truth = (depth: number, inRow = false): unknown => {
		if (depth === 0 || chance(0.4)) {
			return pick([
				() => yes(n(pick(['flag', 'yes']))),
				() => cmp(pick(['eq', 'neq', 'gt', 'gte', 'lt', 'lte']), number(0, inRow), number(0, inRow)),
				() => cmp('eq', n('color'), lit('enum', pick(COLORS))),
				() => ({ state: { lifecycleId: 'tmp:lamp' }, in: [pick(['on', 'off'])] }),
				() => ({ state: { lifecycleId: 'tmp:duo', member: [pick(['left', 'right'])] }, in: ['on'] }),
				...inRow ? [() => cmp('eq', f('id'), n('s'))] : [() => ({ op: 'exists', list: 'rows', as: 'x', holds: cmp('eq', { field: 'id', of: 'x' }, n('s')) })],
			])()
		}
		return pick([
			() => ({ op: pick(['all', 'any']), args: [truth(depth - 1, inRow), truth(depth - 1, inRow)] }),
			() => ({ op: 'not', args: [truth(depth - 1, inRow)] }),
			() => ({ op: 'isPresent', args: [n(pick(['maybe', 'o']))] }),
		])()
	}
	const written = (key: string): unknown => ({
		color: () => pick([() => lit('enum', pick(COLORS)), () => n('color')])(),
		flag: () => ({ op: 'if', condition: truth(1), then: lit('boolean', chance(0.5)), else: n('yes') }),
		rows: () => pick<() => unknown>([
			() => ({ op: 'map', set: { v: number(1, true) } }),
			() => ({ op: 'map', set: { v: { op: 'if', condition: truth(1, true), then: number(1, true), else: f('v') } } }),
			() => ({ edit: { remove: { where: truth(1, true) } } }),
			() => ({ edit: { add: [{ record: { id: n('s'), v: number(1) } }] } }),
			() => ({ edit: { remove: { where: truth(0, true) }, add: [{ record: { id: n('s'), v: number(0) } }] } }),
		])(),
		box: () => ({ record: { size: number(1), ...chance(0.5) ? { note: n('s') } : {} } }),
	} as Record<string, () => unknown>)[key]?.() ?? number(2)
	const changes = () => STORED.filter(() => chance(0.4))
	const events = () => [...chance(0.5) ? [{ lifecycleId: 'tmp:lamp', event: pick(['turnOn', 'turnOff']), ...chance(0.8) ? { whenUnavailable: pick(['no', 'never']) } : {} }] : [], ...chance(0.4) ? [{ lifecycleId: 'tmp:duo', event: pick(['flipLeft', 'flipBoth']) }] : []]
	const made = (key: string, extra: Json = {}) => ({ key, changes: changes(), events: events(), extra })
	const successes = [made('done'), ...chance(0.4) ? [made('other')] : []]
	const outcomes = [failure('no'), failure('never'), ...successes.map(({ key, changes: own, events: fired }) => outcome(key, { ...own.length > 0 ? { changes: own } : {}, ...fired.length > 0 ? { events: fired } : {} }))]
	const sets = successes.flatMap(({ key, changes: own }) => own.flatMap(name => Array.from({ length: chance(0.1) ? 0 : chance(0.2) ? 2 : 1 }, () => ({ key, set: { [name]: written(name) } }))))
	return [
		FEATURE,
		noun('a', SMALL, { initial: '0', ...SYSTEM }), noun('b', { type: 'integer' }, { initial: '0', ...SYSTEM }), noun('maybe', { ...SMALL, optional: true }, SYSTEM),
		noun('color', { type: 'enum', values: COLORS }, { initial: 'red', ...SYSTEM }), noun('flag', { type: 'boolean' }, { initial: false, ...SYSTEM }),
		noun('rows', { type: 'list', identity: 'id', maxItems: 3, fields: [field('id', TEXT), field('v', SMALL)] }, { initial: [], ...SYSTEM }),
		noun('box', { type: 'record', fields: [field('size', SMALL), field('note', { ...TEXT, optional: true })] }, { initial: { size: '0' }, ...SYSTEM }),
		noun('p', SMALL), noun('o', { ...SMALL, optional: true }), noun('s', TEXT), noun('yes', { type: 'boolean' }),
		lamp('lamp', SYSTEM), pair('duo', SYSTEM),
		operation('go', outcomes, chance(0.3) ? [...PARAMS, 'a'] : PARAMS),
		...Array.from({ length: below(3) }, (_, index) => predicated(pick(['condition', 'permission']), `tmp:c${index}`, 'go', pick(['no', 'never']), truth(2))),
		...successes.length > 1 || chance(0.4) ? [rule('tmp:t', { anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'decides', inputs: ['p', 'yes'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
			{ key: 'x', when: { p: { gt: '2' } }, then: { result: pick(['no', 'done']) } }, { key: 'y', when: { p: { lte: '2' }, yes: true }, then: { result: 'done' } }, { key: 'z', when: { p: { lte: '2' }, yes: false }, then: { result: pick(['never', successes.at(-1)!.key]) } },
		] } })] : [],
		...sets.map(({ key, set }, index) => effect(`tmp:e${index}`, 'go', key, set)),
	]
}

/** 操作之前，用名稱寫。 */
const momentOf = ({ n: below, chance, pick }: Rng): Json => {
	const digit = () => String(below(5))
	const absent = (value: unknown) => chance(0.3) ? null : value
	return {
		a: digit(), b: String(below(7) - 2), maybe: absent(digit()), color: pick(COLORS), flag: chance(0.5), box: { size: digit(), ...chance(0.5) ? { note: 'n' } : {} },
		rows: ['x', 'y', 'z'].slice(0, below(4)).map(id => ({ id, v: digit() })), p: digit(), o: absent(digit()), s: pick(['x', 'y', 'w']), yes: chance(0.5),
	}
}

/** 隨機把一些地方換成不知道。 */
function hidden({ chance }: Rng, value: unknown, share: number): unknown {
	if (chance(share)) return UNKNOWN_VALUE
	if (Array.isArray(value)) return value.map(row => Object.fromEntries(Object.entries(row as Json).map(([name, cell]) => [name, chance(share) ? UNKNOWN_VALUE : cell])))
	return value
}
/** 「知道比較少」的一步，說的有沒有包含實際的那一步。 */
function covers(less: Step, real: Step): boolean {
	if (less.outcome !== real.outcome) return less.kind === 'lost' && less.outcome === undefined
	if (less.kind === 'lost') return true
	if (real.kind === 'lost') return false
	const fits = (known: unknown, value: unknown): boolean => {
		if (known === UNKNOWN_VALUE) return true
		if (Array.isArray(known)) return Array.isArray(value) && known.length === value.length && known.every((row, index) => fits(row, value[index]))
		if (typeof known === 'object' && known !== null) return typeof value === 'object' && value !== null && Object.keys(known).length === Object.keys(value).length && Object.entries(known).every(([name, cell]) => fits(cell, (value as Json)[name]))
		return known === value
	}
	return [...real.nouns].every(([noun, value]) => fits(less.nouns.get(noun), value)) && [...real.lifecycles].every(([lifecycle, row]) => fits(less.lifecycles.get(lifecycle), row))
}

let next = 0
const uid = () => `019d0000-0000-7000-8000-${(++next).toString(16).padStart(12, '0')}`

/** 一份規格的比對；回傳每一種關係有幾格，和不一樣的那幾格。 */
async function compared(seed: number, rowCount: number): Promise<Readonly<{ counts: Record<string, number>; wrong: readonly string[] }>> {
	const random = rng(seed)
	const space = await stateWorkspace(cleanup, specOf(random))
	const index = await stateIndex(space)
	const world = indexWorld(index)
	const id = (name: string) => space.ids[`tmp:${name}`]!
	const type = (name: string) => world.noun(id(name))!.type!
	const { params, outcomes } = world.operation(id('go'))!.data as unknown as { params: readonly string[]; outcomes: readonly Readonly<{ id: string; key: string; changes?: readonly string[] }>[] }
	/** 存放的寫法（例子列用）。 */
	const stored = (own: ReturnType<typeof type>, value: unknown): unknown => {
		if (value === null) return null
		if (own.type === 'enum') return own.values.find(item => item.value === value)!.id
		const cells = (fields: readonly Readonly<{ id: string; key: string }>[], row: Json) => Object.fromEntries(Object.entries(row).map(([key, cell]) => [fields.find(item => item.key === key)!.id, cell]))
		if (own.type === 'list') return (value as readonly Json[]).map(row => cells(own.fields, row))
		return own.type === 'record' ? cells(own.fields, value as Json) : value
	}
	const membersOf = (lifecycle: string) => {
		const { machines, root } = world.lifecycle(lifecycle)!.model!.doc
		return Object.keys((machines[root] as unknown as Readonly<{ members: Json }>).members)
	}
	const inputs = [...STORED, ...PARAMS].map(name => ({ id: uid(), name, source: { noun: id(name) } }))
	const places = [{ name: 'lamp' }, ...membersOf(id('duo')).map(member => ({ name: 'duo', member: [member] }))].map(item => ({ ...item, id: uid(), source: { lifecycleId: id(item.name), ...'member' in item ? { member: item.member } : {} } }))
	const after = STORED.map(name => ({ id: uid(), name, source: { after: id(name) } }))
	const result = uid()
	const moments = Array.from({ length: rowCount }, () => ({ values: momentOf(random), at: { lamp: random.n(2), duo: random.n(4) } as Record<string, number> }))
	const data = { title: [{ text: 't' }], given: [], when: [{ text: [{ ref: id('go') }] }], then: [], demonstrates: [], examples: {
		inputs: [...inputs, ...places].map(({ id: column, source }) => ({ id: column, source })),
		expects: [{ id: result, source: { outcome: true } }, ...after.map(({ id: column, source }) => ({ id: column, source }))],
		rows: moments.map(({ values, at }, row) => ({
			id: uid(), title: `r${row}`, source: 'requirement',
			values: Object.fromEntries([...inputs.map(item => [item.id, stored(type(item.name), values[item.name])]), ...places.map(item => [item.id, stateAt(reachOf(world, id(item.name))!, [at[item.name]!], item.source.member)])]),
			expect: { [result]: outcomes[0]!.id, ...Object.fromEntries(after.map(item => [item.id, stored(type(item.name), values[item.name])])) },
		})),
	} }
	const answer = await exampleRowResults(data as never, false, indexExamplesContext(index))
	if (!('rows' in answer)) throw new Error(`${seed}: ${answer.reason}`)
	const go = createStepper(world)
	const counts: Record<string, number> = {}
	const wrong: string[] = []
	const count = (what: string, same = true, more: () => string = () => '') => {
		counts[what] = (counts[what] ?? 0) + 1
		if (!same) wrong.push(`${seed}: ${what} ${more()}`)
	}
	answer.rows.forEach((row, position) => {
		const { values, at } = moments[position]!
		const now = (names: readonly string[]) => new Map(names.map(name => [id(name), given(type(name), values[name])]))
		const call = { operation: id('go'), moment: { nouns: now(STORED), lifecycles: new Map(Object.entries(at).map(([name, snapshot]) => [id(name), snapshot])) }, params: new Map([...now([...STORED, ...PARAMS])].filter(([key]) => params.includes(key))) }
		const steps = go(call)
		for (const share of [0.15, 0.4, 0.8]) {
			const hide = <T>(from: ReadonlyMap<string, T>) => new Map([...from].map(([key, value]) => [key, hidden(random, value, share) as T]))
			const fewer = { ...call, moment: { nouns: hide(call.moment.nouns), lifecycles: hide(call.moment.lifecycles) }, params: hide(call.params) }
			const less = go(fewer)
			const both = () => JSON.stringify([fewer.moment.nouns, fewer.moment.lifecycles, fewer.params, less, steps], (_, value: unknown) => value === UNKNOWN_VALUE ? '?' : value instanceof Map ? [...value] : value)
			count('covered', steps.every(step => less.some(item => covers(item, step))), both)
			for (const step of less) if (step.doubts.length === 0) count('still certain', steps.some(item => item.doubts.length === 0 && covers(step, item)), both)
		}
		const kinds = [...new Set(steps.map(step => step.outcome))]
		const own = kinds.length === 1 ? outcomes.find(item => item.id === kinds[0]) : undefined
		const mine = own?.key
		const theirs = row.expects.find(item => item.column === result)!
		const because = () => `${JSON.stringify(values)} ${JSON.stringify(at)} ${JSON.stringify(row.expects.map(({ display, actual, code }) => [display, actual ?? code]))} ${JSON.stringify(steps.map(({ kind, outcome: key, doubts, ...rest }) => ({ kind, key: outcomes.find(item => item.id === key)?.key, doubts, ...'reasons' in rest ? { reasons: rest.reasons } : {} })))}`
		if (theirs.actual === undefined) return count(`outcome: ${theirs.code} / ${mine ? 'known' : 'unknown'}`, mine === undefined || steps.every(step => step.kind === 'lost' || step.doubts.length > 0), because)
		if (theirs.actual !== mine) return count('outcome differs', false, because)
		count('outcome same')
		const [step] = steps
		const lost = steps.some((item): item is Extract<Step, { kind: 'lost' }> => item.kind === 'lost')
		// 「不知道會變成什麼」一定有哪一個名詞在例子列也算不出來。
		if (lost) count('lost', row.expects.some(item => item.actual === undefined), because)
		for (const { id: column, name } of after) {
			const cell = row.expects.find(item => item.column === column)!
			const value = step!.kind === 'lost' ? UNKNOWN_VALUE : step!.nouns.has(id(name)) ? step!.nouns.get(id(name)) : given(type(name), values[name])
			if (cell.actual === undefined) {
				const sure = !hasUnknown(value) && !lost
				count(`after: ${cell.code} / ${lost ? 'lost' : sure ? 'known' : 'unknown'}`, !sure, () => `${name} ${because()}`)
			}
			else if (lost) count('after: value / lost')
			else {
				const same = shown(type(name), value) === shown(type(name), given(type(name), cell.actual))
				count(same ? 'after same' : 'after differs', same, () => `${name} ${shown(type(name), value)} ${because()}`)
			}
		}
	})
	return { counts, wrong }
}

describe('走一步和產品的例子列相同', () => {
	const SPECS = 24
	// 每一份規格都要真的寫入一次，CI 忙的時候會超過預設的 5 秒。
	it('隨機的規格，結果和做完的值逐格比', async () => {
		const counts: Record<string, number> = {}
		const wrong: string[] = []
		for (let seed = 1; seed <= SPECS; seed++) {
			const found = await compared(seed, 12)
			for (const [what, times] of Object.entries(found.counts)) counts[what] = (counts[what] ?? 0) + times
			wrong.push(...found.wrong)
		}
		expect(wrong.slice(0, 5)).toEqual([])
		// 兩邊都有答案的要夠多，不是全部都算不出來。
		expect(counts['outcome same']).toBeGreaterThan(SPECS * 6)
		expect(counts['after same']).toBeGreaterThan(SPECS * 30)
		expect(counts['still certain']).toBeGreaterThan(SPECS * 6)
	}, 60_000)
})
