import { assessDecisionTableMutants, generateDecisionTableMutants, type DecisionTableMutant } from 'bedrock/decision'
import { assessExpressionMutants, generateExpressionMutants, type ExpressionMutant } from 'bedrock/expression'

import { runClaim } from './claim-runner'
import type { LifecycleDomainResolver } from './decision-table-check'
import { conditionInputs } from './boundary-suggestions'
import { compileTableForExamples } from './examples-check'
import { closureOf, compileDefinitions } from './expression-compile'
import type { ExpressionWorld } from './expression-world'
import { lifecycleCompiledName } from './lifecycle-elements'

/**
 * 規格 mutation（`spec-mutation.ts`）裡交給 bedrock 判斷的部分：產生 mutant、判斷抓到、等價或存活。要做很多次證明，所以和主張一樣在執行主張的地方算
 * （`claim-runner.ts`，D499）；換進去重跑例子表的那一段照舊在呼叫的執行緒上。編譯不過、bedrock 拒絕時是 undefined。
 */
export type Assessed<Mutant, Result> = Readonly<{ truncated: boolean; mutants: readonly Mutant[]; results: readonly Result[] }>
type ExpressionResult = Extract<ReturnType<typeof assessExpressionMutants>, { success: true }>['results'][number]
type TableResult = Extract<ReturnType<typeof assessDecisionTableMutants>, { success: true }>['results'][number]
export type AssessedExpressionMutants = Assessed<ExpressionMutant, ExpressionResult>
export type AssessedTableMutants = Assessed<DecisionTableMutant, TableResult>

/** 在這裡算（執行主張的地方用）。`definitions` 是一起編譯的定義，只改 `ruleId` 自己的。 */
export function assessExpressions(world: ExpressionWorld, ruleId: string, definitions: readonly string[], vectors: readonly unknown[], limit: number): AssessedExpressionMutants | undefined {
	const closure = closureOf(world, definitions)
	const compiled = closure.problems.length > 0 ? undefined : compileDefinitions(world, closure)
	if (!compiled?.result.valid) return undefined
	const own = world.definitionsOf(ruleId).filter(definition => !definition.deleted)
	const named = (kind: 'formula' | 'predicate') => own.filter(definition => definition.kind === kind).map(definition => lifecycleCompiledName(definition.id))
	const within = { formulas: named('formula'), predicates: named('predicate') }
	const generated = generateExpressionMutants(compiled.result.data, { limit, within })
	const assessed = assessExpressionMutants(compiled.result.data, vectors as never, { limit, within })
	return generated.success && assessed.success ? { truncated: generated.truncated, mutants: generated.mutants, results: assessed.results } : undefined
}

export async function assessTable(world: ExpressionWorld, ruleId: string, vectors: readonly unknown[], limit: number, lifecycles: LifecycleDomainResolver): Promise<AssessedTableMutants | undefined> {
	const table = world.decisionTableOf(ruleId)
	const compiled = table && (await compileTableForExamples(table, world, lifecycles)).compiled
	if (!compiled) return undefined
	const generated = generateDecisionTableMutants(compiled.handle, { limit })
	const assessed = assessDecisionTableMutants(compiled.handle, vectors as never, { limit })
	return generated.success && assessed.success ? { truncated: generated.truncated, mutants: generated.mutants, results: assessed.results } : undefined
}

export function checkExpressionMutants(world: ExpressionWorld, ruleId: string, definitions: readonly string[], vectors: readonly unknown[], limit: number): Promise<AssessedExpressionMutants | undefined> {
	return runClaim(world, { kind: 'expressionMutants', rule: ruleId, definitions, vectors, limit }, () => assessExpressions(world, ruleId, definitions, vectors, limit), { keep: false })
}

export function checkTableMutants(world: ExpressionWorld, ruleId: string, vectors: readonly unknown[], limit: number, lifecycles: LifecycleDomainResolver): Promise<AssessedTableMutants | undefined> {
	return runClaim(world, { kind: 'tableMutants', rule: ruleId, vectors, limit }, () => assessTable(world, ruleId, vectors, limit, lifecycles), { keep: false })
}

/** {@link conditionInputs}，在執行主張的地方算。 */
export function checkConditionInputs(world: ExpressionWorld, ruleId: string, target: unknown): Promise<ReturnType<typeof conditionInputs>> {
	return runClaim(world, { kind: 'condition', rule: ruleId, target }, () => conditionInputs(world, ruleId, target))
}
