import { isRecord } from '../../domain/validation'
import { definitionGraph } from './definition-graph'
import { proveClaim } from './expression-check'
import { closureOf, compileDefinitions } from './expression-compile'
import { walkPredicate, type ExpressionReference } from './expression-format'
import type { ExpressionWorld } from './expression-world'
import { lifecycleCompiledName } from './lifecycle-elements'
import { MAPPED_ITEM } from './list-map'
import { enterItem, itemRead, itemStart, listSourceOf, mayLack, onlyIfOf, reached, valuePath, type ReachedItem, type StoredScalarType, type StoredValueType, type ValuePathStart } from './noun-type'
import { allOf, anyOf, isAmong, isPresent, notOf, readField, recordChoices, TRUE } from './stored-conditions'

/**
 * 「求得出值」寫成的 Predicate（存放的格式；D495 (1)、D498 (1)）。
 *
 * 證明和抽樣把求不出值的輸入當成不在主張的範圍裡。合成的前提（`operation-conclusions.ts`）寫了一條求不出值的條件時，那些輸入就默默不見，看不見的是哪些還要看條件排在第幾個
 * （前面的已經成立就不會求到它）。這裡把「這個公式或 Predicate 求得出值」寫成一個一定求得出的條件，前提可以先問它，求不出的輸入照 D495 (1) 算成沒有答案。
 *
 * 求不出值的原因：讀到沒有的值、除以 0、公式的值超出宣告的範圍（數值、`pattern` 和 100 以內的 `maxLength`；更長的 `maxLength` 沒有寫法，照舊不算）。求值的上限是工具的限制，不算。
 * 條件本身照求值的順序問，前面問過的才往後求，所以它自己不會求不出值。`in` 的選項當成全部都求；清單逐筆的運算裡引用的公式當成一定會求（不管清單是不是空的），都只會多說求不出。
 */

/** 一個值或條件求得出（可以是沒有值）的條件；`source` 是引用（`{ noun }`、`{ formula }`、`{ predicate }`），決策表的欄也用它。 */
export function definedSource(world: ExpressionWorld, source: Readonly<Record<string, unknown>>): unknown {
	return nodeOf(world, source, { outside: [] }).ok
}

/**
 * `map` 改的 list 名詞的一筆上（`list-map.ts` 的寫法），一個運算式求得出而且有值的條件；`outside` 是和那一筆無關的條件（逐筆求值的地方不能引用具名的 Predicate，所以要在外面問）。
 */
export function definedInItem(world: ExpressionWorld, list: string, value: unknown): Readonly<{ holds: unknown; outside: unknown }> {
	const outside: unknown[] = []
	const holds = operand(world, value, { items: reached(list, MAPPED_ITEM), outside })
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
	const body = nodeOf(world, expression, scope)
	const declared = resolvedType(world, type)
	const required = isOptional(world, type) ? [] : [body.given]
	// 沒有值時沒有超不超出範圍的問題。
	const within = declared?.type === 'record' ? fieldsFit(world, declared, expression, scope) : declared ? withinDeclared(declared, expression) : TRUE
	return allOf([...scope.outside, body.ok, ...required, within === TRUE ? TRUE : anyOf([notOf(body.given), within])])
}

/** 有值的一筆放進宣告的 `record`（D498 (3)）：每個必填的欄位有值，給了的欄位在宣告的範圍裡；有 `onlyIf` 的欄位照條件（D509）。 */
function fieldsFit(world: ExpressionWorld, type: Extract<StoredValueType, { type: 'record' }>, expression: unknown, scope: Scope): unknown {
	return allOf(recordChoices(expression).map(({ conditions, value }) => {
		// 這一支沒有值：沒有欄位要看（能不能沒有值由放它的地方看）。
		if (isRecord(value) && value.absent === true) return TRUE
		const fits = allOf(type.fields.map((field) => {
			if (field.type.type === 'ref') return TRUE
			const inside = readField(value, field.id)
			const { given } = nodeOf(world, inside, scope)
			// 裡面的清單（D508）整份照放，型別相同就在範圍裡。
			const fit = field.type.type === 'list' ? TRUE : field.type.type === 'record' ? fieldsFit(world, field.type, inside, scope) : withinDeclared(field.type, inside)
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

function alwaysHolds(world: ExpressionWorld, condition: unknown): boolean {
	const references: ExpressionReference[] = []
	walkPredicate(condition, '', { definition: CONDITION_NAME, references })
	const compiled = compileDefinitions(world, closureOf(world, [], references), undefined, { predicates: { [CONDITION_NAME]: condition } })
	return compiled.result.valid && proveClaim(compiled.result.data, { kind: 'always', predicate: CONDITION_NAME }).status === 'proved'
}

function resolvedType(world: ExpressionWorld, type: unknown): StoredValueType | undefined {
	if (!isRecord(type)) return undefined
	if (typeof type.noun !== 'string') return type.type === 'record' ? world.resolveType(type) as StoredValueType | undefined : type as unknown as StoredValueType
	const noun = world.noun(type.noun)?.type
	return noun?.type === 'list' ? undefined : noun
}

function isOptional(world: ExpressionWorld, type: unknown): boolean {
	return isRecord(type) && (type.optional === true || resolvedType(world, type)?.optional === true)
}

function withinDeclared(type: StoredScalarType, expression: unknown): unknown {
	const { type: kind, min, max, currency, unit, pattern, maxLength } = type as Readonly<{ type: string; min?: string; max?: string; currency?: string; unit?: unknown; pattern?: string; maxLength?: number }>
	const literal = (value: string) => ({ literal: { type: kind, value, ...(currency === undefined ? {} : { currency }), ...(unit === undefined ? {} : { unit }) } })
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

function nodeOf(world: ExpressionWorld, value: unknown, scope: Scope): Definedness {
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
		return list === undefined ? ALWAYS : pathOf(world, value, itemStart(list, id => world.noun(id)?.type))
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
		default:
			return all(value.arg === undefined ? args : [value.arg])
	}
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

function predicateOk(world: ExpressionWorld, value: unknown, scope: Scope): unknown {
	if (!isRecord(value) || value.state !== undefined) return TRUE
	if (typeof value.predicate === 'string') return referenced(world, { kind: 'predicate', target: value.predicate }, scope)
	const args = Array.isArray(value.args) ? value.args as readonly unknown[] : []
	switch (value.op) {
		case 'all':
		case 'any': {
			// 短路：`all` 前面的不成立、`any` 前面的成立時，後面的不求。
			const stops = (item: unknown) => value.op === 'all' ? notOf(item) : item
			return args.reduceRight<unknown>((rest, item) => allOf([predicateOk(world, item, scope), rest === TRUE ? TRUE : anyOf([stops(item), rest])]), TRUE)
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
