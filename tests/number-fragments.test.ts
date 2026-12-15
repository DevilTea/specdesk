import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { clearSnapshotDigestCache } from '../src/platform/derived-index/snapshot'
import { blocksMerge } from '../src/platform/derived-index/validate'
import { computeHandoffReadiness } from '../src/platform/handoff/readiness'
import { pinDigestOf } from '../src/platform/impact/semantic-diff'
import { SEMANTIC_ALIAS_PATTERN, type SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage, type CoverageReport } from '../src/platform/semantic/coverage'
import { clearDerivedPathsCache } from '../src/platform/semantic/derived-paths'
import { displayFragments, fragmentsPlainText, normalizeFragments, parseFragmentString, ruleLabel, validateFragments } from '../src/platform/semantic/fragments'
import type { LegacyLifecycleInput } from '../src/platform/semantic/lifecycle-import'
import { clearNameCache, isNameReference } from '../src/platform/semantic/names'
import { createSemanticNode } from '../src/platform/semantic/nodes'
import { linkedLiterals, NORMALIZATION_HINT_CODE, numberAppears, numbersIn, ruleNormalization, statementUnmarkedNumbers, UNMARKED_NUMBER_CODE, unmarkedNumbers } from '../src/platform/semantic/normalization'
import { readSemanticNodeById, searchSemanticNodes, semanticOutline } from '../src/platform/semantic/reads'
import { SemanticValidationError } from '../src/platform/semantic/schema'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, refusal, revisionOf, stored, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'
import { softDelete } from './support/semantic'

// 驗收依據（W-08，docs/plan/phase-1.md 的 W-08 列；21 §2「數值片段和純文字片段」「數值和純文字的標記」「顯示」，11 §6「提示的條件」
// 「沒有標示的數字」「digest」〔共識：D413〕）：
// (a) 片段的形狀和寫入時的檢查：只有 Rule 的 statement 接受，原文去掉空白後不空、沒有換行；名詞的 `definition`、Scenario 的步驟、決策表的
//     `why` 寫了是寫入拒絕；不和相鄰的片段合併。
// (b) MCP 的 `{{number:…}}`、`{{plain:…}}` 和近似的寫法；statement 裡的 `{{value:…}}` 和不能有這兩種片段的位置裡的合法標記照文字存並附提示。
// (c) 顯示字串、被引用時的第一行、大綱、搜尋、交接的 `statementText` 都照原文，標示前後顯示字串相同，讀到的片段陣列原樣寫回不變。
// (d) 提示只看數值片段；只有錨點的 Rule 照樣提示；連到的 Predicate（遞移的公式和 Predicate、`assume`）裡出現的數值不提示；比對照
//     「出現在裡面」；提示列出沒被檢查到的數值片段。
// (e) 沒有標示的數字：validate 的資訊，每個文字片段一筆、每段連續的數字一項，標了「不需要正規化」的 Rule 和像內部 ID 的字串裡的數字不列，
//     寫入回應帶（走變更集服務的在 platform-projects-impact.test.ts），Rule 的讀取帶（Workbench 的 Rule 檢視用），`readiness` 不列。
// (f) 沒有數值片段的既有資料提示數是 0（比例的分子、分母在 normalization-coverage.test.ts）。
// (g) w06-record §7 的 statement：只有錨點的 4 條 Rule 沒有提示，引用的數字列在沒有標示的數字裡，標成純文字之後清單是空的。
// (h) 兩種片段改變 Rule 的 digest。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearSnapshotDigestCache()
	clearFocusedCache()
	clearNameCache()
	clearDerivedPathsCache()
	clearCoverageCaches()
})

const syntax = { isAlias: (value: string) => SEMANTIC_ALIAS_PATTERN.test(value), isKey: isNameReference }
const statementSyntax = { ...syntax, markedText: true }
const ID = '019b0000-0000-7000-8000-000000000001'
const codes = (list: readonly Readonly<{ code: string; path: string }>[]) => list.map(item => [item.code, item.path])

async function validationError(promise: Promise<unknown>): Promise<readonly (readonly string[])[]> {
	const error = await promise.then(() => undefined, (caught: unknown) => caught)
	expect(error).toBeInstanceOf(SemanticValidationError)
	return codes((error as SemanticValidationError).diagnostics)
}

describe('number and plain-text fragments: shape and write checks (a; 21 §2, D413)', () => {
	it('takes { number } and { plain } only where the rules allow them, with text that is not blank and has no line break', () => {
		const rules = { markedText: true }
		expect(validateFragments([{ text: '超過 ' }, { number: '10,000' }, { text: '，見 ' }, { plain: '§7.4' }], '/statement', 'statement', rules)).toEqual([])
		// 不要求含阿拉伯數字；原文照寫的存，前後的空白可以有。
		expect(validateFragments([{ text: '超過' }, { number: '一萬' }, { plain: ' D405 ' }], '/statement', 'statement', rules)).toEqual([])
		expect(codes(validateFragments([{ text: 'A' }, { number: '' }, { plain: '  ' }, { number: '1\n2' }, { plain: 'a b' }, { number: 5 }], '/statement', 'statement', rules))).toEqual([
			['semantic.invalid_value', '/statement/1/number'],
			['semantic.invalid_value', '/statement/2/plain'],
			['semantic.invalid_value', '/statement/3/number'],
			['semantic.invalid_value', '/statement/4/plain'],
			['semantic.invalid_value', '/statement/5/number'],
		])
		// 只有零寬字元的原文也算空的。
		expect(codes(validateFragments([{ text: 'A' }, { number: '\u200B' }, { plain: ' \uFEFF ' }], '/statement', 'statement', rules))).toEqual([['semantic.invalid_value', '/statement/1/number'], ['semantic.invalid_value', '/statement/2/plain']])
		// 片段只有一個欄位：數值片段不能再帶別的欄位。
		expect(codes(validateFragments([{ text: 'A' }, { number: '5', unit: '秒' }, { number: '5', plain: '5' }], '/statement', 'statement', rules))).toEqual([
			['semantic.invalid_value', '/statement/1'],
			['semantic.invalid_value', '/statement/2'],
		])
		// 「至少要有一段不是空的文字」只算文字片段。
		expect(codes(validateFragments([{ number: '10,000' }, { plain: '§7.4' }], '/statement', 'statement', rules))).toEqual([['semantic.required', '/statement']])
		// 沒有開放的位置：寫入拒絕。
		for (const field of ['definition', 'why', 'text']) {
			const refused = validateFragments([{ text: 'A' }, { number: '5' }, { plain: 'D1' }], `/${field}`, field)
			expect(codes(refused), field).toEqual([['semantic.invalid_value', `/${field}/1`], ['semantic.invalid_value', `/${field}/2`]])
			expect(refused[0]!.message).toContain('only a Rule\'s statement')
		}
	})

	it('does not merge a number or plain-text fragment with its neighbours, and still merges the text around them', () => {
		expect(normalizeFragments([{ text: 'A' }, { text: 'B' }, { number: '1' }, { number: '2' }, { plain: '3' }, { plain: '4' }, { text: '' }, { text: 'C' }, { text: 'D' }])).toEqual([
			{ text: 'AB' }, { number: '1' }, { number: '2' }, { plain: '3' }, { plain: '4' }, { text: 'CD' },
		])
	})

	it('stores them on a Rule statement and refuses them in a noun definition, a Scenario step and a decision table why', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const feature = await createSemanticNode(engine, 'feature', { title: 'F', summary: 'f' })
		const statement = [{ text: '總額超過 ' }, { number: '10,000' }, { text: ' 要審核（' }, { plain: '§7.4' }, { text: '）。' }]
		const rule = await createSemanticNode(engine, 'rule', { parent: feature.id, statement })
		expect((await stored(engine, 'rule', rule.id)).statement).toEqual(statement)
		expect(await validationError(createSemanticNode(engine, 'noun', { key: 'limit', title: '上限', definition: [{ text: '上限是 ' }, { number: '100' }] }))).toEqual([['semantic.invalid_value', '/definition/1']])
		expect(await validationError(createSemanticNode(engine, 'scenario', { title: 'S', when: [{ text: [{ text: '買 ' }, { number: '3 件' }] }], then: [{ text: [{ text: '見 ' }, { plain: 'D1' }] }], demonstrates: [feature.id] }))).toEqual([
			['semantic.invalid_value', '/when/0/text/1'],
			['semantic.invalid_value', '/then/0/text/1'],
		])
		// 決策表的 `why`：走批次寫入（表要換成存放的形式）。
		const table = { key: 'roleTable', inputs: ['paymentMethod'], outputs: [{ key: 'allowed', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'card', when: { paymentMethod: 'card' }, then: { allowed: true }, why: [{ text: '見 ' }, { plain: 'D1' }] }, { key: 'cod', when: { paymentMethod: 'cashOnDelivery' }, then: { allowed: false } }] }
		const refused = await refusal(write(engine, [...ORDER_NOUNS, { op: 'create', kind: 'rule', data: { parent: 'tmp:order', statement: '付款方式決定能不能下單。', decisionTable: table } }]))
		expect(refused.some(([code, path]) => code !== 'semantic.required' && path.includes('/why/1'))).toBe(true)
	})
})

describe('{{number:…}} and {{plain:…}} in text sent to the batch write (b; 21 §2, D342, D413)', () => {
	it('turns the markers of a statement into fragments, keeping the text inside as written', () => {
		const parsed = parseFragmentString(`超過 {{number:10,000}} 元、{{number: 2 秒 }}、{{number:一萬}}，見 {{plain:§7.4}}{{plain:D405}} 和 {{ref:${ID}}}`, statementSyntax)
		expect(parsed.pieces).toEqual([
			{ text: '超過 ' }, { number: '10,000' }, { text: ' 元、' }, { number: ' 2 秒 ' }, { text: '、' }, { number: '一萬' }, { text: '，見 ' }, { plain: '§7.4' }, { plain: 'D405' }, { text: ' 和 ' }, { pending: { type: 'id', id: ID } },
		])
		expect(parsed.lookalikes).toEqual([])
	})

	it('keeps lookalikes as text with a hint: other case, spaces, zero-width or full-width characters, no closing braces, blank or braced text', () => {
		const texts = ['{{Number:5}}', '{{ number:5}}', '{{num​ber:5}}', '{{number：5}}', '｛｛plain:D1}}', '{{PLAIN:D1}}', '{{number:5', '{{number:}}', '{{plain:  }}', '{{number:\u200B}}', '{{number:{5}}}']
		for (const text of texts) {
			const parsed = parseFragmentString(`前 ${text} 後`, statementSyntax)
			expect(parsed.pieces, text).toEqual([{ text: `前 ${text} 後` }])
			expect(parsed.lookalikes.map(item => item.marker), text).toEqual([text.toLowerCase().includes('plain') ? 'plain' : 'number'])
		}
		// 換行不在原文裡：照文字存。
		expect(parseFragmentString('{{number:1\n2}}', statementSyntax)).toMatchObject({ pieces: [{ text: '{{number:1\n2}}' }], lookalikes: [{ marker: 'number' }] })
		// 長度上限和 `{{ref:` 相同（128 個字元）。
		expect(parseFragmentString(`{{number:${'9'.repeat(128)}}}`, statementSyntax).pieces).toEqual([{ number: '9'.repeat(128) }])
		expect(parseFragmentString(`{{number:${'9'.repeat(129)}}}`, statementSyntax)).toMatchObject({ pieces: [{ text: `{{number:${'9'.repeat(129)}}}` }], lookalikes: [{ marker: 'number' }] })
	})

	it('keeps a valid marker as text with a hint where the fragments are not allowed, and {{value:…}} in a statement with a hint that names {{number:…}}', () => {
		for (const place of [syntax, { ...syntax, valueMarkers: true }]) {
			const parsed = parseFragmentString('上限 {{number:100}}，見 {{plain:D1}}', place)
			expect(parsed.pieces).toEqual([{ text: '上限 {{number:100}}，見 {{plain:D1}}' }])
			expect(parsed.lookalikes.map(item => [item.marker, item.reason])).toEqual([['number', 'only a Rule\'s statement holds a number or a plain-text fragment'], ['plain', 'only a Rule\'s statement holds a number or a plain-text fragment']])
		}
		const value = parseFragmentString('超過 {{value:total}} 和 {{ Value:x}}', statementSyntax)
		expect(value.pieces).toEqual([{ text: '超過 {{value:total}} 和 {{ Value:x}}' }])
		expect(value.lookalikes.map(item => item.marker)).toEqual(['value', 'value'])
		// 名詞的 `definition`、決策表的 `why` 裡的 `{{value:` 照舊：文字，沒有提示。
		expect(parseFragmentString('{{value:total}}', syntax)).toEqual({ pieces: [{ text: '{{value:total}}' }], lookalikes: [] })
		// Scenario 的步驟照舊認 `{{value:…}}`。
		expect(parseFragmentString('{{value:total}}', { ...syntax, valueMarkers: true }).pieces).toEqual([{ valueName: 'total' }])
	})

	it('writes a statement given as text through the batch, and answers the hints without refusing', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const written = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'f' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '總額超過 {{number:10,000}} 要審核（{{plain:§7.4}}），{{Number:5}} 和 {{value:total}} 照文字。' } },
			{ op: 'create', kind: 'noun', alias: 'tmp:n', data: { key: 'limit', title: '上限', definition: '上限是 {{number:100}}。' } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 'S', when: ['買 {{number:3 件}}'], then: [{ text: '見 {{plain:D1}}' }], demonstrates: ['tmp:f'] } },
		])
		const ids = written.aliases
		expect((await stored(engine, 'rule', ids['tmp:r']!)).statement).toEqual([{ text: '總額超過 ' }, { number: '10,000' }, { text: ' 要審核（' }, { plain: '§7.4' }, { text: '），{{Number:5}} 和 {{value:total}} 照文字。' }])
		expect((await stored(engine, 'noun', ids['tmp:n']!)).definition).toEqual([{ text: '上限是 {{number:100}}。' }])
		expect(await stored(engine, 'scenario', ids['tmp:s']!)).toMatchObject({ when: [{ text: [{ text: '買 {{number:3 件}}' }] }], then: [{ text: [{ text: '見 {{plain:D1}}' }] }] })
		expect(written.diagnostics.map(item => [item.code, item.level, item.kind, item.path])).toEqual([
			['semantic.text_looks_like_ref', 'advisory', 'information', '/operations/1/data/statement'],
			['semantic.text_looks_like_ref', 'advisory', 'information', '/operations/1/data/statement'],
			['semantic.text_looks_like_ref', 'advisory', 'information', '/operations/2/data/definition'],
			['semantic.text_looks_like_ref', 'advisory', 'information', '/operations/3/data/when/0'],
			['semantic.text_looks_like_ref', 'advisory', 'information', '/operations/3/data/then/0/text'],
		])
		expect(written.diagnostics[1]!.message).toContain('{{number:')
		// 決策表的 `why` 寫成字串：合法的標記也照文字存並附提示。
		const table = { key: 'payTable', inputs: ['paymentMethod'], outputs: [{ key: 'allowed', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'card', when: { paymentMethod: 'card' }, then: { allowed: true }, why: '見 {{plain:D1}}' }, { key: 'cod', when: { paymentMethod: 'cashOnDelivery' }, then: { allowed: false } }] }
		const tabled = await write(engine, [...ORDER_NOUNS, { op: 'create', kind: 'rule', alias: 'tmp:t', data: { parent: 'tmp:order', statement: '付款方式決定能不能下單。', decisionTable: table } }])
		const rules = ((await stored(engine, 'rule', tabled.aliases['tmp:t']!)).decisionTable as JsonObject).rules as JsonObject[]
		expect(rules.map(rule => rule.why).filter(why => why !== undefined)).toEqual([[{ text: '見 {{plain:D1}}' }]])
		expect(tabled.diagnostics.map(item => item.code)).toEqual(['semantic.text_looks_like_ref'])
	})
})

describe('display of number and plain-text fragments (c; 21 §2「顯示」, D258, D413)', () => {
	const marked = [{ text: '總額超過 ' }, { number: '10,000' }, { text: ' 要審核（' }, { plain: '§7.4' }, { text: '）。\n第二行' }]
	const unmarked = [{ text: '總額超過 10,000 要審核（§7.4）。\n第二行' }]

	it('shows the text as written: the display string, the plain text and the first-line label are the same marked or not', () => {
		const resolve = () => ({ display: '?' })
		expect(displayFragments(marked, resolve).text).toBe(displayFragments(unmarked, resolve).text)
		// 讀取的片段陣列照存放的原樣，不加輸出欄位。
		expect(displayFragments(marked, resolve).fragments).toEqual(marked)
		expect(fragmentsPlainText(marked)).toBe(fragmentsPlainText(unmarked))
		expect(ruleLabel(marked, () => undefined, () => '')).toBe('總額超過 10,000 要審核（§7.4）。')
		expect(ruleLabel(marked, () => undefined, () => '')).toBe(ruleLabel(unmarked, () => undefined, () => ''))
	})

	it('reads, outlines and searches by the text as written, shows it when the Rule is referred to, and writes back what it read unchanged', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const written = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'f' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '總額超過 {{number:10,000}} 要審核（{{plain:§7.4}}）。' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:see', data: { parent: 'tmp:f', statement: [{ text: '另見 ' }, { ref: 'tmp:r' }] } },
		])
		const id = written.aliases['tmp:r']!
		const view = (await readSemanticNodeById(engine, id)).view!
		expect(view.node.statementText).toBe('總額超過 10,000 要審核（§7.4）。')
		expect(view.node.data.statement).toEqual([{ text: '總額超過 ' }, { number: '10,000' }, { text: ' 要審核（' }, { plain: '§7.4' }, { text: '）。' }])
		const outline = await semanticOutline(engine, { kinds: ['feature'] })
		expect(outline.entries[0]!.rules!.map(rule => rule.statement)).toEqual(['總額超過 10,000 要審核（§7.4）。', '另見 總額超過 10,000 要審核（§7.4）。'])
		// 搜尋照原文比對，跨片段也找得到。
		expect((await searchSemanticNodes(engine, { query: '10,000', kinds: ['rule'] })).matches.map(match => match.id).sort()).toEqual([id, written.aliases['tmp:see']!].sort())
		expect((await searchSemanticNodes(engine, { query: '超過 10,000 要審核（§7.4', kinds: ['rule'] })).matches.map(match => match.label)).toContain('總額超過 10,000 要審核（§7.4）。')
		// 原樣寫回：沒有東西被寫入。
		const again = await write(engine, [{ op: 'update', id, data: view.node.data }], { [id]: view.resource.revision })
		expect(again.resources).toEqual([])
		expect(await revisionOf(engine, 'rule', id)).toBe(view.resource.revision)
	})
})

describe('a number "appears in" literals (d; 11 §6「出現在裡面」, D359, D369, D413)', () => {
	const literals = (...values: string[]) => new Set(values)

	it('extracts every number after NFKC, with a comma as a thousands separator only in groups of three', () => {
		const values = (raw: string) => numbersIn(raw).map(item => item.value)
		expect(values('30,000')).toEqual(['30000'])
		expect(values('３０，０００')).toEqual(['30000'])
		expect(values('1,234,567.50 元')).toEqual(['1234567.5'])
		expect(values('1,2')).toEqual(['1', '2'])
		expect(values('1,0000')).toEqual(['1', '0'])
		expect(values('007')).toEqual(['7'])
		expect(values('2.50')).toEqual(['2.5'])
		expect(values('3 到 5 件')).toEqual(['3', '5'])
		expect(values('一萬')).toEqual([])
		// 沒有整數部分的小數；多個小數點時前面的先成一個數字。
		expect(values('.5 和 ．25')).toEqual(['0.5', '0.25'])
		expect(values('1.5.2')).toEqual(['1.5', '2'])
		expect(numbersIn('30%')).toEqual([{ value: '30', percent: true, negative: false }])
		expect(numbersIn('３０％')).toEqual([{ value: '30', percent: true, negative: false }])
		expect(numbersIn('-5 度')).toEqual([{ value: '5', percent: false, negative: true }])
	})

	it('compares by mathematical value; a percentage matches x or x ÷ 100; every number has to match; units and currency are not compared', () => {
		expect(numberAppears('30,000', literals('30000'))).toBe(true)
		expect(numberAppears('３０，０００ 元', literals('30000'))).toBe(true)
		expect(numberAppears('30000.00', literals('30000'))).toBe(true)
		expect(numberAppears('30,000', literals('29999'))).toBe(false)
		expect(numberAppears('2 秒', literals('2'))).toBe(true)
		expect(numberAppears('NT$1,000', literals('1000'))).toBe(true)
		expect(numberAppears('30%', literals('30'))).toBe(true)
		expect(numberAppears('30%', literals('0.3'))).toBe(true)
		expect(numberAppears('2.5%', literals('0.025'))).toBe(true)
		expect(numberAppears('30%', literals('3'))).toBe(false)
		expect(numberAppears('30', literals('0.3'))).toBe(false)
		// 每一個數字都比得到才算。
		expect(numberAppears('3 到 5 件', literals('3', '5'))).toBe(true)
		expect(numberAppears('3 到 5 件', literals('3'))).toBe(false)
		// 取不出數字的原文算沒有出現。
		expect(numberAppears('一萬', literals('10000'))).toBe(false)
		// 前面緊接著負號的數字，和正的、負的字面值都算相同；沒有負號的不和負的字面值相同。
		expect(numberAppears('-5 度', literals('-5'))).toBe(true)
		expect(numberAppears('3-5', literals('3', '5'))).toBe(true)
		expect(numberAppears('5 度', literals('-5'))).toBe(false)
	})

	it('collects integer, decimal and money literals of the linked Predicate, the formulas and Predicates it uses, and the anchor\'s assume; not enum or other literals', () => {
		const [L, S, P, Q, F, N] = ['a', 'b', 'c', 'd', 'e', 'f'].map(letter => `019b0000-0000-7000-8000-00000000000${letter}`) as [string, string, string, string, string, string]
		const definitions = new Map<string, { kind: 'formula' | 'predicate'; deleted: boolean; element: JsonObject }>([
			[P, { kind: 'predicate', deleted: false, element: { predicate: { predicate: { op: 'all', args: [{ op: 'gte', args: [{ noun: N }, { formula: F }] }, { predicate: Q }] } } } }],
			[Q, { kind: 'predicate', deleted: false, element: { predicate: { predicate: { op: 'lte', args: [{ noun: N }, { literal: { type: 'decimal', value: '0.30' } }] } } } }],
			[F, { kind: 'formula', deleted: false, element: { formula: { expression: { op: 'add', args: [{ literal: { type: 'money', currency: 'TWD', value: '30000' } }, { literal: { type: 'integer', value: '2', unit: { s: 1 } } }, { literal: { type: 'enum', value: N } }] } } } }],
		])
		const world = { definition: (id: string) => definitions.get(id) as never }
		const anchors = [{ lifecycleId: L, state: S, kind: 'invariant', predicate: P, assume: { op: 'gte', args: [{ noun: N }, { literal: { type: 'integer', value: '7' } }] } }]
		expect([...linkedLiterals({ anchors }, world)].sort()).toEqual(['0.3', '2', '30000', '7'])
		// 非 invariant 的錨點、沒有 `predicate` 的 invariant 錨點不連到任何 Predicate。
		expect([...linkedLiterals({ anchors: [{ lifecycleId: L, event: S, kind: 'data' }, { lifecycleId: L, state: S, kind: 'invariant' }] }, world)]).toEqual([])
		// 連到的不是 Predicate、不存在或已軟刪除：這個錨點連同它的 `assume` 不算（D384）。
		expect([...linkedLiterals({ anchors: [{ ...anchors[0]!, predicate: F }] }, world)]).toEqual([])
		expect([...linkedLiterals({ anchors: [{ ...anchors[0]!, predicate: L }] }, world)]).toEqual([])
		definitions.set(P, { ...definitions.get(P)!, deleted: true })
		expect([...linkedLiterals({ anchors }, world)]).toEqual([])
		definitions.set(P, { ...definitions.get(P)!, deleted: false })
		// 遞移用到的定義已軟刪除或不存在：跳過那一個，其餘照算；互相用到的定義不會讓收集停不下來。
		definitions.set(F, { ...definitions.get(F)!, deleted: true })
		expect([...linkedLiterals({ anchors }, world)].sort()).toEqual(['0.3', '7'])
		definitions.set(F, { ...definitions.get(F)!, deleted: false })
		const q = definitions.get(Q)!
		definitions.set(Q, { ...q, element: { predicate: { predicate: { op: 'all', args: [(q.element.predicate as JsonObject).predicate as JsonObject, { predicate: P }] } } } })
		expect([...linkedLiterals({ anchors }, world)].sort()).toEqual(['0.3', '2', '30000', '7'])
		// 整條 Rule 的結果：出現的不提示，沒出現的列出來。
		const statement = [{ text: '總額滿 ' }, { number: '30,000 元' }, { text: '、費率不超過 ' }, { number: '30%' }, { text: '，' }, { number: '5 天' }, { text: '內、' }, { number: '一萬' }, { text: '以下。' }]
		expect(ruleNormalization({ statement, anchors }, world)).toEqual({ structured: ['anchor'], hint: true, unchecked: ['5 天', '一萬'] })
		expect(ruleNormalization({ statement: statement.slice(0, 4), anchors }, world)).toEqual({ structured: ['anchor'] })
	})
})

/** 付款：draft → awaitingPayment → paid／rejected。 */
const PAYMENT: LegacyLifecycleInput = {
	subject: { title: '付款', summary: '訂單的付款狀態。' },
	model: { kind: 'fsm', id: 'payment', initial: 'draft', states: { draft: { on: { submit: 'awaitingPayment' } }, awaitingPayment: { on: { paymentAccepted: 'paid', paymentRejected: 'rejected' } }, paid: {}, rejected: {} } },
	events: { paymentAccepted: { condition: true }, paymentRejected: { condition: true } },
}

const hintsOf = (report: CoverageReport) => new Map(report.findings.filter(finding => finding.code === NORMALIZATION_HINT_CODE).map(finding => [finding.nodeId, finding]))

describe('the normalization hint on written Rules (d, f; 11 §6「提示的條件」, D384, D413)', () => {
	/** 訂單的名詞和公式（`freeShipping`：折扣後金額 ≥ 1000 元）、付款的 Lifecycle，和各種只有錨點的 Rule。 */
	async function workspace() {
		const { engine } = await expressionWorkspace(cleanup)
		const anchored = (alias: string, statement: unknown, anchor: JsonObject): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:order', statement, anchors: [{ lifecycleId: 'tmp:payment', ...(anchor.event === undefined ? { state: 'awaitingPayment' } : {}), ...anchor }] } })
		const linked = { kind: 'invariant', predicate: 'freeShipping' }
		const { aliases: ids } = await write(engine, [
			...ORDER_NOUNS,
			...ORDER_RULES,
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:payment', data: keyViewOf(PAYMENT) },
			// 門檻寫成常數的公式，Predicate 沿公式用到它（遞移）。
			{ op: 'create', kind: 'rule', alias: 'tmp:review', data: { parent: 'tmp:order', statement: '大額訂單要人工審核。', expression: {
				formulas: { reviewThreshold: { title: '審核門檻', type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { literal: { type: 'money', currency: 'TWD', value: '30000' } } } },
				predicates: { needsReview: { title: '要審核', predicate: { op: 'gte', args: [{ formula: 'subtotal' }, { formula: 'reviewThreshold' }] } } },
			} } },
			anchored('tmp:match', '等待付款時，折扣後金額滿 {{number:1,000 元}}免運。', linked),
			anchored('tmp:fullWidth', '等待付款時，折扣後金額滿 {{number:１，０００}} 元免運。', linked),
			anchored('tmp:other', '等待付款時，折扣後金額滿 {{number:999 元}}免運。', linked),
			anchored('tmp:transitive', '等待付款時，小計滿 {{number:30,000}} 要審核。', { kind: 'invariant', predicate: 'needsReview' }),
			anchored('tmp:assume', '等待付款時，折價券至少 {{number:50 元}}的訂單滿 {{number:1000}} 免運。', { ...linked, assume: { op: 'gte', args: [{ noun: 'coupon' }, { literal: { type: 'money', currency: 'TWD', value: '50' } }] } }),
			anchored('tmp:dataAnchor', '送出之後 {{number:30 分鐘}}內要付款。', { kind: 'data', event: 'submit' }),
			anchored('tmp:noPredicate', '等待付款時最多 {{number:3}} 次重試。', { kind: 'invariant' }),
			// 自己有 Predicate 的 Rule：不提示（數值片段再多也一樣）。
			{ op: 'create', kind: 'rule', alias: 'tmp:own', data: { parent: 'tmp:order', statement: '折價券超過 {{number:500 元}}要主管核准。', expression: { predicates: { bigCoupon: { predicate: { op: 'gt', args: [{ noun: 'coupon' }, { literal: { type: 'money', currency: 'TWD', value: '777' } }] } } } } } },
			// 既有資料的寫法：文字裡有數字、沒有數值片段。
			{ op: 'create', kind: 'rule', alias: 'tmp:legacy', data: { parent: 'tmp:order', statement: '客服在 2 個工作天內回覆，最多 3 次，折扣 30%。' } },
		])
		return { engine, ids }
	}

	it('hints only number fragments that nothing checks, and lists them; a number in the linked Predicate, its formulas or the assume is checked', async () => {
		const { engine, ids } = await workspace()
		const report = await computeCoverage(await indexOf(engine))
		const hints = hintsOf(report)
		const hinted = (alias: string) => hints.has(ids[alias]!)
		expect(['tmp:match', 'tmp:fullWidth', 'tmp:transitive', 'tmp:assume', 'tmp:own', 'tmp:legacy', 'tmp:subtotal', 'tmp:shipping', 'tmp:review'].filter(hinted)).toEqual([])
		expect(['tmp:other', 'tmp:dataAnchor', 'tmp:noPredicate'].filter(alias => !hinted(alias))).toEqual([])
		const row = (alias: string) => report.rows.find(item => item.nodeId === ids[alias])!.normalization
		expect(row('tmp:other')).toEqual({ structured: ['anchor'], hint: true, unchecked: ['999 元'] })
		expect(row('tmp:dataAnchor')).toEqual({ structured: ['anchor'], hint: true, unchecked: ['30 分鐘'] })
		expect(row('tmp:match')).toEqual({ structured: ['anchor'] })
		expect(hints.get(ids['tmp:other']!)).toMatchObject({ kind: 'information', path: '/statement' })
		expect(hints.get(ids['tmp:other']!)!.message).toContain('"999 元"')
		// (f) 沒有數值片段的既有資料沒有提示；分子、分母照 D402。
		expect(row('tmp:legacy')).toEqual({ structured: [] })
		expect(report.summary.normalization).toMatchObject({ hints: 3, notNeeded: 0 })
	})

	it('hints again when the Rule that holds the linked Predicate is soft-deleted (D384)', async () => {
		const { engine, ids } = await workspace()
		await softDelete(engine, 'rule', ids['tmp:shipping']!)
		const report = await computeCoverage(await indexOf(engine))
		expect(report.rows.find(item => item.nodeId === ids['tmp:match'])!.normalization).toEqual({ structured: ['anchor'], hint: true, unchecked: ['1,000 元'] })
		expect(report.rows.find(item => item.nodeId === ids['tmp:assume'])!.normalization).toEqual({ structured: ['anchor'], hint: true, unchecked: ['50 元', '1000'] })
	})
})

describe('unmarked numbers (e; 11 §6「沒有標示的數字」, D402, D413)', () => {
	it('lists each run of digits once, with inner commas and decimal points and a trailing percent sign; full-width counts; ID-like strings are skipped', () => {
		const texts = (text: string) => unmarkedNumbers(text).map(item => item.text)
		expect(texts('超過 10,000 元、2.5 秒、30%、５折、１０％ 和 x%')).toEqual(['10,000', '2.5', '30%', '５', '１０％', '%'])
		expect(texts('23 §3 第 1 點，D124、D132')).toEqual(['23', '3', '1', '124', '132'])
		expect(texts('超過一萬')).toEqual([])
		expect(texts(`照 ${ID} 的第 2 點`)).toEqual(['2'])
		expect(unmarkedNumbers('a 12 b')).toEqual([{ start: 2, text: '12' }])
		// 只看文字片段；標了「不需要正規化」的 Rule 不列。
		const statement = [{ text: '見 ' }, { plain: 'D405' }, { text: '，超過 ' }, { number: '10,000' }, { text: ' 或 3 次' }, { ref: ID }]
		expect(statementUnmarkedNumbers({ statement })).toEqual([{ fragment: 4, numbers: [{ start: 3, text: '3' }] }])
		expect(statementUnmarkedNumbers({ statement, normalizationNotNeeded: true })).toEqual([])
	})

	it('is a validate information per text fragment that blocks nothing; not for a deleted or normalizationNotNeeded Rule, a noun definition or a Scenario step; the Rule read lists it and readiness does not', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const { aliases: ids } = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'f' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: [{ text: '超過 10,000 元（' }, { plain: '§7.4' }, { text: '）或 ' }, { number: '3 次' }, { text: '以上、30% 以內。' }] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:clean', data: { parent: 'tmp:f', statement: '超過 {{number:10,000}} 元（{{plain:§7.4}}）。' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:notNeeded', data: { parent: 'tmp:f', statement: '回應時間在 2 秒內。', normalizationNotNeeded: true } },
			{ op: 'create', kind: 'rule', alias: 'tmp:deleted', data: { parent: 'tmp:f', statement: '最多 5 次。' } },
			{ op: 'create', kind: 'noun', alias: 'tmp:n', data: { key: 'limit', title: '上限', definition: '上限是 100。' } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 'S', when: ['買 3 件'], then: ['免運'], demonstrates: ['tmp:f'] } },
		])
		await softDelete(engine, 'rule', ids['tmp:deleted']!)
		const diagnostics = await validate(engine)
		const unmarked = diagnostics.filter(item => item.code === UNMARKED_NUMBER_CODE)
		expect(unmarked.map(item => [item.level, item.kind, item.node, item.path])).toEqual([
			['advisory', 'information', ids['tmp:r'], '/statement/0/text'],
			['advisory', 'information', ids['tmp:r'], '/statement/4/text'],
		])
		expect(unmarked[0]!.message).toContain('"10,000"')
		expect(unmarked[1]!.message).toContain('"30%"')
		expect(blocksMerge(diagnostics)).toEqual([])
		// Rule 的讀取帶同一份（Workbench 的 Rule 檢視列出來）；沒有的時候沒有這個欄位。
		expect((await readSemanticNodeById(engine, ids['tmp:r']!)).view!.unmarkedNumbers).toEqual([{ fragment: 0, numbers: [{ start: 3, text: '10,000' }] }, { fragment: 4, numbers: [{ start: 3, text: '30%' }] }])
		for (const alias of ['tmp:clean', 'tmp:notNeeded', 'tmp:deleted', 'tmp:n', 'tmp:s']) expect(Object.hasOwn((await readSemanticNodeById(engine, ids[alias]!)).view!, 'unmarkedNumbers'), alias).toBe(false)
		// `readiness` 不列（只收正規化的提示，D402 第 5 點）；覆蓋的診斷裡也沒有。
		const report = await computeCoverage(await indexOf(engine))
		expect(report.findings.some(finding => finding.code === UNMARKED_NUMBER_CODE)).toBe(false)
		const { readiness } = computeHandoffReadiness({
			source: { branch: 'main' },
			expansion: { scope: { id: ids['tmp:f']!, kind: 'feature' }, nodes: report.rows.map(row => ({ id: row.nodeId, kind: 'rule', role: 'scope' })), references: [], stories: [], fixtures: [], lifecycles: [], nouns: [], definitions: [] } as never,
			pinned: { gitCommit: 'x', nodes: [], resources: [] } as never,
			diagnostics: diagnostics as never,
			coverage: report,
			threads: [],
		})
		expect([...readiness.advisory, ...readiness.blocking].some(entry => entry.finding.code === UNMARKED_NUMBER_CODE)).toBe(false)
	})
})

describe('the statements of the W-06 slice (g; w06-record §7)', () => {
	// specdesk-spec（9f6aec4）裡只有錨點的 4 條 Rule 的 statement，逐字。數字都是引用（章節、第幾點、D 編號），不是業務數字。
	const STATEMENTS = {
		draft: ['開啟的變更集一開始是草稿；作者標成可以審查之後才能核准，這是單向的，之後再寫入也不會回到草稿（', '23 §3 第 1 點，D124、D132、D145', '）。'],
		invalidate: ['寫入和解衝突讓已給出的核准全部作廢；沒有衝突的同步不會（', '22 §2.1，D124、D133、D182', '）。改目標分支也會讓核准和影響確認全部作廢（', '23 §3 第 6 點、D182', '），這一塊沒有寫改目標。'],
		push: ['push 成功就是已 merge；暫時性的拒絕在平台內重試，重試用完或被權限、分支保護拒絕就退回、變更集維持開啟；結果不明時寫入一律擋住、不能撤回核准，重按 merge 再推同一個 commit，由之後的 fetch 判定有沒有落地（', '23 §5 第 2、5 點，D183、D206、D212、D237', '）。'],
		abandon: ['建立者或有 changeset.merge 權限的人可以放棄變更集；放棄是終點，只有在 merge 結果不明時放棄、之後確認已經落地的，改成已 merge（', '23 §3 第 1 點，D132、D219', '）。'],
	} as const
	const EXPECTED = {
		draft: ['23', '3', '1', '124', '132', '145'],
		invalidate: ['22', '2.1', '124', '133', '182', '23', '3', '6', '182'],
		push: ['23', '5', '2', '5', '183', '206', '212', '237'],
		abandon: ['23', '3', '1', '132', '219'],
	}
	const anchors = [{ lifecycleId: 'tmp:payment', state: 'awaitingPayment', kind: 'invariant' }]

	async function workspace(statement: (parts: readonly string[]) => unknown) {
		const { engine } = await expressionWorkspace(cleanup)
		const { aliases: ids } = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '變更集', summary: '開、寫、merge' } },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:payment', data: keyViewOf(PAYMENT) },
			...Object.entries(STATEMENTS).map(([name, parts]): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${name}`, data: { parent: 'tmp:f', statement: statement(parts), anchors } })),
		])
		return { engine, ids }
	}

	it('gives the four anchor-only Rules no hint, and lists the cited numbers as unmarked', async () => {
		const { engine, ids } = await workspace(parts => parts.join(''))
		const report = await computeCoverage(await indexOf(engine))
		expect(hintsOf(report).size).toBe(0)
		expect(report.summary.normalization).toEqual({ counted: 4, structured: 4, notNeeded: 0, hints: 0 })
		const unmarked = (await validate(engine)).filter(item => item.code === UNMARKED_NUMBER_CODE)
		expect(unmarked.map(item => item.node).sort()).toEqual(Object.keys(STATEMENTS).map(name => ids[`tmp:${name}`]!).sort())
		for (const [name, expected] of Object.entries(EXPECTED)) {
			const listed = (await readSemanticNodeById(engine, ids[`tmp:${name}`]!)).view!.unmarkedNumbers!
			expect(listed.flatMap(item => item.numbers.map(number => number.text)), name).toEqual(expected)
		}
	})

	it('lists nothing once the citations are marked as plain text, with the same display string', async () => {
		// 引用（括號裡的章節和 D 編號）標成純文字片段。
		const { engine, ids } = await workspace(parts => parts.map((part, index) => index % 2 === 1 ? `{{plain:${part}}}` : part).join(''))
		expect((await validate(engine)).filter(item => item.code === UNMARKED_NUMBER_CODE)).toEqual([])
		expect(hintsOf(await computeCoverage(await indexOf(engine))).size).toBe(0)
		for (const [name, parts] of Object.entries(STATEMENTS)) {
			const view = (await readSemanticNodeById(engine, ids[`tmp:${name}`]!)).view!
			expect(view.node.statementText, name).toBe(parts.join(''))
			expect(Object.hasOwn(view, 'unmarkedNumbers'), name).toBe(false)
		}
	})
})

describe('the digest of a Rule (h; 11 §6「digest」, D339, D412, D413)', () => {
	async function digestOf(engine: FileNativePersistence, id: string): Promise<string> {
		clearDerivedIndexCache()
		return pinDigestOf(await indexOf(engine), PRODUCT_IMPACT_POLICY, id)!
	}

	it('changes when text is re-marked as a number or as plain text, though the display string stays the same', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const { aliases: ids } = await write(engine, [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'f' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '超過 10,000 元（§7.4）。' } },
		])
		const id = ids['tmp:r']!
		const rewrite = async (statement: string) => {
			const view = (await readSemanticNodeById(engine, id)).view!
			await write(engine, [{ op: 'update', id, data: { ...view.node.data, statement } }], { [id]: view.resource.revision })
			expect((await readSemanticNodeById(engine, id)).view!.node.statementText).toBe('超過 10,000 元（§7.4）。')
			return digestOf(engine, id)
		}
		const text = await digestOf(engine, id)
		const number = await rewrite('超過 {{number:10,000}} 元（§7.4）。')
		const plain = await rewrite('超過 {{number:10,000}} 元（{{plain:§7.4}}）。')
		const swapped = await rewrite('超過 {{plain:10,000}} 元（{{plain:§7.4}}）。')
		expect(new Set([text, number, plain, swapped]).size).toBe(4)
		expect(await rewrite('超過 10,000 元（§7.4）。')).toBe(text)
	})
})
