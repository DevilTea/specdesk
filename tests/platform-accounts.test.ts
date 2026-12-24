import { argon2Sync, randomBytes } from 'node:crypto'

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { Argon2BusyError, ARGON2_MAX_CONCURRENCY, ARGON2ID_PARAMETERS, hashPassword, parsePasswordHash, setArgon2QueueLimitForTests, takeArgon2Peak, verifyAgainstDummy, verifyPassword } from '../src/platform/accounts/password'
import { clientAddress, FailureRateLimiter, parseTrustedProxy, rateLimitAddressKey } from '../src/platform/accounts/rate-limit'
import { parseSessionCookie, SETUP_TOKEN_PATTERN } from '../src/platform/accounts/secrets'
import { ACCOUNT_ERROR_HTTP_STATUS, AccountError, AccountService, credentialSurvives, SESSION_ABSOLUTE_MS, SESSION_IDLE_MS, type PasswordHasher } from '../src/platform/accounts/service'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { SecretKeyring } from '../src/platform/secret-key'
import { redactCredentials } from '../src/server/access/credentials'
import { createTestDatabase, RUNS_SQLITE, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { HEAVY_TEST_TIMEOUT_MS } from './support/timeouts'

// 驗收依據：29 §2（平台管理員、停用只是旗標）、§3（帳號和登入方式分開、一次性設定連結、重新產生連結作廢舊連結
// 和 session 並記進 audit log、argon2id、登入頻率限制）、§4（政策：密碼最短長度、每 60 秒 10 次）；D117、D118、
// D186、D187、D192。期望值都來自這些條文，SQLite 和 PostgreSQL 跑同一份。

const POLICY = { passwordMinLength: 12, signInRateLimit: { maxAttempts: 10, windowSeconds: 60 } } as const
const PASSWORD = 'correct horse battery staple'
const CLI = { kind: 'cli', label: 'tester' } as const
const LOOPBACK = { origin: 'http://127.0.0.1:3000', loopbackHost: true } as const
const META = { clientAddress: '10.0.0.1', origin: LOOPBACK.origin, userAgent: 'vitest' } as const

/** 計算每一種密碼運算跑了幾次的雜湊實作（委派給真正的 argon2id）。 */
function countingHasher() {
	const counts = { hash: 0, verify: 0, dummy: 0 }
	const hasher: PasswordHasher = {
		hash: async (password) => { counts.hash += 1; return hashPassword(password) },
		verify: async (password, phc) => { counts.verify += 1; return verifyPassword(password, phc) },
		verifyDummy: async (password) => { counts.dummy += 1; return verifyAgainstDummy(password) },
	}
	return { counts, hasher }
}

describe.runIf(RUNS_SQLITE)('argon2id password hashing (29 §3, D118)', () => {
	it('refuses new work once the waiting queue is full, and takes work again when it drains', async () => {
		setArgon2QueueLimitForTests(1)
		try {
			// The slots fill and the queue takes one more synchronously, so this does not depend on timing.
			const running = Array.from({ length: ARGON2_MAX_CONCURRENCY + 1 }, () => hashPassword('fill the slots'))
			await expect(hashPassword('one more')).rejects.toBeInstanceOf(Argon2BusyError)
			await expect(verifyAgainstDummy('one more')).rejects.toBeInstanceOf(Argon2BusyError)
			await Promise.all(running)
			expect(parsePasswordHash(await hashPassword('after the queue drained'))).toBeDefined()
			// A refusal while the dummy hash was first being made does not leave it broken.
			await verifyAgainstDummy('after the queue drained')
		}
		finally {
			setArgon2QueueLimitForTests()
		}
	})

	it('is Node.js crypto.argon2 producing the RFC 9106 Argon2id test vector', () => {
		// RFC 9106 §5.3：password 32×0x01、salt 16×0x02、secret 8×0x03、ad 12×0x04、m=32、t=3、p=4、tag 32 bytes。
		const tag = argon2Sync('argon2id', {
			message: Buffer.alloc(32, 1),
			nonce: Buffer.alloc(16, 2),
			secret: Buffer.alloc(8, 3),
			associatedData: Buffer.alloc(12, 4),
			memory: 32,
			passes: 3,
			parallelism: 4,
			tagLength: 32,
		})
		expect(tag.toString('hex')).toBe('0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659')
	})

	it('stores the algorithm, version, parameters and salt with the hash, and verifies with them', async () => {
		const phc = await hashPassword(PASSWORD)
		expect(phc).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/u)
		expect(parsePasswordHash(phc)?.parameters).toEqual(ARGON2ID_PARAMETERS)
		expect(await verifyPassword(PASSWORD, phc)).toEqual({ ok: true, needsRehash: false })
		expect(await verifyPassword(`${PASSWORD}!`, phc)).toEqual({ ok: false, needsRehash: false })
		// 每次的 salt 不同。
		expect(await hashPassword(PASSWORD)).not.toBe(phc)
		// 舊參數的雜湊照樣能驗證，並要求重新雜湊。
		const older = await hashPassword(PASSWORD, { memory: 8192, passes: 3, parallelism: 1, tagLength: 32 })
		expect(older).toContain('$m=8192,t=3,p=1$')
		expect(await verifyPassword(PASSWORD, older)).toEqual({ ok: true, needsRehash: true })
	})

	it('normalizes the password to NFKC before hashing', async () => {
		const phc = await hashPassword('ｐａｓｓｗｏｒｄ-ｗｉｄｅ-１２')
		expect((await verifyPassword('password-wide-12', phc)).ok).toBe(true)
	})

	it('refuses a tampered or unbounded hash without trusting its parameters', async () => {
		expect(parsePasswordHash('$argon2id$v=19$m=99999999,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBeUndefined()
		expect(parsePasswordHash('$argon2i$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBeUndefined()
		expect(await verifyPassword(PASSWORD, 'not a hash')).toEqual({ ok: false, needsRehash: false })
	})
})

describe.runIf(RUNS_SQLITE)('sign-in rate limiting (D192)', () => {
	it('blocks a key after maxAttempts failures within the window, until the oldest failure leaves it', () => {
		let now = 1_000_000
		const limiter = new FailureRateLimiter(POLICY.signInRateLimit, () => now)
		for (let attempt = 0; attempt < 9; attempt += 1) limiter.fail(['ip:a'])
		expect(limiter.blocked(['ip:a'])).toBeUndefined()
		limiter.fail(['ip:a'])
		expect(limiter.blocked(['ip:a'])).toBe(60)
		expect(limiter.blocked(['ip:b'])).toBeUndefined()
		now += 59_000
		expect(limiter.blocked(['ip:a'])).toBe(1)
		now += 1_000
		expect(limiter.blocked(['ip:a'])).toBeUndefined()
	})

	it('reads X-Forwarded-For only when SPECDESK_TRUST_PROXY is true, taking its rightmost valid address', () => {
		expect(clientAddress({ remoteAddress: '127.0.0.1', forwardedFor: '203.0.113.9', trustProxy: false })).toBe('127.0.0.1')
		expect(clientAddress({ remoteAddress: '127.0.0.1', forwardedFor: '198.51.100.1, 203.0.113.9', trustProxy: true })).toBe('203.0.113.9')
		// A client cannot choose its address by sending its own header: the proxy appends the real one on the right.
		expect(clientAddress({ remoteAddress: '127.0.0.1', forwardedFor: 'spoofed, 203.0.113.9', trustProxy: true })).toBe('203.0.113.9')
		expect(clientAddress({ remoteAddress: '::ffff:127.0.0.1', forwardedFor: 'not-an-ip', trustProxy: true })).toBe('127.0.0.1')
		expect(clientAddress({ remoteAddress: '::ffff:10.1.2.3', forwardedFor: undefined, trustProxy: true })).toBe('10.1.2.3')
		expect(clientAddress({ remoteAddress: undefined, forwardedFor: undefined, trustProxy: false })).toBe('unknown')
	})

	describe('a list of trusted proxies in SPECDESK_TRUST_PROXY (D510)', () => {
		// 三層：specdesk 前面的 proxy（192.0.2.10）、TLS 的 proxy（192.0.2.20）、tunnel 的網段（198.51.100.0/24）。
		const trustProxy = ['192.0.2.10', '192.0.2.20', '198.51.100.0/24', '2001:db8:ffff::/48']
		const from = (remoteAddress: string | undefined, forwardedFor: string | undefined) => clientAddress({ remoteAddress, forwardedFor, trustProxy })

		it('skips every trusted hop from the right and takes the first address outside the list', () => {
			expect(from('192.0.2.10', '203.0.113.9, 192.0.2.20')).toBe('203.0.113.9')
			expect(from('::ffff:192.0.2.10', '203.0.113.9, 198.51.100.7, 192.0.2.20')).toBe('203.0.113.9')
			expect(from('192.0.2.10', '2001:DB8:1::9, 2001:db8:ffff::1, 192.0.2.20')).toBe('2001:db8:1::9')
		})

		it('never takes an address the client wrote itself, left of the one a trusted proxy saw', () => {
			expect(from('192.0.2.10', '203.0.113.1, 203.0.113.9, 198.51.100.7, 192.0.2.20')).toBe('203.0.113.9')
			// 用戶端假裝自己前面還有可信的 proxy。
			expect(from('192.0.2.10', '203.0.113.1, 192.0.2.20, 203.0.113.9, 192.0.2.20')).toBe('203.0.113.9')
		})

		it('ignores the header when the connection itself does not come from a trusted proxy', () => {
			expect(from('192.0.2.11', '203.0.113.9')).toBe('192.0.2.11')
			expect(from('192.0.2.11', '203.0.113.9, 192.0.2.20')).toBe('192.0.2.11')
			expect(from(undefined, '203.0.113.9')).toBe('unknown')
		})

		it('stops at the last trusted hop when the rest is missing or is not an address', () => {
			expect(from('192.0.2.10', undefined)).toBe('192.0.2.10')
			expect(from('192.0.2.10', '192.0.2.20')).toBe('192.0.2.20')
			expect(from('192.0.2.10', '203.0.113.9, spoofed, 192.0.2.20')).toBe('192.0.2.20')
			expect(from('192.0.2.10', ' , ')).toBe('192.0.2.10')
		})

		it('gives clients behind the same proxies separate counts, so one cannot lock out another', () => {
			const limiter = new FailureRateLimiter(POLICY.signInRateLimit, () => 1_000)
			const key = (client: string) => `ip:${rateLimitAddressKey(from('192.0.2.10', `${client}, 198.51.100.7, 192.0.2.20`))}`
			for (let attempt = 0; attempt < POLICY.signInRateLimit.maxAttempts; attempt++) limiter.fail([key('203.0.113.9')])
			expect(limiter.blocked([key('203.0.113.9')])).toBe(60)
			expect(limiter.blocked([key('203.0.113.10')])).toBeUndefined()
		})

		it('accepts addresses and CIDR ranges, and refuses what would trust everyone or cannot be read', () => {
			expect(parseTrustedProxy('192.0.2.10')).toBe('192.0.2.10')
			expect(parseTrustedProxy('::ffff:192.0.2.10')).toBe('192.0.2.10')
			expect(parseTrustedProxy('198.51.100.0/24')).toBe('198.51.100.0/24')
			expect(parseTrustedProxy('2001:DB8::/32')).toBe('2001:db8::/32')
			for (const invalid of ['', 'traefik', '192.0.2.0/33', '192.0.2.0/0', '::/0', '2001:db8::/129', '192.0.2.0/', '192.0.2.0/24/8', '192.0.2.0/-1', '::ffff:192.0.2.0/120'])
				expect(parseTrustedProxy(invalid), invalid).toBeUndefined()
		})
	})

	it('counts an IPv6 address by its /64 and an IPv4 address whole', () => {
		expect(rateLimitAddressKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64')
		expect(rateLimitAddressKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64')
		expect(rateLimitAddressKey('2001:db8::1')).toBe('2001:db8:0:0::/64')
		expect(rateLimitAddressKey('::1')).toBe('0:0:0:0::/64')
		expect(rateLimitAddressKey('64:ff9b::192.0.2.1')).toBe('64:ff9b:0:0::/64')
		expect(rateLimitAddressKey('203.0.113.9')).toBe('203.0.113.9')
		expect(rateLimitAddressKey('unknown')).toBe('unknown')
	})

	it('takes back the failure an attempt charged in advance only when it succeeds', () => {
		const limiter = new FailureRateLimiter({ maxAttempts: 2, windowSeconds: 60 }, () => 1_000)
		const first = limiter.attempt(['k'])
		const second = limiter.attempt(['k'])
		// Both are charged before either is settled, so a third is refused while they are still running.
		expect(limiter.attempt(['k'])).toEqual({ blocked: 60 })
		if (first.blocked === undefined) first.settle(false)
		expect(limiter.blocked(['k'])).toBeUndefined()
		if (second.blocked === undefined) second.settle(true)
		expect(limiter.attempt(['k']).blocked).toBeUndefined()
		expect(limiter.blocked(['k'])).toBe(60)
	})

	it('never evicts a blocked key when new keys crowd the memory cap', () => {
		const limiter = new FailureRateLimiter({ maxAttempts: 3, windowSeconds: 60 }, () => 1_000, { maxKeys: 5 })
		for (let attempt = 0; attempt < 3; attempt += 1) limiter.fail(['account:victim'])
		for (let index = 0; index < 50; index += 1) limiter.fail([`id:local:flood-${index}`])
		expect(limiter.blocked(['account:victim'])).toBe(60)
		expect(limiter.size).toBeLessThanOrEqual(5)
	})
})

describe.each(TEST_DATABASE_KINDS)('platform accounts and sign-in on %s', (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let keyring: SecretKeyring
	let now: number
	let counting: ReturnType<typeof countingHasher>
	let accounts: AccountService

	function service(overrides: Partial<ConstructorParameters<typeof AccountService>[0]> = {}): AccountService {
		return new AccountService({ db: database.db, signer: keyring.sessions, policy: POLICY, now: () => now, passwords: counting.hasher, ...overrides })
	}

	beforeAll(async () => {
		target = await createTestDatabase(kind)
		database = await target.open()
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
		keyring = SecretKeyring.fromKeys(randomBytes(32))
	})

	afterAll(async () => {
		await target.dispose()
	})

	beforeEach(() => {
		now = Date.UTC(2026, 10, 25, 9, 0, 0)
		counting = countingHasher()
		accounts = service()
	})

	afterEach(() => {
		now = Date.now()
	})

	const unique = (prefix: string) => `${prefix}-${randomBytes(4).toString('hex')}`

	async function setUp(options: Readonly<{ admin?: boolean }> = {}) {
		const username = unique('user')
		const created = await accounts.createAccount({ username, admin: options.admin === true }, CLI)
		await accounts.setPasswordWithLink(created.setupLink.token, PASSWORD, { clientAddress: META.clientAddress })
		return { ...created, username }
	}

	async function auditOf(accountId: string) {
		return (await accounts.audit({ targetId: accountId })).map(event => event.action).reverse()
	}

	it('lets an administrator create an account whose owner sets a password through the link, then signs in (P0-05 acceptance)', async () => {
		const admin = await setUp({ admin: true })
		const created = await accounts.createAccount({ username: unique('Mei'), displayName: '林小美', email: 'Mei@Example.test' }, { kind: 'account', accountId: admin.account.id })
		expect(created.account).toMatchObject({ displayName: '林小美', email: 'mei@example.test', admin: false, active: true, passwordSet: false })
		expect(created.account.username).toBe(created.account.username.toLowerCase())
		expect(created.setupLink.token).toMatch(SETUP_TOKEN_PATTERN)
		expect(created.setupLink.expiresAt).toBe(new Date(now + 24 * 60 * 60 * 1000).toISOString())
		expect(await accounts.inspectSetupLink(created.setupLink.token, META)).toEqual({ username: created.account.username, displayName: '林小美', expiresAt: created.setupLink.expiresAt, passwordMinLength: 12 })
		const set = await accounts.setPasswordWithLink(created.setupLink.token, PASSWORD, META)
		expect(set).toMatchObject({ passwordSet: true, setupLinkExpiresAt: null })
		// The hash is argon2id with its parameters, and nothing else is stored in clear.
		const stored = await database.db.selectFrom('account_passwords').select('password_hash').where('account_id', '=', created.account.id).executeTakeFirstOrThrow()
		expect(stored.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/u)
		const link = await database.db.selectFrom('account_setup_links').select('token_hash').where('account_id', '=', created.account.id).executeTakeFirstOrThrow()
		expect(link.token_hash).toMatch(/^sha256:[0-9a-f]{64}$/u)
		expect(link.token_hash).not.toContain(created.setupLink.token)

		for (const identifier of [created.account.username, 'MEI@example.test']) {
			const signedIn = await accounts.signIn({ identifier, password: PASSWORD }, META)
			expect(signedIn.account.id).toBe(created.account.id)
			expect(signedIn.maxAgeSeconds).toBe(SESSION_ABSOLUTE_MS / 1000)
			const session = await accounts.authenticateSession(signedIn.cookieValue, LOOPBACK)
			expect(session).toMatchObject({ ok: true, account: { id: created.account.id }, session: { provider: 'local', origin: LOOPBACK.origin } })
		}
		expect(await auditOf(created.account.id)).toEqual(['account.created', 'account.password_set'])
		const createdEvent = (await accounts.audit({ targetId: created.account.id })).find(event => event.action === 'account.created')!
		expect(createdEvent.actor).toEqual({ kind: 'account', accountId: admin.account.id, label: null, username: admin.account.username, displayName: admin.account.displayName, token: null })
	})

	it('refuses an expired link, a used link, a mistyped link and a too short password without spending the link', async () => {
		const created = await accounts.createAccount({ username: unique('expiry'), setupLinkHours: 2 }, CLI)
		await expect(accounts.setPasswordWithLink(created.setupLink.token, 'short', META)).rejects.toMatchObject({ code: 'account.password_too_short' })
		// The too short password did not spend the link.
		await accounts.setPasswordWithLink(created.setupLink.token, PASSWORD, META)
		await expect(accounts.setPasswordWithLink(created.setupLink.token, PASSWORD, META)).rejects.toMatchObject({ code: 'account.setup_link_used' })
		await expect(accounts.inspectSetupLink(created.setupLink.token, META)).rejects.toMatchObject({ code: 'account.setup_link_used' })
		await expect(accounts.setPasswordWithLink(`specdesk_setup_${'a'.repeat(52)}`, PASSWORD, META)).rejects.toMatchObject({ code: 'account.setup_link_invalid' })

		const later = await accounts.createAccount({ username: unique('late'), setupLinkHours: 1 }, CLI)
		now += 60 * 60 * 1000
		await expect(accounts.inspectSetupLink(later.setupLink.token, META)).rejects.toMatchObject({ code: 'account.setup_link_expired' })
		await expect(accounts.setPasswordWithLink(later.setupLink.token, PASSWORD, META)).rejects.toMatchObject({ code: 'account.setup_link_expired' })
		expect((await accounts.getAccount(later.account.id)).passwordSet).toBe(false)
		await expect(accounts.createAccount({ username: unique('bad'), setupLinkHours: 721 }, CLI)).rejects.toMatchObject({ code: 'account.invalid_expiry' })
	})

	it('lets only one of two concurrent uses of a link set the password', async () => {
		const created = await accounts.createAccount({ username: unique('race') }, CLI)
		const results = await Promise.allSettled([
			accounts.setPasswordWithLink(created.setupLink.token, `${PASSWORD} one`, META),
			accounts.setPasswordWithLink(created.setupLink.token, `${PASSWORD} two`, META),
		])
		expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
		expect((results.find(result => result.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'account.setup_link_used' })
	})

	it('regenerating a link ends the old link, the password and every session, and is recorded in the audit log (D187)', async () => {
		const admin = await setUp({ admin: true })
		const user = await setUp()
		const first = await accounts.signIn({ identifier: user.username, password: PASSWORD }, META)
		const second = await accounts.signIn({ identifier: user.username, password: PASSWORD }, { ...META, origin: 'https://specdesk.corp.example' })
		const pending = await accounts.createAccount({ username: unique('pending') }, CLI)
		const regenerated = await accounts.regenerateSetupLink(user.account.id, { kind: 'account', accountId: admin.account.id })
		expect(regenerated.revokedSessions).toBe(2)
		expect(regenerated.setupLink.token).not.toBe(user.setupLink.token)
		expect(await accounts.authenticateSession(first.cookieValue, LOOPBACK)).toEqual({ ok: false, reason: 'revoked' })
		expect(await accounts.authenticateSession(second.cookieValue, { origin: 'https://specdesk.corp.example', loopbackHost: false })).toEqual({ ok: false, reason: 'revoked' })
		// The previous password no longer signs in: a takeover by link leaves the old owner out (D187).
		await expect(accounts.signIn({ identifier: user.username, password: PASSWORD }, META)).rejects.toMatchObject({ code: 'auth.invalid_credentials' })
		const event = (await accounts.audit({ targetId: user.account.id })).find(item => item.action === 'account.setup_link_regenerated')!
		expect(event).toMatchObject({ scope: 'platform', actor: { kind: 'account', accountId: admin.account.id }, target: { kind: 'account', id: user.account.id }, details: { username: user.username, revokedSessions: 2, passwordCleared: true } })
		expect(JSON.stringify(event)).not.toContain(regenerated.setupLink.token)

		// Regenerating again makes the previous unused link invalid.
		const again = await accounts.regenerateSetupLink(pending.account.id, CLI)
		await expect(accounts.inspectSetupLink(pending.setupLink.token, META)).rejects.toMatchObject({ code: 'account.setup_link_invalid' })
		await accounts.setPasswordWithLink(again.setupLink.token, PASSWORD, META)
		expect(await auditOf(pending.account.id)).toEqual(['account.created', 'account.setup_link_regenerated', 'account.password_set'])
	})

	it('deactivation is a restorable flag that ends sessions at once; restoring brings no session back (D117, D187)', async () => {
		const user = await setUp()
		const signedIn = await accounts.signIn({ identifier: user.username, password: PASSWORD }, META)
		expect((await accounts.authenticateSession(signedIn.cookieValue, LOOPBACK)).ok).toBe(true)
		const changes: string[] = []
		accounts.onChange(change => changes.push(`${change.kind}:${change.accountId}`))
		const deactivated = await accounts.deactivate(user.account.id, CLI)
		expect(deactivated).toMatchObject({ changed: true, revokedSessions: 1, account: { active: false } })
		expect(changes).toEqual([`deactivated:${user.account.id}`])
		expect(await accounts.authenticateSession(signedIn.cookieValue, LOOPBACK)).toMatchObject({ ok: false })
		await expect(accounts.signIn({ identifier: user.username, password: PASSWORD }, META)).rejects.toMatchObject({ code: 'auth.invalid_credentials' })
		await expect(accounts.regenerateSetupLink(user.account.id, CLI)).rejects.toMatchObject({ code: 'account.deactivated' })
		expect(await accounts.isActive(user.account.id)).toBe(false)
		expect((await accounts.deactivate(user.account.id, CLI)).changed).toBe(false)

		expect((await accounts.restore(user.account.id, CLI)).account.active).toBe(true)
		expect(await accounts.authenticateSession(signedIn.cookieValue, LOOPBACK)).toEqual({ ok: false, reason: 'revoked' })
		// The password survives, so the person signs in again with a new session.
		expect((await accounts.signIn({ identifier: user.username, password: PASSWORD }, META)).session.id).not.toBe(signedIn.session.id)
		expect(await auditOf(user.account.id)).toEqual(['account.created', 'account.password_set', 'account.deactivated', 'account.restored'])
	})

	it('ends a session another process revokes on the next request (D193)', async () => {
		const user = await setUp()
		const server = service()
		const signedIn = await server.signIn({ identifier: user.username, password: PASSWORD }, META)
		expect((await server.authenticateSession(signedIn.cookieValue, LOOPBACK)).ok).toBe(true)
		// The CLI writes the same database from another process; every request reads the session's state again.
		await service().deactivate(user.account.id, CLI)
		expect(await server.authenticateSession(signedIn.cookieValue, LOOPBACK)).toMatchObject({ ok: false })
	})

	// PR #44 的 review：記在記憶體裡的 session 活動原本只增不減。現在照最近使用的順序保留有限的筆數；被擠掉的 session 照樣用
	// 資料庫的 `last_seen_at` 判斷閒置（資料庫的時間最多落後一次寫入的間隔，一分鐘）。
	it('keeps a bounded record of recent session activity, falling back to the database for the sessions it drops', async () => {
		const user = await setUp()
		const bounded = service({ touchedMax: 2 })
		const generous = service()
		const signIns = []
		for (let index = 0; index < 3; index += 1) signIns.push(await bounded.signIn({ identifier: user.username, password: PASSWORD }, META))
		const [first, second, third] = signIns as [typeof signIns[0], typeof signIns[0], typeof signIns[0]]
		// 30 秒後的請求只記在記憶體裡（資料庫最多每分鐘寫一次）。
		now += 30_000
		for (const target of [bounded, generous]) expect((await target.authenticateSession(first.cookieValue, LOOPBACK)).ok).toBe(true)
		// 另外兩個 session 的請求把第一個擠出上限是 2 的記錄。
		for (const signedIn of [second, third]) expect((await bounded.authenticateSession(signedIn.cookieValue, LOOPBACK)).ok).toBe(true)
		// 從第一次登入算起閒置超過期限、從 30 秒後那次請求算起還沒有：記得那次請求的服務照樣接受，被擠掉的照資料庫判斷成閒置。
		now += SESSION_IDLE_MS - 15_000
		// 先問被擠掉的那個：記得的服務接受請求時會把新的時間寫回資料庫。
		expect(await bounded.authenticateSession(first.cookieValue, LOOPBACK)).toEqual({ ok: false, reason: 'expired' })
		expect((await generous.authenticateSession(first.cookieValue, LOOPBACK)).ok).toBe(true)
	})

	// PR #44 的第二次 review：`last_seen_at` 原本和上一次「請求」比，每 50 秒一次請求的 session 資料庫的時間永遠不前進；被擠出
	// 記錄（或伺服器重新啟動）之後，照登入的時間判斷閒置，還在用的 session 提早失效。
	it('keeps the stored last activity at most one interval behind a session in steady use, so a dropped record does not end it early', async () => {
		const user = await setUp()
		const bounded = service({ touchedMax: 1 })
		const steady = await bounded.signIn({ identifier: user.username, password: PASSWORD }, META)
		const other = await bounded.signIn({ identifier: user.username, password: PASSWORD }, META)
		const signedInAt = now
		const stored = async () => Number((await database.db.selectFrom('account_sessions').select('last_seen_at').where('id', '=', steady.session.id).executeTakeFirstOrThrow()).last_seen_at)
		// 三個小時，每 50 秒一次請求。
		for (let index = 0; index < 216; index += 1) {
			now += 50_000
			expect((await bounded.authenticateSession(steady.cookieValue, LOOPBACK)).ok).toBe(true)
		}
		// 寫入不等回應（不擋請求）；等它落地。
		await expect.poll(stored, { timeout: 2_000 }).toBeGreaterThanOrEqual(now - 60_000)
		const lastActivity = now
		// 另一個 session 的請求把它擠出上限是 1 的記錄，之後只剩資料庫的時間。
		expect((await bounded.authenticateSession(other.cookieValue, LOOPBACK)).ok).toBe(true)
		// 從登入算起閒置超過期限，從最後一次請求算起還差很遠：照樣接受。
		now = signedInAt + SESSION_IDLE_MS + 1000
		expect(now - lastActivity).toBeLessThan(SESSION_IDLE_MS)
		expect((await bounded.authenticateSession(steady.cookieValue, LOOPBACK)).ok).toBe(true)
	})

	it('records admin flag changes and profile changes, and nothing when nothing changes', async () => {
		const user = await setUp()
		expect((await accounts.setAdmin(user.account.id, true, CLI)).account.admin).toBe(true)
		expect(await accounts.isActiveAdmin(user.account.id)).toBe(true)
		expect((await accounts.setAdmin(user.account.id, true, CLI)).changed).toBe(false)
		await accounts.setAdmin(user.account.id, false, CLI)
		await accounts.updateProfile(user.account.id, { displayName: '新名字', email: `${user.username}@example.test` }, CLI)
		expect((await accounts.updateProfile(user.account.id, { displayName: '新名字' }, CLI)).changed).toBe(false)
		expect(await auditOf(user.account.id)).toEqual(['account.created', 'account.password_set', 'account.admin_granted', 'account.admin_revoked', 'account.updated'])
		const cli = (await accounts.audit({ targetId: user.account.id }))[0]!
		expect(cli.actor).toEqual({ kind: 'cli', accountId: null, label: 'tester', username: null, displayName: null, token: null })
	})

	it('keeps usernames and emails unique, ignoring case, and validates them', async () => {
		const username = unique('dup')
		await accounts.createAccount({ username, email: `${username}@Example.test` }, CLI)
		await expect(accounts.createAccount({ username: username.toUpperCase() }, CLI)).rejects.toMatchObject({ code: 'account.username_taken' })
		await expect(accounts.createAccount({ username: unique('other'), email: `${username.toUpperCase()}@example.TEST` }, CLI)).rejects.toMatchObject({ code: 'account.email_taken' })
		await expect(accounts.createAccount({ username: 'has space' }, CLI)).rejects.toMatchObject({ code: 'account.invalid_username' })
		await expect(accounts.createAccount({ username: unique('mail'), email: 'nope' }, CLI)).rejects.toMatchObject({ code: 'account.invalid_email' })
		await expect(accounts.createAccount({ username: unique('name'), displayName: 'line\nbreak' }, CLI)).rejects.toMatchObject({ code: 'account.invalid_display_name' })
	})

	it('signs in through the same argon2id work whether the account is missing, deactivated, passwordless or the password wrong', async () => {
		const user = await setUp()
		const passwordless = await accounts.createAccount({ username: unique('nopass') }, CLI)
		const gone = await setUp()
		await accounts.deactivate(gone.account.id, CLI)
		counting.counts.verify = 0
		counting.counts.dummy = 0
		const attempts = [
			{ identifier: unique('missing'), password: PASSWORD, expect: 'dummy' },
			{ identifier: `${unique('missing')}@example.test`, password: PASSWORD, expect: 'dummy' },
			{ identifier: gone.username, password: PASSWORD, expect: 'dummy' },
			{ identifier: passwordless.account.username, password: PASSWORD, expect: 'dummy' },
			{ identifier: user.username, password: 'wrong password!', expect: 'verify' },
		] as const
		for (const attempt of attempts) {
			const before = { ...counting.counts }
			const failure = await accounts.signIn(attempt, { ...META, clientAddress: unique('ip') }).catch((error: unknown) => error)
			// One failure, worded the same way whatever the reason.
			expect(failure).toBeInstanceOf(AccountError)
			expect(failure).toMatchObject({ code: 'auth.invalid_credentials', message: 'The username or password is incorrect.' })
			expect(counting.counts[attempt.expect] - before[attempt.expect], attempt.identifier).toBe(1)
			expect(counting.counts.verify + counting.counts.dummy - before.verify - before.dummy).toBe(1)
		}
	})

	it('limits failed sign-ins per address and per account, 10 per 60 seconds by default, without running argon2id once blocked (D192)', { timeout: HEAVY_TEST_TIMEOUT_MS }, async () => {
		const user = await setUp()
		const other = await setUp()
		for (let attempt = 0; attempt < 10; attempt += 1)
			await expect(accounts.signIn({ identifier: user.username, password: `wrong ${attempt}` }, { ...META, clientAddress: `10.1.0.${attempt}` })).rejects.toMatchObject({ code: 'auth.invalid_credentials' })
		// The account is now limited from every address, even with the right password, and no hash runs.
		const hashesBefore = counting.counts.verify + counting.counts.dummy
		const limited = await accounts.signIn({ identifier: user.username, password: PASSWORD }, { ...META, clientAddress: '10.9.9.9' }).catch((error: unknown) => error)
		expect(limited).toMatchObject({ code: 'auth.rate_limited', retryAfterSeconds: 60 })
		expect(counting.counts.verify + counting.counts.dummy).toBe(hashesBefore)
		// Another account from a fresh address is not limited.
		expect((await accounts.signIn({ identifier: other.username, password: PASSWORD }, { ...META, clientAddress: '10.9.9.9' })).account.id).toBe(other.account.id)
		now += 60_000
		expect((await accounts.signIn({ identifier: user.username, password: PASSWORD }, META)).account.id).toBe(user.account.id)

		// One address guessing many accounts is limited too.
		for (let attempt = 0; attempt < 10; attempt += 1)
			await expect(accounts.signIn({ identifier: unique('guess'), password: PASSWORD }, { ...META, clientAddress: '192.0.2.7' })).rejects.toMatchObject({ code: 'auth.invalid_credentials' })
		await expect(accounts.signIn({ identifier: other.username, password: PASSWORD }, { ...META, clientAddress: '192.0.2.7' })).rejects.toMatchObject({ code: 'auth.rate_limited' })

		// The policy is configurable (SPECDESK_SIGN_IN_MAX_ATTEMPTS, SPECDESK_SIGN_IN_WINDOW_SECONDS).
		const strict = service({ policy: { ...POLICY, signInRateLimit: { maxAttempts: 2, windowSeconds: 5 } } })
		for (let attempt = 0; attempt < 2; attempt += 1) await strict.signIn({ identifier: user.username, password: 'nope' }, { ...META, clientAddress: '198.51.100.1' }).catch(() => undefined)
		await expect(strict.signIn({ identifier: user.username, password: PASSWORD }, { ...META, clientAddress: '198.51.100.2' })).rejects.toMatchObject({ code: 'auth.rate_limited', retryAfterSeconds: 5 })
	})

	it('signs session cookies with the current key only, keeps expiry in the signed payload, and ends idle sessions', async () => {
		const user = await setUp()
		const signedIn = await accounts.signIn({ identifier: user.username, password: PASSWORD }, META)
		const parsed = parseSessionCookie(keyring.sessions, signedIn.cookieValue)!
		expect(parsed.expiresAtMs).toBe(Math.floor((now + SESSION_ABSOLUTE_MS) / 1000) * 1000)
		// A forged expiry breaks the signature; a rotated key signs everyone out (29 §4, derived from D187).
		const [id, expires, secret, signature] = signedIn.cookieValue.split('.')
		expect(await accounts.authenticateSession(`${id}.${Number(expires) + 1000}.${secret}.${signature}`, LOOPBACK)).toEqual({ ok: false, reason: 'malformed' })
		const rotated = service({ signer: SecretKeyring.fromKeys(randomBytes(32), [randomBytes(32)]).sessions })
		expect(await rotated.authenticateSession(signedIn.cookieValue, LOOPBACK)).toEqual({ ok: false, reason: 'malformed' })
		// The session serves its own origin and every loopback origin, not another configured one.
		expect((await accounts.authenticateSession(signedIn.cookieValue, { origin: 'http://localhost:3000', loopbackHost: true })).ok).toBe(true)
		expect(await accounts.authenticateSession(signedIn.cookieValue, { origin: 'https://specdesk.corp.example', loopbackHost: false })).toEqual({ ok: false, reason: 'other_origin' })
		now += SESSION_IDLE_MS - 1000
		expect((await accounts.authenticateSession(signedIn.cookieValue, LOOPBACK)).ok).toBe(true)
		now += SESSION_IDLE_MS + 1000
		expect(await accounts.authenticateSession(signedIn.cookieValue, LOOPBACK)).toEqual({ ok: false, reason: 'expired' })
	})

	it('signs out one session and keeps the others', async () => {
		const user = await setUp()
		const one = await accounts.signIn({ identifier: user.username, password: PASSWORD }, META)
		const two = await accounts.signIn({ identifier: user.username, password: PASSWORD }, META)
		await accounts.signOut(one.session.id)
		expect(await accounts.authenticateSession(one.cookieValue, LOOPBACK)).toEqual({ ok: false, reason: 'revoked' })
		expect((await accounts.authenticateSession(two.cookieValue, LOOPBACK)).ok).toBe(true)
	})

	it('offers only the enabled credentials provider, and maps no external identity without a link (D118)', async () => {
		expect(accounts.providers().map(provider => [provider.id, provider.kind])).toEqual([['local', 'credentials']])
		const none = service({ providers: [] })
		await expect(none.signIn({ identifier: 'x', password: PASSWORD }, META)).rejects.toMatchObject({ code: 'auth.provider_unavailable' })
		await expect(accounts.signIn({ provider: 'oidc', identifier: 'x', password: PASSWORD }, META)).rejects.toMatchObject({ code: 'auth.provider_unavailable' })
		// The identities table takes (provider, subject) once each, for any account.
		const user = await setUp()
		await database.db.insertInto('account_identities').values({ id: unique('identity'), account_id: user.account.id, provider: 'oidc', subject: 'sub-1', created_at: now }).execute()
		await expect(database.db.insertInto('account_identities').values({ id: unique('identity'), account_id: user.account.id, provider: 'oidc', subject: 'sub-1', created_at: now }).execute()).rejects.toThrow()
	})

	it('keeps setup tokens, cookies and passwords out of errors, audit details and logs', async () => {
		const created = await accounts.createAccount({ username: unique('secret') }, CLI)
		const failures = await Promise.all([
			accounts.setPasswordWithLink(created.setupLink.token.replace(/.$/u, last => last === 'a' ? 'b' : 'a'), PASSWORD, META).catch((error: Error) => error.message),
			accounts.setPasswordWithLink(created.setupLink.token, 'tiny', META).catch((error: Error) => error.message),
			accounts.signIn({ identifier: created.account.username, password: PASSWORD }, META).catch((error: Error) => error.message),
		])
		for (const message of failures) {
			expect(message).not.toContain(created.setupLink.token.slice(15))
			expect(message).not.toContain(PASSWORD)
			expect(message).not.toContain('tiny')
		}
		await accounts.setPasswordWithLink(created.setupLink.token, PASSWORD, META)
		const signedIn = await accounts.signIn({ identifier: created.account.username, password: PASSWORD }, META)
		const audit = JSON.stringify(await accounts.audit({ targetId: created.account.id }))
		for (const secret of [created.setupLink.token, PASSWORD, signedIn.cookieValue, '$argon2id$', 'sha256:']) expect(audit).not.toContain(secret)
		const line = `link ${created.setupLink.token} cookie specdesk_session=${signedIn.cookieValue}; raw ${signedIn.cookieValue}`
		expect(redactCredentials(line)).toBe('link <redacted> cookie specdesk_session=<redacted>; raw <redacted>')
	})

	it('lets no more simultaneous wrong passwords through than the limit, and caps argon2id work across the process (D192)', async () => {
		const user = await setUp()
		counting.counts.verify = 0
		counting.counts.dummy = 0
		takeArgon2Peak()
		const results = await Promise.allSettled(Array.from({ length: 40 }, (_, index) => accounts.signIn({ identifier: user.username, password: `wrong guess ${index}` }, META)))
		const codes = results.map(result => result.status === 'rejected' ? (result.reason as AccountError).code : 'signed-in')
		expect(codes.filter(code => code === 'auth.invalid_credentials')).toHaveLength(10)
		expect(codes.filter(code => code === 'auth.rate_limited')).toHaveLength(30)
		// Only the attempts within the limit ran argon2id, and never more of them at once than the cap.
		expect(counting.counts.verify + counting.counts.dummy).toBe(10)
		expect(takeArgon2Peak()).toBeLessThanOrEqual(ARGON2_MAX_CONCURRENCY)
	})

	it('counts the username and the email of one account together, and an IPv6 /64 as one address (D192)', { timeout: HEAVY_TEST_TIMEOUT_MS }, async () => {
		const username = unique('both')
		const created = await accounts.createAccount({ username, email: `${username}@example.test` }, CLI)
		await accounts.setPasswordWithLink(created.setupLink.token, PASSWORD, META)
		for (let attempt = 0; attempt < 10; attempt += 1) {
			const identifier = attempt % 2 === 0 ? username : `${username.toUpperCase()}@example.test`
			await expect(accounts.signIn({ identifier, password: 'wrong' }, { ...META, clientAddress: `10.2.0.${attempt}` })).rejects.toMatchObject({ code: 'auth.invalid_credentials' })
		}
		await expect(accounts.signIn({ identifier: username, password: PASSWORD }, { ...META, clientAddress: '10.3.0.1' })).rejects.toMatchObject({ code: 'auth.rate_limited' })
		await expect(accounts.signIn({ identifier: `${username}@example.test`, password: PASSWORD }, { ...META, clientAddress: '10.3.0.2' })).rejects.toMatchObject({ code: 'auth.rate_limited' })
		for (let attempt = 0; attempt < 10; attempt += 1)
			await expect(accounts.signIn({ identifier: unique('v6'), password: 'wrong' }, { ...META, clientAddress: `2001:db8:7:7::${attempt + 1}` })).rejects.toMatchObject({ code: 'auth.invalid_credentials' })
		const other = await setUp()
		await expect(accounts.signIn({ identifier: other.username, password: PASSWORD }, { ...META, clientAddress: '2001:db8:7:7:ffff::1' })).rejects.toMatchObject({ code: 'auth.rate_limited' })
		expect((await accounts.signIn({ identifier: other.username, password: PASSWORD }, { ...META, clientAddress: '2001:db8:7:8::1' })).account.id).toBe(other.account.id)
	})

	it('refuses a sign-in whose password check overlapped a link regeneration, so no session survives the reset (D187)', async () => {
		const user = await setUp()
		let entered!: () => void
		let release!: () => void
		const inVerify = new Promise<void>((resolve) => { entered = resolve })
		const gate = new Promise<void>((resolve) => { release = resolve })
		const gated = service({
			passwords: {
				...counting.hasher,
				verify: async (password, phc) => {
					const result = await verifyPassword(password, phc)
					entered()
					await gate
					return result
				},
			},
		})
		const signingIn = gated.signIn({ identifier: user.username, password: PASSWORD }, META)
		await inVerify
		// The administrator resets the password while the right password is being checked.
		await gated.regenerateSetupLink(user.account.id, CLI)
		release()
		await expect(signingIn).rejects.toMatchObject({ code: 'auth.invalid_credentials' })
		const live = await database.db.selectFrom('account_sessions').select('id').where('account_id', '=', user.account.id).where('revoked_at', 'is', null).execute()
		expect(live).toEqual([])
	})

	it('leaves exactly one valid setup link when regenerations run at the same time', async () => {
		const user = await setUp()
		const issued = await Promise.all(Array.from({ length: 6 }, () => service().regenerateSetupLink(user.account.id, CLI)))
		const open = await database.db.selectFrom('account_setup_links').select('id').where('account_id', '=', user.account.id).where('used_at', 'is', null).where('revoked_at', 'is', null).execute()
		expect(open).toHaveLength(1)
		const valid = await Promise.all(issued.map(item => accounts.inspectSetupLink(item.setupLink.token, { clientAddress: unique('ip') }).then(() => true, () => false)))
		expect(valid.filter(Boolean)).toHaveLength(1)
	})

	it('keeps the time of the last deactivation, so credentials issued before it stay dead after a restore (29 §2)', async () => {
		const user = await setUp()
		const before = now
		expect(await accounts.credentialStates([user.account.id])).toEqual(new Map([[user.account.id, { active: true, credentialsRevokedAt: null }]]))
		now += 1000
		await accounts.deactivate(user.account.id, CLI)
		now += 1000
		await accounts.restore(user.account.id, CLI)
		const state = (await accounts.credentialStates([user.account.id])).get(user.account.id)!
		expect(state).toEqual({ active: true, credentialsRevokedAt: before + 1000 })
		expect(credentialSurvives(state, before)).toBe(false)
		expect(credentialSurvives(state, now)).toBe(true)
	})

	it('answers auth.busy when the argon2id queue is full, without counting it as a failure or using up the link', async () => {
		const user = await setUp()
		// The real queue (password.ts) throws Argon2BusyError when full; this hasher does the same on demand, so the
		// test does not depend on how fast the database answers compared with argon2id.
		let full = true
		const busyWhenFull = <T>(run: () => Promise<T>) => full ? Promise.reject(new Argon2BusyError()) : run()
		accounts = service({ passwords: {
			hash: password => busyWhenFull(() => counting.hasher.hash(password)),
			verify: (password, phc) => busyWhenFull(() => counting.hasher.verify(password, phc)),
			verifyDummy: password => busyWhenFull(() => counting.hasher.verifyDummy(password)),
		} })
		for (let attempt = 0; attempt < 15; attempt += 1) {
			await expect(accounts.signIn({ identifier: user.username, password: `wrong ${attempt}` }, { ...META, clientAddress: '10.8.0.1' })).rejects.toMatchObject({ code: 'auth.busy', retryAfterSeconds: 1 })
		}
		await expect(accounts.signIn({ identifier: 'nobody-here', password: 'whatever' }, { ...META, clientAddress: '10.8.0.1' })).rejects.toMatchObject({ code: 'auth.busy' })
		const pending = await accounts.createAccount({ username: unique('busy') }, CLI)
		await expect(accounts.setPasswordWithLink(pending.setupLink.token, PASSWORD, META)).rejects.toMatchObject({ code: 'auth.busy' })
		expect(ACCOUNT_ERROR_HTTP_STATUS['auth.busy']).toBe(503)
		full = false
		// None of the refused attempts counted, and the link was not used up.
		expect((await accounts.signIn({ identifier: user.username, password: PASSWORD }, { ...META, clientAddress: '10.8.0.1' })).account.id).toBe(user.account.id)
		await accounts.setPasswordWithLink(pending.setupLink.token, PASSWORD, META)
	})

	it('counts invalid setup links before looking them up, so a burst cannot get past the limit', async () => {
		const results = await Promise.allSettled(Array.from({ length: 25 }, (_, index) => accounts.inspectSetupLink(`specdesk_setup_${'a'.repeat(50)}${String(index).padStart(2, 'a').replace(/\d/gu, 'b')}`, { clientAddress: '10.9.0.1' })))
		const codes = results.map(result => result.status === 'rejected' ? (result.reason as AccountError).code : 'ok')
		expect(codes.filter(code => code === 'account.setup_link_invalid')).toHaveLength(10)
		expect(codes.filter(code => code === 'auth.rate_limited')).toHaveLength(15)
		// A real link is refused from that address until the window passes, and a valid link does not count.
		const created = await accounts.createAccount({ username: unique('burst') }, CLI)
		await expect(accounts.inspectSetupLink(created.setupLink.token, { clientAddress: '10.9.0.1' })).rejects.toMatchObject({ code: 'auth.rate_limited' })
		for (let attempt = 0; attempt < 12; attempt += 1) await accounts.inspectSetupLink(created.setupLink.token, { clientAddress: '10.9.0.2' })
	})
})
