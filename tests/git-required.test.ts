import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { checkGitWorkTree, runGit } from '../src/persistence/git'
import { initGit, makeDirectoryOutsideGit } from './support/git'
import { freePort } from './support/workbench-server'
import { writeCurrentWorkspace } from './support/workspace-layout'

/**
 * Git is required (Clause 01a1ece9-97ec-736f-99a3-80b76efc800b, Rules 01a1ece9-98d4 and 01a1ece9-99b0;
 * Scenarios 01a1ece9-a3a5 and 01a1ece9-a482): `specdesk dev` and the packaged server however
 * it is started, refuse a Workspace root outside a Git work tree, or when git cannot be run to tell,
 * with `workspace.git_required` and exit status 2, before writing, locking or listening. A root that
 * does not exist yet is checked in its nearest existing ancestor. Discovery and other commands never
 * need Git.
 */
const REPOSITORY = fileURLToPath(new URL('..', import.meta.url))
const CLI = join(REPOSITORY, 'bin', 'specdesk.mjs')
const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

/** A directory in no Git work tree. */
async function outsideGit(): Promise<string> {
	const directory = await makeDirectoryOutsideGit('specdesk-git-required-')
	cleanup.push(directory)
	return directory
}

async function insideGit(): Promise<string> {
	const directory = await outsideGit()
	initGit(directory)
	return directory
}

/** Runs `operation` with `git` out of reach: PATH names a directory without it. */
async function withoutGit<T>(operation: () => Promise<T> | T): Promise<T> {
	const path = process.env.PATH
	process.env.PATH = join(tmpdir(), 'specdesk-no-git-here')
	try {
		return await operation()
	}
	finally {
		process.env.PATH = path
	}
}

describe('checking the Git work tree', () => {
	it('accepts a directory inside a work tree, a subdirectory of it, and a root that does not exist yet below it', async () => {
		const repo = await insideGit()
		await mkdir(join(repo, 'a', 'b'), { recursive: true })
		for (const path of [repo, join(repo, 'a', 'b'), join(repo, 'not', 'yet', '.specdesk')])
			expect(checkGitWorkTree(path), path).toEqual({ ok: true, toplevel: repo })
	})

	it('refuses a directory outside every work tree, one that does not exist yet there, and the inside of .git', async () => {
		const directory = await outsideGit()
		expect(checkGitWorkTree(directory)).toMatchObject({ ok: false, message: expect.stringContaining('not inside a Git work tree') })
		expect(checkGitWorkTree(join(directory, 'not', 'yet'))).toMatchObject({ ok: false })
		const repo = await insideGit()
		expect(checkGitWorkTree(join(repo, '.git'))).toMatchObject({ ok: false })
	})

	it('refuses, saying so, when git cannot be run to tell', async () => {
		const repo = await insideGit()
		expect(await withoutGit(() => checkGitWorkTree(repo))).toMatchObject({ ok: false, message: expect.stringContaining('git cannot be run') })
	})

	it('ignores the environment variables that point git at another repository', async () => {
		const outside = await outsideGit()
		const repo = await insideGit()
		const saved = process.env.GIT_DIR
		process.env.GIT_DIR = join(repo, '.git')
		try {
			expect(checkGitWorkTree(outside).ok).toBe(false)
			expect((await runGit(repo, ['rev-parse', '--show-toplevel'])).ok).toBe(true)
		}
		finally {
			if (saved === undefined) delete process.env.GIT_DIR
			else process.env.GIT_DIR = saved
		}
	})
})

// `specdesk init` 移除了（D214），它的 Git 檢查一併移除，見 tests/cli-init.test.ts。

describe('specdesk dev no longer serves a local checkout (P0-09, D25)', () => {
	it('refuses --workspace with guidance to create a project and connect its repository, before any lock or listener', async () => {
		const directory = await outsideGit()
		const root = join(directory, 'design')
		await writeCurrentWorkspace(root)
		const home = join(await outsideGit(), 'home')
		const before = await readdir(root)
		const result = spawnSync(process.execPath, [CLI, 'dev', '--workspace', root], { cwd: directory, encoding: 'utf8', env: { ...process.env, SPECDESK_HOME: home, PORT: String(await freePort()) }, timeout: 60_000 })
		expect(result.status, result.stdout + result.stderr).toBe(2)
		expect(result.stderr).toContain('no longer serves a Workspace from a local checkout')
		expect(result.stderr).toContain('specdesk project create')
		expect(result.stdout).not.toContain('serving')
		expect(await readdir(root)).toEqual(before)
		expect(existsSync(home)).toBe(false)
	}, 90_000)

	it('refuses a --project that is not a slug', () => {
		const result = spawnSync(process.execPath, [CLI, 'dev', '--project', '../x'], { encoding: 'utf8', timeout: 60_000 })
		expect(result.status).toBe(2)
		expect(result.stderr).toContain('--project takes a project slug')
	}, 90_000)
})

describe('other commands never need Git', () => {
	it('lists the members of a Workspace outside a work tree, and discovery selects it', async () => {
		const directory = await outsideGit()
		const root = join(directory, 'design')
		await writeCurrentWorkspace(root)
		await writeFile(join(directory, 'note.txt'), 'x')
		const result = spawnSync(process.execPath, [CLI, 'member', 'list', '--workspace', root], { cwd: directory, encoding: 'utf8', env: { ...process.env, SPECDESK_HOME: join(await outsideGit(), 'home') }, timeout: 60_000 })
		expect(result.stderr).not.toContain('workspace.git_required')
		expect(result.status, result.stderr).toBe(0)
	}, 120_000)

	it('discovers the .specdesk/ of the current directory without --workspace, outside a work tree, for a command that starts nothing', async () => {
		const directory = await outsideGit()
		await writeCurrentWorkspace(join(directory, '.specdesk'))
		const home = join(await outsideGit(), 'home')
		const listed = spawnSync(process.execPath, [CLI, 'member', 'list'], { cwd: directory, encoding: 'utf8', env: { ...process.env, SPECDESK_HOME: home }, timeout: 60_000 })
		expect(listed.stderr).not.toContain('workspace.git_required')
		expect(listed.status, listed.stderr).toBe(0)
		expect(listed.stdout).toContain('No roster yet')
	}, 120_000)
})
