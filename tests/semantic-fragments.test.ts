import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { applySemanticBatch, SemanticBatchError, type SemanticBatchInput, type SemanticOperation } from '../src/platform/semantic/batch'
import { idLikeTextHints, MAX_FRAGMENT_REFS, normalizeFragments, parseFragmentString, REF_LABEL_LENGTH, ruleLabel, stripOutputFields, validateFragments, type Fragment } from '../src/platform/semantic/fragments'
import { clearNameCache, isNameReference } from '../src/platform/semantic/names'
import { createSemanticNode, readSemanticNode, updateSemanticNode } from '../src/platform/semantic/nodes'
import { readSemanticNodeById, searchSemanticNodes, semanticOutline } from '../src/platform/semantic/reads'
import { SemanticValidationError } from '../src/platform/semantic/schema'
import { SEMANTIC_ALIAS_PATTERN } from '../src/platform/semantic/batch'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { keyViewOf } from './support/lifecycle-elements'
import { listFiles, makeStorageProject } from './support/storage-project'

// 驗收依據（F-03，docs/plan/phase-1.md）：
// (1) 儲存的是片段陣列，寫入時正規化，沒有任何標記（D324）。
// (3) MCP 接受片段陣列和含 `{{ref:}}` 的字串（ID、`tmp:` 代號、名詞 `key`），沒有跳脫；近似但不合法的標記照文字存、回應附提示（D324、D342）。
// (3a) 名詞的 `definition` 可以引用其他名詞和 Rule（D340）。
// (4) 讀取回傳片段和顯示字串，顯示照 D258；大綱、搜尋回傳顯示字串，搜尋比對引用目標的顯示文字（D324 修訂 D272）。
// (5) 像 UUID 的文字帶提示、不擋寫入（D324）。
// (2) 的 validate 和 (6) 的 Impact 在 derived-index.test.ts、impact.test.ts；走變更集服務的在 platform-projects-impact.test.ts。
// 其他規則照 RFC：21 §2「片段的形狀」（一個欄位的物件、相鄰文字合併、空字串拿掉、至少一段文字、最多 100 個不同的引用）、「顯示」
// （Rule 是目標 statement 顯示字串的第一行，截短，裡面的 Rule 引用顯示成「…」、名詞照樣顯示 title；名詞是 title；輸出欄位 kind、key、
// display、status，原樣送回時忽略）；24 §1（暫時代號、沒有定義的代號整批拒絕）；D341（只解析沒刪除的名詞）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearNameCache()
	vi.restoreAllMocks()
})

async function setup() {
	const project = await makeStorageProject(cleanup)
	const engine = project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
	return { engine, root: join(project.repo, '.specdesk') }
}

const newId = createUuidV7Generator()
const syntax = { isAlias: (value: string) => SEMANTIC_ALIAS_PATTERN.test(value), isKey: isNameReference }

async function refusal(promise: Promise<unknown>): Promise<SemanticBatchError> {
	try {
		await promise
	}
	catch (error) {
		if (error instanceof SemanticBatchError) return error
		throw error
	}
	throw new Error('expected a SemanticBatchError')
}

const batch = (operations: readonly SemanticOperation[], expectedRevisions?: Record<string, string>): SemanticBatchInput => ({ operations, ...(expectedRevisions ? { expectedRevisions } : {}) })

/** 一個 Feature、兩條 Rule、一個名詞 coupon（title 折價券金額）。 */
async function graph(engine: FileNativePersistence) {
	const f = await createSemanticNode(engine, 'feature', { title: '結帳', summary: '付款' })
	const r1 = await createSemanticNode(engine, 'rule', { parent: f.id, statement: [{ text: '總額不能是負數' }] })
	const r2 = await createSemanticNode(engine, 'rule', { parent: f.id, statement: [{ text: '運費另計' }] })
	const coupon = await createSemanticNode(engine, 'noun', { key: 'coupon', title: '折價券金額', definition: [{ text: '結帳時折抵的金額' }] })
	return { featureId: f.id, r1: r1.id, r2: r2.id, coupon: coupon.id }
}

async function revisions(engine: FileNativePersistence, ...ids: string[]): Promise<Record<string, string>> {
	const result: Record<string, string> = {}
	for (const id of ids) result[id] = (await readSemanticNodeById(engine, id)).view!.resource.revision
	return result
}

const stored = async (root: string, path: string) => JSON.parse(await readFile(join(root, path), 'utf8')) as JsonObject

describe('the fragment format (21 §2〔推得：D324〕)', () => {
	it('takes one-field text and ref fragments, needs some text, and refuses other shapes (acceptance 1)', () => {
		const ref = newId()
		expect(validateFragments([{ text: '見 ' }, { ref }], '/statement', 'statement')).toEqual([])
		const codes = (value: unknown) => validateFragments(value, '/statement', 'statement').map(item => [item.code, item.path])
		expect(codes(undefined)).toEqual([['semantic.required', '/statement']])
		expect(codes('見 {{ref:x}}')).toEqual([['semantic.invalid_value', '/statement']])
		expect(codes([])).toEqual([['semantic.required', '/statement']])
		expect(codes([{ ref }, { text: '  \n' }, { ref }])).toEqual([['semantic.required', '/statement']])
		expect(codes([{ text: 'a', ref }, { text: 1 }, { ref: ref.toUpperCase() }, { ref: 'coupon' }, { value: 'x' }, 'text', null])).toEqual([
			['semantic.invalid_value', '/statement/0'],
			['semantic.invalid_value', '/statement/1/text'],
			['semantic.invalid_id', '/statement/2/ref'],
			['semantic.invalid_id', '/statement/3/ref'],
			['semantic.invalid_value', '/statement/4'],
			['semantic.invalid_value', '/statement/5'],
			['semantic.invalid_value', '/statement/6'],
		])
	})

	it('allows at most 100 different references, counting a repeated target once', () => {
		const refs = Array.from({ length: MAX_FRAGMENT_REFS }, () => ({ ref: newId() }))
		expect(validateFragments([{ text: '見' }, ...refs, ...refs], '/statement', 'statement')).toEqual([])
		expect(validateFragments([{ text: '見' }, ...refs, { ref: newId() }], '/statement', 'statement').map(item => item.code)).toEqual(['semantic.too_many_refs'])
	})

	it('merges adjacent text, drops empty text and keeps references in place; output fields on references are dropped (acceptance 1)', () => {
		const ref = newId()
		expect(normalizeFragments([{ text: '' }, { text: '見' }, { text: ' ' }, { ref }, { ref }, { text: '' }, { text: '。' }, { text: '' }])).toEqual([{ text: '見 ' }, { ref }, { ref }, { text: '。' }])
		expect(stripOutputFields([{ text: 'a' }, { ref, kind: 'rule', key: 'x', display: 'X', status: 'deleted' }, { ref, extra: 1 }])).toEqual([{ text: 'a' }, { ref }, { ref, extra: 1 }])
	})
})

describe('parsing text sent to the MCP batch write (21 §2〔共識：D342〕)', () => {
	const id = newId()
	const pieces = (text: string) => parseFragmentString(text, syntax).pieces
	const lookalikes = (text: string) => parseFragmentString(text, syntax).lookalikes.map(item => [item.start, item.quote])

	it('turns {{ref:<ID>}}, {{ref:tmp:<alias>}} and {{ref:<noun key>}} into references, with adjacent markers as adjacent references', () => {
		expect(pieces(`見 {{ref:${id}}}、{{ref:tmp:r1}}{{ref:coupon}}。`)).toEqual([
			{ text: '見 ' },
			{ pending: { type: 'id', id } },
			{ text: '、' },
			{ pending: { type: 'alias', alias: 'tmp:r1' } },
			{ pending: { type: 'key', key: 'coupon' } },
			{ text: '。' },
		])
		expect(parseFragmentString('沒有標記的文字', syntax)).toEqual({ pieces: [{ text: '沒有標記的文字' }], lookalikes: [] })
	})

	it('has no escape: a backslash is text, and the marker after it is still a reference', () => {
		expect(pieces(`\\{{ref:${id}}}`)).toEqual([{ text: '\\' }, { pending: { type: 'id', id } }])
	})

	it('keeps lookalikes as text and reports each: other cases, spaces, zero-width or full-width characters, a bad target, no closing braces (D342)', () => {
		const zeroWidth = `{${String.fromCharCode(0x200B)}{ref:${id}}}`
		for (const text of [`{{REF:${id}}}`, `{{ ref:${id}}}`, `{{ref：${id}}}`, `｛｛ref:${id}｝｝`, zeroWidth, '{{ref:order-id}}', '{{ref:}}', '{{ref:order id}}', `{{ref:${id.toUpperCase()}}}`, '{{ref:ｃoupon}}', '{{ref:tmp:}}', `見 {{ref:${id}`]) {
			const parsed = parseFragmentString(text, syntax)
			expect(parsed.pieces, text).toEqual([{ text }])
			expect(parsed.lookalikes, text).toHaveLength(1)
		}
		expect(lookalikes(`前文 {{ref:${id}`)).toEqual([[3, `{{ref:${id}`]])
	})

	it('takes the inner marker of a nested one and reports the outer remains (no braces inside a marker)', () => {
		const parsed = parseFragmentString(`{{ref:{{ref:${id}}}}}`, syntax)
		expect(parsed.pieces).toEqual([{ text: '{{ref:' }, { pending: { type: 'id', id } }, { text: '}}' }])
		expect(parsed.lookalikes.map(item => item.start)).toEqual([0])
	})

	it('keeps text byte for byte, without Unicode normalization', () => {
		const decomposed = 'Café {{ref:coupon}} café'
		expect(pieces(decomposed)).toEqual([{ text: 'Café ' }, { pending: { type: 'key', key: 'coupon' } }, { text: ' café' }])
	})

	it('parses a long text full of broken markers in linear time', () => {
		const text = `${'{{ref:'.repeat(50_000)}${'x'.repeat(200_000)}{{ref:${id}}}`
		const started = performance.now()
		const parsed = parseFragmentString(text, syntax)
		expect(performance.now() - started).toBeLessThan(2000)
		expect(parsed.pieces.at(-1)).toEqual({ pending: { type: 'id', id } })
		expect(parsed.lookalikes).toHaveLength(50_000)
	})
})

describe('display text (21 §2〔推得：D258、D324〕)', () => {
	const kinds = new Map<string, string>()
	const noun = newId()
	const rule = newId()
	kinds.set(noun, 'noun').set(rule, 'rule')
	const label = (statement: unknown) => ruleLabel(statement, id => kinds.get(id), id => id === noun ? '折價券' : id)

	it('shows the first line of the target statement, a nested Rule as …, a nested noun by its title', () => {
		expect(label([{ text: '  \n使用 ' }, { ref: noun }, { text: ' 時見 ' }, { ref: rule }, { text: '\n第二行' }])).toBe('使用 折價券 時見 …')
		expect(label([{ ref: noun }, { text: ' 的上限' }])).toBe('折價券 的上限')
	})

	it(`cuts the line at ${REF_LABEL_LENGTH} grapheme clusters, never inside one`, () => {
		const family = '👨‍👩‍👧'
		expect(label([{ text: family.repeat(REF_LABEL_LENGTH) }])).toBe(family.repeat(REF_LABEL_LENGTH))
		expect(label([{ text: family.repeat(REF_LABEL_LENGTH + 1) }])).toBe(`${family.repeat(REF_LABEL_LENGTH)}…`)
		expect(label([{ text: 'é'.repeat(REF_LABEL_LENGTH + 5) }])).toBe(`${'é'.repeat(REF_LABEL_LENGTH)}…`)
	})

	it('hints at text that looks like an internal ID, whatever its case or version (acceptance 5)', () => {
		const id = newId()
		expect(idLikeTextHints([{ text: `見 ${id}` }, { ref: id }, { text: '550E8400-E29B-41D4-A716-446655440000' }, { text: '沒有' }], '/statement').map(item => [item.code, item.path])).toEqual([
			['semantic.text_looks_like_id', '/statement/0/text'],
			['semantic.text_looks_like_id', '/statement/2/text'],
		])
	})
})

describe('fragments in the batch write (acceptance 1, 3, 3a, 5; 24 §1, D342)', () => {
	it('stores a statement written as text with {{ref:}} as normalized fragments with internal IDs and no markers (acceptance 1, 3)', async () => {
		const { engine, root } = await setup()
		const g = await graph(engine)
		const written = await applySemanticBatch(engine, batch([
			// 代號和名詞 key 都可以寫在建立它的操作之前（整批套用之後才解析）。
			{ op: 'create', kind: 'rule', alias: 'tmp:early', data: { parent: g.featureId, statement: `依 {{ref:tmp:late}} 和 {{ref:COUPON}}，再見 {{ref:${g.r1}}}{{ref:fee}}` } },
			{ op: 'create', kind: 'rule', alias: 'tmp:late', data: { parent: g.featureId, statement: [{ text: '' }, { text: '用 ' }, { ref: 'tmp:early' }, { text: '' }, { text: ' 的結果' }] } },
			{ op: 'create', kind: 'noun', alias: 'tmp:fee', data: { key: 'fee', title: '運費', definition: '依 {{ref:tmp:late}} 算出的 {{ref:coupon}} 以外的費用' } },
		]))
		const { 'tmp:early': early, 'tmp:late': late, 'tmp:fee': fee } = written.aliases as Record<string, string>
		const earlyFile = await stored(root, `semantic/rules/${early}.json`)
		expect(earlyFile.statement).toEqual([{ text: '依 ' }, { ref: late }, { text: ' 和 ' }, { ref: g.coupon }, { text: '，再見 ' }, { ref: g.r1 }, { ref: fee }])
		expect((await stored(root, `semantic/rules/${late}.json`)).statement).toEqual([{ text: '用 ' }, { ref: early }, { text: ' 的結果' }])
		// (3a) 名詞的 definition 引用 Rule 和名詞。
		expect((await stored(root, `semantic/nouns/${fee}.json`)).definition).toEqual([{ text: '依 ' }, { ref: late }, { text: ' 算出的 ' }, { ref: g.coupon }, { text: ' 以外的費用' }])
		for (const id of [early, late]) expect(JSON.stringify(await stored(root, `semantic/rules/${id}.json`))).not.toContain('{{ref:')
		expect(written.diagnostics).toEqual([])
	})

	it('builds the name table once per batch, however many keys it resolves', async () => {
		const { engine } = await setup()
		const g = await graph(engine)
		const lookups = vi.spyOn(engine, 'lookupUnlocked')
		await applySemanticBatch(engine, batch(Array.from({ length: 20 }, (_, index) => ({ op: 'create' as const, kind: 'rule' as const, data: { parent: g.featureId, statement: `第 ${index} 條：{{ref:coupon}} 和 {{ref:Coupon}}` } }))))
		expect(lookups.mock.calls.filter(call => call.length === 0)).toHaveLength(1)
	})

	it('resolves a key against the batch result: a noun created or renamed in the batch counts, a deleted noun does not (D341)', async () => {
		const { engine } = await setup()
		const g = await graph(engine)
		const renamed = await refusal(applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', data: { parent: g.featureId, statement: '用 {{ref:coupon}}' } },
			{ op: 'update', id: g.coupon, data: { key: 'voucher', title: '折價券金額', definition: [{ text: '結帳時折抵的金額' }] } },
		], await revisions(engine, g.coupon))))
		expect(renamed.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.ref_key_unresolved', '/operations/0/data/statement']])
		const viaNewName = await applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: g.featureId, statement: '用 {{ref:voucher}}' } },
			{ op: 'update', id: g.coupon, data: { key: 'voucher', title: '折價券金額', definition: [{ text: '結帳時折抵的金額' }] } },
		], await revisions(engine, g.coupon)))
		expect((await readSemanticNode(engine, 'rule', viaNewName.aliases['tmp:r']!))!.data.statement).toEqual([{ text: '用 ' }, { ref: g.coupon }])
		// 已刪除的名詞不佔名稱（D341）：用它的 key 寫的引用拒絕，訊息寫出它的 ID。
		await applySemanticBatch(engine, batch([{ op: 'delete', id: g.coupon }], await revisions(engine, g.coupon)))
		const deleted = await refusal(applySemanticBatch(engine, batch([{ op: 'create', kind: 'noun', data: { key: 'total', title: '總額', definition: '扣掉 {{ref:voucher}} 之後' } }])))
		expect(deleted.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.ref_key_unresolved', path: '/operations/0/data/definition', message: expect.stringContaining(g.coupon) })])
		// 用 ID 引用已刪除的名詞照樣寫得進去（D110：validate 只警告）。
		await applySemanticBatch(engine, batch([{ op: 'create', kind: 'noun', data: { key: 'total', title: '總額', definition: `扣掉 {{ref:${g.coupon}}} 之後` } }]))
	})

	it('refuses the whole batch for a key that no live noun or more than one live noun uses, an undefined alias, or a key in a fragment ref; nothing is written', async () => {
		const { engine, root } = await setup()
		const g = await graph(engine)
		// 同名的另一個名詞（例如兩個變更集各加一個，同步之後）。
		const twin = newId()
		await mkdir(join(root, 'semantic', 'nouns'), { recursive: true })
		await writeFile(join(root, 'semantic', 'nouns', `${twin}.json`), resourceJsonBytes({ id: twin, key: 'coupoN', title: '另一個', definition: [{ text: '同名' }] }))
		const before = await revisions(engine, g.r1)
		const refused = await refusal(applySemanticBatch(engine, batch([
			{ op: 'update', id: g.r1, data: { statement: '用 {{ref:coupon}}、{{ref:nothing}} 和 {{ref:tmp:nowhere}}' } },
			{ op: 'create', kind: 'rule', data: { parent: g.featureId, statement: [{ text: '見 ' }, { ref: 'coupon' }] } },
		], before)))
		expect(refused.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.alias_undefined', '/operations/0/data/statement']])
		const keys = await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.r1, data: { statement: '用 {{ref:coupon}} 和 {{ref:nothing}}，再用 {{ref:coupon}}' } }], before)))
		expect(keys.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.ref_key_ambiguous', '/operations/0/data/statement'], ['semantic.ref_key_unresolved', '/operations/0/data/statement']])
		expect(keys.diagnostics[0]!.message).toContain(twin)
		const keyInFragment = await refusal(applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', data: { parent: g.featureId, statement: [{ text: '見 ' }, { ref: 'coupon' }] } }])))
		expect(keyInFragment.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.invalid_id', '/operations/0/data/statement/1/ref']])
		expect(await revisions(engine, g.r1)).toEqual(before)
	})

	it('keeps lookalike markers as text and answers a hint for each, without refusing (acceptance 3; D342)', async () => {
		const { engine, root } = await setup()
		const g = await graph(engine)
		const text = `見 {{REF:${g.r1}}}、{{ ref:coupon}}、{{ref:order-id}}、\\{{ref:${g.r2}}} 和 {{ref:${g.r1}`
		const written = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: g.featureId, statement: text } }]))
		const id = written.aliases['tmp:r']!
		expect((await stored(root, `semantic/rules/${id}.json`)).statement).toEqual([{ text: `見 {{REF:${g.r1}}}、{{ ref:coupon}}、{{ref:order-id}}、\\` }, { ref: g.r2 }, { text: ` 和 {{ref:${g.r1}` }])
		expect(written.diagnostics.map(item => [item.code, item.level, item.kind, item.path, item.resource])).toEqual(Array.from({ length: 4 }, () => ['semantic.text_looks_like_ref', 'advisory', 'information', '/operations/0/data/statement', { kind: 'rule', id }]))
		// 片段陣列裡的 `{{ref:` 是字面文字：不解析，也沒有提示。
		const literal = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', alias: 'tmp:l', data: { parent: g.featureId, statement: [{ text: `字面的 {{ref:${g.r1}}}` }] } }]))
		expect(literal.diagnostics).toEqual([])
		expect((await readSemanticNode(engine, 'rule', literal.aliases['tmp:l']!))!.data.statement).toEqual([{ text: `字面的 {{ref:${g.r1}}}` }])
	})

	it('counts references toward the batch limit and refuses more than 100 different ones in a statement', async () => {
		const { engine } = await setup()
		const g = await graph(engine)
		const many = (count: number) => `見${Array.from({ length: count }, () => ` {{ref:${newId()}}}`).join('')}`
		const tooMany = await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.r1, data: { statement: many(101) } }], await revisions(engine, g.r1))))
		expect(tooMany.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.too_many_refs', path: '/operations/0/data/statement' })])
		const tooLarge = await refusal(applySemanticBatch(engine, batch(Array.from({ length: 101 }, () => ({ op: 'create' as const, kind: 'rule' as const, data: { parent: g.featureId, statement: many(100) } })))))
		expect(tooLarge.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.batch_too_large' })])
	})

	it('writes a reference to a conflicted node without touching it or asking for its revision (D230)', async () => {
		const { engine } = await setup()
		const g = await graph(engine)
		const before = await revisions(engine, g.r2)
		const written = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: g.featureId, statement: `見 {{ref:${g.r2}}}` } }]), { conflicted: new Set([g.r2]) })
		expect(written.resources.map(item => item.id)).toEqual([written.aliases['tmp:r']])
		expect(await revisions(engine, g.r2)).toEqual(before)
	})

	it('accepts only fragments on the direct write path: text with markers is parsed at the MCP boundary only (D324)', async () => {
		const { engine } = await setup()
		const g = await graph(engine)
		await expect(createSemanticNode(engine, 'rule', { parent: g.featureId, statement: '見 {{ref:x}}' } as never)).rejects.toBeInstanceOf(SemanticValidationError)
		await expect(engine.collection('noun').create({ key: 'raw', title: '原始', definition: '文字' })).rejects.toMatchObject({ diagnostics: [expect.objectContaining({ code: 'semantic.invalid_value', path: '/definition' })] })
	})

	// review：同一批的刪除也算「整批之後」（D341：已刪除的名詞不佔名稱）。
	it('refuses a key that names a noun this batch deletes (D341)', async () => {
		const { engine } = await setup()
		const g = await graph(engine)
		const refused = await refusal(applySemanticBatch(engine, batch([
			{ op: 'delete', id: g.coupon },
			{ op: 'create', kind: 'rule', data: { parent: g.featureId, statement: '用 {{ref:coupon}}' } },
		], await revisions(engine, g.coupon))))
		expect(refused.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.ref_key_unresolved', path: '/operations/1/data/statement', message: expect.stringContaining(g.coupon) })])
		expect((await readSemanticNode(engine, 'noun', g.coupon))!.deleted).toBe(false)
	})

	it('refuses a key while a noun file cannot be read, rather than picking another noun (it may use the same name)', async () => {
		const { engine, root } = await setup()
		const g = await graph(engine)
		const broken = newId()
		await writeFile(join(root, 'semantic', 'nouns', `${broken}.json`), '{ not json')
		const refused = await refusal(applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', data: { parent: g.featureId, statement: '用 {{ref:coupon}}' } }])))
		expect(refused.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.unreadable_resource', path: '/operations/0/data/statement', message: expect.stringContaining(`semantic/nouns/${broken}.json`) })])
		// 用 ID 引用照樣寫得進去。
		await applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', data: { parent: g.featureId, statement: `用 {{ref:${g.coupon}}}` } }]))
	})

	it('reports a repeated undefined alias once per text, and gives each hint the resource of its own operation', async () => {
		const { engine } = await setup()
		const g = await graph(engine)
		const refused = await refusal(applySemanticBatch(engine, batch([{ op: 'update', id: g.r1, data: { statement: '{{ref:tmp:x}} 和 {{ref:tmp:x}}、{{ref:tmp:y}}' } }], await revisions(engine, g.r1))))
		expect(refused.diagnostics.map(item => [item.code, item.message.split(' ')[0]])).toEqual([['semantic.alias_undefined', 'tmp:x'], ['semantic.alias_undefined', 'tmp:y']])
		const written = await applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', alias: 'tmp:clean', data: { parent: g.featureId, statement: '沒有提示' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:hinted', data: { parent: g.featureId, statement: '見 {{REF:x}}' } },
			{ op: 'create', kind: 'noun', alias: 'tmp:noun', data: { key: 'hinted', title: '提示', definition: '見 {{ ref:coupon}}' } },
		]))
		expect(written.diagnostics.map(item => [item.path, item.resource])).toEqual([
			['/operations/1/data/statement', { kind: 'rule', id: written.aliases['tmp:hinted'] }],
			['/operations/2/data/definition', { kind: 'noun', id: written.aliases['tmp:noun'] }],
		])
	})

	it('resolves an alias and a key at their longest allowed length (64 characters after tmp:, a 64-character key)', async () => {
		const { engine } = await setup()
		const g = await graph(engine)
		const alias = `tmp:${'a'.repeat(64)}`
		const key = `k${'x'.repeat(63)}`
		const written = await applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'noun', alias, data: { key, title: '最長的名稱', definition: '最長' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: g.featureId, statement: `見 {{ref:${alias}}} 和 {{ref:${key.toUpperCase()}}}` } },
		]))
		expect((await readSemanticNode(engine, 'rule', written.aliases['tmp:r']!))!.data.statement).toEqual([{ text: '見 ' }, { ref: written.aliases[alias] }, { text: ' 和 ' }, { ref: written.aliases[alias] }])
		expect(written.diagnostics).toEqual([])
	})
})

describe('reading fragments (acceptance 4; 21 §2, D258, D324)', () => {
	it('returns fragments with kind, key, display and status, and the display text; deleted and missing targets are flagged', async () => {
		const { engine } = await setup()
		const g = await graph(engine)
		const missing = newId()
		const gone = await createSemanticNode(engine, 'feature', { title: '舊的', summary: '會被刪掉' })
		const goneRule = await createSemanticNode(engine, 'rule', { parent: gone.id, statement: [{ text: '舊規則' }] })
		const written = await applySemanticBatch(engine, batch([
			{ op: 'update', id: g.r2, data: { statement: '運費依 {{ref:coupon}} 調整，見 {{ref:tmp:inner}}\n第二行不顯示' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:inner', data: { parent: g.featureId, statement: '內層' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: g.featureId, statement: `見 {{ref:${g.r2}}}、{{ref:coupon}}、{{ref:${goneRule.id}}}、{{ref:${missing}}}、{{ref:${g.featureId}}}` } },
			{ op: 'delete', id: gone.id },
		], await revisions(engine, g.r2, gone.id)))
		const id = written.aliases['tmp:r']!
		const view = (await readSemanticNodeById(engine, id)).view!
		expect(view.node.data.statement).toEqual([
			{ text: '見 ' },
			{ ref: g.r2, kind: 'rule', display: '運費依 折價券金額 調整，見 …' },
			{ text: '、' },
			{ ref: g.coupon, kind: 'noun', key: 'coupon', display: '折價券金額' },
			{ text: '、' },
			{ ref: goneRule.id, kind: 'rule', display: '舊規則', status: 'deleted' },
			{ text: '、' },
			{ ref: missing, display: missing, status: 'missing' },
			{ text: '、' },
			{ ref: g.featureId, kind: 'feature', display: '結帳' },
		])
		expect(view.node.statementText).toBe(`見 運費依 折價券金額 調整，見 …、折價券金額、舊規則、${missing}、結帳`)
		// Rule 自己的 title 是它被引用時的顯示文字（D258）：裡面的 Rule 和名詞以外的引用不展開，顯示成「…」。
		expect(view.resource.title).toBe('見 …、折價券金額、…、…、…')
	})

	it('computes the display on read only: it follows a changed target and is never stored', async () => {
		const { engine, root } = await setup()
		const g = await graph(engine)
		const written = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'noun', alias: 'tmp:n', data: { key: 'total', title: '總額', definition: '扣掉 {{ref:coupon}} 之後，依 {{ref:' + g.r1 + '}}' } }]))
		const id = written.aliases['tmp:n']!
		expect((await readSemanticNodeById(engine, id)).view!.node.definitionText).toBe('扣掉 折價券金額 之後，依 總額不能是負數')
		await updateSemanticNode(engine, 'noun', { id: g.coupon, expectedRevision: (await readSemanticNode(engine, 'noun', g.coupon))!.revision, data: { key: 'coupon', title: '優惠券', definition: [{ text: '結帳時折抵的金額' }] } })
		await updateSemanticNode(engine, 'rule', { id: g.r1, expectedRevision: (await readSemanticNode(engine, 'rule', g.r1))!.revision, data: { statement: [{ text: '總額至少是 0' }] } })
		expect((await readSemanticNodeById(engine, id)).view!.node.definitionText).toBe('扣掉 優惠券 之後，依 總額至少是 0')
		const file = JSON.stringify(await stored(root, `semantic/nouns/${id}.json`))
		expect(file).not.toContain('display')
		expect(file).not.toContain('優惠券')
	})

	it('writes back what it read unchanged: the output fields are ignored and nothing is written', async () => {
		const { engine } = await setup()
		const g = await graph(engine)
		const written = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: g.featureId, statement: `見 {{ref:${g.r1}}} 和 {{ref:coupon}}` } }]))
		const id = written.aliases['tmp:r']!
		const view = (await readSemanticNodeById(engine, id)).view!
		const tampered = { ...view.node.data, statement: (view.node.data.statement as JsonObject[]).map(fragment => 'ref' in fragment ? { ...fragment, display: '改過的顯示', kind: 'feature', status: 'missing' } : fragment) }
		const again = await applySemanticBatch(engine, batch([{ op: 'update', id, data: tampered }], { [id]: view.resource.revision }))
		expect(again.resources).toEqual([])
		expect((await readSemanticNodeById(engine, id)).view!.resource.revision).toBe(view.resource.revision)
	})

	it('returns display text in the outline and search, and finds a Rule by the display text of a target it refers to (D324 revising D272)', async () => {
		const { engine } = await setup()
		const g = await graph(engine)
		const written = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: g.featureId, statement: '每筆訂單最多用一張{{ref:coupon}}' } }]))
		const id = written.aliases['tmp:r']!
		const outline = await semanticOutline(engine, { kinds: ['feature'] })
		expect(outline.entries[0]!.rules!.find(rule => rule.id === id)!.statement).toBe('每筆訂單最多用一張折價券金額')
		const found = await searchSemanticNodes(engine, { query: '折價券', kinds: ['rule'] })
		expect(found.matches).toEqual([expect.objectContaining({ id, label: '每筆訂單最多用一張折價券金額', fields: ['/statement'] })])
		// 跨文字片段和引用的比對也找得到；只比對引用方自己的顯示，不在被引用的名詞那一筆重複列出。
		expect((await searchSemanticNodes(engine, { query: '一張折價' })).matches.map(match => match.id)).toEqual([id])
		expect((await searchSemanticNodes(engine, { query: 'coupon' })).matches.map(match => [match.kind, match.id])).toEqual([['noun', g.coupon]])
	})

	// review：種類不對的目標認出種類、顯示自己的 title（Lifecycle 是主體的 title，範例資料、Asset 是名稱），已軟刪除的帶 status。
	it('shows a wrong-kind target by its kind and name: Lifecycle, example data, Asset, Scenario (21 §2〔推得：D258〕)', async () => {
		const { engine } = await setup()
		const g = await graph(engine)
		const lifecycle = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf({ subject: { title: '門', summary: '開和關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } } }) }]))
		const doorId = lifecycle.aliases['tmp:door']!
		const fixture = await engine.collection('fixture').create({ name: '三個專案', value: [1, 2, 3] })
		const asset = await engine.assets.create({ name: 'logo.png', mediaType: 'image/png', content: Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]) })
		const scenario = await createSemanticNode(engine, 'scenario', { title: '結帳一次', when: [{ text: [{ text: '結帳' }] }], then: [{ text: [{ text: '付款' }] }], demonstrates: [g.r1] })
		const written = await applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: g.featureId, statement: `見 {{ref:${doorId}}} {{ref:${fixture.id}}} {{ref:${asset.id}}} {{ref:${scenario.id}}}` } },
			{ op: 'delete', id: scenario.id },
		], await revisions(engine, scenario.id)))
		const view = (await readSemanticNodeById(engine, written.aliases['tmp:r']!)).view!
		expect((view.node.data.statement as JsonObject[]).filter(fragment => 'ref' in fragment)).toEqual([
			{ ref: doorId, kind: 'lifecycle', display: '門' },
			{ ref: fixture.id, kind: 'fixture', display: '三個專案' },
			{ ref: asset.id, kind: 'asset', display: 'logo.png' },
			{ ref: scenario.id, kind: 'scenario', display: '結帳一次', status: 'deleted' },
		])
	})

	// review：讀不懂的目標不是「不存在」：顯示 ID，檔案記進 diagnostics，每個檔案只記一次；可以讀的 Rule 的 Feature 讀不懂時也記。
	it('shows an unreadable target by its ID rather than as missing, and lists the file once; a readable Rule with an unreadable Feature lists that file (D258)', async () => {
		const { engine, root } = await setup()
		const g = await graph(engine)
		const other = await createSemanticNode(engine, 'feature', { title: '其他', summary: '其他' })
		const otherRule = await createSemanticNode(engine, 'rule', { parent: other.id, statement: [{ text: '其他的規則' }] })
		const written = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: g.featureId, statement: `見 {{ref:${g.r2}}}、再見 {{ref:${g.r2}}}、{{ref:coupon}} 和 {{ref:${otherRule.id}}}` } }]))
		await writeFile(join(root, 'semantic', 'rules', `${g.r2}.json`), '{ not json')
		await writeFile(join(root, 'semantic', 'nouns', `${g.coupon}.json`), '{ not json')
		await writeFile(join(root, 'semantic', 'features', `${other.id}.json`), '{ not json')
		const read = await readSemanticNodeById(engine, written.aliases['tmp:r']!)
		expect((read.view!.node.data.statement as JsonObject[]).filter(fragment => 'ref' in fragment)).toEqual([
			{ ref: g.r2, kind: 'rule', display: g.r2 },
			{ ref: g.r2, kind: 'rule', display: g.r2 },
			{ ref: g.coupon, kind: 'noun', display: g.coupon },
			{ ref: otherRule.id, kind: 'rule', display: '其他的規則' },
		])
		expect(read.diagnostics.map(item => [item.code, item.path]).sort()).toEqual([
			['semantic.unreadable_resource', `semantic/features/${other.id}.json`],
			['semantic.unreadable_resource', `semantic/nouns/${g.coupon}.json`],
			['semantic.unreadable_resource', `semantic/rules/${g.r2}.json`],
		].sort())
	})
})

// F-06 驗收 (2)：步驟片段是文字和名詞引用，值的佔位片段寫了拒絕（留給 W-03f）。步驟用和 statement 同一套片段陣列（21 §2「名詞的
// definition 用同一種片段陣列……Scenario 的步驟也是片段陣列，但只能引用名詞」），MCP 可以把步驟寫成字串（11 §2、24 §1〔共識：D342〕），
// 讀取回傳片段和顯示字串（21 §2「顯示」）。
describe('Scenario step fragments (F-06)', () => {
	const step = (...text: Fragment[]) => ({ text })

	it('stores step text written as text with {{ref:}} or as fragments through the batch write, normalized like a statement (acceptance 2; D342)', async () => {
		const { engine, root } = await setup()
		const g = await graph(engine)
		const written = await applySemanticBatch(engine, batch([
			{ op: 'create', kind: 'noun', alias: 'tmp:fee', data: { key: 'fee', title: '運費', definition: '寄送的費用' } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: {
				title: '用折價券結帳',
				given: ['有一張 {{ref:coupon}}', { text: `小計 {{ref:${g.coupon}}} 以上` }],
				when: [{ text: [{ text: '結帳' }, { text: '' }, { text: '，付' }, { ref: 'tmp:fee' }] }],
				then: ['看到 {{REF:coupon}}'],
				demonstrates: [g.featureId],
			} },
		]))
		const id = written.aliases['tmp:s']!
		const fee = written.aliases['tmp:fee']!
		expect(await stored(root, `semantic/scenarios/${id}.json`)).toMatchObject({
			given: [{ text: [{ text: '有一張 ' }, { ref: g.coupon }] }, { text: [{ text: '小計 ' }, { ref: g.coupon }, { text: ' 以上' }] }],
			when: [{ text: [{ text: '結帳，付' }, { ref: fee }] }],
			then: [{ text: [{ text: '看到 {{REF:coupon}}' }] }],
		})
		// 近似的標記照文字存，回應附提示，位置是那一步（D342）。
		expect(written.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.text_looks_like_ref', '/operations/1/data/then/0']])
		// 找不到的 key 整批拒絕（21 §2〔推得：D250、D324、D341、D342〕）。
		const unresolved = await refusal(applySemanticBatch(engine, batch([{ op: 'create', kind: 'scenario', data: { title: 'S', when: ['用 {{ref:voucher}}'], then: ['看到'], demonstrates: [g.featureId] } }])))
		expect(unresolved.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.ref_key_unresolved', '/operations/0/data/when/0']])
		// 沒有定義的代號也一樣。
		const alias = await refusal(applySemanticBatch(engine, batch([{ op: 'create', kind: 'scenario', data: { title: 'S', when: [{ text: '用 {{ref:tmp:nope}}' }], then: ['看到'], demonstrates: [g.featureId] } }])))
		expect(alias.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.alias_undefined', '/operations/0/data/when/0/text']])
	})

	it('counts step references toward the batch target limit (24 §1; the limit of P1-03)', async () => {
		const { engine, root } = await setup()
		const g = await graph(engine)
		const before = await listFiles(root)
		// 101 個 Scenario，每個一步 100 個引用：10100 個，超過一批 10000 個的上限；不算步驟的引用時這一批會寫進去。
		const operations: SemanticOperation[] = Array.from({ length: 101 }, (_, index) => ({ op: 'create', kind: 'scenario', data: {
			title: `S${index}`,
			when: [{ text: [{ text: '用' }, ...Array.from({ length: 100 }, () => ({ ref: newId() }))] }],
			then: ['看到'],
			demonstrates: [g.featureId],
		} }))
		const error = await refusal(applySemanticBatch(engine, batch(operations)))
		expect(error.diagnostics.map(item => item.code)).toEqual(['semantic.batch_too_large'])
		expect(await listFiles(root)).toEqual(before)
		// 寫成字串的步驟也算（字串裡不同的 {{ref:}}）。
		const asText = operations.map(operation => operation.op === 'create' ? { ...operation, data: { ...operation.data, when: [`用 ${Array.from({ length: 100 }, () => `{{ref:${newId()}}}`).join(' ')}`] } } : operation)
		expect((await refusal(applySemanticBatch(engine, batch(asText)))).diagnostics.map(item => item.code)).toEqual(['semantic.batch_too_large'])
	})

	it('reads {{value:…}} in step text as a value placeholder, which needs the Scenario\'s examples table; lookalikes stay text with a hint (W-03f, 11 §2; like ref lookalikes, D342)', async () => {
		const { engine, root } = await setup()
		const g = await graph(engine)
		// `semantic.step_value_not_supported` 拿掉（W-03f 驗收第 2 點）：`{{value:…}}` 是值的佔位，這個 Scenario 沒有例子表，所以拒絕。
		const refused = await refusal(applySemanticBatch(engine, batch([{ op: 'create', kind: 'scenario', data: { title: 'S', given: ['小計 {{value:subtotal}} 元'], when: ['結帳'], then: ['看到'], demonstrates: [g.featureId] } }])))
		expect(refused.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.step_value_invalid', '/operations/0/data/given/0/text']])
		expect(refused.diagnostics[0]!.message).toContain('no examples table')
		const written = await applySemanticBatch(engine, batch([{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 'S', given: ['小計 {{ Value : x}} 元'], when: [{ text: '輸入 {{value:not a name}}' }], then: ['看到 {{ref:coupon}}'], demonstrates: [g.featureId] } }]))
		const id = written.aliases['tmp:s']!
		expect(await stored(root, `semantic/scenarios/${id}.json`)).toMatchObject({ given: [{ text: [{ text: '小計 {{ Value : x}} 元' }] }], when: [{ text: [{ text: '輸入 {{value:not a name}}' }] }] })
		expect(written.diagnostics.map(item => [item.code, item.level, item.path])).toEqual([
			['semantic.text_looks_like_ref', 'advisory', '/operations/0/data/given/0'],
			['semantic.text_looks_like_ref', 'advisory', '/operations/0/data/when/0/text'],
		])
	})

	it('takes a value placeholder fragment only in a Scenario step, and only for a column of its examples table (acceptance 2; W-03f)', async () => {
		const { engine } = await setup()
		const g = await graph(engine)
		const error = await createSemanticNode(engine, 'scenario', { title: 'S', when: [step({ text: '輸入 ' }, { value: g.coupon } as never)], then: [step({ text: '看到' })], demonstrates: [g.featureId] }).then(() => undefined, (caught: unknown) => caught)
		expect(error).toBeInstanceOf(SemanticValidationError)
		expect((error as SemanticValidationError).diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.step_value_invalid', '/when/0/text/1/value']])
		const extra = await createSemanticNode(engine, 'scenario', { title: 'S', when: [step({ text: '輸入 ' }, { value: g.coupon, output: 'amount' } as never)], then: [step({ text: '看到' })], demonstrates: [g.featureId] }).then(() => undefined, (caught: unknown) => caught)
		expect((extra as SemanticValidationError).diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.invalid_value', '/when/0/text/1']])
		const batched = await refusal(applySemanticBatch(engine, batch([{ op: 'create', kind: 'scenario', data: { title: 'S', when: ['輸入'], then: [{ text: [{ text: '看到 ' }, { value: g.coupon }] }], demonstrates: [g.featureId] } }])))
		expect(batched.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.step_value_invalid', '/operations/0/data/then/0/text/1/value']])
		// statement、definition 沒有值的佔位：照一般的「不是片段的欄位」拒絕。
		const statement = await createSemanticNode(engine, 'rule', { parent: g.featureId, statement: [{ text: 'A' }, { value: g.coupon } as never] }).then(() => undefined, (caught: unknown) => caught)
		expect((statement as SemanticValidationError).diagnostics.map(item => item.code)).toEqual(['semantic.invalid_value'])
	})

	it('reads steps with display fields and stepsText, takes them back as read, and finds them by the display text (21 §2, D258)', async () => {
		const { engine, root } = await setup()
		const g = await graph(engine)
		const missing = newId()
		const created = await createSemanticNode(engine, 'scenario', { title: '結帳', given: [step({ text: '有一張' }, { ref: g.coupon })], when: [step({ text: '結帳' })], then: [step({ text: '扣掉' }, { ref: g.coupon }), step({ text: '找不到 ' }, { ref: missing })], demonstrates: [g.featureId] })
		const before = await readFile(join(root, 'semantic', 'scenarios', `${created.id}.json`), 'utf8')
		const read = await readSemanticNodeById(engine, created.id)
		const node = read.view!.node
		expect(node.data.given).toEqual([{ text: [{ text: '有一張' }, { ref: g.coupon, kind: 'noun', key: 'coupon', display: '折價券金額' }] }])
		expect((node.data.then as JsonObject[])[1]).toEqual({ text: [{ text: '找不到 ' }, { ref: missing, display: missing, status: 'missing' }] })
		expect(node.stepsText).toEqual({ given: ['有一張折價券金額'], when: ['結帳'], then: ['扣掉折價券金額', `找不到 ${missing}`] })
		// 原樣寫回：輸出欄位忽略，檔案不變。
		const { title, given, when, then, demonstrates } = node.data
		await applySemanticBatch(engine, batch([{ op: 'update', id: created.id, data: { title, given, when, then, demonstrates } }], await revisions(engine, created.id)))
		expect(await readFile(join(root, 'semantic', 'scenarios', `${created.id}.json`), 'utf8')).toBe(before)
		// 搜尋比對顯示字串：名詞的 title 只在引用目標上，照樣找得到，位置是那一步的 text。
		const found = await searchSemanticNodes(engine, { query: '扣掉折價券' })
		expect(found.matches.map(item => [item.kind, item.id, item.fields])).toEqual([['scenario', created.id, ['/then/0/text']]])
		expect((await searchSemanticNodes(engine, { query: '金額', kinds: ['scenario'] })).matches.map(item => item.fields)).toEqual([['/given/0/text', '/then/0/text']])
	})
})
