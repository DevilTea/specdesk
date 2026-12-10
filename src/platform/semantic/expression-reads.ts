import { formatExpressionUnit } from 'bedrock/expression'

import { isUuidV7 } from '../../domain/uuid-v7'
import type { Diagnostic, JsonObject } from '../../domain/validation'
import type { DerivedIndex } from '../derived-index/index'
import { definitionDependencies, definitionText, evaluateDefinitions, formulaScalarType, typeSummary, type DefinitionDependencies, type EvaluationValue } from './expression-compile'
import type { ExpressionWorld } from './expression-world'
import { indexWorld } from './index-contributors'
import { nameMatch } from './names'
import { nounJsonSchema, type StoredScalarType } from './noun-type'
import { SemanticReadError } from './reads'

/**
 * 公式、Predicate 和名詞的讀取（W-03d；24 §1、設計第三版 §5，D306、D328、D341、D367）：查名稱、試算、讀節點時附上的依賴和由結構產生的
 * 文字。都不寫入。單位一律寫正規的單位字串，不含幣別（幣別在 `currency`，11 §2〔推得：D359、D367〕）。
 */

/** 一個定義的型別資訊：摘要、幣別、單位字串（帶單位的數值才有）。 */
export type TypeInfo = Readonly<{ type?: string; currency?: string; unit?: string }>

function typeInfo(type: StoredScalarType | Readonly<{ type: 'list' }> | undefined): TypeInfo {
	if (!type) return {}
	const summary = typeSummary(type as StoredScalarType)
	const numeric = type as Readonly<{ currency?: string; unit?: Readonly<Record<string, number>> }>
	return { ...(summary ? { type: summary } : {}), ...(numeric.currency ? { currency: numeric.currency } : {}), ...(numeric.unit ? { unit: formatExpressionUnit(numeric.unit) } : {}) }
}

/** 讀 Rule 時附上的每個公式和 Predicate：依賴（D330 的依賴圖）、由結構產生的文字（D306）和型別。 */
export type DefinitionView = Readonly<{ kind: 'formula' | 'predicate'; id: string; key: string; title?: string; text?: string; dependencies: DefinitionDependencies } & TypeInfo>

export function ruleDefinitionViews(world: ExpressionWorld, ruleId: string): readonly DefinitionView[] {
	return world.definitionsOf(ruleId).map((definition) => {
		const text = definitionText(world, definition.id)
		const type = definition.element.formula ? formulaScalarType(world, definition.element.formula) : undefined
		return {
			kind: definition.kind,
			id: definition.id,
			key: definition.element.key,
			...(definition.element.title ? { title: definition.element.title } : {}),
			...(text ? { text } : {}),
			...(definition.kind === 'predicate' ? { type: 'boolean' } : typeInfo(type)),
			dependencies: definitionDependencies(world, definition.id),
		}
	})
}

/** 讀名詞時附上的型別資訊和由名詞產生的 JSON Schema（11 §2：欄位用 `key`、enum 用傳輸值，帶單位的數值有 `x-bedrock-unit`）。 */
export type NounView = TypeInfo & Readonly<{ jsonSchema?: JsonObject }>

export function nounView(world: ExpressionWorld, nounId: string): NounView | undefined {
	const noun = world.noun(nounId)
	if (!noun?.type) return undefined
	const schema = nounJsonSchema(noun.type)
	return { ...typeInfo(noun.type), ...(schema ? { jsonSchema: schema as JsonObject } : {}) }
}

// ---- 查名稱 ----

export const DEFAULT_NAMES_LIMIT = 100
export const MAX_NAMES_LIMIT = 500
export const NAME_KINDS = Object.freeze(['noun', 'formula', 'predicate'] as const)
export type NameKind = typeof NAME_KINDS[number]

export type NameListing = Readonly<{
	names: readonly (Readonly<{ name: string; kind: NameKind; id: string; holder: Readonly<{ kind: 'noun' | 'rule'; id: string }>; title?: string; referencedBy: number }> & TypeInfo)[]
	total: number
	truncated: boolean
}>

/**
 * 查名稱（設計第三版 §5「依前綴或種類列出名稱、種類、型別摘要、持有它的節點、被引用的次數，只列沒刪除的定義」，D341）：前綴的比對和
 * 名稱空間相同（ASCII 小寫）。被引用的次數是引用它（名詞包括它的欄位和 enum 值）的資源數，不算持有它的資源自己。依名稱、ID 排序。
 */
export function listNames(index: DerivedIndex, options: Readonly<{ prefix?: string; kinds?: readonly NameKind[]; limit?: number }> = {}): NameListing {
	const world = indexWorld(index)
	const prefix = options.prefix === undefined ? '' : nameMatch(options.prefix)
	const kinds = new Set<string>(options.kinds ?? NAME_KINDS)
	const referrers = (id: string, holder: string): number => {
		const targets = [id, ...(world.noun(id) ? index.elementsIn(id).map(element => element.id) : [])]
		return new Set(targets.flatMap(target => index.referencesTo(target)).filter(reference => reference.relation !== 'derivedFrom' && reference.source.id !== holder).map(reference => reference.source.id)).size
	}
	const found: NameListing['names'][number][] = []
	for (const noun of world.nouns()) {
		if (!kinds.has('noun') || noun.deleted || typeof noun.data.key !== 'string' || !nameMatch(noun.data.key).startsWith(prefix)) continue
		found.push({ name: noun.data.key, kind: 'noun', id: noun.id, holder: { kind: 'noun', id: noun.id }, ...(typeof noun.data.title === 'string' ? { title: noun.data.title } : {}), ...typeInfo(noun.type), referencedBy: referrers(noun.id, noun.id) })
	}
	for (const definition of world.definitions()) {
		if (!kinds.has(definition.kind) || definition.deleted || !nameMatch(definition.element.key).startsWith(prefix)) continue
		const type = definition.element.formula ? typeInfo(formulaScalarType(world, definition.element.formula)) : { type: 'boolean' }
		found.push({ name: definition.element.key, kind: definition.kind, id: definition.id, holder: { kind: 'rule', id: definition.rule }, ...(definition.element.title ? { title: definition.element.title } : {}), ...type, referencedBy: referrers(definition.id, definition.rule) })
	}
	found.sort((a, b) => nameMatch(a.name) < nameMatch(b.name) ? -1 : nameMatch(a.name) > nameMatch(b.name) ? 1 : a.id < b.id ? -1 : 1)
	const limit = Math.min(Math.max(options.limit ?? DEFAULT_NAMES_LIMIT, 1), MAX_NAMES_LIMIT)
	return { names: found.slice(0, limit), total: found.length, truncated: found.length > limit }
}

// ---- 試算 ----

export type EvaluationInput = Readonly<{
	/** 要算的公式和 Predicate：名稱（不分大小寫）或 ID。 */
	definitions: readonly string[]
	/** 名詞的值：名詞的名稱或 ID → 值（照由名詞產生的 JSON Schema 寫）。 */
	inputs: Readonly<Record<string, unknown>>
	comparisons?: boolean
}>

export type EvaluationView = Readonly<{
	results: readonly (Readonly<{ name: string; kind: 'formula' | 'predicate'; id: string; rule: string }> & EvaluationValue)[]
	comparisons?: readonly unknown[]
	diagnostics: readonly Diagnostic[]
	claim: string
}>

/** 試算的回應裡固定的提醒（D328 第 3 點：預期值要從需求寫，不照抄算出來的值）。 */
export const EVALUATION_CLAIM = 'Values computed from the current formulas and predicates of this change set, for checking them. Expected values in examples come from the requirements: do not copy these results into an example (D328).'

/**
 * 試算（D328 第 3 點，設計第三版 §5）：在變更集的衍生索引上，對給定的名詞值算公式和 Predicate，不寫入。名稱解析只看沒有刪除的定義
 * （D341）；找不到、同名的超過一個或種類不對時拒絕（`semantic.invalid_query`）。定義有錯、或輸入不合法時 `results` 是空的，原因在
 * `diagnostics`。
 */
export function evaluateInIndex(index: DerivedIndex, input: EvaluationInput): EvaluationView {
	const world = indexWorld(index)
	const resolve = (name: string, kinds: readonly string[], what: string): string => {
		if (isUuidV7(name)) {
			const ok = kinds.includes('noun') ? world.noun(name) !== undefined : world.definition(name) !== undefined && kinds.includes(world.definition(name)!.kind)
			if (!ok) throw new SemanticReadError('semantic.invalid_query', `${name} is not ${what} in this change set.`)
			return name
		}
		const found = world.resolveName(name)
		if (found.status === 'found' && kinds.includes(found.kind)) return found.id
		if (found.status === 'ambiguous') throw new SemanticReadError('semantic.invalid_query', `${name} names more than one live definition (${found.matches.map(item => `${item.kind} ${item.id}`).join(', ')}); give the ID (D324, D341).`)
		if (found.status === 'found') throw new SemanticReadError('semantic.invalid_query', `${name} names the ${found.kind} ${found.id}, not ${what}.`)
		throw new SemanticReadError('semantic.invalid_query', `${name} is not the name of ${what} in this change set (only definitions that are not deleted have a name, D341).`)
	}
	const ids = [...new Set(input.definitions.map(name => resolve(name, ['formula', 'predicate'], 'a formula or predicate')))]
	const inputs: Record<string, unknown> = {}
	for (const [name, value] of Object.entries(input.inputs)) inputs[resolve(name, ['noun'], 'a noun')] = value
	const outcome = evaluateDefinitions(world, ids, inputs, { comparisons: input.comparisons === true })
	if (!outcome.ok) return { results: [], diagnostics: outcome.diagnostics, claim: EVALUATION_CLAIM }
	const results = ids.map((id) => {
		const definition = world.definition(id)!
		return { name: definition.element.key, kind: definition.kind, id, rule: definition.rule, ...outcome.results.get(id)! }
	})
	return { results, ...(outcome.comparisons ? { comparisons: outcome.comparisons } : {}), diagnostics: [], claim: EVALUATION_CLAIM }
}
