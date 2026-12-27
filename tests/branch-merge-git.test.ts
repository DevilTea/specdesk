import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { generateUuidV7 } from '../src/domain/uuid-v7'
import { signMergeMessage } from '../src/platform/change-sets/signature'
import { formatMergeMessage } from '../src/platform/change-sets/trailers'
import { ChangeSetGitError, matchesHistory, replayOnto } from '../src/platform/git/change-sets'
import { combineWorkspace, findExternalCommits, gitMergeTree, planResourceMerge, withWholeAssets, workspacePathBlocked } from '../src/platform/git/branch-merge'
import { SecretKeyring } from '../src/platform/secret-key'
import { withGitSession } from '../src/platform/git/isolated-git'
import { git, makeDirectoryOutsideGit } from './support/git'

// 驗收依據（P0-14，D220）：Workspace 以外照 Git 的 merge 帶過去；Workspace 資料夾（或上層）在 merge 結果裡變成檔案或符號連結時
// Workspace 放不回去，要當成衝突拒絕，不能默默丟掉（review 的 df probe）。

const cleanups: string[] = []
afterEach(() => {
	for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function sessionDirectory(): Promise<string> {
	const dir = await makeDirectoryOutsideGit('specdesk-df-session-')
	cleanups.push(dir)
	return dir
}

async function repo(): Promise<string> {
	const dir = await makeDirectoryOutsideGit('specdesk-df-')
	cleanups.push(dir)
	git(dir, 'init', '-q', '-b', 'main')
	git(dir, 'config', 'user.name', 'test')
	git(dir, 'config', 'user.email', 'test@example.invalid')
	return dir
}

describe('a Workspace folder whose path stops being a folder (D220)', () => {
	it('reports the nested parent that became a symlink, and refuses to combine instead of dropping the Workspace', async () => {
		const dir = await repo()
		mkdirSync(join(dir, 'spec', '.specdesk'), { recursive: true })
		writeFileSync(join(dir, 'spec', '.specdesk', 'workspace.json'), '{}\n')
		writeFileSync(join(dir, 'spec', 'notes.md'), 'n\n')
		git(dir, 'add', '-A')
		git(dir, 'commit', '-qm', 'init')
		git(dir, 'checkout', '-q', '-b', 'src')
		git(dir, 'rm', '-rq', 'spec')
		symlinkSync('elsewhere', join(dir, 'spec'))
		git(dir, 'add', '-A')
		git(dir, 'commit', '-qm', 'spec becomes a symlink')
		const source = git(dir, 'rev-parse', 'HEAD').trim()
		git(dir, 'checkout', '-q', 'main')
		writeFileSync(join(dir, 'other.txt'), 'o\n')
		git(dir, 'add', '-A')
		git(dir, 'commit', '-qm', 'target moves')
		const target = git(dir, 'rev-parse', 'HEAD').trim()
		await withGitSession({ kind: 'none' }, async (session) => {
			const outer = await gitMergeTree(session, dir, target, source)
			expect(await workspacePathBlocked(session, dir, outer.tree, 'spec/.specdesk')).toBe('spec')
			expect(await workspacePathBlocked(session, dir, target, 'spec/.specdesk')).toBeUndefined()
			await expect(combineWorkspace(session, dir, { outer: outer.tree, workspaceFrom: target, workspacePath: 'spec/.specdesk' })).rejects.toBeInstanceOf(ChangeSetGitError)
		}, { temporaryDirectory: await sessionDirectory() })
	})

	it('reports a top-level Workspace folder that became a file, and not a path that is simply absent', async () => {
		const dir = await repo()
		mkdirSync(join(dir, '.specdesk'))
		writeFileSync(join(dir, '.specdesk', 'workspace.json'), '{}\n')
		git(dir, 'add', '-A')
		git(dir, 'commit', '-qm', 'init')
		const withFolder = git(dir, 'rev-parse', 'HEAD').trim()
		git(dir, 'rm', '-rq', '.specdesk')
		writeFileSync(join(dir, '.specdesk'), 'now a file\n')
		git(dir, 'add', '-A')
		git(dir, 'commit', '-qm', 'folder becomes a file')
		const withFile = git(dir, 'rev-parse', 'HEAD').trim()
		await withGitSession({ kind: 'none' }, async (session) => {
			expect(await workspacePathBlocked(session, dir, `${withFile}^{tree}`, '.specdesk')).toBe('.specdesk')
			expect(await workspacePathBlocked(session, dir, `${withFolder}^{tree}`, '.specdesk')).toBeUndefined()
			expect(await workspacePathBlocked(session, dir, `${withFolder}^{tree}`, 'missing/.specdesk')).toBeUndefined()
		}, { temporaryDirectory: await sessionDirectory() })
	})
})

// ---- merge commit 怎樣算改到 Workspace（23 §5.1〔推得：D180、D176、D221〕，efd17b01）----
// review 用隨機歷史模型檢查過的規則；這裡照它的具體歷史建 commit（`p`、`q` 是 Workspace 裡的兩個資源，值是檔案內容），斷言找出來的
// 路徑。漏洞（P2-1、P2-2、H1、H2、H3、PROBE A）一定要找出來；FP1、FP4 不能找出來；FP2、FP3 是已知的代價（照規則會找出來）。

type Tree = Readonly<Record<'p' | 'q', string>>
type Kind = 'plain' | 'change-set' | 'merge-change-set'

const SLUG = 'alpha'
const keyring = SecretKeyring.fromKeys(randomBytes(32))
const signer = { signer: keyring.changeSetMerges, project: SLUG }
const ME = { displayName: 'Tester', accountId: 'tester', via: '' } as const

/** 一個本機 repo，用 commit-tree 直接組 commit：`kind` 是簽章驗得過的 change-set 或 merge-change-set commit，或沒有簽章的一般 commit。 */
async function history() {
	const dir = await repo()
	const run = (args: readonly string[], input?: string, env: Record<string, string> = {}) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', input, env: { ...process.env, ...env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' } }).trim()
	const index = join(dir, '.git', 'specdesk-test.index')
	let n = 0
	const c = (parents: readonly string[], tree: Tree, kind: Kind = 'plain'): string => {
		run(['read-tree', '--empty'], undefined, { GIT_INDEX_FILE: index })
		for (const [path, value] of Object.entries(tree)) run(['update-index', '--add', '--cacheinfo', `100644,${run(['hash-object', '-w', '--stdin'], `${value}\n`)},.specdesk/${path}`], undefined, { GIT_INDEX_FILE: index })
		const treeId = run(['write-tree'], undefined, { GIT_INDEX_FILE: index })
		n += 1
		const message = kind === 'plain'
			? `commit ${n}`
			: signMergeMessage(signer, formatMergeMessage({ title: `commit ${n}`, changeSetId: generateUuidV7(), targetBranch: 'x', authors: [], approvedBy: [], mergedBy: ME, ...(kind === 'merge-change-set' ? { source: 'y' } : {}) }), treeId, parents)
		return run(['commit-tree', treeId, ...parents.flatMap(parent => ['-p', parent]), '-F', '-'], message)
	}
	const flagged = async (target: string, source: string): Promise<readonly string[]> => withGitSession({ kind: 'none' }, async (session) => {
		const found = await findExternalCommits(session, dir, { target, source, workspacePath: '.specdesk', signer })
		return [...new Set(found.flatMap(item => item.paths.map(path => path.slice('.specdesk/'.length))))].sort()
	}, { temporaryDirectory: await sessionDirectory() })
	const matches = async (from: string, to: string, snapshot: string): Promise<boolean> => withGitSession({ kind: 'none' }, session => matchesHistory(session, dir, { from, to, snapshot, workspacePath: '.specdesk' }), { temporaryDirectory: await sessionDirectory() })
	return { c, flagged, matches }
}

describe('whether a Workspace holds a version the target had after the base (D208, D176)', () => {
	it('finds every version since the base, also one the target left again, one that went back and a deletion', async () => {
		const { c, matches } = await history()
		const base = c([], { p: '0', q: '0' })
		const b = c([base], { p: '1', q: '0' })
		const back = c([b], { p: '0', q: '0' })
		const top = c([back], { p: '2', q: '0' })
		const holding = (p: string, q = 'mine') => c([base], { p, q })
		expect(await matches(base, top, holding('1'))).toBe(true)
		expect(await matches(base, top, holding('2'))).toBe(true)
		// 目標分支改過又改回去：和 base 一樣的也分不出來。
		expect(await matches(base, top, holding('0'))).toBe(true)
		expect(await matches(base, b, holding('0'))).toBe(false)
		expect(await matches(base, top, holding('mine'))).toBe(false)
		expect(await matches(top, top, holding('1'))).toBe(false)
		const gone = c([base], { q: '0' } as Tree)
		expect(await matches(base, gone, c([base], { q: 'mine' } as Tree))).toBe(true)
		expect(await matches(base, gone, holding('mine'))).toBe(false)
	})

	it('reads a merge commit as the versions of its sides, plus what only the merge itself wrote', async () => {
		const { c, matches } = await history()
		const old = c([], { p: 'old', q: '0' })
		const base = c([old], { p: '0', q: '0' })
		const left = c([base], { p: '1', q: '0' })
		// 從比較舊的 commit 開的分支：merge 裡的 p 是目標分支那一邊的，不算這個 merge 改的。
		const right = c([old], { p: 'old', q: '2' })
		const holding = (p: string, q = 'mine') => c([base], { p, q })
		const plain = c([base, right], { p: '0', q: '2' })
		expect(await matches(base, plain, holding('0'))).toBe(false)
		expect(await matches(base, plain, holding('0', '2'))).toBe(true)
		const written = c([left, right], { p: 'merged', q: '2' })
		expect(await matches(base, written, holding('merged'))).toBe(true)
		expect(await matches(base, written, holding('1'))).toBe(true)
		expect(await matches(base, written, holding('mine'))).toBe(false)
		// merge 採用另一邊的版本：這一邊曾經是目標分支，也要看。
		const undone = c([left, c([base], { p: '0', q: '2' })], { p: '0', q: '2' })
		expect(await matches(base, undone, holding('1'))).toBe(true)
	})
})

describe('which merge commits change the Workspace (23 §5.1, efd17b01)', () => {
	it('P2-1: a back-merge that keeps the source\'s old value against a signed target change is flagged', async () => {
		const { c, flagged } = await history()
		const o = c([], { p: 'A', q: 'a' })
		const t = c([o], { p: 'B', q: 'a' }, 'change-set')
		const s1 = c([o], { p: 'A', q: 'a' })
		const y = c([s1, t], { p: 'A', q: 'a' })
		expect(await flagged(t, y)).toEqual(['p'])
	})

	it('PROBE A: a merge whose parent is an older target commit and takes its value is flagged', async () => {
		const { c, flagged } = await history()
		const o = c([], { p: 'A', q: 'a' })
		const d1 = c([o], { p: 'B', q: 'a' }, 'change-set')
		const m = c([d1, o], { p: 'A', q: 'a' })
		expect(await flagged(d1, m)).toEqual(['p'])
	})

	it('P2-2: the downstream exemption covers only the paths the merge change set took from its source', async () => {
		const { c, flagged } = await history()
		const o = c([], { p: 'a', q: 'a' })
		const x = c([o], { p: 'x', q: 'a' })
		const g = c([o, x], { p: 'x', q: 'a' })
		const e1 = c([x], { p: 'x', q: 'e' })
		const m = c([g, e1], { p: 'x', q: 'e' }, 'merge-change-set')
		expect(await flagged(o, m)).toEqual(['p'])
	})

	it('exempts commits behind a merge change set only on the paths it took from its source; their other paths are checked', async () => {
		const { c, flagged } = await history()
		const o = c([], { p: 'a', q: 'a' })
		const t = c([o], { p: 'a', q: 'a' }, 'change-set')
		// e 是外部 commit，改了 p 和 q；之後簽章驗得過的 e2 把 p 改回來。合併變更集 m 採用來源的 q（m(q) ≠ m^1(q)），p 沒有採用。
		const e = c([o], { p: 'e', q: 'e' })
		const e2 = c([e], { p: 'a', q: 'e' }, 'change-set')
		const m = c([t, e2], { p: 'a', q: 'e' }, 'merge-change-set')
		// 下游（例如 m 所在的分支 merge 進還在 o 的分支）：e 的 q 已經在 m 核准過，e 的 p 照常算。
		expect(await flagged(o, m)).toEqual(['p'])
	})

	it('H1: a revert flagged outside a merge change set\'s approval scope is not exempted downstream', async () => {
		const { c, flagged } = await history()
		const o = c([], { p: 'a', q: 'a' })
		const x1 = c([o], { p: 'a', q: 'v0' }, 'change-set')
		const b1 = c([o], { p: 'b', q: 'a' }, 'change-set')
		const r = c([x1, b1], { p: 'b', q: 'a' })
		const m = c([b1, r], { p: 'b', q: 'a' }, 'merge-change-set')
		expect(await flagged(x1, m)).toEqual(['q'])
	})

	it('H2: a merge change set that kept a never-approved target value in a criss-cross is checked like a merge commit', async () => {
		const { c, flagged } = await history()
		const o = c([], { p: 'a', q: 'a' })
		const y = c([o], { p: 'a', q: 'y' }, 'change-set')
		const ea = c([o], { p: 'c', q: 'a' })
		const a1 = c([y, ea], { p: 'c', q: 'y' })
		const w = c([a1], { p: 'a', q: 'y' }, 'change-set')
		const x0 = c([o], { p: 'a', q: 'a' })
		const x1 = c([x0, ea], { p: 'c', q: 'a' })
		const x2 = c([x1, y], { p: 'c', q: 'y' })
		const m = c([x2, w], { p: 'c', q: 'y' }, 'merge-change-set')
		expect(await flagged(w, m)).toEqual(['p'])
	})

	it('H3: an octopus merge counts every path that differs from any parent (an extra parent can lower the merge base)', async () => {
		const { c, flagged } = await history()
		const o = c([], { p: 'a', q: 'a' })
		const t0 = c([o], { p: 'a', q: 't' }, 'change-set')
		const e = c([o], { p: 'c', q: 'a' })
		const m1 = c([t0, e], { p: 'a', q: 't' }, 'merge-change-set')
		const z = c([o], { p: 'a', q: 'z' })
		const octopus = c([e, m1, z], { p: 'c', q: 't' })
		expect(await flagged(m1, octopus)).toEqual(['p', 'q'])
		const twoParents = c([e, m1], { p: 'c', q: 't' })
		expect(await flagged(m1, twoParents)).toEqual(['p'])
	})

	it('FP1: a clean back-merge with a single merge base is not flagged', async () => {
		const { c, flagged } = await history()
		const o = c([], { p: 'a', q: 'a' })
		const r1 = c([o], { p: 'r', q: 'a' }, 'change-set')
		const d1 = c([o], { p: 'a', q: 'd' }, 'change-set')
		const bm = c([r1, d1], { p: 'r', q: 'd' })
		const r2 = c([bm], { p: 'r2', q: 'd' }, 'change-set')
		expect(await flagged(d1, r2)).toEqual([])
	})

	it('FP4: GitLab flow with a clean git merge from main into staging is not flagged', async () => {
		const { c, flagged } = await history()
		const o = c([], { p: 'a', q: 'a' })
		const s1 = c([o], { p: 'a', q: 's' }, 'change-set')
		const m1 = c([o], { p: 'm', q: 'a' }, 'change-set')
		const g = c([s1, m1], { p: 'm', q: 's' })
		expect(await flagged(o, g)).toEqual([])
	})

	it('FP2 (known cost): a back-merge whose conflict was resolved in git is flagged, whichever side it took', async () => {
		const { c, flagged } = await history()
		const o = c([], { p: 'a', q: 'a' })
		const r1 = c([o], { p: 'r', q: 'a' }, 'change-set')
		const d1 = c([o], { p: 'd', q: 'a' }, 'change-set')
		const bm = c([r1, d1], { p: 'd', q: 'a' })
		const r2 = c([bm], { p: 'd', q: 'r2' }, 'change-set')
		expect(await flagged(d1, r2)).toEqual(['p'])
		const toRelease = c([r1, d1], { p: 'r', q: 'a' })
		expect(await flagged(d1, toRelease)).toEqual(['p'])
	})

	it('FP3 (known cost): a clean criss-cross merge is flagged', async () => {
		const { c, flagged } = await history()
		const o = c([], { p: 'a', q: 'a' })
		const b1 = c([o], { p: 'a', q: 'd' }, 'change-set')
		const b2 = c([o], { p: 'b', q: 'a' }, 'change-set')
		const p = c([b1, b2], { p: 'b', q: 'd' })
		const q = c([b2, b1], { p: 'b', q: 'd' })
		const p2 = c([p], { p: 'c', q: 'd' }, 'change-set')
		const mg = c([q, p2], { p: 'c', q: 'd' })
		const r3 = c([mg], { p: 'c', q: 'd2' }, 'change-set')
		expect(await flagged(p2, r3)).toEqual(['p'])
	})
})

// P1-07（D176、20 §8）：Asset 的 `asset.json` 和 `content` 是同一個資源。
describe('an Asset is one resource across its two files when merging branches and replaying snapshots (D176)', () => {
	const ID = '01936b3e-7d2a-7c4e-8f00-0000000000c1'
	const META = `.specdesk/assets/${ID}/asset.json`
	const CONTENT = `.specdesk/assets/${ID}/content`
	const write = (dir: string, path: string, text: string) => {
		mkdirSync(join(dir, path, '..'), { recursive: true })
		writeFileSync(join(dir, path), text)
	}
	const commit = (dir: string, message: string) => {
		git(dir, 'add', '-A')
		git(dir, 'commit', '-qm', message)
		return git(dir, 'rev-parse', 'HEAD').trim()
	}

	it('plans a conflict on both files when one side renames and the other replaces, and replays a whole Asset from a snapshot', async () => {
		const dir = await repo()
		write(dir, META, '{"name":"a","digest":"1"}\n')
		write(dir, CONTENT, 'one')
		const base = commit(dir, 'base')
		git(dir, 'checkout', '-q', '-b', 'src')
		write(dir, META, '{"name":"a","digest":"2"}\n')
		write(dir, CONTENT, 'two')
		const source = commit(dir, 'source replaces')
		git(dir, 'checkout', '-q', 'main')
		write(dir, META, '{"name":"renamed","digest":"1"}\n')
		const target = commit(dir, 'target renames')
		await withGitSession({ kind: 'none' }, async (session) => {
			const plan = await planResourceMerge(session, dir, { target, source, bases: [base], workspacePath: '.specdesk' })
			// 以檔案為單位會只把 asset.json 當衝突、把來源的 content 套用過去，留下 digest 1 配 content two。
			expect({ apply: plan.apply, conflicts: [...plan.conflicts].sort() }).toEqual({ apply: [], conflicts: [META, CONTENT] })
			// 從快照套用只改了 asset.json 的差異：content 也從同一份快照取。
			const replayed = await replayOnto(session, dir, { onto: target, head: source, apply: withWholeAssets({ workspacePath: '.specdesk', apply: [META] }), message: 'replay' })
			expect(git(dir, 'show', `${replayed}:${CONTENT}`)).toBe('two')
			expect(git(dir, 'show', `${replayed}:${META}`)).toContain('"digest":"2"')
			// 兩邊都沒有的檔案只是不存在，不會失敗。
			const other = `.specdesk/assets/01936b3e-7d2a-7c4e-8f00-0000000000c2/asset.json`
			expect(withWholeAssets({ workspacePath: '.specdesk', apply: [other] })).toEqual([other, other.replace('asset.json', 'content')])
			await expect(replayOnto(session, dir, { onto: target, head: source, apply: withWholeAssets({ workspacePath: '.specdesk', apply: [other] }), message: 'replay missing' })).resolves.toMatch(/^[0-9a-f]{40}$/u)
		}, { temporaryDirectory: await sessionDirectory() })
	})
})
