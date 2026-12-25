import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearDerivedIndexCache, type DerivedIndex } from '../src/platform/derived-index/index'
import { diagnosticMatchKeyIn, stablePathIn } from '../src/platform/derived-index/validate'
import { buildHandoffContext } from '../src/platform/handoff/context'
import { computeImpact } from '../src/platform/impact/impact'
import { nodeDigests, pinDigests, semanticDiff } from '../src/platform/impact/semantic-diff'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { expressionDependents, operationValue } from '../src/platform/semantic/expression-impact'
import { clearNameCache } from '../src/platform/semantic/names'
import type { StoredOutcome } from '../src/platform/semantic/operation'
import { resolveFromCandidates, type BeforeCandidates } from '../src/platform/semantic/operation-lifecycle'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { expressionWorkspace, indexOf, revisionOf, stored, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據：D516（docs/rfc/decisions.md，21 §5），補充 D147、D463；事件的先後照 D493 (2)、D494。
// (1) `params`、`changes`、`returns` 是集合：只換順序，digest、語意 diff、Impact、交接是否過期都不算修改。
// (2) `events` 裡不同 Lifecycle 的事件之間沒有先後；同一份 Lifecycle 的事件先後有意義，換了就是修改。
// (3) 其他改變照舊算：結果的順序、`whenUnavailable`、`creates`、加減一項。
// (4) 存的內容照作者寫的順序。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearNameCache()
})

const lifecycle = (id: string) => keyViewOf({ subject: { title: id, summary: id }, model: { kind: 'fsm', id, initial: 'idle', states: { idle: { on: { arm: 'armed' } }, armed: { on: { fire: 'fired' } }, fired: { on: { reset: 'idle' } } } } } as never)
const noun = (key: string): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: key, type: { type: 'integer', min: '0', max: '9' } } })
type Event = Readonly<{ lifecycleId: string; event: string; whenUnavailable?: string }>
const event = (lifecycleId: string, name: string, extra: Partial<Event> = { whenUnavailable: 'busy' }): Event => ({ lifecycleId: `tmp:${lifecycleId}`, event: name, ...extra })

/** 下單：改庫存、訂單，回傳收據、號碼；觸發兩份 Lifecycle 的事件。一條 Rule 錨在它上面，一個 Scenario 測它。 */
async function workspace(events: readonly Event[] = [event('gate', 'arm'), event('gate', 'fire'), event('lamp', 'arm')]) {
	const { engine, root } = await expressionWorkspace(cleanup)
	const { aliases: ids } = await write(engine, [
		...['stock', 'order', 'amount', 'coupon', 'receipt', 'number'].map(noun),
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: lifecycle('gate') },
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: lifecycle('lamp') },
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:made', data: lifecycle('made') },
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
		{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'placeOrder', title: '下單', params: ['amount', 'coupon'], outcomes: [
			{ key: 'busy', code: 'BUSY', title: '忙', kind: 'failure' },
			{ key: 'short', code: 'SHORT', title: '不夠', kind: 'failure' },
			{ key: 'placed', code: 'PLACED', title: '成立', kind: 'success', changes: ['stock', 'order'], returns: ['receipt', 'number'], events, creates: 'tmp:made' },
		] } },
		{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '庫存要夠。', anchors: [{ operationId: 'placeOrder', kind: 'condition', outcome: 'short', predicate: 'enough' }], expression: { predicates: { enough: { predicate: { op: 'gte', args: [{ noun: 'stock' }, { noun: 'amount' }] } } } } } },
		{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '下單', when: ['呼叫 {{ref:placeOrder}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:r'], examples: { inputs: ['stock', 'amount'], expects: [{ outcome: true }], rows: [{ title: '不夠', source: 'requirement', values: { stock: '1', amount: '2' }, expect: { outcome: 'short' } }] } } },
	] as unknown as readonly SemanticOperation[])
	return { engine, root, ids, op: ids['tmp:op']! }
}
type Space = Awaited<ReturnType<typeof workspace>>
type Outcome = Record<string, unknown> & { changes: string[]; returns: string[]; events: Record<string, string>[] }
type Content = JsonObject & { params: string[]; outcomes: Outcome[] }

/** 改寫存下來的操作，回傳改之前和之後的索引。 */
async function rewrite({ engine, op }: Space, change: (data: Content) => void): Promise<Readonly<{ before: DerivedIndex; after: DerivedIndex; data: Content }>> {
	const before = await indexOf(engine)
	const data = structuredClone(await stored(engine, 'operation', op)) as Content
	change(data)
	await write(engine, [{ op: 'update', id: op, data: data as never }], { [op]: await revisionOf(engine, 'operation', op) })
	return { before, after: await indexOf(engine), data }
}
const placed = (data: Content) => data.outcomes[2]!
const swap = (list: unknown[], a: number, b: number) => {
	const kept = list[a]
	list[a] = list[b]
	list[b] = kept
}
const contextId = async (index: DerivedIndex, scope: string) => (await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope, gitCommit: '0'.repeat(40), threads: async () => [] })).contextId
/** 每一種比較各自看到的「改了」。 */
async function seen({ ids, op }: Space, before: DerivedIndex, after: DerivedIndex) {
	const sources = semanticDiff(before, after, PRODUCT_IMPACT_POLICY).nodes.filter(node => node.affectsReferrers).map(node => node.id)
	return {
		digest: nodeDigests(before, PRODUCT_IMPACT_POLICY).get(op)!.digest !== nodeDigests(after, PRODUCT_IMPACT_POLICY).get(op)!.digest,
		pin: pinDigests(before, PRODUCT_IMPACT_POLICY).get(op) !== pinDigests(after, PRODUCT_IMPACT_POLICY).get(op),
		value: operationValue(before, op) !== operationValue(after, op),
		listed: semanticDiff(before, after, PRODUCT_IMPACT_POLICY).nodes.map(node => node.id),
		impact: computeImpact(after, sources, PRODUCT_IMPACT_POLICY, new Set(), before).some(node => node.id === ids['tmp:r']),
		dependents: expressionDependents(after, before, new Set([op])).length > 0,
		handoff: await contextId(before, ids['tmp:f']!) !== await contextId(after, ids['tmp:f']!),
	}
}
const SAME = { digest: false, pin: false, value: false, listed: [], impact: false, dependents: false, handoff: false }
const changed = (op: string) => ({ digest: true, pin: true, value: true, listed: [op], impact: true, dependents: true, handoff: true })

describe('an order that means nothing is no change (D516)', () => {
	it.each<readonly [string, (data: Content) => void]>([
		['params', data => data.params.reverse()],
		['changes', data => placed(data).changes.reverse()],
		['returns', data => placed(data).returns.reverse()],
		['the events of two Lifecycles', data => swap(placed(data).events, 1, 2)],
		['the events of two Lifecycles, moved to the front', data => placed(data).events.unshift(placed(data).events.pop()!)],
	])('%s', async (_title, change) => {
		const space = await workspace()
		const { before, after, data } = await rewrite(space, change)
		expect(await seen(space, before, after)).toEqual(SAME)
		// 存的內容照作者寫的順序。
		expect(await stored(space.engine, 'operation', space.op)).toEqual(data)
	})
})

describe('everything else is still a change (D516, D147, D463)', () => {
	it.each<readonly [string, (data: Content) => void]>([
		['the order of two events of one Lifecycle', data => swap(placed(data).events, 0, 1)],
		['the order of two events of one Lifecycle with another between them', (data) => {
			const [arm, fire, lamp] = placed(data).events
			placed(data).events = [fire!, lamp!, arm!]
		}],
		['the order of the outcomes', data => swap(data.outcomes, 0, 1)],
		['whenUnavailable of an event', (data) => { placed(data).events[2]!.whenUnavailable = data.outcomes[1]!.id as string }],
		['whenUnavailable swapped between events', (data) => { delete placed(data).events[0]!.whenUnavailable }],
		['creates', (data) => { delete placed(data).creates }],
		['one noun fewer in changes', data => placed(data).changes.pop()],
		['one param fewer', data => data.params.pop()],
	])('%s', async (_title, change) => {
		const space = await workspace()
		const { before, after } = await rewrite(space, change)
		expect(await seen(space, before, after)).toEqual(changed(space.op))
	})

	it('a noun moved from the changes of one outcome to another', async () => {
		const space = await workspace()
		const { before, after } = await rewrite(space, (data) => { data.outcomes[1]!.changes = [placed(data).changes.pop()!] })
		expect(await seen(space, before, after)).toEqual(changed(space.op))
	})
})

describe('existing digests (D516)', () => {
	/** D516 之前的算法：只有 `params` 和 `returns` 照 ID 排序，`changes`、`events` 照寫的順序。 */
	const BEFORE = {
		...PRODUCT_IMPACT_POLICY,
		digestContent: (kind: string, content: Readonly<Record<string, unknown>>) => kind !== 'operation'
			? PRODUCT_IMPACT_POLICY.digestContent!(kind, content)
			: { ...content, params: [...(content as Content).params].sort(), outcomes: (content as Content).outcomes.map(outcome => Array.isArray(outcome.returns) ? { ...outcome, returns: [...outcome.returns].sort() } : outcome) },
	}
	const byLifecycle = (data: Content) => placed(data).events.sort((a, b) => a.lifecycleId! < b.lifecycleId! ? -1 : a.lifecycleId! > b.lifecycleId! ? 1 : 0)
	const sorted = (data: Content) => {
		placed(data).changes.sort()
		byLifecycle(data)
	}

	it.each<readonly [string, boolean, (data: Content) => void]>([
		['changes in ID order and events in Lifecycle ID order', true, sorted],
		['params and returns in any order', true, (data) => {
			sorted(data)
			data.params.sort().reverse()
			placed(data).returns.sort().reverse()
		}],
		['two events of one Lifecycle in either order', true, (data) => {
			sorted(data)
			const at = placed(data).events.findIndex((item, index, list) => item.lifecycleId === list[index + 1]?.lifecycleId)
			swap(placed(data).events, at, at + 1)
		}],
		['changes in another order', false, (data) => {
			sorted(data)
			placed(data).changes.reverse()
		}],
		['events of two Lifecycles in another order', false, (data) => {
			sorted(data)
			placed(data).events.reverse()
		}],
	])('%s: the same digest as before is %s', async (_title, same, change) => {
		const space = await workspace()
		const { after } = await rewrite(space, change)
		const now = nodeDigests(after, PRODUCT_IMPACT_POLICY)
		const previous = nodeDigests(after, BEFORE)
		expect(now.get(space.op)!.digest === previous.get(space.op)!.digest).toBe(same)
		// 操作以外的節點都不變。
		for (const [id, state] of previous) if (id !== space.op) expect(now.get(id)!.digest, state.kind).toBe(state.digest)
	})
})

describe('content edited by hand and findings', () => {
	it.each([['params', 5], ['params', [5, null]], ['changes', {}], ['changes', [null, 'b', 'a']], ['events', 5], ['events', [null, { lifecycleId: 5 }]], ['outcomes', 5], ['outcomes', [null, 5]]] as const)('computes a digest when %s is %j', async (field, value) => {
		const space = await workspace()
		const file = join(space.root, 'semantic', 'operations', `${space.op}.json`)
		const content = JSON.parse(await readFile(file, 'utf8')) as Content
		const before = await indexOf(space.engine)
		Object.assign(field === 'params' || field === 'outcomes' ? content : placed(content), { [field]: value })
		await writeFile(file, JSON.stringify(content))
		clearDerivedIndexCache()
		const after = await indexOf(space.engine)
		expect(nodeDigests(after, PRODUCT_IMPACT_POLICY).get(space.op)!.digest).not.toBe(nodeDigests(before, PRODUCT_IMPACT_POLICY).get(space.op)!.digest)
		expect(operationValue(after, space.op)).not.toBe(operationValue(before, space.op))
	})

	// 操作的「值」只看形狀正確的項目，形狀不對的由 digest 看到（內容不合法另外報 A 級）。
	it.each<readonly [string, boolean, (list: readonly unknown[]) => unknown[]]>([
		['written twice', true, list => [...list, list[0]]],
		['that is no ID', false, list => [...list, 5]],
	])('counts an item %s as a change', async (_title, inValue, extend) => {
		const space = await workspace()
		const file = join(space.root, 'semantic', 'operations', `${space.op}.json`)
		const content = await readFile(file, 'utf8')
		const before = await indexOf(space.engine)
		const lists: readonly (readonly [string, (data: Content) => Record<string, unknown>])[] = [['params', data => data], ['changes', placed], ['returns', placed], ['events', placed]]
		for (const [field, holder] of lists) {
			const data = JSON.parse(content) as Content
			holder(data)[field] = extend(holder(data)[field] as unknown[])
			await writeFile(file, JSON.stringify(data))
			clearDerivedIndexCache()
			const after = await indexOf(space.engine)
			expect(nodeDigests(after, PRODUCT_IMPACT_POLICY).get(space.op)!.digest, field).not.toBe(nodeDigests(before, PRODUCT_IMPACT_POLICY).get(space.op)!.digest)
			if (inValue) expect(operationValue(after, space.op), field).not.toBe(operationValue(before, space.op))
		}
	})

	it('names the item of a list by what it refers to, whatever the order', async () => {
		const space = await workspace()
		const pathsOf = (index: DerivedIndex, data: Content) => {
			const stable = stablePathIn(index)
			const at = (path: string) => stable(space.op, path)
			return [
				...data.params.map((_noun, item) => at(`/params/${item}`)),
				...placed(data).changes.map((_noun, item) => at(`/outcomes/2/changes/${item}`)),
				...placed(data).returns.map((_noun, item) => at(`/outcomes/2/returns/${item}`)),
				...placed(data).events.map((_event, item) => at(`/outcomes/2/events/${item}/event`)),
			]
		}
		const { before, after, data } = await rewrite(space, (content) => {
			for (const list of [content.params, placed(content).changes, placed(content).returns, placed(content).events]) list.reverse()
		})
		const original = before.resources.find(item => item.id === space.op)!.data as Content
		const paths = pathsOf(before, original)
		expect(new Set(paths).size).toBe(9)
		expect(paths[0]).toContain(original.params[0]!)
		expect(paths.at(-1)).toMatch(/\/event$/u)
		expect(pathsOf(after, data).sort()).toEqual([...paths].sort())
	})

	it('keeps a finding on an item the same finding when the list is reordered', async () => {
		const space = await workspace([event('lamp', 'reset', {}), event('gate', 'arm', {})])
		// 別的操作回傳 `stock`，下單改它；燈在 `idle` 時不能重設，又沒有寫 `whenUnavailable`。
		await write(space.engine, [{ op: 'create', kind: 'operation', data: { key: 'report', title: '報表', outcomes: [{ key: 'shown', code: 'SHOWN', title: '好', kind: 'success', returns: ['stock'] }] } }] as unknown as readonly SemanticOperation[])
		const keys = async (index: DerivedIndex) => {
			const list = (await validate(space.engine)).filter(item => item.node === space.op && item.code.startsWith('operation.'))
			return { paths: list.map(item => item.path).sort(), keys: list.map(diagnosticMatchKeyIn(index)).sort() }
		}
		const first = await keys(await indexOf(space.engine))
		expect(first.paths).toEqual(expect.arrayContaining(['/outcomes/2/changes/0', '/outcomes/2/events/0']))
		const { after } = await rewrite(space, (data) => {
			placed(data).changes.reverse()
			placed(data).events.reverse()
		})
		const second = await keys(after)
		expect(second.paths).toEqual(expect.arrayContaining(['/outcomes/2/changes/1', '/outcomes/2/events/1']))
		expect(second.keys).toEqual(first.keys)
	})
})

describe('replacing an outcome whose events are unavailable (D493 (2), D516)', () => {
	it('gives the same kind of answer when the events of two Lifecycles are reordered', () => {
		// `a`、`c` 都各有一個候選可用、一個不可用；`a` 的事件沒有 `whenUnavailable`，`c` 的換成 `busy`，而 `busy` 觸發的 `b` 超過檢查預算。
		// 先分 `a` 時先遇到超過預算（檢查沒有完成），先分 `c` 時先遇到缺 `whenUnavailable`（未完成）。
		const rows = [{ keys: [], states: [], next: new Map([['go', 0]]) }, { keys: [], states: [], next: new Map() }]
		const before = (lifecycleId: string) => (lifecycleId === 'b'
			? { reason: 'over the budget', incomplete: true }
			: { reach: { status: 'complete', rows }, rows: [0, 1], given: 'the row', describe: String }) as unknown as BeforeCandidates
		const solve = (events: readonly unknown[]) => {
			const outcomes = [
				{ id: 'late', key: 'late' },
				{ id: 'busy', key: 'busy', events: [{ lifecycleId: 'b', event: 'stay', whenUnavailable: 'late' }] },
				{ id: 'ok', key: 'ok', events },
			].map(outcome => ({ kind: 'failure', changes: [], ...outcome })) as unknown as readonly StoredOutcome[]
			return resolveFromCandidates({ id: 'op', data: {}, deleted: false, outcomes }, 'ok', before, item => `${item.lifecycleId}.${item.event}`)
		}
		const a = { lifecycleId: 'a', event: 'go' }
		const c = { lifecycleId: 'c', event: 'go', whenUnavailable: 'busy' }
		const result = solve([a, c])
		expect(result).toHaveProperty('reason')
		expect(solve([c, a])).toEqual(result)
	})
})
