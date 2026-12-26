import { describeExpressionPattern, EXPRESSION_UNICODE_VERSION, type ExpressionPatternPart } from 'bedrock/expression'

import { isRecord } from '../../domain/validation'
import { decisionTableReferences } from './decision-table'
import { closureOf } from './expression-compile'
import { effectReferences, ruleEffects, type RuleEffect } from './expression-format'
import type { ExpressionWorld } from './expression-world'

/**
 * 一個樣式的說明（D497；11 §2）：`part` 是樣式的結構（Workbench 用介面語言寫成一句話），`matching`、`failing` 是工具產生的符合和不符合的例子。`field` 是 list、`record` 的
 * 欄位的 `key`，`record` 裡面的寫完整的路徑（`body.code`）。樣式是作者寫的正規表示式的子集，不會寫程式的人看說明和例子。
 */
export type PatternView = Readonly<{ field?: string; pattern: string; part: ExpressionPatternPart; matching: readonly string[]; failing: readonly string[] }>

function patternView(pattern: unknown, maxLength: unknown, field?: string): readonly PatternView[] {
	if (typeof pattern !== 'string') return []
	const described = describeExpressionPattern(pattern, typeof maxLength === 'number' ? { maxLength } : {})
	return described.valid ? [{ ...(field === undefined ? {} : { field }), pattern, part: described.part, matching: described.matching, failing: described.failing }] : []
}

/** 一個型別（名詞的、公式直接寫的）的 text 的樣式，包括集合裡的文字；list、`record` 依欄位的順序。 */
export function typePatterns(type: unknown): readonly PatternView[] {
	if (!isRecord(type)) return []
	if (type.type === 'text') return patternView(type.pattern, type.maxLength)
	if (type.type === 'set') return typePatterns(type.of)
	if ((type.type !== 'list' && type.type !== 'record') || !Array.isArray(type.fields)) return []
	return type.fields.flatMap((field) => {
		if (!isRecord(field)) return []
		const key = typeof field.key === 'string' ? field.key : undefined
		return typePatterns(field.type).map(view => ({ ...view, ...(key === undefined ? {} : { field: view.field === undefined ? key : `${key}.${view.field}` }) }))
	})
}

/** 走過一段存放的運算式的每個物件（不遞迴：內容可能是繞過服務寫進 Git 的，深度沒有保證）。 */
function* objectsIn(value: unknown): Generator<Readonly<Record<string, unknown>>> {
	const stack: unknown[] = [value]
	while (stack.length > 0) {
		const item = stack.pop()
		if (Array.isArray(item)) stack.push(...[...item].reverse())
		else if (isRecord(item)) {
			yield item
			stack.push(...Object.values(item).reverse())
		}
	}
}

/** 一段運算式、Predicate 或性質裡 `matches` 的樣式，同一個樣式只列一次。 */
export function expressionPatterns(body: unknown): readonly PatternView[] {
	const patterns = new Set<string>()
	for (const item of objectsIn(body)) if (item.op === 'matches' && typeof item.pattern === 'string') patterns.add(item.pattern)
	return [...patterns].flatMap(pattern => patternView(pattern, undefined))
}

/** 結果用到的 Unicode 資料的版本（D500：結果和交接寫出用的是哪一版）。 */
export type DataVersions = Readonly<{ unicode: string }>

/** 用到什麼的結果：定義和性質的 ID、效果，和決策表（照它的欄的來源算）。 */
export type DataVersionUses = Readonly<{ ids?: Iterable<string>; effects?: Iterable<RuleEffect>; tables?: Iterable<unknown> }>

/** 這些定義、性質、效果和決策表（連同它們的閉包）用到 `foldCase` 的 `unicode` 時，用的是哪一版的資料；沒有用到時是 undefined。 */
export function dataVersionsOf(world: ExpressionWorld, { ids = [], effects = [], tables = [] }: DataVersionUses): DataVersions | undefined {
	const changed = [...effects]
	const references = [
		...changed.flatMap(effectReferences),
		...[...tables].flatMap(decisionTableReferences).flatMap(({ kind, ...reference }) => kind === 'noun' || kind === 'formula' || kind === 'predicate' ? [{ ...reference, kind, definition: '' }] : []),
	]
	const closure = closureOf(world, ids, references)
	const bodies = [
		...[...closure.definitions].map(id => world.definition(id)?.element).map(element => element?.formula?.expression ?? element?.predicate?.predicate),
		...[...closure.properties].map(id => world.property(id)?.element),
		...changed.map(effect => effect.set),
	]
	for (const item of objectsIn(bodies)) if (item.op === 'foldCase' && item.letters === 'unicode') return { unicode: EXPRESSION_UNICODE_VERSION }
	return undefined
}

/** 一條 Rule 的公式、Predicate、性質、效果和決策表用到的（{@link dataVersionsOf}）。 */
export function ruleDataVersions(world: ExpressionWorld, ruleId: string): DataVersions | undefined {
	const table = world.decisionTableOf(ruleId)
	return dataVersionsOf(world, {
		ids: [...world.definitionsOf(ruleId), ...world.propertiesOf(ruleId)].map(item => item.id),
		effects: ruleEffects(world.rule(ruleId)?.data.expression),
		tables: table ? [table.table] : [],
	})
}
