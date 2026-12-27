import { join } from 'node:path'

import { ASSET_CONTENT_FILENAME, ASSET_DIRECTORY, ASSET_METADATA_FILENAME, classifyAssetPath, resourceUnitOfPath } from '../../persistence/assets'
import { isSignedSpecdeskCommit, type ProjectSigner } from '../change-sets/signature'
import { MERGE_CHANGE_SET_KIND, specdeskKindOf } from '../change-sets/trailers'
import { assertAnswered, changedPaths, ChangeSetGitError, isCommitId, listRemoteRefsUnder, replayOnto, resolveCommit, WRITE_CONFIG } from './change-sets'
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
	const expanded = expandConflictsToResources({
		workspacePath: input.workspacePath,
		conflicted: both.filter(path => !same.has(path)),
		apply: [...theirs].filter(path => !mine.has(path)).sort(),
	})
	return { apply: expanded.apply, conflicts: expanded.conflicted }
}

/**
 * 把一份快照的差異套用到另一個 commit 時（`replayOnto`），Asset 只要有一個檔案要套用，兩個檔案都從同一份快照取（D176）：
 * 快照裡只改了 `asset.json`（例如改名）、而要套用到的 commit 裡內容是別的版本時，只套用一個檔案會留下 digest 和內容對不起來的
 * Asset。快照裡兩個檔案本來就一致，所以一起取一定一致（快照沒有的檔案照 `replayOnto` 刪掉）。其他資源不變。
 */
export function withWholeAssets(input: Readonly<{ workspacePath: string; apply: readonly string[] }>): readonly string[] {
	const prefix = input.workspacePath === '' ? '' : `${input.workspacePath}/`
	const result = new Set(input.apply)
	for (const path of input.apply) {
		// Workspace 以外的 `assets/` 不是 Asset。
		const asset = path.startsWith(prefix) ? classifyAssetPath(path.slice(prefix.length)) : undefined
		if (!asset) continue
		for (const file of [ASSET_METADATA_FILENAME, ASSET_CONTENT_FILENAME]) result.add(`${prefix}${ASSET_DIRECTORY}/${asset.key}/${file}`)
	}
	return [...result]
}

/**
 * 衝突以資源為單位（D176）：一個資源可能有好幾個檔案（Asset 的 `asset.json` 和 `content`，`src/persistence/assets.ts`）。其中一個
 * 檔案衝突時，要套用的那一方只改到的同一個資源的其他檔案也算衝突、不套用，衝突的資源整個保留目標的版本，不會一半是一方、一半是
 * 另一方（例如 `asset.json` 記的 digest 和內容對不起來）。一個檔案一個資源的情況結果不變。路徑是 repo 裡的路徑，順序照輸入。
 */
export function expandConflictsToResources(input: Readonly<{ workspacePath: string; conflicted: readonly string[]; apply: readonly string[] }>): Readonly<{ conflicted: readonly string[]; apply: readonly string[] }> {
	const prefix = input.workspacePath === '' ? '' : `${input.workspacePath}/`
	// Workspace 以外的路徑一個檔案一個單位（那裡的 `assets/` 不是 Asset）。
	const unitOf = (path: string) => path.startsWith(prefix) ? resourceUnitOfPath(path.slice(prefix.length)) : `outside\0${path}`
	const units = new Set(input.conflicted.map(unitOf))
	const moved = input.apply.filter(path => units.has(unitOf(path)))
	if (moved.length === 0) return { conflicted: [...input.conflicted], apply: [...input.apply] }
	return { conflicted: [...input.conflicted, ...moved], apply: input.apply.filter(path => !units.has(unitOf(path))) }
}

/**
 * 還沒解決的衝突裡，兩邊的內容已經一樣的（D547 (6)）：我方版本和 `base`（目標分支的版本）的整個資源完全相同，不必再選哪一邊。以資源為
 * 單位（D176）：Asset 的兩個檔案都相同才算，包括沒有衝突紀錄的那一個；同一個資源的紀錄指到不同的我方版本時，每一個都要相同。我方
 * 版本讀不到時不算。`conflicts` 的路徑相對於 Workspace，回傳值也是。
 */
export async function settledConflictPaths(session: GitSession, cwd: string, input: Readonly<{ workspacePath: string; base: string; conflicts: readonly Readonly<{ path: string; oursCommit: string }>[] }>): Promise<ReadonlySet<string>> {
	const prefix = input.workspacePath === '' ? '' : `${input.workspacePath}/`
	const filesOf = (path: string) => withWholeAssets({ workspacePath: input.workspacePath, apply: [`${prefix}${path}`] })
	const open = new Set<string>()
	for (const commit of new Set(input.conflicts.map(conflict => conflict.oursCommit))) {
		const rows = input.conflicts.filter(conflict => conflict.oursCommit === commit)
		const same = await resolveCommit(session, cwd, commit) === undefined
			? new Set<string>()
			: await identicalPaths(session, cwd, commit, input.base, [...new Set(rows.flatMap(row => filesOf(row.path)))])
		for (const row of rows) if (!filesOf(row.path).every(file => same.has(file))) open.add(resourceUnitOfPath(row.path))
	}
	return new Set(input.conflicts.map(conflict => conflict.path).filter(path => !open.has(resourceUnitOfPath(path))))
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

type CommitLike = Readonly<{ commit: string; parents: readonly string[] }>

/** 和至少一個 parent 不同的 Workspace 路徑（沒有 parent 時和空的 tree 比）。 */
async function pathsDifferingFromSomeParent(session: GitSession, cwd: string, commit: CommitLike, workspacePath: string): Promise<readonly string[]> {
	const sides = commit.parents.length > 0 ? commit.parents : [await emptyTree(session, cwd)]
	const found = new Set<string>()
	for (const parent of sides) for (const path of await changedPaths(session, cwd, parent, commit.commit, workspacePath)) found.add(path)
	return [...found].sort()
}

/**
 * 兩個 parent 的 merge commit 在這些路徑上算改到 Workspace 的路徑（23 §5.1〔推得：D180、D176、D221〕）。每個路徑、對這個 commit 自己的
 * parents 的**每一個** merge base（`merge-base --all P1 P2`）：C 是內容和 merge base 不同的那幾邊，V 是它們的內容（去掉重複）。C 是空的
 * 而 M 和 merge base 相同，或 V 只有一個值而 M 是它（等於以資源為單位的合併結果），對這個 merge base 就不算；對每一個 merge base 都
 * 不算才不算。不存在的檔案也當成一個值。parents 沒有共同祖先時都算。
 */
async function changedByTwoParentMerge(session: GitSession, cwd: string, commit: CommitLike, paths: readonly string[]): Promise<readonly string[]> {
	if (paths.length === 0) return []
	const [first, second] = commit.parents as [string, string]
	const bases = await mergeBases(session, cwd, first, second)
	if (bases.length === 0) return paths
	const mine = await entries(session, cwd, commit.commit, paths)
	const sides = [await entries(session, cwd, first, paths), await entries(session, cwd, second, paths)]
	const baseEntries = await Promise.all(bases.map(base => entries(session, cwd, base, paths)))
	return paths.filter((path) => {
		const value = mine.get(path)
		const passes = baseEntries.every((base) => {
			const original = base.get(path)
			const changed = new Set(sides.map(side => side.get(path)).filter(item => item !== original))
			return changed.size === 0 ? value === original : changed.size === 1 && changed.has(value)
		})
		return !passes
	})
}

/**
 * 一個 commit 算改到的 Workspace 路徑（23 §5.1〔推得：D180、D176、D221〕）：
 * - 一個 parent（或沒有 parent）：和它不同的路徑。
 * - 兩個 parent：{@link changedByTwoParentMerge}。
 * - 超過兩個 parent（octopus）一律從嚴：和任何一個 parent 不同的路徑都算（多加一個 parent 就能把 merge base 拉低）。
 * `only` 給了時只看這些路徑（簽章驗得過的合併變更集保留目的分支內容的路徑）。
 */
async function changedByCommit(session: GitSession, cwd: string, commit: CommitLike, workspacePath: string, only?: ReadonlySet<string>): Promise<readonly string[]> {
	const candidates = (await pathsDifferingFromSomeParent(session, cwd, commit, workspacePath)).filter(path => only === undefined || only.has(path))
	if (commit.parents.length !== 2) return candidates
	return changedByTwoParentMerge(session, cwd, commit, candidates)
}

/**
 * 來源分支上自 merge base 以來的外部 commit（23 §5.1、D180）：`target..source` 裡每一個 commit 算改到的 Workspace 路徑
 * （{@link changedByCommit}）。
 * - 簽章驗得過（這個專案，D224）的 `change-set`、`archive` commit 和 `merge-change-set` commit 採用來源那一邊的路徑不找（〔推得：D180、
 *   D216〕）。
 * - 簽章驗得過的 `merge-change-set` commit M 保留目的那一邊內容的路徑（M(p) = M^1(p)），那個內容不一定核准過，M 本身在這些路徑上照
 *   一般 merge commit 的規則檢查。
 * - 下游豁免以路徑為單位：範圍內、簽章驗得過的 `merge-change-set` commit M，`M^1..M^2` 裡的 commit 只在 M 採用來源那一邊的路徑
 *   （M(p) ≠ M^1(p)）上不再找出來（已經在那個合併變更集核准過）；其他路徑照常檢查（例如 `main` → `staging` → `production`）。
 * 照 `rev-list` 的順序（新的在前）。
 */
export async function findExternalCommits(session: GitSession, cwd: string, input: Readonly<{ target: string; source: string; workspacePath: string; signer: ProjectSigner }>): Promise<readonly ExternalCommitFound[]> {
	const listed = check('list the source commits', await session.run(['rev-list', `${input.target}..${input.source}`], { cwd }))
	const ids = listed.split('\n').map(line => line.trim()).filter(isCommitId)
	const commits = await readCommits(session, cwd, ids)
	const signed = new Map<string, 'merge-change-set' | 'other'>()
	/** 每個 commit 不再找的路徑（下游豁免）。 */
	const exempt = new Map<string, Set<string>>()
	/** 簽章驗得過的合併變更集保留目的那一邊內容、要照一般 merge commit 檢查的路徑。 */
	const keptByMergeChangeSet = new Map<string, Set<string>>()
	for (const commit of commits) {
		if (!isSignedSpecdeskCommit(input.signer, commit.message, commit.tree, commit.parents)) continue
		const isMergeChangeSet = specdeskKindOf(commit.message) === MERGE_CHANGE_SET_KIND && commit.parents.length === 2
		signed.set(commit.commit, isMergeChangeSet ? 'merge-change-set' : 'other')
		if (!isMergeChangeSet) continue
		const [targetSide, sourceSide] = commit.parents as [string, string]
		const taken = new Set(await changedPaths(session, cwd, targetSide, commit.commit, input.workspacePath))
		const kept = new Set(await changedPaths(session, cwd, sourceSide, commit.commit, input.workspacePath))
		for (const path of taken) kept.delete(path)
		keptByMergeChangeSet.set(commit.commit, kept)
		if (taken.size === 0) continue
		const approved = check('list the approved source commits', await session.run(['rev-list', `${targetSide}..${sourceSide}`], { cwd }))
		for (const id of approved.split('\n').map(line => line.trim()).filter(isCommitId)) {
			const paths = exempt.get(id) ?? new Set<string>()
			for (const path of taken) paths.add(path)
			exempt.set(id, paths)
		}
	}
	const found: ExternalCommitFound[] = []
	for (const commit of commits) {
		const kind = signed.get(commit.commit)
		if (kind === 'other') continue
		// 合併變更集只看它保留目的那一邊內容的路徑（和來源那一邊不同、和目的那一邊相同的）。
		const only = kind === 'merge-change-set' ? keptByMergeChangeSet.get(commit.commit)! : undefined
		const skip = exempt.get(commit.commit)
		const paths = (await changedByCommit(session, cwd, commit, input.workspacePath, only)).filter(path => !skip?.has(path))
		if (paths.length > 0) found.push({ commit: commit.commit, paths })
	}
	return found
}

/**
 * `git push --porcelain` 標準輸出裡被拒的 ref（`!\t<來源>:<目的>\t[remote rejected] (<原因>)`），轉成一般輸出的寫法
 * （` ! [remote rejected] <目的> (<原因>)`），每個一行；沒有被拒的 ref 時是空字串。
 */
export function porcelainRejections(stdout: string): string {
	return stdout.split('\n').flatMap((line) => {
		const match = /^!\t[^\t\n]*:([^\t\n]+)\t(\[[^\]\n]+\])([^\n]*)$/u.exec(line)
		return match ? [` ! ${match[2]} ${match[1]}${match[3]}`] : []
	}).join('\n')
}

/**
 * 建立長期分支：推 `commit` 到遠端的 `refs/heads/<branch>`，只在那個分支還不存在時建立（`--force-with-lease=<ref>:`，空的
 * 預期值就是「必須不存在」；23 §5.1〔推得：D83〕：分支已經存在時拒絕）。不強制、不覆蓋。遠端已經有同名的分支、而且剛好指到同一個
 * commit 時 git 不更新、也不檢查租約（`[up to date]`），這時 `created` 是 false：那條分支不是這次建立的。
 */
export async function pushNewBranch(session: GitSession, cwd: string, target: RemoteTarget, commit: string, branch: string): Promise<Readonly<{ ok: true; created: boolean }> | GitFailure> {
	const ref = `refs/heads/${branch}`
	const result = await session.run([...WRITE_CONFIG, 'push', '--porcelain', '--no-verify', `--force-with-lease=${ref}:`, '--', target.url, `${commit}:${ref}`], { cwd })
	if (!result.ok) {
		// `--porcelain` 把每個 ref 的結果寫到標準輸出，錯誤輸出裡沒有 `! [remote rejected]` 那一行；轉成一般的寫法接在最後（錯誤
		// 訊息只留最後幾行），分類（ref 層級的拒絕不是認證失敗）和 `explicitRejection`（只看錯誤輸出）才看得到。
		const rejections = porcelainRejections(result.stdout)
		return failureOf(rejections === '' ? result : { ...result, stderr: `${result.stderr.trimEnd()}\n${rejections}` }, { push: true })
	}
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
	assertAnswered('read the tag', peeled)
	const commit = peeled.ok ? peeled.stdout.trim() : ''
	return { ok: true, commit: isCommitId(commit) ? commit : null }
}
