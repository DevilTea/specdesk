import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, expect, it, vi } from 'vitest'

import { ChangeSetError } from '../src/platform/change-sets/store'
import { buildDerivedIndex, type DerivedIndex, type WorkspaceIndexConfig } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { createWorkspaceValidationService } from '../src/server/projects/workspace-validation'
import { expressionWorkspace, write } from './support/expressions'

// `validate_change_set` 不是主張的檢查依衍生索引快取（22 §3「結果由衍生索引快取」；PR #288 review）：變更集和 base 的同一份索引，merge、交接、豁免
// 檢查過的不再跑一次。這裡數的是檢查真的跑了幾次。
const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const gone = () => new ChangeSetError('change_set.unavailable', 'gone')

/** `head` 是 worktree 的內容；`committed` 是從 Git 讀得到的變更集 head（沒給時讀不到），`uncommitted` 是還沒 commit 的東西也算進去的 worktree。 */
function serviceOn(head: DerivedIndex, compareIndexes: () => Promise<object>, { committed, uncommitted }: Readonly<{ committed?: DerivedIndex; uncommitted?: DerivedIndex }> = {}) {
	return createWorkspaceValidationService({ changeSets: () => ({
		read: async (_project: string, _id: string, _actor: unknown, run: (reader: unknown) => Promise<unknown>) => run({ origin: { projectId: 'project' }, derivedIndex: async () => head, headIndex: async () => { if (!committed) throw gone(); return committed }, uncommittedIndex: async () => uncommitted }),
		compareIndexes: async () => ({ head: { commit: 'head-commit', index: head }, ...await compareIndexes() }),
		view: async () => ({ state: 'open', baseCommit: 'base-commit', headCommit: 'head-commit' }),
	}) as never })
}

it('lists a resource file that is gone from the target branch as blocking, like the merge, and does not know without a base (21 §4, 22 §3)', async () => {
	const { engine, root } = await expressionWorkspace(cleanup)
	const indexNow = () => engine.withReadLock(async () => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX))
	const before = await indexNow()
	const { aliases } = await write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } }])
	const after = await indexNow()
	const user = { kind: 'user', id: 'u' } as never
	const vanished = await serviceOn(before, async () => ({ base: { commit: 'base-commit', index: after } })).validate('project', 'change-set', user)
	expect(vanished).toMatchObject({ mergeBlocked: true, summary: { errors: 1 }, preExisting: { errors: 0 } })
	expect(vanished.diagnostics.filter(item => item.blocksMerge)).toEqual([expect.objectContaining({ code: 'validation.resource_vanished', node: aliases['tmp:f'] })])
	const unknown = await serviceOn(after, async () => { throw gone() }).validate('project', 'change-set', user)
	expect(unknown).toMatchObject({ mergeBlocked: null, base: null, checks: { complete: true } })
	// 有 `error` 時也一樣（D547 (2)）。變更集的 head 也讀不到時，診斷來自 worktree，可能是還沒 commit 的檔案，分不出來所以不標。
	await writeFile(join(root, 'semantic/features/.DS_Store'), 'x')
	const stray = await serviceOn(await indexNow(), async () => { throw gone() }).validate('project', 'change-set', user)
	expect(stray).toMatchObject({ mergeBlocked: null, base: null, summary: { errors: 1 } })
	expect(stray.diagnostics.filter(item => item.blocksMerge)).toEqual([])
})

it('marks an error that a write committed as blocking when only the base cannot be read, and not one only in uncommitted files (D547, 22 §3)', async () => {
	const { engine, root } = await expressionWorkspace(cleanup)
	const indexNow = () => engine.withReadLock(async () => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX))
	await write(engine, [{ op: 'create', kind: 'feature', data: { title: 'F', summary: 'S' } }])
	const user = { kind: 'user', id: 'u' } as never
	await writeFile(join(root, 'semantic/features/.DS_Store'), 'x')
	const committed = await indexNow()
	// 都 commit 了：錯誤一定會擋，但是讀不到 base，擋不擋仍然回還不知道。
	const known = await serviceOn(committed, async () => { throw gone() }, { committed }).validate('project', 'change-set', user)
	expect(known).toMatchObject({ mergeBlocked: null, base: null, preExisting: null, summary: { errors: 1 } })
	expect(known.diagnostics.filter(item => item.level === 'error')).toEqual([expect.objectContaining({ code: 'validation.off_layout_file', blocksMerge: true })])
	// worktree 裡另外有一個沒有 commit 的檔案：照樣列出，標成還沒 commit，不標會擋。
	await writeFile(join(root, 'semantic/scenarios-stray.txt'), 'x')
	const worktree = await indexNow()
	const mixed = await serviceOn(worktree, async () => { throw gone() }, { committed, uncommitted: worktree }).validate('project', 'change-set', user)
	expect(mixed).toMatchObject({ mergeBlocked: null, base: null, summary: { errors: 2 } })
	expect(mixed.diagnostics.filter(item => item.level === 'error').map(item => [item.file, item.blocksMerge === true, item.uncommitted === true])).toEqual([
		['semantic/features/.DS_Store', true, false],
		['semantic/scenarios-stray.txt', false, true],
	])
})

it('validates a change set and its base without checking an index again that was already checked (22 §3)', async () => {
	const checked = vi.fn()
	const config: WorkspaceIndexConfig = {
		...PRODUCT_WORKSPACE_INDEX,
		contributors: PRODUCT_WORKSPACE_INDEX.contributors.map(contributor => contributor.check
			? { ...contributor, check: (...input) => { checked(); return contributor.check!(...input) } }
			: contributor),
	}
	const { engine } = await expressionWorkspace(cleanup)
	const indexNow = () => engine.withReadLock(async () => buildDerivedIndex(engineSnapshot(engine), config))
	await write(engine, [{ op: 'create', kind: 'feature', data: { title: 'F', summary: 'S' } }])
	const base = await indexNow()
	await write(engine, [{ op: 'create', kind: 'feature', data: { title: 'G', summary: 'S' } }])
	const head = await indexNow()
	const service = serviceOn(head, async () => ({ base: { commit: 'base-commit', index: base } }))
	const before = await Promise.all([validateDerivedIndex(head), validateDerivedIndex(base)])
	expect(checked).toHaveBeenCalled()
	checked.mockClear()
	const report = await service.validate('project', 'change-set', { kind: 'user', id: 'u' } as never)
	expect(report.base).toBe('base-commit')
	expect(report.diagnostics.map(item => item.code)).toEqual(before[0].map(item => item.code))
	expect(checked).not.toHaveBeenCalled()
})
