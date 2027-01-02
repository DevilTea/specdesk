import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { inspect } from 'node:util'

import { afterAll, afterEach, describe, expect, it } from 'vitest'

import { diagnostics, setDiagnosticsLevel } from '../src/logging/diagnostics'
import {
	CONFIG_VARIABLES,
	describePlatformConfig,
	getPlatformConfig,
	loadPlatformConfig,
	recordEffectiveNetwork,
	PlatformConfigError,
	scrubSecretEnvironment,
	SECRET_VARIABLES,
	secretLiteralsForRedaction,
	setPlatformConfig,
	trimOneTrailingNewline,
	type PlatformConfig,
} from '../src/platform/config'
import { activeClaimLimit, CLAIM_LIMIT_CEILING, activeCheckLimits, activeEventPathReplayWork, activeLifecycleAnalysisLimits, activeLifecycleLimits, activeProofLimits, CHECK_LIMITS_DEFAULT } from '../src/platform/semantic/check-limits'
import { RESULT_LIMIT } from '../src/platform/semantic/claim-runner'
import { activeGuardLimits, GUARD_LIMITS_DEFAULT } from '../src/platform/semantic/guard-limits'
import { clearSecretLiterals, redactCredentials, registerSecretLiterals } from '../src/server/access/credentials'
import { installLogRedaction } from '../src/server/access/redaction'
import { configureServerNetwork, UNIX_SOCKET_NETWORK_MESSAGE } from '../src/server/loopback-guard'
import { encodeDevHandoff, startupDiagnostics } from '../src/server/network-access'

// 驗收依據：29 §4（四個類別、機密支援 `_FILE`、HKDF 和輪替、Workbench 唯讀顯示生效的設定）、
// D121、D187、D190（SPECDESK_SECRET_KEY 每種模式必填、不自動產生），以及 P0-03 的驗收條件
// 「缺少或不合法的設定在啟動時明確失敗；機密不出現在 log」。

const newKey = () => randomBytes(32).toString('base64')
/** 這個檔案建立的暫存目錄（放測試金鑰和密碼），跑完全部刪掉。 */
const temporaryDirectories: string[] = []
function temporaryDirectory(prefix: string): string {
	const directory = mkdtempSync(join(tmpdir(), prefix))
	temporaryDirectories.push(directory)
	return directory
}
const home = temporaryDirectory('specdesk-config-home-')
const base = (extra: Record<string, string | undefined> = {}) => ({ SPECDESK_HOME: home, SPECDESK_SECRET_KEY: newKey(), ...extra })

afterAll(() => {
	for (const directory of temporaryDirectories) rmSync(directory, { recursive: true, force: true })
})

/** 載入設定，預期失敗，回傳錯誤。 */
function problemsOf(env: Record<string, string | undefined>, readFile?: (path: string) => string): PlatformConfigError {
	try {
		loadPlatformConfig(env, readFile ? { readFile } : {})
	}
	catch (error) {
		expect(error).toBeInstanceOf(PlatformConfigError)
		return error as PlatformConfigError
	}
	throw new Error('Expected the platform configuration to be refused.')
}

function secretFile(content: string): string {
	const directory = temporaryDirectory('specdesk-config-secret-')
	const path = join(directory, 'secret')
	writeFileSync(path, content, { mode: 0o600 })
	return path
}

afterEach(() => {
	setPlatformConfig(undefined)
	setDiagnosticsLevel('info')
	clearSecretLiterals()
})

describe('defaults', () => {
	it('needs only SPECDESK_SECRET_KEY and fills every other setting with its documented default', () => {
		const config = loadPlatformConfig({ SPECDESK_SECRET_KEY: newKey() })
		expect(config.home).toBe(join(homedir(), '.specdesk'))
		expect(config.database).toEqual({ kind: 'sqlite', path: join(config.home, 'specdesk.sqlite') })
		expect(config.network).toMatchObject({ listenHost: undefined, port: 3000, publicUrl: undefined, allowedOrigins: [], configured: undefined, trustProxy: false })
		expect(config.logLevel).toBe('info')
		expect(config.auth.providers).toEqual(['local'])
		expect(config.policy).toEqual({
			projectCreators: 'admins',
			tokenMaxLifetimeDays: 365,
			personalTokenElevatedPermissions: 'allow',
			passwordMinLength: 12,
			signInRateLimit: { maxAttempts: 10, windowSeconds: 60 },
			// D249：Asset 的單檔大小上限，預設 2 MiB。
			assetMaxBytes: 2 * 1024 * 1024,
			// D415：guard 抽象的組合上限和工作量上限。
			guardLimits: { combinations: 1_048_576, work: 50_000_000 },
			checkLimits: { lifecycleWork: 4_000_000, proofCases: 4096, claims: 5000 },
		})
		// 本機路徑當遠端預設關閉（23 §2〔推得：D26〕）；`specdesk dev` 也不會打開它。
		expect(config.git).toEqual({ allowLocalRemotes: false })
		expect(Object.isFrozen(config)).toBe(true)
	})

	it('treats a variable set to an empty string as unset', () => {
		const config = loadPlatformConfig(base({ SPECDESK_HOME: '', SPECDESK_LOG_LEVEL: '', SPECDESK_DATABASE_URL: '', SPECDESK_SECRET_KEY_PREVIOUS: '', SPECDESK_SECRET_KEY_FILE: '' }))
		expect(config.logLevel).toBe('info')
		expect(config.compressResponses).toBe(true)
		expect(config.database.kind).toBe('sqlite')
		expect(config.secretKey.previousKeyIds).toEqual([])
	})

	it('resolves SPECDESK_HOME and reads every documented variable', () => {
		const config = loadPlatformConfig(base({
			SPECDESK_HOME: join(home, 'data'),
			SPECDESK_LOG_LEVEL: 'WARN',
			SPECDESK_COMPRESS_RESPONSES: 'false',
			SPECDESK_AUTH_PROVIDERS: 'local',
			SPECDESK_PROJECT_CREATORS: 'everyone',
			SPECDESK_TOKEN_MAX_LIFETIME_DAYS: '90',
			SPECDESK_PERSONAL_TOKEN_ELEVATED_PERMISSIONS: 'deny',
			SPECDESK_PASSWORD_MIN_LENGTH: '16',
			SPECDESK_SIGN_IN_MAX_ATTEMPTS: '5',
			SPECDESK_SIGN_IN_WINDOW_SECONDS: '300',
			SPECDESK_ASSET_MAX_BYTES: '1048576',
			SPECDESK_GUARD_COMBINATION_LIMIT: '4096',
			SPECDESK_GUARD_WORK_LIMIT: '2000000',
			SPECDESK_LIFECYCLE_WORK_LIMIT: '1000000',
			SPECDESK_PROOF_CASE_LIMIT: '1024',
			SPECDESK_CLAIM_LIMIT: '200',
			SPECDESK_TRUST_PROXY: 'true',
			SPECDESK_ALLOW_LOCAL_REMOTES: 'true',
			PORT: '4000',
		}))
		expect(config.git).toEqual({ allowLocalRemotes: true })
		expect(config.home).toBe(join(home, 'data'))
		expect(config.database).toEqual({ kind: 'sqlite', path: join(home, 'data', 'specdesk.sqlite') })
		expect(config.logLevel).toBe('warn')
		expect(config.compressResponses).toBe(false)
		expect(config.network).toMatchObject({ port: 4000, trustProxy: true })
		expect(config.policy).toEqual({
			projectCreators: 'everyone',
			tokenMaxLifetimeDays: 90,
			personalTokenElevatedPermissions: 'deny',
			passwordMinLength: 16,
			signInRateLimit: { maxAttempts: 5, windowSeconds: 300 },
			assetMaxBytes: 1048576,
			guardLimits: { combinations: 4096, work: 2_000_000 },
			checkLimits: { lifecycleWork: 1_000_000, proofCases: 1024, claims: 200 },
		})
	})
})

describe('guard abstraction limits (D415)', () => {
	it('accepts each limit within its range and refuses values outside it', () => {
		expect(loadPlatformConfig(base({ SPECDESK_GUARD_COMBINATION_LIMIT: '1', SPECDESK_GUARD_WORK_LIMIT: '1000' })).policy.guardLimits).toEqual({ combinations: 1, work: 1000 })
		expect(loadPlatformConfig(base({ SPECDESK_GUARD_COMBINATION_LIMIT: '1000000000', SPECDESK_GUARD_WORK_LIMIT: '1000000000000' })).policy.guardLimits).toEqual({ combinations: 1_000_000_000, work: 1_000_000_000_000 })
		expect(problemsOf(base({ SPECDESK_GUARD_COMBINATION_LIMIT: '0', SPECDESK_GUARD_WORK_LIMIT: '999' })).problems).toEqual([
			'SPECDESK_GUARD_COMBINATION_LIMIT "0" is not an integer from 1 to 1000000000.',
			'SPECDESK_GUARD_WORK_LIMIT "999" is not an integer from 1000 to 1000000000000.',
		])
		expect(problemsOf(base({ SPECDESK_GUARD_COMBINATION_LIMIT: 'unlimited' })).problems).toEqual(['SPECDESK_GUARD_COMBINATION_LIMIT "unlimited" is not an integer from 1 to 1000000000.'])
	})

	it('puts the limits into effect with the configuration and back to the defaults when it is cleared', () => {
		const config = loadPlatformConfig(base({ SPECDESK_GUARD_COMBINATION_LIMIT: '4096', SPECDESK_GUARD_WORK_LIMIT: '2000000' }))
		try {
			setPlatformConfig(config)
			expect(activeGuardLimits()).toEqual({ combinations: 4096, work: 2_000_000 })
			expect(describePlatformConfig(config).filter(entry => entry.name.startsWith('SPECDESK_GUARD_'))).toEqual([
				{ name: 'SPECDESK_GUARD_COMBINATION_LIMIT', category: 'policy', source: 'environment', secret: false, value: '4096' },
				{ name: 'SPECDESK_GUARD_WORK_LIMIT', category: 'policy', source: 'environment', secret: false, value: '2000000' },
			])
		}
		finally {
			setPlatformConfig(undefined)
		}
		expect(activeGuardLimits()).toEqual(GUARD_LIMITS_DEFAULT)
	})
})

describe('SPECDESK_SECRET_KEY is required (D190)', () => {
	it('fails without it, explaining how to generate one', () => {
		const error = problemsOf({ SPECDESK_HOME: home })
		expect(error.problems).toHaveLength(1)
		expect(error.problems[0]).toContain('SPECDESK_SECRET_KEY is not set')
		expect(error.problems[0]).toContain('openssl rand -base64 32')
		expect(error.problems[0]).toContain('never generated for you')
		expect(error.message).toContain('Platform configuration')
	})

	it('fails for a key that is too short, not base64 or a placeholder, naming the reason but never the key', () => {
		const short = randomBytes(16).toString('base64')
		const cases: [string, string][] = [
			[short, 'decodes to 16 bytes; at least 32 are required'],
			['correct horse battery staple', 'is not base64'],
			[Buffer.alloc(32, 7).toString('base64'), 'repeats a single byte value, which looks like a placeholder'],
		]
		for (const [key, reason] of cases) {
			const error = problemsOf({ SPECDESK_HOME: home, SPECDESK_SECRET_KEY: key })
			expect(error.problems, key).toEqual([expect.stringContaining(`SPECDESK_SECRET_KEY ${reason}`)])
			expect(error.message).toContain('openssl rand -base64 32')
			expect(error.message).not.toContain(key)
		}
	})
})

describe('_FILE variants', () => {
	it('reads SPECDESK_SECRET_KEY_FILE and trims exactly one trailing newline', () => {
		const key = newKey()
		const direct = loadPlatformConfig({ SPECDESK_HOME: home, SPECDESK_SECRET_KEY: key })
		for (const content of [key, `${key}\n`, `${key}\r\n`]) {
			const viaFile = loadPlatformConfig({ SPECDESK_HOME: home, SPECDESK_SECRET_KEY_FILE: secretFile(content) })
			expect(viaFile.secretKey.currentKeyId, JSON.stringify(content.slice(-2))).toBe(direct.secretKey.currentKeyId)
		}
		const twoNewlines = problemsOf({ SPECDESK_HOME: home, SPECDESK_SECRET_KEY_FILE: secretFile(`${key}\n\n`) })
		expect(twoNewlines.problems).toEqual([expect.stringContaining('SPECDESK_SECRET_KEY (read from SPECDESK_SECRET_KEY_FILE) is not base64')])
		expect(twoNewlines.message).not.toContain(key)
		expect(trimOneTrailingNewline('a\n\n')).toBe('a\n')
		expect(trimOneTrailingNewline('a\r\n')).toBe('a')
		expect(trimOneTrailingNewline('a')).toBe('a')
	})

	it('reads every secret from a file: the previous keys and the database URL too', () => {
		const old = newKey()
		const config = loadPlatformConfig({
			SPECDESK_HOME: home,
			SPECDESK_SECRET_KEY: newKey(),
			SPECDESK_SECRET_KEY_PREVIOUS_FILE: secretFile(`${old}\n`),
			SPECDESK_DATABASE_URL_FILE: secretFile('postgres://specdesk:s3cr3t-pass@db.internal:5432/specdesk\n'),
		})
		expect(config.secretKey.previousKeyIds).toHaveLength(1)
		expect(config.database).toMatchObject({ kind: 'postgres', display: 'postgres://specdesk:<redacted>@db.internal:5432/specdesk' })
		expect(config.database.kind === 'postgres' && config.database.url.reveal()).toBe('postgres://specdesk:s3cr3t-pass@db.internal:5432/specdesk')
		const sources = Object.fromEntries(describePlatformConfig(config).map(entry => [entry.name, entry.source]))
		expect(sources).toMatchObject({ SPECDESK_SECRET_KEY: 'environment', SPECDESK_SECRET_KEY_PREVIOUS: 'file', SPECDESK_DATABASE_URL: 'file', SPECDESK_LOG_LEVEL: 'default' })
	})

	it('refuses setting both a variable and its _FILE form, for every secret', () => {
		const path = secretFile(newKey())
		for (const name of ['SPECDESK_SECRET_KEY', 'SPECDESK_SECRET_KEY_PREVIOUS', 'SPECDESK_DATABASE_URL']) {
			const value = name === 'SPECDESK_DATABASE_URL' ? 'sqlite:///tmp/specdesk.sqlite' : newKey()
			const env = { ...base(), [name]: value, [`${name}_FILE`]: path }
			const error = problemsOf(env)
			expect(error.problems, name).toContain(`${name} and ${name}_FILE are both set; set only one of them.`)
			expect(error.message).not.toContain(value)
		}
	})

	it('reports a file that cannot be read or is empty', () => {
		const missing = join(home, 'no-such-secret')
		expect(problemsOf({ SPECDESK_HOME: home, SPECDESK_SECRET_KEY_FILE: missing }).problems).toEqual([`SPECDESK_SECRET_KEY_FILE names ${missing}, which cannot be read (ENOENT).`])
		const empty = secretFile('\n')
		expect(problemsOf({ SPECDESK_HOME: home, SPECDESK_SECRET_KEY_FILE: empty }).problems).toEqual([`SPECDESK_SECRET_KEY_FILE names ${empty}, which is empty.`])
	})
})

describe('key rotation list (D187)', () => {
	it('reads previous keys separated by commas or newlines', () => {
		const [current, first, second] = [newKey(), newKey(), newKey()]
		const config = loadPlatformConfig({ SPECDESK_HOME: home, SPECDESK_SECRET_KEY: current, SPECDESK_SECRET_KEY_PREVIOUS: `${first},\n${second}` })
		expect(config.secretKey.previousKeyIds).toHaveLength(2)
		const entry = describePlatformConfig(config).find(item => item.name === 'SPECDESK_SECRET_KEY_PREVIOUS')
		expect(entry).toMatchObject({ value: 'set (2 keys)', secret: true })
	})

	it('keeps Git credentials readable and logs everyone out when the key is rotated through the environment', () => {
		const oldKey = newKey()
		const before = loadPlatformConfig({ SPECDESK_HOME: home, SPECDESK_SECRET_KEY: oldKey })
		const sealed = before.secretKey.gitCredentials.encrypt('https-token', 'project:p1')
		const signature = before.secretKey.sessions.sign('session-1')

		const after = loadPlatformConfig({ SPECDESK_HOME: home, SPECDESK_SECRET_KEY: newKey(), SPECDESK_SECRET_KEY_PREVIOUS: oldKey })
		expect(after.secretKey.sessions.verify('session-1', signature)).toBe(false)
		const decrypted = after.secretKey.gitCredentials.decrypt(sealed, 'project:p1')
		expect(decrypted.plaintext.toString('utf8')).toBe('https-token')
		expect(decrypted.stale).toBe(true)
		const moved = after.secretKey.gitCredentials.reencrypt(sealed, 'project:p1')
		expect(after.secretKey.gitCredentials.decrypt(moved.sealed, 'project:p1').stale).toBe(false)
	})

	it('refuses invalid, repeated or current keys in the list, by position only', () => {
		const current = newKey()
		const old = newKey()
		const short = randomBytes(8).toString('base64')
		const error = problemsOf({ SPECDESK_HOME: home, SPECDESK_SECRET_KEY: current, SPECDESK_SECRET_KEY_PREVIOUS: [old, short, current, old].join(',') })
		expect(error.problems).toEqual([
			'entry 2 of SPECDESK_SECRET_KEY_PREVIOUS decodes to 8 bytes; at least 32 are required.',
			'entry 3 of SPECDESK_SECRET_KEY_PREVIOUS is the same key as SPECDESK_SECRET_KEY; list only keys that were replaced.',
			'entry 4 of SPECDESK_SECRET_KEY_PREVIOUS repeats entry 1.',
		])
		for (const secret of [current, old, short]) expect(error.message).not.toContain(secret)
	})
})

describe('invalid settings fail together, in one readable error', () => {
	it('lists every problem at once', () => {
		const error = problemsOf({
			SPECDESK_HOME: home,
			SPECDESK_LOG_LEVEL: 'verbose',
			PORT: 'eighty',
			SPECDESK_AUTH_PROVIDERS: 'local,oidc',
			SPECDESK_PROJECT_CREATORS: 'nobody',
			SPECDESK_TOKEN_MAX_LIFETIME_DAYS: '0',
			SPECDESK_PERSONAL_TOKEN_ELEVATED_PERMISSIONS: 'maybe',
			SPECDESK_PASSWORD_MIN_LENGTH: '4',
			SPECDESK_SIGN_IN_MAX_ATTEMPTS: '-1',
			SPECDESK_SIGN_IN_WINDOW_SECONDS: '1.5',
			SPECDESK_TRUST_PROXY: 'yes',
			SPECDESK_PUBLIC_URL: 'https://specdesk.corp.example/app',
		})
		expect(error.problems).toEqual([
			'PORT "eighty" is not an integer from 1 to 65535.',
			'SPECDESK_TRUST_PROXY "yes" is not true, false, an IP address or a CIDR range (prefix length 1 or more).',
			expect.stringContaining('SPECDESK_PUBLIC_URL "https://specdesk.corp.example/app" is not an origin: it must have no path'),
			'SPECDESK_LOG_LEVEL "verbose" is not one of error, warn, info, debug.',
			expect.stringContaining('SPECDESK_SECRET_KEY is not set'),
			'SPECDESK_AUTH_PROVIDERS lists "oidc", which is not a sign-in provider this version supports (local).',
			'SPECDESK_PROJECT_CREATORS "nobody" is not one of admins, everyone.',
			'SPECDESK_TOKEN_MAX_LIFETIME_DAYS "0" is not an integer from 1 to 3650.',
			'SPECDESK_PERSONAL_TOKEN_ELEVATED_PERMISSIONS "maybe" is not one of allow, deny.',
			'SPECDESK_PASSWORD_MIN_LENGTH "4" is not an integer from 8 to 128.',
			'SPECDESK_SIGN_IN_MAX_ATTEMPTS "-1" is not an integer from 1 to 1000.',
			'SPECDESK_SIGN_IN_WINDOW_SECONDS "1.5" is not an integer from 1 to 86400.',
		])
		expect(error.message.split('\n')[0]).toBe('The platform configuration is invalid (12 problems):')
		for (const problem of error.problems) expect(error.message).toContain(`  - ${problem}`)
	})

	it('reads SPECDESK_TRUST_PROXY as true, false or a list of proxies, and refuses a list with any invalid entry', () => {
		const trustProxy = (value: string) => loadPlatformConfig(base({ SPECDESK_TRUST_PROXY: value })).network.trustProxy
		expect(trustProxy('TRUE')).toBe(true)
		expect(trustProxy('false')).toBe(false)
		expect(trustProxy('192.0.2.10')).toEqual(['192.0.2.10'])
		expect(trustProxy('192.0.2.10, 198.51.100.0/24 192.0.2.10')).toEqual(['192.0.2.10', '198.51.100.0/24'])
		expect(problemsOf(base({ SPECDESK_TRUST_PROXY: ',' })).problems).toEqual(['SPECDESK_TRUST_PROXY lists no address.'])
		// `true` 和位址不能混用：有一個項目不合法就不啟動，不會默默退回比較寬的設定。
		expect(problemsOf(base({ SPECDESK_TRUST_PROXY: '192.0.2.10,true,0.0.0.0/0' })).problems).toEqual([
			'SPECDESK_TRUST_PROXY "true" is not true, false, an IP address or a CIDR range (prefix length 1 or more).',
			'SPECDESK_TRUST_PROXY "0.0.0.0/0" is not true, false, an IP address or a CIDR range (prefix length 1 or more).',
		])
	})

	it('refuses an empty or repeated sign-in provider list', () => {
		expect(problemsOf(base({ SPECDESK_AUTH_PROVIDERS: ',' })).problems).toEqual(['SPECDESK_AUTH_PROVIDERS lists no sign-in provider.'])
		expect(problemsOf(base({ SPECDESK_AUTH_PROVIDERS: 'local,local' })).problems).toEqual(['SPECDESK_AUTH_PROVIDERS lists local more than once.'])
	})
})

describe('database URL', () => {
	it('accepts an absolute SQLite path and a PostgreSQL URL', () => {
		expect(loadPlatformConfig(base({ SPECDESK_DATABASE_URL: 'sqlite:///var/lib/specdesk/db.sqlite' })).database).toEqual({ kind: 'sqlite', path: '/var/lib/specdesk/db.sqlite' })
		expect(loadPlatformConfig(base({ SPECDESK_DATABASE_URL: 'sqlite:/var/lib/specdesk/db.sqlite' })).database).toEqual({ kind: 'sqlite', path: '/var/lib/specdesk/db.sqlite' })
		const postgres = loadPlatformConfig(base({ SPECDESK_DATABASE_URL: 'postgresql://specdesk@db.internal/specdesk?sslmode=require' })).database
		expect(postgres).toMatchObject({ kind: 'postgres', display: 'postgresql://specdesk@db.internal/specdesk?<redacted>' })
	})

	it('refuses other forms without quoting the URL, which may hold a password', () => {
		const cases: [string, string][] = [
			['sqlite:relative/path.sqlite', 'names a SQLite file without an absolute path'],
			['postgres://user:hunter2-password@/specdesk', 'is not a valid PostgreSQL URL'],
			['postgres://user:hunter2-password@db.internal', 'needs a host and a database name'],
			['mysql://user:hunter2-password@db/specdesk', 'uses an unsupported scheme'],
		]
		for (const [url, reason] of cases) {
			const error = problemsOf(base({ SPECDESK_DATABASE_URL: url }))
			expect(error.problems, url).toEqual([expect.stringContaining(`SPECDESK_DATABASE_URL ${reason}`)])
			expect(error.message).not.toContain('hunter2')
			expect(error.message).not.toContain(url)
		}
	})

	it('refuses a password with unencoded reserved characters, which URL parsing would turn into the host or path', () => {
		// `new URL` 把這個網址的 host 解成 alice、port 123，密碼的後半段變成路徑，遮蔽後的顯示就會帶出密碼。
		const cases = [
			'postgres://alice:123/secret@db.internal/specdesk',
			'postgres://alice:p@ss@db.internal/specdesk',
			'postgres://alice:12?secret@db.internal/specdesk',
			'postgres://alice:pa ss@db.internal/specdesk',
			'postgres://alice@db.internal/specdesk/extra',
			'postgres://alice@db.internal/specdesk#fragment',
		]
		for (const url of cases) {
			const error = problemsOf(base({ SPECDESK_DATABASE_URL: url }))
			expect(error.problems, url).toEqual([expect.stringContaining('SPECDESK_DATABASE_URL is not a valid PostgreSQL URL; percent-encode @ / : ? #')])
			expect(error.message).not.toContain('secret')
			expect(error.message).not.toContain(url)
		}
		const encoded = loadPlatformConfig(base({ SPECDESK_DATABASE_URL: 'postgres://alice:123%2Fsecret%40x@db.internal:5432/specdesk' })).database
		expect(encoded).toMatchObject({ kind: 'postgres', display: 'postgres://alice:<redacted>@db.internal:5432/specdesk' })
	})
})

describe('network settings', () => {
	it('needs an origin for a wildcard listen address', () => {
		expect(problemsOf(base({ SPECDESK_LISTEN_HOST: '0.0.0.0' })).problems).toEqual([expect.stringContaining('SPECDESK_LISTEN_HOST 0.0.0.0 listens on every network interface, so it needs at least one SPECDESK_PUBLIC_URL / SPECDESK_ALLOWED_ORIGINS')])
		expect(problemsOf(base({ SPECDESK_LISTEN_HOST: '10.0.0.5' })).problems).toEqual([expect.stringContaining('SPECDESK_LISTEN_HOST "10.0.0.5" is not accepted')])
	})

	it('combines the public URL and the allowed origins into the configured network', () => {
		const config = loadPlatformConfig(base({
			SPECDESK_LISTEN_HOST: '0.0.0.0',
			SPECDESK_PUBLIC_URL: 'https://Specdesk.Corp.Example/',
			SPECDESK_ALLOWED_ORIGINS: 'http://10.0.0.5:3000, https://specdesk.corp.example',
		}))
		expect(config.network.publicUrl).toBe('https://specdesk.corp.example')
		expect(config.network.allowedOrigins).toEqual(['http://10.0.0.5:3000'])
		expect(config.network.configured).toMatchObject({ bindHost: '0.0.0.0', wildcard: true, origins: [{ origin: 'https://specdesk.corp.example' }, { origin: 'http://10.0.0.5:3000' }] })
	})

	it('refuses ambiguous origin sets and invalid allowed origins', () => {
		expect(problemsOf(base({ SPECDESK_PUBLIC_URL: 'https://specdesk.corp', SPECDESK_ALLOWED_ORIGINS: 'http://specdesk.corp' })).problems).toEqual([expect.stringContaining('both use their scheme\'s default port')])
		expect(problemsOf(base({ SPECDESK_ALLOWED_ORIGINS: 'ftp://x.test' })).problems).toEqual([expect.stringContaining('SPECDESK_ALLOWED_ORIGINS "ftp://x.test" is not an origin')])
	})

	it('drives the server network when no specdesk dev handoff is present', () => {
		const wildcard = loadPlatformConfig(base({ SPECDESK_LISTEN_HOST: '::', SPECDESK_PUBLIC_URL: 'https://specdesk.corp.example' })).network
		const env: Record<string, string | undefined> = { HOST: '0.0.0.0' }
		expect(configureServerNetwork(env, { localSocket: false, platform: wildcard })).toMatchObject({ ok: true, value: { bindHost: '::', wildcard: true, origins: [{ origin: 'https://specdesk.corp.example' }] } })
		expect(env.NITRO_HOST).toBe('::')

		// 只設定 origin 時照舊綁 loopback，非 loopback 的 HOST 仍然被拒絕。
		const originsOnly = loadPlatformConfig(base({ SPECDESK_PUBLIC_URL: 'https://specdesk.corp.example' })).network
		expect(configureServerNetwork({ HOST: '::1' }, { localSocket: false, platform: originsOnly })).toMatchObject({ ok: true, value: { bindHost: '::1', origins: [{ origin: 'https://specdesk.corp.example' }] } })
		expect(configureServerNetwork({ HOST: '0.0.0.0' }, { localSocket: false, platform: originsOnly })).toMatchObject({ ok: false, message: expect.stringContaining('listens on loopback only') })

		// specdesk dev 的旗標優先於環境變數；沒有給的部分照樣用環境變數。
		const flags = { SPECDESK_INTERNAL_DEV_NETWORK: encodeDevHandoff({ host: '127.0.0.1', origins: [] }) }
		expect(configureServerNetwork(flags, { localSocket: false, platform: wildcard })).toMatchObject({ ok: true, value: { bindHost: '127.0.0.1', origins: [] }, provenance: { host: 'command-line', origins: 'command-line' } })
		const noFlags = { SPECDESK_INTERNAL_DEV_NETWORK: encodeDevHandoff({ origins: null }) }
		expect(configureServerNetwork(noFlags, { localSocket: false, platform: wildcard })).toMatchObject({ ok: true, value: { bindHost: '::', origins: [{ origin: 'https://specdesk.corp.example' }] }, provenance: { host: 'environment', origins: 'environment' } })
	})

	it('refuses PORT=0, which Nitro would turn into 3000 behind the duplicate loopback origin check', () => {
		expect(problemsOf(base({ PORT: '0' })).problems).toEqual(['PORT "0" is not an integer from 1 to 65535.'])
		expect(problemsOf(base({ NITRO_PORT: '0', PORT: '4000' })).problems).toEqual(['NITRO_PORT "0" is not an integer from 1 to 65535.'])
	})

	it('refuses a Unix domain socket combined with the network settings instead of ignoring them', () => {
		for (const extra of [{ SPECDESK_PUBLIC_URL: 'https://specdesk.corp.example' }, { SPECDESK_LISTEN_HOST: '127.0.0.1' }, { SPECDESK_ALLOWED_ORIGINS: 'http://10.0.0.5:3000' }]) {
			const platform = loadPlatformConfig(base(extra)).network
			expect(configureServerNetwork({ NITRO_UNIX_SOCKET: '/tmp/specdesk.sock' }, { localSocket: true, platform }), JSON.stringify(extra)).toEqual({ ok: false, message: UNIX_SOCKET_NETWORK_MESSAGE })
		}
		const plain = loadPlatformConfig(base()).network
		expect(configureServerNetwork({ NITRO_UNIX_SOCKET: '/tmp/specdesk.sock' }, { localSocket: true, platform: plain })).toMatchObject({ ok: true, provenance: { host: 'NITRO_UNIX_SOCKET' } })
	})
})

describe('the effective settings view reflects what the server actually uses', () => {
	/** 照伺服器 plugin 的順序：載入設定、決定網路設定、記下實際生效的值。 */
	function effectiveView(env: Record<string, string | undefined>, options: Readonly<{ localSocket?: boolean }> = {}) {
		const config = loadPlatformConfig(base(env))
		const resolved = configureServerNetwork({ ...env }, { localSocket: options.localSocket ?? false, platform: config.network })
		if (!resolved.ok) throw new Error(resolved.message)
		recordEffectiveNetwork(config, { network: resolved.value, provenance: resolved.provenance })
		return Object.fromEntries(describePlatformConfig(config).map(entry => [entry.name, entry]))
	}

	it('shows the specdesk dev --host and --origin values', () => {
		const view = effectiveView({
			SPECDESK_PUBLIC_URL: 'https://specdesk.corp.example',
			SPECDESK_INTERNAL_DEV_NETWORK: encodeDevHandoff({ host: '0.0.0.0', origins: ['http://10.0.0.5:3000'] }),
		})
		expect(view.SPECDESK_LISTEN_HOST).toMatchObject({ source: 'command-line', value: '0.0.0.0' })
		expect(view.SPECDESK_PUBLIC_URL).toMatchObject({ source: 'command-line', value: '' })
		expect(view.SPECDESK_ALLOWED_ORIGINS).toMatchObject({ source: 'command-line', value: 'http://10.0.0.5:3000' })
	})

	it('shows a loopback HOST or NITRO_HOST that chose the bind address', () => {
		expect(effectiveView({ HOST: 'localhost' }).SPECDESK_LISTEN_HOST).toMatchObject({ source: 'HOST', value: 'localhost' })
		expect(effectiveView({ NITRO_HOST: '::1' }).SPECDESK_LISTEN_HOST).toMatchObject({ source: 'NITRO_HOST', value: '::1' })
		expect(effectiveView({ SPECDESK_INTERNAL_DEV_NETWORK: encodeDevHandoff({ host: 'localhost', hostSource: 'HOST', origins: null }) }).SPECDESK_LISTEN_HOST).toMatchObject({ source: 'HOST', value: 'localhost' })
		expect(effectiveView({}).SPECDESK_LISTEN_HOST).toMatchObject({ source: 'default', value: '127.0.0.1' })
	})

	it('shows the environment values when nothing overrides them', () => {
		const view = effectiveView({ SPECDESK_LISTEN_HOST: '::', SPECDESK_PUBLIC_URL: 'https://specdesk.corp.example' })
		expect(view.SPECDESK_LISTEN_HOST).toMatchObject({ source: 'environment', value: '::' })
		expect(view.SPECDESK_PUBLIC_URL).toMatchObject({ source: 'environment', value: 'https://specdesk.corp.example' })
		expect(effectiveView({ NITRO_UNIX_SOCKET: '/tmp/s.sock' }, { localSocket: true }).SPECDESK_LISTEN_HOST).toMatchObject({ source: 'NITRO_UNIX_SOCKET', value: 'unix socket' })
	})
})

describe('security warnings at startup', () => {
	it('are emitted at warn level, so SPECDESK_LOG_LEVEL=warn still shows them', () => {
		const config = loadPlatformConfig(base({ SPECDESK_LISTEN_HOST: '0.0.0.0', SPECDESK_PUBLIC_URL: 'http://10.0.0.5:3000', SPECDESK_LOG_LEVEL: 'warn' }))
		const { notices, warnings } = startupDiagnostics('http://127.0.0.1:3000', config.network.configured!)
		expect(notices).toEqual(['specdesk: loopback URL http://127.0.0.1:3000', 'specdesk: configured origin http://10.0.0.5:3000'])
		expect(warnings).toEqual([expect.stringContaining('specdesk: warning: http://10.0.0.5:3000 is plain HTTP')])
		const httpsOnly = loadPlatformConfig(base({ SPECDESK_LISTEN_HOST: '::', SPECDESK_PUBLIC_URL: 'https://specdesk.corp.example' })).network.configured!
		expect(startupDiagnostics('http://127.0.0.1:3000', httpsOnly).warnings).toEqual([expect.stringContaining('the plain HTTP port 3000 is also reachable')])

		const written: string[] = []
		const original = { log: console.log, warn: console.warn }
		console.log = (...args: unknown[]) => written.push(`info ${args.join(' ')}`)
		console.warn = (...args: unknown[]) => written.push(`warn ${args.join(' ')}`)
		try {
			setDiagnosticsLevel(config.logLevel)
			// 和 server/plugins/loopback-guard.ts 相同的輸出方式。
			diagnostics.info(notices.join('\n'))
			for (const warning of warnings) diagnostics.warn(warning)
		}
		finally {
			Object.assign(console, original)
		}
		expect(written).toEqual([expect.stringContaining('warn specdesk: warning: http://10.0.0.5:3000 is plain HTTP')])
	})
})

describe('secrets never appear in errors, logs or serialized config', () => {
	const key = newKey()
	const previous = newKey()
	const password = 'pg-password-0123456789'
	const load = () => loadPlatformConfig({
		SPECDESK_HOME: home,
		SPECDESK_SECRET_KEY_FILE: secretFile(`${key}\n`),
		SPECDESK_SECRET_KEY_PREVIOUS: previous,
		SPECDESK_DATABASE_URL: `postgres://specdesk:${password}@db.internal:5432/specdesk?sslpassword=${password}-tls`,
	})
	const secrets = [key, previous, password]
	const expectClean = (text: string) => {
		for (const secret of secrets) expect(text, text).not.toContain(secret)
	}

	it('keeps them out of JSON, String and inspect forms of the config object', () => {
		const config = load()
		for (const form of [
			JSON.stringify(config),
			JSON.stringify({ config }),
			JSON.stringify(config.database),
			JSON.stringify(config.secretKey),
			String(config),
			`${config.secretKey}`,
			inspect(config),
			inspect(config, { depth: Infinity, showHidden: true }),
			inspect(config, { depth: Infinity, showHidden: true, customInspect: false }),
			inspect({ nested: config }, { depth: Infinity }),
		]) expectClean(form)
	})

	it('shows secrets only as set or unset in the redacted view for the read-only settings page', () => {
		const config = load()
		const view = describePlatformConfig(config)
		expect(view.map(entry => entry.name)).toEqual(CONFIG_VARIABLES.map(variable => variable.name))
		const byName = Object.fromEntries(view.map(entry => [entry.name, entry]))
		expect(byName.SPECDESK_SECRET_KEY).toEqual({ name: 'SPECDESK_SECRET_KEY', category: 'secrets', source: 'file', secret: true, value: 'set' })
		expect(byName.SPECDESK_SECRET_KEY_PREVIOUS).toMatchObject({ source: 'environment', value: 'set (1 key)' })
		expect(byName.SPECDESK_DATABASE_URL).toMatchObject({ source: 'environment', value: 'postgres://specdesk:<redacted>@db.internal:5432/specdesk?<redacted>' })
		expect(byName.SPECDESK_LOG_LEVEL).toMatchObject({ source: 'default', value: 'info', category: 'infrastructure' })
		expect(JSON.parse(JSON.stringify(config))).toEqual(JSON.parse(JSON.stringify(view)))
		expectClean(JSON.stringify(view))
		const unset = describePlatformConfig(loadPlatformConfig(base())).find(entry => entry.name === 'SPECDESK_SECRET_KEY_PREVIOUS')
		expect(unset).toMatchObject({ value: 'unset', source: 'default' })
	})

	it('redacts registered secrets from everything the server logs', () => {
		const config = load()
		registerSecretLiterals(secretLiteralsForRedaction(config))
		const written: unknown[][] = []
		const target = { log: (...args: unknown[]) => written.push(args), warn: (...args: unknown[]) => written.push(args), error: (...args: unknown[]) => written.push(args) } as unknown as Console
		const uninstall = installLogRedaction(target)
		try {
			target.error(`oops: SPECDESK_SECRET_KEY=${key} previous=${previous}`)
			target.log({ databaseUrl: config.database.kind === 'postgres' ? config.database.url.reveal() : '' })
		}
		finally {
			uninstall()
		}
		expect(written).toHaveLength(2)
		expectClean(written.map(args => args.join(' ')).join('\n'))
		expect(redactCredentials(`x ${key} y`)).toBe('x <redacted> y')
	})

	it('registers the URL and its user:password@ segment, never a bare password that may be a common word', () => {
		const url = 'postgres://specdesk:specdesk@db.internal/specdesk'
		const config = loadPlatformConfig(base({ SPECDESK_DATABASE_URL: url }))
		const literals = secretLiteralsForRedaction(config)
		expect(literals).toContain(url)
		expect(literals).toContain('specdesk:specdesk@')
		expect(literals).not.toContain('specdesk')
		registerSecretLiterals(literals)
		expect(redactCredentials('specdesk: serving Workspace /srv/specdesk')).toBe('specdesk: serving Workspace /srv/specdesk')
		expect(redactCredentials(`connecting to ${url}`)).toBe('connecting to <redacted>')
		expect(redactCredentials('auth specdesk:specdesk@db.internal')).toBe('auth <redacted>db.internal')
	})

	it('removes secrets from the environment the server hands to child processes', () => {
		const env: Record<string, string | undefined> = { SPECDESK_SECRET_KEY: key, SPECDESK_SECRET_KEY_FILE: '/run/secrets/k', SPECDESK_SECRET_KEY_PREVIOUS: previous, SPECDESK_DATABASE_URL: 'postgres://x', SPECDESK_HOME: home, PATH: '/bin' }
		scrubSecretEnvironment(env)
		expect(env).toEqual({ SPECDESK_HOME: home, PATH: '/bin' })
	})
})

describe('the loaded configuration', () => {
	it('is set once and read back; reading before loading fails instead of falling back to process.env', () => {
		expect(() => getPlatformConfig()).toThrow('The platform configuration has not been loaded.')
		const config: PlatformConfig = loadPlatformConfig(base())
		setPlatformConfig(config)
		expect(getPlatformConfig()).toBe(config)
	})

	it('applies SPECDESK_LOG_LEVEL to the diagnostics logger', () => {
		const written: string[] = []
		const original = { log: console.log, warn: console.warn, error: console.error }
		console.log = (...args: unknown[]) => written.push(`info ${args.join(' ')}`)
		console.warn = (...args: unknown[]) => written.push(`warn ${args.join(' ')}`)
		console.error = (...args: unknown[]) => written.push(`error ${args.join(' ')}`)
		try {
			for (const level of ['error', 'warn', 'info'] as const) {
				setDiagnosticsLevel(loadPlatformConfig(base({ SPECDESK_LOG_LEVEL: level })).logLevel)
				diagnostics.info(level)
				diagnostics.warn(level)
				diagnostics.error(level)
			}
		}
		finally {
			Object.assign(console, original)
		}
		expect(written).toEqual(['error error', 'warn warn', 'error warn', 'info info', 'warn info', 'error info'])
	})
})

describe('specdesk dev', () => {
	it('refuses to start without SPECDESK_SECRET_KEY, listing every problem before looking at the project', () => {
		const env: Record<string, string | undefined> = { ...process.env, SPECDESK_LOG_LEVEL: 'loud' }
		delete env.SPECDESK_SECRET_KEY
		const result = spawnSync(process.execPath, [resolve('bin/specdesk.mjs'), 'dev', '--host', 'no-such-host'], { encoding: 'utf8', env, timeout: 60_000 })
		expect(result.status).toBe(2)
		expect(result.stderr).toContain('The platform configuration is invalid (2 problems)')
		expect(result.stderr).toContain('SPECDESK_SECRET_KEY is not set')
		expect(result.stderr).toContain('openssl rand -base64 32')
		expect(result.stderr).toContain('SPECDESK_LOG_LEVEL "loud"')
		expect(result.stderr).not.toContain('no-such-host')
	})

	it('passes the secrets only to the server it starts, never to git or esbuild', () => {
		// git 的替身：記下自己拿到的環境變數，再交給真的 git。
		const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
		const shimDirectory = temporaryDirectory('specdesk-config-git-shim-')
		const log = join(shimDirectory, 'git-env.log')
		writeFileSync(join(shimDirectory, 'git'), `#!/bin/sh\nenv >> "${log}"\nexec "${realGit}" "$@"\n`)
		chmodSync(join(shimDirectory, 'git'), 0o755)
		const key = newKey()
		const env = { ...process.env, PATH: `${shimDirectory}:${process.env.PATH}`, SPECDESK_SECRET_KEY: key, SPECDESK_DATABASE_URL: 'postgres://specdesk:db-pass-0123456789@db.internal/specdesk' }
		writeFileSync(log, '')
		// CLI 本身的每一個子程序（esbuild 的 service、git 等）都記下來：預先載入的模組包住 child_process。
		const childLog = join(shimDirectory, 'children.log')
		writeFileSync(childLog, '')
		const recorder = resolve('tests/support/record-child-env.mjs')
		// NITRO_SSL_CERT 讓 specdesk dev 在啟動伺服器之前拒絕。
		const dev = spawnSync(process.execPath, ['--import', recorder, resolve('bin/specdesk.mjs'), 'dev'], {
			encoding: 'utf8',
			env: { ...env, NITRO_SSL_CERT: 'cert', SPECDESK_TEST_CHILD_ENV_LOG: childLog, SPECDESK_SECRET_KEY_PREVIOUS_FILE: secretFile(`${newKey()}\n`) },
			timeout: 60_000,
		})
		expect(dev.status, dev.stderr).toBe(2)
		expect(dev.stderr).toContain('NITRO_SSL_CERT and NITRO_SSL_KEY are not supported')
		// P0-09 起 specdesk dev 不再檢查本機的 checkout，CLI 不執行 git；伺服器的 git 在隔離的環境裡執行，只帶 PATH
		// 和專案的認證（tests/g0-git.test.ts）。
		expect(readFileSync(log, 'utf8')).toBe('')
		const children = readFileSync(childLog, 'utf8').trim().split('\n').filter(line => line !== '').map(line => JSON.parse(line) as { command: string; secrets: string[] })
		// 前提：第一次打包就啟動了 esbuild 的 service。
		expect(children.some(child => /esbuild/u.test(child.command)), JSON.stringify(children)).toBe(true)
		expect(children.filter(child => child.secrets.length > 0)).toEqual([])
	})

	it('strips the same secret variables as the platform configuration', async () => {
		const { SECRET_VARIABLES: cliList } = await import('../bin/secret-variables.mjs') as { SECRET_VARIABLES: readonly string[] }
		expect([...cliList]).toEqual([...SECRET_VARIABLES])
	})
})

describe('Lifecycle, proof and claim limits (D421, D499)', () => {
	it('accepts each limit within its range and refuses values outside it', () => {
		expect(loadPlatformConfig(base({ SPECDESK_LIFECYCLE_WORK_LIMIT: '10000', SPECDESK_PROOF_CASE_LIMIT: '1', SPECDESK_CLAIM_LIMIT: '1' })).policy.checkLimits).toEqual({ lifecycleWork: 10_000, proofCases: 1, claims: 1 })
		expect(loadPlatformConfig(base({ SPECDESK_LIFECYCLE_WORK_LIMIT: '1000000000', SPECDESK_PROOF_CASE_LIMIT: '1048576', SPECDESK_CLAIM_LIMIT: '20000' })).policy.checkLimits).toEqual({ lifecycleWork: 1_000_000_000, proofCases: 1_048_576, claims: 20_000 })
		expect(problemsOf(base({ SPECDESK_LIFECYCLE_WORK_LIMIT: '9999', SPECDESK_PROOF_CASE_LIMIT: '0', SPECDESK_CLAIM_LIMIT: '20001' })).problems).toEqual([
			'SPECDESK_LIFECYCLE_WORK_LIMIT "9999" is not an integer from 10000 to 1000000000.',
			'SPECDESK_PROOF_CASE_LIMIT "0" is not an integer from 1 to 1048576.',
			'SPECDESK_CLAIM_LIMIT "20001" is not an integer from 1 to 20000.',
		])
		// 一個變更集和它的 base 全部的主張放得進結果的快取，不會互相擠掉、永遠算不齊。
		expect(CLAIM_LIMIT_CEILING * 2).toBeLessThanOrEqual(RESULT_LIMIT)
	})

	it('puts the limits into effect with the configuration, the dependent limits in proportion, and back to the defaults when it is cleared', () => {
		const config = loadPlatformConfig(base({ SPECDESK_LIFECYCLE_WORK_LIMIT: '1000000', SPECDESK_PROOF_CASE_LIMIT: '1024', SPECDESK_CLAIM_LIMIT: '200' }))
		try {
			setPlatformConfig(config)
			expect(activeCheckLimits()).toEqual({ lifecycleWork: 1_000_000, proofCases: 1024, claims: 200 })
			expect(activeClaimLimit()).toBe(200)
			// 原本固定的數值：Lifecycle 1,000,000 / 20,000 / 100,000，證明是 bedrock 的預設 1,024 / 2,000,000 / 10,000。
			expect(activeLifecycleLimits()).toEqual({ maxWork: 1_000_000, maxSnapshots: 20_000, maxTransitions: 100_000 })
			// 整合層檢查和 eventPath 重放也跟著走（D427）。
			expect(activeLifecycleAnalysisLimits()).toEqual({ maxWork: 5_000_000, maxSnapshots: 5_000, maxTransitions: 25_000 })
			expect(activeEventPathReplayWork()).toBe(250_000)
			expect(activeProofLimits()).toEqual({ maxCases: 1024, maxWork: 2_000_000, maxNodes: 10_000 })
			expect(describePlatformConfig(config).filter(entry => entry.name === 'SPECDESK_LIFECYCLE_WORK_LIMIT' || entry.name === 'SPECDESK_PROOF_CASE_LIMIT' || entry.name === 'SPECDESK_CLAIM_LIMIT')).toEqual([
				{ name: 'SPECDESK_LIFECYCLE_WORK_LIMIT', category: 'policy', source: 'environment', secret: false, value: '1000000' },
				{ name: 'SPECDESK_PROOF_CASE_LIMIT', category: 'policy', source: 'environment', secret: false, value: '1024' },
				{ name: 'SPECDESK_CLAIM_LIMIT', category: 'policy', source: 'environment', secret: false, value: '200' },
			])
		}
		finally {
			setPlatformConfig(undefined)
		}
		expect(activeCheckLimits()).toEqual(CHECK_LIMITS_DEFAULT)
		expect(activeLifecycleLimits()).toEqual({ maxWork: 4_000_000, maxSnapshots: 80_000, maxTransitions: 400_000 })
		expect(activeLifecycleAnalysisLimits()).toEqual({ maxWork: 20_000_000, maxSnapshots: 20_000, maxTransitions: 100_000 })
		expect(activeEventPathReplayWork()).toBe(1_000_000)
		expect(activeProofLimits()).toEqual({ maxCases: 4096, maxWork: 8_000_000, maxNodes: 40_000 })
	})
})
