import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { blocksMerge, validateWith } from '../src/platform/derived-index/validate'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { claimGate } from '../src/platform/semantic/claim-plan'
import { clearCoverageCaches } from '../src/platform/semantic/coverage'
import { validateExamplesField } from '../src/platform/semantic/examples'
import { clearNameCache } from '../src/platform/semantic/names'
import { validateNounType } from '../src/platform/semantic/noun-type'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { expressionWorkspace, indexOf, refusalOf, revisionOf, validate, write } from './support/expressions'
import { HEAVY_TEST_TIMEOUT_MS } from './support/timeouts'

// 驗收依據（D551；11 §2，分級照 D472）：
// (7) `record` 和裡面的清單合起來最多 16 層，最外面算第 1 層，最外面是 list 名詞時也一樣。直接寫的是 A 級（寫入拒絕），沿用名詞之後超過的是 B 級（`noun.field_noun_limit`）。
// (12) 指到不同清單的兩個識別值集合不能一起算，拿一個識別值去問另一份清單的集合也是：B 級，寫得進去、擋 merge。同一份清單、沿用的名詞、放寬過的、條件的兩邊、裡面的清單，
//      和同一個 enum、文字的集合照舊。
// (14) 逐筆運算的代號只差大小寫就算同一個：A 級。
// 已經在 Git 裡、不合新規則的內容照樣讀得到、改得了，其他資源也讀得到；A 級的由 validate 報 error、擋 merge，直到改掉。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

type Workspace = Awaited<ReturnType<typeof expressionWorkspace>> & Readonly<{ ids: Readonly<Record<string, string>> }>
const id = (n: number) => `01a2b3c4-0000-7000-8000-${String(n).padStart(12, '0')}`
const noun = (alias: string, type: unknown, rest: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${alias}`, data: { key: alias, title: alias, definition: `${alias}。`, type, ...rest } as JsonObject })
const rule = (alias: string, expression: unknown): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${alias}`, data: { parent: 'tmp:f', statement: alias, expression } as JsonObject })
const op = (name: string, ...args: unknown[]) => ({ op: name, args })
const n = (name: string) => ({ noun: name })
const field = (name: string, of: string, ...follow: string[]) => ({ field: name, of, ...(follow.length > 0 ? { follow } : {}) })
const each = (list: unknown, as: string, holds: unknown) => ({ op: 'forall', list, as, holds })
const TEXT = { type: 'text' }
const setOf = (list: string) => ({ type: 'set', of: { type: 'ref', list } })
const FEATURE: SemanticOperation = { op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '指派', summary: '指派工作。' } }

async function workspace(operations: readonly SemanticOperation[]): Promise<Workspace> {
	const { engine, root } = await expressionWorkspace(cleanup)
	const { aliases } = await write(engine, [FEATURE, ...operations])
	return { engine, root, ids: aliases }
}
const errors = (list: readonly ValidationDiagnostic[]) => list.filter(item => item.level === 'error').map(item => [item.code, item.path, item.message] as const)
/** 只看內容的檢查（包括型別），不證明主張：主張很多時快很多。 */
const contentCheck = async (engine: Workspace['engine']) => validateWith(await indexOf(engine), claimGate('now'))
/** 繞過服務改掉一個檔案（以前的版本寫進去的內容）。 */
async function rewrite(root: string, folder: string, node: string, change: (data: JsonObject) => JsonObject): Promise<void> {
	const file = join(root, 'semantic', folder, `${node}.json`)
	await writeFile(file, `${JSON.stringify(change(JSON.parse(await readFile(file, 'utf8')) as JsonObject), null, 2)}\n`)
}

/** 最外面算第 1 層，一共 `levels` 層；`outer` 是最外面的種類，裡面輪流用 `record` 和清單。 */
function nested(outer: 'list' | 'record', levels: number): JsonObject {
	let type: unknown = TEXT
	for (let level = levels; level >= 1; level--) type = { type: level === 1 ? outer : level % 2 === 0 ? 'record' : 'list', fields: [{ id: id(level), key: `f${level}`, type }] }
	return type as JsonObject
}

describe('16 levels, counting the outermost one (D551 (7))', () => {
	it.each(['list', 'record'] as const)('is the same for a %s noun', (outer) => {
		expect(validateNounType(nested(outer, 16))).toEqual([])
		expect(validateNounType(nested(outer, 17), '/type', 'storage').map(issue => [issue.code, issue.message])).toEqual([['semantic.noun_type_invalid', 'Records and lists are nested more than 16 deep, counting the outermost one.']])
	})

	it('counts the levels a borrowed noun adds, and blocks the merge when there are more (B)', async () => {
		const text = (levels: number) => JSON.parse(JSON.stringify(nested('record', levels)).replaceAll(/"id":"[^"]+",/gu, '')) as JsonObject
		const { engine, ids } = await workspace([
			noun('inner', text(15)),
			noun('fits', { type: 'list', fields: [{ key: 'a', type: n('inner') }] }),
			noun('over', { type: 'list', fields: [{ key: 'a', type: { type: 'record', fields: [{ key: 'b', type: n('inner') }] } }] }),
		])
		const found = (await validate(engine)).filter(item => item.level === 'error')
		expect(found.map(item => [item.node, item.code])).toEqual([[ids['tmp:over'], 'noun.field_noun_limit']])
	})

	it('refuses an example value nested deeper than a type can be, at the same depth', () => {
		const value = (levels: number): JsonObject => ({ [id(levels)]: levels === 1 ? 'x' : value(levels - 1) }) as JsonObject
		const deep = (levels: number, given: (item: JsonObject) => unknown) => validateExamplesField({ examples: { inputs: [{ id: id(900), source: { noun: id(902) } }], expects: [], rows: [{ id: id(901), values: { [id(900)]: given(value(levels)) } }] } }, 'storage').filter(item => item.message.includes('nested more than 16 deep'))
		for (const given of [(item: JsonObject) => item, (item: JsonObject) => [item]]) {
			expect(deep(16, given)).toEqual([])
			expect(deep(17, given)).toHaveLength(1)
		}
	})

	it('still reads and repairs a stored type with 17 levels, and reports it until then', async () => {
		const { engine, root, ids } = await workspace([noun('boxes', { type: 'list', fields: [{ key: 'a', type: TEXT }] }), noun('other', TEXT)])
		const boxes = ids['tmp:boxes']!
		await rewrite(root, 'nouns', boxes, data => ({ ...data, type: nested('list', 17) }))
		const found = await validate(engine)
		expect(blocksMerge(found).map(item => [item.file?.includes(boxes), item.code])).toEqual([[true, 'semantic.noun_type_invalid']])
		expect((await readSemanticNodeById(engine, boxes)).view?.node.data).toMatchObject({ key: 'boxes' })
		await write(engine, [{ op: 'update', id: ids['tmp:other']!, data: { key: 'other', title: '別的', definition: '別的。', type: TEXT } }], { [ids['tmp:other']!]: await revisionOf(engine, 'noun', ids['tmp:other']!) })
		await write(engine, [{ op: 'update', id: boxes, data: { key: 'boxes', title: '箱', definition: '箱。', type: nested('list', 16) } }], { [boxes]: await revisionOf(engine, 'noun', boxes) })
		expect(errors(await validate(engine))).toEqual([])
	})
})

const PEOPLE = { type: 'list', identity: 'id', fields: [
	{ key: 'id', type: TEXT },
	{ key: 'skills', type: setOf('skills') },
	{ key: 'projects', type: setOf('projects') },
	{ key: 'main', type: { type: 'ref', list: 'projects' } },
	{ key: 'visits', type: { type: 'list', identity: 'id', fields: [{ key: 'id', type: TEXT }, { key: 'project', type: { type: 'ref', list: 'projects' } }, { key: 'used', type: setOf('skills') }] } },
] }
const LISTS: readonly SemanticOperation[] = [
	noun('level', { type: 'enum', values: ['LOW', 'HIGH'] }),
	noun('color', { type: 'enum', values: ['RED', 'BLUE'] }),
	noun('skills', { type: 'list', identity: 'code', maxItems: 3, fields: [{ key: 'code', type: TEXT }, { key: 'code2', type: TEXT }, { key: 'level', type: { type: 'integer', min: '1', max: '5' } }] }),
	noun('projects', { type: 'list', identity: 'id', fields: [{ key: 'id', type: TEXT }, { key: 'needs', type: setOf('skills') }] }),
	noun('held', setOf('skills')),
	noun('wanted', setOf('skills')),
	noun('joined', setOf('projects')),
	noun('tags', { type: 'set', of: TEXT }),
	noun('labels', { type: 'set', of: TEXT }),
	noun('levels', { type: 'set', of: 'level' }),
	noun('moreLevels', { type: 'set', of: 'level' }),
	noun('colors', { type: 'set', of: 'color' }),
	noun('urgent', { type: 'boolean' }),
	noun('people', PEOPLE),
	noun('person', { type: 'record', fields: [{ key: 'name', type: TEXT }, { key: 'has', type: n('held') }] }),
	noun('writtenPerson', { noun: 'person', loosen: ['name', 'has'] }),
]
const when = (then: unknown, other: unknown) => ({ op: 'if', condition: op('eq', n('urgent'), { literal: { type: 'boolean', value: true } }), then, else: other })

describe('identities of different lists (D551 (12))', () => {
	it('is stored, and blocks the merge (B): the message names both lists and says how to compare plain text', async () => {
		const { engine, ids } = await workspace([...LISTS,
			rule('sets', { predicates: { pSets: { predicate: op('subset', n('held'), n('joined')) } } }),
			rule('one', { predicates: { pOne: { predicate: each('people', 'p', op('contains', n('held'), field('main', 'p'))) } } }),
			rule('own', { predicates: { pOwn: { predicate: each('projects', 'p', op('contains', n('held'), field('id', 'p'))) } } }),
			rule('inside', { predicates: { pInside: { predicate: each('people', 'p', each({ field: 'visits', of: 'p' }, 'v', op('contains', field('used', 'v'), field('project', 'v')))) } } }),
			rule('sum', { formulas: { all: { type: { type: 'set', of: TEXT }, expression: op('union', n('held'), n('joined')) } } }),
		])
		const found = blocksMerge(await contentCheck(engine))
		expect(found.map(item => [Object.entries(ids).find(([, value]) => value === item.node)?.[0], item.code]).sort()).toEqual(['inside', 'one', 'own', 'sets', 'sum'].map(alias => [`tmp:${alias}`, 'expression.composition_invalid']))
		const message = (alias: string) => found.find(item => item.node === ids[`tmp:${alias}`])!.message
		expect(message('sets')).toContain('TYPE_MISMATCH: Cannot combine identities of skills with identities of projects: they belong to different lists. To combine them as plain text, declare one of them as a set of text')
		expect(message('own')).toContain('Cannot look for an identity of projects in a set of identities of skills')
	})

	it('blocks the merge for an effect that adds identities of another list', async () => {
		const { engine } = await workspace([...LISTS,
			{ op: 'create', kind: 'operation', alias: 'tmp:o', data: { key: 'assign', title: '指派', outcomes: [{ key: 'done', kind: 'success', title: '成功', code: 'DONE', changes: ['held'] }] } as unknown as JsonObject },
			{ op: 'create', kind: 'rule', alias: 'tmp:e', data: { parent: 'tmp:f', statement: '指派。', anchors: [{ operationId: 'assign', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { held: op('union', n('held'), n('joined')) } }] } } as unknown as JsonObject },
		])
		expect(blocksMerge(await contentCheck(engine)).filter(item => item.message.includes('they belong to different lists')).map(item => item.code)).toEqual(['expression.composition_invalid'])
	})

	it('accepts the same list however it is reached, and sets that are not refs', async () => {
		const good: Record<string, unknown> = {
			same: op('subset', op('union', n('held'), n('wanted')), n('held')),
			items: each('people', 'p', each('projects', 'j', op('subset', field('needs', 'j'), field('skills', 'p')))),
			inside: each('people', 'p', each({ field: 'visits', of: 'p' }, 'v', op('all', op('subset', field('used', 'v'), field('skills', 'p')), op('contains', field('projects', 'p'), field('project', 'v'))))),
			chosen: op('subset', when(n('held'), n('wanted')), n('held')),
			borrowed: op('subset', { noun: 'person', follow: ['has'] }, n('held')),
			loosened: op('any', op('not', op('isPresent', { noun: 'writtenPerson', follow: ['has'] })), op('subset', { noun: 'writtenPerson', follow: ['has'] }, { noun: 'person', follow: ['has'] })),
			own: each('skills', 's', op('contains', n('held'), field('code', 's'))),
			text: op('all', op('subset', op('union', n('tags'), n('labels')), n('tags')), op('subset', n('held'), n('tags'))),
			enums: op('subset', op('intersect', n('levels'), n('moreLevels')), n('levels')),
			plain: op('subset', { formula: 'asText' }, n('joined')),
		}
		const { engine } = await workspace([...LISTS, rule('good', { formulas: { asText: { type: { type: 'set', of: TEXT }, expression: n('held') } }, predicates: Object.fromEntries(Object.entries(good).map(([key, predicate]) => [key, { predicate }])) })])
		expect(errors(await contentCheck(engine))).toEqual([])
	}, HEAVY_TEST_TIMEOUT_MS)

	const LOOSE: readonly SemanticOperation[] = [
		...LISTS,
		noun('sentSkills', { noun: 'skills', loosen: ['level'] }),
		noun('draftSkills', { noun: 'skills', loosen: ['code2', 'level'] }),
		noun('roughSkills', { noun: 'sentSkills', loosen: ['code2'] }),
		noun('sent', setOf('sentSkills')),
		noun('rough', setOf('roughSkills')),
	]

	it('counts the identities of a loosened list noun as those of the noun it comes from, however far back', async () => {
		const good: Record<string, unknown> = {
			received: each('sentSkills', 's', op('contains', n('held'), field('code', 's'))),
			stored: each('skills', 's', op('contains', n('sent'), field('code', 's'))),
			sets: op('subset', n('sent'), n('held')),
			siblings: each('draftSkills', 's', op('contains', n('sent'), field('code', 's'))),
			twice: op('subset', n('rough'), op('union', n('held'), n('sent'))),
		}
		const { engine } = await workspace([...LOOSE, rule('good', { predicates: Object.fromEntries(Object.entries(good).map(([key, predicate]) => [key, { predicate }])) })])
		expect(errors(await contentCheck(engine))).toEqual([])
	}, HEAVY_TEST_TIMEOUT_MS)

	it('still blocks a loosened list with a third list, and names the lists', async () => {
		const { engine, ids } = await workspace([...LOOSE,
			rule('sets', { predicates: { pSets: { predicate: op('subset', n('rough'), n('joined')) } } }),
			rule('one', { predicates: { pOne: { predicate: each('sentSkills', 's', op('contains', n('joined'), field('code', 's'))) } } }),
		])
		const found = blocksMerge(await contentCheck(engine))
		expect(found.map(item => [item.node, item.code]).sort()).toEqual([[ids['tmp:sets'], 'expression.composition_invalid'], [ids['tmp:one'], 'expression.composition_invalid']].sort())
		expect(found.find(item => item.node === ids['tmp:sets'])!.message).toContain('Cannot combine identities of skills with identities of projects')
		expect(found.find(item => item.node === ids['tmp:one'])!.message).toContain('Cannot look for an identity of skills in a set of identities of projects')
	}, HEAVY_TEST_TIMEOUT_MS)

	it('still checks a Rule over a loosened list whose identity field has a wrong type', async () => {
		const { engine, ids } = await workspace([
			noun('flags', { type: 'list', fields: [{ key: 'on', type: { type: 'boolean' } }, { key: 'name', type: TEXT }, { key: 'level', type: { type: 'integer' } }], identity: 'on' }),
			noun('sentFlags', { noun: 'flags', loosen: ['level'] }),
			rule('mixed', { predicates: { pMixed: { predicate: each('sentFlags', 's', op('eq', field('name', 's'), field('level', 's'))) } } }),
		])
		const found = blocksMerge(await contentCheck(engine))
		expect(found.map(item => [item.node, item.code])).toContainEqual([ids['tmp:flags'], 'noun.identity_type'])
		expect(found.filter(item => item.node === ids['tmp:mixed']).map(item => item.message)).toEqual([expect.stringContaining('TYPE_MISMATCH')])
	})

	it('checks a claim over a loosened list, not only its types', async () => {
		const claim = (alias: string, holds: unknown) => rule(alias, { properties: { [alias]: { title: alias, holds } } })
		const { engine, ids } = await workspace([...LOOSE, claim('always', op('subset', op('intersect', n('sent'), n('held')), n('held'))), claim('never', op('subset', n('sent'), n('held')))])
		const found = await validate(engine)
		expect(errors(found)).toEqual([])
		expect(found.filter(item => item.code.startsWith('property.')).map(item => [item.node, item.code])).toEqual([[ids['tmp:never'], 'property.counterexample']])
	}, HEAVY_TEST_TIMEOUT_MS)

	it('keeps the message for sets of two enums', async () => {
		const { engine } = await workspace([...LISTS, rule('enums', { predicates: { p: { predicate: op('subset', n('levels'), n('colors')) } } })])
		expect(errors(await validate(engine)).map(([code, , message]) => [code, message.includes('is a value of set')])).toEqual([['expression.composition_invalid', true]])
	})
})

describe('names of items that differ only in letter case (D551 (14))', () => {
	const predicates = (inner: string) => ({ predicates: { p: { predicate: each('people', 'item', { op: 'exists', list: 'projects', as: inner, holds: op('eq', field('main', 'item'), field('id', inner)) }) } } })

	it('is refused when written, and says which name is taken', async () => {
		const { engine } = await workspace(LISTS)
		const refused = await refusalOf(write(engine, [FEATURE, rule('r', predicates('iTem'))]))
		expect(refused.map(item => item.code)).toEqual(['semantic.expression_invalid'])
		expect(refused[0]!.message).toContain('item is already the name of an item outside this one, and iTem differs from it only in letter case')
		await write(engine, [FEATURE, rule('r', predicates('other'))])
	})

	it('still reads and repairs a stored Rule that has them, and reports it until then', async () => {
		const { engine, root, ids } = await workspace([...LISTS, rule('r', predicates('other')), rule('reader', { predicates: { q: { predicate: op('not', { predicate: 'p' }) } } })])
		const node = ids['tmp:r']!
		await rewrite(root, 'rules', node, data => JSON.parse(JSON.stringify(data).replaceAll('"other"', '"iTem"')) as JsonObject)
		const found = blocksMerge(await validate(engine))
		expect(found.map(item => [item.file?.includes(node), item.code])).toEqual([[true, 'semantic.expression_invalid']])
		const { view } = await readSemanticNodeById(engine, node)
		expect(JSON.stringify(view?.node.data)).toContain('"iTem"')
		expect((await readSemanticNodeById(engine, ids['tmp:reader']!)).view?.node.data).toMatchObject({ statement: [{ text: 'reader' }] })
		await write(engine, [{ op: 'update', id: node, data: JSON.parse(JSON.stringify(view!.node.data).replaceAll('"iTem"', '"other"')) as JsonObject }], { [node]: view!.resource.revision })
		expect(errors(await validate(engine))).toEqual([])
	})
})
