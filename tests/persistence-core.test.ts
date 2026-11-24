import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { builtInAccessPresetsFile, type AccessPresetsFile } from '../src/domain/access-presets/schema'
import { canonicalJsonBytes, FileNativePersistence, type PersistenceFaultPoint } from '../src/persistence'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../src/product/workspace-schema'
import { createCurrentWorkspace } from './support/workspace-layout'

/**
 * 儲存引擎核心的行為（src/persistence/file-native.ts）。原本在 tests/persistence.test.ts 以 View、Review
 * 為對象；那些領域隨後續階段的程式碼移出版控（D188）後，改用還存在的 Workspace manifest 和 Access presets
 * 檔案驗證同樣的保證：跨實例的 CAS 序列化、符號連結的鎖、建立時不覆寫外部檔案、改名前失敗保留原內容、
 * 多檔交易的回復，以及有 COMMITTED 標記的未完成交易的清理。
 */

const PRESETS = 'access-presets.json'
const MANIFEST = 'workspace.json'
const roots: string[] = []

afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function makeRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), 'specdesk-persistence-core-'))
	roots.push(root)
	return root
}

async function newWorkspace(): Promise<{ root: string; persistence: FileNativePersistence }> {
	const root = await makeRoot()
	const persistence = new FileNativePersistence({ root, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY })
	await createCurrentWorkspace(persistence)
	return { root, persistence }
}

/** The built-in presets with only the first `count` of them, a distinct, valid Access presets file. */
function presets(count: number): AccessPresetsFile {
	const file = builtInAccessPresetsFile()
	return { ...file, presets: file.presets.slice(0, count) }
}

async function readPresets(persistence: FileNativePersistence): Promise<Readonly<{ resource: AccessPresetsFile; revision: string }>> {
	const read = await persistence.accessPresets.readInspected()
	if (!read?.resource) throw new Error('Access presets missing')
	return { resource: read.resource, revision: read.revision }
}

describe('file-native persistence core', () => {
	it('keeps a byte-derived revision stable across instances and detects out-of-band edits in CAS', async () => {
		const { root, persistence } = await newWorkspace()
		const initial = await readPresets(persistence)
		const second = new FileNativePersistence({ root, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY })
		expect((await readPresets(second)).revision).toBe(initial.revision)

		const external = Buffer.concat([await readFile(join(root, PRESETS)), Buffer.from('  \n')])
		await writeFile(join(root, PRESETS), external)
		const result = await persistence.accessPresets.compareAndSwap({ key: 'access-presets', expectedRevision: initial.revision as never, resource: presets(1) })
		expect(result.ok).toBe(false)
		if (!result.ok) {
			expect(result.conflict.code).toBe('revision_conflict')
			expect(result.conflict.currentRevision).not.toBe(initial.revision)
		}
		expect(await readFile(join(root, PRESETS))).toEqual(external)
	})

	it('serializes competing CAS operations across persistence instances sharing one Workspace', async () => {
		const { root, persistence } = await newWorkspace()
		const initial = await readPresets(persistence)
		let entered!: () => void
		let release!: () => void
		const enteredFault = new Promise<void>(resolve => entered = resolve)
		const gate = new Promise<void>(resolve => release = resolve)
		let held = false
		const first = new FileNativePersistence({
			root,
			schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY,
			async fault(point) {
				if (point === 'file.before_rename' && !held) {
					held = true
					entered()
					await gate
				}
			},
		})
		const second = new FileNativePersistence({ root, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY, lockWaitMilliseconds: 2_000 })
		const firstWrite = first.accessPresets.compareAndSwap({ key: 'access-presets', expectedRevision: initial.revision as never, resource: presets(1) })
		await enteredFault
		const secondWrite = second.accessPresets.compareAndSwap({ key: 'access-presets', expectedRevision: initial.revision as never, resource: presets(2) })
		await new Promise(resolve => setTimeout(resolve, 30))
		release()
		const [firstResult, secondResult] = await Promise.all([firstWrite, secondWrite])
		expect(firstResult.ok).toBe(true)
		expect(secondResult.ok).toBe(false)
		if (firstResult.ok && !secondResult.ok)
			expect(secondResult.conflict.currentRevision).toBe(firstResult.revision)
		expect((await readPresets(persistence)).resource).toEqual(presets(1))
	})

	it('rejects a symbolic-link persistence lock without following or deleting its target', async () => {
		const { root, persistence } = await newWorkspace()
		const outside = await makeRoot()
		const target = join(outside, 'lock-target.json')
		const targetBytes = Buffer.from(JSON.stringify({ pid: process.pid, token: 'not-a-specdesk-lock' }))
		await writeFile(target, targetBytes)
		const lockPath = join(root, persistence.layout.lockPath)
		await symlink(target, lockPath)
		await expect(persistence.inspectWorkspace()).rejects.toMatchObject({ code: 'persistence.path_rejected' })
		expect(await readFile(target)).toEqual(targetBytes)
		expect((await lstat(lockPath)).isSymbolicLink()).toBe(true)
	})

	it('does not overwrite an out-of-band file that appears during canonical create', async () => {
		const root = await makeRoot()
		const external = Buffer.from('external canonical bytes')
		let armed = false
		const persistence = new FileNativePersistence({
			root,
			schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY,
			async fault(point, details) {
				if (armed && point === 'file.before_rename' && details.path === PRESETS) {
					armed = false
					await writeFile(join(root, PRESETS), external)
				}
			},
		})
		await persistence.workspace.create(JSON.parse(JSON.stringify({ schemaVersion: PRODUCT_WORKSPACE_SCHEMA_POLICY.currentVersion, i18n: { defaultLocale: 'en-US' }, viewports: {}, themes: {} })))
		armed = true
		await expect(persistence.accessPresets.create(builtInAccessPresetsFile())).rejects.toMatchObject({ code: 'persistence.resource_exists' })
		expect(await readFile(join(root, PRESETS))).toEqual(external)
	})

	it('leaves prior single-file bytes intact when an atomic write fails before or right after rename', async () => {
		const root = await makeRoot()
		let armed = false
		let targetPoint: PersistenceFaultPoint = 'file.before_rename'
		const persistence = new FileNativePersistence({
			root,
			schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY,
			fault(point) {
				if (armed && point === targetPoint) {
					armed = false
					throw new Error('injected interruption')
				}
			},
		})
		await createCurrentWorkspace(persistence)
		const path = join(root, PRESETS)
		const original = await readFile(path)
		const files = (await readdir(root)).sort()
		const read = await readPresets(persistence)

		armed = true
		await expect(persistence.accessPresets.compareAndSwap({ key: 'access-presets', expectedRevision: read.revision as never, resource: presets(1) }))
			.rejects.toMatchObject({ code: 'persistence.write_failed' })
		expect(await readFile(path)).toEqual(original)
		expect((await readdir(root)).sort()).toEqual(files)

		targetPoint = 'file.after_rename'
		armed = true
		await expect(persistence.accessPresets.compareAndSwap({ key: 'access-presets', expectedRevision: read.revision as never, resource: presets(1) }))
			.rejects.toMatchObject({ code: 'persistence.write_failed' })
		expect(await readFile(path)).toEqual(original)
		expect((await readdir(root)).sort()).toEqual(files)
	})

	it('commits a multi-file transaction to every file it names', async () => {
		const { root, persistence } = await newWorkspace()
		const manifest = { schemaVersion: PRODUCT_WORKSPACE_SCHEMA_POLICY.currentVersion, i18n: { defaultLocale: 'en-US' }, viewports: {}, themes: { light: {} } }
		await persistence.withLock(() => persistence.applyFileTransaction([
			{ path: MANIFEST, bytes: canonicalJsonBytes(manifest) },
			{ path: PRESETS, bytes: canonicalJsonBytes(presets(1)) },
		], 'test'))
		expect(JSON.parse(await readFile(join(root, MANIFEST), 'utf8'))).toEqual(manifest)
		expect(JSON.parse(await readFile(join(root, PRESETS), 'utf8'))).toEqual(presets(1))
		expect(await readdir(join(root, persistence.layout.transactionsDir))).toEqual([])
	})

	it('rolls back BOTH files of a transaction on transaction.before_apply and transaction.after_apply fault injection', async () => {
		const root = await makeRoot()
		let injected: { point: PersistenceFaultPoint; index: number } | undefined
		const persistence = new FileNativePersistence({
			root,
			schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY,
			fault(point, details) {
				if (injected && point === injected.point && details.index === injected.index && details.operation === 'test') {
					injected = undefined
					throw new Error(`Injected fault at ${point} index ${details.index}`)
				}
			},
		})
		await createCurrentWorkspace(persistence)
		const manifestPath = join(root, MANIFEST)
		const presetsPath = join(root, PRESETS)
		const originalManifest = await readFile(manifestPath)
		const originalPresets = await readFile(presetsPath)
		const changes = [
			{ path: MANIFEST, bytes: canonicalJsonBytes({ ...JSON.parse(originalManifest.toString('utf8')), themes: { dark: {} } }) },
			{ path: PRESETS, bytes: canonicalJsonBytes(presets(1)) },
		]

		// Before the second file is applied: the first one already moved.
		injected = { point: 'transaction.before_apply', index: 1 }
		await expect(persistence.withLock(() => persistence.applyFileTransaction(changes, 'test'))).rejects.toMatchObject({ code: 'persistence.write_failed' })
		expect(await readFile(manifestPath)).toEqual(originalManifest)
		expect(await readFile(presetsPath)).toEqual(originalPresets)

		// Right after the first file is applied, before the second.
		injected = { point: 'transaction.after_apply', index: 0 }
		await expect(persistence.withLock(() => persistence.applyFileTransaction(changes, 'test'))).rejects.toMatchObject({ code: 'persistence.write_failed' })
		expect(await readFile(manifestPath)).toEqual(originalManifest)
		expect(await readFile(presetsPath)).toEqual(originalPresets)
		expect(await readdir(join(root, persistence.layout.transactionsDir))).toEqual([])
	})

	it('refuses a transaction path outside the canonical layout before touching anything', async () => {
		const { root, persistence } = await newWorkspace()
		const before = (await readdir(root)).sort()
		await expect(persistence.withLock(() => persistence.applyFileTransaction([{ path: 'notes.txt', bytes: Buffer.from('x') }], 'test'))).rejects.toMatchObject({ code: 'persistence.path_rejected' })
		await expect(persistence.withLock(() => persistence.applyFileTransaction([{ path: PRESETS, bytes: Buffer.from('{}') }, { path: PRESETS }], 'test'))).rejects.toMatchObject({ code: 'persistence.path_rejected' })
		expect((await readdir(root)).sort()).toEqual(before)
	})

	it('recovers an interrupted transaction before exposing canonical reads', async () => {
		const { root, persistence } = await newWorkspace()
		const oldPresets = await readFile(join(root, PRESETS))
		await writeFile(join(root, PRESETS), JSON.stringify(presets(1), null, 2))

		const transactionId = '66666666-6666-4666-8666-666666666666'
		const transactionRoot = join(root, persistence.layout.transactionsDir, transactionId)
		await mkdir(join(transactionRoot, 'backup'), { recursive: true })
		await writeFile(join(transactionRoot, 'backup', PRESETS), oldPresets)
		await writeFile(join(transactionRoot, 'journal.json'), JSON.stringify({ layout: persistence.layout.id, entries: [{ path: PRESETS, existed: true }] }))
		await writeFile(join(root, persistence.layout.lockPath), JSON.stringify({ pid: 2_000_000_000, token: '66666666-6666-4666-8666-666666666667' }))

		expect((await persistence.inspectWorkspace()).inspection.state).toBe('current')
		expect(await readFile(join(root, PRESETS))).toEqual(oldPresets)
		expect(await readdir(join(root, persistence.layout.transactionsDir))).toEqual([])
	})

	it('cleans up and keeps the result of a pending transaction whose COMMITTED marker exists', async () => {
		const { root, persistence } = await newWorkspace()
		const committedBytes = canonicalJsonBytes(presets(1))
		await writeFile(join(root, PRESETS), committedBytes)
		const transactionId = '77777777-7777-4777-8777-777777777777'
		const transactionDir = join(root, persistence.layout.transactionsDir, transactionId)
		await mkdir(join(transactionDir, 'backup'), { recursive: true })
		await writeFile(join(transactionDir, 'backup', PRESETS), canonicalJsonBytes(builtInAccessPresetsFile()))
		await writeFile(join(transactionDir, 'journal.json'), JSON.stringify({ layout: persistence.layout.id, entries: [{ path: PRESETS, existed: true }] }))
		await writeFile(join(transactionDir, 'COMMITTED'), 'committed')

		// Any locked operation recovers pending transactions.
		await persistence.withLock(async () => {})

		expect(await readdir(join(root, persistence.layout.transactionsDir))).not.toContain(transactionId)
		// A committed transaction is finished, never rolled back.
		expect(await readFile(join(root, PRESETS))).toEqual(committedBytes)
	})
})
