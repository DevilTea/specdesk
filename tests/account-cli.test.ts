import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { uniqueUsername } from './support/accounts'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

// 驗收依據：29 §2（第一位平台管理員由 CLI 建立、停用只是旗標）、§3（一次性設定連結、重新產生連結記進 audit
// log）、D193（平台管理的 CLI 在伺服器執行中也能用，只寫平台資料庫）。用真正的 CLI 進入點和建置好的伺服器，
// 兩者共用測試的 SPECDESK_HOME 和 SPECDESK_SECRET_KEY。

const CLI = join(fileURLToPath(new URL('..', import.meta.url)), 'bin', 'specdesk.mjs')
const PASSWORD = 'set through the cli link'

let server: WorkbenchServer

beforeAll(async () => {
	server = await startWorkbenchServer()
}, 60_000)

afterAll(async () => {
	await server?.close()
})

function specdesk(args: readonly string[], env: Readonly<Record<string, string | undefined>> = process.env) {
	// 伺服器有自己的 SPECDESK_HOME（P0-08）：CLI 要對同一個資料目錄和平台資料庫。
	const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...env, SPECDESK_HOME: server.home } })
	return { status: result.status, stdout: result.stdout, stderr: result.stderr, output: `${result.stdout}\n${result.stderr}` }
}

function post(path: string, body: unknown) {
	return fetch(`${server.origin}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: server.origin }, body: JSON.stringify(body) })
}

async function sessionStatus(cookie: string): Promise<number> {
	return (await fetch(`${server.origin}/api/session`, { headers: { cookie } })).status
}

describe('specdesk account while the server runs (D193)', () => {
	it('creates the first platform administrator, whose owner sets a password through the printed link and signs in', async () => {
		const username = uniqueUsername('cli-admin')
		const created = specdesk(['account', 'create', username, '--admin', '--name', 'CLI 管理員', '--origin', server.origin])
		expect(created.status, created.output).toBe(0)
		expect(created.stdout).toContain(`Created platform account ${username} (platform administrator).`)
		const token = created.stdout.match(new RegExp(`${server.origin}/setup-password#(specdesk_setup_[a-z2-7]{52})`, 'u'))?.[1]
		expect(token).toBeDefined()
		expect((await post('/api/auth/set-password', { token, password: PASSWORD })).status).toBe(200)
		const login = await post('/api/auth/sign-in', { identifier: username, password: PASSWORD })
		expect(login.status).toBe(200)
		const cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!
		expect(await (await fetch(`${server.origin}/api/session`, { headers: { cookie } })).json()).toMatchObject({ account: { username, displayName: 'CLI 管理員', admin: true } })
		const list = specdesk(['account', 'list'])
		expect(list.stdout).toMatch(new RegExp(`${username}\\s+CLI 管理員\\s+-\\s+yes\\s+active\\s+set\\s+`, 'u'))

		// Deactivating it from the CLI ends the session on the running server at its next request.
		expect(specdesk(['account', 'deactivate', username])).toMatchObject({ status: 0, stdout: expect.stringContaining('1 session ended') })
		expect(await sessionStatus(cookie)).toBe(401)
		expect((await post('/api/auth/sign-in', { identifier: username, password: PASSWORD })).status).toBe(401)
		expect(specdesk(['account', 'restore', username])).toMatchObject({ status: 0, stdout: expect.stringContaining('earlier sessions stay ended') })
		expect(await sessionStatus(cookie)).toBe(401)

		// A new link (the administrator's password reset) ends the password and every session; the old link does not work.
		const again = await post('/api/auth/sign-in', { identifier: username, password: PASSWORD })
		const secondCookie = again.headers.get('set-cookie')!.split(';', 1)[0]!
		const reset = specdesk(['account', 'setup-link', username, '--expires', '2'])
		expect(reset.status, reset.output).toBe(0)
		expect(reset.stdout).toContain('the previous link and password no longer work, and 1 session ended')
		expect(await sessionStatus(secondCookie)).toBe(401)
		expect((await post('/api/auth/sign-in', { identifier: username, password: PASSWORD })).status).toBe(401)
		expect((await post('/api/auth/setup-link', { token })).status).toBe(410)

		const audit = specdesk(['account', 'audit'])
		for (const action of ['account.created', 'account.password_set', 'account.deactivated', 'account.restored', 'account.setup_link_regenerated']) expect(audit.stdout).toContain(action)
		expect(audit.stdout).toMatch(/account\.setup_link_regenerated\s+cli:\S+/u)

		// Nothing the CLI printed carries the password, and the setup tokens appear only in their links.
		for (const output of [created.output, list.output, reset.output, audit.output]) expect(output).not.toContain(PASSWORD)
		expect(audit.output).not.toContain(token!)
		expect(audit.output).not.toMatch(/specdesk_setup_|sha256:|\$argon2id\$/u)
	}, 60_000)

	it('grants and revokes the administrator flag, and refuses bad input with clear exit statuses', async () => {
		const username = uniqueUsername('cli-user')
		expect(specdesk(['account', 'create', username, '--email', `${username}@Example.test`]).status).toBe(0)
		expect(specdesk(['account', 'set', username, '--admin'])).toMatchObject({ status: 0, stdout: expect.stringContaining('platform administrator') })
		expect(specdesk(['account', 'set', username, '--no-admin', '--no-email'])).toMatchObject({ status: 0, stdout: expect.stringContaining('not a platform administrator') })
		expect(specdesk(['account', 'create', username]).status).toBe(1)
		expect(specdesk(['account', 'deactivate', 'nobody-at-all'])).toMatchObject({ status: 1, stderr: expect.stringContaining('No platform account named "nobody-at-all"') })
		expect(specdesk(['account', 'create'])).toMatchObject({ status: 2, stderr: expect.stringContaining('account create <username>') })
		expect(specdesk(['account', 'frobnicate']).status).toBe(2)
		expect(specdesk(['account', 'set', username, '--admin', '--no-admin']).status).toBe(2)
		const withoutKey = { ...process.env }
		delete withoutKey.SPECDESK_SECRET_KEY
		expect(specdesk(['account', 'list'], withoutKey)).toMatchObject({ status: 2, stderr: expect.stringContaining('SPECDESK_SECRET_KEY is not set') })
	}, 60_000)
})
