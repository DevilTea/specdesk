import { describe, expect, it } from 'vitest'
import { blockingThreadCount, mayFinalizeThread, nodeThreadCounts, threadActions, threadAnchorKind, threadAnchorTarget, type ThreadViewer } from '../app/utils/review-threads'

// 驗收依據：27 §2（狀態：誰能標 ready、resolve、dismiss、退回 ready）、27 §3（阻擋性）、22 §1.1（定案權限）、22 §3（沒有開著的
// 阻擋性留言串）、D122、D125、D126、D167、D288。這裡只是 Workbench 顯示或停用按鈕的依據，伺服器照樣每個請求重新檢查。

const viewer = (change: Partial<ThreadViewer> = {}): ThreadViewer => ({ accountId: 'me', permissions: [], commentRefused: false, finalizeRefused: false, ...change })
const thread = (change: Partial<Parameters<typeof threadActions>[0]> = {}) => ({ anchor: { changeSetId: 'cs' } as Parameters<typeof threadActions>[0]['anchor'], state: 'open' as const, openedBy: { accountId: 'someone', via: '', agent: false }, ...change })

describe('what a member may do with a review thread in the Workbench (27 §2, §3)', () => {
	it('lets every member reply and mark an open thread ready, and take a ready one back', () => {
		expect(threadActions(thread(), viewer())).toEqual({ reply: true, markReady: true, reopen: false, resolve: false, dismiss: false, recordDecision: false, setBlocking: false })
		expect(threadActions(thread({ state: 'ready' }), viewer())).toMatchObject({ reply: true, markReady: false, reopen: true })
	})

	it('lets the person who opened a thread resolve it and change whether it blocks, but not dismiss it or record a Decision (D125, D288)', () => {
		const mine = thread({ openedBy: { accountId: 'me', via: '', agent: false } })
		expect(threadActions(mine, viewer())).toMatchObject({ resolve: true, dismiss: false, recordDecision: false, setBlocking: true })
		// 我的 Agent 開的不算我本人開的（D125：Agent 開的不適用）。
		const byMyAgent = thread({ openedBy: { accountId: 'me', via: 'agent-token:1', agent: true } })
		expect(threadActions(byMyAgent, viewer())).toMatchObject({ resolve: false, setBlocking: false })
	})

	it('lets someone who may finalize resolve, dismiss, record a Decision and change whether it blocks, also on a thread an Agent opened', () => {
		const byAgent = thread({ anchor: { node: 'n' }, openedBy: { accountId: 'someone', via: 'agent-token:1', agent: true } })
		expect(threadActions(byAgent, viewer({ permissions: ['semantic.finalize'] }))).toMatchObject({ resolve: true, dismiss: true, recordDecision: true, setBlocking: true })
		expect(threadActions(byAgent, viewer({ permissions: ['topic.finalize', 'changeset.merge'] }))).toMatchObject({ resolve: false, dismiss: false, recordDecision: false, setBlocking: false })
	})

	it('leaves confirming an impact confirmation thread to the impact panel: no resolve, dismiss, Decision or blocking toggle here (27 §3.1, D148, D151)', () => {
		const impact = thread({ kind: 'impact', openedBy: { accountId: 'me', via: '', agent: false } })
		expect(threadActions(impact, viewer({ permissions: ['semantic.finalize', 'changeset.merge'] }))).toEqual({ reply: true, markReady: true, reopen: false, resolve: false, dismiss: false, recordDecision: false, setBlocking: false })
		expect(threadActions({ ...impact, state: 'ready' }, viewer())).toMatchObject({ reply: true, markReady: false, reopen: true, resolve: false })
		expect(threadActions({ ...impact, state: 'resolved' }, viewer({ permissions: ['semantic.finalize'] }))).toMatchObject({ reply: false, reopen: false })
	})

	it('reads the finalize permission from the anchor where the page can (D167)', () => {
		expect(mayFinalizeThread({ anchor: { node: 'n' } }, ['semantic.finalize'])).toBe(true)
		expect(mayFinalizeThread({ anchor: { node: 'n' } }, ['ui.finalize'])).toBe(false)
		expect(mayFinalizeThread({ anchor: { topicId: 't' } }, ['topic.finalize'])).toBe(true)
		expect(mayFinalizeThread({ anchor: { topicId: 't' } }, ['semantic.finalize'])).toBe(false)
		// 變更集和其他資源的分類由伺服器判斷：有任何定案權限或 merge 權限就顯示。
		expect(mayFinalizeThread({ anchor: { changeSetId: 'c' } }, ['changeset.merge'])).toBe(true)
		expect(mayFinalizeThread({ anchor: { resourceId: 'r' } }, ['fixture.finalize'])).toBe(true)
		expect(mayFinalizeThread({ anchor: { changeSetId: 'c' } }, ['semantic.write', 'semantic.approve'])).toBe(false)
	})

	it('reads how a thread is anchored from the anchor itself, not from the kind of resource it resolved to (27 §3)', () => {
		expect(threadAnchorKind({ node: 'n', row: 'r' })).toBe('node')
		expect(threadAnchorKind({ topicId: 't' })).toBe('topic')
		expect(threadAnchorKind({ changeSetId: 'c' })).toBe('change_set')
		expect(threadAnchorKind({ resourceId: 'f' })).toBe('resource')
		expect(threadAnchorTarget({ node: 'n', row: 'r' })).toEqual({ id: 'n', row: 'r' })
		expect(threadAnchorTarget({ topicId: 't' })).toEqual({ id: 't' })
		expect(threadAnchorTarget({ changeSetId: 'c' })).toEqual({})
	})

	it('offers nothing on a finalized thread, to someone who is not signed in, or while the project refuses it (27 §2, 29 §8)', () => {
		const all = viewer({ permissions: ['semantic.finalize', 'changeset.merge'] })
		const none = { reply: false, markReady: false, reopen: false, resolve: false, dismiss: false, recordDecision: false, setBlocking: false }
		expect(threadActions(thread({ state: 'resolved' }), all)).toEqual(none)
		expect(threadActions(thread({ state: 'dismissed' }), all)).toEqual(none)
		expect(threadActions(thread(), { ...all, accountId: undefined })).toEqual(none)
		expect(threadActions(thread(), { ...all, commentRefused: true, finalizeRefused: true })).toEqual(none)
		// 專案狀態只擋定案時，留言照樣可以。
		expect(threadActions(thread({ openedBy: { accountId: 'me', via: '', agent: false } }), { ...all, finalizeRefused: true })).toMatchObject({ reply: true, markReady: true, resolve: false, dismiss: false, recordDecision: false })
	})
})

describe('the threads that block a merge (22 §3, D126)', () => {
	it('counts blocking review threads that are open or ready, not suggestions, finalized ones or impact confirmation threads', () => {
		expect(blockingThreadCount([
			{ kind: 'review', state: 'open', blocking: true },
			{ kind: 'review', state: 'ready', blocking: true },
			{ kind: 'review', state: 'open', blocking: false },
			{ kind: 'review', state: 'resolved', blocking: true },
			{ kind: 'review', state: 'dismissed', blocking: true },
			{ kind: 'impact', state: 'open', blocking: true },
		])).toBe(2)
	})
})

describe('the thread pins on the nodes under “What changed” (D449 (3))', () => {
	it('counts review threads per node, rows into their node, and leaves out impact threads and threads on other anchors', () => {
		const counts = nodeThreadCounts([
			{ kind: 'review', anchor: { node: 'rule-1' } },
			{ kind: 'review', anchor: { node: 'scenario-1', row: 'row-1' } },
			{ kind: 'review', anchor: { node: 'scenario-1' } },
			{ kind: 'impact', anchor: { changeSetId: 'cs-1' } },
			{ kind: 'review', anchor: { changeSetId: 'cs-1' } },
			{ kind: 'review', anchor: { topicId: 'topic-1' } },
		] as never)
		expect([...counts]).toEqual([['rule-1', 1], ['scenario-1', 2]])
	})
})
