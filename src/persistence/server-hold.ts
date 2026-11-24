import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, rmSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import { hostname } from 'node:os'

import { isRecord } from '../domain/validation'
import { currentBootId, isFromEarlierBoot } from './boot-staleness'
import { resolveWorkspacePath, type WorkspaceLayout } from './paths'

/**
 * A live specdesk server's claim on its selected Workspace. It is local runtime state (never a
 * canonical file, never exported) that lets operator commands such as `specdesk artifacts gc` refuse
 * to run underneath a running server. Its path is the layout's `serverHoldPath`.
 */
export type ServerHold = Readonly<{
	pid: number
	hostname: string
	startedAt: string
	token: string
	/** The host's boot session identifier when the server started, where the host has one. */
	bootId?: string
	/** The server's internal loopback origin, so host commands can name the server's port (`specdesk invite create`). */
	origin?: string
}>

export type AcquiredServerHold = Readonly<{
	hold: ServerHold
	release(): Promise<void>
	/** Synchronous best-effort release for process `exit` handlers. */
	releaseSync(): void
}>

/**
 * Records the current process as the server holding `root`, at the path of `options.layout` (the
 * selected Workspace's layout; a caller that holds a persistence passes `persistence.layout`).
 * Returns undefined when the Workspace is not initialized: the runtime files sit beside the
 * manifest, which must be a regular file.
 */
export async function acquireServerHold(root: string, options: Readonly<{ origin?: string; layout: WorkspaceLayout }>): Promise<AcquiredServerHold | undefined> {
	const layout = options.layout
	try {
		const stat = await fs.lstat(resolveWorkspacePath(root, layout.manifestPath))
		if (stat.isSymbolicLink() || !stat.isFile()) return undefined
	}
	catch (error) {
		if (isNotFound(error)) return undefined
		throw error
	}
	const bootId = await currentBootId()
	const hold: ServerHold = { pid: process.pid, hostname: hostname(), startedAt: new Date().toISOString(), token: randomUUID(), ...(bootId ? { bootId } : {}), ...(options.origin ? { origin: options.origin } : {}) }
	const target = resolveWorkspacePath(root, layout.serverHoldPath)
	const temporary = resolveWorkspacePath(root, layout.metadataFilePath(`.server-hold-${hold.token}.tmp`))
	await fs.writeFile(temporary, `${JSON.stringify(hold)}\n`, { encoding: 'utf8', flag: 'wx' })
	await fs.rename(temporary, target)
	const ownsHold = (bytes: string): boolean => {
		try {
			const parsed = JSON.parse(bytes) as unknown
			return isRecord(parsed) && parsed.token === hold.token
		}
		catch { return false }
	}
	return {
		hold,
		async release() {
			try {
				if (ownsHold(await fs.readFile(target, 'utf8'))) await fs.rm(target, { force: true })
			}
			catch (error) { if (!isNotFound(error)) throw error }
		},
		releaseSync() {
			try {
				if (lstatSync(target).isFile() && ownsHold(readFileSync(target, 'utf8'))) rmSync(target, { force: true })
			}
			catch { /* best effort during process exit */ }
		},
	}
}

/**
 * Returns the hold of a server that is still running, or undefined when the Workspace is not held.
 * A hold of this host whose process no longer exists, or that is from an earlier boot of this host
 * (see `boot-staleness.ts`), is stale and ignored. A hold recorded by another host cannot be checked and is
 * treated as active.
 */
export async function readActiveServerHold(root: string, layout: WorkspaceLayout): Promise<ServerHold | undefined> {
	let text: string
	let writtenAt: Readonly<{ mtimeMs: number }>
	try {
		const handle = await fs.open(resolveWorkspacePath(root, layout.serverHoldPath), 'r')
		try {
			writtenAt = await handle.stat()
			text = await handle.readFile('utf8')
		}
		finally { await handle.close() }
	}
	catch (error) {
		if (isNotFound(error)) return undefined
		throw error
	}
	let parsed: unknown
	try { parsed = JSON.parse(text) }
	catch { return undefined }
	if (!isRecord(parsed) || typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid < 1
		|| typeof parsed.hostname !== 'string' || typeof parsed.startedAt !== 'string' || typeof parsed.token !== 'string')
		return undefined
	const hold: ServerHold = {
		pid: parsed.pid,
		hostname: parsed.hostname,
		startedAt: parsed.startedAt,
		token: parsed.token,
		...(typeof parsed.bootId === 'string' ? { bootId: parsed.bootId } : {}),
		...(typeof parsed.origin === 'string' ? { origin: parsed.origin } : {}),
	}
	if (hold.hostname !== hostname()) return hold
	// No server from an earlier boot of this host still runs, whatever pid its hold records.
	if (isFromEarlierBoot(parsed, writtenAt, await currentBootId())) return undefined
	return isProcessAlive(hold.pid) ? hold : undefined
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	}
	catch (error) {
		return (error as NodeJS.ErrnoException)?.code === 'EPERM'
	}
}

function isNotFound(error: unknown): boolean {
	return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
}
