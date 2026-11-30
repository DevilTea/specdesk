import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { builtInAccessPresetsFile } from '../src/domain/access-presets/schema'
import { validateWorkspaceManifest } from '../src/domain/workspace/schema'
import { validateWorkspaceSettings } from '../src/platform/workspace/settings'
import {
	resourceJsonBytes,
	revisionForBytes,
	WORKSPACE_LAYOUT,
	type FileNativePersistence,
} from '../src/persistence'
import { CURRENT_WORKSPACE_SCHEMA_VERSION } from '../src/product/workspace-schema'
import { currentManifest, openTestPersistence, v5Manifest, writeManifest } from './support/workspace-layout'

/**
 * schemaVersion 1 的 Workspace 版面（D62、D112、20 §2）：manifest 和 Access presets 檔案直接放在
 * Workspace 根目錄。交易日誌和鎖不在 Workspace 裡（D115），由 tests/persistence-core.test.ts 驗證。
 * 原本 uiux 的 schemaVersion 5 版面測試（`.transactions/`、`.persistence.lock` 的位置）改寫成這裡。
 * 原本的 server hold（`.server-hold.json`）和 `.gitignore` 規則隨 P0-08 移除：Workspace 裡不再有執行期檔案，
 * 同一個資料目錄只有一個實例改由實例守衛負責（D191）。
 */

const roots: string[] = []
afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function makeRoot(prefix = 'specdesk-layout-'): Promise<string> {
	const root = await realpath(await mkdtemp(join(tmpdir(), prefix)))
	roots.push(root)
	return root
}

async function exists(path: string): Promise<boolean> {
	return lstat(path).then(() => true, () => false)
}

/** 新的目前 schema Workspace：`workspace.json` 和內建 Access presets。 */
async function currentWorkspace(): Promise<Readonly<{ root: string; persistence: FileNativePersistence }>> {
	const root = await makeRoot()
	await writeManifest(root, currentManifest(), WORKSPACE_LAYOUT)
	await writeFile(join(root, 'access-presets.json'), resourceJsonBytes(builtInAccessPresetsFile()))
	return { root, persistence: openTestPersistence(root) }
}

describe('the schemaVersion 1 layout', () => {
	it('keeps the manifest and the Access presets file directly under the root, with no runtime files', () => {
		expect(WORKSPACE_LAYOUT.id).toBe('v1')
		expect(WORKSPACE_LAYOUT.manifestPath).toBe('workspace.json')
		expect(WORKSPACE_LAYOUT.accessPresetsPath).toBe('access-presets.json')
		expect(WORKSPACE_LAYOUT.singletonFiles).toEqual(['workspace.json', 'access-presets.json'])
		expect(Object.keys(WORKSPACE_LAYOUT).sort()).toEqual(['accessPresetsPath', 'classifySingletonPath', 'id', 'manifestPath', 'singletonFiles'])
	})

	it('classifies the manifest and the Access presets file as their resources, and nothing else', () => {
		const classify = WORKSPACE_LAYOUT.classifySingletonPath
		expect(classify('workspace.json')).toEqual({ kind: 'workspace', key: 'workspace' })
		expect(classify('access-presets.json')).toEqual({ kind: 'access-presets', key: 'access-presets' })
		for (const path of ['.specdesk/workspace.json', 'product-kit.json', 'views/x.view.json', '.server-hold.json', '.persistence.lock'])
			expect(classify(path), path).toBeUndefined()
	})

	it('is current at schemaVersion 1', () => {
		expect(CURRENT_WORKSPACE_SCHEMA_VERSION).toBe(1)
	})

	it('checks only the manifest envelope in the storage engine; the Workspace settings refuse adapters (P0-15)', () => {
		for (const schemaVersion of [1, 4, 5]) expect(validateWorkspaceManifest({ schemaVersion }).ok, String(schemaVersion)).toBe(true)
		for (const schemaVersion of [0, 1.5, '1', null]) expect(validateWorkspaceManifest({ schemaVersion }).diagnostics, String(schemaVersion)).toEqual([expect.objectContaining({ code: 'workspace.invalid_schema_version' })])
		// 設定的內容由 `src/platform/workspace/settings.ts` 驗證：Adapter 清單不屬於 Workspace 設定。
		const validation = validateWorkspaceSettings({ ...currentManifest(), adapters: [] })
		expect(validation.ok ? [] : validation.diagnostics).toEqual([expect.objectContaining({ code: 'workspace.unknown_field', path: '/adapters' })])
	})
})

describe('persistence on a schemaVersion 1 root', () => {
	it('reads and writes the manifest and the Access presets file at the layout paths, and nothing else in the Workspace', async () => {
		const root = await makeRoot()
		const persistence = openTestPersistence(root)
		await persistence.workspace.create(currentManifest() as never)
		expect(await readFile(join(root, 'workspace.json'))).toEqual(resourceJsonBytes(currentManifest()))
		expect(await exists(join(root, '.specdesk'))).toBe(false)
		expect((await persistence.workspace.readInspected()).inspection).toMatchObject({ state: 'current', version: CURRENT_WORKSPACE_SCHEMA_VERSION })

		const created = await persistence.accessPresets.create(builtInAccessPresetsFile())
		expect(await readFile(join(root, 'access-presets.json'))).toEqual(resourceJsonBytes(builtInAccessPresetsFile()))
		expect(await persistence.accessPresets.readRevision()).toBe(created)
		const changed = { presets: builtInAccessPresetsFile().presets.slice(0, 1) }
		expect(await persistence.accessPresets.compareAndSwap({ key: 'access-presets', expectedRevision: 'r_stale' as never, resource: changed })).toEqual({ ok: false, conflict: { code: 'revision_conflict', currentRevision: created } })
		expect((await persistence.accessPresets.compareAndSwap({ key: 'access-presets', expectedRevision: created, resource: changed })).ok).toBe(true)
		await expect(persistence.accessPresets.create(builtInAccessPresetsFile())).rejects.toMatchObject({ code: 'persistence.resource_exists' })

		await persistence.withLock(async () => {
			expect((await readdir(root)).sort()).toEqual(['access-presets.json', 'workspace.json'])
		})
		await persistence.withLock(() => persistence.applyFileTransaction([{ path: 'access-presets.json', bytes: resourceJsonBytes(builtInAccessPresetsFile()) }], 'test'))
		expect((await readdir(root)).sort()).toEqual(['access-presets.json', 'workspace.json'])
		// 交易只碰資源檔。
		await expect(persistence.withLock(() => persistence.applyFileTransaction([{ path: 'notes.txt', bytes: new TextEncoder().encode('x') }], 'test'))).rejects.toMatchObject({ code: 'persistence.path_rejected' })

	})

	it('ignores files that are not resources of the layout', async () => {
		const { root, persistence } = await currentWorkspace()
		await writeFile(join(root, 'product-kit.json'), '{}\n')
		await mkdir(join(root, 'views'), { recursive: true })
		await writeFile(join(root, 'views', 'x.view.json'), '{}\n')
		expect((await persistence.inspectWorkspace()).inspection.state).toBe('current')
		expect(persistence.classifyResourcePath('product-kit.json')).toBeUndefined()
		expect(persistence.classifyResourcePath('views/x.view.json')).toBeUndefined()
	})

	it('is unsupported at the uiux schemaVersion 5, so nothing is written there', async () => {
		const root = await makeRoot()
		await writeManifest(root, v5Manifest(), WORKSPACE_LAYOUT)
		await writeFile(join(root, 'access-presets.json'), resourceJsonBytes(builtInAccessPresetsFile()))
		const persistence = openTestPersistence(root)
		const inspection = (await persistence.workspace.readInspected()).inspection
		expect(inspection).toMatchObject({ state: 'unsupported', version: 5 })
		expect(inspection.diagnostics).toContainEqual(expect.objectContaining({ code: 'workspace.schema_unsupported', message: expect.stringMatching(/schemaVersion 5 .*schemaVersion 1.*initialization change set/u) }))
		const presetsBytes = await readFile(join(root, 'access-presets.json'))
		await expect(persistence.accessPresets.compareAndSwap({ key: 'access-presets', expectedRevision: revisionForBytes(presetsBytes), resource: builtInAccessPresetsFile() })).rejects.toMatchObject({ code: 'workspace.schema_unsupported' })
		// D62：沒有舊格式的讀取能力，單檔資源的讀取也拒絕。
		await expect(persistence.accessPresets.readInspected()).rejects.toMatchObject({ code: 'workspace.schema_unsupported' })
		await expect(persistence.accessPresets.readRevision()).rejects.toMatchObject({ code: 'workspace.schema_unsupported' })
	})

	it('refuses an old build\'s .specdesk/ opened as a root, naming its schemaVersion', async () => {
		const oldParent = await makeRoot()
		await mkdir(join(oldParent, '.specdesk'))
		await writeFile(join(oldParent, '.specdesk', 'workspace.json'), resourceJsonBytes({ schemaVersion: 4, i18n: { defaultLocale: 'en-US' }, adapters: [], viewports: {}, themes: {} }))
		const metadataDir = openTestPersistence(oldParent, { workspacePath: '.specdesk' })
		const inspected = (await metadataDir.workspace.readInspected()).inspection
		expect(inspected).toMatchObject({ state: 'unsupported', version: 4 })
		expect(inspected.diagnostics).toContainEqual(expect.objectContaining({ code: 'workspace.schema_unsupported', message: expect.stringMatching(/schemaVersion 4 .*initialization change set/u) }))
		await expect(metadataDir.accessPresets.create(builtInAccessPresetsFile())).rejects.toMatchObject({ code: 'workspace.schema_unsupported' })
	})
})
