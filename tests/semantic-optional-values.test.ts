import { readFile, rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { blocksMerge } from '../src/platform/derived-index/validate'
import { computeImpact } from '../src/platform/impact/impact'
import { buildHandoffContext, handoffContentReader } from '../src/platform/handoff/context'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { evaluateInIndex, listNames } from '../src/platform/semantic/expression-reads'
import { exportGherkin } from '../src/platform/semantic/gherkin'
import { clearNameCache } from '../src/platform/semantic/names'
import { fieldValueType, NOUN_TYPE_INVALID, validateNounType } from '../src/platform/semantic/noun-type'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { ruleSpecMutation } from '../src/platform/semantic/spec-mutation'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, refusal, refusalOf, revisionOf, stored, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據（補格式組 1 的「沒給的值」，docs/plan/phase-1.md；設計 docs/rfc/research/logic-extension.md §2.2–§2.4、§11、§17.2；D498 (1)、D485、D472、D463、D464、D468）：
// (1) 純量名詞、list 欄位、ref 和公式的型別可以 `optional`；list 名詞、識別欄位和決策表的輸出不行（A 級）。
// (2) 沒給寫法：運算式和決策表的儲存格 `{ absent: true }`、例子列和試算的一整欄 `null`（省略是漏寫，B 級）、一筆資料裡省略欄位（寫 null 是寫錯）。
// (3) 沒給的值直接拿來算是求不出值，合法的輸入會讀到時是 D 級（不擋 merge），附反例；先問過、給了預設值或前提保證有的不報。別的失敗不會遮住它。
// (4) 沒給、空文字、0、空集合是不同的值。
// (5) 決策表的欄可以不給時，沒說沒給時怎麼辦就是缺口；`{ absent: true }` 回答它。
// (6) `effect` 可以把可以不給的名詞設成沒有；兩個 `effect` 都設成沒有不算衝突，一個有一個沒有算。
// (7) 型別相同（D485）看可不可以不給。
// (8) 例子表、試算、範例資料、Gherkin、邊界覆蓋、規格 mutation 和讀取都用同一個意思。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const noun = (key: string, title: string, type: unknown, rest: JsonObject = {}): JsonObject => ({ key, title, definition: `${title}。`, type, ...rest }) as JsonObject
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const given = (node: unknown) => ({ op: 'isPresent', args: [node] }) as JsonObject
const not = (predicate: unknown) => ({ op: 'not', args: [predicate] }) as JsonObject
const ABSENT = { absent: true }
const amount = { noun: 'couponAmount' }
const NOW = '2026-06-01T00:00:00Z'

/** 折價券（D498 (1) 的例子）：到期日和折抵金額都可以不填。 */
const NOUNS: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'noun', alias: 'tmp:now', data: noun('now', '現在', { type: 'instant' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:expires', data: noun('couponExpiresAt', '到期日', { type: 'instant', optional: true }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:amount', data: noun('couponAmount', '折抵金額', { type: 'integer', min: '1', max: '100', optional: true }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:total', data: noun('orderTotal', '訂單金額', { type: 'integer', min: '0', max: '1000' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:note', data: noun('note', '備註', { type: 'text', optional: true }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:lines', data: noun('lines', '明細', { type: 'list', identity: 'sku', maxItems: 3, fields: [{ key: 'sku', type: { type: 'text' } }, { key: 'gift', type: { type: 'integer', min: '0', max: '9', optional: true } }] }) },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '結帳', summary: '折價券的規則。' } },
]
/** 範圍很大的流水號：只有剛好是某個數才會走到的地方，抽樣碰不到（ID 每次不同，抽樣的種子也不同，範圍小時偶爾會碰到）。 */
const SERIAL: SemanticOperation = { op: 'create', kind: 'noun', alias: 'tmp:serial', data: noun('serial', '流水號', { type: 'integer', min: '0', max: '1000000000' }) }
const notExpired = { op: 'lt', args: [{ noun: 'now' }, { noun: 'couponExpiresAt' }] }
const VALID = { op: 'any', args: [not(given({ noun: 'couponExpiresAt' })), notExpired] }
const rule = (alias: string, data: JsonObject): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的規則。`, ...data } as JsonObject })
const RULE = rule('tmp:r', { expression: {
	predicates: { couponIsValid: { title: '折價券有效', predicate: VALID } },
	formulas: {
		payable: { title: '應付金額', type: { type: 'integer' }, expression: { op: 'sub', args: [{ noun: 'orderTotal' }, { op: 'coalesce', args: [amount, int(0)] }] } },
		appliedAmount: { title: '折抵了多少', type: { noun: 'couponAmount' }, expression: { op: 'if', condition: { predicate: 'couponIsValid' }, then: amount, else: ABSENT } },
		gifts: { title: '贈品數', type: { type: 'integer' }, expression: { op: 'sum', list: 'lines', of: { field: 'gift' }, where: given({ field: 'gift' }) } },
	},
} })

async function workspace(extra: readonly SemanticOperation[] = []) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...NOUNS, RULE, ...extra])
	return { engine, ids: result.aliases }
}
type Workspace = Awaited<ReturnType<typeof workspace>>
const found = async ({ engine, ids }: Workspace, alias: string) => (await validate(engine)).filter(item => item.node === ids[alias])
const handoffReadiness = async ({ engine, ids }: Workspace, alias: string) => (await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids[alias]!, gitCommit: 'c', threads: async () => [] })).readiness.advisory
const absences = (list: Awaited<ReturnType<typeof validate>>) => list.filter(item => item.code.includes('value_absent')).map(item => [item.level, item.kind, item.code, item.path.split('/').slice(0, 3).join('/')])

const COLUMNS = { inputs: ['now', 'couponExpiresAt', 'couponAmount', 'orderTotal', 'lines'], expects: ['couponIsValid', 'payable', 'appliedAmount', 'gifts'] }
const row = (values: JsonObject, expected: JsonObject): JsonObject => ({ source: 'requirement', values: { now: NOW, couponExpiresAt: null, couponAmount: null, orderTotal: '100', lines: [], ...values }, expect: expected })
const scenario = (rows: readonly JsonObject[], columns: JsonObject = COLUMNS): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '結帳', given: ['到期日是 {{value:couponExpiresAt}}'], when: ['結帳'], then: ['看到應付金額'], demonstrates: ['tmp:r'], examples: { ...columns, rows: [...rows] } } as JsonObject })
const ROWS = [
	row({}, { couponIsValid: true, payable: '100', appliedAmount: null, gifts: '0' }),
	row({ couponAmount: '30', lines: [{ sku: 'a' }, { sku: 'b', gift: '2' }] }, { couponIsValid: true, payable: '70', appliedAmount: '30', gifts: '2' }),
	row({ couponAmount: '30', couponExpiresAt: '2026-05-01T00:00:00Z' }, { couponIsValid: false, payable: '70', appliedAmount: null }),
]

describe('optional types (acceptance 1, 2, 7; D498 (1), D472, D485)', () => {
	it('takes optional on scalars, list fields and refs, and refuses it on a list, an identity and anything but true (A)', () => {
		const id = (n: number) => `01a2b3c4-0000-7000-8000-00000000000${n}`
		const storage = (type: unknown) => validateNounType(type, '/type', 'storage').map(issue => [issue.code, issue.path])
		for (const type of [{ type: 'boolean' }, { type: 'text', maxLength: 5 }, { type: 'money', currency: 'TWD', scale: 0 }, { type: 'instant' }, { type: 'set', of: id(9) }]) expect(validateNounType({ ...type, optional: true })).toEqual([])
		expect(storage({ type: 'integer', optional: false })).toEqual([[NOUN_TYPE_INVALID, '/type/optional']])
		const fields = [{ id: id(1), key: 'a', type: { type: 'text' } }, { id: id(2), key: 'up', type: { type: 'ref', list: id(8), optional: true } }]
		expect(validateNounType({ type: 'list', fields, identity: id(1) })).toEqual([])
		// ref 的值照對方識別欄位的型別，可不可以不給照 ref 自己的。
		const target = { type: { type: 'list' as const, identity: id(1), fields: [{ id: id(1), key: 'a', type: { type: 'text' as const } }] } }
		expect(fieldValueType({ type: 'ref', list: id(8), optional: true }, () => target)).toEqual({ type: 'text', optional: true })
		expect(fieldValueType({ type: 'ref', list: id(8) }, () => target)).toEqual({ type: 'text' })
		expect(storage({ type: 'list', fields, optional: true })).toEqual([[NOUN_TYPE_INVALID, '/type/optional']])
		expect(storage({ type: 'list', fields: [{ ...fields[0]!, type: { type: 'text', optional: true } }], identity: id(1) })).toEqual([[NOUN_TYPE_INVALID, '/type/identity']])
	})

	it('stores the type and the operators as written, reads them back unchanged and says what they mean', async () => {
		const { engine, ids } = await workspace()
		expect((await validate(engine)).filter(item => item.level === 'error')).toEqual([])
		const before = (await stored(engine, 'rule', ids['tmp:r']!)).expression
		const read = (await readSemanticNodeById(engine, ids['tmp:r']!)).view!
		const { parent, statement, expression } = read.node.data
		await write(engine, [{ op: 'update', id: ids['tmp:r']!, data: { parent, statement, expression } as JsonObject }], { [ids['tmp:r']!]: read.resource.revision })
		expect((await stored(engine, 'rule', ids['tmp:r']!)).expression).toEqual(before)
		expect(Object.fromEntries(read.definitions!.map(item => [item.key, item.text]))).toEqual({
			couponIsValid: '折價券有效 ⇔ (not 到期日 has a value or 現在 < 到期日)',
			payable: '應付金額 = (訂單金額 − coalesce(折抵金額, 0))',
			appliedAmount: '折抵了多少 = if 折價券有效 then 折抵金額 else no value',
			gifts: '贈品數 = sum of gift over 明細 where gift has a value',
		})
		expect(listNames(await indexOf(engine), { kinds: ['noun'] }).names.find(item => item.name === 'couponAmount')!.type).toBe('optional integer')
		const amountView = (await readSemanticNodeById(engine, ids['tmp:amount']!)).view!
		expect(amountView.node.data.type).toEqual({ type: 'integer', min: '1', max: '100', optional: true })
		const schemaOf = async (alias: string) => (await readSemanticNodeById(engine, ids[alias]!)).view!.noun!.jsonSchema as JsonObject
		expect((await schemaOf('tmp:amount')).anyOf).toMatchObject([{ type: 'string' }, { type: 'null' }])
		expect((await schemaOf('tmp:lines')).items).toMatchObject({ required: ['sku'] })
	})

	it('a formula may borrow an optional noun type, or make a borrowed type optional', async () => {
		const { engine, ids } = await workspace([rule('tmp:b', { expression: { formulas: { half: { type: { noun: 'orderTotal', optional: true }, expression: { op: 'if', condition: { op: 'gt', args: [{ noun: 'orderTotal' }, int(10)] }, then: int(5), else: ABSENT } } } } })])
		expect((await found({ engine, ids }, 'tmp:b')).filter(item => item.level === 'error')).toEqual([])
		const evaluated = await evaluateInIndex(await indexOf(engine), { definitions: ['half'], inputs: { orderTotal: '3' } })
		expect(evaluated.results).toMatchObject([{ status: 'value', type: 'absent', value: null }])
		expect(await refusal(write(engine, [rule('tmp:c', { parent: ids['tmp:f']!, expression: { formulas: { x: { type: { noun: 'orderTotal', optional: false }, expression: int(1) } } } })]))).toEqual([['semantic.expression_invalid', '/operations/0/data/expression/formulas/x/type/optional']])
	})

	it('reads the enum values a coalesce falls back to from its other operands', async () => {
		const enumNoun = (alias: string, key: string, rest: JsonObject = {}): SemanticOperation => ({ op: 'create', kind: 'noun', alias, data: noun(key, key, { type: 'enum', values: ['open', 'closed'], ...rest }) })
		const { engine, ids } = await workspace([
			enumNoun('tmp:door', 'doorState', { optional: true }),
			enumNoun('tmp:gate', 'gateState'),
			rule('tmp:b', { expression: { predicates: { bothOpen: { predicate: { op: 'all', args: [
				{ op: 'eq', args: [{ op: 'coalesce', args: [{ noun: 'doorState' }, { literal: { type: 'enum', value: 'closed' } }] }, { literal: { type: 'enum', value: 'open' } }] },
				{ op: 'eq', args: [{ noun: 'gateState' }, { literal: { type: 'enum', value: 'open' } }] },
			] } } } } }),
		])
		expect((await found({ engine, ids }, 'tmp:b')).filter(item => item.level !== 'warning')).toEqual([])
		const view = (await readSemanticNodeById(engine, ids['tmp:b']!)).view!
		expect(JSON.stringify(view.node.data.expression)).toContain('"value":"closed"')
	})

	it('compares whether the value may be missing when a noun is computed by a definition (D485)', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:same', data: noun('applied', '折抵', { type: 'integer', min: '1', max: '100', optional: true }, { definedBy: { formula: 'appliedAmount' } }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:diff', data: noun('appliedToo', '折抵二', { type: 'integer', min: '1', max: '100' }, { definedBy: { formula: 'appliedAmount' } }) },
		])
		const issues = (await validate(engine)).filter(item => item.code === 'noun.defined_by_type')
		expect(issues.map(item => item.node)).toEqual([ids['tmp:diff']])
		expect(issues[0]!.message).toContain('enum values, optional and onlyIf')
		expect(issues[0]!.message).toContain('Write the formula\'s or output\'s type as { noun: <this noun> }.')
		expect(issues[0]!.message).not.toContain('remove optional')
	})

	it('tells the author to drop optional from a noun that an output or a Predicate computes', async () => {
		const off = (max: string) => ({ type: 'integer', min: '1', max, optional: true })
		const computed = (alias: string, key: string, type: unknown, definedBy: JsonObject): SemanticOperation => ({ op: 'create', kind: 'noun', alias, data: noun(key, key, type, { definedBy }) })
		const { engine, ids } = await workspace([
			rule('tmp:t', { decisionTable: { key: 'fixed', inputs: ['couponAmount'], outputs: [{ key: 'off', type: { noun: 'couponAmount' } }], hitPolicy: 'unique', rules: [{ key: 'none', when: { couponAmount: ABSENT }, then: { off: '1' } }, { key: 'some', when: { couponAmount: { absent: false } }, then: { off: '5' } }] } }),
			// 借同一個名詞的型別也不會相同：輸出一定有值。
			computed('tmp:same', 'offSame', off('100'), { output: 'fixed.off' }),
			computed('tmp:wider', 'offWider', off('200'), { output: 'fixed.off' }),
			computed('tmp:flag', 'valid', { type: 'boolean', optional: true }, { predicate: 'couponIsValid' }),
			computed('tmp:fine', 'offFine', { type: 'integer', min: '1', max: '100' }, { output: 'fixed.off' }),
		])
		const issues = (await validate(engine)).filter(item => item.code === 'noun.defined_by_type')
		const message = (alias: string) => issues.find(item => item.node === ids[alias])?.message
		const [remove, write_] = ['always has a value: remove optional from this noun\'s type.', 'Write the formula\'s or output\'s type']
		expect(message('tmp:same')).toContain(`A decision table output ${remove}`)
		expect(message('tmp:same')).not.toContain(write_)
		expect(message('tmp:wider')).toContain(remove)
		expect(message('tmp:wider')).toContain(write_)
		expect(message('tmp:flag')).toContain(`A Predicate ${remove}`)
		expect(message('tmp:fine')).toBe(undefined)
	})

	it('reports { absent: true } used as an operand, and a required formula that never has a value, as type errors (B)', async () => {
		const { engine, ids } = await workspace([
			rule('tmp:b', { expression: { predicates: { compares: { predicate: { op: 'eq', args: [amount, ABSENT] } } } } }),
			rule('tmp:c', { expression: { formulas: { never: { type: { type: 'integer' }, expression: ABSENT } } } }),
		])
		const issues = (await validate(engine)).filter(item => item.level === 'error')
		expect(issues.map(item => [item.node, item.code]).sort()).toEqual([[ids['tmp:b'], 'expression.composition_invalid'], [ids['tmp:c'], 'semantic.expression_invalid']].sort())
		expect(blocksMerge(issues).length).toBe(2)
		expect(issues.map(item => item.message).join()).toContain('isPresent')
	})
})

describe('using a value that is not given (acceptance 3; D498 (1))', () => {
	it('reports a Predicate that compares it directly with a counterexample (D), and nothing once the author asked or gave a default', async () => {
		const space = await workspace([rule('tmp:naive', { expression: { predicates: { stillValid: { predicate: notExpired } }, formulas: { raw: { type: { type: 'integer' }, expression: { op: 'sum', list: 'lines', of: { field: 'gift' } } } } } })])
		expect(absences(await found(space, 'tmp:r'))).toEqual([])
		const naive = await found(space, 'tmp:naive')
		expect(absences(naive)).toEqual([['advisory', 'unfinished', 'formula.value_absent', '/expression/formulas'], ['advisory', 'unfinished', 'formula.value_absent', '/expression/predicates']])
		expect(blocksMerge(naive)).toEqual([])
		const predicate = naive.find(item => item.path.includes('/predicates/'))!
		expect(predicate.sampling).toMatchObject({ inputs: { [space.ids['tmp:expires']!]: null } })
		expect(predicate.message).toContain('isPresent')
	})

	it('is not hidden by another failure, and a definition that only reads a reported one is not reported again', async () => {
		const space = await workspace([rule('tmp:both', { expression: {
			formulas: { share: { type: { type: 'decimal', scale: 2 }, expression: { op: 'add', args: [{ op: 'div', args: [int(10), { noun: 'orderTotal' }], scale: 2, rounding: 'half-up' }, amount] } } },
			predicates: { bigShare: { predicate: { op: 'gt', args: [{ formula: 'share' }, int(3)] } } },
		} })])
		const both = (await found(space, 'tmp:both')).filter(item => item.level === 'advisory')
		expect(both.map(item => [item.code, item.path.split('/')[2]]).sort()).toEqual([['formula.evaluation_failure', 'formulas'], ['formula.value_absent', 'formulas']])
	})

	it('reports what a definition reads itself behind one that is reported, whatever the order (#304 review)', async () => {
		const one = { predicate: 'earlier' }
		const own = { op: 'gt', args: [amount, int(3)] }
		const both = { op: 'all', args: [one, own] }
		const reversed = { op: 'all', args: [own, one] }
		const expiry = (item: { missing?: string }) => item.missing
		for (const predicate of [both, reversed]) {
			const space = await workspace([
				rule('tmp:one', { expression: { predicates: { earlier: { predicate: notExpired } } } }),
				rule('tmp:two', { expression: { predicates: { later: { predicate } } } }),
				rule('tmp:three', { expression: { predicates: { onlyReads: { predicate: { op: 'any', args: [one, not(one)] } }, asks: { predicate: { op: 'all', args: [one, given(amount), own] } } } } }),
				rule('tmp:p', { expression: { properties: { held: { holds: predicate }, premise: { assume: predicate, holds: { op: 'gte', args: [{ noun: 'orderTotal' }, int(0)] } } } } }),
				rule('tmp:q', { expression: { properties: { reads: { holds: { op: 'any', args: [one, not(one)] } } } } }),
			])
			const list = await validate(space.engine)
			const of = (alias: string) => list.filter(item => item.node === space.ids[alias] && item.level === 'advisory')
			expect(of('tmp:one').map(item => [item.code, expiry(item)])).toEqual([['formula.value_absent', 'couponExpiresAt']])
			expect(of('tmp:two').map(item => [item.code, expiry(item)]), JSON.stringify(predicate)).toEqual([['formula.value_absent', 'couponAmount']])
			// 歸屬是自己，不是引用的那一個；反例的折抵金額沒有給。
			expect(of('tmp:two')[0]!.sampling).toMatchObject({ definition: of('tmp:two')[0]!.path.split('/')[3], inputs: { [space.ids['tmp:amount']!]: null } })
			expect(of('tmp:two')[0]!.message).not.toContain('(in ')
			// 只引用、或自己先問過的不重複報。
			expect(of('tmp:three')).toEqual([])
			expect(of('tmp:p').filter(item => item.code !== 'property.counterexample').map(item => [item.code, expiry(item)])).toEqual([['property.value_absent', 'couponAmount'], ['property.value_absent', 'couponAmount']])
			// 性質在那裡沒有答案，所以不能說證明了（D539）；沒有的值由那個定義報，這裡只說沒有查完。
			expect(of('tmp:q').map(item => [item.code, item.kind])).toEqual([['property.sampling_incomplete', 'checkIncomplete']])
			expect(of('tmp:q')[0]!.message).toContain('the Predicate earlier uses a value that is not given (couponExpiresAt), which is reported on its own')
		}
	}, 30_000)

	it('names the noun or field that is not given, in the message and in both languages of the Workbench', async () => {
		const space = await workspace([rule('tmp:naive', { expression: { predicates: { stillValid: { predicate: notExpired } }, formulas: { raw: { type: { type: 'integer' }, expression: { op: 'sum', list: 'lines', of: { field: 'gift' } } } } } })])
		const naive = (await found(space, 'tmp:naive')).filter(item => item.code === 'formula.value_absent')
		// 預設值只在需求寫了時才建議，不當成消掉診斷的辦法（D523）。
		for (const item of naive) expect(item.message).toMatch(/say what happens without it.*coalesce only if the requirement states one/)
		expect(naive.map(item => item.missing).sort()).toEqual(['couponExpiresAt', 'lines.gift'])
		for (const item of naive) expect(item.message).toContain(`(${item.missing})`)
		// 就緒檢查把它帶到 Workbench；兩個語系的句子都有 `{name}` 的位置。
		const readiness = await handoffReadiness(space, 'tmp:naive')
		expect(readiness.filter(item => item.finding.code === 'formula.value_absent').map(item => item.missing).sort()).toEqual(['couponExpiresAt', 'lines.gift'])
		for (const locale of ['zh-TW', 'en-US']) {
			const catalog = JSON.parse(await readFile(new URL(`../app/i18n/locales/${locale}.json`, import.meta.url), 'utf8')) as { diagnostics: Record<string, Record<string, string>> }
			for (const group of ['formula', 'property', 'effect', 'anchor']) expect(catalog.diagnostics[group]!.value_absent__missing, `${locale} ${group}`).toContain('{name}')
		}
	})

	it('reports it on the definition that finds it when the one that reads it does not know', async () => {
		// 抽樣在 `rare` 碰不到 637；`later` 自己寫了 637，所以碰得到，讀到的是 `rare`，而 `rare` 自己沒有報。要剛好抽到 637、又沒有折抵金額：抽樣的種子是內容（包括 ID），ID 每次不同，
		// 一個 `later` 約 0.4% 抽不到（量過 30,000 組 ID，和負載無關），所以寫三個一樣的，看抽到的那幾個。
		const square = { op: 'mul', args: [{ noun: 'serial' }, { noun: 'serial' }] }
		const is637: JsonObject = { predicate: { op: 'all', args: [{ op: 'eq', args: [{ noun: 'serial' }, int(637)] }, { predicate: 'rare' }] } }
		const space = await workspace([
			SERIAL,
			rule('tmp:rare', { expression: { predicates: { rare: { predicate: { op: 'any', args: [not({ op: 'eq', args: [square, int(405_769)] }), { op: 'gt', args: [amount, int(3)] }] } } } } }),
			rule('tmp:later', { expression: { predicates: { laterA: is637, laterB: is637, laterC: is637 } } }),
		])
		expect(absences(await found(space, 'tmp:rare'))).toEqual([])
		const later = (await found(space, 'tmp:later')).filter(item => item.code === 'formula.value_absent')
		expect(later.length).toBeGreaterThan(0)
		for (const item of later) expect([item.missing, item.message.includes('(in ')]).toEqual(['couponAmount', true])
	}, 30_000)

	it('says the check did not finish when another failure hides whether a value is missing', async () => {
		// `orderTotal` 是 0 時先除以 0；只有 `serial` 是 637 時才讀到沒有的折抵金額，抽樣碰不到。
		const quotient = (divisor: unknown) => ({ op: 'div', args: [int(10), divisor], scale: 2, rounding: 'half-up' })
		const rare = (then: unknown) => ({ op: 'if', condition: { op: 'eq', args: [{ op: 'mul', args: [{ noun: 'serial' }, { noun: 'serial' }] }, int(405_769)] }, then, else: int(0) })
		const formula = (key: string, expression: unknown) => ({ [key]: { type: { type: 'decimal', scale: 2 }, expression } })
		const space = await workspace([
			SERIAL,
			rule('tmp:hidden', { expression: { formulas: formula('share', { op: 'add', args: [quotient({ noun: 'orderTotal' }), rare(amount)] }) } } as JsonObject),
			rule('tmp:seen', { expression: { formulas: formula('plain', quotient({ noun: 'orderTotal' })) } } as JsonObject),
			rule('tmp:refers', { expression: { predicates: { bigShare: { predicate: { op: 'gt', args: [{ formula: 'share' }, int(3)] } } } } } as JsonObject),
			rule('tmp:p', { expression: { properties: { positive: { holds: { op: 'gte', args: [{ op: 'add', args: [quotient({ noun: 'orderTotal' }), rare(amount)] }, int(0)] } } } } } as JsonObject),
		])
		const codes = async (alias: string) => (await found(space, alias)).filter(item => item.level === 'advisory').map(item => [item.kind, item.code]).sort()
		expect(await codes('tmp:hidden')).toEqual([['checkIncomplete', 'formula.sampling_incomplete'], ['information', 'formula.branch_not_sampled'], ['unfinished', 'formula.evaluation_failure']])
		// 讀不到可以不給的值時沒有這個問題。
		expect(await codes('tmp:seen')).toEqual([['unfinished', 'formula.evaluation_failure']])
		// 只引用別的定義的，由那個定義自己說沒有查完。
		expect(await codes('tmp:refers')).toEqual([])
		expect(await codes('tmp:p')).toEqual([['checkIncomplete', 'property.sampling_incomplete']])
	}, 30_000)

	it('reports a property that uses it, or whose followUp gives none to a required noun', async () => {
		const property = (holds: JsonObject, followUp?: JsonObject): JsonObject => ({ holds, ...(followUp ? { followUp } : {}) })
		const space = await workspace([rule('tmp:p', { expression: { properties: {
			direct: property({ op: 'gte', args: [amount, int(0)] }),
			asked: property({ op: 'any', args: [not(given(amount)), { op: 'gte', args: [amount, int(0)] }] }),
			step: property({ op: 'gte', args: [{ noun: 'orderTotal', run: 'followUp' }, int(0)] }, { orderTotal: amount }),
			cleared: property(not(given({ ...amount, run: 'followUp' })), { couponAmount: ABSENT }),
		} } })])
		const list = await found(space, 'tmp:p')
		const keyOf = async () => Object.fromEntries(Object.entries(((await stored(space.engine, 'rule', space.ids['tmp:p']!)).expression as unknown as { properties: Record<string, { key: string }> }).properties).map(([id, item]) => [id, item.key]))
		const keys = await keyOf()
		expect(list.filter(item => item.code === 'property.value_absent').map(item => keys[item.path.split('/')[3]!]).sort()).toEqual(['direct', 'step'])
		expect(list.filter(item => item.code === 'property.counterexample')).toEqual([])
	})
})

describe('examples, trial evaluation and example data (acceptance 2, 4, 8)', () => {
	it('gives null for a column without a value and leaves a field out, and compares both ways', async () => {
		const { engine, ids } = await workspace([scenario(ROWS)])
		const examples = (await validate(engine)).filter(item => item.node === ids['tmp:s'])
		expect(examples.filter(item => item.level === 'error' || item.kind === 'knownContradiction' || item.kind === 'unfinished')).toEqual([])
		const view = (await readSemanticNodeById(engine, ids['tmp:s']!)).view!
		const rows = (view.node.data.examples as { rows: { values: JsonObject; expect: JsonObject }[] }).rows
		expect(rows[0]!.values.couponAmount).toBe(null)
		expect(rows[1]!.values.lines).toEqual([{ sku: 'a' }, { sku: 'b', gift: '2' }])
		expect(view.examples!.rows![0]!.expects.find(item => item.display === 'appliedAmount')).toMatchObject({ actual: null, status: 'consistent' })

		const wrong = await workspace([scenario([row({ couponAmount: '30' }, { appliedAmount: null }), row({}, { appliedAmount: '30' })])])
		const mismatches = (await found(wrong, 'tmp:s')).filter(item => item.code === 'example.mismatch').map(item => item.message)
		expect(mismatches.length).toBe(2)
		expect(mismatches[0]).toContain('expects no value')
		expect(mismatches[1]).toContain('computes no value')
	})

	it('leaving the column out is a missing value, and null needs an optional type (B)', async () => {
		const missing = { ...row({}, {}) as { values: JsonObject } }
		const { couponAmount: _left, ...values } = missing.values
		void _left
		const first = await workspace([scenario([{ ...missing, values } as JsonObject])])
		expect((await found(first, 'tmp:s')).filter(item => item.level === 'error').map(item => item.path.split('/').slice(0, 5).join('/'))).toEqual(['/examples/rows/0/values'])
		const second = await workspace([scenario([row({ orderTotal: null, lines: [{ gift: '1' }] }, { payable: null })])])
		const errors = (await found(second, 'tmp:s')).filter(item => item.level === 'error')
		expect(errors.map(item => item.code)).toEqual(['example.value_invalid', 'example.value_invalid', 'example.value_invalid'])
		expect(errors.map(item => item.message).join()).toContain('null means the value is not given')
		expect(errors.map(item => item.message).join()).toContain('make the type optional only if the requirement says the value may be missing')
		const third = await workspace()
		expect((await refusalOf(write(third.engine, [{ ...scenario([row({ lines: [{ sku: 'a', gift: null }] }, {})]), alias: 'tmp:x' } as SemanticOperation].map(item => JSON.parse(JSON.stringify(item).replaceAll('tmp:r', third.ids['tmp:r']!)) as SemanticOperation)))).map(item => item.message).join()).toContain('leave the field out')
	})

	it('a row that uses a missing value has no answer, and stays that row\'s own finding', async () => {
		const space = await workspace([rule('tmp:naive', { expression: { predicates: { stillValid: { predicate: notExpired } } } }), scenario([row({}, { stillValid: true })], { inputs: COLUMNS.inputs, expects: ['stillValid'] })])
		expect((await found(space, 'tmp:s')).filter(item => item.code === 'example.not_evaluable').map(item => [item.level, item.kind, item.message.includes('VALUE_ABSENT')])).toEqual([['advisory', 'unfinished', true]])
	})

	it('keeps no value apart from an empty text, and types example data the same way', async () => {
		const { engine } = await workspace([rule('tmp:n', { expression: { predicates: { noNote: { predicate: { op: 'eq', args: [{ noun: 'note' }, { literal: { type: 'text', value: '' } }] } }, hasNote: { predicate: given({ noun: 'note' }) } } } })])
		const index = await indexOf(engine)
		const value = async (note: unknown) => (await evaluateInIndex(index, { definitions: ['hasNote', 'noNote'], inputs: { note } })).results.map(item => 'value' in item ? item.value : 'code' in item ? item.code : undefined)
		expect(await value('')).toEqual([true, true])
		expect(await value(null)).toEqual([false, 'VALUE_ABSENT'])
	})

	it('writes null into the Gherkin export, and shows the case without a value as a domain end with a row to fill in', async () => {
		const { engine, ids } = await workspace([scenario([ROWS[1]!])])
		const text = (await exportGherkin(engine, { id: ids['tmp:f']! })).files.map(item => item.content).join('\n')
		expect(text).toContain('到期日是 null')
		const report = computeCoverage(await indexOf(engine))
		const uncovered = (await report).findings.filter(item => item.code === 'example.boundary_uncovered' && item.nodeId === ids['tmp:r'] && item.message.includes('without a value'))
		expect(uncovered.map(item => item.target).sort()).toEqual([ids['tmp:amount'], (await readSemanticNodeById(engine, ids['tmp:r']!)).view!.definitions!.find(item => item.key === 'appliedAmount')!.id].sort())
		expect(uncovered.find(item => item.target === ids['tmp:amount'])!.suggestions![0]!.values).toMatchObject({ [ids['tmp:amount']!]: null })
		// 有一列沒有折抵金額、折抵了多少也算出沒有值：兩個都不再列。
		const covered = await workspace([scenario(ROWS)])
		const later = (await computeCoverage(await indexOf(covered.engine))).findings.filter(item => item.code === 'example.boundary_uncovered' && item.nodeId === covered.ids['tmp:r'] && item.message.includes('without a value'))
		expect(later).toEqual([])
	})

	it('counts a row whose isPresent stops before any comparison as the case without a value, and only for the Rules that row reaches', async () => {
		// 唯一的比較在 `isPresent` 後面：沒有備註的那一列短路，什麼比較都沒算到，但它正是沒有值的例子。
		const noted: JsonObject = { op: 'all', args: [given({ noun: 'note' }), { op: 'eq', args: [{ noun: 'note' }, { literal: { type: 'text', value: '急件' } }] }] }
		const urgent = rule('tmp:u', { expression: { predicates: { isUrgent: { predicate: noted } } } })
		// 另一條 Rule 也讀備註，但是沒有任何一列求它的值。
		const other = rule('tmp:o', { expression: { predicates: { hasNote: { predicate: given({ noun: 'note' }) } } } })
		const rows = (list: readonly JsonObject[]): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:n', data: { title: '急件', given: ['有備註'], when: ['看備註'], then: ['知道急不急'], demonstrates: ['tmp:u'], examples: { inputs: ['note'], expects: ['isUrgent'], rows: list.map(item => ({ source: 'requirement', ...item })) } } as unknown as JsonObject })
		const ends = async (list: readonly JsonObject[]) => {
			const space = await workspace([urgent, other, rows(list)])
			const report = await computeCoverage(await indexOf(space.engine))
			return ['tmp:u', 'tmp:o'].map(alias => ({
				boundaries: report.rows.find(item => item.nodeId === space.ids[alias])!.boundaries,
				missing: report.findings.filter(item => item.code === 'example.boundary_uncovered' && item.nodeId === space.ids[alias]).map(item => item.message.split(', which')[0]),
			}))
		}
		const without = 'No example row that reaches this Rule has the noun note without a value'
		const present = { values: { note: '急件' }, expect: { isUrgent: true } }
		expect(await ends([present, { values: { note: null }, expect: { isUrgent: false } }])).toMatchObject([
			{ boundaries: { rows: 2, domainEnds: { covered: 1, total: 1 } }, missing: [] },
			{ boundaries: { rows: 0, domainEnds: { covered: 0, total: 1 } }, missing: [without] },
		])
		expect((await ends([present]))[0]).toMatchObject({ boundaries: { rows: 1, domainEnds: { covered: 0, total: 1 } }, missing: [without] })
	})

	it('does not count a value the row gives when the Rule stops before it reads it', async () => {
		// 沒有備註就停：同一列給了 0，但這條 Rule 沒有讀到訂單金額。另一條 Rule 在同一列讀了，算它自己的。
		const both: JsonObject = { op: 'all', args: [given({ noun: 'note' }), { op: 'gt', args: [{ noun: 'orderTotal' }, int(10)] }] }
		const noted = rule('tmp:u', { expression: { predicates: { isLargeNoted: { predicate: both } } } })
		const plain = rule('tmp:o', { expression: { predicates: { isLarge: { predicate: { op: 'gt', args: [{ noun: 'orderTotal' }, int(10)] } } } } })
		const rows = (list: readonly JsonObject[]): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:n', data: { title: '大單', given: ['有訂單'], when: ['看金額'], then: ['知道大不大'], demonstrates: ['tmp:u', 'tmp:o'], examples: { inputs: ['note', 'orderTotal'], expects: ['isLargeNoted', 'isLarge'], rows: list.map(item => ({ source: 'requirement', ...item })) } } as unknown as JsonObject })
		const missing = async (list: readonly JsonObject[]) => {
			const space = await workspace([noted, plain, rows(list)])
			const report = await computeCoverage(await indexOf(space.engine))
			return ['tmp:u', 'tmp:o'].map(alias => report.findings.filter(item => item.code === 'example.boundary_uncovered' && item.nodeId === space.ids[alias] && item.message.includes('orderTotal') && item.message.includes('declared min')).length)
		}
		const expects = { isLargeNoted: false, isLarge: false }
		expect(await missing([{ values: { note: null, orderTotal: '0' }, expect: expects }])).toEqual([1, 0])
		expect(await missing([{ values: { note: '急件', orderTotal: '0' }, expect: expects }])).toEqual([0, 0])
	})

	it('suggests a row for an end that only a definition without a value reaches', async () => {
		// 訂單金額是 0 時沒有值：算得出來（沒有值），所以這一列補得到 0 這個端點。
		const paid = { type: { type: 'integer', optional: true }, expression: { op: 'if', condition: { op: 'gt', args: [{ noun: 'orderTotal' }, int(0)] }, then: { noun: 'orderTotal' }, else: ABSENT } }
		const space = await workspace([rule('tmp:z', { expression: { formulas: { paid } } }), { op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '付款', given: ['有訂單'], when: ['付款'], then: ['看到金額'], demonstrates: ['tmp:z'], examples: { inputs: ['orderTotal'], expects: ['paid'], rows: [{ source: 'requirement', values: { orderTotal: '100' }, expect: { paid: '100' } }] } } as unknown as JsonObject }])
		const low = (await computeCoverage(await indexOf(space.engine))).findings.filter(item => item.code === 'example.boundary_uncovered' && item.nodeId === space.ids['tmp:z'] && item.target === space.ids['tmp:total'] && item.suggestions?.some(suggestion => suggestion.values[space.ids['tmp:total']!] === '0'))
		expect(low.length).toBe(1)
	})

	it('hands off the type, the JSON Schema and the generated text that say a value may be missing', async () => {
		const { engine, ids } = await workspace([rule('tmp:naive', { expression: { predicates: { stillValid: { predicate: notExpired } } } }), scenario(ROWS)])
		const index = await indexOf(engine)
		const context = await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { kind: 'branch', name: 'main' }, scope: ids['tmp:r']!, gitCommit: 'commit-1', revisionOf: () => undefined, threads: async () => [] } as unknown as Parameters<typeof buildHandoffContext>[0])
		const handed = context.nouns.find(item => item.key === 'couponAmount')!
		expect(handed.type).toBe('optional integer')
		expect(handed.jsonSchema).toMatchObject({ anyOf: [{ type: 'string' }, { type: 'null' }] })
		expect(context.definitions.find(item => item.key === 'appliedAmount')!.text).toContain('else no value')
		const content = (await handoffContentReader(index)(ids['tmp:s']!))!
		expect(JSON.stringify(content)).toContain('null')
	})

	it('mutates definitions that may have no value without failing', async () => {
		const { engine, ids } = await workspace([scenario(ROWS)])
		const report = await ruleSpecMutation(await indexOf(engine), ids['tmp:r']!)
		expect(report.status).toBe('complete')
		expect(report.counts.killed).toBeGreaterThan(0)
	})

	it('suggests a row without a value for a table mutant that only such a row tells apart', async () => {
		const table = { key: 'gate', inputs: ['couponAmount', 'orderTotal'], outputs: [{ key: 'level', type: { type: 'enum', values: ['none', 'some'] } }], hitPolicy: 'first', rules: [{ key: 'small', when: { couponAmount: ABSENT, orderTotal: { lt: '50' } }, then: { level: 'none' } }, { key: 'rest', then: { level: 'some' } }] }
		const { engine, ids } = await workspace([rule('tmp:t', { decisionTable: table } as unknown as JsonObject), scenario([row({ couponAmount: '3' }, { 'gate.level': 'some' })], { inputs: COLUMNS.inputs, expects: ['gate.level'] })])
		const report = await ruleSpecMutation(await indexOf(engine), ids['tmp:t']!)
		const values = report.findings.flatMap(item => item.suggestions ?? []).map(item => item.values)
		expect(values.map(item => [item[ids['tmp:amount']!], item[ids['tmp:total']!]]).sort()).toEqual([[null, '49'], [null, '50']])
	})
})

describe('decision tables with a column that may have no value (acceptance 5; D498 (1), D326)', () => {
	const table = (rules: readonly JsonObject[], rest: JsonObject = {}): JsonObject => ({ decisionTable: { key: 'discount', inputs: ['couponAmount'], outputs: [{ key: 'level', type: { type: 'enum', values: ['none', 'small', 'large'] } }], hitPolicy: 'unique', rules: [...rules], ...rest } })
	const SMALL = { key: 'small', when: { couponAmount: { lt: '50' } }, then: { level: 'small' } }
	const LARGE = { key: 'large', when: { couponAmount: { gte: '50' } }, then: { level: 'large' } }
	const NONE = { key: 'none', when: { couponAmount: ABSENT }, then: { level: 'none' } }
	const of = (list: Awaited<ReturnType<typeof validate>>) => list.filter(item => item.code.startsWith('decision_table.')).map(item => [item.level, item.code, item.message.split(' (11')[0]!])

	it('is a gap until the table says what no value means, and a row without a value lands on that rule', async () => {
		const open = await workspace([rule('tmp:t', table([SMALL, LARGE]))])
		expect(of(await found(open, 'tmp:t'))).toEqual([['advisory', 'decision_table.gap', 'No rule answers couponAmount has no value']])
		const rows = [row({}, { 'discount.level': 'none' }), row({ couponAmount: '50' }, { 'discount.level': 'large' })]
		const closed = await workspace([rule('tmp:t', table([SMALL, LARGE, NONE])), scenario(rows, { inputs: COLUMNS.inputs, expects: ['discount.level'] })])
		const all = await validate(closed.engine)
		expect(all.filter(item => item.level === 'error' || item.kind === 'knownContradiction' || (item.kind === 'unfinished' && item.node !== closed.ids['tmp:f']))).toEqual([])
		const read = (await readSemanticNodeById(closed.engine, closed.ids['tmp:t']!)).view!
		expect((read.node.data.decisionTable as { rules: { when: JsonObject }[] }).rules[2]!.when).toEqual({ couponAmount: ABSENT })
		const index = await indexOf(closed.engine)
		const decide = async (value: unknown) => (await evaluateInIndex(index, { definitions: ['discount'], inputs: { couponAmount: value } })).results[0]
		expect(await decide(null)).toMatchObject({ status: 'decided', outputs: { level: 'none' } })
		expect(await decide('3')).toMatchObject({ status: 'decided', outputs: { level: 'small' } })
	})

	it('writes any value as { absent: false }, sees overlaps and infeasible combinations with it, and keeps a wildcard for both', async () => {
		const space = await workspace([rule('tmp:t', table([{ key: 'any', when: { couponAmount: { absent: false } }, then: { level: 'small' } }, NONE])), rule('tmp:u', table([LARGE, SMALL], { key: 'two', infeasible: [{ when: { couponAmount: ABSENT }, why: '這裡一定有折價券。' }] })), rule('tmp:v', table([{ key: 'all', then: { level: 'small' } }, NONE], { key: 'three' }))])
		expect(of(await found(space, 'tmp:t'))).toEqual([])
		expect(of(await found(space, 'tmp:u'))).toEqual([])
		expect(of(await found(space, 'tmp:v'))).toEqual([['advisory', 'decision_table.contradiction', 'The rules all, none give different outputs for couponAmount has no value under the unique hit policy.']])
	})

	it('refuses a malformed absent cell and an optional output (A), and reports absent on a column that always has a value (B)', async () => {
		const { engine, ids } = await workspace([rule('tmp:t', { decisionTable: { ...(table([NONE]).decisionTable as JsonObject), key: 'always', inputs: ['orderTotal'], rules: [{ key: 'none', when: { orderTotal: ABSENT }, then: { level: 'none' } }] } } as JsonObject)])
		expect((await found({ engine, ids }, 'tmp:t')).filter(item => item.level === 'error').map(item => item.code)).toEqual(['decision_table.cell_type'])
		const attempt = (data: JsonObject) => refusal(write(engine, [{ op: 'create', kind: 'rule', data: { parent: ids['tmp:f']!, statement: 'X。', ...data } as JsonObject }]))
		const base = '/operations/0/data/decisionTable'
		expect(await attempt(table([{ ...NONE, when: { couponAmount: { absent: 'yes' } } }]))).toEqual([['semantic.decision_table_invalid', `${base}/rules/0/when/couponAmount`]])
		expect(await attempt(table([{ ...NONE, when: { couponAmount: { absent: true, lt: '3' } } }]))).toEqual([['semantic.decision_table_invalid', `${base}/rules/0/when/couponAmount`]])
		expect(await attempt(table([{ key: 'a', then: { level: '1' } }], { outputs: [{ key: 'level', type: { type: 'integer', optional: true } }] }))).toEqual([['semantic.decision_table_invalid', `${base}/outputs/0/type/optional`]])
	})

	it('an output that borrows an optional noun type always has a value', async () => {
		const space = await workspace([
			rule('tmp:t', { decisionTable: { key: 'fixed', inputs: ['couponAmount'], outputs: [{ key: 'off', type: { noun: 'couponAmount' } }], hitPolicy: 'unique', rules: [{ key: 'none', when: { couponAmount: ABSENT }, then: { off: '1' } }, { key: 'some', when: { couponAmount: { absent: false } }, then: { off: '5' } }] } }),
			rule('tmp:u', { expression: { formulas: { doubled: { type: { type: 'integer' }, expression: { op: 'add', args: [{ output: 'fixed.off' }, { output: 'fixed.off' }] } } } } }),
		])
		expect((await found(space, 'tmp:u')).filter(item => item.level !== 'warning')).toEqual([])
		expect(of(await found(space, 'tmp:t'))).toEqual([])
	})
})

describe('operations: effects, their conflicts and the rows after them (acceptance 6; D463, D464, D495)', () => {
	const outcome = (key: string, kind: string, rest: JsonObject = {}) => ({ key, code: key.toUpperCase(), title: key, kind, ...rest })
	const OPERATION: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'useCoupon', title: '用掉折價券', params: ['couponAmount'], outcomes: [outcome('used', 'success', { changes: ['couponAmount', 'orderTotal'] }), outcome('noCoupon', 'failure')] } as unknown as JsonObject }
	const guard = rule('tmp:g', { statement: '有折價券才能用。', anchors: [{ operationId: 'useCoupon', kind: 'condition', outcome: 'noCoupon', predicate: 'hasCoupon' }], expression: { predicates: { hasCoupon: { predicate: given(amount) } } } })
	const effect = (alias: string, set: JsonObject): SemanticOperation => rule(alias, { anchors: [{ operationId: 'useCoupon', kind: 'effect', outcome: 'used' }], expression: { effects: [{ outcome: 'used', set }] } })
	const reduced = { op: 'sub', args: [{ noun: 'orderTotal' }, amount] }

	it('sets a noun to no value, computes the rows after it, and trusts the premise that a value is there', async () => {
		const operationScenario = (rows: readonly JsonObject[]): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '用券', given: ['有券'], when: ['使用 {{ref:useCoupon}}'], then: ['看到結果'], demonstrates: ['tmp:g'], examples: { inputs: ['couponAmount', 'orderTotal'], expects: [{ outcome: true }, { after: 'couponAmount' }, { after: 'orderTotal' }], rows: [...rows] } } as unknown as JsonObject })
		const rows = (after: unknown) => [
			{ source: 'requirement', values: { couponAmount: '30', orderTotal: '100' }, expect: { outcome: 'used', 'after.couponAmount': after, 'after.orderTotal': '70' } },
			{ source: 'requirement', values: { couponAmount: null, orderTotal: '100' }, expect: { outcome: 'noCoupon', 'after.couponAmount': null, 'after.orderTotal': '100' } },
		] as unknown as JsonObject[]
		const space = await workspace([OPERATION, guard, effect('tmp:e', { couponAmount: ABSENT, orderTotal: reduced }), operationScenario(rows(null))])
		const all = await validate(space.engine)
		expect(absences(all)).toEqual([])
		expect(all.filter(item => item.level === 'error' || item.code.startsWith('example.mismatch') || item.code.startsWith('example.not'))).toEqual([])
		const wrong = await workspace([OPERATION, guard, effect('tmp:e', { couponAmount: ABSENT, orderTotal: reduced }), operationScenario(rows('30'))])
		expect((await found(wrong, 'tmp:s')).filter(item => item.code === 'example.mismatch').map(item => item.message.includes('computes no value after'))).toEqual([true])
	})

	it('counts the value after the operation for a Rule that is checked after it', async () => {
		// 列給的是 30，用掉之後沒有值：invariant 讀到的是後者。
		const invariant = rule('tmp:i', { anchors: [{ operationId: 'useCoupon', kind: 'invariant', outcome: 'used', predicate: 'gone' }], expression: { predicates: { gone: { predicate: not(given(amount)) } } } })
		const used = { op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '用券', given: ['有券'], when: ['使用 {{ref:useCoupon}}'], then: ['看到結果'], demonstrates: ['tmp:i'], examples: { inputs: ['couponAmount', 'orderTotal'], expects: [{ outcome: true }], rows: [{ source: 'requirement', values: { couponAmount: '30', orderTotal: '100' }, expect: { outcome: 'used' } }] } } } as unknown as SemanticOperation
		const space = await workspace([OPERATION, guard, effect('tmp:e', { couponAmount: ABSENT, orderTotal: reduced }), invariant, used])
		const report = await computeCoverage(await indexOf(space.engine))
		const without = (alias: string) => report.findings.filter(item => item.code === 'example.boundary_uncovered' && item.nodeId === space.ids[alias] && item.message.includes('without a value')).length
		expect([without('tmp:i'), without('tmp:g')]).toEqual([0, 1])
	})

	it('reports an effect that uses a value nothing guarantees, in a focused validation too', async () => {
		const { engine, ids } = await workspace([OPERATION, effect('tmp:e', { orderTotal: reduced, couponAmount: ABSENT })])
		const all = (await validate(engine)).filter(item => item.node === ids['tmp:e'])
		expect(absences(all)).toEqual([['advisory', 'unfinished', 'effect.value_absent', '/expression/effects']])
		expect(all.find(item => item.code === 'effect.value_absent')!.sampling).toMatchObject({ inputs: { [ids['tmp:amount']!]: null } })
		const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [`semantic/rules/${ids['tmp:e']}.json`]))
		expect(absences(focused.filter(item => item.node === ids['tmp:e']))).toEqual(absences(all))
		// 把可能沒有的值放進必填的名詞也是。
		const copied = await workspace([OPERATION, effect('tmp:e', { orderTotal: amount })])
		expect(absences(await found(copied, 'tmp:e')).length).toBe(1)
		// 給了預設值、或放進可以不給的名詞就不是。
		const kept = await workspace([OPERATION, effect('tmp:e', { couponAmount: amount, orderTotal: { op: 'coalesce', args: [amount, int(0)] } })])
		expect(absences(await found(kept, 'tmp:e'))).toEqual([])
	})

	it('reports what an effect reads itself behind a formula that is reported, whatever the order (#304 review)', async () => {
		const half = { formula: 'half' }
		const gift: SemanticOperation = { op: 'create', kind: 'noun', alias: 'tmp:gift', data: noun('giftCount', '贈品數', { type: 'integer', min: '0', max: '9', optional: true }) }
		const formula = rule('tmp:h', { expression: { formulas: { half: { type: { type: 'integer' }, expression: { op: 'add', args: [amount, int(1)] } } } } })
		const read = async (value: unknown) => {
			const space = await workspace([OPERATION, gift, formula, effect('tmp:e', { orderTotal: value } as JsonObject)])
			const list = await validate(space.engine)
			expect(list.filter(item => item.node === space.ids['tmp:h']).map(item => [item.code, item.missing])).toEqual([['formula.value_absent', 'couponAmount']])
			return list.filter(item => item.node === space.ids['tmp:e'] && item.level === 'advisory').map(item => [item.code, item.missing])
		}
		expect(await read({ op: 'min', args: [half, { noun: 'giftCount' }] })).toEqual([['effect.value_absent', 'giftCount']])
		expect(await read({ op: 'min', args: [{ noun: 'giftCount' }, half] })).toEqual([['effect.value_absent', 'giftCount']])
		expect(await read(half)).toEqual([])
		expect(await read({ op: 'min', args: [half, { op: 'coalesce', args: [{ noun: 'giftCount' }, int(0)] }] })).toEqual([])
	}, 30_000)

	it('says the check did not finish when an effect fails for another reason first', async () => {
		// 除以 0 自己報（D540）；有沒有讀到沒給的值還是問不出來，兩筆都列，和公式相同。
		const quotient = { op: 'div', args: [int(10), { noun: 'orderTotal' }], scale: 0, rounding: 'down' }
		const square = { op: 'mul', args: [{ noun: 'serial' }, { noun: 'serial' }] }
		const hidden = { op: 'add', args: [quotient, { op: 'if', condition: { op: 'eq', args: [square, int(405_769)] }, then: amount, else: int(0) }] }
		const space = await workspace([OPERATION, SERIAL, effect('tmp:e', { orderTotal: hidden } as JsonObject), effect('tmp:only', { couponAmount: { op: 'if', condition: { op: 'gt', args: [quotient, int(3)] }, then: int(1), else: int(2) } } as unknown as JsonObject)])
		expect((await found(space, 'tmp:e')).filter(item => item.level === 'advisory').map(item => [item.kind, item.code])).toEqual([['unfinished', 'effect.evaluation_failure'], ['checkIncomplete', 'effect.value_check_incomplete']])
		expect((await found(space, 'tmp:only')).filter(item => item.level === 'advisory').map(item => [item.kind, item.code])).toEqual([['unfinished', 'effect.evaluation_failure']])
	}, 30_000)

	it('two effects agree when both set no value, and conflict when only one does', async () => {
		const conflicts = async (first: unknown, second: unknown, premise: readonly SemanticOperation[] = [guard]) => {
			const space = await workspace([OPERATION, ...premise, effect('tmp:a', { couponAmount: first } as JsonObject), effect('tmp:b', { couponAmount: second } as JsonObject)])
			return (await validate(space.engine)).filter(item => item.code.startsWith('effect.conflict')).map(item => item.code)
		}
		expect(await conflicts(ABSENT, ABSENT)).toEqual([])
		expect(await conflicts(ABSENT, amount)).toEqual(['effect.conflict'])
		expect(await conflicts(amount, amount)).toEqual([])
		// 沒有折價券時一個沒有值、一個是 1；condition 保證有折價券時就看不到差別。
		expect(await conflicts(amount, { op: 'coalesce', args: [amount, int(1)] })).toEqual([])
		expect(await conflicts(amount, { op: 'coalesce', args: [amount, int(1)] }, [])).toEqual(['effect.conflict'])
		expect(await conflicts({ op: 'if', condition: given(amount), then: ABSENT, else: int(5) }, ABSENT)).toEqual([])
		expect(await conflicts({ op: 'if', condition: { op: 'gt', args: [{ op: 'coalesce', args: [amount, int(1)] }, int(50)] }, then: ABSENT, else: amount }, amount)).toEqual(['effect.conflict'])
	}, 60_000)

	const PARCELS: SemanticOperation = { op: 'create', kind: 'noun', alias: 'tmp:parcels', data: noun('parcels', '包裹', { type: 'list', identity: 'code', maxItems: 2, fields: [{ key: 'code', type: { type: 'text' } }, { key: 'count', type: { type: 'integer', min: '0', max: '9' } }, { key: 'spare', type: { type: 'integer', min: '0', max: '9', optional: true } }, { key: 'due', type: { type: 'instant', optional: true } }] }) }
	const PACK: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:pack', data: { key: 'pack', title: '裝箱', outcomes: [outcome('packed', 'success', { changes: ['parcels'] }), outcome('refused', 'failure')] } as unknown as JsonObject }
	const pack = (alias: string, set: JsonObject): SemanticOperation => rule(alias, { anchors: [{ operationId: 'pack', kind: 'effect', outcome: 'packed' }], expression: { effects: [{ outcome: 'packed', set: { parcels: { op: 'map', set } } }] } } as unknown as JsonObject)
	const spare = { field: 'spare' }

	it('compares the fields two effects map, with and without a value', async () => {
		const conflicts = async (first: unknown, second: unknown) => {
			const space = await workspace([PARCELS, PACK, pack('tmp:a', { spare: first } as JsonObject), pack('tmp:b', { spare: second } as JsonObject)])
			return (await validate(space.engine)).filter(item => item.code.startsWith('effect.conflict')).map(item => item.code)
		}
		expect(await conflicts(ABSENT, ABSENT)).toEqual([])
		expect(await conflicts(ABSENT, int(1))).toEqual(['effect.conflict'])
		expect(await conflicts(spare, spare)).toEqual([])
		expect(await conflicts(spare, { op: 'coalesce', args: [spare, int(0)] })).toEqual(['effect.conflict'])
	}, 30_000)

	it('reports a mapped field that uses a value that is not given, or gives none to a required field', async () => {
		const reads = async (set: JsonObject) => {
			const space = await workspace([PARCELS, PACK, pack('tmp:a', set)])
			return (await found(space, 'tmp:a')).filter(item => item.code.startsWith('effect.')).map(item => [item.code, item.missing])
		}
		expect(await reads({ spare: { op: 'add', args: [spare, int(1)] } } as unknown as JsonObject)).toEqual([['effect.value_absent', 'parcels.spare']])
		expect(await reads({ count: spare } as unknown as JsonObject)).toEqual([['effect.value_absent', 'parcels.spare']])
		expect(await reads({ spare, count: { op: 'coalesce', args: [spare, int(0)] } } as unknown as JsonObject)).toEqual([])
	}, 30_000)

	it('puts the fields of two effects together in the rows after the operation, and tells no value from a value', async () => {
		const DUE = '2026-07-01T00:00:00Z'
		const mismatches = async (after: JsonObject, order: 'first' | 'last' = 'first', before: JsonObject = { spare: '3', due: DUE }) => {
			const effects = [pack('tmp:a', { spare: ABSENT, due: { field: 'due' } } as unknown as JsonObject), pack('tmp:b', { count: { op: 'add', args: [{ field: 'count' }, int(1)] } } as unknown as JsonObject)]
			const space = await workspace([PARCELS, PACK, ...(order === 'first' ? effects : effects.reverse()), { op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '裝箱', given: ['有包裹'], when: ['做 {{ref:pack}}'], then: ['裝好'], demonstrates: ['tmp:a'], examples: { inputs: ['parcels'], expects: [{ outcome: true }, { after: 'parcels' }], rows: [{ source: 'requirement', values: { parcels: [{ code: 'x', count: '1', ...before }] }, expect: { outcome: 'packed', 'after.parcels': [{ code: 'x', count: '2', ...after }] } }] } } as unknown as JsonObject }])
			const list = await found(space, 'tmp:s')
			expect(list.filter(item => item.level === 'error' || item.code === 'example.not_evaluable')).toEqual([])
			return list.filter(item => item.code === 'example.mismatch').length
		}
		for (const order of ['first', 'last'] as const) {
			// `spare` 改成沒有值：另一個 effect 沒有改它，留下來的不是原本的 3。
			expect(await mismatches({ due: DUE }, order), order).toBe(0)
			expect(await mismatches({ spare: '3', due: DUE }, order), order).toBe(1)
		}
		// 時間的欄位有值和沒有值不同，兩個方向都要報。
		expect(await mismatches({})).toBe(1)
		expect(await mismatches({ due: DUE }, 'first', {})).toBe(1)
		expect(await mismatches({}, 'first', {})).toBe(0)
	}, 60_000)

	it('keeps the inputs without a value in the premise a table gives, whatever the order of its rules', async () => {
		const result = (key: string, cell: unknown, value: string) => ({ key, when: { couponAmount: cell }, then: { result: value } })
		const byTable = rule('tmp:t', { anchors: [{ operationId: 'useCoupon', kind: 'condition' }], decisionTable: { key: 'mayUse', inputs: ['couponAmount'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [result('large', { gte: '50' }, 'used'), result('small', { lt: '50' }, 'noCoupon'), result('none', ABSENT, 'used')], infeasible: [{ when: { couponAmount: { lt: '5' } }, why: '沒有這麼小的折價券。' }] } } as unknown as JsonObject)
		// 兩個 effect 只在沒有折價券時不同。
		const space = await workspace([OPERATION, byTable, effect('tmp:a', { orderTotal: int(1) }), effect('tmp:b', { orderTotal: { op: 'if', condition: given(amount), then: int(1), else: int(2) } })])
		const conflict = (await validate(space.engine)).filter(item => item.code.startsWith('effect.conflict'))
		expect(conflict.map(item => item.code)).toEqual(['effect.conflict'])
		expect(conflict[0]!.sampling).toMatchObject({ inputs: { [space.ids['tmp:amount']!]: null } })
	})

	it('composes the outcome from a table that reads the missing value, for the invariant after the effects', async () => {
		const byTable = rule('tmp:t', { anchors: [{ operationId: 'useCoupon', kind: 'condition' }], decisionTable: { key: 'mayUse', inputs: ['couponAmount'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'no', when: { couponAmount: ABSENT }, then: { result: 'noCoupon' } }, { key: 'yes', when: { couponAmount: { absent: false } }, then: { result: 'used' } }] } })
		const invariant = rule('tmp:i', { anchors: [{ operationId: 'useCoupon', kind: 'invariant', outcome: 'used', predicate: 'gone' }], expression: { predicates: { gone: { predicate: { op: 'any', args: [not(given(amount)), { op: 'gt', args: [amount, int(0)] }] } } } } })
		const space = await workspace([OPERATION, byTable, effect('tmp:e', { couponAmount: ABSENT, orderTotal: reduced }), invariant])
		const all = await validate(space.engine)
		expect(all.filter(item => item.level === 'error')).toEqual([])
		// 表保證有折價券才會到 used：effect 讀得到值，invariant 證得出來。
		expect(absences(all)).toEqual([])
		expect(all.filter(item => item.code.startsWith('anchor.') || item.code.startsWith('operation.'))).toEqual([])
	})
})

describe('Lifecycle guards, anchors and Impact (acceptance 3, 5, 8)', () => {
	const LIFECYCLE = keyViewOf({ subject: { title: '結帳', summary: '券和贈品' }, model: { kind: 'fsm', id: 'checkout', initial: 'open', states: { open: { on: { apply: 'applied', skip: 'skipped' } }, applied: { on: { offerGift: 'both' } }, skipped: {}, both: {} } }, events: { apply: { condition: true }, offerGift: { condition: true } } } as never)
	const guard = (alias: string, key: string, event: string, yes: JsonObject, no: JsonObject): SemanticOperation => rule(alias, { anchors: [{ lifecycleId: 'tmp:l', event, kind: 'condition' }], decisionTable: { key, inputs: ['couponAmount'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'yes', when: { couponAmount: yes }, then: { ok: true } }, { key: 'no', when: { couponAmount: no }, then: { ok: false } }], guards: [{ event, output: 'ok', values: [true] }] } })

	it('tells a state no value can reach under the guards', async () => {
		const unreachable = async (giftWhen: JsonObject, giftNot: JsonObject, applyWhen: JsonObject = { absent: false }, applyNot: JsonObject = ABSENT) => {
			const space = await workspace([{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: LIFECYCLE }, guard('tmp:a', 'mayApply', 'apply', applyWhen, applyNot), guard('tmp:b', 'mayGift', 'offerGift', giftWhen, giftNot)])
			const all = await validate(space.engine)
			expect(all.filter(item => item.level === 'error')).toEqual([])
			return all.filter(item => item.code === 'lifecycle.state_unreachable_under_guards').length
		}
		expect(await unreachable(ABSENT, { absent: false })).toBe(1)
		expect(await unreachable({ gte: '50' }, [ABSENT, { lt: '50' }] as unknown as JsonObject)).toBe(0)
		// 只有沒給時走得到。
		expect(await unreachable(ABSENT, { absent: false }, ABSENT, { absent: false })).toBe(0)
	})

	it('checks a path event that an operation triggers only without a value', async () => {
		const outcome = (key: string, kind: string, rest: JsonObject = {}) => ({ key, code: key.toUpperCase(), title: key, kind, ...rest })
		const operation: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'skipCoupon', title: '不用折價券', outcomes: [outcome('skipped', 'success', { events: [{ lifecycleId: 'tmp:l', event: 'skip' }] }), outcome('hasOne', 'failure')] } as unknown as JsonObject }
		const byTable = rule('tmp:t', { anchors: [{ operationId: 'skipCoupon', kind: 'condition' }], decisionTable: { key: 'maySkip', inputs: ['couponAmount'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'none', when: { couponAmount: ABSENT }, then: { result: 'skipped' } }, { key: 'some', when: { couponAmount: { absent: false } }, then: { result: 'hasOne' } }] } } as unknown as JsonObject)
		const path: SemanticOperation = { op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '跳過', given: ['沒有折價券'], when: ['結帳'], then: ['看到金額'], demonstrates: ['tmp:r'], eventPath: { lifecycleId: 'tmp:l', events: ['skip'] }, examples: { inputs: ['couponAmount'], expects: [], rows: [{ title: '沒有', source: 'requirement', values: { couponAmount: null }, expect: {} }, { title: '有', source: 'requirement', values: { couponAmount: '30' }, expect: {} }] } } as unknown as JsonObject }
		const space = await workspace([{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: LIFECYCLE }, operation, byTable, path])
		const list = await found(space, 'tmp:s')
		expect(list.filter(item => item.level === 'error')).toEqual([])
		// 只有第二列（有折價券）走不到。
		expect(list.filter(item => item.code === 'example.mismatch' || item.code === 'example.not_evaluable').map(item => [item.code, item.path])).toEqual([['example.mismatch', '/examples/rows/1']])
	})

	it('reports an assume that uses a value nothing guarantees', async () => {
		const invariant = (assume: unknown) => rule('tmp:i', { anchors: [{ lifecycleId: 'tmp:l', state: 'applied', kind: 'invariant', predicate: 'positive', assume }], expression: { predicates: { positive: { predicate: { op: 'gte', args: [{ noun: 'orderTotal' }, int(0)] } } } } } as unknown as JsonObject)
		const lifecycle: SemanticOperation = { op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: LIFECYCLE }
		expect(absences(await found(await workspace([lifecycle, invariant({ op: 'gt', args: [amount, int(5)] })]), 'tmp:i'))).toEqual([['advisory', 'unfinished', 'anchor.value_absent', '/anchors/0']])
		expect(absences(await found(await workspace([lifecycle, invariant({ op: 'all', args: [given(amount), { op: 'gt', args: [amount, int(5)] }] })]), 'tmp:i'))).toEqual([])
	})

	it('reaches the rules and rows that use the noun when it becomes optional', async () => {
		const { engine, ids } = await workspace([scenario(ROWS)])
		const affected = computeImpact(await indexOf(engine), [ids['tmp:amount']!], PRODUCT_IMPACT_POLICY).map(item => item.id)
		expect(affected).toContain(ids['tmp:r'])
		const before = (await stored(engine, 'noun', ids['tmp:total']!)).type as JsonObject
		const data = (await readSemanticNodeById(engine, ids['tmp:total']!)).view!.node.data
		await write(engine, [{ op: 'update', id: ids['tmp:total']!, data: { ...data, type: { ...before, optional: true } } as JsonObject }], { [ids['tmp:total']!]: await revisionOf(engine, 'noun', ids['tmp:total']!) })
		expect(absences((await validate(engine)).filter(item => item.node === ids['tmp:r']))).toEqual([['advisory', 'unfinished', 'formula.value_absent', '/expression/formulas']])
	})
})

describe('effects against an independent evaluator (acceptance 3, 6)', () => {
	type Value = number | null
	type Inputs = Readonly<Record<'a' | 'b' | 'r', Value>>
	type Tree = Readonly<{ op?: string; noun?: string; absent?: boolean; literal?: Readonly<{ value: string }>; args?: readonly Tree[]; condition?: Tree; then?: Tree; else?: Tree }>
	type Cell = string | Readonly<{ absent?: boolean; lt?: string; gte?: string }> | undefined
	class Absent extends Error {}
	const NAMES = ['a', 'b', 'r'] as const
	/** 不用平台和 bedrock 的程式：`node` 是值（null 是沒有），`truth` 是成立與否；直接用到沒有的值時丟 {@link Absent}。 */
	const node = (value: Tree, at: Inputs): Value => {
		const [first, second] = value.args ?? []
		if (value.absent) return null
		if (value.literal) return Number(value.literal.value)
		if (value.noun) return at[value.noun as 'a']
		const needed = (item: Tree) => { const found = node(item, at); if (found === null) throw new Absent(); return found }
		if (value.op === 'if') return truth(value.condition!, at) ? node(value.then!, at) : node(value.else!, at)
		if (value.op === 'coalesce') return node(first!, at) ?? node(second!, at)
		return needed(first!) + needed(second!)
	}
	const truth = (value: Tree, at: Inputs): boolean => {
		const [first, second] = value.args!
		if (value.op === 'isPresent') return node(first!, at) !== null
		if (value.op === 'not') return !truth(first!, at)
		if (value.op === 'any') return truth(first!, at) || truth(second!, at)
		if (value.op === 'all') return truth(first!, at) && truth(second!, at)
		const [left, right] = [node(first!, at), node(second!, at)]
		if (left === null || right === null) throw new Absent()
		return value.op === 'eq' ? left === right : left < right
	}
	const cellHolds = (cell: Cell, value: Value): boolean => cell === undefined || (typeof cell === 'string' ? value === Number(cell) : cell.absent !== undefined ? cell.absent === (value === null) : value !== null && (cell.lt === undefined || value < Number(cell.lt)) && (cell.gte === undefined || value >= Number(cell.gte)))
	const all: readonly Inputs[] = [null, 0, 1, 2].flatMap(a => [null, 0, 1, 2].flatMap(b => [0, 1, 2].map(r => ({ a, b, r }))))
	const outcomeOf = <T>(compute: () => T): T | Absent => { try { return compute() } catch (error) { if (error instanceof Absent) return error; throw error } }

	const seeds = Number(process.env.OPTIONAL_EFFECT_CASES ?? 14)
	it(`finds the same conflicts and missing values as trying every input (${seeds} random models)`, async () => {
		let state = Number(process.env.OPTIONAL_EFFECT_SEED ?? 7)
		const random = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 65536) % n }
		const leaf = (): Tree => random(4) === 0 ? int(random(3)) : { noun: NAMES[random(3)]! }
		const expression = (depth: number): Tree => {
			const kind = depth === 0 ? 0 : random(6)
			if (kind <= 1) return leaf()
			if (kind === 2) return { op: 'add', args: [leaf(), leaf()] }
			if (kind === 3) return { op: 'coalesce', args: [expression(depth - 1), leaf()] }
			return { op: 'if', condition: predicate(1), then: expression(depth - 1), else: random(3) === 0 ? ABSENT : expression(depth - 1) }
		}
		const predicate = (depth: number): Tree => {
			const kind = random(depth === 0 ? 3 : 6)
			if (kind === 0) return given({ noun: NAMES[random(2)]! }) as Tree
			if (kind <= 2) return { op: random(2) ? 'eq' : 'lt', args: [leaf(), leaf()] }
			if (kind === 3) return not(predicate(depth - 1)) as Tree
			return { op: random(2) ? 'all' : 'any', args: [predicate(depth - 1), predicate(depth - 1)] }
		}
		const cell = (optional: boolean): Cell => [undefined, String(random(3)), { lt: '1' }, { gte: '1' }, optional ? ABSENT : { gte: '2' }, optional ? { absent: false } : { lt: '2' }][random(6)]
		const seen = { models: 0, conflicts: 0, absences: 0 }
		for (let index = 0; index < seeds; index++) {
			const target = random(3) === 0 ? 'r' : 'a'
			const first = expression(2)
			const second = random(4) === 0 ? first : expression(2)
			const byTable = random(2) === 0
			const condition = predicate(2)
			const rows = Array.from({ length: 1 + random(2) }, () => Object.fromEntries(NAMES.map(name => [name, cell(name !== 'r')] as const).filter(([, value]) => value !== undefined)) as Readonly<Partial<Record<'a' | 'b' | 'r', Cell>>>)
			const selected = (at: Inputs): boolean | Absent => byTable ? rows.some(when => NAMES.every(name => cellHolds(when[name], at[name]))) : outcomeOf(() => truth(condition, at))
			const { engine } = await expressionWorkspace(cleanup)
			const effect = (alias: string, value: unknown): SemanticOperation => rule(alias, { anchors: [{ operationId: 'run', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { [target]: value } }] } } as JsonObject)
			let written
			try {
				written = await write(engine, [
					...(['a', 'b', 'r'] as const).map((key): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: noun(key, key, { type: 'integer', min: '0', max: '2', ...(key === 'r' ? {} : { optional: true }) }) })),
					{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '隨機', summary: '隨機的規則。' } },
					{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'run', title: '執行', outcomes: [{ key: 'done', code: 'DONE', title: '完成', kind: 'success', changes: [target] }, { key: 'refused', code: 'REFUSED', title: '拒絕', kind: 'failure' }] } as unknown as JsonObject },
					byTable
						? rule('tmp:g', { anchors: [{ operationId: 'run', kind: 'condition' }], decisionTable: { key: 'gate', inputs: ['a', 'b', 'r'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'first', rules: [...rows.map((when, at) => ({ key: `row${at}`, when: { ...when }, then: { result: 'done' } })), { key: 'rest', then: { result: 'refused' } }] } } as JsonObject)
						: rule('tmp:g', { anchors: [{ operationId: 'run', kind: 'condition', outcome: 'refused', predicate: 'gate' }], expression: { predicates: { gate: { predicate: condition } } } } as unknown as JsonObject),
					effect('tmp:x', first),
					effect('tmp:y', second),
				])
			}
			catch { continue }
			const diagnostics = await validate(engine)
			// 型別錯誤（例如兩支都沒有值的拿來比）不是這裡要看的。
			if (diagnostics.some(item => item.level === 'error')) continue
			const inside = all.filter(at => selected(at) === true)
			const values = (value: Tree) => inside.map(at => outcomeOf(() => node(value, at)))
			const [left, right] = [values(first), values(second)]
			// 必填的名詞沒有值時求不出操作後的值，比不出來。
			const known = (value: Value | Absent) => !(value instanceof Absent) && !(target === 'r' && value === null)
			const differs = left.some((value, at) => known(value) && known(right[at]!) && value !== right[at])
			const model = JSON.stringify({ target, first, second, ...(byTable ? { rows } : { condition }) })
			const alias = Object.fromEntries(Object.entries(written.aliases).map(([name, id]) => [id, name]))
			expect(diagnostics.some(item => item.code === 'effect.conflict'), model).toBe(differs)
			for (const [name, list] of [['tmp:x', left], ['tmp:y', right]] as const) {
				const missing = list.some(value => value instanceof Absent || (target === 'r' && value === null))
				expect(diagnostics.some(item => item.code === 'effect.value_absent' && alias[item.node!] === name), `${name} ${model}`).toBe(missing)
				if (missing) seen.absences++
			}
			if (differs) seen.conflicts++
			seen.models++
		}
		expect(seen.models).toBeGreaterThan(seeds / 2)
		expect(seen.conflicts).toBeGreaterThan(0)
		expect(seen.absences).toBeGreaterThan(0)
	}, 120_000)
})
