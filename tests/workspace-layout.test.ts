import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { validateWorkspaceManifest } from '../src/domain/workspace/schema'
import { validateWorkspaceSettings } from '../src/platform/workspace/settings'
import {
	resourceJsonBytes,
	revisionForBytes,
	WORKSPACE_LAYOUT,
	type FileNativePersistence,
} from '../src/persistence'
import { CURRENT_WORKSPACE_SCHEMA_VERSION } from '../src/product/workspace-schema'
import { WORKBENCH_FIXTURE_WORKSPACE } from './support/workbench-server'
import { currentManifest, currentWorkspaceFiles, openTestPersistence, v5Manifest, writeManifest } from './support/workspace-layout'

/**
 * schemaVersion 1 的 Workspace 版面（D62、D112、20 §2）：manifest 直接放在 Workspace 根目錄。交易日誌和鎖不在 Workspace 裡
 * （D115），由 tests/persistence-core.test.ts 驗證。原本 uiux 的 schemaVersion 5 版面測試（`.transactions/`、
 * `.persistence.lock` 的位置）改寫成這裡。原本的 server hold（`.server-hold.json`）和 `.gitignore` 規則隨 P0-08 移除：Workspace
 * 裡不再有執行期檔案，同一個資料目錄只有一個實例改由實例守衛負責（D191）。uiux 留下的 Access presets 檔案
 * （`access-presets.json`）不在版面裡（D122：職責存在平台資料庫）。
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

/** 新的目前 schema Workspace：只有 `workspace.json`。 */
async function currentWorkspace(): Promise<Readonly<{ root: string; persistence: FileNativePersistence }>> {
	const root = await makeRoot()
	await writeManifest(root, currentManifest(), WORKSPACE_LAYOUT)
	return { root, persistence: openTestPersistence(root) }
}

/** uiux 名冊留下的 Access presets 檔案（舊 Workspace 裡可能還有）。 */
const LEFTOVER_PRESETS = `${JSON.stringify({ presets: [{ id: 'viewer', name: 'Viewer', keys: ['workspace.read'] }] }, null, 2)}\n`

describe('the schemaVersion 1 layout', () => {
	it('keeps only the manifest directly under the root, with no runtime files', () => {
		expect(WORKSPACE_LAYOUT.id).toBe('v1')
		expect(WORKSPACE_LAYOUT.manifestPath).toBe('workspace.json')
		expect(WORKSPACE_LAYOUT.singletonFiles).toEqual(['workspace.json'])
		expect(Object.keys(WORKSPACE_LAYOUT).sort()).toEqual(['classifySingletonPath', 'id', 'manifestPath', 'singletonFiles'])
	})

	it('classifies the manifest as its resource, and nothing else, including a leftover access-presets.json (D122)', () => {
		const classify = WORKSPACE_LAYOUT.classifySingletonPath
		expect(classify('workspace.json')).toEqual({ kind: 'workspace', key: 'workspace' })
		for (const path of ['access-presets.json', '.specdesk/workspace.json', 'product-kit.json', 'views/x.view.json', '.server-hold.json', '.persistence.lock'])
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

describe('test Workspace fixtures', () => {
	it('are valid Workspace settings, so tests do not silently run on the invalid-settings path', async () => {
		expect(validateWorkspaceSettings(currentManifest()).ok).toBe(true)
		// 帶舊 key（uiux 的 `i18n`、`themes`）的設定直接丟出錯誤，不會寫出不合法的 fixture。
		expect(() => currentWorkspaceFiles({ i18n: { defaultLocale: 'en-US' } })).toThrow(/not valid: workspace\.unknown_field \/i18n/u)
		// Workbench 的 fixture Workspace（放進遠端 repo 的 `.specdesk/`）只有 manifest，內容就是 `currentManifest()`。
		expect(await readdir(WORKBENCH_FIXTURE_WORKSPACE)).toEqual(['workspace.json'])
		expect(await readFile(join(WORKBENCH_FIXTURE_WORKSPACE, 'workspace.json'))).toEqual(resourceJsonBytes(currentManifest()))
	})
})

describe('persistence on a schemaVersion 1 root', () => {
	it('reads and writes the manifest at the layout path, and nothing else in the Workspace', async () => {
		const root = await makeRoot()
		const persistence = openTestPersistence(root)
		const created = await persistence.workspace.create(currentManifest() as never)
		expect(await readFile(join(root, 'workspace.json'))).toEqual(resourceJsonBytes(currentManifest()))
		expect(await exists(join(root, '.specdesk'))).toBe(false)
		expect((await persistence.workspace.readInspected()).inspection).toMatchObject({ state: 'current', version: CURRENT_WORKSPACE_SCHEMA_VERSION })
		await expect(persistence.workspace.create(currentManifest() as never)).rejects.toMatchObject({ code: 'persistence.resource_exists' })
		expect(await persistence.workspace.compareAndSwap({ key: 'workspace', expectedRevision: 'r_stale' as never, resource: currentManifest() as never })).toEqual({ ok: false, conflict: { code: 'revision_conflict', currentRevision: created } })

		await persistence.withLock(() => persistence.applyFileTransaction([{ path: 'workspace.json', bytes: resourceJsonBytes(currentManifest()) }], 'test'))
		expect((await readdir(root)).sort()).toEqual(['workspace.json'])
		// 交易只碰資源檔：舊的 Access presets 檔案也不是資源（D122）。
		for (const path of ['notes.txt', 'access-presets.json'])
			await expect(persistence.withLock(() => persistence.applyFileTransaction([{ path, bytes: new TextEncoder().encode('{}\n') }], 'test')), path).rejects.toMatchObject({ code: 'persistence.path_rejected' })
		expect((await readdir(root)).sort()).toEqual(['workspace.json'])
	})

	it('ignores files that are not resources of the layout, including an access-presets.json an older Workspace still has (D122)', async () => {
		const { root, persistence } = await currentWorkspace()
		await writeFile(join(root, 'product-kit.json'), '{}\n')
		await mkdir(join(root, 'views'), { recursive: true })
		await writeFile(join(root, 'views', 'x.view.json'), '{}\n')
		// 舊的 Access presets 檔案，不論內容合不合法，都只是一個不屬於任何資源的檔案：不讀、不驗證，也不擋下 Workspace。
		for (const content of [LEFTOVER_PRESETS, '{ "presets": 5 }\n', 'not json']) {
			await writeFile(join(root, 'access-presets.json'), content)
			expect((await persistence.inspectWorkspace()).inspection.state).toBe('current')
			expect((await persistence.workspace.readInspected()).diagnostics).toEqual([])
		}
		expect(persistence.classifyResourcePath('access-presets.json')).toBeUndefined()
		expect(persistence.classifyResourcePath('product-kit.json')).toBeUndefined()
		expect(persistence.classifyResourcePath('views/x.view.json')).toBeUndefined()
		// manifest 的寫入照常，舊檔案原封不動。
		const current = (await persistence.workspace.read('workspace'))!
		expect((await persistence.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision, resource: current.resource })).ok).toBe(true)
		expect(await readFile(join(root, 'access-presets.json'), 'utf8')).toBe('not json')
	})

	it('is unsupported at the uiux schemaVersion 5, so nothing is written there', async () => {
		const root = await makeRoot()
		await writeManifest(root, v5Manifest(), WORKSPACE_LAYOUT)
		const persistence = openTestPersistence(root)
		const inspection = (await persistence.workspace.readInspected()).inspection
		expect(inspection).toMatchObject({ state: 'unsupported', version: 5 })
		expect(inspection.diagnostics).toContainEqual(expect.objectContaining({ code: 'workspace.schema_unsupported', message: expect.stringMatching(/schemaVersion 5 .*schemaVersion 1.*initialization change set/u) }))
		const manifestBytes = await readFile(join(root, 'workspace.json'))
		await expect(persistence.workspace.compareAndSwap({ key: 'workspace', expectedRevision: revisionForBytes(manifestBytes), resource: currentManifest() as never })).rejects.toMatchObject({ code: 'workspace.schema_unsupported' })
		expect(await readFile(join(root, 'workspace.json'))).toEqual(manifestBytes)
	})

	it('refuses an old build\'s .specdesk/ opened as a root, naming its schemaVersion', async () => {
		const oldParent = await makeRoot()
		await mkdir(join(oldParent, '.specdesk'))
		const oldManifest = resourceJsonBytes({ schemaVersion: 4, i18n: { defaultLocale: 'en-US' }, adapters: [], viewports: {}, themes: {} })
		await writeFile(join(oldParent, '.specdesk', 'workspace.json'), oldManifest)
		const metadataDir = openTestPersistence(oldParent, { workspacePath: '.specdesk' })
		const inspected = (await metadataDir.workspace.readInspected()).inspection
		expect(inspected).toMatchObject({ state: 'unsupported', version: 4 })
		expect(inspected.diagnostics).toContainEqual(expect.objectContaining({ code: 'workspace.schema_unsupported', message: expect.stringMatching(/schemaVersion 4 .*initialization change set/u) }))
		await expect(metadataDir.workspace.compareAndSwap({ key: 'workspace', expectedRevision: revisionForBytes(oldManifest), resource: currentManifest() as never })).rejects.toMatchObject({ code: 'workspace.schema_unsupported' })
	})
})
