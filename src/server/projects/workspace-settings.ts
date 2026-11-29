import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { WorkspaceManifest } from '../../domain/workspace/schema'
import { generateUuidV7 } from '../../domain/uuid-v7'
import { isRecord, type Diagnostic, type JsonObject } from '../../domain/validation'
import { diagnostics as log } from '../../logging/diagnostics'
import { PersistenceError } from '../../persistence/errors'
import type { FileNativePersistence } from '../../persistence/file-native'
import { isCommitId, isSymbolicRef, resolveCommit } from '../../platform/git/change-sets'
import { gitTemporaryDirectory, withGitSession, type GitSessionOptions } from '../../platform/git/isolated-git'
import { readWorkspaceManifestInTree, type WorkspaceManifestInTree } from '../../platform/git/operations'
import { ProjectError, type ProjectActor, type ProjectService } from '../../platform/projects/service'
import { projectRefusal, ProjectStateError } from '../../platform/projects/state'
import { normalizeBranchName, RepositoryError, type ProjectRepositoryStore, type RepositoryRecord } from '../../platform/repositories/store'
import {
	applySettingsChange,
	initialWorkspaceSettings,
	validateWorkspaceSettings,
	WorkspaceSettingsError,
	type PersonalTokenPolicy,
	type WorkspaceSettings,
	type WorkspaceSettingsChange,
} from '../../platform/workspace/settings'
import { CURRENT_WORKSPACE_SCHEMA_VERSION } from '../../product/workspace-schema'
import type { ChangeSetService, ChangeSetView } from './change-sets'
import type { ProjectGitLock } from './git-lock'
import { projectDataLayout } from './layout'

/**
 * Workspace 設定的服務（P0-15；20 §2、§5、§6，23 §2 第 1.6、4 點，22 §1.2，29 §6、§8；D46、D51、D56、D82、D83、D85、
 * D131、D166、D181）。設定的模型和驗證在 `src/platform/workspace/settings.ts`。
 *
 * **讀取某個分支或 commit 上的設定**（{@link WorkspaceSettingsService.readAt}，給 P0-12、P0-13、P0-14、P0-17）：從專案
 * clone 的 Git 物件讀（分支是最近一次 fetch 的 `refs/remotes/origin/<分支>`），不讀任何 worktree，所以讀到的是那個分支上
 * 已經 merge 的版本，不是變更集裡改到一半的內容。符號連結、超過大小上限的 manifest 一律不讀
 * （`readWorkspaceManifestInTree`）。D166 依設定分兩種：
 * - 跟著變更集判斷的（核准規則、能否核准自己的變更、merge 方向）以**目標分支**上的版本為準：
 *   `readAt(projectId, { branch: targetBranch })`；目標分支還沒有 Workspace（`absent`，初始化變更集）時用預設
 *   （`DEFAULT_APPROVAL_SETTINGS`，D131、D23）。
 * - 整個專案共用的（長期分支清單、預設目標分支、歸檔分支、個人 token 政策）以**專案預設分支**上的版本為準：
 *   {@link WorkspaceSettingsService.projectSettings}。預設分支是資料庫的「預設分支的覆寫」，沒有覆寫時是遠端 HEAD（每次
 *   fetch 重新讀取，23 §2〔推得：D166〕）。
 * - 模組和 Partition 以哪個分支為準 RFC 沒有寫；在 owner 決定之前，專案層級的判斷（例如 P0-17 依模組列出工具）用
 *   {@link WorkspaceSettingsService.projectSettings}。
 *
 * 呼叫端**不能**持有專案的 git 鎖（讀取會拿共用區段；git 鎖不巢狀取得，`git-lock.ts`）。
 *
 * **快取**：{@link WorkspaceSettingsService.projectSettings} 每個請求都可能讀（個人 token 政策，22 §1.2），所以記住讀到的
 * 結果；只有 fetch 和重新 clone 會移動 `refs/remotes/origin/*`，之後呼叫 {@link WorkspaceSettingsService.afterFetch} 或
 * {@link WorkspaceSettingsService.invalidate} 丟掉。讀不到（git 失敗、clone 不見）的結果不記住。P0-13 merge 之後如果自己
 * 移動遠端追蹤分支，要呼叫 `invalidate`。
 *
 * **個人 token 政策**（D85、D166，{@link WorkspaceSettingsService.personalTokenPolicy}）：讀專案預設分支上的版本。還沒有
 * Workspace（未初始化、設定中）時 Workspace 這一邊沒有禁止；讀不到、Workspace 開不了、設定不合法或 schemaVersion 不支援時
 * 一律當成禁止（fail closed）。
 *
 * **新變更集的預設目標分支**（D21、D83，{@link WorkspaceSettingsService.defaultTargetBranch}）：專案預設分支上設定的
 * `branches.defaultTarget`；還沒有 Workspace 或設定讀不到、不合法時，用 repo 的預設分支（它本來就是預設目標分支的初始值，
 * 23 §2 第 1.6 點）。這只是方便，merge 方向由 P0-14 在 merge 時檢查。
 *
 * **未初始化 → 正常**（29 §8、D181，{@link WorkspaceSettingsService.detectInitialized}）：專案預設分支上有 Workspace 就進入
 * 正常。判斷和 G0 一樣（`setup.ts` 的 `assertWorkspaceOpenable`）：manifest 讀得到、schemaVersion 是目前的版本；設定的內容
 * 不合法時照樣進入正常，由讀取設定的地方標出（23 §4 第 4 點：繞過服務的修改，fetch 之後重新驗證、標出來）。每次 fetch
 * 之後檢查（{@link WorkspaceSettingsService.afterFetch}），所以初始化變更集 merge 之後（P0-13 merge 完會 fetch，或直接呼叫
 * `detectInitialized`）和有人直接 push Workspace 都會被發現。轉換記進操作紀錄（`project.state_changed`，帶分支和 commit）。
 *
 * **寫入 Workspace 配置**（D56、D122，{@link WorkspaceSettingsService.configure}，給 P0-17 的 MCP 工具和之後 Workbench 的
 * 寫入）：一律落在變更集裡（`ChangeSetService.write`，分類 `config`），所以權限（`config.write`）、專案狀態（未初始化也開放
 * `config.write`，29 §8）、作者紀錄、寫入序號和備份都照變更集的規則。寫入前驗證整份設定，不合法就整個寫入不算。
 * 初始化（`initialize`）建立整份設定（20 §6 步驟 1–3，見 `initialWorkspaceSettings`）；之後的步驟（啟用模組、新增
 * Partition、改設定）可以在同一個變更集裡繼續寫（20 §6：步驟 1–5 合起來是第一個變更集）。
 */

export type WorkspaceSettingsRead =
	/** 分支（最近一次 fetch 時）或 commit 不存在。 */
	| Readonly<{ state: 'missing_ref'; branch?: string; commit?: string }>
	/** 這個 commit 上沒有 Workspace（例如未初始化的專案）。 */
	| Readonly<{ state: 'absent'; branch?: string; commit: string }>
	/** manifest 不能當成 Workspace 讀：符號連結、子模組、超過大小上限、不是 JSON 物件。 */
	| Readonly<{ state: 'unopenable'; branch?: string; commit: string; diagnostics: readonly Diagnostic[] }>
	/** schemaVersion 不是這個版本讀寫的版本（D62）。 */
	| Readonly<{ state: 'unsupported'; branch?: string; commit: string; schemaVersion: unknown; diagnostics: readonly Diagnostic[] }>
	/** schemaVersion 是目前的版本，但設定不合法。 */
	| Readonly<{ state: 'invalid'; branch?: string; commit: string; diagnostics: readonly Diagnostic[] }>
	| Readonly<{ state: 'valid'; branch?: string; commit: string; settings: WorkspaceSettings }>

export type WorkspaceSettingsAt = Readonly<{ branch: string }> | Readonly<{ commit: string }>

/** 在變更集的 worktree 讀到的設定（`revision` 是儲存引擎的 revision，寫入時可以當 `expectedRevision`）。 */
export type ChangeSetWorkspaceSettings =
	| Readonly<{ state: 'absent' }>
	| Readonly<{ state: 'unsupported'; revision: string; schemaVersion: unknown; diagnostics: readonly Diagnostic[] }>
	| Readonly<{ state: 'invalid'; revision: string; diagnostics: readonly Diagnostic[] }>
	| Readonly<{ state: 'valid'; revision: string; settings: WorkspaceSettings }>

export type ConfigureOutcome = Readonly<{
	/** false：設定沒有改變（例如啟用已經啟用的模組），沒有產生寫入。 */
	written: boolean
	changeSet: ChangeSetView
	settings: WorkspaceSettings
	revision: string
	/** `add_partition` 和 `initialize` 建立的 Partition 的 ID（工具配發，D134）。 */
	partitionId?: string
}>

/** 給 HTTP 的檢視：專案目前的階段，加上讀到的設定。 */
export type WorkspaceSettingsView = Readonly<{
	phase: string
	branch: string | null
	read: WorkspaceSettingsRead
}>

export type WorkspaceSettingsServiceOptions = Readonly<{
	projects: () => Promise<ProjectService>
	repositories: () => Promise<ProjectRepositoryStore>
	/** 變更集服務（寫入 Workspace 配置）；變更集服務也反過來向這裡讀預設目標分支，所以用函式延後取得。 */
	changeSets: () => ChangeSetService
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	gitLock: ProjectGitLock
	git?: GitSessionOptions
	/** 測試用：要把專案標成正常、寫入之前（讓 P0-13 的 merge 這類並行的轉換先發生）。 */
	beforeMarkInitialized?: (projectId: string) => Promise<void>
}>

export type WorkspaceSettingsService = Readonly<{
	readAt(projectId: string, at: WorkspaceSettingsAt): Promise<WorkspaceSettingsRead>
	projectSettings(projectId: string): Promise<WorkspaceSettingsRead>
	personalTokenPolicy(projectId: string): Promise<PersonalTokenPolicy>
	defaultTargetBranch(projectId: string): Promise<string | undefined>
	detectInitialized(projectId: string): Promise<boolean>
	afterFetch(projectId: string): Promise<void>
	invalidate(projectId: string): void
	view(idOrSlug: string, actor: ProjectActor, options?: Readonly<{ branch?: unknown }>): Promise<WorkspaceSettingsView>
	readInChangeSet(idOrSlug: string, changeSetId: string, actor: ProjectActor): Promise<ChangeSetWorkspaceSettings>
	configure(idOrSlug: string, changeSetId: string, change: WorkspaceSettingsChange, actor: ProjectActor, options?: Readonly<{ expectedRevision?: unknown }>): Promise<ConfigureOutcome>
}>

function effectiveDefaultBranch(record: RepositoryRecord | undefined): string | null {
	return record ? record.defaultBranchOverride ?? record.defaultBranch : null
}

function unreadable(message: string): WorkspaceSettingsError {
	return new WorkspaceSettingsError('workspace.settings_unreadable', message)
}

/** 從 Git 物件讀到的 manifest 分類成設定的讀取結果。 */
export function classifyManifest(read: WorkspaceManifestInTree, commit: string, branch?: string): WorkspaceSettingsRead {
	const at = branch === undefined ? { commit } : { branch, commit }
	if (read.state === 'absent') return { state: 'absent', ...at }
	if (read.state === 'invalid') return { state: 'unopenable', ...at, diagnostics: [{ code: 'workspace.unopenable', path: '/', message: `The Workspace manifest cannot be read: ${read.reason}.` }] }
	const schemaVersion = read.manifest.schemaVersion
	if (schemaVersion !== CURRENT_WORKSPACE_SCHEMA_VERSION)
		return { state: 'unsupported', ...at, schemaVersion, diagnostics: [{ code: 'workspace.schema_unsupported', path: '/schemaVersion', message: `The Workspace is at schemaVersion ${JSON.stringify(schemaVersion)}; this specdesk reads only schemaVersion ${CURRENT_WORKSPACE_SCHEMA_VERSION} (D62).` }] }
	const validation = validateWorkspaceSettings(read.manifest)
	return validation.ok ? { state: 'valid', ...at, settings: validation.settings } : { state: 'invalid', ...at, diagnostics: validation.diagnostics }
}

export function createWorkspaceSettingsService(options: WorkspaceSettingsServiceOptions): WorkspaceSettingsService {
	/** 專案預設分支上的設定（{@link projectSettings}）：專案 → 分支和讀取中的結果。 */
	const cache = new Map<string, Readonly<{ branch: string; read: Promise<WorkspaceSettingsRead> }>>()
	/** 已經警告過的「預設分支上的 Workspace 開不了」（專案和 commit），同一個 commit 不重複警告。 */
	const warned = new Set<string>()

	async function gitOptions(): Promise<GitSessionOptions> {
		return { ...options.git, temporaryDirectory: options.git?.temporaryDirectory ?? await gitTemporaryDirectory(options.dataDirectory) }
	}

	async function readAt(projectId: string, at: WorkspaceSettingsAt): Promise<WorkspaceSettingsRead> {
		const record = await (await options.repositories()).repository(projectId)
		if (!record) throw unreadable('The project is not set up yet: its repository is not connected (G0).')
		const clone = projectDataLayout(options.dataDirectory, projectId).clone
		if (!existsSync(join(clone, '.git'))) throw unreadable('The project\'s clone is missing; it is cloned again at the next fetch (23 §6).')
		let branch: string | undefined
		if ('branch' in at) {
			try { branch = normalizeBranchName(at.branch) ?? undefined }
			catch (error) {
				if (!(error instanceof RepositoryError)) throw error
			}
			if (branch === undefined) return { state: 'missing_ref', ...(typeof at.branch === 'string' ? { branch: at.branch } : {}) }
		}
		else if (!isCommitId(at.commit)) {
			return { state: 'missing_ref', commit: String(at.commit) }
		}
		return options.gitLock.shared(projectId, async () => withGitSession({ kind: 'none' }, async (session) => {
			let commit: string | undefined
			if (branch !== undefined) {
				// `refs/remotes/origin/HEAD` 這種 symbolic ref 不是分支。
				const ref = `refs/remotes/origin/${branch}`
				commit = await isSymbolicRef(session, clone, ref) ? undefined : await resolveCommit(session, clone, ref)
				if (commit === undefined) return { state: 'missing_ref' as const, branch }
			}
			else {
				commit = await resolveCommit(session, clone, (at as { commit: string }).commit)
				if (commit === undefined) return { state: 'missing_ref' as const, commit: (at as { commit: string }).commit }
			}
			const manifest = await readWorkspaceManifestInTree(session, { gitArgs: [], cwd: clone, revision: commit, workspacePath: record.workspacePath })
			return classifyManifest(manifest, commit, branch)
		}, await gitOptions()))
	}

	async function projectSettings(projectId: string): Promise<WorkspaceSettingsRead> {
		const branch = effectiveDefaultBranch(await (await options.repositories()).repository(projectId))
		if (branch === null) return { state: 'missing_ref' }
		const cached = cache.get(projectId)
		if (cached?.branch === branch) return cached.read
		const read = readAt(projectId, { branch })
		const entry = { branch, read }
		cache.set(projectId, entry)
		// 讀不到的結果不記住，下一次重新讀。
		read.catch(() => { if (cache.get(projectId) === entry) cache.delete(projectId) })
		return read
	}

	function invalidate(projectId: string): void {
		cache.delete(projectId)
	}

	async function personalTokenPolicy(projectId: string): Promise<PersonalTokenPolicy> {
		const state = await (await options.projects()).projectState(projectId)
		if (!state || state.deleted) return 'deny'
		// 設定中的專案還沒有 clone，也就沒有 Workspace 設定：Workspace 這一邊沒有禁止。
		if (state.phase === 'setup') return 'allow'
		let read: WorkspaceSettingsRead
		try { read = await projectSettings(projectId) }
		catch (error) {
			log.warn(`specdesk: could not read the Workspace settings of project ${projectId} on its default branch; personal tokens lose the permissions an Agent token cannot have until they can be read: ${error instanceof Error ? error.message : String(error)}`)
			return 'deny'
		}
		if (read.state === 'absent') return 'allow'
		if (read.state === 'valid') return read.settings.personalTokenElevatedPermissions
		return 'deny'
	}

	async function defaultTargetBranch(projectId: string): Promise<string | undefined> {
		const fallback = effectiveDefaultBranch(await (await options.repositories()).repository(projectId)) ?? undefined
		try {
			const read = await projectSettings(projectId)
			return read.state === 'valid' ? read.settings.branches.defaultTarget : fallback
		}
		catch (error) {
			log.warn(`specdesk: could not read the default target branch of project ${projectId}; using the repository's default branch: ${error instanceof Error ? error.message : String(error)}`)
			return fallback
		}
	}

	async function detectInitialized(projectId: string): Promise<boolean> {
		const projects = await options.projects()
		const state = await projects.projectState(projectId)
		if (!state || state.deleted || state.phase !== 'uninitialized') return false
		const read = await projectSettings(projectId)
		if (read.state === 'unopenable' || read.state === 'unsupported') {
			const key = `${projectId}:${read.commit}`
			if (!warned.has(key)) {
				warned.add(key)
				log.warn(`specdesk: the default branch of project ${projectId} has a Workspace this specdesk cannot open (${read.diagnostics.map(item => item.message).join(' ')}); the project stays uninitialized.`)
			}
		}
		// 和 G0 一樣：manifest 讀得到、schemaVersion 是目前的版本才算有 Workspace（設定不合法也算）。
		if (read.state !== 'valid' && read.state !== 'invalid') return false
		await options.beforeMarkInitialized?.(projectId)
		try {
			await projects.markInitialized(projectId, { kind: 'system' }, { branch: read.branch ?? null, commit: read.commit })
			return true
		}
		catch (error) {
			// 同時有另一次檢查（或 P0-13 的 merge）先轉換了。
			if (error instanceof ProjectError && error.code === 'project.invalid_transition') return false
			throw error
		}
	}

	async function afterFetch(projectId: string): Promise<void> {
		invalidate(projectId)
		await detectInitialized(projectId)
	}

	/** 操作的人是這個專案的成員（平台管理員也要先加進專案，和其他專案內容一樣）；不是時當成找不到專案。 */
	async function requireMember(idOrSlug: string, actor: ProjectActor): Promise<Readonly<{ projectId: string; phase: string }>> {
		const projects = await options.projects()
		const notFound = () => new ProjectError('project.not_found', 'No such project, or you are not a member of it.')
		if (actor.kind !== 'account') throw notFound()
		const { project, membership } = await projects.getProject(idOrSlug, actor)
		if (!membership) throw notFound()
		const state = await projects.projectState(project.id)
		if (!state || state.deleted) throw notFound()
		const refusal = projectRefusal(state, 'config.read')
		if (refusal) throw new ProjectStateError(refusal)
		return { projectId: project.id, phase: state.phase }
	}

	async function view(idOrSlug: string, actor: ProjectActor, viewOptions: Readonly<{ branch?: unknown }> = {}): Promise<WorkspaceSettingsView> {
		const { projectId, phase } = await requireMember(idOrSlug, actor)
		if (viewOptions.branch !== undefined && viewOptions.branch !== '') {
			if (typeof viewOptions.branch !== 'string') throw new WorkspaceSettingsError('workspace.invalid_change', 'branch is a branch name.')
			const read = await readAt(projectId, { branch: viewOptions.branch })
			return { phase, branch: viewOptions.branch, read }
		}
		const branch = effectiveDefaultBranch(await (await options.repositories()).repository(projectId))
		return { phase, branch, read: await projectSettings(projectId) }
	}

	async function inspectEngine(engine: Readonly<{ workspace: Pick<FileNativePersistence['workspace'], 'readInspected'> }>): Promise<ChangeSetWorkspaceSettings & { resource?: JsonObject }> {
		let inspected
		try { inspected = await engine.workspace.readInspected() }
		catch (error) {
			if (error instanceof PersistenceError) throw new WorkspaceSettingsError('workspace.settings_unreadable', `The Workspace manifest in the change set cannot be read: ${error.message}`, error.diagnostics)
			throw error
		}
		if (inspected.inspection.state === 'missing_manifest' || !inspected.resource || !inspected.revision) return { state: 'absent' }
		if (inspected.inspection.state === 'unsupported')
			return { state: 'unsupported', revision: inspected.revision, schemaVersion: inspected.resource.schemaVersion, diagnostics: inspected.inspection.diagnostics }
		const validation = validateWorkspaceSettings(inspected.resource)
		return validation.ok
			? { state: 'valid', revision: inspected.revision, settings: validation.settings, resource: inspected.resource }
			: { state: 'invalid', revision: inspected.revision, diagnostics: validation.diagnostics, resource: inspected.resource }
	}

	async function readInChangeSet(idOrSlug: string, changeSetId: string, actor: ProjectActor): Promise<ChangeSetWorkspaceSettings> {
		return options.changeSets().read(idOrSlug, changeSetId, actor, async (reader) => {
			const { resource: _resource, ...result } = await inspectEngine(reader)
			void _resource
			return result
		})
	}

	async function configure(idOrSlug: string, changeSetId: string, change: WorkspaceSettingsChange, actor: ProjectActor, configureOptions: Readonly<{ expectedRevision?: unknown }> = {}): Promise<ConfigureOutcome> {
		const expected = configureOptions.expectedRevision
		if (expected !== undefined && typeof expected !== 'string') throw new WorkspaceSettingsError('workspace.invalid_change', 'expectedRevision is the revision read before the change.')
		if (!isRecord(change) || typeof change.op !== 'string') throw new WorkspaceSettingsError('workspace.invalid_change', 'Name the change (op).')
		const projects = await options.projects()
		const project = await projects.findProject(idOrSlug)
		// 預設分支只用來初始化（23 §2 第 1.6 點）；在寫入之外讀，寫入裡持有專案的 git 鎖，不能再讀 Git。
		const defaultBranch = project ? effectiveDefaultBranch(await (await options.repositories()).repository(project.id)) : null
		let partitionId: string | undefined
		let settings: WorkspaceSettings | undefined
		let revision: string | undefined
		const outcome = await options.changeSets().write(idOrSlug, changeSetId, actor, {
			categories: ['config'],
			run: async (engine) => {
				const current = await inspectEngine(engine)
				if (change.op === 'initialize') {
					if (current.state !== 'absent') throw new WorkspaceSettingsError('workspace.already_initialized', 'The change set already has a Workspace; change its settings instead of initializing it.')
					if (defaultBranch === null) throw unreadable('The project has no default branch yet.')
					const initial = initialWorkspaceSettings({ schemaVersion: CURRENT_WORKSPACE_SCHEMA_VERSION, defaultBranch, generateId: generateUuidV7 })
					revision = await engine.workspace.create(initial as unknown as WorkspaceManifest)
					settings = initial
					partitionId = Object.keys(initial.partitions)[0]
					return
				}
				if (current.state === 'absent') throw new WorkspaceSettingsError('workspace.not_initialized', 'The change set has no Workspace yet; initialize it first (op: initialize).')
				if (current.state === 'unsupported') throw new WorkspaceSettingsError('workspace.schema_unsupported', 'The Workspace in the change set is at another schemaVersion; this specdesk only writes the current one (D62).', current.diagnostics)
				if (expected !== undefined && expected !== current.revision) throw new WorkspaceSettingsError('workspace.revision_conflict', 'The Workspace settings changed since they were read; read them again.')
				const applied = applySettingsChange(current.resource!, change, generateUuidV7)
				partitionId = applied.partitionId
				settings = applied.settings
				// 內容沒有改變時，變更集的寫入不會產生 commit（`written: false`），寫入序號也不變。
				const result = await engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision as never, resource: applied.settings as unknown as WorkspaceManifest })
				if (!result.ok) throw new WorkspaceSettingsError('workspace.revision_conflict', 'The Workspace settings changed during the write; read them again.')
				revision = result.revision
			},
		})
		return {
			written: outcome.written,
			changeSet: outcome.changeSet,
			settings: settings!,
			revision: revision!,
			...(partitionId !== undefined ? { partitionId } : {}),
		}
	}

	return Object.freeze({ readAt, projectSettings, personalTokenPolicy, defaultTargetBranch, detectInitialized, afterFetch, invalidate, view, readInChangeSet, configure })
}
