import { canonicalJsonStringify } from '../../domain/canonical-json'
import { isRecord } from '../../domain/validation'
import { definitionGraph } from './definition-graph'
import { mayTie, proveClaim } from './expression-check'
import { closureOf, compileDefinitions } from './expression-compile'
import { walkPredicate, type ExpressionReference } from './expression-format'
import { worldTypes, type ExpressionWorld } from './expression-world'
import { lifecycleCompiledName } from './lifecycle-elements'
import { MAPPED_ITEM } from './list-map'
import { enterItem, isFieldForm, isItemListForm, isPositionForm, itemRead, itemStart, listSourceOf, mayLack, onlyIfOf, reached, readsList, valuePath, type ReachedItem, type StoredField, type StoredFieldType, type StoredListType, type StoredNounType, type StoredScalarType, type StoredSetElement, type StoredSetType, type ValuePathStart } from './noun-type'
import { allOf, anyOf, chosenField, FALSE, isAmong, isPresent, notOf, readField, recordChoices, TRUE } from './stored-conditions'

/**
 * 「求得出值」寫成的 Predicate（存放的格式；D495 (1)、D498 (1)）。
 *
 * 證明和抽樣把求不出值的輸入當成不在主張的範圍裡。合成的前提（`operation-conclusions.ts`）寫了一條求不出值的條件時，那些輸入就默默不見，看不見的是哪些還要看條件排在第幾個
 * （前面的已經成立就不會求到它）。這裡把「這個公式或 Predicate 求得出值」寫成一個一定求得出的條件，前提可以先問它，求不出的輸入照 D495 (1) 算成沒有答案。
 *
 * 求不出值的原因：讀到沒有的值、除以 0、公式的值超出宣告的範圍（數值、`pattern` 和 100 以內的 `maxLength`；更長的 `maxLength` 沒有寫法，照舊不算）。求值的上限是工具的限制，不算。
 * 裝文字、整數的集合（補格式組 2d）是每一個值超出宣告的範圍，和個數超過 `maxItems`。取第一筆（D498 (2)）另外有並列而且結果不同；清單公式另外有 `limit` 是負的、`limit` 切在並列的中間（D512）、識別值重複和超過 `maxItems`。
 * 條件本身照求值的順序問，前面問過的才往後求，所以它自己不會求不出值。`in` 的選項當成全部都求；清單逐筆的運算裡引用的公式當成一定會求（不管清單是不是空的）；清單公式的 `limit` 切在結果相同的並列中間時，
 * 識別值重不重複連沒留下的也算，都只會多說求不出。
 */

/** 一個值或條件求得出（可以是沒有值）的條件；`source` 是引用（`{ noun }`、`{ formula }`、`{ predicate }`），決策表的欄也用它。 */
export function definedSource(world: ExpressionWorld, source: Readonly<Record<string, unknown>>): unknown {
	return nodeOf(world, source, { outside: [] }).ok
}

/** 一個條件（不屬於任何定義、不在逐筆求值的地方）求得出的條件；證得出一定求得出時是永遠成立。 */
export function conditionDefined(world: ExpressionWorld, condition: unknown): unknown {
	const ok = predicateDefined(world, condition)
	return ok === TRUE || alwaysHolds(world, ok) ? TRUE : ok
}

/** 一個運算式（不在逐筆求值的地方）求得出而且有值的條件。 */
export function valueDefined(world: ExpressionWorld, value: unknown): unknown {
	const scope: Scope = { outside: [] }
	const holds = operand(world, value, scope)
	return allOf([...scope.outside, holds])
}

/**
 * `map` 改的 list 名詞的一筆上（`list-map.ts` 的寫法），一個運算式求得出而且有值的條件；`outside` 是和那一筆無關的條件（逐筆求值的地方不能引用具名的 Predicate，所以要在外面問）。
 */
export function definedInItem(world: ExpressionWorld, list: string, value: unknown): Readonly<{ holds: unknown; outside: unknown }> {
	const outside: unknown[] = []
	const holds = operand(world, value, { items: reached(list, MAPPED_ITEM), outside })
	return { holds, outside: allOf(outside) }
}

/** {@link definedInItem}，問的是那一筆的一個條件（`edit` 的 `where`）求不求得出。 */
export function conditionInItem(world: ExpressionWorld, list: string, condition: unknown): Readonly<{ holds: unknown; outside: unknown }> {
	const outside: unknown[] = []
	const holds = predicateOk(world, condition, { items: reached(list, MAPPED_ITEM), outside })
	return { holds, outside: allOf(outside) }
}

/** `ok`：求得出（可以是沒有值）；`given`：`ok` 成立時有沒有值。 */
type Definedness = Readonly<{ ok: unknown; given: unknown }>
type Reference = Readonly<{ kind: 'formula' | 'predicate'; target: string }>
/** `items` 是逐筆求值時讀得到的幾筆；`outside` 收集和那幾筆無關的條件：逐筆求值的地方不能引用具名的 Predicate。 */
type Scope = Readonly<{ items?: ReachedItem; outside: unknown[] }>

const ALWAYS: Definedness = { ok: TRUE, given: TRUE }
/** `pattern` 的重複次數最多寫到幾（bedrock 的上限）。 */
const MAX_LENGTH_PATTERN = 100

/** 條件另外編譯成 Predicate 時的名稱（不是 ID 衍生的名稱，所以不會撞名）。 */
const CONDITION_NAME = 'answeredCondition'

const cache = new WeakMap<ExpressionWorld, Map<string, unknown>>()

/** 這個公式或 Predicate 求得出值的條件；證得出一定求得出、或解析不到（validate 另外報）時永遠成立。`optional` 的公式沒有值也算求得出。 */
function definedWhen(world: ExpressionWorld, reference: Reference): unknown {
	let known = cache.get(world)
	if (!known) cache.set(world, known = new Map())
	const found = known.get(reference.target)
	if (found !== undefined) return found
	// 循環是 validate 的 error；先佔位，不會一直往下走。
	known.set(reference.target, TRUE)
	const result = compute(world, reference)
	known.set(reference.target, result)
	return result
}

function compute(world: ExpressionWorld, reference: Reference): unknown {
	const definition = world.definition(reference.target)
	if (!definition || definition.kind !== reference.kind || alwaysDefined(world, reference)) return TRUE
	const condition = reference.kind === 'predicate' ? predicateDefined(world, definition.element.predicate?.predicate) : formulaDefined(world, definition.element.formula)
	// 先問過除數是不是 0 的除法：定義本身超出證明的片段，條件卻證得出一定成立。
	return condition === TRUE || alwaysHolds(world, condition) ? TRUE : condition
}

function predicateDefined(world: ExpressionWorld, predicate: unknown): unknown {
	const scope: Scope = { outside: [] }
	const ok = predicateOk(world, predicate, scope)
	return allOf([...scope.outside, ok])
}

function formulaDefined(world: ExpressionWorld, formula: Readonly<{ type?: unknown; expression?: unknown }> | undefined): unknown {
	const scope: Scope = { outside: [] }
	const { type, expression } = formula ?? {}
	const declared = resolvedType(world, type)
	if (declared?.type === 'list') {
		const ok = listOk(world, declared, expression, scope)
		return allOf([...scope.outside, ok])
	}
	const body = nodeOf(world, expression, scope)
	const required = isOptional(world, type) ? [] : [body.given]
	// 沒有值時沒有超不超出範圍的問題。
	const within = declared?.type === 'record' ? fieldsFit(world, declared, expression, scope) : declared ? withinDeclared(world, declared, expression, scope) : TRUE
	return allOf([...scope.outside, body.ok, ...required, within === TRUE ? TRUE : anyOf([notOf(body.given), within])])
}

/** 有值的一筆放進宣告的 `record`（D498 (3)）：每個必填的欄位有值，給了的欄位在宣告的範圍裡；有 `onlyIf` 的欄位照條件（D509）。 */
function fieldsFit(world: ExpressionWorld, type: Readonly<{ fields: readonly StoredField[] }>, expression: unknown, scope: Scope): unknown {
	return allOf(recordChoices(expression).map(({ conditions, value }) => {
		// 這一支沒有值：沒有欄位要看（能不能沒有值由放它的地方看）。
		if (isRecord(value) && value.absent === true) return TRUE
		const fits = allOf(type.fields.map((field) => {
			const inside = readField(value, field.id)
			const { given } = nodeOf(world, inside, scope)
			// 裡面的清單（D508）整份照放，型別相同就在範圍裡；清單公式的 ref 直接取自來源，指到的一定存在。
			const fit = field.type.type === 'list' || field.type.type === 'ref' ? TRUE : field.type.type === 'record' ? fieldsFit(world, field.type, inside, scope) : withinDeclared(world, field.type, inside, scope)
			const condition = onlyIfOf(field.type, type.fields)
			const read = condition && readField(value, condition.field.id)
			const applies = condition ? allOf([nodeOf(world, read, scope).given, isAmong(read, condition.values.map(item => item.id))]) : TRUE
			return allOf([
				field.type.optional ? TRUE : anyOf([notOf(applies), given]),
				anyOf([notOf(given), applies]),
				fit === TRUE ? TRUE : anyOf([notOf(given), fit]),
			])
		}))
		return fits === TRUE ? TRUE : anyOf([...conditions.map(notOf), fits])
	}))
}

/** 證得出一定求得出值（大部分的定義都是），或編譯不過（validate 另外報）：不用寫條件，前提和原本的一樣。 */
function alwaysDefined(world: ExpressionWorld, { kind, target }: Reference): boolean {
	const compiled = compileDefinitions(world, closureOf(world, [target]))
	if (!compiled.result.valid) return true
	const name = lifecycleCompiledName(target)
	return proveClaim(compiled.result.data, kind === 'formula' ? { kind: 'defined', formula: name } : { kind: 'defined', predicate: name }).status === 'proved'
}

const holdsCache = new WeakMap<ExpressionWorld, Map<string, boolean>>()

/** 證得出一個條件（不屬於任何定義）對每一組輸入都成立；每份世界每個條件（依內容）證一次。 */
export function alwaysHolds(world: ExpressionWorld, condition: unknown): boolean {
	let known = holdsCache.get(world)
	if (!known) holdsCache.set(world, known = new Map())
	const key = canonicalJsonStringify(condition)
	const found = known.get(key) ?? proved(world, condition)
	known.set(key, found)
	return found
}

function proved(world: ExpressionWorld, condition: unknown): boolean {
	const references: ExpressionReference[] = []
	walkPredicate(condition, '', { definition: CONDITION_NAME, references })
	const compiled = compileDefinitions(world, closureOf(world, [], references), undefined, { predicates: { [CONDITION_NAME]: condition } })
	return compiled.result.valid && proveClaim(compiled.result.data, { kind: 'always', predicate: CONDITION_NAME }).status === 'proved'
}

function resolvedType(world: ExpressionWorld, type: unknown): StoredNounType | undefined {
	if (!isRecord(type)) return undefined
	if (typeof type.noun === 'string') return world.noun(type.noun)?.type
	return type.type === 'record' || type.type === 'list' ? world.resolveType(type) : type as unknown as StoredNounType
}

function isOptional(world: ExpressionWorld, type: unknown): boolean {
	return isRecord(type) && (type.optional === true || resolvedType(world, type)?.optional === true)
}

function withinDeclared(world: ExpressionWorld, type: StoredScalarType, expression: unknown, scope: Scope): unknown {
	return type.type === 'set' ? setWithin(world, type, expression, scope) : scalarWithin(type, expression)
}

/** 集合放得進宣告的型別（補格式組 2d）：個數不超過 `maxItems`，每一個值在元素的範圍裡。enum 值的集合和 ref 的值域由型別檢查保證。 */
function setWithin(world: ExpressionWorld, { of, maxItems }: StoredSetType, expression: unknown, scope: Scope): unknown {
	if (typeof of === 'string') return TRUE
	return allOf([
		maxItems === undefined ? TRUE : compared('lte', { op: 'count', arg: expression }, integer(maxItems)),
		of.type === 'ref' || ELEMENT_LIMITS.every(key => (of as Readonly<Record<string, unknown>>)[key] === undefined) ? TRUE : valuesWithin(world, of, expression, scope),
	])
}

/** 元素型別裡會讓一個值放不進去的設定。 */
const ELEMENT_LIMITS = ['min', 'max', 'maxLength', 'pattern'] as const

/** 集合的每一個值都在 `of` 的範圍裡。逐一問不到集合裡的值，所以看它從哪裡來：同樣範圍的來源一定在裡面，其他的來源要是空的，只會多說求不出。 */
function valuesWithin(world: ExpressionWorld, of: Exclude<StoredSetElement, { type: 'ref' }>, value: unknown, scope: Scope): unknown {
	if (!isRecord(value) || value.absent === true) return TRUE
	const args = Array.isArray(value.args) ? value.args as readonly unknown[] : []
	const within = (item: unknown, inside = scope) => valuesWithin(world, of, item, inside)
	if (isRecord(value.literal)) return Array.isArray(value.literal.values) ? allOf(value.literal.values.map(item => scalarWithin(of, { literal: { type: of.type, value: item } }))) : TRUE
	switch (value.op) {
		case 'if': return choose(value.condition, within(value.then), within(value.else))
		// 選到的是第一個有值的，後面的不求。
		case 'coalesce': return args.reduceRight<unknown>((rest, item) => {
			const { given } = nodeOf(world, item, scope)
			return given === TRUE ? within(item) : choose(given, within(item), rest)
		}, TRUE)
		case 'union': return allOf(args.map(item => within(item)))
		case 'intersect': return anyOf(args.map(item => within(item)))
		case 'difference': return within(args[0])
		case 'unionOver': return each(world, value, (inside) => {
			const item = within(value.of, inside)
			return item === TRUE || value.where === undefined ? item : anyOf([notOf(value.where), item])
		}, scope)
		default: {
			const source = readType(world, value, scope.items)
			const same = source?.type === 'set' && typeof source.of !== 'string' && ELEMENT_LIMITS.every(key => (of as Readonly<Record<string, unknown>>)[key] === undefined || (of as Readonly<Record<string, unknown>>)[key] === (source.of as Readonly<Record<string, unknown>>)[key])
			return same ? TRUE : { op: 'isEmpty', args: [value] }
		}
	}
}

function scalarWithin(type: Exclude<StoredScalarType, StoredSetType> | StoredSetElement, expression: unknown): unknown {
	const { type: kind, min, max, currency, unit, pattern, maxLength } = type as Readonly<{ type: string; min?: string; max?: string; currency?: string; unit?: unknown; pattern?: string; maxLength?: number }>
	const literal = (value: string) => ({ literal: { type: kind, value, ...(currency === undefined ? {} : { currency }), ...(unit === undefined ? {} : { unit }) } })
	// 字面值的長度現在就看得出來，不受樣式的上限限制。
	const written = isRecord(expression) && isRecord(expression.literal) && typeof expression.literal.value === 'string' ? expression.literal.value : undefined
	if (kind === 'text' && maxLength !== undefined && written !== undefined && [...written].length > maxLength) return notOf(TRUE)
	const matches = (text: string) => ({ op: 'matches', args: [expression], pattern: text })
	return allOf([
		...(min === undefined ? [] : [{ op: 'gte', args: [expression, literal(min)] }]),
		...(max === undefined ? [] : [{ op: 'lte', args: [expression, literal(max)] }]),
		...(pattern === undefined ? [] : [matches(pattern)]),
		...(maxLength === undefined || maxLength > MAX_LENGTH_PATTERN ? [] : [matches(`.{0,${maxLength}}`)]),
	])
}

/** 引用一個公式或 Predicate：和目前這一筆無關，逐筆求值時提到外面問。 */
function referenced(world: ExpressionWorld, reference: Reference, scope: Scope): unknown {
	const ok = definedWhen(world, reference)
	if (scope.items === undefined) return ok
	scope.outside.push(ok)
	return TRUE
}

/** 拿來算的值：求得出而且有值。 */
function operand(world: ExpressionWorld, value: unknown, scope: Scope): unknown {
	const { ok, given } = nodeOf(world, value, scope)
	return allOf([ok, given])
}

/** `operator`（逐筆的運算）讀的清單的每一筆都成立；沒有要問的時候是永遠成立。一筆裡面的清單（D508）要先有值。寫法不對的不問（validate 另外報）。 */
function each(world: ExpressionWorld, operator: Readonly<Record<string, unknown>>, holds: (scope: Scope) => unknown, outer: Scope): unknown {
	const { list, as } = operator
	if (listSourceOf(list, outer.items) === undefined) return TRUE
	const inside = holds({ items: enterItem(operator, outer.items), outside: outer.outside })
	return allOf([typeof list === 'string' ? TRUE : operand(world, list, outer), inside === TRUE ? TRUE : { op: 'forall', list, ...(as === undefined ? {} : { as }), holds: inside }])
}

function nodeOf(world: ExpressionWorld, written: unknown, scope: Scope): Definedness {
	const value = named(written, scope.items)
	if (!isRecord(value) || value.literal !== undefined || value.output !== undefined) return ALWAYS
	if (value.absent === true) return { ok: TRUE, given: notOf(TRUE) }
	if (isRecord(value.record)) return { ok: allOf(Object.values(value.record).map(item => nodeOf(world, item, scope).ok)), given: TRUE }
	if (typeof value.noun === 'string') {
		// 由公式或 Predicate 算出的名詞（D468）就是那個定義；由輸出算出的一定有值。
		const computed = definitionGraph(world).computed(value.noun)
		if (computed && computed.kind !== 'output') return nodeOf(world, { [computed.kind]: computed.target, ...(Array.isArray(value.follow) ? { follow: value.follow } : {}) }, scope)
		if (Array.isArray(value.follow)) return pathOf(world, value, { type: world.noun(value.noun)?.type })
		return { ok: TRUE, given: isOptional(world, world.noun(value.noun)?.type) ? isPresent(value) : TRUE }
	}
	if (typeof value.predicate === 'string') return { ok: referenced(world, { kind: 'predicate', target: value.predicate }, scope), given: TRUE }
	if (typeof value.formula === 'string') {
		const ok = referenced(world, { kind: 'formula', target: value.formula }, scope)
		if (Array.isArray(value.follow)) {
			const path = pathOf(world, value, { type: resolvedType(world, world.definition(value.formula)?.element.formula?.type) })
			return { ...path, ok: allOf([ok, path.ok]) }
		}
		return { ok, given: isOptional(world, world.definition(value.formula)?.element.formula?.type) ? isPresent(value) : TRUE }
	}
	if (typeof value.field === 'string') {
		const list = itemRead(value, scope.items)?.list
		return list === undefined ? ALWAYS : pathOf(world, value, itemStart(list, worldTypes(world)))
	}
	const args = Array.isArray(value.args) ? value.args as readonly unknown[] : []
	const all = (items: readonly unknown[]): Definedness => ({ ok: allOf(items.map(item => operand(world, item, scope))), given: TRUE })
	switch (value.op) {
		case 'if': {
			const [condition, then, otherwise] = [value.condition, nodeOf(world, value.then, scope), nodeOf(world, value.else, scope)]
			return {
				ok: allOf([predicateOk(world, condition, scope), choose(condition, then.ok, otherwise.ok)]),
				given: choose(condition, then.given, otherwise.given),
			}
		}
		case 'coalesce':
			// 前面有值時後面的不求。
			return args.map(item => nodeOf(world, item, scope)).reduceRight((rest, item) => ({ ok: allOf([item.ok, anyOf([item.given, rest.ok])]), given: anyOf([item.given, rest.given]) }))
		case 'div':
			// 除數不是 0：和「自己減自己」比，不必知道幣別和單位。
			return { ok: allOf([all(args).ok, { op: 'neq', args: [args[1], { op: 'sub', args: [args[1], args[1]] }] }]), given: TRUE }
		case 'sum':
		case 'unionOver':
		case 'intersectOver':
		case 'count': {
			if (value.list === undefined) return all([value.arg])
			const { where, of } = value
			return { ok: each(world, value, (inside) => {
				const filter = where === undefined ? TRUE : predicateOk(world, where, inside)
				const item = of === undefined ? TRUE : operand(world, of, inside)
				return allOf([filter, item === TRUE || where === undefined ? item : anyOf([notOf(where), item])])
			}, scope), given: TRUE }
		}
		case 'collect':
			return firstOf(world, value, scope)
		default:
			return all(value.arg === undefined ? args : [value.arg])
	}
}

/**
 * 取第一筆（D498 (2)）：`where` 每一筆都求得出，符合的每一筆排序用的值都求得出而且有值，排在最前面的那幾筆 `of` 都求得出、結果都相同。有值是有一筆符合，而且選到的 `of` 有值。
 *
 * 「排在最前面」寫成沒有別的符合的筆排在它前面，所以要拿同一份清單的兩筆來比，每一筆都用自己的代號。並列的幾筆排序的值都相同，不必再問一次是不是在最前面。
 */
function firstOf(world: ExpressionWorld, value: Readonly<Record<string, unknown>>, outer: Scope): Definedness {
	const { of } = value
	const parts = arranged(world, value, outer)
	if (!parts) return ALWAYS
	const { names: [item, other], scopeOf, both, at, every, some, matches, ofMatching, before, tied, inPlace, fields, arrangedOk } = parts
	const beaten = some(other, allOf([matches(other), before(other, item)]))
	const ofFirst = (holds: unknown) => holds === TRUE ? TRUE : ofMatching(item, anyOf([beaten, holds]))
	const result = (name: string) => of === undefined ? undefined : at(of, name)
	const own = of === undefined ? ALWAYS : nodeOf(world, result(item), scopeOf(item))
	const same = of === undefined
		? allOf(fields.map(field => sameResult(world, { field: field.id, of: item }, { field: field.id, of: other }, both)))
		: sameResult(world, result(item), result(other), both)
	const ok = allOf([arrangedOk, every(item, ofFirst(own.ok)), inPlace ? TRUE : every(item, ofFirst(tied(same)))])
	return { ok, given: some(item, allOf([matches(item), ...(own.given === TRUE ? [] : [notOf(beaten), own.given])])) }
}

/**
 * 清單公式求得出值（11 §2「清單公式」）：每一筆的 `where`、符合的排序用的值都求得出，`limit` 是有值的非負整數，留下的每一筆 `of` 求得出、放得進宣告的欄位；`limit` 切在並列的中間時（D512）並列的結果都相同，
 * 宣告 `ordered` 時留下的並列也是；留下的不超過 `maxItems`、識別值不重複。
 *
 * 「留下」寫成符合的裡面排在它前面的不到 `limit` 筆；並列的幾筆一起算，切在中間時 `of` 本來就全部都要求。
 *
 * `concat`（補格式組 2c-3）的每一份各自照上面的條件，筆數和識別值接起來之後才看。
 */
function listOk(world: ExpressionWorld, type: StoredListType, value: unknown, outer: Scope): unknown {
	const args = isRecord(value) && value.op === 'concat' && Array.isArray(value.args) ? value.args as readonly unknown[] : [value]
	// 不同的兩份會包在一起問，代號要都不同。
	const names = freshNames(value, outer.items, args.length)
	const parts = args.map((arg, index) => listPart(world, type, arg, outer, names[index]!))
	// 寫法不對的由 validate 另外報。
	if (!parts.every(part => part !== undefined)) return TRUE
	const { maxItems, identity } = type
	const most = parts.reduce<number | undefined>((sum, part) => sum === undefined || part.most === undefined ? undefined : sum + part.most, 0)
	const [one] = parts
	const fits = maxItems === undefined || (most !== undefined && most <= maxItems)
		? TRUE
		: parts.length === 1
			? one!.atMost(maxItems)
			: compared('lte', parts.map(part => part.size()).reduce((left, right) => ({ op: 'add', args: [left, right] })), integer(maxItems))
	return allOf([
		...parts.map(part => part.ok),
		fits,
		// 同一份裡面的重複在 `ok`；這裡是後面的某一份又有同樣的識別值。
		...identity === undefined ? [] : parts.flatMap((part, index) => parts.slice(index + 1).map(later => part.each(notOf(later.some(key => ({ op: 'eq', args: [key, part.key] })))))),
	])
}

const integer = (count: number | string) => ({ literal: { type: 'integer', value: String(count) } })
const compared = (op: string, left: unknown, right: unknown) => ({ op, args: [left, right] })

/**
 * 清單公式的一份 `collect`。`ok` 是這一份自己都求得出、放得進宣告的欄位、識別值不重複；其他的是接起來之後要問的：最多幾筆、留下幾筆、留下的每一筆或某一筆符合什麼（用 `key` 讀那一筆的識別值）。
 */
function listPart(world: ExpressionWorld, type: StoredListType, value: unknown, outer: Scope, names: Names) {
	const parts = isRecord(value) && value.op === 'collect' && value.first === undefined ? arranged(world, value, outer, names) : undefined
	if (!isRecord(value) || !parts) return undefined
	const { names: [item, other, third], list, scopeOf, both, at, every, some, matches, ofMatching, before, tied, inPlace, fields, arrangedOk } = parts
	const limit = value.limit === undefined ? undefined : movable(world, value)
	const literal = isRecord(limit) && isRecord(limit.literal) ? Number(limit.literal.value) : undefined
	const count = (name: string, where: unknown) => ({ op: 'count', list, as: name, ...(where === TRUE ? {} : { where }) })
	const kept = (name: string, by: string) => limit === undefined ? TRUE : compared('lt', count(by, allOf([matches(by), before(by, name)])), limit)
	const ofKept = (holds: unknown) => holds === TRUE ? TRUE : every(item, ofMatching(item, anyOf([notOf(kept(item, other)), holds])))
	const written = value.of ?? { record: Object.fromEntries(fields.map(field => [field.id, { field: field.id, ...(value.as === undefined ? {} : { of: value.as }) }])) }
	const [mine, others] = [at(written, item), at(written, other)]
	const own = nodeOf(world, mine, scopeOf(item))
	const same = tied(sameResult(world, mine, others, both))
	const cut = compared('lte', count(other, allOf([matches(other), notOf(before(item, other))])), limit)
	const { identity } = type
	const key = identity === undefined ? undefined : chosenField(written, identity)
	const unique = key === undefined || (isRecord(key) && parts.identity !== undefined && key.field === parts.identity && !Array.isArray(key.follow))
	const bounds = [parts.maxItems, literal].filter(bound => bound !== undefined)
	const all = count(item, matches(item))
	return {
		ok: allOf([
			arrangedOk,
			...(limit === undefined ? [] : [operand(world, limit, outer), literal === undefined ? compared('gte', limit, integer(0)) : TRUE]),
			ofKept(allOf([own.ok, own.given, fieldsFit(world, type, mine, scopeOf(item))])),
			inPlace ? TRUE : type.ordered ? ofKept(same) : limit === undefined ? TRUE : ofKept(anyOf([cut, same])),
			unique ? TRUE : ofKept(compared('lte', count(other, allOf([matches(other), kept(other, third), { op: 'eq', args: [at(key, other), at(key, item)] }])), integer(1))),
		]),
		most: bounds.length === 0 ? undefined : Math.min(...bounds),
		size: () => limit === undefined ? all : { op: 'min', args: [all, limit] },
		atMost: (most: number) => anyOf([compared('lte', all, integer(most)), ...(limit === undefined ? [] : [compared('lte', limit, integer(most))])]),
		key: at(key, item),
		each: ofKept,
		some: (holds: (key: unknown) => unknown) => some(item, allOf([matches(item), kept(item, other), holds(at(key, item))])),
	}
}

/** `limit` 改寫成放進逐筆的運算裡也合法的樣子：那裡不能寫具名的 Predicate；它自己讀清單的地方會變成巢狀，每一筆都要有代號，也不能和外面的重複。 */
function movable(world: ExpressionWorld, collect: Readonly<Record<string, unknown>>): unknown {
	const limit = unnamed(world, collect.limit)
	const text = JSON.stringify([collect, limit])
	let index = 0
	const fresh = (): string => {
		const name = `limit${index++}`
		return text.includes(`"${name}"`) ? fresh() : name
	}
	const named = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(named)
		if (!isRecord(value) || isRecord(value.literal)) return value
		const { list, as, ...parts } = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, named(item)]))
		if (!readsList(value)) return { ...parts, ...(list === undefined ? {} : { list }), ...(as === undefined ? {} : { as }) }
		const name = fresh()
		return { ...renamed(parts, as, name) as object, list, as: name }
	}
	return named(limit)
}

/** 具名的 Predicate 換成它的內容；循環的由 validate 另外報，照原樣留著。 */
function unnamed(world: ExpressionWorld, value: unknown, open: readonly string[] = []): unknown {
	if (Array.isArray(value)) return value.map(item => unnamed(world, item, open))
	if (!isRecord(value) || isRecord(value.literal)) return value
	const name = value.predicate
	const named = typeof name === 'string' && !open.includes(name) ? world.definition(name)?.element.predicate?.predicate : undefined
	if (named !== undefined) return unnamed(world, named, [...open, name as string])
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unnamed(world, item, open)]))
}

/** `collect` 讀的清單和排法寫成的條件：兩筆（或三筆）拿來比時，每一筆都用自己的代號。寫法不對時是 undefined。 */
function arranged(world: ExpressionWorld, value: Readonly<Record<string, unknown>>, outer: Scope, names = freshNames(value, outer.items)[0]!) {
	const { where } = value
	const source = listSourceOf(value.list, outer.items)
	if (source === undefined) return undefined
	// 下面會多包幾層，一筆裡面的清單要說是哪一筆的。
	const list = isItemListForm(value.list) && value.list.of === undefined && outer.items?.as !== undefined ? { ...value.list, of: outer.items.as } : value.list
	const keys = (Array.isArray(value.orderBy) ? value.orderBy as readonly unknown[] : []).filter(isRecord)
	const [item, other] = names
	const scopeOf = (name: string): Scope => ({ items: reached(source, name, outer.items), outside: outer.outside })
	/** 兩筆都讀得到的地方：裡面又有取第一筆時，取的代號要和兩個都不同。 */
	const both: Scope = { items: reached(source, other, reached(source, item, outer.items)), outside: outer.outside }
	const at = (part: unknown, name: string) => renamed(part, value.as, name)
	const every = (name: string, holds: unknown) => holds === TRUE ? TRUE : { op: 'forall', list, as: name, holds }
	const some = (name: string, holds: unknown) => ({ op: 'exists', list, as: name, holds })
	const matches = (name: string) => where === undefined ? TRUE : at(where, name)
	const ofMatching = (name: string, holds: unknown) => holds === TRUE ? TRUE : anyOf([notOf(matches(name)), holds])
	const equal = (index: number, left = item, right = other) => ({ op: 'eq', args: [at(keys[index]!.by, left), at(keys[index]!.by, right)] })
	/** 清單有宣告順序時，每一層都平手就照原本的順序（D511），只會有一筆排在最前面。沒有寫 `orderBy` 的一定有宣告（不然是型別錯誤）。 */
	const start = itemStart(source, worldTypes(world))
	const type = 'list' in start ? world.noun(start.list)?.type : 'items' in start ? start.items : undefined
	const inPlace = keys.length === 0 || (type?.type === 'list' && type.ordered === true)
	/** `left` 排在 `right` 前面。 */
	const before = (left: string, right: string) => anyOf([
		...keys.map(key => ({ op: key.direction === 'desc' ? 'gt' : 'lt', args: [at(key.by, left), at(key.by, right)] })),
		...(inPlace ? [{ op: 'lt', args: [{ position: left }, { position: right }] }] : []),
	].map((ahead, index) => allOf([...keys.slice(0, index).map((_, earlier) => equal(earlier, right, left)), ahead])))
	return {
		names,
		list,
		fields: valuePath(start, [''], id => world.noun(id)?.type)[0]?.fields ?? [],
		maxItems: type?.type === 'list' ? type.maxItems : undefined,
		identity: type?.type === 'list' ? type.identity : undefined,
		inPlace,
		scopeOf,
		both,
		at,
		every,
		some,
		matches,
		ofMatching,
		before,
		/** 和 `item` 並列的每一筆 `other` 都符合 `same`。 */
		tied: (same: unknown) => every(other, ofMatching(other, same === TRUE ? TRUE : anyOf([...keys.map((_, index) => notOf(equal(index))), same]))),
		/** 清單、每一筆的 `where` 和符合的排序用的值都求得出。 */
		arrangedOk: allOf([
			typeof list === 'string' ? TRUE : operand(world, list, outer),
			every(item, where === undefined ? TRUE : predicateOk(world, matches(item), scopeOf(item))),
			every(item, ofMatching(item, allOf(keys.map(key => operand(world, at(key.by, item), scopeOf(item)))))),
		]),
	}
}

/** 兩個求得出的結果相同：都沒有值，或都有值而且相等（集合互為子集合，直接組的 `record` 逐欄看）。 */
function sameResult(world: ExpressionWorld, left: unknown, right: unknown, scope: Scope): unknown {
	const [a, b] = [nodeOf(world, left, scope).given, nodeOf(world, right, scope).given]
	const sides = [left, right].map(side => recordChoices(side).map(choice => choice.value).filter(value => isRecord(value) && value.absent !== true) as readonly Readonly<Record<string, unknown>>[])
	const written = sides.flat().every(value => isRecord(value.record)) ? [...new Set(sides.flat().flatMap(value => Object.keys(value.record as object)))] : []
	const equal = written.length > 0
		? allOf(written.map(field => sameResult(world, chosenField(left, field), chosenField(right, field), scope)))
		: isSet(world, left, scope.items)
			? allOf([{ op: 'subset', args: [left, right] }, { op: 'subset', args: [right, left] }])
			: { op: 'eq', args: [left, right] }
	return a === TRUE && b === TRUE ? equal : anyOf([allOf([a, b, equal]), allOf([notOf(a), notOf(b)])])
}

/** 直接讀的值（欄位、名詞、公式）的型別；其他運算式是 undefined。 */
function readType(world: ExpressionWorld, value: Readonly<Record<string, unknown>>, items: ReachedItem | undefined): StoredFieldType | undefined {
	const noun = (id: string) => world.noun(id)?.type
	const inside = (start: ValuePathStart, steps: readonly unknown[]) => valuePath(start, steps, noun).at(-1)?.field?.type
	const follow = Array.isArray(value.follow) ? value.follow as readonly unknown[] : undefined
	if (typeof value.field === 'string') {
		const list = itemRead(value, items)?.list
		return list === undefined ? undefined : inside(itemStart(list, worldTypes(world)), [value.field, ...follow ?? []])
	}
	if (typeof value.noun === 'string' || typeof value.formula === 'string') {
		const type = typeof value.noun === 'string' ? noun(value.noun) : resolvedType(world, world.definition(value.formula as string)?.element.formula?.type)
		return follow ? inside({ type }, follow) : type
	}
	return undefined
}

/** 結果是集合：集合要互相是子集合才相同，不能用 `eq`。 */
function isSet(world: ExpressionWorld, value: unknown, items: ReachedItem | undefined): boolean {
	if (!isRecord(value)) return false
	if (isRecord(value.literal)) return value.literal.type === 'set'
	switch (value.op) {
		case 'union':
		case 'intersect':
		case 'difference':
		case 'unionOver':
		case 'intersectOver':
			return true
		case 'if':
			return isSet(world, value.then, items) || isSet(world, value.else, items)
		case 'coalesce':
			return Array.isArray(value.args) && value.args.some(item => isSet(world, item, items))
		case 'collect':
			return isSet(world, value.of, enterItem(value, items))
		default:
			return readType(world, value, items)?.type === 'set'
	}
}

/** 裡面有取第一筆、又沒有取代號的逐筆運算：補上代號。取第一筆的條件會多包幾層，沒有代號就分不出讀的是哪一筆。 */
function named(value: unknown, items: ReachedItem | undefined): unknown {
	if (!isRecord(value) || !readsList(value) || value.as !== undefined || value.op === 'collect') return value
	const { list, ...parts } = value
	if (!mayTie(parts)) return value
	const [name] = freshNames(value, items)[0]!
	return { ...renamed(parts, undefined, name) as object, list, as: name }
}

/** 把讀 `from` 那一筆的都改成讀 `to`；沒有寫是哪一筆的只讀得到一筆，就是它。 */
function renamed(value: unknown, from: unknown, to: string): unknown {
	if (Array.isArray(value)) return value.map(item => renamed(item, from, to))
	if (!isRecord(value) || isRecord(value.literal)) return value
	if (isPositionForm(value)) return value.position === from ? { position: to } : value
	if (isFieldForm(value)) return value.of === undefined || value.of === from ? { ...value, of: to } : value
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renamed(item, from, to)]))
}

/** 三個沒有人用過的代號。 */
type Names = readonly [string, string, string]
function freshNames(value: unknown, items: ReachedItem | undefined, groups = 1): readonly Names[] {
	const used = new Set<string>()
	for (let item = items; item; item = item.outer) if (item.as !== undefined) used.add(item.as)
	const text = JSON.stringify(value)
	const free: string[] = []
	for (let index = 0; free.length < 3 * groups; index += 1) if (!used.has(`first${index}`) && !text.includes(`"first${index}"`)) free.push(`first${index}`)
	return Array.from({ length: groups }, (_, index) => free.slice(3 * index, 3 * index + 3) as unknown as Names)
}

/** 條件成立時是 `then`，不成立時是 `otherwise`；沒走到的那一邊不求。 */
function choose(condition: unknown, then: unknown, otherwise: unknown): unknown {
	return then === otherwise ? then : anyOf([allOf([condition, then]), allOf([notOf(condition), otherwise])])
}

/** `{ field, follow }`、`{ noun, follow }`、`{ formula, follow }`：經過的 ref、`record` 都要有值（D467 (3)、D498 (3)）。 */
function pathOf(world: ExpressionWorld, value: Readonly<Record<string, unknown>>, start: ValuePathStart): Definedness {
	const { follow: written, ...head } = value
	const follow = Array.isArray(written) ? written as readonly unknown[] : []
	// `{ field }` 自己就是路徑的第一步；名詞和公式先看整筆有沒有值。
	const inList = !('type' in start)
	const steps = inList ? [value.field, ...follow] : follow
	const path = valuePath(start, steps, id => world.noun(id)?.type)
	const passed: unknown[] = !inList && start.type?.type === 'record' && start.type.optional ? [isPresent(head)] : []
	for (const [at, step] of path.entries()) {
		const read = at + (inList ? 0 : 1)
		const given = mayLack(step?.field?.type) ? isPresent({ ...head, ...(read === 0 ? {} : { follow: follow.slice(0, read) }) }) : TRUE
		if (at === path.length - 1) return { ok: allOf(passed), given }
		passed.push(given)
	}
	return ALWAYS
}

/** 內容的 JSON，欄位的順序不算（作者寫的和這裡組的順序不同）。 */
const sameText = (value: unknown): string => JSON.stringify(value, (_, item: unknown) => isRecord(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item)

/** 一個條件成立（`holds`）或不成立時，知道哪些條件成不成立（內容的 JSON → 成不成立）。 */
function factsOf(condition: unknown, holds: boolean, into = new Map<string, boolean>()): ReadonlyMap<string, boolean> {
	if (isRecord(condition) && Array.isArray(condition.args) && condition.op === 'not') factsOf(condition.args[0], !holds, into)
	else if (isRecord(condition) && Array.isArray(condition.args) && condition.op === (holds ? 'all' : 'any')) for (const item of condition.args) factsOf(item, holds, into)
	else into.set(sameText(condition), holds)
	return into
}

/** 讀到的那一筆在裡面逐筆的運算（代號 `as`）裡會變成另一筆：沒有寫是哪一筆，或代號相同。 */
function rebound(value: unknown, as: unknown): boolean {
	if (Array.isArray(value)) return value.some(item => rebound(item, as))
	if (!isRecord(value) || isRecord(value.literal)) return false
	if (isPositionForm(value)) return typeof value.position !== 'string' || value.position === as
	if (isFieldForm(value)) return value.of === undefined || value.of === as
	return Object.values(value).some(item => rebound(item, as))
}

/** 已經知道這些條件時，`condition` 剩下什麼要問。同樣的寫法讀同一筆才是同一個條件（{@link rebound}）。 */
function given(condition: unknown, facts: ReadonlyMap<string, boolean>): unknown {
	const known = facts.get(sameText(condition))
	if (known !== undefined) return known ? TRUE : FALSE
	if (!isRecord(condition)) return condition
	if (Array.isArray(condition.args)) {
		if (condition.op === 'not') return notOf(given(condition.args[0], facts))
		if (condition.op === 'all' || condition.op === 'any') return (condition.op === 'all' ? allOf : anyOf)(condition.args.map(item => given(item, facts)))
	}
	if (condition.op !== 'forall' && condition.op !== 'exists') return condition
	const holds = given(condition.holds, new Map([...facts].filter(([text]) => !rebound(JSON.parse(text), condition.as))))
	return (condition.op === 'forall' && holds === TRUE) || (condition.op === 'exists' && holds === FALSE) ? holds : { ...condition, holds }
}

function predicateOk(world: ExpressionWorld, written: unknown, scope: Scope): unknown {
	const value = named(written, scope.items)
	if (!isRecord(value) || value.state !== undefined) return TRUE
	if (typeof value.predicate === 'string') return referenced(world, { kind: 'predicate', target: value.predicate }, scope)
	const args = Array.isArray(value.args) ? value.args as readonly unknown[] : []
	switch (value.op) {
		case 'all':
		case 'any': {
			// 短路：`all` 前面的不成立、`any` 前面的成立時，後面的不求。
			const stops = (item: unknown) => value.op === 'all' ? notOf(item) : item
			return args.reduceRight<unknown>((after, item) => {
				// 求到後面時前面的已經知道了：前面問過有沒有值的，後面不用再問。
				const rest = after === TRUE ? TRUE : given(after, factsOf(item, value.op === 'all'))
				return allOf([predicateOk(world, item, scope), rest === TRUE ? TRUE : anyOf([stops(item), rest])])
			}, TRUE)
		}
		case 'not':
			return predicateOk(world, args[0], scope)
		case 'isPresent':
			return nodeOf(world, args[0], scope).ok
		case 'in':
			return allOf([args[0], ...(Array.isArray(args[1]) ? args[1] as readonly unknown[] : [])].map(item => operand(world, item, scope)))
		case 'forall':
		case 'exists':
			return each(world, value, inside => predicateOk(world, value.holds, inside), scope)
		default:
			return allOf(args.map(item => operand(world, item, scope)))
	}
}
