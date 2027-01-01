import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ExpressionLiteral } from 'bedrock/expression'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { ExpressionWorld } from '../src/platform/semantic/expression-world'
import { checkClaim } from '../src/platform/semantic/state-model/check-claim'
import { constructsUsed } from '../src/platform/semantic/state-model/constructs'
import { relevantTo } from '../src/platform/semantic/state-model/relevant'
import { wordsOf } from '../src/platform/semantic/state-model/texts'
import { all, any, claimSpace, does, happens, n, not, plus, SYSTEM } from './support/state-claim'
import { claimsWorkspace, cmp, FEATURE, field, findings, int, type Json, listed, lit, noun, rule, TEXT, yes } from './support/state-model'

// 寫死的值寫在哪裡都要試到（17 §1.1、§5.1；#420 審查）：每一種寫得出值的位置各一題，文字和數字用同一張表。答案照 17 章手推。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const always = (assert: Json, extra: Json = {}): Json => ({ kind: 'invariant', assert, ...extra })
/** 型別、一開始的值、要找到的值、字面值的型別。 */
const KINDS: Readonly<Record<string, readonly [type: Json, start: string, sought: string, literal: string]>> = {
	列不完的文字: [{ type: 'text', pattern: '[0-9]{4}' }, '0000', '4321', 'text'],
	整數: [{ type: 'integer' }, '0', '4321', 'integer'],
	有上下限的整數: [{ type: 'integer', min: '0', max: '9999' }, '0', '4321', 'integer'],
}

describe.each(Object.entries(KINDS))('%s', (_, [type, start, sought, kind]) => {
	const one = (value: string) => lit(kind, value)
	const set = (...values: readonly string[]): Json => ({ literal: { type: 'set', of: kind, values } })
	const both = set(start, sought)
	const put = [noun('p', type), noun('last', type, { ...SYSTEM, initial: start }), ...does('put', { last: n('p') }, { params: ['p'] })]
	const first = cmp('eq', n('last'), one(start))
	const table = (when: Json) => rule('tmp:s', { decisionTable: { key: 'sorted', inputs: ['last'], outputs: [{ key: 'o', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'on', when, then: { o: true } }, { key: 'off', then: { o: false } }] } })
	const tags = (...initial: readonly string[]) => noun('tags', { type: 'set', of: type }, { ...SYSTEM, initial })
	const formula = (expression: Json, of: Json) => rule('tmp:own', { expression: { formulas: { d: { type: of, expression } } } })
	/** 存著的是 `sought` 才會不成立。 */
	const rows: Readonly<Record<string, readonly [operations: readonly SemanticOperation[], claim: Json]>> = {
		'一個值，主張': [put, always(any(first, cmp('neq', n('last'), one(sought))))],
		'一個值，公式': [[...put, formula(one(sought), type)], always(any(first, cmp('neq', n('last'), { formula: 'd' })))],
		// 文字不能用 `in`。
		...kind === 'text' ? {} : { '`in` 的每一個': [put, always(any(first, not({ op: 'in', args: [n('last'), [one(start), one(sought)]] })))] as const },
		'集合，條件': [[noun('code', type), noun('last', type, { ...SYSTEM, initial: start }), ...does('use', { last: n('code') }, { params: ['code'], when: cmp('contains', both, n('code')) })], always(first)],
		'集合，主張': [put, always(any(first, not(cmp('contains', both, n('last')))))],
		'集合，`absence`': [put, { kind: 'absence', after: not(first), never: all(not(first), cmp('contains', both, n('last'))) }],
		'集合，`for`': [[noun('q', type)], always(any(cmp('eq', n('q'), one(start)), not(cmp('contains', both, n('q')))), { for: ['q'] })],
		'集合，公式': [[...put, formula(both, { type: 'set', of: type })], always(any(first, not(cmp('contains', { formula: 'd' }, n('last')))))],
		'集合，`effect`': [[...put, tags(start), ...does('mark', { tags: both })], always(any(first, not(cmp('contains', n('tags'), n('last')))))],
		'集合，起始值': [[...put, tags(start, sought)], always(any(first, not(cmp('contains', n('tags'), n('last')))))],
		'決策表，一格一個值': [[...put, table({ last: sought })], always(not(yes({ output: 'sorted.o' })))],
		'決策表，一格好幾個值': [[...put, table({ last: [sought, sought.replace('1', '2')] })], always(not(yes({ output: 'sorted.o' })))],
		'集合，決策表的欄讀的公式': [[...put, rule('tmp:own', { expression: { predicates: { d: { predicate: all(not(first), cmp('contains', both, n('last'))) } } } }), rule('tmp:s', { decisionTable: { key: 'sorted', inputs: [{ predicate: 'd' }], outputs: [{ key: 'o', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'on', when: { d: true }, then: { o: true } }, { key: 'off', then: { o: false } }] } })], always(not(yes({ output: 'sorted.o' })))],
		'`happens` 的 `with`': [put, always(not(happens('put', 'done', { p: one(sought) })))],
	}
	it.each(Object.entries(rows))('%s', async (_name, [operations, claim]) => {
		expect((await claimSpace(cleanup, operations, { c: claim })).ask()).toMatch(/^fails/u)
	})
})

describe('不認得的寫法', () => {
	const SAMPLES: Readonly<Record<ExpressionLiteral['type'], readonly [literal: ExpressionLiteral, words: readonly string[]]>> = {
		text: [{ type: 'text', value: 'ab' }, ['ab']], set: [{ type: 'set', of: 'text', values: ['ab', 'cd'] }, ['ab', 'cd']], enum: [{ type: 'enum', value: 'ab' }, []], boolean: [{ type: 'boolean', value: true }, []],
		integer: [{ type: 'integer', value: '1' }, []], decimal: [{ type: 'decimal', value: '1.5' }, []], money: [{ type: 'money', currency: 'TWD', value: '1' }, []], instant: [{ type: 'instant', value: '2026-12-18T00:00:00Z' }, []], duration: [{ type: 'duration', value: 'PT1H' }, []],
	}
	it('格式現在的每一種字面值都認得；沒有看過的種類、欄位和集合的型別不當成沒有字', () => {
		for (const [literal, words] of Object.values(SAMPLES)) expect(wordsOf(literal)).toEqual(words)
		for (const literal of [{ type: 'phrase', value: 'ab' }, { type: 'text', value: 'ab', others: ['cd'] }, { type: 'set', of: 'phrase', values: ['ab'] }, { type: 'set', of: 'text', values: [{ word: 'ab' }] }, { type: 'text', value: ['ab'] }, { type: 'toString', value: 'ab' }]) expect(wordsOf(literal)).toBeUndefined()
	})

	it('寫在和主張無關的地方，主張也是沒有查完', async () => {
		const own = { type: 'text', pattern: '[0-9]{4}' }
		const space = await claimSpace(cleanup, [noun('p', own), noun('last', own, { ...SYSTEM, initial: '0000' }), ...does('put', { last: n('p') }, { params: ['p'] }), rule('tmp:own', { expression: { formulas: { d: { type: own, expression: lit('text', '4321') } } } })], { c: always(cmp('neq', n('last'), lit('text', '4321'))), d: { kind: 'reachability', assert: cmp('neq', n('last'), lit('text', '0000')) } })
		const answer = (key: string, literal?: Json) => {
			const resources = space.world.resources.map(resource => literal && resource.id === space.id('own') ? { ...resource, data: JSON.parse(JSON.stringify(resource.data).replace('{"type":"text","value":"4321"}', JSON.stringify(literal))) as typeof resource.data } : resource)
			const world = new ExpressionWorld(resources)
			const claim = space.claim(key)
			return checkClaim(world, claim, space.id('claims'), { compared: new Set(constructsUsed(world, relevantTo(world, claim), claim, space.id('claims')).keys()) })
		}
		expect(['c', 'd'].map(key => answer(key).status)).toEqual(['fails', 'holds'])
		for (const key of ['c', 'd']) expect(answer(key, { type: 'phrase', value: '4321' })).toMatchObject({ status: 'undecided', reasons: [{ code: 'construct_not_compared', detail: 'literal:phrase' }] })
	})
})

describe('一直加上去的數', () => {
	it('要加到集合裡寫的那個數才看得到', async () => {
		const grow = [noun('n', { type: 'integer' }, { ...SYSTEM, initial: '0' }), ...does('add', { n: plus(n('n'), int(1)) })]
		for (const claim of [cmp('eq', n('n'), int(12)), cmp('contains', { literal: { type: 'set', of: 'integer', values: ['12', '40'] } }, n('n'))]) expect((await claimSpace(cleanup, grow, { c: always(not(claim)) })).ask()).toMatch(/^fails/u)
	})
})

describe('清單裡每一筆的集合欄位', () => {
	const run = async (of: Json | string, value: Json, edit: (tags: Json) => Json) => {
		const operations = [FEATURE, noun('e', { type: 'enum', values: ['aa', 'bb'] }), noun('ls', { type: 'list', identity: 'id', fields: [field('id', TEXT), field('tags', { type: 'set', of })] }, { ...SYSTEM, initial: [{ id: '1', tags: [] }] }), ...does('a', { ls: { edit: edit(value) } })]
		const found = await findings(await claimsWorkspace(cleanup, operations))
		const space = await claimSpace(cleanup, operations.slice(1), { c: always({ op: 'forall', list: 'ls', as: 'r', holds: { op: 'isEmpty', args: [{ field: 'tags', of: 'r' }] } }) })
		return [listed(found, 'expression.').map(([level, code]) => [level, code]), space.ask()]
	}
	const change = (tags: Json) => ({ change: { set: { tags } } })
	const add = (tags: Json) => ({ add: [{ record: { id: lit('text', '2'), tags } }] })

	// 文字、整數、識別值的集合現在只能照抄自己（11 §7.3，D551），換掉是 B 級的錯：主張的原因是規格有錯，不是引擎沒有支援。
	it('文字和整數的集合換不掉：規格本身就有錯', async () => {
		for (const [of, type] of [['text', TEXT], ['integer', { type: 'integer' }]] as const) for (const edit of [change, add]) expect(await run(type, { literal: { type: 'set', of, values: ['1', '2'] } }, edit)).toEqual([[['error', 'expression.composition_invalid']], 'undecided spec_invalid(a done)'])
	})

	it('enum 的集合可以換', async () => {
		for (const [edit, answer] of [[change, 'fails a:done'], [add, 'fails a:done']] as const) expect(await run('tmp:e', { literal: { type: 'set', values: ['aa', 'bb'] } }, edit)).toEqual([[], answer])
	})
})
