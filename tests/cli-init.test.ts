import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'

// 驗收依據（D214，23 §2）：`specdesk init` 移除，Workspace 只透過初始化變更集建立。指令名稱保留，印出改用的方法，結束代碼 2，
// 不寫入任何檔案；說明文字不再列出它。

const CLI = join(fileURLToPath(new URL('..', import.meta.url)), 'bin', 'specdesk.mjs')
const roots: string[] = []

afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function makeDirectory(): Promise<string> {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'specdesk-init-')))
	roots.push(root)
	return root
}

describe('specdesk init was removed (D214)', () => {
	it('points to the initialization change set, exits with status 2 and writes nothing, with or without --workspace', async () => {
		const repository = await makeDirectory()
		execFileSync('git', ['init', '-q', repository])
		const home = join(await makeDirectory(), 'home')
		for (const args of [['init'], ['init', '--workspace', join(repository, 'ws')], ['init', '--anything']]) {
			const result = spawnSync(process.execPath, [CLI, ...args], { cwd: repository, encoding: 'utf8', env: { ...process.env, SPECDESK_HOME: home } })
			expect(result.status, args.join(' ')).toBe(2)
			expect(result.stderr, args.join(' ')).toContain('specdesk init was removed (D214)')
			expect(result.stderr, args.join(' ')).toContain('initialization change set')
			expect(result.stdout, args.join(' ')).toBe('')
		}
		expect((await readdir(repository)).sort()).toEqual(['.git'])
		const help = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' })
		expect(help.status).toBe(0)
		expect(help.stdout).not.toMatch(/^\s+init\b/mu)
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS)
})
