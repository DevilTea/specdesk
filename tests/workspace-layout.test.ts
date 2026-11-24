import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { builtInAccessPresetsFile } from '../src/domain/access-presets/schema'
import { validateWorkspaceManifest } from '../src/domain/workspace/schema'
import {
	acquireServerHold,
	canonicalJsonBytes,
	FileNativePersistence,
	readActiveServerHold,
	V5_LAYOUT,
} from '../src/persistence'
import { CURRENT_WORKSPACE_SCHEMA_VERSION, PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../src/product/workspace-schema'
import { currentManifest, transactionsPath, v5Manifest, writeManifest } from './support/workspace-layout'

/**
 * The `schemaVersion` 5 layout (issue #141, units K2 and K6): Clauses 01a1144e-531c-…, 01a1144e-5336-…,
 * 01a1144e-5508-…, 01a1144e-551f-…, 01a11a5e-1e0e-… and 01a11a5e-1eba-…. The layout, the only one, is
 * exercised on a current-schema Workspace under specdesk's own policy; a schemaVersion 5 Workspace only to
 * show it is refused.
 *
 * Product Kit 檔案、資料目錄、`artifacts/` 和 `kit/` 隨後續階段的程式碼移出版控（D188），版面只剩 manifest、
 * Access presets 檔案和執行期檔案；這裡驗證留下的部分。
 */

const roots: string[] = []
afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function makeRoot(prefix = 'specdesk-layout-v5-'): Promise<string> {
	const root = await realpath(await mkdtemp(join(tmpdir(), prefix)))
	roots.push(root)
	return root
}

async function exists(path: string): Promise<boolean> {
	return lstat(path).then(() => true, () => false)
}

/** A fresh current-schema Workspace root: the manifest at `workspace.json` and the built-in Access presets. */
async function currentWorkspace(): Promise<Readonly<{ root: string; persistence: FileNativePersistence }>> {
	const root = await makeRoot()
	await writeManifest(root, canonicalJsonBytes(currentManifest()), V5_LAYOUT)
	await writeFile(join(root, 'access-presets.json'), canonicalJsonBytes(builtInAccessPresetsFile()))
	const persistence = new FileNativePersistence({ root, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY })
	return { root, persistence }
}

describe('the schemaVersion 5 layout', () => {
	it('keeps the manifest, the Access presets file and the runtime files directly under the root', () => {
		expect(V5_LAYOUT.metadataDir).toBe('')
		expect(V5_LAYOUT.manifestPath).toBe('workspace.json')
		expect(V5_LAYOUT.accessPresetsPath).toBe('access-presets.json')
		expect(V5_LAYOUT.transactionsDir).toBe('.transactions')
		expect(V5_LAYOUT.lockPath).toBe('.persistence.lock')
		expect(V5_LAYOUT.serverHoldPath).toBe('.server-hold.json')
		expect(V5_LAYOUT.metadataFilePath('.server-hold-x.tmp')).toBe('.server-hold-x.tmp')
		expect(V5_LAYOUT.canonicalFiles).toEqual(['workspace.json', 'access-presets.json'])
		expect(V5_LAYOUT.versionedRoots).toEqual(['workspace.json', 'access-presets.json'])
		expect(V5_LAYOUT.excluded).toEqual(['.transactions/'])
	})

	it('classifies the manifest and the Access presets file as their resources, and nothing else', () => {
		const classify = V5_LAYOUT.classifyVersionedPath
		expect(classify('workspace.json')).toEqual({ kind: 'workspace', key: 'workspace' })
		expect(classify('access-presets.json')).toEqual({ kind: 'access-presets', key: 'access-presets' })
		for (const path of ['.specdesk/workspace.json', 'product-kit.json', 'kit/package.json', 'views/x.view.json', 'i18n/en-US.json', '.server-hold.json'])
			expect(classify(path), path).toBeUndefined()
	})

	it('allows canonical writes only to the root files', () => {
		for (const path of ['workspace.json', 'access-presets.json'])
			expect(V5_LAYOUT.isCanonicalPath(path), path).toBe(true)
		for (const path of ['.specdesk/workspace.json', 'product-kit.json', 'kit/package.json', 'views/x.view.json', 'artifacts/x', '.persistence.lock', 'notes.txt'])
			expect(V5_LAYOUT.isCanonicalPath(path), path).toBe(false)
	})

	it('is current: specdesk\'s own policy keeps the schemaVersion 5 layout a new Workspace gets', () => {
		expect(CURRENT_WORKSPACE_SCHEMA_VERSION).toBe(7)
		expect(new FileNativePersistence({ root: tmpdir(), schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY }).layout).toBe(V5_LAYOUT)
	})

	it('refuses adapters in the manifest at every schemaVersion', () => {
		const base = { i18n: { defaultLocale: 'en-US' }, viewports: {}, themes: {} }
		for (const schemaVersion of [1, 4, 5, CURRENT_WORKSPACE_SCHEMA_VERSION]) {
			expect(validateWorkspaceManifest({ ...base, schemaVersion }).ok, String(schemaVersion)).toBe(true)
			expect(validateWorkspaceManifest({ ...base, schemaVersion, adapters: [] }).diagnostics, String(schemaVersion)).toEqual([expect.objectContaining({ code: 'schema.unknown_field', path: '/adapters' })])
		}
	})
})

describe('persistence on a schemaVersion 5 root', () => {
	it('reads and writes the manifest, the Access presets file, lock, transactions and server hold at the v5 paths', async () => {
		const root = await makeRoot()
		const seen: string[] = []
		const persistence = new FileNativePersistence({
			root,
			schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY,
			async fault(point) {
				if (point === 'transaction.before_apply') seen.push(...await readdir(transactionsPath(root, V5_LAYOUT)))
			},
		})
		// An empty directory gets the layout of the injected policy's current version.
		expect(persistence.layout).toBe(V5_LAYOUT)
		await persistence.workspace.create(currentManifest() as never)
		expect(JSON.parse(await readFile(join(root, 'workspace.json'), 'utf8'))).toEqual(currentManifest())
		expect(await exists(join(root, '.specdesk'))).toBe(false)
		expect((await persistence.workspace.readInspected()).inspection).toMatchObject({ state: 'current', version: CURRENT_WORKSPACE_SCHEMA_VERSION })

		const created = await persistence.accessPresets.create(builtInAccessPresetsFile())
		expect(await readFile(join(root, 'access-presets.json'))).toEqual(canonicalJsonBytes(builtInAccessPresetsFile()))
		expect(await persistence.accessPresets.readRevision()).toBe(created)
		const changed = { presets: builtInAccessPresetsFile().presets.slice(0, 1) }
		expect(await persistence.accessPresets.compareAndSwap({ key: 'access-presets', expectedRevision: 'r_stale' as never, resource: changed })).toEqual({ ok: false, conflict: { code: 'revision_conflict', currentRevision: created } })
		expect((await persistence.accessPresets.compareAndSwap({ key: 'access-presets', expectedRevision: created, resource: changed })).ok).toBe(true)
		await expect(persistence.accessPresets.create(builtInAccessPresetsFile())).rejects.toMatchObject({ code: 'persistence.resource_exists' })

		await persistence.withLock(async () => {
			expect((await lstat(join(root, '.persistence.lock'))).isFile()).toBe(true)
		})
		expect(await exists(join(root, '.persistence.lock'))).toBe(false)

		await persistence.withLock(() => persistence.applyFileTransaction([{ path: 'access-presets.json', bytes: canonicalJsonBytes(builtInAccessPresetsFile()) }], 'test'))
		expect(seen).toHaveLength(1)
		expect(await readdir(join(root, '.transactions'))).toEqual([])
		// A transaction touches only canonical paths.
		await expect(persistence.withLock(() => persistence.applyFileTransaction([{ path: 'notes.txt', bytes: new TextEncoder().encode('x') }], 'test'))).rejects.toMatchObject({ code: 'persistence.path_rejected' })

		const hold = await acquireServerHold(root, { layout: persistence.layout })
		expect(hold).toBeDefined()
		expect((await lstat(join(root, '.server-hold.json'))).isFile()).toBe(true)
		expect((await readActiveServerHold(root, persistence.layout))?.token).toBe(hold!.hold.token)
		await hold!.release()
		expect((await readdir(root)).filter(name => name.endsWith('.tmp'))).toEqual([])
	})

	it('does not hold a v5 root that has no manifest yet', async () => {
		const root = await makeRoot()
		expect(await acquireServerHold(root, { layout: V5_LAYOUT })).toBeUndefined()
		expect(await readdir(root)).toEqual([])
	})

	it('scans the manifest and the Access presets file as the versioned and canonical files, and nothing else', async () => {
		const { root, persistence } = await currentWorkspace()
		await writeFile(join(root, 'product-kit.json'), '{}\n')
		await mkdir(join(root, 'views'), { recursive: true })
		await writeFile(join(root, 'views', 'x.view.json'), '{}\n')

		const versioned = await persistence.withReadLock(() => persistence.scanVersionedSnapshotUnlocked())
		expect([...versioned.keys()]).toEqual(['access-presets.json', 'workspace.json'])
		const canonical = await persistence.withReadLock(() => persistence.scanCanonicalSnapshotUnlocked())
		expect([...canonical.keys()].sort()).toEqual(['access-presets.json', 'workspace.json'])
	})

	it('is unsupported at schemaVersion 5, so nothing is written there', async () => {
		const root = await makeRoot()
		await writeManifest(root, canonicalJsonBytes(v5Manifest()), V5_LAYOUT)
		await writeFile(join(root, 'access-presets.json'), canonicalJsonBytes(builtInAccessPresetsFile()))
		const persistence = new FileNativePersistence({ root, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY })
		const inspection = (await persistence.workspace.readInspected()).inspection
		expect(inspection).toMatchObject({ state: 'unsupported', version: 5 })
		expect(inspection.diagnostics).toContainEqual(expect.objectContaining({ code: 'workspace.schema_unsupported', message: expect.stringMatching(/schemaVersion 5 .*specdesk init/u) }))
		await expect(persistence.accessPresets.compareAndSwap({ key: 'access-presets', expectedRevision: (await persistence.accessPresets.readRevision())!, resource: builtInAccessPresetsFile() })).rejects.toMatchObject({ code: 'workspace.schema_unsupported' })
	})

	it('refuses an old build\'s .specdesk/ opened as a root, naming its schemaVersion', async () => {
		const oldParent = await makeRoot()
		await mkdir(join(oldParent, '.specdesk'))
		await writeFile(join(oldParent, '.specdesk', 'workspace.json'), canonicalJsonBytes({ schemaVersion: 4, i18n: { defaultLocale: 'en-US' }, adapters: [], viewports: {}, themes: {} }))
		const metadataDir = new FileNativePersistence({ root: join(oldParent, '.specdesk'), schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY })
		const inspected = (await metadataDir.workspace.readInspected()).inspection
		expect(inspected).toMatchObject({ state: 'unsupported', version: 4 })
		expect(inspected.diagnostics).toContainEqual(expect.objectContaining({ code: 'workspace.schema_unsupported', message: expect.stringMatching(/schemaVersion 4 .*specdesk init/u) }))
		await expect(metadataDir.accessPresets.create(builtInAccessPresetsFile())).rejects.toMatchObject({ code: 'workspace.schema_unsupported' })
	})
})
