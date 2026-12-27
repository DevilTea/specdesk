import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { blocksMerge } from '../src/platform/derived-index/validate'
import { nodeDigests, pinDigests, semanticDiff } from '../src/platform/impact/semantic-diff'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches } from '../src/platform/semantic/coverage'
import { operationValue } from '../src/platform/semantic/expression-impact'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusalOf, revisionOf, stored, validate, write } from './support/expressions'
import { restore, softDelete } from './support/semantic'

// 驗收依據（D552；11 §2、§6，分級照 D472）：
// (6) `params`、`changes` 省略和寫 `[]` 存成同樣的內容，讀回來是 `[]`；既有的檔案不必改寫，手改 Git 寫了 `[]` 的也合法，digest、語意 diff、pin、操作的值都相同。
// (7) 結果的 ID 在整個 Workspace 不重複：新帶進來的重複寫入時拒絕（A 級），不管對方在同一批、已經存著、已刪除，或是別種元素。分支合併之後才重複的照樣讀得到、改得了，validate 擋 merge。
// (8) 有 `definedBy` 的名詞列在 `params` 是 B 級（`operation.param_computed`），不管有沒有別的操作回傳它。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

type Extra = Readonly<Record<string, unknown>>
type Outcome = JsonObject & { id: string; key: string }
type Content = JsonObject & { params?: string[]; outcomes: Outcome[] }
const NEW = (n: number) => `01a2b3c4-0000-7000-8000-${String(n).padStart(12, '0')}`
const noun = (key: string, extra: Extra = {}): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: key, definition: key, type: { type: 'integer' }, ...extra } }) as never
const outcome = (key: string, extra: Extra = {}) => ({ key, code: key.toUpperCase(), title: key, kind: 'success', ...extra })
const operation = (key: string, extra: Extra = {}, outcomes: readonly unknown[] = [outcome('done')]): SemanticOperation => ({ op: 'create', kind: 'operation', alias: `tmp:${key}`, data: { key, title: key, ...extra, outcomes } }) as never
const FEATURE: SemanticOperation = { op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '額度', summary: '額度。' } }
const formula = (key: string, extra: Extra = {}): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${key}Rule`, data: { parent: 'tmp:f', statement: key, expression: { formulas: { [key]: { ...extra, type: { type: 'integer' }, expression: { noun: 'used' } } } } } }) as never

async function workspace(operations: readonly SemanticOperation[]) {
	const { engine, root } = await expressionWorkspace(cleanup)
	return { engine, root, ids: (await write(engine, operations)).aliases }
}
type Space = Awaited<ReturnType<typeof workspace>>
const fileOf = (id: string) => `semantic/operations/${id}.json`
const content = async ({ engine, ids }: Space, alias: string) => await stored(engine, 'operation', ids[alias]!) as Content
async function update({ engine, ids }: Space, alias: string, data: JsonObject): Promise<void> {
	await write(engine, [{ op: 'update', id: ids[alias]!, data: data as never }], { [ids[alias]!]: await revisionOf(engine, 'operation', ids[alias]!) })
}
/** 繞過服務改掉一個操作的檔案（別的分支合併進來、手改 Git）。 */
async function rewrite({ root, ids }: Space, alias: string, change: (data: Content) => void): Promise<void> {
	const file = join(root, fileOf(ids[alias]!))
	const data = JSON.parse(await readFile(file, 'utf8')) as Content
	change(data)
	await writeFile(file, `${JSON.stringify(data, null, 2)}\n`)
	clearDerivedIndexCache()
}
const operationErrors = (list: readonly ValidationDiagnostic[]) => list.filter(item => item.level === 'error').map(item => [item.code, item.file, item.path]).sort()

describe('params and changes that are left out are empty (D552 (6))', () => {
	it('stores the same whether they are left out or written as [], and reads back []', async () => {
		const space = await workspace([operation('left'), operation('written', { params: [] }, [outcome('done', { changes: [] })])])
		const plain = (data: Content) => ({ ...data, key: '', title: '', outcomes: data.outcomes.map(item => ({ ...item, id: '' })) })
		expect(plain(await content(space, 'tmp:left'))).toEqual(plain(await content(space, 'tmp:written')))
		expect(operationErrors(await validate(space.engine))).toEqual([])
		for (const alias of ['tmp:left', 'tmp:written']) {
			const { view } = await readSemanticNodeById(space.engine, space.ids[alias]!)
			expect(view!.node.data).toMatchObject({ params: [], outcomes: [{ changes: [] }] })
			// 讀到的內容原樣寫回，檔案不變。
			const before = await readFile(join(space.root, fileOf(space.ids[alias]!)), 'utf8')
			await update(space, alias, view!.node.data as JsonObject)
			expect(await readFile(join(space.root, fileOf(space.ids[alias]!)), 'utf8')).toBe(before)
		}
	})

	it('takes [] in a file too, and it is no change', async () => {
		const space = await workspace([operation('left')])
		const id = space.ids['tmp:left']!
		const before = await indexOf(space.engine)
		await rewrite(space, 'tmp:left', (data) => { data.params = [] })
		const after = await indexOf(space.engine)
		expect(JSON.parse(await readFile(join(space.root, fileOf(id)), 'utf8'))).toHaveProperty('params', [])
		expect(operationErrors(await validate(space.engine))).toEqual([])
		expect(semanticDiff(before, after, PRODUCT_IMPACT_POLICY).nodes).toEqual([])
		expect(nodeDigests(after, PRODUCT_IMPACT_POLICY).get(id)).toEqual(nodeDigests(before, PRODUCT_IMPACT_POLICY).get(id))
		expect(pinDigests(after, PRODUCT_IMPACT_POLICY).get(id)).toBe(pinDigests(before, PRODUCT_IMPACT_POLICY).get(id))
		expect(operationValue(after, id)).toBe(operationValue(before, id))
	})

	it('removes the last param with [] or by leaving it out, and still refuses an empty returns', async () => {
		const space = await workspace([noun('used'), operation('one', { params: ['used'] }), operation('two', { params: ['used'] })])
		const first = await content(space, 'tmp:one')
		await update(space, 'tmp:one', { ...first, params: [] })
		const second = await content(space, 'tmp:two')
		delete second.params
		await update(space, 'tmp:two', second)
		for (const alias of ['tmp:one', 'tmp:two']) expect(await content(space, alias)).not.toHaveProperty('params')
		expect((await refusalOf(write(space.engine, [operation('three', {}, [outcome('done', { returns: [] })])]))).map(item => item.code)).toEqual(['semantic.required'])
	})
})

describe('an outcome ID is unique in the Workspace (D552 (7))', () => {
	const refused = async (space: Space, operations: readonly SemanticOperation[], revisions: Readonly<Record<string, string>> = {}) => (await refusalOf(write(space.engine, operations, revisions))).map(item => [item.code, item.path] as const)
	const DUPLICATE = 'semantic.element_id_duplicate'

	it('refuses two new operations of one batch that carry the same ID', async () => {
		const space = await workspace([FEATURE])
		const twin = (key: string) => operation(key, {}, [outcome('other'), outcome('done', { id: NEW(1) })])
		expect(await refused(space, [twin('one'), twin('two')])).toEqual([[DUPLICATE, '/operations/0/data/outcomes/1/id'], [DUPLICATE, '/operations/1/data/outcomes/1/id']])
	})

	it('refuses a copy that keeps the IDs, also of a deleted operation, and takes one without them', async () => {
		const space = await workspace([operation('one', {}, [outcome('a'), outcome('b')])])
		const { id } = (await content(space, 'tmp:one')).outcomes[1]!
		const copy = (key: string, extra: Extra) => operation(key, {}, [outcome('a'), outcome('b', extra)])
		const messages = (await refusalOf(write(space.engine, [copy('two', { id })]))).map(item => item.message)
		expect(messages).toEqual([expect.stringContaining(`the outcome b of the operation ${space.ids['tmp:one']}`)])
		expect(messages[0]).toContain('Leave the id out to get a new one')
		await softDelete(space.engine, 'operation', space.ids['tmp:one']!)
		expect(await refused(space, [copy('two', { id })])).toEqual([[DUPLICATE, '/operations/0/data/outcomes/1/id']])
		await write(space.engine, [copy('two', {})])
		// 所以復原之後不會重複。
		await restore(space.engine, 'operation', space.ids['tmp:one']!)
		expect(operationErrors(await validate(space.engine))).toEqual([])
	})

	it('refuses a copy in the batch that deletes or restores the original', async () => {
		const space = await workspace([operation('one')])
		const id = space.ids['tmp:one']!
		const copy = operation('two', {}, [outcome('done', { id: (await content(space, 'tmp:one')).outcomes[0]!.id })])
		expect(await refused(space, [{ op: 'delete', id }, copy], { [id]: await revisionOf(space.engine, 'operation', id) })).toEqual([[DUPLICATE, '/operations/1/data/outcomes/0/id']])
		await softDelete(space.engine, 'operation', id)
		expect(await refused(space, [{ op: 'restore', id }, copy], { [id]: await revisionOf(space.engine, 'operation', id) })).toEqual([[DUPLICATE, '/operations/1/data/outcomes/0/id']])
	})

	it('refuses an ID that an update brings in, keeps its own, and judges the batch by its result', async () => {
		const space = await workspace([operation('one', {}, [outcome('a'), outcome('b')]), operation('two')])
		const [one, two] = [await content(space, 'tmp:one'), await content(space, 'tmp:two')]
		const [a, b] = one.outcomes as [Outcome, Outcome]
		const ids = [space.ids['tmp:one']!, space.ids['tmp:two']!] as const
		const revisions = { [ids[0]]: await revisionOf(space.engine, 'operation', ids[0]), [ids[1]]: await revisionOf(space.engine, 'operation', ids[1]) }
		const change = (at: 0 | 1, data: Content, outcomes: readonly JsonObject[]): SemanticOperation => ({ op: 'update', id: ids[at], data: { ...data, outcomes } as never })
		expect(await refused(space, [change(1, two, [...two.outcomes, b])], revisions)).toEqual([[DUPLICATE, '/operations/0/data/outcomes/1/id']])
		expect(await refused(space, [change(0, one, [b, a]), change(1, two, [...two.outcomes, b])], revisions)).toEqual([[DUPLICATE, '/operations/1/data/outcomes/1/id']])
		// 同一批裡從一個操作搬到另一個：寫完只有一個。
		await write(space.engine, [change(0, one, [a]), change(1, two, [...two.outcomes, b])], revisions)
		expect(operationErrors(await validate(space.engine))).toEqual([])
	})

	it('is not the ID of another element or resource either, in both directions', async () => {
		const space = await workspace([FEATURE, noun('used'), noun('level', { type: { type: 'enum', values: ['LOW'] } }), formula('total'), operation('one')])
		const enumValue = ((await stored(space.engine, 'noun', space.ids['tmp:level']!)).type as { values: { id: string }[] }).values[0]!.id
		const formulaId = Object.keys(((await stored(space.engine, 'rule', space.ids['tmp:totalRule']!)).expression as { formulas: JsonObject }).formulas)[0]!
		for (const id of [enumValue, formulaId, space.ids['tmp:used']!]) expect(await refused(space, [operation('two', {}, [outcome('done', { id })])]), id).toEqual([[DUPLICATE, '/operations/0/data/outcomes/0/id']])
		const own = (await content(space, 'tmp:one')).outcomes[0]!.id
		expect(await refused(space, [{ ...FEATURE }, formula('other', { id: own })])).toEqual([[expect.any(String), '/operations/1/data/expression/formulas/other/id']])
		// 同一批新建的公式也比。
		expect((await refused(space, [{ ...FEATURE }, formula('other', { id: NEW(2) }), operation('two', {}, [outcome('done', { id: NEW(2) })])])).map(([code]) => code)).toEqual([DUPLICATE, DUPLICATE])
	})

	it('still reads and repairs operations that share an ID after a branch merge; validate blocks the merge until then', async () => {
		const space = await workspace([operation('one'), operation('two')])
		const shared = (await content(space, 'tmp:one')).outcomes[0]!.id
		await rewrite(space, 'tmp:two', (data) => { data.outcomes[0]!.id = shared })
		const both = ['tmp:one', 'tmp:two'].map(alias => [DUPLICATE, fileOf(space.ids[alias]!), '/outcomes/0']).sort()
		expect(blocksMerge(await validate(space.engine)).map(item => [item.code, item.file, item.path]).sort()).toEqual(both)
		for (const alias of ['tmp:one', 'tmp:two']) expect((await readSemanticNodeById(space.engine, space.ids[alias]!)).view!.node.data).toMatchObject({ outcomes: [{ id: shared }] })
		// 原本就有的重複不擋別的修改；軟刪除、復原也可以，兩邊照樣報。
		await update(space, 'tmp:two', { ...await content(space, 'tmp:two'), title: '改過的名稱' })
		await softDelete(space.engine, 'operation', space.ids['tmp:two']!)
		expect(operationErrors(await validate(space.engine))).toEqual(both)
		await restore(space.engine, 'operation', space.ids['tmp:two']!)
		expect(operationErrors(await validate(space.engine))).toEqual(both)
		// 換掉一邊就好了。
		const two = await content(space, 'tmp:two')
		await update(space, 'tmp:two', { ...two, outcomes: [{ ...two.outcomes[0]!, id: NEW(3) }] })
		expect(operationErrors(await validate(space.engine))).toEqual([])
	})
})

describe('a noun computed by its definition is not a param (D552 (8))', () => {
	const BASE: readonly SemanticOperation[] = [FEATURE, noun('used'), noun('shown', { definedBy: { formula: 'total' } }), formula('total')]
	const computed = (list: readonly ValidationDiagnostic[]) => list.filter(item => item.code.startsWith('operation.param_computed')).map(item => [item.level, item.code, item.node, item.path, item.target])

	it('is stored and blocks the merge (B), in every operation that lists it, and in changes it is fine', async () => {
		const { engine, ids } = await workspace([...BASE, operation('one', { params: ['used', 'shown'] }), operation('two', { params: ['shown'] }), operation('three', { params: ['used'] }, [outcome('done', { changes: ['shown'] })])])
		const found = await validate(engine)
		expect(computed(found).sort()).toEqual([
			['error', 'operation.param_computed', ids['tmp:one'], '/params/1', ids['tmp:shown']],
			['error', 'operation.param_computed', ids['tmp:two'], '/params/0', ids['tmp:shown']],
		].sort())
		expect(computed(blocksMerge(found))).toHaveLength(2)
		expect(found.find(item => item.node === ids['tmp:two'] && item.code === 'operation.param_computed')!.message).toContain('The param shown is computed by its definedBy: the definition decides its value, not the caller')
		clearFocusedCache()
		const file = fileOf(ids['tmp:two']!)
		expect(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))).toEqual(found.filter(item => item.file === file))
	})

	it('is reported when the noun gets its definition later', async () => {
		const { engine, ids } = await workspace([FEATURE, noun('used'), noun('shown'), formula('total'), operation('one', { params: ['shown'] })])
		expect(computed(await validate(engine))).toEqual([])
		const id = ids['tmp:shown']!
		await write(engine, [{ op: 'update', id, data: { ...await stored(engine, 'noun', id), definedBy: { formula: 'total' } } as never }], { [id]: await revisionOf(engine, 'noun', id) })
		expect(computed(await validate(engine))).toEqual([['error', 'operation.param_computed', ids['tmp:one'], '/params/0', id]])
	})

	it('is reported once per place when another operation returns it', async () => {
		const { engine, ids } = await workspace([...BASE, operation('takes', { params: ['shown'] }), operation('gives', {}, [outcome('done', { returns: ['shown'] })])])
		expect(computed(await validate(engine)).map(item => [item[1], item[2]]).sort()).toEqual([['operation.param_computed_returned_noun', ids['tmp:gives']], ['operation.param_computed_returned_noun', ids['tmp:takes']]].sort())
	})

	it('does not count a deleted operation, nor a deleted noun, which only warns', async () => {
		const { engine, ids } = await workspace([...BASE, operation('one', { params: ['shown'] })])
		await softDelete(engine, 'operation', ids['tmp:one']!)
		expect(computed(await validate(engine))).toEqual([])
		await restore(engine, 'operation', ids['tmp:one']!)
		expect(computed(await validate(engine))).toHaveLength(1)
		await softDelete(engine, 'noun', ids['tmp:shown']!)
		const found = (await validate(engine)).filter(item => item.node === ids['tmp:one'] && item.path === '/params/0')
		expect(found.map(item => item.level)).toEqual(['warning'])
	})
})
