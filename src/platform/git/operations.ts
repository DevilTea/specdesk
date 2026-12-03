import { randomBytes } from 'node:crypto'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { classifyGitFailure, errorTail, isLocalConfigurationFailure, type GitFailureClass, type GitResult, type GitSession } from './isolated-git'

/**
 * 專案 G0 和定期 fetch 用到的 git 操作（23 §2 第 3–5 點、§2 第 6 點、D87、D166、D175），都在隔離的 git session 裡
 * 執行（`isolated-git.ts`）。這裡只組指令和解析輸出；狀態和資料庫在呼叫端。
 *
 * 讀 repo 裡的檔案一律從 Git 物件讀（`ls-tree`、`cat-file`），不從工作目錄讀：repo 的內容由能 push 的人決定，
 * 裡面的符號連結（例如指到 `/dev/zero` 或 clone 外面的檔案）不能讓服務讀到 clone 以外的東西，或卡住、吃光記憶體。
 * 只接受一般檔案（mode 100644、100755），路徑上的每一層都要是目錄（040000），大小有上限。
 */

export type GitFailure = Readonly<{ ok: false; failure: GitFailureClass; detail: string }>

/** `push`：這是 push 的失敗，認證通過但沒有寫入權限的拒絕分類成 `push_denied`（D227，{@link classifyGitFailure}）。 */
export function failureOf(result: Extract<GitResult, { ok: false }>, options: Readonly<{ push?: boolean }> = {}): GitFailure {
	return { ok: false, failure: classifyGitFailure(result, options), detail: errorTail(result.stderr) }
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

/**
 * 要連的遠端：`url` 是交給 git 的位址（`ParsedRemote.gitUrl`）；`local` 時 git 用 `git-upload-pack --strict`，
 * 只打開給它的那一個目錄，不自己再試 `.git` 這些寫法（23 §2〔推得：D26〕，`remote-url.ts` 已經解析過）。
 */
export type RemoteTarget = Readonly<{ url: string; local: boolean }>

/** 本機 repo 時加上 `--upload-pack=git-upload-pack --strict`。 */
function uploadPackArgs(target: RemoteTarget): readonly string[] {
	return target.local ? ['--upload-pack=git-upload-pack --strict'] : []
}

/** 讀取權限的驗證：`git ls-remote --symref`（23 §2 第 3、4 點）。 */
export async function listRemoteRefs(session: GitSession, target: RemoteTarget): Promise<Readonly<{ ok: true; refs: RemoteRefs }> | GitFailure> {
	const result = await session.run([`--git-dir=${session.scratchGitDir}`, 'ls-remote', '--symref', ...uploadPackArgs(target), '--', target.url])
	return result.ok ? { ok: true, refs: parseLsRemote(result.stdout) } : failureOf(result)
}

/** 遠端 HEAD 目前指向的分支（D166：每次 fetch 重新讀取）。 */
export async function remoteHeadBranch(session: GitSession, clone: string, target: RemoteTarget): Promise<Readonly<{ ok: true; branch: string | undefined }> | GitFailure> {
	const result = await session.run(['ls-remote', '--symref', ...uploadPackArgs(target), '--', target.url, 'HEAD'], { cwd: clone })
	return result.ok ? { ok: true, branch: parseLsRemote(result.stdout).headBranch } : failureOf(result)
}

/**
 * 本機路徑的狀態：`present`、`missing`（不存在），或 `inaccessible`（存在但讀不到，例如屬於其他使用者、權限 0700）。
 * 讀不到不是遺失：當成遺失而搬開、重建或重新 clone，會動到別人的檔案（25 §2〔推得：D215〕）。
 */
export function localPathState(path: string): 'present' | 'missing' | 'inaccessible' {
	try {
		statSync(path)
		accessSync(path, constants.R_OK)
		return 'present'
	}
	catch (error) {
		const code = (error as NodeJS.ErrnoException).code
		return code === 'EACCES' || code === 'EPERM' ? 'inaccessible' : 'missing'
	}
}

/**
 * clone 的狀態：
 * - `usable`：`git rev-parse --git-dir` 是 `.git`、而且有 `origin` 遠端；
 * - `unusable`：`.git` 不見、`config` 壞掉這類本機的問題，由呼叫端重新 clone（23 §6），不當成遠端的失敗；
 * - 擁有者不符（git 回應 `detected dubious ownership`）或本機檔案權限的錯誤（讀不到 `config`、`Permission denied`）：clone
 *   本身沒有壞，是本機的設定錯誤（25 §2〔推得：D215〕）。回傳 `local` 的 {@link GitFailure}，呼叫端只記錄並標出，**絕不**
 *   刪掉重新 clone。
 */
export async function inspectClone(session: GitSession, clone: string): Promise<'usable' | 'unusable' | GitFailure> {
	const gitDir = await session.run(['rev-parse', '--git-dir'], { cwd: clone })
	if (!gitDir.ok && isLocalConfigurationFailure(gitDir.stderr)) return failureOf(gitDir)
	if (!gitDir.ok || gitDir.stdout.trim() !== '.git') return 'unusable'
	const origin = await session.run(['config', '--get', 'remote.origin.url'], { cwd: clone })
	if (!origin.ok && isLocalConfigurationFailure(origin.stderr)) return failureOf(origin)
	return origin.ok && origin.stdout.trim() !== '' ? 'usable' : 'unusable'
}

/** Workspace manifest 最多幾個位元組。 */
export const MANIFEST_MAX_BYTES = 1024 * 1024

export type WorkspaceInTree =
	| Readonly<{ state: 'absent' }>
	| Readonly<{ state: 'present'; schemaVersion: unknown }>
	| Readonly<{ state: 'invalid'; reason: string }>

/** 某個 commit 的 manifest 內容（{@link readWorkspaceManifestInTree}）。 */
export type WorkspaceManifestInTree =
	| Readonly<{ state: 'absent' }>
	| Readonly<{ state: 'present'; manifest: Record<string, unknown> }>
	| Readonly<{ state: 'invalid'; reason: string }>

/**
 * 某個 commit 的 `<workspacePath>/workspace.json`：路徑上每一層都要是目錄、manifest 要是一般檔案而且不超過
 * {@link MANIFEST_MAX_BYTES}；從 Git 物件讀，不碰工作目錄。`gitArgs` 選 repo（`--git-dir=…` 或空陣列配 `cwd`）。
 */
export async function inspectWorkspaceInTree(session: GitSession, input: Readonly<{ gitArgs: readonly string[]; cwd?: string; revision: string; workspacePath: string }>): Promise<WorkspaceInTree> {
	const read = await readWorkspaceManifestInTree(session, input)
	return read.state === 'present' ? { state: 'present', schemaVersion: read.manifest.schemaVersion } : read
}

/**
 * 某個 commit 的 manifest 內容（P0-15 讀某個分支或 commit 上的 Workspace 設定，D166）。檢查和
 * {@link inspectWorkspaceInTree} 相同：路徑上每一層都要是目錄、manifest 是不超過大小上限的一般檔案、內容是 JSON 物件。
 * git 讀不到 tree（例如 commit 不存在）也算 `invalid`。
 */
export async function readWorkspaceManifestInTree(session: GitSession, input: Readonly<{ gitArgs: readonly string[]; cwd?: string; revision: string; workspacePath: string }>): Promise<WorkspaceManifestInTree> {
	const run = (args: readonly string[]) => session.run([...input.gitArgs, ...args], input.cwd === undefined ? {} : { cwd: input.cwd })
	const segments = [...input.workspacePath.split('/'), 'workspace.json']
	for (let index = 0; index < segments.length; index++) {
		const partial = segments.slice(0, index + 1).join('/')
		const listed = await run(['ls-tree', '-l', '-z', input.revision, '--', partial])
		if (!listed.ok) return { state: 'invalid', reason: 'the repository tree could not be read' }
		const entry = listed.stdout.split('\0').find(item => item.endsWith(`\t${partial}`))
		if (!entry) return { state: 'absent' }
		const [meta] = entry.split('\t')
		const [mode, type, oid, size] = (meta ?? '').trim().split(/\s+/u)
		const last = index === segments.length - 1
		if (!last) {
			if (mode !== '040000' || type !== 'tree') return { state: 'invalid', reason: `${partial} is not a folder (a symbolic link or a submodule)` }
			continue
		}
		if ((mode !== '100644' && mode !== '100755') || type !== 'blob' || !oid) return { state: 'invalid', reason: `${partial} is not a regular file (a symbolic link or a submodule)` }
		if (Number(size) > MANIFEST_MAX_BYTES) return { state: 'invalid', reason: `${partial} is larger than ${MANIFEST_MAX_BYTES} bytes` }
		const blob = await run(['cat-file', 'blob', oid])
		if (!blob.ok) return { state: 'invalid', reason: `${partial} could not be read` }
		try {
			const manifest = JSON.parse(blob.stdout) as unknown
			if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) return { state: 'invalid', reason: `${partial} is not a JSON object` }
			return { state: 'present', manifest: manifest as Record<string, unknown> }
		}
		catch {
			return { state: 'invalid', reason: `${partial} is not valid JSON` }
		}
	}
	return { state: 'absent' }
}

/** 寫入測試用的暫時 ref（23 §2 第 3 點）。 */
export const SETUP_CHECK_REF = 'refs/specdesk/setup-check'
/** 平台不接受 `refs/heads/` 以外的 ref 時改用的暫時分支的前綴，後面接隨機字尾（23 §2〔推得：D87〕）。 */
export const SETUP_CHECK_BRANCH_PREFIX = 'refs/heads/specdesk/setup-check-'

export type WriteCheck = Readonly<{
	ok: true
	/** 變更集備份用哪一種 ref（D87）。 */
	backupRefKind: 'ref' | 'branch'
	/** 寫入測試的 ref 沒有刪掉時的提醒（要人手動清理）。不帶 git 的輸出（D205）。 */
	warnings: readonly string[]
	/** 刪不掉時 git 的輸出（已經遮掉機密），只給伺服器的 log。 */
	cleanupDetails: readonly string[]
	/** 預設分支的 commit 裡的 Workspace。 */
	workspace: WorkspaceInTree
}>

/**
 * 寫入權限的驗證（23 §2 第 3 點）：把預設分支目前的 commit 推到 `refs/specdesk/setup-check`，成功就刪掉；
 * 平台拒絕這個 ref（不是認證失敗）時改推一個名稱帶隨機字尾的暫時分支，不用 force push，所以不會蓋掉既有的分支
 * （23 §2〔推得：D87〕）。結果決定變更集備份用哪一種 ref（D87）。推的是遠端已經有的 commit，不會送出新的物件。
 *
 * 順便用拿到的 commit 判斷預設分支上有沒有 Workspace（{@link inspectWorkspaceInTree}）。
 */
export async function checkWriteAccess(session: GitSession, input: Readonly<{ url: string; local: boolean; branch: string; workspacePath: string }>): Promise<WriteCheck | GitFailure> {
	const gitDir = `--git-dir=${session.scratchGitDir}`
	const fetched = await session.run([gitDir, 'fetch', '--quiet', '--no-tags', '--depth=1', ...uploadPackArgs(input), '--', input.url, `+refs/heads/${input.branch}:refs/specdesk-scratch/head`])
	if (!fetched.ok) return failureOf(fetched)
	const head = await session.run([gitDir, 'rev-parse', '--verify', 'refs/specdesk-scratch/head^{commit}'])
	if (!head.ok) return failureOf(head)
	const commit = head.stdout.trim()
	const workspace = await inspectWorkspaceInTree(session, { gitArgs: [gitDir], revision: commit, workspacePath: input.workspacePath })

	const warnings: string[] = []
	let backupRefKind: 'ref' | 'branch' = 'ref'
	let pushed = await session.run([gitDir, 'push', '--quiet', '--no-verify', '--', input.url, `+${commit}:${SETUP_CHECK_REF}`])
	let ref = SETUP_CHECK_REF
	if (!pushed.ok) {
		const failure = failureOf(pushed, { push: true })
		// 認證、沒有寫入權限（D227）或連線的問題：改推分支也一樣會失敗。
		if (failure.failure !== 'rejected' && failure.failure !== 'other') return failure
		backupRefKind = 'branch'
		ref = `${SETUP_CHECK_BRANCH_PREFIX}${randomBytes(6).toString('hex')}`
		pushed = await session.run([gitDir, 'push', '--quiet', '--no-verify', '--', input.url, `${commit}:${ref}`])
		if (!pushed.ok) {
			const second = failureOf(pushed, { push: true })
			return { ok: false, failure: second.failure, detail: `${failure.detail}\n${second.detail}`.trim() }
		}
	}
	const cleanupDetails: string[] = []
	const removed = await session.run([gitDir, 'push', '--quiet', '--no-verify', '--', input.url, `:${ref}`])
	if (!removed.ok) {
		warnings.push(`The write check pushed ${ref} but could not delete it; delete it on the Git host by hand.`)
		cleanupDetails.push(errorTail(removed.stderr))
	}
	return { ok: true, backupRefKind, warnings, cleanupDetails, workspace }
}

/**
 * 服務的 clone 裡，Git 對 Workspace 的檔案內容不做轉換（20 §8〔推得：D249、D59〕）：規格 repo 的 `.gitattributes`（`text`、`eol`、
 * `filter`、`ident`、`working-tree-encoding`）不能改寫服務寫進 Git、或從 Git 取出的 Workspace 位元組，否則 Asset 記下的 digest 對不上
 * Git 裡的內容，JSON 資源的 revision 也會因為換行而變動。`$GIT_DIR/info/attributes` 的優先順序高於 repo 裡的 `.gitattributes`，而且
 * 所有 worktree 共用（它在 common dir）。範圍只有 Workspace 資料夾：Workspace 以外的檔案照 repo 的設定（D70），也只關掉內容轉換，
 * `merge`、`diff` 這類屬性照舊。這個檔案只有服務寫，內容整份由服務管理。Workspace 路徑在 G0 完成後不能改（`setup.ts`），G0 期間
 * 改了路徑會重新 clone，所以一個 clone 只對應一個路徑；萬一不同，下一次 {@link ensureVerbatimWorkspace} 照新的路徑改寫。
 */
export function verbatimAttributes(workspacePath: string): string {
	return `# specdesk: the service writes and reads the Workspace byte for byte (20 §8).\n${attributePattern(workspacePath)} -text -eol -crlf -filter -ident -working-tree-encoding\n`
}

/**
 * Workspace 資料夾底下所有檔案的 gitattributes pattern：`/<路徑>/**`（從 repo 根目錄算起）；Workspace 是 repo 根目錄本身時是 `*`。
 * 路徑裡的 glob 字元（`\`、`*`、`?`、`[`、`]`）用反斜線跳脫；有空白、`"`、`#` 或反斜線時整個 pattern 用 C 語言的引號寫
 * （gitattributes 的規則：雙引號開頭的 pattern 照 C 的寫法解讀）。Workspace 路徑不會有控制字元（`normalizeWorkspacePath`）。
 */
export function attributePattern(workspacePath: string): string {
	if (workspacePath === '') return '*'
	const pattern = `/${workspacePath.replace(/[\\*?[\]]/gu, character => `\\${character}`)}/**`
	if (!/[\s"#\\]/u.test(pattern)) return pattern
	return `"${pattern.replace(/[\\"]/gu, character => `\\${character}`)}"`
}

/**
 * 確認 clone 的 `info/attributes` 是 {@link verbatimAttributes}（`cwd` 是 clone 或它的任何一個 worktree）。已經是時什麼都不做。
 *
 * **升級**：這個版本之前建立的 clone 沒有這個檔案，它的 worktree 裡的 Workspace 檔案是照 repo 的 `.gitattributes` 轉換過才取出的
 * （例如 `eol=crlf` 加上 CR）。只寫檔案的話，這些檔案在新的設定下會變成「已修改」：主要 worktree 的 `reset --keep` 會失敗，變更集
 * 的下一次 commit 也會把沒有人寫的轉換結果 commit 進去。所以寫檔案之前，先在每個 worktree 用**舊的**設定找出和 index 一致的 Workspace
 * 檔案（它們只是轉換過的取出結果），寫好之後把這些檔案從 index 原樣重新取出；和 index 不一致的檔案（崩潰留下、還沒 commit 的寫入）
 * 不動，照原本的流程處理（它們是儲存引擎寫的原始位元組）。呼叫端要確定這段期間沒有別的請求在寫這些 worktree（變更集服務在開啟
 * 專案的 context 時做，那時還沒有任何變更集的引擎）。
 */
export async function ensureVerbatimWorkspace(session: GitSession, cwd: string, workspacePath: string): Promise<void> {
	const common = await commonDirectory(cwd) ?? resolve(cwd, checkOk(await session.run(['rev-parse', '--git-common-dir'], { cwd })).trim())
	const path = join(common, 'info', 'attributes')
	const wanted = verbatimAttributes(workspacePath)
	const current = await readFile(path, 'utf8').catch(() => undefined)
	if (current === wanted) return
	const pathspec = workspacePath === '' ? '.' : workspacePath
	const listed = checkOk(await session.run(['worktree', 'list', '--porcelain', '-z'], { cwd })).split('\0')
	const worktrees = listed.filter(line => line.startsWith('worktree ')).map(line => line.slice('worktree '.length)).filter(directory => existsSync(join(directory, '.git')))
	const clean = new Map<string, string[]>()
	for (const worktree of worktrees) {
		const tracked = checkOk(await session.run(['ls-files', '-z', '--', pathspec], { cwd: worktree })).split('\0').filter(item => item !== '')
		if (tracked.length === 0) continue
		const dirty = new Set(checkOk(await session.run(['diff', '--name-only', '-z', '--no-ext-diff', '--', pathspec], { cwd: worktree })).split('\0').filter(item => item !== ''))
		clean.set(worktree, tracked.filter(item => !dirty.has(item)))
	}
	await mkdir(join(common, 'info'), { recursive: true })
	const temporary = `${path}.specdesk-${randomBytes(6).toString('hex')}.tmp`
	await writeFile(temporary, wanted)
	await rename(temporary, path)
	for (const [worktree, files] of clean) {
		if (files.length === 0) continue
		// `--index`：index 也記下新的 stat（檔案大小變了，只靠 refresh 會一直被當成已修改）。
		checkOk(await session.run(['checkout-index', '--force', '--index', '-z', '--stdin'], { cwd: worktree, input: `${files.join('\0')}\0` }))
	}
}

/**
 * 不啟動 git 找出 common dir（每個 Git 入口都要確認，省下一次程序）：clone 的 `.git` 是資料夾；`git worktree add` 建立的 worktree 的
 * `.git` 是 `gitdir: <clone>/.git/worktrees/<名稱>` 一行，那個資料夾的 `commondir` 指回 common dir。看不懂時回傳 undefined，改問 git。
 */
async function commonDirectory(cwd: string): Promise<string | undefined> {
	const dotGit = join(cwd, '.git')
	try {
		if (statSync(dotGit).isDirectory()) return dotGit
		const pointer = /^gitdir: (.+)$/mu.exec(await readFile(dotGit, 'utf8'))?.[1]?.trim()
		if (!pointer) return undefined
		const gitDir = resolve(cwd, pointer)
		const common = (await readFile(join(gitDir, 'commondir'), 'utf8')).trim()
		return resolve(gitDir, common)
	}
	catch {
		return undefined
	}
}

function checkOk(result: GitResult): string {
	if (!result.ok) throw new Error(`git failed while setting up verbatim Workspace bytes: ${errorTail(result.stderr)}`)
	return result.stdout
}

/**
 * clone 到 `target`，checkout `branch`（23 §2 第 5 點）。本機的 repo 也走一般的傳輸（`--no-local`），不用 hard link。先不 checkout，
 * 寫好 {@link ensureVerbatimWorkspace} 再取出檔案，連第一次 checkout 都不經過 repo 的 `.gitattributes` 轉換。
 */
export async function cloneRepository(session: GitSession, input: Readonly<{ url: string; local: boolean; branch: string; target: string; workspacePath: string; timeoutMs?: number }>): Promise<Readonly<{ ok: true }> | GitFailure> {
	const result = await session.run(['clone', '--quiet', '--no-local', '--no-checkout', ...uploadPackArgs(input), '--origin', 'origin', '--branch', input.branch, '--', input.url, input.target], input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs })
	if (!result.ok) return failureOf(result)
	await ensureVerbatimWorkspace(session, input.target, input.workspacePath)
	const checkout = await session.run(['-c', 'core.autocrlf=false', 'reset', '--quiet', '--hard', 'HEAD'], { cwd: input.target })
	return checkout.ok ? { ok: true } : failureOf(checkout)
}

/**
 * 定期 fetch（23 §2 第 6 點）：更新 clone 的遠端追蹤分支（`refs/remotes/origin/*`），刪掉遠端已經不存在的。位址用
 * 這次重新解析的 `target`，不用 clone 裡記的 `origin`。只動 `refs/remotes/origin/*`，變更集的 ref（`refs/specdesk/*`）不受影響。
 */
export async function fetchOrigin(session: GitSession, clone: string, target: RemoteTarget): Promise<Readonly<{ ok: true }> | GitFailure> {
	// 不跑自動 gc：它會打包 ref，和同時進行的變更集 git 操作搶 ref 的鎖（P0-11，`src/server/projects/git-lock.ts`）。
	const result = await session.run(['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'fetch', '--quiet', '--prune', ...uploadPackArgs(target), '--', target.url, '+refs/heads/*:refs/remotes/origin/*'], { cwd: clone })
	return result.ok ? { ok: true } : failureOf(result)
}
