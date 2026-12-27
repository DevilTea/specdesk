import { createHash } from 'node:crypto'

import { afterEach, describe, expect, it } from 'vitest'

import { buildDerivedIndex, clearDerivedIndexCache } from '../src/platform/derived-index/index'
import type { WorkspaceSnapshot } from '../src/platform/derived-index/snapshot'
import { guardAbstraction } from '../src/platform/semantic/guard-abstraction'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { lifecycleCompiledName } from '../src/platform/semantic/lifecycle-elements'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { rng, type Rng } from './support/random-spec'

// guard 抽象的小型窮舉對照（11 §7.4，D405、D463 (4)、D503 (3)）：走得到的狀態和路徑不能說成走不到。
// 隨機的小規格：一份合成的 Lifecycle（環境事件改 `seal`、操作觸發的事件改 `trip`），條件和決策表的 guard 讀狀態、名詞、Predicate、公式、決策表的輸出和由定義算出的名詞。
// 對照的一邊照規格的意思直接算（下面的 `evaluate`，不用產品的求值和抽象）：名詞的每一組值固定在整條路徑上（D405），參數每次呼叫各自取值（D463 (1)），從開頭走遍事件。
// 條件求不出值（表沒有答案）時對照當成不知道會不會發生、不走過去，所以對照說走得到的一定走得到。
// `GUARD_RANDOM_CASES` 調大規格的數量，`GUARD_RANDOM_SEED` 換種子。
const CASES = Number(process.env.GUARD_RANDOM_CASES ?? 150)
const SEED = Number(process.env.GUARD_RANDOM_SEED ?? 1)

afterEach(() => clearDerivedIndexCache())

type Node = Readonly<Record<string, unknown>>
type Value = boolean | number
/** 一條路徑上固定的名詞值、這一刻的狀態，和這次呼叫的參數（蓋過名詞）。 */
type Moment = Readonly<{ nouns: ReadonlyMap<string, Value>; states: ReadonlyMap<string, string> }>
type Table = Readonly<{ inputs: readonly Node[]; rules: readonly Readonly<{ when: readonly (Value | string | undefined)[]; then: readonly boolean[] }>[] }>
/** 觸發事件的操作：條件都成立，或決定結果的表（`table`）選到觸發它的結果（第一個輸出是 true）。 */
type Trigger = Readonly<{ params: readonly string[]; conditions: readonly Node[]; table?: Table }>
type Machine = Readonly<{ id: string; member: string; initial: string; states: readonly string[]; moves: ReadonlyMap<string, ReadonlyMap<string, string>> }>
type Spec = Readonly<{
	resources: readonly Readonly<{ kind: string; id: string; data: Record<string, unknown> }>[]
	lifecycle: string
	seal: Machine
	trip: Machine
	/** 公開事件：送到哪一台、那一台的事件，和什麼時候會發生。 */
	events: readonly Readonly<{ id: string; key: string; machine: Machine; event: string; guard?: Table; triggers?: readonly Trigger[] }>[]
	nouns: ReadonlyMap<string, readonly Value[]>
	definitions: ReadonlyMap<string, Node>
	outputs: ReadonlyMap<string, Readonly<{ table: Table; at: number }>>
}>

/** 運算式（存放格式）的值；求不出時是 undefined。 */
function evaluate(spec: Pick<Spec, 'definitions' | 'outputs'>, node: Node, moment: Moment): Value | undefined {
	const of = (item: unknown) => evaluate(spec, item as Node, moment)
	if (node.literal) {
		const { type, value } = node.literal as Readonly<{ type: string; value: unknown }>
		return type === 'integer' ? Number(value) : value as boolean
	}
	if (node.state) return (node.in as readonly string[]).includes(moment.states.get((node.state as Readonly<{ member: readonly string[] }>).member[0]!)!)
	if (typeof node.noun === 'string' && moment.nouns.has(node.noun)) return moment.nouns.get(node.noun)
	const definition = node.noun ?? node.predicate ?? node.formula
	if (typeof definition === 'string') return of(spec.definitions.get(definition))
	if (typeof node.output === 'string') {
		const { table, at } = spec.outputs.get(node.output)!
		return decide(spec, table, moment)?.[at]
	}
	if (node.op === 'if') {
		const condition = of(node.condition)
		return condition === undefined ? undefined : of(condition ? node.then : node.else)
	}
	const args = (node.args as readonly unknown[]).map(of)
	if (args.includes(undefined)) return undefined
	const [left, right] = args as unknown as readonly [Value, Value]
	switch (node.op) {
		case 'all': return args.every(Boolean)
		case 'any': return args.some(Boolean)
		case 'not': return !left
		case 'eq': return left === right
		case 'neq': return left !== right
		case 'gte': return left >= right
		case 'lt': return left < right
		case 'add': return Number(left) + Number(right)
		default: throw new Error(`unknown node ${JSON.stringify(node)}`)
	}
}

/** 第一條符合的規則給的輸出；欄求不出或沒有規則符合時是 undefined。 */
function decide(spec: Pick<Spec, 'definitions' | 'outputs'>, table: Table, moment: Moment): readonly boolean[] | undefined {
	const values = table.inputs.map(input => input.lifecycleId === undefined ? evaluate(spec, input, moment) : moment.states.get((input.member as readonly string[])[0]!))
	if (values.includes(undefined)) return undefined
	return table.rules.find(rule => rule.when.every((cell, at) => cell === undefined || cell === values[at]))?.then
}

function generate(r: Rng): Spec {
	let count = 0
	const uid = () => `01900000-0000-7000-8000-${String(++count).padStart(12, '0')}`
	const resources: { kind: string; id: string; data: Record<string, unknown> }[] = []
	const add = (kind: string, data: Record<string, unknown>, id = uid()) => {
		resources.push({ kind, id, data })
		return id
	}
	const text = [{ text: 'x' }]
	const feature = add('feature', { title: 'F', summary: 'S', rank: 'a0' })
	const rule = (data: Record<string, unknown>) => add('rule', { parent: feature, rank: 'a0', statement: text, ...data })
	const nouns = new Map<string, readonly Value[]>()
	const definitions = new Map<string, Node>()
	const outputs = new Map<string, { table: Table; at: number }>()
	const noun = (key: string, type: unknown, extra: Record<string, unknown> = {}) => add('noun', { key, title: key, definition: text, type, ...extra })
	const BOOL = { type: 'boolean' }
	const INT = { type: 'integer', min: '0', max: '2' }
	const amount = noun('amount', INT)
	const flag = noun('flag', BOOL)
	const urgent = noun('urgent', BOOL)
	nouns.set(amount, [0, 1, 2]).set(flag, [false, true]).set(urgent, [false, true])
	const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
	const bool = (value: boolean) => ({ literal: { type: 'boolean', value } })

	// Lifecycle：seal 的轉換是隨機的，trip 是一條線，最後有時回到開頭。
	const machine = (moves: (states: readonly string[], events: readonly string[]) => readonly (readonly [number, number, number])[], size: number, keys: readonly string[]) => {
		const states = Array.from({ length: size }, uid)
		const events = keys.map(uid)
		const made = new Map(states.map(state => [state, new Map<string, string>()]))
		for (const [from, event, to] of moves(states, events)) made.get(states[from]!)!.set(events[event]!, states[to]!)
		return { machine: { id: uid(), member: uid(), initial: states[0]!, states, moves: made } satisfies Machine, events }
	}
	const sealed = machine((states, events) => states.flatMap((_, from) => events.flatMap((_event, event) => r.chance((from === 0 && event === 0) || (from === states.length - 1 && event === 1) ? 1 : .5) ? [[from, event, r.n(states.length)] as const] : [])), 2 + r.n(2), ['damage', 'repair'])
	const traveled = machine(() => [[0, 0, 1], [1, 1, 2], ...(r.chance(.3) ? [[2, 0, 0] as const] : [])], 3, ['send', 'inspect'])
	const [seal, trip] = [sealed.machine, traveled.machine]
	const lifecycle = uid()
	const stateColumn = { lifecycleId: lifecycle, member: [seal.member] }

	// 定義：每一個只讀前面的，所以沒有循環。
	const booleans: Node[] = [{ noun: flag }, { noun: urgent }]
	const integers: Node[] = [{ noun: amount }]
	const inState = (): Node => ({ state: stateColumn, in: r.chance(.7) ? [r.pick(seal.states)] : [...new Set([r.pick(seal.states), r.pick(seal.states)])] })
	const predicates: string[] = []
	const condition = (depth: number): Node => {
		const kind = r.n(depth > 0 ? 10 : 6)
		if (kind < 2) return inState()
		if (kind < 4 && predicates.length > 0) return { predicate: r.pick(predicates) }
		if (kind < 5) return { op: r.pick(['eq', 'neq']), args: [r.pick(booleans), bool(r.chance(.5))] }
		if (kind < 6) return { op: r.pick(['gte', 'lt', 'eq', 'neq']), args: [r.chance(.2) ? { op: 'add', args: [r.pick(integers), int(1)] } : r.pick(integers), int(r.n(3))] }
		if (kind < 9) return { op: r.pick(['all', 'any']), args: [condition(depth - 1), condition(depth - 1)] }
		return { op: 'not', args: [condition(depth - 1)] }
	}
	const element = (section: 'predicates' | 'formulas', body: (id: string) => unknown) => {
		const id = uid()
		rule({ expression: { [section]: { [id]: body(id) } } })
		return id
	}
	const predicate = (node: Node) => {
		const id = element('predicates', () => ({ key: `p${count}`, predicate: node }))
		definitions.set(id, node)
		predicates.push(id)
		return id
	}
	const formula = (node: Node) => {
		const id = element('formulas', () => ({ key: `f${count}`, type: INT, expression: node }))
		definitions.set(id, node)
		integers.push({ formula: id })
		return id
	}
	const table = (columns: readonly Node[], results: number, extra: (ids: Readonly<{ outputs: readonly string[] }>) => Record<string, unknown> = () => ({}), unusedLast = false, outcomes?: readonly [string, string], given?: Table['rules']): Readonly<{ table: Table; outputs: readonly string[] }> => {
		const inputs = columns.map(source => ({ id: uid(), source }))
		const ids = Array.from({ length: results }, uid)
		const cells = columns.map((source, at) => unusedLast && at === columns.length - 1 ? [undefined] : source.lifecycleId === undefined ? [true, false, undefined] : [...seal.states, undefined])
		const rules: Table['rules'][number][] = given ? [...given] : Array.from({ length: 1 + r.n(3) }, () => ({ when: cells.map(options => r.pick<Value | string | undefined>(options)), then: ids.map(() => r.chance(.5)) }))
		if (!given && r.chance(.8)) rules.push({ when: columns.map(() => undefined), then: ids.map(() => r.chance(.5)) })
		rule({ decisionTable: { id: uid(), key: `t${count}`, inputs, outputs: ids.map((id, at) => ({ id, key: `o${at}`, type: outcomes ? { outcome: true } : BOOL })), hitPolicy: 'first', rules: rules.map((item, at) => ({ id: uid(), key: `r${at}`, when: Object.fromEntries(item.when.flatMap((cell, column) => cell === undefined ? [] : [[inputs[column]!.id, cell]])), then: Object.fromEntries(item.then.map((value, output) => [ids[output]!, outcomes ? outcomes[value ? 1 : 0] : value])) })), ...extra({ outputs: ids }).table as object }, ...extra({ outputs: ids }).rule as object })
		return { table: { inputs: columns, rules }, outputs: ids }
	}
	const enough = predicate({ op: 'gte', args: [{ noun: amount }, int(1 + r.n(2))] })
	const sealIn = predicate(inState())
	// 只看狀態的公式：拿去比較時狀態就決定得出來。
	const level = formula({ op: 'if', condition: inState(), then: int(r.n(3)), else: int(r.n(3)) })
	if (r.chance(.5)) predicate(condition(1))
	if (r.chance(.3)) formula({ op: 'if', condition: condition(0), then: { noun: amount }, else: { op: 'if', condition: { op: 'eq', args: [{ noun: urgent }, bool(true)] }, then: int(r.n(3)), else: int(r.n(3)) } })
	if (r.chance(.5)) {
		const made = table(r.chance(.5) ? [stateColumn] : [stateColumn, r.pick<Node>([{ predicate: predicates[0]! }, { noun: flag }])], 1)
		outputs.set(made.outputs[0]!, { table: made.table, at: 0 })
		booleans.push({ output: made.outputs[0]! })
	}
	if (r.chance(.4)) {
		const target = r.pick(predicates)
		const id = noun('computed', BOOL, { definedBy: { predicate: target } })
		definitions.set(id, { predicate: target })
		booleans.push({ noun: id })
	}

	// 環境事件：決策表的 guard，第二個輸出和事件無關，所以有些欄不影響事件會不會發生。
	const publicEvents = [['damage', seal, sealed.events[0]!], ['repair', seal, sealed.events[1]!], ['send', trip, traveled.events[0]!], ['inspect', trip, traveled.events[1]!]].map(([key, target, event]) => ({ id: uid(), key: key as string, machine: target as Machine, event: event as string }))
	const guards = new Map<string, Table>()
	const triggers = new Map<string, Trigger[]>()
	const guard = (event: string) => {
		const columns = [...new Set([r.pick<Node>([{ noun: flag }, { noun: urgent }]), ...(r.chance(.3) ? [stateColumn] : []), { predicate: r.chance(.5) ? enough : r.pick(predicates) }])]
		guards.set(event, table(columns, 2, ({ outputs: [breaks] }) => ({ table: { guards: [{ event, output: breaks, values: [true] }] }, rule: { anchors: [{ lifecycleId: lifecycle, event, kind: 'condition' }] } }), r.chance(.3)).table)
	}
	/** `mirror` 是另一個操作：讀同樣的來源、要相反的值。同一條路徑先後要相反的值時，把會變的當成不變就會說成走不到。 */
	const operation = (key: string, event: string, mirror?: Trigger): Trigger => {
		const made = (trigger: Trigger) => {
			triggers.set(event, [...triggers.get(event) ?? [], trigger])
			return trigger
		}
		const [done, refused] = [uid(), uid()]
		const params = mirror?.params ?? (r.chance(.4) ? [urgent] : [])
		const id = add('operation', { key, title: key, ...(params.length > 0 ? { params } : {}), outcomes: [{ id: done, key: 'done', code: 'DONE', title: 'done', kind: 'success', changes: [], events: [{ lifecycleId: lifecycle, event, whenUnavailable: refused }] }, { id: refused, key: 'refused', code: 'REFUSED', title: 'refused', kind: 'failure', changes: [] }] })
		// 決定結果的表直接讀好幾個操作共用的來源（也讀反過來的值）；條件則各自是一個 Predicate。
		if (mirror ? mirror.table !== undefined : r.chance(.5)) {
			const simple = r.chance(.5)
			const columns = mirror?.table?.inputs ?? (simple ? [{ predicate: sealIn }] : [r.pick<Node>([stateColumn, ...predicates.map(item => ({ predicate: item })), ...booleans]), ...(r.chance(.4) ? [r.pick<Node>(booleans)] : [])].filter((item, at, list) => list.findIndex(other => JSON.stringify(other) === JSON.stringify(item)) === at))
			const rules = mirror?.table?.rules.map(item => ({ ...item, then: item.then.map(value => !value) })) ?? (simple ? [{ when: [r.chance(.5)], then: [true] }, { when: [undefined], then: [false] }] : undefined)
			return made({ params, conditions: [], table: table(columns, 1, () => ({ rule: { anchors: [{ operationId: id, kind: 'condition' }] } }), false, [refused, done], rules).table })
		}
		// 狀態和別的值一起決定的條件要常出現：狀態代進去之後剩下那個值；參數每次呼叫各自取值。
		// 沒有參數時換成好幾個地方共用的 Predicate（決策表的 guard 也有它的欄，見 `guard`）。
		const other = params.length > 0 ? { op: 'eq', args: [{ noun: urgent }, bool(true)] } : { predicate: enough }
		const mixed = (value: boolean) => [{ op: 'all', args: [r.chance(.5) ? inState() : { op: r.pick(['gte', 'lt', 'eq', 'neq']), args: [{ formula: level }, int(r.n(3))] }, value ? other : { op: 'not', args: [other] }] }]
		const conditions = mirror ? r.chance(.6) ? mixed(false) : [{ op: 'not', args: [mirror.conditions[0]] }] : r.chance(.6) ? mixed(true) : Array.from({ length: 1 + r.n(2) }, () => condition(2))
		for (const node of conditions) {
			const predicateId = uid()
			rule({ anchors: [{ operationId: id, kind: 'condition', outcome: refused, predicate: predicateId }], expression: { predicates: { [predicateId]: { key: `c${count}`, predicate: node } } } })
		}
		return made({ params, conditions })
	}
	const [damage, repair, send, inspect] = publicEvents.map(item => item.id) as [string, string, string, string]
	if (r.chance(.6)) guard(damage)
	if (r.chance(.3)) guard(repair)
	// 送到 trip 的事件大多由操作觸發，有時是只有 guard 表的環境事件。
	let first: Trigger | undefined
	for (const [key, event] of [['doSend', send], ['doInspect', inspect]] as const) {
		if (r.chance(.15)) guard(event)
		else {
			first = operation(key, event, first && r.chance(.7) ? first : undefined)
			if (r.chance(.2)) operation(`${key}Again`, event)
		}
	}
	const root = uid()
	const machineData = (key: string, of: Machine, events: readonly string[], keys: readonly string[]) => ({ key, kind: 'fsm', initial: of.initial, states: Object.fromEntries(of.states.map((state, at) => [state, { key: `${key}${at}`, ...(of.moves.get(state)!.size > 0 ? { on: Object.fromEntries(of.moves.get(state)!) } : {}) }])), events: Object.fromEntries(events.map((event, at) => [event, { key: keys[at]! }])) })
	add('lifecycle', { subject: { title: 'L', summary: 's' }, root, machines: {
		[root]: { key: 'parcel', kind: 'composition', events: Object.fromEntries(publicEvents.map(item => [item.id, { key: item.key, dispatch: [{ member: item.machine.member, event: item.event }], ...(guards.has(item.id) ? { condition: true } : {}) }])), members: { [seal.member]: { key: 'seal', machine: seal.id }, [trip.member]: { key: 'trip', machine: trip.id } } },
		[seal.id]: machineData('s', seal, sealed.events, ['damage', 'repair']),
		[trip.id]: machineData('t', trip, traveled.events, ['send', 'inspect']),
	} }, lifecycle)
	return { resources, lifecycle, seal, trip, nouns, definitions, outputs, events: publicEvents.map(item => ({ ...item, ...(guards.has(item.id) ? { guard: guards.get(item.id)! } : {}), ...(triggers.has(item.id) ? { triggers: triggers.get(item.id)! } : {}) })) }
}

const DIRECTORIES: Readonly<Record<string, string>> = { noun: 'nouns', rule: 'rules', feature: 'features', lifecycle: 'lifecycles', operation: 'operations' }
function indexOf(spec: Spec) {
	const files = new Map(spec.resources.map(item => [`semantic/${DIRECTORIES[item.kind]}/${item.id}.json`, Buffer.from(JSON.stringify({ id: item.id, ...item.data }))]))
	const names = [...files.keys()].sort()
	clearDerivedIndexCache()
	return buildDerivedIndex({
		list: async (directory: string) => names.filter(name => name.startsWith(`${directory}/`)).map(path => ({ path, regular: true, size: files.get(path)!.length, stamp: createHash('sha1').update(files.get(path)!).digest('hex') })),
		read: async (paths: readonly string[]) => new Map(paths.flatMap(path => files.has(path) ? [[path, files.get(path)!] as const] : [])),
		digests: async () => new Map(),
	} as unknown as WorkspaceSnapshot, PRODUCT_WORKSPACE_INDEX)
}

const combinations = (names: readonly string[], values: ReadonlyMap<string, readonly Value[]>): readonly ReadonlyMap<string, Value>[] => names.reduce<readonly ReadonlyMap<string, Value>[]>((all, name) => all.flatMap(item => values.get(name)!.map(value => new Map([...item, [name, value]]))), [new Map()])

/** 照規格的意思走遍每一組名詞值的事件序列（最多 `depth` 步）：走得到的狀態和路徑。 */
function walk(spec: Spec, depth: number): Readonly<{ states: ReadonlySet<string>; paths: ReadonlyMap<string, readonly string[]> }> {
	const states = new Set<string>()
	const paths = new Map<string, readonly string[]>()
	for (const nouns of combinations([...spec.nouns.keys()], spec.nouns)) {
		const occurs = new Map<string, boolean>()
		const happens = (event: Spec['events'][number], at: ReadonlyMap<string, string>): boolean => {
			const key = `${event.id} ${[...at.values()].join(' ')}`
			const known = occurs.get(key)
			if (known !== undefined) return known
			const found = event.guard ? decide(spec, event.guard, { nouns, states: at })?.[0] === true
				: event.triggers ? event.triggers.some(trigger => combinations(trigger.params, spec.nouns).some(params => {
						const moment = { nouns: new Map([...nouns, ...params]), states: at }
						return trigger.table ? decide(spec, trigger.table, moment)?.[0] === true : trigger.conditions.every(condition => evaluate(spec, condition, moment) === true)
					}))
					: true
			occurs.set(key, found)
			return found
		}
		const step = (at: ReadonlyMap<string, string>, path: readonly string[]) => {
			for (const state of at.values()) states.add(state)
			paths.set(path.join(' '), path)
			if (path.length === depth) return
			for (const event of spec.events) {
				const { member, moves } = event.machine
				const target = moves.get(at.get(member)!)!.get(event.event)
				if (target !== undefined && happens(event, at)) step(new Map([...at, [member, target]]), [...path, event.id])
			}
		}
		step(new Map([[spec.seal.member, spec.seal.initial], [spec.trip.member, spec.trip.initial]]), [])
	}
	return { states, paths }
}

describe('the guard abstraction of small random specs', () => {
	it('never says a state or a path the spec reaches is unreachable', async () => {
		const random = rng(SEED)
		const seen = { applied: 0, unreachable: 0, paths: 0, wrong: [] as string[] }
		for (let at = 0; at < CASES; at++) {
			const spec = generate(random)
			const index = await indexOf(spec)
			const result = await guardAbstraction(spec.lifecycle, index.resources.find(item => item.id === spec.lifecycle)!.data, { world: indexWorld(index), lifecycles: indexLifecycleResolver(index) })
			if (!result.applied) continue
			seen.applied++
			const actual = walk(spec, 5)
			const names = new Map<string, string>([...spec.seal.states.map((state, order) => [`seal=s${order}`, state] as const), ...spec.trip.states.map((state, order) => [`trip=t${order}`, state] as const)])
			for (const finding of result.findings.filter(item => item.code === 'lifecycle.state_unreachable_under_guards')) {
				seen.unreachable++
				const name = finding.message.match(/The state (\S+)/u)![1]!
				expect(names.has(name)).toBe(true)
				if (actual.states.has(names.get(name)!)) seen.wrong.push(`case ${at}: ${name}`)
			}
			for (const path of actual.paths.values()) if (result.pathUnreachable(path.map(lifecycleCompiledName))) seen.wrong.push(`case ${at}: ${path.map(event => spec.events.find(item => item.id === event)!.key).join(', ')}`)
			seen.paths += actual.paths.size
		}
		expect(seen.wrong).toEqual([])
		// 對照真的有比到東西。
		if (process.env.GUARD_RANDOM_SEED === undefined) expect([seen.applied > CASES / 2, seen.unreachable > CASES / 5, seen.paths > CASES]).toEqual([true, true, true])
	})
})
