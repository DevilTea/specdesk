import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { inspect } from 'node:util'

import { parseBindHost, parseConfiguredOrigin, resolveNetworkConfig, type NetworkConfig, type NetworkProvenance, type NetworkSettingLabels, type NetworkSettingSource } from '../server/network-access'
import { parseTrustedProxy, type TrustProxy } from './accounts/rate-limit'
import { decodeSecretKey, SECRET_KEY_GENERATE_HINT, SecretKeyring } from './secret-key'
import { CLAIM_LIMIT_CEILING, CLAIM_LIMIT_DEFAULT, CLAIM_LIMIT_MIN, CLAIM_LIMIT_VARIABLE, LIFECYCLE_WORK_LIMIT_CEILING, LIFECYCLE_WORK_LIMIT_DEFAULT, LIFECYCLE_WORK_LIMIT_MIN, LIFECYCLE_WORK_LIMIT_VARIABLE, PROOF_CASE_LIMIT_CEILING, PROOF_CASE_LIMIT_DEFAULT, PROOF_CASE_LIMIT_MIN, PROOF_CASE_LIMIT_VARIABLE, setCheckLimits, type CheckLimits } from './semantic/check-limits'
import { GUARD_COMBINATION_LIMIT_CEILING, GUARD_COMBINATION_LIMIT_DEFAULT, GUARD_COMBINATION_LIMIT_MIN, GUARD_COMBINATION_LIMIT_VARIABLE, GUARD_WORK_LIMIT_CEILING, GUARD_WORK_LIMIT_DEFAULT, GUARD_WORK_LIMIT_MIN, GUARD_WORK_LIMIT_VARIABLE, setGuardLimits, type GuardAbstractionLimits } from './semantic/guard-limits'

/**
 * 平台設定（29 §4、D121）：伺服器和 CLI 啟動時讀一次環境變數、驗證後凍結成一個物件，
 * 之後都從這裡取值，不再各自讀 `process.env`。
 *
 * - 四個類別：啟動和基礎設施、機密、登入方式、很少變動的政策。變數名稱和預設值見 README
 *   的 "Platform configuration"，以及下面的 {@link CONFIG_VARIABLES}。
 * - 設成空字串的變數視為沒有設定。
 * - 機密（{@link SECRET_VARIABLES}）都支援 `<名稱>_FILE`：讀檔案內容，去掉結尾的一個換行；
 *   兩種寫法同時設定是錯誤。
 * - `SPECDESK_SECRET_KEY` 在每一種模式都必填，包括本機開發和測試，不會自動產生，所以金鑰不會
 *   和 SQLite 資料庫一起放在資料目錄裡（D190）。
 * - 不合法的設定一次列出全部問題（{@link PlatformConfigError}）；訊息不包含任何機密的值。
 * - 設定物件的 `JSON.stringify`、`String()`、`util.inspect` 都只輸出遮蔽後的檢視
 *   （{@link describePlatformConfig}），機密只顯示有沒有設定。
 */

type Env = Readonly<Record<string, string | undefined>>

/**
 * 設定值的來源。網路設定另外可能來自 `specdesk dev` 的旗標（`command-line`）、相容用的 loopback
 * `HOST`/`NITRO_HOST`，或 Unix domain socket（`NITRO_UNIX_SOCKET`）。
 */
export type ConfigSource = 'file' | NetworkSettingSource

export type ConfigCategory = 'infrastructure' | 'secrets' | 'sign-in' | 'policy'

export type LogLevel = 'error' | 'warn' | 'info' | 'debug'
export const LOG_LEVELS: readonly LogLevel[] = Object.freeze(['error', 'warn', 'info', 'debug'])

export type AuthProvider = 'local'
export const AUTH_PROVIDERS: readonly AuthProvider[] = Object.freeze(['local'])

export type ProjectCreators = 'admins' | 'everyone'
export type PersonalTokenElevatedPermissions = 'allow' | 'deny'

/** 機密的值。`reveal()` 取出原值；其餘的字串化方式都只得到 `[redacted]`。 */
export class SecretValue {
	readonly #value: string

	constructor(value: string) {
		this.#value = value
		Object.freeze(this)
	}

	reveal(): string {
		return this.#value
	}

	toJSON(): string {
		return '[redacted]'
	}

	toString(): string {
		return '[redacted]'
	}

	[inspect.custom](): string {
		return '[redacted]'
	}
}

export type DatabaseConfig
	= | Readonly<{ kind: 'sqlite'; path: string }>
		| Readonly<{ kind: 'postgres'; url: SecretValue; display: string }>

export type PlatformNetworkConfig = Readonly<{
	/** `SPECDESK_LISTEN_HOST`，正規化後的 bind 位址；沒有設定時為 undefined（loopback）。 */
	listenHost: string | undefined
	/** `NITRO_PORT || PORT`，預設 3000。 */
	port: number
	/**
	 * `SPECDESK_PUBLIC_URL` 的 origin，同時也是允許的 origin。這只是環境變數本身的值：`specdesk dev --origin`
	 * 會取代它，所以之後產生給人開的連結（例如 P0-05 的設定連結）時，origin 要取自實際生效的網路設定
	 * （`getServerNetwork()`），不要直接用這個欄位。
	 */
	publicUrl: string | undefined
	/** `SPECDESK_ALLOWED_ORIGINS`：公開網址以外，另外允許的 origin。 */
	allowedOrigins: readonly string[]
	/** 三個網路變數有任何一個設定時，驗證過的 bind 位址和 origin 組合；否則 undefined。 */
	configured: NetworkConfig | undefined
	/**
	 * `SPECDESK_TRUST_PROXY`：登入頻率限制要不要從 `X-Forwarded-For` 取連線來源，以及信任哪些 proxy（P0-05、
	 * D510，見 `src/platform/accounts/rate-limit.ts` 的 `clientAddress`）。只影響頻率限制。
	 */
	trustProxy: TrustProxy
}>

export type PlatformPolicy = Readonly<{
	/** 誰能建立專案（29 §2、D117）。 */
	projectCreators: ProjectCreators
	/** token 最長效期，以天計（29 §3、D186）。 */
	tokenMaxLifetimeDays: number
	/** 個人 token 能不能帶「不能授予 Agent token 的權限」（D85）；和 Workspace 設定任何一邊禁止就生效。 */
	personalTokenElevatedPermissions: PersonalTokenElevatedPermissions
	/** 密碼最短長度（29 §3）。 */
	passwordMinLength: number
	/** 登入頻率限制：`windowSeconds` 秒內最多 `maxAttempts` 次失敗（29 §3）。 */
	signInRateLimit: Readonly<{ maxAttempts: number; windowSeconds: number }>
	/** Asset 單一檔案的大小上限，以位元組計（D249）；超過時拒絕上傳和替換。 */
	assetMaxBytes: number
	/** guard 抽象的組合上限和工作量上限（11 §7.4，D415）；超過時那份 Lifecycle 的 guard 檢查回報沒有完成。 */
	guardLimits: GuardAbstractionLimits
	/** Lifecycle 檢查的工作量上限和公式證明的案例上限（11 §7.2，D421）；超過時那一項檢查回報沒有完成，或那個主張只到抽樣。 */
	checkLimits: CheckLimits
}>

export type PlatformConfig = Readonly<{
	/** `SPECDESK_HOME`，資料目錄的絕對路徑。 */
	home: string
	database: DatabaseConfig
	network: PlatformNetworkConfig
	logLevel: LogLevel
	/** `SPECDESK_COMPRESS_RESPONSES`：要不要壓縮 API 的 JSON 回應（25 §2）；前面的 proxy 會壓縮時可以關掉。 */
	compressResponses: boolean
	/** `SPECDESK_SECRET_KEY` 和 `SPECDESK_SECRET_KEY_PREVIOUS` 組成的金鑰組。 */
	secretKey: SecretKeyring
	auth: Readonly<{ providers: readonly AuthProvider[] }>
	policy: PlatformPolicy
	/**
	 * `SPECDESK_ALLOW_LOCAL_REMOTES`：專案的 G0 能不能用本機路徑或 `file://` 當遠端（23 §2〔推得：D26〕，只給試用和
	 * 自動化測試）。預設關閉，`specdesk dev` 也一樣；打開時也不接受資料目錄底下的路徑。
	 */
	git: Readonly<{ allowLocalRemotes: boolean }>
}>

/** 一個變數在唯讀設定頁上的一列（P0-18）。 */
export type PlatformConfigEntry = Readonly<{
	name: string
	category: ConfigCategory
	source: ConfigSource
	secret: boolean
	/** 生效的值。機密只會是 `set` 或 `unset`（舊金鑰附上數量）；資料庫網址遮掉密碼和查詢參數。 */
	value: string
}>

/**
 * Asset 單一檔案的大小上限（D249：平台設定；第一版不用 Git LFS，內容直接進 Git 歷史，所以預設保守）。預設 2 MiB。
 *
 * 上限的上限（{@link ASSET_MAX_BYTES_CEILING}）來自上傳的路徑：Asset 透過 MCP 的寫入工具上傳（24 §1），內容是 base64，放在 JSON-RPC
 * 的 body 裡，而 MCP 的 body 最多 4 MiB（`src/server/mcp-http.ts` 的 `MCP_BODY_MAX_BYTES`）。保留 64 KiB 給 JSON 的其他部分，base64
 * 的 3/4 是位元組數：(4 MiB − 64 KiB) ÷ 4 × 3 = 3,096,576。設得更大也上傳不了，所以不接受。
 */
export const ASSET_MAX_BYTES_DEFAULT = 2 * 1024 * 1024
export const ASSET_MAX_BYTES_MIN = 1024
export const ASSET_MAX_BYTES_CEILING = (4 * 1024 * 1024 - 64 * 1024) / 4 * 3

/** 支援 `_FILE` 的機密變數。 */
export const SECRET_VARIABLES = Object.freeze(['SPECDESK_SECRET_KEY', 'SPECDESK_SECRET_KEY_PREVIOUS', 'SPECDESK_DATABASE_URL'] as const)

/** 平台設定讀取的每一個變數，依顯示順序排列。 */
export const CONFIG_VARIABLES: readonly Readonly<{ name: string; category: ConfigCategory; secret: boolean }>[] = Object.freeze([
	{ name: 'SPECDESK_HOME', category: 'infrastructure', secret: false },
	{ name: 'SPECDESK_DATABASE_URL', category: 'infrastructure', secret: true },
	{ name: 'SPECDESK_LISTEN_HOST', category: 'infrastructure', secret: false },
	{ name: 'PORT', category: 'infrastructure', secret: false },
	{ name: 'SPECDESK_PUBLIC_URL', category: 'infrastructure', secret: false },
	{ name: 'SPECDESK_ALLOWED_ORIGINS', category: 'infrastructure', secret: false },
	{ name: 'SPECDESK_TRUST_PROXY', category: 'infrastructure', secret: false },
	{ name: 'SPECDESK_COMPRESS_RESPONSES', category: 'infrastructure', secret: false },
	{ name: 'SPECDESK_LOG_LEVEL', category: 'infrastructure', secret: false },
	{ name: 'SPECDESK_ALLOW_LOCAL_REMOTES', category: 'infrastructure', secret: false },
	{ name: 'SPECDESK_SECRET_KEY', category: 'secrets', secret: true },
	{ name: 'SPECDESK_SECRET_KEY_PREVIOUS', category: 'secrets', secret: true },
	{ name: 'SPECDESK_AUTH_PROVIDERS', category: 'sign-in', secret: false },
	{ name: 'SPECDESK_PROJECT_CREATORS', category: 'policy', secret: false },
	{ name: 'SPECDESK_TOKEN_MAX_LIFETIME_DAYS', category: 'policy', secret: false },
	{ name: 'SPECDESK_PERSONAL_TOKEN_ELEVATED_PERMISSIONS', category: 'policy', secret: false },
	{ name: 'SPECDESK_PASSWORD_MIN_LENGTH', category: 'policy', secret: false },
	{ name: 'SPECDESK_SIGN_IN_MAX_ATTEMPTS', category: 'policy', secret: false },
	{ name: 'SPECDESK_SIGN_IN_WINDOW_SECONDS', category: 'policy', secret: false },
	{ name: 'SPECDESK_ASSET_MAX_BYTES', category: 'policy', secret: false },
	{ name: GUARD_COMBINATION_LIMIT_VARIABLE, category: 'policy', secret: false },
	{ name: GUARD_WORK_LIMIT_VARIABLE, category: 'policy', secret: false },
	{ name: LIFECYCLE_WORK_LIMIT_VARIABLE, category: 'policy', secret: false },
	{ name: PROOF_CASE_LIMIT_VARIABLE, category: 'policy', secret: false },
	{ name: CLAIM_LIMIT_VARIABLE, category: 'policy', secret: false },
])

export const DEFAULT_SQLITE_FILE_NAME = 'specdesk.sqlite'
export const DEFAULT_PORT = 3000

const README_POINTER = 'See "Platform configuration" in the specdesk README.'

/** 設定不合法；`problems` 是每一個問題，訊息不包含機密的值。 */
export class PlatformConfigError extends Error {
	readonly problems: readonly string[]

	constructor(problems: readonly string[]) {
		super(`The platform configuration is invalid (${problems.length} problem${problems.length === 1 ? '' : 's'}):\n${problems.map(problem => `  - ${problem}`).join('\n')}\n${README_POINTER}`)
		this.name = 'PlatformConfigError'
		this.problems = Object.freeze([...problems])
	}
}

export type LoadOptions = Readonly<{
	/** 讀 `_FILE` 指向的檔案；測試可以替換。預設是 `readFileSync(path, 'utf8')`。 */
	readFile?: (path: string) => string
}>

type Metadata = Readonly<{ sources: ReadonlyMap<string, ConfigSource>; secretLiterals: readonly string[] }>
const metadata = new WeakMap<object, Metadata>()

/** 去掉結尾的一個換行（`\n` 或 `\r\n`），其餘原樣保留。 */
export function trimOneTrailingNewline(text: string): string {
	if (text.endsWith('\r\n')) return text.slice(0, -2)
	if (text.endsWith('\n')) return text.slice(0, -1)
	return text
}

/**
 * `SPECDESK_HOME`：沒有設定時是 `~/.specdesk`。只需要資料目錄的地方直接用這個函式；
 * 完整的平台設定也用它決定 `home`。
 */
export function resolveSpecdeskHome(env: Env = process.env): string {
	const configured = env.SPECDESK_HOME?.trim()
	return resolve(configured ? configured : join(homedir(), '.specdesk'))
}

class Reader {
	readonly problems: string[] = []
	readonly sources = new Map<string, ConfigSource>()
	readonly secretLiterals: string[] = []

	constructor(private readonly env: Env, private readonly readFile: (path: string) => string) {}

	/** 一般變數：去掉前後空白，空字串視為沒有設定。 */
	plain(name: string): string | undefined {
		const value = this.env[name]?.trim()
		if (value === undefined || value === '') {
			this.sources.set(name, 'default')
			return undefined
		}
		this.sources.set(name, 'environment')
		return value
	}

	/**
	 * 機密變數：`<name>` 或 `<name>_FILE` 擇一。回傳 undefined 表示沒有設定，或已經記下了問題
	 * （`failed` 為 true）。
	 */
	secret(name: string): Readonly<{ value: string | undefined; failed: boolean; via: string }> {
		const direct = this.env[name]
		const fileVariable = `${name}_FILE`
		const filePath = this.env[fileVariable]?.trim()
		const hasDirect = direct !== undefined && direct !== ''
		const hasFile = filePath !== undefined && filePath !== ''
		if (hasDirect && hasFile) {
			this.sources.set(name, 'environment')
			this.problems.push(`${name} and ${fileVariable} are both set; set only one of them.`)
			return { value: undefined, failed: true, via: name }
		}
		if (hasDirect) {
			this.sources.set(name, 'environment')
			return { value: direct, failed: false, via: name }
		}
		if (hasFile) {
			this.sources.set(name, 'file')
			const via = `${name} (read from ${fileVariable})`
			let content: string
			try {
				content = this.readFile(filePath)
			}
			catch (error) {
				const code = (error as NodeJS.ErrnoException | undefined)?.code
				this.problems.push(`${fileVariable} names ${resolve(filePath)}, which cannot be read${code ? ` (${code})` : ''}.`)
				return { value: undefined, failed: true, via }
			}
			const value = trimOneTrailingNewline(content)
			if (value === '') {
				this.problems.push(`${fileVariable} names ${resolve(filePath)}, which is empty.`)
				return { value: undefined, failed: true, via }
			}
			return { value, failed: false, via }
		}
		this.sources.set(name, 'default')
		return { value: undefined, failed: false, via: name }
	}

	integer(name: string, fallback: number, min: number, max: number): number {
		const raw = this.plain(name)
		if (raw === undefined) return fallback
		if (!/^\d+$/u.test(raw) || Number(raw) < min || Number(raw) > max) {
			this.problems.push(`${name} ${JSON.stringify(raw)} is not an integer from ${min} to ${max}.`)
			return fallback
		}
		return Number(raw)
	}

	choice<T extends string>(name: string, choices: readonly T[], fallback: T): T {
		const raw = this.plain(name)
		if (raw === undefined) return fallback
		const value = raw.toLowerCase() as T
		if (!choices.includes(value)) {
			this.problems.push(`${name} ${JSON.stringify(raw)} is not one of ${choices.join(', ')}.`)
			return fallback
		}
		return value
	}

	boolean(name: string, fallback: boolean): boolean {
		const raw = this.plain(name)
		if (raw === undefined) return fallback
		const value = raw.toLowerCase()
		if (value === 'true') return true
		if (value === 'false') return false
		this.problems.push(`${name} ${JSON.stringify(raw)} is not true or false.`)
		return fallback
	}

	/** 逗號或空白分隔的清單。 */
	list(name: string): readonly string[] | undefined {
		const raw = this.plain(name)
		if (raw === undefined) return undefined
		return raw.split(/[\s,]+/u).filter(item => item !== '')
	}
}

function readSecretKeyring(reader: Reader): SecretKeyring | undefined {
	const current = reader.secret('SPECDESK_SECRET_KEY')
	const previous = reader.secret('SPECDESK_SECRET_KEY_PREVIOUS')
	let currentBytes: Buffer | undefined
	if (current.value === undefined) {
		if (!current.failed) reader.problems.push(`SPECDESK_SECRET_KEY is not set. It is required in every mode, local development and tests included, and is never generated for you. ${SECRET_KEY_GENERATE_HINT} Keep it outside the data directory, or pass it as a file with SPECDESK_SECRET_KEY_FILE.`)
	}
	else {
		reader.secretLiterals.push(current.value)
		const decoded = decodeSecretKey(current.value)
		if (decoded.ok) currentBytes = decoded.bytes
		else reader.problems.push(`${current.via} ${decoded.reason}. ${SECRET_KEY_GENERATE_HINT}`)
	}
	const previousBytes: Buffer[] = []
	let previousValid = true
	if (previous.value !== undefined) {
		const entries = previous.value.split(/[\s,]+/u).filter(entry => entry !== '')
		entries.forEach((entry, index) => {
			const position = `entry ${index + 1} of ${previous.via}`
			const decoded = decodeSecretKey(entry)
			if (!decoded.ok) {
				reader.problems.push(`${position} ${decoded.reason}.`)
				previousValid = false
				return
			}
			if (currentBytes?.equals(decoded.bytes)) {
				reader.problems.push(`${position} is the same key as SPECDESK_SECRET_KEY; list only keys that were replaced.`)
				previousValid = false
				return
			}
			const earlier = previousBytes.findIndex(bytes => bytes.equals(decoded.bytes))
			if (earlier !== -1) {
				reader.problems.push(`${position} repeats entry ${earlier + 1}.`)
				previousValid = false
				return
			}
			previousBytes.push(decoded.bytes)
		})
		for (const entry of entries) reader.secretLiterals.push(entry)
	}
	if (!currentBytes || previous.failed || !previousValid) return undefined
	return SecretKeyring.fromKeys(currentBytes, previousBytes)
}

/**
 * PostgreSQL 網址的嚴格形狀：`scheme://[userinfo@]host[:port]/database[?query]`。userinfo、host、
 * 資料庫名稱和查詢參數裡都不能有沒編碼的 `@`；資料庫名稱只有一段；不接受 fragment。
 */
const POSTGRES_URL_SHAPE = /^(?<scheme>postgres(?:ql)?):\/\/(?:(?<userinfo>[^@/?#]*)@)?(?<authority>[^@/?#]+)(?<database>\/[^@/?#]*)?(?:\?(?<query>[^@#]*))?$/iu
/** RFC 3986 的 userinfo：unreserved、sub-delims、`:` 和合法的百分比編碼。 */
const USERINFO_SHAPE = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:]|%[0-9A-Fa-f]{2})*$/u

const DATABASE_URL_HINT ='Use sqlite:///<absolute path>, or postgres://<user>:<password>@<host>[:<port>]/<database>.'

function readDatabase(reader: Reader, home: string): DatabaseConfig {
	const fallback: DatabaseConfig = { kind: 'sqlite', path: join(home, DEFAULT_SQLITE_FILE_NAME) }
	const read = reader.secret('SPECDESK_DATABASE_URL')
	if (read.value === undefined) return fallback
	// 網址可能帶密碼，所以錯誤訊息只描述問題，不引用網址。
	const raw = read.value.trim()
	if (/^sqlite:/iu.test(raw)) {
		let path = raw.slice('sqlite:'.length)
		if (path.startsWith('//')) path = path.slice(2)
		try {
			path = decodeURIComponent(path)
		}
		catch {
			reader.problems.push(`${read.via} is not a valid SQLite URL. ${DATABASE_URL_HINT}`)
			return fallback
		}
		if (!isAbsolute(path)) {
			reader.problems.push(`${read.via} names a SQLite file without an absolute path. ${DATABASE_URL_HINT}`)
			return fallback
		}
		return { kind: 'sqlite', path: resolve(path) }
	}
	if (/^postgres(?:ql)?:\/\//iu.test(raw)) {
		// 先用嚴格的寫法拆開，再交給 URL 檢查 host 和 port。沒有百分比編碼的 `@`、`/`、`?`、`#` 會讓
		// URL 把密碼的一部分當成 host 或路徑（`postgres://alice:123/secret@db/specdesk` 的 host 是 alice），
		// 遮蔽後的顯示就會帶出密碼，所以一律拒絕。
		const strict = POSTGRES_URL_SHAPE.exec(raw)
		if (!strict || (strict.groups!.userinfo !== undefined && !USERINFO_SHAPE.test(strict.groups!.userinfo))) {
			reader.problems.push(`${read.via} is not a valid PostgreSQL URL; percent-encode @ / : ? # and other reserved characters in the user name and password. ${DATABASE_URL_HINT}`)
			return fallback
		}
		let url: URL
		try {
			url = new URL(raw)
		}
		catch {
			reader.problems.push(`${read.via} is not a valid PostgreSQL URL. ${DATABASE_URL_HINT}`)
			return fallback
		}
		const { scheme, userinfo, authority, database, query } = strict.groups as Record<string, string | undefined>
		if (!url.hostname || !authority || !database || database === '/') {
			reader.problems.push(`${read.via} needs a host and a database name. ${DATABASE_URL_HINT}`)
			return fallback
		}
		// 登記給 log 遮蔽的是整個網址、`user:password@` 這一段和帶密碼的查詢參數；不登記單獨的密碼，
		// 否則像 `specdesk` 這樣的常見字會讓 log 裡每一個同樣的字都被遮掉，反而洩漏密碼是什麼。
		reader.secretLiterals.push(raw)
		const hasPassword = userinfo?.includes(':') === true
		if (hasPassword) reader.secretLiterals.push(`${userinfo}@`)
		for (const pair of (query ?? '').split('&').filter(item => /^[^=]*pass[^=]*=./iu.test(item))) reader.secretLiterals.push(pair)
		const user = userinfo === undefined ? '' : `${userinfo.split(':')[0]}${hasPassword ? ':<redacted>' : ''}@`
		const display = `${scheme!.toLowerCase()}://${user}${authority}${database}${query === undefined ? '' : '?<redacted>'}`
		return { kind: 'postgres', url: new SecretValue(raw), display }
	}
	reader.problems.push(`${read.via} uses an unsupported scheme. ${DATABASE_URL_HINT}`)
	return fallback
}

const ENV_LABELS: NetworkSettingLabels = Object.freeze({ host: 'SPECDESK_LISTEN_HOST', origin: 'SPECDESK_PUBLIC_URL / SPECDESK_ALLOWED_ORIGINS' })

/** `true`、`false`，或信任的 proxy 清單（IP 或 CIDR，逗號或空白分隔；D510）。 */
function readTrustProxy(reader: Reader): TrustProxy {
	const entries = reader.list('SPECDESK_TRUST_PROXY')
	if (entries === undefined) return false
	if (entries.length === 1 && /^(?:true|false)$/iu.test(entries[0]!)) return entries[0]!.toLowerCase() === 'true'
	const trusted: string[] = []
	let valid = entries.length > 0
	if (!valid) reader.problems.push('SPECDESK_TRUST_PROXY lists no address.')
	for (const entry of entries) {
		const parsed = parseTrustedProxy(entry)
		if (parsed === undefined) {
			reader.problems.push(`SPECDESK_TRUST_PROXY ${JSON.stringify(entry)} is not true, false, an IP address or a CIDR range (prefix length 1 or more).`)
			valid = false
		}
		else if (!trusted.includes(parsed)) trusted.push(parsed)
	}
	return valid ? Object.freeze(trusted) : false
}

function readNetwork(reader: Reader, env: Env): PlatformNetworkConfig {
	const listenHostRaw = reader.plain('SPECDESK_LISTEN_HOST')
	// Nitro 的 node-server 用 `NITRO_PORT || PORT` 決定 port；這裡只驗證，不另外取名字。
	const portVariable = env.NITRO_PORT?.trim() ? 'NITRO_PORT' : 'PORT'
	const port = reader.integer(portVariable, DEFAULT_PORT, 1, 65535)
	if (portVariable === 'NITRO_PORT') reader.sources.set('PORT', 'environment')
	const publicUrlRaw = reader.plain('SPECDESK_PUBLIC_URL')
	const allowedRaw = reader.list('SPECDESK_ALLOWED_ORIGINS') ?? []
	const trustProxy = readTrustProxy(reader)

	let valid = true
	let listenHost: string | undefined
	if (listenHostRaw !== undefined) {
		const parsed = parseBindHost(listenHostRaw, { host: 'SPECDESK_LISTEN_HOST', origin: 'SPECDESK_ALLOWED_ORIGINS' })
		if (parsed.ok) listenHost = parsed.value.host
		else {
			reader.problems.push(parsed.message)
			valid = false
		}
	}
	let publicUrl: string | undefined
	if (publicUrlRaw !== undefined) {
		const parsed = parseConfiguredOrigin(publicUrlRaw, { host: 'SPECDESK_LISTEN_HOST', origin: 'SPECDESK_PUBLIC_URL' })
		if (parsed.ok) publicUrl = parsed.value.origin
		else {
			reader.problems.push(parsed.message)
			valid = false
		}
	}
	const allowedOrigins: string[] = []
	for (const raw of allowedRaw) {
		const parsed = parseConfiguredOrigin(raw, { host: 'SPECDESK_LISTEN_HOST', origin: 'SPECDESK_ALLOWED_ORIGINS' })
		if (!parsed.ok) {
			reader.problems.push(parsed.message)
			valid = false
		}
		// 和公開網址相同的 origin 不必重複列出，重複時略過。
		else if (parsed.value.origin !== publicUrl && !allowedOrigins.includes(parsed.value.origin)) allowedOrigins.push(parsed.value.origin)
	}

	let configured: NetworkConfig | undefined
	if (valid && (listenHost !== undefined || publicUrl !== undefined || allowedOrigins.length > 0)) {
		const origins = [...(publicUrl === undefined ? [] : [publicUrl]), ...allowedOrigins]
		const resolved = resolveNetworkConfig({ ...(listenHost === undefined ? {} : { host: listenHost }), origins, port, labels: ENV_LABELS })
		if (resolved.ok) configured = resolved.value
		else reader.problems.push(resolved.message)
	}
	return Object.freeze({ listenHost, port, publicUrl, allowedOrigins: Object.freeze(allowedOrigins), configured, trustProxy })
}

function readAuthProviders(reader: Reader): readonly AuthProvider[] {
	const listed = reader.list('SPECDESK_AUTH_PROVIDERS')
	if (listed === undefined) return Object.freeze(['local'])
	const providers: AuthProvider[] = []
	for (const raw of listed) {
		const provider = raw.toLowerCase() as AuthProvider
		if (!AUTH_PROVIDERS.includes(provider)) reader.problems.push(`SPECDESK_AUTH_PROVIDERS lists ${JSON.stringify(raw)}, which is not a sign-in provider this version supports (${AUTH_PROVIDERS.join(', ')}).`)
		else if (providers.includes(provider)) reader.problems.push(`SPECDESK_AUTH_PROVIDERS lists ${provider} more than once.`)
		else providers.push(provider)
	}
	return Object.freeze(providers)
}

/**
 * 讀取並驗證平台設定。有任何問題時丟出 {@link PlatformConfigError}，一次列出全部問題。
 */
export function loadPlatformConfig(env: Env = process.env, options: LoadOptions = {}): PlatformConfig {
	const reader = new Reader(env, options.readFile ?? (path => readFileSync(path, 'utf8')))
	reader.plain('SPECDESK_HOME')
	const home = resolveSpecdeskHome(env)
	const database = readDatabase(reader, home)
	const network = readNetwork(reader, env)
	const logLevel = reader.choice('SPECDESK_LOG_LEVEL', LOG_LEVELS, 'info')
	const compressResponses = reader.boolean('SPECDESK_COMPRESS_RESPONSES', true)
	const secretKey = readSecretKeyring(reader)
	const providers = readAuthProviders(reader)
	const allowLocalRemotes = reader.boolean('SPECDESK_ALLOW_LOCAL_REMOTES', false)
	const policy: PlatformPolicy = Object.freeze({
		projectCreators: reader.choice<ProjectCreators>('SPECDESK_PROJECT_CREATORS', ['admins', 'everyone'], 'admins'),
		tokenMaxLifetimeDays: reader.integer('SPECDESK_TOKEN_MAX_LIFETIME_DAYS', 365, 1, 3650),
		personalTokenElevatedPermissions: reader.choice<PersonalTokenElevatedPermissions>('SPECDESK_PERSONAL_TOKEN_ELEVATED_PERMISSIONS', ['allow', 'deny'], 'allow'),
		passwordMinLength: reader.integer('SPECDESK_PASSWORD_MIN_LENGTH', 12, 8, 128),
		signInRateLimit: Object.freeze({
			maxAttempts: reader.integer('SPECDESK_SIGN_IN_MAX_ATTEMPTS', 10, 1, 1000),
			windowSeconds: reader.integer('SPECDESK_SIGN_IN_WINDOW_SECONDS', 60, 1, 86400),
		}),
		assetMaxBytes: reader.integer('SPECDESK_ASSET_MAX_BYTES', ASSET_MAX_BYTES_DEFAULT, ASSET_MAX_BYTES_MIN, ASSET_MAX_BYTES_CEILING),
		guardLimits: Object.freeze({
			combinations: reader.integer(GUARD_COMBINATION_LIMIT_VARIABLE, GUARD_COMBINATION_LIMIT_DEFAULT, GUARD_COMBINATION_LIMIT_MIN, GUARD_COMBINATION_LIMIT_CEILING),
			work: reader.integer(GUARD_WORK_LIMIT_VARIABLE, GUARD_WORK_LIMIT_DEFAULT, GUARD_WORK_LIMIT_MIN, GUARD_WORK_LIMIT_CEILING),
		}),
		checkLimits: Object.freeze({
			lifecycleWork: reader.integer(LIFECYCLE_WORK_LIMIT_VARIABLE, LIFECYCLE_WORK_LIMIT_DEFAULT, LIFECYCLE_WORK_LIMIT_MIN, LIFECYCLE_WORK_LIMIT_CEILING),
			proofCases: reader.integer(PROOF_CASE_LIMIT_VARIABLE, PROOF_CASE_LIMIT_DEFAULT, PROOF_CASE_LIMIT_MIN, PROOF_CASE_LIMIT_CEILING),
			claims: reader.integer(CLAIM_LIMIT_VARIABLE, CLAIM_LIMIT_DEFAULT, CLAIM_LIMIT_MIN, CLAIM_LIMIT_CEILING),
		}),
	})
	if (providers.length === 0 && reader.problems.every(problem => !problem.startsWith('SPECDESK_AUTH_PROVIDERS')))
		reader.problems.push('SPECDESK_AUTH_PROVIDERS lists no sign-in provider.')
	if (reader.problems.length > 0 || !secretKey) throw new PlatformConfigError(reader.problems)

	const config = {
		home,
		database,
		network,
		logLevel,
		compressResponses,
		secretKey,
		auth: Object.freeze({ providers }),
		policy,
		git: Object.freeze({ allowLocalRemotes }),
	} as PlatformConfig
	metadata.set(config, { sources: reader.sources, secretLiterals: Object.freeze(reader.secretLiterals.filter(literal => literal.length >= 8)) })
	Object.defineProperties(config, {
		toJSON: { value: () => describePlatformConfig(config), enumerable: false },
		toString: { value: () => '[PlatformConfig]', enumerable: false },
		[inspect.custom]: { value: () => `PlatformConfig ${inspect(describePlatformConfig(config), { depth: 4 })}`, enumerable: false },
	})
	return Object.freeze(config)
}

function displayValue(config: PlatformConfig, name: string): string {
	switch (name) {
		case 'SPECDESK_HOME': return config.home
		case 'SPECDESK_DATABASE_URL': return config.database.kind === 'sqlite' ? `sqlite://${config.database.path}` : config.database.display
		case 'SPECDESK_LISTEN_HOST': return config.network.configured?.bindHost ?? config.network.listenHost ?? '127.0.0.1'
		case 'PORT': return String(config.network.port)
		case 'SPECDESK_PUBLIC_URL': return config.network.publicUrl ?? ''
		case 'SPECDESK_ALLOWED_ORIGINS': return config.network.allowedOrigins.join(', ')
		case 'SPECDESK_TRUST_PROXY': return typeof config.network.trustProxy === 'boolean' ? String(config.network.trustProxy) : config.network.trustProxy.join(', ')
		case 'SPECDESK_COMPRESS_RESPONSES': return String(config.compressResponses)
		case 'SPECDESK_LOG_LEVEL': return config.logLevel
		case 'SPECDESK_ALLOW_LOCAL_REMOTES': return String(config.git.allowLocalRemotes)
		case 'SPECDESK_SECRET_KEY': return 'set'
		case 'SPECDESK_SECRET_KEY_PREVIOUS': {
			const count = config.secretKey.previousKeyIds.length
			return count === 0 ? 'unset' : `set (${count} key${count === 1 ? '' : 's'})`
		}
		case 'SPECDESK_AUTH_PROVIDERS': return config.auth.providers.join(', ')
		case 'SPECDESK_PROJECT_CREATORS': return config.policy.projectCreators
		case 'SPECDESK_TOKEN_MAX_LIFETIME_DAYS': return String(config.policy.tokenMaxLifetimeDays)
		case 'SPECDESK_PERSONAL_TOKEN_ELEVATED_PERMISSIONS': return config.policy.personalTokenElevatedPermissions
		case 'SPECDESK_PASSWORD_MIN_LENGTH': return String(config.policy.passwordMinLength)
		case 'SPECDESK_SIGN_IN_MAX_ATTEMPTS': return String(config.policy.signInRateLimit.maxAttempts)
		case 'SPECDESK_SIGN_IN_WINDOW_SECONDS': return String(config.policy.signInRateLimit.windowSeconds)
		case 'SPECDESK_ASSET_MAX_BYTES': return String(config.policy.assetMaxBytes)
		case GUARD_COMBINATION_LIMIT_VARIABLE: return String(config.policy.guardLimits.combinations)
		case GUARD_WORK_LIMIT_VARIABLE: return String(config.policy.guardLimits.work)
		case LIFECYCLE_WORK_LIMIT_VARIABLE: return String(config.policy.checkLimits.lifecycleWork)
		case PROOF_CASE_LIMIT_VARIABLE: return String(config.policy.checkLimits.proofCases)
		case CLAIM_LIMIT_VARIABLE: return String(config.policy.checkLimits.claims)
		default: throw new Error(`Unknown platform configuration variable ${name}.`)
	}
}

/**
 * 遮蔽後的生效設定，給 Workbench 的唯讀設定頁（P0-18）和設定物件的字串化使用。
 * 機密只顯示有沒有設定；資料庫網址遮掉密碼和查詢參數。
 */
export function describePlatformConfig(config: PlatformConfig): readonly PlatformConfigEntry[] {
	const sources = metadata.get(config)?.sources
	const effective = effectiveNetworks.get(config)
	return Object.freeze(CONFIG_VARIABLES.map((variable) => {
		const entry = {
			name: variable.name,
			category: variable.category,
			source: sources?.get(variable.name) ?? 'default' as ConfigSource,
			secret: variable.secret,
			value: displayValue(config, variable.name),
		}
		if (effective) Object.assign(entry, effectiveNetworkEntry(variable.name, effective) ?? {})
		return Object.freeze(entry)
	}))
}

/**
 * 伺服器決定網路設定之後的實際值（{@link recordEffectiveNetwork}）：`specdesk dev` 的旗標、
 * 相容用的 loopback `HOST`/`NITRO_HOST` 和 Unix socket 都會蓋過環境變數本身的值。
 */
function effectiveNetworkEntry(name: string, effective: EffectiveNetwork): Pick<PlatformConfigEntry, 'source' | 'value'> | undefined {
	const { network, provenance } = effective
	switch (name) {
		case 'SPECDESK_LISTEN_HOST':
			return { source: provenance.host, value: provenance.host === 'NITRO_UNIX_SOCKET' ? 'unix socket' : network.bindHost }
		case 'SPECDESK_PUBLIC_URL':
			// 命令列的 --origin 取代了公開網址和允許的 origin，公開網址這一列就不再生效。
			return provenance.origins === 'command-line' ? { source: 'command-line', value: '' } : undefined
		case 'SPECDESK_ALLOWED_ORIGINS':
			return provenance.origins === 'command-line' ? { source: 'command-line', value: network.origins.map(origin => origin.origin).join(', ') } : undefined
		default:
			return undefined
	}
}

export type EffectiveNetwork = Readonly<{ network: NetworkConfig; provenance: NetworkProvenance }>
const effectiveNetworks = new WeakMap<object, EffectiveNetwork>()

/** 伺服器啟動時記下實際生效的網路設定（`server/plugins/loopback-guard.ts`），讓遮蔽後的檢視反映它。 */
export function recordEffectiveNetwork(config: PlatformConfig, effective: EffectiveNetwork): void {
	effectiveNetworks.set(config, effective)
}

/**
 * 設定裡機密的原始字串（至少 8 個字元），交給 log 遮蔽（`registerSecretLiterals`），
 * 即使有程式誤印也不會出現在 log 裡。只給遮蔽使用。
 */
export function secretLiteralsForRedaction(config: PlatformConfig): readonly string[] {
	return metadata.get(config)?.secretLiterals ?? []
}

/**
 * 伺服器讀完設定後，把機密從 `process.env` 移除，之後啟動的子程序（git 和它的 hook、瀏覽器）
 * 不會繼承到。
 */
export function scrubSecretEnvironment(env: Record<string, string | undefined>): void {
	for (const name of SECRET_VARIABLES) {
		delete env[name]
		delete env[`${name}_FILE`]
	}
}

let active: PlatformConfig | undefined

/** 伺服器啟動時設定一次（測試也可以用）；傳 undefined 清除。guard 抽象、Lifecycle 檢查和公式證明的上限跟著生效（語意層不讀平台設定，D415、D421）。 */
export function setPlatformConfig(config: PlatformConfig | undefined): void {
	active = config
	setGuardLimits(config?.policy.guardLimits)
	setCheckLimits(config?.policy.checkLimits)
}

/** 目前生效的平台設定；還沒載入時丟出錯誤，不會退回去讀 `process.env`。 */
export function getPlatformConfig(): PlatformConfig {
	if (!active) throw new Error('The platform configuration has not been loaded.')
	return active
}
