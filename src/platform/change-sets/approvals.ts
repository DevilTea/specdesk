import type { Kysely, Transaction } from 'kysely'

import { generateUuidV7 } from '../../domain/uuid-v7'
import { recordProjectOperation, type AuditActor } from '../accounts/audit'
import type { ChangeSetApprovalsTable, PlatformSchema } from '../database/schema'
import { lockLiveProject } from '../projects/operation-log'
import { CONTENT_CATEGORIES, type ContentCategory } from '../projects/permissions'
import { ProjectError } from '../projects/service'
import { APPROVAL_CONDITIONS_MAX, APPROVAL_COUNT_MAX } from '../workspace/settings'
import { ChangeSetError, UNKNOWN_CATEGORY } from './store'
import type { TrailerIdentity, Via } from './trailers'

/**
 * 核准（P0-12；22 §2.1，23 §3 第 8 點、§5；D23、D124、D143、D166、D173、D177、D178、D182、D211、D212）：規則、計數和儲存。權限、鎖和
 * 專案狀態在 `src/server/projects/approvals.ts`。
 *
 * **規則**寫在 Workspace 設定，以目標分支上的版本為準（D124、D166），由 {@link ApprovalRulesSource} 讀出來：
 * - 每個分類可以列出多個條件，全部滿足才算通過：「N 位有這個分類核准權限的人」或「有某個職責的 N 位」（D124）；
 * - 沒有列出的分類照預設：變更集改到的每個分類各需要 1 位有那個分類核准權限的人，主題和草圖是 0（D124、D143）；
 * - 規則用職責的內部 ID 引用職責；解析不到、或職責沒有那個分類的核准權限時，那個條件改成「N 位有這個分類核准權限的人」，
 *   並標出規則需要修改（D173、〔推得：D173〕）；一個分類最多 {@link APPROVAL_CONDITIONS_MAX} 個條件；
 *   這種條件和本來的權限條件一起取最大的人數，不相加；本來的權限條件照舊相加（D546 (3)，{@link conditionSlots}）；
 * - 能不能核准自己的變更（D23，預設允許）：設成 `deny` 時，那個分類的作者對那個分類的核准不算（D178）。作者照
 *   `change_set_authors`：在那個分類寫過資源的人，token 寫的算擁有者寫的（D85）；`*`（從備份還原、不知道分類）算作
 *   變更集改到的每個分類的作者（23 §3 第 7 點〔推得：D184〕）；
 * - 同一分類的多個條件要不要由不同的人滿足（D177，預設關閉）。
 * - 目標分支上的設定讀不到或不合法時，規則來自服務記下的這個分支最後一份有效設定（D225，`lastValid`），照樣套用；計算結果帶
 *   `rules.lastValid` 和提醒 `approval.rules_from_last_valid`。從來沒有讀到有效設定時讀不到規則，照舊 fail closed。
 *
 * **以職責身分核准**（D177）：核准時勾選代表哪些職責；一個（核准，職責）算進「這個職責有核准權限、核准人現在也有那個
 * 分類的核准權限、變更集有改到」的分類（{@link roleCategories}）。計數（{@link evaluateApprovals}）：
 * - 「N 位有核准權限的人」：同一個人只算一次（D177），即使勾了好幾個涵蓋這個分類的職責；同一分類有好幾個權限條件時，
 *   合起來也只算一次（寫成兩個「1 位」和寫成「2 位」一樣，〔推得：D177〕）；
 * - 「有某個職責的 N 位」：勾了那個職責的人；
 * - 開關關閉時，一個人可以用**不同的**職責滿足同一分類的不同條件（D177 的例子）；一個（人，職責）在同一分類只填一個
 *   條件（D211）。開關打開時，同一分類裡每個人只填一個條件。都用最大流（{@link maxAssignment}）找出最好的分配，不受條件
 *   和核准的順序影響。
 *
 * **作廢**：核准帶審查人看到的寫入序號和目標世代，兩者都要和變更集目前的相同才收（23 §3 第 8 點）；之後寫入、解衝突、
 * 補齊、重建或改目標時，同一個交易裡刪掉（`approval-rows.ts`），計數時也只算兩者都相同的核准。
 *
 * **merge 時重新計算**（D177）：用核准人當下的職責和權限（透過個人 token 的核准用那個 token 當下的權限，token 撤銷、到期
 * 或政策禁止它帶核准權限時就不算，〔推得：D85、D177〕），規則用目標分支當下的版本。核准人被移出專案或帳號被停用時，他的
 * 核准在同一個交易裡刪掉，重新加入也不會回來（〔推得：D123、D177〕，`approval-rows.ts`）。核准人可以撤回自己的核准（D212）。
 *
 * **改到的分類**照變更集相對 base 的差異推出（`categories.ts`）；對不到分類的檔案沒有人能核准，merge 時的計算不通過
 * （〔推得：D70、D124〕，診斷碼 `approval.unknown_resource`）。變更集的 Git ref 不是資料庫記的 head（中斷的寫入還沒補齊）時
 * 也不通過（`approval.not_reconciled`）。
 *
 * **trailer**（`approvedBy`）：merge 當下還有效（寫入序號和目標世代相符）的每份核准、每個勾選的職責各一行；`for` 是那份
 * 核准有資格算進的分類，一個都沒有時寫 `for -`（`trailers.ts` 的 `formatApprovedBy`）〔推得：D129〕。
 */

/** 一個核准條件（D124）：`roleId` 省略時是「N 位有這個分類核准權限的人」，否則是「有這個職責的 N 位」。 */
export type ApprovalConditionSetting = Readonly<{ count: number; roleId?: string }>

/**
 * Workspace 設定裡和核准有關的部分（D23、D124、D143、D177），以目標分支上的版本為準（D166）。P0-15 從 Workspace 設定讀出來，
 * 透過 {@link ApprovalRulesSource} 交給這裡；欄位省略時用預設值（{@link resolveApprovalRules}）。
 */
export type ApprovalSettings = Readonly<{
	/** D23：`allow`（預設）或 `deny`（核准人必須不是那個分類的作者，D178）。 */
	selfApproval?: 'allow' | 'deny'
	/** D177：同一分類的多個條件要由不同的人滿足；預設 false。 */
	distinctApprovers?: boolean
	/** 每個分類的條件。列出的分類照列出的條件（空陣列、或 N 都是 0，就是不需要核准）；沒有列出的分類照預設（D124、D143）。 */
	categories?: Readonly<Partial<Record<ContentCategory, readonly ApprovalConditionSetting[]>>>
	/**
	 * 目標分支上的設定讀不到或不合法，這些規則來自服務記下的最後一份有效設定（D225）：讀到它的 commit、記下的時間（Unix 毫秒）。
	 * 規則照樣套用，計算結果標出來（`approval.rules_from_last_valid`）。
	 */
	lastValid?: Readonly<{ commit: string; recordedAt: number }>
}>

/**
 * 讀一個專案在某個目標分支上的核准規則（D124、D166）。伺服器的實作是 `src/server/projects/approvals.ts` 的
 * `workspaceApprovalRules`（讀 P0-15 的 Workspace 設定）。
 * - 回傳 undefined：目標分支上還沒有 Workspace（初始化變更集），或 Workspace 設定沒有寫核准規則，全部用預設值；
 * - 丟出錯誤：讀不到或格式不對，核准時拒絕（`approval.rules_unavailable`），merge 時的計算視為不通過（fail closed）。
 *
 * 讀的是最近一次 fetch 時目標分支上的版本（`refs/remotes/origin/<目標分支>`），不是變更集自己的內容：變更集不能放寬
 * 自己的核准規則。
 */
export type ApprovalRulesSource = (projectId: string, targetBranch: string) => Promise<ApprovalSettings | undefined>

/** 預設不需要核准的分類（D143）：主題和草圖。 */
export const ZERO_APPROVAL_CATEGORIES: readonly ContentCategory[] = Object.freeze(['topic', 'sketch'])

/**
 * 一個條件最多要幾位、一個分類最多列幾個條件：和 Workspace 設定的驗證（P0-15，寫入時就拒絕）同一組上限，讀的時候再檢查
 * 一次（設定可能是在 specdesk 之外改的），也讓計數的規模有上限。
 */
export const APPROVAL_CONDITION_MAX_COUNT = APPROVAL_COUNT_MAX
export { APPROVAL_CONDITIONS_MAX }

/** 職責條件改成權限條件的原因（D173）：職責不存在，或存在但沒有那個分類的核准權限〔推得：D173〕。 */
export type UnresolvedRoleReason = 'role_missing' | 'role_lacks_permission'

export type ResolvedCondition
	= | Readonly<{ kind: 'permission'; count: number; /** 原本是職責條件、職責解析不到（D173）。 */ unresolvedRoleId?: string; unresolvedReason?: UnresolvedRoleReason }>
		| Readonly<{ kind: 'role'; count: number; roleId: string }>

export type ResolvedApprovalRules = Readonly<{
	source: 'workspace' | 'default'
	selfApproval: 'allow' | 'deny'
	distinctApprovers: boolean
	/** 每個分類的條件（N 是 0 的已經拿掉）。 */
	conditions: Readonly<Record<ContentCategory, readonly ResolvedCondition[]>>
	/** 規則來自最後一份有效設定（D225，{@link ApprovalSettings.lastValid}）。 */
	lastValid?: Readonly<{ commit: string; recordedAt: number }>
}>

export class ApprovalRulesError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'ApprovalRulesError'
	}
}

function defaultConditions(category: ContentCategory): readonly ResolvedCondition[] {
	return ZERO_APPROVAL_CATEGORIES.includes(category) ? [] : [{ kind: 'permission', count: 1 }]
}

/**
 * Workspace 設定的核准規則加上預設值，職責條件對照專案目前的職責：職責不存在，或存在但沒有那個分類的核准權限時，照
 * D173 改成權限條件（〔推得：D173〕：否則條件永遠滿足不了，修正規則的變更集也會卡死）。格式不對、一個分類列了超過
 * {@link APPROVAL_CONDITIONS_MAX} 個條件時丟出 {@link ApprovalRulesError}（呼叫端 fail closed）。
 */
export function resolveApprovalRules(settings: ApprovalSettings | undefined, roles: readonly ProjectRoleInfo[]): ResolvedApprovalRules {
	const roleById = new Map(roles.map(role => [role.id, role]))
	if (settings !== undefined && (typeof settings !== 'object' || settings === null)) throw new ApprovalRulesError('The approval rules are not an object.')
	const selfApproval = settings?.selfApproval ?? 'allow'
	if (selfApproval !== 'allow' && selfApproval !== 'deny') throw new ApprovalRulesError('selfApproval is allow or deny.')
	const distinctApprovers = settings?.distinctApprovers ?? false
	if (typeof distinctApprovers !== 'boolean') throw new ApprovalRulesError('distinctApprovers is true or false.')
	const configured = settings?.categories ?? {}
	if (typeof configured !== 'object' || configured === null) throw new ApprovalRulesError('categories is an object keyed by category ID.')
	for (const key of Object.keys(configured))
		if (!(CONTENT_CATEGORIES as readonly string[]).includes(key)) throw new ApprovalRulesError(`${JSON.stringify(key)} is not a content category (D130).`)
	const conditions = {} as Record<ContentCategory, readonly ResolvedCondition[]>
	for (const category of CONTENT_CATEGORIES) {
		const listed = Object.hasOwn(configured, category) ? configured[category] : undefined
		if (listed === undefined) {
			conditions[category] = defaultConditions(category)
			continue
		}
		if (!Array.isArray(listed)) throw new ApprovalRulesError(`The conditions of ${category} are a list.`)
		if (listed.length > APPROVAL_CONDITIONS_MAX) throw new ApprovalRulesError(`${category} lists ${listed.length} conditions; at most ${APPROVAL_CONDITIONS_MAX} are allowed.`)
		const resolved: ResolvedCondition[] = []
		for (const condition of listed as readonly ApprovalConditionSetting[]) {
			if (typeof condition !== 'object' || condition === null) throw new ApprovalRulesError(`A condition of ${category} is not an object.`)
			const { count, roleId } = condition
			if (!Number.isInteger(count) || count < 0 || count > APPROVAL_CONDITION_MAX_COUNT) throw new ApprovalRulesError(`A condition of ${category} needs a count from 0 to ${APPROVAL_CONDITION_MAX_COUNT}.`)
			if (roleId !== undefined && (typeof roleId !== 'string' || roleId === '')) throw new ApprovalRulesError(`A role condition of ${category} names the role by its ID.`)
			if (count === 0) continue
			if (roleId === undefined) {
				resolved.push({ kind: 'permission', count })
				continue
			}
			const role = roleById.get(roleId)
			if (role?.permissions.includes(`${category}.approve`)) resolved.push({ kind: 'role', count, roleId })
			// 解析不到的職責（被刪掉，或資料庫遺失後重建專案），或職責沒有這個分類的核准權限：改成「N 位有這個分類核准權限的人」
			// （D173、〔推得：D173〕）。
			else resolved.push({ kind: 'permission', count, unresolvedRoleId: roleId, unresolvedReason: role ? 'role_lacks_permission' : 'role_missing' })
		}
		conditions[category] = resolved
	}
	const lastValid = settings?.lastValid
	if (lastValid !== undefined && (typeof lastValid !== 'object' || lastValid === null || typeof lastValid.commit !== 'string' || !Number.isFinite(lastValid.recordedAt))) throw new ApprovalRulesError('lastValid names the commit and the time the last valid settings were recorded.')
	return Object.freeze({ source: settings === undefined ? 'default' : 'workspace', selfApproval, distinctApprovers, conditions: Object.freeze(conditions), ...(lastValid ? { lastValid: Object.freeze({ commit: lastValid.commit, recordedAt: lastValid.recordedAt }) } : {}) })
}

// ---- 計數 ----

export type ProjectRoleInfo = Readonly<{ id: string; name: string; permissions: readonly string[] }>

export type StoredApproval = Readonly<{
	id: string
	changeSetId: string
	accountId: string
	via: Via
	displayName: string
	writeSequence: number
	targetGeneration: number
	createdAt: number
	/** 勾選的職責和核准當時的名稱（22 §4.1 的 `as`）。 */
	roles: readonly Readonly<{ roleId: string; roleName: string }>[]
}>

/**
 * 核准人現在的狀態（D177：merge 時用當下的職責和權限重新計算）。`not_member`：已經不是專案的成員（或帳號停用）；
 * `token_inactive`：透過的個人 token 已經失效。
 */
export type ApproverState
	= | Readonly<{ active: true; roleIds: readonly string[]; permissions: readonly string[] }>
		| Readonly<{ active: false; reason: 'not_member' | 'token_inactive' }>

/** 一個（核准，職責）不算進任何分類的原因。 */
export type ApprovalRoleReason = 'stale' | 'not_member' | 'token_inactive' | 'role_deleted' | 'role_not_held' | 'self_authored' | 'not_applicable'

export type ApprovalRoleOutcome = Readonly<{
	roleId: string
	/** 核准當時的名稱（trailer 的 `as`）。 */
	roleName: string
	/** 職責目前的名稱；被刪掉時是 null。 */
	currentRoleName: string | null
	/** 算進的分類（依 D130 的順序）。 */
	categories: readonly ContentCategory[]
	/** 因為核准人是那個分類的作者而不算的分類（D23、D178）。 */
	selfAuthored: readonly ContentCategory[]
	/** `categories` 是空的時候的原因。 */
	reason: ApprovalRoleReason | null
}>

export type ApprovalView = Readonly<{
	id: string
	accountId: string
	displayName: string
	via: Via
	writeSequence: number
	targetGeneration: number
	approvedAt: string
	/** 寫入序號和目標世代都和變更集目前的相同。 */
	current: boolean
	roles: readonly ApprovalRoleOutcome[]
}>

export type ConditionOutcome = Readonly<{
	kind: 'permission' | 'role'
	count: number
	roleId: string | null
	roleName: string | null
	/** 原本是職責條件、職責解析不到而改成權限條件（D173）：Workbench 提示規則需要修改。 */
	unresolvedRoleId: string | null
	/** 改成權限條件的原因：職責不存在，或沒有這個分類的核准權限〔推得：D173〕。 */
	unresolvedReason: UnresolvedRoleReason | null
	/** 符合這個條件的核准人（帳號 ID）。 */
	eligible: readonly string[]
	/** 分配之後填了幾位。解析不到的職責條件是這個分類的權限條件合起來填的人數，最多到 `count`（D546 (3)）。 */
	filled: number
	satisfied: boolean
}>

export type CategoryOutcome = Readonly<{
	category: ContentCategory
	/** 有任何 N 大於 0 的條件。 */
	required: boolean
	satisfied: boolean
	conditions: readonly ConditionOutcome[]
}>

export type ApprovalDiagnostic = Readonly<{
	code: 'approval.category_unsatisfied' | 'approval.unknown_resource' | 'approval.rules_unavailable' | 'approval.rule_needs_fix' | 'approval.not_reconciled' | 'approval.rules_from_last_valid'
	/** `error` 擋下 merge；`warning` 只提示（D173：規則需要修改；D225：規則來自最後一份有效設定）。 */
	severity: 'error' | 'warning'
	category: ContentCategory | null
	path: string | null
	message: string
}>

/** trailer 的一行 `Specdesk-Approved-By`（22 §4.1）：身分、勾選的職責（當時的名稱）、這份核准有資格算進的分類（可能是空的）。 */
export type ApprovedByEntry = Readonly<{ identity: TrailerIdentity; roleId: string; roleName: string; categories: readonly ContentCategory[] }>

export type ApprovalEvaluation = Readonly<{
	/** 核准規則都滿足了（D124）；merge 的其他限制（D127）另外檢查。 */
	satisfied: boolean
	writeSequence: number
	targetGeneration: number
	/** 變更集改到的分類（依 D130 的順序）。 */
	changedCategories: readonly ContentCategory[]
	/** 改到、但對不到任何分類的 Workspace 檔案（fail closed）。 */
	unclassifiedPaths: readonly string[]
	/**
	 * 讀不到規則時是 null。`lastValid`：目標分支上的設定讀不到或不合法，規則來自最後一份有效設定（D225），讀到它的 commit 和記下的
	 * 時間（ISO 8601）。
	 */
	rules: Readonly<{ source: 'workspace' | 'default'; selfApproval: 'allow' | 'deny'; distinctApprovers: boolean; lastValid?: Readonly<{ commit: string; recordedAt: string }> }> | null
	categories: readonly CategoryOutcome[]
	approvals: readonly ApprovalView[]
	/** P0-13 寫進 squash commit 的 `Specdesk-Approved-By`：每份還有效的核准、每個勾選的職責一行〔推得：D129〕。 */
	approvedBy: readonly ApprovedByEntry[]
	diagnostics: readonly ApprovalDiagnostic[]
}>

export type EvaluationInput = Readonly<{
	writeSequence: number
	targetGeneration: number
	/** 變更集改到的分類。 */
	categories: readonly ContentCategory[]
	unclassifiedPaths: readonly string[]
	/** 讀不到規則時是 `{ unavailable }`（訊息只給 log 和診斷）。 */
	rules: ResolvedApprovalRules | Readonly<{ unavailable: string }>
	roles: readonly ProjectRoleInfo[]
	authors: readonly Readonly<{ accountId: string; category: string }>[]
	approvals: readonly StoredApproval[]
	/** 以核准的 ID 為 key。沒有的視為 `not_member`。 */
	approvers: ReadonlyMap<string, ApproverState>
	/** 變更集的 Git ref 不是紀錄裡的 head（中斷的寫入還沒補齊）：一律不通過。 */
	unrecordedHead?: boolean
}>

const inCategoryOrder = (categories: Iterable<ContentCategory>): ContentCategory[] => {
	const held = new Set(categories)
	return CONTENT_CATEGORIES.filter(category => held.has(category))
}

/** 每個帳號寫過的分類（D178）；`*` 展開成變更集改到的每個分類。 */
function authoredCategories(authors: EvaluationInput['authors'], touched: readonly ContentCategory[]): ReadonlyMap<string, ReadonlySet<ContentCategory>> {
	const map = new Map<string, Set<ContentCategory>>()
	for (const author of authors) {
		const set = map.get(author.accountId) ?? new Set<ContentCategory>()
		if (author.category === UNKNOWN_CATEGORY) for (const category of touched) set.add(category)
		else if ((touched as readonly string[]).includes(author.category)) set.add(author.category as ContentCategory)
		map.set(author.accountId, set)
	}
	return map
}

/**
 * 一個（核准人，職責）算進的分類（D177、D178）：變更集改到、職責有核准權限、核准人現在也有那個分類的核准權限；設定成
 * 「核准人必須不是作者」時去掉核准人寫過的分類。核准時（`approve` 的檢查）和計數時共用。
 */
export function roleCategories(input: Readonly<{
	roleId: string
	state: ApproverState
	roles: ReadonlyMap<string, ProjectRoleInfo>
	touched: readonly ContentCategory[]
	authored: ReadonlySet<ContentCategory> | undefined
	selfApproval: 'allow' | 'deny'
}>): Readonly<{ categories: readonly ContentCategory[]; selfAuthored: readonly ContentCategory[]; reason: ApprovalRoleReason | null }> {
	if (!input.state.active) return { categories: [], selfAuthored: [], reason: input.state.reason }
	const role = input.roles.get(input.roleId)
	if (!role) return { categories: [], selfAuthored: [], reason: 'role_deleted' }
	if (!input.state.roleIds.includes(input.roleId)) return { categories: [], selfAuthored: [], reason: 'role_not_held' }
	const permissions = input.state.permissions
	const covered = input.touched.filter(category => role.permissions.includes(`${category}.approve`) && permissions.includes(`${category}.approve`))
	const selfAuthored = input.selfApproval === 'deny' ? covered.filter(category => input.authored?.has(category) === true) : []
	const categories = covered.filter(category => !selfAuthored.includes(category))
	return { categories: inCategoryOrder(categories), selfAuthored: inCategoryOrder(selfAuthored), reason: categories.length > 0 ? null : selfAuthored.length > 0 ? 'self_authored' : 'not_applicable' }
}

/** {@link maxAssignment} 的一個候選：誰（`person`）、用掉哪個資源（`unit`），經過哪道閘門（`gate`）。 */
export type AssignmentOption = Readonly<{
	person: string
	/** 每個資源只用一次：開關關閉時是「人＋職責」（D211），打開時是人（D177）。 */
	unit: string
	/**
	 * 每道閘門只讓一位通過；不同條件給同一道閘門時，這個人在那些條件合起來只填一位。省略時是「這個條件，這個人」：同一個人在
	 * 同一個條件只填一位。權限條件共用「這個人」的閘門（〔推得：D177〕同一個人在同一分類的權限條件只算一次）。
	 */
	gate?: string
}>

/**
 * 最大流（Edmonds–Karp）：`slots[k]` 是條件 k 要幾位，`options[k]` 是條件 k 的候選（{@link AssignmentOption}）。網路是
 * source → 條件（容量 N）→ 閘門入口 → 閘門出口（容量 1）→ 資源（容量 1）→ sink。回傳每個條件填了幾位。佇列用索引往前走，
 * 取出是 O(1)。
 */
export function maxAssignment(slots: readonly number[], options: readonly (readonly AssignmentOption[])[]): number[] {
	// 節點：0 = source，1 = sink，之後是條件、閘門入口和出口、資源。
	const index = new Map<string, number>()
	const node = (key: string) => {
		let id = index.get(key)
		if (id === undefined) {
			id = index.size + 2
			index.set(key, id)
		}
		return id
	}
	const capacity = new Map<number, Map<number, number>>()
	const add = (from: number, to: number, amount: number) => {
		const row = capacity.get(from) ?? new Map<number, number>()
		row.set(to, (row.get(to) ?? 0) + amount)
		capacity.set(from, row)
		const back = capacity.get(to) ?? new Map<number, number>()
		if (!back.has(from)) back.set(from, 0)
		capacity.set(to, back)
	}
	const conditionNodes = slots.map((count, k) => {
		const id = node(`c\0${k}`)
		add(0, id, count)
		return id
	})
	const units = new Set<string>()
	const gates = new Set<string>()
	options.forEach((list, k) => {
		for (const { person, unit, gate = `${k}\0${person}` } of list) {
			const gateIn = node(`gi\0${gate}`)
			const gateOut = node(`go\0${gate}`)
			if (!gates.has(gate)) {
				gates.add(gate)
				add(gateIn, gateOut, 1)
			}
			if (!capacity.get(conditionNodes[k]!)?.has(gateIn)) add(conditionNodes[k]!, gateIn, 1)
			const unitNode = node(`u\0${unit}`)
			if (!capacity.get(gateOut)?.has(unitNode)) add(gateOut, unitNode, 1)
			if (!units.has(unit)) {
				units.add(unit)
				add(unitNode, 1, 1)
			}
		}
	})
	for (;;) {
		const parent = new Map<number, number>([[0, -1]])
		const queue = [0]
		for (let head = 0; head < queue.length && !parent.has(1); head++) {
			const at = queue[head]!
			for (const [to, left] of capacity.get(at) ?? []) {
				if (left > 0 && !parent.has(to)) {
					parent.set(to, at)
					queue.push(to)
				}
			}
		}
		if (!parent.has(1)) break
		for (let at = 1; at !== 0; at = parent.get(at)!) {
			const from = parent.get(at)!
			capacity.get(from)!.set(at, capacity.get(from)!.get(at)! - 1)
			capacity.get(at)!.set(from, capacity.get(at)!.get(from)! + 1)
		}
	}
	return conditionNodes.map((id, k) => slots[k]! - (capacity.get(0)!.get(id) ?? 0))
}

/**
 * 每個條件在分配時要填幾個位子（D546 (3)）。職責條件和本來的權限條件就是它們的 N。解析不到、改看核准權限的條件和本來的權限條件
 * 一起取最大的人數：本來的權限條件相加是 S，解析不到的裡面最大的是 M，合起來要 max(S, M) 位，所以只有最大的那一個（第一個）
 * 多要 M − S 個位子，其他的不要。沒有解析不到的條件時，結果就是每個條件的 N。
 */
export function conditionSlots(conditions: readonly ResolvedCondition[]): number[] {
	const unresolved = (condition: ResolvedCondition) => condition.kind === 'permission' && condition.unresolvedRoleId !== undefined
	const listed = conditions.reduce((sum, condition) => condition.kind === 'permission' && !unresolved(condition) ? sum + condition.count : sum, 0)
	const largest = conditions.reduce((max, condition) => unresolved(condition) ? Math.max(max, condition.count) : max, 0)
	const carrier = conditions.findIndex(condition => unresolved(condition) && condition.count === largest)
	return conditions.map((condition, k) => !unresolved(condition) ? condition.count : k === carrier ? Math.max(0, largest - listed) : 0)
}

/** `approval.unknown_resource` 的說明（`validate_change_set` 也列這一筆，22 §3）。 */
export const unknownResourceText = (path: string) => `${path} belongs to no content category this version knows, so no approval rule can cover it.`

/** 計算核准規則滿足了沒有（D124、D173、D177、D178；22 §2.1）。純函式：輸入都由呼叫端讀好。 */
export function evaluateApprovals(input: EvaluationInput): ApprovalEvaluation {
	const touched = inCategoryOrder(input.categories)
	const roles = new Map(input.roles.map(role => [role.id, role]))
	const rules = 'unavailable' in input.rules ? undefined : input.rules
	// 讀不到規則時，核准的檢視照「核准人必須不是作者」計算（比較嚴的那一邊）；整體一律不通過。
	const selfApproval = rules?.selfApproval ?? 'deny'
	const authored = authoredCategories(input.authors, touched)
	const diagnostics: ApprovalDiagnostic[] = []
	const approvals: ApprovalView[] = []
	/** 每個分類的（核准人，職責）候選：只有寫入序號和目標世代都相同的核准。 */
	const pairs = new Map<ContentCategory, { accountId: string; roleId: string }[]>(touched.map(category => [category, []]))
	const approvedBy: ApprovedByEntry[] = []
	for (const approval of input.approvals) {
		const current = approval.writeSequence === input.writeSequence && approval.targetGeneration === input.targetGeneration
		const state: ApproverState = input.approvers.get(approval.id) ?? { active: false, reason: 'not_member' }
		const outcomes = approval.roles.map((ticked): ApprovalRoleOutcome => {
			const currentRoleName = roles.get(ticked.roleId)?.name ?? null
			if (!current) return { roleId: ticked.roleId, roleName: ticked.roleName, currentRoleName, categories: [], selfAuthored: [], reason: 'stale' }
			const counted = roleCategories({ roleId: ticked.roleId, state, roles, touched, authored: authored.get(approval.accountId), selfApproval })
			return { roleId: ticked.roleId, roleName: ticked.roleName, currentRoleName, ...counted }
		})
		for (const outcome of outcomes) {
			for (const category of outcome.categories) pairs.get(category)!.push({ accountId: approval.accountId, roleId: outcome.roleId })
			// trailer 的「所有核准人」是 merge 當下還有效（寫入序號和目標世代相符）的核准，算不進任何分類的也列出，寫成 `for -`
			// 〔推得：D129〕。
			if (current) approvedBy.push({ identity: { displayName: approval.displayName, accountId: approval.accountId, via: approval.via }, roleId: outcome.roleId, roleName: outcome.roleName, categories: outcome.categories })
		}
		approvals.push(Object.freeze({
			id: approval.id,
			accountId: approval.accountId,
			displayName: approval.displayName,
			via: approval.via,
			writeSequence: approval.writeSequence,
			targetGeneration: approval.targetGeneration,
			approvedAt: new Date(approval.createdAt).toISOString(),
			current,
			roles: outcomes,
		}))
	}
	const categories: CategoryOutcome[] = []
	for (const category of touched) {
		const conditions = rules?.conditions[category] ?? []
		const candidates = pairs.get(category)!
		// 資源：開關關閉時是「人＋職責」，一個職責在同一分類只填一個條件（D211）；打開時是人（D177）。權限條件共用「這個人」的
		// 閘門：同一個人在同一分類的權限條件合起來只算一次〔推得：D177〕。
		const options = conditions.map(condition => candidates
			.filter(pair => condition.kind === 'permission' || pair.roleId === condition.roleId)
			.map((pair): AssignmentOption => ({
				person: pair.accountId,
				unit: rules?.distinctApprovers === true ? pair.accountId : `${pair.accountId}\0${pair.roleId}`,
				...(condition.kind === 'permission' ? { gate: `permission\0${pair.accountId}` } : {}),
			})))
		const assigned = maxAssignment(conditionSlots(conditions), options)
		// 解析不到的職責條件看這個分類的權限條件合起來填了幾位（D546 (3)），最多寫到它自己要的人數；其他條件就是自己填的位子。
		const withPermission = conditions.reduce((sum, condition, k) => condition.kind === 'permission' ? sum + assigned[k]! : sum, 0)
		const filled = conditions.map((condition, k) => condition.kind === 'permission' && condition.unresolvedRoleId !== undefined ? Math.min(condition.count, withPermission) : assigned[k]!)
		const outcomes = conditions.map((condition, k): ConditionOutcome => {
			if (condition.kind === 'permission' && condition.unresolvedRoleId !== undefined) {
				const why = condition.unresolvedReason === 'role_lacks_permission' ? `which cannot approve ${category}` : 'which no longer exists in this project'
				diagnostics.push({ code: 'approval.rule_needs_fix', severity: 'warning', category, path: null, message: `A ${category} approval condition names role ${condition.unresolvedRoleId}, ${why}; it counts as "${condition.count} with ${category}.approve" until the rule is fixed (D173). Together with the other permission conditions the largest number is needed, not the sum (D546).` })
			}
			return Object.freeze({
				kind: condition.kind,
				count: condition.count,
				roleId: condition.kind === 'role' ? condition.roleId : null,
				roleName: condition.kind === 'role' ? roles.get(condition.roleId)?.name ?? null : null,
				unresolvedRoleId: condition.kind === 'permission' ? condition.unresolvedRoleId ?? null : null,
				unresolvedReason: condition.kind === 'permission' ? condition.unresolvedReason ?? null : null,
				eligible: [...new Set(options[k]!.map(option => option.person))],
				filled: filled[k]!,
				satisfied: filled[k]! >= condition.count,
			})
		})
		const satisfied = rules !== undefined && outcomes.every(outcome => outcome.satisfied)
		if (rules !== undefined && !satisfied)
			diagnostics.push({ code: 'approval.category_unsatisfied', severity: 'error', category, path: null, message: `The ${category} approval rule is not met yet.` })
		categories.push(Object.freeze({ category, required: conditions.length > 0, satisfied, conditions: outcomes }))
	}
	for (const path of input.unclassifiedPaths)
		diagnostics.push({ code: 'approval.unknown_resource', severity: 'error', category: null, path, message: unknownResourceText(path) })
	if (!rules) diagnostics.push({ code: 'approval.rules_unavailable', severity: 'error', category: null, path: null, message: `The approval rules on the target branch could not be read (${(input.rules as Readonly<{ unavailable: string }>).unavailable}), so the change set cannot pass them.` })
	if (rules?.lastValid)
		diagnostics.push({ code: 'approval.rules_from_last_valid', severity: 'warning', category: null, path: null, message: `The Workspace settings on the target branch cannot be used, so these approval rules come from the last valid settings the service read there, from commit ${rules.lastValid.commit} (${new Date(rules.lastValid.recordedAt).toISOString()}; D225).` })
	if (input.unrecordedHead === true)
		diagnostics.push({ code: 'approval.not_reconciled', severity: 'error', category: null, path: null, message: 'The change set\'s Git ref is not the head its record names (an interrupted write); repair it (sync) before counting approvals.' })
	return Object.freeze({
		satisfied: rules !== undefined && input.unrecordedHead !== true && input.unclassifiedPaths.length === 0 && categories.every(category => category.satisfied),
		writeSequence: input.writeSequence,
		targetGeneration: input.targetGeneration,
		changedCategories: touched,
		unclassifiedPaths: [...input.unclassifiedPaths],
		rules: rules ? { source: rules.source, selfApproval: rules.selfApproval, distinctApprovers: rules.distinctApprovers, ...(rules.lastValid ? { lastValid: { commit: rules.lastValid.commit, recordedAt: new Date(rules.lastValid.recordedAt).toISOString() } } : {}) } : null,
		categories,
		approvals,
		approvedBy,
		diagnostics,
	})
}

// ---- 儲存 ----

export type ApprovalErrorCode
	= | 'approval.stale'
		| 'approval.draft'
		| 'approval.invalid_input'
		| 'approval.role_not_held'
		| 'approval.role_not_applicable'
		| 'approval.self_approval'
		| 'approval.nothing_to_approve'
		| 'approval.agent_token'
		| 'approval.not_found'
		| 'approval.rules_unavailable'

export const APPROVAL_ERROR_HTTP_STATUS: Readonly<Record<ApprovalErrorCode, number>> = Object.freeze({
	'approval.stale': 409,
	'approval.draft': 409,
	'approval.invalid_input': 400,
	'approval.role_not_held': 403,
	'approval.role_not_applicable': 409,
	'approval.self_approval': 403,
	'approval.nothing_to_approve': 409,
	'approval.agent_token': 403,
	'approval.not_found': 404,
	'approval.rules_unavailable': 409,
})

export class ApprovalError extends Error {
	readonly code: ApprovalErrorCode

	constructor(code: ApprovalErrorCode, message: string) {
		super(message)
		this.name = 'ApprovalError'
		this.code = code
	}
}

export type NewApproval = Readonly<{
	accountId: string
	via: Via
	displayName: string
	writeSequence: number
	targetGeneration: number
	roles: readonly Readonly<{ roleId: string; roleName: string }>[]
	/** 核准時算進的分類（只記進操作紀錄；merge 時重新計算）。 */
	categories: readonly ContentCategory[]
}>

export type ApprovalStoreOptions = Readonly<{ db: Kysely<PlatformSchema>; now?: () => number }>

type Executor = Kysely<PlatformSchema>

/**
 * 核准的資料（D72：進行中的協作狀態存在資料庫，merge 時寫進 trailer）。核准和撤回都在同一個交易裡先鎖住專案再鎖變更集
 * （P0-16 的上鎖順序，比照 `store.ts`），再比對狀態、寫入序號和目標世代，記進操作紀錄。寫入和改目標也鎖同一列，所以
 * 兩者不會交錯：核准先 commit 的話，之後的寫入把它作廢；寫入先 commit 的話，核准帶的序號就不符。
 */
export class ApprovalStore {
	readonly #db: Kysely<PlatformSchema>
	readonly #now: () => number

	constructor(options: ApprovalStoreOptions) {
		this.#db = options.db
		this.#now = options.now ?? Date.now
	}

	async list(changeSetId: string): Promise<readonly StoredApproval[]> {
		return this.#list(this.#db, changeSetId)
	}

	async #list(executor: Executor, changeSetId: string): Promise<StoredApproval[]> {
		const rows = await executor.selectFrom('change_set_approvals').selectAll().where('change_set_id', '=', changeSetId).orderBy('created_at').orderBy('id').execute()
		if (rows.length === 0) return []
		const roles = await executor.selectFrom('change_set_approval_roles').selectAll().where('approval_id', 'in', rows.map(row => row.id)).orderBy('role_name').orderBy('role_id').execute()
		return rows.map(row => approvalOf(row, roles.filter(role => role.approval_id === row.id).map(role => ({ roleId: role.role_id, roleName: role.role_name }))))
	}

	/** 專案目前的職責和權限（每次讀資料庫；merge 時用當下的職責重新計算，D177）。 */
	async roles(projectId: string): Promise<readonly ProjectRoleInfo[]> {
		const rows = await this.#db.selectFrom('project_roles').select(['id', 'name']).where('project_id', '=', projectId).orderBy('created_at').orderBy('id').execute()
		if (rows.length === 0) return []
		const permissions = await this.#db.selectFrom('project_role_permissions').select(['role_id', 'permission']).where('role_id', 'in', rows.map(row => row.id)).execute()
		return rows.map(row => Object.freeze({ id: row.id, name: row.name, permissions: Object.freeze(permissions.filter(item => item.role_id === row.id).map(item => item.permission)) }))
	}

	/** 鎖住專案和變更集那一列，確認變更集開著、不是草稿、寫入序號和目標世代都和審查人看到的相同。 */
	async #lockForApproval(trx: Executor, projectId: string, changeSetId: string, expected?: Readonly<{ writeSequence: number; targetGeneration: number }>): Promise<void> {
		if (!await lockLiveProject(trx, projectId)) throw new ProjectError('project.not_found', 'No such project, or you are not a member of it.')
		await trx.updateTable('change_sets').set(eb => ({ updated_at: eb.ref('updated_at') })).where('id', '=', changeSetId).where('project_id', '=', projectId).execute()
		const row = await trx.selectFrom('change_sets').select(['state', 'draft', 'write_sequence', 'target_generation']).where('id', '=', changeSetId).where('project_id', '=', projectId).executeTakeFirst()
		if (!row) throw new ChangeSetError('change_set.not_found', `No change set ${JSON.stringify(changeSetId)} in this project.`)
		if (row.state !== 'open') throw new ChangeSetError('change_set.closed', `The change set is ${row.state}; only an open change set can be approved.`)
		if (expected === undefined) return
		if (Number(row.draft) !== 0) throw new ApprovalError('approval.draft', 'The change set is still a draft; it can be approved after it is marked ready for review (D132, D145).')
		if (Number(row.write_sequence) !== expected.writeSequence || Number(row.target_generation) !== expected.targetGeneration)
			throw staleApproval(Number(row.write_sequence), Number(row.target_generation))
	}

	/**
	 * 記下一份核准（同一個人先前的核准被取代）。變更集已經被寫入或改目標（寫入序號、目標世代和審查人看到的不同）時丟出
	 * `approval.stale`，草稿時丟出 `approval.draft`（23 §3 第 8 點、D132、D145）。
	 */
	async approve(projectId: string, changeSetId: string, input: NewApproval, actor: AuditActor): Promise<StoredApproval> {
		const now = this.#now()
		return this.#db.transaction().execute(async (trx: Transaction<PlatformSchema>) => {
			await this.#lockForApproval(trx, projectId, changeSetId, input)
			const previous = await trx.selectFrom('change_set_approvals').select('id').where('change_set_id', '=', changeSetId).where('account_id', '=', input.accountId).executeTakeFirst()
			if (previous) {
				await trx.deleteFrom('change_set_approval_roles').where('approval_id', '=', previous.id).execute()
				await trx.deleteFrom('change_set_approvals').where('id', '=', previous.id).execute()
			}
			const id = generateUuidV7()
			await trx.insertInto('change_set_approvals').values({
				id,
				change_set_id: changeSetId,
				project_id: projectId,
				account_id: input.accountId,
				via: input.via,
				display_name: input.displayName,
				write_sequence: input.writeSequence,
				target_generation: input.targetGeneration,
				created_at: now,
			}).execute()
			for (const role of input.roles) await trx.insertInto('change_set_approval_roles').values({ approval_id: id, role_id: role.roleId, role_name: role.roleName }).execute()
			await recordProjectOperation(trx, {
				actor,
				action: 'change_set.approved',
				projectId,
				target: { kind: 'change_set', id: changeSetId },
				details: {
					approvalId: id,
					sequence: input.writeSequence,
					targetGeneration: input.targetGeneration,
					roles: input.roles.map(role => role.roleId),
					roleNames: input.roles.map(role => role.roleName),
					categories: [...input.categories],
					replaced: previous !== undefined,
				},
			}, now)
			return (await this.#list(trx, changeSetId)).find(approval => approval.id === id)!
		})
	}

	/** 核准人撤回自己的核准；沒有核准時丟出 `approval.not_found`。 */
	async withdraw(projectId: string, changeSetId: string, accountId: string, actor: AuditActor): Promise<StoredApproval> {
		const now = this.#now()
		return this.#db.transaction().execute(async (trx: Transaction<PlatformSchema>) => {
			await this.#lockForApproval(trx, projectId, changeSetId)
			const existing = (await this.#list(trx, changeSetId)).find(approval => approval.accountId === accountId)
			if (!existing) throw new ApprovalError('approval.not_found', 'You have no approval on this change set to withdraw.')
			await trx.deleteFrom('change_set_approval_roles').where('approval_id', '=', existing.id).execute()
			await trx.deleteFrom('change_set_approvals').where('id', '=', existing.id).execute()
			await recordProjectOperation(trx, {
				actor,
				action: 'change_set.approval_withdrawn',
				projectId,
				target: { kind: 'change_set', id: changeSetId },
				details: { approvalId: existing.id, sequence: existing.writeSequence, targetGeneration: existing.targetGeneration, roles: existing.roles.map(role => role.roleId) },
			}, now)
			return existing
		})
	}
}

export function staleApproval(writeSequence: number, targetGeneration: number): ApprovalError {
	return new ApprovalError('approval.stale', `The change set changed since you reviewed it (it is now at write sequence ${writeSequence}, target generation ${targetGeneration}); review the current version and approve again (23 §3, D182).`)
}

/** 寫入序號一樣，核准的人看到的卻是另一份內容：資料庫從備份還原之後，序號會重複。 */
export function otherContent(headCommit: string): ApprovalError {
	return new ApprovalError('approval.stale', `The version you reviewed (${headCommit}) is not this change set at its current write sequence, for example because the database was restored from a backup after you read it; read the change set again, review the current version and approve again (23 §3, D182).`)
}

function approvalOf(row: ChangeSetApprovalsTable, roles: readonly Readonly<{ roleId: string; roleName: string }>[]): StoredApproval {
	return Object.freeze({
		id: row.id,
		changeSetId: row.change_set_id,
		accountId: row.account_id,
		via: row.via as Via,
		displayName: row.display_name,
		writeSequence: Number(row.write_sequence),
		targetGeneration: Number(row.target_generation),
		createdAt: Number(row.created_at),
		roles: Object.freeze([...roles]),
	})
}
