import {
	findLifecycleStatesUnableToFinish,
	foldLifecycle,
	getLifecycleEnabledEventTable,
	getReachableStateCount,
	hasLifecycleStateChangingTransition,
	type LifecycleAnalysisIncomplete,
	type LifecycleAnalysisLimits,
	type LifecycleDefinition,
	type ValidLifecycleDefinition,
} from 'bedrock/lifecycle'

import { isRecord, jsonPointer, type Diagnostic, type JsonValue } from '../../domain/validation'
import { activeCheckLimits, activeLifecycleAnalysisLimits, LIFECYCLE_WORK_LIMIT_VARIABLE } from './check-limits'
import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { LIFECYCLE_MEMBER_PATH_SEPARATOR, LIFECYCLE_STATE_KEY_SEPARATOR, lifecycleMemberDeclarations, lifecycleNames, snapshotStateKeys, type LifecycleData, type LifecycleMemberDeclaration } from './lifecycle'

/**
 * Lifecycle 的整合層檢查和檢視（P1-19、F-05；11 §7.4、§7.5，D241、D260、D265、D276、D296、D325、D344）。需要可達狀態的通用分析在
 * `bedrock/lifecycle`（11 §7.4「搬進 `bedrock/lifecycle`」〔推得：D325〕）：空的狀態機用 `hasLifecycleStateChangingTransition`、只用一組
 * 事件到不了 final 用 `findLifecycleStatesUnableToFinish`、折疊用 `foldLifecycle`、可用事件表用 `getLifecycleEnabledEventTable`，共用
 * bedrock 的預算（{@link lifecycleAnalysisLimits}）。這裡留下 specdesk 的部分：選哪些事件、排除過渡步驟、fold 鏈的正規化（D301）、
 * 外殼的用語和旗標、診斷的訊息和種類、mermaid。`defineLifecycle()`、`verifyLifecycleAssertions` 在 `lifecycle-check.ts`，它把這裡的
 * 診斷接在後面。
 *
 * **檢查**（{@link lintLifecycle}；都是 D241 的建議性診斷，不擋寫入和 merge；`kind` 照 D276）：
 *
 * | 診斷碼 | 檢查 | 種類 | 依據 |
 * | --- | --- | --- | --- |
 * | `lifecycle.event_wording_missing` | 公開事件在外殼沒有 title 或發動者 | 未完成 | 11 §7.4〔推得：D276〕 |
 * | `lifecycle.state_wording_missing` | 狀態在外殼沒有敘述 | 未完成 | 11 §7.4〔推得：D276〕 |
 * | `lifecycle.single_outcome_step` | 過渡步驟只有一種結果 | 未完成 | 11 §7.4、D276、D300 |
 * | `lifecycle.interrupt_only_step` | 過渡步驟只有中斷事件離開，沒有一般的結果 | 未完成 | 11 §7.4〔推得：D276、D300〕 |
 * | `lifecycle.empty_state_machine` | 空的狀態機：沒有會改變狀態的轉換；不需要 Lifecycle，改寫成 Rule（或決策表） | 未完成 | 11 §7.4、D260、D276 |
 * | `lifecycle.user_cannot_finish` | 只用使用者能無條件發動的事件，有走不到 final 的可達狀態（只檢查有 final 的模型） | 資訊 | 11 §7.4、D296 |
 * | `lifecycle.fold_chain` | `fold.merge` 的鏈（a 併進 b、b 又併進 c）或循環，請作者改寫 | 未完成 | D301 |
 * | `lifecycle.fold_nondeterministic` | 折疊檢視裡同一個粗狀態、同一個事件到不同的粗狀態 | 資訊 | 11 §7.4、D276 |
 * | `lifecycle.check_incomplete` | 可達狀態、轉換或工作量超過整合層檢查的上限，或 FSM member 太多；不改變 `checkLifecycle` 的 `status`（只看 `defineLifecycle()` 和 `verifyLifecycleAssertions`，D279） | 檢查沒有完成 | 11 §7.2、D276 |
 * | `lifecycle.more_findings` | 同一種診斷超過 {@link LIFECYCLE_FINDING_LIST_LIMIT} 筆，其餘合成一筆 | 同那一種 | — |
 *
 * 各項的細節：
 * - **缺用語**：公開事件（合成的 `events`；單一 FSM 的轉換事件）要有 title 和發動者；每個 FSM member 宣告的每個狀態（合成是
 *   `<member 路徑>=<state>`，單一 FSM 是狀態名稱）要有敘述。看外殼和 Config 的結構，不需要 `defineLifecycle()` 完成。
 * - **過渡步驟只有一種結果**（11 §7.4「等於宣稱這一步不會失敗，要人確認」）：外殼標成過渡步驟（`transient: true`）的狀態，在宣告
 *   裡離開它的轉換（目標不是自己）只有一個事件時產生診斷。看宣告的轉換（和試作 `lib/lint.mjs` 相同），不需要 `defineLifecycle()` 完成。
 *   離開的事件各算一種結果，但中斷不算（D300）：外殼的公開事件標成 `interrupt: true`（任何一步都可能發生的中斷，例如崩潰、
 *   取消），送來那個 member 事件的公開事件全都是中斷時，那個事件不算結果。試作的紀錄 `out/a-07-final.lint.txt` 用
 *   `--ignore=crashed` 排除崩潰事件，fixture 改成把 `serviceCrashed` 標成中斷。
 * - **空的狀態機**（11 §7.4，訊息照 D260）：可達的轉換裡沒有一個改變狀態（和試作 `lib/trivial.mjs` 相同）；判斷是 bedrock 的
 *   `hasLifecycleStateChangingTransition`，「改寫成 Rule」的訊息和種類在這裡（11 §7.4〔推得：D344〕）。
 * - **只用使用者無條件事件到不了 final**（D296：只是資訊）：只檢查有 final 的模型（單一 FSM 有 `type: 'final'` 的狀態；合成有
 *   `finalMembers`）。可以自由走的事件是發動者為 `user`、而且不是條件事件的公開事件，由這裡選出來交給 bedrock 的
 *   `findLifecycleStatesUnableToFinish`（從可達的 final 狀態反向找，找不到的可達狀態就是走不到 final；自我迴圈不影響結果）。外殼沒寫
 *   發動者的事件不算使用者事件。過渡步驟（任何一個 member 在外殼標成過渡步驟的狀態）是服務做到一半的中途步驟，主體不會停在
 *   那裡，所以只列出不是過渡步驟的狀態，訊息另外寫出包括過渡步驟的總數（和試作 `lib/escape.mjs`、
 *   `out/a-variant-pre-D219.escape.txt` 相同）；沒有這種狀態時不產生診斷。
 * - **折疊**（11 §7.5「依 `fold` 算出的抽象圖」）：外殼有 `fold` 時，merge 的鏈先照鏈走到最後的粗狀態（D301 的正規化留在 specdesk，
 *   11 §7.4〔推得：D343、D344〕），另外產生 `fold_chain`，鏈形成循環時沒有折疊檢視、也不檢查非決定性；平坦的對應交給 bedrock 的
 *   `foldLifecycle`，把每個可達的轉換投影到 `fold.member`（單一 FSM 是根的狀態），細狀態換成粗狀態。非決定性照 11 §7.4 的字面：
 *   同一個粗狀態、同一個事件，折疊後到的粗狀態不只一個；留在原來的粗狀態也算一個（試作 `lib/fold.mjs` 畫圖時略過自我迴圈，所以
 *   沒有算它）。
 *
 * **檢視**（{@link lifecycleViews}；11 §7.5「每個 member 一張狀態圖；依 `fold` 算出的抽象圖；可用事件表」；24 §1 讀取工具的檢視）：
 * 都從模型計算，不另外存。
 * - `diagrams`：每個 FSM member 宣告的狀態、初始狀態、final 和宣告的轉換（member 內部的事件），附上 mermaid `stateDiagram-v2`。
 * - `folded`：折疊後的粗狀態、邊（同一對粗狀態的事件合在一起，包括自我迴圈）、非決定性，附上 mermaid（不畫自我迴圈）。
 * - `enabled`：每個可達狀態（狀態 key）可以發生哪些公開事件、會到哪個狀態；沒列的事件就是不能發生。
 *
 * **上限**（11 §7.2「整合層檢查都帶上限」）：預算只有 bedrock 一套（11 §7.4〔推得：D325〕），數值見 {@link lifecycleAnalysisLimits}：
 * 照平台設定 `SPECDESK_LIFECYCLE_WORK_LIMIT` 按固定比例跟著走（D427），預設之下可達狀態最多 2 萬個（bedrock 先比可達狀態數，不列舉）、
 * 可達轉換最多 10 萬條，另外有工作量的上限。超過時不做需要可達狀態的檢查，產生 `lifecycle.check_incomplete`，檢視回報 `unavailable`。幾種分析在同一個 definition、
 * 同樣的上限上共用 bedrock 列舉一次的可達圖（bedrock 依 definition 快取，definition 本身依 digest 快取在 `lifecycle-check.ts`），所以
 * 一起完成或一起沒有完成。FSM member 最多列 {@link LIFECYCLE_MAX_MEMBER_PATHS} 個。可用事件表最多回傳
 * {@link LIFECYCLE_ENABLED_MAX_ROWS} 列（回應大小，24 §1；截斷是這裡的事，bedrock 回傳整張表）。
 */

/**
 * 整合層檢查交給 bedrock 分析的上限（11 §7.2）：目前生效的設定換算出來的（`check-limits.ts` 的 `lifecycleAnalysisLimitsFor`，D427）。
 * 以下是預設值（工作量 20,000,000、可達狀態 20,000、可達轉換 100,000，D427 之前的固定值）的依據：可達狀態和轉換和 D421 之前
 * `defineLifecycle()` 的 `maxSnapshots`、`maxTransitions` 同一個量級（F-05 之前 specdesk 自己列舉時的上限）。工作量是 bedrock 的計數，F-05 之前沒有這個上限，所以要大到讓狀態和轉換的上限
 * 先起作用：列舉可達圖要重新求值每一條轉換，試作最大的模型（cross，372 個狀態、1193 條轉換）用了約 9.6 萬；分解計算的寬模型一條轉換
 * 要幾十單位，13 個互不相干的開關（8,192 個狀態、106,496 條轉換）全部列出要約 590 萬、開發機上約 0.8 秒。用完 2000 萬要多久和
 * 模型的寬度有關：快照的 member 越多，每一單位工作量背後的快照比對越貴。F-05 review 在開發機上量到，11 個獨立開關加 100 個共用開關約
 * 2.4 秒，10 個加 3000 個約 5.2 秒，CI 可能更慢。這個上限擋住 member 很多、一條轉換很貴的模型；F-05 之前這種模型照樣列舉，時間沒有上限。
 */
export function lifecycleAnalysisLimits(): Readonly<LifecycleAnalysisLimits> {
	return activeLifecycleAnalysisLimits()
}
/** 交給 bedrock 分析的選項（照目前生效的設定）。 */
const analysisOptions = () => ({ analysis: lifecycleAnalysisLimits() })
/** 缺用語、過渡步驟、狀態圖最多看幾個 FSM member 路徑。 */
export const LIFECYCLE_MAX_MEMBER_PATHS = 1_000
/** 同一種診斷最多列幾筆，其餘合成一筆 `lifecycle.more_findings`。 */
export const LIFECYCLE_FINDING_LIST_LIMIT = 50
/** `user_cannot_finish` 的訊息最多列幾個狀態。 */
const STUCK_LIST_LIMIT = 12
/** 可用事件表最多回傳幾列。 */
export const LIFECYCLE_ENABLED_MAX_ROWS = 1_000

export type LifecycleLintFinding = Diagnostic & Readonly<{ level: 'advisory'; kind: DiagnosticKind }>

// ---- 可達的圖 ----

/**
 * 超過上限的訊息裡指出這些上限跟著哪一個設定走（D421、D427）；深度和 macrostep 的上限不跟著設定走，不提。
 */
const SETTING_HINT = () => `; these limits follow ${LIFECYCLE_WORK_LIMIT_VARIABLE}, now ${activeCheckLimits().lifecycleWork}`

/** bedrock 的分析沒有在上限內完成時，給訊息用的說明（可達狀態數、轉換數或工作量）。 */
function incompleteReason(definition: ValidLifecycleDefinition, result: LifecycleAnalysisIncomplete): string {
	switch (result.reason) {
		case 'snapshots':
			return `the model has ${getReachableStateCount(definition)} reachable states, more than the ${lifecycleAnalysisLimits().maxSnapshots} the integration checks examine${SETTING_HINT()}`
		case 'transitions':
			return `the model has more than ${lifecycleAnalysisLimits().maxTransitions} reachable transitions, the most the integration checks examine${SETTING_HINT()}`
		default:
			return `listing its reachable transitions used up the integration checks' work budget of ${lifecycleAnalysisLimits().maxWork} (${result.reason})${result.reason === 'work' ? SETTING_HINT() : ''}`
	}
}

// ---- 檢查 ----

export type SingleOutcomeStep = Readonly<{ key: string; path: string; event: string; target: string }>
/** 只有中斷事件離開的過渡步驟：`events` 是那些中斷（member 的事件名稱）。 */
export type InterruptOnlyStep = Readonly<{ key: string; path: string; events: readonly string[] }>
export type UserCannotFinish = Readonly<{ reachable: number; stuck: number; stable: readonly (readonly string[])[] }>
export type FoldNondeterminism = Readonly<{ source: string; event: string; targets: readonly string[] }>

export type LifecycleLint = Readonly<{
	findings: readonly LifecycleLintFinding[]
	/** 過渡步驟只有一種結果（`single_outcome_step` 的內容）。 */
	singleOutcome: readonly SingleOutcomeStep[]
	/** 只有中斷、沒有一般結果的過渡步驟（`interrupt_only_step` 的內容）。 */
	interruptOnly: readonly InterruptOnlyStep[]
	/** 只用使用者無條件事件到不了 final：只有在有 final、可達的圖在上限內時才有（`stable` 是空的時候沒有診斷）。 */
	userCannotFinish?: UserCannotFinish
	/** 空的狀態機：可達的圖在上限內時才有。 */
	empty?: boolean
	/** 折疊的非決定性：外殼有 `fold`、可達的圖在上限內時才有。 */
	nondeterministic?: readonly FoldNondeterminism[]
}>

/**
 * 一份 Lifecycle 的整合層檢查（純函式）。`data` 是編譯結果的 `data`（`lifecycle-compile.ts`，F-04b 之後名稱是編譯名稱，結果由
 * `lifecycle-check.ts` 對回元素）；`definition` 是 `defineLifecycleModel` 的結果，
 * 沒有完成（`valid: false`）時只做不需要可達狀態的檢查（缺用語、過渡步驟），`defineLifecycle()` 的「檢查沒有完成」由 `lifecycle-check.ts` 報。
 */
export function lintLifecycle(data: LifecycleData, definition: LifecycleDefinition): LifecycleLint {
	const findings: LifecycleLintFinding[] = []
	const model = data.model
	const fsm = model.kind === 'fsm'
	const { members, truncated } = lifecycleMemberDeclarations(model, LIFECYCLE_MAX_MEMBER_PATHS)
	if (truncated)
		findings.push({ level: 'advisory', kind: 'checkIncomplete', code: 'lifecycle.check_incomplete', path: '/model', message: `The model has more than ${LIFECYCLE_MAX_MEMBER_PATHS} FSM member paths; the wording and transient step checks looked at the first ${LIFECYCLE_MAX_MEMBER_PATHS} only (11 §7.2).` })

	// 缺用語（11 §7.4〔推得：D276〕）。
	const eventItems: LifecycleLintFinding[] = []
	for (const event of lifecycleNames(model).events) {
		const entry = data.events?.[event]
		const missing = [...(entry?.title === undefined ? ['title'] : []), ...(entry?.initiator === undefined ? ['initiator'] : [])]
		if (missing.length > 0)
			eventItems.push({ level: 'advisory', kind: 'unfinished', code: 'lifecycle.event_wording_missing', path: jsonPointer('/events', event), message: `The public event ${event} has no ${missing.join(' or ')}: it needs the title used as Gherkin wording and the initiator (user, service or environment) (11 §7.2, §7.4).` })
	}
	listed(findings, eventItems)
	const stateItems: LifecycleLintFinding[] = []
	for (const member of members) {
		for (const state of stateNames(member)) {
			const key = stateKey(member, state)
			if (data.states?.[key]?.narrative === undefined)
				stateItems.push({ level: 'advisory', kind: 'unfinished', code: 'lifecycle.state_wording_missing', path: jsonPointer('/states', key), message: `The state ${key} has no narrative: the narrative is the Given or Then wording of derived Scenarios (11 §7.2, §7.4, §7.5).` })
		}
	}
	listed(findings, stateItems)

	// 過渡步驟只有一種結果（11 §7.4、D276）；只有中斷、沒有一般結果的過渡步驟也算未完成〔推得：D276、D300〕。
	const { singleOutcome, interruptOnly } = transientSteps(data, members)
	listed(findings, singleOutcome.map(step => ({ level: 'advisory', kind: 'unfinished', code: 'lifecycle.single_outcome_step', path: step.path, message: `The transient step ${step.key} has only one outcome: it is left only on ${step.event} (to ${step.target}), which claims this step never fails; confirm that, or model its other outcomes (11 §7.4).` })))
	listed(findings, interruptOnly.map(step => ({ level: 'advisory', kind: 'unfinished', code: 'lifecycle.interrupt_only_step', path: step.path, message: `The transient step ${step.key} is left only by interrupt events (${step.events.join(', ')}), so it has no outcome of its own; model how the step finishes (11 §7.4, D300).` })))

	// fold.merge 的鏈（D301）：折疊檢視照鏈走到最後的粗狀態，診斷請作者改寫；有循環時沒有折疊檢視。
	const fold = foldMerge(data)
	listed(findings, fold.chains.map(chain => ({ level: 'advisory', kind: 'unfinished', code: 'lifecycle.fold_chain', path: jsonPointer('/fold/merge', chain.fine), message: chain.cycle
		? `fold.merge folds ${chain.fine} into ${chain.via[1]}, and following the merges (${chain.via.join(' → ')}) runs into a cycle, so there is no folded view; fold each fine state straight into a coarse state that stays (11 §7.2, D301).`
		: `fold.merge folds ${chain.fine} into ${chain.via[1]}, which is itself folded (${chain.via.join(' → ')}); the folded view follows the chain to ${chain.via.at(-1)}, but write ${chain.fine}: ${chain.via.at(-1)} directly (11 §7.2, D301).` })))

	const base = { singleOutcome, interruptOnly }
	if (!definition.valid) return { findings, ...base }
	// 三種分析共用 bedrock 列舉一次的可達圖，所以一起完成或一起沒有完成（見檔頭「上限」）。
	const changing = hasLifecycleStateChangingTransition(definition, analysisOptions())
	const finish = hasFinal(model) ? findLifecycleStatesUnableToFinish(definition, { events: freeEvents(data) }, analysisOptions()) : undefined
	const folded = data.fold !== undefined && fold.resolved ? foldLifecycle(definition, foldSpec(data, fold.resolved), analysisOptions()) : undefined
	const stopped = [changing, finish, folded].find(result => result?.status === 'incomplete') as LifecycleAnalysisIncomplete | undefined
	if (stopped || changing.status === 'incomplete') {
		findings.push({ level: 'advisory', kind: 'checkIncomplete', code: 'lifecycle.check_incomplete', path: '/model', message: `The integration checks over reachable states (empty state machine, events a user can raise, folded view) did not run: ${incompleteReason(definition, stopped!)} (11 §7.2, §7.4).` })
		return { findings, ...base }
	}

	// 空的狀態機（11 §7.4，訊息照 D260）。
	const empty = !changing.found
	if (empty)
		findings.push({ level: 'advisory', kind: 'unfinished', code: 'lifecycle.empty_state_machine', path: '/model', message: 'No reachable transition changes the state: this is an empty state machine. It does not need a Lifecycle; write it as Rules (or a decision table) instead (11 §7.4, D260).' })

	// 只用使用者無條件事件到不了 final（D296：只是資訊）。
	let userCannotFinish: UserCannotFinish | undefined
	if (finish?.status === 'complete') {
		userCannotFinish = unableToFinish(data, fsm, Number(getReachableStateCount(definition)), finish.states)
		if (userCannotFinish.stable.length > 0) {
			const shown = userCannotFinish.stable.slice(0, STUCK_LIST_LIMIT).map(keys => `[${keys.join(' ')}]`).join(', ')
			const more = userCannotFinish.stable.length > STUCK_LIST_LIMIT ? `, and ${userCannotFinish.stable.length - STUCK_LIST_LIMIT} more` : ''
			findings.push({ level: 'advisory', kind: 'information', code: 'lifecycle.user_cannot_finish', path: '/model', message: `Using only events a user can raise unconditionally (initiator user, not a condition event), ${userCannotFinish.stable.length} reachable state(s) that are not transient steps cannot reach a final state (${userCannotFinish.stuck} of ${userCannotFinish.reachable} reachable states counting transient steps): ${shown}${more}. Many models reach final only through service, environment or condition events, so this is information only (11 §7.4, D296).` })
		}
	}

	// 折疊的非決定性（11 §7.4；D276：只是資訊）。
	let nondeterministic: readonly FoldNondeterminism[] | undefined
	if (folded?.status === 'complete') {
		nondeterministic = folded.nondeterministic
		listed(findings, nondeterministic.map(item => ({ level: 'advisory', kind: 'information', code: 'lifecycle.fold_nondeterministic', path: '/fold', message: `In the folded view${data.fold?.member === undefined ? '' : ` on ${data.fold.member}`}, the event ${item.event} from the coarse state ${item.source} leads to different coarse states (${item.targets.join(', ')}); the abstract view cannot tell them apart, so the difference needs its own coarse state or event (11 §7.4).` })))
	}
	return { findings, ...base, empty, ...(userCannotFinish ? { userCannotFinish } : {}), ...(nondeterministic ? { nondeterministic } : {}) }
}

/** 同一種診斷超過 {@link LIFECYCLE_FINDING_LIST_LIMIT} 筆時，其餘合成一筆。 */
function listed(findings: LifecycleLintFinding[], items: readonly LifecycleLintFinding[]): void {
	findings.push(...items.slice(0, LIFECYCLE_FINDING_LIST_LIMIT))
	if (items.length > LIFECYCLE_FINDING_LIST_LIMIT) {
		const first = items[0]!
		findings.push({ level: 'advisory', kind: first.kind, code: 'lifecycle.more_findings', path: '/model', message: `${items.length - LIFECYCLE_FINDING_LIST_LIMIT} more ${first.code} findings are not listed.` })
	}
}

function stateNames(member: LifecycleMemberDeclaration): readonly string[] {
	return isRecord(member.declaration.states) ? Object.keys(member.declaration.states) : []
}

function stateKey(member: LifecycleMemberDeclaration, state: string): string {
	return member.member === undefined ? state : `${member.member}${LIFECYCLE_STATE_KEY_SEPARATOR}${state}`
}

/**
 * 外殼標成過渡步驟的狀態，看宣告裡離開它（目標不是自己）的事件：不算中斷（D300）的只有一個時是「只有一種結果」；有離開的事件、
 * 但全部是中斷時是「只有中斷」〔推得：D276、D300〕。都沒有離開的事件時不在這裡（dead end 由 `defineLifecycle()` 報）。
 */
export function transientSteps(data: LifecycleData, members: readonly LifecycleMemberDeclaration[]): Readonly<{ singleOutcome: readonly SingleOutcomeStep[]; interruptOnly: readonly InterruptOnlyStep[] }> {
	const singleOutcome: SingleOutcomeStep[] = []
	const interruptOnly: InterruptOnlyStep[] = []
	for (const member of members) {
		const states = isRecord(member.declaration.states) ? member.declaration.states : {}
		for (const [state, value] of Object.entries(states)) {
			const key = stateKey(member, state)
			if (data.states?.[key]?.transient !== true || !isRecord(value) || value.type === 'final') continue
			const path = jsonPointer(jsonPointer(member.pointer, 'states'), state)
			const leaving = Object.entries(isRecord(value.on) ? value.on : {}).filter(([, target]) => target !== state)
			const exits = leaving.filter(([event]) => !interrupt(data, member, event))
			if (exits.length === 1) singleOutcome.push({ key, path, event: exits[0]![0], target: String(exits[0]![1]) })
			else if (exits.length === 0 && leaving.length > 0) interruptOnly.push({ key, path, events: leaving.map(([event]) => event) })
		}
	}
	return { singleOutcome, interruptOnly }
}

/**
 * member 的事件是不是中斷（D300）：送來它的公開事件至少一個，而且每一個在外殼都標成 `interrupt: true`。只由 signal 觸發的事件
 * 沒有公開事件送來，算一種結果。
 */
function interrupt(data: LifecycleData, member: LifecycleMemberDeclaration, event: string): boolean {
	const origins = member.origins.get(event)
	return origins !== undefined && origins.size > 0 && [...origins].every(origin => data.events?.[origin]?.interrupt === true)
}

/** 有 final 的模型（11 §7.4「只檢查有 final 狀態的模型」）：單一 FSM 有 final 狀態；合成有 `finalMembers`。 */
function hasFinal(model: Record<string, unknown>): boolean {
	if (model.kind === 'composition') return Array.isArray(model.finalMembers) && model.finalMembers.length > 0
	return Object.values(isRecord(model.states) ? model.states : {}).some(state => isRecord(state) && state.type === 'final')
}

/** 可以自由走的事件（D296）：發動者是 `user`、而且不是條件事件的公開事件。外殼沒寫發動者的事件不算。 */
function freeEvents(data: LifecycleData): string[] {
	return [...lifecycleNames(data.model).events].filter(event => data.events?.[event]?.initiator === 'user' && data.events[event]!.condition !== true)
}

/**
 * bedrock 找到的走不到 final 的可達狀態（`stuck`，依可達狀態的順序）換成狀態 key；過渡步驟（任何一個 member 在外殼標成過渡步驟的
 * 狀態）不列進 `stable`。
 */
function unableToFinish(data: LifecycleData, fsm: boolean, reachable: number, stuck: readonly unknown[]): UserCannotFinish {
	const keys = stuck.map(snapshot => snapshotStateKeys(snapshot, fsm))
	const stable = keys.filter(state => !state.some(key => data.states?.[key]?.transient === true))
	return { reachable, stuck: keys.length, stable }
}

// ---- 折疊 ----

type FoldEdge = Readonly<{ source: string; target: string; events: readonly string[] }>

/** `fold.merge` 的一條鏈（D301）：`via` 從細狀態沿著 merge 走到的狀態；`cycle` 時最後一個是重複出現的狀態。 */
export type FoldChain = Readonly<{ fine: string; via: readonly string[]; cycle: boolean }>

/**
 * `fold.merge` 照鏈走到底（D301）：a 併進 b、b 又併進 c 時，a 的粗狀態是 c，並列出這條鏈。鏈形成循環時 `resolved` 是
 * `undefined`，沒有折疊檢視。
 */
export function foldMerge(data: LifecycleData): Readonly<{ resolved?: ReadonlyMap<string, string>; chains: readonly FoldChain[] }> {
	const merge = data.fold?.merge ?? {}
	const resolved = new Map<string, string>()
	const chains: FoldChain[] = []
	let cyclic = false
	for (const [fine, coarse] of Object.entries(merge)) {
		const via = [fine, coarse]
		const seen = new Set(via)
		let current = coarse
		let cycle = false
		while (Object.hasOwn(merge, current)) {
			current = merge[current]!
			via.push(current)
			if (seen.has(current)) {
				cycle = true
				break
			}
			seen.add(current)
		}
		if (via.length > 2) chains.push({ fine, via, cycle })
		cyclic ||= cycle
		resolved.set(fine, current)
	}
	return { ...(cyclic ? {} : { resolved }), chains }
}

/** 交給 bedrock 的折疊：`fold.member`（`.` 連接的 member 路徑）拆成 member 陣列，merge 是正規化之後的平坦對應。 */
function foldSpec(data: LifecycleData, resolved: ReadonlyMap<string, string>): Readonly<{ member?: readonly string[]; merge: Readonly<Record<string, string>> }> {
	const member = data.fold?.member
	return { ...(member === undefined ? {} : { member: member.split(LIFECYCLE_MEMBER_PATH_SEPARATOR) }), merge: Object.fromEntries(resolved) }
}

// ---- 檢視 ----

/** 讀取工具的檢視（24 §1）；`config` 是以 `key` 為名稱編譯的 Config（D337：只給人看），由 `reads.ts` 算，這裡不算。 */
export const LIFECYCLE_VIEW_NAMES = Object.freeze(['diagrams', 'folded', 'enabled', 'config'] as const)
export type LifecycleViewName = typeof LIFECYCLE_VIEW_NAMES[number]

/** 檢視算不出來：`budget` 超過上限，`invalid` 模型無效，`fold_cycle` 是 `fold.merge` 的鏈形成循環（D301，只有折疊檢視）。 */
export type Unavailable = Readonly<{ status: 'unavailable'; reason: 'budget' | 'invalid' | 'fold_cycle'; message: string }>

export type MemberDiagram = Readonly<{
	/** member 路徑；單一 FSM 是 `undefined`。 */
	member?: string
	initial: string
	/** 宣告的狀態：`title`（D437）和 `narrative` 是狀態元素上的說明，沒有寫時不出現。 */
	states: readonly Readonly<{ name: string; key: string; final: boolean; title?: string; narrative?: string }>[]
	/**
	 * 宣告的轉換（member 內部的事件名稱），依宣告的順序。`titles` 是送來這個事件的公開事件給人看的名稱（外殼的 title，沒有時是公開事件的名稱），
	 * 閱讀模式的圖寫它（D435 (5)）；沒有任何公開事件送來（只由 signal 觸發）、或就是事件名稱本身時不出現。
	 */
	transitions: readonly Readonly<{ source: string; event: string; target: string; titles?: readonly string[] }>[]
	mermaid: string
}>

export type FoldedView = Readonly<{
	status: 'complete'
	member?: string
	merge: Readonly<Record<string, string>>
	initial: string
	states: readonly string[]
	/** 同一對粗狀態之間的公開事件；包括自我迴圈（`source` 等於 `target`）。 */
	edges: readonly FoldEdge[]
	nondeterministic: readonly FoldNondeterminism[]
	mermaid: string
}> | Unavailable

export type EnabledEventsTable = Readonly<{
	status: 'complete' | 'truncated'
	/** 全部的公開事件；一列沒有列出的事件在那個狀態不能發生。 */
	events: readonly string[]
	/** 可達狀態的總數；`truncated` 時只回傳前 {@link LIFECYCLE_ENABLED_MAX_ROWS} 列（依 bedrock 列舉可達狀態的順序，第一列是初始狀態）。 */
	total: number
	rows: readonly Readonly<{ state: readonly string[]; final: boolean; transitions: readonly Readonly<{ event: string; target: readonly string[] }>[] }>[]
}> | Unavailable

export type LifecycleViews = Readonly<{
	diagrams?: Readonly<{ members: readonly MemberDiagram[]; truncated: boolean }>
	/** 外殼沒有 `fold` 時是 `null`。 */
	folded?: FoldedView | null
	enabled?: EnabledEventsTable
	/** 以 `key` 為名稱編譯的 Config（D337，`reads.ts`）。 */
	config?: JsonValue
}>

/** 一份 Lifecycle 的檢視（11 §7.5）。`data` 是編譯結果的 `data`；`definition` 是 `defineLifecycleModel` 的結果。名稱是編譯名稱，給人看之前要換成 `key`（`reads.ts`）。 */
export function lifecycleViews(data: LifecycleData, definition: LifecycleDefinition, which: readonly LifecycleViewName[]): LifecycleViews {
	const wanted = new Set(which)
	/** 模型沒有完成檢查時的 `unavailable`；完成時是 genuine 的 definition。 */
	const checked = (): ValidLifecycleDefinition | Unavailable => {
		if (definition.valid) return definition
		const invalid = definition.diagnostics.some(item => item.severity === 'error')
		return { status: 'unavailable', reason: invalid ? 'invalid' : 'budget', message: invalid ? 'The model is not valid (11 §7.4).' : 'The Lifecycle model check did not finish within the check budget, so the reachable states are unknown (11 §7.2).' }
	}
	return {
		...(wanted.has('diagrams') ? { diagrams: memberDiagrams(data) } : {}),
		...(wanted.has('folded') ? { folded: foldedView(data, checked) } : {}),
		...(wanted.has('enabled') ? { enabled: enabledTable(data, checked) } : {}),
	}
}

function memberDiagrams(data: LifecycleData): Readonly<{ members: readonly MemberDiagram[]; truncated: boolean }> {
	const { members, truncated } = lifecycleMemberDeclarations(data.model, LIFECYCLE_MAX_MEMBER_PATHS)
	return {
		truncated,
		members: members.map((member) => {
			const states = isRecord(member.declaration.states) ? member.declaration.states : {}
			const transitions = Object.entries(states).flatMap(([source, value]) => Object.entries(isRecord(value) && isRecord(value.on) ? value.on : {}).map(([event, target]) => ({ source, event, target: String(target) })))
			const titled = transitions.map((transition) => {
				const titles = [...(member.origins.get(transition.event) ?? [])].map(name => data.events?.[name]?.title ?? name)
				// 和事件名稱一樣（單一 FSM 沒有 title 的事件）時不另外寫。
				return titles.length === 0 || (titles.length === 1 && titles[0] === transition.event) ? transition : { ...transition, titles }
			})
			const finals = Object.entries(states).filter(([, value]) => isRecord(value) && value.type === 'final').map(([name]) => name)
			const initial = String(member.declaration.initial)
			return {
				...(member.member === undefined ? {} : { member: member.member }),
				initial,
				states: Object.entries(states).map(([name, value]) => {
					const key = stateKey(member, name)
					const wording = data.states?.[key]
					return { name, key, final: isRecord(value) && value.type === 'final', ...(wording?.title === undefined ? {} : { title: wording.title }), ...(wording?.narrative === undefined ? {} : { narrative: wording.narrative }) }
				}),
				transitions: titled,
				mermaid: mermaid(initial, transitions, finals, true),
			}
		}),
	}
}

/** bedrock 的分析沒有在上限內完成：檢視回報 `unavailable`。 */
function unlisted(definition: ValidLifecycleDefinition, result: LifecycleAnalysisIncomplete): Unavailable {
	return { status: 'unavailable', reason: 'budget', message: `The reachable states were not listed: ${incompleteReason(definition, result)} (11 §7.2).` }
}

function foldedView(data: LifecycleData, checked: () => ValidLifecycleDefinition | Unavailable): FoldedView | null {
	if (data.fold === undefined) return null
	const { resolved } = foldMerge(data)
	if (!resolved) return { status: 'unavailable', reason: 'fold_cycle', message: 'fold.merge folds states into each other in a cycle, so there is no folded view (11 §7.2, D301).' }
	const definition = checked()
	if ('status' in definition) return definition
	const folded = foldLifecycle(definition, foldSpec(data, resolved), analysisOptions())
	if (folded.status === 'incomplete') return unlisted(definition, folded)
	const edges = folded.edges.flatMap(edge => edge.events.map(event => ({ source: edge.source, event, target: edge.target })))
	return {
		status: 'complete',
		...(data.fold.member === undefined ? {} : { member: data.fold.member }),
		merge: data.fold.merge ?? {},
		initial: folded.initial,
		states: folded.states,
		edges: folded.edges,
		nondeterministic: folded.nondeterministic,
		mermaid: mermaid(folded.initial, edges, folded.finals, false),
	}
}

function enabledTable(data: LifecycleData, checked: () => ValidLifecycleDefinition | Unavailable): EnabledEventsTable {
	const definition = checked()
	if ('status' in definition) return definition
	const table = getLifecycleEnabledEventTable(definition, analysisOptions())
	if (table.status === 'incomplete') return unlisted(definition, table)
	const fsm = data.model.kind === 'fsm'
	// 同一個快照的狀態 key 共用同一個陣列（列和目標），記憶體和可達狀態數成正比。
	const keys = new Map<unknown, readonly string[]>()
	const keyOf = (snapshot: unknown) => {
		let found = keys.get(snapshot)
		if (!found) keys.set(snapshot, found = snapshotStateKeys(snapshot, fsm))
		return found
	}
	const rows = table.rows.slice(0, LIFECYCLE_ENABLED_MAX_ROWS).map(row => ({
		state: keyOf(row.snapshot),
		final: row.final,
		transitions: row.transitions.map(item => ({ event: item.event, target: keyOf(item.target) })).sort((left, right) => compareCodeUnits(left.event, right.event)),
	}))
	return { status: table.rows.length > LIFECYCLE_ENABLED_MAX_ROWS ? 'truncated' : 'complete', events: [...lifecycleNames(data.model).events].sort(compareCodeUnits), total: table.rows.length, rows }
}

/** mermaid `stateDiagram-v2`：同一對狀態的事件合成一條邊；`selfLoops: false` 時不畫自我迴圈。 */
function mermaid(initial: string, transitions: readonly Readonly<{ source: string; event: string; target: string }>[], finals: readonly string[], selfLoops: boolean): string {
	const lines = ['stateDiagram-v2', `  [*] --> ${initial}`]
	const grouped = new Map<string, { source: string; target: string; events: string[] }>()
	for (const transition of transitions) {
		if (!selfLoops && transition.source === transition.target) continue
		const key = `${transition.source}\n${transition.target}`
		if (!grouped.has(key)) grouped.set(key, { source: transition.source, target: transition.target, events: [] })
		grouped.get(key)!.events.push(transition.event)
	}
	for (const edge of grouped.values()) lines.push(`  ${edge.source} --> ${edge.target}: ${edge.events.join(' / ')}`)
	for (const final of finals) lines.push(`  ${final} --> [*]`)
	return lines.join('\n')
}

function compareCodeUnits(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0
}
