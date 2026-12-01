import { join } from 'node:path'

import { isSignedSpecdeskCommit, type ProjectSigner } from '../change-sets/signature'
import { MERGE_CHANGE_SET_KIND, specdeskKindOf } from '../change-sets/trailers'
import { changedPaths, ChangeSetGitError, isCommitId, listRemoteRefsUnder, replayOnto, WRITE_CONFIG } from './change-sets'
import type { GitResult, GitSession } from './isolated-git'
import { readCommits, type CommitIdentity } from './merge'
import { failureOf, type GitFailure, type RemoteTarget } from './operations'

/**
 * 分支合併和建立長期分支用到的 git 操作（P0-14；23 §4、§5.1，22 §3；D83、D176、D180、D220、D221），在隔離的 git session 裡
 * 執行（`isolated-git.ts`）。這裡只組指令和解析輸出；權限、狀態、鎖和資料庫在 `src/server/projects/branch-merges.ts`。
 *
 * **合併的兩部分**（23 §5.1）：
 * - Workspace 資料夾以資源為單位合併（D176）：相對 merge base，只有來源改到的資源採用來源的版本；雙方都改到就是衝突，雙方改成
 *   相同的內容不算（D221）。不用行層級合併（行層級合併可能產生壞掉的 JSON）。
 * - Workspace 以外的檔案照 Git 的 merge 帶過去（D220，`git merge-tree`，不偵測改名：改名可能把外面的內容搬進 Workspace），不驗證；
 *   這些檔案有衝突時拒絕。
 * 兩部分組成同一個 tree：merge-tree 的結果，把 Workspace 資料夾換成以資源為單位合併的版本（{@link combineWorkspace}）。
 */

function check(step: string, result: GitResult): string {
	if (!result.ok) throw new ChangeSetGitError(step, failureOf(result))
	return result.stdout
}

/** 兩個 commit 的 merge base（`merge-base --all`，criss-cross 時不只一個）；沒有共同祖先時是空的。 */
export async function mergeBases(session: GitSession, cwd: string, a: string, b: string): Promise<readonly string[]> {
	const result = await session.run(['merge-base', '--all', a, b], { cwd })
	// 沒有共同祖先時 git 結束碼是 1、沒有輸出。
	if (!result.ok) {
		if (result.stdout.trim() === '' && result.stderr.trim() === '') return []
		check('find the merge base', result)
	}
	return result.stdout.split('\n').map(line => line.trim()).filter(isCommitId)
}

/** `commit` 裡這些路徑的項目（mode、型別、物件 ID）；不存在的路徑不在結果裡。 */
async function entries(session: GitSession, cwd: string, commit: string, paths: readonly string[]): Promise<ReadonlyMap<string, string>> {
	const result = new Map<string, string>()
	for (let start = 0; start < paths.length; start += 200) {
		const chunk = paths.slice(start, start + 200)
		const listed = check('list paths', await session.run(['ls-tree', '-z', '--full-tree', commit, '--', ...chunk], { cwd }))
		for (const entry of listed.split('\0')) {
			if (entry === '') continue
			const tab = entry.indexOf('\t')
			result.set(entry.slice(tab + 1), entry.slice(0, tab))
		}
	}
	return result
}

/**
 * 兩個 commit 裡內容相同的路徑（mode 和物件 ID 都相同，或兩邊都沒有）：雙方把同一個資源改成相同的內容不算衝突（D221）。
 */
export async function identicalPaths(session: GitSession, cwd: string, a: string, b: string, paths: readonly string[]): Promise<ReadonlySet<string>> {
	if (paths.length === 0) return new Set()
	const left = await entries(session, cwd, a, paths)
	const right = await entries(session, cwd, b, paths)
	return new Set(paths.filter(path => left.get(path) === right.get(path)))
}

export type ResourceMergePlan = Readonly<{
	/** 只有來源改到、要採用來源版本的 Workspace 路徑。 */
	apply: readonly string[]
	/** 雙方都改到、內容不同的 Workspace 路徑（以資源為單位的衝突，D176、D221）。 */
	conflicts: readonly string[]
}>

/**
 * Workspace 資料夾以資源為單位的合併計畫（D176、D221）。merge base 不只一個時（criss-cross）偏保守：相對任何一個 base 改到的
 * 都算改到。
 */
export async function planResourceMerge(session: GitSession, cwd: string, input: Readonly<{ target: string; source: string; bases: readonly string[]; workspacePath: string }>): Promise<ResourceMergePlan> {
	const theirs = new Set<string>()
	const mine = new Set<string>()
	for (const base of input.bases) {
		for (const path of await changedPaths(session, cwd, base, input.source, input.workspacePath)) theirs.add(path)
		for (const path of await changedPaths(session, cwd, base, input.target, input.workspacePath)) mine.add(path)
	}
	const both = [...theirs].filter(path => mine.has(path)).sort()
	const same = await identicalPaths(session, cwd, input.target, input.source, both)
	return {
		apply: [...theirs].filter(path => !mine.has(path)).sort(),
		conflicts: both.filter(path => !same.has(path)),
	}
}

/**
 * 以資源為單位合併之後的 Workspace：從 `target` 開始，`apply` 的路徑換成來源的版本（`replayOnto`）。回傳以 `target` 為唯一
 * parent 的 commit（只用它的 tree；不移動任何 ref）。衝突的資源保留目標分支的版本（23 §5.1、§4）。
 */
export async function mergeWorkspace(session: GitSession, cwd: string, input: Readonly<{ target: string; source: string; apply: readonly string[] }>): Promise<string> {
	return replayOnto(session, cwd, { onto: input.target, head: input.source, apply: input.apply, message: 'specdesk: merge the Workspace by resource' })
}

/**
 * Git 的 merge（`merge-tree --write-tree`，不偵測改名）的結果：tree 和有衝突的路徑（D220：Workspace 以外的檔案照 Git 的 merge
 * 帶過去；Workspace 裡的衝突不看，那裡以資源為單位合併）。
 */
export async function gitMergeTree(session: GitSession, cwd: string, target: string, source: string): Promise<Readonly<{ tree: string; conflicted: readonly string[] }>> {
	const result = await session.run(['-c', 'merge.renames=false', 'merge-tree', '--write-tree', '--name-only', '-z', '--no-messages', target, source], { cwd })
	// 結束碼 0 是沒有衝突、1 是有衝突；其他是失敗。
	if (!result.ok && result.exitCode !== 1) check('merge the trees', result)
	const parts = result.stdout.split('\0')
	const tree = (parts[0] ?? '').trim()
	if (!isCommitId(tree)) throw new ChangeSetGitError('merge the trees', { ok: false, failure: 'other', detail: 'git merge-tree printed no tree' })
	return { tree, conflicted: [...new Set(parts.slice(1).filter(path => path !== ''))] }
}

/** `path` 在 Workspace 資料夾裡（或就是它）。 */
export function insideWorkspace(path: string, workspacePath: string): boolean {
	return path === workspacePath || path.startsWith(`${workspacePath}/`)
}

/**
 * Workspace 資料夾的路徑在 `tree` 裡被擋住：它自己或上層的某一層是檔案、符號連結或子模組（不是資料夾）。回傳擋住的那一層，沒有時
 * 是 undefined（路徑不存在不算擋住）。這時 Workspace 放不回 merge 的結果，要當成衝突拒絕，不能默默丟掉（D220）。
 */
export async function workspacePathBlocked(session: GitSession, cwd: string, tree: string, workspacePath: string): Promise<string | undefined> {
	const segments = workspacePath.split('/')
	for (let depth = 1; depth <= segments.length; depth++) {
		const prefix = segments.slice(0, depth).join('/')
		const listed = check('read a Workspace path', await session.run(['ls-tree', '-z', '--full-tree', tree, '--', prefix], { cwd }))
		const entry = listed.split('\0').find(item => item.endsWith(`\t${prefix}`))
		if (entry === undefined) return undefined
		if (entry.split(' ')[1] !== 'tree') return prefix
	}
	return undefined
}

/**
 * 組成 merge commit 的 tree：`outer`（Git 的 merge 結果）裡的 Workspace 資料夾換成 `workspaceFrom` 那個 commit 的 Workspace 資料夾
 * （在暫時的 index 裡組，不動任何 worktree）。
 */
export async function combineWorkspace(session: GitSession, cwd: string, input: Readonly<{ outer: string; workspaceFrom: string; workspacePath: string }>): Promise<string> {
	const blocked = await workspacePathBlocked(session, cwd, input.outer, input.workspacePath)
	if (blocked !== undefined) throw new ChangeSetGitError('put the Workspace back into the merge', { ok: false, failure: 'other', detail: `${blocked} is not a folder in the merged tree` })
	const indexFile = join(session.directory, `combine-${Date.now()}-${Math.random().toString(16).slice(2)}.index`)
	check('read the merged tree', await session.run(['read-tree', input.outer], { cwd, indexFile }))
	const merged = check('list the merged Workspace', await session.run(['ls-tree', '-r', '-z', '--name-only', '--full-tree', input.outer, '--', input.workspacePath], { cwd })).split('\0').filter(path => path !== '')
	for (let start = 0; start < merged.length; start += 200)
		check('drop the merged Workspace', await session.run(['update-index', '--force-remove', '--', ...merged.slice(start, start + 200)], { cwd, indexFile }))
	const listed = check('find the Workspace', await session.run(['ls-tree', '--full-tree', input.workspaceFrom, '--', input.workspacePath], { cwd })).trim()
	if (listed !== '') check('take the Workspace merged by resource', await session.run(['read-tree', `--prefix=${input.workspacePath}/`, `${input.workspaceFrom}:${input.workspacePath}`], { cwd, indexFile }))
	return check('write the merge tree', await session.run(['write-tree'], { cwd, indexFile })).trim()
}

/**
 * 兩個 parent 的 merge commit（23 §5.1：一律產生 merge commit，不 squash）：parent 依序是目的分支的 commit 和來源 commit，author 和
 * committer 是 `identity`。`message` 拿到 tree 和 parents，回傳完整的訊息（合併變更集加上簽章，D216）。不移動任何 ref。
 */
export async function createMergeCommit(session: GitSession, cwd: string, input: Readonly<{ tree: string; parents: readonly [string, string]; message: (tree: string, parents: readonly string[]) => string; identity: CommitIdentity }>): Promise<string> {
	const identity = ['-c', `user.name=${input.identity.name}`, '-c', `user.email=${input.identity.email}`]
	return check('create the merge commit', await session.run([...WRITE_CONFIG, ...identity, 'commit-tree', input.tree, '-p', input.parents[0], '-p', input.parents[1], '-m', input.message(input.tree, input.parents)], { cwd })).trim()
}

/** 空的 tree（沒有 parent 的 commit 和它比較）。 */
async function emptyTree(session: GitSession, cwd: string): Promise<string> {
	return check('make the empty tree', await session.run(['mktree'], { cwd, input: '' })).trim()
}

export type ExternalCommitFound = Readonly<{
	commit: string
	/** 算改到的 Workspace 路徑（repo 裡的相對路徑）。 */
	paths: readonly string[]
}>

/**
 * 一個 commit 算改到的 Workspace 路徑（23 §5.1〔推得：D180〕）：
 * - 一個 parent（或沒有 parent，和空的 tree 比）：和它不同的路徑。
 * - merge commit：和至少一個 parent 不同的路徑裡，內容和**範圍內**某個 parent 相同的不算（來自那個 parent 那邊的 commit，那些
 *   commit 本身也在範圍裡、各自檢查）；只和範圍外（目的分支的歷史裡）的 parent 相同的，要內容也和每一個 merge base 相同才不算
 *   （否則可能是把目的分支上的資源改回舊版）；和每一個 parent 都不同的都算。
 */
async function changedByCommit(session: GitSession, cwd: string, commit: MergeCandidateLike, context: Readonly<{ inRange: ReadonlySet<string>; bases: readonly string[]; workspacePath: string }>): Promise<readonly string[]> {
	if (commit.parents.length <= 1) {
		const parent = commit.parents[0] ?? await emptyTree(session, cwd)
		return [...await changedPaths(session, cwd, parent, commit.commit, context.workspacePath)].sort()
	}
	const candidates = new Set<string>()
	for (const parent of commit.parents) for (const path of await changedPaths(session, cwd, parent, commit.commit, context.workspacePath)) candidates.add(path)
	if (candidates.size === 0) return []
	const paths = [...candidates].sort()
	const mine = await entries(session, cwd, commit.commit, paths)
	const parents = await Promise.all(commit.parents.map(async parent => ({ inRange: context.inRange.has(parent), entries: await entries(session, cwd, parent, paths) })))
	const bases = await Promise.all(context.bases.map(base => entries(session, cwd, base, paths)))
	return paths.filter((path) => {
		const value = mine.get(path)
		if (parents.some(parent => parent.inRange && parent.entries.get(path) === value)) return false
		if (parents.some(parent => !parent.inRange && parent.entries.get(path) === value))
			return bases.length === 0 || !bases.every(base => base.get(path) === value)
		return true
	})
}

type MergeCandidateLike = Readonly<{ commit: string; parents: readonly string[] }>

/**
 * 來源分支上自 merge base 以來的外部 commit（23 §5.1、D180）：`target..source` 裡每一個 commit，不是 specdesk 產生的（Kind 是
 * `change-set`、`merge-change-set` 或 `archive`，而且這個專案的 merge 簽章驗得過，〔推得：D180、D216〕、D224），又有算改到的
 * Workspace 路徑（{@link changedByCommit}）。簽章驗得過的 `merge-change-set` commit 在範圍內時，從它來源那一邊的 parent 可以到達的
 * commit 已經在那個合併變更集核准過，不再找出來（例如 `main` → `staging` → `production`，〔推得：D180、D216〕）。照 `rev-list` 的
 * 順序（新的在前）。
 */
export async function findExternalCommits(session: GitSession, cwd: string, input: Readonly<{ target: string; source: string; workspacePath: string; signer: ProjectSigner }>): Promise<readonly ExternalCommitFound[]> {
	const listed = check('list the source commits', await session.run(['rev-list', `${input.target}..${input.source}`], { cwd }))
	const ids = listed.split('\n').map(line => line.trim()).filter(isCommitId)
	const commits = await readCommits(session, cwd, ids)
	const inRange = new Set(ids)
	const bases = await mergeBases(session, cwd, input.target, input.source)
	const signed = new Set<string>()
	const covered = new Set<string>()
	for (const commit of commits) {
		if (!isSignedSpecdeskCommit(input.signer, commit.message, commit.tree, commit.parents)) continue
		signed.add(commit.commit)
		const sourceSide = commit.parents[1]
		if (specdeskKindOf(commit.message) !== MERGE_CHANGE_SET_KIND || sourceSide === undefined) continue
		const reachable = check('list the approved source commits', await session.run(['rev-list', `${input.target}..${sourceSide}`], { cwd }))
		for (const id of reachable.split('\n').map(line => line.trim()).filter(isCommitId)) covered.add(id)
	}
	const found: ExternalCommitFound[] = []
	for (const commit of commits) {
		if (signed.has(commit.commit) || covered.has(commit.commit)) continue
		const paths = await changedByCommit(session, cwd, commit, { inRange, bases, workspacePath: input.workspacePath })
		if (paths.length > 0) found.push({ commit: commit.commit, paths })
	}
	return found
}

/**
 * 建立長期分支：推 `commit` 到遠端的 `refs/heads/<branch>`，只在那個分支還不存在時建立（`--force-with-lease=<ref>:`，空的
 * 預期值就是「必須不存在」；23 §5.1〔推得：D83〕：分支已經存在時拒絕）。不強制、不覆蓋。遠端已經有同名的分支、而且剛好指到同一個
 * commit 時 git 不更新、也不檢查租約（`[up to date]`），這時 `created` 是 false：那條分支不是這次建立的。
 */
export async function pushNewBranch(session: GitSession, cwd: string, target: RemoteTarget, commit: string, branch: string): Promise<Readonly<{ ok: true; created: boolean }> | GitFailure> {
	const ref = `refs/heads/${branch}`
	const result = await session.run([...WRITE_CONFIG, 'push', '--porcelain', '--no-verify', `--force-with-lease=${ref}:`, '--', target.url, `${commit}:${ref}`], { cwd })
	if (!result.ok) return failureOf(result)
	const line = result.stdout.split('\n').find(entry => entry.split('\t')[1]?.endsWith(`:${ref}`))
	return { ok: true, created: line !== undefined && !line.startsWith('=') }
}

/**
 * 遠端的 tag 指到的 commit（annotated tag 剝到 commit）：先 `ls-remote` 找到 tag，再 fetch 進 clone 的暫時 ref（定期的 fetch 不帶
 * tag）。tag 不存在時 `commit` 是 null；tag 不是指到 commit（例如指到 tree）時也是 null。連線或認證失敗時回傳失敗。
 */
export async function fetchRemoteTag(session: GitSession, clone: string, target: RemoteTarget, tag: string, scratchRef: string): Promise<Readonly<{ ok: true; commit: string | null }> | GitFailure> {
	const ref = `refs/tags/${tag}`
	const listed = await listRemoteRefsUnder(session, clone, target, ref)
	if (!listed.ok) return listed
	if (!listed.refs.some(item => item.ref === ref)) return { ok: true, commit: null }
	const fetched = await session.run([...WRITE_CONFIG, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', ...(target.local ? ['--upload-pack=git-upload-pack --strict'] : []), '--', target.url, `+${ref}:${scratchRef}`], { cwd: clone })
	if (!fetched.ok) return failureOf(fetched)
	const peeled = await session.run(['rev-parse', '--verify', '--quiet', '--end-of-options', `${scratchRef}^{commit}`], { cwd: clone })
	const commit = peeled.ok ? peeled.stdout.trim() : ''
	return { ok: true, commit: isCommitId(commit) ? commit : null }
}
