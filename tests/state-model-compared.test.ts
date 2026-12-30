import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { factsOf } from '../src/platform/semantic/state-model/facts'
import { valuesOf } from '../src/platform/semantic/state-model/values'
import { does, FALSE, flag, happens, n, SYSTEM, TRUE } from './support/state-claim'
import { cmp, failure, field, int, type Json, lamp, lit, noun, operation, outcome, predicated, rule, TEXT, yes } from './support/state-model'
import { relevanceSpace } from './support/state-relevance'

// `fresh` 挑的值有沒有地方拿去比（17 §5.1「要放幾個主體」、D585 (4)）：都沒有才不算用掉。每一種比法各一題，答案照 17 章手推。

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const NEW = { choices: [{ noun: 'z', fresh: true }] }
const X = lit('text', 'x')
const NUMBER = { type: 'integer', min: '1' }
const start = (type: Json) => ({ ...SYSTEM, initial: type === TEXT ? 'zz' : '77' })
const row = (record: Json): Json => ({ edit: { add: [{ record }] } })
const some = (op: string, body: Json): Json => ({ op, list: 'rows', as: 'r', ...body })
const code = { field: 'code', of: 'r' }

/** `pick` 挑一個編號，加進 `rows`；`go` 要有一筆才做得到，主張是回得到 `ready`。`extra` 是另外加的，`also` 是 `go` 的另一個條件。 */
async function spent(extra: readonly SemanticOperation[] = [], { also, type = TEXT, set = {}, assert = yes(n('ready')) }: Readonly<{ also?: Json; type?: Json; set?: Json; assert?: Json }> = {}): Promise<string> {
	const spec = [
		noun('z', type), flag('ready'), noun('rows', { type: 'list', identity: 'id', fields: [field('id', type), field('code', type)] }, { ...SYSTEM, initial: [] }), ...extra,
		...does('pick', { rows: row({ id: n('z'), code: n('z') }), ...set }, { extra: NEW }), ...does('go', { ready: TRUE }, { when: cmp('gt', { op: 'count', list: 'rows' }, int(0)) }), ...does('reset', { ready: FALSE }),
		...(also ? [predicated('condition', 'tmp:also', 'go', 'refused', also)] : []),
	]
	const space = await relevanceSpace(cleanup, spec, { c: { kind: 'recoverability', assert } })
	const relevant = space.relevant()
	expect([...relevant.spent]).toContain(type.type)
	return [...valuesOf(space.world, factsOf(space.world, relevant, space.claim()), relevant, space.claim()).spent].join(' ')
}

describe('沒有拿去比：不算用掉', () => {
	it('只存進清單，識別欄位只放直接用 `fresh` 挑的', async () => {
		expect(await spent()).toBe('')
		expect(await spent([], { type: NUMBER })).toBe('')
	})

	it('原封不動存來存去，最後沒有人比', async () => {
		const kept = [noun('last', TEXT, start(TEXT)), noun('kept', TEXT, start(TEXT)), flag('open'), ...does('keep', { kept: { op: 'if', condition: yes(n('open')), then: n('last'), else: n('kept') }, rows: { edit: { change: { set: { code: n('last') } } } } })]
		expect(await spent(kept, { set: { last: n('z') } })).toBe('')
	})

	it('同一份清單比的是別的欄位', async () => {
		const other = [noun('tags', { type: 'list', fields: [field('tag', TEXT), field('own', TEXT)] }, { ...SYSTEM, initial: [] })]
		expect(await spent(other, { set: { tags: row({ tag: X, own: n('z') }) }, also: { op: 'exists', list: 'tags', as: 'r', holds: cmp('eq', { field: 'tag', of: 'r' }, X) } })).toBe('')
	})
})

describe('拿去比：算用掉', () => {
	const last = [noun('last', TEXT, start(TEXT))]
	const store = { set: { last: n('z') } }

	it('存進名詞之後，條件拿它來比', async () => {
		expect(await spent(last, { ...store, also: cmp('eq', n('last'), X) })).toBe('text')
	})

	it('再存進另一個名詞才比', async () => {
		expect(await spent([...last, noun('kept', TEXT, start(TEXT)), ...does('keep', { kept: n('last') })], { ...store, also: cmp('eq', n('kept'), X) })).toBe('text')
	})

	it.each([
		['exists', some('exists', { holds: cmp('eq', code, X) })],
		['forall', some('forall', { holds: cmp('neq', code, X) })],
		['count 的 where', cmp('gt', some('count', { where: cmp('eq', code, X) }), int(0))],
		['照它排序取第一筆', cmp('eq', some('collect', { orderBy: [{ by: code }], first: true, of: code }), X)],
	])('經過清單的欄位：%s', async (_, also) => {
		expect(await spent([], { also })).toBe('text')
	})

	it('經過公式和 `definedBy`', async () => {
		const formula = rule('tmp:copied', { expression: { formulas: { copied: { type: TEXT, expression: n('last') } } } })
		expect(await spent([...last, formula], { ...store, also: cmp('eq', { formula: 'copied' }, X) })).toBe('text')
		expect(await spent([...last, formula, noun('shown', TEXT, { definedBy: { formula: 'copied' } })], { ...store, also: cmp('eq', n('shown'), X) })).toBe('text')
	})

	it('經過決策表：一欄是 Predicate，或直接是整數的名詞', async () => {
		const table = (input: string, on: Json) => rule('tmp:sorted', { decisionTable: { key: 'sorted', inputs: [input], outputs: [{ key: 'o', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'on', when: on, then: { o: true } }, { key: 'off', then: { o: false } }] } })
		const isX = rule('tmp:isX', { expression: { predicates: { isX: { predicate: cmp('eq', n('last'), X) } } } })
		expect(await spent([...last, isX, table('isX', { isX: true })], { ...store, also: yes({ output: 'sorted.o' }) })).toBe('text')
		expect(await spent([noun('last', NUMBER, start(NUMBER)), table('last', { last: '5' })], { ...store, type: NUMBER, also: yes({ output: 'sorted.o' }) })).toBe('integer')
	})

	it('`choices` 的限制、`effect` 的 `if` 條件、移除哪幾筆', async () => {
		expect(await spent([predicated('choice', 'tmp:only', 'pick', 'done', cmp('neq', n('z'), X))])).toBe('text')
		expect(await spent([...last, flag('hit')], { set: { last: n('z'), hit: { op: 'if', condition: cmp('eq', n('z'), X), then: TRUE, else: FALSE } }, also: yes(n('hit')) })).toBe('text')
		expect(await spent(does('drop', { rows: { edit: { remove: { as: 'r', where: cmp('eq', code, X) } } } }))).toBe('text')
	})

	it('主張的條件和 `with`', async () => {
		expect(await spent(last, { ...store, assert: cmp('eq', n('last'), X) })).toBe('text')
		expect(await spent([], { assert: happens('pick', 'done', { z: X }) })).toBe('text')
	})

	it('存進識別欄位的還有別的來源：可能和挑過的重複', async () => {
		expect(await spent([noun('p', TEXT), ...does('note', { rows: row({ id: n('p'), code: X }) }, { params: ['p'] })])).toBe('text')
	})

	it('有 `ref` 指到它、用它指出主體', async () => {
		const chosen = noun('chosen', { type: 'list', fields: [field('of', { type: 'ref', list: 'rows' })] }, { ...SYSTEM, initial: [] })
		expect(await spent([chosen, noun('p', TEXT), ...does('choose', { chosen: row({ of: n('p') }) }, { params: ['p'] })], { also: cmp('gt', { op: 'count', list: 'chosen' }, int(0)) })).toBe('text')
		const made = [lamp('truck', { per: { nounId: 'tmp:z' } }), operation('make', [failure('no'), outcome('done', { creates: 'tmp:truck', changes: ['ready'], ...NEW })])]
		expect(await spent(made)).toBe('text')
	})
})
