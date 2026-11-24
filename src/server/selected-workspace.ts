import { resolve } from 'node:path'

import type { McpHttpHandler } from '@modelcontextprotocol/server'
import { createLeaseManager, type LeaseManager } from '../application/access/leases'
import { createChangeEventBus, publishCommits, publishLeaseChanges, type ChangeEventBus } from '../application/services/change-events'
import type { WorkspaceApplicationSession } from '../application/services/workspace-session'
import { createWorkspaceApplicationSession } from '../application/services/workspace-session'
import { createSpecdeskMcpHttpHandler } from '../mcp/server'
import { formatOriginHost } from './loopback-guard'
import { FileNativePersistence } from '../persistence/file-native'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../product/workspace-schema'
import { AccessService } from './access/service'
import { AccessStore, resolveSpecdeskHome } from './access/store'
import { createWorkspaceAccessPresetsReader } from './access/workspace-presets'
import { createEventStreamHub, type EventStreamHub } from './event-stream'

export type SelectedWorkspaceServerRuntime = Readonly<{
	root: string
	serverOrigin: string
	persistence: FileNativePersistence
	app: WorkspaceApplicationSession
	leases: LeaseManager
	/** The Workspace's roster and authentication, opened (and created if needed) once per process. */
	access(): Promise<AccessService>
	mcp: McpHttpHandler
	/**
	 * The change events of every committed write, lease change and roster change (Feature "Live
	 * refresh"), and the `GET /api/events` streams that carry them.
	 */
	events: ChangeEventBus
	eventStreams: EventStreamHub
	close(): Promise<void>
}>

let selectedRuntime: SelectedWorkspaceServerRuntime | undefined
let configuredServerOrigin: string | undefined

export type SelectedWorkspaceRuntimeOptions = Readonly<{
	serverOrigin?: string
	specdeskHome?: string
}>

let configuredRuntimeOptions: SelectedWorkspaceRuntimeOptions | undefined

/** Test-only: the options the process-wide runtime is created with; call before the first `getSelectedWorkspaceServerRuntime`. */
export function configureSelectedWorkspaceRuntime(options: SelectedWorkspaceRuntimeOptions | undefined): void {
	configuredRuntimeOptions = options
}

export function setInternalServerOrigin(origin: string): void {
	configuredServerOrigin = origin
}

export function resolveInternalServerOrigin(): string {
	if (configuredServerOrigin) return configuredServerOrigin
	if (process.env.SPECDESK_SERVER_ORIGIN) return process.env.SPECDESK_SERVER_ORIGIN
	const port = process.env.NITRO_PORT || process.env.PORT || '3000'
	const host = process.env.NITRO_HOST || process.env.HOST || '127.0.0.1'
	const normalizedHost = (host === '0.0.0.0' || host === '::' || host === '') ? '127.0.0.1' : host
	return `http://${formatOriginHost(normalizedHost)}:${port}`
}

export function createSelectedWorkspaceServerRuntime(
	root: string,
	options?: SelectedWorkspaceRuntimeOptions,
): SelectedWorkspaceServerRuntime {
	const selectedRoot = resolve(root)
	const persistence = new FileNativePersistence({
		root: selectedRoot,
		schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY,
	})
	const serverOrigin = options?.serverOrigin ?? resolveInternalServerOrigin()
	const leases = createLeaseManager()
	let accessService: AccessService | undefined
	const events = createChangeEventBus()
	const app = createWorkspaceApplicationSession(persistence)
	// Every committed write (HTTP and MCP alike) and every lease change becomes a change event.
	const stopCommitEvents = publishCommits(events, persistence)
	const stopLeaseEvents = publishLeaseChanges(events, leases)
	const eventStreams = createEventStreamHub({
		bus: events,
		credentialKeys: principal => accessService?.credentialKeys(principal),
		// Leases end lazily, and the CLI edits the roster on disk: look at both on every heartbeat,
		// so an expired lease and a roster change made outside this server still emit.
		onHeartbeat: async () => {
			leases.list()
			await accessService?.refresh()
		},
	})
	let pending: Promise<AccessService> | undefined
	function access(): Promise<AccessService> {
		pending ??= (async () => {
			const store = (await AccessStore.open({ workspaceRoot: selectedRoot, home: options?.specdeskHome ?? resolveSpecdeskHome(), create: true }))!
			accessService = new AccessService({ store, leases, presets: createWorkspaceAccessPresetsReader(selectedRoot, persistence.layout) })
			// A roster change emits `access.changed`; any access change re-checks the open streams.
			accessService.onChange((change) => {
				if (change.roster) events.publish({ type: 'access.changed' })
				eventStreams.revalidate()
			})
			return accessService
		})()
		return pending
	}
	const mcp = createSpecdeskMcpHttpHandler(app, { leases })
	return Object.freeze({
		root: selectedRoot,
		serverOrigin,
		persistence,
		app,
		leases,
		access,
		mcp,
		events,
		eventStreams,
		async close() {
			eventStreams.close()
			stopCommitEvents()
			stopLeaseEvents()
			await accessService?.flushUsage()
			await mcp.close()
		},
	})
}

/**
 * Process-wide composition root for the one Workspace explicitly selected by the CLI dev command.
 * The environment variable is internal CLI-to-Nitro plumbing, not persisted configuration.
 */
export function getSelectedWorkspaceServerRuntime(): SelectedWorkspaceServerRuntime {
	const configuredRoot = process.env.SPECDESK_WORKSPACE_ROOT
	if (!configuredRoot)
		throw new Error('SPECDESK_WORKSPACE_ROOT is required for selected-Workspace server routes. Start the server with specdesk dev --workspace <dir>.')
	const selectedRoot = resolve(configuredRoot)
	if (selectedRuntime && selectedRuntime.root !== selectedRoot)
		throw new Error('A specdesk server process cannot switch its selected Workspace root after startup.')
	selectedRuntime ??= createSelectedWorkspaceServerRuntime(selectedRoot, configuredRuntimeOptions)
	return selectedRuntime
}

export async function closeSelectedWorkspaceServerRuntime(): Promise<void> {
	const runtime = selectedRuntime
	selectedRuntime = undefined
	if (runtime) await runtime.close()
}
