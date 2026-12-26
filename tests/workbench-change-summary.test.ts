import { describe, expect, it } from 'vitest'

import { changeDetails, nonNodePaths, outlineOrder, summarizeChanges, summaryKind, summaryStatus } from '../app/utils/change-summary'
import type { ChangedNode } from '../app/utils/readiness-view'

const node = (id: string, kind: string, status: string, extra: Partial<ChangedNode> = {}): ChangedNode => ({ id, kind, status, ...extra })

describe('the change set summary (D182: what the reviewer sees before approving)', () => {
	it('counts nodes per status and per kind, in reading order, and leaves embedded rows out', () => {
		const summary = summarizeChanges([
			node('s1', 'scenario', 'modified'),
			node('r2', 'rule', 'added', { parent: 'f1' }),
			node('r1', 'rule', 'added', { parent: 'f1' }),
			node('f1', 'feature', 'added'),
			node('row1', 'exampleRow', 'modified', { holder: 's1' }),
			node('n1', 'noun', 'unchanged', { notesChanged: true }),
			node('x1', 'somethingElse', 'removed'),
		])
		expect(summary.total).toBe(6)
		expect(summary.byStatus).toEqual([
			{ status: 'added', kinds: [{ kind: 'feature', count: 1 }, { kind: 'rule', count: 2 }] },
			{ status: 'modified', kinds: [{ kind: 'scenario', count: 1 }] },
			{ status: 'minor', kinds: [{ kind: 'noun', count: 1 }] },
			{ status: 'removed', kinds: [{ kind: 'other', count: 1 }] },
		])
		expect(summary.groups.map(group => group.kind)).toEqual(['feature', 'rule', 'scenario', 'noun', 'other'])
		// 沒有大綱的位置時依 ID。
		expect(summary.groups[1]!.items.map(item => item.id)).toEqual(['r1', 'r2'])
		expect(summary.groups[1]!.counts).toEqual([{ status: 'added', count: 2 }])
		expect(summary.groups[1]!.items[0]).toMatchObject({ parent: 'f1' })
	})

	it('orders a group by the outline, Rules right after their Feature by rank, and nodes not in the outline last', () => {
		const order = outlineOrder([
			{ id: 'f2', rules: [{ id: 'r9' }, { id: 'r1' }] },
			{ id: 'f1', rules: [{ id: 'r5' }] },
		])
		expect([...order.entries()]).toEqual([['f2', 0], ['r9', 1], ['r1', 2], ['f1', 3], ['r5', 4]])
		const summary = summarizeChanges([node('r1', 'rule', 'modified'), node('r0', 'rule', 'removed'), node('r5', 'rule', 'added'), node('r9', 'rule', 'modified')], order)
		expect(summary.groups[0]!.items.map(item => item.id)).toEqual(['r9', 'r1', 'r5', 'r0'])
	})

	it('reports what changed besides the content, and maps unchanged nodes to minor', () => {
		expect(changeDetails(node('r1', 'rule', 'unchanged', { notesChanged: true, sourceChanged: true, movedFrom: 'f0', reordered: true }))).toEqual(['notes', 'source', 'moved', 'reordered'])
		// 顯示提示不叫備註（D534）。
		expect(changeDetails(node('f1', 'feature', 'unchanged', { hintsChanged: ['keyScenarios'] }))).toEqual(['keyScenarios'])
		expect(changeDetails(node('r1', 'rule', 'unchanged', { notesChanged: true, hintsChanged: ['decisionTableExample'], reordered: true }))).toEqual(['notes', 'decisionTableExample', 'reordered'])
		expect(changeDetails(node('r1', 'rule', 'modified'))).toEqual([])
		expect(summaryStatus('unchanged')).toBe('minor')
		expect(summaryStatus('restored')).toBe('restored')
		expect(summaryKind('lifecycle')).toBe('lifecycle')
		expect(summaryKind('table')).toBe('other')
		const [item] = summarizeChanges([node('r1', 'rule', 'unchanged', { movedFrom: 'f0', parent: 'f1' })]).groups[0]!.items
		expect(item).toMatchObject({ status: 'minor', details: ['moved'], movedFrom: 'f0', parent: 'f1' })
	})

	// 搬章、重排比照 Rule 列出來，章的清單自己一筆（owner 2026-12-19，D477）。
	it('lists a Feature moved to another chapter or out of Ungrouped, and the chapter list after the semantic kinds', () => {
		expect(changeDetails(node('f1', 'feature', 'unchanged', { movedFrom: 'c0', reordered: true }))).toEqual(['chapter', 'reordered'])
		expect(changeDetails(node('f1', 'feature', 'unchanged', { movedFrom: null }))).toEqual(['chapter'])
		const chapterChanges = { added: ['c9'], removed: [], removedTitles: {}, renamed: ['c1'], reordered: true }
		const summary = summarizeChanges([node('chapters', 'chapters', 'modified', { chapterChanges }), node('f1', 'feature', 'unchanged', { movedFrom: null, parent: 'c1' }), node('l1', 'lifecycle', 'modified')])
		expect(summary.groups.map(group => group.kind)).toEqual(['feature', 'lifecycle', 'chapters'])
		expect(summary.groups[0]!.items[0]).toMatchObject({ status: 'minor', details: ['chapter'], movedFrom: null })
		expect(summary.groups[2]!.items[0]).toMatchObject({ id: 'chapters', status: 'modified', chapterChanges })
		// 章的清單不是語意節點，不算進「共 N 個語意節點」。
		expect(summary.total).toBe(2)
	})

	it('counts Assets apart from the semantic nodes, in their own group after them (D154)', () => {
		const summary = summarizeChanges([node('a1', 'asset', 'added'), node('r1', 'rule', 'modified'), node('x1', 'somethingElse', 'modified')])
		expect(summary.total).toBe(2)
		expect(summary.assets).toBe(1)
		expect(summary.groups.map(group => group.kind)).toEqual(['rule', 'asset', 'other'])
		expect(summaryKind('asset')).toBe('asset')
	})

	it('marks a node added and then soft-deleted in the same change set apart from a plain addition', () => {
		expect(summaryStatus('added', true)).toBe('addedDeleted')
		expect(summaryStatus('added')).toBe('added')
		expect(summaryStatus('deleted', true)).toBe('deleted')
		const summary = summarizeChanges([node('a1', 'asset', 'added', { deleted: true }), node('a2', 'asset', 'added')])
		expect(summary.byStatus).toEqual([
			{ status: 'added', kinds: [{ kind: 'asset', count: 1 }] },
			{ status: 'addedDeleted', kinds: [{ kind: 'asset', count: 1 }] },
		])
		expect(summary.groups[0]!.items.map(item => item.status)).toEqual(['addedDeleted', 'added'])
	})

	it('lists the Scenario of a changed example row even when the Scenario itself did not change, with the rows as a detail (D357)', () => {
		const summary = summarizeChanges([
			node('row-a', 'exampleRow', 'added', { holder: 's1' }),
			node('row-r', 'exampleRow', 'removed', { holder: 's1' }),
			node('r1', 'rule', 'modified'),
			node('row-m', 'exampleRow', 'modified', { holder: 's2' }),
		])
		expect(summary.total).toBe(3)
		expect(summary.byStatus).toEqual([{ status: 'modified', kinds: [{ kind: 'rule', count: 1 }, { kind: 'scenario', count: 2 }] }])
		const scenarios = summary.groups.find(group => group.kind === 'scenario')!
		expect(scenarios.counts).toEqual([{ status: 'modified', count: 2 }])
		expect(scenarios.items).toEqual([
			{ id: 's1', kind: 'scenario', status: 'modified', details: [], rows: [{ status: 'added', count: 1 }, { status: 'removed', count: 1 }] },
			{ id: 's2', kind: 'scenario', status: 'modified', details: [], rows: [{ status: 'modified', count: 1 }] },
		])
		// 例子列本身不另外列。
		expect(summary.groups.flatMap(group => group.items).some(item => item.id.startsWith('row-'))).toBe(false)
	})

	it('lists a Scenario changed together with its rows once, adding the rows as a detail (D357)', () => {
		const summary = summarizeChanges([
			node('s1', 'scenario', 'modified'),
			node('row-1', 'exampleRow', 'modified', { holder: 's1' }),
			node('row-2', 'exampleRow', 'modified', { holder: 's1' }),
		])
		expect(summary.total).toBe(1)
		expect(summary.groups).toEqual([{ kind: 'scenario', counts: [{ status: 'modified', count: 1 }], items: [{ id: 's1', kind: 'scenario', status: 'modified', details: [], rows: [{ status: 'modified', count: 2 }] }] }])
	})

	it('counts a Scenario whose own fields changed only in notes as modified when its rows changed', () => {
		const [item] = summarizeChanges([
			node('row-1', 'exampleRow', 'added', { holder: 's1' }),
			node('s1', 'scenario', 'unchanged', { notesChanged: true }),
		]).groups[0]!.items
		expect(item).toEqual({ id: 's1', kind: 'scenario', status: 'modified', details: ['notes'], rows: [{ status: 'added', count: 1 }] })
	})

	it('keeps the Scenario\'s own status when it is deleted or removed together with its rows', () => {
		const summary = summarizeChanges([
			node('s1', 'scenario', 'deleted', { deleted: true }),
			node('row-1', 'exampleRow', 'deleted', { holder: 's1', deleted: true }),
			node('s2', 'scenario', 'removed'),
			node('row-2', 'exampleRow', 'removed', { holder: 's2' }),
		])
		expect(summary.total).toBe(2)
		expect(summary.groups[0]!.items).toEqual([
			{ id: 's1', kind: 'scenario', status: 'deleted', details: [], rows: [{ status: 'deleted', count: 1 }] },
			{ id: 's2', kind: 'scenario', status: 'removed', details: [], rows: [{ status: 'removed', count: 1 }] },
		])
	})

	it('places a Scenario listed only for its rows by the outline like any other node', () => {
		const order = outlineOrder([{ id: 's2' }, { id: 's1' }])
		const summary = summarizeChanges([node('s1', 'scenario', 'modified'), node('row-1', 'exampleRow', 'added', { holder: 's2' })], order)
		expect(summary.groups[0]!.items.map(item => item.id)).toEqual(['s2', 's1'])
	})

	it('keeps an added or restored Scenario\'s own status when it comes with rows', () => {
		const summary = summarizeChanges([
			node('s1', 'scenario', 'added'),
			node('row-1', 'exampleRow', 'added', { holder: 's1' }),
			node('s2', 'scenario', 'restored'),
			node('row-2', 'exampleRow', 'restored', { holder: 's2' }),
		])
		expect(summary.groups[0]!.items).toEqual([
			{ id: 's1', kind: 'scenario', status: 'added', details: [], rows: [{ status: 'added', count: 1 }] },
			{ id: 's2', kind: 'scenario', status: 'restored', details: [], rows: [{ status: 'restored', count: 1 }] },
		])
	})

	it('counts the rows of a Scenario added and then soft-deleted in the same change set apart from plain additions', () => {
		const [item] = summarizeChanges([
			node('s1', 'scenario', 'added', { deleted: true }),
			node('row-1', 'exampleRow', 'added', { holder: 's1', deleted: true }),
			node('row-2', 'exampleRow', 'added', { holder: 's1', deleted: true }),
		]).groups[0]!.items
		expect(item).toEqual({ id: 's1', kind: 'scenario', status: 'addedDeleted', details: [], rows: [{ status: 'addedDeleted', count: 2 }] })
	})

	it('lists the holder of an embedded node of an unknown kind under the other kinds', () => {
		const summary = summarizeChanges([node('cell-1', 'tableCell', 'modified', { holder: 'h1' })])
		expect(summary.total).toBe(1)
		expect(summary.groups).toEqual([{ kind: 'other', counts: [{ status: 'modified', count: 1 }], items: [{ id: 'h1', kind: 'other', status: 'modified', details: [], rows: [{ status: 'modified', count: 1 }] }] }])
	})

	it('keeps only the changed files that hold no node and are not the Workspace settings', () => {
		expect(nonNodePaths(['workspace.json', 'semantic/a.json', 'assets/logo.png', 'notes.txt'], [{ file: 'semantic/a.json' }, {}])).toEqual(['assets/logo.png', 'notes.txt'])
	})

	it('says nothing changed when there are no nodes', () => {
		expect(summarizeChanges([])).toEqual({ total: 0, assets: 0, byStatus: [], groups: [] })
	})
})
