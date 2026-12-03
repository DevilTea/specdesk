import { rm } from 'node:fs/promises'

import type { Kysely } from 'kysely'

import { diagnostics } from '../../logging/diagnostics'
import { auditErrorSummary } from '../../platform/accounts/audit'
import type { PlatformSchema } from '../../platform/database/schema'
import type { ProjectActor, ProjectService, ProjectView } from '../../platform/projects/service'
import { projectDataLayout } from './layout'
import type { ProjectRuntimeRegistry } from './registry'
import { createProjectWriteGate, type ProjectWriteGate } from './write-gate'

/**
 * 專案的封存、解除封存和刪除在伺服器上的流程（29 §7、D136、D185）。權限、狀態和 audit log 在
 * `ProjectService`；這裡負責順序、寫入閘門、runtime 的屏障（`registry.unload`）和資料目錄。CLI 不提供這三個動作：
 * 它們需要伺服器的 merge 佇列和 runtime（D193 的 CLI 不碰 clone、worktree 和交易日誌）。
 *
 * 封存的順序（D185）：
 * 1. 停止接受新的 merge（{@link ProjectLifecycle.mergesStopped}，P0-13 的 merge 入口要檢查；另外呼叫
 *    `hooks.stopMerges`）；
 * 2. 等這個專案的 merge 佇列清空（`hooks.drainMergeQueue`，P0-13）；
 * 3. 把已經定案的留言串執行一次歸檔 merge（`hooks.archiveFinalizedThreads`，P0-13 和第 1 階段的留言串）。失敗時
 *    留言串保留在資料庫，封存照常完成，結果和 audit log 列出還沒歸檔的留言串；
 * 4. 設成唯讀：在寫入閘門的獨占區段（`write-gate.ts`）裡寫入 `archived_at`，記進平台 audit log 和專案的操作紀錄。
 *    進行中的寫入先結束；之後的寫入在閘門裡重新讀到封存的狀態而被拒絕，所以 commit 之後沒有寫入會落地，即使請求
 *    在封存之前就開始了；
 * 5. `registry.unload`：關掉舊的 context（它的事件串流、租約跟著結束），之後的請求開新的 context；
 * 6. 停止定期 fetch（`hooks.stopFetch`，P0-09；P0-09 的 fetch 迴圈也要檢查狀態，`project.fetch`）。
 *
 * 第 4 步 commit 之前失敗時恢復 merge（`hooks.resumeMerges`）；commit 之後專案已經封存，不恢復 merge，照樣停止 fetch。解除封存時
 * 恢復 fetch，以及這個程序裡封存成功時停下的 merge：不然同一個程序裡解除封存之後，merge 和分支合併會一直回應 `merge.stopped`，
 * 直到重新啟動。解除封存和封存排在同一個序列裡，不會跑在封存 commit 之後的步驟前面。
 *
 * 刪除的順序（29 §7）：
 * 1. 權限、已封存、輸入的名稱先檢查（不進閘門），通過後在寫入閘門的獨占區段裡再檢查一次、標成刪除進行中：端點從這時起
 *    消失，runtime 也不會再開啟它；接著停止 fetch（`hooks.stopFetch`），等進行中的 fetch 和 G0 步驟結束；
 * 2. 盡量刪除遠端的備份 ref（`hooks.deleteRemoteBackups`，P0-11；要用到 Git 認證，所以在刪認證之前），刪不掉的
 *    列在結果和 audit log 裡讓人手動清理；
 * 3. `registry.unload`：等進行中的讀寫結束、關掉 context；
 * 4. 刪除資料目錄裡這個專案的子目錄（`projects/<id>/`，包括 G0 的 clone），以及專案在資料目錄裡的其他檔案
 *    （`hooks.removeProjectFiles`，例如 merge 服務記在記憶體裡的掃描結果）；
 * 5. 刪除資料庫裡這個專案的資料（`ProjectService.finishDelete`；token（P0-07）、G0 的 repo 設定和 Git 認證（P0-09）
 *    由 runtime 加進 `hooks.deleteTables`，留言串、核准由各自的工作項目加），記進平台 audit log。
 *
 * 任何一步失敗時專案停在刪除進行中（平台管理員的專案清單列出 `deleting`），平台管理員可以再刪一次（從第 1 步重新
 * 開始，已經做完的步驟重做也沒關係）。
 */
export type ProjectLifecycleHooks = Readonly<{
	stopMerges?: (projectId: string) => void | Promise<void>
	/** 封存在寫入 `archived_at` 之前失敗時，以及解除封存這個程序裡封存成功的專案時恢復 merge（每次 `stopMerges` 只對應一次）。 */
	resumeMerges?: (projectId: string) => void | Promise<void>
	drainMergeQueue?: (projectId: string) => Promise<void>
	/** 回傳還沒歸檔的留言串；丟出錯誤也算失敗，封存照常完成。 */
	archiveFinalizedThreads?: (projectId: string) => Promise<Readonly<{ unarchived: readonly string[] }>>
	stopFetch?: (projectId: string) => void | Promise<void>
	resumeFetch?: (projectId: string) => void | Promise<void>
	/** 回傳刪不掉的遠端備份 ref。 */
	deleteRemoteBackups?: (projectId: string) => Promise<Readonly<{ remaining: readonly string[] }>>
	/** 刪除專案在資料目錄裡 `projects/<id>/` 以外的檔案（在 `registry.unload` 之後）。 */
	removeProjectFiles?: (projectId: string) => Promise<void>
	deleteTables?: readonly ((trx: Kysely<PlatformSchema>, projectId: string) => Promise<void>)[]
	/**
	 * 刪除專案時，在標成刪除進行中之後、刪遠端備份和資料目錄之前拿的鎖（P0-09：G0 的步驟鎖，`setup.ts` 的
	 * `lock`）：進行中的驗證、clone 先結束，之後才刪目錄，不會留下刪除之後才 clone 好的目錄。
	 */
	holdSetup?: <T>(projectId: string, run: () => Promise<T>) => Promise<T>
}>

export type ArchiveOutcome = Readonly<{
	project: ProjectView
	/**
	 * 還沒歸檔進 Git 的留言串（D185）；歸檔 merge 失敗時 `archiveMergeError` 是錯誤代碼和失敗的分類（`auditErrorSummary`，
	 * 例如 `repository.write_failed (auth)`；沒有代碼的錯誤是 `unexpected_error`），不帶錯誤訊息（D205）。
	 */
	unarchivedThreads: readonly string[]
	archiveMergeError: string | null
}>

export type DeleteOutcome = Readonly<{
	project: Readonly<{ id: string; slug: string; name: string }>
	/** 刪不掉、要手動清理的遠端備份 ref。 */
	remainingBackupRefs: readonly string[]
}>

export type ProjectLifecycle = Readonly<{
	archive: (idOrSlug: string, actor: ProjectActor) => Promise<ArchiveOutcome>
	unarchive: (idOrSlug: string, actor: ProjectActor) => Promise<ProjectView>
	delete: (idOrSlug: string, input: Readonly<{ confirmName: unknown }>, actor: ProjectActor) => Promise<DeleteOutcome>
	/** 封存流程已經停止接受新的 merge（P0-13 的 merge 入口檢查）。 */
	mergesStopped: (projectId: string) => boolean
}>

export type ProjectLifecycleOptions = Readonly<{
	projects: () => Promise<ProjectService>
	registry: ProjectRuntimeRegistry
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	/** 寫入閘門；伺服器和請求共用同一個（`runtime.ts`）。沒有給時自己建一個（只給測試）。 */
	writeGate?: ProjectWriteGate
	hooks?: ProjectLifecycleHooks
	/** 刪除專案的子目錄；只給測試替換（例如確認它在 `unload` 之後才執行）。 */
	removeDirectory?: (path: string) => Promise<void>
}>

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error)

export function createProjectLifecycle(options: ProjectLifecycleOptions): ProjectLifecycle {
	const hooks = options.hooks ?? {}
	const gate = options.writeGate ?? createProjectWriteGate()
	/** 進行中的封存流程數（同一個專案同時有兩個封存請求時，各自結束不會清掉對方的旗標）。 */
	const stopped = new Map<string, number>()
	const removeDirectory = options.removeDirectory ?? (path => rm(path, { recursive: true, force: true, maxRetries: 3 }))

	/**
	 * 同一個專案的封存和解除封存一次一個：後到的等前一個整個結束（包括封存 commit 之後的 `unload`、`stopFetch`），再重新檢查
	 * （多半是已經封存了）。解除封存的 `resumeFetch`、`resumeMerges` 不會跑在封存的 `stopFetch` 前面。
	 */
	const archiving = new Map<string, Promise<unknown>>()
	/**
	 * 在這個程序裡封存成功、merge 服務還停著的專案（封存 commit 之後不恢復 merge）。解除封存時只恢復這裡記下的：程序在封存期間
	 * 重新啟動過時，新的 merge 服務本來就沒有停，不能再減一次。
	 */
	const mergesHeldByArchive = new Set<string>()

	async function serialized<T>(projects: ProjectService, idOrSlug: string, work: () => Promise<T>): Promise<T> {
		const key = (await projects.resolveProjectId(idOrSlug)) ?? idOrSlug
		const previous = archiving.get(key) ?? Promise.resolve()
		const current = previous.catch(() => undefined).then(work)
		archiving.set(key, current)
		try {
			return await current
		}
		finally {
			if (archiving.get(key) === current) archiving.delete(key)
		}
	}

	async function archive(idOrSlug: string, actor: ProjectActor): Promise<ArchiveOutcome> {
		const projects = await options.projects()
		return serialized(projects, idOrSlug, () => archiveNow(projects, idOrSlug, actor))
	}

	async function archiveNow(projects: ProjectService, idOrSlug: string, actor: ProjectActor): Promise<ArchiveOutcome> {
		// 權限和狀態先檢查，不通過時什麼都不停。
		const target = await projects.checkArchive(idOrSlug, actor, true)
		stopped.set(target.id, (stopped.get(target.id) ?? 0) + 1)
		let project: ProjectView | undefined
		let unarchivedThreads: readonly string[] = []
		let archiveMergeError: string | null = null
		try {
			try {
				await hooks.stopMerges?.(target.id)
				await hooks.drainMergeQueue?.(target.id)
				try {
					unarchivedThreads = (await hooks.archiveFinalizedThreads?.(target.id))?.unarchived ?? []
				}
				catch (error) {
					// 回應和 audit log 只帶錯誤代碼和分類，完整的訊息（可能有 git 的輸出）只寫進伺服器的 log（D205）。
					archiveMergeError = auditErrorSummary(error)
					diagnostics.warn(`specdesk: the archive merge of project ${target.slug} failed; its finalized threads stay in the database: ${errorMessage(error)}`)
				}
				project = await gate.exclusive(target.id, () => projects.archive(target.id, actor, { unarchivedThreads, archiveMergeError }))
				mergesHeldByArchive.add(target.id)
			}
			catch (error) {
				// 還沒封存：恢復 merge。
				await hooks.resumeMerges?.(target.id)
				throw error
			}
			// 已經封存：之後失敗也不恢復 merge，照樣停止 fetch。
			try {
				await options.registry.unload(target.id)
			}
			finally {
				await hooks.stopFetch?.(target.id)
			}
			return { project, unarchivedThreads, archiveMergeError }
		}
		finally {
			// 封存完成後由資料庫的狀態擋 merge（22 §3）。
			const left = (stopped.get(target.id) ?? 1) - 1
			if (left > 0) stopped.set(target.id, left)
			else stopped.delete(target.id)
		}
	}

	async function unarchive(idOrSlug: string, actor: ProjectActor): Promise<ProjectView> {
		const projects = await options.projects()
		return serialized(projects, idOrSlug, async () => {
			const project = await projects.unarchive(idOrSlug, actor)
			// 這個程序裡封存成功時停下的 merge（commit 之後不恢復）在這裡恢復；封存之後重新啟動過就沒有要恢復的。
			if (mergesHeldByArchive.delete(project.id)) await hooks.resumeMerges?.(project.id)
			await hooks.resumeFetch?.(project.id)
			return project
		})
	}

	async function remove(idOrSlug: string, input: Readonly<{ confirmName: unknown }>, actor: ProjectActor): Promise<DeleteOutcome> {
		const projects = await options.projects()
		// 權限、已封存、名稱先檢查，不改也不鎖任何東西：不符的請求不會進入閘門的獨占區段，排在寫入後面或擋住寫入。
		// 回傳的是專案 ID（閘門以 ID 為單位，請求可能帶 slug）。獨占區段裡 beginDelete 會再檢查一次。
		const projectId = await projects.checkDelete(idOrSlug, input, actor)
		const target = await gate.exclusive(projectId, () => projects.beginDelete(idOrSlug, input, actor))
		mergesHeldByArchive.delete(target.id)
		// 停止 fetch、等進行中的 fetch（包括重新 clone）結束：不靠「封存時已經停了」，封存可能不是經過這個程序的
		// lifecycle（例如重新啟動之後），刪掉的目錄也就不會被進行中的重新 clone 再建出來。
		await hooks.stopFetch?.(target.id)
		const hold = hooks.holdSetup ?? (<T>(_id: string, run: () => Promise<T>) => run())
		return hold(target.id, () => removeData(projects, target, actor))
	}

	async function removeData(projects: ProjectService, target: Readonly<{ id: string; slug: string; name: string }>, actor: ProjectActor): Promise<DeleteOutcome> {
		let remainingBackupRefs: readonly string[] = []
		if (hooks.deleteRemoteBackups) {
			try {
				remainingBackupRefs = (await hooks.deleteRemoteBackups(target.id)).remaining
			}
			catch (error) {
				// 盡量刪除：刪不掉照樣繼續，留下紀錄讓人手動清理（29 §7）。紀錄只帶錯誤代碼和分類（D205）。
				diagnostics.warn(`specdesk: could not list or delete the remote backup refs of project ${target.slug}: ${errorMessage(error)}`)
				remainingBackupRefs = [`(could not list or delete the backup refs: ${auditErrorSummary(error)})`]
			}
		}
		// 屏障：等進行中的讀寫結束、關掉 context，之後才刪目錄。
		await options.registry.unload(target.id)
		await removeDirectory(projectDataLayout(options.dataDirectory, target.id).root)
		await hooks.removeProjectFiles?.(target.id)
		await projects.finishDelete(target.id, actor, { remainingBackupRefs }, hooks.deleteTables ?? [])
		return { project: target, remainingBackupRefs }
	}

	return Object.freeze({
		archive,
		unarchive,
		delete: remove,
		mergesStopped: (projectId: string) => (stopped.get(projectId) ?? 0) > 0,
	})
}
