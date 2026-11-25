import { AUDIT_DEFAULT_LIMIT, AUDIT_MAX_ACTIONS, AuditQueryError, type AuditQuery } from '../platform/accounts/audit'
import { parseIsoInstant } from './iso-instant'

/**
 * 紀錄查詢的 HTTP 參數（P0-16）：平台 audit log（`GET /api/platform/audit`，`accounts-http.ts`）和專案的操作紀錄
 * （`GET /api/projects/:slug/audit`，`projects-http.ts`）共用。回應是 `{ events, nextCursor }`，新的在前；`nextCursor`
 * 不是 null 時帶著它（`cursor=`）取下一頁。
 *
 * - `limit`：1 到 1000，預設 100。不是數字時用預設值（P0-05 起的行為，照舊相容）。
 * - `cursor`：上一頁的 `nextCursor`。
 * - `action`：只列這些事件，逗號分隔或重複這個參數，最多 32 個，例如 `action=project.member_added,project.member_removed`。
 * - `actor`：帳號的內部 ID，只列這個人做的（包括透過他的 token）。`token`：token 的內部 ID，只列透過它做的。
 * - `targetKind`、`targetId`：只列這個對象的事件（例如 `targetKind=account&targetId=<帳號 ID>`）。
 * - `since`、`until`：ISO 8601 的時間（`2026-11-25`、`2026-11-25T09:00:00+08:00`），`since` 包含、`until` 不包含。
 * - `project`：只給平台 audit log，專案的內部 ID（平台層級、和那個專案有關的紀錄）。
 *
 * 不合法的參數回應 400 `audit.invalid_query`（`diagnostics[].path` 是 `/query/<參數>`）；不認得的游標是
 * `audit.invalid_cursor`。不認得的參數名稱忽略。
 */

export type AuditFilters = Omit<AuditQuery, 'scope' | 'includeTokenNames'>

const ACTION_PATTERN = /^[a-z][a-z_]*(?:\.[a-z][a-z_]*)+$/u
const ID_PATTERN = /^[\w.:-]{1,128}$/u
const KIND_PATTERN = /^[a-z][a-z_-]{0,31}$/u

function invalid(parameter: string, message: string): AuditQueryError {
	return new AuditQueryError('audit.invalid_query', parameter, message)
}

/** 查詢參數的單一值；重複出現時 `allowMany` 的參數合併，其他的拒絕。 */
function values(raw: unknown, parameter: string, allowMany: boolean): readonly string[] | undefined {
	if (raw === undefined) return undefined
	const list = Array.isArray(raw) ? raw : [raw]
	if (list.some(item => typeof item !== 'string')) throw invalid(parameter, `The ${parameter} parameter is not text.`)
	if (!allowMany && list.length > 1) throw invalid(parameter, `Give the ${parameter} parameter once.`)
	return list as string[]
}

function single(raw: unknown, parameter: string, pattern: RegExp, what: string): string | undefined {
	const [value] = values(raw, parameter, false) ?? []
	if (value === undefined) return undefined
	if (!pattern.test(value)) throw invalid(parameter, `The ${parameter} parameter is not ${what}.`)
	return value
}

function instant(raw: unknown, parameter: string): number | undefined {
	const [value] = values(raw, parameter, false) ?? []
	if (value === undefined) return undefined
	const parsed = parseIsoInstant(value)
	if (Number.isNaN(parsed)) throw invalid(parameter, `The ${parameter} parameter is an ISO 8601 date or date and time with a zone, such as 2026-11-25 or 2026-11-25T09:00:00+08:00.`)
	return parsed
}

/**
 * 把查詢參數（h3 的 `getQuery`）轉成篩選條件；不合法時丟出 {@link AuditQueryError}。`allowProject` 只給平台 audit log。
 */
export function parseAuditQuery(query: Readonly<Record<string, unknown>>, options: Readonly<{ allowProject: boolean }>): AuditFilters {
	const [rawLimit] = values(query.limit, 'limit', true) ?? []
	const limit = rawLimit !== undefined && /^\d{1,4}$/u.test(rawLimit) ? Number(rawLimit) : AUDIT_DEFAULT_LIMIT
	const cursor = single(query.cursor, 'cursor', /^[\w-]{1,200}$/u, 'a cursor this server returned')
	const actions = values(query.action, 'action', true)?.flatMap(item => item.split(',')).map(item => item.trim()).filter(item => item !== '')
	if (actions !== undefined) {
		if (actions.length === 0 || actions.length > AUDIT_MAX_ACTIONS) throw invalid('action', `Give 1 to ${AUDIT_MAX_ACTIONS} event names, comma-separated.`)
		const wrong = actions.find(item => item.length > 64 || !ACTION_PATTERN.test(item))
		if (wrong !== undefined) throw invalid('action', `${JSON.stringify(wrong.slice(0, 64))} is not an event name, such as project.member_added.`)
	}
	const actorAccountId = single(query.actor, 'actor', ID_PATTERN, 'an account ID')
	const actorTokenId = single(query.token, 'token', ID_PATTERN, 'a token ID')
	const targetKind = single(query.targetKind, 'targetKind', KIND_PATTERN, 'a kind of target, such as account or token')
	const targetId = single(query.targetId, 'targetId', ID_PATTERN, 'an ID')
	const since = instant(query.since, 'since')
	const until = instant(query.until, 'until')
	if (since !== undefined && until !== undefined && since >= until) throw invalid('until', 'until must be later than since.')
	const projectId = single(query.project, 'project', ID_PATTERN, 'a project ID')
	if (projectId !== undefined && !options.allowProject) throw invalid('project', 'The project parameter is only for the platform audit log; this log already belongs to one project.')
	return {
		limit,
		...(cursor !== undefined ? { cursor } : {}),
		...(actions !== undefined ? { actions: [...new Set(actions)] } : {}),
		...(actorAccountId !== undefined ? { actorAccountId } : {}),
		...(actorTokenId !== undefined ? { actorTokenId } : {}),
		...(targetKind !== undefined ? { targetKind } : {}),
		...(targetId !== undefined ? { targetId } : {}),
		...(since !== undefined ? { since } : {}),
		...(until !== undefined ? { until } : {}),
		...(projectId !== undefined ? { projectId } : {}),
	}
}

/** {@link AuditQueryError} 的回應本體（HTTP 400）。 */
export function auditQueryErrorBody(error: AuditQueryError) {
	return { status: 'invalid', code: error.code, message: error.message, diagnostics: [{ code: error.code, path: `/query/${error.parameter}`, message: error.message }] }
}
