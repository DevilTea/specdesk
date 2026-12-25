import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, onTestFinished } from 'vitest'

import enUS from '../app/i18n/locales/en-US.json'
import zhTW from '../app/i18n/locales/zh-TW.json'
import { patternText, visibleText } from '../app/utils/spec-pattern'
import type { JsonObject } from '../src/domain/validation'
import { buildHandoffContext, handoffContentReader } from '../src/platform/handoff/context'
import { computeImpact } from '../src/platform/impact/impact'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { blocksMerge } from '../src/platform/derived-index/validate'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches } from '../src/platform/semantic/coverage'
import { evaluateInIndex, listNames } from '../src/platform/semantic/expression-reads'
import { CHECK_LIMITS_DEFAULT, setCheckLimits } from '../src/platform/semantic/check-limits'
import { exportGherkin } from '../src/platform/semantic/gherkin'
import { clearNameCache } from '../src/platform/semantic/names'
import { NOUN_TYPE_INVALID, validateNounType } from '../src/platform/semantic/noun-type'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { ruleSpecMutation } from '../src/platform/semantic/spec-mutation'
import { typePatterns } from '../src/platform/semantic/text-patterns'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusal, refusalOf, stored, validate, write } from './support/expressions'

// 驗收依據（補格式組 1 的基本文字，docs/plan/phase-1.md「補格式」；設計 docs/rfc/research/logic-extension.md §5、§1.6、§2.4、§15；D497 (1)、D500、D472、D485）：
// (1) 名詞和公式的 text 型別可以有 `pattern`；不收的寫法是 A 級（寫入拒絕，說明在哪裡），沒有文字同時符合 `pattern` 和 `maxLength` 是 B 級（寫得進去，擋 merge）。
// (2) `matches`、`foldCase` 和文字照碼位的先後：存放、讀回再寫不變；試算、例子列、範例資料和由名詞產生的 JSON Schema 用同一個意思。
// (3) 自家規格 58、63、389 這類「key 是小寫開頭的 camelCase」、93「比對名稱不分大小寫」、43「照碼位的先後」寫得成格式，例子列相符，改錯一處抓得到。
// (4) 檢查：樣式的 mutant 和拿掉 `foldCase` 沒有例子抓到時是「例子太弱」，附分得出來的例子列；證明不推兩個樣式之間的關係。
// (5) 決策表照舊不收 text，先用 Predicate 變成 boolean。
// (6) 讀取、交接附上樣式的說明和例子，以及 Unicode 資料的版本（D500）；Workbench 用兩種語言寫成一句話。
// (7) 型別相同（D485）看樣式的寫法；改樣式會傳到用它的節點（Impact）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const KEY = '[a-z][A-Za-z0-9]*'
const noun = (key: string, title: string, type: unknown, rest: JsonObject = {}): JsonObject => ({ key, title, definition: `${title}。`, type, ...rest }) as JsonObject
const fold = (arg: unknown, letters: string) => ({ op: 'foldCase', arg, letters })

/** 樣式用一種語言寫成的句子。 */
const say = (catalog: unknown, pattern: string): string => patternText(typePatterns({ type: 'text', pattern })[0]!.part, (key, params = {}) => {
	const found = key.split('.').reduce<unknown>((value, segment) => (value as Record<string, unknown> | undefined)?.[segment], catalog)
	if (typeof found !== 'string') throw new Error(`no copy for ${key}`)
	return found.replaceAll(/\{(\w+)\}/gu, (_, name: string) => String(params[name]))
})

const NOUNS: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'noun', alias: 'tmp:newKey', data: noun('newKey', '新的 key', { type: 'text', maxLength: 64 }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:goodKey', data: noun('goodKey', '合格的 key', { type: 'text', pattern: KEY, maxLength: 64 }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:definitions', data: noun('definitions', '現有的定義', { type: 'list', identity: 'key', maxItems: 3, fields: [{ key: 'key', type: { type: 'text', pattern: KEY } }] }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:other', data: noun('otherKey', '另一個 key', { type: 'text' }) },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '名稱', summary: '名稱的規則。' } },
]
const RULE: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: 'key 是小寫字母開頭的 camelCase，不分大小寫不能重複。', expression: { predicates: {
	keyIsWellFormed: { title: 'key 的寫法正確', predicate: { op: 'matches', args: [{ noun: 'newKey' }], pattern: KEY } },
	keyIsFree: { title: 'key 沒有用過', predicate: { op: 'not', args: [{ op: 'exists', list: 'definitions', holds: { op: 'eq', args: [fold({ field: 'key' }, 'ascii'), fold({ noun: 'newKey' }, 'ascii')] } }] } },
	sameWord: { title: '同一個字', predicate: { op: 'eq', args: [fold({ noun: 'newKey' }, 'unicode'), fold({ noun: 'otherKey' }, 'unicode')] } },
	comesFirst: { title: '排在前面', predicate: { op: 'lt', args: [{ noun: 'newKey' }, { noun: 'otherKey' }] } },
} } } }

async function workspace(extra: readonly SemanticOperation[] = []) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...NOUNS, RULE, ...extra])
	return { engine, ids: result.aliases }
}
const row = (values: JsonObject, expect: JsonObject): JsonObject => ({ source: 'requirement', values, expect })
const scenario = (rows: readonly JsonObject[], columns: JsonObject = { inputs: ['newKey'], expects: ['keyIsWellFormed'] }): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '命名', given: ['key 是 {{value:newKey}}'], when: ['儲存'], then: ['看到結果'], demonstrates: ['tmp:r'], examples: { ...columns, rows: [...rows] } } })

describe('text types with a pattern (acceptance 1; D497, D472)', () => {
	it('refuses a pattern it does not support (A) and says where, and reports a type no text fits (B)', async () => {
		expect(validateNounType({ type: 'text', pattern: KEY, maxLength: 64 })).toEqual([])
		const storage = (type: unknown) => validateNounType(type, '/type', 'storage').map(issue => [issue.code, issue.path])
		expect(storage({ type: 'text', pattern: '^a' })).toEqual([[NOUN_TYPE_INVALID, '/type/pattern']])
		expect(storage({ type: 'text', pattern: 5 })).toEqual([[NOUN_TYPE_INVALID, '/type/pattern']])
		expect(storage({ type: 'integer', pattern: 'a' })).toEqual([[NOUN_TYPE_INVALID, '/type/pattern']])
		expect(storage({ type: 'list', fields: [{ id: '01a2b3c4-0000-7000-8000-000000000001', key: 'k', type: { type: 'text', pattern: '(?=a)' } }] })).toEqual([[NOUN_TYPE_INVALID, '/type/fields/0/type/pattern']])
		expect(storage({ type: 'text', pattern: 'a{3}', maxLength: 2 })).toEqual([])
		expect(validateNounType({ type: 'text', pattern: 'a{3}', maxLength: 2 }).map(issue => issue.path)).toEqual(['/type'])

		const { engine, ids } = await workspace([{ op: 'create', kind: 'noun', alias: 'tmp:none', data: noun('none', '沒有值', { type: 'text', pattern: 'a{3}', maxLength: 2 }) }])
		const found = (await validate(engine)).filter(item => item.node === ids['tmp:none'])
		expect(found.map(item => [item.level, item.code, item.path])).toEqual([['error', NOUN_TYPE_INVALID, '/type']])
		expect(blocksMerge(found).length).toBe(1)
		const refused = await refusalOf(write(engine, [{ op: 'create', kind: 'noun', data: noun('bad', '錯的', { type: 'text', pattern: 'a$' }) }]))
		expect(refused.map(item => [item.code, item.path])).toEqual([[NOUN_TYPE_INVALID, '/operations/0/data/type/pattern']])
		expect(refused[0]!.message).toContain('leave out ^ and $')
	})

	it('refuses the same patterns in matches, and foldCase without letters', async () => {
		const { engine, ids } = await workspace()
		const rule = (predicate: unknown): SemanticOperation => ({ op: 'create', kind: 'rule', data: { parent: ids['tmp:f']!, statement: 'R。', expression: { predicates: { p: { predicate } } } } as JsonObject })
		expect(await refusal(write(engine, [rule({ op: 'matches', args: [{ noun: 'newKey' }], pattern: '\\bword' })]))).toEqual([['semantic.expression_invalid', '/operations/0/data/expression/predicates/p/predicate/pattern']])
		expect(await refusal(write(engine, [rule({ op: 'eq', args: [{ op: 'foldCase', arg: { noun: 'newKey' } }, { noun: 'otherKey' }] })]))).toEqual([['semantic.expression_invalid', '/operations/0/data/expression/predicates/p/predicate/args/0']])
	})
})

describe('matches, foldCase and the order of text (acceptance 2, 3; D497)', () => {
	it('stores the operators as written and reads them back unchanged', async () => {
		const { engine, ids } = await workspace()
		const before = (await stored(engine, 'rule', ids['tmp:r']!)).expression as { predicates: Record<string, { key: string; predicate: JsonObject }> }
		const wellFormed = Object.values(before.predicates).find(item => item.key === 'keyIsWellFormed')!
		expect(wellFormed.predicate).toEqual({ op: 'matches', args: [{ noun: ids['tmp:newKey'] }], pattern: KEY })
		const read = (await readSemanticNodeById(engine, ids['tmp:r']!)).view!
		const { parent, statement, expression } = read.node.data
		expect(expression).toMatchObject({ predicates: { keyIsFree: { predicate: { args: [{ holds: { args: [{ op: 'foldCase', arg: { field: 'key' }, letters: 'ascii' }, { op: 'foldCase', arg: { noun: 'newKey' }, letters: 'ascii' }] } }] } } } })
		await write(engine, [{ op: 'update', id: ids['tmp:r']!, data: { parent, statement, expression } as JsonObject }], { [ids['tmp:r']!]: read.resource.revision })
		expect((await stored(engine, 'rule', ids['tmp:r']!)).expression).toEqual(before)
		expect((await validate(engine)).filter(item => item.level === 'error')).toEqual([])
		expect(read.definitions!.map(item => [item.key, item.text]).sort()).toEqual([
			['comesFirst', '排在前面 ⇔ 新的 key < 另一個 key'],
			['keyIsFree', 'key 沒有用過 ⇔ not some item of 現有的定義 has key ignoring A–Z case = 新的 key ignoring A–Z case'],
			['keyIsWellFormed', `key 的寫法正確 ⇔ 新的 key matches the pattern /${KEY}/`],
			['sameWord', '同一個字 ⇔ 新的 key ignoring case = 另一個 key ignoring case'],
		])
		const names = listNames(await indexOf(engine), { kinds: ['noun'] }).names
		expect(names.find(item => item.name === 'goodKey')!.type).toBe(`text(64) matching /${KEY}/`)
	})

	it('evaluates them on given values and names the version of the Unicode data only when it is used', async () => {
		const { engine } = await workspace()
		const index = await indexOf(engine)
		const values = async (inputs: Record<string, unknown>, definitions: string[]) => {
			const result = await evaluateInIndex(index, { definitions, inputs })
			expect(result.diagnostics).toEqual([])
			return { values: result.results.map(item => 'value' in item ? item.value : undefined), dataVersions: result.dataVersions }
		}
		expect(await values({ newKey: 'orderId' }, ['keyIsWellFormed'])).toEqual({ values: [true], dataVersions: undefined })
		expect(await values({ newKey: 'order-id' }, ['keyIsWellFormed'])).toEqual({ values: [false], dataVersions: undefined })
		expect(await values({ newKey: 'orderID', definitions: [{ key: 'orderId' }] }, ['keyIsFree'])).toEqual({ values: [false], dataVersions: undefined })
		expect(await values({ newKey: 'STRASSE', otherKey: 'straße' }, ['sameWord', 'comesFirst'])).toEqual({ values: [true, true], dataVersions: { unicode: '17.0.0' } })
		const bad = await evaluateInIndex(index, { definitions: ['keyIsFree'], inputs: { newKey: 'a', definitions: [{ key: 'Order' }] } })
		expect(bad.results).toEqual([])
		expect(bad.diagnostics[0]!.message).toContain(`Expected text that matches ${KEY}`)
	})

	it('checks examples rows, example data and the JSON Schema with the same meaning', async () => {
		const { engine, ids } = await workspace([
			scenario([
				row({ newKey: 'orderId' }, { keyIsWellFormed: true }),
				row({ newKey: '9lives' }, { keyIsWellFormed: false }),
				row({ newKey: 'Order' }, { keyIsWellFormed: true }),
			]),
			{ ...scenario([row({ newKey: 'x', goodKey: 'Bad' }, { keyIsWellFormed: true })], { inputs: ['newKey', 'goodKey'], expects: ['keyIsWellFormed'] }), alias: 'tmp:s2' } as SemanticOperation,
		])
		const examples = (await validate(engine)).filter(item => item.code === 'example.mismatch' || item.code === 'example.input_out_of_range')
		expect(examples.map(item => [item.node, item.level, item.code, item.path.split('/').slice(0, 5).join('/')]).sort()).toEqual([
			// 改錯一處：把不合格的 key 寫成合格，是已知矛盾。
			[ids['tmp:s'], 'advisory', 'example.mismatch', '/examples/rows/2/expect'],
			// 名詞的樣式擋下的輸入，和超出 `maxLength` 一樣。
			[ids['tmp:s2'], 'error', 'example.input_out_of_range', '/examples/rows/0/values'],
		].sort())
		const schema = (await readSemanticNodeById(engine, ids['tmp:goodKey']!)).view!.noun!.jsonSchema
		expect(schema).toMatchObject({ type: 'string', pattern: `^(?:${KEY})$`, maxLength: 64 })
		const good = await engine.collection('fixture').create({ name: '對的', noun: ids['tmp:goodKey']!, value: 'orderId' })
		const bad = await engine.collection('fixture').create({ name: '錯的', noun: ids['tmp:goodKey']!, value: 'order-id' })
		const fixtures = (await validate(engine)).filter(item => item.code === 'fixture.value_mismatch').map(item => item.file)
		expect(fixtures).toEqual([`fixtures/${bad.id}.json`])
		expect(fixtures).not.toContain(`fixtures/${good.id}.json`)
		// Gherkin 匯出照寫的文字。
		expect((await exportGherkin(engine, { id: ids['tmp:f']! })).files[0]!.content).toContain('9lives')
	})

	it('keeps text out of decision tables; a predicate over it is a boolean column (acceptance 5; 11 §8)', async () => {
		const { engine, ids } = await workspace()
		const table = (key: string, input: string, when: JsonObject): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${key}`, data: { parent: ids['tmp:f']!, statement: `${key}。`, decisionTable: { key, inputs: [input], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'yes', when, then: { ok: true } }, { key: 'no', then: { ok: false } }] } } })
		const result = await write(engine, [table('byPredicate', 'keyIsWellFormed', { keyIsWellFormed: true })])
		const found = (await validate(engine)).filter(item => item.node === result.aliases['tmp:byPredicate'] && item.level === 'error')
		expect(found).toEqual([])
		const direct = await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:direct', data: { parent: ids['tmp:f']!, statement: '直接用文字。', decisionTable: { key: 'direct', inputs: ['goodKey'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'all', then: { ok: true } }] } } }])
		expect((await validate(engine)).filter(item => item.node === direct.aliases['tmp:direct'] && item.level === 'error').map(item => item.code)).toEqual(['decision_table.source_kind'])
	})
})

describe('operations that write a text with a pattern (acceptance 2; 11 §7.3, D463, D464)', () => {
	it('computes the value after the effect, also for a noun the effect only writes, and reports one outside the pattern', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'renameKey', title: '改 key', params: ['newKey'], outcomes: [{ key: 'renamed', code: 'RENAMED', title: '改了', kind: 'success', changes: ['goodKey'] }, { key: 'malformed', code: 'MALFORMED', title: '寫法不對', kind: 'failure' }] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:fx', data: { parent: 'tmp:f', statement: '改了之後是新的 key。', anchors: [{ operationId: 'renameKey', kind: 'effect', outcome: 'renamed' }], expression: { effects: [{ outcome: 'renamed', set: { goodKey: { noun: 'newKey' } } }] } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:rename', data: { title: '改 key', when: ['呼叫 {{ref:renameKey}}'], then: ['看到結果'], demonstrates: ['tmp:fx'], examples: { inputs: ['newKey'], expects: [{ outcome: true }, { after: 'goodKey' }], rows: [
				row({ newKey: 'orderId' }, { 'outcome': 'renamed', 'after.goodKey': 'orderId' }),
				row({ newKey: 'Order-Id' }, { 'outcome': 'renamed', 'after.goodKey': 'Order-Id' }),
			] } } },
		])
		const rows = (await readSemanticNodeById(engine, ids['tmp:rename']!)).view!.examples!.rows!
		expect(rows[0]!.expects.map(item => [item.display, item.status])).toEqual([['outcome', 'consistent'], ['after.goodKey', 'consistent']])
		expect(rows[0]!.expects[1]!.actual).toBe('orderId')
		// 沒有「寫法不對」的條件擋下來：算出的值不符合名詞的樣式，和超出範圍一樣是已知矛盾。
		const found = (await validate(engine)).filter(item => item.code === 'example.effect_out_of_range')
		expect(found.map(item => [item.node, item.path.split('/').slice(0, 4).join('/')])).toEqual([[ids['tmp:rename'], '/examples/rows/1']])
	})
})

describe('checks over text (acceptance 4; 11 §6, D345, D360)', () => {
	it('lists the pattern repeats and the letter case no row notices, with rows that tell them apart', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:code', data: noun('couponCode', '折扣碼', { type: 'text', maxLength: 30 }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:coupon', data: { parent: 'tmp:f', statement: '折扣碼是 4 到 8 個大寫字母，不分大小寫和 SPRING 相同時是春季的。', expression: { predicates: {
				codeIsValid: { predicate: { op: 'matches', args: [{ noun: 'couponCode' }], pattern: '[A-Za-z]{4,8}' } },
				isSpring: { predicate: { op: 'eq', args: [fold({ noun: 'couponCode' }, 'ascii'), { literal: { type: 'text', value: 'spring' } }] } },
			} } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:codes', data: { title: '折扣碼', when: ['輸入'], then: ['看到結果'], demonstrates: ['tmp:coupon'], examples: { inputs: ['couponCode'], expects: ['codeIsValid', 'isSpring'], rows: [
				row({ couponCode: 'spring' }, { codeIsValid: true, isSpring: true }),
				row({ couponCode: 'abc' }, { codeIsValid: false, isSpring: false }),
			] } } },
		])
		const report = await ruleSpecMutation(await indexOf(engine), ids['tmp:coupon']!)
		expect(report).toMatchObject({ status: 'complete', truncated: false, counts: { mutants: 5, killed: 1, equivalent: 0, survived: 4, unknown: 0 } })
		expect(report.findings.map(found => [found.mutant.change, found.mutant.before, found.mutant.after])).toEqual([
			['pattern', '[A-Za-z]{4,8}', '[A-Za-z]{5,8}'],
			['pattern', '[A-Za-z]{4,8}', '[A-Za-z]{4,7}'],
			['pattern', '[A-Za-z]{4,8}', '[A-Za-z]{4,9}'],
			['caseSensitive', 'ascii', 'none'],
		])
		const suggested = report.findings.map(found => String(found.suggestions![0]!.values[ids['tmp:code']!]))
		expect(suggested.slice(0, 3).map(value => value.length)).toEqual([4, 8, 9])
		expect(suggested[3]!.toLowerCase()).toBe('spring')
		expect(suggested[3]).not.toBe('spring')
		expect(report.findings[3]!.message).toContain('foldCase (ascii) removed, so that letter case counts')
	})

	it('proves what follows from the same pattern and says Sampled for what relates two patterns', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'rule', alias: 'tmp:claims', data: { parent: 'tmp:f', statement: '樣式的主張。', expression: {
			formulas: {
				fallback: { type: { noun: 'goodKey' }, expression: { op: 'if', condition: { predicate: 'keyIsWellFormed' }, then: { noun: 'newKey' }, else: { literal: { type: 'text', value: 'unnamed' } } } },
				copied: { type: { type: 'text', pattern: KEY }, expression: { noun: 'newKey' } },
				related: { type: { type: 'text', pattern: '[A-Za-z0-9]+' }, expression: { noun: 'goodKey' } },
			},
		} } }])
		const definitions = (await readSemanticNodeById(engine, ids['tmp:claims']!)).view!.definitions!
		const range = (key: string) => definitions.find(item => item.key === key)!.checks!.find(check => check.claim === 'range')!.status
		expect(range('fallback')).toBe('proved')
		expect(range('copied')).toBe('counterexample')
		expect(range('related')).toBe('sampled')
		const found = (await validate(engine)).filter(item => item.node === ids['tmp:claims'])
		expect(found.map(item => item.code)).toContain('formula.result_out_of_range')
	})
})

describe('reading, handoff, impact and Workbench (acceptance 6, 7; D497, D500, D485)', () => {
	it('gives the explanation and the examples of each pattern with the noun and the definition, and in the handoff', async () => {
		const { engine, ids } = await workspace()
		const nounView = (await readSemanticNodeById(engine, ids['tmp:definitions']!)).view!.noun!
		expect(nounView.patterns).toMatchObject([{ field: 'key', pattern: KEY, part: { kind: 'sequence' } }])
		const regular = new RegExp(`^(?:${KEY})$`, 'u')
		expect(nounView.patterns![0]!.matching.length).toBeGreaterThan(1)
		expect(nounView.patterns![0]!.matching.every(value => regular.test(value))).toBe(true)
		expect(nounView.patterns![0]!.failing.length).toBeGreaterThan(1)
		expect(nounView.patterns![0]!.failing.some(value => regular.test(value))).toBe(false)
		expect((await readSemanticNodeById(engine, ids['tmp:other']!)).view!.noun).not.toHaveProperty('patterns')
		const definitions = (await readSemanticNodeById(engine, ids['tmp:r']!)).view!.definitions!
		expect(definitions.filter(item => item.patterns).map(item => item.key)).toEqual(['keyIsWellFormed'])
		expect(definitions.filter(item => item.dataVersions).map(item => [item.key, item.dataVersions])).toEqual([['sameWord', { unicode: '17.0.0' }]])
		const context = await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { kind: 'branch', name: 'main' }, scope: ids['tmp:r']!, gitCommit: 'commit-1', revisionOf: () => undefined, threads: async () => [] } as unknown as Parameters<typeof buildHandoffContext>[0])
		expect(context.definitions.filter(item => item.patterns).map(item => item.key)).toEqual(['keyIsWellFormed'])
		expect(context.definitions.filter(item => item.dataVersions).map(item => item.key)).toEqual(['sameWord'])
		expect(context.nouns.filter(item => item.patterns).map(item => item.key)).toEqual(['definitions'])
	})

	it('says which Unicode data every result used: properties, effects, tables, example rows and the handoff (D500)', async () => {
		const version = { unicode: '17.0.0' }
		const rule = (alias: string, data: JsonObject): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias}。`, ...data } })
		const table = (key: string, predicate: string) => ({ key, inputs: [predicate], outputs: [{ key: 'allowed', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'yes', when: { [predicate]: true }, then: { allowed: true } }, { key: 'no', when: { [predicate]: false }, then: { allowed: false } }] })
		const examples = (alias: string, demonstrates: string, table: JsonObject, when = '改'): SemanticOperation => ({ op: 'create', kind: 'scenario', alias, data: { title: alias, when: [when], then: ['看到結果'], demonstrates: [demonstrates], examples: table } })
		const { engine, ids } = await workspace([
			rule('tmp:claims', { expression: {
				predicates: { short: { predicate: { op: 'matches', args: [{ noun: 'newKey' }], pattern: '.{1,3}' } } },
				properties: {
					keepsCase: { assume: { op: 'matches', args: [{ noun: 'newKey' }], pattern: '[a-z]+' }, holds: { op: 'any', args: [{ predicate: 'short' }, { op: 'not', args: [{ predicate: 'short' }] }] } },
					foldsOnce: { followUp: { newKey: fold({ noun: 'newKey' }, 'unicode') }, holds: { op: 'eq', args: [fold({ noun: 'newKey' }, 'unicode'), fold({ noun: 'newKey', run: 'followUp' }, 'unicode')] } },
					viaPredicate: { holds: { op: 'any', args: [{ predicate: 'sameWord' }, { op: 'not', args: [{ predicate: 'sameWord' }] }] } },
				},
			} } as JsonObject),
			{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'normalizeKey', title: '統一大小寫', params: ['newKey'], outcomes: [{ key: 'normalized', code: 'OK', title: '改了', kind: 'success', changes: ['otherKey'] }, { key: 'refused', code: 'NO', title: '不收', kind: 'failure' }] } },
			rule('tmp:fx', { anchors: [{ operationId: 'normalizeKey', kind: 'effect', outcome: 'normalized' }], expression: { effects: [{ outcome: 'normalized', set: { otherKey: fold({ noun: 'newKey' }, 'unicode') } }] } } as JsonObject),
			rule('tmp:table', { decisionTable: table('wordTable', 'sameWord') } as JsonObject),
			rule('tmp:plainTable', { decisionTable: table('keyTable', 'keyIsWellFormed') } as JsonObject),
			examples('tmp:after', 'tmp:fx', { inputs: ['newKey'], expects: [{ after: 'otherKey' }], rows: [row({ newKey: 'STRAßE' }, { 'after.otherKey': 'strasse' })] } as JsonObject, '呼叫 {{ref:normalizeKey}}'),
			examples('tmp:word', 'tmp:table', { inputs: ['newKey', 'otherKey'], expects: ['wordTable.allowed'], rows: [row({ newKey: 'STRASSE', otherKey: 'straße' }, { 'wordTable.allowed': true })] } as JsonObject),
			examples('tmp:plain', 'tmp:plainTable', { inputs: ['newKey'], expects: ['keyTable.allowed', 'keyIsWellFormed'], rows: [row({ newKey: 'a' }, { 'keyTable.allowed': true, 'keyIsWellFormed': true })] } as JsonObject),
		])
		const read = async (alias: string) => (await readSemanticNodeById(engine, ids[alias]!)).view!
		const claims = await read('tmp:claims')
		const properties = Object.fromEntries(claims.properties!.map(item => [item.key, [item.patterns?.map(pattern => pattern.pattern), item.dataVersions]]))
		expect(properties).toEqual({ keepsCase: [['[a-z]+'], undefined], foldsOnce: [undefined, version], viaPredicate: [undefined, version] })
		expect(claims.definitions!.map(item => item.dataVersions)).toEqual([undefined])
		expect([claims.dataVersions, (await read('tmp:fx')).dataVersions, (await read('tmp:table')).dataVersions, (await read('tmp:plainTable')).dataVersions]).toEqual([version, version, version, undefined])

		for (const [alias, expected] of [['tmp:after', version], ['tmp:word', version], ['tmp:plain', undefined]] as const) {
			const found = (await read(alias)).examples!
			expect(found.rows!.flatMap(item => item.expects.map(cell => cell.status)), alias).toEqual(found.rows!.flatMap(item => item.expects.map(() => 'consistent')))
			expect(found.dataVersions, alias).toEqual(expected)
			expect((await evaluateInIndex(await indexOf(engine), { scenario: ids[alias]! })).scenario!.dataVersions, alias).toEqual(expected)
		}
		expect((await evaluateInIndex(await indexOf(engine), { definitions: ['wordTable'], inputs: { newKey: 'a', otherKey: 'A' } })).dataVersions).toEqual(version)

		const index = await indexOf(engine)
		const context = await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { kind: 'branch', name: 'main' }, scope: ids['tmp:f']!, gitCommit: 'commit-1', revisionOf: () => undefined, threads: async () => [] } as unknown as Parameters<typeof buildHandoffContext>[0])
		const used = (items: readonly Readonly<{ ref: string; dataVersions?: unknown }>[]) => items.filter(item => item.dataVersions).map(item => item.ref).sort()
		expect(used(context.items)).toEqual(['tmp:claims', 'tmp:fx', 'tmp:r', 'tmp:table'].map(alias => ids[alias]!).sort())
		const definitionIds = (names: readonly string[]) => listNames(index).names.filter(item => names.includes(item.name)).map(item => item.id).sort()
		expect(used(context.definitions)).toEqual(definitionIds(['sameWord', 'wordTable']))
		const content = handoffContentReader(index)
		expect((await content(ids['tmp:fx']!))!.dataVersions).toEqual(version)
		expect((await content(ids['tmp:claims']!))!.properties!.filter(item => item.dataVersions).map(item => item.key).sort()).toEqual(['foldsOnce', 'viaPredicate'])
		expect((await content(ids['tmp:after']!))!.examples!.dataVersions).toEqual(version)
	})

	it('reads and validates a Rule with a very large pattern in bounded time, and says what it did not finish', async () => {
		// 預設上限下證明做得完；證明也用完預算時才輪到抽樣，所以把證明的上限調到最小。
		setCheckLimits({ ...CHECK_LIMITS_DEFAULT, proofCases: 1 })
		onTestFinished(() => setCheckLimits(undefined))
		const heavy = `${'.{0,100}'.repeat(5)}${'.{100}'.repeat(5)}`
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:long', data: noun('longText', '很長的文字', { type: 'text', pattern: heavy }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:heavy', data: { parent: 'tmp:f', statement: '很大的樣式。', expression: { formulas: { kept: { type: { type: 'text', pattern: heavy }, expression: { op: 'if', condition: { op: 'matches', args: [fold({ noun: 'otherKey' }, 'ascii')], pattern: heavy }, then: fold({ noun: 'otherKey' }, 'ascii'), else: { noun: 'longText' } } } } } } as JsonObject },
		])
		const [definition] = (await readSemanticNodeById(engine, ids['tmp:heavy']!)).view!.definitions!
		expect(definition!.patterns!.every(item => item.matching.length > 0)).toBe(true)
		const unfinished = definition!.checks!.filter(check => check.status === 'incomplete')
		expect(unfinished.length).toBeGreaterThan(0)
		expect(unfinished[0]!.text).toMatch(/^Not finished: matching the patterns used up the step budget before every sample was checked \(7 samples: 7 checked,[^)]*\); there is no proof either because the proof went over its limits; validate reports it\.$/u)
		const found = (await validate(engine)).filter(item => item.node === ids['tmp:heavy'] && item.code === 'formula.sampling_incomplete')
		expect(found.map(item => [item.level, item.kind])).toEqual([['advisory', 'checkIncomplete']])
		expect(found[0]!.message).toContain('matching the patterns used up the step budget before every sample was checked')
	}, 60_000)

	it('writes a pattern as one sentence in both languages', () => {
		expect(say(zhTW, KEY)).toBe('1 個小寫英文字母，接著任意個英文字母或數字（可以沒有）')
		expect(say(enUS, KEY)).toBe('one lowercase letter, then letter A–Z in either case or digit, any number of times or not at all')
		expect(say(zhTW, '.*\\S.*')).toBe('任意個任何字元（可以沒有），接著1 個空白以外的字元，接著任意個任何字元（可以沒有）')
		expect(say(zhTW, '(?<area>[A-Z]{2})-\\d{4,6}|none')).toBe('2 個大寫英文字母，接著「-」，接著4 到 6 個數字，或「none」')
		expect(say(zhTW, '(?:ab|[^x ])+[b-f_]?')).toBe('（「ab」，或1 個（「x」或半形空白）以外的字元） 重複至少 1 次，接著最多 1 個「b」到「f」之間的字元或「_」')
		// 每一種寫法兩種語言都有文案。
		for (const pattern of ['\\w\\W\\s\\S\\d\\D.', 'a*b+c?d{2}e{1,2}', '(?:ab)*(?:ab)+(?:ab)?(?:ab){2}(?:ab){1,2}', '[ a-zA-Z0-9_][^a-z][A-Z]'])
			for (const catalog of [zhTW, enUS]) expect(say(catalog, pattern)).not.toBe('')
	})

	it('writes down what cannot be seen: an empty branch, a tab and other invisible characters', () => {
		expect(say(zhTW, 'a|')).toBe('「a」，或（空的文字）')
		expect(say(zhTW, '(?:)')).toBe('（空的文字）')
		expect(say(zhTW, '()b')).toBe('（空的文字），接著「b」')
		expect(say(zhTW, 'a\\tb')).toBe('「a」，接著1 個定位字元（tab），接著「b」')
		expect(say(enUS, '[\\t ]+')).toBe('tab character or space, 1 or more times')
		expect(say(zhTW, '\u3000')).toBe('1 個碼位 U+3000 的字元')
		expect(say(enUS, '[\u200B-\u200D]')).toBe('one character from character U+200B to character U+200D')
		expect(visibleText('a\tb\u3000 「c」')).toBe('a⟨U+0009⟩b⟨U+3000⟩ 「c」')
	})

	it('never writes the same sentence for patterns that match different texts', () => {
		expect([say(zhTW, '[^a-z0-9]'), say(zhTW, '[a-z\\D]')]).toEqual(['1 個（小寫英文字母或數字）以外的字元', '1 個小寫英文字母或（數字以外的字元）'])
		expect([say(enUS, '[^a-z0-9]'), say(enUS, '[a-z\\D]')]).toEqual(['one character other than (lowercase letter or digit)', 'one lowercase letter or (character that is not a digit)'])
		// 看起來像、意思不同的一組。
		const confusing = ['[^a-z0-9]', '[a-z\\D]', '[^a-z]', '[^0-9a-f]', '[a-f\\D]', '\\W', '[\\W_]', '[^\\w-]', '[\\w-]', '[^\\W-]', 'a', 'a|', 'a+', 'a*', '()b', '(?:)', 'b?', 'ab{2}', '(?:ab){2}', 'a|b{2}', '(?:a|b){2}', '(?:a{2}){3}', '(?:a{3}){2,3}', 'a(?:b|c)', 'ab|c', '\\t', ' ', '\u3000', '\u00A0', '\\s', '\\S', '.', 'a(?<n>b)', 'a」，接著「b', 'a”, then “b', '[「-」]', '「', '(?:ab)?c', '(?:ab?)c', '(?:a|b)?', '(?:a|)b', 'a(?:b|)']
		for (const catalog of [zhTW, enUS]) {
			const sentences = confusing.map(pattern => say(catalog, pattern))
			expect(sentences.filter((sentence, index) => sentences.indexOf(sentence) !== index)).toEqual([])
		}
		// 把幾種寫法照每一種方式組起來：句子相同的，每一段短的文字的結果都要相同。
		const atoms = ['a', 'ab', '[^ab]', '[a\\D]', '\\D', '(?:)', '[ab]', '(?<n>b)']
		const wrapped = atoms.flatMap(atom => [atom, `(?:${atom})*`, `(?:${atom})?`, `(?:${atom}){2}`, `(?:${atom}|)`])
		const patterns = [...wrapped, ...wrapped.flatMap(left => ['a', '[^ab]', '(?:ab)?', '(?:a|)', '1{2}'].flatMap(right => [`${left}${right}`, `${left}|${right}`, `(?:${left}${right}){2}`, `(?:${left}|${right})+`, `(?:${left}|${right})1`]))]
		const chars = ['a', 'b', '1', '-']
		const texts = Array.from({ length: 5 }).reduce<string[][]>(found => [...found, found.at(-1)!.flatMap(text => chars.map(char => text + char))], [['']]).flat()
		const results = patterns.map((pattern) => {
			const regular = new RegExp(`^(?:${pattern})$`, 'u')
			return texts.map(text => regular.test(text) ? '1' : '0').join('')
		})
		expect(patterns.length).toBeGreaterThan(900)
		for (const catalog of [zhTW, enUS]) {
			const seen = new Map<string, number>()
			for (const [index, pattern] of patterns.entries()) {
				const sentence = say(catalog, pattern)
				const other = seen.get(sentence)
				if (other === undefined) seen.set(sentence, index)
				else if (results[other] !== results[index]) throw new Error(`${patterns[other]} and ${pattern} both read ${sentence}`)
			}
			expect(seen.size).toBeGreaterThan(500)
		}
	}, 60_000)

	it('treats a different pattern as a different type for definedBy, and passes a changed pattern on', async () => {
		const computed = (key: string, pattern: string): readonly SemanticOperation[] => [
			{ op: 'create', kind: 'rule', alias: `tmp:${key}Rule`, data: { parent: 'tmp:f', statement: `${key}。`, expression: { formulas: { [`${key}Formula`]: { type: { type: 'text', pattern: KEY }, expression: { noun: 'goodKey' } } } } } },
			{ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: noun(key, key, { type: 'text', pattern }, { definedBy: { formula: `${key}Formula` } }) },
		]
		const { engine, ids } = await workspace([...computed('same', KEY), ...computed('different', '[a-z].*')])
		const found = (await validate(engine)).filter(item => item.code === 'noun.defined_by_type')
		expect(found.map(item => item.node)).toEqual([ids['tmp:different']])
		expect(found[0]!.message).toContain('pattern /[a-z].*/')
		expect(found[0]!.message).toContain('maxLength, pattern (compared as written), of')
		const affected = computeImpact(await indexOf(engine), [ids['tmp:goodKey']!], PRODUCT_IMPACT_POLICY).map(item => item.id)
		expect(affected).toEqual(expect.arrayContaining([ids['tmp:sameRule'], ids['tmp:differentRule']]))
		const full = await validate(engine)
		for (const alias of ['tmp:sameRule', 'tmp:r']) {
			clearFocusedCache()
			const file = `semantic/rules/${ids[alias]}.json`
			expect(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file])), alias).toEqual(full.filter(item => item.file === file))
		}
	})
})
