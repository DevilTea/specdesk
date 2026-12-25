// 「第二組輸入合不合法」（follow-up.ts）先試的證明：任取一筆，不看整份清單。清單的每一筆用一組多出來的純量名詞代表（`P#row<編號>.<欄位>`，型別就是欄位的），只剩純量的問題，和清單有幾筆、有沒有
// `maxItems` 都無關。
//
// 這裡只有證得出來才算數：取的一筆可以是任何值，前提也只拿看得懂的（對每一筆都成立的 `forall`、一定有一筆的 `exists`、和清單無關的條件），所以問題比原本的寬，證得出來原本的就成立；證不出來時
// 照原本的問題證（follow-up.ts），反例也只從那裡來。寫不出來的（位置、沿 ref 讀、`limit`）就不試。
import type { DeepReadonly } from '../core/types'
import type { ListPart } from './lists'
import type { ExpressionDefinition, ExpressionFormula, ExpressionListMap, ExpressionNode, ExpressionNoun, ExpressionPredicate, ExpressionPredicateDefinition, ExpressionScalarType } from './types'
import { bare, cellType, followSteps, listFormulaOf, listType, partKeepsIdentity, SINGLE } from './lists'
import { alwaysAbsent, onlyIfOf, renamed } from './records'

/** 一個純量的問題：`given` 都成立時，公式放得進它的型別，或 Predicate 成立。 */
export interface RowQuestion {
	readonly kind: 'range' | 'always'
	readonly name: string
	readonly given: readonly string[]
}

/** 寫不成純量的問題。 */
class NotRows extends Error {}

type Node = DeepReadonly<ExpressionNode>
type Predicate = DeepReadonly<ExpressionPredicate>
type Definition = DeepReadonly<ExpressionDefinition>
interface Part { readonly source: string, readonly as?: string, readonly where?: Predicate, readonly cells: Readonly<Record<string, Node>>, readonly limited: boolean }
interface Row { readonly list: string, readonly noun: (field: string) => ExpressionNode }
/** 前提裡和一份清單有關的事實：每一筆都成立，或至少有一筆成立。 */
interface Fact { readonly every: boolean, readonly list: string, readonly as?: string, readonly holds: Predicate }

const ONE: ExpressionNode = { literal: { type: 'integer', value: '1' } }
export const ALWAYS: ExpressionPredicate = { op: 'eq', args: [ONE, ONE] }

/** 比較不成立時成立的那一個。 */
const NEGATED = { eq: 'neq', neq: 'eq', lt: 'gte', gte: 'lt', gt: 'lte', lte: 'gt' } as const

export class RowQuestions {
	/** 多出來的名詞、公式和 Predicate。 */
	readonly nouns: Record<string, ExpressionNoun> = {}
	readonly formulas: Record<string, ExpressionFormula> = {}
	readonly predicates: Record<string, ExpressionPredicateDefinition> = {}
	private readonly facts: Fact[] = []
	private readonly plain: Predicate[] = []
	private made = 0

	/** `definition` 是性質改寫之後的定義，`assume` 是前提的 Predicate 的名稱。 */
	constructor(private readonly definition: Definition, private readonly property: string, private readonly assume: string | undefined) {
		if (assume !== undefined)
			this.known({ predicate: assume }, true)
	}

	private name(part: string): string {
		return `${this.property}#${part}${++this.made}`
	}

	/** 前提一定成立（`truth` 是 false 時是一定不成立）的部分。 */
	private known(value: Predicate, truth: boolean): void {
		if ('predicate' in value)
			return this.known(this.definition.predicates![value.predicate]!.predicate, truth)
		if (value.op === 'not')
			return this.known(value.args[0], !truth)
		if (value.op === (truth ? 'all' : 'any'))
			return (value as { readonly args: readonly Predicate[] }).args.forEach(arg => this.known(arg, truth))
		const stated: Predicate = truth ? value : { op: 'not', args: [value] }
		if ((value.op === 'forall' || value.op === 'exists') && value.within === undefined && value.at === undefined)
			this.facts.push({ every: (value.op === 'forall') === truth, list: value.list as string, ...(value.as === undefined ? {} : { as: value.as }), holds: truth ? value.holds : { op: 'not', args: [value.holds] } })
		else if (!this.readsList(stated))
			this.plain.push(stated)
		else
			this.facts.push(...this.counted(value, truth))
	}

	/** 筆數和 0 比：一筆符合的都沒有，或至少有一筆。別的比較看不出每一筆怎樣。 */
	private counted(value: Predicate, truth: boolean): readonly Fact[] {
		if (!('args' in value) || !Object.hasOwn(NEGATED, value.op))
			return []
		const op = value.op as keyof typeof NEGATED
		const [left, right] = value.args as readonly [Node, Node]
		const count = this.countOf(left)
		if (!count || !('literal' in right) || right.literal.type !== 'integer')
			return []
		const [compared, size] = [truth ? op : NEGATED[op], BigInt(right.literal.value)]
		const { list, as, where = ALWAYS } = count
		const fact = { list: list as string, ...(as === undefined ? {} : { as }) }
		if ((size === 0n && (compared === 'eq' || compared === 'lte')) || (size === 1n && compared === 'lt'))
			return [{ ...fact, every: true, holds: { op: 'not', args: [where] } }]
		return (size === 0n && compared === 'neq') || (compared === 'gt' && size >= 0n) || ((compared === 'gte' || compared === 'eq') && size >= 1n) ? [{ ...fact, every: false, holds: where }] : []
	}

	private countOf(node: Node): Extract<Node, { readonly op: 'count', readonly list: unknown }> | undefined {
		const value = bare(node)
		if ('formula' in value)
			return this.countOf(this.definition.formulas![value.formula]!.expression)
		return 'op' in value && value.op === 'count' && 'list' in value && value.within === undefined && value.at === undefined ? value : undefined
	}

	/** 有沒有讀到清單，包括引用的公式和 Predicate 裡面。 */
	private readsList(value: unknown): boolean {
		if (typeof value !== 'object' || value === null)
			return false
		const { list, formula, predicate } = value as Record<string, unknown>
		return typeof list === 'string'
			|| (typeof formula === 'string' && this.readsList(this.definition.formulas![formula]!.expression))
			|| (typeof predicate === 'string' && this.readsList(this.definition.predicates![predicate]!.predicate))
			|| Object.values(value)
				.some(item => this.readsList(item))
	}

	/** `list` 的任意一筆。 */
	private row(list: string): Row {
		const base = this.name('row')
		const noun = (field: string): string => `${base}.${field}`
		const type = listType(this.definition, list)!
		for (const field of Object.keys(type.fields)) {
			const own = cellType(this.definition, type, field) as ExpressionScalarType
			this.nouns[noun(field)] = { type: { ...renamed(own, noun), ...(own.within === undefined ? {} : { within: noun(own.within) }) } as ExpressionScalarType }
		}
		return { list, noun: field => ({ noun: noun(field) }) }
	}

	/** 讀這一筆的地方換成代表它的名詞。沒有取代號時，不在另一個逐筆的運算裡面的才是讀這一筆。 */
	private on<T>(value: T, as: string | undefined, row: Row | undefined): T {
		const read = (item: unknown, depth: number): unknown => {
			if (typeof item !== 'object' || item === null)
				return item
			if (Array.isArray(item))
				return item.map(each => read(each, depth))
			if ('literal' in item)
				return item
			const mine = (of: unknown): boolean => of === undefined ? depth === 0 : of === as
			const { field, of, follow, position, list, within, at } = item as Record<string, unknown>
			if (typeof field === 'string') {
				if (!mine(of))
					return item
				if (follow !== undefined || !row)
					throw new NotRows()
				return row.noun(field)
			}
			if (typeof position === 'string' || at !== undefined || within !== undefined || (typeof list === 'string' && as !== undefined && (item as { as?: unknown }).as === as))
				throw new NotRows()
			return Object.fromEntries(Object.entries(item)
				.map(([key, each]) => [key, read(each, typeof list === 'string' && key !== 'limit' ? depth + 1 : depth)]))
		}
		return read(value, 0) as T
	}

	/** 這一筆符合的事實；寫不成純量的不放。 */
	private about(row: Row | undefined): Predicate[] {
		return row ? this.facts.flatMap(fact => fact.every && fact.list === row.list ? this.stated(fact, row) : []) : []
	}

	private stated({ as, holds }: Fact, row: Row): readonly Predicate[] {
		return this.attempt(() => [this.on(holds, as, row)]) ?? []
	}

	private given(parts: readonly Predicate[]): readonly string[] {
		const all = [...this.plain, ...parts]
		if (all.length === 0)
			return []
		const name = this.name('given')
		this.predicates[name] = { predicate: { op: 'all', args: all } as ExpressionPredicate }
		return [name]
	}

	private always(holds: Predicate, given: readonly Predicate[]): RowQuestion {
		const name = this.name('each')
		this.predicates[name] = { predicate: holds as ExpressionPredicate }
		return { kind: 'always', name, given: this.given(given) }
	}

	/** 改過之後的 `list` 是哪幾份接起來的；沒有改到時就是它自己。 */
	private parts(list: string, entry: ExpressionNode | ExpressionListMap | undefined): readonly Part[] {
		const type = listType(this.definition, list)!
		if (!entry || ('op' in entry && entry.op === 'map')) {
			const { as, set } = (entry ?? { set: {} }) as ExpressionListMap
			return [{ source: list, ...(as === undefined ? {} : { as }), limited: false, cells: Object.fromEntries(Object.keys(type.fields)
				.map(field => [field, Object.hasOwn(set, field) ? set[field]! : { field, ...(as === undefined ? {} : { of: as }) }])) }]
		}
		return listFormulaOf(this.definition, (entry as { readonly formula: string }).formula)!.parts.map(({ node, source, cells }: ListPart) =>
			({ source, ...(node.as === undefined ? {} : { as: node.as }), ...(node.where ? { where: node.where } : {}), limited: node.limit !== undefined, cells }))
	}

	private rowOf({ source }: Part): Row | undefined {
		return source === SINGLE ? undefined : this.row(source)
	}

	private kept({ as, where }: Part, row: Row | undefined): Predicate[] {
		return [...(where ? [this.on(where, as, row)] : []), ...this.about(row)]
	}

	private attempt<T>(write: () => readonly T[]): readonly T[] | undefined {
		try {
			return write()
		}
		catch (error) {
			if (error instanceof NotRows)
				return undefined
			throw error
		}
	}

	/** 改過之後的 `list` 放得進它的型別；每一個都證得出來就成立。寫不成時是 undefined。 */
	fits(list: string, entry: ExpressionNode | ExpressionListMap): readonly RowQuestion[] | undefined {
		const type = listType(this.definition, list)!
		const parts = this.parts(list, entry)
		return this.attempt(() => [
			...parts.flatMap(part => this.fields(list, part)),
			...(type.identity === undefined ? [] : this.distinct(type.identity, parts, list)),
			...(type.maxItems === undefined || (parts.length === 1 && parts[0]!.source === list) ? [] : [this.size(parts, type.maxItems)]),
		])
	}

	/** 一份的每一筆的欄位。照抄的欄位，決定它有沒有的欄位也照抄時，本來就放得進去。 */
	private fields(list: string, part: Part): readonly RowQuestion[] {
		const type = listType(this.definition, list)!
		const copied = (field: string): boolean => {
			const cell = bare(part.cells[field]!)
			const condition = onlyIfOf(type.fields[field]!)
			return part.source === list && 'field' in cell && cell.field === field && !cell.follow && (cell.of === undefined || cell.of === part.as) && (!condition || copied(condition.key))
		}
		// 必填的卻一定沒有值：整份求不出值，不是放不進去。
		const asked = Object.keys(type.fields)
			.filter(field => !copied(field) && !(alwaysAbsent(part.cells[field]!)))
		if (asked.length === 0)
			return []
		const row = this.rowOf(part)
		const given = this.given(this.kept(part, row))
		const base = this.name('cell')
		const name = (field: string): string => `${base}.${field}`
		const written = new Set(asked)
		// 全部寫得出來才放進定義：中途放棄（{@link NotRows}）時留下一部分的話，`onlyIf` 會指到沒有寫進去的欄位。
		const formulas: typeof this.formulas = {}
		for (const field of written) {
			const condition = onlyIfOf(type.fields[field]!)
			if (condition)
				written.add(condition.key)
			formulas[name(field)] = { type: renamed(cellType(this.definition, type, field), name), expression: this.on(bare(part.cells[field]!), part.as, row) as ExpressionNode }
		}
		Object.assign(this.formulas, formulas)
		return asked.map(field => ({ kind: 'range', name: name(field), given }))
	}

	/** 識別值不重複：每一份自己的任意兩筆，和不同的兩份各一筆。 */
	private distinct(identity: string, parts: readonly Part[], list: string): readonly RowQuestion[] {
		const type = listType(this.definition, list)!
		const differ = (a: Part, b: Part, apart: (rows: readonly [Row | undefined, Row | undefined]) => readonly Predicate[]): RowQuestion => {
			const [first, second] = [this.rowOf(a), this.rowOf(b)]
			return this.always({ op: 'neq', args: [this.on(bare(a.cells[identity]!), a.as, first), this.on(bare(b.cells[identity]!), b.as, second)] }, [...this.kept(a, first), ...this.kept(b, second), ...apart([first, second])])
		}
		return parts.flatMap((part, index) => {
			const from = listType(this.definition, part.source)!
			const others = parts.slice(index + 1)
				.map(other => differ(part, other, () => []))
			if (part.source === SINGLE || partKeepsIdentity(this.definition, type, { node: { op: 'collect', list: part.source, ...(part.as === undefined ? {} : { as: part.as }) }, source: part.source, cells: part.cells } as unknown as ListPart))
				return others
			if (from.identity === undefined)
				throw new NotRows()
			const own = from.identity
			return [differ(part, part, ([a, b]) => [{ op: 'neq', args: [a!.noun(own), b!.noun(own)] }]), ...others]
		})
	}

	/** 筆數：不看拿掉了幾筆，用原本的整個前提。 */
	private size(parts: readonly Part[], maxItems: number): RowQuestion {
		const name = this.name('size')
		const counts = parts.map((part): ExpressionNode => part.source === SINGLE ? ONE : { op: 'count', list: part.source })
		this.predicates[name] = { predicate: { op: 'lte', args: [counts.reduce((sum, count) => ({ op: 'add', args: [sum, count] })), { literal: { type: 'integer', value: String(maxItems) } }] } }
		return { kind: 'always', name, given: this.assume === undefined ? [] : [this.assume] }
	}

	/**
	 * 改過之後的 `list` 的 `field` 的每個值，是不是都直接取自來源輸入裡指到 `target` 的 ref，或 `target` 自己的識別欄位。來源輸入的 ref 都指得到，所以 `target` 沒有改到時不用再證。
	 *
	 * 經過清單公式時看公式的每一份從哪裡來，不看它宣告的型別：集合的公式改寫之後（open-sets.ts），欄位的型別是識別欄位的，看不出是 ref。
	 */
	copiesRefs(list: string, field: string, target: string, own: ExpressionNode | ExpressionListMap): boolean {
		const identity = listType(this.definition, target)!.identity!
		/** 同一個公式可能從好幾條路走到。 */
		const known = new Map<string, boolean>()
		const copied = (parts: readonly Pick<Part, 'source' | 'as' | 'cells'>[], key: string): boolean => parts.every(({ source, as, cells }) => {
			const formula = listFormulaOf(this.definition, source)
			const reads = (first: string, follow: readonly string[] = []): boolean => {
				if (formula) {
					const at = JSON.stringify([source, first])
					const found = follow.length === 0 && (known.get(at) ?? copied(formula.parts.map(part => ({ source: part.source, cells: part.cells, ...(part.node.as === undefined ? {} : { as: part.node.as }) })), first))
					known.set(at, found)
					return found
				}
				const walked = followSteps(this.definition, source, first, follow)
				if ('error' in walked)
					return false
				const last = walked.steps.at(-1)!
				const type = listType(this.definition, last.list)!.fields[last.field]!
				return type.type === 'ref' ? type.list === target : last.list === target && last.field === identity
			}
			const every = (cell: Node): boolean => {
				const value = bare(cell)
				if (alwaysAbsent(value))
					return true
				if ('op' in value)
					return value.op === 'if' ? every(value.then) && every(value.else) : value.op === 'coalesce' && value.args.every(every)
				return 'field' in value && (value.of === undefined || value.of === as) && reads(value.field, value.follow)
			}
			return every(cells[key]!)
		})
		return copied(this.parts(list, own), field)
	}

	/** 改過之後，`list` 的 `field` 指到的 `target` 都還有那一筆。`own`、`other` 是兩份清單的 `followUp`。 */
	linked(list: string, field: string, target: string, own: ExpressionNode | ExpressionListMap | undefined, other: ExpressionNode | ExpressionListMap | undefined): readonly RowQuestion[] | undefined {
		const identity = listType(this.definition, target)!.identity!
		const { optional } = listType(this.definition, list)!.fields[field]!
		const after = this.parts(target, other)
		return this.attempt(() => this.parts(list, own)
			.flatMap(part => leaves(part.cells[field]!)
				.map(({ value, when }) => {
					const row = this.rowOf(part)
					const read = this.on(value, part.as, row)
					const given: Predicate[] = [...this.kept(part, row), ...when.map(item => this.on(item, part.as, row)), ...(optional ? [{ op: 'isPresent', args: [read] } as Predicate] : [])]
					/** 改之前一定有的、可能就是指到的那一筆。 */
					const found: Row[] = []
					const from = 'field' in value && !value.follow ? listType(this.definition, part.source)!.fields[value.field]! : undefined
					if (from?.type === 'ref' && from.list === target) {
						const pointed = this.row(target)
						given.push({ op: 'eq', args: [pointed.noun(identity), read] }, ...this.about(pointed))
						found.push(pointed)
					}
					else if (part.source === target && 'field' in value && !value.follow && value.field === identity) {
						found.push(row!)
					}
					for (const fact of this.facts) {
						if (fact.every || fact.list !== target)
							continue
						const some = this.row(target)
						given.push(...this.stated(fact, some), ...this.about(some))
						found.push(some)
					}
					const points = after.flatMap((next): Predicate[] => {
						const same = (from: Row | undefined): Predicate => ({ op: 'eq', args: [this.on(bare(next.cells[identity]!), next.as, from), read] })
						if (next.source === SINGLE)
							return [same(undefined)]
						return next.source === target && !next.limited ? found.map((from): Predicate => ({ op: 'all', args: [...(next.where ? [this.on(next.where, next.as, from)] : []), same(from)] })) : []
					})
					if (points.length === 0)
						throw new NotRows()
					return this.always({ op: 'any', args: points }, given)
				})))
	}
}

/** 一個欄位可能取的每個值，和走到它的條件；一定沒有值的不列。 */
function leaves(cell: Node, when: readonly Predicate[] = []): readonly { readonly value: Node, readonly when: readonly Predicate[] }[] {
	const value = bare(cell)
	if (alwaysAbsent(value))
		return []
	return 'op' in value && value.op === 'if'
		? [...leaves(value.then, [...when, value.condition]), ...leaves(value.else, [...when, { op: 'not', args: [value.condition] }])]
		: [{ value, when }]
}
