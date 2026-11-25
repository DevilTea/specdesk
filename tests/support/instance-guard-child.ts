import { acquireDataDirectoryGuard } from '../../src/platform/instance-guard/data-directory'
import { InstanceGuardError } from '../../src/platform/instance-guard/errors'
import { createInstanceHolder } from '../../src/platform/instance-guard/holder'

/**
 * `tests/instance-guard-data-directory.test.ts` 在另一個程序裡持有資料目錄的守衛：取得 `argv[2]` 的守衛，
 * 結果以一行 JSON 寫到 stdout，之後一直持有，直到收到 SIGTERM（正常釋放）或被 SIGKILL（模擬崩潰）。
 */
const dataDirectory = process.argv[2]!
try {
	const guard = acquireDataDirectoryGuard({ dataDirectory, holder: createInstanceHolder({ dataDirectory }) })
	process.stdout.write(`${JSON.stringify({ ok: true, holder: guard.holder })}\n`)
	process.on('SIGTERM', () => {
		guard.release()
		process.exit(0)
	})
	setInterval(() => {}, 1000)
}
catch (error) {
	process.stdout.write(`${JSON.stringify({ ok: false, code: error instanceof InstanceGuardError ? error.code : undefined, message: error instanceof Error ? error.message : String(error) })}\n`)
	process.exitCode = 2
}
