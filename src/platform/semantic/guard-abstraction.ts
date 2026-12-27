import { getLifecycleEnabledEventTable, verifyLifecycleAssertions, type LifecycleAssertionResult, type LifecycleAssertionWitness, type LifecycleSnapshot, type LifecycleTransitionQuery } from 'bedrock/lifecycle'

import { canonicalJsonStringify } from '../../domain/canonical-json'
import { isRecord } from '../../domain/validation'
import { activeLifecycleLimits } from './check-limits'
import { canonical, shift } from './boundary-coverage'
import { checkDecisionTable, type DecisionTableAnalysisView, type LifecycleDomainResolver, type ResolvedColumn } from './decision-table-check'
import type { StoredBox, StoredRegion } from './decision-table-compile'
import { conditionDefined } from './definedness'
import { compareDecimals, isAbsence, isDecimalString, latticeScale, localDefinitionTypes, NO_VALUE, validateDecisionTable, type StoredCell, type StoredCondition, type StoredDecisionTable, type StoredInput } from './decision-table'
import { guardsOfLifecycle, nounsReadBy, statesReadBy } from './examples-check'
import { activeGuardLimits, GUARD_COMBINATION_LIMIT_VARIABLE, GUARD_WORK_LIMIT_VARIABLE, type GuardAbstractionLimits } from './guard-limits'
import type { ExpressionWorld, WorldDecisionTable } from './expression-world'
import { snapshotStateKeys } from './lifecycle'
import { assertionElement, assertionFailure, checkLifecycle, defineLifecycleModel, type LifecycleFinding } from './lifecycle-check'
import { lifecycleCompiledName } from './lifecycle-elements'
import { lifecycleModelOf, type LifecycleStateRef } from './lifecycle-model'
import type { StoredOutcome } from './operation'
import { nounsInCondition, readsStateOf, sourceAtState, type SourceAtState, type StatefulSource } from './state-values'
import { sameMember } from './output-facts'
import { outputName } from './output-reads'
import { FALSE, TRUE } from './stored-conditions'
import { choiceRules, predicateReads } from './operation-choices'
import { unansweredSource, type Unanswered } from './operation-composition'
import { answersAllow, derivedGuards, derivedKeys, regionOf, lifecycleTriggers, guardVariableKey, statefulKey, type DerivedPart, type DerivedStateful, type DerivedTable } from './operation-lifecycle'
import { returnedReadByConditions, returnedReadByEffect } from './operation-returns'
import { operationTestDependencies } from './operation-under-test'

/**
 * guard 抽象（W-05，11 §7.4〔共識：D396、D405〕）：Lifecycle 原本的分析把條件事件當成環境的自由選擇（D263）；這一層在模型外面，照決策表的 guard
 * 判斷條件事件能不能發生，再重跑 assertion。Lifecycle 的撰寫格式和 `bedrock/lifecycle` 的模型不改，資料不進模型（D396）。
 *
 * **變數和值**〔推得：D405 的假設「用到的值在整條路徑上不變」〕：guard 所在的表的輸入欄依來源合成變數（同一個名詞、公式、Predicate，或另一份
 * Lifecycle 的同一個 member，在每張表都是同一個變數）。讀這份 Lifecycle 自己狀態的欄不是變數，在每個快照上讀那時的狀態。每個變數只取能分出差別的值：
 * 表的區域（可能的區域、每個 guard 產生和不產生事件的區域）在那個變數上的條件把值分成幾類，每一類取最小的代表值（數值的候選是每個端點和它前後一格、
 * 型別的上下限）。公式和 Predicate 當成獨立的值，不追它們讀的名詞〔推得：D405，實作細節〕。
 *
 * **跟著狀態變的值**〔推得：D405、D503 (3)〕：沿公式、Predicate、決策表輸出或由定義算出的名詞讀到這份 Lifecycle 狀態的欄，值在路徑上會變，不是變數。在每個快照把那時的狀態代進去
 * （`state-values.ts`）：狀態就決定的是一個值；還要看名詞的，剩下的條件（不再讀狀態）是變數；還要看操作的參數的照推出的 guard 投影掉。代不出來時是
 * `lifecycle.guard_check_incomplete`，不當成一個不變的值去推論。
 *
 * **求不出值的欄**〔推得：D405，沒有決定時不推論〕：公式、Predicate、由定義算出的名詞和上游的輸出證不出一定求得出值時（例如拿沒有給的名詞去比），多一類「求不出」（{@link UNANSWERED}）。
 * 讀到它的那張表在那個組合沒有決定。跟著狀態變的值也一樣，另外用一個變數分開（同一個來源在每個快照一起求得出或求不出）。
 * 操作推出的 guard 也看這一類〔共識：D565〕：證得出選不到觸發的結果才拿掉那條邊。求不出值的條件不限；決定結果的表有一欄求不出值時整張表沒有答案，它的欄都不限（見 {@link derivedState}）。
 *
 * **不確定的邊**〔共識：D568〕：因為求不出值才留著的邊（上一段的兩種 guard 都是，還有失敗的結果在決定結果的表沒有單一答案時）不知道存不存在。有這種邊的組合用 `bedrock/lifecycle` 的
 * `uncertain` 檢查兩次：`pessimistic` 成立的是不管那些邊在不在都成立，`optimistic` 不成立的是不管在不在都不成立，兩邊都不是就是沒有查完。沒有這種邊的組合照舊只檢查一次。
 * 環境事件的表和成功的結果因為缺口留著的邊照原本的分析，不算不確定（docs/plan/strictness.md）。
 *
 * **一個組合**：每個變數取一類的代表值。不讀這份 Lifecycle 狀態的表，組合落在可能的區域之外（`infeasible` 排除的部分）時整個組合不可能，不算。
 * 在一個快照上，條件事件的某個 guard 落在「不產生」的區域時那條邊不存在；落在「產生」的區域、或表沒有決定（缺口、矛盾、不可能，或有一欄求不出值）時照原本的分析
 * 保留〔推得：D405，沒有決定時不推論〕。同一組被拿掉的邊只檢查一次。
 * 狀態的謂詞（`enabled`、`deadEnd`）也照那一組判斷〔共識：D429〕：被拿掉的邊上的事件在那個快照不算可用，所有出口都被拿掉的非終點狀態算 `deadEnd`。
 * 這是 `bedrock/lifecycle` 的邊過濾（`allowTransition`）本身的規則；這裡只拿掉根宣告的邊，所以只影響根上沒有 `member` 的謂詞。用 `member` 選的謂詞照那個
 * member 自己的模型判斷〔推得：D429〕。
 *
 * **結果**（D405）：
 * - assertion 的結論在所有組合上合起來看：invariant、transition、recoverability、response 在某個組合上不成立就是不成立（附上那個組合的值和
 *   witness）；reachability 在某個組合上成立就成立。巢狀宣告（`defs`）的 assertion 不在根的事件上，照原本的結果〔推得：D405〕。
 * - 原本 FAIL、加上 guard 之後每個組合都成立：改列資訊，寫明假設。
 * - 原本 FAIL、加上 guard 之後仍然不成立：照原本的種類（必要的是已知矛盾，D265），附上反例的值。
 * - 原本成立、加上 guard 之後不成立：一樣是 `lifecycle.assertion_failed`，必要的是已知矛盾、探索性的是資訊，附上反例的值。
 * - 有組合沒有查完、又沒有別的組合給出確定的結論（reachability 的成立、其他種類的不成立）：`lifecycle.guard_check_incomplete`，位置是那個 assertion，附上那個組合的值、走法，和哪個事件的
 *   哪一個條件求不出值（D568）。
 * - 原本走得到、每個組合都走不到的狀態（不確定的邊算走得到，D565）：`lifecycle.state_unreachable_under_guards`，未完成。衍生路徑保留，{@link GuardAbstraction.pathUnreachable} 標出
 *   每個組合都走不完的路徑。
 * - 每一筆都附上假設 {@link GUARD_ABSTRACTION_ASSUMPTION}；交接的 Lifecycle 假設也加上這一句（`applied`）。
 * - 組合超過組合上限、guard 的表不能分析（編譯不過、分析沒有完成）、或用完工作量上限（{@link GuardAbstractionLimits}，`guard-limits.ts`，
 *   D415：兩個上限都能用平台設定調整）：`lifecycle.guard_check_incomplete`，檢查沒有完成，寫出查了幾組、共幾組和要調的設定；原本的分析結果照舊。
 *
 * **由操作推出的 guard**（D463 (4)、D493 (4)，`operation-lifecycle.ts` 的 `derivedGuards`）：由操作觸發的事件（不論有沒有標成條件事件）照觸發它的操作的合成推出
 * 事件可能發生的區域；組合落在區域外時那條邊不存在。區域的欄照同一種變數取值（只有文字的錨點是固定的 boolean 變數），讀這份 Lifecycle 自己狀態的欄讀那個快照的狀態。
 * 觸發的操作的合成算不出（表不合法、超過預算）時是 `lifecycle.guard_check_incomplete`。只讀事件獨佔的變數的區域併成一個 boolean（見 {@link collapseRegion}）；
 * 找區域外的值也算工作量、定時讓出執行緒，用完工作量上限時一樣是檢查沒有完成（D415 (3)）。訊息裡的 guard 種類和附的假設照實際套用的 guard。
 *
 * **guard 讀的值被操作改掉**（`lifecycle.guard_value_changed_by_operation`，資訊；D405 的假設、D463 (4) 之後的推得）：guard（決策表的 guard 和推出的 guard）沿
 * Predicate、公式、`definedBy` 和上游的表讀到的名詞，出現在任何一個沒有軟刪除的操作的任何一個結果的 `changes` 裡時，提醒「用到的值在整條路徑上不變」的假設
 * 可能不成立。每個名詞一筆，位置是 Lifecycle 的根。結果 `creates` 這份 Lifecycle 時，它的 `changes` 是新主體的初值（D493 (3)），不算改掉；這個操作讀到那個名詞操作前的值時
 * 照舊算（D533，見 {@link readBefore}）。
 */

/** guard 抽象的假設（11 §7.4「條件照決策表判斷，用到的值在整條路徑上不變」〔共識：D405〕）。 */
export const GUARD_ABSTRACTION_ASSUMPTION = 'Condition events follow their decision-table guards, and the values the guards read stay the same along the whole path.'

/**
 * 由操作推出的 guard 的假設〔推得：D405 (3)、D463 (4)〕：被操作觸發的事件只在觸發它的操作的 condition、permission Rule 選到觸發的結果時發生（推出的區域，
 * 包括別的事件不可用時經過 `whenUnavailable` 換過來的結果，D463 (3)）；它們可能求不出值時事件當成可能發生（D565）。操作的 `params` 每次呼叫各自取值、投影掉。有推出的 guard 時接在 {@link GUARD_ABSTRACTION_ASSUMPTION} 後面。
 */
export const DERIVED_GUARD_ASSUMPTION = 'Events that operations trigger happen only for values with which the condition and permission Rules of those operations select an outcome triggering them, including an outcome reached through whenUnavailable, or may have no value; the operations\' params are left free.'

/** 連續算這麼久（毫秒）就讓出一次執行緒。 */
const GUARD_YIELD_INTERVAL_MS = 50

export type GuardedStatus = 'pass' | 'fail' | 'incomplete'

export type GuardAbstraction = Readonly<{
	/** guard 抽象有沒有完成：沒有完成時 `findings` 是原本的結果加上「檢查沒有完成」。 */
	applied: boolean
	/** 取代 `checkLifecycle(data).findings` 的建議性結果（`advisory`）。 */
	findings: readonly LifecycleFinding[]
	/** 每個組合都走不完的事件序列（編譯名稱）。沒有完成時一律 false。 */
	pathUnreachable: (events: readonly string[]) => boolean
	/** 這次分析附的假設（{@link GUARD_ABSTRACTION_ASSUMPTION}，有推出的 guard 時再加 {@link DERIVED_GUARD_ASSUMPTION}）；沒有完成時是空的。 */
	assumptions: readonly string[]
	/** 每個 assertion（編譯結果的路徑以 `/` 連接）在 guard 之下的結論；`incomplete` 是結論要看不確定的邊（D568）。 */
	assertions: ReadonlyMap<string, GuardedStatus>
	/** 做完的檢查花了多少：組合數、不同的「被拿掉的邊和不確定的邊」有幾種、用掉的工作量（量測和調上限時看，D415）。沒有完成時沒有。 */
	statistics?: Readonly<{ combinations: number; removedEdgeSets: number; work: number }>
}>

/** `limits` 沒有給時是目前生效的上限（{@link activeGuardLimits}：平台設定的值，沒有載入設定時是預設值）。 */
export type GuardAbstractionContext = Readonly<{ world: ExpressionWorld; lifecycles: LifecycleDomainResolver; limits?: GuardAbstractionLimits }>

/** 這一欄求不出值（和沒有值 `NO_VALUE` 不同，見檔頭「求不出值的欄」）。 */
const UNANSWERED: unique symbol = Symbol('cannot be worked out')
/** 狀態代不進去、只知道還要看操作的參數：這一欄不限，但是選到了也不算確定（D568）。 */
const UNSURE: unique symbol = Symbol('not worked out')
type PointValue = StoredInput | typeof UNANSWERED
/** 沿定義讀這份 Lifecycle 狀態的來源求不求得出值的變數（見 {@link followStates}）的 key 開頭。 */
const ANSWERED_PREFIX = 'answered\u0000'
/** 推出的區域的一欄在一個組合和快照上的值；`free` 是看操作的參數，不限。 */
type RegionValue = PointValue | typeof UNSURE | 'free'
/** 一條邊在一個組合上：確定在、不知道在不在（D568）、確定不在。 */
type EdgeState = 'certain' | 'uncertain' | 'absent'
/** 一個組合：變數的 key → 值。 */
type Point = ReadonlyMap<string, PointValue>
/** `unanswered`：證不出一定求得出值時，值的分類多一類 {@link UNANSWERED}；一定求不出時只有這一類。`folded` 是併成的 boolean 有哪幾類（見 {@link collapseRegion}）。 */
type Variable = { key: string; display: string; label: (value: StoredInput) => string; type: ResolvedColumn['type']; conditions: StoredCell[]; unanswered?: Unanswered; folded?: readonly PointValue[]; classes?: readonly PointValue[] }
type GuardTable = Readonly<{ table: WorldDecisionTable; analysis: DecisionTableAnalysisView; columns: readonly ResolvedColumn[]; members: ReadonlyMap<string, readonly string[] | undefined>; stateful: ReadonlyMap<string, string>; readsSelf: boolean; variables: ReadonlyMap<string, string> }>
type Guard = Readonly<{ event: string; table: GuardTable; index: number }>
/** 由操作推出的 guard：區域以變數的 key 寫，`self` 的欄讀快照的狀態；`size` 是方塊數。 */
type DerivedGuard = Readonly<{ parts: readonly DerivedPart[]; size: number; selfMembers: ReadonlyMap<string, readonly string[] | undefined>; numeric: ReadonlySet<string>; collapsed?: string; doubted?: ReadonlySet<string> }>
/** 沿定義讀這份 Lifecycle 狀態的值在一個快照上（見檔頭「跟著狀態變的值」）：給一個組合算出值；`free` 是還要看操作的參數，不限。 */
type ValueAtRow = (point: Point) => RegionValue
type Row = Readonly<{ stateful: ReadonlyMap<string, ValueAtRow>; snapshot: LifecycleSnapshot; states: readonly LifecycleStateRef[]; keys: readonly string[]; transitions: readonly Readonly<{ event: string; target: number; edge: number }>[] }>
/** 一個 assertion 在所有組合上合起來的結果：有沒有哪一組成立、第一個不成立的組合的值和 witness、第一個沒有查完的組合（`doubts` 是哪些事件的哪個條件求不出值）。 */
type Merged = { passed: boolean; failed?: AtValues; undecided?: AtValues & Readonly<{ doubts: string }> }
type AtValues = Readonly<{ values: readonly PointValue[]; witness?: string }>

const cache = new WeakMap<ExpressionWorld, Map<string, Promise<GuardAbstraction>>>()

/** 一份 Lifecycle 的 guard 抽象（每個世界、每份 Lifecycle 算一次）。 */
export function guardAbstraction(lifecycleId: string, data: unknown, context: GuardAbstractionContext): Promise<GuardAbstraction> {
	let perWorld = cache.get(context.world)
	if (!perWorld) cache.set(context.world, perWorld = new Map())
	// 上限也是鍵：同一個世界用不同的上限問，結果可能不同。Lifecycle 的上限（D421）也影響結果。
	const limits = context.limits ?? activeGuardLimits()
	const key = `${lifecycleId}\u0000${limits.combinations}\u0000${limits.work}\u0000${activeLifecycleLimits().maxWork}`
	let found = perWorld.get(key)
	if (!found) perWorld.set(key, found = compute(lifecycleId, data, context, limits))
	return found
}

const unchanged = (findings: readonly LifecycleFinding[]): GuardAbstraction => ({ applied: false, findings, pathUnreachable: () => false, assertions: new Map(), assumptions: [] })

/** 沒有 guard 的 Lifecycle：原本的結果只在有人讀 `findings` 時才檢查（覆蓋只看 `applied`，不必再檢查一次，P1-15 的快取）。 */
function withoutGuards(data: unknown): GuardAbstraction {
	let findings: readonly LifecycleFinding[] | undefined
	return { applied: false, get findings() { return findings ??= advisoryOf(data) }, pathUnreachable: () => false, assertions: new Map(), assumptions: [] }
}

const advisoryOf = (data: unknown): readonly LifecycleFinding[] => checkLifecycle(data).findings.filter(finding => finding.level === 'advisory')

/** 排序過的編號裡有沒有這一個（二分搜尋；「被拿掉的邊」可能有幾十萬種，每一種都要查）。 */
function includesSorted(sorted: Int32Array, value: number): boolean {
	let low = 0
	let high = sorted.length - 1
	while (low <= high) {
		const middle = (low + high) >> 1
		const at = sorted[middle]!
		if (at === value) return true
		if (at < value) low = middle + 1
		else high = middle - 1
	}
	return false
}

async function compute(lifecycleId: string, data: unknown, context: GuardAbstractionContext, limits: GuardAbstractionLimits): Promise<GuardAbstraction> {
	const model = lifecycleModelOf(data)
	const entries = model ? guardsOfLifecycle(lifecycleId, context.world).filter(entry => model.publicEvents.has(entry.event)) : []
	const triggered = model ? [...lifecycleTriggers(context.world, lifecycleId).keys()].filter(event => model.publicEvents.has(event)) : []
	if (!model || (entries.length === 0 && triggered.length === 0)) return withoutGuards(data)
	const check = checkLifecycle(data)
	const root = model.compiled.locateConfigPath([]).pointer
	// 推出的 guard（D463 (4)）和 guard 讀的值被操作改掉的提醒（見檔頭）。
	const derived = triggered.length > 0 ? await derivedGuards(context.world, lifecycleId, context.lifecycles) : undefined
	const read = new Set<string>()
	let readKnown = true
	for (const entry of entries) {
		const found = nounsReadBy(context.world, { kind: 'table', id: entry.table.id })
		if (found) for (const noun of found) read.add(noun)
		else readKnown = false
	}
	if (derived?.status === 'complete') for (const event of triggered) for (const noun of derived.nouns.get(event) ?? []) read.add(noun)
	const changedNotes = readKnown || read.size > 0 ? changedByOperations(context.world, lifecycleId, read, root, text => model.compiled.message(text)) : []
	const advisory = [...check.findings.filter(finding => finding.level === 'advisory'), ...changedNotes]
	if (check.status !== 'complete' || !check.assertions) return unchanged(advisory)
	// 訊息裡的「哪一種 guard」：決策表的 guard、由觸發事件的操作推出的 guard，或兩種都有。
	// 推出的 guard 實際套用（`derivedOf`）之後照套用的重算，和附的假設一致；之前照可能套用的事件（推不出時是全部被觸發的事件）。
	const labelOf = (derivedApplied: boolean) => entries.length > 0 && derivedApplied ? 'the decision-table guards and the guards derived from the operations that trigger its events' : entries.length > 0 ? 'the decision-table guards' : 'the guards derived from the operations that trigger its events'
	const partsOf = new Map(derived?.status === 'complete' ? triggered.map(event => [event, derived.regions.get(event) ?? []] as const) : [])
	const constrained = derived?.status === 'complete' ? triggered.filter(event => !partsOf.get(event)!.some(alwaysSelected)) : triggered
	let guardsLabel = labelOf(constrained.length > 0)
	const incomplete = (message: string): GuardAbstraction => unchanged([...advisory, { code: 'lifecycle.guard_check_incomplete', path: root, message: model.compiled.message(`${message}; the analysis without guards stands (11 §7.4, D405).`), level: 'advisory', kind: 'checkIncomplete' }])
	if (derived?.status === 'incomplete') return incomplete(`The guard check under ${guardsLabel} did not run: they cannot be computed from the operations (${derived.reason}) (D463)`)
	if (derived?.unreadable !== undefined) return incomplete(`The guard check under ${guardsLabel} did not run: ${derived.unreadable} (D463)`)

	// guard 所在的表：分析不了時整個抽象不做。
	const tables = new Map<string, GuardTable>()
	const variables = new Map<string, Variable>()
	/** 跟著這份 Lifecycle 的狀態變的值（見檔頭）：key → 來源。 */
	const stateful = new Map<string, DerivedStateful>()
	/** 其中決策表讀的（guard 的表、決定結果的表）：求不出值時整張表沒有決定，和不限不同。 */
	const statefulColumns = new Set<string>()
	/** 其中值本身會用到的：決策表的欄，或在推出的區域裡。其他的只看求不求得出（決定結果的表裡沒有規則看的欄）。 */
	const statefulValues = new Set<string>()
	for (const entry of entries) {
		if (tables.has(entry.table.id)) continue
		const analyzed = await analyzeTable(entry.table, context)
		if (!analyzed) return incomplete(`The guard check under ${guardsLabel} did not run: the decision table ${entry.table.key} that guards a condition event cannot be analyzed (validate reports why)`)
		const inputs = (Array.isArray(entry.table.table.inputs) ? entry.table.table.inputs : []) as unknown as readonly Readonly<{ id: string; source: Readonly<{ member?: readonly string[] }> }>[]
		const sources = new Map(inputs.map(column => [column.id, column.source]))
		const members = new Map<string, readonly string[] | undefined>()
		const tableVariables = new Map<string, string>()
		const tableStateful = new Map<string, string>()
		const regions = [analyzed.analysis.possible ?? [], ...(analyzed.analysis.guards ?? []).flatMap(guard => [guard.occurs, guard.absent])]
		for (const column of analyzed.columns) {
			const member = sources.get(column.id)?.member
			if (column.kind === 'lifecycle' && column.target === lifecycleId) {
				members.set(column.id, member)
				continue
			}
			if (column.kind !== 'lifecycle' && column.kind !== 'operation') {
				const source: StatefulSource = { kind: column.kind, target: column.target }
				if (readsStateOf(context.world, source, lifecycleId)) {
					const key = statefulKey(source, undefined)
					tableStateful.set(column.id, key)
					stateful.set(key, { source, params: new Set() })
					statefulColumns.add(key)
					statefulValues.add(key)
					continue
				}
			}
			const key = `${column.kind}\u0000${column.target}${column.kind === 'lifecycle' ? `\u0000${(member ?? []).join('.')}` : ''}`
			tableVariables.set(column.id, key)
			let variable = variables.get(key)
			if (!variable) {
				const unanswered = column.kind === 'lifecycle' || column.kind === 'operation' ? undefined : await unansweredSource(context.world, { kind: column.kind, target: column.target }, context.lifecycles)
				variables.set(key, variable = { key, display: column.display, label: column.label, type: column.type, conditions: [], ...(unanswered ? { unanswered } : {}) })
			}
			for (const region of regions) for (const box of region) if (Object.hasOwn(box, column.id)) variable.conditions.push(box[column.id]!)
		}
		tables.set(entry.table.id, { table: entry.table, analysis: analyzed.analysis, columns: analyzed.columns, members, stateful: tableStateful, readsSelf: members.size > 0 || tableStateful.size > 0, variables: tableVariables })
	}
	// 推出的 guard 的變數：和決策表的 guard 讀同一個來源時是同一個變數。
	// 成本（D415 的上限照舊）：區域有不限任何欄的方塊（觸發的操作沒有 Rule，或被選中的結果不受條件限制）的事件不受限，不當 guard；只出現在區域裡的欄才是變數；
	// 事件的區域只讀它獨佔的變數（沒有別的事件、決策表 guard 讀，也不是快照的狀態）時，整個區域併成一個 boolean（「觸發它的操作的條件成立」），見 {@link collapseRegion}。
	// 只有部分變數獨佔時不逐一併：區域不是各欄條件的乘積（例如 x < 5 且 y < 5 或 x ≥ 5 且 y ≥ 5），把其中一個變數換成 boolean 會丟掉它和其他變數的關聯，結果不等價。
	const derivedOf = new Map<string, DerivedGuard>()
	// 併成 boolean 時找區域外的值也算工作量、定時讓出執行緒（D415 (3)），和下面的組合檢查共用工作量上限。
	const budget: CollapseBudget = { work: 0, limit: limits.work, yielded: performance.now() }
	if (derived?.status === 'complete') {
		const keysOf = (event: string) => derivedKeys(partsOf.get(event)!)
		const usedBy = new Map<string, Set<string>>()
		for (const event of constrained) for (const key of keysOf(event)) usedBy.set(key, (usedBy.get(key) ?? new Set<string>()).add(event))
		const tableKeys = new Set(variables.keys())
		const variableOf = (key: string): Variable | undefined => {
			const known = variables.get(key)
			if (known) return known
			const declared = derived.variables.get(key)
			return declared ? { key, display: declared.display, label: declared.label, type: declared.type, conditions: [], ...(declared.unanswered ? { unanswered: declared.unanswered } : {}) } : undefined
		}
		for (const event of constrained) {
			const parts = partsOf.get(event)!
			const region = parts.flatMap(regionOf)
			const keys = keysOf(event)
			const guardOf = (numeric: ReadonlySet<string>): DerivedGuard => ({ parts, size: region.length, selfMembers: derived.selfMembers, numeric })
			const name = lifecycleCompiledName(event)
			if (keys.every(key => !derived.selfMembers.has(key) && !derived.stateful.has(key) && !tableKeys.has(key) && usedBy.get(key)!.size === 1)) {
				const own = keys.flatMap(key => variableOf(key) ?? [])
				for (const variable of own) for (const box of region) if (Object.hasOwn(box, variable.key)) variable.conditions.push(box[variable.key]!)
				const collapsed = await collapseRegion(parts, own, limits.combinations, budget)
				if (collapsed !== undefined && 'over' in collapsed) return incomplete(`The guard check under ${guardsLabel} did not finish within its work budget of ${limits.work} (${GUARD_WORK_LIMIT_VARIABLE}; stopped while folding the values only ${model.eventKey(event) ?? event} reads into one, after checking ${collapsed.checked} of their ${collapsed.total} combinations)`)
				if (collapsed) {
					const { certain, uncertain, absent } = collapsed
					if (!uncertain && !absent) continue
					if (!uncertain && !certain) {
						derivedOf.set(name, { ...guardOf(new Set()), parts: [], size: 0 })
						continue
					}
					const key = `derived\u0000${event}`
					variables.set(key, { key, display: `the conditions of the operations that trigger ${model.eventKey(event) ?? event}`, label: value => value === true ? 'met' : 'not met', type: { type: 'boolean' }, conditions: [true], folded: [...(absent ? [false] : []), ...(certain ? [true] : []), ...(uncertain ? [UNANSWERED] as const : [])] })
					derivedOf.set(name, { ...guardOf(new Set()), collapsed: key, doubted: new Set(own.flatMap(variable => variable.unanswered ? [variable.key] : [])) })
					continue
				}
			}
			const numeric = new Set<string>()
			for (const key of keys) {
				if (derived.selfMembers.has(key)) continue
				if (isNumeric(derived.variables.get(key)!.type)) numeric.add(key)
				const follows = derived.stateful.get(key)
				if (follows) {
					stateful.set(key, follows)
					if (parts.some(part => part.tables.some(table => table.failing.has(key)))) statefulColumns.add(key)
					if (region.some(box => Object.hasOwn(box, key))) statefulValues.add(key)
					continue
				}
				const variable = variableOf(key)!
				variables.set(key, variable)
				for (const box of region) if (Object.hasOwn(box, key)) variable.conditions.push(box[key]!)
			}
			derivedOf.set(name, guardOf(numeric))
		}
		if (entries.length === 0 && derivedOf.size === 0) return unchanged(advisory)
	}
	guardsLabel = labelOf(derivedOf.size > 0)
	const guards: Guard[] = []
	for (const entry of entries) {
		const table = tables.get(entry.table.id)!
		const index = (Array.isArray(entry.table.table.guards) ? entry.table.table.guards : []).findIndex(item => isGuard(item, entry.event, entry.guard.output))
		if (index >= 0) guards.push({ event: lifecycleCompiledName(entry.event), table, index })
	}

	// 可用事件表：快照的索引、葉子狀態和邊。有跟著狀態變的值時，要先有快照才知道有哪些變數。
	const definition = defineLifecycleModel(model.compiled.config)
	if (!definition.valid) return unchanged(advisory)
	const fsm = (definition.data as Readonly<{ kind?: unknown }>).kind === 'fsm'
	const listRows = () => {
		const listed = getLifecycleEnabledEventTable(definition, { analysis: activeLifecycleLimits() })
		return listed.status === 'complete' ? listed : undefined
	}
	const leaves = (snapshot: LifecycleSnapshot) => snapshotStateKeys(snapshot, fsm).flatMap(key => model.leafOfCompiledKey(key) ?? [])
	const early = stateful.size > 0 ? listRows() : undefined
	if (stateful.size > 0 && !early) return incomplete(`The guard check under ${guardsLabel} did not run: listing the reachable snapshots went over the check budget (checked 0 combinations)`)
	const followed = early ? await followStates(lifecycleId, stateful, early.rows.map(row => leaves(row.snapshot)), context, variables, budget, statefulColumns, statefulValues) : []
	if (followed === 'over') return incomplete(`The guard check under ${guardsLabel} did not finish within its work budget of ${limits.work} (${GUARD_WORK_LIMIT_VARIABLE}; stopped while working out the values that follow the state, before checking any combination)`)
	if ('reason' in followed) return incomplete(`The guard check under ${guardsLabel} did not run: ${followed.reason}`)

	const ordered = [...variables.values()].sort((left, right) => left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
	const classes: readonly (readonly PointValue[])[] = ordered.map(variable => variable.folded ?? (variable.unanswered === 'maybe' ? [...answeredClasses(variable), UNANSWERED] : answeredClasses(variable)))
	const total = classes.reduce((product, values) => product * values.length, 1)
	if (total > limits.combinations) return incomplete(`The guard check under ${guardsLabel} did not run: the guards read ${ordered.length} value(s) with ${total} combinations, over the limit of ${limits.combinations} (${GUARD_COMBINATION_LIMIT_VARIABLE}; checked 0 of ${total})`)

	const table = early ?? listRows()
	if (!table) return incomplete(`The guard check under ${guardsLabel} did not run: listing the reachable snapshots went over the check budget (checked 0 of ${total})`)
	const index = new Map<string, number>()
	table.rows.forEach((row, at) => index.set(canonicalJsonStringify(row.snapshot), at))
	// 邊的編號：一個快照上的一個事件是一條邊。「被拿掉的邊」存成編號由小到大的陣列，一種只佔幾十個位元組（D415）。
	const edges = new Map<string, number>()
	const edgeOf = (row: number, event: string): number => {
		const key = edgeKey(row, event)
		let edge = edges.get(key)
		if (edge === undefined) edges.set(key, edge = edges.size)
		return edge
	}
	const rows: Row[] = table.rows.map((row, at) => {
		const keys = snapshotStateKeys(row.snapshot, fsm)
		return { stateful: followed[at] ?? new Map(), snapshot: row.snapshot, keys, states: keys.flatMap(key => model.leafOfCompiledKey(key) ?? []), transitions: row.transitions.map(item => ({ event: item.event, target: index.get(canonicalJsonStringify(item.target))!, edge: edgeOf(at, item.event) })) }
	})
	const guarded = new Map<string, Guard[]>()
	for (const guard of guards) guarded.set(guard.event, [...(guarded.get(guard.event) ?? []), guard])

	// 結果邊做邊合起來（見檔頭「結果」）：只留每一種「被拿掉的邊」，不留每一組和每一份 assertion 報告，記憶體才不會跟著組合數長（D415）。
	const original = check.assertions.results
	const merged: Merged[] = original.map(() => ({ passed: false }))
	const reachedRows = new Set<number>()
	const checked = new Map<string, Int32Array>()
	/** 這一次 assertion 檢查拿掉的邊（依編號）；每一種用完清掉。 */
	const removed = new Uint8Array(edges.size)
	/** 這一次檢查不確定的邊（D568）。 */
	const unsettled = new Uint8Array(edges.size)
	const flagged = (flags: Uint8Array, { snapshot, event }: Readonly<{ snapshot: LifecycleSnapshot; event: string }>) => flags[edges.get(edgeKey(index.get(canonicalJsonStringify(snapshot))!, event)) ?? -1] === 1
	const nameOfKey = (key: string) => (derived?.status === 'complete' ? derived.variables.get(key)?.display : undefined) ?? key
	/** 一個事件在一個組合和快照上為什麼不知道會不會發生：哪個操作或哪張 guard 表的哪一個條件求不出值。 */
	const doubtOf = (event: string, point: Point, row: Row): string => {
		const fromOperations = derivedOf.get(event)
		const reasons = [
			...(fromOperations && derivedStateAt(fromOperations, point, row) === 'uncertain' ? derivedDoubts(fromOperations, point, row, nameOfKey) : []),
			...(guarded.get(event) ?? []).flatMap(({ table }) => {
				const { values } = tablePoint(table, point, row)
				const missing = table.columns.filter(column => values.get(column.id) === UNANSWERED).map(column => `${column.display} may have no value`)
				return missing.length === 0 ? [] : [`the decision table ${table.table.key}: ${missing.join(', ')}`]
			}),
		]
		return `${event} (${[...new Set(reasons)].join('; ')})`
	}
	/** 沒有查完的走法靠哪些不確定的邊：走法上的，和看之後的路的 assertion（或走法上沒有時）最後那個快照的出口；都沒有時是這個組合的全部。 */
	const doubtsAlong = (kind: LifecycleAssertionResult['kind'], witness: LifecycleAssertionWitness | undefined, point: Point): string => {
		const found = new Map<string, string>()
		const add = (row: number, event: string) => {
			if (unsettled[edges.get(edgeKey(row, event)) ?? -1] === 1 && !found.has(event)) found.set(event, doubtOf(event, point, rows[row]!))
		}
		let at = 0
		for (const event of witness ? [...witness.events, ...('continuation' in witness ? witness.continuation : [])] : []) {
			add(at, event)
			at = rows[at]!.transitions.find(item => item.event === event)?.target ?? at
		}
		if (kind === 'recoverability' || kind === 'response' || found.size === 0) for (const { event } of rows[at]!.transitions) add(at, event)
		if (found.size === 0) for (const [from, row] of rows.entries()) for (const { event } of row.transitions) add(from, event)
		const listed = [...found.values()]
		return `${listed.slice(0, MAX_DOUBTS).join('; ')}${listed.length > MAX_DOUBTS ? `; and ${listed.length - MAX_DOUBTS} more` : ''}`
	}
	let work = budget.work
	let feasibleCount = 0
	const counts = classes.map(of => of.length)
	const position = counts.map(() => 0)
	let done = 0
	let yielded = performance.now()
	for (let n = 0; n < total; n++) {
		// 每一組都先看工作量：掃過每個快照的邊也算工作量，只在遇到新的「被拿掉的邊」時才看會讓大模型跑過頭（D414）。
		if (work >= limits.work) break
		// 上限調高之後一次檢查可能要跑很久：定時讓出執行緒，伺服器在這段時間照常回應其他請求（D415）。
		if (performance.now() - yielded >= GUARD_YIELD_INTERVAL_MS) {
			await new Promise<void>(resolve => setImmediate(resolve))
			yielded = performance.now()
		}
		if (n > 0) {
			for (let at = position.length - 1; at >= 0; at--) {
				if (++position[at]! < counts[at]!) break
				position[at] = 0
			}
		}
		const values = classes.map((of, at) => of[position[at]!]!)
		const point: Point = new Map(ordered.map((variable, at) => [variable.key, values[at]!] as const))
		// 每一組至少算一個工作量：組合數本身也受工作量上限管。
		work++
		let feasible = true
		for (const guardTable of tables.values()) {
			if (guardTable.readsSelf) continue
			work += guardTable.analysis.possible?.length ?? 0
			const at = tablePoint(guardTable, point)
			if (!at.unanswered && !inRegion(guardTable.analysis.possible ?? [], at)) feasible = false
		}
		if (!feasible) {
			done++
			continue
		}
		const disallowed: number[] = []
		const uncertain: number[] = []
		rows.forEach((row) => {
			for (const transition of row.transitions) {
				let state: EdgeState = 'certain'
				const fromOperations = derivedOf.get(transition.event)
				if (fromOperations) {
					work += Math.max(1, fromOperations.size)
					state = derivedStateAt(fromOperations, point, row)
					if (state === 'absent') {
						disallowed.push(transition.edge)
						continue
					}
				}
				for (const guard of guarded.get(transition.event) ?? []) {
					const result = guard.table.analysis.guards![guard.index]!
					work += Math.max(1, result.absent.length)
					const at = tablePoint(guard.table, point, row)
					if (at.unanswered) state = 'uncertain'
					else if (inRegion(result.absent, at)) {
						state = 'absent'
						disallowed.push(transition.edge)
						break
					}
				}
				if (state === 'uncertain') uncertain.push(transition.edge)
			}
		})
		// 同一個快照上同一個事件有兩條轉移時編號會重複：排序後相鄰的重複不影響下面的用法。
		disallowed.sort((left, right) => left - right)
		uncertain.sort((left, right) => left - right)
		const signature = uncertain.length === 0 ? disallowed.join(',') : `${disallowed.join(',')}|${uncertain.join(',')}`
		if (!checked.has(signature)) {
			if (work >= limits.work) break
			for (const edge of disallowed) removed[edge] = 1
			for (const edge of uncertain) unsettled[edge] = 1
			const verify = (view?: 'pessimistic' | 'optimistic') => {
				const report = verifyLifecycleAssertions(definition, {
					analysis: { ...activeLifecycleLimits(), maxWork: Math.max(0, limits.work - work) },
					allowTransition: query => query.declaration.length > 0 || !flagged(removed, query),
					...(view ? { uncertain: { view, transition: (query: LifecycleTransitionQuery) => query.declaration.length === 0 && flagged(unsettled, query) } } : {}),
				})
				work += report.statistics.work
				return report.results.some(result => result.status === 'incomplete') ? undefined : report.results
			}
			// 有不確定的邊時（D568）：悲觀的成立和樂觀的不成立才是確定的。
			const settled = verify(uncertain.length > 0 ? 'pessimistic' : undefined)
			const refuted = settled && uncertain.length > 0 ? verify('optimistic') : settled
			if (refuted) for (const at of reachableRows(rows, removed)) reachedRows.add(at)
			// 同一種「被拿掉的邊」的結果都一樣，第一次遇到的那一組就是組合順序裡最前面的一組：反例的值取它。
			if (settled && refuted) {
				const atValues = (witness: LifecycleAssertionWitness | undefined): AtValues => ({ values, ...(witness ? { witness: `witness events [${witness.events.join(', ')}]` } : {}) })
				for (const [at, into] of merged.entries()) {
					const [holds, fails] = [settled[at]!, refuted[at]!]
					if (holds.status === 'pass') into.passed = true
					else if (fails.status === 'fail') into.failed ??= atValues(fails.witness)
					else if (!into.undecided) {
						const found = holds.kind === 'reachability' ? fails : holds
						const witness = 'witness' in found ? found.witness : undefined
						into.undecided = { ...atValues(witness), doubts: doubtsAlong(holds.kind, witness, point) }
					}
				}
			}
			for (const edge of disallowed) removed[edge] = 0
			for (const edge of uncertain) unsettled[edge] = 0
			if (!settled || !refuted) break
			checked.set(signature, Int32Array.from(disallowed))
		}
		feasibleCount++
		done++
	}
	if (done < total) return incomplete(`The guard check under ${guardsLabel} did not finish within its work budget of ${limits.work} (${GUARD_WORK_LIMIT_VARIABLE}; checked ${done} of ${total} combinations)`)
	if (feasibleCount === 0) return incomplete(`The guard check under ${guardsLabel} did not run: no combination of values is possible in the decision tables that guard condition events (checked ${done} of ${total} combinations)`)

	/** 反例的值，接在句子後面；說「求得出」的值不寫。 */
	const describeValues = (values: readonly PointValue[] | undefined) => {
		const described = (values ?? []).flatMap((value, at) => ordered[at]!.key.startsWith(ANSWERED_PREFIX) && value === true ? [] : [`${ordered[at]!.display} = ${labelOfValue(ordered[at]!, value)}`])
		return described.length === 0 ? '' : ` with ${described.join(', ')}`
	}
	const assumptions = derivedOf.size > 0 ? [GUARD_ABSTRACTION_ASSUMPTION, DERIVED_GUARD_ASSUMPTION] : [GUARD_ABSTRACTION_ASSUMPTION]
	const assumption = `Assumption: ${assumptions.join(' ')}`
	const findings = advisory.filter(finding => finding.code !== 'lifecycle.assertion_failed')
	const statuses = new Map<string, GuardedStatus>()
	for (const [at, result] of original.entries()) {
		if (result.status === 'incomplete') continue
		const nested = result.path[0] === 'defs'
		const under = nested ? undefined : underGuards(result, merged[at]!)
		if (under) statuses.set(result.path.join('/'), under.status)
		const location = model.compiled.locateConfigPath(result.path)
		const element = location.element === undefined ? undefined : assertionElement(model, location.element)
		const necessary = element?.necessary === true
		const base = { path: location.pointer, level: 'advisory' as const, ...(location.element === undefined ? {} : { assertion: location.element }) }
		if (under?.status === 'incomplete') {
			const { values, witness, doubts } = under
			const start = result.status === 'fail' ? assertionFailure(result) : `The ${result.kind} assertion ${result.path.at(-1)} holds in the model.`
			findings.push({ ...base, code: 'lifecycle.guard_check_incomplete', message: model.compiled.message(`${start} Under ${guardsLabel} it is not settled${describeValues(values)}${witness ? `: ${witness}` : ''}. It depends on whether these events happen, which cannot be worked out: ${doubts}. ${assumption} (11 §7.4, D405, D568)`), kind: 'checkIncomplete' })
		}
		else if (result.status === 'fail') {
			const message = assertionFailure(result)
			if (!under) findings.push({ ...base, code: 'lifecycle.assertion_failed', message: model.compiled.message(message), kind: necessary ? 'knownContradiction' : 'information' })
			else if (under.status === 'pass') findings.push({ ...base, code: 'lifecycle.assertion_failed', message: model.compiled.message(`${message} Under ${guardsLabel} it holds for every combination of values, so this counterexample is information. ${assumption} (11 §7.4, D405)`), kind: 'information' })
			else findings.push({ ...base, code: 'lifecycle.assertion_failed', message: model.compiled.message(`${message} Under ${guardsLabel} it still fails${describeValues(under.values)}${under.witness ? `: ${under.witness}` : ''}. ${assumption} (11 §7.4, D405)`), kind: necessary ? 'knownContradiction' : 'information' })
		}
		else if (under?.status === 'fail') {
			findings.push({ ...base, code: 'lifecycle.assertion_failed', message: model.compiled.message(`The ${result.kind} assertion ${result.path.at(-1)} holds in the model but fails under ${guardsLabel}${describeValues(under.values)}${under.witness ? `: ${under.witness}` : ''}. ${assumption} (11 §7.4, D405)`), kind: necessary ? 'knownContradiction' : 'information' })
		}
	}
	// 原本走得到、每個組合都走不到的狀態（D405：未完成）。
	const reached = new Set<string>()
	for (const at of reachedRows) for (const key of rows[at]!.keys) reached.add(key)
	const states = new Set(rows.flatMap(row => row.keys))
	for (const key of [...states].sort()) {
		if (reached.has(key)) continue
		const ref = model.leafOfCompiledKey(key)
		findings.push({ code: 'lifecycle.state_unreachable_under_guards', path: (ref ? model.pointerOf(ref.state) : undefined) ?? root, message: model.compiled.message(`The state ${model.displayCompiledState(key)} is reachable in the model, but under ${guardsLabel} no combination of values reaches it. ${assumption} (11 §7.4, D405)`), level: 'advisory', kind: 'unfinished' })
	}
	const signatures = [...checked.values()]
	return {
		applied: true,
		findings,
		assumptions,
		assertions: statuses,
		statistics: { combinations: total, removedEdgeSets: checked.size, work },
		pathUnreachable: (events) => {
			const walk = (disallowed: Int32Array) => {
				let at = 0
				for (const event of events) {
					const next = rows[at]!.transitions.find(item => item.event === event)
					if (!next || includesSorted(disallowed, next.edge)) return false
					at = next.target
				}
				return true
			}
			return !signatures.some(walk)
		},
	}
}

/** 沒有查完的訊息最多列出幾個事件（其餘只寫數量）。 */
const MAX_DOUBTS = 5

/** 推出的 guard 的一欄在一個組合和快照上的值。 */
const regionValueOf = (guard: DerivedGuard, point: Point, row: Row) => (key: string): RegionValue | undefined => {
	const member = guard.selfMembers.get(key)
	return guard.selfMembers.has(key) ? row.states.find(state => sameMember(state.member, member))?.state : row.stateful.get(key)?.(point) ?? point.get(key)
}

/** 由操作觸發的事件在一個組合和快照上會不會發生（見 {@link DerivedGuard}）。 */
function derivedStateAt(guard: DerivedGuard, point: Point, row: Row): EdgeState {
	if (guard.collapsed === undefined) return derivedState(guard.parts, guard.numeric, regionValueOf(guard, point, row))
	const value = point.get(guard.collapsed)
	return value === UNANSWERED ? 'uncertain' : value === true ? 'certain' : 'absent'
}

/** 有欄求不出值、所以沒有答案的決定結果的表。 */
const silentTables = ({ tables }: DerivedPart, valueOf: (key: string) => RegionValue | undefined): readonly DerivedTable[] => tables.filter(table => table.never || [...table.failing].some(key => valueOf(key) === UNANSWERED))

/** 值在不在方塊裡：求不出值的欄不限，靠它們才在裡面的是 `maybe`；沒有值的欄不算在裡面。要哪張表有沒有答案由 {@link answersAllow} 看。 */
function boxHolds(box: StoredBox, tables: readonly DerivedTable[], numeric: ReadonlySet<string>, valueOf: (key: string) => RegionValue | undefined): 'yes' | 'maybe' | 'no' {
	let holds: 'yes' | 'maybe' = 'yes'
	for (const [key, cell] of Object.entries(box)) {
		if (tables.some(table => table.answer === key)) continue
		const value = valueOf(key)
		if (value === 'free' || (value !== undefined && value !== UNANSWERED && value !== UNSURE && cellHas(cell, value, numeric.has(key)))) continue
		if (value !== UNANSWERED && value !== UNSURE) return 'no'
		holds = 'maybe'
	}
	return holds
}

/** 可能選得到這個結果的方塊：`silent` 的表沒有答案，看參數的（`open`）都可能，其他的有答案。 */
const possibleBoxes = (part: DerivedPart, boxes: StoredRegion, silent: readonly DerivedTable[], numeric: ReadonlySet<string>, valueOf: (key: string) => RegionValue | undefined): StoredRegion =>
	boxes.filter(box => answersAllow(box, part.tables, table => silent.includes(table) ? 'silent' : table.open ? 'either' : 'answered') && boxHolds(box, part.tables, numeric, valueOf) !== 'no')

/** 沒有答案的表一起有幾種可能時不逐一試，當成不確定。 */
const SILENT_ANSWERS_LIMIT = 1024

/** 不管 `silent` 的表沒有答案時結果是哪一個，都選得到這個結果；其他的表當成有答案（看參數的表有的呼叫有）。 */
function selectedAnyway(part: DerivedPart, silent: readonly DerivedTable[], numeric: ReadonlySet<string>, valueOf: (key: string) => RegionValue | undefined): boolean {
	const boxes = part.boxes.filter(box => boxHolds(box, part.tables, numeric, valueOf) === 'yes')
	if (boxes.length === 0 || silent.some(table => table.others.length === 0) || silent.reduce((product, table) => product * table.others.length, 1) > SILENT_ANSWERS_LIMIT) return false
	const every = (at: number, chosen: ReadonlyMap<DerivedTable, string>): boolean => at < silent.length
		? silent[at]!.others.every(value => every(at + 1, new Map([...chosen, [silent[at]!, value]])))
		: boxes.some(box => answersAllow(box, part.tables, table => chosen.has(table) ? { value: chosen.get(table)! } : 'answered'))
	return every(0, new Map())
}

/** 不看任何值就選得到這個結果：事件不受限。 */
const alwaysSelected = (part: DerivedPart): boolean => derivedKeys([{ ...part, tables: part.tables.map(table => ({ ...table, failing: new Set() })) }]).length === 0
	&& part.tables.every(table => table.failing.size === 0) && selectedAnyway(part, part.tables.filter(table => table.never), new Set(), () => undefined)

/** 操作選不選得到觸發事件的結果：證得出選不到才是 `absent`（D565），不靠求不出來的值就選得到才是 `certain`（D568）。 */
function derivedState(parts: readonly DerivedPart[], numeric: ReadonlySet<string>, valueOf: (key: string) => RegionValue | undefined): EdgeState {
	let found: EdgeState = 'absent'
	for (const part of parts) {
		const silent = silentTables(part, valueOf)
		if (selectedAnyway(part, silent, numeric, valueOf)) return 'certain'
		if (possibleBoxes(part, regionOf(part), silent, numeric, valueOf).length > 0) found = 'uncertain'
	}
	return found
}

/** 不知道會不會發生的原因，每個操作一筆。併成 boolean 的（{@link collapseRegion}）不知道是哪一個，全部可能的都列。 */
function derivedDoubts(guard: DerivedGuard, point: Point, row: Row, nameOf: (key: string) => string): readonly string[] {
	const known = guard.collapsed === undefined ? regionValueOf(guard, point, row) : undefined
	const valueOf = known ?? (key => guard.doubted?.has(key) ? UNANSWERED : 'free')
	const byOperation = new Map<string, Set<string>>()
	for (const part of guard.parts) {
		if (known && derivedState([part], guard.numeric, known) !== 'uncertain') continue
		const silent = silentTables(part, valueOf)
		const missing = new Set(derivedKeys([{ ...part, tables: silent }]).filter(key => valueOf(key) === UNANSWERED || valueOf(key) === UNSURE))
		const possible = (boxes: StoredRegion) => possibleBoxes(part, boxes, silent, guard.numeric, valueOf)
		const reasons = [
			...part.tables.filter(table => table.never).map(({ table }) => `the decision table ${table} never has an answer`),
			...part.doubtful.filter(({ boxes }) => possible(boxes).length > 0).map(item => item.why),
			...part.tables.filter(table => table.open && !table.never && possible(regionOf(part)).some(box => !answersAllow(box, [table], () => 'answered'))).map(({ table }) => `the decision table ${table} may have no answer for some values of the params`),
		]
		const whys = [...[...missing].map(key => `${nameOf(key)} may have no value`), ...reasons]
		if (whys.length > 0) byOperation.set(part.operation, new Set([...byOperation.get(part.operation) ?? [], ...whys]))
	}
	return [...byOperation].map(([operation, whys]) => `the operation ${operation}: ${[...whys].join(', ')}`)
}

/**
 * 跟著這份 Lifecycle 狀態變的值（見檔頭）在每個快照上怎麼算。同一個來源只看它讀到的 member，狀態相同的快照共用一份。剩下的條件加進 `variables`：一個來源在每個狀態剩下的都是同一個條件時，
 * 整個條件是一個 boolean；剩下的不只一種時拆到 `all`、`any`、`not` 底下的每一個條件，它們之間的關聯才不會丟掉。寫不出來時回原因；用完工作量上限時是 `over`。
 */
async function followStates(lifecycleId: string, stateful: ReadonlyMap<string, DerivedStateful>, rows: readonly (readonly LifecycleStateRef[])[], context: GuardAbstractionContext, variables: Map<string, Variable>, budget: CollapseBudget, columns: ReadonlySet<string>, values: ReadonlySet<string>): Promise<readonly ReadonlyMap<string, ValueAtRow>[] | 'over' | Readonly<{ reason: string }>> {
	const { world, lifecycles } = context
	const result = rows.map(() => new Map<string, ValueAtRow>())
	const nameOf = ({ kind, target }: StatefulSource) => kind === 'output' ? outputName(world, target) : world.keyOf(target) ?? target
	/**
	 * 一個條件是哪個變數；沒有的加進去。只是一個 Predicate 時和直接讀它的欄是同一個變數。這裡看的是「它是不是 true」，所以變數早就有時也要加上這個條件：
	 * 別的讀者可能一個條件都沒有（guard 表有這一欄，但不影響事件會不會發生），少了它 {@link classesOf} 只留一個值，另一個值永遠試不到，走得到的狀態會說成走不到。
	 */
	const variableOf = (condition: unknown, source: StatefulSource): string => {
		const predicate = isRecord(condition) && Object.keys(condition).length === 1 && typeof condition.predicate === 'string' ? condition.predicate : undefined
		const key = predicate === undefined ? `condition\u0000${canonicalJsonStringify(condition)}` : guardVariableKey('predicate', predicate)
		const known = variables.get(key)
		if (known) known.conditions.push(true)
		else {
			const parts = [...variables.values()].filter(item => item.key.startsWith('condition\u0000')).length
			variables.set(key, { key, display: predicate === undefined ? `condition ${parts + 1} left of ${nameOf(source)} once the state is known` : world.keyOf(predicate) ?? predicate, label: value => value === true ? 'true' : 'false', type: { type: 'boolean' }, conditions: [true] })
		}
		return key
	}
	const compile = (condition: unknown, source: StatefulSource, whole: boolean): (point: Point) => boolean | typeof UNANSWERED => {
		if (condition === TRUE) return () => true
		if (condition === FALSE) return () => false
		if (isRecord(condition) && Array.isArray(condition.args)) {
			if (!whole && (condition.op === 'all' || condition.op === 'any')) {
				const parts = condition.args.map(item => compile(item, source, false))
				const decides = condition.op === 'any'
				return (point) => {
					for (const part of parts) {
						const value = part(point)
						if (value === UNANSWERED || value === decides) return value
					}
					return !decides
				}
			}
			if (condition.op === 'not') {
				const part = compile(condition.args[0], source, whole)
				return (point) => {
					const value = part(point)
					return value === UNANSWERED ? value : !value
				}
			}
		}
		const key = variableOf(condition, source)
		return (point) => {
			const value = point.get(key)
			return value === UNANSWERED ? value : value === true
		}
	}
	for (const [key, { source, params }] of stateful) {
		const start = { kind: source.kind === 'noun' || source.kind === 'output' ? source.kind : 'definition' as const, id: source.target }
		const members = statesReadBy(world, start).filter(state => state.lifecycleId === lifecycleId).map(state => state.member)
		const groups = new Map<string, number[]>()
		for (const [at, states] of rows.entries()) {
			const id = JSON.stringify(members.map(member => states.find(state => sameMember(state.member, member))?.state ?? null))
			groups.set(id, [...groups.get(id) ?? [], at])
		}
		const resolved: Readonly<{ rows: readonly number[]; at: SourceAtState }>[] = []
		for (const group of groups.values()) {
			if (budget.work >= budget.limit) return 'over'
			budget.work++
			if (performance.now() - budget.yielded >= GUARD_YIELD_INTERVAL_MS) {
				await new Promise<void>(resolve => setImmediate(resolve))
				budget.yielded = performance.now()
			}
			const at = await sourceAtState(world, source, lifecycleId, rows[group[0]!]!, lifecycles)
			// 還讀操作的參數時代不出來就投影掉（11 §7.4：讀到參數的欄投影掉），只會放寬。
			// 只看求不求得出的（`values` 沒有它）代不出來時當成求不出：那條邊不確定，別的邊照樣查（D568）。
			if (at.status === 'unknown' && params.size === 0 && values.has(key)) return { reason: `the guards read ${nameOf(source)}, which changes with the state of this Lifecycle, and ${at.reason}` }
			resolved.push({ rows: group, at })
		}
		/** 剩下的條件還要看操作的參數：每次呼叫各自取值，投影掉。讀到什麼不知道時也是。 */
		const open = (condition: unknown) => params.size > 0 && [...nounsInCondition(world, condition) ?? params].some(noun => params.has(noun))
		const left = new Set(resolved.flatMap(({ at }) => at.status === 'condition' && !open(at.condition) ? [canonicalJsonStringify(at.condition)] : []))
		// 可能求不出值時，另一個變數說求不求得出：剩下的條件自己可能求不出，或狀態決定了、但正式求值不一定走得到那裡。
		// 不限的值（看參數的）只有在決策表裡才要分：求不出時整張表沒有答案；代不出來的不知道求不求得出，也算可能求不出。
		const failing = (at: SourceAtState) => (columns.has(key) || at.status === 'value' || (at.status === 'condition' && !open(at.condition)))
			&& (at.status === 'unknown' || at.doubt !== undefined || (at.status === 'condition' && conditionDefined(world, at.condition) !== TRUE))
		const answered = `${ANSWERED_PREFIX}${key}`
		if (resolved.some(({ at }) => failing(at) && (at.status !== 'unknown' || values.has(key)))) variables.set(answered, { key: answered, display: nameOf(source), label: value => value === true ? 'worked out' : MAY_LACK_VALUE, type: { type: 'boolean' }, conditions: [true] })
		for (const { rows: group, at } of resolved) {
			if (at.status === 'unknown' && !values.has(key)) {
				for (const row of group) result[row]!.set(key, () => UNANSWERED)
				continue
			}
			const known: ValueAtRow = at.status === 'value' ? () => at.value : at.status === 'condition' && !open(at.condition) ? compile(at.condition, source, left.size === 1) : at.status === 'unknown' ? () => UNSURE : () => 'free'
			const value: ValueAtRow = failing(at) ? point => point.get(answered) === false ? UNANSWERED : known(point) : known
			for (const row of group) result[row]!.set(key, value)
		}
	}
	return result
}

/** 併成 boolean 時找區域外的值的工作量：每試一組值算區域的方塊數；和組合檢查共用 `limits.work`（D415 (3)）。 */
type CollapseBudget = { work: number; readonly limit: number; yielded: number }

/**
 * 一個事件的推出的區域只讀它獨佔的變數時（沒有別的事件、決策表 guard 讀，也不是快照的狀態），它在整條路徑上只有「成立」「不成立」兩種情況，和那些變數各自的值無關：
 * 區域裡（`certain`）和區域外（`absent`）的值都有時併成一個 boolean 變數，組合數從那些變數的組合數降到 2，分析結果相同；每組值都在區域裡時事件不受限；
 * 沒有一組值在區域裡時事件不會發生。有值可能求不出來、會不會發生因此不知道時（`uncertain`，D568）多一類「求不出」；不另外證明真的有這種值，只會多說不確定。
 * 區域外的值先試幾組便宜的候選（每個變數都取第一個或最後一個等價類、從全取第一個只換一個變數的等價類），找不到再照變數的等價類依序列舉；
 * 組合超過上限時不列舉、不併（undefined，照原本的方式算）。每試一組都算工作量、定時讓出執行緒，超過工作量上限時回 `over`（檢查沒有完成），
 * 帶著試過幾組（`checked`，便宜的候選也算）和那些變數共幾組（`total`），訊息照 D415 寫出。
 */
async function collapseRegion(parts: readonly DerivedPart[], own: Variable[], limit: number, budget: CollapseBudget): Promise<Readonly<{ certain: boolean; uncertain: boolean; absent: boolean }> | Readonly<{ over: true; checked: number; total: number }> | undefined> {
	const region = parts.flatMap(regionOf)
	// 「可能求不出」只會讓區域變大（D565）：找得到區域外的值和找不找得到區域裡的值，不看它也一樣。
	for (const variable of own) variable.classes = answeredClasses(variable)
	const numeric = new Set(own.filter(variable => isNumeric(variable.type)).map(variable => variable.key))
	const counts = own.map(variable => variable.classes!.length)
	const total = counts.reduce((product, count) => product * count, 1)
	let checked = 0
	/** 試一組值：先算工作量，超過上限回 `over`。 */
	const stateOf = (point: Point): EdgeState | 'over' => {
		if (budget.work >= budget.limit) return 'over'
		budget.work += Math.max(1, region.length)
		checked++
		return derivedState(parts, numeric, key => point.get(key))
	}
	/** 到時間就讓出執行緒（D415 (3)）；沒到時間不 await，每組值不多一個 microtask。 */
	const due = () => performance.now() - budget.yielded >= GUARD_YIELD_INTERVAL_MS
	const pause = async () => {
		await new Promise<void>(resolve => setImmediate(resolve))
		budget.yielded = performance.now()
	}
	const pointOf = (choose: (variable: Variable) => PointValue | undefined) => new Map(own.map(variable => [variable.key, choose(variable) ?? variable.classes![0]!] as const))
	// 區域裡的值：每個方塊挑一組（每欄挑第一個在格子裡的等價類；方塊要一張表沒有答案時，那張表可能求不出值的欄都挑求不出）。
	let certain = false
	let uncertain = false
	const tables = parts.flatMap(part => part.tables)
	for (const box of region) {
		if (due()) await pause()
		const silent = new Set(tables.filter(table => !answersAllow(box, [table], () => 'answered')).flatMap(table => [...table.failing]))
		const found = stateOf(pointOf(variable => silent.has(variable.key) ? UNANSWERED : Object.hasOwn(box, variable.key) ? variable.classes!.find(value => value === UNANSWERED || cellHas(box[variable.key]!, value, numeric.has(variable.key))) : undefined))
		if (found === 'over') return { over: true, checked, total }
		uncertain ||= found === 'uncertain'
		if (found === 'certain') {
			certain = true
			break
		}
	}
	if (!certain && !uncertain) return { certain, uncertain, absent: true }
	uncertain ||= own.some(variable => variable.unanswered) || parts.some(part => part.doubtful.length > 0 || part.tables.some(table => table.open))
	// 便宜的候選：區域常是「某幾欄成立」的聯集，區域外的值常在兩端或只差一個變數。
	const candidates: (() => Point)[] = [
		() => pointOf(() => undefined),
		() => pointOf(variable => variable.classes!.at(-1)),
		...own.flatMap(changed => changed.classes!.slice(1).map(value => () => pointOf(variable => variable === changed ? value : undefined))),
	]
	for (const candidate of candidates) {
		if (due()) await pause()
		const found = stateOf(candidate())
		if (found === 'over') return { over: true, checked, total }
		if (found === 'absent') return { certain, uncertain, absent: true }
	}
	if (total > limit) return undefined
	const position = counts.map(() => 0)
	for (let n = 0; n < total; n++) {
		if (n > 0) {
			for (let at = position.length - 1; at >= 0; at--) {
				if (++position[at]! < counts[at]!) break
				position[at] = 0
			}
		}
		if (due()) await pause()
		const found = stateOf(new Map(own.map((variable, at) => [variable.key, variable.classes![position[at]!]!] as const)))
		if (found === 'over') return { over: true, checked, total }
		if (found === 'absent') return { certain, uncertain, absent: true }
	}
	return { certain, uncertain, absent: false }
}

/**
 * 建立主體的結果改的名詞（`changed`）裡，操作前就有值、不是新主體初值的（D533）：condition、permission（連到的 Predicate 或決定結果的決策表）、這個結果的 `effect` 或 `choice` 讀到它操作前的值，沿定義讀到也算。
 * 直接設定、沒有讀舊值的共用值看不出來，會漏報（docs/plan/strictness.md）。
 */
function readBefore(world: ExpressionWorld, operationId: string, outcome: StoredOutcome, changed: ReadonlySet<string>): ReadonlySet<string> {
	if (changed.size === 0) return changed
	return new Set([
		...returnedReadByConditions(world, operationId, changed),
		...operationTestDependencies(world, operationId).effects.filter(effect => effect.outcome === outcome.id).flatMap(effect => [...returnedReadByEffect(world, effect, changed).keys()]),
		...choiceRules(world, operationId, outcome.id).flatMap(rule => predicateReads(world, rule.predicate, changed)),
	])
}

/** guard 讀的名詞出現在操作的結果的 `changes` 裡（見檔頭）。只看 `changes`：`returns` 的值只屬於那一次呼叫，不是存下來的資料，操作沒有改掉 guard 讀的值。 */
function changedByOperations(world: ExpressionWorld, lifecycleId: string, read: ReadonlySet<string>, root: string, message: (text: string) => string): readonly LifecycleFinding[] {
	if (read.size === 0) return []
	const changedBy = new Map<string, string[]>()
	for (const operation of world.operations()) {
		if (operation.deleted) continue
		const key = typeof operation.data.key === 'string' ? operation.data.key : operation.id
		for (const outcome of operation.outcomes) {
			const changed = new Set(outcome.changes.filter(noun => read.has(noun)))
			for (const noun of outcome.creates === lifecycleId ? readBefore(world, operation.id, outcome, changed) : changed) changedBy.set(noun, [...changedBy.get(noun) ?? [], `${key}.${outcome.key}`])
		}
	}
	return [...changedBy].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([noun, outcomes]) => ({
		code: 'lifecycle.guard_value_changed_by_operation',
		path: root,
		message: message(`The guards of this Lifecycle read the noun ${world.keyOf(noun) ?? noun}, which the outcome${outcomes.length === 1 ? '' : 's'} ${[...new Set(outcomes)].join(', ')} change${outcomes.length === 1 ? 's' : ''}; the guard check assumes the values the guards read stay the same along the whole path, which may not hold (11 §7.4, D405, D463).`),
		level: 'advisory' as const,
		kind: 'information' as const,
	}))
}

function isGuard(item: unknown, event: string, output: string): boolean {
	return typeof item === 'object' && item !== null && (item as { event?: unknown }).event === event && (item as { output?: unknown }).output === output
}

async function analyzeTable(table: WorldDecisionTable, context: GuardAbstractionContext): Promise<Readonly<{ analysis: DecisionTableAnalysisView; columns: readonly ResolvedColumn[] }> | undefined> {
	const rule = context.world.rule(table.rule)
	if (!rule || validateDecisionTable(table.table, '', localDefinitionTypes(rule.data.expression)).length > 0) return undefined
	const checked = await checkDecisionTable(table.table as unknown as StoredDecisionTable, { world: context.world, lifecycles: context.lifecycles, rule: table.rule }, '/decisionTable')
	if (!checked.compiled || checked.analysis?.status !== 'complete' || !checked.analysis.guards) return undefined
	return { analysis: checked.analysis, columns: checked.compiled.columns }
}

/** 一個變數除了「可能求不出」以外的值；一定求不出的只有 {@link UNANSWERED}。 */
const answeredClasses = (variable: Variable): readonly PointValue[] => variable.unanswered === 'always' ? [UNANSWERED] : classesOf(variable)

/** 證不出一定求得出值的來源沒有值的那一類：不是證得出求不出，訊息要分開寫。 */
const MAY_LACK_VALUE = 'no value (not proved to always have one)'
const labelOfValue = (variable: Variable, value: PointValue) => value !== UNANSWERED ? variable.label(value) : variable.folded ? 'not settled' : variable.unanswered === 'always' ? 'cannot be worked out' : MAY_LACK_VALUE

const edgeKey = (row: number, event: string) => `${row}\u0000${event}`

/** 一張表的欄在一個組合（和快照）上的值；`unanswered` 是有一欄求不出值，表沒有決定。 */
function tablePoint(table: GuardTable, point: Point, row?: Row): Readonly<{ values: ReadonlyMap<string, RegionValue | undefined>; numeric: ReadonlySet<string>; unanswered: boolean }> {
	const values = new Map<string, RegionValue | undefined>()
	const numeric = new Set<string>()
	for (const column of table.columns) {
		if (isNumeric(column.type)) numeric.add(column.id)
		const variable = table.variables.get(column.id)
		const follows = table.stateful.get(column.id)
		if (variable !== undefined) values.set(column.id, point.get(variable))
		else if (follows !== undefined) values.set(column.id, row?.stateful.get(follows)?.(point))
		else if (row) values.set(column.id, row.states.find(state => sameMember(state.member, table.members.get(column.id)))?.state)
	}
	return { values, numeric, unanswered: [...values.values()].includes(UNANSWERED) }
}

/** 點在不在區域裡；沒有值的欄（快照上找不到那個 member）不算在裡面。 */
function inRegion(region: StoredRegion, point: ReturnType<typeof tablePoint>): boolean {
	return region.some(box => Object.entries(box).every(([column, cell]) => {
		const value = point.values.get(column)
		return value !== undefined && value !== UNANSWERED && value !== UNSURE && cellHas(cell, value, point.numeric.has(column))
	}))
}

/** 值在不在格子的條件裡（數值依數學上的值；例子表檢查路徑上由操作觸發的事件也用，`examples-check.ts`）。 */
export function cellHas(cell: StoredCell, value: StoredInput, numeric: boolean): boolean {
	return Array.isArray(cell) ? cell.some(item => conditionHas(item as StoredCondition, value, numeric)) : conditionHas(cell as StoredCondition, value, numeric)
}

function conditionHas(condition: StoredCondition, value: StoredInput, numeric: boolean): boolean {
	// 沒有值（D498 (1)）：只有 `{ absent: true }` 成立；單一的值和區間只在有值時成立。
	if (isAbsence(condition)) return condition.absent === (typeof value === 'object')
	if (typeof condition === 'boolean') return condition === value
	if (typeof condition === 'string') return numeric && typeof value === 'string' && isDecimalString(condition) && isDecimalString(value) ? compareDecimals(value, condition) === 0 : condition === value
	if (typeof value !== 'string' || !isDecimalString(value)) return false
	return (condition.gt === undefined || compareDecimals(value, condition.gt) > 0)
		&& (condition.gte === undefined || compareDecimals(value, condition.gte) >= 0)
		&& (condition.lt === undefined || compareDecimals(value, condition.lt) < 0)
		&& (condition.lte === undefined || compareDecimals(value, condition.lte) <= 0)
}

function isNumeric(type: ResolvedColumn['type']): type is Extract<ResolvedColumn['type'], { type: 'integer' | 'decimal' | 'money' }> {
	return type.type === 'integer' || type.type === 'decimal' || type.type === 'money'
}

/** 一個變數能分出差別的值：候選值依它在每個條件裡的成立與否分類，每一類取最小的代表值。 */
function classesOf(variable: Variable): readonly StoredInput[] {
	const { type } = variable
	let candidates: StoredInput[]
	if (type.type === 'boolean') candidates = [false, true]
	else if (type.type === 'enum') candidates = type.values.map(item => item.id)
	else if (type.type === 'states') candidates = [...type.states]
	else {
		const scale = latticeScale(type)
		const points = new Set<string>()
		for (const cell of variable.conditions) {
			for (const condition of (Array.isArray(cell) ? cell : [cell]) as StoredCondition[]) {
				const ends = typeof condition === 'string' ? [condition] : typeof condition === 'object' && !isAbsence(condition) ? [condition.gt, condition.gte, condition.lt, condition.lte].filter((end): end is string => end !== undefined) : []
				for (const end of ends) for (const step of [-1, 0, 1] as const) points.add(canonical(shift(end, step, scale)))
			}
		}
		if (type.min !== undefined) points.add(canonical(type.min))
		if (type.max !== undefined) points.add(canonical(type.max))
		if (points.size === 0) points.add(canonical(type.min ?? '0'))
		candidates = [...points]
			.filter(value => (type.min === undefined || compareDecimals(value, type.min) >= 0) && (type.max === undefined || compareDecimals(value, type.max) <= 0))
			.sort(compareDecimals)
	}
	if ('optional' in type && type.optional) candidates.push(NO_VALUE)
	const numeric = isNumeric(type)
	const seen = new Set<string>()
	const classes: StoredInput[] = []
	for (const value of candidates) {
		const signature = variable.conditions.map(cell => cellHas(cell, value, numeric) ? '1' : '0').join('')
		if (seen.has(signature)) continue
		seen.add(signature)
		classes.push(value)
	}
	return classes
}

function reachableRows(rows: readonly Row[], removed: Uint8Array): ReadonlySet<number> {
	const seen = new Set<number>([0])
	const queue = [0]
	for (const at of queue) {
		for (const transition of rows[at]!.transitions) {
			if (removed[transition.edge] === 1 || seen.has(transition.target)) continue
			seen.add(transition.target)
			queue.push(transition.target)
		}
	}
	return seen
}

/** 一個 assertion 在每個組合上的結果合起來（見檔頭）。 */
function underGuards(result: LifecycleAssertionResult, merged: Merged): Readonly<{ status: 'pass' } | ({ status: 'fail' } & Partial<AtValues>) | ({ status: 'incomplete' } & NonNullable<Merged['undecided']>)> {
	const { passed, failed, undecided } = merged
	if (result.kind === 'reachability' ? passed : !failed && !undecided) return { status: 'pass' }
	if (undecided && (result.kind === 'reachability' || !failed)) return { status: 'incomplete', ...undecided }
	return result.kind === 'reachability' ? { status: 'fail' } : { status: 'fail', ...failed }
}
