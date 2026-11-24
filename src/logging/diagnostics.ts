/**
 * The one module of `src/` and `server/` that writes diagnostics to the console (ESLint
 * `no-console` and the stdio restrictions in `eslint.config.js` forbid every other file).
 * The server process patches the console methods used here with credential redaction at start
 * (`installLogRedaction`, Rule 01a11485-ed17-791a-a30e-1b63fa6f16ce), so routing every
 * diagnostic through this module keeps unredacted writes in one auditable place.
 *
 * log 等級來自平台設定的 `SPECDESK_LOG_LEVEL`（P0-03），伺服器載入設定後用 {@link setDiagnosticsLevel}
 * 設定；載入前是 `info`。`error` 一律輸出；`debug` 目前和 `info` 相同。
 */
export type DiagnosticsLevel = 'error' | 'warn' | 'info' | 'debug'

const RANK: Readonly<Record<DiagnosticsLevel, number>> = Object.freeze({ error: 0, warn: 1, info: 2, debug: 3 })

let threshold: DiagnosticsLevel = 'info'

export function setDiagnosticsLevel(level: DiagnosticsLevel): void {
	threshold = level
}

const enabled = (level: DiagnosticsLevel): boolean => RANK[level] <= RANK[threshold]

export const diagnostics = {
	info: (...args: unknown[]): void => {
		if (enabled('info')) console.log(...args)
	},
	warn: (...args: unknown[]): void => {
		if (enabled('warn')) console.warn(...args)
	},
	error: (...args: unknown[]): void => console.error(...args),
}
