// 編譯過的求值器：把展開之後的定義（lowering.ts）的公式、Predicate 和性質先換成函式，之後對很多組輸入重複求值。結果、求不出值的原因和先後都和 evaluation.ts 相同。
//
// - **沒有 `eval`、`new Function`**：每個節點換成一個 closure，定義的內容（不可信的輸入）只當資料。
// - **編譯時決定的**：名詞、欄位、公式在第幾格，每一筆的代號指哪一層，數值的小數位數（scaled.ts）、位置和診斷。
// - **求不出值不丟例外**：沒有值是 {@link Absent}，求不出值是 {@link Failed}，沿路傳回來。
// - **交給原本的求值器的**：輸入不合法（漏給、超出範圍、識別值重複、ref 指不到），和可能用完上限（`maxWork`、`maxDigits`）的，整次改用 evaluation.ts 重算，
//   診斷因此只有一份寫法。工作量只算上界：上界沒有超過，原本的求值器也一定沒有超過。
// - **三值的求值**（docs/rfc/domains/17-state-model.md §1.5）用同一份：不知道是一種特別的 {@link Failed}，一樣由左往右傳；只有「可能不合型別」要另外看，沒有開的時候不編譯那些檢查。
//
// 遇到不認得的節點時在編譯時丟例外，不會給出結果。
import type { DeepReadonly, SourcePath } from '../core/types'
import type { CompiledExpression } from './definition'
import type { ListFormula, ListPart } from './lists'
import type { StepBudget } from './pattern'
import type { Factor, Units } from './scaled'
import type { NumericExpressionType, TimeKind } from './time'
import type { ExpressionAbsentSource, ExpressionCollect, ExpressionDiagnostic, ExpressionEvaluationRequest, ExpressionEvaluationResult, ExpressionInputScalar, ExpressionListMap, ExpressionListSource, ExpressionListType, ExpressionNode, ExpressionOutputValue, ExpressionPairing, ExpressionPredicate, ExpressionPropertyEvaluation, ExpressionRoundingMode, ExpressionScalarType, ExpressionWithinItem } from './types'
import type { ExpressionUncertainEvaluation, ExpressionUncertainFollowUp, ExpressionUncertainInputs, ExpressionUncertainItem, ExpressionUncertainNext, ExpressionUncertainPropertyEvaluation, ExpressionUnknown } from './unknown'
import { exact } from './arithmetic'
import { diagnostic } from './definition'
import { absentDiagnostic, evaluateCompiled, evaluateCompiledProperty, failureKey, FOLLOW_UP_OUTSIDE, followUpProblem, misplacedText, neededText, negativeLimitText, outsideText, repeatedText, scalarInput, STEPS_PER_WORK, tiedText, tooManyText } from './evaluation'
import { cellType, fieldScalar, groupedByOwner, headOf, identityOf, integrityMessage, listFormulaOf, listType, OWNER, placedLast, SINGLE } from './lists'
import { ITEM } from './open-sets'
import { matchPattern, patternOf, spend } from './pattern'
import { listName, notLowered, onlyIfOf } from './records'
import { addUnits, divideUnits, factorOf, fixedText, multiplyUnits, plainText, scaleUnits, subtractUnits, unitsOf } from './scaled'
import { compareText, foldText, textLength } from './text'
import { formatDuration, formatInstant, isNumericType, latticeOf, numericBound, numericLiteral, shownNumber, timeOf } from './time'
import { UNKNOWN_VALUE, withoutUnknowns } from './unknown'
import { workProbe } from './work-probe'

type Definition = CompiledExpression['definition']
/** 原本的求值器的一個值。 */
type EvaluatedInput = Exclude<Parameters<typeof followUpProblem>[1] extends ReadonlyMap<string, infer V> ? V : never, readonly unknown[]>

/** 沒有值；`from` 是沒有給的名詞或欄位，或一筆符合的都沒有的清單。 */
class Absent {
	constructor(readonly from?: ExpressionAbsentSource) {}
}
/** 求不出值。 */
class Failed {
	constructor(readonly diagnostic: ExpressionDiagnostic, private order?: string) {
		// 好幾次的結果共用同一份，裡面的 `path`、`absent` 也不能改。
		Object.values(diagnostic)
			.forEach(Object.freeze)
		Object.freeze(diagnostic)
	}

	/** 好幾筆求不出值時，key 小的那一個算（{@link failureKey}）。 */
	get key(): string {
		return this.order ??= failureKey(this.diagnostic)
	}
}
function failure(...given: Parameters<typeof diagnostic>): Failed {
	return new Failed(diagnostic(...given))
}
/** 要寫進去的地方一定要有值，算出來卻是沒有（{@link unfilled}）：不合型別，和算到一半求不出值不同。 */
const UNFILLED = new WeakSet<Failed>()
function worse(known: Failed | undefined, found: Failed): Failed {
	return known === undefined || found.key < known.key ? found : known
}

/**
 * 不知道（只在三值的求值出現）：傳遞的規則和求不出值相同，由左往右先遇到的算；逐筆的運算裡它排在所有求不出值的前面，所以任何一筆不知道，整個就不知道（docs/rfc/domains/17-state-model.md §1.5）。
 */
const UNKNOWN = new Failed({ code: 'EVALUATION_LIMIT', severity: 'incomplete', path: [], message: 'Unknown' } as ExpressionDiagnostic, '')

/** 可能用完上限：這一次改用原本的求值器。 */
const LIMIT = Symbol('limit')
/** 這份定義不編譯：上限太小、小數位數太多，或展開之後的節點太多。 */
const UNSUPPORTED = Symbol('unsupported')
const FALLBACKS: ReadonlyMap<unknown, FallbackReason> = new Map([[LIMIT, 'limit'], [UNSUPPORTED, 'unsupported']])

/** 數值是 {@link Units}，enum 和文字是字串。 */
type Given = Units | string | boolean | ReadonlySet<string>
type Value = Given | Absent | Failed

/** 清單的一筆；欄位在第幾格由 {@link Layout} 決定。清單接成一份時 `own` 是它在自己的那一份裡是第幾筆。 */
class Row {
	constructor(readonly values: readonly Value[], readonly index: number, readonly own?: number) {}
}
type Rows = readonly Row[]
const SINGLE_ROWS: Rows = Object.freeze([new Row([], 0)])
function placeOf(row: Row): number {
	return row.own ?? row.index
}

/** `collect` 留下來的一筆：`stamp` 是哪一次走到它。 */
interface Entry { readonly row: Row, readonly stamp: number, readonly keys: readonly Given[] }
type Chosen = readonly Entry[] | Failed

/** 這麼多筆以內直接一筆一筆找，不建索引。 */
const FEW = 8
/** 一次求值。每一種東西都是編譯時決定第幾格的陣列。 */
class State {
	readonly formulas: (Value | undefined)[] = []
	readonly predicates: (boolean | Failed | undefined)[] = []
	/** 清單公式的每一筆。 */
	readonly lists: (Rows | Failed | undefined)[] = []
	/** 逐筆的運算目前走到的那一筆，和是第幾次走到（每走到一筆就換一個數）。 */
	readonly rows: Row[] = []
	readonly stamps: number[] = []
	stamp = 0
	/** 沒有外面的一筆時的 `stamps`。 */
	root = 0
	/** `collect` 選過的：外面走到同一筆時不再選一次。 */
	readonly selections: ({ readonly at: number, readonly chosen: Chosen } | undefined)[] = []
	private groups: Map<Rows, ReadonlyMap<number, Rows>> | undefined
	private indexes: Map<Rows, ReadonlyMap<Value, Row>> | undefined
	followUp: State | undefined
	work = 0
	constructor(readonly inputs: readonly (Value | Rows | undefined)[], readonly maxWork: number) {
		workProbe.current?.started?.(this)
	}

	/** 工作量只在這裡加：加了馬上檢查，不管之後從哪裡回傳都不會漏看。 */
	charge(cost: number): void {
		this.work += cost
		if (this.work > this.maxWork)
			throw LIMIT
	}

	enter(slot: number, row: Row): void {
		this.rows[slot] = row
		this.stamps[slot] = ++this.stamp
	}

	/** 接成一份的清單裡，屬於外面第 `owner` 筆的那幾筆。 */
	within(rows: Rows, ownerSlot: number, owner: number): Rows {
		this.groups ??= new Map()
		let groups = this.groups.get(rows)
		if (!groups) {
			groups = new Map([...groupedByOwner(rows, ({ values }) => Number(values[ownerSlot]))].map(([index, own]) => [index, own.map((row, place) => new Row(row.values, row.index, place))]))
			this.groups.set(rows, groups)
		}
		return groups.get(owner) ?? []
	}

	/** 識別值是 `key` 的那一筆。 */
	lookup(rows: Rows, identity: number, key: Value): Row | undefined {
		if (rows.length <= FEW) {
			for (let index = rows.length - 1; index >= 0; index--) {
				if (rows[index]!.values[identity] === key)
					return rows[index]
			}
			return undefined
		}
		this.indexes ??= new Map()
		let index = this.indexes.get(rows)
		if (!index) {
			index = new Map(rows.map(row => [keyed(row.values[identity]!), row]))
			this.indexes.set(rows, index)
		}
		return index.get(keyed(key))
	}
}

type Run<T> = (state: State) => T
type Kind = 'number' | 'boolean' | 'enum' | 'text' | 'set' | 'absent'
/** 一個運算式：`scale` 是數值的小數位數；`cost` 是不算逐筆的部分時工作量的上界；`lacks` 是可能沒有值；`constant` 是一定是這個值。 */
interface Code {
	readonly kind: Kind
	readonly scale: number
	readonly cost: number
	readonly lacks: boolean
	readonly run: Run<Value>
	readonly constant?: Given
}
interface Test { readonly cost: number, readonly run: Run<boolean | Failed> }

/** list 的一個欄位。 */
interface Cell {
	readonly name: string
	readonly slot: number
	readonly kind: Kind
	readonly scale: number
	/** 值的型別（ref 是對方識別欄位的）。 */
	readonly type: ExpressionScalarType
	readonly lacks: boolean
	readonly absent: Absent
}
/** 一份清單的欄位在第幾格。 */
interface Layout { readonly name: string, readonly type: DeepReadonly<ExpressionListType>, readonly cells: readonly Cell[], readonly slots: ReadonlyMap<string, Cell> }
/** 逐筆的運算走到的一筆：在 {@link State.rows} 的第幾格。`group` 相同的走的是同一批（選到的 `record` 每個欄位各是一個 `collect`）。 */
interface Scope { readonly as?: string, readonly slot: number, readonly layout: Layout, readonly group: number, readonly outer?: Scope }
type Operator = { readonly list: DeepReadonly<ExpressionListSource>, readonly as?: string, readonly within?: ExpressionWithinItem } & ExpressionPairing

type Node = DeepReadonly<ExpressionNode>
type Predicate = DeepReadonly<ExpressionPredicate>
type Collect = DeepReadonly<ExpressionCollect>
type ScalarType = DeepReadonly<ExpressionScalarType>

const SELECTS = ['list', 'as', 'within', 'at', 'run', 'where', 'orderBy', 'placed'] as const

function kindOf(type: ScalarType): Kind {
	return isNumericType(type as ExpressionScalarType) ? 'number' : type.type as Kind
}
function scaleOf(type: ScalarType): number {
	return isNumericType(type as ExpressionScalarType) ? latticeOf(type as NumericExpressionType) : 0
}
function toUnits({ n, scale }: { readonly n: bigint, readonly scale: number }, target: number): Units {
	return unitsOf(n * 10n ** BigInt(target - scale))
}
function sum(costs: readonly { readonly cost: number }[]): number {
	return costs.reduce((total, { cost }) => total + cost, 0)
}

function constant(kind: Kind, value: Given, scale = 0): Code {
	return { kind, scale, cost: 1, lacks: false, constant: value, run: () => value }
}

function sameValue(a: Value, b: Value): boolean {
	if (a instanceof Absent || b instanceof Absent)
		return a instanceof Absent && b instanceof Absent
	if (typeof a !== 'object')
		return a === b
	const [left, right] = [a as ReadonlySet<string>, b as ReadonlySet<string>]
	return left.size === right.size && isSubset(left, right)
}
function isSubset(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
	for (const value of a) {
		if (!b.has(value))
			return false
	}
	return true
}
function before(a: Given, b: Given): number {
	return typeof a === 'string' ? compareText(a, b as string) : (a as Units) < (b as Units) ? -1 : (a as Units) > (b as Units) ? 1 : 0
}

/** 記得住的文字最多多長、一個地方最多記幾個。 */
const MEMO_LENGTH = 256
const MEMO_SIZE = 1024
/** 算過的結果，給之後的求值用；太多時全部丟掉重新記。沒有開（`remember`）的時候什麼都不留：編譯的結果可能跟著索引活很久，不能把輸入的值留在裡面。 */
class Memo<T> {
	private readonly known: Map<string, T> | undefined
	constructor(on: boolean) {
		this.known = on ? new Map() : undefined
	}

	get(key: string): T | undefined {
		return this.known?.get(key)
	}

	set(key: string, value: T): void {
		if (!this.known || key.length > MEMO_LENGTH)
			return
		if (this.known.size >= MEMO_SIZE)
			this.known.clear()
		workProbe.current?.counted?.('remembered', 1)
		this.known.set(key, value)
	}
}

/** 讀一個輸入值；不合法時是 undefined。 */
type Read = (raw: unknown, budget: StepBudget) => Given | undefined
type Shown = (value: Given) => ExpressionInputScalar

/** 改用原本的求值器時呼叫（測試用：確認比對的真的是編譯過的）。 */
export type OnFallback = (reason: FallbackReason) => void
type FallbackReason = 'inputs' | 'limit' | 'unsupported'

/** `unknowns`：輸入可以有不知道的值；`remember`：{@link Memo}。 */
export interface Options { readonly unknowns?: boolean, readonly remember?: boolean }

class Program {
	private readonly definition: Definition
	private readonly nounSlots = new Map<string, number>()
	private readonly formulaSlots = new Map<string, number>()
	private readonly predicateSlots = new Map<string, number>()
	private readonly nounAbsent: Absent[]
	private readonly layouts = new Map<string, Layout>()
	private readonly formulaCodes = new Map<string, Code>()
	private readonly predicateCodes = new Map<string, Test>()
	private readonly listCodes = new Map<string, Run<Rows | Failed>>()
	private readonly matchers = new Map<string, (state: State, text: string) => boolean>()
	/** 選同樣幾筆的 `collect`（{@link SELECTS} 都相同，外面走的也是同一批）記在第幾格。 */
	private readonly selectors = new Map<string, number>()
	/** 寫進 {@link selectors} 的 key 用：同一個物件同一個號碼。 */
	private readonly numbers = new Map<unknown, number>()
	private nodes = 0
	private readonly powers = new Map<number, Factor>()
	private readonly enums = new Map<readonly string[], ReadonlySet<unknown>>()
	private scopes = 0

	private readonly unknowns: boolean
	private readonly remembers: boolean

	constructor(readonly compiled: CompiledExpression, { unknowns = false, remember = false }: Options) {
		this.unknowns = unknowns
		this.remembers = remember
		const { definition } = compiled
		this.definition = definition
		Object.keys(definition.nouns)
			.forEach((name, index) => this.nounSlots.set(name, index))
		Object.keys(definition.formulas ?? {})
			.forEach((name, index) => this.formulaSlots.set(name, index))
		Object.keys(definition.predicates ?? {})
			.forEach((name, index) => this.predicateSlots.set(name, index))
		this.nounAbsent = Object.keys(definition.nouns)
			.map(noun => new Absent({ noun }))
	}

	/** 同樣的訊息只建一次；裡面有輸入的值，沒有開 `remember` 時不留。 */
	private lazily(make: (text: string) => Failed): (text: string) => Failed {
		if (!this.remembers)
			return make
		let known: { readonly text: string, readonly failed: Failed } | undefined
		return (text) => {
			if (known?.text !== text) {
				workProbe.current?.counted?.('remembered', 1)
				known = { text, failed: make(text) }
			}
			return known.failed
		}
	}

	/**
	 * 每編譯一個節點算一次。`record` 逐欄展開之後，同一段會重複放在每個欄位和每個檢查裡（lowering.ts 最多到 `maxNodes` 的 8 倍），求值時位置不同，回報的原因也可能不同，不能共用；
	 * 每個都留一份的話，記憶體會比作者寫的大很多，所以超過 `maxNodes` 就不編譯。有不知道的值時沒有別的求值器可以用，照樣編譯。
	 */
	private count(): void {
		workProbe.current?.counted?.('node', 1)
		if (++this.nodes > this.compiled.limits.maxNodes && !this.unknowns)
			throw UNSUPPORTED
	}

	// ---- 小數位數

	/** `10^exponent`；同一個次方只算一次。沒寫 `scale` 的乘法位數一直相加，超過 `maxDigits` 的不編譯：每個用到的地方各留一個很大的數，編譯會比定義大得多，而原本的求值器大多也會在這裡停下來。 */
	private power(exponent: number): Factor {
		const known = this.powers.get(exponent)
		if (known)
			return known
		if (exponent > this.compiled.limits.maxDigits)
			throw UNSUPPORTED
		workProbe.current?.counted?.('power', exponent)
		const factor = factorOf(exponent)
		this.powers.set(exponent, factor)
		return factor
	}

	/** 換成 `scale` 位小數（只會變多）。 */
	private aligned(code: Code, scale: number): Code {
		if (code.kind !== 'number' || code.scale === scale)
			return code
		if (code.scale > scale)
			throw new Error('Internal error: a value has more fraction digits than its type')
		const factor = this.power(scale - code.scale)
		if (code.constant !== undefined)
			return constant('number', scaleUnits(code.constant as Units, factor), scale)
		const { run } = code
		return { ...code, scale, run: (state) => {
			const value = run(state)
			return typeof value === 'object' ? value : scaleUnits(value as Units, factor)
		} }
	}

	/** `if` 的兩支、`coalesce` 的每一個合起來：數值換成同樣的小數位數。 */
	private joined(codes: readonly Code[]): { readonly type: Pick<Code, 'kind' | 'scale'>, readonly codes: readonly Code[] } {
		const scale = Math.max(...codes.map(code => code.scale))
		return { type: { kind: codes.find(({ kind }) => kind !== 'absent')?.kind ?? 'absent', scale }, codes: codes.map(code => this.aligned(code, scale)) }
	}

	/** `from` 位小數換成 `to` 位；變少時照 mode 捨入。 */
	private rescaling(from: number, to: number, mode: ExpressionRoundingMode): (value: Units) => Units {
		const factor = this.power(Math.abs(to - from))
		if (to >= from)
			return value => scaleUnits(value, factor)
		const divisor = factor.small ?? factor.big
		return value => divideUnits(value, divisor, mode)
	}

	// ---- 輸入

	layoutOf(name: string): Layout {
		const known = this.layouts.get(name)
		if (known)
			return known
		const type = listType(this.definition, name)!
		const formula = listFormulaOf(this.definition, name)
		// 清單公式的欄位照每一份 `of` 寫的順序（lowering.ts 排過，每一份都相同）。
		const fields = name === SINGLE ? [] : Object.keys(formula ? formula.parts[0]!.cells : type.fields)
		const cells = fields.map((field, slot): Cell => {
			const scalar = fieldScalar(this.definition, type.fields[field]!)
			return { name: field, slot, kind: kindOf(scalar), scale: scaleOf(scalar), type: scalar, lacks: type.fields[field]!.optional === true, absent: new Absent(formula ? { formula: `${name}.${field}` } : { list: name, field }) }
		})
		const layout: Layout = { name, type, cells, slots: new Map(cells.map(cell => [cell.name, cell])) }
		this.layouts.set(name, layout)
		return layout
	}

	private reader(type: ScalarType): (raw: unknown, budget: StepBudget) => Given | Failed | undefined {
		const read = this.knownReader(type)
		return this.unknowns ? (raw, budget) => raw === UNKNOWN_VALUE ? UNKNOWN : read(raw, budget) : read
	}

	private knownReader(type: ScalarType): Read {
		const { maxDigits } = this.compiled.limits
		const scalar = type as ExpressionScalarType
		if (scalar.type === 'boolean')
			return raw => typeof raw === 'boolean' ? raw : undefined
		if (scalar.type === 'enum') {
			const values = this.enumValues(scalar.values)
			return raw => values.has(raw) ? raw as string : undefined
		}
		const scale = scaleOf(type)
		/** 讀過的值；`steps` 是比對樣式走的步數，再讀一次照樣從 `budget` 扣。 */
		const memo = new Memo<{ readonly value: Given, readonly steps: number }>(this.remembers)
		return (raw, budget) => {
			const known = typeof raw === 'string' ? memo.get(raw) : undefined
			if (known) {
				budget.left -= known.steps
				return budget.left < 0 ? undefined : known.value
			}
			const start = budget.left
			const read = scalarInput(raw, scalar, [], maxDigits, budget)
			if ('code' in read)
				return undefined
			const value = read.kind === 'number' ? toUnits(read.value, scale) : (read as { readonly value: Given }).value
			if (typeof raw === 'string')
				memo.set(raw, { value, steps: start - budget.left })
			return value
		}
	}

	/** enum 的值；ref 的欄位都用對方識別欄位的那一份，不要每個欄位各留一份。 */
	private enumValues(values: readonly string[]): ReadonlySet<unknown> {
		const known = this.enums.get(values) ?? new Set<unknown>(values)
		this.enums.set(values, known)
		return known
	}

	private listReader(name: string): (raw: unknown, budget: StepBudget) => Rows | undefined {
		const { cells, type } = this.layoutOf(name)
		const limit = Math.min(type.maxItems ?? Number.POSITIVE_INFINITY, this.compiled.limits.maxListItems)
		const reads = cells.map(cell => this.reader(cell.type))
		return (raw, budget) => {
			if (!Array.isArray(raw) || raw.length > limit)
				return undefined
			const rows: Row[] = []
			for (let index = 0; index < raw.length; index++) {
				const entry: unknown = raw[index]
				if (typeof entry !== 'object' || entry === null || Array.isArray(entry))
					return undefined
				const values: Value[] = []
				let found = 0
				for (let slot = 0; slot < cells.length; slot++) {
					const cell = cells[slot]!
					if (!Object.hasOwn(entry, cell.name)) {
						if (!cell.lacks)
							return undefined
						values.push(cell.absent)
						continue
					}
					found++
					const value = reads[slot]!((entry as Record<string, unknown>)[cell.name], budget)
					if (value === undefined)
						return undefined
					values.push(value)
				}
				if (Object.keys(entry).length !== found)
					return undefined
				rows.push(new Row(values, index))
			}
			return rows
		}
	}

	/** 讀一組輸入；有任何不合法的地方時是 undefined，診斷由原本的求值器寫。 */
	inputs(needed: Iterable<string>, sourceOnly?: readonly string[]): (raw: unknown) => State | undefined {
		const { maxWork } = this.compiled.limits
		const wanted = new Set(needed)
		const nouns = Object.entries(this.definition.nouns)
			.map(([name, { type }], slot) => {
				const missing = type.type !== 'list' && type.optional ? this.nounAbsent[slot]! : undefined
				const given: (raw: unknown, budget: StepBudget) => Value | Rows | undefined = type.type === 'list' ? this.listReader(name) : this.reader(type as ScalarType)
				const read: typeof given = this.unknowns ? (raw, budget) => raw === UNKNOWN_VALUE ? UNKNOWN : given(raw, budget) : given
				return { name, needed: wanted.has(name), missing, read }
			})
		const linked = this.integrity(sourceOnly)
		return (raw) => {
			if (typeof raw !== 'object' || raw === null || Array.isArray(raw))
				return undefined
			const budget: StepBudget = { left: maxWork * STEPS_PER_WORK }
			const values: (Value | Rows | undefined)[] = []
			let found = 0
			for (const { name, needed, missing, read } of nouns) {
				if (!Object.hasOwn(raw, name)) {
					if (needed)
						return undefined
					values.push(undefined)
					continue
				}
				found++
				const given = (raw as Record<string, unknown>)[name]
				const value = given === null && missing ? missing : read(given, budget)
				if (value === undefined)
					return undefined
				values.push(value)
			}
			if (Object.keys(raw).length !== found)
				return undefined
			const state = new State(values, maxWork)
			return linked(state) === false ? undefined : state
		}
	}

	/** 參照完整性（lists.ts 的 `integrityIssues`）：識別值不重複，ref 指得到對方的一筆。`sourceOnly` 的名詞不看它們的 ref。有不知道的識別值或 ref 時，看得到的都符合是 undefined。 */
	integrity(sourceOnly: readonly string[] = []): (state: State) => boolean | undefined {
		const { unknowns } = this
		const lists = Object.entries(this.definition.nouns)
			.flatMap(([name, { type }]) => {
				if (type.type !== 'list')
					return []
				const { slots, cells } = this.layoutOf(name)
				const identity = identityOf(type)
				const refs = sourceOnly.includes(headOf(name))
					? []
					: cells.flatMap(({ name: field, slot }) => {
							const ref = type.fields[field] as { readonly type: string, readonly list: string }
							const target = ref.type === 'ref' ? listType(this.definition, ref.list) : undefined
							return target && !target.inside && target.identity !== undefined ? [{ slot, target: this.nounSlots.get(ref.list)!, key: this.layoutOf(ref.list).slots.get(target.identity)!.slot }] : []
						})
				return identity === undefined && refs.length === 0 ? [] : [{ slot: this.nounSlots.get(name)!, identity: identity === undefined ? undefined : slots.get(identity)!.slot, owner: type.inside ? slots.get(OWNER)!.slot : undefined, refs }]
			})
		const unknown = (row: Row, slot: number): boolean => row.values[slot] === UNKNOWN
		return (state) => {
			let certain = true
			for (const { slot, identity, owner, refs } of lists) {
				const all = state.inputs[slot] as Rows | Failed | undefined
				if (all === undefined)
					continue
				if (all instanceof Failed) {
					certain = false
					continue
				}
				if (identity !== undefined) {
					const rows = unknowns ? all.filter(row => !unknown(row, identity)) : all
					if (rows.length !== all.length)
						certain = false
					if (repeats(rows, identity, owner))
						return false
				}
				for (const { slot: field, target, key } of refs) {
					const targets = state.inputs[target] as Rows | Failed | undefined
					if (targets === undefined)
						continue
					// 對方有不知道的識別值時，指不到也可能是指到那一筆。
					const open = unknowns && (targets instanceof Failed || targets.some(row => unknown(row, key)))
					for (const { values } of all) {
						const value = values[field]!
						if (value instanceof Absent)
							continue
						if (value === UNKNOWN || (open && (targets instanceof Failed || state.lookup(targets, key, value) === undefined)))
							certain = false
						else if (state.lookup(targets as Rows, key, value) === undefined)
							return false
					}
				}
			}
			return certain ? true : undefined
		}
	}

	/** {@link integrity} 說不符合時照原本的求值器的方法再看一次：被 `followUp` 拿掉的清單不算（evaluation.ts 的 `followUpProblem`），要報的是第一個。不知道的地方不看。 */
	private problem(inputs: State['inputs'], base: SourcePath, sourceOnly?: readonly string[]): { readonly found?: ExpressionDiagnostic, readonly certain: boolean } {
		let certain = true
		const absent = { kind: 'absent' } as const
		const given = ({ kind, scale }: Pick<Cell, 'kind' | 'scale'>, value: Value): EvaluatedInput => {
			if (value === UNKNOWN)
				certain = false
			if (value instanceof Absent || value instanceof Failed)
				return absent
			return (kind === 'number' ? { kind, value: { n: BigInt(value as Units), scale } } : { kind, value }) as EvaluatedInput
		}
		const next = new Map<string, EvaluatedInput | readonly { readonly values: Readonly<Record<string, EvaluatedInput>>, readonly index: number }[]>()
		for (const [name, { type }] of Object.entries(this.definition.nouns)) {
			const value = inputs[this.nounSlots.get(name)!]
			if (value === undefined)
				continue
			if (type.type !== 'list') {
				next.set(name, given({ kind: kindOf(type as ScalarType), scale: scaleOf(type as ScalarType) }, value as Value))
				continue
			}
			const { cells, slots } = this.layoutOf(name)
			const identity = identityOf(type)
			// 有不知道的識別值的清單整份不看：指不到的 ref 也可能是指到那一筆。
			if (value instanceof Failed || (identity !== undefined && (value as Rows).some(({ values }) => values[slots.get(identity)!.slot] === UNKNOWN))) {
				certain = false
				continue
			}
			next.set(name, (value as Rows).map(({ values, index }) => ({ index, values: Object.fromEntries(cells.map(cell => [cell.name, given(cell, values[cell.slot]!)])) })))
		}
		const found = followUpProblem(this.compiled, next as Parameters<typeof followUpProblem>[1], base, sourceOnly)
		return { certain, ...(found ? { found } : {}) }
	}

	// ---- 結果

	output(type: ScalarType): (value: Exclude<Value, Failed>) => ExpressionOutputValue {
		const scalar = type as ExpressionScalarType
		const scale = scaleOf(type)
		const given = ((): (value: Given) => ExpressionOutputValue => {
			switch (scalar.type) {
				case 'boolean':
					return value => ({ type: 'boolean', value: value as boolean })
				case 'enum':
					return value => ({ type: 'enum', value: value as string })
				case 'text':
					return value => ({ type: 'text', value: value as string })
				case 'set':
					return value => ({ type: 'set', values: scalar.values.filter(item => (value as ReadonlySet<string>).has(item)) })
				case 'integer':
					return value => ({ type: 'integer', value: fixedText(value as Units, 0) })
				case 'decimal':
					return value => ({ type: 'decimal', value: fixedText(value as Units, scale) })
				case 'money':
					return value => ({ type: 'money', currency: scalar.currency, value: fixedText(value as Units, scale) })
				case 'duration':
					return value => ({ type: 'duration', value: formatDuration(plainText(value as Units, scale)) })
				case 'instant':
					return value => ({ type: 'instant', value: formatInstant(plainText(value as Units, scale))! })
			}
		})()
		return value => value instanceof Absent ? { type: 'absent' } : given(value)
	}

	listOutput(name: string): (rows: Rows) => ExpressionOutputValue {
		const cells = this.layoutOf(name)
			.cells
			.map(({ name, slot, type }) => ({ name, slot, output: this.output(type) }))
		return rows => ({ type: 'list', items: rows.map(({ values }) => {
			const fields: Record<string, ExpressionOutputValue> = {}
			for (const { name, slot, output } of cells) {
				const value = values[slot] as Exclude<Value, Failed>
				if (!(value instanceof Absent))
					define(fields, name, output(value))
			}
			return { type: 'record' as const, fields }
		}) })
	}

	/** 寫成輸入的寫法。 */
	private shown(type: ScalarType): Shown {
		const scalar = type as ExpressionScalarType
		if (scalar.type === 'set')
			return value => scalar.values.filter(item => (value as ReadonlySet<string>).has(item))
		if (!isNumericType(scalar))
			return value => value as string | boolean
		const [scale, time] = [scaleOf(type), timeOf(scalar)]
		if (!time)
			return value => plainText(value as Units, scale)
		// 同一個時間會一再寫出來。
		const memo = new Memo<string>(this.remembers)
		return (value) => {
			const plain = plainText(value as Units, scale)
			let text = memo.get(plain)
			if (text === undefined) {
				text = shownNumber(time as TimeKind, plain)!
				memo.set(plain, text)
			}
			return text
		}
	}

	/** 一組輸入寫成輸入的寫法；`orders` 是欄位改照另一份清單的順序寫的名詞。 */
	shownInputs(orders: ReadonlyMap<string, Layout>): (inputs: State['inputs']) => ExpressionUncertainInputs {
		const nouns = Object.entries(this.definition.nouns)
			.map(([name, { type }], slot) => {
				if (type.type !== 'list') {
					const shown = this.shown(type as ScalarType)
					return { name, slot, shown: (value: Value | Rows): ExpressionUncertainInputs[string] => value instanceof Absent ? null : shown(value as Given) }
				}
				const layout = this.layoutOf(name)
				const order = orders.get(name)
				const cells = (order ? order.cells.map(cell => layout.slots.get(cell.name)!) : layout.cells).map(cell => ({ name: cell.name, slot: cell.slot, shown: this.shown(cell.type) }))
				return { name, slot, shown: (rows: Value | Rows): ExpressionUncertainInputs[string] => (rows as Rows).map(({ values }) => {
					const record: Record<string, ExpressionInputScalar | ExpressionUnknown> = {}
					for (const { name, slot, shown } of cells) {
						const value = values[slot]!
						if (!(value instanceof Absent))
							define(record, name, value === UNKNOWN ? UNKNOWN_VALUE : shown(value as Given))
					}
					return record
				}) }
			})
		return (inputs) => {
			const result: Record<string, ExpressionUncertainInputs[string]> = {}
			for (const { name, slot, shown } of nouns) {
				const value = inputs[slot]
				if (value !== undefined)
					define(result, name, value === UNKNOWN ? UNKNOWN_VALUE : shown(value))
			}
			return result
		}
	}

	// ---- 型別

	/** 值放不放得進型別（數值已經換成型別的小數位數）；一定放得進時是 undefined。 */
	private fits(type: ScalarType): ((state: State, value: Given) => boolean) | undefined {
		const scalar = type as ExpressionScalarType
		if (scalar.type === 'text') {
			const { maxLength, pattern } = scalar
			const matches = pattern === undefined ? undefined : this.matcher(pattern)
			if (maxLength === undefined && !matches)
				return undefined
			return (state, value) => (maxLength === undefined || (value as string).length <= maxLength || textLength(value as string) <= maxLength) && (!matches || matches(state, value as string))
		}
		if (!isNumericType(scalar))
			return undefined
		const [min, max] = (['min', 'max'] as const).map((which) => {
			const bound = numericBound(scalar, which)
			return bound === undefined ? undefined : toUnits(exact(bound), scaleOf(type))
		})
		if (min === undefined && max === undefined)
			return undefined
		return (_, value) => (min === undefined || value as Units >= min) && (max === undefined || value as Units <= max)
	}

	private matcher(source: string): (state: State, text: string) => boolean {
		const known = this.matchers.get(source)
		if (known)
			return known
		const pattern = patternOf(source)
		const memo = new Memo<{ readonly matched: boolean, readonly cost: number }>(this.remembers)
		const matcher = (state: State, text: string): boolean => {
			let result = memo.get(text)
			if (!result) {
				const found = spend({ left: (state.maxWork - state.work) * STEPS_PER_WORK }, () => matchPattern(pattern, text))
				if (!found)
					throw LIMIT
				result = { matched: found.matched, cost: Math.ceil(found.steps / STEPS_PER_WORK) }
				memo.set(text, result)
			}
			state.charge(result.cost)
			return result.matched
		}
		this.matchers.set(source, matcher)
		return matcher
	}

	/** 位數可能超過上限的結果交給原本的求值器；bigint 才可能，number 最多 16 位。 */
	private bounded(state: State, value: Units): Units {
		if (typeof value === 'bigint') {
			const digits = (value < 0n ? -value : value).toString().length
			if (digits > this.compiled.limits.maxDigits)
				throw LIMIT
			state.charge(Math.ceil(digits / 32))
		}
		return value
	}

	// ---- 定義

	/** 一個公式的值（不是清單公式）：第一次讀到時求本體、檢查放不放得進宣告的型別，之後直接用。 */
	formula(name: string): Code {
		const known = this.formulaCodes.get(name)
		if (known)
			return known
		const formula = this.definition.formulas![name]!
		const type = formula.type as ExpressionScalarType
		const slot = this.formulaSlots.get(name)!
		const path: SourcePath = ['formulas', name]
		const body = this.aligned(this.node(formula.expression, [...path, 'expression']), scaleOf(type))
		const fits = this.fits(type)
		const outside = this.lazily((text: string) => failure('RESULT_OUT_OF_RANGE', path, text))
		const condition = onlyIfOf(type)
		const governor = condition && this.formula(condition.key)
		const misplaced = condition && failure('RESULT_OUT_OF_RANGE', path, misplacedText(name, type))
		const own = new Absent({ formula: name })
		const missing = lacking(path, neededText(name))
		const evaluate = (state: State): Value => {
			state.charge(body.cost)
			const value = body.run(state)
			if (value instanceof Failed)
				return value
			if (value instanceof Absent)
				return type.optional ? value.from ? value : own : missing(value)
			if (fits && !fits(state, value))
				return outside(outsideText(name, value, type))
			if (governor) {
				const given = governor.run(state)
				if (given instanceof Failed)
					return given
				if (given instanceof Absent || !condition.values.includes(given as string))
					return misplaced!
			}
			return value
		}
		const code: Code = { kind: kindOf(type), scale: scaleOf(type), cost: 1, lacks: type.optional === true, run: state => state.formulas[slot] ??= evaluate(state) }
		this.formulaCodes.set(name, code)
		return code
	}

	predicate(name: string): Test {
		const known = this.predicateCodes.get(name)
		if (known)
			return known
		const slot = this.predicateSlots.get(name)!
		const body = this.test(this.definition.predicates![name]!.predicate, ['predicates', name, 'predicate'])
		const code: Test = { cost: 1, run: (state) => {
			const found = state.predicates[slot]
			if (found !== undefined)
				return found
			state.charge(body.cost)
			return state.predicates[slot] = body.run(state)
		} }
		this.predicateCodes.set(name, code)
		return code
	}

	/** 清單公式的每一筆。 */
	list(name: string): Run<Rows | Failed> {
		const known = this.listCodes.get(name)
		if (known)
			return known
		const slot = this.formulaSlots.get(name)!
		const evaluate = this.listed(name, listFormulaOf(this.definition, name)!)
		const run: Run<Rows | Failed> = state => state.lists[slot] ??= evaluate(state)
		this.listCodes.set(name, run)
		return run
	}

	private listed(name: string, { type, parts }: ListFormula): Run<Rows | Failed> {
		const path: SourcePath = ['formulas', name]
		const { cells } = this.layoutOf(name)
		const pieces = parts.map(part => this.part(name, type, part))
		const columns = cells.map((cell) => {
			const declared = cellType(this.definition, type, cell.name)
			const label = `${name}.${cell.name}`
			const condition = onlyIfOf(declared)
			return {
				absent: cell.absent,
				optional: declared.optional === true,
				missing: unfilled(path, neededText(label)),
				fits: this.fits(declared),
				outside: this.lazily((text: string) => failure('RESULT_OUT_OF_RANGE', path, text)),
				text: (value: Given) => outsideText(label, value, declared),
				governor: condition && { slot: cells.find(({ name }) => name === condition.key)!.slot, values: condition.values, failed: failure('RESULT_OUT_OF_RANGE', path, misplacedText(label, declared)) },
			}
		})
		const { identity, maxItems } = type
		const key = identity === undefined ? undefined : cells.find(({ name }) => name === identity)!
		/** 有不知道的值時，這一筆還是一定合型別；條件和識別值看不出來的不算。 */
		const settled = (values: readonly Value[]): boolean => columns.every(({ governor }, slot) => !governor || values[slot] instanceof Absent || (values[slot] !== UNKNOWN && values[governor.slot] !== UNKNOWN)) && !(key && values[key.slot] === UNKNOWN)
		return (state) => {
			let failed: Failed | undefined
			const all: (readonly Value[])[] = []
			for (const piece of pieces) {
				const rows = piece(state)
				if (rows instanceof Failed)
					failed = worse(failed, rows)
				else
					all.push(...rows)
			}
			if (failed)
				return failed
			const rows: Row[] = []
			for (const values of all) {
				if (this.unknowns && !settled(values))
					return UNKNOWN
				const row: Value[] = []
				for (let slot = 0; slot < columns.length; slot++) {
					const { absent, optional, missing, fits, outside, text, governor } = columns[slot]!
					const value = values[slot]!
					if (value instanceof Absent) {
						if (!optional)
							failed = worse(failed, missing(value))
						row.push(value.from ? value : absent)
						continue
					}
					if (value === UNKNOWN) {
						row.push(value)
						continue
					}
					if (fits && !fits(state, value as Given))
						failed = worse(failed, outside(text(value as Given)))
					else if (governor && !governor.values.includes(values[governor.slot] as string))
						failed = worse(failed, governor.failed)
					row.push(value)
				}
				rows.push(new Row(row, rows.length))
			}
			if (failed)
				return failed
			if (maxItems !== undefined && rows.length > maxItems)
				return failure('RESULT_OUT_OF_RANGE', path, tooManyText(name, rows.length, maxItems))
			if (key && repeats(rows, key.slot)) {
				const keys = rows.map(({ values }) => key.kind === 'number' ? plainText(values[key.slot] as Units, key.scale) : String(values[key.slot]))
					.sort()
				return failure('RESULT_OUT_OF_RANGE', path, repeatedText(name, identity!, keys.find((each, index) => each === keys[index - 1])!))
			}
			return rows
		}
	}

	/** 清單公式的一份：先求讀的清單和 `limit`，再排、再截，最後求留下來的每一筆（evaluation.ts 的 `partRows`）。 */
	private part(name: string, type: ListFormula['type'], { node, needs, needsAt, cells, at }: ListPart): Run<readonly (readonly Value[])[] | Failed> {
		const required = needs.map((need, index) => this.operand(need, [...needsAt, index]))
		const ranking = this.ranking(node, at, undefined)
		const limit = node.limit && this.operand(node.limit, [...at, 'limit'])
		const { cells: declared } = this.layoutOf(name)
		const columns = declared.map(cell => this.aligned(this.node(cells[cell.name]!, [...at, 'of', 'record', cell.name], ranking.scope), cell.scale))
		const kept = this.unknowns ? declared.map(cell => this.retained(cells[cell.name]!, cellType(this.definition, type, cell.name), [...at, 'of', 'record', cell.name], ranking.scope)) : undefined
		const fixed = 1 + sum(required) + (limit?.cost ?? 0)
		const each = sum(columns)
		const placed = placedLast(ranking.scope.layout.type, node)
		const list = listName(node.list)
		const cutTie = failure('ORDER_TIED', at, tiedText.cut(list))
		const orderTie = failure('ORDER_TIED', at, tiedText.order(list, name))
		const { order, scope: { slot } } = ranking
		return (state) => {
			state.charge(fixed)
			for (const need of required) {
				const value = need.run(state)
				if (value instanceof Failed)
					return value
			}
			const entries = ranking.keep(state)
			if (entries instanceof Failed)
				return entries
			let most: Units | undefined
			if (limit) {
				const value = limit.run(state)
				if (value instanceof Failed)
					return value
				most = value as Units
				if (most < 0)
					return failure('RESULT_OUT_OF_RANGE', [...at, 'limit'], negativeLimitText(plainText(most, limit.scale)))
			}
			state.charge(entries.length * (Math.ceil(Math.log2(entries.length + 1)) + each))
			const sorted = node.orderBy ? [...entries].sort(order) : entries
			const size = most !== undefined && most < sorted.length ? Number(most) : sorted.length
			const last = sorted[size - 1]
			const cut = !placed && last !== undefined && size < sorted.length && order(last, sorted[size]!) === 0
			let reach = size
			if (cut) {
				while (reach < sorted.length && order(last, sorted[reach]!) === 0)
					reach++
			}
			let failed: Failed | undefined
			const rows: Value[][] = []
			for (let index = 0; index < reach; index++) {
				const { row, stamp } = sorted[index]!
				state.rows[slot] = row
				state.stamps[slot] = stamp
				const values: Value[] = []
				for (let column = 0; column < columns.length; column++) {
					const value = columns[column]!.run(state)
					// 照抄來的值不知道，還是一定合型別：只有這一格不知道。算出來的可能不合型別，整份不知道。
					if (value instanceof Failed && !(value === UNKNOWN && kept![column]!(state)))
						failed = worse(failed, value)
					values.push(value)
				}
				rows.push(values)
			}
			if (failed)
				return failed
			if (!placed && (cut || type.ordered)) {
				const differ = (index: number): boolean => order(sorted[index - 1]!, sorted[index]!) === 0 && !rows[index]!.every((value, column) => sameValue(rows[index - 1]![column]!, value))
				const pairs = rows.map((_, index) => index)
					.slice(1)
				// 並列的兩筆有不知道的值時，看不出來相不相同。
				if (this.unknowns && pairs.some(index => order(sorted[index - 1]!, sorted[index]!) === 0 && [...rows[index - 1]!, ...rows[index]!].includes(UNKNOWN)))
					return UNKNOWN
				if (cut && pairs.some(index => order(last, sorted[index]!) === 0 && differ(index)))
					return cutTie
				if (type.ordered && pairs.some(index => index < size && differ(index)))
					return orderTie
			}
			return size < rows.length ? rows.slice(0, size) : rows
		}
	}

	/** 三值的求值用：這個運算式不知道時，是不是照抄一個不知道的輸入，所以一定放得進 `type`。看不出來時是 false。 */
	private retained(node: Node, type: ScalarType, path: SourcePath, scope?: Scope): Run<boolean> {
		const same = (from: ScalarType): Run<boolean> => {
			const found = sameType(from, type)
			return () => found
		}
		if ('noun' in node)
			return same(this.definition.nouns[node.noun]!.type as ScalarType)
		if ('field' in node && !node.follow?.length) {
			const { layout } = this.reached(node, scope)
			const field = layout.type.fields[node.field]!
			return same({ ...fieldScalar(this.definition, field), ...(field.optional ? { optional: true } : {}) } as ScalarType)
		}
		if ('op' in node && node.op === 'if') {
			const condition = this.test(node.condition, [...path, 'condition'], scope)
			const [yes, no] = [this.retained(node.then, type, [...path, 'then'], scope), this.retained(node.else, type, [...path, 'else'], scope)]
			return (state) => {
				const holds = condition.run(state)
				return holds === true ? yes(state) : holds === false && no(state)
			}
		}
		return () => false
	}

	// ---- 逐筆

	private scope(operator: Operator, outer: Scope | undefined, group?: number): Scope {
		const slot = this.scopes++
		return { slot, layout: this.layoutOf(listName(operator.list)), group: group ?? -1 - slot, ...(operator.as === undefined ? {} : { as: operator.as }), ...(outer ? { outer } : {}) }
	}

	private reached(node: { readonly of?: string }, scope: Scope | undefined): Scope {
		let found = scope!
		while (node.of !== undefined && found.as !== node.of)
			found = found.outer!
		return found
	}

	/** 逐筆的運算讀的每一筆。 */
	private rows(operator: Operator, outer: Scope | undefined): Run<Rows | Failed> {
		const name = listName(operator.list)
		if (name === SINGLE)
			return () => SINGLE_ROWS
		const all = ((): Run<Rows | Failed> => {
			if (this.formulaSlots.has(name)) {
				const list = this.list(name)
				return operator.run ? state => list(state.followUp!) : list
			}
			const slot = this.nounSlots.get(name)!
			return operator.run ? state => state.followUp!.inputs[slot] as Rows : state => state.inputs[slot] as Rows
		})()
		if (!operator.within && operator.at === undefined)
			return all
		const owner = operator.within && { scope: this.reached(operator.within, outer).slot, field: this.layoutOf(name).slots.get(OWNER)!.slot }
		const at = operator.at === undefined ? undefined : this.reached({ of: operator.at }, outer).slot
		return (state) => {
			const found = all(state)
			if (found instanceof Failed)
				return found
			const own = owner ? (operator.run ? state.followUp! : state).within(found, owner.field, state.rows[owner.scope]!.index) : found
			if (at === undefined)
				return own
			const place = placeOf(state.rows[at]!)
			return own.slice(place, place + 1)
		}
	}

	/** `collect` 的 `where` 成立的每一筆和它們排序的值，以及誰在前面。 */
	private ranking(node: Collect, path: SourcePath, outer: Scope | undefined, group?: number): { readonly scope: Scope, readonly keep: Run<Chosen>, readonly order: (a: Entry, b: Entry) => number } {
		const rows = this.rows(node, outer)
		const scope = this.scope(node, outer, group)
		const { slot } = scope
		const where = node.where && this.test(node.where, [...path, 'where'], scope)
		const layers = (node.orderBy ?? []).map(({ by, direction }, index) => ({ by: this.operand(by, [...path, 'orderBy', index, 'by'], scope), sign: direction === 'desc' ? -1 : 1 }))
		const each = 1 + (where?.cost ?? 0) + layers.reduce((total, { by }) => total + by.cost, 0)
		const keep: Run<Chosen> = (state) => {
			const found = rows(state)
			if (found instanceof Failed)
				return found
			state.charge(found.length * each)
			const first = state.stamp + 1
			state.stamp += found.length
			let failed: Failed | undefined
			let kept: { readonly row: Row, readonly stamp: number }[] = []
			for (let index = 0; index < found.length; index++) {
				const row = found[index]!
				if (where) {
					state.rows[slot] = row
					state.stamps[slot] = first + index
					const holds = where.run(state)
					if (holds instanceof Failed)
						failed = worse(failed, holds)
					if (holds !== true)
						continue
				}
				kept.push({ row, stamp: first + index })
			}
			if (failed)
				return failed
			const entries: Entry[] = []
			for (const { row, stamp } of kept) {
				state.rows[slot] = row
				state.stamps[slot] = stamp
				const keys: Given[] = []
				for (const { by } of layers) {
					const value = by.run(state)
					if (value instanceof Failed) {
						failed = worse(failed, value)
						break
					}
					keys.push(value as Given)
				}
				entries.push({ row, stamp, keys })
			}
			kept = []
			return failed ?? entries
		}
		const order = (a: Entry, b: Entry): number => {
			for (let index = 0; index < layers.length; index++) {
				const compared = before(a.keys[index]!, b.keys[index]!)
				if (compared !== 0)
					return compared * layers[index]!.sign
			}
			return 0
		}
		return { scope, keep, order }
	}

	/** 有 `first` 的 `collect`。 */
	private first(node: Collect, path: SourcePath, outer: Scope | undefined): Code {
		const around = outer?.group ?? 0
		// 選到的 `record` 每個欄位各是一個只有 `of` 不同的 `collect`：選一次就好。
		const key = [around, ...SELECTS.map((name) => {
			const part = this.numbers.get(node[name]) ?? this.numbers.size
			this.numbers.set(node[name], part)
			return part
		})].join(' ')
		const memo = this.selectors.get(key) ?? this.selectors.size
		this.selectors.set(key, memo)
		const { scope, keep, order } = this.ranking(node, path, outer, memo + 1)
		const placed = placedLast(scope.layout.type, node)
		const select = (state: State): Chosen => {
			const at = outer ? state.stamps[outer.slot]! : state.root
			const found = state.selections[memo]
			if (found && found.at === at)
				return found.chosen
			const kept = keep(state)
			let chosen: Chosen = kept
			if (!(kept instanceof Failed)) {
				let tied: Entry[] = []
				for (const entry of kept) {
					const compared = tied.length === 0 ? 0 : order(entry, tied[0]!)
					if (compared < 0)
						tied = [entry]
					else if (compared === 0 && !(placed && tied.length > 0))
						tied.push(entry)
				}
				chosen = tied
			}
			state.selections[memo] = { at, chosen }
			return chosen
		}
		const of = this.node(node.of!, [...path, 'of'], scope)
		const none = new Absent({ first: listName(node.list) as string })
		const tie = failure('ORDER_TIED', path, tiedText.first(listName(node.list)))
		const { slot } = scope
		return { kind: of.kind, scale: of.scale, cost: 1, lacks: true, run: (state) => {
			const chosen = select(state)
			if (chosen instanceof Failed)
				return chosen
			if (chosen.length === 0)
				return none
			state.charge(chosen.length * of.cost)
			let failed: Failed | undefined
			let same = true
			let result: Value | undefined
			for (const { row, stamp } of chosen) {
				state.rows[slot] = row
				state.stamps[slot] = stamp
				const value = of.run(state)
				if (value instanceof Failed)
					failed = worse(failed, value)
				else if (result === undefined)
					result = value
				else if (!sameValue(result, value))
					same = false
				// 都沒有值而來源不同時，取哪一個和清單的順序無關。
				else if (value instanceof Absent && JSON.stringify(value.from ?? null) < JSON.stringify((result as Absent).from ?? null))
					result = value
			}
			return failed ?? (same ? result! : tie)
		} }
	}

	// ---- 運算式

	/** 運算元：一定要有值，沒有值是求不出值。 */
	private operand(node: Node, path: SourcePath, scope?: Scope): Code {
		const code = this.node(node, path, scope)
		if (!code.lacks)
			return code
		const { run } = code
		const missing = lacking(path)
		return { ...code, lacks: false, run: (state) => {
			const value = run(state)
			return value instanceof Absent ? missing(value) : value
		} }
	}

	private operands(nodes: readonly Node[], path: SourcePath, scope?: Scope): readonly Code[] {
		const codes = nodes.map((node, index) => this.operand(node, [...path, index], scope))
		const scale = Math.max(...codes.map(code => code.scale))
		return codes.map(code => this.aligned(code, scale))
	}

	private node(node: Node, path: SourcePath, scope?: Scope): Code {
		this.count()
		if ('literal' in node) {
			const { literal } = node
			switch (literal.type) {
				case 'boolean':
				case 'enum':
				case 'text':
					return constant(literal.type, literal.value)
				case 'set':
					return constant('set', new Set(literal.values))
				default: {
					const value = exact(numericLiteral(literal), literal.type === 'integer')
					return constant('number', unitsOf(value.n), value.scale)
				}
			}
		}
		if ('absent' in node) {
			const none = new Absent()
			return { kind: 'absent', scale: 0, cost: 1, lacks: true, run: () => none }
		}
		if ('noun' in node) {
			const slot = this.nounSlots.get(node.noun)!
			const type = this.definition.nouns[node.noun]!.type as ScalarType
			return { kind: kindOf(type), scale: scaleOf(type), cost: 1, lacks: type.optional === true, run: node.run ? state => state.followUp!.inputs[slot] as Value : state => state.inputs[slot] as Value }
		}
		if ('formula' in node) {
			const formula = this.formula(node.formula)
			return node.run ? { ...formula, run: state => formula.run(state.followUp!) } : formula
		}
		if ('field' in node)
			return this.field(node, path, this.reached(node, scope))
		if ('position' in node) {
			const { slot } = this.reached({ of: node.position }, scope)
			return { kind: 'number', scale: 0, cost: 1, lacks: false, run: state => placeOf(state.rows[slot]!) + 1 }
		}
		if ('record' in node)
			return notLowered()
		switch (node.op) {
			case 'checked': {
				const evaluated = (node.evaluated ?? []).map((value, index) => this.node(value, [...path, 'evaluated', index], scope))
				const needs = (node.needs ?? []).map((value, index) => this.operand(value, [...path, 'needs', index], scope))
				const arg = this.node(node.arg, [...path, 'arg'], scope)
				const missing = node.required === undefined ? undefined : lacking(path, neededText(node.required))
				return { kind: arg.kind, scale: arg.scale, cost: 1 + sum(evaluated) + sum(needs) + arg.cost, lacks: arg.lacks && !missing, run: (state) => {
					let failed: Failed | undefined
					for (const code of evaluated) {
						const value = code.run(state)
						if (value instanceof Failed)
							failed = worse(failed, value)
					}
					if (failed)
						return failed
					for (const code of needs) {
						const value = code.run(state)
						if (value instanceof Failed)
							return value
					}
					const value = arg.run(state)
					return missing && value instanceof Absent ? missing(value) : value
				} }
			}
			case 'add':
			case 'sub': {
				const [a, b] = this.operands(node.args, [...path, 'args'], scope) as [Code, Code]
				const combine = node.op === 'add' ? addUnits : subtractUnits
				return numeric(a, b, a.scale, (state, x, y) => this.bounded(state, combine(x, y)))
			}
			case 'mul': {
				const [a, b] = node.args.map((arg, index) => this.operand(arg, [...path, 'args', index], scope)) as [Code, Code]
				const scale = a.scale + b.scale
				if (node.scale === undefined)
					return numeric(a, b, scale, (state, x, y) => this.bounded(state, multiplyUnits(x, y)))
				const round = this.rescaling(scale, node.scale, node.rounding!)
				return numeric(a, b, node.scale, (state, x, y) => round(this.bounded(state, multiplyUnits(x, y))))
			}
			case 'div': {
				const [a, b] = node.args.map((arg, index) => this.operand(arg, [...path, 'args', index], scope)) as [Code, Code]
				const exponent = node.scale! + b.scale - a.scale
				const [up, down] = [this.power(Math.max(exponent, 0)), this.power(Math.max(-exponent, 0))]
				const zero = failure('DIVISION_BY_ZERO', path, 'Division by zero')
				const rounding = node.rounding!
				return numeric(a, b, node.scale!, (state, x, y) => y === 0 ? zero : this.bounded(state, divideUnits(scaleUnits(x, up), scaleUnits(y, down), rounding)))
			}
			case 'round': {
				const arg = this.operand(node.arg, [...path, 'arg'], scope)
				const round = this.rescaling(arg.scale, node.scale, node.rounding)
				return { kind: 'number', scale: node.scale, cost: 2 + arg.cost, lacks: false, run: (state) => {
					const value = arg.run(state)
					return value instanceof Failed ? value : this.bounded(state, round(value as Units))
				} }
			}
			case 'min':
			case 'max': {
				const args = this.operands(node.args, [...path, 'args'], scope)
				const least = node.op === 'min'
				return { kind: 'number', scale: args[0]!.scale, cost: 1 + sum(args), lacks: false, run: (state) => {
					let best: Units | undefined
					for (const arg of args) {
						const value = arg.run(state)
						if (value instanceof Failed)
							return value
						if (best === undefined || (least ? (value as Units) < best : (value as Units) > best))
							best = value as Units
					}
					return best!
				} }
			}
			case 'coalesce': {
				const args = this.joined(node.args.map((arg, index) => this.node(arg, [...path, 'args', index], scope)))
				const none = new Absent()
				return { ...args.type, cost: 1 + sum(args.codes), lacks: args.codes.every(({ lacks }) => lacks), run: (state) => {
					let missing: Absent | undefined
					for (const arg of args.codes) {
						const value = arg.run(state)
						if (!(value instanceof Absent))
							return value
						if (missing === undefined && value.from)
							missing = value
					}
					return missing ?? none
				} }
			}
			case 'if': {
				const condition = this.test(node.condition, [...path, 'condition'], scope)
				const { type, codes: [yes, no] } = this.joined([this.node(node.then, [...path, 'then'], scope), this.node(node.else, [...path, 'else'], scope)]) as { readonly type: Pick<Code, 'kind' | 'scale'>, readonly codes: readonly [Code, Code] }
				return { ...type, cost: 1 + condition.cost + Math.max(yes.cost, no.cost), lacks: yes.lacks || no.lacks, run: (state) => {
					const holds = condition.run(state)
					return holds === true ? yes.run(state) : holds === false ? no.run(state) : holds
				} }
			}
			case 'sum': {
				const rows = this.rows(node, scope)
				const inner = this.scope(node, scope)
				const where = node.where && this.test(node.where, [...path, 'where'], inner)
				const of = this.operand(node.of, [...path, 'of'], inner)
				const each = 1 + (where?.cost ?? 0) + of.cost
				return { kind: 'number', scale: of.scale, cost: 1, lacks: false, run: (state) => {
					const found = rows(state)
					if (found instanceof Failed)
						return found
					state.charge(found.length * each)
					let failed: Failed | undefined
					let total: Units = 0
					for (const row of found) {
						state.enter(inner.slot, row)
						if (where) {
							const holds = where.run(state)
							if (holds instanceof Failed)
								failed = worse(failed, holds)
							if (holds !== true)
								continue
						}
						const value = of.run(state)
						if (value instanceof Failed)
							failed = worse(failed, value)
						else
							total = this.bounded(state, addUnits(total, value as Units))
					}
					return failed ?? total
				} }
			}
			case 'foldCase': {
				const arg = this.operand(node.arg, [...path, 'arg'], scope)
				const { letters } = node
				return { kind: 'text', scale: 0, cost: 1 + arg.cost, lacks: false, run: (state) => {
					const text = arg.run(state)
					if (text instanceof Failed)
						return text
					state.charge(Math.ceil((text as string).length / STEPS_PER_WORK))
					return foldText(text as string, letters)
				} }
			}
			case 'union':
			case 'intersect':
			case 'difference': {
				const [a, b] = node.args.map((arg, index) => this.operand(arg, [...path, 'args', index], scope)) as [Code, Code]
				const { op } = node
				return { kind: 'set', scale: 0, cost: 1 + a.cost + b.cost, lacks: false, run: (state) => {
					const left = a.run(state)
					if (left instanceof Failed)
						return left
					const right = b.run(state)
					if (right instanceof Failed)
						return right
					const [x, y] = [left as ReadonlySet<string>, right as ReadonlySet<string>]
					state.charge(Math.ceil((x.size + y.size) / 32))
					return op === 'union' ? new Set([...x, ...y]) : new Set([...x].filter(value => y.has(value) === (op === 'intersect')))
				} }
			}
			case 'count': {
				if ('arg' in node) {
					const arg = this.operand(node.arg, [...path, 'arg'], scope)
					return { kind: 'number', scale: 0, cost: 1 + arg.cost, lacks: false, run: (state) => {
						const value = arg.run(state)
						return value instanceof Failed ? value : (value as ReadonlySet<string>).size
					} }
				}
				const rows = this.rows(node, scope)
				if (!node.where) {
					return { kind: 'number', scale: 0, cost: 1, lacks: false, run: (state) => {
						const found = rows(state)
						return found instanceof Failed ? found : found.length
					} }
				}
				const count = this.counting(rows, this.scope(node, scope), node.where, [...path, 'where'])
				return { kind: 'number', scale: 0, cost: 1, lacks: false, run: count }
			}
			case 'unionOver':
			case 'intersectOver': {
				const rows = this.rows(node, scope)
				const inner = this.scope(node, scope)
				const of = this.operand(node.of, [...path, 'of'], inner)
				const union = node.op === 'unionOver'
				// 空的 list：聯集是空集合，交集是集合可以放的全部值（D466）。
				const universe = union ? [] : this.compiled.universes.get(JSON.stringify(path))!
				return { kind: 'set', scale: 0, cost: 1, lacks: false, run: (state) => {
					const found = rows(state)
					if (found instanceof Failed)
						return found
					state.charge(found.length * (of.cost + 1))
					let failed: Failed | undefined
					let values: ReadonlySet<string> | undefined
					for (const row of found) {
						state.enter(inner.slot, row)
						const value = of.run(state)
						if (value instanceof Failed)
							failed = worse(failed, value)
						else
							values = values === undefined ? value as ReadonlySet<string> : union ? new Set([...values, ...value as ReadonlySet<string>]) : new Set([...values].filter(item => (value as ReadonlySet<string>).has(item)))
					}
					return failed ?? values ?? new Set(universe)
				} }
			}
			case 'concat':
				// 只是清單公式的整個運算式，由 lists.ts 的 `listFormulaOf` 拆成一份一份。
				return notLowered()
			case 'collect':
				return this.first(node, path, scope)
			default:
				return unsupported(node)
		}
	}

	/** 有幾筆讓 `where` 成立；全部都求。 */
	private counting(rows: Run<Rows | Failed>, scope: Scope, where: Predicate, path: SourcePath): Run<number | Failed> {
		const { slot } = scope
		const test = this.test(where, path, scope)
		return (state) => {
			const found = rows(state)
			if (found instanceof Failed)
				return found
			state.charge(found.length * test.cost)
			let failed: Failed | undefined
			let count = 0
			for (const row of found) {
				state.enter(slot, row)
				const holds = test.run(state)
				if (holds === true)
					count++
				else if (holds !== false)
					failed = worse(failed, holds)
			}
			return failed ?? count
		}
	}

	/** 這一筆的欄位，有 `follow` 時沿 ref 一步步換成對方那一筆的欄位（D467 (3)）；經過的 ref 沒有值時求不出值。 */
	private field(node: { readonly field: string, readonly follow?: readonly string[] }, path: SourcePath, { slot, layout }: Scope): Code {
		const start = layout.slots.get(node.field)!
		if (!node.follow?.length) {
			const at = start.slot
			return { kind: start.kind, scale: start.scale, cost: 1, lacks: start.lacks, run: state => state.rows[slot]!.values[at]! }
		}
		const missing = lacking(path)
		let from = layout
		let cell = start
		const steps = node.follow.map((next) => {
			const { list: target } = from.type.fields[cell.name] as { readonly list: string }
			const to = this.layoutOf(target)
			const step = { list: from.name, field: cell, target, rows: this.nounSlots.get(target)!, identity: to.slots.get(to.type.identity!)!.slot, next: to.slots.get(next)!.slot }
			from = to
			cell = to.slots.get(next)!
			return step
		})
		return { kind: cell.kind, scale: cell.scale, cost: 1, lacks: cell.lacks, run: (state) => {
			let current = state.rows[slot]!
			let value = current.values[start.slot]!
			for (const { list, field, target, rows, identity, next } of steps) {
				if (value instanceof Absent)
					return missing(value)
				const targets = state.inputs[rows] as Rows | Failed
				if (value instanceof Failed || targets instanceof Failed)
					return UNKNOWN
				const found = state.lookup(targets, identity, value)
				// 對方有不知道的識別值時，可能就是那一筆。
				if (!found && this.unknowns && targets.some(({ values }) => values[identity] === UNKNOWN))
					return UNKNOWN
				// 只屬於來源輸入的名詞（`sourceOnly`）的 ref 可能指不到任何一筆。
				if (!found) {
					const key = field.kind === 'number' ? plainText(value as Units, field.scale) : String(value)
					return failure('INPUT_INVALID', path, integrityMessage({ kind: 'missing', list, index: current.index, field: field.name, key, target }))
				}
				current = found
				value = current.values[next]!
			}
			return value
		} }
	}

	// ---- 判斷

	private test(predicate: Predicate, path: SourcePath, scope?: Scope): Test {
		this.count()
		if ('predicate' in predicate) {
			const target = this.predicate(predicate.predicate)
			return { cost: 1, run: predicate.run ? state => target.run(state.followUp!) : target.run }
		}
		switch (predicate.op) {
			case 'all':
			case 'any': {
				const args = predicate.args.map((arg, index) => this.test(arg, [...path, 'args', index], scope))
				/** 遇到這個結果就不用再往下看。 */
				const decided = predicate.op === 'any'
				return { cost: 1 + sum(args), run: (state) => {
					for (const arg of args) {
						const holds = arg.run(state)
						if (holds !== !decided)
							return holds
					}
					return !decided
				} }
			}
			case 'not': {
				const arg = this.test(predicate.args[0], [...path, 'args', 0], scope)
				return { cost: 1 + arg.cost, run: (state) => {
					const holds = arg.run(state)
					return typeof holds === 'boolean' ? !holds : holds
				} }
			}
			case 'in': {
				const left = this.operand(predicate.args[0], [...path, 'args', 0], scope)
				const options = predicate.args[1].map((option, index) => this.operand(option, [...path, 'args', 1, index], scope))
				const scale = Math.max(left.scale, ...options.map(option => option.scale))
				const tested = this.aligned(left, scale)
				const choices = options.map(option => this.aligned(option, scale))
				const cost = 1 + left.cost + sum(options)
				if (choices.every(({ constant }) => constant !== undefined)) {
					const values = new Set<Value>(choices.map(({ constant }) => keyed(constant!)))
					return { cost, run: (state) => {
						const value = tested.run(state)
						return value instanceof Failed ? value : values.has(keyed(value))
					} }
				}
				return { cost, run: (state) => {
					const value = tested.run(state)
					if (value instanceof Failed)
						return value
					for (const choice of choices) {
						const option = choice.run(state)
						if (option instanceof Failed)
							return option
						if (option === value)
							return true
					}
					return false
				} }
			}
			case 'contains':
			case 'subset': {
				const [a, b] = predicate.args.map((arg, index) => this.operand(arg, [...path, 'args', index], scope)) as [Code, Code]
				const holds: (left: ReadonlySet<string>, right: Value) => boolean = predicate.op === 'contains' ? (left, right) => left.has(right as string) : (left, right) => isSubset(left, right as ReadonlySet<string>)
				return { cost: 1 + a.cost + b.cost, run: (state) => {
					const left = a.run(state)
					if (left instanceof Failed)
						return left
					const right = b.run(state)
					return right instanceof Failed ? right : holds(left as ReadonlySet<string>, right)
				} }
			}
			case 'isPresent': {
				const arg = this.node(predicate.args[0], [...path, 'args', 0], scope)
				return { cost: 1 + arg.cost, run: (state) => {
					const value = arg.run(state)
					return value instanceof Failed ? value : !(value instanceof Absent)
				} }
			}
			case 'matches': {
				const arg = this.operand(predicate.args[0], [...path, 'args', 0], scope)
				const matches = this.matcher(predicate.pattern)
				return { cost: 1 + arg.cost, run: (state) => {
					const value = arg.run(state)
					return value instanceof Failed ? value : matches(state, value as string)
				} }
			}
			case 'isEmpty': {
				const arg = this.operand(predicate.args[0], [...path, 'args', 0], scope)
				return { cost: 1 + arg.cost, run: (state) => {
					const value = arg.run(state)
					return value instanceof Failed ? value : (value as ReadonlySet<string>).size === 0
				} }
			}
			case 'forall':
			case 'exists': {
				const rows = this.rows(predicate, scope)
				const inner = this.scope(predicate, scope)
				const test = this.test(predicate.holds, [...path, 'holds'], inner)
				const all = predicate.op === 'forall'
				return { cost: 1, run: (state) => {
					const found = rows(state)
					if (found instanceof Failed)
						return found
					state.charge(found.length * test.cost)
					let failed: Failed | undefined
					let result = all
					for (const row of found) {
						state.enter(inner.slot, row)
						const holds = test.run(state)
						if (holds instanceof Failed)
							failed = worse(failed, holds)
						else if (holds !== all)
							result = holds
					}
					return failed ?? result
				} }
			}
			case 'eq':
			case 'neq':
			case 'gt':
			case 'gte':
			case 'lt':
			case 'lte': {
				const [a, b] = this.operands(predicate.args, [...path, 'args'], scope) as [Code, Code]
				return { cost: 1 + a.cost + b.cost, run: comparing(predicate.op, a, b) }
			}
			default:
				return unsupported(predicate)
		}
	}

	// ---- 整份

	/** 被引用的先（和原本的求值器同一個順序）：先算好，之後的引用都是現成的，不會沿著引用鏈變深。 */
	private ordered(keys: ReadonlySet<string>): readonly Run<unknown>[] {
		return this.compiled.order.filter(key => keys.has(key))
			.map(key => this.named(key))
	}

	private named(key: string): Run<unknown> {
		const at = key.indexOf(':')
		const name = key.slice(at + 1)
		return key.slice(0, at) === 'predicate' ? this.predicate(name).run : listFormulaOf(this.definition, name) ? this.list(name) : this.formula(name).run
	}

	evaluation(formulas: readonly string[], predicates: readonly string[], sourceOnly: readonly string[] | undefined): (raw: unknown) => ExpressionUncertainEvaluation | undefined {
		const { dependencies } = this.compiled
		const needed = new Set<string>()
		const pending = new Set<string>()
		for (const [kind, names] of [['formula', formulas], ['predicate', predicates]] as const) {
			for (const name of names) {
				const { transitiveNouns, transitiveFormulas, transitivePredicates } = dependencies[`${kind}s`][name]!
				pending.add(`${kind}:${name}`)
				transitiveNouns.forEach(noun => needed.add(noun))
				transitiveFormulas.forEach(other => pending.add(`formula:${other}`))
				transitivePredicates.forEach(other => pending.add(`predicate:${other}`))
			}
		}
		const order = this.ordered(pending)
		const read = this.inputs(needed, sourceOnly)
		const values = formulas.map((name) => {
			if (listFormulaOf(this.definition, name)) {
				const [list, output] = [this.list(name), this.listOutput(name)]
				return { name, run: (state: State): ExpressionUncertainItem<ExpressionOutputValue> => {
					const rows = list(state)
					// 結果不能只有一部分不知道。
					if (this.unknowns && !(rows instanceof Failed) && rows.some(({ values }) => values.includes(UNKNOWN)))
						return failedItem(UNKNOWN)
					return rows instanceof Failed ? failedItem(rows) : { status: 'value', value: output(rows) }
				} }
			}
			const [formula, output] = [this.formula(name), this.output(this.definition.formulas![name]!.type as ScalarType)]
			return { name, run: (state: State): ExpressionUncertainItem<ExpressionOutputValue> => {
				const value = formula.run(state)
				return value instanceof Failed ? failedItem(value) : { status: 'value', value: output(value) }
			} }
		})
		const tests = predicates.map(name => ({ name, run: this.predicate(name).run }))
		return (raw) => {
			const state = read(raw)
			if (!state)
				return undefined
			for (const run of order)
				run(state)
			const formulaResults: Record<string, ExpressionUncertainItem<ExpressionOutputValue>> = Object.create(null)
			for (const { name, run } of values)
				formulaResults[name] = run(state)
			const predicateResults: Record<string, ExpressionUncertainItem<boolean>> = Object.create(null)
			for (const { name, run } of tests) {
				const holds = run(state)
				predicateResults[name] = holds instanceof Failed ? failedItem(holds) : { status: 'value', value: holds }
			}
			return { success: true, formulas: formulaResults, predicates: predicateResults }
		}
	}

	/** 一個性質。 */
	property(name: string): (raw: unknown) => ExpressionUncertainPropertyEvaluation | undefined {
		const { assume, followUp, sourceOnly, holds } = this.definition.properties![name]!
		const path: SourcePath = ['properties', name]
		// 先照引用的順序編譯，編譯時不會沿著引用鏈變深。
		this.ordered(new Set(this.compiled.order))
		const read = this.inputs(this.compiled.properties.get(name)!)
		const premise = assume && this.test(assume, [...path, 'assume'])
		const orders = new Map<string, Layout>()
		const steps = Object.entries(followUp ?? {})
			.map(([noun, entry]) => this.followUpStep(noun, entry as ExpressionNode | ExpressionListMap | { readonly formula: string }, [...path, 'followUp', noun], orders))
		const governed = Object.keys(followUp ?? {})
			.flatMap((noun) => {
				const { type } = this.definition.nouns[noun]!
				const condition = type.type === 'list' ? undefined : onlyIfOf(type)
				return condition ? [{ slot: this.nounSlots.get(noun)!, governor: this.nounSlots.get(condition.key)!, values: condition.values, outside: failure('INPUT_OUT_OF_RANGE', [...path, 'followUp', noun], FOLLOW_UP_OUTSIDE) }] : []
			})
		const linked = this.integrity(sourceOnly)
		const shown = this.shownInputs(orders)
		const conclusion = this.test(holds, [...path, 'holds'])
		const discarded = ({ diagnostic }: Failed): ExpressionUncertainPropertyEvaluation => ({ success: true, outcome: 'discarded', diagnostic })
		const failed = (found: Failed): ExpressionUncertainPropertyEvaluation => found === UNKNOWN ? { success: true, outcome: 'unknown' } : { success: true, outcome: 'failed', diagnostic: found.diagnostic }
		return (raw) => {
			const source = read(raw)
			if (!source)
				return undefined
			if (premise) {
				source.charge(premise.cost)
				const met = premise.run(source)
				if (met !== true) {
					return met === false ? { success: true, outcome: 'unmet' } : failed(met)
				}
			}
			let second: ExpressionUncertainInputs | undefined
			/** 第二組輸入可能不合法：不管 `holds` 是什麼，結論都不知道。 */
			let doubtful = false
			if (followUp) {
				const next = [...source.inputs]
				for (const step of steps) {
					const problem = step(source, next)
					if (problem instanceof Failed) {
						doubtful = true
					}
					else if (problem) {
						return doubtful ? failed(UNKNOWN) : problem.outside ? discarded(problem.outside) : failed(problem.failed!)
					}
				}
				for (const { slot, governor, values, outside } of governed) {
					if (next[slot] instanceof Absent)
						continue
					if (next[slot] === UNKNOWN || next[governor] === UNKNOWN) {
						doubtful = true
					}
					else if (!values.includes(next[governor] as string)) {
						return doubtful ? failed(UNKNOWN) : discarded(outside)
					}
				}
				const state = new State(next, source.maxWork)
				const fitting = linked(state)
				if (fitting === false) {
					const { found, certain } = this.problem(next, [...path, 'followUp'], sourceOnly)
					if (found)
						return doubtful ? failed(UNKNOWN) : discarded(new Failed(found))
					doubtful ||= !certain
				}
				doubtful ||= fitting === undefined
				source.followUp = state
				source.root = ++source.stamp
				second = shown(next)
			}
			source.charge(conclusion.cost)
			const result = conclusion.run(source)
			const also = second ? { followUp: second } : {}
			if (doubtful)
				return { ...failed(UNKNOWN), ...also } as ExpressionUncertainPropertyEvaluation
			return result instanceof Failed ? { ...failed(result), ...also } as ExpressionUncertainPropertyEvaluation : { success: true, outcome: result ? 'holds' : 'violated', ...also }
		}
	}

	/** 一個性質的 `followUp` 算出每個名詞的新值，不看 ref 指不指得到、識別值有沒有重複，也不求 `holds`。求不出的值當成不知道。 */
	followUp(name: string): (raw: unknown) => ExpressionUncertainFollowUp | undefined {
		const { followUp = {} } = this.definition.properties![name]!
		const path: SourcePath = ['properties', name, 'followUp']
		this.ordered(new Set(this.compiled.order))
		const read = this.inputs(this.compiled.properties.get(name)!)
		const orders = new Map<string, Layout>()
		const steps = Object.entries(followUp)
			.map(([noun, entry]) => {
				const { type } = this.definition.nouns[noun]!
				const condition = type.type === 'list' ? undefined : onlyIfOf(type)
				return {
					noun,
					slot: this.nounSlots.get(noun)!,
					step: this.followUpStep(noun, entry as ExpressionNode | ExpressionListMap | { readonly formula: string }, [...path, noun], orders),
					governor: condition && { slot: this.nounSlots.get(condition.key)!, values: condition.values, outside: failure('INPUT_OUT_OF_RANGE', [...path, noun], FOLLOW_UP_OUTSIDE) },
				}
			})
		const shown = this.shownInputs(orders)
		return (raw) => {
			const source = read(raw)
			if (!source)
				return undefined
			const next = [...source.inputs]
			const outside = new Map<string, Failed>()
			const failed = new Map<string, Failed>()
			for (const { noun, slot, step } of steps) {
				const failures: Failed[] = []
				const problem = step(source, next, failures)
				const found = problem instanceof Failed ? undefined : problem?.outside ?? (problem?.failed && UNFILLED.has(problem.failed) ? problem.failed : undefined)
				if (found)
					outside.set(noun, found)
				else if (problem && !(problem instanceof Failed))
					failures.push(problem.failed!)
				if (problem && !(problem instanceof Failed))
					next[slot] = UNKNOWN
				if (failures.length > 0)
					failed.set(noun, failures.reduce(worse))
			}
			for (const { noun, slot, governor } of steps) {
				if (governor && !(next[slot] instanceof Absent) && next[slot] !== UNKNOWN && next[governor.slot] !== UNKNOWN && !governor.values.includes(next[governor.slot] as string))
					outside.set(noun, governor.outside)
			}
			const values = shown(next)
			return { success: true, nouns: Object.assign(Object.create(null), Object.fromEntries(steps.map(({ noun }): [string, ExpressionUncertainNext] => [noun, outside.has(noun)
				? { status: 'outside', diagnostic: outside.get(noun)!.diagnostic }
				: { status: 'value', value: values[noun]!, ...(failed.has(noun) ? { diagnostic: failed.get(noun)!.diagnostic } : {}) }]))) }
		}
	}

	/**
	 * `followUp` 的一個名詞：算出第二組輸入的值寫進 `next`；放不進型別是 `outside`，求不出值是 `failed`；{@link UNKNOWN} 是寫好了，但不知道合不合型別。給 `failures` 時，`map` 求不出的那一格當成不知道、
	 * 原因放進去，其他照算，而且一定要有值卻沒有的也是 `outside`。
	 */
	private followUpStep(noun: string, entry: DeepReadonly<ExpressionNode | ExpressionListMap> | { readonly formula: string }, at: SourcePath, orders: Map<string, Layout>): (source: State, next: (Value | Rows | undefined)[], failures?: Failed[]) => { readonly outside?: Failed, readonly failed?: Failed } | Failed | undefined {
		const { type } = this.definition.nouns[noun]!
		const slot = this.nounSlots.get(noun)!
		if (type.type !== 'list') {
			const scalar = type as ScalarType
			const code = this.aligned(this.node(entry as Node, at), scaleOf(scalar))
			const fits = this.fits(scalar)
			const missing = unfilled(at)
			const outside = { outside: failure('INPUT_OUT_OF_RANGE', at, FOLLOW_UP_OUTSIDE) }
			const kept = this.unknowns ? this.retained(entry as Node, scalar, at) : undefined
			return (source, next) => {
				source.charge(code.cost)
				const value = code.run(source)
				if (value === UNKNOWN) {
					next[slot] = UNKNOWN
					return kept!(source) ? undefined : UNKNOWN
				}
				if (value instanceof Failed)
					return { failed: value }
				if (value instanceof Absent) {
					if (!type.optional)
						return { failed: missing(value) }
					next[slot] = this.nounAbsent[slot]
					return undefined
				}
				if (fits && !fits(source, value))
					return outside
				next[slot] = value
				return undefined
			}
		}
		const layout = this.layoutOf(noun)
		if ('formula' in entry) {
			const { formula } = entry
			const list = this.list(formula)
			const from = this.layoutOf(formula)
			orders.set(noun, from)
			const cells = layout.cells.map(({ name, scale, absent }) => {
				const cell = from.slots.get(name)!
				return { slot: cell.slot, absent, factor: scale === cell.scale ? undefined : this.power(scale - cell.scale) }
			})
			return (source, next) => {
				const rows = list(source)
				if (rows === UNKNOWN) {
					next[slot] = UNKNOWN
					return UNKNOWN
				}
				if (rows instanceof Failed) {
					const { code, path, message } = rows.diagnostic
					return code === 'RESULT_OUT_OF_RANGE' && path.length === 2 && path[1] === formula
						? { outside: failure('INPUT_OUT_OF_RANGE', at, Object.hasOwn(type.fields, ITEM) ? FOLLOW_UP_OUTSIDE : message) }
						: { failed: rows }
				}
				next[slot] = rows.map(({ values, index }) => new Row(cells.map(({ slot, absent, factor }) => {
					const value = values[slot]!
					return value instanceof Absent ? absent : factor && value !== UNKNOWN ? scaleUnits(value as Units, factor) : value
				}), index))
				return undefined
			}
		}
		const map = entry as DeepReadonly<ExpressionListMap>
		const scope = this.scope({ list: noun, ...(map.as === undefined ? {} : { as: map.as }) }, undefined)
		const set = Object.entries(map.set)
			.map(([field, expression]) => {
				const cell = layout.slots.get(field)!
				const condition = onlyIfOf(type.fields[field]!)
				return {
					cell,
					code: this.aligned(this.node(expression, [...at, 'set', field], scope), cell.scale),
					fits: this.fits(cell.type),
					missing: unfilled([...at, 'set', field]),
					kept: this.unknowns ? this.retained(expression, type.fields[field]!.type === 'ref' ? { ...cell.type, ...(cell.lacks ? { optional: true } : {}) } as ScalarType : type.fields[field] as ScalarType, [...at, 'set', field], scope) : undefined,
					governor: condition && { slot: layout.slots.get(condition.key)!.slot, values: condition.values },
				}
			})
		const each = set.reduce((total, { code }) => total + code.cost, 0)
		return (source, next, failures) => {
			const rows = source.inputs[slot] as Rows | Failed
			if (rows instanceof Failed) {
				next[slot] = UNKNOWN
				return UNKNOWN
			}
			source.charge(rows.length * each)
			let doubtful = false
			let failed: Failed | undefined
			let place: SourcePath | undefined
			const changed: Row[] = []
			for (const row of rows) {
				source.enter(scope.slot, row)
				const values = [...row.values]
				let good = true
				for (const { cell, code, fits, missing, kept } of set) {
					let value = code.run(source)
					if (value instanceof Absent)
						value = cell.lacks ? cell.absent : missing(value)
					if (value === UNKNOWN) {
						doubtful ||= !kept!(source)
						values[cell.slot] = UNKNOWN
						continue
					}
					if (value instanceof Failed && failures && !UNFILLED.has(value)) {
						failures.push(value)
						doubtful = true
						values[cell.slot] = UNKNOWN
						continue
					}
					if (value instanceof Failed) {
						failed = worse(failed, value)
						good = false
						break
					}
					if (!(value instanceof Absent) && fits && !fits(source, value)) {
						place ??= [...at, row.index, cell.name]
						good = false
						break
					}
					values[cell.slot] = value
				}
				if (good) {
					// 改完之後條件不成立卻有值的，不是合法的輸入。
					doubtful ||= set.some(({ cell, governor }) => governor && !(values[cell.slot] instanceof Absent) && (values[cell.slot] === UNKNOWN || values[governor.slot] === UNKNOWN))
					const misplaced = set.find(({ cell, governor }) => governor && !(values[cell.slot] instanceof Absent) && values[governor.slot] !== UNKNOWN && !governor.values.includes(values[governor.slot] as string))
					if (misplaced)
						place ??= [...at, row.index, misplaced.cell.name]
				}
				changed.push(new Row(values, row.index))
			}
			// 有一格確定放不進型別時，別的格不知道也一樣放不進。
			if (failures && (failed || place))
				return { outside: failed ?? failure('INPUT_OUT_OF_RANGE', place!, FOLLOW_UP_OUTSIDE) }
			if (doubtful && (failed || place))
				return { failed: UNKNOWN }
			if (failed)
				return { failed }
			if (place)
				return { outside: failure('INPUT_OUT_OF_RANGE', place, FOLLOW_UP_OUTSIDE) }
			next[slot] = changed
			return doubtful ? UNKNOWN : undefined
		}
	}
}

/** 兩個型別放得進的值相同；`from` 可以沒有值時，`to` 也要可以。 */
function sameType(from: ScalarType, to: ScalarType): boolean {
	const text = ({ optional: _, onlyIf: __, ...type }: { readonly optional?: boolean, readonly onlyIf?: unknown }): string => JSON.stringify(Object.entries(type)
		.sort(([a], [b]) => a < b ? -1 : 1))
	return text(from) === text(to) && (!from.optional || to.optional === true)
}

/** 當成 `Map`、`Set` 的 key：bigint 換成字串。引擎只用 bigint 最低的 64 位元分堆，補了很多零的值會全部擠在一起，查一次就要從頭比到尾。32 進位不用做大數的除法。 */
function keyed(value: Value): Value {
	return typeof value === 'bigint' ? value.toString(32) : value
}

/** 識別值有沒有重複；接成一份的（`owner`）只看同一份裡面。 */
function repeats(rows: Rows, identity: number, owner?: number): boolean {
	if (rows.length > FEW)
		return new Set(rows.map(({ values }) => owner === undefined ? keyed(values[identity]!) : `${String(values[owner])} ${String(values[identity])}`)).size !== rows.length
	for (let index = 1; index < rows.length; index++) {
		const { values } = rows[index]!
		for (let other = 0; other < index; other++) {
			const known = rows[other]!.values
			if (known[identity] === values[identity] && (owner === undefined || known[owner] === values[owner]))
				return true
		}
	}
	return false
}

/** 寫一個欄位；名稱是作者寫的，`__proto__` 也只當成一般的欄位。 */
function define<T>(target: Record<string, T>, name: string, value: T): void {
	if (name === '__proto__')
		Object.defineProperty(target, name, { value, enumerable: true, configurable: true, writable: true })
	else
		target[name] = value
}

function failedItem(failed: Failed): { readonly status: 'failed', readonly diagnostic: ExpressionDiagnostic } | { readonly status: 'unknown' } {
	return failed === UNKNOWN ? { status: 'unknown' } : { status: 'failed', diagnostic: failed.diagnostic }
}

/** 在 `path` 拿沒有的值來算；同一個來源的只建一次。 */
function lacking(path: SourcePath, message?: string): (value: Absent) => Failed {
	const known = new WeakMap<Absent, Failed>()
	return (value) => {
		let failed = known.get(value)
		if (!failed) {
			failed = new Failed(absentDiagnostic(path, value.from, message))
			known.set(value, failed)
		}
		return failed
	}
}

/** {@link lacking}，沒有值的是要寫進去的那一個。 */
function unfilled(path: SourcePath, message?: string): (value: Absent) => Failed {
	const missing = lacking(path, message)
	return (value) => {
		const failed = missing(value)
		UNFILLED.add(failed)
		return failed
	}
}

function numeric(a: Code, b: Code, scale: number, combine: (state: State, a: Units, b: Units) => Units | Failed): Code {
	const [left, right] = [a.run, b.run]
	return { kind: 'number', scale, cost: 2 + a.cost + b.cost, lacks: false, run: (state) => {
		const x = left(state)
		if (typeof x === 'object')
			return x
		const y = right(state)
		return typeof y === 'object' ? y : combine(state, x as Units, y as Units)
	} }
}

/** 兩邊已經是同樣的小數位數。 */
function comparing(operator: 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte', { run: left, kind }: Code, { run: right }: Code): Run<boolean | Failed> {
	const both = (compare: (a: Given, b: Given) => boolean): Run<boolean | Failed> => (state) => {
		const a = left(state)
		if (a instanceof Failed)
			return a
		const b = right(state)
		return b instanceof Failed ? b : compare(a as Given, b as Given)
	}
	switch (operator) {
		case 'eq':
			return both((a, b) => a === b)
		case 'neq':
			return both((a, b) => a !== b)
		case 'gt':
			return kind === 'text' ? both((a, b) => before(a, b) > 0) : both((a, b) => a > b)
		case 'gte':
			return kind === 'text' ? both((a, b) => before(a, b) >= 0) : both((a, b) => a >= b)
		case 'lt':
			return kind === 'text' ? both((a, b) => before(a, b) < 0) : both((a, b) => a < b)
		case 'lte':
			return kind === 'text' ? both((a, b) => before(a, b) <= 0) : both((a, b) => a <= b)
	}
}

function unsupported(node: never): never {
	throw new Error(`Internal error: the compiled evaluator does not support ${JSON.stringify(node)}`)
}

/** 上限小於安全整數的位數時，number 的運算也可能超過：整個用原本的求值器。 */
const SMALLEST_DIGITS = String(Number.MAX_SAFE_INTEGER).length

/** 先試編譯過的，它回 undefined 或丟出 {@link FALLBACKS} 時用原本的。 */
function guarded<T>(run: (raw: unknown) => T | undefined, original: (raw: unknown, reason: FallbackReason) => T, onFallback: OnFallback | undefined): (raw: unknown) => T {
	return (raw) => {
		let reason: FallbackReason = 'inputs'
		try {
			const result = run(raw)
			if (result !== undefined)
				return result
		}
		catch (error) {
			const known = FALLBACKS.get(error)
			if (!known)
				throw error
			reason = known
		}
		onFallback?.(reason)
		return original(raw, reason)
	}
}

const UNFIT = 'An identity is repeated or a ref points to no item'
const TOO_MUCH = diagnostic('EVALUATION_LIMIT', [], 'Evaluation with unknown values exceeded its limits', 'incomplete')

type Request = Pick<ExpressionEvaluationRequest, 'formulas' | 'predicates' | 'sourceOnly'> & Pick<Options, 'remember'>
interface Failure { success: false, diagnostics: readonly ExpressionDiagnostic[] }

/** 內部用：{@link evaluateCompiled} 的編譯版本，直接給展開之後的編譯結果；`request` 的名稱都要存在。 */
export function compileEvaluation(compiled: CompiledExpression, request: Request, onFallback?: OnFallback): (inputs: unknown) => ExpressionEvaluationResult {
	const original = (inputs: unknown): ExpressionEvaluationResult => evaluateCompiled(compiled, inputs, request)
	return guarded(evaluating(compiled, request, false) as (raw: unknown) => ExpressionEvaluationResult | undefined, original, onFallback)
}
/** 內部用：{@link compileEvaluation}，輸入可以有 {@link UNKNOWN_VALUE}。 */
export function compileUncertainEvaluation(compiled: CompiledExpression, request: Request, onFallback?: OnFallback): (inputs: unknown) => ExpressionUncertainEvaluation {
	const original = (inputs: unknown): ExpressionEvaluationResult => evaluateCompiled(compiled, inputs, request)
	return guarded(evaluating(compiled, request, true), (inputs, reason) => uncertain(inputs, reason, original), onFallback)
}
function evaluating(compiled: CompiledExpression, { formulas, predicates, sourceOnly, remember }: Request, unknowns: boolean): (raw: unknown) => ExpressionUncertainEvaluation | undefined {
	return programmed(compiled, { unknowns, remember }, program => program.evaluation(formulas ?? [], predicates ?? [], sourceOnly))
}

/** 內部用：性質的編譯版本；`property` 要存在。 */
export function compileProperty(compiled: CompiledExpression, property: string, { remember }: Pick<Options, 'remember'>, onFallback?: OnFallback): (inputs: unknown) => ExpressionPropertyEvaluation {
	const original = (inputs: unknown): ExpressionPropertyEvaluation => evaluateCompiledProperty(compiled, property, inputs)
	return guarded(programmed(compiled, { remember }, program => program.property(property)) as (raw: unknown) => ExpressionPropertyEvaluation | undefined, original, onFallback)
}
/** 內部用：{@link compileProperty}，輸入可以有 {@link UNKNOWN_VALUE}。 */
export function compileUncertainProperty(compiled: CompiledExpression, property: string, { remember }: Pick<Options, 'remember'>, onFallback?: OnFallback): (inputs: unknown) => ExpressionUncertainPropertyEvaluation {
	const original = (inputs: unknown): ExpressionPropertyEvaluation => evaluateCompiledProperty(compiled, property, inputs)
	return guarded<ExpressionUncertainPropertyEvaluation>(programmed(compiled, { unknowns: true, remember }, program => program.property(property)), (inputs, reason) => uncertain(inputs, reason, original), onFallback)
}

/** 內部用：{@link Program.followUp}；`property` 要存在。 */
export function compileUncertainFollowUp(compiled: CompiledExpression, property: string, { remember }: Pick<Options, 'remember'>, onFallback?: OnFallback): (inputs: unknown) => ExpressionUncertainFollowUp {
	// 原本的求值器沒有這種問法：輸入不合法時用它寫診斷，超過上限的照實說。
	const original = (inputs: unknown): ExpressionUncertainFollowUp => {
		const result = evaluateCompiledProperty(compiled, property, inputs)
		return result.success ? { success: false, diagnostics: [TOO_MUCH] } : result
	}
	return guarded<ExpressionUncertainFollowUp>(programmed(compiled, { unknowns: true, remember }, program => program.followUp(property)), (inputs, reason) => uncertain(inputs, reason, original), onFallback)
}

function unavailable(): undefined {
	throw UNSUPPORTED
}
/** 編譯；不編譯的定義（{@link UNSUPPORTED}）每一次都用原本的求值器。 */
function programmed<T>(compiled: CompiledExpression, options: Options, build: (program: Program) => (raw: unknown) => T | undefined): (raw: unknown) => T | undefined {
	if (compiled.limits.maxDigits < SMALLEST_DIGITS)
		return unavailable
	try {
		return build(new Program(compiled, options))
	}
	catch (error) {
		if (error !== UNSUPPORTED)
			throw error
		return unavailable
	}
}

/** 原本的求值器不認得 {@link UNKNOWN_VALUE}：有寫的時候，不合法的地方拿掉它們之後再問，超過上限的照實說。 */
function uncertain<T extends { readonly success: boolean }>(inputs: unknown, reason: FallbackReason, original: (inputs: unknown) => T | Failure): T | Failure {
	const removed = new Set<string>()
	const known = withoutUnknowns(inputs, removed)
	if (removed.size === 0)
		return original(inputs)
	if (reason === 'limit' || reason === 'unsupported')
		return { success: false, diagnostics: [TOO_MUCH] }
	const result = original(known)
	const diagnostics = 'diagnostics' in result ? (result as Failure).diagnostics.filter(({ code, path }) => code !== 'INPUT_MISSING' || !removed.has(JSON.stringify(path))) : []
	return { success: false, diagnostics: diagnostics.length > 0 ? diagnostics : [diagnostic('INPUT_INVALID', [], UNFIT)] }
}
