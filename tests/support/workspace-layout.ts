import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type { WorkspaceManifest } from '../../src/domain/workspace/schema'
import { FileNativePersistence, resourceJsonBytes, type FileNativePersistenceOptions } from '../../src/persistence/file-native'
import { WORKSPACE_LAYOUT, type WorkspaceLayout } from '../../src/persistence/paths'
import type { WorkspaceSchemaPolicy } from '../../src/persistence/schema-policy'
import { initialWorkspaceSettings, validateWorkspaceSettings } from '../../src/platform/workspace/settings'
import { CURRENT_WORKSPACE_SCHEMA_VERSION, PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../../src/product/workspace-schema'

/**
 * Test helpers that place Workspace files through the layout seam (`src/persistence/paths.ts`)
 * instead of hard-coding `.specdesk/` paths, so test Workspaces follow the layout the product uses.
 * Each helper takes an optional layout; it defaults to the layout of a current-schema Workspace.
 */
export const CURRENT_TEST_LAYOUT: WorkspaceLayout = WORKSPACE_LAYOUT

function absolute(root: string, relativePath: string): string {
	return join(root, ...relativePath.split('/'))
}

/** The absolute path of the Workspace manifest. */
export function manifestPath(root: string, layout: WorkspaceLayout = CURRENT_TEST_LAYOUT): string {
	return absolute(root, layout.manifestPath)
}

/**
 * 在 `root` 開一個儲存引擎：`root` 同時是 worktree 根目錄和 Workspace 根目錄（Workspace 路徑 `''`），
 * 資料目錄是這次測試執行專用的 `SPECDESK_HOME`（tests/support/global-setup.ts），在任何 Workspace 外面。
 */
export function openTestPersistence(root: string, options: Partial<FileNativePersistenceOptions> = {}): FileNativePersistence {
	const dataDirectory = process.env.SPECDESK_HOME
	if (!dataDirectory) throw new Error('Tests must run with a temporary SPECDESK_HOME.')
	return new FileNativePersistence({ worktreeRoot: root, workspacePath: '', dataDirectory, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY, ...options })
}

/**
 * Writes the manifest, creating its directory. A string or bytes are written as given; any other
 * value is written as the storage engine writes it. Resolves to the absolute path.
 */
export async function writeManifest(root: string, manifest: unknown, layout: WorkspaceLayout = CURRENT_TEST_LAYOUT): Promise<string> {
	const path = manifestPath(root, layout)
	await mkdir(dirname(path), { recursive: true })
	const content = typeof manifest === 'string' || manifest instanceof Uint8Array ? manifest : resourceJsonBytes(manifest)
	await writeFile(path, content)
	return path
}

/** 測試 Workspace 的 `default` Partition 的 ID（固定，位元組比對才穩定）。 */
export const TEST_DEFAULT_PARTITION_ID = '01936b3e-7d2a-7c4e-8f00-000000000001'

/**
 * 目前版本的 manifest：初始化變更集寫入的設定（P0-15，`initialWorkspaceSettings`，預設分支 `main`），`overrides` 蓋在
 * 最上層。
 */
export function currentManifest(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
	return { ...initialWorkspaceSettings({ schemaVersion: CURRENT_WORKSPACE_SCHEMA_VERSION, defaultBranch: 'main', generateId: () => TEST_DEFAULT_PARTITION_ID }), ...overrides }
}

/** specdesk's own policy. */
export const CURRENT_TEST_SCHEMA_POLICY: WorkspaceSchemaPolicy = PRODUCT_WORKSPACE_SCHEMA_POLICY

/** A test's Workspace manifest settings. Product Kit 檔案和 `adapters` 隨後續階段的程式碼移出版控（D188）。 */
export type TestWorkspaceSettings = Readonly<Record<string, unknown>>

/**
 * 測試 Workspace 的 manifest：{@link currentManifest} 加上 `settings`，而且一定是合法的 Workspace 設定（`validateWorkspaceSettings`）。
 * 不合法時直接丟出錯誤：要測「設定不合法」的測試自己用 {@link writeManifest} 寫出不合法的內容，不經過這裡。
 */
export function currentWorkspaceFiles(settings: TestWorkspaceSettings = {}): Readonly<{ manifest: WorkspaceManifest }> {
	const manifest = currentManifest({ ...settings, schemaVersion: CURRENT_WORKSPACE_SCHEMA_VERSION })
	const validation = validateWorkspaceSettings(manifest)
	if (!validation.ok) throw new Error(`Test Workspace settings are not valid: ${validation.diagnostics.map(item => `${item.code} ${item.path}`).join('; ')}`)
	return { manifest: manifest as WorkspaceManifest }
}

/** 用儲存引擎建立目前版本的 Workspace（只有 manifest）。回傳 manifest 的 revision。 */
export async function createCurrentWorkspace(persistence: FileNativePersistence, settings: TestWorkspaceSettings = {}): Promise<string> {
	return persistence.workspace.create(currentWorkspaceFiles(settings).manifest)
}

/** 直接寫出目前版本的 Workspace（只有 manifest），必要時建立根目錄。回傳 manifest 的絕對路徑。 */
export async function writeCurrentWorkspace(root: string, settings: TestWorkspaceSettings = {}): Promise<string> {
	return writeManifest(root, currentWorkspaceFiles(settings).manifest, WORKSPACE_LAYOUT)
}

/**
 * 只改預設 Partition 名稱的設定：測試拿它當成辨認 manifest 版本的記號（Partition 名稱可以自由填寫，改了設定照樣合法）。
 * 用法：`writeCurrentWorkspace(root, partitionNamed('en-US'))`，或蓋在讀到的 manifest 上。
 */
export function partitionNamed(name: string): Readonly<{ partitions: Record<string, { name: string }> }> {
	return { partitions: { [TEST_DEFAULT_PARTITION_ID]: { name } } }
}

/** manifest 裡預設 Partition 的名稱（{@link partitionNamed} 的記號）；沒有時是 `undefined`。 */
export function partitionNameOf(manifest: unknown): string | undefined {
	const partitions = typeof manifest === 'object' && manifest !== null ? (manifest as Record<string, unknown>).partitions : undefined
	const entry = typeof partitions === 'object' && partitions !== null ? (partitions as Record<string, unknown>)[TEST_DEFAULT_PARTITION_ID] : undefined
	const name = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>).name : undefined
	return typeof name === 'string' ? name : undefined
}

/** A minimal uiux `schemaVersion` 5 manifest, with `overrides` merged over it: a Workspace this specdesk refuses. */
export function v5Manifest(overrides: Readonly<Record<string, unknown>> = {}): WorkspaceManifest {
	return { schemaVersion: 5, i18n: { defaultLocale: 'en-US' }, viewports: {}, themes: {}, ...overrides } as unknown as WorkspaceManifest
}
