import { analyzeExpressionBranches, checkExpression, DEFAULT_EXPRESSION_SAMPLING, evaluateExpression, type ExpressionCheckResult, type ExpressionInputs, type ExpressionProofIncompleteReason, type ExpressionProofMethod, type ExpressionSampleCounts, type ValidatedExpressionDefinition } from 'bedrock/expression'

import type { DiagnosticKind } from '../../domain/diagnostic-kinds'
import { isRecord, type Diagnostic } from '../../domain/validation'
import { closureOf, compileDefinitions } from './expression-compile'
import type { ExpressionWorld, WorldDefinition, WorldProperty } from './expression-world'
import { lifecycleCompiledName, lifecycleElementIdOfName } from './lifecycle-elements'
import type { StoredNounType, StoredScalarType } from './noun-type'

/**
 * 公式、Predicate 和撰寫的性質在 validate 裡的證明和抽樣（W-03g2；11 §6「公式的 property-based testing」〔共識：D347、D360、D361〕、§7.4 的歸屬）。
 *
 * - **主張**（11 §6〔推得：D276、D312、D314、D347、D360〕）：公式的「結果在宣告的範圍內」和「求值不失敗」、Predicate 的「求值不失敗」、每個 `if` 分支走得到，
 *   以及作者寫的性質。先證明，證不出再抽樣（D347 第 4 點），都交給 `bedrock/expression`；這裡只做性質和 Rule 的對應、反例換回名詞 ID、診斷的歸類。
 * - **歸類**：結果超出宣告的範圍、性質不成立是已知矛盾；除以 0 是未完成；證明走不到的分支、永遠檢查不到的性質是未完成；只是抽樣沒走到的分支是資訊；
 *   超過求值上限、沒有樣本檢查到、預算用完是檢查沒有完成。證不出、抽樣也沒有反例時不產生診斷，只有層級（{@link ClaimVerdict}，D360）。
 * - **決定性**（D328、D337）：每個定義各自編譯自己的閉包，種子由 bedrock 用編譯後的定義算；編譯用 ID 衍生的名稱，所以改 `key` 不改變結果，
 *   結果也只看閉包，不看 Workspace 裡不相干的定義。
 * - **預算**（設計第三版 §3.11，數值是實作細節）：一次 validate 的抽樣共用一份預算（{@link SAMPLING_VALIDATE_BUDGET}），單位是一個樣本；和例子表的求值預算
 *   分開，例子表的結果才不會隨抽樣用掉多少而變（覆蓋自己算例子表時用的是同一個數值）。結果依定義快取，預算照結果的成本扣，所以有沒有快取結果都一樣。
 */

/** 一次 validate 的抽樣預算：一個樣本算 1，一次證明算 1。 */
export const SAMPLING_VALIDATE_BUDGET = 200_000

/** 試算輸入的寫法（名詞 ID → 值；list 的欄位用 `key`、enum 用傳輸值）。 */
export type SampledInputs = Readonly<Record<string, unknown>>

/** 建議的例子列（11 §6〔共識：D347 第 3 點〕）：輸入填好、預期留空，不儲存；`reason` 是它從哪裡來。 */
export type SuggestedExampleRow = Readonly<{ values: SampledInputs; reason: 'counterexample' | 'boundary' | 'mutant'; note: string }>

/** 一個主張的結果（層級的顯示用，D347 第 4 點、D360）。 */
export type ClaimVerdict =
	| Readonly<{ status: 'proved'; method: ExpressionProofMethod }>
	| Readonly<{ status: 'sampled'; proof: ExpressionProofIncompleteReason; counts: ExpressionSampleCounts }>
	| Readonly<{ status: 'counterexample'; found: 'proof' | 'sample'; inputs: SampledInputs; followUp?: SampledInputs; minimal: boolean; cause?: Readonly<{ code: string; definition?: string }> }>
	| Readonly<{ status: 'vacuous'; method: ExpressionProofMethod }>
	| Readonly<{ status: 'incomplete'; reason: 'invalid' | 'no-samples' | 'limit'; proof?: ExpressionProofIncompleteReason; counts?: ExpressionSampleCounts }>

/** 一個 `if` 分支的結果（位置是存放格式裡的 JSON pointer）。 */
export type BranchVerdict = Readonly<{ path: string; branch: 'then' | 'else'; status: 'reached' | 'unreachable' | 'unknown'; reason?: string }>

export type SamplingClaim = 'range' | 'defined' | 'branch' | 'property'

/** 診斷附帶的資訊：哪個主張、矛盾歸屬的定義（D355 第 3 點）、反例和建議的例子列。 */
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
}>

export type SamplingFinding = Diagnostic & Readonly<{ level: 'advisory'; kind: DiagnosticKind; sampling: SamplingDetail }>

/** 一個公式、Predicate 或性質的全部結果。`cost` 是它用掉的預算。 */
export type DefinitionSampling = Readonly<{
	id: string
	claims: Readonly<{ range?: ClaimVerdict; defined?: ClaimVerdict; property?: ClaimVerdict }>
	branches: readonly BranchVerdict[]
	findings: readonly SamplingFinding[]
	cost: number
}>

const cache = new WeakMap<ExpressionWorld, Map<string, DefinitionSampling | null>>()

/**
 * 一個公式、Predicate 或性質的證明和抽樣（每個 Workspace 快取）。閉包有解析不到的引用、或編譯有錯時是 `undefined`：那些已經是 validate 的 error，
 * 修好之前不分析。
 */
export function sampleDefinition(world: ExpressionWorld, id: string): DefinitionSampling | undefined {
	let results = cache.get(world)
	if (!results) cache.set(world, results = new Map())
	if (results.has(id)) return results.get(id) ?? undefined
	// 先佔位：閉包不會有循環（編譯時已經擋下），這裡只防萬一。
	results.set(id, null)
	const result = compute(world, id)
	results.set(id, result ?? null)
	return result
}

function compute(world: ExpressionWorld, id: string): DefinitionSampling | undefined {
	const subject = world.definition(id) ?? world.property(id)
	if (!subject) return undefined
	const closure = closureOf(world, [id])
	if (closure.problems.length > 0) return undefined
	const compiled = compileDefinitions(world, closure)
	if (!compiled.result.valid) return undefined
	const handle = compiled.result.data
	const name = lifecycleCompiledName(id)
	const findings: SamplingFinding[] = []
	let cost = 0
	const check = (claim: Parameters<typeof checkExpression>[1]): ExpressionCheckResult => {
		const result = checkExpression(handle, claim)
		cost += 1 + ('counts' in result && result.counts ? result.counts.samples : 0)
		return result
	}
	if (!('kind' in subject)) {
		const result = check({ kind: 'property', property: name })
		const verdict = verdictOf(world, result)
		const finding = propertyFinding(subject, verdict)
		if (finding) findings.push(finding)
		return { id, claims: { property: verdict }, branches: [], findings, cost }
	}
	const what = subject.kind === 'formula' ? 'formula' : 'predicate'
	const claims: { range?: ClaimVerdict; defined?: ClaimVerdict } = {}
	if (subject.kind === 'formula') {
		const verdict = verdictOf(world, check({ kind: 'range', formula: name }))
		claims.range = verdict
		if (verdict.status === 'counterexample') {
			findings.push({
				level: 'advisory',
				kind: 'knownContradiction',
				code: 'formula.result_out_of_range',
				path: subject.element.path,
				message: `Legal inputs put this formula outside its declared range: ${show(verdict.inputs)} (found by ${verdict.found === 'proof' ? 'the proof layer' : 'sampling'}; 11 §6, D314).`,
				sampling: { claim: 'range', definition: id, inputs: verdict.inputs, minimal: verdict.minimal, found: verdict.found, suggestion: suggestion(verdict.inputs, 'These inputs put the formula outside its declared range.') },
			})
		}
	}
	const checked = check(subject.kind === 'formula' ? { kind: 'defined', formula: name } : { kind: 'defined', predicate: name })
	const verdict = verdictOf(world, checked)
	const defined: ClaimVerdict = verdict.status === 'counterexample' && checked.status === 'counterexample' ? { ...verdict, ...causeOf(handle, subject, checked.inputs) } : verdict
	claims.defined = defined
	if (defined.status === 'counterexample') {
		const finding = failureFinding(world, subject, defined, claims.range)
		if (finding) findings.push(finding)
	}
	// 沒有樣本檢查到、或有樣本超過求值的上限：檢查沒有完成。同一個定義已經有求值失敗的反例時，「範圍」沒有樣本檢查到只是同一件事的另一面，不重複報。
	const incomplete = ([['range', claims.range], ['defined', claims.defined]] as const).find(([claim, verdict]) => verdict?.status === 'incomplete' && !(claim === 'range' && defined.status === 'counterexample'))
	if (incomplete) {
		const [claim, verdict] = incomplete as readonly ['range' | 'defined', Extract<ClaimVerdict, { status: 'incomplete' }>]
		findings.push({
			level: 'advisory',
			kind: 'checkIncomplete',
			code: 'formula.sampling_incomplete',
			path: subject.element.path,
			message: `${verdict.reason === 'limit' ? 'Some samples exceeded the evaluation limits' : verdict.reason === 'no-samples' ? 'No sample reached the claim' : 'The claim could not be checked'}${countsText(verdict.counts)}, so sampling this ${what} ${claim === 'range' ? 'against its declared range' : 'for evaluation failures'} did not finish (11 §6).`,
			sampling: { claim, definition: id, ...(verdict.counts ? { counts: verdict.counts } : {}) },
		})
	}
	const branches: BranchVerdict[] = []
	if (hasIf(subject.kind === 'formula' ? subject.element.formula?.expression : subject.element.predicate?.predicate)) {
		const analyzed = analyzeExpressionBranches(handle)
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

/** 一條 Rule 的抽樣結果要扣的預算和診斷；`budget` 用完之後的定義不分析，列一筆檢查沒有完成。已刪除的 Rule 不分析（建議性診斷不列，D252）。 */
export function ruleSamplingFindings(world: ExpressionWorld, ruleId: string, budget: { remaining: number }): readonly SamplingFinding[] {
	if (world.ruleDeleted(ruleId)) return []
	const subjects: readonly (WorldDefinition | WorldProperty)[] = [...world.definitionsOf(ruleId), ...world.propertiesOf(ruleId)]
	const findings: SamplingFinding[] = []
	for (const [index, subject] of subjects.entries()) {
		if (budget.remaining <= 0) {
			findings.push({ level: 'advisory', kind: 'checkIncomplete', code: 'formula.sampling_incomplete', path: subject.element.path, message: `The sampling budget of this validation was used up, so this and the ${subjects.length - index - 1} following formulas, predicates and properties of this rule were not sampled (11 §6).`, sampling: { claim: 'kind' in subject ? 'defined' : 'property', ...('kind' in subject ? { definition: subject.id } : { property: subject.id }) } })
			break
		}
		const sampled = sampleDefinition(world, subject.id)
		if (!sampled) continue
		budget.remaining -= sampled.cost
		findings.push(...sampled.findings)
	}
	return findings
}

function propertyFinding(property: WorldProperty, verdict: ClaimVerdict): SamplingFinding | undefined {
	const at = property.element.path
	if (verdict.status === 'counterexample') {
		return {
			level: 'advisory',
			kind: 'knownContradiction',
			code: 'property.counterexample',
			path: at,
			message: `This property does not hold for ${show(verdict.inputs)}${verdict.followUp ? ` with the follow-up inputs ${show(verdict.followUp)}` : ''} (found by ${verdict.found === 'proof' ? 'the proof layer' : 'sampling'}; 11 §6, D361).`,
			sampling: { claim: 'property', property: property.id, inputs: verdict.inputs, ...(verdict.followUp ? { followUp: verdict.followUp } : {}), minimal: verdict.minimal, found: verdict.found, suggestion: suggestion(verdict.inputs, 'These inputs break the property.') },
		}
	}
	if (verdict.status === 'vacuous')
		return { level: 'advisory', kind: 'unfinished', code: 'property.vacuous', path: at, message: `No legal input reaches the holds of this property: its assume never holds, its follow-up inputs are always out of range, or evaluation always fails (proved by ${verdict.method} analysis; 11 §6, D360).`, sampling: { claim: 'property', property: property.id } }
	if (verdict.status === 'incomplete')
		return { level: 'advisory', kind: 'checkIncomplete', code: 'property.sampling_incomplete', path: at, message: `${verdict.reason === 'no-samples' ? 'No sample reached the holds of this property' : verdict.reason === 'limit' ? 'Some samples exceeded the evaluation limits' : 'The property could not be checked'}${countsText(verdict.counts)}, so the check did not finish (11 §6, D361).`, sampling: { claim: 'property', property: property.id, ...(verdict.counts ? { counts: verdict.counts } : {}) } }
	return undefined
}

/** 「求值不失敗」的反例是哪一種失敗、失敗在哪個定義上（再求值一次，看診斷）。 */
function causeOf(handle: ValidatedExpressionDefinition, subject: WorldDefinition, inputs: ExpressionInputs): Readonly<{ cause?: Readonly<{ code: string; definition?: string }> }> {
	const name = lifecycleCompiledName(subject.id)
	const evaluated = evaluateExpression(handle, inputs, subject.kind === 'formula' ? { formulas: [name], predicates: [] } : { formulas: [], predicates: [name] })
	if (!evaluated.success) return {}
	const item = subject.kind === 'formula' ? evaluated.formulas[name] : evaluated.predicates[name]
	if (!item || item.status !== 'failed') return {}
	const [section, owner] = item.diagnostic.path
	const definition = (section === 'formulas' || section === 'predicates') && typeof owner === 'string' ? lifecycleElementIdOfName(owner) : undefined
	return { cause: { code: item.diagnostic.code, ...(definition === undefined ? {} : { definition }) } }
}

/**
 * 「求值不失敗」的反例的診斷。超出宣告的範圍歸屬那個公式（D314、D355 第 3 點）：那個公式自己的「範圍」主張已經有反例時不重複報（它所在的 Rule 會報），
 * 否則報在發現它的定義上、註明歸屬。除以 0 是未完成；失敗在依賴的定義裡、而且那個定義自己也找到時同樣不重複報。
 */
function failureFinding(world: ExpressionWorld, subject: WorldDefinition, verdict: Extract<ClaimVerdict, { status: 'counterexample' }>, ownRange: ClaimVerdict | undefined): SamplingFinding | undefined {
	const what = subject.kind === 'formula' ? 'formula' : 'predicate'
	const owner = verdict.cause?.definition ?? subject.id
	const elsewhere = owner !== subject.id
	const base = { definition: owner, inputs: verdict.inputs, minimal: verdict.minimal, found: verdict.found } as const
	const how = `found by ${verdict.found === 'proof' ? 'the proof layer' : 'sampling'}`
	if (verdict.cause?.code === 'RESULT_OUT_OF_RANGE') {
		const range = elsewhere ? sampleDefinition(world, owner)?.claims.range : ownRange
		if (range?.status === 'counterexample') return undefined
		return {
			level: 'advisory',
			kind: 'knownContradiction',
			code: 'formula.result_out_of_range',
			path: subject.element.path,
			message: `Evaluating this ${what} with ${show(verdict.inputs)} puts ${elsewhere ? `the formula ${owner}` : 'it'} outside its declared range (${how}; 11 §6, D314).`,
			sampling: { claim: 'defined', ...base, suggestion: suggestion(verdict.inputs, 'These inputs put a formula outside its declared range.') },
		}
	}
	if (elsewhere) {
		const theirs = sampleDefinition(world, owner)?.claims.defined
		if (theirs?.status === 'counterexample' && theirs.cause?.code === verdict.cause?.code && (theirs.cause?.definition ?? owner) === owner) return undefined
	}
	return {
		level: 'advisory',
		kind: 'unfinished',
		code: 'formula.evaluation_failure',
		path: subject.element.path,
		message: `Evaluating this ${what} fails for the legal inputs ${show(verdict.inputs)}${verdict.cause ? ` (${verdict.cause.code}${elsewhere ? ` in ${owner}` : ''})` : ''} (${how}; 11 §6).`,
		sampling: { claim: 'defined', ...base, suggestion: suggestion(verdict.inputs, 'Evaluation fails for these inputs.') },
	}
}

function verdictOf(world: ExpressionWorld, result: ExpressionCheckResult): ClaimVerdict {
	switch (result.status) {
		case 'proved': return { status: 'proved', method: result.method }
		case 'sampled': return { status: 'sampled', proof: result.proof.reason, counts: result.counts }
		case 'counterexample': return { status: 'counterexample', found: result.found, inputs: inputsBack(world, result.inputs), ...(result.followUp ? { followUp: inputsBack(world, result.followUp) } : {}), minimal: result.minimal }
		case 'incomplete':
			if (result.reason === 'vacuous') return { status: 'vacuous', method: result.method }
			return { status: 'incomplete', reason: result.reason, ...(result.proof ? { proof: result.proof.reason } : {}), ...(result.counts ? { counts: result.counts } : {}) }
	}
}

function suggestion(values: SampledInputs, note: string): SuggestedExampleRow {
	return { values, reason: 'counterexample', note }
}

function countsText(counts: ExpressionSampleCounts | undefined): string {
	return counts ? ` (${counts.samples} samples: ${counts.checked} checked, ${counts.unmet} outside the assume, ${counts.discarded} discarded, ${counts.failed} failed, ${counts.limited} over the limits)` : ''
}

/** 訊息裡的輸入：名詞 ID → 值的 JSON，太長時截斷（完整的在診斷的 `sampling.inputs`）。 */
function show(inputs: SampledInputs): string {
	const text = JSON.stringify(inputs)
	return text.length > 400 ? `${text.slice(0, 400)}…` : text
}

function hasIf(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(hasIf)
	if (!isRecord(value)) return false
	return value.op === 'if' || Object.values(value).some(hasIf)
}

/** bedrock 的輸入（ID 衍生的名稱）換回試算輸入的寫法：名詞 ID 為 key，list 的欄位用 `key`，enum 用傳輸值。 */
export function inputsBack(world: ExpressionWorld, inputs: ExpressionInputs): SampledInputs {
	const out: Record<string, unknown> = {}
	for (const [name, value] of Object.entries(inputs)) {
		const id = lifecycleElementIdOfName(name)
		const type = id === undefined ? undefined : world.noun(id)?.type
		out[id ?? name] = type ? valueBack(type, value) : value
	}
	return out
}

function valueBack(type: StoredNounType, value: unknown): unknown {
	const scalar = (scalarType: StoredScalarType, raw: unknown): unknown => {
		if (scalarType.type !== 'enum' || typeof raw !== 'string') return raw
		return scalarType.values.find(item => lifecycleCompiledName(item.id) === raw)?.value ?? raw
	}
	if (type.type !== 'list') return scalar(type, value)
	if (!Array.isArray(value)) return value
	return value.map((item) => {
		if (!isRecord(item)) return item
		const row: Record<string, unknown> = {}
		for (const [name, raw] of Object.entries(item)) {
			const field = type.fields.find(candidate => lifecycleCompiledName(candidate.id) === name)
			row[field ? field.key : name] = field ? scalar(field.type, raw) : raw
		}
		return row
	})
}
