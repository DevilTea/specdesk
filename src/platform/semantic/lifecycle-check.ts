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
import { isRecord, type Diagnostic, type JsonObject } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import { activeLifecycleLimits, LIFECYCLE_WORK_LIMIT_VARIABLE } from './check-limits'
import type { LifecycleConditionRef, LifecycleDomainResolution, LifecycleDomainResolver } from './decision-table-check'
import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { lifecycleDigest } from './lifecycle'
import type { CompiledLifecycle } from './lifecycle-compile'
import { lifecycleElementsDigest, lifecycleUnusedEvents, validateLifecycleElements, type LifecycleAssertionElement } from './lifecycle-elements'
import { lintLifecycle } from './lifecycle-lint'
import { lifecycleModelOf, type LifecycleModel } from './lifecycle-model'
import type { SemanticSource } from './nodes'
import { LIFECYCLE_RESOURCE_KIND } from './schema'

/**
 * Lifecycle 的模型檢查（P1-17、F-04b；11 §7.2「檢查的預算」、§7.4，D234、D241、D323、D337）：存放的元素格式先通過同一個資源的檢查
 * （`lifecycle-elements.ts`），再用 ID 衍生的名稱編譯成 `bedrock/lifecycle` 的 Config（`lifecycle-compile.ts`，D337），在 Config 上跑
 * 帶預算的 `defineLifecycle()`、`verifyLifecycleAssertions` 和整合層的 lint（`lifecycle-lint.ts`），結果對回元素：位置是存放格式裡的
 * JSON pointer（`/machines/<機器 ID>/...`），訊息裡的編譯名稱換成元素的 `key`（11 §7.2〔推得：D337〕）。
 *
 * **預算**（11 §7.2：`defineLifecycle()`、`verifyLifecycleAssertions` 都帶上限，數值在實作時決定）：用 bedrock 自己的上限，不另外計時：
 * - 可達狀態數是 `maxSnapshots`，時間用工作量（`maxWork`、`maxTransitions`）代表。工作量是確定的計數，不是牆上時間：同一份模型在任何
 *   機器、SQLite 或 PostgreSQL 上都得到同樣的結果，`defineLifecycle()` 是同步的，計時也停不下來。
 * - 數值是平台設定 `SPECDESK_LIFECYCLE_WORK_LIMIT`（`check-limits.ts`，D421），預設 4,000,000；快照數和轉換數的上限照比例跟著走。
 *   `defineLifecycle()` 和 `verifyLifecycleAssertions` 各用一份。試作裡最大的模型（專案加變更集，`cross/project-with-change-set.model.json`）
 *   `defineLifecycle()` 用了約 21 萬工作量、468 個 snapshot，`verifyLifecycleAssertions` 約 22 萬工作量。`defineLifecycle()` 是同步的，而且在儲存引擎的
 *   獨占鎖裡執行：預設之下最久約 1 秒（雲端開發環境，量測在 11 §7.2「上限」），所以預設不用 bedrock 的 1000 萬。
 * - 超過上限時 bedrock 回報 `incomplete`（`VALIDATION_BUDGET_EXCEEDED`，或 assertion 的 `status: 'incomplete'`）。有 `error` 一律
 *   拒絕寫入；模型編譯完成、沒有 `error`、只是探索可達狀態時超過上限，寫入照樣成功，產生 `lifecycle.check_incomplete`（11 §7.2、
 *   D241）；上限在編譯完成之前就用完（例如 `maxDepth`、`maxDataNodes`），有效性沒有檢查過，拒絕寫入（11 §7.2〔推得：D250〕）。
 *
 * **診斷**（{@link LifecycleFinding}）：
 * - `lifecycle.model_invalid`（`level: 'invalid'`）：`defineLifecycle()` 的 error。寫入時拒絕（{@link lifecycleModelRefusals}）；讀取時只會出現
 *   在繞過服務修改的檔案。
 * - `lifecycle.model_unverified`（`invalid`）：上限在編譯完成之前用完，寫入時拒絕。
 * - `lifecycle.define_warning`（`advisory`，未完成）：`defineLifecycle()` 的 warning，例如 dead end（11 §7.4）。dead end 是未完成（D276）；
 *   其他 warning（到不了的狀態、不會發生的事件、沒有用到的宣告等）比照決策表「到不了的規則」也是未完成〔推得：D276〕。
 * - `lifecycle.assertion_failed`（`advisory`）：`verifyLifecycleAssertions` 的 FAIL，附上見證的事件序列。assertion 元素標成必要
 *   （`necessary: true`，D323）的 FAIL 是已知矛盾（D265），探索性的 FAIL 是資訊〔推得：D265、D277〕。`assertion` 欄位是 assertion 元素的 ID。
 * - `lifecycle.check_incomplete`（`advisory`，檢查沒有完成）：`defineLifecycle()` 或 `verifyLifecycleAssertions` 超過預算。`defineLifecycle()` 沒有完成時沒有
 *   genuine 的 definition，assertion 也不會檢查。
 * - 整合層的檢查（P1-19，`lifecycle-lint.ts`）接在後面，每一筆都帶 `kind`。編譯結果的 FSM member 路徑超過上限時沒有狀態的敘述和過渡
 *   步驟（`lifecycle-compile.ts` 的 `statesTruncated`），缺敘述、過渡步驟的 lint 不列（lint 自己另外回報「檢查沒有完成」）。
 *
 * `defineLifecycle()` 的結果只取決於編譯出的 Config 和上限，依 Config 的 digest 和上限快取最近的幾份（{@link CACHE_SIZE}），寫入時的檢查、
 * 批次寫入的回應和讀取共用；改 `key` 或說明不改變 Config（D337），所以照樣命中。
 */

/**
 * 只給測試和量測指定上限；沒有給的用目前生效的設定（{@link activeLifecycleLimits}，11 §7.2）。`define` 是 `defineLifecycle()` 的上限，其他上限
 * （`maxDataNodes`、`maxDepth`、`maxMacrostepWork`）用 bedrock 的預設；`assertions` 是 `verifyLifecycleAssertions` 的上限，所有 assertion 共用。
 */
export type LifecycleLimits = Readonly<{ define?: Readonly<Partial<LifecycleValidationLimits>>; assertions?: Readonly<Partial<LifecycleAssertionLimits>> }>

/** 檢查結果的等級：模型無效（只會出現在繞過服務的檔案），或 D241 的建議性診斷。 */
export type LifecycleFindingLevel = 'invalid' | 'advisory'
/**
 * 一筆檢查結果。`kind` 是建議性診斷的種類（11 §7.4，D265、D276，`src/domain/diagnostic-kinds.ts`）：建議性的每一筆都有，`invalid`
 * 的沒有。`assertion` 是 assertion 元素的 ID。
 */
export type LifecycleFinding = Diagnostic & Readonly<{ level: LifecycleFindingLevel; kind?: DiagnosticKind; assertion?: string }>

/**
 * assertion 在編譯結果裡的 key：巢狀 `defs` 的名稱加上 assertion 名稱，以 `/` 連接（bedrock 結果的 `path` 是
 * `[('defs', <名稱>)…, 'assertions', <名稱>]`）。編譯結果的 `assertions`（必要標示）用同一個 key。認不得的路徑照原樣以 `/` 連接。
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
	/** 行為投影的 digest（18 §2.1、11 §7.2，D323、D339）。 */
	digest: string
	/**
	 * `complete`：`defineLifecycle()` 和 `verifyLifecycleAssertions` 都在預算內完成；`incomplete`：其中之一超過預算（有 `lifecycle.check_incomplete`）；
	 * `invalid`：內容本身不合法（只會出現在繞過服務的檔案）。只看這兩項檢查（D279 的條件 2 讀它）：整合層 lint 自己的上限（可達狀態、
	 * 轉換、member 路徑）用完時另外產生 `lifecycle.check_incomplete`，不改變 `status`。
	 */
	status: 'complete' | 'incomplete' | 'invalid'
	findings: readonly LifecycleFinding[]
	/** `verifyLifecycleAssertions` 的結果（`defineLifecycle()` 完成時才有）；FAIL 也列在 `findings`。`path` 是編譯結果裡的路徑。 */
	assertions?: LifecycleAssertionReport
}>

const CACHE_SIZE = 64

type Cached = { definition: LifecycleDefinition; assertions?: LifecycleAssertionReport }
const cache = new Map<string, Cached>()

/** 實際用的上限：呼叫端指定的，不然是目前生效的設定。 */
function effective(limits: LifecycleLimits | undefined): Required<LifecycleLimits> {
	const active = activeLifecycleLimits()
	return { define: limits?.define ?? active, assertions: limits?.assertions ?? active }
}

/**
 * 超過上限的訊息裡指出要調哪一個設定（D421）；呼叫端自己指定上限時（測試）不提。`governed`：用完的是這個設定管的上限
 * （工作量、快照、轉移）；深度和 macrostep 的上限不跟著設定走，不提。
 */
function settingHint(limits: LifecycleLimits | undefined, part: 'define' | 'assertions', governed: boolean): string {
	return limits?.[part] || !governed ? '' : `; the limit is ${LIFECYCLE_WORK_LIMIT_VARIABLE}, now ${activeLifecycleLimits().maxWork}`
}

function cached(config: unknown, limits: LifecycleLimits | undefined): Cached {
	const digest = lifecycleDigest(config)
	const used = effective(limits)
	const key = `${digest}\0${JSON.stringify(used)}`
	const hit = cache.get(key)
	if (hit) {
		// 最近用過的移到最後。
		cache.delete(key)
		cache.set(key, hit)
		return hit
	}
	const entry: Cached = { definition: defineLifecycle(config, { validation: used.define }) }
	cache.set(key, entry)
	while (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!)
	return entry
}

/** Config 裡的宣告數：最上層加上每一層 `defs` 裡的宣告（bedrock 連沒有用到的宣告也編譯）。 */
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
function defineFindings(compiled: CompiledLifecycle, definition: LifecycleDefinition, limits?: LifecycleLimits): LifecycleFinding[] {
	const root = rootPointer(compiled)
	const findings: LifecycleFinding[] = []
	for (const item of definition.diagnostics) {
		if (item.severity === 'error') findings.push({ code: 'lifecycle.model_invalid', path: compiled.locateDiagnostic(item).pointer, message: compiled.message(describe(item)), level: 'invalid' })
	}
	if (findings.length === 0 && !definition.valid) {
		const limit = definition.diagnostics.filter(item => item.severity === 'incomplete').map(item => item.message).join(' ') || 'a limit was reached'
		const declarations = declarationCount(compiled.config)
		if (definition.statistics.compiledModels < declarations)
			findings.push({ code: 'lifecycle.model_unverified', path: root, message: `The Lifecycle model check could not compile the model within its limits (${limit}; ${definition.statistics.compiledModels} of ${declarations} machines compiled), so whether it is valid was never checked; make it shallower or smaller (11 §7.2).`, level: 'invalid' })
		else
			findings.push({ code: 'lifecycle.check_incomplete', path: root, message: `The model compiled without errors, but exploring its reachable states did not finish within the check budget (${limit}${settingHint(limits, 'define', !/depth|macrostep/iu.test(limit))}); its behavior and assertions were not verified (11 §7.2, D241).`, level: 'advisory', kind: 'checkIncomplete' })
	}
	for (const item of definition.diagnostics) {
		// dead end 是未完成（D276）；其他 warning 比照決策表「到不了的規則」也是未完成〔推得：D276〕。
		if (item.severity === 'warning') findings.push({ code: 'lifecycle.define_warning', path: compiled.locateDiagnostic(item).pointer, message: compiled.message(describe(item)), level: 'advisory', kind: 'unfinished' })
	}
	return findings
}

function rootPointer(compiled: CompiledLifecycle): string {
	return compiled.locateConfigPath([]).pointer
}

/** 帶預算的 `defineLifecycle()`（快取），輸入是編譯好的 Config。檢視、重放和衍生路徑在它回傳的 genuine definition 上計算。 */
export function defineLifecycleModel(config: unknown, limits?: LifecycleLimits): LifecycleDefinition {
	return cached(config, limits).definition
}

/**
 * 寫入時拒絕的結果（11 §7.4：`defineLifecycle()` 的 error「擋寫入，和 schema 錯誤一樣」；11 §7.2：上限在編譯完成之前用完時也拒絕）。
 * 內容要先通過同一個資源的檢查（`validateLifecycleElements`）；編譯完成之後才超過預算的（`check_incomplete`）不在這裡，照 11 §7.2
 * 寫入照樣成功。
 */
export function lifecycleModelRefusals(data: unknown, limits?: LifecycleLimits): readonly Diagnostic[] {
	const model = lifecycleModelOf(data)
	if (!model) return validateLifecycleElements(data)
	return defineFindings(model.compiled, defineLifecycleModel(model.compiled.config, limits), limits).filter(item => item.level === 'invalid').map(item => ({ code: item.code, path: item.path, message: item.message }))
}

/**
 * FSM 沒有用到的事件（11 §7.2〔共識：D349〕，2026-12-18 D472 修訂）：未完成（D 級），比照 `define()` 的「沒有用到的宣告」，不擋寫入和 merge，G2 列建議。
 * 位置是存放的元素格式裡那個事件元素。
 */
function unusedEventFindings(data: unknown): readonly LifecycleFinding[] {
	return lifecycleUnusedEvents(data).map(item => ({ code: 'lifecycle.unused_event', path: item.path, message: `The FSM event ${item.event} is not used by any transition (a state's on) or signal filter (select.event); an FSM event exists only through them, so remove it or use it (D349, D472).`, level: 'advisory' as const, kind: 'unfinished' as const }))
}

/** 整合層 lint 的這幾種要看編譯結果的狀態外殼；外殼因為 member 路徑太多沒有寫時不列（見檔頭）。 */
const STATE_ENVELOPE_LINTS: ReadonlySet<string> = new Set(['lifecycle.state_wording_missing', 'lifecycle.single_outcome_step', 'lifecycle.interrupt_only_step'])

/**
 * 一份 Lifecycle 內容（存放的元素格式）的檢查結果（寫入之後的回應、讀取）：同一個資源的檢查（繞過服務的檔案才會不通過）、
 * `defineLifecycle()` 的 error 和 warning、`verifyLifecycleAssertions` 的 FAIL、「檢查沒有完成」，以及整合層的檢查（`defineLifecycle()` 沒有
 * 完成時只做不需要可達狀態的那幾項）。`status` 只看 `defineLifecycle()` 和 `verifyLifecycleAssertions`〔推得：D279〕。
 */
export function checkLifecycle(data: unknown, limits?: LifecycleLimits): LifecycleCheck {
	const digest = lifecycleElementsDigest(data ?? null)
	const model = lifecycleModelOf(data)
	if (!model) return { digest, status: 'invalid', findings: validateLifecycleElements(data).map(item => ({ ...item, level: 'invalid' as const })) }
	const { compiled } = model
	const entry = cached(compiled.config, limits)
	const findings = defineFindings(compiled, entry.definition, limits)
	if (findings.some(item => item.level === 'invalid')) return { digest, status: 'invalid', findings }
	findings.push(...unusedEventFindings(data))
	const lint = () => lintFindings(model, entry.definition)
	if (!entry.definition.valid) return { digest, status: 'incomplete', findings: [...findings, ...lint()] }
	entry.assertions ??= verifyLifecycleAssertions(entry.definition, { analysis: effective(limits).assertions })
	const assertions = entry.assertions
	const incomplete: LifecycleAssertionResult[] = []
	for (const result of assertions.results) {
		if (result.status === 'fail') {
			const location = compiled.locateConfigPath(result.path)
			const element = location.element === undefined ? undefined : assertionElement(model, location.element)
			// 必要 assertion 的 FAIL 是已知矛盾（D265），探索性的是資訊〔推得：D265、D277〕。
			findings.push({ code: 'lifecycle.assertion_failed', path: location.pointer, message: compiled.message(assertionFailure(result)), level: 'advisory', kind: element?.necessary === true ? 'knownContradiction' : 'information', ...(location.element === undefined ? {} : { assertion: location.element }) })
		}
		if (result.status === 'incomplete') incomplete.push(result)
	}
	if (incomplete.length > 0)
		findings.push({ code: 'lifecycle.check_incomplete', path: rootPointer(compiled), message: compiled.message(`The Lifecycle assertion check did not finish within the check budget: ${incomplete.length} assertion(s) not verified (${incomplete.slice(0, 5).map(result => `${assertionKey(result.path)}: ${result.status === 'incomplete' ? result.reason : ''}`).join('; ')}${incomplete.length > 5 ? '; …' : ''}${settingHint(limits, 'assertions', incomplete.some(result => result.status === 'incomplete' && result.reason !== 'depth' && result.reason !== 'macrostep'))}) (11 §7.2, D241).`), level: 'advisory', kind: 'checkIncomplete' })
	findings.push(...lint())
	return { digest, status: incomplete.length > 0 ? 'incomplete' : 'complete', findings, assertions }
}

/** 一個 assertion 元素的檢查結果。`unchecked`：`defineLifecycle()` 沒有完成或模型不合法，assertion 沒有檢查。 */
export type LifecycleAssertionStatus = Readonly<{ id: string; key: string; necessary: boolean; kind: LifecycleAssertionElement['kind']; title?: string; status: 'pass' | 'fail' | 'incomplete' | 'unchecked' }>

/**
 * 每個 assertion 元素的結果，對回元素（交接的 `lifecycles[].assertions`，18 §2.1：每個 assertion 標明必要或探索性，D265、D323）。依機器、
 * 元素 ID 排列。一個元素在編譯結果裡有好幾筆時取最差的（FAIL、沒有完成、PASS）。內容不合法時是空的。
 */
export function lifecycleAssertionStatuses(data: unknown, check: LifecycleCheck = checkLifecycle(data)): readonly LifecycleAssertionStatus[] {
	const model = lifecycleModelOf(data)
	if (!model) return []
	const rank = { fail: 3, incomplete: 2, pass: 1 } as const
	const worst = new Map<string, 'pass' | 'fail' | 'incomplete'>()
	for (const result of check.assertions?.results ?? []) {
		const id = model.compiled.locateConfigPath(result.path).element
		if (id === undefined) continue
		const known = worst.get(id)
		if (known === undefined || rank[result.status] > rank[known]) worst.set(id, result.status)
	}
	const statuses: LifecycleAssertionStatus[] = []
	for (const machine of Object.keys(model.doc.machines).sort()) {
		const assertions = model.doc.machines[machine]!.assertions ?? {}
		for (const id of Object.keys(assertions).sort()) {
			const element = assertions[id]!
			statuses.push({ id, key: element.key, necessary: element.necessary, kind: element.kind, ...(element.title === undefined ? {} : { title: element.title }), status: worst.get(id) ?? 'unchecked' })
		}
	}
	return statuses
}

export function assertionElement(model: LifecycleModel, id: string): LifecycleAssertionElement | undefined {
	for (const machine of Object.values(model.doc.machines)) {
		const found = machine.assertions?.[id]
		if (found) return found
	}
	return undefined
}

/** 整合層 lint 的結果對回元素（位置、訊息）。 */
function lintFindings(model: LifecycleModel, definition: LifecycleDefinition): readonly LifecycleFinding[] {
	const { compiled } = model
	return lintLifecycle(compiled.data, definition).findings
		.filter(item => !(compiled.statesTruncated && STATE_ENVELOPE_LINTS.has(item.code)))
		.map(item => ({ ...item, path: compiled.locateDataPointer(item.path).pointer, message: compiled.message(item.message) }))
}

function describe(item: LifecycleDiagnostic): string {
	const parts = [`Lifecycle ${item.code}: ${item.message}`]
	if (item.snapshot !== undefined) parts.push(`at ${JSON.stringify(item.snapshot)}`)
	if (item.counterexample) parts.push(`after events [${item.counterexample.events.join(', ')}]`)
	return parts.join(' ')
}

export function assertionFailure(result: LifecycleAssertionResult): string {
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
	/** 存放的元素格式。 */
	data: JsonObject
	check: LifecycleCheck
}>

/**
 * 讀一個 Lifecycle（包括已軟刪除的）和它的檢查結果；不存在時是 `undefined`。檔案讀不懂時照儲存引擎丟出 `PersistenceError`。
 */
export async function readLifecycle(source: SemanticSource, id: string, limits?: LifecycleLimits): Promise<LifecycleRead | undefined> {
	const stored = await source.collection(LIFECYCLE_RESOURCE_KIND).read(id)
	if (!stored) return undefined
	return { id: stored.id, revision: stored.revision, deleted: stored.deleted, data: stored.data, check: checkLifecycle(stored.data, limits) }
}

/**
 * 決策表條件引用 Lifecycle 時的 domain（P1-20 的 {@link LifecycleDomainResolver}；11 §8、21 §2 的兩層解析、D110）：
 * - Lifecycle 不存在 → `lifecycle_missing`。檔案讀不懂、或內容不合法（繞過服務改壞）也算：解析不到任何模型，是 D110 的資料損壞。
 * - member 路徑照 11 §7.2：根是 FSM 時不寫；根是合成時要寫，從根往下到 FSM 的 member ID 陣列。解析不到 → `member_missing`。
 * - domain 是那台 FSM 宣告的全部狀態的元素 ID（11 §8「那個 member 目前的全部狀態」，包括到不了的狀態），`label` 給訊息顯示狀態的 `key`。
 * - 已軟刪除的 Lifecycle 照樣解析（`deleted: true`，D110：merge 只警告）；member 不存在時也帶 `deleted`，檢查器把它和不存在的狀態都算成
 *   「已軟刪除」（11 §7.4 的表〔推得：D110〕）。
 * 同一個解析器裡每個 Lifecycle 只讀一次。
 */
/**
 * 決策表的 Lifecycle 欄的顯示名稱（11 §8「欄沒有自己的 `key`，顯示用來源的名稱」，實作細節）：member 的 `key` 路徑（`outer.inner`），根是 FSM 時是
 * 根機器的 `key`。
 */
export function lifecycleColumnDisplay(model: LifecycleModel, member: readonly string[] | undefined): string {
	return member === undefined || member.length === 0 ? model.doc.machines[model.doc.root]?.key ?? model.doc.root : model.displayMember(member)
}

export function lifecycleDomainResolver(source: SemanticSource): LifecycleDomainResolver {
	const seen = new Map<string, Promise<Readonly<{ deleted: boolean; model: LifecycleModel }> | undefined>>()
	const load = (id: string) => {
		let found = seen.get(id)
		if (!found) {
			found = (async () => {
				try {
					const stored = await source.collection(LIFECYCLE_RESOURCE_KIND).read(id)
					const model = stored ? lifecycleModelOf(stored.data) : undefined
					return stored && model ? { deleted: stored.deleted, model } : undefined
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
		const { model } = lifecycle
		const machine = model.memberMachine(ref.member)
		if (!machine.ok) return { status: 'member_missing', deleted: lifecycle.deleted, member: ref.member === undefined ? undefined : model.displayMember(ref.member) }
		return { status: 'found', deleted: lifecycle.deleted, states: model.statesOf(machine.machine), label: (state: string) => model.keyOf(state) ?? state, display: lifecycleColumnDisplay(model, ref.member), model }
	}
}
