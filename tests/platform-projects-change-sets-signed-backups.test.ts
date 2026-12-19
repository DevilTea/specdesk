import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import { ChangeSetStore } from '../src/platform/change-sets/store'
import { signBackupMessage } from '../src/platform/change-sets/signature'
import { parseBackupMessage } from '../src/platform/change-sets/trailers'
import type { PlatformDatabase } from '../src/platform/database/connection'
import { ProjectService, type ProjectActor } from '../src/platform/projects/service'
import { SecretKeyring, type BackupSigner } from '../src/platform/secret-key'
import { TEST_DATABASE_KINDS } from './support/database'
import { git } from './support/git'
import { TEST_NOTE_PATH, testNoteTitle } from './support/test-resource'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { settingsMarked } from './support/workspace-layout'
import { WORKSPACE, NOTE, CLI, eventually, noteTitleAt, pushToRemote, ASSET_ID, ASSET_PNG, ASSET_PNG2, ASSET_FILES, writeAssetFiles, editJson, remoteRefs, type Harness, useChangeSetsSuite } from './support/change-sets-suite'

// 簽章備份的辨認（D209、D210、D224）、重播和偽造的備份、金鑰輪替、衝突 ref、寫入序號的延續、標題和 Asset。

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

describe.each(TEST_DATABASE_KINDS)('change sets on %s', { timeout: HEAVY_SERVER_SUITE_TIMEOUT_MS }, (kind) => {
	const { state, account, refusal, harness, member, writeMarker, manifestAt, reopen, backedUp, quietly, remoteCommitTree, isAncestorIn, auditOf } = useChangeSetsSuite(kind)
	let database: PlatformDatabase
	let projects: ProjectService
	let store: ChangeSetStore
	let base: string
	let keyring: SecretKeyring
	beforeAll(() => {
		({ database, projects, store, base, keyring } = state())
	})

	/** 有 push 權限的人在遠端接一個改過內容、抄了 trailer（包括舊的簽章）的 commit，fast-forward 推上去。 */
	function forgeDescendant(h: Harness, id: string, of: string, locale: string, rewrite: (message: string) => string = message => message): string {
		const work = h.remote.workTree
		const file = join(base, `msg-${randomBytes(4).toString('hex')}`)
		// 寫入序號比資料庫記的大，擋下它的只能是簽章（D210）。
		const bumped = git(h.remote.path, 'show', '-s', '--format=%B', of).replace(/^Specdesk-Sequence: (\d+)$/mu, (_, n: string) => `Specdesk-Sequence: ${Number(n) + 5}`)
		writeFileSync(file, rewrite(bumped))
		git(work, 'fetch', '-q', 'origin', `refs/specdesk/change-sets/${id}`)
		git(work, 'checkout', '-q', '--detach', of)
		editJson(join(work, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, settingsMarked(locale)) })
		git(work, 'add', '-A')
		git(work, 'commit', '-q', '-F', file)
		const forged = git(work, 'rev-parse', 'HEAD').trim()
		git(work, 'push', '-q', 'origin', `HEAD:refs/specdesk/change-sets/${id}`)
		git(work, 'checkout', '-q', 'main')
		return forged
	}

	/**
	 * 用服務的金鑰在遠端簽一個備份（服務推過、但本機和資料庫都不知道）：預設是 `of` 的後代、寫入序號加一；`detached`
	 * 時 parent 只有 `of` 的 head（不接在備份鏈上），強制換掉遠端的 ref。
	 */
	function pushSignedDescendant(h: Harness, id: string, of: string, signer: BackupSigner = keyring.changeSetBackups, options: Readonly<{ sequenceDelta?: number; detached?: boolean; project?: string }> = {}): string {
		const delta = options.sequenceDelta ?? 1
		const message = git(h.remote.path, 'show', '-s', '--format=%B', of).split('\n').filter(line => !line.startsWith('Specdesk-Signature:')).map(line => line.replace(/^Specdesk-Sequence: (\d+)$/u, (_, n: string) => `Specdesk-Sequence: ${Number(n) + delta}`)).join('\n').replace(/\n+$/u, '\n')
		const tree = git(h.remote.path, 'rev-parse', `${of}^{tree}`).trim()
		const parents = options.detached ? [git(h.remote.path, 'rev-parse', `${of}^1`).trim()] : [git(h.remote.path, 'rev-parse', `${of}^1`).trim(), of]
		const commit = git(h.remote.path, 'commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', signBackupMessage({ signer, project: options.project ?? h.slug }, message, tree, parents)).trim()
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${id}`, commit)
		return commit
	}

	it('treats a replayed older or same-sequence own signed backup as foreign when backing up, without rewinding (23 §3.7, D182, D210)', async () => {
		const h = await harness()
		const replayed = await h.service.open(h.projectId, { title: 'replay older' }, h.admin)
		const same = await h.service.open(h.projectId, { title: 'replay same sequence' }, h.admin)
		await writeMarker(h, replayed.id, 'zh-TW')
		const older = await backedUp(h, replayed.id)
		expect(parseBackupMessage(git(h.remote.path, 'show', '-s', '--format=%B', older))?.sequence).toBe(1)
		await writeMarker(h, replayed.id, 'ja-JP')
		const current = await backedUp(h, replayed.id)
		await eventually(async () => (await store.get(h.projectId, replayed.id))?.backupCommit === current, 'the newer backup to be recorded')
		await writeMarker(h, same.id, 'ko-KR')
		const sameOurs = await backedUp(h, same.id)
		await eventually(async () => (await store.get(h.projectId, same.id))?.backupCommit === sameOurs, 'the backup to be recorded')
		// 自己簽過的舊備份（寫入序號 1 < 2），不接在目前的備份鏈上；另一個是同樣寫入序號、不同的 commit。
		const replay = pushSignedDescendant(h, replayed.id, older, keyring.changeSetBackups, { sequenceDelta: 0, detached: true })
		const twin = pushSignedDescendant(h, same.id, sameOurs, keyring.changeSetBackups, { sequenceDelta: 0, detached: true })
		await quietly(async () => {
			await h.service.rename(h.projectId, replayed.id, 'replay older renamed', h.admin)
			await h.service.rename(h.projectId, same.id, 'replay same sequence renamed', h.admin)
			await eventually(async () => (await store.get(h.projectId, replayed.id))?.backupDivergedAt !== null && (await store.get(h.projectId, same.id))?.backupDivergedAt !== null, 'the divergences')
		})
		expect((await store.get(h.projectId, replayed.id))?.backupDivergedCommit).toBe(replay)
		expect((await store.get(h.projectId, same.id))?.backupDivergedCommit).toBe(twin)
		expect(manifestAt(h.layout.clone, (await h.service.get(h.projectId, replayed.id, h.admin)).headCommit)).toMatchObject(settingsMarked('ja-JP'))
		expect(await auditOf(h.projectId, 'change_set.local_stale')).toEqual([])
	}, 60_000)

	it('treats a replayed older own signed backup as foreign after the data directory is lost, without rewinding to it (23 §3.7, D182, D210)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'replay rebuild' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const older = await backedUp(h, opened.id)
		await writeMarker(h, opened.id, 'ja-JP')
		const current = await backedUp(h, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === current, 'the newer backup to be recorded')
		await h.close()
		// 有 push 權限的人把服務自己推過的舊備份強制推回去。
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, older)
		await rm(h.layout.root, { recursive: true, force: true })
		const h2 = await reopen(h)
		await quietly(async () => { await h2.fetcher.fetchNow(h2.projectId) })
		const after = await h2.service.get(h2.projectId, opened.id, h2.admin)
		expect(after.backup.divergedCommit).toBe(older)
		expect(after.contentLostAt).not.toBeNull()
		expect(manifestAt(h.layout.clone, after.headCommit)).not.toMatchObject(settingsMarked('zh-TW'))
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBe(older)
	}, 60_000)

	it('treats a forged fast-forward descendant with copied trailers as foreign when backing up, instead of adopting it (D210)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'forged live' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const ours = await backedUp(h, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === ours, 'the backup to be recorded')
		expect(git(h.remote.path, 'show', '-s', '--format=%B', ours).trim().split('\n').at(-1)).toMatch(/^Specdesk-Signature: v1\.[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/u)
		const forged = forgeDescendant(h, opened.id, ours, 'fr-FR')
		await quietly(async () => {
			await h.service.rename(h.projectId, opened.id, 'forged live renamed', h.admin)
			await eventually(async () => (await store.get(h.projectId, opened.id))?.backupDivergedAt !== null, 'the divergence')
		})
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(after.backup.divergedCommit).toBe(forged)
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(settingsMarked('zh-TW'))
		expect(await auditOf(h.projectId, 'change_set.local_stale')).toEqual([])
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBe(forged)
	}, 60_000)

	it('treats a forged descendant as foreign when rebuilding after the data directory is lost (D210)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'forged rebuild' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const ours = await backedUp(h, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === ours, 'the backup to be recorded')
		const forged = forgeDescendant(h, opened.id, ours, 'fr-FR')
		await h.close()
		await rm(h.layout.root, { recursive: true, force: true })
		const h2 = await reopen(h)
		await quietly(async () => { await h2.fetcher.fetchNow(h2.projectId) })
		const after = await h2.service.get(h2.projectId, opened.id, h2.admin)
		expect(after.available).toBe(true)
		expect(after.backup.divergedCommit).toBe(forged)
		expect(manifestAt(h.layout.clone, after.headCommit)).not.toMatchObject(settingsMarked('fr-FR'))
	}, 60_000)

	it('treats a descendant with broken trailers or another change set\'s ID as foreign (D209, D210)', async () => {
		const h = await harness()
		const broken = await h.service.open(h.projectId, { title: 'no trailers' }, h.admin)
		const other = await h.service.open(h.projectId, { title: 'other id' }, h.admin)
		const third = await h.service.open(h.projectId, { title: 'signed for another id' }, h.admin)
		await writeMarker(h, third.id, 'ko-KR')
		const thirdOurs = await backedUp(h, third.id)
		await writeMarker(h, broken.id, 'zh-TW')
		await writeMarker(h, other.id, 'zh-TW')
		const brokenOurs = await backedUp(h, broken.id)
		const otherOurs = await backedUp(h, other.id)
		await eventually(async () => (await store.get(h.projectId, broken.id))?.backupCommit === brokenOurs && (await store.get(h.projectId, other.id))?.backupCommit === otherOurs, 'the backups to be recorded')
		const bad = git(h.remote.path, 'commit-tree', `${brokenOurs}^{tree}`, '-p', brokenOurs, '-m', 'no trailers').trim()
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${broken.id}`, bad)
		const renamed = forgeDescendant(h, other.id, otherOurs, 'zh-TW', message => message.replaceAll(other.id, broken.id))
		// 服務自己簽過、但是另一個變更集的備份：簽章驗得過，ID 不同，也是外來的。
		// 寫入序號也比 third 記的大，擋下它的只能是 ID 的檢查。
		const otherSigned = pushSignedDescendant(h, third.id, otherOurs, keyring.changeSetBackups, { sequenceDelta: 5, detached: true })
		await quietly(async () => {
			await h.service.rename(h.projectId, broken.id, 'no trailers renamed', h.admin)
			await h.service.rename(h.projectId, other.id, 'other id renamed', h.admin)
			await h.service.rename(h.projectId, third.id, 'signed for another id renamed', h.admin)
			await eventually(async () => (await store.get(h.projectId, broken.id))?.backupDivergedAt !== null && (await store.get(h.projectId, other.id))?.backupDivergedAt !== null && (await store.get(h.projectId, third.id))?.backupDivergedAt !== null, 'the divergences')
		})
		expect((await store.get(h.projectId, broken.id))?.backupDivergedCommit).toBe(bad)
		expect((await store.get(h.projectId, other.id))?.backupDivergedCommit).toBe(renamed)
		expect((await store.get(h.projectId, third.id))?.backupDivergedCommit).toBe(otherSigned)
		expect(thirdOurs).not.toBe(otherSigned)
		expect(await auditOf(h.projectId, 'change_set.local_stale')).toEqual([])
	}, 60_000)

	it('does not adopt a newer backup the service signed for another project slug (D224)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'signed for another project' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const ours = await backedUp(h, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === ours, 'the backup to be recorded')
		// 同一把平台金鑰、同一個變更集 ID、寫入序號也比較新，只有 slug 不同：擋下它的只能是簽章綁定的專案（D224）。
		const foreign = pushSignedDescendant(h, opened.id, ours, keyring.changeSetBackups, { sequenceDelta: 5, detached: true, project: `${h.slug}-other` })
		await quietly(async () => {
			await h.service.rename(h.projectId, opened.id, 'signed for another project renamed', h.admin)
			await eventually(async () => (await store.get(h.projectId, opened.id))?.backupDivergedAt !== null, 'the divergence')
		})
		expect((await store.get(h.projectId, opened.id))?.backupDivergedCommit).toBe(foreign)
		expect(await auditOf(h.projectId, 'change_set.local_stale')).toEqual([])
	}, 60_000)

	it('adopts a newer own backup signed by a previous key, and not one signed by an unknown key (D210, D187)', async () => {
		for (const rotation of ['previous', 'unknown'] as const) {
			const first = randomBytes(32)
			const signedBy = SecretKeyring.fromKeys(first)
			const h = await harness({ service: { backupSigner: () => signedBy.changeSetBackups } })
			const opened = await h.service.open(h.projectId, { title: `rotation ${rotation}` }, h.admin)
			await writeMarker(h, opened.id, 'zh-TW')
			await backedUp(h, opened.id)
			const old = (await database.db.selectFrom('change_sets').selectAll().where('id', '=', opened.id).executeTakeFirst())!
			await writeMarker(h, opened.id, 'ja-JP')
			const newer = await backedUp(h, opened.id)
			await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === newer, 'the newer backup to be recorded')
			await h.close()
			await database.db.updateTable('change_sets').set({ head_commit: old.head_commit, base_commit: old.base_commit, write_sequence: old.write_sequence, backup_commit: old.backup_commit, backup_sequence: old.backup_sequence, backup_pending_commit: old.backup_pending_commit, backup_pending_sequence: old.backup_pending_sequence, backup_digest: old.backup_digest }).where('id', '=', opened.id).execute()
			await rm(h.layout.root, { recursive: true, force: true })
			const verifier = rotation === 'previous' ? SecretKeyring.fromKeys(randomBytes(32), [first]) : SecretKeyring.fromKeys(randomBytes(32))
			const h2 = await reopen(h, { backupSigner: () => verifier.changeSetBackups })
			await quietly(async () => { await h2.fetcher.fetchNow(h2.projectId) })
			const after = await h2.service.get(h2.projectId, opened.id, h2.admin)
			if (rotation === 'previous') {
				expect(after.backup.divergedAt).toBeNull()
				expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(settingsMarked('ja-JP'))
			}
			else {
				expect(after.backup.divergedCommit).toBe(newer)
				expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(settingsMarked('zh-TW'))
			}
		}
	}, 90_000)

	it('still lets a person restore a backup that the new platform key cannot verify (D184, D210)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'other platform' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await h.close()
		await database.db.deleteFrom('change_set_authors').where('change_set_id', '=', opened.id).execute()
		await database.db.deleteFrom('change_sets').where('id', '=', opened.id).execute()
		await rm(h.layout.root, { recursive: true, force: true })
		const stranger = SecretKeyring.fromKeys(randomBytes(32))
		const h2 = await reopen(h, { backupSigner: () => stranger.changeSetBackups })
		await quietly(async () => { await h2.fetcher.fetchNow(h2.projectId) })
		const restored = await h2.service.restoreBackup(h2.projectId, opened.id, h2.admin)
		expect(manifestAt(h.layout.clone, restored.headCommit)).toMatchObject(settingsMarked('zh-TW'))
	}, 60_000)

	it('keeps an orphan\'s unresolved conflict refs reachable when moving its Git data aside, and records them (23 §6)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'orphan conflict' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		await writeMarker(h, opened.id, 'ja-JP')
		pushToRemote(h.remote, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, settingsMarked('de-DE')) }))
		await h.fetcher.fetchNow(h.projectId)
		const ours = git(h.clone, 'rev-parse', `refs/specdesk/conflicts/${opened.id}/1/ours`).trim()
		await database.db.deleteFrom('change_set_conflicts').where('change_set_id', '=', opened.id).execute()
		await database.db.deleteFrom('change_set_authors').where('change_set_id', '=', opened.id).execute()
		await database.db.deleteFrom('change_sets').where('id', '=', opened.id).execute()
		await h.close()
		const h2 = await reopen(h)
		await quietly(async () => { await h2.fetcher.fetchNow(h2.projectId) })
		const containing = git(h.clone, 'for-each-ref', '--contains', ours, '--format=%(refname)').trim().split('\n')
		const keptOurs = containing.find(ref => /^refs\/specdesk\/orphans\/[^/]+\/\d+-[0-9a-f]{6}\/conflicts\/1\/ours$/u.test(ref))
		expect(keptOurs).toBeDefined()
		expect(manifestAt(h.clone, keptOurs!)).toMatchObject(settingsMarked('ja-JP'))
		const kept = (await auditOf(h.projectId, 'change_set.worktree_kept'))[0]
		expect(kept?.details?.keptRefs).toEqual(expect.arrayContaining([keptOurs, expect.stringMatching(/\/head$/u), expect.stringMatching(/\/base$/u), expect.stringMatching(/\/backup$/u)]))
		expect(git(h.clone, 'for-each-ref', `refs/specdesk/conflicts/${opened.id}/`)).toBe('')
	}, 60_000)

	it('keeps the local unresolved conflict refs when adopting a newer own backup, instead of overwriting them by number (23 §6)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'conflict collide' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const signed = await backedUp(h, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === signed, 'the backup to be recorded')
		// 本機在同步時有了衝突（我方的版本在 conflicts/<id>/1/ours），但還沒備份。
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		const local = await writeMarker(h, opened.id, 'ko-KR')
		pushToRemote(h.remote, workTree => editJson(join(workTree, '.specdesk', 'workspace.json'), (value) => { Object.assign(value, settingsMarked('de-DE')) }))
		await h.fetcher.fetchNow(h.projectId)
		const oursLocal = git(h.clone, 'rev-parse', `refs/specdesk/conflicts/${opened.id}/1/ours`).trim()
		expect(oursLocal).toBe(local.changeSet.headCommit)
		// 遠端有服務自己簽過、比較新的備份：本機的資料搬到旁邊，照那個備份重建。
		const newer = pushSignedDescendant(h, opened.id, signed)
		await database.db.updateTable('project_repositories').set({ change_set_backups: 1 }).where('project_id', '=', h.projectId).execute()
		await quietly(async () => {
			await h.service.rename(h.projectId, opened.id, 'conflict collide renamed', h.admin)
			await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === newer || (await auditOf(h.projectId, 'change_set.content_lost')).length > 0, 'the adoption', 15_000)
		})
		const containing = git(h.clone, 'for-each-ref', '--contains', oursLocal, '--format=%(refname)').trim().split('\n')
		expect(containing.some(ref => /^refs\/specdesk\/stale\/[^/]+\/\d+-[0-9a-f]{6}\/conflicts\/1\/ours$/u.test(ref))).toBe(true)
		const stale = (await auditOf(h.projectId, 'change_set.local_stale'))[0]
		expect(stale?.details?.keptRefs).toEqual(expect.arrayContaining([expect.stringMatching(/\/conflicts\/1\/ours$/u)]))
	}, 60_000)

	it('does not adopt a kept worktree\'s uncommitted change when the known writer may no longer write it (23 §5.5)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'salvage permission' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		const pm = await member(h.projectId, ['pm'])
		await h.registry.unload(h.projectId)
		const worktree = join(h.layout.worktrees, opened.id)
		await database.db.updateTable('change_sets').set({ pending_writer: JSON.stringify({ accountId: pm.accountId, via: '', displayName: 'pm', inserted: [] }) }).where('id', '=', opened.id).execute()
		editJson(join(worktree, ...NOTE), (value) => { value.title = 'pm cannot write this' })
		git(h.clone, 'config', '--unset', 'remote.origin.url')
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(noteTitleAt(h.layout.clone, after.headCommit)).not.toBe('pm cannot write this')
		expect(testNoteTitle(readFileSync(join(h.layout.root, after.salvagedPath!, ...NOTE), 'utf8'))).toBe('pm cannot write this')
		expect((await auditOf(h.projectId, 'change_set.recovered')).filter(item => item.details?.discarded === true).map(item => item.details)).toEqual([expect.objectContaining({ reason: 'permission', paths: [TEST_NOTE_PATH] })])
	}, 60_000)

	it('does not set local data aside for a newer own backup once an archive took the write gate (29 §8, D210)', async () => {
		let archiving: Promise<unknown> | undefined
		let armed = false
		const admin = { current: undefined as Extract<ProjectActor, { kind: 'account' }> | undefined }
		const holder: { projectId?: string } = {}
		const hooked: BackupSigner = {
			sign: message => keyring.changeSetBackups.sign(message),
			verify: (message, signature) => {
				// 推備份發現遠端有比較新的、自己的備份時（還在寫入閘門裡）：封存排進獨占區段，搶在搬開本機資料之前。
				if (armed && !archiving) archiving = h.writeGate.exclusive(holder.projectId!, () => projects.archive(holder.projectId!, admin.current!, { unarchivedThreads: [], archiveMergeError: null }))
				return keyring.changeSetBackups.verify(message, signature)
			},
		}
		const h = await harness({ service: { backupSigner: () => hooked } })
		holder.projectId = h.projectId
		admin.current = await member(h.projectId, ['project-admin'])
		const opened = await h.service.open(h.projectId, { title: 'archive adopt' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const signed = await backedUp(h, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === signed, 'the backup to be recorded')
		pushSignedDescendant(h, opened.id, signed)
		armed = true
		await quietly(async () => {
			await h.service.rename(h.projectId, opened.id, 'archive adopt renamed', h.admin)
			await eventually(() => archiving !== undefined, 'the archive to start')
			await archiving
			await new Promise(resolve => setTimeout(resolve, 300))
		})
		expect(await auditOf(h.projectId, 'change_set.local_stale')).toEqual([])
		expect(git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${opened.id}`).trim()).toBe((await store.get(h.projectId, opened.id))?.headCommit)
	}, 60_000)

	it('refuses to back up again when backups are turned off (review N1)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'backups off' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, remoteCommitTree(h, 'foreign'))
		await quietly(async () => {
			await writeMarker(h, opened.id, 'ja-JP')
			await eventually(async () => (await store.get(h.projectId, opened.id))?.backupDivergedAt !== null, 'the divergence')
		})
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		expect(await refusal(h.service.rebackup(h.projectId, opened.id, h.admin))).toMatchObject({ code: 'change_set.backups_disabled' })
		await database.db.updateTable('project_repositories').set({ change_set_backups: 1, backup_ref_kind: null }).where('project_id', '=', h.projectId).execute()
		// rebackup 自己的檢查（不是之後 `backupRefOf` 的錯誤）。
		const unknownKind = await refusal(h.service.rebackup(h.projectId, opened.id, h.admin))
		expect(unknownKind).toMatchObject({ code: 'change_set.backups_disabled' })
		expect(unknownKind.message).toMatch(/G0 has not chosen/u)
	})

	// ---- 最後一輪 review（寫入序號的連續性、行分隔字元、備份鏈不見、留下的 ref、搬開失敗的紀錄）----

	async function forgetChangeSet(id: string): Promise<void> {
		await database.db.deleteFrom('change_set_conflicts').where('change_set_id', '=', id).execute()
		await database.db.deleteFrom('change_set_authors').where('change_set_id', '=', id).execute()
		await database.db.deleteFrom('change_sets').where('id', '=', id).execute()
	}

	it('continues the write sequence from a restored backup, so an older own backup pushed back later is foreign after the data directory is lost (23 §3.7, D182, D210)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'sequence after restore' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const older = await backedUp(h, opened.id)
		await writeMarker(h, opened.id, 'ja-JP')
		await backedUp(h, opened.id)
		await h.close()
		await forgetChangeSet(opened.id)
		await rm(h.layout.root, { recursive: true, force: true })
		const h2 = await reopen(h)
		await quietly(async () => { await h2.fetcher.fetchNow(h2.projectId) })
		const restored = await h2.service.restoreBackup(h2.projectId, opened.id, h2.admin)
		expect(restored.writeSequence).toBe(3)
		expect((await store.get(h.projectId, opened.id))?.backupSequence).toBe(2)
		await backedUp(h2, opened.id)
		await h2.close()
		// 早先自己簽過的備份（寫入序號 1）被強制推回去，資料目錄又遺失。
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, older)
		await rm(h.layout.root, { recursive: true, force: true })
		const h3 = await reopen(h)
		await quietly(async () => { await h3.fetcher.fetchNow(h3.projectId) })
		const after = await h3.service.get(h3.projectId, opened.id, h3.admin)
		expect(after.backup.divergedCommit).toBe(older)
		expect(after.contentLostAt).not.toBeNull()
		expect(manifestAt(h.layout.clone, after.headCommit)).not.toMatchObject(settingsMarked('zh-TW'))
	}, 90_000)

	it('continues the write sequence from a restored backup, so a later own backup of an abandoned history is foreign when backing up (23 §3.7, D182, D210)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'sequence online' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const first = await backedUp(h, opened.id)
		await writeMarker(h, opened.id, 'ko-KR')
		const second = await backedUp(h, opened.id)
		await h.close()
		// 遠端回到第一個備份，資料庫和資料目錄都不見了，人從它還原。
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, first)
		await forgetChangeSet(opened.id)
		await rm(h.layout.root, { recursive: true, force: true })
		const h2 = await reopen(h)
		await quietly(async () => { await h2.fetcher.fetchNow(h2.projectId) })
		await h2.service.restoreBackup(h2.projectId, opened.id, h2.admin)
		const written = await writeMarker(h2, opened.id, 'fr-FR')
		expect(written.changeSet.writeSequence).toBe(3)
		const latest = await backedUp(h2, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === latest, 'the backup to be recorded')
		// 另一段歷史裡、寫入序號 2 的自己的備份被推回去：比資料庫記的 3 舊，不採用。
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, second)
		await quietly(async () => {
			await h2.service.rename(h2.projectId, opened.id, 'sequence online renamed', h2.admin)
			await eventually(async () => (await store.get(h.projectId, opened.id))?.backupDivergedAt !== null, 'the divergence')
		})
		const after = await h2.service.get(h2.projectId, opened.id, h2.admin)
		expect(after.backup.divergedCommit).toBe(second)
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(settingsMarked('fr-FR'))
		expect(await auditOf(h.projectId, 'change_set.local_stale')).toEqual([])
	}, 90_000)

	it('marks content lost when adopting a newer own backup displaces local writes made after the last pushed backup, and continues its sequence (D208, D210)', async () => {
		// 重建當下記下的序號（之後服務會馬上推重建後的內容，記成新的序號，不能等事後再讀）。
		const rebuilds: Parameters<ChangeSetStore['recordRebuilt']>[2][] = []
		const recording = new Proxy(store, {
			get(target, key, receiver) {
				if (key === 'recordRebuilt') {
					return async (...args: Parameters<ChangeSetStore['recordRebuilt']>) => {
						rebuilds.push(args[2])
						return target.recordRebuilt(...args)
					}
				}
				const value = Reflect.get(target, key, receiver) as unknown
				return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
			},
		})
		const h = await harness({ service: { changeSets: async () => recording } })
		const opened = await h.service.open(h.projectId, { title: 'displaced writes' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const pushed = await backedUp(h, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === pushed, 'the backup to be recorded')
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		await writeMarker(h, opened.id, 'ja-JP')
		// 遠端有服務自己簽過、寫入序號 6 的備份，但不是記下的那個備份的後代。
		const newer = pushSignedDescendant(h, opened.id, pushed, keyring.changeSetBackups, { sequenceDelta: 5, detached: true })
		await database.db.updateTable('project_repositories').set({ change_set_backups: 1 }).where('project_id', '=', h.projectId).execute()
		await quietly(async () => {
			await h.service.rename(h.projectId, opened.id, 'displaced writes renamed', h.admin)
			await eventually(async () => (await auditOf(h.projectId, 'change_set.content_lost')).length > 0, 'the adoption', 15_000)
		})
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(after.contentLostAt).not.toBeNull()
		expect(after.writeSequence).toBe(7)
		// 重建時從採用的備份的序號 6 接下去：寫入序號 7，資料庫記下 6。
		expect(rebuilds).toEqual([expect.objectContaining({ sequenceFloor: 6, backupSequence: 6, backupCommit: newer, contentLost: true })])
		// 接著推出去的備份簽進 7，資料庫記下 7。
		const next = await backedUp(h, opened.id)
		expect(parseBackupMessage(git(h.remote.path, 'show', '-s', '--format=%B', next))?.sequence).toBe(7)
		expect((await store.get(h.projectId, opened.id))?.backupSequence).toBe(7)
		expect(isAncestorIn(h.remote.path, newer, next)).toBe(true)
		expect(manifestAt(h.layout.clone, after.headCommit)).toMatchObject(settingsMarked('zh-TW'))
		expect((await auditOf(h.projectId, 'change_set.local_stale'))[0]?.details).toMatchObject({ reason: 'newer_own_backup', remoteCommit: newer })
	}, 60_000)

	it('refuses titles with Unicode line or paragraph separators, and backs up old titles with them in a form that reads back (D128, D210)', async () => {
		const h = await harness()
		for (const title of ['line separator', 'paragraph separator'])
			expect(await refusal(h.service.open(h.projectId, { title }, h.admin))).toMatchObject({ code: 'change_set.invalid_title' })
		const opened = await h.service.open(h.projectId, { title: 'fine' }, h.admin)
		expect(await refusal(h.service.rename(h.projectId, opened.id, 'bad title', h.admin))).toMatchObject({ code: 'change_set.invalid_title' })
		// 修正之前存進資料庫的標題：備份時換成空白，讀得回來。
		await database.db.updateTable('change_sets').set({ title: 'old title' }).where('id', '=', opened.id).execute()
		await writeMarker(h, opened.id, 'zh-TW')
		const backup = await backedUp(h, opened.id)
		expect(parseBackupMessage(git(h.remote.path, 'show', '-s', '--format=%B', backup))?.title).toBe('old title')
		await rm(h.layout.root, { recursive: true, force: true })
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(after).toMatchObject({ available: true, contentLostAt: null })
		expect(after.backup.divergedAt).toBeNull()
	}, 60_000)

	it('handles its own recorded backup with unreadable trailers as no backup (D208) instead of retrying forever', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'own but malformed' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		const garbage = remoteCommitTree(h, 'no trailers')
		git(h.remote.path, 'update-ref', `refs/specdesk/change-sets/${opened.id}`, garbage)
		await database.db.updateTable('change_sets').set({ backup_commit: garbage }).where('id', '=', opened.id).execute()
		await rm(h.layout.root, { recursive: true, force: true })
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		expect(after.available).toBe(true)
		expect(after.contentLostAt).not.toBeNull()
		expect(after.backup.divergedAt).toBeNull()
		expect((await auditOf(h.projectId, 'change_set.content_lost'))[0]?.details).toMatchObject({ lostReason: 'malformed_backup' })
	}, 60_000)

	it('backs up on top of the recorded backup when the local backup chain ref is gone, without a false divergence (23 §3.7)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'chain gone' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const recorded = await backedUp(h, opened.id)
		await eventually(async () => (await store.get(h.projectId, opened.id))?.backupCommit === recorded, 'the backup to be recorded')
		git(h.clone, 'update-ref', '-d', `refs/specdesk/backups/${opened.id}`)
		await writeMarker(h, opened.id, 'ja-JP')
		const next = await backedUp(h, opened.id)
		expect(isAncestorIn(h.remote.path, recorded, next)).toBe(true)
		expect((await store.get(h.projectId, opened.id))?.backupDivergedAt).toBeNull()
	}, 60_000)

	it('records where a worktree was kept when moving its refs aside fails afterwards (23 §6)', async () => {
		const h = await harness()
		await database.db.updateTable('project_repositories').set({ change_set_backups: 0 }).where('project_id', '=', h.projectId).execute()
		const opened = await h.service.open(h.projectId, { title: 'refs cannot move' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await forgetChangeSet(opened.id)
		// 擋住 \`refs/specdesk/orphans/<id>/…\`：同名的 ref 已經存在，搬 ref 會失敗。
		git(h.clone, 'update-ref', `refs/specdesk/orphans/${opened.id}`, opened.baseCommit)
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const kept = (await auditOf(h.projectId, 'change_set.worktree_kept'))[0]
		expect(kept?.details?.reason).toMatch(/moving its refs failed/u)
		expect(String(kept?.details?.keptAt)).toMatch(/^salvage\/orphan-/u)
		expect(existsSync(join(h.layout.root, String(kept?.details?.keptAt), '.specdesk', 'workspace.json'))).toBe(true)
		expect(git(h.clone, 'for-each-ref', `refs/specdesk/change-sets/${opened.id}`)).not.toBe('')
	}, 60_000)

	it('does not sign or push backup records that would not read back the same (D210)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'unreadable records' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		const pushed = await backedUp(h, opened.id)
		const head = git(h.clone, 'rev-parse', `refs/specdesk/change-sets/${opened.id}`).trim()
		// 一個解析不回來的衝突路徑（不是安全的 Workspace 路徑）。
		await database.db.insertInto('change_set_conflicts').values({ change_set_id: opened.id, path: '../escape', resource_kind: 'file', resource_key: '../escape', ours_ref: `refs/specdesk/conflicts/${opened.id}/1/ours`, ours_commit: head, theirs_commit: opened.baseCommit, detected_at: Date.now() }).execute()
		await quietly(async () => {
			await h.service.rename(h.projectId, opened.id, 'unreadable records renamed', h.admin)
			await new Promise(resolve => setTimeout(resolve, 500))
		})
		expect(remoteRefs(h.remote)[`refs/specdesk/change-sets/${opened.id}`]).toBe(pushed)
	})

	it('keeps a leftover backup chain of the same ID aside when restoring, instead of overwriting it (23 §6)', async () => {
		const h = await harness()
		const opened = await h.service.open(h.projectId, { title: 'chain left' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		const chain = git(h.clone, 'rev-parse', `refs/specdesk/backups/${opened.id}`).trim()
		await h.close()
		await forgetChangeSet(opened.id)
		// 只剩備份鏈：變更集的 ref、base 和 worktree 都不見了。
		git(h.clone, 'update-ref', '-d', `refs/specdesk/change-sets/${opened.id}`)
		git(h.clone, 'update-ref', '-d', `refs/specdesk/bases/${opened.id}`)
		await rm(join(h.layout.worktrees, opened.id), { recursive: true, force: true })
		git(h.clone, 'worktree', 'prune')
		const h2 = await reopen(h)
		await h2.service.restoreBackup(h2.projectId, opened.id, h2.admin)
		const kept = (await auditOf(h.projectId, 'change_set.worktree_kept'))[0]
		const keptRefs = (kept?.details?.keptRefs ?? []) as string[]
		expect(keptRefs).toEqual([expect.stringMatching(/\/backup$/u)])
		expect(git(h.clone, 'rev-parse', keptRefs[0]!).trim()).toBe(chain)
	}, 60_000)

	// ---- Asset（P1-07）：寫入範圍、崩潰後重算衝突、補救流程 ----

	/** 專案裡加一位成員，給他一個只有這些權限的職責。 */
	async function memberWithPermissions(projectId: string, permissions: readonly string[]): Promise<Extract<ProjectActor, { kind: 'account' }>> {
		const role = await projects.createRole(projectId, { name: `r-${randomBytes(3).toString('hex')}`, permissions }, CLI)
		const actor = await account()
		await projects.addMember(projectId, { accountId: actor.accountId, roleIds: [role.id] }, CLI)
		return actor
	}

	const ASSET_WORKSPACE = async (workTree: string) => {
		await WORKSPACE(workTree)
		writeAssetFiles(join(workTree, '.specdesk'), 'seed.png')
	}

	async function replaceAsset(h: Harness, id: string, content: Buffer, actor: ProjectActor = h.admin) {
		return h.service.write(h.projectId, id, actor, { categories: ['asset'], run: async (engine) => {
			const current = (await engine.assets.read(ASSET_ID))!
			const result = await engine.assets.replace({ id: ASSET_ID, expectedRevision: current.revision, mediaType: 'image/png', content })
			if (!result.ok) throw new Error('revision conflict')
		} })
	}

	it('recovers both files of an Asset as conflicts when a sync was interrupted after its refs moved (D176)', async () => {
		const crash = { on: false }
		const h = await harness({ prepare: ASSET_WORKSPACE, service: { afterSyncRefs: async () => { if (crash.on) throw new Error('simulated crash') } } })
		const opened = await h.service.open(h.projectId, { title: 'asset sync crash' }, h.admin)
		await replaceAsset(h, opened.id, ASSET_PNG2)
		// 目標分支只改了名稱（只有 asset.json）。
		pushToRemote(h.remote, workTree => writeAssetFiles(join(workTree, '.specdesk'), 'renamed.png'))
		crash.on = true
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		crash.on = false
		await h.registry.unload(h.projectId)
		// 重算衝突（reconcile）：兩個檔案都是衝突，worktree 裡是目標分支的一整個 Asset。
		const content = await h.service.read(h.projectId, opened.id, h.admin, async reader => (await reader.assets.readContent(ASSET_ID))!)
		expect(content).toMatchObject({ content: ASSET_PNG, asset: { metadata: { name: 'renamed.png' } } })
		const record = await h.service.get(h.projectId, opened.id, h.admin)
		expect(record.conflicts.map(conflict => conflict.path).sort()).toEqual(ASSET_FILES)
	}, 60_000)

	it('recovers an interrupted Asset write for a writer with any write permission, and rolls it back for one without (D154, review L1)', async () => {
		const h = await harness({ prepare: ASSET_WORKSPACE })
		const writer = await memberWithPermissions(h.projectId, ['topic.write'])
		const reader = await memberWithPermissions(h.projectId, ['topic.approve'])
		const kept = await h.service.open(h.projectId, { title: 'asset crash kept' }, h.admin)
		const dropped = await h.service.open(h.projectId, { title: 'asset crash dropped' }, h.admin)
		await h.registry.unload(h.projectId)
		// 引擎寫完、還沒 commit 就中斷：worktree 裡的 Asset 改了名稱，進行中的寫入者記在資料庫。
		for (const [record, who] of [[kept, writer], [dropped, reader]] as const) {
			writeAssetFiles(join(h.layout.worktrees, record.id, '.specdesk'), 'renamed while crashing.png')
			await database.db.updateTable('change_sets').set({ pending_writer: JSON.stringify({ accountId: who.accountId, via: '', displayName: 'w', inserted: [] }) }).where('id', '=', record.id).execute()
		}
		const nameIn = (id: string) => h.service.read(h.projectId, id, h.admin, async view => (await view.assets.read(ASSET_ID))!.metadata.name)
		expect(await nameIn(kept.id)).toBe('renamed while crashing.png')
		const keptDetail = await h.service.get(h.projectId, kept.id, h.admin)
		expect(keptDetail.writeSequence).toBe(1)
		expect(keptDetail.authors).toEqual([expect.objectContaining({ accountId: writer.accountId, categories: ['asset'] })])
		expect(await nameIn(dropped.id)).toBe('seed.png')
		expect(await h.service.get(h.projectId, dropped.id, h.admin)).toMatchObject({ writeSequence: 0, authors: [] })
		expect((await auditOf(h.projectId, 'change_set.recovered')).find(item => item.target?.id === dropped.id)?.details).toMatchObject({ discarded: true, reason: 'permission' })
	}, 60_000)

	it('adopts a kept worktree\'s uncommitted Asset change when the interrupted writer has any write permission (23 §5.5, D154)', async () => {
		const h = await harness({ prepare: ASSET_WORKSPACE })
		const writer = await memberWithPermissions(h.projectId, ['topic.write'])
		const opened = await h.service.open(h.projectId, { title: 'asset salvage' }, h.admin)
		await writeMarker(h, opened.id, 'zh-TW')
		await backedUp(h, opened.id)
		await h.registry.unload(h.projectId)
		const worktree = join(h.layout.worktrees, opened.id)
		await database.db.updateTable('change_sets').set({ pending_writer: JSON.stringify({ accountId: writer.accountId, via: '', displayName: 'w', inserted: [] }) }).where('id', '=', opened.id).execute()
		writeAssetFiles(join(worktree, '.specdesk'), 'salvaged.png', ASSET_PNG2)
		git(h.clone, 'config', '--unset', 'remote.origin.url')
		await quietly(async () => { await h.fetcher.fetchNow(h.projectId) })
		const after = await h.service.get(h.projectId, opened.id, h.admin)
		const read = await h.service.read(h.projectId, opened.id, h.admin, async view => (await view.assets.readContent(ASSET_ID))!)
		expect(read).toMatchObject({ content: ASSET_PNG2, asset: { metadata: { name: 'salvaged.png' } } })
		expect(after.authors.find(author => author.accountId === writer.accountId)?.categories).toEqual(['asset'])
	}, 60_000)
})
