// `record` 和裡面的清單（D498 (3)、D508）的對照：照 docs/expression/wire-format.md 的語意直接對巢狀的值求值，不展開，也不用 src 的任何程式。給 records.unit.test.ts 拿隨機的定義和輸入，跟求值、
// 證明、抽樣、值域、分支和 mutant 的結果比。只收這裡的產生器會寫出來的運算。
import type { ExpressionDefinition, ExpressionFieldType, ExpressionListMap, ExpressionListSource, ExpressionListType, ExpressionNode, ExpressionOptional, ExpressionPredicate, ExpressionRecordType, ExpressionScalarType } from '../../../src/expression/types'
import type { Random } from './optional-values'

/** 一個值；null 是沒有值，集合是排好的陣列。整數直接用 number。求不出值的欄位先放著 {@link Failed}，要用到整筆時才算失敗。 */
export type Value = number | string | boolean | null | readonly string[] | RecordValue | Items
/** 一整份清單當成一個值。 */
export class Items {
	constructor(readonly rows: readonly Row[]) {}
}
export interface RecordValue { readonly [field: string]: Value | Failed }
export type Row = Readonly<Record<string, Value>>
export type Inputs = Readonly<Record<string, Value | readonly Row[]>>

type Code = 'VALUE_ABSENT' | 'DIVISION_BY_ZERO' | 'RESULT_OUT_OF_RANGE' | 'DISCARDED'
/** 求不出值，和同時發生的每一種原因：回報哪一個由求值決定，但一定是其中一個。 */
export class Failed extends Error {
	readonly codes: ReadonlySet<Code>
	constructor(...codes: Code[]) {
		super(codes.join(' '))
		this.codes = new Set(codes)
	}
}
/** `onlyIf` 的條件不成立卻有值。 */
class Misplaced extends Failed {}
function together(failures: readonly Failed[]): void {
	if (failures.length > 0)
		throw new Failed(...failures.flatMap(item => [...item.codes]))
}
export function attempt<T>(run: () => T): T | Failed {
	try {
		return run()
	}
	catch (error) {
		if (error instanceof Failed)
			return error
		throw error
	}
}

function isRecord(value: unknown): value is RecordValue {
	return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Failed) && !(value instanceof Items)
}
function failuresIn(value: Value | Failed): Failed[] {
	return value instanceof Failed
		? [value]
		: isRecord(value)
			? Object.values(value)
					.flatMap(failuresIn)
			: []
}
/** 整筆都要求得出值。 */
function whole(value: Value): Value {
	together(failuresIn(value))
	return value
}

type Fields = Readonly<Record<string, ExpressionFieldType>>
function identityOf(definition: ExpressionDefinition, list: string): ExpressionScalarType {
	const target = definition.nouns[list]!.type as ExpressionListType
	return target.fields[target.identity!] as ExpressionScalarType
}

/** `onlyIf` 的條件成不成立；沒有 `onlyIf` 時是 undefined，看的欄位求不出值時是那個失敗。 */
function condition(field: ExpressionFieldType, row: RecordValue): boolean | Failed | undefined {
	const [entry] = Object.entries(field.onlyIf ?? {})
	if (!entry)
		return undefined
	const governor = row[entry[0]] ?? null
	return governor instanceof Failed ? governor : governor !== null && entry[1].includes(governor as string)
}
/** 一筆的每個欄位；`onlyIf` 的條件成立時必填，不成立時不能有值。 */
function rowMisfits(definition: ExpressionDefinition, fields: Fields, row: RecordValue, outside: Code): Failed[] {
	return Object.entries(fields)
		.flatMap(([key, field]) => {
			const value = row[key] ?? null
			const holds = condition(field, row)
			if (holds === undefined || value instanceof Failed)
				return misfits(definition, field, value, outside)
			if (holds instanceof Failed)
				return [holds]
			return value === null
				? holds ? [new Failed('VALUE_ABSENT')] : []
				: [...misfits(definition, field, value, outside), ...(holds ? [] : [new Misplaced(outside)])]
		})
}

/** 放進宣告的型別時的失敗：必填的沒有值，或值不在範圍裡。 */
function misfits(definition: ExpressionDefinition, type: ExpressionFieldType, value: Value | Failed, outside: Code): Failed[] {
	if (value instanceof Failed)
		return [value]
	if (value === null)
		return type.optional ? [] : [new Failed('VALUE_ABSENT')]
	if (type.type === 'record')
		return rowMisfits(definition, type.fields, value as RecordValue, outside)
	if (type.type === 'list')
		return listFits(definition, type, (value as Items).rows) ? [] : [new Failed(outside)]
	// 產生器的集合都是 enum 值的。
	return belongs(type.type === 'ref' ? identityOf(definition, type.list) : type as ExpressionScalarType, value) ? [] : [new Failed(outside)]
}
function listFits(definition: ExpressionDefinition, type: ExpressionListType, rows: readonly Row[]): boolean {
	return rows.length <= type.maxItems!
		&& (type.identity === undefined || new Set(rows.map(row => row[type.identity!])).size === rows.length)
		&& rows.every(row => rowMisfits(definition, type.fields, row, 'DISCARDED').length === 0)
}
function belongs(type: ExpressionScalarType, value: Value): boolean {
	if (type.type === 'boolean')
		return typeof value === 'boolean'
	if (type.type === 'enum')
		return type.values.includes(value as string)
	if (type.type === 'set')
		return (value as readonly string[]).every(item => type.values.includes(item))
	if (type.type === 'text')
		return typeof value === 'string' && (type.maxLength === undefined || value.length <= type.maxLength)
	const { min, max } = type as { min?: string, max?: string }
	return typeof value === 'number' && (min === undefined || value >= Number(min)) && (max === undefined || value <= Number(max))
}
/** 只留型別裡有的欄位，沒有值的補 null。 */
function shaped(type: ExpressionFieldType, value: Value): Value {
	return type.type !== 'record' || value === null
		? value
		: Object.fromEntries(Object.entries(type.fields)
				.map(([key, field]) => [key, shaped(field, ((value as RecordValue)[key] ?? null) as Value)]))
}

/** 裡面每一個有值的 ref。 */
function refsIn(type: ExpressionFieldType, value: Value): (readonly [string, Value])[] {
	if (value === null)
		return []
	if (type.type === 'list')
		return (value as Items).rows.flatMap(row => refsIn({ type: 'record', fields: type.fields }, row))
	return type.type === 'ref'
		? [[type.list, value]]
		: type.type === 'record'
			? Object.entries(type.fields)
					.flatMap(([key, field]) => refsIn(field, ((value as RecordValue)[key] ?? null) as Value))
			: []
}

/** 一組輸入合不合法。 */
export function legal(definition: ExpressionDefinition, inputs: Inputs): boolean {
	return Object.entries(definition.nouns)
		.every(([name, { type }]) => {
			const value = (type.type === 'list' ? new Items(inputs[name] as readonly Row[]) : inputs[name]) as Value
			return misfits(definition, type, value, 'DISCARDED').length === 0 && refsIn(type, value)
				.every(([list, id]) => (inputs[list] as readonly Row[]).some(other => other[(definition.nouns[list]!.type as ExpressionListType).identity!] === id))
		})
}

interface Item { readonly row: Row, readonly type: ExpressionListType, readonly as?: string | undefined, readonly outer?: Item | undefined }
/** `{ field, of }` 讀的那一筆：沒有寫 `of` 時是最裡面的。 */
function readOf(of: string | undefined, item: Item): Item {
	return of === undefined || item.as === of ? item : readOf(of, item.outer!)
}
export interface Evaluated {
	readonly formula: (name: string) => Value
	readonly predicate: (name: string) => boolean
	readonly truth: (predicate: ExpressionPredicate, item?: Item) => boolean
	readonly node: (node: ExpressionNode, item?: Item) => Value
}

/** 兩個值相同；`record` 逐欄比，兩邊都沒有值也算相同；清單連順序一起比。 */
export function same(a: Value, b: Value): boolean {
	if (a instanceof Items && b instanceof Items)
		return a.rows.length === b.rows.length && a.rows.every((row, index) => same(row, b.rows[index]!))
	if (isRecord(a) && isRecord(b)) {
		return Object.keys({ ...a, ...b })
			.every(key => same((a[key] ?? null) as Value, (b[key] ?? null) as Value))
	}
	return Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every(item => b.includes(item)) : a === b
}

export function evaluator(definition: ExpressionDefinition, inputs: Inputs, next?: Evaluated): Evaluated {
	const given = (value: ExpressionNode, item?: Item): Exclude<Value, null> => {
		const found = whole(node(value, item))
		if (found === null)
			throw new Failed('VALUE_ABSENT')
		return found
	}
	const nounOf = (name: string): Value => definition.nouns[name]!.type.type === 'list' ? new Items(inputs[name] as readonly Row[]) : inputs[name] as Value
	/** 往 `record` 裡面走：那一筆沒有值時求不出值。 */
	const step = (value: Value, key: string): Value => {
		if (value === null)
			throw new Failed('VALUE_ABSENT')
		const found = (value as RecordValue)[key] ?? null
		if (found instanceof Failed)
			throw found
		return found
	}
	function every<T>({ list, as }: { readonly list: ExpressionListSource, readonly as?: string }, outer: Item | undefined, each: (item: Item) => T): T[] {
		if (typeof list !== 'string' && 'formula' in list)
			throw new Error('List formulas have their own oracle (list-formulas-comparison.unit.test.ts)')
		const own = typeof list !== 'string' && 'field' in list ? readOf(list.of, outer!) : undefined
		const follow = typeof list === 'string' ? [] : 'field' in list ? [list.field, ...list.follow ?? []] : list.follow
		const name = typeof list === 'string' ? list : 'field' in list ? '' : list.noun
		const found = follow.reduce(step, own ? own.row as RecordValue : nounOf(name))
		if (found === null)
			throw new Failed('VALUE_ABSENT')
		const type = follow.reduce<ExpressionFieldType>((at, key) => (at as { fields: Fields }).fields[key]!, own ? own.type : definition.nouns[name]!.type) as ExpressionListType
		const results = (found as Items).rows.map(row => attempt(() => each({ row, type, as, outer })))
		together(results.filter(item => item instanceof Failed))
		return results as T[]
	}
	function node(value: ExpressionNode, item?: Item): Value {
		if ('absent' in value)
			return null
		if ('literal' in value) {
			const { literal } = value
			return literal.type === 'integer' ? Number(literal.value) : literal.type === 'set' ? [...literal.values].sort() : (literal as { value: string | boolean }).value
		}
		if ('noun' in value)
			return value.run ? next!.node({ noun: value.noun, ...(value.follow ? { follow: value.follow } : {}) }) : (value.follow ?? []).reduce(step, nounOf(value.noun))
		if ('formula' in value)
			return (value.follow ?? []).reduce(step, value.run ? next!.formula(value.formula) : formula(value.formula))
		if ('field' in value) {
			const from = readOf(value.of, item!)
			let type: ExpressionFieldType = from.type.fields[value.field]!
			let found: Value = (from.row[value.field] ?? null) as Value
			for (const key of value.follow ?? []) {
				if (found === null)
					throw new Failed('VALUE_ABSENT')
				let fields: Fields
				if (type.type === 'ref') {
					const { list } = type
					const target = definition.nouns[list]!.type as ExpressionListType
					found = (inputs[list] as readonly Row[]).find(other => other[target.identity!] === found)!
					fields = target.fields
				}
				else {
					fields = (type as { fields: Fields }).fields
				}
				found = step(found, key)
				type = fields[key]!
			}
			return found
		}
		if ('record' in value) {
			return Object.fromEntries(Object.entries(value.record)
				.map(([key, field]) => [key, attempt(() => node(field, item))]))
		}
		if ('position' in value)
			throw new Error('the oracle does not know positions')
		switch (value.op) {
			case 'add':
				return (given(value.args[0], item) as number) + (given(value.args[1], item) as number)
			case 'sub':
				return (given(value.args[0], item) as number) - (given(value.args[1], item) as number)
			case 'div': {
				const [a, b] = [given(value.args[0], item) as number, given(value.args[1], item) as number]
				if (b === 0)
					throw new Failed('DIVISION_BY_ZERO')
				return Math.trunc(a / b) + 0
			}
			case 'union':
				return [...new Set([...given(value.args[0], item) as readonly string[], ...given(value.args[1], item) as readonly string[]])].sort()
			case 'if':
				return node(truth(value.condition, item) ? value.then : value.else, item)
			case 'coalesce': {
				for (const arg of value.args) {
					// 後面的只有前面整筆求得出、而且沒有值時才看。
					const found = node(arg, item)
					if (found !== null)
						return found
				}
				return null
			}
			case 'sum':
				return every(value, item, entry => value.where && !truth(value.where, entry) ? 0 : given(value.of, entry) as number)
					.reduce((total, amount) => total + amount, 0)
			default:
				throw new Error(`the oracle does not know ${value.op}`)
		}
	}
	function truth(value: ExpressionPredicate, item?: Item): boolean {
		if ('predicate' in value)
			return value.run ? next!.predicate(value.predicate) : predicate(value.predicate)
		switch (value.op) {
			case 'all':
				return value.args.every(arg => truth(arg, item))
			case 'any':
				return value.args.some(arg => truth(arg, item))
			case 'not':
				return !truth(value.args[0], item)
			case 'isPresent':
				return whole(node(value.args[0], item)) !== null
			case 'contains':
				return (given(value.args[0], item) as readonly string[]).includes(given(value.args[1], item) as string)
			case 'forall':
				return every(value, item, entry => truth(value.holds, entry))
					.every(Boolean)
			case 'exists':
				return every(value, item, entry => truth(value.holds, entry))
					.some(Boolean)
			case 'eq':
				return same(given(value.args[0], item), given(value.args[1], item))
			case 'neq':
				return !same(given(value.args[0], item), given(value.args[1], item))
			case 'lt':
				return given(value.args[0], item) < given(value.args[1], item)
			case 'gte':
				return given(value.args[0], item) >= given(value.args[1], item)
			case 'lte':
				return given(value.args[0], item) <= given(value.args[1], item)
			case 'gt':
				return given(value.args[0], item) > given(value.args[1], item)
			default:
				throw new Error(`the oracle does not know ${value.op}`)
		}
	}
	const formulas = new Map<string, Value | Failed>()
	function formula(name: string): Value {
		if (!formulas.has(name)) {
			const { type, expression } = definition.formulas![name]!
			formulas.set(name, attempt(() => {
				const value = node(expression)
				together(misfits(definition, type, value, 'RESULT_OUT_OF_RANGE'))
				return shaped(type, value)
			}))
		}
		const found = formulas.get(name)!
		if (found instanceof Failed)
			throw found
		return found
	}
	function predicate(name: string): boolean {
		return truth(definition.predicates![name]!.predicate)
	}
	return { formula, predicate, truth, node }
}

/** 一個性質在一組輸入上的結果；`shown` 收到算出來的第二組輸入。 */
export function propertyOutcome(definition: ExpressionDefinition, name: string, inputs: Inputs, shown?: (second: Inputs) => void): 'holds' | 'violated' | 'unmet' | Failed {
	const property = definition.properties![name]!
	const first = evaluator(definition, inputs)
	return attempt(() => {
		if (property.assume && !first.truth(property.assume))
			return 'unmet'
		const second: Record<string, Value | readonly Row[]> = { ...inputs }
		// 求不出值的先算，放不進範圍的是捨棄。
		const settle = (failures: readonly Failed[]): void => {
			together(failures.filter(item => !item.codes.has('DISCARDED')))
			together(failures)
		}
		const place = (type: ExpressionFieldType, value: Value): Value => {
			together(failuresIn(value))
			// 不該有卻有值的等每個名詞都算完才看（下面的 {@link legal}）。
			settle(misfits(definition, type, value, 'DISCARDED')
				.filter(item => !(item instanceof Misplaced)))
			return shaped(type, value)
		}
		/** 改完的一筆：照寫的順序放每個欄位（`onlyIf` 看的是改完的值），最後才看不該有卻有值的。 */
		const changed = (type: ExpressionListType, row: Row, { set, as }: ExpressionListMap): Row => {
			const written = Object.fromEntries(Object.entries(set)
				.map(([field, expression]) => [field, attempt(() => whole(first.node(expression, { row, type, as })))]))
			const after: RecordValue = { ...row, ...written }
			const needed = Object.keys(type.fields)
				.filter(field => !(field in set) && Object.keys(type.fields[field]!.onlyIf ?? {})
					.some(by => by in set))
			for (const field of [...Object.keys(set), ...needed]) {
				const declared = type.fields[field]!
				const value = after[field] ?? null
				const holds = condition(declared, after)
				together([value, holds].filter(item => item instanceof Failed))
				if (value === null ? holds : field in set) {
					settle(misfits(definition, { ...declared, onlyIf: undefined, optional: undefined } as unknown as ExpressionFieldType, value, 'DISCARDED')
						.filter(item => !(item instanceof Misplaced)))
				}
				else if (value === null && holds === undefined) {
					settle(misfits(definition, declared, value, 'DISCARDED'))
				}
			}
			settle(rowMisfits(definition, type.fields, after, 'DISCARDED'))
			return Object.fromEntries(Object.entries(after)
				.map(([field, value]) => [field, shaped(type.fields[field]!, value as Value)]))
		}
		for (const [noun, entry] of Object.entries(property.followUp ?? {})) {
			const { type } = definition.nouns[noun]!
			if (type.type !== 'list') {
				second[noun] = place(type, first.node(entry as ExpressionNode))
				continue
			}
			const rows = (inputs[noun] as readonly Row[]).map(row => attempt(() => changed(type, row, entry as ExpressionListMap)))
			const failures = rows.filter(item => item instanceof Failed)
			together(failures.filter(item => !item.codes.has('DISCARDED')))
			together(failures)
			second[noun] = rows as readonly Row[]
		}
		if (!legal(definition, second))
			throw new Failed('DISCARDED')
		shown?.(second)
		return evaluator(definition, inputs, evaluator(definition, second))
			.truth(property.holds)
			? 'holds'
			: 'violated'
	}) as ReturnType<typeof propertyOutcome>
}

/** 換成 bedrock 的輸入。 */
export function toInputs(definition: ExpressionDefinition, inputs: Inputs): Record<string, unknown> {
	function shown(value: Value): unknown {
		return typeof value === 'number' ? String(value) : isRecord(value) ? row(value) : value instanceof Items ? value.rows.map(row) : value
	}
	function row(value: RecordValue): unknown {
		return Object.fromEntries(Object.entries(value)
			.filter(([, item]) => item !== null)
			.map(([key, item]) => [key, shown(item as Value)]))
	}
	return Object.fromEntries(Object.entries(inputs)
		.map(([name, value]) => [name, definition.nouns[name]!.type.type === 'list' ? (value as readonly Row[]).map(row) : shown(value as Value)]))
}

/** bedrock 的輸入（`output` 是公式的結果，寫法相同）換回來。 */
function fromInput(definition: ExpressionDefinition, type: ExpressionFieldType, value: unknown): Value {
	if (value === null || value === undefined)
		return null
	if (type.type === 'record') {
		return Object.fromEntries(Object.entries(type.fields)
			.map(([key, field]) => [key, fromInput(definition, field, (value as Record<string, unknown>)[key])]))
	}
	if (type.type === 'list')
		return new Items((value as readonly unknown[]).map(row => fromInput(definition, { type: 'record', fields: type.fields }, row) as Row))
	if (type.type === 'ref')
		return fromInput(definition, identityOf(definition, type.list), value)
	return type.type === 'integer' ? Number(value) : type.type === 'set' ? [...value as string[]].sort() : value as string | boolean
}
export function fromInputs(definition: ExpressionDefinition, inputs: Readonly<Record<string, unknown>>): Inputs {
	return Object.fromEntries(Object.entries(inputs)
		.map(([name, value]) => {
			const { type } = definition.nouns[name]!
			return [name, type.type !== 'list'
				? fromInput(definition, type, value)
				: (fromInput(definition, type, value) as Items).rows]
		}))
}
interface Output { readonly type: string, readonly value?: unknown, readonly values?: readonly string[], readonly fields?: Readonly<Record<string, Output>>, readonly items?: readonly Output[] }
export function fromOutput(output: Output): Value {
	if (output.type === 'absent')
		return null
	if (output.type === 'record') {
		return Object.fromEntries(Object.entries(output.fields!)
			.map(([key, field]) => [key, fromOutput(field)]))
	}
	if (output.type === 'list')
		return new Items(output.items!.map(item => fromOutput(item) as Row))
	return output.type === 'integer' ? Number(output.value) : output.type === 'set' ? [...output.values!].sort() : output.value as string | boolean
}

// ---- 產生器 ----

type Kind = 'integer' | 'boolean' | 'enum' | 'text' | 'set'
/** 一種值：純量，每個欄位各是一種的 `record`，或裡面的清單。 */
type Shape = Kind | Lines | { readonly [field: string]: Shape }
class Lines {
	constructor(readonly type: ExpressionListType) {}
}
function holdsLines(shape: Shape): boolean {
	return shape instanceof Lines || (typeof shape !== 'string' && Object.values(shape)
		.some(holdsLines))
}
/** 正在逐筆的清單。 */
interface Reading { readonly type: ExpressionListType, readonly as?: string, readonly outer?: Reading }
type Context = Reading | false
interface Source { readonly node: ExpressionNode, readonly shape: Shape }
const ENUM = ['p', 'q', 'r']

function scalarType(kind: Kind, random: Random): ExpressionScalarType {
	if (kind === 'integer') {
		const from = random.chance(70) ? 0 : random.pick([4, -7])
		return { type: 'integer', min: String(from), max: String(from + 1 + random.int(3)) }
	}
	return kind === 'boolean' ? { type: 'boolean' } : kind === 'enum' ? { type: 'enum', values: ENUM } : kind === 'set' ? { type: 'set', values: ENUM } : { type: 'text', maxLength: 1 + random.int(2) }
}
/** 照一種值寫一個型別；每個欄位可不可以不給各自決定，`finish` 最後改一筆的欄位。 */
function drawnType(shape: Shape, optional: boolean, random: Random, finish: <T extends ExpressionFieldType>(fields: Readonly<Record<string, T>>) => Readonly<Record<string, T>>): Exclude<ExpressionFieldType, { type: 'ref' }> {
	return {
		...(shape instanceof Lines
			? shape.type
			: typeof shape === 'string'
				? scalarType(shape, random)
				: { type: 'record', fields: finish(Object.fromEntries(Object.entries(shape)
						.map(([key, field]) => [key, drawnType(field, random.chance(50), random, finish)]))) }),
		...(optional ? { optional: true } : {}),
	}
}
function shapeOf(type: ExpressionFieldType): Shape {
	return type.type === 'record'
		? Object.fromEntries(Object.entries(type.fields)
				.map(([key, field]) => [key, shapeOf(field)]))
		: type.type === 'list' ? linesOf(type) : type.type === 'ref' ? 'enum' : type.type as Kind
}
function linesOf({ optional: _, onlyIf: _onlyIf, ...type }: ExpressionListType & ExpressionOptional): Lines {
	return new Lines(type)
}

/**
 * 一份隨機的定義：名詞有兩個同一種 `record`（可不可以不給不一定相同）、純量和有時候一份清單（一筆裡有 `record`，`record` 裡有時候有 ref），公式和性質都寫得到 `record`。
 * `lists` 是 `record` 裡也有清單（每一處都是同一種，清單名詞 `top` 也是），清單的一筆裡有時候又有清單。
 */
export function randomDefinition(random: Random, lists = false, conditional = false): ExpressionDefinition {
	/** 同一個 key 的條件大多相同，兩筆互相放的時候才有機會合。 */
	const usual = new Map<string, readonly string[]>()
	const some = (values: readonly string[]): readonly string[] => {
		const chosen = values.filter(() => random.chance(50))
		return chosen.length > 0 ? chosen : [random.pick(values)]
	}
	/** 讓一組欄位的一部分由同一筆的 enum 欄位決定有沒有；`identity` 一定要有。 */
	function governed<T extends ExpressionFieldType>(fields: Readonly<Record<string, T>>, identity?: string): Readonly<Record<string, T>> {
		if (!conditional)
			return fields
		const result: Record<string, T> = { ...fields }
		const enums = Object.keys(fields)
			.filter(key => fields[key]!.type === 'enum')
		for (const [key, { optional: _, ...field }] of Object.entries(fields)) {
			// 只看排在前面的 enum，就不會繞回自己。
			const governor = enums.filter(item => item !== key && (fields[key]!.type !== 'enum' || item < key))
			if (key === identity || governor.length === 0 || !random.chance(60))
				continue
			const by = random.pick(governor)
			const { values } = fields[by] as unknown as { values: readonly string[] }
			const id = `${key} ${by} ${values.length}`
			usual.set(id, usual.get(id) ?? some(values))
			result[key] = { ...field, onlyIf: { [by]: random.chance(80) ? usual.get(id)! : some(values) } } as unknown as T
		}
		return result
	}
	function typeOf(shape: Shape, optional: boolean, random: Random): Exclude<ExpressionFieldType, { type: 'ref' }> {
		return drawnType(shape, optional, random, governed)
	}
	const kind = (): Kind => random.pick(['integer', 'integer', 'boolean', 'enum', 'text', 'set'] as const)
	const [hasRows, hasTop] = lists ? [random.chance(60), random.chance(50)] : [undefined, false]
	const lines = lists
		? new Lines({ type: 'list', maxItems: 1 + random.int(2), ...(random.chance(60) ? { identity: 'k' } : {}), fields: governed<ExpressionFieldType>({
				k: { type: 'enum', values: ['p', 'q'] },
				n: typeOf('integer', random.chance(40), random) as ExpressionScalarType,
				...(random.chance(40) ? { t: typeOf(kind(), random.chance(40), random) } : {}),
				...(hasRows && random.chance(50) ? { up: { type: 'ref', list: 'rows', optional: true } } : {}),
				...(random.chance(40) ? { w: { type: 'record', fields: { z: { type: 'integer', min: '0', max: '2' } }, optional: true } } : {}),
				...(random.chance(70) ? { sub: { type: 'list', maxItems: 2, identity: 'u', fields: { u: { type: 'enum', values: ['p', 'q'] }, n: { type: 'integer', min: '0', max: '2' }, ...(hasRows ? { up: { type: 'ref', list: 'rows' } } : {}) }, ...(random.chance(50) ? { optional: true } : {}) } } : {}),
			}, 'k') })
		: undefined
	const inner: Shape = { ...(conditional ? { a0: 'enum' } : {}), d: 'integer', ...(random.chance(50) ? { e: kind() } : {}), ...(lines && random.chance(40) ? { m: lines } : {}) }
	const outer: Shape = { ...(conditional && random.chance(80) ? { a0: 'enum' } : {}), a: 'integer', ...(random.chance(50) ? { b: kind() } : {}), ...(random.chance(60) ? { c: inner } : {}), ...(lines && (!hasTop || random.chance(70)) ? { l: lines } : {}) }
	const nouns: Record<string, { type: ExpressionDefinition['nouns'][string]['type'] }> = {
		r: { type: typeOf(outer, random.chance(60), random) },
		...(random.chance(70) ? { s: { type: typeOf(outer, random.chance(50), random) } } : {}),
		x: { type: typeOf('integer', random.chance(40), random) },
		...(random.chance(50) ? { y: { type: typeOf(kind(), random.chance(40), random) } } : {}),
	}
	if (hasTop)
		nouns.top = { type: lines!.type }
	if (hasRows ?? random.chance(50)) {
		const line = typeOf(inner, random.chance(60), random) as Extract<ExpressionFieldType, { type: 'record' }>
		const linked = random.chance(50)
		nouns.rows = { type: { type: 'list', maxItems: 1 + random.int(2), identity: 'id', fields: governed<ExpressionFieldType>({
			id: { type: 'enum', values: ['p', 'q'] },
			n: typeOf('integer', random.chance(50), random),
			v: linked ? { ...line, fields: { ...line.fields, up: { type: 'ref', list: 'rows', optional: true } } } : line,
			...(conditional ? { o: typeOf('enum', random.chance(40), random), t: typeOf(kind(), random.chance(40), random) } : {}),
		}, 'id') } }
	}
	const formulas: Record<string, { type: ExpressionScalarType | ExpressionRecordType, expression: ExpressionNode }> = {}
	const predicates: Record<string, { predicate: ExpressionPredicate }> = {}

	const equal = (a: Shape, b: Shape): boolean => a instanceof Lines || b instanceof Lines
		? a instanceof Lines && b instanceof Lines && JSON.stringify(a.type) === JSON.stringify(b.type)
		: typeof a === 'string' || typeof b === 'string'
			? a === b
			: Object.keys(a).length === Object.keys(b).length && Object.keys(a)
				.every(key => key in b && equal(a[key]!, b[key]!))
	/** 一個名詞、公式或欄位，和它裡面的每一個欄位。 */
	const within = (shape: Shape, make: (follow: readonly string[]) => ExpressionNode, follow: readonly string[] = []): Source[] => [
		{ node: make(follow), shape },
		...(typeof shape === 'string' || shape instanceof Lines
			? []
			: Object.entries(shape)
					.flatMap(([key, field]) => within(field, make, [...follow, key]))),
	]
	/** 可以逐筆讀的清單：清單名詞，和 `record` 名詞裡面的。 */
	const readable = (): (readonly [ExpressionListSource, ExpressionListType])[] => Object.entries(nouns)
		.flatMap(([noun, { type }]): (readonly [ExpressionListSource, ExpressionListType])[] => type.type === 'list'
			? [[noun, type]]
			: within(shapeOf(type as ExpressionFieldType), follow => ({ noun, follow }))
					.flatMap(({ node, shape }) => shape instanceof Lines ? [[node as { noun: string, follow: readonly string[] }, shape.type] as const] : []))
	/** 讀得到的每一筆，由裡往外；不只一筆時要寫是哪一筆。 */
	const readingsIn = (list: Context): { readonly list: ExpressionListType, readonly of: { readonly of?: string } }[] => {
		const found: Reading[] = []
		for (let at: Reading | undefined = list || undefined; at; at = at.outer)
			found.push(at)
		return found.map(({ type, as }) => ({ list: type, of: found.length > 1 ? { of: as! } : {} }))
	}
	const sources = (shape: Shape, list: Context, run: boolean): ExpressionNode[] => {
		const second = run && random.chance(60) ? { run: 'followUp' as const } : {}
		const path = (follow: readonly string[]) => follow.length > 0 ? { follow } : {}
		return [
			...(hasTop && shape instanceof Lines ? [{ node: { noun: 'top', ...second }, shape: lines! }] : []),
			...Object.entries(nouns)
				.filter(([, { type }]) => type.type !== 'list')
				.flatMap(([noun, { type }]) => within(shapeOf(type as ExpressionFieldType), follow => ({ noun, ...path(follow), ...second }))),
			...Object.entries(formulas)
				.flatMap(([formula, { type }]) => within(shapeOf(type), follow => ({ formula, ...path(follow), ...second }))),
			...readingsIn(list)
				.flatMap(({ list, of }) => Object.entries(list.fields)
					.flatMap(([name, type]) => [
						...within(shapeOf(type), follow => ({ field: name, ...of, ...path(follow) })),
						...(type.type === 'ref' && list !== nouns.rows!.type ? [{ node: { field: name, ...of, follow: ['n'] }, shape: 'integer' as const }, { node: { field: name, ...of, follow: ['v', 'd'] }, shape: 'integer' as const }] : []),
						// 沿 `record` 裡的 ref 讀到另一筆，再往它的 `record` 裡面走。
						...(list === nouns.rows?.type && (nouns.rows!.type as { fields: Record<string, { fields?: object }> }).fields.v!.fields && 'up' in (nouns.rows!.type as { fields: Record<string, { fields: object }> }).fields.v!.fields && random.chance(40)
							? within(shapeOf(type), follow => ({ field: 'v', ...of, follow: ['up', name, ...follow] }))
							: []),
					])
				// 每一筆裡面的清單不能當成值，有它的 `record` 也不能整筆拿出來。
					.filter(source => !holdsLines(source.shape))),
		].filter(source => equal(source.shape, shape))
			.map(source => source.node)
	}
	const literal = (value: Kind): ExpressionNode => {
		switch (value) {
			case 'integer':
				return { literal: { type: 'integer', value: String(random.int(4)) } }
			case 'boolean':
				return { literal: { type: 'boolean', value: random.chance(50) } }
			case 'enum':
				// 大多是同一個值：兩個不同的字面值比是型別錯誤（D375）。
				return { literal: { type: 'enum', value: random.chance(80) ? 'p' : random.pick(ENUM) } }
			case 'set':
				return { literal: { type: 'set', values: ENUM.filter(() => random.chance(50)) } }
			case 'text':
				return { literal: { type: 'text', value: random.pick(['', 'a', 'ab', 'abc']) } }
		}
	}
	/** 有 `onlyIf` 的排在它看的欄位後面。 */
	const entriesOf = (shape: { readonly [field: string]: Shape }, type: ExpressionFieldType | undefined): (readonly [string, Shape])[] => {
		const depthOf = (key: string): number => {
			const [by] = type?.type === 'record' ? Object.keys(type.fields[key]?.onlyIf ?? {}) : []
			return by === undefined ? 0 : 1 + depthOf(by)
		}
		return Object.entries(shape)
			.sort(([a], [b]) => depthOf(a) - depthOf(b))
	}
	/** `type` 是要放進去的型別：只有可以不給的欄位才省略或寫沒有值。 */
	function node(shape: Shape, depth: number, list: Context, run = false, type?: ExpressionFieldType): ExpressionNode {
		const found = sources(shape, list, run)
		/** 這一筆裡寫成字面值的 enum 欄位。 */
		const drawn = new Map<string, string>()
		const written = (): ExpressionNode => shape instanceof Lines
			? found.length > 0 ? random.pick(found) : { absent: true }
			: typeof shape === 'string'
				? literal(shape)
				: { record: Object.fromEntries(entriesOf(shape, type)
						.flatMap(([key, field]) => {
							const declared = type?.type === 'record' ? type.fields[key] : undefined
							const [by] = Object.entries(declared?.onlyIf ?? {})
							if (by) {
								// 看的欄位寫成字面值時，大多照條件寫。
								const chosen = drawn.get(by[0])
								const wanted = chosen === undefined || random.chance(15) ? random.chance(50) : by[1].includes(chosen)
								return wanted ? [[key, node(field, depth - 1, list, run, declared)]] : random.chance(50) ? [] : [[key, { absent: true }]]
							}
							if (field === 'enum' && conditional && random.chance(75)) {
								drawn.set(key, random.pick(ENUM))
								return [[key, { literal: { type: 'enum', value: drawn.get(key)! } }]]
							}
							if (declared?.optional && random.chance(30))
								return random.chance(50) ? [] : [[key, { absent: true }]]
							return [[key, node(field, depth - 1, list, run, declared)]]
						})) }
		if (depth <= 0 || random.chance(35))
			return found.length > 0 && random.chance(80) ? random.pick(found) : written()
		const again = (): ExpressionNode => node(shape, depth - 1, list, run, type)
		const roll = random.int(6)
		if (roll === 0)
			return { op: 'coalesce', args: [random.chance(15) ? { absent: true } : again(), again(), ...(random.chance(30) ? [again()] : [])] }
		if (roll <= 2)
			return { op: 'if', condition: truth(depth - 1, list, run), then: again(), else: random.chance(30) ? { absent: true } : again() }
		if (typeof shape !== 'string' || (shape !== 'integer' && shape !== 'set'))
			return written()
		if (shape === 'set')
			return { op: 'union', args: [again(), again()] }
		if (roll === 3)
			return { op: 'div', args: [again(), again()], scale: 0, rounding: 'down' }
		const source = roll === 4 ? someList(list) : undefined
		return source ? { op: 'sum', ...source.operator, of: node('integer', 0, source.inner, run), ...(random.chance(50) ? { where: truth(1, source.inner, run) } : {}) } : { op: 'add', args: [again(), again()] }
	}
	/** 一份讀得到的清單，和進到它的一筆裡面之後讀得到的；已經在一筆裡面時大多讀那一筆（或更外面的）裡面的清單。 */
	function someList(outer: Context): { readonly operator: { readonly list: ExpressionListSource, readonly as?: string }, readonly inner: Reading } | undefined {
		const around = readingsIn(outer)
		if (!lists)
			return outer || !nouns.rows ? undefined : { operator: { list: 'rows' }, inner: { type: nouns.rows.type as ExpressionListType } }
		if (around.length > 2)
			return undefined
		const inside = around.flatMap(({ list, of }) => Object.entries(list.fields)
			.flatMap(([field, type]) => within(shapeOf(type), follow => ({ field, ...of, ...(follow.length > 0 ? { follow } : {}) }))
				.flatMap(({ node, shape }) => shape instanceof Lines ? [[node as ExpressionListSource, shape.type] as const] : [])))
		if (around.length > 0 && inside.length === 0 && random.chance(60))
			return undefined
		const [list, type] = random.pick(inside.length > 0 && random.chance(80) ? inside : readable())
		const as = `i${around.length}`
		return { operator: { list, as }, inner: { type, as, ...(outer ? { outer } : {}) } }
	}
	function truth(depth: number, list: Context, run = false): ExpressionPredicate {
		const nested = lists
			? readingsIn(list)
					.flatMap(({ list: { fields }, of }) => Object.keys(fields)
						.filter(key => holdsLines(shapeOf(fields[key]!)))
						.map(field => ({ field, ...of })))
			: []
		// 每一筆裡面的清單當成一個值時，只能問有沒有給。
		if (nested.length > 0 && random.chance(15))
			return { op: 'isPresent', args: [random.pick(nested)] }
		const inside = nested.length > 0 && random.chance(40) ? someList(list) : undefined
		if (inside)
			return { op: random.pick(['forall', 'exists'] as const), ...inside.operator, holds: truth(1, inside.inner, run) }
		const roll = random.int(depth <= 0 ? 5 : lists ? 11 : 9)
		const shape = (): Shape => random.pick([outer, outer, inner, 'integer', 'enum'] as const)
		if (roll <= 1)
			return { op: 'isPresent', args: [node(shape(), random.int(2), list, run)] }
		if (roll <= 3) {
			const drawn = shape()
			// 裡面有清單的不能整筆比（D508 (2)）。
			const chosen = holdsLines(drawn) ? 'integer' : drawn
			const op = chosen === 'integer' ? random.pick(['eq', 'lt', 'gte'] as const) : random.pick(['eq', 'neq'] as const)
			return { op, args: [node(chosen, depth - 1, list, run), node(chosen, depth - 1, list, run)] }
		}
		if (roll === 4)
			return { op: 'contains', args: [node('set', 0, list, run), node('enum', 0, list, run)] }
		if (roll <= 6)
			return { op: random.pick(['all', 'any'] as const), args: [truth(depth - 1, list, run), truth(depth - 1, list, run)] }
		if (roll === 7)
			return { op: 'not', args: [truth(depth - 1, list, run)] }
		const source = someList(list)
		return source ? { op: random.pick(['forall', 'exists'] as const), ...source.operator, holds: truth(1, source.inner, run) } : predicates.p && !list ? { predicate: 'p', ...(run ? { run: 'followUp' as const } : {}) } : { op: 'isPresent', args: [node('integer', 0, list, run)] }
	}
	const define = (name: string, shape: Shape): void => {
		const type = typeOf(shape, random.chance(50), random) as ExpressionScalarType | ExpressionRecordType
		formulas[name] = { type, expression: node(shape, 2, false, false, type) }
	}
	define('f', random.chance(80) ? outer : inner)
	predicates.p = { predicate: truth(2, false) }
	define('g', random.pick([outer, inner, 'integer', kind()]))
	predicates.q = { predicate: truth(2, false) }
	if (!random.chance(60))
		return { nouns, formulas, predicates }
	const followUp: Record<string, ExpressionNode | ExpressionListMap> = {}
	const named = lists ? { as: 'm' } : {}
	const mapped = (type: ExpressionListType): Reading => ({ type, ...named })
	/** 裡面的清單只能照抄自己的，或改成沒有值。 */
	const kept = (declared: ExpressionFieldType, own: (follow: readonly string[]) => ExpressionNode, list: Context, follow: readonly string[] = []): ExpressionNode => {
		if ((declared.optional || declared.onlyIf) && random.chance(20))
			return { absent: true }
		if (declared.type === 'list')
			return own(follow)
		if (!holdsLines(shapeOf(declared)))
			return node(shapeOf(declared), 1, list, false, declared)
		// 整筆照抄，或逐欄寫。
		return list && random.chance(30)
			? own(follow)
			: { record: Object.fromEntries(Object.entries((declared as { fields: Fields }).fields)
					.map(([key, field]) => [key, kept(field, own, list, [...follow, key])])) }
	}
	if (random.chance(70)) {
		const noun = random.pick(['r', 'r', 'x'])
		const type = nouns[noun]!.type as ExpressionFieldType
		followUp[noun] = type.optional && random.chance(20) ? { absent: true } : kept(type, follow => ({ noun, follow }), false)
	}
	if (nouns.rows && random.chance(50)) {
		const { fields } = nouns.rows.type as ExpressionListType
		// 有時候連識別值也換：指到它的 ref 斷掉時不算，除非那份清單一起被拿掉。
		const enumOf = (value: string): ExpressionNode => ({ literal: { type: 'enum', value } })
		const moved: Record<string, ExpressionNode> = random.chance(40) ? { id: { op: 'if', condition: { op: 'eq', args: [{ field: 'id' }, enumOf('p')] }, then: enumOf('q'), else: enumOf('p') } } : {}
		const rowsItem = mapped(nouns.rows.type as ExpressionListType)
		followUp.rows = { op: 'map', ...named, set: random.chance(70) ? { ...moved, v: kept(fields.v!, follow => ({ field: 'v', ...(follow.length > 0 ? { follow } : {}) }), rowsItem) } : { ...moved, n: node('integer', 1, rowsItem) } }
	}
	// 只換看的欄位，或和受它決定的一起換。
	if (conditional && nouns.rows && random.chance(40)) {
		const type = nouns.rows.type as ExpressionListType
		const item = mapped(type)
		followUp.rows = { op: 'map', ...named, set: {
			o: type.fields.o!.optional && random.chance(20) ? { absent: true } : node('enum', 1, item),
			...(random.chance(50) ? { n: random.chance(30) && (type.fields.n!.optional || type.fields.n!.onlyIf) ? { absent: true } : node('integer', 1, item) } : {}),
		} }
	}
	if (hasTop && random.chance(30))
		followUp.top = { op: 'map', ...named, set: { n: node('integer', 1, mapped(lines!.type)), ...(lines!.type.fields.sub && random.chance(50) ? { sub: kept(lines!.type.fields.sub, () => ({ field: 'sub' }), mapped(lines!.type)) } : {}) } }
	const run = Object.keys(followUp).length > 0
	return { nouns, formulas, predicates, properties: { r: { ...(random.chance(50) ? { assume: truth(1, false) } : {}), ...(run ? { followUp } : {}), holds: truth(2, false, run) } } }
}

/** 一組隨機的合法輸入。 */
export function randomInputs(definition: ExpressionDefinition, random: Random): Inputs {
	// 有 `onlyIf` 的 ref 在條件成立時要指得到一筆。
	const linked = JSON.stringify(definition.nouns)
		.includes('"type":"ref","list":"rows","onlyIf"')
	const idsOf = (type: ExpressionListType): readonly string[] => (random.chance(50) ? ['p', 'q'] : ['q', 'p']).slice(0, type === definition.nouns.rows?.type && linked ? 1 + random.int(type.maxItems!) : random.int(type.maxItems! + 1))
	// `record` 裡的清單可能有 ref，要先知道對方有哪幾筆。
	const early = definition.nouns.rows && (linked || Object.values(definition.nouns)
		.some(({ type }) => type.type !== 'list' && holdsLines(shapeOf(type as ExpressionFieldType))))
		? idsOf(definition.nouns.rows.type as ExpressionListType)
		: undefined
	function rowsOf(type: ExpressionListType, own: readonly string[], ids: readonly string[]): readonly Row[] {
		return own.map(id => governed(type.fields, Object.fromEntries(Object.entries(type.fields)
			.map(([field, declared]) => [field, field === type.identity ? id : value(declared, ids)])), ids) as Row)
	}
	/** 有 `onlyIf` 的照看的欄位決定有沒有值。 */
	function governed(fields: Fields, row: Record<string, Value>, ids: readonly string[]): RecordValue {
		const settled = new Set<string>()
		const settle = (key: string): Value => {
			const [by] = Object.entries(fields[key]!.onlyIf ?? {})
			if (by && !settled.has(key)) {
				settled.add(key)
				if (!by[1].includes(settle(by[0]) as string))
					row[key] = null
				else if (row[key] === null)
					row[key] = value({ ...fields[key]!, onlyIf: undefined } as unknown as ExpressionFieldType, ids)
			}
			return row[key]!
		}
		Object.keys(fields)
			.forEach(settle)
		return row
	}
	function value(type: ExpressionFieldType, ids: readonly string[]): Value {
		if (type.optional && (random.chance(40) || (type.type === 'ref' && ids.length === 0)))
			return null
		switch (type.type) {
			case 'list':
				// 每一筆都要指到對方的一筆時，對方是空的就一筆都不能有。
				return new Items(ids.length === 0 && Object.values(type.fields)
					.some(field => field.type === 'ref' && !field.optional)
					? []
					: rowsOf(type, idsOf(type), ids))
			case 'record':
				return governed(type.fields, Object.fromEntries(Object.entries(type.fields)
					.map(([key, field]) => [key, value(field, ids)])), ids)
			case 'ref':
				return random.pick(ids)
			case 'boolean':
				return random.chance(50)
			case 'enum':
				return random.pick(type.values)
			case 'set':
				return 'values' in type ? type.values.filter(() => random.chance(50)) : []
			case 'text':
				return random.pick(['', 'a', 'z', 'ab'].filter(text => text.length <= type.maxLength!))
			default: {
				const { min, max } = type as { min: string, max: string }
				return Number(min) + random.int(Number(max) - Number(min) + 1)
			}
		}
	}
	return Object.fromEntries(Object.entries(definition.nouns)
		.map(([name, { type }]) => {
			if (type.type !== 'list')
				return [name, value(type, early ?? [])]
			const own = name === 'rows' && early ? early : idsOf(type)
			return [name, rowsOf(type, own, name === 'rows' ? own : early ?? [])]
		}))
}

/** 同一份定義，每個 `record` 的欄位（型別、`{ record }`）和名詞倒過來寫。 */
export function reversed<T>(value: T): T {
	if (Array.isArray(value))
		return value.map(reversed) as T
	if (typeof value !== 'object' || value === null)
		return value
	const entries = Object.entries(value)
		.map(([key, item]) => [key, (key === 'fields' || key === 'record') && typeof item === 'object'
			? Object.fromEntries(Object.entries(reversed(item) as object)
					.reverse())
			: reversed(item)] as const)
	return Object.fromEntries(entries) as T
}
