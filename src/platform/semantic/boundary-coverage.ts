import { getExpressionComparisons } from 'bedrock/expression'

import { isRecord } from '../../domain/validation'
import { isDecimalString, latticeScale, type StoredCondition, type StoredDecisionTable } from './decision-table'
import type { ExampleRowFacts } from './examples-check'
import { definedByOf } from './defined-by'
import { closureOf, compileDefinitions, formulaValueType } from './expression-compile'
import type { ExpressionWorld } from './expression-world'
import { mayLack, recordLeaves, type StoredField, type StoredNounType, type StoredNumericType, type StoredValueType } from './noun-type'

/**
 * 邊界覆蓋（W-03g1；11 §6「邊界覆蓋」〔共識：D328〕：沒有例子的邊界只列成資訊，不屬於 §7.4 的四種；邊界的定義是實作細節，照設計第三版 §3.5，dogfood 時可以調整
 * 〔推得：D328〕）：
 *
 * - **門檻**：一條 Rule 自己的公式和 Predicate 裡的每個數值比較（`eq`、`neq`、`gt`、`gte`、`lt`、`lte`；`in` 不算，11 §6〔推得：D328〕），位置來自
 *   `bedrock/expression` 的 `getExpressionComparisons`；和它的決策表的數值欄在規則的儲存格寫的每個區間端點和單一值（不可能的組合不算：在值域之外，比照 D372）。
 * - **切換點**：s 是格點（`10^-scale`）。比較的兩邊在一列的差 d：`gte`、`lt` 是 d = −s 和 0；`gt`、`lte` 是 0 和 +s；`eq`、`neq` 是 −s、0、+s。決策表的
 *   `gt x` 是 x 和 x + s，`gte x` 是 x − s 和 x，`lt x` 是 x − s 和 x，`lte x` 是 x 和 x + s，單一值 v 是 v − s、v、v + s。同一欄切換點相同的端點只算一個門檻
 *   （例如一條規則寫 `lte 20000`、另一條寫 `gt 20000`）。
 * - **涵蓋**：每個切換點都有一列落在上面，門檻才算「兩側都有例子」。算的列是整個 Workspace 裡求值時實際算到那個比較（或 match 了那張表）的列，來自例子表的一致性
 *   檢查（`examples-check.ts` 的 {@link ExampleRowFacts}），`effect` 算 after 的值時讀到的比較也在裡面；PBT 的樣本不是例子，不算（設計第三版 §3.8）。
 * - **值域端點**另外計數：這條 Rule 自己的公式宣告的 `min`、`max`，和它的公式、Predicate 讀值的純量名詞、決策表的名詞欄宣告的 `min`、`max`（由定義算出的名詞不算，D468）；有一列的值剛好是那個端點
 *   就算涵蓋。名詞的值只看這條 Rule 的公式、Predicate（包括它們引用的定義）在那一列
 *   實際讀到的（操作後求的是操作後的值），和它 match 了的決策表的欄；短路而沒讀到的不算。讀到了但求不出值的列（例如沒有值還拿去比大小）也算，那一列另有診斷。可以不給的名詞和公式（`optional`，D498 (1)）多一個端點「沒有值」（`bound: "absent"`），任何純量型別都算
 *   〔推得：D328、D498 (1)〕。`record`（D498 (3)）的每個欄位各自算，和拆成一個一個純量名詞相同，
 *   但是讀取的紀錄只到整個名詞：讀到其中一個欄位，沒讀到的欄位也算讀到（`docs/plan/strictness.md` 第 23 列）；list 的欄位照舊不算。
 * - 證明了哪一列都落不上去的門檻和端點由 {@link withoutImpossible} 扣掉（D538）；證明在 `boundary-suggestions.ts`，這裡只算數字。
 * - 主張寫「例子 N 列；門檻 k／n 兩側都有例子；值域端點 i／j」。沒涵蓋的切換點附在結果裡；建議的例子列（D347 第 3 點）在 `boundary-suggestions.ts`。
 */

/** 一個門檻：切換點（比較是差 d 的格點倍數 −1、0、1，決策表是欄的值）。 */
export type BoundarySite =
	| Readonly<{ kind: 'comparison'; definition: string; path: string; operator: string; scale: number; steps: readonly (-1 | 0 | 1)[] }>
	| Readonly<{ kind: 'decision'; table: string; column: string; path: string; points: readonly string[] }>

/** 一個值域端點：名詞或公式宣告的 `min`、`max`，或可以不給的（`optional`）沒有值（`absent`，`value` 是 {@link ABSENT_END}）。`follow` 是 `record` 裡面的欄位（欄位 ID，D498 (3)）。 */
export type DomainEnd = Readonly<{ kind: 'noun' | 'formula'; target: string; follow?: readonly string[]; bound: 'min' | 'max' | 'absent'; value: string; path: string }>

/** 端點在訊息裡的名稱：名詞或公式的 `key`，`record` 裡面的欄位寫完整的路徑（`response.status`）。 */
export function domainEndName(world: ExpressionWorld, end: DomainEnd): string {
	return [world.keyOf(end.target) ?? end.target, ...(end.follow ?? []).map(field => world.fieldOf(field)?.key ?? field)].join('.')
}

/** 「沒有值」這個端點的 `value`（不會和十進位字串相同）。 */
export const ABSENT_END = 'no value'

/** 沒涵蓋的門檻：`missing` 是缺的切換點（比較寫成 `d = <差>`，決策表是欄的值）；比較另外有 `steps`，是缺的切換點各自的格點倍數，順序和 `missing` 相同。 */
export type UncoveredBoundary =
	| Readonly<{ kind: 'threshold'; site: BoundarySite; missing: readonly string[]; steps?: readonly (-1 | 0 | 1)[] }>
	| Readonly<{ kind: 'domainEnd'; end: DomainEnd }>

export type RuleBoundaryCoverage = Readonly<{
	/** 求值時算到這條 Rule 的例子列數。 */
	rows: number
	thresholds: Readonly<{ covered: number; total: number }>
	domainEnds: Readonly<{ covered: number; total: number }>
	uncovered: readonly UncoveredBoundary[]
	/** 證明了沒有任何例子列落得上去、已經從 `total` 和 `uncovered` 扣掉的（D538）；沒有扣掉時沒有這個欄位。 */
	leftOut?: Readonly<{ thresholds: number; domainEnds: number }>
	claim: string
}>

const STEPS: Readonly<Record<string, readonly (-1 | 0 | 1)[]>> = Object.freeze({ gte: [-1, 0], lt: [-1, 0], gt: [0, 1], lte: [0, 1], eq: [-1, 0, 1], neq: [-1, 0, 1] })

// ---- 十進位 ----

type Fixed = Readonly<{ digits: bigint; scale: number }>

function parse(value: string): Fixed {
	const negative = value.startsWith('-')
	const [whole, fraction = ''] = (negative ? value.slice(1) : value).split('.')
	const digits = BigInt(`${whole}${fraction}`)
	return { digits: negative ? -digits : digits, scale: fraction.length }
}

function rescale(value: Fixed, scale: number): bigint {
	return value.digits * 10n ** BigInt(scale - value.scale)
}

/** 正規的十進位字串（去掉結尾的零）。 */
function format(digits: bigint, scale: number): string {
	const negative = digits < 0n
	const text = (negative ? -digits : digits).toString().padStart(scale + 1, '0')
	const whole = text.slice(0, text.length - scale)
	const fraction = text.slice(text.length - scale).replace(/0+$/u, '')
	const out = fraction === '' ? whole : `${whole}.${fraction}`
	return negative && out !== '0' ? `-${out}` : out
}

/** `value + step × 10^-scale`。 */
export function shift(value: string, step: -1 | 0 | 1, scale: number): string {
	const parsed = parse(value)
	const at = Math.max(parsed.scale, scale)
	return format(rescale(parsed, at) + BigInt(step) * 10n ** BigInt(at - scale), at)
}

/** `left − right`，正規的十進位字串。 */
function difference(left: string, right: string): string {
	const a = parse(left)
	const b = parse(right)
	const at = Math.max(a.scale, b.scale)
	return format(rescale(a, at) - rescale(b, at), at)
}

export const canonical = (value: string) => format(parse(value).digits, parse(value).scale)

// ---- 門檻和值域端點 ----

export type RuleBoundaries = Readonly<{ sites: readonly BoundarySite[]; ends: readonly DomainEnd[] }>

const ruleSites = new WeakMap<ExpressionWorld, Map<string, RuleBoundaries>>()

/** 一條 Rule 的門檻和值域端點（見檔頭）。依 Workspace 快取；公式編譯不出來時沒有比較的門檻（validate 另有診斷）。 */
export function ruleBoundaries(world: ExpressionWorld, ruleId: string): RuleBoundaries {
	let cache = ruleSites.get(world)
	if (!cache) ruleSites.set(world, cache = new Map())
	const hit = cache.get(ruleId)
	if (hit) return hit
	const sites: BoundarySite[] = []
	const ends: DomainEnd[] = []
	const own = world.definitionsOf(ruleId)
	const nouns = new Set<string>()
	if (own.length > 0) {
		const closure = closureOf(world, own.map(definition => definition.id))
		for (const noun of closure.nouns) if (!closure.typeOnly.has(noun)) nouns.add(noun)
		if (closure.problems.length === 0) {
			const compiled = compileDefinitions(world, closure)
			const comparisons = compiled.result.valid ? getExpressionComparisons(compiled.result.data) ?? [] : []
			for (const site of comparisons) {
				if (site.operand !== 'number') continue
				const place = compiled.locate(site.path)
				if (!place?.definition || place.id !== ruleId) continue
				sites.push({ kind: 'comparison', definition: place.definition, path: place.pointer, operator: site.operator, scale: site.scale ?? 0, steps: STEPS[site.operator] ?? [0] })
			}
		}
		for (const definition of own) {
			if (definition.kind !== 'formula' || !definition.element.formula) continue
			const type = formulaValueType(world, definition.element.formula)
			ends.push(...typeEnds('formula', definition.id, type, definition.element.formula.type, `${definition.element.path}/type`))
		}
	}
	const table = world.decisionTableOf(ruleId)
	if (table) {
		const stored = table.table as unknown as StoredDecisionTable
		const types = new Map<string, StoredNumericType>()
		for (const column of Array.isArray(stored.inputs) ? stored.inputs : []) {
			if (!isRecord(column) || !isRecord(column.source)) continue
			const source = column.source as Readonly<Record<string, unknown>>
			let type: StoredValueType | undefined
			if (typeof source.noun === 'string') {
				const noun = world.noun(source.noun)?.type
				type = noun && noun.type !== 'list' ? noun : undefined
				if (type) nouns.add(source.noun)
			}
			else if (typeof source.formula === 'string') {
				const formula = world.definition(source.formula)?.element.formula
				const given = formula && formulaValueType(world, formula)
				type = given && given.type !== 'list' ? given : undefined
			}
			if (type && (type.type === 'integer' || type.type === 'decimal' || type.type === 'money')) types.set(String(column.id), type)
		}
		const seen = new Set<string>()
		for (const [ruleIndex, rule] of (Array.isArray(stored.rules) ? stored.rules : []).entries()) {
			if (!isRecord(rule) || !isRecord(rule.when)) continue
			for (const [column, cell] of Object.entries(rule.when)) {
				const type = types.get(column)
				if (!type) continue
				const scale = latticeScale(type)
				for (const points of cellPoints(cell as StoredCondition | readonly StoredCondition[], scale)) {
					const key = `${column}\0${points.join(',')}`
					if (seen.has(key)) continue
					seen.add(key)
					sites.push({ kind: 'decision', table: table.id, column, path: `/decisionTable/rules/${ruleIndex}/when/${column}`, points })
				}
			}
		}
	}
	// 由定義算出的名詞（有 `definedBy`，D468）不是例子表的輸入，例子列給不了它的值，所以不算值域端點（否則是永遠補不上的缺口）；只當型別讀的名詞（`{ noun }` 型別）也不算。
	for (const noun of [...nouns].sort()) {
		if (definedByOf(world.noun(noun)?.data)) continue
		const type = world.noun(noun)?.type
		if (type && type.type !== 'list') ends.push(...typeEnds('noun', noun, type, world.noun(noun)?.data.type, '/type'))
	}
	const found: RuleBoundaries = { sites, ends }
	cache.set(ruleId, found)
	return found
}

/** 一個型別宣告的端點：自己的，和 `record` 裡面每個欄位的。`stored` 是存放的型別（沿用名詞的欄位還是 `{ noun }`），`path` 是它的位置；設定寫在沿用的名詞裡時，位置是這裡的型別。 */
function typeEnds(kind: DomainEnd['kind'], target: string, type: StoredNounType | undefined, stored: unknown, path: string): readonly DomainEnd[] {
	const own = (at: StoredNounType | undefined, follow: readonly StoredField[]): readonly DomainEnd[] => {
		const where = place(follow)
		const setting = (name: string) => isRecord(where.stored) && Object.hasOwn(where.stored, name) ? `${where.path}/${name}` : where.path
		const base = { kind, target, ...(follow.length === 0 ? {} : { follow: follow.map(field => field.id) }) }
		const found: DomainEnd[] = []
		for (const bound of ['min', 'max'] as const) {
			const value = numericBound(at, bound)
			if (value !== undefined) found.push({ ...base, bound, value, path: setting(bound) })
		}
		if (mayLack(at)) found.push({ ...base, bound: 'absent', value: ABSENT_END, path: setting(at!.optional ? 'optional' : 'onlyIf') })
		return found
	}
	const place = (follow: readonly StoredField[]): Readonly<{ path: string; stored: unknown }> => {
		let at = path
		let current = stored
		for (const field of follow) {
			const fields = isRecord(current) && Array.isArray(current.fields) ? current.fields : []
			const index = fields.findIndex(item => isRecord(item) && item.id === field.id)
			if (index < 0) return { path: at, stored: current }
			at = `${at}/fields/${index}/type`
			current = (fields[index] as Readonly<{ type?: unknown }>).type
		}
		return { path: at, stored: current }
	}
	return [...own(type, []), ...recordLeaves(type).flatMap(leaf => own(leaf.type, leaf.follow))]
}

function numericBound(type: StoredNounType | undefined, bound: 'min' | 'max'): string | undefined {
	if (!type || (type.type !== 'integer' && type.type !== 'decimal' && type.type !== 'money')) return undefined
	const value = type[bound]
	return isDecimalString(value) ? canonical(value) : undefined
}

/** 一格的切換點（每個端點、單一值各一組）。 */
function cellPoints(cell: StoredCondition | readonly StoredCondition[], scale: number): readonly (readonly string[])[] {
	const conditions = Array.isArray(cell) ? cell as readonly StoredCondition[] : [cell as StoredCondition]
	const found: string[][] = []
	for (const condition of conditions) {
		if (isDecimalString(condition)) found.push([shift(condition, -1, scale), canonical(condition), shift(condition, 1, scale)])
		else if (isRecord(condition)) {
			const interval = condition as Readonly<Record<string, unknown>>
			if (isDecimalString(interval.gt)) found.push([canonical(interval.gt), shift(interval.gt, 1, scale)])
			if (isDecimalString(interval.gte)) found.push([shift(interval.gte, -1, scale), canonical(interval.gte)])
			if (isDecimalString(interval.lt)) found.push([shift(interval.lt, -1, scale), canonical(interval.lt)])
			if (isDecimalString(interval.lte)) found.push([canonical(interval.lte), shift(interval.lte, 1, scale)])
		}
	}
	return found
}

// ---- 涵蓋 ----

/** 一個端點看的值的 key：名詞或公式的 ID，`record` 裡面的欄位接著路徑。 */
const endKey = (target: string, follow: readonly string[] = []) => [target, ...follow].join('/')

/** 一個值（照 JSON Schema 的寫法）給每個端點看的值；`record` 的欄位沒有值、而外面那一筆有值時才算「沒有值」。 */
function endValues(target: string, type: StoredNounType | undefined, value: unknown): readonly (readonly [string, string])[] {
	const seen = (raw: unknown): string | undefined => raw === null ? ABSENT_END : isDecimalString(raw) ? canonical(raw) : undefined
	const found: (readonly [string, string])[] = []
	const own = seen(value)
	if (own !== undefined) found.push([target, own])
	if (isRecord(value)) {
		for (const { follow } of recordLeaves(type)) {
			const holder = follow.slice(0, -1).reduce<unknown>((at, field) => isRecord(at) ? at[field.key] : undefined, value)
			const end = isRecord(holder) ? seen(holder[follow.at(-1)!.key] ?? null) : undefined
			if (end !== undefined) found.push([endKey(target, follow.map(field => field.id)), end])
		}
	}
	return found
}

/** 整個 Workspace 的例子列算到的值（{@link collectBoundaryFacts}），依 Rule 查。 */
export type BoundaryFacts = Readonly<{
	rowsOf: (ruleId: string) => number
	/** 比較的位置（`<定義 ID>\0<pointer>`）→ 算到的差（正規的十進位字串）。 */
	differences: ReadonlyMap<string, ReadonlySet<string>>
	/** 決策表的欄（`<表 ID>\0<欄 ID>`）→ 算到的值。 */
	columnValues: ReadonlyMap<string, ReadonlySet<string>>
	formulaValues: ReadonlyMap<string, ReadonlySet<string>>
	/** `<Rule ID>\0<名詞 ID>` → 算到這條 Rule 的列給那個名詞的值。 */
	nounValues: ReadonlyMap<string, ReadonlySet<string>>
}>

/** 把每一列算到的東西依 Rule、位置整理一次（工作量和列算到的東西的總數成正比）。 */
export function collectBoundaryFacts(world: ExpressionWorld, facts: readonly ExampleRowFacts[]): BoundaryFacts {
	const rows = new Map<string, number>()
	const differences = new Map<string, Set<string>>()
	const columnValues = new Map<string, Set<string>>()
	const formulaValues = new Map<string, Set<string>>()
	const nounValues = new Map<string, Set<string>>()
	const add = (map: Map<string, Set<string>>, key: string, value: string) => {
		const set = map.get(key)
		if (set) set.add(value)
		else map.set(key, new Set([value]))
	}
	for (const row of facts) {
		/** 算到的 Rule → 在這一列讀到的名詞和讀到時的值。 */
		const reached = new Map<string, (readonly [noun: string, value: unknown])[]>()
		const reach = (rule: string, read: readonly (readonly [noun: string, value: unknown])[]) => {
			const known = reached.get(rule)
			if (known) known.push(...read)
			else reached.set(rule, [...read])
		}
		// 讀到定義就算到那條 Rule，不看有沒有算到比較：`isPresent(x)` 是 false 而短路的列，正是 x 沒有值的例子。
		for (const [definition, nouns] of row.definitions) {
			const rule = world.definition(definition)?.rule
			if (rule) reach(rule, [...nouns].flatMap(([noun, values]) => values.map(value => [noun, value] as const)))
		}
		for (const record of row.comparisons) {
			if (isDecimalString(record.left) && isDecimalString(record.right)) add(differences, `${record.definition}\0${record.path}`, difference(record.left, record.right))
		}
		for (const [id, value] of row.formulas) {
			const formula = world.definition(id)?.element.formula
			for (const [key, end] of endValues(id, formula && formulaValueType(world, formula), value)) add(formulaValues, key, end)
		}
		for (const [table, values] of row.tables) {
			const found = world.decisionTable(table)
			if (found) reach(found.rule, columnNouns(found.table).flatMap(noun => row.nouns.has(noun) ? [[noun, row.nouns.get(noun)] as const] : []))
			for (const [column, value] of values) if (isDecimalString(value)) add(columnValues, `${table}\0${column}`, canonical(value))
		}
		for (const [rule, read] of reached) {
			rows.set(rule, (rows.get(rule) ?? 0) + 1)
			for (const [noun, value] of read) {
				for (const [key, end] of endValues(noun, world.noun(noun)?.type, value)) add(nounValues, `${rule}\0${key}`, end)
			}
		}
	}
	return { rowsOf: rule => rows.get(rule) ?? 0, differences, columnValues, formulaValues, nounValues }
}

/** 決策表的欄直接讀的名詞。 */
function columnNouns(table: Readonly<Record<string, unknown>>): readonly string[] {
	return (Array.isArray(table.inputs) ? table.inputs : []).flatMap(column => isRecord(column) && isRecord(column.source) && typeof column.source.noun === 'string' ? [column.source.noun] : [])
}

/** 一條 Rule 的邊界覆蓋（沒有門檻也沒有值域端點時是 undefined）。 */
export function ruleBoundaryCoverage(world: ExpressionWorld, ruleId: string, facts: BoundaryFacts): RuleBoundaryCoverage | undefined {
	const { sites, ends } = ruleBoundaries(world, ruleId)
	if (sites.length === 0 && ends.length === 0) return undefined
	const uncovered: UncoveredBoundary[] = []
	let thresholds = 0
	for (const site of sites) {
		const steps = site.kind === 'comparison' ? site.steps.filter(step => !(facts.differences.get(`${site.definition}\0${site.path}`)?.has(shift('0', step, site.scale)) ?? false)) : undefined
		const missing = site.kind === 'comparison'
			? steps!.map(step => `d = ${shift('0', step, site.scale)}`)
			: site.points.filter(point => !(facts.columnValues.get(`${site.table}\0${site.column}`)?.has(point) ?? false))
		if (missing.length === 0) thresholds++
		else uncovered.push({ kind: 'threshold', site, missing, ...(steps ? { steps } : {}) })
	}
	let covered = 0
	for (const end of ends) {
		const values = end.kind === 'formula' ? facts.formulaValues.get(endKey(end.target, end.follow)) : facts.nounValues.get(`${ruleId}\0${endKey(end.target, end.follow)}`)
		if (values?.has(end.value) === true) covered++
		else uncovered.push({ kind: 'domainEnd', end })
	}
	return withClaim({ rows: facts.rowsOf(ruleId), thresholds: { covered: thresholds, total: sites.length }, domainEnds: { covered, total: ends.length }, uncovered })
}

function withClaim(found: Omit<RuleBoundaryCoverage, 'claim'>): RuleBoundaryCoverage {
	const { rows, thresholds, domainEnds, leftOut } = found
	const left = leftOut ? ` Left out of the totals, because it is proved that no row can cover them: ${leftOut.thresholds} threshold(s), ${leftOut.domainEnds} domain end(s) (D538).` : ''
	return { ...found, claim: `Examples: ${rows} row(s) reach this Rule; thresholds with examples on both sides: ${thresholds.covered}/${thresholds.total}; domain ends with an example: ${domainEnds.covered}/${domainEnds.total} (11 §6, D328).${left}` }
}

/** 扣掉 `impossible`（`uncovered` 裡的，缺的點全部證明了哪一列都落不上去，D538）之後的邊界覆蓋。 */
export function withoutImpossible(found: RuleBoundaryCoverage, impossible: ReadonlySet<UncoveredBoundary>): RuleBoundaryCoverage {
	if (impossible.size === 0) return found
	const thresholds = [...impossible].filter(item => item.kind === 'threshold').length
	const domainEnds = impossible.size - thresholds
	return withClaim({
		rows: found.rows,
		thresholds: { covered: found.thresholds.covered, total: found.thresholds.total - thresholds },
		domainEnds: { covered: found.domainEnds.covered, total: found.domainEnds.total - domainEnds },
		uncovered: found.uncovered.filter(item => !impossible.has(item)),
		leftOut: { thresholds, domainEnds },
	})
}
