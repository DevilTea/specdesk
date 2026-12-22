import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { join } from 'node:path'

import { loadPlatformConfig, setPlatformConfig } from '../src/platform/config'
import { closePlatformDatabase, startPlatformDatabase } from '../src/platform/database/runtime'
import { applySemanticBatch } from '../src/platform/semantic/batch'
import { claimOwners } from '../src/platform/semantic/claim-runner'
import { getAccountService, resetAccountService } from '../src/server/platform-accounts'
import { getProjectRepositoryStore, getProjectService, resetProjectService } from '../src/server/platform-projects'
import { resetTokenService } from '../src/server/platform-tokens'
import { closeServerRuntime, getServerRuntime, startServerRuntime } from '../src/server/runtime'
import { createPasswordAccount } from './support/accounts'
import { holdClaims, reads } from './support/claims'
import { createTestDatabase, type TestDatabaseTarget } from './support/database'
import { useSlicedClaims } from './support/expressions'
import { createG0Project, type G0Project } from './support/g0'
import { pushToRemote } from './support/merge-suite'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 伺服器的 runtime 真的把變更集的寫入、同步、放棄和刪除專案接到主張的背景排隊（D499，組 0a-2a；`src/server/runtime.ts`）。排隊本身的行為在
// platform-projects-checks-pending.test.ts。

let database: TestDatabaseTarget
let g0: G0Project
let actor: { kind: 'account'; accountId: string }

beforeAll(async () => {
	database = await createTestDatabase('sqlite')
	setPlatformConfig(loadPlatformConfig({ ...process.env, SPECDESK_HOME: database.home }))
	await startPlatformDatabase(database.config)
	const admin = await createPasswordAccount({ admin: true, accounts: await getAccountService() })
	actor = { kind: 'account', accountId: admin.id }
	g0 = await createG0Project({ projects: await getProjectService(), repositories: await getProjectRepositoryStore() }, { adminAccountId: admin.id, templates: ['project-admin', 'project-settings', 'pm'], prepare: workTree => writeCurrentWorkspace(join(workTree, '.specdesk')) })
	startServerRuntime({ projects: getProjectService, allowLocalRemotes: true, changeSetBackupDelayMs: 60_000 })
	await getServerRuntime().fetcher.fetchNow(g0.projectId)
})

afterAll(async () => {
	useSlicedClaims()
	await closeServerRuntime()
	await closePlatformDatabase()
	setPlatformConfig(undefined)
	resetProjectService()
	resetAccountService()
	resetTokenService()
	await g0.remote.dispose()
	await database.dispose()
})

describe('the background checks of the server runtime', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, () => {
	it('queues the claims after a write, after a sync and at startup, and drops them when the change set or the project goes away', async () => {
		const runtime = getServerRuntime()
		const open = async (key: string) => {
			const { id } = await runtime.changeSets.open(g0.projectId, { title: key }, actor)
			await runtime.changeSets.write(g0.projectId, id, actor, { categories: ['semantic'], run: async (engine) => {
				await applySemanticBatch(engine, { operations: [
					{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: key, summary: 'S' } },
					{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: key, expression: { formulas: { [key]: { type: { type: 'integer' }, expression: { op: 'add', args: [{ literal: { type: 'integer', value: '1' } }, { literal: { type: 'integer', value: '1' } }] } } } } } },
				] })
			} })
			return id
		}
		let claims = holdClaims()
		const first = await open('first')
		await vi.waitFor(() => expect(claims.waiting().map(reads('first'))).toEqual([true]))
		claims = holdClaims()
		pushToRemote(g0.remote, () => {})
		await runtime.fetcher.fetchNow(g0.projectId)
		await vi.waitFor(() => expect(claims.waiting().map(reads('first'))).toEqual([true]))
		claims = holdClaims()
		await runtime.claims.recoverOnStartup()
		expect(claims.waiting().map(reads('first'))).toEqual([true])
		await runtime.changeSets.abandon(g0.projectId, first, actor)
		expect([claims.waiting(), claimOwners()]).toEqual([[], []])
		await open('second')
		await vi.waitFor(() => expect(claims.waiting().map(reads('second'))).toEqual([true]))
		const project = (await (await getProjectService()).findProject(g0.projectId))!
		await runtime.lifecycle.archive(g0.projectId, actor)
		await runtime.lifecycle.delete(g0.projectId, { confirmName: project.name }, actor)
		expect([claims.waiting(), claimOwners()]).toEqual([[], []])
	})
})
