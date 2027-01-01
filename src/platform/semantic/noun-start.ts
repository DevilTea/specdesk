import { definedByOf } from './defined-by'
import type { ExpressionWorld } from './expression-world'
import { INITIAL_FIELD, OUTSIDE_FIELD, PER_SYSTEM } from './noun-state'
import { finalSubject, isStoredNoun } from './noun-state-check'
import { outcomeEffects } from './operation-conclusions'

/**
 * 存下來的名詞不知道一開始的值（17 §9.4；和 §9.2 的 `noun.initial_missing` 同一個意思〔推得：D563〕）：沒有寫 `initial`、`outside`，建立它的主體的結果也不是每一個都用 `effect` 寫。
 * 由定義算出的、不是存下來的不算。建立它的主體的結果，是 `creates` 的 Lifecycle 和它走到同一個主體的（`finalSubject`）；整個系統只有一份的不會由操作建立。
 */
export function initialUnknown(world: ExpressionWorld, id: string): boolean {
	const noun = world.noun(id)
	if (!noun || definedByOf(noun.data) || Object.hasOwn(noun.data, INITIAL_FIELD) || Object.hasOwn(noun.data, OUTSIDE_FIELD) || !isStoredNoun(world, noun)) return false
	const subject = finalSubject(world, noun.data.per)
	const creators = subject === undefined || subject === PER_SYSTEM
		? []
		: world.operations().filter(operation => !operation.deleted).flatMap(operation => operation.outcomes.filter(outcome => outcome.creates !== undefined && finalSubject(world, { lifecycleId: outcome.creates }) === subject).map(outcome => outcomeEffects(world, operation.id, outcome.id)))
	return creators.length === 0 || creators.some(effects => !effects.some(({ effect }) => Object.hasOwn(effect.set, id)))
}
