import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches } from '../src/platform/semantic/coverage'
import { definitionText } from '../src/platform/semantic/expression-compile'
import { evaluateInIndex, rulePropertyViews } from '../src/platform/semantic/expression-reads'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { expressionWorkspace, indexOf, refusalOf, stored, validate, write } from './support/expressions'

// 驗收依據（補格式組 2b 的順序和相同，docs/plan/phase-1.md；設計 docs/rfc/research/logic-extension.md §3.3；D498 (2)、D508 (2)）：
// (1) 清單可以宣告 `ordered: true`（名詞和裡面的清單），是型別的一部分；只收 `true`，寫別的寫入就拒絕（A 級）。
// (2) `{ position: <代號> }` 是那一筆在自己那份清單裡的第幾筆，從 1 起算；代號不存在寫入就拒絕（A 級），清單沒有宣告順序是型別錯誤（B 級）。
// (3) 兩份清單可以比相不相同：有宣告的照順序，沒有宣告的比內容和次數；含清單的 `record` 也可以。求值和證明是同一個定義。
// (4) 例子列只差順序：沒有宣告時算一致、列一筆資訊；有宣告時是不一致。操作後的值也照這樣比。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const noun = (alias: string, key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', alias, data: { key, title: key, definition: `${key}。`, type } as JsonObject })
const rule = (alias: string, data: object): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的規則。`, ...data } as JsonObject })
const op = (name: string, ...args: unknown[]) => ({ op: name, args })
const of = (item: string, field: string) => ({ field, of: item })
const position = (item: string) => ({ position: item })
const each = (kind: 'forall' | 'exists', list: unknown, as: string, holds: unknown) => ({ op: kind, list, as, holds })
const text = { type: 'text' }
const number = { type: 'integer', min: '0', max: '9' }
const STEPS = { type: 'list', maxItems: 3, ordered: true, fields: [{ key: 'no', type: number }, { key: 'name', type: text }] }
const TAGS = { type: 'list', maxItems: 3, fields: [{ key: 'tag', type: text }] }

const NOUNS: readonly SemanticOperation[] = [
	noun('tmp:steps', 'steps', STEPS),
	noun('tmp:nextSteps', 'nextSteps', { type: 'record', fields: [{ key: 'steps', type: { noun: 'steps' } }] }),
	noun('tmp:tags', 'tags', TAGS),
	noun('tmp:post', 'post', { type: 'record', fields: [{ key: 'title', type: text }, { key: 'tags', type: { noun: 'tags' } }] }),
	noun('tmp:draft', 'draft', { noun: 'post', loosen: ['title'] }),
	noun('tmp:flows', 'flows', { type: 'list', maxItems: 2, fields: [{ key: 'size', type: number }, { key: 'steps', type: { type: 'list', maxItems: 2, ordered: true, fields: [{ key: 'no', type: number }] } }] }),
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '流程', summary: '步驟和標籤。' } },
]
const NUMBERED = each('forall', 'steps', 's', op('eq', of('s', 'no'), position('s')))
const INNER = each('forall', 'flows', 'f', each('forall', of('f', 'steps'), 's', op('eq', of('s', 'no'), position('s'))))
const SAME_STEPS = op('eq', { noun: 'steps' }, { noun: 'nextSteps', follow: ['steps'] })
const SAME_TAGS = op('eq', { noun: 'tags' }, { noun: 'post', follow: ['tags'] })
const SAME_POST = op('eq', { noun: 'post' }, { record: { title: { noun: 'post', follow: ['title'] }, tags: { noun: 'tags' } } })
const PREDICATES = { numbered: NUMBERED, inner: INNER, sameSteps: SAME_STEPS, sameTags: SAME_TAGS, otherTags: { ...SAME_TAGS, op: 'neq' }, samePost: SAME_POST }
const RULE = rule('tmp:r', { expression: { predicates: Object.fromEntries(Object.entries(PREDICATES).map(([key, predicate]) => [key, { predicate }])) } })

async function workspace(extra: readonly SemanticOperation[] = []) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...NOUNS, RULE, ...extra])
	return { engine, ids: result.aliases }
}
type Workspace = Awaited<ReturnType<typeof workspace>>
const found = async ({ engine, ids }: Workspace, alias: string) => (await validate(engine)).filter(item => item.node === ids[alias])
const steps = (...names: string[]) => names.map((name, index) => ({ no: String(index + 1), name }))
const tags = (...names: string[]) => names.map(tag => ({ tag }))

describe('declaring the order (1; D498 (2))', () => {
	it('stores and reads back ordered and position unchanged', async () => {
		const space = await workspace()
		const { engine, ids } = space
		expect((await stored(engine, 'noun', ids['tmp:steps']!)).type).toMatchObject({ type: 'list', ordered: true })
		expect((await stored(engine, 'noun', ids['tmp:tags']!)).type).not.toHaveProperty('ordered')
		const before = await stored(engine, 'rule', ids['tmp:r']!)
		const view = (await readSemanticNodeById(engine, ids['tmp:r']!)).view!
		expect(view.node.data.expression).toMatchObject({ predicates: { numbered: { predicate: NUMBERED }, inner: { predicate: INNER }, sameTags: { predicate: SAME_TAGS } } })
		await write(engine, [{ op: 'update', id: ids['tmp:r']!, data: view.node.data as JsonObject }], { [ids['tmp:r']!]: view.resource.revision })
		expect((await stored(engine, 'rule', ids['tmp:r']!)).expression).toEqual(before.expression)
		expect((await found(space, 'tmp:r')).filter(item => item.level === 'error')).toEqual([])
		const world = indexWorld(await indexOf(engine))
		expect(world.definitionsOf(ids['tmp:r']!).map(item => definitionText(world, item.id)).join('\n')).toContain('s.no = the position of s')
	})

	it('puts the order in the JSON Schema of the noun', async () => {
		const { engine, ids } = await workspace()
		const schema = async (alias: string) => JSON.stringify((await readSemanticNodeById(engine, ids[alias]!)).view)
		expect(await schema('tmp:steps')).toContain('"x-bedrock-ordered":true')
		expect(await schema('tmp:tags')).not.toContain('x-bedrock-ordered')
	})

	it('takes only true (A)', async () => {
		for (const ordered of [false, 'yes', null]) {
			const { engine } = await expressionWorkspace(cleanup)
			const at = '/operations/0/data/type'
			expect((await refusalOf(write(engine, [noun('tmp:x', 'x', { ...TAGS, ordered })]))).map(item => item.path)).toEqual([`${at}/ordered`])
			expect((await refusalOf(write(engine, [noun('tmp:x', 'x', { type: 'record', fields: [{ key: 'tags', type: { ...TAGS, ordered } }] })]))).map(item => item.path)).toEqual([`${at}/fields/0/type/ordered`])
		}
	})
})

describe('the position of an item (2)', () => {
	const refused = async (predicate: unknown) => {
		const { engine } = await expressionWorkspace(cleanup)
		return (await refusalOf(write(engine, [...NOUNS, rule('tmp:x', { expression: { predicates: { x: { predicate } } } })]))).map(item => [item.code, item.path, item.message] as const)
	}
	const BASE = `/operations/${NOUNS.length}/data/expression/predicates/x/predicate`
	const isFirst = (item: unknown) => op('eq', { position: item }, { literal: { type: 'integer', value: '1' } })

	it('refuses a name of no item, also where nothing is read (A)', async () => {
		const [unknown, ...more] = await refused(each('forall', 'steps', 's', isFirst('t')))
		expect(more).toEqual([])
		expect(unknown!.slice(0, 2)).toEqual(['semantic.expression_invalid', `${BASE}/holds/args/0/position`])
		expect(unknown![2]).toContain('the items here are s')
		expect((await refused(isFirst('s'))).map(item => item.slice(0, 2))).toEqual([['semantic.expression_invalid', `${BASE}/args/0/position`]])
		expect((await refused({ op: 'forall', list: 'steps', holds: isFirst('steps') }))[0]![2]).toContain('name the item with as')
		expect((await refused(each('forall', 'steps', 's', isFirst(true)))).map(item => item[1])).toEqual([`${BASE}/holds/args/0/position`])
	}, 30_000)

	it('keeps the order of a list that is loosened, and names map when its item has no name', async () => {
		const loose = noun('tmp:incoming', 'incoming', { noun: 'nextSteps', loosen: ['steps'] })
		const space = await workspace([loose, rule('tmp:n', { expression: { predicates: { x: { predicate: op('all', op('isPresent', { noun: 'incoming', follow: ['steps'] }), each('forall', { noun: 'incoming', follow: ['steps'] }, 's', isFirst('s'))) } } } })])
		expect((await found(space, 'tmp:n')).filter(item => item.level === 'error')).toEqual([])
		const operation: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:o', data: { key: 'number', title: '編號', outcomes: [{ key: 'done', code: 'DONE', title: '完成', kind: 'success', changes: ['steps'] }] } as unknown as JsonObject }
		const [unnamed] = await refusalOf(workspace([operation, rule('tmp:e', { anchors: [{ operationId: 'number', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { steps: { op: 'map', set: { no: position('s') } } } }] } })]))
		expect(unnamed!.message).toContain('or map that reads the list')
	})

	it('is a type error in a list that does not declare ordered (B)', async () => {
		const space = await workspace([rule('tmp:n', { expression: { predicates: { x: { predicate: each('forall', 'tags', 't', isFirst('t')) } } } })])
		const errors = (await found(space, 'tmp:n')).filter(item => item.level === 'error')
		expect(errors).toHaveLength(1)
		expect(errors[0]!.message).toContain('declare "ordered": true on the list')
	})
})

describe('two lists that are the same (3)', () => {
	it('compares an ordered list by place, and any other by its items and how often each occurs', async () => {
		const index = await indexOf((await workspace()).engine)
		const run = async (definition: string, inputs: object) => {
			const [result] = (await evaluateInIndex(index, { definitions: [definition], inputs: inputs as JsonObject })).results
			return result && 'value' in result ? result.value : [definition, result]
		}
		expect(await run('numbered', { steps: steps('a', 'b', 'c') })).toBe(true)
		expect(await run('numbered', { steps: [...steps('a', 'b')].reverse() })).toBe(false)
		expect(await run('inner', { flows: [{ size: '2', steps: [{ no: '1' }, { no: '2' }] }, { size: '1', steps: [{ no: '1' }] }] })).toBe(true)
		expect(await run('inner', { flows: [{ size: '2', steps: [{ no: '1' }, { no: '2' }] }, { size: '1', steps: [{ no: '2' }] }] })).toBe(false)
		expect(await run('sameSteps', { steps: steps('a', 'b'), nextSteps: { steps: steps('a', 'b') } })).toBe(true)
		expect(await run('sameSteps', { steps: steps('a', 'b'), nextSteps: { steps: [...steps('a', 'b')].reverse() } })).toBe(false)
		const tagged = (left: string[], right: string[]) => ({ tags: tags(...left), post: { title: 't', tags: tags(...right) } })
		for (const [left, right, same] of [[['a', 'b'], ['b', 'a'], true], [['a', 'a', 'b'], ['b', 'a', 'a'], true], [['a', 'a', 'b'], ['a', 'b', 'b'], false], [['a', 'a'], ['a'], false], [[], [], true]] as const) {
			for (const definition of ['sameTags', 'samePost']) expect(await run(definition, tagged([...left], [...right])), `${definition} ${left.join()} ${right.join()}`).toBe(same)
			expect(await run('otherTags', tagged([...left], [...right]))).toBe(!same)
		}
	})

	it('does not compare a list that declares an order with one that does not', async () => {
		const other = noun('tmp:loose', 'looseSteps', { type: 'list', maxItems: 3, fields: STEPS.fields })
		const space = await workspace([other, rule('tmp:n', { expression: { predicates: { x: { predicate: op('eq', { noun: 'steps' }, { noun: 'looseSteps' }) } } } })])
		const errors = (await found(space, 'tmp:n')).filter(item => item.level === 'error')
		expect(errors).toHaveLength(1)
		expect(errors[0]!.message).toContain('two lists of different types')
	})

	it('proves with the same meaning, and finds the item that is there twice', async () => {
		const count = (list: unknown) => ({ op: 'count', list })
		const space = await workspace([rule('tmp:p', { expression: { properties: {
			sameSize: { assume: { predicate: 'sameTags' }, holds: op('eq', count('tags'), count({ noun: 'post', follow: ['tags'] })) },
			sameNumbers: { assume: op('all', { predicate: 'sameSteps' }, { predicate: 'numbered' }), holds: each('forall', { noun: 'nextSteps', follow: ['steps'] }, 's', op('eq', of('s', 'no'), position('s'))) },
			eachIsThere: { assume: op('all', each('forall', 'tags', 'a', each('exists', { noun: 'post', follow: ['tags'] }, 'b', op('eq', of('a', 'tag'), of('b', 'tag')))), each('forall', { noun: 'post', follow: ['tags'] }, 'b', each('exists', 'tags', 'a', op('eq', of('a', 'tag'), of('b', 'tag'))))), holds: { predicate: 'sameTags' } },
		} } })])
		const checks = Object.fromEntries((await rulePropertyViews(indexWorld(await indexOf(space.engine)), space.ids['tmp:p']!)).map(item => [item.key, item.checks!.find(check => check.claim === 'property')!]))
		expect(checks.sameSize).toMatchObject({ level: 'proved' })
		expect(checks.sameNumbers).toMatchObject({ level: 'proved' })
		expect(checks.eachIsThere).toMatchObject({ status: 'counterexample' })
	}, 30_000)
})

describe('example rows that differ only in order (4)', () => {
	const MODEL: readonly SemanticOperation[] = [
		rule('tmp:m', { expression: { formulas: { kept: { type: { noun: 'post' }, expression: { record: { title: { noun: 'post', follow: ['title'] }, tags: { noun: 'tags' } } } }, plan: { type: { noun: 'nextSteps' }, expression: { record: { steps: { noun: 'steps' } } } } } } }),
	]
	const scenario = (columns: { inputs: string[]; expects: string[] }, values: object, expected: object): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '例子', given: ['有資料'], when: ['計算'], then: ['看到結果'], demonstrates: ['tmp:m'], examples: { ...columns, rows: [{ source: 'requirement', values, expect: expected }] } } as unknown as JsonObject })
	const rows = async (item: SemanticOperation, extra: readonly SemanticOperation[] = []) => {
		const space = await workspace([...MODEL, ...extra, item])
		return (await found(space, 'tmp:s')).filter(finding => finding.path?.startsWith('/examples/rows')).map(finding => [finding.level, (finding as { kind?: string }).kind, finding.code])
	}
	const POST = { title: 't', tags: [] }
	const NOTE = [['advisory', 'information', 'example.list_order']]
	const WRONG = [['advisory', 'knownContradiction', 'example.mismatch']]

	it('matches with a note without ordered, and does not match with it', async () => {
		const kept = (...names: string[]) => rows(scenario({ inputs: ['post', 'tags'], expects: ['kept'] }, { post: POST, tags: tags('a', 'b', 'b') }, { kept: { title: 't', tags: tags(...names) } }))
		expect(await kept('a', 'b', 'b')).toEqual([])
		expect(await kept('b', 'a', 'b')).toEqual(NOTE)
		expect(await kept('a', 'a', 'b')).toEqual(WRONG)
		const plan = (expected: unknown) => rows(scenario({ inputs: ['steps'], expects: ['plan'] }, { steps: steps('a', 'b') }, { plan: { steps: expected } }))
		expect(await plan(steps('a', 'b'))).toEqual([])
		expect(await plan([...steps('a', 'b')].reverse())).toEqual(WRONG)
	}, 60_000)

	const OPERATION: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'tidy', title: '整理', outcomes: [{ key: 'done', code: 'DONE', title: '完成', kind: 'success', changes: ['steps', 'tags'] }] } as unknown as JsonObject }
	const anchored = { anchors: [{ operationId: 'tidy', kind: 'effect', outcome: 'done' }] }
	const renumber = (alias: string, item: string) => rule(alias, { ...anchored, expression: { effects: [{ outcome: 'done', set: { steps: { op: 'map', as: item, set: { no: position(item) } } } }] } })
	const keep = rule('tmp:k', { ...anchored, expression: { effects: [{ outcome: 'done', set: { tags: { op: 'map', set: { tag: { field: 'tag' } } } } }] } })

	it('compares the values after an operation the same way', async () => {
		const after = async (expected: { steps: unknown; tags: unknown }) => {
			const scenario: SemanticOperation = { op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '整理', given: ['有步驟'], when: ['做 {{ref:tidy}}'], then: ['編號'], demonstrates: ['tmp:k'], examples: { inputs: ['steps', 'tags'], expects: [{ after: 'steps' }, { after: 'tags' }], rows: [{ source: 'requirement', values: { steps: [{ no: '7', name: 'a' }, { no: '7', name: 'b' }], tags: tags('x', 'y') }, expect: { 'after.steps': expected.steps, 'after.tags': expected.tags } }] } } as unknown as JsonObject }
			return rows(scenario, [OPERATION, renumber('tmp:e', 's'), keep])
		}
		expect(await after({ steps: steps('a', 'b'), tags: tags('x', 'y') })).toEqual([])
		expect(await after({ steps: steps('a', 'b'), tags: tags('y', 'x') })).toEqual(NOTE)
		expect(await after({ steps: [...steps('a', 'b')].reverse(), tags: tags('x', 'y') })).toEqual(WRONG)
	}, 60_000)

	// 文字看起來像數字也照文字比，和公式的 `eq` 相同：順序相同和不同時的結論要一致。
	it('compares texts that look like numbers as texts', async () => {
		const kept = (...names: string[]) => rows(scenario({ inputs: ['post', 'tags'], expects: ['kept'] }, { post: POST, tags: tags('1.10', '2') }, { kept: { title: 't', tags: tags(...names) } }))
		expect(await kept('1.10', '2')).toEqual([])
		expect(await kept('2', '1.10')).toEqual(NOTE)
		expect(await kept('1.1', '2')).toEqual(WRONG)
		expect(await kept('2', '1.1')).toEqual(WRONG)
	}, 60_000)

	it('compares effects that read the position by what they do, whatever each calls its item', async () => {
		const conflicts = async (...effects: SemanticOperation[]) => (await validate((await workspace([OPERATION, ...effects])).engine)).filter(item => /^(?:effect|anchor|expression)\./u.test(item.code)).map(item => item.code)
		expect(await conflicts(renumber('tmp:e', 's'), renumber('tmp:g', 'step'))).toEqual([])
		const zero = rule('tmp:g', { ...anchored, expression: { effects: [{ outcome: 'done', set: { steps: { op: 'map', set: { no: { literal: { type: 'integer', value: '0' } } } } } }] } })
		expect(await conflicts(renumber('tmp:e', 's'), zero)).toEqual(['effect.conflict'])
		// 巢狀裡讀外面那一筆和裡面那一筆的位置不同；只換代號的相同。
		const flows: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:fo', data: { key: 'recount', title: '重算', outcomes: [{ key: 'done', code: 'DONE', title: '完成', kind: 'success', changes: ['trips'] }] } as unknown as JsonObject }
		const trips = noun('tmp:trips', 'trips', { type: 'list', maxItems: 2, ordered: true, fields: [{ key: 'size', type: number }, { key: 'stops', type: { type: 'list', maxItems: 2, ordered: true, fields: [{ key: 'no', type: number }] } }] })
		const counted = (alias: string, outer: string, inner: string, read: string) => rule(alias, { anchors: [{ operationId: 'recount', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { trips: { op: 'map', as: outer, set: { size: { op: 'count', list: of(outer, 'stops'), as: inner, where: op('eq', of(inner, 'no'), position(read)) } } } } }] } })
		expect(await conflicts(trips, flows, counted('tmp:e', 'a', 'b', 'a'), counted('tmp:g', 'b', 'a', 'b'))).toEqual([])
		expect(await conflicts(trips, flows, counted('tmp:e', 'a', 'b', 'a'), counted('tmp:g', 'a', 'b', 'b'))).toEqual(['effect.conflict'])
	}, 60_000)

	it('compares effects with many branches of a record that holds a list', async () => {
		const edited: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:po', data: { key: 'retitle', title: '改標題', outcomes: [{ key: 'done', code: 'DONE', title: '完成', kind: 'success', changes: ['post'] }] } as unknown as JsonObject }
		const level = noun('tmp:level', 'level', number)
		const literal = (value: string) => ({ literal: { type: 'text', value } })
		const branches = (last: string) => Array.from({ length: 9 }, (_, index) => index).reduceRight<unknown>((otherwise, index) => ({ op: 'if', condition: op('eq', { noun: 'level' }, { literal: { type: 'integer', value: String(index) } }), then: { record: { title: literal(index === 8 ? last : `t${index}`), tags: { noun: 'post', follow: ['tags'] } } }, else: otherwise }), { noun: 'post' })
		const retitle = (alias: string, last: string) => rule(alias, { anchors: [{ operationId: 'retitle', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { post: branches(last) } }] } })
		const conflicts = async (last: string) => (await validate((await workspace([edited, level, retitle('tmp:e', 'end'), retitle('tmp:g', last)])).engine)).filter(item => /^(?:effect|anchor|expression)\./u.test(item.code)).map(item => item.code)
		expect(await conflicts('end')).toEqual([])
		expect(await conflicts('other')).toEqual(['effect.conflict'])
	}, 60_000)
})
