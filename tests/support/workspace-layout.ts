import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { builtInAccessPresetsFile } from '../../src/domain/access-presets/schema'
import type { WorkspaceManifest } from '../../src/domain/workspace/schema'
import type { FileNativePersistence } from '../../src/persistence/file-native'
import { V5_LAYOUT, type WorkspaceLayout } from '../../src/persistence/paths'
import type { WorkspaceSchemaPolicy } from '../../src/persistence/schema-policy'
import { CURRENT_WORKSPACE_SCHEMA_VERSION, PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../../src/product/workspace-schema'

/**
 * Test helpers that place Workspace files through the layout seam (`src/persistence/paths.ts`)
 * instead of hard-coding `.specdesk/` paths, so test Workspaces follow the layout the product uses.
 * Each helper takes an optional layout; it defaults to the layout of a current-schema Workspace.
 */
export const CURRENT_TEST_LAYOUT: WorkspaceLayout = V5_LAYOUT

function absolute(root: string, relativePath: string): string {
	return join(root, ...relativePath.split('/'))
}

/** The absolute path of the Workspace manifest. */
export function manifestPath(root: string, layout: WorkspaceLayout = CURRENT_TEST_LAYOUT): string {
	return absolute(root, layout.manifestPath)
}

/** The absolute path of the directory that holds the manifest and the runtime files. */
export function metadataPath(root: string, layout: WorkspaceLayout = CURRENT_TEST_LAYOUT): string {
	return absolute(root, layout.metadataDir)
}

/** The absolute path of the persistence transaction directory. */
export function transactionsPath(root: string, layout: WorkspaceLayout = CURRENT_TEST_LAYOUT): string {
	return absolute(root, layout.transactionsDir)
}

/**
 * Writes the manifest, creating its directory. A string or bytes are written as given; any other
 * value is written as pretty-printed JSON with a trailing newline. Resolves to the absolute path.
 */
export async function writeManifest(root: string, manifest: unknown, layout: WorkspaceLayout = CURRENT_TEST_LAYOUT): Promise<string> {
	const path = manifestPath(root, layout)
	await mkdir(dirname(path), { recursive: true })
	const content = typeof manifest === 'string' || manifest instanceof Uint8Array ? manifest : `${JSON.stringify(manifest, null, 2)}\n`
	await writeFile(path, content)
	return path
}

/** A minimal current-schema manifest (no `adapters` from `schemaVersion` 5), with `overrides` merged over it. */
export function currentManifest(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
	return { schemaVersion: CURRENT_WORKSPACE_SCHEMA_VERSION, i18n: { defaultLocale: 'en-US' }, viewports: {}, themes: {}, ...overrides }
}

/** specdesk's own policy; the name predates the single current schema. */
export const V5_TEST_SCHEMA_POLICY: WorkspaceSchemaPolicy = PRODUCT_WORKSPACE_SCHEMA_POLICY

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
	const path = await writeManifest(root, manifest, V5_LAYOUT)
	await writeFile(join(root, V5_LAYOUT.accessPresetsPath), `${JSON.stringify(builtInAccessPresetsFile(), null, 2)}\n`)
	return path
}

/** A minimal `schemaVersion` 5 manifest (no `adapters`), with `overrides` merged over it: a Workspace this specdesk refuses. */
export function v5Manifest(overrides: Readonly<Record<string, unknown>> = {}): WorkspaceManifest {
	return { schemaVersion: 5, i18n: { defaultLocale: 'en-US' }, viewports: {}, themes: {}, ...overrides } as WorkspaceManifest
}
