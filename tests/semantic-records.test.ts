import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject, JsonValue } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext } from '../src/platform/handoff/context'
import { computeImpact } from '../src/platform/impact/impact'
import { sameDefinedType } from '../src/platform/semantic/defined-by'
import { contradictionScope } from '../src/platform/semantic/contradiction-scope'
import { claimJob } from '../src/platform/semantic/claim-slice'
import { directDependencies } from '../src/platform/semantic/expression-impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { evaluateInIndex } from '../src/platform/semantic/expression-reads'
import { exportGherkin } from '../src/platform/semantic/gherkin'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { worldFromSource } from '../src/platform/semantic/expression-world'
import { clearNameCache } from '../src/platform/semantic/names'
import { lifecycleDomainResolver } from '../src/platform/semantic/lifecycle-check'
import { validateNounType } from '../src/platform/semantic/noun-type'
import { checkEffectConflict, checkEffectValues, effectConflictSubjects, effectValueSubjects } from '../src/platform/semantic/operation-conclusions'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { ruleSpecMutation } from '../src/platform/semantic/spec-mutation'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusal, refusalOf, stored, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'
import { softDelete } from './support/semantic'

// 驗收依據（補格式組 1c-1 的 `record`，docs/plan/phase-1.md；設計 docs/rfc/research/logic-extension.md §2.2；D498 (3)、D485、D467 (3)、D472、D358、D374）：
// (1) 名詞、欄位和公式的型別可以是 `record`，在第幾層都可以；欄位可以沿用純量或 `record` 名詞的型別（`{ noun }`）。寫錯的形狀是 A 級，沿用的名詞指錯、繞回自己是 B 級。
// (2) `{ noun, follow }`、`{ formula, follow }`、`{ record }` 寫欄位的 `key`，存 ID；讀回來原樣寫回，存檔不變；診斷的位置是寫的名稱。
// (3) 沒有值：可以不給的 `record` 沒有值時，讀它的欄位求不出值，提醒寫完整的路徑。
// (4) 例子列、試算、範例資料、Gherkin、覆蓋、規格 mutation、交接、Impact 都收得到；決策表照舊只收純量。
// (5) `effect` 的衝突、讀到沒有的值、操作後的值，和逐一試過每一種輸入的獨立求值器相同。
// (6) 結論不隨欄位的順序和名稱改變。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const noun = (alias: string, key: string, type: unknown, rest: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'noun', alias, data: { key, title: key, definition: `${key}。`, type, ...rest } as JsonObject })
const rule = (alias: string, data: JsonObject): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的規則。`, ...data } as JsonObject })
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const code = (value: string) => ({ literal: { type: 'enum', value } })
const given = (node: unknown) => ({ op: 'isPresent', args: [node] })
const not = (predicate: unknown) => ({ op: 'not', args: [predicate] })
const op = (name: string, ...args: unknown[]) => ({ op: name, args })
const when = (condition: unknown, then: unknown, otherwise: unknown) => ({ op: 'if', condition, then, else: otherwise })
const ABSENT = { absent: true }
/** 讀 `response` 裡面的欄位。 */
const at = (...follow: string[]) => ({ noun: 'response', follow })

/** API 的一次回應：狀態碼沿用另一個名詞，body 可以沒有；`logs` 每一筆帶一個回應，`origin` 裡有 ref。 */
const NOUNS: readonly SemanticOperation[] = [
	noun('tmp:status', 'httpStatus', { type: 'integer', min: '100', max: '599' }),
	noun('tmp:response', 'response', { type: 'record', fields: [
		{ key: 'status', type: { noun: 'httpStatus' } },
		{ key: 'body', type: { type: 'record', optional: true, fields: [{ key: 'code', type: { type: 'enum', values: ['ok', 'notFound'] } }, { key: 'retry', type: { type: 'integer', min: '0', max: '9', optional: true } }] } },
	] }),
	noun('tmp:cached', 'cached', { type: 'record', optional: true, fields: [{ key: 'last', type: { noun: 'response' } }, { key: 'hits', type: { type: 'integer', min: '0', max: '9' } }] }),
	noun('tmp:logs', 'logs', { type: 'list', identity: 'id', maxItems: 3, fields: [{ key: 'id', type: { type: 'text' } }, { key: 'answer', type: { noun: 'response' } }, { key: 'origin', type: { type: 'record', optional: true, fields: [{ key: 'log', type: { type: 'ref', list: 'logs' } }] } }] }),
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'API', summary: 'API 的回應。' } },
]
const RULE = rule('tmp:r', { expression: {
	formulas: {
		status: { type: { noun: 'httpStatus' }, expression: at('status') },
		normalized: { type: { noun: 'response' }, expression: when(op('gte', at('status'), int(400)), { record: { status: int(400), body: { record: { code: code('notFound') } } } }, { noun: 'response' }) },
		// 欄位剛好叫 `noun`、`literal`：不能當成運算式的節點。
		wrapped: { type: { type: 'record', fields: [{ key: 'noun', type: { noun: 'response' } }, { key: 'literal', type: { type: 'boolean' } }] }, expression: { record: { noun: { formula: 'normalized' }, literal: { literal: { type: 'boolean', value: true } } } } },
		known: { type: { type: 'integer' }, expression: { op: 'count', list: 'logs', where: op('eq', { field: 'answer', follow: ['status'] }, int(200)) } },
	},
	predicates: {
		same: { predicate: op('eq', { formula: 'normalized' }, { noun: 'response' }) },
		found: { predicate: op('all', given(at('body')), op('eq', at('body', 'code'), code('ok'))) },
		bad: { predicate: op('eq', { formula: 'wrapped', follow: ['noun', 'status'] }, int(400)) },
		chained: { predicate: { op: 'exists', list: 'logs', holds: op('all', given({ field: 'origin' }), op('eq', { field: 'origin', follow: ['log', 'answer', 'status'] }, int(200))) } },
	},
} } as unknown as JsonObject)

async function workspace(extra: readonly SemanticOperation[] = []) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...NOUNS, RULE, ...extra])
	return { engine, ids: result.aliases }
}
type Workspace = Awaited<ReturnType<typeof workspace>>
type Found = Awaited<ReturnType<typeof validate>>
const errors = (list: Found) => list.filter(item => item.level === 'error').map(item => [item.code, item.path, item.message])
const found = async ({ engine, ids }: Workspace, alias: string) => (await validate(engine)).filter(item => item.node === ids[alias])
const absences = (list: Found) => list.filter(item => item.code.endsWith('value_absent')).map(item => [item.code, item.missing])
const update = async ({ engine, ids }: Workspace, alias: string, change: (data: JsonObject) => JsonObject) => {
	const view = (await readSemanticNodeById(engine, ids[alias]!)).view!
	await write(engine, [{ op: 'update', id: ids[alias]!, data: change(view.node.data as JsonObject) }], { [ids[alias]!]: view.resource.revision })
}

describe('record types (acceptance 1; D498 (3), D472, D485)', () => {
	const id = (n: number) => `01a2b3c4-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`
	const storage = (type: unknown) => validateNounType(type, '/type', 'storage').map(issue => issue.path)
	const field = (n: number, key: string, type: unknown) => ({ id: id(n), key, type })
	const text = { type: 'text' }

	it('compares every field of a computed noun with its definition by ID, key and type (D485)', () => {
		const type = (...fields: unknown[]) => ({ type: 'record', fields }) as never
		const pair = type(field(1, 'a', text), field(2, 'b', { type: 'integer' }))
		expect(sameDefinedType(pair, type(field(2, 'b', { type: 'integer' }), field(1, 'a', text)))).toBe(true)
		for (const other of [type(field(1, 'a', text)), type(field(1, 'a', text), field(3, 'b', { type: 'integer' })), type(field(1, 'a', text), field(2, 'c', { type: 'integer' })), type(field(1, 'a', text), field(2, 'b', { type: 'integer', max: '3' })), type(field(1, 'a', text), field(2, 'b', { type: 'integer', optional: true }))]) expect(sameDefinedType(pair, other)).toBe(false)
	})

	it('refuses a wrong shape (A), and takes a ref only inside a list item', () => {
		expect(storage({ type: 'record', fields: [field(1, 'a', text), field(2, 'b', { type: 'record', optional: true, fields: [field(3, 'a', { noun: id(9), optional: true })] })] })).toEqual([])
		expect(storage({ type: 'record', fields: [] })).not.toEqual([])
		expect(storage({ type: 'record', fields: [field(1, 'a', text), field(2, 'A', text)] })).toEqual(['/type/fields/1/key'])
		expect(storage({ type: 'record', fields: [field(1, 'a', { type: 'record', fields: [field(1, 'b', text)] })] })).toEqual(['/type/fields/0/type/fields/0/id'])
		expect(storage({ type: 'record', fields: [field(1, 'a', { noun: 'x' })] })).toEqual(['/type/fields/0/type/noun'])
		expect(storage({ type: 'record', fields: [field(1, 'a', { type: 'list', fields: [field(2, 'b', text)] })] })).toEqual([])
		expect(storage({ type: 'record', maxItems: 3, fields: [field(1, 'a', text)] })).toEqual(['/type/maxItems'])
		const ref = { type: 'record', fields: [field(1, 'up', { type: 'ref', list: id(8) })] }
		expect(storage(ref)).toEqual(['/type/fields/0/type/type'])
		expect(storage({ type: 'list', fields: [field(2, 'from', ref)] })).toEqual([])
		let deep: unknown = text
		for (let level = 1; level <= 17; level++) deep = { type: 'record', fields: [field(level, 'a', deep)] }
		expect(storage(deep)).toHaveLength(1)
	})

	it('reports a field noun that names nothing, a noun without a type or a deleted noun (B), and says why a formula has no type', async () => {
		const reads = { statement: '讀 holder。', expression: { formulas: { n: { type: { type: 'integer' }, expression: { noun: 'holder', follow: ['n'] } } } } } as unknown as JsonObject
		const reader = rule('tmp:x', reads)
		const problems = async (fields: readonly unknown[], extra: readonly SemanticOperation[] = []) => {
			const space = await workspace([...extra, noun('tmp:h', 'holder', { type: 'record', fields: [{ key: 'n', type: { type: 'integer' } }] }), reader])
			await update(space, 'tmp:h', data => ({ ...data, type: { type: 'record', fields: [{ key: 'n', type: { type: 'integer' } }, ...fields] } }) as unknown as JsonObject)
			// 沿用的名詞有問題時，存好的公式照原樣讀得到、寫得回去。
			const before = await stored(space.engine, 'rule', space.ids['tmp:x']!)
			await update(space, 'tmp:x', data => ({ parent: data.parent!, statement: data.statement!, expression: data.expression! }))
			expect((await stored(space.engine, 'rule', space.ids['tmp:x']!)).expression).toEqual(before.expression)
			const all = await validate(space.engine)
			return { holder: all.filter(item => item.node === space.ids['tmp:h']).map(item => [item.level, item.code, item.path]), rule: all.filter(item => item.node === space.ids['tmp:x']).map(item => item.message).join('\n') }
		}
		const { type: _type, ...wordsOnly } = (noun('tmp:w', 'words', {}) as Readonly<{ data: JsonObject }>).data
		void _type
		const words: SemanticOperation = { op: 'create', kind: 'noun', alias: 'tmp:w', data: wordsOnly }
		const untyped = await problems([{ key: 'all', type: { noun: 'words' } }], [words])
		expect(untyped.holder).toEqual([['error', 'noun.field_noun_kind', '/type/fields/1/type/noun']])
		expect(untyped.rule).toContain('a field noun, ref list or set of in it names a noun with a problem')
		// 這時候才寫的公式，說明先改哪裡。
		const early = await workspace()
		expect((await refusalOf(write(early.engine, [words, noun('tmp:h', 'holder', { type: 'record', fields: [{ key: 'n', type: { type: 'integer' } }, { key: 'all', type: { noun: 'words' } }] }), rule('tmp:x', { ...reads, parent: early.ids['tmp:f']! })])))[0]!.message).toContain('The field "n" cannot be found. Its own type is valid, but a field noun')
		// 指到 list 名詞的是裡面的清單（D508）。
		expect((await problems([{ key: 'all', type: { noun: 'logs' } }])).holder).toEqual([])
		expect((await problems([{ key: 'g', type: { noun: id(77) } }])).holder).toEqual([['error', 'noun.field_noun_missing', '/type/fields/1/type/noun']])
		expect((await problems([{ key: 'g', type: { noun: 'httpStatus' } }])).holder).toEqual([])
		// 名稱找不到是寫入拒絕，和其他引用相同。
		const { engine } = await workspace()
		expect(await refusal(write(engine, [noun('tmp:h', 'holder', { type: 'record', fields: [{ key: 'g', type: { noun: 'nowhere' } }] })]))).toEqual([['semantic.ref_key_unresolved', '/operations/0/data/type/fields/0/type/noun']])
		// 沿用的名詞刪除了：型別照舊，只提醒。
		const space = await workspace()
		await softDelete(space.engine, 'noun', space.ids['tmp:status']!)
		expect((await found(space, 'tmp:response')).map(item => [item.level, item.code])).toEqual([['warning', 'noun.field_noun_deleted']])
	}, 30_000)

	it('reports nouns whose fields lead back to themselves, and a type that grows too large (B)', async () => {
		const part = (key: string, of?: string) => noun(`tmp:${key}`, key, { type: 'record', fields: [{ key: 'v', type: { type: 'integer' } }, ...(of ? [{ key: 'next', type: { noun: of, optional: true } }] : [])] })
		const loop = await workspace([part('one'), part('two', 'one'), noun('tmp:outer', 'outer', { type: 'record', fields: [{ key: 'in', type: { noun: 'one' } }] }), rule('tmp:x', { expression: { formulas: { n: { type: { type: 'integer' }, expression: { noun: 'one', follow: ['v'] } } } } } as unknown as JsonObject)])
		expect(errors(await validate(loop.engine))).toEqual([])
		await update(loop, 'tmp:one', data => ({ ...data, type: { type: 'record', fields: [{ key: 'v', type: { type: 'integer' } }, { key: 'next', type: { noun: 'two', optional: true } }] } }) as unknown as JsonObject)
		const all = await validate(loop.engine)
		for (const alias of ['tmp:one', 'tmp:two']) expect(all.filter(item => item.node === loop.ids[alias]).map(item => [item.level, item.code, item.path]), alias).toEqual([['error', 'noun.field_noun_cycle', '/type/fields/1/type/noun']])
		expect(all.filter(item => item.node === loop.ids['tmp:outer'])).toEqual([])
		expect(all.some(item => item.node === loop.ids['tmp:x'] && item.level === 'error')).toBe(true)
		// 每一層用兩次前一層：第十層展開超過一千個欄位。
		const layers = Array.from({ length: 11 }, (_, level) => noun(`tmp:l${level}`, `layer${level}`, { type: 'record', fields: level === 0 ? [{ key: 'v', type: { type: 'integer' } }] : ['a', 'b'].map(key => ({ key, type: { noun: `layer${level - 1}` } })) }))
		const large = await workspace(layers)
		const limited = (await validate(large.engine)).filter(item => item.code === 'noun.field_noun_limit')
		expect(limited.map(item => item.node)).toEqual([large.ids['tmp:l9']])
	})

	it('takes an identity from a noun only when its type can be one (B)', async () => {
		const list = (of: string) => noun('tmp:x', 'items', { type: 'list', identity: 'id', fields: [{ key: 'id', type: { noun: of } }] })
		expect(await found(await workspace([list('httpStatus')]), 'tmp:x')).toEqual([])
		expect((await found(await workspace([list('response')]), 'tmp:x')).map(item => [item.level, item.code, item.path])).toEqual([['error', 'noun.identity_type', '/type/identity']])
	})

	it('a noun computed by a definition has the same record type only when it borrows it (D485)', async () => {
		const space = await workspace([
			noun('tmp:same', 'answer', { noun: 'response' }, { definedBy: { formula: 'normalized' } }),
		].slice(1))
		const type = (await stored(space.engine, 'noun', space.ids['tmp:response']!)).type
		await write(space.engine, [
			{ op: 'create', kind: 'noun', alias: 'tmp:other', data: { key: 'answer', title: 'answer', definition: 'answer。', type: { type: 'record', fields: [{ key: 'status', type: { noun: 'httpStatus' } }] }, definedBy: { formula: 'normalized' } } as unknown as JsonObject },
		])
		expect(type).toMatchObject({ type: 'record' })
		const mismatch = (await validate(space.engine)).filter(item => item.code === 'noun.defined_by_type')
		expect(mismatch).toHaveLength(1)
		expect(mismatch[0]!.message).toContain('record { status: integer')
		expect(mismatch[0]!.message).not.toContain('different IDs')
		// 兩邊各自寫一樣的欄位：寫出來相同，要說為什麼不同（D504）。
		const fields = { type: 'record', fields: [{ key: 'left', type: { type: 'boolean' } }] }
		const twice = await workspace([noun('tmp:twice', 'twice', fields, { definedBy: { formula: 'makeTwice' } }), rule('tmp:p', { expression: { formulas: { makeTwice: { type: fields, expression: { record: { left: { literal: { type: 'boolean', value: true } } } } } } } } as unknown as JsonObject)])
		expect((await validate(twice.engine)).filter(item => item.code === 'noun.defined_by_type').map(item => item.message)).toEqual([expect.stringContaining('fields and enum values written in two places have different IDs')])
		// 公式的型別寫成 `{ noun: <這個名詞> }` 就相同。
		const borrowed = await workspace([
			noun('tmp:pair', 'pair', { type: 'record', fields: [{ key: 'left', type: { noun: 'httpStatus' } }, { key: 'right', type: { type: 'boolean' } }] }, { definedBy: { formula: 'makePair' } }),
			rule('tmp:p', { expression: { formulas: { makePair: { type: { noun: 'pair' }, expression: { record: { left: at('status'), right: { literal: { type: 'boolean', value: true } } } } }, leftOf: { type: { noun: 'httpStatus' }, expression: { noun: 'pair', follow: ['left'] } } } } } as unknown as JsonObject),
		])
		expect(errors(await validate(borrowed.engine))).toEqual([])
		const evaluated = await evaluateInIndex(await indexOf(borrowed.engine), { definitions: ['leftOf'], inputs: { response: { status: '201' } } })
		expect(evaluated.results).toMatchObject([{ status: 'value', value: '201' }])
	})
})

describe('expressions over records (acceptance 2, 3; D498 (3), D358, D374)', () => {
	it('stores fields by ID, reads them back by key, and writes what it read back unchanged', async () => {
		const { engine, ids } = await workspace()
		expect(errors(await validate(engine))).toEqual([])
		const before = (await stored(engine, 'rule', ids['tmp:r']!)).expression as JsonObject
		expect(JSON.stringify(before)).not.toMatch(/"(?:follow|field)":\s*\[?"[a-z]+"/u)
		const view = (await readSemanticNodeById(engine, ids['tmp:r']!)).view!
		const shown = view.node.data.expression as unknown as Readonly<{ formulas: Readonly<Record<string, Readonly<{ expression: JsonObject; type: JsonObject }>>>; predicates: Readonly<Record<string, Readonly<{ predicate: JsonObject }>>> }>
		expect(shown.formulas.normalized!.expression).toMatchObject({ then: { record: { status: int(400), body: { record: { code: code('notFound') } } } } })
		expect(shown.formulas.wrapped!.expression).toEqual({ record: { noun: { formula: 'normalized' }, literal: { literal: { type: 'boolean', value: true } } } })
		expect(shown.predicates.chained!.predicate).toMatchObject({ holds: { args: [{}, { args: [{ field: 'origin', follow: ['log', 'answer', 'status'] }, {}] }] } })
		await update({ engine, ids }, 'tmp:r', data => ({ parent: data.parent!, statement: data.statement!, expression: data.expression! }))
		expect((await stored(engine, 'rule', ids['tmp:r']!)).expression).toEqual(before)
		expect(Object.fromEntries(view.definitions!.map(item => [item.key, item.text]))).toMatchObject({
			status: 'status = response.status',
			normalized: 'normalized = if response.status ≥ 400 then { status: 400, body: { code: notFound } } else response',
			found: 'found ⇔ (response.body has a value and response.body.code = ok)',
			bad: 'bad ⇔ wrapped.noun.status = 400',
		})
		// 名稱比對不分大小寫，也可以直接寫 ID。
		const statusId = ((await stored(engine, 'noun', ids['tmp:response']!)).type as unknown as Readonly<{ fields: readonly Readonly<{ id: string }>[] }>).fields[0]!.id
		await write(engine, [rule('tmp:n', { parent: ids['tmp:f']!, expression: { formulas: { a: { type: { type: 'integer' }, expression: at('Status') }, b: { type: { type: 'integer' }, expression: at(statusId) }, c: { type: { noun: 'response' }, expression: { record: { STATUS: int(200) } } } } } } as unknown as JsonObject)])
		expect(errors(await validate(engine))).toEqual([])
	})

	it('evaluates a field, a whole record and what a formula builds, leaving out what has no value', async () => {
		const { engine } = await workspace()
		const run = async (inputs: JsonObject, definitions: string[]) => (await evaluateInIndex(await indexOf(engine), { definitions, inputs })).results.map(item => 'value' in item ? item.value : item)
		const all = ['status', 'normalized', 'wrapped', 'same', 'found', 'bad']
		expect(await run({ response: { status: '404', body: { code: 'ok' } } }, all)).toEqual(['404', { status: '400', body: { code: 'notFound' } }, { noun: { status: '400', body: { code: 'notFound' } }, literal: true }, false, true, true])
		expect(await run({ response: { status: '200' } }, all)).toEqual(['200', { status: '200' }, { noun: { status: '200' }, literal: true }, true, false, false])
		expect(await run({ logs: [{ id: 'a', answer: { status: '200' } }, { id: 'b', answer: { status: '500' }, origin: { log: 'a' } }] }, ['known', 'chained'])).toEqual(['1', true])
		const wrong = await evaluateInIndex(await indexOf(engine), { definitions: ['status'], inputs: { response: { status: '200', body: { code: 'gone' } } } })
		expect(wrong.diagnostics.map(item => item.path)).toEqual([expect.stringMatching(/^\/[0-9a-f-]{36}\/body\/code$/u)])
	})

	it('refuses a field it cannot find, at the place it was written', async () => {
		const { engine, ids } = await workspace()
		// 欄位裡的運算式寫錯：位置寫的是欄位的 `key`，不是編譯後的名稱。
		const malformed = { record: { status: { op: 'div', args: [int(1), int(2)] } } }
		const places = (list: readonly (readonly unknown[])[]) => [...new Set(list.map(item => String(item[1]).split('/').slice(6).join('/')))]
		expect(places(await refusal(write(engine, [rule('tmp:n', { parent: ids['tmp:f']!, expression: { formulas: { x: { type: { noun: 'response' }, expression: malformed } } } } as unknown as JsonObject)])))).toEqual(['x/expression/record/status'])
		expect(places(await refusal(write(engine, [rule('tmp:n', { parent: ids['tmp:f']!, expression: { predicates: { x: { predicate: op('eq', { noun: 'response' }, malformed) } } } } as unknown as JsonObject)])))).toEqual(['x/predicate/args/1/record/status'])
		const refused = async (body: unknown, type: unknown = { noun: 'response' }) => (await refusalOf(write(engine, [rule('tmp:n', { parent: ids['tmp:f']!, expression: { formulas: { x: { type, expression: body } } } } as unknown as JsonObject)]))).map(item => [item.code, item.path.replace('/operations/0/data/expression/formulas/x/expression', ''), item.message.split(';')[0]!.split(' (')[0]])
		const unresolved = 'semantic.expression_ref_unresolved'
		expect(await refused({ record: { status: int(1), nope: int(1) } })).toEqual([[unresolved, '/record/nope', '"nope" is not a field of the record this value goes into']])
		expect(await refused({ record: { status: int(1), body: { record: { nope: int(1) } } } })).toEqual([[unresolved, '/record/body/record/nope', '"nope" is not a field of the record this value goes into']])
		expect(await refused({ record: { status: int(1), Status: int(2) } })).toEqual([['semantic.expression_invalid', '/record/Status', 'This record gives the field status more than once']])
		expect(await refused(at('nope'), { type: 'integer' })).toEqual([[unresolved, '/follow/0', 'The field "nope" is not a field of the record that follow starts from']])
		expect(await refused(at('body', 'nope', 'more'), { type: 'integer' })).toEqual([[unresolved, '/follow/1', 'The field "nope" is not a field of the record body']])
		expect(await refused(at('status', 'more'), { type: 'integer' })).toEqual([[unresolved, '/follow/1', 'The field "more" cannot be read: status is not a record or a ref, so it has no fields']])
		expect(await refused({ noun: 'httpStatus', follow: ['x'] }, { type: 'integer' })).toEqual([[unresolved, '/follow/0', 'The field "x" cannot be read: what follow starts from is not a record, so it has no fields']])
		const compared = op('eq', { record: { a: int(1) } }, { record: { a: int(1) } })
		expect(await refusal(write(engine, [rule('tmp:n', { parent: ids['tmp:f']!, expression: { predicates: { x: { predicate: compared } } } } as unknown as JsonObject)]))).toEqual([0, 1].map(index => [unresolved, `/operations/0/data/expression/predicates/x/predicate/args/${index}/record/a`]))
	})

	it('reports a field left out or of the wrong type as a type error (B), naming the field by its key', async () => {
		const type = async (body: unknown) => (await found(await workspace([rule('tmp:n', { expression: { formulas: { x: { type: { noun: 'response' }, expression: body } } } } as unknown as JsonObject)]), 'tmp:n')).filter(item => item.level === 'error')
		const missing = await type({ record: { body: { record: { code: code('ok') } } } })
		expect(missing).toHaveLength(1)
		expect(missing[0]!.message).toContain('status')
		const wrong = await type({ record: { status: { literal: { type: 'boolean', value: true } } } })
		expect(wrong).toHaveLength(1)
		expect(wrong[0]!.message).not.toMatch(/x[0-9a-f]{32}/u)
	})

	it('points into a record expression with the IDs that are stored, in every finding', async () => {
		// 除以 1 秒的期間是型別錯誤；`if` 的一支走不到。
		const mixed = { literal: { type: 'duration', value: 'PT1S' } }
		const inner = async (body: unknown) => {
			const space = await workspace([rule('tmp:n', { expression: { formulas: { x: { type: { noun: 'response' }, expression: body } } } } as unknown as JsonObject)])
			const stored = ((await readSemanticNodeById(space.engine, space.ids['tmp:n']!)).view!.node.data as unknown as { expression: JsonObject }).expression
			const list = (await found(space, 'tmp:n')).filter(item => item.path!.includes('/record/'))
			return { list, stored }
		}
		for (const [status, expected] of [[op('add', int(200), mixed), 'expression.composition_invalid'], [when(op('lt', at('status'), int(0)), int(200), int(300)), 'formula.branch_unreachable']] as const) {
			const { list } = await inner({ record: { status } })
			expect(list.map(item => item.code)).toContain(expected)
			for (const item of list) expect(item.path).toMatch(/\/expression\/record\/[0-9a-f]{8}-[0-9a-f-]{27}(\/|$)/u)
		}
	}, 30_000)

	it('two nouns that each write the same fields are different types, and the error says to share one noun (D504)', async () => {
		const fields = [{ key: 'x', type: { type: 'integer' } }, { key: 'y', type: { type: 'text', optional: true } }]
		const messages = async (two: unknown, expression: unknown) => (await found(await workspace([noun('tmp:shape', 'shape', { type: 'record', fields }), noun('tmp:one', 'one', { type: 'record', fields: [{ key: 'in', type: { noun: 'shape' } }] }), noun('tmp:two', 'two', two), rule('tmp:n', { expression } as unknown as JsonObject)]), 'tmp:n')).filter(item => item.level === 'error').map(item => item.message)
		const own = { type: 'record', fields: [{ key: 'in', type: { type: 'record', fields } }] }
		const shared = { type: 'record', fields: [{ key: 'in', type: { noun: 'shape' } }] }
		const inside = (key: string) => ({ noun: key, follow: ['in'] })
		const compare = { predicates: { p: { predicate: op('eq', inside('one'), inside('two')) } } }
		const assign = { formulas: { p: { type: { noun: 'shape' }, expression: inside('two') } } }
		const [compared, ...rest] = await messages(own, compare)
		expect(rest).toEqual([])
		expect(compared).toContain('only one of them has x, y. Fields with the same name here belong to different records')
		expect(compared).toContain('Write the shared shape as one noun')
		expect((await messages(own, assign)).join('\n')).toContain('Write the shared shape as one noun')
		for (const expression of [compare, assign]) expect(await messages(shared, expression)).toEqual([])
		// 真的少了欄位時不提共用名詞。
		expect((await messages(shared, { formulas: { p: { type: { noun: 'shape' }, expression: { record: { y: { literal: { type: 'text', value: 'a' } } } } } } })).join('\n')).not.toContain('shared shape')
	}, 30_000)

	it('finds the record a value goes into from the other side, the other branch, an effect or the field it is in', async () => {
		const { engine } = await workspace([rule('tmp:n', { expression: {
			formulas: { x: { type: { noun: 'response' }, expression: op('coalesce', { noun: 'cached', follow: ['last'] }, { record: { status: int(200) } }) } },
			predicates: { empty: { predicate: op('eq', { noun: 'response' }, when(op('eq', at('status'), int(204)), { record: { status: int(204) } }, { record: { status: int(200), body: { record: { code: code('ok') } } } })) } },
			properties: { again: { followUp: { response: { record: { status: at('status'), body: { record: { code: code('ok') } } } } }, holds: op('eq', at('status'), { noun: 'response', follow: ['status'], run: 'followUp' }) } },
		} } as unknown as JsonObject)])
		expect(errors(await validate(engine))).toEqual([])
	})

	it('names the whole path of a value that is not given, and reports nothing once the author asked (D)', async () => {
		const missing = async (predicate: unknown) => absences(await found(await workspace([rule('tmp:n', { expression: { predicates: { x: { predicate } } } } as unknown as JsonObject)]), 'tmp:n'))
		const isOk = op('eq', at('body', 'code'), code('ok'))
		expect(await missing(isOk)).toEqual([['formula.value_absent', 'response.body']])
		expect(await missing(op('all', given(at('body')), isOk))).toEqual([])
		expect(await missing(op('all', given(at('body')), op('gt', at('body', 'retry'), int(3))))).toEqual([['formula.value_absent', 'response.body.retry']])
		expect(await missing(op('eq', { noun: 'cached', follow: ['last', 'status'] }, int(200)))).toEqual([['formula.value_absent', 'cached']])
		expect(await missing({ op: 'forall', list: 'logs', holds: op('eq', { field: 'answer', follow: ['body', 'code'] }, code('ok')) })).toEqual([['formula.value_absent', 'logs.answer.body']])
		// 兩筆比結構：裡面兩邊都沒有值算相同，不是求不出值。
		expect(await missing(op('eq', { noun: 'response' }, { formula: 'normalized' }))).toEqual([])
	}, 30_000)

	it('keeps the conclusions when fields are renamed or put in another order', async () => {
		const body = rule('tmp:n', { expression: { predicates: { x: { predicate: op('eq', at('body', 'code'), code('ok')) }, y: { predicate: op('eq', { noun: 'response' }, { record: { status: int(200), body: { record: { code: code('ok'), retry: at('status') } } } }) } } } } as unknown as JsonObject)
		const space = await workspace([body])
		const summary = async () => (await validate(space.engine)).map(item => [item.node, item.level, item.code, item.path]).sort()
		const [before, expression] = [await summary(), (await stored(space.engine, 'rule', space.ids['tmp:n']!)).expression]
		await update(space, 'tmp:response', (data) => {
			const type = structuredClone(data.type) as unknown as { fields: { key: string; type: { fields?: { key: string }[] } }[] }
			type.fields.reverse()
			type.fields[0]!.key = 'payload'
			type.fields[0]!.type.fields!.reverse()
			return { ...data, type } as unknown as JsonObject
		})
		expect(await summary()).toEqual(before)
		expect((await stored(space.engine, 'rule', space.ids['tmp:n']!)).expression).toEqual(expression)
		const shown = JSON.stringify((await readSemanticNodeById(space.engine, space.ids['tmp:n']!)).view!.node.data.expression)
		expect(shown).toContain('["payload","code"]')
		expect((await validate(space.engine)).find(item => item.code === 'formula.value_absent')!.missing).toBe('response.payload')
	})
})

describe('examples, example data and reports over records (acceptance 4; D312, D487, D358)', () => {
	const COLUMNS = { inputs: ['response'], expects: ['status', 'normalized', 'found'] }
	const OK = { status: '200', body: { code: 'ok', retry: '3' } }
	const ROWS = [
		{ title: '成功', source: 'requirement', values: { response: OK }, expect: { status: '200', normalized: OK, found: true } },
		{ title: '找不到', source: 'requirement', values: { response: { status: '404' } }, expect: { status: '404', normalized: { status: '400', body: { code: 'notFound' } }, found: false } },
	]
	const scenario = (rows: readonly unknown[], columns: JsonObject = COLUMNS, demonstrates = 'tmp:r'): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '回應', given: ['回應是 {{value:response}}'], when: ['讀取'], then: ['看到結果'], demonstrates: [demonstrates], examples: { ...columns, rows } } as unknown as JsonObject })
	const rowFindings = async (rows: readonly unknown[], columns?: JsonObject) => (await found(await workspace([scenario(rows, columns)]), 'tmp:s')).filter(item => item.code.startsWith('example.') && item.path?.startsWith('/examples/rows'))

	it('computes rows, keeps what was written, and compares records by their fields', async () => {
		expect(await rowFindings(ROWS)).toEqual([])
		const space = await workspace([scenario(ROWS)])
		const before = await stored(space.engine, 'scenario', space.ids['tmp:s']!)
		await update(space, 'tmp:s', data => data)
		expect(await stored(space.engine, 'scenario', space.ids['tmp:s']!)).toEqual(before)
		// 寫法不同、值相同。
		expect(await rowFindings([{ ...ROWS[0], expect: { status: '200.0', normalized: { body: { retry: '3', code: 'ok' }, status: '200.0' }, found: true } }])).toEqual([])
		const wrong = await rowFindings([{ ...ROWS[0], expect: { status: '200', normalized: { status: '200', body: { code: 'ok' } }, found: true } }])
		expect(wrong.map(item => [item.level, item.code])).toEqual([['advisory', 'example.mismatch']])
		expect(wrong[0]!.message).toContain('"retry"')
		// 預期值的欄位型別不對是已知矛盾，指到那個欄位；不會只說算出來不同。
		const typed = await rowFindings([{ ...ROWS[0], expect: { normalized: { status: 'abc', body: { code: 'ok' } } } }], { inputs: ['response'], expects: ['normalized'] })
		expect(typed.map(item => [item.level, item.code])).toEqual([['error', 'example.value_invalid']])
		expect(typed[0]!.path).toMatch(/^\/examples\/rows\/0\/expect\/[^/]+\/[^/]+$/u)
	}, 30_000)

	it('reports a wrong value inside a record at its field', async () => {
		const at = async (response: unknown) => (await rowFindings([{ source: 'requirement', values: { response }, expect: {} }], { inputs: ['response'], expects: [] })).map(item => [item.code, item.path!.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, '<column>')])
		const base = '/examples/rows/0/values/<column>'
		expect(await at({ status: '99' })).toEqual([['example.input_out_of_range', `${base}/<column>`]])
		// enum 的值寫不在列舉裡的，和純量的欄一樣是寫入拒絕。
		expect(await refusal(workspace([scenario([{ source: 'requirement', values: { response: { status: '200', body: { code: 'gone' } } }, expect: {} }], { inputs: ['response'], expects: [] })]))).toEqual([['semantic.examples_ref_unresolved', '/operations/6/data/examples/rows/0/values/response/body/code']])
		expect(await at({ status: '200', body: {} })).toEqual([['example.value_invalid', `${base}/<column>`]])
		// 同一個欄位寫兩次（`key` 比對不分大小寫），不能默默留下後面那個。
		expect((await refusalOf(workspace([scenario([{ source: 'requirement', values: { response: { status: '200', Status: '404' } }, expect: {} }], { inputs: ['response'], expects: [] })])))[0]).toMatchObject({ path: '/operations/6/data/examples/rows/0/values/response/Status', message: expect.stringContaining('gives the field status more than once') })
		// 沒有值是省略那個欄位，寫 null 是寫錯（和清單的一筆相同）。
		expect((await refusalOf(workspace([scenario([{ source: 'requirement', values: { response: { status: '200', body: null } }, expect: {} }], { inputs: ['response'], expects: [] })])))[0]).toMatchObject({ code: 'semantic.examples_invalid', message: expect.stringContaining('leave the field out of the record') })
		expect((await refusal(workspace([scenario([{ source: 'requirement', values: { response: { status: '200', extra: '1' } }, expect: {} }], { inputs: ['response'], expects: [] })])))[0]![1]).toBe('/operations/6/data/examples/rows/0/values/response/extra')
		expect(await at('200')).toEqual([['example.value_invalid', base]])
		expect(await at(null)).toEqual([['example.value_invalid', base]])
	}, 30_000)

	it('checks example data of a record, and a ref inside a record of a list item', async () => {
		const { engine, ids } = await workspace()
		const fixture = async (name: string, alias: string, value: unknown) => (await engine.collection('fixture').create({ name, noun: ids[alias]!, value: value as JsonObject })).id
		const answer = { status: '200' }
		const good = [await fixture('好的回應', 'tmp:response', OK), await fixture('好的紀錄', 'tmp:logs', [{ id: 'a', answer }, { id: 'b', answer, origin: { log: 'a' } }])]
		const bad = await fixture('壞的回應', 'tmp:response', { status: '200', body: { code: 'gone' } })
		const dangling = await fixture('斷掉的紀錄', 'tmp:logs', [{ id: 'b', answer, origin: { log: 'z' } }])
		const all = (await validate(engine)).filter(item => item.file?.startsWith('fixtures/'))
		const of = (id: string) => all.filter(item => item.file === `fixtures/${id}.json`).map(item => [item.level, item.code, item.path])
		for (const id of good) expect(of(id)).toEqual([])
		expect(of(bad)).toEqual([['error', 'fixture.value_mismatch', '/value/body/code']])
		expect(of(dangling)).toEqual([['error', 'fixture.value_mismatch', '/value/0/origin/log']])
		// 例子列用範例資料：讀到的是整筆。
		const used = await write(engine, [{ ...scenario([{ title: '範例資料', source: 'requirement', values: { response: { fixture: good[0] } }, expect: { status: '200', found: true } }], { inputs: ['response'], expects: ['status', 'found'] }, ids['tmp:r']!) }])
		expect((await validate(engine)).filter(item => item.node === used.aliases['tmp:s'] && item.path?.startsWith('/examples/rows'))).toEqual([])
	})

	it('exports records in Gherkin and gives the JSON Schema of the resolved type', async () => {
		const { engine, ids } = await workspace([scenario(ROWS)])
		const text = (await exportGherkin(engine, { id: ids['tmp:f']! })).files.map(item => item.content).join('\n')
		expect(text).toContain('回應是 {"status":"200","body":{"code":"ok","retry":"3"}}')
		const view = (await readSemanticNodeById(engine, ids['tmp:cached']!)).view!
		expect(view.noun!.jsonSchema).toMatchObject({ anyOf: [{ type: 'object', required: ['last', 'hits'], properties: { last: { required: ['status'], additionalProperties: false, properties: { body: { required: ['code'] } } } } }, { type: 'null' }] })
	})

	it('lists the ends of every field, and suggests rows that keep the other fields', async () => {
		const { engine, ids } = await workspace([scenario([ROWS[0]])])
		const report = await computeCoverage(await indexOf(engine))
		const uncovered = report.findings.filter(item => item.code === 'example.boundary_uncovered' && item.nodeId === ids['tmp:r'])
		const messages = uncovered.map(item => item.message).join('\n')
		for (const name of ['response.status', 'response.body', 'response.body.retry']) expect(messages).toContain(name)
		const suggested: readonly unknown[] = uncovered.flatMap(item => item.suggestions ?? []).map(item => item.values[ids['tmp:response']!])
		expect(suggested).toContainEqual(expect.objectContaining({ status: '100' }))
		expect(suggested).toContainEqual(expect.objectContaining({ status: '599' }))
		// 每個欄位各有自己的結論：建議的列真的碰到那個欄位的端點；公式證明了到不了的端點不報（D538），`wrapped` 包著的那一份也是。
		const of = (text: string) => uncovered.filter(item => item.message.includes(text))
		const [retry] = of('noun response.body.retry at its declared max 9')
		expect(retry!.suggestions!.map(item => item.values[ids['tmp:response']!])).toEqual([expect.objectContaining({ body: expect.objectContaining({ retry: '9' }) })])
		expect(of('noun response.body.retry without a value')[0]!.suggestions!.map(item => item.values[ids['tmp:response']!])).toEqual([expect.objectContaining({ body: { code: expect.any(String) } })])
		expect(of('normalized.status at its declared max 599')).toEqual([])
		expect(of('normalized.body.retry at its declared max 9')[0]!.message).not.toContain('proved')
		expect(report.rows.find(item => item.nodeId === ids['tmp:r'])!.boundaries!.leftOut).toEqual({ thresholds: 0, domainEnds: 2 })
	})

	it('counts a row that leaves an optional field out as the case without a value, however the Rule reads it (#347)', async () => {
		const optional = { type: 'integer', optional: true }
		const job = noun('tmp:job', 'job', { type: 'record', optional: true, fields: [
			{ key: 'size', type: optional },
			{ key: 'site', type: { type: 'record', optional: true, fields: [{ key: 'city', type: optional }] } },
			{ key: 'plan', type: { type: 'record', fields: [{ key: 'days', type: optional }] } },
			{ key: 'kind', type: { type: 'enum', values: ['RATE', 'FLAT'] } },
			{ key: 'rate', type: { type: 'integer', onlyIf: { kind: ['RATE'] } } },
			{ key: 'parts', type: { type: 'list', optional: true, maxItems: 2, fields: [{ key: 'note', type: optional }] } },
		] })
		const read = (...follow: string[]) => ({ noun: 'job', follow })
		const full = { size: '1', site: { city: '1' }, plan: { days: '1' }, kind: 'RATE', rate: '1', parts: [{ note: '1' }] }
		/** 少了這個欄位的那一筆；`rate` 只有 `kind` 是 RATE 才有。 */
		const cases: readonly (readonly [follow: readonly string[], row: object | null])[] = [
			[[], null],
			[['size'], { ...full, size: undefined }],
			[['site'], { ...full, site: undefined }],
			[['site', 'city'], { ...full, site: {} }],
			[['plan', 'days'], { ...full, plan: {} }],
			[['rate'], { ...full, kind: 'FLAT', rate: undefined }],
			[['parts'], { ...full, parts: undefined }],
		]
		/** 每一種讀法各一條 Rule，回傳報了「那個欄位沒有值」的讀法。第一列是每個欄位都有值的，第二列少了要看的欄位。 */
		const reported = async (follow: readonly string[], rows: readonly (object | null)[]) => {
			// 前面的每一層都有值才問這個欄位。
			const layers = [{ noun: 'job' }, ...follow.map((_, index) => read(...follow.slice(0, index + 1)))].map(given)
			const decisionTable = { key: 'decision', inputs: ['asked'], outputs: [{ key: 'go', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'yes', when: { asked: true }, then: { go: true } }, { key: 'no', when: {}, then: { go: false } }] }
			const readers: Readonly<Record<string, readonly [data: unknown, column: string, expected: readonly unknown[]]>> = {
				isPresent: [{ expression: { predicates: { present: { predicate: op('all', ...layers) } } } }, 'present', [true, false]],
				table: [{ expression: { predicates: { asked: { predicate: op('all', ...layers) } } }, decisionTable }, 'decision.go', [true, false]],
				// 清單和整筆不能當 `coalesce` 的整數。
				...(['size', 'city', 'days', 'rate'].includes(follow.at(-1) ?? '') ? { coalesce: [{ expression: { formulas: { filled: { type: { type: 'integer' }, expression: when(op('all', ...layers.slice(0, -1)), op('coalesce', read(...follow), int(7)), int(8)) } } } }, 'filled', ['1', '7']] as const } : {}),
			}
			const { engine, ids } = await workspace([job, ...Object.entries(readers).flatMap(([name, [data, column, expected]]): SemanticOperation[] => [
				rule(`tmp:${name}`, data as JsonObject),
				{ op: 'create', kind: 'scenario', alias: `tmp:s-${name}`, data: { title: name, when: ['看工作'], then: ['知道結果'], demonstrates: [`tmp:${name}`], examples: { inputs: ['job'], expects: [column], rows: JSON.parse(JSON.stringify(rows.map((value, index) => ({ source: 'requirement', values: { job: value }, expect: { [column]: expected[index] } })))) } } as unknown as JsonObject },
			])])
			// 預期值照需求手算，和算出的一致：第二列真的讀到「沒有值」。
			expect((await validate(engine)).filter(item => item.code.startsWith('example.'))).toEqual([])
			const { findings } = await computeCoverage(await indexOf(engine))
			// 清單裡每一筆的欄位不算值域端點，寫不寫都不報。
			expect(findings.filter(item => item.message.includes('job.parts.note'))).toEqual([])
			const end = `the noun ${['job', ...follow].join('.')} without a value`
			return Object.keys(readers).filter(name => findings.some(item => item.code === 'example.boundary_uncovered' && item.nodeId === ids[`tmp:${name}`] && item.message.includes(end)))
		}
		const results = await Promise.all(cases.map(async ([follow, row]) => [follow.join('.'), await reported(follow, [full]), await reported(follow, [full, row])] as const))
		expect(results.map(([field, , both]) => [field, both])).toEqual(cases.map(([follow]) => [follow.join('.'), []]))
		// 只有每個欄位都有值的列時照舊要報。
		expect(results.filter(([, only]) => !only.includes('isPresent') || !only.includes('table'))).toEqual([])
		expect(results.filter(([, only]) => only.includes('coalesce')).map(([field]) => field)).toEqual(['size', 'site.city', 'plan.days', 'rate'])
	}, 120_000)

	it('refuses null for a field inside a record, so leaving it out is the only way to give no value', async () => {
		const refused = await refusalOf(workspace([scenario([{ ...ROWS[0], values: { response: { status: '200', body: null } } }])]))
		expect(refused.map(item => item.message).join()).toContain('leave the field out of the record')
	})

	it('finds what no row would notice when a field is replaced', async () => {
		const run = async (rows: readonly unknown[], columns?: JsonObject) => {
			const { engine, ids } = await workspace([scenario(rows, columns)])
			return ruleSpecMutation(await indexOf(engine), ids['tmp:r']!)
		}
		const full = await run(ROWS)
		expect(full.status).toBe('complete')
		expect(full.counts.killed).toBeGreaterThan(0)
		const weak = await run([{ ...ROWS[0], expect: { found: true } }], { inputs: ['response'], expects: ['found'] })
		expect(weak.counts.killed).toBeLessThan(full.counts.killed)
		// 只看整筆的結果，而且離門檻很遠：改門檻看不出來，不能因為預期值是一筆 `record` 就算抓到。
		const far = await run([{ source: 'requirement', values: { response: { status: '200' } }, expect: { normalized: { status: '200' } } }], { inputs: ['response'], expects: ['normalized'] })
		expect(far.counts.survived).toBeGreaterThan(0)
	}, 60_000)

	it('hands off the nouns the fields take their types from, and reaches them in Impact', async () => {
		const { engine, ids } = await workspace([scenario(ROWS)])
		const index = await indexOf(engine)
		const context = await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { kind: 'branch', name: 'main' }, scope: ids['tmp:r']!, gitCommit: 'commit-1', revisionOf: () => undefined, threads: async () => [] } as unknown as Parameters<typeof buildHandoffContext>[0])
		expect(context.nouns.map(item => item.key).sort()).toEqual(['httpStatus', 'logs', 'response'])
		expect(context.definitions.find(item => item.key === 'found')!.text).toContain('response.body.code = ok')
		const affected = computeImpact(index, [ids['tmp:status']!], PRODUCT_IMPACT_POLICY).map(item => item.id)
		for (const alias of ['tmp:response', 'tmp:r']) expect(affected, alias).toContain(ids[alias])
		expect(computeImpact(index, [ids['tmp:status']!], PRODUCT_IMPACT_POLICY).filter(item => item.holder === ids['tmp:s'])).toHaveLength(2)
		// 隔了一層（cached → response → httpStatus）的範例資料也算到。
		const cached = (await engine.collection('fixture').create({ name: '快取', noun: ids['tmp:cached']!, value: { last: { status: '200' }, hits: '1' } })).id
		expect(computeImpact(await indexOf(engine), [ids['tmp:status']!], PRODUCT_IMPACT_POLICY).map(item => item.id)).toContain(cached)
	})

	it('a formula whose own type borrows a noun in a field depends on that noun', async () => {
		const { engine, ids } = await workspace([rule('tmp:n', { expression: { formulas: { pair: { type: { type: 'record', fields: [{ key: 's', type: { noun: 'httpStatus' } }] }, expression: { record: { s: int(200) } } } } } } as unknown as JsonObject)])
		const index = await indexOf(engine)
		expect(computeImpact(index, [ids['tmp:status']!], PRODUCT_IMPACT_POLICY).map(item => item.id)).toContain(ids['tmp:n'])
		const definition = (await readSemanticNodeById(engine, ids['tmp:n']!)).view!.definitions![0]!
		expect(definition.dependencies.direct).toMatchObject([{ kind: 'noun', key: 'httpStatus' }])
		const world = indexWorld(index)
		expect(directDependencies(world, world.definition(definition.id)!)).toEqual([ids['tmp:status']])
	})

	it('a focused validation says the same as the full one', async () => {
		const { engine, ids } = await workspace([rule('tmp:n', { expression: { predicates: { x: { predicate: op('eq', at('body', 'code'), code('ok')) } } } } as unknown as JsonObject), scenario([{ ...ROWS[0], expect: { status: '201', normalized: OK, found: true } }])])
		const full = (await validate(engine)).filter(item => item.node === ids['tmp:n'] || item.node === ids['tmp:s'])
		const files = [...(await indexOf(engine)).nodes.values()].flat().filter(node => node.id === ids['tmp:n'] || node.id === ids['tmp:s']).map(node => node.file)
		const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, files))
		const brief = (list: readonly Readonly<{ code: string; node?: string; path?: string; message: string }>[]) => list.map(item => [item.node, item.code, item.path, item.message]).sort()
		expect(brief(full).length).toBeGreaterThan(1)
		expect(brief(focused as Found)).toEqual(brief(full))
	})
})

describe('decision tables take scalars only (acceptance 4; D326, D468)', () => {
	const table = (inputs: readonly string[], outputs: readonly unknown[], when: JsonObject = {}, then: JsonObject = {}) => ({ key: 'gate', inputs, outputs, hitPolicy: 'first', rules: [{ key: 'only', when, then }] }) as unknown as JsonObject
	it('reports a record column, refuses a record output, and takes a formula that reads one field', async () => {
		const out = [{ key: 'ok', type: { type: 'boolean' } }]
		const column = await found(await workspace([rule('tmp:t', { decisionTable: table(['response'], out, {}, { ok: true }) })]), 'tmp:t')
		expect(column.filter(item => item.level === 'error').map(item => item.path)).toEqual(['/decisionTable/inputs/0/source/noun'])
		expect(column.find(item => item.level === 'error')!.message).toContain('record')
		const { engine, ids } = await workspace()
		for (const type of [{ type: 'record', fields: [{ key: 'a', type: { type: 'boolean' } }] }]) {
			const refused = await refusal(write(engine, [rule('tmp:t', { parent: ids['tmp:f']!, decisionTable: table(['status'], [{ key: 'ok', type }], {}, { ok: true }) })]))
			expect(refused.map(([, path]) => path)[0]).toContain('/decisionTable/outputs/0/type')
		}
		expect(errors(await found(await workspace([rule('tmp:t', { decisionTable: table(['status'], out, {}, { ok: true }) })]), 'tmp:t'))).toEqual([])
	})
})

describe('operations over records (acceptance 5; D463, D464, D495, D498)', () => {
	const outcome = (key: string, kind: string, rest: JsonObject = {}) => ({ key, code: key.toUpperCase(), title: key, kind, ...rest })
	const OPERATION: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'reply', title: '回應', outcomes: [outcome('sent', 'success', { changes: ['response'] }), outcome('refused', 'failure')] } as unknown as JsonObject }
	const guard = rule('tmp:g', { anchors: [{ operationId: 'reply', kind: 'condition', outcome: 'refused', predicate: 'hasBody' }], expression: { predicates: { hasBody: { predicate: given(at('body')) } } } } as unknown as JsonObject)
	const effect = (alias: string, value: unknown): SemanticOperation => rule(alias, { anchors: [{ operationId: 'reply', kind: 'effect', outcome: 'sent' }], expression: { effects: [{ outcome: 'sent', set: { response: value } }] } } as unknown as JsonObject)
	const ok = (rest: JsonObject = {}) => ({ record: { status: int(200), ...rest } })

	it('compares two effects field by field, no value included', async () => {
		const conflicts = async (first: unknown, second: unknown, premise: readonly SemanticOperation[] = []) => (await validate((await workspace([OPERATION, ...premise, effect('tmp:a', first), effect('tmp:b', second)])).engine)).filter(item => item.code.startsWith('effect.conflict')).map(item => item.code)
		expect(await conflicts(ok(), ok({ body: ABSENT }))).toEqual([])
		expect(await conflicts(ok(), { record: { status: int(201) } })).toEqual(['effect.conflict'])
		expect(await conflicts(ok(), ok({ body: { record: { code: code('ok') } } }))).toEqual(['effect.conflict'])
		expect(await conflicts(ok({ body: { record: { code: code('ok') } } }), ok({ body: { record: { code: code('ok'), retry: ABSENT } } }))).toEqual([])
		// 只有沒有 body 時不同；condition 保證有 body 時看不到差別。
		const keep = { noun: 'response' }
		const fill = when(given(at('body')), keep, { record: { status: at('status'), body: { record: { code: code('ok') } } } })
		expect(await conflicts(keep, fill, [guard])).toEqual([])
		expect(await conflicts(keep, fill)).toEqual(['effect.conflict'])
		// 狀態碼不同，但第二個 `effect` 沒有 body 時整筆求不出值，有 body 時狀態碼相同：不算不一致。
		const partly = { record: { status: when(given(at('body')), at('status'), int(599)), body: { record: { code: at('body', 'code'), retry: at('body', 'retry') } } } } as unknown as JsonValue
		expect(await conflicts(keep, partly)).toEqual([])
		// 分支超過 64 對時照樣比得出來（D498 (3)；和純量的 enum 相同）。
		const steps = (count: number, value: string): unknown => Array.from({ length: count - 1 }, (_, index) => index).reduceRight<unknown>((rest, index) => when(op('eq', at('status'), int(100 + index)), { record: { status: int(200 + index), body: { record: { code: code(value) } } } }, rest), { record: { status: int(300), body: { record: { code: code(value) } } } })
		expect(await conflicts(steps(9, 'ok'), steps(8, 'notFound'))).toEqual(['effect.conflict'])
		expect(await conflicts(steps(9, 'ok'), steps(9, 'ok'))).toEqual([])
	}, 60_000)

	it('checks formulas that build a record out of one another within a fixed budget', async () => {
		const fields = Array.from({ length: 3 }, (_, index) => ({ key: `f${index}`, type: { type: 'integer', min: '0', max: '9' } }))
		const formulas = Object.fromEntries(Array.from({ length: 14 }, (_, step) => [`g${step}`, { type: { noun: 'wide' }, expression: { record: Object.fromEntries(fields.map(({ key }) => [key, step === 0 ? { noun: 'wide', follow: [key] } : { formula: `g${step - 1}`, follow: [key] }])) } }]))
		const holds = (least: number) => ({ holds: op('gte', { formula: 'g13', follow: ['f0'] }, int(least)) })
		const space = await workspace([noun('tmp:wide', 'wide', { type: 'record', fields }), rule('tmp:n', { expression: { formulas, properties: { always: holds(0), sometimes: holds(3) } } } as unknown as JsonObject)])
		// 每多一層就把條件乘上欄位數時，這裡會用完記憶體。
		expect((await found(space, 'tmp:n')).map(item => item.code)).toEqual(['property.counterexample'])
	}, 30_000)

	it('a conflict and its claim depend on the nouns the fields take their types from, two levels down', async () => {
		const space = await workspace([
			noun('tmp:outer', 'outer', { type: 'record', fields: [{ key: 'in', type: { noun: 'response' } }] }),
			{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'reply', title: '回應', outcomes: [outcome('sent', 'success', { changes: ['outer'] })] } as unknown as JsonObject },
			...[200, 201].map(status => rule(`tmp:e${status}`, { anchors: [{ operationId: 'reply', kind: 'effect', outcome: 'sent' }], expression: { effects: [{ outcome: 'sent', set: { outer: { record: { in: { record: { status: int(status) } } } } } }] } } as unknown as JsonObject)),
		])
		const state = async () => {
			const index = await indexOf(space.engine)
			const world = indexWorld(index)
			const [subject] = effectConflictSubjects(world, space.ids['tmp:op']!)
			return { nodes: contradictionScope(index).of(space.ids['tmp:op']!, '/outcomes/0')!.map(unit => unit.node), key: claimJob(world, { kind: 'effect', operation: space.ids['tmp:op']!, outcome: subject!.outcome, noun: subject!.noun }).job.key }
		}
		expect((await validate(space.engine)).map(item => item.code)).toContain('effect.conflict')
		const before = await state()
		for (const alias of ['tmp:op', 'tmp:e200', 'tmp:e201', 'tmp:outer', 'tmp:response', 'tmp:status']) expect(before.nodes, alias).toContain(space.ids[alias])
		await update(space, 'tmp:logs', data => ({ ...data, definition: '不相干的修改。' }))
		expect((await state()).key).toBe(before.key)
		await update(space, 'tmp:status', data => ({ ...data, type: { type: 'integer', min: '100', max: '598' } }))
		expect((await state()).key).not.toBe(before.key)
	}, 30_000)

	it('reports an effect that reads a value nothing guarantees, with the whole path', async () => {
		const missing = async (value: unknown, premise: readonly SemanticOperation[] = []) => absences(await found(await workspace([OPERATION, ...premise, effect('tmp:a', value)]), 'tmp:a'))
		const copy = ok({ body: { record: { code: at('body', 'code') } } })
		expect(await missing(copy)).toEqual([['effect.value_absent', 'response.body']])
		expect(await missing(copy, [guard])).toEqual([])
		expect(await missing(ok({ body: at('body') }))).toEqual([])
		// 裡面的 `record` 有一支沒有值：照樣看得出另一支讀到沒有的值，不會變成檢查沒有完成。
		const branch = when(op('eq', at('status'), int(200)), { record: { code: at('body', 'code') } }, ABSENT)
		const space = await workspace([OPERATION, effect('tmp:a', ok({ body: branch as JsonValue }))])
		expect((await found(space, 'tmp:a')).map(item => [item.code, item.missing])).toEqual([['effect.value_absent', 'response.body']])
		expect(await missing({ record: { status: op('coalesce', at('body', 'retry'), int(200)) } }, [guard])).toEqual([])
	}, 30_000)

	it('computes the record after the operation in a row', async () => {
		const after = async (value: unknown) => {
			const space = await workspace([OPERATION, guard, effect('tmp:a', ok({ body: { record: { code: at('body', 'code') } } })), { op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '回應', given: ['有回應'], when: ['做 {{ref:reply}}'], then: ['送出'], demonstrates: ['tmp:g'], examples: { inputs: ['response'], expects: [{ outcome: true }, { after: 'response' }], rows: [
				{ source: 'requirement', values: { response: { status: '404', body: { code: 'notFound', retry: '3' } } }, expect: { outcome: 'sent', 'after.response': value } },
				{ source: 'requirement', values: { response: { status: '404' } }, expect: { outcome: 'refused', 'after.response': { status: '404' } } },
			] } } as unknown as JsonObject }])
			const list = await found(space, 'tmp:s')
			return list.filter(item => item.level === 'error' || item.code === 'example.not_evaluable' || item.code === 'example.mismatch').map(item => [item.code, item.path!.split('/').slice(0, 4).join('/')])
		}
		expect(await after({ status: '200', body: { code: 'notFound' } })).toEqual([])
		expect(await after({ status: '200', body: { code: 'notFound', retry: '3' } })).toEqual([['example.mismatch', '/examples/rows/0']])
	}, 30_000)

	it('proves an invariant after an effect on a field, and finds the effect that breaks it', async () => {
		const invariant = rule('tmp:i', { anchors: [{ operationId: 'reply', kind: 'invariant', outcome: 'sent', predicate: 'calm' }], expression: { predicates: { calm: { predicate: op('lt', at('status'), int(400)) } } } } as unknown as JsonObject)
		const codes = async (value: unknown) => (await found(await workspace([OPERATION, guard, effect('tmp:a', value), invariant]), 'tmp:i')).map(item => item.code)
		expect(await codes(ok())).toEqual([])
		expect(await codes({ record: { status: int(500) } })).toEqual(['anchor.effect_breaks_invariant'])
	}, 30_000)

	it('sees a state that no record can reach under the guards', async () => {
		const LIFECYCLE = keyViewOf({ subject: { title: '重試', summary: '回應之後' }, model: { kind: 'fsm', id: 'retrying', initial: 'open', states: { open: { on: { fail: 'failed' } }, failed: { on: { finish: 'done' } }, done: {} } }, events: { fail: { condition: true }, finish: { condition: true } } } as never)
		const gate = (alias: string, key: string, event: string, cell: JsonObject): SemanticOperation => rule(alias, { anchors: [{ lifecycleId: 'tmp:l', event, kind: 'condition' }], decisionTable: { key, inputs: ['status'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'yes', when: { status: cell }, then: { ok: true } }, { key: 'no', then: { ok: false } }], guards: [{ event, output: 'ok', values: [true] }] } } as unknown as JsonObject)
		const unreachable = async (finish: JsonObject) => {
			const all = await validate((await workspace([{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: LIFECYCLE }, gate('tmp:a', 'mayFail', 'fail', { gte: '400' }), gate('tmp:b', 'mayFinish', 'finish', finish)])).engine)
			expect(errors(all)).toEqual([])
			return all.filter(item => item.code === 'lifecycle.state_unreachable_under_guards').length
		}
		expect(await unreachable({ gte: '500' })).toBe(0)
		expect(await unreachable({ lt: '300' })).toBe(1)
	}, 30_000)
})

describe('records against an independent evaluator (acceptance 3, 5)', () => {
	/** `r` = { a, b?, in?: { c, d? } }，每個數字 0–2；`n` 是可以不給的數字。值直接用 JS 的物件，沒有值是省略（最外層是 undefined）。 */
	type Num = number | undefined
	type Rec = Readonly<{ a: number; b?: number; in?: Inner }>
	type Inner = Readonly<{ c: number; d?: number }>
	type Inputs = Readonly<{ r: Rec; n: Num }>
	type Tree = Readonly<{ op?: string; noun?: string; follow?: readonly string[]; absent?: boolean; literal?: Readonly<{ value: string }>; record?: Readonly<Record<string, Tree>>; args?: readonly Tree[]; condition?: Tree; then?: Tree; else?: Tree }>
	class Absent extends Error {}
	/** 不用平台和 bedrock 的程式。直接用到沒有的值時丟 {@link Absent}。 */
	const evaluate = (tree: Tree, inputs: Inputs): unknown => {
		const value = (item: Tree) => { const result = evaluate(item, inputs); if (result === undefined) throw new Absent(); return result }
		const [first, second] = tree.args ?? []
		if (tree.absent) return undefined
		if (tree.literal) return Number(tree.literal.value)
		if (tree.record) return Object.fromEntries(Object.entries(tree.record).map(([key, item]) => [key, evaluate(item, inputs)] as const).filter(([, item]) => item !== undefined))
		if (tree.noun) {
			let here: unknown = inputs[tree.noun as 'r']
			for (const step of tree.follow ?? []) {
				if (here === undefined) throw new Absent()
				here = (here as Record<string, unknown>)[step]
			}
			return here
		}
		if (tree.op === 'if') return evaluate(tree.condition!, inputs) ? evaluate(tree.then!, inputs) : evaluate(tree.else!, inputs)
		if (tree.op === 'coalesce') return evaluate(first!, inputs) ?? evaluate(second!, inputs)
		if (tree.op === 'isPresent') return evaluate(first!, inputs) !== undefined
		if (tree.op === 'not') return !evaluate(first!, inputs)
		if (tree.op === 'all') return evaluate(first!, inputs) && evaluate(second!, inputs)
		if (tree.op === 'any') return evaluate(first!, inputs) || evaluate(second!, inputs)
		if (tree.op === 'eq') return canonical(value(first!)) === canonical(value(second!))
		return (value(first!) as number) < (value(second!) as number)
	}
	const canonical = (value: unknown): string => typeof value === 'object' && value !== null ? `{${Object.keys(value).sort().map(key => `${key}:${canonical((value as Record<string, unknown>)[key])}`).join()}}` : String(value)
	const numbers = [0, 1, 2]
	const options: readonly Num[] = [undefined, ...numbers]
	const inners: readonly (Inner | undefined)[] = [undefined, ...numbers.flatMap(c => options.map(d => ({ c, ...(d === undefined ? {} : { d }) })))]
	const ALL: readonly Inputs[] = numbers.flatMap(a => options.flatMap(b => inners.flatMap(inner => options.map(n => ({ r: { a, ...(b === undefined ? {} : { b }), ...(inner ? { in: inner } : {}) }, n })))))
	const written = (value: unknown): unknown => typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, written(item)])) : typeof value === 'number' ? String(value) : value
	const outcomeOf = (compute: () => unknown): unknown => { try { return compute() } catch (error) { if (error instanceof Absent) return error; throw error } }

	const seeds = Number(process.env.RECORD_CASES ?? 12)
	it(`gives the same values, missing values and conflicts as trying every input (${seeds} random models)`, async () => {
		let state = Number(process.env.RECORD_SEED ?? 5)
		const random = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 65536) % n }
		const read = (...follow: string[]): Tree => ({ noun: 'r', follow })
		const scalar = (depth: number): Tree => {
			const kind = random(depth === 0 ? 6 : 8)
			if (kind < 5) return [read('a'), read('b'), read('in', 'c'), read('in', 'd'), { noun: 'n' }][kind]!
			if (kind === 5) return int(random(3)) as Tree
			if (kind === 6) return { op: 'coalesce', args: [scalar(depth - 1), scalar(0)] }
			return { op: 'if', condition: truth(depth - 1), then: scalar(depth - 1), else: scalar(depth - 1) }
		}
		const inner = (depth: number): Tree => {
			const kind = random(depth === 0 ? 2 : 4)
			if (kind === 0) return read('in')
			if (kind === 1) return { record: { c: scalar(0), ...(random(2) ? { d: scalar(0) } : {}) } }
			return kind === 2 ? { op: 'coalesce', args: [read('in'), inner(0)] } : { op: 'if', condition: truth(depth - 1), then: inner(depth - 1), else: random(2) ? ABSENT : inner(depth - 1) }
		}
		const whole = (depth: number): Tree => {
			const kind = random(depth === 0 ? 2 : 3)
			if (kind === 0) return { noun: 'r' }
			if (kind === 1) return { record: { a: scalar(1), ...(random(2) ? { b: scalar(0) } : {}), ...(random(2) ? { in: inner(1) } : {}) } }
			return { op: 'if', condition: truth(depth - 1), then: whole(depth - 1), else: whole(depth - 1) }
		}
		const truth = (depth: number): Tree => {
			const kind = random(depth <= 0 ? 4 : 7)
			if (kind === 0) return given([read('b'), read('in'), { noun: 'n' }][random(3)]) as Tree
			if (kind === 1) return op('lt', scalar(0), scalar(0)) as Tree
			if (kind === 2) return op('eq', scalar(0), scalar(0)) as Tree
			if (kind === 3) return op('eq', { noun: 'r' }, whole(0)) as Tree
			if (kind === 4) return not(truth(depth - 1)) as Tree
			return op(kind === 5 ? 'all' : 'any', truth(depth - 1), truth(depth - 1)) as Tree
		}
		const TYPE = { type: 'record', fields: ['a', 'b', 'in'].map(key => ({ key, type: key === 'in' ? { type: 'record', optional: true, fields: [{ key: 'c', type: { type: 'integer', min: '0', max: '2' } }, { key: 'd', type: { type: 'integer', min: '0', max: '2', optional: true } }] } : { type: 'integer', min: '0', max: '2', ...(key === 'b' ? { optional: true } : {}) } })) }
		/** 必填的欄位沒有值：整筆求不出值。 */
		const complete = (value: unknown): unknown => value instanceof Absent ? value : (value as Partial<Rec>).a === undefined || ((value as Partial<Rec>).in && (value as Rec).in!.c === undefined) ? new Absent() : value
		const seen = { models: 0, conflicts: 0, absences: 0, clean: 0, values: 0, unsettled: 0 }
		for (let index = 0; index < seeds; index++) {
			const [first, second, test, condition] = [whole(2), whole(2), truth(2), truth(1)]
			const { engine } = await expressionWorkspace(cleanup)
			const effect = (alias: string, value: unknown): SemanticOperation => rule(alias, { anchors: [{ operationId: 'run', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { r: value } }] } } as unknown as JsonObject)
			const { aliases } = await write(engine, [
				noun('tmp:n', 'n', { type: 'integer', min: '0', max: '2', optional: true }),
				noun('tmp:r', 'r', TYPE),
				{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '隨機', summary: '隨機的規則。' } },
				{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'run', title: '執行', outcomes: [{ key: 'done', code: 'DONE', title: '完成', kind: 'success', changes: ['r'] }, { key: 'refused', code: 'REFUSED', title: '拒絕', kind: 'failure' }] } as unknown as JsonObject },
				rule('tmp:g', { anchors: [{ operationId: 'run', kind: 'condition', outcome: 'refused', predicate: 'gate' }], expression: { predicates: { gate: { predicate: condition } } } } as unknown as JsonObject),
				rule('tmp:x', { expression: { formulas: { built: { type: { noun: 'r' }, expression: first } }, predicates: { test: { predicate: test } } } } as unknown as JsonObject),
				effect('tmp:a', first),
				effect('tmp:b', second),
			])
			const model = JSON.stringify({ first, second, test, condition })
			const diagnostics = await validate(engine)
			expect(diagnostics.filter(item => item.code.endsWith('sampling_incomplete')), model).toEqual([])
			expect(diagnostics.filter(item => item.code === 'effect.value_check_incomplete' && item.message.includes('does not compile')), model).toEqual([])
			// 型別錯誤（例如一定沒有值的放進必填的欄位）不是這裡要看的。
			if (diagnostics.some(item => item.level === 'error' && item.code !== 'effect.conflict')) continue
			const missing = (alias: string, code: string, part = '') => diagnostics.some(item => item.code === code && item.node === aliases[alias] && item.path.includes(part))
			const inside = ALL.filter(input => outcomeOf(() => evaluate(condition, input)) === true)
			const [left, right] = [first, second].map(tree => inside.map(input => complete(outcomeOf(() => evaluate(tree, input)))))
			const built = ALL.map(input => complete(outcomeOf(() => evaluate(first, input))))
			const tests = ALL.map(input => outcomeOf(() => evaluate(test, input)))
			expect(missing('tmp:x', 'formula.value_absent', '/formulas'), `built ${model}`).toBe(built.some(value => value instanceof Absent))
			expect(missing('tmp:x', 'formula.value_absent', '/predicates'), `test ${model}`).toBe(tests.some(value => value instanceof Absent))
			const source = await indexOf(engine)
			const world = await worldFromSource(engine)
			const lifecycles = lifecycleDomainResolver(engine)
			for (const [alias, side] of [['tmp:a', left!], ['tmp:b', right!]] as const) {
				const absent = side.some(value => value instanceof Absent)
				// 前提只讓很少的輸入通過、證明也用不上時，抽樣可能一個都碰不到：照實是檢查沒有完成，不能默默不報。
				if (absent && !missing(alias, 'effect.value_absent')) {
					seen.unsettled++
					// 證明用完預算、抽樣碰過前提卻沒有遇到時也不報（D360）：結論要是「抽樣」，不能是證明了。
					const [subject] = effectValueSubjects(world, aliases[alias]!)
					if (!missing(alias, 'effect.value_check_incomplete')) expect((await checkEffectValues(world, subject!, lifecycles)).verdict.status, `${alias} ${model}`).toBe('sampled')
				}
				else expect(missing(alias, 'effect.value_absent'), `${alias} ${model}`).toBe(absent)
			}
			const differs = left!.some((value, position) => !(value instanceof Absent) && !(right![position] instanceof Absent) && canonical(value) !== canonical(right![position]))
			const incomplete = diagnostics.some(item => item.code === 'effect.conflict_check_incomplete')
			if (differs && !diagnostics.some(item => item.code === 'effect.conflict')) {
				seen.unsettled++
				const [subject] = effectConflictSubjects(world, aliases['tmp:op']!)
				if (!incomplete) expect((await checkEffectConflict(world, subject!, lifecycles)).verdict.status, `conflict ${model}`).toBe('sampled')
			}
			else expect(diagnostics.some(item => item.code === 'effect.conflict'), `conflict ${model}`).toBe(differs)
			// 不一致卻沒有找到時（很少的輸入才選得到）照實是沒有比完；其他沒有比完的只能是因為 condition 自己有輸入求不出值，或沒有一組輸入兩邊都求得出來。
			if (incomplete && !differs) expect(ALL.some(input => outcomeOf(() => evaluate(condition, input)) instanceof Absent) || left!.every((value, position) => value instanceof Absent || right![position] instanceof Absent), `incomplete ${model}`).toBe(true)
			// 試算只收讀得到的名詞。
			const used = JSON.stringify([first, test])
			for (let sample = 0; sample < 4; sample++) {
				const position = random(ALL.length)
				const input = ALL[position]!
				const { results, diagnostics: refused } = await evaluateInIndex(source, { definitions: ['built', 'test'], inputs: Object.fromEntries(([['r', written(input.r)], ['n', input.n === undefined ? null : String(input.n)]] as const).filter(([name]) => used.includes(`"noun":"${name}"`))) as JsonObject })
				expect(refused, model).toEqual([])
				for (const [result, expected] of [[results[0], built[position]], [results[1], tests[position]]] as const) {
					if (expected instanceof Absent) expect(result, model).toMatchObject({ status: 'failed', code: 'VALUE_ABSENT' })
					else expect(result, model).toMatchObject({ status: 'value', value: written(expected) })
					seen.values++
				}
			}
			seen.models++
			if (differs) seen.conflicts++
			if (left!.some(value => value instanceof Absent)) seen.absences++
			else seen.clean++
		}
		if (process.env.RECORD_CASES) process.stderr.write(`${JSON.stringify(seen)}\n`)
		expect(seen.models).toBeGreaterThan(seeds / 2)
		expect(seen.unsettled, JSON.stringify(seen)).toBeLessThan(seen.models / 5)
		for (const count of [seen.conflicts, seen.absences, seen.clean]) expect(count, JSON.stringify(seen)).toBeGreaterThan(0)
	}, 120_000)
})
