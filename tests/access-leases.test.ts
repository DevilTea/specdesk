import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createLeaseManager, LEASE_TTL_MS, type LeaseHolder } from '../src/application/access/leases'
import { createWorkspaceApplicationSession } from '../src/application/services/workspace-session'
import { FileNativePersistence } from '../src/persistence'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../src/product/workspace-schema'
import { setMember } from '../src/server/access/roster'
import { AccessService } from '../src/server/access/service'
import { AccessStore } from '../src/server/access/store'
import { connectMcp, presetKeys, scoped, testMember } from './support/access'
import { createCurrentWorkspace } from './support/workspace-layout'

const VIEW_ID = '11111111-1111-4111-8111-111111111111'
const FLOW_KEY = '33333333-3333-4333-8333-333333333333'
const roots: string[] = []
afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

const A: LeaseHolder = { memberId: 'a', nickname: 'claude-main', kind: 'agent' }
const B: LeaseHolder = { memberId: 'b', nickname: 'claude-wt-a', kind: 'agent' }
const HUMAN: LeaseHolder = { memberId: 'h', nickname: 'mei', kind: 'human' }
const VIEW = { kind: 'view', key: VIEW_ID } as const

function clock(start = Date.parse('2026-10-05T14:00:00Z')) {
	let now = start
	return { now: () => now, advance(ms: number) { now += ms } }
}

describe('lease manager', () => {
	it('auto-acquires on an agent write, renews on the holder\'s writes and expires 5 minutes after the last one', () => {
		const time = clock()
		const leases = createLeaseManager({ now: time.now })
		const changes: string[] = []
		leases.onChange(change => changes.push(`${change.kind}:${change.key}`))
		const first = leases.beginWrite(VIEW, A, { autoAcquire: true })
		if (first.status !== 'ok') throw new Error('first')
		first.ticket.commit()
		expect(leases.find(VIEW)).toMatchObject({ holder: A, expiresAt: new Date(time.now() + LEASE_TTL_MS).toISOString() })
		expect(leases.beginWrite(VIEW, B, { autoAcquire: true })).toMatchObject({ status: 'locked', lease: { holder: A } })
		expect(leases.beginWrite(VIEW, HUMAN, { autoAcquire: false })).toMatchObject({ status: 'locked' })

		time.advance(4 * 60 * 1000)
		const renew = leases.beginWrite(VIEW, A, { autoAcquire: true })
		if (renew.status !== 'ok') throw new Error('renew')
		renew.ticket.commit()
		time.advance(4 * 60 * 1000)
		expect(leases.find(VIEW)?.holder).toEqual(A)
		time.advance(60 * 1000 + 1)
		expect(leases.find(VIEW)).toBeUndefined()
		expect(leases.beginWrite(VIEW, B, { autoAcquire: true }).status).toBe('ok')
		expect(changes.length).toBeGreaterThanOrEqual(3)
	})

	it('never lets a failed write create a lease, never lets humans hold one, and keeps an existing lease on failure', () => {
		const leases = createLeaseManager()
		const failed = leases.beginWrite(VIEW, A, { autoAcquire: true })
		if (failed.status !== 'ok') throw new Error('begin')
		// The tentative reservation blocks others while the write is in flight.
		expect(leases.beginWrite(VIEW, B, { autoAcquire: true }).status).toBe('locked')
		failed.ticket.abort()
		expect(leases.find(VIEW)).toBeUndefined()
		const human = leases.beginWrite(VIEW, HUMAN, { autoAcquire: false })
		if (human.status !== 'ok') throw new Error('human')
		human.ticket.commit()
		expect(leases.list()).toEqual([])

		expect(leases.acquire([VIEW], A).status).toBe('acquired')
		const expiresAt = leases.find(VIEW)!.expiresAt
		const again = leases.beginWrite(VIEW, A, { autoAcquire: true })
		if (again.status !== 'ok') throw new Error('again')
		again.ticket.abort()
		expect(leases.find(VIEW)?.expiresAt).toBe(expiresAt)
	})

	it('acquires all-or-nothing, releases idempotently, force-releases and drops a removed holder', () => {
		const leases = createLeaseManager()
		const flow = { kind: 'flow', key: FLOW_KEY } as const
		expect(leases.acquire([VIEW], B).status).toBe('acquired')
		expect(leases.acquire([flow, VIEW], A)).toMatchObject({ status: 'locked', conflicts: [{ kind: 'view', holder: B }] })
		expect(leases.find(flow)).toBeUndefined()
		expect(leases.release(A, [VIEW])).toEqual([])
		expect(leases.release(B).map(lease => lease.key)).toEqual([VIEW_ID])
		expect(leases.release(B)).toEqual([])
		leases.acquire([VIEW, flow], A)
		expect(leases.forceRelease(VIEW)?.holder).toEqual(A)
		expect(leases.forceRelease(VIEW)).toBeUndefined()
		expect(leases.dropHolder('a').map(lease => lease.kind)).toEqual(['flow'])
		expect(leases.list()).toEqual([])
	})

	it('commits nothing after a force-release that happened while the holder\'s write was in flight', () => {
		const leases = createLeaseManager()
		const begun = leases.beginWrite(VIEW, A, { autoAcquire: true })
		if (begun.status !== 'ok') throw new Error('begin')
		leases.forceRelease(VIEW)
		begun.ticket.commit()
		expect(leases.find(VIEW)).toBeUndefined()
	})
})

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), 'specdesk-leases-'))
	roots.push(root)
	const persistence = new FileNativePersistence({ root, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY })
	await createCurrentWorkspace(persistence, { i18n: { defaultLocale: 'en-US' }, viewports: {}, themes: {} })
	// View 和 Review thread 隨後續階段的程式碼移出版控（D188）；租約只看位址，不需要資源存在。
	const app = createWorkspaceApplicationSession(persistence)
	return { app }
}

describe('leases through MCP', () => {
	it('serves acquire_lock / release_lock: all-or-nothing, renewing and idempotent', async () => {
		const ctx = await fixture()
		const leases = createLeaseManager()
		const agent = await connectMcp(ctx.app, testMember({ nickname: 'claude', kind: 'agent', preset: 'editor', credential: 'token' }), { leases })
		const other = await connectMcp(ctx.app, testMember({ nickname: 'other', kind: 'agent', preset: 'editor', credential: 'token' }), { leases })
		try {
			const acquired = await agent.client.callTool({ name: 'acquire_lock', arguments: { resources: [{ kind: 'view', key: VIEW_ID }, { kind: 'workspace', key: 'workspace' }] } })
			expect(acquired.structuredContent).toMatchObject({ status: 'acquired', leases: [{ kind: 'view', key: VIEW_ID }, { kind: 'workspace', key: 'workspace' }] })
			const conflict = await other.client.callTool({ name: 'acquire_lock', arguments: { resources: [{ kind: 'flow', key: FLOW_KEY }, { kind: 'view', key: VIEW_ID }] } })
			expect(conflict.isError).toBe(true)
			expect(conflict.structuredContent).toMatchObject({ status: 'locked', code: 'resource.locked', locks: [{ kind: 'view', holder: { nickname: 'claude' } }] })
			expect(leases.find({ kind: 'flow', key: FLOW_KEY })).toBeUndefined()
			const renewed = await agent.client.callTool({ name: 'acquire_lock', arguments: { resources: [{ kind: 'view', key: VIEW_ID }] } })
			expect(renewed.structuredContent).toMatchObject({ status: 'acquired' })
			const badKey = await agent.client.callTool({ name: 'acquire_lock', arguments: { resources: [{ kind: 'workspace', key: 'other' }] } })
			expect(badKey.structuredContent).toMatchObject({ status: 'invalid', code: 'lease.invalid_resources' })

			expect((await other.client.callTool({ name: 'release_lock', arguments: { resources: [{ kind: 'view', key: VIEW_ID }] } })).structuredContent).toMatchObject({ status: 'released', released: [] })
			const released = await agent.client.callTool({ name: 'release_lock', arguments: {} })
			expect(released.structuredContent).toMatchObject({ status: 'released', released: [{ kind: 'view' }, { kind: 'workspace' }] })
			expect((await agent.client.callTool({ name: 'release_lock', arguments: {} })).structuredContent).toMatchObject({ released: [] })
			expect(leases.list()).toEqual([])
		}
		finally {
			await agent.close()
			await other.close()
		}
	})
})

describe('leases by write key (Rules 01a11c09-c125, 01a11485-f074, 01a11485-f08f)', () => {
	it('needs each requested kind\'s write key to acquire, refusing the whole request, and no key to release one\'s own leases', async () => {
		const ctx = await fixture()
		const leases = createLeaseManager()
		const translator = scoped(ctx.app, testMember({ nickname: 'tran', kind: 'agent', credential: 'token', keys: ['workspace.read', 'reviews.write', 'locales.write'] }), { leases })
		expect(translator.acquireLeases({ resources: [{ kind: 'locale', key: 'en-US' }, { kind: 'view', key: VIEW_ID }, { kind: 'flow', key: FLOW_KEY }] }))
			.toMatchObject({ status: 'blocked', code: 'auth.scope_denied', requiredKeys: ['views.write', 'flows.write'] })
		expect(leases.list()).toEqual([])
		expect(translator.acquireLeases({ resources: [{ kind: 'locale', key: 'en-US' }] })).toMatchObject({ status: 'acquired', leases: [{ kind: 'locale', key: 'en-US' }] })
		// Malformed input is the request's fault once the member may lease some kind; a member that may lease none is refused first.
		expect(translator.acquireLeases({ resources: [] })).toMatchObject({ status: 'invalid', code: 'lease.invalid_resources' })
		const reader = scoped(ctx.app, testMember({ nickname: 'vera', kind: 'agent', preset: 'viewer', credential: 'token' }), { leases })
		expect(reader.acquireLeases({ resources: [] })).toMatchObject({ status: 'blocked', code: 'auth.scope_denied', requiredKeys: ['views.write', 'flows.write', 'locales.write', 'assets.write', 'settings.write', 'product-kit.write'] })
		// Releasing needs no key, and releases only one's own leases.
		expect(await reader.releaseLeases({})).toMatchObject({ status: 'released', released: [] })
		expect(leases.list()).toHaveLength(1)
		expect(await translator.releaseLeases({})).toMatchObject({ status: 'released', released: [{ kind: 'locale', key: 'en-US' }] })
		expect(leases.list()).toEqual([])
	})

	it('ends a lease when its holder loses the write key of the leased kind or is removed, and keeps it otherwise', async () => {
		const base = await mkdtemp(join(tmpdir(), 'specdesk-leases-roster-'))
		roots.push(base)
		const workspaceRoot = join(base, 'design')
		await mkdir(workspaceRoot, { recursive: true })
		const store = (await AccessStore.open({ workspaceRoot, home: join(base, 'home'), create: true }))!
		const leases = createLeaseManager()
		const service = new AccessService({ store, leases })
		const bot = await service.addMember({ nickname: 'bot', keys: presetKeys('editor', 'agent'), kind: 'agent' })
		const pal = await service.addMember({ nickname: 'pal', keys: presetKeys('editor', 'agent'), kind: 'agent' })
		leases.acquire([{ kind: 'view', key: VIEW_ID }, { kind: 'flow', key: FLOW_KEY }], { memberId: bot.id, nickname: 'bot', kind: 'agent' })
		leases.acquire([{ kind: 'workspace', key: 'workspace' }], { memberId: pal.id, nickname: 'pal', kind: 'agent' })

		await service.setMember(bot.id, { nickname: 'bot-renamed' })
		expect(leases.list().map(lease => lease.kind)).toEqual(['flow', 'view', 'workspace'])
		await service.setMember(bot.id, { keys: presetKeys('reviewer', 'agent') })
		expect(leases.list().map(lease => [lease.holder.nickname, lease.kind])).toEqual([['pal', 'workspace']])
		await service.removeMember(pal.id)
		expect(leases.list()).toEqual([])
	})

	it('treats a lease whose holder fails the holder check as released wherever it is looked up', () => {
		const held = new Set(['a'])
		const leases = createLeaseManager()
		leases.acquire([VIEW], A)
		expect(leases.beginWrite(VIEW, B, { autoAcquire: true })).toMatchObject({ status: 'locked', lease: { holder: A } })
		leases.setHolderCheck(lease => held.has(lease.holder.memberId))
		expect(leases.acquire([VIEW], B)).toMatchObject({ status: 'locked' })
		held.delete('a')
		const changes: string[] = []
		leases.onChange(change => changes.push(change.key))
		expect(leases.find(VIEW)).toBeUndefined()
		expect(changes).toEqual([VIEW_ID])
		held.add('b')
		expect(leases.acquire([VIEW], B)).toMatchObject({ status: 'acquired' })
		expect(leases.list()).toMatchObject([{ holder: B }])
	})

	it('lets no lease of a holder that lost the kind\'s write key block another member, even before a reconcile', async () => {
		const base = await mkdtemp(join(tmpdir(), 'specdesk-leases-lazy-'))
		roots.push(base)
		const workspaceRoot = join(base, 'design')
		const home = join(base, 'home')
		await mkdir(workspaceRoot, { recursive: true })
		const store = (await AccessStore.open({ workspaceRoot, home, create: true }))!
		const leases = createLeaseManager()
		const service = new AccessService({ store, leases })
		const bot = await service.addMember({ nickname: 'bot', keys: presetKeys('editor', 'agent'), kind: 'agent' })
		const pal = await service.addMember({ nickname: 'pal', keys: presetKeys('editor', 'agent'), kind: 'agent' })
		const botHolder: LeaseHolder = { memberId: bot.id, nickname: 'bot', kind: 'agent' }
		const palHolder: LeaseHolder = { memberId: pal.id, nickname: 'pal', kind: 'agent' }
		expect(leases.acquire([VIEW], botHolder)).toMatchObject({ status: 'acquired' })

		// The CLI takes `views.write` from bot; the server then reads that roster through a write of
		// its own (as a usage flush does), which does not reconcile leases.
		const cli = (await AccessStore.open({ workspaceRoot, home }))!
		await cli.update(file => setMember(file, 'bot', { keys: presetKeys('reviewer', 'agent') }))
		await store.update(file => ({ file, result: undefined }))
		expect(store.data.members.find(member => member.id === bot.id)!.keys).not.toContain('views.write')

		// bot's lease no longer blocks pal, and the lease is gone.
		expect(leases.beginWrite(VIEW, palHolder, { autoAcquire: true })).toMatchObject({ status: 'ok' })
		expect(leases.list()).toMatchObject([{ kind: 'view', key: VIEW_ID, holder: { nickname: 'pal' } }])
	})
})
