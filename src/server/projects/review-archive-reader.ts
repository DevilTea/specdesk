import { diagnostics as log } from '../../logging/diagnostics'
import { ChangeSetGitError, isSymbolicRef, resolveCommit } from '../../platform/git/change-sets'
import { gitTemporaryDirectory, withGitSession, type GitSessionOptions } from '../../platform/git/isolated-git'
import type { ProjectRepositoryStore } from '../../platform/repositories/store'
import { ARCHIVE_DIRECTORY, classifyArchivePath, messageFilePath, validateArchiveFile, type ArchivedMessage, type ArchivedThread, type ArchivedTombstone } from '../../platform/reviews/archive-format'
import { archiveTreeOf, listArchiveTree, readBlobs } from '../../platform/reviews/archive-git'
import { mentionKey, type MessageRef } from '../../platform/reviews/mentions'
import type { ProjectGitLock } from './git-lock'
import { projectDataLayout } from './layout'
import type { WorkspaceSettingsService } from './workspace-settings'

/**
 * 讀已經歸檔的留言串（P1-11；27 §4 第 8 點，D83）：一律讀歸檔分支的最新狀態（服務最近一次 fetch 的 `refs/remotes/origin/<歸檔分支>`），
 * 不管留言的人當時看的是哪個分支，因為留言不綁分支（27 §1）。歸檔分支照專案預設分支上的 Workspace 設定（D166）；設定讀不到或不合法時
 * 用專案預設分支（歸檔分支的初始值，D83）。
 *
 * - 只認有 `thread.json` 的留言串（`archive-format.ts`：同一個留言串的 `thread.json` 一定在訊息之後寫進去），而且它的訊息檔案剛好是
 *   位置 `0` 到 `messageCount - 1`（照實際列出的檔案判斷，不照 `messageCount` 跑迴圈）；不一致的當成格式錯誤，不採用。
 * - 驗不過 schema 的檔案（繞過服務的修改）不採用，只記 log。
 * - 快取：每次讀取只跑一個 `ls-tree` 拿 `reviews/` 的 tree ID；tree 沒變時用快取裡解析好的留言串、刪除標記和訊息檔案的清單，不重新列。
 *   訊息的內容在讀一個留言串時才讀。
 */

export type ArchiveSnapshot = Readonly<{
	branch: string | null
	commit: string | null
	threads: ReadonlyMap<string, ArchivedThread>
	/** 留言串 ID → 刪除標記。 */
	tombstones: ReadonlyMap<string, readonly ArchivedTombstone[]>
	/** 留言串 ID → 位置 → 訊息檔案的 blob ID（只有採用的留言串）。 */
	messageFiles: ReadonlyMap<string, ReadonlyMap<number, string>>
}>

export type ArchiveReader = Readonly<{
	/** 歸檔分支（專案預設分支上的設定；讀不到時是專案預設分支）。 */
	archiveBranch(projectId: string): Promise<string | null>
	snapshot(projectId: string): Promise<ArchiveSnapshot>
	/** 一個已經歸檔的留言串的訊息，照位置排列（驗不過的檔案不在裡面）。 */
	messages(projectId: string, snapshot: ArchiveSnapshot, threadId: string): Promise<readonly ArchivedMessage[]>
	/**
	 * 指定的幾則訊息（P1-12 的收件匣）：只讀這些訊息的檔案，一次讀完。鍵是 `mentionKey`；留言串沒有採用、沒有那個位置或檔案驗不過的
	 * 不在結果裡。
	 */
	messagesAt(projectId: string, snapshot: ArchiveSnapshot, refs: readonly MessageRef[]): Promise<ReadonlyMap<string, ArchivedMessage>>
	forget(projectId: string): void
}>

export type ArchiveReaderOptions = Readonly<{
	repositories: () => Promise<ProjectRepositoryStore>
	workspaceSettings: () => Pick<WorkspaceSettingsService, 'projectSettings'>
	/** `SPECDESK_HOME`。 */
	dataDirectory: string
	gitLock: ProjectGitLock
	git?: GitSessionOptions
	/** 測試用：每次真的列出 `reviews/` 的 tree 時（確認快取）。 */
	onList?: (projectId: string, tree: string) => void
}>

type Parsed = Pick<ArchiveSnapshot, 'threads' | 'tombstones' | 'messageFiles'>

const EMPTY: ArchiveSnapshot = Object.freeze({ branch: null, commit: null, threads: new Map(), tombstones: new Map(), messageFiles: new Map() })

export function createArchiveReader(options: ArchiveReaderOptions): ArchiveReader {
	const cache = new Map<string, Readonly<{ tree: string; parsed: Parsed }>>()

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

	/** 解析列出的檔案：留言串、刪除標記和訊息檔案的清單。不一致的留言串不採用。 */
	function parse(projectId: string, branch: string, files: ReadonlyMap<string, string>, blobs: ReadonlyMap<string, Buffer>): Parsed {
		const threads = new Map<string, ArchivedThread>()
		const tombstones = new Map<string, ArchivedTombstone[]>()
		const messages = new Map<string, Map<number, string>>()
		const ignore = (path: string, why: string) => log.warn(`specdesk: the review archive file ${path} on ${branch} of project ${projectId} is not valid and is ignored: ${why}`)
		for (const [path, oid] of files) {
			const where = classifyArchivePath(`${ARCHIVE_DIRECTORY}/${path}`)
			if (where?.kind === 'message') {
				messages.set(where.thread, (messages.get(where.thread) ?? new Map<number, string>()).set(where.position, oid))
				continue
			}
			if (where === undefined) continue
			const bytes = blobs.get(oid)
			const checked = bytes ? validateArchiveFile(`${ARCHIVE_DIRECTORY}/${path}`, bytes) : undefined
			if (!checked?.ok) {
				ignore(path, checked && !checked.ok ? checked.diagnostics.slice(0, 3).map(item => `${item.path} ${item.message}`).join('; ') : 'unreadable')
				continue
			}
			if (checked.file.kind === 'thread') threads.set(checked.file.thread.id, checked.file.thread)
			else if (checked.file.kind === 'tombstone') tombstones.set(checked.file.tombstone.thread, [...(tombstones.get(checked.file.tombstone.thread) ?? []), checked.file.tombstone])
		}
		// 訊息檔案要剛好是 0 到 messageCount - 1。
		const messageFiles = new Map<string, ReadonlyMap<number, string>>()
		for (const [id, thread] of threads) {
			const listed = messages.get(id) ?? new Map<number, string>()
			const complete = listed.size === thread.messageCount && [...listed.keys()].every(position => position < thread.messageCount)
			if (!complete) {
				threads.delete(id)
				ignore(`${id}/thread.json`, `it counts ${thread.messageCount} messages, but ${listed.size} message files are on the branch`)
				continue
			}
			messageFiles.set(id, listed)
		}
		for (const list of tombstones.values()) list.sort((a, b) => a.id.localeCompare(b.id))
		return { threads, tombstones, messageFiles }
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
				const tree = await archiveTreeOf(session, clone, { commit, workspacePath: repository.workspacePath })
				if (tree === null) return { ...EMPTY, branch, commit }
				const cached = cache.get(projectId)
				if (cached?.tree === tree) return { branch, commit, ...cached.parsed }
				options.onList?.(projectId, tree)
				const files = await listArchiveTree(session, clone, tree)
				const wanted = [...files].filter(([path]) => { const kind = classifyArchivePath(`${ARCHIVE_DIRECTORY}/${path}`)?.kind; return kind === 'thread' || kind === 'tombstone' })
				const parsed = parse(projectId, branch, files, await readBlobs(session, clone, wanted.map(([, oid]) => oid)))
				cache.set(projectId, { tree, parsed })
				return { branch, commit, ...parsed }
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
		const listed = current.messageFiles.get(threadId)
		if (!listed || current.commit === null) return []
		const wanted = [...listed].sort((a, b) => a[0] - b[0])
		const clone = projectDataLayout(options.dataDirectory, projectId).clone
		const blobs = await options.gitLock.shared(projectId, async () => withGitSession({ kind: 'none' }, session => readBlobs(session, clone, wanted.map(([, oid]) => oid)), await gitOptions()))
		const found: ArchivedMessage[] = []
		for (const [position, oid] of wanted) {
			const bytes = blobs.get(oid)
			const checked = bytes ? validateArchiveFile(messageFilePath(threadId, position), bytes) : undefined
			if (checked?.ok && checked.file.kind === 'message') found.push(checked.file.message)
			else log.warn(`specdesk: the review archive message ${threadId}/${position} of project ${projectId} is not valid and is ignored.`)
		}
		return found
	}

	async function messagesAt(projectId: string, current: ArchiveSnapshot, refs: readonly MessageRef[]): Promise<ReadonlyMap<string, ArchivedMessage>> {
		const found = new Map<string, ArchivedMessage>()
		const wanted = refs.flatMap((ref) => {
			const oid = current.messageFiles.get(ref.threadId)?.get(ref.position)
			return oid === undefined ? [] : [{ ...ref, oid }]
		})
		if (wanted.length === 0 || current.commit === null) return found
		const clone = projectDataLayout(options.dataDirectory, projectId).clone
		const blobs = await options.gitLock.shared(projectId, async () => withGitSession({ kind: 'none' }, session => readBlobs(session, clone, [...new Set(wanted.map(item => item.oid))]), await gitOptions()))
		for (const item of wanted) {
			const bytes = blobs.get(item.oid)
			const checked = bytes ? validateArchiveFile(messageFilePath(item.threadId, item.position), bytes) : undefined
			if (checked?.ok && checked.file.kind === 'message') found.set(mentionKey(item.threadId, item.position), checked.file.message)
			else log.warn(`specdesk: the review archive message ${item.threadId}/${item.position} of project ${projectId} is not valid and is ignored.`)
		}
		return found
	}

	return Object.freeze({ archiveBranch, snapshot, messages, messagesAt, forget: (projectId: string) => { cache.delete(projectId) } })
}
