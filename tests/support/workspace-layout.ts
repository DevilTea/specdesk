import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { builtInAccessPresetsFile } from '../../src/domain/access-presets/schema'
import type { WorkspaceManifest } from '../../src/domain/workspace/schema'
import { FileNativePersistence, resourceJsonBytes, type FileNativePersistenceOptions } from '../../src/persistence/file-native'
import { WORKSPACE_LAYOUT, type WorkspaceLayout } from '../../src/persistence/paths'
import type { WorkspaceSchemaPolicy } from '../../src/persistence/schema-policy'
import { initialWorkspaceSettings } from '../../src/platform/workspace/settings'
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

/** The current-schema manifest for a test's Workspace settings. */
export function currentWorkspaceFiles(settings: TestWorkspaceSettings = {}): Readonly<{ manifest: WorkspaceManifest }> {
	return {
		manifest: currentManifest({ ...settings, schemaVersion: CURRENT_WORKSPACE_SCHEMA_VERSION }) as WorkspaceManifest,
	}
}

/**
 * Creates a current-schema Workspace through persistence: the manifest, then the Access presets file
 * holding the built-in presets. Resolves to the manifest's revision.
 */
export async function createCurrentWorkspace(persistence: FileNativePersistence, settings: TestWorkspaceSettings = {}): Promise<string> {
	const { manifest } = currentWorkspaceFiles(settings)
	const revision = await persistence.workspace.create(manifest)
	await persistence.accessPresets.create(builtInAccessPresetsFile())
	return revision
}

/**
 * Writes a current-schema Workspace's manifest and Access presets file directly, creating the root.
 * Resolves to the manifest's absolute path.
 */
export async function writeCurrentWorkspace(root: string, settings: TestWorkspaceSettings = {}): Promise<string> {
	const { manifest } = currentWorkspaceFiles(settings)
	const path = await writeManifest(root, manifest, WORKSPACE_LAYOUT)
	await writeFile(join(root, WORKSPACE_LAYOUT.accessPresetsPath), resourceJsonBytes(builtInAccessPresetsFile()))
	return path
}

/** A minimal uiux `schemaVersion` 5 manifest, with `overrides` merged over it: a Workspace this specdesk refuses. */
export function v5Manifest(overrides: Readonly<Record<string, unknown>> = {}): WorkspaceManifest {
	return { schemaVersion: 5, i18n: { defaultLocale: 'en-US' }, viewports: {}, themes: {}, ...overrides } as unknown as WorkspaceManifest
}
