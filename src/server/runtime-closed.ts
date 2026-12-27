import { send, setResponseHeaders, setResponseStatus, type H3Event } from 'h3'

import { ProjectRuntimeError } from './projects/registry'

/** 關閉中的伺服器請 client 多久之後再試（秒）：重新啟動至少要這麼久。 */
export const RUNTIME_CLOSED_RETRY_AFTER_SECONDS = 5

/**
 * 伺服器收到停止訊號而中斷的讀取（D544）：回可以重試的 503，代碼照舊是 `project.runtime_closed`。這個代碼只在整個伺服器關閉時出現；專案封存、
 * 刪除或重新 clone 時關掉的 context 回的是 `persistence.closed`，不走這裡。
 *
 * 只給讀取用：寫入被中斷時內容可能已經存好，不能說可以照樣再送一次。
 */
export function isRuntimeClosedError(error: unknown): boolean {
	let current: unknown = error
	for (let depth = 0; depth < 5 && current; depth += 1) {
		if (current instanceof ProjectRuntimeError) return current.code === 'project.runtime_closed'
		current = (current as { cause?: unknown }).cause
	}
	return false
}

export function runtimeClosedResult() {
	const message = 'The server is shutting down, so this read was interrupted. Nothing was changed; retry once the server is back.'
	return {
		status: 'unavailable',
		code: 'project.runtime_closed',
		retryable: true,
		retryAfterSeconds: RUNTIME_CLOSED_RETRY_AFTER_SECONDS,
		message,
		diagnostics: [{ code: 'project.runtime_closed', path: '/', message }],
	} as const
}

/** 讀取的路由因為伺服器關閉而中斷時回 503 和 `Retry-After`；寫入和其他錯誤回傳 undefined，不動回應。 */
export function sendRuntimeClosedError(error: unknown, event: H3Event): Promise<void> | undefined {
	if (event.method !== 'GET' && event.method !== 'HEAD' || !isRuntimeClosedError(error)) return undefined
	setResponseStatus(event, 503, 'Service Unavailable')
	setResponseHeaders(event, {
		'Content-Type': 'application/json; charset=utf-8',
		'Cache-Control': 'no-store',
		'Retry-After': String(RUNTIME_CLOSED_RETRY_AFTER_SECONDS),
	})
	return send(event, JSON.stringify(runtimeClosedResult()))
}
