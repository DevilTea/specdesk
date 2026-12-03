import { diagnostics as log } from '../../logging/diagnostics'
import { ChangeSetGitError, isSymbolicRef, resolveCommit } from '../../platform/git/change-sets'
import { gitTemporaryDirectory, withGitSession, type GitSessionOptions } from '../../platform/git/isolated-git'
import type { ProjectRepositoryStore } from '../../platform/repositories/store'
import { messageFilePath, validateArchiveFile, type ArchivedMessage, type ArchivedThread, type ArchivedTombstone, ARCHIVE_DIRECTORY } from '../../platform/reviews/archive-format'
import { readArchiveListing, readBlobs } from '../../platform/reviews/archive-git'
import type { ProjectGitLock } from './git-lock'
import { projectDataLayout } from './layout'
import type { WorkspaceSettingsService } from './workspace-settings'

/**
 * 讀已經歸檔的留言串（P1-11；27 §4 第 8 點，D83）：一律讀歸檔分支的最新狀態（服務最近一次 fetch 的 `refs/remotes/origin/<歸檔分支>`），
 * 不管留言的人當時看的是哪個分支，因為留言不綁分支（27 §1）。歸檔分支照專案預設分支上的 Workspace 設定（D166）；設定讀不到或不合法時
 * 用專案預設分支（歸檔分支的初始值，D83）。
 *
 * - 只認有 `thread.json` 的留言串（`archive-format.ts`：同一個留言串的 `thread.json` 一定在訊息之後寫進去）。
 * - 驗不過 schema 的檔案（繞過服務的修改）不採用，只記 log。
 * - `thread.json` 和刪除標記照 `reviews/` 的 tree ID 快取，歸檔分支沒有變時不重新讀；訊息在讀一個留言串時才讀。
 */

export type ArchiveSnapshot = Readonly<{
	branch: string | null
	commit: string | null
	threads: ReadonlyMap<string, ArchivedThread>
	/** 留言串 ID → 刪除標記。 */
	tombstones: ReadonlyMap<string, readonly ArchivedTombstone[]>
	/** 相對於 `reviews/` 的路徑 → blob ID。 */
	files: ReadonlyMap<string, string>
}>

export type ArchiveReader = Readonly<{
	/** 歸檔分支（專案預設分支上的設定；讀不到時是專案預設分支）。 */
	archiveBranch(projectId: string): Promise<string | null>
	snapshot(projectId: string): Promise<ArchiveSnapshot>
	/** 一個已經歸檔的留言串的訊息，照位置排列（驗不過的檔案不在裡面）。 */
	messages(projectId: string, snapshot: ArchiveSnapshot, threadId: string): Promise<readonly ArchivedMessage[]>
	forget(projectId: string): void
}>

export type ArchiveReaderOptions = Readonly<{
	repositories: () => Promise<ProjectRepositoryStore>
	workspaceSettings: () => Pick<WorkspaceSettingsService, 'projectSettings'>
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	gitLock: ProjectGitLock
	git?: GitSessionOptions
}>

const EMPTY: ArchiveSnapshot = Object.freeze({ branch: null, commit: null, threads: new Map(), tombstones: new Map(), files: new Map() })

export function createArchiveReader(options: ArchiveReaderOptions): ArchiveReader {
	const cache = new Map<string, Readonly<{ tree: string; threads: ReadonlyMap<string, ArchivedThread>; tombstones: ReadonlyMap<string, readonly ArchivedTombstone[]> }>>()

	async function gitOptions(): Promise<GitSessionOptions> {
		return { ...options.git, temporaryDirectory: options.git?.temporaryDirectory ?? await gitTemporaryDirectory(options.dataDirectory) }
	}

	async function archiveBranch(projectId: string): Promise<string | null> {
		const repository = await (await options.repositories()).repository(projectId)
		if (!repository) return null
		try {
			const read = await options.workspaceSettings().projectSettings(projectId)
			if (read.state === 'valid') return read.settings.branches.archive
		}
		catch (error) {
			log.warn(`specdesk: reading the archive branch of project ${projectId} failed; reading archived review threads from its default branch: ${error instanceof Error ? error.message : String(error)}`)
		}
		return repository.defaultBranchOverride ?? repository.defaultBranch
	}

	async function snapshot(projectId: string): Promise<ArchiveSnapshot> {
		const repository = await (await options.repositories()).repository(projectId)
		const branch = await archiveBranch(projectId)
		if (!repository || branch === null) return EMPTY
		const clone = projectDataLayout(options.dataDirectory, projectId).clone
		try {
			return await options.gitLock.shared(projectId, async () => withGitSession({ kind: 'none' }, async (session) => {
				const ref = `refs/remotes/origin/${branch}`
				const commit = await isSymbolicRef(session, clone, ref) ? undefined : await resolveCommit(session, clone, ref)
				if (commit === undefined) return { ...EMPTY, branch }
				const listing = await readArchiveListing(session, clone, { commit, workspacePath: repository.workspacePath })
				if (listing.tree === null) return { ...EMPTY, branch, commit }
				const cached = cache.get(projectId)
				if (cached?.tree === listing.tree) return { branch, commit, threads: cached.threads, tombstones: cached.tombstones, files: listing.files }
				const wanted = [...listing.files].filter(([path]) => /^[^/]+\/thread\.json$/u.test(path) || /^[^/]+\/tombstones\/[^/]+\.json$/u.test(path))
				const blobs = await readBlobs(session, clone, wanted.map(([, oid]) => oid))
				const threads = new Map<string, ArchivedThread>()
				const tombstones = new Map<string, ArchivedTombstone[]>()
				for (const [path, oid] of wanted) {
					const bytes = blobs.get(oid)
					const checked = bytes ? validateArchiveFile(`${ARCHIVE_DIRECTORY}/${path}`, bytes) : undefined
					if (!checked?.ok) {
						log.warn(`specdesk: the review archive file ${path} on ${branch} of project ${projectId} is not valid and is ignored: ${checked && !checked.ok ? checked.diagnostics.slice(0, 3).map(item => `${item.path} ${item.message}`).join('; ') : 'unreadable'}`)
						continue
					}
					if (checked.file.kind === 'thread') threads.set(checked.file.thread.id, checked.file.thread)
					else if (checked.file.kind === 'tombstone') tombstones.set(checked.file.tombstone.thread, [...(tombstones.get(checked.file.tombstone.thread) ?? []), checked.file.tombstone])
				}
				for (const list of tombstones.values()) list.sort((a, b) => a.id.localeCompare(b.id))
				cache.set(projectId, { tree: listing.tree, threads, tombstones })
				return { branch, commit, threads, tombstones, files: listing.files }
			}, await gitOptions()))
		}
		catch (error) {
			// 讀不到歸檔（例如 clone 暫時壞掉）：只回資料庫裡的，記 log；不讓讀留言串整個失敗。
			if (error instanceof ChangeSetGitError) {
				log.warn(`specdesk: reading the archived review threads of project ${projectId} failed; only the threads in the database are listed: ${error.message}`)
				return { ...EMPTY, branch }
			}
			throw error
		}
	}

	async function messages(projectId: string, current: ArchiveSnapshot, threadId: string): Promise<readonly ArchivedMessage[]> {
		const thread = current.threads.get(threadId)
		if (!thread || current.commit === null) return []
		const wanted: { position: number; oid: string }[] = []
		for (let position = 0; position < thread.messageCount; position++) {
			const oid = current.files.get(messageFilePath(threadId, position).slice(ARCHIVE_DIRECTORY.length + 1))
			if (oid) wanted.push({ position, oid })
		}
		const clone = projectDataLayout(options.dataDirectory, projectId).clone
		const blobs = await options.gitLock.shared(projectId, async () => withGitSession({ kind: 'none' }, session => readBlobs(session, clone, wanted.map(item => item.oid)), await gitOptions()))
		const found: ArchivedMessage[] = []
		for (const item of wanted) {
			const bytes = blobs.get(item.oid)
			const checked = bytes ? validateArchiveFile(messageFilePath(threadId, item.position), bytes) : undefined
			if (checked?.ok && checked.file.kind === 'message') found.push(checked.file.message)
			else log.warn(`specdesk: the review archive message ${threadId}/${item.position} of project ${projectId} is not valid and is ignored.`)
		}
		return found
	}

	return Object.freeze({ archiveBranch, snapshot, messages, forget: (projectId: string) => { cache.delete(projectId) } })
}
