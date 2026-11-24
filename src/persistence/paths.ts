import { resolve, sep } from 'node:path'

import { ACCESS_PRESETS_FILENAME, ACCESS_PRESETS_RESOURCE_KEY, ACCESS_PRESETS_RESOURCE_KIND } from '../domain/access-presets/schema'
import { PersistenceError } from './errors'

/**
 * `.specdesk` is the directory a Workspace root usually lives in. View、Flow、Review、Locale、Asset
 * 的資料目錄已經隨後續階段的程式碼移出版控（D188）。
 */
export const WORKSPACE_DATA_DIRECTORY = Object.freeze({
	workspaceMeta: '.specdesk',
} as const)

/** The identity of one canonical resource: its kind and key. */
export type VersionedResourceIdentity = Readonly<{ kind: string; key: string }>

/**
 * Where a Workspace keeps its files: the one seam every path that depends on the Workspace layout
 * goes through (the manifest, the transaction journal, the persistence lock, the server hold, and
 * the canonical files).
 * Callers ask the layout instead of building path literals. There is one layout, {@link V5_LAYOUT}.
 *
 * Every path is Workspace-relative and `/`-separated.
 *
 * - `metadataDir` is the directory that holds the manifest and the runtime files; a writer makes
 *   sure it exists before taking the lock. It is `''`, the Workspace root itself;
 *   {@link resolveLayoutDirectory} resolves it.
 * - `accessPresetsPath` is the Access presets file.
 * - `canonicalFiles` lists the canonical files directly under the Workspace root (the manifest and
 *   the Access presets file).
 * - `versionedRoots` lists the versioned files and the versioned directories (with a trailing
 *   `/`), per Clause 01a11a5e-1eba-78ae-a204-52e286a95ddb.
 * - `excluded` lists the directories next to them that are never versioned (the transaction
 *   directory).
 * - `isCanonicalPath` is true exactly for the paths canonical writes and transactions may touch:
 *   the `canonicalFiles`.
 * - `classifyVersionedPath` returns the resource a canonical versioned file belongs to, or
 *   `undefined` for every other path, including excluded and non-canonical ones.
 */
export type WorkspaceLayout = Readonly<{
	/** A stable name of the layout, recorded in pending transaction journals. */
	id: 'v5'
	metadataDir: string
	manifestPath: string
	accessPresetsPath: string
	transactionsDir: string
	lockPath: string
	serverHoldPath: string
	canonicalFiles: readonly string[]
	versionedRoots: readonly string[]
	excluded: readonly string[]
	/** A runtime file directly inside `metadataDir` (lock candidates, the server hold's temporary file). */
	metadataFilePath(filename: string): string
	isCanonicalPath(path: string): boolean
	classifyVersionedPath(path: string): VersionedResourceIdentity | undefined
}>

/** Clause 01a1144e-531c-7d71-9bc5-f62340aea55a: the manifest directly under the root. */
export const V5_MANIFEST_PATH = 'workspace.json'
const WORKSPACE_RESOURCE: VersionedResourceIdentity = Object.freeze({ kind: 'workspace', key: 'workspace' })
const ACCESS_PRESETS_RESOURCE: VersionedResourceIdentity = Object.freeze({ kind: ACCESS_PRESETS_RESOURCE_KIND, key: ACCESS_PRESETS_RESOURCE_KEY })

/**
 * The Workspace layout, the only one (Clauses 01a1144e-531c-…, 01a1144e-5508-…, 01a1144e-551f-…,
 * 01a11a5e-1e0e-… and 01a11c09-a855-…); its name records the `schemaVersion` that introduced it.
 * The Workspace root, usually a `.specdesk/` directory, holds the manifest `workspace.json`, the Access
 * presets file `access-presets.json` and the runtime files, all directly under the root.
 *
 * Product Kit 檔案、資料目錄、`artifacts/` 和 `kit/` 隨後續階段的程式碼移出版控（D188），版面裡不再有它們；
 * 版面本身由 P0-10 重新設計。
 */
export const V5_LAYOUT: WorkspaceLayout = Object.freeze({
	id: 'v5',
	metadataDir: '',
	manifestPath: V5_MANIFEST_PATH,
	accessPresetsPath: ACCESS_PRESETS_FILENAME,
	transactionsDir: '.transactions',
	lockPath: '.persistence.lock',
	serverHoldPath: '.server-hold.json',
	canonicalFiles: Object.freeze([V5_MANIFEST_PATH, ACCESS_PRESETS_FILENAME]),
	versionedRoots: Object.freeze([V5_MANIFEST_PATH, ACCESS_PRESETS_FILENAME]),
	excluded: Object.freeze(['.transactions/']),
	metadataFilePath(filename: string): string {
		return filename
	},
	isCanonicalPath: path => path === V5_MANIFEST_PATH || path === ACCESS_PRESETS_FILENAME,
	classifyVersionedPath(path: string): VersionedResourceIdentity | undefined {
		if (path === V5_MANIFEST_PATH) return WORKSPACE_RESOURCE
		if (path === ACCESS_PRESETS_FILENAME) return ACCESS_PRESETS_RESOURCE
		return undefined
	},
})

/** The absolute path of a layout directory (`metadataDir` is `''` when it is the root itself). */
export function resolveLayoutDirectory(root: string, relativeDirectory: string): string {
	return relativeDirectory === '' ? resolve(root) : resolveWorkspacePath(root, relativeDirectory)
}

/**
 * The canonical resource a committed file belongs to: a versioned resource of the layout. The
 * change-event stream (Clause 01a114ec-e839-7b11-957c-41c88b692e12) names resources by this identity.
 */
export function classifyCanonicalResourcePath(layout: WorkspaceLayout, path: string): VersionedResourceIdentity | undefined {
	return layout.classifyVersionedPath(path)
}

/** Resolve only already-derived relative paths, rejecting traversal before touching the filesystem. */
export function resolveWorkspacePath(root: string, relativePath: string): string {
	if (typeof relativePath !== 'string' || relativePath.length === 0 || relativePath.includes('\\') || relativePath.includes('\0'))
		throw new PersistenceError('persistence.path_rejected', 'Workspace path is not a safe relative path.')
	const segments = relativePath.split('/')
	if (segments.some(segment => segment.length === 0 || segment === '.' || segment === '..'))
		throw new PersistenceError('persistence.path_rejected', 'Workspace path contains an empty or traversal segment.')
	const absoluteRoot = resolve(root)
	const absolutePath = resolve(absoluteRoot, ...segments)
	const rootPrefix = absoluteRoot.endsWith(sep) ? absoluteRoot : `${absoluteRoot}${sep}`
	if (absolutePath !== absoluteRoot && !absolutePath.startsWith(rootPrefix))
		throw new PersistenceError('persistence.path_rejected', 'Workspace path resolves outside the selected root.')
	return absolutePath
}
