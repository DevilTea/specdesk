import type { Interval } from '../core/lattice'
import type { SourcePath } from '../core/types'
import type { Exact } from './arithmetic'
import type { CompiledExpression, ValidatedExpressionDefinition } from './definition'
import type { ExpressionComparisonRecord, ExpressionDiagnostic, ExpressionEvaluationRequest, ExpressionEvaluationResult, ExpressionItemResult, ExpressionNode, ExpressionOutputValue, ExpressionPredicate, ExpressionScalarType } from './types'
import { intervalContains } from '../core/lattice'
import { add, compare, divide, DivisionByZero, exact, format, multiply, rescale, subtract, writtenScale } from './arithmetic'
import { diagnostic, getCompiled } from './definition'
import { INTEGER, NUMBER } from './shape'

type Value
	= | { kind: 'number', value: Exact }
		| { kind: 'boolean', value: boolean }
		| { kind: 'enum', value: string }
/** sum 裡的一筆明細：欄位的值和它在 list 裡的索引。 */
interface Item { readonly values: Readonly<Record<string, Value>>, readonly index: number }
type Inputs = ReadonlyMap<string, Value | readonly Item[]>

class Failure extends Error {
	constructor(readonly diagnostic: ExpressionDiagnostic) {
		super(diagnostic.message)
	}
}

/** 型別宣告的範圍寫成閉區間；沒有寫的一端是無界。 */
function rangeOf(type: { readonly min?: string, readonly max?: string }): Interval {
	return {
		...(type.min === undefined ? {} : { lower: { value: type.min, inclusive: true } }),
		...(type.max === undefined ? {} : { upper: { value: type.max, inclusive: true } }),
	}
}

/** 精確值寫成十進位字串，去掉結尾的零（比較兩邊的值用）。 */
function plain(value: Exact): string {
	const text = format(value, value.scale)
	return text.includes('.') ? text.replace(/\.?0+$/, '') : text
}

function scalarInput(raw: unknown, type: ExpressionScalarType, path: SourcePath, maxDigits: number): Value | ExpressionDiagnostic {
	switch (type.type) {
		case 'boolean':
			return typeof raw === 'boolean' ? { kind: 'boolean', value: raw } : diagnostic('INPUT_INVALID', path, 'Expected a boolean')
		case 'enum':
			return typeof raw === 'string' && type.values.includes(raw) ? { kind: 'enum', value: raw } : diagnostic('INPUT_INVALID', path, `Expected one of ${type.values.join(', ')}`)
		default: {
			const integer = type.type === 'integer'
			if (typeof raw !== 'string' || !(integer ? INTEGER : NUMBER).test(raw))
				return diagnostic('INPUT_INVALID', path, 'Expected a decimal string')
			if (raw.replace(/[-.]/g, '').length > maxDigits)
				return diagnostic('EVALUATION_LIMIT', path, `A value has more than ${maxDigits} digits`, 'incomplete')
			const scale = type.type === 'integer' ? 0 : type.scale
			if (writtenScale(raw) > scale)
				return diagnostic('INPUT_INVALID', path, `Expected at most ${scale} fraction digits`)
			if (!intervalContains(rangeOf(type), raw))
				return diagnostic('INPUT_OUT_OF_RANGE', path, `Expected a value from ${type.min ?? '-∞'} to ${type.max ?? '∞'}`)
			return { kind: 'number', value: exact(raw, integer) }
		}
	}
}

function readInputs(compiled: CompiledExpression, raw: unknown, needed: ReadonlySet<string>): Inputs | readonly ExpressionDiagnostic[] {
	const issues: ExpressionDiagnostic[] = []
	const inputs = new Map<string, Value | readonly Item[]>()
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
		return [diagnostic('INPUT_INVALID', [], 'Expected an object of noun values')]
	const record = raw as Readonly<Record<string, unknown>>
	for (const key of Object.keys(record)) {
		if (!Object.hasOwn(compiled.definition.nouns, key))
			issues.push(diagnostic('INPUT_UNEXPECTED', [key], `Unknown noun ${JSON.stringify(key)}`))
	}
	for (const [name, noun] of Object.entries(compiled.definition.nouns)) {
		if (!Object.hasOwn(record, name)) {
			if (needed.has(name))
				issues.push(diagnostic('INPUT_MISSING', [name], `Missing value for ${name}`))
			continue
		}
		const value = record[name]
		if (noun.type.type !== 'list') {
			const read = scalarInput(value, noun.type as ExpressionScalarType, [name], compiled.limits.maxDigits)
			if ('code' in read)
				issues.push(read)
			else
				inputs.set(name, read)
			continue
		}
		const listType = noun.type
		if (!Array.isArray(value)) {
			issues.push(diagnostic('INPUT_INVALID', [name], 'Expected a list'))
			continue
		}
		const limit = Math.min(listType.maxItems ?? Number.POSITIVE_INFINITY, compiled.limits.maxListItems)
		if (value.length > limit) {
			issues.push(diagnostic(value.length > compiled.limits.maxListItems ? 'EVALUATION_LIMIT' : 'INPUT_OUT_OF_RANGE', [name], `Expected at most ${limit} items`, value.length > compiled.limits.maxListItems ? 'incomplete' : 'error'))
			continue
		}
		const items: Item[] = []
		for (const [index, entry] of value.entries()) {
			if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
				issues.push(diagnostic('INPUT_INVALID', [name, index], 'Expected an object'))
				continue
			}
			const fields: Record<string, Value> = {}
			for (const key of Object.keys(entry)) {
				if (!Object.hasOwn(listType.fields, key))
					issues.push(diagnostic('INPUT_UNEXPECTED', [name, index, key], `Unknown field ${JSON.stringify(key)}`))
			}
			for (const [field, type] of Object.entries(listType.fields)) {
				if (!Object.hasOwn(entry, field)) {
					issues.push(diagnostic('INPUT_MISSING', [name, index, field], `Missing field ${field}`))
					continue
				}
				const read = scalarInput((entry as Record<string, unknown>)[field], type as ExpressionScalarType, [name, index, field], compiled.limits.maxDigits)
				if ('code' in read)
					issues.push(read)
				else
					fields[field] = read
			}
			items.push({ values: fields, index })
		}
		inputs.set(name, items)
	}
	return issues.length ? issues : inputs
}

interface Evaluator {
	readonly compiled: CompiledExpression
	readonly inputs: Inputs
	readonly formulas: Map<string, Value | Failure>
	readonly predicates: Map<string, boolean | Failure>
	/** 有要求時記下算到的每個比較。 */
	readonly comparisons?: ExpressionComparisonRecord[]
	work: number
}

function tick(state: Evaluator, path: SourcePath, cost = 1): void {
	state.work += cost
	if (state.work > state.compiled.limits.maxWork)
		throw new Failure(diagnostic('EVALUATION_LIMIT', path, 'Evaluation exceeded its work limit', 'incomplete'))
}

/** 數值運算的結果：位數超過上限就停，否則依位數扣 work（每 32 位數字算 1）。 */
function bounded(value: Exact, path: SourcePath, state: Evaluator): Exact {
	const digits = (value.n < 0n ? -value.n : value.n).toString().length
	if (digits > state.compiled.limits.maxDigits)
		throw new Failure(diagnostic('EVALUATION_LIMIT', path, `A value has more than ${state.compiled.limits.maxDigits} digits`, 'incomplete'))
	tick(state, path, Math.ceil(digits / 32))
	return value
}

function number(value: Value): Extract<Value, { kind: 'number' }> {
	// 型別檢查已經保證運算元是數值；這裡只是收窄型別。
	return value as Extract<Value, { kind: 'number' }>
}

function evaluateNode(node: ExpressionNode, path: SourcePath, state: Evaluator, item?: Item): Value {
	tick(state, path)
	if ('literal' in node) {
		const literal = node.literal
		switch (literal.type) {
			case 'boolean':
				return { kind: 'boolean', value: literal.value }
			case 'enum':
				return { kind: 'enum', value: literal.value }
			default:
				return { kind: 'number', value: exact(literal.value, literal.type === 'integer') }
		}
	}
	if ('noun' in node)
		return state.inputs.get(node.noun) as Value
	if ('formula' in node)
		return formulaValue(node.formula, state)
	if ('field' in node)
		return item!.values[node.field]!
	switch (node.op) {
		case 'add':
		case 'sub': {
			const a = number(evaluateNode(node.args[0], [...path, 'args', 0], state, item))
			const b = number(evaluateNode(node.args[1], [...path, 'args', 1], state, item))
			return { kind: 'number', value: bounded(node.op === 'add' ? add(a.value, b.value) : subtract(a.value, b.value), path, state) }
		}
		case 'mul':
		case 'div': {
			const a = number(evaluateNode(node.args[0], [...path, 'args', 0], state, item))
			const b = number(evaluateNode(node.args[1], [...path, 'args', 1], state, item))
			if (node.op === 'mul') {
				const product = bounded(multiply(a.value, b.value), path, state)
				return { kind: 'number', value: node.scale === undefined ? product : rescale(product, node.scale, node.rounding!) }
			}
			try {
				return { kind: 'number', value: bounded(divide(a.value, b.value, node.scale!, node.rounding!), path, state) }
			}
			catch (error) {
				if (error instanceof DivisionByZero)
					throw new Failure(diagnostic('DIVISION_BY_ZERO', path, 'Division by zero'))
				throw error
			}
		}
		case 'round': {
			const a = number(evaluateNode(node.arg, [...path, 'arg'], state, item))
			return { kind: 'number', value: bounded(rescale(a.value, node.scale, node.rounding), path, state) }
		}
		case 'min':
		case 'max': {
			let best: Extract<Value, { kind: 'number' }> | undefined
			for (const [index, arg] of node.args.entries()) {
				const value = number(evaluateNode(arg, [...path, 'args', index], state, item))
				const order = best ? compare(value.value, best.value) : 0
				if (!best || (node.op === 'min' ? order < 0 : order > 0))
					best = value
			}
			return best!
		}
		case 'if':
			return evaluatePredicate(node.condition, [...path, 'condition'], state, item)
				? evaluateNode(node.then, [...path, 'then'], state, item)
				: evaluateNode(node.else, [...path, 'else'], state, item)
		case 'sum': {
			const items = state.inputs.get(node.list) as readonly Item[]
			let total: Extract<Value, { kind: 'number' }> | undefined
			for (const entry of items) {
				if (node.where && !evaluatePredicate(node.where, [...path, 'where'], state, entry))
					continue
				const value = number(evaluateNode(node.of, [...path, 'of'], state, entry))
				total = total ? { ...total, value: bounded(add(total.value, value.value), path, state) } : value
			}
			// 空的總和是 0。
			return total ?? { kind: 'number', value: { n: 0n, scale: 0 } }
		}
	}
}

function equal(a: Value, b: Value): boolean {
	if (a.kind === 'number' && b.kind === 'number')
		return compare(a.value, b.value) === 0
	return a.value === b.value
}

function evaluatePredicate(predicate: ExpressionPredicate, path: SourcePath, state: Evaluator, item?: Item): boolean {
	tick(state, path)
	if ('predicate' in predicate)
		return predicateValue(predicate.predicate, state)
	switch (predicate.op) {
		case 'all':
			return predicate.args.every((arg, index) => evaluatePredicate(arg, [...path, 'args', index], state, item))
		case 'any':
			return predicate.args.some((arg, index) => evaluatePredicate(arg, [...path, 'args', index], state, item))
		case 'not':
			return !evaluatePredicate(predicate.args[0], [...path, 'args', 0], state, item)
		case 'in': {
			const left = evaluateNode(predicate.args[0], [...path, 'args', 0], state, item)
			return predicate.args[1].some((option, index) => equal(left, evaluateNode(option, [...path, 'args', 1, index], state, item)))
		}
		default: {
			const a = evaluateNode(predicate.args[0], [...path, 'args', 0], state, item)
			const b = evaluateNode(predicate.args[1], [...path, 'args', 1], state, item)
			const result = comparison(predicate.op, a, b)
			state.comparisons?.push({ path, operator: predicate.op, left: shown(a), right: shown(b), result, ...(item ? { item: item.index } : {}) })
			return result
		}
	}
}

function comparison(operator: ExpressionComparisonRecord['operator'], a: Value, b: Value): boolean {
	if (operator === 'eq')
		return equal(a, b)
	if (operator === 'neq')
		return !equal(a, b)
	const order = compare(number(a).value, number(b).value)
	return operator === 'gt' ? order > 0 : operator === 'gte' ? order >= 0 : operator === 'lt' ? order < 0 : order <= 0
}

function shown(value: Value): string | boolean {
	return value.kind === 'number' ? plain(value.value) : value.value
}

function formulaValue(name: string, state: Evaluator): Value {
	const known = state.formulas.get(name)
	if (known instanceof Failure)
		throw known
	if (known)
		return known
	const formula = state.compiled.definition.formulas![name]!
	try {
		const value = evaluateNode(formula.expression, ['formulas', name, 'expression'], state)
		const type = formula.type
		if (value.kind === 'number' && type.type !== 'boolean' && type.type !== 'enum' && !intervalContains(rangeOf(type), plain(value.value)))
			throw new Failure(diagnostic('RESULT_OUT_OF_RANGE', ['formulas', name], `${name} is outside ${type.min ?? '-∞'}..${type.max ?? '∞'}`))
		state.formulas.set(name, value)
		return value
	}
	catch (error) {
		if (error instanceof Failure)
			state.formulas.set(name, error)
		throw error
	}
}

function predicateValue(name: string, state: Evaluator): boolean {
	const known = state.predicates.get(name)
	if (known instanceof Failure)
		throw known
	if (known !== undefined)
		return known
	try {
		const value = evaluatePredicate(state.compiled.definition.predicates![name]!.predicate, ['predicates', name, 'predicate'], state)
		state.predicates.set(name, value)
		return value
	}
	catch (error) {
		if (error instanceof Failure)
			state.predicates.set(name, error)
		throw error
	}
}

function output(value: Value, type: ExpressionScalarType): ExpressionOutputValue {
	switch (type.type) {
		case 'boolean':
			return { type: 'boolean', value: value.value as boolean }
		case 'enum':
			return { type: 'enum', value: value.value as string }
		case 'integer':
			return { type: 'integer', value: format((value as Extract<Value, { kind: 'number' }>).value, 0) }
		case 'decimal':
			return { type: 'decimal', value: format((value as Extract<Value, { kind: 'number' }>).value, type.scale) }
		case 'money':
			return { type: 'money', currency: type.currency, value: format((value as Extract<Value, { kind: 'number' }>).value, type.scale) }
	}
}

function item<T>(run: () => T): ExpressionItemResult<T> {
	try {
		return { status: 'value', value: run() }
	}
	catch (error) {
		if (error instanceof Failure)
			return { status: 'failed', diagnostic: error.diagnostic }
		throw error
	}
}

/**
 * 對一組名詞的值求公式和 Predicate。精確十進位，不經過 JS number。輸入錯誤時整體失敗；個別公式求不出值（除以 0、超出
 * 宣告的範圍、超過 work 上限）時，那一項是 `failed`，其他照算。沒有指定 `request` 時算全部。
 */
export function evaluateExpression(handle: ValidatedExpressionDefinition, inputs: unknown, request: ExpressionEvaluationRequest = {}): ExpressionEvaluationResult {
	const compiled = getCompiled(handle)
	if (!compiled)
		return { success: false, diagnostics: [diagnostic('DEFINITION_NOT_VALIDATED', [], 'Evaluation requires a validated definition')] }
	const formulas = request.formulas ?? Object.keys(compiled.definition.formulas ?? {})
	const predicates = request.predicates ?? Object.keys(compiled.definition.predicates ?? {})
	const unknown = [
		...formulas.filter(name => typeof name !== 'string' || !Object.hasOwn(compiled.definition.formulas ?? {}, name))
			.map(name => diagnostic('QUERY_INVALID', ['formulas', String(name)], `Unknown formula ${JSON.stringify(name)}`)),
		...predicates.filter(name => typeof name !== 'string' || !Object.hasOwn(compiled.definition.predicates ?? {}, name))
			.map(name => diagnostic('QUERY_INVALID', ['predicates', String(name)], `Unknown predicate ${JSON.stringify(name)}`)),
	]
	if (unknown.length)
		return { success: false, diagnostics: unknown }
	const needed = new Set<string>()
	for (const name of formulas)
		compiled.dependencies.formulas[name]!.transitiveNouns.forEach(noun => needed.add(noun))
	for (const name of predicates)
		compiled.dependencies.predicates[name]!.transitiveNouns.forEach(noun => needed.add(noun))
	const read = readInputs(compiled, inputs, needed)
	if (!(read instanceof Map))
		return { success: false, diagnostics: read as readonly ExpressionDiagnostic[] }
	const comparisons: ExpressionComparisonRecord[] = []
	const state: Evaluator = { compiled, inputs: read, formulas: new Map(), predicates: new Map(), work: 0, ...(request.comparisons ? { comparisons } : {}) }
	// 先照「被引用的先」的順序算好要用到的公式和 Predicate，之後的引用都是快取，遞迴不會沿著引用鏈變深。
	const pending = new Set<string>()
	for (const name of formulas) {
		pending.add(`formula:${name}`)
		compiled.dependencies.formulas[name]!.transitiveFormulas.forEach(dep => pending.add(`formula:${dep}`))
		compiled.dependencies.formulas[name]!.transitivePredicates.forEach(dep => pending.add(`predicate:${dep}`))
	}
	for (const name of predicates) {
		pending.add(`predicate:${name}`)
		compiled.dependencies.predicates[name]!.transitiveFormulas.forEach(dep => pending.add(`formula:${dep}`))
		compiled.dependencies.predicates[name]!.transitivePredicates.forEach(dep => pending.add(`predicate:${dep}`))
	}
	for (const key of compiled.order) {
		if (!pending.has(key))
			continue
		const [kind, name] = key.split(':') as ['formula' | 'predicate', string]
		item(() => kind === 'formula' ? formulaValue(name, state) : predicateValue(name, state))
	}
	const formulaResults: Record<string, ExpressionItemResult<ExpressionOutputValue>> = Object.create(null)
	for (const name of formulas)
		formulaResults[name] = item(() => output(formulaValue(name, state), compiled.definition.formulas![name]!.type as ExpressionScalarType))
	const predicateResults: Record<string, ExpressionItemResult<boolean>> = Object.create(null)
	for (const name of predicates)
		predicateResults[name] = item(() => predicateValue(name, state))
	return { success: true, formulas: formulaResults, predicates: predicateResults, ...(request.comparisons ? { comparisons } : {}) }
}

/**
 * 證明：bedrock/expression 沒有接 solver，一律回報檢查沒有完成（D306 的第 4 層只限 solver 處理得了的片段，處理不了時回報
 * 未完成、不放寬）。能證明的部分交給 decision。
 */
export function proveExpression(handle: ValidatedExpressionDefinition, predicate: string): { status: 'incomplete', diagnostics: readonly ExpressionDiagnostic[] } {
	const compiled = getCompiled(handle)
	if (!compiled)
		return { status: 'incomplete', diagnostics: [diagnostic('DEFINITION_NOT_VALIDATED', [], 'Proof requires a validated definition')] }
	if (typeof predicate !== 'string' || !Object.hasOwn(compiled.definition.predicates ?? {}, predicate))
		return { status: 'incomplete', diagnostics: [diagnostic('QUERY_INVALID', ['predicates', String(predicate)], `Unknown predicate ${JSON.stringify(predicate)}`)] }
	return { status: 'incomplete', diagnostics: [diagnostic('PROOF_UNSUPPORTED', ['predicates', predicate], 'bedrock/expression has no solver; the property was not proven', 'incomplete')] }
}
