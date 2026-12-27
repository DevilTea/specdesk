import { openProjectContext, type OpenedProjectContext, type ProjectContext, type ProjectContextExtension, type ProjectContextOptions } from './context'
import { isValidProjectId } from './layout'
import type { ProjectLookup } from './lookup'

/**
 * 專案 runtime 的登記表（P0-08）：第一次用到某個專案時才建立它的 context（{@link ProjectContext}），之後都用
 * 同一個。不同專案的 context 互不影響：各自的資料目錄、儲存引擎、鎖和事件。
 *
 * - 伺服器程序的實例守衛（D191、D194）完成之前不開啟任何專案（`ready`），所以不會在另一個實例還在執行時復原
 *   交易日誌。
 * - 同時要求同一個專案時共用同一次開啟；開啟失敗時不留下紀錄，下次再要求會重新開啟。
 * - 專案封存或刪除時（29 §7，P0-06）呼叫 {@link ProjectRuntimeRegistry.unload}：關掉 context，之後再要求會重新
 *   查詢和開啟。`unload` 是屏障：它先讓舊的 context 拒絕新的讀寫（`persistence.closed`），等主要 worktree 進行中
 *   的讀寫結束、擴充的 teardown 跑完才 resolve，所以 P0-06 在它 resolve 之後才能刪除資料目錄裡的專案子目錄。
 *   還拿著舊 context 的呼叫端（例如進行到一半的請求）之後的讀寫會被拒絕。
 */
export interface ProjectRuntimeRegistry {
	/** 取得專案的 context，必要時開啟。找不到專案時以 `project.not_found` reject。 */
	open(projectId: string): Promise<ProjectContext>
	/** 已經開好的 context；還沒開啟或正在開啟時是 undefined。 */
	peek(projectId: string): ProjectContext | undefined
	/** 目前開好的 context。 */
	loaded(): readonly ProjectContext[]
	/**
	 * 關掉一個專案的 context（正在開啟時等它開完再關），等進行中的讀寫結束才 resolve；之後舊的 context 拒絕任何
	 * 讀寫。沒有開啟時什麼都不做。
	 */
	unload(projectId: string): Promise<void>
	/** 關掉全部，之後 `open` 一律 reject。 */
	close(): Promise<void>
}

export type ProjectRuntimeErrorCode = 'project.not_found' | 'project.runtime_closed'

export class ProjectRuntimeError extends Error {
	readonly code: ProjectRuntimeErrorCode

	constructor(code: ProjectRuntimeErrorCode, message: string) {
		super(message)
		this.name = 'ProjectRuntimeError'
		this.code = code
	}
}

export type ProjectRuntimeRegistryOptions = ProjectContextOptions & Readonly<{
	lookup: ProjectLookup
	/** 實例守衛完成時 resolve（`instanceGuardReady()`）；沒有給時視為已完成（只給測試）。 */
	ready?: Promise<void>
	extensions?: readonly ProjectContextExtension[]
}>

type Entry = { opening: Promise<OpenedProjectContext>; opened?: OpenedProjectContext }

export function createProjectRuntimeRegistry(options: ProjectRuntimeRegistryOptions): ProjectRuntimeRegistry {
	const entries = new Map<string, Entry>()
	const extensions = options.extensions ?? []
	let closed = false

	async function openEntry(projectId: string): Promise<OpenedProjectContext> {
		await options.ready
		if (closed) throw closedError()
		const record = await options.lookup.find(projectId)
		if (!record || record.id !== projectId) throw new ProjectRuntimeError('project.not_found', `Project ${projectId} does not exist.`)
		return await openProjectContext(record, options, extensions)
	}

	return Object.freeze({
		open(projectId: string): Promise<ProjectContext> {
			if (closed) return Promise.reject(closedError())
			if (!isValidProjectId(projectId)) return Promise.reject(new ProjectRuntimeError('project.not_found', `Project ${projectId} does not exist.`))
			let entry = entries.get(projectId)
			if (!entry) {
				const created: Entry = { opening: openEntry(projectId) }
				entry = created
				entries.set(projectId, created)
				created.opening.then(
					(opened) => { created.opened = opened },
					() => { if (entries.get(projectId) === created) entries.delete(projectId) },
				)
			}
			return entry.opening.then(opened => opened.context)
		},
		peek(projectId: string): ProjectContext | undefined {
			return entries.get(projectId)?.opened?.context
		},
		loaded(): readonly ProjectContext[] {
			return [...entries.values()].flatMap(entry => entry.opened ? [entry.opened.context] : [])
		},
		async unload(projectId: string): Promise<void> {
			const entry = entries.get(projectId)
			if (!entry) return
			entries.delete(projectId)
			const opened = await entry.opening.catch(() => undefined)
			await opened?.close()
		},
		async close(): Promise<void> {
			closed = true
			const all = [...entries.values()]
			entries.clear()
			for (const entry of all) {
				const opened = await entry.opening.catch(() => undefined)
				await opened?.close()
			}
		},
	})
}

export function closedError(): ProjectRuntimeError {
	return new ProjectRuntimeError('project.runtime_closed', 'The project runtime has been closed.')
}
