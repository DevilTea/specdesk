import { classifyGitFailure, errorTail, type GitFailureClass, type GitResult, type GitSession } from './isolated-git'

/**
 * 專案 G0 和定期 fetch 用到的 git 操作（23 §2 第 3–5 點、§2 第 6 點、D87、D175），都在隔離的 git session 裡執行
 * （`isolated-git.ts`）。這裡只組指令和解析輸出；狀態和資料庫在呼叫端。
 */

export type GitFailure = Readonly<{ ok: false; failure: GitFailureClass; detail: string }>

export function failureOf(result: Extract<GitResult, { ok: false }>): GitFailure {
	return { ok: false, failure: classifyGitFailure(result), detail: errorTail(result.stderr) }
}

export type RemoteRefs = Readonly<{
	/** `refs/heads/` 底下的分支（短名稱）和 commit。 */
	heads: ReadonlyMap<string, string>
	/** 遠端 HEAD 指向的分支（短名稱）；遠端沒有告訴我們時是 undefined。 */
	headBranch: string | undefined
}>

/** 解析 `git ls-remote --symref` 的輸出。 */
export function parseLsRemote(stdout: string): RemoteRefs {
	const heads = new Map<string, string>()
	let headBranch: string | undefined
	for (const line of stdout.split('\n')) {
		const symref = /^ref: refs\/heads\/(\S+)\tHEAD$/u.exec(line)
		if (symref) {
			headBranch = symref[1]
			continue
		}
		const ref = /^([0-9a-f]{40,64})\trefs\/heads\/(\S+)$/u.exec(line)
		if (ref) heads.set(ref[2]!, ref[1]!)
	}
	return { heads, headBranch }
}

/** 讀取權限的驗證：`git ls-remote --symref`（23 §2 第 3、4 點）。 */
export async function listRemoteRefs(session: GitSession, url: string): Promise<Readonly<{ ok: true; refs: RemoteRefs }> | GitFailure> {
	const result = await session.run([`--git-dir=${session.scratchGitDir}`, 'ls-remote', '--symref', '--', url])
	return result.ok ? { ok: true, refs: parseLsRemote(result.stdout) } : failureOf(result)
}

/** 寫入測試用的暫時 ref（23 §2 第 3 點）。 */
export const SETUP_CHECK_REF = 'refs/specdesk/setup-check'
/** 平台不接受 `refs/heads/` 以外的 ref 時改用的暫時分支（D87 的退回做法）。 */
export const SETUP_CHECK_BRANCH_REF = 'refs/heads/specdesk/setup-check'

export type WriteCheck = Readonly<{
	ok: true
	/** 變更集備份用哪一種 ref（D87）。 */
	backupRefKind: 'ref' | 'branch'
	/** 寫入測試的 ref 沒有刪掉時的提醒（要人手動清理）。 */
	warnings: readonly string[]
	/** 預設分支的 commit 裡有沒有 Workspace 的 manifest。 */
	workspaceFound: boolean
}>

/**
 * 寫入權限的驗證（23 §2 第 3 點）：把預設分支目前的 commit 推到 `refs/specdesk/setup-check`，成功就刪掉；
 * 平台拒絕這個 ref（不是認證失敗）時改推 `specdesk/setup-check` 分支。結果決定變更集備份用哪一種 ref（D87）。
 * 推的是遠端已經有的 commit，不會送出新的物件，也不會動到任何既有的分支。
 *
 * 順便用拿到的 commit 判斷預設分支上有沒有 Workspace（`<workspacePath>/workspace.json`）。
 */
export async function checkWriteAccess(session: GitSession, input: Readonly<{ url: string; branch: string; workspacePath: string }>): Promise<WriteCheck | GitFailure> {
	const gitDir = `--git-dir=${session.scratchGitDir}`
	const fetched = await session.run([gitDir, 'fetch', '--quiet', '--no-tags', '--depth=1', '--', input.url, `+refs/heads/${input.branch}:refs/specdesk-scratch/head`])
	if (!fetched.ok) return failureOf(fetched)
	const head = await session.run([gitDir, 'rev-parse', '--verify', 'refs/specdesk-scratch/head^{commit}'])
	if (!head.ok) return failureOf(head)
	const commit = head.stdout.trim()
	const manifest = await session.run([gitDir, 'cat-file', '-e', `${commit}:${input.workspacePath}/workspace.json`])
	const workspaceFound = manifest.ok

	const warnings: string[] = []
	let backupRefKind: 'ref' | 'branch' = 'ref'
	let pushed = await session.run([gitDir, 'push', '--quiet', '--no-verify', '--', input.url, `+${commit}:${SETUP_CHECK_REF}`])
	let ref = SETUP_CHECK_REF
	if (!pushed.ok) {
		const failure = failureOf(pushed)
		// 認證或連線的問題：改推分支也一樣會失敗。
		if (failure.failure !== 'rejected' && failure.failure !== 'other') return failure
		backupRefKind = 'branch'
		ref = SETUP_CHECK_BRANCH_REF
		pushed = await session.run([gitDir, 'push', '--quiet', '--no-verify', '--', input.url, `+${commit}:${SETUP_CHECK_BRANCH_REF}`])
		if (!pushed.ok) {
			const second = failureOf(pushed)
			return { ok: false, failure: second.failure, detail: `${failure.detail}\n${second.detail}`.trim() }
		}
	}
	const removed = await session.run([gitDir, 'push', '--quiet', '--no-verify', '--', input.url, `:${ref}`])
	if (!removed.ok) warnings.push(`The write check pushed ${ref} but could not delete it; delete it on the Git host by hand. (${errorTail(removed.stderr)})`)
	return { ok: true, backupRefKind, warnings, workspaceFound }
}

/** clone 到 `target`，checkout `branch`（23 §2 第 5 點）。本機的 repo 也走一般的傳輸（`--no-local`），不用 hard link。 */
export async function cloneRepository(session: GitSession, input: Readonly<{ url: string; branch: string; target: string; timeoutMs?: number }>): Promise<Readonly<{ ok: true }> | GitFailure> {
	const result = await session.run(['clone', '--quiet', '--no-local', '--origin', 'origin', '--branch', input.branch, '--', input.url, input.target], input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs })
	return result.ok ? { ok: true } : failureOf(result)
}

/** clone 裡的 commit 有沒有 Workspace 的 manifest。 */
export async function hasWorkspaceManifest(session: GitSession, clone: string, revision: string, workspacePath: string): Promise<boolean> {
	return (await session.run(['cat-file', '-e', `${revision}:${workspacePath}/workspace.json`], { cwd: clone })).ok
}

/** 定期 fetch（23 §2 第 6 點）：更新 clone 的遠端追蹤分支，刪掉遠端已經不存在的。 */
export async function fetchOrigin(session: GitSession, clone: string): Promise<Readonly<{ ok: true }> | GitFailure> {
	const result = await session.run(['fetch', '--quiet', '--prune', 'origin'], { cwd: clone })
	return result.ok ? { ok: true } : failureOf(result)
}
