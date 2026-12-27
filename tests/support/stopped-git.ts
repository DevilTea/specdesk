import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, rm, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'

import { makeDirectoryOutsideGit } from './git'

/**
 * 參數裡有 `text` 的 git 一執行就被砍掉（像逾時或關閉時），其他的照常：`PATH` 最前面放一個包裝。git session 每次都重新讀 `PATH`，所以
 * 對之後的 git 馬上生效；用完一定要 `restore()`。
 */
export async function stopGitWhen(text: string): Promise<Readonly<{ hits: () => number; restore: () => Promise<void> }>> {
	const directory = await makeDirectoryOutsideGit('specdesk-stopped-git-')
	const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
	const log = join(directory, 'hits')
	await writeFile(join(directory, 'git'), `#!/bin/sh\ncase "$*" in *'${text}'*) echo hit >> '${log}'; kill -9 $$;; esac\nexec '${real}' "$@"\n`)
	await chmod(join(directory, 'git'), 0o755)
	const before = process.env.PATH
	process.env.PATH = `${directory}${delimiter}${before}`
	return {
		hits: () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0,
		async restore() {
			process.env.PATH = before
			await rm(directory, { recursive: true, force: true })
		},
	}
}
