import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'

import type { McpHttpHandler } from '@modelcontextprotocol/server'
import { createLeaseManager, type LeaseManager } from '../application/access/leases'
import { createChangeEventBus, publishCommits, publishLeaseChanges, type ChangeEventBus } from '../application/services/change-events'
import type { WorkspaceApplicationSession } from '../application/services/workspace-session'
import { createWorkspaceApplicationSession } from '../application/services/workspace-session'
import { createSpecdeskMcpHttpHandler } from '../mcp/server'
import { formatOriginHost } from './loopback-guard'
import { FileNativePersistence } from '../persistence/file-native'
import { checkGitWorkTree, gitRequiredMessage } from '../persistence/git'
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
		...selectedWorkspacePlacement(selectedRoot),
		// 交易日誌放在服務資料目錄（D115）；P0-08 改成傳專案的子目錄。
		dataDirectory: options?.specdeskHome ?? resolveSpecdeskHome(),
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
 * 選定的 Workspace 在哪個 worktree：Git 的 top level 是 worktree 根目錄，Workspace 路徑是相對於它的
 * 路徑（Git 是必要條件，server plugin 啟動前已經檢查）。這是單一 Workspace server 的過渡做法，P0-08
 * 改成由專案的 runtime 直接給 worktree 和 G0 指定的 Workspace 路徑。
 */
function selectedWorkspacePlacement(selectedRoot: string): Readonly<{ worktreeRoot: string; workspacePath: string }> {
	const git = checkGitWorkTree(selectedRoot)
	if (!git.ok) throw new Error(`specdesk: ${gitRequiredMessage(git.message)}`)
	const worktreeRoot = realOrResolved(git.toplevel)
	const workspacePath = relative(worktreeRoot, realOrResolved(selectedRoot)).split(sep).join('/')
	if (workspacePath === '..' || workspacePath.startsWith('../') || isAbsolute(workspacePath))
		throw new Error(`specdesk: the selected Workspace ${selectedRoot} is not inside its Git work tree ${worktreeRoot}.`)
	return { worktreeRoot, workspacePath }
}

function realOrResolved(path: string): string {
	try { return realpathSync.native(path) }
	catch { return resolve(path) }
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
