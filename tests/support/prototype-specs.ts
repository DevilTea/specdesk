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
const items = (value: unknown): readonly Json[] => (value ?? []) as readonly Json[]
/**
 * prototype 收、產品沒有的寫法：清單的 `effect` 寫成原本的清單（改成不寫、也不列進 `changes`，意思一樣）；名詞的型別是 `ref`（改成文字，`choices` 的限制加上「在那份清單裡」）。
 * `ref` 的名詞用在別的地方（操作的參數、主張的 `for`、沒有寫限制的 `choices`）時丟錯：改成文字會少掉「在那份清單裡」。
 */
export function productForm(given: readonly Item[]): readonly Item[] {
	const nouns = new Map(given.flatMap(({ kind, data }) => kind === 'noun' ? [[String(data.key), data.type as Json] as const] : []))
	const operations = given.filter(({ kind }) => kind === 'operation').map(({ data }) => data)
	const params = new Map(operations.map(data => [String(data.key), (data.params ?? []) as readonly string[]]))
	const refs = new Map([...nouns].flatMap(([key, type]) => type.type === 'ref' ? [[key, String(type.list)] as const] : []))
	const anchored = (data: Json, kind: string) => items(data.anchors).filter(anchor => anchor.kind === kind)
	/** 一條 `effect` 是哪幾個操作的。 */
	const operationsOfEffect = (data: Json, outcome: unknown) => anchored(data, 'effect').filter(anchor => anchor.outcome === outcome).map(anchor => String(anchor.operationId))
	const keeps = (operation: string, key: string, value: unknown) => isJson(value) && value.noun === key && nouns.get(key)?.type === 'list' && !params.get(operation)?.includes(key)
	const [same, real] = [new Set<string>(), new Set<string>()]
	for (const { data } of given) for (const { outcome, set } of items((data.expression as Json | undefined)?.effects)) for (const operation of operationsOfEffect(data, outcome)) for (const [key, value] of Object.entries(set as Json)) (keeps(operation, key, value) ? same : real).add(JSON.stringify([operation, outcome, key]))
	const untouched = (operation: string, outcome: unknown, key: string) => [same, real].map(found => found.has(JSON.stringify([operation, outcome, key]))).join() === 'true,false'

	/** 一個結果挑的 `ref`。 */
	const picks = (operation: unknown, outcome: unknown) => items(items(operations.find(data => data.key === operation)?.outcomes).find(own => own.key === outcome)?.choices).map(choice => String(choice.noun)).filter(noun => refs.has(noun))
	for (const noun of refs.keys()) {
		const limited = (operation: unknown, outcome: unknown) => given.some(({ data }) => anchored(data, 'choice').some(anchor => anchor.operationId === operation && anchor.outcome === outcome && anchor.predicate !== undefined))
		const elsewhere = operations.some(data => params.get(String(data.key))!.includes(noun) || items(data.outcomes).some(own => picks(data.key, own.key).includes(noun) && !limited(data.key, own.key)))
			|| given.some(({ data }) => Object.values(((data.expression as Json | undefined)?.claims ?? {}) as Json).some(claim => ((claim as Json).for as readonly string[] | undefined)?.includes(noun)))
		if (elsewhere) throw new Error(`名詞 ${noun} 的型別是 ref，這裡只會換「有寫限制的 choices」，別的用法會少掉「在那份清單裡」`)
	}
	const inside = (noun: string) => ({ op: 'exists', list: refs.get(noun)!, as: 'own', holds: { op: 'eq', args: [{ field: nouns.get(refs.get(noun)!)!.identity, of: 'own' }, { noun }] } })

	return given.flatMap(({ kind, data }): readonly Item[] => {
		if (kind === 'noun' && refs.has(String(data.key))) return [{ kind, data: { ...data, type: TEXT } }]
		if (kind === 'operation') return [{ kind, data: { ...data, outcomes: items(data.outcomes).map(own => ({ ...own, changes: (own.changes as readonly string[]).filter(key => !untouched(String(data.key), own.key, key)) })) } }]
		const expression = data.expression as Json | undefined
		if (!expression) return [{ kind, data }]
		const effects = (expression.effects as readonly Json[] | undefined)?.map(({ outcome, set }) => ({ outcome, set: Object.fromEntries(Object.entries(set as Json).filter(([key]) => !operationsOfEffect(data, outcome).some(operation => untouched(operation, outcome, key)))) })).filter(({ set }) => Object.keys(set).length > 0)
		if (effects?.length === 0 && anchored(data, 'effect').length === items(data.anchors).length) return []
		const limits = new Map(anchored(data, 'choice').map(anchor => [String(anchor.predicate), picks(anchor.operationId, anchor.outcome)]))
		const predicates = expression.predicates && Object.fromEntries(Object.entries(expression.predicates as Json).map(([key, item]) => [key, limits.get(key)?.length ? { ...item as Json, predicate: { op: 'all', args: [...limits.get(key)!.map(inside), (item as Json).predicate] } } : item]))
		return [{ kind, data: { ...data, expression: { ...expression, ...(effects ? { effects } : {}), ...(predicates ? { predicates } : {}) } } }]
	})
}

/** `many`：有好幾份的 Lifecycle；其他的和每一個會變的名詞都屬於整個系統（prototype 沒有寫的都當成這樣）。 */
export function operationsOf(given: readonly Item[], many: readonly string[]): Readonly<{ operations: readonly SemanticOperation[]; claims: Json }> {
	const found = productForm(given)
	const lifecycles = new Set(found.filter(item => item.kind === 'lifecycle').map(item => String(item.data.key)))
	const kept = new Set(found.filter(item => item.kind === 'operation').flatMap(item => (item.data.outcomes as readonly Json[]).flatMap(own => own.changes as readonly string[])))
	let claims: Json = {}
	const operations = found.flatMap((item, index): readonly SemanticOperation[] => {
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
