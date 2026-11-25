import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createLeaseManager } from '../src/application/access/leases'
import type { AccountCredentialState } from '../src/platform/accounts/service'
import { addMember, createToken, setMember } from '../src/server/access/roster'
import { AccessService } from '../src/server/access/service'
import { AccessStore } from '../src/server/access/store'
import { presetKeys } from './support/access'
import { writeCurrentWorkspace } from './support/workspace-layout'

// 驗收依據：29 §2（停用帳號時 token 一起失效，恢復後不會回來）和 P0-05 審查：只撤銷「真的查到、而且停用過」的
// 帳號的名冊 token。查不到的帳號（資料庫設定錯、從舊備份還原、連結到不存在的帳號、查詢期間名冊剛被改）請求時
// 照樣拒絕，但不能永久寫進名冊。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function roster() {
	const base = await realpath(await mkdtemp(join(tmpdir(), 'specdesk-account-tokens-')))
	cleanup.push(base)
	const workspace = join(base, 'design')
	await writeCurrentWorkspace(workspace)
	const store = (await AccessStore.open({ workspaceRoot: workspace, home: join(base, 'home'), create: true }))!
	return store
}

async function linkedToken(store: AccessStore, nickname: string, accountId: string | undefined): Promise<string> {
	await store.update(file => addMember(file, { nickname, keys: presetKeys('viewer'), kind: 'human', ...(accountId ? { accountId } : {}) }))
	return (await store.update(file => createToken(file, { nickname, label: 'test' }))).credential
}

const revokedAt = (store: AccessStore, token: string) => store.data.tokens.find(item => item.id === token.split('_')[3])?.revokedAt ?? null
const active: AccountCredentialState = { active: true, credentialsRevokedAt: null }

describe('revoking the roster tokens of deactivated accounts', () => {
	it('revokes the tokens of an account it found deactivated, and only those', async () => {
		const store = await roster()
		const gone = randomUUID()
		const kept = randomUUID()
		const goneToken = await linkedToken(store, 'gone', gone)
		const keptToken = await linkedToken(store, 'kept', kept)
		const service = new AccessService({ store, leases: createLeaseManager(), accountCredentials: async () => new Map([[gone, { active: true, credentialsRevokedAt: Date.now() + 1000 }], [kept, active]]) })
		expect(await service.reconcileAccountTokens()).toBe(1)
		expect(revokedAt(store, goneToken)).not.toBeNull()
		expect(revokedAt(store, keptToken)).toBeNull()
	})

	it('refuses the token of a member linked to an account the database does not know, without revoking it', async () => {
		const store = await roster()
		const token = await linkedToken(store, 'orphan', randomUUID())
		// A wrong SPECDESK_DATABASE_URL or a database restored from an older backup knows no account at all.
		const service = new AccessService({ store, leases: createLeaseManager(), accountCredentials: async () => new Map() })
		expect(await service.reconcileAccountTokens()).toBe(0)
		expect(revokedAt(store, token)).toBeNull()
		expect(await service.authenticate({ surface: 'api', authorization: `Bearer ${token}` })).toMatchObject({ ok: false, status: 401, code: 'auth.invalid_credential' })
		await store.refresh({ force: true })
		expect(revokedAt(store, token)).toBeNull()
		// Once the database knows the account again, the token works.
		const restored = store.data.members.find(member => member.nickname === 'orphan')!.accountId!
		const healed = new AccessService({ store, leases: createLeaseManager(), accountCredentials: async () => new Map([[restored, active]]) })
		expect(await healed.authenticate({ surface: 'api', authorization: `Bearer ${token}` })).toMatchObject({ ok: true })
		// The accepted request records its usage; let that write finish before the directory goes.
		await healed.flushUsage()
	})

	it('leaves alone a token whose member was linked while the accounts were being looked up', async () => {
		const store = await roster()
		const known = randomUUID()
		const knownToken = await linkedToken(store, 'known', known)
		const lateToken = await linkedToken(store, 'late', undefined)
		const late = randomUUID()
		const other = (await AccessStore.open({ workspaceRoot: store.data.workspaceRoot, home: store.paths!.home }))!
		const service = new AccessService({
			store,
			leases: createLeaseManager(),
			accountCredentials: async (ids) => {
				// Another writer (the CLI) links `late` while this lookup is in flight; it was not looked up.
				await other.update(file => setMember(file, 'late', { accountId: late }))
				// The account it did look up was deactivated, so a revocation is written, from the roster as it is now.
				return new Map(ids.map(id => [id, { active: false, credentialsRevokedAt: Date.now() }]))
			},
		})
		expect(await service.reconcileAccountTokens()).toBe(1)
		await store.refresh({ force: true })
		expect(revokedAt(store, knownToken)).not.toBeNull()
		expect(store.data.members.find(member => member.nickname === 'late')?.accountId).toBe(late)
		expect(revokedAt(store, lateToken)).toBeNull()
	})
})
