// 文字、整數、識別值的集合（D466、D508）改寫成只有識別欄位的清單，在展開 `record`（lowering.ts）之前做。求值、值域、證明、抽樣、分支和切換點都用現成的清單機制，沒有另外一套。沒有用到這種集合的定義
// 不經過這裡。enum 值的集合照舊，不改寫。
//
// 型別檢查在作者寫的定義上做（definition.ts），通過之後才改寫。改寫出來的是中間的定義，只給 lowering.ts 展開：
// - 名詞 `tags` 是 list 名詞，每一筆只有識別欄位 `#item`；可以不給的是 `record` 名詞裡的一份清單（`#set`）。`record`、清單的欄位是裡面的清單。
// - 集合的運算換成逐筆的運算：`contains` 是 `exists`，`subset` 是 `forall` 加成員條件，`count` 不算重複的（{@link SetSource}）。集合的運算式不管多複雜，成員條件的大小和它相同，不會隨巢狀的層數相乘。
// - 公式的集合是清單公式：把可能的值（用到的每一份清單、每一個寫出來的值）接起來，每一份只留在集合裡、前面的份沒有的。只算一次，引用它的地方讀清單，所以引用鏈不會展開。`record` 公式 `f` 的欄位
//   `tags` 是清單公式 `f.tags`；可以不給的公式另外有 `f#record`，有值就是有給。
// - 寫出來的值每一個都由只有一筆的清單 {@link SINGLE} 給。
// - 性質的 `followUp` 改到的集合，新的內容是清單公式 `#next.<性質>.<清單>`。
//
// 集合的運算不管選到什麼都先求每一個運算元；逐筆的運算會提早停，所以另外要求每一個都求得出來、有值（{@link required}）。
import type { DeepReadonly, SourcePath } from '../core/types'
import type { Reach } from './lists'
import type { FieldType, ItemSource, OpenSetType, RecordType } from './records'
import type { ExpressionCollect, ExpressionDefinition, ExpressionDependencies, ExpressionDependencyEntry, ExpressionDiagnostic, ExpressionFieldType, ExpressionFormula, ExpressionInputs, ExpressionInputValue, ExpressionItemResult, ExpressionLimits, ExpressionListMap, ExpressionListSource, ExpressionListType, ExpressionLiteral, ExpressionNode, ExpressionNoun, ExpressionOutputValue, ExpressionPredicate, ExpressionPredicateDefinition, ExpressionProperty, ExpressionRun, ExpressionScalarType } from './types'
import { compareDecimal } from '../core/lattice'
import { entering, identityOf, isConcat, listType, OWNER, reachedFrom, readFrom, SINGLE } from './lists'
import { elementType, holdsOpenSetType, isListType, isOpenSet, isRecordType, mayLack, walkFields, walkRecord } from './records'
import { compareText } from './text'
import { UNKNOWN_VALUE } from './unknown'

/** 集合的一個值所在的欄位。 */
export const ITEM = '#item'
/** 可以不給的集合名詞裡面的那一份清單。 */
export const SET = '#set'
/** 可以不給的集合公式有沒有給；結尾和 `record` 的標記相同（lowering.ts）。 */
const GIVEN_MARK = '#record'
const GIVEN = 'given'

/** 性質的 `followUp` 改到的集合，新的內容的清單公式的名稱開頭。 */
export const NEXT = '#next.'

/** 改寫之後的節點數、深度最多是作者的上限的幾倍（和 lowering.ts 相同）。 */
const NODES_FACTOR = 8
const DEPTH_FACTOR = 8

/** 改寫超過上限。 */
export class OpenSetLimit extends Error {}

/** 改寫出來的節點從哪裡來；`same` 是裡面的位置也和作者寫的相同。 */
interface Origin { readonly path: SourcePath, readonly exact: boolean, readonly same?: true }

/** 條件；知道一定成立、一定不成立時是 boolean。 */
type Condition = ExpressionPredicate | boolean
/**
 * 集合的運算式。`given` 是問它有沒有值的純量運算式，求得出來就是每一個運算元都求得出來；`certain` 是一定求得出值，不用問；`sure` 是求得出來就一定有值。`path` 是它在作者寫的定義裡的位置。
 */
interface SourceBase { readonly path: SourcePath, readonly given: () => ExpressionNode, readonly certain: boolean, readonly sure: boolean }
export type SetSource = SourceBase & (
	/** 沒有值。 */
	| { readonly kind: 'absent' }
	/** 寫出來的值。 */
	| { readonly kind: 'values', readonly values: readonly ExpressionNode[] }
	/** 一份清單：`reads` 是逐筆的運算怎麼讀它，`name` 是展開之後的名稱；`pool` 是一筆裡面的，`owner` 是那一筆的代號、`from` 是那一筆在的清單。`natural` 是整份當成值時的寫法。`formula` 是清單公式，可能求不出值；`direct` 是讀它就會發現求不出值或沒有給，不用另外問。 */
	| { readonly kind: 'list', readonly reads: Reads, readonly name: string, readonly formula?: true, readonly direct?: true, readonly pool?: { readonly owner: string, readonly from: string }, readonly natural?: ExpressionNode }
	/** `when` 成立時是 `then`，否則是 `otherwise`。`asks` 是 `when` 只問 `then` 有沒有值，所以 `then` 一定會求。 */
	| { readonly kind: 'choice', readonly when: ExpressionPredicate, readonly then: SetSource, readonly otherwise: SetSource, readonly asks?: true }
	| { readonly kind: 'pair', readonly op: 'union' | 'intersect' | 'difference', readonly args: readonly [SetSource, SetSource] }
	/** 清單的每一筆的集合合起來。`guard` 是只看哪一筆；`single` 是最多一筆（沿 ref 讀到的那一筆）。 */
	| { readonly kind: 'over', readonly reads: Reads, readonly name: string, readonly at: (alias: string) => SetSource, readonly guard?: (alias: string) => Condition, readonly single?: true }
)
type ListLeaf = Extract<SetSource, { kind: 'list' }>
/** 逐筆的運算讀哪一份清單；`within` 只有從展開之後的清單來的才有。 */
interface Reads { readonly list: ExpressionListSource, readonly run?: ExpressionRun, readonly within?: { readonly of?: string } }

/** 放在 `record` 裡、不是現成的一份清單的集合：有沒有值看 `given`，內容由 {@link OpenedDefinition.same} 比。 */
export interface OpenSetNode { readonly op: '#open', readonly given: ExpressionNode }
export function isOpenNode(node: object): node is OpenSetNode {
	return 'op' in node && node.op === '#open'
}

interface FollowUpLists { readonly lists: Readonly<Record<string, string>>, readonly order: readonly string[] }
export interface OpenedDefinition {
	readonly definition: ExpressionDefinition
	readonly dependencies: ExpressionDependencies
	/** 性質的名稱 → 它的 `followUp` 改到的每一份集合的清單，新的內容是哪一個清單公式；`order` 是作者寫的名詞的順序。 */
	readonly next: ReadonlyMap<string, FollowUpLists>
	/** 改寫多出來的公式，以作者寫的公式的名稱為 key；第一個求得出值就是整個求得出值。 */
	readonly parts: ReadonlyMap<string, readonly string[]>
	/** 改寫時化簡掉、作者寫的有用到的名詞，以作者寫的位置（`formulas:f`、`predicates:p`、`properties:q:holds`）為 key。求值不看它們，但反例和樣本要有它們的值，才是可以拿去求值的輸入。 */
	readonly dropped: ReadonlyMap<string, readonly string[]>
	/** 沒有改寫、和作者寫的完全相同的公式和 Predicate。 */
	readonly unchanged: (key: string) => boolean
	readonly locate: (path: SourcePath, exact: boolean) => { readonly path: SourcePath, readonly exact: boolean }
	/** 這種節點代表的集合。 */
	readonly source: (node: OpenSetNode) => SetSource
	/** 沿 ref 讀到的 `record`，裡面 `keys` 那個位置的集合；不是沿 ref 讀的沒有。 */
	readonly followed: (node: object) => ((keys: readonly string[]) => SetSource) | undefined
	/** 兩個都有值的集合相同；`list` 是展開之後的一份清單。 */
	readonly same: (a: SetSource, b: SetSource, path: SourcePath) => ExpressionPredicate
	readonly listed: (reads: { readonly list: string, readonly run?: ExpressionRun, readonly within?: { readonly of?: string } }, path: SourcePath) => SetSource
}

/** 一個欄位的型別裡每一個集合和走到它的 key；經過 `record`，不進清單。 */
function setsIn(type: FieldType, keys: readonly string[] = []): readonly (readonly [readonly string[], OpenSetType])[] {
	if (isOpenSet(type))
		return [[keys, type]]
	return isRecordType(type)
		? Object.entries(type.fields)
				.flatMap(([key, field]) => setsIn(field, [...keys, key]))
		: []
}
/** 運算式的值哪裡有集合：整個就是（`open`），或是 `record` 的哪幾個欄位。 */
type Shape = 'open' | { readonly fields: Readonly<Record<string, Shape>> } | undefined
function shapeOf(type: FieldType): Shape {
	if (isOpenSet(type))
		return 'open'
	if (!isRecordType(type))
		return undefined
	const fields = Object.entries(type.fields)
		.flatMap(([key, field]) => {
			const shape = shapeOf(field)
			return shape ? [[key, shape] as const] : []
		})
	return fields.length === 0 ? undefined : { fields: Object.fromEntries(fields) }
}
function joined(a: Shape, b: Shape): Shape {
	if (!a || !b || a === 'open' || b === 'open')
		return a ?? b
	const fields: Record<string, Shape> = { ...a.fields }
	for (const [key, shape] of Object.entries(b.fields))
		fields[key] = joined(fields[key], shape)
	return { fields }
}

/**
 * 一個集合最多幾個值：作者寫的 `maxItems`；沒有寫時，integer 有上下界是範圍裡的個數，ref 是對方清單的 `maxItems`。比 `most`（一份輸入最多幾筆）多的當成沒有上限：沒有輸入到得了，照它建變數只會浪費。
 */
export function setLimit(definition: DeepReadonly<ExpressionDefinition>, { of, maxItems }: OpenSetType, most: number): number | undefined {
	if (maxItems !== undefined)
		return maxItems
	if (of.type === 'ref')
		return listType(definition, of.list)!.maxItems
	if (of.type !== 'integer' || of.min === undefined || of.max === undefined)
		return undefined
	const whole = (text: string): bigint => BigInt(text.replace(/\.0*$/, ''))
	const size = whole(of.max) - whole(of.min) + 1n
	return size <= BigInt(most) ? Number(size) : undefined
}

/** 一筆的來源：作者寫的型別、展開之後的名稱，和改寫之後的代號。 */
interface Entry extends ItemSource { readonly alias: string }
type Scope = Reach<Entry> | undefined

/** 運算式用到的名詞、公式和 Predicate（前面加 `?`，其他的加 `!`：兩種在不同的名稱空間）；改寫之後的名稱換回作者寫的。 */
function mentions(value: unknown, into = new Set<string>()): ReadonlySet<string> {
	if (typeof value !== 'object' || value === null || 'literal' in value)
		return into
	const { noun, formula, predicate, list } = value as Record<string, unknown>
	for (const name of [noun, formula, list]) {
		if (typeof name === 'string' && !name.startsWith('#'))
			into.add(`!${name.split(/[.#]/)[0]}`)
	}
	if (typeof predicate === 'string')
		into.add(`?${predicate}`)
	Object.values(value)
		.forEach(item => mentions(item, into))
	return into
}

/**
 * 改寫一份通過型別檢查的定義；節點數或深度超過上限時丟出 {@link OpenSetLimit}。`dependencies` 是作者寫的定義的依賴圖，`used` 是每個性質用到的名詞。
 */
export function openDefinition(definition: ExpressionDefinition, limits: Readonly<ExpressionLimits>, dependencies: ExpressionDependencies, used: ReadonlyMap<string, readonly string[]>): OpenedDefinition {
	const origins = new Map<object, Origin>()
	const measured = new Map<object, readonly [number, number]>()
	const maxNodes = limits.maxNodes * NODES_FACTOR
	const maxDepth = limits.maxDepth * DEPTH_FACTOR
	const sources = new WeakMap<object, SetSource>()
	const followed = new WeakMap<object, (keys: readonly string[]) => SetSource>()
	let built = 0
	let total = 0
	let aliases = 0
	/** 目前的根有沒有用到這種集合。 */
	let touched = false

	function measure(value: unknown): readonly [number, number] {
		if (typeof value !== 'object' || value === null)
			return [0, 0]
		const known = measured.get(value)
		if (known)
			return known
		let [size, depth] = [0, 0]
		for (const item of Object.values(value)) {
			const [inner, deep] = measure(item)
			size += inner
			depth = Math.max(depth, deep)
		}
		return [size, depth]
	}
	function made<T extends object>(value: T, path: SourcePath, exact = false): T {
		const [size, depth] = measure(value)
		if (size + 1 > maxNodes || depth + 1 > maxDepth || ++built > maxNodes)
			throw new OpenSetLimit()
		measured.set(value, [size + 1, depth + 1])
		origins.set(value, { path, exact })
		return value
	}
	/** 放進定義裡的一個根。 */
	function root<T>(value: T): T {
		total += measure(value)[0]
		if (total > maxNodes)
			throw new OpenSetLimit()
		return value
	}
	const fresh = (): string => `@${++aliases}`

	// 小的運算式。
	const givenAt = (path: SourcePath): ExpressionNode => made({ literal: { type: 'enum', value: GIVEN } }, path)
	const yesAt = (path: SourcePath): ExpressionNode => made({ literal: { type: 'boolean', value: true } } as ExpressionNode, path)
	const constant = (value: boolean, path: SourcePath): ExpressionPredicate => made({ op: 'eq', args: [yesAt(path), made({ literal: { type: 'boolean', value } } as ExpressionNode, path)] } as ExpressionPredicate, path)
	const real = (condition: Condition, path: SourcePath): ExpressionPredicate => typeof condition === 'boolean' ? constant(condition, path) : condition
	const equal = (a: ExpressionNode, b: ExpressionNode, path: SourcePath): ExpressionPredicate => made({ op: 'eq', args: [a, b] } as ExpressionPredicate, path)
	const present = (node: ExpressionNode, path: SourcePath): ExpressionPredicate => made({ op: 'isPresent', args: [node] }, path)
	const numeral = (value: number, path: SourcePath): ExpressionNode => made({ literal: { type: 'integer', value: String(value) } }, path)
	function combined(op: 'all' | 'any', conditions: readonly Condition[], path: SourcePath): Condition {
		const settled = op === 'any'
		if (conditions.includes(settled))
			return settled
		const open = conditions.filter((item): item is ExpressionPredicate => typeof item !== 'boolean')
		return open.length === 0 ? !settled : open.length === 1 ? open[0]! : made({ op, args: open } as ExpressionPredicate, path)
	}
	const allOf = (path: SourcePath, ...conditions: readonly Condition[]): Condition => combined('all', conditions, path)
	const anyOf = (path: SourcePath, ...conditions: readonly Condition[]): Condition => combined('any', conditions, path)
	const not = (condition: Condition, path: SourcePath): Condition => typeof condition === 'boolean' ? !condition : made({ op: 'not', args: [condition] } as ExpressionPredicate, path)
	/** 每一個都要有值，否則求不出值；都有值時成立。 */
	function passes(needs: readonly ExpressionNode[], path: SourcePath): Condition {
		return needs.length === 0 || equal(made({ op: 'checked', needs, arg: yesAt(path), certain: true } as ExpressionNode, path), yesAt(path), path)
	}
	/** 每一個都要有值，再看 `holds`；`holds` 不看就知道時照樣要求。 */
	function guarded(needs: readonly ExpressionNode[], holds: Condition, path: SourcePath): ExpressionPredicate {
		const first = passes(needs, path)
		return first === true ? real(holds, path) : holds === true ? first as ExpressionPredicate : made({ op: 'all', args: [first as ExpressionPredicate, real(holds, path)] }, path)
	}
	/** 這幾個集合要有值；一定求得出值的不用問。 */
	const required = (items: readonly SetSource[]): readonly ExpressionNode[] => items.filter(item => !item.certain)
		.map(item => item.given())

	// 讀清單。
	const itemOf = (alias: string, path: SourcePath): ExpressionNode => made({ field: ITEM, of: alias }, path)
	const perItem = (op: 'exists' | 'forall', reads: Reads, alias: string, holds: Condition, path: SourcePath): ExpressionPredicate => made({ op, ...reads, as: alias, holds: real(holds, path) } as ExpressionPredicate, path)

	/** `value` 在不在集合裡。沒有值的集合裡什麼都沒有。 */
	function member(set: SetSource, value: ExpressionNode): Condition {
		const { path } = set
		switch (set.kind) {
			case 'absent':
				return false
			case 'values':
				if (set.values.length === 0)
					return false
				// text 沒有 `in`。
				return 'literal' in set.values[0]! && set.values[0].literal.type === 'text'
					? anyOf(path, ...set.values.map(item => equal(value, item, path)))
					: made({ op: 'in', args: [value, set.values] } as ExpressionPredicate, path)
			case 'list': {
				const alias = fresh()
				return perItem('exists', set.reads, alias, equal(itemOf(alias, path), value, path), path)
			}
			case 'choice':
				return anyOf(path, allOf(path, set.when, member(set.then, value)), allOf(path, not(set.when, path), member(set.otherwise, value)))
			case 'pair': {
				const [a, b] = set.args
				if (set.op === 'union')
					return anyOf(path, member(a, value), member(b, value))
				return allOf(path, member(a, value), set.op === 'intersect' ? member(b, value) : not(member(b, value), path))
			}
			case 'over': {
				const alias = fresh()
				const holds = allOf(path, set.guard?.(alias) ?? true, member(set.at(alias), value))
				return holds !== false && perItem('exists', set.reads, alias, holds, path)
			}
		}
	}
	/** 每一個值都符合 `holds`；同一個值可能問不只一次。 */
	function every(set: SetSource, holds: (value: ExpressionNode) => Condition): Condition {
		const { path } = set
		switch (set.kind) {
			case 'absent':
				return true
			case 'values':
				return allOf(path, ...set.values.map(holds))
			case 'list': {
				const alias = fresh()
				const each = holds(itemOf(alias, path))
				return each === true || perItem('forall', set.reads, alias, each, path)
			}
			case 'choice':
				return anyOf(path, allOf(path, set.when, every(set.then, holds)), allOf(path, not(set.when, path), every(set.otherwise, holds)))
			case 'pair': {
				const [a, b] = set.args
				if (set.op === 'union')
					return allOf(path, every(a, holds), every(b, holds))
				return every(a, value => anyOf(path, set.op === 'intersect' ? not(member(b, value), path) : member(b, value), holds(value)))
			}
			case 'over': {
				const alias = fresh()
				const each = anyOf(path, set.guard ? not(set.guard(alias), path) : false, every(set.at(alias), holds))
				return each === true || perItem('forall', set.reads, alias, each, path)
			}
		}
	}
	/** 有幾個不同的值符合 `where`。 */
	function count(set: SetSource, where: (value: ExpressionNode) => Condition): ExpressionNode {
		const { path } = set
		const plus = (a: ExpressionNode, b: ExpressionNode): ExpressionNode => made({ op: 'add', args: [a, b] }, path)
		switch (set.kind) {
			case 'absent':
				return numeral(0, path)
			case 'values': {
				const each = set.values.map(where)
				const known = numeral(each.filter(item => item === true).length, path)
				return each.filter((item): item is ExpressionPredicate => typeof item !== 'boolean')
					.reduce((sum, condition) => plus(sum, made({ op: 'if', condition, then: numeral(1, path), else: numeral(0, path) }, path)), known)
			}
			case 'list': {
				const alias = fresh()
				const kept = where(itemOf(alias, path))
				return made({ op: 'count', ...set.reads, ...(kept === true ? {} : { as: alias, where: real(kept, path) }) } as ExpressionNode, path)
			}
			case 'choice':
				return made({ op: 'if', condition: set.when, then: count(set.then, where), else: count(set.otherwise, where) }, path)
			case 'pair': {
				const [a, b] = set.args
				if (set.op === 'union')
					return plus(count(a, where), count(b, value => allOf(path, where(value), not(member(a, value), path))))
				return count(a, value => allOf(path, where(value), set.op === 'intersect' ? member(b, value) : not(member(b, value), path)))
			}
			case 'over': {
				const alias = fresh()
				// 同一個值在好幾筆裡時，算在位置最前面的那一筆。
				const before = (value: ExpressionNode): Condition => {
					if (set.single)
						return false
					const other = fresh()
					const earlier = made({ op: 'lt', args: [made({ position: other }, path), made({ position: alias }, path)] } as ExpressionPredicate, path)
					const found = allOf(path, earlier, set.guard?.(other) ?? true, member(set.at(other), value))
					return found !== false && perItem('exists', set.reads, other, found, path)
				}
				const guard = set.guard?.(alias) ?? true
				return made({ op: 'sum', ...set.reads, as: alias, of: count(set.at(alias), value => allOf(path, where(value), not(before(value), path))), ...(guard === true ? {} : { where: real(guard, path) }) } as ExpressionNode, path)
			}
		}
	}

	// 作者寫的運算式換成集合。
	const absentSet = (path: SourcePath): SetSource => ({ kind: 'absent', path, given: () => made({ absent: true }, path), certain: false, sure: false })
	const chosenSet = (path: SourcePath, when: ExpressionPredicate, then: SetSource, otherwise: SetSource, given: () => ExpressionNode, sure: boolean): SetSource => ({ kind: 'choice', path, when, then, otherwise, given, certain: false, sure })
	/** 可能沒有值的當成空的集合；讀沒有值的那一份清單是求不出值，所以要先問有沒有值。 */
	const orEmpty = (set: SetSource): SetSource => set.sure || set.kind === 'absent' ? set : { ...chosenSet(set.path, present(set.given(), set.path), set, absentSet(set.path), set.given, false), asks: true } as SetSource

	const nounList = (name: string, type: FieldType, follow: readonly string[]): string => isOpenSet(type) && type.optional ? `${name}.${SET}` : [name, ...follow].join('.')

	function fromNoun(name: string, follow: readonly string[], run: ExpressionRun | undefined, path: SourcePath): SetSource {
		const top = definition.nouns[name]!.type as FieldType
		const { type, passed } = walkRecord(top, follow) as { type: FieldType, passed: readonly unknown[] }
		const inside = isOpenSet(top) && top.optional ? [SET] : follow
		const natural = (): ExpressionNode => made({ noun: name, ...(run ? { run } : {}), ...(inside.length === 0 ? {} : { follow: inside }) }, path, true)
		return {
			kind: 'list',
			path,
			name: nounList(name, top, follow),
			reads: { list: inside.length === 0 ? name : { noun: name, follow: inside }, ...(run ? { run } : {}) },
			direct: true,
			natural: natural(),
			given: natural,
			certain: !mayLack(type) && passed.length === 0,
			sure: !mayLack(type),
		}
	}
	function fromFormula(name: string, follow: readonly string[], run: ExpressionRun | undefined, path: SourcePath): SetSource {
		const top = definition.formulas![name]!.type as FieldType
		const { type } = walkRecord(top, follow) as { type: FieldType }
		const mark = isOpenSet(top) && top.optional === true
		const natural = (): ExpressionNode => made({ formula: mark ? `${name}${GIVEN_MARK}` : name, ...(run ? { run } : {}), ...(follow.length === 0 ? {} : { follow }) }, path, true)
		return {
			kind: 'list',
			path,
			name: [name, ...follow].join('.'),
			formula: true,
			reads: { list: { formula: [name, ...follow].join('.') }, ...(run ? { run } : {}) },
			...(mark ? {} : { natural: natural() }),
			// 裡面的一份另外求，不看整筆求不求得出來、有沒有給。
			...(mark || follow.length > 0 ? {} : { direct: true }),
			given: natural,
			certain: false,
			sure: !mayLack(type),
		}
	}
	function fromField(node: Extract<ExpressionNode, { field: string }>, path: SourcePath, scope: Scope): SetSource {
		const source = readFrom(node, scope)
		const { segments, type } = walkFields(definition as DeepReadonly<ExpressionDefinition>, source, node.field, node.follow) as Extract<ReturnType<typeof walkFields>, { segments: unknown }>
		const natural = (): ExpressionNode => expression(node, path, scope)
		const { list, keys, passed } = segments.at(-1)!
		const leaf = (alias: string, own: () => ExpressionNode): ListLeaf & SourceBase => {
			const [field, ...follow] = keys as readonly [string, ...string[]]
			return {
				kind: 'list',
				path,
				name: [list, ...keys].join('.'),
				reads: { list: { field, of: alias, ...(follow.length === 0 ? {} : { follow }) } },
				pool: { owner: alias, from: list },
				direct: true,
				given: own,
				certain: !mayLack(type) && passed.length === 0,
				sure: !mayLack(type),
			}
		}
		if (segments.length === 1)
			return { ...leaf(source.alias, natural), natural: natural() }
		// 沿 ref 讀到別的一筆的集合：那份清單裡識別值相同的那一筆的。
		const refs = [node.field, ...node.follow ?? []].slice(0, -keys.length)
		const ref = (): ExpressionNode => expression({ field: refs[0]!, ...(node.of === undefined ? {} : { of: node.of }), ...(refs.length > 1 ? { follow: refs.slice(1) } : {}) }, path, scope)
		const identity = identityOf(listType(definition, list)!)!
		return {
			kind: 'over',
			path,
			name: list,
			reads: { list },
			single: true,
			guard: alias => equal(made({ field: identity, of: alias }, path), ref(), path),
			at: alias => leaf(alias, () => made({ field: keys[0]!, of: alias, ...(keys.length > 1 ? { follow: keys.slice(1) } : {}) }, path)),
			given: natural,
			certain: false,
			sure: !mayLack(type),
		}
	}

	/** 逐筆的運算讀的清單：作者寫的型別、展開之後的名稱，和改寫之後怎麼讀。`steady` 是一定讀得到。 */
	function operated(list: ExpressionListSource, scope: Scope): { readonly source: ItemSource, readonly reads: Reads, readonly steady: boolean } {
		const typed = (type: FieldType | undefined): DeepReadonly<ExpressionListType> => type as DeepReadonly<ExpressionListType>
		if (typeof list === 'string')
			// `edit` 新增的每一筆讀只有一筆的清單（edits.ts）。
			return { source: { name: list, type: listType(definition as DeepReadonly<ExpressionDefinition>, list)! }, reads: { list }, steady: true }
		if ('formula' in list)
			return { source: { name: list.formula, type: typed(definition.formulas![list.formula]!.type as FieldType) }, reads: { list }, steady: false }
		if ('field' in list) {
			const parent = readFrom(list, scope)
			const { segments, type } = walkFields(definition as DeepReadonly<ExpressionDefinition>, parent, list.field, list.follow) as Extract<ReturnType<typeof walkFields>, { segments: unknown }>
			return { source: { name: [parent.name, list.field, ...list.follow ?? []].join('.'), type: typed(type) }, reads: { list: { ...list, of: parent.alias } }, steady: !mayLack(type) && segments[0]!.passed.length === 0 }
		}
		const { type, passed } = walkRecord(definition.nouns[list.noun]!.type as FieldType, list.follow) as { type: FieldType, passed: readonly unknown[] }
		return { source: { name: [list.noun, ...list.follow].join('.'), type: typed(type) }, reads: { list }, steady: !mayLack(type) && passed.length === 0 }
	}

	/** 作者寫的、值是集合的運算式。 */
	function setOf(node: ExpressionNode, path: SourcePath, scope: Scope): SetSource {
		if ('literal' in node) {
			const { values, of } = node.literal as Extract<ExpressionLiteral, { type: 'set' }> & { of?: 'text' | 'integer' }
			// `-0` 就是 0：換成同一種寫法，和別的字面值合在一起時才認得出是同一個值。
			return { kind: 'values', path, values: values.map(value => made({ literal: { type: of ?? 'enum', value: of === 'integer' && value === '-0' ? '0' : value } }, path)), given: () => givenAt(path), certain: true, sure: true }
		}
		if ('absent' in node)
			return absentSet(path)
		touched = true
		if ('noun' in node)
			return fromNoun(node.noun, node.follow ?? [], node.run, path)
		if ('formula' in node)
			return fromFormula(node.formula, node.follow ?? [], node.run, path)
		if ('field' in node)
			return fromField(node, path, scope)
		if (!('op' in node))
			throw new Error('Internal error: a value that is not a set reached the set rewrite')
		switch (node.op) {
			case 'if': {
				const when = predicate(node.condition, [...path, 'condition'], scope)
				const [then, otherwise] = [setOf(node.then, [...path, 'then'], scope), setOf(node.else, [...path, 'else'], scope)]
				return chosenSet(path, when, then, otherwise, () => made({ op: 'if', condition: when, then: then.given(), else: otherwise.given() }, path, true), then.sure && otherwise.sure)
			}
			case 'coalesce': {
				const args = node.args.map((arg, index) => setOf(arg, [...path, 'args', index], scope))
				return firstSet(args, args.map(arg => () => present(arg.given(), path)), path, () => made({ op: 'coalesce', args: args.map(arg => arg.given()) }, path, true))
			}
			case 'union':
			case 'intersect':
			case 'difference': {
				const args = node.args.map((arg, index) => setOf(arg, [...path, 'args', index], scope)) as unknown as readonly [SetSource, SetSource]
				const needs = (): readonly ExpressionNode[] => required(args)
				return { kind: 'pair', path, op: node.op, args, given: () => made({ op: 'checked', needs: needs(), arg: givenAt(path), certain: true }, path, true), certain: args.every(arg => arg.certain), sure: true }
			}
			case 'unionOver': {
				const { source, reads, steady } = operated(node.list, scope)
				const at = (alias: string): SetSource => setOf(node.of, [...path, 'of'], entering<Entry>({ ...source, alias }, node, scope))
				const certain = at(fresh()).certain
				const given = (): ExpressionNode => {
					// 每一筆的集合都要有值；清單自己求不出值時也是。
					const alias = fresh()
					const all: ExpressionNode = certain
						? made({ op: 'count', ...reads } as ExpressionNode, path)
						: made({ op: 'if', condition: perItem('forall', reads, alias, passes(required([at(alias)]), path), path), then: givenAt(path), else: givenAt(path) }, path)
					return made({ op: 'checked', evaluated: [all], arg: givenAt(path) }, path)
				}
				return { kind: 'over', path, name: source.name, reads, at, given, certain: certain && steady, sure: true }
			}
			default:
				throw new Error(`Internal error: ${node.op} reached the set rewrite`)
		}
	}
	/** 第一個有值的；`given` 問每一個有沒有值。 */
	function firstSet(args: readonly SetSource[], given: readonly (() => ExpressionPredicate)[], path: SourcePath, whole: () => ExpressionNode): SetSource {
		const last = args.findIndex(arg => arg.sure)
		const used = last < 0 ? args : args.slice(0, last + 1)
		const start: SetSource = last < 0 ? absentSet(path) : used.at(-1)!
		const picked = (last < 0 ? used : used.slice(0, -1)).reduceRight<SetSource>((rest, arg, index) => chosenSet(path, given[index]!(), arg, rest, whole, false), start)
		// 後面的一定求不到時，前面的選擇也只看求到的那幾個。
		return { ...picked, given: whole, certain: used.length === 1 && picked.certain, sure: last >= 0 }
	}
	/** `record` 的運算式裡面、`keys` 那個位置的集合。 */
	function setAt(node: ExpressionNode, keys: readonly string[], path: SourcePath, scope: Scope): SetSource {
		if (keys.length === 0)
			return setOf(node, path, scope)
		if ('absent' in node)
			return absentSet(path)
		if ('record' in node) {
			const [key, ...rest] = keys as readonly [string, ...string[]]
			return Object.hasOwn(node.record, key) ? setAt(node.record[key]!, rest, [...path, 'record', key], scope) : absentSet(path)
		}
		if ('noun' in node || 'formula' in node || 'field' in node) {
			const at = (depth: number): typeof node => depth === 0 ? node : { ...node, follow: [...node.follow ?? [], ...keys.slice(0, depth)] }
			// 整筆或中間經過的一層沒有給時，裡面的集合也沒有；作者沒有自己往裡面讀，不是讀到沒有的值。
			return keys.reduceRight<SetSource>((inside, _, depth) => {
				const holder = at(depth)
				if (!mayLack(typeOf(holder, scope)!))
					return inside
				const given = (): ExpressionPredicate => present(expression(holder, path, scope), path)
				return chosenSet(path, given(), inside, absentSet(path), () => made({ op: 'if', condition: given(), then: inside.given(), else: made({ absent: true }, path) }, path), false)
			}, setOf(at(keys.length), path, scope))
		}
		if ('op' in node && node.op === 'if') {
			const when = predicate(node.condition, [...path, 'condition'], scope)
			const [then, otherwise] = [setAt(node.then, keys, [...path, 'then'], scope), setAt(node.else, keys, [...path, 'else'], scope)]
			return chosenSet(path, when, then, otherwise, () => made({ op: 'if', condition: when, then: then.given(), else: otherwise.given() }, path, true), then.sure && otherwise.sure)
		}
		if ('op' in node && node.op === 'coalesce') {
			// 選到哪一筆看整筆有沒有給。
			const args = node.args.map((arg, index) => setAt(arg, keys, [...path, 'args', index], scope))
			const given = node.args.map((arg, index) => () => present(whole(arg, shapeIn(arg, scope), [...path, 'args', index], scope, 'given'), path))
			const picked = args.reduceRight<SetSource>((rest, arg, index) => chosenSet(path, given[index]!(), arg, rest, () => made({ op: 'if', condition: given[index]!(), then: arg.given(), else: rest.given() }, path), false), absentSet(path))
			return picked
		}
		// 其他的（`collect`）裡面不會有這種集合（definition.ts），是沒有寫的欄位。
		return absentSet(path)
	}

	/** 名詞、公式、欄位讀到的型別（作者寫的）。 */
	function typeOf(node: ExpressionNode, scope: Scope): FieldType | undefined {
		if ('noun' in node)
			return (walkRecord(definition.nouns[node.noun]!.type as FieldType, node.follow ?? []) as { type: FieldType }).type
		if ('formula' in node)
			return (walkRecord(definition.formulas![node.formula]!.type as FieldType, node.follow ?? []) as { type: FieldType }).type
		return 'field' in node ? (walkFields(definition as DeepReadonly<ExpressionDefinition>, readFrom(node, scope), node.field, node.follow) as { type: FieldType }).type : undefined
	}
	/** 運算式的值哪裡有文字、整數或識別值的集合。 */
	function shapeIn(node: ExpressionNode, scope: Scope): Shape {
		const type = typeOf(node, scope)
		if (type)
			return shapeOf(type)
		if ('literal' in node)
			return node.literal.type === 'set' && 'of' in node.literal && node.literal.values.length > 0 ? 'open' : undefined
		if ('record' in node) {
			const fields = Object.entries(node.record)
				.flatMap(([key, value]) => {
					const shape = shapeIn(value, scope)
					return shape ? [[key, shape] as const] : []
				})
			return fields.length === 0 ? undefined : { fields: Object.fromEntries(fields) }
		}
		if (!('op' in node))
			return undefined
		switch (node.op) {
			case 'if':
				return joined(shapeIn(node.then, scope), shapeIn(node.else, scope))
			case 'coalesce':
			case 'union':
			case 'intersect':
			case 'difference':
				return (node.args as readonly ExpressionNode[]).map(arg => shapeIn(arg, scope))
					.reduce(joined, undefined)
			case 'unionOver': {
				const { source } = operated(node.list, scope)
				return shapeIn(node.of, entering<Entry>({ ...source, alias: '' }, node, scope))
			}
			default:
				return undefined
		}
	}
	const isOpen = (node: ExpressionNode, scope: Scope): boolean => shapeIn(node, scope) === 'open'
	/** 只由寫出來的空集合組成，而且有一個寫成文字或整數的：裡面找的值不一定是 enum。 */
	function isBlank(node: ExpressionNode): boolean {
		const blanks = (part: ExpressionNode): readonly boolean[] => {
			if ('literal' in part)
				return [part.literal.type === 'set' && part.literal.values.length === 0]
			if (!('op' in part))
				return ['absent' in part]
			switch (part.op) {
				case 'if': return [part.then, part.else].flatMap(blanks)
				case 'coalesce':
				case 'union':
				case 'intersect':
				case 'difference': return (part.args as readonly ExpressionNode[]).flatMap(blanks)
				case 'unionOver': return blanks(part.of)
				default: return [false]
			}
		}
		return blanks(node)
			.every(Boolean)
	}

	/**
	 * 裡面可能有集合的運算式（`record`，或就是集合）。集合的值怎麼寫看 `mode`：`given` 只看有沒有值，`value` 是可以整份比的值，函式是呼叫端給的清單公式。
	 */
	type Mode = 'given' | 'value' | ((set: SetSource, keys: readonly string[]) => ExpressionNode)
	function whole(node: ExpressionNode, shape: Shape, path: SourcePath, scope: Scope, mode: Mode, keys: readonly string[] = []): ExpressionNode {
		if (!shape)
			return expression(node, path, scope)
		touched = true
		if ('record' in node) {
			const fields = shape === 'open' ? {} : shape.fields
			return made({ record: Object.fromEntries(Object.entries(node.record)
				.map(([key, value]) => [key, whole(value, Object.hasOwn(fields, key) ? fields[key] : undefined, [...path, 'record', key], scope, mode, [...keys, key])])) }, path, true)
		}
		if ('absent' in node || (shape !== 'open' && ('noun' in node || 'formula' in node || 'field' in node)))
			return expression(node, path, scope)
		if (shape !== 'open' && 'op' in node && node.op === 'if')
			return made({ ...node, condition: predicate(node.condition, [...path, 'condition'], scope), then: whole(node.then, shape, [...path, 'then'], scope, mode, keys), else: whole(node.else, shape, [...path, 'else'], scope, mode, keys) }, path, true)
		if (shape !== 'open' && 'op' in node && node.op === 'coalesce')
			return made({ op: 'coalesce', args: node.args.map((arg, index) => whole(arg, shape, [...path, 'args', index], scope, mode, keys)) }, path, true)
		if (shape !== 'open')
			return expression(node, path, scope)
		const set = setOf(node, path, scope)
		if (mode === 'given')
			return set.given()
		if (set.kind === 'list' && set.natural)
			return set.natural
		if (typeof mode === 'function')
			return mode(set, keys)
		const open = made({ op: '#open', given: set.given() }, path) as unknown as ExpressionNode
		sources.set(open, set)
		return open
	}

	/** 作者寫的運算式，值不是集合。逐筆的運算都換成新的代號，展開之後才不會和外面的相同。 */
	function expression(node: ExpressionNode, path: SourcePath, scope: Scope): ExpressionNode {
		if ('literal' in node && node.literal.type === 'set' && 'of' in node.literal) {
			// 走到這裡的只有空的，和誰都可以一起算；旁邊可能是 enum 值的集合，寫成那一種。
			touched = true
			return made({ literal: { type: 'set', values: [] } }, path, true)
		}
		if ('literal' in node || 'absent' in node)
			return made({ ...node }, path, true)
		if ('noun' in node || 'formula' in node) {
			touched ||= holdsOpenSetType(typeOf(node, scope)!)
			return made({ ...node }, path, true)
		}
		if ('field' in node) {
			const source = readFrom(node, scope)
			const { segments, type } = walkFields(definition as DeepReadonly<ExpressionDefinition>, source, node.field, node.follow) as Extract<ReturnType<typeof walkFields>, { segments: unknown }>
			const read = made({ ...node, of: source.alias }, path, true)
			if (holdsOpenSetType(type)) {
				touched = true
				if (segments.length > 1 && !isOpenSet(type))
					followed.set(read, keys => fromField({ ...node, follow: [...node.follow!, ...keys] }, path, scope))
			}
			return read
		}
		if ('position' in node)
			return made({ position: reachedFrom({ of: node.position }, scope).item.alias }, path, true)
		if ('record' in node) {
			const shape = shapeIn(node, scope)
			return shape
				? whole(node, shape, path, scope, 'given')
				: made({ record: Object.fromEntries(Object.entries(node.record)
						.map(([key, value]) => [key, expression(value, [...path, 'record', key], scope)])) }, path, true)
		}
		switch (node.op) {
			case 'checked':
			case 'concat':
				throw new Error(`Internal error: ${node.op} reached the set rewrite`)
			case 'round':
			case 'foldCase':
				return made({ ...node, arg: expression(node.arg, [...path, 'arg'], scope) }, path, true)
			case 'count': {
				if (!('arg' in node)) {
					const { operator, inner } = into(node, scope)
					return made({ ...node, ...operator, ...(node.where ? { where: predicate(node.where, [...path, 'where'], inner) } : {}) }, path, true)
				}
				if (!isOpen(node.arg, scope))
					return made({ ...node, arg: expression(node.arg, [...path, 'arg'], scope) }, path, true)
				touched = true
				const set = setOf(node.arg, [...path, 'arg'], scope)
				const needs = required([set])
				const size = count(set, () => true)
				return needs.length === 0 ? size : made({ op: 'checked', needs, arg: size, certain: true }, path)
			}
			case 'sum': {
				const { operator, inner } = into(node, scope)
				return made({ ...node, ...operator, of: expression(node.of, [...path, 'of'], inner), ...(node.where ? { where: predicate(node.where, [...path, 'where'], inner) } : {}) }, path, true)
			}
			case 'unionOver':
			case 'intersectOver': {
				const { operator, inner } = into(node, scope)
				return made({ ...node, ...operator, of: expression(node.of, [...path, 'of'], inner) }, path, true)
			}
			case 'collect':
				return collect(node, path, scope)
			case 'if':
			case 'coalesce': {
				const shape = shapeIn(node, scope)
				if (shape)
					return whole(node, shape, path, scope, 'given')
				return node.op === 'if'
					? made({ ...node, condition: predicate(node.condition, [...path, 'condition'], scope), then: expression(node.then, [...path, 'then'], scope), else: expression(node.else, [...path, 'else'], scope) }, path, true)
					: made({ ...node, args: node.args.map((arg, index) => expression(arg, [...path, 'args', index], scope)) }, path, true)
			}
			default:
				return made({ ...node, args: node.args.map((arg, index) => expression(arg, [...path, 'args', index], scope)) } as unknown as ExpressionNode, path, true)
		}
	}
	/** 進到逐筆的運算的一筆裡面，換上新的代號。 */
	function into(node: { readonly list: ExpressionListSource, readonly as?: string }, scope: Scope): { readonly operator: Reads & { readonly as: string }, readonly inner: Scope } {
		const { source, reads } = operated(node.list, scope)
		const alias = fresh()
		return { operator: { ...reads, as: alias }, inner: entering<Entry>({ ...source, alias }, node, scope) }
	}
	function collect(node: ExpressionCollect, path: SourcePath, scope: Scope): ExpressionCollect {
		const { operator, inner } = into(node, scope)
		return made({
			...node,
			...operator,
			...(node.where ? { where: predicate(node.where, [...path, 'where'], inner) } : {}),
			...(node.orderBy ? { orderBy: node.orderBy.map((key, index) => ({ ...key, by: expression(key.by, [...path, 'orderBy', index, 'by'], inner) })) } : {}),
			...(node.limit ? { limit: expression(node.limit, [...path, 'limit'], scope) } : {}),
			...(node.of ? { of: expression(node.of, [...path, 'of'], inner) } : {}),
		}, path, true)
	}

	/** 一定求得出值的運算元：字面值、必填的名詞和欄位。 */
	function steady(node: ExpressionNode, scope: Scope): boolean {
		if ('literal' in node)
			return true
		if ('noun' in node)
			return !node.follow && !mayLack(typeOf(node, scope)!)
		if (!('field' in node))
			return false
		const { segments, type } = walkFields(definition as DeepReadonly<ExpressionDefinition>, readFrom(node, scope), node.field, node.follow) as Extract<ReturnType<typeof walkFields>, { segments: unknown }>
		return segments.length === 1 && segments[0]!.passed.length === 0 && !mayLack(type)
	}

	function predicate(node: ExpressionPredicate, path: SourcePath, scope: Scope): ExpressionPredicate {
		if ('predicate' in node)
			return made({ ...node }, path, true)
		switch (node.op) {
			case 'all':
			case 'any':
				return made({ op: node.op, args: node.args.map((arg, index) => predicate(arg, [...path, 'args', index], scope)) }, path, true)
			case 'not':
				return made({ op: 'not', args: [predicate(node.args[0], [...path, 'args', 0], scope)] }, path, true)
			case 'forall':
			case 'exists': {
				const { operator, inner } = into(node, scope)
				return made({ ...node, ...operator, holds: predicate(node.holds, [...path, 'holds'], inner) }, path, true)
			}
			case 'in':
				return made({ op: 'in', args: [expression(node.args[0], [...path, 'args', 0], scope), node.args[1].map((option, index) => expression(option, [...path, 'args', 1, index], scope))] }, path, true)
			case 'contains': {
				if (!isOpen(node.args[0], scope) && !isBlank(node.args[0]))
					break
				touched = true
				const set = setOf(node.args[0], [...path, 'args', 0], scope)
				const at: SourcePath = [...path, 'args', 1]
				const value = (): ExpressionNode => expression(node.args[1], at, scope)
				// 直接讀一份清單時，它求不出值或沒有給，逐筆的運算就求不出值。
				const needs = [...set.kind === 'list' && set.direct ? [] : required([set]), ...steady(node.args[1], scope) ? [] : [value()]]
				return guarded(needs, member(set, value()), path)
			}
			case 'subset': {
				const [left, right] = node.args
				if (!isOpen(left, scope) && !isOpen(right, scope))
					break
				touched = true
				const [a, b] = [setOf(left, [...path, 'args', 0], scope), setOf(right, [...path, 'args', 1], scope)]
				return guarded(required([a, b]), every(a, value => member(b, value)), path)
			}
			case 'isEmpty': {
				if (!isOpen(node.args[0], scope))
					break
				touched = true
				const set = setOf(node.args[0], [...path, 'args', 0], scope)
				if (set.kind === 'list' && set.direct)
					return equal(count(set, () => true), numeral(0, path), path)
				return guarded(required([set]), every(set, () => false), path)
			}
			case 'isPresent': {
				const shape = shapeIn(node.args[0], scope)
				if (shape)
					touched = true
				return made({ op: 'isPresent', args: [whole(node.args[0], shape, [...path, 'args', 0], scope, 'given')] }, path, true)
			}
			case 'eq':
			case 'neq': {
				const shape = joined(shapeIn(node.args[0], scope), shapeIn(node.args[1], scope))
				if (!shape)
					break
				return made({ op: node.op, args: [whole(node.args[0], shape, [...path, 'args', 0], scope, 'value'), whole(node.args[1], shape, [...path, 'args', 1], scope, 'value')] }, path, true)
			}
			default:
		}
		return made({ ...node, args: (node as { args: readonly ExpressionNode[] }).args.map((arg, index) => expression(arg, [...path, 'args', index], scope)) } as unknown as ExpressionPredicate, path, true)
	}

	// 型別。
	function setList(type: OpenSetType): DeepReadonly<ExpressionListType> {
		const maxItems = setLimit(definition as DeepReadonly<ExpressionDefinition>, type, limits.maxListItems)
		return { type: 'list', fields: { [ITEM]: type.of as ExpressionFieldType }, identity: ITEM, ...(maxItems === undefined ? {} : { maxItems }) }
	}
	function typed(type: FieldType): FieldType {
		if (!holdsOpenSetType(type))
			return type
		if (isOpenSet(type))
			return { ...setList(type), ...(type.optional ? { optional: true } : {}), ...(type.onlyIf ? { onlyIf: type.onlyIf } : {}) }
		const { fields } = type as RecordType
		return { ...type, fields: Object.fromEntries(Object.entries(fields)
			.map(([key, field]) => [key, typed(field)])) } as FieldType
	}
	const dropped = new Map<string, readonly string[]>()
	/** 運算式裡寫出來的名詞，和寫出來的公式、Predicate 用到的名詞；`except` 是正在看的公式自己。沿 ref 讀到的清單沒有寫出名稱，不在裡面。 */
	function nounsIn(value: unknown, except?: string): ReadonlySet<string> {
		return new Set([...mentions(value)].flatMap((item): readonly string[] => {
			const name = item.slice(1)
			if (item.startsWith('?'))
				return dependencies.predicates[name]!.transitiveNouns
			return Object.hasOwn(definition.nouns, name) ? [name] : name === except ? [] : dependencies.formulas[name]!.transitiveNouns
		}))
	}
	/** 記下 `before`（作者寫的用到的名詞）裡、`after`（改寫之後的）沒有寫出來的。沿 ref 讀到、還在讀的清單也會記下，只是多讀一次。 */
	function compareNouns(key: string, before: Iterable<string>, after: readonly unknown[], except?: string): void {
		const kept = nounsIn(after, except)
		const lost = [...before].filter(name => !kept.has(name))
		if (lost.length > 0)
			dropped.set(key, [...new Set(lost)].sort())
	}
	const nouns: Record<string, ExpressionNoun> = {}
	for (const [name, noun] of Object.entries(definition.nouns)) {
		const type = noun.type as FieldType
		nouns[name] = { type: (isOpenSet(type) && type.optional ? { type: 'record', fields: { [SET]: typed(type) } } : typed(type)) as ExpressionNoun['type'] }
	}

	const formulas: Record<string, ExpressionFormula> = {}
	const added: Record<string, ExpressionDependencyEntry> = {}
	const parts = new Map<string, readonly string[]>()
	const rewritten = new Set<string>()
	/** 可能的一個值從哪裡來：一份清單的每一筆，或一個寫出來的值。 */
	type Candidate = { readonly name: string, readonly pool: boolean } | { readonly value: ExpressionNode }
	/**
	 * `chosen` 是不一定求得到的地方（`if` 沒有選到的一邊、空的清單的每一筆）：那裡的公式求不出值時整個集合還是求得出來，所以不能直接讀它，改用它自己的可能的值，全部來自輸入。
	 */
	function candidates(set: SetSource, chosen = false): readonly Candidate[] {
		switch (set.kind) {
			case 'absent':
				return []
			case 'values':
				return set.values.map(value => ({ value }))
			case 'list':
				return set.formula && chosen ? inputsOf(set.name) : [{ name: set.name, pool: set.pool !== undefined }]
			case 'choice':
				return [...candidates(set.then, chosen || !set.asks), ...candidates(set.otherwise, chosen || !set.asks)]
			case 'pair':
				return (set.op === 'union' ? set.args : [set.args[0]]).flatMap(arg => candidates(arg, chosen))
			case 'over':
				return candidates(set.at(fresh()), true)
		}
	}
	const known = new Map<string, readonly Candidate[]>()
	/** 同一份清單、同一個寫出來的值只留第一個。 */
	function distinct(all: readonly Candidate[]): readonly Candidate[] {
		const taken = new Set<string>()
		return all.filter((candidate) => {
			const key = 'name' in candidate ? candidate.name : JSON.stringify((candidate.value as { literal: unknown }).literal)
			const first = !taken.has(key)
			taken.add(key)
			return first
		})
	}
	/** 公式裡的一個集合（`f`、`f.tags`）可能的值，只從輸入的清單和寫出來的值來。 */
	function inputsOf(name: string): readonly Candidate[] {
		const found = known.get(name)
		if (found)
			return found
		const [formula, ...keys] = name.split('.') as [string, ...string[]]
		// 先去掉重複的才記下來：後面的公式可能讀它好幾次，不去掉的話一層公式就多一倍。
		const all = distinct(candidates(setAt(definition.formulas![formula]!.expression, keys, ['formulas', formula, 'expression'], undefined), true))
		known.set(name, all)
		return all
	}
	/** 那份清單裡的每一筆一定都在集合裡，不用再問。 */
	function covers(set: SetSource, name: string): boolean {
		if (set.kind === 'list')
			return set.name === name && !set.pool
		if (set.kind === 'pair')
			return set.op === 'union' && set.args.some(arg => covers(arg, name))
		if (set.kind !== 'over' || set.guard || typeof set.reads.list !== 'string')
			return false
		const alias = fresh()
		const inner = set.at(alias)
		return inner.kind === 'list' && inner.name === name && inner.pool?.owner === alias && inner.pool.from === set.name && inner.certain
	}
	/**
	 * 集合的內容寫成清單公式 `name`：可能的值一份一份接起來，每一份只留在集合裡、前面的份沒有、同一份前面也沒有的。`needs` 每一個都要有值，否則公式求不出值。
	 *
	 * 可能的值只有兩種來源：整份的清單（裡面的清單是全部的筆接成的那一份），和寫出來的值。所以每一個值都找得到，留不留下來由成員條件決定。
	 */
	function listed(name: string, type: ExpressionListType, set: SetSource, needs: readonly ExpressionNode[], owner: SourcePath, on: ExpressionDependencyEntry): void {
		const { path } = set
		const all = distinct(candidates(set))
		const each = all.flatMap((candidate, index): ExpressionCollect[] => {
			const alias = fresh()
			const value = (): ExpressionNode => 'name' in candidate ? itemOf(alias, path) : made({ ...candidate.value }, path)
			const before = all.slice(0, index)
				.flatMap((other): Condition[] => {
					// 寫出來的值已經去掉重複的。
					if (!('name' in other))
						return 'name' in candidate ? [equal(value(), made({ ...other.value }, path), path)] : []
					const found = fresh()
					return [perItem('exists', { list: other.name }, found, equal(itemOf(found, path), value(), path), path)]
				})
			if ('name' in candidate && candidate.pool) {
				const found = fresh()
				const owned = (of: string): ExpressionNode => made({ field: OWNER, of }, path)
				before.push(perItem('exists', { list: candidate.name }, found, allOf(path, equal(itemOf(found, path), value(), path), made({ op: 'lt', args: [owned(found), owned(alias)] } as ExpressionPredicate, path)), path))
			}
			const where = allOf(path, 'name' in candidate && covers(set, candidate.name) ? true : member(set, value()), ...before.map(item => not(item, path)))
			return where === false ? [] : [made({ op: 'collect', list: 'name' in candidate ? candidate.name : SINGLE, as: alias, ...(where === true ? {} : { where }), of: made({ record: { [ITEM]: value() } }, path) }, path)]
		})
		// 一個可能的值都沒有時還是要有一份，欄位才有型別；沒有一筆留下來。
		const collects = each.length > 0 ? each : [made({ op: 'collect', list: SINGLE, as: fresh(), where: constant(false, path), of: made({ record: { [ITEM]: made({ literal: sample(type) }, path) } }, path) } as ExpressionCollect, path)]
		const args = collects.map((item, index): ExpressionNode => index === 0 && needs.length > 0 ? made({ op: 'checked', needs, arg: item }, path) : item)
		formulas[name] = made({ type, expression: root(args.length === 1 ? args[0]! : made({ op: 'concat', args }, path)) }, owner)
		added[name] = on
	}
	/** 值的型別的任何一個字面值，只決定型別。 */
	function sample(type: ExpressionListType): ExpressionLiteral {
		const item = type.fields[ITEM] as ExpressionScalarType
		return item.type === 'enum' ? { type: 'enum', value: item.values[0]! } : item.type === 'integer' ? { type: 'integer', value: '0', ...(item.unit ? { unit: item.unit } : {}) } : { type: 'text', value: '' }
	}
	/** 清單公式的型別。`maxItems` 只有作者寫的才是公式的承諾。 */
	const resultType = (type: OpenSetType): ExpressionListType => ({ type: 'list', fields: { [ITEM]: elementType(definition as DeepReadonly<ExpressionDefinition>, type) }, ...(type.maxItems === undefined ? {} : { maxItems: type.maxItems }) })
	/** 求得出來就好，沒有值也可以。 */
	const evaluates = (set: SetSource): readonly ExpressionNode[] => set.certain ? [] : [made({ op: 'checked', evaluated: [set.given()], arg: givenAt(set.path) }, set.path)]

	for (const [name, formula] of Object.entries(definition.formulas ?? {})) {
		const path: SourcePath = ['formulas', name, 'expression']
		const type = formula.type as FieldType
		const own: SourcePath = ['formulas', name]
		const on = dependencies.formulas[name]!
		touched = false
		if (isOpenSet(type)) {
			rewritten.add(`formulas:${name}`)
			const set = setOf(formula.expression, path, undefined)
			if (!type.optional) {
				listed(name, resultType(type), set.sure ? set : orEmpty(set), set.sure ? required([set]) : [made({ op: 'checked', required: name, arg: set.given() }, own)], own, on)
				continue
			}
			listed(name, resultType(type), orEmpty(set), evaluates(set), own, on)
			const mark = `${name}${GIVEN_MARK}`
			const all = made({ op: 'count', list: { formula: name } } as ExpressionNode, path)
			const given = set.sure ? givenAt(path) : made({ op: 'if', condition: present(set.given(), path), then: givenAt(path), else: made({ absent: true }, path) } as ExpressionNode, path)
			formulas[mark] = made({ type: { type: 'enum', values: [GIVEN], optional: true }, expression: root(made({ op: 'checked', evaluated: [all], arg: given }, path)) }, own)
			parts.set(name, [mark, name])
			continue
		}
		if (isListType(type)) {
			const each = isConcat(formula.expression) ? formula.expression.args.map((arg, index) => collect(arg as ExpressionCollect, [...path, 'args', index], undefined)) : undefined
			const body: ExpressionNode = each ? made({ op: 'concat', args: each }, path, true) : collect(formula.expression as ExpressionCollect, path, undefined)
			formulas[name] = touched ? made({ type: formula.type, expression: root(body) }, own) : formula
			if (touched)
				rewritten.add(`formulas:${name}`)
			continue
		}
		const sets = setsIn(type)
		const body = whole(formula.expression, joined(shapeOf(type), shapeIn(formula.expression, undefined)), path, undefined, (set, keys) => {
			const list = made({ formula: [name, ...keys].join('.') }, set.path)
			return set.sure ? list : made({ op: 'if', condition: present(set.given(), set.path), then: list, else: made({ absent: true }, set.path) }, set.path)
		})
		if (!touched) {
			formulas[name] = formula
			continue
		}
		rewritten.add(`formulas:${name}`)
		formulas[name] = made({ type: typed(type) as ExpressionFormula['type'], expression: root(body) }, own)
		for (const [keys, item] of sets) {
			const set = setAt(formula.expression, keys, path, undefined)
			listed([name, ...keys].join('.'), resultType(item), orEmpty(set), evaluates(set), own, on)
		}
		if (sets.length > 0)
			parts.set(name, sets.map(([keys]) => [name, ...keys].join('.')))
	}

	const predicates: Record<string, ExpressionPredicateDefinition> = {}
	for (const [name, item] of Object.entries(definition.predicates ?? {})) {
		touched = false
		const body = predicate(item.predicate, ['predicates', name, 'predicate'], undefined)
		predicates[name] = touched ? made({ predicate: root(body) }, ['predicates', name]) : item
		if (touched)
			rewritten.add(`predicates:${name}`)
	}

	for (const name of Object.keys(definition.formulas ?? {})) {
		// 只看運算式：型別裡 ref 指到的清單不是輸入。
		if (rewritten.has(`formulas:${name}`))
			compareNouns(`formulas:${name}`, dependencies.formulas[name]!.transitiveNouns, [name, `${name}${GIVEN_MARK}`, ...parts.get(name) ?? []].map(part => formulas[part]?.expression), name)
	}
	for (const name of Object.keys(definition.predicates ?? {})) {
		if (rewritten.has(`predicates:${name}`))
			compareNouns(`predicates:${name}`, dependencies.predicates[name]!.transitiveNouns, [predicates[name]])
	}

	const next = new Map<string, FollowUpLists>()
	const properties: Record<string, ExpressionProperty> = {}
	for (const [name, property] of Object.entries(definition.properties ?? {})) {
		const base: SourcePath = ['properties', name]
		touched = false
		const lists: Record<string, string> = {}
		const replaced: string[] = []
		const followUp: Record<string, ExpressionNode | ExpressionListMap> = {}
		for (const [noun, entry] of Object.entries(property.followUp ?? {})) {
			const path: SourcePath = [...base, 'followUp', noun]
			const type = definition.nouns[noun]!.type as FieldType
			if (isListType(type) && 'formula' in entry) {
				// 整份的新內容是清單公式（edits.ts），裡面的集合在那裡改寫。
				followUp[noun] = made({ ...entry }, path, true)
				// 裡面讀的名詞還在用，不能算成化簡掉的（`dropped`）；算錯不影響對錯，但會多寫沒有意義的條件，也改變抽到的樣本。
				replaced.push(entry.formula)
				continue
			}
			if (isListType(type)) {
				const map = entry as ExpressionListMap
				const alias = fresh()
				const inner = entering<Entry>({ name: noun, type, alias }, map, undefined)
				followUp[noun] = made({ ...map, as: alias, set: Object.fromEntries(Object.entries(map.set)
					.map(([field, value]) => [field, whole(value, joined(shapeOf(type.fields[field]!), shapeIn(value, inner)), [...path, 'set', field], inner, 'given')])) }, path, true)
				continue
			}
			const value = entry as ExpressionNode
			const sets = setsIn(type)
			for (const [keys, item] of sets) {
				touched = true
				const list = nounList(noun, type, keys)
				const set = setAt(value, keys, path, undefined)
				/** 必填的集合名詞自己沒有別的值可以回報求不出值、沒有值，由新的內容回報。 */
				const must = isOpenSet(type) && !type.optional
				if (keeps(set, list) && (!must || set.certain))
					continue
				const target = `${NEXT}${name}.${list}`
				lists[list] = target
				listed(target, resultType(item), orEmpty(set), must && !set.sure ? [set.given()] : evaluates(set), path, { nouns: [], formulas: [], predicates: [], transitiveNouns: [], transitiveFormulas: [], transitivePredicates: [] })
			}
			if (isOpenSet(type)) {
				if (type.optional) {
					followUp[noun] = made({ record: { [SET]: setOf(value, path, undefined)
						.given() } }, path)
				}
				continue
			}
			followUp[noun] = whole(value, joined(shapeOf(type), shapeIn(value, undefined)), path, undefined, 'given')
		}
		const assume = property.assume && predicate(property.assume, [...base, 'assume'], undefined)
		const holds = predicate(property.holds, [...base, 'holds'], undefined)
		if (!touched) {
			properties[name] = property
			continue
		}
		next.set(name, { lists, order: Object.keys(property.followUp ?? {}) })
		const rest = [...Object.values(lists), ...replaced]
			.map(list => formulas[list]!.expression)
		if (assume)
			compareNouns(`properties:${name}:assume`, nounsIn(property.assume), [assume])
		// 整個性質沒有寫出來的都算在 `holds`：性質用到的名詞是合在一起算的。
		const assumed = nounsIn(assume)
		compareNouns(`properties:${name}:holds`, [...nounsIn([property.followUp, property.holds]), ...used.get(name)!.filter(noun => !assumed.has(noun))], [followUp, holds, rest])
		for (const value of [assume, holds, ...Object.values(followUp)])
			root(value)
		properties[name] = made({ ...(assume ? { assume } : {}), ...(property.followUp ? { followUp } : {}), ...(property.sourceOnly ? { sourceOnly: property.sourceOnly } : {}), holds }, base)
	}
	/** `followUp` 沒有改內容：就是原本的那一份，或沒有值。 */
	function keeps(set: SetSource, list: string): boolean {
		return set.kind === 'absent' || (set.kind === 'list' && set.name === list && !set.reads.run) || (set.kind === 'choice' && keeps(set.then, list) && keeps(set.otherwise, list))
	}

	const opened: ExpressionDefinition = { nouns, formulas, predicates, ...(definition.properties ? { properties } : {}) }
	function locate(path: SourcePath, exact: boolean): { readonly path: SourcePath, readonly exact: boolean } {
		let at: unknown = opened
		let found: Origin & { readonly depth: number } = { path: [], exact: true, same: true, depth: 0 }
		for (const [index, segment] of path.entries()) {
			at = typeof at === 'object' && at !== null ? (at as Record<string | number, unknown>)[segment] : undefined
			const origin = typeof at === 'object' && at !== null ? origins.get(at) : undefined
			if (origin)
				found = { ...origin, depth: index + 1 }
		}
		const rest = path.slice(found.depth)
		return found.same ? { path: [...found.path, ...rest], exact } : { path: found.path, exact: exact && found.exact && rest.length === 0 }
	}
	return {
		definition: opened,
		dependencies: { ...dependencies, formulas: { ...dependencies.formulas, ...added } },
		next,
		parts,
		dropped,
		unchanged: key => !rewritten.has(key),
		locate,
		source: node => sources.get(node)!,
		followed: node => followed.get(node),
		same: (a, b, path) => real(allOf(path, every(a, value => member(b, value)), every(b, value => member(a, value))), path),
		listed: (reads, path) => ({ kind: 'list', path, name: reads.list, reads, given: () => givenAt(path), certain: true, sure: true }),
	}
}

// 輸入、結果和診斷換回作者寫的。

/** 作者寫的輸入換成中間的定義的：集合的陣列換成清單的每一筆。寫錯的照樣留著，由後面回報。 */
export function openInputs(definition: DeepReadonly<ExpressionDefinition>, raw: unknown): unknown {
	const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value)
	const convert = (type: FieldType, value: unknown): unknown => {
		if (!holdsOpenSetType(type) || value === UNKNOWN_VALUE)
			return value
		if (isOpenSet(type))
			return Array.isArray(value) ? value.map(item => ({ [ITEM]: item })) : value
		if (isListType(type))
			return Array.isArray(value) ? value.map(item => fields(type.fields as RecordType['fields'], item)) : value
		return fields((type as RecordType).fields, value)
	}
	function fields(types: RecordType['fields'], value: unknown): unknown {
		return isObject(value)
			? Object.fromEntries(Object.entries(value)
					.map(([key, item]) => [key, Object.hasOwn(types, key) ? convert(types[key]!, item) : item]))
			: value
	}
	if (!isObject(raw))
		return raw
	return Object.fromEntries(Object.entries(raw)
		.map(([name, value]) => {
			const type = Object.hasOwn(definition.nouns, name) ? definition.nouns[name]!.type as FieldType : undefined
			if (type && isOpenSet(type) && type.optional)
				return [name, value === null ? {} : { [SET]: convert(type, value) }]
			return [name, type ? convert(type, value) : value]
		}))
}

/** 集合的值固定的順序：文字照碼位，整數照大小，enum 照宣告的順序。 */
export function orderedValues(type: ExpressionScalarType, values: readonly string[]): readonly string[] {
	if (type.type === 'text')
		return [...values].sort(compareText)
	return type.type === 'enum' ? type.values.filter(value => values.includes(value)) : [...values].sort(compareDecimal)
}

/** {@link openInputs} 反過來。 */
export function closeInputs(definition: DeepReadonly<ExpressionDefinition>, inputs: ExpressionInputs): ExpressionInputs {
	const convert = (type: FieldType, value: unknown): unknown => {
		if (!holdsOpenSetType(type) || value === null || value === undefined || value === UNKNOWN_VALUE)
			return value
		if (isOpenSet(type)) {
			// 有一個值不知道，這個集合就不知道。
			if ((value as readonly Readonly<Record<string, unknown>>[]).some(item => item[ITEM] === UNKNOWN_VALUE))
				return UNKNOWN_VALUE
			return orderedValues(elementType(definition, type), (value as readonly Readonly<Record<string, string>>[]).map(item => item[ITEM]!))
		}
		if (isListType(type))
			return (value as readonly Readonly<Record<string, unknown>>[]).map(item => fields(type.fields as RecordType['fields'], item))
		return fields((type as RecordType).fields, value as Readonly<Record<string, unknown>>)
	}
	function fields(types: RecordType['fields'], value: Readonly<Record<string, unknown>>): unknown {
		return Object.fromEntries(Object.entries(value)
			.map(([key, item]) => [key, convert(types[key]!, item)]))
	}
	return Object.fromEntries(Object.entries(inputs)
		.map(([name, value]) => {
			const type = definition.nouns[name]!.type as FieldType
			if (isOpenSet(type) && type.optional)
				return [name, (value as unknown === UNKNOWN_VALUE ? value : convert(type, (value as Readonly<Record<string, unknown>>)[SET]) ?? null) as ExpressionInputValue]
			return [name, convert(type, value) as ExpressionInputValue]
		}))
}

/** 結果換回作者寫的型別：清單換成集合的值。 */
export function closeOutput(definition: DeepReadonly<ExpressionDefinition>, type: FieldType, value: ExpressionOutputValue): ExpressionOutputValue {
	if (value.type === 'absent' || !holdsOpenSetType(type))
		return value
	if (isOpenSet(type)) {
		const values = (value as Extract<ExpressionOutputValue, { type: 'list' }>).items.map(({ fields }) => (fields[ITEM] as { value: string }).value)
		return { type: 'set', values: orderedValues(elementType(definition, type), values) }
	}
	const fields = (types: RecordType['fields'], row: Extract<ExpressionOutputValue, { type: 'record' }>): Extract<ExpressionOutputValue, { type: 'record' }> => ({ type: 'record', fields: Object.fromEntries(Object.entries(row.fields)
		.map(([key, item]) => [key, closeOutput(definition, types[key]!, item)])) })
	return isListType(type)
		? { type: 'list', items: (value as Extract<ExpressionOutputValue, { type: 'list' }>).items.map(item => fields(type.fields as RecordType['fields'], item)) }
		: fields((type as RecordType).fields, value as Extract<ExpressionOutputValue, { type: 'record' }>)
}
export function closeResult(definition: DeepReadonly<ExpressionDefinition>, type: FieldType, result: ExpressionItemResult<ExpressionOutputValue>): ExpressionItemResult<ExpressionOutputValue> {
	return result.status === 'failed' ? result : { status: 'value', value: closeOutput(definition, type, result.value) }
}

/** 位置裡為了改寫另外加的欄位不列。 */
export function closePath(path: SourcePath): SourcePath {
	return path.filter(segment => segment !== ITEM && segment !== SET)
}
/** 訊息裡改寫之後的名稱換回來。 */
export function closeText(text: string): string {
	return text
		.replace(/The identity #item (.*) is also the identity of item (\d+); identities are unique in a list/, 'The value $1 is also value $2 of the set; the values of a set are different')
		.replace(/\.#set#(?:list|record)/g, '')
		.replace(/\.#(?:set|item)/g, '')
		.replace(/^Missing field #item$/, 'Missing value')
}
/** 沒有值的來源：改寫另外加的欄位不列。 */
export function closeSource(issue: ExpressionDiagnostic): ExpressionDiagnostic {
	const { absent } = issue
	if (!absent || !('follow' in absent) || !absent.follow)
		return issue
	const follow = closePath(absent.follow) as readonly string[]
	const { follow: _, ...rest } = absent
	return { ...issue, absent: { ...rest, ...(follow.length > 0 ? { follow } : {}) } as typeof absent }
}
