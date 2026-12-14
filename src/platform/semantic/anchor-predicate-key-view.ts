import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, type Diagnostic, type JsonValue } from '../../domain/validation'
import { anchorAssumeKeyView } from './expression-key-view'
import type { ExpressionWorld } from './expression-world'
import { nameMatch } from './names'

/**
 * invariant 錨點的 `predicate` 的 MCP 寫法（W-03g1；11 §7.3「錨點加選填的 `predicate`，存 Predicate 的 ID，MCP 寫名稱」〔推得：D110、D250、D312、D324〕）：
 *
 * - **輸入**（{@link resolveAnchorPredicateName}）：Predicate 的名稱或 ID。名稱和決策表的欄、公式的引用一樣在整批套用之後的 Workspace 上解析：先找這條 Rule
 *   自己的定義，再找名稱空間，只看沒有刪除的定義（D341）；找不到、同名的超過一個或不是 Predicate 時整批拒絕。ID 原樣存，Predicate 不存在或不是 Predicate
 *   照 D110 由 validate 報。
 * - **輸出**（{@link anchorPredicateKeyView}）：名稱原樣寫回會解析回同一個 ID 時寫名稱，否則寫 ID（和決策表的 key 檢視相同，所以讀到的內容原樣寫回，存檔逐字相同）。
 */

export const ANCHOR_PREDICATE_UNRESOLVED = 'semantic.anchor_predicate_unresolved'
export const ANCHOR_PREDICATE_AMBIGUOUS = 'semantic.anchor_predicate_ambiguous'

/** 一個用名稱寫的 `predicate` 換成 ID；換不到時回傳診斷（位置是 `path`）。 */
export function resolveAnchorPredicateName(name: string, rule: string, world: ExpressionWorld, path: string): Readonly<{ id: string } | { issue: Diagnostic }> {
	const own = world.definitionsOf(rule).filter(definition => nameMatch(definition.element.key) === nameMatch(name))
	if (own.length === 1) {
		return own[0]!.kind === 'predicate'
			? { id: own[0]!.id }
			: { issue: { code: ANCHOR_PREDICATE_UNRESOLVED, path, message: `${JSON.stringify(name)} names the ${own[0]!.kind} ${own[0]!.id} of this Rule, not a Predicate; an invariant anchor links a Predicate (11 §7.3).` } }
	}
	const entries = world.nameTable().get(nameMatch(name))
	const live = entries.filter(entry => !entry.deleted)
	if (live.length === 0) {
		const deleted = entries.filter(entry => entry.deleted)
		return { issue: { code: ANCHOR_PREDICATE_UNRESOLVED, path, message: `${JSON.stringify(name)} is not the name of a live Predicate in this change set after this batch.${deleted.length > 0 ? ` A deleted definition holds no name (D341): ${deleted.map(entry => `${entry.kind} ${entry.id}`).join(', ')}; restore it, or write its ID.` : ' Create it (in this batch or before), or check the spelling (names are camelCase, compared ignoring case).'} (11 §7.3)` } }
	}
	if (live.length > 1)
		return { issue: { code: ANCHOR_PREDICATE_AMBIGUOUS, path, message: `${JSON.stringify(name)} names more than one live definition (${live.map(entry => `${entry.kind} ${entry.id}`).join(', ')}); names are unique ignoring case and validate reports this as an error (D324, D341). Write the ID, or rename all but one first.` } }
	if (live[0]!.kind !== 'predicate')
		return { issue: { code: ANCHOR_PREDICATE_UNRESOLVED, path, message: `${JSON.stringify(name)} names the ${live[0]!.kind} ${live[0]!.id}, not a Predicate; an invariant anchor links a Predicate (11 §7.3).` } }
	return { id: live[0]!.id }
}

/** 寫入的 `predicate` 是不是要等整批套用之後才解析的名稱（不是 ID 的字串）。 */
export function isAnchorPredicateName(value: unknown): value is string {
	return typeof value === 'string' && value !== '' && !isUuidV7(value)
}

/** 讀取的 key 檢視：錨點的 `predicate` 寫回會解析回同一個 ID 時換成名稱（見檔頭），`assume` 裡的引用和 enum 字面值同理（`anchorAssumeKeyView`）。其他欄位照原樣。 */
export function anchorPredicateKeyView(anchors: unknown, rule: string, world: ExpressionWorld): unknown {
	if (!Array.isArray(anchors)) return anchors
	const expression = world.rule(rule)?.data.expression
	return anchors.map((anchor) => {
		if (!isRecord(anchor) || typeof anchor.predicate !== 'string') return anchor as JsonValue
		// `assume`（W-03g2，D368）：引用和 enum 字面值照 Rule 的 `expression` 的 key 檢視。
		const view = Object.hasOwn(anchor, 'assume') ? { ...anchor, assume: anchorAssumeKeyView(anchor.assume, expression, world) } : anchor
		const key = world.keyOf(anchor.predicate)
		if (key === undefined) return view as JsonValue
		const back = resolveAnchorPredicateName(key, rule, world, '')
		return 'id' in back && back.id === anchor.predicate ? { ...view, predicate: key } : view as JsonValue
	})
}
