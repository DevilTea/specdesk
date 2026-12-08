import { getReachableStateCount, getReachableStates, getReachableTransitions, isFinalState, type LifecycleDefinition, type ValidLifecycleDefinition } from 'bedrock/lifecycle'

import { isRecord, jsonPointer, type Diagnostic, type JsonValue } from '../../domain/validation'
import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { LIFECYCLE_STATE_KEY_SEPARATOR, lifecycleMemberDeclarations, lifecycleNames, snapshotStateKeys, type LifecycleData, type LifecycleMemberDeclaration } from './lifecycle'

/**
 * Lifecycle 的整合層檢查和檢視（P1-19；11 §7.4、§7.5，D234、D241、D260、D265、D276、D296）。merifold 沒有的分析由 specdesk 用
 * merifold 的公開 API 做（D234）：可達狀態和轉換用 `getReachableStates`、`getReachableTransitions`、`isFinalState`，不另外探索模型。
 * merifold 自己的檢查（`defineLifecycle()`、`verifyLifecycleAssertions`）在 `lifecycle-check.ts`，它把這裡的診斷接在後面。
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
 * | `lifecycle.check_incomplete` | 可達狀態或轉換超過整合層檢查的上限，或 FSM member 太多；不改變 `checkLifecycle` 的 `status`（只看 `defineLifecycle()` 和 `verifyLifecycleAssertions`，D279） | 檢查沒有完成 | 11 §7.2、D276 |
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
 * - **空的狀態機**（11 §7.4，訊息照 D260）：可達的轉換裡沒有一個改變狀態（和試作 `lib/trivial.mjs` 相同）。
 * - **只用使用者無條件事件到不了 final**（D296：只是資訊）：只檢查有 final 的模型（單一 FSM 有 `type: 'final'` 的狀態；合成有
 *   `finalMembers`）。可以自由走的轉換是發動者為 `user`、而且不是條件事件的公開事件，並且改變狀態；從可達的 final 狀態反向找，
 *   找不到的可達狀態就是走不到 final。外殼沒寫發動者的事件不算使用者事件。過渡步驟（任何一個 member 在外殼標成過渡步驟的狀態）
 *   是服務做到一半的中途步驟，主體不會停在那裡，所以只列出不是過渡步驟的狀態，訊息另外寫出包括過渡步驟的總數（和試作
 *   `lib/escape.mjs`、`out/a-variant-pre-D219.escape.txt` 相同）；沒有這種狀態時不產生診斷。
 * - **折疊**（11 §7.5「依 `fold` 算出的抽象圖」）：外殼有 `fold` 時，把每個可達的轉換投影到 `fold.member`（單一 FSM 是根的狀態），
 *   細狀態依 `fold.merge` 換成粗狀態；merge 的鏈照鏈走到最後的粗狀態，另外產生 `fold_chain`，鏈形成循環時沒有折疊檢視、也不檢查
 *   非決定性（D301）。非決定性照 11 §7.4 的字面：同一個粗狀態、同一個事件，折疊後到的粗狀態不只一個；留在原來的粗狀態也算一個
 *   （試作 `lib/fold.mjs` 畫圖時略過自我迴圈，所以沒有算它）。
 *
 * **檢視**（{@link lifecycleViews}；11 §7.5「每個 member 一張狀態圖；依 `fold` 算出的抽象圖；可用事件表」；24 §1 讀取工具的檢視）：
 * 都從模型計算，不另外存。
 * - `diagrams`：每個 FSM member 宣告的狀態、初始狀態、final 和宣告的轉換（member 內部的事件），附上 mermaid `stateDiagram-v2`。
 * - `folded`：折疊後的粗狀態、邊（同一對粗狀態的事件合在一起，包括自我迴圈）、非決定性，附上 mermaid（不畫自我迴圈）。
 * - `enabled`：每個可達狀態（狀態 key）可以發生哪些公開事件、會到哪個狀態；沒列的事件就是不能發生。
 *
 * **上限**（11 §7.2「整合層檢查都帶上限」）：可達狀態最多 {@link LIFECYCLE_GRAPH_MAX_STATES} 個（先用 merifold 的
 * `getReachableStateCount` 算，不列舉）、可達轉換最多 {@link LIFECYCLE_GRAPH_MAX_TRANSITIONS} 個，和 `defineLifecycle()` 的上限同一個量級；
 * 超過時不做需要可達狀態的檢查，產生 `lifecycle.check_incomplete`，檢視回報 `unavailable`。FSM member 最多列
 * {@link LIFECYCLE_MAX_MEMBER_PATHS} 個。可用事件表最多回傳 {@link LIFECYCLE_ENABLED_MAX_ROWS} 列（回應大小，24 §1）。
 * 可達的圖依 merifold definition 快取（WeakMap，definition 本身依 digest 快取在 `lifecycle-check.ts`）。
 */

/** 整合層檢查列舉的可達狀態上限（和 `defineLifecycle()` 的 `maxSnapshots` 同一個量級）。 */
export const LIFECYCLE_GRAPH_MAX_STATES = 20_000
/** 整合層檢查列舉的可達轉換上限（和 `defineLifecycle()` 的 `maxTransitions` 同一個量級）。 */
export const LIFECYCLE_GRAPH_MAX_TRANSITIONS = 100_000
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

type GraphTransition = Readonly<{ source: number; event: string; target: number }>

/** 可達狀態（狀態 key，依 merifold snapshot 的 member 順序）和轉換；超過上限時是 `incomplete`。 */
export type LifecycleGraph = Readonly<{
	status: 'complete'
	states: readonly (readonly string[])[]
	finals: readonly boolean[]
	transitions: readonly GraphTransition[]
}> | Readonly<{ status: 'incomplete'; reason: 'states' | 'transitions'; message: string }>

const graphs = new WeakMap<object, LifecycleGraph>()

export function lifecycleGraph(definition: ValidLifecycleDefinition, fsm: boolean): LifecycleGraph {
	const hit = graphs.get(definition)
	if (hit) return hit
	const graph = buildGraph(definition, fsm)
	graphs.set(definition, graph)
	return graph
}

function buildGraph(definition: ValidLifecycleDefinition, fsm: boolean): LifecycleGraph {
	const count = getReachableStateCount(definition)
	if (count > BigInt(LIFECYCLE_GRAPH_MAX_STATES))
		return { status: 'incomplete', reason: 'states', message: `the model has ${count} reachable states, more than the ${LIFECYCLE_GRAPH_MAX_STATES} the integration checks examine` }
	const states: (readonly string[])[] = []
	const finals: boolean[] = []
	const index = new Map<string, number>()
	const identity = (keys: readonly string[]) => [...keys].sort().join('\n')
	for (const snapshot of getReachableStates(definition)) {
		const keys = snapshotStateKeys(snapshot, fsm)
		index.set(identity(keys), states.length)
		states.push(keys)
		finals.push(isFinalState(definition, snapshot))
	}
	const transitions: GraphTransition[] = []
	for (const { transition } of getReachableTransitions(definition)) {
		if (transitions.length >= LIFECYCLE_GRAPH_MAX_TRANSITIONS)
			return { status: 'incomplete', reason: 'transitions', message: `the model has more than ${LIFECYCLE_GRAPH_MAX_TRANSITIONS} reachable transitions, the most the integration checks examine` }
		const source = index.get(identity(snapshotStateKeys(transition.source, fsm)))
		const target = index.get(identity(snapshotStateKeys(transition.target, fsm)))
		// merifold 的可達轉換只連到可達狀態；對不上就是這裡的狀態 key 和 merifold 不一致，寧可報錯也不要算錯。
		if (source === undefined || target === undefined) throw new Error(`A reachable transition on ${transition.event} names a state outside the reachable states.`)
		transitions.push({ source, event: transition.event, target })
	}
	return { status: 'complete', states, finals, transitions }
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
	const graph = lifecycleGraph(definition, fsm)
	if (graph.status === 'incomplete') {
		findings.push({ level: 'advisory', kind: 'checkIncomplete', code: 'lifecycle.check_incomplete', path: '/model', message: `The integration checks over reachable states (empty state machine, events a user can raise, folded view) did not run: ${graph.message} (11 §7.2, §7.4).` })
		return { findings, ...base }
	}

	// 空的狀態機（11 §7.4，訊息照 D260）。
	const empty = !graph.transitions.some(transition => transition.source !== transition.target)
	if (empty)
		findings.push({ level: 'advisory', kind: 'unfinished', code: 'lifecycle.empty_state_machine', path: '/model', message: 'No reachable transition changes the state: this is an empty state machine. It does not need a Lifecycle; write it as Rules (or a decision table) instead (11 §7.4, D260).' })

	// 只用使用者無條件事件到不了 final（D296：只是資訊）。
	let userCannotFinish: UserCannotFinish | undefined
	if (hasFinal(model)) {
		userCannotFinish = userOnlyFinish(data, graph)
		if (userCannotFinish.stable.length > 0) {
			const shown = userCannotFinish.stable.slice(0, STUCK_LIST_LIMIT).map(keys => `[${keys.join(' ')}]`).join(', ')
			const more = userCannotFinish.stable.length > STUCK_LIST_LIMIT ? `, and ${userCannotFinish.stable.length - STUCK_LIST_LIMIT} more` : ''
			findings.push({ level: 'advisory', kind: 'information', code: 'lifecycle.user_cannot_finish', path: '/model', message: `Using only events a user can raise unconditionally (initiator user, not a condition event), ${userCannotFinish.stable.length} reachable state(s) that are not transient steps cannot reach a final state (${userCannotFinish.stuck} of ${userCannotFinish.reachable} reachable states counting transient steps): ${shown}${more}. Many models reach final only through service, environment or condition events, so this is information only (11 §7.4, D296).` })
		}
	}

	// 折疊的非決定性（11 §7.4；D276：只是資訊）。
	let nondeterministic: readonly FoldNondeterminism[] | undefined
	if (data.fold !== undefined && fold.resolved) {
		nondeterministic = foldGraph(data, fold.resolved, graph).nondeterministic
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

/** 只用使用者能無條件發動、而且改變狀態的轉換，從可達的 final 狀態反向找走得到的狀態；其餘是走不到 final 的。 */
export function userOnlyFinish(data: LifecycleData, graph: Extract<LifecycleGraph, { status: 'complete' }>): UserCannotFinish {
	const free = (event: string) => data.events?.[event]?.initiator === 'user' && data.events[event]!.condition !== true
	const predecessors = new Map<number, number[]>()
	for (const transition of graph.transitions) {
		if (transition.source === transition.target || !free(transition.event)) continue
		const list = predecessors.get(transition.target) ?? []
		list.push(transition.source)
		predecessors.set(transition.target, list)
	}
	const reaches = new Set<number>()
	const queue: number[] = []
	graph.finals.forEach((final, index) => {
		if (final) {
			reaches.add(index)
			queue.push(index)
		}
	})
	for (let head = 0; head < queue.length; head++) {
		for (const previous of predecessors.get(queue[head]!) ?? []) {
			if (!reaches.has(previous)) {
				reaches.add(previous)
				queue.push(previous)
			}
		}
	}
	const stuck = graph.states.filter((_, index) => !reaches.has(index))
	const stable = stuck.filter(keys => !keys.some(key => data.states?.[key]?.transient === true))
	return { reachable: graph.states.length, stuck: stuck.length, stable }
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

/** 狀態 key 投影到 `fold.member`（單一 FSM 是根的狀態），再換成粗狀態（`resolved` 是照鏈走到底的 merge）。 */
function foldProjection(data: LifecycleData, resolved: ReadonlyMap<string, string>): (keys: readonly string[]) => string {
	const member = data.fold?.member
	const prefix = member === undefined ? undefined : `${member}${LIFECYCLE_STATE_KEY_SEPARATOR}`
	return (keys) => {
		const key = prefix === undefined ? keys[0]! : keys.find(item => item.startsWith(prefix))!
		const state = prefix === undefined ? key : key.slice(prefix.length)
		return resolved.get(state) ?? state
	}
}

function foldGraph(data: LifecycleData, resolved: ReadonlyMap<string, string>, graph: Extract<LifecycleGraph, { status: 'complete' }>): Readonly<{ initial: string; states: readonly string[]; edges: readonly FoldEdge[]; nondeterministic: readonly FoldNondeterminism[] }> {
	const project = foldProjection(data, resolved)
	const coarse = graph.states.map(project)
	const edges = new Map<string, { source: string; target: string; events: Set<string> }>()
	const outcomes = new Map<string, { source: string; event: string; targets: Set<string> }>()
	for (const transition of graph.transitions) {
		const source = coarse[transition.source]!
		const target = coarse[transition.target]!
		const edge = `${source}\n${target}`
		if (!edges.has(edge)) edges.set(edge, { source, target, events: new Set() })
		edges.get(edge)!.events.add(transition.event)
		const outcome = `${source}\n${transition.event}`
		if (!outcomes.has(outcome)) outcomes.set(outcome, { source, event: transition.event, targets: new Set() })
		outcomes.get(outcome)!.targets.add(target)
	}
	return {
		initial: coarse[0]!,
		states: [...new Set(coarse)],
		edges: [...edges.values()].map(edge => ({ source: edge.source, target: edge.target, events: [...edge.events].sort(compareCodeUnits) })),
		nondeterministic: [...outcomes.values()].filter(item => item.targets.size > 1).map(item => ({ source: item.source, event: item.event, targets: [...item.targets].sort(compareCodeUnits) })),
	}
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
	states: readonly Readonly<{ name: string; key: string; final: boolean }>[]
	/** 宣告的轉換（member 內部的事件名稱），依宣告的順序。 */
	transitions: readonly Readonly<{ source: string; event: string; target: string }>[]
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
	/** 可達狀態的總數；`truncated` 時只回傳前 {@link LIFECYCLE_ENABLED_MAX_ROWS} 列（依 merifold 的發現順序）。 */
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
	const graph = (): Extract<LifecycleGraph, { status: 'complete' }> | Unavailable => {
		if (!definition.valid) {
			const invalid = definition.diagnostics.some(item => item.severity === 'error')
			return { status: 'unavailable', reason: invalid ? 'invalid' : 'budget', message: invalid ? 'The model is not valid (11 §7.4).' : 'The Lifecycle model check did not finish within the check budget, so the reachable states are unknown (11 §7.2).' }
		}
		const found = lifecycleGraph(definition, data.model.kind === 'fsm')
		return found.status === 'complete' ? found : { status: 'unavailable', reason: 'budget', message: `The reachable states were not listed: ${found.message} (11 §7.2).` }
	}
	return {
		...(wanted.has('diagrams') ? { diagrams: memberDiagrams(data) } : {}),
		...(wanted.has('folded') ? { folded: foldedView(data, graph) } : {}),
		...(wanted.has('enabled') ? { enabled: enabledTable(data, graph) } : {}),
	}
}

function memberDiagrams(data: LifecycleData): Readonly<{ members: readonly MemberDiagram[]; truncated: boolean }> {
	const { members, truncated } = lifecycleMemberDeclarations(data.model, LIFECYCLE_MAX_MEMBER_PATHS)
	return {
		truncated,
		members: members.map((member) => {
			const states = isRecord(member.declaration.states) ? member.declaration.states : {}
			const transitions = Object.entries(states).flatMap(([source, value]) => Object.entries(isRecord(value) && isRecord(value.on) ? value.on : {}).map(([event, target]) => ({ source, event, target: String(target) })))
			const finals = Object.entries(states).filter(([, value]) => isRecord(value) && value.type === 'final').map(([name]) => name)
			const initial = String(member.declaration.initial)
			return {
				...(member.member === undefined ? {} : { member: member.member }),
				initial,
				states: Object.entries(states).map(([name, value]) => ({ name, key: stateKey(member, name), final: isRecord(value) && value.type === 'final' })),
				transitions,
				mermaid: mermaid(initial, transitions, finals, true),
			}
		}),
	}
}

function foldedView(data: LifecycleData, graph: () => Extract<LifecycleGraph, { status: 'complete' }> | Unavailable): FoldedView | null {
	if (data.fold === undefined) return null
	const { resolved } = foldMerge(data)
	if (!resolved) return { status: 'unavailable', reason: 'fold_cycle', message: 'fold.merge folds states into each other in a cycle, so there is no folded view (11 §7.2, D301).' }
	const found = graph()
	if (found.status === 'unavailable') return found
	const folded = foldGraph(data, resolved, found)
	const edges = folded.edges.flatMap(edge => edge.events.map(event => ({ source: edge.source, event, target: edge.target })))
	return {
		status: 'complete',
		...(data.fold.member === undefined ? {} : { member: data.fold.member }),
		merge: data.fold.merge ?? {},
		initial: folded.initial,
		states: folded.states,
		edges: folded.edges,
		nondeterministic: folded.nondeterministic,
		mermaid: mermaid(folded.initial, edges, [...new Set(found.states.map(foldProjection(data, resolved)).filter((_, index) => found.finals[index]))], false),
	}
}

function enabledTable(data: LifecycleData, graph: () => Extract<LifecycleGraph, { status: 'complete' }> | Unavailable): EnabledEventsTable {
	const found = graph()
	if (found.status === 'unavailable') return found
	const outgoing = new Map<number, { event: string; target: readonly string[] }[]>()
	for (const transition of found.transitions) {
		if (transition.source >= LIFECYCLE_ENABLED_MAX_ROWS) continue
		const list = outgoing.get(transition.source) ?? []
		list.push({ event: transition.event, target: found.states[transition.target]! })
		outgoing.set(transition.source, list)
	}
	const rows = found.states.slice(0, LIFECYCLE_ENABLED_MAX_ROWS).map((state, index) => ({
		state,
		final: found.finals[index]!,
		transitions: (outgoing.get(index) ?? []).sort((left, right) => compareCodeUnits(left.event, right.event)),
	}))
	return { status: found.states.length > LIFECYCLE_ENABLED_MAX_ROWS ? 'truncated' : 'complete', events: [...lifecycleNames(data.model).events].sort(compareCodeUnits), total: found.states.length, rows }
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
