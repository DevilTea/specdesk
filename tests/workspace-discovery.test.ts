import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { writeCurrentWorkspace } from './support/workspace-layout'

/**
 * 在含有 Workspace 的 repo 裡執行 CLI。原本這份測試也涵蓋本機 Workspace 的選擇和探索（`--workspace`、往上找 `.specdesk/`、
 * 進入檢查）；伺服器一律自己 clone 專案的 repo（P0-09、D25），`specdesk init` 也拿掉了（D214），那段程式碼
 * （`src/persistence/workspace-selection.ts`）只剩測試在用，和 Access presets 檔案一起移除（issue #48）。
 */
const CLI = join(fileURLToPath(new URL('..', import.meta.url)), 'bin', 'specdesk.mjs')
const roots: string[] = []

afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function makeDirectory(): Promise<string> {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'specdesk-discovery-')))
	roots.push(root)
	return root
}

/** A repository holding a current Workspace in `.specdesk/`, with a nested subdirectory. */
async function repositoryWithWorkspace(): Promise<Readonly<{ repository: string; root: string; nested: string }>> {
	const repository = await makeDirectory()
	await writeCurrentWorkspace(join(repository, '.specdesk'))
	const nested = join(repository, 'packages', 'app', 'src')
	await mkdir(nested, { recursive: true })
	return { repository, root: join(repository, '.specdesk'), nested }
}

describe('commands without --workspace', () => {
	it('specdesk dev from inside a repository with a Workspace starts the platform and does not serve that checkout (P0-09, D25)', async () => {
		const { repository, root, nested } = await repositoryWithWorkspace()
		const port = await freePort()
		const child = spawn(process.execPath, [CLI, 'dev'], { cwd: nested, env: { ...process.env, HOME: repository, SPECDESK_HOME: join(await makeDirectory(), 'home'), PORT: String(port), HOST: '', NITRO_HOST: '' }, stdio: ['ignore', 'pipe', 'pipe'] })
		let output = ''
		try {
			const healthy = await new Promise<boolean>((resolve) => {
				const timer = setTimeout(() => resolve(false), 30_000)
				child.stdout.on('data', (chunk: Buffer) => {
					output += chunk.toString('utf8')
					if (output.includes('Listening on ')) {
						clearTimeout(timer)
						resolve(true)
					}
				})
				child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString('utf8') })
				child.once('exit', () => { clearTimeout(timer); resolve(false) })
			})
			expect(healthy, output).toBe(true)
			expect(output).toContain('specdesk: serving the platform on 127.0.0.1')
			expect(output).not.toContain(root)
		}
		finally {
			child.kill('SIGTERM')
			await new Promise(resolve => child.exitCode !== null || child.signalCode !== null ? resolve(undefined) : child.once('exit', resolve))
		}
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS * 2)
})

async function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer()
		server.once('error', reject)
		server.listen(0, '127.0.0.1', () => {
			const address = server.address()
			const port = typeof address === 'object' && address ? address.port : 0
			server.close(() => resolve(port))
		})
	})
}
