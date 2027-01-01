import { DerivedIndex } from '../derived-index/index'
import { boundarySuggestions, conditionInputs } from './boundary-suggestions'
import { checkChoice, choiceSubject } from './choice-checks'
import { setCheckLimits } from './check-limits'
import type { ClaimJob } from './claim-slice'
import type { LifecycleDomainResolver } from './decision-table-check'
import { sampleAnchor, samplePrepared } from './expression-sampling'
import { ExpressionWorld } from './expression-world'
import { checkEffectResult, effectResultSubject } from './effect-results'
import { setGuardLimits } from './guard-limits'
import { indexLifecycleResolver } from './index-contributors'
import { checkEffectConflict, checkEffectValues, checkOperationInvariant, effectConflictSubjects, effectValueSubjects, invariantSubject } from './operation-conclusions'
import { checkOutcomeSelection, outcomeSelectionSubject } from './outcome-selection'
import { replayClaim } from './replay'
import { assessExpressions, assessTable } from './spec-mutants'
import { answerStateClaim } from './state-claim'

/** 最近用過的幾份世界：同一個操作的好幾個主張讀同樣的內容，合成和表的分析只算一次。 */
export const CLAIM_WORLD_LIMIT = 8
type Sliced = Readonly<{ world: ExpressionWorld; lifecycles: () => LifecycleDomainResolver }>
const worlds = new Map<string, Sliced>()

/** 這個執行緒還留著這份內容的世界：交主張來的一方不必再傳一次內容。 */
export function holdsContent(content: string): boolean {
	return worlds.has(content)
}

/** 測試用：丟掉留著的世界（測試換掉求解器的回答時，同樣的內容要重算）。 */
export function clearClaimWorlds(): void {
	worlds.clear()
}

/** 只用 `job` 裡的內容算一個主張（`claim-slice.ts`）。在 worker 裡執行：會設定這個執行緒的檢查上限，不要在伺服器的主執行緒上呼叫。 */
export async function executeClaim(job: ClaimJob): Promise<unknown> {
	setCheckLimits(job.limits.checks)
	setGuardLimits(job.limits.guard)
	return claimIn(worldOf(job), job)
}

/** 和 {@link executeClaim} 相同，但不碰檢查的上限（測試在同一個執行緒上比對時用）。 */
export function claimInSlice(job: ClaimJob): Promise<unknown> {
	return claimIn(worldOf(job), job)
}

/** 切出來的內容的世界（{@link worldOf} 的）；`expression-sampling.ts` 的 `ownSampling` 用。 */
export function claimWorld(job: ClaimJob): ExpressionWorld {
	return worldOf(job).world
}

function worldOf(job: ClaimJob): Sliced {
	let found = worlds.get(job.content)
	if (!found) {
		let resolver: LifecycleDomainResolver | undefined
		found = {
			world: new ExpressionWorld(job.resources),
			// 只讀公式的主張用不到，第一次要時才建。
			lifecycles: () => resolver ??= indexLifecycleResolver(new DerivedIndex({ nodes: [], references: [], resources: job.resources.map(resource => ({ ...resource, file: resource.file ?? '' })), diagnostics: [], config: { contributors: [] } })),
		}
	}
	worlds.delete(job.content)
	worlds.set(job.content, found)
	if (worlds.size > CLAIM_WORLD_LIMIT) worlds.delete(worlds.keys().next().value!)
	return found
}

async function claimIn({ world, lifecycles }: Sliced, { subject }: ClaimJob): Promise<unknown> {
	switch (subject.kind) {
		case 'definition': return samplePrepared(world, subject.id, lifecycles)
		case 'anchor': return sampleAnchor(world, subject.rule, subject.index, lifecycles)
		case 'effect': return checkEffectConflict(world, required(effectConflictSubjects(world, subject.operation).find(item => item.outcome === subject.outcome && item.noun === subject.noun)), lifecycles(), 'here')
		case 'effectValues': return checkEffectValues(world, required(effectValueSubjects(world, subject.rule).find(item => item.effect.index === subject.index)), lifecycles(), 'here')
		case 'effectResult': return checkEffectResult(world, required(effectResultSubject(world, subject.operation, subject.outcome, subject.noun)), lifecycles(), 'here')
		case 'choice': return checkChoice(world, required(choiceSubject(world, subject.operation, subject.outcome)), lifecycles(), 'here')
		case 'outcomeSelection': return checkOutcomeSelection(world, required(outcomeSelectionSubject(world, subject.operation)), lifecycles(), 'here')
		case 'invariant': return checkOperationInvariant(world, required(invariantSubject(world, subject.rule, subject.index)), lifecycles(), 'here')
		case 'boundary': return boundarySuggestions(world, subject.rule, subject.missing)
		case 'condition': return conditionInputs(world, subject.rule, subject.target)
		case 'expressionMutants': return assessExpressions(world, subject.rule, subject.definitions, subject.vectors, subject.limit)
		case 'stateClaim': return answerStateClaim(world, subject)
		case 'replay': return replayClaim(world, subject, lifecycles)
		case 'tableMutants': return assessTable(world, subject.rule, subject.vectors, subject.limit, lifecycles())
	}
}

/** 主張在切出來的內容裡一定找得到；找不到是切錯了，丟錯，不能當成沒有這個主張。 */
function required<T>(value: T | undefined): T {
	if (value === undefined) throw new Error('The claim is not in the content it was given; the slice of the claim is too small.')
	return value
}
