// 性質的改寫（W-03b3、D361、D347 第 4 點）：把一個性質改寫成同一份定義裡多出來的幾個公式和 Predicate，讓既有的區間
// 分析和線性整數算術（證明層）直接處理，不必另外替「兩次求值」寫一套編碼。多出來的名稱都帶 `#`，不是合法的名稱，
// 不會和作者寫的撞名，也不會出現在對外的結果裡。
//
// 一個性質 P 改寫出：
// - `P#assume`：前提。
// - `P#next.<名詞>`：第二組輸入的純量名詞，型別就是那個名詞的型別，所以「值超出名詞的範圍」就是這個公式求值失敗。
// - `P#kept.<list>`：`map` 出來的欄位都在欄位的範圍裡（數出超出範圍的筆數，要是 0）。
// - `P#run.<名稱>`：第二次求值的公式和 Predicate。只有（遞移地）依賴 `followUp` 改到的名詞的才需要複本，其餘兩次求值
//   的結果相同，直接引用原本的。複本裡對改到的名詞的引用換成 `P#next.<名詞>`；`sum` 加總 `map` 過的 list 時，改到的
//   欄位換成 `set` 的運算式（它讀的是來源那一筆的欄位，原樣放進去就對）。空的 list 的 `intersectOver` 是原本可以放的全部值
//   （D466），欄位換掉之後看不出來，所以另外寫一支。
// - `P#holds`：`holds`，帶 `run` 的引用換成上面的複本。
// - `P#reached`：`holds` 求得出值（不論真假），用來問「有沒有輸入走得到 `holds`」。
import type { SourcePath } from '../core/types'
import type { CompiledExpression } from './definition'
import type { Reach } from './lists'
import type { NumericExpressionType } from './time'
import type { ExpressionCollect, ExpressionDefinition, ExpressionFormula, ExpressionListMap, ExpressionListSource, ExpressionLiteral, ExpressionNode, ExpressionPairing, ExpressionPredicate, ExpressionPredicateDefinition, ExpressionScalarType, ExpressionWithinItem } from './types'
import { canonicalDecimal } from '../core/lattice'
import { compileExpression } from './definition'
import { bare, entering, followSteps, listFormulaOf, listType, readFrom } from './lists'
import { ITEM, NEXT } from './open-sets'
import { alwaysAbsent, listName, onlyIfOf, renamed } from './records'
import { isNumericType } from './time'

export interface DerivedProperty {
	/** 多了改寫出來的公式和 Predicate 的定義。 */
	readonly compiled: CompiledExpression
	readonly holds: string
	readonly reached: string
	/** 前提成立時，`followUp` 的每個運算式都求得出值；沒有 `followUp` 時沒有（「會不會讀到沒有的值」用，D498 (1)）。 */
	readonly steps?: string
	/** 要求值成功而且成立的 Predicate：前提，以及每個 `map` 的欄位範圍。 */
	readonly assume: readonly string[]
	/** 要求值成功的公式：第二組輸入的每個純量名詞。 */
	readonly require: readonly string[]
	/** 把改寫出來的定義裡的 path 換回作者寫的定義裡的 path。 */
	readonly locate: (path: SourcePath) => SourcePath
	/**
	 * 改寫不出來的地方（D467 (3)）：第二次求值沿 ref 讀，而經過的 ref 或讀到的 list 被 `followUp` 改了。改寫出來的定義在那裡讀的是第一組
	 * 輸入，不能拿來證明。
	 */
	readonly unsupported?: { readonly path: SourcePath, readonly message: string }
}

/** 改寫時的狀態：`second` 是整段都讀第二組輸入；`list` 是讀得到的每一筆。 */
interface Mode { readonly second: boolean, readonly list?: Reach<Row> }
/** 一筆：`name` 是它的 list，`as` 是改寫之後的代號，`map` 是改到它的 `followUp`；`next` 是整份換成 `followUp` 的清單公式（open-sets.ts、edits.ts），`name` 是那個公式。 */
interface Row { readonly name: string, readonly as?: string, readonly map?: ExpressionListMap, readonly next?: true }

const ONE: ExpressionNode = { literal: { type: 'integer', value: '1' } }
const ALWAYS: ExpressionPredicate = { op: 'eq', args: [ONE, ONE] }

const NEVER: ExpressionPredicate = { op: 'not', args: [ALWAYS] }

const FIRST: Mode = { second: false }
const SECOND: Mode = { second: true }

const cache = new WeakMap<CompiledExpression, Map<string, DerivedProperty>>()

function isMap(entry: ExpressionNode | ExpressionListMap): entry is ExpressionListMap {
	return 'op' in entry && entry.op === 'map'
}
/** 整份的新內容是哪一個清單公式（open-sets.ts、edits.ts）。 */
function nextList(entry: ExpressionNode | ExpressionListMap): string | undefined {
	return 'formula' in entry && entry.formula.startsWith(NEXT) ? entry.formula : undefined
}

/** 欄位範圍的一端寫成和欄位同型別的字面值（時間的範圍本來就是 ISO 8601 的字面值）。 */
export function boundLiteral(type: NumericExpressionType, bound: string): ExpressionNode {
	if (type.type === 'duration' || type.type === 'instant')
		return { literal: { type: type.type, value: bound } }
	const value = canonicalDecimal(bound)
	const unit = type.unit === undefined ? {} : { unit: type.unit }
	const literal: ExpressionLiteral = type.type === 'money'
		? { type: 'money', currency: type.currency, value, ...unit }
		: { type: value.includes('.') ? 'decimal' : 'integer', value, ...unit }
	return { literal }
}

/**
 * 一個性質改寫出來的定義；同一份定義的同一個性質只改寫一次。`asked` 是問會不會讀到沒有的值（{@link DerivedProperty.steps}）：只有這時才多出那個 Predicate，
 * 它的字面值會讓其他主張多看幾種情況。
 */
export function deriveProperty(compiled: CompiledExpression, name: string, asked = false): DerivedProperty {
	const known = cache.get(compiled) ?? new Map<string, DerivedProperty>()
	cache.set(compiled, known)
	const id = asked ? `${name}?` : name
	const existing = known.get(id)
	if (existing)
		return existing
	const { definition, dependencies } = compiled
	/** 每個 `intersectOver` 在空的 list 時的值（D466），以它在定義裡的節點為 key。 */
	const universes = new Map([...compiled.universes].map(([path, values]) => [(JSON.parse(path) as SourcePath).reduce<unknown>((at, step) => (at as Record<string | number, unknown>)[step], definition), values]))
	const property = definition.properties![name]!
	// `edit` 已經改寫成 `map` 或清單公式（edits.ts）。
	const followUp = (property.followUp ?? {}) as Readonly<Record<string, ExpressionNode | ExpressionListMap>>
	const changed = new Set(Object.keys(followUp))
	const hidden = (part: string): string => `${name}#${part}`
	/** 第二次求值時這個公式或 Predicate 的名稱：不依賴改到的名詞時就是原本的。 */
	const second = (kind: 'formulas' | 'predicates', target: string): string =>
		dependencies[kind][target]!.transitiveNouns.some(noun => changed.has(noun)) ? hidden(`run.${target}`) : target
	/** 複本裡有欄位被換成 `set` 的運算式的，path 對不回原本的定義。 */
	const inlined = new Set<string>()
	let owner = ''
	/** 第二次求值沿著被改的 ref 讀的複本（D467 (3)）。 */
	const unsupported = new Set<string>()
	let rows = 0
	/**
	 * 整份的新內容裡，ref 欄位 `field` 一定指得到原本的一筆：每一份都直接取自來源的 ref 欄位，或沒有值。別的值（改過的、新增的）可能指不到任何一筆：求值時那組輸入不算（參照完整性），但證明的
	 * 限制會因此無解，等於把它當成不存在，所以不沿它讀。
	 */
	const pointsBack = (next: string, field: string): boolean => field === ITEM || listFormulaOf(definition, next)!.parts.every(({ source, cells }) => {
		const cell = bare(cells[field]!)
		return alwaysAbsent(cell as ExpressionNode) || ('field' in cell && !cell.follow && listType(definition, source)!.fields[cell.field]!.type === 'ref')
	})
	/** `noun` 的 `followUp` 可能改了 ref 或識別欄位的值。 */
	const repoints = (noun: string): boolean => {
		const [entry, type] = [followUp[noun]!, listType(definition, noun)]
		const next = nextList(entry)
		if (next !== undefined) {
			return Object.keys(type!.fields)
				.some(field => type!.fields[field]!.type === 'ref' && !pointsBack(next, field))
		}
		return isMap(entry) && Object.keys(entry.set)
			.some(field => type!.fields[field]!.type === 'ref' || type!.identity === field)
	}
	/** 逐筆求值的地方：第二次求值時 `map` 過的 list 的欄位換成 `set` 的運算式。 */
	const each = (operator: { readonly list: ExpressionListSource, readonly as?: string } & ExpressionPairing, mode: Mode): Mode => {
		const list = listName(operator.list)
		const entry = (mode.second || operator.run) && Object.hasOwn(followUp, list) ? followUp[list]! : undefined
		// 巢狀或取了代號的重新取：`set` 的運算式換進來之後，裡面的代號不會和外面的相同。
		const as = mode.list || operator.as !== undefined || (entry && isMap(entry) && entry.as !== undefined) ? `row${++rows}` : undefined
		const next = entry && nextList(entry)
		const row: Row = { name: next ?? list, ...(as === undefined ? {} : { as }), ...(entry && isMap(entry) ? { map: entry } : {}), ...(next === undefined ? {} : { next: true }) }
		return { second: mode.second, list: entering(row, operator, mode.list) }
	}
	/** 逐筆的運算改寫之後的代號、它讀的是外面哪一筆裡面的清單，和對齊哪一筆的位置；讀哪一組輸入已經寫進欄位裡，不留 `run`。 */
	const named = ({ within, at, run }: { readonly within?: ExpressionWithinItem } & ExpressionPairing, { second: again, list }: Mode): { readonly list?: string, readonly as?: string, readonly within?: ExpressionWithinItem } & ExpressionPairing => {
		const { item, outer } = list!
		const of = within && readFrom(within, outer).as
		// 清單公式和其他公式一樣，第二次求值時讀它的複本。
		const copy = item.next ? { list: item.name } : (again || run) && listFormulaOf(definition, item.name) ? { list: second('formulas', item.name) } : {}
		return { ...copy, ...(item.as === undefined ? {} : { as: item.as }), ...(within ? { within: of === undefined ? {} : { of } } : {}), ...(at === undefined ? {} : { at: readFrom({ of: at }, outer).as! }), ...(run ? { run: undefined } : {}) }
	}

	/** 選到的 `record` 每個欄位各是一個 `collect`，用的是同一個 `where` 和 `orderBy`（lowering.ts）：改寫之後也共用一份和同一個代號，證明才看得出選的是同一筆。 */
	const choices: { readonly value: ExpressionCollect, readonly mode: Mode, readonly inner: Mode, readonly choice: Pick<ExpressionCollect, 'where' | 'orderBy'> }[] = []
	function choice(value: ExpressionCollect, mode: Mode): { readonly inner: Mode, readonly choice: Pick<ExpressionCollect, 'where' | 'orderBy'> } {
		const { where, orderBy } = value
		const known = (where ?? orderBy) && choices.find(item => item.value.where === where && item.value.orderBy === orderBy && item.mode.second === mode.second && item.mode.list === mode.list)
		if (known)
			return known
		const inner = each(value, mode)
		const made = { value, mode, inner, choice: {
			...(where ? { where: predicate(where, inner) } : {}),
			...(orderBy ? { orderBy: orderBy.map(key => ({ ...key, by: node(key.by, inner) })) } : {}),
		} }
		choices.push(made)
		return made
	}

	function node(value: ExpressionNode, mode: Mode): ExpressionNode {
		if ('literal' in value || 'absent' in value)
			return value
		if ('noun' in value)
			return (mode.second || value.run) && changed.has(value.noun) ? { formula: hidden(`next.${value.noun}`) } : { noun: value.noun }
		if ('formula' in value)
			return { formula: mode.second || value.run ? second('formulas', value.formula) : value.formula }
		if ('field' in value) {
			// 第二次求值沿 ref 讀：經過的 ref 被改了，或讀到的 list 被改了時，讀的不是第二組輸入（D467 (3)）。
			const row = readFrom(value, mode.list)
			const { of: _of, ...rest } = value
			const read: ExpressionNode = { ...rest, ...(row.as === undefined ? {} : { of: row.as }) }
			const changes = row.map?.set
			if (value.follow && mode.second) {
				const { steps } = followSteps(definition, row.name, value.field, value.follow) as { steps: readonly { list: string }[] }
				// 清單公式的 ref 取自來源的 ref 或識別欄位；來源的哪一個不追，有 `map`、`edit` 改了 ref 或識別欄位就不證。
				const copied = row.next
					? !pointsBack(row.name, value.field)
					: listFormulaOf(definition, row.name) !== undefined && Object.keys(followUp)
						.some(noun => dependencies.formulas[row.name]!.transitiveNouns.includes(noun) && repoints(noun))
				if (copied || (changes && Object.hasOwn(changes, value.field)) || steps.slice(1)
					.some(step => changed.has(step.list))) {
					unsupported.add(owner)
				}
			}
			// 沿著被改的 ref 讀的留著原本的：整個性質已經標成證不了，換成 ref 的新值會連型別都不對。
			if (value.follow || !changes || !Object.hasOwn(changes, value.field))
				return read
			inlined.add(owner)
			// `set` 的運算式讀的是來源那一筆（第一組輸入）：只看得到這一筆，用它改寫之後的代號。
			const { map: _map, ...source } = row
			const set = node(changes[value.field]!, { second: false, list: entering<Row>(source, row.map!, undefined) })
			// 一定沒有值的運算式沒有型別，不能放進比較裡；另一支留著原本的欄位，型別就和原本相同。
			return alwaysAbsent(set) ? { op: 'if', condition: NEVER, then: read, else: set } : set
		}
		if ('position' in value)
			// 有代號的一筆改寫之後一定也有；`map` 不改順序，兩組輸入的位置相同。
			return { position: readFrom({ of: value.position }, mode.list).as! }
		if ('record' in value) {
			// 只有清單公式的 `of` 是 `record`。
			return { record: Object.fromEntries(Object.entries(value.record)
				.map(([field, cell]) => [field, node(cell, mode)])) }
		}
		switch (value.op) {
			case 'checked':
				return {
					...value,
					...(value.evaluated ? { evaluated: value.evaluated.map(item => node(item, mode)) } : {}),
					...(value.needs ? { needs: value.needs.map(item => node(item, mode)) } : {}),
					arg: node(value.arg, mode),
				}
			case 'add':
			case 'sub':
			case 'mul':
			case 'div':
			case 'union':
			case 'intersect':
			case 'difference':
				return { ...value, args: [node(value.args[0], mode), node(value.args[1], mode)] }
			case 'round':
			case 'foldCase':
				return { ...value, arg: node(value.arg, mode) }
			case 'count': {
				if ('arg' in value)
					return { ...value, arg: node(value.arg, mode) }
				const counted = each(value, mode)
				return { ...value, ...named(value, counted), ...(value.where ? { where: predicate(value.where, counted) } : {}) }
			}
			case 'unionOver': {
				const inner = each(value, mode)
				return { ...value, ...named(value, inner), of: node(value.of, inner) }
			}
			case 'intersectOver': {
				const inner = each(value, mode)
				const over: ExpressionNode = { ...value, ...named(value, inner), of: node(value.of, inner) }
				if (!inner.list!.item.map)
					return over
				// 欄位換成 `set` 的運算式之後，推得出來的值可能比原本少；空的 list 照原本的全部值（D466）。
				inlined.add(owner)
				return { op: 'if', condition: { op: 'exists', list: listName(value.list), ...named(value, inner), holds: ALWAYS }, then: over, else: { literal: { type: 'set', values: universes.get(value)! } } }
			}
			case 'min':
			case 'max':
			case 'coalesce':
			case 'concat':
				return { ...value, args: value.args.map(arg => node(arg, mode)) }
			case 'if':
				return { ...value, condition: predicate(value.condition, mode), then: node(value.then, mode), else: node(value.else, mode) }
			case 'sum': {
				const inner = each(value, mode)
				return { ...value, ...named(value, inner), of: node(value.of, inner), ...(value.where ? { where: predicate(value.where, inner) } : {}) }
			}
			case 'collect': {
				const { inner, choice: chosen } = choice(value, mode)
				return { ...value, ...named(value, inner), ...chosen, ...(value.limit ? { limit: node(value.limit, mode) } : {}), of: node(value.of!, inner) }
			}
		}
	}

	function predicate(value: ExpressionPredicate, mode: Mode): ExpressionPredicate {
		if ('predicate' in value)
			return { predicate: mode.second || value.run ? second('predicates', value.predicate) : value.predicate }
		switch (value.op) {
			case 'in':
				return { op: 'in', args: [node(value.args[0], mode), value.args[1].map(option => node(option, mode))] }
			case 'all':
			case 'any':
				return { op: value.op, args: value.args.map(arg => predicate(arg, mode)) }
			case 'not':
				return { op: 'not', args: [predicate(value.args[0], mode)] }
			case 'isEmpty':
			case 'isPresent':
			case 'matches':
				return { ...value, args: [node(value.args[0], mode)] }
			case 'forall':
			case 'exists': {
				const inner = each(value, mode)
				return { ...value, ...named(value, inner), holds: predicate(value.holds, inner) }
			}
			default:
				return { op: value.op, args: [node(value.args[0], mode), node(value.args[1], mode)] }
		}
	}

	const formulas: Record<string, ExpressionFormula> = { ...definition.formulas } as Record<string, ExpressionFormula>
	const predicates: Record<string, ExpressionPredicateDefinition> = { ...definition.predicates } as Record<string, ExpressionPredicateDefinition>
	const assume: string[] = []
	const require: string[] = []
	if (property.assume) {
		predicates[hidden('assume')] = { predicate: predicate(property.assume as ExpressionPredicate, FIRST) }
		assume.push(hidden('assume'))
	}
	for (const noun of [...changed].sort()) {
		const entry = followUp[noun]!
		const type = definition.nouns[noun]!.type
		const next = nextList(entry)
		if (next !== undefined) {
			require.push(next)
			continue
		}
		if (!isMap(entry) || type.type !== 'list') {
			formulas[hidden(`next.${noun}`)] = { type: renamed(type as ExpressionScalarType, other => hidden(`next.${other}`)), expression: node(entry as ExpressionNode, FIRST) }
			require.push(hidden(`next.${noun}`))
			continue
		}
		// 超出範圍的筆數是 0。沒有範圍的欄位不用檢查：型別檢查已經保證種類、幣別和小數位數。
		const outside: ExpressionPredicate[] = []
		for (const field of Object.keys(entry.set)
			.sort()) {
			const target = type.fields[field]! as ExpressionScalarType
			// 改完之後 `onlyIf` 的條件不成立卻有值，也不是合法的輸入。
			const condition = onlyIfOf(target)
			if (condition && !alwaysAbsent(entry.set[field]!)) {
				const governor: ExpressionNode = Object.hasOwn(entry.set, condition.key) ? entry.set[condition.key]! : { field: condition.key }
				const given: ExpressionPredicate = { op: 'isPresent', args: [entry.set[field]!] }
				outside.push(alwaysAbsent(governor)
					? given
					: { op: 'all', args: [given, { op: 'not', args: [{ op: 'all', args: [{ op: 'isPresent', args: [governor] }, { op: 'in', args: [governor, condition.values.map((value): ExpressionNode => ({ literal: { type: 'enum', value } }))] }] }] }] })
			}
			// 範圍只有數值有。text 的 `maxLength`、`pattern` 不在這裡排除：證明看的輸入只會更多，證得出來的照樣成立，找到的反例由求值器確認。
			if (!isNumericType(target) || alwaysAbsent(entry.set[field]!))
				continue
			// `optional` 的欄位沒有值是合法的，不算超出範圍（D498 (1)）；必填的沒有值時求值失敗，那組輸入本來就不算。
			const beyond = (op: 'lt' | 'gt', bound: string): ExpressionPredicate => {
				const compared: ExpressionPredicate = { op, args: [entry.set[field]!, boundLiteral(target, bound)] }
				return target.optional ? { op: 'all', args: [{ op: 'isPresent', args: [entry.set[field]!] }, compared] } : compared
			}
			if (target.min !== undefined)
				outside.push(beyond('lt', target.min))
			if (target.max !== undefined)
				outside.push(beyond('gt', target.max))
		}
		if (outside.length === 0)
			continue
		const zero: ExpressionNode = { literal: { type: 'integer', value: '0' } }
		predicates[hidden(`kept.${noun}`)] = { predicate: { op: 'eq', args: [{ op: 'sum', list: noun, ...(entry.as === undefined ? {} : { as: entry.as }), of: ONE, where: { op: 'any', args: outside } }, zero] } }
		assume.push(hidden(`kept.${noun}`))
	}
	// 第二次求值的複本：依賴改到的名詞的每個公式和 Predicate 各一份（沒被 `holds` 用到的不會進到證明裡）。逐個改寫，不沿著引用遞迴。
	if (changed.size > 0) {
		for (const key of compiled.order) {
			const [kind, target] = key.split(':') as ['formula' | 'predicate', string]
			const copy = second(kind === 'formula' ? 'formulas' : 'predicates', target)
			if (copy === target)
				continue
			owner = copy
			if (kind === 'formula')
				formulas[copy] = { type: renamed(definition.formulas![target]!.type as ExpressionScalarType, other => second('formulas', other)), expression: node(definition.formulas![target]!.expression as ExpressionNode, SECOND) }
			else
				predicates[copy] = { predicate: predicate(definition.predicates![target]!.predicate as ExpressionPredicate, SECOND) }
		}
	}
	owner = ''
	// 「成立或不成立」：求得出來就成立，求不出來時整個 Predicate 求不出值。
	const evaluated = (question: ExpressionPredicate): ExpressionPredicate => ({ op: 'any', args: [question, { op: 'not', args: [question] }] })
	const evaluates = (entry: ExpressionNode): ExpressionPredicate => evaluated({ op: 'isPresent', args: [entry] })
	const steps = (asked ? [...changed].sort() : [])
		.flatMap((noun): ExpressionPredicate[] => {
			const entry = followUp[noun]!
			const type = definition.nouns[noun]!.type
			// 必填的沒有值時求值失敗：和自己比，沒有值就求不出來（集合不能比，問是不是空的）。
			const needed = (item: ExpressionNode, set: boolean): ExpressionPredicate => set ? { op: 'isEmpty', args: [item] } : { op: 'eq', args: [item, item] }
			const next = nextList(entry)
			if (next !== undefined && !Object.hasOwn(listType(definition, next)!.fields, ITEM)) {
				// `edit`、整份換掉：放不進範圍的不是求不出值，所以不問整個清單公式，一份一份問每一筆的條件和欄位（沒有 `limit` 和 `orderBy`，edits.ts）。
				const { type: { fields }, parts } = listFormulaOf(definition, next)!
				return parts.map(({ node: { where, as }, source, cells }): ExpressionPredicate => {
					const each: ExpressionPredicate = { op: 'all', args: Object.entries(cells)
						.map(([field, cell]) => fields[field]!.optional ? evaluates(cell as ExpressionNode) : evaluated(needed(cell as ExpressionNode, fields[field]!.type === 'set'))) }
					return { op: 'forall', list: source, ...(as === undefined ? {} : { as }), holds: where ? { op: 'any', args: [{ op: 'not', args: [where as ExpressionPredicate] }, each] } : each }
				})
			}
			if (next !== undefined)
				return [evaluated({ op: 'eq', args: [{ op: 'count', list: next }, ONE] })]
			if (!isMap(entry) || type.type !== 'list') {
				const item = node(entry as ExpressionNode, FIRST)
				return [type.type !== 'list' && type.optional ? evaluates(item) : evaluated(needed(item, type.type === 'set'))]
			}
			return Object.keys(entry.set)
				.sort()
				.map((field) => {
					const item = entry.set[field]!
					return { op: 'forall', list: noun, ...(entry.as === undefined ? {} : { as: entry.as }), holds: type.fields[field]!.optional ? evaluates(item) : evaluated(needed(item, type.fields[field]!.type === 'set')) }
				})
		})
	if (steps.length > 0)
		predicates[hidden('steps')] = { predicate: { op: 'all', args: steps } }
	predicates[hidden('holds')] = { predicate: predicate(property.holds as ExpressionPredicate, FIRST) }
	predicates[hidden('reached')] = { predicate: { op: 'any', args: [{ predicate: hidden('holds') }, { op: 'not', args: [{ predicate: hidden('holds') }] }] } }

	const derived: ExpressionDefinition = { nouns: definition.nouns as ExpressionDefinition['nouns'], formulas, predicates }
	const result = compileExpression(derived, compiled.limits, true)
	// 性質通過了型別檢查，改寫出來的定義一定也通過；不通過是這個檔案的錯。
	if (!('order' in result))
		throw new Error(`Internal error: the rewritten property ${name} does not compile: ${JSON.stringify(result)}`)

	const prefix = `${name}#`
	const locate = (path: SourcePath): SourcePath => {
		const [kind, target, , ...rest] = path
		if ((kind !== 'formulas' && kind !== 'predicates') || typeof target !== 'string' || !target.startsWith(prefix))
			return path
		const part = target.slice(prefix.length)
		if (part === 'assume' || part === 'holds')
			return ['properties', name, part, ...rest]
		if (part === 'steps')
			return ['properties', name, 'followUp']
		if (part.startsWith('next.'))
			return ['properties', name, 'followUp', part.slice('next.'.length), ...rest]
		if (part.startsWith('kept.'))
			return ['properties', name, 'followUp', part.slice('kept.'.length)]
		if (part.startsWith('run.'))
			return inlined.has(target) ? [kind, part.slice('run.'.length)] : [kind, part.slice('run.'.length), ...path.slice(2)]
		return ['properties', name]
	}
	// 只有 `holds` 用到的複本才算：沒用到的複本不進證明。
	const used = result.dependencies.predicates[hidden('holds')]!
	const blocked = [...used.transitiveFormulas, ...used.transitivePredicates].some(item => unsupported.has(item))
	const output: DerivedProperty = { compiled: result, holds: hidden('holds'), reached: hidden('reached'), ...(steps.length > 0 ? { steps: hidden('steps') } : {}), assume, require, locate, ...(blocked ? { unsupported: { path: ['properties', name], message: 'The property reads along a ref that its followUp changes, which the proof does not cover' } } : {}) }
	known.set(id, output)
	return output
}
