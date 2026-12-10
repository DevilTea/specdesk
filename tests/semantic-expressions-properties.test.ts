import { rm } from 'node:fs/promises'

import fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'

import { canonicalJsonStringify } from '../src/domain/canonical-json'
import type { JsonObject } from '../src/domain/validation'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { getExpressionDependencies } from 'bedrock/expression'

import { closureOf, compileDefinitions, definitionDependencies, evaluateDefinitions, localExpressionIssues, ruleCompositionFindings } from '../src/platform/semantic/expression-compile'
import { directDependencies } from '../src/platform/semantic/expression-impact'
import { lifecycleCompiledName } from '../src/platform/semantic/lifecycle-elements'
import { ExpressionWorld, type WorldResource } from '../src/platform/semantic/expression-world'
import { clearNameCache } from '../src/platform/semantic/names'
import { brief, expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, revisionOf, validate, write } from './support/expressions'

// 驗收依據（W-03d 驗收第 6 點；11 §2〔推得：D337、D343〕、§8）：公式和 Predicate 編譯成 bedrock 的輸入時名稱用 ID 衍生的名稱，所以任意改 `key`
// （名詞、公式、Predicate 和 list 欄位的 `key`）不改變任何分析結果：寫入時的型別檢查、validate 的引用和組合錯誤（代碼、等級、位置、訊息）、
// 依賴（以 ID 表示）、試算的結果（以 ID 表示）。樣本是訂單付款的定義，加上跨資源的單位、幣別錯誤、找不到的欄位和跨兩條 Rule 的循環。

const RUNS = Number(process.env.SPECDESK_PROPERTY_RUNS ?? 150)
const TIMEOUT = Math.max(30_000, RUNS * 50)

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearNameCache()
})

const noun = (key: string, type: unknown) => ({ key, title: key, definition: `${key}。`, type })

/** 樣本 Workspace：寫進一個暫時的 Workspace，回傳衍生索引裡的名詞、Rule、Feature。 */
async function corpus() {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...ORDER_NOUNS, ...ORDER_RULES,
		{ op: 'create', kind: 'noun', alias: 'tmp:w', data: noun('weight', { type: 'integer', unit: 'kg' }) },
		{ op: 'create', kind: 'noun', alias: 'tmp:g', data: noun('packaging', { type: 'integer', unit: 'g' }) },
		{ op: 'create', kind: 'rule', alias: 'tmp:bad', data: { parent: 'tmp:order', statement: 'R', expression: {
			formulas: {
				totalWeight: { type: { type: 'integer', unit: 'kg' }, expression: { op: 'add', args: [{ noun: 'weight' }, { noun: 'packaging' }] } },
				loopA: { type: { type: 'integer' }, expression: { formula: 'loopB' } },
				fee: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'mul', args: [{ noun: 'weight' }, { literal: { type: 'money', currency: 'TWD', value: '30', unit: '1/kg' } }] } },
			},
			predicates: { heavy: { predicate: { op: 'gt', args: [{ noun: 'weight' }, { noun: 'coupon' }] } }, byCard: { predicate: { op: 'eq', args: [{ noun: 'paymentMethod' }, { literal: { type: 'enum', value: 'card' } }] } } },
		} } },
		{ op: 'create', kind: 'rule', alias: 'tmp:loop', data: { parent: 'tmp:order', statement: 'R2', expression: { formulas: { loopB: { type: { type: 'integer' }, expression: { formula: 'loopA' } } } } } },
	])
	const index = await indexOf(engine)
	const resources: WorldResource[] = index.resources.filter(item => ['noun', 'rule', 'feature'].includes(item.kind)).map(item => ({ kind: item.kind, id: item.id, deleted: item.deleted, data: item.data, file: item.file }))
	return { engine, result, resources }
}

type Keyed = { key: string }
type Mutable = { key: string; type?: { type?: string; fields: Keyed[] }; expression?: Record<string, Record<string, Keyed> | undefined> }

/** 把每個 `key` 換成 `rename` 給的名字（名詞、公式、Predicate、list 欄位）。 */
function renamed(resources: readonly WorldResource[], rename: (key: string) => string): readonly WorldResource[] {
	return resources.map((resource) => {
		const data = structuredClone(resource.data) as unknown as Mutable
		if (resource.kind === 'noun') {
			data.key = rename(data.key)
			if (data.type?.type === 'list') for (const field of data.type.fields) field.key = rename(field.key)
		}
		if (resource.kind === 'rule' && data.expression) {
			for (const section of ['formulas', 'predicates']) for (const element of Object.values(data.expression[section] ?? {})) element.key = rename(element.key)
		}
		return { ...resource, data: data as unknown as JsonObject }
	})
}

/** 一份 Workspace 的分析結果，全部以 ID 表示（不含 `key`）。 */
function analysis(resources: readonly WorldResource[]): string {
	const world = new ExpressionWorld(resources)
	const rules = world.rules().map(rule => rule.id).sort()
	const ids = world.definitions().map(definition => definition.id).sort()
	const nouns = world.nouns()
	const inputs: Record<string, unknown> = {}
	for (const item of nouns) {
		if (item.data.key === undefined) continue
		const type = item.type
		if (!type) continue
		if (type.type === 'list') inputs[item.id] = [{ [type.fields[0]!.key]: '120', [type.fields[1]!.key]: '3' }]
		else if (type.type === 'enum') inputs[item.id] = type.values[0]!.value
		else if (type.type === 'boolean') inputs[item.id] = true
		else inputs[item.id] = '7'
	}
	const evaluations = ids.map((id) => {
		const outcome = evaluateDefinitions(world, [id], Object.fromEntries(Object.entries(inputs).filter(([nounId]) => definitionDependencies(world, id).transitive.some(item => item.id === nounId))), { comparisons: true })
		return outcome.ok ? { id, results: [...outcome.results.entries()], comparisons: outcome.comparisons } : { id, diagnostics: outcome.diagnostics }
	})
	return canonicalJsonStringify({
		composition: rules.map(rule => [rule, ruleCompositionFindings(world, rule)]),
		local: rules.map(rule => [rule, localExpressionIssues(rule, world.rule(rule)!.data)]),
		dependencies: ids.map(id => [id, definitionDependencies(world, id)].map(item => typeof item === 'string' ? item : { direct: (item as ReturnType<typeof definitionDependencies>).direct.map(ref => [ref.kind, ref.id]), transitive: (item as ReturnType<typeof definitionDependencies>).transitive.map(ref => [ref.kind, ref.id]), unresolved: (item as ReturnType<typeof definitionDependencies>).unresolved })),
		evaluations,
	})
}

describe('renaming keys never changes an analysis result (W-03d acceptance 6; D337, D343)', () => {
	it('gives the same composition findings, write-time type checks, dependencies and evaluations under any renaming of keys', { timeout: TIMEOUT }, async () => {
		const { resources } = await corpus()
		const before = analysis(resources)
		// 樣本裡真的有錯誤和結果（否則性質是空的）。
		expect(before).toContain('UNIT_MISMATCH')
		expect(before).toContain('CURRENCY_MISMATCH')
		expect(before).toContain('REFERENCE_CYCLE')
		expect(before).toContain('"status":"value"')
		const keys = [...new Set(resources.flatMap((resource) => {
			const data = resource.data as unknown as Mutable
			if (resource.kind === 'noun') return [data.key, ...(data.type?.type === 'list' ? data.type.fields.map(field => field.key) : [])]
			if (resource.kind === 'rule') return ['formulas', 'predicates'].flatMap(section => Object.values(data.expression?.[section] ?? {}).map(element => element.key))
			return []
		}))] as string[]
		const name = fc.stringMatching(/^[a-z][A-Za-z0-9]{0,15}$/u)
		fc.assert(fc.property(fc.uniqueArray(name, { minLength: keys.length, maxLength: keys.length, selector: value => value.toLowerCase() }), (names) => {
			const map = new Map(keys.map((key, index) => [key, names[index]!]))
			expect(analysis(renamed(resources, key => map.get(key)!))).toBe(before)
		}), { numRuns: RUNS })
	})

	it('validate reports the same formula and predicate diagnostics after renaming every key through the batch write', async () => {
		const { engine, result } = await corpus()
		const expressionFindings = async () => (await validate(engine)).filter(item => item.code.startsWith('expression.') || item.code === 'semantic.element_id_duplicate').map(item => [item.level, item.code, item.file, item.path, item.message])
		const before = await expressionFindings()
		expect(before.length).toBeGreaterThan(0)
		expect(brief(await validate(engine), ['validation.name'])).toEqual([])
		// 名詞改名（批次寫入的 key 檢視；引用存 ID，Rule 不用改）。
		for (const alias of ['tmp:w', 'tmp:g', 'tmp:coupon', 'tmp:paymentMethod']) {
			const id = result.aliases[alias]!
			const data = (await engine.collection('noun').read(id))!.data
			await write(engine, [{ op: 'update', id, data: { ...data, key: `renamed${alias.slice(4, 5).toUpperCase()}${alias.slice(5)}` } }], { [id]: await revisionOf(engine, 'noun', id) })
		}
		expect(await expressionFindings()).toEqual(before)
	})

	it('takes the dependency graph from the stored references, the same as bedrock getExpressionDependencies on the compiled definitions (21 §5〔推得：D330〕)', async () => {
		const { resources } = await corpus()
		const world = new ExpressionWorld(resources)
		const valid = world.definitions().filter(definition => compileDefinitions(world, closureOf(world, [definition.id])).result.valid)
		expect(valid.length).toBeGreaterThan(3)
		for (const definition of valid) {
			const compiled = compileDefinitions(world, closureOf(world, [definition.id]))
			if (!compiled.result.valid) continue
			const name = lifecycleCompiledName(definition.id)
			const entry = getExpressionDependencies(compiled.result.data)![definition.kind === 'formula' ? 'formulas' : 'predicates'][name]!
			const direct = [...entry.nouns, ...entry.formulas, ...entry.predicates].sort()
			const transitive = [...entry.transitiveNouns, ...entry.transitiveFormulas, ...entry.transitivePredicates].sort()
			expect(directDependencies(world, definition).map(lifecycleCompiledName).sort(), definition.element.key).toEqual(direct)
			expect(definitionDependencies(world, definition.id).transitive.map(item => lifecycleCompiledName(item.id)).sort(), definition.element.key).toEqual(transitive)
		}
	})
})
