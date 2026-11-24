import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import * as fs from 'node:fs/promises'
import { hostname } from 'node:os'
import { basename, dirname, resolve } from 'node:path'

import type { ResourceRevision, RevisionedResourceRead, RevisionConflict } from '../application/dto/revisions'
import type { MutableResourceRepository } from '../application/ports/resources'
import { ACCESS_PRESETS_RESOURCE_KIND, validateAccessPresetsFile, type AccessPresetsFile } from '../domain/access-presets/schema'
import { isFullUuid, isJsonValue, isRecord, type Diagnostic } from '../domain/validation'
import { validateWorkspaceManifest, type WorkspaceManifest } from '../domain/workspace/schema'
import { currentBootId, isFromEarlierBoot, recordedOnAnotherHost } from './boot-staleness'
import { PersistenceError } from './errors'
import { readJudgedLock, removeJudgedLock, sweepLockLeftoversOccasionally, type JudgedLock } from './stale-lock'
import {
	resolveWorkspacePath,
	classifyCanonicalResourcePath,
	V5_LAYOUT,
	type WorkspaceLayout,
} from './paths'
import {
	defineWorkspaceSchemaPolicy,
	inspectWorkspaceManifest,
	workspaceRefusalMessage,
	type WorkspaceInspection,
	type WorkspaceSchemaPolicy,
} from './schema-policy'
import { diagnostics } from '../logging/diagnostics'

export type PersistenceFaultPoint =
	| 'file.before_rename'
	| 'file.after_rename'
	| 'file.before_remove'
	| 'file.after_remove'
	| 'transaction.before_apply'
	| 'transaction.after_apply'

/**
 * 多檔交易的名稱，只用在錯誤訊息和 fault hook。原本的 `asset`、`decision-promotion` 交易隨 Asset 和
 * Review 領域移出版控（D188），交易日誌的機制保留給之後的儲存引擎。
 */
export type TransactionOperation = string

export type PersistenceFaultHook = (point: PersistenceFaultPoint, details: Readonly<{ path?: string; index?: number; operation?: TransactionOperation }>) => void | Promise<void>

export type FileNativePersistenceOptions = Readonly<{
	root: string
	schemaPolicy: WorkspaceSchemaPolicy
	fault?: PersistenceFaultHook
	lockWaitMilliseconds?: number
	/** The Workspace layout; omitted, it is {@link V5_LAYOUT}, the only one. */
	layout?: WorkspaceLayout
}>

/**
 * One canonical resource a committed write changed, as the change-event stream reports it (Clause
 * 01a114ec-e839-7b11-957c-41c88b692e12): its kind and key, and its revision after the commit, or
 * `null` when the commit removed it. It carries no content.
 */
export type CommittedResourceChange = Readonly<{ kind: string; key: string; revision: ResourceRevision | null }>

/**
 * Called once after every committed canonical write, from every transport alike (Rule
 * 01a11485-f3bb-760b-9132-0e8c2f6bbf43), with the resources it changed, Review threads included.
 * It runs synchronously while the exclusive lock is still held, so it must only hand the changes
 * on (it must not read through this instance); a listener that throws is logged and never fails
 * the write.
 */
export type CanonicalCommitListener = (changes: readonly CommittedResourceChange[]) => void

export type InspectedResource<Resource> = Readonly<{
	resource: Resource
	revision: ResourceRevision
	diagnostics: readonly Diagnostic[]
}>

export type WorkspaceReadInspection = Readonly<{
	resource?: WorkspaceManifest
	revision?: ResourceRevision
	inspection: WorkspaceInspection
	diagnostics: readonly Diagnostic[]
}>

type FileChange = Readonly<{ path: string; bytes?: Uint8Array }>

/** Reads available to a delete guard while the exclusive persistence lock is held. */
export type DeleteGuardContext = Readonly<{
	/** Parsed JSON of another canonical file, or undefined when it does not exist. */
	readJsonUnlocked(relativePath: string): Promise<unknown>
}>

export type DeleteIfRevisionResult<Refusal> =
	| Readonly<{ status: 'deleted' }>
	| Readonly<{ status: 'not_found' }>
	| Readonly<{ status: 'conflict'; currentRevision: ResourceRevision }>
	| Readonly<{ status: 'refused'; refusal: Refusal }>
type JournalEntry = Readonly<{ path: string; existed: boolean }>
/** A pending multi-file write, as recovery reads it back. */
type TransactionJournal = Readonly<{ changes: readonly JournalEntry[] }>

/**
 * The bytes of `journal.json`: `{ layout, entries }`. A journal in any other format, such as the
 * `{ changes }` of the removed old layout, is refused at recovery and kept. The file keeps its name:
 * a transaction directory without `journal.json` is discarded as never started.
 */
function encodeTransactionJournal(layout: WorkspaceLayout, entries: readonly JournalEntry[]): Buffer {
	return Buffer.from(JSON.stringify({ layout: layout.id, entries }), 'utf8')
}
type JsonValidator = (resource: unknown, filename: string) => readonly Diagnostic[]

const MAX_LOCK_WAIT_MS = 15_000
/**
 * Upper bound on how long one shared read batch keeps admitting new readers in this process. After
 * it, new readers queue until the batch drains, so the cross-process persistence lock is released
 * now and then and another specdesk process waiting on it gets a turn.
 */
const MAX_SHARED_BATCH_MS = 1_000
/** 版本化目錄掃描的最大深度（以路徑段數計）。 */
const VERSIONED_SCAN_MAX_SEGMENTS = 3

/** File-native persistence implementation. The schema policy is deliberately injected. */
export class FileNativePersistence {
	readonly root: string
	/** Where this Workspace keeps its manifest, runtime files and versioned files. */
	readonly layout: WorkspaceLayout
	readonly schemaPolicy: WorkspaceSchemaPolicy
	readonly workspace: WorkspaceFileRepository
	/** The Access presets file. */
	readonly accessPresets: AccessPresetsFileRepository
	private readonly fault?: PersistenceFaultHook
	private readonly lockWaitMilliseconds: number
	/** In-process admission: readers share one hold of the cross-process lock; writers are exclusive. */
	private readonly gate = new ProcessLockGate()
	/** The current shared read hold of the cross-process lock, if any reader is inside it. */
	private sharedHold?: SharedLockHold
	/** Settles once the previous shared hold has released the cross-process lock. */
	private sharedReleasing: Promise<void> = Promise.resolve()

	constructor(options: FileNativePersistenceOptions) {
		this.root = resolve(options.root)
		this.schemaPolicy = defineWorkspaceSchemaPolicy(options.schemaPolicy)
		this.layout = options.layout ?? V5_LAYOUT
		this.fault = options.fault
		this.lockWaitMilliseconds = options.lockWaitMilliseconds ?? MAX_LOCK_WAIT_MS
		this.workspace = new WorkspaceFileRepository(this)
		this.accessPresets = new AccessPresetsFileRepository(this)
		commitListeners.set(this, new Set())
	}

	/** Adds a listener for committed canonical writes; returns its removal. */
	onCanonicalCommit(listener: CanonicalCommitListener): () => void {
		const listeners = commitListenersOf(this)
		listeners.add(listener)
		return () => { listeners.delete(listener) }
	}

	/** Reports policy state without changing the Workspace or its authored files. */
	async inspectWorkspace(): Promise<WorkspaceReadInspection> {
		return this.withReadLock(async () => this.inspectWorkspaceUnlocked())
	}

	/**
	 * Exclusive access for mutations: locking serializes CAS across repository instances and
	 * processes. Waiting longer than the lock wait budget throws `persistence.lock_busy`.
	 */
	async withLock<Result>(operation: () => Promise<Result>): Promise<Result> {
		// Read before the wait budget starts: the first read of a process may take a moment.
		const bootId = await currentBootId()
		const deadline = Date.now() + this.lockWaitMilliseconds
		const leave = await this.gate.enter('exclusive', deadline)
		try {
			const release = await this.acquireLock(deadline, bootId)
			try {
				await this.recoverPendingTransactionsUnlocked()
				return await operation()
			}
			finally {
				await release()
			}
		}
		finally {
			leave()
		}
	}

	/**
	 * Shared access for read-only operations. Reads still hold the cross-process lock, so they never
	 * observe a multi-file transaction half applied and
	 * pending transactions are recovered before anything is read. Concurrent readers in this process
	 * share one acquisition of that lock instead of queueing on it one by one; a waiting writer stops
	 * new readers from joining, so writes are not starved. The operation must not write.
	 */
	async withReadLock<Result>(operation: () => Promise<Result>): Promise<Result> {
		// Read before the wait budget starts: the first read of a process may take a moment.
		const bootId = await currentBootId()
		const deadline = Date.now() + this.lockWaitMilliseconds
		const leave = await this.gate.enter('shared', deadline)
		let hold: SharedLockHold | undefined
		try {
			hold = await this.joinSharedHold(deadline, bootId)
			return await operation()
		}
		finally {
			try {
				if (hold) await this.leaveSharedHold(hold)
			}
			finally {
				leave()
			}
		}
	}

	private async joinSharedHold(deadline: number, bootId: string | undefined): Promise<SharedLockHold> {
		let hold = this.sharedHold
		if (!hold) {
			const previousRelease = this.sharedReleasing
			const created: SharedLockHold = {
				holders: 0,
				ready: (async () => {
					await previousRelease
					const release = await this.acquireLock(deadline, bootId)
					try {
						await this.recoverPendingTransactionsUnlocked()
					}
					catch (error) {
						await release()
						throw error
					}
					return release
				})(),
			}
			// A failed acquisition is reported to every joined reader, never left unhandled.
			created.ready.catch(() => undefined)
			this.sharedHold = created
			hold = created
		}
		hold.holders += 1
		try {
			await hold.ready
			return hold
		}
		catch (error) {
			hold.holders -= 1
			if (this.sharedHold === hold) this.sharedHold = undefined
			throw error
		}
	}

	private async leaveSharedHold(hold: SharedLockHold): Promise<void> {
		hold.holders -= 1
		if (hold.holders > 0) return
		if (this.sharedHold === hold) this.sharedHold = undefined
		const releasing = (async () => {
			const release = await hold.ready
			await release()
		})()
		this.sharedReleasing = releasing.catch(() => undefined)
		await releasing
	}

	/** Refuses a mutation unless the Workspace is at the current schema. */
	async assertWritableUnlocked(): Promise<void> {
		const inspection = (await this.inspectWorkspaceUnlocked()).inspection
		if (inspection.state === 'current')
			return
		if (inspection.state === 'missing_manifest')
			throw new PersistenceError('workspace.manifest_missing', 'Create a current-policy Workspace manifest before mutating Workspace resources.', { diagnostics: inspection.diagnostics })
		// Clause 01a14928-275b-74d5-ad43-c82932e39cb3: another version is named with the current one.
		throw new PersistenceError('workspace.schema_unsupported', workspaceRefusalMessage(inspection, 'Normal canonical mutations are blocked for an unsupported Workspace schema.'), { diagnostics: inspection.diagnostics })
	}

	async inspectWorkspaceUnlocked(): Promise<WorkspaceReadInspection> {
		const relativePath = this.layout.manifestPath
		let bytes: Buffer
		try {
			bytes = await this.readBytesUnlocked(relativePath)
		}
		catch (error) {
			if (isNotFound(error)) {
				const inspection: WorkspaceInspection = {
					state: 'missing_manifest',
					targetVersion: this.schemaPolicy.currentVersion,
					diagnostics: [{ code: 'workspace.manifest_missing', path: `/${relativePath}`, message: `Workspace manifest ${relativePath} does not exist.` }],
				}
				return { inspection, diagnostics: inspection.diagnostics }
			}
			throw error
		}
		const resource = parseJsonBytes(bytes, relativePath)
		const inspection = inspectWorkspaceManifest(resource, this.schemaPolicy)
		const validationDiagnostics = validateWorkspaceManifest(resource).diagnostics
		const extraDiagnostics = inspection.state === 'unsupported'
			? inspection.diagnostics.filter(item => !validationDiagnostics.some(existing => existing.code === item.code && existing.path === item.path))
			: []
		const diagnostics = [...validationDiagnostics, ...extraDiagnostics]
		return { resource: resource as WorkspaceManifest, revision: revisionForBytes(bytes), inspection, diagnostics }
	}

	/**
	 * The schemaVersion canonical files are decoded under: the selected manifest's integer version,
	 * or the policy currentVersion when the manifest is missing or has no usable version.
	 */
	async readDecodeSchemaVersionUnlocked(): Promise<number> {
		const bytes = await this.readOptionalBytesUnlocked(this.layout.manifestPath)
		if (!bytes) return this.schemaPolicy.currentVersion
		try {
			const manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown
			const version = isRecord(manifest) ? manifest.schemaVersion : undefined
			return typeof version === 'number' && Number.isInteger(version) && version >= 1 ? version : this.schemaPolicy.currentVersion
		}
		catch {
			return this.schemaPolicy.currentVersion
		}
	}

	async readBytesUnlocked(relativePath: string): Promise<Buffer> {
		const absolutePath = resolveWorkspacePath(this.root, relativePath)
		await assertSafePath(this.root, relativePath, false)
		return await fs.readFile(absolutePath)
	}

	async readOptionalBytesUnlocked(relativePath: string): Promise<Buffer | undefined> {
		try {
			return await this.readBytesUnlocked(relativePath)
		}
		catch (error) {
			if (isNotFound(error))
				return undefined
			throw error
		}
	}

	/**
	 * The entries of a Workspace directory, or `undefined` when it does not exist. The directory
	 * and every ancestor must be real directories, never symbolic links.
	 */
	async listDirectoryUnlocked(relativeDirectory: string): Promise<import('node:fs').Dirent[] | undefined> {
		const absolute = resolveWorkspacePath(this.root, relativeDirectory)
		await assertSafePath(this.root, `${relativeDirectory}/.placeholder`, true)
		try {
			return await fs.readdir(absolute, { withFileTypes: true })
		}
		catch (error) {
			if (isNotFound(error)) return undefined
			throw error
		}
	}

	serializeJson(resource: unknown, relativePath: string): Buffer {
		if (!isJsonValue(resource))
			throw new PersistenceError('persistence.invalid_resource', `Resource for ${relativePath} is not a JSON-compatible value.`)
		return Buffer.from(`${stableStringify(resource)}\n`, 'utf8')
	}

	async atomicWriteUnlocked(relativePath: string, bytes: Uint8Array, oldBytes?: Uint8Array): Promise<void> {
		const absolutePath = resolveWorkspacePath(this.root, relativePath)
		const parentRelative = dirname(relativePath).split('\\').join('/')
		await ensureSafeDirectory(this.root, parentRelative)
		const temporaryPath = resolveWorkspacePath(this.root, `${parentRelative === '.' ? '' : `${parentRelative}/`}.${basename(relativePath)}.specdesk-${randomUUID()}.tmp`)
		let renamed = false
		try {
			await writeSyncedFile(temporaryPath, bytes, true)
			await this.hitFault('file.before_rename', { path: relativePath })
			await fs.rename(temporaryPath, absolutePath)
			renamed = true
			await this.hitFault('file.after_rename', { path: relativePath })
			await syncDirectory(dirname(absolutePath))
		}
		catch (cause) {
			await fs.rm(temporaryPath, { force: true }).catch(() => undefined)
			if (renamed) {
				try {
					if (oldBytes)
						await atomicWriteWithoutFault(this.root, relativePath, oldBytes)
					else
						await fs.rm(absolutePath, { force: true })
				}
				catch (rollbackCause) {
					throw new PersistenceError('persistence.recovery_failed', `Failed to restore ${relativePath} after an interrupted atomic write.`, { cause: new AggregateError([cause, rollbackCause]) })
				}
			}
			throw new PersistenceError('persistence.write_failed', `Atomic write failed for ${relativePath}; prior canonical bytes were restored.`, { cause })
		}
	}

	/** Stages, flushes, and renames a new canonical single-file resource into place. */
	async atomicCreateUnlocked(relativePath: string, bytes: Uint8Array): Promise<boolean> {
		const absolutePath = resolveWorkspacePath(this.root, relativePath)
		const parentRelative = dirname(relativePath).split('\\').join('/')
		await ensureSafeDirectory(this.root, parentRelative)
		if (await fileExists(absolutePath)) return false
		const temporaryPath = resolveWorkspacePath(this.root, `${parentRelative === '.' ? '' : `${parentRelative}/`}.${basename(relativePath)}.specdesk-${randomUUID()}.tmp`)
		let linked = false
		try {
			await writeSyncedFile(temporaryPath, bytes, true)
			await this.hitFault('file.before_rename', { path: relativePath })
			try { await fs.link(temporaryPath, absolutePath) }
			catch (error) {
				if (isAlreadyExists(error)) return false
				throw error
			}
			linked = true
			await this.hitFault('file.after_rename', { path: relativePath })
			await syncDirectory(dirname(absolutePath))
			return true
		}
		catch (cause) {
			if (linked) {
				try {
					await fs.rm(absolutePath, { force: true })
					await syncDirectory(dirname(absolutePath))
				}
				catch (rollbackCause) {
					throw new PersistenceError('persistence.recovery_failed', `Failed to remove ${relativePath} after an interrupted atomic create.`, { cause: new AggregateError([cause, rollbackCause]) })
				}
			}
			throw new PersistenceError('persistence.write_failed', `Atomic create failed for ${relativePath}; no partial canonical file was retained.`, { cause })
		}
		finally {
			await fs.rm(temporaryPath, { force: true }).catch(() => undefined)
		}
	}

	/** Removes one canonical file with a single atomic unlink, then fsyncs its directory. */
	async removeUnlocked(relativePath: string): Promise<void> {
		const absolutePath = resolveWorkspacePath(this.root, relativePath)
		await assertSafePath(this.root, relativePath, false)
		await this.hitFault('file.before_remove', { path: relativePath })
		try {
			await fs.unlink(absolutePath)
		}
		catch (cause) {
			throw new PersistenceError('persistence.write_failed', `Removing ${relativePath} failed; the canonical file was left in place.`, { cause })
		}
		await this.hitFault('file.after_remove', { path: relativePath })
		await syncDirectory(dirname(absolutePath))
	}

	async applyFileTransaction(changes: readonly FileChange[], operation: TransactionOperation): Promise<void> {
		const ordered = [...changes].sort((left, right) => left.path.localeCompare(right.path))
		if (new Set(ordered.map(change => change.path)).size !== ordered.length)
			throw new PersistenceError('persistence.path_rejected', 'A file transaction contains duplicate paths.')
		for (const change of ordered) {
			assertTransactionalPath(this.layout, change.path)
		}
		const transactionId = randomUUID()
		const transactionRelative = `${this.layout.transactionsDir}/${transactionId}`
		const transactionAbsolute = resolveWorkspacePath(this.root, transactionRelative)
		await ensureSafeDirectory(this.root, this.layout.transactionsDir)
		await fs.mkdir(transactionAbsolute)
		await syncDirectory(dirname(transactionAbsolute))
		const records: { path: string; existed: boolean }[] = []
		let journalWritten = false
		let applied = false
		try {
			for (const change of ordered) {
				const prior = await this.readOptionalBytesUnlocked(change.path)
				records.push({ path: change.path, existed: prior !== undefined })
				if (change.bytes !== undefined) {
					const staged = resolveWorkspacePath(this.root, `${transactionRelative}/staged/${change.path}`)
					await writeSyncedFile(staged, change.bytes, true)
				}
				if (prior !== undefined) {
					const backup = resolveWorkspacePath(this.root, `${transactionRelative}/backup/${change.path}`)
					await writeSyncedFile(backup, prior, true)
				}
			}
			await writeSyncedFile(resolveWorkspacePath(this.root, `${transactionRelative}/journal.json`), encodeTransactionJournal(this.layout, records), true)
			journalWritten = true
			await syncDirectory(transactionAbsolute)
			for (let index = 0; index < ordered.length; index++) {
				const change = ordered[index]!
				await this.hitFault('transaction.before_apply', { path: change.path, index, operation })
				const target = resolveWorkspacePath(this.root, change.path)
				if (change.bytes === undefined)
					await fs.rm(target, { force: true })
				else {
					const staged = resolveWorkspacePath(this.root, `${transactionRelative}/staged/${change.path}`)
					await ensureSafeDirectory(this.root, dirname(change.path).split('\\').join('/'))
					await fs.rename(staged, target)
				}
				await syncDirectory(dirname(target))
				applied = true
				await this.hitFault('transaction.after_apply', { path: change.path, index, operation })
			}
			await writeSyncedFile(resolveWorkspacePath(this.root, `${transactionRelative}/COMMITTED`), Buffer.from('committed', 'utf8'), true)
			await syncDirectory(transactionAbsolute)
		}
		catch (cause) {
			if (journalWritten) {
				try {
					if (await fileExists(resolveWorkspacePath(this.root, `${transactionRelative}/COMMITTED`))) {
						await this.cleanupTransaction(transactionRelative)
						return
					}
					await this.rollbackTransaction(transactionRelative, { changes: records })
					await this.cleanupTransaction(transactionRelative)
				}
				catch (rollbackCause) {
					throw new PersistenceError('persistence.recovery_failed', 'A canonical multi-file write failed and rollback remains pending for recovery.', { cause: new AggregateError([cause, rollbackCause]) })
				}
			}
			else {
				await fs.rm(transactionAbsolute, { recursive: true, force: true }).catch(() => undefined)
			}
			if (cause instanceof PersistenceError)
				throw cause
			const label = applied ? 'failed during apply and the original canonical files were restored' : 'failed before canonical apply began'
			throw new PersistenceError('persistence.write_failed', `Atomic ${operation} transaction ${label}.`, { cause })
		}
		await this.cleanupTransaction(transactionRelative).catch(() => undefined)
	}

	async hitFault(point: PersistenceFaultPoint, details: Readonly<{ path?: string; index?: number; operation?: TransactionOperation }>): Promise<void> {
		await this.fault?.(point, details)
	}

	async scanCanonicalSnapshotUnlocked(): Promise<Map<string, Uint8Array>> {
		const snapshot = new Map<string, Uint8Array>()
		// The manifest and the Access presets file.
		for (const path of this.layout.canonicalFiles) {
			const bytes = await this.readOptionalBytesUnlocked(path)
			if (bytes)
				snapshot.set(path, Uint8Array.from(bytes))
		}
		return snapshot
	}

	/**
	 * The versioned files (Clause 01a11a5e-1eba-78ae-a204-52e286a95ddb) and their current bytes, keyed
	 * by Workspace-relative path in code unit order. Unlike the canonical scan it tolerates files the
	 * layout does not classify: they are not versioned, so they are left
	 * out instead of refused. Symbolic links are never followed: a linked versioned directory is
	 * refused, and a linked entry inside one is skipped. The caller holds the persistence lock.
	 */
	async scanVersionedSnapshotUnlocked(): Promise<Map<string, Uint8Array>> {
		const snapshot = new Map<string, Uint8Array>()
		for (const root of this.layout.versionedRoots) {
			if (root.endsWith('/')) {
				await this.scanVersionedDirectoryUnlocked(root.slice(0, -1), snapshot)
				continue
			}
			const bytes = await this.readOptionalBytesUnlocked(root)
			if (bytes && this.layout.classifyVersionedPath(root)) snapshot.set(root, Uint8Array.from(bytes))
		}
		return new Map([...snapshot].sort(([left], [right]) => compareCodeUnits(left, right)))
	}

	private async scanVersionedDirectoryUnlocked(directory: string, snapshot: Map<string, Uint8Array>): Promise<void> {
		const absoluteDirectory = resolveWorkspacePath(this.root, directory)
		await assertSafePath(this.root, `${directory}/.placeholder`, true)
		let entries: import('node:fs').Dirent[]
		try {
			entries = await fs.readdir(absoluteDirectory, { withFileTypes: true })
		}
		catch (error) {
			if (isNotFound(error)) return
			throw error
		}
		if (await isSymlink(absoluteDirectory))
			throw pathRejected(`Versioned directory ${directory} is a symbolic link.`)
		for (const entry of entries) {
			const relativePath = `${directory}/${entry.name}`
			if (entry.isDirectory()) {
				if (relativePath.split('/').length < VERSIONED_SCAN_MAX_SEGMENTS)
					await this.scanVersionedDirectoryUnlocked(relativePath, snapshot)
				continue
			}
			if (!entry.isFile() || !this.layout.classifyVersionedPath(relativePath)) continue
			snapshot.set(relativePath, Uint8Array.from(await this.readBytesUnlocked(relativePath)))
		}
	}

	private async recoverPendingTransactionsUnlocked(): Promise<void> {
		const transactionsPath = resolveWorkspacePath(this.root, this.layout.transactionsDir)
		let entries: import('node:fs').Dirent[]
		await assertSafePath(this.root, `${this.layout.transactionsDir}/.placeholder`, true)
		try {
			entries = await fs.readdir(transactionsPath, { withFileTypes: true })
		}
		catch (error) {
			if (isNotFound(error)) return
			throw error
		}
		if (await isSymlink(transactionsPath))
			throw new PersistenceError('persistence.recovery_failed', 'Persistence transaction directory is a symbolic link.')
		for (const entry of entries) {
			if (entry.isDirectory() && entry.name.startsWith('.cleanup-') && isFullUuid(entry.name.slice('.cleanup-'.length))) {
				await fs.rm(resolveWorkspacePath(this.root, `${this.layout.transactionsDir}/${entry.name}`), { recursive: true, force: true })
				continue
			}
			if (!entry.isDirectory() || !isFullUuid(entry.name))
				throw new PersistenceError('persistence.recovery_failed', `Unrecognized persistence transaction entry ${entry.name}.`)
			const transactionRelative = `${this.layout.transactionsDir}/${entry.name}`
			const transactionAbsolute = resolveWorkspacePath(this.root, transactionRelative)
			const journalPath = resolveWorkspacePath(this.root, `${transactionRelative}/journal.json`)
			await assertSafePath(this.root, `${transactionRelative}/journal.json`, false).catch(error => {
				if (!isNotFound(error)) throw error
			})
			if (!await fileExists(journalPath)) {
				await fs.rm(transactionAbsolute, { recursive: true, force: true })
				continue
			}
			// A journal not written for this layout (another layout, or the removed old layout's `{ changes }`
			// format, which names none) belongs to other files: keep it and stop.
			const recordedLayout = await readJournalLayout(journalPath)
			if (recordedLayout !== undefined && recordedLayout !== this.layout.id)
				throw new PersistenceError('persistence.recovery_failed', `Pending transaction ${entry.name} was not written for the ${this.layout.id} Workspace layout this root was opened with (${recordedLayout === null ? 'it names no layout' : `it names the ${recordedLayout} layout`}); it was kept, and canonical reads and writes are blocked.`)
			const committedPath = resolveWorkspacePath(this.root, `${transactionRelative}/COMMITTED`)
			await assertSafePath(this.root, `${transactionRelative}/COMMITTED`, false).catch(error => {
				if (!isNotFound(error)) throw error
			})
			if (await fileExists(committedPath)) {
				await fs.rm(transactionAbsolute, { recursive: true, force: true })
				continue
			}
			try {
				const journalValue = JSON.parse(await fs.readFile(journalPath, 'utf8')) as unknown
				const journal = validateTransactionJournal(journalValue, this.layout)
				await this.rollbackTransaction(transactionRelative, journal)
				await fs.rm(transactionAbsolute, { recursive: true, force: true })
			}
			catch (cause) {
				throw new PersistenceError('persistence.recovery_failed', `Could not safely recover pending transaction ${entry.name}; canonical reads and writes are blocked.`, { cause })
			}
		}
	}

	private async rollbackTransaction(transactionRelative: string, journal: TransactionJournal): Promise<void> {
		for (const change of [...journal.changes].reverse()) {
			const target = resolveWorkspacePath(this.root, change.path)
			if (!change.existed) {
				await fs.rm(target, { force: true })
				await syncDirectory(dirname(target))
				continue
			}
			const backup = resolveWorkspacePath(this.root, `${transactionRelative}/backup/${change.path}`)
			let backupBytes: Buffer
			try {
				backupBytes = await fs.readFile(backup)
			}
			catch (cause) {
				throw new Error(`Transaction backup for ${change.path} is missing or unreadable.`, { cause })
			}
			await atomicWriteWithoutFault(this.root, change.path, backupBytes)
		}
	}

	private async cleanupTransaction(transactionRelative: string): Promise<void> {
		const transactionId = transactionRelative.split('/').at(-1)
		if (!transactionId || !isFullUuid(transactionId))
			throw new PersistenceError('persistence.path_rejected', 'Cannot clean a transaction without its internal UUID identity.')
		const tombstoneRelative = `${this.layout.transactionsDir}/.cleanup-${transactionId}`
		const transactionAbsolute = resolveWorkspacePath(this.root, transactionRelative)
		const tombstoneAbsolute = resolveWorkspacePath(this.root, tombstoneRelative)
		try { await fs.rename(transactionAbsolute, tombstoneAbsolute) }
		catch (error) {
			if (!isNotFound(error)) throw error
			return
		}
		await syncDirectory(resolveWorkspacePath(this.root, this.layout.transactionsDir))
		await fs.rm(tombstoneAbsolute, { recursive: true, force: true })
	}

	/**
	 * Takes the cross-process persistence lock: the owner record `{ pid, hostname, token, bootId? }`
	 * (`bootId` where this process has the host's boot session identifier) is written to a unique
	 * candidate file and published with an atomic `link` to the lock path, which fails while another
	 * owner holds it; the returned release removes the lock only while it still names this token.
	 *
	 * The lock is a mutual-exclusion marker, not data, so nothing about it is fsynced (issue #321;
	 * owner ruling 2026-10-23, https://github.com/DevilTea/uiux/discussions/241#discussioncomment-19145490).
	 * A lock lost in a crash is released, which is right because its owner died in the crash. A lock
	 * file that does survive a crash, complete, empty or partial, is from an earlier boot, and
	 * `removeStaleLock` clears it whatever pid it records (see `boot-staleness.ts`). Canonical
	 * writes and transactions keep all their fsyncs.
	 *
	 * The trade-off of the unsynced bytes: after a power loss the lock can survive empty, with no
	 * boot identifier to compare. It is then judged by its modification time, and if the clock is
	 * behind at boot (a lagging real-time clock) that time does not lie before the computed boot, so
	 * the lock is refused as unreadable (`persistence.lock_busy`) until the clock is corrected and it
	 * falls before the boot time, or someone removes it.
	 */
	private async acquireLock(deadline: number, bootId: string | undefined): Promise<() => Promise<void>> {
		await ensureSafeDirectory(this.root, this.layout.metadataDir)
		const lockAbsolute = resolveWorkspacePath(this.root, this.layout.lockPath)
		const token = randomUUID()
		const record = Buffer.from(JSON.stringify({ pid: process.pid, hostname: hostname(), token, ...(bootId ? { bootId } : {}) }), 'utf8')
		let retriedPastDeadline = false
		while (true) {
			const candidateRelative = this.layout.metadataFilePath(`.persistence-lock-${token}-${randomUUID()}.tmp`)
			const candidateAbsolute = resolveWorkspacePath(this.root, candidateRelative)
			let published = false
			try {
				await writeLockCandidate(candidateAbsolute, record)
				try {
					await fs.link(candidateAbsolute, lockAbsolute)
					published = true
				}
				catch (error) {
					if (!isAlreadyExists(error)) throw error
					await fs.rm(candidateAbsolute, { force: true }).catch(() => undefined)
					if (await this.removeStaleLock(lockAbsolute, bootId)) {
						// Try again at once after a stale lock went, but past the deadline only once, so a
						// lock that keeps being replaced or re-judged cannot hold this loop forever.
						if (Date.now() < deadline) continue
						if (!retriedPastDeadline) {
							retriedPastDeadline = true
							continue
						}
					}
					if (Date.now() >= deadline)
						throw lockBusyError()
					await delay(10)
					continue
				}
				await fs.rm(candidateAbsolute, { force: true }).catch(() => undefined)
				await sweepLockLeftoversOccasionally({
					directory: dirname(lockAbsolute),
					lockName: basename(lockAbsolute),
					prefix: '.persistence-lock-',
					bootId,
				})
				return async () => {
					let owner: { token?: unknown }
					try {
						const stat = await fs.lstat(lockAbsolute)
						if (!stat.isFile() || stat.isSymbolicLink()) return
						owner = JSON.parse(await fs.readFile(lockAbsolute, 'utf8')) as { token?: unknown }
					}
					catch (error) {
						if (isNotFound(error)) return
						throw error
					}
					if (owner.token !== token) return
					await fs.rm(lockAbsolute, { force: true })
				}
			}
			catch (error) {
				await fs.rm(candidateAbsolute, { force: true }).catch(() => undefined)
				if (published) {
					try {
						const owner = JSON.parse(await fs.readFile(lockAbsolute, 'utf8')) as { token?: unknown }
						if (owner.token === token) {
							await fs.rm(lockAbsolute, { force: true })
						}
					}
					catch { /* preserve the original acquisition failure */ }
				}
				throw error
			}
		}
	}

	private async removeStaleLock(lockAbsolute: string, bootId: string | undefined): Promise<boolean> {
		let stat: import('node:fs').Stats
		try { stat = await fs.lstat(lockAbsolute) }
		catch (error) {
			if (isNotFound(error)) return true
			throw error
		}
		if (!stat.isFile() || stat.isSymbolicLink())
			throw pathRejected('Persistence lock must be a regular file and must not be a symbolic link.')
		// The record, the modification time and the identity of the removed file come from one open file.
		let judged: JudgedLock
		try { judged = await readJudgedLock(lockAbsolute) }
		catch (cause) {
			if (isNotFound(cause)) return true
			throw new PersistenceError('persistence.lock_busy', 'Persistence lock owner record is unreadable; refusing to remove it automatically.', { cause })
		}
		const remove = () => removeJudgedLock(lockAbsolute, judged, {
			bootId,
			claimPath: suffix => resolveWorkspacePath(this.root, this.layout.metadataFilePath(`.persistence-lock-break-${suffix}`)),
		})
		let owner: { pid?: unknown; token?: unknown } | undefined
		let unparsable: unknown
		try { owner = JSON.parse(judged.bytes.toString('utf8')) as { pid?: unknown; token?: unknown } }
		catch (cause) { unparsable = cause }
		// Neither the boot nor the pid of another host can be checked here: its lock stays held.
		if (recordedOnAnotherHost(owner)) return false
		// No process from an earlier boot still runs, so its lock is stale whatever pid or bytes it records.
		if (isFromEarlierBoot(owner, judged, bootId)) return remove()
		if (owner === undefined || typeof owner !== 'object' || owner === null)
			throw new PersistenceError('persistence.lock_busy', 'Persistence lock owner record is unreadable; refusing to remove it automatically.', { cause: unparsable })
		if (typeof owner.pid !== 'number' || !Number.isInteger(owner.pid) || typeof owner.token !== 'string' || !isFullUuid(owner.token))
			throw new PersistenceError('persistence.lock_busy', 'Persistence lock owner record is invalid; refusing to remove it automatically.')
		try {
			process.kill(owner.pid, 0)
			return false
		}
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ESRCH') return false
			return remove()
		}
	}

}

type SharedLockHold = {
	holders: number
	/** Resolves to the release of the cross-process lock once it is held and recovery has run. */
	ready: Promise<() => Promise<void>>
}

function lockBusyError(): PersistenceError {
	return new PersistenceError('persistence.lock_busy', 'Timed out waiting for another specdesk persistence operation to finish.')
}

type GateWaiter = { mode: 'shared' | 'exclusive'; grant: () => void }

/**
 * In-process admission to the persistence lock, first come first served: any number of shared
 * holders at once, or one exclusive holder. A shared request queues behind a waiting exclusive one
 * (no writer starvation) and once the running shared batch is older than MAX_SHARED_BATCH_MS.
 */
class ProcessLockGate {
	private shared = 0
	private exclusive = false
	private batchStartedAt = 0
	private readonly queue: GateWaiter[] = []

	async enter(mode: 'shared' | 'exclusive', deadline: number): Promise<() => void> {
		if (this.queue.length === 0 && this.admits(mode)) {
			this.admit(mode)
			return this.leaver(mode)
		}
		await new Promise<void>((resolve, reject) => {
			const waiter: GateWaiter = { mode, grant: () => { clearTimeout(timer); resolve() } }
			const timer = setTimeout(() => {
				const index = this.queue.indexOf(waiter)
				if (index < 0) return
				this.queue.splice(index, 1)
				reject(lockBusyError())
				this.drain()
			}, Math.max(0, deadline - Date.now()))
			this.queue.push(waiter)
		})
		return this.leaver(mode)
	}

	private admits(mode: 'shared' | 'exclusive'): boolean {
		if (this.exclusive) return false
		if (mode === 'exclusive') return this.shared === 0
		return this.shared === 0 || Date.now() - this.batchStartedAt < MAX_SHARED_BATCH_MS
	}

	private admit(mode: 'shared' | 'exclusive'): void {
		if (mode === 'exclusive') {
			this.exclusive = true
			return
		}
		if (this.shared === 0) this.batchStartedAt = Date.now()
		this.shared += 1
	}

	private leaver(mode: 'shared' | 'exclusive'): () => void {
		let left = false
		return () => {
			if (left) return
			left = true
			if (mode === 'exclusive') this.exclusive = false
			else this.shared -= 1
			this.drain()
		}
	}

	private drain(): void {
		while (this.queue.length > 0) {
			const head = this.queue[0]!
			if (!this.admits(head.mode)) return
			this.queue.shift()
			this.admit(head.mode)
			head.grant()
		}
	}
}

/** The outcome of one read in a batch: its value, or the error that read threw. */
export type SettledRead<Value> = Readonly<{ ok: true; value: Value } | { ok: false; error: unknown }>

/** Runs the reads one after another (the order of the files read stays that of the keys) and captures each outcome. */
async function settleEach<Key, Value>(keys: readonly Key[], read: (key: Key) => Promise<Value>): Promise<SettledRead<Value>[]> {
	const settled: SettledRead<Value>[] = []
	for (const key of keys) {
		try { settled.push({ ok: true, value: await read(key) }) }
		catch (error) { settled.push({ ok: false, error }) }
	}
	return settled
}

/** The value of a batched read, or the error that read threw (what a separate read would have thrown). */
export function settledValue<Value>(settled: SettledRead<Value>): Value {
	if (!settled.ok) throw settled.error
	return settled.value
}

export class JsonResourceRepository<Key extends string, Resource> implements MutableResourceRepository<Key, Resource> {
	constructor(
		private readonly persistence: FileNativePersistence,
		private readonly pathFor: (key: Key) => string,
		private readonly identityField: string,
		private readonly validate: JsonValidator,
		private readonly discovery: Readonly<{ directory: string; suffix: string }>,
	) {}

	async discoverKeys(): Promise<readonly Key[]> {
		return this.persistence.withReadLock(async () => this.discoverKeysUnlocked())
	}

	private async discoverKeysUnlocked(): Promise<readonly Key[]> {
		const absolute = resolveWorkspacePath(this.persistence.root, this.discovery.directory)
		await assertSafePath(this.persistence.root, `${this.discovery.directory}/.placeholder`, true)
		let entries: import('node:fs').Dirent[]
		try { entries = await fs.readdir(absolute, { withFileTypes: true }) }
		catch (error) { if (isNotFound(error)) return []; throw error }
		return entries
			.filter(entry => entry.isFile() && entry.name.endsWith(this.discovery.suffix))
			.map(entry => entry.name.slice(0, -this.discovery.suffix.length))
			.filter(isFullUuid)
			.sort() as Key[]
	}

	async read(key: Key): Promise<RevisionedResourceRead<Resource> | undefined> {
		const inspected = await this.readInspected(key)
		return inspected && { resource: inspected.resource, revision: inspected.revision }
	}

	async readRevision(key: Key): Promise<ResourceRevision | undefined> {
		return this.persistence.withReadLock(async () => {
			const bytes = await this.persistence.readOptionalBytesUnlocked(this.pathFor(key))
			return bytes ? revisionForBytes(bytes) : undefined
		})
	}


	async readInspected(key: Key): Promise<InspectedResource<Resource> | undefined> {
		return this.persistence.withReadLock(async () => this.readInspectedUnlocked(key))
	}

	/**
	 * Reads the given keys under ONE shared lock, in the given order (issue #322): one lock acquisition
	 * instead of one per key. A key whose read throws (for example invalid JSON) is reported in its own
	 * entry, so the caller decides per key what an error means, exactly as a separate `readInspected` did.
	 */
	async readManyInspected(keys: readonly Key[]): Promise<readonly SettledRead<InspectedResource<Resource> | undefined>[]> {
		return this.persistence.withReadLock(async () => settleEach(keys, key => this.readInspectedUnlocked(key)))
	}

	/** Discovers every key and reads each, under ONE shared lock, in key order (see {@link readManyInspected}). */
	async readAllInspected(): Promise<readonly Readonly<{ key: Key; read: SettledRead<InspectedResource<Resource> | undefined> }>[]> {
		return this.persistence.withReadLock(async () => {
			const keys = await this.discoverKeysUnlocked()
			const reads = await settleEach(keys, key => this.readInspectedUnlocked(key))
			return keys.map((key, index) => ({ key, read: reads[index]! }))
		})
	}

	private async readInspectedUnlocked(key: Key): Promise<InspectedResource<Resource> | undefined> {
		const path = this.pathFor(key)
		const bytes = await this.persistence.readOptionalBytesUnlocked(path)
		if (!bytes) return undefined
		const resource = parseJsonBytes(bytes, path)
		return { resource: resource as Resource, revision: revisionForBytes(bytes), diagnostics: this.validate(resource, basename(path)) }
	}

	async create(key: Key, resource: Resource): Promise<ResourceRevision> {
		return this.persistence.withLock(async () => {
			await this.persistence.assertWritableUnlocked()
			const path = this.pathFor(key)
			assertEmbeddedIdentity(key, resource, this.identityField, basename(path))
			if (await this.persistence.readOptionalBytesUnlocked(path))
				throw new PersistenceError('persistence.resource_exists', `Canonical resource ${path} already exists.`)
			const bytes = this.persistence.serializeJson(resource, path)
			if (!await commitCanonicalWrite(this.persistence, [{ path, bytes }], () => this.persistence.atomicCreateUnlocked(path, bytes)))
				throw new PersistenceError('persistence.resource_exists', `Canonical resource ${path} already exists.`)
			return revisionForBytes(bytes)
		})
	}

	async compareAndSwap(input: Readonly<{ key: Key; expectedRevision: ResourceRevision; resource: Resource }>): Promise<Readonly<{ ok: true; revision: ResourceRevision } | { ok: false; conflict: RevisionConflict }>> {
		return this.persistence.withLock(async () => {
			await this.persistence.assertWritableUnlocked()
			const path = this.pathFor(input.key)
			const currentBytes = await this.persistence.readOptionalBytesUnlocked(path)
			if (!currentBytes)
				throw new PersistenceError('persistence.resource_not_found', `Canonical resource ${path} does not exist.`)
			const currentRevision = revisionForBytes(currentBytes)
			if (input.expectedRevision !== currentRevision)
				return { ok: false, conflict: { code: 'revision_conflict', currentRevision } }
			const current = parseJsonBytes(currentBytes, path)
			assertEmbeddedIdentity(input.key, current, this.identityField, basename(path))
			assertEmbeddedIdentity(input.key, input.resource, this.identityField, basename(path))
			const bytes = this.persistence.serializeJson(input.resource, path)
			await commitCanonicalWrite(this.persistence, [{ path, bytes }], () => this.persistence.atomicWriteUnlocked(path, bytes, currentBytes))
			return { ok: true, revision: revisionForBytes(bytes) }
		})
	}

	/**
	 * The store's only whole-resource delete (accepted Review retract decision 7, used for Reviews).
	 * Under the cross-process exclusive lock it checks writability, compares the content-derived
	 * revision, checks embedded identity and runs the domain `guard` on exactly those bytes, then
	 * unlinks the file and fsyncs its directory. One unlink is atomic: a crash leaves the old file or
	 * no file, so there is no journal and no backup copy of the withdrawn content.
	 */
	async deleteIfRevision<Refusal>(input: Readonly<{
		key: Key
		expectedRevision: ResourceRevision
		guard?: (resource: Resource, context: DeleteGuardContext) => Refusal | undefined | Promise<Refusal | undefined>
	}>): Promise<DeleteIfRevisionResult<Refusal>> {
		return this.persistence.withLock(async () => {
			await this.persistence.assertWritableUnlocked()
			const path = this.pathFor(input.key)
			const currentBytes = await this.persistence.readOptionalBytesUnlocked(path)
			if (!currentBytes) return { status: 'not_found' }
			const currentRevision = revisionForBytes(currentBytes)
			if (input.expectedRevision !== currentRevision) return { status: 'conflict', currentRevision }
			const current = parseJsonBytes(currentBytes, path)
			assertEmbeddedIdentity(input.key, current, this.identityField, basename(path))
			const refusal = await input.guard?.(current as Resource, {
				readJsonUnlocked: async (relativePath) => {
					const bytes = await this.persistence.readOptionalBytesUnlocked(relativePath)
					return bytes ? parseJsonBytes(bytes, relativePath) : undefined
				},
			})
			if (refusal !== undefined) return { status: 'refused', refusal }
			await commitCanonicalWrite(this.persistence, [{ path }], () => this.persistence.removeUnlocked(path))
			return { status: 'deleted' }
		})
	}
}

export class WorkspaceFileRepository implements MutableResourceRepository<'workspace', WorkspaceManifest> {
	constructor(private readonly persistence: FileNativePersistence) {}

	async read(_key: 'workspace'): Promise<RevisionedResourceRead<WorkspaceManifest> | undefined> {
		void _key
		const result = await this.persistence.inspectWorkspace()
		if (!result.resource || !result.revision) return undefined
		return { resource: result.resource, revision: result.revision }
	}

	async readInspected(): Promise<WorkspaceReadInspection> {
		return this.persistence.inspectWorkspace()
	}

	async create(resource: WorkspaceManifest): Promise<ResourceRevision> {
		return this.persistence.withLock(async () => {
			if (resource.schemaVersion !== this.persistence.schemaPolicy.currentVersion)
				throw new PersistenceError('workspace.schema_unsupported', 'A new Workspace must use the injected policy currentVersion.')
			const path = this.persistence.layout.manifestPath
			if (await this.persistence.readOptionalBytesUnlocked(path))
				throw new PersistenceError('persistence.resource_exists', 'Workspace manifest already exists.')
			const bytes = this.persistence.serializeJson(resource, path)
			if (!await commitCanonicalWrite(this.persistence, [{ path, bytes }], () => this.persistence.atomicCreateUnlocked(path, bytes)))
				throw new PersistenceError('persistence.resource_exists', 'Workspace manifest already exists.')
			return revisionForBytes(bytes)
		})
	}

	async compareAndSwap(input: Readonly<{ key: 'workspace'; expectedRevision: ResourceRevision; resource: WorkspaceManifest }>): Promise<Readonly<{ ok: true; revision: ResourceRevision } | { ok: false; conflict: RevisionConflict }>> {
		return this.persistence.withLock(async () => {
			await this.persistence.assertWritableUnlocked()
			if (input.resource.schemaVersion !== this.persistence.schemaPolicy.currentVersion)
				throw new PersistenceError('workspace.schema_unsupported', 'Normal Workspace writes must keep the schemaVersion at the injected policy currentVersion.')
			const path = this.persistence.layout.manifestPath
			const currentBytes = await this.persistence.readOptionalBytesUnlocked(path)
			if (!currentBytes)
				throw new PersistenceError('workspace.manifest_missing', 'Workspace manifest does not exist.')
			const currentRevision = revisionForBytes(currentBytes)
			if (input.expectedRevision !== currentRevision)
				return { ok: false, conflict: { code: 'revision_conflict', currentRevision } }
			const bytes = this.persistence.serializeJson(input.resource, path)
			await commitCanonicalWrite(this.persistence, [{ path, bytes }], () => this.persistence.atomicWriteUnlocked(path, bytes, currentBytes))
			return { ok: true, revision: revisionForBytes(bytes) }
		})
	}
}

/** The Access presets file `access-presets.json`, one single-file resource of kind and key `access-presets`. */
export class AccessPresetsFileRepository {
	constructor(private readonly persistence: FileNativePersistence) {}

	async readRevision(): Promise<ResourceRevision | undefined> {
		return this.persistence.withReadLock(async () => {
			const bytes = await this.persistence.readOptionalBytesUnlocked(this.persistence.layout.accessPresetsPath)
			return bytes ? revisionForBytes(bytes) : undefined
		})
	}

	/**
	 * The file with its diagnostics on disk. A file that is not JSON, such as one a Git merge left
	 * conflict markers in, reads as no resource with the revision of its bytes and
	 * `persistence.invalid_json` (Clause 01a12f98-f466-7c86-af94-5887f1d1b50d), so a write naming that
	 * revision can replace it (Rule 01a12f9c-3dab-7391-bef5-168f684187e7).
	 */
	async readInspected(): Promise<InspectedResource<AccessPresetsFile | null> | undefined> {
		return this.persistence.withReadLock(async () => {
			const path = this.persistence.layout.accessPresetsPath
			const bytes = await this.persistence.readOptionalBytesUnlocked(path)
			if (!bytes) return undefined
			let resource: unknown
			try {
				resource = parseJsonBytes(bytes, path)
			}
			catch (error) {
				if (!(error instanceof PersistenceError) || error.code !== 'persistence.invalid_json') throw error
				return { resource: null, revision: revisionForBytes(bytes), diagnostics: [{ code: 'persistence.invalid_json', path: `/${path}`, message: `${error.message} A write with this revision replaces the whole file.` }] }
			}
			return { resource: resource as AccessPresetsFile, revision: revisionForBytes(bytes), diagnostics: validateAccessPresetsFile(resource).diagnostics }
		})
	}

	/** Creates the file in a current-schema Workspace that has none (a Workspace set up file by file). */
	async create(resource: AccessPresetsFile): Promise<ResourceRevision> {
		return this.persistence.withLock(async () => {
			await this.persistence.assertWritableUnlocked()
			const path = this.persistence.layout.accessPresetsPath
			if (await this.persistence.readOptionalBytesUnlocked(path))
				throw new PersistenceError('persistence.resource_exists', 'The Access presets file already exists.')
			const bytes = this.persistence.serializeJson(resource, path)
			if (!await commitCanonicalWrite(this.persistence, [{ path, bytes }], () => this.persistence.atomicCreateUnlocked(path, bytes)))
				throw new PersistenceError('persistence.resource_exists', 'The Access presets file already exists.')
			return revisionForBytes(bytes)
		})
	}

	async compareAndSwap(input: Readonly<{ key: 'access-presets'; expectedRevision: ResourceRevision; resource: AccessPresetsFile }>): Promise<Readonly<{ ok: true; revision: ResourceRevision } | { ok: false; conflict: RevisionConflict }>> {
		return this.persistence.withLock(async () => {
			await this.persistence.assertWritableUnlocked()
			const path = this.persistence.layout.accessPresetsPath
			const currentBytes = await this.persistence.readOptionalBytesUnlocked(path)
			if (!currentBytes)
				throw new PersistenceError('persistence.resource_not_found', 'The Access presets file does not exist.')
			const currentRevision = revisionForBytes(currentBytes)
			if (input.expectedRevision !== currentRevision)
				return { ok: false, conflict: { code: 'revision_conflict', currentRevision } }
			const bytes = this.persistence.serializeJson(input.resource, path)
			await commitCanonicalWrite(this.persistence, [{ path, bytes }], () => this.persistence.atomicWriteUnlocked(path, bytes, currentBytes))
			return { ok: true, revision: revisionForBytes(bytes) }
		})
	}
}

/** Per-instance commit listeners, private to this module so only `commitCanonicalWrite` calls them. */
const commitListeners = new WeakMap<FileNativePersistence, Set<CanonicalCommitListener>>()

function commitListenersOf(persistence: FileNativePersistence): Set<CanonicalCommitListener> {
	const listeners = commitListeners.get(persistence)
	if (!listeners) throw new TypeError('FileNativePersistence commit listeners are missing.')
	return listeners
}

/**
 * The one funnel every canonical write commits through. `changes` are the files `write` changes;
 * `write` resolves `false` when it decided not to write after all (a lost create race). Once it
 * has written, the commit listeners hear which resources changed. Called with the exclusive
 * persistence lock held.
 */
async function commitCanonicalWrite<Written extends boolean | void>(
	persistence: FileNativePersistence,
	changes: readonly FileChange[],
	write: () => Promise<Written>,
): Promise<Written> {
	const written = await write()
	if (written !== false) await notifyCommitListeners(persistence, changes)
	return written
}

/**
 * Tells the commit listeners which resources a committed write changed, with their revision now.
 * A single-file resource's revision is that of the bytes just written.
 */
async function notifyCommitListeners(persistence: FileNativePersistence, changes: readonly FileChange[]): Promise<void> {
	const listeners = commitListenersOf(persistence)
	if (listeners.size === 0) return
	const committed: CommittedResourceChange[] = []
	try {
		const seen = new Set<string>()
		for (const change of changes) {
			const resource = classifyCanonicalResourcePath(persistence.layout, change.path)
			if (!resource) continue
			const identity = `${resource.kind}\0${resource.key}`
			if (seen.has(identity)) continue
			seen.add(identity)
			const revision = change.bytes === undefined ? null : revisionForBytes(change.bytes)
			committed.push({ kind: resource.kind, key: resource.key, revision })
		}
	}
	catch (error) {
		diagnostics.error(`specdesk: could not describe a committed write for the change events: ${error instanceof Error ? error.message : String(error)}`)
		return
	}
	if (committed.length === 0) return
	for (const listener of listeners) {
		try { listener(committed) }
		catch (error) { diagnostics.error(`specdesk: a commit listener failed: ${error instanceof Error ? error.message : String(error)}`) }
	}
}

function compareCodeUnits(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0
}

function assertEmbeddedIdentity(key: string, resource: unknown, identityField: string, filename: string): void {
	if (!isRecord(resource) || resource[identityField] !== key) {
		throw new PersistenceError('persistence.identity_mismatch', `Resource ${filename} must retain ${identityField} exactly equal to its canonical filename identity.`, {
			diagnostics: [{ code: 'identity.filename_id_mismatch', path: `/${identityField}`, message: `Resource identity must exactly match canonical filename ${filename}.` }],
		})
	}
}

/**
 * The revision persistence reports for one versioned resource, computed from that resource's files
 * alone (`files` maps each Workspace-relative path of the resource to its bytes). It is the value
 * `readRevision` returns for the same bytes: the manifest and the Access presets file hash their
 * single file. Returns `undefined` when the files hold no resource (no file) or when this build has
 * no revision rule for `kind` (seam 3: the resource-kind set is open).
 */
export function revisionForResourceFiles(kind: string, files: ReadonlyMap<string, Uint8Array>): ResourceRevision | undefined {
	if (kind !== 'workspace' && kind !== ACCESS_PRESETS_RESOURCE_KIND) return undefined
	if (files.size === 0) return undefined
	if (files.size > 1)
		throw new TypeError(`A ${kind} resource is exactly one file; received ${files.size}.`)
	return revisionForBytes([...files.values()][0]!)
}

function revisionForBytes(bytes: Uint8Array): ResourceRevision {
	return `r_${createHash('sha256').update('specdesk-resource-revision\0').update(bytes).digest('base64url')}` as ResourceRevision
}

/** The canonical JSON bytes persistence writes: object members sorted by key, no whitespace, one trailing newline. */
export function canonicalJsonBytes(value: unknown, label = 'value'): Buffer {
	if (!isJsonValue(value))
		throw new PersistenceError('persistence.invalid_resource', `The ${label} is not a JSON-compatible value.`)
	return Buffer.from(`${stableStringify(value)}\n`, 'utf8')
}

function stableStringify(value: unknown): string {
	if (Array.isArray(value))
		return `[${value.map(item => stableStringify(item)).join(',')}]`
	if (isRecord(value)) {
		const members = Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
		return `{${members.join(',')}}`
	}
	return JSON.stringify(value)
}

function parseJsonBytes(bytes: Uint8Array, relativePath: string): unknown {
	let text: string
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
	}
	catch (cause) {
		throw new PersistenceError('persistence.invalid_json', `Canonical JSON file ${relativePath} is not valid UTF-8.`, {
			diagnostics: [{ code: 'persistence.invalid_utf8', path: `/${relativePath}`, message: 'Canonical JSON must be encoded as valid UTF-8.' }],
			cause,
		})
	}
	try {
		return JSON.parse(text) as unknown
	}
	catch (cause) {
		throw new PersistenceError('persistence.invalid_json', `Canonical file ${relativePath} contains syntactically invalid JSON.`, {
			diagnostics: [{ code: 'persistence.invalid_json', path: `/${relativePath}`, message: 'JSON syntax is invalid; persistence did not guess or repair the authored value.' }],
			cause,
		})
	}
}

/**
 * The layout a journal was written for: `null` when it names none, `undefined` when the journal
 * cannot be read as a JSON object (recovery then handles it as before).
 */
async function readJournalLayout(journalPath: string): Promise<string | null | undefined> {
	let value: unknown
	try { value = JSON.parse(await fs.readFile(journalPath, 'utf8')) as unknown }
	catch { return undefined }
	if (!isRecord(value)) return undefined
	return value.layout === undefined ? null : String(value.layout)
}

function validateTransactionJournal(value: unknown, layout: WorkspaceLayout): TransactionJournal {
	if (!isRecord(value))
		throw new TypeError('Persistence transaction journal has an invalid shape.')
	if (value.layout !== layout.id)
		throw new TypeError(`Persistence transaction journal was not written for the ${layout.id} layout.`)
	// The format is `{ layout, entries }` (`encodeTransactionJournal`).
	const recorded = value.entries
	if (!Array.isArray(recorded) || Object.hasOwn(value, 'changes'))
		throw new TypeError('Persistence transaction journal has an invalid shape.')
	const changes: JournalEntry[] = []
	for (const change of recorded) {
		if (!isRecord(change) || typeof change.path !== 'string' || typeof change.existed !== 'boolean')
			throw new TypeError('Persistence transaction journal contains an invalid entry.')
		assertTransactionalPath(layout, change.path)
		changes.push({ path: change.path, existed: change.existed })
	}
	if (new Set(changes.map(change => change.path)).size !== changes.length)
		throw new TypeError('Persistence transaction journal repeats a path.')
	return { changes }
}

function assertTransactionalPath(layout: WorkspaceLayout, relativePath: string): void {
	resolveWorkspacePath('/', relativePath)
	if (layout.isCanonicalPath(relativePath)) return
	throw new PersistenceError('persistence.path_rejected', `Path ${relativePath} is outside the allowed canonical Workspace layout.`)
}

async function ensureSafeDirectory(root: string, relativeDirectory: string): Promise<void> {
	if (relativeDirectory === '.' || relativeDirectory.length === 0) return
	const absolute = resolveWorkspacePath(root, relativeDirectory)
	await assertSafePath(root, `${relativeDirectory}/.placeholder`, true)
	await makeDirectorySynced(absolute)
	await assertSafePath(root, `${relativeDirectory}/.placeholder`, true)
}

async function assertSafePath(root: string, relativePath: string, allowMissingFinal: boolean): Promise<void> {
	const segments = relativePath.split('/')
	for (let index = 0; index < segments.length; index++) {
		const partial = segments.slice(0, index + 1).join('/')
		const absolute = resolveWorkspacePath(root, partial)
		let stat: import('node:fs').Stats
		try { stat = await fs.lstat(absolute) }
		catch (error) {
			if (isNotFound(error)) return
			throw error
		}
		if (stat.isSymbolicLink())
			throw pathRejected(`Workspace path ${partial} crosses a symbolic link.`)
		if (index < segments.length - 1 && !stat.isDirectory())
			throw pathRejected(`Workspace path ancestor ${partial} is not a directory.`)
		if (index === segments.length - 1 && !allowMissingFinal && !stat.isFile())
			throw pathRejected(`Canonical resource path ${partial} is not a regular file.`)
	}
}

/**
 * Creates `absoluteDirectory` and any missing ancestor, then syncs the parent of every directory it
 * created, so a crash cannot lose a directory entry (a transaction directory, or a `staged/` or
 * `backup/` directory) that a synced file inside it relies on.
 */
async function makeDirectorySynced(absoluteDirectory: string): Promise<void> {
	const first = await fs.mkdir(absoluteDirectory, { recursive: true })
	if (first === undefined) return
	const top = dirname(resolve(first))
	for (let directory = resolve(absoluteDirectory); ; directory = dirname(directory)) {
		const parent = dirname(directory)
		await syncDirectory(parent)
		if (parent === top || parent === directory) break
	}
}

/**
 * Writes a persistence lock candidate exclusively, like {@link writeSyncedFile} but with no fsync of
 * the file or its directory (see `acquireLock`). A missing Workspace root is still created durably.
 */
async function writeLockCandidate(absolutePath: string, bytes: Uint8Array): Promise<void> {
	await makeDirectorySynced(dirname(absolutePath))
	const handle = await fs.open(absolutePath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
	try {
		await handle.writeFile(bytes)
	}
	finally {
		await handle.close()
	}
}

async function writeSyncedFile(absolutePath: string, bytes: Uint8Array, createParents: boolean): Promise<void> {
	if (createParents) await makeDirectorySynced(dirname(absolutePath))
	const handle = await fs.open(absolutePath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
	try {
		await handle.writeFile(bytes)
		await handle.sync()
	}
	finally {
		await handle.close()
	}
	await syncDirectory(dirname(absolutePath))
}

async function atomicWriteWithoutFault(root: string, relativePath: string, bytes: Uint8Array): Promise<void> {
	const target = resolveWorkspacePath(root, relativePath)
	const parentRelative = dirname(relativePath).split('\\').join('/')
	await ensureSafeDirectory(root, parentRelative)
	const temp = resolveWorkspacePath(root, `${parentRelative === '.' ? '' : `${parentRelative}/`}.${basename(relativePath)}.rollback-${randomUUID()}.tmp`)
	try {
		await writeSyncedFile(temp, bytes, true)
		await fs.rename(temp, target)
		await syncDirectory(dirname(target))
	}
	finally {
		await fs.rm(temp, { force: true }).catch(() => undefined)
	}
}

async function syncDirectory(absoluteDirectory: string): Promise<void> {
	const handle = await fs.open(absoluteDirectory, 'r')
	try { await handle.sync() }
	finally { await handle.close() }
}

async function fileExists(absolutePath: string): Promise<boolean> {
	try {
		const stat = await fs.lstat(absolutePath)
		if (stat.isSymbolicLink() || !stat.isFile())
			throw pathRejected(`Expected regular file at ${absolutePath}.`)
		return true
	}
	catch (error) {
		if (isNotFound(error)) return false
		throw error
	}
}

async function isSymlink(absolutePath: string): Promise<boolean> {
	try { return (await fs.lstat(absolutePath)).isSymbolicLink() }
	catch (error) { if (isNotFound(error)) return false; throw error }
}

function isNotFound(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

function isAlreadyExists(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST'
}

function delay(milliseconds: number): Promise<void> {
	return new Promise(resolveDelay => setTimeout(resolveDelay, milliseconds))
}

function pathRejected(message: string): PersistenceError {
	return new PersistenceError('persistence.path_rejected', message)
}
