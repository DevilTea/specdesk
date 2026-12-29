/**
 * 專案狀態機和開放的介面（29 §8、D181；封存和刪除見 29 §7、D136、D185）。
 *
 * 狀態由三個部分組成，資料庫各存一欄（`projects` 表格，見 `schema.ts`）：
 * - **階段**：設定中（`setup`）→ 未初始化（`uninitialized`）→ 正常（`ready`）。G0 在 clone 成功時完成（D181）：
 *   repo 裡已經有 Workspace 就直接進入正常，否則進入未初始化，初始化變更集 merge 之後進入正常（P0-09、P0-15）。
 * - **認證失效**：fetch 或 push 因為認證失敗（D119）時成立，專案管理者更新認證後解除，回到原本的階段。
 * - **封存**：可以解除（29 §7）。
 *
 * 認證失效和封存可以同時成立，回到正常要兩者都解除（29 §8）。已刪除的專案資料會從資料庫刪掉；刪除進行中的那段
 * 時間（`deleting_at`）也算已刪除，端點已經消失。
 *
 * 每個介面（{@link ProjectOperation}）宣告它在哪些階段開放、封存和認證失效時怎麼處理；HTTP、CLI 和 MCP 的入口
 * 都經過 {@link assertProjectAllows}（或 {@link projectRefusal}），之後的工作項目加介面時在
 * {@link PROJECT_OPERATION_RULES} 加一列。認證失效和封存只會收緊，不會打開別的階段沒有開放的介面；只有解除封存和
 * 刪除「需要」封存。
 */

export const PROJECT_PHASES = Object.freeze(['setup', 'uninitialized', 'ready'] as const)
export type ProjectPhase = typeof PROJECT_PHASES[number]

export function isProjectPhase(value: unknown): value is ProjectPhase {
	return typeof value === 'string' && (PROJECT_PHASES as readonly string[]).includes(value)
}

/** 專案目前的狀態（從資料庫的欄位推導，見 `service.ts`）。 */
export type ProjectStateFlags = Readonly<{
	phase: ProjectPhase
	archived: boolean
	credentialsFailed: boolean
	/** 已刪除或刪除進行中。 */
	deleted: boolean
}>

/** 29 §8 表格裡的狀態名稱。 */
export type ProjectStateName = ProjectPhase | 'credentials_failed' | 'archived' | 'deleted'

/**
 * 目前成立的狀態，依 29 §8 的寫法：已刪除時只有 `deleted`；封存、認證失效成立時列出它們（可以同時成立）；
 * 兩者都不成立時是階段本身。
 */
export function projectStateNames(flags: ProjectStateFlags): readonly ProjectStateName[] {
	if (flags.deleted) return ['deleted']
	const overlays: ProjectStateName[] = []
	if (flags.archived) overlays.push('archived')
	if (flags.credentialsFailed) overlays.push('credentials_failed')
	return overlays.length > 0 ? overlays : [flags.phase]
}

/**
 * 依專案狀態開放或關閉的介面。內容和流程類對應 22 §1.1 的權限（權限另外檢查），專案管理類對應 29 §6–§8。
 * 這是介面的分類，不是權限 key：例如 `content.read` 是所有成員都有的讀取（D122），`changeset.manage` 是開、
 * 改標題、標成可以審查、放棄、同步和改目標，`changeset.cancel_merge` 是取消「算完後 merge」的等待（只會讓 merge 不發生，認證失效時照常，封存時
 * 唯讀所以不行，D547 (8)），`changeset.read` 是讀變更集（P0-11：未初始化的專案也要看得到初始化
 * 變更集，29 §8；封存中唯讀、認證失效時讀取照常，所以兩者都開放，和 `content.read` 只在正常階段開放不同）。`config.read` 是讀
 * Workspace 設定（P0-15）：未初始化的專案也要看得到「還沒有 Workspace」和初始化變更集要寫的設定，所以開放的狀態和
 * `changeset.read` 相同。`project.admin` 是增加或調整存取（新增成員、給職責、新增或改職責、
 * 發 token），`project.access_reduce` 是縮減存取（移除成員、拿掉職責、刪除職責或拿掉職責的權限、撤銷 token，D197）。
 */
export const PROJECT_OPERATIONS = Object.freeze([
	'content.read',
	'content.comment',
	'content.write',
	'config.write',
	'config.read',
	'changeset.read',
	'changeset.manage',
	'changeset.cancel_merge',
	'changeset.approve',
	'changeset.merge',
	'thread.finalize',
	'thread.mark_deleted',
	'branch.merge',
	'branch.create',
	'release.tag',
	'mcp.connect',
	'project.fetch',
	'project.setup',
	'project.admin',
	'project.access_reduce',
	'project.archive',
	'project.unarchive',
	'project.delete',
] as const)
export type ProjectOperation = typeof PROJECT_OPERATIONS[number]

export type ProjectOperationRule = Readonly<{
	/** 在哪些階段開放。 */
	phases: readonly ProjectPhase[]
	/** 封存時：`allow` 照階段、`refuse` 拒絕、`require` 只在封存時開放。 */
	archived: 'allow' | 'refuse' | 'require'
	/** 認證失效時：`allow` 照階段、`refuse` 拒絕。 */
	credentialsFailed: 'allow' | 'refuse'
}>

const ALL_PHASES: readonly ProjectPhase[] = PROJECT_PHASES
const AFTER_SETUP: readonly ProjectPhase[] = ['uninitialized', 'ready']
const READY: readonly ProjectPhase[] = ['ready']

/**
 * 29 §8 的表格寫成資料。依據：
 * - 設定中：Workbench 只顯示設定畫面，MCP 一律回應「尚未設定」（29 §6、§8、23 §2 第 3 點）。專案的 G0 和精靈裡
 *   的職責指派（D131）在這個階段進行。
 * - 未初始化：只開放初始化變更集需要的工具：Workspace 配置的寫入、變更集、核准和 merge（29 §8、D181）。
 * - 正常：全部。
 * - 認證失效：暫停寫入和 merge，讀取照常；專案管理者更新認證後回到原本的狀態（29 §8、D119）。
 * - 封存：唯讀，MCP 只列讀取工具，停止定期 fetch（29 §7、§8）；封存中的專案不能 merge（D185）。
 * - 已刪除：端點消失（29 §7、§8）。
 *
 * 表格沒寫明的格子由 D197 定下：
 * - 認證失效時留言、核准、定案也暫停；
 * - 封存時不能新增成員、給職責、發 token 或改 G0 設定，但可以縮減存取（移除成員、拿掉職責、撤銷 token），
 *   仍受「最後一位專案管理」的限制；
 * - 設定中的專案可以封存。
 *
 * 認證失效時，增加和縮減存取（`project.admin`、`project.access_reduce`：成員、職責、token）照常開放，因為只動資料庫；
 * 縮減照 D197（D246）。
 *
 * 標記刪除訊息和 Decision 的說明（`thread.mark_deleted`）在封存和認證失效時也開放：只會讓內容少露出來，誤貼機密時不用等解除封存或換好認證
 * （D583，修訂 D197、D236）。撤回、修改、新留言和定案照舊關閉。
 *
 * 29 §8 標成〔推得：D119、D181〕的格子：認證失效時不做定期 fetch（`project.fetch`），認證更新後恢復。
 */
export const PROJECT_OPERATION_RULES: Readonly<Record<ProjectOperation, ProjectOperationRule>> = Object.freeze({
	'content.read': { phases: READY, archived: 'allow', credentialsFailed: 'allow' },
	'content.comment': { phases: READY, archived: 'refuse', credentialsFailed: 'refuse' },
	'content.write': { phases: READY, archived: 'refuse', credentialsFailed: 'refuse' },
	'config.write': { phases: AFTER_SETUP, archived: 'refuse', credentialsFailed: 'refuse' },
	'config.read': { phases: AFTER_SETUP, archived: 'allow', credentialsFailed: 'allow' },
	'changeset.read': { phases: AFTER_SETUP, archived: 'allow', credentialsFailed: 'allow' },
	'changeset.manage': { phases: AFTER_SETUP, archived: 'refuse', credentialsFailed: 'refuse' },
	'changeset.cancel_merge': { phases: AFTER_SETUP, archived: 'refuse', credentialsFailed: 'allow' },
	'changeset.approve': { phases: AFTER_SETUP, archived: 'refuse', credentialsFailed: 'refuse' },
	'changeset.merge': { phases: AFTER_SETUP, archived: 'refuse', credentialsFailed: 'refuse' },
	'thread.finalize': { phases: READY, archived: 'refuse', credentialsFailed: 'refuse' },
	'thread.mark_deleted': { phases: READY, archived: 'allow', credentialsFailed: 'allow' },
	'branch.merge': { phases: READY, archived: 'refuse', credentialsFailed: 'refuse' },
	'branch.create': { phases: READY, archived: 'refuse', credentialsFailed: 'refuse' },
	'release.tag': { phases: READY, archived: 'refuse', credentialsFailed: 'refuse' },
	'mcp.connect': { phases: AFTER_SETUP, archived: 'allow', credentialsFailed: 'allow' },
	'project.fetch': { phases: AFTER_SETUP, archived: 'refuse', credentialsFailed: 'refuse' },
	'project.setup': { phases: ALL_PHASES, archived: 'refuse', credentialsFailed: 'allow' },
	'project.admin': { phases: ALL_PHASES, archived: 'refuse', credentialsFailed: 'allow' },
	'project.access_reduce': { phases: ALL_PHASES, archived: 'allow', credentialsFailed: 'allow' },
	'project.archive': { phases: ALL_PHASES, archived: 'refuse', credentialsFailed: 'allow' },
	'project.unarchive': { phases: ALL_PHASES, archived: 'require', credentialsFailed: 'allow' },
	'project.delete': { phases: ALL_PHASES, archived: 'require', credentialsFailed: 'allow' },
})

export type ProjectStateRefusalCode
	= | 'project.not_found'
		| 'project.not_configured'
		| 'project.uninitialized'
		| 'project.credentials_invalid'
		| 'project.archived'
		| 'project.not_archived'

export type ProjectStateRefusal = Readonly<{ code: ProjectStateRefusalCode; operation: ProjectOperation; message: string }>

/** 狀態拒絕對應的 HTTP 狀態碼：已刪除是 404，其他是 409（狀態衝突）。 */
export const PROJECT_STATE_HTTP_STATUS: Readonly<Record<ProjectStateRefusalCode, number>> = Object.freeze({
	'project.not_found': 404,
	'project.not_configured': 409,
	'project.uninitialized': 409,
	'project.credentials_invalid': 409,
	'project.archived': 409,
	'project.not_archived': 409,
})

/**
 * 專案在這個狀態下是否開放這個介面；不開放時回傳拒絕的代碼和訊息。判斷順序：已刪除 → 封存 → 階段 → 認證失效，
 * 所以封存中的專案一律先回 `project.archived`。
 */
export function projectRefusal(flags: ProjectStateFlags, operation: ProjectOperation): ProjectStateRefusal | undefined {
	const rule: ProjectOperationRule | undefined = Object.hasOwn(PROJECT_OPERATION_RULES, operation) ? PROJECT_OPERATION_RULES[operation] : undefined
	// 不認得的介面一律拒絕（fail closed）。
	if (!rule) return { code: 'project.not_found', operation, message: `${String(operation)} is not a known project operation, so it is refused.` }
	if (flags.deleted) return { code: 'project.not_found', operation, message: 'The project was deleted.' }
	if (flags.archived && rule.archived === 'refuse')
		return { code: 'project.archived', operation, message: `The project is archived, so it is read-only (${operation} is refused). A project administrator or a platform administrator can unarchive it.` }
	if (!flags.archived && rule.archived === 'require')
		return { code: 'project.not_archived', operation, message: `${operation} needs an archived project; archive it first.` }
	if (!rule.phases.includes(flags.phase)) {
		if (flags.phase === 'setup') return { code: 'project.not_configured', operation, message: `The project is not set up yet: its repository is not connected (G0), so ${operation} is not available.` }
		if (flags.phase === 'uninitialized') return { code: 'project.uninitialized', operation, message: `The repository has no Workspace yet. Only the initialization change set is open (Workspace configuration, change sets, approval and merge), so ${operation} is not available.` }
		return { code: 'project.not_found', operation, message: `${operation} is not available in this project state.` }
	}
	if (flags.credentialsFailed && rule.credentialsFailed === 'refuse')
		return { code: 'project.credentials_invalid', operation, message: `The project's Git credentials failed, so writes and merges are paused (${operation} is refused); reading works. A project administrator updates the credentials to resume.` }
	return undefined
}

export function projectAllows(flags: ProjectStateFlags, operation: ProjectOperation): boolean {
	return projectRefusal(flags, operation) === undefined
}

/** 專案狀態不開放這個介面時丟出的錯誤（HTTP、CLI 和 MCP 的入口共用）。 */
export class ProjectStateError extends Error {
	readonly code: ProjectStateRefusalCode
	readonly operation: ProjectOperation

	constructor(refusal: ProjectStateRefusal) {
		super(refusal.message)
		this.name = 'ProjectStateError'
		this.code = refusal.code
		this.operation = refusal.operation
	}
}

/** 狀態不開放這個介面時丟出 {@link ProjectStateError}。 */
export function assertProjectAllows(flags: ProjectStateFlags, operation: ProjectOperation): void {
	const refusal = projectRefusal(flags, operation)
	if (refusal) throw new ProjectStateError(refusal)
}
