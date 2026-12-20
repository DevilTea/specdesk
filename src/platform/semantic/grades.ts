import type { Diagnostic } from '../../domain/validation'

/**
 * 問題的分級在節點內容檢查裡的範圍（21 §4「問題的分級」〔共識：D472〕；設計 research/modeling-extension §13）。
 *
 * 節點本身的檢查（`schema.ts` 的 `validateSemanticData` 和它呼叫的各個檢查）看兩級：
 * - **A 無法存放**：形狀、字面值、同一個資源內部的結構錯誤（重複、欄位組合不允許、引用同一個資源裡不存在的元素、必填的部分是空的）。寫入時拒絕。
 * - **B 資料不一致**：型別、單位、幣別、scale、循環（即使閉包在同一個資源裡）、型別定義自己矛盾（`min` 大於 `max`、範圍不在格點上、enum 沒有值）、
 *   值不合型別、例子列缺欄位要的值、欄的來源種類不對、`constrains` 指向自己或自己的 Feature、guard 的事件不是 condition 錨點的事件。寫入不擋，
 *   validate 報 error（實際上已刪除的資源降成 warning），擋 merge 和 G2，不能豁免。
 *
 * `'storage'` 只檢查 A 級（寫入的路徑用）；`'all'`（預設）兩級都檢查，給 validate 和其他「內容合不合法、能不能拿去分析」的判斷用
 * （B 級的內容不拿去分析，和以前寫入時就擋下一樣）。validate 用 {@link dataInconsistencies} 取出 B 級的診斷。
 * `'export'` 是 Gherkin 匯出用的：A 級，加上 B 級裡 11 §2 寫明匯出要擋的例子列缺值（列缺少輸入欄的值、步驟的值佔位指向的預期欄有列沒寫，
 * 匯出會缺值）；其他 B 級（例如單位錯誤）不擋匯出。
 */
export type CheckScope = 'storage' | 'export' | 'all'

/** 這個範圍要不要檢查 B 級（資料不一致）。 */
export function checksConsistency(scope: CheckScope | undefined): boolean {
	return scope === undefined || scope === 'all'
}

/** 這個範圍要不要檢查例子列缺值（B 級裡匯出也要擋的那一種，11 §2）。 */
export function checksMissingValues(scope: CheckScope | undefined): boolean {
	return scope !== 'storage'
}

/** 兩級都檢查的結果裡，只檢查 A 級時不會出現的診斷（B 級）。同一個診斷出現幾次就扣幾次。 */
export function dataInconsistencies<T extends Diagnostic>(all: readonly T[], storage: readonly Diagnostic[]): readonly T[] {
	const remaining = new Map<string, number>()
	for (const item of storage) remaining.set(diagnosticKey(item), (remaining.get(diagnosticKey(item)) ?? 0) + 1)
	return all.filter((item) => {
		const key = diagnosticKey(item)
		const count = remaining.get(key) ?? 0
		if (count === 0) return true
		remaining.set(key, count - 1)
		return false
	})
}

function diagnosticKey(item: Diagnostic): string {
	return JSON.stringify([item.code, item.path, item.message])
}
