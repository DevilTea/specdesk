import { McpServer, createMcpHandler, type AuthInfo, type CallToolResult, type McpHttpHandler, type StandardSchemaWithJSON } from '@modelcontextprotocol/server'
import { z } from 'zod'
import packageJson from '../../package.json' with { type: 'json' }

import { diagnostics } from '../logging/diagnostics'
import { isPersistenceBusyError, persistenceBusyResult } from '../persistence/busy'
import { parseHttpPayload } from '../server/authoring-http'
import { COUNTED_WRITE_TOOLS } from '../platform/rejections/counts'
import { projectErrorReply } from '../server/project-error-body'
import { countRefusal } from '../server/rejection-counts'
import { isRuntimeClosedError, runtimeClosedResult } from '../server/runtime-closed'
import { MCP_TOOLS, RENAMED_MCP_TOOLS, renamedToolRefusal, toolCallRefusal, toolListed, type McpCallContext, type McpServices, type McpTool } from './tools'

/**
 * 依專案的 MCP 伺服器（P0-17；24 §1、29 §1、§3、§8；D46、D117、D122、D186、D223）。端點是 `/projects/<slug>/mcp`
 * （`server/routes/projects/[slug]/mcp.ts`），驗證在存取守衛（`src/server/access/http.ts`），請求的處理在
 * `src/server/mcp-http.ts`。
 *
 * - **沒有 session**（D223）：2026-07-28 版的協定每次呼叫是獨立的請求，SDK 的 `createMcpHandler` 每個請求呼叫一次
 *   factory；2025 年版的 client 走 SDK 的 stateless fallback。所以 token、權限、專案狀態和模組每次呼叫都重新判斷，撤銷的
 *   token 下一次呼叫就失敗。
 * - **工具清單**：每個請求只登記這次列出的工具（`toolListed`），再加上這次呼叫的那一個（`requestedTool`）：呼叫沒有列出的
 *   工具時得到有代碼的拒絕，不是 `Method not found`。改了名的舊工具（{@link RENAMED_MCP_TOOLS}）不列出，呼叫時得到 `tool.renamed`，
 *   訊息指向新名（D461）。
 * - **被拒的計數**（D283、D462、D480）：寫入工具（`COUNTED_WRITE_TOOLS`）被服務拒絕時記進計數表，不等它寫完；規則在
 *   `src/platform/rejections/counts.ts`。
 * - **結果**：成功時 `structuredContent` 是和 HTTP 回應一樣的 body；服務的錯誤是 `isError` 的結果，`structuredContent`
 *   和 HTTP 的錯誤 body 相同（`project-error-body.ts`）；輸入不合法時用 HTTP 的 `parseHttpPayload` 驗證，得到一模一樣的
 *   `malformed_payload`（每個問題一個診斷，帶 JSON Pointer）。SDK 只拿 schema 產生工具清單裡的 JSON Schema，不替我們驗證
 *   （{@link advertised}）。
 * - **只有 POST 一個 JSON-RPC 訊息**，`subscriptions/listen` 在路由就拒絕；SDK 這一層另外把訂閱數上限設成 0。
 */

/** `authInfo.extra` 裡放請求內容的 key。 */
export const MCP_CALL_AUTH_INFO_KEY = 'specdeskMcpCall'

/** 路由交給 factory 的內容：身分、專案狀態和模組，以及這次 `tools/call` 呼叫的工具名稱。 */
export type McpRequest = Readonly<{ context: McpCallContext; requestedTool?: string }>

export function mcpAuthInfo(request: McpRequest): AuthInfo {
	return {
		// token 字串不交給 SDK。
		token: '<redacted>',
		clientId: `token:${request.context.identity.tokenId}`,
		scopes: [...request.context.identity.permissions],
		extra: { [MCP_CALL_AUTH_INFO_KEY]: request },
	}
}

function requestOf(authInfo: AuthInfo | undefined): McpRequest | undefined {
	return authInfo?.extra?.[MCP_CALL_AUTH_INFO_KEY] as McpRequest | undefined
}

/** 給 Agent 的簡短說明：身分和邊界的細節在 `get_identity`。 */
export function specdeskMcpInstructions(context: McpCallContext): string {
	const who = context.identity.type === 'agent' ? `${context.identity.account.displayName}'s Agent (${context.identity.name})` : `${context.identity.account.displayName} via ${context.identity.name}`
	return [
		`specdesk project ${context.slug}, authenticated as ${who}.`,
		'Call get_identity first for your permissions and the authoring guidance of your roles.',
		'Every write lands in a change set: open one with open_change_set and pass its changeSetId to every write and change set tool; there is no default change set.',
		'Tools that read content name what they read with at: { branch } (a long-lived branch such as main; no change set needed) or { changeSetId }.',
		'When the work is done, mark_change_set_ready; people approve and merge in the Workbench, never through MCP.',
		'A refusal carries a code and diagnostics; auth.scope_denied names the missing permission keys (requiredKeys).',
	].join(' ')
}

function jsonResult(body: unknown, isError: boolean): CallToolResult {
	const structured = body as Record<string, unknown>
	return { content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: structured, ...(isError ? { isError: true } : {}) }
}

/**
 * 工具丟出的錯誤轉成 tool 結果：服務的錯誤和 HTTP 同一個 body，持久層忙是可以重試的 `persistence.busy`，讀取工具（`readOnly`）因為
 * 伺服器關閉而中斷是可以重試的 `project.runtime_closed`（D544），其他錯誤只記 log，回傳不帶內部細節的 `request.internal_error`。
 */
export function toolErrorResult(error: unknown, readOnly = false): CallToolResult {
	const reply = projectErrorReply(error)
	if (reply) return jsonResult(reply.body, true)
	if (isPersistenceBusyError(error)) return jsonResult(persistenceBusyResult(), true)
	if (readOnly && isRuntimeClosedError(error)) return jsonResult(runtimeClosedResult(), true)
	diagnostics.error(`specdesk: an MCP tool failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
	const message = 'The tool failed unexpectedly; the server logged the details. Try again, or ask the server operator.'
	return jsonResult({ status: 'error', code: 'request.internal_error', message, diagnostics: [{ code: 'request.internal_error', path: '/', message }] }, true)
}

/**
 * 交給 SDK 的 input schema：工具清單照樣用 zod schema 的 JSON Schema，但 SDK 的驗證什麼都不擋，驗證留給
 * `parseHttpPayload`（和 HTTP 同一個函式、同一個 body）。這樣輸入不合法的回應不依賴 SDK 的錯誤格式。
 */
export function advertised(schema: z.ZodObject): StandardSchemaWithJSON {
	const standard = schema['~standard'] as unknown as { jsonSchema: StandardSchemaWithJSON['~standard']['jsonSchema'] }
	return { '~standard': { version: 1, vendor: 'specdesk', validate: (value: unknown) => ({ value }), jsonSchema: standard.jsonSchema } } as StandardSchemaWithJSON
}

function registerTool(server: McpServer, definition: McpTool, context: McpCallContext, services: McpServices): void {
	server.registerTool(definition.name, {
		title: definition.title,
		description: definition.description,
		inputSchema: advertised(definition.input),
		annotations: { readOnlyHint: definition.readOnly, destructiveHint: definition.destructive ?? false, idempotentHint: definition.idempotent ?? definition.readOnly, openWorldHint: false },
	}, async (input: unknown) => {
		const refused = toolCallRefusal(definition, context)
		if (refused) return jsonResult(refused, true)
		const parsed = parseHttpPayload(definition.input, input ?? {})
		if (!parsed.ok) return jsonResult(parsed.result.body, true)
		try {
			return jsonResult(await definition.run(parsed.data as never, context, services), false)
		}
		catch (error) {
			// 寫入工具被服務拒絕時記進計數表（D283、D462）；HTTP 的寫入路由記同一個代碼（`runProjectRoute` 的 `countRejections`）。
			const reply = COUNTED_WRITE_TOOLS.has(definition.name) ? projectErrorReply(error) : undefined
			if (reply) countRefusal('write', { idOrSlug: context.projectId }, reply, services.rejections)
			return toolErrorResult(error, definition.readOnly)
		}
	})
}

/** 一個請求的 MCP 伺服器：列出的工具，加上這次呼叫的那一個（如果它在目錄裡）。 */
export function createSpecdeskMcpServer(request: McpRequest, services: McpServices, catalog: readonly McpTool[] = MCP_TOOLS): McpServer {
	const server = new McpServer({ name: 'specdesk', version: packageJson.version }, { instructions: specdeskMcpInstructions(request.context) })
	for (const definition of catalog) {
		if (toolListed(definition, request.context) || definition.name === request.requestedTool) registerTool(server, definition, request.context, services)
	}
	const renamedTo = request.requestedTool === undefined || !Object.hasOwn(RENAMED_MCP_TOOLS, request.requestedTool) ? undefined : RENAMED_MCP_TOOLS[request.requestedTool]
	if (renamedTo !== undefined && !catalog.some(definition => definition.name === request.requestedTool)) {
		const refused = renamedToolRefusal(request.requestedTool!, renamedTo)
		server.registerTool(request.requestedTool!, { description: refused.message, inputSchema: advertised(z.object({}).passthrough()) }, async () => jsonResult(refused, true))
	}
	return server
}

/**
 * 整個程序共用的 MCP handler（stateless）。呼叫端（`mcp-http.ts`）先驗證 token、讀好專案狀態和模組，透過
 * `fetch(request, { authInfo: mcpAuthInfo(…) })` 交進來；沒有的請求在這裡也是 401，沒有任何路徑能不經驗證碰到工具。
 */
export function createSpecdeskMcpHttpHandler(services: McpServices, catalog: readonly McpTool[] = MCP_TOOLS): McpHttpHandler {
	const inner = createMcpHandler((ctx) => {
		const request = requestOf(ctx.authInfo)
		if (!request) throw new Error('An MCP request reached the server factory without a verified token.')
		return createSpecdeskMcpServer(request, services, catalog)
	}, {
		// 第 0 階段不提供訂閱（D223）：路由已經拒絕 `subscriptions/listen`，SDK 這一層也一個都不開，撤銷的 token 不會留下開著的串流。
		maxSubscriptions: 0,
	})
	return {
		...inner,
		fetch: async (webRequest, options) => {
			if (!requestOf(options?.authInfo)) {
				const message = 'MCP requires a bearer token of this project, sent as `Authorization: Bearer <token>`.'
				return new Response(JSON.stringify({ status: 'rejected', code: 'auth.required', message, diagnostics: [{ code: 'auth.required', path: '/headers/authorization', message }] }), {
					status: 401,
					headers: { 'content-type': 'application/json', 'www-authenticate': 'Bearer realm="specdesk"', 'cache-control': 'no-store' },
				})
			}
			return inner.fetch(webRequest, options)
		},
	}
}
