import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { basename } from 'node:path'

import { resolveSpecdeskHome } from '../platform/config'
import type { ProjectService } from '../platform/projects/service'
import { deleteProjectTokens } from '../platform/projects/tokens'
import type { ProjectStateFlags } from '../platform/projects/state'
import { accessStorePaths } from './access/store'
import { getProjectService } from './platform-projects'
import type { ProjectContext, ProjectContextExtension } from './projects/context'
import { createDatabaseProjectLookup } from './projects/database-lookup'
import { createProjectLifecycle, type ProjectLifecycle, type ProjectLifecycleHooks } from './projects/lifecycle'
import { NO_PROJECTS } from './projects/lookup'
import { createProjectRuntimeRegistry, ProjectRuntimeError, type ProjectRuntimeRegistry } from './projects/registry'
import { transitionalProject as createTransitionalProject } from './projects/transitional'
import { createProjectWriteGate, type ProjectWriteGate } from './projects/write-gate'

/**
 * 伺服器程序的組成根（P0-08）：一個以專案為單位的 runtime 登記表，取代原本單一 Workspace 的全域單例
 * （`selected-workspace.ts`）。由 `server/plugins/project-runtime.ts` 啟動；測試直接呼叫
 * {@link startServerRuntime}。
 *
 * 路由目前還沒有依專案區分（`/projects/<slug>/mcp` 是 P0-17），所以過渡期的路由一律用
 * {@link transitionalProject}：`specdesk dev --workspace` 選定的 Workspace（`projects/transitional.ts`）。
 *
 * P0-06：給了 `projects`（伺服器一定給）時，專案的查詢改用平台資料庫的專案表格（`database-lookup.ts`），過渡期的
 * 專案也登記成一列（{@link ensureTransitionalProjectRegistered}），成員、職責、狀態機和封存刪除一樣套用在它身上。
 */
export type ServerRuntime = Readonly<{
	/** 這個伺服器程序的 ID（`X-Specdesk-Server-Instance`、事件串流的 `hello`），每個專案共用。 */
	serverInstanceId: string
	dataDirectory: string
	projects: ProjectRuntimeRegistry
	/** 封存、解除封存和刪除專案的流程（P0-06，`projects/lifecycle.ts`）。 */
	lifecycle: ProjectLifecycle
	/** 專案寫入的閘門（`projects/write-gate.ts`）：請求的寫入和封存、刪除共用。 */
	writeGate: ProjectWriteGate
	/** 專案服務（平台資料庫）；沒有給時用伺服器共用的那一份。 */
	projectService: () => Promise<ProjectService>
	/** 過渡期的專案 ID；伺服器沒有選定 Workspace 時是 undefined。 */
	transitionalProjectId?: string
	/** 過渡期選定的 Workspace 根目錄。 */
	transitionalWorkspaceRoot?: string
}>

export type ServerRuntimeOptions = Readonly<{
	/** `SPECDESK_HOME`；預設從環境變數解析。 */
	dataDirectory?: string
	/** 過渡期：選定的 Workspace 根目錄（`SPECDESK_WORKSPACE_ROOT`，P0-09 移除）。 */
	transitionalWorkspaceRoot?: string
	/** 實例守衛完成時 resolve；伺服器一定要給（`instanceGuardReady()`），測試可以省略。 */
	ready?: Promise<void>
	extensions?: readonly ProjectContextExtension[]
	/**
	 * 專案服務（P0-06）。給了的話，runtime 用平台資料庫查專案；沒給時只認得過渡期的專案（P0-08 的行為，給沒有開
	 * 平台資料庫的測試）。成員資格和狀態的檢查（存取守衛）一律用伺服器共用的專案服務。
	 */
	projects?: () => Promise<ProjectService>
	/** 封存和刪除的擴充點（P0-09、P0-11、P0-13）；測試也可以給。 */
	lifecycleHooks?: ProjectLifecycleHooks
}>

let current: ServerRuntime | undefined
/** 過渡期專案的登記（每個 runtime 一次）。 */
const registrations = new WeakMap<ServerRuntime, Promise<void>>()

export function startServerRuntime(options: ServerRuntimeOptions = {}): ServerRuntime {
	if (current) throw new Error('The server runtime has already been started.')
	const dataDirectory = options.dataDirectory ?? resolveSpecdeskHome()
	const serverInstanceId = randomUUID()
	const transitional = options.transitionalWorkspaceRoot === undefined ? undefined : createTransitionalProject(options.transitionalWorkspaceRoot)
	const projectService = options.projects ?? getProjectService
	const writeGate = createProjectWriteGate()
	const lookup = options.projects
		? createDatabaseProjectLookup({ projects: options.projects, ...(transitional ? { transitional } : {}) })
		: transitional?.lookup ?? NO_PROJECTS
	const projects = createProjectRuntimeRegistry({
		dataDirectory,
		serverInstanceId,
		lookup,
		...(options.projects ? { projectService: options.projects, writeGate } : {}),
		...(options.ready ? { ready: options.ready } : {}),
		...(options.extensions ? { extensions: options.extensions } : {}),
	})
	// 刪除過渡期的專案時，連同它在資料目錄裡的名冊一起刪掉：之後重新啟動、重新登記的專案從空的名冊開始，舊的名冊
	// token 不會跟著回來。
	const removeTransitionalRoster = transitional
		? async (projectId: string) => {
			if (projectId === transitional.projectId) await rm(accessStorePaths(dataDirectory, transitional.workspaceRoot).dir, { recursive: true, force: true, maxRetries: 3 })
		}
		: undefined
	const hooks: ProjectLifecycleHooks = {
		...options.lifecycleHooks,
		// 刪除專案時刪掉它的 token（29 §7、P0-07）。
		deleteTables: [deleteProjectTokens, ...(options.lifecycleHooks?.deleteTables ?? [])],
		...(removeTransitionalRoster || options.lifecycleHooks?.removeProjectFiles
			? { removeProjectFiles: async (projectId: string) => {
					await removeTransitionalRoster?.(projectId)
					await options.lifecycleHooks?.removeProjectFiles?.(projectId)
				} }
			: {}),
	}
	const lifecycle = createProjectLifecycle({ projects: projectService, registry: projects, dataDirectory, writeGate, hooks })
	current = Object.freeze({
		serverInstanceId,
		dataDirectory,
		projects,
		lifecycle,
		writeGate,
		projectService,
		...(transitional ? { transitionalProjectId: transitional.projectId, transitionalWorkspaceRoot: transitional.workspaceRoot } : {}),
	})
	return current
}

/** 伺服器的 runtime；還沒啟動時丟出錯誤。 */
export function getServerRuntime(): ServerRuntime {
	if (!current) throw new Error('The server runtime has not been started.')
	return current
}

/** 伺服器的 runtime；還沒啟動時是 undefined。 */
export function peekServerRuntime(): ServerRuntime | undefined {
	return current
}

/**
 * 把過渡期的專案登記進專案表格（`ProjectService.ensureTransitionalProject`），每個 runtime 只做一次；失敗時下次
 * 再試。沒有選定 Workspace 時什麼都不做。
 */
export function ensureTransitionalProjectRegistered(runtime: ServerRuntime = getServerRuntime()): Promise<void> {
	const id = runtime.transitionalProjectId
	if (id === undefined) return Promise.resolve()
	let pending = registrations.get(runtime)
	if (!pending) {
		pending = (async () => {
			const service = await runtime.projectService()
			await service.ensureTransitionalProject({ id, name: basename(runtime.transitionalWorkspaceRoot ?? id) || id })
		})()
		registrations.set(runtime, pending)
		pending.catch(() => { if (registrations.get(runtime) === pending) registrations.delete(runtime) })
	}
	return pending
}

/** 過渡期專案在存取守衛眼中的樣子：ID、目前的狀態（不存在時是 undefined）和專案服務。 */
export type TransitionalProjectGate = Readonly<{ projectId: string; state: ProjectStateFlags | undefined; projects: ProjectService }>

/**
 * 過渡期專案目前的狀態（每次讀資料庫）：存取守衛依它判斷成員資格和開放的介面（29 §8）。沒有選定 Workspace 時
 * 回傳 undefined。
 */
export async function transitionalProjectGate(): Promise<TransitionalProjectGate | undefined> {
	const runtime = peekServerRuntime()
	if (runtime?.transitionalProjectId === undefined) return undefined
	await ensureTransitionalProjectRegistered(runtime)
	const projects = await runtime.projectService()
	return { projectId: runtime.transitionalProjectId, state: await projects.projectState(runtime.transitionalProjectId), projects }
}

/**
 * 過渡期的專案 context（還沒有依專案區分的路由使用，P0-17 之後移除）。伺服器沒有選定 Workspace 時 reject。
 */
export function transitionalProject(): Promise<ProjectContext> {
	const runtime = getServerRuntime()
	if (runtime.transitionalProjectId === undefined)
		return Promise.reject(new ProjectRuntimeError('project.not_found', 'No Workspace is selected: start the server with specdesk dev --workspace <dir>.'))
	return runtime.projects.open(runtime.transitionalProjectId)
}

/** 關掉所有專案的 context。 */
export async function closeServerRuntime(): Promise<void> {
	const runtime = current
	current = undefined
	await runtime?.projects.close()
}
