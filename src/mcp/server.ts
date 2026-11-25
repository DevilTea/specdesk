import { McpServer, ProtocolError, ProtocolErrorCode, ResourceNotFoundError, createMcpHandler, type AuthInfo, type McpHttpHandler, type ReadResourceResult } from '@modelcontextprotocol/server'
import packageJson from '../../package.json' with { type: 'json' }
import { z } from 'zod'

import type { WorkspaceApplicationSession } from '../application/services/workspace-session'
import { writeKeyForKind } from '../application/access/keys'
import { LOCKABLE_KINDS, MAX_ACQUIRE_RESOURCES, type LeaseManager } from '../application/access/leases'
import { memberLabelName } from '../application/access/labels'
import type { Principal } from '../application/access/principal'
import { effectiveKeys, type AccessOperation } from '../application/access/policy'
import { createScopedWorkspaceSession, type ScopedWorkspaceSession, type ScopedWriteGuard } from '../application/access/scoped-session'
import { isPersistenceBusyError, persistenceBusyResult } from '../persistence/busy'
import { projectAllows, type ProjectStateFlags } from '../platform/projects/state'
import { parsePointResourceUri, pointResourceUri } from './resource-uri'

/*
 * MCP 伺服器骨架。View、Flow、Review、Locale、Asset、Product Kit、證據、交接匯出和需求覆蓋的
 * Tool 與 Resource 隨後續階段的程式碼移出版控（D188）；留下 Workspace manifest 的 Resource 和
 * 編輯租約的 Tool，P0-17 依 RFC 重建。
 *
 * P0-06：只列專案目前的狀態開放的工具（29 §8）：例如封存中的專案只列讀取的 Resource，租約的 Tool 不出現。
 * 「設定中」的專案在路由就回應「尚未設定」（`server/routes/mcp.ts`），不會到這裡。
 */

const leaseResourcesSchema = z.array(z.object({
	kind: z.enum(LOCKABLE_KINDS),
	key: z.string().min(1),
}).strict()).min(1).max(MAX_ACQUIRE_RESOURCES)

const acquireLockSchema = z.object({ resources: leaseResourcesSchema }).strict()
const releaseLockSchema = z.object({ resources: leaseResourcesSchema.optional() }).strict()

export const LEASE_RECIPE = 'Edit leases: acquire_lock takes (or renews) a 5-minute lease on each resource you name; another agent asking for it gets status "locked" (resource.locked) with your nickname and expiry. Call acquire_lock again as a heartbeat before a long pause, and finish with release_lock and no arguments. Leases never replace expectedRevision: a conflict still means re-read.'

/**
 * Per-request server instructions (Clause 01a11485-f6ea-7918-bd58-0cdca6d0c432): the Agent learns
 * its identity, label and effective permission keys without a new tool (Discussion #140, decision
 * 12). The keys are the ones that take effect on this credential (`effectiveKeys`), so a bearer
 * Token never lists a `humanOnly` key. P0-07：MCP 只接受專案的 token（D186）；Agent token 和個人 token 都不帶 humanOnly 的
 * 過渡期 key，Agent token 另外永遠拿不到不能授予 Agent token 的專案權限（22 §1.2）。
 */
export function specdeskMcpInstructions(principal: Principal): string {
	const keys = effectiveKeys(principal)
	const identity = principal.type === 'member'
		? `Authenticated as ${principal.nickname} (${principal.kind}, ${memberLabelName(principal.label)}). Your effective permission keys: ${keys.length > 0 ? keys.join(', ') : 'none'}.`
		: principal.type === 'system' ? `Authenticated as ${principal.id}.` : `Authenticated as the platform account ${principal.account.username}, not a member of this project.`
	return `${identity} Tools your permission keys do not allow refuse with auth.scope_denied naming the missing keys (requiredKeys). ${LEASE_RECIPE}`
}

export function createSpecdeskMcpServer(app: ScopedWorkspaceSession, options: Readonly<{ project?: ProjectStateFlags }> = {}): McpServer {
	const server = mapPersistenceBusy(new McpServer({ name: 'specdesk', version: packageJson.version }, { instructions: specdeskMcpInstructions(app.principal) }))
	// 沒有給專案狀態時（沒有平台資料庫的測試）全部列出。
	const open = (operation: Parameters<typeof projectAllows>[1]) => options.project === undefined || projectAllows(options.project, operation)
	if (open('content.read')) registerReadSurface(server, app)
	if (open('content.write')) registerLeaseTools(server, app)
	return server
}

function registerReadSurface(server: McpServer, app: ScopedWorkspaceSession): void {
	server.registerResource(
		'workspace',
		pointResourceUri({ kind: 'workspace', key: 'workspace' }),
		{ title: 'Selected specdesk Workspace', mimeType: 'application/json' },
		async uri => resourceResult(app, uri),
	)
}

function registerLeaseTools(server: McpServer, app: ScopedWorkspaceSession): void {
	server.registerTool(
		'acquire_lock',
		{
			title: 'Acquire specdesk edit leases',
			description: `Take (or renew) 5-minute edit leases on 1-${MAX_ACQUIRE_RESOURCES} resources, all or nothing. Lockable kinds: view, flow, locale, asset, workspace (key "workspace"), product-kit (key "product-kit"). Returns { status: "acquired", leases } or { status: "locked", locks } naming each conflicting holder and expiry. ${LEASE_RECIPE}`,
			inputSchema: acquireLockSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async (input) => {
			// 寫入閘門裡、最後一刻重新檢查專案狀態（P0-06）：連線時開放、封存之後的呼叫照樣拒絕。P0-07：也用當下的權限重新
			// 檢查每個種類的撰寫權限（例如 workspace 要 config.write）。
			const rosterKeys = [...new Set(input.resources.flatMap(resource => writeKeyForKind(resource.kind) ?? []))]
			const outcome = await app.guard('acquireLeases', 'locks', () => app.acquireLeases(input), rosterKeys)
			return {
				content: [{ type: 'text' as const, text: JSON.stringify(outcome) }],
				structuredContent: outcome,
				...(outcome.status === 'acquired' ? {} : { isError: true }),
			}
		},
	)

	server.registerTool(
		'release_lock',
		{
			title: 'Release specdesk edit leases',
			description: 'Release your edit leases on the listed resources, or all of them when resources is omitted. Idempotent: releasing what you do not hold is a no-op. Returns the released list.',
			inputSchema: releaseLockSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async (input) => {
			const outcome = await app.releaseLeases(input)
			return {
				content: [{ type: 'text' as const, text: JSON.stringify(outcome) }],
				structuredContent: outcome,
				...(outcome.status === 'released' ? {} : { isError: true }),
			}
		},
	)
}

/**
 * Every tool and resource callback registered on `server` answers a persistence lock timeout with
 * the coded, retryable `persistence.busy` instead of an opaque failure: a tool returns it as an
 * error result (`structuredContent.code`), a resource read as a JSON-RPC internal error whose data
 * is the same result.
 */
function mapPersistenceBusy(server: McpServer): McpServer {
	type Callback = (...args: unknown[]) => unknown
	const registerTool = server.registerTool.bind(server) as (...args: unknown[]) => unknown
	const registerResource = server.registerResource.bind(server) as (...args: unknown[]) => unknown
	const guard = (callback: Callback, onBusy: () => unknown): Callback => async (...args) => {
		try {
			return await callback(...args)
		}
		catch (error) {
			if (!isPersistenceBusyError(error)) throw error
			return onBusy()
		}
	}
	server.registerTool = ((...args: unknown[]) => {
		const callback = args.pop() as Callback
		return registerTool(...args, guard(callback, () => {
			const busy = persistenceBusyResult()
			return { content: [{ type: 'text' as const, text: JSON.stringify(busy) }], structuredContent: busy, isError: true }
		}))
	}) as typeof server.registerTool
	server.registerResource = ((...args: unknown[]) => {
		const callback = args.pop() as Callback
		return registerResource(...args, guard(callback, () => {
			const busy = persistenceBusyResult()
			throw new ProtocolError(ProtocolErrorCode.InternalError, `${busy.code}: ${busy.message}`, busy)
		}))
	}) as typeof server.registerResource
	return server
}

/**
 * 會改變狀態的 tool 和它對應的過渡期操作（P0-06）。路由在 body 讀完之後重新讀專案狀態：專案已經封存時，這些 tool 的
 * 呼叫直接回傳專案狀態的拒絕（`project.archived` 等），不交給已經沒有這個 tool 的 context（`server/routes/mcp.ts`）。
 */
export const MCP_WRITE_TOOLS: Readonly<Record<string, AccessOperation>> = Object.freeze({ acquire_lock: 'acquireLeases' })

/** The `authInfo.extra` key carrying the verified principal from the route into the per-request factory. */
export const PRINCIPAL_AUTH_INFO_KEY = 'specdeskPrincipal'
/** 專案目前的狀態（P0-06）跟著 principal 一起交給每個請求的 factory。 */
export const PROJECT_STATE_AUTH_INFO_KEY = 'specdeskProjectState'

export function projectStateFromAuthInfo(authInfo: AuthInfo | undefined): ProjectStateFlags | undefined {
	return authInfo?.extra?.[PROJECT_STATE_AUTH_INFO_KEY] as ProjectStateFlags | undefined
}

export function principalFromAuthInfo(authInfo: AuthInfo | undefined): Principal | undefined {
	const candidate = authInfo?.extra?.[PRINCIPAL_AUTH_INFO_KEY] as Principal | undefined
	return candidate && (candidate.type === 'member' || candidate.type === 'system') ? candidate : undefined
}

/** `authInfo` for a verified principal: the plaintext token is never handed to the SDK (`token: "<redacted>"`). */
export function principalAuthInfo(principal: Principal, project?: ProjectStateFlags): AuthInfo {
	return {
		token: '<redacted>',
		clientId: principal.type === 'member' ? principal.memberId : principal.type === 'system' ? principal.id : `account:${principal.account.id}`,
		scopes: [...effectiveKeys(principal)],
		extra: { [PRINCIPAL_AUTH_INFO_KEY]: principal, ...(project ? { [PROJECT_STATE_AUTH_INFO_KEY]: project } : {}) },
	}
}

/**
 * Stateless per-request MCP handler. The caller verifies the bearer token first and passes the
 * principal through `fetch(request, { authInfo })`; a request without one is answered 401 here
 * too, so no code path can reach a tool unauthenticated.
 */
export function createSpecdeskMcpHttpHandler(app: WorkspaceApplicationSession, options: Readonly<{ leases: LeaseManager; writeGuard?: (principal: Principal) => ScopedWriteGuard }>): McpHttpHandler {
	const inner = createMcpHandler((ctx) => {
		const principal = principalFromAuthInfo(ctx.authInfo)
		if (!principal || principal.type !== 'member') throw new Error('MCP request reached the server factory without an authenticated member.')
		const project = projectStateFromAuthInfo(ctx.authInfo)
		return createSpecdeskMcpServer(createScopedWorkspaceSession(app, principal, {
			transport: 'mcp',
			leases: options.leases,
			...(project ? { project } : {}),
			...(options.writeGuard ? { writeGuard: options.writeGuard(principal) } : {}),
		}), project ? { project } : {})
	})
	return {
		...inner,
		fetch: async (request, requestOptions) => {
			const principal = principalFromAuthInfo(requestOptions?.authInfo)
			if (!principal || principal.type !== 'member') {
				const message = 'MCP requires a bearer token of this project. Create one in the Workbench (or POST /api/projects/<slug>/tokens while signed in) and send it as `Authorization: Bearer <token>`.'
				return new Response(JSON.stringify({ status: 'rejected', code: 'auth.required', message, diagnostics: [{ code: 'auth.required', path: '/headers/authorization', message }] }), {
					status: 401,
					headers: { 'content-type': 'application/json', 'www-authenticate': 'Bearer realm="specdesk"', 'cache-control': 'no-store' },
				})
			}
			return inner.fetch(request, requestOptions)
		},
	}
}

async function resourceResult(app: ScopedWorkspaceSession, uri: URL): Promise<ReadResourceResult> {
	const address = parsePointResourceUri(uri)
	if (!address) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Unsupported specdesk resource URI: ${uri.href}`)
	const read = await app.readPointResource(address.kind, address.key)
	if (!read) throw new ResourceNotFoundError(uri.href, `specdesk resource not found: ${uri.href}`)
	return {
		contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(read) }],
	}
}
