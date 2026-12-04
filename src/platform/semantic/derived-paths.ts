import { generateTestPlan, type Snapshot, type TestPlanLimits } from '@deviltea/merifold'

import { isRecord, type Diagnostic } from '../../domain/validation'
import { LIFECYCLE_MEMBER_PATH_SEPARATOR, LIFECYCLE_STATE_KEY_SEPARATOR, lifecycleDigest } from './lifecycle'
import { defineLifecycleModel } from './lifecycle-check'

/**
 * 從 Lifecycle 的模型衍生測試路徑（P1-22；11 §7.5「Gherkin 和測試路徑」，D231、D234、D250）。這裡只算路徑（資料），寫成 Gherkin
 * 在 `derived-gherkin.ts`。
 *
 * **覆蓋方式**（11 §7.5：由 specdesk 選定，預設依事件效果；D234：測試覆蓋的計算在 merifold）：
 * - `effects`（預設）：merifold 0.2.0 的 `generateTestPlan(definition, { coverage: { kind: 'effects' } })`，每個不同的事件效果（公開
 *   事件加上收到它、或狀態改變的每個直接 member 的前後狀態）一個最短案例。試作的變更集模型是 52 個，加上 `compact` 是 40 個。
 * - `global`：merifold 的預設，每條可達的邊一個案例（試作的變更集模型是 160 個，`compact` 之後）。只是給比較用；merifold 的
 *   初始空案例沒有事件，不能對應成 Scenario（11 §7.5 的 When 是最後一個事件），不列出。
 * - `compact`：merifold 的選項，拿掉路徑是另一個保留案例的嚴格前綴的案例。預設不用（和 merifold 相同）。
 * - 不用 `includeDisabled`：負向探測不是合法的轉換，11 §7.5 的 Given、When、Then 對應不到「被拒絕」。
 *
 * **每條路徑**（{@link DerivedPath}）：`events` 是 e1…en；目標是最後一個轉換（11 §7.5）。
 * - `given`：e1…e(n-1) 走到的狀態（n = 1 時是初始狀態），寫成狀態 key（單一 FSM 是狀態名稱，合成是 `<member 路徑>=<state>`，
 *   D256），依 merifold snapshot 的 member 順序。
 * - `then`：en 改變的那些狀態，寫成走到之後的狀態 key。en 沒有改變任何狀態（自我迴圈，例如試作模型的 `write`）時，11 §7.5 的
 *   Then 是空的，但 Scenario 至少要有一個 Then（11 §2 的步驟順序）；這時改列收到 en 的 member 的狀態（merifold 事件效果的
 *   定義也包括收到事件、狀態沒變的 member；單一 FSM 是根的狀態）〔共識：D284〕。
 * - `steps`：每一步的事件和前後的狀態 key，給覆蓋計算（P1-15：錨定的事件或狀態有沒有出現在衍生路徑上）和交接（P1-25）。
 * - `id`：穩定的路徑識別，事件名稱以 `.` 連接（11 §7.5：`@spec:path:<事件序列>`，路徑相同就是同一個案例）。事件名稱只有英文字母
 *   和數字（11 §7.2），所以 `.` 不會和名稱混淆，也不含 Gherkin tag 不能有的空白。
 *
 * **上限**（11 §7.5「衍生的案例數量有上限，超過時截斷並附上診斷；數值在實作時決定」；11 §7.2 的檢查預算）：
 * - 案例數上限 {@link DERIVED_MAX_CASES}，用 merifold 的 `maxCases`。merifold 算的是 `compact` 之前產生的候選案例，`global` 還包括
 *   沒有事件的初始案例；這裡替 `global` 多要一個，所以沒有 `compact` 時列出的案例數最多剛好是上限。加上 `compact` 時，上限套用在
 *   `compact` 之前：merifold 在產生到上限時停下來，再拿掉前綴案例，列出的可能比上限少，訊息照實寫出這兩個數字。超過時回傳已經
 *   產生的案例，標成 `truncated`（`reason: 'cases'`），附上 `derived.truncated`。
 * - 工作量、snapshot、轉換數用 {@link DERIVED_PLAN_LIMITS}（和 `define()` 同一個量級，試作的變更集模型用約 1.7 萬工作量）。超過時
 *   同樣截斷（`reason: 'budget'`），附上 `derived.truncated`：merifold 回傳的部分案例仍然是合法的路徑。
 * - `define()` 沒有完成（超過預算，或模型無效：只會出現在繞過服務的檔案）時沒有 genuine 的 definition，不衍生任何路徑：
 *   `status: 'unavailable'`，附上 `derived.unavailable`。
 * - 結果只取決於模型、選項和上限，依 digest 快取最近的 {@link CACHE_SIZE} 份，而且所有快取的步驟數合計不超過
 *   {@link CACHE_MAX_STEPS}。同一個狀態的狀態 key 陣列在一次衍生裡共用同一個（凍結的）陣列：記憶體和可達狀態數成正比，不是和
 *   步驟數乘上 member 數成正比。
 *
 * **主張**（11 §6、D264、D265：標示寫出實際檢查了什麼）：衍生路徑是在模型上算出來的計畫，不是執行過的測試；{@link DERIVED_PATHS_CLAIM}
 * 隨結果一起回傳。路徑上出現某個事件或狀態，表示它在模型上可達、而且有一條最短的事件序列走到它。
 *
 * 不儲存（11 §7.5〔共識：D250〕），每次匯出和讀取時計算。
 */

export const DERIVED_COVERAGES = Object.freeze(['effects', 'global'] as const)
export type DerivedCoverage = typeof DERIVED_COVERAGES[number]

/**
 * 衍生的案例數上限：一份 Lifecycle 最多 1000 個（11 §7.5〔推得：D250〕）。預設的 `effects` 要留餘裕：試作最大的模型（專案加
 * 變更集，`cross/project-with-change-set.model.json`）是 217 個（`compact` 之後 180 個），上限約是它的 4.6 倍。`global` 只是給比較用，
 * 同一個模型是 1193 個，超過上限就截斷（slice A 的 187 個在上限內）。
 */
export const DERIVED_MAX_CASES = 1000

/** `generateTestPlan` 的其他上限（11 §7.2）：和 `define()` 的上限同一個量級（`lifecycle-check.ts`）。 */
export const DERIVED_PLAN_LIMITS: Readonly<Omit<TestPlanLimits, 'maxCases'>> = Object.freeze({ maxWork: 1_000_000, maxSnapshots: 20_000, maxTransitions: 100_000 })

/** 衍生路徑是什麼、不是什麼（D264、D265）：隨結果一起回傳，不讓讀的人把它當成測試結果。 */
export const DERIVED_PATHS_CLAIM = 'Derived from the Lifecycle model, not executed: each path is a shortest event sequence from the initial state that merifold planned for the chosen coverage. An event or state on a path is reachable in the model; no product test has run.'

export type DerivedPathOptions = Readonly<{
	coverage?: DerivedCoverage
	compact?: boolean
	/** 案例數上限（預設 {@link DERIVED_MAX_CASES}；只給測試調整）。 */
	maxCases?: number
	/** 其他上限（預設 {@link DERIVED_PLAN_LIMITS}；只給測試調整）。 */
	limits?: Readonly<Partial<Omit<TestPlanLimits, 'maxCases'>>>
}>

export type DerivedStep = Readonly<{ event: string; source: readonly string[]; target: readonly string[] }>

export type DerivedPath = Readonly<{
	/** 穩定的路徑識別：事件名稱以 `.` 連接（`@spec:path:<id>`）。 */
	id: string
	events: readonly string[]
	/** e1…e(n-1) 走到的狀態 key（n = 1 時是初始狀態）。 */
	given: readonly string[]
	/** en 改變的狀態，走到之後的 key；自我迴圈時是收到 en 的 member 的狀態。 */
	then: readonly string[]
	steps: readonly DerivedStep[]
}>

export type DerivedPathsStatus = 'complete' | 'truncated' | 'unavailable'

export type DerivedFinding = Diagnostic & Readonly<{ level: 'advisory' }>

export type DerivedPaths = Readonly<{
	/** `model` 的 digest（18 §2.1）：路徑是在這份模型上算的。 */
	digest: string
	coverage: DerivedCoverage
	compact: boolean
	/** `complete`：全部列出；`truncated`：超過上限，只列出一部分；`unavailable`：`define()` 沒有完成，沒有路徑。 */
	status: DerivedPathsStatus
	/** `truncated`：`cases` 是案例數上限，`budget` 是其他上限；`unavailable`：`budget` 是 `define()` 超過預算，`invalid` 是模型無效。 */
	reason?: 'cases' | 'budget' | 'invalid'
	/** 依 {@link compareEventPaths} 排序。 */
	paths: readonly DerivedPath[]
	/** 路徑上出現的公開事件和狀態 key（排序），給覆蓋計算（P1-15）。 */
	visited: Readonly<{ events: readonly string[]; states: readonly string[] }>
	claim: string
	/** `derived.truncated`、`derived.unavailable`；位置是 Lifecycle 內容裡的 JSON pointer。 */
	findings: readonly DerivedFinding[]
}>

const CACHE_SIZE = 64
/** 所有快取的結果合計最多幾個步驟（試作最大的模型，`global` 截斷在上限時約 7 千步）；單一結果超過時不快取。 */
const CACHE_MAX_STEPS = 100_000
const cache = new Map<string, Readonly<{ result: DerivedPaths; steps: number }>>()
let cachedSteps = 0

/** 測試用：清掉衍生路徑的快取。 */
export function clearDerivedPathsCache(): void {
	cache.clear()
	cachedSteps = 0
}

/** 測試用：快取裡有幾份結果、合計幾個步驟。 */
export function derivedPathsCacheSize(): Readonly<{ entries: number; steps: number }> {
	return { entries: cache.size, steps: cachedSteps }
}

/** 從一份 Lifecycle 的 `model` 衍生測試路徑（純函式，依 digest、選項和上限快取）。 */
export function deriveLifecyclePaths(model: unknown, options: DerivedPathOptions = {}): DerivedPaths {
	const coverage = options.coverage ?? 'effects'
	const compact = options.compact === true
	const maxCases = options.maxCases ?? DERIVED_MAX_CASES
	const limits = { ...DERIVED_PLAN_LIMITS, ...options.limits, maxCases }
	const digest = lifecycleDigest(model)
	const key = `${digest}\0${coverage}\0${compact}\0${JSON.stringify(limits)}`
	const hit = cache.get(key)
	if (hit) {
		cache.delete(key)
		cache.set(key, hit)
		return hit.result
	}
	const result = derive(model, digest, coverage, compact, limits)
	const steps = result.paths.reduce((sum, path) => sum + path.steps.length, 0)
	if (steps <= CACHE_MAX_STEPS) {
		cache.set(key, { result, steps })
		cachedSteps += steps
		while (cache.size > CACHE_SIZE || cachedSteps > CACHE_MAX_STEPS) {
			const oldest = cache.keys().next().value!
			cachedSteps -= cache.get(oldest)!.steps
			cache.delete(oldest)
		}
	}
	return result
}

/** 一個狀態的葉子和狀態 key；同一次衍生裡相同的狀態共用同一份（{@link snapshotStates}）。 */
type SnapshotStates = Readonly<{ entries: readonly StateEntry[]; keys: readonly string[] }>

function derive(model: unknown, digest: string, coverage: DerivedCoverage, compact: boolean, limits: TestPlanLimits): DerivedPaths {
	const base = { digest, coverage, compact, claim: DERIVED_PATHS_CLAIM } as const
	const definition = defineLifecycleModel(model)
	if (!definition.valid) {
		const invalid = definition.diagnostics.some(item => item.severity === 'error')
		return {
			...base,
			status: 'unavailable',
			reason: invalid ? 'invalid' : 'budget',
			paths: [],
			visited: { events: [], states: [] },
			findings: [{ level: 'advisory', code: 'derived.unavailable', path: '/model', message: invalid
				? 'The model is not valid, so no test paths were derived from it (11 §7.4).'
				: 'define() did not finish within the check budget, so no test paths were derived from the model (11 §7.2, D241).' }],
		}
	}
	// merifold 的 maxCases 也算 global 沒有事件的初始案例，多要一個，讓列出的案例數最多剛好是上限（compact 之前）。
	const requested = coverage === 'global' ? limits.maxCases + 1 : limits.maxCases
	const plan = generateTestPlan(definition, { coverage: { kind: coverage }, compact, analysis: { ...limits, maxCases: requested } })
	const fsm = isRecord(model) && model.kind === 'fsm'
	const receivers = receivingMembers(model)
	const interned = new Map<string, SnapshotStates>()
	const snapshotStates = (snapshot: Snapshot): SnapshotStates => {
		const entries = stateEntries(snapshot, fsm)
		const keys = entries.map(entryKey)
		const id = keys.join('\n')
		let found = interned.get(id)
		if (!found) {
			found = Object.freeze({ entries: Object.freeze(entries), keys: Object.freeze(keys) })
			interned.set(id, found)
		}
		return found
	}
	const paths = plan.scopes
		.flatMap(scope => scope.cases)
		.filter(item => item.events.length > 0 && item.disabled === undefined && item.steps.every(step => step.accepted))
		.map((item): DerivedPath => {
			const steps = item.steps.map(step => ({ event: step.event, source: snapshotStates(step.source), target: snapshotStates(step.snapshot) }))
			const last = steps.at(-1)!
			return {
				id: derivedPathId(item.events),
				events: [...item.events],
				given: last.source.keys,
				then: thenEntries({ source: last.source.entries, target: last.target.entries }, receivers(last.event), fsm).map(entryKey),
				steps: steps.map(step => ({ event: step.event, source: step.source.keys, target: step.target.keys })),
			}
		})
	paths.sort((left, right) => compareEventPaths(left.events, right.events))
	const truncated = plan.status === 'incomplete'
	const reason = plan.reason === 'cases' ? 'cases' : 'budget'
	return {
		...base,
		status: truncated ? 'truncated' : 'complete',
		...(truncated ? { reason } : {}),
		paths,
		visited: visitedOf(paths),
		findings: truncated ? [{ level: 'advisory', code: 'derived.truncated', path: '/model', message: truncationMessage(coverage, compact, reason, limits.maxCases, paths.length, plan.reason) }] : [],
	}
}

/** 截斷的說明：照實寫出上限算的是什麼（compact 之前的候選案例）和列出幾個。 */
function truncationMessage(coverage: DerivedCoverage, compact: boolean, reason: 'cases' | 'budget', maxCases: number, listed: number, limit: string | undefined): string {
	if (reason === 'budget')
		return `Deriving test paths did not finish within the check budget (${limit ?? 'a limit was reached'}), so only the ${listed} path(s) found so far are listed${compact ? ' after compaction' : ''} (11 §7.2, §7.5, D241).`
	if (!compact)
		return `The ${coverage} coverage needs more than ${maxCases} derived cases, so only ${listed} are listed (11 §7.5).`
	return `The case limit of ${maxCases} applies before compaction: the ${coverage} coverage needs more than ${maxCases} candidate cases, so derivation stopped there and ${listed} remain after compaction; the full compacted set was not computed (11 §7.5).`
}

/** 穩定的路徑識別（11 §7.5 的 `@spec:path:<事件序列>`）：事件名稱以 `.` 連接。 */
export function derivedPathId(events: readonly string[]): string {
	return events.join('.')
}

/** 事件序列依最後一個事件、再依整條路徑（逐個事件比 UTF-16 code unit，短的在前）排序：同一個事件的案例排在一起。 */
export function compareEventPaths(left: readonly string[], right: readonly string[]): number {
	const byLast = compareCodeUnits(left.at(-1) ?? '', right.at(-1) ?? '')
	if (byLast !== 0) return byLast
	for (let index = 0; index < Math.min(left.length, right.length); index++) {
		const order = compareCodeUnits(left[index]!, right[index]!)
		if (order !== 0) return order
	}
	return left.length - right.length
}

function compareCodeUnits(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0
}

/** snapshot 裡的一個 FSM 葉子：member 路徑（單一 FSM 是 `undefined`）和狀態。 */
type StateEntry = Readonly<{ member: string | undefined; state: string }>

function entryKey(entry: StateEntry): string {
	return entry.member === undefined ? entry.state : `${entry.member}${LIFECYCLE_STATE_KEY_SEPARATOR}${entry.state}`
}

/** merifold 的 snapshot 換成狀態 key 的葉子（和 `event-path.ts` 的重放一樣：單一 FSM 是 `{ <根的 id>: <state> }`；合成以 `.` 連接各層 member）。 */
function stateEntries(snapshot: Snapshot, fsm: boolean): readonly StateEntry[] {
	if (fsm) return Object.values(snapshot).filter((value): value is string => typeof value === 'string').map(state => ({ member: undefined, state }))
	const entries: StateEntry[] = []
	const walk = (node: Snapshot, prefix: string) => {
		for (const [member, value] of Object.entries(node)) {
			const path = prefix === '' ? member : `${prefix}${LIFECYCLE_MEMBER_PATH_SEPARATOR}${member}`
			if (typeof value === 'string') entries.push({ member: path, state: value })
			else walk(value, path)
		}
	}
	walk(snapshot, '')
	return entries
}

/** 合成的公開事件送到哪些直接 member（Config 的 `events`）；單一 FSM 沒有 member。 */
function receivingMembers(model: unknown): (event: string) => readonly string[] {
	const events = isRecord(model) && isRecord(model.events) ? model.events : {}
	return (event) => {
		const destinations = Object.hasOwn(events, event) ? events[event] : undefined
		return Array.isArray(destinations) ? destinations.flatMap(item => isRecord(item) && typeof item.member === 'string' ? [item.member] : []) : []
	}
}

/**
 * Then 的狀態（11 §7.5「en 改變的那些狀態」）：走到之後和之前不同的葉子。沒有任何葉子改變（自我迴圈）時，改列收到 en 的直接 member
 * 底下的葉子（巢狀合成是那個 member 路徑底下的全部葉子）；單一 FSM 是根的狀態。
 */
function thenEntries(step: Readonly<{ source: readonly StateEntry[]; target: readonly StateEntry[] }>, receivers: readonly string[], fsm: boolean): readonly StateEntry[] {
	const before = new Map(step.source.map(entry => [entry.member ?? '', entry.state]))
	const changed = step.target.filter(entry => before.get(entry.member ?? '') !== entry.state)
	if (changed.length > 0) return changed
	if (fsm) return step.target
	const prefixes = receivers.map(member => `${member}${LIFECYCLE_MEMBER_PATH_SEPARATOR}`)
	return step.target.filter(entry => entry.member !== undefined && (receivers.includes(entry.member) || prefixes.some(prefix => entry.member!.startsWith(prefix))))
}

function visitedOf(paths: readonly DerivedPath[]): DerivedPaths['visited'] {
	const events = new Set<string>()
	const states = new Set<string>()
	for (const path of paths) {
		for (const step of path.steps) {
			events.add(step.event)
			for (const key of step.source) states.add(key)
			for (const key of step.target) states.add(key)
		}
	}
	return { events: [...events].sort(compareCodeUnits), states: [...states].sort(compareCodeUnits) }
}

