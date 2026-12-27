/**
 * Extracts the server's diagnostic body from a failed `$fetch` call.
 *
 * ofetch throws a FetchError whose `message` is a transport string such as
 * `[POST] "/api/evidence/capture": 422 Unprocessable Entity`. The useful part is
 * the JSON body the Nitro route returned (`error.data`): a top-level `message`,
 * `diagnostics[]`, or per-context `results[].error` / `results[].diagnostics[]`.
 */
import { diagnosticText } from './diagnostic-copy'

/** `localized` marks a Workbench-written entry whose message is already in the UI language. */
export type FetchErrorDiagnostic = Readonly<{ code?: string; path?: string; message: string; localized?: boolean }>

export type FetchErrorDetails = Readonly<{
	/**
	 * Human-readable summary in the Workbench UI language, suitable for an error alert title or toast:
	 * the catalog sentence for the server's code, else the caller's fallback (`utils/diagnostic-copy.ts`).
	 * In en-US it is the server's own message.
	 */
	message: string
	/** The refusal's stable code, from the body or its first diagnostic. */
	code?: string
	/** Structured diagnostics reported by the server, if any. */
	diagnostics: readonly FetchErrorDiagnostic[]
	/** HTTP status code when the failure came from an HTTP response. */
	statusCode?: number
	/** Domain status reported in the body (e.g. 'conflict', 'blocked', 'failed'). */
	status?: string
	/**
	 * The server was momentarily busy (`503 persistence.busy`) or shutting down while it answered a read
	 * (`503 project.runtime_closed`): nothing was changed and the same request can simply be tried again.
	 */
	transient?: boolean
	/**
	 * A revision conflict's moved resources, from the body's `conflicts[]` (a promotion lists each
	 * moved resource, `review` or `view`; Clause 01a11544-6d0a-70f4-b6b7-76e42f95d42e).
	 */
	conflicts?: readonly FetchErrorConflict[]
}>

/** One resource whose revision moved since the caller read it. */
export type FetchErrorConflict = Readonly<{ resource: string; key: string }>

/** True when the failure was transient (`503 persistence.busy`) and the request can be retried as is. */
export function isTransientError(details: FetchErrorDetails): boolean {
	return details.transient === true
}

/** HTTP statuses the Workbench retries once for reads; the server sends `Retry-After` with them. */
export const TRANSIENT_HTTP_STATUSES: ReadonlySet<number> = new Set([503])

export function describeFetchError(cause: unknown, fallback: string): FetchErrorDetails {
	const record = isRecord(cause) ? cause : undefined
	const statusCode = numberField(record, 'statusCode') ?? numberField(record, 'status')
	const body = record && 'data' in record ? record.data : undefined
	const diagnostics = collectDiagnostics(body)
	const bodyRecord = isRecord(body) ? body : undefined
	const bodyMessage = stringField(bodyRecord, 'message') ?? stringField(bodyRecord, 'statusMessage')
	const status = stringField(bodyRecord, 'status')
	const conflicts = conflictsField(bodyRecord)
	const transient = (statusCode !== undefined && TRANSIENT_HTTP_STATUSES.has(statusCode))
		|| stringField(bodyRecord, 'code') === 'persistence.busy'
		|| bodyRecord?.retryable === true

	const code = stringField(bodyRecord, 'code') ?? diagnostics[0]?.code
	const raw = bodyMessage
		?? diagnostics[0]?.message
		?? (cause instanceof Error && !isTransportMessage(cause.message) ? cause.message : undefined)
	const failure = stringField(bodyRecord, 'failure')
	const message = diagnosticText({ code, message: raw, ...(failure ? { failure } : {}) }, fallback)
	// The server's own words move into Details when the headline no longer shows them.
	if (raw && message !== raw && !diagnostics.some(item => item.message === raw))
		diagnostics.unshift({ message: raw, ...(code ? { code } : {}) })

	return Object.freeze({
		message,
		...(code ? { code } : {}),
		diagnostics: Object.freeze(diagnostics),
		...(statusCode !== undefined ? { statusCode } : {}),
		...(status ? { status } : {}),
		...(conflicts ? { conflicts } : {}),
		...(transient ? { transient: true } : {}),
	})
}

function conflictsField(body: Record<string, unknown> | undefined): readonly FetchErrorConflict[] | undefined {
	if (!Array.isArray(body?.conflicts)) return undefined
	const conflicts: FetchErrorConflict[] = []
	for (const entry of body.conflicts) {
		const record = isRecord(entry) ? entry : undefined
		const resource = stringField(record, 'resource')
		const key = stringField(record, 'key')
		if (resource && key) conflicts.push(Object.freeze({ resource, key }))
	}
	return conflicts.length ? Object.freeze(conflicts) : undefined
}

/** Joins the summary and any distinct diagnostic sentences (in the UI language) into a single line. */
export function formatFetchError(cause: unknown, fallback: string): string {
	const details = describeFetchError(cause, fallback)
	const extra: string[] = []
	for (const item of details.diagnostics) {
		const text = diagnosticText(item)
		if (text && text !== details.message && !extra.includes(text)) extra.push(text)
	}
	return extra.length ? `${details.message} ${extra.join(' ')}` : details.message
}

function collectDiagnostics(body: unknown): FetchErrorDiagnostic[] {
	if (!isRecord(body)) return []
	const result: FetchErrorDiagnostic[] = []
	const push = (value: unknown) => {
		if (!Array.isArray(value)) return
		for (const item of value) {
			if (isRecord(item) && typeof item.message === 'string' && item.message) {
				result.push({
					message: item.message,
					...(typeof item.code === 'string' ? { code: item.code } : {}),
					...(typeof item.path === 'string' ? { path: item.path } : {}),
				})
			}
		}
	}
	push(body.diagnostics)
	if (Array.isArray(body.results)) {
		for (const entry of body.results) {
			if (!isRecord(entry)) continue
			push(entry.diagnostics)
			if (typeof entry.error === 'string' && entry.error)
				result.push({ message: entry.error })
		}
	}
	const seen = new Set<string>()
	return result.filter((item) => {
		const key = `${item.code ?? ''}\u0000${item.path ?? ''}\u0000${item.message}`
		if (seen.has(key)) return false
		seen.add(key)
		return true
	})
}

function isTransportMessage(message: string): boolean {
	return /^\[(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\]\s/.test(message) || /^(fetch failed|Failed to fetch|NetworkError)/i.test(message)
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
	const value = record?.[key]
	return typeof value === 'string' && value ? value : undefined
}

function numberField(record: Record<string, unknown> | undefined, key: string): number | undefined {
	const value = record?.[key]
	return typeof value === 'number' ? value : undefined
}
