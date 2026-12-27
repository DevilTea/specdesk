import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import { resourceJsonBytes, type FileNativePersistence } from '../src/persistence/file-native'
import { CONTENT_RESTRICTION_CODES, type ContentRestrictionCode, type MergeError } from '../src/platform/change-sets/merge'
import { ChangeSetError, type ChangeSetStore } from '../src/platform/change-sets/store'
import type { ProjectService } from '../src/platform/projects/service'
import { applySemanticBatch } from '../src/platform/semantic/batch'
import type { WorkspaceManifest } from '../src/domain/workspace/schema'
import { projectDataLayout } from '../src/server/projects/layout'
import { createWorkspaceValidationService } from '../src/server/projects/workspace-validation'
import { TEST_DATABASE_KINDS } from './support/database'
import { CLI, editNote, GIT_HEAVY_MS, pushTo, RELEASE, setModules, useBranchMergesSuite, type Harness, type Opened } from './support/branch-merges-suite'
import { git } from './support/git'

// `validate_change_set` 說「內容不會擋」（`mergeBlocked: false`）時，merge 就不能因為內容拒絕（22 §3「事先看 merge 會不會被內容擋下」）。merge 看內容的限制每一種都做一次
// 真的 merge，再看 validate 說什麼：不是 false，而且列出的就是 merge 拒絕的那幾筆。新增看內容的診斷碼時（`MERGE_RESTRICTION_SCOPE`），這裡沒有對應的例子就過不了型別檢查。

vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

type Case = Readonly<{
	/** 準備一個會因為這個原因被拒絕的變更集，回傳它的 ID。 */
	prepare: (h: Harness) => Promise<string>
	/** validate 要列出的、擋 merge 的診斷：[診斷碼, 檔案, 位置]。 */
	listed: readonly (readonly [string, string | undefined, unknown])[]
}>

describe.each(TEST_DATABASE_KINDS)('the content restrictions of a merge on %s', (kind) => {
	const { state, refusal, quietly, harness } = useBranchMergesSuite(kind)
	let projects: ProjectService
	let store: ChangeSetStore
	beforeAll(() => { ({ projects, store } = state()) })

	const validate = (h: Harness, id: string) => createWorkspaceValidationService({ changeSets: () => h.service, merges: () => h.merges, waitMs: 20_000 }).validate(h.projectId, id, h.admin, { wait: true })
	const blockingOf = (report: Awaited<ReturnType<typeof validate>>) => report.diagnostics.filter(item => item.blocksMerge)

	async function written(h: Harness, run: (engine: FileNativePersistence) => Promise<void>): Promise<string> {
		const opened = await h.service.open(h.projectId, { title: '修改' }, h.admin)
		await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run })
		return opened.id
	}

	/** 開在 release 上、核准好的變更集（這個專案的設定讓它直接 merge 進去）。 */
	async function onRelease(h: Harness): Promise<string> {
		const opened = await h.service.open(h.projectId, { title: '修改', targetBranch: RELEASE }, h.admin)
		const { changeSet } = await h.service.write(h.projectId, opened.id, h.admin, { categories: ['config'], run: engine => setModules(engine, ['ui']) })
		await h.service.markReady(h.projectId, opened.id, h.admin)
		await h.approvals.approve(h.projectId, opened.id, { writeSequence: changeSet.writeSequence, targetGeneration: changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		return opened.id
	}

	/** 改寫 manifest，不經過設定的驗證；`unexpected` 是設定不認得的欄位。 */
	const manifestWith = (extra: Readonly<{ unexpected?: true }>) => async (engine: FileNativePersistence) => {
		const current = (await engine.workspace.read('workspace'))!
		const known: Record<string, unknown> = { ...current.resource }
		delete known.unexpected
		const result = await engine.workspace.compareAndSwap({ key: 'workspace', expectedRevision: current.revision, resource: { ...known, ...extra } as unknown as WorkspaceManifest })
		if (!result.ok) throw new Error('revision conflict')
	}

	/** 繞過服務在變更集的 ref 上接一個 commit（服務不會這樣寫；這些檢查是最後一道防線）。 */
	function bypass(h: Harness, id: string, change: (worktree: string) => void): void {
		const worktree = join(projectDataLayout(h.home, h.projectId).worktrees, id)
		change(worktree)
		git(worktree, 'add', '-A')
		git(worktree, 'commit', '-q', '-m', 'outside the service')
		git(h.clone, 'update-ref', `refs/specdesk/change-sets/${id}`, git(worktree, 'rev-parse', 'HEAD').trim())
	}

	/** release 上有人直接 push 了修改，所以分支合併開出合併變更集（D180）。 */
	async function mergeChangeSet(h: Harness): Promise<Readonly<{ id: string; external: string }>> {
		const external = pushTo(h.remote, RELEASE, workTree => editNote(workTree, 'Pushed'))
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		return { id: opened.changeSet.id, external }
	}

	const CASES: Readonly<Record<ContentRestrictionCode | 'approval.unknown_resource', Case>> = {
		'merge.invalid_result': {
			prepare: h => written(h, manifestWith({ unexpected: true })),
			listed: [['workspace.unknown_field', 'workspace.json', '/unexpected']],
		},
		'merge.new_contradiction': {
			prepare: async (h) => {
				const role = (await projects.listRoles(h.projectId, CLI)).find(item => item.id === h.settingsRole)!
				await projects.updateRole(h.projectId, h.settingsRole, { permissions: [...role.permissions, 'semantic.write'] }, CLI)
				return written(h, async (engine) => {
					await applySemanticBatch(engine, { operations: [
						{ op: 'create', kind: 'noun', data: { key: 'count', title: '數量', definition: '數量。', type: { type: 'integer', min: '0', max: '9' } } },
						{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
						{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '下一個。', expression: { formulas: { next: { type: { type: 'integer', min: '0', max: '9' }, expression: { op: 'add', args: [{ noun: 'count' }, { literal: { type: 'integer', value: '1' } }] } } } } } },
					] })
				})
			},
			listed: [['formula.result_out_of_range', expect.stringMatching(/^semantic\/rules\//u) as string, expect.stringMatching(/^\/expression\/formulas\//u)]],
		},
		'merge.outside_workspace': {
			prepare: async (h) => {
				const id = await written(h, engine => setModules(engine, ['ui']))
				bypass(h, id, worktree => writeFileSync(join(worktree, 'outside.txt'), 'not specdesk\n'))
				return id
			},
			listed: [['merge.outside_workspace', undefined, '/']],
		},
		'merge.empty': {
			prepare: async h => (await h.service.open(h.projectId, { title: '空的' }, h.admin)).id,
			listed: [['merge.empty', undefined, '/']],
		},
		'merge.source_merged': {
			prepare: async (h) => {
				const { id, external } = await mergeChangeSet(h)
				// 有人繞過服務把 release 直接 merge 進 main（fast-forward）。
				git(h.remote.workTree, 'push', '-q', 'origin', `${external}:refs/heads/main`)
				return id
			},
			listed: [['merge.source_merged', undefined, '/']],
		},
		'merge.outside_conflict': {
			prepare: async (h) => {
				pushTo(h.remote, RELEASE, workTree => writeFileSync(join(workTree, 'NOTES.md'), 'release\n'))
				const { id } = await mergeChangeSet(h)
				pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, 'NOTES.md'), 'main\n'))
				return id
			},
			listed: [['merge.outside_conflict', undefined, '/']],
		},
		'merge.content_lost': {
			prepare: async (h) => {
				const { id } = await mergeChangeSet(h)
				const record = (await store.get(h.projectId, id))!
				await store.recordRebuilt(h.projectId, id, { baseCommit: record.baseCommit, headCommit: record.headCommit, source: 'none', contentLost: true, contentReset: true, lostReason: 'no_backup', conflicts: [], syncCount: record.syncCount, ignoredPaths: [], droppedConflicts: [], salvagedPath: null, salvaged: false, backupCommit: null, backupSequence: null, foreignBackup: null })
				return id
			},
			listed: [['merge.content_lost', undefined, '/']],
		},
		'approval.unknown_resource': {
			prepare: async (h) => {
				pushTo(h.remote, RELEASE, workTree => writeFileSync(join(workTree, '.specdesk', 'stray.json'), '{}\n'))
				return (await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened).changeSet.id
			},
			listed: [['approval.unknown_resource', 'stray.json', '/']],
		},
	}

	it('has an example for every restriction that looks at the content', () => {
		expect(Object.keys(CASES).filter(code => code.startsWith('merge.')).sort()).toEqual([...CONTENT_RESTRICTION_CODES].sort())
	})

	it.each(Object.entries(CASES))('never says the content does not block when the merge refuses with %s, and lists the same problems (22 §3, D472)', async (code, { prepare, listed }) => {
		const h = await harness()
		const id = await prepare(h)
		// merge 先做：它會先同步到目標分支的最新狀態，validate 之後比的就是同一個 base。主張還在背景算時先回還沒算完，再按一次。
		const refused = await vi.waitFor(async () => {
			const error = await quietly(() => refusal(h.merges.merge(h.projectId, id, h.admin))) as MergeError
			expect(error.diagnostics.map(item => item.code)).toContain(code)
			return error
		}, { timeout: 20_000 })
		const report = await validate(h, id)
		expect(report.mergeBlocked).toBe(true)
		const blocking = blockingOf(report)
		expect(blocking.map(item => [item.code, item.file, item.path])).toEqual(listed)
		expect(report.summary.errors).toBe(blocking.filter(item => item.level === 'error').length)
		// 說明和 merge 的是同一句。
		for (const item of blocking) expect(refused.diagnostics).toContainEqual(expect.objectContaining({ code: item.code, message: item.message }))
	}, GIT_HEAVY_MS)

	it('says the settings problem was there before when the target branch has it, and that the content does not block once it is fixed (22 §3, D225)', async () => {
		const h = await harness()
		const manifest = '.specdesk/workspace.json'
		pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, manifest), `${JSON.stringify({ ...JSON.parse(git(h.remote.path, 'show', `main:${manifest}`)) as object, unexpected: true }, null, '\t')}\n`))
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		const id = await written(h, engine => setModules(engine, ['ui']))
		const before = await validate(h, id)
		expect(before).toMatchObject({ mergeBlocked: true, preExisting: { errors: 1 } })
		expect(blockingOf(before)).toEqual([expect.objectContaining({ code: 'workspace.unknown_field', preExisting: true })])
		await h.service.write(h.projectId, id, h.admin, { categories: ['config'], run: manifestWith({}) })
		expect(await validate(h, id)).toMatchObject({ mergeBlocked: false, summary: { errors: 0 } })
		const refused = await quietly(() => refusal(h.merges.merge(h.projectId, id, h.admin))) as MergeError
		// 內容不擋了；還擋著的都不是看內容的（這個專案的設定也不讓變更集直接進 main）。
		expect(refused.diagnostics.map(item => item.code)).toEqual(['merge.draft', 'merge.direction', 'merge.approvals', 'approval.category_unsatisfied'])
	}, GIT_HEAVY_MS)

	it.each([
		['is gone', (path: string) => rmSync(path)],
		['is not JSON', (path: string) => writeFileSync(path, 'not json\n')],
		['has another schema version', (path: string) => writeFileSync(path, '{ "schemaVersion": 999 }\n')],
	])('refuses to validate instead of saying the content does not block when the Workspace manifest %s (D62)', async (_name, change) => {
		const h = await harness()
		const id = await written(h, engine => setModules(engine, ['ui']))
		bypass(h, id, worktree => change(join(worktree, '.specdesk', 'workspace.json')))
		await expect(quietly(() => validate(h, id))).rejects.toMatchObject({ code: expect.stringMatching(/^workspace\./u) })
	}, GIT_HEAVY_MS)

	it('blocks on something only Git has, not the files of the change set: a submodule on the target branch (22 §3)', async () => {
		const h = await harness()
		pushTo(h.remote, RELEASE, (workTree) => {
			const nested = join(workTree, '.specdesk/semantic/features/sub')
			mkdirSync(nested, { recursive: true })
			git(nested, 'init', '-q')
			git(nested, 'commit', '-q', '--allow-empty', '-m', 'nested')
		})
		await quietly(() => h.fetcher.fetchNow(h.projectId))
		const id = await onRelease(h)
		const report = await validate(h, id)
		expect(report).toMatchObject({ mergeBlocked: true, preExisting: { errors: 1 } })
		expect(blockingOf(report)).toEqual([expect.objectContaining({ level: 'error', file: 'semantic/features/sub', preExisting: true })])
		const refused = await quietly(() => refusal(h.merges.merge(h.projectId, id, h.admin))) as MergeError
		expect(refused.diagnostics.map(item => item.code)).toEqual(['merge.invalid_result', blockingOf(report)[0]!.code])
	}, GIT_HEAVY_MS)

	it('does not block on a file left in the worktree that no write committed, and says where it is; the merge goes through', async () => {
		const h = await harness()
		const id = await onRelease(h)
		const rules = join(projectDataLayout(h.home, h.projectId).worktrees, id, '.specdesk/semantic/rules')
		mkdirSync(rules, { recursive: true })
		writeFileSync(join(rules, '.DS_Store'), 'x')
		const report = await validate(h, id)
		expect(report).toMatchObject({ mergeBlocked: false })
		expect(report.diagnostics).toEqual([expect.objectContaining({ file: 'semantic/rules/.DS_Store', uncommitted: true })])
		expect(blockingOf(report)).toEqual([])
		expect((await h.merges.merge(h.projectId, id, h.admin)).changeSet.state).toBe('merged')
	}, GIT_HEAVY_MS)

	it('does not know without a base, but still marks the committed error that blocks; without the head either it marks nothing (D547)', async () => {
		const h = await harness()
		const id = await onRelease(h)
		const rule = '.specdesk/semantic/rules'
		bypass(h, id, (worktree) => {
			mkdirSync(join(worktree, rule), { recursive: true })
			writeFileSync(join(worktree, rule, 'committed.txt'), 'x')
		})
		// merge 會先把 ref 上的 commit 收進資料庫的紀錄，再因為這個檔案拒絕。
		expect((await quietly(() => refusal(h.merges.merge(h.projectId, id, h.admin))) as MergeError).diagnostics.map(item => item.code)).toContain('merge.invalid_result')
		expect(await validate(h, id)).toMatchObject({ mergeBlocked: true })
		writeFileSync(join(projectDataLayout(h.home, h.projectId).worktrees, id, rule, '.DS_Store'), 'x')
		const { database } = state()
		await database.db.updateTable('change_sets').set({ base_commit: '0'.repeat(40) }).where('id', '=', id).execute()
		const lost = await quietly(() => validate(h, id))
		expect(lost).toMatchObject({ mergeBlocked: null, base: null, preExisting: null })
		expect(lost.diagnostics.map(item => [item.file, item.blocksMerge === true, item.uncommitted === true])).toEqual([
			['semantic/rules/committed.txt', true, false],
			['semantic/rules/.DS_Store', false, true],
		])
		await database.db.updateTable('change_sets').set({ head_commit: '0'.repeat(40) }).where('id', '=', id).execute()
		const neither = await quietly(() => validate(h, id))
		expect(neither).toMatchObject({ mergeBlocked: null, base: null, summary: { errors: 2 } })
		expect(blockingOf(neither)).toEqual([])
	}, GIT_HEAVY_MS)

	// 讀索引和看 merge 的其他檢查是分開讀的：中間 base 換了，不能拿舊的內容和新的 base 湊成「不會擋」。
	it('reads again when the change set moved to another base in the middle, and does not know when it keeps moving', async () => {
		const h = await harness()
		const id = await onRelease(h)
		const broken = '01890a5d-ac96-774b-bcce-b302099a8057'
		const scenario = (demonstrates: string) => resourceJsonBytes({ id: broken, title: '送出', given: [], when: [{ text: [{ text: '送出' }] }], then: [{ text: [{ text: '看到結果' }] }], demonstrates: [demonstrates] })
		let moves = 0
		/** 目標分支前進一次，變更集同步過去；內容一直是壞的（指向不存在的節點），只有一開始不是。 */
		const move = async () => {
			moves += 1
			pushTo(h.remote, RELEASE, (workTree) => {
				mkdirSync(join(workTree, '.specdesk/semantic/scenarios'), { recursive: true })
				writeFileSync(join(workTree, `.specdesk/semantic/scenarios/${broken}.json`), scenario(`01890a5d-ac96-774b-bcce-b3020000000${moves}`))
			})
			await quietly(() => h.fetcher.fetchNow(h.projectId))
			await h.service.sync(h.projectId, id, h.admin)
		}
		/** 索引讀好之後目標分支才前進，最多 `times` 次。 */
		const moving = (times: number) => {
			let left = times
			return createWorkspaceValidationService({ merges: () => h.merges, changeSets: () => ({ ...h.service, compareIndexes: async (...given: Parameters<typeof h.service.compareIndexes>) => {
				const found = await h.service.compareIndexes(...given)
				if (left-- > 0) await move()
				return found
			} }) }).validate(h.projectId, id, h.admin)
		}
		const once = await moving(1)
		expect(once).toMatchObject({ mergeBlocked: true, base: (await h.service.view(h.projectId, id, h.admin)).baseCommit })
		expect(blockingOf(once)).toEqual([expect.objectContaining({ code: 'validation.target_missing', preExisting: true })])
		const always = await moving(Number.POSITIVE_INFINITY)
		expect(always.mergeBlocked).toBeNull()
		expect(blockingOf(always)).toEqual([])
		expect(always.diagnostics).toContainEqual(expect.objectContaining({ code: 'validation.merge_unknown', message: expect.stringContaining('kept changing') as string }))
	}, GIT_HEAVY_MS)

	it('still answers, without saying whether the content blocks, when Git fails while it reads the merge\'s own checks', async () => {
		const h = await harness()
		const id = await onRelease(h)
		const failing = async () => { throw new ChangeSetError('change_set.git_failed', 'Git failed. Nothing was merged; try again.') }
		const report = await createWorkspaceValidationService({ changeSets: () => h.service, merges: () => ({ ...h.merges, contentRestrictions: failing }) }).validate(h.projectId, id, h.admin)
		expect(report).toMatchObject({ mergeBlocked: null, summary: { errors: 0 } })
		expect(report.diagnostics).toEqual([expect.objectContaining({ code: 'validation.merge_unknown', level: 'advisory', message: expect.not.stringContaining('merged;') as string })])
		// 豁免看不出來時，矛盾不說會擋，也不說不會擋。
		const contradicting = await CASES['merge.new_contradiction'].prepare(h)
		const unwaived = await createWorkspaceValidationService({ changeSets: () => h.service, merges: () => ({ ...h.merges, waivedContradictions: failing }), waitMs: 20_000 }).validate(h.projectId, contradicting, h.admin, { wait: true })
		expect(unwaived.mergeBlocked).toBeNull()
		expect(blockingOf(unwaived)).toEqual([])
		expect(unwaived.diagnostics.map(item => item.code)).toEqual(expect.arrayContaining(['validation.merge_unknown', 'formula.result_out_of_range']))
	}, GIT_HEAVY_MS)

	it('does not know when nothing gave it the merge\'s own checks', async () => {
		const h = await harness()
		const id = await written(h, engine => setModules(engine, ['ui']))
		expect(await createWorkspaceValidationService({ changeSets: () => h.service }).validate(h.projectId, id, h.admin)).toMatchObject({ mergeBlocked: null, summary: { errors: 0 } })
	}, GIT_HEAVY_MS)
})
