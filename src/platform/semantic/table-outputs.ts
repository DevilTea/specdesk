import { isRecord } from '../../domain/validation'
import type { LifecycleDomainResolver } from './decision-table-check'
import { checkClaimResult } from './expression-check'
import { closureOf, compileDefinitions, inputsBack, show, type Closure, type CompiledExpressions, type ComputedOutputs } from './expression-compile'
import { walkPredicate, walkProperty, type ExpressionReference } from './expression-format'
import { worldOutputs, type ExpressionWorld } from './expression-world'
import { outputFacts, reachableRestrictions, undecidedIn, unreachableStates, type OutputFacts } from './output-facts'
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
}>

/** 第二組輸入求不出輸出的條件在編譯後的定義裡的名稱：不是 ID 衍生的，所以不會撞名。 */
const UNDECIDED_AFTER = 'outputsUndecidedAfter'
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
	const ids = [...facts.keys()].sort()
	const outputs = new Map(ids.flatMap(id => facts.get(id)!.expression === undefined ? [] : [[id, facts.get(id)!.expression] as const]))
	const computed: ComputedOutputs = { outputs, nouns: new Map([...nouns].filter(([, output]) => outputs.has(output))) }
	// 照任何值算的輸出，由它算出的名詞還是要等於它。
	const same = [...nouns].filter(([, output]) => !outputs.has(output)).sort(([a], [b]) => a < b ? -1 : 1).map(([noun, output]) => ({ op: 'eq', args: [{ noun }, { output }] }))
	const reachable = [...same, ...reachableRestrictions(world, closure)]
	const possible = (id: string): unknown => facts.get(id)!.possible ?? TRUE
	/** 這些輸出讀到的輸出（遞移，含自己；`except` 那張表的不算）都有單一答案。 */
	const settled = (read: readonly string[], except?: string): boolean => {
		const found = outputReads(world, read)
		return !('reason' in found) && [...found.outputs].every(id => worldOutputs(world).get(id)?.table.id === except || facts.get(id)?.undecided === undefined)
	}
	const inside = [notOf(undecided?.predicate ?? FALSE), ...ids.map(possible), ...reachable]
	const after = undecidedAfter(world, asked, facts, definition)
	const property: AskedProperty = {
		...assumed(allOf([...inside, asked.assume ?? TRUE])),
		...(asked.followUp === undefined ? {} : { followUp: asked.followUp }),
		holds: after === undefined ? asked.holds : { op: 'any', args: [{ predicate: UNDECIDED_AFTER, run: 'followUp' }, asked.holds] },
	}
	const open: OpenPart[] = []
	if (undecided !== undefined) {
		// 讀到求不出的輸出的條件在這些輸入上沒有答案，不能拿來排除它們；其他的條件（和別的表宣告不會發生的組合）可以。
		const kept = conjuncts(world, asked.assume ?? TRUE).filter(part => settled(outputsOf(world, predicateReferences(part, definition))))
		const never = [undecided.predicate, ...ids.filter(id => settled([id], worldOutputs(world).get(id)?.table.id)).map(possible), ...reachable]
		open.push({ why: undecided.why, ...(undecided.predicate === TRUE ? { whole: true as const } : {}), asks: [[...never, ...kept], never].filter((parts, at) => at === 0 || kept.length > 0).map(parts => ({ assume: allOf(parts), holds: FALSE })) })
	}
	if (after !== undefined) open.push({ why: after.why, ...(after.predicate === TRUE ? { whole: true as const } : {}), asks: [{ ...property, holds: { op: 'not', args: [{ predicate: UNDECIDED_AFTER, run: 'followUp' }] } }] })
	const loose = ids.map(id => facts.get(id)!.free).find(item => item !== undefined)
	return {
		closure,
		inside: allOf(inside),
		property,
		compile: extra => compileDefinitions(world, closure, undefined, { ...extra, predicates: { ...(after === undefined ? {} : { [UNDECIDED_AFTER]: after.predicate }), ...extra.predicates }, computed }),
		open,
		...(loose === undefined ? {} : { loose }),
	}
}

/** 有求不出的輸入、或不知道有沒有時的原因；`cost` 是用掉的樣本數。 */
export function openInputs(world: ExpressionWorld, { open, compile }: TableOutputs): Readonly<{ why?: string; cost: number }> {
	let cost = 0
	for (const { why, asks, whole } of open) {
		let found: 'none' | 'unsettled' | Readonly<{ example: string }> = 'unsettled'
		for (const [at, ask] of asks.entries()) {
			const compiled = compile({ properties: { [OPEN_NAME]: ask } })
			if (!compiled.result.valid) continue
			const result = checkClaimResult(compiled.result.data, { kind: 'property', property: OPEN_NAME })
			cost += 1 + ('counts' in result && result.counts ? result.counts.samples : 0)
			// 拿掉條件之後找到的輸入不一定符合拿掉的條件，只有「沒有」能用。
			if (result.status === 'counterexample') {
				if (at === 0) found = { example: `${show(world, inputsBack(world, result.inputs))}${result.followUp ? ` with the follow-up inputs ${show(world, inputsBack(world, result.followUp))}` : ''}` }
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

/** 找到的反例不能當真的原因：有輸出當成任何值，或讀到的狀態一起走不到、不知道走不走得到（D355）。`inputs` 用編譯後的名稱。 */
export function doubtful(world: ExpressionWorld, { closure, loose }: TableOutputs, inputs: Readonly<Record<string, unknown>>): string | undefined {
	return loose === undefined ? unreachableStates(world, closure, inputs)?.reason : `${loose}, so the counterexample found treats that value as free and may not be real`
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
 */
function undecidedAfter(world: ExpressionWorld, { followUp, holds }: AskedProperty, facts: ReadonlyMap<string, OutputFacts>, definition: string): Readonly<{ predicate: unknown; why: string }> | undefined {
	if (!isRecord(followUp)) return undefined
	const read = outputsRead(world, readAfter(holds, definition))
	if ('reason' in read) return { predicate: TRUE, why: read.reason }
	const parts: unknown[] = []
	let why: string | undefined
	for (const id of [...read.outputs].sort()) {
		const { undecided, possible, free, why: reason } = facts.get(id) ?? {}
		const reads = outputReads(world, [id])
		if (!('reason' in reads) && ![...reads.nouns].some(noun => Object.hasOwn(followUp, noun))) continue
		if (free !== undefined) parts.push(TRUE)
		else if (undecided !== undefined || possible !== undefined) parts.push(anyOf([undecided ?? FALSE, notOf(possible ?? TRUE)]))
		else continue
		why ??= `with the follow-up inputs, ${free ?? reason ?? `the combination may be one that the decision table of the output ${outputName(world, id)} declares impossible`}`
	}
	return why === undefined ? undefined : { predicate: anyOf(parts), why }
}

/** `holds` 裡帶 `run: "followUp"` 的引用。 */
function readAfter(value: unknown, definition: string): readonly ExpressionReference[] {
	if (Array.isArray(value)) return value.flatMap(item => readAfter(item, definition))
	if (!isRecord(value)) return []
	if (value.run === 'followUp') return (['noun', 'formula', 'predicate', 'output'] as const).flatMap(kind => typeof value[kind] === 'string' ? [{ path: `/after/${kind}`, kind, target: value[kind], definition, whole: true as const }] : [])
	return Object.values(value).flatMap(item => readAfter(item, definition))
}
