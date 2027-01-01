import type { Diagnostic } from '../../domain/validation'
import { ChangeSetError } from '../../platform/change-sets/store'
import type { DerivedIndex, ValidationDiagnostic, WorkspaceIndexConfig } from '../../platform/derived-index/index'
import { SnapshotReadError } from '../../platform/derived-index/snapshot'
import { checkedNow, compareForMerge, type MergeValidation } from '../../platform/derived-index/merge-check'
import { changeSetOwner } from './claim-owners'
import { ruleClaims } from '../../platform/semantic/claim-format'
import { claimGate, claimMark, type ClaimGate, type OpenClaim, type SeenClaim } from '../../platform/semantic/claim-plan'
import { claimMayDiffer, claimsSettled, releaseClaims, requestClaims } from '../../platform/semantic/claim-runner'
import { preExistingIn } from '../../platform/derived-index/new-contradictions'
import { blocksMerge, claimDiagnostics, diagnosticMatchKey, indexClaimMarks, markPreExisting, summarizeValidation, type ValidationSummary } from '../../platform/derived-index/validate'
import { waiverEvaluator } from '../../platform/handoff/waivers'
import type { ImpactPolicy } from '../../platform/impact/semantic-diff'
import type { DecisionBinding } from '../../platform/reviews/decision-binding'
import type { ProjectActor } from '../../platform/projects/service'
import { WorkspaceSettingsError } from '../../platform/workspace/settings'
import { validateLifecycleElements, type LifecycleElements } from '../../platform/semantic/lifecycle-elements'
import { lifecycleKeyViewPath } from '../../platform/semantic/lifecycle-key-view'
import { nodeTitles } from '../../platform/semantic/node-extras'
import { LIFECYCLE_RESOURCE_KIND } from '../../platform/semantic/schema'
import { PRODUCT_WORKSPACE_INDEX } from '../../product/workspace-index'
import type { ChangeSetService } from './change-sets'
import type { MergeService } from './merge'

/**
 * 衍生索引的驗證接到合併前限制和讀取的地方（P1-04）。
 *
 * - **合併前限制**（22 §3「merge 之後的結果通過全部驗證」；變更集的 merge 和合併變更集在 `merge.ts`，分支合併在
 *   `branch-merges.ts`）：{@link workspaceValidationDiagnostics} 把 `error` 等級的診斷變成合併前限制的一項（`merge.invalid_result`
 *   或 `branch_merge.invalid_result`，後面接每一筆診斷，Workbench 的清單照診斷碼顯示）；`warning` 不擋，merge 成功時放在回應裡；
 *   `advisory` 不回傳（P1-16 的 `readiness.advisory` 從讀取的地方拿），例外是這個 merge 新造成、沒有被豁免的已知矛盾：另外變成一項
 *   （`merge.new_contradiction` 或 `branch_merge.new_contradiction`，21 §4、22 §3，D472）。Git 讀不到 merge 的結果時 fail closed。
 * - **讀取**（24 §1 的 `validate`；MCP 的 `validate_change_set`、Workbench 的 HTTP）：{@link WorkspaceValidationService.validate} 驗證
 *   變更集的 head（每次寫入都 commit，從 Git 物件讀，和 merge 看的一樣），回傳全部的診斷和每個等級的數量。worktree 裡還沒 commit 的檔案
 *   才有的診斷另外標 `uncommitted`，不影響擋不擋。之後的交接和 `readiness`（P1-16）從這裡取。
 * - **讀取時說 merge 會不會被內容擋下**（`mergeBlocked`、每筆的 `blocksMerge`）：和變更集的 base 比，用 merge 的同一份比對（`merge-check.ts` 的
 *   `compareForMerge`：不見的資源檔、新造成的已知矛盾、哪些主張沒有結果時 merge 不執行）、同一個豁免的判斷（`merge.ts` 的 `waivedContradictions`），再加上 merge 其他只看內容的
 *   檢查（`merge.ts` 的 `contentRestrictions`：Workspace 設定、Workspace 以外的檔案、沒有改任何東西…，等級都是 `error`）。只有 false 才表示內容不會擋。
 *   merge 會先同步到目標分支的最新狀態，所以 base 就是那時比對的對象（22 §3）；目標分支又前進時，下一次同步之後兩邊再一樣。
 * - **讀的人看得懂**（{@link annotateDiagnostics}，24 §1 的工具輸出是實作細節；判讀記在 handoff §1.2.20）：每一筆診斷另外帶所在的資源
 *   （`resource`：種類、ID、標題），Lifecycle 檔案裡的診斷另外帶 key 檢視的位置（`keyPath`；`path` 照 D353 維持元素格式）；和變更集的
 *   base（目標分支同步到的 commit）上同樣的檢查比，同一個等級、診斷碼、檔案、位置、節點和目標的診斷在 base 上就有時標 `preExisting`
 *   （不比訊息：Lifecycle 的反例等文字可能因為不相關的修改而不同）。已知矛盾在 base 的同一個位置上沒有時，
 *   反例拿到 base 重放，那裡也不成立的一樣標（D505，和 merge 相同）。base 讀不到時（Git 資料遺失）不標，`base` 是 null。
 * - **讀不到 base 時** `mergeBlocked` 一律是 null（D547 (2)）：讓人先處理讀不到的問題。變更集的 head 還讀得到時，它的 `error` 照樣標 `blocksMerge`；
 *   head 也讀不到時診斷來自 worktree，可能是還沒 commit 的檔案，分不出來所以不標。
 */

export type MergeValidationOutcome = Readonly<{ blocking: readonly Diagnostic[]; warnings: readonly ValidationDiagnostic[]; checks: OpenChecks }>

/**
 * merge 影響到、還沒有結果的主張（D499）：`remaining` 是還在算和排隊中的數量，`keys` 是它們；`unavailable` 是算過、沒有結果的，每個一筆診斷。都是空的才能 merge。
 * 交出去之前已經要求在背景算；算過沒有結果的只有這時（按 merge）和 validate 帶 `wait` 時再算一次。
 */
export type OpenChecks = Readonly<{ remaining: number; keys: readonly string[]; unavailable: readonly ValidationDiagnostic[] }>
const NO_OPEN_CHECKS: OpenChecks = Object.freeze({ remaining: 0, keys: [], unavailable: [] })

/** 一個算過、沒有結果的主張的診斷。 */
export function unavailableDiagnostic(index: DerivedIndex, claim: OpenClaim): ValidationDiagnostic {
	const file = index.resolve(claim.node)[0]?.file
	return { level: 'advisory', kind: 'checkIncomplete', code: 'validation.check_unavailable', path: claim.path, node: claim.node, ...(file === undefined ? {} : { file }), ...(claim.target === undefined ? {} : { target: claim.target }), message: `The check worker gave no result for this claim${claim.status.state === 'unavailable' ? ` (${claim.status.reason})` : ''}, so whether it holds is not known (D499). Merging again, or validating with wait, tries it once more; if it keeps failing, simplify or remove it.` }
}

async function openChecks(merge: MergeValidation, owner: string): Promise<OpenChecks> {
	if (merge.open.length === 0) {
		releaseClaims(owner)
		return NO_OPEN_CHECKS
	}
	await requestClaims(owner, merge.open, { retry: true })
	const unavailable = merge.open.filter(item => item.status.state === 'unavailable')
	const pending = merge.open.filter(item => item.status.state !== 'unavailable')
	return { remaining: pending.length, keys: pending.map(item => item.key), unavailable: unavailable.map(item => unavailableDiagnostic(merge.result, item)) }
}

/** 合併前限制裡「主張還沒有結果」的診斷（和其他限制一起回傳時用）；`prefix` 是 `merge` 或 `branch_merge`。 */
export function openCheckDiagnostics(checks: OpenChecks, prefix: 'merge' | 'branch_merge'): readonly Diagnostic[] {
	return [
		...(checks.unavailable.length > 0 ? [{ code: `${prefix}.checks_unavailable`, path: '/', message: checksUnavailableText(checks) }, ...limited(checks.unavailable, 'advisory', 'claims without a result')] : []),
		...(checks.remaining > 0 ? [{ code: `${prefix}.checks_pending`, path: '/', message: checksPendingText(checks) }] : []),
	]
}

export const checksPendingText = (checks: OpenChecks) => `${checks.remaining} claim(s) this merge affects are still being checked, so whether it brings a known contradiction is not known yet (D499). Merge again when they are done; validate with wait tells when.`
export const checksUnavailableText = (checks: OpenChecks) => `${checks.unavailable.length} claim(s) this merge affects have no result, because the check worker stopped while checking them (D499). This merge started one more try; merge again in a moment for its result, and if they keep failing, simplify or remove them in a change set.`

/** merge 的回應最多列出幾筆 error、幾筆 warning；其餘合成一筆 `validation.more_diagnostics`（帶總數），完整的清單用 `validate` 讀。 */
export const MERGE_DIAGNOSTIC_LIST_LIMIT = 100

export function limited(list: readonly ValidationDiagnostic[], level: 'error' | 'warning' | 'advisory', what = level === 'error' ? 'errors' : level === 'warning' ? 'warnings' : 'new known contradictions', rest = '; read them with validate'): readonly ValidationDiagnostic[] {
	if (list.length <= MERGE_DIAGNOSTIC_LIST_LIMIT) return list
	return [...list.slice(0, MERGE_DIAGNOSTIC_LIST_LIMIT), { level, code: 'validation.more_diagnostics', path: '/', message: `${list.length - MERGE_DIAGNOSTIC_LIST_LIMIT} more ${what} are not listed (${list.length} in all)${rest}.` }]
}

/**
 * 合併前限制「沒有這個 merge 新造成的已知矛盾」（22 §3，21 §4「問題的分級」C 級〔共識：D472〕）：`code` 是限制的診斷碼（`merge.new_contradiction` 或
 * `branch_merge.new_contradiction`），`waived` 回傳有效的豁免涵蓋的那幾筆（11 §7.4：Decision 綁定的 digest 都和現在相同、涵蓋那個矛盾）。
 */
export type NewContradictionCheck = Readonly<{ code: string; waived?: (merge: MergeValidation) => Promise<ReadonlySet<ValidationDiagnostic>> }>

function shownOf(list: readonly ValidationDiagnostic[]): string {
	return list.slice(0, 3).map(item => `${item.code} ${item.file ?? ''}${item.path === '/' ? '' : item.path}`.trim()).join('; ') + (list.length > 3 ? '; …' : '')
}

/**
 * merge 的結果的驗證變成合併前限制（見檔頭）。`read` 回傳 {@link MergeValidation} 而且給了 `contradictions` 時，另外擋這個 merge 新造成、沒有被豁免的
 * 已知矛盾（後面接每一筆診斷，等級照舊是 `advisory`）；只回傳診斷時只看 `error`。影響到的主張還沒有結果時不等，記在 `checks`，用 `owner` 的名義在背景算（D499）。
 */
export async function workspaceValidationDiagnostics(input: Readonly<{ code: string; config: WorkspaceIndexConfig; read: (config: WorkspaceIndexConfig) => Promise<readonly ValidationDiagnostic[] | MergeValidation>; contradictions?: NewContradictionCheck; owner?: string }>): Promise<MergeValidationOutcome> {
	let read: readonly ValidationDiagnostic[] | MergeValidation
	try { read = await input.read(input.config) }
	catch (error) {
		if (!(error instanceof SnapshotReadError)) throw error
		return { blocking: [{ code: input.code, path: '/', message: `The result of the merge could not be read from Git to validate it (${error.message}).` }], warnings: [], checks: NO_OPEN_CHECKS }
	}
	const merge = isMergeValidation(read) ? read : undefined
	const diagnostics = merge ? merge.diagnostics : read as readonly ValidationDiagnostic[]
	const errors = blocksMerge(diagnostics)
	const warnings = limited(diagnostics.filter(item => item.level === 'warning'), 'warning')
	const blocking: Diagnostic[] = []
	if (errors.length > 0)
		blocking.push({ code: input.code, path: '/', message: `The result of the merge does not pass validation: ${errors.length} problem(s) (${shownOf(errors)}); fix them in a change set first (22 §3, D110).` }, ...limited(errors, 'error'))
	if (merge && input.contradictions && merge.contradictions.length > 0) {
		const waived = input.contradictions.waived ? await input.contradictions.waived(merge) : new Set<ValidationDiagnostic>()
		const open = merge.contradictions.filter(item => !waived.has(item))
		if (open.length > 0)
			blocking.push({ code: input.contradictions.code, path: '/', message: `The merge brings ${open.length} known contradiction(s) that the target branch does not have (${shownOf(open)}); fix them, or have someone who may finalize waive each one by resolving a review thread on its node with a waive Decision (21 §4, 11 §7.4, D472).` }, ...limited(open, 'advisory'))
	}
	return { blocking, warnings, checks: merge && input.owner !== undefined ? await openChecks(merge, input.owner) : NO_OPEN_CHECKS }
}

function isMergeValidation(value: readonly ValidationDiagnostic[] | MergeValidation): value is MergeValidation {
	return !Array.isArray(value)
}

/** 新已知矛盾所在的節點（查豁免的留言串用），依字碼排序。 */
export function contradictionNodes(merge: MergeValidation): readonly string[] {
	return [...new Set(merge.contradictions.flatMap(item => item.node === undefined ? [] : [item.node]))].sort()
}

/**
 * 有效的豁免涵蓋的新已知矛盾（11 §7.4〔共識：D265、D329〕）：`decisions` 是錨定在那些矛盾的節點上、算進這次 merge 的留言串記錄的 Decision 綁定，在 merge 的結果上
 * 判斷效力（`waivers.ts` 的 `covers`：綁定的 digest 都和現在相同、涵蓋那個矛盾）。
 */
export function waivedContradictions(merge: MergeValidation, decisions: readonly DecisionBinding[], policy: ImpactPolicy): ReadonlySet<ValidationDiagnostic> {
	const waives = decisions.filter(binding => binding.kind === 'waive')
	if (waives.length === 0) return new Set()
	const evaluator = waiverEvaluator(merge.result, policy)
	return new Set(merge.contradictions.filter(item => item.node !== undefined && waives.some(binding => evaluator.covers(binding, { code: item.code, node: item.node!, path: item.path }))))
}

/** 讀取時一筆診斷多帶的說明（見檔頭）。 */
export type ValidationDiagnosticView = ValidationDiagnostic & Readonly<{
	/** 診斷所在的資源：種類、ID 和標題（Rule 是 statement 的顯示字串；找不到標題時是空字串）。`file` 不是任何資源的檔案時沒有。 */
	resource?: Readonly<{ kind: string; id: string; title: string }>
	/** Lifecycle 檔案裡的診斷：`path` 換成 key 檢視的名稱位置（D353 的 MCP 寫法）；和 `path` 相同時沒有。 */
	keyPath?: string
	/** 變更集的 base 上就有同樣的診斷（不是這個變更集造成的）。 */
	preExisting?: true
	/** merge 會因為這一筆拒絕（22 §3）：`error`，或這個變更集新造成、沒有豁免的已知矛盾（D472；`level` 照舊是 `advisory`）。讀不到 base 時也標（D547）。 */
	blocksMerge?: true
	/** 只在變更集的 worktree 裡還沒 commit 的檔案上看得到（例如有人直接放進去的檔案）：merge 看不到，所以不擋；下一次寫入可能把它收進變更集。 */
	uncommitted?: true
}>

/** 一個現在沒有結果的主張（{@link ValidationChecks.open}）：在哪個節點的哪裡、是什麼、在做什麼。位置和它的診斷相同。 */
export type OpenCheckView = Readonly<{
	node: string
	path: string
	target?: string
	/** `definition`：公式、Predicate 或性質；`anchor`：在 `assume` 下抽樣的 invariant 錨點；`effect`：兩個 `effect` 的比對；`effectValues`：`effect` 會不會讀到沒給的值（D498 (1)）；`effectResult`：操作後的值合不合型別（D519）；`choice`：結果自己挑的值有沒有挑不到（D524）；`outcomeSelection`：有沒有輸入選得到一個操作的每個結果（D531）；`invariant`：`effect` 之後的 invariant；`stateClaim`：狀態模型的主張（17 §2）。 */
	claim: 'definition' | 'anchor' | 'effect' | 'effectValues' | 'effectResult' | 'choice' | 'outcomeSelection' | 'invariant' | 'stateClaim'
	/** `running` 還在算、`queued` 排隊中、`unavailable` 算過沒有結果（檢查的 worker 中途死掉）。 */
	state: 'running' | 'queued' | 'unavailable'
	resource?: Readonly<{ kind: string; id: string; title: string }>
}>

/**
 * 主張（證明和抽樣）算到哪裡（D499）。`complete` 是 false 時，`diagnostics` 裡**沒有**那幾個主張會找到的矛盾，不能當成通過。
 * `skipped` 是超過 `SPECDESK_CLAIM_LIMIT`、不檢查的（各有一筆檢查沒有完成的診斷），再等也一樣，不影響 `complete`。
 */
export type ValidationChecks = Readonly<{
	complete: boolean
	total: number
	done: number
	running: number
	queued: number
	unavailable: number
	skipped: number
	/** 沒有結果的主張，最多 {@link OPEN_CHECK_LIST_LIMIT} 個；上面的數量是全部。 */
	open: readonly OpenCheckView[]
	/** base 上還沒有結果的主張幾個：這段期間 `preExisting` 可能少標。沒有時沒有這個欄位。 */
	baseOpen?: number
	/**
	 * merge 要等的主張裡沒有結果的幾個：這個變更集影響到的，加上要看矛盾是不是新造成的才需要的（在 base 上重放、base 同一個位置的主張）。不是 0 時 merge 不執行（`merge.checks_pending`
	 * 或 `merge.checks_unavailable`）。沒有時沒有這個欄位。
	 */
	mergeOpen?: number
}>
export const OPEN_CHECK_LIST_LIMIT = 100

export type WorkspaceValidationReport = Readonly<{
	diagnostics: readonly ValidationDiagnosticView[]
	/** 列出來的都算，包括 `uncommitted` 的：`errors` 大於 0 時 `mergeBlocked` 仍可能是 false。 */
	summary: ValidationSummary
	/**
	 * merge 會不會因為變更集的內容拒絕（22 §3）：true 是讀得到 base，而且有標 `blocksMerge` 的診斷；false 是沒有，而且 merge 要看的都有結果；null 是還不知道（`checks.mergeOpen` 不是 0、讀不到 base（即使有標 `blocksMerge` 的，D547），或有一筆 `validation.merge_unknown` 說明原因）。
	 * 只有 false 才表示內容不會擋。不看內容的限制（`merge.ts` 的 `MERGE_RESTRICTION_SCOPE`：草稿、衝突、核准、留言串、影響確認…）不算在內。
	 */
	mergeBlocked: boolean | null
	/** 比對 `preExisting` 的 base commit；讀不到時是 null。 */
	base: string | null
	/** `diagnostics` 裡標了 `preExisting` 的，每個等級幾筆；沒有 base 時是 null。 */
	preExisting: ValidationSummary | null
	checks: ValidationChecks
}>

/**
 * 替診斷補上所在的資源、Lifecycle 的 key 檢視位置；`preExisting`（`preExistingIn`，和 `diagnostics` 一一對應）標出 base 上就有的，`blocking` 是擋 merge 的那幾筆，`uncommitted` 是還沒 commit 的（見檔頭）。
 */
export async function annotateDiagnostics(index: DerivedIndex, diagnostics: readonly ValidationDiagnostic[], preExisting: readonly boolean[] = [], { blocking, uncommitted }: Readonly<{ blocking?: ReadonlySet<ValidationDiagnostic>; uncommitted?: ReadonlySet<ValidationDiagnostic> }> = {}): Promise<readonly ValidationDiagnosticView[]> {
	const byFile = new Map<string, Readonly<{ kind: string; id: string }>>()
	for (const resource of index.resources) if (!byFile.has(resource.file)) byFile.set(resource.file, { kind: resource.kind, id: resource.id })
	for (const asset of index.assets.values()) if (!byFile.has(asset.file)) byFile.set(asset.file, { kind: 'asset', id: asset.id })
	const located = [...new Set(diagnostics.flatMap(item => item.file === undefined ? [] : [item.file]))].flatMap(file => byFile.has(file) ? [byFile.get(file)!] : [])
	const title = await nodeTitles(index, located)
	const keyPaths = new Map<string, ((path: string) => string) | null>()
	const keyPathOf = (file: string): ((path: string) => string) | null => {
		if (keyPaths.has(file)) return keyPaths.get(file)!
		const resource = index.resources.find(item => item.file === file && item.kind === LIFECYCLE_RESOURCE_KIND)
		let convert: ((path: string) => string) | null = null
		if (resource) {
			const doc: Record<string, unknown> = { ...resource.data }
			delete doc.id
			delete doc.deleted
			if (validateLifecycleElements(doc).length === 0) convert = lifecycleKeyViewPath(doc as unknown as LifecycleElements)
		}
		keyPaths.set(file, convert)
		return convert
	}
	return diagnostics.map((item, position) => {
		const at = item.file === undefined ? undefined : byFile.get(item.file)
		const convert = at?.kind === LIFECYCLE_RESOURCE_KIND ? keyPathOf(item.file!) : null
		const keyPath = convert ? convert(item.path) : undefined
		return {
			...item,
			...(at ? { resource: { ...at, title: title(at) } } : {}),
			...(keyPath !== undefined && keyPath !== item.path ? { keyPath } : {}),
			...(preExisting[position] ? { preExisting: true as const } : {}),
			...(blocking?.has(item) ? { blocksMerge: true as const } : {}),
			...(uncommitted?.has(item) ? { uncommitted: true as const } : {}),
		}
	})
}

export type WorkspaceValidationService = Readonly<{
	/**
	 * `wait`：等到主張都算完，或等到這次呼叫的上限（{@link VALIDATE_WAIT_MS}），再回那時候有的；不給時馬上回。算過沒有結果的，`wait` 時再試一次；用完 CPU 時間而沒有查完的（17 §5.6）
	 * 每個主張最多自動再試一次，還要再試時給 `recheck`。再試的時候照舊回原本的結果。
	 */
	validate(idOrSlug: string, changeSetId: string, actor: ProjectActor, input?: Readonly<{ wait?: boolean; recheck?: boolean }>): Promise<WorkspaceValidationReport>
}>

/** `wait` 最多等多久。MCP 的用戶端通常 60 秒沒有回應就放棄，留時間給前後的讀取和其他檢查。 */
export const VALIDATE_WAIT_MS = 40_000

/** `waiting` 是全部沒有結果的，和這次要再算一次的（`keys` 是它們的鍵）。 */
type ClaimState = Readonly<{ gate: ClaimGate; baseOpen: readonly OpenClaim[]; waiting: readonly Pick<OpenClaim, 'key' | 'status'>[]; keys: readonly string[] }>
/** 結果可能和上次不同的（17 §5.6 用完 CPU 時間）要不要再算：`once` 是每個主張最多自動再算一次，`asked` 是有人明確要求。 */
type Again = 'once' | 'asked'
/** 自動再算之後最多算過幾次。 */
const AUTOMATIC_RUNS = 2
/** `retry`：算過沒有結果的再試一次。 */
type RequestOptions = Readonly<{ retry?: boolean; again?: Again }>
/** 一個變更集的內容和 base 各自驗證一次，不等主張（{@link checkChangeSet}）。 */
type ChangeSetCheck = ClaimState & Readonly<{ diagnostics: readonly ValidationDiagnostic[]; compared?: Readonly<{ preExisting: readonly boolean[]; merge: MergeValidation }> }>

/** 用現在有的結果驗證一個變更集的內容，還沒有的在背景算（{@link requestChangeSetClaims}）。 */
async function checkChangeSet(changeSetId: string, index: DerivedIndex, base: DerivedIndex | undefined, options: RequestOptions = {}): Promise<ChangeSetCheck> {
	const own = await checkedNow(index)
	if (!base) return { diagnostics: own.diagnostics, ...await requestOpen(changeSetId, own.gate, [], base, options) }
	const before = await checkedNow(base)
	const merge = await compareForMerge(own, before)
	const replays = claimGate('now')
	const preExisting = await preExistingIn(before, { index, diagnostics: merge.diagnostics }, replays)
	return { diagnostics: merge.diagnostics, compared: { preExisting, merge }, ...await requestOpen(changeSetId, own.gate, [...before.gate.open, ...replays.open], base, { ...options, merge: merge.open, baseSeen: before.gate.seen }) }
}

/**
 * 在背景算一個變更集還沒有結果的主張，不做其他檢查（寫入之後和伺服器啟動時用，{@link ClaimState}）。這個變更集改到的（base 上沒有同樣的主張）先排隊，再來是其他的，最後是 base
 * 上的（標 `preExisting` 用）；各自照 ID 的順序。變更集之前要的、現在的內容沒有的不再算（D499）。
 */
export async function requestChangeSetClaims(changeSetId: string, index: DerivedIndex, base: DerivedIndex): Promise<void> {
	const [gate, baseGate] = [claimGate('now'), claimGate('now')]
	await claimDiagnostics(index, gate)
	await claimDiagnostics(base, baseGate)
	await requestOpen(changeSetId, gate, baseGate.open, base, { baseSeen: baseGate.seen })
}

/** `baseOpen` 是 base 上的主張和在 base 上的重放；`merge` 是 merge 要等的（{@link MergeValidation.open}），通常都在前兩種裡，中間算完一部分時才會多出來；`baseSeen` 是 base
 * 上有結果的，用完 CPU 時間的一樣再算（17 §9.4〔共識：D594〕）。 */
async function requestOpen(changeSetId: string, gate: ClaimGate, baseOpen: readonly OpenClaim[], base: DerivedIndex | undefined, options: RequestOptions & Readonly<{ merge?: readonly OpenClaim[]; baseSeen?: readonly SeenClaim[] }> = {}): Promise<ClaimState> {
	const existing = base && gate.open.length > 0 ? await indexClaimMarks(base) : new Set<string>()
	const byNode = (a: OpenClaim, b: OpenClaim) => a.node < b.node ? -1 : a.node > b.node ? 1 : 0
	const open = [...gate.open].sort(byNode)
	const listed = new Set([...open, ...baseOpen].map(item => item.key))
	const rest = (options.merge ?? []).filter(item => !listed.has(item.key))
	const wanted = [...open.filter(item => !existing.has(claimMark(item))), ...open.filter(item => existing.has(claimMark(item))), ...[...baseOpen, ...rest].sort(byNode)]
	// 正在再算的照樣要著，不然沒有人要就停掉，等不到新的結果。
	const asked = new Set<string>()
	const again = [...gate.seen, ...options.baseSeen ?? []].flatMap(({ world, subject, key }) => {
		// 兩邊內容相同的是同一個結果，只算一次。
		const known = key === undefined || asked.has(key) ? undefined : claimMayDiffer(key)
		if (key !== undefined) asked.add(key)
		return known && (known.running || options.again === 'asked' || (options.again === 'once' && known.runs < AUTOMATIC_RUNS)) ? [{ world, subject, key: key!, again: known.runs, status: { state: 'queued' } as const }] : []
	})
	return { gate, baseOpen, waiting: [...gate.open, ...baseOpen, ...rest, ...again], keys: await requestClaims(changeSetOwner(changeSetId), [...wanted, ...again], { retry: options.retry === true }) }
}

/** `validate` 從 merge 服務用的部分：豁免的判斷，和衍生索引以外只看內容的檢查。 */
export type MergeContentChecks = Pick<MergeService, 'waivedContradictions' | 'contentRestrictions'>

/** `merges` 沒給時（只測語意層的測試）沒有豁免，也沒有看 merge 的其他內容檢查，所以 `mergeBlocked` 不會是 false；伺服器一定給。 */
export function createWorkspaceValidationService(options: Readonly<{ changeSets: () => ChangeSetService; config?: WorkspaceIndexConfig; waitMs?: number; merges?: () => MergeContentChecks }>): WorkspaceValidationService {
	return Object.freeze({
		async validate(idOrSlug: string, changeSetId: string, actor: ProjectActor, input: Readonly<{ wait?: boolean; recheck?: boolean }> = {}): Promise<WorkspaceValidationReport> {
			const config = options.config ?? PRODUCT_WORKSPACE_INDEX
			const changeSets = options.changeSets()
			const read = () => readContent(changeSets, options.merges?.(), config, idOrSlug, changeSetId, actor)
			let content = await read()
			let checked = await checkChangeSet(changeSetId, content.index, content.base?.index, { retry: input.wait === true, ...(input.recheck === true ? { again: 'asked' } : input.wait === true ? { again: 'once' } : {}) })
			if (input.wait === true) {
				let timer: NodeJS.Timeout | undefined
				let expired = false
				const limit = new Promise<void>((resolve) => { timer = setTimeout(() => { expired = true; resolve() }, options.waitMs ?? VALIDATE_WAIT_MS) })
				try {
					// 等完之後重新讀內容：等的時候變更集可能又寫入了，回的是現在的內容，不替舊的內容繼續排隊。
					while (!expired && checked.waiting.some(item => item.status.state !== 'unavailable' || checked.keys.includes(item.key))) {
						await claimsSettled(checked.keys, limit)
						content = await read()
						const again = await checkChangeSet(changeSetId, content.index, content.base?.index)
						// 只剩算過沒有結果的：這次已經再試過。
						const open = new Set(again.waiting.flatMap(item => item.status.state === 'unavailable' ? [] : [item.key]))
						checked = { ...again, keys: again.keys.filter(key => open.has(key)) }
					}
				}
				finally { clearTimeout(timer) }
			}
			let judged = await judge(content, checked)
			// 讀的時候變更集又寫入、同步或改了目標：重讀一次；還是在變就不說擋不擋。
			let now = await current(changeSets, idOrSlug, changeSetId, actor)
			if (now?.open && !sameContent(content, now)) {
				content = await read()
				checked = await checkChangeSet(changeSetId, content.index, content.base?.index)
				judged = await judge(content, checked)
				now = await current(changeSets, idOrSlug, changeSetId, actor)
			}
			// 檢查的途中變更集可能 merge 或放棄了：那時已經放掉的主張，不能因為這裡晚一步才要而留在背景。
			if (!now?.open) releaseClaims(changeSetOwner(changeSetId))
			return report(content, checked, now && sameContent(content, now) ? judged : { blocking: new Set(), blocked: null, note: content.base ? UNKNOWN_CHANGING : undefined })
		},
	})
}

/**
 * `validate` 讀到的內容，都是同一個 base 和 head（{@link sameContent}）：
 * - `index` 是變更集的 head（資料庫記的 commit，每次寫入都 commit），從 Git 物件讀，和 merge 看的一樣。worktree 裡還沒 commit 的東西不影響 merge 會不會擋，另外放在 `uncommitted`；
 * - base 在 Git 裡讀不到（Git 資料遺失）時 `base` 是 null，`index` 仍然是 head；head 也讀不到時 `index` 改用 worktree 的內容，照樣回傳它的診斷，
 *   `committed` 是 false：分不出哪些是還沒 commit 的；
 * - `restrictions` 是 merge 的其他內容檢查；沒有接上 merge（`merges` 也沒有）、讀不到 base，或看的途中 git 失敗時沒有。
 */
type ValidatedContent = Readonly<{
	projectId: string
	index: DerivedIndex
	base: Readonly<{ commit: string; index: DerivedIndex }> | null
	head: string | null
	/** `index` 是不是都來自 commit 過的內容（merge 看得到的）。 */
	committed: boolean
	uncommitted: DerivedIndex | undefined
	merges: MergeContentChecks | undefined
	restrictions: ContentRestrictions | undefined
}>
type ContentRestrictions = NonNullable<Awaited<ReturnType<MergeContentChecks['contentRestrictions']>>>

async function readContent(changeSets: ChangeSetService, merges: MergeContentChecks | undefined, config: WorkspaceIndexConfig, idOrSlug: string, changeSetId: string, actor: ProjectActor): Promise<ValidatedContent> {
	// 先讀 worktree：中斷的寫入在這裡照 Git 補齊，manifest 不能用時在這裡拒絕（D62）。
	const { projectId, uncommitted } = await changeSets.read(idOrSlug, changeSetId, actor, async reader => ({ projectId: reader.origin.projectId, uncommitted: await reader.uncommittedIndex(config) }))
	const restricting = merges && unlessGitFails(() => merges.contentRestrictions(projectId, changeSetId))
	// 下面才等：索引先失敗時，這裡的失敗不另外丟出來。
	restricting?.catch(() => {})
	try {
		const { base, head } = await changeSets.compareIndexes(idOrSlug, changeSetId, actor, config)
		return { projectId, index: head.index, base, head: head.commit, committed: true, uncommitted, merges, restrictions: await restricting }
	}
	catch (error) {
		if (!(error instanceof ChangeSetError && error.code === 'change_set.unavailable')) throw error
		const lost = { projectId, base: null, head: null, merges, restrictions: undefined }
		const head = await committedIndex(changeSets, config, idOrSlug, changeSetId, actor)
		if (head) return { ...lost, index: head, committed: true, uncommitted }
		const index = uncommitted ?? await changeSets.read(idOrSlug, changeSetId, actor, reader => reader.derivedIndex(config))
		return { ...lost, index, committed: false, uncommitted: undefined }
	}
}

/** 變更集 head 的索引；head 在 Git 裡也讀不到時是 undefined。 */
async function committedIndex(changeSets: ChangeSetService, config: WorkspaceIndexConfig, idOrSlug: string, changeSetId: string, actor: ProjectActor): Promise<DerivedIndex | undefined> {
	try { return await changeSets.read(idOrSlug, changeSetId, actor, reader => reader.headIndex(config)) }
	catch (error) {
		if (error instanceof ChangeSetError && error.code === 'change_set.unavailable') return undefined
		throw error
	}
}

/** merge 的檢查裡 git 失敗（例如逾時）時是 undefined，不讓整個 `validate` 失敗：這時只是不知道擋不擋。細節已經寫進伺服器的 log。 */
async function unlessGitFails<T>(work: () => Promise<T>): Promise<T | undefined> {
	try { return await work() }
	catch (error) {
		if ((error instanceof ChangeSetError && error.code === 'change_set.git_failed') || error instanceof WorkspaceSettingsError) return undefined
		throw error
	}
}

/** 變更集現在的 base 和 head，和它還開不開著；讀不到（例如剛刪掉）時是 undefined。 */
async function current(changeSets: ChangeSetService, idOrSlug: string, changeSetId: string, actor: ProjectActor): Promise<Readonly<{ open: boolean; base: string; head: string }> | undefined> {
	try {
		const { state, baseCommit, headCommit } = await changeSets.view(idOrSlug, changeSetId, actor)
		return { open: state === 'open', base: baseCommit, head: headCommit }
	}
	catch { return undefined }
}

/** 索引和 merge 的檢查看的都是現在的 base 和 head。讀不到 base 時沒有東西可以比，本來就不說擋不擋。 */
function sameContent(content: ValidatedContent, now: Readonly<{ base: string; head: string }>): boolean {
	const record = content.restrictions?.record
	return content.base === null || (content.base.commit === now.base && content.head === now.head && (!record || (record.baseCommit === now.base && record.headCommit === now.head)))
}

/** 擋 merge 的那幾筆和 `mergeBlocked`；不知道而且要說明原因時帶 `note`。 */
type Judgement = Readonly<{ blocking: ReadonlySet<ValidationDiagnostic>; blocked: boolean | null; note?: ValidationDiagnostic | undefined }>
const unknown = (message: string): ValidationDiagnostic => ({ level: 'advisory', kind: 'checkIncomplete', code: 'validation.merge_unknown', path: '/', message })
const UNKNOWN_CHANGING = unknown('The change set kept changing while it was validated, so whether its content blocks the merge is not known. Validate again.')
const UNKNOWN_GIT = unknown('Git failed while the checks the merge makes were read, so whether the content blocks the merge is not known. Validate again; if it keeps failing, the server log has the details.')

/** 擋 merge 的（22 §3）：merge 的同一份比對和檢查，扣掉同一個判斷找出的豁免。 */
async function judge({ projectId, base, committed, merges, restrictions }: ValidatedContent, checked: ChangeSetCheck): Promise<Judgement> {
	// 讀不到 base 時一律還不知道（D547 (2)）；commit 過的 `error` 不論 base 是什麼都會擋，照樣標出來。矛盾是不是新造成的、其他檢查的結果都要有 base 才知道。
	if (!base) return { blocking: new Set(committed ? blocksMerge(checked.diagnostics) : []), blocked: null }
	const merge = checked.compared?.merge
	const errors = [...(restrictions?.listed ?? []).map(item => item.diagnostic), ...blocksMerge(checked.diagnostics)]
	const contradictions = merge?.contradictions ?? []
	let waived: ReadonlySet<ValidationDiagnostic> | undefined = new Set()
	if (merge && merges) {
		if (!restrictions) waived = undefined
		else if (contradictions.length > 0) waived = await unlessGitFails(() => merges.waivedContradictions(projectId, restrictions.record, merge))
	}
	// 不知道有沒有豁免時，不能說矛盾會擋。
	const known = waived
	const blocking = new Set([...errors, ...(known ? contradictions.filter(item => !known.has(item)) : [])])
	if (blocking.size > 0) return { blocking, blocked: true }
	if (!known) return { blocking, blocked: null, note: UNKNOWN_GIT }
	return { blocking, blocked: merge && restrictions && merge.open.length === 0 ? false : null }
}

async function report({ index, base, uncommitted, restrictions }: ValidatedContent, checked: ChangeSetCheck, { blocking, blocked, note }: Judgement): Promise<WorkspaceValidationReport> {
	const listed = restrictions?.listed ?? []
	const only = uncommitted ? await onlyUncommitted(uncommitted, checked.diagnostics) : []
	const diagnostics = [...(note ? [note] : []), ...listed.map(item => item.diagnostic), ...checked.diagnostics, ...only]
	const annotated = await annotateDiagnostics(index, diagnostics, [...(note ? [false] : []), ...listed.map(item => item.preExisting), ...(checked.compared?.preExisting ?? [])], { blocking, uncommitted: new Set(only) })
	return {
		diagnostics: annotated,
		summary: summarizeValidation(diagnostics),
		mergeBlocked: blocked,
		base: base?.commit ?? null,
		preExisting: base ? summarizeValidation(annotated.filter(item => item.preExisting)) : null,
		checks: await checksView(index, { open: checked.gate.open, done: checked.gate.counts.done, skipped: checked.gate.counts.skipped, baseOpen: checked.baseOpen, mergeOpen: new Set(checked.compared?.merge.open.map(claimMark)).size }),
	}
}

/** 只有 worktree 裡還沒 commit 的內容才有的診斷。 */
async function onlyUncommitted(worktree: DerivedIndex, committed: readonly ValidationDiagnostic[]): Promise<readonly ValidationDiagnostic[]> {
	const { diagnostics } = await checkedNow(worktree)
	const known = markPreExisting(diagnostics, committed, diagnosticMatchKey)
	return diagnostics.filter((_, position) => !known[position])
}

async function checksView(index: DerivedIndex, { open, done, skipped, baseOpen = [], mergeOpen = 0 }: Readonly<{ open: readonly OpenClaim[]; done: number; skipped: number; baseOpen?: readonly OpenClaim[]; mergeOpen?: number }>): Promise<ValidationChecks> {
	// 剛才要求了的還沒有開始算，狀態是排隊中。
	const stateOf = ({ status }: OpenClaim): OpenCheckView['state'] => status.state === 'running' || status.state === 'unavailable' ? status.state : 'queued'
	const count = (state: OpenCheckView['state']) => open.filter(claim => stateOf(claim) === state).length
	const listed = open.slice(0, OPEN_CHECK_LIST_LIMIT)
	const resourceOf = (id: string) => index.resolve(id)[0]
	const title = await nodeTitles(index, [...new Set(listed.map(claim => claim.node))].flatMap(id => resourceOf(id) ? [{ id, kind: resourceOf(id)!.kind }] : []))
	const pendingOnBase = baseOpen.filter(claim => claim.status.state !== 'unavailable').length
	return {
		complete: open.length === 0,
		total: done + skipped + open.length,
		done,
		running: count('running'),
		queued: count('queued'),
		unavailable: count('unavailable'),
		skipped,
		open: listed.map((claim) => {
			const resource = resourceOf(claim.node)
			return {
				node: claim.node,
				path: claim.path,
				...(claim.target === undefined ? {} : { target: claim.target }),
				claim: claim.subject.kind as OpenCheckView['claim'],
				state: stateOf(claim),
				...(resource ? { resource: { kind: resource.kind, id: claim.node, title: title({ id: claim.node, kind: resource.kind }) } } : {}),
			}
		}),
		...(pendingOnBase > 0 ? { baseOpen: pendingOnBase } : {}),
		...(mergeOpen > 0 ? { mergeOpen } : {}),
	}
}

/** 公式、Predicate、性質和狀態模型的主張的位置換成 key 檢視的名稱（D353：寫入的回應一律用名稱位置）。 */
function atKey(claim: OpenClaim): OpenClaim {
	const { subject } = claim
	if (subject.kind !== 'definition' && subject.kind !== 'stateClaim') return claim
	const key = subject.kind === 'stateClaim' ? ruleClaims(claim.world.rule(subject.rule)?.data.expression).find(item => item.id === subject.claim)?.key : claim.world.definition(subject.id)?.element.key ?? claim.world.property(subject.id)?.element.key
	return key === undefined ? claim : { ...claim, path: [...claim.path.split('/').slice(0, 3), key].join('/') }
}

/** 沒有寫入：沒有影響到任何主張。 */
export const NOTHING_CHECKED: ValidationChecks = Object.freeze({ complete: true, total: 0, done: 0, running: 0, queued: 0, unavailable: 0, skipped: 0, open: [] })

/** 算不出這次寫入影響到哪些主張時（例如讀不到 Git）：不能說都有結果。 */
export const UNKNOWN_CHECKS: ValidationChecks = Object.freeze({ complete: false, total: 0, done: 0, running: 0, queued: 0, unavailable: 0, skipped: 0, open: [] })

/**
 * 一次寫入影響到的主張現在算到哪裡（寫入的回應，D499）：寫到的資源（`written`）自己的，加上寫入之前沒有的、或讀到的內容變了的（`claimMark`），所以包含讀到它的別的 Rule。
 * `view` 的 `also` 是這次回應的診斷裡沒有的主張：這裡看的時候沒有列到的也列出來，診斷少列時不會說都有結果。
 */
export async function writtenChecks(before: DerivedIndex, after: DerivedIndex, written: ReadonlySet<string>): Promise<Readonly<{ view: (also: readonly OpenClaim[]) => Promise<ValidationChecks> }>> {
	const known = await indexClaimMarks(before)
	const gate = claimGate('now')
	await claimDiagnostics(after, gate)
	// 沒有鍵（沒有裝執行的地方）又不是超過上限的，看不出有沒有影響到：算進來，不能因為不知道就說一個都沒有。
	// 狀態模型的主張讀整份規格，改什麼都要重算：只列寫到的 Rule 自己的（17 §9.4〔共識：D593〕）。
	const affected = ({ key, ...claim }: SeenClaim) => written.has(claim.node) || (claim.subject.kind !== 'stateClaim' && (key === undefined ? claim.skipped !== true : !known.has(claimMark({ ...claim, key }))))
	const seen = gate.seen.filter(affected)
	const open = gate.open.filter(affected)
	const placeOf = (claim: OpenClaim) => JSON.stringify([claim.node, claim.path, claim.target ?? null])
	return {
		view: (also) => {
			const places = new Set(open.map(placeOf))
			const more = also.filter(claim => !places.has(placeOf(claim)))
			const done = seen.filter(claim => claim.skipped !== true).length
			return checksView(after, { open: [...open, ...more].map(atKey), done: Math.max(done - more.length, 0), skipped: seen.length - done })
		},
	}
}
