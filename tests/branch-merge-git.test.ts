import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { ChangeSetGitError } from '../src/platform/git/change-sets'
import { combineWorkspace, gitMergeTree, workspacePathBlocked } from '../src/platform/git/branch-merge'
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
