import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'

import { build } from 'esbuild'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { runAccessCommand } from '../src/cli/access'
import {
	acquireDataDirectoryGuard,
	createInstanceHolder,
	describeForeignOwnedPaths,
	findForeignOwnedPaths,
	INSTANCE_HOLDER_FILE,
	INSTANCE_LOCK_FILE,
	readInstanceHolder,
	type DataDirectoryGuard,
	type InstanceHolder,
} from '../src/platform/instance-guard'
import { makeDirectoryOutsideGit } from './support/git'
import { writeCurrentWorkspace } from './support/workspace-layout'

/**
 * 實例守衛的資料目錄部分（D191；P0-08 的驗收「同一個資料目錄啟動第二個實例會被拒絕」）：
 *
 * - 同一個資料目錄的第二個持有者被拒絕，訊息說出持有者；同一個程序裡也一樣；
 * - 正常釋放後可以重新取得，`instance.json` 刪除；
 * - 崩潰（SIGKILL）留下的 `instance.lock` 和 `instance.json` 不會擋住重新啟動：鎖由作業系統在程序結束時
 *   釋放，所以不需要判斷殘留，pid 重複使用、容器裡的 pid 1、改變的 hostname 都不影響；
 * - 持有者還活著時，不論 `instance.json` 寫了什麼（被刪掉、壞掉、記錄已經不在的 pid）都不會被搶走；
 * - 平台管理的 CLI 指令不取得守衛（D193），伺服器持有守衛時照常執行。
 */

const cleanup: string[] = []
const children: ChildProcess[] = []
let bundleDirectory: string
let childScript: string

beforeAll(async () => {
	bundleDirectory = mkdtempSync(join(tmpdir(), 'specdesk-guard-child-'))
	childScript = join(bundleDirectory, 'guard.cjs')
	await build({ entryPoints: [join(import.meta.dirname, 'support', 'instance-guard-child.ts')], bundle: true, platform: 'node', format: 'cjs', target: 'node24', outfile: childScript, logLevel: 'silent' })
})

afterAll(() => {
	rmSync(bundleDirectory, { recursive: true, force: true })
})

afterEach(async () => {
	for (const child of children.splice(0)) {
		if (child.exitCode === null && child.signalCode === null) {
			const exited = new Promise(resolve => child.once('exit', resolve))
			child.kill('SIGKILL')
			await exited
		}
	}
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function makeHome(): Promise<string> {
	const base = await makeDirectoryOutsideGit('specdesk-guard-')
	cleanup.push(base)
	return join(base, 'home')
}

function acquire(home: string): DataDirectoryGuard {
	return acquireDataDirectoryGuard({ dataDirectory: home, holder: createInstanceHolder({ dataDirectory: home }) })
}

function refusal(home: string): { code?: string; message: string } {
	try {
		acquire(home).release()
	}
	catch (error) {
		return { code: (error as { code?: string }).code, message: (error as Error).message }
	}
	throw new Error('the guard was acquired')
}

type ChildResult = Readonly<{ ok: true; holder: InstanceHolder } | { ok: false; code?: string; message: string }>

/** 在另一個程序取得守衛；成功時那個程序一直持有，直到 SIGTERM 或 SIGKILL。 */
async function holdInChild(home: string): Promise<{ child: ChildProcess; result: ChildResult }> {
	const child = spawn(process.execPath, [childScript, home], { stdio: ['ignore', 'pipe', 'pipe'] })
	children.push(child)
	const line = await new Promise<string>((resolve, reject) => {
		let output = ''
		child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
			output += chunk
			if (output.includes('\n')) resolve(output.split('\n')[0]!)
		})
		child.once('exit', code => reject(new Error(`the guard child exited (${code}) before reporting: ${output}`)))
	})
	return { child, result: JSON.parse(line) as ChildResult }
}

async function kill(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
	const exited = new Promise(resolve => child.once('exit', resolve))
	child.kill(signal)
	await exited
}

describe('the data directory guard (D191)', () => {
	it('refuses a second holder in the same process, naming the holder, and can be taken again after release', async () => {
		const home = await makeHome()
		const first = acquire(home)
		expect(readInstanceHolder(home)).toEqual(first.holder)
		const refused = refusal(home)
		expect(refused.code).toBe('instance.data_directory_held')
		expect(refused.message).toContain(home)
		expect(refused.message).toContain(first.holder.instanceId)
		expect(refused.message).toContain(`pid ${process.pid}`)
		expect(refused.message).toContain('D191')
		first.release()
		expect(first.held).toBe(false)
		expect(existsSync(join(home, INSTANCE_HOLDER_FILE))).toBe(false)
		expect(existsSync(join(home, INSTANCE_LOCK_FILE))).toBe(true)
		const second = acquire(home)
		expect(second.holder.instanceId).not.toBe(first.holder.instanceId)
		second.release()
	})

	it('refuses a second process on the same data directory, and lets it in once the first releases cleanly', async () => {
		const home = await makeHome()
		const held = await holdInChild(home)
		expect(held.result.ok).toBe(true)
		const holder = (held.result as { holder: InstanceHolder }).holder
		const second = await holdInChild(home)
		expect(second.result).toMatchObject({ ok: false, code: 'instance.data_directory_held' })
		expect((second.result as { message: string }).message).toContain(holder.instanceId)
		expect((second.result as { message: string }).message).toContain(`pid ${holder.pid}`)
		expect(refusal(home).code).toBe('instance.data_directory_held')
		await kill(held.child, 'SIGTERM')
		expect(existsSync(join(home, INSTANCE_HOLDER_FILE))).toBe(false)
		acquire(home).release()
	})

	it('lets a new instance start right after a crash: the stale lock file and instance.json do not block it', async () => {
		const home = await makeHome()
		const crashed = await holdInChild(home)
		await kill(crashed.child, 'SIGKILL')
		// 崩潰留下的檔案還在。
		expect(existsSync(join(home, INSTANCE_LOCK_FILE))).toBe(true)
		expect(readInstanceHolder(home)?.instanceId).toBe((crashed.result as { holder: InstanceHolder }).holder.instanceId)
		const next = acquire(home)
		try {
			expect(readInstanceHolder(home)?.instanceId).toBe(next.holder.instanceId)
		}
		finally { next.release() }
	})

	it.each([
		['records this live process', { pid: process.pid, hostname: hostname() }],
		['records pid 1 on another host, as a container that was recreated would', { pid: 1, hostname: 'container-1234' }],
	])('ignores a leftover instance.json that %s when nothing holds the lock', async (_label, recorded) => {
		const home = await makeHome()
		await mkdir(home, { recursive: true })
		await writeFile(join(home, INSTANCE_HOLDER_FILE), JSON.stringify({ instanceId: 'stale', startedAt: '2026-01-01T00:00:00.000Z', dataDirectory: home, ...recorded }))
		const guard = acquire(home)
		expect(readInstanceHolder(home)?.instanceId).toBe(guard.holder.instanceId)
		guard.release()
	})

	it.each([
		['deleted', async (home: string) => { await rm(join(home, INSTANCE_HOLDER_FILE)) }],
		['unreadable', async (home: string) => { await writeFile(join(home, INSTANCE_HOLDER_FILE), '{ not json') }],
		['naming a process that is gone', async (home: string) => { await writeFile(join(home, INSTANCE_HOLDER_FILE), JSON.stringify({ instanceId: 'gone', pid: 999_999, hostname: hostname(), startedAt: '2026-01-01T00:00:00.000Z', dataDirectory: home })) }],
	])('never takes over a live holder, even with instance.json %s', async (_label, tamper) => {
		const home = await makeHome()
		const held = await holdInChild(home)
		expect(held.result.ok).toBe(true)
		await tamper(home)
		const refused = refusal(home)
		expect(refused.code).toBe('instance.data_directory_held')
		const other = await holdInChild(home)
		expect(other.result).toMatchObject({ ok: false, code: 'instance.data_directory_held' })
		expect(held.child.exitCode).toBeNull()
	})

	it('does not remove another instance\'s instance.json when it releases', async () => {
		const home = await makeHome()
		const guard = acquire(home)
		const foreign = { instanceId: 'someone-else', pid: 1, hostname: 'h', startedAt: '2026-01-01T00:00:00.000Z', dataDirectory: home }
		await writeFile(join(home, INSTANCE_HOLDER_FILE), JSON.stringify(foreign))
		guard.release()
		expect(readInstanceHolder(home)).toEqual(foreign)
	})

	it('records the server origin for the CLI after the network settles', async () => {
		const home = await makeHome()
		const guard = acquire(home)
		try {
			guard.annotate({ origin: 'http://127.0.0.1:4100' })
			expect(JSON.parse(await readFile(join(home, INSTANCE_HOLDER_FILE), 'utf8'))).toMatchObject({ instanceId: guard.holder.instanceId, origin: 'http://127.0.0.1:4100' })
			expect(readdirSync(home).filter(name => name.endsWith('.tmp'))).toEqual([])
		}
		finally { guard.release() }
	})

	it('refuses a lock file that is a symbolic link, with instructions, instead of following it', async () => {
		const home = await makeHome()
		await mkdir(home, { recursive: true })
		const elsewhere = join(home, '..', 'elsewhere.lock')
		await writeFile(elsewhere, '')
		await symlink(elsewhere, join(home, INSTANCE_LOCK_FILE))
		const refused = refusal(home)
		expect(refused.code).toBe('instance.data_directory_unavailable')
		expect(refused.message).toContain('local disk')
		expect(readFileSync(elsewhere, 'utf8')).toBe('')
	})
})

describe('platform admin CLI commands (D193)', () => {
	it('run while a server holds the data directory, without taking or disturbing its guard', async () => {
		const home = await makeHome()
		const workspace = join(home, '..', 'design')
		await writeCurrentWorkspace(workspace)
		const held = await holdInChild(home)
		expect(held.result.ok).toBe(true)
		const lockBefore = readFileSync(join(home, INSTANCE_LOCK_FILE))
		const errors: string[] = []
		const status = await runAccessCommand({ argv: ['member', 'add', 'ada', '--preset', 'Owner', '--workspace', workspace], env: { SPECDESK_HOME: home }, stdout: () => undefined, stderr: line => errors.push(line) })
		expect(status, errors.join('\n')).toBe(0)
		// 守衛仍然屬於伺服器：其他人照樣被拒絕，鎖檔沒有被動過，持有者還在執行。
		expect(refusal(home).code).toBe('instance.data_directory_held')
		expect(readFileSync(join(home, INSTANCE_LOCK_FILE))).toEqual(lockBefore)
		expect(readInstanceHolder(home)?.instanceId).toBe((held.result as { holder: InstanceHolder }).holder.instanceId)
		expect(held.child.exitCode).toBeNull()
	})

	it('never import the guard itself: the CLI reads only the holder record', async () => {
		const cliDirectory = join(import.meta.dirname, '..', 'src', 'cli')
		for (const file of readdirSync(cliDirectory)) {
			const source = readFileSync(join(cliDirectory, file), 'utf8')
			const imports = [...source.matchAll(/from '([^']*instance-guard[^']*)'/gu)].map(match => match[1])
			expect(imports.every(path => path!.endsWith('/instance-guard/holder')), `${file}: ${imports.join(', ')}`).toBe(true)
		}
	})
})

/**
 * 擁有者檢查（25 §2、D215）：資料目錄和每個專案的 clone、worktree 都要屬於執行 specdesk 的使用者，否則啟動時拒絕，
 * 說明怎麼修正擁有者。一般使用者建立不了屬於別人的檔案，所以用「目前的使用者是另一個 UID」模擬擁有者不符；
 * 真的屬於其他 UID 的情況由容器映像的 smoke 涵蓋（scripts/smoke-image.mjs）。
 */
describe.skipIf(process.getuid === undefined)('the data directory owner check (D215)', () => {
	const uid = process.getuid!()
	const otherUid = uid + 1

	async function homeWithProject(): Promise<string> {
		const home = await makeHome()
		await mkdir(join(home, 'projects', 'p1', 'clone', '.git'), { recursive: true })
		await mkdir(join(home, 'projects', 'p1', 'worktrees', 'c1'), { recursive: true })
		await mkdir(join(home, 'projects', 'p2'), { recursive: true })
		return home
	}

	it('finds nothing when the data directory, the clones and the worktrees belong to the current user', async () => {
		const home = await homeWithProject()
		expect(findForeignOwnedPaths(home, uid)).toEqual([])
		acquireDataDirectoryGuard({ dataDirectory: home, holder: createInstanceHolder({ dataDirectory: home }), uid }).release()
	})

	it('lists the data directory, each clone with its .git and each worktree that another user owns', async () => {
		const home = await homeWithProject()
		const clone = join(home, 'projects', 'p1', 'clone')
		expect(findForeignOwnedPaths(home, otherUid)).toEqual([
			{ path: home, uid },
			{ path: clone, uid },
			{ path: join(clone, '.git'), uid },
			{ path: join(home, 'projects', 'p1', 'worktrees', 'c1'), uid },
		])
	})

	it('refuses to start before writing anything, naming the paths and how to give them back (exit status 2 in the server)', async () => {
		const home = await homeWithProject()
		let refused: { code?: string; message: string } | undefined
		try {
			acquireDataDirectoryGuard({ dataDirectory: home, holder: createInstanceHolder({ dataDirectory: home }), uid: otherUid }).release()
		}
		catch (error) {
			refused = { code: (error as { code?: string }).code, message: (error as Error).message }
		}
		expect(refused?.code).toBe('instance.data_directory_owner')
		expect(refused?.message).toContain(join(home, 'projects', 'p1', 'clone'))
		expect(refused?.message).toContain(`chown -R ${otherUid}`)
		expect(refused?.message).toContain('safe.directory')
		expect(existsSync(join(home, INSTANCE_LOCK_FILE))).toBe(false)
		expect(existsSync(join(home, INSTANCE_HOLDER_FILE))).toBe(false)
	})

	it('does not check a data directory that does not exist yet: the server creates it, owned by the current user', async () => {
		const home = await makeHome()
		expect(findForeignOwnedPaths(home, otherUid)).toEqual([])
		acquire(home).release()
	})

	it('skips the check where the platform has no user ids (uid null)', async () => {
		const home = await homeWithProject()
		acquireDataDirectoryGuard({ dataDirectory: home, holder: createInstanceHolder({ dataDirectory: home }), uid: null }).release()
	})

	it.skipIf(uid === 0)('tells root to run as the owner instead, and never suggests giving the data directory to root', async () => {
		const home = await homeWithProject()
		const found = findForeignOwnedPaths(home, 0)
		expect(found.length).toBeGreaterThan(0)
		const message = describeForeignOwnedPaths(home, 0, 0, found)
		expect(message).toContain('must not run as root')
		expect(message).toContain(`uid ${uid}`)
		expect(message).toContain(`chown -R 10001:10001 ${home}`)
		expect(message).not.toMatch(/chown -R 0\b/u)
	})

	it('lists at most ten paths and counts the rest', async () => {
		const home = await makeHome()
		for (let index = 0; index < 12; index += 1) await mkdir(join(home, 'projects', `p${String(index).padStart(2, '0')}`, 'clone'), { recursive: true })
		const found = findForeignOwnedPaths(home, otherUid)
		expect(found).toHaveLength(13)
		expect(describeForeignOwnedPaths(home, otherUid, undefined, found)).toContain('and 3 more')
	})
})
