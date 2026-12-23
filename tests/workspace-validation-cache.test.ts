import { rm } from 'node:fs/promises'

import { afterEach, expect, it, vi } from 'vitest'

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
	const service = createWorkspaceValidationService({ changeSets: () => ({
		read: async (_project: string, _id: string, _actor: unknown, run: (reader: { derivedIndex: () => Promise<DerivedIndex> }) => Promise<unknown>) => run({ derivedIndex: async () => head }),
		compareIndexes: async () => ({ base: { commit: 'base-commit', index: base } }),
	}) as never })
	const before = await Promise.all([validateDerivedIndex(head), validateDerivedIndex(base)])
	expect(checked).toHaveBeenCalled()
	checked.mockClear()
	const report = await service.validate('project', 'change-set', { kind: 'user', id: 'u' } as never)
	expect(report.base).toBe('base-commit')
	expect(report.diagnostics.map(item => item.code)).toEqual(before[0].map(item => item.code))
	expect(checked).not.toHaveBeenCalled()
})
