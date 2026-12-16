import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { createApp, createRouter, toNodeListener } from 'h3'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import firstAdminLinkRoute from '../server/api/auth/first-admin-link.post'
import firstAdminRoute from '../server/api/auth/first-admin.post'
import signInRoute from '../server/api/auth/sign-in.post'
import { hashPassword, verifyAgainstDummy, verifyPassword } from '../src/platform/accounts/password'
import { SETUP_TOKEN_PATTERN } from '../src/platform/accounts/secrets'
import { AccountError, AccountService, type PasswordHasher } from '../src/platform/accounts/service'
import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest } from '../src/platform/database/migrator'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { SecretKeyring } from '../src/platform/secret-key'
import { createAccessGuardHandler } from '../src/server/access/http'
import { firstAdminBanner, startFirstAdminLink } from '../src/server/first-admin'
import { createLoopbackGuardHandler } from '../src/server/loopback-guard'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { createTestDatabase, TEST_DATABASE_KINDS, type TestDatabaseTarget } from './support/database'
import { HEAVY_TEST_TIMEOUT_MS } from './support/timeouts'

// 驗收依據：29 §2、D433（修訂 D29、D117）：平台還沒有任何帳號時，伺服器產生建立第一位平台管理員的一次性連結並印在 log；
// 用過、或平台已經有任何帳號（包括 CLI 建立的）時連結作廢，也不再產生；連結只在伺服器記憶體，重新啟動就換一條。
// 期望值都來自這些條文，SQLite 和 PostgreSQL 跑同一份。

const POLICY = { passwordMinLength: 12, signInRateLimit: { maxAttempts: 10, windowSeconds: 60 } } as const
const PASSWORD = 'correct horse battery staple'
const META = { clientAddress: '10.0.0.1' } as const
const CLI = { kind: 'cli', label: 'tester' } as const
const HOUR_MS = 3_600_000

const hasher: PasswordHasher = { hash: hashPassword, verify: verifyPassword, verifyDummy: verifyAgainstDummy }

function codeOf(promise: Promise<unknown>): Promise<string> {
	return promise.then(() => 'resolved', (error: unknown) => error instanceof AccountError ? error.code : `unexpected: ${String(error)}`)
}

describe.each(TEST_DATABASE_KINDS)('the first platform administrator link on %s (D433)', (kind) => {
	let target: TestDatabaseTarget
	let database: PlatformDatabase
	let keyring: SecretKeyring
	let now: number

	function service(db: PlatformDatabase = database): AccountService {
		return new AccountService({ db: db.db, signer: keyring.sessions, policy: POLICY, now: () => now, passwords: hasher })
	}

	beforeAll(() => {
		keyring = SecretKeyring.fromKeys(randomBytes(32))
	})

	// 條件是「平台還沒有任何帳號」，所以每個測試一個空的資料庫。
	beforeEach(async () => {
		now = Date.UTC(2026, 11, 16, 9, 0, 0)
		target = await createTestDatabase(kind)
		database = await target.open()
		await migrateToLatest(database, PLATFORM_MIGRATIONS)
	})

	afterEach(async () => {
		await target.dispose()
	})

	it('creates the first platform administrator through the link, which then stops working', async () => {
		const accounts = service()
		const link = await accounts.issueFirstAdminLink()
		expect(link?.token).toMatch(SETUP_TOKEN_PATTERN)
		expect(link?.expiresAt).toBe(new Date(now + 24 * HOUR_MS).toISOString())
		expect(await accounts.inspectFirstAdminLink(link!.token, META)).toEqual({ expiresAt: link!.expiresAt, passwordMinLength: 12 })

		const created = await accounts.createFirstAdmin(link!.token, { username: 'mei', displayName: '林小美', email: 'mei@example.com', password: PASSWORD }, META)
		expect(created).toMatchObject({ username: 'mei', displayName: '林小美', email: 'mei@example.com', admin: true, active: true, passwordSet: true })
		const signedIn = await accounts.signIn({ identifier: 'mei', password: PASSWORD }, { ...META, origin: 'http://127.0.0.1:3000', userAgent: 'vitest' })
		expect(signedIn.account.id).toBe(created.id)

		// 用過之後連結作廢，也不再產生新的。
		expect(await codeOf(accounts.inspectFirstAdminLink(link!.token, META))).toBe('account.platform_initialized')
		expect(await codeOf(accounts.createFirstAdmin(link!.token, { username: 'second', password: PASSWORD }, META))).toBe('account.platform_initialized')
		expect(await accounts.issueFirstAdminLink()).toBeUndefined()

		const audit = await accounts.audit({ targetId: created.id })
		expect(audit.map(event => [event.action, event.actor.kind])).toEqual([['account.created', 'anonymous']])
		expect(audit[0]!.details).toEqual({ username: 'mei', admin: true, via: 'first_admin_link' })
	})

	it('refuses a wrong, replaced or expired link, and keeps the link when a field is refused', async () => {
		const accounts = service()
		const first = await accounts.issueFirstAdminLink()
		expect(await codeOf(accounts.inspectFirstAdminLink('specdesk_setup_' + 'a'.repeat(52), META))).toBe('account.setup_link_invalid')
		expect(await codeOf(accounts.inspectFirstAdminLink('not a token', META))).toBe('account.setup_link_invalid')

		// 新的連結取代舊的（例如到期後重新產生）。
		const second = await accounts.issueFirstAdminLink()
		expect(await codeOf(accounts.inspectFirstAdminLink(first!.token, META))).toBe('account.setup_link_invalid')

		// 欄位不合法或密碼太短時連結不會被用掉。
		expect(await codeOf(accounts.createFirstAdmin(second!.token, { username: 'Not Valid', password: PASSWORD }, META))).toBe('account.invalid_username')
		expect(await codeOf(accounts.createFirstAdmin(second!.token, { username: 'mei', password: 'short' }, META))).toBe('account.password_too_short')
		expect(await accounts.inspectFirstAdminLink(second!.token, META)).toMatchObject({ expiresAt: second!.expiresAt })

		now += 24 * HOUR_MS
		expect(await codeOf(accounts.inspectFirstAdminLink(second!.token, META))).toBe('account.setup_link_expired')
		expect(await codeOf(accounts.createFirstAdmin(second!.token, { username: 'mei', password: PASSWORD }, META))).toBe('account.setup_link_expired')
	})

	it('lives only in the process that issued it: another instance (a restart) does not accept it', async () => {
		const link = await service().issueFirstAdminLink()
		expect(await codeOf(service().inspectFirstAdminLink(link!.token, META))).toBe('account.setup_link_invalid')
	})

	it('stops working once any account exists, including one the CLI creates, and is not issued again', async () => {
		const accounts = service()
		const link = await accounts.issueFirstAdminLink()
		// CLI 是另一個程序，用自己的實例和連線。
		const cliDatabase = await target.open()
		await service(cliDatabase).createAccount({ username: 'from-cli', admin: true }, CLI)
		expect(await codeOf(accounts.inspectFirstAdminLink(link!.token, META))).toBe('account.platform_initialized')
		expect(await codeOf(accounts.createFirstAdmin(link!.token, { username: 'mei', password: PASSWORD }, META))).toBe('account.platform_initialized')
		expect(await accounts.issueFirstAdminLink()).toBeUndefined()
		expect((await accounts.listAccounts()).map(account => account.username)).toEqual(['from-cli'])
	})

	it('is not issued after the last administrator is deactivated: the CLI remedy of D195 stays', async () => {
		const accounts = service()
		const created = await accounts.createFirstAdmin((await accounts.issueFirstAdminLink())!.token, { username: 'mei', password: PASSWORD }, META)
		await accounts.deactivate(created.id, CLI)
		expect(await accounts.issueFirstAdminLink()).toBeUndefined()
	})

	it('lets only one of two simultaneous requests create the administrator', async () => {
		const accounts = service()
		const link = await accounts.issueFirstAdminLink()
		const results = await Promise.all([
			codeOf(accounts.createFirstAdmin(link!.token, { username: 'first', password: PASSWORD }, META)),
			codeOf(accounts.createFirstAdmin(link!.token, { username: 'second', password: PASSWORD }, { clientAddress: '10.0.0.2' })),
		])
		expect(results.toSorted()).toEqual(['account.platform_initialized', 'resolved'])
		expect(await accounts.listAccounts()).toHaveLength(1)
	}, HEAVY_TEST_TIMEOUT_MS)

	it('lets only one of the link and a simultaneous CLI account creation win', async () => {
		const accounts = service()
		const link = await accounts.issueFirstAdminLink()
		const cliDatabase = await target.open()
		const results = await Promise.all([
			codeOf(accounts.createFirstAdmin(link!.token, { username: 'mei', password: PASSWORD }, META)),
			codeOf(service(cliDatabase).createAccount({ username: 'from-cli', admin: true }, CLI)),
		])
		// CLI 本來就可以加帳號，所以 CLI 一定成功；連結不是先建立好，就是因為已經有帳號而作廢。
		expect(results[1]).toBe('resolved')
		expect(['resolved', 'account.platform_initialized']).toContain(results[0])
		expect((await accounts.listAccounts()).filter(account => account.admin)).toHaveLength(results[0] === 'resolved' ? 2 : 1)
	}, HEAVY_TEST_TIMEOUT_MS)

	it('prints the link at start-up, prints a new one when it expires, and stops once an account exists', async () => {
		const accounts = service()
		const printed: (readonly string[])[] = []
		const timers: { run: () => void; delayMs: number }[] = []
		const handle = startFirstAdminLink({
			accounts,
			origin: 'https://specdesk.example',
			write: lines => printed.push(lines),
			schedule: (run, delayMs) => { timers.push({ run, delayMs }); return { cancel: () => {} } },
			now: () => now,
		})
		expect(await handle.first).toBe(true)
		expect(printed).toHaveLength(1)
		const url = printed[0]![1]!.trim()
		expect(url).toMatch(/^https:\/\/specdesk\.example\/setup-admin#specdesk_setup_[a-z2-7]{52}$/u)
		expect(printed[0]![0]).toContain(new Date(now + 24 * HOUR_MS).toISOString())
		expect(printed[0]!.join('\n')).toContain('specdesk account create <username> --admin')
		expect(timers.map(timer => timer.delayMs)).toEqual([24 * HOUR_MS])

		// 到期時還是沒有帳號：印新的連結，舊的不能再用。
		now += 24 * HOUR_MS
		timers.shift()!.run()
		await expect.poll(() => printed.length).toBe(2)
		const token = printed[1]![1]!.trim().split('#')[1]!
		expect(token).not.toBe(url.split('#')[1])
		expect(await accounts.inspectFirstAdminLink(token, META)).toBeDefined()

		// 有帳號之後，下一次到期什麼都不印，也不再排。
		await accounts.createFirstAdmin(token, { username: 'mei', password: PASSWORD }, META)
		now += 24 * HOUR_MS
		timers.shift()!.run()
		await new Promise(resolve => setTimeout(resolve, 50))
		expect(printed).toHaveLength(2)
		expect(timers).toHaveLength(0)
		handle.stop()
	}, HEAVY_TEST_TIMEOUT_MS)

	it('prints nothing at start-up when the platform already has an account', async () => {
		const accounts = service()
		await accounts.createAccount({ username: 'from-cli', admin: true }, CLI)
		const printed: (readonly string[])[] = []
		const handle = startFirstAdminLink({ accounts, origin: 'http://127.0.0.1:3000', write: lines => printed.push(lines) })
		expect(await handle.first).toBe(false)
		expect(printed).toEqual([])
	})
})

describe('the first platform administrator banner (D433)', () => {
	it('names the link, its expiry, who can use it and the CLI alternative', () => {
		const lines = firstAdminBanner('http://127.0.0.1:3000', { token: 'specdesk_setup_' + 'a'.repeat(52), expiresAt: '2026-12-17T09:00:00.000Z' })
		expect(lines[1]).toBe(`  http://127.0.0.1:3000/setup-admin#specdesk_setup_${'a'.repeat(52)}`)
		expect(lines.join('\n')).toContain('2026-12-17T09:00:00.000Z')
		expect(lines.join('\n')).toContain('keep the log private')
	})
})

describe('printing the first platform administrator link again (D434)', () => {
	it('tries again a minute after a failed reissue, and reports the failure', async () => {
		let now = Date.UTC(2026, 11, 16, 9, 0, 0)
		let calls = 0
		const accounts = {
			issueFirstAdminLink: async () => {
				calls += 1
				if (calls === 2) throw new Error('database unavailable')
				return { token: 'specdesk_setup_' + 'c'.repeat(52), expiresAt: new Date(now + 24 * HOUR_MS).toISOString() }
			},
		} as unknown as AccountService
		const printed: (readonly string[])[] = []
		const errors: unknown[] = []
		const timers: { run: () => void; delayMs: number }[] = []
		const handle = startFirstAdminLink({
			accounts,
			origin: 'http://127.0.0.1:3000',
			write: lines => printed.push(lines),
			schedule: (run, delayMs) => { timers.push({ run, delayMs }); return { cancel: () => {} } },
			now: () => now,
			onError: error => errors.push(error),
		})
		expect(await handle.first).toBe(true)
		now += 24 * HOUR_MS
		timers.shift()!.run()
		await expect.poll(() => errors.length).toBe(1)
		expect(timers.map(timer => timer.delayMs)).toEqual([60_000])
		now += 60_000
		timers.shift()!.run()
		await expect.poll(() => printed.length).toBe(2)
		handle.stop()
	})
})

describe.each(TEST_DATABASE_KINDS)('the first platform administrator over HTTP on %s (D433)', (kind) => {
	let database: TestDatabaseTarget
	let server: Server
	let origin: string
	const previous = { origin: process.env.SPECDESK_SERVER_ORIGIN }

	beforeAll(async () => {
		database = await createTestDatabase(kind)
		setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home, ...(kind === 'postgres' ? { SPECDESK_DATABASE_URL: database.url } : {}) }))
		await startPlatformDatabase(database.config)
		const app = createApp()
		app.use(createLoopbackGuardHandler())
		app.use(createAccessGuardHandler())
		const router = createRouter()
		router.post('/api/auth/first-admin-link', firstAdminLinkRoute)
		router.post('/api/auth/first-admin', firstAdminRoute)
		router.post('/api/auth/sign-in', signInRoute)
		app.use(router)
		server = createServer(toNodeListener(app))
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		process.env.SPECDESK_SERVER_ORIGIN = origin
	})

	afterAll(async () => {
		await new Promise<void>(resolve => server.close(() => resolve()))
		await closePlatformDatabase()
		resetAccountService()
		setPlatformConfig(undefined)
		await database.dispose()
		if (previous.origin === undefined) delete process.env.SPECDESK_SERVER_ORIGIN
		else process.env.SPECDESK_SERVER_ORIGIN = previous.origin
	})

	function post(path: string, body: unknown) {
		return fetch(`${origin}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) })
	}

	it('needs no sign-in, creates the administrator once, then answers that the platform is set up', async () => {
		const link = await (await getAccountService()).issueFirstAdminLink()
		const inspected = await post('/api/auth/first-admin-link', { token: link!.token })
		expect(inspected.status).toBe(200)
		expect(await inspected.json()).toEqual({ expiresAt: link!.expiresAt, passwordMinLength: 12 })

		const wrong = await post('/api/auth/first-admin', { token: 'specdesk_setup_' + 'b'.repeat(52), username: 'mei', password: PASSWORD })
		expect(wrong.status).toBe(404)
		expect(await wrong.json()).toMatchObject({ code: 'account.setup_link_invalid' })

		const extra = await post('/api/auth/first-admin', { token: link!.token, username: 'mei', password: PASSWORD, admin: false })
		expect(extra.status).toBe(400)

		const created = await post('/api/auth/first-admin', { token: link!.token, username: 'mei', displayName: '林小美', email: null, password: PASSWORD })
		expect(created.status, await created.clone().text()).toBe(201)
		expect(await created.json()).toEqual({ status: 'created', username: 'mei' })

		const signedIn = await post('/api/auth/sign-in', { identifier: 'mei', password: PASSWORD })
		expect(signedIn.status).toBe(200)

		const again = await post('/api/auth/first-admin-link', { token: link!.token })
		expect(again.status).toBe(410)
		expect(await again.json()).toMatchObject({ code: 'account.platform_initialized' })
	}, HEAVY_TEST_TIMEOUT_MS)
})
