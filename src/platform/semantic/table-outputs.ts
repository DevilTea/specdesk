import type { ExpressionInputs, ExpressionInputValue, ExpressionNoun } from 'bedrock/expression'
import { evaluateExpression, evaluateExpressionProperty } from 'bedrock/expression'

import { isRecord } from '../../domain/validation'
import type { LifecycleDomainResolver } from './decision-table-check'
import { checkClaimResult } from './expression-check'
import { closureOf, compileDefinitions, declaredInputs, inputsBack, secondOutput, show, type Closure, type CompiledExpressions, type ComputedOutputs } from './expression-compile'
import { walkPredicate, walkProperty, type ExpressionReference } from './expression-format'
import { worldOutputs, type ExpressionWorld } from './expression-world'
import { lifecycleCompiledName } from './lifecycle-elements'
import { jointRestrictions, outputFacts, reachableRestrictions, undecidedIn, unreachableStates, type OutputFacts } from './output-facts'
import { computedNouns, outputName, outputReads, outputsRead } from './output-reads'
import { allOf, anyOf, FALSE, notOf, TRUE } from './stored-conditions'

/**
 * 作者寫的性質和 invariant 錨點的 `assume` 讀到決策表的輸出時怎麼檢查（D542）：輸出照那張表由輸入決定（遞移，由輸出算出的名詞也是），反例寫的是表的輸入。和操作的結論共用同一份表的分析
 * （`output-facts.ts`、`outputFacts`），差別只在寫法：這裡把輸出編譯成由表的輸入算出的公式（{@link ComputedOutputs}），`run: "followUp"` 才會照第二組輸入重算，抽樣也不會因為輸出對不上而
 * 丟掉樣本。
 *
 * 哪些輸入不能下結論，規則和操作的結論相同（D468、D495 (1)）：
 * - 表沒有單一答案（缺口、互相矛盾）、欄讀到的值求不出的輸入：不算反例，也不能說證明了。有這種輸入時是檢查沒有完成（{@link TableOutputs} 的 `open`）。表不合法、有操作欄、在循環上，或沒有分析完時是全部的
 *   輸入。`followUp` 之後的輸入再讀輸出時，那一組輸入也一樣，落在宣告不會發生的組合時也算。
 * - 宣告成 `infeasible` 的組合和走不到的狀態（D355）不會發生，不檢查。
 * - 表太大、寫不出哪些輸入是哪個值，但知道沒有缺口也沒有矛盾：輸出照舊當成任何值，證明成立照樣成立，反例可能不是真的，是檢查沒有完成（`loose`）。
 * - 知道哪些輸入是哪個值，只是寫成一個式子太大（{@link TableOutputs} 的 `loosened`）：也當成任何值，但是找到的輸入可以照表算，還是不成立才是反例，不然是檢查沒有完成（{@link confirmed}）。
 *
 * 公式和 Predicate 自己的檢查（結果在宣告的範圍內、求值不失敗）不用這裡：它們照輸出型別的任何值檢查（D468），表改了也不用重看每個公式。
 */

/** 問的性質（存放的格式）；錨點的 `assume` 是 `holds` 為那個 Predicate 的性質。 */
export type AskedProperty = Readonly<{ assume?: unknown; followUp?: unknown; holds: unknown }>

/** 求不出的一種輸入：`why` 是原因，`asks` 是照順序問的性質，都是「沒有這種輸入」；前面的證不出來也沒有反例時才問後面的（條件比較少，沒有輸入的話前面的也沒有）。`whole` 是每一組輸入都求不出（表不合法、有操作欄、沒有分析完），舉例和改缺口的建議都沒有用。 */
type OpenPart = Readonly<{ why: string; asks: readonly AskedProperty[]; whole?: true }>

export type TableOutputs = Readonly<{
	closure: Closure
	/** 只有前提：看的是哪些輸入（排除求不出和不會發生的）。 */
	inside: unknown
	/** 加上前提的性質：排除求不出和不會發生的輸入，`holds` 不管第二組輸入求不出的。 */
	property: AskedProperty
	compile: (extra: Readonly<{ predicates?: Readonly<Record<string, unknown>>; properties?: Readonly<Record<string, unknown>> }>) => CompiledExpressions
	open: readonly OpenPart[]
	/** 有輸出當成任何值時的原因。 */
	loose?: string
	/** 照表算出一組輸入（編譯後的名稱）的輸出，看問的性質在那裡怎麼樣；沒有單一答案、不會發生或算不出來時是 undefined。只有輸出當成任何值時有。 */
	judge?: (asked: AskedProperty, inputs: ExpressionInputs) => Judged | undefined
	/** 輸出全部當成任何值的檢查：照表寫的式子太大時用。沒有寫成式子的輸出時沒有。 */
	loosened?: () => TableOutputs
	/** 照表寫的式子一共有幾個區域。 */
	size: number
	/** 表說有的輸入不會發生。 */
	partial: boolean
}>

/** 第二組輸入求不出輸出的條件在編譯後的定義裡的名稱：不是 ID 衍生的，所以不會撞名。 */
const UNDECIDED_AFTER = 'outputsUndecidedAfter'
/** 同上，只含寫得出來的條件：`holds` 不管的第二組輸入（{@link undecidedAfter} 的 `left`）。 */
const LEFT_AFTER = 'outputsLeftAfter'
const OPEN_NAME = 'outputsOpen'

/** 性質讀到決策表的輸出（直接、經過公式、Predicate 或由輸出算出的名詞）時怎麼檢查；沒有讀到時是 undefined。 */
export async function tableOutputs(world: ExpressionWorld, asked: AskedProperty, definition: string, lifecycles: LifecycleDomainResolver): Promise<TableOutputs | undefined> {
	const own = propertyReferences(asked, definition)
	if (!readsOutputs(world, own)) return undefined
	const facts = new Map<string, OutputFacts>()
	const undecided = await undecidedIn(world, own, lifecycles)
	const references = [...own, ...predicateReferences(undecided?.predicate, definition)]
	const nouns = new Map<string, string>()
	let closure: Closure
	for (;;) {
		closure = closureOf(world, [], references)
		for (const [noun, output] of computedNouns(world, closure).outputs) nouns.set(noun, output)
		// 沿表的欄遞移：下游的區域寫不寫到上游的輸出都算，上游宣告不會發生的組合和缺口才不會漏掉。
		const direct = [...closure.outputs, ...nouns.values()]
		const reads = outputReads(world, direct)
		const added = [...new Set([...direct, ...('reason' in reads ? [] : reads.outputs)])].filter(id => !facts.has(id) && worldOutputs(world).get(id)?.type !== undefined).sort()
		if (added.length === 0) break
		for (const id of added) {
			const found = await outputFacts(world, id, lifecycles)
			facts.set(id, found)
			references.push({ path: '/output', kind: 'output', target: id, definition }, ...outputReferences(found, definition))
		}
	}
	return build({ world, asked, definition, closure, nouns, undecided, facts, ids: [...facts.keys()].sort(), loosened: false })
}

type Gathered = Readonly<{ world: ExpressionWorld; asked: AskedProperty; definition: string; closure: Closure; nouns: ReadonlyMap<string, string>; undecided: Awaited<ReturnType<typeof undecidedIn>>; facts: ReadonlyMap<string, OutputFacts>; ids: readonly string[]; loosened: boolean }>

function build(gathered: Gathered): TableOutputs {
	const { world, asked, definition, closure, nouns, undecided, facts, ids, loosened } = gathered
	const written = ids.filter(id => facts.get(id)!.expression !== undefined)
	const computed: ComputedOutputs = {
		outputs: new Map(loosened ? [] : written.map(id => [id, facts.get(id)!.expression] as const)),
		nouns,
		...(loosened ? { again: written.filter(id => readsChanged(world, id, asked.followUp)) } : {}),
	}
	const reachable = [...reachableRestrictions(world, closure), ...jointRestrictions(world, closure)]
	// 當成任何值時不寫：和式子一樣大，而每一組都成立時，不會發生的那些不影響。
	const possible = (id: string): unknown => loosened ? TRUE : facts.get(id)!.possible ?? TRUE
	/** 這些輸出讀到的輸出（遞移，含自己；`except` 那張表的不算）都有單一答案。 */
	const settled = (read: readonly string[], except?: string): boolean => {
		const found = outputReads(world, read)
		return !('reason' in found) && [...found.outputs].every(id => worldOutputs(world).get(id)?.table.id === except || facts.get(id)?.undecided === undefined)
	}
	const inside = [notOf(undecided?.predicate ?? FALSE), ...ids.map(possible), ...reachable]
	const after = undecidedAfter(gathered)
	const property: AskedProperty = {
		...assumed(allOf([...inside, asked.assume ?? TRUE])),
		...(asked.followUp === undefined ? {} : { followUp: asked.followUp }),
		holds: after === undefined || after.left === FALSE ? asked.holds : { op: 'any', args: [{ predicate: LEFT_AFTER, run: 'followUp' }, asked.holds] },
	}
	const open: OpenPart[] = []
	if (undecided !== undefined) {
		// 讀到求不出的輸出的條件在這些輸入上沒有答案，不能拿來排除它們；其他的條件（和別的表宣告不會發生的組合）可以。
		const kept = conjuncts(world, asked.assume ?? TRUE).filter(part => settled(outputsOf(world, predicateReferences(part, definition))))
		const never = [undecided.predicate, ...ids.filter(id => settled([id], worldOutputs(world).get(id)?.table.id)).map(possible), ...reachable]
		open.push({ why: undecided.why, ...(undecided.predicate === TRUE ? { whole: true as const } : {}), asks: [[...never, ...kept], never].filter((parts, at) => at === 0 || kept.length > 0).map(parts => ({ assume: allOf(parts), holds: FALSE })) })
	}
	if (after !== undefined) open.push({ why: after.why, ...(after.predicate === TRUE ? { whole: true as const } : {}), asks: [{ ...property, holds: { op: 'not', args: [{ predicate: UNDECIDED_AFTER, run: 'followUp' }] } }] })
	const loose = ids.map(id => facts.get(id)!.free).find(item => item !== undefined) ?? (loosened ? `the decision table of the output ${outputName(world, largest(written, facts))} is too large to write out for the check` : undefined)
	const compile: TableOutputs['compile'] = extra => compileDefinitions(world, closure, undefined, { ...extra, predicates: { ...(after === undefined ? {} : { [UNDECIDED_AFTER]: after.predicate, [LEFT_AFTER]: after.left }), ...extra.predicates }, computed })
	return {
		closure,
		inside: allOf(inside),
		property,
		compile,
		open,
		...(loose === undefined ? {} : { loose, judge: (question, inputs) => judged(gathered, computed.again ?? [], compile, question, inputs) }),
		...(loosened || written.length === 0 ? {} : { loosened: () => build({ ...gathered, loosened: true }) }),
		size: written.reduce((sum, id) => sum + sizeOf(facts.get(id)!), 0),
		partial: ids.some(id => facts.get(id)!.possible !== undefined),
	}
}

/** 有一個成立就成立的那幾個。 */
const alternatives = (predicate: unknown): readonly unknown[] => isRecord(predicate) && predicate.op === 'any' && Array.isArray(predicate.args) ? predicate.args : [predicate]
const sizeOf = ({ options }: OutputFacts): number => (options ?? []).reduce((sum, { region }) => sum + alternatives(region).length, 0)
const largest = (ids: readonly string[], facts: ReadonlyMap<string, OutputFacts>): string => [...ids].sort((a, b) => sizeOf(facts.get(b)!) - sizeOf(facts.get(a)!))[0]!

/** 這個輸出讀的名詞（遞移）`followUp` 有沒有改；讀不出來時當成有。 */
function readsChanged(world: ExpressionWorld, id: string, followUp: unknown): boolean {
	const reads = outputReads(world, [id])
	return isRecord(followUp) && ('reason' in reads || [...reads.nouns].some(noun => Object.hasOwn(followUp, noun)))
}

// ---- 照表算一組輸入 ----

/** 一次編譯最多問幾個區域：一次問全部的，會和寫成一個式子一樣太大。 */
const REGIONS_AT_ONCE = 100

/** 照表算出這組輸入的每個輸出，加進去：先算上游的表。剛好在一個值的區域、又不在求不出的區域裡才有答案，沒有時是 undefined。 */
function decided({ world, closure, facts, nouns }: Gathered, inputs: ExpressionInputs): ExpressionInputs | undefined {
	const upstream = (id: string): number => {
		const reads = outputReads(world, [id])
		return 'reason' in reads ? 0 : reads.outputs.size
	}
	let known: ExpressionInputs = inputs
	for (const id of [...facts.keys()].sort((a, b) => upstream(a) - upstream(b) || (a < b ? -1 : 1))) {
		const { options, undecided } = facts.get(id)!
		if (options === undefined) return undefined
		const asked = [
			...options.flatMap(({ value, region }) => alternatives(region).map(predicate => ({ value, predicate }))),
			...alternatives(undecided ?? FALSE).map(predicate => ({ value: undefined, predicate })),
		]
		const values = new Set<string | boolean | undefined>()
		for (let at = 0; at < asked.length; at += REGIONS_AT_ONCE) {
			const part = asked.slice(at, at + REGIONS_AT_ONCE)
			const { result, definition } = compileDefinitions(world, closure, undefined, { predicates: Object.fromEntries(part.map(({ predicate }, index) => [`region${index}`, predicate])), computed: { outputs: new Map(), nouns } })
			const evaluated = result.valid ? evaluateExpression(result.data, declaredInputs(definition, known), { formulas: [], predicates: part.map((_, index) => `region${index}`) }) : undefined
			if (!evaluated?.success) return undefined
			for (const [index, { value }] of part.entries()) {
				const item = evaluated.predicates[`region${index}`]
				if (item?.status !== 'value') return undefined
				if (item.value) values.add(value)
			}
		}
		const [value, ...more] = values
		if (value === undefined || more.length > 0) return undefined
		known = { ...known, [lifecycleCompiledName(id)]: value }
	}
	return known
}

/** 問的性質在一組輸入上怎麼樣；`inputs`、`followUp` 不含輸出，`code` 是求不出值的原因，`own` 是失敗的運算直接寫在問的 `holds` 裡，不在引用的公式或 Predicate 裡。 */
export type Judged = Readonly<{ outcome: 'holds' | 'violated' | 'unmet' | 'discarded' | 'failed'; code?: string; own?: boolean; inputs: ExpressionInputs; followUp?: ExpressionInputs }>
const JUDGED = 'judged'

function judged(gathered: Gathered, again: readonly string[], compile: TableOutputs['compile'], asked: AskedProperty, given: ExpressionInputs): Judged | undefined {
	const known = decided(gathered, given)
	const { result, definition } = compile({ properties: { [JUDGED]: asked } })
	if (!known || !result.valid) return undefined
	const evaluate = (second: ExpressionInputs) => evaluateExpressionProperty(result.data, JUDGED, declaredInputs(definition, { ...known, ...Object.fromEntries(again.map(id => [secondOutput(id), second[lifecycleCompiledName(id)]!])) }))
	// 第二組輸入的輸出也照表算；先隨便放一個值，求出第二組輸入。
	let found = evaluate(known)
	if (again.length > 0 && found.success && found.followUp) {
		const second = decided(gathered, { ...known, ...found.followUp })
		if (!second) return undefined
		found = evaluate(second)
	}
	if (!found.success) return undefined
	const outputs = new Set([...gathered.facts.keys()].flatMap(id => [lifecycleCompiledName(id), secondOutput(id)]))
	const shown = (inputs: ExpressionInputs): ExpressionInputs => Object.fromEntries(Object.entries(inputs).filter(([name]) => !outputs.has(name)))
	return { outcome: found.outcome, ...('diagnostic' in found ? { code: found.diagnostic.code, own: found.diagnostic.path[0] === 'properties' && found.diagnostic.path[2] === 'holds' } : {}), inputs: shown(known), ...(found.followUp ? { followUp: shown(found.followUp) } : {}) }
}

type Found = Readonly<{ inputs: ExpressionInputs; followUp?: ExpressionInputs }>

/**
 * 找到的反例是不是真的；不能當真時是原因。輸出當成任何值時，照表算一次那組輸入，還是不成立才算；讀到的狀態一起走不到、不知道走不走得到（D355）的也不算。`inputs` 用編譯後的名稱。
 */
export function confirmed(world: ExpressionWorld, tables: TableOutputs, found: Found): Found | Readonly<{ why: string }> {
	const { loose, judge, property } = tables
	const real = judge ? judge(property, completed(tables, found.inputs)) : { ...found, outcome: 'violated' as const }
	if (real?.outcome !== 'violated') return { why: `${loose}, so the counterexample found treats that value as free and may not be real` }
	const why = unreachableStates(world, tables.closure, real.inputs)?.reason
	return why === undefined ? { inputs: real.inputs, ...(real.followUp ? { followUp: real.followUp } : {}) } : { why }
}

/** 找到的輸入沒有寫的名詞（主張不看它，但是表會讀）放一個合法的值；想不出來的不放，那組輸入就算不出來。 */
export function completed(tables: TableOutputs, inputs: ExpressionInputs): ExpressionInputs {
	const added = Object.entries(tables.compile({}).definition.nouns).flatMap(([name, { type }]) => {
		const value = Object.hasOwn(inputs, name) ? undefined : legalValue(type)
		return value === undefined ? [] : [[name, value] as const]
	})
	return { ...inputs, ...Object.fromEntries(added) }
}

function legalValue(type: ExpressionNoun['type']): ExpressionInputValue | undefined {
	if ('optional' in type && type.optional) return null
	switch (type.type) {
		case 'boolean': return false
		case 'enum': return type.values[0]
		case 'list': case 'set': return []
		case 'integer': case 'decimal': case 'money': return Number(type.min ?? 0) > 0 ? type.min : Number(type.max ?? 0) < 0 ? type.max : '0'
		default: return undefined
	}
}

/** 有求不出的輸入、或不知道有沒有時的原因；`cost` 是用掉的樣本數。 */
export function openInputs(world: ExpressionWorld, { open, compile, loose }: TableOutputs): Readonly<{ why?: string; cost: number }> {
	let cost = 0
	for (const { why, asks, whole } of open) {
		let found: 'none' | 'unsettled' | Readonly<{ example: string }> = 'unsettled'
		for (const [at, ask] of asks.entries()) {
			const compiled = compile({ properties: { [OPEN_NAME]: ask } })
			if (!compiled.result.valid) continue
			const result = checkClaimResult(compiled.result.data, { kind: 'property', property: OPEN_NAME })
			cost += 1 + ('counts' in result && result.counts ? result.counts.samples : 0)
			// 拿掉條件之後找到的輸入不一定符合拿掉的條件，輸出當成任何值時找到的也不一定是真的，只有「沒有」能用。
			if (result.status === 'counterexample') {
				if (at === 0 && loose === undefined) found = { example: `${show(world, inputsBack(world, result.inputs))}${result.followUp ? ` with the follow-up inputs ${show(world, inputsBack(world, result.followUp))}` : ''}` }
				break
			}
			if (result.status === 'proved' || (result.status === 'incomplete' && (result.reason === 'vacuous' || ('exhausted' in result && result.exhausted === true)))) {
				found = 'none'
				break
			}
		}
		if (found !== 'none') return { why: found === 'unsettled' ? `${why}; whether there is any such input could not be settled` : whole ? why : `${why}, for example ${found.example}. ${OPEN_FIX}`, cost }
	}
	return { cost }
}

const OPEN_FIX = 'Give those inputs one answer in the table, declare them infeasible if they cannot happen, or leave them out with assume when the requirement does'

const assumed = (assume: unknown): Readonly<{ assume?: unknown }> => assume === TRUE ? {} : { assume }

function propertyReferences(asked: AskedProperty, definition: string): readonly ExpressionReference[] {
	const references: ExpressionReference[] = []
	walkProperty(asked, '', { definition, references })
	return references
}

function predicateReferences(predicate: unknown, definition: string): readonly ExpressionReference[] {
	const references: ExpressionReference[] = []
	walkPredicate(predicate, '', { definition, references })
	return references
}

/** 一個輸出寫成的式子和條件讀到什麼。 */
function outputReferences({ expression, possible, undecided }: OutputFacts, definition: string): readonly ExpressionReference[] {
	return predicateReferences(allOf([undecided ?? TRUE, possible ?? TRUE, ...(expression === undefined ? [] : [{ op: 'eq', args: [expression, expression] }])]), definition)
}

/** 引用讀不讀得到決策表的輸出。 */
export function readsOutputs(world: ExpressionWorld, references: readonly ExpressionReference[]): boolean {
	const closure = closureOf(world, [], references)
	return closure.outputs.size > 0 || computedNouns(world, closure).outputs.size > 0
}

const outputsOf = (world: ExpressionWorld, references: readonly ExpressionReference[]): readonly string[] => {
	const closure = closureOf(world, [], references)
	return [...closure.outputs, ...computedNouns(world, closure).outputs.values()]
}

/** 一定要一起成立的條件，引用的 Predicate 也攤開。 */
function conjuncts(world: ExpressionWorld, value: unknown): readonly unknown[] {
	if (value === TRUE) return []
	if (isRecord(value) && value.op === 'all' && Array.isArray(value.args)) return value.args.flatMap(item => conjuncts(world, item))
	const predicate = isRecord(value) && typeof value.predicate === 'string' ? world.definition(value.predicate)?.element.predicate?.predicate : undefined
	return predicate === undefined ? [value] : conjuncts(world, predicate)
}

/**
 * `holds` 用第二組輸入讀的輸出（`run: "followUp"`），在那一組輸入上求不出的條件：表沒有單一答案，或落在宣告不會發生的組合。輸出讀的名詞 `followUp` 都沒有改時，和第一組輸入相同，不用再問。
 * `left` 是 `holds` 可以不管的那些：不知道第二組輸入會不會發生時（{@link build} 的 `loosened`）不能不管，照樣看 `holds`，找到的再照表算。
 */
function undecidedAfter({ world, asked: { followUp, holds }, facts, definition, loosened }: Gathered): Readonly<{ predicate: unknown; left: unknown; why: string }> | undefined {
	if (!isRecord(followUp)) return undefined
	const read = outputsRead(world, readAfter(holds, definition))
	if ('reason' in read) return { predicate: TRUE, left: TRUE, why: read.reason }
	const parts: unknown[] = []
	const left: unknown[] = []
	let why: string | undefined
	for (const id of [...read.outputs].sort()) {
		const { undecided, possible, free, why: reason } = facts.get(id) ?? {}
		if (!readsChanged(world, id, followUp)) continue
		// 會不會發生的條件和式子一樣大，當成任何值時不寫（{@link build}），所以不知道第二組輸入會不會發生。
		const known = free !== undefined ? TRUE : anyOf([undecided ?? FALSE, loosened ? FALSE : notOf(possible ?? TRUE)])
		if (known === FALSE && possible === undefined) continue
		left.push(known)
		parts.push(loosened && possible !== undefined ? TRUE : known)
		why ??= `with the follow-up inputs, ${free ?? reason ?? `the combination may be one that the decision table of the output ${outputName(world, id)} declares impossible`}`
	}
	return why === undefined ? undefined : { predicate: anyOf(parts), left: anyOf(left), why }
}

/** `holds` 裡帶 `run: "followUp"` 的引用。 */
function readAfter(value: unknown, definition: string): readonly ExpressionReference[] {
	if (Array.isArray(value)) return value.flatMap(item => readAfter(item, definition))
	if (!isRecord(value)) return []
	if (value.run === 'followUp') return (['noun', 'formula', 'predicate', 'output'] as const).flatMap(kind => typeof value[kind] === 'string' ? [{ path: `/after/${kind}`, kind, target: value[kind], definition, whole: true as const }] : [])
	return Object.values(value).flatMap(item => readAfter(item, definition))
}
