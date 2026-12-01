/**
 * MCP 端點的路徑（P0-17；29 §1、§3，D117）：每個專案一個端點 `/projects/<slug>/mcp`。請求閘門（Origin 一律檢查，GET 也一樣）
 * 和存取守衛（只接受 Bearer token）都用這裡的判斷，路徑寫法不同（重複的 `/`、結尾的 `/`、子路徑）也不會繞過。
 */

function pathnameOf(path: string): string {
	return (path.split('?', 1)[0] ?? '/').replace(/\/{2,}/gu, '/')
}

/** 專案 MCP 端點（包括它底下的任何子路徑）的 slug 段落，還沒有 decode；不是 MCP 端點時是 undefined。 */
export function projectMcpSegment(path: string): string | undefined {
	return /^\/projects\/([^/]+)\/mcp(?:\/.*)?$/u.exec(pathnameOf(path))?.[1]
}

/** P0-17 之前的過渡期端點 `/mcp`：已經移除，回應 404 並指向依專案的端點。 */
export function isRemovedMcpPath(path: string): boolean {
	const pathname = pathnameOf(path)
	return pathname === '/mcp' || pathname.startsWith('/mcp/')
}

/** 請求閘門把它當成 MCP 的路徑（GET 也檢查 Origin 和 Sec-Fetch-Site）。 */
export function isMcpPath(path: string): boolean {
	return projectMcpSegment(path) !== undefined || isRemovedMcpPath(path)
}
