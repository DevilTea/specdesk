import { isRecord } from '../../domain/validation'
import { storedExpressionText } from './expression-compile'
import { isListEdit, isListMap, ruleEffects, type RuleEffect } from './expression-format'
import type { ExpressionWorld } from './expression-world'
import { wholeFormula } from './list-map'
import { reached } from './noun-type'
import { outcomeEffects } from './operation-conclusions'

/**
 * `effect` 給人看的內容（Workbench 的 Rule 頁和操作頁）：每個名詞改成什麼，由結構產生文字（D306，和公式的 `text` 同一套寫法）。list 名詞分成移除、改、新增三段
 * （設計 docs/rfc/research/logic-extension.md §4.2），整份換掉時是那個清單公式。只在讀取時算，不存檔，MCP 的讀取不帶。
 */

/** 一個欄位的新值：`field` 是欄位的 `title`，沒有時是 `key`。 */
export type EffectFieldView = Readonly<{ field: string; text: string }>
/** `value`：純量和 `record` 的新值；`whole`：整份清單換成的內容；`items`：逐筆的改法，三段都可以沒有。`where` 是條件，沒有寫時每一筆都改。 */
export type EffectSetView = Readonly<{ noun: Readonly<{ id: string; key: string; title?: string }> }> & (
	| Readonly<{ kind: 'value' | 'whole'; text: string }>
	| Readonly<{ kind: 'items'; remove?: string; change?: Readonly<{ where?: string; set: readonly EffectFieldView[] }>; add?: readonly (readonly EffectFieldView[])[] }>
)
/** 一筆 `effect`：它的 Rule、結果的 ID，和改的每個名詞。 */
export type EffectView = Readonly<{ rule: string; outcome: string; sets: readonly EffectSetView[] }>

/** 手改 Git 寫壞的那一段當作沒有寫（validate 另外報）。 */
const part = (value: unknown): Readonly<Record<string, unknown>> | undefined => isRecord(value) ? value : undefined

function effectView(world: ExpressionWorld, rule: string, effect: RuleEffect): EffectView {
	const text = storedExpressionText(world)
	const fieldName = (id: string): string => world.fieldLabel(id) ?? id
	return {
		rule,
		outcome: effect.outcome,
		sets: Object.entries(effect.set).map(([id, entry]): EffectSetView => {
			const title = world.noun(id)?.data.title
			const noun = { id, key: world.keyOf(id) ?? id, ...(typeof title === 'string' ? { title } : {}) }
			const fields = (set: unknown, as?: unknown): readonly EffectFieldView[] => Object.entries(part(set) ?? {}).map(([field, value]) => ({ field: fieldName(field), text: text.expression(value, reached(id, as)) }))
			if (isListMap(entry)) return { noun, kind: 'items', change: { set: fields(entry.set, (entry as Readonly<{ as?: unknown }>).as) } }
			if (isListEdit(entry)) {
				const remove = part(entry.edit.remove)
				const change = part(entry.edit.change)
				const { add } = entry.edit
				return {
					noun,
					kind: 'items',
					...(remove ? { remove: text.predicate(remove.where, reached(id, remove.as)) } : {}),
					...(change ? { change: { ...(change.where === undefined ? {} : { where: text.predicate(change.where, reached(id, change.as)) }), set: fields(change.set, change.as) } } : {}),
					...(Array.isArray(add) ? { add: add.map(item => fields(part(item)?.record)) } : {}),
				}
			}
			return { noun, kind: world.noun(id)?.type?.type === 'list' && wholeFormula(entry) !== undefined ? 'whole' : 'value', text: text.expression(entry) }
		}),
	}
}

/** 一條 Rule 的全部 `effect`，照 `expression.effects` 的順序。 */
export function ruleEffectViews(world: ExpressionWorld, ruleId: string): readonly EffectView[] {
	return ruleEffects(world.rule(ruleId)?.data.expression).map(effect => effectView(world, ruleId, effect))
}

/** 一個操作的每個結果的 `effect`（沒有刪除的 Rule 的），照結果的順序。 */
export function operationEffectViews(world: ExpressionWorld, operationId: string): readonly EffectView[] {
	return (world.operation(operationId)?.outcomes ?? []).flatMap(outcome => outcomeEffects(world, operationId, outcome.id).map(({ rule, effect }) => effectView(world, rule, effect)))
}
