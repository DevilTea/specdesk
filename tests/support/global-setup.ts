import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * Every test run gets a private `SPECDESK_HOME`, so no test (or server a test spawns, which inherits
 * `process.env`) can ever read or write the developer's real `~/.specdesk` access rosters.
 *
 * 原本還會比對 repository 裡 dogfood `.specdesk/` 的指紋並先建置它的 kit；`.specdesk/` 移出版控後（D188）
 * 這兩項檢查一併移除。
 *
 * Git is required (Clause 01a1ece9-97ec-736f-99a3-80b76efc800b), so the system temporary directory a test
 * makes its Workspaces in would be refused. The run therefore points `TMPDIR` at a directory that is a Git
 * work tree of its own (nothing is committed), and keeps the real one in `SPECDESK_TEST_OUTSIDE_GIT_TMPDIR`
 * for the tests that need a directory outside every work tree (`tests/support/git.ts`).
 */
export default function setup(): () => void {
	const home = mkdtempSync(join(tmpdir(), 'specdesk-test-home-'))
	process.env.SPECDESK_HOME = home
	const outside = tmpdir()
	const workTree = mkdtempSync(join(outside, 'g-'))
	execFileSync('git', ['init', '-q', workTree], { stdio: 'pipe' })
	process.env.SPECDESK_TEST_OUTSIDE_GIT_TMPDIR = outside
	process.env.TMPDIR = workTree
	return () => {
		rmSync(home, { recursive: true, force: true })
		rmSync(workTree, { recursive: true, force: true })
	}
}
