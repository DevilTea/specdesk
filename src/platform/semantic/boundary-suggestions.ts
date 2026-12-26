import { DEFAULT_EXPRESSION_SAMPLING, findExpressionBoundaryInputs, getExpressionComparisons, type ValidatedExpressionDefinition } from 'bedrock/expression'

import { isRecord } from '../../domain/validation'
import { ABSENT_END, domainEndName, type UncoveredBoundary } from './boundary-coverage'
import type { StoredDecisionTable } from './decision-table'
import { runClaim } from './claim-runner'
import { checkClaimResult } from './expression-check'
import { closureOf, compileDefinitions, formulaValueType } from './expression-compile'
import { storedPredicateReferences } from './expression-format'
import { inputsBack, type SuggestedExampleRow } from './expression-sampling'
import type { ExpressionWorld } from './expression-world'
import { lifecycleCompiledName } from './lifecycle-elements'
import { fieldValueType, mayLack, valuePath, type StoredNounType, type StoredNumericType } from './noun-type'

/**
 * 沒涵蓋的邊界的建議的例子列（W-03g2；11 §6、§7.4〔推得：D347 第 3 點〕、設計第三版 §3.5「缺的切換點附建議的例子列」、§3.7）：每個缺的切換點、值域端點各找
 * 一組落在上面的輸入，輸入填好、預期留空、不儲存。找輸入是通用能力，交給 `bedrock/expression`；這裡只做邊界和定義的對應、輸入換回名詞 ID。
 *
 * - **比較的門檻**：比較所在的公式或 Predicate 連同它自己的閉包編譯一次，問 `findExpressionBoundaryInputs`（先抽樣、再交給證明層、求值確認後縮小）。只編譯
 *   那個定義的閉包，結果才只看閉包，不看同一條 Rule 裡不相干的定義（和 `expression-sampling.ts` 的做法相同；編譯用 ID 衍生的名稱，改 `key` 不改變結果，D337）。
 * - **決策表的切換點**和**值域端點**：組一個「那一欄（或那個名詞、公式）等於那個值」的 Predicate，問 `checkExpression` 它是不是永遠不成立：反例就是落在上面的
 *   輸入。列要算到這條 Rule 才算涵蓋（`boundary-coverage.ts`），所以條件另外帶上要一起求得出值的東西：決策表是其他的名詞、公式、Predicate 欄；名詞的值域端點是
 *   列算到這條 Rule 的每一種方式（`waysToReach`），一種一種試。Lifecycle 的狀態欄不是名詞，建議的列不填。
 * - **走不到**：證明沒有任何輸入落得上去的切換點或端點列在 `unreachable`，不給建議。這個證明的前提是要一起算的東西都求得出值，例子列卻不一定：定義後來求不出值，之前算過的
 *   比較照樣算數。所以另外證明了「哪一列都落不上去」才標 `noRow`，覆蓋只扣掉這一種（D538，`coverage.ts`）：比較的門檻是它所在的定義在每一組合法的輸入上都求得出值；
 *   決策表的欄是不看其他欄也證得出來；公式的端點本來就只算求得出的值。名詞的端點不標：端點本身一定是合法的值，走不到只是讀它的東西求不出值。
 * - 找不到、也證明不了沒有的，不給建議也不列走不到。編譯不過（validate 另有診斷）時整個邊界沒有建議。
 * - 結果依 Workspace 快取。`cost` 是用掉的抽樣預算（一個樣本算 1、一次證明算 1），呼叫端照它扣（覆蓋，`coverage.ts`）。
 */
export type BoundarySuggestions = Readonly<{
	suggestions: readonly SuggestedExampleRow[]
	/** 證明落不上去的切換點（寫法和 {@link UncoveredBoundary} 的 `missing` 相同）；值域端點是端點的值。 */
	unreachable: readonly string[]
	/** `unreachable` 列的，證明沒有任何例子列落得上去；沒有這個標記時，只證明了求得出值的輸入落不上去。 */
	noRow?: true
	cost: number
}>

/** 組出來的條件在編譯後的定義裡的名稱。ID 衍生的名稱是 `x` 加 32 個十六進位字元，不會撞名。 */
const TARGET_NAME = 'boundaryTarget'

const NONE: BoundarySuggestions = Object.freeze({ suggestions: [], unreachable: [], cost: 0 })

const cache = new WeakMap<ExpressionWorld, Map<string, BoundarySuggestions>>()

type OwnerCompile = Readonly<{ handle: ValidatedExpressionDefinition; paths: ReadonlyMap<string, readonly (string | number)[]> }>
const owners = new WeakMap<ExpressionWorld, Map<string, OwnerCompile | null>>()

/** 一個公式或 Predicate 連同閉包編譯出來的定義，和它自己的每個比較在裡面的位置（key 是存放格式的 pointer）。編譯不過是 undefined。 */
function compiledOwner(world: ExpressionWorld, definition: string): OwnerCompile | undefined {
	let known = owners.get(world)
	if (!known) owners.set(world, known = new Map())
	if (known.has(definition)) return known.get(definition) ?? undefined
	let found: OwnerCompile | null = null
	const closure = closureOf(world, [definition])
	if (closure.problems.length === 0) {
		const compiled = compileDefinitions(world, closure)
		if (compiled.result.valid) {
			const paths = new Map<string, readonly (string | number)[]>()
			for (const site of getExpressionComparisons(compiled.result.data) ?? []) {
				const place = compiled.locate(site.path)
				if (place?.definition === definition) paths.set(place.pointer, site.path)
			}
			found = { handle: compiled.result.data, paths }
		}
	}
	known.set(definition, found)
	return found ?? undefined
}

type Source = Readonly<{ noun: string; follow?: readonly string[] }> | Readonly<{ formula: string; follow?: readonly string[] }> | Readonly<{ predicate: string }>

/** 「這個東西求得出值」的條件：名詞和公式是它等於自己，Predicate 是它成立或不成立；可以不給的沒有值也算求得出（D498 (1)）。 */
function evaluates(world: ExpressionWorld, source: Source): unknown {
	const either = (question: unknown) => ({ op: 'any', args: [question, { op: 'not', args: [question] }] })
	if ('predicate' in source) return either(source)
	if (mayLack(valueTypeOf(world, source))) return either({ op: 'isPresent', args: [source] })
	return { op: 'eq', args: [source, source] }
}

function numeric(type: StoredNounType | undefined): StoredNumericType | undefined {
	return type && (type.type === 'integer' || type.type === 'decimal' || type.type === 'money') ? type : undefined
}

/** 一個名詞或公式等於某個值、`along` 也都求得出值的輸入：找到的、證明沒有的，或都不是。 */
function valueInputs(world: ExpressionWorld, ruleId: string, source: Exclude<Source, { predicate: string }>, type: StoredNumericType | undefined, value: string, along: readonly Source[]): Readonly<{ inputs?: SuggestedExampleRow['values']; unreachable: boolean; cost: number }> {
	if (value === ABSENT_END) return conditionInputs(world, ruleId, { op: 'all', args: [{ op: 'not', args: [{ op: 'isPresent', args: [source] }] }, ...along.map(other => evaluates(world, other))] })
	if (!type) return { unreachable: false, cost: 0 }
	const literal = { literal: { type: type.type, value, ...(type.type === 'money' ? { currency: type.currency } : {}), ...(type.unit === undefined ? {} : { unit: type.unit }) } }
	const hit = { op: 'eq', args: [source, literal] }
	return conditionInputs(world, ruleId, along.length === 0 ? hit : { op: 'all', args: [hit, ...along.map(other => evaluates(world, other))] })
}

/**
 * 讓一個條件（存放格式的 Predicate 運算式，引用寫 ID）成立的輸入：找到的、證明沒有的，或都不是（編譯不過也是都不是）。`cost` 是用掉的抽樣預算。規格 mutation 的
 * 決策表見證也用它換成名詞的值（`spec-mutation.ts`）。
 */
export function conditionInputs(world: ExpressionWorld, ruleId: string, target: unknown): Readonly<{ inputs?: SuggestedExampleRow['values']; unreachable: boolean; cost: number }> {
	const closure = closureOf(world, [], storedPredicateReferences(target, '', ruleId))
	if (closure.problems.length > 0) return { unreachable: false, cost: 0 }
	const compiled = compileDefinitions(world, closure, undefined, { predicates: { [TARGET_NAME]: target } })
	if (!compiled.result.valid) return { unreachable: false, cost: 0 }
	// 「永遠不成立」的反例就是讓它成立的輸入。
	const result = checkClaimResult(compiled.result.data, { kind: 'never', predicate: TARGET_NAME }, {})
	const cost = 1 + ('counts' in result && result.counts ? result.counts.samples : 0)
	if (result.status === 'counterexample') return { inputs: inputsBack(world, result.inputs), unreachable: false, cost }
	return { unreachable: result.status === 'proved', cost }
}

/** 決策表裡能當條件的欄的來源（名詞、公式、Predicate；Lifecycle 的狀態欄不算）。 */
function tableSources(world: ExpressionWorld, ruleId: string): ReadonlyMap<string, Source> {
	const sources = new Map<string, Source>()
	const stored = world.decisionTableOf(ruleId)?.table as unknown as StoredDecisionTable | undefined
	for (const column of Array.isArray(stored?.inputs) ? stored.inputs : []) {
		if (!isRecord(column) || !isRecord(column.source)) continue
		const source = column.source as Readonly<Record<string, unknown>>
		if (typeof source.noun === 'string') sources.set(String(column.id), { noun: source.noun })
		else if (typeof source.formula === 'string') sources.set(String(column.id), { formula: source.formula })
		else if (typeof source.predicate === 'string') sources.set(String(column.id), { predicate: source.predicate })
	}
	return sources
}

/** 名詞（不是 list）、公式，或它們的 `record` 裡面一個欄位（可以是裡面的清單，D508）的型別。 */
function valueTypeOf(world: ExpressionWorld, source: Source): StoredNounType | undefined {
	const formula = 'formula' in source ? world.definition(source.formula)?.element.formula : undefined
	const type = 'noun' in source ? world.noun(source.noun)?.type : formula && formulaValueType(world, formula)
	if ('predicate' in source || !type || type.type === 'list') return undefined
	return source.follow ? fieldValueType(valuePath({ type }, source.follow, id => world.noun(id)?.type).at(-1)?.field?.type, world.lists) : type
}

function typeOf(world: ExpressionWorld, source: Source): StoredNumericType | undefined {
	return numeric(valueTypeOf(world, source))
}

function keyOf(missing: UncoveredBoundary): string {
	if (missing.kind === 'domainEnd') return `end\0${missing.end.kind}\0${[missing.end.target, ...(missing.end.follow ?? [])].join('/')}\0${missing.end.bound}`
	const site = missing.site
	return site.kind === 'comparison' ? `comparison\0${site.definition}\0${site.path}\0${missing.missing.join(',')}` : `decision\0${site.table}\0${site.column}\0${missing.missing.join(',')}`
}

/** 一條 Rule 的一個沒涵蓋的邊界的建議的例子列（見檔頭）。 */
export function boundarySuggestions(world: ExpressionWorld, ruleId: string, missing: UncoveredBoundary): BoundarySuggestions {
	let known = cache.get(world)
	if (!known) cache.set(world, known = new Map())
	const key = `${ruleId}\0${keyOf(missing)}`
	const hit = known.get(key)
	if (hit) return hit
	const found = suggest(world, ruleId, missing)
	known.set(key, found)
	return found
}

/** {@link boundarySuggestions} 的結果，在執行主張的地方算（`claim-runner.ts`，D499）；算不出來時丟出 `ClaimRunError`。 */
export async function checkBoundarySuggestions(world: ExpressionWorld, ruleId: string, missing: UncoveredBoundary): Promise<BoundarySuggestions> {
	const key = `${ruleId}\0${keyOf(missing)}`
	const hit = cache.get(world)?.get(key)
	if (hit) return hit
	const found = await runClaim<BoundarySuggestions>(world, { kind: 'boundary', rule: ruleId, missing })
	let known = cache.get(world)
	if (!known) cache.set(world, known = new Map())
	known.set(key, found)
	return found
}

function suggest(world: ExpressionWorld, ruleId: string, missing: UncoveredBoundary): BoundarySuggestions {
	const suggestions: SuggestedExampleRow[] = []
	const unreachable: string[] = []
	let cost = 0
	if (missing.kind === 'threshold' && missing.site.kind === 'comparison') {
		const site = missing.site
		const owner = compiledOwner(world, site.definition)
		const path = owner?.paths.get(site.path)
		const steps = missing.steps ?? []
		if (!owner || !path || steps.length === 0) return NONE
		const result = findExpressionBoundaryInputs(owner.handle, steps.map(step => ({ path, step })))
		if (!result.success) return NONE
		cost = DEFAULT_EXPRESSION_SAMPLING.samples + steps.length
		const name = world.keyOf(site.definition) ?? site.definition
		for (const [index, point] of result.points.entries()) {
			const label = missing.missing[index]!
			if (point.status === 'found') suggestions.push({ values: inputsBack(world, point.inputs), reason: 'boundary', note: `On ${label} for the ${site.operator} comparison in ${name}; fill in the expected values from the requirement.` })
			else if (point.status === 'unreachable') unreachable.push(label)
		}
		if (unreachable.length === 0) return { suggestions, unreachable, cost }
		const compiledName = lifecycleCompiledName(site.definition)
		const defined = checkClaimResult(owner.handle, world.definition(site.definition)?.kind === 'formula' ? { kind: 'defined', formula: compiledName } : { kind: 'defined', predicate: compiledName })
		cost += 1 + ('counts' in defined && defined.counts ? defined.counts.samples : 0)
		return { suggestions, unreachable, ...(defined.status === 'proved' ? { noRow: true as const } : {}), cost }
	}
	if (missing.kind === 'threshold' && missing.site.kind === 'decision') {
		const site = missing.site
		const sources = tableSources(world, ruleId)
		const source = sources.get(site.column)
		const type = source ? typeOf(world, source) : undefined
		if (!source || 'predicate' in source || !type) return NONE
		const along = [...sources].filter(([column]) => column !== site.column).map(([, other]) => other)
		let noRow = true
		for (const point of missing.missing) {
			const result = valueInputs(world, ruleId, source, type, point, along)
			cost += result.cost
			if (result.unreachable && along.length > 0 && noRow) {
				const alone = valueInputs(world, ruleId, source, type, point, [])
				cost += alone.cost
				noRow = alone.unreachable
			}
			if (result.inputs) suggestions.push({ values: result.inputs, reason: 'boundary', note: `The decision table column at ${site.path} is ${point}; fill in the expected values from the requirement.` })
			else if (result.unreachable) unreachable.push(point)
		}
		return { suggestions, unreachable, ...(unreachable.length > 0 && noRow ? { noRow: true as const } : {}), cost }
	}
	if (missing.kind !== 'domainEnd') return NONE
	const end = missing.end
	let unreached = true
	const follow = end.follow ? { follow: end.follow } : {}
	const source: Source = end.kind === 'noun' ? { noun: end.target, ...follow } : { formula: end.target, ...follow }
	const type = typeOf(world, source)
	if (!type && end.bound !== 'absent') return NONE
	// 名詞的值只看算到這條 Rule 的列，而列算到這條 Rule 的方式不只一種：一種一種試，找到一組輸入就是建議；每一種都證明落不上去，才是走不到。
	for (const way of end.kind === 'noun' ? waysToReach(world, ruleId, end.target) : [{ along: [], suggest: true, closes: true }]) {
		// 不拿來建議的方式只用來確認「走不到」；前面已經有證不出來的，就不必再看。
		if (!way.suggest && !unreached) break
		const result = valueInputs(world, ruleId, source, type, end.value, way.along)
		cost += result.cost
		if (result.inputs) {
			if (way.suggest) suggestions.push({ values: result.inputs, reason: 'boundary', note: `The ${end.kind} ${domainEndName(world, end)} ${end.bound === 'absent' ? 'has no value' : `is at its declared ${end.bound} ${end.value}`}; fill in the expected values from the requirement.` })
			unreached = false
			break
		}
		// 證明了這一種方式算不出來，還要它「算不出來就算不到」才排除得掉。
		if (!result.unreachable || !way.closes) unreached = false
	}
	if (unreached) unreachable.push(end.value)
	return { suggestions, unreachable, ...(unreached && end.kind === 'formula' ? { noRow: true as const } : {}), cost }
}

/**
 * 一列帶著某個名詞的值算到一條 Rule 的每一種方式（`boundary-coverage.ts` 的「算到」：算了這條 Rule 的某個公式或 Predicate，或 match 了它的決策表），各是一組要一起
 * 求得出值的東西。順序是找建議的順序：先是讀那個名詞的定義（照 Rule 裡的順序），再是決策表的其他欄。不讀那個名詞的定義排在最後、不拿來建議（那樣的列只是順便帶著
 * 那個值），但它算得出來時，端點就不是「證明了走不到」。
 *
 * `closes` 是「證明了這一組求不出值，就排除得掉這一種方式」。讀那個名詞的定義不行：例子列求過它就算到這條 Rule，不看它有沒有值（`examples-check.ts` 的 `noteRead`），所以這種
 * 定義求不出值時只是沒有建議，不能拿來說走不到。決策表要每一欄都求得出值才算 match 到，排除得掉；不讀那個名詞的定義求不出值時也排除得掉。
 */
type Way = Readonly<{ along: readonly Source[]; suggest: boolean; closes: boolean }>

function waysToReach(world: ExpressionWorld, ruleId: string, noun: string): readonly Way[] {
	const definitions = world.definitionsOf(ruleId)
	const reads = new Set(definitions.filter(definition => closureOf(world, [definition.id]).nouns.has(noun)).map(definition => definition.id))
	const one = (definition: (typeof definitions)[number], suggest: boolean): Way => ({ along: [definition.kind === 'formula' ? { formula: definition.id } : { predicate: definition.id }], suggest, closes: !suggest })
	const ways: Way[] = definitions.filter(definition => reads.has(definition.id)).map(definition => one(definition, true))
	if (world.decisionTableOf(ruleId)) ways.push({ along: [...tableSources(world, ruleId).values()].filter(other => !('noun' in other && other.noun === noun)), suggest: true, closes: true })
	for (const definition of definitions) if (!reads.has(definition.id)) ways.push(one(definition, false))
	return ways.length > 0 ? ways : [{ along: [], suggest: true, closes: true }]
}
