import type { DeepReadonly, SourcePath } from '../core/types'
import type { Unit } from '../core/unit'
import type { Reach } from './lists'
import type { LoweredDefinition } from './lowering'
import type { FieldType, FieldWalk, ItemSource } from './records'
import type { TimeKind } from './time'
import type { ExpressionCollect, ExpressionComparisonSite, ExpressionDefinition, ExpressionDependencies, ExpressionDependencyEntry, ExpressionDiagnostic, ExpressionFieldType, ExpressionFormula, ExpressionLimits, ExpressionListEdit, ExpressionListSource, ExpressionListType, ExpressionLiteral, ExpressionNode, ExpressionOptional, ExpressionPredicate, ExpressionRecordType, ExpressionRefType, ExpressionScalarType, ExpressionValueType } from './types'
import { divideUnits, formatUnit, multiplyUnits, sameUnit } from '../core/unit'
import { exact } from './arithmetic'
import { editDefinition, isEdit } from './edits'
import { collectsOf, entering, fieldScalar, identityOf, identityType, isConcat, isOrdered, listType, placedLast, readFrom, SINGLE } from './lists'
import { lowerDefinition, LoweringLimit } from './lowering'
import { openDefinition, OpenSetLimit } from './open-sets'
import { elementType, hasRecordTypes, holdsList, holdsOpenSetType, isListType, isOpenSet, isRecordType, mayLack, notLowered, walkFields, walkRecord, writesOpenSet } from './records'
import { diagnostic, readLimits, readShape } from './shape'
import { numericLiteral } from './time'

/**
 * 靜態型別：數值統一成 number，帶整數旗標、小數位數、幣別和單位（沒有單位是無量綱）；duration、instant 是帶 `time` 的數值
 * （秒數，D465）。text 是一行文字，set 是 enum 值的集合（`values` 是可以放進集合的值）；有 `of` 的是文字、整數或識別值的集合，`values` 是空的。
 */
export type StaticType
	= | { kind: 'boolean' }
		| { kind: 'number', integer: boolean, scale: number, currency?: string, unit?: Unit, time?: TimeKind, origins?: Origins }
		/** `branches`：`if` 合起來的 enum 時，每一支（巢狀的 `if` 展開）的值；比較時每一支分別和另一邊檢查。 */
		| { kind: 'enum', values: readonly string[], branches?: readonly (readonly string[])[], origins?: Origins }
		| { kind: 'text', origins?: Origins }
		| SetStatic
		/** 一筆 `record`（D498 (3)）：每個欄位的型別和可不可以沒有值；`written` 是直接寫的 `{ record }`，沒有寫的欄位就是沒有值。 */
		| { kind: 'record', fields: Readonly<Record<string, StaticField>>, written?: true }
		/**
		 * 整份清單（D498 (3)）：只能放進 `record` 的清單欄位，或和同一種型別的清單比相不相同。`from` 是它來自哪一個 list 名詞或 `record` 名詞裡的清單（`order.lines`），不知道時沒有（公式的）。
		 */
		| { kind: 'list', type: DeepReadonly<ExpressionListType>, from?: readonly string[] }
		/** 一定沒有值（`{ absent: true }` 和兩支都是它的 `if`，D498 (1)）；可能沒有值的運算式是它有值時的型別，會不會沒有值是要查的主張。 */
		| { kind: 'absent' }
/** 集合。`literal` 是寫出來的 enum 值，`empty` 是寫出來的空集合；兩個只影響能不能和別的集合一起算。 */
interface SetStatic { kind: 'set', values: readonly string[], of?: SetElement, literal?: true, empty?: true }
/** 文字、整數或識別值的集合裡的值的型別；`lists` 是每一個值都一定是這些清單每一份裡某一筆的識別值。 */
interface SetElement { readonly type: StaticType, readonly lists?: readonly string[], readonly origins?: Origins }
/**
 * 值（集合的是每一個值）是哪一份清單的識別值（D551 (12)，{@link originOf}）：`if` 合起來的每一支各一個，undefined 是不知道、當成一般的值。沒有寫等於只有 undefined。
 * 只用來分辨是不是同一份；一定指得到某一筆的看 {@link SetElement} 的 `lists`。
 */
type Origins = readonly (string | undefined)[]
export interface StaticField { readonly type: StaticType, readonly optional: boolean }
type NumberType = Extract<StaticType, { kind: 'number' }>
type RecordStatic = Extract<StaticType, { kind: 'record' }>
type EnumType = Extract<StaticType, { kind: 'enum' }>
type SetType = Extract<StaticType, { kind: 'set' }>

declare const validatedBrand: unique symbol
/** 驗證過的 definition 的 handle；只有 `defineExpression` 能產生。 */
export interface ValidatedExpressionDefinition {
	readonly [validatedBrand]: true
	readonly definition: DeepReadonly<ExpressionDefinition>
}

export type DefineExpressionResult
	= | { valid: true, data: ValidatedExpressionDefinition, diagnostics: readonly ExpressionDiagnostic[] }
		| { valid: false, diagnostics: readonly ExpressionDiagnostic[] }

/** 內部用：一個數值比較兩邊共同的幣別和單位。 */
export interface ComparisonDimension {
	readonly currency?: string
	readonly unit?: Unit
}

/** 內部用：求值時要的編譯結果。 */
export interface CompiledExpression {
	readonly definition: DeepReadonly<ExpressionDefinition>
	readonly limits: Readonly<ExpressionLimits>
	readonly dependencies: ExpressionDependencies
	/** 公式和 Predicate 依「被引用的先」排好的順序（`formula:<名稱>`、`predicate:<名稱>`）。 */
	readonly order: readonly string[]
	/** 每個比較的位置，依文件順序排序。 */
	readonly comparisons: readonly ExpressionComparisonSite[]
	/** 每個數值比較兩邊各自的靜態小數位數，key 是比較的 path 的 JSON；`in` 兩個都是被測的那一邊的。 */
	readonly sides: ReadonlyMap<string, readonly [number, number]>
	/** 每個數值比較兩邊共同的幣別和單位（比較得起來，兩邊一定相同），key 和 `sides` 相同；`in` 不列。 */
	readonly dimensions: ReadonlyMap<string, ComparisonDimension>
	/** 每個 `intersectOver` 的集合可以放的值（空的 list 的交集是這些值，D466），key 是它的 path 的 JSON。 */
	readonly universes: ReadonlyMap<string, readonly string[]>
	/** 有 `collect` 照文字排序（證明要知道文字的先後，和 `gt` 這些比較相同）。 */
	readonly sortsText: boolean
	/** 每個乘除的結果的型別：看運算式推不出來的（幣別、單位、小數位數），改寫定義時要知道（own-reads.ts）。 */
	readonly products: ReadonlyMap<object, DeepReadonly<ExpressionScalarType>>
	/** 用到 `record`：型別，或運算式裡直接寫的。 */
	readonly records: boolean
	/** 用到展開 `record` 用的內部運算（`checked`）：是展開出來的定義，或從它改寫出來的。 */
	readonly expanded: boolean
	/** 已經是 own-reads.ts 改寫出來的定義，不再改寫一次。 */
	readonly copies?: true
	/** 只有展開出來的定義才有：{@link LoweredDefinition} 的 `tied`。 */
	readonly tied?: ReadonlyMap<string, string>
	/** 每個性質求值時要的名詞（來源輸入），排序過。 */
	readonly properties: ReadonlyMap<string, readonly string[]>
	/** 用到 `record` 的定義（D498 (3)）：展開成純量的定義和它的編譯結果。其他模組都在展開之後的上面算，結果由 recorded.ts 換回來。 */
	readonly lowered?: LoweredDefinition & { readonly compiled: CompiledExpression }
}

const handles = new WeakMap<ValidatedExpressionDefinition, CompiledExpression>()
export function getCompiled(handle: unknown): CompiledExpression | undefined {
	// WeakMap.get 對不是物件的 key 回傳 undefined，不會丟例外。
	return handles.get(handle as ValidatedExpressionDefinition)
}

/** 內部用：編譯結果（作者寫的，或改寫出來的）的 handle。 */
export function handleOf(compiled: CompiledExpression): ValidatedExpressionDefinition {
	const handle = Object.freeze({ definition: compiled.definition }) as unknown as ValidatedExpressionDefinition
	handles.set(handle, compiled)
	return handle
}

export { diagnostic }

interface Context {
	readonly definition: ExpressionDefinition
	readonly issues: ExpressionDiagnostic[]
	readonly formulaTypes: Map<string, StaticType | null>
	readonly predicatesChecked: Map<string, boolean>
	readonly direct: Map<string, { nouns: Set<string>, formulas: Set<string>, predicates: Set<string> }>
	readonly comparisons: ExpressionComparisonSite[]
	readonly sides: Map<string, readonly [number, number]>
	readonly dimensions: Map<string, ComparisonDimension>
	readonly universes: Map<string, readonly string[]>
	readonly products: Map<object, DeepReadonly<ExpressionScalarType>>
	/** 運算式裡直接寫了 `{ record }`。 */
	written: boolean
	/** 運算式裡有 `checked`。 */
	expanded: boolean
	/** 有 `collect` 照文字排序。 */
	sortsText: boolean
	/** 改寫出來的定義（`compileExpression` 的 `derived`）：不檢查 enum 和集合的值有沒有交集。 */
	readonly derived: boolean
	/** 名詞裡有清單的欄位的型別，帶著每份清單來自哪裡；key 是 `order.lines`。 */
	readonly located: Map<string, StaticType>
}

/** duration 的型別：秒數有 `scale` 位小數。 */
function duration(scale: number): NumberType {
	return { kind: 'number', integer: scale === 0, scale, time: 'duration' }
}

const INSTANT: NumberType = Object.freeze({ kind: 'number', integer: true, scale: 0, time: 'instant' })

/** 型別宣告換成靜態型別。 */
export function staticOf(type: ExpressionScalarType): StaticType {
	switch (type.type) {
		case 'boolean':
			return { kind: 'boolean' }
		case 'enum':
			return { kind: 'enum', values: type.values }
		case 'text':
			return { kind: 'text' }
		case 'set':
			return { kind: 'set', values: type.values }
		case 'duration':
			return duration(type.scale ?? 0)
		case 'instant':
			return INSTANT
		default:
			return {
				kind: 'number',
				integer: type.type === 'integer',
				scale: type.type === 'integer' ? 0 : type.scale,
				...(type.type === 'money' ? { currency: type.currency } : {}),
				...(type.unit ? { unit: type.unit } : {}),
			}
	}
}

/** 數值的靜態型別換回沒有範圍的型別宣告（{@link staticOf} 反過來）。 */
function scalarOf({ integer, scale, currency, unit, time }: NumberType): ExpressionScalarType {
	const measured = unit ? { unit } : {}
	if (time)
		return time === 'instant' ? { type: 'instant' } : { type: 'duration', scale }
	return currency ? { type: 'money', currency, scale, ...measured } : integer ? { type: 'integer', ...measured } : { type: 'decimal', scale, ...measured }
}

const recordStatics = new WeakMap<ExpressionDefinition, WeakMap<object, StaticType>>()
/** 欄位和公式宣告的型別：`record` 逐欄算，ref 是對方識別欄位的型別。同一個 `record` 的只算一次，被引用很多次時才不會每次都走過全部的欄位。 */
function staticField(definition: ExpressionDefinition, type: FieldType): StaticType {
	if (isOpenSet(type))
		return { kind: 'set', values: [], of: { type: staticOf(elementType(definition, type)), ...(type.of.type === 'ref' ? { lists: [type.of.list], origins: [originOf(definition, type.of.list)] } : {}) } }
	if (isRecordType(type)) {
		const known = recordStatics.get(definition) ?? new WeakMap<object, StaticType>()
		recordStatics.set(definition, known)
		const found: StaticType = known.get(type) ?? { kind: 'record', fields: Object.fromEntries(Object.entries(type.fields)
			.map(([key, field]) => [key, { type: staticField(definition, field), optional: mayLack(field) }])) }
		known.set(type, found)
		return found
	}
	if (isListType(type))
		return { kind: 'list', type }
	return staticOf(fieldScalar(definition, type as ExpressionScalarType | ExpressionRefType))
}

const PLAIN: Origins = Object.freeze([undefined])
/** 這個 list 名詞的識別值算哪一份清單的：有寫 `identitiesOf` 的是那一份，其他是它自己。 */
function originOf(definition: ExpressionDefinition, list: string): string {
	return definition.nouns[list]?.identitiesOf ?? list
}
/** 記下（或拿掉）值是哪一份清單的識別值；boolean、record 這些不會是識別值。 */
function withOrigins(type: StaticType, origins: Origins | undefined): StaticType {
	if (type.kind !== 'text' && type.kind !== 'number' && type.kind !== 'enum')
		return type
	const { origins: before, ...plain } = type
	return origins?.some(list => list !== undefined) ? { ...plain, origins } : before ? plain : type
}
function originsOf(type: StaticType): Origins {
	return (type.kind === 'set' ? type.of?.origins : type.kind === 'text' || type.kind === 'number' || type.kind === 'enum' ? type.origins : undefined) ?? PLAIN
}
/** 兩支（`if`、`coalesce`）各自的來源。 */
function eitherOrigin(a: Origins, b: Origins): Origins {
	return [...new Set([...a, ...b])]
}
/** 走到的欄位是哪一份清單的識別值：ref 是它指到的，識別欄位是它自己那個 list 名詞的。清單公式和裡面的清單沒有 ref 指得到，不算。 */
function identityOrigin(definition: ExpressionDefinition, { type, segments }: Extract<FieldWalk, { type: FieldType }>): string | undefined {
	if (type.type === 'ref')
		return type.list
	const { list, keys } = segments.at(-1)!
	return Object.hasOwn(definition.nouns, list) && keys.length === 1 && keys[0] === identityOf(listType(definition, list)!) ? list : undefined
}
/** 名詞或一筆裡面的清單記下是哪一份；`name` 是名詞和走到的欄位，這一筆的欄位前面是空的（`.lines`），才不會和同名的名詞混在一起。 */
function located(type: StaticType, name: string): StaticType {
	if (type.kind === 'list')
		return { ...type, from: [name] }
	return type.kind === 'record'
		? { ...type, fields: Object.fromEntries(Object.entries(type.fields)
				.map(([key, field]) => [key, { ...field, type: located(field.type, `${name}.${key}`) }])) }
		: type
}

const listKeys = new WeakMap<object, string>()
/**
 * 兩份清單的型別相同：每個欄位、識別欄位、`maxItems` 和 `ordered` 都一樣，清單自己什麼時候可以不給不算。欄位在平台上以 ID 命名，所以只有引用同一個清單名詞的才會相同（D508 (3)）。
 */
function sameList(a: DeepReadonly<ExpressionListType>, b: DeepReadonly<ExpressionListType>): boolean {
	const key = (type: DeepReadonly<ExpressionListType>): string => {
		const known = listKeys.get(type) ?? stable({ ...type, optional: undefined, onlyIf: undefined })
		listKeys.set(type, known)
		return known
	}
	return a === b || key(a) === key(b)
}
function stable(value: unknown): string {
	return JSON.stringify(value, (_, item: unknown) => typeof item === 'object' && item !== null && !Array.isArray(item)
		? Object.fromEntries(Object.entries(item)
				.sort(([a], [b]) => a < b ? -1 : 1))
		: item)
}

const SAME_LIST = 'two lists have the same type only when both take it from the same list'
const LIST_READERS = 'sum, count, forall, exists, unionOver and intersectOver'

function describe(type: StaticType): string {
	if (type.kind === 'list')
		return 'a list'
	if (type.kind === 'absent')
		return 'no value'
	if (type.kind === 'record')
		return 'a record'
	if (type.kind === 'set' && type.of) {
		return `a set of ${type.of.type.kind === 'number'
			? describe(type.of.type)
					.replace(/^\w+/, name => `${name}s`)
			: type.of.type.kind === 'enum' ? 'enum values' : 'text'}`
	}
	if (type.kind !== 'number')
		return type.kind
	if (type.time)
		return type.time
	const kind = type.currency ? `money ${type.currency}` : type.integer ? 'integer' : 'decimal'
	return type.unit ? `${kind} in ${formatUnit(type.unit)}` : kind
}

/** 沒有幣別、單位，也不是時間的數值：duration 只能乘除這種數值（D465）。 */
function plainNumber(type: NumberType): boolean {
	return !type.currency && !type.unit && !type.time
}

function numeric(type: StaticType | undefined, path: SourcePath, context: Context): type is NumberType {
	if (type === undefined)
		return false
	if (type.kind !== 'number') {
		context.issues.push(diagnostic('TYPE_MISMATCH', path, `Expected a number, found ${describe(type)}`))
		return false
	}
	return true
}

function sameCurrency(a: NumberType, b: NumberType, path: SourcePath, context: Context): boolean {
	if (a.currency === b.currency)
		return true
	context.issues.push(diagnostic('CURRENCY_MISMATCH', path, `Cannot combine ${describe(a)} with ${describe(b)}`))
	return false
}

/**
 * 加減、比較、min、max、if 的兩支、in 的選項和宣告的型別：同樣是（或不是）duration、instant（D465），同幣別，也要同單位（沒有
 * 隱含的換算，D359）。
 */
function sameDimension(a: NumberType, b: NumberType, path: SourcePath, context: Context): boolean {
	if (a.time !== b.time) {
		context.issues.push(diagnostic('TYPE_MISMATCH', path, `Cannot combine ${describe(a)} with ${describe(b)}`))
		return false
	}
	if (!sameCurrency(a, b, path, context))
		return false
	if (sameUnit(a.unit, b.unit))
		return true
	context.issues.push(diagnostic('UNIT_MISMATCH', path, `Cannot combine ${describe(a)} with ${describe(b)}`))
	return false
}

function withUnit(type: Omit<NumberType, 'unit'>, unit: Unit | undefined): NumberType {
	return unit ? { ...type, unit } : type
}

function literalType(literal: ExpressionLiteral): StaticType {
	switch (literal.type) {
		case 'boolean':
			return { kind: 'boolean' }
		case 'enum':
			return { kind: 'enum', values: [literal.value] }
		case 'text':
			return { kind: 'text' }
		case 'set':
			return 'of' in literal
				? { kind: 'set', values: [], of: { type: literal.of === 'text' ? { kind: 'text' } : { kind: 'number', integer: true, scale: 0 } }, ...(literal.values.length === 0 ? { empty: true } : {}) }
				: { kind: 'set', values: literal.values, literal: true, ...(literal.values.length === 0 ? { empty: true } : {}) }
		case 'duration':
			return duration(exact(numericLiteral(literal)).scale)
		case 'instant':
			return INSTANT
		default:
			return withUnit({ kind: 'number', integer: literal.type === 'integer', scale: exact(literal.value).scale, ...(literal.type === 'money' ? { currency: literal.currency } : {}) }, literal.unit)
	}
}

interface Scope {
	/** 在逐筆求值的地方（`sum`、`count`、`forall`、`exists`、`unionOver`、`intersectOver`、`collect`，性質的 `map`）時，讀得到的每一筆的清單。 */
	readonly list?: Reach<ItemSource>
	/** 可以是整份清單的位置：`record` 的欄位、`isPresent`，和 `eq`、`neq`（型別不同時的原因由它們回報）。 */
	readonly whole?: true
	/** `eq`、`neq` 比的值：這一筆裡面的清單可以整份比，包括放進 `record` 的欄位的。 */
	readonly compared?: true
	/** `isPresent` 問的值：每一筆裡面的清單也可以問有沒有給，包括放進 `record` 的欄位的。 */
	readonly presence?: true
	/** 就是 `eq`、`neq` 的一邊（不是它裡面的運算式）：清單公式的結果只有這裡能整份用。 */
	readonly side?: true
	/** 性質的 `map` 設的值：這一筆裡面的清單可以照抄（內容讀不到，只能原樣留著）。 */
	readonly copies?: true
	readonly owner: string
}

/** 逐筆求值的運算讀的 list：要是 list 名詞、`record` 名詞裡的清單、清單公式，或外面那一筆裡面的清單，記成依賴；回傳逐筆求值的範圍，list 不合法時回報、回傳 undefined。 */
function listScope(operator: { readonly list: ExpressionListSource, readonly as?: string }, path: SourcePath, scope: Scope, context: Context): Scope | undefined {
	const { list } = operator
	const at: SourcePath = [...path, 'list']
	if (typeof list !== 'string' && 'field' in list) {
		// 外面那一筆的清單已經是依賴；逐筆的運算不能讀進別的那一筆裡面，所以不沿 ref 走。
		const source = readFrom(list, scope.list)
		const full = [list.field, ...list.follow ?? []].join('.')
		const found = walkFields(context.definition, source, list.field, list.follow)
		if ('error' in found && found.error.reason === 'unknown-field')
			return void context.issues.push(diagnostic('UNKNOWN_FIELD', at, `Unknown field ${JSON.stringify(found.error.field)}`))
		if (!('error' in found) && found.segments.length > 1)
			return void context.issues.push(diagnostic('TYPE_MISMATCH', at, `${full} goes through a ref; a list is only read from the item it belongs to`))
		if ('error' in found || !isListType(found.type))
			return void context.issues.push(diagnostic('TYPE_MISMATCH', at, `${full} of ${source.name} is not a list`))
		context.written = true
		return { owner: scope.owner, list: entering<ItemSource>({ name: `${source.name}.${full}`, type: found.type }, operator, scope.list) }
	}
	// 展開之後的定義只寫名稱，名詞和公式在同一個名稱空間。
	if (context.derived && list === SINGLE)
		return { owner: scope.owner, list: entering<ItemSource>({ name: SINGLE, type: listType(context.definition, SINGLE)! }, operator, scope.list) }
	const formula = typeof list !== 'string' ? 'formula' in list ? list.formula : undefined : context.derived && !Object.hasOwn(context.definition.nouns, list) && Object.hasOwn(context.definition.formulas ?? {}, list) ? list : undefined
	if (formula !== undefined) {
		const type = Object.hasOwn(context.definition.formulas ?? {}, formula) ? context.definition.formulas![formula]!.type : undefined
		if (!type)
			return void context.issues.push(diagnostic('UNKNOWN_FORMULA', at, `Unknown formula ${JSON.stringify(formula)}`))
		context.direct.get(scope.owner)!.formulas.add(formula)
		if (type.type !== 'list')
			return void context.issues.push(diagnostic('TYPE_MISMATCH', at, `${formula} is not a list`))
		return formulaType(formula, context) && { owner: scope.owner, list: entering<ItemSource>({ name: formula, type }, operator, scope.list) }
	}
	const [name, follow] = typeof list === 'string' ? [list, []] : [(list as { noun: string }).noun, (list as { follow: readonly string[] }).follow]
	const noun = Object.hasOwn(context.definition.nouns, name) ? context.definition.nouns[name] : undefined
	if (!noun)
		return void context.issues.push(diagnostic('UNKNOWN_NOUN', at, `Unknown noun ${JSON.stringify(name)}`))
	context.direct.get(scope.owner)!.nouns.add(name)
	// 改寫集合時會讀接成的一整份（open-sets.ts），要連外面的清單一起給，才知道每一筆屬於哪一筆。
	for (let outer = context.derived ? listType(context.definition, name)?.inside : undefined; outer; outer = listType(context.definition, outer.list)?.inside)
		context.direct.get(scope.owner)!.nouns.add(outer.list)
	const found = inside(noun.type, name, follow, at, context)
	if (!found)
		return undefined
	const full = [name, ...follow].join('.')
	if (found.kind !== 'list')
		return void context.issues.push(diagnostic('TYPE_MISMATCH', at, `${full} is not a list`))
	return { owner: scope.owner, list: entering<ItemSource>({ name: full, type: found.type }, operator, scope.list) }
}

/**
 * list 的 ref 欄位（`record` 和 list 裡面的清單也算，D467 (2)），和識別值的集合：指到的名詞要存在、是 list、有識別欄位。self-ref（指到自己）可以。全部通過時回傳 true。
 */
function checkRefs(context: Context): boolean {
	const before = context.issues.length
	const check = (type: ExpressionFieldType, path: SourcePath): void => {
		if (type.type === 'record' || type.type === 'list') {
			for (const [field, inner] of Object.entries(type.fields))
				check(inner, [...path, 'fields', field])
			return
		}
		const ref = isOpenSet(type) ? type.of : type
		if (ref.type !== 'ref')
			return
		const at: SourcePath = [...path, ...(ref === type ? [] : ['of']), 'list']
		const target = Object.hasOwn(context.definition.nouns, ref.list) ? context.definition.nouns[ref.list] : undefined
		if (!target)
			context.issues.push(diagnostic('UNKNOWN_NOUN', at, `Unknown noun ${JSON.stringify(ref.list)}`))
		else if (!identityType(context.definition, ref.list))
			context.issues.push(diagnostic('TYPE_MISMATCH', at, listType(context.definition, ref.list) ? `${ref.list} has no identity; a ref points to a list with an identity` : `${ref.list} is not a list; a ref points to a list with an identity`))
	}
	for (const section of ['nouns', 'formulas'] as const) {
		for (const [name, { type }] of Object.entries(context.definition[section] ?? {}))
			check(type as ExpressionFieldType, [section, name, 'type'])
	}
	return context.issues.length === before
}

function merge(a: StaticType, b: StaticType, path: SourcePath, context: Context): StaticType | undefined {
	if (a.kind === 'absent' || b.kind === 'absent')
		return a.kind === 'absent' ? b : a
	if (a.kind === 'number' && b.kind === 'number') {
		if (!sameDimension(a, b, path, context))
			return undefined
		return withOrigins(withUnit({ kind: 'number', integer: a.integer && b.integer, scale: Math.max(a.scale, b.scale), ...(a.currency ? { currency: a.currency } : {}), ...(a.time ? { time: a.time } : {}) }, a.unit), eitherOrigin(originsOf(a), originsOf(b)))
	}
	if (a.kind === 'set' && b.kind === 'set')
		return setsMatch(a, b, false, path, context) ? joinedSets('either', a, b) : undefined
	if (a.kind === 'text' && b.kind === 'text')
		return withOrigins(a, eitherOrigin(originsOf(a), originsOf(b)))
	if (a.kind === 'enum' && b.kind === 'enum') {
		// if 的兩支一律取聯集，不在 if 報錯（由公式宣告的型別檢查）；記下每一支，比較時每一支分別和另一邊檢查。
		return withOrigins({ kind: 'enum', values: [...new Set([...a.values, ...b.values])], branches: [...branchesOf(a), ...branchesOf(b)] }, eitherOrigin(originsOf(a), originsOf(b)))
	}
	if (a.kind === 'boolean' && b.kind === 'boolean')
		return a
	if (a.kind === 'record' && b.kind === 'record') {
		if (!sameKeys(a, b, path, context, 'Cannot combine records', false))
			return undefined
		const fields: Record<string, StaticField> = {}
		for (const key of Object.keys({ ...a.fields, ...b.fields })) {
			const [field, other] = [fieldOf(a, key), fieldOf(b, key)]
			const type = inField(key, context, () => merge(field.type, other.type, path, context))
			if (!type)
				return undefined
			fields[key] = { type, optional: field.optional || other.optional }
		}
		return { kind: 'record', fields, ...(a.written && b.written ? { written: true } : {}) }
	}
	if (a.kind === 'list' && b.kind === 'list' && sameList(a.type, b.type))
		return { kind: 'list', type: a.type, ...(a.from && b.from ? { from: [...new Set([...a.from, ...b.from])] } : {}) }
	context.issues.push(diagnostic('TYPE_MISMATCH', path, a.kind === 'list' && b.kind === 'list' ? `Cannot combine two lists of different types; ${SAME_LIST}` : `Cannot combine ${describe(a)} with ${describe(b)}`))
	return undefined
}

/** 檢查 `record` 的一個欄位：這時回報的訊息前面寫出是哪一個欄位（巢狀的寫完整的路徑，例如 `response.status`）。 */
function inField<T>(key: string, context: Context, check: () => T): T {
	const before = context.issues.length
	const result = check()
	for (const issue of context.issues.splice(before)) {
		const nested = /^Field [\w.]+: /.test(issue.message)
		context.issues.push({ ...issue, message: nested ? `Field ${key}.${issue.message.slice('Field '.length)}` : `Field ${key}: ${issue.message}` })
	}
	return result
}

/** `record` 的一個欄位；沒有寫的是沒有值（{@link sameKeys} 通過之後才用）。 */
function fieldOf(record: RecordStatic, key: string): StaticField {
	return Object.hasOwn(record.fields, key) ? record.fields[key]! : { type: { kind: 'absent' }, optional: true }
}

/**
 * 兩筆 `record` 的欄位（key）相同，否則回報哪些只有一邊有。直接寫的 `{ record }` 可以省略欄位，就是沒有值（D498 (3)）；`strict`（比較）時只能省略另一邊可以沒有值的：省略一定有值的，
 * 兩邊永遠不同，是寫錯。
 */
function sameKeys(a: RecordStatic, b: RecordStatic, path: SourcePath, context: Context, what: string, strict: boolean): boolean {
	const only = (x: RecordStatic, y: RecordStatic): string[] => Object.keys(x.fields)
		.filter(key => !Object.hasOwn(y.fields, key) && !(y.written && (!strict || x.fields[key]!.optional)))
	const extra = [...only(a, b), ...only(b, a)].sort()
	if (extra.length === 0)
		return true
	context.issues.push(diagnostic('TYPE_MISMATCH', path, `${what} with different fields: only one of them has ${extra.join(', ')}`))
	return false
}

/**
 * `coalesce` 的 enum（D375、D498 (1)）：值都在其他運算元裡的那一個（例如「沒給時當成 closed」的 `closed`）不必和比較的另一邊有交集，替代的值本來就可以和它不同；
 * 其他運算元照 `if` 的每一支檢查，所以拿別的 enum 的值來替代照樣是型別錯誤。
 */
function withoutDefaults(type: EnumType, operands: readonly (StaticType | undefined)[]): EnumType {
	const enums = operands.filter((item): item is EnumType => item?.kind === 'enum')
	const kept = enums.filter((item, index) => !item.values.every(value => enums.some((other, at) => at !== index && other.values.includes(value))))
	return withOrigins({ kind: 'enum', values: type.values, ...(kept.length > 0 ? { branches: kept.flatMap(branchesOf) } : {}) }, originsOf(type)) as EnumType
}

/**
 * 時間的加減（D465）：instant − instant 是 duration；instant ± duration 是 instant；duration ± duration 是 duration。instant 是整數秒，
 * 所以和它加減的 duration 也要是整數秒（`scale` 0，不是的先 `round`）。其他組合是型別錯誤。
 */
function timeSum(node: Extract<ExpressionNode, { op: 'add' | 'sub' }>, a: NumberType, b: NumberType, path: SourcePath, context: Context): StaticType | undefined {
	const kinds = `${a.time ?? 'number'} ${node.op} ${b.time ?? 'number'}`
	if (kinds === 'duration add duration' || kinds === 'duration sub duration')
		return duration(Math.max(a.scale, b.scale))
	if (kinds === 'instant sub instant')
		return duration(0)
	if (kinds === 'instant add duration' || kinds === 'duration add instant' || kinds === 'instant sub duration') {
		if (a.scale > 0 || b.scale > 0)
			return void context.issues.push(diagnostic('SCALE_MISMATCH', path, 'An instant is whole seconds; round the duration to scale 0 before adding it to an instant'))
		return INSTANT
	}
	return void context.issues.push(diagnostic('TYPE_MISMATCH', path, node.op === 'add' ? `Cannot add ${describe(a)} and ${describe(b)}` : `Cannot subtract ${describe(b)} from ${describe(a)}`))
}

/**
 * 時間的乘除（D465）：duration 乘除沒有幣別、單位的數值是 duration，duration ÷ duration 是沒有單位的數值；scale 照乘除的規則。
 * instant 不能乘除，duration 不和帶單位、幣別的數值混用。
 */
function timeProduct(node: Extract<ExpressionNode, { op: 'mul' | 'div' }>, a: NumberType, b: NumberType, path: SourcePath, context: Context): StaticType | undefined {
	const scale = node.scale ?? a.scale + b.scale
	if (node.op === 'mul' && ((a.time === 'duration' && plainNumber(b)) || (b.time === 'duration' && plainNumber(a))))
		return duration(scale)
	if (node.op === 'div' && a.time === 'duration' && plainNumber(b))
		return duration(scale)
	if (node.op === 'div' && a.time === 'duration' && b.time === 'duration')
		return { kind: 'number', integer: scale === 0, scale }
	return void context.issues.push(diagnostic('TYPE_MISMATCH', path, `Cannot ${node.op === 'mul' ? 'multiply' : 'divide'} ${describe(a)} by ${describe(b)}; a duration is multiplied or divided by a number without currency or unit, or divided by a duration`))
}

/** 乘除的結果：幣別照 money 的規則，單位把指數相加減（D359）；scale 沒有指定時是兩邊相加。 */
function product(node: Extract<ExpressionNode, { op: 'mul' | 'div' }>, a: NumberType, b: NumberType, path: SourcePath, context: Context): StaticType | undefined {
	if (a.time || b.time)
		return timeProduct(node, a, b, path, context)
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
	let unit: Unit | undefined
	try {
		unit = node.op === 'mul' ? multiplyUnits(a.unit, b.unit) : divideUnits(a.unit, b.unit)
	}
	catch {
		return void context.issues.push(diagnostic('UNIT_INVALID', path, 'The unit exponent is too large'))
	}
	const scale = node.scale ?? a.scale + b.scale
	// 結果的小數位數是 0、又不是金額時就是整數（明確給了 scale 0 的除法和乘法也算）。
	const integer = scale === 0 && !currency && (node.scale !== undefined || (a.integer && b.integer))
	return withUnit({ kind: 'number', integer, scale, ...(currency ? { currency } : {}) }, unit)
}

/** 往裡面走時，{@link Scope} 的 `whole` 只有 `if`、`coalesce` 選的值還算。 */
function within(scope: Scope, keep: boolean): Scope {
	return keep || !scope.whole ? scope : { owner: scope.owner, ...(scope.list ? { list: scope.list } : {}) }
}

const declaredOnly = (keys: readonly string[], verb: 'is' | 'holds', list: string): string => `${keys.join('.')} ${verb} a list inside each item of ${list}. Read its items with ${LIST_READERS} over { field, of }; as a whole it can only be compared with eq and neq, asked for with isPresent, or left as it is in a map`

/** 推運算式的型別。 */
function infer(node: ExpressionNode, path: SourcePath, around: Scope, context: Context): StaticType | undefined {
	const { side, ...scope } = around
	const found = inferred(node, path, 'op' in node ? within(scope, node.op === 'if' || node.op === 'coalesce') : scope, context)
	if (found?.kind === 'list' && scope.whole)
		// 整份清單當成值要用代號（lowering.ts），所以沒有 `record` 的定義也要展開。
		context.written = true
	if (found?.kind === 'list' && scope.whole && !side && 'formula' in node && !node.follow)
		return void context.issues.push(diagnostic('TYPE_MISMATCH', path, `${node.formula} gives a list; as a whole it can only be one side of eq or neq, and its items are read with ${LIST_READERS}`))
	if (found?.kind !== 'list' || scope.whole)
		return found
	const name = 'noun' in node ? node.noun : 'formula' in node ? node.formula : ''
	return void context.issues.push(diagnostic('TYPE_MISMATCH', path, `${[name, ...'follow' in node ? node.follow ?? [] : []].join('.')} is a list; read its items with ${LIST_READERS}`))
}

/** 形狀已經由 shape.ts 檢查過，這裡只處理引用和型別。 */
function inferred(node: ExpressionNode, path: SourcePath, scope: Scope, context: Context): StaticType | undefined {
	const deps = context.direct.get(scope.owner)!
	if ('literal' in node)
		return literalType(node.literal)
	if ('absent' in node)
		return { kind: 'absent' }
	if ('noun' in node) {
		const name = node.noun
		const noun = Object.hasOwn(context.definition.nouns, name) ? context.definition.nouns[name] : undefined
		if (!noun)
			return void context.issues.push(diagnostic('UNKNOWN_NOUN', path, `Unknown noun ${JSON.stringify(name)}`))
		deps.nouns.add(name)
		// `record` 展開之後的欄位受外層「有沒有給」限制，讀它就要一起看外層（lowering.ts）。
		// 有 `onlyIf` 的也要看決定它有沒有的欄位。
		const governed = [name]
		for (const each of governed) {
			const { within: outer, onlyIf } = context.definition.nouns[each]!.type as ExpressionScalarType
			for (const other of [...(outer === undefined ? [] : [outer]), ...Object.keys(onlyIf ?? {})]) {
				if (!governed.includes(other))
					governed.push(other)
				deps.nouns.add(other)
			}
		}
		const found = inside(noun.type, name, node.follow, path, context)
		if (!found || !holdsList((walkRecord(noun.type as FieldType, node.follow ?? []) as { type: FieldType }).type))
			return found
		const full = [name, ...node.follow ?? []].join('.')
		const known = context.located.get(full) ?? located(found, full)
		context.located.set(full, known)
		return known
	}
	if ('formula' in node) {
		if (!Object.hasOwn(context.definition.formulas ?? {}, node.formula))
			return void context.issues.push(diagnostic('UNKNOWN_FORMULA', path, `Unknown formula ${JSON.stringify(node.formula)}`))
		deps.formulas.add(node.formula)
		const type = formulaType(node.formula, context)
		return type && (node.follow ? inside(context.definition.formulas![node.formula]!.type, node.formula, node.follow, path, context) : type)
	}
	if ('record' in node) {
		context.written = true
		const fields: Record<string, StaticField> = {}
		let ok = true
		for (const [key, value] of Object.entries(node.record)) {
			const type = infer(value, [...path, 'record', key], { ...scope, whole: true }, context)
			ok = type !== undefined && ok
			fields[key] = { type: type ?? { kind: 'absent' }, optional: type?.kind === 'absent' }
		}
		return ok ? { kind: 'record', fields, written: true } : undefined
	}
	if ('field' in node) {
		// 形狀檢查保證 field 只在逐筆求值的地方；list 不合法時不會往下推，所以這裡一定有 list。
		const source = readFrom(node, scope.list)
		const read = walkFields(context.definition, source, node.field, node.follow)
		if ('error' in read) {
			const { at, reason, field, list, type } = read.error
			const where = at === 0 ? path : [...path, 'follow', at - 1]
			if (type && isListType(type))
				return void context.issues.push(diagnostic('TYPE_MISMATCH', where, declaredOnly([node.field, ...(node.follow ?? []).slice(0, at)], 'is', source.name)))
			return void context.issues.push(reason === 'not-followed'
				? diagnostic('TYPE_MISMATCH', where, `${field} of ${list} is neither a ref nor a record; follow reads along refs and into records`)
				: diagnostic('UNKNOWN_FIELD', where, `Unknown field ${JSON.stringify(field)}`))
		}
		// 沿 ref 讀到的 list 也是輸入（D487 (1)：讀到對方那一筆時對方是必要的輸入）。
		read.segments.slice(1)
			.forEach(segment => deps.nouns.add(segment.list))
		if (holdsList(read.type) && scope.whole && scope.copies)
			// 沿 ref 讀到別的那一筆的清單時，名稱從 ref 欄位開始，不會和自己的相同。
			return located(staticField(context.definition, read.type), ['', node.field, ...node.follow ?? []].join('.'))
		if (holdsList(read.type) && scope.compared && read.segments.length > 1)
			return void context.issues.push(diagnostic('TYPE_MISMATCH', path, `${[node.field, ...node.follow ?? []].join('.')} goes through a ref; a list is only read from the item it belongs to`))
		if (holdsList(read.type) && !scope.presence && !scope.compared)
			return void context.issues.push(diagnostic('TYPE_MISMATCH', path, declaredOnly([node.field, ...node.follow ?? []], isListType(read.type) ? 'is' : 'holds', source.name)))
		const found = staticField(context.definition, read.type)
		const list = identityOrigin(context.definition, read)
		return list === undefined ? found : withOrigins(found, [originOf(context.definition, list)])
	}
	if ('position' in node) {
		const { name, type } = readFrom({ of: node.position }, scope.list)
		// 改寫集合的 `count` 用位置決定重複的值算在哪一筆（open-sets.ts），哪一筆都一樣。
		return isOrdered(type) || context.derived
			? { kind: 'number', integer: true, scale: 0 }
			: void context.issues.push(diagnostic('TYPE_MISMATCH', path, `The order of the items of ${name} is not part of its value, so an item has no position; declare "ordered": true on the list`))
	}
	switch (node.op) {
		case 'add':
		case 'sub': {
			const [a, b] = node.args.map((arg, index) => infer(arg, [...path, 'args', index], scope, context))
			if (!numeric(a, [...path, 'args', 0], context) || !numeric(b, [...path, 'args', 1], context))
				return undefined
			if (a.time || b.time)
				return timeSum(node, a, b, path, context)
			if (!sameDimension(a, b, path, context))
				return undefined
			return withUnit({ kind: 'number', integer: a.integer && b.integer, scale: Math.max(a.scale, b.scale), ...(a.currency ? { currency: a.currency } : {}) }, a.unit)
		}
		case 'mul':
		case 'div': {
			const [a, b] = node.args.map((arg, index) => infer(arg, [...path, 'args', index], scope, context))
			if (!numeric(a, [...path, 'args', 0], context) || !numeric(b, [...path, 'args', 1], context))
				return undefined
			const result = product(node, a, b, path, context)
			if (result)
				context.products.set(node, scalarOf(result as NumberType))
			return result
		}
		case 'round': {
			const a = infer(node.arg, [...path, 'arg'], scope, context)
			if (!numeric(a, [...path, 'arg'], context))
				return undefined
			if (a.time === 'instant')
				return void context.issues.push(diagnostic('TYPE_MISMATCH', [...path, 'arg'], 'An instant is already whole seconds; round a duration instead'))
			if (a.time === 'duration')
				return duration(node.scale)
			return withUnit({ kind: 'number', integer: node.scale === 0 && !a.currency, scale: node.scale, ...(a.currency ? { currency: a.currency } : {}) }, a.unit)
		}
		case 'min':
		case 'max': {
			const types = node.args.map((arg, index) => infer(arg, [...path, 'args', index], scope, context))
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
		case 'coalesce': {
			const types = node.args.map((arg, index) => infer(arg, [...path, 'args', index], scope, context))
			let result: StaticType | undefined = { kind: 'absent' }
			for (const type of types)
				result = result && type && merge(result, type, path, context)
			return result?.kind === 'enum' ? withoutDefaults(result, types) : result
		}
		case 'if': {
			const condition = checkPredicate(node.condition, [...path, 'condition'], within(scope, false), context)
			const a = infer(node.then, [...path, 'then'], scope, context)
			const b = infer(node.else, [...path, 'else'], scope, context)
			return condition && a && b ? merge(a, b, path, context) : undefined
		}
		case 'sum': {
			const inner = listScope(node, path, scope, context)
			if (!inner)
				return undefined
			const where = node.where === undefined || checkPredicate(node.where, [...path, 'where'], inner, context)
			const of = infer(node.of, [...path, 'of'], inner, context)
			if (!where || !numeric(of, [...path, 'of'], context))
				return undefined
			if (of.time === 'instant')
				return void context.issues.push(diagnostic('TYPE_MISMATCH', [...path, 'of'], 'Cannot add instants; sum durations instead'))
			return withOrigins(of, undefined)
		}
		case 'checked': {
			context.expanded = true
			if (node.reads !== undefined)
				deps.nouns.add(node.reads)
			const before = (['evaluated', 'needs'] as const).flatMap(key => (node[key] ?? []).map((item, index) => infer(item, [...path, key, index], scope, context)))
			const arg = infer(node.arg, [...path, 'arg'], scope, context)
			return before.every(Boolean) ? arg : undefined
		}
		case 'foldCase': {
			const a = infer(node.arg, [...path, 'arg'], scope, context)
			return isText(a, [...path, 'arg'], context) ? { kind: 'text' } : undefined
		}
		case 'union':
		case 'intersect':
		case 'difference': {
			const [a, b] = node.args.map((arg, index) => infer(arg, [...path, 'args', index], scope, context))
			// 兩邊直接寫的字面值的聯集是把值列出來，沒有交集不是寫錯（D537）；交集、差集沒有交集時結果永遠相同，照舊要有交集。
			const listed = node.op === 'union' && node.args.every(arg => 'literal' in arg)
			if (!isSet(a, [...path, 'args', 0], context) || !isSet(b, [...path, 'args', 1], context) || !setsMatch(a, b, !listed, path, context, node.op === 'union'))
				return undefined
			return joinedSets(node.op, a, b)
		}
		case 'count': {
			// 兩種 `count` 由形狀分辨（D467 (3)）：有 `arg` 是集合的值的個數，有 `list` 是 list 的筆數。
			if ('arg' in node) {
				const a = infer(node.arg, [...path, 'arg'], scope, context)
				return isSet(a, [...path, 'arg'], context) ? { kind: 'number', integer: true, scale: 0 } : undefined
			}
			const inner = listScope(node, path, scope, context)
			if (!inner || (node.where !== undefined && !checkPredicate(node.where, [...path, 'where'], inner, context)))
				return undefined
			return { kind: 'number', integer: true, scale: 0 }
		}
		case 'unionOver':
		case 'intersectOver': {
			const inner = listScope(node, path, scope, context)
			const of = inner && infer(node.of, [...path, 'of'], inner, context)
			if (!isSet(of, [...path, 'of'], context))
				return undefined
			if (node.op === 'intersectOver' && of.of)
				return void context.issues.push(diagnostic('TYPE_MISMATCH', path, `The intersection over no items at all is every possible value, and ${describe(of)} has no such set; write forall over the list with contains instead`))
			if (node.op === 'intersectOver')
				context.universes.set(JSON.stringify(path), of.values)
			return of
		}
		case 'collect':
			return collected(node, path, scope, context)
		case 'concat':
			// 形狀檢查保證它只是清單公式的整個運算式，由 `listFormula` 一份一份檢查。
			return notLowered()
	}
}

/** `limit`：在清單外面求的整數，沒有單位；字面值不能是負的。 */
function checkLimit(limit: ExpressionNode, path: SourcePath, scope: Scope, context: Context): boolean {
	const type = infer(limit, path, scope, context)
	if (!type)
		return false
	if (type.kind !== 'number' || !type.integer || !plainNumber(type)) {
		context.issues.push(diagnostic('TYPE_MISMATCH', path, `limit is how many items to keep, an integer without a unit; found ${describe(type)}`))
		return false
	}
	if ('literal' in limit && BigInt((limit.literal as { value: string }).value) < 0n) {
		context.issues.push(diagnostic('TYPE_MISMATCH', path, 'limit is how many items to keep; it cannot be negative'))
		return false
	}
	return true
}

/** 清單公式的型別裡每個欄位：還不能有清單；ref 要直接取自指到同一個 list 的 ref，或那個 list 自己的識別欄位，這樣它指到的那一筆一定存在。 */
function checkListFields(node: ExpressionCollect, source: ItemSource, name: string, type: DeepReadonly<ExpressionListType>, context: Context): boolean {
	/** `value` 的 `keys` 是不是一定指到 `list` 的某一筆。 */
	const pointsTo = (value: ExpressionNode | undefined, keys: readonly string[], list: string): boolean => {
		if (value === undefined || 'absent' in value)
			return true
		if ('record' in value)
			return keys.length > 0 && pointsTo(Object.hasOwn(value.record, keys[0]!) ? value.record[keys[0]!] : undefined, keys.slice(1), list)
		if ('op' in value)
			return value.op === 'if' ? [value.then, value.else].every(item => pointsTo(item, keys, list)) : value.op === 'coalesce' && value.args.every(item => pointsTo(item, keys, list))
		if (!('field' in value) || (value.of !== undefined && value.of !== node.as))
			return false
		const walk = walkFields(context.definition, source, value.field, [...value.follow ?? [], ...keys])
		if ('error' in walk)
			return false
		return identityOrigin(context.definition, walk) === list
	}
	const check = (fields: Readonly<Record<string, FieldType>>, keys: readonly string[]): boolean => Object.entries(fields)
		.map(([key, field]) => {
			const all = [...keys, key]
			const path: SourcePath = ['formulas', name, 'type', ...all.flatMap(item => ['fields', item])]
			if (isRecordType(field))
				return check(field.fields, all)
			if (isListType(field)) {
				context.issues.push(diagnostic('TYPE_MISMATCH', path, 'The items of a list formula cannot have lists inside yet'))
				return false
			}
			if (isOpenSet(field)) {
				context.issues.push(diagnostic('TYPE_MISMATCH', path, 'The items of a list formula cannot have sets of text, integers or refs inside yet'))
				return false
			}
			const from = node.of ?? { field: all[0]! }
			if (field.type !== 'ref' || pointsTo(from, node.of ? all : all.slice(1), field.list))
				return true
			context.issues.push(diagnostic('TYPE_MISMATCH', path, `A ref in a list formula is taken as it is from a ref to ${field.list}, or from the identity of ${field.list}; for any other value give the field the type of that identity`))
			return false
		})
		.every(Boolean)
	return check(type.fields as Readonly<Record<string, FieldType>>, [])
}

/** 清單公式：每一筆放得進宣告的欄位，順序算內容時結果要有順序。改寫出來的定義由作者寫的那一份保證，不再檢查 ref。 */
function listFormula(name: string, type: DeepReadonly<ExpressionListType>, expression: ExpressionNode, context: Context): boolean {
	const path: SourcePath = ['formulas', name]
	// 接起來的每一份各自放得進型別；問題指到那一份。
	return collectsOf(expression, [...path, 'expression'])
		.map(([part, at]) => listPart(name, type, part, at, isConcat(expression) ? at : path, context))
		.every(Boolean)
}
/** 清單公式的一份 `collect`，`at` 是它的位置；放不進型別時指到 `path`。 */
function listPart(name: string, type: DeepReadonly<ExpressionListType>, expression: ExpressionNode, at: SourcePath, path: SourcePath, context: Context): boolean {
	const scope: Scope = { owner: `formula:${name}` }
	if ('op' in expression && expression.op === 'checked') {
		// 展開之後，`record` 裡面的清單有沒有給寫在外面（lowering.ts）。
		context.expanded = true
		if (expression.reads !== undefined)
			context.direct.get(scope.owner)!.nouns.add(expression.reads)
		const needs = (expression.needs ?? []).map((need, index) => infer(need, [...at, 'needs', index], scope, context))
		return needs.every(Boolean) && listPart(name, type, expression.arg, at, path, context)
	}
	const node = expression as ExpressionCollect
	const of = collected(node, at, scope, context)
	// `collected` 已經查過來源，這裡一定有。
	const source = of && listScope(node, at, scope, context)?.list?.item
	if (!of || !source)
		return false
	if (of.kind !== 'record') {
		context.issues.push(diagnostic('TYPE_MISMATCH', [...at, 'of'], `Each item of a list is a record; write of as { record: { <field>: <expression> } }, found ${describe(of)}`))
		return false
	}
	const ordered = type.ordered !== true || node.orderBy !== undefined || placedLast(source.type, node)
	if (!ordered)
		context.issues.push(diagnostic('TYPE_MISMATCH', path, `The type declares "ordered": true, but the order of the items of ${source.name} is not part of its value; write orderBy, or declare "ordered": true on that list`))
	const placed = context.derived || checkListFields(node, source, name, type, context)
	return placed && fits(of, { type: 'record', fields: type.fields } as ExpressionFieldType, path, context) && ordered
}

/** `collect` 每一筆算出來的：`of` 的型別，沒寫 `of` 是整筆的 `record`。 */
function collected(node: ExpressionCollect, path: SourcePath, scope: Scope, context: Context): StaticType | undefined {
	const inner = listScope(node, path, scope, context)
	if (!inner)
		return undefined
	const { name, type } = inner.list!.item
	const where = node.where === undefined || checkPredicate(node.where, [...path, 'where'], inner, context)
	const ordered = (node.orderBy ?? []).map(({ by }, index) => {
		const at = [...path, 'orderBy', index, 'by']
		const key = infer(by, at, inner, context)
		if (key && key.kind !== 'number' && key.kind !== 'text')
			return void context.issues.push(diagnostic('TYPE_MISMATCH', at, `Items are ordered by numbers, times or text, found ${describe(key)}`))
		context.sortsText ||= key?.kind === 'text'
		return key
	})
	if (node.limit !== undefined && !checkLimit(node.limit, [...path, 'limit'], scope, context))
		return undefined
	if (node.orderBy === undefined && node.limit !== undefined && !placedLast(type, node))
		return void context.issues.push(diagnostic('TYPE_MISMATCH', [...path, 'limit'], `The order of the items of ${name} is not part of its value, so limit has no first items to keep; write orderBy, or declare "ordered": true on the list`))
	if (node.orderBy === undefined && node.first && !placedLast(type, node))
		return void context.issues.push(diagnostic('TYPE_MISMATCH', path, `The order of the items of ${name} is not part of its value, so none of them comes first; write orderBy, or declare "ordered": true on the list`))
	const of = node.of === undefined ? staticField(context.definition, { type: 'record', fields: type.fields } as FieldType) : infer(node.of, [...path, 'of'], inner, context)
	if (!where || !of || !ordered.every(Boolean))
		return undefined
	const at = node.of === undefined ? path : [...path, 'of']
	if (hasList(of))
		return void context.issues.push(diagnostic('TYPE_MISMATCH', at, `collect cannot give ${holdsOpenSet(of) ? 'a list or a set of text, integers or refs' : 'a list'} yet, and ${node.of === undefined ? `the items of ${name} have ${holdsOpenSet(of) ? 'one' : 'lists'} inside` : 'of has one'}; write the fields to take in of, without ${holdsOpenSet(of) ? 'it' : 'the lists'}`))
	if (of.kind === 'absent' && !node.first)
		return void context.issues.push(diagnostic('TYPE_MISMATCH', at, 'of never has a value; every item of a list is a record'))
	if (of.kind === 'absent' && !context.derived)
		return void context.issues.push(diagnostic('TYPE_MISMATCH', at, 'of never has a value, so collect never has one'))
	if (of.kind === 'record')
		// 選到的一筆要逐欄算，沒有宣告 `record` 型別的定義也要展開。
		context.written = true
	return of
}

/** 值是清單、文字或整數這種集合（展開之後也是清單），或是裡面有它們的 `record`。 */
function hasList(type: StaticType): boolean {
	return type.kind === 'list' || (type.kind === 'set' && type.of !== undefined) || (type.kind === 'record' && Object.values(type.fields)
		.some(field => hasList(field.type)))
}

/** `follow` 讀到的 `record` 欄位的型別；沒有 `follow` 時是整個的型別。 */
function inside(type: ExpressionValueType, name: string, follow: readonly string[] | undefined, path: SourcePath, context: Context): StaticType | undefined {
	const read = walkRecord(type as FieldType, follow ?? [])
	if (!('error' in read))
		return staticField(context.definition, read.type)
	const { at, reason } = read.error
	const before = [name, ...follow!.slice(0, at)].join('.')
	const list = reason === 'not-record' && (walkRecord(type as FieldType, follow!.slice(0, at)) as { type: FieldType }).type.type === 'list'
	return void context.issues.push(reason === 'not-record'
		? list ? diagnostic('TYPE_MISMATCH', [...path, 'follow', at], `${before} is a list; read its items with ${LIST_READERS}`) : diagnostic('TYPE_MISMATCH', [...path, 'follow', at], `${before} is not a record; follow reads into a record`)
		: diagnostic('UNKNOWN_FIELD', [...path, 'follow', at], `Unknown field ${JSON.stringify(follow![at])} of ${before}`))
}

function isText(type: StaticType | undefined, path: SourcePath, context: Context): boolean {
	if (type === undefined || type.kind === 'text')
		return type !== undefined
	context.issues.push(diagnostic('TYPE_MISMATCH', path, `Expected text, found ${describe(type)}`))
	return false
}

function isSet(type: StaticType | undefined, path: SourcePath, context: Context): type is SetType {
	if (type === undefined)
		return false
	if (type.kind !== 'set') {
		context.issues.push(diagnostic('TYPE_MISMATCH', path, `Expected a set, found ${describe(type)}`))
		return false
	}
	return true
}

/**
 * 兩個集合的運算（聯集、交集、差集、子集合）：兩邊可以放的值要有交集，沒有交集時是不同 enum 的集合，是型別錯誤（D466，和 enum
 * 的比較同一條規則，D375）。空的集合字面值沒有值，和任何集合都可以運算。`union` 的兩邊都只有寫出來的值（例如 `if` 的每一支都是字面值）時，訊息附上怎麼改（D537）。
 */
function setsOverlap(a: SetType, b: SetType, path: SourcePath, context: Context, union: boolean): boolean {
	if (context.derived || a.values.length === 0 || b.values.length === 0 || a.values.some(value => b.values.includes(value)))
		return true
	context.issues.push(diagnostic('TYPE_MISMATCH', path, `No value of set {${a.values.join(', ')}} is a value of set {${b.values.join(', ')}}${union && a.literal && b.literal ? '; to combine values of the same enum written here, list them in one set literal, or move one side into a formula that declares the set type' : ''}`))
	return false
}

/** 值是文字、整數或識別值的集合，或是裡面有它的 `record`。 */
function holdsOpenSet(type: StaticType): boolean {
	return (type.kind === 'set' && type.of !== undefined) || (type.kind === 'record' && Object.values(type.fields)
		.some(field => holdsOpenSet(field.type)))
}

/**
 * 兩個集合能不能一起算：都是 enum 值時照 {@link setsOverlap}（`overlap` 是 false 時不用有交集：`if` 的兩支取聯集，直接寫的兩個字面值的 `union` 也是，D537），其他的照裡面的值能不能用 `eq` 比，而且不能是不同清單的識別值（{@link sameLists}；`if` 的兩支可以，選了哪一支再和別的比）。寫出來的空集合和誰都可以。識別值是 enum 的集合可以和寫出來的 enum 值
 * 一起算，還不能和 enum 值的集合的名詞、欄位、公式一起算。`union` 是在算聯集，只影響訊息。
 */
function setsMatch(a: SetType, b: SetType, overlap: boolean, path: SourcePath, context: Context, union = false): boolean {
	if (!a.of && !b.of)
		return !overlap || setsOverlap(a, b, path, context, union)
	if (a.empty || b.empty)
		return true
	const [x, y] = [a, b].map(set => set.of?.type ?? (set.literal ? { kind: 'enum' as const, values: set.values } : undefined))
	const comparableValues = x?.kind === 'number' && y?.kind === 'number'
		? sameDimension(x, y, path, context)
		: x?.kind === 'enum' && y?.kind === 'enum'
			? !overlap || overlapping({ kind: 'enum', values: x.values }, { kind: 'enum', values: y.values }, path, context)
			: x?.kind === 'text' && y?.kind === 'text' ? true : undefined
	if (comparableValues !== undefined)
		return comparableValues && (!overlap || sameLists(a, b, path, context))
	const refs = [a, b].some(set => set.of?.type.kind === 'enum') && (!a.of || !b.of)
	context.issues.push(diagnostic('TYPE_MISMATCH', path, `Cannot combine ${describe(a)} with ${a.of ? describe(b) : 'a set of refs'}${refs ? '; refs whose identity is an enum only combine with enum values written as a literal' : ''}`))
	return false
}

/**
 * 識別值不能和另一份清單的識別值一起算（D551 (12)）：兩個集合的運算，和 `contains` 問集合 `a` 裡有沒有 `b`。寫了同一個 `identitiesOf` 的算同一份。`if` 選出來的照 enum 的比較（{@link overlapping}）：每一支要和另一邊的某一支來自同一份清單；一般的值和誰都可以。
 */
function sameLists(a: SetType, b: StaticType, path: SourcePath, context: Context): boolean {
	const [x, y] = [originsOf(a), originsOf(b)]
	const alone = (lists: Origins, others: Origins) => others.includes(undefined) ? undefined : lists.find(list => list !== undefined && !others.includes(list))
	const [left, right] = [alone(x, y), alone(y, x)]
	if (context.derived || (left === undefined && right === undefined))
		return true
	const kind = a.of!.type.kind
	const values = kind === 'number' ? 'integers' : kind === 'enum' ? 'enum values' : 'text'
	const [one, other] = [left ?? x.join(' or '), right ?? y.join(' or ')]
	const why = 'they belong to different lists'
	const taken = kind === 'enum' ? '' : ': a field in its own type, a noun through a formula of that type'
	context.issues.push(diagnostic('TYPE_MISMATCH', path, b.kind === 'set'
		? `Cannot combine identities of ${one} with identities of ${other}: ${why}. To combine them as plain ${values}, declare ${kind === 'enum' ? 'both as sets' : 'one of them as a set'} of ${values}${taken}`
		: `Cannot look for an identity of ${other} in a set of identities of ${one}: ${why}. To compare them as plain ${values}, declare the set as a set of ${values}${taken}`))
	return false
}

/** 兩個能一起算的集合算出來的型別；`either` 是 `if`、`coalesce` 選其中一個。每一個值都指得到的清單記下來（`lists`），結果才放得進識別值的集合。 */
function joinedSets(op: 'union' | 'intersect' | 'difference' | 'either', a: SetType, b: SetType): SetType {
	if (!a.of && !b.of)
		return { kind: 'set', values: [...new Set([...a.values, ...b.values])], ...(a.literal && b.literal ? { literal: true } : {}), ...(a.empty && b.empty ? { empty: true } : {}) }
	if (a.empty || b.empty)
		return a.empty && (b.of || !b.empty) ? b : a
	const values = (set: SetType): readonly string[] => set.of ? (set.of.type as EnumType).values : set.values
	const type: StaticType = (a.of ?? b.of)!.type.kind === 'enum' ? { kind: 'enum', values: [...new Set([...values(a), ...values(b)])] } : (a.of ?? b.of)!.type
	const [x, y] = [originsOf(a), originsOf(b)]
	// 兩邊都是識別值、但不是同一份清單的那幾種組合不算：不能一起算的已經報了。
	const pairs = x.flatMap(left => y.filter(right => left === right || left === undefined || right === undefined)
		.map(right => op === 'intersect' ? left ?? right : left === right ? left : undefined))
	const origins = op === 'either' ? eitherOrigin(x, y) : op === 'difference' ? x : [...new Set(pairs)]
	const [one, other] = [a.of?.lists ?? [], b.of?.lists ?? []]
	const lists = op === 'difference' ? one : op === 'intersect' ? [...new Set([...one, ...other])] : one.filter(list => other.includes(list))
	return { kind: 'set', values: [], of: { type, ...(lists.length === 0 ? {} : { lists }), ...(origins.some(item => item !== undefined) ? { origins } : {}) } }
}

/** 一個 enum 型別的每一支：`if` 合起來的是它記下的每一支，其他的是它自己。 */
function branchesOf(type: EnumType): readonly (readonly string[])[] {
	return type.branches ?? [type.values]
}

/**
 * enum 的比較（`eq`、`neq`、`in` 的每個選項）：兩邊的值要有交集，沒有交集時比較的結果永遠相同，是型別錯誤（enum 字面值的型別就是它那一個
 * 值）。一邊是 `if` 時，每一支分別和另一邊檢查（巢狀的 `if` 已經展開）。
 */
function overlapping(a: EnumType, b: EnumType, path: SourcePath, context: Context): boolean {
	if (context.derived)
		return true
	const disjoint = (values: readonly string[], other: readonly string[]) => !values.some(value => other.includes(value))
	// 兩邊都不是 if 時就是兩邊比；是 if 的一邊逐支和另一邊（整個）比。
	const failures = (a.branches || !b.branches ? branchesOf(a) : [])
		.filter(values => disjoint(values, b.values))
		.map(values => [values, b.values] as const)
	if (b.branches) {
		failures.push(...b.branches.filter(values => disjoint(values, a.values))
			.map(values => [values, a.values] as const))
	}
	for (const [values, other] of failures)
		context.issues.push(diagnostic('TYPE_MISMATCH', path, `No value of enum {${values.join(', ')}} is a value of enum {${other.join(', ')}}`))
	return failures.length === 0
}

/**
 * 比較的兩邊：數值同類（包括同樣是 duration 或 instant）、同幣別、同單位；enum 的值要有交集；text 照碼位比先後（D497）；boolean 只能比相等。集合
 * 不能直接比（D466 只有包含、子集合和是否為空），兩個集合相等寫成兩個方向的 `subset`。
 */
function comparable(a: StaticType, b: StaticType, ordered: boolean, path: SourcePath, context: Context): boolean {
	if (a.kind === 'absent' || b.kind === 'absent') {
		context.issues.push(diagnostic('TYPE_MISMATCH', path, '{ absent: true } is not compared with anything; ask whether there is a value with isPresent'))
		return false
	}
	if (a.kind === 'number' && b.kind === 'number')
		return sameDimension(a, b, path, context)
	if (!ordered && a.kind === 'list' && b.kind === 'list')
		return comparableLists(a.type, b.type, path, context)
	if (!ordered && a.kind === 'enum' && b.kind === 'enum')
		return overlapping(a, b, path, context)
	if (!ordered && a.kind === 'record' && b.kind === 'record')
		return comparableRecords(a, b, path, context)
	if (a.kind === b.kind && (a.kind === 'text' || (!ordered && a.kind !== 'set')))
		return true
	context.issues.push(diagnostic('TYPE_MISMATCH', path, a.kind === 'set' || b.kind === 'set' ? 'Sets are compared with subset, contains and isEmpty' : ordered ? `Cannot order ${describe(a)} and ${describe(b)}` : `Cannot compare ${describe(a)} with ${describe(b)}`))
	return false
}

/** 兩份清單：同一種型別才比得起來（{@link sameList}），怎樣算相同看型別的 `ordered`（lowering.ts）。 */
function comparableLists(a: DeepReadonly<ExpressionListType>, b: DeepReadonly<ExpressionListType>, path: SourcePath, context: Context): boolean {
	if (sameList(a, b))
		return true
	context.issues.push(diagnostic('TYPE_MISMATCH', path, `Cannot compare two lists of different types; ${SAME_LIST}`))
	return false
}

/** 兩筆 `record`：欄位相同，每個欄位都比得起來，清單的欄位照 {@link comparableLists}。集合的欄位逐值比；一邊一定沒有值的欄位也比得起來（另一邊有沒有值）。 */
function comparableRecords(a: RecordStatic, b: RecordStatic, path: SourcePath, context: Context): boolean {
	return sameKeys(a, b, path, context, 'Cannot compare records', true) && Object.keys({ ...a.fields, ...b.fields })
		.map((key) => {
			const [x, y] = [fieldOf(a, key).type, fieldOf(b, key).type]
			if (x.kind === 'absent' || y.kind === 'absent')
				return true
			return inField(key, context, () => x.kind === 'set' && y.kind === 'set' ? setsMatch(x, y, true, path, context) : comparable(x, y, false, path, context))
		})
		.every(Boolean)
}

function checkPredicate(node: ExpressionPredicate, path: SourcePath, around: Scope, context: Context): boolean {
	const scope = within(around, false)
	if ('predicate' in node) {
		// 形狀檢查保證具名的 Predicate 不在 sum 裡。
		const name = node.predicate
		if (!Object.hasOwn(context.definition.predicates ?? {}, name)) {
			context.issues.push(diagnostic('UNKNOWN_PREDICATE', path, `Unknown predicate ${JSON.stringify(name)}`))
			return false
		}
		context.direct.get(scope.owner)!.predicates.add(name)
		return namedPredicate(name, context)
	}
	switch (node.op) {
		case 'in': {
			const left = infer(node.args[0], [...path, 'args', 0], scope, context)
			const options = node.args[1].map((arg, index) => infer(arg, [...path, 'args', 1, index], scope, context))
			// text 不收 in（D467 (1)），集合用 contains（D466）。
			if (left?.kind === 'record') {
				context.issues.push(diagnostic('TYPE_MISMATCH', [...path, 'args', 0], 'Records are compared with eq and neq'))
				return false
			}
			if (left?.kind === 'text' || left?.kind === 'set') {
				context.issues.push(diagnostic('TYPE_MISMATCH', [...path, 'args', 0], left.kind === 'text' ? 'Text is compared with eq, neq, gt, gte, lt, lte and matches' : 'Sets are compared with subset, contains and isEmpty'))
				return false
			}
			if (left?.kind === 'number')
				context.sides.set(JSON.stringify(path), [left.scale, left.scale])
			return Boolean(left && options.every((option, index) => option && comparable(left, option, false, [...path, 'args', 1, index], context)))
		}
		case 'contains': {
			const [set, element] = node.args.map((arg, index) => infer(arg, [...path, 'args', index], scope, context))
			if (!isSet(set, [...path, 'args', 0], context) || element === undefined)
				return false
			if (set.of) {
				if (set.of.type.kind === element.kind)
					return comparable(set.of.type, element, false, path, context) && sameLists(set, element, path, context)
				context.issues.push(diagnostic('TYPE_MISMATCH', [...path, 'args', 1], `Expected a value of ${describe(set)}, found ${describe(element)}`))
				return false
			}
			if (element.kind !== 'enum') {
				context.issues.push(diagnostic('TYPE_MISMATCH', [...path, 'args', 1], `Expected an enum value, found ${describe(element)}`))
				return false
			}
			return set.values.length === 0 || overlapping({ kind: 'enum', values: set.values }, element, path, context)
		}
		case 'subset': {
			const [a, b] = node.args.map((arg, index) => infer(arg, [...path, 'args', index], scope, context))
			return isSet(a, [...path, 'args', 0], context) && isSet(b, [...path, 'args', 1], context) && setsMatch(a, b, true, path, context)
		}
		case 'isPresent':
			return infer(node.args[0], [...path, 'args', 0], { ...scope, whole: true, presence: true }, context) !== undefined
		case 'matches':
			return isText(infer(node.args[0], [...path, 'args', 0], scope, context), [...path, 'args', 0], context)
		case 'isEmpty':
			return isSet(infer(node.args[0], [...path, 'args', 0], scope, context), [...path, 'args', 0], context)
		case 'all':
		case 'any':
			return node.args.map((arg, index) => checkPredicate(arg, [...path, 'args', index], scope, context))
				.every(Boolean)
		case 'not':
			return checkPredicate(node.args[0], [...path, 'args', 0], scope, context)
		case 'forall':
		case 'exists': {
			const inner = listScope(node, path, scope, context)
			return inner !== undefined && checkPredicate(node.holds, [...path, 'holds'], inner, context)
		}
		default: {
			const [a, b] = node.args.map((arg, index) => infer(arg, [...path, 'args', index], node.op === 'eq' || node.op === 'neq' ? { ...scope, whole: true, compared: true, side: true } : scope, context))
			if (!a || !b || !comparable(a, b, node.op !== 'eq' && node.op !== 'neq', path, context))
				return false
			// 兩筆 `record`、兩份清單是不是相同，不是有切換點的比較。
			if (a.kind === 'record' || a.kind === 'list')
				return true
			context.comparisons.push({ path, operator: node.op, operand: a.kind as ExpressionComparisonSite['operand'], ...(a.kind === 'number' ? { scale: Math.max(a.scale, (b as NumberType).scale), ...(a.time ? { time: a.time } : {}) } : {}), perItem: scope.list !== undefined })
			if (a.kind === 'number') {
				context.sides.set(JSON.stringify(path), [a.scale, (b as NumberType).scale])
				context.dimensions.set(JSON.stringify(path), { ...(a.currency === undefined ? {} : { currency: a.currency }), ...(a.unit === undefined ? {} : { unit: a.unit }) })
			}
			return true
		}
	}
}

/** 照 referenceOrder 的順序呼叫：被引用的公式已經算好，這裡只會遞迴到同一個運算式裡。 */
function formulaType(name: string, context: Context): StaticType | undefined {
	if (context.formulaTypes.has(name))
		return context.formulaTypes.get(name) ?? undefined
	const key = `formula:${name}`
	const formula: ExpressionFormula = context.definition.formulas![name]!
	context.direct.set(key, { nouns: new Set(), formulas: new Set(Object.keys((formula.type as ExpressionOptional).onlyIf ?? {})), predicates: new Set() })
	const declared = staticField(context.definition, formula.type as FieldType)
	const listed = isListType(formula.type)
	const inferred = listed ? undefined : infer(formula.expression, ['formulas', name, 'expression'], { owner: key }, context)
	const ok = listed
		? listFormula(name, formula.type as ExpressionListType, formula.expression, context)
		: inferred !== undefined && fits(inferred, formula.type as ExpressionFieldType, ['formulas', name], context)
	context.formulaTypes.set(name, ok ? declared : null)
	return ok ? declared : undefined
}

/** 推得的型別要放得進宣告的型別：同類、同幣別、同單位，小數位數不超過宣告（超過要明確 round）。 */
function fits(inferred: StaticType, type: ExpressionFieldType, path: SourcePath, context: Context, target = 'formula'): boolean {
	const declared = staticField(context.definition, type)
	if (inferred.kind === 'absent') {
		// 可能沒有值的放進必填的地方是要查的主張（求值時 VALUE_ABSENT）；一定沒有值的是寫錯。
		if (mayLack(type))
			return true
		context.issues.push(diagnostic('TYPE_MISMATCH', path, `The expression never has a value but the ${target} is not optional`))
		return false
	}
	if (declared.kind === 'number' && inferred.kind === 'number') {
		if (!sameDimension(inferred, declared, path, context))
			return false
		// duration 的整數秒由下面的小數位數檢查（SCALE_MISMATCH）。
		if (declared.integer && !inferred.integer && !declared.time) {
			context.issues.push(diagnostic('TYPE_MISMATCH', path, 'The expression is not an integer; round it to scale 0'))
			return false
		}
		if (inferred.scale > declared.scale) {
			context.issues.push(diagnostic('SCALE_MISMATCH', path, `The expression has ${inferred.scale} fraction digits but the ${target} declares ${declared.scale}; use round`))
			return false
		}
		return true
	}
	if (declared.kind === 'set' && inferred.kind === 'set' && (declared.of || inferred.of))
		return fitsSet(inferred, declared, path, context, target)
	if ((declared.kind === 'enum' && inferred.kind === 'enum') || (declared.kind === 'set' && inferred.kind === 'set')) {
		const extra = inferred.values.filter(value => !declared.values.includes(value))
		if (extra.length === 0)
			return true
		context.issues.push(diagnostic('TYPE_MISMATCH', path, `Values not in the declared ${declared.kind}: ${extra.join(', ')}`))
		return false
	}
	if (declared.kind === 'record' && inferred.kind === 'record') {
		const { fields } = type as ExpressionRecordType
		/** 巢狀的欄位寫完整的路徑。 */
		const inner = (key: string): string => target.startsWith('field ') ? `${target}.${key}` : `field ${key}`
		let ok = true
		for (const key of Object.keys(inferred.fields)
			.filter(item => !Object.hasOwn(fields, item))) {
			context.issues.push(diagnostic('UNKNOWN_FIELD', path, `Unknown field ${JSON.stringify(key)}: the ${target} has ${Object.keys(fields)
				.join(', ')}`))
			ok = false
		}
		for (const [key, field] of Object.entries(fields)) {
			// 沒有寫的欄位就是沒有值（D498 (3)）。
			const given = Object.hasOwn(inferred.fields, key) ? inferred.fields[key]!.type : undefined
			if (given || mayLack(field)) {
				ok = fits(given ?? { kind: 'absent' }, field, path, context, inner(key)) && ok
				continue
			}
			context.issues.push(diagnostic('TYPE_MISMATCH', path, `The record has no ${key}, which the ${target} requires`))
			ok = false
		}
		return ok
	}
	if (declared.kind === 'list' && inferred.kind === 'list') {
		if (sameList(declared.type, inferred.type))
			return true
		context.issues.push(diagnostic('TYPE_MISMATCH', path, `The expression is a list of a different type than the ${target} declares; ${SAME_LIST}`))
		return false
	}
	if (declared.kind === inferred.kind)
		return true
	context.issues.push(diagnostic('TYPE_MISMATCH', path, `The expression is ${describe(inferred)} but the ${target} declares ${describe(declared)}`))
	return false
}

/** 文字、整數或識別值的集合：裡面的值要放得進宣告的 `of`；範圍、樣式和 `maxItems` 求值時才看（RESULT_OUT_OF_RANGE）。 */
function fitsSet(inferred: SetType, declared: SetType, path: SourcePath, context: Context, target: string): boolean {
	if (inferred.empty)
		return true
	const [from, to] = [inferred.of, declared.of]
	const list = to?.lists?.[0]
	if (list !== undefined) {
		if (from?.lists?.includes(list))
			return true
		context.issues.push(diagnostic('TYPE_MISMATCH', path, `Each value of the ${target} is the identity of an item of ${list}, so it is taken from sets of refs to ${list}; for any other values give it a set of the type of that identity`))
		return false
	}
	if (from?.type.kind === 'number' && to?.type.kind === 'number')
		return sameDimension(from.type, to.type, path, context)
	if (from && to && from.type.kind === to.type.kind)
		return true
	context.issues.push(diagnostic('TYPE_MISMATCH', path, `The expression is ${from ? describe(inferred) : 'a set of enum values'} but the ${target} declares ${to ? describe(declared) : 'a set of enum values'}`))
	return false
}

/**
 * `map` 改有集合（文字、整數、識別值）的欄位時，和裡面的清單同一條限制：只能照抄同一筆的同一個欄位，或改成沒有值。`keys` 是走到的欄位，`alias` 是這一筆的代號。
 */
function keepsSets(value: ExpressionNode | undefined, type: FieldType, keys: readonly string[], alias: string | undefined): boolean {
	if (!holdsOpenSetType(type) || value === undefined || 'absent' in value)
		return true
	if ('field' in value)
		return (value.of === undefined || value.of === alias) && [value.field, ...value.follow ?? []].join('.') === keys.join('.')
	if ('record' in value) {
		return isRecordType(type) && Object.entries(type.fields)
			.every(([key, field]) => keepsSets(Object.hasOwn(value.record, key) ? value.record[key] : undefined, field, [...keys, key], alias))
	}
	if (!('op' in value))
		return false
	return value.op === 'if' ? [value.then, value.else].every(item => keepsSets(item, type, keys, alias)) : value.op === 'coalesce' && value.args.every(item => keepsSets(item, type, keys, alias))
}

/**
 * `followUp` 改 `record` 名詞時，裡面的清單只能照抄原本的那一份，或改成沒有值：`edit` 只收 list 名詞，裡面的清單還不能改。`name` 是哪一份（{@link located}）。
 */
function keepsLists(inferred: StaticType, type: FieldType, name: string, path: SourcePath, context: Context): void {
	if (!holdsList(type) || inferred.kind === 'absent')
		return
	if (inferred.kind === 'record') {
		for (const [key, field] of Object.entries((type as ExpressionRecordType).fields))
			inField(key, context, () => keepsLists(fieldOf(inferred, key).type, field, `${name}.${key}`, path, context))
		return
	}
	const { from } = inferred as Extract<StaticType, { kind: 'list' }>
	if (from?.length !== 1 || from[0] !== name) {
		const [noun, ...follow] = name.split('.')
		const [field, ...rest] = follow
		const own = noun ? { noun, follow } : { field, ...(rest.length > 0 ? { follow: rest } : {}) }
		context.issues.push(diagnostic('TYPE_MISMATCH', path, `followUp keeps the lists inside ${noun ? 'a record' : 'each item'} as they are; write ${JSON.stringify(own)} for this list`))
	}
}

function namedPredicate(name: string, context: Context): boolean {
	if (context.predicatesChecked.has(name))
		return context.predicatesChecked.get(name)!
	const key = `predicate:${name}`
	context.direct.set(key, { nouns: new Set(), formulas: new Set(), predicates: new Set() })
	const ok = checkPredicate(context.definition.predicates![name]!.predicate, ['predicates', name, 'predicate'], { owner: key }, context)
	context.predicatesChecked.set(name, ok)
	return ok
}

function sorted(values: Iterable<string>): readonly string[] {
	return Object.freeze([...values].sort())
}

/** 遞移的依賴：照「被引用的先」的順序累積，被引用的一方一定先算好，所以不用遞迴，引用鏈再長也不會用完呼叫堆疊。 */
function dependencies(context: Context, order: readonly string[]): ExpressionDependencies {
	interface Closure { nouns: Set<string>, formulas: Set<string>, predicates: Set<string> }
	const closure = new Map<string, Closure>()
	for (const key of order) {
		const direct = context.direct.get(key)!
		const result: Closure = { nouns: new Set(direct.nouns), formulas: new Set(direct.formulas), predicates: new Set(direct.predicates) }
		for (const inner of [...[...direct.formulas].map(name => closure.get(`formula:${name}`)!), ...[...direct.predicates].map(name => closure.get(`predicate:${name}`)!)]) {
			inner.nouns.forEach(item => result.nouns.add(item))
			inner.formulas.forEach(item => result.formulas.add(item))
			inner.predicates.forEach(item => result.predicates.add(item))
		}
		closure.set(key, result)
	}
	const entry = (key: string): ExpressionDependencyEntry => {
		const direct = context.direct.get(key)!
		const all = closure.get(key)!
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
function referenceOrder(definition: ExpressionDefinition, derived: boolean): { order: readonly string[], blocked: readonly string[], cyclic: ReadonlySet<string> } {
	const nodes = [
		...Object.entries(definition.formulas ?? {})
			// 展開出來的公式有 `onlyIf` 時，放不放得進去要看另一個欄位的公式。
			.map(([name, { type, expression }]) => [`formula:${name}`, (type as ExpressionOptional).onlyIf
				? [expression, ...Object.keys((type as ExpressionOptional).onlyIf!)
						.map(formula => ({ formula }))]
				: expression] as const),
		...Object.entries(definition.predicates ?? {})
			.map(([name, entry]) => [`predicate:${name}`, entry.predicate] as const),
	]
	const known = new Set<string>(nodes.map(([key]) => key))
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
			// 形狀已經檢查過：formula 或 predicate 欄位是字串的物件就是引用。引用不存在的目標不算邊，由推型別時回報。
			const entry = value as Record<string, unknown>
			if (typeof entry.formula === 'string' || typeof entry.predicate === 'string') {
				const target = typeof entry.formula === 'string' ? `formula:${entry.formula}` : `predicate:${entry.predicate}`
				if (known.has(target))
					targets.add(target)
			}
			else {
				// 展開之後的定義裡，讀清單公式的 `list` 只寫名稱。
				if (derived && typeof entry.list === 'string' && known.has(`formula:${entry.list}`))
					targets.add(`formula:${entry.list}`)
				stack.push(...Object.values(entry))
			}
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

/**
 * 一個性質的型別檢查（D361）：`assume` 和 `holds` 是 Predicate；`followUp` 的每一項要放得進那個名詞（或 list 的欄位）
 * 的型別，和公式放進宣告的型別同一套規則，所以算出來的值只可能超出範圍，不會落在格點之外。
 */
function checkProperty(name: string, context: Context): void {
	const key = `property:${name}`
	const property = context.definition.properties![name]!
	const direct = { nouns: new Set<string>(), formulas: new Set<string>(), predicates: new Set<string>() }
	context.direct.set(key, direct)
	const scope: Scope = { owner: key }
	const path: SourcePath = ['properties', name]
	if (property.assume)
		checkPredicate(property.assume, [...path, 'assume'], scope, context)
	for (const [noun, entry] of Object.entries(property.followUp ?? {})) {
		const at: SourcePath = [...path, 'followUp', noun]
		const type = Object.hasOwn(context.definition.nouns, noun) ? context.definition.nouns[noun]!.type : undefined
		if (!type) {
			context.issues.push(diagnostic('UNKNOWN_NOUN', at, `Unknown noun ${JSON.stringify(noun)}`))
			continue
		}
		direct.nouns.add(noun)
		if (context.derived && type.type === 'list' && 'formula' in entry) {
			// 改寫集合（open-sets.ts）、`edit` 和整份換掉（edits.ts）之後，新的內容是清單公式。
			direct.formulas.add(entry.formula)
			continue
		}
		const listed = isEdit(entry) || ('op' in entry && entry.op === 'map')
		if (type.type !== 'list') {
			if (listed) {
				context.issues.push(diagnostic('TYPE_MISMATCH', at, `${noun} is not a list`))
				continue
			}
			const inferred = infer(entry as ExpressionNode, at, scope, context)
			if (inferred && fits(inferred, type as ExpressionFieldType, at, context, 'noun'))
				keepsLists(inferred, type as FieldType, noun, at, context)
			continue
		}
		const list: ItemSource = { name: noun, type }
		if (isEdit(entry))
			checkEdit(entry, list, at, scope, context)
		else if ('op' in entry && entry.op === 'map')
			checkSet(entry, list, at, scope, context, 'map')
		else
			checkWhole(entry as ExpressionNode, list, at, scope, context)
	}
	// 改寫之後（lowering.ts）名詞可能拆成好幾個，這裡留著作者寫的名稱。
	for (const [index, noun] of (context.derived ? [] : property.sourceOnly ?? []).entries()) {
		if (!Object.hasOwn(context.definition.nouns, noun))
			context.issues.push(diagnostic('UNKNOWN_NOUN', [...path, 'sourceOnly', index], `Unknown noun ${JSON.stringify(noun)}`))
	}
	checkPredicate(property.holds, [...path, 'holds'], scope, context)
}

/** 逐筆改的欄位（`map`，或 `edit` 的 `change`）：每一個新的值要放得進那個欄位。 */
function checkSet(entry: { readonly as?: string, readonly set: Readonly<Record<string, ExpressionNode>> }, list: ItemSource, at: SourcePath, { owner }: Scope, context: Context, by: 'map' | 'change'): void {
	for (const [field, expression] of Object.entries(entry.set)) {
		const path: SourcePath = [...at, 'set', field]
		const target = Object.hasOwn(list.type.fields, field) ? list.type.fields[field] as ExpressionFieldType : undefined
		if (!target) {
			context.issues.push(diagnostic('UNKNOWN_FIELD', path, `Unknown field ${JSON.stringify(field)}`))
			continue
		}
		const inferred = infer(expression, path, { owner, list: entering(list, entry, undefined), whole: true, copies: true }, context)
		// ref 欄位放的是對方的識別值（D467 (2)），型別照對方識別欄位的型別；ref 指不到的定義在前面就停了。
		if (!inferred || !fits(inferred, target, path, context, 'field'))
			continue
		keepsLists(inferred, target, `.${field}`, path, context)
		if (!keepsSets(expression, target, [field], entry.as))
			context.issues.push(diagnostic('TYPE_MISMATCH', path, `${by} keeps the sets of text, integers or refs inside each item as they are; write ${JSON.stringify({ field })} for this set`))
	}
}

/** 移除、新增和整份換掉的內容是清單公式（edits.ts），所以和清單公式同一條限制：每一筆裡面還不能有清單，也不能有文字、整數、識別值的集合。 */
function takesItems({ name, type }: ItemSource, path: SourcePath, context: Context): boolean {
	const inside = Object.entries(type.fields as Readonly<Record<string, FieldType>>)
		.find(([, field]) => holdsList(field) || holdsOpenSetType(field))
	if (inside)
		context.issues.push(diagnostic('TYPE_MISMATCH', path, `Items cannot be removed from or added to ${name} yet, because ${inside[0]} holds a list or a set of text, integers or refs inside each item; use change or map, which keep it as it is`))
	return !inside
}

/** `{ edit }`：`remove`、`change` 讀的是來源的那一筆，`add` 的每一筆和直接寫的 `record` 同一套規則（必填、`optional`、`onlyIf`）。 */
function checkEdit({ edit: { remove, change, add } }: ExpressionListEdit, list: ItemSource, path: SourcePath, scope: Scope, context: Context): void {
	const at: SourcePath = [...path, 'edit']
	// 改寫成 `map` 或清單公式（edits.ts），沒有 `record` 的定義也要展開。
	context.written = true
	const inner = (item: { readonly as?: string }): Scope => ({ owner: scope.owner, list: entering(list, item, undefined) })
	if (remove) {
		takesItems(list, [...at, 'remove'], context)
		checkPredicate(remove.where, [...at, 'remove', 'where'], inner(remove), context)
	}
	if (change) {
		if (change.where)
			checkPredicate(change.where, [...at, 'change', 'where'], inner(change), context)
		checkSet(change, list, [...at, 'change'], scope, context, 'change')
	}
	if (!add || (!remove && !takesItems(list, [...at, 'add'], context)))
		return
	for (const [index, item] of add.entries()) {
		const inferred = infer({ record: item.record }, [...at, 'add', index], scope, context)
		if (inferred)
			fits(inferred, { type: 'record', fields: list.type.fields } as ExpressionFieldType, [...at, 'add', index], context, 'item')
	}
}

/** 整份換掉：`{ formula }` 是一個清單公式，每一筆要放得進名詞的欄位；名詞有 `ordered` 時公式也要有。筆數和識別值求值時才看。 */
function checkWhole(entry: ExpressionNode, { name, type }: ItemSource, path: SourcePath, scope: Scope, context: Context): void {
	const mismatch = (message: string): undefined => void context.issues.push(diagnostic('TYPE_MISMATCH', path, message))
	const formula = 'formula' in entry && !entry.follow ? entry.formula : undefined
	const formulas = context.definition.formulas ?? {}
	if (formula !== undefined && !Object.hasOwn(formulas, formula))
		return void context.issues.push(diagnostic('UNKNOWN_FORMULA', path, `Unknown formula ${JSON.stringify(formula)}`))
	const given = formula === undefined ? undefined : formulas[formula]!.type
	if (formula === undefined || given?.type !== 'list')
		return mismatch(`${name} is a list; use map or edit, or { formula: <list formula> } to replace all of it`)
	context.written = true
	context.direct.get(scope.owner)!.formulas.add(formula)
	if (!formulaType(formula, context) || !takesItems({ name, type }, path, context))
		return
	if (type.ordered && !given.ordered)
		return mismatch(`The order of the items of ${name} is part of its value, but the order of the items of ${formula} is not; declare "ordered": true on the type of ${formula}`)
	fits(staticField(context.definition, { type: 'record', fields: given.fields } as FieldType), { type: 'record', fields: type.fields } as ExpressionFieldType, path, context, 'item')
}

/**
 * 依文件順序比較兩個 path：逐段比較，索引照數字大小（`args` 的 2 在 10 前面），名稱照字串；前綴排在前面。同一個位置
 * 的段落一定同型別（同一個物件的 key 或同一個陣列的索引），不會數字和字串互比。
 */
function documentOrder(a: SourcePath, b: SourcePath): number {
	for (let index = 0; index < Math.min(a.length, b.length); index++) {
		const x = a[index]!
		const y = b[index]!
		if (x !== y)
			return typeof x === 'number' ? x - (y as number) : x < y ? -1 : 1
	}
	return a.length - b.length
}

/**
 * 內部用：形狀合法的定義做引用、型別、幣別和單位的檢查，成功時回傳編譯結果。證明層把性質和分支改寫成多幾個
 * Predicate 的定義時也用它（那些名稱不是合法的名稱，不會和作者寫的撞名）。
 *
 * `derived` 是證明層改寫出來的定義：值沒有交集的比較不算型別錯誤。D375、D466 的規則抓的是作者寫錯的比較；改寫把欄位換成 `followUp` 給它的值
 * （例如 `closed`）之後，和 Predicate 裡的 `open` 沒有交集只是性質的答案，不是寫錯。
 */
export function compileExpression(definition: ExpressionDefinition, limits: Readonly<ExpressionLimits>, derived = false): CompiledExpression | readonly ExpressionDiagnostic[] {
	const issues: ExpressionDiagnostic[] = []
	const context: Context = { definition, issues, formulaTypes: new Map(), predicatesChecked: new Map(), direct: new Map(), comparisons: [], sides: new Map(), dimensions: new Map(), universes: new Map(), products: new Map(), written: false, expanded: false, sortsText: false, derived, located: new Map() }
	// ref 指不到時欄位的型別定不下來，先停在這裡（只報名詞的錯）。
	if (!checkRefs(context))
		return issues
	const { order, blocked, cyclic } = referenceOrder(definition, derived)
	// 排不進順序的節點不推型別（否則又會沿著引用遞迴）；排得進順序的節點只引用排得進順序的節點，所以不會碰到它們。
	// 在循環上的報 REFERENCE_CYCLE，只是依賴循環的不另外報。
	for (const key of blocked) {
		const [kind, name] = key.split(':') as ['formula' | 'predicate', string]
		if (cyclic.has(key))
			issues.push(diagnostic('REFERENCE_CYCLE', [kind === 'formula' ? 'formulas' : 'predicates', name], `${name} is part of a reference cycle`))
	}
	for (const key of order) {
		const [kind, name] = key.split(':') as ['formula' | 'predicate', string]
		if (kind === 'formula')
			formulaType(name, context)
		else
			namedPredicate(name, context)
	}
	// 性質最後檢查：公式和 Predicate 的型別都已經算好；它引用了排不進順序的節點時，那邊已經回報過。
	const propertyNames = Object.keys(definition.properties ?? {})
	const formulaComparisons = context.comparisons.length
	if (blocked.length === 0)
		propertyNames.forEach(name => checkProperty(name, context))
	if (issues.length)
		return issues
	// 性質直接依賴的先拿出來：依賴圖和比較的位置只算公式和 Predicate。
	const propertyDirect = propertyNames.map((name) => {
		const direct = context.direct.get(`property:${name}`)!
		context.direct.delete(`property:${name}`)
		return [name, direct] as const
	})
	const graph = dependencies(context, order)
	const properties = new Map(propertyDirect.map(([name, direct]) => [name, sorted(new Set([
		...direct.nouns,
		...[...direct.formulas].flatMap(formula => graph.formulas[formula]!.transitiveNouns),
		...[...direct.predicates].flatMap(predicate => graph.predicates[predicate]!.transitiveNouns),
	]))]))
	const comparisons = Object.freeze(context.comparisons
		.slice(0, formulaComparisons)
		.sort((a, b) => documentOrder(a.path, b.path))
		.map(site => Object.freeze({ ...site, path: Object.freeze([...site.path]) })))
	return Object.freeze({ definition: definition as DeepReadonly<ExpressionDefinition>, limits, dependencies: graph, order, comparisons, sides: context.sides, dimensions: context.dimensions, products: context.products, universes: context.universes, sortsText: context.sortsText, records: context.written || hasRecordTypes(definition as DeepReadonly<ExpressionDefinition>) || (!derived && writesOpenSet(definition)), expanded: context.expanded, properties })
}

/**
 * 內部用：{@link compileExpression}，用到 `record` 的另外展開（lowering.ts）。沒有用到的完全不經過展開。`bySource` 是哪一個 Predicate 裡的整份清單只比是不是同一份（{@link lowerDefinition}）。
 */
export function compileWithRecords(definition: ExpressionDefinition, limits: Readonly<ExpressionLimits>, derived = false, bySource?: string): CompiledExpression | readonly ExpressionDiagnostic[] {
	const compiled = compileExpression(definition, limits, derived)
	if (!('order' in compiled) || !compiled.records)
		return compiled
	const edited = editDefinition(definition)
	const source = edited?.definition ?? definition
	// 改寫 `edit` 之後多了清單公式，依賴圖要重算。
	const base = edited ? compileExpression(source, limits, true) : compiled
	if (!('order' in base))
		throw new Error(`Internal error: the definition with its edits written out does not compile: ${JSON.stringify(base)}`)
	let lowered: LoweredDefinition
	try {
		const opened = writesOpenSet(source) ? openDefinition(source, limits, base.dependencies, base.properties) : undefined
		lowered = opened ? lowerDefinition(opened.definition, limits, opened.dependencies, bySource, opened) : lowerDefinition(source, limits, base.dependencies, bySource)
	}
	catch (error) {
		if (error instanceof LoweringLimit || error instanceof OpenSetLimit) {
			// 沒有 record 時，超過的是 `edit` 逐欄寫出來的部分。
			const written = [...(edited ? ['edits'] : []), ...(!edited || hasRecordTypes(definition as DeepReadonly<ExpressionDefinition>) ? ['records'] : []), ...(writesOpenSet(definition) ? ['sets'] : [])]
			const listed = written.length > 1
				? `${written.slice(0, -1)
					.join(', ')} and ${written.at(-1)}`
				: written[0]!
			return [diagnostic('DEFINITION_LIMIT', [], `The definition exceeds its node or depth limit once its ${listed} are written out field by field${edited ? '; the where of a change is repeated for every field it sets' : ''}`, 'incomplete')]
		}
		throw error
	}
	if (edited) {
		lowered = { ...lowered, origins: new Map([...lowered.origins].map(([node, { path, exact }]) => [node, edited.locate(path, exact)])) }
	}
	// 診斷和比較的位置直接用這一份，呼叫端改了就會影響之後每一次的結果。
	for (const { path } of lowered.origins.values())
		Object.freeze(path)
	const result = compileExpression(lowered.definition, limits, true)
	// 作者寫的通過了型別檢查，展開之後一定也通過；不通過是 lowering.ts 的錯。
	if (!('order' in result))
		throw new Error(`Internal error: the definition with its records written out does not compile: ${JSON.stringify(result)}`)
	return Object.freeze({ ...compiled, lowered: { ...lowered, compiled: Object.freeze({ ...result, tied: lowered.tied }) } })
}

/**
 * 檢查名詞、公式、Predicate 和性質的形狀、引用、型別、幣別和單位，成功時回傳不可變的 handle。錯誤全部列出；超過上限時
 * 回傳 `DEFINITION_LIMIT`（incomplete），不代表定義有錯。
 */
export function defineExpression(input: unknown, options: { limits?: Partial<ExpressionLimits> } = {}): DefineExpressionResult {
	const limits = readLimits(options.limits)
	const read = readShape(input, 'definition', limits)
	if (!('data' in read))
		return { valid: false, diagnostics: read.diagnostics }
	const definition = read.data as ExpressionDefinition
	const compiled = compileWithRecords(definition, limits)
	if (!('order' in compiled))
		return { valid: false, diagnostics: compiled }
	return { valid: true, data: handleOf(compiled), diagnostics: [] }
}

/** 名詞、公式和 Predicate 的依賴圖（定義時就算好）。 */
export function getExpressionDependencies(handle: ValidatedExpressionDefinition): ExpressionDependencies | undefined {
	return getCompiled(handle)?.dependencies
}

/**
 * 每個比較的位置（`eq`、`neq`、`gt`、`gte`、`lt`、`lte`），依文件順序（path 逐段比較，索引照數字大小）排序；邊界覆蓋用。數值比較附上兩邊較細的 scale。
 */
export function getExpressionComparisons(handle: ValidatedExpressionDefinition): readonly ExpressionComparisonSite[] | undefined {
	return getCompiled(handle)?.comparisons
}

export type { ExpressionLiteral, ExpressionNode, ExpressionPredicate }
