import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { runAccountCommand } from '../src/cli/accounts'
import { loadPlatformConfig } from '../src/platform/config'
import { openDatabase } from '../src/platform/database/connection'
import { PLATFORM_MIGRATIONS } from '../src/platform/database/migrations'
import { migrateToLatest, readSchemaState } from '../src/platform/database/migrator'

// 驗收依據：D193（平台管理的 CLI 在伺服器執行中也能用，只寫平台資料庫）和 29 §5（schema 只往前）。CLI 只替
// 全新的資料庫套用 migration，所以伺服器第一次啟動之前也能建立第一位平台管理員；資料庫比 CLI 舊時要先啟動版本
// 相符的伺服器，比 CLI 新時拒絕；唯讀的指令不建立、不升級資料庫。只用 SQLite（行為和方言無關）。

const homes: string[] = []
afterEach(() => {
	for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function newHome(): string {
	const home = mkdtempSync(join(tmpdir(), 'specdesk-cli-db-'))
	homes.push(home)
	return home
}

const env = (home: string) => ({ SPECDESK_HOME: home, SPECDESK_SECRET_KEY: process.env.SPECDESK_SECRET_KEY })
const databasePath = (home: string) => join(home, 'specdesk.sqlite')

async function account(home: string, ...argv: string[]) {
	const out: string[] = []
	const err: string[] = []
	const status = await runAccountCommand({ argv: ['account', ...argv], env: env(home), stdout: line => out.push(line), stderr: line => err.push(line) })
	return { status, out: out.join('\n'), err: err.join('\n') }
}

async function schemaVersion(home: string): Promise<number> {
	const database = await openDatabase(loadPlatformConfig(env(home)).database)
	try { return (await readSchemaState(database)).version }
	finally { await database.close() }
}

async function prepare(home: string, migrations: typeof PLATFORM_MIGRATIONS, extraVersion?: number): Promise<void> {
	const database = await openDatabase(loadPlatformConfig(env(home)).database)
	try {
		await migrateToLatest(database, migrations)
		if (extraVersion !== undefined) await database.db.insertInto('schema_migrations').values({ version: extraVersion, name: 'from-a-newer-specdesk', applied_at: new Date().toISOString() }).execute()
	}
	finally { await database.close() }
}

describe('specdesk account and the platform database schema (D193)', () => {
	it('leaves a missing database alone in read-only commands, and creates a new one for the first administrator', async () => {
		const home = newHome()
		expect(await account(home, 'list')).toMatchObject({ status: 0, out: expect.stringContaining('No platform accounts yet') })
		expect(await account(home, 'audit')).toMatchObject({ status: 0, out: 'The platform audit log is empty.' })
		expect(existsSync(databasePath(home))).toBe(false)
		expect(await account(home, 'create', 'first-admin', '--admin')).toMatchObject({ status: 0, out: expect.stringContaining('Created platform account first-admin (platform administrator).') })
		expect(await schemaVersion(home)).toBe(PLATFORM_MIGRATIONS.length)
		expect((await account(home, 'list')).out).toContain('first-admin')
	})

	it('does not migrate an empty database in read-only commands', async () => {
		const home = newHome()
		await prepare(home, [])
		expect(await account(home, 'list')).toMatchObject({ status: 0, out: expect.stringContaining('No platform accounts yet') })
		expect(await schemaVersion(home)).toBe(0)
	})

	it('refuses a database an older server left behind, without upgrading it under that server', async () => {
		const home = newHome()
		const older = PLATFORM_MIGRATIONS.slice(0, -1)
		await prepare(home, older)
		for (const argv of [['create', 'too-early'], ['list']]) {
			const refused = await account(home, ...argv)
			expect(refused.status, argv.join(' ')).toBe(2)
			expect(refused.err).toContain(`is at schema version ${older.length}, older than this specdesk (version ${PLATFORM_MIGRATIONS.length})`)
			expect(refused.err).toContain('Start the matching specdesk server first')
		}
		expect(await schemaVersion(home)).toBe(older.length)
	})

	it('refuses a database a newer specdesk upgraded', async () => {
		const home = newHome()
		await prepare(home, PLATFORM_MIGRATIONS, PLATFORM_MIGRATIONS.length + 1)
		for (const argv of [['create', 'from-the-past'], ['list']]) {
			const refused = await account(home, ...argv)
			expect(refused.status, argv.join(' ')).toBe(2)
			expect(refused.err).toContain(`newer than this specdesk knows (version ${PLATFORM_MIGRATIONS.length})`)
		}
	})
})

describe('specdesk account audit (P0-16)', () => {
	it('shows an action taken through a token as the owner via the token, as in the trailers (D129)', async () => {
		const home = newHome()
		expect((await account(home, 'create', 'first-admin', '--admin')).status).toBe(0)
		const database = await openDatabase(loadPlatformConfig(env(home)).database)
		try {
			const owner = (await database.db.selectFrom('accounts').select('id').where('username', '=', 'first-admin').executeTakeFirst())!
			const now = Date.now()
			const row = (id: string, tokenId: string, type: string) => ({ id, occurred_at: now, scope: 'platform', project_id: 'prj-1', actor_kind: 'account', actor_account_id: owner.id, actor_label: `token:${tokenId}`, actor_token_id: tokenId, actor_token_type: type, actor_token_name: null, action: 'project.archived', target_kind: 'project', target_id: 'prj-1', details: null })
			await database.db.insertInto('audit_log').values([row('log-a', 'tok-agent', 'agent'), row('log-p', 'tok-personal', 'personal')]).execute()
		}
		finally {
			await database.close()
		}
		const audit = await account(home, 'audit')
		expect(audit.status).toBe(0)
		expect(audit.out).toMatch(/account:\S+ via agent-token:tok-agent/u)
		expect(audit.out).toMatch(/account:\S+ via personal-token:tok-personal/u)
	})
})
