import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import type { GitWorkTreeCheck } from '../../src/persistence/git'

/** Git with an identity and no user or system configuration, so a test repository never depends on the host's. */
const GIT_ENV = {
	...process.env,
	GIT_AUTHOR_NAME: 'Test',
	GIT_AUTHOR_EMAIL: 'test@example.com',
	GIT_COMMITTER_NAME: 'Test',
	GIT_COMMITTER_EMAIL: 'test@example.com',
	GIT_CONFIG_GLOBAL: '/dev/null',
	GIT_CONFIG_SYSTEM: '/dev/null',
}

/** Runs `git <args>` in `cwd` and returns its output. */
export function git(cwd: string, ...args: string[]): string {
	return execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

/** Makes `directory` a Git work tree on `branch` (no commit yet). */
export function initGit(directory: string, branch = 'main'): void {
	git(directory, 'init', '-q', '-b', branch)
}

/** Commits everything under `directory`. */
export function commitAll(directory: string, message: string): void {
	git(directory, 'add', '-A')
	git(directory, 'commit', '-q', '-m', message)
}

/** A stand-in for the Git work tree check, for the commands that take one as a seam. */
export function insideGitWorkTree(toplevel: string): (path: string) => GitWorkTreeCheck {
	return () => ({ ok: true, toplevel })
}

/** The directory above a path, for a test that places a Workspace one level into a repository. */
export const parentOf = (path: string): string => dirname(path)

/**
 * A new directory outside every Git work tree. The test run points `TMPDIR` at a work tree of its own
 * (`tests/support/global-setup.ts`), so the system temporary directory it started from is the one to use.
 */
export async function makeDirectoryOutsideGit(prefix: string): Promise<string> {
	return await realpath(await mkdtemp(join(process.env.SPECDESK_TEST_OUTSIDE_GIT_TMPDIR ?? tmpdir(), prefix)))
}

/** 標記檔的名稱：放在 clone 的 `.git` 目錄，或 linked worktree 的中繼資料目錄（worktree 的 `.git` 檔指到的地方）。 */
export const FOREIGN_OWNER_MARKER = 'specdesk-test-foreign-owner'

/**
 * 模擬「repo 屬於其他使用者」（25 §2、D215）：一般使用者建立不了屬於別人的檔案，所以在 PATH 前面放一個 git 包裝，在有標記的
 * repo 裡打開 git 自己的測試開關 `GIT_TEST_ASSUME_DIFFERENT_OWNER`，git 就照真的擁有者不符回應「detected dubious ownership」。
 * 標記不在 worktree 的內容裡。伺服器的隔離 git 從 `process.env.PATH` 取 PATH，所以包裝對它有效。回傳的函式還原 PATH。
 */
export async function installForeignOwnerGit(directory: string): Promise<() => void> {
	await mkdir(directory, { recursive: true })
	const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
	const script = [
		'#!/bin/sh',
		'here="$(pwd)"',
		'meta=""',
		'if [ -d "$here/.git" ]; then meta="$here/.git"; elif [ -f "$here/.git" ]; then meta="$(sed -n \'s/^gitdir: //p\' "$here/.git")"; fi',
		`if [ -n "$meta" ] && [ -e "$meta/${FOREIGN_OWNER_MARKER}" ]; then GIT_TEST_ASSUME_DIFFERENT_OWNER=1; export GIT_TEST_ASSUME_DIFFERENT_OWNER; fi`,
		`exec '${realGit}' "$@"`,
		'',
	].join('\n')
	await writeFile(join(directory, 'git'), script, { mode: 0o755 })
	const saved = process.env.PATH
	process.env.PATH = `${directory}:${saved ?? ''}`
	return () => { process.env.PATH = saved }
}
