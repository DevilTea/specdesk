import type { z } from 'zod'

/*
 * HTTP 寫入結果的共用型別和工具。View、Flow、Review、Locale、Asset、Product Kit 等寫入路由隨後續階段的
 * 程式碼移出版控（D188），這裡只留 Access presets 和存取管理用到的部分。
 */

export type AuthoringHttpResult<T = unknown> = Readonly<{
	status: number
	body: T
	headers?: Readonly<Record<string, string>>
}>

/**
 * Maps a mutation result to HTTP. Access refusals: `auth.scope_denied` is 403 and the lease
 * refusal `locked` (`resource.locked`) is 423 (accepted identity decisions 5 and 11).
 */
export function mapAuthoringResultToHttpStatus(status: string, code?: string): number {
	if (code === 'auth.scope_denied') return 403
	switch (status) {
		case 'locked': return 423
		case 'created': return 201
		case 'updated': return 200
		case 'deleted': return 200
		case 'not_found': return 404
		case 'conflict': return 409
		// Clause 01a172ce-bdef-7cf6-bf8c-770dc9dd5e34: the caller must review the impact and resend with `acknowledgeImpact: true`.
		case 'impact_acknowledgement_required': return 409
		case 'already_exists': return 409
		case 'invalid':
		case 'invalid_expected_revision': return 400
		case 'blocked': return 422
		default: return 500
	}
}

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
