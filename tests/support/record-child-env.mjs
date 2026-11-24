// 用 `node --import` 預先載入：記下這個程序啟動的每一個子程序拿到的環境變數裡，有沒有平台設定的機密。
// 每個子程序寫一行 JSON 到 `SPECDESK_TEST_CHILD_ENV_LOG`：`{ "command": ..., "secrets": [...] }`。
// 涵蓋 child_process 的 spawn、spawnSync、exec*、fork；ESM 的具名 import 透過 syncBuiltinESMExports 一起換掉。
import childProcess from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'

const log = process.env.SPECDESK_TEST_CHILD_ENV_LOG
const SECRET_NAMES = /^SPECDESK_(SECRET_KEY|SECRET_KEY_PREVIOUS|DATABASE_URL)(_FILE)?$/u

function record(command, options) {
	const env = options && typeof options === 'object' && options.env ? options.env : process.env
	const secrets = Object.keys(env).filter(name => SECRET_NAMES.test(name))
	appendFileSync(log, `${JSON.stringify({ command: String(command), secrets })}\n`)
}

/** 從參數裡找出 options 物件（位置依函式而不同）。 */
function optionsOf(args) {
	return args.find(arg => arg !== null && typeof arg === 'object' && !Array.isArray(arg))
}

for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
	const original = childProcess[name]
	childProcess[name] = function (command, ...args) {
		record(command, optionsOf(args))
		return original.call(this, command, ...args)
	}
}
syncBuiltinESMExports()
