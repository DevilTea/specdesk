import type { SemanticOperation } from '../../src/platform/semantic/batch'
import { converted } from './real-claims'
import { SYSTEM } from './state-claim'
import { type Json, lifecycle, rule, TEXT, yes } from './state-model'

// prototype（docs/research/2026-12-23-state-model-spike）手寫的小規格，換成產品的批次寫入。只用規格和主張，不用它的引擎。

export type Item = Readonly<{ kind: string; data: Json }>

const isJson = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value)
const CONDITIONS: ReadonlySet<string> = new Set(['holds', 'where', 'condition', 'predicate', 'assert', 'when', 'after', 'never', 'until'])
/** 布林的值當條件用時，產品要寫成比較。 */
function asConditions(value: unknown, condition = false): unknown {
	if (Array.isArray(value)) return value.map(item => asConditions(item, condition))
	if (!isJson(value)) return value
	if (condition && ('noun' in value || 'field' in value || 'literal' in value)) return yes(value)
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, asConditions(item, CONDITIONS.has(key) || (key === 'args' && ['all', 'any', 'not'].includes(String(value.op))))]))
}
/**
 * prototype 收、產品沒有的寫法：清單的 `effect` 寫成原本的清單（改成不寫、也不列進 `changes`，意思一樣）；名詞的型別是 `ref`（改成文字，`choices` 的限制加上「在那份清單裡」）。
 */
function productForm(items: readonly Item[]): readonly Item[] {
	const refs = new Map(items.flatMap(({ kind, data }) => kind === 'noun' && (data.type as Json).type === 'ref' ? [[String(data.key), String((data.type as Json).list)] as const] : []))
	const same = new Set(items.flatMap(({ data }) => ((data.expression as Json | undefined)?.effects as readonly Json[] | undefined ?? []).flatMap(({ outcome, set }) => Object.entries(set as Json).flatMap(([key, item]) => isJson(item) && item.noun === key ? [`${String(outcome)} ${key}`] : []))))
	return items.flatMap(({ kind, data }): readonly Item[] => {
		if (kind === 'noun' && refs.has(String(data.key))) return [{ kind, data: { ...data, type: TEXT } }]
		if (kind === 'operation') return [{ kind, data: { ...data, outcomes: (data.outcomes as readonly Json[]).map(own => ({ ...own, changes: (own.changes as readonly string[]).filter(key => !same.has(`${String(own.key)} ${key}`)) })) } }]
		const expression = data.expression as Json | undefined
		const effects = (expression?.effects as readonly Json[] | undefined)?.map(({ outcome, set }) => ({ outcome, set: Object.fromEntries(Object.entries(set as Json).filter(([key]) => !same.has(`${String(outcome)} ${key}`))) }))
		if (effects?.every(({ set }) => Object.keys(set).length === 0)) return []
		if (effects) return [{ kind, data: { ...data, expression: { ...expression, effects } } }]
		if (!(data.anchors as readonly Json[] | undefined)?.some(anchor => anchor.kind === 'choice')) return [{ kind, data }]
		const inside = [...refs].map(([noun, list]) => ({ op: 'exists', list, as: 'own', holds: { op: 'eq', args: [{ field: 'id', of: 'own' }, { noun }] } }))
		return [{ kind, data: { ...data, expression: { ...expression, predicates: Object.fromEntries(Object.entries(expression!.predicates as Json).map(([key, item]) => [key, { predicate: { op: 'all', args: [...inside, (item as Json).predicate] } }])) } } }]
	})
}

/** `many`：有好幾份的 Lifecycle；其他的和每一個會變的名詞都屬於整個系統（prototype 沒有寫的都當成這樣）。 */
export function operationsOf(given: readonly Item[], many: readonly string[]): Readonly<{ operations: readonly SemanticOperation[]; claims: Json }> {
	const items = productForm(given)
	const lifecycles = new Set(items.filter(item => item.kind === 'lifecycle').map(item => String(item.data.key)))
	const kept = new Set(items.filter(item => item.kind === 'operation').flatMap(item => (item.data.outcomes as readonly Json[]).flatMap(own => own.changes as readonly string[])))
	let claims: Json = {}
	const operations = items.flatMap((item, index): readonly SemanticOperation[] => {
		const key = String(item.data.key)
		if (item.kind === 'lifecycle') return [lifecycle(key, { kind: 'fsm', id: key, initial: item.data.initial, states: item.data.states }, many.includes(key) ? {} : SYSTEM)]
		const data = asConditions(converted(item.data, lifecycles)) as Json
		const create = (more: Json) => [{ op: 'create', kind: item.kind, alias: `tmp:${key}`, data: { ...data, ...more } } as unknown as SemanticOperation]
		if (item.kind === 'noun') return create({ title: `${key} 的名稱`, definition: `${key} 的定義。`, ...(kept.has(key) || 'initial' in data || 'outside' in data ? SYSTEM : {}) })
		if (item.kind === 'operation') return create({ title: key, params: (data.params as readonly unknown[] | undefined ?? []).length > 0 ? data.params : undefined, outcomes: (data.outcomes as readonly Json[]).map(own => ({ ...own, title: own.key, code: String(own.key).replace(/[A-Z]/gu, letter => `_${letter}`).toUpperCase() })) })
		const expression = data.expression as Json | undefined
		if (expression?.claims) {
			claims = expression.claims as Json
			// 主張另外給；同一條 Rule 的 Predicate 留下來。
			return expression.predicates ? [rule(`tmp:rule${index}`, { expression: { predicates: expression.predicates } })] : []
		}
		const anchors = (data.anchors as readonly Json[]).filter(anchor => anchor.kind !== 'mustRun')
		return anchors.length === 0 ? [] : [rule(`tmp:rule${index}`, { ...data, anchors })]
	})
	// 建立的順序：被用到的先。
	const order = ['noun', 'lifecycle', 'operation', 'rule']
	const sorted = [...operations].sort((left, right) => order.indexOf((left as { kind: string }).kind) - order.indexOf((right as { kind: string }).kind))
	return { operations: JSON.parse(JSON.stringify(sorted)) as readonly SemanticOperation[], claims }
}
