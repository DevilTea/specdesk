import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { ExpressionWorld } from '../src/platform/semantic/expression-world'
import { createStepper, type Call, type Step } from '../src/platform/semantic/state-model/step'
import { cmp, effect, failure, field, int, type Json, lamp, lit, noun, operation, outcome, predicated, rule, TEXT } from './support/state-model'
import { UNKNOWN_VALUE } from 'bedrock/expression'

import { rng, type Rng } from './support/random-spec'
import { covers, given, hidden, stepSpace } from './support/state-step'

/**
 * `ref`、選填的主體參數和清單參數，和一份另外寫的小答案比（17 §1.4、§1.5；D570、D573）。規格從幾種寫法隨機組，每一種旁邊就是照 17 章寫的「對具體的資料做一次會怎樣」，好幾輛車一起看。
 *
 * 哪一輛車有時是參數給的，有時是 `choices` 挑的；`others` 照 `step.ts` 的說明給。
 *
 * 引擎知道的比較少（藏住一些值和哪一輛車、不說別輛車存了什麼、規格少寫 `effect`）：實際發生的那一步一定要在它列的可能裡，它說確定的也要真的確定。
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
			// 固定三分之一是清空：改掉的那一輛原本指到移除的那一筆，也沒有關係。
			const crew = !plain && seed % 3 === 0 ? REFS[1] : !plain && chance(0.4) ? pick(REFS) : undefined
			// 挑的在條件和事件之後才知道，讀不到。
			const picks = !plain && seed % 4 === 1
			const trips = chance(0.4)
			const drives = !picks && chance(0.3)
			const conditions = CONDITIONS.slice(0, picks ? 2 : 4).filter(() => !plain && chance(0.3))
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
				operation('go', [failure('refused'), outcome('done', { ...changes.length > 0 ? { changes } : {}, ...drives ? { events: [{ lifecycleId: 'tmp:car', event: 'turnOn', whenUnavailable: 'refused' }] } : {}, ...picks ? { choices: ['plate'] } : {} })], ['who', ...picks ? [] : ['plate'], ...listParam ? ['people'] : []]),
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
				const params: Params = { who: pick(NAMES), plate: picks || chance(0.75) ? 'P' : null, people: chance(0.5) ? now.people : chance(0.3) ? [] : peopleOf(random) }
				const car = params.plate === null ? undefined : now.cars[params.plate]
				const read = listParam ? params.people : now.people

				const NOTHING: ReadonlyMap<string, unknown> = new Map()
				const picked = picks ? new Map([[id('plate'), params.plate]]) : NOTHING
				/** 對具體的資料做一次；`filled` 是沒寫 `effect` 的 `people` 實際變成的。 */
				const act = (filled?: readonly Person[]): Readonly<{ steps: readonly Step[]; certain: boolean }> => {
					const held = conditions.map(condition => condition.holds(now, car, params, read))
					const refused: Step = { kind: 'done', outcome: outcomes.get('refused')!, doubts: [], picked: NOTHING, nouns: new Map(), why: new Map(), lifecycles: new Map() }
					if (held.includes(false)) return { steps: [refused], certain: !held.includes('unknown') }
					const lost: Step = { kind: 'lost', outcome: outcomes.get('done')!, doubts: [], reasons: [], picked }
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
						return { ...refused, picked, outcome: outcomes.get('done')!, nouns: new Map(changes.map(name => [id(name), value(name, written[name])])), lifecycles: new Map(drives ? [[id('car'), 1]] : []) }
					}
					const conflict = !filled && people?.length === 2 && now.people.length > 0 && (people === RANKS || params.who !== 'x') && !(!car && (crew || trips))
					// 觸發事件也要讀它的狀態：沒有給哪一輛時，換和不換都可能（17 §1.5）。
					const undecided = held.includes('unknown') || (drives && !car)
					return { steps: undecided ? [refused, done()] : [done()], certain: !undecided && !(conflict && done().outcome === outcomes.get('done')) }
				}

				// 沒有給是哪一輛時，有時照樣列某一輛的。
				const shown = car ?? (chance(0.5) ? now.cars.P : undefined)
				const call: Call = {
					operation: id('go'),
					moment: {
						nouns: new Map([['people', now.people], ['chosen', now.chosen], ...shown ? [['crew', shown.crew], ['trips', String(shown.trips)]] as const : []].map(([name, written]) => [id(name as string), value(name as string, written)])),
						lifecycles: new Map(car ? [[id('car'), car.on]] : []),
					},
					...picks ? { picks: () => ({ options: [{ values: picked }], complete: true }) } : {},
					params: new Map([['who', params.who], ...picks ? [] : [['plate', params.plate]] as const, ...listParam ? [['people', params.people]] as const : []].map(([name, written]) => [id(name as string), value(name as string, written)])),
				}
				const others: Call['others'] = (name, subject) => name === id('crew') ? Object.entries(now.cars).filter(([plate]) => plate !== subject).map(([, other]) => value('crew', other.crew)) : undefined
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
				// 什麼都知道、又沒有清單參數時，答案剛好一個，不能只說可能。挑了哪一輛、又用 `who` 去找一筆時看不出是哪一對（D572），本來就不確定。
				if (real.certain && !listParam && !known.some(step => step.doubts.some(item => item.code === 'subject_unclear'))) {
					counts.precise++
					if (known.length !== 1 || known[0]!.doubts.length > 0) wrong.push(`${seed}/${round} not precise ${JSON.stringify({ changes, now, params, known })}`)
				}
				compare('without the other cars', full(call), real)
				// `moment` 沒有列這輛車存了誰，或不知道是哪一輛：`others` 照樣給得齊。
				const without: Call = { ...call, others, moment: { ...call.moment, nouns: new Map([...call.moment.nouns].filter(([key]) => key !== id('crew'))) } }
				compare('crew not listed', full(without), real)
				if (!picks) for (const from of [without, { ...call, others }]) compare('which car is unknown', full({ ...from, params: new Map([...call.params, [id('plate'), UNKNOWN_VALUE]]) }), real)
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

describe('存進去的 ref 從別處來，和另外寫的答案比（D575 (1)）', () => {
	const SEATS = ['a', 'b', 'c']
	const refs = { type: 'set', of: { type: 'ref', list: 'seats' } }
	/** 從哪裡來 → 看不看得出指的是這一輛的 `seats`。 */
	const SOURCES = { pins: false, bay: false, sent: false, spare: true } as const
	type Source = keyof typeof SOURCES
	const FROM: readonly Source[] = ['pins', 'bay', 'sent', 'spare']

	it('這一輛的清單找得到才確定；同一輛車自己存的，找不到就是確定不合型別', async () => {
		const wrong: string[] = []
		const counts = { found: 0, unclear: 0, broken: 0 }
		for (const source of FROM) for (const through of ['noun', 'formula'] as const) for (const removes of [false, true]) {
			const { n: below, chance } = rng(FROM.indexOf(source) * 4 + (through === 'noun' ? 0 : 2) + (removes ? 1 : 0) + 1)
			const changes = ['lead', ...removes ? ['seats'] : []]
			const { id, world } = await stepSpace(cleanup, [
				noun('plate', TEXT), noun('hall', TEXT), noun('who', TEXT), lamp('car', { per: { nounId: 'plate' } }), lamp('garage', { per: { nounId: 'hall' } }),
				noun('seats', { type: 'list', identity: 'id', fields: [field('id', TEXT)] }, { initial: [], ...OF_CAR }), noun('lead', refs, { initial: [], ...OF_CAR }), noun('spare', refs, { initial: [], ...OF_CAR }),
				noun('pins', refs, { initial: [], ...SYSTEM }), noun('bay', refs, { initial: [], per: { lifecycleId: 'tmp:garage' } }), noun('sent', refs),
				operation('reset', [outcome('empty', { changes: ['seats', 'lead', 'spare', 'pins', 'bay'] })]),
				operation('go', [outcome('done', { changes })], ['plate', 'who', ...source === 'bay' ? ['hall'] : [], ...source === 'sent' ? ['sent'] : []]),
				rule('tmp:e', { anchors: [{ operationId: 'go', kind: 'effect', outcome: 'done' }], expression: {
					formulas: { same: { type: { noun: source }, expression: n(source) } },
					effects: [{ outcome: 'done', set: { lead: through === 'noun' ? n(source) : { formula: 'same' }, ...removes ? { seats: { edit: { remove: { where: cmp('eq', f('id'), n('who')) } } } } : {} } }],
				} }),
			])
			const step = createStepper(world, { nouns: new Set(['lead', 'seats', source].map(id)) })
			const value = (name: string, written: unknown) => given(world.noun(id(name))!.type!, written)
			for (let round = 0; round < 40; round++) {
				const seats = SEATS.filter(() => chance(0.6))
				const who = SEATS[below(3)]!
				// 同一輛車自己存的一定在它的清單裡；別處的可能是別輛的。
				const stored = (SOURCES[source] ? seats : [...SEATS, 'x']).filter(() => chance(0.4))
				const left = removes ? seats.filter(seat => seat !== who) : seats
				const found = stored.every(seat => left.includes(seat))
				const spare = SOURCES[source] ? stored : []
				const hide = chance(0.3)
				const own = hide ? UNKNOWN_VALUE : value(source, stored)
				const steps = step({
					operation: id('go'),
					moment: { nouns: new Map([[id('seats'), value('seats', seats.map(seat => ({ id: seat })))], [id('lead'), value('lead', [])], [id('spare'), value('spare', spare)], ...source === 'sent' ? [] : [[id(source), own]] as const]), lifecycles: new Map() },
					params: new Map([[id('plate'), 'P'], [id('who'), who], [id('hall'), 'H'], ...source === 'sent' ? [[id('sent'), own]] as const : []]),
					// 只有這一輛車。
					others: (noun, subject) => subject === 'P' ? [] : [value(world.noun(noun)!.id === id('spare') ? 'spare' : 'lead', noun === id('spare') ? spare : [])],
				})
				const kinds = steps.map(({ kind, doubts }) => `${kind}${doubts.length > 0 ? ' maybe' : ''}`).sort()
				const both = ['done maybe', 'lost maybe']
				// `spare` 自己也指到移除的那一筆時，一樣指不到。看不到值時，`spare` 只有移除一筆才可能指不到。
				const expected = hide ? !SOURCES[source] || removes ? both : ['done'] : found ? ['done'] : SOURCES[source] ? ['lost'] : both
				counts[expected.length > 1 ? 'unclear' : expected[0] === 'done' ? 'found' : 'broken']++
				if (JSON.stringify(kinds) !== JSON.stringify(expected)) wrong.push(`${source} ${through} ${removes} ${round} ${JSON.stringify({ seats, who, stored, hide, kinds, expected })}`)
			}
		}
		expect(wrong.slice(0, 5)).toEqual([])
		expect(Math.min(counts.found, counts.unclear)).toBeGreaterThan(20)
		expect(counts.broken).toBeGreaterThan(3)
	}, 120_000)
})

describe('別的主體存的 ref，和另外寫的答案比（D573 (2)）', () => {
	const IDS = ['a', 'b', 'c']
	const refs = { type: 'set', of: { type: 'ref', list: 'people' } }
	/** 哪一輛車怎麼指出來。 */
	const GIVEN = ['param', 'optional', 'pick'] as const

	it('不管 moment 列了什麼，都看每一輛做完之後存的', async () => {
		const wrong: string[] = []
		const counts = { done: 0, lost: 0, absent: 0 }
		for (const by of GIVEN) for (const swaps of [true, false]) {
			const { chance, pick } = rng(GIVEN.indexOf(by) * 2 + (swaps ? 1 : 0) + 11)
			const { id, world } = await stepSpace(cleanup, [
				noun('plate', { ...TEXT, ...by === 'optional' ? { optional: true } : {} }), noun('who', TEXT), noun('sel', refs), lamp('car', { per: { nounId: 'plate' } }),
				noun('people', { type: 'list', identity: 'id', fields: [field('id', TEXT)] }, { initial: [], ...SYSTEM }), noun('lead', refs, { initial: [], ...OF_CAR }),
				operation('reset', [outcome('empty', { changes: ['people', 'lead'] })]),
				operation('go', [outcome('done', { changes: ['people', ...swaps ? ['lead'] : []], ...by === 'pick' ? { choices: ['plate'] } : {} })], ['who', 'sel', ...by === 'pick' ? [] : ['plate']]),
				effect('tmp:e', 'go', 'done', { people: { edit: { remove: { where: cmp('eq', f('id'), n('who')) } } }, ...swaps ? { lead: n('sel') } : {} }),
			])
			const step = createStepper(world)
			const value = (name: string, written: unknown) => given(world.noun(id(name))!.type!, written)
			const people = value('people', IDS.map(item => ({ id: item })))
			const some = () => IDS.filter(() => chance(0.25))
			for (let round = 0; round < 60; round++) {
				const cars: Readonly<Record<string, readonly string[]>> = { P: some(), Q: some(), ...chance(0.3) ? { R: some() } : {} }
				const who = pick(IDS)
				const sel = some()
				const plate = by === 'optional' && chance(0.3) ? null : pick(['P', 'Q'])
				// 對具體的資料做一次。
				const after = Object.entries(cars).map(([own, lead]) => swaps && own === plate ? sel : lead)
				const actual = (swaps && plate === null) || after.some(lead => lead.includes(who)) ? 'lost' : 'done'
				counts[plate === null ? 'absent' : actual]++
				const picked = new Map(by === 'pick' ? [[id('plate'), plate as unknown]] : [])
				const ask = (listed: string | undefined, own: unknown, tells: boolean) => step({
					operation: id('go'),
					moment: { nouns: new Map([[id('people'), people], ...listed === undefined ? [] : [[id('lead'), value('lead', cars[listed])]] as const]), lifecycles: new Map() },
					params: new Map([[id('who'), who], [id('sel'), value('sel', sel)], ...by === 'pick' ? [] : [[id('plate'), own]] as const]),
					...by === 'pick' ? { picks: () => ({ options: [{ values: picked }], complete: true }) } : {},
					...tells ? { others: (_, subject) => Object.entries(cars).filter(([key]) => key !== subject).map(([, lead]) => value('lead', lead)) } : {},
				})
				const check = (what: string, steps: readonly Step[], exact: boolean) => {
					const kinds = steps.map(item => item.kind)
					const sure = steps.filter(item => item.doubts.length === 0).map(item => item.kind)
					if (!kinds.includes(actual) || sure.some(kind => kind !== actual) || (exact && (steps.length !== 1 || sure.length !== 1))) wrong.push(`${by} ${swaps} ${round} ${what} ${JSON.stringify({ cars, who, sel, plate, actual, steps: steps.map(({ kind, doubts }) => [kind, doubts.map(item => item.code)]) })}`)
				}
				// `moment` 列的是碰到的那一輛；沒有給是哪一輛時，列的是某一輛。
				const listed = plate ?? pick(['P', 'Q'])
				check('known', ask(listed, plate, true), true)
				check('not listed', ask(undefined, plate, true), true)
				// 看得到的那一輛做完之後就指不到了，別輛怎樣都一樣。
				check('the others are not told', ask(listed, plate, false), (swaps && plate === null) || (swaps ? sel : cars[listed]!).includes(who))
				if (by === 'pick') continue
				check('which one is unknown', ask(listed, UNKNOWN_VALUE, true), false)
				check('which one is unknown, not listed', ask(undefined, UNKNOWN_VALUE, true), false)
			}
		}
		expect(wrong.slice(0, 5)).toEqual([])
		expect(Math.min(counts.done, counts.lost, counts.absent)).toBeGreaterThan(20)
	}, 120_000)
})
