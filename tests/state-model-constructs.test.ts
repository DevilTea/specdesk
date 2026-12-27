import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { ExpressionWorld } from '../src/platform/semantic/expression-world'
import { COMPARED, constructsUsed, notCompared } from '../src/platform/semantic/state-model/constructs'
import { relevantTo } from '../src/platform/semantic/state-model/relevant'
import { cmp, effect, failure, field, int, type Json, lamp, lit, noun, operation, outcome, predicated, rule, TEXT, yes } from './support/state-model'
import { relevanceSpace, type RelevanceSpace } from './support/state-relevance'

// 主張用到哪些寫法（17 §7；D558）：沒有對照過的一律沒有查完，所以每一種都要有名稱，不認得的也要。

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const NUMBER = { type: 'integer' }
const SYSTEM = { per: 'system' }
const n = (key: string): Json => ({ noun: key })
const number = (key: string, extra: Json = SYSTEM) => noun(key, NUMBER, { initial: '0', ...extra })
const plus = (key: string, by: unknown = int(1)) => cmp('add', n(key), by)
const does = (key: string, set: Json, params: readonly string[] = [], extra: Json = {}): readonly SemanticOperation[] => [operation(key, [failure('refused'), outcome('done', { changes: Object.keys(set), ...extra })], params), effect(`tmp:${key}Effect`, key, 'done', set)]
const always = (assert: unknown, extra: Json = {}): Json => ({ c: { kind: 'invariant', assert, ...extra } })
const POSITIVE = always(cmp('gte', n('x'), int(0)))

const usedIn = (space: RelevanceSpace, world = space.world) => constructsUsed(world, relevantTo(world, space.claim()), space.claim(), space.id('claims'))
async function used(operations: readonly SemanticOperation[], claims: Json = POSITIVE): Promise<readonly string[]> {
	return [...usedIn(await relevanceSpace(cleanup, operations, claims)).keys()]
}

describe('用到的寫法', () => {
	it('最小的一份規格：每一種都列出來，說得出在哪裡', async () => {
		const space = await relevanceSpace(cleanup, [number('x'), ...does('go', { x: plus('x') })], POSITIVE)
		const found = usedIn(space)
		expect([...found.keys()]).toEqual(['claim.assert:data', 'claim:invariant', 'literal:integer', 'noun.initial:integer', 'noun.per:system', 'noun:integer', 'op:add:integer', 'op:gte:integer', 'outcome.changes', 'read:noun'])
		expect(found.get('noun:integer')!.map(place => space.names([place.resource])[0])).toEqual(['x'])
		expect(found.get('op:add:integer')!.map(place => [space.names([place.resource])[0], space.names([place.element!])[0]])).toEqual([['goEffect', 'x']])
		expect(found.get('read:noun')!.map(place => space.names([place.resource])[0]).sort()).toEqual(['claims', 'goEffect'])
	})

	it('和主張無關的寫法、沒有地方讀的參數不列', async () => {
		const found = await used([number('x'), noun('word', { type: 'text', pattern: '[a-z]+' }), noun('memo', TEXT, { initial: 'a', ...SYSTEM }), ...does('go', { x: plus('x'), memo: n('memo') }, ['word'])])
		expect(found.filter(item => item.includes('text'))).toEqual([])
	})

	it('讀到的參數和挑的值列它的型別和設定', async () => {
		const found = await used([number('x'), noun('step', { type: 'integer', min: '1' }), noun('picked', { type: 'integer', max: '9' }), ...does('go', { x: plus('x', n('step')) }, ['step'], { choices: [{ noun: 'picked', fresh: true }] })])
		expect(found).toEqual(expect.arrayContaining(['noun.setting:integer.min', 'noun.setting:integer.max', 'operation.params', 'outcome.choice:fresh:integer']))
	})

	it('清單：欄位的型別、筆數、識別欄位和改法', async () => {
		const list = (extra: Json) => noun('rows', { type: 'list', fields: [field('id', TEXT), field('level', { ...NUMBER, optional: true })], ...extra }, { initial: [], ...SYSTEM })
		const claims = always(cmp('gte', { op: 'sum', list: 'rows', of: { op: 'coalesce', args: [{ field: 'level' }, int(0)] } }, int(0)))
		const found = await used([list({ identity: 'id', maxItems: 3 }), noun('newId', TEXT), ...does('go', { rows: { edit: { add: [{ record: { id: n('newId'), level: int(1) } }], remove: { where: cmp('eq', { field: 'id' }, n('newId')) } } } }, ['newId'])], claims)
		expect(found).toEqual(expect.arrayContaining(['edit:add', 'edit:remove', 'edit:several_kinds', 'list.field.setting:integer.optional', 'list.field:text', 'noun.setting:list.maxItems', 'noun:list', 'op:coalesce:integer', 'op:sum:list', 'op:sum:of:integer', 'op:eq:text', 'read:field']))
		expect(found).not.toContain('noun.list:no_identity')
	})

	it('同一個運算比不同的型別是不同的寫法', async () => {
		const flags = [number('x'), noun('on', { type: 'boolean' }, { initial: false, ...SYSTEM }), ...does('go', { x: plus('x'), on: lit('boolean', true) })]
		expect(await used(flags, always(yes(n('on'))))).toContain('op:eq:boolean')
		expect(await used(flags, always(cmp('eq', n('x'), int(0))))).not.toContain('op:eq:boolean')
	})

	it('Lifecycle、事件和主張的寫法', async () => {
		const found = await used([noun('id', TEXT), lamp('lamp', { per: { nounId: 'id' } }), operation('press', [failure('refused'), outcome('done', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'refused' }] })], ['id'])], { c: { kind: 'recoverability', for: ['id'], when: { state: { lifecycleId: 'tmp:lamp' }, in: ['on'] }, assert: { happens: { operationId: 'press', outcome: 'done' } } } })
		expect(found).toEqual(expect.arrayContaining(['claim:recoverability', 'claim.for:one', 'claim.when:state', 'claim.assert:happens', 'environment.event', 'happens', 'happens.outcome', 'lifecycle:fsm', 'lifecycle.per:nounId', 'outcome.events', 'outcome.when_unavailable', 'read:state']))
	})

	it('條件、決策表和文字的條件', async () => {
		const table = rule('tmp:table', { anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'decides', inputs: ['x'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'low', when: { x: { lte: '2' } }, then: { result: 'done' } }, { key: 'high', when: { x: { gt: '2' } }, then: { result: 'refused' } }] } })
		const base = [number('x'), ...does('go', { x: plus('x') })]
		expect(await used([...base, table])).toEqual(expect.arrayContaining(['operation.condition:table', 'table.cell:interval:noun:integer', 'table.hit_policy:unique', 'table.input:noun:integer', 'table.output:outcome']))
		expect(await used([...base, predicated('permission', 'tmp:allowed', 'go', 'refused', cmp('lt', n('x'), int(3)))])).toContain('operation.permission:predicate')
		expect(await used([...base, rule('tmp:words', { anchors: [{ operationId: 'go', kind: 'condition', outcome: 'refused' }] })])).toContain('operation.condition:text')
	})

	it('漏寫的 effect 和好幾個 effect', async () => {
		expect(await used([number('x'), operation('go', [outcome('done', { changes: ['x'] })])])).toContain('outcome.effect:missing')
		expect(await used([number('x'), ...does('go', { x: plus('x') }), effect('tmp:again', 'go', 'done', { x: plus('x') })])).toContain('outcome.effect:several')
	})
})

describe('不認得的寫法也有名稱', () => {
	/** 把一個資源的內容換掉，模擬之後加的寫法。 */
	const replaced = (space: RelevanceSpace, name: string, change: (data: Json) => Json) => new ExpressionWorld(space.world.resources.map(item => item.id === space.id(name) ? { ...item, data: change(item.data) as typeof item.data } : item))

	it('名詞的新欄位；型別有不認得的設定時解不出來', async () => {
		const space = await relevanceSpace(cleanup, [number('x'), ...does('go', { x: plus('x') })], POSITIVE)
		expect([...usedIn(space, replaced(space, 'x', data => ({ ...data, later: true }))).keys()]).toContain('noun.setting:later')
		expect([...usedIn(space, replaced(space, 'x', data => ({ ...data, type: { type: 'integer', step: '2' } }))).keys()]).toContain('noun:unresolved')
	})

	it('欄位沿用別的名詞的型別，看得出來', async () => {
		const rows = noun('rows', { type: 'list', fields: [field('level', { noun: 'base' })] }, { initial: [], ...SYSTEM })
		const operations = [noun('base', { type: 'integer', min: '0' }), rows, operation('go', [outcome('done', { changes: ['rows'] })])]
		expect(await used(operations, always(cmp('gte', { op: 'count', list: 'rows' }, int(0))))).toEqual(expect.arrayContaining(['list.field:borrowed', 'list.field:integer', 'list.field.setting:integer.min', 'noun.list:no_identity']))
	})

	it('主張的新欄位', async () => {
		const space = await relevanceSpace(cleanup, [number('x'), ...does('go', { x: plus('x') })], POSITIVE)
		const claim = { ...space.claim(), claim: { ...space.claim().claim, within: 'PT1H' } } as ReturnType<typeof space.claim>
		expect([...constructsUsed(space.world, space.relevant(), claim, space.id('claims')).keys()]).toContain('claim.setting:within')
	})

	it('新的運算和形狀', async () => {
		const space = await relevanceSpace(cleanup, [number('x'), ...does('go', { x: plus('x') })], POSITIVE)
		const written = (entry: Json) => replaced(space, 'goEffect', (data) => {
			const expression = data.expression as Json & { effects: readonly Json[] }
			return { ...data, expression: { ...expression, effects: [{ ...expression.effects[0], set: { [space.id('x')]: entry } }] } }
		})
		expect([...usedIn(space, written({ op: 'modulo', args: [{ noun: space.id('x') }, int(2)] })).keys()]).toContain('op:modulo:integer')
		expect([...usedIn(space, written({ previous: true })).keys()]).toContain('form:previous')
	})
})

describe('對照過的清單', () => {
	it('現在是空的，所以每一種都沒有對照過；列了的不算', async () => {
		const found = usedIn(await relevanceSpace(cleanup, [number('x'), ...does('go', { x: plus('x') })], POSITIVE))
		expect(COMPARED.size).toBe(0)
		expect(notCompared(found)).toEqual(found)
		expect([...notCompared(found, new Set([...found.keys()].filter(item => item !== 'op:add:integer'))).keys()]).toEqual(['op:add:integer'])
	})
})
