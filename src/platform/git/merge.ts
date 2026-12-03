import { createHash } from 'node:crypto'

import { ChangeSetGitError, ensureVerbatimAttributes, isCommitId, listRemoteRefsUnder, WRITE_CONFIG } from './change-sets'
import type { GitResult, GitSession } from './isolated-git'
import { failureOf, type GitFailure, type RemoteTarget } from './operations'

/**
 * merge 用到的 git 操作（23 §5；D22、D86、D183，P0-13），在隔離的 git session 裡執行（`isolated-git.ts`）。這裡只組指令和
 * 解析輸出；權限、狀態、鎖、合併前的限制和資料庫在 `src/server/projects/merge.ts`。
 *
 * squash commit 不先寫進本機的分支：用 `commit-tree` 做出 commit 物件（樹是同步到最新目標分支之後的變更集 head，唯一的
 * parent 是目標分支目前的 commit），直接 push 到目標分支。push 成功之後才移動本機的遠端追蹤分支，所以「本機 commit 了但沒
 * push 成功的 merge」不會留在任何 ref 上（23 §5 第 5 點：視為沒有發生）。
 */

function check(step: string, result: GitResult): string {
	if (!result.ok) throw new ChangeSetGitError(step, failureOf(result))
	return result.stdout
}

/** Git 的 author 和 committer（bot 的身分，D27、D128）。 */
export type CommitIdentity = Readonly<{ name: string; email: string }>

/**
 * squash commit（D86）：樹和 `treeOf` 相同，唯一的 parent 是 `parent`，author 和 committer 都是 `identity`。`-c user.*` 放在
 * {@link WRITE_CONFIG} 後面，蓋掉服務內部的身分。`message` 拿到 tree 和 parents，回傳完整的訊息（加上簽章，D216）。不移動任何 ref。
 */
export async function createSquashCommit(session: GitSession, cwd: string, input: Readonly<{ treeOf: string; parent: string; message: (tree: string, parents: readonly string[]) => string; identity: CommitIdentity }>): Promise<string> {
	const tree = check('read the tree', await session.run(['rev-parse', '--verify', '--end-of-options', `${input.treeOf}^{tree}`], { cwd })).trim()
	const identity = ['-c', `user.name=${input.identity.name}`, '-c', `user.email=${input.identity.email}`]
	return check('create the merge commit', await session.run([...WRITE_CONFIG, ...identity, 'commit-tree', tree, '-p', input.parent, '-m', input.message(tree, [input.parent])], { cwd })).trim()
}

/**
 * 推 squash commit 到目標分支（23 §5 第 2.5 點）：只在遠端的分支還是 `expected` 時更新（`--force-with-lease`，refspec 不帶
 * `+`）。commit 的 parent 就是 `expected`，所以這是 fast-forward；租約另外擋住「遠端在這段時間被改過」（包括被強制推回比較舊
 * 的 commit），被拒絕時由呼叫端重新 fetch 判斷是哪一種拒絕。
 */
export async function pushToBranch(session: GitSession, cwd: string, target: RemoteTarget, commit: string, branch: string, expected: string): Promise<Readonly<{ ok: true }> | GitFailure> {
	const ref = `refs/heads/${branch}`
	const result = await session.run([...WRITE_CONFIG, 'push', '--quiet', '--no-verify', `--force-with-lease=${ref}:${expected}`, '--', target.url, `${commit}:${ref}`], { cwd })
	return result.ok ? { ok: true } : failureOf(result, { push: true })
}

/** 遠端分支現在指到的 commit（`ls-remote`）；分支不存在時 `commit` 是 null。連線或認證失敗時回傳失敗。 */
export async function remoteBranchCommit(session: GitSession, cwd: string, target: RemoteTarget, branch: string): Promise<Readonly<{ ok: true; commit: string | null }> | GitFailure> {
	const ref = `refs/heads/${branch}`
	const listed = await listRemoteRefsUnder(session, cwd, target, ref)
	if (!listed.ok) return listed
	return { ok: true, commit: listed.refs.find(item => item.ref === ref)?.commit ?? null }
}

/** clone 的主要 worktree 現在 checkout 的分支（短名稱）；detached HEAD 時是 undefined。 */
export async function checkedOutBranch(session: GitSession, clone: string): Promise<string | undefined> {
	const result = await session.run(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: clone })
	const branch = result.ok ? result.stdout.trim() : ''
	return branch === '' ? undefined : branch
}

/**
 * clone 的主要 worktree 換到 `commit`（23 §5 第 5 點：本機的目標分支一律重設成遠端的位置）：`reset --keep` 移動目前的分支，
 * 只換掉兩個 commit 之間不同的檔案；那些檔案在 worktree 裡有沒有 commit 的修改時不動、回傳失敗，不丟掉任何東西。
 */
export async function resetCheckoutKeep(session: GitSession, clone: string, commit: string, workspacePath: string): Promise<Readonly<{ ok: true }> | GitFailure> {
	await ensureVerbatimAttributes(session, clone, workspacePath)
	const result = await session.run([...WRITE_CONFIG, 'reset', '--quiet', '--keep', commit], { cwd: clone })
	return result.ok ? { ok: true } : failureOf(result)
}

export type MergeCandidate = Readonly<{ commit: string; tree: string; parents: readonly string[]; message: string }>

/**
 * `from..to`（沒有 `from` 時是 `to` 的整段歷史）之間 trailer 提到變更集 ID 的 commit，新的優先，帶 tree、照順序的 parents 和訊息
 * （崩潰復原時找服務自己的 merge 和自稱的 merge、驗簽章，23 §5 第 5 點、D216）。`git log` 只列出 commit ID（字面比對找候選），
 * 內容另外用 `cat-file` 讀：commit 的訊息可以含有任何字元（包括分隔字元），不能讓一個 commit 的訊息冒充另一個 commit 的紀錄。
 * 一次 `cat-file --batch` 讀全部，每個物件照 Git 的物件雜湊驗過（內容和 ID 對得上才算）；驗不過時（例如訊息不是合法的 UTF-8，
 * 解碼之後長度不對），剩下的改成一個一個讀。
 */
export async function mergeCandidates(session: GitSession, cwd: string, input: Readonly<{ from?: string; to: string }>): Promise<readonly MergeCandidate[]> {
	const listed = check('search the target history', await session.run(['log', '--no-color', '-F', '--grep=Specdesk-Change-Set: ', '--format=%H', input.from === undefined ? input.to : `${input.from}..${input.to}`], { cwd }))
	return readCommits(session, cwd, listed.split('\n').map(line => line.trim()).filter(isCommitId))
}

/**
 * 一次讀好幾個 commit 的 tree、照順序的 parents 和訊息（{@link mergeCandidates}、分支合併找外部 commit 用）。內容用 `cat-file` 讀：
 * commit 的訊息可以含有任何字元（包括分隔字元），不能讓一個 commit 的訊息冒充另一個 commit 的紀錄。一次 `cat-file --batch` 讀全部，
 * 每個物件照 Git 的物件雜湊驗過（內容和 ID 對得上才算）；驗不過時（例如訊息不是合法的 UTF-8，解碼之後長度不對），剩下的改成一個
 * 一個讀。
 */
export async function readCommits(session: GitSession, cwd: string, ids: readonly string[]): Promise<readonly MergeCandidate[]> {
	if (ids.length === 0) return []
	const batch = check('read the candidate commits', await session.run(['cat-file', '--batch'], { cwd, input: `${ids.join('\n')}\n` }))
	const bytes = Buffer.from(batch, 'utf8')
	const result: MergeCandidate[] = []
	let position = 0
	let index = 0
	for (; index < ids.length; index++) {
		const id = ids[index]!
		const newline = bytes.indexOf(0x0A, position)
		const header = newline < 0 ? '' : bytes.subarray(position, newline).toString('utf8')
		const match = /^([0-9a-f]+) commit (\d+)$/u.exec(header)
		if (!match || match[1] !== id) break
		const size = Number(match[2])
		const content = bytes.subarray(newline + 1, newline + 1 + size)
		if (content.length !== size || !objectMatches(id, content)) break
		result.push({ commit: id, ...parseCommitObject(content.toString('utf8')) })
		position = newline + 1 + size + 1
	}
	// 驗不過的那一個之後一個一個讀（每次的輸出就是那一個物件）。
	for (; index < ids.length; index++) {
		const id = ids[index]!
		result.push({ commit: id, ...parseCommitObject(check('read a candidate commit', await session.run(['cat-file', 'commit', id], { cwd }))) })
	}
	return result
}

/** `content` 是 ID 為 `id` 的 commit 物件（SHA-1 或 SHA-256 的物件雜湊）。 */
function objectMatches(id: string, content: Buffer): boolean {
	const hash = createHash(id.length === 64 ? 'sha256' : 'sha1')
	hash.update(`commit ${content.length}\0`)
	hash.update(content)
	return hash.digest('hex') === id
}

/** commit 物件的 tree、照順序的 parents 和訊息（第一個空行之後）。 */
function parseCommitObject(raw: string): Omit<MergeCandidate, 'commit'> {
	const split = raw.indexOf('\n\n')
	const headers = (split < 0 ? raw : raw.slice(0, split)).split('\n')
	const tree = headers.find(line => line.startsWith('tree '))?.slice(5).trim() ?? ''
	const parents = headers.filter(line => line.startsWith('parent ')).map(line => line.slice(7).trim()).filter(isCommitId)
	return { tree, parents, message: split < 0 ? '' : raw.slice(split + 2) }
}
