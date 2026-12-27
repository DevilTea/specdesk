// 把用到 `record` 的定義展開成純量的定義（D498 (3)）。求值、值域、證明、抽樣、分支和邊界只認得純量，都在展開之後的定義上算；結果由 recorded.ts 換回作者寫的。型別檢查在
// 作者寫的定義上做（definition.ts），通過之後才展開。
//
// 名稱（帶 `.`、`#` 的都不是合法的名稱，不會和作者寫的撞名）：
// - 名詞 `r` 的欄位是名詞 `r.a`、`r.c.d`；list 的 `record` 欄位是欄位 `response.status`。
// - 可以不給的 `record` 多一個標記 `r#record`（裡面的是 `r.c#record`）：只有一種值的 enum，有值就是那一筆有給。裡面的欄位用型別的 `within`、`tied` 記住受它限制。
// - 有 `onlyIf` 的欄位是可以沒有值的，型別留著 `onlyIf`，看的欄位換成展開之後的名稱（同一層的名詞、公式，或同一個 list 的欄位）。
// - 公式 `f` 每個欄位一個公式，加上 `f#body`（那一筆有沒有給）和 `f#record`。`f#record` 求得出值，就是整筆求得出值（每個欄位都求得出來、放得進宣告的型別，必填的都有值），有值
//   就是有給；讀 `f` 的任何欄位都先要它（內部的運算 `checked`）。
//
// - `record` 名詞裡的清單（`order` 的 `lines`）是 list 名詞 `order.lines`，逐筆的運算讀它。整份清單當成一個值時用代號：`order.lines#list` 是只有一種值的 enum，值是清單的名稱，有值就是有
//   給；公式裡的 `f.lines#list` 的值是選到的那一份。運算式不會改清單的內容，所以知道是哪一份就夠了，求完值再換成那一份的每一筆（recorded.ts）。
// - 清單公式 `f` 還是一個公式：型別的欄位和 list 名詞一樣展開，`of` 是展開之後每個欄位一個運算式的 `{ record }`（只有這裡留著 `record`），不管作者寫的是哪一種。讀它的運算寫 `list: "f"`，
//   和讀 list 名詞相同。
// - 兩份清單相不相同（`eq`、`neq`）看的是內容，換成巢狀的逐筆運算（{@link ListSource}）：求值、證明、抽樣都算同一個式子。
// - list 的每一筆裡面的清單，全部的筆接成一份，是 list 名詞 `orders.lines`，每一筆多一個欄位 `#owner`：屬於外面那一層的第幾筆（record-map.ts）。逐筆的運算讀某一筆裡面的那一份時寫
//   `within`。有沒有給是那一筆的欄位 `lines#list`。
//
// 一個 `record` 的運算式換成一個 {@link View}：每個欄位各是一個純量的運算式。`if` 每個欄位各寫一次；同一個運算式會在好幾個欄位裡重複出現，展開之後的節點數和深度都有上限。
import type { DeepReadonly, SourcePath } from '../core/types'
import type { Reach } from './lists'
import type { OpenedDefinition, SetSource } from './open-sets'
import type { FieldType, InnerListType, ItemSource, RecordType } from './records'
import type { ExpressionCollect, ExpressionDefinition, ExpressionDependencies, ExpressionFormula, ExpressionLimits, ExpressionListMap, ExpressionListSource, ExpressionListType, ExpressionNode, ExpressionNoun, ExpressionPairing, ExpressionPredicate, ExpressionPredicateDefinition, ExpressionProperty, ExpressionRefType, ExpressionRun, ExpressionScalarType, ExpressionWithinItem } from './types'
import { collectsOf, entering, identityOf, isConcat, isOrdered, listType, OWNER, reachedFrom, readFrom } from './lists'
import { isOpenNode, ITEM } from './open-sets'
import { alwaysAbsent, holdsList, isListType, isRecordType, listsIn, mayLack, notLowered, onlyIfOf, walkFields, walkRecord } from './records'

/** 標記的名稱結尾。 */
export const MARK = '#record'
/** 公式那一筆有沒有給。 */
export const BODY = '#body'
/** 整份清單的代號。 */
export const LIST = '#list'
const GIVEN = 'given'
const MARK_TYPE = Object.freeze({ type: 'enum', values: Object.freeze([GIVEN]) }) as ExpressionScalarType

/** 展開之後的節點數、深度最多是作者的上限的幾倍。 */
const NODES_FACTOR = 8
const DEPTH_FACTOR = 8

export class LoweringLimit extends Error {}

/** 展開之後的一個節點是從哪裡來的。`exact` 是作者寫的那個節點本身（`if` 可能有好幾份），不是為了展開另外加的。 */
export interface Origin {
	readonly path: SourcePath
	readonly exact: boolean
}

export interface LoweredDefinition {
	readonly definition: ExpressionDefinition
	readonly origins: ReadonlyMap<object, Origin>
	/** `record` 公式展開成的全部公式；第一個是 `f#record`。 */
	readonly parts: ReadonlyMap<string, readonly string[]>
	/** 可以不給的 `record` 裡必填的欄位的公式 → 外層有沒有給的公式（有給就一定要有值）。 */
	readonly tied: ReadonlyMap<string, string>
	/** 展開前後完全相同的公式和 Predicate（`formulas:<名稱>`、`predicates:<名稱>`）。 */
	readonly unchanged: ReadonlySet<string>
	/** 先改寫過文字、整數、識別值的集合（open-sets.ts）的定義：展開的是改寫之後的。 */
	readonly opened?: OpenedDefinition
}

/** 展開出來的一個名詞、欄位或公式：`keys` 是它在 `record` 裡的位置，`mark` 是可以不給的 `record` 的標記。 */
export interface Flat {
	readonly name: string
	readonly keys: readonly string[]
	readonly type: ExpressionScalarType | ExpressionRefType
	readonly mark: boolean
}

export function nameOf(base: string, keys: readonly string[]): string {
	return [base, ...keys].join('.')
}

/** 一個型別展開成的每一個純量，外層的在裡面的前面；不是 `record` 時就是它自己，清單是它的代號。`lists` 是代號可能的值，沒有寫時只有它自己。 */
export function flatten(base: string, type: FieldType, keys: readonly string[] = [], within?: string, lists?: readonly string[]): readonly Flat[] {
	const name = nameOf(base, keys)
	const condition = onlyIfOf(type)
	// 看的是同一筆的欄位：list 的一筆的欄位自己就是開頭。
	const lacking = { ...(mayLack(type) ? { optional: true } : {}), ...(condition ? { onlyIf: { [keys.length === 0 ? condition.key : nameOf(base, [...keys.slice(0, -1), condition.key])]: condition.values } } : {}) }
	if (!isRecordType(type))
		return [{ name: isListType(type) ? `${name}${LIST}` : name, keys, mark: false, type: { ...(isListType(type) ? { type: 'enum', values: lists ?? [name] } : type), ...lacking, ...(within === undefined ? {} : { optional: true, within, ...(mayLack(type) ? {} : { tied: true }) }) } as Flat['type'] }]
	const mark = `${name}${MARK}`
	return [
		...(mayLack(type) ? [{ name: mark, keys, mark: true, type: { ...MARK_TYPE, ...lacking, ...(within === undefined ? {} : { within }) } as ExpressionScalarType }] : []),
		...Object.entries(type.fields)
			.flatMap(([key, field]) => flatten(base, field, [...keys, key], mayLack(type) ? mark : within, lists)),
	]
}

/**
 * 一個運算式展開之後的樣子。
 * - `absent`：`{ absent: true }`，整筆或這個欄位沒有值。
 * - `scalar`：一個純量的運算式；放在 `record` 的位置時，是一定沒有值的 `if`。
 * - `record`：`given` 求得出值就是整筆求得出值，有值就是有給；`presence` 只回答有沒有給，不管每個欄位求不求得出來。`fields` 沒有列的欄位沒有值。
 *
 * `sure` 是外層那一筆有給時它一定有值；`fields` 的運算式要在外層那一筆有給、而且整筆求得出值時才有意義。`plain` 是例外：每個欄位各自求不出值就是整筆求不出值的原因，
 * 不用先問整筆（直接寫的 `{ record }`，和只從它們選的）。
 */
type View
	= | { readonly kind: 'absent' }
		| ScalarView
		| RecordView
interface ScalarView {
	readonly kind: 'scalar'
	readonly node: ExpressionNode
	readonly sure: boolean
	/** 一定有值，但是光看型別看不出來（可以不給的 `record` 裡必填的欄位）。 */
	readonly loose?: boolean
	readonly set?: boolean
	/** 整份清單：`node` 是它的代號，這裡是代號指的是哪一份。比兩份清單時才算，沒有比的定義不會多建節點。 */
	readonly lists?: () => ListSource
	/** 選到的可能是算出來的集合（{@link SetList}）：代號看不出是不是同一份。 */
	readonly computed?: boolean
}
/**
 * 整份清單的運算式選到哪一份（有值的時候）：`one` 是逐筆的運算怎麼讀它；`choice` 是照條件選，每一個的條件互相排斥，`when` 沒有條件是一定選它；`none` 是選到的沒有值。
 */
type ListSource
	= | { readonly kind: 'none' }
		| OneList
		| SetList
		| { readonly kind: 'choice', readonly options: readonly { readonly when: readonly ExpressionPredicate[], readonly from: ListSource }[] }
interface OneList {
	readonly kind: 'one'
	readonly type: DeepReadonly<ExpressionListType>
	readonly reads: { readonly list: string, readonly within?: ExpressionWithinItem, readonly run?: ExpressionRun }
}
/** 算出來的集合（open-sets.ts），不是現成的一份；`lower` 展開在它那裡寫的條件。 */
interface SetList { readonly kind: 'set', readonly source: SetSource, readonly lower: (condition: ExpressionPredicate) => ExpressionPredicate }
const NO_LIST: ListSource = Object.freeze({ kind: 'none' })
/** 作者沒有取代號的一筆，裡面比到它的清單時用的代號；比清單用的每一層是 `#1`、`#2`……。都不是合法的代號，不會和作者寫的撞名。 */
const UNNAMED = '#0'
interface RecordView {
	readonly kind: 'record'
	readonly given: ExpressionNode
	readonly presence: ExpressionNode
	readonly sure: boolean
	readonly plain?: boolean
	readonly fields: Fields
}
/** 一筆的每個欄位，用到才展開：只問有沒有給時不用替每個欄位建節點。 */
interface Fields {
	readonly keys: () => readonly string[]
	readonly get: (key: string) => View | undefined
}
function fieldsOf(keys: () => readonly string[], make: (key: string) => View | undefined): Fields {
	const known = new Map<string, View | undefined>()
	let all: readonly string[] | undefined
	return {
		keys: () => all ??= keys(),
		get: (key) => {
			if (!known.has(key))
				known.set(key, make(key))
			return known.get(key)
		},
	}
}
/** 走到的清單欄位是哪一份：`keys` 是從開頭走到它的欄位，`code` 是讀它的代號的運算式。 */
type ListsAt = (keys: readonly string[], type: InnerListType, code: ExpressionNode) => ListSource
const ABSENT: View = Object.freeze({ kind: 'absent' })

/** 裡面的一個欄位；整筆沒有值時欄位也沒有。 */
function pick(view: View, key: string): View {
	return view.kind === 'record' ? view.fields.get(key) ?? ABSENT : view
}

/** 整筆有給時，這個欄位一定有值。整筆一定沒有值時不用看。 */
function sureOf(view: View, key: string): boolean {
	if (view.kind !== 'record')
		return true
	const field = pick(view, key)
	return field.kind !== 'absent' && field.sure
}

/** 一定沒有值。 */
function never(view: View): boolean {
	return view.kind === 'absent' || (view.kind === 'scalar' && alwaysAbsent(view.node))
}

function isPlain(view: View): boolean {
	return view.kind !== 'record' || view.plain === true
}

function keysOf(views: readonly View[]): readonly string[] {
	return [...new Set(views.flatMap(view => view.kind === 'record' ? view.fields.keys() : []))]
}

/** 照 key 排的欄位。 */
function sortedEntries<T>(fields: Readonly<Record<string, T>>): readonly (readonly [string, T])[] {
	return Object.keys(fields)
		.sort()
		.map(key => [key, fields[key]!] as const)
}

/**
 * 展開一份通過型別檢查的定義；節點數或深度超過上限時丟出 {@link LoweringLimit}。`bySource` 這個 Predicate 裡的整份清單只比是不是同一份：同一份一定相同，不同份可能也相同，只給「證得出來就夠」的問題用
 * （mutants.ts）。`dependencies` 是作者寫的定義的依賴圖。
 */
export function lowerDefinition(definition: ExpressionDefinition, limits: Readonly<ExpressionLimits>, dependencies: ExpressionDependencies, bySource?: string, opened?: OpenedDefinition): LoweredDefinition {
	/** 正在展開比兩個集合另外寫的條件：來源都是那個比較。 */
	let written: SourcePath | undefined
	const origins = new Map<object, Origin>()
	/** 展開之後的名詞。 */
	const nouns: Record<string, ExpressionNoun> = {}
	/** 每個節點展開成樹之後的節點數和深度：同一個物件可以放在好幾個地方，每一處都算。 */
	const measured = new Map<object, readonly [number, number]>()
	const maxNodes = limits.maxNodes * NODES_FACTOR
	const maxDepth = limits.maxDepth * DEPTH_FACTOR
	let total = 0
	let built = 0
	let touched = false
	/** 作者沒有取代號、但是要從裡面讀的那幾筆。 */
	const unnamed = new Set<Reach<ItemSource>>()
	/** 正在展開 `bySource` 那個 Predicate。 */
	let sourceOnly = false
	/** 目前的性質的 `followUp` 改到的名詞，和讀到它們的清單公式。 */
	let changed: ReadonlySet<string> = new Set()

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
		if (size + 1 > maxNodes || depth + 1 > maxDepth)
			throw new LoweringLimit()
		// 建了沒有放進定義的也算：花的時間和記憶體才有上限。
		if (++built > maxNodes)
			throw new LoweringLimit()
		measured.set(value, [size + 1, depth + 1])
		origins.set(value, written ? { path: written, exact: false } : { path, exact })
		return value
	}
	/** 放進定義裡的一個根。 */
	function root<T>(value: T): T {
		total += measure(value)[0]
		if (total > maxNodes)
			throw new LoweringLimit()
		return value
	}

	const markAt = (path: SourcePath): ExpressionNode => made({ literal: { type: 'enum', value: GIVEN } }, path)
	const absentAt = (path: SourcePath): ExpressionNode => made({ absent: true }, path)
	const present = (node: ExpressionNode, path: SourcePath): ExpressionPredicate => made({ op: 'isPresent', args: [node] }, path)

	/** 有沒有值，不管 `record` 的欄位求不求得出來。 */
	function presenceOf(view: View, path: SourcePath): ExpressionNode {
		return view.kind === 'absent' ? absentAt(path) : view.kind === 'scalar' ? view.node : view.presence
	}
	/** 有沒有值；`record` 要整筆求得出值。 */
	function givenOf(view: View, path: SourcePath): ExpressionNode {
		return view.kind === 'record' ? view.given : presenceOf(view, path)
	}

	/**
	 * 讀存起來的一個（名詞、欄位或公式展開成的）；`read` 用展開之後的名稱讀，`lists` 是裡面的清單是哪一份。`optional` 是外層有可以不給的；`outer` 是這次讀的東西裡面，外層最近一個可以不給的有沒有給：必填的
	 * `record` 跟著它，否則整筆沒有值時裡面的還會算有給。
	 */
	function stored(base: string, type: FieldType, keys: readonly string[], path: SourcePath, read: (name: string) => ExpressionNode, lists: ListsAt, optional = false, outer?: ExpressionNode): ScalarView | RecordView {
		if (!isRecordType(type)) {
			const loose = optional && !mayLack(type)
			const node = read(`${nameOf(base, keys)}${isListType(type) ? LIST : ''}`)
			return { kind: 'scalar', node, sure: !mayLack(type), ...(loose ? { loose } : {}), ...(type.type === 'set' ? { set: true } : {}), ...(isListType(type) ? { lists: () => lists(keys, type, node) } : {}) }
		}
		const lacking = mayLack(type)
		const presence = lacking ? read(`${nameOf(base, keys)}${MARK}`) : outer ?? markAt(path)
		return {
			kind: 'record',
			given: presence,
			presence,
			sure: !lacking,
			fields: fieldsOf(() => Object.keys(type.fields), key => Object.hasOwn(type.fields, key)
				? stored(base, type.fields[key]!, [...keys, key], path, read, lists, optional || lacking, lacking ? presence : outer)
				: undefined),
		}
	}
	/** 經過的 `record` 都要有給（`needs`），否則是讀到沒有的值。 */
	function guarded(view: ScalarView | RecordView, needs: readonly ExpressionNode[], path: SourcePath): View {
		if (needs.length === 0)
			return view
		const guard = (arg: ExpressionNode, sure: boolean): ExpressionNode => made({ op: 'checked', needs, arg, ...(sure ? { certain: true } : {}) }, path)
		if (view.kind === 'scalar')
			return { kind: 'scalar', node: guard(view.node, view.sure), sure: view.sure, ...(view.set ? { set: true } : {}), ...(view.lists ? { lists: view.lists } : {}), ...(view.computed ? { computed: true } : {}) }
		const presence = guard(view.presence, view.sure)
		return { ...view, given: presence, presence }
	}

	/** 讀名詞或公式，`follow` 往 `record` 裡面走。 */
	function reference(kind: 'noun' | 'formula', name: string, follow: readonly string[] | undefined, run: ExpressionRun | undefined, path: SourcePath): View {
		const type = (kind === 'noun' ? definition.nouns[name]! : definition.formulas![name]!).type as FieldType
		const read = (target: string): ExpressionNode => {
			const node = made({ [kind]: target, ...(run ? { run } : {}) } as unknown as ExpressionNode, path, true)
			return kind === 'noun' && target.endsWith(LIST) ? made({ op: 'checked', reads: target.slice(0, -LIST.length), arg: node }, path) : node
		}
		if (isListType(type) && kind === 'formula') {
			touched = true
			// 集合的清單公式不會有重複的，比內容時可以當成有識別欄位。
			const from = oneList(name, Object.hasOwn(type.fields, ITEM) ? { ...type, identity: ITEM } : type, run)
			// 清單公式求不出值時，整份的比較也求不出值；和自己比、只有一邊時也一樣，所以另外問。
			const evaluated = [made({ op: 'count', ...from.reads } as ExpressionNode, path)]
			return { kind: 'scalar', node: made({ op: 'checked', evaluated, arg: made({ literal: { type: 'enum', value: name } }, path) }, path), sure: true, lists: () => from }
		}
		if (isListType(type)) {
			touched = true
			return { kind: 'scalar', node: made({ op: 'checked', reads: name, arg: made({ literal: { type: 'enum', value: name } }, path) }, path), sure: true, lists: () => oneList(name, type, run) }
		}
		const lists: ListsAt = kind === 'noun'
			? (keys, found) => oneList(nameOf(name, keys), found, run)
			: (keys, found, code) => {
					const names = listsOf({ formula: name, follow: keys })
					// 只可能是一份時不用問是哪一份。
					return { kind: 'choice', options: names.map(list => ({ when: names.length === 1 ? [] : [made({ op: 'eq', args: [code, made({ literal: { type: 'enum', value: list } }, path)] } as ExpressionPredicate, path)], from: oneList(list, found, run) })) }
				}
		if (!isRecordType(type))
			return stored(name, type, [], path, read, lists)
		touched = true
		const { type: found, passed } = walkRecord(type, follow ?? []) as { type: FieldType, passed: readonly (readonly string[])[] }
		const view = stored(name, found, follow ?? [], path, read, lists, passed.length > 0)
		const marks = passed.map(keys => read(`${nameOf(name, keys)}${MARK}`))
		if (kind === 'noun')
			return guarded(view, marks, path)
		// 公式的任何欄位都要整筆求得出值（`f#record`）；整筆可以不給時它就是標記。
		const whole = read(`${name}${MARK}`)
		if (!follow)
			return { ...view as RecordView, given: whole, presence: whole }
		return guarded(view, [whole, ...marks.slice(type.optional ? 1 : 0)], path)
	}

	/** `run` 只有改到這份清單時才有差別：沒有改到時兩組輸入的是同一份。清單裡面的清單不能改內容（definition.ts）。 */
	function oneList(list: string, type: DeepReadonly<ExpressionListType>, run?: ExpressionRun): OneList {
		return { kind: 'one', type, reads: { list, ...(run && changed.has(list) ? { run } : {}) } }
	}
	/** 清單的運算式可能是哪幾份：走過引用到的公式選的每一支。公式的引用鏈可能很長，不用遞迴。 */
	const listsKnown = new Map<string, readonly string[]>()
	function listsOf(start: { readonly formula: string, readonly follow: readonly string[] }): readonly string[] {
		const id = nameOf(start.formula, start.follow)
		const known = listsKnown.get(id)
		if (known)
			return known
		const found = new Set<string>()
		const seen = new Set<string>()
		const stack: (readonly [ExpressionNode, readonly string[]])[] = [[start, []]]
		while (stack.length > 0) {
			const [value, keys] = stack.pop()!
			if ('noun' in value) {
				found.add(nameOf(value.noun, [...value.follow ?? [], ...keys]))
			}
			else if ('formula' in value && definition.formulas![value.formula]!.type.type === 'list') {
				found.add(value.formula)
			}
			else if ('formula' in value) {
				const rest = [...value.follow ?? [], ...keys]
				const name = nameOf(value.formula, rest)
				if (!seen.has(name))
					stack.push([definition.formulas![value.formula]!.expression, rest])
				seen.add(name)
			}
			else if ('record' in value) {
				const [key, ...rest] = keys
				if (Object.hasOwn(value.record, key!))
					stack.push([value.record[key!]!, rest])
			}
			else if ('op' in value && value.op === 'if') {
				stack.push([value.then, keys], [value.else, keys])
			}
			else if ('op' in value && value.op === 'coalesce') {
				stack.push(...value.args.map(arg => [arg, keys] as const))
			}
		}
		const names = [...found].sort()
		listsKnown.set(id, names)
		return names
	}
	/** 一筆的代號；作者沒有取的補一個（{@link naming}）。 */
	function aliasOf(reach: Reach<ItemSource>): string {
		if (reach.as === undefined)
			unnamed.add(reach)
		return reach.as ?? UNNAMED
	}
	/** 裡面展開完才知道要不要補代號。 */
	const naming = (reach: Reach<ItemSource>): { readonly as?: string } => unnamed.has(reach) ? { as: UNNAMED } : {}

	/** 逐筆的運算讀的清單，和經過的、它自己有沒有給（`needs`，每一個都要有值）。 */
	function source(operator: { readonly list: ExpressionListSource, readonly as?: string, readonly run?: ExpressionRun }, path: SourcePath, outer: Reach<ItemSource> | undefined): { readonly list: Reach<ItemSource>, readonly reads: { readonly list: string, readonly within?: ExpressionWithinItem }, readonly needs: readonly ExpressionNode[] } {
		const { list } = operator
		// 改寫集合時寫的可能是展開之後的名稱（`order.tags`）、清單公式或只有一筆的那一份。
		if (typeof list === 'string')
			return { list: entering<ItemSource>({ name: list, type: listType(definition as DeepReadonly<ExpressionDefinition>, list) ?? nouns[list]!.type as ExpressionListType }, operator, outer), reads: { list }, needs: [] }
		const run = operator.run ? { run: operator.run } : {}
		touched = true
		if ('formula' in list)
			return { list: entering<ItemSource>({ name: list.formula, type: definition.formulas![list.formula]!.type as ExpressionListType }, operator, outer), reads: { list: list.formula }, needs: [] }
		if ('field' in list) {
			const parent = readFrom(list, outer)
			const { segments, type } = walkFields(definition as DeepReadonly<ExpressionDefinition>, parent, list.field, list.follow) as Extract<ReturnType<typeof walkFields>, { segments: unknown }>
			const of = list.of === undefined ? {} : { of: list.of }
			const { keys: within, passed } = segments[0]!
			const inside = within.join('.')
			const name = `${parent.name}.${inside}`
			const needs = [...passed.map(keys => `${keys.join('.')}${MARK}`), ...(mayLack(type) ? [`${inside}${LIST}`] : [])]
			return { list: entering<ItemSource>({ name, type: type as InnerListType }, operator, outer), reads: { list: name, within: of }, needs: needs.map(field => made({ field, ...of }, [...path, 'list'])) }
		}
		// 名詞、`record` 名詞裡的清單。
		const { type, passed } = walkRecord(definition.nouns[list.noun]!.type as FieldType, list.follow) as { type: InnerListType, passed: readonly (readonly string[])[] }
		const name = nameOf(list.noun, list.follow)
		const needs = [...passed.map(keys => `${nameOf(list.noun, keys)}${MARK}`), ...(mayLack(type) ? [`${name}${LIST}`] : [])]
		return { list: entering<ItemSource>({ name, type }, operator, outer), reads: { list: name }, needs: needs.map(noun => made({ noun, ...run }, [...path, 'list'])) }
	}

	/** 算出來的集合；它自己的條件在 `path` 展開。 */
	function setList(source: SetSource, path: SourcePath, reach: Reach<ItemSource> | undefined): SetList {
		return { kind: 'set', source, lower: (condition) => {
			const before = written
			written = path
			const found = predicate(condition, path, reach)
			written = before
			return found
		} }
	}

	/** `{ field, follow }`：每一段（換到另一個 list 之前）的欄位接成一個名稱。`outer` 是寫這個欄位的地方看得到的每一層。 */
	function field(value: Extract<ExpressionNode, { field: string }>, path: SourcePath, outer: Reach<ItemSource> | undefined): View {
		const reach = reachedFrom(value, outer)
		const list = reach.item
		const { segments, type } = walkFields(definition as DeepReadonly<ExpressionDefinition>, list, value.field, value.follow) as Extract<ReturnType<typeof walkFields>, { segments: unknown }>
		const names = segments.map(segment => segment.keys.join('.'))
		const read = (parts: readonly string[]): ExpressionNode => made({ field: parts[0]!, ...(value.of === undefined ? {} : { of: value.of }), ...(parts.length > 1 ? { follow: parts.slice(1) } : {}) }, path, true)
		touched ||= isRecordType(type) || isListType(type) || segments.some(segment => segment.keys.length > 1)
		// 純量自己就讀得到前面的 ref 有沒有值；`record` 必填時有沒有給是常數，要另外問。
		const needs = segments.flatMap((segment, at) => [
			...segment.passed.map(keys => read([...names.slice(0, at), `${keys.join('.')}${MARK}`])),
			...(isRecordType(type) && at < segments.length - 1 ? [read(names.slice(0, at + 1))] : []),
		])
		const { keys, passed } = segments.at(-1)!
		// 沿 ref 讀到的在別的一筆裡面，不能照這一筆的代號找；型別檢查不讓裡面的清單走到這裡（definition.ts），只有集合。
		// 比較的另一邊可能是更裡層的代號，所以條件照全部的層展開，不是只有 `of` 指的那一層。
		const far = opened?.followed(value)
		const lists: ListsAt = far ? at => setList(far(at.slice(keys.length - 1)), path, outer) : itemLists(list.name, keys[0]!, () => aliasOf(reach))
		return guarded(stored(keys[0]!, type, keys.slice(1), path, name => read([...names.slice(0, -1), name]), lists, passed.length > 0), needs, path)
	}

	/**
	 * 幾個運算式選一個（`if` 的兩支、`coalesce`）：有 `record` 時每個欄位各選一次。`scalar` 選純量，`presence` 選有沒有給，`given` 另外要選到的整筆求得出值。
	 */
	function chosen(views: readonly View[], path: SourcePath, sure: boolean, choose: { readonly field: (nodes: readonly ExpressionNode[]) => ExpressionNode, readonly whole: (nodes: readonly ExpressionNode[]) => ExpressionNode, readonly lists: (from: readonly ListSource[]) => ListSource }): ScalarView | RecordView {
		if (views.every(view => view.kind !== 'record')) {
			const scalars = views.filter((view): view is ScalarView => view.kind === 'scalar')
			return { kind: 'scalar', node: choose.field(views.map(view => presenceOf(view, path))), sure, ...(scalars.some(view => view.loose) ? { loose: true } : {}), ...(scalars.some(view => view.set) ? { set: true } : {}), ...(scalars.some(view => view.computed) ? { computed: true } : {}), ...(scalars.some(view => view.lists) ? { lists: () => choose.lists(views.map(view => view.kind === 'scalar' && view.lists ? view.lists() : NO_LIST)) } : {}) }
		}
		touched = true
		const fields = fieldsOf(() => keysOf(views), key => views.some(view => view.kind === 'record' && view.fields.get(key))
			? chosen(views.map(view => pick(view, key)), path, views.every(view => sureOf(view, key)), { ...choose, whole: choose.field })
			: undefined)
		return { kind: 'record', given: choose.whole(views.map(view => givenOf(view, path))), presence: choose.whole(views.map(view => presenceOf(view, path))), sure, plain: views.every(isPlain), fields }
	}
	const sureView = (view: View): boolean => view.kind !== 'absent' && view.sure

	function coalesce(value: Extract<ExpressionNode, { op: 'coalesce' }>, path: SourcePath, list: Reach<ItemSource> | undefined): View {
		const views = value.args.map((arg, index) => view(arg, [...path, 'args', index], list))
		const sure = views.some(sureView)
		const first = (nodes: readonly ExpressionNode[]): ExpressionNode => made({ op: 'coalesce', args: nodes }, path, true)
		/** 第一個有給的，後面的在前面都沒有給的時候才選。 */
		const firstList = (from: readonly ListSource[], given: (index: number) => ExpressionPredicate): ListSource => from.reduceRight((rest, item, index) =>
			({ kind: 'choice', options: [{ when: [given(index)], from: item }, { when: [made({ op: 'not', args: [given(index)] }, path)], from: rest }] }))
		if (views.every(item => item.kind !== 'record'))
			return chosen(views, path, sure, { field: first, whole: first, lists: from => firstList(from, index => present(presenceOf(views[index]!, path), path)) })
		// 選到哪一筆看整筆有沒有給，不是看每個欄位：前面那一筆有給、這個欄位沒有值時，不能拿後面那一筆的。
		const conditions = views.map(item => present(givenOf(item, path), path))
		const field = (nodes: readonly ExpressionNode[]): ExpressionNode => nodes.reduceRight((rest, node, index) => {
			// 一定有給的後面不會選到，不用留；但它沒有寫這個欄位、只有後面的有時要留著：全部沒有值的運算式沒有型別，必填的欄位沒有值是求值的事。
			const last = sureView(views[index]!) && (!alwaysAbsent(node) || alwaysAbsent(rest))
			return last ? node : made({ op: 'if', condition: conditions[index]!, then: node, else: rest }, path)
		})
		return chosen(views, path, sure, { field, whole: first, lists: from => firstList(from, index => conditions[index]!) })
	}

	/** 作者寫的運算式展開之後的樣子；`list` 是目前在逐筆求值的 list。 */
	function view(value: ExpressionNode, path: SourcePath, list: Reach<ItemSource> | undefined): View {
		if ('absent' in value)
			return ABSENT
		if ('noun' in value)
			return reference('noun', value.noun, value.follow, value.run, path)
		if ('formula' in value)
			return reference('formula', value.formula, value.follow, value.run, path)
		if ('field' in value)
			return field(value, path, list)
		if ('position' in value)
			return { kind: 'scalar', node: made({ ...value }, path, true), sure: true }
		if ('record' in value) {
			touched = true
			// 好幾個欄位都求不出值時算哪一個，看的是位置：照 key 排，和寫的順序無關。
			const written = new Map(sortedEntries(value.record)
				.map(([key, item]) => [key, view(item, [...path, 'record', key], list)] as const))
			const items = [...written.values()]
			const fields: Fields = { keys: () => Object.keys(value.record), get: key => written.get(key) }
			const evaluated = items.filter(item => item.kind !== 'absent')
				.map(item => givenOf(item, path))
			const presence = markAt(path)
			return { kind: 'record', presence, given: evaluated.length === 0 ? presence : made({ op: 'checked', evaluated, arg: presence }, path), sure: true, plain: items.every(isPlain), fields }
		}
		if ('op' in value && value.op === 'if') {
			const condition = predicate(value.condition, [...path, 'condition'], list)
			const branches = [view(value.then, [...path, 'then'], list), view(value.else, [...path, 'else'], list)]
			const choose = ([then, otherwise]: readonly ExpressionNode[]): ExpressionNode => made({ op: 'if', condition, then: then!, else: otherwise! }, path, true)
			return chosen(branches, path, branches.every(sureView), { field: choose, whole: choose, lists: ([then, otherwise]) => ({ kind: 'choice', options: [{ when: [condition], from: then! }, { when: [made({ op: 'not', args: [condition] }, path)], from: otherwise! }] }) })
		}
		if ('op' in value && value.op === 'coalesce')
			return coalesce(value, path, list)
		if ('op' in value && value.op === 'collect')
			return collected(value, path, list)
		if (isOpenNode(value)) {
			const from = opened!.source(value)
			return { kind: 'scalar', node: scalar(value.given, path, list), sure: from.sure, computed: true, lists: () => setList(from, path, list) }
		}
		if ('op' in value && value.op === 'checked') {
			const all = (key: 'evaluated' | 'needs'): { readonly [key: string]: readonly ExpressionNode[] } => value[key] ? { [key]: value[key].map((item, index) => givenOf(view(item, [...path, key, index], list), path)) } : {}
			const arg = view(value.arg, [...path, 'arg'], list)
			return { kind: 'scalar', node: made({ ...value, ...all('evaluated'), ...all('needs'), arg: presenceOf(arg, path) }, path), sure: value.certain === true || value.required !== undefined || sureView(arg) }
		}
		const isSet = 'literal' in value ? value.literal.type === 'set' : ['union', 'intersect', 'difference', 'unionOver', 'intersectOver'].includes(value.op)
		const node = made(computed(value, path, list), path, true)
		const needs = 'list' in value ? source(value, path, list).needs : []
		return { kind: 'scalar', node: needs.length === 0 ? node : made({ op: 'checked', needs, arg: node, certain: true }, path), sure: true, ...(isSet ? { set: true } : {}) }
	}

	/**
	 * `collect` 選到的那一筆：每個欄位各是一個 `collect`，只有 `of` 不同，選的都是同一筆（求值和證明只選一次）。並列時每個欄位各自看算出來的一不一樣，整筆求得出值（`given`）要每個欄位都定得下來。
	 */
	function collected(value: ExpressionCollect, path: SourcePath, list: Reach<ItemSource> | undefined): View {
		const { of, one } = collecting(value, path, list)
		const leaves: ExpressionNode[] = []
		const leaf = (node: ExpressionNode): ExpressionNode => {
			const taken = one(node)
			leaves.push(taken)
			return taken
		}
		// 一筆都沒有時欄位也沒有值，所以值域看不出來選到的那一筆一定有值（`loose`）。
		const take = (from: View): View => {
			if (from.kind === 'absent')
				return ABSENT
			if (from.kind === 'scalar')
				return { kind: 'scalar', node: leaf(from.node), sure: from.sure, loose: true, ...(from.set ? { set: true } : {}) }
			const presence = leaf(from.presence)
			const fields = new Map(from.fields.keys()
				.map(key => [key, take(from.fields.get(key) ?? ABSENT)] as const))
			return { kind: 'record', given: presence, presence, sure: from.sure, fields: { keys: () => [...fields.keys()], get: key => fields.get(key) } }
		}
		const taken = take(of)
		if (taken.kind !== 'record')
			return taken.kind === 'absent' ? { kind: 'scalar', node: one(absentAt(path)), sure: false } : { ...taken, sure: false }
		touched = true
		return { ...taken, given: made({ op: 'checked', evaluated: [one(givenOf(of, path)), ...leaves], arg: taken.presence }, path), sure: false }
	}
	/** `collect` 每一筆算出來的（`of`），和 `of` 換成一個運算式之後的整個 `collect`（`one`）。 */
	function collecting(value: ExpressionCollect, path: SourcePath, list: Reach<ItemSource> | undefined): { readonly of: View, readonly one: (node: ExpressionNode) => ExpressionNode } {
		const { list: items, reads, needs } = source(value, path, list)
		const where = value.where && predicate(value.where, [...path, 'where'], items)
		const orderBy = value.orderBy?.map((key, index) => ({ ...key, by: scalar(key.by, [...path, 'orderBy', index, 'by'], items) }))
		const limit = value.limit && scalar(value.limit, [...path, 'limit'], list)
		const of = value.of === undefined ? wholeItem(items, path) : view(value.of, [...path, 'of'], items)
		const { as, first, placed } = value
		return {
			of,
			one: (node) => {
				const taken = made({ op: 'collect', ...(as === undefined ? {} : { as }), ...reads, ...naming(items), ...(where ? { where } : {}), ...(orderBy ? { orderBy } : {}), ...(limit ? { limit } : {}), ...(first ? { first } : {}), ...(placed ? { placed } : {}), of: node } as ExpressionCollect, path, true)
				return needs.length === 0 ? taken : made({ op: 'checked', needs, arg: taken }, path)
			},
		}
	}
	/**
	 * 清單公式的一份 `collect`：`of` 是展開之後的每個欄位。必填的純量由求值時的型別檢查，其他的（整筆有沒有值、可以不給的 `record` 裡必填的欄位、`onlyIf`）由照 key 排第一個的欄位檢查；
	 * 不是直接寫的 `{ record }` 還要整筆求得出值。
	 */
	function listExpression(name: string, type: DeepReadonly<ExpressionListType>, value: ExpressionNode, path: SourcePath): ExpressionNode {
		touched = true
		if ('op' in value && value.op === 'checked') {
			const needs = (value.needs ?? []).map((item, index) => scalar(item, [...path, 'needs', index], undefined))
			const inside = listExpression(name, type, value.arg, [...path, 'arg'])
			// 清單公式的一份外面最多一層。
			const own = 'op' in inside && inside.op === 'checked' ? inside : undefined
			return made({ op: 'checked', needs: [...needs, ...own?.needs ?? []], arg: own?.arg ?? inside }, path)
		}
		return listCollect(name, type, value as ExpressionCollect, path)
	}
	function listCollect(name: string, type: DeepReadonly<ExpressionListType>, value: ExpressionCollect, path: SourcePath): ExpressionNode {
		const { of, one } = collecting(value, path, undefined)
		const at: SourcePath = [...path, ...(value.of === undefined ? [] : ['of'])]
		const checks = [
			...(sureView(of) ? [] : [required(name, presenceOf(of, at), at, undefined)]),
			...requirements(name, of, { type: 'record', fields: type.fields } as RecordType, at, undefined, true, (_, item) => presenceOf(item, at)),
		]
		const given = givenOf(of, at)
		const first = isPlain(of) || 'literal' in given ? [] : [given]
		const cells = flatFields(type)
			.map(({ base, flat }) => [flat.name, presenceOf(inner(of, [base, ...flat.keys]), at)] as const)
			.sort(([a], [b]) => a < b ? -1 : 1)
			.map(([key, arg], index) => [key, index === 0 ? staged(first, checks, arg, at) : arg] as const)
		return one(made({ record: Object.fromEntries(cells) }, at))
	}
	/** 清單的每個欄位展開之後的；`base` 是最外層的欄位。 */
	function flatFields(type: DeepReadonly<ExpressionListType>): readonly { readonly base: string, readonly flat: Flat }[] {
		return Object.entries(type.fields)
			.flatMap(([base, field]) => flatten(base, field as FieldType)
				.map(flat => ({ base, flat })))
	}
	/** 清單的一筆，寫成 `record`；型別檢查保證裡面沒有清單。 */
	function wholeItem(items: Reach<ItemSource>, path: SourcePath): RecordView {
		const presence = markAt(path)
		return { kind: 'record', given: presence, presence, sure: true, fields: fieldsOf(() => Object.keys(items.item.type.fields), key => Object.hasOwn(items.item.type.fields, key) ? field({ field: key }, path, items) : undefined) }
	}

	/** 純量的位置：型別檢查保證不是 `record`。 */
	function scalar(value: ExpressionNode, path: SourcePath, list: Reach<ItemSource> | undefined): ExpressionNode {
		const found = view(value, path, list)
		return found.kind === 'record' ? notLowered() : presenceOf(found, path)
	}

	/** 結果一定是純量、一定有值的運算：只展開運算元。 */
	function computed(value: Extract<ExpressionNode, { literal: unknown } | { op: unknown }>, path: SourcePath, list: Reach<ItemSource> | undefined): ExpressionNode {
		if ('literal' in value)
			return { ...value }
		switch (value.op) {
			case 'round':
			case 'foldCase':
				return { ...value, arg: scalar(value.arg, [...path, 'arg'], list) }
			case 'count': {
				if ('arg' in value)
					return { ...value, arg: scalar(value.arg, [...path, 'arg'], list) }
				const { list: items, reads } = source(value, path, list)
				return { ...value, ...reads, ...(value.where ? { where: predicate(value.where, [...path, 'where'], items) } : {}), ...naming(items) }
			}
			case 'sum': {
				const { list: items, reads } = source(value, path, list)
				return { ...value, ...reads, of: scalar(value.of, [...path, 'of'], items), ...(value.where ? { where: predicate(value.where, [...path, 'where'], items) } : {}), ...naming(items) }
			}
			case 'unionOver':
			case 'intersectOver': {
				const { list: items, reads } = source(value, path, list)
				return { ...value, ...reads, of: scalar(value.of, [...path, 'of'], items), ...naming(items) }
			}
			case 'checked':
			case 'if':
			case 'coalesce':
			case 'collect':
			case 'concat':
				return notLowered()
			default:
				return { ...value, args: value.args.map((arg, index) => scalar(arg, [...path, 'args', index], list)) } as ExpressionNode
		}
	}

	function predicate(value: ExpressionPredicate, path: SourcePath, list: Reach<ItemSource> | undefined): ExpressionPredicate {
		if ('predicate' in value)
			return made({ ...value }, path, true)
		switch (value.op) {
			case 'all':
			case 'any':
				return made({ op: value.op, args: value.args.map((arg, index) => predicate(arg, [...path, 'args', index], list)) }, path, true)
			case 'not':
				return made({ op: 'not', args: [predicate(value.args[0], [...path, 'args', 0], list)] }, path, true)
			case 'forall':
			case 'exists': {
				const { list: items, reads, needs } = source(value, path, list)
				const node = made({ ...value, ...reads, holds: predicate(value.holds, [...path, 'holds'], items), ...naming(items) }, path, true)
				return needs.length === 0 ? node : made({ op: 'all', args: [passes(needs, path), node] }, path)
			}
			case 'in':
				return made({ op: 'in', args: [scalar(value.args[0], [...path, 'args', 0], list), value.args[1].map((option, index) => scalar(option, [...path, 'args', 1, index], list))] }, path, true)
			case 'isPresent':
				return made({ op: 'isPresent', args: [givenOf(view(value.args[0], [...path, 'args', 0], list), path)] }, path, true)
			case 'eq':
			case 'neq': {
				const [a, b] = value.args.map((arg, index) => view(arg, [...path, 'args', index], list)) as [View, View]
				const whole = a.kind === 'scalar' && b.kind === 'scalar' && (!sourceOnly || a.computed || b.computed) && a.lists && b.lists
				if (a.kind !== 'record' && b.kind !== 'record' && !whole)
					return made({ op: value.op, args: [presenceOf(a, path), presenceOf(b, path)] }, path, true)
				touched = true
				const same = whole
					? made({ op: 'all', args: [passes([givenOf(a, path), givenOf(b, path)], path), ...sameLists(a as ScalarView, b as ScalarView, path)] } as ExpressionPredicate, path)
					: sameRecord(a, b, path)
				return value.op === 'eq' ? same : made({ op: 'not', args: [same] }, path)
			}
			default:
				return made({ ...value, args: value.args.map((arg, index) => scalar(arg, [...path, 'args', index], list)) } as unknown as ExpressionPredicate, path, true)
		}
	}

	/** 每一個都要有值，否則求不出值；都有值時成立。 */
	function passes(needs: readonly ExpressionNode[], path: SourcePath): ExpressionPredicate {
		const yes = made({ literal: { type: 'boolean', value: true } } as ExpressionNode, path)
		return made({ op: 'eq', args: [made({ op: 'checked', needs, arg: yes, certain: true } as ExpressionNode, path), yes] } as ExpressionPredicate, path)
	}

	/** 兩筆 `record` 相同：兩邊都要有給，而且整筆求得出值，否則求不出值；之後每個欄位相同，兩邊都沒有值也算相同。 */
	function sameRecord(a: View, b: View, path: SourcePath): ExpressionPredicate {
		return made({ op: 'all', args: [passes([givenOf(a, path), givenOf(b, path)], path), ...sameFields(a, b, path)] }, path)
	}
	/** `depth` 是外面已經有幾層比清單用的逐筆運算。 */
	function sameFields(a: View, b: View, path: SourcePath, depth = 0): readonly ExpressionPredicate[] {
		return keysOf([a, b])
			.flatMap(key => sameField(pick(a, key), sureOf(a, key), pick(b, key), sureOf(b, key), path, depth))
	}
	function sameField(a: View, sureA: boolean, b: View, sureB: boolean, path: SourcePath, depth: number): readonly ExpressionPredicate[] {
		const missing = (item: View): ExpressionPredicate => made({ op: 'not', args: [present(presenceOf(item, path), path)] }, path)
		// 一定沒有值的沒有型別，不能放進比較裡：只問另一邊是不是也沒有值。
		if (never(a) || never(b)) {
			return [a, b].filter(item => !never(item))
				.map(missing)
		}
		const equal = a.kind === 'scalar' && b.kind === 'scalar' ? a.lists && b.lists && (!sourceOnly || a.computed || b.computed) ? sameLists(a, b, path, depth) : [sameScalar(a, sureA, b, sureB, path)] : sameFields(a, b, path, depth)
		if (sureA && sureB)
			return equal
		const here = [a, b].map(item => present(presenceOf(item, path), path))
		return [made({ op: 'any', args: [made({ op: 'all', args: [...here, ...equal] }, path), made({ op: 'all', args: [missing(a), missing(b)] }, path)] }, path)]
	}
	function sameScalar(a: ScalarView, sureA: boolean, b: ScalarView, sureB: boolean, path: SourcePath): ExpressionPredicate {
		// 走到這裡時兩邊都有值：告訴分析，免得它看型別以為可能沒有。
		const known = (item: ScalarView, sure: boolean): ExpressionNode => sure && !item.loose ? item.node : made({ op: 'checked', arg: item.node, certain: true }, path)
		const args = [known(a, sureA), known(b, sureB)] as const
		// 集合不能用 `eq` 比，相等是互相包含（D466）。
		if (a.set || b.set)
			return made({ op: 'all', args: [made({ op: 'subset', args }, path), made({ op: 'subset', args: [args[1], args[0]] }, path)] }, path)
		return made({ op: 'eq', args }, path)
	}

	const impossible = (path: SourcePath): ExpressionPredicate => {
		const [yes, no] = [true, false].map(value => made({ literal: { type: 'boolean', value } } as ExpressionNode, path)) as [ExpressionNode, ExpressionNode]
		return made({ op: 'eq', args: [yes, no] } as ExpressionPredicate, path)
	}
	/** 兩邊都有值的兩份清單相同（同時要成立的；空的是一定成立）。 */
	function sameLists(a: ScalarView, b: ScalarView, path: SourcePath, depth = 0): readonly ExpressionPredicate[] {
		return sameSources(a.lists!(), b.lists!(), path, depth) ?? [impossible(path)]
	}
	/** 不可能相同（一邊沒有值）時是 undefined。`choices` 是走進幾層選擇，每一層的條件都會多包一層。 */
	function sameSources(a: ListSource, b: ListSource, path: SourcePath, depth: number, choices = 0): readonly ExpressionPredicate[] | undefined {
		if (choices > maxDepth)
			throw new LoweringLimit()
		if (a.kind === 'none' || b.kind === 'none')
			return undefined
		if (a.kind === 'one' && b.kind === 'one')
			return sameContents(a, b, path, depth)
		if (a.kind !== 'choice' && b.kind !== 'choice') {
			const { lower } = (a.kind === 'set' ? a : b) as SetList
			const [x, y] = [a, b].map(item => item.kind === 'set' ? item.source : opened!.listed((item as OneList).reads, path)) as [SetSource, SetSource]
			return [lower(opened!.same(x, y, path))]
		}
		const [split, other] = a.kind === 'choice' ? [a, b] : [b as Extract<ListSource, { kind: 'choice' }>, a]
		const options = split.options.flatMap(({ when, from }) => {
			const same = sameSources(from, other, path, depth, choices + 1)
			return same ? [[...when, ...same]] : []
		})
		if (options.length === 0)
			return undefined
		if (options.length === 1)
			return options[0]!
		return [made({ op: 'any', args: options.map(args => args.length === 1 ? args[0]! : made({ op: 'all', args }, path)) }, path)]
	}
	/**
	 * 兩份清單的內容相同。筆數相等，而且：
	 * - 有 `ordered`：前一份的每一筆，和後一份同一個位置的那一筆相同。
	 * - 沒有 `ordered`、有識別欄位：前一份的每一筆，後一份有一筆相同的。識別值在一份裡不重複，每一筆最多出現一次。
	 * - 其他的：前一份的每一筆，在兩份裡出現的次數相同。筆數相等時，後一份就沒有剩下的。
	 *
	 * 兩份照名稱排，`a = b` 和 `b = a` 展開成同一個式子，證明才看得出它們相等。
	 */
	function sameContents(left: OneList, right: OneList, path: SourcePath, depth: number): readonly ExpressionPredicate[] {
		const [x, y] = [JSON.stringify(left.reads), JSON.stringify(right.reads)]
		if (x === y)
			return []
		const [a, b] = x < y ? [left, right] : [right, left]
		const [one, other] = [`#${depth + 1}`, `#${depth + 2}`]
		const count = ({ reads }: OneList, where?: ExpressionPredicate): ExpressionNode => made({ op: 'count', ...reads, ...(where ? { as: other, where } : {}) }, path)
		const equal = (...args: [ExpressionNode, ExpressionNode]): ExpressionPredicate => made({ op: 'eq', args } as ExpressionPredicate, path)
		const same = (from: OneList): ExpressionPredicate => {
			const args = sameItems(from, other, a, one, path, depth + 2)
			return args.length === 1 ? args[0]! : made({ op: 'all', args }, path)
		}
		const some = (pairing: ExpressionPairing): ExpressionPredicate => made({ op: 'exists', ...b.reads, ...pairing, as: other, holds: same(b) } as ExpressionPredicate, path)
		const holds = isOrdered(a.type)
			? some({ at: one })
			: identityOf(a.type) === undefined ? equal(count(a, same(a)), count(b, same(b))) : some({})
		return [equal(count(a), count(b)), made({ op: 'forall', ...a.reads, as: one, holds } as ExpressionPredicate, path)]
	}
	/** 兩筆（各在 `x`、`y` 這兩份裡，代號是 `one`、`other`）每個欄位相同。便宜而且最容易分得出來的先比：識別欄位、純量、`record`，最後是裡面的清單。 */
	function sameItems(x: OneList, one: string, y: OneList, other: string, path: SourcePath, depth: number): readonly ExpressionPredicate[] {
		const fields = x.type.fields as Readonly<Record<string, FieldType>>
		const rank = (key: string): number => key === identityOf(x.type) ? 0 : holdsList(fields[key]!) ? 3 : isRecordType(fields[key]) ? 2 : 1
		const at = (list: OneList, of: string, key: string): View => stored(key, fields[key]!, [], path, name => made({ field: name, of }, path), itemLists(list.reads.list, key, () => of))
		return Object.keys(fields)
			.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1))
			.flatMap(key => sameField(at(x, one, key), !mayLack(fields[key]!), at(y, other, key), !mayLack(fields[key]!), path, depth))
	}
	/** 一筆的欄位 `base` 裡面的清單：`list` 是這一筆在的清單，`alias` 是這一筆的代號。 */
	function itemLists(list: string, base: string, alias: () => string): ListsAt {
		return (keys, type) => ({ kind: 'one', type, reads: { list: nameOf(list, [base, ...keys]), within: { of: alias() } } })
	}

	/**
	 * 放進 `type` 時必填的都要有值；一定有值的不用問。每一個都是一個運算式，求得出來就是符合。`scope` 是外層可以不給的那一筆有沒有給（沒有給時裡面的不用有值）；`skip` 是
	 * 外層都必填的純量由宣告的型別檢查，不列。
	 */
	function requirements(base: string, from: View, type: RecordType, path: SourcePath, scope: ExpressionPredicate | undefined, skip: boolean, given: (keys: readonly string[], view: View) => ExpressionNode, keys: readonly string[] = []): readonly ExpressionNode[] {
		return sortedEntries(type.fields)
			.flatMap(([key, declared]): readonly ExpressionNode[] => {
				const [found, sure, at] = [pick(from, key), sureOf(from, key), [...keys, key]]
				const own = declared.optional || sure || (skip && !isRecordType(declared) && !declared.onlyIf) ? [] : demanded(nameOf(base, at), found, declared, part => pick(from, part), path, scope)
				if (!isRecordType(declared))
					return own
				return [...own, ...requirements(base, found, declared, path, mayLack(declared) && !sure ? present(given(at, found), path) : scope, skip && !mayLack(declared), given, at)]
			})
	}
	/** 必填的要有值；有 `onlyIf` 的在條件成立時才必填，`sibling` 是同一筆的欄位。不該有卻有值的由宣告的型別檢查（放不進去）。 */
	function demanded(name: string, found: View, declared: FieldType, sibling: (key: string) => View, path: SourcePath, scope: ExpressionPredicate | undefined): readonly ExpressionNode[] {
		const condition = onlyIfOf(declared)
		const governor = condition ? sibling(condition.key) : undefined
		if (governor && never(governor))
			return []
		const holds = condition && governor ? chosenBy(governor, condition.values, path) : undefined
		return [required(name, presenceOf(found, path), path, scope && holds ? made({ op: 'all', args: [scope, holds] } as ExpressionPredicate, path) : holds ?? scope)]
	}
	/** `onlyIf` 的條件：看的欄位有值，而且是這幾個值之一。 */
	function chosenBy(governor: View, values: readonly string[], path: SourcePath): ExpressionPredicate {
		const node = presenceOf(governor, path)
		return made({ op: 'all', args: [present(node, path), made({ op: 'in', args: [node, values.map((value): ExpressionNode => made({ literal: { type: 'enum', value } }, path))] }, path)] }, path)
	}
	/** `first` 求得出值之後才看 `then`：整筆求不出值時，欄位自己的失敗沒有意義。 */
	function staged(first: readonly ExpressionNode[], then: readonly ExpressionNode[], arg: ExpressionNode, path: SourcePath): ExpressionNode {
		const inside: ExpressionNode = then.length === 0 ? arg : made({ op: 'checked', evaluated: then, arg }, path)
		return first.length === 0 ? inside : made({ op: 'checked', evaluated: first, arg: inside }, path)
	}
	function required(name: string, arg: ExpressionNode, path: SourcePath, scope: ExpressionPredicate | undefined): ExpressionNode {
		const node: ExpressionNode = made({ op: 'checked', arg, required: name }, path)
		return scope ? made({ op: 'if', condition: scope, then: node, else: absentAt(path) }, path) : node
	}

	/** 沿 `keys` 走到裡面。 */
	function inner(from: View, keys: readonly string[]): View {
		return keys.reduce(pick, from)
	}

	/** 一筆 `record` 放進名詞或 list 的欄位（`followUp`）：展開成的每一個各自的值。整筆求不求得出值、必填的有沒有值，由第一個檢查。 */
	function assigned(base: string, type: RecordType, value: ExpressionNode, path: SourcePath, list: Reach<ItemSource> | undefined): readonly (readonly [string, ExpressionNode])[] {
		touched = true
		const from = view(value, path, list)
		const known = sureView(from)
		const first = from.kind === 'absent' ? [] : [givenOf(from, path)]
		const checks = [
			// 有 `onlyIf` 的由呼叫端看條件（{@link governed}）。
			...(mayLack(type) || known ? [] : [required(base, presenceOf(from, path), path, undefined)]),
			...requirements(base, from, type, path, mayLack(type) && !known ? present(presenceOf(from, path), path) : undefined, false, (_, item) => presenceOf(item, path)),
		]
		return flatten(base, type)
			.map(({ name, keys }, index) => {
				const found = presenceOf(inner(from, keys), path)
				// 集合的內容另外換（open-sets.ts），代號一定是這個名詞自己的。
				const arg = opened && name.endsWith(LIST) && !alwaysAbsent(found) ? made({ op: 'if', condition: present(found, path), then: made({ literal: { type: 'enum', value: name.slice(0, -LIST.length) } }, path), else: absentAt(path) } as ExpressionNode, path) : found
				if (index > 0 || from.kind === 'absent')
					return [name, arg] as const
				// 位置照這個欄位自己的：值放不進型別時指得出是哪一個欄位，和它是不是排在第一個無關。
				const whole = staged(first, checks, arg, path)
				const own = origins.get(arg)
				if (own && whole !== arg)
					origins.set(whole, { path: own.path, exact: false })
				return [name, whole] as const
			})
	}

	/**
	 * `map` 改了有 `onlyIf` 的欄位，或改了它看的欄位：改完之後條件成立時一定要有值。沒有改的那一個照原本的值看。條件不成立卻還有值的不是合法的輸入，由求值和證明
	 * 排除（和超出範圍相同）。
	 */
	function governed(set: Map<string, ExpressionNode>, written: Readonly<Record<string, ExpressionNode>>, items: Reach<ItemSource>, path: SourcePath): void {
		for (const [key, declared] of Object.entries(items.item.type.fields as Readonly<Record<string, FieldType>>)) {
			const condition = onlyIfOf(declared)
			if (!condition || !(Object.hasOwn(written, key) || Object.hasOwn(written, condition.key)))
				continue
			touched = true
			const at: SourcePath = [...path, 'set', Object.hasOwn(written, key) ? key : condition.key]
			const after = (field: string): View => Object.hasOwn(written, field) ? view(written[field]!, [...path, 'set', field], items) : view(made({ field }, at), at, items)
			const own = after(key)
			const target = flatten(key, declared)[0]!.name
			set.set(target, staged(demanded(key, own, declared, after, at, undefined), [], set.get(target) ?? presenceOf(own, at), at))
		}
	}

	const parts = new Map<string, readonly string[]>()
	const tied = new Map<string, string>()
	const unchanged = new Set<string>()
	/** 整份清單的代號可能的值：每個 list 名詞和 `record` 名詞裡的清單。 */
	const lists: string[] = []
	/** 清單型別除了欄位以外的。 */
	const traits = ({ maxItems, identity, ordered }: DeepReadonly<ExpressionListType>): Omit<ExpressionListType, 'type' | 'fields'> => ({ ...(maxItems === undefined ? {} : { maxItems }), ...(identity === undefined ? {} : { identity }), ...(ordered ? { ordered } : {}) })
	/** `around` 是外面那一層：全部的筆裡面的清單接成一份，識別值和筆數上限是每一份各自的，另外檢查（record-map.ts）。 */
	function addList(name: string, type: ItemSource['type'], around?: { readonly list: string, readonly mark: string }): void {
		const fields = flatFields(type)
			.map(({ flat }) => [flat.name, flat.type] as const)
		const own = traits(type)
		nouns[name] = { type: { type: 'list', fields: { ...Object.fromEntries(fields), ...(around ? { [OWNER]: { type: 'integer', min: '0' } as const } : {}) }, ...(around ? { inside: { ...around, ...own } } : own) } }
		if (!around)
			lists.push(name)
		for (const [keys, inner] of listsIn(type.fields as Readonly<Record<string, FieldType>>))
			addList(nameOf(name, keys), inner, { list: name, mark: `${keys.join('.')}${LIST}` })
	}
	for (const [name, { type }] of Object.entries(definition.nouns)) {
		if (type.type === 'list') {
			addList(name, type)
			continue
		}
		for (const flat of flatten(name, type as FieldType))
			nouns[flat.name] = { type: flat.type as ExpressionScalarType }
		if (isRecordType(type as FieldType)) {
			for (const [keys, inner] of listsIn((type as RecordType).fields as Readonly<Record<string, FieldType>>))
				addList(nameOf(name, keys), inner)
		}
	}

	if (opened) {
		// 集合的欄位在公式裡的內容是清單公式。
		lists.push(...Object.entries(definition.formulas ?? {})
			.filter(([, { type }]) => type.type === 'list' && Object.hasOwn(type.fields, ITEM))
			.map(([name]) => name))
	}
	/** 清單公式的一份多一個條件。 */
	function alsoWhere(part: ExpressionNode, condition: ExpressionPredicate, path: SourcePath): ExpressionNode {
		if ('op' in part && part.op === 'checked')
			return made({ ...part, arg: alsoWhere(part.arg, condition, path) }, path)
		const { where } = part as ExpressionCollect
		return made({ ...part, where: where ? made({ op: 'all', args: [where, condition] }, path) : condition } as ExpressionNode, path)
	}
	const formulas: Record<string, ExpressionFormula> = {}
	for (const [name, { type, expression }] of Object.entries(definition.formulas ?? {})) {
		const path: SourcePath = ['formulas', name, 'expression']
		if (type.type === 'list') {
			const fields = Object.fromEntries(flatFields(type)
				.map(({ flat }) => [flat.name, flat.type] as const))
			const parts = collectsOf(expression, path)
				.map(([part, at]) => listExpression(name, type, part, at))
			const reads = mentioned(`formulas:${name}`, undefined, path)
			if (reads)
				parts[0] = alsoWhere(parts[0]!, reads, path)
			formulas[name] = made({ type: { type: 'list', fields, ...traits(type) }, expression: root(isConcat(expression) ? made({ op: 'concat', args: parts }, path) : parts[0]!) }, ['formulas', name])
			continue
		}
		const add = (target: string, declared: ExpressionScalarType, body: ExpressionNode): string => {
			formulas[target] = made({ type: declared, expression: root(body) }, ['formulas', name])
			return target
		}
		touched = false
		if (!isRecordType(type)) {
			const reads = mentioned(`formulas:${name}`, undefined, path)
			const body = scalar(expression, path, undefined)
			add(name, type as ExpressionScalarType, reads ? made({ op: 'if', condition: reads, then: body, else: body }, path) : body)
			if (!touched)
				unchanged.add(`formulas:${name}`)
			continue
		}
		const from = view(expression, path, undefined)
		const read = (target: string): ExpressionNode => made({ formula: target }, path)
		const body = add(`${name}${BODY}`, { ...MARK_TYPE, ...(type.optional ? { optional: true } : {}) }, isPlain(from) ? presenceOf(from, path) : givenOf(from, path))
		const items = flatten(name, type, [], undefined, lists)
			.filter(flat => flat.keys.length > 0)
			.map(({ name: target, keys, type: { within, tied: must, ...declared } }) => {
				if (must)
					tied.set(target, within === `${name}${MARK}` ? body : within!)
				return add(target, declared as ExpressionScalarType, presenceOf(inner(from, keys), path))
			})
		const checks = requirements(name, from, type, path, type.optional && !sureView(from) ? present(read(body), path) : undefined, !type.optional, keys => read(`${nameOf(name, keys)}${MARK}`))
		// 集合的內容也要求得出來、放得進宣告的型別。
		const sets = (opened?.parts.get(name) ?? []).map((formula): ExpressionNode => made({ op: 'count', list: formula } as ExpressionNode, path))
		const reads = mentioned(`formulas:${name}`, undefined, path)
		if (reads)
			sets.push(made({ op: 'if', condition: reads, then: read(body), else: read(body) }, path))
		const whole = add(`${name}${MARK}`, { ...MARK_TYPE, ...(type.optional ? { optional: true } : {}) }, staged([read(body)], [...[...items].sort()
			.map(read), ...sets, ...checks], read(body), path))
		parts.set(name, [whole, body, ...items, ...opened?.parts.get(name) ?? []])
	}
	for (const [name, all] of opened?.parts ?? []) {
		if (!parts.has(name))
			parts.set(name, all)
	}

	/** 改寫集合時化簡掉的名詞（open-sets.ts）：加上一個一定成立、用到它們的條件。 */
	function mentioned(key: string, condition: ExpressionPredicate | undefined, path: SourcePath): ExpressionPredicate | undefined {
		const yes = (): ExpressionNode => made({ literal: { type: 'boolean', value: true } } as ExpressionNode, path)
		const reads = (opened?.dropped.get(key) ?? []).map((name): ExpressionPredicate => {
			const type = definition.nouns[name]!.type as FieldType
			const noun = isRecordType(type)
				? [...flatten(name, type)
						.map(flat => flat.name), ...listsIn(type.fields)
						.map(([keys]) => nameOf(name, keys))][0]!
				: name
			return made({ op: 'eq', args: [made({ op: 'checked', reads: noun, arg: yes(), certain: true } as ExpressionNode, path), yes()] } as ExpressionPredicate, path)
		})
		const all = [...condition ? [condition] : [], ...reads]
		return all.length <= 1 ? all[0] : made({ op: 'all', args: all } as ExpressionPredicate, path)
	}

	const predicates: Record<string, ExpressionPredicateDefinition> = {}
	for (const [name, item] of Object.entries(definition.predicates ?? {})) {
		touched = false
		sourceOnly = name === bySource
		predicates[name] = made({ predicate: root(mentioned(`predicates:${name}`, predicate(item.predicate, ['predicates', name, 'predicate'], undefined), ['predicates', name])!) }, ['predicates', name])
		if (!touched)
			unchanged.add(`predicates:${name}`)
	}

	sourceOnly = false
	const properties: Record<string, ExpressionProperty> = {}
	for (const [name, property] of Object.entries(definition.properties ?? {})) {
		const base: SourcePath = ['properties', name]
		const followUp: Record<string, ExpressionNode | ExpressionListMap> = {}
		const next = Object.entries(opened?.next.get(name)?.lists ?? {})
		const nounsChanged = new Set([...Object.keys(property.followUp ?? {}), ...next.map(([list]) => list)])
		changed = new Set([...nounsChanged, ...Object.entries(definition.formulas ?? {})
			.filter(([formula, { type }]) => type.type === 'list' && dependencies.formulas[formula]!.transitiveNouns.some(noun => nounsChanged.has(noun)))
			.map(([formula]) => formula)])
		for (const [noun, entry] of Object.entries(property.followUp ?? {})) {
			const path: SourcePath = [...base, 'followUp', noun]
			const { type } = definition.nouns[noun]!
			if (type.type !== 'list') {
				for (const [target, node] of isRecordType(type) ? assigned(noun, type, entry as ExpressionNode, path, undefined) : [[noun, scalar(entry as ExpressionNode, path, undefined)] as const])
					followUp[target] = root(node)
				continue
			}
			if ('formula' in entry) {
				// 整份的新內容是清單公式（edits.ts）。
				followUp[noun] = made({ formula: entry.formula }, path)
				continue
			}
			const items = entering<ItemSource>({ name: noun, type }, entry as ExpressionListMap, undefined)
			const written = (entry as ExpressionListMap).set
			const set = new Map(Object.entries(written)
				.flatMap(([key, node]) => {
					const [at, declared]: [SourcePath, FieldType] = [[...path, 'set', key], type.fields[key]!]
					// 裡面的清單只能照抄自己或設成沒有值（definition.ts）：設的是問有沒有給的代號，內容不變。
					return isRecordType(declared) ? assigned(key, declared, node, at, items) : [[isListType(declared) ? `${key}${LIST}` : key, scalar(node, at, items)] as const]
				}))
			governed(set, written, items, path)
			followUp[noun] = root(made({ op: 'map', ...(items.as === undefined ? {} : { as: items.as }), set: Object.fromEntries(set), ...naming(items) }, path))
		}
		for (const [list, formula] of next)
			followUp[list] = made({ formula }, ['formulas', formula])
		// 放不進範圍的和求不出值的先遇到哪一個照作者寫的順序。
		const order = opened?.next.get(name)?.order
		const placeOf = (target: string): number => order!.indexOf(target.split(/[.#]/)[0]!)
		const ordered = order
			? Object.fromEntries(Object.entries(followUp)
					.sort(([a], [b]) => placeOf(a) - placeOf(b)))
			: followUp
		properties[name] = made({
			...(property.assume ? { assume: root(mentioned(`properties:${name}:assume`, predicate(property.assume, [...base, 'assume'], undefined), [...base, 'assume'])!) } : {}),
			...(property.followUp || next.length > 0 ? { followUp: ordered } : {}),
			...(property.sourceOnly ? { sourceOnly: property.sourceOnly } : {}),
			holds: root(mentioned(`properties:${name}:holds`, predicate(property.holds, [...base, 'holds'], undefined), [...base, 'holds'])!),
		}, base)
	}

	if (opened) {
		for (const [node, { path, exact }] of origins)
			origins.set(node, opened.locate(path, exact))
	}
	return {
		definition: { nouns, formulas, predicates, ...(definition.properties ? { properties } : {}) },
		origins,
		parts,
		tied,
		unchanged: opened ? new Set([...unchanged].filter(opened.unchanged)) : unchanged,
		...(opened ? { opened } : {}),
	}
}
