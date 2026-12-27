// 用到 `record` 的定義展開之後（lowering.ts），把作者寫的輸入、名稱和展開之後的互相換（D498 (3)）。沒有用到 `record` 的定義不經過這裡。
import type { DeepReadonly, SourcePath } from '../core/types'
import type { CompiledExpression, ValidatedExpressionDefinition } from './definition'
import type { LoweredDefinition } from './lowering'
import type { FieldType, InnerListType, RecordType } from './records'
import type { ExpressionAbsentSource, ExpressionDiagnostic, ExpressionInputRecord, ExpressionInputs, ExpressionInputScalar, ExpressionInputValue, ExpressionItemResult, ExpressionListType, ExpressionOutputValue, ExpressionScalarType } from './types'
import { canonicalDecimal } from '../core/lattice'
import { diagnostic, handleOf } from './definition'
import { shownOutput } from './evaluation'
import { fieldScalar, groupedByOwner, integrityMessage, listType, OWNER } from './lists'
import { BODY, flatten, LIST, MARK, nameOf } from './lowering'
import { closeInputs, closePath, closeResult, closeSource, closeText, ITEM, openInputs } from './open-sets'
import { defaultInput } from './proof'
import { isListType, isOpenSet, isRecordType, listsIn, mayLack, onlyIfOf, walkRecord } from './records'
import { NUMBER } from './shape'
import { UNKNOWN_VALUE } from './unknown'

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
	return name.replace(/#(?:record|body|list)$/, '')
		.split('.') as [string, ...string[]]
}

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function startsWith(path: SourcePath, prefix: SourcePath): boolean {
	return prefix.every((segment, index) => path[index] === segment)
}

/** 展開之後的 list 名詞（`record` 名詞裡的清單，和每一筆裡的清單接成的一份）的每一筆在作者寫的輸入裡的位置。 */
type Places = ReadonlyMap<string, readonly SourcePath[]>

const flattened = new WeakMap<object, Map<string, readonly string[]>>()
/** {@link flatten} 的名稱；同一個位置的只算一次。 */
function namesOf(base: string, type: FieldType, keys: readonly string[]): readonly string[] {
	const name = nameOf(base, keys)
	const known = flattened.get(type) ?? new Map<string, readonly string[]>()
	flattened.set(type, known)
	const names = known.get(name) ?? flatten(base, type, keys)
		.map(flat => flat.name)
	known.set(name, names)
	return names
}

export interface LoweredInputs {
	readonly inputs: unknown
	readonly issues: readonly ExpressionDiagnostic[]
	readonly places: Places
}

/** 一個型別展開成的純量寫到哪裡：名詞，或 list 的一筆。 */
interface Sink {
	readonly write: (name: string, item: unknown) => void
	/** 可以不給的沒有給時寫什麼：名詞要寫 null，list 的欄位省略。 */
	readonly missing: (name: string) => void
	/** 裡面的一份清單；沒有給時 `value` 是 undefined。 */
	readonly list: (name: string, type: InnerListType, value: readonly unknown[] | undefined, path: SourcePath) => void
	/** 裡面的一份清單不知道。 */
	readonly unknown: (name: string, type: InnerListType) => void
}

/**
 * 作者寫的輸入展開成純量的。純量的值不在這裡檢查，照樣交給核心；這裡只檢查 `record` 和裡面的清單那一層（是不是物件、陣列，有沒有多寫或漏寫），`needed` 是一定要給的名詞。
 */
export function lowerInputs(compiled: CompiledExpression, raw: unknown, needed: Iterable<string>): LoweredInputs {
	const { definition, limits, lowered } = compiled
	const opened = lowered?.opened
	return opened ? lowerRecords({ definition: opened.definition, limits }, openInputs(definition, raw), needed) : lowerRecords(compiled, raw, needed)
}
function lowerRecords(compiled: Pick<CompiledExpression, 'definition' | 'limits'>, raw: unknown, needed: Iterable<string>): LoweredInputs {
	const issues: ExpressionDiagnostic[] = []
	const places = new Map<string, SourcePath[]>()
	/** 不知道的清單（{@link UNKNOWN_VALUE}）；每一筆裡面的清單接成一份，有一份不知道就整份不知道。 */
	const unknown = new Set<string>()
	if (!isObject(raw))
		return { inputs: raw, issues, places }
	const inputs: Record<string, unknown> = {}
	const { limits, definition: { nouns } } = compiled
	/** `onlyIf` 的條件成不成立；看的欄位的值本身就不合法時不知道（undefined），那裡另外回報。 */
	function governs(value: Readonly<Record<string, unknown>>, type: RecordType, field: FieldType): boolean | undefined {
		const { key, values } = onlyIfOf(field)!
		const governor = Object.hasOwn(value, key) ? value[key] : undefined
		if (governor === undefined && mayLack(type.fields[key]!))
			return false
		return (type.fields[key] as { readonly values: readonly unknown[] }).values.includes(governor) ? values.includes(governor as string) : undefined
	}
	/** 一筆 `record` 的每個欄位。 */
	function fields(value: Readonly<Record<string, unknown>>, type: RecordType, base: string, keys: readonly string[], path: SourcePath, sink: Sink): void {
		for (const key of Object.keys(value)) {
			if (!Object.hasOwn(type.fields, key))
				issues.push(diagnostic('INPUT_UNEXPECTED', [...path, key], `Unknown field ${JSON.stringify(key)}`))
		}
		for (const [key, field] of Object.entries(type.fields)) {
			const condition = onlyIfOf(field)
			if (condition) {
				const holds = governs(value, type, field)
				const when = `${condition.key} is ${condition.values.join(' or ')}`
				if (holds === false && Object.hasOwn(value, key)) {
					issues.push(diagnostic('INPUT_UNEXPECTED', [...path, key], `${key} is given only when ${when}`))
					continue
				}
				if (holds && !Object.hasOwn(value, key)) {
					issues.push(diagnostic('INPUT_MISSING', [...path, key], `Missing field ${key}: it is required when ${when}`))
					continue
				}
			}
			if (Object.hasOwn(value, key))
				given(value[key], field, base, [...keys, key], [...path, key], sink)
			else if (mayLack(field))
				absent(field, base, [...keys, key], [...path, key], sink)
			else
				issues.push(diagnostic('INPUT_MISSING', [...path, key], `Missing field ${key}`))
		}
	}
	function absent(type: FieldType, base: string, keys: readonly string[], path: SourcePath, sink: Sink): void {
		namesOf(base, type, keys)
			.forEach(name => sink.missing(name))
		if (isListType(type))
			return sink.list(nameOf(base, keys), type, undefined, path)
		if (isRecordType(type)) {
			listsIn(type.fields, keys)
				.forEach(([at, list]) => sink.list(nameOf(base, at), list, undefined, path))
		}
	}
	/** 整個不知道：展開成的每一個值都不知道。 */
	function unknownAt(type: FieldType, base: string, keys: readonly string[], sink: Sink): void {
		namesOf(base, type, keys)
			.forEach(name => sink.write(name, UNKNOWN_VALUE))
		const lists = isListType(type) ? [[keys, type] as const] : isRecordType(type) ? listsIn(type.fields, keys) : []
		lists.forEach(([at, list]) => sink.unknown(nameOf(base, at), list))
	}
	/** 這份清單和它的每一筆裡面的清單。 */
	function unknownList(target: string, type: DeepReadonly<ExpressionListType>): void {
		unknown.add(target)
		for (const [keys, inner] of listsIn(type.fields as Readonly<Record<string, FieldType>>))
			unknownList(nameOf(target, keys), inner)
	}
	function given(value: unknown, type: FieldType, base: string, keys: readonly string[], path: SourcePath, sink: Sink): void {
		const name = nameOf(base, keys)
		if (value === UNKNOWN_VALUE)
			return unknownAt(type, base, keys, sink)
		if (isListType(type)) {
			if (!Array.isArray(value))
				return void issues.push(diagnostic('INPUT_INVALID', path, 'Expected a list'))
			const limit = Math.min(type.maxItems ?? Number.POSITIVE_INFINITY, limits.maxListItems)
			if (value.length > limit)
				return void issues.push(diagnostic(value.length > limits.maxListItems ? 'EVALUATION_LIMIT' : 'INPUT_OUT_OF_RANGE', path, `Expected at most ${limit} items`, value.length > limits.maxListItems ? 'incomplete' : 'error'))
			sink.write(`${name}${LIST}`, name)
			return sink.list(name, type, value, path)
		}
		// 欄位沒有值是省略，不是 null；換成 undefined，核心就會照型別回報（名詞的 null 是合法的）。
		if (!isRecordType(type))
			return sink.write(name, value === null ? undefined : value)
		if (!isObject(value))
			return void issues.push(diagnostic('INPUT_INVALID', path, 'Expected an object'))
		if (mayLack(type))
			sink.write(`${name}${MARK}`, 'given')
		fields(value, type, base, keys, path, sink)
	}
	/** 每一筆裡面的清單接成的每一份先備好：外面一筆都沒有時也是空的一份，不是沒有給。 */
	function prepare(target: string, type: DeepReadonly<ExpressionListType>): void {
		for (const [keys, inner] of listsIn(type.fields as Readonly<Record<string, FieldType>>)) {
			inputs[nameOf(target, keys)] = []
			prepare(nameOf(target, keys), inner)
		}
	}
	/** 一份清單的每一筆展開；`target` 是它展開之後的名稱，`before` 是接成一份時前面已經有幾筆。每一筆裡面的清單接進 `target.欄位`，寫明屬於第幾筆。 */
	function rows(target: string, type: DeepReadonly<ExpressionListType>, value: readonly unknown[], path: SourcePath, before = 0): readonly unknown[] {
		return value.map((entry, index) => {
			if (!isObject(entry))
				return entry
			const row: Record<string, unknown> = {}
			const at: SourcePath = [...path, index]
			fields(entry, { type: 'record', fields: type.fields }, '', [], at, {
				// 名稱從欄位開始；清單的代號是它的名稱，也一樣。
				write: (name, cell) => void (row[name.slice(1)] = name.endsWith(LIST) && cell !== UNKNOWN_VALUE ? (cell as string).slice(1) : cell),
				missing: () => {},
				unknown: (name, inner) => unknownList(`${target}${name}`, inner),
				list: (name, inner, items = [], where) => {
					sameIdentity(inner, items, where)
					pool(`${target}${name}`, inner, items, where, before + index)
				},
			})
			return row
		})
	}
	/** 接成一份之後的筆數也有上限：每一份各自沒有超過，合起來還是可能很多。 */
	const full = new Set<string>()
	function pool(name: string, type: InnerListType, items: readonly unknown[], path: SourcePath, owner: number): void {
		const known = places.get(name) ?? []
		places.set(name, known)
		if (full.has(name))
			return
		if (known.length + items.length > limits.maxListItems) {
			full.add(name)
			return void issues.push(diagnostic('EVALUATION_LIMIT', path, `The lists of this field hold more than ${limits.maxListItems} items in total`, 'incomplete'))
		}
		const before = known.length
		for (const index of items.keys())
			known.push([...path, index])
		for (const row of rows(name, type, items, path, before))
			(inputs[name] as unknown[]).push(isObject(row) ? { ...row, [OWNER]: String(owner) } : row)
	}
	/** 識別值在自己的那一份裡不重複；接成一份之後核心看不出來。整數照數學上的值比；文字和 enum 的 `1.1`、`1.10` 是兩個值。 */
	function sameIdentity({ identity, fields }: InnerListType, items: readonly unknown[], path: SourcePath): void {
		if (identity === undefined)
			return
		const numeric = fields[identity]?.type === 'integer'
		const seen = new Map<string, number>()
		for (const [index, item] of items.entries()) {
			const value = isObject(item) ? item[identity] : undefined
			if (typeof value !== 'string')
				continue
			const key = numeric && NUMBER.test(value) ? canonicalDecimal(value) : value
			const first = seen.get(key)
			if (first === undefined)
				seen.set(key, index)
			else
				issues.push(diagnostic('INPUT_INVALID', [...path, index, identity], integrityMessage({ kind: 'duplicate', list: '', index, field: identity, key, other: first })))
		}
	}

	for (const key of Object.keys(raw)) {
		if (!Object.hasOwn(nouns, key))
			issues.push(diagnostic('INPUT_UNEXPECTED', [key], `Unknown noun ${JSON.stringify(key)}`))
	}
	const wanted = new Set(needed)
	const top: Sink = {
		write: (name, item) => void (inputs[name] = item),
		missing: name => void (inputs[name] = null),
		unknown: unknownList,
		list: (name, type, items = [], path) => {
			places.set(name, items.map((_, index): SourcePath => [...path, index]))
			prepare(name, type)
			inputs[name] = rows(name, type, items, path)
		},
	}
	for (const [name, { type }] of Object.entries(nouns)) {
		if (!Object.hasOwn(raw, name)) {
			if (wanted.has(name))
				issues.push(diagnostic('INPUT_MISSING', [name], `Missing value for ${name}`))
			continue
		}
		const value = raw[name]
		if (type.type !== 'list') {
			if (!isRecordType(type))
				inputs[name] = value
			else if (value === null && type.optional)
				absent(type, name, [], [name], top)
			else
				given(value, type, name, [], [name], top)
			continue
		}
		// 不是 list 的、太長的和不是物件的筆原樣交給核心回報。
		const plain = !Object.values(type.fields)
			.some(field => isRecordType(field) || isListType(field) || field.onlyIf !== undefined)
		if (!plain)
			prepare(name, type)
		if (value === UNKNOWN_VALUE)
			unknownList(name, type)
		inputs[name] = plain || !Array.isArray(value) || value.length > limits.maxListItems ? value : rows(name, type, value, [name])
	}
	for (const name of unknown)
		inputs[name] = UNKNOWN_VALUE
	return { inputs, issues, places }
}

/** 核心回報的一個輸入位置（名詞、第幾筆、欄位）換成作者寫的。 */
function placeOf(places: Places, [noun, index, field]: SourcePath): SourcePath {
	const row = typeof index === 'number' ? places.get(noun as string)?.[index] : undefined
	return [...row ?? [...typeof noun === 'string' ? splitName(noun) : [], ...index === undefined ? [] : [index]], ...typeof field === 'string' ? splitName(field) : []]
}

/** 核心回報的輸入診斷換成作者寫的位置，和 {@link lowerInputs} 的合起來；同一個位置已經回報過的不再報一次。 */
export function inputIssues(lowered: Lowered, { issues: own, places }: LoweredInputs, core: readonly ExpressionDiagnostic[]): readonly ExpressionDiagnostic[] {
	const all = [
		...own,
		...core.map(issue => ({ ...issue, path: placeOf(places, issue.path), message: authored(lowered, issue.message) }))
			.filter(issue => !own.some(item => startsWith(issue.path, item.path))),
	]
	return lowered.opened ? all.map(issue => closed(lowered, issue)) : all
}
/** 位置和訊息裡改寫集合另外加的名稱不列（open-sets.ts）。 */
function closed(lowered: Lowered, issue: ExpressionDiagnostic): ExpressionDiagnostic {
	if (!lowered.opened)
		return issue
	// 集合也是清單，要說的是作者寫的集合。
	const message = issue.message.replace(/^The list (\S+) has no maxItems, so sums over it cannot be expanded$/, (whole, name: string) => {
		const type = lowered.definition.nouns[name]?.type as FieldType | undefined
		return type && isListType(type) && Object.hasOwn(type.fields, ITEM) ? `The set ${name} has no maxItems, so it cannot be expanded` : whole
	})
	return closeSource({ ...issue, path: closePath(issue.path), message: closeText(message) })
}

/** 位置已經是作者寫的診斷，裡面為了集合改寫的名稱換回來。 */
export function closeIssue(compiled: CompiledExpression, issue: ExpressionDiagnostic): ExpressionDiagnostic {
	return compiled.lowered ? closed(compiled.lowered, issue) : issue
}

/** 性質的第二組輸入的診斷：指到裡面的清單的某一筆時，換成作者寫的位置。 */
export function followUpIssue(lowered: Lowered, { places }: LoweredInputs, issue: ExpressionDiagnostic): ExpressionDiagnostic {
	const { path } = issue
	return path[2] === 'followUp' && typeof path[4] === 'number' && places.has(path[3] as string)
		? closed(lowered, { ...issue, path: [...path.slice(0, 3), ...placeOf(places, path.slice(3))], message: authored(lowered, issue.message) })
		: liftDiagnostic(lowered, issue)
}

/** 訊息裡展開之後的名稱換回來。 */
function authored(lowered: Lowered, message: string): string {
	const { nouns, formulas } = lowered.definition
	// `followUp` 整份的新內容是清單公式 `#next.<性質>.<名詞>`（edits.ts、open-sets.ts），作者寫的是那個名詞。
	return message.replace(/#next\.\w+\./g, '')
		.replace(/([\w.-]+)#(?:record|body|list)/g, (whole, name: string) => Object.hasOwn(nouns, whole) || Object.hasOwn(formulas ?? {}, whole) || isField(lowered, whole) ? name : whole)
}
/** list 名詞的欄位，或寫成 `公式.欄位` 的清單公式的欄位。 */
function isField(lowered: Lowered, name: string): boolean {
	const [formula, ...rest] = name.split('.')
	const type = listType(lowered.definition, formula!)
	return Object.values(lowered.definition.nouns)
		.some(({ type }) => type.type === 'list' && Object.hasOwn(type.fields, name)) || (type !== undefined && Object.hasOwn(type.fields, rest.join('.')))
}

/**
 * 展開之後的一組輸入換回作者寫的。只有一部分欄位的 `record`（主張用不到其他的）補成合法的一筆：可以不給的省略，必填的寫預設值；一個欄位都沒有的名詞不列。
 *
 * 每一筆裡面的清單照 `#owner` 分回原本的那一筆；主張用不到的寫成空的。
 */
export function liftInputs({ definition, lowered }: CompiledExpression, inputs: ExpressionInputs): ExpressionInputs {
	return lowered?.opened ? closeInputs(definition, liftRecords(lowered.opened.definition, inputs)) : liftRecords(definition, inputs)
}
function liftRecords(definition: DeepReadonly<CompiledExpression['definition']>, inputs: ExpressionInputs): ExpressionInputs {
	/** 接成一份的清單，每一筆和它在那一份裡的位置，照屬於外面的第幾筆分開；同一份只分一次。 */
	type Placed = readonly [number, ExpressionInputRecord]
	const pools = new Map<string, ReadonlyMap<number, readonly Placed[]>>()
	const isUnknown = (value: unknown): boolean => value === UNKNOWN_VALUE
	const pooled = (name: string, owner: number): readonly Placed[] => {
		const groups = pools.get(name) ?? groupedByOwner([...((inputs[name] ?? []) as readonly ExpressionInputRecord[]).entries()], ([, row]) => Number(row[OWNER]))
		pools.set(name, groups)
		return groups.get(owner) ?? []
	}
	type Read = (name: string) => ExpressionInputScalar | null | undefined
	type Lists = (name: string, type: InnerListType, keys: readonly string[]) => readonly ExpressionInputRecord[] | undefined
	/** `read` 沒有值時是 null；undefined 是主張用不到。`lists` 是裡面的一份清單，undefined 也是用不到。 */
	function record(type: RecordType, base: string, keys: readonly string[], read: Read, lists: Lists): ExpressionInputRecord {
		const result: Record<string, ExpressionInputRecord[string]> = {}
		/** `onlyIf` 看的欄位先填：主張用不到、所以是補上的時候，有沒有值照補上的那個值看。 */
		const filled = new Set<string>()
		const needed = (field: FieldType): boolean => {
			const condition = onlyIfOf(field)
			if (!condition)
				return !field.optional
			fill(condition.key)
			return condition.values.includes(result[condition.key] as string)
		}
		function fill(key: string): void {
			if (filled.has(key))
				return
			filled.add(key)
			const field = type.fields[key]!
			const at = [...keys, key]
			const name = nameOf(base, at)
			if (isRecordType(field)) {
				if (isUnknown(read(`${name}${MARK}`)))
					result[key] = UNKNOWN_VALUE as never
				else if (needed(field) || (read(`${name}${MARK}`) ?? null) !== null)
					result[key] = record(field, base, at, read, lists)
				return
			}
			if (isListType(field)) {
				const mark = read(`${name}${LIST}`)
				if (isUnknown(mark))
					return void (result[key] = UNKNOWN_VALUE as never)
				const items = mark === null || (field.onlyIf && !mark && !needed(field)) ? undefined : lists(name, field, at)
				if (items || mark || needed(field))
					result[key] = items ?? []
				return
			}
			const value = read(name)
			if (value !== undefined && value !== null)
				result[key] = value
			else if (needed(field))
				result[key] = defaultInput(field as ExpressionScalarType) as ExpressionInputScalar
		}
		Object.keys(type.fields)
			.forEach(fill)
		// 照宣告的順序寫，和先填哪一個無關。
		return Object.fromEntries(Object.keys(type.fields)
			.flatMap(key => Object.hasOwn(result, key) ? [[key, result[key]!]] : []))
	}
	/** 一份清單的每一筆；`name` 是它展開之後的名稱。 */
	const rows = (type: DeepReadonly<ExpressionListType>, items: Iterable<Placed>, name: string): readonly ExpressionInputRecord[] =>
		[...items].map(([index, row]) => {
			const read = (name: string): ExpressionInputScalar | null => Object.hasOwn(row, name) ? row[name] as ExpressionInputScalar : null
			return Object.fromEntries(Object.entries(type.fields)
				.flatMap(([key, field]) => {
					if (!isRecordType(field) && !isListType(field))
						return Object.hasOwn(row, key) ? [[key, row[key]!]] : []
					if (read(`${key}${isListType(field) ? LIST : MARK}`) === null && mayLack(field))
						return []
					if (isUnknown(read(`${key}${isListType(field) ? LIST : MARK}`)))
						return [[key, UNKNOWN_VALUE as never]]
					const inner = (list: InnerListType, keys: readonly string[]): readonly ExpressionInputRecord[] => {
						const target = nameOf(name, keys)
						if (isUnknown(inputs[target]))
							return UNKNOWN_VALUE as never
						return rows(list, pooled(target, index), target)
					}
					return [[key, isListType(field) ? inner(field, [key]) : record(field, key, [], read, (_, list, keys) => inner(list, [key, ...keys]))]]
				}))
		})
	const result: Record<string, ExpressionInputValue> = {}
	for (const [name, { type }] of Object.entries(definition.nouns)) {
		if (type.type === 'list') {
			if (Object.hasOwn(inputs, name))
				result[name] = isUnknown(inputs[name]) ? inputs[name]! : rows(type, (inputs[name] as readonly ExpressionInputRecord[]).entries(), name)
			continue
		}
		if (!isRecordType(type)) {
			if (Object.hasOwn(inputs, name))
				result[name] = inputs[name]!
			continue
		}
		if (![...flatten(name, type)
			.map(flat => flat.name), ...listsIn(type.fields)
			.map(([keys]) => nameOf(name, keys))].some(target => Object.hasOwn(inputs, target))) {
			continue
		}
		result[name] = type.optional && (inputs[`${name}${MARK}`] === null || isUnknown(inputs[`${name}${MARK}`]))
			? inputs[`${name}${MARK}`]!
			: record(type, name, [], target => inputs[target] as ExpressionInputScalar | null | undefined, (target, list) => isUnknown(inputs[target]) ? UNKNOWN_VALUE as never : Object.hasOwn(inputs, target) ? rows(list, (inputs[target] as readonly ExpressionInputRecord[]).entries(), target) : undefined)
	}
	return result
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

function sourceOf(lowered: Lowered, source: ExpressionAbsentSource): ExpressionAbsentSource {
	const follow = (keys: readonly string[]): { follow?: readonly string[] } => keys.length > 0 ? { follow: keys } : {}
	const listOf = (name: string): string | { noun: string, follow: readonly string[] } => {
		const [noun, ...inside] = splitName(name)
		return inside.length > 0 ? { noun, follow: inside } : noun
	}
	if ('first' in source)
		return { first: Object.hasOwn(lowered.definition.formulas ?? {}, source.first as string) ? { formula: source.first as string } : listOf(source.first as string) }
	if ('list' in source) {
		const [field, ...keys] = splitName(source.field)
		return { list: listOf(source.list as string), field, ...follow(keys) }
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
	return closed(lowered, { ...issue, path: originOf(lowered, issue.path).path, message: authored(lowered, issue.message), ...(issue.absent ? { absent: sourceOf(lowered, issue.absent) } : {}) })
}

type ListOutput = Extract<ExpressionOutputValue, { type: 'list' }>
type RecordOutput = Extract<ExpressionOutputValue, { type: 'record' }>
/** 一組作者寫的輸入（已經檢查過）裡的一份清單，寫成結果的格式；`name` 是代號的值（`orders`、`order.lines`）。 */
export function listOutputs(compiled: CompiledExpression, given: unknown): (name: string) => ListOutput {
	const opened = compiled.lowered?.opened
	const definition = opened?.definition ?? compiled.definition
	// 大多數的結果沒有清單，要用到時才換。
	let raw: unknown
	const known = new Map<string, ListOutput>()
	const items = (type: DeepReadonly<ExpressionListType>, value: unknown): ListOutput => {
		// 三值的求值：這份清單或它的值不知道（recorded.ts 接住）。
		if (value === UNKNOWN_VALUE)
			throw UNKNOWN_VALUE
		return { type: 'list', items: (value as readonly unknown[]).map(row => record(type.fields, row)) }
	}
	function record(fields: RecordType['fields'], value: unknown): Extract<ExpressionOutputValue, { type: 'record' }> {
		const row = value as Readonly<Record<string, unknown>>
		if (Object.values(row)
			.includes(UNKNOWN_VALUE)) {
			throw UNKNOWN_VALUE
		}
		return { type: 'record', fields: Object.fromEntries(Object.entries(fields)
			.filter(([key]) => Object.hasOwn(row, key))
			.map(([key, field]) => [key, isListType(field) ? items(field, row[key]) : isRecordType(field) ? record(field.fields, row[key]) : shownOutput(fieldScalar(definition, field), row[key])])) }
	}
	return (name) => {
		const [noun, ...keys] = splitName(name)
		const { type } = definition.nouns[noun]!
		raw ??= opened ? openInputs(compiled.definition, given) : given
		const found = known.get(name) ?? items(
			(type.type === 'list' ? type : (walkRecord(type as FieldType, keys) as { type: InnerListType }).type),
			keys.reduce((value: unknown, key) => (value as Readonly<Record<string, unknown>>)[key], (raw as Readonly<Record<string, unknown>>)[noun]),
		)
		known.set(name, found)
		return found
	}
}

/** 一個公式的結果，換回作者寫的型別。 */
export function liftFormula(compiled: CompiledExpression, lowered: Lowered, formula: string, read: (name: string) => ExpressionItemResult<ExpressionOutputValue>, lists: (name: string) => ListOutput): ExpressionItemResult<ExpressionOutputValue> {
	const type = compiled.definition.formulas![formula]!.type as FieldType
	const { opened } = lowered
	if (!opened)
		return liftResult(lowered, type, formula, read, lists)
	if (isOpenSet(type)) {
		// 可以不給的先看有沒有給，內容另外是一個清單公式。
		const whole = read(wholeOf(lowered, formula))
		return whole.status === 'failed' ? { status: 'failed', diagnostic: liftDiagnostic(lowered, whole.diagnostic) } : closeResult(compiled.definition, type, whole.value.type === 'absent' ? whole : read(formula))
	}
	return closeResult(compiled.definition, type, liftResult(lowered, opened.definition.formulas![formula]!.type as FieldType, formula, read, lists))
}

/** 一個公式的結果；`read` 是展開之後每個公式的結果，`lists` 是代號指的那一份清單。 */
function liftResult(lowered: Lowered, type: FieldType, formula: string, read: (name: string) => ExpressionItemResult<ExpressionOutputValue>, lists: (name: string) => ListOutput): ExpressionItemResult<ExpressionOutputValue> {
	const whole = read(wholeOf(lowered, formula))
	if (whole.status === 'failed')
		return { status: 'failed', diagnostic: liftDiagnostic(lowered, whole.diagnostic) }
	/** `value` 讀展開之後的一個欄位，沒有值的是 `absent`。 */
	const record = (inner: Pick<RecordType, 'fields'>, value: (name: string) => ExpressionOutputValue, name: (keys: readonly string[]) => string, keys: readonly string[] = []): RecordOutput => {
		// 集合的內容是這個公式自己的清單公式（open-sets.ts）。
		const items = (at: readonly string[], source: string): ListOutput => lowered.parts.get(formula)
			?.includes(name(at))
			? value(name(at)) as ListOutput
			: lists(source)
		const fields: Record<string, ExpressionOutputValue> = {}
		for (const [key, field] of Object.entries(inner.fields)) {
			const at = [...keys, key]
			if (isRecordType(field)) {
				if (!mayLack(field) || value(`${name(at)}${MARK}`).type !== 'absent')
					fields[key] = record(field, value, name, at)
				continue
			}
			const item = value(`${name(at)}${isListType(field) ? LIST : ''}`)
			if (item.type !== 'absent')
				fields[key] = isListType(field) ? items(at, (item as Extract<ExpressionOutputValue, { type: 'enum' }>).value) : item
		}
		return { type: 'record', fields }
	}
	if (isListType(type)) {
		// 清單公式的每一筆，欄位的名稱從這一筆開始。
		const items = (whole.value as ListOutput).items.map(row => record(type, name => Object.hasOwn(row.fields, name) ? row.fields[name]! : { type: 'absent' }, keys => keys.join('.')))
		return { status: 'value', value: { type: 'list', items } }
	}
	if (!isRecordType(type) || whole.value.type === 'absent')
		return whole
	// 整筆求得出值時每個欄位都求得出來。
	return { status: 'value', value: record(type, name => (read(name) as { value: ExpressionOutputValue }).value, keys => nameOf(formula, keys)) }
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
		inputs: inputs => liftInputs(compiled, inputs),
		diagnostics: diagnostics => diagnostics.map(item => liftDiagnostic(lowered, item)),
	}
}
