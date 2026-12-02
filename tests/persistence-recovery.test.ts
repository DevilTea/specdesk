import { randomUUID } from 'node:crypto'
import { chmod, cp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { resourceJsonBytes, type FileNativePersistence, type PersistenceFaultPoint } from '../src/persistence'
import { crashImage, listFiles, makeStorageProject, type StorageProject } from './support/storage-project'
import { currentManifest, partitionNamed, partitionNameOf } from './support/workspace-layout'

/**
 * 儲存引擎的路徑安全和崩潰復原的邊界情況（P0-10 review 補強；D115、20 §7、23 §5.5）：
 *
 * - Workspace 路徑、集合目錄、狀態目錄的任何一層是符號連結都拒絕，寫入不會落到 worktree 外面，狀態目錄也
 *   不會經由連結跑進 Workspace；
 * - `journal.json` 和 `worktree.json` 原子寫入；讀不懂的日誌只要交易還沒開始套用就安全丟掉；
 * - 復原不依賴實例登記了哪些集合；
 * - 單檔寫入、建立、復原本身的崩潰；
 * - `recover()` 回報做了什麼，給 Git 操作前和「復原後補 commit」使用。
 */

const cleanup: string[] = []

afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

const makeProject = () => makeStorageProject(cleanup)

/** 呼叫 `open` 並回傳拋出的錯誤碼，成功時回傳 `'opened'`。 */
function openCode(open: () => unknown): unknown {
	try { open() }
	catch (error) { return (error as { code?: unknown }).code }
	return 'opened'
}

async function notePath(project: StorageProject, id: string, worktree = project.repo): Promise<string> {
	return join(worktree, '.specdesk', 'notes', `${id}.json`)
}

/** 在 `engine` 的狀態目錄放一筆未完成的交易：還原 `id` 的備份，日誌內容由 `journal` 給。 */
async function plantTransaction(engine: FileNativePersistence, project: StorageProject, id: string, journal: string, options: Readonly<{ applying?: boolean }> = {}): Promise<string> {
	const transaction = join(engine.stateDirectory, 'transactions', '0190a000-0000-4000-8000-000000000001')
	await mkdir(join(transaction, 'backup', 'notes'), { recursive: true })
	await writeFile(join(transaction, 'backup', 'notes', `${id}.json`), await readFile(await notePath(project, id)))
	await writeFile(join(transaction, 'journal.json'), journal)
	if (options.applying) await writeFile(join(transaction, 'APPLYING'), '')
	return transaction
}

function journalFor(id: string): string {
	return JSON.stringify({ format: 'specdesk-storage-journal/1', layout: 'v1', workspacePath: '.specdesk', entries: [{ path: `notes/${id}.json`, existed: true }] }, null, 2)
}

describe('symbolic links on the Workspace path (D115)', () => {
	it('refuses a Workspace folder that is a symbolic link, or that crosses one, at construction', async () => {
		const project = await makeProject()
		const worktree = join(project.base, 'linked')
		const outside = join(project.base, 'outside')
		await mkdir(join(outside, '.specdesk'), { recursive: true })
		await mkdir(worktree)
		await symlink('../outside', join(worktree, '.specdesk'))
		expect(openCode(() => project.open(worktree))).toBe('persistence.path_rejected')
		await symlink('../outside', join(worktree, 'specs'))
		expect(openCode(() => project.open(worktree, { workspacePath: 'specs/.specdesk' }))).toBe('persistence.path_rejected')
		expect(await listFiles(outside)).toEqual([])
	})

	it('refuses a Workspace folder that links into the data directory, so the state directory never ends up in the Workspace', async () => {
		const project = await makeProject()
		const worktree = join(project.base, 'into-data')
		await mkdir(worktree)
		await symlink(project.dataDirectory, join(worktree, '.specdesk'))
		expect(openCode(() => project.open(worktree))).toBe('persistence.path_rejected')
	})

	it('refuses reads and writes once the Workspace folder is replaced by a symbolic link after construction', async () => {
		const project = await makeProject()
		const worktree = await project.worktree('swapped')
		const engine = project.open(worktree)
		const note = await engine.collection('note').create({ title: 'inside' })
		const outside = join(project.base, 'outside')
		await cp(join(worktree, '.specdesk'), outside, { recursive: true })
		await rm(join(worktree, '.specdesk'), { recursive: true })
		await symlink(outside, join(worktree, '.specdesk'))
		const before = await listFiles(outside)
		await expect(engine.collection('note').read(note.id)).rejects.toMatchObject({ code: 'persistence.path_rejected' })
		await expect(engine.collection('note').create({ title: 'escaped' })).rejects.toMatchObject({ code: 'persistence.path_rejected' })
		await expect(engine.inspectWorkspace()).rejects.toMatchObject({ code: 'persistence.path_rejected' })
		expect(await listFiles(outside)).toEqual(before)
	})

	it('refuses a symbolic-link collection directory for reads and writes', async () => {
		const project = await makeProject()
		const worktree = await project.worktree('linked-notes')
		const outside = join(project.base, 'outside-notes')
		await mkdir(outside)
		await symlink(outside, join(worktree, '.specdesk', 'notes'))
		const notes = project.open(worktree).collection('note')
		await expect(notes.create({ title: 'x' })).rejects.toMatchObject({ code: 'persistence.path_rejected' })
		await expect(notes.list()).rejects.toMatchObject({ code: 'persistence.path_rejected' })
		expect(await listFiles(outside)).toEqual([])
	})

	it.each(['state directory', 'transactions directory', 'storage directory'] as const)('refuses a symbolic-link %s', async (which) => {
		const project = await makeProject()
		const engine = project.open(project.repo)
		await engine.recover()
		const elsewhere = join(project.base, 'elsewhere')
		const target = which === 'state directory' ? engine.stateDirectory : which === 'transactions directory' ? join(engine.stateDirectory, 'transactions') : join(engine.stateDirectory, '..')
		await cp(target, elsewhere, { recursive: true })
		await rm(target, { recursive: true })
		await symlink(elsewhere, target)
		await expect(engine.recover()).rejects.toMatchObject({ code: 'persistence.state_directory_rejected' })
		await expect(engine.writeBatch([{ action: 'create', kind: 'note', data: {} }])).rejects.toMatchObject({ code: 'persistence.state_directory_rejected' })
		expect(await listFiles(join(elsewhere))).not.toContainEqual(expect.stringMatching(/journal/u))
	})
})

describe('atomic journal and worktree.json', () => {
	it.each([
		['a truncated journal', (journal: string) => journal.slice(0, 20)],
		['an empty journal', () => ''],
	] as const)('discards %s whose transaction never started applying, instead of blocking', async (_label, damage) => {
		const project = await makeProject()
		const engine = project.open(project.repo)
		const note = await engine.collection('note').create({ title: 'A1' })
		const before = await readFile(await notePath(project, note.id))
		const transaction = await plantTransaction(engine, project, note.id, damage(journalFor(note.id)))
		const reopened = project.open(project.repo)
		expect(await reopened.recover()).toMatchObject({ discarded: 1, rolledBack: 0, changed: true })
		expect((await reopened.collection('note').read(note.id))?.data).toEqual({ title: 'A1' })
		expect(await readFile(await notePath(project, note.id))).toEqual(before)
		expect(await listFiles(transaction)).toEqual([])
		expect((await reopened.collection('note').update({ id: note.id, expectedRevision: note.revision, data: { title: 'A2' } })).ok).toBe(true)
	})

	it('keeps an unreadable journal and blocks when the transaction may have started applying', async () => {
		const project = await makeProject()
		const engine = project.open(project.repo)
		const note = await engine.collection('note').create({ title: 'A1' })
		const transaction = await plantTransaction(engine, project, note.id, journalFor(note.id).slice(0, 20), { applying: true })
		await expect(project.open(project.repo).collection('note').read(note.id)).rejects.toMatchObject({ code: 'persistence.recovery_failed' })
		expect((await listFiles(transaction)).sort()).toEqual(['APPLYING', 'backup/notes/' + `${note.id}.json`, 'journal.json'].sort())
	})

	it('recovers a crash while the journal is half-written: only its temporary file exists, so nothing was applied', async () => {
		const project = await makeProject()
		const notes = project.open(project.repo).collection('note')
		const a = await notes.create({ title: 'A1' })
		const image = crashImage(project.base, 'journal')
		const crashing: FileNativePersistence = project.open(project.repo, {
			async fault(point) {
				if (point !== 'transaction.journal_temporary_written' || image.captured) return
				await image.capture(join(project.repo, '.specdesk'), crashing.stateDirectory)
				throw new Error('simulated crash')
			},
		})
		await crashing.writeBatch([{ action: 'update', kind: 'note', id: a.id, expectedRevision: a.revision, data: { title: 'A2' } }]).catch(() => undefined)
		await image.restore()
		const transactions = await listFiles(join(crashing.stateDirectory, 'transactions'))
		expect(transactions.some(name => /\/\.journal\.json\.specdesk-.*\.tmp$/u.test(name))).toBe(true)
		expect(transactions.some(name => name.endsWith('/journal.json'))).toBe(false)
		const reopened = project.open(project.repo)
		expect(await reopened.recover()).toMatchObject({ discarded: 1, rolledBack: 0 })
		expect((await reopened.collection('note').read(a.id))?.data).toEqual({ title: 'A1' })
		expect(await listFiles(join(reopened.stateDirectory, 'transactions'))).toEqual([])
	})

	it('rewrites an empty worktree.json when no transaction is pending', async () => {
		const project = await makeProject()
		const worktree = await project.worktree('empty-owner')
		const engine = project.open(worktree)
		await mkdir(engine.stateDirectory, { recursive: true })
		await writeFile(join(engine.stateDirectory, 'worktree.json'), '')
		expect((await engine.collection('note').create({ title: 'x' })).id).toBeTruthy()
		expect(JSON.parse(await readFile(join(engine.stateDirectory, 'worktree.json'), 'utf8'))).toEqual({ worktreeRoot: engine.worktreeRoot, workspacePath: '.specdesk' })
	})

	it('refuses an empty worktree.json while a transaction is pending, since it cannot tell whose journal that is', async () => {
		const project = await makeProject()
		const engine = project.open(project.repo)
		const note = await engine.collection('note').create({ title: 'A1' })
		await plantTransaction(engine, project, note.id, journalFor(note.id))
		await writeFile(join(engine.stateDirectory, 'worktree.json'), '')
		await expect(project.open(project.repo).collection('note').read(note.id)).rejects.toMatchObject({ code: 'persistence.recovery_failed' })
	})
})

describe('recovery does not depend on registered collections', () => {
	it('lets an instance without the collection roll back another instance\'s pending transaction', async () => {
		const project = await makeProject()
		const engine = project.open(project.repo)
		const note = await engine.collection('note').create({ title: 'A1' })
		const path = await notePath(project, note.id)
		const original = await readFile(path)
		await plantTransaction(engine, project, note.id, journalFor(note.id), { applying: true })
		await writeFile(path, '{"half":"applied"}\n')
		const bare = project.open(project.repo, { collections: [] })
		expect(await bare.recover()).toMatchObject({ rolledBack: 1 })
		expect(await readFile(path)).toEqual(original)
	})

	it('refuses a journal path that is not structurally safe', async () => {
		const project = await makeProject()
		const engine = project.open(project.repo)
		const note = await engine.collection('note').create({ title: 'A1' })
		const transaction = await plantTransaction(engine, project, note.id, JSON.stringify({ format: 'specdesk-storage-journal/1', layout: 'v1', workspacePath: '.specdesk', entries: [{ path: '../outside.json', existed: false }] }))
		await expect(project.open(project.repo, { collections: [] }).recover()).rejects.toMatchObject({ code: 'persistence.recovery_failed' })
		expect(await listFiles(transaction)).toContain('journal.json')
	})

	it('sweeps temporary files anywhere in the Workspace, also in directories no collection registers', async () => {
		const project = await makeProject()
		const workspace = join(project.repo, '.specdesk')
		const leftovers = ['notes/.a.json.specdesk-11111111-1111-4111-8111-111111111111.tmp', 'other/deep/.b.json.specdesk-22222222-2222-4222-8222-222222222222.tmp']
		for (const leftover of leftovers) {
			await mkdir(join(workspace, leftover, '..'), { recursive: true })
			await writeFile(join(workspace, leftover), 'partial')
		}
		await writeFile(join(workspace, 'other', 'keep.tmp'), 'not ours')
		expect(await project.open(project.repo, { collections: [] }).recover()).toMatchObject({ temporaryFilesRemoved: 2, changed: true })
		const files = await listFiles(workspace)
		for (const leftover of leftovers) expect(files).not.toContain(leftover)
		expect(files).toContain('other/keep.tmp')
	})
})

describe('single-file writes', () => {
	it.each([
		['before rename', 'file.before_rename', 'old'],
		['after rename', 'file.after_rename', 'new'],
	] as const)('leaves a whole old or new file after a crash %s', async (_label, point, expected) => {
		const project = await makeProject()
		const notes = project.open(project.repo).collection('note')
		const note = await notes.create({ title: 'old' })
		const path = await notePath(project, note.id)
		const image = crashImage(project.base, 'single')
		let armed = true
		const crashing = project.open(project.repo, {
			async fault(hit: PersistenceFaultPoint) {
				if (!armed || hit !== point) return
				armed = false
				await image.capture(join(project.repo, '.specdesk'))
				throw new Error('simulated crash')
			},
		})
		await crashing.collection('note').update({ id: note.id, expectedRevision: note.revision, data: { title: 'new' } }).catch(() => undefined)
		await image.restore()
		const reopened = project.open(project.repo)
		await reopened.recover()
		expect(await readFile(path)).toEqual(resourceJsonBytes({ id: note.id, title: expected }))
		expect((await listFiles(join(project.repo, '.specdesk'))).filter(name => name.endsWith('.tmp'))).toEqual([])
	})

	it.each(['file.before_rename', 'file.after_rename'] as const)('restores the prior bytes when an update or create fails in this process at %s', async (point) => {
		const project = await makeProject()
		let armed = false
		const engine = project.open(project.repo, {
			fault(hit) {
				if (armed && hit === point) {
					armed = false
					throw new Error('injected')
				}
			},
		})
		const notes = engine.collection('note')
		const note = await notes.create({ title: 'A1' })
		const path = await notePath(project, note.id)
		const before = await readFile(path)
		armed = true
		await expect(notes.update({ id: note.id, expectedRevision: note.revision, data: { title: 'A2' } })).rejects.toMatchObject({ code: 'persistence.write_failed' })
		expect(await readFile(path)).toEqual(before)
		armed = true
		await expect(notes.create({ title: 'new' })).rejects.toMatchObject({ code: 'persistence.write_failed' })
		expect(await listFiles(join(project.repo, '.specdesk', 'notes'))).toEqual([`${note.id}.json`])
	})

	it('does not overwrite an out-of-band file that appears at the new resource\'s path during create', async () => {
		const project = await makeProject()
		const external = Buffer.from('external bytes')
		let target: string | undefined
		const engine = project.open(project.repo, {
			async fault(point, details) {
				if (point === 'file.before_rename' && details.path?.startsWith('notes/') && !target) {
					target = join(project.repo, '.specdesk', details.path)
					await writeFile(target, external)
				}
			},
		})
		await expect(engine.collection('note').create({ title: 'x' })).rejects.toMatchObject({ code: 'persistence.resource_exists' })
		expect(await readFile(target!)).toEqual(external)
	})

	it('rejects a file transaction that names a path twice, before touching anything', async () => {
		const project = await makeProject()
		const engine = project.open(project.repo)
		const before = await listFiles(join(project.repo, '.specdesk'))
		await expect(engine.withLock(() => engine.applyFileTransaction([
			{ path: 'workspace.json', bytes: Buffer.from('{}\n') },
			{ path: 'workspace.json' },
		], 'test'))).rejects.toMatchObject({ code: 'persistence.path_rejected' })
		expect(await listFiles(join(project.repo, '.specdesk'))).toEqual(before)
		expect(await listFiles(join(engine.stateDirectory, 'transactions'))).toEqual([])
	})
})

describe('crash during recovery, and recover()', () => {
	it('recovers again after a crash part-way through recovery', async () => {
		const project = await makeProject()
		const notes = project.open(project.repo).collection('note')
		const a = await notes.create({ title: 'A1' })
		const b = await notes.create({ title: 'B1' })
		const workspace = join(project.repo, '.specdesk')
		const before = await listFiles(workspace)
		const aBefore = await readFile(await notePath(project, a.id))
		const bBefore = await readFile(await notePath(project, b.id))

		const first = crashImage(project.base, 'during-batch')
		const crashing: FileNativePersistence = project.open(project.repo, {
			async fault(point) {
				if (point !== 'transaction.before_commit' || first.captured) return
				await first.capture(workspace, crashing.stateDirectory)
				throw new Error('simulated crash')
			},
		})
		await crashing.writeBatch([
			{ action: 'update', kind: 'note', id: a.id, expectedRevision: a.revision, data: { title: 'A2' } },
			{ action: 'update', kind: 'note', id: b.id, expectedRevision: b.revision, data: { title: 'B2' } },
			{ action: 'create', kind: 'note', data: { title: 'C' } },
		]).catch(() => undefined)
		await first.restore()

		// 復原還原了第一個檔案之後再崩潰一次。
		const second = crashImage(project.base, 'during-recovery')
		const recovering: FileNativePersistence = project.open(project.repo, {
			async fault(point, details) {
				if (point !== 'recovery.after_restore' || details.index !== 0 || second.captured) return
				await second.capture(workspace, recovering.stateDirectory)
				throw new Error('simulated crash')
			},
		})
		await expect(recovering.recover()).rejects.toMatchObject({ code: 'persistence.recovery_failed' })
		await second.restore()

		const reopened = project.open(project.repo)
		expect(await reopened.recover()).toMatchObject({ rolledBack: 1, changed: true })
		expect(await listFiles(workspace)).toEqual(before)
		expect(await readFile(await notePath(project, a.id))).toEqual(aBefore)
		expect(await readFile(await notePath(project, b.id))).toEqual(bBefore)
	})

	it('reports what it did, and nothing on a clean worktree', async () => {
		const project = await makeProject()
		const engine = project.open(project.repo)
		const note = await engine.collection('note').create({ title: 'A1' })
		const path = await notePath(project, note.id)
		await plantTransaction(engine, project, note.id, journalFor(note.id), { applying: true })
		await writeFile(path, '{"half":"applied"}\n')
		expect(await engine.recover()).toEqual({ rolledBack: 1, committed: 0, discarded: 0, temporaryFilesRemoved: 0, changed: true })
		expect(await engine.recover()).toEqual({ rolledBack: 0, committed: 0, discarded: 0, temporaryFilesRemoved: 0, changed: false })
	})
})

describe('temporary-file sweep and recovery bookkeeping (review round 2)', () => {
	it.skipIf(process.getuid?.() === 0)('skips an unreadable directory with a warning instead of blocking reads, writes and recover()', async () => {
		const project = await makeProject()
		const worktree = await project.worktree('unreadable')
		const junk = join(worktree, '.specdesk', 'junk')
		await mkdir(junk)
		await chmod(junk, 0o000)
		try {
			const engine = project.open(worktree)
			expect((await engine.inspectWorkspace()).inspection.state).toBe('current')
			expect((await engine.collection('note').create({ title: 'x' })).id).toBeTruthy()
			expect(await engine.recover()).toMatchObject({ rolledBack: 0 })
		}
		finally {
			await chmod(junk, 0o755)
		}
	})

	it('reports an implicit recovery done by an earlier read on the next recover(), once', async () => {
		const project = await makeProject()
		const worktree = await project.worktree('implicit')
		const engine = project.open(worktree)
		const note = await engine.collection('note').create({ title: 'A1' })
		const path = await notePath(project, note.id, worktree)
		const original = await readFile(path)
		await plantTransaction(engine, { ...project, repo: worktree }, note.id, journalFor(note.id), { applying: true })
		await writeFile(path, '{"half":"applied"}\n')
		// 例如 Workbench 的讀取比啟動程式的 recover() 先到。
		await project.open(worktree).inspectWorkspace()
		expect(await readFile(path)).toEqual(original)
		expect(await project.open(worktree).recover()).toMatchObject({ rolledBack: 1, changed: true })
		expect(await project.open(worktree).recover()).toMatchObject({ rolledBack: 0, changed: false })
	})

	it('never descends into .git when the Workspace is the worktree root', async () => {
		const project = await makeProject()
		const temporary = '.x.json.specdesk-11111111-1111-4111-8111-111111111111.tmp'
		await writeFile(join(project.repo, '.git', temporary), 'not the engine')
		await writeFile(join(project.repo, temporary), 'engine leftover')
		expect(await project.open(project.repo, { workspacePath: '' }).recover()).toMatchObject({ temporaryFilesRemoved: 1 })
		expect(await listFiles(join(project.repo, '.git'))).toContain(temporary)
		expect(await listFiles(project.repo)).not.toContain(temporary)
	})

	it('never descends into a nested repository or worktree, so another engine\'s in-flight temporary files survive', async () => {
		const project = await makeProject()
		const workspace = join(project.repo, '.specdesk')
		const temporary = '.y.json.specdesk-22222222-2222-4222-8222-222222222222.tmp'
		await mkdir(join(workspace, 'nested-worktree'), { recursive: true })
		await writeFile(join(workspace, 'nested-worktree', '.git'), 'gitdir: elsewhere\n')
		await writeFile(join(workspace, 'nested-worktree', temporary), 'inner engine')
		await mkdir(join(workspace, 'nested-repo', '.git'), { recursive: true })
		await writeFile(join(workspace, 'nested-repo', temporary), 'inner engine')
		expect(await project.open(project.repo).recover()).toMatchObject({ temporaryFilesRemoved: 0 })
		expect(await listFiles(workspace)).toEqual(expect.arrayContaining([`nested-worktree/${temporary}`, `nested-repo/${temporary}`]))
	})

	it('does not count a leftover .cleanup-* directory as a pending transaction', async () => {
		const project = await makeProject()
		const worktree = await project.worktree('cleanup-left')
		const engine = project.open(worktree)
		await engine.recover()
		await mkdir(join(engine.stateDirectory, 'transactions', '.cleanup-0190a000-0000-4000-8000-00000000000a'))
		await writeFile(join(engine.stateDirectory, 'worktree.json'), '')
		await project.open(worktree).recover()
		expect(JSON.parse(await readFile(join(engine.stateDirectory, 'worktree.json'), 'utf8'))).toMatchObject({ workspacePath: '.specdesk' })
		expect(await listFiles(join(engine.stateDirectory, 'transactions'))).toEqual([])
	})

	it('blocks, and keeps the transaction, when APPLYING exists but the journal is missing', async () => {
		const project = await makeProject()
		const engine = project.open(project.repo)
		const note = await engine.collection('note').create({ title: 'A1' })
		const path = await notePath(project, note.id)
		const transaction = await plantTransaction(engine, project, note.id, '', { applying: true })
		await rm(join(transaction, 'journal.json'))
		await writeFile(path, '{"half":"applied"}\n')
		await expect(project.open(project.repo).recover()).rejects.toMatchObject({ code: 'persistence.recovery_failed' })
		await expect(project.open(project.repo).collection('note').read(note.id)).rejects.toMatchObject({ code: 'persistence.recovery_failed' })
		expect(await listFiles(transaction)).toContain('APPLYING')
		expect(await readFile(path, 'utf8')).toBe('{"half":"applied"}\n')
	})
})

// 原本在 tests/workspace-selection.test.ts（以 Access presets 檔案為對象）；Workspace 選擇的程式碼和 Access presets 檔案拿掉之後
// 移到這裡，改用 manifest。
describe('recovery refuses a journal not written for the Workspace layout, and keeps it', () => {
	/** Workspace 裡每個檔案的內容，用來確認沒有任何寫入。 */
	async function snapshot(root: string): Promise<Record<string, string>> {
		const files: Record<string, string> = {}
		for (const path of await listFiles(root)) files[path] = (await readFile(join(root, path))).toString('base64')
		return files
	}

	/** 一筆未完成（沒有 COMMITTED）的交易：備份把 manifest 還原成預設 Partition 叫 `restored` 的版本，日誌的格式由 `journal` 給。 */
	async function pendingJournal(engine: FileNativePersistence, journal: (entries: unknown[]) => unknown): Promise<string> {
		const directory = join(engine.stateDirectory, 'transactions', randomUUID())
		await mkdir(join(directory, 'backup'), { recursive: true })
		await writeFile(join(directory, 'backup', 'workspace.json'), resourceJsonBytes(currentManifest(partitionNamed('restored'))))
		await writeFile(join(directory, 'journal.json'), JSON.stringify(journal([{ path: 'workspace.json', existed: true }])))
		return directory
	}

	for (const [name, format] of [
		['the { layout, entries } format of the uiux engine', (entries: unknown[]) => ({ layout: 'v5', entries })],
		['the { changes } format of an older uiux layout', (entries: unknown[]) => ({ changes: entries })],
		['another layout', (entries: unknown[]) => ({ format: 'specdesk-storage-journal/1', layout: 'legacy', workspacePath: '.specdesk', entries })],
	] as const) {
		it(name, async () => {
			const project = await makeProject()
			const root = join(project.repo, '.specdesk')
			const engine = project.open(project.repo)
			// 第一次操作建立狀態目錄和它的 worktree.json。
			await engine.inspectWorkspace()
			const transaction = await pendingJournal(engine, format)
			const before = await snapshot(root)
			await expect(engine.inspectWorkspace()).rejects.toMatchObject({ code: 'persistence.recovery_failed' })
			await expect(engine.withLock(async () => undefined)).rejects.toMatchObject({ code: 'persistence.recovery_failed' })
			expect(await listFiles(transaction)).toContain('journal.json')
			expect(await snapshot(root)).toEqual(before)
		})
	}

	it('recovers a journal of its own layout, which is what it writes', async () => {
		const project = await makeProject()
		const root = join(project.repo, '.specdesk')
		const seen: unknown[] = []
		const engine = project.open(project.repo, {
			async fault(point) {
				if (point !== 'transaction.before_apply') return
				const directory = join(engine.stateDirectory, 'transactions')
				for (const name of await listFiles(directory)) {
					if (name.endsWith('journal.json')) seen.push(JSON.parse(await readFile(join(directory, name), 'utf8')))
				}
			},
		})
		await engine.withLock(() => engine.applyFileTransaction([{ path: 'workspace.json', bytes: resourceJsonBytes(currentManifest(partitionNamed('written'))) }], 'test'))
		expect(seen).toEqual([{ format: 'specdesk-storage-journal/1', layout: 'v1', workspacePath: '.specdesk', entries: [{ path: 'workspace.json', existed: true }] }])
		// 日誌從來不在 Workspace 裡。
		expect(await listFiles(root)).toEqual(['workspace.json'])

		const transaction = await pendingJournal(engine, entries => ({ format: 'specdesk-storage-journal/1', layout: 'v1', workspacePath: '.specdesk', entries }))
		const own = project.open(project.repo)
		expect(partitionNameOf((await own.workspace.read('workspace'))?.resource)).toBe('restored')
		expect(await listFiles(transaction)).toEqual([])
	})
})
