import { analyzeExpressionBranches, DEFAULT_EXPRESSION_SAMPLING, evaluateExpression, MIN_CHECKED_SAMPLES, sampleExpression, type ExpressionAbsentSource, type ExpressionCheckResult, type ExpressionClaim, type ExpressionDefinition, type ExpressionDiagnostic, type ExpressionInputs, type ExpressionProofIncompleteReason, type ExpressionProofMethod, type ExpressionBounded, type ExpressionSampleCounts, type ValidatedExpressionDefinition } from 'bedrock/expression'

import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { isRecord, type Diagnostic } from '../../domain/validation'
import { anchorsOf } from './anchors'
import { activeProofLimits } from './check-limits'
import { claimGate, claimLimitText, withoutResult, type ClaimGate } from './claim-plan'
import { claimWorld } from './claim-job'
import { runClaim } from './claim-runner'
import { claimJob } from './claim-slice'
import { checkClaimResult, mayDivideByZero, mayLackValue, mayTie, proveClaim, type ProofFailure } from './expression-check'
import { type CompiledExpressions, ANCHOR_ASSUME_NAME, closureOf, compileAnchorAssume, compileDefinitions, computedFollowUps, inputsBack, show, shownMessage, type Closure } from './expression-compile'
import { resizedLists } from './effect-values'
import { walkNode, walkPredicate, walkProperty, type ExpressionReference } from './expression-format'
import { itemStart, mayLack, valuePath } from './noun-type'
import { formulaValueType, worldTypes, type ExpressionWorld, type WorldDefinition, type WorldProperty } from './expression-world'
import { lifecycleCompiledName, lifecycleElementIdOfName } from './lifecycle-elements'
import { unreachableStates } from './output-facts'
import { FALSE, TRUE } from './stored-conditions'
import type { LifecycleDomainResolver } from './decision-table-check'
import { completed, confirmed, openInputs, readsOutputs, tableOutputs, type TableOutputs } from './table-outputs'

/**
 * 公式、Predicate 和撰寫的性質在 validate 裡的證明和抽樣（W-03g2；11 §6「公式的 property-based testing」〔共識：D347、D360、D361〕、§7.4 的歸屬）。
 *
 * - **主張**（11 §6〔推得：D276、D312、D314、D347、D360〕）：公式的「結果在宣告的範圍內」和「求值不失敗」、Predicate 的「求值不失敗」、每個 `if` 分支走得到，
 *   以及作者寫的性質。先證明，證不出再抽樣（D347 第 4 點），都交給 `bedrock/expression`；這裡只做性質和 Rule 的對應、反例換回名詞 ID、診斷的歸類。
 * - **歸類**：結果超出宣告的範圍、性質不成立是已知矛盾；除以 0 是未完成；證明走不到的分支、永遠檢查不到的性質是未完成；只是抽樣沒走到的分支是資訊；
 *   超過求值上限、沒有樣本檢查到、預算用完是檢查沒有完成。證不出、抽樣也沒有反例時不產生診斷，只有層級（{@link ClaimVerdict}，D360）。
 * - **沒給的值**（D498 (1)；設計 research/logic-extension.md §2.3）：`optional` 的值直接拿來算是求不出值，合法的輸入會讀到沒有的值是未完成（`formula.value_absent`、
 *   `property.value_absent`、`anchor.value_absent`，`effect` 的在 `operation-conclusions.ts`），和除以 0 相同。閉包用不到 `optional` 時不問；「求值不失敗」先找到別的失敗時另外問一次，
 *   讀到沒有的值不會被它遮住；別的失敗還在、問不出有沒有時是檢查沒有完成（{@link absentRead} 的 `unsettled`）。讀到的是別的定義、那個定義自己也報時不重複報，改問自己直接讀到
 *   的（bedrock 主張的 `own`），所以寫的順序不影響報不報。訊息和 `missing` 寫出沒有給的是哪個名詞或欄位。
 * - **並列**（D498 (2)；設計 §3.2）：取第一筆時並列、結果又不同，是求不出值，也是未完成（`formula.order_tied`、`property.order_tied`、`anchor.order_tied`、`effect.order_tied`）。問法和沒給的值相同
 *   （bedrock 的主張 `settled`），閉包沒有取第一筆時不問。兩種會互相擋住（並列的輸入上看不出後面會不會讀到沒有的值），所以已經報了其中一種時，另一種問不出來不再列：修好之後會重問。
 * - **求不出值的性質**（D539）：性質的證明只說「求得出值時成立」，所以沒有反例時另外問每一組符合 `assume` 的輸入是不是都求得出（{@link whereDefined}）；有求不出的是檢查沒有完成，不說證明了。
 * - **直接寫在 `assume` 裡的除法**（D540）：`assume` 求不出值的輸入不算，所以性質和錨點的 `assume` 自己寫的除法除以 0 時另外報（`property.evaluation_failure`、`anchor.evaluation_failure`，{@link assumeFailure}）；`effect` 的在 `operation-conclusions.ts`。
 * - **讀決策表輸出的性質和 `assume`**（D542，`table-outputs.ts`）：輸出照表由輸入決定，表沒有單一答案的輸入可能發生時是檢查沒有完成。公式和 Predicate 自己的主張照輸出型別的任何值（D468）。
 * - **決定性**（D328、D337）：每個定義各自編譯自己的閉包，種子由 bedrock 用編譯後的定義算；編譯用 ID 衍生的名稱，所以改 `key` 不改變結果，
 *   結果也只看閉包，不看 Workspace 裡不相干的定義。
 * - **上限**：每個主張的證明和樣本有自己的上限；一份內容檢查幾個主張由 `claim-plan.ts` 限（D499），validate、覆蓋、交接和讀取都用它，所以 validate 檢查過的，其他地方不會說
 *   沒檢查。找邊界的建議列另外有一份樣本數的預算（{@link SUGGESTION_SAMPLING_BUDGET}）。
 */

/** 一次覆蓋替沒涵蓋的邊界找建議的例子列用的抽樣預算：一個樣本算 1，一次證明算 1。 */
export const SUGGESTION_SAMPLING_BUDGET = 200_000

/** 試算輸入的寫法（名詞 ID → 值；list 的欄位用 `key`、enum 用傳輸值）。 */
export { inputsBack }

export type SampledInputs = Readonly<Record<string, unknown>>

/** 建議的例子列（11 §6〔共識：D347 第 3 點〕）：輸入填好、預期留空，不儲存；`reason` 是它從哪裡來。 */
export type SuggestedExampleRow = Readonly<{ values: SampledInputs; reason: 'counterexample' | 'boundary' | 'mutant'; note: string }>

/** 抽樣沒有完成的原因；`few-samples` 是符合前提的樣本太少（D526）。 */
export type UnfinishedReason = 'invalid' | 'no-samples' | 'few-samples' | 'limit' | 'budget'

/** 一個主張的結果（層級的顯示用，D347 第 4 點、D360）。 */
export type ClaimVerdict =
	| Readonly<{ status: 'proved'; method: ExpressionProofMethod }>
	/** `bounded`：每份 list 最多幾筆的輸入全部查過了（限定大小，D496 (2)）；`unreached` 時那個大小碰不到要緊的地方，不算查到。`distinct`、`exhausted` 見 {@link sampledOn}。 */
	| Readonly<{ status: 'sampled'; proof: ExpressionProofIncompleteReason; counts: ExpressionSampleCounts; distinct?: number; exhausted?: true; bounded?: ExpressionBounded }>
	| Readonly<{ status: 'counterexample'; found: 'proof' | 'sample'; inputs: SampledInputs; followUp?: SampledInputs; minimal: boolean; cause?: Readonly<{ code: string; definition?: string }> }>
	/** 沒有 `method` 時不是證明層證的，是每一種合法的輸入都看過（輸入不多時）。 */
	| Readonly<{ status: 'vacuous'; method?: ExpressionProofMethod }>
	| Readonly<{ status: 'incomplete'; reason: UnfinishedReason; proof?: ExpressionProofIncompleteReason; counts?: ExpressionSampleCounts; distinct?: number; bounded?: ExpressionBounded }>
	// 性質才有：證明了沒有合法輸入走得到 `holds`，而且原因不是 `assume` 永遠不成立（那是 `vacuous`）。
	| Readonly<{ status: 'incomplete'; reason: 'unreachable'; method: ExpressionProofMethod; proof?: undefined; counts?: undefined }>
	// 性質才有：證得出沒有反例，但找不到走得到 `holds` 的輸入（{@link reachesHolds}），不能說證明了。
	| Readonly<{ status: 'incomplete'; reason: 'unreached'; proof?: undefined; counts?: undefined }>
	// 性質才有（D539）：求得出值的輸入沒有反例，但有一組求不出值（有 `inputs`），或不知道有沒有（沒有 `inputs`）。`why` 是哪裡、為什麼。
	| (Readonly<{ status: 'incomplete'; reason: 'undefined'; why: string; proof?: undefined; counts?: undefined }> & Partial<UndefinedAt>)
	// 性質才有（D542）：讀到的決策表輸出在有的輸入上求不出，或找到的反例可能不是真的。`settled` 是其他的輸入查完了、沒有反例。
	| Readonly<{ status: 'incomplete'; reason: 'undecided'; why: string; settled?: true; proof?: undefined; counts?: undefined }>

/** 性質求不出值的一組輸入：`code` 是 bedrock 的診斷碼，`definition` 是求不出值的公式或 Predicate（性質自己寫的運算沒有）。 */
type UndefinedAt = Readonly<{ inputs: SampledInputs; followUp: SampledInputs | undefined; minimal: boolean; found: 'proof' | 'sample'; code: string; definition: string | undefined }>

/** 一個 `if` 分支的結果（位置是存放格式裡的 JSON pointer）。 */
export type BranchVerdict = Readonly<{ path: string; branch: 'then' | 'else'; status: 'reached' | 'unreachable' | 'unknown'; reason?: string }>

/** `effect`：同一個結果的兩個 `effect` 一致（建模擴充第 7 步，`operation-conclusions.ts`）；錨在操作上的 invariant 在 `effect` 之後的證明也用 `invariant`。 */
export type SamplingClaim = 'range' | 'defined' | 'branch' | 'property' | 'invariant' | 'effect' | 'choice'

/**
 * 診斷附帶的資訊：哪個主張、矛盾歸屬的定義（D355 第 3 點）、反例和建議的例子列。`budgetExhausted` 是超過主張數量的上限（或給了樣本數的預算、用完了）而沒有檢查（比對 merge 新造成的
 * 已知矛盾時，同一個位置上的矛盾比不出是不是這次造成的，D483 (3)）。`settled` 只有檢查沒有完成才有：已經算完，那裡確定不算已知矛盾（D527）。有兩種：分不出找到的反例走不走得到（D525）；檢查到符合前提的輸入、沒有反例，只是太少（D529，{@link tooFew}）。
 */
export type SamplingDetail = Readonly<{
	claim: SamplingClaim
	definition?: string
	property?: string
	inputs?: SampledInputs
	followUp?: SampledInputs
	minimal?: boolean
	found?: 'proof' | 'sample'
	counts?: ExpressionSampleCounts
	suggestion?: SuggestedExampleRow
	budgetExhausted?: true
	settled?: true
}>

/** `missing`：沒有給的名詞或欄位（`<名詞>` 或 `<list>.<欄位>` 的 `key`），讀到沒有的值的提醒才有（{@link absentName}）；`unmatched`：取第一筆時一筆符合的都沒有的清單，這時沒有 `missing`。Workbench 照介面語言的句子也寫出來。 */
export type SamplingFinding = Diagnostic & Readonly<{ level: 'advisory'; kind: DiagnosticKind; missing?: string; unmatched?: string; sampling: SamplingDetail }>

/** 一個公式、Predicate 或性質的全部結果。`cost` 是用掉的樣本數（一次證明算 1）。 */
export type DefinitionSampling = Readonly<{
	id: string
	claims: Readonly<{ range?: ClaimVerdict; defined?: ClaimVerdict; property?: ClaimVerdict }>
	branches: readonly BranchVerdict[]
	findings: readonly SamplingFinding[]
	cost: number
}>

// 證明的上限（D421）不在鍵裡：設定只在啟動時改；測試改設定時要清掉衍生索引的快取。
const cache = new WeakMap<ExpressionWorld, Map<string, DefinitionSampling | null>>()

/**
 * 一個公式、Predicate 或性質的證明和抽樣（每個 Workspace 快取）。閉包有解析不到的引用、或編譯有錯時是 `undefined`：那些已經是 validate 的 error，
 * 修好之前不分析。
 */
export function sampleDefinition(world: ExpressionWorld, id: string): DefinitionSampling | undefined {
	let results = cache.get(world)
	if (!results) cache.set(world, results = new Map())
	if (results.has(id)) return results.get(id) ?? undefined
	const property = world.property(id)
	// 照任何值算會報出不存在的反例，所以不默默算。
	if (property && readsOutputs(world, storedReferences(property.element.property))) throw new Error(`The property ${id} reads the output of a decision table; check it with samplePrepared.`)
	// 先佔位：閉包不會有循環（編譯時已經擋下），這裡只防萬一。
	results.set(id, null)
	const result = compute(world, id)
	results.set(id, result ?? null)
	return result
}

/** {@link sampleDefinition}，讀到決策表輸出的性質先分析那些表（D542）；其他的相同。 */
export async function samplePrepared(world: ExpressionWorld, id: string, lifecycles: () => LifecycleDomainResolver): Promise<DefinitionSampling | undefined> {
	const property = world.property(id)
	if (cache.get(world)?.has(id) || !property || !readsOutputs(world, storedReferences(property.element.property))) return sampleDefinition(world, id)
	const tables = computedFollowUps(world, property).length > 0 || closureOf(world, [id]).problems.length > 0 ? undefined : await tableOutputs(world, property.element.property, id, lifecycles())
	const result = tables && provedForAny(world, id, property, tables) || compute(world, id, tables)
	let results = cache.get(world)
	if (!results) cache.set(world, results = new Map())
	results.set(id, result ?? null)
	return result
}

/** 照表寫的式子超過這麼多區域時，先問輸出是任何值時成不成立（{@link provedForAny}）。 */
const LARGE_TABLES = 40

/**
 * 表很大時（照表寫的式子要算好幾秒），先把輸出當成任何值查：這樣就證明了、每一組輸入都有答案，照表算也一定成立，不必寫出整張表。`assume`、`followUp` 讀到輸出，或表說有的輸入不會發生時不先問：前提照表算可能永遠不成立，那要說「什麼都沒檢查到」。
 */
function provedForAny(world: ExpressionWorld, id: string, property: WorldProperty, tables: TableOutputs): DefinitionSampling | undefined {
	const { assume, followUp } = property.element.property
	if (tables.size <= LARGE_TABLES || tables.partial || !tables.loosened || readsOutputs(world, storedReferences({ ...(assume === undefined ? {} : { assume }), ...(followUp === undefined ? {} : { followUp }), holds: TRUE }))) return undefined
	const found = compute(world, id, tables.loosened())
	return found?.claims.property?.status === 'proved' && found.findings.length === 0 ? found : undefined
}

/** 編譯後的定義超過 bedrock 的上限。 */
const tooLarge = ({ result }: CompiledExpressions): boolean => !result.valid && result.diagnostics.some(item => item.code === 'DEFINITION_LIMIT')

const storedReferences = (property: unknown): readonly ExpressionReference[] => {
	const references: ExpressionReference[] = []
	walkProperty(property, '', { definition: '', references })
	return references
}

/**
 * {@link sampleDefinition} 的結果，在執行主張的地方算（`claim-runner.ts`，D499；伺服器上是 worker thread，不佔住處理請求的執行緒）。算完放進同一份快取，之後的
 * {@link sampleDefinition} 直接拿到。算不出來時丟出 `ClaimRunError`。
 */
export async function checkDefinition(world: ExpressionWorld, id: string): Promise<DefinitionSampling | undefined> {
	const known = cache.get(world)
	if (known?.has(id)) return known.get(id) ?? undefined
	if (!world.definition(id) && !world.property(id)) return undefined
	const result = await runClaim<DefinitionSampling | undefined>(world, { kind: 'definition', id })
	let results = cache.get(world)
	if (!results) cache.set(world, results = new Map())
	results.set(id, result ?? null)
	return result
}

/** 找到的不是真的（{@link TableOutputs} 的 `judge`）：當成沒有查完，問的一方自己說原因。 */
const NOT_REAL: ProofFailure = { status: 'incomplete', reason: 'invalid', internal: 'the inputs found are not real' }

/** `tables`：性質讀到決策表的輸出時怎麼檢查（D542）。 */
function compute(world: ExpressionWorld, id: string, tables?: TableOutputs): DefinitionSampling | undefined {
	const subject = world.definition(id) ?? world.property(id)
	if (!subject) return undefined
	// `followUp` 寫了由定義算出的名詞（D486 (1)，B 級）：給的值會被定義蓋掉，不檢查。
	if (!('kind' in subject) && computedFollowUps(world, subject).length > 0) return undefined
	const closure = closureOf(world, [id])
	if (closure.problems.length > 0) return undefined
	const name = lifecycleCompiledName(id)
	const written = compileDefinitions(world, closure)
	if (!written.result.valid) return undefined
	const compiled = tables ? tables.compile({ properties: { [name]: tables.property } }) : written
	const findings: SamplingFinding[] = []
	let cost = 0
	if (!compiled.result.valid) {
		// 照表寫的式子太大：輸出當成任何值再查一次。
		const loosened = tooLarge(compiled) ? tables?.loosened?.() : undefined
		if (loosened) return compute(world, id, loosened)
		const [diagnostic] = compiled.result.diagnostics
		const verdict: ClaimVerdict = { status: 'incomplete', reason: 'undecided', why: `the check with the decision tables it reads does not compile (${diagnostic ? `${diagnostic.code}: ${shownMessage(world, diagnostic.message)}` : 'unknown'})` }
		return { id, claims: { property: verdict }, branches: [], findings: 'kind' in subject ? [] : [propertyFinding(world, subject, verdict)!], cost }
	}
	const handle = compiled.result.data
	/** 輸出當成任何值時，找到的求不出值照表算不是真的。 */
	let doubted = false
	const check = (claim: ExpressionClaim): ExpressionCheckResult | ProofFailure => {
		const result = checkClaimResult(handle, claim)
		cost += 1 + ('counts' in result && result.counts ? result.counts.samples : 0)
		if ((typeof claim !== 'string' && claim.kind === 'property') || result.status !== 'counterexample' || !tables?.judge) return result
		const real = tables.judge(tables.property, completed(tables, result.inputs))
		if (real?.outcome === 'failed' && real.code === result.diagnostic?.code) return { ...result, inputs: real.inputs, ...(real.followUp ? { followUp: real.followUp } : {}), minimal: false }
		doubted = true
		return NOT_REAL
	}
	const optional = mayLackValue(compiled.definition)
	const ties = mayTie(compiled.definition)
	if (!('kind' in subject)) {
		const stored = tables?.property ?? subject.element.property
		const result = check({ kind: 'property', property: name })
		const checked = verdictOf(world, result)
		// `assume` 是不是證明了永遠不成立，另外問一次（見 `assumeNeverHolds`）：bedrock 的「檢查不到任何輸入」有三種原因，只有這一種是未完成，其餘是檢查沒有完成；
		// 而且 `holds` 是非線性時 bedrock 不會回報檢查不到，性質照樣標成證明或沒有樣本。有反例、或有樣本檢查到 `holds` 時 `assume` 成立過，不必問。
		const reached = checked.status === 'counterexample' || (checked.status === 'sampled' && checked.counts.checked > 0)
		const never = reached ? undefined : assumeNeverHolds(stored, tables?.compile ?? (extra => compileDefinitions(world, closure, undefined, extra)))
		if (never) cost += never.cost
		// `edit` 和整份換掉（補格式組 3b）另外確認有輸入走得到，見 `reachesHolds`。
		const confirmed = (): boolean => {
			if (resizedLists(world, subject.element.property.followUp ?? {}).length === 0) return true
			const reach = reachesHolds(world, closure, stored, tables?.compile)
			cost += reach.cost
			return reach.found
		}
		const held: ClaimVerdict = never?.method !== undefined
			? { status: 'vacuous', method: never.method }
			: result.status === 'incomplete' && result.reason === 'vacuous' ? { status: 'incomplete', reason: 'unreachable', method: result.method } : checked.status === 'proved' && !confirmed() ? { status: 'incomplete', reason: 'unreached' } : checked
		// 性質的「成立」不看求不出值的輸入，所以另外問每一組是不是都求得出（D539），讀到沒有的值和並列也另外問（D498 (1)、(2)）。
		const known = held.status === 'proved' || held.status === 'sampled' ? whereDefined(world, held, check({ kind: 'defined', property: name })) : held
		const verdict = tables ? acrossTables(world, tables, known, result, doubted, more => cost += more) : known
		const [{ read, ...absent }, tied] = settledTogether(
			optional ? absentRead(world, undefined, readsOptional(world, { property: subject.element.property }), own => check({ kind: 'given', property: name, own })) : NOTHING_READ,
			ties ? failedRead(world, 'tied', undefined, mayTie(subject.element.property), own => check({ kind: 'settled', property: name, own })) : NOTHING_READ,
		)
		// 找到的不是真的時，上面已經說沒有查完。
		const unsettled = doubted ? undefined : absent.unsettled
		// 求不出的原因是讀到沒有的值、並列，而且下面會報時不重複報。
		const told = verdict.status === 'incomplete' && verdict.reason === 'undefined' && ((verdict.code === QUESTIONS.absent.code && read !== undefined) || (verdict.code === QUESTIONS.tied.code && tied.read !== undefined))
		const finding = told ? undefined : propertyFinding(world, subject, verdict)
		if (finding) findings.push(finding)
		if (read) {
			findings.push({
				level: 'advisory',
				kind: 'unfinished',
				code: 'property.value_absent',
				path: subject.element.path,
				message: `This property ${absentText(read)} for the legal inputs ${show(world, read.inputs)}${read.owner === undefined ? '' : ` (in ${read.owner})`}, so it has no answer there. ${absentFix(read)} (found by ${read.found === 'proof' ? 'the proof layer' : 'sampling'}; 11 §2, §6, D498).`,
				...missingOf(read),
				sampling: { claim: 'property', property: subject.id, inputs: read.inputs, minimal: read.minimal, found: read.found },
			})
		}
		else if (unsettled !== undefined && !findings.some(finding => finding.code === 'property.sampling_incomplete')) {
			findings.push({ level: 'advisory', kind: 'checkIncomplete', code: 'property.sampling_incomplete', path: subject.element.path, message: `Whether this property ${ABSENT_READ} was not settled: ${unsettled} (11 §6, D498).`, sampling: { claim: 'defined', property: subject.id } })
		}
		if (tied.read) {
			findings.push({
				level: 'advisory',
				kind: 'unfinished',
				code: 'property.order_tied',
				path: subject.element.path,
				message: `This property ${tiedText(world, tied.read)}, so it has no answer there. ${TIED_FIX} (${foundText(tied.read)}; 11 §2, §6, D498).`,
				sampling: { claim: 'property', property: subject.id, inputs: tied.read.inputs, minimal: tied.read.minimal, found: tied.read.found },
			})
		}
		else if (!doubted && tied.unsettled !== undefined && !findings.some(finding => finding.code === 'property.sampling_incomplete')) {
			findings.push({ level: 'advisory', kind: 'checkIncomplete', code: 'property.sampling_incomplete', path: subject.element.path, message: `Whether this property ${TIED_READ} was not settled: ${tied.unsettled} (11 §6, D498).`, sampling: { claim: 'defined', property: subject.id } })
		}
		const assumed = isRecord(subject.element.property) ? assumeFailure(world, subject.element.property.assume, tables) : { cost: 0 }
		cost += assumed.cost
		const failing = assumeFailureFinding(world, assumed, 'property', subject.element.path, { property: subject.id })
		if (failing && !(failing.kind === 'checkIncomplete' && findings.some(finding => finding.code === failing.code))) findings.push(failing)
		return { id, claims: { property: verdict }, branches: [], findings, cost }
	}
	const what = subject.kind === 'formula' ? 'formula' : 'predicate'
	const claims: { range?: ClaimVerdict; defined?: ClaimVerdict } = {}
	if (subject.kind === 'formula') {
		const ranged = check({ kind: 'range', formula: name })
		const verdict = verdictOf(world, ranged)
		claims.range = verdict
		const why = ranged.status === 'counterexample' ? listReason(world, subject, failureOf(handle, subject, ranged.inputs)) : ''
		if (verdict.status === 'counterexample') {
			findings.push({
				level: 'advisory',
				kind: 'knownContradiction',
				code: 'formula.result_out_of_range',
				path: subject.element.path,
				message: `Legal inputs put this formula outside its declared range: ${show(world, verdict.inputs)}${why} (found by ${verdict.found === 'proof' ? 'the proof layer' : 'sampling'}; 11 §6, D314).`,
				sampling: { claim: 'range', definition: id, inputs: verdict.inputs, minimal: verdict.minimal, found: verdict.found, suggestion: suggestion(verdict.inputs, 'These inputs put the formula outside its declared range.') },
			})
		}
	}
	const checked = check(subject.kind === 'formula' ? { kind: 'defined', formula: name } : { kind: 'defined', predicate: name })
	const verdict = verdictOf(world, checked)
	const failed = checked.status === 'counterexample' ? failureOf(handle, subject, checked.inputs) : undefined
	const cause = failed === undefined ? undefined : { code: failed.code, ...definitionOf(failed.path) }
	const defined: ClaimVerdict = verdict.status === 'counterexample' && cause ? { ...verdict, cause } : verdict
	claims.defined = defined
	// 讀到沒有的值、並列另外問、另外報。
	if (defined.status === 'counterexample' && cause?.code !== QUESTIONS.absent.code && cause?.code !== QUESTIONS.tied.code) {
		const finding = failureFinding(world, subject, defined, claims.range, listReason(world, subject, failed))
		if (finding) findings.push(finding)
	}
	// 證明了求值不失敗就不會讀到沒有的值；沒有證出來時問會不會（D498 (1)）。「求值不失敗」的反例就是讀到沒有的值時不必再問一次。
	const known = (code: string) => checked.status === 'counterexample' && failed?.code === code ? { ...checked, diagnostic: failed } : undefined
	const ask = (kind: FailureKind) => (own: boolean) => (own ? undefined : known(QUESTIONS[kind].code)) ?? check(subject.kind === 'formula' ? { kind: QUESTIONS[kind].claim, formula: name, own } : { kind: QUESTIONS[kind].claim, predicate: name, own })
	const [{ read, unsettled }, tied] = settledTogether(
		optional && defined.status !== 'proved' ? absentRead(world, id, readsOptional(world, { expression: subject.element.formula?.expression, predicate: subject.element.predicate?.predicate }), ask('absent')) : NOTHING_READ,
		ties && defined.status !== 'proved' ? failedRead(world, 'tied', id, mayTie([subject.element.formula && { type: formulaValueType(world, subject.element.formula), expression: subject.element.formula.expression }, subject.element.predicate?.predicate]), ask('tied')) : NOTHING_READ,
	)
	if (read) {
		findings.push({
			level: 'advisory',
			kind: 'unfinished',
			code: 'formula.value_absent',
			path: subject.element.path,
			message: `Evaluating this ${what} ${absentText(read)} for the legal inputs ${show(world, read.inputs)}${read.owner === undefined ? '' : ` (in ${read.owner})`}, so it has no answer there. ${absentFix(read)} (found by ${read.found === 'proof' ? 'the proof layer' : 'sampling'}; 11 §2, §6, D498).`,
			...missingOf(read),
			sampling: { claim: 'defined', definition: read.owner ?? id, inputs: read.inputs, minimal: read.minimal, found: read.found, suggestion: suggestion(read.inputs, 'A value these inputs leave out is used.') },
		})
	}
	if (tied.read) {
		findings.push({
			level: 'advisory',
			kind: 'unfinished',
			code: 'formula.order_tied',
			path: subject.element.path,
			message: `Evaluating this ${what} ${tiedText(world, tied.read)}, so it has no answer there. ${TIED_FIX} (${foundText(tied.read)}; 11 §2, §6, D498).`,
			sampling: { claim: 'defined', definition: tied.read.owner ?? id, inputs: tied.read.inputs, minimal: tied.read.minimal, found: tied.read.found, suggestion: suggestion(tied.read.inputs, 'More than one item comes first for these inputs.') },
		})
	}
	// 沒有樣本檢查到、或有樣本超過求值的上限：檢查沒有完成。同一個定義已經有求值失敗的反例時，「範圍」沒有樣本檢查到只是同一件事的另一面，不重複報。
	// 真的沒查完的先報：只是檢查到的太少的那一種算查完了（D529），不能蓋過它。
	const unfinished = ([['range', claims.range], ['defined', claims.defined]] as const).filter(([claim, verdict]) => verdict?.status === 'incomplete' && !(claim === 'range' && defined.status === 'counterexample'))
	const open = unsettled ?? tied.unsettled
	const incomplete = unfinished.find(([, verdict]) => !tooFew(verdict)) ?? (open === undefined ? unfinished[0] : undefined)
	if (incomplete) {
		const [claim, verdict] = incomplete as readonly ['range' | 'defined', Extract<ClaimVerdict, { status: 'incomplete'; reason: UnfinishedReason }>]
		findings.push({
			level: 'advisory',
			kind: 'checkIncomplete',
			code: 'formula.sampling_incomplete',
			path: subject.element.path,
			message: `Checking this ${what} ${claim === 'range' ? 'against its declared range' : 'for evaluation failures'} did not finish: ${unfinishedText(verdict)} (11 §6).`,
			sampling: { claim, definition: id, ...(verdict.counts ? { counts: verdict.counts } : {}), ...settledIf(tooFew(verdict)) },
		})
	}
	else if (open !== undefined) {
		findings.push({ level: 'advisory', kind: 'checkIncomplete', code: 'formula.sampling_incomplete', path: subject.element.path, message: `Whether evaluating this ${what} ${unsettled === undefined ? TIED_READ : ABSENT_READ} was not settled: ${open} (11 §6, D498).`, sampling: { claim: 'defined', definition: id } })
	}
	const branches: BranchVerdict[] = []
	if (hasIf(subject.kind === 'formula' ? subject.element.formula?.expression : subject.element.predicate?.predicate)) {
		const analyzed = analyzeExpressionBranches(handle, { limits: activeProofLimits() })
		cost += DEFAULT_EXPRESSION_SAMPLING.samples
		if (analyzed.success) {
			for (const branch of analyzed.branches) {
				if (branch.path[1] !== name) continue
				const pointer = compiled.locate(branch.path)?.pointer ?? subject.element.path
				branches.push({ path: pointer, branch: branch.branch, status: branch.status, ...(branch.status === 'unknown' ? { reason: branch.reason } : {}) })
				if (branch.status === 'unreachable') {
					findings.push({ level: 'advisory', kind: 'unfinished', code: 'formula.branch_unreachable', path: pointer, message: `No legal input reaches the ${branch.branch} branch of this if (proved by ${branch.method} analysis; 11 §6, D360).`, sampling: { claim: 'branch', definition: id } })
				}
				else if (branch.status === 'unknown') {
					findings.push({ level: 'advisory', kind: 'information', code: 'formula.branch_not_sampled', path: pointer, message: `Sampling did not reach the ${branch.branch} branch of this if, and the proof layer could not show it is unreachable (${branch.reason}; 11 §6, D360).`, sampling: { claim: 'branch', definition: id } })
				}
			}
		}
	}
	return { id, claims, branches, findings, cost }
}

/** 一條 Rule 的公式、Predicate 和性質的診斷；哪些要等、哪些不檢查由 `gate` 決定（沒有給時照數量的上限等到有結果）。已刪除的 Rule 不分析（建議性診斷不列，D252）。 */
export async function ruleSamplingFindings(world: ExpressionWorld, ruleId: string, gate: ClaimGate = claimGate('wait')): Promise<readonly SamplingFinding[]> {
	if (world.ruleDeleted(ruleId)) return []
	const subjects: readonly (WorldDefinition | WorldProperty)[] = [...world.definitionsOf(ruleId), ...world.propertiesOf(ruleId)]
	const findings: SamplingFinding[] = []
	for (const subject of subjects) {
		const look = gate.look(world, { kind: 'definition', id: subject.id }, { node: ruleId, path: subject.element.path })
		if (withoutResult(look)) continue
		if (look === 'skipped') {
			findings.push({ level: 'advisory', kind: 'checkIncomplete', code: 'formula.sampling_incomplete', path: subject.element.path, message: `${claimLimitText()}, so this one was not proved or sampled (11 §6).`, sampling: { claim: 'kind' in subject ? 'defined' : 'property', ...('kind' in subject ? { definition: subject.id } : { property: subject.id }), budgetExhausted: true } })
			continue
		}
		const sampled = await checkDefinition(world, subject.id)
		if (!sampled) continue
		findings.push(...sampled.findings)
	}
	return findings
}

/** 性質的 `assume` 另外編譯成一個 Predicate 時的名稱（不是 ID 衍生的名稱，所以不會撞名）。 */
const PROPERTY_ASSUME_NAME = 'propertyAssume'

/**
 * 性質的 `assume` 是不是證明了永遠不成立。bedrock 回報「這個性質檢查不到任何輸入」（`vacuous`）時不分原因：`assume` 永遠不成立、第二組輸入永遠超出名詞的範圍、
 * 求值永遠失敗。RFC 把它們分開：證明了 `assume` 永遠不成立是未完成（11 §7.4〔共識：D360〕）；第二組輸入超出範圍的樣本是捨棄，全部捨棄時是檢查沒有完成
 * （11 §6〔共識：D361〕）。所以這裡把 `assume` 單獨編譯成一個 Predicate，問證明層它是不是永遠為假；沒有寫 `assume`、或證不出來，都不算。
 * 回傳證得出時的方法和用掉的預算；沒有寫 `assume`、編譯不過時是 undefined（沒有問）。
 */
function assumeNeverHolds(stored: unknown, compile: TableOutputs['compile']): Readonly<{ method?: ExpressionProofMethod; cost: number }> | undefined {
	if (!isRecord(stored) || stored.assume === undefined) return undefined
	const compiled = compile({ predicates: { [PROPERTY_ASSUME_NAME]: stored.assume } })
	return compiled.result.valid ? provedNever(compiled.result.data, PROPERTY_ASSUME_NAME) : undefined
}

/** 一個 Predicate 是不是證明了永遠不成立：性質（{@link assumeNeverHolds}）和錨點（{@link sampleAnchor}）的 `assume` 用同一個證明。沒有證出來時沒有 `method`。 */
function provedNever(handle: ValidatedExpressionDefinition, predicate: string): Readonly<{ method?: ExpressionProofMethod; cost: number }> {
	const proof = proveClaim(handle, { kind: 'never', predicate })
	return { ...(proof.status === 'proved' ? { method: proof.method } : {}), cost: 1 }
}

/** 「證明了，但什麼都沒檢查到」的原因（{@link reachesHolds}）。 */
export const NOT_REACHED = 'no input was found that the check applies to: for the inputs that were tried, the values after the change are not valid (for example a ref of another list points to an item that was removed, or an identity is used twice), or evaluation fails'

const REACH_NAME = 'reachesHolds'

/**
 * 一個有 `followUp` 的性質有沒有輸入真的走得到 `holds`：把 `holds` 換成一定不成立，找得到反例就是有。
 *
 * bedrock 的性質證明了，只表示沒有反例。`followUp` 移除一筆、而每一組走得到的輸入都有別的清單的 ref 指到它時，那些輸入全部不算數，它照樣回報證明（packages/bedrock/docs/expression/README.md「`edit` 的做法」），
 * 所以筆數會變的改法（{@link resizedLists}）要另外確認。找不到不表示沒有，但是不能說證明了。
 */
export function reachesHolds(world: ExpressionWorld, closure: Closure, property: Readonly<{ assume?: unknown; followUp?: unknown; sourceOnly?: readonly string[] }>, compile: TableOutputs['compile'] = extra => compileDefinitions(world, closure, undefined, extra)): Readonly<{ found: boolean; cost: number }> {
	const { assume, followUp, sourceOnly = [] } = property
	const compiled = compile({ properties: { [REACH_NAME]: { ...(assume === undefined ? {} : { assume }), followUp, sourceOnly, holds: FALSE } } })
	if (!compiled.result.valid) return { found: false, cost: 0 }
	const result = checkClaimResult(compiled.result.data, { kind: 'property', property: REACH_NAME })
	return { found: result.status === 'counterexample', cost: 1 + ('counts' in result && result.counts ? result.counts.samples : 0) }
}

const ownCache = new WeakMap<ExpressionWorld, Map<string, DefinitionSampling | undefined>>()

/**
 * 別的定義自己的主張的結果，和它自己的主張算出來的一定相同：只拿它自己讀得到的內容（`claim-slice.ts`）再算。「那個定義自己會報，這裡不重複報」要用這個，不能在這個主張的內容上直接算
 * （{@link sampleDefinition}）：內容分不出來的元素在不同的主張裡換成的 ID 可能不同（`claim-labels.ts`），抽樣和證明也就可能不同，兩邊都以為對方會報時就沒有人報了。
 */
export function ownSampling(world: ExpressionWorld, id: string): DefinitionSampling | undefined {
	let results = ownCache.get(world)
	if (!results) ownCache.set(world, results = new Map())
	if (!results.has(id)) {
		const { job, labels } = claimJob(world, { kind: 'definition', id })
		results.set(id, labels.revert(sampleDefinition(claimWorld(job), labels.apply(id))))
	}
	return results.get(id)
}

/**
 * 沒有反例的性質（證明或抽樣通過）再看每一組輸入是不是都求得出值（D539）。`asked` 是主張 `{ kind: 'defined', property }` 的結果，前提相同；前提求不出值的輸入不算。
 * - 有一組求不出：檢查沒有完成。求得出的部分沒有反例，那一組沒有答案。
 * - 證不出、抽樣也沒有找到：證明降成抽樣通過（D360）；原本就是抽樣通過的，限定大小的說法拿掉，除非這一項也查到那個大小。
 * - 沒有查完：原本是證明時不能再說證明了；原本是抽樣通過的，檢查到的樣本都求得出值，照舊。
 */
function whereDefined(world: ExpressionWorld, held: Extract<ClaimVerdict, { status: 'proved' | 'sampled' }>, asked: ExpressionCheckResult | ProofFailure): ClaimVerdict {
	if (asked.status === 'counterexample') {
		const { inputs, followUp, ...more } = verdictOf(world, asked) as Extract<ClaimVerdict, { status: 'counterexample' }>
		return { status: 'incomplete', reason: 'undefined', why: undefinedText(world, asked.diagnostic, PROPERTY_PARTS), inputs, followUp, minimal: more.minimal, found: more.found, code: asked.diagnostic?.code ?? '', definition: asked.diagnostic && ownerOf(asked.diagnostic.path) }
	}
	if (asked.status === 'proved') return held
	if (neverReached(asked)) return { status: 'vacuous' }
	const valued = verdictOf(world, asked)
	if (held.status === 'sampled') {
		const { bounded, ...sampled } = held
		const size = valued.status === 'sampled' && valued.bounded && !valued.bounded.unreached ? valued.bounded.size : 0
		return bounded === undefined || size >= bounded.size ? held : { ...sampled, ...(size > 0 ? { bounded: { ...bounded, size } } : {}) }
	}
	return valued.status === 'incomplete' && !('method' in valued) ? { status: 'incomplete', reason: 'undefined', why: 'internal' in asked ? `the check failed with an internal error (${asked.internal})` : unfinishedText(valued as Unfinished) } : valued
}

/**
 * 讀到決策表輸出的性質（D542）：反例可能不是真的時（{@link confirmed}）是檢查沒有完成，`doubted` 是找到的求不出值不是真的，也一樣；沒有反例時，表沒有單一答案的輸入可能發生也是檢查沒有完成（{@link openInputs}），不能說證明了。
 * `settled` 是其他的輸入查完了、沒有反例：比 merge 新造成的矛盾時算查完了（D529）。
 */
function acrossTables(world: ExpressionWorld, tables: TableOutputs, verdict: ClaimVerdict, result: ExpressionCheckResult | ProofFailure, doubted: boolean, spend: (cost: number) => void): ClaimVerdict {
	if (verdict.status === 'counterexample' && result.status === 'counterexample') {
		const real = confirmed(world, tables, result)
		if ('why' in real) return { status: 'incomplete', reason: 'undecided', why: real.why }
		return tables.loose === undefined ? verdict : { status: 'counterexample', found: verdict.found, minimal: false, inputs: inputsBack(world, real.inputs), ...(real.followUp ? { followUp: inputsBack(world, real.followUp) } : {}) }
	}
	if (doubted) return { status: 'incomplete', reason: 'undecided', why: `${tables.loose}, so whether it always has a value was not settled` }
	const { why, cost } = openInputs(world, tables)
	spend(cost)
	if (why === undefined) return verdict
	const others = verdict.status !== 'incomplete' ? undefined : verdict.reason === 'undefined' || verdict.reason === 'undecided' ? verdict.why : verdict.reason === 'unreachable' || verdict.reason === 'unreached' ? NOT_REACHED : unfinishedText(verdict)
	return { status: 'incomplete', reason: 'undecided', why: others === undefined ? why : `${why}; and for the other inputs, ${others}`, ...settledIf(verdict.status !== 'incomplete' || verdict.reason === 'undefined' || tooFew(verdict)) }
}

/** 證不出前提永遠不成立，但合法的輸入不多、每一種都看過，沒有一種符合。 */
export const neverReached = (result: ExpressionCheckResult | ProofFailure): boolean => result.status === 'incomplete' && 'exhausted' in result && result.exhausted === true

/** 求不出值的地方在訊息裡叫什麼：`self` 是 `holds` 自己寫的運算，`change` 是 `followUp` 給一個名詞的運算式。 */
export type UndefinedParts = Readonly<{ self: string; change: (noun: string) => string }>
const PROPERTY_PARTS: UndefinedParts = { self: 'its holds', change: noun => `the followUp of ${noun}` }

/** 性質為什麼求不出值：在哪個公式、Predicate 或性質自己的哪一部分，和是哪一種。 */
/** `assume` 直接寫的除法求不出值（D540）：`found` 是一組除以 0 的輸入，`stopped` 是照原本的寫法先停在哪裡（{@link stoppedText}）；`unsettled` 是沒有查完的原因。 */
export type AssumeFailure = Readonly<{ found?: Readonly<{ inputs: SampledInputs; minimal: boolean; found: 'proof' | 'sample'; stopped?: string }>; unsettled?: string; cost: number }>
const CHECKED_INPUTS_NAME = 'checkedInputs'

/**
 * 性質或錨點的 `assume` 自己寫的除法，會不會有合法的輸入除以 0（D540）。那些輸入不算在前提裡，所以主張默默不看它們；公式這樣寫時會報（`formula.evaluation_failure`），這裡比照。沒有寫除數會變的除法時不問。
 * 問的是 bedrock 的主張 `divided`：引用的公式求不出值、讀到沒有的值都當成有值，所以寫的順序不影響結果。讀到決策表的輸出時照表算，和性質看同樣的輸入（D542，`tables`）。
 */
function assumeFailure(world: ExpressionWorld, assume: unknown, tables?: TableOutputs): AssumeFailure {
	if (!mayDivideByZero(assume)) return { cost: 0 }
	const predicates = { [PROPERTY_ASSUME_NAME]: assume, ...(tables ? { [CHECKED_INPUTS_NAME]: tables.inside } : {}) }
	const references: ExpressionReference[] = []
	walkPredicate(assume, '', { definition: PROPERTY_ASSUME_NAME, references })
	const compiled = tables ? tables.compile({ predicates }) : compileDefinitions(world, closureOf(world, [], references), undefined, { predicates })
	const loosened = tables && tooLarge(compiled) ? tables.loosened?.() : undefined
	if (loosened) return assumeFailure(world, assume, loosened)
	// 寫錯的 `assume` 是 validate 的 error；讀到的表寫不進去時，性質和錨點自己的主張已經說沒有查完。
	if (!compiled.result.valid) return { cost: 1 }
	const result = checkClaimResult(compiled.result.data, { kind: 'divided', predicate: PROPERTY_ASSUME_NAME, ...(tables ? { assume: CHECKED_INPUTS_NAME } : {}) })
	const cost = 1 + ('counts' in result && result.counts ? result.counts.samples : 0)
	if (result.status === 'counterexample') {
		// 輸出當成任何值時照表算一次：真的除以 0、而且是 `assume` 自己寫的除法才算（D542）。
		const real = tables?.judge?.({ assume: tables.inside, holds: assume }, completed(tables, result.inputs))
		if (tables?.judge && !(real?.outcome === 'failed' && real.code === 'DIVISION_BY_ZERO' && real.own)) return { cost, unsettled: `${tables.loose}, so the inputs found may not be real` }
		const at = real ? { inputs: real.inputs } : divisionAt(compiled, [PROPERTY_ASSUME_NAME], tables ? CHECKED_INPUTS_NAME : undefined, result.inputs)
		const { inputs } = at
		const unreachable = tables && unreachableStates(world, tables.closure, inputs)?.reason
		return unreachable === undefined ? { cost, found: { inputs: inputsBack(world, inputs), minimal: result.minimal && inputs === result.inputs, found: result.found, ...('stopped' in at && at.stopped ? { stopped: stoppedText(world, at.stopped, 'the assume itself') } : {}) } } : { cost, unsettled: unreachable }
	}
	const { unsettled } = unsettledBy(result, OTHER_THAN_DIVISION)
	if (unsettled !== undefined) return { cost, unsettled }
	// 沒有一組輸入要看（例如表的每一組輸入都沒有單一答案）時，性質和錨點自己的主張會說。
	return result.status !== 'incomplete' || (tables && 'reason' in result && result.reason === 'no-samples') ? { cost } : { cost, unsettled: 'internal' in result ? `the check failed with an internal error (${result.internal})` : result.reason === 'vacuous' ? 'no valid input was found' : unfinishedText(unfinishedOf(result)) }
}

/** {@link assumeFailure} 的診斷：`what` 是「這個性質」或「這個錨點」。 */
function assumeFailureFinding(world: ExpressionWorld, { found, unsettled }: AssumeFailure, what: 'property' | 'anchor', path: string, sampling: Pick<SamplingDetail, 'property' | 'definition'>): SamplingFinding | undefined {
	if (found) {
		return {
			level: 'advisory',
			kind: 'unfinished',
			code: `${what}.evaluation_failure`,
			path,
			message: `The assume of this ${what} has no answer for the legal inputs ${show(world, found.inputs)}: ${found.stopped ?? 'it divides by zero there'}. Such inputs are left out of the check without a word. ${DIVISION_FIX} (found by ${found.found === 'proof' ? 'the proof layer' : 'sampling'}; 11 §6, D540).`,
			sampling: { claim: 'defined', ...sampling, inputs: found.inputs, minimal: found.minimal, found: found.found },
		}
	}
	// `claim` 不能寫成性質或錨點自己的主張：merge 比新造成的矛盾時，會當成目標分支沒有查完那個主張。
	return unsettled === undefined ? undefined : { level: 'advisory', kind: 'checkIncomplete', code: `${what}.sampling_incomplete`, path, message: `Whether the assume of this ${what} has an answer for every legal input was not settled: ${unsettled} (11 §6, D540).`, sampling: { claim: 'defined', ...sampling } }
}

/** 把一組輸入的一個名詞換掉，用來找真的會除以 0 的輸入（{@link divisionAt}）。只換數值、boolean、清單和沒有給的值：Lifecycle 狀態換了可能走不到。 */
function nearby({ nouns }: ExpressionDefinition, inputs: ExpressionInputs): readonly ExpressionInputs[] {
	return Object.keys(inputs).flatMap((name) => {
		const type = nouns[name]?.type
		const values = type?.type === 'integer' || type?.type === 'decimal' ? ['0', '1', type.min, type.max] : type?.type === 'boolean' ? [true, false] : type?.type === 'list' ? [[]] : []
		return values.filter(value => value !== undefined && value !== inputs[name]).map(value => ({ ...inputs, [name]: value! }))
	})
}

/**
 * bedrock 的主張 `divided` 找到的輸入，照原本的寫法求值是不是真的除以 0（D540）：那個主張把求不出值的定義和沒有給的值都當成有值，所以求值可能先停在別的地方，`stopped` 是那裡為什麼求不出值。
 * 先停在別的地方時，換掉一個名詞試試看有沒有真的會除以 0、也符合前提的輸入。`asked` 是一定都要求值的 Predicate，有一個是自己的除法除以 0 就算。
 */
export function divisionAt({ result, definition }: CompiledExpressions, asked: readonly string[], assume: string | undefined, found: ExpressionInputs): Readonly<{ inputs: ExpressionInputs; stopped?: ExpressionDiagnostic | 'unknown' }> {
	if (!result.valid) return { inputs: found, stopped: 'unknown' }
	const at = (inputs: ExpressionInputs): ExpressionDiagnostic | 'divides' | 'unknown' => {
		const evaluated = evaluateExpression(result.data, inputs, { formulas: [], predicates: [...asked, ...(assume === undefined ? [] : [assume])] })
		if (!evaluated.success) return 'unknown'
		const premise = assume === undefined ? undefined : evaluated.predicates[assume]
		if (premise && !(premise.status === 'value' && premise.value)) return 'unknown'
		const failures = asked.flatMap((name) => {
			const item = evaluated.predicates[name]
			return item?.status === 'failed' ? [{ name, diagnostic: item.diagnostic }] : []
		})
		return failures.some(({ name, diagnostic: { code, path } }) => code === 'DIVISION_BY_ZERO' && path[0] === 'predicates' && path[1] === name) ? 'divides' : failures[0]?.diagnostic ?? 'unknown'
	}
	const stopped = at(found)
	if (stopped === 'divides') return { inputs: found }
	const real = nearby(definition, found).find(inputs => at(inputs) === 'divides')
	return real ? { inputs: real } : { inputs: found, stopped }
}

/** 求值先停在別的地方時（{@link divisionAt} 的 `stopped`）的說法：那個值有了之後才可能除以 0。 */
export const stoppedText = (world: ExpressionWorld, stopped: ExpressionDiagnostic | 'unknown', self: string): string =>
	`evaluation stops before the division, because ${stopped === 'unknown' ? 'something else has no value there' : undefinedText(world, stopped, { self, change: () => self })}; only once that has a value can a division written here divide by zero`

export function undefinedText(world: ExpressionWorld, diagnostic: ExpressionDiagnostic | undefined, { self, change }: UndefinedParts): string {
	if (!diagnostic) return 'evaluation fails there'
	const keyOf = (item: unknown) => {
		const id = typeof item === 'string' ? lifecycleElementIdOfName(item) : undefined
		return id === undefined ? undefined : world.keyOf(id) ?? id
	}
	const [section, name, part, noun] = diagnostic.path
	const definition = section === 'formulas' || section === 'predicates' ? keyOf(name) : undefined
	const what = definition !== undefined ? `the ${section === 'formulas' ? 'formula' : 'Predicate'} ${definition}` : part === 'followUp' && keyOf(noun) !== undefined ? change(keyOf(noun)!) : self
	switch (diagnostic.code) {
		case 'DIVISION_BY_ZERO': return `${what} divides by zero`
		case 'RESULT_OUT_OF_RANGE': return `${what} is outside its declared range`
		case 'ORDER_TIED': return `${what} ${TIED_READ}`
		case 'VALUE_ABSENT': return `${what} ${absentText(absentAt(world, diagnostic))}`
		// 沿只屬於這一次呼叫的參數的 ref 讀（D518 (3)）；別的 ref 指不到時那組輸入不算數。
		case 'INPUT_INVALID': return `${what} reads an item that the outcome removes, through a ref of a param`
		default: return `evaluating ${what} fails`
	}
}

/** 這個公式或 Predicate 自己也報了求不出值（除以 0、超出範圍、沒有的值、並列）。 */
const UNDEFINED_CODES: readonly string[] = ['formula.evaluation_failure', 'formula.result_out_of_range', 'formula.value_absent', 'formula.order_tied']
const reportsUndefined = (world: ExpressionWorld, id: string): boolean => ownSampling(world, id)?.findings.some(finding => UNDEFINED_CODES.includes(finding.code)) ?? false

function propertyFinding(world: ExpressionWorld, property: WorldProperty, verdict: ClaimVerdict): SamplingFinding | undefined {
	const at = property.element.path
	if (verdict.status === 'counterexample') {
		return {
			level: 'advisory',
			kind: 'knownContradiction',
			code: 'property.counterexample',
			path: at,
			message: `This property does not hold for ${show(world, verdict.inputs)}${verdict.followUp ? ` with the follow-up inputs ${show(world, verdict.followUp)}` : ''} (found by ${verdict.found === 'proof' ? 'the proof layer' : 'sampling'}; 11 §6, D361).`,
			sampling: { claim: 'property', property: property.id, inputs: verdict.inputs, ...(verdict.followUp ? { followUp: verdict.followUp } : {}), minimal: verdict.minimal, found: verdict.found, suggestion: suggestion(verdict.inputs, 'These inputs break the property.') },
		}
	}
	if (verdict.status === 'vacuous')
		return { level: 'advisory', kind: 'unfinished', code: 'property.vacuous', path: at, message: `The assume of this property never holds for a legal input, so the property checks nothing (${neverBy(verdict.method)}; 11 §6, D360).`, sampling: { claim: 'property', property: property.id } }
	if (verdict.status === 'incomplete' && verdict.reason === 'unreachable')
		return { level: 'advisory', kind: 'checkIncomplete', code: 'property.sampling_incomplete', path: at, message: `No legal input reaches the holds of this property: its follow-up inputs are always out of range, or evaluation always fails (proved by ${PROOF_METHOD[verdict.method]}), so every sample would be discarded and the check did not finish (11 §6, D361).`, sampling: { claim: 'property', property: property.id } }
	if (verdict.status === 'incomplete' && verdict.reason === 'unreached')
		return { level: 'advisory', kind: 'checkIncomplete', code: 'property.sampling_incomplete', path: at, message: `No counterexample of this property exists, but ${NOT_REACHED}; so the check did not finish (11 §6, D361).`, sampling: { claim: 'property', property: property.id } }
	if (verdict.status === 'incomplete' && verdict.reason === 'undecided')
		return { level: 'advisory', kind: 'checkIncomplete', code: 'property.sampling_incomplete', path: at, message: `${verdict.settled ? 'No counterexample of this property was found where the decision tables it reads have an answer, but the check did not finish' : 'Checking this property did not finish'}: ${verdict.why} (11 §6, D542).`, sampling: { claim: 'property', property: property.id, ...settledIf(verdict.settled === true) } }
	if (verdict.status === 'incomplete' && verdict.reason === 'undefined') {
		const { inputs, followUp, minimal, found } = verdict
		const where = inputs === undefined ? '' : ` for ${show(world, inputs)}${followUp ? ` with the follow-up inputs ${show(world, followUp)}` : ''}`
		return {
			level: 'advisory',
			kind: 'checkIncomplete',
			code: 'property.sampling_incomplete',
			path: at,
			message: inputs === undefined
				? `No counterexample of this property was found where it has a value, but whether it has one for every legal input was not settled: ${verdict.why} (11 §6, D539).`
				: `No counterexample of this property was found where it has a value, but it has none${where}: ${verdict.why}${verdict.definition !== undefined && reportsUndefined(world, verdict.definition) ? ', which is reported on its own. So the check did not finish' : '. So the check did not finish. Leave such inputs out with assume when the property is not about them, or give the calculation a value there'} (11 §6, D539).`,
			// 求得出的部分查完了、沒有反例：比 merge 新造成的矛盾時算查完了，和以前標成證明、抽樣通過時相同（D529、D539）。
			sampling: { claim: 'property', property: property.id, ...(inputs === undefined ? {} : { inputs, ...(followUp ? { followUp } : {}), minimal, found }), settled: true },
		}
	}
	if (verdict.status === 'incomplete')
		return { level: 'advisory', kind: 'checkIncomplete', code: 'property.sampling_incomplete', path: at, message: `Checking this property did not finish: ${unfinishedText(verdict)} (11 §6, D361).`, sampling: { claim: 'property', property: property.id, ...(verdict.counts ? { counts: verdict.counts } : {}), ...settledIf(tooFew(verdict)) } }
	return undefined
}

/** 診斷的位置指到的公式或 Predicate（ID）；不是 ID 衍生的名稱時是 undefined。 */
function ownerOf([section, name]: readonly (string | number)[]): string | undefined {
	return (section === 'formulas' || section === 'predicates') && typeof name === 'string' ? lifecycleElementIdOfName(name) : undefined
}

/** 另外問的兩種求不出值（D498 (1)、(2)）：讀到沒有的值，和並列而順序會影響結果（取第一筆、取前幾筆、結果有順序的清單公式）。`code` 是 `bedrock/expression` 的診斷碼，`claim` 是問它的主張，`finding` 是公式和 Predicate 的提醒。 */
export type FailureKind = 'absent' | 'tied'
const QUESTIONS = Object.freeze({
	absent: { code: 'VALUE_ABSENT', claim: 'given', finding: 'formula.value_absent' },
	tied: { code: 'ORDER_TIED', claim: 'settled', finding: 'formula.order_tied' },
} as const)
export const TIED_READ = 'has items that tie where their order changes the result'
export const TIED_FIX = 'Say which comes first: add to orderBy until none of them tie (an identity field as the last entry always does)'
/** 除以 0 怎麼改。 */
export const DIVISION_FIX = 'Say what happens when the divisor is 0: test it first (all, any and if stop at the part that decides), and take the answer from the requirement'
export const ABSENT_READ = 'uses a value that is not given'
/** 問自己寫的除法時（D540），擋在前面、讓不開的失敗。 */
export const OTHER_THAN_DIVISION = 'a list or text that it reads is longer than its type allows'
const ABSENT_FIX = 'Ask with isPresent before using an optional value and say what happens without it, or filter such items out with where; give a default with coalesce only if the requirement states one'
/** 取第一筆而沒有一筆符合時再篩也沒有用，另外說怎麼改。 */
export const absentFix = (value: MissingValue): string => value.unmatched === undefined ? ABSENT_FIX : 'Say what the result is when no item matches: ask with isPresent first; give a default with coalesce only if the requirement states one'

/** 求不出值的那個定義自己也報（`formula.value_absent`、`formula.order_tied`）：引用它的不重複報。 */
export function reportsFailure(world: ExpressionWorld, kind: FailureKind, owner: string): boolean {
	return ownSampling(world, owner)?.findings.some(finding => finding.code === QUESTIONS[kind].finding) ?? false
}

/** 讀到沒有的值的一組輸入：`owner` 是讀到它的別的定義（自己讀到時沒有），`missing` 是沒有給的名詞或欄位，`unmatched` 是取第一筆時一筆符合的都沒有的清單。 */
export type AbsentRead = Readonly<{ inputs: SampledInputs; minimal: boolean; found: 'proof' | 'sample'; owner?: string } & MissingValue>
/** 沒有的是什麼。 */
export type MissingValue = Readonly<{ missing?: string; unmatched?: string }>
/** `unsettled`：沒有找到，但別的失敗擋著，不能說沒有。`reported`：找到的在引用的定義裡，那個定義自己會報。 */
export type AbsentReadResult = Readonly<{ read?: AbsentRead; unsettled?: string; reported?: true }>
const NOTHING_READ: AbsentReadResult = {}

/**
 * 會不會讀到沒有的值（D498 (1)）：`ask` 問 bedrock 的主張 `given`，`own` 是只問自己直接讀到的。求值停在先讀到的那一個：在引用的定義裡、那個定義自己也報時不重複報，改問自己直接讀到的，
 * 才不會因為寫在引用後面就漏掉。`self` 是被問的定義（性質和錨點沒有）；`direct` 是它自己的運算式讀不讀得到可以不給的東西（{@link readsOptional}）：讀不到時只可能在引用的定義裡，
 * 那個定義自己會報（包括沒有查完）。
 */
export function absentRead(world: ExpressionWorld, self: string | undefined, direct: boolean, ask: (own: boolean) => ExpressionCheckResult | ProofFailure): AbsentReadResult {
	return failedRead(world, 'absent', self, direct, ask)
}

/** {@link absentRead}，也問並列（`tied`）：`ask` 問的是那一種的主張。 */
function failedRead(world: ExpressionWorld, kind: FailureKind, self: string | undefined, direct: boolean, ask: (own: boolean) => ExpressionCheckResult | ProofFailure): AbsentReadResult {
	let reported: Pick<AbsentReadResult, 'reported'> = {}
	for (const own of direct ? [false, true] : [false]) {
		const result = ask(own)
		if (result.status !== 'counterexample') return direct ? { ...unsettledBy(result), ...reported } : NOTHING_READ
		const { owner, ...place } = absentAt(world, result.diagnostic)
		const elsewhere = owner !== undefined && owner !== self
		if (!own && elsewhere && reportsFailure(world, kind, owner)) {
			reported = { reported: true }
			continue
		}
		return { read: { inputs: inputsBack(world, result.inputs), minimal: result.minimal, found: result.found, ...(elsewhere ? { owner } : {}), ...place } }
	}
	return reported
}

/** 沒有的值和並列：已經找到其中一種（或引用的定義會報）時，另一種的「問不出來」拿掉。 */
function settledTogether(absent: AbsentReadResult, tied: AbsentReadResult): readonly [AbsentReadResult, AbsentReadResult] {
	const without = (result: AbsentReadResult, other: AbsentReadResult) => !result.read && (other.read || other.reported) ? NOTHING_READ : result
	return [without(absent, tied), without(tied, absent)]
}

/**
 * 這些運算式自己直接讀得到沒有值的東西：可以不給的名詞和欄位、可以沒有值的公式，或寫了 `{ absent: true }`。引用的定義裡面的不算。沿 ref 讀別的 list、讀 `record` 裡面的欄位時當成讀得到。
 */
export function readsOptional(world: ExpressionWorld, parts: Readonly<{ expression?: unknown; predicate?: unknown; property?: unknown }>): boolean {
	if (mayLackValue(parts)) return true
	const references: ExpressionReference[] = []
	const context = { definition: '', references }
	walkNode(parts.expression, '', context)
	walkPredicate(parts.predicate, '', context)
	walkProperty(parts.property, '', context)
	// `record` 裡面可以不給的欄位也算（D498 (3)）：整筆放進別的地方時讀得到。
	const optional = (type: unknown): boolean => isRecord(type) && (mayLack(type) || (typeof type.noun === 'string' && optional(world.noun(type.noun)?.type)) || (type.type === 'record' && Array.isArray(type.fields) && type.fields.some(field => isRecord(field) && optional(field.type))))
	return references.some(({ path, kind, target, list, items, via }) => {
		// `followUp`、`set` 改的名詞是寫，不是讀。
		if (/^\/followUp\/[^/]+$/u.test(path)) return false
		if (kind === 'noun') return optional(world.noun(target)?.type)
		if (kind === 'formula') return optional(world.definition(target)?.element.formula?.type)
		if (kind !== 'field') return false
		// `items`：`record` 名詞裡面的清單的一筆（D508）。
		const step = list === undefined && items === undefined ? undefined : valuePath(itemStart(list ?? items!, worldTypes(world)), [target], id => world.noun(id)?.type)[0]
		return via !== undefined || optional(step?.field?.type)
	})
}

/** 讀到沒有的值的診斷：在哪個公式或 Predicate 裡（ID；性質、錨點和 `effect` 自己的運算式沒有），沒有給的是哪個名詞或欄位。 */
export function absentAt(world: ExpressionWorld, diagnostic: ExpressionDiagnostic | undefined): Readonly<{ owner?: string } & MissingValue> {
	const owner = diagnostic ? ownerOf(diagnostic.path) : undefined
	const name = absentName(world, diagnostic?.absent)
	return { ...(owner === undefined ? {} : { owner }), ...(name === undefined ? {} : 'first' in diagnostic!.absent! ? { unmatched: name } : { missing: name }) }
}

/** 證不出、也沒有找到，而別的失敗（除以 0、超出宣告的範圍）讓一部分輸入看不出來時，不能說沒有讀到。只是證不出、樣本都檢查到時不算（D360）。 */
export function unsettledBy(result: Exclude<ExpressionCheckResult | ProofFailure, { status: 'counterexample' }>, example = 'a division by zero, or a value outside its declared range'): Pick<AbsentReadResult, 'unsettled'> {
	const failed = 'counts' in result ? result.counts?.failed ?? 0 : 0
	if ('internal' in result) return { unsettled: `the check failed with an internal error (${result.internal})` }
	const other = 'proof' in result && result.proof?.reason === 'unconfirmed'
	if (failed === 0 && !other) return NOTHING_READ
	return { unsettled: `evaluation fails for another reason (for example ${example})${failed > 0 ? ` on ${failed} sample(s)` : ''}, and nothing is known about the inputs where that happens first; fix that failure and check again` }
}

/** 沒有給的是哪個名詞或欄位（`key`）：`<名詞>`、`<list>.<欄位>`，或自己寫成沒有值的公式；`record` 裡面的寫完整的路徑（`response.status`，D498 (3)）。取第一筆時一筆符合的都沒有的是那份清單。 */
function absentName(world: ExpressionWorld, source: ExpressionAbsentSource | undefined): string | undefined {
	const keyOf = (name: string): string => {
		const id = lifecycleElementIdOfName(name)
		return (id === undefined ? undefined : world.keyOf(id) ?? id) ?? name
	}
	if (!source) return undefined
	// `record` 裡面的清單的一筆（D508）：從名詞開始寫完整的路徑。
	const read = 'list' in source ? source.list : 'first' in source ? source.first : undefined
	const list = typeof read === 'string' ? { noun: read, follow: [] } : read
	const start = 'formula' in source ? source.formula : 'noun' in source ? source.noun : 'formula' in list! ? list.formula : list!.noun
	const steps = [...(list && 'follow' in list ? list.follow : []), ...('list' in source ? [source.field] : []), ...('first' in source ? [] : source.follow ?? [])]
	return [keyOf(start), ...steps.map((step) => {
		const id = lifecycleElementIdOfName(step)
		return (id === undefined ? undefined : world.fieldOf(id)?.key) ?? step
	})].join('.')
}

/** 訊息裡的說法和診斷的 `missing`。 */
export const absentText = ({ missing, unmatched }: MissingValue): string => unmatched !== undefined ? `needs the first item of ${unmatched} when no item matches` : missing === undefined ? ABSENT_READ : `${ABSENT_READ} (${missing})`
export const missingOf = ({ missing, unmatched }: MissingValue): MissingValue => ({ ...(missing === undefined ? {} : { missing }), ...(unmatched === undefined ? {} : { unmatched }) })
const tiedText = (world: ExpressionWorld, read: AbsentRead): string => `${TIED_READ}, for the legal inputs ${show(world, read.inputs)}${read.owner === undefined ? '' : ` (in ${read.owner})`}`
const foundText = (read: AbsentRead): string => `found by ${read.found === 'proof' ? 'the proof layer' : 'sampling'}`

const definitionOf = (path: readonly (string | number)[]): Readonly<{ definition?: string }> => {
	const definition = ownerOf(path)
	return definition === undefined ? {} : { definition }
}

/** 「求值不失敗」的反例是哪一種失敗、失敗在哪裡（再求值一次）。 */
function failureOf(handle: ValidatedExpressionDefinition, subject: WorldDefinition, inputs: ExpressionInputs): ExpressionDiagnostic | undefined {
	const name = lifecycleCompiledName(subject.id)
	const evaluated = evaluateExpression(handle, inputs, subject.kind === 'formula' ? { formulas: [name], predicates: [] } : { formulas: [], predicates: [name] })
	const item = !evaluated.success ? undefined : subject.kind === 'formula' ? evaluated.formulas[name] : evaluated.predicates[name]
	return item?.status === 'failed' ? item.diagnostic : undefined
}

const ID = /[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gu

/** 清單公式超出範圍的原因：`limit` 是負的、超過 `maxItems`、識別值重複，或哪一個欄位超出範圍；其他公式只有一種，不另外寫。 */
function listReason(world: ExpressionWorld, subject: WorldDefinition, failed: ExpressionDiagnostic | undefined): string {
	const type = subject.element.formula && formulaValueType(world, subject.element.formula)
	return type?.type === 'list' && failed?.code === 'RESULT_OUT_OF_RANGE' && ownerOf(failed.path) === subject.id ? `: ${shownMessage(world, failed.message).replaceAll(ID, id => world.fieldOf(id)?.key ?? world.keyOf(id) ?? id)}` : ''
}

/**
 * 「求值不失敗」的反例的診斷。超出宣告的範圍歸屬那個公式（D314、D355 第 3 點）：那個公式自己的「範圍」主張已經有反例時不重複報（它所在的 Rule 會報），
 * 否則報在發現它的定義上、註明歸屬。除以 0 是未完成；失敗在依賴的定義裡、而且那個定義自己也找到時同樣不重複報。讀到沒有的值另外報（{@link absentRead}）。
 */
function failureFinding(world: ExpressionWorld, subject: WorldDefinition, verdict: Extract<ClaimVerdict, { status: 'counterexample' }>, ownRange: ClaimVerdict | undefined, why = ''): SamplingFinding | undefined {
	const what = subject.kind === 'formula' ? 'formula' : 'predicate'
	const owner = verdict.cause?.definition ?? subject.id
	const elsewhere = owner !== subject.id
	const base = { definition: owner, inputs: verdict.inputs, minimal: verdict.minimal, found: verdict.found } as const
	const how = `found by ${verdict.found === 'proof' ? 'the proof layer' : 'sampling'}`
	if (verdict.cause?.code === 'RESULT_OUT_OF_RANGE') {
		const range = elsewhere ? ownSampling(world, owner)?.claims.range : ownRange
		if (range?.status === 'counterexample') return undefined
		return {
			level: 'advisory',
			kind: 'knownContradiction',
			code: 'formula.result_out_of_range',
			path: subject.element.path,
			message: `Evaluating this ${what} with ${show(world, verdict.inputs)} puts ${elsewhere ? `the formula ${owner}` : 'it'} outside its declared range${why} (${how}; 11 §6, D314).`,
			sampling: { claim: 'defined', ...base, suggestion: suggestion(verdict.inputs, 'These inputs put a formula outside its declared range.') },
		}
	}
	if (elsewhere) {
		const theirs = ownSampling(world, owner)?.claims.defined
		if (theirs?.status === 'counterexample' && theirs.cause?.code === verdict.cause?.code && (theirs.cause?.definition ?? owner) === owner) return undefined
	}
	return {
		level: 'advisory',
		kind: 'unfinished',
		code: 'formula.evaluation_failure',
		path: subject.element.path,
		message: `Evaluating this ${what} fails for the legal inputs ${show(world, verdict.inputs)}${verdict.cause ? ` (${verdict.cause.code}${elsewhere ? ` in ${owner}` : ''})` : ''} (${how}; 11 §6).`,
		sampling: { claim: 'defined', ...base, suggestion: suggestion(verdict.inputs, 'Evaluation fails for these inputs.') },
	}
}

function verdictOf(world: ExpressionWorld, result: ExpressionCheckResult | ProofFailure): ClaimVerdict {
	switch (result.status) {
		case 'proved': return { status: 'proved', method: result.method }
		case 'sampled': return { status: 'sampled', proof: result.proof.reason, counts: result.counts, ...(result.distinct === undefined ? {} : { distinct: result.distinct }), ...(result.exhausted ? { exhausted: true } : {}), ...(result.bounded ? { bounded: result.bounded } : {}) }
		case 'counterexample': return { status: 'counterexample', found: result.found, inputs: inputsBack(world, result.inputs), ...(result.followUp ? { followUp: inputsBack(world, result.followUp) } : {}), minimal: result.minimal }
		case 'incomplete':
			if (result.reason === 'vacuous') return { status: 'vacuous', method: result.method }
			return { status: 'incomplete', ...unfinishedOf(result) }
	}
}

function suggestion(values: SampledInputs, note: string): SuggestedExampleRow {
	return { values, reason: 'counterexample', note }
}

/** 沒有檢查完的主張給訊息用的部分（不分 validate 和覆蓋的哪一種結果）。 */
export type Unfinished = Readonly<{ reason: UnfinishedReason; proof?: ExpressionProofIncompleteReason; counts?: ExpressionSampleCounts; distinct?: number; bounded?: ExpressionBounded }>

export function unfinishedOf(result: Readonly<{ reason: UnfinishedReason; proof?: Readonly<{ reason: ExpressionProofIncompleteReason }>; counts?: ExpressionSampleCounts; distinct?: number; bounded?: ExpressionBounded }>): Unfinished {
	const { reason, proof, counts, distinct, bounded } = result
	return { reason, ...(proof ? { proof: proof.reason } : {}), ...(counts ? { counts } : {}), ...(distinct === undefined ? {} : { distinct }), ...(bounded ? { bounded } : {}) }
}

/** 檢查到符合前提的輸入、沒有反例，只是太少（D526）：報檢查沒有完成，但是比 merge 新造成的矛盾時算查完了（D529）。一個都沒檢查到的不算。 */
export const tooFew = (result: object | undefined): boolean => result !== undefined && 'reason' in result && result.reason === 'few-samples'

export const settledIf = (settled: boolean): Readonly<{ settled?: true }> => settled ? { settled } : {}

const UNFINISHED: Readonly<Record<Exclude<UnfinishedReason, 'few-samples'>, string>> = {
	'invalid': 'the claim could not be checked',
	'no-samples': 'no sample reached the claim',
	'limit': 'some samples exceeded the evaluation limits',
	// 上限固定，不看時間，同一份定義每次停在同一個地方（D497）。
	'budget': 'matching the patterns used up the step budget before every sample was checked',
}

/** 為什麼沒有檢查完（D526）：抽樣的情況，和證明為什麼沒有成功，作者才知道要改哪裡。小寫開頭、沒有句點，接在訊息裡。 */
export function unfinishedText({ reason, proof, counts, distinct = 0, bounded }: Unfinished): string {
	const sampled = reason === 'few-samples'
		? `only ${distinct} different valid ${distinct === 1 ? 'input that reaches' : 'inputs that reach'} the claim ${distinct === 1 ? 'was' : 'were'} found and at least ${MIN_CHECKED_SAMPLES} are needed, and it is not known whether there are others`
		: UNFINISHED[reason]
	return `${sampled}${countsText(counts)}${proof ? `; there is no proof either because ${NOT_PROVED[proof]}` : ''}${bounded?.unreached ? `. ${boundedText(bounded, '')}`.replace(/\.$/u, '') : ''}`
}

function countsText(counts: ExpressionSampleCounts | undefined): string {
	return counts ? ` (${counts.samples} samples: ${counts.checked} checked, ${counts.unmet} outside the assume, ${counts.discarded} discarded, ${counts.failed} failed, ${counts.limited} over the limits)` : ''
}

/** 抽樣通過的主張檢查到幾個樣本：只有幾種不同的輸入、或符合前提的輸入本來就只有這幾種時寫明，看得出證據多強（D526）。 */
export function sampledOn({ counts, distinct, exhausted }: Readonly<{ counts: ExpressionSampleCounts; distinct?: number; exhausted?: true }>): string {
	const notes = [...(distinct === undefined ? [] : [`only ${distinct} different`]), ...(exhausted ? ['no other input reaches the claim'] : [])]
	return `${counts.checked} of ${counts.samples} random valid input(s)${notes.length > 0 ? ` (${notes.join('; ')})` : ''}`
}

function hasIf(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(hasIf)
	if (!isRecord(value)) return false
	return value.op === 'if' || Object.values(value).some(hasIf)
}

// ---- invariant 錨點在 assume 下的抽樣（11 §6「抽樣和 `assume`」〔共識：D368〕）----

/**
 * 一筆寫了 `assume` 的 invariant 錨點的抽樣結果：只在滿足 `assume` 的樣本上看連到的 Predicate。Predicate 只抽樣，不證明：模型不含資料（D263），
 * `assume` 是作者對「在這個狀態下的資料」的假設，結果的層級最多是抽樣通過（D368）。沒有樣本檢查到 Predicate 時，另外看 `assume` 是不是證明了永遠不成立（D579 (4)）。
 * - `passed`：滿足 `assume` 的樣本夠多（D526），Predicate 都成立；`counterexample`：有樣本滿足 `assume` 而 Predicate 不成立（已知矛盾）；
 * - `vacuous`：證明了沒有合法的輸入滿足 `assume`（`method`），或合法的輸入不多、每一種都看過（沒有 `method`，和性質相同）：前提永遠不成立，是未完成，不算依據（D579 (4)）；
 * - `unmet`：沒有任何樣本滿足 `assume`，但沒有證明（全部捨棄，層級維持例子一致，另外列一筆資訊）；
 * - `incomplete`：滿足 `assume` 的樣本太少、都求不出 Predicate，或超過求值的上限（檢查沒有完成）；原因在 `unfinished`。
 */
export type AnchorSamplingVerdict =
	| Readonly<{ status: 'passed'; counts: ExpressionSampleCounts; distinct?: number; exhausted?: true }>
	| Readonly<{ status: 'counterexample'; inputs: SampledInputs; minimal: boolean; counts: ExpressionSampleCounts }>
	| Readonly<{ status: 'vacuous'; method?: ExpressionProofMethod }>
	| Readonly<{ status: 'unmet'; counts: ExpressionSampleCounts }>
	| Readonly<{ status: 'incomplete'; unfinished: Unfinished }>
	/** 讀到的決策表輸出在有的輸入上求不出，或找到的反例可能不是真的（D542）。 */
	| Readonly<{ status: 'incomplete'; undecided: string; settled?: true }>

/** `absent`、`tied`：`assume` 本身會不會讀到沒有的值、會不會並列（D498 (1)、(2)）；`failing`：它自己寫的除法求不求得出值（D540）。 */
export type AnchorSampling = Readonly<{ predicate: string; verdict: AnchorSamplingVerdict; absent: AbsentReadResult; tied: AbsentReadResult; failing: AssumeFailure; cost: number }>

const anchorCache = new WeakMap<ExpressionWorld, Map<string, AnchorSampling | null>>()

/**
 * 一條 Rule 的第 `index` 筆錨點在 `assume` 下的抽樣（每個 Workspace 快取）。錨點不是連到現存 Predicate 的 invariant、沒有寫 `assume`、或 `assume` 和
 * Predicate 編譯不過時是 `undefined`（編譯的錯誤是 validate 的 error，見 `compileAnchorAssume`）。種子是編譯後的定義（Predicate 的閉包加上 `assume`），
 * 所以改 `key`、把錨點換位置都不改變結果（D328、D337）。
 */
export async function sampleAnchor(world: ExpressionWorld, ruleId: string, index: number, lifecycles: () => LifecycleDomainResolver): Promise<AnchorSampling | undefined> {
	let results = anchorCache.get(world)
	if (!results) anchorCache.set(world, results = new Map())
	const key = `${ruleId}/${index}`
	if (results.has(key)) return results.get(key) ?? undefined
	const result = await computeAnchor(world, ruleId, index, lifecycles)
	results.set(key, result ?? null)
	return result
}

/** {@link sampleAnchor} 的結果，在執行主張的地方算（{@link checkDefinition}）。沒有寫 `assume` 的錨點沒有這個主張。 */
export async function checkAnchor(world: ExpressionWorld, ruleId: string, index: number): Promise<AnchorSampling | undefined> {
	const key = `${ruleId}/${index}`
	const known = anchorCache.get(world)
	if (known?.has(key)) return known.get(key) ?? undefined
	const anchor = anchorsOf(world.rule(ruleId)?.data ?? {})[index]
	if (anchor?.kind !== 'invariant' || anchor.assume === undefined) return undefined
	const result = await runClaim<AnchorSampling | undefined>(world, { kind: 'anchor', rule: ruleId, index })
	let results = anchorCache.get(world)
	if (!results) anchorCache.set(world, results = new Map())
	results.set(key, result ?? null)
	return result
}

async function computeAnchor(world: ExpressionWorld, ruleId: string, index: number, lifecycles: () => LifecycleDomainResolver): Promise<AnchorSampling | undefined> {
	const rule = world.rule(ruleId)
	const anchor = rule && anchorsOf(rule.data)[index]
	if (!anchor || anchor.kind !== 'invariant' || anchor.predicate === undefined || anchor.assume === undefined) return undefined
	const target = world.definition(anchor.predicate)
	if (target?.kind !== 'predicate' || target.deleted) return undefined
	const written = compileAnchorAssume(world, ruleId, anchor.predicate, anchor.assume, `/anchors/${index}/assume`)
	if (!written.handle) return undefined
	// 讀到決策表的輸出時照表算（D542），和性質相同。
	const asked = { assume: anchor.assume, holds: { predicate: anchor.predicate } }
	const compileAssume = (tables: TableOutputs | undefined) => tables?.compile({ predicates: { [ANCHOR_ASSUME_NAME]: tables.property.assume ?? TRUE } })
	let tables = readsOutputs(world, storedReferences(asked)) ? await tableOutputs(world, asked, anchor.predicate, lifecycles()) : undefined
	let compiled = compileAssume(tables)
	if (compiled && tooLarge(compiled) && tables?.loosened) compiled = compileAssume(tables = tables.loosened())
	if (compiled && !compiled.result.valid) return { predicate: anchor.predicate, verdict: { status: 'incomplete', undecided: `the check with the decision tables it reads does not compile (${compiled.result.diagnostics[0]?.code ?? 'unknown'})` }, absent: NOTHING_READ, tied: NOTHING_READ, failing: { cost: 0 }, cost: 1 }
	const { handle, definition } = compiled?.result.valid ? { handle: compiled.result.data, definition: compiled.definition } : { ...written, handle: written.handle }
	const result = sampleExpression(handle, { kind: 'always', predicate: lifecycleCompiledName(anchor.predicate), assume: ANCHOR_ASSUME_NAME }, { limits: activeProofLimits() })
	let cost = 1 + ('counts' in result && result.counts ? result.counts.samples : 0)
	const real = tables && result.status === 'counterexample' ? confirmed(world, tables, result) : undefined
	// 有樣本檢查到 Predicate 時 `assume` 成立過，不必問。
	const never = result.status === 'incomplete' && !(result.counts && result.counts.checked > 0) ? provedNever(handle, ANCHOR_ASSUME_NAME) : undefined
	if (never) cost += never.cost
	const sampled: AnchorSamplingVerdict = never?.method !== undefined ? { status: 'vacuous', method: never.method } : result.status === 'incomplete' && neverReached(result) ? { status: 'vacuous' } : result.status === 'passed'
		? { status: 'passed', counts: result.counts, ...(result.distinct === undefined ? {} : { distinct: result.distinct }), ...(result.exhausted ? { exhausted: true } : {}) }
		: result.status === 'counterexample'
			? { status: 'counterexample', inputs: inputsBack(world, real && 'inputs' in real ? real.inputs : result.inputs), minimal: result.minimal && tables?.loose === undefined, counts: result.counts }
			: result.reason === 'no-samples' && result.counts && result.counts.unmet === result.counts.samples
				? { status: 'unmet', counts: result.counts }
				: { status: 'incomplete', unfinished: unfinishedOf(result) }
	let doubt = real && 'why' in real ? real.why : undefined
	const open = tables && result.status !== 'counterexample' ? openInputs(world, tables) : { cost: 0 }
	cost += open.cost
	const ask = (kind: FailureKind) => (own: boolean) => {
		const asked = checkClaimResult(handle, { kind: QUESTIONS[kind].claim, predicate: ANCHOR_ASSUME_NAME, own })
		cost += 1 + ('counts' in asked && asked.counts ? asked.counts.samples : 0)
		if (asked.status !== 'counterexample' || !tables?.judge) return asked
		// 輸出當成任何值時，找到的照表算不是真的就不能報。
		const at = tables.judge(tables.property, completed(tables, asked.inputs))
		if (at?.outcome === 'failed' && at.code === asked.diagnostic?.code) return { ...asked, inputs: at.inputs, minimal: false }
		if (sampled.status !== 'counterexample') doubt ??= `${tables.loose}, so whether its assume always has a value was not settled`
		return NOT_REAL
	}
	const [absent, tied] = settledTogether(
		definition && mayLackValue(definition) ? absentRead(world, undefined, readsOptional(world, { predicate: anchor.assume }), ask('absent')) : NOTHING_READ,
		definition && mayTie(definition) ? failedRead(world, 'tied', undefined, mayTie(anchor.assume), ask('tied')) : NOTHING_READ,
	)
	const failing = assumeFailure(world, anchor.assume, tables)
	const undecided = doubt ?? open.why
	const verdict: AnchorSamplingVerdict = undecided === undefined ? sampled : { status: 'incomplete', undecided: sampled.status === 'incomplete' && 'unfinished' in sampled ? `${undecided}; and for the other inputs, ${unfinishedText(sampled.unfinished)}` : undecided, ...settledIf(doubt === undefined && (sampled.status !== 'incomplete' || ('unfinished' in sampled && tooFew(sampled.unfinished)))) }
	return { predicate: anchor.predicate, verdict, absent, tied, failing, cost: cost + failing.cost }
}

/**
 * 一筆錨點的抽樣結果的診斷（validate，建議性）：反例是已知矛盾；證明了 `assume` 永遠不成立是未完成（D579 (4)）；沒有樣本滿足 `assume`、但沒有證明是資訊；沒有檢查完是檢查沒有完成。抽樣通過不產生診斷（層級在覆蓋的
 * 結果裡）。`gate` 同 {@link ruleSamplingFindings}。
 */
export async function anchorSamplingFindings(world: ExpressionWorld, ruleId: string, index: number, gate: ClaimGate = claimGate('wait')): Promise<readonly SamplingFinding[]> {
	const at = `/anchors/${index}/assume`
	const look = gate.look(world, { kind: 'anchor', rule: ruleId, index }, { node: ruleId, path: at })
	if (withoutResult(look)) return []
	if (look === 'skipped') return [{ level: 'advisory', kind: 'checkIncomplete', code: 'anchor.sampling_incomplete', path: at, message: `${claimLimitText()}, so the Predicate of this anchor was not sampled under its assume (11 §6).`, sampling: { claim: 'invariant', budgetExhausted: true } }]
	const sampled = await checkAnchor(world, ruleId, index)
	if (!sampled) return []
	const { verdict, predicate, absent: { read, unsettled }, tied, failing } = sampled
	const missing: SamplingFinding[] = read
		? [{
				level: 'advisory',
				kind: 'unfinished',
				code: 'anchor.value_absent',
				path: at,
				message: `The assume of this anchor ${absentText(read)} for the legal inputs ${show(world, read.inputs)}, so it has no answer there. ${absentFix(read)} (found by ${read.found === 'proof' ? 'the proof layer' : 'sampling'}; 11 §2, §6, D498).`,
				...missingOf(read),
				sampling: { claim: 'invariant', definition: predicate, inputs: read.inputs, minimal: read.minimal, found: read.found },
			}]
		: unsettled !== undefined && verdict.status !== 'incomplete'
			? [{ level: 'advisory', kind: 'checkIncomplete', code: 'anchor.sampling_incomplete', path: at, message: `Whether the assume of this anchor ${ABSENT_READ} was not settled: ${unsettled} (11 §6, D498).`, sampling: { claim: 'defined', definition: predicate } }]
			: []
	if (tied.read) {
		missing.push({
			level: 'advisory',
			kind: 'unfinished',
			code: 'anchor.order_tied',
			path: at,
			message: `The assume of this anchor ${tiedText(world, tied.read)}, so it has no answer there. ${TIED_FIX} (${foundText(tied.read)}; 11 §2, §6, D498).`,
			sampling: { claim: 'invariant', definition: predicate, inputs: tied.read.inputs, minimal: tied.read.minimal, found: tied.read.found },
		})
	}
	else if (tied.unsettled !== undefined && verdict.status !== 'incomplete' && !missing.some(finding => finding.code === 'anchor.sampling_incomplete')) {
		missing.push({ level: 'advisory', kind: 'checkIncomplete', code: 'anchor.sampling_incomplete', path: at, message: `Whether the assume of this anchor ${TIED_READ} was not settled: ${tied.unsettled} (11 §6, D498).`, sampling: { claim: 'defined', definition: predicate } })
	}
	const failed = assumeFailureFinding(world, failing, 'anchor', at, { definition: predicate })
	if (failed && !(failed.kind === 'checkIncomplete' && (verdict.status === 'incomplete' || missing.some(finding => finding.code === failed.code)))) missing.push(failed)
	if (verdict.status === 'counterexample') {
		return [...missing, {
			level: 'advisory',
			kind: 'knownContradiction',
			code: 'anchor.assume_counterexample',
			path: at,
			message: `These inputs satisfy the assume of this anchor, but its Predicate ${predicate} is false: ${show(world, verdict.inputs)} (found by sampling; 11 §6, D368).`,
			sampling: { claim: 'invariant', definition: predicate, inputs: verdict.inputs, minimal: verdict.minimal, found: 'sample', counts: verdict.counts, suggestion: suggestion(verdict.inputs, 'These inputs satisfy the assume of the anchor and make its Predicate false.') },
		}]
	}
	if (verdict.status === 'vacuous')
		return [...missing, { level: 'advisory', kind: 'unfinished', code: 'anchor.assume_vacuous', path: at, message: `The assume of this anchor never holds for a legal input (${neverBy(verdict.method)}), so its Predicate ${predicate} is checked for nothing, and the anchor is not verification evidence even when every example row agrees. Correct the assume (11 §6, D579).`, sampling: { claim: 'invariant', definition: predicate } }]
	if (verdict.status === 'unmet')
		return [...missing, { level: 'advisory', kind: 'information', code: 'anchor.assume_unmet', path: at, message: `None of the ${verdict.counts.samples} samples satisfies the assume of this anchor, so its Predicate ${predicate} was not sampled; the evidence stays at the examples level (11 §6, D368).`, sampling: { claim: 'invariant', definition: predicate, counts: verdict.counts } }]
	if (verdict.status === 'incomplete')
		return [...missing, { level: 'advisory', kind: 'checkIncomplete', code: 'anchor.sampling_incomplete', path: at, message: `Sampling the Predicate ${predicate} under the assume of this anchor did not finish: ${'undecided' in verdict ? verdict.undecided : unfinishedText(verdict.unfinished)} (11 §6${'undecided' in verdict ? ', D542' : ''}).`, sampling: { claim: 'invariant', definition: predicate, ...('undecided' in verdict ? settledIf(verdict.settled === true) : { ...(verdict.unfinished.counts ? { counts: verdict.unfinished.counts } : {}), ...settledIf(tooFew(verdict.unfinished)) }) } }]
	return missing
}

// ---- 層級的顯示（讀取用） ----

/**
 * 一個主張檢查到哪裡（W-03g2 驗收 6；11 §6〔共識：D312、D347 第 4 點、D360、D395〕）：證得出標「證明」，否則抽樣，沒有反例標「抽樣通過」並寫明
 * 為什麼沒有證明。這是證據層級的顯示，不是驗證依據的種類（D312），本身不產生診斷（D360）；反例和沒做完的檢查由 validate 報。
 */
export type ClaimCheck = Readonly<{
	claim: 'range' | 'defined' | 'property'
	status: ClaimVerdict['status'] | 'bounded'
	/** 通過時的證據層級：抽樣通過、限定大小或證明。沒通過、沒做完時沒有。 */
	level?: 'sampled' | 'bounded' | 'proved'
	/** 每份 list 最多幾筆的輸入全部查過（限定大小）；`unreached` 時那個大小碰不到前提或門檻，層級仍然是抽樣通過。 */
	size?: number
	unreached?: ExpressionBounded['unreached']
	text: string
}>

const PROOF_METHOD: Readonly<Record<ExpressionProofMethod, string>> = { interval: 'interval analysis', linear: 'linear integer arithmetic' }
/** 前提永遠不成立是怎麼知道的。 */
const neverBy = (method: ExpressionProofMethod | undefined): string => method === undefined ? 'every legal input was checked' : `proved by ${PROOF_METHOD[method]}`
const NOT_PROVED: Readonly<Record<ExpressionProofIncompleteReason, string>> = {
	'invalid': 'the claim cannot be stated for the proof',
	'nonlinear': 'the definition is nonlinear',
	'unbounded-list': 'a list it reads has no maxItems, so no proof limit covers it',
	'budget': 'the proof went over its limits',
	'unconfirmed': 'the proof reached no confirmed answer',
	'unsupported': 'the property reads along a ref that its followUp changes, which the proof does not cover',
}
/** 讀 list 的主張證不出、原因是超過上限時加的說明（D421 (2)、D467 (3)）：沒讀 list 的主張不加。 */
const LIST_BUDGET_NOTE = '; with lists, only a few items per list are within them'
/** 每種主張的說法：證明的主張、抽樣通過的主張。「求值不失敗」的證明只涵蓋除以 0、讀到沒有的值、取第一筆時並列（D498 (1)、(2)）和超出宣告的範圍，標示寫明（D395）。 */
const CLAIM_TEXT = {
	range: { proved: 'the result is within the declared range for every valid input.', sampled: 'the result was within the declared range' },
	defined: { proved: 'for every valid input, evaluation does not divide by zero, does not use a value that is not given, does not take the first of several items that come first together with different results, and no value leaves its declared range. The proof covers only these failures; the digit limits of evaluation are not part of it (D395).', sampled: 'evaluation did not fail' },
	property: { proved: 'the property holds for every valid input that satisfies its assume.', sampled: 'the property held' },
} as const

/** 限定大小的句子：查完幾筆；碰不到要緊的地方時寫明不算查到（D496 (2)）。`proved` 是主張成立的說法（一句，句點結尾）。 */
export function boundedText({ size, unreached }: ExpressionBounded, proved: string): string {
	if (unreached === undefined) return `With at most ${size} item(s) in each list, ${proved} Longer lists were not finished.`
	return `Inputs with at most ${size} item(s) in each list were all checked, but ${unreached === 'premise' ? 'none of them was found to satisfy the assume' : 'none of them was found to reach one of the limits the claim compares with'}, so this does not count as evidence for that size.`
}

function claimCheck(claim: ClaimCheck['claim'], verdict: ClaimVerdict, readsList: () => boolean): ClaimCheck {
	switch (verdict.status) {
		case 'proved': return { claim, status: 'proved', level: 'proved', text: `Proved by ${PROOF_METHOD[verdict.method]}: ${CLAIM_TEXT[claim].proved}` }
		case 'sampled': {
			const { counts } = verdict
			// 沒檢查到的樣本各是什麼原因（有的才寫）。
			const parts = [[counts.unmet, 'outside the assume'], [counts.discarded, 'discarded'], [counts.failed, 'failed to evaluate'], [counts.limited, 'over the evaluation limits']] as const
			const rest = parts.filter(([count]) => count > 0).map(([count, what]) => `${count} ${what}`).join(', ')
			const skipped = rest ? ` (${rest})` : ''
			const why = `${NOT_PROVED[verdict.proof]}${verdict.proof === 'budget' && readsList() ? LIST_BUDGET_NOTE : ''}`
			const sampled = `${CLAIM_TEXT[claim].sampled} on ${sampledOn(verdict)}${skipped}.`
			const { bounded } = verdict
			if (bounded && !bounded.unreached) return { claim, status: 'bounded', level: 'bounded', size: bounded.size, text: `${boundedText(bounded, CLAIM_TEXT[claim].proved)} Not proved for longer lists (${why}). Random sampling, which takes mostly short lists, found no counterexample either: ${sampled}` }
			return { claim, status: 'sampled', level: 'sampled', ...(bounded ? { size: bounded.size, unreached: bounded.unreached } : {}), text: `Sampled, not proved (${why}): ${sampled}${bounded ? ` ${boundedText(bounded, CLAIM_TEXT[claim].proved)}` : ''}` }
		}
		case 'counterexample': return { claim, status: 'counterexample', text: `Not passed: ${verdict.found === 'proof' ? 'the proof' : 'sampling'} found a valid input that is a counterexample; validate reports it.` }
		case 'vacuous': return { claim, status: 'vacuous', text: `Not finished: the assume can never hold (${neverBy(verdict.method)}), so nothing was checked; validate reports it.` }
		case 'incomplete':
			if (verdict.reason === 'unreachable') return { claim, status: 'incomplete', text: `Not finished: no valid input reaches the holds (its follow-up inputs are always out of range, or evaluation always fails; proved by ${PROOF_METHOD[verdict.method]}); validate reports it.` }
			if (verdict.reason === 'unreached') return { claim, status: 'incomplete', text: `Not finished: ${NOT_REACHED}; validate reports it.` }
			if (verdict.reason === 'undefined') return { claim, status: 'incomplete', text: `Not finished: no counterexample was found where the property has a value, but ${verdict.inputs === undefined ? 'whether it has one for every valid input was not settled' : 'for some valid inputs it has none'} (${verdict.why}); validate reports it.` }
			if (verdict.reason === 'undecided') return { claim, status: 'incomplete', text: `Not finished: ${verdict.settled ? 'no counterexample was found where the decision tables it reads have an answer, but ' : ''}${verdict.why}; validate reports it.` }
			return { claim, status: 'incomplete', text: `Not finished: ${unfinishedText(verdict)}; validate reports it.` }
	}
}

/**
 * 一個公式、Predicate 或性質的每個主張檢查到哪裡。編譯不起來時是 undefined；預算用完時也是 undefined（`budget` 不再扣），呼叫端標示沒有算。
 */
export async function claimChecks(world: ExpressionWorld, id: string): Promise<readonly ClaimCheck[] | undefined> {
	const result = await checkDefinition(world, id)
	if (!result) return undefined
	return (['range', 'defined', 'property'] as const).flatMap((claim) => {
		const verdict = result.claims[claim]
		return verdict ? [claimCheck(claim, verdict, () => [...closureOf(world, [id]).nouns].some(noun => world.noun(noun)?.type?.type === 'list'))] : []
	})
}

