import { DerivedIndex } from '../derived-index/index'
import { setCheckLimits } from './check-limits'
import type { ClaimJob } from './claim-slice'
import type { LifecycleDomainResolver } from './decision-table-check'
import { sampleAnchor, sampleDefinition } from './expression-sampling'
import { ExpressionWorld } from './expression-world'
import { setGuardLimits } from './guard-limits'
import { indexLifecycleResolver } from './index-contributors'
import { checkEffectConflict, checkOperationInvariant, effectConflictSubjects, invariantSubject } from './operation-conclusions'

/** 最近用過的幾份世界：同一個操作的好幾個主張讀同樣的內容，合成和表的分析只算一次。 */
const WORLD_LIMIT = 4
const worlds = new Map<string, Readonly<{ world: ExpressionWorld; lifecycles: LifecycleDomainResolver }>>()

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

function worldOf(job: ClaimJob) {
	let found = worlds.get(job.content)
	if (!found) {
		const resources = job.resources.map(resource => ({ ...resource, file: resource.file ?? '' }))
		found = { world: new ExpressionWorld(job.resources), lifecycles: indexLifecycleResolver(new DerivedIndex({ nodes: [], references: [], resources, diagnostics: [], config: { contributors: [] } })) }
	}
	worlds.delete(job.content)
	worlds.set(job.content, found)
	if (worlds.size > WORLD_LIMIT) worlds.delete(worlds.keys().next().value!)
	return found
}

async function claimIn({ world, lifecycles }: Readonly<{ world: ExpressionWorld; lifecycles: LifecycleDomainResolver }>, { subject }: ClaimJob): Promise<unknown> {
	switch (subject.kind) {
		case 'definition': return sampleDefinition(world, subject.id)
		case 'anchor': return sampleAnchor(world, subject.rule, subject.index)
		case 'effect': return checkEffectConflict(world, required(effectConflictSubjects(world, subject.operation).find(item => item.outcome === subject.outcome && item.noun === subject.noun)), lifecycles, 'here')
		case 'invariant': return checkOperationInvariant(world, required(invariantSubject(world, subject.rule, subject.index)), lifecycles, 'here')
	}
}

/** 主張在切出來的內容裡一定找得到；找不到是切錯了，丟錯，不能當成沒有這個主張。 */
function required<T>(value: T | undefined): T {
	if (value === undefined) throw new Error('The claim is not in the content it was given; the slice of the claim is too small.')
	return value
}
