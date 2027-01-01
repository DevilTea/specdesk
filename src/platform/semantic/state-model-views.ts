import { isRecord } from '../../domain/validation'
import { claimConditions, claimSubjects, happensWith, isHappens, ruleClaims, type ClaimCondition } from './claim-format'
import type { ClaimGate } from './claim-plan'
import { NOT_CHECKED, ruleClaimResults, type ClaimCheckView } from './claim-results'
import type { DerivedIndex } from '../derived-index/index'
import { storedExpressionText } from './expression-compile'
import type { ExpressionWorld } from './expression-world'
import { indexWorld } from './index-contributors'
import { initialUnknown } from './noun-start'
import type { ReachedItem } from './noun-type'

/**
 * 狀態模型在讀取和交接裡多帶的內容（17 §9.4〔共識：D563〕），只在讀取時算，不存檔：
 *
 * - 名詞的 {@link initialUnknown}：分出一開始「沒有值」（`initial: null`）和「不知道」。
 * - Rule 的主張（{@link ruleClaimViews}）：種類、`for` 的名詞和每一個條件的文字，由結構產生（D306，和公式的 `text` 同一套寫法）。`{ happens }` 和 `{ state, in }` 只有這裡寫得出文字。
 *   檢查到哪裡是 {@link ClaimCheckView}：沒有結果的帶 `checked: false`，讀的人才不會以為沒有報錯就是成立；有結果的帶結論、限定和走法（{@link checkedStateModelViews}）。
 */
export type StateModelViews = Readonly<{ initialUnknown?: true; claims?: readonly ClaimView[] }>

export function stateModelViews(index: DerivedIndex, node: Readonly<{ kind: string; id: string }>): StateModelViews {
	if (node.kind === 'noun') return initialUnknown(indexWorld(index), node.id) ? { initialUnknown: true } : {}
	const claims = node.kind === 'rule' ? ruleClaimViews(indexWorld(index), node.id) : []
	return claims.length > 0 ? { claims } : {}
}

/** {@link stateModelViews}，主張另外帶現在的結果；沒有結果的記在 `gate`。 */
export async function checkedStateModelViews(index: DerivedIndex, node: Readonly<{ kind: string; id: string }>, gate: ClaimGate): Promise<StateModelViews> {
	const views = stateModelViews(index, node)
	if (!views.claims) return views
	const results = await ruleClaimResults(index, node.id, gate)
	return { ...views, claims: views.claims.map(claim => ({ ...claim, ...results.get(claim.id) ?? NOT_CHECKED })) }
}

export type ClaimView = Readonly<{
	id: string
	key: string
	title?: string
	kind: string
	for?: readonly Readonly<{ id: string; key: string; title?: string }>[]
	conditions: readonly Readonly<{ field: ClaimCondition; text: string }>[]
}> & ClaimCheckView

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
			...NOT_CHECKED,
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
