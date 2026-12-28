import { createHash } from 'node:crypto'

import { verifyLifecycleAssertions } from 'bedrock/lifecycle'
import { afterEach, describe, expect, it } from 'vitest'

import { buildDerivedIndex, clearDerivedIndexCache } from '../src/platform/derived-index/index'
import type { WorkspaceSnapshot } from '../src/platform/derived-index/snapshot'
import { analyzeExamples } from '../src/platform/semantic/examples-check'
import { guardAbstraction } from '../src/platform/semantic/guard-abstraction'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { defineLifecycleModel } from '../src/platform/semantic/lifecycle-check'
import { lifecycleCompiledName } from '../src/platform/semantic/lifecycle-elements'
import { lifecycleModelOf } from '../src/platform/semantic/lifecycle-model'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { rng, type Rng } from './support/random-spec'

// guard 抽象和例子列的小型窮舉對照（11 §7.4，D405、D463 (4)、D503 (3)、D523）：走得到的狀態和路徑不能說成走不到；例子列走的路徑成立得了的不能說矛盾，狀態就決定不成立的不能安靜通過。
// 隨機的小規格：一份合成的 Lifecycle（環境事件改 `seal`、操作觸發的事件改 `trip`），條件和決策表的 guard 讀狀態、名詞、Predicate、公式、決策表的輸出和由定義算出的名詞。
// 對照的一邊照規格的意思直接算（下面的 `evaluate`，不用產品的求值和抽象）：名詞的每一組值固定在整條路徑上（D405），參數每次呼叫各自取值（D463 (1)），從開頭走遍事件。
// 求不出值的不能說不會發生，照原本的分析走過去（11 §7.4，D565）：操作的條件、決定結果的表和環境事件的 guard 表都一樣；表沒有答案是沒有規則符合，或有一欄求不出值。
// 例子列另外用「名詞都不知道」算一次：這樣還是不成立的，就是狀態決定的。
// assertion 的結論另外用一種小規格對照（`generateUncertain`，D568）：每個來源各自取值，所以每一組值都做得到；求不出的邊每一種在不在都試，結論都一樣才是確定的。
// `GUARD_RANDOM_CASES` 調大規格的數量，`GUARD_RANDOM_SEED` 換種子。
const CASES = Number(process.env.GUARD_RANDOM_CASES ?? 150)
const SEED = Number(process.env.GUARD_RANDOM_SEED ?? 1)

afterEach(() => clearDerivedIndexCache())

type Node = Readonly<Record<string, unknown>>
/** 名詞沒給值。 */
const NONE: unique symbol = Symbol('none')
/** 不知道是什麼值（可能是求不出）。 */
const OPEN: unique symbol = Symbol('open')
type Value = boolean | number | typeof NONE | typeof OPEN
/** 一條路徑上固定的名詞值、這一刻的狀態，和這次呼叫的參數（蓋過名詞）。 */
type Moment = Readonly<{ nouns: ReadonlyMap<string, Value>; states: ReadonlyMap<string, string> }>
type Table = Readonly<{ inputs: readonly Node[]; rules: readonly Readonly<{ when: readonly (Value | string | undefined)[]; then: readonly (boolean | 'other')[] }>[] }>
/** 觸發事件的操作：條件都成立，決定結果的表（`table` 和 `more`）也都選到觸發它的結果（第一個輸出是 true）。`other` 是另一個成功的結果，在 `outcomes` 裡排在觸發它的前面或後面；表給它時寫 `'other'`。 */
type Trigger = Readonly<{ params: readonly string[]; conditions: readonly Node[]; table?: Table; more?: Table; other?: 'before' | 'after' }>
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

/** 運算式（存放格式）的值；求不出時是 undefined。照順序求值，前面的決定了後面的不求。有 {@link OPEN} 時，算得出來的表示不管它是什麼都不會是別的值。 */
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
		return decide(spec, table, moment)?.[at] as Value | undefined
	}
	if (node.op === 'if') {
		const condition = of(node.condition)
		return condition === undefined || condition === OPEN ? condition : of(condition ? node.then : node.else)
	}
	if (node.op === 'all' || node.op === 'any') {
		let open = false
		for (const item of node.args as readonly unknown[]) {
			const value = of(item)
			if (value === undefined) return open ? OPEN : undefined
			if (value === OPEN) open = true
			else if (value === (node.op === 'any')) return value
		}
		return open ? OPEN : node.op === 'all'
	}
	const args = (node.args as readonly unknown[]).map(of)
	if (node.op === 'isPresent') return args[0] === undefined || args[0] === OPEN ? args[0] : args[0] !== NONE
	if (args.includes(undefined) || args.includes(NONE)) return undefined
	if (args.includes(OPEN)) return OPEN
	const [left, right] = args as unknown as readonly [number, number]
	switch (node.op) {
		case 'not': return !left
		case 'eq': return left === right
		case 'neq': return left !== right
		case 'gte': return left >= right
		case 'lt': return left < right
		case 'add': return Number(left) + Number(right)
		default: throw new Error(`unknown node ${JSON.stringify(node)}`)
	}
}

/** 每一欄的值；求不出的是 undefined。 */
const columnsOf = (spec: Pick<Spec, 'definitions' | 'outputs'>, table: Table, moment: Moment) => table.inputs.map(input => input.lifecycleId === undefined ? evaluate(spec, input, moment) : moment.states.get((input.member as readonly string[])[0]!))

/** 第一條符合的規則給的輸出；欄求不出或沒有規則符合時是 undefined。不知道哪一條符合時，每個輸出是 {@link OPEN}，除非每一條可能的都一樣。 */
function decide(spec: Pick<Spec, 'definitions' | 'outputs'>, table: Table, moment: Moment): readonly (Value | 'other')[] | undefined {
	const values = columnsOf(spec, table, moment)
	if (values.includes(undefined)) return undefined
	const possible = table.rules.filter(rule => rule.when.every((cell, at) => cell === undefined || values[at] === OPEN || cell === values[at]))
	const certain = possible.findIndex(rule => rule.when.every((cell, at) => cell === undefined || cell === values[at]))
	if (possible.length === 0) return undefined
	const reached = possible.slice(0, certain + 1 || undefined)
	return reached[0]!.then.map((value, at) => (certain >= 0 || reached.length === 0) && reached.every(rule => rule.then[at] === value) ? value : OPEN)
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
	const note = noun('note', { ...INT, max: '1', optional: true })
	nouns.set(amount, [0, 1, 2]).set(flag, [false, true]).set(urgent, [false, true]).set(note, [NONE, 0, 1])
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
	/** 決策表算出的輸出；表常有缺口，有的還看參數。 */
	const answers: Node[] = []
	const condition = (depth: number): Node => {
		const kind = r.n(depth > 0 ? 10 : 6)
		if (kind < 2) return inState()
		if (kind < 4 && predicates.length > 0) return { predicate: r.pick(predicates) }
		// 可以不給的名詞：先問過有沒有給，或直接比（沒給時求不出值）。
		if (kind < 5 && r.chance(.3)) return r.chance(.3) ? { op: 'gte', args: [{ noun: note }, int(1)] } : { op: 'all', args: [{ op: 'isPresent', args: [{ noun: note }] }, { op: 'gte', args: [{ noun: note }, int(r.n(2))] }] }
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
	const table = (columns: readonly Node[], results: number, extra: (ids: Readonly<{ outputs: readonly string[] }>) => Record<string, unknown> = () => ({}), unusedLast = false, outcomes?: readonly [string, string, string?], given?: Table['rules'], answered = .8): Readonly<{ table: Table; outputs: readonly string[] }> => {
		const inputs = columns.map(source => ({ id: uid(), source }))
		const ids = Array.from({ length: results }, uid)
		const cells = columns.map((source, at) => unusedLast && at === columns.length - 1 ? [undefined] : source.lifecycleId === undefined ? [true, false, undefined] : [...seal.states, undefined])
		const rules: Table['rules'][number][] = given ? [...given] : Array.from({ length: 1 + r.n(3) }, () => ({ when: cells.map(options => r.pick<Value | string | undefined>(options)), then: ids.map(() => outcomes?.[2] !== undefined && r.chance(.5) ? 'other' : r.chance(.5)) }))
		if (!given && r.chance(answered)) rules.push({ when: columns.map(() => undefined), then: ids.map(() => outcomes?.[2] !== undefined && r.chance(.5) ? 'other' : r.chance(.5)) })
		rule({ decisionTable: { id: uid(), key: `t${count}`, inputs, outputs: ids.map((id, at) => ({ id, key: `o${at}`, type: outcomes ? { outcome: true } : BOOL })), hitPolicy: 'first', rules: rules.map((item, at) => ({ id: uid(), key: `r${at}`, when: Object.fromEntries(item.when.flatMap((cell, column) => cell === undefined ? [] : [[inputs[column]!.id, cell]])), then: Object.fromEntries(item.then.map((value, output) => [ids[output]!, outcomes ? outcomes[value === 'other' ? 2 : value ? 1 : 0] : value])) })), ...extra({ outputs: ids }).table as object }, ...extra({ outputs: ids }).rule as object })
		return { table: { inputs: columns, rules }, outputs: ids }
	}
	const enough = predicate({ op: 'gte', args: [{ noun: amount }, int(1 + r.n(2))] })
	const sealIn = predicate(inState())
	// 只看狀態的公式：拿去比較時狀態就決定得出來。
	const level = formula({ op: 'if', condition: inState(), then: int(r.n(3)), else: int(r.n(3)) })
	// 同時看狀態和參數（別的操作是名詞）的公式：有的狀態就決定了，有的要看參數。
	const hurried = formula({ op: 'if', condition: { op: 'all', args: [inState(), { op: 'eq', args: [{ noun: urgent }, bool(true)] }] }, then: int(1 + r.n(2)), else: int(r.n(2)) })
	// 可能求不出值的 Predicate（沒有先問有沒有給），有的還看狀態：環境事件的 guard 表常讀它。
	const noted = predicate(r.chance(.5) ? { op: 'gte', args: [{ noun: note }, int(1)] } : { op: r.pick(['all', 'any']), args: r.chance(.5) ? [{ op: 'gte', args: [{ noun: note }, int(1)] }, inState()] : [inState(), { op: 'gte', args: [{ noun: note }, int(1)] }] })
	if (r.chance(.5)) predicate(condition(1))
	if (r.chance(.3)) formula({ op: 'if', condition: condition(0), then: { noun: amount }, else: { op: 'if', condition: { op: 'eq', args: [{ noun: urgent }, bool(true)] }, then: int(r.n(3)), else: int(r.n(3)) } })
	if (r.chance(.7)) {
		const made = table(r.chance(.5) ? [stateColumn] : [stateColumn, r.pick<Node>([{ predicate: predicates[0]! }, { noun: flag }, { noun: urgent }])], 1, undefined, false, undefined, undefined, .4)
		outputs.set(made.outputs[0]!, { table: made.table, at: 0 })
		booleans.push({ output: made.outputs[0]! })
		answers.push({ output: made.outputs[0]! })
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
		const columns = [...new Set([r.pick<Node>([{ noun: flag }, { noun: urgent }]), ...(r.chance(.3) ? [stateColumn] : []), { predicate: r.chance(.4) ? enough : r.chance(.4) ? noted : r.pick(predicates) }])]
		guards.set(event, table(columns, 2, ({ outputs: [breaks] }) => ({ table: { guards: [{ event, output: breaks, values: [true] }] }, rule: { anchors: [{ lifecycleId: lifecycle, event, kind: 'condition' }] } }), r.chance(.3)).table)
	}
	/** `mirror` 是另一個操作：讀同樣的來源、要相反的值。同一條路徑先後要相反的值時，把會變的當成不變就會說成走不到。 */
	const operation = (key: string, event: string, mirror?: Trigger): Trigger => {
		const made = (trigger: Trigger) => {
			const all = other ? { ...trigger, other: other.at } : trigger
			triggers.set(event, [...triggers.get(event) ?? [], all])
			return all
		}
		const [done, refused] = [uid(), uid()]
		const [useTable, useOther] = [mirror ? mirror.table !== undefined : r.chance(.5), r.chance(.4)]
		const other = !mirror && useTable && useOther ? { id: uid(), at: r.pick(['before', 'after'] as const) } : undefined
		const extra = (at: 'before' | 'after') => other?.at === at ? [{ id: other.id, key: 'other', code: 'OTHER', title: 'other', kind: 'success', changes: [] }] : []
		const params = mirror?.params ?? (r.chance(.4) ? [urgent, ...(r.chance(.3) ? [note] : [])] : r.chance(.1) ? [note] : [])
		const id = add('operation', { key, title: key, ...(params.length > 0 ? { params } : {}), outcomes: [...extra('before'), { id: done, key: 'done', code: 'DONE', title: 'done', kind: 'success', changes: [], events: [{ lifecycleId: lifecycle, event, whenUnavailable: refused }] }, ...extra('after'), { id: refused, key: 'refused', code: 'REFUSED', title: 'refused', kind: 'failure', changes: [] }] })
		// 決定結果的表直接讀好幾個操作共用的來源（也讀反過來的值）；條件則各自是一個 Predicate。
		if (useTable) {
			const simple = r.chance(.5)
			const columns = mirror?.table?.inputs ?? (simple ? [{ predicate: r.chance(.7) ? sealIn : noted }] : [r.pick<Node>([stateColumn, ...predicates.map(item => ({ predicate: item })), ...booleans]), ...(r.chance(.4) ? [r.pick<Node>(booleans)] : [])].filter((item, at, list) => list.findIndex(other => JSON.stringify(other) === JSON.stringify(item)) === at))
			const rules = mirror?.table?.rules.map(item => ({ ...item, then: item.then.map(value => !value) })) ?? (simple ? [{ when: [r.chance(.5)], then: [true] }, { when: [undefined], then: [false] }] : undefined)
			const deciding = (on: readonly Node[], given?: Table['rules']) => table(on, 1, () => ({ rule: { anchors: [{ operationId: id, kind: 'condition' }] } }), false, [refused, done, other?.id], given, other ? .4 : .8).table
			const main = deciding(columns, rules)
			// 常有另一條 Rule 讀同一欄：另一張表，或直接是那一欄的 Predicate 的條件。一條沒有答案時，不能拿它的欄說兩條衝突（D565 (2)）。
			const shared = r.pick(columns)
			if (r.chance(.3)) return made({ params, conditions: [], table: main, more: deciding([shared, r.pick<Node>([{ noun: flag }, { predicate: noted }, { predicate: enough }])].filter((item, at, all) => all.findIndex(other => JSON.stringify(other) === JSON.stringify(item)) === at)) })
			if (typeof shared.predicate === 'string' && r.chance(.4)) {
				const node = r.chance(.5) ? shared : { op: 'not', args: [shared] }
				const predicateId = uid()
				rule({ anchors: [{ operationId: id, kind: 'condition', outcome: refused, predicate: predicateId }], expression: { predicates: { [predicateId]: { key: `c${count}`, predicate: node } } } })
				return made({ params, conditions: [node], table: main })
			}
			return made({ params, conditions: [], table: main })
		}
		// 狀態和別的值一起決定的條件要常出現：狀態代進去之後剩下那個值；參數每次呼叫各自取值。
		// 沒有參數時換成好幾個地方共用的 Predicate（決策表的 guard 也有它的欄，見 `guard`）。
		const shared = params.length > 0 ? { op: 'eq', args: [{ noun: urgent }, bool(true)] } : { predicate: r.chance(.6) ? enough : noted }
		// 有時再加上決策表的輸出：它沒有答案時整條求不出。
		const mixed = (value: boolean) => [{ op: r.chance(.8) ? 'all' : 'any', args: [...(answers.length > 0 && r.chance(.6) ? [{ op: 'eq', args: [r.pick(answers), bool(r.chance(.5))] }] : []), r.chance(.5) ? inState() : { op: r.pick(['gte', 'lt', 'eq', 'neq']), args: [{ formula: r.chance(.5) ? level : hurried }, int(r.n(3))] }, value ? shared : { op: 'not', args: [shared] }] }]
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
		if (r.chance(.25)) guard(event)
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
function indexOf(spec: Pick<Spec, 'resources'>) {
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

/** 觸發事件的一個操作在這一刻會不會觸發它；`moment` 已經帶了參數。有一條條件不成立就不會，別的求不求得出都一樣。決定結果的表沒有答案時不知道（表的缺口另外報，推出的 guard 當成都可能）；怎麼填都選不到的表就是不會。 */
const triggered = (spec: Spec, trigger: Trigger, moment: Moment): Value | undefined => {
	const tables = trigger.other ? [selected(spec, trigger, moment)] : [trigger.table, trigger.more].flatMap(table => table ? [decide(spec, table, moment)?.[0] as Value | undefined ?? (canSelect(spec, table) ? OPEN : false)] : [])
	const values = [...tables, ...trigger.conditions.map(condition => whole(spec, condition, moment))]
	return values.includes(false) ? false : values.includes(undefined) ? undefined : values.includes(OPEN) ? OPEN : true
}

/**
 * 有兩個成功的結果時，表選不選得到觸發事件的那一個（D489 (2)）：有一張表給失敗就不是；都給成功的取 `outcomes` 裡排在前面的；都沒給時哪一個都可能。沒有規則符合的表
 * 是什麼都沒給；有一欄求不出的表可能給它給得出的任何一個，有缺口時也可能什麼都沒給。
 */
const selected = (spec: Spec, { table, more, other }: Trigger, moment: Moment): Value => {
	const all = [table, more].flatMap(item => item ? [item] : []).reduce<readonly (readonly (boolean | 'other' | undefined)[])[]>((rows, item) => {
		const found = decide(spec, item, moment)?.[0]
		const known = found === undefined ? columnsOf(spec, item, moment).every(value => value !== undefined && value !== OPEN) : found !== OPEN
		return rows.flatMap(row => (known ? [found as boolean | 'other' | undefined] : givenBy(spec, item)).map(value => [...row, value]))
	}, [[]])
	const results = new Set(all.flatMap(row => row.includes(false) ? [false] : row.includes(true) && row.includes('other') ? [other === 'after'] : row.includes(true) ? [true] : row.includes('other') ? [false] : [true, false]))
	return results.size === 1 ? [...results][0]! : OPEN
}

/** 有沒有哪一種欄的值讓表選到觸發事件的結果，或沒有規則符合。 */
const canSelect = (spec: Spec, table: Table): boolean => givenBy(spec, table).some(value => value !== false)

/** 表給得出的結果；`undefined` 是有缺口。欄都是狀態或 boolean，當成各自取值。 */
const givenBy = (spec: Spec, table: Table): readonly (boolean | 'other' | undefined)[] => [...new Set(table.inputs.reduce<readonly (readonly (Value | string)[])[]>((all, input) => all.flatMap(item => (input.lifecycleId === undefined ? [true, false] : spec.seal.states).map(value => [...item, value])), [[]])
	.map(values => table.rules.find(rule => rule.when.every((cell, at) => cell === undefined || cell === values[at]))?.then[0]))]

/** 一整個條件的值：沿定義讀到的決策表輸出有一個沒有答案，整個就求不出，不看順序和用不用得到（11 §7.4 的求值規則）。 */
function whole(spec: Pick<Spec, 'definitions' | 'outputs'>, condition: Node, moment: Moment): Value | undefined {
	const read = new Set<string>()
	const visit = (node: unknown): void => {
		if (typeof node !== 'object' || node === null) return
		for (const [key, value] of Object.entries(node)) {
			if (typeof value !== 'string') visit(value)
			else if (key === 'output') read.add(value)
			else if (key === 'noun' || key === 'predicate' || key === 'formula') visit(spec.definitions.get(value))
		}
	}
	visit(condition)
	return [...read].some(output => evaluate(spec, { output }, moment) === undefined) ? undefined : evaluate(spec, condition, moment)
}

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
			const found = event.guard ? decide(spec, event.guard, { nouns, states: at })?.[0] !== false
				: event.triggers ? event.triggers.some(trigger => combinations(trigger.params, spec.nouns).some(params => triggered(spec, trigger, { nouns: new Map([...nouns, ...params]), states: at }) !== false))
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
	}, Number(process.env.GUARD_RANDOM_TIMEOUT ?? 120_000))

	it('never contradicts an example row that can happen, and never lets one the state rules out pass in silence', async () => {
		const random = rng(SEED + 1)
		const seen = { steps: 0, mismatches: 0, unanswered: 0, withoutAnswer: 0, ruledOut: 0, wrong: [] as string[] }
		for (let at = 0; at < CASES; at++) {
			const spec = generate(random)
			const index = await indexOf(spec)
			const world = indexWorld(index)
			const names = [...spec.nouns.keys()]
			const values = combinations(names, spec.nouns)
			const columns = names.map((noun, order) => ({ id: `01900000-0000-7000-8001-${String(order).padStart(12, '0')}`, source: { noun } }))
			for (let turn = 0; turn < 3; turn++) {
				// 照狀態圖走幾步，不管條件。
				const path: Spec['events'][number][] = []
				const states = [new Map([[spec.seal.member, spec.seal.initial], [spec.trip.member, spec.trip.initial]])]
				while (path.length < 4) {
					const now = states.at(-1)!
					const open = spec.events.filter(event => event.machine.moves.get(now.get(event.machine.member)!)!.has(event.event))
					if (open.length === 0) break
					const event = random.pick(open)
					path.push(event)
					states.push(new Map([...now, [event.machine.member, event.machine.moves.get(now.get(event.machine.member)!)!.get(event.event)!]]))
				}
				const rows = values.map((row, order) => ({ id: `01900000-0000-7000-8002-${String(order).padStart(12, '0')}`, source: 'requirement', values: Object.fromEntries(columns.map(({ id, source }) => {
					const value = row.get(source.noun)!
					return [id, value === NONE ? null : typeof value === 'number' ? String(value) : value as boolean]
				})), expect: {} }))
				const result = await analyzeExamples({ title: 's', given: [], when: [], then: [], demonstrates: [], eventPath: { lifecycleId: spec.lifecycle, events: path.map(item => item.id) }, examples: { inputs: columns, expects: [], rows } } as never, false, { world, lifecycles: (id: string) => world.lifecycle(id), lifecycleDomains: indexLifecycleResolver(index), fixture: () => undefined } as never)
				expect(result.usable).toBe(true)
				for (const [step, event] of path.entries()) {
					if (!event.triggers) continue
					const moment = { nouns: new Map<string, Value>(names.map(name => [name, OPEN])), states: states[step]! }
					const ruledOut = event.triggers.every(trigger => [false, undefined].includes(triggered(spec, trigger, moment) as false | undefined))
					const about = result.findings.filter(item => new RegExp(`at step ${step}\\b`, 'u').test(item.message))
					for (const [order, nouns] of values.entries()) {
						const found = about.filter(item => `${item.path}/`.includes(`/rows/${order}/`)).map(item => item.code)
						const results = event.triggers.flatMap(trigger => combinations(trigger.params, spec.nouns).map(params => triggered(spec, trigger, { nouns: new Map([...nouns, ...params]), states: states[step]! })))
						const happens = results.includes(true)
						// 沒有參數時這一列就決定了；有參數時不試各種參數合起來成不成立，只有狀態就決定的才一定要報。
						const fixed = event.triggers.every(trigger => trigger.params.length === 0) && !results.includes(OPEN)
						seen.steps++
						if (ruledOut) seen.ruledOut++
						if (results.every(value => value === undefined)) seen.withoutAnswer++
						if (found.includes('example.mismatch')) seen.mismatches++
						else if (found.length > 0) seen.unanswered++
						const where = `case ${at}, ${path.map(item => item.key).join(' ')}, step ${step}, row ${order}`
						if (happens && found.includes('example.mismatch')) seen.wrong.push(`contradicted: ${where}`)
						// 求不出值的不能說成不成立；好幾條條件時，先不成立的那一條就決定了，不比。
						if (found.includes('example.mismatch') && results.every(value => value === undefined) && event.triggers.every(trigger => trigger.conditions.length === 1)) seen.wrong.push(`unanswered but contradicted: ${where}`)
						// 決定結果的表沒有答案（有的參數讓它求不出也算）時也不能說不成立（D565）。
						if (found.includes('example.mismatch') && results.includes(OPEN)) seen.wrong.push(`no answer but contradicted: ${where}`)
						if ((ruledOut || (fixed && !happens)) && found.length === 0) seen.wrong.push(`silent: ${where}`)
					}
				}
			}
		}
		expect(seen.wrong.slice(0, 10)).toEqual([])
		if (process.env.GUARD_RANDOM_SEED === undefined) expect([seen.steps > CASES * 20, seen.mismatches > CASES * 5, seen.ruledOut > CASES * 5, seen.withoutAnswer > CASES]).toEqual([true, true, true, true])
	}, Number(process.env.GUARD_RANDOM_TIMEOUT ?? 120_000))
})

/** 一條邊在一組值和一個狀態上：在、不在，或求不出來。 */
type Edge = 'present' | 'absent' | 'unknown'
type Truth = boolean | undefined
/** 一個來源的值：給一組獨立的值和現在的狀態。 */
type Source = Readonly<{ id: string; at: (values: readonly Truth[], state: string) => Truth }>
/** 讀參數、一定有值的來源在這個位置：每次呼叫各自取值。 */
const PARAM = -1
type Uncertain = Readonly<{ resources: Spec['resources']; lifecycle: string; sources: number; states: readonly string[]; moves: ReadonlyMap<string, ReadonlyMap<string, string>>; edge: (event: string, values: readonly Truth[], state: string) => Edge }>

/** 一份單一狀態圖：每個事件的條件各讀一兩個來源。來源是各自讀一個可以不給的名詞的 Predicate（沒給時求不出，給了時兩種值都有），有的還看狀態。 */
function generateUncertain(r: Rng): Uncertain {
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
	const [lifecycle, root] = [uid(), uid()]
	const states = Array.from({ length: 3 + r.n(2) }, uid)
	const events = Array.from({ length: 3 + r.n(2) }, uid)
	const moves = new Map(states.map(state => [state, new Map<string, string>()]))
	for (const [at, event] of events.entries()) {
		// 前幾個事件連成一條線，走得遠；其他的隨機。
		if (at + 1 < states.length) moves.get(states[at]!)!.set(event, states[at + 1]!)
		for (const state of states) if (r.chance(.3) && !moves.get(state)!.has(event)) moves.get(state)!.set(event, r.pick(states))
	}
	const sources: Source[] = Array.from({ length: 3 }, (_, at) => {
		const noun = add('noun', { key: `n${at}`, title: `n${at}`, definition: text, type: { type: 'integer', min: '0', max: '1', optional: true } })
		const id = uid()
		const given = { op: 'gte', args: [{ noun }, { literal: { type: 'integer', value: '1' } }] }
		const [op, inside] = [r.pick(['all', 'any'] as const), r.pick(states)]
		const followed = r.chance(.3)
		rule({ expression: { predicates: { [id]: { key: `p${at}`, predicate: followed ? { op, args: [{ state: { lifecycleId: lifecycle }, in: [inside] }, given] } : given } } } })
		return { id, at: (values, state) => !followed ? values[at] : (state === inside) === (op === 'any') ? op === 'any' : values[at] }
	})
	const conditions = new Map<string, ((values: readonly Truth[], state: string) => Edge)[]>()
	const guarded = new Set<string>()
	/** 第一條符合的規則；`undefined` 是沒有規則符合，`'unanswered'` 是有一欄求不出。 */
	const table = (read: readonly Source[], outputType: unknown, cell: (hit: boolean) => unknown, extra: (output: string) => Readonly<{ table?: object; rule: object }>) => {
		const rules = Array.from({ length: 1 + r.n(3) }, () => ({ when: read.map(() => r.pick([true, false, undefined])), hit: r.chance(.5) }))
		const [output, inputs] = [uid(), read.map(source => ({ id: uid(), source: { predicate: source.id } }))]
		rule({ decisionTable: { id: uid(), key: `t${count}`, inputs, outputs: [{ id: output, key: 'o', type: outputType }], hitPolicy: 'first', rules: rules.map((item, at) => ({ id: uid(), key: `r${at}`, when: Object.fromEntries(item.when.flatMap((value, column) => value === undefined ? [] : [[inputs[column]!.id, value]])), then: { [output]: cell(item.hit) } })), ...extra(output).table }, ...extra(output).rule })
		const answer = (row: readonly Truth[]) => rules.find(item => item.when.every((value, column) => value === undefined || value === row[column]))?.hit
		const all = read.reduce<readonly (readonly boolean[])[]>((rows) => rows.flatMap(row => [[...row, true], [...row, false]]), [[]])
		return { gives: all.some(row => answer(row) === true), possible: all.some(row => answer(row) !== false), sure: all.every(row => answer(row) === true), always: all.every(row => answer(row) !== false), at: (values: readonly Truth[], state: string) => {
			const row = read.map(source => source.at(values, state))
			return row.includes(undefined) ? 'unanswered' as const : answer(row)
		} }
	}
	/** 狀態和參數一起決定的分數：每個狀態、每次呼叫都有值，但是狀態代不進去（11 §7.4 投影掉）。 */
	const amount = add('noun', { key: 'amount', title: 'amount', definition: text, type: { type: 'integer', min: '0', max: '1' } })
	const [points, stateColumn, amountColumn, calling] = [uid(), uid(), uid(), uid()]
	rule({ decisionTable: { id: uid(), key: 'graded', inputs: [{ id: stateColumn, source: { lifecycleId: lifecycle } }, { id: amountColumn, source: { noun: amount } }], outputs: [{ id: points, key: 'points', type: { type: 'integer', min: '0', max: '9' } }], hitPolicy: 'first', rules: [{ id: uid(), key: 'a', when: { [stateColumn]: states[0], [amountColumn]: '1' }, then: { [points]: '5' } }, { id: uid(), key: 'b', when: { [amountColumn]: '1' }, then: { [points]: '3' } }, { id: uid(), key: 'c', when: {}, then: { [points]: '0' } }] } })
	rule({ expression: { predicates: { [calling]: { key: 'calling', predicate: { op: 'gte', args: [{ output: points }, { literal: { type: 'integer', value: '2' } }] } } } } })
	/**
	 * 一個操作有兩個結果都觸發事件：成功的 `sent`，和另一個成功或失敗的 `also`；條件和表都可能給 `also` 或不觸發的 `other`。
	 * 不管求不出的條件成不成立、沒有答案的表給哪一個，都有一次呼叫會觸發才是在；都沒有才是不在（D568）。
	 */
	const joined = (event: string, read: readonly Source[]) => {
		const [sent, also, other, gone] = [uid(), uid(), uid(), uid()]
		const [failing, early] = [r.chance(.5), r.chance(.5)]
		const triggers = { changes: [], events: [{ lifecycleId: lifecycle, event, whenUnavailable: gone }] }
		const second = { id: also, key: 'also', code: 'ALSO', title: 'also', kind: failing ? 'failure' : 'success', ...triggers }
		const outcomes = [
			{ id: sent, key: 'sent', code: 'SENT', title: 'sent', kind: 'success', ...triggers },
			...(early ? [second] : []),
			{ id: other, key: 'other', code: 'OTHER', title: 'other', kind: 'failure', changes: [] },
			...(early ? [] : [second]),
			{ id: gone, key: 'gone', code: 'GONE', title: 'gone', kind: 'failure', changes: [] },
		]
		const id = add('operation', { key: `o${count}`, title: 'o', params: [amount], outcomes })
		const columns = [...read.map(source => ({ predicate: source.id, source: sources.indexOf(source) })), ...(r.chance(.5) ? [{ predicate: calling, source: PARAM }] : [])]
		const conditions = [...columns, ...columns].filter(() => r.chance(.3)).map(column => ({ ...column, gives: failing && r.chance(.6) ? also : other }))
		for (const condition of conditions) rule({ anchors: [{ operationId: id, kind: 'condition', outcome: condition.gives, predicate: condition.predicate }] })
		const inputs = columns.map(column => ({ id: uid(), source: { predicate: column.predicate } }))
		// 最後一列什麼都符合：沒有缺口。
		const rules = !failing || r.chance(.6) ? [...Array.from({ length: 1 + r.n(2) }, () => columns.map(() => r.pick([true, false, undefined]))), columns.map(() => undefined)].map(when => ({ when, gives: r.pick([sent, also, sent, also, other]) })) : []
		const output = uid()
		if (rules.length > 0) rule({ anchors: [{ operationId: id, kind: 'condition' }], decisionTable: { id: uid(), key: `t${count}`, inputs, outputs: [{ id: output, key: 'o', type: { outcome: true } }], hitPolicy: 'first', rules: rules.map((item, at) => ({ id: uid(), key: `r${at}`, when: Object.fromEntries(item.when.flatMap((value, column) => value === undefined ? [] : [[inputs[column]!.id, value]])), then: { [output]: item.gives } })) } })
		const answer = (row: readonly Truth[]) => rules.find(item => item.when.every((value, column) => value === undefined || value === row[column]))?.gives
		const given = [...new Set(combinations(columns.map((_, at) => String(at)), new Map(columns.map((_, at) => [String(at), [true, false]]))).map(row => answer(columns.map((_column, at) => row.get(String(at)) as boolean))))]
		const rank = (outcome: string) => outcomes.findIndex(item => item.id === outcome)
		const fails = new Set([other, ...(failing ? [also] : [])])
		return (values: readonly Truth[], state: string): Edge => {
			const open = read.filter(source => source.at(values, state) === undefined)
			const silent = rules.length > 0 && open.length > 0
			const ways = combinations(open.map(source => source.id), new Map(open.map(source => [source.id, [true, false]]))).flatMap(way => (silent ? given : [undefined]).map((answered) => {
				const calls = [true, false].map((call) => {
					const valueOf = ({ source }: { source: number }) => source === PARAM ? call : sources[source]!.at(values, state) ?? way.get(sources[source]!.id) as boolean
					const got = [...conditions.flatMap(condition => valueOf(condition) ? [] : [condition.gives]), ...(rules.length === 0 ? [] : [silent ? answered! : answer(columns.map(valueOf))!])]
					const failed = got.filter(outcome => fails.has(outcome)).sort((left, right) => rank(left) - rank(right))[0]
					return failed !== other
				})
				return calls.includes(true)
			}))
			return ways.every(Boolean) ? 'present' : ways.some(Boolean) ? 'unknown' : 'absent'
		}
	}
	const pick = () => r.chance(.5) ? [r.pick(sources)] : sources.filter((_, at) => at !== r.n(3)).slice(0, 2)
	/** `several`：多一個成功的結果，在觸發事件的那一個前面或後面；選到它和選到失敗一樣，不會觸發。 */
	const operation = (event: string, failing: boolean, several = false) => {
		const [done, other, gone, held, first] = [uid(), uid(), uid(), several ? uid() : undefined, several && r.chance(.5)]
		const extra = (at: boolean) => held !== undefined && first === at ? [{ id: held, key: 'held', code: 'HELD', title: 'held', kind: 'success', changes: [] }] : []
		const triggers = { events: [{ lifecycleId: lifecycle, event, whenUnavailable: gone }] }
		const id = add('operation', { key: `o${count}`, title: 'o', outcomes: [
			...extra(true),
			{ id: failing ? other : done, key: 'done', code: 'DONE', title: 'done', kind: 'success', changes: [], ...(failing ? {} : triggers) },
			...extra(false),
			{ id: failing ? done : other, key: 'other', code: 'OTHER', title: 'other', kind: 'failure', changes: [], ...(failing ? triggers : {}) },
			{ id: gone, key: 'gone', code: 'GONE', title: 'gone', kind: 'failure', changes: [] },
		] })
		return { id, done, other, held }
	}
	for (const event of events) {
		const made: ((values: readonly Truth[], state: string) => Edge)[] = []
		for (let turn = r.chance(.15) ? 2 : r.chance(.75) ? 1 : 0; turn > 0; turn--) {
			const kind = r.n(6)
			const read = pick()
			if (kind > 3) made.push(joined(event, read))
			else if (kind === 0) {
				const { id, other } = operation(event, false)
				for (const source of read) rule({ anchors: [{ operationId: id, kind: 'condition', outcome: other, predicate: source.id }] })
				made.push((values, state) => {
					const found = read.map(source => source.at(values, state))
					return found.includes(false) ? 'absent' : found.includes(undefined) ? 'unknown' : 'present'
				})
			}
			else if (kind < 3) {
				// 成功的結果：缺口照舊當成會觸發。失敗的結果：表給得出它時才由表決定，缺口不知道是不是它。
				const failing = kind === 2
				const { id, done, other, held } = operation(event, failing, !failing && r.chance(.4))
				// 常有另一條條件讀同一個來源（D565 (2)）。沒有答案時不管是哪一個結果都一樣的表，有沒有答案都一樣。
				const also = !failing && r.chance(.4) ? r.pick(read) : undefined
				if (also) rule({ anchors: [{ operationId: id, kind: 'condition', outcome: other, predicate: also.id }] })
				const { at, possible, gives, sure, always } = table(read, { outcome: true }, hit => hit ? done : held !== undefined && r.chance(.6) ? held : other, () => ({ rule: { anchors: [{ operationId: id, kind: 'condition' }] } }))
				made.push((values, state) => {
					const found = at(values, state)
					if (failing && !gives) return 'absent'
					const own: Edge = found === 'unanswered' ? !possible ? 'absent' : (failing ? sure : always) ? 'present' : 'unknown' : found === undefined ? failing ? 'unknown' : 'present' : found ? 'present' : 'absent'
					const met = also ? also.at(values, state) : true
					return own === 'absent' || met === false ? 'absent' : own === 'unknown' || met === undefined ? 'unknown' : 'present'
				})
			}
			else if (made.length === 0) {
				guarded.add(event)
				const { at } = table(read, { type: 'boolean' }, hit => hit, output => ({ table: { guards: [{ event, output, values: [true] }] }, rule: { anchors: [{ lifecycleId: lifecycle, event, kind: 'condition' }] } }))
				made.push((values, state) => {
					const found = at(values, state)
					return found === 'unanswered' ? 'unknown' : found === false ? 'absent' : 'present'
				})
				break
			}
		}
		if (made.length > 0) conditions.set(event, made)
	}
	const is = (state: string) => ({ kind: 'state', is: state })
	const some = () => ({ kind: 'any', of: [is(r.pick(states)), is(r.pick(states))] })
	const enabled = () => ({ kind: 'enabled', event: r.pick(events) })
	const assertions = [
		{ kind: 'invariant', assert: { kind: 'not', of: is(r.pick(states.slice(1))) } },
		{ kind: 'reachability', assert: is(r.pick(states.slice(1))) },
		{ kind: 'transition', event: r.pick(events), assert: { kind: 'not', of: is(r.pick(states)) } },
		{ kind: 'recoverability', assert: some() },
		{ kind: 'recoverability', when: is(r.pick(states)), assert: is(r.pick(states)), within: 1 + r.n(2) },
		{ kind: 'response', when: is(r.pick(states)), assert: some(), within: 1 + r.n(3) },
		{ kind: 'invariant', when: is(r.pick(states)), assert: r.pick([enabled(), { kind: 'not', of: enabled() }, { kind: 'not', of: { kind: 'deadEnd' } }]) },
		{ kind: 'reachability', assert: r.pick([enabled(), { kind: 'deadEnd' }, { kind: 'not', of: enabled() }]) },
	]
	add('lifecycle', { subject: { title: 'L', summary: 's' }, root, machines: { [root]: { key: 'm', kind: 'fsm', initial: states[0]!,
		states: Object.fromEntries(states.map((state, at) => [state, { key: `s${at}`, ...(moves.get(state)!.size > 0 ? { on: Object.fromEntries(moves.get(state)!) } : {}) }])),
		events: Object.fromEntries(events.map((event, at) => [event, { key: `e${at}`, ...(guarded.has(event) ? { condition: true } : {}) }])),
		assertions: Object.fromEntries(assertions.map((assertion, at) => [uid(), { key: `a${at}`, title: `a${at}`, necessary: true, ...assertion }])) } } }, lifecycle)
	return { resources, lifecycle, sources: 3, states, moves, edge: (event, values, state) => {
		const found = (conditions.get(event) ?? [() => 'present' as const]).map(of => of(values, state))
		// 兩個操作觸發同一個事件時，有一個會觸發就會發生。
		return found.includes('present') ? 'present' : found.includes('unknown') ? 'unknown' : 'absent'
	} }
}

describe('the assertions of small random specs whose conditions may have no value (D568)', () => {
	it('settles an assertion only when every way the uncertain edges can be agrees', async () => {
		const random = rng(SEED + 2)
		const seen = { compared: 0, pass: 0, fail: 0, incomplete: 0, careful: 0, wrong: [] as string[] }
		for (let at = 0; at < CASES; at++) {
			const spec = generateUncertain(random)
			const index = await indexOf(spec)
			const data = index.resources.find(item => item.id === spec.lifecycle)!.data
			const result = await guardAbstraction(spec.lifecycle, data, { world: indexWorld(index), lifecycles: indexLifecycleResolver(index) })
			if (!result.applied) continue
			const definition = defineLifecycleModel(lifecycleModelOf(data)!.compiled.config)
			if (!definition.valid) throw new Error('the generated Lifecycle is not valid')
			const all = spec.states.flatMap(state => [...spec.moves.get(state)!.keys()].map(event => ({ state, event, key: `${lifecycleCompiledName(state)} ${lifecycleCompiledName(event)}` })))
			const known = new Map<string, readonly boolean[]>()
			/** 只有 `present` 的邊時，每個 assertion 成不成立。 */
			const settle = (present: ReadonlySet<string>): readonly boolean[] => {
				const key = [...present].join(',')
				let found = known.get(key)
				if (!found) known.set(key, found = verifyLifecycleAssertions(definition, { allowTransition: query => present.has(`${Object.values(query.snapshot)[0] as string} ${query.event}`) }).results.map(item => item.status === 'pass'))
				return found
			}
			// 每一組值：不知道在不在的邊，每一種在不在都試。
			const perPoint: (readonly (readonly boolean[])[])[] = []
			const values: Truth[][] = [[]]
			for (let source = 0; source < spec.sources; source++) values.push(...values.splice(0).flatMap(row => [[...row, true], [...row, false], [...row, undefined]]))
			for (const row of values) {
				const edges = all.map(item => ({ ...item, edge: spec.edge(item.event, row, item.state) }))
				const [present, unknown] = [edges.filter(item => item.edge === 'present'), edges.filter(item => item.edge === 'unknown')]
				if (unknown.length > 8) break
				perPoint.push(Array.from({ length: 2 ** unknown.length }, (_, mask) => settle(new Set([...present, ...unknown.filter((_item, bit) => mask & 1 << bit)].map(item => item.key).sort()))))
			}
			if (perPoint.length < values.length) continue
			const statuses = [...result.assertions]
			expect(statuses).toHaveLength(8)
			const kinds = verifyLifecycleAssertions(definition).results.map(item => item.kind)
			for (const [order, [path, status]] of statuses.entries()) {
				const points = perPoint.map(ways => ways.every(way => way[order]) ? 'pass' : ways.some(way => way[order]) ? 'open' : 'fail')
				const expected = kinds[order] === 'reachability' ? points.includes('pass') ? 'pass' : points.includes('open') ? 'incomplete' : 'fail' : points.includes('fail') ? 'fail' : points.includes('open') ? 'incomplete' : 'pass'
				seen.compared++
				seen[status]++
				if (status === expected) continue
				// 結論要看好幾條不確定的邊怎麼搭配時可以說沒有查完（docs/plan/strictness.md）；走不走得到和每一步都對的不會。
				if (status === 'incomplete' && order > 2) seen.careful++
				else seen.wrong.push(`case ${at}: ${path} is ${status} instead of ${expected}`)
			}
		}
		expect(seen.wrong.slice(0, 10)).toEqual([])
		if (process.env.GUARD_RANDOM_SEED === undefined) expect([seen.compared > CASES * 4, seen.pass > CASES, seen.fail > CASES, seen.incomplete > CASES / 4, seen.careful < seen.incomplete / 4]).toEqual([true, true, true, true, true])
	}, Number(process.env.GUARD_RANDOM_TIMEOUT ?? 120_000))
})

/** 例子列的小規格裡，一個操作：條件和決定結果的表都讀 `sources` 的 key；表的 `then` 是觸發事件的成功（`true`）、也觸發的失敗（`'late'`）、另一個成功（`'other'`）或失敗（`false`）。 */
type RowThen = boolean | 'other' | 'late'
type RowTable = Readonly<{ columns: readonly string[]; rules: readonly Readonly<{ when: readonly (boolean | undefined)[]; then: RowThen }>[] }>
/** `late` 是也觸發的失敗在不觸發的失敗的前面或後面；`lates` 是不成立時給它的條件，其他的條件給不觸發的失敗。 */
type RowOperation = Readonly<{ params: readonly string[]; other?: 'before' | 'after'; late?: 'before' | 'after'; conditions: readonly string[]; lates: readonly string[]; tables: readonly RowTable[] }>
/** `rest` 是狀態代進去之後剩下的條件還讀的名詞（不讀狀態的就是全部）。 */
type RowSource = Readonly<{ node: Node; reads: readonly string[]; rest: readonly string[]; value: (...values: readonly Value[]) => boolean | undefined }>

/**
 * 一次呼叫會不會觸發事件（D565 (1)、(2)）：`of` 是每一欄的值，求不出是 undefined。求不出的條件和求不出的表補成每一種可能再合起來，都一樣才知道，不然是 undefined。
 * 每一欄都求得出、沒有規則符合的表是什麼都沒給。
 */
function rowTriggers({ other, late, conditions, lates, tables }: RowOperation, of: (source: string) => boolean | undefined): boolean | undefined {
	const first = ({ rules }: RowTable, values: readonly boolean[]) => rules.find(rule => rule.when.every((cell, at) => cell === undefined || cell === values[at]))?.then
	// 兩條條件讀同一個來源時一起成立或一起不成立。
	const parts: (readonly (readonly (RowThen | undefined)[])[])[] = [...new Set([...conditions, ...lates])].map((key) => {
		const value = of(key)
		const gives = [...(conditions.includes(key) ? [false] : []), ...(lates.includes(key) ? ['late' as const] : [])]
		return value === undefined ? [[], gives] : [value ? [] : gives]
	})
	for (const table of tables) {
		const values = table.columns.map(of)
		const every = (open: boolean) => table.columns.reduce<readonly (readonly boolean[])[]>((all, _, at) => all.flatMap(item => (open ? [true, false] : [values[at]!]).map(value => [...item, value])), [[]])
		const filled = every(values.includes(undefined))
		// 有缺口時，給得出 `late` 的表也可能就是它（D568）。
		const gives = [...new Set(filled.map(item => first(table, item)))]
		parts.push(gives.includes(undefined) && every(true).some(item => first(table, item) === 'late') ? [...gives.map(item => [item]), ['late' as const]] : gives.map(item => [item]))
	}
	const results = new Set(parts.reduce<readonly (readonly (RowThen | undefined)[])[]>((all, part) => all.flatMap(item => part.map(values => [...item, ...values])), [[]]).flatMap((given) => {
		if (given.includes(false)) return [late === 'before' && given.includes('late')]
		if (given.includes('late')) return [true]
		if (given.includes(true)) return [!given.includes('other') || other === 'after']
		if (given.includes('other')) return [false]
		// 什麼都沒給：合成沒有定下來，每一個成功的結果都當成選中（11 §7.4），缺口另外報。
		return [true]
	}))
	return results.size === 1 ? [...results][0] : undefined
}

describe('an example row whose operations read values it does not give, params and values that cannot be worked out', () => {
	it('says neither that the event happens nor that it cannot without knowing it', async () => {
		const r = rng(SEED + 2)
		const seen = { passed: 0, mismatched: 0, unanswered: 0, both: 0, joined: 0, wrong: [] as string[] }
		let careful = 0
		for (let at = 0; at < CASES * 4; at++) {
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
			// 備註和便條可以不給；拿沒有給的去比就求不出。
			const nouns = new Map<string, readonly Value[]>()
			const noun = (key: string, type: unknown, values: readonly Value[]) => {
				const id = add('noun', { key, title: key, definition: text, type })
				nouns.set(id, values)
				return id
			}
			const small = { type: 'integer', min: '0', max: '1', optional: true }
			const [note, memo] = ['note', 'memo'].map(key => noun(key, small, [NONE, 0, 1])) as [string, string]
			const [vip, gold] = ['vip', 'gold'].map(key => noun(key, { type: 'boolean' }, [false, true])) as [string, string]
			const sources = new Map<string, RowSource>()
			const predicate = (key: string, reads: readonly string[], node: Node, value: RowSource['value'], rest = reads) => {
				const id = uid()
				rule({ expression: { predicates: { [id]: { key, predicate: node } } } })
				sources.set(key, { node: { predicate: id }, reads, rest, value })
			}
			const atLeast = (id: string): Node => ({ op: 'gte', args: [{ noun: id }, { literal: { type: 'integer', value: '1' } }] })
			const isTrue = (id: string): Node => ({ op: 'eq', args: [{ noun: id }, { literal: { type: 'boolean', value: true } }] })
			for (const [key, id] of [['noted', note], ['memoed', memo]] as const) predicate(key, [id], atLeast(id), value => value === NONE ? undefined : value === 1)
			predicate('asked', [note], { op: 'all', args: [{ op: 'isPresent', args: [{ noun: note }] }, atLeast(note)] }, value => value === 1)
			for (const [key, id] of [['isVip', vip], ['isGold', gold]] as const) predicate(key, [id], isTrue(id), value => value === true)
			for (const [key, id] of [['vip', vip], ['gold', gold]] as const) sources.set(key, { node: { noun: id }, reads: [id], rest: [id], value: value => value === true })
			// 蓋子一直是關的，操作不改它。前面讀可以不給的那一段求不出，整條就求不出，就算狀態代進去之後剩下的條件不讀它。
			const [lifecycle, root, trip, lid, atTrip, atLid, sending, send, waiting, sent, shut, open] = Array.from({ length: 12 }, uid) as [string, string, string, string, string, string, string, string, string, string, string, string]
			const lidIs = (state: string): Node => ({ state: { lifecycleId: lifecycle, member: [atLid] }, in: [state] })
			const both = (first: Node, second: Node, id: string): Node => ({ op: 'all', args: [{ op: 'any', args: [first, second] }, isTrue(id)] })
			for (const [key, id, other] of [['early', memo, vip], ['earlyNote', note, gold]] as const) predicate(key, [id, other], both(atLeast(id), lidIs(shut), other), (value, then) => value === NONE ? undefined : then === true, [other])
			predicate('late', [memo, vip], both(lidIs(shut), atLeast(memo), vip), (_, then) => then === true, [vip])
			predicate('opened', [memo, vip], both(atLeast(memo), lidIs(open), vip), (value, then) => value === NONE ? undefined : value === 1 && then === true)
			add('lifecycle', { subject: { title: 'L', summary: 's' }, root, machines: {
				[root]: { key: 'parcel', kind: 'composition', events: { [send]: { key: 'send', dispatch: [{ member: atTrip, event: sending }] } }, members: { [atTrip]: { key: 'trip', machine: trip }, [atLid]: { key: 'lid', machine: lid } } },
				[trip]: { key: 'trip', kind: 'fsm', initial: waiting, states: { [waiting]: { key: 'waiting', on: { [sending]: sent } }, [sent]: { key: 'sent' } }, events: { [sending]: { key: 'send' } } },
				[lid]: { key: 'lid', kind: 'fsm', initial: shut, states: { [shut]: { key: 'shut' }, [open]: { key: 'open' } }, events: {} },
			} }, lifecycle)

			const operations = Array.from({ length: r.chance(.4) ? 2 : 1 }, (_, order): RowOperation => {
				const late = r.chance(.4) ? r.pick(['before', 'after'] as const) : undefined
				const read = () => ['noted', 'memoed', 'isVip', 'isGold', 'early', 'earlyNote', 'late', 'opened'].filter(() => r.chance(.12))
				const made: RowOperation = {
					params: [note, memo, vip].filter(() => r.chance(.12)),
					...(r.chance(.3) ? { other: r.pick(['before', 'after'] as const) } : {}),
					...(late ? { late } : {}),
					conditions: read(),
					lates: late ? read() : [],
					tables: Array.from({ length: r.pick([1, 2, 2, 3]) }, () => {
						const columns = [...new Set([r.pick(['noted', 'memoed', 'noted', 'memoed', 'asked', 'early', 'opened']), r.pick(['vip', 'gold']), ...(r.chance(.2) ? [r.pick(['noted', 'memoed'])] : [])])]
						return { columns, rules: [] }
					}),
				}
				const then = (): RowThen => made.other && r.chance(.4) ? 'other' : late && r.chance(.4) ? 'late' : r.chance(.5)
				const tables = made.tables.map(({ columns }) => ({ columns, rules: [...Array.from({ length: 1 + r.n(2) }, () => ({ when: columns.map((_column, column) => r.chance(column === 0 ? .7 : .3) ? undefined : r.chance(.5)), then: then() })), ...(r.chance(.7) ? [{ when: columns.map(() => undefined), then: then() }] : [])] }))
				const [done, held, refused, delayed] = [uid(), uid(), uid(), uid()]
				const failure = (where: 'before' | 'after') => late === where ? [{ id: delayed, key: 'delayed', code: 'DELAYED', title: 'delayed', kind: 'failure', changes: [], events: [{ lifecycleId: lifecycle, event: send, whenUnavailable: refused }] }] : []
				const extra = (where: 'before' | 'after') => made.other === where ? [{ id: held, key: 'held', code: 'HELD', title: 'held', kind: 'success', changes: [] }] : []
				const id = add('operation', { key: `send${order}`, title: 'send', ...(made.params.length > 0 ? { params: made.params } : {}), outcomes: [...extra('before'), { id: done, key: 'done', code: 'DONE', title: 'done', kind: 'success', changes: [], events: [{ lifecycleId: lifecycle, event: send, whenUnavailable: refused }] }, ...extra('after'), ...failure('before'), { id: refused, key: 'refused', code: 'REFUSED', title: 'refused', kind: 'failure', changes: [] }, ...failure('after')] })
				for (const [list, target] of [[made.conditions, refused], [made.lates, delayed]] as const) for (const condition of list) rule({ anchors: [{ operationId: id, kind: 'condition', outcome: target, predicate: sources.get(condition)!.node.predicate }] })
				for (const { columns, rules } of tables) {
					const [inputs, result] = [columns.map(column => ({ id: uid(), source: sources.get(column)!.node })), uid()]
					rule({ anchors: [{ operationId: id, kind: 'condition' }], decisionTable: { id: uid(), key: `t${count}`, inputs, outputs: [{ id: result, key: 'result', type: { outcome: true } }], hitPolicy: 'first', rules: rules.map((item, order) => ({ id: uid(), key: `r${order}`, when: Object.fromEntries(item.when.flatMap((cell, column) => cell === undefined ? [] : [[inputs[column]!.id, cell]])), then: { [result]: item.then === 'other' ? held : item.then === 'late' ? delayed : item.then ? done : refused } })) } })
				}
				return { ...made, tables }
			})

			const index = await indexOf({ resources })
			const world = indexWorld(index)
			for (let turn = 0; turn < 3; turn++) {
				const given = [...nouns.keys()].filter(() => r.chance(.7))
				const columns = given.map((id, order) => ({ id: `01900000-0000-7000-8001-${String(order).padStart(12, '0')}`, source: { noun: id } }))
				const values = combinations(given, nouns)
				const rows = values.map((row, order) => ({ id: `01900000-0000-7000-8002-${String(order).padStart(12, '0')}`, source: 'requirement', values: Object.fromEntries(columns.map(({ id, source }) => {
					const value = row.get(source.noun)!
					return [id, value === NONE ? null : typeof value === 'number' ? String(value) : value as boolean]
				})), expect: {} }))
				const result = await analyzeExamples({ title: 's', given: [], when: [], then: [], demonstrates: [], eventPath: { lifecycleId: lifecycle, events: [send] }, examples: { inputs: columns, expects: [], rows } } as never, false, { world, lifecycles: (id: string) => world.lifecycle(id), lifecycleDomains: indexLifecycleResolver(index), fixture: () => undefined } as never)
				expect(result.usable).toBe(true)
				const about = result.findings.filter(item => item.message.includes('at step 0'))
				for (const [order, row] of values.entries()) {
					const found = about.filter(item => `${item.path}/`.includes(`/rows/${order}/`) || item.example?.rows?.includes(rows[order]!.id)).map(item => item.code)
					// 這一列沒有給的補成每一種值；參數每次呼叫各自取值，有一次會觸發就會發生。
					const completed = combinations([...nouns.keys()].filter(id => !given.includes(id)), nouns).map(rest => new Map([...row, ...rest]))
					const valueAt = (source: RowSource, all: ReadonlyMap<string, Value>, params: ReadonlyMap<string, Value>) => source.value(...source.reads.map(id => params.get(id) ?? all.get(id)!))
					const calls = (all: ReadonlyMap<string, Value>) => operations.flatMap(operation => combinations(operation.params, nouns).map(params => rowTriggers(operation, key => valueAt(sources.get(key)!, all, params))))
					// 讀參數的欄不限，也不看幾欄合起來做不做得到（11 §7.4）：每一欄各自取值時有一種會觸發，就可以通過。剩下的條件不讀參數的，值和參數無關，有的呼叫求得出就用它。
					const loose = (all: ReadonlyMap<string, Value>) => operations.some((operation) => {
						const free = [...sources].filter(([, source]) => source.rest.some(id => operation.params.includes(id))).map(([key]) => key)
						const calling = combinations(operation.params, nouns)
						return combinations(free, new Map(free.map(key => [key, [true, false]]))).some(chosen => rowTriggers(operation, key => (chosen.get(key) as boolean | undefined) ?? calling.map(params => valueAt(sources.get(key)!, all, params)).find(value => value !== undefined)) === true)
					})
					const where = `case ${at}, turn ${turn}, row ${order}`
					if (found.includes('example.mismatch')) {
						seen.mismatched++
						if (completed.some(all => calls(all).some(value => value !== false))) seen.wrong.push(`contradicted without knowing it: ${where}`)
					}
					else if (found.length > 0) {
						seen.unanswered++
						// 每一種補法都會發生、卻說不知道的：幾欄讀同一個名詞、表的一欄沒有給就當成沒有答案時才有，只能佔一小部分（D568：同一個操作的結果合起來看）。
						if (completed.every(all => calls(all).includes(true))) careful++
					}
					else {
						seen.passed++
						if (operations.some(operation => operation.late)) seen.joined++
						if (!completed.every(loose)) seen.wrong.push(`passed without knowing it: ${where}`)
					}
					if (given.length < nouns.size && [...row.values()].includes(NONE)) seen.both++
				}
			}
		}
		expect(seen.wrong.slice(0, 10)).toEqual([])
		if (process.env.GUARD_RANDOM_SEED === undefined) expect(Object.entries(seen).flatMap(([key, value]) => typeof value === 'number' && value < CASES * 3 ? [`${key}: ${value}`] : [])).toEqual([])
		if (process.env.GUARD_RANDOM_SEED === undefined) expect(careful).toBeLessThan(seen.unanswered / 16)
	}, Number(process.env.GUARD_RANDOM_TIMEOUT ?? 120_000))
})
