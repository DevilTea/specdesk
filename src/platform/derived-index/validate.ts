import type { DerivedIndex, IndexedNode, ValidationDiagnostic, ValidationLevel } from './index'

/**
 * `validate`（P1-04；21 §4、20 §7、22 §3，D110、D58、D255）：在衍生索引上做確定性的結構檢查，回傳每一個問題和它的等級。
 *
 * | 診斷碼 | 等級 | 檢查 | 依據 |
 * | --- | --- | --- | --- |
 * | `validation.unreadable_resource` | error | 檔案讀不懂（不是 UTF-8 JSON 物件、`id` 不是檔名、刪除標記不對、不是一般檔案） | 22 §3 的 schema、23 §4 第 4 點 |
 * | 各集合的 schema 診斷（例如 `semantic.*`、`decision_table.*` 的表格不一致、`asset.*`） | error | 繞過服務的內容不合法；Asset 的中繼資料和內容不一致 | 22 §3 的 schema、20 §8〔推得：D249〕 |
 * | `validation.duplicate_id` | error | 同一個內部 ID 出現在兩個以上的地方（包括兩個檔案裡同一個內嵌節點 ID） | 20 §7「ID 唯一」、11 §2〔共識：D255〕 |
 * | `validation.target_missing` | error | 引用的目標解析不到任何節點 | 21 §4、D110 |
 * | `validation.target_kind` | error | 目標存在、但種類不在這個關係允許的範圍（例如 Rule 和 Clause 互轉之後留下的關係） | 21 §4、20 §7「關係合法」、22 §3「圖完整性」；寫入時不擋（11 §2〔推得：D110、D250〕） |
 * | `validation.target_deleted` | warning | 目標存在、但已軟刪除（內嵌節點包括所在的資源已軟刪除） | 21 §4、D58、D110 |
 * | 決策表的 `missing_target`（`decision_table.lifecycle_missing`、`state_missing`） | error | 條件引用的 Lifecycle、member 或狀態不存在 | 11 §8、D110、D241 |
 * | 決策表的 `deleted_target`（`decision_table.lifecycle_deleted`） | warning | 條件引用的 Lifecycle 已軟刪除 | 11 §8、D110 |
 * | 決策表的 `advisory`（缺口、重疊、矛盾…） | advisory | 檢查器的建議性診斷，不擋 merge | 11 §8、D241 |
 *
 * merge 前的驗證另外比對目標分支（{@link vanishedEmbeddedNodes}）：
 *
 * | 診斷碼 | 等級 | 檢查 | 依據 |
 * | --- | --- | --- | --- |
 * | `validation.embedded_node_vanished` | error | 目標分支上存在的內嵌節點 ID 在 merge 結果裡不見了（軟刪除的照樣算存在） | 11 §2〔推得：D252、D255〕 |
 *
 * - 已軟刪除的來源持有的引用照樣檢查：D110 和 22 §3 沒有依來源的狀態區分（見回報的 RFC 缺口）。決策表的建議性診斷只算沒有
 *   刪除的 Rule、Clause（和讀取一致，D252）。
 * - 合併前的限制只看 `error`（{@link blocksMerge}）；`warning` 照 22 §3 只警告；`advisory` 從不擋。
 * - 結果依檔案、位置、診斷碼排序，同樣的 Workspace 一定得到同樣的結果。
 */

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

function sortDiagnostics(list: readonly ValidationDiagnostic[]): readonly ValidationDiagnostic[] {
	return [...list].sort((a, b) => compareCodeUnits(a.file ?? '', b.file ?? '') || compareCodeUnits(a.path, b.path) || compareCodeUnits(a.code, b.code) || compareCodeUnits(a.node ?? '', b.node ?? '') || compareCodeUnits(a.message, b.message))
}

function describe(node: IndexedNode): string {
	return node.embedded ? `${node.kind} in ${node.file}` : `${node.kind} ${node.file}`
}

/** 在一個衍生索引上驗證（不比對其他分支）。 */
export async function validateDerivedIndex(index: DerivedIndex): Promise<readonly ValidationDiagnostic[]> {
	const found: ValidationDiagnostic[] = [...index.diagnostics]

	// ID 唯一（20 §7）；兩個檔案有同一個內嵌節點 ID 時擋 merge（D255）。每一份各報一筆，位置是它所在的地方。
	for (const [id, nodes] of index.nodes) {
		if (nodes.length < 2) continue
		for (const node of nodes) {
			const others = nodes.filter(other => other !== node).map(describe)
			found.push({ level: 'error', code: 'validation.duplicate_id', path: node.pointer === '' ? '/' : `${node.pointer}/id`, file: node.file, node: id, message: `${id} is also the ID of ${others.join(', ')}; an internal ID belongs to one node (20 §7). Remove one copy (D255).` })
		}
	}

	// 引用的目標（21 §4、D110）。
	for (const reference of index.references) {
		if (reference.resolvedBy === 'contributor') continue
		const targets = index.resolve(reference.target)
		const at = { file: reference.file, path: reference.path, node: reference.source.id, target: reference.target }
		if (targets.length === 0) {
			found.push({ level: 'error', code: 'validation.target_missing', ...at, message: `${reference.relation} names ${reference.target}, which does not exist (D110); fix or remove the reference before merging.` })
			continue
		}
		if (reference.allowed && !targets.some(target => reference.allowed!.includes(target.kind))) {
			found.push({ level: 'error', code: 'validation.target_kind', ...at, message: `${reference.relation} from a ${reference.source.kind} names ${reference.target}, a ${[...new Set(targets.map(target => target.kind))].join(' and ')}; it targets ${reference.allowed.join(', ')} (21 §3, 11 §2).` })
			continue
		}
		if (targets.every(target => target.deleted))
			found.push({ level: 'warning', code: 'validation.target_deleted', ...at, message: `${reference.relation} names ${reference.target}, which is deleted (D58, D110).` })
	}

	for (const contributor of index.config.contributors) {
		if (!contributor.check) continue
		for (const resource of index.resources) {
			if (resource.kind !== contributor.kind) continue
			found.push(...await contributor.check(resource, index, index.config.context ?? {}))
		}
	}
	return sortDiagnostics(found)
}

/**
 * merge 前的驗證：目標分支（`base`）上存在的內嵌節點 ID，在 merge 結果（`result`）裡仍然要存在，軟刪除的、換成另一種節點
 * （Rule 和 Clause 互轉）、搬到另一個檔案的都算存在（11 §2〔推得：D252、D255〕：兩個變更集各拿掉重複的一份，合起來讓 ID
 * 完全消失）。
 */
export function vanishedEmbeddedNodes(base: DerivedIndex, result: DerivedIndex): readonly ValidationDiagnostic[] {
	const found: ValidationDiagnostic[] = []
	for (const [id, nodes] of base.nodes) {
		const embedded = nodes.filter(node => node.embedded)
		if (embedded.length === 0 || result.resolve(id).length > 0) continue
		const node = embedded[0]!
		found.push({ level: 'error', code: 'validation.embedded_node_vanished', path: `${node.pointer}/id`, file: node.file, node: id, message: `The ${node.kind} ${id} is on the target branch (${node.file}) but not in the result of the merge; a Rule or Clause is soft-deleted, not removed, unless another copy of it remains (11 §2, D252, D255).` })
	}
	return sortDiagnostics(found)
}

export type ValidationSummary = Readonly<{ errors: number; warnings: number; advisories: number }>

export function summarizeValidation(list: readonly ValidationDiagnostic[]): ValidationSummary {
	const count = (level: ValidationLevel) => list.filter(item => item.level === level).length
	return { errors: count('error'), warnings: count('warning'), advisories: count('advisory') }
}

/** 擋 merge 的診斷（22 §3：merge 之後的結果通過全部驗證；已軟刪除的目標只警告，建議性診斷不擋）。 */
export function blocksMerge(list: readonly ValidationDiagnostic[]): readonly ValidationDiagnostic[] {
	return list.filter(item => item.level === 'error')
}
