import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { ResourceRevision } from '../src/application/dto/revisions'
import { createUuidV7Generator } from '../src/domain/uuid-v7'
import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { categoryOfResource } from '../src/platform/change-sets/categories'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { buildDerivedIndex, clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { blocksMerge, validateDerivedIndex } from '../src/platform/derived-index/validate'
import { applySemanticBatch, SemanticBatchError, type SemanticOperation } from '../src/platform/semantic/batch'
import { buildNameTable, clearNameCache, nameMatch, resolveIn, resolveName } from '../src/platform/semantic/names'
import { createSemanticNode, deleteSemanticNode, readSemanticNode, updateSemanticNode } from '../src/platform/semantic/nodes'
import { readSemanticNodeById, readSemanticNodeByKey, searchSemanticNodes, semanticOutline, SemanticReadError } from '../src/platform/semantic/reads'
import { SemanticValidationError } from '../src/platform/semantic/schema'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { makeStorageProject } from './support/storage-project'

// 驗收依據（F-02，docs/plan/phase-1.md）：
// (1) 名詞一個檔案，分類 `semantic`；欄位是 `key`、`title`、`definition`（D321、D340）。
// (2) `key` 是 camelCase，比對不分大小寫；新加的重複寫入時拒絕；兩個變更集各加同名，validate 報 error 擋 merge（D324、D341，比照 D255）。
// (3) 已刪除的名詞不佔名稱，復原時撞名拒絕；MCP 用名稱解析時只看沒刪除的名詞（D341）。
// (5) 批次寫入、讀取、大綱、搜尋支援名詞（24 §1 的推得）。
// (6) 名詞的 `type` 寫了拒絕（留給 W-03d）；W-03d 之後改成接受，驗收在 semantic-expressions.test.ts。
// (4) 在 coverage.test.ts；(7) 在 impact.test.ts；兩個變更集經過同步和 merge 的部分、MCP 的工具在 platform-projects-semantic.test.ts、
// mcp-tools.test.ts。
// 其他行為照 RFC：
// - 11 §2「名詞」：`key` 是小寫開頭的 camelCase；`title` 一行；`definition` 是片段陣列、必填；不分組（沒有 `parent`）；資料夾
//   `semantic/nouns/`〔推得：D243、D321〕。
// - 21 §2〔推得：D324〕：片段是只有一個欄位的物件，寫入時相鄰的文字片段合併、空字串的拿掉，至少一段不是空白；F-02 只接受文字片段。
// - 11 §2「名詞、公式和 Predicate」〔推得：D255、D324〕：「新加的重複」指新建或改了 `key` 的定義和另一個沒刪除的定義同名；已經存在的
//   重複不擋其他寫入，也不擋只改其他欄位的寫入；看的是整批寫入之後的狀態（20 §7）。
// 不變量和濫用情境（F-01 review 的教訓：工具不默默解掉衝突）見 PR 說明；這裡每一條都有一個測試。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
})

async function setup() {
	const project = await makeStorageProject(cleanup)
	const engine = project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
	return { engine, root: join(project.repo, '.specdesk') }
}

const newId = createUuidV7Generator()

const noun = (key: string, extra: Record<string, unknown> = {}) => ({ key, title: `${key} 的名稱`, definition: [{ text: `${key} 的定義。` }], ...extra })
const nounFile = (id: string) => `semantic/nouns/${id}.json`

/** 寫入被拒絕時的診斷（單一寫入的 SemanticValidationError、批次寫入的 SemanticBatchError）。 */
async function refusal(promise: Promise<unknown>): Promise<readonly (readonly [string, string])[]> {
	try {
		await promise
	}
	catch (error) {
		if (error instanceof SemanticValidationError || error instanceof SemanticBatchError) return error.diagnostics.map(item => [item.code, item.path] as const)
		throw error
	}
	throw new Error('expected a refusal')
}

/** 繞過服務寫一個名詞檔（模擬同步或 merge 帶進來的內容）。 */
async function writeRaw(root: string, id: string, value: JsonObject): Promise<void> {
	await mkdir(join(root, 'semantic', 'nouns'), { recursive: true })
	await writeFile(join(root, nounFile(id)), resourceJsonBytes({ id, ...value }))
}

async function validate(engine: FileNativePersistence): Promise<readonly ValidationDiagnostic[]> {
	return engine.withReadLock(async () => validateDerivedIndex(await buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX)))
}

const duplicates = (list: readonly ValidationDiagnostic[]) => list.filter(item => item.code === 'validation.name_duplicate').map(item => [item.level, item.file, item.path, item.node])

async function revisionOf(engine: FileNativePersistence, id: string): Promise<ResourceRevision> {
	return (await readSemanticNode(engine, 'noun', id))!.revision
}

async function restoreNoun(engine: FileNativePersistence, id: string) {
	return engine.collection('noun').restore({ id, expectedRevision: await revisionOf(engine, id) })
}

async function deleteNoun(engine: FileNativePersistence, id: string): Promise<void> {
	expect((await deleteSemanticNode(engine, 'noun', { id, expectedRevision: await revisionOf(engine, id) })).ok).toBe(true)
}

describe('a noun is its own file (F-02 acceptance 1; 11 §2, 20 §2, D321, D340)', () => {
	it('stores one noun per file in semantic/nouns with key, title and definition, in the semantic category', async () => {
		const { engine, root } = await setup()
		const created = await createSemanticNode(engine, 'noun', { key: 'coupon', title: '折價券金額', definition: [{ text: '顧客結帳時使用的' }, { text: '' }, { text: '折價券面額。' }] })
		// 相鄰的文字片段合併、空字串的拿掉（21 §2〔推得：D324〕）。
		const stored = JSON.parse(await readFile(join(root, nounFile(created.id)), 'utf8')) as JsonObject
		expect(stored).toEqual({ id: created.id, key: 'coupon', title: '折價券金額', definition: [{ text: '顧客結帳時使用的折價券面額。' }] })
		expect(categoryOfResource('noun')).toBe('semantic')
		expect(await readSemanticNode(engine, 'noun', created.id)).toMatchObject({ kind: 'noun', deleted: false, diagnostics: [] })
		// 每個名詞自己一個檔案：改一個不動另一個。
		const other = await createSemanticNode(engine, 'noun', noun('refundAmount'))
		const before = await readFile(join(root, nounFile(other.id)), 'utf8')
		expect((await updateSemanticNode(engine, 'noun', { id: created.id, expectedRevision: created.revision, data: { ...noun('coupon'), title: '折價券' } })).ok).toBe(true)
		expect(await readFile(join(root, nounFile(other.id)), 'utf8')).toBe(before)
		// 沒有違反格式的內容，validate 沒有診斷。
		expect(await validate(engine)).toEqual([])
	})

	it('refuses content that is not a noun: missing or extra fields, a multi-line title, an empty definition, malformed fragments', async () => {
		const { engine } = await setup()
		const cases: readonly (readonly [string, Record<string, unknown>, readonly (readonly [string, string])[]])[] = [
			['missing fields', {}, [['semantic.required', '/key'], ['semantic.required', '/title'], ['semantic.required', '/definition']]],
			['a parent (nouns are not grouped, 11 §2)', noun('coupon', { parent: newId() }), [['semantic.unknown_field', '/parent']]],
			['a Rule field', noun('coupon', { statement: '不是 Rule' }), [['semantic.unknown_field', '/statement']]],
			['a multi-line title', noun('coupon', { title: '折價券\n金額' }), [['semantic.invalid_value', '/title']]],
			['a definition that is a string', noun('coupon', { definition: '折價券' }), [['semantic.invalid_value', '/definition']]],
			['an empty definition', noun('coupon', { definition: [] }), [['semantic.required', '/definition']]],
			['a definition of spaces', noun('coupon', { definition: [{ text: '  ' }, { text: '' }] }), [['semantic.required', '/definition']]],
			['a fragment with two fields', noun('coupon', { definition: [{ text: 'a', extra: 1 }] }), [['semantic.invalid_value', '/definition/0']]],
			['a reference that is not an internal ID', noun('coupon', { definition: [{ text: '不超過' }, { ref: 'limit' }] }), [['semantic.invalid_id', '/definition/1/ref']]],
		]
		for (const [label, data, expected] of cases) expect(await refusal(createSemanticNode(engine, 'noun', data as never)), label).toEqual(expected)
		expect(await engine.collection('noun').ids()).toEqual([])
	})

	it('takes a camelCase key starting with a lowercase letter, ASCII letters and digits only (D340)', async () => {
		const { engine } = await setup()
		for (const key of ['a', 'orderId', 'skuID', 'item2', 'x'.repeat(64)])
			expect((await createSemanticNode(engine, 'noun', noun(key))).data.key, key).toBe(key)
		// 全形字母、Kelvin 符號（小寫是 ASCII 的 k）這類看起來像 ASCII 的字元都不接受，名稱空間的大小寫比對因此不會被繞過（D341）。
		for (const key of ['OrderId', 'order_id', 'order-id', '1st', '', 'ｏrderId', 'orKey', 'ordér', 'x'.repeat(65), 42])
			expect(await refusal(createSemanticNode(engine, 'noun', noun(key as string))), String(key)).toEqual([['semantic.invalid_key', '/key']])
	})
})

describe('names are unique in the Workspace ignoring case (F-02 acceptance 2; D324, D341)', () => {
	it('refuses a new noun whose key another live noun uses, ignoring ASCII case', async () => {
		const { engine } = await setup()
		const first = await createSemanticNode(engine, 'noun', noun('orderId'))
		for (const key of ['orderId', 'orderID', 'orderid'])
			expect(await refusal(createSemanticNode(engine, 'noun', noun(key))), key).toEqual([['semantic.name_duplicate', '/key']])
		expect(await engine.collection('noun').ids()).toEqual([first.id])
		expect(nameMatch('orderID')).toBe('orderid')
	})

	it('refuses renaming a noun into a used name, and allows keeping its own name or changing only its letter case', async () => {
		const { engine } = await setup()
		const a = await createSemanticNode(engine, 'noun', noun('orderId'))
		const b = await createSemanticNode(engine, 'noun', noun('couponCode'))
		expect(await refusal(updateSemanticNode(engine, 'noun', { id: b.id, expectedRevision: b.revision, data: noun('orderID') }))).toEqual([['semantic.name_duplicate', '/key']])
		// 自己的名稱照舊、只改大小寫都不是新加的名稱。
		const kept = await updateSemanticNode(engine, 'noun', { id: a.id, expectedRevision: a.revision, data: { ...noun('orderId'), title: '新的標題' } })
		if (!kept.ok) throw new Error('expected the write to succeed')
		const recased = await updateSemanticNode(engine, 'noun', { id: a.id, expectedRevision: kept.revision, data: noun('orderID') })
		expect(recased.ok && recased.data.key).toBe('orderID')
	})

	it('checks the state after the whole batch: two new keys that differ in case refuse the batch, and nothing is written', async () => {
		const { engine } = await setup()
		const refused = await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'noun', data: noun('orderId') }, { op: 'create', kind: 'noun', data: noun('orderID') }] }))
		expect(refused.map(item => item[0])).toEqual(['semantic.name_duplicate'])
		expect(refused[0]![1]).toMatch(/^\/operations\/[01]\/data\/key$/u)
		expect(await engine.collection('noun').ids()).toEqual([])
	})

	it('lets one batch free a name and reuse it: delete or rename the old noun and create the new one together', async () => {
		const { engine } = await setup()
		const a = await createSemanticNode(engine, 'noun', noun('orderId'))
		const b = await createSemanticNode(engine, 'noun', noun('couponCode'))
		// 刪掉 A、新建同名的 C（一邊刪除一邊新增同名）。
		const freed = await applySemanticBatch(engine, { operations: [{ op: 'delete', id: a.id }, { op: 'create', kind: 'noun', alias: 'tmp:c', data: noun('orderId') }], expectedRevisions: { [a.id]: a.revision } })
		// B 改名、D 用 B 原本的名稱，順序反過來也一樣（看的是整批之後的狀態）。
		await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'noun', data: noun('couponCode') }, { op: 'update', id: b.id, data: noun('voucherCode') }], expectedRevisions: { [b.id]: b.revision } })
		const live = (await engine.collection('noun').list()).map(item => item.data.key).sort()
		expect(live).toEqual(['couponCode', 'orderId', 'voucherCode'])
		expect(freed.aliases['tmp:c']).toBeDefined()
		expect(duplicates(await validate(engine))).toEqual([])
	})

	it('does not let a duplicate already in the change set block other writes, but refuses adding to it; validate reports each one and blocks the merge', async () => {
		const { engine, root } = await setup()
		// 同步帶進來的重複（兩個變更集各自新增，先後 merge）：繞過服務寫兩個只差大小寫的名詞。
		const [x, y] = [newId(), newId()]
		await writeRaw(root, x, noun('orderId'))
		await writeRaw(root, y, noun('orderID'))
		const found = duplicates(await validate(engine))
		expect(found).toEqual([['error', nounFile(x), '/key', x], ['error', nounFile(y), '/key', y]])
		expect(blocksMerge(await validate(engine)).map(item => item.code)).toEqual(['validation.name_duplicate', 'validation.name_duplicate'])
		// 只改其他欄位、只改大小寫、建立無關的名詞都照常寫入（比照 D255）。
		const edited = await updateSemanticNode(engine, 'noun', { id: x, expectedRevision: await revisionOf(engine, x), data: { ...noun('orderId'), title: '改標題' } })
		expect(edited.ok).toBe(true)
		expect((await updateSemanticNode(engine, 'noun', { id: y, expectedRevision: await revisionOf(engine, y), data: noun('orderid') })).ok).toBe(true)
		await createSemanticNode(engine, 'noun', noun('couponCode'))
		// 再加一個同名的照樣拒絕。
		expect(await refusal(createSemanticNode(engine, 'noun', noun('orderId')))).toEqual([['semantic.name_duplicate', '/key']])
		// 寫入回應的驗證（只看寫到的資源）和整個 Workspace 的驗證一致。
		const full = await validate(engine)
		clearFocusedCache()
		const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [nounFile(x)]))
		expect(focused).toEqual(full.filter(item => item.file === nounFile(x)))
		expect(duplicates(focused)).toEqual([['error', nounFile(x), '/key', x]])
		// 人改名解決重複之後 validate 沒有錯誤。
		expect((await updateSemanticNode(engine, 'noun', { id: y, expectedRevision: await revisionOf(engine, y), data: noun('orderNumber') })).ok).toBe(true)
		expect(blocksMerge(await validate(engine))).toEqual([])
	})

	it('keeps Lifecycle element keys and Feature titles out of the namespace (11 §2〔推得：D323、D324〕)', async () => {
		const { engine } = await setup()
		await createSemanticNode(engine, 'feature', { title: 'orderId', summary: 'Feature 的 title 不是名稱' })
		await createSemanticNode(engine, 'noun', noun('orderId'))
		expect(duplicates(await validate(engine))).toEqual([])
	})
})

describe('deleted nouns hold no name (F-02 acceptance 3; D341)', () => {
	it('lets a new noun take the name of a deleted one, and validate ignores the deleted one', async () => {
		const { engine } = await setup()
		const old = await createSemanticNode(engine, 'noun', noun('orderId'))
		await deleteNoun(engine, old.id)
		const fresh = await createSemanticNode(engine, 'noun', noun('orderID'))
		expect(fresh.data.key).toBe('orderID')
		expect(duplicates(await validate(engine))).toEqual([])
	})

	it('refuses to restore a noun whose name a live noun uses, alone or in a batch, and restores it once that noun is renamed', async () => {
		const { engine } = await setup()
		const old = await createSemanticNode(engine, 'noun', noun('orderId'))
		await deleteNoun(engine, old.id)
		const fresh = await createSemanticNode(engine, 'noun', noun('orderID'))
		expect(await refusal(restoreNoun(engine, old.id))).toEqual([['semantic.name_duplicate', '']])
		const batch = await refusal(applySemanticBatch(engine, { operations: [{ op: 'restore', id: old.id }], expectedRevisions: { [old.id]: await revisionOf(engine, old.id) } }))
		expect(batch).toEqual([['semantic.name_duplicate', '/operations/0']])
		expect((await readSemanticNode(engine, 'noun', old.id))!.deleted).toBe(true)
		// 訊息說要先把沒刪除的那個改名（已刪除的要先復原才能改，D58）。
		const message = await applySemanticBatch(engine, { operations: [{ op: 'restore', id: old.id }], expectedRevisions: { [old.id]: await revisionOf(engine, old.id) } }).catch((error: SemanticBatchError) => error.diagnostics[0]!.message)
		expect(message).toContain(fresh.id)
		// 同一批先把沒刪除的改名再復原。
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: fresh.id, data: noun('orderNumber') }, { op: 'restore', id: old.id }], expectedRevisions: { [fresh.id]: await revisionOf(engine, fresh.id), [old.id]: await revisionOf(engine, old.id) } })
		expect((await readSemanticNode(engine, 'noun', old.id))!.deleted).toBe(false)
		expect(duplicates(await validate(engine))).toEqual([])
	})

	it('refuses to restore two deleted nouns of the same name in one batch', async () => {
		const { engine, root } = await setup()
		const [x, y] = [newId(), newId()]
		await writeRaw(root, x, { ...noun('orderId'), deleted: true })
		await writeRaw(root, y, { ...noun('orderID'), deleted: true })
		expect(duplicates(await validate(engine))).toEqual([])
		const refused = await refusal(applySemanticBatch(engine, { operations: [{ op: 'restore', id: x }, { op: 'restore', id: y }], expectedRevisions: { [x]: await revisionOf(engine, x), [y]: await revisionOf(engine, y) } }))
		expect(refused.map(item => item[0])).toEqual(['semantic.name_duplicate'])
		expect((await engine.collection('noun').list()).length).toBe(0)
		// 一個一個復原：第一個成功，第二個撞名。
		expect((await restoreNoun(engine, x)).ok).toBe(true)
		expect(await refusal(restoreNoun(engine, y))).toEqual([['semantic.name_duplicate', '']])
	})

	it('resolves a name to the live noun only, ignoring case; a deleted noun is a hint, never a match, and two live ones are never chosen between', async () => {
		const { engine, root } = await setup()
		const old = await createSemanticNode(engine, 'noun', noun('orderId'))
		await deleteNoun(engine, old.id)
		// 只有已刪除的名詞用這個名稱：找不到，訊息帶它的 ID。
		const missing = await readSemanticNodeByKey(engine, 'orderId').catch((error: unknown) => error)
		expect(missing).toBeInstanceOf(SemanticReadError)
		expect(missing).toMatchObject({ code: 'semantic.node_not_found', message: expect.stringContaining(old.id) })
		expect(await resolveName(engine, 'ORDERID')).toEqual({ status: 'missing', deleted: [{ kind: 'noun', id: old.id, key: 'orderId' }] })
		// 沒刪除的同名名詞：解析到它（不分大小寫），不是已刪除的那個。
		const live = await createSemanticNode(engine, 'noun', noun('orderID'))
		for (const key of ['orderID', 'orderId', 'ORDERID'])
			expect((await readSemanticNodeByKey(engine, key)).view.node, key).toMatchObject({ kind: 'noun', id: live.id, deleted: false })
		// 同步帶進來的重複：不替呼叫端挑一個。
		const twin = newId()
		await writeRaw(root, twin, noun('orderid'))
		const ambiguous = await readSemanticNodeByKey(engine, 'orderId').catch((error: unknown) => error)
		expect(ambiguous).toMatchObject({ code: 'semantic.name_ambiguous', message: expect.stringContaining(twin) })
		expect((ambiguous as Error).message).toContain(live.id)
		expect((ambiguous as Error).message).not.toContain(old.id)
	})
})

describe('a noun type is written since W-03d (F-02 acceptance 6 is replaced by W-03d acceptance 1; semantic.noun_type_not_supported is gone)', () => {
	it('takes type on create, update and in a batch, and validate accepts a file that has one', async () => {
		const { engine, root } = await setup()
		const typed = noun('paymentMethod', { type: { type: 'enum', values: [{ id: newId(), value: 'card' }, { id: newId(), value: 'cashOnDelivery' }] } })
		const created = await createSemanticNode(engine, 'noun', typed as never)
		expect(created.data).toMatchObject({ type: { type: 'enum' } })
		const plain = await createSemanticNode(engine, 'noun', noun('shippingMethod'))
		expect((await updateSemanticNode(engine, 'noun', { id: plain.id, expectedRevision: plain.revision, data: { ...typed, key: 'shippingMethod' } as never })).ok).toBe(true)
		await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'noun', data: { ...noun('other'), type: { type: 'enum', values: ['card', 'cashOnDelivery'] } } }] })
		const bypass = newId()
		await writeRaw(root, bypass, { ...typed, key: 'deliveryMethod' })
		expect((await validate(engine)).filter(item => item.code.startsWith('semantic.noun_type'))).toEqual([])
	})
})

describe('the batch write and the reads take nouns (F-02 acceptance 5; 24 §1)', () => {
	it('creates, relates, updates, deletes and restores a noun in batches, with its own revision', async () => {
		const { engine } = await setup()
		const topic = await engine.collection('topic').create({ title: '訂單', status: 'active' })
		const created = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'noun', alias: 'tmp:n', data: noun('orderId') }, { op: 'relate', id: 'tmp:n', relation: 'derivedFrom', add: [topic.id] }] })
		const id = created.aliases['tmp:n']!
		expect(created.operations.map(item => [item.op, item.kind])).toEqual([['create', 'noun'], ['relate', 'noun']])
		expect((await readSemanticNode(engine, 'noun', id))!.data).toMatchObject({ key: 'orderId', derivedFrom: [topic.id] })
		// 名詞只有 derivedFrom 這一種關係，沒有位置。
		expect(await refusal(applySemanticBatch(engine, { operations: [{ op: 'relate', id, relation: 'demonstrates', add: [newId()] }] }))).toEqual([['semantic.invalid_relation', '/operations/0/relation']])
		expect(await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'noun', place: { last: true }, data: noun('other') } as SemanticOperation] }))).toEqual([['semantic.invalid_value', '/operations/0/place']])
		expect(await refusal(applySemanticBatch(engine, { operations: [{ op: 'move', id, place: { first: true } }], expectedRevisions: { [id]: await revisionOf(engine, id) } }))).toEqual([['semantic.invalid_move', '/operations/0/id']])
		// 改寫要帶自己的 revision。
		expect(await refusal(applySemanticBatch(engine, { operations: [{ op: 'update', id, data: noun('orderNumber') }] }))).toEqual([['semantic.expected_revision_required', '/expectedRevisions']])
		await applySemanticBatch(engine, { operations: [{ op: 'update', id, data: noun('orderNumber') }], expectedRevisions: { [id]: await revisionOf(engine, id) } })
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id }], expectedRevisions: { [id]: await revisionOf(engine, id) } })
		expect((await readSemanticNode(engine, 'noun', id))!.deleted).toBe(true)
		await applySemanticBatch(engine, { operations: [{ op: 'restore', id }], expectedRevisions: { [id]: await revisionOf(engine, id) } })
		expect((await readSemanticNode(engine, 'noun', id))!.data).toMatchObject({ key: 'orderNumber' })
	})

	it('reads a noun by ID, lists nouns in the outline with their keys, and searches their keys, titles and definitions', async () => {
		const { engine } = await setup()
		const coupon = await createSemanticNode(engine, 'noun', { key: 'coupon', title: '折價券金額', definition: [{ text: '顧客結帳時使用的折價券面額，以新台幣元計。' }] })
		const refund = await createSemanticNode(engine, 'noun', { key: 'refundAmount', title: '退款金額', definition: [{ text: '退回給顧客的金額。' }], notes: '和付款一起看' })
		const gone = await createSemanticNode(engine, 'noun', noun('legacyCode'))
		await deleteNoun(engine, gone.id)
		const feature = await createSemanticNode(engine, 'feature', { title: '結帳', summary: '付款' })

		const view = (await readSemanticNodeById(engine, coupon.id)).view!
		expect(view).toMatchObject({ node: { kind: 'noun', id: coupon.id, deleted: false, data: { key: 'coupon' } }, resource: { kind: 'noun', id: coupon.id, revision: coupon.revision, title: '折價券金額' }, diagnostics: [] })

		const outline = await semanticOutline(engine)
		expect(outline.entries.map(entry => [entry.kind, entry.id])).toEqual([['feature', feature.id], ...[coupon, refund].map(item => ['noun', item.id] as const).sort((a, b) => a[1] < b[1] ? -1 : 1)])
		expect(outline.entries.find(entry => entry.id === refund.id)).toEqual({ kind: 'noun', id: refund.id, revision: refund.revision, title: '退款金額', key: 'refundAmount' })
		expect((await semanticOutline(engine, { kinds: ['noun'], includeDeleted: true })).entries.map(entry => [entry.id, entry.deleted === true])).toEqual([coupon.id, refund.id, gone.id].sort().map(id => [id, id === gone.id]))

		const search = async (query: string) => (await searchSemanticNodes(engine, { query })).matches.map(match => [match.kind, match.id, match.label, match.fields])
		expect(await search('REFUNDamount')).toEqual([['noun', refund.id, '退款金額', ['/key']]])
		expect(await search('折價券')).toEqual([['noun', coupon.id, '折價券金額', ['/title', '/definition']]])
		expect(await search('新台幣')).toEqual([['noun', coupon.id, '折價券金額', ['/definition']]])
		expect(await search('一起看')).toEqual([['noun', refund.id, '退款金額', ['/notes']]])
		// 已刪除的名詞不在搜尋結果裡（D58）。
		expect(await search('legacyCode')).toEqual([])
		expect((await searchSemanticNodes(engine, { query: '金額', kinds: ['feature'] })).matches).toEqual([])
	})
})

// PR #124 review：名稱表依內容戳記快取，而且和衍生索引一樣用「實際上已刪除」（上層已軟刪除的定義不佔名稱）。F-02 只有名詞、名詞沒有
// 上層，所以上層的部分用帶上層的定義（W-03d 的 Rule 的形狀）測。
describe('the name table (PR #124 review; D341, 11 §2〔推得：D58、D321〕)', () => {
	it('rereads a noun file whose content changed, even with the same size, and reuses the rest', async () => {
		const { engine, root } = await setup()
		const created = await createSemanticNode(engine, 'noun', noun('abcd'))
		const table = async () => engine.withReadLock(async () => buildNameTable(engine.lookupUnlocked()))
		expect(resolveIn(await table(), 'abcd')).toMatchObject({ status: 'found', id: created.id })
		// 繞過服務改成同樣長度的另一個 key：戳記換了，名稱表跟著換。
		await writeRaw(root, created.id, noun('wxyz'))
		expect(resolveIn(await table(), 'abcd')).toEqual({ status: 'missing', deleted: [] })
		expect(resolveIn(await table(), 'wxyz')).toMatchObject({ status: 'found', id: created.id })
		// 清掉快取重建的結果相同。
		clearNameCache()
		expect(resolveIn(await table(), 'wxyz')).toMatchObject({ status: 'found', id: created.id })
	})

	it('counts a definition whose parent is deleted as deleted, the same as the derived index', async () => {
		const { engine } = await setup()
		const feature = await createSemanticNode(engine, 'feature', { title: 'F', summary: 'f' })
		const noun1 = await createSemanticNode(engine, 'noun', noun('orderId'))
		// 帶上層的定義：把名詞當成掛在 Feature 底下（只在這個測試裡），用 notes 存上層的 ID。
		const withParent = [{ kind: 'noun', parent: (data: JsonObject) => typeof data.notes === 'string' ? { id: data.notes, kinds: ['feature'] } : undefined }]
		const updated = await updateSemanticNode(engine, 'noun', { id: noun1.id, expectedRevision: noun1.revision, data: { ...noun('orderId'), notes: feature.id } })
		expect(updated.ok).toBe(true)
		const table = async () => engine.withReadLock(async () => buildNameTable(engine.lookupUnlocked(), withParent))
		expect(resolveIn(await table(), 'orderId')).toMatchObject({ status: 'found' })
		expect((await deleteSemanticNode(engine, 'feature', { id: feature.id, expectedRevision: feature.revision })).ok).toBe(true)
		expect(resolveIn(await table(), 'orderId')).toEqual({ status: 'missing', deleted: [{ kind: 'noun', id: noun1.id, key: 'orderId' }] })
	})
})

// 修正前沒有這個種類：`semantic/nouns` 不是登記的集合，寫入一律拒絕（測試先確認它是名詞的集合，避免測試在沒有實作時意外通過）。
describe('the noun collection is registered', () => {
	it('has a semantic/nouns collection', () => {
		expect(PRODUCT_RESOURCE_COLLECTIONS.find(item => item.kind === 'noun')).toMatchObject({ directory: 'semantic/nouns' })
	})
})
