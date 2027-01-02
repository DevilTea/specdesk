import { existsSync } from 'node:fs'
import { readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

import { isLocalConfigurationFailure, withoutRemoteLines, type GitResult, type GitSession } from './isolated-git'
import { commonDirectoryOf, failureOf, writeVerbatimAttributes, type GitFailure, type RemoteTarget } from './operations'

/**
 * 變更集用到的 git 操作（23 §3–§4；D21、D87、D133、D176、D184，P0-11），都在隔離的 git session 裡執行
 * （`isolated-git.ts`）。這裡只組指令和解析輸出；權限、狀態、鎖和資料庫在 `src/server/projects/change-sets.ts`。
 *
 * **ref 的配置**（內部配置，不是對外契約；D20：人和 Agent 都不直接操作 Git）：
 *
 * ```text
 * refs/specdesk/change-sets/<id>      變更集的「分支」：head（D21）。worktree 用 detached HEAD 指在同一個 commit
 * refs/specdesk/bases/<id>            變更集目前的 base（目標分支上的 commit）；衝突時「對方的版本」就在這裡
 * refs/specdesk/conflicts/<id>/<n>/ours  第 n 次同步有衝突時，同步前的 head（D176：「同步前的變更集 head 保留成 Git ref」）
 * refs/specdesk/conflicts/<id>/<n>/base  同一次同步前的 base（崩潰在資料庫記下衝突之前時，用它重算衝突的資源）
 * refs/specdesk/remote-backups/<id>   列出、還原遠端備份時暫時 fetch 下來的備份 commit
 * refs/specdesk/backups/<id>          最近一次建立的備份 commit；下一個備份把它帶成 parent，所以 push 不必強制更新
 *                                     （遠端的備份不是祖先時拒絕，不覆蓋，23 §3 第 7 點）
 * ```
 *
 * 變更集的 head 不放在 `refs/heads/` 底下：repo 的分支可能叫 `specdesk`（`refs/heads/specdesk` 和
 * `refs/heads/specdesk/...` 不能同時存在），而且 worktree 用 detached HEAD 就不受「同一個分支只能 checkout 一次」
 * 的限制。遠端備份（D87）推到 `refs/specdesk/change-sets/<id>`，平台不接受時推到 `refs/heads/specdesk/<id>`。
 *
 * 所有會寫入的指令都關掉自動維護（`gc.auto=0`、`maintenance.auto=false`）：自動 gc 會打包 ref，和同時進行的其他 git
 * 操作搶 ref 的鎖。`core.packedRefsTimeout` 拉長，刪 ref 遇到 fetch 正在改 `packed-refs` 時多等一下。
 */

export const CHANGE_SET_REF_PREFIX = 'refs/specdesk/change-sets/'
export const BASE_REF_PREFIX = 'refs/specdesk/bases/'
export const CONFLICT_REF_PREFIX = 'refs/specdesk/conflicts/'
export const FETCHED_BACKUP_REF_PREFIX = 'refs/specdesk/remote-backups/'
/** 平台不接受 `refs/specdesk/...` 時，備份改推的分支（D87）。 */
export const BACKUP_BRANCH_PREFIX = 'refs/heads/specdesk/'

export const changeSetRef = (id: string): string => `${CHANGE_SET_REF_PREFIX}${id}`
export const baseRef = (id: string): string => `${BASE_REF_PREFIX}${id}`
/** 第 `sync` 次同步有衝突時保留的 ref：`ours` 是同步前的 head，`base` 是同步前的 base（崩潰後重算衝突用）。 */
export const conflictRef = (id: string, sync: number, side: 'ours' | 'base'): string => `${CONFLICT_REF_PREFIX}${id}/${sync}/${side}`
export const fetchedBackupRef = (id: string): string => `${FETCHED_BACKUP_REF_PREFIX}${id}`
export const BACKUP_CHAIN_REF_PREFIX = 'refs/specdesk/backups/'
/** 最近一次建立的備份 commit（推之前就更新）：下一個備份把它當成 parent，push 才會是 fast-forward。 */
export const backupChainRef = (id: string): string => `${BACKUP_CHAIN_REF_PREFIX}${id}`

/** 遠端備份的 ref（D87）：G0 的寫入測試決定用哪一種（`backupRefKind`，clone 時定下）。 */
export function remoteBackupRef(kind: 'ref' | 'branch', id: string): string {
	return kind === 'ref' ? changeSetRef(id) : `${BACKUP_BRANCH_PREFIX}${id}`
}

/** 服務內部 commit 的身分（D27：Git 的 author 和 committer 是 bot；G0 的 bot 身分設定由 P0-13 補上之前用這個）。 */
export const SERVICE_COMMIT_IDENTITY = Object.freeze({ name: 'specdesk', email: 'specdesk@specdesk.invalid' })

/** 會寫入的指令前面加的設定。 */
export const WRITE_CONFIG: readonly string[] = Object.freeze([
	'-c', 'gc.auto=0',
	'-c', 'maintenance.auto=false',
	'-c', 'core.packedRefsTimeout=10000',
	'-c', `user.name=${SERVICE_COMMIT_IDENTITY.name}`,
	'-c', `user.email=${SERVICE_COMMIT_IDENTITY.email}`,
	// 不改換行。專案 repo 的 `.gitattributes` 的內容轉換（`text`、`eol`、`filter` 等）由 clone 的 `info/attributes` 關掉
	// （`operations.ts` 的 `verbatimAttributes`：clone 時寫好，加 worktree、重設、取出和 commit 之前都補寫，{@link ensureVerbatimAttributes}，20 §8）。
	'-c', 'core.autocrlf=false',
])

/**
 * 確認 clone 的 `info/attributes` 關掉 Workspace 的內容轉換（`operations.ts` 的 `verbatimAttributes`，20 §8）：只補寫這個檔案，冪等，
 * 不碰任何 worktree 的檔案（這個版本之前建立的 clone 的限制見那裡）。找 common dir 或寫檔案失敗時丟出 {@link ChangeSetGitError}，
 * 本機的擁有者或權限問題照樣分類成 `localConfiguration`（25 §2〔推得：D215〕）。
 */
export async function ensureVerbatimAttributes(session: GitSession, cwd: string, workspacePath: string): Promise<void> {
	const common = await commonDirectoryOf(cwd) ?? resolve(cwd, check('find the repository', await session.run(['rev-parse', '--git-common-dir'], { cwd })).trim())
	try {
		await writeVerbatimAttributes(common, workspacePath)
	}
	catch (error) {
		// 權限問題寫成 git 自己的說法，照同一條規則分類成 localConfiguration（`isLocalConfigurationFailure`）。
		const code = (error as NodeJS.ErrnoException | undefined)?.code
		const detail = code === 'EACCES' || code === 'EPERM' ? `unable to access '${join(common, 'info', 'attributes')}': Permission denied` : error instanceof Error ? error.message : String(error)
		throw new ChangeSetGitError('write the verbatim Workspace attributes', { ok: false, failure: 'other', detail })
	}
}

/** 失敗時丟出的錯誤：帶失敗的分類和已經遮掉機密的 git 輸出（只給 log）。 */
export class ChangeSetGitError extends Error {
	readonly failure: GitFailure['failure']
	readonly detail: string
	/**
	 * 本機檔案的擁有者或權限造成的失敗（dubious ownership、`Permission denied`、讀不到設定檔，25 §2〔推得：D215〕）。呼叫端
	 * 只記錄並標出，不搬開、不刪掉、不重建。
	 */
	readonly localConfiguration: boolean

	constructor(step: string, failure: GitFailure) {
		super(`git could not ${step} (${failure.failure}).`)
		this.name = 'ChangeSetGitError'
		this.failure = failure.failure
		this.detail = failure.detail
		this.localConfiguration = isLocalConfigurationFailure(failure.detail)
	}
}

function check(step: string, result: GitResult): string {
	if (!result.ok) throw new ChangeSetGitError(step, failureOf(result))
	return result.stdout
}

/**
 * git 沒有回答（逾時、關閉時被停掉、沒有執行，`exitCode` 是 null）：丟出 {@link ChangeSetGitError}。查「在不在」「是不是」的不能把它當成
 * 「不在」「不是」：結果不明的 merge 會被當成沒有落地（D183、D244），好的 worktree 會被當成壞掉搬開。
 * 執行的目錄不存在（`missingDirectory`）則是真的「不在」：worktree 或 clone 不見了，由呼叫端重建。
 */
export function assertAnswered(step: string, result: GitResult): void {
	if (!result.ok && result.exitCode === null && !result.missingDirectory) throw new ChangeSetGitError(step, failureOf(result))
}

const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u

export function isCommitId(value: unknown): value is string {
	return typeof value === 'string' && COMMIT_ID.test(value)
}

/**
 * 一個 rev 指到的 commit；不存在時回傳 undefined。git 因為本機的擁有者或權限失敗時丟出 {@link ChangeSetGitError}
 * （`localConfiguration`），不回傳 undefined：呼叫端會把「不存在」當成 worktree 或 ref 遺失而搬開、重建（D215）。git 沒有回答時也丟出
 * （{@link assertAnswered}）。
 */
export async function resolveCommit(session: GitSession, cwd: string, rev: string): Promise<string | undefined> {
	const result = await session.run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`], { cwd })
	if (!result.ok && isLocalConfigurationFailure(result.stderr)) throw new ChangeSetGitError(`read ${rev}`, failureOf(result))
	assertAnswered(`read ${rev}`, result)
	const value = result.ok ? result.stdout.trim() : ''
	return isCommitId(value) ? value : undefined
}

/** 改 ref；`expected` 給了就是條件更新（`update-ref <ref> <new> <old>`），ref 已經被改過時失敗。 */
export async function updateRef(session: GitSession, cwd: string, ref: string, commit: string, expected?: string): Promise<void> {
	check(`update ${ref}`, await session.run([...WRITE_CONFIG, 'update-ref', ref, commit, ...(expected !== undefined ? [expected] : [])], { cwd }))
}

/**
 * 一次原子地改好幾個 ref（`update-ref --stdin`，全部成功或全部不改）。`expected` 給了就是條件更新（null 是這個 ref
 * 必須還不存在）；`commit` 是 null 時刪掉那個 ref。同步要同時移動 head、base 和衝突的 ref，崩潰時不會只改到一半。
 */
export async function updateRefs(session: GitSession, cwd: string, updates: readonly Readonly<{ ref: string; commit: string | null; expected?: string | null }>[]): Promise<void> {
	if (updates.length === 0) return
	const lines = updates.map(update => update.commit === null
		? `delete ${update.ref}${typeof update.expected === 'string' ? ` ${update.expected}` : ''}`
		: update.expected === null
			? `create ${update.ref} ${update.commit}`
			: `update ${update.ref} ${update.commit}${update.expected !== undefined ? ` ${update.expected}` : ''}`)
	check('update refs', await session.run([...WRITE_CONFIG, 'update-ref', '--stdin'], { cwd, input: `start\n${lines.join('\n')}\nprepare\ncommit\n` }))
}

export async function deleteRef(session: GitSession, cwd: string, ref: string): Promise<void> {
	const result = await session.run([...WRITE_CONFIG, 'update-ref', '-d', ref], { cwd })
	if (!result.ok && await resolveCommit(session, cwd, ref) !== undefined) check(`delete ${ref}`, result)
}

/** 某個前綴底下的 ref（`for-each-ref`）。 */
export async function listRefs(session: GitSession, cwd: string, prefix: string): Promise<readonly Readonly<{ ref: string; commit: string }>[]> {
	const out = check('list refs', await session.run(['for-each-ref', '--format=%(objectname) %(refname)', prefix], { cwd }))
	return out.split('\n').flatMap((line) => {
		const [commit, ref] = line.trim().split(' ')
		return commit && ref && isCommitId(commit) ? [{ ref, commit }] : []
	})
}

/**
 * 在 clone 裡加一個 worktree，detached HEAD 指在 `commit`（23 §3 第 2 點：每個變更集在服務的 clone 裡有一個
 * worktree）。先清掉指向已經不存在的目錄的 worktree 紀錄。
 */
export async function addWorktree(session: GitSession, clone: string, path: string, commit: string, workspacePath: string): Promise<void> {
	await ensureVerbatimAttributes(session, clone, workspacePath)
	// 目錄已經不在的紀錄都是以前的；建到一半被砍掉的那一筆是鎖著的，`prune` 不會清。
	if (!existsSync(path)) await forgetWorktree(clone, path)
	await session.run([...WRITE_CONFIG, 'worktree', 'prune'], { cwd: clone })
	check('add a worktree', await session.run([...WRITE_CONFIG, 'worktree', 'add', '--quiet', '--detach', '--force', '--', path, commit], { cwd: clone }))
}

/** clone 裡指到 `path` 這個 worktree 的紀錄目錄（`.git/worktrees/<名稱>`）。只讀檔案，git 停掉之後也能用。 */
async function worktreeRecords(clone: string, path: string): Promise<readonly string[]> {
	const root = join(clone, '.git', 'worktrees')
	const ignoreMissing = (error: NodeJS.ErrnoException) => {
		if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
		throw error
	}
	const names = await readdir(root).catch(ignoreMissing) ?? []
	const parent = await realpath(dirname(path)).catch(ignoreMissing) ?? dirname(path)
	const records: string[] = []
	for (const name of names) {
		const pointer = await readFile(join(root, name, 'gitdir'), 'utf8').catch(ignoreMissing)
		if (pointer === undefined) continue
		const worktree = dirname(resolve(root, name, pointer.trim()))
		if (basename(worktree) === basename(path) && (dirname(worktree) === dirname(path) || dirname(worktree) === parent)) records.push(join(root, name))
	}
	return records
}

/**
 * worktree 是不是 `git worktree add` 建到一半就被砍掉的：git 開始時鎖住紀錄，取出全部的檔案之後才寫 index。這種 worktree 的檔案不完整，少掉的檔案
 * 不是有人刪的，裡面也沒有任何人的寫入。目錄或 clone 的紀錄不在時回傳 false。
 */
export async function isUnfinishedWorktree(clone: string, path: string): Promise<boolean> {
	return existsSync(path) && (await worktreeRecords(clone, path)).some(record => existsSync(join(record, 'locked')) && !existsSync(join(record, 'index')))
}

/** 刪掉 clone 裡 `path` 這個 worktree 的紀錄，包括鎖著的。只給目錄已經不在的 worktree 用。 */
export async function forgetWorktree(clone: string, path: string): Promise<void> {
	for (const record of await worktreeRecords(clone, path)) await rm(record, { recursive: true, force: true, maxRetries: 3 })
}

/** 清掉 clone 裡目錄已經不在的 worktree 紀錄（目錄搬走之後）。 */
export async function pruneWorktrees(session: GitSession, clone: string): Promise<void> {
	await session.run([...WRITE_CONFIG, 'worktree', 'prune'], { cwd: clone })
}

/** 移除 worktree（目錄和 clone 裡的紀錄）；已經不在時照樣成功。 */
export async function removeWorktree(session: GitSession, clone: string, path: string): Promise<void> {
	await session.run([...WRITE_CONFIG, 'worktree', 'remove', '--force', '--force', '--', path], { cwd: clone })
	await session.run([...WRITE_CONFIG, 'worktree', 'prune'], { cwd: clone })
}

/** worktree 的 HEAD 和有沒有還沒 commit 的變更（只看 Workspace 資料夾）。 */
export async function worktreeStatus(session: GitSession, worktree: string, workspacePath: string): Promise<Readonly<{ head: string | undefined; dirty: boolean }>> {
	const head = await resolveCommit(session, worktree, 'HEAD')
	const status = check('read the worktree status', await session.run(['status', '--porcelain', '-z', '--untracked-files=all', '--ignored=matching', '--', workspacePath], { cwd: worktree }))
	return { head, dirty: status.split('\0').some(entry => entry !== '') }
}

/** worktree 裡 Workspace 資料夾還沒 commit 的檔案（repo 裡的相對路徑，包括沒有追蹤的和被忽略的）。 */
export async function dirtyPaths(session: GitSession, worktree: string, workspacePath: string): Promise<readonly string[]> {
	const status = check('read the worktree status', await session.run(['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all', '--ignored=matching', '--', workspacePath], { cwd: worktree }))
	return status.split('\0').filter(entry => entry.length > 3).map(entry => entry.slice(3))
}

/**
 * 把 Workspace 資料夾的變更 commit 起來（23 §3 第 4 點：變更集只包含 Workspace 資料夾）。`.gitignore` 不擋服務
 * 寫的檔案（`--force`）。沒有變更時回傳 undefined，不產生 commit。HEAD 是 detached，commit 只移動 worktree 的 HEAD，
 * 呼叫端再用條件更新移動變更集的 ref。
 */
export async function commitWorkspace(session: GitSession, worktree: string, workspacePath: string, message: string): Promise<string | undefined> {
	// clone 可能是這個版本之前建立的：確認位元組原樣進 Git（20 §8）。
	await ensureVerbatimAttributes(session, worktree, workspacePath)
	const added = await session.run([...WRITE_CONFIG, 'add', '--all', '--force', '--', workspacePath], { cwd: worktree })
	if (!added.ok) {
		// Workspace 資料夾整個不存在（例如還沒建立）：只把已經追蹤的檔案標成刪除。
		if (!/did not match any files/u.test(added.stderr)) check('stage the Workspace', added)
		check('stage the Workspace', await session.run([...WRITE_CONFIG, 'rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', workspacePath], { cwd: worktree }))
	}
	const diff = await session.run(['diff', '--cached', '--quiet', '--no-ext-diff'], { cwd: worktree })
	if (diff.ok) return undefined
	if (diff.exitCode !== 1) check('compare the index', diff)
	check('commit', await session.run([...WRITE_CONFIG, 'commit', '--quiet', '--no-verify', '--no-gpg-sign', '--allow-empty-message', '-m', message], { cwd: worktree }))
	return (await resolveCommit(session, worktree, 'HEAD'))!
}

/**
 * worktree 換到 `commit`（`reset --hard`）：同步、改目標、還原之後，或交易日誌復原之前同步就中斷時。只動 Workspace
 * 以外的檔案和 Workspace 裡追蹤的檔案；沒有追蹤的檔案由儲存引擎的復原清掉（暫存檔）。
 */
export async function resetWorktree(session: GitSession, worktree: string, commit: string, workspacePath: string): Promise<void> {
	await ensureVerbatimAttributes(session, worktree, workspacePath)
	check('reset the worktree', await session.run([...WRITE_CONFIG, 'reset', '--quiet', '--hard', commit], { cwd: worktree }))
}

/**
 * 兩個 commit 之間改到的檔案（repo 裡的相對路徑），不偵測改名。給了 `workspacePath` 時只看 Workspace 資料夾；
 * `undefined` 是整個 repo（還原時找出不採用的、Workspace 以外的變更）。
 */
export async function changedPaths(session: GitSession, cwd: string, from: string, to: string, workspacePath: string | undefined): Promise<readonly string[]> {
	const out = check('diff', await session.run(['diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', from, to, ...(workspacePath === undefined ? [] : ['--', workspacePath])], { cwd }))
	return out.split('\0').filter(path => path !== '')
}

/**
 * `from..to` 裡有沒有 commit 把某個 Workspace 檔案改成 `snapshot` 裡的樣子（包括刪掉）。merge commit 只看和每一個 parent 都不同的檔案，從其中
 * 一邊帶進來的看那一邊的 commit。不偵測改名。
 *
 * - 加了又刪的檔案也算，不能因為兩端都沒有就略過：變更集和目標分支都新增同一個檔案是衝突，worktree 是目標的版本；目標又刪掉它之後，worktree 裡就
 *   沒有這個檔案，我方版本只在 clone 裡（D208）。
 * - 歷史很長時（大約 20,000 個 commit、每個改 20 個檔案），輸出會超過一次 git 的上限（64 MB）而丟出錯誤；呼叫端照分不出來處理。
 */
export async function matchesHistory(session: GitSession, cwd: string, input: Readonly<{ from: string; to: string; snapshot: string; workspacePath: string }>): Promise<boolean> {
	const tree = check('list the snapshot', await session.run(['ls-tree', '-r', '-z', '--full-tree', input.snapshot, '--', input.workspacePath], { cwd }))
	const present = new Map(tree.split('\0').filter(entry => entry !== '').map((entry) => {
		const [mode, , object] = entry.slice(0, entry.indexOf('\t')).split(' ')
		return [entry.slice(entry.indexOf('\t') + 1), `${mode} ${object}`] as const
	}))
	const log = check('read the target history', await session.run(['log', '--full-history', '-c', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '-z', '--format=', `${input.from}..${input.to}`, '--', input.workspacePath], { cwd })).split('\0')
	for (let index = 0; index < log.length; index++) {
		// `:<每個 parent 的 mode> <mode> <每個 parent 的物件> <物件> <狀態>`，前面有幾個冒號就有幾個 parent；下一段是路徑。
		const header = /^\n*(:+)(.*)$/u.exec(log[index]!)
		if (!header) continue
		const parents = header[1]!.length
		const fields = header[2]!.split(' ')
		const mode = fields[parents]!
		if (present.get(log[++index]!) === (mode === '000000' ? undefined : `${mode} ${fields[parents * 2 + 1]}`)) return true
	}
	return false
}

/**
 * worktree 裡的一個檔案換成 `commit` 的版本（`commit` 沒有那個檔案就刪掉）：採用目標分支的版本解衝突（23 §4 第 2 點）。
 * 呼叫端持有儲存引擎的鎖。
 */
export async function takeFileFrom(session: GitSession, worktree: string, commit: string, path: string, workspacePath: string): Promise<void> {
	await ensureVerbatimAttributes(session, worktree, workspacePath)
	const listed = check('list a file', await session.run(['ls-tree', '--full-tree', '--name-only', commit, '--', path], { cwd: worktree }))
	if (listed.split('\n').includes(path)) check('take the target version', await session.run([...WRITE_CONFIG, 'checkout', '--quiet', commit, '--', path], { cwd: worktree }))
	else check('take the target deletion', await session.run([...WRITE_CONFIG, 'rm', '-q', '-f', '--ignore-unmatch', '--', path], { cwd: worktree }))
}

/**
 * 同步（replay，D176）的新樹：從 `onto` 開始，`apply` 裡的路徑換成 `head` 的版本（`head` 沒有那個檔案就刪掉）。
 * 在暫時的 index 裡組，不動 worktree；回傳以 `onto` 為唯一 parent 的新 commit（不把目標分支 merge 進變更集，也不
 * 帶進舊目標的歷史）。
 */
export async function replayOnto(session: GitSession, cwd: string, input: Readonly<{ onto: string; head: string; apply: readonly string[]; message: string }>): Promise<string> {
	const indexFile = join(session.directory, `replay-${Date.now()}-${Math.random().toString(16).slice(2)}.index`)
	check('read the target tree', await session.run(['read-tree', input.onto], { cwd, indexFile }))
	for (let start = 0; start < input.apply.length; start += 200) {
		const chunk = input.apply.slice(start, start + 200)
		const present: string[] = []
		const absent: string[] = []
		const listed = check('list the change set tree', await session.run(['ls-tree', '-z', '--full-tree', input.head, '--', ...chunk], { cwd }))
		const inHead = new Set(listed.split('\0').filter(entry => entry !== '').map(entry => entry.slice(entry.indexOf('\t') + 1)))
		for (const path of chunk) (inHead.has(path) ? present : absent).push(path)
		if (present.length > 0) check('take the change set version', await session.run(['restore', '--staged', `--source=${input.head}`, '--', ...present], { cwd, indexFile }))
		if (absent.length > 0) check('take the change set deletion', await session.run(['update-index', '--force-remove', '--', ...absent], { cwd, indexFile }))
	}
	const tree = check('write the tree', await session.run(['write-tree'], { cwd, indexFile })).trim()
	return check('commit the sync', await session.run([...WRITE_CONFIG, 'commit-tree', tree, '-p', input.onto, '-m', input.message], { cwd })).trim()
}

/**
 * 某個 commit 裡的一個檔案（repo 裡的相對路徑）：只接受一般檔案，太大時不讀內容。不存在時回傳 null。
 */
export async function readCommittedFile(session: GitSession, cwd: string, commit: string, path: string, maxBytes: number): Promise<Readonly<{ size: number; content: string | null }> | null> {
	const listed = check('list a file', await session.run(['ls-tree', '-l', '-z', '--full-tree', commit, '--', path], { cwd }))
	const entry = listed.split('\0').find(item => item.endsWith(`\t${path}`))
	if (!entry) return null
	const [mode, type, oid, size] = (entry.split('\t')[0] ?? '').trim().split(/\s+/u)
	if ((mode !== '100644' && mode !== '100755') || type !== 'blob' || !oid) return { size: 0, content: null }
	if (Number(size) > maxBytes) return { size: Number(size), content: null }
	return { size: Number(size), content: check('read a file', await session.run(['cat-file', 'blob', oid], { cwd })) }
}

/**
 * 以 `base` 為基礎、把 `directory` 裡的 `<workspacePath>` 當成 Workspace 的內容做一個 commit（在暫時的 index 裡組，不動任何
 * worktree）：保留下來的舊 worktree 照它自己的 base 算出差異用（23 §6）。`directory` 的配置和 repo 相同。
 */
export async function commitDirectoryOnto(session: GitSession, cwd: string, input: Readonly<{ base: string; directory: string; workspacePath: string; message: string }>): Promise<string> {
	const indexFile = join(session.directory, `salvage-${Date.now()}-${Math.random().toString(16).slice(2)}.index`)
	await ensureVerbatimAttributes(session, cwd, input.workspacePath)
	check('read the base tree', await session.run(['read-tree', input.base], { cwd, indexFile }))
	check('stage the kept Workspace', await session.run([...WRITE_CONFIG, '--work-tree', input.directory, 'add', '--all', '--force', '--', input.workspacePath], { cwd, indexFile }))
	const tree = check('write the tree', await session.run(['write-tree'], { cwd, indexFile })).trim()
	return check('commit the kept Workspace', await session.run([...WRITE_CONFIG, 'commit-tree', tree, '-p', input.base, '-m', input.message], { cwd })).trim()
}

/** 一個 Git 物件的大小（位元組）；讀不到時是 undefined，git 沒有回答時丟出錯誤（{@link assertAnswered}）。 */
export async function objectSize(session: GitSession, cwd: string, object: string): Promise<number | undefined> {
	const result = await session.run(['cat-file', '-s', object], { cwd })
	assertAnswered('read an object size', result)
	return result.ok ? Number(result.stdout.trim()) : undefined
}

/** 從 `head` 沿第一個 parent 往回、不包括 `known` 和它們的祖先的 commit，新的在前，最多 `limit` 個。 */
export async function firstParentCommits(session: GitSession, cwd: string, head: string, known: readonly string[], limit: number): Promise<readonly string[]> {
	const listed = check('list the change set commits', await session.run(['rev-list', '--first-parent', `--max-count=${limit}`, head, ...known.map(commit => `^${commit}`)], { cwd }))
	return listed.split('\n').map(line => line.trim()).filter(isCommitId)
}

/** 一個 commit 的訊息。 */
export async function commitMessage(session: GitSession, cwd: string, commit: string): Promise<string> {
	return check('read a commit', await session.run(['show', '-s', '--format=%B', commit], { cwd }))
}

/**
 * 建立備份 commit（D87、D184）：樹和 `head` 相同，第一個 parent 是 `head`，接著是還沒解的衝突的同步前 head（我方的
 * 版本，23 §3 第 7 點「衝突也要備份」），最後是上一個備份 commit（`previous`，讓這次的 push 是 fast-forward）。訊息帶
 * trailer；`message` 拿到 tree 和照順序的 parents，回傳完整的訊息（加上簽章，D210）。不移動任何 ref。
 */
export async function createBackupCommit(session: GitSession, cwd: string, input: Readonly<{ head: string; ours: readonly string[]; previous?: string; message: (tree: string, parents: readonly string[]) => string }>): Promise<string> {
	const parents = [...new Set([input.head, ...input.ours, ...(input.previous ? [input.previous] : [])])]
	const tree = check('read the tree', await session.run(['rev-parse', '--verify', '--end-of-options', `${input.head}^{tree}`], { cwd })).trim()
	return check('create the backup commit', await session.run([...WRITE_CONFIG, 'commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', input.message(tree, parents)], { cwd })).trim()
}

/** 一個 commit 的 tree、照順序的 parents 和訊息（驗證備份的簽章用）。 */
export async function commitTreeParentsMessage(session: GitSession, cwd: string, commit: string): Promise<Readonly<{ tree: string; parents: readonly string[]; message: string }>> {
	const out = check('read a commit', await session.run(['show', '-s', '--format=%T%n%P%n%B', commit], { cwd }))
	const [tree = '', parents = '', ...message] = out.split('\n')
	return { tree: tree.trim(), parents: parents.trim().split(/\s+/u).filter(isCommitId), message: message.join('\n') }
}

/**
 * push 被拒絕是因為遠端的 ref 不是這次要推的 commit 的祖先（non-fast-forward），或不是租約預期的 commit。判斷只看 git 自己印的行
 * （{@link withoutRemoteLines}）：push 被 hook 拒絕或連線中斷時，hook 印出 `non-fast-forward`、`(fetch first)` 這類文字，不能讓
 * 服務把它當成遠端的備份分歧、停止備份等人決定（#60）。
 */
export type PushFailure = GitFailure & Readonly<{ diverged: boolean }>

/**
 * 推一個 commit 到遠端的 ref，**不強制更新**：遠端已經有的備份必須是這次要推的 commit 的祖先，否則拒絕、不覆蓋
 * （23 §3 第 7 點〔推得：D87〕）。拒絕時 `diverged` 是 true。
 */
export async function pushRef(session: GitSession, cwd: string, target: RemoteTarget, commit: string, remoteRef: string): Promise<Readonly<{ ok: true }> | PushFailure> {
	const result = await session.run([...WRITE_CONFIG, 'push', '--quiet', '--no-verify', '--', target.url, `${commit}:${remoteRef}`], { cwd })
	if (result.ok) return { ok: true }
	return { ...failureOf(result, { push: true }), diverged: /non-fast-forward|\(fetch first\)|\(stale info\)|Updates were rejected because/iu.test(withoutRemoteLines(result.stderr)) }
}

/**
 * 由人決定覆蓋分歧的遠端備份（23 §3 第 7 點）：強制更新，但只在遠端還是 `expected`（`null` 是遠端沒有這個 ref）時
 * （`--force-with-lease`）；這段時間又被換掉時拒絕（`diverged`）。refspec 不能帶 `+`：帶了就是無條件強制，git 不看
 * lease。
 */
export async function overwriteRemoteRef(session: GitSession, cwd: string, target: RemoteTarget, commit: string, remoteRef: string, expected: string | null): Promise<Readonly<{ ok: true }> | PushFailure> {
	const result = await session.run([...WRITE_CONFIG, 'push', '--quiet', '--no-verify', `--force-with-lease=${remoteRef}:${expected ?? ''}`, '--', target.url, `${commit}:${remoteRef}`], { cwd })
	if (result.ok) return { ok: true }
	return { ...failureOf(result, { push: true }), diverged: /stale info|non-fast-forward|\(fetch first\)/iu.test(withoutRemoteLines(result.stderr)) }
}

/**
 * 刪掉遠端的 ref，只在它還是 `expected` 時刪（`--force-with-lease`）。遠端換成了別的 commit 時拒絕（`diverged`），不刪掉
 * 別人推上去的東西。遠端已經沒有這個 ref 時，名稱是 `refs/` 開頭的話 git 同樣回報租約過時（` ! [rejected] (delete) -> <ref>
 * (stale info)`，2.50、2.51 實測），也是 `diverged`；git 自己印的 `error: unable to delete '<ref>': remote ref does not exist`
 * （名稱不是 `refs/` 開頭時）算成功。這兩個判斷都只看 git 自己印的行：hook 印出 `remote ref does not exist` 不能讓被拒絕或
 * 中斷的刪除被當成已經刪掉（遠端的 ref 會留著、之後也不再刪，#60）。
 */
export async function deleteRemoteRef(session: GitSession, cwd: string, target: RemoteTarget, remoteRef: string, expected: string): Promise<Readonly<{ ok: true }> | PushFailure> {
	const result = await session.run([...WRITE_CONFIG, 'push', '--quiet', '--no-verify', `--force-with-lease=${remoteRef}:${expected}`, '--', target.url, `:${remoteRef}`], { cwd })
	if (result.ok) return { ok: true }
	const own = withoutRemoteLines(result.stderr)
	if (/^error: unable to delete '[^'\n]*': remote ref does not exist$/mu.test(own)) return { ok: true }
	return { ...failureOf(result, { push: true }), diverged: /stale info|non-fast-forward/iu.test(own) }
}

/** 一個 commit 的 parent。 */
export async function commitParents(session: GitSession, cwd: string, commit: string): Promise<readonly string[]> {
	return check('read the parents', await session.run(['show', '-s', '--format=%P', commit], { cwd })).trim().split(/\s+/u).filter(isCommitId)
}

/** 這個 ref 是不是 symbolic ref（例如 `refs/remotes/origin/HEAD`），不是分支。git 沒有回答時丟出錯誤。 */
export async function isSymbolicRef(session: GitSession, cwd: string, ref: string): Promise<boolean> {
	const result = await session.run(['symbolic-ref', '--quiet', ref], { cwd })
	assertAnswered(`read ${ref}`, result)
	return result.ok
}

/**
 * 把 worktree 還原成 HEAD（寫入失敗時：引擎已經寫到 worktree、但這次寫入不算數）：追蹤的檔案回到 HEAD，Workspace
 * 資料夾裡沒有追蹤的檔案刪掉。呼叫端持有儲存引擎的鎖。
 */
export async function discardWorktreeChanges(session: GitSession, worktree: string, workspacePath: string): Promise<void> {
	await ensureVerbatimAttributes(session, worktree, workspacePath)
	check('reset the worktree', await session.run([...WRITE_CONFIG, 'reset', '--quiet', '--hard', 'HEAD'], { cwd: worktree }))
	check('clean the Workspace', await session.run([...WRITE_CONFIG, 'clean', '-q', '-f', '-d', '-x', '--', workspacePath], { cwd: worktree }))
}

/** 遠端某個前綴底下的 ref（`ls-remote`）。 */
export async function listRemoteRefsUnder(session: GitSession, cwd: string, target: RemoteTarget, prefix: string): Promise<Readonly<{ ok: true; refs: readonly Readonly<{ ref: string; commit: string }>[] }> | GitFailure> {
	const result = await session.run(['ls-remote', ...(target.local ? ['--upload-pack=git-upload-pack --strict'] : []), '--', target.url, `${prefix}*`], { cwd })
	if (!result.ok) return failureOf(result)
	const refs = result.stdout.split('\n').flatMap((line) => {
		const [commit, ref] = line.trim().split('\t')
		return commit && ref && isCommitId(commit) && ref.startsWith(prefix) ? [{ ref, commit }] : []
	})
	return { ok: true, refs }
}

/** 從遠端 fetch 指定的 ref 到本機的 ref（`+<remote>:<local>`）。 */
export async function fetchRefs(session: GitSession, clone: string, target: RemoteTarget, refspecs: readonly string[]): Promise<Readonly<{ ok: true }> | GitFailure> {
	if (refspecs.length === 0) return { ok: true }
	const result = await session.run([...WRITE_CONFIG, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', ...(target.local ? ['--upload-pack=git-upload-pack --strict'] : []), '--', target.url, ...refspecs], { cwd: clone })
	return result.ok ? { ok: true } : failureOf(result)
}

/** 遠端 ref 最新的 commit 和它的訊息（讀不到或太大時是 undefined）。 */
export type RemoteHead = Readonly<{ ref: string; commit: string; message: string | undefined }>

/**
 * 一次讀好幾個遠端 ref 最新的 commit 訊息（列出備份用）：fetch 到這次操作的暫存目錄裡另一個 bare repo（`--depth=1`，
 * 物件借用 clone 的，`objects/info/alternates`），不動 clone 本身，也不在 clone 留下 shallow 的紀錄。超過 `maxBytes`
 * 的 commit 和讀不到的 ref 的 `message` 是 undefined。fetch 本身失敗（連線、認證）時回傳失敗。
 */
export async function fetchRemoteHeads(session: GitSession, clone: string, target: RemoteTarget, refs: readonly Readonly<{ ref: string; commit: string }>[], maxBytes: number): Promise<Readonly<{ ok: true; heads: readonly RemoteHead[] }> | GitFailure> {
	if (refs.length === 0) return { ok: true, heads: [] }
	const gitDir = join(session.directory, `heads-${refs.length}-${Date.now()}`)
	check('create a scratch repository', await session.run(['init', '--quiet', '--bare', '--', gitDir], { cwd: session.directory }))
	const objects = check('locate the clone objects', await session.run(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: clone })).trim()
	await writeFile(join(gitDir, 'objects', 'info', 'alternates'), `${join(objects, 'objects')}\n`)
	const fetched = await session.run([...WRITE_CONFIG, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--depth=1', ...(target.local ? ['--upload-pack=git-upload-pack --strict'] : []), '--', target.url, ...refs.map((item, index) => `+${item.ref}:refs/heads/h${index}`)], { cwd: gitDir })
	if (!fetched.ok) return failureOf(fetched)
	const heads: RemoteHead[] = []
	for (const [index, item] of refs.entries()) {
		const commit = await resolveCommit(session, gitDir, `refs/heads/h${index}`)
		const size = commit ? await objectSize(session, gitDir, commit) : undefined
		const message = commit && size !== undefined && size <= maxBytes ? await session.run(['show', '-s', '--format=%B', commit], { cwd: gitDir }) : undefined
		heads.push({ ref: item.ref, commit: commit ?? item.commit, message: message?.ok ? message.stdout : undefined })
	}
	return { ok: true, heads }
}

/** `commit` 是不是 `descendant` 的祖先（或同一個）；其中一個不在 clone 裡時是 false，git 沒有回答時丟出錯誤（{@link assertAnswered}）。 */
export async function isAncestor(session: GitSession, cwd: string, commit: string, descendant: string): Promise<boolean> {
	const result = await session.run(['merge-base', '--is-ancestor', commit, descendant], { cwd })
	assertAnswered('compare two commits', result)
	return result.ok
}

/**
 * `commit` 是不是 `tips` 其中一個的歷史（D394 的「來源包含那次 merge」，merge 時的豁免用，D482 (4)）。`commit` 不是 commit ID、不在這個 clone 裡時
 * 當成沒有包含：豁免不算數，merge 照樣被擋（fail closed）。git 沒有回答時丟出錯誤，merge 也不會繼續。
 */
export async function containsCommit(session: GitSession, cwd: string, commit: string, tips: readonly string[]): Promise<boolean> {
	// 不在 clone 裡的 commit：`merge-base --is-ancestor` 失敗，也就是沒有包含。
	if (!isCommitId(commit)) return false
	for (const tip of tips) if (await isAncestor(session, cwd, commit, tip)) return true
	return false
}

/**
 * `commits` 裡哪些在這個 clone 裡（`known`），其中哪些是 `tips` 其中一個的歷史（`contained`）。不論有幾個 commit 都只問 git 兩次。
 * 不是 commit ID、不在 clone 裡的兩邊都沒有。git 沒有回答（包括 `tips` 讀不到）時丟出錯誤，不當成沒有包含。
 */
export async function containedCommits(session: GitSession, cwd: string, commits: readonly string[], tips: readonly string[]): Promise<Readonly<{ known: ReadonlySet<string>; contained: ReadonlySet<string> }>> {
	const ids = [...new Set(commits.filter(isCommitId))]
	if (ids.length === 0) return { known: new Set(), contained: new Set() }
	const objects = check('look up commits', await session.run(['cat-file', '--batch-check=%(objectname)'], { cwd, input: ids.map(id => `${id}^{commit}\n`).join('') })).trimEnd().split('\n')
	if (objects.length !== ids.length) throw new ChangeSetGitError('look up commits', { ok: false, failure: 'other', detail: `git answered ${objects.length} of ${ids.length}` })
	const known = new Set(ids.filter((id, index) => objects[index] === id))
	if (known.size === 0) return { known, contained: new Set() }
	const outside = new Set(check('compare commits', await session.run(['rev-list', '--stdin'], { cwd, input: [...known, ...tips.map(tip => `^${tip}`)].map(line => `${line}\n`).join('') })).split('\n'))
	return { known, contained: new Set([...known].filter(id => !outside.has(id))) }
}
