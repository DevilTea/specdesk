import type { Diagnostic } from '../../domain/validation'
import type { WorkspaceManifest } from '../../domain/workspace/schema'
import type { FileNativePersistence, WorkspaceInspection } from '../../persistence'
import type { ResourceRevision } from '../dto/revisions'
import { isValidPointResourceAddress, type PointResourceKind } from '../dto/point-resources'
import {
	createAccessPresetsAuthoringService,
	type AccessPresetsAuthoringResult,
	type AccessPresetsRead,
	type UpdateAccessPresetsCommand,
} from './access-presets-authoring'

export type PointResourceRead =
	Readonly<{ kind: 'workspace'; key: 'workspace'; resource: WorkspaceManifest; revision: ResourceRevision; diagnostics: readonly Diagnostic[]; inspection: WorkspaceInspection }>

/**
 * Application-facing selected-Workspace facade shared by HTTP/MCP/Workbench.
 *
 * View、Flow、Review、Locale、Asset、Product Kit、證據、交接匯出和需求覆蓋的操作隨後續階段的程式碼
 * 移出版控（D188），這裡只剩 Workspace manifest 的點讀取和 Access presets。
 */
export interface WorkspaceApplicationSession {
	readPointResource(kind: PointResourceKind, key: string): Promise<PointResourceRead | undefined>
	readAccessPresets(): Promise<AccessPresetsRead>
	updateAccessPresets(command: UpdateAccessPresetsCommand): Promise<AccessPresetsAuthoringResult>
}

/** Transports never reach into FileNativePersistence directly. */
export function createWorkspaceApplicationSession(persistence: FileNativePersistence): WorkspaceApplicationSession {
	const accessPresetsAuthoring = createAccessPresetsAuthoringService(persistence)

	async function readPointResource(kind: PointResourceKind, key: string): Promise<PointResourceRead | undefined> {
		if (!isValidPointResourceAddress({ kind, key })) return undefined
		const read = await persistence.workspace.readInspected()
		if (!read.resource || !read.revision) return undefined
		return { kind: 'workspace', key: 'workspace', resource: read.resource, revision: read.revision, diagnostics: read.diagnostics, inspection: read.inspection }
	}

	return {
		readPointResource,
		readAccessPresets: accessPresetsAuthoring.readAccessPresets,
		updateAccessPresets: accessPresetsAuthoring.updateAccessPresets,
	}
}
