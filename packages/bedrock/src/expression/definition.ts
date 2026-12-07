import type { DeepReadonly, SourcePath } from '../core/types'
import type { ExpressionDefinition, ExpressionDependencies, ExpressionDependencyEntry, ExpressionDiagnostic, ExpressionDiagnosticCode, ExpressionFormula, ExpressionLimits, ExpressionLiteral, ExpressionNode, ExpressionPredicate, ExpressionScalarType, ExpressionValueType } from './types'
import { compare, exact, writtenScale } from './arithmetic'

/** 預設上限（實驗性，數值之後依 spike 調整）。 */
export const DEFAULT_EXPRESSION_LIMITS: Readonly<ExpressionLimits> = Object.freeze({ maxNodes: 10_000, maxDepth: 64, maxWork: 1_000_000, maxListItems: 10_000, maxDigits: 1_000 })

const NAME = /^[a-z][A-Za-z0-9]*$/u
const CURRENCY = /^[A-Z]{3}$/u
const INTEGER = /^-?(?:0|[1-9]\d*)$/u
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u
const MAX_SCALE = 18
const ROUNDING = new Set(['half-up', 'half-even', 'down', 'up', 'floor', 'ceiling'])
const COMPARISONS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte'])

/** 靜態型別：數值統一成 number，帶整數旗標、小數位數和幣別。 */
export type StaticType
	= | { kind: 'boolean' }
		| { kind: 'number', integer: boolean, scale: number, currency?: string }
		| { kind: 'enum', values: readonly string[] }

declare const validatedBrand: unique symbol
/** 驗證過的 definition 的 handle；只有 `defineExpression` 能產生。 */
export interface ValidatedExpressionDefinition {
	readonly [validatedBrand]: true
	readonly definition: DeepReadonly<ExpressionDefinition>
}

export type DefineExpressionResult
	= | { valid: true, data: ValidatedExpressionDefinition, diagnostics: readonly ExpressionDiagnostic[] }
		| { valid: false, diagnostics: readonly ExpressionDiagnostic[] }

/** 內部用：求值時要的編譯結果。 */
export interface CompiledExpression {
	readonly definition: DeepReadonly<ExpressionDefinition>
	readonly limits: Readonly<ExpressionLimits>
	readonly formulaTypes: ReadonlyMap<string, StaticType>
	readonly dependencies: ExpressionDependencies
	/** sum 節點的靜態型別（空的 sum 求值成 0 時要知道幣別）。 */
	readonly sumTypes: WeakMap<object, StaticType>
	/** 公式和 Predicate 依「被引用的先」排好的順序（`formula:<名稱>`、`predicate:<名稱>`）。 */
	readonly order: readonly string[]
}

const handles = new WeakMap<ValidatedExpressionDefinition, CompiledExpression>()
export function getCompiled(handle: unknown): CompiledExpression | undefined {
	return typeof handle === 'object' && handle !== null ? handles.get(handle as ValidatedExpressionDefinition) : undefined
}

export function diagnostic(code: ExpressionDiagnosticCode, path: SourcePath, message: string, severity: ExpressionDiagnostic['severity'] = 'error'): ExpressionDiagnostic {
	return { code, severity, path, message }
}

class Limit extends Error {}
type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json }

/** 只接受和 JSON 相容的純資料，複製並凍結；節點數有上限。 */
function snapshot(value: unknown, path: SourcePath, issues: ExpressionDiagnostic[], budget: { remaining: number }, ancestors = new Set<object>()): Json | undefined {
	if (--budget.remaining < 0)
		throw new Limit('snapshot')
	if (value === null || typeof value === 'string' || typeof value === 'boolean')
		return value
	if (typeof value === 'number' && Number.isFinite(value))
		return value
	if (typeof value !== 'object' || ancestors.has(value)) {
		issues.push(diagnostic('JSON_INVALID', path, 'Expected plain, acyclic JSON data'))
		return undefined
	}
	const prototype: unknown = Object.getPrototypeOf(value)
	ancestors.add(value)
	try {
		if (Array.isArray(value)) {
			if (prototype !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1) {
				issues.push(diagnostic('JSON_INVALID', path, 'Expected a dense JSON array'))
				return undefined
			}
			return Object.freeze(value.map((item, index) => snapshot(item, [...path, index], issues, budget, ancestors) ?? null))
		}
		if (prototype !== Object.prototype && prototype !== null) {
			issues.push(diagnostic('JSON_INVALID', path, 'Expected a plain JSON object'))
			return undefined
		}
		const result: Record<string, Json> = Object.create(null)
		for (const key of Reflect.ownKeys(value)) {
			const descriptor = Object.getOwnPropertyDescriptor(value, key)!
			if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
				issues.push(diagnostic('JSON_INVALID', [...path, String(key)], 'Expected an enumerable data property with a string key'))
				continue
			}
			result[key] = snapshot(descriptor.value, [...path, key], issues, budget, ancestors) ?? null
		}
		return Object.freeze(result)
	}
	finally {
		ancestors.delete(value)
	}
}

function record(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function keys(value: Readonly<Record<string, unknown>>, required: readonly string[], optional: readonly string[]): boolean {
	return required.every(key => Object.hasOwn(value, key)) && Object.keys(value)
		.every(key => required.includes(key) || optional.includes(key))
}

interface Context {
	readonly definition: ExpressionDefinition
	readonly issues: ExpressionDiagnostic[]
	readonly limits: Readonly<ExpressionLimits>
	nodes: number
	readonly formulaTypes: Map<string, StaticType | null>
	readonly predicatesChecked: Map<string, boolean>
	readonly direct: Map<string, { nouns: Set<string>, formulas: Set<string>, predicates: Set<string> }>
	readonly sumTypes: WeakMap<object, StaticType>
}

function scalarType(value: unknown, path: SourcePath, issues: ExpressionDiagnostic[]): value is ExpressionScalarType {
	if (!record(value) || typeof value.type !== 'string') {
		issues.push(diagnostic('SHAPE_INVALID', path, 'Expected a type'))
		return false
	}
	const range = (integer: boolean): boolean => {
		let ok = true
		for (const bound of ['min', 'max'] as const) {
			const text = value[bound]
			if (text !== undefined && (typeof text !== 'string' || !(integer ? INTEGER : NUMBER).test(text))) {
				issues.push(diagnostic('NUMBER_INVALID', [...path, bound], 'Expected a decimal string'))
				ok = false
			}
		}
		if (ok && typeof value.min === 'string' && typeof value.max === 'string' && compare(exact(value.min), exact(value.max)) > 0) {
			issues.push(diagnostic('RANGE_INVALID', path, 'min is greater than max'))
			ok = false
		}
		if (ok && typeof value.scale === 'number') {
			for (const bound of ['min', 'max'] as const) {
				const text = value[bound]
				if (typeof text === 'string' && writtenScale(text) > value.scale) {
					issues.push(diagnostic('SCALE_MISMATCH', [...path, bound], 'The bound has more fraction digits than the scale'))
					ok = false
				}
			}
		}
		return ok
	}
	const scale = (): boolean => {
		if (!Number.isSafeInteger(value.scale) || (value.scale as number) < 0 || (value.scale as number) > MAX_SCALE) {
			issues.push(diagnostic('SHAPE_INVALID', [...path, 'scale'], `Expected an integer scale from 0 to ${MAX_SCALE}`))
			return false
		}
		return true
	}
	switch (value.type) {
		case 'boolean':
			if (keys(value, ['type'], []))
				return true
			break
		case 'integer':
			if (keys(value, ['type'], ['min', 'max']))
				return range(true)
			break
		case 'decimal':
			if (keys(value, ['type', 'scale'], ['min', 'max']))
				return scale() && range(false)
			break
		case 'money':
			if (keys(value, ['type', 'currency', 'scale'], ['min', 'max'])) {
				if (typeof value.currency !== 'string' || !CURRENCY.test(value.currency)) {
					issues.push(diagnostic('SHAPE_INVALID', [...path, 'currency'], 'Expected an ISO 4217 style currency code such as TWD'))
					return false
				}
				return scale() && range(false)
			}
			break
		case 'enum':
			if (keys(value, ['type', 'values'], []) && Array.isArray(value.values) && value.values.length > 0 && value.values.every(item => typeof item === 'string' && NAME.test(item)) && new Set(value.values).size === value.values.length)
				return true
			break
	}
	issues.push(diagnostic('SHAPE_INVALID', path, `Invalid ${String(value.type)} type`))
	return false
}

function valueType(value: unknown, path: SourcePath, issues: ExpressionDiagnostic[]): value is ExpressionValueType {
	if (record(value) && value.type === 'list') {
		if (!keys(value, ['type', 'item'], ['maxItems']) || !record(value.item) || Object.keys(value.item).length === 0 || (value.maxItems !== undefined && (!Number.isSafeInteger(value.maxItems) || (value.maxItems as number) < 0))) {
			issues.push(diagnostic('SHAPE_INVALID', path, 'Expected a list with item fields and an optional maxItems'))
			return false
		}
		let ok = true
		for (const [field, type] of Object.entries(value.item)) {
			if (!NAME.test(field)) {
				issues.push(diagnostic('NAME_INVALID', [...path, 'item', field], 'Field names are camelCase identifiers'))
				ok = false
			}
			ok = scalarType(type, [...path, 'item', field], issues) && ok
		}
		return ok
	}
	return scalarType(value, path, issues)
}

/** 型別宣告換成靜態型別。 */
export function staticOf(type: ExpressionScalarType): StaticType {
	switch (type.type) {
		case 'boolean':
			return { kind: 'boolean' }
		case 'integer':
			return { kind: 'number', integer: true, scale: 0 }
		case 'decimal':
			return { kind: 'number', integer: false, scale: type.scale }
		case 'money':
			return { kind: 'number', integer: false, scale: type.scale, currency: type.currency }
		case 'enum':
			return { kind: 'enum', values: type.values }
	}
}

function describe(type: StaticType): string {
	if (type.kind !== 'number')
		return type.kind
	return type.currency ? `money ${type.currency}` : type.integer ? 'integer' : 'decimal'
}

function numeric(type: StaticType | undefined, path: SourcePath, context: Context): type is Extract<StaticType, { kind: 'number' }> {
	if (type === undefined)
		return false
	if (type.kind !== 'number') {
		context.issues.push(diagnostic('TYPE_MISMATCH', path, `Expected a number, found ${describe(type)}`))
		return false
	}
	return true
}

function sameCurrency(a: Extract<StaticType, { kind: 'number' }>, b: Extract<StaticType, { kind: 'number' }>, path: SourcePath, context: Context): boolean {
	if (a.currency === b.currency)
		return true
	context.issues.push(diagnostic('CURRENCY_MISMATCH', path, `Cannot combine ${describe(a)} with ${describe(b)}`))
	return false
}

function rounding(node: Readonly<Record<string, unknown>>, path: SourcePath, context: Context, required: boolean): boolean {
	const hasScale = node.scale !== undefined
	const hasRounding = node.rounding !== undefined
	if (hasScale && (!Number.isSafeInteger(node.scale) || (node.scale as number) < 0 || (node.scale as number) > MAX_SCALE)) {
		context.issues.push(diagnostic('SHAPE_INVALID', [...path, 'scale'], `Expected an integer scale from 0 to ${MAX_SCALE}`))
		return false
	}
	if (hasRounding && (typeof node.rounding !== 'string' || !ROUNDING.has(node.rounding))) {
		context.issues.push(diagnostic('SHAPE_INVALID', [...path, 'rounding'], 'Unknown rounding mode'))
		return false
	}
	if ((required || hasScale || hasRounding) && !(hasScale && hasRounding)) {
		context.issues.push(diagnostic('ROUNDING_REQUIRED', path, 'Give both scale and rounding'))
		return false
	}
	return true
}

function literalType(literal: unknown, path: SourcePath, context: Context): StaticType | undefined {
	if (!record(literal) || typeof literal.type !== 'string') {
		context.issues.push(diagnostic('SHAPE_INVALID', path, 'Expected a literal'))
		return undefined
	}
	const value = literal.value
	switch (literal.type) {
		case 'boolean':
			if (keys(literal, ['type', 'value'], []) && typeof value === 'boolean')
				return { kind: 'boolean' }
			break
		case 'enum':
			if (keys(literal, ['type', 'value'], []) && typeof value === 'string' && NAME.test(value))
				return { kind: 'enum', values: [value] }
			break
		case 'integer':
		case 'decimal':
		case 'money': {
			const fields = literal.type === 'money' ? ['type', 'currency', 'value'] : ['type', 'value']
			if (!keys(literal, fields, []))
				break
			if (typeof value !== 'string' || !(literal.type === 'integer' ? INTEGER : NUMBER).test(value)) {
				context.issues.push(diagnostic('NUMBER_INVALID', [...path, 'value'], 'Expected a decimal string'))
				return undefined
			}
			if (literal.type === 'money' && (typeof literal.currency !== 'string' || !CURRENCY.test(literal.currency)))
				break
			if (value.replace(/[-.]/g, '').length > context.limits.maxDigits)
				throw new Limit('definition')
			const scale = writtenScale(value)
			return literal.type === 'money'
				? { kind: 'number', integer: false, scale, currency: literal.currency as string }
				: { kind: 'number', integer: literal.type === 'integer', scale }
		}
	}
	context.issues.push(diagnostic('SHAPE_INVALID', path, `Invalid ${String(literal.type)} literal`))
	return undefined
}

interface Scope {
	/** 目前在 `sum` 裡時，list 名詞的欄位型別。 */
	readonly item?: Readonly<Record<string, ExpressionScalarType>>
	readonly owner: string
}

function merge(a: StaticType, b: StaticType, path: SourcePath, context: Context): StaticType | undefined {
	if (a.kind === 'number' && b.kind === 'number') {
		if (!sameCurrency(a, b, path, context))
			return undefined
		return { kind: 'number', integer: a.integer && b.integer, scale: Math.max(a.scale, b.scale), ...(a.currency ? { currency: a.currency } : {}) }
	}
	if (a.kind === 'enum' && b.kind === 'enum')
		return { kind: 'enum', values: [...new Set([...a.values, ...b.values])] }
	if (a.kind === 'boolean' && b.kind === 'boolean')
		return a
	context.issues.push(diagnostic('TYPE_MISMATCH', path, `Cannot combine ${describe(a)} with ${describe(b)}`))
	return undefined
}

function infer(node: unknown, path: SourcePath, scope: Scope, context: Context, depth: number): StaticType | undefined {
	if (++context.nodes > context.limits.maxNodes || depth > context.limits.maxDepth)
		throw new Limit('definition')
	if (!record(node)) {
		context.issues.push(diagnostic('SHAPE_INVALID', path, 'Expected an expression'))
		return undefined
	}
	const deps = context.direct.get(scope.owner)!
	if (Object.hasOwn(node, 'literal')) {
		if (!keys(node, ['literal'], []))
			return void context.issues.push(diagnostic('SHAPE_INVALID', path, 'Unexpected fields next to literal'))
		return literalType(node.literal, [...path, 'literal'], context)
	}
	if (Object.hasOwn(node, 'noun')) {
		const name = node.noun
		if (!keys(node, ['noun'], []) || typeof name !== 'string')
			return void context.issues.push(diagnostic('SHAPE_INVALID', path, 'Expected { noun: <name> }'))
		const noun = Object.hasOwn(context.definition.nouns, name) ? context.definition.nouns[name] : undefined
		if (!noun)
			return void context.issues.push(diagnostic('UNKNOWN_NOUN', path, `Unknown noun ${JSON.stringify(name)}`))
		deps.nouns.add(name)
		if (noun.type.type === 'list')
			return void context.issues.push(diagnostic('TYPE_MISMATCH', path, `${name} is a list; use it in sum`))
		return staticOf(noun.type)
	}
	if (Object.hasOwn(node, 'formula')) {
		const name = node.formula
		if (!keys(node, ['formula'], []) || typeof name !== 'string')
			return void context.issues.push(diagnostic('SHAPE_INVALID', path, 'Expected { formula: <name> }'))
		if (!Object.hasOwn(context.definition.formulas ?? {}, name))
			return void context.issues.push(diagnostic('UNKNOWN_FORMULA', path, `Unknown formula ${JSON.stringify(name)}`))
		deps.formulas.add(name)
		return formulaType(name, context)
	}
	if (Object.hasOwn(node, 'field')) {
		const name = node.field
		if (!keys(node, ['field'], []) || typeof name !== 'string')
			return void context.issues.push(diagnostic('SHAPE_INVALID', path, 'Expected { field: <name> }'))
		if (!scope.item)
			return void context.issues.push(diagnostic('FIELD_OUTSIDE_LIST', path, 'field is only allowed inside sum'))
		const type = Object.hasOwn(scope.item, name) ? scope.item[name] : undefined
		if (!type)
			return void context.issues.push(diagnostic('UNKNOWN_FIELD', path, `Unknown field ${JSON.stringify(name)}`))
		return staticOf(type)
	}
	switch (node.op) {
		case 'add':
		case 'sub': {
			if (!keys(node, ['op', 'args'], []) || !Array.isArray(node.args) || node.args.length !== 2)
				break
			const [a, b] = node.args.map((arg, index) => infer(arg, [...path, 'args', index], scope, context, depth + 1))
			if (!numeric(a, [...path, 'args', 0], context) || !numeric(b, [...path, 'args', 1], context) || !sameCurrency(a, b, path, context))
				return undefined
			return { kind: 'number', integer: a.integer && b.integer, scale: Math.max(a.scale, b.scale), ...(a.currency ? { currency: a.currency } : {}) }
		}
		case 'mul':
		case 'div': {
			if (!keys(node, ['op', 'args'], ['scale', 'rounding']) || !Array.isArray(node.args) || node.args.length !== 2)
				break
			const [a, b] = node.args.map((arg, index) => infer(arg, [...path, 'args', index], scope, context, depth + 1))
			if (!rounding(node, path, context, node.op === 'div') || !numeric(a, [...path, 'args', 0], context) || !numeric(b, [...path, 'args', 1], context))
				return undefined
			let currency: string | undefined
			if (node.op === 'mul') {
				if (a.currency && b.currency)
					return void context.issues.push(diagnostic('TYPE_MISMATCH', path, 'Cannot multiply money by money'))
				currency = a.currency ?? b.currency
			}
			else {
				if (b.currency && !a.currency)
					return void context.issues.push(diagnostic('TYPE_MISMATCH', path, 'Cannot divide a number by money'))
				if (a.currency && b.currency && !sameCurrency(a, b, path, context))
					return undefined
				currency = a.currency && !b.currency ? a.currency : undefined
			}
			const scale = typeof node.scale === 'number' ? node.scale : a.scale + b.scale
			// 結果的小數位數是 0、又不是金額時就是整數（明確給了 scale 0 的除法和乘法也算）。
			const integer = scale === 0 && !currency && (typeof node.scale === 'number' || (a.integer && b.integer))
			return { kind: 'number', integer, scale, ...(currency ? { currency } : {}) }
		}
		case 'round': {
			if (!keys(node, ['op', 'arg', 'scale', 'rounding'], []))
				break
			const a = infer(node.arg, [...path, 'arg'], scope, context, depth + 1)
			if (!rounding(node, path, context, true) || !numeric(a, [...path, 'arg'], context))
				return undefined
			return { kind: 'number', integer: (node.scale as number) === 0 && !a.currency, scale: node.scale as number, ...(a.currency ? { currency: a.currency } : {}) }
		}
		case 'min':
		case 'max': {
			if (!keys(node, ['op', 'args'], []) || !Array.isArray(node.args) || node.args.length < 1)
				break
			const types = node.args.map((arg, index) => infer(arg, [...path, 'args', index], scope, context, depth + 1))
			let result: StaticType | undefined
			for (const [index, type] of types.entries()) {
				if (!numeric(type, [...path, 'args', index], context))
					return undefined
				result = result ? merge(result, type, path, context) : type
				if (!result)
					return undefined
			}
			return result
		}
		case 'if': {
			if (!keys(node, ['op', 'condition', 'then', 'else'], []))
				break
			const condition = checkPredicate(node.condition, [...path, 'condition'], scope, context, depth + 1)
			const a = infer(node.then, [...path, 'then'], scope, context, depth + 1)
			const b = infer(node.else, [...path, 'else'], scope, context, depth + 1)
			return condition && a && b ? merge(a, b, path, context) : undefined
		}
		case 'sum': {
			if (!keys(node, ['op', 'list', 'of'], ['where']) || typeof node.list !== 'string')
				break
			if (scope.item)
				return void context.issues.push(diagnostic('NESTED_SUM', path, 'sum cannot be nested inside another sum'))
			const noun = Object.hasOwn(context.definition.nouns, node.list) ? context.definition.nouns[node.list] : undefined
			if (!noun)
				return void context.issues.push(diagnostic('UNKNOWN_NOUN', [...path, 'list'], `Unknown noun ${JSON.stringify(node.list)}`))
			if (noun.type.type !== 'list')
				return void context.issues.push(diagnostic('TYPE_MISMATCH', [...path, 'list'], `${node.list} is not a list`))
			deps.nouns.add(node.list)
			const inner: Scope = { owner: scope.owner, item: noun.type.item }
			const where = node.where === undefined || checkPredicate(node.where, [...path, 'where'], inner, context, depth + 1)
			const of = infer(node.of, [...path, 'of'], inner, context, depth + 1)
			if (!where || !numeric(of, [...path, 'of'], context))
				return undefined
			context.sumTypes.set(node, of)
			return of
		}
	}
	context.issues.push(diagnostic('SHAPE_INVALID', path, 'Unknown or malformed expression'))
	return undefined
}

function comparable(a: StaticType, b: StaticType, ordered: boolean, path: SourcePath, context: Context): boolean {
	if (a.kind === 'number' && b.kind === 'number')
		return sameCurrency(a, b, path, context)
	if (!ordered && a.kind === b.kind)
		return true
	context.issues.push(diagnostic('TYPE_MISMATCH', path, ordered ? `Cannot order ${describe(a)} and ${describe(b)}` : `Cannot compare ${describe(a)} with ${describe(b)}`))
	return false
}

function checkPredicate(node: unknown, path: SourcePath, scope: Scope, context: Context, depth: number): boolean {
	if (++context.nodes > context.limits.maxNodes || depth > context.limits.maxDepth)
		throw new Limit('definition')
	if (!record(node)) {
		context.issues.push(diagnostic('SHAPE_INVALID', path, 'Expected a predicate'))
		return false
	}
	if (Object.hasOwn(node, 'predicate')) {
		const name = node.predicate
		if (!keys(node, ['predicate'], []) || typeof name !== 'string') {
			context.issues.push(diagnostic('SHAPE_INVALID', path, 'Expected { predicate: <name> }'))
			return false
		}
		if (!Object.hasOwn(context.definition.predicates ?? {}, name)) {
			context.issues.push(diagnostic('UNKNOWN_PREDICATE', path, `Unknown predicate ${JSON.stringify(name)}`))
			return false
		}
		if (scope.item) {
			context.issues.push(diagnostic('FIELD_OUTSIDE_LIST', path, 'A named predicate cannot be used inside sum'))
			return false
		}
		context.direct.get(scope.owner)!.predicates.add(name)
		return namedPredicate(name, context)
	}
	const op = node.op
	if (typeof op === 'string' && COMPARISONS.has(op) && keys(node, ['op', 'args'], []) && Array.isArray(node.args) && node.args.length === 2) {
		const [a, b] = node.args.map((arg, index) => infer(arg, [...path, 'args', index], scope, context, depth + 1))
		return Boolean(a && b && comparable(a, b, !['eq', 'neq'].includes(op), path, context))
	}
	if (op === 'in' && keys(node, ['op', 'args'], []) && Array.isArray(node.args) && node.args.length === 2 && Array.isArray(node.args[1]) && node.args[1].length > 0) {
		const left = infer(node.args[0], [...path, 'args', 0], scope, context, depth + 1)
		const options = (node.args[1] as unknown[]).map((arg, index) => infer(arg, [...path, 'args', 1, index], scope, context, depth + 1))
		return Boolean(left && options.every((option, index) => option && comparable(left, option, false, [...path, 'args', 1, index], context)))
	}
	if ((op === 'all' || op === 'any') && keys(node, ['op', 'args'], []) && Array.isArray(node.args) && node.args.length > 0) {
		return node.args.map((arg, index) => checkPredicate(arg, [...path, 'args', index], scope, context, depth + 1))
			.every(Boolean)
	}
	if (op === 'not' && keys(node, ['op', 'args'], []) && Array.isArray(node.args) && node.args.length === 1)
		return checkPredicate(node.args[0], [...path, 'args', 0], scope, context, depth + 1)
	context.issues.push(diagnostic('SHAPE_INVALID', path, 'Unknown or malformed predicate'))
	return false
}

/** 照 referenceOrder 的順序呼叫：被引用的公式已經算好，這裡只會遞迴到同一個運算式裡。 */
function formulaType(name: string, context: Context): StaticType | undefined {
	if (context.formulaTypes.has(name))
		return context.formulaTypes.get(name) ?? undefined
	const key = `formula:${name}`
	context.direct.set(key, { nouns: new Set(), formulas: new Set(), predicates: new Set() })
	const formula = context.definition.formulas![name]!
	const declared = formulaDeclared(formula, name, context)
	const inferred = declared === undefined ? undefined : infer(formula.expression, ['formulas', name, 'expression'], { owner: key }, context, 1)
	const ok = declared !== undefined && inferred !== undefined && fits(inferred, declared, ['formulas', name], context)
	context.formulaTypes.set(name, ok ? declared : null)
	return ok ? declared : undefined
}

function formulaDeclared(formula: ExpressionFormula, name: string, context: Context): StaticType | undefined {
	if (!record(formula) || !keys(formula, ['type', 'expression'], ['description']) || (formula.description !== undefined && typeof formula.description !== 'string')) {
		context.issues.push(diagnostic('SHAPE_INVALID', ['formulas', name], 'Expected { type, expression, description? }'))
		return undefined
	}
	return scalarType(formula.type, ['formulas', name, 'type'], context.issues) ? staticOf(formula.type) : undefined
}

/** 推得的型別要放得進宣告的型別：同類、同幣別，小數位數不超過宣告（超過要明確 round）。 */
function fits(inferred: StaticType, declared: StaticType, path: SourcePath, context: Context): boolean {
	if (declared.kind === 'number' && inferred.kind === 'number') {
		if (!sameCurrency(inferred, declared, path, context))
			return false
		if (declared.integer && !inferred.integer) {
			context.issues.push(diagnostic('TYPE_MISMATCH', path, 'The expression is not an integer; round it to scale 0'))
			return false
		}
		if (inferred.scale > declared.scale) {
			context.issues.push(diagnostic('SCALE_MISMATCH', path, `The expression has ${inferred.scale} fraction digits but the formula declares ${declared.scale}; use round`))
			return false
		}
		return true
	}
	if (declared.kind === 'enum' && inferred.kind === 'enum') {
		const extra = inferred.values.filter(value => !declared.values.includes(value))
		if (extra.length === 0)
			return true
		context.issues.push(diagnostic('TYPE_MISMATCH', path, `Values not in the declared enum: ${extra.join(', ')}`))
		return false
	}
	if (declared.kind === inferred.kind)
		return true
	context.issues.push(diagnostic('TYPE_MISMATCH', path, `The expression is ${describe(inferred)} but the formula declares ${describe(declared)}`))
	return false
}

function namedPredicate(name: string, context: Context): boolean {
	if (context.predicatesChecked.has(name))
		return context.predicatesChecked.get(name)!
	const key = `predicate:${name}`
	context.direct.set(key, { nouns: new Set(), formulas: new Set(), predicates: new Set() })
	const entry = context.definition.predicates![name]!
	let ok = false
	if (!record(entry) || !keys(entry, ['predicate'], ['description']) || (entry.description !== undefined && typeof entry.description !== 'string'))
		context.issues.push(diagnostic('SHAPE_INVALID', ['predicates', name], 'Expected { predicate, description? }'))
	else
		ok = checkPredicate(entry.predicate, ['predicates', name, 'predicate'], { owner: key }, context, 1)
	context.predicatesChecked.set(name, ok)
	return ok
}

function sorted(values: Iterable<string>): readonly string[] {
	return Object.freeze([...values].sort())
}

function dependencies(context: Context): ExpressionDependencies {
	const closure = new Map<string, { nouns: Set<string>, formulas: Set<string>, predicates: Set<string> }>()
	const visit = (key: string): { nouns: Set<string>, formulas: Set<string>, predicates: Set<string> } => {
		const known = closure.get(key)
		if (known)
			return known
		const result = { nouns: new Set<string>(), formulas: new Set<string>(), predicates: new Set<string>() }
		closure.set(key, result)
		const direct = context.direct.get(key)!
		direct.nouns.forEach(name => result.nouns.add(name))
		for (const name of direct.formulas) {
			result.formulas.add(name)
			const inner = visit(`formula:${name}`)
			inner.nouns.forEach(item => result.nouns.add(item))
			inner.formulas.forEach(item => result.formulas.add(item))
			inner.predicates.forEach(item => result.predicates.add(item))
		}
		for (const name of direct.predicates) {
			result.predicates.add(name)
			const inner = visit(`predicate:${name}`)
			inner.nouns.forEach(item => result.nouns.add(item))
			inner.formulas.forEach(item => result.formulas.add(item))
			inner.predicates.forEach(item => result.predicates.add(item))
		}
		return result
	}
	const entry = (key: string): ExpressionDependencyEntry => {
		const direct = context.direct.get(key)!
		const all = visit(key)
		return Object.freeze({ nouns: sorted(direct.nouns), formulas: sorted(direct.formulas), predicates: sorted(direct.predicates), transitiveNouns: sorted(all.nouns), transitiveFormulas: sorted(all.formulas), transitivePredicates: sorted(all.predicates) })
	}
	const formulas: Record<string, ExpressionDependencyEntry> = Object.create(null)
	const predicates: Record<string, ExpressionDependencyEntry> = Object.create(null)
	const dependents = new Map<string, Set<string>>()
	for (const name of Object.keys(context.definition.nouns))
		dependents.set(name, new Set())
	for (const key of [...context.direct.keys()].sort()) {
		const [kind, name] = key.split(':') as ['formula' | 'predicate', string]
		const value = entry(key)
		;(kind === 'formula' ? formulas : predicates)[name] = value
		dependents.set(name, dependents.get(name) ?? new Set())
		for (const target of [...value.transitiveNouns, ...value.transitiveFormulas, ...value.transitivePredicates]) {
			const set = dependents.get(target) ?? new Set<string>()
			set.add(key)
			dependents.set(target, set)
		}
	}
	const reverse: Record<string, readonly string[]> = Object.create(null)
	for (const [name, set] of [...dependents].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
		reverse[name] = sorted(set)
	return Object.freeze({ formulas: Object.freeze(formulas), predicates: Object.freeze(predicates), dependents: Object.freeze(reverse) })
}

/**
 * 公式和 Predicate 之間的引用圖，依「被引用的先」排序（Kahn）。之後照這個順序推型別和求值，遞迴只會進到同一個運算式裡，
 * 不會沿著引用鏈越疊越深；引用鏈再長，也只受節點總數的上限限制。走訪用明確的堆疊，不用遞迴。
 * 回傳的 `blocked` 是排不進順序的節點（在循環上，或依賴循環），`cyclic` 是其中真的在循環上的。
 */
function referenceOrder(definition: ExpressionDefinition): { order: readonly string[], blocked: readonly string[], cyclic: ReadonlySet<string> } {
	const nodes = [
		...Object.keys(definition.formulas ?? {})
			.map(name => [`formula:${name}`, (definition.formulas![name] as unknown as Record<string, unknown> | null)?.expression] as const),
		...Object.keys(definition.predicates ?? {})
			.map(name => [`predicate:${name}`, (definition.predicates![name] as unknown as Record<string, unknown> | null)?.predicate] as const),
	]
	const known = new Set(nodes.map(([key]) => key))
	const edges = new Map<string, Set<string>>()
	for (const [key, root] of nodes) {
		const targets = new Set<string>()
		const stack: unknown[] = [root]
		while (stack.length) {
			const value = stack.pop()
			if (typeof value !== 'object' || value === null)
				continue
			if (Array.isArray(value)) {
				stack.push(...value)
				continue
			}
			const entry = value as Record<string, unknown>
			const keys = Object.keys(entry)
			if (keys.length === 1 && typeof entry.formula === 'string' && known.has(`formula:${entry.formula}`))
				targets.add(`formula:${entry.formula}`)
			else if (keys.length === 1 && typeof entry.predicate === 'string' && known.has(`predicate:${entry.predicate}`))
				targets.add(`predicate:${entry.predicate}`)
			else
				stack.push(...Object.values(entry))
		}
		edges.set(key, targets)
	}
	const waiting = new Map([...edges].map(([key, targets]) => [key, targets.size]))
	const dependents = new Map<string, string[]>()
	for (const [key, targets] of edges) {
		for (const target of targets)
			dependents.set(target, [...(dependents.get(target) ?? []), key])
	}
	const order: string[] = []
	const ready = [...waiting].filter(([, count]) => count === 0)
		.map(([key]) => key)
	while (ready.length) {
		const key = ready.shift()!
		order.push(key)
		for (const dependent of dependents.get(key) ?? []) {
			const count = waiting.get(dependent)! - 1
			waiting.set(dependent, count)
			if (count === 0)
				ready.push(dependent)
		}
	}
	const remaining = new Set([...waiting].filter(([, count]) => count > 0)
		.map(([key]) => key))
	const cyclic = new Set<string>()
	for (const start of remaining) {
		// 從 start 出發走得回 start，就是在循環上；只看還沒排進順序的節點。
		const seen = new Set<string>()
		const stack = [...edges.get(start)!]
		while (stack.length) {
			const key = stack.pop()!
			if (key === start) {
				cyclic.add(start)
				break
			}
			if (seen.has(key) || !remaining.has(key))
				continue
			seen.add(key)
			stack.push(...edges.get(key)!)
		}
	}
	return { order, blocked: [...remaining].sort(), cyclic }
}

function readLimits(options: Partial<ExpressionLimits> | undefined): Readonly<ExpressionLimits> {
	const limits = { ...DEFAULT_EXPRESSION_LIMITS, ...options }
	for (const key of Object.keys(DEFAULT_EXPRESSION_LIMITS) as (keyof ExpressionLimits)[]) {
		if (!Number.isSafeInteger(limits[key]) || limits[key] < 0)
			throw new RangeError(`Invalid expression limit: ${key}.`)
	}
	return Object.freeze(limits)
}

/**
 * 檢查名詞、公式和 Predicate 的形狀、引用、型別和單位，成功時回傳不可變的 handle。錯誤全部列出；超過上限時回傳
 * `DEFINITION_LIMIT`（incomplete），不代表定義有錯。
 */
export function defineExpression(input: unknown, options: { limits?: Partial<ExpressionLimits> } = {}): DefineExpressionResult {
	const limits = readLimits(options.limits)
	const issues: ExpressionDiagnostic[] = []
	let data: Json | undefined
	try {
		data = snapshot(input, [], issues, { remaining: limits.maxNodes * 8 })
	}
	catch (error) {
		if (error instanceof Limit)
			return { valid: false, diagnostics: [diagnostic('DEFINITION_LIMIT', [], 'The definition exceeds its size limit', 'incomplete')] }
		throw error
	}
	if (issues.length)
		return { valid: false, diagnostics: issues }
	if (!record(data) || !keys(data, ['nouns'], ['formulas', 'predicates']) || !record(data.nouns) || (data.formulas !== undefined && !record(data.formulas)) || (data.predicates !== undefined && !record(data.predicates)))
		return { valid: false, diagnostics: [diagnostic('SHAPE_INVALID', [], 'Expected { nouns, formulas?, predicates? }')] }
	const names = new Map<string, string>()
	for (const section of ['nouns', 'formulas', 'predicates'] as const) {
		for (const name of Object.keys((data[section] ?? {}) as Record<string, unknown>)) {
			if (!NAME.test(name))
				issues.push(diagnostic('NAME_INVALID', [section, name], 'Names are camelCase identifiers'))
			else if (names.has(name))
				issues.push(diagnostic('NAME_INVALID', [section, name], `${name} is already used in ${names.get(name)}; nouns, formulas and predicates share one namespace`))
			names.set(name, section)
		}
	}
	for (const [name, noun] of Object.entries(data.nouns)) {
		if (!record(noun) || !keys(noun, ['type'], ['description']) || (noun.description !== undefined && typeof noun.description !== 'string'))
			issues.push(diagnostic('SHAPE_INVALID', ['nouns', name], 'Expected { type, description? }'))
		else
			valueType(noun.type, ['nouns', name, 'type'], issues)
	}
	if (issues.length)
		return { valid: false, diagnostics: issues }
	const definition = data as unknown as ExpressionDefinition
	const context: Context = { definition, issues, limits, nodes: 0, formulaTypes: new Map(), predicatesChecked: new Map(), direct: new Map(), sumTypes: new WeakMap() }
	const { order, blocked, cyclic } = referenceOrder(definition)
	// 排不進順序的節點不推型別（否則又會沿著引用遞迴）；在循環上的報 REFERENCE_CYCLE，只是依賴循環的不另外報。
	for (const key of blocked) {
		const [kind, name] = key.split(':') as ['formula' | 'predicate', string]
		if (cyclic.has(key))
			issues.push(diagnostic('REFERENCE_CYCLE', [kind === 'formula' ? 'formulas' : 'predicates', name], `${name} is part of a reference cycle`))
		if (kind === 'formula')
			context.formulaTypes.set(name, null)
		else
			context.predicatesChecked.set(name, false)
	}
	try {
		for (const key of order) {
			const [kind, name] = key.split(':') as ['formula' | 'predicate', string]
			if (kind === 'formula')
				formulaType(name, context)
			else
				namedPredicate(name, context)
		}
	}
	catch (error) {
		if (error instanceof Limit)
			return { valid: false, diagnostics: [diagnostic('DEFINITION_LIMIT', [], 'The definition exceeds its node or depth limit', 'incomplete')] }
		throw error
	}
	if (issues.length)
		return { valid: false, diagnostics: issues }
	const formulaTypes = new Map<string, StaticType>()
	for (const [name, type] of context.formulaTypes)
		formulaTypes.set(name, type!)
	const handle = Object.freeze({ definition: data }) as unknown as ValidatedExpressionDefinition
	handles.set(handle, Object.freeze({ definition: data as unknown as DeepReadonly<ExpressionDefinition>, limits, formulaTypes, dependencies: dependencies(context), sumTypes: context.sumTypes, order }))
	return { valid: true, data: handle, diagnostics: [] }
}

/** 名詞、公式和 Predicate 的依賴圖（定義時就算好）。 */
export function getExpressionDependencies(handle: ValidatedExpressionDefinition): ExpressionDependencies | undefined {
	return getCompiled(handle)?.dependencies
}

export type { ExpressionLiteral, ExpressionNode, ExpressionPredicate }
