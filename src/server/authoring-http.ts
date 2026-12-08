import type { z } from 'zod'

/*
 * HTTP 寫入結果的共用型別和工具，給平台帳號、專案的 HTTP 路由和 MCP 共用。View、Flow、Review、Locale、Asset、Product Kit
 * 等寫入路由隨後續階段的程式碼移出版控（D188）；Access presets 的路由在 P0-18 拿掉，Workspace 裡的 Access presets 檔案也
 * 移除了（D122）。
 */

export type AuthoringHttpResult<T = unknown> = Readonly<{
	status: number
	body: T
	headers?: Readonly<Record<string, string>>
}>

/** 用 `schema` 檢查請求的 JSON 物件；不是物件或結構不符時回 400 `malformed_payload`，診斷列出每個不符的位置。 */
export function parseHttpPayload<T>(
	schema: z.ZodType<T>,
	body: unknown,
): { ok: true; data: T } | { ok: false; result: AuthoringHttpResult } {
	if (typeof body !== 'object' || body === null || Array.isArray(body)) {
		return {
			ok: false,
			result: {
				status: 400,
				body: {
					status: 'invalid',
					code: 'malformed_payload',
					message: 'Expected a JSON object request body.',
					diagnostics: [
						{
							code: 'transport.malformed_payload',
							path: '/',
							message: 'Expected a JSON object request body.',
						},
					],
				},
			},
		}
	}

	const parsed = schema.safeParse(body)
	if (parsed.success) {
		return { ok: true, data: parsed.data }
	}

	const diagnostics = parsed.error.issues.map(issue => ({
		code: 'transport.malformed_payload',
		path: issue.path.length > 0 ? `/${issue.path.join('/')}` : '/',
		message: issue.message,
	}))

	return {
		ok: false,
		result: {
			status: 400,
			body: {
				status: 'invalid',
				code: 'malformed_payload',
				message: 'Request payload failed structural validation.',
				diagnostics,
			},
		},
	}
}
