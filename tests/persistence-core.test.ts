import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createUuidV7Generator, isUuidV7, uuidV7Timestamp } from '../src/domain/uuid-v7'
import {
	resourceJsonBytes,
	revisionForBytes,
	storageStateKey,
	type FileNativePersistence,
	type FileNativePersistenceOptions,
	type PersistenceFaultPoint,
} from '../src/persistence'
import { CURRENT_WORKSPACE_SCHEMA_VERSION } from '../src/product/workspace-schema'
import { deferred, listFiles, makeStorageProject } from './support/storage-project'
import { currentManifest, writeManifest } from './support/workspace-layout'

/**
 * P0-10 儲存引擎（D4、D57、D58、D59、D62、D115、D120、D134）。驗收條件來自 RFC 20 §1–§4、§7 和
 * phase-0 的 P0-10 列：
 *
 * - 資源是 pretty-printed、key 排序的 JSON（D59），新資源由引擎配發 UUIDv7（D57、D134）；
 * - 並行寫入照 revision CAS 拒絕；同一個專案不同 worktree 的實例互不影響（20 §7、D134）；
 * - 軟刪除保留 ID 和資料、預設不列出、可以明確讀取和復原（D58）；
 * - 跨資源寫入走交易日誌，崩潰在任何階段後都能復原（20 §1、§7）；
 * - 日誌和鎖不出現在 Workspace 或 `.git` 裡（D115），鎖是程序內的應用層鎖（D134）；
 * - 只寫 schemaVersion 1，其他版本拒絕（D62、D112）。
 *
 * 這個檔案取代原本 uiux 的 persistence-core 測試；原本「符號連結的跨程序鎖檔」那一條改成狀態目錄位置的
 * 檢查，因為已經沒有鎖檔（D134）。
 */

const cleanup: string[] = []

afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

const makeProject = () => makeStorageProject(cleanup)

describe('resource format (D57, D59)', () => {
	it('writes a new resource as pretty-printed JSON with sorted keys and an engine-assigned UUIDv7 id', async () => {
		const project = await makeProject()
		const engine = project.open(project.repo)
		const { id, revision } = await engine.collection('note').create({ title: 'A', meta: { zeta: 1, alpha: [2, 1] }, '10': 'ten', '2': 'two' })
		expect(isUuidV7(id)).toBe(true)
		const bytes = await readFile(join(project.repo, '.specdesk', 'notes', `${id}.json`), 'utf8')
		// 物件成員依 key 的 code unit 排序（"10" 在 "2" 前面），陣列保留順序，縮排兩格，最後一個換行。
		expect(bytes).toBe([
			'{',
			'  "10": "ten",',
			'  "2": "two",',
			`  "id": "${id}",`,
			'  "meta": {',
			'    "alpha": [',
			'      2,',
			'      1',
			'    ],',
			'    "zeta": 1',
			'  },',
			'  "title": "A"',
			'}',
			'',
		].join('\n'))
		expect(await engine.collection('note').read(id)).toEqual({ id, deleted: false, data: { title: 'A', meta: { zeta: 1, alpha: [2, 1] }, '10': 'ten', '2': 'two' }, revision })
	})

	it('writes the manifest in the pretty, sorted format, and nothing else in the Workspace', async () => {
		const project = await makeProject()
		const manifest = await readFile(join(project.repo, '.specdesk', 'workspace.json'), 'utf8')
		expect(manifest).toBe(resourceJsonBytes(currentManifest()).toString('utf8'))
		// key 依 UTF-16 code unit 排序、縮排兩個空白（D59）。
		expect(manifest.startsWith('{\n  "approvals": {\n    "allowSelfApproval": true,')).toBe(true)
		expect(await listFiles(join(project.repo, '.specdesk'))).toEqual(['workspace.json'])
	})

	it('refuses resource data that sets the engine-managed id or deleted fields', async () => {
		const project = await makeProject()
		const notes = project.open(project.repo).collection('note')
		await expect(notes.create({ id: '0190a000-0000-7000-8000-000000000000', title: 'x' })).rejects.toMatchObject({ code: 'persistence.invalid_resource' })
		await expect(notes.create({ deleted: true })).rejects.toMatchObject({ code: 'persistence.invalid_resource' })
		const { id, revision } = await notes.create({ title: 'x' })
		await expect(notes.update({ id, expectedRevision: revision, data: { deleted: true } })).rejects.toMatchObject({ code: 'persistence.invalid_resource' })
		expect(await listFiles(join(project.repo, '.specdesk', 'notes'))).toEqual([`${id}.json`])
	})

	it('lists resources in creation order because UUIDv7 ids sort by time', async () => {
		const project = await makeProject()
		const notes = project.open(project.repo).collection('note')
		const created: string[] = []
		for (let index = 0; index < 20; index += 1) created.push((await notes.create({ index })).id)
		expect([...created].sort()).toEqual(created)
		expect((await notes.list()).map(resource => resource.id)).toEqual(created)
	})
})

describe('UUIDv7 generation (D57)', () => {
	it('sets version 7, the RFC 9562 variant and the current millisecond', () => {
		const before = Date.now()
		const id = createUuidV7Generator()()
		expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u)
		expect(uuidV7Timestamp(id)).toBeGreaterThanOrEqual(before)
		expect(uuidV7Timestamp(id)).toBeLessThanOrEqual(Date.now())
	})

	it('stays strictly increasing within one millisecond, past counter overflow, and when the clock goes back', () => {
		let now = 1_700_000_000_000
		const next = createUuidV7Generator({ now: () => now, random: bytes => bytes.fill(0xFF) })
		const ids: string[] = []
		for (let index = 0; index < 5_000; index += 1) ids.push(next())
		now -= 10_000
		for (let index = 0; index < 10; index += 1) ids.push(next())
		expect(ids.every(isUuidV7)).toBe(true)
		expect(new Set(ids).size).toBe(ids.length)
		expect([...ids].sort()).toEqual(ids)
	})
})

describe('revision CAS (20 §7)', () => {
	it('rejects a write with a stale revision and leaves the file unchanged', async () => {
		const project = await makeProject()
		const notes = project.open(project.repo).collection('note')
		const { id, revision } = await notes.create({ title: 'v1' })
		const second = await notes.update({ id, expectedRevision: revision, data: { title: 'v2' } })
		expect(second.ok).toBe(true)
		const path = join(project.repo, '.specdesk', 'notes', `${id}.json`)
		const before = await readFile(path)
		const stale = await notes.update({ id, expectedRevision: revision, data: { title: 'v3' } })
		expect(stale).toEqual({ ok: false, conflict: { code: 'revision_conflict', currentRevision: second.ok ? second.revision : undefined } })
		expect(await readFile(path)).toEqual(before)
	})

	it('derives the revision from the bytes, so an out-of-band edit makes the old revision stale', async () => {
		const project = await makeProject()
		const notes = project.open(project.repo).collection('note')
		const { id, revision } = await notes.create({ title: 'v1' })
		const path = join(project.repo, '.specdesk', 'notes', `${id}.json`)
		await writeFile(path, `${JSON.stringify({ id, title: 'edited' })}\n`)
		const result = await notes.update({ id, expectedRevision: revision, data: { title: 'v2' } })
		expect(result.ok).toBe(false)
		expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ id, title: 'edited' })
		// 另一個實例讀到同一個 revision。
		expect((await project.open(project.repo).collection('note').read(id))?.revision).toBe((await notes.read(id))?.revision)
	})

	it('lets exactly one of two concurrent writers with the same revision win, across two instances of one worktree', async () => {
		const project = await makeProject()
		const entered = deferred()
		const gate = deferred()
		let held = false
		const first = project.open(project.repo, {
			async fault(point) {
				if (point === 'file.before_rename' && !held) {
					held = true
					entered.resolve()
					await gate.promise
				}
			},
		})
		const notes = first.collection('note')
		const { id, revision } = await project.open(project.repo).collection('note').create({ title: 'v1' })
		const second = project.open(project.repo, { lockWaitMilliseconds: 2_000 })
		const firstWrite = notes.update({ id, expectedRevision: revision, data: { title: 'first' } })
		await entered.promise
		const secondWrite = second.collection('note').update({ id, expectedRevision: revision, data: { title: 'second' } })
		await new Promise(resolve => setTimeout(resolve, 30))
		gate.resolve()
		const [firstResult, secondResult] = await Promise.all([firstWrite, secondWrite])
		expect(firstResult.ok).toBe(true)
		expect(secondResult).toEqual({ ok: false, conflict: { code: 'revision_conflict', currentRevision: firstResult.ok ? firstResult.revision : undefined } })
		expect((await second.collection('note').read(id))?.data).toEqual({ title: 'first' })
	})

	it('keeps two worktrees of one project independent: a held lock on one never blocks the other', async () => {
		const project = await makeProject()
		const worktreeA = await project.worktree('a')
		const worktreeB = await project.worktree('b')
		const entered = deferred()
		const gate = deferred()
		const engineA = project.open(worktreeA, {
			async fault(point) {
				if (point === 'file.before_rename') {
					entered.resolve()
					await gate.promise
				}
			},
		})
		const engineB = project.open(worktreeB, { lockWaitMilliseconds: 200 })
		expect(engineA.stateDirectory).not.toBe(engineB.stateDirectory)
		const writeA = engineA.collection('note').create({ title: 'in a' })
		await entered.promise
		// worktree A 的寫入停在鎖裡；worktree B 的讀寫照常完成，不會等到 200 ms 的上限。
		const created = await engineB.collection('note').create({ title: 'in b' })
		expect((await engineB.collection('note').list()).map(note => note.id)).toEqual([created.id])
		// 同一個 worktree 的另一個實例要排隊，等超過上限就是 persistence.lock_busy。
		await expect(project.open(worktreeA, { lockWaitMilliseconds: 100 }).collection('note').list()).rejects.toMatchObject({ code: 'persistence.lock_busy' })
		gate.resolve()
		const a = await writeA
		expect((await engineA.collection('note').list()).map(note => note.id)).toEqual([a.id])
		expect(await listFiles(join(worktreeA, '.specdesk', 'notes'))).toEqual([`${a.id}.json`])
		expect(await listFiles(join(worktreeB, '.specdesk', 'notes'))).toEqual([`${created.id}.json`])
	})
})

describe('soft delete (D58)', () => {
	it('marks a resource deleted, keeps its id and data, hides it from listing, reads it explicitly, and restores it', async () => {
		const project = await makeProject()
		const notes = project.open(project.repo).collection('note')
		const kept = await notes.create({ title: 'kept' })
		const removed = await notes.create({ title: 'removed', body: { text: 'x' } })
		const path = join(project.repo, '.specdesk', 'notes', `${removed.id}.json`)

		const deleted = await notes.delete({ id: removed.id, expectedRevision: removed.revision })
		expect(deleted.ok).toBe(true)
		expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ id: removed.id, title: 'removed', body: { text: 'x' }, deleted: true })
		expect((await notes.list()).map(note => note.id)).toEqual([kept.id])
		expect((await notes.list({ includeDeleted: true })).map(note => [note.id, note.deleted])).toEqual([[kept.id, false], [removed.id, true]])
		const read = await notes.read(removed.id)
		expect(read).toMatchObject({ id: removed.id, deleted: true, data: { title: 'removed', body: { text: 'x' } } })

		// 已刪除的資源不能改寫或再刪除，要先復原；復原也照 revision CAS。
		await expect(notes.update({ id: removed.id, expectedRevision: read!.revision, data: { title: 'edited' } })).rejects.toMatchObject({ code: 'persistence.resource_deleted' })
		await expect(notes.delete({ id: removed.id, expectedRevision: read!.revision })).rejects.toMatchObject({ code: 'persistence.resource_deleted' })
		expect(await notes.restore({ id: removed.id, expectedRevision: removed.revision })).toMatchObject({ ok: false, conflict: { code: 'revision_conflict' } })
		const restored = await notes.restore({ id: removed.id, expectedRevision: read!.revision })
		expect(restored.ok).toBe(true)
		expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({ id: removed.id, title: 'removed', body: { text: 'x' } })
		expect((await notes.list()).map(note => note.id)).toEqual([kept.id, removed.id])
		await expect(notes.restore({ id: removed.id, expectedRevision: (await notes.read(removed.id))!.revision })).rejects.toMatchObject({ code: 'persistence.resource_not_deleted' })
	})

	// F-02（D341）：復原不改內容，但集合可以登記 `validateRestore`（例如名詞復原時不能撞名）。hook 丟錯時單一復原和批次復原都什麼都不寫；
	// 沒登記 hook 的集合照常復原，也不跑內容檢查（`validate`）。
	it('runs a collection\'s restore check before a single or batch restore and writes nothing when it refuses; collections without one restore as before', async () => {
		const project = await makeProject()
		const seen: string[] = []
		let refuse = true
		const guarded = { kind: 'guarded', directory: 'guarded', validate: () => { seen.push('validate') }, validateRestore: ({ id, data }: { id: string; data: Record<string, unknown> }) => {
			seen.push(`restore ${String(data.title)} ${id.length}`)
			if (refuse) throw new Error('refused restore')
		} }
		const engine = project.open(project.repo, { collections: [guarded, { kind: 'note', directory: 'notes' }] })
		const guardedItems = engine.collection('guarded')
		const created = await guardedItems.create({ title: 'g' })
		const deleted = await guardedItems.delete({ id: created.id, expectedRevision: created.revision })
		if (!deleted.ok) throw new Error('expected the delete to succeed')
		const path = join(project.repo, '.specdesk', 'guarded', `${created.id}.json`)
		const before = await readFile(path, 'utf8')
		seen.length = 0
		await expect(guardedItems.restore({ id: created.id, expectedRevision: deleted.revision })).rejects.toThrow('refused restore')
		await expect(engine.writeBatch([{ action: 'restore', kind: 'guarded', id: created.id, expectedRevision: deleted.revision }])).rejects.toThrow('refused restore')
		expect(await readFile(path, 'utf8')).toBe(before)
		// 只跑復原的檢查，不跑內容檢查；`data` 是要復原的內容。
		expect(seen).toEqual(['restore g 36', 'restore g 36'])
		refuse = false
		expect((await engine.writeBatch([{ action: 'restore', kind: 'guarded', id: created.id, expectedRevision: deleted.revision }])).ok).toBe(true)
		expect((await guardedItems.read(created.id))?.deleted).toBe(false)
		// 沒登記 hook 的集合照常復原。
		const notes = engine.collection('note')
		const note = await notes.create({ title: 'n' })
		const noteDeleted = await notes.delete({ id: note.id, expectedRevision: note.revision })
		if (!noteDeleted.ok) throw new Error('expected the delete to succeed')
		expect((await notes.restore({ id: note.id, expectedRevision: noteDeleted.revision })).ok).toBe(true)
	})

	// 名稱空間依內容戳記快取（F-02）：同一批裡算好的內容用 revision，磁碟上的檔案用 device、inode、大小、修改時間和 ctime；內容改了戳記就變。
	it('gives each resource file a content stamp that changes with its content', async () => {
		const project = await makeProject()
		const notes = project.open(project.repo).collection('note')
		const created = await notes.create({ title: 'abcd' })
		const first = (await notes.stamps()).get(created.id)
		expect(first).toMatch(/^\d+:\d+:\d+:\d+:\d+$/u)
		expect((await notes.stamps()).get(created.id)).toBe(first)
		await notes.update({ id: created.id, expectedRevision: created.revision, data: { title: 'wxyz' } })
		expect((await notes.stamps()).get(created.id)).not.toBe(first)
	})

	it('rejects a delete with a stale revision', async () => {
		const project = await makeProject()
		const notes = project.open(project.repo).collection('note')
		const { id, revision } = await notes.create({ title: 'v1' })
		await notes.update({ id, expectedRevision: revision, data: { title: 'v2' } })
		expect(await notes.delete({ id, expectedRevision: revision })).toMatchObject({ ok: false, conflict: { code: 'revision_conflict' } })
		expect((await notes.read(id))?.deleted).toBe(false)
	})
})

describe('schemaVersion 1 (D62, D112)', () => {
	it('is the current version and the one a new Workspace is written at', async () => {
		expect(CURRENT_WORKSPACE_SCHEMA_VERSION).toBe(1)
		const project = await makeProject()
		expect(JSON.parse(await readFile(join(project.repo, '.specdesk', 'workspace.json'), 'utf8')).schemaVersion).toBe(1)
		await expect(project.open(project.repo).workspace.create(currentManifest({ schemaVersion: 2 }) as never)).rejects.toMatchObject({ code: 'workspace.schema_unsupported' })
	})

	it.each([2, 5, 7])('refuses every collection read and every write in a Workspace at schemaVersion %i and changes nothing', async (schemaVersion) => {
		const project = await makeProject()
		const existing = await project.open(project.repo).collection('note').create({ title: 'written at schemaVersion 1' })
		await writeManifest(join(project.repo, '.specdesk'), currentManifest({ schemaVersion }))
		const engine = project.open(project.repo)
		// D62：不把別的版本的資源當成目前格式解讀；manifest 本身照樣回報它宣告的版本。
		await expect(engine.collection('note').read(existing.id)).rejects.toMatchObject({ code: 'workspace.schema_unsupported' })
		await expect(engine.collection('note').list()).rejects.toMatchObject({ code: 'workspace.schema_unsupported' })
		expect((await engine.inspectWorkspace()).inspection).toMatchObject({ state: 'unsupported', version: schemaVersion })
		const before = await listFiles(join(project.repo, '.specdesk'))
		await expect(engine.collection('note').create({ title: 'x' })).rejects.toMatchObject({ code: 'workspace.schema_unsupported' })
		// manifest 本身也不能改寫成目前的版本（D62：別的整數版本先升級）。
		const manifestBytes = await readFile(join(project.repo, '.specdesk', 'workspace.json'))
		await expect(engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: revisionForBytes(manifestBytes), resource: currentManifest() as never })).rejects.toMatchObject({ code: 'workspace.schema_unsupported' })
		await expect(engine.writeBatch([{ action: 'create', kind: 'note', data: {} }])).rejects.toMatchObject({ code: 'workspace.schema_unsupported' })
		expect(await listFiles(join(project.repo, '.specdesk'))).toEqual(before)
	})

	// 23 §2〔推得：D62、D225〕：manifest 不是 JSON、不是 object、沒有 schemaVersion 或 schemaVersion 不是整數是格式錯誤，不是別的版本。
	it.each([
		['not JSON', '{ "schemaVersion": 1,\n'],
		['not an object', [1]],
		['without schemaVersion', (() => { const { schemaVersion: _dropped, ...rest } = currentManifest(); void _dropped; return rest })()],
		['with a non-integer schemaVersion', currentManifest({ schemaVersion: 1.5 })],
	])('refuses resource reads in a Workspace whose manifest is %s without calling it another schema, and lets the manifest itself be replaced', async (_label, manifest) => {
		const project = await makeProject()
		const existing = await project.open(project.repo).collection('note').create({ title: 'written at schemaVersion 1' })
		await writeManifest(join(project.repo, '.specdesk'), manifest)
		const engine = project.open(project.repo)
		const inspected = await engine.inspectWorkspace()
		expect(inspected.inspection.state).toBe('unsupported')
		expect(inspected.revision).toBeDefined()
		const refusal = engine.collection('note').read(existing.id)
		await expect(refusal).rejects.toMatchObject({ code: 'workspace.schema_unsupported', message: expect.stringContaining('malformed') })
		await expect(engine.collection('note').read(existing.id)).rejects.not.toMatchObject({ message: expect.stringContaining('unsupported Workspace schema') })
		await expect(engine.collection('note').list()).rejects.toMatchObject({ code: 'workspace.schema_unsupported' })
		// manifest 本身可以整份換成目前版本的內容，之後資源照常讀得到。
		expect(await engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: inspected.revision!, resource: currentManifest() as never })).toMatchObject({ ok: true })
		expect(await engine.collection('note').read(existing.id)).toMatchObject({ id: existing.id })
	})

	it('does not let a manifest at another integer schemaVersion be replaced (D62)', async () => {
		const project = await makeProject()
		await writeManifest(join(project.repo, '.specdesk'), currentManifest({ schemaVersion: 2 }))
		const engine = project.open(project.repo)
		const inspected = await engine.inspectWorkspace()
		await expect(engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: inspected.revision!, resource: currentManifest() as never })).rejects.toMatchObject({ code: 'workspace.schema_unsupported' })
	})
})

describe('transaction journal (20 §7, D115)', () => {
	/** 三個資源：改寫 A、軟刪除 C、新增一個；回傳原本和預期的檔案內容。 */
	async function seedBatch(engine: FileNativePersistence) {
		const notes = engine.collection('note')
		const a = await notes.create({ title: 'A1' })
		const c = await notes.create({ title: 'C1' })
		return {
			a,
			c,
			operations: [
				{ action: 'update', kind: 'note', id: a.id, expectedRevision: a.revision, data: { title: 'A2' } },
				{ action: 'create', kind: 'note', data: { title: 'B1' } },
				{ action: 'delete', kind: 'note', id: c.id, expectedRevision: c.revision },
			] as const,
		}
	}

	it('applies every operation of a batch at once and leaves no transaction behind', async () => {
		const project = await makeProject()
		const engine = project.open(project.repo)
		const { a, c, operations } = await seedBatch(engine)
		const result = await engine.writeBatch(operations)
		expect(result.ok).toBe(true)
		const created = result.ok ? result.results[1]!.id : ''
		expect((await engine.collection('note').list()).map(note => [note.id, note.data.title])).toEqual([[a.id, 'A2'], [created, 'B1']].sort(([left], [right]) => left! < right! ? -1 : 1))
		expect((await engine.collection('note').read(c.id))?.deleted).toBe(true)
		expect(await listFiles(join(engine.stateDirectory, 'transactions'))).toEqual([])
	})

	it('writes nothing when any operation of a batch has a stale revision', async () => {
		const project = await makeProject()
		const engine = project.open(project.repo)
		const { a, operations } = await seedBatch(engine)
		const before = await listFiles(join(project.repo, '.specdesk', 'notes'))
		const stale = [operations[0], operations[1], { ...operations[2], expectedRevision: a.revision }] as const
		const result = await engine.writeBatch(stale)
		expect(result).toMatchObject({ ok: false, conflicts: [{ index: 2, conflict: { code: 'revision_conflict' } }] })
		expect(await listFiles(join(project.repo, '.specdesk', 'notes'))).toEqual(before)
		expect((await engine.collection('note').read(a.id))?.data).toEqual({ title: 'A1' })
	})

	it('rolls back at once when a batch fails in this process', async () => {
		const project = await makeProject()
		let armed = false
		const engine = project.open(project.repo, {
			fault(point, details) {
				if (armed && point === 'transaction.after_apply' && details.index === 1) throw new Error('injected')
			},
		})
		const { a, c, operations } = await seedBatch(engine)
		const notesDirectory = join(project.repo, '.specdesk', 'notes')
		const before = new Map(await Promise.all((await listFiles(notesDirectory)).map(async name => [name, await readFile(join(notesDirectory, name), 'utf8')] as const)))
		armed = true
		await expect(engine.writeBatch(operations)).rejects.toMatchObject({ code: 'persistence.write_failed' })
		armed = false
		expect(await listFiles(notesDirectory)).toEqual([...before.keys()].sort())
		expect(await readFile(join(notesDirectory, `${a.id}.json`), 'utf8')).toBe(before.get(`${a.id}.json`))
		expect(await readFile(join(notesDirectory, `${c.id}.json`), 'utf8')).toBe(before.get(`${c.id}.json`))
		expect(await listFiles(join(engine.stateDirectory, 'transactions'))).toEqual([])
	})

	/**
	 * 模擬崩潰：在中斷點把 Workspace 和狀態目錄複製一份（崩潰當下磁碟上的樣子），讓程序內的操作中止，
	 * 再把複本放回去，用新的實例開啟。復原必須讓 Workspace 回到交易前（沒有 COMMITTED）或交易後
	 * （有 COMMITTED）的完整狀態，不留下交易目錄或暫存檔。
	 */
	const phases: readonly (readonly [string, PersistenceFaultPoint, number | undefined, 'before' | 'after'])[] = [
		['after backups, before the journal', 'transaction.before_journal', undefined, 'before'],
		['after the journal, before the first apply', 'transaction.before_apply', 0, 'before'],
		['after the first file', 'transaction.after_apply', 0, 'before'],
		['before the second file', 'transaction.before_apply', 1, 'before'],
		['after the second file', 'transaction.after_apply', 1, 'before'],
		['after every file, before COMMITTED', 'transaction.before_commit', undefined, 'before'],
		['after COMMITTED, before cleanup', 'transaction.after_commit', undefined, 'after'],
	]

	it.each(phases)('recovers a crash %s', async (_label, point, index, expected) => {
		const project = await makeProject()
		const workspace = join(project.repo, '.specdesk')
		const crashImage = join(project.base, 'crash-image')
		let armed = false
		let journalSeen: string[] = []
		const engine = project.open(project.repo, {
			async fault(hit, details) {
				if (!armed || hit !== point || (index !== undefined && details.index !== index)) return
				armed = false
				await cp(workspace, join(crashImage, 'workspace'), { recursive: true })
				await cp(engine.stateDirectory, join(crashImage, 'state'), { recursive: true })
				journalSeen = await listFiles(join(engine.stateDirectory, 'transactions'))
				throw new Error('simulated crash')
			},
		})
		const { a, c, operations } = await seedBatch(engine)
		const notesBefore = await listFiles(join(workspace, 'notes'))
		const aBefore = await readFile(join(workspace, 'notes', `${a.id}.json`), 'utf8')
		const cBefore = await readFile(join(workspace, 'notes', `${c.id}.json`), 'utf8')
		armed = true
		await engine.writeBatch(operations).catch(() => undefined)
		expect(armed).toBe(false)
		// 崩潰當下，交易只在資料目錄的狀態目錄裡，Workspace 裡沒有任何日誌。
		expect(journalSeen.length).toBeGreaterThan(0)
		expect(await listFiles(join(crashImage, 'workspace'))).not.toContainEqual(expect.stringMatching(/journal|COMMITTED|backup|transaction/u))

		// 放回崩潰當下的磁碟內容，用新的實例開啟。
		await rm(workspace, { recursive: true, force: true })
		await rm(engine.stateDirectory, { recursive: true, force: true })
		await cp(join(crashImage, 'workspace'), workspace, { recursive: true })
		await cp(join(crashImage, 'state'), engine.stateDirectory, { recursive: true })
		const reopened = project.open(project.repo)
		const listed = await reopened.collection('note').list({ includeDeleted: true })

		if (expected === 'before') {
			expect(await listFiles(join(workspace, 'notes'))).toEqual(notesBefore)
			expect(await readFile(join(workspace, 'notes', `${a.id}.json`), 'utf8')).toBe(aBefore)
			expect(await readFile(join(workspace, 'notes', `${c.id}.json`), 'utf8')).toBe(cBefore)
		}
		else {
			expect(listed).toHaveLength(3)
			expect(listed.find(note => note.id === a.id)?.data).toEqual({ title: 'A2' })
			expect(listed.find(note => note.id === c.id)?.deleted).toBe(true)
			expect(listed.filter(note => note.id !== a.id && note.id !== c.id).map(note => note.data)).toEqual([{ title: 'B1' }])
		}
		expect(await listFiles(join(reopened.stateDirectory, 'transactions'))).toEqual([])
		expect((await listFiles(workspace)).filter(name => name.endsWith('.tmp'))).toEqual([])
	})

	it('blocks reads and keeps a pending journal it cannot verify', async () => {
		const project = await makeProject()
		const engine = project.open(project.repo)
		const { a } = await seedBatch(engine)
		const transaction = join(engine.stateDirectory, 'transactions', '66666666-6666-4666-8666-666666666666')
		await mkdir(transaction, { recursive: true })
		// 別的版面或別的 Workspace 路徑寫下的日誌：不套用、保留，讀寫都擋下。
		await writeFile(join(transaction, 'journal.json'), JSON.stringify({ format: 'specdesk-storage-journal/1', layout: 'v1', workspacePath: 'elsewhere', entries: [{ path: `notes/${a.id}.json`, existed: false }] }))
		await expect(engine.collection('note').read(a.id)).rejects.toMatchObject({ code: 'persistence.recovery_failed' })
		await expect(engine.collection('note').create({ title: 'x' })).rejects.toMatchObject({ code: 'persistence.recovery_failed' })
		expect(await listFiles(transaction)).toEqual(['journal.json'])
		expect(await readFile(join(project.repo, '.specdesk', 'notes', `${a.id}.json`), 'utf8')).toContain('"A1"')
	})

	it('removes the atomic-write temporary files a crash left in the Workspace, and nothing else', async () => {
		const project = await makeProject()
		// 新的 worktree：這個程序還沒開過它，第一次取得鎖時清理。
		const worktree = await project.worktree('crashed')
		const workspace = join(worktree, '.specdesk')
		await mkdir(join(workspace, 'notes'), { recursive: true })
		const leftovers = ['.workspace.json.specdesk-11111111-1111-4111-8111-111111111111.tmp', 'notes/.x.json.specdesk-22222222-2222-4222-8222-222222222222.tmp']
		for (const leftover of leftovers) await writeFile(join(workspace, leftover), 'partial')
		await writeFile(join(workspace, 'notes', 'keep.tmp'), 'not ours')
		await project.open(worktree).inspectWorkspace()
		const files = await listFiles(workspace)
		for (const leftover of leftovers) expect(files).not.toContain(leftover)
		expect(files).toContain('notes/keep.tmp')
	})
})

describe('journal and lock placement (D115, D134)', () => {
	it('never writes a journal or lock file into the Workspace, the worktree or .git, during or after writes', async () => {
		const project = await makeProject()
		const worktree = await project.worktree('a')
		const gitDirectory = join(project.repo, '.git')
		const gitBefore = await listFiles(gitDirectory)
		const worktreeBefore = await listFiles(worktree)
		let during: Readonly<{ worktree: string[]; git: string[]; state: string[] }> | undefined
		const engine = project.open(worktree, {
			async fault(point) {
				if (point === 'transaction.before_commit') during = { worktree: await listFiles(worktree), git: await listFiles(gitDirectory), state: await listFiles(engine.stateDirectory) }
			},
		})
		const notes = engine.collection('note')
		const one = await notes.create({ title: 'one' })
		await engine.writeBatch([
			{ action: 'update', kind: 'note', id: one.id, expectedRevision: one.revision, data: { title: 'two' } },
			{ action: 'create', kind: 'note', data: { title: 'three' } },
		])
		const created = (await notes.list()).map(note => `.specdesk/notes/${note.id}.json`)
		// 交易進行中：worktree 只多了資源檔，`.git` 沒有變；日誌在資料目錄的狀態目錄裡。
		expect(during).toBeDefined()
		expect(during!.worktree).toEqual([...worktreeBefore, ...created].sort())
		expect(during!.git).toEqual(gitBefore)
		expect(during!.state).toEqual(expect.arrayContaining(['worktree.json', expect.stringMatching(/^transactions\/[0-9a-f-]{36}\/journal\.json$/u)]))
		// 結束後：只剩資源檔，沒有鎖檔。
		expect(await listFiles(worktree)).toEqual([...worktreeBefore, ...created].sort())
		expect(await listFiles(gitDirectory)).toEqual(gitBefore)
		expect(await listFiles(engine.stateDirectory)).toEqual(['worktree.json'])
		expect(engine.stateDirectory).toBe(join(project.dataDirectory, 'storage', storageStateKey(engine.worktreeRoot, '.specdesk')))
	})

	it('refuses a data directory inside the Workspace or under .git (D115)', async () => {
		const project = await makeProject()
		const refusal = (options: Partial<FileNativePersistenceOptions>): unknown => {
			try { project.open(project.repo, options) }
			catch (error) { return (error as { code?: unknown }).code }
			return 'opened'
		}
		for (const dataDirectory of [join(project.repo, '.specdesk'), join(project.repo, '.specdesk', 'data'), join(project.repo, '.git', 'specdesk'), join(project.base, 'elsewhere', '.git')])
			expect(refusal({ dataDirectory }), dataDirectory).toBe('persistence.state_directory_rejected')
		// Workspace 是 worktree 根目錄本身時，worktree 裡的任何地方都在 Workspace 裡。
		expect(refusal({ workspacePath: '', dataDirectory: join(project.repo, 'data') })).toBe('persistence.state_directory_rejected')
		expect(refusal({ workspacePath: '../outside' })).toBe('persistence.state_directory_rejected')
		expect(refusal({ workspacePath: '.git' })).toBe('persistence.state_directory_rejected')
		expect(refusal({})).toBe('opened')
	})

	it('refuses a state directory that records another worktree, so its journals are never applied here', async () => {
		const project = await makeProject()
		const engine = project.open(project.repo)
		await engine.writeBatch([{ action: 'create', kind: 'note', data: {} }])
		await writeFile(join(engine.stateDirectory, 'worktree.json'), JSON.stringify({ worktreeRoot: '/somewhere/else', workspacePath: '.specdesk' }))
		await expect(engine.writeBatch([{ action: 'create', kind: 'note', data: {} }])).rejects.toMatchObject({ code: 'persistence.state_directory_rejected' })
	})

	it('maps each worktree and Workspace path to its own state directory, the same one every time', async () => {
		const project = await makeProject()
		const worktree = await project.worktree('a')
		const keys = [
			project.open(project.repo).stateDirectory,
			project.open(worktree).stateDirectory,
			project.open(project.repo, { workspacePath: 'other' }).stateDirectory,
		]
		expect(new Set(keys).size).toBe(3)
		expect(project.open(worktree).stateDirectory).toBe(keys[1])
	})
})
