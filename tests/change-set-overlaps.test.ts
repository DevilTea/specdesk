import { describe, expect, it } from 'vitest'

import type { ChangeSetRecord } from '../src/platform/change-sets/store'
import { createOverlapFinder } from '../src/server/projects/change-set-overlaps'

// 驗收依據：23 §4 第 3 點〔共識：D135〕（同一個資源也在另一個開著的變更集裡被修改時，Workbench 和 MCP 在 merge 之前就提示）、
// D176（衝突的單位是資源，一個檔案）。透過 MCP 和服務的整合測試在 tests/platform-projects-mcp.test.ts。

function record(id: string, overrides: Partial<ChangeSetRecord> = {}): ChangeSetRecord {
	return { id, title: `title ${id}`, targetBranch: 'main', state: 'open', baseCommit: `base-${id}`, headCommit: `head-${id}`, ...overrides } as ChangeSetRecord
}

describe('the early hint (23 §4 第 3 點)', () => {
	it('lists the other open change sets on the same target that change the same files, sorted, and never the closed or other-target ones', async () => {
		const paths: Record<string, readonly string[]> = { a: ['workspace.json', 'x.json'], b: ['x.json', 'workspace.json'], c: ['workspace.json'], d: ['workspace.json'], e: ['y.json'] }
		const records = [record('c'), record('b'), record('d', { targetBranch: 'dev' }), record('e'), record('a')]
		const finder = createOverlapFinder({ openChangeSets: async () => records, changedPaths: async (_project, item) => paths[item.id]! })
		expect(await finder.overlapsOf('p', record('a'))).toEqual([
			{ changeSetId: 'b', title: 'title b', paths: ['workspace.json', 'x.json'] },
			{ changeSetId: 'c', title: 'title c', paths: ['workspace.json'] },
		])
		expect(await finder.overlapsOf('p', record('a', { state: 'merged' }))).toEqual([])
		expect(await finder.overlapsOf('p', record('a', { headCommit: 'base-a' }))).toEqual([])
	})

	it('computes each change set\'s files once per (base, head), and skips one it cannot read instead of failing', async () => {
		let calls = 0
		const finder = createOverlapFinder({
			openChangeSets: async () => [record('a'), record('broken'), record('b')],
			changedPaths: async (_project, item) => {
				calls += 1
				if (item.id === 'broken') throw new Error('git failed')
				return ['workspace.json']
			},
		})
		expect(await finder.overlapsOf('p', record('a'))).toEqual([{ changeSetId: 'b', title: 'title b', paths: ['workspace.json'] }])
		const first = calls
		expect(await finder.overlapsOf('p', record('a'))).toHaveLength(1)
		// a 和 b 記住了；讀不到的那一個下次再試。
		expect(calls - first).toBe(1)
		// head 變了（新的寫入）就重新算。
		await finder.overlapsOf('p', record('a', { headCommit: 'head-a2' }))
		expect(calls - first).toBe(3)
	})

	it('keys the remembered files by the Workspace path too (review)', async () => {
		let calls = 0
		let scope = '.specdesk'
		const finder = createOverlapFinder({
			openChangeSets: async () => [record('a'), record('b')],
			changedPaths: async () => { calls += 1; return ['workspace.json'] },
			scopeOf: async () => scope,
		})
		await finder.overlapsOf('p', record('a'))
		expect(calls).toBe(2)
		await finder.overlapsOf('p', record('a'))
		expect(calls).toBe(2)
		scope = 'spec'
		await finder.overlapsOf('p', record('a'))
		expect(calls).toBe(4)
	})
})
