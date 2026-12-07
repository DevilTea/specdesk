import {
	defineLifecycle,
	verifyLifecycleAssertions,
	type LifecycleAssertionLimits,
	type LifecycleAssertionReport,
	type LifecycleAssertionResult,
	type LifecycleDefinition,
	type LifecycleDiagnostic,
	type LifecycleValidationLimits,
} from 'bedrock/lifecycle'

import type { ResourceRevision } from '../../application/dto/revisions'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import type { LifecycleConditionRef, LifecycleDomainResolution, LifecycleDomainResolver } from './decision-table-check'
import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { lifecycleDigest, lifecycleNames, validateLifecycleData, type LifecycleData } from './lifecycle'
import { lintLifecycle } from './lifecycle-lint'
import type { SemanticSource } from './nodes'
import { LIFECYCLE_RESOURCE_KIND } from './schema'

/**
 * Lifecycle 的 merifold 檢查（P1-17；11 §7.2「檢查的預算」、§7.4，D234、D241）：帶預算的 `defineLifecycle()`、`verifyLifecycleAssertions`，以及兩者
 * 轉成 specdesk 的診斷。格式和寫入時的其他檢查在 `lifecycle.ts`。
 *
 * **預算**（11 §7.2：`defineLifecycle()`、`verifyLifecycleAssertions` 都帶上限，數值在實作時決定）：用 merifold 自己的上限，不另外計時：
 * - 可達狀態數是 merifold 的 `maxSnapshots`，時間用 merifold 的工作量（`maxWork`、`maxTransitions`）代表。merifold 的工作量是確定的
 *   計數，不是牆上時間：同一份模型在任何機器、SQLite 或 PostgreSQL 上都得到同樣的結果，`defineLifecycle()` 是同步的，計時也停不下來。
 * - 數值見 {@link LIFECYCLE_DEFINE_LIMITS}、{@link LIFECYCLE_ASSERTION_LIMITS}。試作裡最大的模型（專案加變更集，
 *   `cross/project-with-change-set.model.json`）`defineLifecycle()` 用了約 21 萬工作量、468 個 snapshot，`verifyLifecycleAssertions` 約 22 萬工作量；
 *   上限留約 5 倍的餘裕。在開發機上 100 萬工作量約 0.1 秒，`defineLifecycle()` 在儲存引擎的獨占鎖裡執行，所以不用 merifold 的預設（1000 萬）。
 * - 超過上限時 merifold 回報 `incomplete`（`VALIDATION_BUDGET_EXCEEDED`，或 assertion 的 `status: 'incomplete'`）。有 `error` 一律
 *   拒絕寫入；模型編譯完成、沒有 `error`、只是探索可達狀態時超過上限，寫入照樣成功，產生 `lifecycle.check_incomplete`（11 §7.2、
 *   D241）；上限在編譯完成之前就用完（例如 `maxDepth`、`maxDataNodes`），有效性沒有檢查過，拒絕寫入（11 §7.2〔推得：D250〕）。
 *
 * **診斷**（{@link LifecycleFinding}，位置是資源內容裡的 JSON pointer，`/model/...` 對應 merifold 的 `path`）：
 * - `lifecycle.model_invalid`（`level: 'invalid'`）：`defineLifecycle()` 的 error。寫入時拒絕（{@link lifecycleModelRefusals}）；讀取時只會出現
 *   在繞過服務修改的檔案。
 * - `lifecycle.model_unverified`（`invalid`）：上限在編譯完成之前用完，寫入時拒絕。
 * - `lifecycle.define_warning`（`advisory`，未完成）：`defineLifecycle()` 的 warning，例如 dead end（11 §7.4）。dead end 是未完成（D276）；
 *   其他 warning（到不了的狀態、不會發生的事件、沒有用到的宣告等）比照決策表「到不了的規則」也是未完成〔推得：D276〕。
 * - `lifecycle.assertion_failed`（`advisory`）：`verifyLifecycleAssertions` 的 FAIL，附上見證的事件序列。只有必要 assertion 的 FAIL 算已知矛盾
 *   （D265）；必要的標示放在外殼（D277，P1-25 實作），所以目前全部是探索性的，探索性 assertion 的 FAIL 是資訊〔推得：D265、D277〕。
 *   assertion 以 11 §7.2 的 key 識別（{@link assertionKey}，例如 `escapeHatch`、`claim/canClear`），巢狀 `defs` 裡同名的 assertion
 *   不會混在一起；結果帶在 `assertion` 欄位。
 * - `lifecycle.check_incomplete`（`advisory`，檢查沒有完成）：`defineLifecycle()` 或 `verifyLifecycleAssertions` 超過預算。`defineLifecycle()` 沒有完成時沒有
 *   genuine 的 definition，assertion 也不會檢查。
 * - 整合層的檢查（P1-19，`lifecycle-lint.ts`）接在後面，每一筆都帶 `kind`。
 *
 * 結果只取決於模型和上限，依 digest 和上限快取最近的幾份（{@link CACHE_SIZE}），寫入時的檢查、批次寫入的回應和讀取共用；同一批
 * 寫入裡的同一個內容物件另外用 WeakMap 沿用，不受淘汰影響。
 */

/** `defineLifecycle()` 的上限（11 §7.2）。其他上限（`maxDataNodes`、`maxDepth`、`maxMacrostepWork`）用 merifold 的預設。 */
export const LIFECYCLE_DEFINE_LIMITS: Readonly<Partial<LifecycleValidationLimits>> = Object.freeze({ maxWork: 1_000_000, maxSnapshots: 20_000, maxTransitions: 100_000 })

/** `verifyLifecycleAssertions` 的上限（11 §7.2）：所有 assertion 共用。 */
export const LIFECYCLE_ASSERTION_LIMITS: Readonly<Partial<LifecycleAssertionLimits>> = Object.freeze({ maxWork: 1_000_000, maxSnapshots: 20_000, maxTransitions: 100_000 })

export type LifecycleLimits = Readonly<{ define?: Readonly<Partial<LifecycleValidationLimits>>; assertions?: Readonly<Partial<LifecycleAssertionLimits>> }>

/** 檢查結果的等級：模型無效（只會出現在繞過服務的檔案），或 D241 的建議性診斷。 */
export type LifecycleFindingLevel = 'invalid' | 'advisory'
/**
 * 一筆檢查結果。`kind` 是建議性診斷的種類（11 §7.4，D265、D276，`src/domain/diagnostic-kinds.ts`）：建議性的每一筆都有，`invalid`
 * 的沒有。`assertion` 是 assertion 的 key（{@link assertionKey}）。
 */
export type LifecycleFinding = Diagnostic & Readonly<{ level: LifecycleFindingLevel; kind?: DiagnosticKind; assertion?: string }>

/**
 * assertion 的 key（11 §7.2「以 assertion 的完整路徑（巢狀 `defs` 的路徑加上名稱）當 key」〔推得：D277〕）：巢狀 `defs` 的名稱加上
 * assertion 名稱，以 `/` 連接。merifold 結果的 `path` 是 `[('defs', <名稱>)…, 'assertions', <名稱>]`，例如最上層的
 * `['assertions', 'escapeHatch']` 是 `escapeHatch`，`['defs', 'left', 'assertions', 'stayOff']` 是 `left/stayOff`。外殼的
 * `assertions` 和覆蓋計算（`coverage.ts` 的 `necessaryAssertionFailures`）用同一個 key。認不得的路徑照原樣以 `/` 連接。
 */
export function assertionKey(path: readonly string[]): string {
	const segments: string[] = []
	for (let index = 0; index + 1 < path.length; index += 2) {
		const [field, name] = [path[index], path[index + 1]!]
		if (field === 'defs') segments.push(name)
		else if (field === 'assertions' && index + 2 === path.length) return [...segments, name].join('/')
		else break
	}
	return path.join('/')
}

export type LifecycleCheck = Readonly<{
	/** `model` 的 digest（18 §2.1）。 */
	digest: string
	/**
	 * `complete`：`defineLifecycle()` 和 `verifyLifecycleAssertions` 都在預算內完成；`incomplete`：其中之一超過預算（有 `lifecycle.check_incomplete`）；
	 * `invalid`：外殼或模型本身不合法（只會出現在繞過服務的檔案）。只看 merifold 的這兩項檢查（D279 的條件 2 讀它）：整合層 lint
	 * 自己的上限（可達狀態、轉換、member 路徑）用完時另外產生 `lifecycle.check_incomplete`，不改變 `status`。
	 */
	status: 'complete' | 'incomplete' | 'invalid'
	findings: readonly LifecycleFinding[]
	/** `verifyLifecycleAssertions` 的結果（`defineLifecycle()` 完成時才有）；FAIL 也列在 `findings`。 */
	assertions?: LifecycleAssertionReport
}>

const CACHE_SIZE = 64

type Cached = { definition: LifecycleDefinition; assertions?: LifecycleAssertionReport }
const cache = new Map<string, Cached>()
/**
 * 同一份 `model` 物件的結果（P1-17 review）：批次寫入交給儲存引擎的內容物件，就是內容檢查拿到的物件，所以寫入時的 `defineLifecycle()`
 * 結果在同一批的回應（`batch.ts` 的 `lifecycleDiagnostics`）直接沿用，不受 {@link CACHE_SIZE} 的淘汰影響。WeakMap 不留住物件。
 * 物件可能在檢查之後被就地修改（例如之後的改名改寫 Config），所以每一筆記下當時的 digest，拿出來時重算比對，不一致就重新檢查；
 * 算 digest 的成本比 `defineLifecycle()` 小得多。
 */
const byModel = new WeakMap<object, Readonly<{ digest: string; entry: Cached }>>()

function cached(model: unknown, limits: LifecycleLimits | undefined): Cached {
	const object = limits === undefined && isRecord(model) ? model : undefined
	const digest = lifecycleDigest(model)
	const same = object && byModel.get(object)
	if (same && same.digest === digest) return same.entry
	const key = limits ? `${digest}\0${JSON.stringify(limits)}` : digest
	const hit = cache.get(key)
	if (hit) {
		// 最近用過的移到最後。
		cache.delete(key)
		cache.set(key, hit)
		if (object) byModel.set(object, { digest, entry: hit })
		return hit
	}
	const entry: Cached = { definition: defineLifecycle(model, { validation: limits?.define ?? LIFECYCLE_DEFINE_LIMITS }) }
	cache.set(key, entry)
	if (object) byModel.set(object, { digest, entry })
	while (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!)
	return entry
}

/** Config 裡的宣告數：最上層加上每一層 `defs` 裡的宣告（merifold 連沒有用到的宣告也編譯）。 */
function declarationCount(config: unknown): number {
	if (!isRecord(config)) return 1
	let count = 1
	for (const value of Object.values(isRecord(config.defs) ? config.defs : {})) {
		if (isRecord(value)) count += declarationCount(value)
	}
	return count
}

/**
 * `defineLifecycle()` 的結果分成寫入時拒絕的和建議性的（11 §7.2、§7.4）：
 * - error → `lifecycle.model_invalid`（拒絕）。
 * - 沒有 error、但沒有完成：看上限在哪個階段用完。每個宣告都編譯完成（`statistics.compiledModels` 等於宣告數），只是探索可達
 *   狀態時超過上限 → `lifecycle.check_incomplete`（寫入成功）；上限在編譯完成之前就用完（資料太深、節點太多）→ 有效性根本沒有
 *   檢查，`lifecycle.model_unverified`（拒絕；11 §7.2「『模型本身有效』要先確定」〔推得：D250〕）。
 * - warning → `lifecycle.define_warning`（建議性）。
 */
function defineFindings(model: unknown, definition: LifecycleDefinition): LifecycleFinding[] {
	const findings: LifecycleFinding[] = []
	for (const item of definition.diagnostics) {
		if (item.severity === 'error') findings.push({ code: 'lifecycle.model_invalid', path: modelPath(item.path), message: describe(item), level: 'invalid' })
	}
	if (findings.length === 0 && !definition.valid) {
		const limit = definition.diagnostics.filter(item => item.severity === 'incomplete').map(item => item.message).join(' ') || 'a limit was reached'
		const declarations = declarationCount(model)
		if (definition.statistics.compiledModels < declarations)
			findings.push({ code: 'lifecycle.model_unverified', path: '/model', message: `The Lifecycle model check could not compile the model within its limits (${limit}; ${definition.statistics.compiledModels} of ${declarations} declarations compiled), so whether it is valid was never checked; make it shallower or smaller (11 §7.2).`, level: 'invalid' })
		else
			findings.push({ code: 'lifecycle.check_incomplete', path: '/model', message: `The model compiled without errors, but exploring its reachable states did not finish within the check budget (${limit}); its behavior and assertions were not verified (11 §7.2, D241).`, level: 'advisory', kind: 'checkIncomplete' })
	}
	for (const item of definition.diagnostics) {
		// dead end 是未完成（D276）；其他 warning 比照決策表「到不了的規則」也是未完成〔推得：D276〕。
		if (item.severity === 'warning') findings.push({ code: 'lifecycle.define_warning', path: modelPath(item.path), message: describe(item), level: 'advisory', kind: 'unfinished' })
	}
	return findings
}

/** 帶預算的 `defineLifecycle()`（快取）。P1-19、P1-21、P1-22 在它回傳的 genuine definition 上計算檢視、重放和衍生路徑。 */
export function defineLifecycleModel(model: unknown, limits?: LifecycleLimits): LifecycleDefinition {
	return cached(model, limits).definition
}

/**
 * 寫入時拒絕的 `defineLifecycle()` 結果（11 §7.4：error「擋寫入，和 schema 錯誤一樣」；11 §7.2：上限在編譯完成之前用完時也拒絕）。編譯
 * 完成之後才超過預算的（`check_incomplete`）不在這裡，照 11 §7.2 寫入照樣成功。
 */
export function lifecycleModelRefusals(model: unknown, limits?: LifecycleLimits): readonly Diagnostic[] {
	return defineFindings(model, defineLifecycleModel(model, limits)).filter(item => item.level === 'invalid').map(item => ({ code: item.code, path: item.path, message: item.message }))
}

/**
 * 一份 Lifecycle 內容的檢查結果（寫入之後的回應、讀取）：外殼本身的檢查（繞過服務的檔案才會不通過）、`defineLifecycle()` 的 error 和
 * warning、`verifyLifecycleAssertions` 的 FAIL、「檢查沒有完成」，以及整合層的檢查（P1-19，`lifecycle-lint.ts`；`defineLifecycle()` 沒有完成時只做
 * 不需要可達狀態的那幾項）。`status` 只看 `defineLifecycle()` 和 `verifyLifecycleAssertions`；整合層 lint 超過自己的上限時只多一筆
 * `lifecycle.check_incomplete`（〔推得：D279〕）。
 */
export function checkLifecycle(data: unknown, limits?: LifecycleLimits): LifecycleCheck {
	const model = isRecord(data) ? data.model : undefined
	const digest = lifecycleDigest(model ?? null)
	const local = validateLifecycleData(data)
	if (local.length > 0 || !isRecord(model)) return { digest, status: 'invalid', findings: local.map(item => ({ ...item, level: 'invalid' as const })) }
	const entry = cached(model, limits)
	const findings = defineFindings(model, entry.definition)
	if (findings.some(item => item.level === 'invalid')) return { digest, status: 'invalid', findings }
	const lifecycle = data as LifecycleData
	if (!entry.definition.valid) return { digest, status: 'incomplete', findings: [...findings, ...lintLifecycle(lifecycle, entry.definition).findings] }
	entry.assertions ??= verifyLifecycleAssertions(entry.definition, { analysis: limits?.assertions ?? LIFECYCLE_ASSERTION_LIMITS })
	const assertions = entry.assertions
	const incomplete: LifecycleAssertionResult[] = []
	for (const result of assertions.results) {
		// 必要的標示還沒有（D277，P1-25），全部是探索性的：FAIL 是資訊〔推得：D265、D277〕。
		if (result.status === 'fail') findings.push({ code: 'lifecycle.assertion_failed', path: modelPath(result.path), message: assertionFailure(result), level: 'advisory', kind: 'information', assertion: assertionKey(result.path) })
		if (result.status === 'incomplete') incomplete.push(result)
	}
	if (incomplete.length > 0)
		findings.push({ code: 'lifecycle.check_incomplete', path: '/model/assertions', message: `The Lifecycle assertion check did not finish within the check budget: ${incomplete.length} assertion(s) not verified (${incomplete.slice(0, 5).map(result => `${result.path.join('/')}: ${result.status === 'incomplete' ? result.reason : ''}`).join('; ')}${incomplete.length > 5 ? '; …' : ''}) (11 §7.2, D241).`, level: 'advisory', kind: 'checkIncomplete' })
	findings.push(...lintLifecycle(lifecycle, entry.definition).findings)
	return { digest, status: incomplete.length > 0 ? 'incomplete' : 'complete', findings, assertions }
}

function modelPath(path: readonly string[]): string {
	return path.reduce((pointer, segment) => jsonPointer(pointer, segment), '/model')
}

function describe(item: LifecycleDiagnostic): string {
	const parts = [`Lifecycle ${item.code}: ${item.message}`]
	if (item.snapshot !== undefined) parts.push(`at ${JSON.stringify(item.snapshot)}`)
	if (item.counterexample) parts.push(`after events [${item.counterexample.events.join(', ')}]`)
	return parts.join(' ')
}

function assertionFailure(result: LifecycleAssertionResult): string {
	const witness = result.status === 'fail' ? result.witness : undefined
	const path = assertionKey(result.path)
	if (!witness) return `The ${result.kind} assertion ${path} fails (Lifecycle assertion check; no witness, D241).`
	const at = 'snapshot' in witness ? ` reaching ${JSON.stringify(witness.snapshot)}` : 'transition' in witness ? ` on ${JSON.stringify(witness.transition)}` : ''
	return `The ${result.kind} assertion ${path} fails: witness events [${witness.events.join(', ')}]${at} (Lifecycle assertion check, D241).`
}

// ---- 讀取 ----

export type LifecycleRead = Readonly<{
	id: string
	revision: ResourceRevision
	deleted: boolean
	data: LifecycleData & JsonObject
	check: LifecycleCheck
}>

/**
 * 讀一個 Lifecycle（包括已軟刪除的）和它的檢查結果；不存在時是 `undefined`。檔案讀不懂時照儲存引擎丟出 `PersistenceError`。
 */
export async function readLifecycle(source: SemanticSource, id: string, limits?: LifecycleLimits): Promise<LifecycleRead | undefined> {
	const stored = await source.collection(LIFECYCLE_RESOURCE_KIND).read(id)
	if (!stored) return undefined
	return { id: stored.id, revision: stored.revision, deleted: stored.deleted, data: stored.data as LifecycleData & JsonObject, check: checkLifecycle(stored.data, limits) }
}

/**
 * 決策表條件引用 Lifecycle 時的 domain（P1-20 的 {@link LifecycleDomainResolver}；11 §8、21 §2 的兩層解析、D110）：
 * - Lifecycle 不存在 → `lifecycle_missing`。檔案讀不懂（繞過服務改壞）也算：解析不到任何資源，是 D110 的資料損壞。
 * - 單一 FSM：條件省略 `member`，domain 是宣告的全部狀態；寫了 `member` → `member_missing`。
 * - 合成：條件要寫 `member`，domain 是那個 member 宣告的全部狀態（11 §8「那個 member 目前的全部狀態」，包括到不了的狀態）；
 *   member 是 member 路徑（D256，巢狀合成以 `.` 連接，例如 `outer.inner`），要指到 FSM；沒寫 `member`、路徑不存在，或路徑停在合成上 → `member_missing`。
 * - 已軟刪除的 Lifecycle 照樣解析（`deleted: true`，D110：merge 只警告）；member 不存在時也帶 `deleted`，檢查器把它和不存在的狀態都算成
 *   「已軟刪除」（11 §7.4 的表〔推得：D110〕）。
 * 狀態從 Config 的結構讀，不需要 `defineLifecycle()` 完成。同一個解析器裡每個 Lifecycle 只讀一次。
 */
export function lifecycleDomainResolver(source: SemanticSource): LifecycleDomainResolver {
	const seen = new Map<string, Promise<Readonly<{ deleted: boolean; names: ReturnType<typeof lifecycleNames> }> | undefined>>()
	const load = (id: string) => {
		let found = seen.get(id)
		if (!found) {
			found = (async () => {
				try {
					const stored = await source.collection(LIFECYCLE_RESOURCE_KIND).read(id)
					return stored ? { deleted: stored.deleted, names: lifecycleNames(isRecord(stored.data) ? stored.data.model : undefined) } : undefined
				}
				catch (error) {
					if (error instanceof PersistenceError) return undefined
					throw error
				}
			})()
			seen.set(id, found)
		}
		return found
	}
	return async (ref: LifecycleConditionRef): Promise<LifecycleDomainResolution> => {
		const lifecycle = await load(ref.lifecycleId)
		if (!lifecycle) return { status: 'lifecycle_missing' }
		const { names } = lifecycle
		if (names.kind === 'fsm') return ref.member === undefined ? { status: 'found', deleted: lifecycle.deleted, states: [...names.states] } : { status: 'member_missing', deleted: lifecycle.deleted }
		const states = ref.member === undefined ? undefined : names.member(ref.member)
		return states ? { status: 'found', deleted: lifecycle.deleted, states: [...states] } : { status: 'member_missing', deleted: lifecycle.deleted }
	}
}
