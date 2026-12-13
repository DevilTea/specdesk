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
import { normalizeRuleExpression, type StoredRuleExpression } from '../src/platform/semantic/expression-format'
import { convertExpressions, ruleExpressionKeyView } from '../src/platform/semantic/expression-key-view'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { brief, expressionWorkspace, indexOf, ORDER_NOUNS, ORDER_RULES, revisionOf, validate, write } from './support/expressions'

// 驗收依據（W-03d 驗收第 6 點；11 §2〔推得：D337、D343〕、§8）：公式和 Predicate 編譯成 bedrock 的輸入時名稱用 ID 衍生的名稱，所以任意改 `key`
// （名詞、公式、Predicate 和 list 欄位的 `key`）不改變任何分析結果：寫入時的型別檢查、validate 的引用和組合錯誤（代碼、等級、位置、訊息）、
// 依賴（以 ID 表示）、試算的結果（以 ID 表示）。樣本是訂單付款的定義，加上跨資源的單位、幣別錯誤、找不到的欄位和跨兩條 Rule 的循環。

const RUNS = Number(process.env.SPECDESK_PROPERTY_RUNS ?? 150)
/** 試算結果裡 enum 的傳輸值會出現的欄位（`EvaluationValue.value`、比較紀錄的 `left` 和 `right`）。 */
const ENUM_VALUE_FIELDS: ReadonlySet<string> = new Set(['value', 'left', 'right'])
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
		// 公式型別的 `{ noun }`、直接寫的 enum、`sum.where`、比較 enum 字面值和兩個不同的 enum（review N4）。
		{ op: 'create', kind: 'rule', alias: 'tmp:more', data: { parent: 'tmp:order', statement: 'R3', expression: {
			formulas: {
				sameCoupon: { type: { noun: 'coupon' }, expression: { noun: 'coupon' } },
				level: { type: { type: 'enum', values: ['low', 'high'] }, expression: { op: 'if', condition: { op: 'gt', args: [{ noun: 'weight' }, { literal: { type: 'integer', value: '10', unit: 'kg' } }] }, then: { literal: { type: 'enum', value: 'high' } }, else: { literal: { type: 'enum', value: 'low' } } } },
				bulkTotal: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'sum', list: 'items', of: { field: 'unitPrice' }, where: { op: 'gte', args: [{ field: 'quantity' }, { literal: { type: 'integer', value: '3' } }] } } },
			},
			predicates: { isHigh: { predicate: { op: 'eq', args: [{ formula: 'level' }, { literal: { type: 'enum', value: 'high' } }] } }, wrongEnum: { predicate: { op: 'eq', args: [{ formula: 'level' }, { noun: 'paymentMethod' }] } } },
		} } },
	])
	const index = await indexOf(engine)
	const resources: WorldResource[] = index.resources.filter(item => ['noun', 'rule', 'feature'].includes(item.kind)).map(item => ({ kind: item.kind, id: item.id, deleted: item.deleted, data: item.data, file: item.file }))
	return { engine, result, resources }
}

type Keyed = { key: string }
type Valued = { value: string }
type Mutable = { key: string; type?: { type?: string; fields: Keyed[]; values?: Valued[] }; expression?: Record<string, Record<string, Keyed & { type?: { values?: Valued[] } }> | undefined> }

/** 把每個 `key` 換成 `rename` 給的名字（名詞、公式、Predicate、list 欄位），enum 的 `value` 換成 `revalue` 給的值。 */
function renamed(resources: readonly WorldResource[], rename: (key: string) => string, revalue: (value: string) => string = value => value): readonly WorldResource[] {
	return resources.map((resource) => {
		const data = structuredClone(resource.data) as unknown as Mutable
		if (resource.kind === 'noun') {
			data.key = rename(data.key)
			if (data.type?.type === 'list') for (const field of data.type.fields) field.key = rename(field.key)
			for (const item of data.type?.values ?? []) item.value = revalue(item.value)
		}
		if (resource.kind === 'rule' && data.expression) {
			for (const section of ['formulas', 'predicates']) {
				for (const element of Object.values(data.expression[section] ?? {})) {
					element.key = rename(element.key)
					for (const item of element.type?.values ?? []) item.value = revalue(item.value)
				}
			}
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
	// 試算的 enum 結果是傳輸值（給呼叫端看的），改名時跟著變；比較時換成 enum 值的 ID。只換值會出現的位置（結果的 `value`、比較的
	// `left` 和 `right`）：傳輸值可以改成任何名字，包括運算子（`gt`）、型別（`money`）這些分析結果自己在別的欄位用到的字。
	const enumIds = new Map<string, string[]>()
	for (const definition of [...nouns.map(item => item.type), ...world.definitions().map(item => item.element.formula?.type)]) {
		const values = (definition as { type?: string; values?: { id: string; value: string }[]; fields?: { type: { values?: { id: string; value: string }[] } }[] } | undefined)
		for (const item of [...values?.values ?? [], ...(values?.fields ?? []).flatMap(field => field.type.values ?? [])]) enumIds.set(item.value, [...new Set([...enumIds.get(item.value) ?? [], item.id])].sort())
	}
	const byId = (value: unknown, field?: string): unknown => {
		if (Array.isArray(value)) return value.map(item => byId(item))
		if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, byId(item, key)]))
		return typeof value === 'string' && field !== undefined && ENUM_VALUE_FIELDS.has(field) && enumIds.has(value) ? `enum:${enumIds.get(value)!.join(',')}` : value
	}
	return canonicalJsonStringify({
		composition: rules.map(rule => [rule, ruleCompositionFindings(world, rule)]),
		local: rules.map(rule => [rule, localExpressionIssues(rule, world.rule(rule)!.data)]),
		dependencies: ids.map(id => [id, definitionDependencies(world, id)].map(item => typeof item === 'string' ? item : { direct: (item as ReturnType<typeof definitionDependencies>).direct.map(ref => [ref.kind, ref.id]), transitive: (item as ReturnType<typeof definitionDependencies>).transitive.map(ref => [ref.kind, ref.id]), unresolved: (item as ReturnType<typeof definitionDependencies>).unresolved })),
		evaluations: byId(evaluations),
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
		const values = [...new Set(resources.flatMap((resource) => {
			const data = resource.data as unknown as Mutable
			if (resource.kind === 'noun') return (data.type?.values ?? []).map(item => item.value)
			if (resource.kind === 'rule') return ['formulas', 'predicates'].flatMap(section => Object.values(data.expression?.[section] ?? {}).flatMap(element => (element.type?.values ?? []).map(item => item.value)))
			return []
		}))]
		expect(values.length).toBeGreaterThan(3)
		const name = fc.stringMatching(/^[a-z][A-Za-z0-9]{0,15}$/u)
		const transport = fc.stringMatching(/^[A-Za-z_][\w ]{0,11}\w$/u)
		const holds = (names: readonly string[], newValues: readonly string[]) => {
			const map = new Map(keys.map((key, index) => [key, names[index]!]))
			const valueMap = new Map(values.map((value, index) => [value, newValues[index]!]))
			expect(analysis(renamed(resources, key => map.get(key)!, value => valueMap.get(value)!))).toBe(before)
		}
		// 傳輸值改成分析結果在別的欄位用到的字（比較的運算子、型別、狀態、幣別）：CI 上隨機抽到過 `gt`。
		const borrowed = ['gt', 'enum', 'money', 'value', 'TWD', 'boolean', 'gte', 'eq']
		for (const word of borrowed) expect(before).toContain(`"${word}"`)
		// 傳輸值的個數比這些字少，分批換，每個字都用到。
		for (let start = 0; start < borrowed.length; start += values.length) holds(keys.map((_, index) => `k${index}`), values.map((_, index) => borrowed[start + index] ?? `v${index}`))
		fc.assert(fc.property(fc.uniqueArray(name, { minLength: keys.length, maxLength: keys.length, selector: value => value.toLowerCase() }), fc.uniqueArray(transport, { minLength: values.length, maxLength: values.length }), holds), { numRuns: RUNS })
	})

	it('validate reports the same formula and predicate diagnostics after renaming every key through the batch write', async () => {
		const { engine, result } = await corpus()
		const expressionFindings = async () => (await validate(engine)).filter(item => item.code.startsWith('expression.') || item.code === 'semantic.element_id_duplicate').map(item => [item.level, item.code, item.file, item.path, item.message])
		const before = await expressionFindings()
		expect(before.length).toBeGreaterThan(0)
		expect(brief(await validate(engine), ['validation.name'])).toEqual([])
		// 名詞改名、enum 的值改名（批次寫入的 key 檢視；引用存 ID，Rule 不用改）。
		for (const alias of ['tmp:w', 'tmp:g', 'tmp:coupon', 'tmp:paymentMethod']) {
			const id = result.aliases[alias]!
			const data = (await readSemanticNodeById(engine, id)).view!.node.data as { type: { values?: { value: string }[] } }
			const type = data.type.values ? { ...data.type, values: data.type.values.map(item => ({ ...item, value: `${item.value}X` })) } : data.type
			await write(engine, [{ op: 'update', id, data: { ...data, type, key: `renamed${alias.slice(4, 5).toUpperCase()}${alias.slice(5)}` } }], { [id]: await revisionOf(engine, 'noun', id) })
		}
		expect(await expressionFindings()).toEqual(before)
		// 公式和 Predicate 改名：讀 key 檢視、把每個定義的 key 和寫名稱的引用換掉，同一批整份寫回（引用跨 Rule，名稱看整批之後的狀態）。
		const operations = []
		const revisions: Record<string, string> = {}
		for (const alias of ['tmp:bad', 'tmp:more', 'tmp:loop']) {
			const id = result.aliases[alias]!
			const view = (await readSemanticNodeById(engine, id)).view!.node.data
			const text = JSON.stringify(view.expression).replaceAll(/"(totalWeight|loopA|loopB|fee|heavy|byCard|sameCoupon|level|bulkTotal|isHigh|wrongEnum)"/gu, (_match, key: string) => `"${key}Renamed"`)
			operations.push({ op: 'update' as const, id, data: { ...view, expression: JSON.parse(text) } })
			revisions[id] = await revisionOf(engine, 'rule', id)
		}
		await write(engine, operations, revisions)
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

	it('reads any stored expression as a key view that writes back to the same stored content, whatever is deleted or shares a name (review S2; 11 §2〔推得：D324、D341〕)', { timeout: TIMEOUT }, async () => {
		const { resources } = await corpus()
		const keys = ['coupon', 'items', 'subtotal', 'discounted', 'shipping', 'weight', 'level', 'fee']
		const nouns = resources.filter(resource => resource.kind === 'noun').map(resource => resource.id)
		const rules = resources.filter(resource => resource.kind === 'rule').map(resource => resource.id)
		const features = resources.filter(resource => resource.kind === 'feature').map(resource => resource.id)
		const definitions = resources.filter(resource => resource.kind === 'rule').flatMap(resource => ['formulas', 'predicates'].flatMap(section => Object.keys(((resource.data.expression ?? {}) as Record<string, Record<string, unknown>>)[section] ?? {}).map(id => ({ rule: resource.id, id, section }))))
		const state = fc.record({
			deleted: fc.subarray([...nouns, ...rules, ...features]),
			// 名詞和定義可以改成同一個名稱（同步帶進來的重複）；同一條 Rule 裡的定義不重複。
			nounKeys: fc.array(fc.constantFrom(...keys), { minLength: nouns.length, maxLength: nouns.length }),
			definitionKeys: fc.array(fc.constantFrom(...keys), { minLength: definitions.length, maxLength: definitions.length }),
		})
		const unexpected = (): string => {
			throw new Error('writing back the read key view must not issue a new ID')
		}
		fc.assert(fc.property(state, ({ deleted, nounKeys, definitionKeys }) => {
			const mutated: WorldResource[] = resources.map((resource) => {
				const data = structuredClone(resource.data) as Record<string, unknown>
				if (resource.kind === 'noun') data.key = nounKeys[nouns.indexOf(resource.id)]
				if (resource.kind === 'rule') {
					const used = new Set<string>()
					for (const [index, definition] of definitions.entries()) {
						if (definition.rule !== resource.id) continue
						const element = ((data.expression as Record<string, Record<string, { key: string }>>)[definition.section]!)[definition.id]!
						const wanted = definitionKeys[index]!
						// 同一條 Rule 裡可以有只差大小寫的同名定義（繞過服務帶進來的重複，review P1）。
						const variant = `${wanted[0]}${wanted.slice(1).toUpperCase()}`
						element.key = !used.has(wanted) ? wanted : !used.has(variant) ? variant : `${wanted}${index}`
						used.add(element.key)
					}
				}
				return { ...resource, deleted: deleted.includes(resource.id), data: data as JsonObject }
			})
			const world = new ExpressionWorld(mutated)
			for (const rule of mutated.filter(resource => resource.kind === 'rule' && resource.data.expression)) {
				const view = ruleExpressionKeyView(rule.data.expression, world)
				const stripped = new ExpressionWorld(mutated.map(resource => resource.id === rule.id ? { ...resource, data: Object.fromEntries(Object.entries(resource.data).filter(([field]) => field !== 'expression')) as JsonObject } : resource))
				const [converted] = convertExpressions([{ rule: rule.id, input: structuredClone(view), existing: rule.data.expression, path: '/expression' }], stripped, unexpected)
				expect(converted!.issues, JSON.stringify(view)).toEqual([])
				expect(canonicalJsonStringify(normalizeRuleExpression(converted!.expression as unknown as StoredRuleExpression))).toBe(canonicalJsonStringify(rule.data.expression))
			}
		}), { numRuns: RUNS })
	})
})
