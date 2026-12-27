// 只問一個定義自己直接讀到的（主張 `given`、`settled` 的 `own`，D498 (1)）。
//
// 引用的公式或 Predicate 自己會讀到沒有的值、或 `collect` 會並列時，求值停在那裡：引用它的定義後面還讀了什麼，要看寫的順序才看得到。這裡改寫出一份定義：引用的（遞移地）
// 公式和 Predicate 換成複本 `<名稱>#given`，複本裡拿沒有的值來算的地方改用一個任意的值（多出來的名詞 `#given.<編號>`），所以複本不會讀到沒有的值；`collect` 並列時取位置最前面的那一筆，所以也不會並列。其餘的
// 求值（包括 `isPresent`）照原本的。被問的定義自己不改，它讀到沒有的值還是求不出。前提（`assume`）照原本的定義，不用複本。
//
// 主張 `divided`（D540）只問自己寫的除法會不會除以 0，所以別的失敗都要讓開：複本裡的除法除數是 0 時、公式超出宣告的範圍時也換成任意的值，被問的 Predicate 自己讀到沒有的值時也是，
// 只留下它自己寫的除法。求值真的因為自己的除法失敗的輸入，在那之前讀到的都求得出來，和改寫之後相同，所以不管任意的值是多少都找得到。這裡還擋不住的失敗（文字的長度和樣式、清單的
// 筆數和重複的識別值、`onlyIf`）留著，由主張回報看不出來的輸入。
import type { DeepReadonly } from '../core/types'
import type { CompiledExpression, ValidatedExpressionDefinition } from './definition'
import type { ListFormula, ListPart, Reach } from './lists'
import type { ExpressionClaim } from './proof'
import type { ExpressionAbsentSource, ExpressionCollect, ExpressionDefinition, ExpressionDiagnostic, ExpressionFormula, ExpressionInputs, ExpressionListSource, ExpressionLiteral, ExpressionNode, ExpressionPredicate, ExpressionPredicateDefinition, ExpressionProperty, ExpressionScalarType } from './types'
import { compare, exact } from './arithmetic'
import { compileExpression, handleOf } from './definition'
import { entering, fieldScalar, followSteps, listFormulaOf, listType, readFrom } from './lists'
import { NEXT } from './open-sets'
import { rangesOf } from './ranges'
import { listName, notLowered, renamed } from './records'
import { numericBound, numericLiteral, shownNumber } from './time'

const COPY = '#given'
const FRESH = '#given.'
/** 複本還沒看範圍的值（`divided`）。 */
const RAW = '#given#raw'

/** 改寫出來的定義上的診斷換回作者寫的：複本裡的運算式和原本的不一樣，位置只指到那一個定義。 */
export function originalDiagnostic(issue: ExpressionDiagnostic): ExpressionDiagnostic {
	const { path: [kind, name], absent } = issue
	return {
		...issue,
		...(typeof name === 'string' && original(name) !== name ? { path: [kind!, original(name)] } : {}),
		// 展開之後的定義裡，清單只寫名稱：名詞或清單公式。
		...(absent
			? { absent: Object.fromEntries(Object.entries(absent)
					.map(([key, value]) => [key, typeof value === 'string' && key !== 'field' ? original(value) : value])) as ExpressionAbsentSource }
			: {}),
	}
}
function original(name: string): string {
	const mark = [RAW, COPY].find(item => name.endsWith(item))
	return mark ? name.slice(0, -mark.length) : name
}

/** 拿掉多出來的名詞。 */
export function originalInputs(inputs: ExpressionInputs): ExpressionInputs {
	return Object.fromEntries(Object.entries(inputs)
		.filter(([name]) => !name.startsWith(FRESH)))
}

function required(type: DeepReadonly<ExpressionScalarType>): ExpressionScalarType {
	const { optional: _optional, onlyIf: _onlyIf, within: _within, tied: _tied, ...rest } = type
	return rest as ExpressionScalarType
}

function typeOfLiteral(literal: ExpressionLiteral): ExpressionScalarType {
	switch (literal.type) {
		case 'enum':
			return { type: 'enum', values: [literal.value] }
		case 'set':
			return { type: 'set', values: literal.values }
		case 'boolean':
		case 'text':
		case 'instant':
			return { type: literal.type }
		case 'integer':
			return { type: 'integer', ...(literal.unit === undefined ? {} : { unit: literal.unit }) }
		default: {
			const scale = /\.(\d+)/.exec(literal.value)?.[1]!.length ?? 0
			return { type: literal.type, scale, ...('currency' in literal ? { currency: literal.currency } : {}), ...('unit' in literal && literal.unit !== undefined ? { unit: literal.unit } : {}) } as ExpressionScalarType
		}
	}
}

type NumericType = Extract<ExpressionScalarType, { type: 'integer' | 'decimal' | 'money' | 'duration' | 'instant' }>
function isNumeric(type: DeepReadonly<ExpressionScalarType>): type is NumericType {
	return ['integer', 'decimal', 'money', 'duration', 'instant'].includes(type.type)
}
/** 這個型別的一個數值；時間寫成 ISO 8601。 */
function numeral(type: DeepReadonly<NumericType>, value: string): ExpressionNode {
	const unit = 'unit' in type && type.unit !== undefined ? { unit: type.unit } : {}
	return { literal: type.type === 'money' ? { type: 'money', currency: type.currency, value, ...unit } : { type: type.type, value, ...unit } as ExpressionLiteral }
}

const firstOf = <T>(items: readonly (T | undefined)[]): T | undefined => items.find(item => item !== undefined)

export interface OwnReads {
	readonly handle: ValidatedExpressionDefinition
	readonly claim: ExpressionClaim
}

/**
 * 把帶 `own` 的主張換成改寫出來的定義上的同一個主張。`claim` 已經讀過、指得到定義。`selves` 是也算它自己的公式：一筆 `record` 展開成好幾個公式（lowering.ts），它們之間的
 * 引用不換成複本。
 */
export function ownReads(compiled: CompiledExpression, selves: readonly string[], claim: { readonly kind: 'given' | 'settled' | 'divided', readonly formula?: string, readonly predicate?: string, readonly property?: string, readonly assume?: string }): OwnReads {
	const definition = compiled.definition as ExpressionDefinition
	const nouns: Record<string, ExpressionDefinition['nouns'][string]> = { ...definition.nouns }
	let count = 0
	const fresh = (type: DeepReadonly<ExpressionScalarType>): ExpressionNode => {
		const noun = `${FRESH}${count++}`
		nouns[noun] = { type: required(type) }
		return { noun }
	}
	const dividing = claim.kind === 'divided'
	const ranges = dividing ? rangesOf(compiled, 'refined') : undefined
	/** 正在寫複本；`divided` 的被問的 Predicate 自己也改寫，但是它的除法留著。 */
	let copying = true
	/** 讀到的東西沒有值時用的任意的值。`divided` 時同一個東西讀幾次都是同一個值，「大於 0 才拿它來除」這種寫法才不會變成除以 0。 */
	const stands = new Map<string, ExpressionNode>()
	const standIn = (value: ExpressionNode, type: DeepReadonly<ExpressionScalarType>): ExpressionNode => {
		if (!dividing)
			return fresh(type)
		const key = JSON.stringify([value, type])
		const known = stands.get(key) ?? fresh(type)
		stands.set(key, known)
		return known
	}
	/** 複本裡的除法：除數是 0 時是任意的值。 */
	function quotient(value: Extract<ExpressionNode, { op: 'mul' | 'div' }>, args: readonly [ExpressionNode, ExpressionNode], list: Reach<string> | undefined): ExpressionNode {
		const divided = { ...value, args } as ExpressionNode
		const [, divisor] = value.args
		const type = compiled.products.get(value)
		const by = typeOf(divisor, list)
		if (!type || !by || !isNumeric(by) || ('literal' in divisor && compare(exact(numericLiteral(divisor.literal as Parameters<typeof numericLiteral>[0])), exact('0')) !== 0))
			return divided
		return { op: 'if', condition: { op: 'eq', args: [args[1], numeral(by, by.type === 'duration' ? 'PT0S' : '0')] }, then: fresh(type), else: divided }
	}
	/** 有值時在宣告的範圍裡；沒有範圍、或不是用大小寫範圍的型別是 undefined（enum 的值在定義時就檢查過）。 */
	function inRange(value: ExpressionNode, type: DeepReadonly<ExpressionScalarType>): ExpressionPredicate | undefined {
		if (!isNumeric(type))
			return undefined
		// 沒有寫的時間點，端點是可以寫的範圍。
		const [min, max] = type.type === 'instant' ? [type.min ?? shownNumber('instant', numericBound(type, 'min')!)!, type.max ?? shownNumber('instant', numericBound(type, 'max')!)!] : [type.min, type.max]
		const bounds: ExpressionPredicate[] = [
			...(min === undefined ? [] : [{ op: 'gte', args: [value, numeral(type, min)] } as ExpressionPredicate]),
			...(max === undefined ? [] : [{ op: 'lte', args: [value, numeral(type, max)] } as ExpressionPredicate]),
		]
		return bounds.length === 0 ? undefined : bounds.length === 1 ? bounds[0]! : { op: 'all', args: bounds }
	}
	/** 超出宣告的範圍時是任意的值；`within` 是值域分析說一定放得進去（除數可能是 0 的除法，它當成什麼值都可能，換掉的除法也就算在裡面）。 */
	function bounded(value: ExpressionNode, type: DeepReadonly<ExpressionScalarType>, within: boolean): ExpressionNode {
		const condition = dividing && !within ? inRange(value, type) : undefined
		if (!condition)
			return value
		const kept: ExpressionNode = { op: 'if', condition, then: value, else: fresh(type) }
		return type.optional === true ? { op: 'if', condition: { op: 'isPresent', args: [value] }, then: kept, else: { absent: true } } : kept
	}

	/** 運算式的值是哪一種；看不出來時是 undefined（乘除的單位和小數位數要另外算，只有 `divided` 查）。 */
	function typeOf(node: ExpressionNode, list: Reach<string> | undefined): DeepReadonly<ExpressionScalarType> | undefined {
		if ('literal' in node)
			return typeOfLiteral(node.literal)
		if ('noun' in node)
			return definition.nouns[node.noun]!.type as ExpressionScalarType
		if ('formula' in node)
			return definition.formulas![node.formula]!.type as ExpressionScalarType
		if ('field' in node)
			return (followSteps(definition, readFrom(node, list), node.field, node.follow) as { type: ExpressionScalarType }).type
		if ('position' in node)
			return { type: 'integer' }
		if ('absent' in node)
			return undefined
		if ('record' in node)
			return notLowered()
		switch (node.op) {
			case 'checked':
				return typeOf(node.arg, list)
			case 'if':
				return typeOf(node.then, list) ?? typeOf(node.else, list)
			case 'coalesce':
			case 'min':
			case 'max':
			case 'union':
			case 'intersect':
			case 'difference':
				return firstOf(node.args.map(arg => typeOf(arg, list)))
			case 'add':
			case 'sub': {
				// 時間點加減期間是時間點，兩個時間點相減是期間（D465）；其他的兩邊同一種。
				const types = node.args.map(arg => typeOf(arg, list))
				const instants = types.filter(type => type?.type === 'instant')
				return instants.length === 2 ? { type: 'duration' } : instants[0] ?? firstOf(types)
			}
			case 'round':
				return typeOf(node.arg, list)
			case 'sum':
			case 'unionOver':
			case 'intersectOver':
			case 'collect':
				return typeOf(node.of!, entering(listName(node.list), node, list))
			case 'count':
				return { type: 'integer' }
			case 'foldCase':
				return { type: 'text' }
			default:
				return dividing ? compiled.products.get(node) : undefined
		}
	}
	/** 沿 ref 讀時，經過的 ref 都有值的條件；一定都有值時是 undefined。 */
	function reachable(node: { readonly field: string, readonly of?: string, readonly follow?: readonly string[] }, list: Reach<string>): ExpressionPredicate | undefined {
		const keys = [node.field, ...node.follow ?? []]
		const { steps } = followSteps(definition, readFrom(node, list), node.field, node.follow) as { steps: readonly { list: string, field: string }[] }
		const passed = steps.slice(0, -1)
			.flatMap((step, at): ExpressionPredicate[] => listType(definition, step.list)!.fields[step.field]!.optional
				? [{ op: 'isPresent', args: [{ field: node.field, ...(node.of === undefined ? {} : { of: node.of }), ...(at === 0 ? {} : { follow: keys.slice(1, at + 1) }) }] }]
				: [])
		return passed.length === 0 ? undefined : passed.length === 1 ? passed[0]! : { op: 'all', args: passed }
	}

	/** 選到的 `record` 每個欄位各是一個 `collect`，用的是同一個 `where` 和 `orderBy`（lowering.ts）：複本也共用一份，任意的值相同，選的才是同一筆。 */
	const choices = new WeakMap<object, Pick<ExpressionCollect, 'where' | 'orderBy'>>()
	function choice({ where, orderBy }: ExpressionCollect, inner: Reach<string>): Pick<ExpressionCollect, 'where' | 'orderBy'> {
		const source = orderBy ?? where
		const known = source && choices.get(source)
		if (known)
			return known
		const copied = {
			...(where ? { where: predicate(where, inner) } : {}),
			...(orderBy ? { orderBy: orderBy.map(key => ({ ...key, by: node(key.by, inner, true, typeOf(key.by, inner)) })) } : {}),
		}
		if (source)
			choices.set(source, copied)
		return copied
	}

	/** 讀的清單：清單公式換成複本，名詞照原本的。 */
	const listed = (list: ExpressionListSource): { readonly list: string } => {
		const name = listName(list)
		return { list: listFormulaOf(definition, name) ? `${name}${COPY}` : name }
	}
	/** 清單公式的 ref 欄位在複本裡：任意的值不一定指得到對方的一筆，所以沒有值的地方留著沒有值。只有這幾種寫法（definition.ts 的 `checkListFields`）。 */
	function pointer(value: ExpressionNode, list: Reach<string>): ExpressionNode {
		if ('field' in value) {
			const condition = reachable(value, list)
			return condition ? { op: 'if', condition, then: value, else: { absent: true } } : value
		}
		if (!('op' in value))
			return value
		switch (value.op) {
			case 'if':
				return { ...value, condition: predicate(value.condition, list), then: pointer(value.then, list), else: pointer(value.else, list) }
			case 'coalesce':
				return { ...value, args: value.args.map(arg => pointer(arg, list)) }
			case 'checked': {
				const { needs, evaluated, required: _required, certain: _certain, ...rest } = value
				const checked: ExpressionNode = { ...rest, ...(evaluated ? { evaluated: evaluated.map(item => node(item, list, false)) } : {}), arg: pointer(value.arg, list) }
				return needs ? { op: 'if', condition: { op: 'all', args: needs.map((item): ExpressionPredicate => ({ op: 'isPresent', args: [node(item, list, false)] })) }, then: checked, else: { absent: true } } : checked
			}
			default:
				return value
		}
	}
	/**
	 * 清單公式的一份 `collect` 的複本：必填的欄位沒有值時改用任意的值，可以不給的 `record` 裡必填的只在那個 `record` 有給時。必填的 ref 沒有值的那一筆不留下來。
	 */
	function listCopy(name: string, type: ListFormula['type'], { node: collect, cells }: ListPart): ExpressionNode {
		const value = collect as ExpressionCollect
		const item = entering(value.list as string, value, undefined)
		const present = (arg: ExpressionNode): ExpressionPredicate => ({ op: 'isPresent', args: [arg] })
		const kept: ExpressionPredicate[] = []
		const record = Object.fromEntries(Object.entries(cells as Readonly<Record<string, ExpressionNode>>)
			.map(([field, cell]): readonly [string, ExpressionNode] => {
				const declared = type.fields[field]!
				const scalar = fieldScalar(definition, declared)
				const outer = 'tied' in declared && declared.tied === true ? node(cells[declared.within!] as ExpressionNode, item, false) : undefined
				if (declared.type === 'ref') {
					const copied = pointer(cell, item)
					if (!declared.optional || outer)
						kept.push(outer ? { op: 'any', args: [{ op: 'not', args: [present(outer)] }, present(copied)] } : present(copied))
					return [field, copied]
				}
				const copied = bounded(node(cell, item, !declared.optional, scalar), scalar, ranges?.lists.get(name)?.cells[field]?.within === true)
				return [field, outer ? { op: 'if', condition: present(outer), then: { op: 'coalesce', args: [copied, fresh(scalar)] }, else: { absent: true } } : copied]
			}))
		const { where, ...chosen } = choice(value, item)
		const all = [...(where ? [where] : []), ...kept]
		// 讀的清單沒有給（`needs`）時，複本裡是一筆都沒有。
		return { ...value, ...listed(value.list), ...chosen, ...(all.length === 0 ? {} : { where: all.length === 1 ? all[0]! : { op: 'all', args: all } }), ...(value.limit ? { limit: node(value.limit, undefined, true, { type: 'integer' }) } : {}), of: { record }, placed: true }
	}

	/** 複本裡的運算式。`operand` 是拿它來算（一定要有值），`expected` 是看不出是哪一種值時用的型別。 */
	function node(value: ExpressionNode, list: Reach<string> | undefined, operand: boolean, expected?: DeepReadonly<ExpressionScalarType>): ExpressionNode {
		if ('literal' in value || 'position' in value)
			return value
		if ('absent' in value)
			return operand && expected ? standIn(value, expected) : value
		if ('noun' in value || 'formula' in value || 'field' in value) {
			const type = typeOf(value, list)!
			const read: ExpressionNode = 'formula' in value ? { formula: `${value.formula}${COPY}` } : value
			const optional = 'field' in value ? lastOptional(value, list!) : type.optional === true
			const given: ExpressionNode = operand && optional ? { op: 'coalesce', args: [read, standIn(value, type)] } : read
			const condition = 'field' in value ? reachable(value, list!) : undefined
			return condition ? { op: 'if', condition, then: given, else: standIn(value, type) } : given
		}
		if ('record' in value)
			return notLowered()
		const inner = (item: ExpressionNode, type?: DeepReadonly<ExpressionScalarType>): ExpressionNode => node(item, list, true, type)
		switch (value.op) {
			case 'checked': {
				const type = typeOf(value.arg, list) ?? expected
				const { needs, required, certain: _certain, ...rest } = value
				const checked: ExpressionNode = {
					...rest,
					...(value.evaluated ? { evaluated: value.evaluated.map(item => node(item, list, false)) } : {}),
					arg: node(value.arg, list, operand || required !== undefined, type),
				}
				// 要有值的沒有值時是讀到沒有的值：複本裡換成任意的值。
				if (!needs || !type)
					return checked
				return { op: 'if', condition: { op: 'all', args: needs.map((item): ExpressionPredicate => ({ op: 'isPresent', args: [node(item, list, false)] })) }, then: checked, else: fresh(type) }
			}
			case 'if': {
				const type = expected ?? typeOf(value, list)
				return { ...value, condition: predicate(value.condition, list), then: node(value.then, list, operand, type), else: node(value.else, list, operand, type) }
			}
			case 'coalesce': {
				const type = expected ?? typeOf(value, list)
				return { ...value, args: value.args.map((arg, index) => node(arg, list, operand && index === value.args.length - 1, type)) }
			}
			case 'sum':
				return { ...value, ...listed(value.list), of: node(value.of, entering(listName(value.list), value, list), true), ...(value.where ? { where: predicate(value.where, entering(listName(value.list), value, list)) } : {}) }
			case 'unionOver':
			case 'intersectOver':
				return { ...value, ...listed(value.list), of: node(value.of, entering(listName(value.list), value, list), true) }
			case 'count':
				return 'arg' in value ? { ...value, arg: inner(value.arg) } : { ...value, ...listed(value.list), ...(value.where ? { where: predicate(value.where, entering(listName(value.list), value, list)) } : {}) }
			case 'round':
			case 'foldCase':
				return { ...value, arg: inner(value.arg) }
			case 'collect': {
				const item = entering(listName(value.list), value, list)
				const type = typeOf(value.of!, item) ?? expected
				const taken: ExpressionNode = { ...value, ...listed(value.list), ...choice(value, item), of: node(value.of!, item, false, type), placed: true }
				// 一筆符合的都沒有，或選到的沒有值。
				return operand && type ? { op: 'coalesce', args: [taken, fresh(type)] } : taken
			}
			default: {
				const type = firstOf(value.args.map(arg => typeOf(arg, list)))
				const args = value.args.map(arg => inner(arg, value.op === 'mul' || value.op === 'div' ? undefined : type))
				return dividing && copying && value.op === 'div' ? quotient(value, args as [ExpressionNode, ExpressionNode], list) : { ...value, args } as ExpressionNode
			}
		}
	}
	function lastOptional(value: { readonly field: string, readonly of?: string, readonly follow?: readonly string[] }, list: Reach<string>): boolean {
		const { list: at, field } = (followSteps(definition, readFrom(value, list), value.field, value.follow) as { steps: readonly { list: string, field: string }[] }).steps.at(-1)!
		return listType(definition, at)!.fields[field]!.optional === true
	}
	function predicate(value: ExpressionPredicate, list: Reach<string> | undefined): ExpressionPredicate {
		if ('predicate' in value)
			return { predicate: `${value.predicate}${COPY}` }
		switch (value.op) {
			case 'all':
			case 'any':
				return { op: value.op, args: value.args.map(arg => predicate(arg, list)) }
			case 'not':
				return { op: 'not', args: [predicate(value.args[0], list)] }
			case 'isPresent':
				return { op: 'isPresent', args: [node(value.args[0], list, false)] }
			case 'forall':
			case 'exists':
				return { ...value, ...listed(value.list), holds: predicate(value.holds, entering(listName(value.list), value, list)) }
			case 'in': {
				const [left, options] = value.args
				const type = firstOf([left, ...options].map(arg => typeOf(arg, list)))
				return { op: 'in', args: [node(left, list, true, type), options.map(option => node(option, list, true, type))] }
			}
			case 'contains':
				// 一邊是集合，一邊是它的一個值：型別各看各的。
				return { ...value, args: value.args.map(arg => node(arg, list, true, typeOf(arg, list))) } as unknown as ExpressionPredicate
			default: {
				const type = firstOf(value.args.map(arg => typeOf(arg, list)))
				return { ...value, args: value.args.map(arg => node(arg, list, true, type)) } as unknown as ExpressionPredicate
			}
		}
	}

	const own = new Set([...selves, ...(claim.formula === undefined ? [] : [claim.formula])])
	/** 被問的定義自己：只把引用換成複本。 */
	const redirected = <T>(value: T): T => {
		if (Array.isArray(value))
			return value.map(redirected) as T
		if (typeof value !== 'object' || value === null)
			return value
		const reference = value as { formula?: unknown, predicate?: unknown }
		if (typeof reference.formula === 'string')
			return own.has(reference.formula) ? value : { ...value, formula: `${reference.formula}${COPY}` }
		if (typeof reference.predicate === 'string')
			return { ...value, predicate: `${reference.predicate}${COPY}` }
		return 'literal' in value
			? value
			: Object.fromEntries(Object.entries(value)
				.map(([key, item]) => [key, key === 'list' && typeof item === 'string' && !own.has(item) ? listed(item).list : redirected(item)])) as T
	}
	const formulas: Record<string, ExpressionFormula> = { ...definition.formulas }
	const predicates: Record<string, ExpressionPredicateDefinition> = { ...definition.predicates }
	for (const [name, formula] of Object.entries(definition.formulas ?? {})) {
		const list = listFormulaOf(definition, name)
		if (list) {
			const copies = list.parts.map(part => listCopy(name, list.type, part))
			// 複本不看 `needs`，但裡面的名詞還是作者用到的：反例要有它們的值，才能直接拿去求值。
			if (list.parts.some(part => part.needs.length > 0))
				copies[0] = compiled.dependencies.formulas[name]!.transitiveNouns.reduce<ExpressionNode>((arg, reads) => ({ op: 'checked', reads, arg }), copies[0]!)
			formulas[`${name}${COPY}`] = { type: formula.type, expression: copies.length === 1 ? copies[0]! : { op: 'concat', args: copies } }
			continue
		}
		// 不是 `optional` 的公式一定要有值；可以不給的 `record` 裡必填的欄位，外層有給時一定要有值。
		const outer = compiled.tied?.get(name)
		const scalar = formula.type as ExpressionScalarType
		const body = node(formula.expression, undefined, !scalar.optional || outer !== undefined, scalar)
		const copied = inRangeOf(name, body, scalar)
		formulas[`${name}${COPY}`] = { type: renamed(formula.type as ExpressionScalarType, other => `${other}${COPY}`), expression: outer === undefined ? copied : { op: 'if', condition: { op: 'isPresent', args: [{ formula: `${outer}${COPY}` }] }, then: copied, else: { absent: true } } }
	}
	/** {@link bounded}；值先放在一個沒有寫範圍的公式，清單的合計這種才不會算好幾次。時間點沒有寫也有範圍，照樣寫好幾次。 */
	function inRangeOf(name: string, body: ExpressionNode, type: ExpressionScalarType): ExpressionNode {
		const within = ranges?.formulas.get(name)?.within === true
		if (!dividing || within || !isNumeric(type) || type.type === 'instant')
			return bounded(body, type, within)
		const { min: _min, max: _max, ...open } = required(type) as NumericType
		formulas[`${name}${RAW}`] = { type: { ...open, ...(type.optional ? { optional: true } : {}) } as ExpressionScalarType, expression: body }
		return bounded({ formula: `${name}${RAW}` }, type, within)
	}
	for (const [name, item] of Object.entries(definition.predicates ?? {}))
		predicates[`${name}${COPY}`] = { predicate: predicate(item.predicate, undefined) }
	const redirect = (name: string): void => {
		formulas[name] = { ...definition.formulas![name]!, expression: redirected(definition.formulas![name]!.expression) }
	}
	const properties: Record<string, ExpressionProperty> = {}
	if (claim.property !== undefined) {
		// 集合的新內容是另外寫成的清單公式（open-sets.ts），也算性質自己的。
		const next = Object.values(definition.properties![claim.property]!.followUp ?? {})
			.flatMap(entry => 'formula' in entry && entry.formula.startsWith(NEXT) ? [entry.formula] : [])
		next.forEach(name => own.add(name))
		next.forEach(redirect)
		properties[claim.property] = redirected(definition.properties![claim.property]!)
	}
	else if (claim.formula !== undefined) {
		own.forEach(redirect)
	}
	else {
		copying = false
		const { predicate: asked } = definition.predicates![claim.predicate!]!
		predicates[claim.predicate!] = { predicate: dividing ? predicate(asked, undefined) : redirected(asked) }
	}
	const derived = compileExpression({ nouns, formulas, predicates, ...(claim.property === undefined ? {} : { properties }) }, compiled.limits, true)
	// 原本的定義通過檢查，複本只多了同一種型別的 `coalesce`，一定也通過；不通過是這個檔案的錯。
	if (!('order' in derived))
		throw new Error(`Internal error: the definition for own reads does not compile: ${JSON.stringify(derived)}`)
	return { handle: handleOf({ ...derived, copies: true }), claim: claim as ExpressionClaim }
}
