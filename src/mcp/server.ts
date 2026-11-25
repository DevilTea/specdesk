import { McpServer, ProtocolError, ProtocolErrorCode, ResourceNotFoundError, createMcpHandler, type AuthInfo, type McpHttpHandler, type ReadResourceResult } from '@modelcontextprotocol/server'
import packageJson from '../../package.json' with { type: 'json' }
import { z } from 'zod'

import type { WorkspaceApplicationSession } from '../application/services/workspace-session'
import { LOCKABLE_KINDS, MAX_ACQUIRE_RESOURCES, type LeaseManager } from '../application/access/leases'
import { memberLabelName } from '../application/access/labels'
import type { Principal } from '../application/access/principal'
import { effectiveKeys } from '../application/access/policy'
import { createScopedWorkspaceSession, type ScopedWorkspaceSession } from '../application/access/scoped-session'
import { isPersistenceBusyError, persistenceBusyResult } from '../persistence/busy'
import { parsePointResourceUri, pointResourceUri } from './resource-uri'

/*
 * MCP 伺服器骨架。View、Flow、Review、Locale、Asset、Product Kit、證據、交接匯出和需求覆蓋的
 * Tool 與 Resource 隨後續階段的程式碼移出版控（D188）；留下 Workspace manifest 的 Resource 和
 * 編輯租約的 Tool，P0-17 依 RFC 重建。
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
 * Token never lists a `humanOnly` key.
 */
export function specdeskMcpInstructions(principal: Principal): string {
	const keys = effectiveKeys(principal)
	const identity = principal.type === 'member'
		? `Authenticated as ${principal.nickname} (${principal.kind}, ${memberLabelName(principal.label)}). Your effective permission keys: ${keys.length > 0 ? keys.join(', ') : 'none'}.`
		: principal.type === 'system' ? `Authenticated as ${principal.id}.` : `Authenticated as the platform account ${principal.account.username}, not a member of this Workspace.`
	return `${identity} Tools your permission keys do not allow refuse with auth.scope_denied naming the missing keys (requiredKeys). ${LEASE_RECIPE}`
}

export function createSpecdeskMcpServer(app: ScopedWorkspaceSession): McpServer {
	const server = mapPersistenceBusy(new McpServer({ name: 'specdesk', version: packageJson.version }, { instructions: specdeskMcpInstructions(app.principal) }))
	server.registerResource(
		'workspace',
		pointResourceUri({ kind: 'workspace', key: 'workspace' }),
		{ title: 'Selected specdesk Workspace', mimeType: 'application/json' },
		async uri => resourceResult(app, uri),
	)
	server.registerTool(
		'acquire_lock',
		{
			title: 'Acquire specdesk edit leases',
			description: `Take (or renew) 5-minute edit leases on 1-${MAX_ACQUIRE_RESOURCES} resources, all or nothing. Lockable kinds: view, flow, locale, asset, workspace (key "workspace"), product-kit (key "product-kit"). Returns { status: "acquired", leases } or { status: "locked", locks } naming each conflicting holder and expiry. ${LEASE_RECIPE}`,
			inputSchema: acquireLockSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async (input) => {
			const outcome = app.acquireLeases(input)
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

	return server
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

/** The `authInfo.extra` key carrying the verified principal from the route into the per-request factory. */
export const PRINCIPAL_AUTH_INFO_KEY = 'specdeskPrincipal'

export function principalFromAuthInfo(authInfo: AuthInfo | undefined): Principal | undefined {
	const candidate = authInfo?.extra?.[PRINCIPAL_AUTH_INFO_KEY] as Principal | undefined
	return candidate && (candidate.type === 'member' || candidate.type === 'system') ? candidate : undefined
}

/** `authInfo` for a verified principal: the plaintext token is never handed to the SDK (`token: "<redacted>"`). */
export function principalAuthInfo(principal: Principal): AuthInfo {
	return {
		token: '<redacted>',
		clientId: principal.type === 'member' ? principal.memberId : principal.type === 'system' ? principal.id : `account:${principal.account.id}`,
		scopes: [...effectiveKeys(principal)],
		extra: { [PRINCIPAL_AUTH_INFO_KEY]: principal },
	}
}

/**
 * Stateless per-request MCP handler. The caller verifies the bearer token first and passes the
 * principal through `fetch(request, { authInfo })`; a request without one is answered 401 here
 * too, so no code path can reach a tool unauthenticated.
 */
export function createSpecdeskMcpHttpHandler(app: WorkspaceApplicationSession, options: Readonly<{ leases: LeaseManager }>): McpHttpHandler {
	const inner = createMcpHandler((ctx) => {
		const principal = principalFromAuthInfo(ctx.authInfo)
		if (!principal || principal.type !== 'member') throw new Error('MCP request reached the server factory without an authenticated member.')
		return createSpecdeskMcpServer(createScopedWorkspaceSession(app, principal, { transport: 'mcp', leases: options.leases }))
	})
	return {
		...inner,
		fetch: async (request, requestOptions) => {
			const principal = principalFromAuthInfo(requestOptions?.authInfo)
			if (!principal || principal.type !== 'member') {
				const message = 'MCP requires a member bearer token. Create a token with `specdesk token create --workspace <dir> --member <agent>` and send it as `Authorization: Bearer <token>`.'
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
