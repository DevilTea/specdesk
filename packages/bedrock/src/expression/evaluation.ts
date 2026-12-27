import type { Interval } from '../core/lattice'
import type { SourcePath } from '../core/types'
import type { Exact } from './arithmetic'
import type { CompiledExpression, ValidatedExpressionDefinition } from './definition'
import type { IntegrityIssue, ListFormula, ListPart, Reach } from './lists'
import type { StepBudget } from './pattern'
import type { NumericExpressionType } from './time'
import type { ExpressionAbsentSource, ExpressionBranchRecord, ExpressionCollect, ExpressionComparisonRecord, ExpressionDefinitionRef, ExpressionDiagnostic, ExpressionEvaluationRequest, ExpressionEvaluationResult, ExpressionFollowUpClaim, ExpressionFollowUpEvaluation, ExpressionInputs, ExpressionInputScalar, ExpressionInputValue, ExpressionItemResult, ExpressionListMap, ExpressionListSource, ExpressionNode, ExpressionOptional, ExpressionOutputValue, ExpressionPairing, ExpressionPredicate, ExpressionPropertyEvaluation, ExpressionPropertyEvaluationRequest, ExpressionReadRecord, ExpressionReadTarget, ExpressionScalarType, ExpressionValueType, ExpressionWithinItem } from './types'
import { intervalContains, onLattice } from '../core/lattice'
import { add, compare, divide, DivisionByZero, exact, format, multiply, rescale, subtract } from './arithmetic'
import { diagnostic, getCompiled } from './definition'
import { cellType, entering, fieldScalar, groupedByOwner, headOf, integrityIssues, integrityMessage, linkedNouns, listFormulaOf, listType, OWNER, placedLast, readFrom, SINGLE } from './lists'
import { LIST } from './lowering'
import { ITEM } from './open-sets'
import { matchPattern, patternOf, spend } from './pattern'
import { listName, notLowered, onlyIfOf } from './records'
import { digitCount, isLine, NUMBER } from './shape'
import { compareText, foldText, textLength } from './text'
import { formatDuration, formatInstant, isNumericType, latticeOf, numericBound, numericLiteral, secondsOf, shownNumber, timeOf } from './time'
import { workProbe } from './work-probe'

type Value
	= | { kind: 'number', value: Exact }
		| { kind: 'boolean', value: boolean }
		| { kind: 'enum', value: string }
		| { kind: 'text', value: string }
		/** enum 值的集合（D466）。 */
		| { kind: 'set', value: ReadonlySet<string> }
		/** 沒有值（D498 (1)）；`from` 是沒有給的名詞或欄位，或一筆符合的都沒有的清單。 */
		| { kind: 'absent', from?: ExpressionAbsentSource }
type Given = Exclude<Value, { kind: 'absent' }>
type Absent = Extract<Value, { kind: 'absent' }>
/** 求不出值的訊息，編譯過的求值器（compiled.ts）也用這一份。 */
export const tiedText = {
	first: (list: string): string => `More than one item of ${list} comes first and they give different results; add to orderBy until only one of them comes first`,
	cut: (list: string): string => `limit keeps only some of the items of ${list} that tie, and they give different results; add to orderBy until none of them tie`,
	order: (list: string, formula: string): string => `Items of ${list} tie and give different results, so ${formula} has no single order; add to orderBy until none of them tie`,
}
export function negativeLimitText(limit: string): string {
	return `limit is ${limit}; it is how many items to keep, so it cannot be negative`
}
export function tooManyText(name: string, count: number, most: number): string {
	return `${name} has ${count} items; its type allows at most ${most}`
}
export function repeatedText(name: string, identity: string, key: string): string {
	return `The identity ${identity} ${key} is in ${name} more than once; identities are unique in a list`
}
/** 第二組輸入的一個值放不進名詞或欄位的型別。 */
export const FOLLOW_UP_OUTSIDE = 'The follow-up value is outside the range of its type'
/** 逐筆求值時的一筆：欄位的值、它在 list 裡的索引和 list 名詞（或清單公式）的名稱。清單接成一份時 `own` 是它在自己的那一份裡是第幾筆。 */
interface Item { readonly values: Readonly<Record<string, Value>>, readonly index: number, readonly list: string, readonly own?: number }
/** 接成一份的清單照外面那一層的第幾筆分開；同一份值只分一次。 */
const owned = new WeakMap<readonly Item[], ReadonlyMap<number, readonly Item[]>>()
function itemsWithin(items: readonly Item[], owner: number): readonly Item[] {
	const groups = owned.get(items) ?? new Map([...groupedByOwner(items, ({ values }) => Number(plain((values[OWNER] as Extract<Value, { kind: 'number' }>).value)))]
		.map(([index, own]) => [index, own.map((item, position): Item => ({ ...item, own: position }))]))
	owned.set(items, groups)
	return groups.get(owner) ?? []
}
/** 剛好一筆的清單（open-sets.ts）的那一筆，沒有人讀它的欄位。 */
const SINGLE_ITEMS: readonly Item[] = Object.freeze([{ values: {}, index: 0, list: SINGLE }])
/** `operator` 讀的清單。 */
function itemsOf(operator: { readonly list: ExpressionListSource, readonly within?: ExpressionWithinItem } & ExpressionPairing, state: Evaluator, outer: Reach<Item> | undefined): readonly Item[] {
	const name = listName(operator.list)
	if (name === SINGLE)
		return SINGLE_ITEMS
	const from = runOf(operator, state)
	const formula = listFormulaOf(state.compiled.definition, name)
	noteRead(from, formula ? 'formula' : 'noun', name)
	const all = formula ? formulaItems(name, formula, from) : from.inputs.get(name) as readonly Item[]
	const items = operator.within ? itemsWithin(all, readFrom(operator.within, outer).index) : all
	return operator.at === undefined
		? items
		: items.slice(placeOf(readFrom({ of: operator.at }, outer)))
				.slice(0, 1)
}
/** 一筆在它自己的那一份裡是第幾筆，從 0 起算。 */
function placeOf(item: Item): number {
	return item.own ?? item.index
}
/** {@link itemsOf} 的每一筆，各自接在外面的那幾筆裡面。 */
function readings(operator: { readonly list: ExpressionListSource, readonly as?: string, readonly within?: ExpressionWithinItem } & ExpressionPairing, state: Evaluator, outer: Reach<Item> | undefined): readonly Reach<Item>[] {
	return itemsOf(operator, state, outer)
		.map(item => entering(item, operator, outer))
}
type Inputs = ReadonlyMap<string, Value | readonly Item[]>

/** 比較識別值用的字串：相等的值得到相同的字串（數值去掉結尾的零）。 */
function valueKey(value: Given): string {
	return value.kind === 'number' ? plain(value.value) : String(value.value)
}

/** 每個 list 的值依識別值找那一筆（沿 ref 讀時用）；同一份值只建一次。 */
const indexes = new WeakMap<readonly Item[], ReadonlyMap<string, Item>>()
function itemWith(items: readonly Item[], identity: string, key: string): Item | undefined {
	let index = indexes.get(items)
	if (!index) {
		index = new Map(items.map(item => [valueKey(item.values[identity] as Given), item]))
		indexes.set(items, index)
	}
	return index.get(key)
}

const NO_VALUE: Value = Object.freeze({ kind: 'absent' })

class Failure extends Error {
	constructor(readonly diagnostic: ExpressionDiagnostic) {
		super(diagnostic.message)
	}
}

/** 型別宣告的範圍寫成閉區間（時間是秒數，instant 沒寫的一端是能寫的最早、最晚的時間）；沒有寫的一端是無界。 */
function rangeOf(type: NumericExpressionType): Interval {
	const min = numericBound(type, 'min')
	const max = numericBound(type, 'max')
	return {
		...(min === undefined ? {} : { lower: { value: min, inclusive: true } }),
		...(max === undefined ? {} : { upper: { value: max, inclusive: true } }),
	}
}

/** 精確值寫成十進位字串，去掉結尾的零（比較兩邊的值用）。 */
function plain(value: Exact): string {
	const text = format(value, value.scale)
	return text.includes('.') ? text.replace(/\.?0+$/, '') : text
}

/** 比對樣式走幾步算 1 個 work（{@link ExpressionLimits} 的 `maxWork`）；運算一次處理很多個字元或數字時都照這個比例扣。 */
export const STEPS_PER_WORK = 32

/** 讀一個純量的輸入；不合型別時是診斷。編譯過的求值器（compiled.ts）第一次遇到一個值時也用這一份。 */
export function scalarInput(raw: unknown, type: ExpressionScalarType, path: SourcePath, maxDigits: number, budget: StepBudget): Value | ExpressionDiagnostic {
	switch (type.type) {
		case 'boolean':
			return typeof raw === 'boolean' ? { kind: 'boolean', value: raw } : diagnostic('INPUT_INVALID', path, 'Expected a boolean')
		case 'enum':
			return typeof raw === 'string' && type.values.includes(raw) ? { kind: 'enum', value: raw } : diagnostic('INPUT_INVALID', path, `Expected one of ${type.values.join(', ')}`)
		case 'text':
			if (!isLine(raw))
				return diagnostic('INPUT_INVALID', path, 'Expected one line of text')
			if (type.maxLength !== undefined && textLength(raw) > type.maxLength)
				return diagnostic('INPUT_OUT_OF_RANGE', path, `Expected at most ${type.maxLength} characters`)
			if (type.pattern !== undefined) {
				const result = spend(budget, () => matchPattern(patternOf(type.pattern!), raw))
				if (!result)
					return diagnostic('EVALUATION_LIMIT', path, 'Matching the patterns of the inputs exceeded the work limit', 'incomplete')
				if (!result.matched)
					return diagnostic('INPUT_OUT_OF_RANGE', path, `Expected text that matches ${type.pattern}`)
			}
			return { kind: 'text', value: raw }
		case 'set':
			if (!Array.isArray(raw) || !raw.every(item => typeof item === 'string' && type.values.includes(item)) || new Set(raw).size !== raw.length)
				return diagnostic('INPUT_INVALID', path, `Expected a list of distinct values from ${type.values.join(', ')}`)
			return { kind: 'set', value: new Set(raw as readonly string[]) }
		default: {
			// 依數學上的值判斷是否在格點上（D369）：scale 2 的 `"1.250"` 和 `"1.25"` 相同，integer 也接受 `"2.0"`。
			// duration、instant 寫 ISO 8601，換成秒數之後照數值檢查（D465）。
			const time = timeOf(type)
			const text = typeof raw !== 'string' ? undefined : time ? secondsOf(time, raw) : NUMBER.test(raw) ? raw : undefined
			if (text === undefined)
				return diagnostic('INPUT_INVALID', path, time === 'duration' ? 'Expected an ISO 8601 duration in days, hours, minutes and seconds, such as PT12H' : time === 'instant' ? 'Expected an ISO 8601 UTC time such as 2026-12-18T00:00:00Z' : 'Expected a decimal string')
			if (digitCount(text) > maxDigits)
				return diagnostic('EVALUATION_LIMIT', path, `A value has more than ${maxDigits} digits`, 'incomplete')
			const scale = latticeOf(type)
			if (!onLattice(text, scale))
				return diagnostic('INPUT_INVALID', path, time ? `Expected at most ${scale} fraction digits of a second` : `Expected at most ${scale} fraction digits`)
			if (!intervalContains(rangeOf(type), text))
				return diagnostic('INPUT_OUT_OF_RANGE', path, `Expected a value from ${type.min ?? '-∞'} to ${type.max ?? '∞'}`)
			return { kind: 'number', value: exact(text) }
		}
	}
}

function readInputs(compiled: CompiledExpression, raw: unknown, needed: ReadonlySet<string>, sourceOnly?: readonly string[]): Inputs | readonly ExpressionDiagnostic[] {
	const issues: ExpressionDiagnostic[] = []
	const inputs = new Map<string, Value | readonly Item[]>()
	// 讀輸入時比對樣式的步數和一次求值的 work 相同，輸入再多、再長也會停。
	const budget: StepBudget = { left: compiled.limits.maxWork * STEPS_PER_WORK }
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
			// `optional` 的名詞沒有值時寫 null（D498 (1)）。
			if (value === null && noun.type.optional) {
				inputs.set(name, { kind: 'absent', from: { noun: name } })
				continue
			}
			const read = scalarInput(value, noun.type as ExpressionScalarType, [name], compiled.limits.maxDigits, budget)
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
				if (!Object.hasOwn(entry, field) && type.optional) {
					fields[field] = { kind: 'absent', from: { list: name, field } }
					continue
				}
				if (!Object.hasOwn(entry, field)) {
					issues.push(diagnostic('INPUT_MISSING', [name, index, field], `Missing field ${field}`))
					continue
				}
				const read = scalarInput((entry as Record<string, unknown>)[field], fieldScalar(compiled.definition, type), [name, index, field], compiled.limits.maxDigits, budget)
				if ('code' in read)
					issues.push(read)
				else
					fields[field] = read
			}
			items.push({ values: fields, index, list: name })
		}
		inputs.set(name, items)
	}
	if (issues.length)
		return issues
	// 參照完整性（D467 (2)、D487 (1)）：識別值不重複；ref 只在給了對方的值時檢查。
	const problems = integrityProblems(compiled, inputs, [], sourceOnly)
	return problems.length ? problems : inputs
}

/**
 * 第二組輸入裡，`list` 的這一筆所在的裡面的清單是不是被 `followUp` 拿掉了：設的只有問有沒有給的代號（lowering.ts），內容還在，但是不算這組輸入的一部分。
 * `record` 名詞裡的清單看同名的代號；list 的每一筆裡面的清單接成一份，照每一筆記著的外面第幾筆（{@link OWNER}）找，外面那一筆自己也可能在被拿掉的清單裡。
 */
function removedFrom(definition: CompiledExpression['definition'], inputs: Inputs): (list: string, index: number) => boolean {
	const absent = (value: Value | readonly Item[] | undefined): boolean => value !== undefined && !Array.isArray(value) && (value as Value).kind === 'absent'
	const gone = [...inputs].filter(([name, value]) => name.endsWith(LIST) && absent(value))
		.map(([name]) => name.slice(0, -LIST.length))
	const itemAt = (list: string, index: number): Item | undefined => {
		const items = inputs.get(list)
		return Array.isArray(items) ? (items as readonly Item[])[index] : undefined
	}
	const removed = (list: string, index: number): boolean => {
		if (gone.some(name => list === name || list.startsWith(`${name}.`)))
			return true
		const inside = listType(definition, list)?.inside
		const item = inside && itemAt(list, index)
		if (!inside || !item)
			return false
		const owner = Number(plain((item.values[OWNER] as Extract<Value, { kind: 'number' }>).value))
		return absent(itemAt(inside.list, owner)?.values[inside.mark]) || removed(inside.list, owner)
	}
	return removed
}

/**
 * 一組輸入的參照完整性的問題，寫成 `INPUT_INVALID`；`base` 加在位置的前面，`skipped` 是不算的。`sourceOnly` 的名詞不看它們的 ref 指不指得到。
 */
function integrityProblems(compiled: CompiledExpression, inputs: Inputs, base: SourcePath, sourceOnly: readonly string[] = [], skipped?: (issue: IntegrityIssue) => boolean): readonly ExpressionDiagnostic[] {
	const lists = new Map<string, readonly Readonly<Record<string, Value>>[]>()
	for (const [name, value] of inputs) {
		if (Array.isArray(value))
			lists.set(name, (value as readonly Item[]).map(item => item.values))
	}
	return integrityIssues(compiled.definition, lists, value => value.kind === 'absent' ? undefined : valueKey(value))
		.filter(issue => !skipped?.(issue) && !(issue.kind === 'missing' && sourceOnly.includes(headOf(issue.list))))
		.map(issue => diagnostic('INPUT_INVALID', [...base, issue.list, issue.index, issue.field], integrityMessage(issue)))
}

/** 第二組輸入（`base` 是性質的 `followUp`）第一個不符合參照完整性的地方；被 `followUp` 拿掉的清單不看，`skipped` 是另外不看的。 */
export function followUpProblem(compiled: CompiledExpression, next: Inputs, base: SourcePath, sourceOnly?: readonly string[], skipped?: (issue: IntegrityIssue) => boolean): ExpressionDiagnostic | undefined {
	const removed = removedFrom(compiled.definition, next)
	return integrityProblems(compiled, next, base, sourceOnly, issue => removed(issue.list, issue.index) || skipped?.(issue) === true)[0]
}

type ReadOwner = ExpressionDefinitionRef | { readonly kind: 'noun' | 'property', readonly name: string }
interface OwnedRead { readonly from: ReadOwner, readonly to: ExpressionReadTarget }

interface Evaluator {
	readonly compiled: CompiledExpression
	readonly inputs: Inputs
	readonly formulas: Map<string, Value | Failure>
	/** 清單公式算好的每一筆。 */
	readonly lists: Map<string, readonly Item[] | Failure>
	readonly predicates: Map<string, boolean | Failure>
	/** 有要求時記下算到的每個比較。 */
	readonly comparisons?: ExpressionComparisonRecord[]
	/** 有要求時記下走到的每個 `if` 分支；key 是位置加分支，同一個分支只記一次。 */
	readonly branches?: Map<string, ExpressionBranchRecord>
	/** 有要求時記下每個公式、Predicate 的本體實際讀到的公式、Predicate 和名詞；key 是兩端，同一組只記一次。 */
	readonly reads?: Map<string, OwnedRead>
	/** 正在求本體的公式或 Predicate（記 `reads` 用）；`noun` 是正在算性質的 `followUp` 的這個名詞，`property` 是正在求這個性質的 `holds`。 */
	owner?: ReadOwner
	/** 性質的 `holds`：`run: "followUp"` 的引用讀這一份（第二組輸入）。 */
	readonly followUp?: Evaluator
	work: number
}

/** 引用讀哪一組輸入。型別檢查保證有 `run` 的地方一定有第二組輸入。 */
function runOf(node: { readonly run?: 'followUp' }, state: Evaluator): Evaluator {
	return node.run ? state.followUp! : state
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

/** 一定要有值的公式或欄位沒有值。 */
export function neededText(name: string): string {
	return `${name} has no value; say what it is then, with coalesce only if there is a stated default; declare in its type that it may have none (optional, onlyIf) only if that is what it means`
}
/** 直接拿沒有的值來算是求不出值（D498 (1)），不當成 0、不成立或空的。 */
export function absentDiagnostic(path: SourcePath, from: ExpressionAbsentSource | undefined, message = 'There is no value here; ask with isPresent first and say what happens then, or use coalesce if there is a stated default'): ExpressionDiagnostic {
	return { ...diagnostic('VALUE_ABSENT', path, message), ...(from ? { absent: from } : {}) }
}
function absent(path: SourcePath, value: Absent, message?: string): Failure {
	return new Failure(absentDiagnostic(path, value.from, message))
}

/** 運算元的值：拿來算、拿來比，所以一定要有值。 */
function operand(node: ExpressionNode, path: SourcePath, state: Evaluator, item?: Reach<Item>): Given {
	const value = evaluateNode(node, path, state, item)
	if (value.kind === 'absent')
		throw absent(path, value)
	return value
}

function evaluateNode(node: ExpressionNode, path: SourcePath, state: Evaluator, item?: Reach<Item>): Value {
	tick(state, path)
	if ('literal' in node) {
		const literal = node.literal
		switch (literal.type) {
			case 'boolean':
				return { kind: 'boolean', value: literal.value }
			case 'enum':
				return { kind: 'enum', value: literal.value }
			case 'text':
				return { kind: 'text', value: literal.value }
			case 'set':
				return { kind: 'set', value: new Set(literal.values) }
			default:
				return { kind: 'number', value: exact(numericLiteral(literal), literal.type === 'integer') }
		}
	}
	if ('absent' in node)
		return NO_VALUE
	if ('noun' in node) {
		noteRead(runOf(node, state), 'noun', node.noun)
		return runOf(node, state).inputs.get(node.noun) as Value
	}
	if ('formula' in node) {
		noteRead(runOf(node, state), 'formula', node.formula)
		return formulaValue(node.formula, runOf(node, state))
	}
	if ('field' in node)
		return followed(node, path, state, readFrom(node, item))
	if ('position' in node)
		return { kind: 'number', value: { n: BigInt(placeOf(readFrom({ of: node.position }, item)) + 1), scale: 0 } }
	if ('record' in node)
		return notLowered()
	switch (node.op) {
		case 'checked': {
			// 整份清單當成一個值時，運算式裡只有它的代號（lowering.ts），內容求完值才換上。
			if (node.reads !== undefined)
				noteRead(state, 'noun', node.reads)
			// 一筆 `record` 的每個欄位，和清單的每一筆同一條規則。
			eachItem([...(node.evaluated ?? []).entries()], ([index, value]) => evaluateNode(value, [...path, 'evaluated', index], state, item))
			node.needs?.forEach((value, index) => operand(value, [...path, 'needs', index], state, item))
			const value = evaluateNode(node.arg, [...path, 'arg'], state, item)
			if (node.required && value.kind === 'absent')
				throw absent(path, value, neededText(node.required))
			return value
		}
		case 'add':
		case 'sub': {
			const a = number(operand(node.args[0], [...path, 'args', 0], state, item))
			const b = number(operand(node.args[1], [...path, 'args', 1], state, item))
			return { kind: 'number', value: bounded(node.op === 'add' ? add(a.value, b.value) : subtract(a.value, b.value), path, state) }
		}
		case 'mul':
		case 'div': {
			const a = number(operand(node.args[0], [...path, 'args', 0], state, item))
			const b = number(operand(node.args[1], [...path, 'args', 1], state, item))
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
			const a = number(operand(node.arg, [...path, 'arg'], state, item))
			return { kind: 'number', value: bounded(rescale(a.value, node.scale, node.rounding), path, state) }
		}
		case 'min':
		case 'max': {
			let best: Extract<Value, { kind: 'number' }> | undefined
			for (const [index, arg] of node.args.entries()) {
				const value = number(operand(arg, [...path, 'args', index], state, item))
				const order = best ? compare(value.value, best.value) : 0
				if (!best || (node.op === 'min' ? order < 0 : order > 0))
					best = value
			}
			return best!
		}
		case 'coalesce': {
			let missing: Absent | undefined
			for (const [index, arg] of node.args.entries()) {
				const value = evaluateNode(arg, [...path, 'args', index], state, item)
				if (value.kind !== 'absent')
					return value
				missing ??= value.from && value
			}
			return missing ?? NO_VALUE
		}
		case 'if': {
			const branch = evaluatePredicate(node.condition, [...path, 'condition'], state, item) ? 'then' : 'else'
			if (state.branches && !state.branches.has(`${JSON.stringify(path)}${branch}`))
				state.branches.set(`${JSON.stringify(path)}${branch}`, { path, branch })
			return evaluateNode(node[branch], [...path, branch], state, item)
		}
		case 'sum': {
			const values = eachItem(readings(node, state, item), entry => node.where && !evaluatePredicate(node.where, [...path, 'where'], state, entry)
				? undefined
				: number(operand(node.of, [...path, 'of'], state, entry)))
			let total: Extract<Value, { kind: 'number' }> | undefined
			for (const value of values) {
				if (value)
					total = total ? { ...total, value: bounded(add(total.value, value.value), path, state) } : value
			}
			// 空的總和是 0。
			return total ?? { kind: 'number', value: { n: 0n, scale: 0 } }
		}
		case 'foldCase': {
			const text = operand(node.arg, [...path, 'arg'], state, item).value as string
			tick(state, path, Math.ceil(text.length / STEPS_PER_WORK))
			return { kind: 'text', value: foldText(text, node.letters) }
		}
		case 'union':
		case 'intersect':
		case 'difference': {
			const a = members(operand(node.args[0], [...path, 'args', 0], state, item))
			const b = members(operand(node.args[1], [...path, 'args', 1], state, item))
			const values = node.op === 'union' ? [...a, ...b] : [...a].filter(value => b.has(value) === (node.op === 'intersect'))
			tick(state, path, Math.ceil((a.size + b.size) / 32))
			return { kind: 'set', value: new Set(values) }
		}
		case 'count': {
			if ('arg' in node)
				return { kind: 'number', value: { n: BigInt(members(operand(node.arg, [...path, 'arg'], state, item)).size), scale: 0 } }
			const where = node.where
			// 沒有 `where` 時只要筆數，不用走過每一筆。
			const matched = where
				? eachItem(readings(node, state, item), entry => evaluatePredicate(where, [...path, 'where'], state, entry))
						.filter(Boolean)
				: itemsOf(node, state, item)
			return { kind: 'number', value: { n: BigInt(matched.length), scale: 0 } }
		}
		case 'unionOver':
		case 'intersectOver': {
			const sets = eachItem(readings(node, state, item), entry => members(operand(node.of, [...path, 'of'], state, entry)))
			// 空的 list：聯集是空集合，交集是集合可以放的全部值（D466；和 `forall` 一樣，沒有一筆排除任何值）。
			let values: ReadonlySet<string> = node.op === 'unionOver' ? new Set() : new Set(state.compiled.universes.get(JSON.stringify(path)))
			for (const set of sets)
				values = new Set(node.op === 'unionOver' ? [...values, ...set] : [...values].filter(value => set.has(value)))
			tick(state, path, Math.ceil(sets.length / 32))
			return { kind: 'set', value: values }
		}
		case 'concat':
			// 只是清單公式的整個運算式，由 lists.ts 的 `listFormulaOf` 拆成一份一份。
			return notLowered()
		case 'collect': {
			const chosen = selected(node, path, state, item)
			if (chosen.length === 0)
				return { kind: 'absent', from: { first: listName(node.list) } }
			const values = eachItem(chosen, entry => evaluateNode(node.of!, [...path, 'of'], state, entry))
			if (!values.every(value => sameValue(value, values[0]!)))
				throw new Failure(diagnostic('ORDER_TIED', path, tiedText.first(listName(node.list))))
			// 都沒有值而來源不同時，取哪一個和清單的順序無關。
			return values.reduce((best, value) => JSON.stringify((value as Absent).from ?? null) < JSON.stringify((best as Absent).from ?? null) ? value : best)
		}
	}
}

/** 一個 `collect` 並列第一的那幾筆，或選不出來的原因。 */
interface Selection { readonly node: ExpressionCollect, readonly chosen: readonly Reach<Item>[] | Failure }
/** 每一次求值（或外面的每一筆）選過的：選到的 `record` 每個欄位各是一個只有 `of` 不同的 `collect`（lowering.ts），選一次就好。 */
const selections = new WeakMap<Evaluator | Reach<Item>, Selection[]>()
const SELECTS = ['list', 'as', 'within', 'at', 'run', 'where', 'orderBy', 'placed'] as const

/** `collect` 並列第一的那幾筆；一筆符合的都沒有時是空的。`where` 每一筆都求，排序的 `by` 只有符合的求。 */
function selected(node: ExpressionCollect, path: SourcePath, state: Evaluator, item: Reach<Item> | undefined): readonly Reach<Item>[] {
	const known = selections.get(item ?? state) ?? []
	selections.set(item ?? state, known)
	const found = known.find(entry => SELECTS.every(key => entry.node[key] === node[key]))
	// 選過的不再走一次清單，但這個公式一樣讀到了它。
	if (found && state.reads)
		itemsOf(node, state, item)
	if (found?.chosen instanceof Failure)
		throw found.chosen
	if (found)
		return found.chosen
	try {
		const chosen = firstItems(node, path, state, item)
		known.push({ node, chosen })
		return chosen
	}
	catch (error) {
		if (error instanceof Failure)
			known.push({ node, chosen: error })
		throw error
	}
}

/** 留下來的一筆和它每一層排序的值。 */
interface Ranked { readonly entry: Reach<Item>, readonly keys: readonly Given[] }
/** `collect` 的 `where` 成立的每一筆，和依 `orderBy` 誰在前面（負的是前一個，0 是並列）。 */
function ranked(node: ExpressionCollect, path: SourcePath, state: Evaluator, item: Reach<Item> | undefined): { readonly kept: readonly Ranked[], readonly order: (a: Ranked, b: Ranked) => number } {
	const entries = readings(node, state, item)
	const { where, orderBy = [] } = node
	const matches = where ? eachItem(entries, entry => evaluatePredicate(where, [...path, 'where'], state, entry)) : undefined
	const kept = matches ? entries.filter((_, index) => matches[index]) : entries
	const keys = eachItem(kept, entry => orderBy.map(({ by }, index) => operand(by, [...path, 'orderBy', index, 'by'], state, entry)))
	return {
		kept: kept.map((entry, index) => ({ entry, keys: keys[index]! })),
		order: (a, b) => {
			for (const [index, { direction }] of orderBy.entries()) {
				const [x, y] = [a.keys[index]!, b.keys[index]!]
				if (!equal(x, y))
					return comparison(direction === 'desc' ? 'gt' : 'lt', x, y) ? -1 : 1
			}
			return 0
		},
	}
}
/** `collect` 平手時照不照原本的順序。 */
function byPlace(node: ExpressionCollect, state: Evaluator): boolean {
	return placedLast(listType(state.compiled.definition, listName(node.list))!, node)
}

function firstItems(node: ExpressionCollect, path: SourcePath, state: Evaluator, item: Reach<Item> | undefined): readonly Reach<Item>[] {
	const { kept, order } = ranked(node, path, state, item)
	let first = kept[0]
	const tied: Reach<Item>[] = []
	for (const each of kept) {
		tick(state, path)
		const compared = order(each, first!)
		if (compared < 0)
			tied.length = 0
		if (compared <= 0) {
			tied.push(each.entry)
			first = each
		}
	}
	// 一份清單的每一筆照原本的順序，位置最前面的就是第一個。
	return byPlace(node, state) ? tied.slice(0, 1) : tied
}

/** 清單公式的每一筆；求過的不再求。 */
function formulaItems(name: string, formula: ListFormula, state: Evaluator): readonly Item[] {
	const known = state.lists.get(name)
	if (known instanceof Failure)
		throw known
	if (known)
		return known
	try {
		const items = state.reads ? owning(state, { kind: 'formula', name }, () => listed(name, formula, state)) : listed(name, formula, state)
		state.lists.set(name, items)
		return items
	}
	catch (error) {
		if (error instanceof Failure)
			state.lists.set(name, error)
		throw error
	}
}
/**
 * 清單公式的一份 `collect` 留下來的每一筆：先求讀的清單和 `limit`，再排、再截，最後求留下來的每一筆的 `of`。
 *
 * 清單的順序不算內容時，`limit` 切在並列的中間要看並列的全部（D512）：它們的 `of` 都相同，切哪幾筆才沒有差別。公式的型別有 `ordered` 時，留下來的並列也要相同。
 */
function partRows(name: string, type: ListFormula['type'], { node, needs, needsAt, cells, at }: ListPart, state: Evaluator): readonly Readonly<Record<string, Value>>[] {
	tick(state, at)
	needs.forEach((need, index) => operand(need as ExpressionNode, [...needsAt, index], state))
	const collect = node as ExpressionCollect
	const { kept, order } = ranked(collect, at, state, undefined)
	const limit = collect.limit && number(operand(collect.limit, [...at, 'limit'], state)).value
	if (limit && limit.n < 0n)
		throw new Failure(diagnostic('RESULT_OUT_OF_RANGE', [...at, 'limit'], negativeLimitText(plain(limit))))
	tick(state, at, kept.length * Math.ceil(Math.log2(kept.length + 1)))
	// 排序是穩定的，平手的照原本的順序。
	const sorted = collect.orderBy ? [...kept].sort(order) : kept
	const size = limit && compare(limit, exact(String(sorted.length))) < 0 ? Number(plain(limit)) : sorted.length
	const placed = byPlace(collect, state)
	const last = sorted[size - 1]
	const cut = !placed && last !== undefined && size < sorted.length && order(last, sorted[size]!) === 0
	/** 切到的那一群並列的到第幾筆；沒有切到時就是留下來的。 */
	const reach = cut
		? size + sorted.slice(size)
			.filter(each => order(last, each) === 0).length
		: size
	const rows = eachItem(sorted.slice(0, reach), ({ entry }) => Object.fromEntries(eachItem(Object.entries(cells), ([field, cell]) => [field, evaluateNode(cell as ExpressionNode, [...at, 'of', 'record', field], state, entry)] as const)))
	const differ = (a: number, b: number): boolean => order(sorted[a]!, sorted[b]!) === 0 && !Object.keys(cells)
		.every(field => sameValue(rows[a]![field]!, rows[b]![field]!))
	const pairs = placed
		? []
		: rows.map((_, index) => index)
				.slice(1)
	if (cut && pairs.some(index => order(last, sorted[index]!) === 0 && differ(index - 1, index)))
		throw new Failure(diagnostic('ORDER_TIED', at, tiedText.cut(listName(collect.list))))
	if (type.ordered && pairs.some(index => index < size && differ(index - 1, index)))
		throw new Failure(diagnostic('ORDER_TIED', at, tiedText.order(listName(collect.list), name)))
	return rows.slice(0, size)
}
/** 求清單公式：每一份各自求好、依序接起來（好幾份求不出值時，算哪一個和好幾筆求不出值時相同），再檢查放不放得進宣告的型別。 */
function listed(name: string, { type, parts }: ListFormula, state: Evaluator): readonly Item[] {
	const path: SourcePath = ['formulas', name]
	const rows = eachItem(parts, part => partRows(name, type, part, state))
		.flat()
	const items = eachItem([...rows.entries()], ([index, row]): Item => ({ index, list: name, values: Object.fromEntries(eachItem(Object.entries(row), ([field, value]) => {
		const declared = cellType(state.compiled.definition, type, field)
		if (value.kind === 'absent' && !declared.optional)
			throw absent(path, value, neededText(`${name}.${field}`))
		if (value.kind !== 'absent' && !withinType(value, declared, path, state))
			throw new Failure(diagnostic('RESULT_OUT_OF_RANGE', path, outsideText(`${name}.${field}`, value.value, declared)))
		if (value.kind !== 'absent' && !allowed(declared, other => row[other]!))
			throw new Failure(diagnostic('RESULT_OUT_OF_RANGE', path, misplacedText(`${name}.${field}`, declared)))
		return [field, value.kind === 'absent' && !value.from ? { kind: 'absent', from: { formula: `${name}.${field}` } } : value] as const
	})) }))
	if (type.maxItems !== undefined && items.length > type.maxItems)
		throw new Failure(diagnostic('RESULT_OUT_OF_RANGE', path, tooManyText(name, items.length, type.maxItems)))
	const { identity } = type
	if (identity !== undefined) {
		const keys = items.map(({ values }) => valueKey(values[identity] as Given))
			.sort()
		const twice = keys.find((key, index) => key === keys[index - 1])
		if (twice !== undefined)
			throw new Failure(diagnostic('RESULT_OUT_OF_RANGE', path, repeatedText(name, identity, twice)))
	}
	return items
}

/** 好幾筆求不出值而且原因不同時，整個算哪一個：排在前面的先。 */
const FAILURE_ORDER: readonly string[] = ['VALUE_ABSENT', 'DIVISION_BY_ZERO', 'RESULT_OUT_OF_RANGE', 'ORDER_TIED']
/** 照 {@link FAILURE_ORDER} 和位置排的 key：小的先。 */
export function failureKey({ code, path, absent }: ExpressionDiagnostic): string {
	return `${FAILURE_ORDER.indexOf(code)} ${JSON.stringify([path, absent ?? null])}`
}

/**
 * 對 list 的每一筆求值（全部都求，不提早停：任何一筆求不出值時整個求不出值）。結果和原因都不隨清單的順序改變：好幾筆求不出值時照 {@link FAILURE_ORDER}，同一種原因取
 * 位置排在前面的。超過上限時沒有辦法再往下求，直接停。
 */
function eachItem<T, V = Item>(items: readonly V[], each: (item: V) => T): readonly T[] {
	const results: T[] = []
	let failed: { readonly failure: Failure, readonly key: string } | undefined
	for (const item of items) {
		try {
			results.push(each(item))
		}
		catch (error) {
			if (!(error instanceof Failure) || error.diagnostic.code === 'EVALUATION_LIMIT')
				throw error
			const key = failureKey(error.diagnostic)
			if (!failed || key < failed.key)
				failed = { failure: error, key }
		}
	}
	if (failed)
		throw failed.failure
	return results
}

/** `{ field, follow }` 的值：這一筆的欄位，有 `follow` 時沿 ref 一步步換成對方那一筆的欄位（D467 (3)）；經過的 ref 沒有值時求不出值。 */
function followed(node: { readonly field: string, readonly follow?: readonly string[] }, path: SourcePath, state: Evaluator, item: Item): Value {
	let current = item
	let value = current.values[node.field]!
	let type = item.list
	let field = node.field
	for (const next of node.follow ?? []) {
		// 沿著沒有值的 ref 讀不到任何一筆。
		if (value.kind === 'absent')
			throw absent(path, value)
		const target = (listType(state.compiled.definition, type)!.fields[field] as { list: string }).list
		noteRead(state, 'noun', target)
		// 參照完整性在讀輸入時檢查過，沿 ref 讀到的 list 也一定是輸入（D487 (1)），所以一定找得到；例外是只屬於來源輸入的名詞（`sourceOnly`），和核對證明時（proof-audit.ts）讀的第二組輸入是清單公式，還沒檢查。
		const found = itemWith(state.inputs.get(target) as readonly Item[], listType(state.compiled.definition, target)!.identity!, valueKey(value))
		if (!found)
			throw new Failure(diagnostic('INPUT_INVALID', path, integrityMessage({ kind: 'missing', list: type, index: current.index, field, key: valueKey(value), target })))
		current = found
		value = current.values[next]!
		type = target
		field = next
	}
	return value
}

function members(value: Value): ReadonlySet<string> {
	// 型別檢查已經保證運算元是集合；這裡只是收窄型別。
	return (value as Extract<Value, { kind: 'set' }>).value
}

function equal(a: Given, b: Given): boolean {
	if (a.kind === 'number' && b.kind === 'number')
		return compare(a.value, b.value) === 0
	return a.value === b.value
}

/** 兩個結果相同：都沒有值，或都有值而且相等；集合逐值比。 */
function sameValue(a: Value, b: Value): boolean {
	if (a.kind === 'absent' || b.kind === 'absent')
		return a.kind === b.kind
	return a.kind === 'set'
		? a.value.size === members(b).size && [...a.value].every(value => members(b)
			.has(value))
		: equal(a, b)
}

function evaluatePredicate(predicate: ExpressionPredicate, path: SourcePath, state: Evaluator, item?: Reach<Item>): boolean {
	tick(state, path)
	if ('predicate' in predicate) {
		noteRead(runOf(predicate, state), 'predicate', predicate.predicate)
		return predicateValue(predicate.predicate, runOf(predicate, state))
	}
	switch (predicate.op) {
		case 'all':
			return predicate.args.every((arg, index) => evaluatePredicate(arg, [...path, 'args', index], state, item))
		case 'any':
			return predicate.args.some((arg, index) => evaluatePredicate(arg, [...path, 'args', index], state, item))
		case 'not':
			return !evaluatePredicate(predicate.args[0], [...path, 'args', 0], state, item)
		case 'in': {
			const left = operand(predicate.args[0], [...path, 'args', 0], state, item)
			return predicate.args[1].some((option, index) => equal(left, operand(option, [...path, 'args', 1, index], state, item)))
		}
		case 'contains': {
			const set = members(operand(predicate.args[0], [...path, 'args', 0], state, item))
			return set.has(operand(predicate.args[1], [...path, 'args', 1], state, item).value as string)
		}
		case 'subset': {
			const a = members(operand(predicate.args[0], [...path, 'args', 0], state, item))
			const b = members(operand(predicate.args[1], [...path, 'args', 1], state, item))
			return [...a].every(value => b.has(value))
		}
		case 'isPresent':
			return evaluateNode(predicate.args[0], [...path, 'args', 0], state, item).kind !== 'absent'
		case 'matches':
			return matched(predicate.pattern, operand(predicate.args[0], [...path, 'args', 0], state, item).value as string, path, state)
		case 'isEmpty':
			return members(operand(predicate.args[0], [...path, 'args', 0], state, item)).size === 0
		case 'forall':
		case 'exists': {
			// 每一筆都求；空的 list 時 `forall` 成立、`exists` 不成立。
			const results = eachItem(readings(predicate, state, item), entry => evaluatePredicate(predicate.holds, [...path, 'holds'], state, entry))
			return predicate.op === 'forall' ? results.every(Boolean) : results.some(Boolean)
		}
		default: {
			const a = operand(predicate.args[0], [...path, 'args', 0], state, item)
			const b = operand(predicate.args[1], [...path, 'args', 1], state, item)
			const result = comparison(predicate.op, a, b)
			state.comparisons?.push({ path, operator: predicate.op, left: shown(a), right: shown(b), result, ...(item ? { item: placeOf(item.item) } : {}) })
			return result
		}
	}
}

/** 整段文字符不符合樣式（D497），依走的步數扣 work。 */
function matched(pattern: string, text: string, path: SourcePath, state: Evaluator): boolean {
	const { maxWork } = state.compiled.limits
	const result = spend({ left: (maxWork - state.work) * STEPS_PER_WORK }, () => matchPattern(patternOf(pattern), text))
	// 剩下的 work 不夠比完時，一樣是超過上限。
	tick(state, path, result ? Math.ceil(result.steps / STEPS_PER_WORK) : maxWork + 1)
	return result!.matched
}

function comparison(operator: ExpressionComparisonRecord['operator'], a: Given, b: Given): boolean {
	if (operator === 'eq')
		return equal(a, b)
	if (operator === 'neq')
		return !equal(a, b)
	const order = a.kind === 'text' ? compareText(a.value, (b as Extract<Value, { kind: 'text' }>).value) : compare(number(a).value, number(b).value)
	return operator === 'gt' ? order > 0 : operator === 'gte' ? order >= 0 : operator === 'lt' ? order < 0 : order <= 0
}

/** 比較兩邊的值：數值是十進位（duration、instant 是秒數），其他照原樣。型別檢查保證集合不會被比較。 */
function shown(value: Given): string | boolean {
	return value.kind === 'number' ? plain(value.value) : value.value as string | boolean
}

/** 記下正在求本體的公式或 Predicate 讀到另一個，或讀到名詞的值（有要求 `reads` 時）。 */
function noteRead(state: Evaluator, kind: ExpressionReadTarget['kind'], name: string): void {
	if (!state.reads || !state.owner)
		return
	const key = `${state.owner.kind}:${state.owner.name}\u0000${kind}:${name}`
	if (!state.reads.has(key))
		state.reads.set(key, { from: state.owner, to: { kind, name } })
}

/** 求一個公式或 Predicate 的本體：期間的引用記在它名下（`reads`；只在有要求時呼叫）。 */
function owning<T>(state: Evaluator, owner: ReadOwner, run: () => T): T {
	const previous = state.owner
	state.owner = owner
	try {
		return run()
	}
	finally {
		state.owner = previous
	}
}

function formulaValue(name: string, state: Evaluator): Value {
	const known = state.formulas.get(name)
	if (known instanceof Failure)
		throw known
	if (known)
		return known
	const formula = state.compiled.definition.formulas![name]!
	try {
		const value = state.reads ? owning(state, { kind: 'formula', name }, () => evaluateNode(formula.expression, ['formulas', name, 'expression'], state)) : evaluateNode(formula.expression, ['formulas', name, 'expression'], state)
		const type = formula.type as ExpressionScalarType
		if (value.kind === 'absent' && !type.optional)
			throw absent(['formulas', name], value, neededText(name))
		if (value.kind !== 'absent' && !withinType(value, type, ['formulas', name], state))
			throw new Failure(diagnostic('RESULT_OUT_OF_RANGE', ['formulas', name], outsideText(name, value.value, type)))
		if (value.kind !== 'absent' && !allowed(type, other => formulaValue(other, state)))
			throw new Failure(diagnostic('RESULT_OUT_OF_RANGE', ['formulas', name], misplacedText(name, type)))
		// 沒有值的公式：來源是沒有給的名詞或欄位；自己寫了 `{ absent: true }` 的是這個公式。
		const result: Value = value.kind === 'absent' && !value.from ? { kind: 'absent', from: { formula: name } } : value
		state.formulas.set(name, result)
		return result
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
		const predicate = state.compiled.definition.predicates![name]!.predicate
		const value = state.reads ? owning(state, { kind: 'predicate', name }, () => evaluatePredicate(predicate, ['predicates', name, 'predicate'], state)) : evaluatePredicate(predicate, ['predicates', name, 'predicate'], state)
		state.predicates.set(name, value)
		return value
	}
	catch (error) {
		if (error instanceof Failure)
			state.predicates.set(name, error)
		throw error
	}
}

/** 清單公式的結果；沒有值的欄位不列。 */
function listOutput(items: readonly Item[], type: ListFormula['type'], definition: CompiledExpression['definition']): ExpressionOutputValue {
	return { type: 'list', items: items.map(({ values }) => ({ type: 'record', fields: Object.fromEntries(Object.entries(values)
		.filter(([, value]) => value.kind !== 'absent')
		.map(([field, value]) => [field, output(value, fieldScalar(definition, type.fields[field]!))])) })) }
}

function output(value: Value, type: ExpressionScalarType): ExpressionOutputValue {
	if (value.kind === 'absent')
		return { type: 'absent' }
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
		case 'duration':
			return { type: 'duration', value: formatDuration(plain((value as Extract<Value, { kind: 'number' }>).value)) }
		case 'instant':
			// 公式的值已經檢查過在能寫的範圍裡（RESULT_OUT_OF_RANGE）。
			return { type: 'instant', value: formatInstant(plain((value as Extract<Value, { kind: 'number' }>).value))! }
		case 'text':
			return { type: 'text', value: value.value as string }
		case 'set':
			return { type: 'set', values: type.values.filter(item => members(value)
				.has(item)) }
	}
}

/** 已經檢查過的一個輸入值寫成結果的格式。 */
export function shownOutput(type: ExpressionScalarType, raw: unknown): ExpressionOutputValue {
	// 樣式在讀輸入時比過了，不再比一次。
	return type.type === 'text'
		? { type: 'text', value: raw as string }
		: output(scalarInput(raw, type, [], Number.POSITIVE_INFINITY, { left: 0 }) as Value, type)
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
	return evaluateCompiled(compiled, inputs, request)
}

/** 內部用：{@link evaluateExpression}，直接給編譯結果（證明層改寫出來的定義沒有 handle）。 */
export function evaluateCompiled(compiled: CompiledExpression, inputs: unknown, request: ExpressionEvaluationRequest = {}): ExpressionEvaluationResult {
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
	const read = readInputs(compiled, inputs, needed, request.sourceOnly)
	if (!(read instanceof Map))
		return { success: false, diagnostics: read as readonly ExpressionDiagnostic[] }
	const comparisons: ExpressionComparisonRecord[] = []
	const branches = new Map<string, ExpressionBranchRecord>()
	const reads = new Map<string, OwnedRead>()
	const state: Evaluator = { compiled, inputs: read, formulas: new Map(), lists: new Map(), predicates: new Map(), work: 0, ...(request.comparisons ? { comparisons } : {}), ...(request.branches ? { branches } : {}), ...(request.reads ? { reads } : {}) }
	workProbe.current?.started?.(state)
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
	const lists = new Map(Object.keys(compiled.definition.formulas ?? {})
		.map(name => [name, listFormulaOf(compiled.definition, name)] as const))
	for (const key of compiled.order) {
		if (!pending.has(key))
			continue
		const [kind, name] = key.split(':') as ['formula' | 'predicate', string]
		const list = kind === 'formula' ? lists.get(name) : undefined
		item(() => list ? formulaItems(name, list, state) : kind === 'formula' ? formulaValue(name, state) : predicateValue(name, state))
	}
	const formulaResults: Record<string, ExpressionItemResult<ExpressionOutputValue>> = Object.create(null)
	for (const name of formulas) {
		const list = lists.get(name)
		formulaResults[name] = item(() => list ? listOutput(formulaItems(name, list, state), list.type, compiled.definition) : output(formulaValue(name, state), compiled.definition.formulas![name]!.type as ExpressionScalarType))
	}
	const predicateResults: Record<string, ExpressionItemResult<boolean>> = Object.create(null)
	for (const name of predicates)
		predicateResults[name] = item(() => predicateValue(name, state))
	return { success: true, formulas: formulaResults, predicates: predicateResults, ...(request.comparisons ? { comparisons } : {}), ...(request.branches ? { branches: [...branches.values()] } : {}), ...(request.reads ? { reads: [...reads.values()] as ExpressionReadRecord[] } : {}) }
}

/**
 * 值放不放得進這個型別的範圍；型別檢查已經保證種類、幣別和小數位數，所以只剩數值的範圍（instant 是能寫的範圍）和 text 的
 * `maxLength`、`pattern` 要看。
 */
function withinType(value: Given, type: ExpressionScalarType, path: SourcePath, state: Evaluator): boolean {
	if (value.kind === 'text')
		return type.type !== 'text' || (fitsLength(value.value, type.maxLength) && (type.pattern === undefined || matched(type.pattern, value.value, path, state)))
	return value.kind !== 'number' || !isNumericType(type) || intervalContains(rangeOf(type), plain(value.value))
}

/** 有 `onlyIf` 的可不可以有值：看的欄位有值，而且是那幾個值之一（D498 (3)、D509）。 */
function allowed(type: ExpressionOptional, read: (name: string) => Value): boolean {
	const condition = onlyIfOf(type)
	if (!condition)
		return true
	const governor = read(condition.key)
	return governor.kind === 'enum' && condition.values.includes(governor.value)
}

/** 有值，但是 `onlyIf` 說這時不能有。 */
export function misplacedText(name: string, type: ExpressionOptional): string {
	const { key, values } = onlyIfOf(type)!
	return `${name} has a value, but it is given only when ${key} is ${values.join(' or ')}`
}

function fitsLength(text: string, maxLength: number | undefined): boolean {
	return maxLength === undefined || textLength(text) <= maxLength
}

/** 公式的值超出宣告的型別時的訊息。 */
export function outsideText(name: string, value: unknown, type: ExpressionScalarType): string {
	if (type.type !== 'text')
		return `${name} is outside ${rangeText(type as NumericExpressionType)}`
	return fitsLength(value as string, type.maxLength) ? `${name} does not match ${type.pattern}` : `${name} is longer than ${type.maxLength} characters`
}

/** 一個值寫成輸入的寫法：時間寫 ISO 8601，集合照型別的 `values` 的順序。 */
function shownScalar(value: Given, type: ExpressionScalarType): ExpressionInputScalar {
	if (value.kind === 'number')
		return shownNumber(timeOf(type), plain(value.value))!
	if (value.kind === 'set')
		return (type as Extract<ExpressionScalarType, { type: 'set' }>).values.filter(item => value.value.has(item))
	return value.value
}

function shownInput(value: Value | readonly Item[], type: ExpressionValueType, definition: CompiledExpression['definition']): ExpressionInputValue {
	if (type.type === 'list') {
		return (value as readonly Item[]).map(entry => Object.fromEntries(Object.entries(entry.values)
			.filter((field): field is [string, Given] => field[1].kind !== 'absent')
			.map(([field, item]) => [field, shownScalar(item, fieldScalar(definition, type.fields[field]!))])))
	}
	return (value as Value).kind === 'absent' ? null : shownScalar(value as Given, type as ExpressionScalarType)
}

/**
 * 對一組來源輸入求一個性質（D361）：先求前提，再照 `followUp` 算出第二組輸入（沒列的名詞照抄），最後求 `holds`；
 * `run: "followUp"` 的引用在第二組輸入上另外求值。第二組輸入超出名詞的範圍時是 `discarded`。輸入要寫性質用到的名詞。
 */
export function evaluateExpressionProperty(handle: ValidatedExpressionDefinition, property: string, inputs: unknown, request: ExpressionPropertyEvaluationRequest = {}): ExpressionPropertyEvaluation {
	const comparisons: ExpressionComparisonRecord[] = []
	const reads = new Map<string, OwnedRead>()
	const result = evaluatedProperty(handle, property, inputs, undefined, { ...(request.comparisons ? { comparisons } : {}), ...(request.reads ? { reads } : {}) })
	if (!result.success)
		return result
	return { ...result, ...(request.comparisons ? { comparisons } : {}), ...(request.reads ? readsOfProperty(getCompiled(handle)!.definition.properties![property]!.followUp ?? {}, property, reads) : {}) }
}

/** `followUp` 的每個名詞、`holds` 直接或經過別的定義讀到的公式、Predicate 和名詞。`to` 的名詞沒有自己讀到的（`from` 的名詞是 `followUp` 算的那一個），走到就停。 */
function readsOfProperty(followUp: object, property: string, reads: ReadonlyMap<string, OwnedRead>): Pick<Extract<ExpressionPropertyEvaluation, { success: true }>, 'reads' | 'holdsReads'> {
	const next = new Map<string, ExpressionReadTarget[]>()
	for (const { from, to } of reads.values()) {
		const key = `${from.kind}:${from.name}`
		next.set(key, [...next.get(key) ?? [], to])
	}
	const from = (start: string): readonly ExpressionReadTarget[] => {
		const found = new Map<string, ExpressionReadTarget>()
		const queue = [start]
		while (queue.length > 0) {
			for (const to of next.get(queue.pop()!) ?? []) {
				const key = `${to.kind}:${to.name}`
				if (found.has(key))
					continue
				found.set(key, to)
				if (to.kind !== 'noun')
					queue.push(key)
			}
		}
		return [...found.values()]
	}
	return {
		reads: Object.assign(Object.create(null), Object.fromEntries(Object.keys(followUp)
			.map(noun => [noun, from(`noun:${noun}`)]))),
		holdsReads: from(`property:${property}`),
	}
}

/**
 * 只問 `followUp` 算出來的第二組輸入合不合法，不求 `holds`（{@link ExpressionFollowUpClaim}）；`violated` 附上哪裡不合法。
 *
 * 和求性質的差別：先把每個運算式都算完，有一個求不出值就是 `failed`，不管前面有沒有放不進去的值。
 */
export function evaluateExpressionFollowUp(handle: ValidatedExpressionDefinition, { property, ...asked }: ExpressionFollowUpClaim, inputs: unknown): ExpressionFollowUpEvaluation {
	return evaluatedProperty(handle, property, inputs, asked) as ExpressionFollowUpEvaluation
}

/**
 * 只問性質求不求得出值（主張 `defined`）：前提成立時，`followUp` 的每個運算式和 `holds` 都求得出來。前提求不出值的輸入和前提不成立一樣是 `unmet`；第二組輸入不合法時照舊是 `discarded`，但
 * 運算式有一個求不出值就是 `failed`，不管前面有沒有放不進去的值。
 */
export function evaluatePropertyDefined(handle: ValidatedExpressionDefinition, property: string, inputs: unknown): ExpressionPropertyEvaluation {
	return evaluatedProperty(handle, property, inputs, { kind: 'defined' })
}

function evaluatedProperty(handle: ValidatedExpressionDefinition, property: string, inputs: unknown, asked?: { readonly kind: 'fits' | 'linked' | 'defined', readonly noun?: string }, record?: Pick<Evaluator, 'comparisons' | 'reads'>): ExpressionPropertyEvaluation {
	const compiled = getCompiled(handle)
	return compiled ? evaluateCompiledProperty(compiled, property, inputs, asked, record) : { success: false, diagnostics: [diagnostic('DEFINITION_NOT_VALIDATED', [], 'Evaluation requires a validated definition')] }
}

/** 內部用：{@link evaluateExpressionProperty}，直接給編譯結果。 */
export function evaluateCompiledProperty(compiled: CompiledExpression, property: string, inputs: unknown, asked?: { readonly kind: 'fits' | 'linked' | 'defined', readonly noun?: string }, record: Pick<Evaluator, 'comparisons' | 'reads'> = {}): ExpressionPropertyEvaluation {
	const needed = typeof property === 'string' ? compiled.properties.get(property) : undefined
	if (!needed)
		return { success: false, diagnostics: [diagnostic('QUERY_INVALID', ['properties', String(property)], `Unknown property ${JSON.stringify(property)}`)] }
	const read = readInputs(compiled, inputs, new Set(asked?.noun === undefined ? needed : [...needed, ...linkedNouns(compiled.definition, asked.noun)]))
	if (!(read instanceof Map))
		return { success: false, diagnostics: read as readonly ExpressionDiagnostic[] }
	const { assume, followUp, sourceOnly, holds } = compiled.definition.properties![property]!
	const path: SourcePath = ['properties', property]
	const source: Evaluator = { compiled, inputs: read, formulas: new Map(), lists: new Map(), predicates: new Map(), work: 0, ...record }
	workProbe.current?.started?.(source)
	let second: Map<string, Value | readonly Item[]> | undefined
	let assumed = false
	const shownFollowUp = (): { followUp?: ExpressionInputs } => second ? { followUp: Object.fromEntries([...second].map(([name, value]) => [name, shownInput(value, compiled.definition.nouns[name]!.type as ExpressionValueType, compiled.definition)])) } : {}
	try {
		if (assume && !evaluatePredicate(assume as ExpressionPredicate, [...path, 'assume'], source))
			return { success: true, outcome: 'unmet' }
		assumed = true
		const asking: ReadOwner = { kind: 'property', name: property }
		if (!followUp) {
			source.owner = asking
			return { success: true, outcome: evaluatePredicate(holds as ExpressionPredicate, [...path, 'holds'], source) ? 'holds' : 'violated' }
		}
		const next = new Map(read)
		/** 第二組輸入的一個值：放不進名詞或欄位的範圍時是 false；必填的沒有值是求不出值（D498 (1)）。 */
		const kept = (value: Value, type: ExpressionScalarType, optional: boolean, at: SourcePath): boolean => {
			if (value.kind !== 'absent')
				return withinType(value, type, at, source)
			if (!optional)
				throw absent(at, value)
			return true
		}
		const outside = (at: SourcePath, message = FOLLOW_UP_OUTSIDE): ExpressionPropertyEvaluation => ({ success: true, outcome: 'discarded', diagnostic: diagnostic('INPUT_OUT_OF_RANGE', at, message) })
		/** 第一個放不進去的值；只問合不合法時，其他的運算式照樣算完。 */
		let misfit: ExpressionPropertyEvaluation | undefined
		for (const [noun, entry] of Object.entries(followUp)) {
			if (misfit && !asked)
				return misfit
			const at: SourcePath = [...path, 'followUp', noun]
			const type = compiled.definition.nouns[noun]!.type
			source.owner = { kind: 'noun', name: noun }
			if (type.type !== 'list') {
				const value = evaluateNode(entry as ExpressionNode, at, source)
				if (!kept(value, type as ExpressionScalarType, type.optional === true, at))
					misfit ??= outside(at)
				next.set(noun, value.kind === 'absent' ? { kind: 'absent', from: { noun } } : value)
				continue
			}
			if ('formula' in entry) {
				// 改寫集合（open-sets.ts）、`edit` 和整份換掉（edits.ts）之後，新的內容是清單公式：放不進名詞的型別時和別的名詞相同，不是求不出值。
				const { formula } = entry as { formula: string }
				noteRead(source, 'formula', formula)
				try {
					next.set(noun, formulaItems(formula, listFormulaOf(compiled.definition, formula)!, source)
						.map(({ values, index }): Item => ({ index, list: noun, values: Object.fromEntries(Object.entries(values)
							.map(([field, value]) => [field, value.kind === 'absent' ? { kind: 'absent', from: { list: noun, field } } : value])) })))
				}
				catch (error) {
					if (error instanceof Failure && error.diagnostic.code === 'RESULT_OUT_OF_RANGE' && error.diagnostic.path.length === 2 && error.diagnostic.path[1] === formula)
						misfit ??= outside(at, Object.hasOwn(type.fields, ITEM) ? undefined : error.diagnostic.message)
					else
						throw error
				}
				continue
			}
			const set = Object.entries((entry as { set: Readonly<Record<string, ExpressionNode>> }).set)
			// 有一筆求不出值時整個求不出值，不管別筆有沒有放不進範圍的：先遇到哪一筆不影響結果。
			const items = eachItem(read.get(noun) as readonly Item[], (item): Item | SourcePath => {
				const values = { ...item.values }
				/** 第一個放不進去的欄位；只問合不合法時，同一筆的其他欄位照樣算完，結果才和欄位的順序無關。 */
				let first: SourcePath | undefined
				for (const [field, expression] of set) {
					const value = evaluateNode(expression, [...at, 'set', field], source, entering(item, entry as ExpressionListMap, undefined))
					if (!kept(value, fieldScalar(compiled.definition, type.fields[field]!), type.fields[field]!.optional === true, [...at, 'set', field]))
						first ??= [...at, item.index, field]
					if (first && !asked)
						return first
					values[field] = value.kind === 'absent' ? { kind: 'absent', from: { list: noun, field } } : value
				}
				if (first)
					return first
				// 改完之後條件不成立卻有值的，不是合法的輸入。
				const misplaced = set.find(([field]) => values[field]!.kind !== 'absent' && !allowed(type.fields[field]!, other => values[other]!))
				if (misplaced)
					return [...at, item.index, misplaced[0]]
				return { values, index: item.index, list: noun }
			})
			const place = items.find((item): item is SourcePath => Array.isArray(item))
			if (place)
				misfit ??= outside(place)
			else
				next.set(noun, items as readonly Item[])
		}
		source.owner = undefined
		const unfit = (found: ExpressionPropertyEvaluation): ExpressionPropertyEvaluation => asked?.kind === 'fits' ? { ...found, outcome: 'violated' } as ExpressionPropertyEvaluation : found
		if (misfit)
			return unfit(misfit)
		for (const noun of Object.keys(followUp)) {
			const { type } = compiled.definition.nouns[noun]!
			if (type.type !== 'list' && (next.get(noun) as Value).kind !== 'absent' && !allowed(type, other => next.get(other) as Value))
				return unfit(outside([...path, 'followUp', noun]))
		}
		second = next
		// 第二組輸入也要符合參照完整性（D467 (2)）：改了識別欄位或 ref 欄位而不符合時，和超出範圍一樣是 `discarded`。只屬於來源輸入的名詞不看。
		const broken = (kind?: IntegrityIssue['kind'], noun?: string): ExpressionDiagnostic | undefined => followUpProblem(compiled, next, [...path, 'followUp'], sourceOnly, issue =>
			(kind !== undefined && issue.kind !== kind) || (noun !== undefined && headOf(issue.list) !== noun))
		if (asked && asked.kind !== 'defined') {
			const repeated = broken('duplicate')
			if (repeated)
				return unfit({ success: true, outcome: 'discarded', diagnostic: repeated, ...shownFollowUp() })
			const missing = asked.kind === 'linked' ? broken('missing', asked.noun) : undefined
			return missing ? { success: true, outcome: 'violated', diagnostic: missing, ...shownFollowUp() } as ExpressionPropertyEvaluation : { success: true, outcome: 'holds', ...shownFollowUp() }
		}
		const first = broken()
		if (first)
			return { success: true, outcome: 'discarded', diagnostic: first }
		const state: Evaluator = { ...source, owner: asking, followUp: { compiled, inputs: next, formulas: new Map(), lists: new Map(), predicates: new Map(), work: 0 } }
		workProbe.current?.started?.(state)
		workProbe.current?.started?.(state.followUp!)
		return { success: true, outcome: evaluatePredicate(holds as ExpressionPredicate, [...path, 'holds'], state) ? 'holds' : 'violated', ...shownFollowUp() }
	}
	catch (error) {
		if (error instanceof Failure && asked?.kind === 'defined' && !assumed && error.diagnostic.code !== 'EVALUATION_LIMIT')
			return { success: true, outcome: 'unmet' }
		if (error instanceof Failure)
			return { success: true, outcome: 'failed', diagnostic: error.diagnostic, ...shownFollowUp() }
		throw error
	}
}

/**
 * 數值型別的範圍，寫在超出範圍的訊息裡：數值照寫的端點；時間是實際的範圍（instant 沒寫端點時是可以寫的範圍 0001–9999 年），
 * 寫成 ISO 8601。
 */
function rangeText(type: NumericExpressionType): string {
	const kind = timeOf(type)
	const end = (which: 'min' | 'max', open: string): string => {
		if (!kind)
			return type[which] ?? open
		const bound = numericBound(type, which)
		return bound === undefined ? open : shownNumber(kind, bound)!
	}
	return `${end('min', '-∞')}..${end('max', '∞')}`
}
