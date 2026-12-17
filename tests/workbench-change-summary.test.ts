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
			node('x1', 'partition', 'removed'),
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
		expect(changeDetails(node('r1', 'rule', 'modified'))).toEqual([])
		expect(summaryStatus('unchanged')).toBe('minor')
		expect(summaryStatus('restored')).toBe('restored')
		expect(summaryKind('lifecycle')).toBe('lifecycle')
		expect(summaryKind('table')).toBe('other')
		const [item] = summarizeChanges([node('r1', 'rule', 'unchanged', { movedFrom: 'f0', parent: 'f1' })]).groups[0]!.items
		expect(item).toMatchObject({ status: 'minor', details: ['moved'], movedFrom: 'f0', parent: 'f1' })
	})

	it('counts Assets apart from the semantic nodes, in their own group after them (D154)', () => {
		const summary = summarizeChanges([node('a1', 'asset', 'added'), node('r1', 'rule', 'modified'), node('x1', 'partition', 'modified')])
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

	it('keeps only the changed files that hold no node and are not the Workspace settings', () => {
		expect(nonNodePaths(['workspace.json', 'semantic/a.json', 'assets/logo.png', 'notes.txt'], [{ file: 'semantic/a.json' }, {}])).toEqual(['assets/logo.png', 'notes.txt'])
	})

	it('says nothing changed when there are no nodes', () => {
		expect(summarizeChanges([])).toEqual({ total: 0, assets: 0, byStatus: [], groups: [] })
	})
})
