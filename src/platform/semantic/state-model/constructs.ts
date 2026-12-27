import { isRecord } from '../../../domain/validation'
import { claimConditions, claimReferences, claimSubjects, type RuleClaim } from '../claim-format'
import { definedByOf } from '../defined-by'
import { cellConditions, columnSourceKind, type StoredCell, type StoredColumnSource, type StoredCondition } from '../decision-table'
import { definitionGraph } from '../definition-graph'
import { formulaValueType } from '../expression-compile'
import { worldOutputs, type ExpressionWorld } from '../expression-world'
import { isListEdit, isListMap } from '../expression-format'
import { INITIAL_FIELD, OUTSIDE_FIELD, PER_FIELD, PER_SYSTEM } from '../noun-state'
import { refReferences, type StoredFieldType, type StoredNounType } from '../noun-type'
import { operationParts, type OperationParts } from './parts'
import { tableColumns, type Reads } from './reads'
import type { Relevant } from './relevant'
import { bodyOf, ownersAlong } from './subjects'
import { enter, itemOf, nounPlace, placeField, visit, type Item } from './terms'

/**
 * 沒有對照過的寫法（17 §7〔共識：D558〕）：主張牽連到的規格用到的每一種寫法，和用在哪裡。獨立的驗算比過的列在 {@link COMPARED}，沒有列到的一律是沒有對照過，主張就是沒有查完。
 *
 * 所以名稱照看到的內容組出來，不認得的也組得出一個名稱：以後加新的運算、型別、設定，或在下面看的每一種東西上加欄位（`*_WORDS` 沒有列的），忘記改這裡只會多說沒有查完。
 * 不看的是 Lifecycle 模型裡面（只列種類）、錨點，和 `effect` 的 `outcome`、`set` 旁邊；這三種加了會影響結論的欄位，要記得在這裡加名稱。
 */
export type Construct = string

/** 用在哪裡：資源（和裡面的元素）的 ID，和那一種的位置說明（欄位名稱、運算）。 */
export type ConstructPlace = Readonly<{ resource: string; element?: string | undefined }>

/** 對照過的寫法。引擎和驗算照現在的規則重新對照、重數份數之後才放進來（D558 (2)），在那之前是空的。 */
export const COMPARED: ReadonlySet<Construct> = new Set()

/** 用到的寫法裡沒有對照過的；`compared` 給測試換。 */
export function notCompared(used: ReadonlyMap<Construct, readonly ConstructPlace[]>, compared: ReadonlySet<Construct> = COMPARED): ReadonlyMap<Construct, readonly ConstructPlace[]> {
	return new Map([...used].filter(([construct]) => !compared.has(construct)))
}

/** 名詞的說明欄位，不影響結論；`type`、`definedBy` 這些另外看。 */
const NOUN_WORDS: ReadonlySet<string> = new Set(['key', 'title', 'definition', 'notes', 'derivedFrom', 'type', 'definedBy', PER_FIELD, INITIAL_FIELD, OUTSIDE_FIELD])
/** 型別的這些欄位另外看，或只是名稱。 */
const TYPE_PARTS: ReadonlySet<string> = new Set(['type', 'fields', 'values', 'of', 'list', 'identity', 'key', 'title'])
/** 操作、`choices` 的一項、`events` 的一項認得的欄位，在別的地方列名稱，或不影響結論。 */
const OPERATION_WORDS: ReadonlySet<string> = new Set(['key', 'title', 'params', 'outcomes', 'notes', 'derivedFrom'])
const CHOICE_WORDS: ReadonlySet<string> = new Set(['noun', 'fresh'])
const EVENT_WORDS: ReadonlySet<string> = new Set(['lifecycleId', 'event', 'whenUnavailable'])
const OUTCOME_WORDS: ReadonlySet<string> = new Set(['id', 'key', 'code', 'title', 'kind', 'changes', 'choices', 'events', 'creates', 'returns', 'source'])
const CLAIM_WORDS: ReadonlySet<string> = new Set(['key', 'title', 'kind', 'for'])
const TABLE_WORDS: ReadonlySet<string> = new Set(['id', 'key', 'title', 'inputs', 'outputs', 'hitPolicy', 'rules', 'guards'])
const COLUMN_WORDS: ReadonlySet<string> = new Set(['id', 'source'])
const SOURCE_WORDS: ReadonlySet<string> = new Set(['noun', 'formula', 'predicate', 'output', 'lifecycleId', 'member', 'operation'])
const OUTPUT_WORDS: ReadonlySet<string> = new Set(['id', 'key', 'title', 'type'])
const ROW_WORDS: ReadonlySet<string> = new Set(['id', 'key', 'title', 'when', 'then', 'why'])
const GUARD_WORDS: ReadonlySet<string> = new Set(['event', 'output', 'values'])
const DEFINITION_WORDS: ReadonlySet<string> = new Set(['key', 'title', 'type', 'expression', 'predicate'])
/** 不是運算的節點，每一種認得的欄位；其他的列成設定。 */
const LEAVES: readonly (readonly [kind: string, words: ReadonlySet<string>])[] = [
	['noun', new Set(['noun', 'follow'])], ['field', new Set(['field', 'of', 'follow'])], ['formula', new Set(['formula', 'follow'])], ['predicate', new Set(['predicate'])],
	['output', new Set(['output'])], ['position', new Set(['position'])], ['record', new Set(['record'])],
]
/** 改清單的寫法的每一層：`map`、`edit` 外面、`remove`、`change`、`add` 的一筆。 */
const EDIT_WORDS = { map: new Set(['op', 'set', 'as']), edit: new Set(['edit']), remove: new Set(['where', 'as']), change: new Set(['where', 'set', 'as']), add: new Set(['record']) } as const
const ORDER_WORDS: ReadonlySet<string> = new Set(['by', 'direction'])
const STATE_WORDS: ReadonlySet<string> = new Set(['state', 'in'])
const HAPPENS_WORDS: ReadonlySet<string> = new Set(['operationId', 'outcome', 'with'])

/** 不認得的欄位，每一個列成 `<哪裡>.setting:<欄位>`。 */
function unknownFields(at: string, value: unknown, words: ReadonlySet<string>, use: Use): void {
	for (const field of isRecord(value) ? Object.keys(value) : []) if (!words.has(field)) use(`${at}.setting:${field}`)
}

/** `rule` 是寫這條主張的規則，位置用的。 */
export function constructsUsed(world: ExpressionWorld, relevant: Relevant, claim: RuleClaim, rule: string): ReadonlyMap<Construct, readonly ConstructPlace[]> {
	const found = new Map<Construct, ConstructPlace[]>()
	const use = (construct: Construct, place: ConstructPlace) => {
		const places = found.get(construct)
		if (!places) found.set(construct, [place])
		else if (!places.some(item => item.resource === place.resource && item.element === place.element)) places.push(place)
	}
	const parts = [...relevant.operations.keys()].flatMap(id => operationParts(world, id) ?? [])
	const effects = parts.flatMap(item => item.outcomes.flatMap(outcome => [...outcome.changes].flatMap(([noun, all]) => relevant.nouns.has(noun) ? all : [])))
	const reads: readonly Reads[] = [relevant.claim.reads, ...parts.flatMap(item => [...item.conditions.map(part => part.reads), ...item.outcomes.flatMap(outcome => outcome.limits.map(limit => limit.reads))]), ...effects.map(effect => effect.reads), ...relevant.environment.map(event => event.reads)]

	// 名詞：放值的，和讀到的參數、挑的值、`for`。沒有地方讀的參數不算。
	const listed = claimSubjects(claim.claim)
	const choices = parts.flatMap(item => item.outcomes.flatMap(({ outcome }) => outcome.choices ?? []))
	const withNouns = claimReferences(claim).filter(reference => reference.kind === 'with').map(reference => reference.target)
	// `ref` 的參數要看現在有哪幾筆（17 §1.3），沒有地方讀也牽連到那份清單。
	const refParams = parts.flatMap(item => [...item.params].filter(noun => refReferences(world.noun(noun)?.type).length > 0))
	const nouns = new Set([...relevant.nouns.keys(), ...reads.flatMap(item => [...item.given]), ...listed, ...choices.map(choice => choice.noun), ...withNouns, ...refParams])
	// 主體：資料、Lifecycle 和 `creates` 沿 `per` 走到最後，經過的每一份和指出它的名詞。值不放的名詞只看它屬於誰。
	const created = parts.flatMap(item => item.outcomes.flatMap(({ outcome }) => outcome.creates ?? []))
	const lifecycles = new Set([...relevant.lifecycles.keys(), ...created])
	const along = [...new Set([...nouns, ...relevant.unplaced])].flatMap(noun => ownersAlong(world, world.noun(noun)?.data[PER_FIELD]))
	for (const id of [...relevant.subjects.keys(), ...along, ...[...lifecycles, ...relevant.subjects.keys()].flatMap(lifecycle => ownersAlong(world, { lifecycleId: lifecycle }))]) (world.noun(id) ? nouns : lifecycles).add(id)
	for (const noun of nouns) nounConstructs(world, noun, construct => use(construct, { resource: noun }))
	for (const noun of relevant.unplaced) if (Object.hasOwn(world.noun(noun)?.data ?? {}, PER_FIELD)) use(`noun.per:${perKind(world.noun(noun)!.data.per)}`, { resource: noun })
	for (const id of lifecycles) lifecycleConstructs(world, id, construct => use(construct, { resource: id }))

	const tables = new Set(reads.flatMap(item => [...item.tables]))
	for (const id of tables) tableConstructs(world, id, construct => use(construct, { resource: world.decisionTable(id)?.rule ?? id, element: id }))
	for (const id of new Set(reads.flatMap(item => [...item.definitions]))) {
		const definition = world.definition(id)
		const at = (construct: Construct) => use(construct, { resource: definition?.rule ?? id, element: id })
		const { formula, predicate } = definition?.element ?? {}
		if (formula) typeConstructs(world, 'formula', formula.type, formulaValueType(world, formula), at)
		unknownFields('definition', formula ?? predicate, DEFINITION_WORDS, at)
		expressionConstructs(world, bodyOf(world, id), undefined, at)
	}
	for (const operation of parts) operationConstructs(world, operation, relevant, (construct, element) => use(construct, { resource: operation.operation.id, element }))
	for (const { effect, entry, rule } of effects) {
		const noun = Object.keys(effect.set).find(id => effect.set[id] === entry)
		entryConstructs(world, noun, entry, construct => use(construct, { resource: rule, element: noun }))
	}
	for (const event of relevant.environment) {
		const at = (construct: Construct) => use(construct, { resource: event.lifecycle, element: event.event })
		at('environment.event')
		if (event.tables.length > 0) at('environment.condition:guards')
		if (event.text.length > 0) at('environment.condition:text')
		if (event.tables.length + event.text.length > 1) at('environment.condition:several')
	}
	claimConstructs(world, claim, construct => use(construct, { resource: rule, element: claim.id }))
	return new Map([...found].sort(([left], [right]) => left < right ? -1 : 1))
}

type Use = (construct: Construct) => void

function nounConstructs(world: ExpressionWorld, id: string, use: Use): void {
	const noun = world.noun(id)
	if (!noun) return use('noun:missing')
	const { data, type } = noun
	const kind = type?.type ?? 'none'
	typeConstructs(world, 'noun', data.type, type, use)
	const defined = definedByOf(data)
	if (defined) use(`noun.defined_by:${defined.kind}`)
	if (Object.hasOwn(data, PER_FIELD)) use(`noun.per:${perKind(data.per)}`)
	if (Object.hasOwn(data, INITIAL_FIELD)) use(`noun.initial:${isRecord(data.initial) && data.initial.absent === true ? 'absent' : kind}`)
	if (Object.hasOwn(data, OUTSIDE_FIELD)) use(`noun.outside:${String(data.outside)}:${kind}`)
	unknownFields('noun', data, NOUN_WORDS, use)
}

const perKind = (per: unknown): string => per === PER_SYSTEM ? PER_SYSTEM : isRecord(per) ? Object.keys(per).sort().join('+') : 'form'

/** `stored` 是檔案裡寫的（看得出沿用別的名詞的型別），`type` 是換好的。 */
function typeConstructs(world: ExpressionWorld, at: string, stored: unknown, type: StoredFieldType | StoredNounType | undefined, use: Use): void {
	if (isRecord(stored) && typeof stored.noun === 'string') use(`${at}:borrowed`)
	// 有寫型別卻解不出來的（例如有不認得的設定），和沒有寫型別的分開。
	if (!type) return use(`${at}:${stored === undefined ? 'none' : 'unresolved'}`)
	use(`${at}:${type.type}`)
	for (const setting of Object.keys(type)) if (!TYPE_PARTS.has(setting)) use(`${at}.setting:${type.type}.${setting}`)
	const element = type.type === 'set' && typeof type.of !== 'string' ? type.of : undefined
	if (type.type === 'set') use(`${at}.set_of:${element?.type ?? 'enum'}`)
	for (const setting of Object.keys(element ?? {})) if (!TYPE_PARTS.has(setting)) use(`${at}.set_of.setting:${element!.type}.${setting}`)
	const ref = type.type === 'ref' ? type : element?.type === 'ref' ? element : undefined
	const target = ref && world.noun(ref.list)?.type
	// 對方那一筆又有 `ref`：一份接一份指下去，或互指。
	if (target?.type === 'list' && refReferences(target).length > 0) use(`${at}.ref:chain`)
	if (type.type !== 'list' && type.type !== 'record') return
	if (type.type === 'list' && type.identity === undefined) use(`${at}.list:no_identity`)
	const inside = isRecord(stored) && Array.isArray(stored.fields) ? stored.fields as readonly unknown[] : []
	for (const field of type.fields) {
		const written = inside.find(item => isRecord(item) && item.id === field.id)
		typeConstructs(world, at === 'noun' ? `${type.type}.field` : `${at}.field`, isRecord(written) ? written.type : undefined, field.type, use)
	}
}

function lifecycleConstructs(world: ExpressionWorld, id: string, use: Use): void {
	const model = world.lifecycle(id)?.model
	if (!model) return use('lifecycle:missing')
	use(`lifecycle:${model.rootKind}`)
	use(`lifecycle.per:${model.doc.per === undefined ? 'none' : perKind(model.doc.per)}`)
}

function tableConstructs(world: ExpressionWorld, id: string, use: Use): void {
	const table = world.decisionTable(id)?.table
	if (!table) return use('table:missing')
	use(`table.hit_policy:${String(table.hitPolicy)}`)
	unknownFields('table', table, TABLE_WORDS, use)
	for (const column of Array.isArray(table.inputs) ? table.inputs : []) {
		unknownFields('table.input', column, COLUMN_WORDS, use)
		if (isRecord(column)) unknownFields('table.input.source', column.source, SOURCE_WORDS, use)
	}
	for (const guard of Array.isArray(table.guards) ? table.guards : []) unknownFields('table.guard', guard, GUARD_WORDS, use)
	const kinds = new Map(tableColumns(world.decisionTable(id)!).map(({ id: column, source }) => {
		const from = columnSourceKind(source as StoredColumnSource)
		const type = from === 'noun' ? world.noun(String(source.noun))?.type : from === 'formula' ? formulaTypeOf(world, String(source.formula)) : from === 'output' ? worldOutputs(world).get(String(source.output))?.type : undefined
		// 合成的 Lifecycle 讀的是其中一個 member。
		return [column, `${from}${from === 'lifecycle' && source.member !== undefined ? '.member' : ''}${type === undefined ? '' : `:${String((type as Readonly<{ type?: unknown }>).type ?? 'other')}`}`] as const
	}))
	for (const kind of kinds.values()) use(`table.input:${kind}`)
	for (const row of Array.isArray(table.rules) ? table.rules : []) {
		unknownFields('table.row', row, ROW_WORDS, use)
		if (!isRecord(row) || !isRecord(row.when)) continue
		for (const [column, cell] of Object.entries(row.when)) {
			if (Array.isArray(cell)) use('table.cell:several')
			for (const condition of cellConditions(cell as StoredCell)) use(`table.cell:${cellKind(condition)}:${kinds.get(column) ?? 'other'}`)
		}
	}
	for (const output of Array.isArray(table.outputs) ? table.outputs : []) {
		unknownFields('table.output', output, OUTPUT_WORDS, use)
		if (!isRecord(output)) use('table.output:other')
		else if (isRecord(output.type) && output.type.outcome === true) use('table.output:outcome')
		else typeConstructs(world, 'table.output', output.type, worldOutputs(world).get(String(output.id))?.type, use)
	}
}

const cellKind = (condition: StoredCondition): string => !isRecord(condition) ? 'value' : Object.hasOwn(condition, 'absent') ? 'absent' : 'interval'

function formulaTypeOf(world: ExpressionWorld, id: string): Readonly<{ type: string }> | undefined {
	const formula = world.definition(id)?.element.formula
	return formula && formulaValueType(world, formula) as Readonly<{ type: string }> | undefined
}

function operationConstructs(world: ExpressionWorld, parts: OperationParts, relevant: Relevant, use: (construct: Construct, element?: string) => void): void {
	const { operation, conditions, outcomes, params } = parts
	if (params.size > 0) use('operation.params')
	unknownFields('operation', operation.data, OPERATION_WORDS, use)
	for (const { kind, by, outcome } of conditions) use(`operation.${kind}:${by}`, outcome)
	const tables = new Set(conditions.flatMap(part => part.by === 'table' ? [part.table] : []))
	if (tables.size > 1) use('operation.tables:several')
	const successes = outcomes.filter(({ outcome }) => outcome.kind === 'success').length
	if (successes !== 1) use(`operation.successes:${successes === 0 ? 'none' : tables.size > 0 ? 'table' : 'undecided'}`)
	for (const { outcome, limits, changes } of outcomes) {
		const at = (construct: Construct) => use(construct, outcome.id)
		unknownFields('outcome', outcome, OUTCOME_WORDS, at)
		for (const event of outcome.events ?? []) unknownFields('outcome.event', event, EVENT_WORDS, at)
		for (const choice of outcome.choices ?? []) unknownFields('outcome.choice', choice, CHOICE_WORDS, at)
		if (outcome.source !== undefined) at(`outcome.source:${outcome.source}`)
		if (outcome.creates !== undefined) at('outcome.creates')
		if ((outcome.returns ?? []).length > 0) at('outcome.returns')
		const events = outcome.events ?? []
		if (events.length > 0) at('outcome.events')
		if (events.some(event => event.whenUnavailable !== undefined)) at('outcome.when_unavailable')
		const lifecycles = new Set(events.map(event => event.lifecycleId))
		if (lifecycles.size > 1) at('outcome.events:several_lifecycles')
		if (events.length > lifecycles.size) at('outcome.events:several')
		for (const { noun, fresh } of outcome.choices ?? []) at(`outcome.choice:${fresh ? 'fresh:' : ''}${world.noun(noun)?.type?.type ?? 'none'}`)
		if (limits.length > 0) at('outcome.choice_limit')
		for (const [noun, effects] of changes) {
			if (!relevant.nouns.has(noun)) continue
			at('outcome.changes')
			if (effects.length === 0 && !definedByOf(world.noun(noun)?.data)) at('outcome.effect:missing')
			if (effects.length > 1) at('outcome.effect:several')
		}
	}
	if (operation.data.params !== undefined && !Array.isArray(operation.data.params)) use('form:params')
}

/** 一個 `effect` 對一個名詞寫的內容：改清單的寫法，和裡面的運算。 */
function entryConstructs(world: ExpressionWorld, noun: string | undefined, entry: unknown, use: Use): void {
	const item = noun === undefined ? undefined : itemOf(world, noun, undefined)
	// 改清單的每一個部分有自己的代號，裡面讀的都是這一筆，不分代號。
	const inside = (value: unknown, as: unknown) => expressionConstructs(world, value, item && { ...item, as }, use)
	if (isListMap(entry)) {
		use('edit:map')
		unknownFields('edit:map', entry, EDIT_WORDS.map, use)
		return inside(Object.values(isRecord(entry.set) ? entry.set : {}), entry.as)
	}
	if (!isListEdit(entry)) {
		if (noun !== undefined && world.noun(noun)?.type?.type === 'list') use('edit:whole')
		return expressionConstructs(world, entry, undefined, use)
	}
	unknownFields('edit', entry, EDIT_WORDS.edit, use)
	const kinds = Object.keys(entry.edit)
	for (const kind of kinds) use(`edit:${kind}`)
	if (kinds.length > 1) use('edit:several_kinds')
	const { remove, change, add } = entry.edit
	unknownFields('edit:remove', remove, EDIT_WORDS.remove, use)
	unknownFields('edit:change', change, EDIT_WORDS.change, use)
	for (const item of Array.isArray(add) ? add : []) unknownFields('edit:add', item, EDIT_WORDS.add, use)
	if (isRecord(remove)) inside(remove.where, remove.as)
	if (isRecord(change)) inside([change.where, ...Object.values(isRecord(change.set) ? change.set : {})], change.as)
	if (Array.isArray(add) && add.length > 1) use('edit:add_several')
	for (const record of Array.isArray(add) ? add : []) expressionConstructs(world, isRecord(record) && isRecord(record.record) ? Object.values(record.record) : record, undefined, use)
}

/** 運算的名稱帶每一個運算元的型別，和其他的設定。 */
function expressionConstructs(world: ExpressionWorld, value: unknown, items: Item | undefined, use: Use): void {
	visit(world, value, items, (node, scope) => {
		if (isRecord(node.literal)) {
			use(`literal:${String(node.literal.type)}`)
			for (const setting of Object.keys(node.literal)) if (setting !== 'type' && setting !== 'value') use(`literal.setting:${String(node.literal.type)}.${setting}`)
			return
		}
		if (Object.hasOwn(node, 'absent')) return use('literal:absent')
		if (Array.isArray(node.follow)) use('read:follow')
		if (typeof node.op === 'string') return operatorConstructs(world, node, scope, use)
		if (Object.hasOwn(node, 'state')) {
			unknownFields('read:state', node, STATE_WORDS, use)
			unknownFields('read:state', node.state, SOURCE_WORDS, use)
			return use(isRecord(node.state) && node.state.member !== undefined ? 'read:state.member' : 'read:state')
		}
		if (isRecord(node.happens)) {
			use('happens')
			for (const field of ['outcome', 'with']) if (node.happens[field] !== undefined) use(`happens.${field}`)
			unknownFields('happens', node, new Set(['happens']), use)
			return unknownFields('happens', node.happens, HAPPENS_WORDS, use)
		}
		for (const [leaf, words] of LEAVES) if (Object.hasOwn(node, leaf)) {
			unknownFields(`read:${leaf}`, node, words, use)
			return use(`read:${leaf}`)
		}
		use(`form:${Object.keys(node).sort().join('+')}`)
	})
}

function operatorConstructs(world: ExpressionWorld, node: Readonly<Record<string, unknown>>, scope: Item | undefined, use: Use): void {
	const { op } = node
	const inner = Object.hasOwn(node, 'list') ? enter(world, node, scope) : scope
	if (Object.hasOwn(node, 'list')) {
		use(`op:${String(op)}:list`)
		if (typeof node.list !== 'string') use(`list.source:${isRecord(node.list) ? Object.keys(node.list).sort().join('+') : 'form'}`)
		if (scope) use('list.inside_item')
		for (const setting of Object.keys(node)) if (!['op', 'list', 'as', 'where', 'of', 'holds'].includes(setting)) use(`op:${String(op)}.setting:${setting}`)
		if (node.of !== undefined) use(`op:${String(op)}:of:${typeName(world, node.of, inner)}`)
		const orders = Array.isArray(node.orderBy) ? node.orderBy : []
		for (const order of orders) if (isRecord(order)) use(`op:${String(op)}.order:${String(order.direction ?? 'asc')}:${typeName(world, order.by, inner)}`)
		for (const order of orders) unknownFields(`op:${String(op)}.order`, order, ORDER_WORDS, use)
		if (orders.length > 1) use(`op:${String(op)}.order:several`)
		return
	}
	// 進位方式和大小寫的換法，每一種各自是一種寫法。
	for (const [setting, value] of Object.entries(node)) if (!OPERANDS.has(setting)) use(`op:${String(op)}.setting:${setting}${setting === 'rounding' || setting === 'letters' ? `:${String(value)}` : ''}`)
	const operands = operandsOf(node)
	const names = new Set(operands.flatMap(item => Array.isArray(item) ? item : [item]).map(item => typeName(world, item, scope)))
	// 判斷式合起來的（`all`、`not`）只有 `boolean`；型別不同的（時間點加期間）每一種都寫。沒有值的那一邊不影響比的是什麼型別。
	names.delete('absent')
	use(`op:${String(op)}:${[...names].sort().join('+')}`)
}

const OPERANDS: ReadonlySet<string> = new Set(['op', 'args', 'arg', 'condition', 'then', 'else'])
/** 不是逐筆的運算算的那幾個；`if` 的條件只決定選哪一支，不算。 */
const operandsOf = (node: Readonly<Record<string, unknown>>): readonly unknown[] => node.op === 'if' ? [node.then, node.else] : [...Array.isArray(node.args) ? node.args : [], ...node.arg === undefined ? [] : [node.arg]]

/** 判斷式算出來的都是 `boolean`。 */
const PREDICATES: ReadonlySet<string> = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'all', 'any', 'not', 'isPresent', 'matches', 'contains', 'subset', 'isEmpty', 'forall', 'exists'])

/** 一個運算式算出來的型別名稱；看不出來時是 `other`，永遠對不上對照過的清單。 */
function typeName(world: ExpressionWorld, value: unknown, scope: Item | undefined): string {
	if (!isRecord(value)) return 'other'
	if (isRecord(value.literal)) return String(value.literal.type)
	if (Object.hasOwn(value, 'absent')) return 'absent'
	if (typeof value.predicate === 'string' || Object.hasOwn(value, 'state') || Object.hasOwn(value, 'happens')) return 'boolean'
	if (Object.hasOwn(value, 'record')) return 'record'
	const follow = Array.isArray(value.follow) ? value.follow.map(id => ({ id: String(id), key: undefined })) : []
	const along = (start: ReturnType<typeof nounPlace> | undefined) => follow.reduce((place, step) => place && placeField(world, place, step), start)?.type?.type ?? 'other'
	if (typeof value.noun === 'string') return along(nounPlace(world, value.noun))
	if (typeof value.formula === 'string') return follow.length === 0 ? formulaTypeOf(world, value.formula)?.type ?? 'other' : 'other'
	if (typeof value.output === 'string') return String((worldOutputs(world).get(value.output)?.type as Readonly<{ type?: unknown }> | undefined)?.type ?? 'other')
	if (typeof value.field === 'string') return fieldName(world, value, scope)
	const args = operandsOf(value)
	const { op } = value
	if (typeof op !== 'string') return 'other'
	if (PREDICATES.has(op)) return 'boolean'
	if (op === 'count') return 'integer'
	if (op === 'foldCase') return 'text'
	// `if` 的兩支、`min` 的每一個型別不同時看不出來。
	if (op === 'if' || op === 'round' || op === 'add' || op === 'sub' || op === 'min' || op === 'max' || op === 'coalesce') {
		const kinds = new Set(args.map(item => typeName(world, item, scope)).filter(name => name !== 'absent'))
		if (kinds.size === 1) return op === 'sub' && kinds.has('instant') ? 'duration' : [...kinds][0]!
		return (op === 'add' || op === 'sub') && kinds.size === 2 && kinds.has('instant') && kinds.has('duration') ? 'instant' : 'other'
	}
	return 'other'
}

function fieldName(world: ExpressionWorld, value: Readonly<Record<string, unknown>>, scope: Item | undefined): string {
	let item = scope
	while (item && value.of !== undefined && item.as !== value.of) item = item.outer
	const steps = [value.field, ...(Array.isArray(value.follow) ? value.follow : [])].map(id => ({ id: String(id), key: world.fieldOf(String(id))?.key }))
	const kinds = new Set((item?.read(steps) ?? []).map(place => place.type?.type ?? 'other'))
	return kinds.size === 1 ? [...kinds][0]! : 'other'
}

function claimConstructs(world: ExpressionWorld, claim: RuleClaim, use: Use): void {
	const { kind } = claim.claim
	use(`claim:${kind}`)
	const conditions: readonly string[] = claimConditions(claim.claim)
	for (const field of Object.keys(claim.claim)) if (!CLAIM_WORDS.has(field) && !conditions.includes(field)) use(`claim.setting:${field}`)
	const listed = claimSubjects(claim.claim)
	if (listed.length > 0) use(`claim.for:${listed.length === 1 ? 'one' : 'several'}`)
	for (const field of claimConditions(claim.claim)) {
		const condition = claim.claim[field]
		expressionConstructs(world, condition, undefined, use)
		// 每個條件裡各讀到哪一類：同一種讀法寫在不同的條件，對照的份數分開數。
		const kinds = new Set<string>()
		const seen = new Set<string>()
		const look = (value: unknown): void => visit(world, value, undefined, (node) => {
			if (isRecord(node.happens)) kinds.add('happens')
			else if (Object.hasOwn(node, 'state')) kinds.add('state')
			else if (typeof node.noun === 'string') {
				kinds.add('data')
				through(definitionGraph(world).computed(node.noun)?.target)
			}
			else if (typeof node.formula === 'string') through(node.formula)
			else if (typeof node.predicate === 'string') through(node.predicate)
			else if (typeof node.output === 'string' || typeof node.list === 'string') kinds.add('data')
		})
		const through = (id: string | undefined) => {
			if (id === undefined || seen.has(id)) return
			seen.add(id)
			look(bodyOf(world, id))
		}
		look(condition)
		for (const item of kinds) use(`claim.${field}:${item}`)
	}
}
