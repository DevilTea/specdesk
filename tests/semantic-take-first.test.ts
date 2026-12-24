import { readFile, rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { buildHandoffContext } from '../src/platform/handoff/context'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { blocksMerge } from '../src/platform/derived-index/validate'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches } from '../src/platform/semantic/coverage'
import { definitionText } from '../src/platform/semantic/expression-compile'
import { evaluateInIndex, rulePropertyViews } from '../src/platform/semantic/expression-reads'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { ruleSpecMutation } from '../src/platform/semantic/spec-mutation'
import { expressionWorkspace, indexOf, refusalOf, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據（補格式組 2c-1 的取第一筆，docs/plan/phase-1.md；設計 docs/rfc/research/logic-extension.md §3.2、§3.4、§17.1 排程 55；D498 (1)、(2)、D472）：
// (1) `collect` 加 `first: true` 從一份清單挑符合的、排好、取第一筆；一筆都沒有是沒有值。MCP 寫 `key`，存 ID，讀回來和寫的一樣。
// (2) 沒有宣告順序的清單直接取第一筆是 B 級；形狀寫錯是 A 級。
// (3) 並列而且結果不同時求不出值，用 D 級的提醒說出來，附會並列的輸入：公式、Predicate、性質、錨點的 `assume` 和 `effect`。排程 55 的 Ann 和 Bo 並列時有提醒，說清楚選誰就沒有。
// (4) 一筆都沒有、型別又必填時是 D 級，提醒說的是哪一份清單。
// (5) 排程 55 寫錯成先比上次預約時間，寫下來的性質找得到反例。
// (6) 例子太弱的檢查多三種改法：少一層排序、排序反向、拿掉 `where`。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const noun = (key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: `${key}。`, type } as JsonObject })
const rule = (alias: string, data: object): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的規則。`, ...data } as JsonObject })
const op = (name: string, ...args: unknown[]) => ({ op: name, args })
const of = (item: string, field: string) => ({ field, of: item })
const EARLIEST = { literal: { type: 'instant', value: '1970-01-01T00:00:00Z' } }
const text = { type: 'text' }

const LIFECYCLE = keyViewOf({ subject: { title: '預約', summary: '分派' }, model: { kind: 'fsm', id: 'booking', initial: 'open', states: { open: { on: { assign: 'assigned' } }, assigned: {} } }, events: { assign: {} } } as never)

const NOUNS: readonly SemanticOperation[] = [
	noun('hosts', { type: 'list', identity: 'name', maxItems: 3, fields: [
		{ key: 'name', type: text },
		{ key: 'available', type: { type: 'boolean' } },
		{ key: 'priority', type: { type: 'integer', min: '1', max: '3' } },
		{ key: 'lastBookedAt', type: { type: 'instant', optional: true } },
	] }),
	noun('assignedHost', text),
	noun('assignment', { type: 'record', fields: [{ key: 'name', type: text }, { key: 'priority', type: { type: 'integer', min: '1', max: '3' } }] }),
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '排程', summary: '選主持人。' } },
	{ op: 'create', kind: 'operation', alias: 'tmp:book', data: { key: 'bookSlot', title: '預約', outcomes: [
		{ key: 'noHost', code: 'NO_HOST', title: '沒有人有空', kind: 'failure' },
		{ key: 'booked', code: 'BOOKED', title: '已分派', kind: 'success', changes: ['assignedHost', 'assignment'] },
	] } as unknown as JsonObject },
]
const AVAILABLE = op('eq', of('h', 'available'), { literal: { type: 'boolean', value: true } })
const BY_PRIORITY = { by: of('h', 'priority'), direction: 'desc' }
const BY_BOOKED = { by: op('coalesce', of('h', 'lastBookedAt'), EARLIEST) }
const BY_NAME = { by: of('h', 'name') }
const first = (orderBy: readonly unknown[] | undefined, result: unknown = of('h', 'name'), rest: object = {}) => ({ op: 'collect', list: 'hosts', as: 'h', where: AVAILABLE, ...(orderBy ? { orderBy } : {}), first: true, ...(result === undefined ? {} : { of: result }), ...rest })
/** 排程 55：優先度最高的先，相同時選最久沒被預約的。 */
const WRITTEN = [BY_PRIORITY, BY_BOOKED]
const optionalText = { type: 'text', optional: true }
const formula = (expression: unknown, type: unknown = optionalText) => rule('tmp:r', { expression: { formulas: { chosen: { type, expression } } } })
const SOMEONE = { predicates: { someoneAvailable: { predicate: { op: 'exists', list: 'hosts', as: 'h', holds: AVAILABLE } } } }
const booking = (orderBy: readonly unknown[]) => rule('tmp:r', {
	anchors: [{ operationId: 'bookSlot', kind: 'condition', outcome: 'noHost', predicate: 'someoneAvailable' }, { operationId: 'bookSlot', kind: 'effect', outcome: 'booked' }],
	expression: { ...SOMEONE, effects: [{ outcome: 'booked', set: { assignedHost: first(orderBy) } }] },
})

async function workspace(...operations: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...NOUNS, ...operations])
	return { engine, ids: result.aliases }
}
type Workspace = Awaited<ReturnType<typeof workspace>>
const found = async ({ engine, ids }: Workspace, alias = 'tmp:r') => (await validate(engine)).filter(item => item.node === ids[alias])
const codes = async (space: Workspace, alias?: string) => (await found(space, alias)).map(item => item.code)
const handoffReadiness = async ({ engine, ids }: Workspace, alias: string) => (await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids[alias]!, gitCommit: 'c', threads: async () => [] })).readiness.advisory
/** 提醒附的輸入裡，有空而且優先度最高的有幾位，和他們的名字是不是不同。 */
const leaders = (inputs: Readonly<Record<string, unknown>>) => {
	const hosts = (Object.values(inputs).find(Array.isArray) as { name: string; available: boolean; priority: string }[]).filter(host => host.available)
	const top = Math.max(...hosts.map(host => Number(host.priority)))
	return hosts.filter(host => Number(host.priority) === top)
}

describe('taking the first item (1, 2; D498 (2))', () => {
	it('stores IDs, reads back what was written and shows it as text', async () => {
		const written = first(WRITTEN)
		const { engine, ids } = await workspace(formula(written))
		const index = await indexOf(engine)
		const view = (await readSemanticNodeById(engine, ids['tmp:r']!)).view!
		expect(view.node.data.expression).toMatchObject({ formulas: { chosen: { expression: written } } })
		const world = indexWorld(index)
		const { id } = world.definitionsOf(ids['tmp:r']!)[0]!
		expect(JSON.stringify(world.definition(id)!.element)).not.toContain('lastBookedAt')
		expect(definitionText(world, id)).toBe('chosen = h.name of the first h in hosts where h.available = true ordered by h.priority descending, then coalesce(h.lastBookedAt, 1970-01-01T00:00:00Z) ascending')
	})

	it('computes the first item, and no value when none matches', async () => {
		const { engine } = await workspace(formula(first(WRITTEN)))
		const index = await indexOf(engine)
		const at = async (hosts: readonly object[]) => {
			return (await evaluateInIndex(index, { definitions: ['chosen'], inputs: { hosts } as unknown as JsonObject })).results[0]
		}
		const host = (name: string, priority: number, rest: object = {}) => ({ name, available: true, priority: String(priority), ...rest })
		expect(await at([host('Ann', 1), host('Bo', 2, { lastBookedAt: '2026-01-02T00:00:00Z' }), host('Cy', 2, { lastBookedAt: '2026-01-01T00:00:00Z' })])).toMatchObject({ value: 'Cy' })
		expect(await at([host('Ann', 1), host('Bo', 2, { available: false })])).toMatchObject({ value: 'Ann' })
		expect(JSON.stringify(await at([host('Ann', 1), host('Bo', 1)]))).toContain('ORDER_TIED')
		expect(JSON.stringify(await at([]))).not.toContain('ORDER_TIED')
	})

	it('accepts the example of the authoring skill, and says why a whole item does not fit a record type', async () => {
		const skill = await readFile(new URL('../skills/specdesk-semantic-spec/authoring.md', import.meta.url), 'utf8')
		const at = skill.indexOf('"op": "collect"')
		const example = JSON.parse(skill.slice(skill.lastIndexOf('{', at), skill.indexOf('```', at))) as unknown
		expect(await codes(await workspace(formula(example)))).toEqual([])
		const whole = Object.fromEntries(Object.entries(first([BY_NAME])).filter(([key]) => key !== 'of'))
		expect(await codes(await workspace(rule('tmp:r', { expression: { predicates: { someone: { predicate: op('isPresent', whole) } } } })))).toEqual([])
		const errors = (await found(await workspace(formula(whole, { noun: 'assignment', optional: true })))).filter(item => item.level === 'error')
		expect(errors.map(item => item.code)).toEqual(['expression.composition_invalid', 'expression.composition_invalid'])
		expect(errors[1]!.message).toContain('Unknown field "name": the formula has name, priority. Here name is a field of the items of a list')
		expect(errors[1]!.message).toContain('of: { record: { … } }')
	})

	it('refuses the forms that are not supported and reports a list without an order', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		for (const [expression, message] of [
			[{ ...first(WRITTEN), first: undefined, limit: { literal: { type: 'integer', value: '2' } } }, 'not supported yet'],
			[first([]), 'orderBy'],
			[first([{ by: of('other', 'priority') }]), 'other'],
			[first([{ by: of('h', 'rank') }]), 'rank'],
		] as const) {
			const refused = await refusalOf(write(engine, [...NOUNS, formula(JSON.parse(JSON.stringify(expression)))]))
			expect(JSON.stringify(refused)).toContain(JSON.stringify(message).slice(1, -1))
		}
		const errors = (await found(await workspace(formula(first(undefined))))).filter(item => item.level === 'error')
		expect(errors.map(item => item.code)).toEqual(['expression.composition_invalid'])
		expect(errors[0]!.message).toContain('write orderBy')
		expect(blocksMerge(errors)).toHaveLength(1)
	})
})

describe('items that come first together (3)', () => {
	it('says so for the hosts of an operation, and is quiet once the order is settled (scheduling 55)', async () => {
		const tied = await found(await workspace(booking(WRITTEN)))
		expect(tied.map(item => [item.level, item.kind, item.code])).toEqual([['advisory', 'unfinished', 'effect.order_tied']])
		expect(blocksMerge(tied)).toEqual([])
		expect(new Set(leaders(tied[0]!.sampling!.inputs!).map(host => host.name)).size).toBeGreaterThan(1)
		expect(await codes(await workspace(booking([...WRITTEN, BY_NAME])))).toEqual([])
	}, 60_000)

	it('says so for a formula once, where it is written', async () => {
		const space = await workspace(formula(first(WRITTEN)), rule('tmp:reads', { expression: { predicates: { isAnn: { predicate: op('eq', op('coalesce', { formula: 'chosen' }, { literal: { type: 'text', value: '' } }), { literal: { type: 'text', value: 'Ann' } }) } } } }))
		const tied = await found(space)
		expect(tied.map(item => [item.kind, item.code])).toEqual([['unfinished', 'formula.order_tied']])
		expect(tied[0]!.message).toContain('more than one item that comes first')
		expect(leaders(tied[0]!.sampling!.suggestion!.values).length).toBeGreaterThan(1)
		expect(await codes(space, 'tmp:reads')).toEqual([])
		expect(await codes(await workspace(formula(first([...WRITTEN, BY_NAME]))))).toEqual([])
		// 並列的幾筆結果一定相同：不用提醒。
		expect(await codes(await workspace(formula(first([BY_PRIORITY], of('h', 'priority')), { type: 'integer', optional: true })))).toEqual([])
	}, 60_000)

	it('says so for a property and for the assume of an anchor', async () => {
		const isAnn = op('eq', op('coalesce', first(WRITTEN), { literal: { type: 'text', value: '' } }), { literal: { type: 'text', value: 'Ann' } })
		const properties = { p: { holds: op('any', isAnn, op('not', isAnn)) } }
		expect(await codes(await workspace(rule('tmp:r', { expression: { properties } })))).toEqual(['property.order_tied'])
		// 操作的錨點不收 `assume`，狀態的 `invariant` 才收。
		const lifecycle: SemanticOperation = { op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: LIFECYCLE as JsonObject }
		const always = { always: { predicate: op('gte', { op: 'count', list: 'hosts' }, { literal: { type: 'integer', value: '0' } }) } }
		const anchored = await found(await workspace(lifecycle, rule('tmp:r', { expression: { predicates: always }, anchors: [{ lifecycleId: 'tmp:l', state: 'assigned', kind: 'invariant', predicate: 'always', assume: isAnn }] })))
		expect(anchored.map(item => item.code)).toContain('anchor.order_tied')
	}, 60_000)
})

describe('no item at all (4; D498 (1))', () => {
	it('names the list when the result needs a value', async () => {
		const settled = [...WRITTEN, BY_NAME]
		const space = await workspace(formula(first(settled), text))
		// 就緒檢查把清單的名稱帶到 Workbench。
		expect((await handoffReadiness(space, 'tmp:r')).filter(item => item.finding.code === 'formula.value_absent').map(item => [item.unmatched, item.missing])).toEqual([['hosts', undefined]])
		const needed = (await found(space)).filter(item => item.code === 'formula.value_absent')
		expect(needed).toHaveLength(1)
		expect(needed[0]).toMatchObject({ kind: 'unfinished', unmatched: 'hosts' })
		expect(needed[0]).not.toHaveProperty('missing')
		expect(needed[0]!.message).toContain('needs the first item of hosts when no item matches')
		expect(await codes(await workspace(formula(op('coalesce', first(settled), { literal: { type: 'text', value: '' } }), text)))).toEqual([])
	}, 60_000)

	it('asks the effect under its outcome: a condition that someone is available is enough', async () => {
		const effect = { anchors: [{ operationId: 'bookSlot', kind: 'effect', outcome: 'booked' }], expression: { effects: [{ outcome: 'booked', set: { assignedHost: first([...WRITTEN, BY_NAME]) } }] } }
		const alone = await found(await workspace(rule('tmp:r', effect)))
		expect(alone.map(item => [item.code, item.unmatched])).toEqual([['effect.value_absent', 'hosts']])
	}, 60_000)

	it('reads the fields of a chosen record', async () => {
		const set = (orderBy: readonly unknown[]) => ({ assignment: first(orderBy, { record: { name: of('h', 'name'), priority: of('h', 'priority') } }) })
		const data = (orderBy: readonly unknown[]) => ({ ...(booking(orderBy) as unknown as { data: object }).data, expression: { ...SOMEONE, effects: [{ outcome: 'booked', set: set(orderBy) }] } })
		expect(await codes(await workspace(rule('tmp:r', data([...WRITTEN, BY_NAME]))))).toEqual([])
		expect(await codes(await workspace(rule('tmp:r', data(WRITTEN))))).toEqual(['effect.order_tied'])
		// 兩條 Rule 算同一個名詞：順序不同時是已知矛盾。
		const other = rule('tmp:other', { anchors: [{ operationId: 'bookSlot', kind: 'effect', outcome: 'booked' }], expression: { effects: [{ outcome: 'booked', set: set([BY_NAME]) }] } })
		const { engine } = await workspace(rule('tmp:r', data([BY_PRIORITY, BY_NAME])), other)
		expect((await validate(engine)).map(item => item.code)).toContain('effect.conflict')
	}, 60_000)
})

describe('the requirement (5) and the examples (6)', () => {
	const HIGHEST = { holds: { op: 'forall', list: 'hosts', as: 'o', holds: op('any', op('not', op('eq', of('o', 'available'), { literal: { type: 'boolean', value: true } })), op('lte', of('o', 'priority'), op('coalesce', first([BY_PRIORITY], of('h', 'priority')), { literal: { type: 'integer', value: '0' } }))) } }
	const chosenPriority = (orderBy: readonly unknown[]) => ({ holds: { op: 'forall', list: 'hosts', as: 'o', holds: op('any', op('not', op('eq', of('o', 'available'), { literal: { type: 'boolean', value: true } })), op('lte', of('o', 'priority'), op('coalesce', first(orderBy, of('h', 'priority')), { literal: { type: 'integer', value: '0' } }))) } })

	it('finds that comparing the last booking first breaks the priority (scheduling 55)', async () => {
		const wrong = await found(await workspace(rule('tmp:r', { expression: { properties: { highest: chosenPriority([BY_BOOKED, BY_PRIORITY, BY_NAME]) } } })))
		expect(wrong.map(item => [item.kind, item.code])).toEqual([['knownContradiction', 'property.counterexample']])
		const right = await workspace(rule('tmp:r', { expression: { properties: { highest: chosenPriority([...WRITTEN, BY_NAME]), top: HIGHEST } } }))
		expect(await codes(right)).toEqual([])
		const world = indexWorld(await indexOf(right.engine))
		const levels = (await rulePropertyViews(world, right.ids['tmp:r']!)).map(view => JSON.stringify(view))
		expect(levels).toHaveLength(2)
		for (const level of levels) expect(level).toContain('"proved"')
	}, 60_000)

	it('reports examples that cannot tell the order, its direction or the filter', async () => {
		const row = (hosts: readonly object[], chosen: string) => ({ source: 'requirement', values: { hosts }, expect: { chosen } })
		const host = (name: string, priority: string, available = true) => ({ name, available, priority })
		const scenario = (rows: readonly object[]): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '選人', given: ['有主持人'], when: ['選主持人'], then: ['看到選到誰'], demonstrates: ['tmp:r'], examples: { inputs: ['hosts'], expects: ['chosen'], rows } } as unknown as JsonObject })
		const weak = async (rows: readonly object[]) => {
			const { engine, ids } = await workspace(formula(first([BY_PRIORITY, BY_NAME])), scenario(rows))
			const report = await ruleSpecMutation(await indexOf(engine), ids['tmp:r']!)
			return report.findings.map(item => [item.mutant.change as string, item.message] as const)
		}
		const missed = await weak([row([host('Ann', '1')], 'Ann')])
		expect(missed.map(([change]) => change).sort()).toEqual(['direction', 'direction', 'orderKey', 'orderKey', 'where'])
		expect(missed.find(([change]) => change === 'where')![1]).toContain('the where of this collect left out')
		expect(await weak([row([host('Ann', '1'), host('Bo', '2'), host('Cy', '3', false)], 'Bo'), row([host('Ann', '2'), host('Bo', '2')], 'Ann')])).toEqual([])
	}, 60_000)
})
