import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createPasswordAccount, signIn } from './support/accounts'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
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

type CliResult = { status: number | null; stdout: string; stderr: string; output: string }

/**
 * 執行 CLI。不用 `spawnSync`：它會卡住這個測試行程的事件迴圈，連續幾個指令加起來超過伺服器 keep-alive 的 5 秒時（慢的機器上
 * 會發生，issue #108），undici 來不及知道伺服器已經關掉閒置的連線，下一個 `fetch` 就在那條連線上失敗（other side closed）。
 */
function specdesk(args: readonly string[]): Promise<CliResult> {
	return new Promise((resolve) => {
		const child = execFile(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, SPECDESK_HOME: server.home } }, (error, stdout, stderr) => {
			const status = error === null ? 0 : typeof error.code === 'number' ? error.code : null
			resolve({ status, stdout, stderr, output: `${stdout}\n${stderr}` })
		})
		// 和 spawnSync 一樣，stdin 沒有內容。
		child.stdin?.end()
	})
}

describe('specdesk project while the server runs (D193)', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, () => {
	it('adds a project administrator to the served project, who reads on the next request; the change is audited', async () => {
		const account = await createPasswordAccount({ home: server.home })
		const cookie = await signIn(server.origin, account)
		const headers = { cookie: `${cookie.name}=${cookie.value}` }
		expect((await fetch(`${server.origin}/api/projects/${server.project.slug}/workspace`, { headers })).status).toBe(404)
		const added = await specdesk(['project', 'admin', 'add', slug, account.username])
		expect(added.status, added.output).toBe(0)
		expect(added.stdout).toContain(`${account.username} is a project administrator of ${slug}.`)
		expect((await fetch(`${server.origin}/api/projects/${server.project.slug}/workspace`, { headers })).status).toBe(200)
		expect((await specdesk(['account', 'audit', '--limit', '5'])).stdout).toContain('project.admin_assigned')
		const shown = await specdesk(['project', 'show', slug])
		expect(shown.stdout).toMatch(new RegExp(`${account.username}\\s+active\\s+專案管理`, 'u'))
		// G0 的設定（P0-09）：只讀檢視，沒有機密。
		expect(shown.stdout).toContain(`Repository: ${server.project.remote.path} (Workspace .specdesk, default branch main, verified `)
		expect(shown.stdout).toContain('Credential: none.')
	})

	it('creates a project, manages its members by role name, and keeps the last project administrator', async () => {
		const lead = await createPasswordAccount({ home: server.home })
		const designer = await createPasswordAccount({ home: server.home })
		expect(await specdesk(['project', 'create', 'cli-p06', '--name', '購物車'])).toMatchObject({ status: 2 })
		const created = await specdesk(['project', 'create', 'cli-p06', '--name', '購物車', '--admin', lead.username])
		expect(created.status, created.output).toBe(0)
		expect((await specdesk(['project', 'list'])).stdout).toMatch(new RegExp(`cli-p06\\s+購物車\\s+setup\\s+1\\s+${lead.username}`, 'u'))
		expect((await specdesk(['project', 'member', 'add', 'cli-p06', designer.username, '--role', 'UX,QA'])).status).toBe(0)
		expect(await specdesk(['project', 'member', 'add', 'cli-p06', designer.username, '--role', 'Nope'])).toMatchObject({ status: 2 })
		expect((await specdesk(['project', 'show', 'cli-p06'])).stdout).toMatch(new RegExp(`${designer.username}\\s+active\\s+UX, QA`, 'u'))
		const last = await specdesk(['project', 'member', 'remove', 'cli-p06', lead.username])
		expect(last.status).toBe(1)
		expect(last.stderr).toContain('without an active project administrator')
		expect((await specdesk(['project', 'member', 'set', 'cli-p06', designer.username, '--no-roles'])).status).toBe(0)
		// 伺服器下一個請求就看得到 CLI 的變更。
		const cookie = await signIn(server.origin, lead)
		const members = await (await fetch(`${server.origin}/api/projects/cli-p06/members`, { headers: { cookie: `${cookie.name}=${cookie.value}` } })).json() as { members: { username: string; roleIds: string[] }[] }
		expect(members.members.find(member => member.username === designer.username)?.roleIds).toEqual([])
	})

	it('refuses member changes in an archived project (29 §8)', async () => {
		const lead = await createPasswordAccount({ home: server.home })
		const other = await createPasswordAccount({ home: server.home })
		expect((await specdesk(['project', 'create', 'cli-archived', '--name', 'Archived', '--admin', lead.username])).status).toBe(0)
		const cookie = await signIn(server.origin, lead)
		expect((await fetch(`${server.origin}/api/projects/cli-archived/archive`, { method: 'POST', headers: { cookie: `${cookie.name}=${cookie.value}`, origin: server.origin } })).status).toBe(200)
		const refused = await specdesk(['project', 'member', 'add', 'cli-archived', other.username])
		expect(refused.status).toBe(1)
		expect(refused.stderr).toContain('archived')
		expect((await specdesk(['project', 'list'])).stdout).toMatch(/cli-archived\s+Archived\s+archived/u)
	})

	it('lists the tokens of a project masked and revokes one on the running server, and issues none (P0-07, D193)', async () => {
		const listed = await specdesk(['project', 'token', 'list', slug, '--account', server.account.username])
		expect(listed.status, listed.output).toBe(0)
		const id = listed.stdout.match(/^\s+([0-9a-f-]{36})\s/mu)?.[1]
		expect(id).toBeDefined()
		expect(listed.stdout).toMatch(/specdesk_tk_[a-z2-7]{10}_\*{8}/u)
		expect(listed.stdout).not.toContain(server.token)
		expect((await fetch(`${server.origin}/api/projects/${server.project.slug}/workspace`, { headers: { authorization: `Bearer ${server.token}` } })).status).toBe(200)
		const revoked = await specdesk(['project', 'token', 'revoke', slug, id!])
		expect(revoked.status, revoked.output).toBe(0)
		expect((await fetch(`${server.origin}/api/projects/${server.project.slug}/workspace`, { headers: { authorization: `Bearer ${server.token}` } })).status).toBe(401)
		expect((await specdesk(['project', 'token', 'list', slug, '--account', server.account.username])).stdout).toMatch(/revoked/u)
		// 已經撤銷：失敗，不印「Revoked」（D545 (7)）。
		const again = await specdesk(['project', 'token', 'revoke', slug, id!])
		expect(again).toMatchObject({ status: 1, stderr: expect.stringContaining('already revoked or expired') })
		expect(again.stdout).not.toContain('Revoked')
		// CLI 不發 token：舊的 specdesk token 指令說明改用什麼，specdesk project token 沒有 create。
		expect(await specdesk(['token', 'create', '--member', 'x'])).toMatchObject({ status: 2, stderr: expect.stringContaining('specdesk project token list|revoke <slug>') })
		expect(await specdesk(['project', 'token', 'create', slug])).toMatchObject({ status: 2 })
	})
})
