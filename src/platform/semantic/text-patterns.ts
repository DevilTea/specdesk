import { describeExpressionPattern, EXPRESSION_UNICODE_VERSION, type ExpressionPatternPart } from 'bedrock/expression'

import { isRecord } from '../../domain/validation'
import { closureOf } from './expression-compile'
import type { ExpressionWorld } from './expression-world'

/**
 * 一個樣式的說明（D497；11 §2）：`part` 是樣式的結構（Workbench 用介面語言寫成一句話），`matching`、`failing` 是工具產生的符合和不符合的例子。`field` 是 list 名詞的
 * 欄位的 `key`。樣式是作者寫的正規表示式的子集，不會寫程式的人看說明和例子。
 */
export type PatternView = Readonly<{ field?: string; pattern: string; part: ExpressionPatternPart; matching: readonly string[]; failing: readonly string[] }>

function patternView(pattern: unknown, maxLength: unknown, field?: string): readonly PatternView[] {
	if (typeof pattern !== 'string') return []
	const described = describeExpressionPattern(pattern, typeof maxLength === 'number' ? { maxLength } : {})
	return described.valid ? [{ ...(field === undefined ? {} : { field }), pattern, part: described.part, matching: described.matching, failing: described.failing }] : []
}

/** 一個型別（名詞的、公式直接寫的）的 text 的樣式；list 依欄位的順序。 */
export function typePatterns(type: unknown): readonly PatternView[] {
	if (!isRecord(type)) return []
	if (type.type === 'text') return patternView(type.pattern, type.maxLength)
	if (type.type !== 'list' || !Array.isArray(type.fields)) return []
	return type.fields.flatMap(field => isRecord(field) && isRecord(field.type) && field.type.type === 'text' ? patternView(field.type.pattern, field.type.maxLength, typeof field.key === 'string' ? field.key : undefined) : [])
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

/** 一段運算式或 Predicate 裡 `matches` 的樣式，同一個樣式只列一次。 */
export function expressionPatterns(body: unknown): readonly PatternView[] {
	const patterns = new Set<string>()
	for (const item of objectsIn(body)) if (item.op === 'matches' && typeof item.pattern === 'string') patterns.add(item.pattern)
	return [...patterns].flatMap(pattern => patternView(pattern, undefined))
}

/** 結果用到的 Unicode 資料的版本（D500：結果和交接寫出用的是哪一版）。 */
export type DataVersions = Readonly<{ unicode: string }>

/** 這些定義（連同它們的閉包）用到 `foldCase` 的 `unicode` 時，用的是哪一版的資料；沒有用到時是 undefined。 */
export function dataVersionsOf(world: ExpressionWorld, definitions: readonly string[]): DataVersions | undefined {
	for (const id of new Set([...definitions, ...closureOf(world, definitions).definitions])) {
		const element = world.definition(id)?.element
		for (const item of objectsIn(element?.formula?.expression ?? element?.predicate?.predicate)) if (item.op === 'foldCase' && item.letters === 'unicode') return { unicode: EXPRESSION_UNICODE_VERSION }
	}
	return undefined
}
