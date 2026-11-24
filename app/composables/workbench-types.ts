import type { WorkspaceManifest } from '../../src/domain/workspace/schema'

export type Diagnostic = Readonly<{ code: string; path: string; message: string }>

export type WorkspaceRead = Readonly<{
	kind: 'workspace'
	key: 'workspace'
	revision: string
	diagnostics: readonly Diagnostic[]
	resource: WorkspaceManifest
	/** Schema-policy state of the opened manifest; `unsupported` blocks every mutation. */
	inspection?: Readonly<{ state: 'current' | 'unsupported' | 'missing_manifest'; version?: number; targetVersion: number }>
}>
