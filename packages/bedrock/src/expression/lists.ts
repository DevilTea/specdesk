// list 的識別欄位和 ref（D467 (2)、(3)，D487）：解析 ref 的型別、沿 ref 讀對方的欄位，以及參照完整性（識別值不重複、ref 指到存在的那一筆）。
// 求值、證明、抽樣和區間分析共用這裡的判斷，所以「哪一筆」「重不重複」只有一份。
import type { DeepReadonly, SourcePath } from '../core/types'
import type { ExpressionCollect, ExpressionConcat, ExpressionDefinition, ExpressionFieldType, ExpressionListType, ExpressionNode, ExpressionScalarType } from './types'

type Definition = DeepReadonly<ExpressionDefinition>

/**
 * 逐筆求值時讀得到的幾筆：`item` 是最裡面的，`outer` 是它外面的；`as` 是這一筆的代號。求值時一筆是值，型別檢查和分析時是清單的名稱，證明時是一組變數：挑哪一筆只有這一份。
 */
export interface Reach<T> { readonly item: T, readonly as?: string, readonly outer?: Reach<T> }

/** 接成一份的清單裡（{@link ExpressionPool}），這一筆屬於外面那一層的第幾筆，從 0 起算。 */
export const OWNER = '#owner'
/** 只在展開之後的定義裡：剛好一筆的清單，不是輸入。集合裡寫出來的值每一個是讀它的一份 `collect`（open-sets.ts）。 */
export const SINGLE = '#one'
const SINGLE_TYPE: ExpressionListType = Object.freeze({ type: 'list', fields: Object.freeze({ '#one': Object.freeze({ type: 'enum', values: Object.freeze(['given']) }) as ExpressionScalarType }), maxItems: 1 })

/** 一份清單最多幾筆；接成一份的是每一份各自的上限。沒有上限時是 undefined。 */
export function itemLimit(type: DeepReadonly<ExpressionListType>): number | undefined {
	return type.inside ? type.inside.maxItems : type.maxItems
}

/** 一份清單的識別欄位；接成一份的只在每一份裡面不重複。 */
export function identityOf(type: DeepReadonly<ExpressionListType>): string | undefined {
	return type.inside ? type.inside.identity : type.identity
}

/** 順序算不算內容（型別的 `ordered`）；接成一份的是每一份各自的順序。 */
export function isOrdered(type: DeepReadonly<ExpressionListType>): boolean {
	return (type.inside ? type.inside.ordered : type.ordered) === true
}

/**
 * `collect` 的幾筆在 `orderBy` 平手時，清單原本的順序算不算最後一層排序；算的話永遠選得出一筆。清單有宣告 `ordered` 就算（D511），有沒有寫 `orderBy` 都一樣。
 *
 * 型別檢查、求值、值域、證明和 mutant 都問這裡，而且都把位置當成接在 `orderBy` 後面的一層。
 */
export function placedLast(type: DeepReadonly<ExpressionListType>, node: DeepReadonly<ExpressionCollect>): boolean {
	return node.placed === true || isOrdered(type)
}

/**
 * `collect` 不管輸入是什麼都不會並列（{@link placedLast}、有一層照識別欄位排；讀清單公式時，重複的識別值是那個公式求不出值，見 {@link mayRepeatIdentity}），或並列的幾筆 `of` 一定相同（`of` 和這一筆無關，或就是其中一層的 `by`）。只看寫法，不成立時不代表真的會並列。
 */
export function neverTies(type: DeepReadonly<ExpressionListType>, node: DeepReadonly<ExpressionCollect>): boolean {
	const { orderBy = [], of } = node
	return placedLast(type, node) || orderBy.some(({ by }) => isIdentity(type, node, by)) || (of !== undefined && (sameForAll(of) || orderKeyOf(node) !== undefined))
}
/** 清單公式的一份不管輸入是什麼都不會並列，或並列的幾筆 `of` 一定相同：和 {@link neverTies} 同一條規則，`of` 的每個欄位各自看。並列只在同一份裡面比。 */
export function partNeverTies(definition: Definition, { node, source, cells }: ListPart): boolean {
	const type = listType(definition, source)!
	const { orderBy = [] } = node
	const keys = new Set(orderBy.map(({ by }) => JSON.stringify(by)))
	return placedLast(type, node) || orderBy.some(({ by }) => isIdentity(type, node, by)) || Object.values(cells)
		.every(cell => sameForAll(cell) || keys.has(JSON.stringify(cell)))
}
/** `collect` 選哪一筆可能取決於清單的順序：平手照原本的順序（{@link placedLast}），而且沒有一層照識別欄位排（有的話不會平手）。 */
export function tiesByPlace(type: DeepReadonly<ExpressionListType>, node: DeepReadonly<ExpressionCollect>): boolean {
	return placedLast(type, node) && !(node.orderBy ?? []).some(({ by }) => isIdentity(type, node, by))
}
/** 每一筆算出來都一樣：字面值，或和這一筆無關的名詞、公式。 */
export function sameForAll(value: DeepReadonly<ExpressionNode>): boolean {
	return 'op' in value ? value.op === 'checked' && sameForAll(value.arg) : 'literal' in value || 'absent' in value || 'noun' in value || 'formula' in value
}
/** `of` 就是第幾層的 `by`：並列的幾筆這一層都相等，結果就是這一層最前面的值。 */
export function orderKeyOf({ orderBy = [], of }: DeepReadonly<ExpressionCollect>): number | undefined {
	const text = JSON.stringify(of)
	const index = orderBy.findIndex(({ by }) => JSON.stringify(by) === text)
	return index < 0 ? undefined : index
}
/** 讀的是這一筆自己的識別欄位。 */
export function isIdentity(type: DeepReadonly<ExpressionListType>, { as }: { readonly as?: string }, value: DeepReadonly<ExpressionNode>): boolean {
	return 'field' in value && value.follow === undefined && (value.of === undefined || value.of === as) && value.field === identityOf(type)
}

/** 運算式（展開之後的）讀不讀位置：`{ position }`，或照位置比兩份清單。`collect` 平手時看不看順序另外問 {@link tiesByPlace}。 */
export function readsOrder(value: unknown): boolean {
	if (typeof value !== 'object' || value === null)
		return false
	const { position, at } = value as Record<string, unknown>
	return typeof position === 'string' || typeof at === 'string' || Object.values(value)
		.some(readsOrder)
}

/** 接成一份的清單的每一筆，照屬於外面那一層的第幾筆分開。 */
export function groupedByOwner<T>(items: readonly T[], ownerOf: (item: T) => number): ReadonlyMap<number, readonly T[]> {
	const groups = new Map<number, T[]>()
	for (const item of items) {
		const owner = ownerOf(item)
		const own = groups.get(owner)
		if (own)
			own.push(item)
		else
			groups.set(owner, [item])
	}
	return groups
}

/** 進到 `operator`（逐筆的運算）的一筆裡面。 */
export function entering<T>(item: T, operator: { readonly as?: string }, outer: Reach<T> | undefined): Reach<T> {
	return { item, ...(operator.as === undefined ? {} : { as: operator.as }), ...(outer ? { outer } : {}) }
}

/** `{ field, of }` 讀的那一筆。形狀檢查保證 `of` 找得到；沒有寫時是最裡面的（外面不只一筆時不能省略）。 */
export function readFrom<T>(node: { readonly of?: string }, reach: Reach<T> | undefined): T {
	return reachedFrom(node, reach).item
}
/** {@link readFrom} 的那一筆，連同它的代號和外面的。 */
export function reachedFrom<T>(node: { readonly of?: string }, reach: Reach<T> | undefined): Reach<T> {
	let found = reach!
	while (node.of !== undefined && found.as !== node.of)
		found = found.outer!
	return found
}

/** 一個 list 名詞或清單公式的型別（名稱在同一個名稱空間）；不存在或不是 list 時是 undefined。 */
export function listType(definition: Definition, name: string): ExpressionListType | undefined {
	if (name === SINGLE)
		return SINGLE_TYPE
	const found = Object.hasOwn(definition.nouns, name) ? definition.nouns[name] : Object.hasOwn(definition.formulas ?? {}, name) ? definition.formulas![name] : undefined
	return found?.type.type === 'list' ? found.type as ExpressionListType : undefined
}

/** 展開之後的定義裡的一個清單公式：一份以上的 `collect` 依序接起來。只寫一個 `collect` 的是一份，寫 `concat` 的是 `args` 的每一個。 */
export interface ListFormula {
	readonly type: DeepReadonly<ExpressionListType>
	readonly parts: readonly ListPart[]
}
/** 清單公式的一份 `collect`：`of` 是每個欄位各寫一個運算式的 `record`。 */
export interface ListPart {
	readonly node: DeepReadonly<ExpressionCollect>
	/** `node` 在定義裡的位置。 */
	readonly at: SourcePath
	/** 都要有值，否則整個公式求不出值：讀的清單在 `record` 裡面時，經過的、它自己有沒有給。 */
	readonly needs: readonly DeepReadonly<ExpressionNode>[]
	/** `needs` 在定義裡的位置。 */
	readonly needsAt: SourcePath
	/** 讀的清單的名稱：list 名詞或另一個清單公式。 */
	readonly source: string
	readonly cells: Readonly<Record<string, DeepReadonly<ExpressionNode>>>
}
const listFormulas = new WeakMap<object, ListFormula>()
/** `name` 是清單公式時是它的內容（只問展開之後的定義）；是名詞或其他公式時是 undefined。 */
export function listFormulaOf(definition: Definition, name: string): ListFormula | undefined {
	const formula = Object.hasOwn(definition.formulas ?? {}, name) ? definition.formulas![name] : undefined
	if (formula?.type.type !== 'list')
		return undefined
	const known = listFormulas.get(formula)
	if (known)
		return known
	const found: ListFormula = {
		type: formula.type,
		parts: collectsOf(formula.expression, ['formulas', name, 'expression'])
			.map(([expression, path]): ListPart => {
				const node = bare(expression) as DeepReadonly<ExpressionCollect>
				const checked = 'op' in expression && expression.op === 'checked'
				return { node, at: checked ? [...path, 'arg'] : path, needs: checked ? expression.needs ?? [] : [], needsAt: [...path, 'needs'], source: node.list as string, cells: (node.of as { record: Readonly<Record<string, DeepReadonly<ExpressionNode>>> }).record }
			}),
	}
	listFormulas.set(formula, found)
	return found
}
/** 清單公式的運算式的每一份和它的位置：`concat` 是 `args` 的每一個，否則就是它自己。 */
export function collectsOf<T extends DeepReadonly<ExpressionNode>>(expression: T, path: SourcePath): readonly (readonly [T, SourcePath])[] {
	return isConcat(expression) ? expression.args.map((arg, index) => [arg as T, [...path, 'args', index]] as const) : [[expression, path]]
}
/** 清單公式的運算式是 `concat`。 */
export function isConcat(expression: DeepReadonly<ExpressionNode>): expression is DeepReadonly<ExpressionConcat> {
	return 'op' in expression && expression.op === 'concat'
}

/** 同一份裡面的識別值一定不重複：沒有識別欄位，或直接取自來源的識別欄位。來源是另一個清單公式時，重複的話那個公式自己就求不出值。 */
export function partKeepsIdentity(definition: Definition, type: ListFormula['type'], { node, source, cells }: ListPart): boolean {
	const from = listType(definition, source)!
	return type.identity === undefined || (!from.inside && isIdentity(from, node, bare(cells[type.identity]!)))
}
/** 清單公式的識別值一定不重複：沒有識別欄位，或只有一份、而且那一份不重複。接起來的幾份可能有同樣的識別值。 */
export function keepsIdentity(definition: Definition, { type, parts }: ListFormula): boolean {
	return type.identity === undefined || (parts.length === 1 && partKeepsIdentity(definition, type, parts[0]!))
}
/**
 * 清單公式算出來的識別值可能重複。重複時公式求不出值，但證明的限制不能因此無解，所以把識別值當成不重複之前要問這裡。讀的是名詞的清單時一定不重複（輸入的限制）。
 */
export function mayRepeatIdentity(definition: Definition, name: string): boolean {
	const formula = listFormulaOf(definition, name)
	return formula !== undefined && (!keepsIdentity(definition, formula) || formula.parts.some(({ source }) => mayRepeatIdentity(definition, source)))
}
/** 去掉外面的 `checked`（lowering.ts）。 */
export function bare(node: DeepReadonly<ExpressionNode>): DeepReadonly<ExpressionNode> {
	return 'op' in node && node.op === 'checked' ? bare(node.arg) : node
}

/**
 * ref 指到的 list 的識別欄位的型別：對方不存在、不是 list 或沒有識別欄位時是 undefined（`defineExpression` 報錯）。
 */
export function identityType(definition: Definition, list: string): ExpressionScalarType | undefined {
	const target = listType(definition, list)
	return target?.identity === undefined ? undefined : target.fields[target.identity] as ExpressionScalarType
}

/** 欄位的值的型別：純量照原樣，ref 是對方識別欄位的型別。定義通過檢查之後一定解析得到。 */
export function fieldScalar(definition: Definition, type: DeepReadonly<ExpressionFieldType>): ExpressionScalarType {
	return type.type === 'ref' ? identityType(definition, type.list)! : type as ExpressionScalarType
}

/** 清單公式的一個欄位當成一個公式時宣告的型別：值的型別，加上可不可以沒有值和 `onlyIf`（看的是同一筆的欄位）。 */
export function cellType(definition: Definition, type: DeepReadonly<ExpressionListType>, field: string): ExpressionScalarType {
	const { optional: _, onlyIf: __, ...value } = fieldScalar(definition, type.fields[field]!)
	const { optional, onlyIf } = type.fields[field]!
	return { ...value, ...(optional ? { optional } : {}), ...(onlyIf ? { onlyIf } : {}) } as ExpressionScalarType
}

/** 一個 list 的每個欄位的值的型別（ref 換成對方識別欄位的型別）。 */
export function scalarFields(definition: Definition, list: DeepReadonly<ExpressionListType>): Readonly<Record<string, ExpressionScalarType>> {
	return Object.fromEntries(Object.entries(list.fields)
		.map(([key, type]) => [key, fieldScalar(definition, type)]))
}

/** 沿 ref 走的一步：從 `list` 的 `field` 讀。 */
export interface FollowStep {
	readonly list: string
	readonly field: string
}

/**
 * `{ field, follow }` 讀的是哪幾個 list 的哪幾個欄位：第一步是 `list` 的 `field`，之後每一步是前一步的 ref 指到的 list 的欄位。成功時
 * `type` 是最後一個欄位的值的型別；`error` 是第幾步（0 是 `field`）出錯和原因：欄位不存在，或不是最後一步卻不是 ref。`list` 和 ref 指到的
 * list 要是 list 名詞（呼叫端先檢查過）。
 */
export function followSteps(definition: Definition, list: string, field: string, follow: readonly string[] = []): { steps: readonly FollowStep[], type: ExpressionScalarType } | { error: { at: number, reason: 'unknown-field' | 'not-ref', list: string, field: string } } {
	const keys = [field, ...follow]
	const steps: FollowStep[] = []
	let current = list
	let type: DeepReadonly<ExpressionFieldType> | undefined
	for (const [at, key] of keys.entries()) {
		const fields = listType(definition, current)!.fields
		type = Object.hasOwn(fields, key) ? fields[key] : undefined
		if (!type)
			return { error: { at, reason: 'unknown-field', list: current, field: key } }
		steps.push({ list: current, field: key })
		if (at === keys.length - 1)
			break
		if (type.type !== 'ref')
			return { error: { at, reason: 'not-ref', list: current, field: key } }
		current = type.list
	}
	return { steps, type: fieldScalar(definition, type!) }
}

/** 展開之後的名稱是哪一個名詞的：名詞的名稱後面接 `.` 或 `#`（lowering.ts、open-sets.ts），作者寫的名稱沒有這兩個字元。 */
export function headOf(name: string): string {
	return name.split(/[.#]/)[0]!
}

/** 問 `noun` 的 ref 指不指得到時要有的名詞：它自己（展開之後的每一個），和它的 ref 指到的 list。沒有 ref 時是空的。 */
export function linkedNouns({ nouns }: Definition, noun: string): readonly string[] {
	const own = Object.keys(nouns)
		.filter(name => headOf(name) === noun)
	const targets = new Set<string>()
	const visit = (type: unknown): void => {
		if (typeof type !== 'object' || type === null)
			return
		const { type: kind, list } = type as { readonly type?: unknown, readonly list?: unknown }
		if (kind === 'ref' && typeof list === 'string')
			targets.add(list)
		Object.values(type)
			.forEach(visit)
	}
	own.forEach(name => visit(nouns[name]!.type))
	return targets.size === 0 ? [] : [...new Set([...own, ...targets])].sort()
}

/** 參照完整性的一個問題：`duplicate` 是識別值和前面的 `other` 筆相同；`missing` 是 ref 指到的 `target` 沒有這個識別值的那一筆。 */
export interface IntegrityIssue {
	readonly kind: 'duplicate' | 'missing'
	readonly list: string
	readonly index: number
	readonly field: string
	readonly key: string
	readonly other?: number
	readonly target?: string
}

/**
 * 一組 list 的值的參照完整性（D467 (2)、D487 (1)）：每個有識別欄位的 list 裡識別值不重複（接成一份的只看同一份裡面）；ref 欄位的值是對方 list 裡某一筆的識別值，
 * 只檢查對方也在 `values` 裡的 ref（沒有給對方的值時不檢查）；沒有值的 ref 不指到任何一筆，不檢查（D498 (1)）。`values` 的 key 都要是 list 名詞。`key` 把一個欄位的值換成比較用的字串（相等的值要得到相同的字串），沒有值時是 undefined。
 * 問題照 list 的名稱、筆的順序、欄位的名稱排。
 */
export function integrityIssues<V>(definition: Definition, values: ReadonlyMap<string, readonly Readonly<Record<string, V>>[]>, key: (value: V) => string | undefined): readonly IntegrityIssue[] {
	const issues: IntegrityIssue[] = []
	const identities = new Map<string, ReadonlyMap<string, number>>()
	const names = [...values.keys()].sort()
	for (const name of names) {
		const type = listType(definition, name)
		const identity = type && identityOf(type)
		if (identity === undefined)
			continue
		const seen = new Map<string, number>()
		for (const [index, row] of values.get(name)!.entries()) {
			const value = key(row[identity]!)!
			const own = type!.inside ? `${key(row[OWNER]!)} ${value}` : value
			const first = seen.get(own)
			if (first === undefined)
				seen.set(own, index)
			else
				issues.push({ kind: 'duplicate', list: name, index, field: identity, key: value, other: first })
		}
		// 別處的 ref 指不進裡面的清單。
		if (!type!.inside)
			identities.set(name, seen)
	}
	for (const name of names) {
		const type = listType(definition, name)!
		const refs = Object.keys(type.fields)
			.sort()
			.filter(field => type.fields[field]!.type === 'ref')
		for (const [index, row] of values.get(name)!.entries()) {
			for (const field of refs) {
				const target = (type.fields[field] as { list: string }).list
				const known = identities.get(target)
				const value = key(row[field]!)
				if (known && value !== undefined && !known.has(value))
					issues.push({ kind: 'missing', list: name, index, field, key: value, target })
			}
		}
	}
	return issues
}

/** 參照完整性的問題寫成訊息。 */
export function integrityMessage(issue: IntegrityIssue): string {
	return issue.kind === 'duplicate'
		? `The identity ${issue.field} ${issue.key} is also the identity of item ${issue.other}; identities are unique in a list`
		: `No item of ${issue.target} has the identity ${issue.key}; a ref holds the identity of an item of its list`
}
