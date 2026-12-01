import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createPasswordAccount, signIn } from './support/accounts'
import { startWorkbenchServer, type WorkbenchServer } from './support/workbench-server'

// 驗收依據：29 §2（平台管理員把自己或別人加成專案管理，記進 audit log）、§6（建立專案）、22 §1.1（最後一位專案管理
// 不能移除）、29 §8（封存中唯讀）、D193（平台管理的 CLI 在伺服器執行中也能用，只寫平台資料庫，伺服器下一個請求就
// 看得到）。用真正的 CLI 進入點和建置好的伺服器，共用伺服器的 SPECDESK_HOME。

const CLI = join(fileURLToPath(new URL('..', import.meta.url)), 'bin', 'specdesk.mjs')

let server: WorkbenchServer
let slug: string

beforeAll(async () => {
	server = await startWorkbenchServer()
	slug = server.project.slug
}, 60_000)

afterAll(async () => {
	await server?.close()
})

function specdesk(args: readonly string[]) {
	const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, SPECDESK_HOME: server.home } })
	return { status: result.status, stdout: result.stdout, stderr: result.stderr, output: `${result.stdout}\n${result.stderr}` }
}

describe('specdesk project while the server runs (D193)', () => {
	it('adds a project administrator to the served project, who reads on the next request; the change is audited', async () => {
		const account = await createPasswordAccount({ home: server.home })
		const cookie = await signIn(server.origin, account)
		const headers = { cookie: `${cookie.name}=${cookie.value}` }
		expect((await fetch(`${server.origin}/api/projects/${server.project.slug}/workspace`, { headers })).status).toBe(404)
		const added = specdesk(['project', 'admin', 'add', slug, account.username])
		expect(added.status, added.output).toBe(0)
		expect(added.stdout).toContain(`${account.username} is a project administrator of ${slug}.`)
		expect((await fetch(`${server.origin}/api/projects/${server.project.slug}/workspace`, { headers })).status).toBe(200)
		expect(specdesk(['account', 'audit', '--limit', '5']).stdout).toContain('project.admin_assigned')
		const shown = specdesk(['project', 'show', slug])
		expect(shown.stdout).toMatch(new RegExp(`${account.username}\\s+active\\s+專案管理`, 'u'))
		// G0 的設定（P0-09）：只讀檢視，沒有機密。
		expect(shown.stdout).toContain(`Repository: ${server.project.remote.path} (Workspace .specdesk, default branch main, verified `)
		expect(shown.stdout).toContain('Credential: none.')
	})

	it('creates a project, manages its members by role name, and keeps the last project administrator', async () => {
		const lead = await createPasswordAccount({ home: server.home })
		const designer = await createPasswordAccount({ home: server.home })
		expect(specdesk(['project', 'create', 'cli-p06', '--name', '購物車'])).toMatchObject({ status: 2 })
		const created = specdesk(['project', 'create', 'cli-p06', '--name', '購物車', '--admin', lead.username])
		expect(created.status, created.output).toBe(0)
		expect(specdesk(['project', 'list']).stdout).toMatch(new RegExp(`cli-p06\\s+購物車\\s+setup\\s+1\\s+${lead.username}`, 'u'))
		expect(specdesk(['project', 'member', 'add', 'cli-p06', designer.username, '--role', 'UX,QA']).status).toBe(0)
		expect(specdesk(['project', 'member', 'add', 'cli-p06', designer.username, '--role', 'Nope'])).toMatchObject({ status: 2 })
		expect(specdesk(['project', 'show', 'cli-p06']).stdout).toMatch(new RegExp(`${designer.username}\\s+active\\s+UX, QA`, 'u'))
		const last = specdesk(['project', 'member', 'remove', 'cli-p06', lead.username])
		expect(last.status).toBe(1)
		expect(last.stderr).toContain('without an active project administrator')
		expect(specdesk(['project', 'member', 'set', 'cli-p06', designer.username, '--no-roles']).status).toBe(0)
		// 伺服器下一個請求就看得到 CLI 的變更。
		const cookie = await signIn(server.origin, lead)
		const members = await (await fetch(`${server.origin}/api/projects/cli-p06/members`, { headers: { cookie: `${cookie.name}=${cookie.value}` } })).json() as { members: { username: string; roleIds: string[] }[] }
		expect(members.members.find(member => member.username === designer.username)?.roleIds).toEqual([])
	})

	it('refuses member changes in an archived project (29 §8)', async () => {
		const lead = await createPasswordAccount({ home: server.home })
		const other = await createPasswordAccount({ home: server.home })
		expect(specdesk(['project', 'create', 'cli-archived', '--name', 'Archived', '--admin', lead.username]).status).toBe(0)
		const cookie = await signIn(server.origin, lead)
		expect((await fetch(`${server.origin}/api/projects/cli-archived/archive`, { method: 'POST', headers: { cookie: `${cookie.name}=${cookie.value}`, origin: server.origin } })).status).toBe(200)
		const refused = specdesk(['project', 'member', 'add', 'cli-archived', other.username])
		expect(refused.status).toBe(1)
		expect(refused.stderr).toContain('archived')
		expect(specdesk(['project', 'list']).stdout).toMatch(/cli-archived\s+Archived\s+archived/u)
	})

	it('lists the tokens of a project masked and revokes one on the running server, and issues none (P0-07, D193)', async () => {
		const listed = specdesk(['project', 'token', 'list', slug, '--account', server.account.username])
		expect(listed.status, listed.output).toBe(0)
		const id = listed.stdout.match(/^\s+([0-9a-f-]{36})\s/mu)?.[1]
		expect(id).toBeDefined()
		expect(listed.stdout).toMatch(/specdesk_tk_[a-z2-7]{10}_\*{8}/u)
		expect(listed.stdout).not.toContain(server.token)
		expect((await fetch(`${server.origin}/api/projects/${server.project.slug}/workspace`, { headers: { authorization: `Bearer ${server.token}` } })).status).toBe(200)
		const revoked = specdesk(['project', 'token', 'revoke', slug, id!])
		expect(revoked.status, revoked.output).toBe(0)
		expect((await fetch(`${server.origin}/api/projects/${server.project.slug}/workspace`, { headers: { authorization: `Bearer ${server.token}` } })).status).toBe(401)
		expect(specdesk(['project', 'token', 'list', slug, '--account', server.account.username]).stdout).toMatch(/revoked/u)
		// CLI 不發 token：舊的 specdesk token 指令說明改用什麼，specdesk project token 沒有 create。
		expect(specdesk(['token', 'create', '--member', 'x'])).toMatchObject({ status: 2, stderr: expect.stringContaining('specdesk project token list|revoke <slug>') })
		expect(specdesk(['project', 'token', 'create', slug])).toMatchObject({ status: 2 })
	})
})
