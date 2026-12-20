import { rm } from 'node:fs/promises'

import { afterEach, expect, it, vi } from 'vitest'

import { clearDerivedIndexCache, type DerivedIndex } from '../src/platform/derived-index/index'
import { validateDerivedIndex, validationOf } from '../src/platform/derived-index/validate'
import { createWorkspaceValidationService } from '../src/server/projects/workspace-validation'
import { expressionWorkspace, indexOf, write } from './support/expressions'

// `validate_change_set` 的驗證結果依衍生索引快取（22 §3「結果由衍生索引快取」；PR #288 review）：變更集和 base 的索引都經過 `validationOf`，
// 同一份索引和 merge、交接、豁免共用一份結果，不另外跑 `validateDerivedIndex`。
vi.mock('../src/platform/derived-index/validate', async (original) => {
	const actual = await original<typeof import('../src/platform/derived-index/validate')>()
	return { ...actual, validateDerivedIndex: vi.fn(actual.validateDerivedIndex) }
})

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
})

it('validates a change set and its base through the per-index cache (22 §3)', async () => {
	const { engine } = await expressionWorkspace(cleanup)
	const base = await indexOf(engine)
	await write(engine, [{ op: 'create', kind: 'feature', data: { title: 'F', summary: 'S' } }])
	clearDerivedIndexCache()
	const head = await indexOf(engine)
	const service = createWorkspaceValidationService({ changeSets: () => ({
		read: async (_project: string, _id: string, _actor: unknown, run: (reader: { derivedIndex: () => Promise<DerivedIndex> }) => Promise<unknown>) => run({ derivedIndex: async () => head }),
		compareIndexes: async () => ({ base: { commit: 'base-commit', index: base } }),
	}) as never })
	const cached = await Promise.all([validationOf(head), validationOf(base)])
	vi.mocked(validateDerivedIndex).mockClear()
	const report = await service.validate('project', 'change-set', { kind: 'user', id: 'u' } as never)
	expect(report.base).toBe('base-commit')
	expect(report.diagnostics.map(item => item.code)).toEqual(cached[0].map(item => item.code))
	expect(validateDerivedIndex).not.toHaveBeenCalled()
})
