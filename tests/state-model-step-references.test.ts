import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { ExpressionWorld } from '../src/platform/semantic/expression-world'
import { createStepper, type Call, type Step } from '../src/platform/semantic/state-model/step'
import { cmp, effect, failure, field, int, type Json, lamp, lit, noun, operation, outcome, predicated, rule, TEXT } from './support/state-model'
import { rng, type Rng } from './support/random-spec'
import { covers, given, hidden, stepSpace } from './support/state-step'

/**
 * `ref`、選填的主體參數和清單參數，和一份另外寫的小答案比（17 §1.4、§1.5；D570、D573）。規格從幾種寫法隨機組，每一種旁邊就是照 17 章寫的「對具體的資料做一次會怎樣」，好幾輛車一起看。
 *
 * 引擎知道的比較少（藏住一些值、不說別輛車存了什麼、規格少寫 `effect`）：實際發生的那一步一定要在它列的可能裡，它說確定的也要真的確定。
 */

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

type Person = Readonly<{ id: string; boss?: string; rank?: string }>
type Ref = Readonly<{ of: string }>
type Car = Readonly<{ crew: readonly Ref[]; trips: number; on: number }>
type Params = Readonly<{ who: string; plate: string | null; people: readonly Person[] }>
type State = Readonly<{ people: readonly Person[]; chosen: readonly Ref[]; cars: Readonly<Record<string, Car>> }>
/** 一種寫法，和對具體的資料算出來的。 */
type Way<Value> = Readonly<{ write: unknown; run: (now: Value, params: Params) => Value }>

const SYSTEM = { per: 'system' }
const OF_CAR = { per: { lifecycleId: 'tmp:car' } }
const n = (key: string): Json => ({ noun: key })
const f = (key: string): Json => ({ field: key })
const ALL = { edit: { remove: { where: cmp('eq', int(1), int(1)) } } }

const boss = (written: unknown, to: (params: Params) => string): Way<readonly Person[]> => ({ write: { op: 'map', set: { boss: written } }, run: (now, params) => now.map(row => ({ ...row, boss: to(params) })) })
const BY_WHO = boss(n('who'), params => params.who)
const BY_X = boss(lit('text', 'x'), () => 'x')
const rank = (to: number): Way<readonly Person[]> => ({ write: { op: 'map', set: { rank: int(to) } }, run: now => now.map(row => ({ ...row, rank: String(to) })) })
/** 一定合型別、又一定不同的兩個。 */
const RANKS = [rank(1), rank(2)]
const PEOPLE: readonly (readonly Way<readonly Person[]>[])[] = [
	[{ write: { edit: { remove: { where: cmp('eq', f('id'), n('who')) } } }, run: (now, { who }) => now.filter(row => row.id !== who) }],
	[{ write: { edit: { add: [{ record: { id: n('who') } }] } }, run: (now, { who }) => [...now, { id: who }] }],
	[{ write: { op: 'map', set: { id: n('who') } }, run: (now, { who }) => now.map(row => ({ ...row, id: who })) }],
	[{ write: ALL, run: () => [] }],
	[BY_WHO],
	[BY_WHO, BY_X],
	RANKS,
]
const REFS: readonly Way<readonly Ref[]>[] = [
	{ write: { edit: { add: [{ record: { of: n('who') } }] } }, run: (now, { who }) => [...now, { of: who }] },
	{ write: ALL, run: () => [] },
]
type Condition = Readonly<{ write: Json; holds: (state: State, car: Car | undefined, params: Params, read: readonly Person[]) => boolean | 'unknown' }>
const CONDITIONS: readonly Condition[] = [
	{ write: { op: 'exists', list: 'people', holds: cmp('eq', f('id'), n('who')) }, holds: (_, _car, { who }, read) => read.some(row => row.id === who) },
	{ write: cmp('lt', { op: 'count', list: 'people' }, int(3)), holds: (_, _car, _params, read) => read.length < 3 },
	{ write: cmp('lt', n('trips'), int(2)), holds: (_, car) => car ? car.trips < 2 : 'unknown' },
	{ write: { state: { lifecycleId: 'tmp:car' }, in: ['off'] }, holds: (_, car) => car ? car.on === 0 : 'unknown' },
]

const NAMES = ['x', 'y', 'z', 'w']
const peopleOf = ({ n: below, chance, pick }: Rng): readonly Person[] => {
	const ids = NAMES.filter(() => chance(0.5)).slice(0, 1 + below(3))
	return ids.map(id => ({ id, ...chance(0.3) ? { boss: pick(ids) } : {} }))
}
const refsOf = ({ n: below, pick }: Rng, people: readonly Person[]): readonly Ref[] => people.length === 0 ? [] : Array.from({ length: below(3) }, () => ({ of: pick(people).id }))

describe('ref、選填的主體參數和清單參數，和另外寫的答案比', () => {
	const SPECS = 32
	it('實際的那一步在列出來的可能裡，說確定的真的確定', async () => {
		const wrong: string[] = []
		const counts = { certain: 0, precise: 0, gone: 0 }
		for (let seed = 1; seed <= SPECS; seed++) {
			const random = rng(seed)
			const { n: below, chance, pick } = random
			// 規格。
			// 每一種輪流，最後一種是不改 `people`。
			const people = PEOPLE[seed % (PEOPLE.length + 1)]
			// 有一半只看「清單同時是參數」，別的條件和 `ref` 會先讓答案不確定，看不出這一種。
			const plain = people === RANKS && seed % 16 >= 8
			const chosen = !plain && chance(0.4) ? pick(REFS) : undefined
			const crew = !plain && chance(0.4) ? pick(REFS) : undefined
			const trips = chance(0.4)
			const drives = chance(0.3)
			const conditions = CONDITIONS.filter(() => !plain && chance(0.3))
			const listParam = plain || chance(0.3)
			const changes = [...people ? ['people'] : [], ...chosen ? ['chosen'] : [], ...crew ? ['crew'] : [], ...trips ? ['trips'] : []]
			const effects: readonly SemanticOperation[] = [
				...(people ?? []).map((way, at) => effect(`tmp:people${at}`, 'go', 'done', { people: way.write })),
				...chosen ? [effect('tmp:chosenEffect', 'go', 'done', { chosen: chosen.write })] : [],
				...crew ? [effect('tmp:crewEffect', 'go', 'done', { crew: crew.write })] : [],
				...trips ? [effect('tmp:tripsEffect', 'go', 'done', { trips: cmp('add', n('trips'), int(1)) })] : [],
			]
			const refs = { type: 'list', fields: [field('of', { type: 'ref', list: 'people' })] }
			const space = await stepSpace(cleanup, [
				noun('plate', { ...TEXT, optional: true }), noun('who', TEXT), lamp('car', { per: { nounId: 'plate' } }),
				noun('people', { type: 'list', identity: 'id', fields: [field('id', TEXT), field('boss', { type: 'ref', list: 'people', optional: true }), field('rank', { type: 'integer', optional: true })] }, { initial: [], ...SYSTEM }),
				noun('chosen', refs, { initial: [], ...SYSTEM }), noun('crew', refs, { initial: [], ...OF_CAR }), noun('trips', { type: 'integer' }, { initial: '0', ...OF_CAR }),
				operation('go', [failure('refused'), outcome('done', { ...changes.length > 0 ? { changes } : {}, ...drives ? { events: [{ lifecycleId: 'tmp:car', event: 'turnOn', whenUnavailable: 'refused' }] } : {} })], ['who', 'plate', ...listParam ? ['people'] : []]),
				// 讓每一個都有操作會改。
				operation('reset', [outcome('empty', { changes: ['people', 'chosen', 'crew', 'trips'] })]), rule('tmp:resetAll', { anchors: [{ operationId: 'reset', kind: 'effect', outcome: 'empty' }], expression: { effects: [{ outcome: 'empty', set: { people: ALL, chosen: ALL, crew: ALL, trips: int(0) } }] } }),
				...conditions.map((condition, at) => predicated('condition', `tmp:c${at}`, 'go', 'refused', condition.write)),
				...effects,
			])
			const { id, world } = space
			const outcomes = new Map((world.operation(id('go'))!.data as unknown as Readonly<{ outcomes: readonly Readonly<{ id: string; key: string }>[] }>).outcomes.map(item => [item.key, item.id]))
			const value = (name: string, written: unknown) => given(world.noun(id(name))!.type!, written)
			// 少寫 `people` 的 `effect` 的另一份：實際上會變成什麼是任何一份合型別的清單。
			const dropped = people && new ExpressionWorld(world.resources.map(item => people.some((_, at) => item.id === id(`people${at}`)) ? { ...item, deleted: true } : item))
			const full = createStepper(world)
			const loose = dropped && createStepper(dropped)

			for (let round = 0; round < 40; round++) {
				const now: State = (() => {
					const list = peopleOf(random)
					const car = (): Car => ({ crew: refsOf(random, list), trips: below(4), on: below(2) })
					return { people: list, chosen: refsOf(random, list), cars: { P: car(), Q: car() } }
				})()
				const params: Params = { who: pick(NAMES), plate: chance(0.75) ? 'P' : null, people: chance(0.5) ? now.people : chance(0.3) ? [] : peopleOf(random) }
				const car = params.plate === null ? undefined : now.cars[params.plate]
				const read = listParam ? params.people : now.people

				/** 對具體的資料做一次；`filled` 是沒寫 `effect` 的 `people` 實際變成的。 */
				const act = (filled?: readonly Person[]): Readonly<{ steps: readonly Step[]; certain: boolean }> => {
					const held = conditions.map(condition => condition.holds(now, car, params, read))
					const refused: Step = { kind: 'done', outcome: outcomes.get('refused')!, doubts: [], picked: new Map(), nouns: new Map(), why: new Map(), lifecycles: new Map() }
					if (held.includes(false)) return { steps: [refused], certain: !held.includes('unknown') }
					const lost: Step = { kind: 'lost', outcome: outcomes.get('done')!, doubts: [], reasons: [], picked: new Map() }
					const done = (): Step => {
						if (!car && (crew || trips || drives)) return lost
						if (drives && car!.on === 1) return refused
						const after = {
							people: filled ?? (people ? people[0]!.run(now.people, params) : now.people),
							chosen: chosen ? chosen.run(now.chosen, params) : now.chosen,
							crew: car && (crew ? crew.run(car.crew, params) : car.crew),
						}
						const ids = after.people.map(row => row.id)
						const others = Object.entries(now.cars).filter(([plate]) => plate !== params.plate).flatMap(([, other]) => other.crew)
						const pointed = [...after.people.flatMap(row => row.boss ?? []), ...[...after.chosen, ...after.crew ?? [], ...others].map(row => row.of)]
						if (new Set(ids).size < ids.length || pointed.some(item => !ids.includes(item))) return lost
						const written: Json = { people: after.people, chosen: after.chosen, crew: after.crew, trips: String((car?.trips ?? 0) + 1) }
						return { ...refused, outcome: outcomes.get('done')!, nouns: new Map(changes.map(name => [id(name), value(name, written[name])])), lifecycles: new Map(drives ? [[id('car'), 1]] : []) }
					}
					const conflict = !filled && people?.length === 2 && now.people.length > 0 && (people === RANKS || params.who !== 'x') && !(!car && (crew || trips))
					// 觸發事件也要讀它的狀態：沒有給哪一輛時，換和不換都可能（17 §1.5）。
					const undecided = held.includes('unknown') || (drives && !car)
					return { steps: undecided ? [refused, done()] : [done()], certain: !undecided && !(conflict && done().outcome === outcomes.get('done')) }
				}

				const call: Call = {
					operation: id('go'),
					moment: {
						nouns: new Map([['people', now.people], ['chosen', now.chosen], ...car ? [['crew', car.crew], ['trips', String(car.trips)]] as const : []].map(([name, written]) => [id(name as string), value(name as string, written)])),
						lifecycles: new Map(car ? [[id('car'), car.on]] : []),
					},
					params: new Map([['who', params.who], ['plate', params.plate], ...listParam ? [['people', params.people]] as const : []].map(([name, written]) => [id(name as string), value(name as string, written)])),
				}
				const rest = Object.entries(now.cars).filter(([plate]) => plate !== params.plate).map(([, other]) => value('crew', other.crew))
				const others = (name: string) => name === id('crew') ? rest : undefined
				const compare = (what: string, less: readonly Step[], real: ReturnType<typeof act>) => {
					const missed = real.steps.some(step => !less.some(item => covers(item, step)))
					const sure = less.filter(step => step.doubts.length === 0)
					counts.certain += sure.length
					const overstated = sure.some(step => !real.certain || !real.steps.some(item => covers(step, item)))
					if (missed || overstated) wrong.push(`${seed}/${round} ${what} ${missed ? 'missed' : 'overstated'} ${JSON.stringify({ changes, conditions: conditions.map(item => item.write), listParam, now, params })} ${JSON.stringify(less.map(({ kind, doubts, ...step }) => ({ kind, doubts: doubts.map(item => item.code), nouns: 'nouns' in step ? [...step.nouns] : [] })))}`)
				}
				const real = act()
				const known = full({ ...call, others })
				compare('known', known, real)
				// 什麼都知道、又沒有清單參數時，答案剛好一個，不能只說可能。
				if (real.certain && !listParam) {
					counts.precise++
					if (known.length !== 1 || known[0]!.doubts.length > 0) wrong.push(`${seed}/${round} not precise ${JSON.stringify({ changes, now, params, known })}`)
				}
				compare('without the other cars', full(call), real)
				for (const share of [0.2, 0.6]) {
					const hide = <T>(from: ReadonlyMap<string, T>) => new Map([...from].map(([key, item]) => [key, hidden(random, item, share) as T]))
					const fewer: Call = { ...call, moment: { nouns: hide(call.moment.nouns), lifecycles: hide(call.moment.lifecycles) }, params: hide(call.params), ...chance(0.5) ? { others } : {} }
					compare(`hidden ${share}`, full(fewer), real)
				}
				if (!loose) continue
				const filled = act(peopleOf(random).filter((row, _, list) => row.boss === undefined || list.some(item => item.id === row.boss)))
				if (filled.steps.some(step => step.kind === 'lost')) counts.gone++
				compare('no effect', loose({ ...call, others }), filled)
				compare('no effect, without the other cars', loose(call), filled)
			}
		}
		expect(wrong.slice(0, 4)).toEqual([])
		// 三種情形都要真的出現。
		expect(counts.certain).toBeGreaterThan(SPECS * 40)
		expect(counts.precise).toBeGreaterThan(SPECS * 12)
		expect(counts.gone).toBeGreaterThan(SPECS * 3)
	}, 120_000)
})
