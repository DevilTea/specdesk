import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { diagnosticMessageKey, diagnosticText, setDiagnosticLocalizer } from '../app/utils/diagnostic-copy'
import { describeFetchError, formatFetchError } from '../app/utils/fetch-error'

function fetchError(statusCode: number, data: unknown, message = `[POST] "/api/evidence/capture": ${statusCode} Unprocessable Entity`) {
	return Object.assign(new Error(message), { statusCode, status: statusCode, data })
}

describe('describeFetchError', () => {
	it('extracts per-context capture failures instead of the transport string', () => {
		const details = describeFetchError(fetchError(422, {
			status: 'failed',
			results: [{
				status: 'failed',
				error: 'Playwright Chromium is not installed.',
				diagnostics: [{ code: 'evidence.capture_failed', path: '/contexts/0', message: 'Capture could not start.' }],
			}],
			summary: { total: 1, captured: 0, failed: 1 },
		}), 'Capture failed')
		expect(details.message).toBe('Capture could not start.')
		expect(details.statusCode).toBe(422)
		expect(details.status).toBe('failed')
		expect(details.diagnostics.map(item => item.message)).toEqual([
			'Capture could not start.',
			'Playwright Chromium is not installed.',
		])
		expect(details.message).not.toContain('[POST]')
	})

	it('prefers the server body message and keeps structural diagnostics', () => {
		const details = describeFetchError(fetchError(400, {
			status: 'invalid',
			message: 'Request payload failed structural validation.',
			diagnostics: [{ code: 'transport.malformed_payload', path: '/name', message: 'Required' }],
		}, '[PUT] "/api/flows/x": 400 Bad Request'), 'Save failed')
		expect(details.message).toBe('Request payload failed structural validation.')
		expect(formatFetchError(fetchError(400, {
			message: 'Request payload failed structural validation.',
			diagnostics: [{ message: 'Required' }],
		}), 'Save failed')).toBe('Request payload failed structural validation. Required')
	})

	it('falls back to the provided message for bare transport failures', () => {
		expect(describeFetchError(fetchError(500, undefined, '[GET] "/api/x": 500 Internal Server Error'), 'Load failed').message).toBe('Load failed')
		expect(describeFetchError(new TypeError('Failed to fetch'), 'Load failed').message).toBe('Load failed')
		expect(describeFetchError('nope', 'Load failed').message).toBe('Load failed')
	})

	it('keeps meaningful non-transport error messages', () => {
		expect(describeFetchError(new Error('Selected View is unavailable.'), 'Load failed').message).toBe('Selected View is unavailable.')
	})
})

describe('Git refusal copy by failure category', () => {
	// 同一個代碼（`repository.write_failed`）依失敗的分類給不同的說明（D227）：沒有寫入權限要給寫入權限，認證被拒要檢查認證。
	type Catalog = { [key: string]: string | Catalog }
	const zhTW = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'app', 'i18n', 'locales', 'zh-TW.json'), 'utf8')) as Catalog
	const lookup = (key: string): string | undefined => {
		let node: string | Catalog | undefined = zhTW
		for (const part of key.split('.')) node = typeof node === 'object' ? node[part] : undefined
		return typeof node === 'string' ? node : undefined
	}

	it('names the noun or field without a value, in the UI language or in the server words (D498)', () => {
		const missing = { code: 'formula.value_absent', message: 'uses a value that is not given (lines.gift)', missing: 'lines.gift' }
		const localizer = (source: boolean) => ({ sourceLocale: () => source, exact: (code: string, params: Readonly<Record<string, string>> = {}) => lookup(diagnosticMessageKey(code))?.replace(/\{(\w+)\}/gu, (_, name: string) => params[name] ?? '?'), namespace: () => 'namespace' })
		try {
			setDiagnosticLocalizer(localizer(false))
			expect(diagnosticText(missing)).toBe(lookup('diagnostics.formula.value_absent__missing')!.replace('{name}', 'lines.gift'))
			expect(diagnosticText({ code: missing.code, message: missing.message })).toBe(lookup('diagnostics.formula.value_absent'))
			// 沒有這種句子的代碼照原本的。
			expect(diagnosticText({ code: 'formula.evaluation_failure', missing: 'x' })).toBe(lookup('diagnostics.formula.evaluation_failure'))
			// 取第一筆時一筆都沒有：寫哪一份清單；並列有自己的句子（D498 (2)）。
			for (const code of ['formula.value_absent', 'property.value_absent', 'effect.value_absent', 'anchor.value_absent']) {
				expect(diagnosticText({ code, unmatched: 'hosts' })).toContain('hosts')
				expect(diagnosticText({ code, unmatched: 'hosts' })).not.toBe(diagnosticText({ code, missing: 'hosts' }))
			}
			for (const place of ['formula', 'property', 'effect', 'anchor']) expect(diagnosticText({ code: `${place}.order_tied`, message: 'raw' })).not.toContain('raw')
			setDiagnosticLocalizer(localizer(true))
			expect(diagnosticText(missing)).toBe(missing.message)
		}
		finally {
			setDiagnosticLocalizer(undefined)
		}
	})

	it('uses diagnostics.<code>__<failure> before the copy for the code alone', () => {
		setDiagnosticLocalizer({ sourceLocale: () => false, exact: code => lookup(diagnosticMessageKey(code)), namespace: () => 'namespace' })
		try {
			const shown = (failure?: string) => describeFetchError(fetchError(422, { code: 'repository.write_failed', message: 'server words', ...(failure ? { failure } : {}) }), 'fallback').message
			expect(shown('push_denied')).toBe(lookup('diagnostics.repository.write_failed__push_denied'))
			expect(shown('auth')).toBe(lookup('diagnostics.repository.write_failed__auth'))
			expect(shown('auth')).not.toBe(shown('push_denied'))
			expect(shown('network')).toBe(lookup('diagnostics.repository.write_failed'))
			expect(shown()).toBe(lookup('diagnostics.repository.write_failed'))
		}
		finally {
			setDiagnosticLocalizer(undefined)
		}
	})
})

