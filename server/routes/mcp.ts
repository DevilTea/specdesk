import { hostHeaderValidationResponse, originValidationResponse } from '@modelcontextprotocol/server'
import { defineEventHandler, getRequestURL, getRequestWebStream, readRawBody, sendWebResponse, setResponseHeader, setResponseStatus, type H3Event } from 'h3'

import { projectStateRefusal } from '../../src/application/access/policy'
import { requestClientAddressOf, requestProjectState, sendAuthFailure } from '../../src/server/access/http'
import { getServerNetwork, LOOPBACK_HOSTNAMES } from '../../src/server/network-access'
import { MCP_WRITE_TOOLS, principalAuthInfo } from '../../src/mcp/server'
import { projectRefusal, PROJECT_STATE_HTTP_STATUS, type ProjectStateFlags } from '../../src/platform/projects/state'
import { getServerRuntime, transitionalProject } from '../../src/server/runtime'

/**
 * The Web Request handed to the SDK. Its URL is built on the origin the request gate matched,
 * never on `X-Forwarded-Host` or `X-Forwarded-Proto`, which h3's `toWebRequest` would trust (Rule
 * 01a12500-ba1c-7a07-8341-2a8b0691e8c5). A POST carries the body the route already read (P0-06); `headers-only`
 * builds one for the Host and Origin checks before the body is read.
 */
function webRequest(event: H3Event, body: Buffer | undefined | 'headers-only'): Request {
	const matched = event.context.specdeskOrigin?.origin
	const url = matched
		? new URL((event.node.req.originalUrl || event.path).replace(/^[/\\]+/gu, '/'), matched)
		: getRequestURL(event, { xForwardedHost: false, xForwardedProto: false })
	const payload = body === 'headers-only' ? undefined : body === undefined ? (event.method === 'GET' || event.method === 'HEAD' ? undefined : getRequestWebStream(event)) : new Uint8Array(body)
	return new Request(url, { duplex: 'half', method: event.method, headers: event.headers, ...(payload !== undefined ? { body: payload } : {}) } as RequestInit)
}

function stateRefusal(event: H3Event, state: ProjectStateFlags | null) {
	const refusal = state === null ? { code: 'project.not_found' as const, message: 'This project does not exist or was deleted, so its endpoints are gone.' } : projectRefusal(state, 'mcp.connect')
	if (!refusal) return undefined
	setResponseStatus(event, PROJECT_STATE_HTTP_STATUS[refusal.code])
	setResponseHeader(event, 'Cache-Control', 'no-store')
	return { status: 'blocked', code: refusal.code, message: refusal.message, diagnostics: [{ code: refusal.code, path: '/', message: refusal.message }] }
}

/** 過渡期專案目前的狀態，重新從資料庫讀（body 讀完之後）。 */
async function currentState(): Promise<ProjectStateFlags | null> {
	const runtime = getServerRuntime()
	if (runtime.transitionalProjectId === undefined) return null
	const state = await (await runtime.projectService()).projectState(runtime.transitionalProjectId)
	return state && !state.deleted ? state : null
}

/**
 * 呼叫會改變狀態的 tool、而專案目前的狀態不開放它時，回傳那個 tool 自己的拒絕格式（`isError` 的 tool 結果，
 * `structuredContent` 是 `project.archived` 等），不交給 MCP handler：封存之後的 context 已經沒有這個 tool，
 * 會回 JSON-RPC 的 `Method not found`。
 */
function writeToolRefusal(body: Buffer, state: ProjectStateFlags | null): unknown | undefined {
	let message: unknown
	try { message = JSON.parse(body.toString('utf8')) }
	catch { return undefined }
	if (typeof message !== 'object' || message === null || Array.isArray(message)) return undefined
	const { method, params, id } = message as { method?: unknown; params?: { name?: unknown }; id?: unknown }
	if (method !== 'tools/call' || typeof params?.name !== 'string' || !Object.hasOwn(MCP_WRITE_TOOLS, params.name)) return undefined
	const refusal = projectStateRefusal(MCP_WRITE_TOOLS[params.name]!, state ?? undefined)
	if (!refusal) return undefined
	const result = { status: 'blocked', key: 'locks', code: refusal.code, requiredKeys: [], message: refusal.message, diagnostics: [{ code: refusal.code, path: '/', message: refusal.message }] }
	return { jsonrpc: '2.0', id: id ?? null, result: { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result, isError: true } }
}

export default defineEventHandler(async (event) => {
	// 這裡只檢查標頭；body 之後才讀。
	const request = webRequest(event, 'headers-only')
	// The request gate plugin already enforces Host/Origin on every route, against the exact origin
	// the `Host` matched. The SDK HTTP handler is deliberately validation-free, so its own
	// (host-name-only) DNS-rebinding checks also stay directly in front of it, over the same allowlist.
	const hostnames = [...LOOPBACK_HOSTNAMES, ...getServerNetwork().origins.map(origin => origin.hostname)]
	const rejected = hostHeaderValidationResponse(request, hostnames)
		?? originValidationResponse(request, hostnames)
	if (rejected) return sendWebResponse(event, rejected)
	// 專案的狀態（P0-06，29 §8）：「設定中」一律回應「尚未設定」，已刪除時端點消失。其他狀態照常連線，工具清單
	// 只列這個狀態開放的工具（`src/mcp/server.ts`）。
	let state = requestProjectState(event)
	if (state !== undefined) {
		const refused = stateRefusal(event, state)
		if (refused) return refused
	}
	// The access guard verified `Authorization: Bearer <token>` (cookies are ignored on /mcp) and
	// attached the member principal; it reaches the per-request server factory through authInfo.
	// P0-07：只接受專案的 token（D186），principal 一定是 token 驗證的成員。
	const principal = event.context.specdeskPrincipal
	if (!principal || principal.type !== 'member' || principal.credential !== 'token') {
		const access = await (await transitionalProject()).access()
		const result = await access.authenticate({
			surface: 'mcp',
			authorization: event.node.req.headers.authorization,
			clientAddress: requestClientAddressOf(event),
			userAgent: event.node.req.headers['user-agent'],
			...(event.context.specdeskOrigin ? { origin: event.context.specdeskOrigin } : {}),
		})
		if (!result.ok) return sendAuthFailure(event, result, { mcp: true })
		event.context.specdeskPrincipal = result.principal
	}
	// POST 的 body 先讀完，再重新讀專案狀態、重新取得 context（P0-06）：body 送到之前專案可能已經封存，舊的 context
	// 也可能已經關閉。
	const body = event.method === 'POST' ? (await readRawBody(event, false)) ?? Buffer.alloc(0) : undefined
	if (state !== undefined && body !== undefined) {
		state = await currentState()
		const refused = stateRefusal(event, state)
		if (refused) return refused
		const toolRefusal = writeToolRefusal(body, state)
		if (toolRefusal) {
			setResponseHeader(event, 'Cache-Control', 'no-store')
			return toolRefusal
		}
	}
	const response = await (await transitionalProject()).mcp.fetch(webRequest(event, body), { authInfo: principalAuthInfo(event.context.specdeskPrincipal!, state ?? undefined) })
	return sendWebResponse(event, response)
})
