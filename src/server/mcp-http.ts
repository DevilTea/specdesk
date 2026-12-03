import type { McpHttpHandler } from '@modelcontextprotocol/server'
import { getRequestURL, sendWebResponse, setResponseHeader, setResponseStatus, type H3Event } from 'h3'

import { createSpecdeskMcpHttpHandler, mcpAuthInfo } from '../mcp/server'
import type { McpCallContext, McpServices } from '../mcp/tools'
import { PROJECT_STATE_HTTP_STATUS, projectRefusal } from '../platform/projects/state'
import type { OptionalModule } from '../platform/workspace/settings'
import { createSemanticService } from './projects/semantic'
import { onServerRuntimeClose, peekServerRuntime, type ServerRuntime } from './runtime'

/**
 * `/projects/<slug>/mcp` 的請求處理（P0-17；29 §1、§3、§8，D117、D186、D223）。存取守衛已經驗證這個專案的 Bearer token
 * （`access/http.ts` 的 `projectMcpPrincipal`，cookie 一律不看），把 token 的身分放在 `event.context.specdeskMcpToken`。
 *
 * 1. 只接受 POST（沒有 session，GET 的 SSE 串流和 DELETE 都不提供，D223）。
 * 2. body 最多 {@link MCP_BODY_MAX_BYTES}，超過時 413 `request.too_large` 加 `Connection: close`。超過之後繼續讀完丟掉（最多再讀
 *    {@link MCP_BODY_DRAIN_BYTES}、等 {@link MCP_BODY_DRAIN_MS}），client 才收得到 413，不是寫到一半被斷線。
 * 3. body 在這裡解析一次（UTF-8，開頭的 BOM 照 JSON 的規則去掉），解析的結果交給 SDK（`parsedBody`），SDK 不再自己解析，所以
 *    這裡的檢查和 SDK 看到的是同一個訊息。解析不了是 400 `-32700`；不接受 JSON-RPC batch 陣列和 `subscriptions/listen`
 *    （第 0 階段不提供訂閱，SDK 那一層的訂閱上限也是 0：撤銷的 token 不會留下開著的串流）。
 * 4. client 斷線時中止交給 SDK 的請求；runtime 關閉時關掉 handler。
 * 5. body 讀完之後讀專案目前的狀態：設定中回應「尚未設定」（409 `project.not_configured`，29 §6、§8），不存在或已刪除是 404。
 * 6. 模組讀專案預設分支上的設定（23 §2〔推得：D166〕）；讀不到、不合法或還沒有 Workspace 時只算核心（fail closed，D46、D82）。
 * 7. 交給 MCP handler（`src/mcp/server.ts`），身分和 HTTP 的 `actorOf` 一樣：擁有者透過這個 token、帶這次請求有效的權限。
 */

export const MCP_BODY_MAX_BYTES = 4 * 1024 * 1024
/** 超過上限之後最多再讀多少丟掉；再多就不等了，回應之後關掉連線。 */
export const MCP_BODY_DRAIN_BYTES = 16 * 1024 * 1024
export const MCP_BODY_DRAIN_MS = 5_000

const handlers = new WeakMap<ServerRuntime, McpHttpHandler>()

/** 伺服器 runtime 的服務接成的 MCP handler；每個 runtime 一個（測試會重新啟動 runtime）。 */
function handlerFor(runtime: ServerRuntime): McpHttpHandler {
	let handler = handlers.get(runtime)
	if (!handler) {
		const semantic = createSemanticService({ changeSets: () => runtime.changeSets })
		const services: McpServices = {
			projects: runtime.projectService,
			tokens: runtime.tokens,
			changeSets: () => runtime.changeSets,
			workspaceSettings: () => runtime.workspaceSettings,
			assets: () => runtime.assets,
			semantic: () => semantic,
		}
		const created = createSpecdeskMcpHttpHandler(services)
		handler = created
		handlers.set(runtime, created)
		onServerRuntimeClose(runtime, async function closeMcpHandler() { await created.close() })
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

/**
 * 讀 body，超過上限時回傳 undefined。超過之後不再保留內容，但繼續讀完丟掉（最多 {@link MCP_BODY_DRAIN_BYTES}、
 * {@link MCP_BODY_DRAIN_MS}），免得 client 還在送 body 時連線就被關掉、收不到 413。
 */
function readCappedBody(event: H3Event, max: number): Promise<Buffer | undefined> {
	const req = event.node.req
	const declared = Number(req.headers['content-length'])
	if (Number.isFinite(declared) && declared > max + MCP_BODY_DRAIN_BYTES) return Promise.resolve(undefined)
	return new Promise((resolve) => {
		const chunks: Buffer[] = []
		let size = 0
		let over = false
		let timer: NodeJS.Timeout | undefined
		const finish = (value: Buffer | undefined) => {
			if (timer) clearTimeout(timer)
			req.off('data', onData)
			req.off('end', onEnd)
			req.off('error', onError)
			resolve(value)
		}
		const startDraining = () => {
			over = true
			chunks.length = 0
			timer = setTimeout(() => {
				req.pause()
				finish(undefined)
			}, MCP_BODY_DRAIN_MS)
		}
		const onData = (chunk: Buffer | string) => {
			size += chunk.length
			if (!over && size > max) startDraining()
			if (!over) chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
			else if (size > max + MCP_BODY_DRAIN_BYTES) {
				req.pause()
				finish(undefined)
			}
		}
		const onEnd = () => finish(over ? undefined : Buffer.concat(chunks))
		const onError = () => finish(undefined)
		if (Number.isFinite(declared) && declared > max) startDraining()
		req.on('data', onData)
		req.on('end', onEnd)
		req.on('error', onError)
	})
}

const UTF8 = new TextDecoder('utf-8', { fatal: true })

/** body 解析成 JSON（UTF-8，開頭的 BOM 去掉；不合法的 UTF-8 算解析不了）；解析不了時 `ok` 是 false。 */
function parseBody(body: Buffer): Readonly<{ ok: true; value: unknown; text: string }> | Readonly<{ ok: false }> {
	try {
		const text = UTF8.decode(body)
		return { ok: true, value: JSON.parse(text) as unknown, text }
	}
	catch { return { ok: false } }
}

/**
 * 交給 SDK 的 Web Request：URL 用請求閘門比對到的 origin，不信任 `X-Forwarded-Host`、`X-Forwarded-Proto`。body 是解碼後
 * （去掉 BOM）的原文，不重新序列化：解析的結果另外用 `parsedBody` 交給 SDK，SDK 不再讀 body；很深但合法的 JSON 重新序列化
 * 時會用完 stack。
 */
function webRequest(event: H3Event, text: string): Request {
	const matched = event.context.specdeskOrigin?.origin
	const url = matched
		? new URL((event.node.req.originalUrl || event.path).replace(/^[/\\]+/gu, '/'), matched)
		: getRequestURL(event, { xForwardedHost: false, xForwardedProto: false })
	// client 斷線（回應還沒送完就關掉）時中止，SDK 結束這個請求。
	const controller = new AbortController()
	const response = event.node.res
	response.once('close', () => { if (!response.writableFinished) controller.abort() })
	const headers = new Headers(event.headers)
	headers.delete('content-length')
	return new Request(url, { method: 'POST', headers, body: text, signal: controller.signal })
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
	if (!body) {
		setResponseHeader(event, 'Connection', 'close')
		return refusal(event, 413, 'request.too_large', `An MCP request body is at most ${MCP_BODY_MAX_BYTES} bytes.`)
	}
	const parsed = parseBody(body)
	if (!parsed.ok) return jsonRpcError(event, 400, null, -32700, 'The request body is not valid JSON in UTF-8.')
	const message = parsed.value
	if (Array.isArray(message)) return jsonRpcError(event, 400, null, -32600, 'JSON-RPC batch requests are not supported; send one message per request.')
	if (typeof message !== 'object' || message === null) return jsonRpcError(event, 400, null, -32600, 'The request body must be one JSON-RPC message (a JSON object).')
	const record = message as Record<string, unknown>
	if (record.method === 'subscriptions/listen') return jsonRpcError(event, 200, record.id, -32601, 'specdesk MCP does not offer subscriptions in this version; list again to see changes.')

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
	const requestedTool = requestedToolOf(record)
	const response = await handlerFor(runtime).fetch(webRequest(event, parsed.text), { parsedBody: record, authInfo: mcpAuthInfo({ context, ...(requestedTool !== undefined ? { requestedTool } : {}) }) })
	setResponseHeader(event, 'Cache-Control', 'no-store')
	return sendWebResponse(event, response)
}
