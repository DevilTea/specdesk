import { randomUUID } from 'node:crypto'

import { resolveSpecdeskHome } from '../platform/config'
import type { ProjectContext, ProjectContextExtension } from './projects/context'
import { NO_PROJECTS } from './projects/lookup'
import { createProjectRuntimeRegistry, ProjectRuntimeError, type ProjectRuntimeRegistry } from './projects/registry'
import { transitionalProject as createTransitionalProject } from './projects/transitional'

/**
 * 伺服器程序的組成根（P0-08）：一個以專案為單位的 runtime 登記表，取代原本單一 Workspace 的全域單例
 * （`selected-workspace.ts`）。由 `server/plugins/project-runtime.ts` 啟動；測試直接呼叫
 * {@link startServerRuntime}。
 *
 * 路由目前還沒有依專案區分（`/projects/<slug>/mcp` 是 P0-17），所以過渡期的路由一律用
 * {@link transitionalProject}：`specdesk dev --workspace` 選定的 Workspace（`projects/transitional.ts`）。
 */
export type ServerRuntime = Readonly<{
	/** 這個伺服器程序的 ID（`X-Specdesk-Server-Instance`、事件串流的 `hello`），每個專案共用。 */
	serverInstanceId: string
	dataDirectory: string
	projects: ProjectRuntimeRegistry
	/** 過渡期的專案 ID；伺服器沒有選定 Workspace 時是 undefined。 */
	transitionalProjectId?: string
}>

export type ServerRuntimeOptions = Readonly<{
	/** `SPECDESK_HOME`；預設從環境變數解析。 */
	dataDirectory?: string
	/** 過渡期：選定的 Workspace 根目錄（`SPECDESK_WORKSPACE_ROOT`，P0-09 移除）。 */
	transitionalWorkspaceRoot?: string
	/** 實例守衛完成時 resolve；伺服器一定要給（`instanceGuardReady()`），測試可以省略。 */
	ready?: Promise<void>
	extensions?: readonly ProjectContextExtension[]
}>

let current: ServerRuntime | undefined

export function startServerRuntime(options: ServerRuntimeOptions = {}): ServerRuntime {
	if (current) throw new Error('The server runtime has already been started.')
	const dataDirectory = options.dataDirectory ?? resolveSpecdeskHome()
	const serverInstanceId = randomUUID()
	const transitional = options.transitionalWorkspaceRoot === undefined ? undefined : createTransitionalProject(options.transitionalWorkspaceRoot)
	const projects = createProjectRuntimeRegistry({
		dataDirectory,
		serverInstanceId,
		lookup: transitional?.lookup ?? NO_PROJECTS,
		...(options.ready ? { ready: options.ready } : {}),
		...(options.extensions ? { extensions: options.extensions } : {}),
	})
	current = Object.freeze({ serverInstanceId, dataDirectory, projects, ...(transitional ? { transitionalProjectId: transitional.projectId } : {}) })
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
