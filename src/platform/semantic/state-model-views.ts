import { isRecord } from '../../domain/validation'
import { claimConditions, claimSubjects, happensWith, isHappens, ruleClaims, type ClaimCondition } from './claim-format'
import { definedByOf } from './defined-by'
import type { DerivedIndex } from '../derived-index/index'
import { storedExpressionText } from './expression-compile'
import type { ExpressionWorld } from './expression-world'
import { indexWorld } from './index-contributors'
import { INITIAL_FIELD, OUTSIDE_FIELD, PER_SYSTEM } from './noun-state'
import { finalSubject, isStoredNoun } from './noun-state-check'
import type { ReachedItem } from './noun-type'
import { outcomeEffects } from './operation-conclusions'

/**
 * 狀態模型在讀取和交接裡多帶的內容（17 §9.4〔共識：D563〕），只在讀取時算，不存檔：
 *
 * - 名詞的 {@link initialUnknown}：分出一開始「沒有值」（`initial: null`）和「不知道」。
 * - Rule 的主張（{@link ruleClaimViews}）：種類、`for` 的名詞和每一個條件的文字，由結構產生（D306，和公式的 `text` 同一套寫法）。`{ happens }` 和 `{ state, in }` 只有這裡寫得出文字。
 *   還沒有檢查，每一條都帶 `checked: false`，讀的人才不會以為沒有報錯就是成立。
 */
export type StateModelViews = Readonly<{ initialUnknown?: true; claims?: readonly ClaimView[] }>

export function stateModelViews(index: DerivedIndex, node: Readonly<{ kind: string; id: string }>): StateModelViews {
	if (node.kind === 'noun') return initialUnknown(indexWorld(index), node.id) ? { initialUnknown: true } : {}
	const claims = node.kind === 'rule' ? ruleClaimViews(indexWorld(index), node.id) : []
	return claims.length > 0 ? { claims } : {}
}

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

export type ClaimView = Readonly<{
	id: string
	key: string
	title?: string
	kind: string
	/** 還沒有檢查成不成立：檢查主張的程式還沒做（17 §9.1、§9.4）。 */
	checked: false
	for?: readonly Readonly<{ id: string; key: string; title?: string }>[]
	conditions: readonly Readonly<{ field: ClaimCondition; text: string }>[]
}>

/** 一條 Rule 的主張，依 ID 排序。 */
export function ruleClaimViews(world: ExpressionWorld, ruleId: string): readonly ClaimView[] {
	const text = storedExpressionText(world, (value, expression, items) => claimPredicateText(world, value, expression, items))
	return ruleClaims(world.rule(ruleId)?.data.expression).map(({ id, key, title, claim }) => {
		const subjects = claimSubjects(claim).map((noun) => {
			const shown = world.noun(noun)?.data.title
			return { id: noun, key: world.keyOf(noun) ?? noun, ...(typeof shown === 'string' ? { title: shown } : {}) }
		})
		return {
			id,
			key,
			...(title === undefined ? {} : { title }),
			kind: String(claim.kind),
			checked: false as const,
			...(subjects.length > 0 ? { for: subjects } : {}),
			conditions: claimConditions(claim).map(field => ({ field, text: text.predicate(claim[field]) })),
		}
	})
}

/** 只有主張寫得出文字的條件；別的回 undefined，照公式的寫法。 */
function claimPredicateText(world: ExpressionWorld, value: Readonly<Record<string, unknown>>, expression: (value: unknown, items?: ReachedItem) => string, items: ReachedItem | undefined): string | undefined {
	if (isHappens(value)) {
		const { operationId, outcome } = isRecord(value.happens) ? value.happens : {}
		const operation = typeof operationId === 'string' ? world.operation(operationId) : undefined
		const result = operation?.outcomes.find(item => item.id === outcome)
		const name = typeof operation?.data.title === 'string' ? operation.data.title : typeof operationId === 'string' ? operationId : '?'
		const given = happensWith(value).map(([noun, item]) => {
			const title = world.noun(noun)?.data.title
			return `${typeof title === 'string' ? title : world.keyOf(noun) ?? noun} = ${expression(item, items)}`
		})
		return `${name} has just happened${outcome === undefined ? '' : ` with the outcome ${result?.title ?? String(outcome)}`}${given.length > 0 ? ` (${given.join(', ')})` : ''}`
	}
	if (!isRecord(value.state) || typeof value.state.lifecycleId !== 'string') return undefined
	const model = world.lifecycle(value.state.lifecycleId)?.model
	const shown = (id: unknown): string => typeof id === 'string' ? model?.keyOf(id) ?? id : '?'
	const member = Array.isArray(value.state.member) && value.state.member.length > 0 ? ` (${value.state.member.map(shown).join('.')})` : ''
	return `${model?.doc.subject.title ?? value.state.lifecycleId}${member} is in {${Array.isArray(value.in) ? value.in.map(shown).join(', ') : '?'}}`
}
