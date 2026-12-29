import { diagnostics } from '../../logging/diagnostics'
import type { AuditActor } from '../../platform/accounts/audit'
import {
	ApprovalError,
	ApprovalRulesError,
	evaluateApprovals,
	otherContent,
	resolveApprovalRules,
	roleCategories,
	staleApproval,
	type ApprovalConditionSetting,
	type ApprovalEvaluation,
	type ApprovalRulesSource,
	type ApprovalSettings,
	type ApprovalStore,
	type ApprovalView,
	type ApproverState,
	type ProjectRoleInfo,
	type ResolvedApprovalRules,
	type StoredApproval,
} from '../../platform/change-sets/approvals'
import { ChangeSetError, UNKNOWN_CATEGORY, type ChangeSetRecord, type ChangeSetStore } from '../../platform/change-sets/store'
import type { Via } from '../../platform/change-sets/trailers'
import { isCommitId } from '../../platform/git/change-sets'
import { CONTENT_CATEGORIES, type ContentCategory } from '../../platform/projects/permissions'
import type { ApprovalCondition as WorkspaceApprovalCondition } from '../../platform/workspace/settings'
import type { WorkspaceSettingsRead, WorkspaceSettingsService } from './workspace-settings'
import { ProjectError, type ProjectActor, type ProjectService } from '../../platform/projects/service'
import { projectRefusal, ProjectStateError, type ProjectOperation } from '../../platform/projects/state'
import type { TokenService } from '../../platform/projects/tokens'
import type { ChangeSetService } from './change-sets'
import type { ProjectWriteGate } from './write-gate'

/**
 * 核准的服務（P0-12；22 §1.2、§2、§2.1，23 §3 第 8 點、§5，29 §8；D23、D85、D124、D143、D145、D166、D173、D177、D178、
 * D182、D197）。規則和計數在 `src/platform/change-sets/approvals.ts`；這裡是權限、專案狀態、鎖和介面。
 *
 * **誰能核准**：登入的成員（Workbench 的 session），或擁有者的個人 token（22 §1.2、§2：用個人 token 透過 API 核准時，trailer
 * 標明 `via personal-token:<id>`）。Agent token 一律不行（核准不能授予 Agent token，22 §1.1；MCP 也不提供核准的工具，22 §2）。
 * 權限每次重新計算：成員資格和職責每次讀資料庫，token 用 `recheck`（政策禁止個人 token 帶核准權限時，它的權限裡就沒有
 * `<分類>.approve`，D85）。不是成員的人一律得到 `project.not_found`。
 *
 * **核准**（{@link ApprovalService.approve}）帶審查人看到的寫入序號和目標世代，以及這次代表哪些職責（D177）。拒絕的情況：
 * - 變更集是草稿（D132、D145）或已經關閉；寫入序號或目標世代和目前的不同，或帶來的 `headCommit` 不是目前這個寫入序號有過的（資料庫從備份還原
 *   之後序號會重複；`approval.stale`，D182）；
 * - 勾選的職責不是自己目前擁有的（`approval.role_not_held`）；
 * - 沒有任何變更集改到的分類的核准權限（`auth.scope_denied`）；變更集沒有改到任何分類（`approval.nothing_to_approve`）；
 * - 勾選的某個職責不會算進任何分類：設定成「核准人必須不是作者」而那些分類都是自己寫的（`approval.self_approval`，D23、
 *   D178），或職責沒有改到的分類的核准權限（`approval.role_not_applicable`）；
 * - 讀不到目標分支上的核准規則（`approval.rules_unavailable`）。目標分支上的設定讀不到或不合法、但有最後一份有效設定時用那一份
 *   （D225），不拒絕。
 * 同一個人再核准一次就取代原本的核准。核准人可以撤回自己的核准，不能撤回別人的（{@link ApprovalService.withdraw}，D212）。撤回和核准
 * 的限制一樣（D546 (1)）：登入的人，或帶任何一個分類的核准權限的個人 token；登入的人不必還有核准權限。
 * 核准前先照 Git 補齊變更集（`reconcileHeld`）：中斷的寫入讓寫入序號加一，看過舊版本的核准就過時。核准人被移出專案或帳號
 * 被停用時，他的核准在那個交易裡刪掉（`approval-rows.ts` 的 `deleteMemberApprovals`，〔推得：D123、D177〕）。
 *
 * **專案狀態**：`changeset.approve`（未初始化也開放，給初始化變更集，29 §8；封存和認證失效時暫停，D197）。核准和撤回在
 * 變更集的鎖和寫入閘門裡進行：和同一個變更集的寫入、同步、改目標依序執行，封存之後沒有核准落地。
 *
 * **merge 時重新計算**（{@link ApprovalService.evaluateForMerge}，P0-13 在持有變更集的鎖時呼叫）：規則用目標分支當下的版本，
 * 核准人用當下的職責和權限（D177）。變更集的 ref 不是紀錄裡的 head 時不通過（`approval.not_reconciled`），不只靠呼叫端先
 * `syncHeld`。
 */

/** 一次最多勾幾個職責。 */
export const APPROVAL_ROLES_MAX = 32

/**
 * 目標分支上 Workspace 設定（P0-15 的 `rulesAt` 結果）轉成核准規則（D124、D166、D225）：
 * - `absent`（目標分支上還沒有 Workspace，初始化變更集）：undefined，全部用預設值。`rulesAt` 只在未初始化的專案，或目標不是專案
 *   預設分支時回傳 `absent`；「正常」專案的預設分支上 Workspace 不見、又沒有最後一份有效設定時是 `invalid`（23 §2〔推得：D181、D225〕），
 *   不會走到這裡；
 * - `valid`：`allowSelfApproval` → `selfApproval`，`distinctApprovers` 照用，`rules` 的 `{ kind, roleId?, count }` → 條件；
 *   這是最後一份有效設定（`fallback`，D225）時帶上 `lastValid`（commit 和記下的時間），核准的計算標出來；
 * - `missing_ref`（目標分支不在遠端）、`unopenable`、`unsupported`、`invalid`（沒有最後一份有效設定可以用）：丟出
 *   {@link ApprovalRulesError}，訊息帶狀態和第一個診斷碼，核准拒絕、merge 時的計算不通過（fail closed）。
 */
export function approvalRulesFromWorkspace(read: WorkspaceSettingsRead): ApprovalSettings | undefined {
	if (read.state === 'absent') return undefined
	if (read.state !== 'valid') {
		const first = 'diagnostics' in read ? read.diagnostics[0] : undefined
		throw new ApprovalRulesError(`the Workspace settings on ${read.branch ?? 'the target branch'} are ${read.state.replace('_', ' ')}${first ? ` (${first.code} ${first.path})` : ''}`)
	}
	const { allowSelfApproval, distinctApprovers, rules } = read.settings.approvals
	const categories: Partial<Record<ContentCategory, ApprovalConditionSetting[]>> = {}
	for (const [category, conditions] of Object.entries(rules) as [ContentCategory, readonly WorkspaceApprovalCondition[]][])
		categories[category] = conditions.map(condition => condition.kind === 'role' ? { roleId: condition.roleId, count: condition.count } : { count: condition.count })
	return { selfApproval: allowSelfApproval ? 'allow' : 'deny', distinctApprovers, categories, ...(read.fallback ? { lastValid: { commit: read.commit, recordedAt: read.fallback.recordedAt } } : {}) }
}

/**
 * 核准規則的來源：讀目標分支上的 Workspace 設定（`rulesAt(projectId, targetBranch)`，D166），不是變更集自己的內容，所以變更集
 * 不能放寬自己的規則；目標分支上的設定讀不到或不合法時用那個分支最後一份有效設定（D225）。`rulesAt` 會拿專案 git 鎖的共用區段：
 * 呼叫端（核准、狀況查詢、`evaluateForMerge`）**不能**持有 git 鎖。
 */
export function workspaceApprovalRules(settings: Pick<WorkspaceSettingsService, 'rulesAt'>): ApprovalRulesSource {
	return async (projectId, targetBranch) => approvalRulesFromWorkspace(await settings.rulesAt(projectId, targetBranch))
}

export type ApprovalServiceOptions = Readonly<{
	projects: () => Promise<ProjectService>
	changeSets: () => Promise<ChangeSetStore>
	approvals: () => Promise<ApprovalStore>
	tokens?: () => Promise<TokenService>
	changeSetService: () => ChangeSetService
	writeGate: ProjectWriteGate
	/** 目標分支上 Workspace 設定的核准規則（D166；伺服器用 {@link workspaceApprovalRules}）。呼叫時不持有 git 鎖。 */
	rules: ApprovalRulesSource
}>

/** `headCommit` 是審查人看到的變更集的 `headCommit`；沒給時只比寫入序號和目標世代。 */
export type ApproveInput = Readonly<{ writeSequence: unknown; targetGeneration: unknown; roleIds: unknown; headCommit?: unknown }>

export type ApprovalService = Readonly<{
	/** 核准的狀況：改到的分類、每個分類的條件、每份核准算進哪些分類（所有成員和這個專案的 token 都能讀）。 */
	status(idOrSlug: string, id: string, actor: ProjectActor): Promise<ApprovalEvaluation>
	approve(idOrSlug: string, id: string, input: ApproveInput, actor: ProjectActor): Promise<Readonly<{ approval: ApprovalView; evaluation: ApprovalEvaluation }>>
	withdraw(idOrSlug: string, id: string, actor: ProjectActor): Promise<Readonly<{ evaluation: ApprovalEvaluation }>>
	/**
	 * merge 前重新計算（D177；P0-13 的合併前限制「核准規則」）。呼叫端已經持有變更集的鎖（`withChangeSetLock`）、在寫入閘門裡、
	 * 檢查過專案狀態，並已經同步（`syncHeld`），所以這裡不再取得變更集的鎖。呼叫端**不能**持有專案的 git 鎖：讀目標分支上的
	 * 規則（`workspaceSettings.readAt`）會拿 git 鎖的共用區段，git 鎖不巢狀取得。回傳的 `approvedBy` 是 trailer 的 `Approved-By`。
	 */
	evaluateForMerge(projectId: string, id: string): Promise<ApprovalEvaluation>
}>

type Approver = Readonly<{
	accountId: string
	via: Via
	displayName: string
	tokenType: 'agent' | 'personal' | null
	roleIds: readonly string[]
	permissions: readonly string[]
	audit: AuditActor
}>

type EvaluationContext = Readonly<{
	record: ChangeSetRecord
	touched: readonly ContentCategory[]
	unclassified: readonly string[]
	/** 變更集的 Git ref 不是紀錄裡的 head（中斷的寫入還沒補齊）。 */
	unrecordedHead: boolean
	roles: readonly ProjectRoleInfo[]
	rules: ResolvedApprovalRules | Readonly<{ unavailable: string }>
	authors: readonly Readonly<{ accountId: string; category: string }>[]
}>

function isUuidLike(value: string): boolean {
	return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value)
}

function nonNegativeInteger(raw: unknown, name: string): number {
	if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) throw new ApprovalError('approval.invalid_input', `${name} is the non-negative integer shown with the change set you reviewed.`)
	return raw
}

function normalizeRoleIds(raw: unknown): readonly string[] {
	if (!Array.isArray(raw) || raw.length === 0 || raw.length > APPROVAL_ROLES_MAX || raw.some(id => typeof id !== 'string' || id === ''))
		throw new ApprovalError('approval.invalid_input', `Tick the roles you approve as: a list of 1 to ${APPROVAL_ROLES_MAX} role IDs (D177).`)
	return [...new Set(raw as string[])]
}

export function createApprovalService(options: ApprovalServiceOptions): ApprovalService {
	const notFound = () => new ProjectError('project.not_found', 'No such project, or you are not a member of it.')

	async function requireProjectId(idOrSlug: string): Promise<string> {
		const project = await (await options.projects()).findProject(idOrSlug)
		if (!project) throw notFound()
		return project.id
	}

	async function assertState(projectId: string, operation: ProjectOperation): Promise<void> {
		const state = await (await options.projects()).projectState(projectId)
		if (!state || state.deleted) throw notFound()
		const refusal = projectRefusal(state, operation)
		if (refusal) throw new ProjectStateError(refusal)
	}

	/**
	 * 操作的人現在在這個專案的職責和權限（每次讀資料庫；token 重新計算，22 §1.2）。不是成員、token 不屬於這個專案或已經
	 * 失效時當成找不到專案。
	 */
	async function resolveApprover(projectId: string, actor: ProjectActor): Promise<Approver> {
		if (actor.kind !== 'account') throw notFound()
		if (actor.via) {
			if (actor.via.projectId !== projectId || !options.tokens) throw notFound()
			const checked = await (await options.tokens()).recheck(actor.via.tokenId, projectId)
			if (!checked.ok) throw notFound()
			const identity = checked.identity
			return { accountId: identity.account.id, via: `${identity.type}-token:${identity.tokenId}`, displayName: identity.account.displayName, tokenType: identity.type, roleIds: identity.memberRoleIds, permissions: identity.permissions, audit: actor }
		}
		const membership = await (await options.projects()).membership(projectId, actor.accountId)
		if (!membership) throw notFound()
		const displayName = await (await options.changeSets()).accountDisplayName(actor.accountId) ?? actor.accountId
		return { accountId: actor.accountId, via: '', displayName, tokenType: null, roleIds: membership.roleIds, permissions: membership.permissions, audit: actor }
	}

	/** Agent token 不能核准（22 §1.1、§1.2：核准不能授予 Agent token），即使它的權限裡不知為何有核准權限。 */
	function refuseAgentToken(who: Approver): void {
		if (who.tokenType === 'agent') throw new ApprovalError('approval.agent_token', 'Agent tokens cannot approve change sets (22 §1.2). Approve in the Workbench, or with a personal token through the API.')
	}

	/**
	 * 透過個人 token 撤回時，那個 token 現在要有任何一個分類的核准權限（D546 (1)）。不看變更集改到哪些分類：核准之後內容可能換過，
	 * 撤回的是自己的整份核准。
	 */
	function requireApproveKey(who: Approver): void {
		const keys = CONTENT_CATEGORIES.map(category => `${category}.approve`)
		if (who.tokenType !== null && !keys.some(key => who.permissions.includes(key)))
			throw new ProjectError('auth.scope_denied', 'Withdrawing an approval with a personal token needs the approve permission of at least one category on that token (D546). Withdraw it signed in to the Workbench, or use a token that can approve.', { requiredKeys: keys })
	}

	async function requireChangeSet(projectId: string, id: string, open: boolean): Promise<ChangeSetRecord> {
		const record = isUuidLike(id) ? await (await options.changeSets()).get(projectId, id) : undefined
		if (!record) throw new ChangeSetError('change_set.not_found', `No change set ${JSON.stringify(id)} in this project.`)
		if (open && record.state !== 'open') throw new ChangeSetError('change_set.closed', `The change set is ${record.state}; only an open change set can be approved.`)
		return record
	}

	/** 核准人現在的狀態（D177：merge 時用當下的權限）。透過個人 token 的核准用那個 token 當下的權限（22 §1.2、D85）。 */
	async function approverState(projectId: string, approval: StoredApproval): Promise<ApproverState> {
		const token = /^(agent|personal)-token:(.+)$/u.exec(approval.via)
		if (token) {
			if (token[1] !== 'personal' || !options.tokens) return { active: false, reason: 'token_inactive' }
			const checked = await (await options.tokens()).recheck(token[2]!, projectId)
			if (!checked.ok || checked.identity.type !== 'personal' || checked.identity.account.id !== approval.accountId) return { active: false, reason: 'token_inactive' }
			return { active: true, roleIds: checked.identity.memberRoleIds, permissions: checked.identity.permissions }
		}
		const membership = await (await options.projects()).membership(projectId, approval.accountId)
		return membership ? { active: true, roleIds: membership.roleIds, permissions: membership.permissions } : { active: false, reason: 'not_member' }
	}

	async function contextOf(projectId: string, record: ChangeSetRecord): Promise<EvaluationContext> {
		const touched = await options.changeSetService().changedCategories(projectId, record)
		// 計算照的是紀錄裡的 base 到 head；ref 已經不是那個 head（寫入 commit 了、資料庫還沒記到）時，不能當成通過。
		const unrecordedHead = record.state === 'open' && await options.changeSetService().refHead(projectId, record.id) !== record.headCommit
		const roles = await (await options.approvals()).roles(projectId)
		let rules: EvaluationContext['rules']
		try {
			rules = resolveApprovalRules(await options.rules(projectId, record.targetBranch), roles)
		}
		catch (error) {
			// 讀不到或格式不對：fail closed（核准拒絕、merge 不通過）。設定本身的問題（ApprovalRulesError：狀態和診斷碼）放進回應
			// 和診斷；其他錯誤（例如 git 失敗）可能帶主機或路徑，只寫進伺服器的 log。
			const message = error instanceof Error ? error.message : String(error)
			diagnostics.warn(`specdesk: could not read the approval rules of project ${projectId} on ${record.targetBranch}${error instanceof ApprovalRulesError ? ' (invalid rules)' : ''}: ${message}`)
			rules = { unavailable: error instanceof ApprovalRulesError ? message : `the Workspace settings on ${record.targetBranch} could not be read` }
		}
		const authors = (await (await options.changeSets()).authors(record.id)).map(author => ({ accountId: author.accountId, category: author.category }))
		return { record, touched: touched.categories, unclassified: touched.unclassified, unrecordedHead, roles, rules, authors }
	}

	async function evaluate(projectId: string, context: EvaluationContext): Promise<ApprovalEvaluation> {
		const approvals = await (await options.approvals()).list(context.record.id)
		const approvers = new Map<string, ApproverState>()
		for (const approval of approvals) approvers.set(approval.id, await approverState(projectId, approval))
		return evaluateApprovals({
			writeSequence: context.record.writeSequence,
			targetGeneration: context.record.targetGeneration,
			categories: context.touched,
			unclassifiedPaths: context.unclassified,
			rules: context.rules,
			roles: context.roles,
			authors: context.authors,
			approvals,
			approvers,
			unrecordedHead: context.unrecordedHead,
		})
	}

	/** 在變更集的鎖和寫入閘門裡重新檢查專案狀態再執行（比照變更集的 `guarded`）。 */
	function guarded<T>(projectId: string, id: string, work: () => Promise<T>): Promise<T> {
		return options.changeSetService().withChangeSetLock(projectId, id, () => options.writeGate.shared(projectId, async () => {
			await assertState(projectId, 'changeset.approve')
			// merge 已經 push、結果還不明（P0-13）：核准也不能改，再推的那個 commit 的 trailer 已經寫好了核准人。
			const record = isUuidLike(id) ? await (await options.changeSets()).get(projectId, id) : undefined
			if (record?.state === 'open' && record.mergePending !== null)
				throw new ChangeSetError('change_set.merge_pending', 'A merge of this change set was pushed but its result is not confirmed yet; its approvals cannot change until it is settled.')
			return work()
		}))
	}

	async function status(idOrSlug: string, id: string, actor: ProjectActor): Promise<ApprovalEvaluation> {
		const projectId = await requireProjectId(idOrSlug)
		await resolveApprover(projectId, actor)
		await assertState(projectId, 'changeset.read')
		const record = await requireChangeSet(projectId, id, false)
		return evaluate(projectId, await contextOf(projectId, record))
	}

	async function approve(idOrSlug: string, id: string, input: ApproveInput, actor: ProjectActor): Promise<Readonly<{ approval: ApprovalView; evaluation: ApprovalEvaluation }>> {
		const projectId = await requireProjectId(idOrSlug)
		refuseAgentToken(await resolveApprover(projectId, actor))
		const writeSequence = nonNegativeInteger(input.writeSequence, 'writeSequence')
		const targetGeneration = nonNegativeInteger(input.targetGeneration, 'targetGeneration')
		const roleIds = normalizeRoleIds(input.roleIds)
		const headCommit = input.headCommit
		if (headCommit !== undefined && !isCommitId(headCommit)) throw new ApprovalError('approval.invalid_input', 'headCommit is the full commit ID shown with the change set you reviewed.')
		return guarded(projectId, id, async () => {
			const who = await resolveApprover(projectId, actor)
			refuseAgentToken(who)
			await requireChangeSet(projectId, id, true)
			// 先照 Git 補齊（中斷的寫入讓寫入序號加一），核准照補齊後的版本比對，不會算進資料庫還沒記到的內容（D182）。
			const record = await options.changeSetService().reconcileHeld(projectId, id)
			// 草稿和過時的核准先拒絕（其他檢查都照目前的內容，對沒看過的版本沒有意義）；記下核准的交易裡會鎖住變更集那一列再
			// 比對一次（`ApprovalStore.approve`）。持有變更集的鎖，這裡算的分類和作者和這份紀錄是同一個版本。
			if (record.draft) throw new ApprovalError('approval.draft', 'The change set is still a draft; it can be approved after it is marked ready for review (D132, D145).')
			if (record.writeSequence !== writeSequence || record.targetGeneration !== targetGeneration) throw staleApproval(record.writeSequence, record.targetGeneration)
			// 資料庫還原過時序號會重複：再比審查人看到的 head。
			if (headCommit !== undefined && !await (await options.changeSets()).hadHead(record, headCommit)) throw otherContent(headCommit)
			const context = await contextOf(projectId, record)
			if ('unavailable' in context.rules) throw new ApprovalError('approval.rules_unavailable', `The approval rules on the target branch could not be read (${context.rules.unavailable}), so approvals are paused until they are fixed.`)
			const roles = new Map(context.roles.map(role => [role.id, role]))
			const missing = roleIds.filter(roleId => !who.roleIds.includes(roleId) || !roles.has(roleId))
			if (missing.length > 0) throw new ApprovalError('approval.role_not_held', `You can only approve as roles you hold in this project; you do not hold ${missing.map(roleId => JSON.stringify(roleId)).join(', ')} (D177).`)
			if (context.touched.length === 0) throw new ApprovalError('approval.nothing_to_approve', 'The change set changes nothing that approval rules cover.')
			if (!context.touched.some(category => who.permissions.includes(`${category}.approve`)))
				throw new ProjectError('auth.scope_denied', `Approving this change set needs the approve permission of a category it changes (${context.touched.map(category => `\`${category}.approve\``).join(', ')}).`, { requiredKeys: context.touched.map(category => `${category}.approve`) })
			const authored = new Set<ContentCategory>()
			for (const author of context.authors.filter(item => item.accountId === who.accountId)) {
				if (author.category === UNKNOWN_CATEGORY) for (const category of context.touched) authored.add(category)
				else if ((context.touched as readonly string[]).includes(author.category)) authored.add(author.category as ContentCategory)
			}
			const state: ApproverState = { active: true, roleIds: who.roleIds, permissions: who.permissions }
			const counted = new Set<ContentCategory>()
			for (const roleId of roleIds) {
				const outcome = roleCategories({ roleId, state, roles, touched: context.touched, authored, selfApproval: context.rules.selfApproval })
				if (outcome.reason === 'self_authored')
					throw new ApprovalError('approval.self_approval', `This project requires approvers who are not the authors (D23): you wrote ${outcome.selfAuthored.join(', ')} in this change set, so approving as ${JSON.stringify(roles.get(roleId)!.name)} would not count (D178).`)
				if (outcome.categories.length === 0)
					throw new ApprovalError('approval.role_not_applicable', `The role ${JSON.stringify(roles.get(roleId)!.name)} cannot approve any category this change set changes (${context.touched.join(', ')}); untick it (D177).`)
				for (const category of outcome.categories) counted.add(category)
			}
			const store = await options.approvals()
			const stored = await store.approve(projectId, id, {
				accountId: who.accountId,
				via: who.via,
				displayName: who.displayName,
				writeSequence,
				targetGeneration,
				roles: roleIds.map(roleId => ({ roleId, roleName: roles.get(roleId)!.name })),
				categories: [...counted],
			}, who.audit)
			const evaluation = await evaluate(projectId, context)
			return { approval: evaluation.approvals.find(approval => approval.id === stored.id)!, evaluation }
		})
	}

	async function withdraw(idOrSlug: string, id: string, actor: ProjectActor): Promise<Readonly<{ evaluation: ApprovalEvaluation }>> {
		const projectId = await requireProjectId(idOrSlug)
		const allowed = (who: Approver): Approver => {
			refuseAgentToken(who)
			requireApproveKey(who)
			return who
		}
		allowed(await resolveApprover(projectId, actor))
		return guarded(projectId, id, async () => {
			const who = allowed(await resolveApprover(projectId, actor))
			const record = await requireChangeSet(projectId, id, true)
			await (await options.approvals()).withdraw(projectId, id, who.accountId, who.audit)
			return { evaluation: await evaluate(projectId, await contextOf(projectId, record)) }
		})
	}

	async function evaluateForMerge(projectId: string, id: string): Promise<ApprovalEvaluation> {
		const record = await requireChangeSet(projectId, id, true)
		return evaluate(projectId, await contextOf(projectId, record))
	}

	return Object.freeze({ status, approve, withdraw, evaluateForMerge })
}
