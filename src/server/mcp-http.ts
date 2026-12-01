import type { McpHttpHandler } from '@modelcontextprotocol/server'
import { getRequestURL, sendWebResponse, setResponseHeader, setResponseStatus, type H3Event } from 'h3'

import { createSpecdeskMcpHttpHandler, mcpAuthInfo } from '../mcp/server'
import type { McpCallContext, McpServices } from '../mcp/tools'
import { PROJECT_STATE_HTTP_STATUS, projectRefusal } from '../platform/projects/state'
import type { OptionalModule } from '../platform/workspace/settings'
import { getTokenService } from './platform-tokens'
import { peekServerRuntime, type ServerRuntime } from './runtime'

/**
 * `/projects/<slug>/mcp` 的請求處理（P0-17；29 §1、§3、§8，D117、D186、D223）。存取守衛已經驗證這個專案的 Bearer token
 * （`access/http.ts` 的 `projectMcpPrincipal`，cookie 一律不看），把 token 的身分放在 `event.context.specdeskMcpToken`。
 *
 * 1. 只接受 POST（沒有 session，GET 的 SSE 串流和 DELETE 都不提供，D223）。
 * 2. body 最多 {@link MCP_BODY_MAX_BYTES}，超過時 413 `request.too_large`，讀之前先看 `Content-Length`。
 * 3. 不接受 JSON-RPC batch 陣列和 `subscriptions/listen`（第 0 階段不提供訂閱：撤銷的 token 不會留下開著的串流）。
 * 4. body 讀完之後讀專案目前的狀態：設定中回應「尚未設定」（409 `project.not_configured`，29 §6、§8），不存在或已刪除是 404。
 * 5. 模組讀專案預設分支上的設定（23 §2〔推得：D166〕）；讀不到、不合法或還沒有 Workspace 時只算核心（fail closed，D46、D82）。
 * 6. 交給 MCP handler（`src/mcp/server.ts`），身分和 HTTP 的 `actorOf` 一樣：擁有者透過這個 token、帶這次請求有效的權限。
 */

export const MCP_BODY_MAX_BYTES = 4 * 1024 * 1024

const handlers = new WeakMap<ServerRuntime, McpHttpHandler>()

/** 伺服器 runtime 的服務接成的 MCP handler；每個 runtime 一個（測試會重新啟動 runtime）。 */
function handlerFor(runtime: ServerRuntime): McpHttpHandler {
	let handler = handlers.get(runtime)
	if (!handler) {
		const services: McpServices = {
			projects: runtime.projectService,
			tokens: getTokenService,
			changeSets: () => runtime.changeSets,
			workspaceSettings: () => runtime.workspaceSettings,
		}
		handler = createSpecdeskMcpHttpHandler(services)
		handlers.set(runtime, handler)
	}
	return handler
}

function json(event: H3Event, status: number, body: unknown) {
	setResponseStatus(event, status)
	setResponseHeader(event, 'Cache-Control', 'no-store')
	setResponseHeader(event, 'Content-Type', 'application/json')
	return body
}

function refusal(event: H3Event, status: number, code: string, message: string, path = '/') {
	return json(event, status, { status: status === 404 ? 'not_found' : status === 413 || status === 400 ? 'invalid' : 'blocked', code, message, diagnostics: [{ code, path, message }] })
}

function jsonRpcError(event: H3Event, status: number, id: unknown, code: number, message: string) {
	return json(event, status, { jsonrpc: '2.0', id: id ?? null, error: { code, message } })
}

/** 讀 body，超過上限時回傳 undefined（不再讀下去）。 */
async function readCappedBody(event: H3Event, max: number): Promise<Buffer | undefined> {
	const declared = Number(event.node.req.headers['content-length'])
	if (Number.isFinite(declared) && declared > max) return undefined
	const chunks: Buffer[] = []
	let size = 0
	for await (const chunk of event.node.req as AsyncIterable<Buffer | string>) {
		const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
		size += buffer.length
		if (size > max) return undefined
		chunks.push(buffer)
	}
	return Buffer.concat(chunks)
}

/**
 * 交給 SDK 的 Web Request：URL 用請求閘門比對到的 origin，不信任 `X-Forwarded-Host`、`X-Forwarded-Proto`；body 是已經讀好的。
 */
function webRequest(event: H3Event, body: Buffer): Request {
	const matched = event.context.specdeskOrigin?.origin
	const url = matched
		? new URL((event.node.req.originalUrl || event.path).replace(/^[/\\]+/gu, '/'), matched)
		: getRequestURL(event, { xForwardedHost: false, xForwardedProto: false })
	return new Request(url, { method: 'POST', headers: event.headers, body: new Uint8Array(body) })
}

/** `tools/call` 呼叫的工具名稱；不是 `tools/call` 時是 undefined。 */
function requestedToolOf(message: Record<string, unknown>): string | undefined {
	const params = message.params as { name?: unknown } | undefined
	return message.method === 'tools/call' && typeof params?.name === 'string' ? params.name : undefined
}

async function enabledModules(runtime: ServerRuntime, projectId: string): Promise<readonly OptionalModule[]> {
	try {
		const read = await runtime.workspaceSettings.projectSettings(projectId)
		return read.state === 'valid' ? read.settings.modules : []
	}
	catch {
		return []
	}
}

export async function handleProjectMcp(event: H3Event): Promise<unknown> {
	const token = event.context.specdeskMcpToken
	// 存取守衛一定先驗證；沒有時（路徑寫法沒有被守衛認出來）一律拒絕，不會不經驗證碰到工具。
	if (!token) {
		setResponseHeader(event, 'WWW-Authenticate', 'Bearer realm="specdesk"')
		return refusal(event, 401, 'auth.required', 'MCP requires a bearer token of this project, sent as `Authorization: Bearer <token>`.', '/headers/authorization')
	}
	if (event.method !== 'POST') {
		setResponseHeader(event, 'Allow', 'POST')
		return jsonRpcError(event, 405, null, -32600, 'specdesk MCP serves POST only: it has no sessions, so there is no GET stream and no DELETE (D223).')
	}
	const body = await readCappedBody(event, MCP_BODY_MAX_BYTES)
	if (!body) return refusal(event, 413, 'request.too_large', `An MCP request body is at most ${MCP_BODY_MAX_BYTES} bytes.`)
	let message: unknown
	try { message = JSON.parse(body.toString('utf8')) }
	catch { message = undefined }
	if (Array.isArray(message)) return jsonRpcError(event, 400, null, -32600, 'JSON-RPC batch requests are not supported; send one message per request.')
	const record = typeof message === 'object' && message !== null ? message as Record<string, unknown> : undefined
	if (record?.method === 'subscriptions/listen') return jsonRpcError(event, 200, record.id, -32601, 'specdesk MCP does not offer subscriptions in this version; list again to see changes.')

	const runtime = peekServerRuntime()
	if (!runtime) throw new Error('The server runtime has not been started.')
	const state = await (await runtime.projectService()).projectState(token.projectId)
	if (!state || state.deleted) return refusal(event, 404, 'project.not_found', 'This project does not exist or was deleted, so its endpoints are gone.')
	const refused = projectRefusal(state, 'mcp.connect')
	if (refused) return refusal(event, PROJECT_STATE_HTTP_STATUS[refused.code], refused.code, refused.message)

	const { identity } = token
	const context: McpCallContext = {
		projectId: token.projectId,
		slug: token.slug,
		actor: { kind: 'account', accountId: identity.account.id, via: { tokenId: identity.tokenId, projectId: token.projectId, permissions: identity.permissions } },
		identity,
		state,
		modules: await enabledModules(runtime, token.projectId),
	}
	const requestedTool = record ? requestedToolOf(record) : undefined
	const response = await handlerFor(runtime).fetch(webRequest(event, body), { authInfo: mcpAuthInfo({ context, ...(requestedTool !== undefined ? { requestedTool } : {}) }) })
	setResponseHeader(event, 'Cache-Control', 'no-store')
	return sendWebResponse(event, response)
}
