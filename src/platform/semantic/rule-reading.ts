import { isRecord, type JsonObject, type JsonValue } from '../../domain/validation'
import type { DerivedIndex } from '../derived-index/index'
import { workspaceExampleAnalyses } from './coverage'
import { decisionTableColumnNames } from './decision-table-key-view'
import { prepareEvaluation } from './expression-compile'
import type { ExpressionWorld } from './expression-world'
import { stateView, eventView, type ReadingEventView, type ReadingStateView } from './feature-reading'
import type { LifecycleCompositionElement, LifecycleFsmElement, LifecycleMachineElement, LifecycleMemberPath } from './lifecycle-elements'
import type { LifecycleModel } from './lifecycle-model'
import type { SemanticSource } from './nodes'
import { loadedLifecycles } from './reads'

/**
 * Rule 在閱讀模式的第 2 層：一個例子（11 §6「節點檢視的分層和兩種模式」〔共識：D435 (4)〕〔推得：D439 (7)〕）。依內容的種類取一種，先後是
 * 決策表、公式或 Predicate、錨點：
 *
 * - `table`：決策表的第一條規則，條件和結果各寫成「欄 → 值」，畫面組成一句話。欄的名稱和節點檢視的表頭同一份（`decisionTableColumnNames`）；
 *   對不上任何欄的 key 照寫。
 * - `values`：有例子表、算到這條 Rule 的 Scenario 裡，示範這條 Rule 的先、再依 ID，第一個的第一列（「算到」和「在例子上的值」同一份判斷，
 *   `rule-examples-view.ts`；一列沒有給齊任何一個定義的輸入時往下找）：這一列給的、這條 Rule 的定義要讀的名詞和值，以及算出的每個公式和
 *   Predicate。
 * - `anchor`：只有錨點時，每個錨點在狀態圖上的一小段：事件錨點是這個事件的轉換（從哪些狀態到哪個狀態），狀態錨點是這個狀態和進出它的事件。
 * - `none`：都沒有（畫面寫「還沒有例子」）。
 *
 * 值照傳輸格式（十進位字串、enum 的值、boolean）。只讀。
 */
export type RuleReadingExample =
	| Readonly<{ kind: 'table'; title?: string; when: readonly ReadingCell[]; then: readonly ReadingCell[] }>
	| Readonly<{ kind: 'values'; scenario: Readonly<{ id: string; title: string }>; row: Readonly<{ id: string; title?: string }>; inputs: readonly ReadingCell[]; results: readonly ReadingResult[] }>
	| Readonly<{ kind: 'anchor'; fragments: readonly AnchorFragment[] }>
	| Readonly<{ kind: 'none' }>

export type ReadingCell = Readonly<{ label: string; value: JsonValue }>
/** 一個定義算出的值；`failed` 是求不出值時的原因代碼。 */
export type ReadingResult = Readonly<{ id: string; label: string; kind: 'formula' | 'predicate' } & ({ value: string | boolean } | { failed: string })>

export type AnchorFragment = Readonly<{ lifecycleId: string; lifecycleTitle: string; anchorKind: string }> & (
	| Readonly<{ at: 'event'; event: ReadingEventView; transitions: readonly Readonly<{ from: ReadingStateView; to: ReadingStateView }>[] }>
	| Readonly<{ at: 'state'; state: ReadingStateView; incoming: readonly ReadingEventView[]; outgoing: readonly ReadingEventView[] }>
	| Readonly<{ at: 'unresolved' }>
)

const text = (value: unknown): string => typeof value === 'string' ? value : ''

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
		const values = await valuesExample(index, world, ruleId)
		if (values) return values
	}
	if (Array.isArray(data.anchors) && data.anchors.length > 0) {
		const fragments = await anchorFragments(source, data)
		if (fragments.length > 0) return { kind: 'anchor', fragments }
	}
	return { kind: 'none' }
}

async function tableExample(world: ExpressionWorld, source: SemanticSource, data: JsonObject, keyView: JsonObject): Promise<RuleReadingExample | undefined> {
	const table = keyView.decisionTable
	if (!isRecord(table) || !Array.isArray(table.rules) || !Array.isArray(table.outputs)) return undefined
	const first = table.rules.find(isRecord) as JsonObject | undefined
	if (!first) return undefined
	const names = decisionTableColumnNames(table, world, await loadedLifecycles(source, data))
	const label = new Map<string, string>()
	for (const name of names) {
		label.set(name.id.toLowerCase(), name.display)
		if (name.key !== '') label.set(name.key.toLowerCase(), name.display)
	}
	const when = isRecord(first.when) ? Object.entries(first.when).map(([key, value]) => ({ label: label.get(key.toLowerCase()) ?? key, value: jsonOf(value) })) : []
	const outputs = table.outputs.filter(isRecord) as readonly JsonObject[]
	const then = isRecord(first.then)
		? outputs.flatMap((output) => {
				const key = text(output.key)
				const value = (first.then as JsonObject)[key]
				return value === undefined ? [] : [{ label: text(output.title) || key, value: jsonOf(value) }]
			})
		: []
	const title = text(first.title)
	return { kind: 'table', ...(title ? { title } : {}), when, then }
}

async function valuesExample(index: DerivedIndex, world: ExpressionWorld, ruleId: string): Promise<RuleReadingExample | undefined> {
	const prepared = world.definitionsOf(ruleId).flatMap((definition) => {
		const ready = prepareEvaluation(world, [definition.id])
		return ready.ok ? [{ definition, nouns: [...ready.nouns], evaluate: ready.evaluate }] : []
	})
	if (prepared.length === 0) return undefined
	// 示範這條 Rule 的 Scenario 先（D439 (7)），依 ID；之後是其他算到它的。
	const analyses = await workspaceExampleAnalyses(index)
	const demonstrating = new Set(index.resources.filter(resource => resource.kind === 'scenario' && Array.isArray(resource.data.demonstrates) && resource.data.demonstrates.includes(ruleId)).map(resource => resource.id))
	const ordered = [...analyses].sort(([left], [right]) => Number(demonstrating.has(right)) - Number(demonstrating.has(left)) || (left < right ? -1 : left > right ? 1 : 0))
	for (const [scenario, analysis] of ordered) {
		if (!analysis.usable || !analysis.reached.has(ruleId)) continue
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

async function anchorFragments(source: SemanticSource, data: JsonObject): Promise<readonly AnchorFragment[]> {
	const lifecycles = await loadedLifecycles(source, data)
	const titles = new Map<string, string>()
	const fragments: AnchorFragment[] = []
	for (const anchor of (data.anchors as readonly unknown[]).filter(isRecord)) {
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
			const events = (id: string): ReadingEventView => machineEventView(machine, id)
			const incoming = Object.values(machine.states).flatMap(state => Object.entries(state.on ?? {}).filter(([, target]) => target === anchor.state).map(([event]) => event))
			const outgoing = Object.keys(machine.states[anchor.state]?.on ?? {})
			fragments.push({ ...base, at: 'state', state: stateView(model, ref), incoming: [...new Set(incoming)].map(events), outgoing: outgoing.map(events) })
		}
	}
	return fragments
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
