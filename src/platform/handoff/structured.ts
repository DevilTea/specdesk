import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import type { Diagnostic, JsonObject, JsonValue } from '../../domain/validation'
import { isRecord } from '../../domain/validation'
import type { DerivedIndex, IndexedResource, ValidationDiagnostic, ValidationLevel } from '../derived-index/index'
import { lifecycleAnchorTable, type AnchorKind } from '../semantic/anchors'
import { DECISION_TABLE_ASSUMPTIONS, decisionTableAssumptions, EXAMPLE_VALUES_ASSUMPTION, LIFECYCLE_ANALYSIS_ASSUMPTIONS } from '../semantic/coverage'
import { deriveLifecyclePaths, type DerivedCoverage, type DerivedPathsStatus } from '../semantic/derived-paths'
import { directDependencies, tableDependencies } from '../semantic/expression-impact'
import { definitionText } from '../semantic/expression-compile'
import type { GuardAbstraction, GuardedStatus } from '../semantic/guard-abstraction'
import { exampleColumnInfo, storedToKeyValue } from '../semantic/examples-columns'
import { nounView } from '../semantic/expression-reads'
import type { ExpressionWorld, WorldNoun } from '../semantic/expression-world'
import { INITIAL_FIELD, type StoredOutside, type StoredPer } from '../semantic/noun-state'
import { initialUnknown } from '../semantic/state-model-views'
import { dataVersionsOf, expressionPatterns, typePatterns, type DataVersions, type PatternView } from '../semantic/text-patterns'
import type { FragmentDisplay } from '../semantic/fragment-display'
import { indexWorld } from '../semantic/index-contributors'
import { LIFECYCLE_MEMBER_PATH_SEPARATOR, LIFECYCLE_STATE_KEY_SEPARATOR } from '../semantic/lifecycle'
import { checkLifecycle, lifecycleAssertionStatuses, type LifecycleAssertionStatus } from '../semantic/lifecycle-check'
import { lifecycleElementIdOfName } from '../semantic/lifecycle-elements'
import { lifecycleKeyViewPath } from '../semantic/lifecycle-key-view'
import type { EnabledEventsTable } from '../semantic/lifecycle-lint'
import { elementRef, lifecycleModelOf, type LifecycleElementRef, type LifecycleModel } from '../semantic/lifecycle-model'
import { operationNouns } from '../semantic/operation'
import { lifecyclePathTag } from '../semantic/lifecycle-path-tag'
import { lifecycleTriggers, operationConditionRules } from '../semantic/operation-lifecycle'
import { keyedLifecycleViews } from '../semantic/reads'
import type { HandoffExpansion } from './expansion'

/**
 * 交接的 Lifecycle 內容和結構化內文（W-03h3、P1-25；18 §2.1 的 `lifecycles[]`、`nouns[]`、`definitions[]`，D263、D265、D320、D362、D363）。
 * 哪些 Lifecycle、名詞和定義帶進來在 `expansion.ts`，digest 在 `pinned.ts`；這裡把它們的內容整理成交接的形狀。分析結果都是既有的檢查
 * 算的（`lifecycle-check.ts`、`derived-paths.ts`、`lifecycle-lint.ts`），這裡不重新檢查。
 *
 * - **`lifecycles[]`**（{@link HandoffLifecycle}）：每一份整份帶進來的 Lifecycle 一筆。摘要帶 digest、檢查的狀態、錨點對照、每個 assertion 的
 *   結果和必要或探索性的標示、診斷（標明四種的哪一種，D265、D276）、可用事件表和衍生路徑的大小，以及固定的假設說明（D263）。可用事件表
 *   和衍生路徑本身可能很大（各最多 1000 列），和項目的內容一樣在 `detail: 'full'` 或用 `uri` 讀的時候才帶（{@link handoffLifecycleContent}，
 *   D78、24 §1「考慮上下文大小」）〔推得：D78、D363〕。
 * - 名稱照 D337：分析在 ID 名稱上算，輸出時事件、狀態換成元素的 `key`（狀態寫成 `outer.inner=state`），引用另外帶 ID；改 `key` 時 ID
 *   表示的內容不變。
 * - **`nouns[]`、`definitions[]`**（{@link HandoffNoun}、{@link HandoffDefinition}）：沿依賴遞移展開的名詞、公式、Predicate、決策表各一筆
 *   （D362）。公式和 Predicate 帶由結構產生的文字（D306）；`dependencies` 是它直接依賴的名詞和定義的 ID（都在這兩個清單裡）。它們的 key
 *   檢視和分析結果（值域、證明和抽樣的結果、決策表的區域）在內容裡（`context.ts` 的內容讀取）。
 * - **假設說明**（{@link HANDOFF_ANALYSIS_ASSUMPTIONS}；18 §2.1〔推得：D263、D265、D312、D355〕，第三條 2026-12-18 由 D464 修訂成「`eventPath` 上的值不變；受測的操作照 `effect` 改值」）：整份交接帶三條；每份 Lifecycle 另外帶
 *   D263 固定的三條；決策表的定義帶「欄各自獨立取值」，有 Lifecycle 欄時加上「Lifecycle 欄只算可達的組合」（P1-33，D263），條件引用兩份不同的
 *   Lifecycle 時再加上 D282 的說明（`coverage.ts` 的 `decisionTableAssumptions`）。
 */

/** 整份交接的假設說明（18 §2.1「假設說明加上三條」）。 */
export const HANDOFF_ANALYSIS_ASSUMPTIONS: readonly string[] = Object.freeze([
	...DECISION_TABLE_ASSUMPTIONS,
	'A sampled check that found no counterexample is not a proof: it only says the sampled inputs passed. A bounded check covers every input up to the stated number of items in each list, and says nothing about longer lists.',
	EXAMPLE_VALUES_ASSUMPTION,
])

/** 錨點對照的一格：一個公開事件或狀態，和錨定在它上面的 Rule（包括範圍外的；18 §2.1 的 `anchors`）。 */
export type HandoffLifecycleAnchor = Readonly<{
	on: 'event' | 'state'
	/** 事件的元素 ID；狀態是 member 路徑和狀態的 ID（`<member ID 以 . 連接>=<狀態 ID>`）。 */
	id: string
	/** 顯示用的名稱：事件的 `key`，狀態的路徑字串（`outer.inner=state`）。 */
	name: string
	rules: readonly Readonly<{ ref: string; kind: AnchorKind }>[]
}>

/** Lifecycle 的一筆診斷；`kind` 是四種的哪一種或資訊（D265、D276），`path` 是 key 檢視裡的位置。 */
/** `validate` 對這份 Lifecycle 的診斷（模型不合法、條件事件沒有 condition Rule、檢查的發現），`path` 換成 key 檢視的。 */
export type HandoffLifecycleDiagnostic = Diagnostic & Readonly<{ level: ValidationLevel; kind?: DiagnosticKind; target?: string; assertion?: string }>

export type HandoffDerivedPath = Readonly<{
	/** `@spec:path:` 的摘要（D338、D348），改 `key` 不變。 */
	id: string
	events: readonly LifecycleElementRef[]
	given: readonly string[]
	then: readonly string[]
	/** 照決策表的 guard，每個值的組合都走不完這條路徑（11 §7.4〔共識：D405〕：路徑保留，標出來）。 */
	unreachableUnderGuards?: true
}>

/** 交接的 assertion 結果：`underGuards` 是加上決策表的 guard 之後的結論（guard 抽象做完時才有，W-05；`incomplete` 是結論要看不知道會不會發生的事件，D568）。 */
export type HandoffLifecycleAssertion = LifecycleAssertionStatus & Readonly<{ underGuards?: GuardedStatus }>

/** Lifecycle 的內容（`detail: 'full'` 或用 `uri` 讀）：可用事件表和衍生路徑，附固定的假設說明（P1-25「每一項分析結果都帶」，D263）。 */
export type HandoffLifecycleViews = Readonly<{
	assumptions: readonly string[]
	enabled?: EnabledEventsTable
	derivedPaths: Readonly<{ status: DerivedPathsStatus; reason?: 'cases' | 'budget' | 'invalid'; coverage: DerivedCoverage; compact: boolean; claim: string; paths: readonly HandoffDerivedPath[] }>
}>

export type HandoffLifecycle = Readonly<{
	ref: string
	title: string
	/** 屬於誰（17 §1.1）：主體的 Lifecycle 或名詞的 ID，或 `system`。 */
	per?: StoredPer
	uri: string
	/** 行為投影的 digest（列在 `pinned`；D323、D339）。 */
	digest: string
	relations: readonly string[]
	from: readonly string[]
	/** `defineLifecycle()` 和 assertion 的檢查有沒有做完（`lifecycle-check.ts`）。 */
	status: 'complete' | 'incomplete' | 'invalid'
	anchors: readonly HandoffLifecycleAnchor[]
	assertions: readonly HandoffLifecycleAssertion[]
	diagnostics: readonly HandoffLifecycleDiagnostic[]
	/** 可用事件表的大小（表本身在內容裡）：公開事件數和可達狀態數。 */
	enabled: Readonly<{ status: 'complete' | 'truncated' | 'unavailable'; events: number; states: number }>
	/** 衍生路徑的大小和主張（路徑本身在內容裡）。 */
	derivedPaths: Readonly<{ status: DerivedPathsStatus; reason?: 'cases' | 'budget' | 'invalid'; coverage: DerivedCoverage; compact: boolean; cases: number; claim: string }>
	/** 固定的假設說明（D263）；guard 抽象做完時加上它的假設（11 §7.4〔共識：D405〕）。 */
	assumptions: readonly string[]
}>

export type HandoffNoun = Readonly<{
	ref: string
	key: string
	title: string
	/** `definition` 的顯示字串。 */
	definition: string
	/** 型別的摘要、幣別、單位、文字的樣式的說明（D497），和它的 JSON Schema（有 `type` 時；`expression-reads.ts`）。 */
	type?: string
	currency?: string
	unit?: string
	patterns?: readonly PatternView[]
	jsonSchema?: JsonObject
	/** 屬於誰（17 §1.1）：主體的 Lifecycle 或名詞的 ID，或 `system`；目標列在 `references[]`（已經帶進來的除外）。 */
	per?: StoredPer
	/** 一開始的值，寫法和例子列相同；`null` 是沒有值。 */
	initial?: JsonValue
	/** 存下來，但不知道一開始的值（沒有寫）。 */
	initialUnknown?: true
	/** 沒有值和不知道的文字（17 §9.4：兩個不能都只看到空白）。 */
	initialText?: string
	/** 由外面決定（17 §4）：`fixed` 不會變，`free` 隨時可能變。 */
	outside?: StoredOutside
	uri: string
	from: readonly string[]
}>

export type HandoffDefinition = Readonly<{
	ref: string
	kind: 'formula' | 'predicate' | 'decisionTable' | 'operation'
	key: string
	title?: string
	/** 持有它的 Rule（在 `items[]` 或 `references[]` 裡）；操作（D463）是自己的資源，沒有。 */
	holder?: string
	/** 公式、Predicate：由結構產生的文字（D306）。決策表沒有，表的內容用 `uri` 讀。 */
	text?: string
	/** 公式、Predicate：用到的樣式的說明（D497）。公式、Predicate 和決策表（照它的欄的來源）：用到的 Unicode 資料的版本（D500）。 */
	patterns?: readonly PatternView[]
	dataVersions?: DataVersions
	/** 直接依賴的名詞和定義（ID；都在 `nouns[]`、`definitions[]` 裡，已經刪除的除外）。 */
	dependencies: readonly string[]
	/** 決策表：分析的假設（欄各自獨立取值）。 */
	assumptions?: readonly string[]
	uri: string
	from: readonly string[]
}>

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

const text = (value: unknown): string => typeof value === 'string' ? value : ''

function resourceOf(index: DerivedIndex, id: string): IndexedResource | undefined {
	return index.resources.find(resource => resource.id === id)
}

type LifecycleAnalysis = Readonly<{
	model: LifecycleModel | undefined
	check: ReturnType<typeof checkLifecycle>
	enabled: EnabledEventsTable | undefined
	derived: ReturnType<typeof deriveLifecyclePaths> | undefined
}>

// 同一份資源（索引是快取的，資源的 `data` 是同一個物件）只整理一次：分頁和 `uri` 讀取每次都會重組整份交接。
const analyses = new WeakMap<object, LifecycleAnalysis>()

function analysisOf(data: JsonObject): LifecycleAnalysis {
	const known = analyses.get(data)
	if (known) return known
	const model = lifecycleModelOf(data)
	const check = checkLifecycle(data)
	const usable = model !== undefined && check.status !== 'invalid'
	const analysis: LifecycleAnalysis = {
		model,
		check,
		enabled: usable ? keyedLifecycleViews(model, ['enabled']).enabled : undefined,
		derived: usable ? deriveLifecyclePaths(model.compiled.config) : undefined,
	}
	analyses.set(data, analysis)
	return analysis
}

function stateName(model: LifecycleModel | undefined, key: string): string {
	if (!model) return key
	const at = key.lastIndexOf(LIFECYCLE_STATE_KEY_SEPARATOR)
	const member = at < 0 ? [] : key.slice(0, at).split(LIFECYCLE_MEMBER_PATH_SEPARATOR)
	return model.displayState({ ...(member.length > 0 ? { member } : {}), state: at < 0 ? key : key.slice(at + 1) })
}

/** Lifecycle 的假設說明：guard 抽象做完時加上它的假設（有由操作推出的 guard 時另外一句，`guard-abstraction.ts`）。 */
function lifecycleAssumptions(guards: GuardAbstraction | undefined): readonly string[] {
	return guards?.applied ? [...LIFECYCLE_ANALYSIS_ASSUMPTIONS, ...guards.assumptions] : LIFECYCLE_ANALYSIS_ASSUMPTIONS
}

/** 每個 assertion 元素在 guard 之下的結論（一個元素有好幾筆時取最差的，和 {@link lifecycleAssertionStatuses} 相同）。 */
function assertionsUnderGuards(model: LifecycleModel | undefined, check: ReturnType<typeof checkLifecycle>, data: unknown, guards: GuardAbstraction | undefined): readonly HandoffLifecycleAssertion[] {
	const statuses = lifecycleAssertionStatuses(data, check)
	if (!model || !guards?.applied) return statuses
	const under = new Map<string, GuardedStatus>()
	for (const result of check.assertions?.results ?? []) {
		const status = guards.assertions.get(result.path.join('/'))
		const id = model.compiled.locateConfigPath(result.path).element
		if (status === undefined || id === undefined) continue
		const known = under.get(id)
		if (known === undefined || known === 'pass' || status === 'fail') under.set(id, status)
	}
	return statuses.map(item => under.has(item.id) ? { ...item, underGuards: under.get(item.id)! } : item)
}

/**
 * `lifecycles[]`：`validation` 是 `validateDerivedIndex` 的結果，`digestOf` 是 `pinned` 記的 digest，`uriOf` 是交接的 `uri`，`guardsOf` 是每份
 * Lifecycle 的 guard 抽象（W-05；呼叫端先算好，沒有給時照原本的分析）。
 */
export function handoffLifecycles(index: DerivedIndex, expansion: HandoffExpansion, validation: readonly ValidationDiagnostic[], digestOf: (id: string) => string | undefined, uriOf: (id: string) => string, guardsOf: (id: string) => GuardAbstraction | undefined = () => undefined): readonly HandoffLifecycle[] {
	const found = new Map<string, ValidationDiagnostic[]>()
	for (const diagnostic of validation) {
		if (diagnostic.node === undefined) continue
		const list = found.get(diagnostic.node)
		if (list) list.push(diagnostic)
		else found.set(diagnostic.node, [diagnostic])
	}
	return expansion.lifecycles.flatMap((entry): HandoffLifecycle[] => {
		const resource = resourceOf(index, entry.id)
		if (!resource) return []
		const { model, check, enabled, derived } = analysisOf(resource.data)
		const place = model ? lifecycleKeyViewPath(model.doc) : (path: string) => path
		const table = lifecycleAnchorTable(index, entry.id)
		const rules = (entries: readonly Readonly<{ nodeId: string; kind: AnchorKind }>[]) => entries.map(item => ({ ref: item.nodeId, kind: item.kind }))
		// 由操作觸發的事件（D463 (4)）：觸發它的操作上的 condition、permission Rule 也列在那個事件上。
		const world = indexWorld(index)
		const events = new Map<string, { ref: string; kind: AnchorKind }[]>(Object.entries(table.events).map(([id, entries]) => [id, rules(entries)]))
		for (const [event, triggers] of lifecycleTriggers(world, entry.id)) {
			const list = events.get(event) ?? []
			for (const operation of new Set(triggers.map(item => item.operation))) for (const item of operationConditionRules(world, operation)) if (!list.some(known => known.ref === item.rule && known.kind === item.kind)) list.push({ ref: item.rule, kind: item.kind })
			if (list.length > 0) events.set(event, list)
		}
		const anchors: HandoffLifecycleAnchor[] = [
			...[...events.keys()].sort().map(id => ({ on: 'event' as const, id, name: model?.keyOf(id) ?? id, rules: events.get(id)! })),
			...Object.entries(table.states).map(([id, entries]) => ({ on: 'state' as const, id, name: stateName(model, id), rules: rules(entries) })),
		]
		return [Object.freeze({
			ref: entry.id,
			title: isRecord(resource.data.subject) ? text(resource.data.subject.title) : '',
			...(resource.data.per === undefined ? {} : { per: resource.data.per as StoredPer }),
			uri: uriOf(entry.id),
			digest: digestOf(entry.id) ?? check.digest,
			relations: entry.relations,
			from: entry.from,
			status: check.status,
			anchors: Object.freeze(anchors),
			assertions: assertionsUnderGuards(model, check, resource.data, guardsOf(entry.id)),
			diagnostics: Object.freeze((found.get(entry.id) ?? []).map(item => ({ ...Object.fromEntries(Object.entries(item).filter(([field]) => field !== 'file' && field !== 'node')), path: place(item.path) }) as HandoffLifecycleDiagnostic)),
			enabled: !enabled || enabled.status === 'unavailable' ? { status: 'unavailable' as const, events: 0, states: 0 } : { status: enabled.status, events: enabled.events.length, states: enabled.total },
			derivedPaths: derived
				? { status: derived.status, ...(derived.reason === undefined ? {} : { reason: derived.reason }), coverage: derived.coverage, compact: derived.compact, cases: derived.paths.length, claim: derived.claim }
				: { status: 'unavailable' as const, reason: 'invalid' as const, coverage: 'effects' as const, compact: false, cases: 0, claim: '' },
			assumptions: lifecycleAssumptions(guardsOf(entry.id)),
		})]
	})
}

/** 一份 Lifecycle 的可用事件表和衍生路徑（內容）；索引裡沒有、或內容不合法時是 undefined。`guards` 標出 guard 之下走不完的路徑（W-05）。 */
export function handoffLifecycleContent(index: DerivedIndex, id: string, guards?: GuardAbstraction): HandoffLifecycleViews | undefined {
	const resource = resourceOf(index, id)
	if (!resource) return undefined
	const { model, enabled, derived } = analysisOf(resource.data)
	if (!model || !derived) return undefined
	return {
		assumptions: lifecycleAssumptions(guards),
		...(enabled ? { enabled } : {}),
		derivedPaths: {
			status: derived.status,
			...(derived.reason === undefined ? {} : { reason: derived.reason }),
			coverage: derived.coverage,
			compact: derived.compact,
			claim: derived.claim,
			paths: derived.paths.map((path) => {
				const events = path.events.map(event => lifecycleElementIdOfName(event) ?? event)
				return { id: lifecyclePathTag(id, events), events: events.map(event => elementRef(model, event)), given: path.given.map(model.displayCompiledState), then: path.then.map(model.displayCompiledState), ...(guards?.pathUnreachable(path.events) ? { unreachableUnderGuards: true as const } : {}) }
			}),
		},
	}
}

/** `nouns[]`：`display` 要先讀好這些名詞的 `definition`（{@link nounDefinitionSlots}）。 */
export function handoffNouns(index: DerivedIndex, expansion: HandoffExpansion, display: FragmentDisplay, uriOf: (id: string) => string): readonly HandoffNoun[] {
	const world = indexWorld(index)
	return expansion.definitions.flatMap((entry): HandoffNoun[] => {
		const noun = entry.kind === 'noun' ? world.noun(entry.id) : undefined
		if (!noun) return []
		const view = nounView(world, entry.id)
		return [Object.freeze({ ref: entry.id, key: text(noun.data.key), title: text(noun.data.title), definition: display.show(noun.data.definition).text, ...view, ...nounState(world, noun), uri: uriOf(entry.id), from: entry.from })]
	})
}

const INITIAL_NONE = 'No value at first.'
const INITIAL_UNKNOWN = 'The first value is not written (unknown).'

/** 名詞的狀態模型欄位（17 §9.4〔共識：D563〕）；都沒寫、也不是存下來的時是空的。 */
function nounState(world: ExpressionWorld, noun: WorldNoun): Pick<HandoffNoun, 'per' | 'initial' | 'initialUnknown' | 'initialText' | 'outside'> {
	const { per, initial, outside } = noun.data
	const unknown = initialUnknown(world, noun.id)
	return {
		...(per === undefined ? {} : { per: per as StoredPer }),
		...(Object.hasOwn(noun.data, INITIAL_FIELD) ? { initial: storedToKeyValue(initial, exampleColumnInfo({ noun: noun.id }, world, () => undefined)) as JsonValue } : {}),
		...(unknown ? { initialUnknown: true as const } : {}),
		...(unknown ? { initialText: INITIAL_UNKNOWN } : initial === null ? { initialText: INITIAL_NONE } : {}),
		...(outside === undefined ? {} : { outside: outside as StoredOutside }),
	}
}

/** 展開的名詞的 `definition`（片段陣列），給 `FragmentDisplay.load`。 */
export function nounDefinitionSlots(index: DerivedIndex, expansion: HandoffExpansion): readonly unknown[] {
	const world = indexWorld(index)
	return expansion.definitions.flatMap(entry => entry.kind === 'noun' ? [world.noun(entry.id)?.data.definition] : [])
}

/** `definitions[]`。 */
export function handoffDefinitions(index: DerivedIndex, expansion: HandoffExpansion, uriOf: (id: string) => string): readonly HandoffDefinition[] {
	const world = indexWorld(index)
	const listed = new Set(expansion.definitions.map(entry => entry.id))
	const dependencies = (ids: readonly string[]) => Object.freeze([...new Set(ids)].filter(id => listed.has(id)).sort(compareCodeUnits))
	const operations = new Map(index.resources.filter(resource => resource.kind === 'operation').map(resource => [resource.id, resource]))
	return expansion.definitions.flatMap((entry): HandoffDefinition[] => {
		// 操作（D463）：`key`、`title`，依賴是 `params`、`changes`、`returns`、`choices` 的名詞；內容用 `uri` 讀。
		if (entry.kind === 'operation') {
			const data = operations.get(entry.id)?.data
			if (!data) return []
			return [Object.freeze({ ref: entry.id, kind: 'operation' as const, key: text(data.key), ...(typeof data.title === 'string' ? { title: data.title } : {}), dependencies: dependencies(operationNouns(data)), uri: uriOf(entry.id), from: entry.from })]
		}
		if (entry.kind === 'noun' || entry.holder === undefined) return []
		const base = { ref: entry.id, kind: entry.kind, holder: entry.holder, uri: uriOf(entry.id), from: entry.from }
		if (entry.kind === 'decisionTable') {
			const table = world.decisionTable(entry.id)
			const dataVersions = table && dataVersionsOf(world, { tables: [table.table] })
			return table ? [Object.freeze({ ...base, key: table.key, ...(dataVersions ? { dataVersions } : {}), dependencies: dependencies(tableDependencies(world, table.table)), assumptions: decisionTableAssumptions(table.table) })] : []
		}
		const definition = world.definition(entry.id)
		if (!definition) return []
		const shown = definitionText(world, entry.id)
		const patterns = [...typePatterns(definition.element.formula?.type), ...expressionPatterns(definition.element.formula?.expression ?? definition.element.predicate?.predicate)]
		const dataVersions = dataVersionsOf(world, { ids: [entry.id] })
		return [Object.freeze({ ...base, key: definition.element.key, ...(definition.element.title === undefined ? {} : { title: definition.element.title }), ...(shown === undefined ? {} : { text: shown }), ...(patterns.length > 0 ? { patterns } : {}), ...(dataVersions ? { dataVersions } : {}), dependencies: dependencies(directDependencies(world, definition)) })]
	})
}
