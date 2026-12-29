import { isRecord, type JsonObject, type JsonValue } from '../../domain/validation'
import type { DerivedIndex } from '../derived-index/index'
import { indexedOperation, resourceDeleted } from './anchors'
import { workspaceExampleAnalyses } from './coverage'
import { decisionTableColumnNames } from './decision-table-key-view'
import { prepareEvaluation, type EvaluationPlainValue } from './expression-compile'
import type { ExpressionWorld } from './expression-world'
import { stateView, eventView, type ReadingEventView, type ReadingStateView } from './feature-reading'
import type { LifecycleCompositionElement, LifecycleFsmElement, LifecycleMachineElement, LifecycleMemberPath } from './lifecycle-elements'
import type { LifecycleModel } from './lifecycle-model'
import type { SemanticSource } from './nodes'
import { operationOutcomes } from './operation'
import { loadedLifecycles } from './reads'
import { RULE_DECISION_TABLE_EXAMPLE_FIELD } from './schema'
import { shapeField } from './shape-anchors'

/**
 * Rule 在閱讀模式的第 2 層：一個例子（11 §6「節點檢視的分層和兩種模式」〔共識：D435 (4)〕〔推得：D439 (7)〕〔共識：D440〕）。依內容的種類取一種，先後是
 * 決策表、公式或 Predicate、錨點：
 *
 * - `table`：決策表的一條規則（作者用 `decisionTableExample` 指定的，沒有寫時第一條，D440），條件和結果各寫成「欄 → 值」，畫面組成一句話；規則寫了 `why` 時帶它的顯示字串。欄的名稱是給人看的名稱：
 *   名詞、公式、Predicate 的 title、Lifecycle member 的 title（沒有時是 Lifecycle 的 title），其他照節點檢視的表頭（`decisionTableColumnNames`）；狀態的值寫
 *   狀態的 title（沒有時是 key）。對不上任何欄的 key 照寫。
 * - `values`：有例子表、示範或算到這條 Rule 的 Scenario 裡，示範的先、再依 ID，第一個的第一列（「算到」和「在例子上的值」同一份判斷，
 *   `rule-examples-view.ts`；一列沒有給齊任何一個定義的輸入時往下找）：這一列給的、這條 Rule 的定義要讀的名詞和值，以及算出的每個公式和
 *   Predicate。
 * - `anchor`：只有錨點時，每個錨點在狀態圖上的一小段：事件錨點是這個事件的轉換（從哪些狀態到哪個狀態），狀態錨點是這個狀態和進出它的事件；錨在名詞上的
 *   （`shape`，11 §7.3）是名詞和它講的欄位，`missing` 是名詞裡找不到的有幾個；錨在操作上的是操作和結果的名稱（D550 (9)），`missing` 是找不到操作或結果。
 *   照錨點存放的順序。
 * - `none`：都沒有，或有公式、Predicate 但是沒有任何一列例子（D550 (8)，不改用錨點）（畫面寫「還沒有例子」）。
 *
 * 值照傳輸格式（十進位字串、enum 的值、boolean）。只讀。
 */
export type RuleReadingExample =
	| Readonly<{ kind: 'table'; title?: string; when: readonly ReadingCell[]; then: readonly ReadingCell[]; why?: string }>
	| Readonly<{ kind: 'values'; scenario: Readonly<{ id: string; title: string }>; row: Readonly<{ id: string; title?: string }>; inputs: readonly ReadingCell[]; results: readonly ReadingResult[] }>
	| Readonly<{ kind: 'anchor'; fragments: readonly AnchorFragment[] }>
	| Readonly<{ kind: 'none' }>

export type ReadingCell = Readonly<{ label: string; value: JsonValue }>
/** 一個定義算出的值；`failed` 是求不出值時的原因代碼。 */
export type ReadingResult = Readonly<{ id: string; label: string; kind: 'formula' | 'predicate' } & ({ value: EvaluationPlainValue | null } | { failed: string })>

export type AnchorFragment = Readonly<{ lifecycleId: string; lifecycleTitle: string; anchorKind: string }> & (
	| Readonly<{ at: 'event'; event: ReadingEventView; transitions: readonly Readonly<{ from: ReadingStateView; to: ReadingStateView }>[] }>
	| Readonly<{ at: 'state'; state: ReadingStateView; incoming: readonly ReadingEventView[]; outgoing: readonly ReadingEventView[] }>
	| Readonly<{ at: 'unresolved' }>
)
	| Readonly<{ at: 'fields'; nounId: string; nounTitle: string; anchorKind: string; fields: readonly string[]; missing?: number }>
	| Readonly<{ at: 'operation'; operationId: string; operationTitle: string; anchorKind: string; outcome?: string; missing?: 'operation' | 'outcome' }>

const text = (value: unknown): string => typeof value === 'string' ? value : ''
const isObject = (value: unknown): value is JsonObject => isRecord(value)

/** 只留 JSON 能表示的值（例子列的輸入照傳輸格式，本來就是）。 */
function jsonOf(value: unknown): JsonValue {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
	if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
	if (typeof value === 'bigint') return value.toString()
	if (Array.isArray(value)) return value.map(jsonOf)
	if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonOf(item)]))
	return String(value)
}

/**
 * `data` 是存放的內容（引用寫 ID），`keyView` 是同一條 Rule 的 key 檢視（節點檢視的 `data`，決策表的值寫 key）：決策表的值從 key 檢視讀，欄的
 * 名稱和錨點從存放的內容讀。
 */
export async function ruleReadingExample(index: DerivedIndex, world: ExpressionWorld, source: SemanticSource, ruleId: string, data: JsonObject, keyView: JsonObject): Promise<RuleReadingExample> {
	if (data.decisionTable !== undefined) {
		const table = await tableExample(world, source, data, keyView)
		if (table) return table
	}
	if (world.definitionsOf(ruleId).length > 0) {
		const analyses = await workspaceExampleAnalyses(index)
		const demonstrating = demonstratingRows(index, ruleId)
		const values = valuesExample(index, world, ruleId, analyses, demonstrating)
		if (values) return values
		// 一列例子都沒有：寫「還沒有例子」，不改用錨點（D550 (8)）。有例子、但是這裡算不出來的（例如讀決策表輸出的定義，或例子表、公式有錯）照樣往下看錨點。
		// 看有沒有例子列，不只看求值算到了沒有：沒寫預期欄、有錯或預算用完時算不到。
		if (demonstrating.size === 0 && ![...analyses.values()].some(analysis => analysis.reached.has(ruleId))) return { kind: 'none' }
	}
	if (Array.isArray(data.anchors) && data.anchors.length > 0) {
		const fragments = oneKind(await anchorFragments(index, world, source, data))
		if (fragments.length > 0) return { kind: 'anchor', fragments }
	}
	return { kind: 'none' }
}

async function tableExample(world: ExpressionWorld, source: SemanticSource, data: JsonObject, keyView: JsonObject): Promise<RuleReadingExample | undefined> {
	const table = keyView.decisionTable
	if (!isRecord(table) || !Array.isArray(table.rules) || !Array.isArray(table.outputs)) return undefined
	// 作者用 `decisionTableExample` 指定的規則（D440，存規則的 ID）；沒有寫或找不到時用第一條（D439 (7)）。
	const chosen = data[RULE_DECISION_TABLE_EXAMPLE_FIELD]
	const first = (table.rules.find(rule => isRecord(rule) && chosen !== undefined && rule.id === chosen) ?? table.rules.find(isRecord)) as JsonObject | undefined
	if (!first) return undefined
	const lifecycles = await loadedLifecycles(source, data)
	// 存放的欄（來源寫 ID）和選到的規則（值寫 ID）：欄的稱呼、給人看的欄名和狀態的 title 從這裡讀。
	const stored = isRecord(data.decisionTable) ? data.decisionTable : {}
	const names = decisionTableColumnNames(stored, world, lifecycles, data.anchors)
	const columns = new Map((Array.isArray(stored.inputs) ? stored.inputs.filter(isObject) : []).map(column => [text(column.id), isRecord(column.source) ? column.source : {}]))
	const storedFirst = Array.isArray(stored.rules) ? stored.rules.filter(isObject).find(rule => rule.id === first.id) : undefined
	const columnOf = new Map<string, string>()
	const label = new Map<string, string>()
	for (const name of names) {
		columnOf.set(name.id.toLowerCase(), name.id)
		if (name.key !== '') columnOf.set(name.key.toLowerCase(), name.id)
		label.set(name.id, readableColumn(world, lifecycles, columns.get(name.id)) ?? name.display)
	}
	const when = isRecord(first.when)
		? Object.entries(first.when).map(([key, value]) => {
				const column = columnOf.get(key.toLowerCase())
				const source = column === undefined ? undefined : columns.get(column)
				const raw = column !== undefined && isRecord(storedFirst?.when) ? storedFirst.when[column] : undefined
				return { label: (column === undefined ? undefined : label.get(column)) ?? key, value: readableValue(world, lifecycles, source, raw, jsonOf(value)) }
			})
		: []
	const outputs = table.outputs.filter(isRecord) as readonly JsonObject[]
	const then = isRecord(first.then)
		? outputs.flatMap((output) => {
				const key = text(output.key)
				const value = (first.then as JsonObject)[key]
				return value === undefined ? [] : [{ label: text(output.title) || key, value: jsonOf(value) }]
			})
		: []
	const title = text(first.title)
	const why = Array.isArray(first.why) ? first.why.filter(isObject).map(fragment => text(fragment.text) || text(fragment.display) || text(fragment.number) || text(fragment.plain)).join('').trim() : ''
	return { kind: 'table', ...(title ? { title } : {}), when, then, ...(why ? { why } : {}) }
}

type LifecycleLookup = (id: string) => LifecycleModel | undefined

/** 欄給人看的名稱：名詞、公式、Predicate 的 title；Lifecycle 欄是 member 的 title，沒有時是 Lifecycle 的 title。其他是 `undefined`（照表頭）。 */
function readableColumn(world: ExpressionWorld, lifecycles: LifecycleLookup, source: JsonObject | undefined): string | undefined {
	if (!source) return undefined
	if (typeof source.noun === 'string') return text(world.noun(source.noun)?.data.title) || undefined
	// 公式和 Predicate 有 title 時用 title（沒有時照表頭，是它的 key）。
	const definition = typeof source.formula === 'string' ? source.formula : typeof source.predicate === 'string' ? source.predicate : undefined
	if (definition !== undefined) return text(world.definition(definition)?.element.title) || undefined
	if (typeof source.lifecycleId === 'string') {
		const model = lifecycles(source.lifecycleId)
		if (!model) return undefined
		const member = Array.isArray(source.member) ? source.member.filter((item): item is string => typeof item === 'string') : []
		const parent = memberMachine(model, member.slice(0, -1))
		const element = member.length > 0 && parent?.kind === 'composition' ? (parent as LifecycleCompositionElement).members[member.at(-1)!] : undefined
		return text(element?.title) || text(memberMachine(model, member)?.title) || model.doc.subject.title || undefined
	}
	return undefined
}

/** 一個 member 路徑的機器（根是 FSM、路徑是空的時是根）。 */
function memberMachine(model: LifecycleModel, member: readonly string[]): LifecycleMachineElement | undefined {
	let machine: LifecycleMachineElement | undefined = model.doc.machines[model.doc.root]
	for (const step of member) {
		if (machine?.kind !== 'composition') return undefined
		const next: string | undefined = (machine as LifecycleCompositionElement).members[step]?.machine
		machine = next === undefined ? undefined : model.doc.machines[next]
	}
	return machine
}

/**
 * 欄的值給人看的寫法：Lifecycle 欄寫狀態的 title（沒有時是 key），名詞 enum 的值寫值的 title（沒有時是值）；其他照 key 檢視的值。`raw` 是存放的
 * 值（狀態、enum 的值寫 ID）。
 */
function readableValue(world: ExpressionWorld, lifecycles: LifecycleLookup, source: JsonObject | undefined, raw: unknown, shown: JsonValue): JsonValue {
	if (source && typeof source.noun === 'string') {
		const type = world.noun(source.noun)?.data.type
		const values = isRecord(type) && Array.isArray(type.values) ? type.values.filter(isObject) : []
		const name = (id: unknown): string | undefined => {
			const found = values.find(value => value.id === id)
			return found ? text(found.title) || text(found.value) || undefined : undefined
		}
		if (typeof raw === 'string') return name(raw) ?? shown
		if (Array.isArray(raw) && raw.every(item => name(item) !== undefined)) return raw.map(item => name(item)!)
		return shown
	}
	if (!source || typeof source.lifecycleId !== 'string') return shown
	const model = lifecycles(source.lifecycleId)
	const machine = model && memberMachine(model, Array.isArray(source.member) ? source.member.filter((item): item is string => typeof item === 'string') : [])
	if (machine?.kind !== 'fsm') return shown
	const states = (machine as LifecycleFsmElement).states
	const name = (id: unknown): string | undefined => typeof id === 'string' && states[id] ? states[id].title ?? states[id].key ?? id : undefined
	if (typeof raw === 'string') return name(raw) ?? shown
	if (Array.isArray(raw) && raw.every(item => name(item) !== undefined)) return raw.map(item => name(item)!)
	return shown
}

/** 示範這條 Rule、有例子列、沒有刪除的 Scenario。 */
function demonstratingRows(index: DerivedIndex, ruleId: string): ReadonlySet<string> {
	return new Set(index.resources.filter(({ kind, data }) => kind === 'scenario' && Array.isArray(data.demonstrates) && data.demonstrates.includes(ruleId) && isRecord(data.examples) && Array.isArray(data.examples.rows) && data.examples.rows.length > 0)
		.filter(resource => !resourceDeleted(index, resource)).map(resource => resource.id))
}

function valuesExample(index: DerivedIndex, world: ExpressionWorld, ruleId: string, analyses: Awaited<ReturnType<typeof workspaceExampleAnalyses>>, demonstrating: ReadonlySet<string>): RuleReadingExample | undefined {
	const prepared = world.definitionsOf(ruleId).flatMap((definition) => {
		const ready = prepareEvaluation(world, [definition.id])
		// 讀決策表輸出的定義（D468）要先決策，這裡只用列給的名詞，不列它。
		return ready.ok && ready.outputs.size === 0 ? [{ definition, nouns: [...ready.nouns], evaluate: ready.evaluate }] : []
	})
	if (prepared.length === 0) return undefined
	// 示範這條 Rule 的 Scenario 先（D439 (7)），依 ID；之後是其他算到它的。
	const ordered = [...analyses].sort(([left], [right]) => Number(demonstrating.has(right)) - Number(demonstrating.has(left)) || (left < right ? -1 : left > right ? 1 : 0))
	for (const [scenario, analysis] of ordered) {
		if (!analysis.usable || !(demonstrating.has(scenario) || analysis.reached.has(ruleId))) continue
		for (const facts of analysis.facts) {
			const ready = prepared.filter(item => item.nouns.every(noun => facts.nouns.get(noun) !== undefined))
			if (ready.length === 0) continue
			const nouns = [...new Set(ready.flatMap(item => item.nouns))]
			const inputs = nouns.map((noun) => {
				const found = world.noun(noun)
				return { label: text(found?.data.title) || world.keyOf(noun) || noun, value: jsonOf(facts.nouns.get(noun)) }
			})
			const results = ready.map((item): ReadingResult => {
				const outcome = item.evaluate(Object.fromEntries(item.nouns.map(noun => [noun, facts.nouns.get(noun)])))
				const result = outcome.ok ? outcome.results.get(item.definition.id) : undefined
				const label = text(item.definition.element.title) || item.definition.element.key
				const base = { id: item.definition.id, label, kind: item.definition.kind }
				return result?.status === 'value'
					? { ...base, value: result.value }
					: { ...base, failed: result?.code ?? (outcome.ok ? 'expression.evaluation_failed' : outcome.diagnostics[0]?.code ?? 'expression.evaluation_failed') }
			})
			const row = analysis.rows.find(item => item.row === facts.row)
			const stored = index.resources.find(resource => resource.kind === 'scenario' && resource.id === scenario)
			return {
				kind: 'values',
				scenario: { id: scenario, title: text(stored?.data.title) },
				row: { id: facts.row, ...(row?.title === undefined ? {} : { title: row.title }) },
				inputs,
				results,
			}
		}
	}
	return undefined
}

/** 錨點連到好幾種東西時只顯示一種，依操作、Lifecycle、名詞的順序（D550 (9)）；同一種的全部留著。 */
function oneKind(fragments: readonly AnchorFragment[]): readonly AnchorFragment[] {
	const kindOf = (fragment: AnchorFragment) => fragment.at === 'operation' ? 0 : fragment.at === 'fields' ? 2 : 1
	const first = Math.min(...fragments.map(kindOf))
	return fragments.filter(fragment => kindOf(fragment) === first)
}

async function anchorFragments(index: DerivedIndex, world: ExpressionWorld, source: SemanticSource, data: JsonObject): Promise<readonly AnchorFragment[]> {
	const lifecycles = await loadedLifecycles(source, data)
	const titles = new Map<string, string>()
	const fragments: AnchorFragment[] = []
	for (const anchor of (data.anchors as readonly unknown[]).filter(isRecord)) {
		if (typeof anchor.nounId === 'string') {
			const noun = world.noun(anchor.nounId)
			const paths = (Array.isArray(anchor.fields) ? anchor.fields : []).map(path => Array.isArray(path) ? shapeField(noun?.type, path) : undefined)
			const fields = paths.flatMap(path => path?.length ? [path.map(field => text(field.title) || field.key).join(' › ')] : [])
			fragments.push({ at: 'fields', nounId: anchor.nounId, nounTitle: text(noun?.data.title) || (world.keyOf(anchor.nounId) ?? ''), anchorKind: text(anchor.kind), fields, ...(fields.length < paths.length ? { missing: paths.length - fields.length } : {}) })
			continue
		}
		if (typeof anchor.operationId === 'string') {
			// 同一個操作和結果可以有好幾種錨點，寫出來是同一行，只列一次。
			const fragment = operationFragment(index, anchor.operationId, anchor)
			if (!fragments.some(item => item.at === 'operation' && item.operationId === fragment.operationId && item.outcome === fragment.outcome && item.missing === fragment.missing)) fragments.push(fragment)
			continue
		}
		const lifecycleId = text(anchor.lifecycleId)
		const model = lifecycles(lifecycleId)
		if (!titles.has(lifecycleId)) titles.set(lifecycleId, model?.doc.subject.title ?? '')
		const base = { lifecycleId, lifecycleTitle: titles.get(lifecycleId)!, anchorKind: text(anchor.kind) }
		if (!model) {
			fragments.push({ ...base, at: 'unresolved' })
			continue
		}
		if (typeof anchor.event === 'string') {
			const event = eventView(model, anchor.event)
			fragments.push({ ...base, at: 'event', event, transitions: eventTransitions(model, anchor.event) })
			continue
		}
		if (typeof anchor.state === 'string') {
			const member = Array.isArray(anchor.member) ? anchor.member.filter((item): item is string => typeof item === 'string') : undefined
			const ref = { ...(member && member.length > 0 ? { member } : {}), state: anchor.state }
			const resolved = model.resolveState(ref)
			if (!resolved.ok) {
				fragments.push({ ...base, at: 'unresolved' })
				continue
			}
			const machine = model.doc.machines[resolved.machine]
			if (machine?.kind !== 'fsm') {
				fragments.push({ ...base, at: 'unresolved' })
				continue
			}
			const events = (id: string): ReadingEventView => publicEventView(model, resolved.machine, id) ?? machineEventView(machine, id)
			const incoming = Object.values(machine.states).flatMap(state => Object.entries(state.on ?? {}).filter(([, target]) => target === anchor.state).map(([event]) => event))
			const outgoing = Object.keys(machine.states[anchor.state]?.on ?? {})
			fragments.push({ ...base, at: 'state', state: stateView(model, ref), incoming: [...new Set(incoming)].map(events), outgoing: outgoing.map(events) })
		}
	}
	return fragments
}

/** 錨在操作上的一小段：操作的名稱（沒有時是 key），錨點寫了結果時加上它的名稱。已刪除的操作照樣寫名稱，和名詞相同。 */
function operationFragment(index: DerivedIndex, operationId: string, anchor: Readonly<Record<string, unknown>>): AnchorFragment & Readonly<{ at: 'operation' }> {
	const data = indexedOperation(index, operationId)?.data
	const base = { at: 'operation' as const, operationId, operationTitle: text(data?.title) || text(data?.key), anchorKind: text(anchor.kind) }
	if (!data) return { ...base, missing: 'operation' }
	if (anchor.outcome === undefined) return base
	const outcome = operationOutcomes(data).find(item => item.id === anchor.outcome)
	return outcome ? { ...base, outcome: text(outcome.title) || outcome.key } : { ...base, missing: 'outcome' }
}

/**
 * member 的事件是合成的哪個公開事件派下來的：讀的人認得的是公開事件（它帶 title，member 的事件通常沒有）。找到就用公開事件的 key 和 title。
 * 只看根直接派給這台機器的事件；找不到時是 `undefined`。
 */
function publicEventView(model: LifecycleModel, machineId: string, event: string): ReadingEventView | undefined {
	const root = model.doc.machines[model.doc.root]
	if (root?.kind !== 'composition' || model.doc.root === machineId) return undefined
	const composition = root as LifecycleCompositionElement
	for (const [id, element] of Object.entries(composition.events)) {
		if ((element.dispatch ?? []).some(dispatch => dispatch.event === event && composition.members[dispatch.member]?.machine === machineId)) {
			const shown = eventView(model, id)
			return { id: event, key: shown.key, ...(shown.title === undefined ? {} : { title: shown.title }) }
		}
	}
	return undefined
}

function machineEventView(machine: LifecycleMachineElement, id: string): ReadingEventView {
	const event = machine.events[id]
	return { id, key: event?.key ?? id, ...(event?.title === undefined ? {} : { title: event.title }) }
}

/** 一個公開事件在每台 FSM 上的轉換：根是 FSM 時直接看 `on`；合成時沿 `dispatch` 到 member 的事件（巢狀的合成照樣往下走）。 */
function eventTransitions(model: LifecycleModel, eventId: string): readonly Readonly<{ from: ReadingStateView; to: ReadingStateView }>[] {
	const found: { from: ReadingStateView; to: ReadingStateView }[] = []
	const visit = (machineId: string, event: string, member: LifecycleMemberPath, depth: number) => {
		if (depth > 8) return
		const machine = model.doc.machines[machineId]
		if (!machine) return
		if (machine.kind === 'fsm') {
			const fsm = machine as LifecycleFsmElement
			for (const [state, element] of Object.entries(fsm.states)) {
				const target = element.on?.[event]
				if (target === undefined) continue
				const at = (id: string) => stateView(model, { ...(member.length > 0 ? { member } : {}), state: id })
				found.push({ from: at(state), to: at(target) })
			}
			return
		}
		const composition = machine as LifecycleCompositionElement
		for (const dispatch of composition.events[event]?.dispatch ?? []) {
			const next = composition.members[dispatch.member]?.machine
			if (next !== undefined) visit(next, dispatch.event, [...member, dispatch.member], depth + 1)
		}
	}
	visit(model.doc.root, eventId, [], 0)
	return found
}
