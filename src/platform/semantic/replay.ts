import { evaluateExpression, evaluateExpressionProperty, type ExpressionInputs } from 'bedrock/expression'

import { canonicalJsonBytes } from '../../domain/canonical-json'
import { isRecord } from '../../domain/validation'
import { anchorsOf } from './anchors'
import type { ClaimSubject, ReplayedClaim } from './claim-slice'
import { choiceSubject, choiceSubjects, replayChoice } from './choice-checks'
import type { LifecycleDomainResolver } from './decision-table-check'
import { effectResultClaim, effectResultSubjects, replayEffectResult } from './effect-results'
import { ANCHOR_ASSUME_NAME, closureOf, compileAnchorAssume, compileDefinitions, computedFollowUps, declaredInputs, inputsAgain } from './expression-compile'
import type { SamplingDetail } from './expression-sampling'
import type { ExpressionWorld } from './expression-world'
import { lifecycleCompiledName, lifecycleElementIdOfName } from './lifecycle-elements'
import { effectConflictSubjects, invariantSubject, replayEffectConflict, replayOperationInvariant, type ReplayOutcome } from './operation-conclusions'
import { unreachableStates } from './output-facts'
import { tableOutputs, type AskedProperty, type TableOutputs } from './table-outputs'

/**
 * 反例拿到另一份內容重放（D472、D499、D505；設計 research/logic-extension.md §1.5）：一邊找到的反例，同一組輸入在另一邊是不是也讓同一個主張不成立。只求值一次，不證明也不抽樣（系統自己挑的值挑不到的例外：要在那一組輸入上找符合限制的值，證明只看那一組，`choice-checks.ts`），
 * 所以另一邊沒有查完、或抽樣剛好沒抽到時，也分得出這個矛盾是不是本來就有。
 *
 * - **同一個主張**（{@link replaySubject}）：同一個公式、Predicate、性質；同一個操作、結果和名詞的比對，或操作後的值；內容相同的錨點（錨點沒有 ID，和比對位置時同一種認法）。另一邊沒有時不用重放。
 * - **輸入**照 ID 對過去，改 `key` 不影響；另一邊沒有的名詞和欄位拿掉。另一邊多讀了名詞、或那組輸入在那裡不合法時，重放不出來（`unknown`），和那裡成立（`holds`）分開。
 * - **決策表的輸出**不照抄：操作的結論、作者寫的性質和錨點的 `assume` 讀到的輸出換成另一邊的表在這組輸入上決定的值（`operation-conclusions.ts` 的 `replayOnce`、{@link replayTables}，D542）。公式和 Predicate 自己的檢查照給的值（D468）。
 *
 * 在執行主張的地方算（`claim-job.ts`）：操作的結論要先合成那一邊的結果。
 */
type ReplaySubject = Extract<ClaimSubject, { kind: 'replay' }>

/** 可以重放的診斷：主張找到的、帶輸入的反例。 */
export type Replayable = Readonly<{ code: string; path: string; node?: string; target?: string; sampling?: SamplingDetail }>

/** `item`（`found` 那份內容上的反例）在 `other` 上要重放的主張；沒有輸入、或 `other` 上沒有這個主張時是 undefined。 */
export function replaySubject(item: Replayable, found: ExpressionWorld, other: ExpressionWorld): ReplaySubject | undefined {
	const { node, sampling } = item
	if (node === undefined || sampling?.inputs === undefined) return undefined
	const of = claimOf(item, node, sampling, found, other)
	return of && { kind: 'replay', of, inputs: inputsAgain(found, sampling.inputs) }
}

function claimOf(item: Replayable, node: string, sampling: SamplingDetail, found: ExpressionWorld, other: ExpressionWorld): ReplayedClaim | undefined {
	switch (item.code) {
		case 'formula.result_out_of_range': {
			const asked = found.definitionsOf(node).find(definition => definition.element.path === item.path)
			if (!asked || sampling.definition === undefined) return undefined
			return holds(other, other.definition(asked.id)?.rule) ? { kind: 'definition', id: asked.id, owner: sampling.definition } : undefined
		}
		case 'property.counterexample':
			return sampling.property !== undefined && holds(other, other.property(sampling.property)?.rule) ? { kind: 'definition', id: sampling.property } : undefined
		case 'anchor.assume_counterexample':
		case 'anchor.effect_breaks_invariant': {
			const index = holds(other, node) ? sameAnchor(item.path, node, found, other) : undefined
			if (index === undefined) return undefined
			if (item.code === 'anchor.assume_counterexample') return { kind: 'anchor', rule: node, index }
			return invariantSubject(other, node, index) ? { kind: 'invariant', rule: node, index } : undefined
		}
		case 'effect.conflict': {
			const outcome = effectConflictSubjects(found, node).find(subject => `/outcomes/${subject.position}` === item.path && subject.noun === item.target)?.outcome
			const same = effectConflictSubjects(other, node).find(subject => subject.outcome === outcome && subject.noun === item.target)
			return same && { kind: 'effect', operation: node, outcome: same.outcome, noun: same.noun }
		}
		case 'operation.choice_impossible': {
			const outcome = choiceSubjects(found, node).find(subject => `/outcomes/${subject.position}/choices` === item.path)?.outcome
			return outcome !== undefined && choiceSubject(other, node, outcome) ? { kind: 'choice', operation: node, outcome } : undefined
		}
		case 'effect.result_out_of_range':
		case 'effect.ref_target_missing': {
			const asked = effectResultClaim(item.code)!
			const outcome = effectResultSubjects(found, node).find(subject => `/outcomes/${subject.position}` === item.path && subject.noun === item.target)?.outcome
			const same = effectResultSubjects(other, node).find(subject => subject.outcome === outcome && subject.noun === item.target && subject[asked])
			return same && { kind: 'effectResult', operation: node, outcome: same.outcome, noun: same.noun, asked }
		}
		default: return undefined
	}
}

/** 那份內容檢查這條 Rule 的主張：Rule 存在，而且沒有刪除。 */
function holds(world: ExpressionWorld, rule: string | undefined): boolean {
	return rule !== undefined && world.rule(rule) !== undefined && !world.ruleDeleted(rule)
}

/** 另一邊內容相同的錨點的順序（`stablePathIn` 比對位置時也用錨點的內容）。 */
function sameAnchor(path: string, rule: string, found: ExpressionWorld, other: ExpressionWorld): number | undefined {
	const position = /^\/anchors\/(\d+)(?:\/|$)/u.exec(path)?.[1]
	const anchor = position === undefined ? undefined : anchorsOf(found.rule(rule)?.data ?? {})[Number(position)]
	if (!anchor) return undefined
	const content = (value: unknown) => Buffer.from(canonicalJsonBytes(value)).toString('base64')
	const wanted = content(anchor)
	const index = anchorsOf(other.rule(rule)?.data ?? {}).findIndex(candidate => content(candidate) === wanted)
	return index < 0 ? undefined : index
}

/** 那組輸入在 `world` 上讓這個主張怎麼樣。 */
export async function replayClaim(world: ExpressionWorld, { of, inputs }: ReplaySubject, lifecycles: () => LifecycleDomainResolver): Promise<ReplayOutcome> {
	switch (of.kind) {
		case 'definition': return of.owner === undefined ? replayProperty(world, of.id, inputs, lifecycles) : replayRange(world, of.id, of.owner, inputs)
		case 'anchor': return replayAnchor(world, of.rule, of.index, inputs, lifecycles)
		case 'effect': {
			const subject = effectConflictSubjects(world, of.operation).find(item => item.outcome === of.outcome && item.noun === of.noun)
			return subject ? replayEffectConflict(world, subject, lifecycles(), inputs) : 'unknown'
		}
		case 'effectResult': return replayEffectResult(world, of, lifecycles(), inputs)
		case 'choice': {
			const subject = choiceSubject(world, of.operation, of.outcome)
			return subject ? replayChoice(world, subject, lifecycles(), inputs) : 'unknown'
		}
		case 'invariant': {
			const subject = invariantSubject(world, of.rule, of.index)
			return subject ? replayOperationInvariant(world, subject, lifecycles(), inputs) : 'unknown'
		}
	}
}

/** 算 `id` 時，公式 `owner` 的結果超出宣告的範圍。 */
function replayRange(world: ExpressionWorld, id: string, owner: string, inputs: ExpressionInputs): ReplayOutcome {
	const definition = world.definition(id)
	const closure = closureOf(world, [id])
	if (!definition || closure.problems.length > 0) return 'unknown'
	const compiled = compileDefinitions(world, closure)
	if (!compiled.result.valid) return 'unknown'
	const name = lifecycleCompiledName(id)
	const formula = definition.kind === 'formula'
	const result = evaluateExpression(compiled.result.data, declaredInputs(compiled.definition, inputs), { formulas: formula ? [name] : [], predicates: formula ? [] : [name] })
	const item = result.success ? (formula ? result.formulas : result.predicates)[name] : undefined
	if (item?.status === 'value') return 'holds'
	if (item?.status !== 'failed' || item.diagnostic.code !== 'RESULT_OUT_OF_RANGE') return 'unknown'
	const at = item.diagnostic.path[1]
	return typeof at === 'string' && lifecycleElementIdOfName(at) === owner ? 'broken' : 'holds'
}

async function replayProperty(world: ExpressionWorld, id: string, inputs: ExpressionInputs, lifecycles: () => LifecycleDomainResolver): Promise<ReplayOutcome> {
	const property = world.property(id)
	const closure = closureOf(world, [id])
	// `followUp` 寫了由定義算出的名詞時不檢查（`expression-sampling.ts`）。
	if (!property || computedFollowUps(world, property).length > 0 || closure.problems.length > 0) return 'unknown'
	const tables = await tableOutputs(world, property.element.property, id, lifecycles())
	if (tables) return replayTables(world, tables, inputs)
	const compiled = compileDefinitions(world, closure)
	if (!compiled.result.valid) return 'unknown'
	const result = evaluateExpressionProperty(compiled.result.data, lifecycleCompiledName(id), declaredInputs(compiled.definition, inputs))
	if (!result.success || result.outcome === 'discarded' || result.outcome === 'failed') return 'unknown'
	return result.outcome === 'violated' ? 'broken' : 'holds'
}

/** 讀到決策表輸出的性質（錨點的 `assume` 也寫成性質）：輸出不照給的值，由這份內容的表決定（D542）。在求不出的輸入上不知道；不會發生的輸入上算成立。 */
function replayTables(world: ExpressionWorld, given: TableOutputs, inputs: ExpressionInputs): ReplayOutcome {
	// 照表寫的式子太大時，照表算這一組輸入。
	const tables = given.compile({ properties: { [REPLAYED]: given.property } }).result.valid ? given : given.loosened?.() ?? given
	const evaluate = (asked: AskedProperty) => {
		if (tables.judge) return tables.judge(asked, inputs)?.outcome ?? 'failed'
		const { result, definition } = tables.compile({ properties: { [REPLAYED]: asked } })
		const found = result.valid ? evaluateExpressionProperty(result.data, REPLAYED, declaredInputs(definition, inputs)) : undefined
		return found?.success ? found.outcome : 'failed'
	}
	// 照表算的時候，算得出來就是每一組輸入都有單一答案，不必另外問。
	// 求不出的輸入：問的性質是「沒有這種輸入」，不成立就是了；`assume` 不成立的不算。
	if (!tables.judge && tables.open.some(({ asks }) => !['holds', 'unmet'].includes(evaluate(asks[0]!)))) return 'unknown'
	const outcome = evaluate(tables.property)
	if (outcome === 'holds' || outcome === 'unmet') return 'holds'
	if (outcome !== 'violated') return 'unknown'
	const unreachable = unreachableStates(world, tables.closure, declaredInputs(tables.compile({}).definition, inputs))
	return unreachable === undefined ? 'broken' : unreachable.unlisted ? 'unknown' : 'holds'
}

const REPLAYED = 'replayed'

async function replayAnchor(world: ExpressionWorld, rule: string, index: number, inputs: ExpressionInputs, lifecycles: () => LifecycleDomainResolver): Promise<ReplayOutcome> {
	const anchor = anchorsOf(world.rule(rule)?.data ?? {})[index]
	if (!isRecord(anchor) || anchor.kind !== 'invariant' || anchor.predicate === undefined || anchor.assume === undefined || world.definition(anchor.predicate)?.deleted !== false) return 'unknown'
	const { handle, definition } = compileAnchorAssume(world, rule, anchor.predicate, anchor.assume, `/anchors/${index}/assume`)
	if (!handle || !definition) return 'unknown'
	const tables = await tableOutputs(world, { assume: anchor.assume, holds: { predicate: anchor.predicate } }, anchor.predicate, lifecycles())
	if (tables) return replayTables(world, tables, inputs)
	const name = lifecycleCompiledName(anchor.predicate)
	const result = evaluateExpression(handle, declaredInputs(definition, inputs), { formulas: [], predicates: [ANCHOR_ASSUME_NAME, name] })
	if (!result.success) return 'unknown'
	const [assume, predicate] = [result.predicates[ANCHOR_ASSUME_NAME]!, result.predicates[name]!]
	if (assume.status !== 'value') return 'unknown'
	if (!assume.value) return 'holds'
	if (predicate.status !== 'value') return 'unknown'
	return predicate.value ? 'holds' : 'broken'
}
