import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { evaluateExpression } from 'bedrock/expression'

import { nounTypeLayout, scalarTypeText } from '../app/utils/spec-structured'
import type { JsonObject } from '../src/domain/validation'
import { expandHandoffScope } from '../src/platform/handoff/expansion'
import { computeImpact } from '../src/platform/impact/impact'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { blocksMerge } from '../src/platform/derived-index/validate'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches } from '../src/platform/semantic/coverage'
import { definedSource } from '../src/platform/semantic/definedness'
import { closureOf, compileDefinitions, typeSummary } from '../src/platform/semantic/expression-compile'
import { walkPredicate, type ExpressionReference } from '../src/platform/semantic/expression-format'
import { evaluateInIndex, rulePropertyViews } from '../src/platform/semantic/expression-reads'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { lifecycleCompiledName } from '../src/platform/semantic/lifecycle-elements'
import { clearNameCache } from '../src/platform/semantic/names'
import { NOUN_TYPE_INVALID, normalizeStoredNounType, richValueProblem, sameRichValue, validateNounType, type StoredNounType } from '../src/platform/semantic/noun-type'
import { checkOperationInvariant, invariantSubject } from '../src/platform/semantic/operation-conclusions'
import { nounHints } from '../src/platform/semantic/reading-text'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { ruleSpecMutation } from '../src/platform/semantic/spec-mutation'
import { typePatterns } from '../src/platform/semantic/text-patterns'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { expressionWorkspace, indexOf, refusal, revisionOf, stored, validate, write } from './support/expressions'

// 驗收依據（補格式組 2d，docs/plan/phase-1.md；設計 docs/rfc/research/logic-extension.md；D466、D467、D497、D513）：
// (1) `set.of` 可以直接寫 `text`、`integer`、`ref`（某份清單的識別值），名詞、清單的欄位、`record` 的欄位、公式都可以用；寫錯的拒絕寫入，說明在哪裡。
// (2) 清單的 key、`tmp:` 別名存成 ID（讀回的型別照存放的寫 ID，和欄位的 ref 一樣）；讀回再寫不變。
// (3) 試算、例子列、範例資料、由名詞產生的 JSON Schema 對值的意思相同：陣列、不重複、不看順序，整數依數學上的值，`maxItems`、元素的範圍都檢查。
// (4) 裝識別值的集合：每一個值要是同一列裡對方清單某一筆的識別值；識別欄位是 enum 時存 enum 值的 ID。
// (5) 聯集、交集、差集、包含的性質：證明、限定大小檢查和求值說的一致；反例是真的反例。
// (6) 公式的值超出宣告的範圍（元素、個數）時照公式超出範圍處理。
// (7) enum 值的集合照舊。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const id = (n: number) => `01a2b3c4-0000-7000-8000-${String(n).padStart(12, '0')}`
const noun = (key: string, title: string, type: unknown): JsonObject => ({ key, title, definition: `${title}。`, type }) as JsonObject
const op = (name: string, ...args: unknown[]) => ({ op: name, args })
const n = (name: string) => ({ noun: name })
const texts = (...values: string[]) => ({ literal: { type: 'set', of: 'text', values } })
const integers = (...values: string[]) => ({ literal: { type: 'set', of: 'integer', values } })
const textSet = { type: 'set', of: { type: 'text', maxLength: 6 }, maxItems: 2 }
const portSet = { type: 'set', of: { type: 'integer', min: '1', max: '9' } }
const skillSet = { type: 'set', of: { type: 'ref', list: 'skills' } }

const NOUNS: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'noun', alias: 'tmp:tags', data: noun('tags', '標籤', textSet) },
	{ op: 'create', kind: 'noun', alias: 'tmp:wanted', data: noun('wantedTags', '想要的標籤', textSet) },
	{ op: 'create', kind: 'noun', alias: 'tmp:ports', data: noun('ports', '埠號', portSet) },
	{ op: 'create', kind: 'noun', alias: 'tmp:skills', data: noun('skills', '技能', { type: 'list', identity: 'code', maxItems: 3, fields: [{ key: 'code', type: { type: 'text', maxLength: 6 } }, { key: 'level', type: { type: 'integer', min: '0', max: '5' } }] }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:held', data: noun('heldSkills', '會的技能', { type: 'set', of: { type: 'ref', list: 'tmp:skills' } }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:jobs', data: noun('jobs', '工作', { type: 'list', maxItems: 2, fields: [{ key: 'needs', type: skillSet }, { key: 'labels', type: { type: 'set', of: { type: 'text' }, maxItems: 2, optional: true } }] }) },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '指派', summary: '指派工作。' } },
]
const RULE: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '會的技能涵蓋需要的技能才能指派。', expression: {
	formulas: {
		allTags: { type: { type: 'set', of: { type: 'text', maxLength: 6 } }, expression: op('union', n('tags'), n('wantedTags')) },
		commonTags: { type: textSet, expression: op('intersect', n('tags'), n('wantedTags')) },
		otherPorts: { type: portSet, expression: op('difference', n('ports'), integers('1', '2', '3')) },
		tagCount: { type: { type: 'integer' }, expression: { op: 'count', arg: { formula: 'allTags' } } },
		neededSkills: { type: skillSet, expression: { op: 'unionOver', list: 'jobs', of: { field: 'needs' } } },
	},
	predicates: {
		canDoAll: { predicate: op('subset', { formula: 'neededSkills' }, n('heldSkills')) },
		urgent: { predicate: op('contains', n('tags'), { literal: { type: 'text', value: 'urgent' } }) },
		usesNine: { predicate: op('contains', n('ports'), { literal: { type: 'integer', value: '9' } }) },
	},
} } }

async function workspace(extra: readonly SemanticOperation[] = []) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...NOUNS, RULE, ...extra])
	return { engine, ids: result.aliases }
}
const skills = [{ code: 'js', level: '3' }, { code: 'go', level: '1' }]

describe('the element types of a set (acceptance 1, 2)', () => {
	it('accepts text, integer and ref, and says where another type is wrong (A)', () => {
		const storage = (type: unknown) => validateNounType(type, '/type', 'storage').map(issue => [issue.code, issue.path])
		for (const type of [
			{ type: 'set', of: { type: 'text' } }, { type: 'set', of: { type: 'text', maxLength: 6, pattern: '[a-z]+' }, maxItems: 0 },
			{ type: 'set', of: { type: 'integer', min: '-1', max: '9' }, maxItems: 4, optional: true }, { type: 'set', of: { type: 'ref', list: id(1) }, maxItems: 4 },
			{ type: 'list', fields: [{ id: id(2), key: 'tags', type: { type: 'set', of: { type: 'text' } } }] },
		]) expect(storage(type), JSON.stringify(type)).toEqual([])
		for (const [type, path] of [
			[{ type: 'set', of: { type: 'decimal', scale: 2 } }, '/type/of'], [{ type: 'set', of: { type: 'enum', values: [] } }, '/type/of'], [{ type: 'set', of: [] }, '/type/of'], [{ type: 'set' }, '/type/of'],
			[{ type: 'set', of: { type: 'text', optional: true } }, '/type/of/optional'], [{ type: 'set', of: { type: 'text', min: '1' } }, '/type/of/min'],
			[{ type: 'set', of: { type: 'text', pattern: '^a' } }, '/type/of/pattern'], [{ type: 'set', of: { type: 'integer', min: 1 } }, '/type/of/min'],
			[{ type: 'set', of: { type: 'integer', unit: '' } }, '/type/of/unit'], [{ type: 'set', of: { type: 'integer', unit: 'kg' } }, '/type/of/unit'], [{ type: 'set', of: { type: 'ref', list: 'skills' } }, '/type/of/list'],
			[{ type: 'set', of: { type: 'text' }, maxItems: -1 }, '/type'], [{ type: 'set', of: { type: 'text' }, maxItems: '3' }, '/type'], [{ type: 'set', of: id(1), maxItems: 3 }, '/type/maxItems'],
		] as const) expect(storage(type), JSON.stringify(type)).toEqual([[NOUN_TYPE_INVALID, path]])
		// 寫法對、但沒有值放得進去的：寫得進去，validate 報（B）。
		expect(storage({ type: 'set', of: { type: 'integer', min: '9', max: '1' } })).toEqual([])
		expect(validateNounType({ type: 'set', of: { type: 'integer', min: '9', max: '1' } }).map(issue => issue.code)).toEqual([NOUN_TYPE_INVALID])
	})

	it('stores the list of a ref by ID and rewrites what it read unchanged', async () => {
		const { engine, ids } = await workspace()
		expect((await stored(engine, 'noun', ids['tmp:held']!)).type).toEqual({ type: 'set', of: { type: 'ref', list: ids['tmp:skills'] } })
		const jobs = (await stored(engine, 'noun', ids['tmp:jobs']!)).type as { fields: { type: unknown }[] }
		expect(jobs.fields[0]!.type).toEqual({ type: 'set', of: { type: 'ref', list: ids['tmp:skills'] } })
		const formulas = Object.values(((await stored(engine, 'rule', ids['tmp:r']!)).expression as { formulas: Record<string, { key: string; type: unknown }> }).formulas)
		expect(formulas.find(item => item.key === 'neededSkills')!.type).toEqual({ type: 'set', of: { type: 'ref', list: ids['tmp:skills'] } })
		const { node } = (await readSemanticNodeById(engine, ids['tmp:r']!)).view!
		const view = node.data.expression as { formulas: Record<string, { type: unknown; expression: unknown }> }
		expect(view.formulas.neededSkills!.type).toEqual({ type: 'set', of: { type: 'ref', list: ids['tmp:skills'] } })
		expect(view.formulas.otherPorts!.expression).toEqual(op('difference', n('ports'), integers('1', '2', '3')))
		// 整數字面值存正規形式（D369）。
		const { aliases } = await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:zero', data: { parent: ids['tmp:f']!, statement: '零。', expression: { predicates: { onlyZero: { predicate: op('subset', n('ports'), integers('-0', '5')) } } } } }])
		expect(JSON.stringify((await stored(engine, 'rule', aliases['tmp:zero']!)).expression)).toContain('"values":["0","5"]')
		// 讀回再寫：內容不變。
		const before = await stored(engine, 'rule', ids['tmp:r']!)
		await write(engine, [{ op: 'update', id: ids['tmp:r']!, data: node.data }], { [ids['tmp:r']!]: await revisionOf(engine, 'rule', ids['tmp:r']!) })
		expect(await stored(engine, 'rule', ids['tmp:r']!)).toEqual(before)
		expect((await validate(engine)).filter(item => item.level === 'error')).toEqual([])
	})

	it('normalizes the range and the unit inside the set', async () => {
		expect(normalizeStoredNounType({ type: 'set', of: { type: 'integer', min: '1.0', max: '9.0' } })).toEqual({ type: 'set', of: { type: 'integer', min: '1', max: '9' } })
		const { engine, ids } = await workspace([{ op: 'create', kind: 'noun', alias: 'tmp:weights', data: noun('weights', '重量', { type: 'set', of: { type: 'integer', unit: 'kg', min: '0', max: '5.0' }, maxItems: 2 }) }])
		const saved = (await stored(engine, 'noun', ids['tmp:weights']!)).type as { of: { unit: unknown; max: string } }
		expect(typeof saved.of.unit).toBe('object')
		expect(saved.of.max).toBe('5')
		const view = (await readSemanticNodeById(engine, ids['tmp:weights']!)).view!
		expect(view.node.data.type).toEqual({ type: 'set', of: { type: 'integer', unit: 'kg', min: '0', max: '5' }, maxItems: 2 })
	})

	it('refuses a list that does not exist, and reports a list without an identity (B)', async () => {
		const { engine, ids } = await workspace()
		expect(await refusal(write(engine, [{ op: 'create', kind: 'noun', data: noun('ghost', '沒有的', { type: 'set', of: { type: 'ref', list: 'noSuchList' } }) }]))).toEqual([['semantic.ref_key_unresolved', '/operations/0/data/type/of/list']])
		const more = await write(engine, [{ op: 'create', kind: 'noun', alias: 'tmp:toText', data: noun('toText', '指到文字', { type: 'set', of: { type: 'ref', list: ids['tmp:tags']! } }) }, { op: 'create', kind: 'noun', alias: 'tmp:toJobs', data: noun('toJobs', '指到沒有識別欄位的', { type: 'set', of: { type: 'ref', list: 'jobs' } }) }])
		const found = (await validate(engine)).filter(item => item.node === more.aliases['tmp:toText'] || item.node === more.aliases['tmp:toJobs'])
		expect(found.filter(item => item.level === 'error').map(item => [item.node === more.aliases['tmp:toText'] ? 'toText' : 'toJobs', item.path])).toEqual(expect.arrayContaining([['toText', '/type/of/list'], ['toJobs', '/type/of/list']]))
		expect(blocksMerge(found).length).toBeGreaterThanOrEqual(2)
	})

	it('refuses a formula type it cannot read, and stays usable when Git holds one (A, 11 §2)', async () => {
		const broken = [{ type: 'set' }, { type: 'set', of: null }, { type: 'set', of: [] }, { type: 'set', of: {} }, { type: 'set', of: { type: 'enum' } }, { type: 'set', of: { type: 'ref' } }, { type: 'set', of: { type: 'list', fields: null } }, { type: 'enum' }, { type: 'enum', values: [null] }, { type: 'list', fields: null }, { type: 'record', fields: [null] }, { type: 'record', fields: [{ id: id(9), key: 'a', type: { type: 'set' } }] }, { type: 'record', fields: [{ id: id(9), key: 'a', type: { type: 'ref' } }] },
			null, { noun: 5 }, ...[{ type: 'set', noun: 'x' }, { type: 'list', noun: 'perm' }, { type: 'record', fields: null, noun: id(8) }, { noun: 'x' }].map(type => ({ type: 'record', fields: [{ id: id(9), key: 'a', type }] }))]
		const borrowed = (target: string) => ({ type: 'record', fields: [{ id: id(9), key: 'a', type: { type: 'set', noun: target } }] })
		const { engine, root } = await expressionWorkspace(cleanup)
		const formula = (type: unknown) => ({ op: 'create', kind: 'rule', alias: 'tmp:eff', data: { parent: 'tmp:f', statement: '規則。', expression: { formulas: { eff: { type, expression: op('union', n('tags'), n('wantedTags')) } }, predicates: { usesEff: { predicate: op('subset', { formula: 'eff' }, n('tags')) } } } } }) as unknown as SemanticOperation
		for (const type of broken) {
			const refused = await refusal(write(engine, [...NOUNS, formula(type)]))
			expect(refused.length, JSON.stringify(type)).toBeGreaterThan(0)
			expect(refused.every(([, path]) => path.includes('/type')), JSON.stringify([type, refused])).toBe(true)
		}
		// 手改 Git 的內容：照樣讀得到、驗得完，錯誤指到那條 Rule。
		const { aliases: ids } = await write(engine, [...NOUNS, formula({ type: 'set', of: { type: 'text' } }), { op: 'create', kind: 'scenario', alias: 'tmp:s', data: {
			title: '例子', given: ['標籤 {{value:tags}}'], when: ['看'], then: ['看到'], demonstrates: ['tmp:eff'],
			examples: { inputs: ['tags', 'wantedTags'], expects: ['eff', 'usesEff'], rows: [{ source: 'requirement', values: { tags: ['a'], wantedTags: [] }, expect: { eff: ['a'], usesEff: true } }] },
		} }])
		const rule = ids['tmp:eff']!
		const file = join(root, 'semantic', 'rules', `${rule}.json`)
		const original = JSON.parse(await readFile(file, 'utf8')) as { data?: unknown }
		const text = JSON.stringify(original)
		for (const type of [...broken, borrowed(ids['tmp:tags']!)]) {
			const changed = text.replace('{"of":{"type":"text"},"type":"set"}', JSON.stringify(type))
			expect(changed).not.toBe(text)
			await writeFile(file, changed)
			clearDerivedIndexCache()
			clearFocusedCache()
			const label = JSON.stringify(type)
			const reported = await validate(engine)
			expect(reported.some(item => item.file === `semantic/rules/${rule}.json` && item.level === 'error'), `${label} ${JSON.stringify(reported)}`).toBe(true)
			expect((await readSemanticNodeById(engine, rule)).view, label).toBeDefined()
			const index = await indexOf(engine)
			await evaluateInIndex(index, { definitions: ['eff', 'usesEff'], inputs: { tags: ['a'], wantedTags: [] } }).catch((error: unknown) => expect(error, label).not.toBeInstanceOf(TypeError))
			expandHandoffScope(index, rule)
			computeImpact(index, [ids['tmp:tags']!], PRODUCT_IMPACT_POLICY, new Set([ids['tmp:tags']!]), index)
			await rulePropertyViews(indexWorld(index), rule)
			// 運算式剛好放得進別的型別時也說型別錯了，不拿別的型別代替。
			const asked = await evaluateInIndex(index, { definitions: ['usesEff'], inputs: { tags: ['a'], wantedTags: [] } }) as { diagnostics?: readonly { path: string }[] }
			expect(asked.diagnostics?.map(item => item.path.split('/').at(-1)), `${label} ${JSON.stringify(asked)}`).toEqual(expect.arrayContaining(['type']))
			expect(JSON.stringify(asked.diagnostics), label).not.toContain('tooLarge')
			expect(() => [indexWorld(index).fieldLabel(id(9)), indexWorld(index).recordFieldKey(id(9))], label).not.toThrow()
		}
	})

	it('says where the type is wrong first when the names in the expression cannot be found either (A)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const formula = (type: unknown, expression: unknown) => ({ op: 'create', kind: 'rule', alias: 'tmp:eff', data: { parent: 'tmp:f', statement: '規則。', expression: { formulas: { eff: { type, expression } } } } }) as unknown as SemanticOperation
		const field = await refusal(write(engine, [...NOUNS, formula({ type: 'record', fields: [{ key: 'tags', type: { type: 'set', of: { type: 'text', optional: true } } }] }, { record: { tags: n('tags') } })]))
		expect(field[0]?.[1]).toMatch(/\/formulas\/eff\/type\/fields\/0\/type\/of/u)
		const picked = await refusal(write(engine, [...NOUNS, formula({ type: 'enum' }, { op: 'if', condition: op('isEmpty', n('tags')), then: { literal: { type: 'enum', value: 'x' } }, else: { literal: { type: 'enum', value: 'x' } } })]))
		expect(picked[0]?.[1]).toMatch(/\/formulas\/eff\/type/u)
		const unknown = await refusal(write(engine, [...NOUNS, formula({ type: 'foo' }, { record: { tags: n('tags') } })]))
		expect(unknown.map(([, path]) => path.split('/')[7])).toEqual(['type', 'expression'])
	})

	it('reads a rule whose type has a wrong optional', () => {
		for (const type of [{ type: 'text', optional: 'yes' }, { type: 'set', of: { type: 'integer', optional: 1 } }]) expect(() => typeSummary(type as unknown as StoredNounType)).not.toThrow()
	})

	it('describes the set to the page', async () => {
		const { engine, ids } = await workspace()
		// 滑過名詞的提示：寫清單的 key。
		const hint = (await nounHints(engine, [ids['tmp:held']!]))[ids['tmp:held']!]!
		expect(scalarTypeText(hint.type, hint.listKey)).toBe('set of ref → skills')
		const layoutOf = async (alias: string) => {
			const view = (await readSemanticNodeById(engine, ids[alias]!)).view! as unknown as { node: { data: { type: unknown } }; noun?: { jsonSchema?: unknown } }
			return nounTypeLayout(view.node.data.type, view.noun?.jsonSchema)!
		}
		expect((await layoutOf('tmp:tags')).settings).toEqual(expect.arrayContaining([{ name: 'of', value: 'text maxLength 6' }, { name: 'maxItems', value: '2' }]))
		expect((await layoutOf('tmp:jobs')).fields.map(field => field.type)).toEqual(['set of ref → skills', 'set of text maxItems 2'])
	})
})

describe('values of a set (acceptance 3, 4)', () => {
	it('evaluates the formulas and predicates on arrays', async () => {
		const { engine } = await workspace()
		const index = await indexOf(engine)
		const inputs: JsonObject = { tags: ['urgent', 'b'], wantedTags: ['b', 'a'], ports: ['9', '2', '4'], heldSkills: ['go', 'js'], jobs: [{ needs: ['js'], labels: ['x'] }, { needs: [] }] }
		const { results } = await evaluateInIndex(index, { definitions: ['allTags', 'commonTags', 'otherPorts', 'tagCount', 'neededSkills', 'canDoAll', 'urgent', 'usesNine'], inputs })
		expect(Object.fromEntries(results.map(item => [item.name, (item as { value?: unknown }).value]))).toEqual({ allTags: ['a', 'b', 'urgent'], commonTags: ['b'], otherPorts: ['4', '9'], tagCount: '3', neededSkills: ['js'], canDoAll: true, urgent: true, usesNine: true })
		for (const [definition, wrong] of [['urgent', { tags: ['a', 'a'] }], ['urgent', { tags: ['a', 'b', 'c'] }], ['urgent', { tags: ['too long'] }], ['usesNine', { ports: ['10'] }], ['usesNine', { ports: ['1', '1.0'] }], ['canDoAll', { heldSkills: ['php'] }], ['canDoAll', { jobs: [{ needs: ['php'] }] }]] as const) {
			const answer = await evaluateInIndex(index, { definitions: [definition], inputs: { ...inputs, ...wrong } as unknown as JsonObject })
			expect(answer.results.some(item => item.status === 'value') && answer.diagnostics.length === 0, JSON.stringify(wrong)).toBe(false)
		}
	})

	it('checks examples rows and example data the same way, and compares sets without order', async () => {
		const { engine, ids } = await workspace()
		const fixture = async (name: string, alias: string, value: unknown) => (await engine.collection('fixture').create({ name, noun: ids[alias]!, value: value as JsonObject })).id
		const good = await fixture('標籤', 'tmp:tags', ['b', 'a'])
		const bad = [await fixture('重複', 'tmp:tags', ['a', 'a']), await fixture('太多', 'tmp:tags', ['a', 'b', 'c']), await fixture('太長', 'tmp:tags', ['too long']), await fixture('不是陣列', 'tmp:ports', '3')]
		const data = (rows: readonly JsonObject[]): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: `tmp:s${rows[0]!.title as string}`, data: {
			title: '指派', given: ['標籤 {{value:tags}}'], when: ['指派'], then: ['看到結果'], demonstrates: [ids['tmp:r']!],
			examples: { inputs: ['tags', 'wantedTags', 'ports'], expects: ['allTags', 'otherPorts'], rows: [...rows] },
		} })
		const row = (title: string, values: JsonObject, expect: JsonObject): JsonObject => ({ title, source: 'requirement', values: { tags: ['b', 'a'], wantedTags: ['c'], ports: ['5.0', '1'], ...values }, expect })
		const more = await write(engine, [
			data([row('ok', {}, { allTags: ['c', 'a', 'b'], otherPorts: ['5.0'] }), row('fixture', { tags: { fixture: good } }, { allTags: ['c', 'b', 'a'], otherPorts: ['5'] })]),
			data([row('mismatch', {}, { allTags: ['c', 'a'], otherPorts: ['5'] })]),
			data([row('bad', { tags: ['a', 'a'] }, { allTags: ['a', 'c'], otherPorts: ['5'] }), row('bad2', { ports: ['10'] }, { allTags: ['c', 'a', 'b'], otherPorts: [] })]),
		])
		const rows = ((await stored(engine, 'scenario', more.aliases['tmp:sok']!)).examples as { inputs: { id: string }[]; rows: { values: Record<string, unknown> }[] })
		expect(rows.rows[0]!.values[rows.inputs[2]!.id]).toEqual(['5', '1'])
		const view = (await readSemanticNodeById(engine, more.aliases['tmp:sok']!)).view!
		expect(view.examples!.rows!.map(item => item.expects.map(value => value.status))).toEqual([['consistent', 'consistent'], ['consistent', 'consistent']])
		const found = await validate(engine)
		const at = (alias: string) => found.filter(item => item.node === more.aliases[alias] && item.level === 'error')
		expect(at('tmp:sok')).toEqual([])
		expect(found.filter(item => item.node === more.aliases['tmp:smismatch']).map(item => [item.level, item.code])).toEqual([['advisory', 'example.mismatch']])
		expect(at('tmp:sbad').map(item => item.path.replace(/values\/[^/]+$/u, 'values/<column>'))).toEqual(['/examples/rows/0/values/<column>', '/examples/rows/1/values/<column>'])
		expect(found.filter(item => item.code === 'fixture.value_mismatch').map(item => item.node).sort()).toEqual([...bad].sort())
		expect(found.filter(item => item.node === good)).toEqual([])
	})

	it('stores integers in the canonical form at every depth', async () => {
		const inner = { type: 'record', fields: [{ key: 'rows', type: { type: 'list', maxItems: 2, fields: [{ key: 'ports', type: { type: 'set', of: { type: 'integer' } } }, { key: 'names', type: { type: 'set', of: { type: 'text' } } }] } }] }
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:box', data: noun('box', '箱子', inner) },
			{ op: 'create', kind: 'rule', alias: 'tmp:br', data: { parent: 'tmp:f', statement: '規則。', expression: { predicates: { boxed: { predicate: { op: 'isPresent', args: [n('box')] } } } } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:bs', data: { title: '例子', given: ['箱子 {{value:box}}'], when: ['看'], then: ['看到'], demonstrates: ['tmp:br'],
				examples: { inputs: ['box'], expects: ['boxed'], rows: [{ source: 'requirement', values: { box: { rows: [{ ports: ['1.0', '80'], names: ['1.0'] }] } }, expect: { boxed: true } }] } } },
		] as unknown as readonly SemanticOperation[])
		const saved = JSON.stringify((await stored(engine, 'scenario', ids['tmp:bs']!)).examples)
		expect(saved).toContain('["1","80"]')
		expect(saved).toContain('["1.0"]')
	})

	it('looks up every identity in the list of the same row', async () => {
		const { engine, ids } = await workspace()
		const scenario = (alias: string, values: JsonObject, canDoAll: boolean): SemanticOperation => ({ op: 'create', kind: 'scenario', alias, data: {
			title: '指派', given: ['技能 {{value:heldSkills}}'], when: ['指派'], then: ['看到結果'], demonstrates: [ids['tmp:r']!],
			examples: { inputs: ['skills', 'heldSkills', 'jobs'], expects: ['canDoAll'], rows: [{ source: 'requirement', values: { skills, ...values }, expect: { canDoAll } }] },
		} })
		const more = await write(engine, [
			scenario('tmp:ok', { heldSkills: ['go'], jobs: [{ needs: ['go'] }, { needs: [] }] }, true),
			scenario('tmp:held', { heldSkills: ['go', 'php'], jobs: [] }, true),
			scenario('tmp:needs', { heldSkills: ['go'], jobs: [{ needs: [] }, { needs: ['go', 'php'] }] }, false),
		])
		const found = await validate(engine)
		const at = (alias: string) => found.filter(item => item.node === more.aliases[alias] && item.level === 'error')
		expect(at('tmp:ok')).toEqual([])
		const [held, needs] = [at('tmp:held'), at('tmp:needs')]
		expect(held.map(item => [item.code, item.path.split('/').at(-1), item.message])).toEqual([['example.value_invalid', '1', 'The set heldSkills holds "php", but no item of skills has that identity; a set of refs holds identities of items of its list (11 §2, D466, D467, D487).']])
		expect(needs.map(item => [item.code, item.path.split('/').at(-1), item.message])).toEqual([['example.value_invalid', '1', 'The set jobs[1].needs holds "php", but no item of skills has that identity; a set of refs holds identities of items of its list (11 §2, D466, D467, D487).']])
	})

	it('stores the enum value IDs of an enum identity and reads them back by value', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:tiers', data: noun('tiers', '等級', { type: 'list', maxItems: 3, identity: 'name', fields: [{ key: 'name', type: { type: 'enum', values: ['GOLD', 'SILVER'] } }] }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:mine', data: noun('myTiers', '我的等級', { type: 'set', of: { type: 'ref', list: 'tmp:tiers' }, maxItems: 1 }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:tier', data: { parent: 'tmp:f', statement: '有金級。', expression: { predicates: { hasGold: { predicate: op('contains', n('myTiers'), { literal: { type: 'enum', value: 'GOLD' } }) } } } } },
		])
		const fixture = async (name: string, value: string[]) => (await engine.collection('fixture').create({ name, noun: ids['tmp:mine']!, value })).id
		const [good, many, unknown] = [await fixture('金', ['GOLD']), await fixture('太多', ['GOLD', 'SILVER']), await fixture('沒有的', ['BRONZE'])]
		const { aliases } = await write(engine, [{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: {
			title: '等級', given: ['等級 {{value:myTiers}}'], when: ['看'], then: ['看到'], demonstrates: [ids['tmp:tier']!],
			examples: { inputs: ['tiers', 'myTiers'], expects: ['hasGold'], rows: [{ source: 'requirement', values: { tiers: [{ name: 'GOLD' }], myTiers: ['GOLD'] }, expect: { hasGold: true } }] },
		} }])
		// 超過 `maxItems`：識別欄位是 enum 時也看個數。
		const over = await write(engine, [{ op: 'create', kind: 'scenario', alias: 'tmp:over', data: {
			title: '太多', given: ['等級 {{value:myTiers}}'], when: ['看'], then: ['看到'], demonstrates: [ids['tmp:tier']!],
			examples: { inputs: ['tiers', 'myTiers'], expects: ['hasGold'], rows: [{ source: 'requirement', values: { tiers: [{ name: 'GOLD' }, { name: 'SILVER' }], myTiers: ['GOLD', 'SILVER'] }, expect: { hasGold: true } }] },
		} }])
		expect((await validate(engine)).filter(item => item.node === over.aliases['tmp:over'] && item.level === 'error').map(item => [item.code, item.message.split(';')[0]])).toEqual([['example.input_out_of_range', expect.stringContaining('The set has 2 values, more than its maxItems 1')]])
		const values = ((await stored(engine, 'noun', ids['tmp:tiers']!)).type as { fields: { type: { values: { id: string; value: string }[] } }[] }).fields[0]!.type.values
		const examples = (await stored(engine, 'scenario', aliases['tmp:s']!)).examples as { inputs: { id: string }[]; rows: { values: Record<string, unknown> }[] }
		expect(examples.rows[0]!.values[examples.inputs[1]!.id]).toEqual([values.find(item => item.value === 'GOLD')!.id])
		const view = (await readSemanticNodeById(engine, aliases['tmp:s']!)).view!
		expect((view.node.data.examples as { rows: { values: { myTiers: unknown } }[] }).rows[0]!.values.myTiers).toEqual(['GOLD'])
		expect(view.examples!.rows![0]!.expects.map(item => item.status)).toEqual(['consistent'])
		const found = await validate(engine)
		expect(found.filter(item => item.node === aliases['tmp:s'] && item.level === 'error')).toEqual([])
		expect(found.filter(item => item.code === 'fixture.value_mismatch').map(item => item.node).sort()).toEqual([many, unknown].sort())
		expect(found.filter(item => item.node === good)).toEqual([])
	})

	it('gives formula values of an enum identity by value, and text exactly as written', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:tiers', data: noun('tiers', '等級', { type: 'list', maxItems: 3, identity: 'name', fields: [{ key: 'name', type: { type: 'enum', values: ['GOLD', 'SILVER'] } }] }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:mine', data: noun('myTiers', '我的等級', { type: 'set', of: { type: 'ref', list: 'tmp:tiers' } }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:tier', data: { parent: 'tmp:f', statement: '沒有金級。', expression: { formulas: { others: { type: { type: 'set', of: { type: 'ref', list: 'tiers' } }, expression: op('difference', n('myTiers'), { literal: { type: 'set', values: ['GOLD'] } }) }, twice: { type: { type: 'set', of: { type: 'text' } }, expression: n('tags') } }, properties: { none: { holds: op('isEmpty', { formula: 'others' }) } } } } },
		])
		const index = await indexOf(engine)
		const gold = ((await stored(engine, 'noun', ids['tmp:tiers']!)).type as { fields: { type: { values: { id: string }[] } }[] }).fields[0]!.type.values[0]!.id
		expect((await evaluateInIndex(index, { definitions: ['others'], inputs: { myTiers: ['SILVER', 'GOLD'] } })).results).toMatchObject([{ status: 'value', value: ['SILVER'] }])
		const { type: _type, ...unlimited } = noun('raw', '原樣', textSet)
		void _type
		const { aliases } = await write(engine, [{ op: 'create', kind: 'noun', alias: 'tmp:raw', data: { ...unlimited, type: { type: 'set', of: { type: 'text' } } } }, { op: 'create', kind: 'rule', alias: 'tmp:rawRule', data: { parent: ids['tmp:f']!, statement: '原樣。', expression: { formulas: { sameRaw: { type: { type: 'set', of: { type: 'text' } }, expression: n('raw') } } } } }])
		expect(aliases['tmp:raw']).toBeDefined()
		// 剛好和 enum 值在定義裡的名稱同樣寫法的文字，不能換成那個 enum 值。
		const written = lifecycleCompiledName(gold)
		expect((await evaluateInIndex(await indexOf(engine), { definitions: ['sameRaw'], inputs: { raw: [written] } })).results).toMatchObject([{ status: 'value', value: [written] }])
		expect((await validate(engine)).filter(item => item.node === ids['tmp:tier']).map(item => [item.code, item.message.includes('["SILVER"]')])).toEqual([['property.counterexample', true]])
	})

	it('compares integers by value and everything without order', () => {
		const integer: StoredNounType = { type: 'set', of: { type: 'integer' } }
		const text: StoredNounType = { type: 'set', of: { type: 'text' } }
		expect(sameRichValue(integer, ['1', '10'], ['10.0', '1.0'])).toBe(true)
		expect(sameRichValue(text, ['1', '10'], ['10.0', '1.0'])).toBe(false)
		expect(sameRichValue(text, ['a', 'b'], ['b', 'a'])).toBe(true)
		expect(sameRichValue(text, ['a'], ['a', 'b'])).toBe(false)
	})
})

describe('claims about sets (acceptance 5, 6)', () => {
	const rule = (alias: string, data: object): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的規則。`, ...data } as unknown as JsonObject })
	const contains = (set: unknown, type: string, value: string) => op('contains', set, { literal: { type, value } })

	it('finds a real counterexample of a false property, and none of a true one', async () => {
		const { engine, ids } = await workspace([rule('tmp:claims', { expression: { properties: {
			unionHoldsBoth: { holds: op('all', op('subset', n('tags'), { formula: 'allTags' }), op('subset', n('wantedTags'), { formula: 'allTags' })) },
			commonIsInBoth: { holds: op('subset', { formula: 'commonTags' }, n('wantedTags')) },
			noPortOne: { holds: op('not', contains({ formula: 'otherPorts' }, 'integer', '1')) },
			heldIsEnough: { assume: op('subset', { formula: 'neededSkills' }, n('heldSkills')), holds: { predicate: 'canDoAll' } },
			commonIsAll: { holds: op('subset', n('tags'), { formula: 'commonTags' }) },
			nineIsLeft: { holds: contains({ formula: 'otherPorts' }, 'integer', '9') },
		} } })])
		const { properties } = (await stored(engine, 'rule', ids['tmp:claims']!)).expression as { properties: Record<string, { key: string }> }
		const found = (await validate(engine)).filter(item => item.node === ids['tmp:claims'])
		expect(found.map(item => [item.code, properties[item.path.split('/').at(-1)!]?.key]).sort()).toEqual([['property.counterexample', 'commonIsAll'], ['property.counterexample', 'nineIsLeft']])
		const views = await rulePropertyViews(indexWorld(await indexOf(engine)), ids['tmp:claims']!)
		const outcomes = Object.fromEntries(views.map(view => [view.key, view.checks!.map(check => check.status)]))
		expect(outcomes).toEqual({ unionHoldsBoth: ['proved'], commonIsInBoth: ['proved'], noPortOne: ['proved'], heldIsEnough: ['proved'], commonIsAll: ['counterexample'], nineIsLeft: ['counterexample'] })
	})

	it('proves an invariant after an effect that sets a set noun, and refutes a false one', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'operation', alias: 'tmp:learn', data: { key: 'learn', title: '學會', outcomes: [{ key: 'done', code: 'DONE', title: '學會了', kind: 'success', changes: ['heldSkills', 'ports'] }] } },
			rule('tmp:effect', { anchors: [{ operationId: 'learn', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { heldSkills: op('union', n('heldSkills'), { formula: 'neededSkills' }), ports: op('difference', n('ports'), integers('1')) } }] } }),
			...([['holds', op('all', { predicate: 'canDoAll' }, op('not', contains(n('ports'), 'integer', '1')))], ['breaks', contains(n('ports'), 'integer', '1')]] as const).map(([key, predicate]) => rule(`tmp:${key}`, { anchors: [{ operationId: 'learn', kind: 'invariant', outcome: 'done', predicate: key }], expression: { predicates: { [key]: { predicate } } } })),
		])
		const index = await indexOf(engine)
		const world = indexWorld(index)
		const verdict = async (key: string) => (await checkOperationInvariant(world, invariantSubject(world, ids[`tmp:${key}`]!, 0)!, indexLifecycleResolver(index))).verdict
		expect(await verdict('holds')).toEqual({ status: 'proved' })
		expect(await verdict('breaks')).toMatchObject({ status: 'counterexample' })
		expect((await validate(engine)).filter(item => item.level === 'error')).toEqual([])
	})

	it('knows when a formula has no value: a value or a size out of the declared range', async () => {
		const limited = (type: object, expression: unknown) => ({ type, expression })
		const short = { type: 'set', of: { type: 'text', maxLength: 1 }, maxItems: 1 }
		const low = { type: 'set', of: { type: 'integer', min: '1', max: '3' } }
		const when = (condition: unknown, then: unknown, otherwise: unknown) => ({ op: 'if', condition, then, else: otherwise })
		const formulas = {
			small: limited({ type: 'set', of: { type: 'text' }, maxItems: 1 }, n('tags')),
			joined: limited(textSet, op('union', n('tags'), n('wantedTags'))),
			literal: limited(short, when(contains(n('tags'), 'text', 'a'), texts('a'), texts('ab'))),
			longLiteral: limited({ type: 'set', of: { type: 'text', maxLength: 110 } }, when(contains(n('tags'), 'text', 'a'), texts('a'), texts('a'.repeat(120)))),
			lowPorts: limited(low, n('ports')),
			lowLiteral: limited(low, op('intersect', n('ports'), integers('1', '9'))),
			lowCommon: limited(low, op('intersect', n('ports'), integers('1', '2'))),
			chosen: limited(low, op('coalesce', n('maybePorts'), integers('3'))),
			chosenWide: limited(low, op('coalesce', n('maybePorts'), n('ports'))),
			perJob: limited({ type: 'set', of: { type: 'text', maxLength: 2 } }, { op: 'unionOver', list: 'jobs', of: op('coalesce', { field: 'labels' }, texts()) }),
			minus: limited(portSet, op('difference', n('ports'), n('maybePorts'))),
		}
		// 看不出集合裡的值合不合宣告的範圍，所以只在來源是空的時候說求得出（只會多說求不出）。
		const cautious = ['lowPorts', 'lowLiteral', 'chosen', 'chosenWide', 'perJob']
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:maybe', data: noun('maybePorts', '可能的埠號', { ...portSet, optional: true }) },
			rule('tmp:limits', { expression: { formulas, predicates: Object.fromEntries(Object.keys(formulas).map(key => [`${key}Read`, { predicate: op('gte', { op: 'count', arg: { formula: key } }, { literal: { type: 'integer', value: '0' } }) }])) } }),
		])
		expect((await validate(engine)).filter(item => item.level === 'error')).toEqual([])
		const world = indexWorld(await indexOf(engine))
		const jobs = world.noun(ids['tmp:jobs']!)!.type as unknown as { fields: { id: string; key: string }[] }
		const job = (labels: readonly string[] | undefined) => Object.fromEntries(jobs.fields.flatMap(field => field.key === 'needs' ? [[lifecycleCompiledName(field.id), []]] : labels ? [[lifecycleCompiledName(field.id), labels]] : []))
		const tags = [[], ['a'], ['ab'], ['a', 'b'], ['b', 'c']]
		const ports = [[], ['1'], ['9'], ['1', '2'], ['1', '9']]
		const cases = tags.flatMap(one => tags.flatMap(two => ports.flatMap(three => [null, ...ports].map((four, index) => ({ tags: one, wanted: two, ports: three, maybe: four, jobs: [[], [job(undefined)], [job(['a'])], [job(['abc'])], [job([]), job(['abc', 'a'])], [job(['a']), job(['b'])]][index]! })))))
		for (const definition of world.definitionsOf(ids['tmp:limits']!).filter(item => item.kind === 'predicate')) {
			const key = definition.element.key.slice(0, -'Read'.length)
			const condition = definedSource(world, { predicate: definition.id })
			const references: ExpressionReference[] = []
			walkPredicate(condition, '', { definition: '', references })
			const compiled = compileDefinitions(world, closureOf(world, [definition.id], references), undefined, { predicates: { condition } })
			if (!compiled.result.valid) throw new Error(`${key} ${JSON.stringify(compiled.result.diagnostics)}`)
			const seen = new Set<string>()
			for (const values of cases) {
				const inputs = Object.fromEntries(Object.entries(values).map(([alias, value]) => [lifecycleCompiledName(ids[`tmp:${alias}`]!), value] as const).filter(([name]) => Object.hasOwn(compiled.definition.nouns, name)))
				const name = lifecycleCompiledName(definition.id)
				const result = evaluateExpression(compiled.result.data, inputs, { formulas: [], predicates: [name, 'condition'] })
				if (!result.success) throw new Error(`${key} ${JSON.stringify([inputs, result.diagnostics])}`)
				const answered = result.predicates[name]!.status === 'value'
				const said = result.predicates.condition as { status: string; value?: unknown }
				expect(said.status, `${key} ${JSON.stringify(values)}`).toBe('value')
				seen.add(`${answered ? 'answered' : 'none'} ${said.value === true ? 'yes' : 'no'}`)
			}
			expect(seen.has('none yes'), key).toBe(false)
			expect(seen.has('answered no'), `${key} ${[...seen].join(', ')}`).toBe(cautious.includes(key))
			expect(seen.has('answered yes'), key).toBe(true)
		}
	})
})

describe('the rest of the Workspace sees the element type (acceptance 1, 4)', () => {
	const rule = (alias: string, expression: object): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的規則。`, expression } as unknown as JsonObject })

	it('compares the whole type when a formula computes a noun (D485)', async () => {
		const computed = (key: string, type: unknown, formula: string): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { ...noun(key, key, type), definedBy: { formula } } })
		const { engine, ids } = await workspace([
			rule('tmp:sources', { formulas: { asIs: { type: textSet, expression: n('tags') }, asRefs: { type: skillSet, expression: n('heldSkills') } } }),
			computed('same', textSet, 'asIs'), computed('sameRefs', { type: 'set', of: { type: 'ref', list: 'tmp:skills' } }, 'asRefs'),
			computed('longer', { ...textSet, of: { type: 'text', maxLength: 7 } }, 'asIs'), computed('more', { ...textSet, maxItems: 3 }, 'asIs'), computed('noRefs', { type: 'set', of: { type: 'text', maxLength: 6 } }, 'asRefs'),
		])
		const wrong = (await validate(engine)).filter(item => item.level === 'error')
		expect(wrong.map(item => [Object.entries(ids).find(([, value]) => value === item.node)?.[0], item.code]).sort()).toEqual([['tmp:longer', 'noun.defined_by_type'], ['tmp:more', 'noun.defined_by_type'], ['tmp:noRefs', 'noun.defined_by_type']])
		expect(wrong.find(item => item.node === ids['tmp:more'])!.message).toContain('set (of text (maxLength 6), maxItems 2)')
	})

	it('loosens the limits inside the set of a loosened field', async () => {
		const { engine } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:card', data: noun('card', '卡片', { type: 'record', fields: [{ key: 'labels', type: textSet }] }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:draft', data: noun('draftCard', '草稿', { noun: 'tmp:card', loosen: ['labels'] }) },
			rule('tmp:draftRule', { predicates: { manyLabels: { predicate: op('gt', { op: 'count', arg: { noun: 'draftCard', follow: ['labels'] } }, { literal: { type: 'integer', value: '2' } }) } } }),
		])
		const index = await indexOf(engine)
		const answer = async (labels: string[]) => evaluateInIndex(index, { definitions: ['manyLabels'], inputs: { draftCard: { labels } } })
		expect((await answer(['far too long', 'b', 'c'])).results).toMatchObject([{ status: 'value', value: true }])
	})

	it('explains the pattern of the text in a set', async () => {
		const { engine, ids } = await workspace([{ op: 'create', kind: 'noun', alias: 'tmp:codes', data: noun('codes', '代碼', { type: 'list', maxItems: 2, fields: [{ key: 'marks', type: { type: 'set', of: { type: 'text', pattern: '[a-z]{2}' } } }] }) }])
		expect(typePatterns((await stored(engine, 'noun', ids['tmp:codes']!)).type)).toMatchObject([{ field: 'marks', pattern: '[a-z]{2}' }])
		expect((await evaluateInIndex(await indexOf(engine), { definitions: ['urgent'], inputs: { tags: ['b'] } })).results).toMatchObject([{ status: 'value', value: false }])
	})

	it('lists the changes no examples row notices, with a row that does', async () => {
		const { engine, ids } = await workspace([
			rule('tmp:few', { predicates: { fewTags: { predicate: op('lte', { op: 'count', arg: op('union', n('tags'), n('wantedTags')) }, { literal: { type: 'integer', value: '1' } }) } } }),
			{ op: 'create', kind: 'scenario', alias: 'tmp:rows', data: { title: '標籤', when: ['看'], then: ['看到'], demonstrates: ['tmp:few'], examples: { inputs: ['tags', 'wantedTags'], expects: ['fewTags'], rows: [{ source: 'requirement', values: { tags: [], wantedTags: [] }, expect: { fewTags: true } }] } } },
		])
		const report = await ruleSpecMutation(await indexOf(engine), ids['tmp:few']!)
		expect(report.status).toBe('complete')
		expect(report.findings.length).toBeGreaterThan(0)
		// 建議的列放得進名詞的型別。
		for (const { suggestions } of report.findings) for (const { values } of suggestions ?? []) for (const alias of ['tmp:tags', 'tmp:wanted'])
			expect(richValueProblem(values[ids[alias]!], { type: 'set', of: { type: 'text', maxLength: 6 }, maxItems: 2 }, () => undefined), JSON.stringify(values)).toBeUndefined()
	})

	it('affects what holds identities of a list when the list changes, and hands the list over', async () => {
		const { engine, ids } = await workspace([rule('tmp:only', { predicates: { knowsNone: { predicate: op('isEmpty', n('heldSkills')) } } })])
		const data = (await engine.collection('fixture').create({ name: '會的', noun: ids['tmp:held']!, value: ['go'] })).id
		const before = await indexOf(engine)
		const read = (await engine.collection('noun').read(ids['tmp:skills']!))!
		const type = read.data.type as unknown as { fields: { key: string; type: object }[] }
		await write(engine, [{ op: 'update', id: ids['tmp:skills']!, data: { ...read.data, type: { ...type, fields: type.fields.map(field => field.key === 'code' ? { ...field, type: { type: 'integer' } } : field) } } as unknown as JsonObject }], { [ids['tmp:skills']!]: read.revision })
		const head = await indexOf(engine)
		const affected = computeImpact(head, [ids['tmp:skills']!], PRODUCT_IMPACT_POLICY, new Set([ids['tmp:skills']!]), before)
		expect(affected.map(item => item.id)).toEqual(expect.arrayContaining([ids['tmp:held'], ids['tmp:jobs'], ids['tmp:only'], ids['tmp:r'], data]))
		// 識別欄位改成整數：原本的範例資料不再合。
		expect((await validate(engine)).filter(item => item.node === data).map(item => item.code)).toEqual(['fixture.value_mismatch'])
		expect(expandHandoffScope(head, ids['tmp:only']!).definitions.map(entry => entry.id)).toEqual(expect.arrayContaining([ids['tmp:held'], ids['tmp:skills']]))
	})
})
