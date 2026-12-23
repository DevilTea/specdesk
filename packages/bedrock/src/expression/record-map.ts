// 用到 `record` 的定義展開之後（lowering.ts），把作者寫的輸入、名稱和展開之後的互相換（D498 (3)）。沒有用到 `record` 的定義不經過這裡。
import type { DeepReadonly, SourcePath } from '../core/types'
import type { CompiledExpression, ValidatedExpressionDefinition } from './definition'
import type { LoweredDefinition } from './lowering'
import type { FieldType, RecordType } from './records'
import type { ExpressionAbsentSource, ExpressionDiagnostic, ExpressionInputRecord, ExpressionInputs, ExpressionInputScalar, ExpressionInputValue, ExpressionItemResult, ExpressionListType, ExpressionOutputValue, ExpressionScalarType } from './types'
import { diagnostic, handleOf } from './definition'
import { BODY, flatten, MARK, nameOf } from './lowering'
import { defaultInput } from './proof'
import { isRecordType } from './records'

export type Lowered = LoweredDefinition & { readonly compiled: CompiledExpression }

const handles = new WeakMap<CompiledExpression, ValidatedExpressionDefinition>()
/** 展開之後的定義的 handle。 */
export function loweredHandle({ compiled }: Lowered): ValidatedExpressionDefinition {
	const known = handles.get(compiled) ?? handleOf(compiled)
	handles.set(compiled, known)
	return known
}

/** 作者寫的公式在展開之後的名稱：`record` 的是 `f#record`，求得出值就是整筆求得出值。 */
export function wholeOf(lowered: Lowered, formula: string): string {
	return lowered.parts.get(formula)?.[0] ?? formula
}

/** 展開之後的名稱換回來：`r.c#record` 是 `r` 的 `c`。 */
export function splitName(name: string): readonly [string, ...string[]] {
	return name.replace(/#(?:record|body)$/, '')
		.split('.') as [string, ...string[]]
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function startsWith(path: SourcePath, prefix: SourcePath): boolean {
	return prefix.every((segment, index) => path[index] === segment)
}

export interface LoweredInputs {
	readonly inputs: unknown
	readonly issues: readonly ExpressionDiagnostic[]
}

/**
 * 作者寫的輸入展開成純量的。純量的值不在這裡檢查，照樣交給核心；這裡只檢查 `record` 的那一層（是不是物件、有沒有多寫或漏寫），`needed` 是一定要給的名詞。
 */
export function lowerInputs(compiled: CompiledExpression, raw: unknown, needed: Iterable<string>): LoweredInputs {
	const issues: ExpressionDiagnostic[] = []
	if (!isObject(raw))
		return { inputs: raw, issues }
	const inputs: Record<string, unknown> = {}
	const { nouns } = compiled.definition
	/** 一筆 `record` 的每個欄位；`write` 寫進展開之後的名稱，`missing` 是可以不給的沒有給時寫什麼（名詞要寫 null，list 的欄位省略）。 */
	function fields(value: Readonly<Record<string, unknown>>, type: RecordType, base: string, keys: readonly string[], path: SourcePath, write: (name: string, item: unknown) => void, missing: (name: string) => void): void {
		for (const key of Object.keys(value)) {
			if (!Object.hasOwn(type.fields, key))
				issues.push(diagnostic('INPUT_UNEXPECTED', [...path, key], `Unknown field ${JSON.stringify(key)}`))
		}
		for (const [key, field] of Object.entries(type.fields)) {
			if (Object.hasOwn(value, key))
				given(value[key], field, base, [...keys, key], [...path, key], write, missing)
			else if (field.optional)
				absent(field, base, [...keys, key], missing)
			else
				issues.push(diagnostic('INPUT_MISSING', [...path, key], `Missing field ${key}`))
		}
	}
	function absent(type: FieldType, base: string, keys: readonly string[], missing: (name: string) => void): void {
		flatten(base, type, keys)
			.forEach(flat => missing(flat.name))
	}
	function given(value: unknown, type: FieldType, base: string, keys: readonly string[], path: SourcePath, write: (name: string, item: unknown) => void, missing: (name: string) => void): void {
		// 欄位沒有值是省略，不是 null；換成 undefined，核心就會照型別回報（名詞的 null 是合法的）。
		if (!isRecordType(type))
			return write(nameOf(base, keys), value === null ? undefined : value)
		if (!isObject(value))
			return void issues.push(diagnostic('INPUT_INVALID', path, 'Expected an object'))
		if (type.optional)
			write(`${nameOf(base, keys)}${MARK}`, 'given')
		fields(value, type, base, keys, path, write, missing)
	}

	for (const key of Object.keys(raw)) {
		if (!Object.hasOwn(nouns, key))
			issues.push(diagnostic('INPUT_UNEXPECTED', [key], `Unknown noun ${JSON.stringify(key)}`))
	}
	const wanted = new Set(needed)
	for (const [name, { type }] of Object.entries(nouns)) {
		if (!Object.hasOwn(raw, name)) {
			if (wanted.has(name))
				issues.push(diagnostic('INPUT_MISSING', [name], `Missing value for ${name}`))
			continue
		}
		const value = raw[name]
		if (type.type !== 'list') {
			const write = (target: string, item: unknown): void => void (inputs[target] = item)
			const missing = (target: string): void => write(target, null)
			if (!isRecordType(type))
				inputs[name] = value
			else if (value === null && type.optional)
				absent(type, name, [], missing)
			else
				given(value, type, name, [], [name], write, missing)
			continue
		}
		// 不是 list 的、太長的和不是物件的筆原樣交給核心回報。
		if (!Array.isArray(value) || value.length > compiled.limits.maxListItems || !Object.values(type.fields)
			.some(isRecordType)) {
			inputs[name] = value
			continue
		}
		inputs[name] = value.map((entry: unknown, index) => {
			if (!isObject(entry))
				return entry
			const row: Record<string, unknown> = {}
			for (const [key, item] of Object.entries(entry)) {
				const field = Object.hasOwn(type.fields, key) ? type.fields[key]! : undefined
				if (!field)
					issues.push(diagnostic('INPUT_UNEXPECTED', [name, index, key], `Unknown field ${JSON.stringify(key)}`))
				else if (isRecordType(field))
					given(item, field, key, [], [name, index, key], (target, cell) => void (row[target] = cell), () => {})
				else
					row[key] = item
			}
			for (const [key, field] of Object.entries(type.fields)) {
				if (isRecordType(field) && !field.optional && !Object.hasOwn(entry, key))
					issues.push(diagnostic('INPUT_MISSING', [name, index, key], `Missing field ${key}`))
			}
			return row
		})
	}
	return { inputs, issues }
}

/** 核心回報的輸入診斷換成作者寫的位置，和 {@link lowerInputs} 的合起來；同一個位置已經回報過的不再報一次。 */
export function inputIssues(lowered: Lowered, own: readonly ExpressionDiagnostic[], core: readonly ExpressionDiagnostic[]): readonly ExpressionDiagnostic[] {
	return [
		...own,
		...core.map((issue) => {
			const [noun, index, field] = issue.path
			const path: SourcePath = [...typeof noun === 'string' ? splitName(noun) : [], ...index === undefined ? [] : [index], ...typeof field === 'string' ? splitName(field) : []]
			return { ...issue, path, message: authored(lowered, issue.message) }
		})
			.filter(issue => !own.some(item => startsWith(issue.path, item.path))),
	]
}

/** 訊息裡展開之後的名稱換回來。 */
function authored(lowered: Lowered, message: string): string {
	const { nouns, formulas } = lowered.definition
	return message.replace(/([\w.-]+)#(?:record|body)/g, (whole, name: string) => Object.hasOwn(nouns, whole) || Object.hasOwn(formulas ?? {}, whole) || isField(lowered, whole) ? name : whole)
}
function isField(lowered: Lowered, name: string): boolean {
	return Object.values(lowered.definition.nouns)
		.some(({ type }) => type.type === 'list' && Object.hasOwn(type.fields, name))
}

/**
 * 展開之後的一組輸入換回作者寫的。只有一部分欄位的 `record`（主張用不到其他的）補成合法的一筆：可以不給的省略，必填的寫預設值；一個欄位都沒有的名詞不列。
 */
export function liftInputs(definition: DeepReadonly<CompiledExpression['definition']>, inputs: ExpressionInputs): ExpressionInputs {
	/** `read` 沒有值時是 null；undefined 是主張用不到。 */
	function record(type: RecordType, base: string, keys: readonly string[], read: (name: string) => ExpressionInputScalar | null | undefined): ExpressionInputRecord {
		const result: Record<string, ExpressionInputScalar | ExpressionInputRecord> = {}
		for (const [key, field] of Object.entries(type.fields)) {
			const at = [...keys, key]
			if (isRecordType(field)) {
				if (!field.optional || (read(`${nameOf(base, at)}${MARK}`) ?? null) !== null)
					result[key] = record(field, base, at, read)
				continue
			}
			const value = read(nameOf(base, at))
			if (value !== undefined && value !== null)
				result[key] = value
			else if (!field.optional)
				result[key] = defaultInput(field as ExpressionScalarType) as ExpressionInputScalar
		}
		return result
	}
	const result: Record<string, ExpressionInputValue> = {}
	for (const [name, { type }] of Object.entries(definition.nouns)) {
		if (type.type === 'list') {
			if (Object.hasOwn(inputs, name))
				result[name] = (inputs[name] as readonly ExpressionInputRecord[]).map(row => liftRow(type as DeepReadonly<ExpressionListType>, row, record))
			continue
		}
		if (!isRecordType(type)) {
			if (Object.hasOwn(inputs, name))
				result[name] = inputs[name]!
			continue
		}
		if (!flatten(name, type)
			.some(flat => Object.hasOwn(inputs, flat.name))) {
			continue
		}
		result[name] = type.optional && inputs[`${name}${MARK}`] === null ? null : record(type, name, [], target => inputs[target] as ExpressionInputScalar | null | undefined)
	}
	return result
}
function liftRow(type: DeepReadonly<ExpressionListType>, row: ExpressionInputRecord, record: (type: RecordType, base: string, keys: readonly string[], read: (name: string) => ExpressionInputScalar | null | undefined) => ExpressionInputRecord): ExpressionInputRecord {
	const read = (name: string): ExpressionInputScalar | null => Object.hasOwn(row, name) ? row[name] as ExpressionInputScalar : null
	return Object.fromEntries(Object.entries(type.fields)
		.flatMap(([key, field]) => {
			if (!isRecordType(field))
				return Object.hasOwn(row, key) ? [[key, row[key]!]] : []
			return field.optional && read(`${key}${MARK}`) === null ? [] : [[key, record(field, key, [], read)]]
		}))
}

/** 展開之後的位置換回作者寫的：往下走，取最深的一個有來源的節點。`exact` 是不是作者寫的那個節點本身。 */
export function originOf(lowered: Lowered, path: SourcePath): { readonly path: SourcePath, readonly exact: boolean } {
	const [kind, name] = path
	if (kind === 'nouns' && typeof name === 'string')
		return { path: ['nouns', splitName(name)[0]], exact: false }
	let found: { readonly path: SourcePath, readonly exact: boolean } | undefined
	let at: unknown = lowered.definition
	let depth = 0
	for (const segment of path) {
		at = typeof at === 'object' && at !== null ? (at as Record<string | number, unknown>)[segment] : undefined
		depth++
		const origin = typeof at === 'object' && at !== null ? lowered.origins.get(at) : undefined
		if (origin)
			found = { path: origin.path, exact: origin.exact && depth === path.length }
	}
	if (!found)
		return { path, exact: false }
	// 性質的第二組輸入裡某一筆的欄位：位置是 list 的索引和欄位，不是運算式。
	if (kind === 'properties' && path[2] === 'followUp' && typeof path[4] === 'number')
		return { path: path.flatMap((segment, index): SourcePath => index > 4 && typeof segment === 'string' ? splitName(segment) : [segment]), exact: false }
	return found
}

function sourceOf(source: ExpressionAbsentSource): ExpressionAbsentSource {
	const follow = (keys: readonly string[]): { follow?: readonly string[] } => keys.length > 0 ? { follow: keys } : {}
	if ('list' in source) {
		const [field, ...keys] = splitName(source.field)
		return { list: source.list, field, ...follow(keys) }
	}
	if ('noun' in source) {
		const [noun, ...keys] = splitName(source.noun)
		return { noun, ...follow(keys) }
	}
	const [formula, ...keys] = splitName(source.formula)
	return { formula, ...follow(keys) }
}

/** 核心回報的診斷換成作者寫的位置、來源和名稱。 */
export function liftDiagnostic(lowered: Lowered, issue: ExpressionDiagnostic): ExpressionDiagnostic {
	return { ...issue, path: originOf(lowered, issue.path).path, message: authored(lowered, issue.message), ...(issue.absent ? { absent: sourceOf(issue.absent) } : {}) }
}

/** 一個公式的結果；`read` 是展開之後每個公式的結果。 */
export function liftResult(lowered: Lowered, type: FieldType, formula: string, read: (name: string) => ExpressionItemResult<ExpressionOutputValue>): ExpressionItemResult<ExpressionOutputValue> {
	const whole = read(wholeOf(lowered, formula))
	if (whole.status === 'failed')
		return { status: 'failed', diagnostic: liftDiagnostic(lowered, whole.diagnostic) }
	if (!isRecordType(type) || whole.value.type === 'absent')
		return whole
	// 整筆求得出值時每個欄位都求得出來。
	const value = (name: string): ExpressionOutputValue => (read(name) as { value: ExpressionOutputValue }).value
	const record = (inner: RecordType, keys: readonly string[]): ExpressionOutputValue => {
		const fields: Record<string, ExpressionOutputValue> = {}
		for (const [key, field] of Object.entries(inner.fields)) {
			const at = [...keys, key]
			if (isRecordType(field)) {
				if (!field.optional || value(`${nameOf(formula, at)}${MARK}`).type !== 'absent')
					fields[key] = record(field, at)
				continue
			}
			const item = value(nameOf(formula, at))
			if (item.type !== 'absent')
				fields[key] = item
		}
		return { type: 'record', fields }
	}
	return { status: 'value', value: record(type, []) }
}

/** 求一個公式的值要問展開之後的哪些公式。 */
export function partsOf(lowered: Lowered, formula: string): readonly string[] {
	return lowered.parts.get(formula)
		?.filter(name => !name.endsWith(BODY)) ?? [formula]
}

/** 分支、切換點和 mutant 的分析用的那一份定義：用到 `record` 的是展開之後的，其他的就是原本的。 */
export interface Core {
	readonly compiled: CompiledExpression
	readonly handle: ValidatedExpressionDefinition
	/** 求這個公式或 Predicate 的值要問的名稱。 */
	readonly whole: (kind: 'formulas' | 'predicates', owner: string) => string
	/** 作者寫的這個定義分散在哪些定義裡。 */
	readonly parts: (kind: 'formulas' | 'predicates', owner: string) => readonly string[]
	/** 作者寫的位置；為了展開另外加的節點是 undefined。 */
	readonly origin: (path: SourcePath) => SourcePath | undefined
	readonly inputs: (inputs: ExpressionInputs) => ExpressionInputs
	readonly diagnostics: (diagnostics: readonly ExpressionDiagnostic[]) => readonly ExpressionDiagnostic[]
}

export function coreOf(handle: ValidatedExpressionDefinition, compiled: CompiledExpression): Core {
	const { lowered } = compiled
	if (!lowered)
		return { compiled, handle, whole: (_, owner) => owner, parts: (_, owner) => [owner], origin: path => path, inputs: inputs => inputs, diagnostics: diagnostics => diagnostics }
	return {
		compiled: lowered.compiled,
		handle: loweredHandle(lowered),
		whole: (kind, owner) => kind === 'formulas' ? wholeOf(lowered, owner) : owner,
		parts: (kind, owner) => (kind === 'formulas' ? lowered.parts.get(owner) : undefined) ?? [owner],
		origin: (path) => {
			const origin = originOf(lowered, path)
			return origin.exact ? origin.path : undefined
		},
		inputs: inputs => liftInputs(compiled.definition, inputs),
		diagnostics: diagnostics => diagnostics.map(item => liftDiagnostic(lowered, item)),
	}
}
