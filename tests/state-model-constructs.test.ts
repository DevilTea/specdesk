import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { ExpressionWorld } from '../src/platform/semantic/expression-world'
import { COMPARED, constructsUsed, notCompared } from '../src/platform/semantic/state-model/constructs'
import { relevantTo } from '../src/platform/semantic/state-model/relevant'
import { cmp, effect, failure, field, int, type Json, lamp, lit, noun, operation, outcome, pair, predicated, rule, TEXT, yes } from './support/state-model'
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

describe('只有牽連到、沒有讀到值的，也有名稱', () => {
	const NAME = { type: 'text', pattern: '[a-z]+' }
	it('指出主體的名詞', async () => {
		const found = await used([noun('acc', NAME), number('x', { per: { nounId: 'acc' } }), ...does('go', { x: plus('x') }, ['acc'])])
		expect(found).toEqual(expect.arrayContaining(['noun.per:nounId', 'noun:text', 'noun.setting:text.pattern']))
	})

	it('per 一路經過的每一份 Lifecycle，和最後的名詞', async () => {
		const chain = [noun('acc', NAME), lamp('first', { per: { nounId: 'acc' } }), lamp('second', { per: { lifecycleId: 'tmp:first' } }), lamp('third', { per: { lifecycleId: 'tmp:second' } })]
		const space = await relevanceSpace(cleanup, [...chain, number('x', { per: { lifecycleId: 'tmp:third' } }), ...does('go', { x: plus('x') }, ['acc'])], POSITIVE)
		const found = usedIn(space)
		expect(space.names(found.get('lifecycle:fsm')!.map(place => place.resource))).toEqual(['first', 'second', 'third'])
		expect(space.names(found.get('lifecycle.per:lifecycleId')!.map(place => place.resource))).toEqual(['second', 'third'])
		expect(space.names(found.get('noun.setting:text.pattern')!.map(place => place.resource))).toEqual(['acc'])
	})

	it('只有 creates 用到的 Lifecycle，和 whenExists', async () => {
		const made = [noun('acc', TEXT), pair('visit', { per: { nounId: 'acc' } }), number('x'), operation('go', [failure('taken'), outcome('done', { creates: 'tmp:visit', whenExists: 'taken', changes: ['x'] })], ['acc'])]
		expect(await used(made)).toEqual(expect.arrayContaining(['lifecycle:composition', 'lifecycle.per:nounId', 'outcome.creates', 'outcome.setting:whenExists']))
	})

	it('改到但值不放的名詞，看它屬於誰', async () => {
		const found = await used([lamp('car', { per: { lifecycleId: 'tmp:garage' } }), lamp('garage'), number('x'), number('trips', { per: { lifecycleId: 'tmp:car' } }), ...does('go', { x: plus('x'), trips: plus('trips') })])
		expect(found).toEqual(expect.arrayContaining(['noun.per:lifecycleId', 'noun.per:system', 'lifecycle.per:lifecycleId', 'lifecycle.per:none']))
	})

	it('沒有地方讀的 ref 參數，清單欄位和集合裡的也是', async () => {
		const people = noun('people', { type: 'list', identity: 'id', fields: [field('id', TEXT)] }, { initial: [], ...SYSTEM })
		const go = (type: Json) => [number('x'), people, noun('who', type), ...does('go', { x: plus('x') }, ['who'])]
		expect(await used(go({ type: 'list', fields: [field('of', { type: 'ref', list: 'people' })], maxItems: 2 }))).toEqual(expect.arrayContaining(['list.field:ref', 'noun.setting:list.maxItems', 'noun.list:no_identity']))
		expect(await used(go({ type: 'set', of: { type: 'ref', list: 'people' } }))).toContain('noun.set_of:ref')
	})

	it('已刪除的操作和 Rule 不列', async () => {
		const space = await relevanceSpace(cleanup, [number('x'), ...does('go', { x: plus('x') }), ...does('fold', { x: cmp('min', n('x'), int(3)) })], POSITIVE)
		const without = (name: string) => new ExpressionWorld(space.world.resources.map(item => item.id === space.id(name) ? { ...item, deleted: true } : item))
		expect([...usedIn(space).keys()]).toContain('op:min:integer')
		expect([...usedIn(space, without('fold')).keys()]).not.toContain('op:min:integer')
		const loose = [...usedIn(space, without('foldEffect')).keys()]
		expect(loose).not.toContain('op:min:integer')
		expect(loose).toContain('outcome.effect:missing')
	})
})

describe('型別和運算的設定', () => {
	it('集合每一個值的設定，存下來的 ref 集合', async () => {
		const tags = (of: Json, extra: Json = {}) => [noun('people', { type: 'list', identity: 'id', fields: [field('id', TEXT)] }, { initial: [], ...SYSTEM }), noun('tags', { type: 'set', of, ...extra }, { initial: [], ...SYSTEM }), ...does('go', { tags: n('tags') })]
		const claims = always({ op: 'isEmpty', args: [n('tags')] })
		expect(await used(tags({ type: 'text', pattern: '[a-z]+', maxLength: 5 }, { maxItems: 3 }), claims)).toEqual(expect.arrayContaining(['noun.set_of:text', 'noun.set_of.setting:text.pattern', 'noun.set_of.setting:text.maxLength', 'noun.setting:set.maxItems']))
		expect(await used(tags({ type: 'integer', min: '0', max: '9' }), claims)).toEqual(expect.arrayContaining(['noun.set_of.setting:integer.min', 'noun.set_of.setting:integer.max']))
		expect(await used(tags({ type: 'ref', list: 'people' }), claims)).toEqual(expect.arrayContaining(['noun.set_of:ref', 'noun:list']))
	})

	it('進位、小數位數、字面值的單位和 foldCase 的換法', async () => {
		const price = (key: string) => noun(key, { type: 'decimal', scale: 2 }, { initial: '0.00', ...SYSTEM })
		const half = { literal: { type: 'decimal', value: '0.5' } }
		const up = { op: 'round', arg: { op: 'mul', args: [n('w'), half] }, scale: 2, rounding: 'up' }
		const found = await used([price('w'), ...does('go', { w: up })], always(cmp('gte', n('w'), { literal: { type: 'decimal', value: '0' } })))
		expect(found).toEqual(expect.arrayContaining(['op:round.setting:rounding:up', 'op:round.setting:scale', 'op:mul:decimal']))
		const weight = [noun('w', { type: 'integer', unit: 'kg' }, { initial: '0', ...SYSTEM }), ...does('go', { w: n('w') })]
		expect(await used(weight, always(cmp('gte', n('w'), { literal: { type: 'integer', value: '0', unit: 'kg' } })))).toEqual(expect.arrayContaining(['literal.setting:integer.unit', 'noun.setting:integer.unit']))
		const word = [noun('word', TEXT, { initial: 'a', ...SYSTEM }), ...does('go', { word: n('word') })]
		expect(await used(word, always(cmp('eq', { op: 'foldCase', arg: n('word'), letters: 'ascii' }, lit('text', 'a'))))).toEqual(expect.arrayContaining(['op:foldCase:text', 'op:foldCase.setting:letters:ascii', 'op:eq:text']))
	})

	it('if 的兩支型別不同時看不出來', async () => {
		const pick = (otherwise: Json) => ({ op: 'if', condition: cmp('gt', n('x'), int(3)), then: n('x'), else: otherwise })
		const base = [number('x'), noun('price', { type: 'decimal', scale: 2 }, { initial: '0.00', ...SYSTEM }), ...does('go', { x: plus('x') })]
		expect(await used(base, always(cmp('gte', pick(int(3)), int(0))))).toEqual(expect.arrayContaining(['op:gte:integer', 'op:if:integer']))
		const space = await relevanceSpace(cleanup, base, POSITIVE)
		const claim = { ...space.claim(), claim: { ...space.claim().claim, assert: { op: 'gte', args: [{ op: 'if', condition: yes(lit('boolean', true)), then: { noun: space.id('x') }, else: { noun: space.id('price') } }, int(0)] } } } as unknown as ReturnType<typeof space.claim>
		expect([...constructsUsed(space.world, space.relevant(), claim, space.id('claims')).keys()]).toEqual(expect.arrayContaining(['op:if:decimal+integer', 'op:gte:integer+other']))
	})

	it('公式和決策表輸出宣告的型別', async () => {
		const table = (type: Json) => rule('tmp:table', { decisionTable: { key: 'level', inputs: ['x'], outputs: [{ key: 'o', type }], hitPolicy: 'unique', rules: [{ key: 'low', when: { x: { lte: '2' } }, then: { o: '1' } }, { key: 'high', when: { x: { gt: '2' } }, then: { o: '2' } }] } })
		const formula = (type: Json) => rule('tmp:sum', { expression: { formulas: { sum: { type, expression: plus('x') } } } })
		const base = [number('x'), noun('small', { type: 'integer', min: '0', max: '9' }), ...does('go', { x: plus('x') })]
		const sum = async (type: Json) => (await used([...base, formula(type)], always(cmp('gte', { op: 'coalesce', args: [{ formula: 'sum' }, int(0)] }, int(0))))).filter(item => item.startsWith('formula'))
		expect(await sum(NUMBER)).toEqual(['formula:integer'])
		expect(await sum({ ...NUMBER, min: '0', max: '9' })).toEqual(['formula.setting:integer.max', 'formula.setting:integer.min', 'formula:integer'])
		expect(await sum({ ...NUMBER, optional: true })).toEqual(['formula.setting:integer.optional', 'formula:integer'])
		expect(await sum({ noun: 'small' })).toEqual(['formula.setting:integer.max', 'formula.setting:integer.min', 'formula:borrowed', 'formula:integer'])
		const level = async (type: Json) => (await used([...base, table(type)], always(cmp('gte', { output: 'level.o' }, int(0))))).filter(item => item.startsWith('table.output'))
		expect(await level(NUMBER)).toEqual(['table.output:integer'])
		expect(await level({ ...NUMBER, min: '0', max: '9' })).toEqual(['table.output.setting:integer.max', 'table.output.setting:integer.min', 'table.output:integer'])
		expect(await level({ noun: 'small' })).toEqual(['table.output.setting:integer.max', 'table.output.setting:integer.min', 'table.output:borrowed', 'table.output:integer'])
	})

	it('決策表的欄讀合成的 Lifecycle 的一個 member，和讀整份的分開', async () => {
		const table = (key: string, input: Json, column: string) => rule(`tmp:${key}`, { decisionTable: { key, inputs: [input], outputs: [{ key: 'o', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'on', when: { [column]: 'on' }, then: { o: true } }, { key: 'off', when: { [column]: 'off' }, then: { o: false } }] } })
		const reads = async (output: string) => (await used([number('x'), pair('duo', SYSTEM), lamp('lamp', SYSTEM), table('member', { lifecycleId: 'tmp:duo', member: ['left'] }, 'left'), table('whole', { lifecycleId: 'tmp:lamp' }, 'lamp'), ...does('go', { x: plus('x') })], always(yes({ output })))).filter(item => /^table\.(?:input|cell)/u.test(item))
		expect(await reads('member.o')).toEqual(['table.cell:value:lifecycle.member', 'table.input:lifecycle.member'])
		expect(await reads('whole.o')).toEqual(['table.cell:value:lifecycle', 'table.input:lifecycle'])
	})

	it('決策表的操作欄', async () => {
		const table = rule('tmp:table', { anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'decides', inputs: [{ operation: true }, 'x'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'low', when: { operation: 'go', x: { lte: '2' } }, then: { result: 'done' } }, { key: 'high', when: { operation: 'go', x: { gt: '2' } }, then: { result: 'refused' } }] } })
		expect(await used([number('x'), ...does('go', { x: plus('x') }), table])).toEqual(expect.arrayContaining(['table.input:operation', 'table.cell:value:operation']))
	})

	it('合成的 Lifecycle 讀哪一個 member', async () => {
		expect(await used([pair('duo', SYSTEM), operation('go', [outcome('done', { events: [{ lifecycleId: 'tmp:duo', event: 'flipBoth' }] })])], always({ state: { lifecycleId: 'tmp:duo', member: ['left'] }, in: ['off'] }))).toEqual(expect.arrayContaining(['lifecycle:composition', 'read:state.member']))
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

	it('操作、結果的每一項、決策表的每一層和不是運算的節點', async () => {
		const table = rule('tmp:table', { anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'decides', inputs: ['x'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'low', when: { x: { lte: '2' } }, then: { result: 'done' } }, { key: 'high', when: { x: { gt: '2' } }, then: { result: 'refused' } }] } })
		const rows = noun('rows', { type: 'list', fields: [field('v', NUMBER)] }, { initial: [], ...SYSTEM })
		const formula = rule('tmp:sum', { expression: { formulas: { sum: { type: NUMBER, expression: plus('x') } } } })
		const space = await relevanceSpace(cleanup, [
			number('x'), rows, noun('step', NUMBER), lamp('lamp', SYSTEM), table, formula,
			operation('go', [failure('refused'), outcome('done', { changes: ['x', 'rows'], choices: [{ noun: 'step', fresh: true }], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'refused' }] })]),
			effect('tmp:goEffect', 'go', 'done', { x: plus('x') }), effect('tmp:rowsEffect', 'go', 'done', { rows: { edit: { remove: { where: cmp('gt', { field: 'v' }, int(3)) }, add: [{ record: { v: int(1) } }] } } }),
		], always(cmp('gte', { op: 'coalesce', args: [{ formula: 'sum' }, { op: 'count', list: 'rows', where: cmp('gt', { field: 'v' }, int(1)) }] }, int(0))))
		const before = [...usedIn(space).keys()]
		/** 每一個符合的物件都多一個欄位；多出來的名稱。 */
		const marked = (name: string, matches: (value: Json, key: string) => boolean) => {
			const mark = (value: unknown, key: string): unknown => {
				if (Array.isArray(value)) return value.map(item => mark(item, key))
				if (typeof value !== 'object' || value === null) return value
				const inside = Object.fromEntries(Object.entries(value).map(([own, item]) => [own, mark(item, own)]))
				return matches(value as Json, key) ? { ...inside, later: 1 } : inside
			}
			return [...usedIn(space, replaced(space, name, data => mark(data, '') as Json)).keys()].filter(item => !before.includes(item))
		}
		expect(marked('go', (_, key) => key === '')).toEqual(['operation.setting:later'])
		expect(marked('go', (_, key) => key === 'outcomes')).toEqual(['outcome.setting:later'])
		expect(marked('go', (_, key) => key === 'choices')).toEqual(['outcome.choice.setting:later'])
		expect(marked('go', (_, key) => key === 'events')).toEqual(['outcome.event.setting:later'])
		expect(marked('table', (_, key) => key === 'inputs')).toEqual(['table.input.setting:later'])
		expect(marked('table', (_, key) => key === 'source')).toEqual(['table.input.source.setting:later'])
		expect(marked('table', (_, key) => key === 'rules')).toEqual(['table.row.setting:later'])
		expect(marked('table', (_, key) => key === 'outputs')).toEqual(['table.output.setting:later'])
		expect(marked('goEffect', value => typeof value.noun === 'string')).toEqual(['read:noun.setting:later'])
		expect(marked('rowsEffect', value => typeof value.field === 'string')).toEqual(['read:field.setting:later'])
		expect(marked('rowsEffect', (_, key) => key === 'remove')).toEqual(['edit:remove.setting:later'])
		expect(marked('rowsEffect', (_, key) => key === 'add')).toEqual(['edit:add.setting:later'])
		expect(marked('sum', value => Object.hasOwn(value, 'expression') && Object.hasOwn(value, 'type'))).toEqual(['definition.setting:later'])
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
