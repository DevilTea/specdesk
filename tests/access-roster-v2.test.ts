import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { BUILT_IN_ACCESS_PRESETS, HUMAN_ONLY_PERMISSION_KEYS, PERMISSION_KEYS } from '../src/application/access/keys'
import { memberLabel } from '../src/application/access/labels'
import { createLeaseManager } from '../src/application/access/leases'
import { authorizeOperation, effectiveKeys } from '../src/application/access/policy'
import { generateCredential, generateHint } from '../src/server/access/credentials'
import {
	AccessError,
	addMember,
	createEmptyAccessFile,
	removeMember,
	setMember,
	validateAccessFile,
	type AccessFile,
	type StoredMember,
} from '../src/server/access/roster'
import { AccessService, memberPrincipal } from '../src/server/access/service'
import { AccessStore, accessStorePaths, assertReplacementKeepsManager, workspaceStoreId, writeNewRoster } from '../src/server/access/store'
import { presetKeys } from './support/access'

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Roster `version: 2` (issue #142, Discussion #140 Part 15): members store permission keys, any
 * other roster version is refused and never rewritten (Discussion #231, Part 17), every write keeps
 * the key invariants, a roster file edited by hand never grants more than the rules allow, and
 * labels come from the built-in presets below `schemaVersion` 6.
 */

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function workspaceAndHome() {
	const base = await realpath(await mkdtemp(join(tmpdir(), 'specdesk-roster-v2-')))
	cleanup.push(base)
	const workspace = join(base, 'ws')
	await mkdir(join(workspace, '.specdesk'), { recursive: true })
	await writeFile(join(workspace, '.specdesk', 'workspace.json'), '{}\n')
	const home = join(base, 'home')
	return { base, workspace, home, paths: accessStorePaths(home, workspace) }
}

/** Creates the store directories (and an empty roster) when missing, then replaces the roster file with `contents`. */
async function writeRoster(workspace: string, home: string, contents: unknown): Promise<string> {
	// A roster written earlier by this test may be one the store refuses; its directories exist then.
	await AccessStore.open({ workspaceRoot: workspace, home, create: true }).catch(() => undefined)
	const { file } = accessStorePaths(home, workspace)
	const text = `${JSON.stringify(contents, null, 2)}\n`
	await writeFile(file, text)
	return text
}

function expectAccessError(run: () => unknown, code: string, message?: string | RegExp) {
	try {
		run()
	}
	catch (error) {
		expect(error).toBeInstanceOf(AccessError)
		expect((error as AccessError).code).toBe(code)
		if (message !== undefined) expect((error as AccessError).message).toMatch(message)
		return
	}
	throw new Error(`Expected AccessError ${code}`)
}

const NOW = Date.now()
const iso = (offset = 0) => new Date(NOW + offset).toISOString()
const withoutHumanOnly = (keys: readonly string[]) => keys.filter(key => !(HUMAN_ONLY_PERMISSION_KEYS as readonly string[]).includes(key))

/**
 * A roster as an earlier specdesk wrote it: `version: 1`, members with `role`, a Token with the
 * retired `lan` flag and a session with `listener` instead of `origin`. This specdesk refuses it.
 */
function versionOneRoster(workspaceRoot: string, members: readonly Readonly<{ nickname: string; kind: 'human' | 'agent'; role: string }>[]) {
	const hint = generateHint()
	const stored = members.map(member => ({ id: randomUUID(), createdAt: iso(-DAY_MS), ...member }))
	const agent = stored.find(member => member.kind === 'agent')
	const human = stored.find(member => member.kind === 'human')
	const token = generateCredential('token', hint)
	const session = generateCredential('session', hint)
	const file = {
		version: 1,
		workspaceRoot,
		hint,
		members: stored,
		tokens: agent ? [{ id: token.id, memberId: agent.id, label: 'old laptop', hash: token.hash, lan: true, createdAt: iso(-DAY_MS), expiresAt: null, lastUsedAt: null, revokedAt: null }] : [],
		invites: [],
		sessions: human ? [{ id: session.id, memberId: human.id, hash: session.hash, listener: 'loopback', userAgent: 'old', createdAt: iso(-DAY_MS), lastSeenAt: iso(), expiresAt: iso(10 * DAY_MS) }] : [],
	}
	return { file, token: token.value, session: session.value }
}

function v2Member(nickname: string, kind: 'human' | 'agent', keys: readonly string[]): StoredMember {
	return { id: randomUUID(), nickname, kind, keys, createdAt: iso() }
}

function v2Roster(workspaceRoot: string, members: readonly StoredMember[]): AccessFile {
	return { ...createEmptyAccessFile(workspaceRoot, generateHint()), members }
}

describe('only roster version 2 is read (Clause 01a14917-7898)', () => {
	it('refuses a version 1 roster on open, naming the file and its version, and never rewrites it or backs it up (Scenario 01a14917-8c6c)', async () => {
		const { workspace, home, paths } = await workspaceAndHome()
		const original = await writeRoster(workspace, home, versionOneRoster(workspace, [{ nickname: 'deviltea', kind: 'human', role: 'owner' }, { nickname: 'claude', kind: 'agent', role: 'editor' }]).file)
		const refusal = expect.objectContaining({ code: 'access.store_invalid', message: expect.stringContaining(`The access store ${paths.file} is invalid: it is roster version 1, and this specdesk reads only roster version 2`) })
		await expect(AccessStore.open({ workspaceRoot: workspace, home })).rejects.toEqual(refusal)
		await expect(AccessStore.open({ workspaceRoot: workspace, home, create: true })).rejects.toEqual(refusal)
		// `access copy --from` reads the source the same way.
		await expect(AccessStore.readRoster(home, workspace)).rejects.toEqual(refusal)
		expect(await readFile(paths.file, 'utf8')).toBe(original)
		expect(await readdir(paths.dir)).not.toContain('access.v1.json')
	})

	it('refuses a version 1 roster that appears while a store is open, on refresh and on a write, and leaves it unchanged', async () => {
		const { workspace, home, paths } = await workspaceAndHome()
		const store = (await AccessStore.open({ workspaceRoot: workspace, home, create: true }))!
		const text = `${JSON.stringify(versionOneRoster(workspace, [{ nickname: 'deviltea', kind: 'human', role: 'owner' }]).file, null, 2)}\n`
		await writeFile(paths.file, text)
		await expect(store.refresh({ force: true })).rejects.toMatchObject({ code: 'access.store_invalid' })
		await expect(store.update(file => setMember(file, 'deviltea', { nickname: 'deviltea2' }))).rejects.toMatchObject({ code: 'access.store_invalid' })
		expect(await readFile(paths.file, 'utf8')).toBe(text)
		expect(await readdir(paths.dir)).not.toContain('access.v1.json')
	})

	it('refuses a roster written by a newer specdesk, and writes nothing (an older specdesk refuses version 2 the same way)', async () => {
		const { workspace, home, paths } = await workspaceAndHome()
		const future = { ...v2Roster(workspace, []), version: 3 }
		const text = await writeRoster(workspace, home, future)
		await expect(AccessStore.open({ workspaceRoot: workspace, home })).rejects.toMatchObject({ code: 'access.store_invalid', message: expect.stringContaining(`The access store ${paths.file} is invalid: it is roster version 3, and this specdesk reads only roster version 2`) })
		expect(await readFile(paths.file, 'utf8')).toBe(text)
	})

	it('refuses a roster whose version is not 2, such as "2", 0 or 1.5, and writes nothing', async () => {
		const { workspace, home, paths } = await workspaceAndHome()
		for (const version of ['2', 0, 1.5, -1, null]) {
			const text = await writeRoster(workspace, home, { ...v2Roster(workspace, []), version })
			await expect(AccessStore.open({ workspaceRoot: workspace, home }), String(version)).rejects.toMatchObject({ code: 'access.store_invalid', message: expect.stringContaining(`The access store ${paths.file} is invalid: it is roster version ${JSON.stringify(version)}`) })
			expectAccessError(() => validateAccessFile({ ...v2Roster(workspace, []), version }), 'access.store_invalid', /it is roster version/u)
			expect(await readFile(paths.file, 'utf8')).toBe(text)
		}
	})
})

describe('recovery from a refused roster', () => {
	it('names the roster file and the README recovery section when it refuses a roster', async () => {
		const { workspace, home, paths } = await workspaceAndHome()
		expect(paths.file).toBe(join(home, 'workspaces', workspaceStoreId(workspace), 'access.json'))
		await writeRoster(workspace, home, v2Roster(workspace, [v2Member('claude', 'agent', ['workspace.read', 'members.manage'])]))
		const refusal = await AccessStore.open({ workspaceRoot: workspace, home }).catch((error: AccessError) => error)
		expect(refusal).toMatchObject({ code: 'access.store_invalid' })
		expect((refusal as AccessError).message).toBe(`The access store ${paths.file} is invalid: Agent member "claude" holds the humanOnly key members.manage, which an Agent never holds; remove it from the roster file. See "Recovering a roster" in the specdesk README.`)
		await writeFile(paths.file, '{ broken')
		await expect(AccessStore.open({ workspaceRoot: workspace, home })).rejects.toThrow(`The access store ${paths.file} is not valid JSON. See "Recovering a roster" in the specdesk README.`)
	})

	it('removes the temporary files a killed writer left, and nothing else', async () => {
		const { workspace, home, paths } = await workspaceAndHome()
		await AccessStore.open({ workspaceRoot: workspace, home, create: true })
		const leftovers = ['access.json.0123456789ab.tmp']
		const kept = ['access.json.backup', 'access.json.xyz.tmp', 'access.v1.json.ba9876543210.tmp', 'notes.tmp']
		for (const name of [...leftovers, ...kept]) await writeFile(join(paths.dir, name), 'x', { mode: 0o600 })
		await AccessStore.open({ workspaceRoot: workspace, home })
		const names = await readdir(paths.dir)
		for (const name of leftovers) expect(names).not.toContain(name)
		for (const name of kept) expect(names).toContain(name)
	})

	it('leaves the temporary files when another process holds the lock, and still opens the roster without waiting', async () => {
		const { workspace, home, paths } = await workspaceAndHome()
		await AccessStore.open({ workspaceRoot: workspace, home, create: true })
		const leftover = join(paths.dir, 'access.json.0123456789ab.tmp')
		await writeFile(leftover, 'x', { mode: 0o600 })
		// A live holder: this process.
		await writeFile(paths.lock, JSON.stringify({ pid: process.pid, token: 'held' }), { mode: 0o600 })
		const started = Date.now()
		const store = await AccessStore.open({ workspaceRoot: workspace, home })
		expect(store?.data.version).toBe(2)
		// Far below the lock's wait, which would end in `access.lock_busy`.
		expect(Date.now() - started).toBeLessThan(2_000)
		expect(await readdir(paths.dir)).toContain('access.json.0123456789ab.tmp')
		await rm(paths.lock)
		await AccessStore.open({ workspaceRoot: workspace, home })
		expect(await readdir(paths.dir)).not.toContain('access.json.0123456789ab.tmp')
	})
})

describe('roster invariants on write', () => {
	it('keeps the last human manager through a roster replacement, and lets a roster without one be replaced', async () => {
		const { workspace, home, paths } = await workspaceAndHome()
		const agentsOnly = (root: string) => v2Roster(root, [v2Member('claude', 'agent', presetKeys('editor', 'agent'))])
		await writeRoster(workspace, home, v2Roster(workspace, [v2Member('deviltea', 'human', presetKeys('owner'))]))
		const before = await readFile(paths.file, 'utf8')
		await expect(writeNewRoster({ workspaceRoot: workspace, home, replace: true, file: agentsOnly })).rejects.toMatchObject({ code: 'access.last_manager', message: expect.stringContaining('deviltea is the last human holder') })
		await expect(assertReplacementKeepsManager(home, workspace, agentsOnly(workspace))).rejects.toMatchObject({ code: 'access.last_manager' })
		expect(await readFile(paths.file, 'utf8')).toBe(before)
		// A replacement with a human manager is fine, and so is replacing a roster that had none, or one the store refuses.
		await writeNewRoster({ workspaceRoot: workspace, home, replace: true, file: root => v2Roster(root, [v2Member('mei', 'human', presetKeys('owner'))]) })
		await writeRoster(workspace, home, agentsOnly(workspace))
		await writeNewRoster({ workspaceRoot: workspace, home, replace: true, file: agentsOnly })
		// A damaged roster is replaced, and the caller is told the last-manager check was skipped.
		const skipped: string[] = []
		for (const damaged of ['{ broken', JSON.stringify({ ...v2Roster(workspace, []), members: 'none' })]) {
			await writeFile(paths.file, damaged)
			await writeNewRoster({ workspaceRoot: workspace, home, replace: true, file: agentsOnly, onManagerCheckSkipped: reason => skipped.push(reason) })
			expect(JSON.parse(await readFile(paths.file, 'utf8')).members).toMatchObject([{ nickname: 'claude' }])
		}
		expect(skipped).toEqual([`${paths.file} is not valid JSON`, expect.stringContaining(`${paths.file}: The access store is invalid: members must be an array`)])
		// A replacement of a manager-less roster that is readable warns about nothing.
		await writeNewRoster({ workspaceRoot: workspace, home, replace: true, file: agentsOnly, onManagerCheckSkipped: reason => skipped.push(reason) })
		expect(skipped).toHaveLength(2)
	})

	it('refuses to replace a roster written by a newer specdesk, asking for it (owner ruling of 2026-10-11)', async () => {
		const { workspace, home, paths } = await workspaceAndHome()
		const newer = await writeRoster(workspace, home, { ...v2Roster(workspace, []), version: 3 })
		const replacement = (root: string) => v2Roster(root, [v2Member('mei', 'human', presetKeys('owner'))])
		const message = `The roster ${paths.file} is roster version 3, written by a newer specdesk; this specdesk will not replace it. Run specdesk access copy with that newer specdesk.`
		await expect(writeNewRoster({ workspaceRoot: workspace, home, replace: true, file: replacement })).rejects.toMatchObject({ code: 'access.store_invalid', message })
		await expect(assertReplacementKeepsManager(home, workspace, replacement(workspace))).rejects.toMatchObject({ code: 'access.store_invalid', message })
		expect(await readFile(paths.file, 'utf8')).toBe(newer)
	})

	it('refuses to replace a roster the store refuses, never rewriting it (Clause 01a14917-7898-72fa-a8ad-ed737e4a9eae)', async () => {
		const { workspace, home, paths } = await workspaceAndHome()
		const replacement = (root: string) => v2Roster(root, [v2Member('mei', 'human', presetKeys('owner'))])
		const skipped: string[] = []
		for (const refused of [{ ...v2Roster(workspace, []), version: 1 }, Object.fromEntries(Object.entries(v2Roster(workspace, [])).filter(([key]) => key !== 'version')), { ...v2Roster(workspace, []), sessions: [{ id: 'ses_abcdefghijkl', listener: 'lan' }] }]) {
			const text = await writeRoster(workspace, home, refused)
			await expect(writeNewRoster({ workspaceRoot: workspace, home, replace: true, file: replacement, onManagerCheckSkipped: reason => skipped.push(reason) })).rejects.toMatchObject({ code: 'access.store_invalid', message: expect.stringContaining(`The roster ${paths.file} is refused: `) })
			await expect(assertReplacementKeepsManager(home, workspace, replacement(workspace))).rejects.toMatchObject({ code: 'access.store_invalid' })
			expect(await readFile(paths.file, 'utf8')).toBe(text)
		}
		expect(skipped).toEqual([])
	})

	it('refuses any write that changes an existing member\'s kind, whatever the mutation', async () => {
		const { workspace, home, paths } = await workspaceAndHome()
		await writeRoster(workspace, home, v2Roster(workspace, [v2Member('deviltea', 'human', presetKeys('owner')), v2Member('claude', 'agent', ['workspace.read'])]))
		const store = (await AccessStore.open({ workspaceRoot: workspace, home }))!
		const before = await readFile(paths.file, 'utf8')
		// A forged write turning the Agent into a human, even with keys unchanged, is refused.
		for (const keys of [['workspace.read'], presetKeys('owner')]) {
			const forged = store.update(file => ({ file: { ...file, members: file.members.map(member => member.nickname === 'claude' ? { ...member, kind: 'human' as const, keys } : member) }, result: undefined }))
			await expect(forged).rejects.toMatchObject({ code: 'access.kind_immutable', message: expect.stringContaining('claude\'s kind is agent') })
		}
		expect(await readFile(paths.file, 'utf8')).toBe(before)
	})

	const HUMAN_KEYS = presetKeys('owner')

	it('stores a key set only with its requirements, and never a humanOnly key on an Agent', () => {
		let file = v2Roster('/work/design', [v2Member('deviltea', 'human', HUMAN_KEYS)])
		expectAccessError(() => addMember(file, { nickname: 'bot', kind: 'agent', keys: ['workspace.read', 'reviews.write', 'reviews.resolve'] }), 'access.key_human_only', /`reviews\.resolve`/u)
		expectAccessError(() => addMember(file, { nickname: 'mei', keys: ['reviews.submit', 'workspace.read'] }), 'access.key_requires', /`reviews\.submit` requires `reviews\.write`/u)
		expectAccessError(() => addMember(file, { nickname: 'mei', keys: ['views.write'] }), 'access.key_requires', /`views\.write` requires `workspace\.read`/u)
		expectAccessError(() => addMember(file, { nickname: 'mei', keys: ['Views.Write'] }), 'access.invalid_keys')
		expectAccessError(() => addMember(file, { nickname: 'mei', keys: 'views.write' }), 'access.invalid_keys')
		expectAccessError(() => addMember(file, { nickname: 'mei' }), 'access.invalid_keys')

		// Rule 01a11c09-b85c: the manager may give any valid set, even keys it does not hold.
		file = addMember(file, { nickname: 'mei', keys: ['views.write', 'workspace.read', 'views.write'] }).file
		expect(file.members[1]!.keys).toEqual(['workspace.read', 'views.write'])
		file = addMember(file, { nickname: 'bot', kind: 'agent', keys: ['workspace.read'] }).file
		expectAccessError(() => setMember(file, 'bot', { keys: ['workspace.read', 'members.manage'] }), 'access.key_human_only')
		expectAccessError(() => setMember(file, 'bot', { kind: 'human' }), 'access.kind_immutable')
		// A key outside the catalog is never newly given (owner ruling 1 of 2026-10-11).
		expectAccessError(() => setMember(file, 'mei', { keys: ['future.capability', 'workspace.read'] }), 'access.unknown_key', /`future\.capability` is not a permission key of this specdesk version/u)
		expectAccessError(() => addMember(file, { nickname: 'rui', keys: ['workspace.read', 'future.capability', 'other.thing'] }), 'access.unknown_key', /`future\.capability`, `other\.thing` are not permission keys/u)
	})

	it('keeps an unknown key a member already holds when its keys are written, but refuses a new one on every write path', async () => {
		const held = v2Member('mei', 'human', ['workspace.read', 'future.capability'])
		const file = v2Roster('/work/design', [v2Member('deviltea', 'human', presetKeys('owner')), held])
		// Keys unknown to this version that the member holds are kept, after the catalog keys.
		expect(setMember(file, 'mei', { keys: ['future.capability', 'workspace.read', 'product-kit.source.read'] }).result.keys).toEqual(['workspace.read', 'product-kit.source.read', 'future.capability'])
		expectAccessError(() => setMember(file, 'mei', { keys: ['workspace.read', 'future.capability', 'future.other'] }), 'access.unknown_key', /`future\.other`/u)

		// The store refuses a new unknown key whatever the mutation, and the service's key input too.
		const { workspace, home, paths } = await workspaceAndHome()
		await writeRoster(workspace, home, v2Roster(workspace, [v2Member('deviltea', 'human', presetKeys('owner')), { ...held, id: randomUUID() }]))
		const store = (await AccessStore.open({ workspaceRoot: workspace, home }))!
		const before = await readFile(paths.file, 'utf8')
		const forged = store.update(current => ({ file: { ...current, members: current.members.map(member => member.nickname === 'deviltea' ? { ...member, keys: [...member.keys, 'future.capability'] } : member) }, result: undefined }))
		await expect(forged).rejects.toMatchObject({ code: 'access.unknown_key' })
		const service = new AccessService({ store, leases: createLeaseManager() })
		await expect(service.addMember({ nickname: 'rui', keys: ['workspace.read', 'future.capability'] })).rejects.toMatchObject({ code: 'access.unknown_key' })
		await expect(service.setMember(store.data.members[0]!.id, { keys: [...presetKeys('owner'), 'future.capability'] })).rejects.toMatchObject({ code: 'access.unknown_key' })
		expect(await readFile(paths.file, 'utf8')).toBe(before)
		// The member that holds it keeps it through a write of its own keys.
		await service.setMember(store.data.members[1]!.id, { keys: ['workspace.read', 'product-kit.source.read', 'future.capability'] })
		expect(store.data.members[1]!.keys).toEqual(['workspace.read', 'product-kit.source.read', 'future.capability'])
	})

	it('refuses any write that leaves no human holding members.manage (Scenario 01a118a1-d128)', () => {
		const file = v2Roster('/work/design', [v2Member('deviltea', 'human', HUMAN_KEYS), v2Member('claude', 'agent', presetKeys('editor', 'agent'))])
		expectAccessError(() => setMember(file, 'deviltea', { keys: HUMAN_KEYS.filter(key => key !== 'members.manage') }), 'access.last_manager', /deviltea is the last human holder of `members\.manage`/u)
		expectAccessError(() => removeMember(file, 'deviltea'), 'access.last_manager')
		// With a second human manager, either may lose it.
		const two = addMember(file, { nickname: 'mei', keys: HUMAN_KEYS }).file
		expect(setMember(two, 'deviltea', { keys: presetKeys('viewer') }).result.keys).toEqual(presetKeys('viewer'))
		expect(removeMember(two, 'deviltea').file.members.map(member => member.nickname)).toEqual(['claude', 'mei'])
	})

	it('enforces the invariants on every store write, whatever the mutation, and leaves the roster unchanged when refused', async () => {
		const { workspace, home, paths } = await workspaceAndHome()
		await writeRoster(workspace, home, v2Roster(workspace, [v2Member('deviltea', 'human', HUMAN_KEYS), v2Member('claude', 'agent', ['workspace.read'])]))
		const store = (await AccessStore.open({ workspaceRoot: workspace, home }))!
		const before = await readFile(paths.file, 'utf8')
		const forge = (change: (member: StoredMember) => StoredMember) => store.update(file => ({ file: { ...file, members: file.members.map(change) }, result: undefined }))
		await expect(forge(member => member.nickname === 'deviltea' ? { ...member, keys: ['workspace.read'] } : member)).rejects.toMatchObject({ code: 'access.last_manager' })
		await expect(forge(member => member.nickname === 'claude' ? { ...member, keys: ['workspace.read', 'locks.force-release'] } : member)).rejects.toMatchObject({ code: 'access.store_invalid' })
		await expect(forge(member => member.nickname === 'claude' ? { ...member, keys: ['reviews.submit'] } : member)).rejects.toMatchObject({ code: 'access.key_requires' })
		expect(await readFile(paths.file, 'utf8')).toBe(before)
	})
})

describe('a roster file edited by hand never grants more than the rules allow', () => {
	it('refuses an Agent holding humanOnly keys at load, naming the member and the keys', async () => {
		const { workspace, home } = await workspaceAndHome()
		await writeRoster(workspace, home, v2Roster(workspace, [v2Member('deviltea', 'human', presetKeys('owner')), v2Member('claude', 'agent', presetKeys('owner'))]))
		const opened = AccessStore.open({ workspaceRoot: workspace, home })
		await expect(opened).rejects.toMatchObject({ code: 'access.store_invalid' })
		await expect(AccessStore.open({ workspaceRoot: workspace, home })).rejects.toThrow(/Agent member "claude" holds the humanOnly keys reviews\.resolve, decisions\.decide, locks\.force-release, presets\.manage, members\.manage/u)
	})

	it('refuses malformed key lists at load: not key names, repeated keys, a missing list, or a version 2 member carrying only a role', async () => {
		const { workspace, home } = await workspaceAndHome()
		const human = v2Member('deviltea', 'human', presetKeys('owner'))
		for (const member of [
			{ ...human, keys: ['workspace.read', 'Members.Manage'] },
			{ ...human, keys: ['workspace.read', 7] },
			{ ...human, keys: ['workspace.read', 'workspace.read'] },
			{ ...human, keys: 'members.manage' },
			{ id: human.id, nickname: human.nickname, kind: 'human', role: 'owner', createdAt: human.createdAt },
		]) {
			await writeRoster(workspace, home, { ...v2Roster(workspace, []), members: [member] })
			await expect(AccessStore.open({ workspaceRoot: workspace, home })).rejects.toMatchObject({ code: 'access.store_invalid' })
		}
		expectAccessError(() => validateAccessFile({ ...v2Roster(workspace, []), members: [human, { ...human, nickname: 'other' }] }), 'access.store_invalid', /member id is duplicated/u)
	})

	it('keeps keys unknown to this version, which grant nothing and make the member Custom', async () => {
		const { workspace, home, paths } = await workspaceAndHome()
		const mei = v2Member('mei', 'human', [...presetKeys('viewer'), 'future.capability'])
		await writeRoster(workspace, home, v2Roster(workspace, [v2Member('deviltea', 'human', presetKeys('owner')), mei]))
		const store = (await AccessStore.open({ workspaceRoot: workspace, home }))!
		const principal = memberPrincipal(store.data.members[1]!, 'session', 'aaaaaaaaaa')
		expect(principal.keys).toEqual(presetKeys('viewer'))
		expect(memberLabel(store.data.members[1]!)).toEqual({ custom: true })
		// An unrelated write keeps the unknown key.
		await store.update(file => addMember(file, { nickname: 'li', keys: presetKeys('viewer') }))
		expect(JSON.parse(await readFile(paths.file, 'utf8')).members[1].keys).toEqual([...presetKeys('viewer'), 'future.capability'])
	})

	it('lets a key set lacking a requirement grant only the keys it lists, until it is rewritten', async () => {
		const { workspace, home } = await workspaceAndHome()
		await writeRoster(workspace, home, v2Roster(workspace, [v2Member('deviltea', 'human', presetKeys('owner')), v2Member('claude', 'agent', ['views.write'])]))
		const store = (await AccessStore.open({ workspaceRoot: workspace, home }))!
		const claude = memberPrincipal(store.data.members[1]!, 'token', 'aaaaaaaaaa')
		expect(claude.keys).toEqual(['views.write'])
		expect(authorizeOperation(claude, 'createView')).toBeUndefined()
		expect(authorizeOperation(claude, 'readPointResource')).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['workspace.read'] })
		// Other writes leave the incoherent set as written; writing that member's keys must make them whole.
		await store.update(file => addMember(file, { nickname: 'mei', keys: presetKeys('viewer') }))
		expect(store.data.members[1]!.keys).toEqual(['views.write'])
		await expect(store.update(file => setMember(file, 'claude', { keys: ['views.write'] }))).rejects.toMatchObject({ code: 'access.key_requires' })
	})

	it('loads a roster with no human manager, grants nobody more than its keys, and says how to link a platform account as its manager (Scenario 01a118a1-d172, P0-05)', async () => {
		const { workspace, home } = await workspaceAndHome()
		// Agents only, plus a human without `members.manage`.
		await writeRoster(workspace, home, v2Roster(workspace, [v2Member('claude', 'agent', presetKeys('editor', 'agent')), v2Member('mei', 'human', presetKeys('editor'))]))
		const store = (await AccessStore.open({ workspaceRoot: workspace, home }))!
		expect(effectiveKeys(memberPrincipal(store.data.members[1]!, 'session', 'aaaaaaaaaa'))).not.toContain('members.manage')
		// Writes that do not concern a manager are not refused: there was none to lose.
		await store.update(file => addMember(file, { nickname: 'rui', keys: presetKeys('reviewer') }))

		// P0-05：不再自動建立管理者和登入連結；平台帳號由 CLI 建立（D117），名冊管理者連結它。
		const service = new AccessService({ store, leases: createLeaseManager() })
		const notice = (await service.startupNotice())?.join('\n')
		expect(notice).toContain('specdesk account create <username> --admin')
		expect(notice).toContain(`specdesk member add <nick> --account <username> --all-keys --workspace ${store.data.workspaceRoot}`)
		expect(notice).not.toMatch(/\/login#|specdesk_i_/u)
		expect(store.data.members.map(member => member.nickname)).toEqual(['claude', 'mei', 'rui'])
		// A human manager who is not linked yet is named in the hint.
		await store.update(file => addMember(file, { nickname: 'lead', keys: [...PERMISSION_KEYS] }))
		expect((await service.startupNotice())?.join('\n')).toContain('specdesk member set lead --account <username>')
		// Once a linked human holds members.manage, starts print nothing.
		await store.update(file => setMember(file, 'lead', { accountId: '01a21046-ed97-75e2-a862-f9f1c9c3337f' }))
		expect(await service.startupNotice()).toBeUndefined()
	})
})

describe('a roster that still holds a key Discussion #491 P1 removed (Rule 01a11c09-b7ec-786f-9723-eda32404d421)', () => {
	const REMOVED = ['history.read', 'history.restore', 'checkpoints.create', 'checkpoints.delete']

	it('keeps the removed keys as unknown keys that grant nothing and are never offered', () => {
		for (const key of REMOVED) expect((PERMISSION_KEYS as readonly string[]).includes(key), key).toBe(false)
		const held = v2Member('mei', 'human', ['workspace.read', 'reviews.write', ...REMOVED])
		const principal = memberPrincipal(held, 'session', 'aaaaaaaaaa')
		// Only the catalog keys take effect; the removed ones grant nothing.
		expect(principal.keys).toEqual(['workspace.read', 'reviews.write'])
		expect(effectiveKeys(principal)).toEqual(['workspace.read', 'reviews.write'])
		for (const key of REMOVED) expect(BUILT_IN_ACCESS_PRESETS.some(preset => (preset.keys as readonly string[]).includes(key)), key).toBe(false)
		// Held beside the Viewer keys they do not make a Viewer, and an Agent never gets a removed humanOnly key either.
		expect(memberPrincipal(v2Member('viewer', 'human', [...presetKeys('viewer'), ...REMOVED]), 'session', 'aaaaaaaaaa').label).toEqual({ custom: true })
		expect(memberPrincipal(v2Member('bot', 'agent', ['workspace.read', ...REMOVED]), 'token', 'aaaaaaaaaa').keys).toEqual(['workspace.read'])
	})

	it('keeps them through a write of the member\'s own keys, and refuses to grant one to anyone who does not hold it', () => {
		const held = v2Member('mei', 'human', ['workspace.read', ...REMOVED])
		const file = v2Roster('/work/design', [v2Member('deviltea', 'human', presetKeys('owner')), held])
		expect(setMember(file, 'mei', { keys: ['reviews.write', 'workspace.read', 'history.read'] }).result.keys).toEqual(['workspace.read', 'reviews.write', 'history.read'])
		expectAccessError(() => setMember(file, 'deviltea', { keys: [...presetKeys('owner'), 'history.read'] }), 'access.unknown_key', /`history\.read`/u)
		expectAccessError(() => addMember(file, { nickname: 'rui', keys: ['workspace.read', 'checkpoints.create'] }), 'access.unknown_key', /`checkpoints\.create`/u)
	})
})

describe('principals from stored keys', () => {
	it('never gives a live Agent principal a humanOnly key, even from stored keys that list them', () => {
		// Built by hand: the store refuses such a member at load, and the principal refuses it again.
		const agent = v2Member('claude', 'agent', presetKeys('owner'))
		for (const credential of ['token', 'session'] as const) {
			const principal = memberPrincipal(agent, credential, 'aaaaaaaaaa')
			expect(principal.keys).toEqual(withoutHumanOnly(presetKeys('owner')))
			for (const key of HUMAN_ONLY_PERMISSION_KEYS) expect(effectiveKeys(principal)).not.toContain(key)
			expect(authorizeOperation(principal, 'administerAccess')).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['members.manage'] })
			expect(authorizeOperation(principal, 'forceReleaseLease')).toMatchObject({ code: 'auth.scope_denied', requiredKeys: ['locks.force-release'] })
			// Labeled from the stored keys, which no preset matches once its humanOnly keys are ignored.
			expect(principal.label).toEqual({ custom: true })
		}
	})

	it('resolves exactly the stored catalog keys for a human member, labeled from them', () => {
		const mei = v2Member('mei', 'human', ['workspace.read', 'reviews.write', 'locks.force-release'])
		const principal = memberPrincipal(mei, 'session', 'aaaaaaaaaa')
		expect(principal.keys).toEqual(['workspace.read', 'reviews.write', 'locks.force-release'])
		expect(principal.label).toEqual({ custom: true })
		expect(memberPrincipal(v2Member('lead', 'human', presetKeys('owner')), 'session', 'aaaaaaaaaa').label).toEqual({ preset: { id: 'owner', name: 'Owner' } })
	})
})

describe('labels from the built-in presets (below schemaVersion 6)', () => {
	it('labels a human member by the preset whose keys equal its keys, otherwise Custom', () => {
		for (const preset of BUILT_IN_ACCESS_PRESETS)
			expect(memberLabel({ kind: 'human', keys: [...preset.keys].reverse() })).toEqual({ preset: { id: preset.id, name: preset.name } })
		expect(memberLabel({ kind: 'human', keys: presetKeys('editor').filter(key => key !== 'handoff.export') })).toEqual({ custom: true })
		expect(memberLabel({ kind: 'human', keys: [...presetKeys('reviewer'), 'views.write'] })).toEqual({ custom: true })
		// A human holding an Agent-style Editor set (no `reviews.resolve`) is not an Editor.
		expect(memberLabel({ kind: 'human', keys: withoutHumanOnly(presetKeys('editor')) })).toEqual({ custom: true })
		expect(memberLabel({ kind: 'human', keys: [] })).toEqual({ custom: true })
	})

	it('labels an Agent holding the Editor keys it can hold as Editor, preferring the preset with the fewest humanOnly keys (Scenario 01a11c09-d61f)', () => {
		// Editor and Owner without their humanOnly keys are the same set; Editor has fewer humanOnly keys.
		expect(memberLabel({ kind: 'agent', keys: presetKeys('editor').filter(key => key !== 'reviews.resolve') })).toEqual({ preset: { id: 'editor', name: 'Editor' } })
		expect(memberLabel({ kind: 'agent', keys: presetKeys('reviewer').filter(key => key !== 'reviews.resolve') })).toEqual({ preset: { id: 'reviewer', name: 'Reviewer' } })
		expect(memberLabel({ kind: 'agent', keys: presetKeys('viewer') })).toEqual({ preset: { id: 'viewer', name: 'Viewer' } })
		expect(memberLabel({ kind: 'agent', keys: ['workspace.read'] })).toEqual({ custom: true })
		// The earliest preset wins a tie on humanOnly keys; a preset holding an unknown key labels nobody.
		const presets = [
			{ id: 'a', name: 'A', keys: ['workspace.read', 'future.capability'] },
			{ id: 'b', name: 'B', keys: ['workspace.read', 'reviews.write', 'reviews.resolve'] },
			{ id: 'c', name: 'C', keys: ['workspace.read', 'reviews.write', 'locks.force-release', 'product-kit.source.read'] },
			{ id: 'd', name: 'D', keys: ['workspace.read', 'reviews.write', 'members.manage'] },
		]
		expect(memberLabel({ kind: 'agent', keys: ['workspace.read', 'reviews.write'] }, presets)).toEqual({ preset: { id: 'b', name: 'B' } })
		expect(memberLabel({ kind: 'human', keys: ['workspace.read', 'future.capability'] }, presets)).toEqual({ custom: true })
	})

	it('computes labels from the keys alone, so a member holding a built-in preset\'s keys is labeled by that preset', () => {
		const members = [
			v2Member('a', 'human', presetKeys('viewer')),
			v2Member('b', 'human', presetKeys('reviewer')),
			v2Member('c', 'agent', presetKeys('editor', 'agent')),
			v2Member('d', 'human', presetKeys('owner')),
		]
		expect(members.map(member => memberLabel(member))).toEqual(['viewer', 'reviewer', 'editor', 'owner'].map(id => ({ preset: { id, name: id[0]!.toUpperCase() + id.slice(1) } })))
	})
})
