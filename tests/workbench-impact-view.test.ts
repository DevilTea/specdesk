import { describe, expect, it } from 'vitest'

import { impactGroups, impactMergeState, listableForThread, mayConfirmImpact, needsConfirmation, supersededNodes } from '../app/utils/impact-view'
import type { ImpactConfirmationResource, ImpactConfirmations, ImpactConfirmationThread } from '../src/server/projects/reviews'

type Cause = ImpactConfirmationResource['causes'][number]

function resource(id: string, category: string | null, causes: readonly Cause[], changed = false): ImpactConfirmationResource {
	const status = causes.some(cause => cause.status === 'unlisted') ? 'unlisted' : causes.some(cause => cause.status === 'stale') ? 'stale' : causes.some(cause => cause.status === 'pending') ? 'pending' : 'confirmed'
	return { id, kind: 'rule', file: `rules/${id}.json`, category, deleted: false, changed, status, thread: causes.find(cause => cause.thread)?.thread ?? null, causes }
}
const cause = (status: Cause['status'], thread: string | null = null, reason?: string): Cause => ({ upstream: 'noun_1', status, thread, ...(reason ? { reason } : {}) })
const thread = (id: string, category: string, state: ImpactConfirmationThread['state'], superseded: ImpactConfirmationThread['superseded'] = []): ImpactConfirmationThread => ({ id, state, category, closedBy: state === 'resolved' ? 'acc_1' : null, superseded })

function confirmations(input: Readonly<{ categories?: ImpactConfirmations['categories']; resources?: readonly ImpactConfirmationResource[]; threads?: readonly ImpactConfirmationThread[] }>): ImpactConfirmations {
	return {
		changeSet: { id: 'cs', writeSequence: 3, baseCommit: 'a', headCommit: 'b' },
		categories: input.categories ?? [{ category: 'semantic', finalizers: true, roles: ['role_1'] }],
		resources: input.resources ?? [],
		threads: input.threads ?? [],
		lifecycles: { changes: [], truncated: [] },
	}
}

describe('the impact confirmation view (P1-27; 27 §3.1, 22 §3)', () => {
	it('says a node needs a confirmation when the change set did not change it and an upstream is not covered (D149, D152, D302)', () => {
		expect(needsConfirmation(resource('r1', 'semantic', [cause('unlisted')]))).toBe(true)
		expect(needsConfirmation(resource('r1', 'semantic', [cause('confirmed', 't1'), cause('stale', 't1', 'modified')]))).toBe(true)
		expect(needsConfirmation(resource('r1', 'semantic', [cause('pending', 't1')]))).toBe(false)
		expect(needsConfirmation(resource('r1', 'semantic', [cause('confirmed', 't1')]))).toBe(false)
		// 這個變更集也改到它：照核准規則，不需要確認。
		expect(needsConfirmation(resource('r1', 'semantic', [cause('unlisted')], true))).toBe(false)
		// 但是開串時照樣會列（確認時記成已調整，D151）。
		expect(listableForThread(resource('r1', 'semantic', [cause('unlisted')], true))).toBe(true)
		expect(listableForThread(resource('r1', 'semantic', [cause('pending', 't1')]))).toBe(false)
	})

	it('groups by category in the server\'s order, with nodes of no category last', () => {
		const data = confirmations({
			categories: [{ category: 'semantic', finalizers: true, roles: [] }, { category: 'fixture', finalizers: false, roles: [] }],
			resources: [resource('f1', 'fixture', [cause('confirmed', 't2')]), resource('r1', 'semantic', [cause('unlisted')]), resource('r2', 'semantic', [cause('pending', 't1')]), resource('x1', null, [cause('unlisted')])],
			threads: [thread('t1', 'semantic', 'open'), thread('t2', 'fixture', 'resolved')],
		})
		const groups = impactGroups(data)
		expect(groups.map(group => [group.category, group.finalizers, group.resources.map(item => item.id), group.threads.map(item => item.id), group.pending, group.canOpen])).toEqual([
			['semantic', true, ['r1', 'r2'], ['t1'], 1, true],
			['fixture', false, ['f1'], ['t2'], 0, false],
			[null, false, ['x1'], [], 1, false],
		])
	})

	it('mirrors the two merge checks (22 §3, D148, D149)', () => {
		expect(impactMergeState(confirmations({ categories: [] }))).toEqual({ confirmations: false, finalizers: false })
		// 開著的影響確認串一律擋，即使節點都改過了。
		expect(impactMergeState(confirmations({ resources: [resource('r1', 'semantic', [cause('pending', 't1')], true)], threads: [thread('t1', 'semantic', 'ready')] }))).toEqual({ confirmations: true, finalizers: false })
		expect(impactMergeState(confirmations({ resources: [resource('r1', 'semantic', [cause('unlisted')])] }))).toEqual({ confirmations: true, finalizers: false })
		expect(impactMergeState(confirmations({ resources: [resource('r1', 'semantic', [cause('stale', 't1', 'retargeted')])], threads: [thread('t1', 'semantic', 'resolved')] }))).toEqual({ confirmations: true, finalizers: false })
		expect(impactMergeState(confirmations({ resources: [resource('r1', 'semantic', [cause('confirmed', 't1')])], threads: [thread('t1', 'semantic', 'resolved')] }))).toEqual({ confirmations: false, finalizers: false })
		// 節點全部被這個變更集改到的分類，也要有人有定案權限。
		expect(impactMergeState(confirmations({ categories: [{ category: 'semantic', finalizers: false, roles: [] }], resources: [resource('r1', 'semantic', [cause('unlisted')], true)] }))).toEqual({ confirmations: false, finalizers: true })
		// 只剩舊的影響確認串、現在沒有受影響節點的分類不算。
		expect(impactMergeState(confirmations({ categories: [{ category: 'semantic', finalizers: false, roles: [] }], threads: [thread('t1', 'semantic', 'resolved')] }))).toEqual({ confirmations: false, finalizers: false })
		// 沒有分類的節點沒有人能確認。
		expect(impactMergeState(confirmations({ categories: [], resources: [resource('x1', null, [cause('unlisted')], true)] }))).toEqual({ confirmations: false, finalizers: true })
	})

	it('offers the confirmation to whoever may finalize that category, and marks superseded nodes', () => {
		expect(mayConfirmImpact('semantic', ['semantic.finalize'])).toBe(true)
		expect(mayConfirmImpact('semantic', ['topic.finalize', 'changeset.merge', 'semantic.approve'])).toBe(false)
		expect([...supersededNodes(thread('t1', 'semantic', 'resolved', [{ id: 'r1', upstream: 'noun_1', by: 't2' }, { id: 'r1', upstream: 'noun_2', by: 't3' }]))]).toEqual(['r1'])
	})
})
