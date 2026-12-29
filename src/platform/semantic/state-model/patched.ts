import { compileUncertainExpressionEvaluation, defineExpression, UNKNOWN_VALUE, type ExpressionDefinition, type ExpressionUncertainInputs } from 'bedrock/expression'

import { isRecord } from '../../../domain/validation'
import { walkNode, walkPredicate, type ExpressionReference } from '../expression-format'
import { closureOf, compileDefinitions, type Closure } from '../expression-compile'
import type { ExpressionWorld } from '../expression-world'
import type { Truth } from './evaluate'

/**
 * 編譯規格裡沒有的運算式：主張的條件（`happens` 換成另外算好的真假）、門檻要看的比較，和「讀到只試了幾個值的比較都當成不知道」（17 §2、§5.1）。
 *
 * 換掉的地方先寫成 {@link hole}，編譯完再換成多出來的一個輸入，所以求值的規則和其他地方是同一份。
 */
export type HoleType = Readonly<Record<string, unknown>>

const HOLE = '\u0000hole:'
/** 運算式裡的一個洞：值由呼叫端給。 */
export const hole = (name: string): Readonly<Record<string, unknown>> => ({ literal: { type: 'text', value: `${HOLE}${name}` } })
/** 判斷式的位置的洞。 */
export const truthHole = (name: string): Readonly<Record<string, unknown>> => ({ op: 'eq', args: [hole(name), { literal: { type: 'boolean', value: true } }] })
export const BOOLEAN_HOLE: HoleType = { type: 'boolean' }

export type Holes = ReadonlyMap<string, unknown>
export type Patched = Readonly<{
	closure: Closure
	/** `inputs` 是閉包讀到的東西，`holes` 是每個洞的值；沒有給的洞是不知道。 */
	run: (inputs: ExpressionUncertainInputs, holes?: Holes) => (name: string) => unknown
}>

/** 編譯幾個判斷式（和公式）。編譯不過（A、B 級的錯，或太大）時是 undefined。結果是布林、純量的輸入的寫法、沒有值是 null，不知道和求不出的是 `UNKNOWN_VALUE`。 */
export function compilePatched(world: ExpressionWorld, { predicates = {}, formulas = {}, holes = {} }: Readonly<{ predicates?: Readonly<Record<string, unknown>>; formulas?: Readonly<Record<string, Readonly<{ type: HoleType; expression: unknown }>>>; holes?: Readonly<Record<string, HoleType>> }>): Patched | undefined {
	const references: ExpressionReference[] = []
	for (const [name, body] of Object.entries(predicates)) walkPredicate(body, '', { definition: name, references })
	for (const [name, { expression }] of Object.entries(formulas)) walkNode(expression, '', { definition: name, references })
	const closure = closureOf(world, [], references)
	if (closure.problems.length > 0) return undefined
	// 公式先借判斷式的位置編譯，再搬過去：`compileDefinitions` 只收額外的判斷式。
	const { definition } = compileDefinitions(world, closure, undefined, { predicates: { ...predicates, ...Object.fromEntries(Object.entries(formulas).map(([name, { expression }]) => [name, { op: 'isPresent', args: [expression] }])) } })
	const own = new Set([...Object.keys(predicates), ...Object.keys(formulas)])
	const filled = Object.fromEntries(Object.entries(definition.predicates ?? {}).map(([name, body]) => [name, own.has(name) ? fill(body) : body])) as Record<string, { predicate: unknown }>
	const moved = Object.fromEntries(Object.entries(formulas).map(([name, { type }]) => {
		const { predicate } = filled[name]!
		delete filled[name]
		return [name, { type, expression: (predicate as { args: readonly unknown[] }).args[0] }]
	}))
	const all = { ...definition, nouns: { ...definition.nouns, ...Object.fromEntries(Object.entries(holes).map(([name, type]) => [holeName(name), { type }])) }, formulas: { ...definition.formulas, ...moved }, predicates: filled } as ExpressionDefinition
	const result = defineExpression(all)
	if (!result.valid) return undefined
	const evaluate = compileUncertainExpressionEvaluation(result.data, { predicates: Object.keys(predicates), formulas: Object.keys(formulas), remember: true })
	const unknown = Object.fromEntries(Object.keys(holes).map(name => [holeName(name), UNKNOWN_VALUE]))
	return {
		closure,
		run: (inputs, given) => {
			const found = evaluate({ ...inputs, ...unknown, ...(given ? Object.fromEntries([...given].map(([name, value]) => [holeName(name), value])) : {}) })
			return (name) => {
				const item = found.success ? found.predicates[name] ?? found.formulas[name] : undefined
				if (item?.status !== 'value') return UNKNOWN_VALUE
				const { value } = item
				return typeof value === 'boolean' ? value : value.type === 'absent' ? null : 'value' in value ? value.value : UNKNOWN_VALUE
			}
		},
	}
}

const holeName = (name: string): string => `hole${name}`

function fill(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(fill)
	if (!isRecord(value)) return value
	const { literal } = value
	if (isRecord(literal) && typeof literal.value === 'string' && literal.value.startsWith(HOLE)) return { noun: holeName(literal.value.slice(HOLE.length)) }
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item)]))
}

export const truthOf = (value: unknown): Truth => typeof value === 'boolean' ? value : 'unknown'
