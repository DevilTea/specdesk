import { canonicalJsonBytes } from '../../domain/canonical-json'
import { isRecord } from '../../domain/validation'
import { stableFindingPath } from '../reviews/decision-binding'
import { breather } from '../semantic/breather'
import { specErrors } from '../semantic/claim-errors'
import { claimGate, claimMarks, type ClaimGate } from '../semantic/claim-plan'
import { indexWorld } from '../semantic/index-contributors'
import { ruleClaims, claimContentDigest } from '../semantic/claim-format'
import { CLAIM_OUT_OF_RANGE, withoutRepeatedRange, type CoveredRange } from '../semantic/state-claim-findings'
import type { DerivedIndex, IndexedNode, ValidationContext, ValidationDiagnostic, ValidationLevel } from './index'
import { sha256Digest } from './snapshot'

/**
 * `validate`（P1-04、F-01；21 §4、20 §7、22 §3，D110、D58、D321）：在衍生索引上做確定性的結構檢查，回傳每一個問題和它的等級。
 *
 * | 診斷碼 | 等級 | 檢查 | 依據 |
 * | --- | --- | --- | --- |
 * | `validation.unreadable_resource` | error | 檔案讀不懂（不是 UTF-8 JSON 物件、`id` 不是檔名、刪除標記不對、不是一般檔案） | 22 §3 的 schema、23 §4 第 4 點 |
 * | 各集合的 schema 診斷（例如 `semantic.*`、`decision_table.*` 的表格不一致、`asset.*`） | error | 繞過服務的內容不合法；Asset 的中繼資料和內容不一致 | 22 §3 的 schema、20 §8〔推得：D249〕 |
 * | `validation.duplicate_id` | error | 同一個內部 ID 出現在兩個以上的地方（繞過服務的檔案，例如同一個 ID 在兩個集合裡） | 20 §7「ID 唯一」 |
 * | `semantic.element_id_duplicate` | error | 同一個內嵌元素 ID（公式、Predicate、名詞的欄位和 enum 值，W-03d）出現在兩個以上的檔案，或和資源的 ID 相同 | 11 §2〔推得：D57、D321〕、20 §7 |
 * | `validation.name_duplicate` | error | 兩個以上沒有刪除的定義（F-02 是名詞的 `key`）同名，比對用 ASCII 小寫；每個定義各一筆，位置是它的名稱。例如兩個變更集各自新增同名的名詞，先後 merge 和同步 | 11 §2〔共識：D324、D341〕 |
 * | `validation.off_layout_file` | error | 語意資料夾（`semantic/` 和登記的集合目錄）、`assets/` 底下不符合版面的檔案 | 21 §4〔推得：D250、22 §3〕 |
 * | `validation.target_missing` | error | 引用的目標解析不到任何節點 | 21 §4、D110 |
 * | `validation.target_missing`、`validation.target_kind`、決策表的 error、`anchor.*` 的 error | warning | 持有引用的來源節點本身已軟刪除；來源復原之後照 error 那一列 | 21 §4〔共識：D257〕、〔推得：D257〕 |
 * | `validation.target_kind` | error | 目標存在、但種類不在這個關係或結構性引用允許的範圍（例如 Rule 的 `parent` 不是 Feature，或繞過服務的修改） | 21 §4〔推得：D110、D250〕（20 §7「關係合法」、22 §3「圖完整性」）、11 §2〔推得：D110、D321〕；寫入時只拒絕新加的關係（11 §2） |
 * | `validation.target_deleted` | warning | 目標存在、但已軟刪除（Rule 包括所屬的 Feature 已軟刪除）。Rule 的 `parent` 指向已軟刪除的 Feature 時，每個 Feature 合併成一筆（位置是 Feature 的檔案，列出 Rule 的數量和 ID），不每條 Rule 各報一筆：這些警告每次 merge 都會出現 | 21 §4、D58、D110、11 §2〔推得：D58、D110〕 |
 * | 決策表的 error（`decision_table.source_missing`、`source_kind`、`lifecycle_missing`、`member_missing`、`state_missing`、`cell_type`、`value_type`） | error | 欄的來源、輸出的名詞、Lifecycle、member 或狀態不存在、種類不對，儲存格或輸出的值不合來源的型別（W-03e） | 11 §8「validate 的 error」、D110、D241 |
 * | 決策表的 warning（`decision_table.source_deleted`、`lifecycle_deleted`） | warning | 來源或 Lifecycle 已軟刪除；實際上已刪除的 Rule 上的 error 也降成 warning | 11 §8、D110、D257、D376 |
 * | 決策表的 `advisory`（缺口、重疊、矛盾…） | advisory | bedrock 分析的建議性診斷，不擋 merge | 11 §8、D241、D326 |
 * | `event_path.lifecycle_missing`、`event_path.event_missing` | error | Scenario 的 `eventPath` 引用的 Lifecycle 或公開事件不存在 | 11 §7.5、21 §2、D110 |
 * | `event_path.lifecycle_deleted` | warning | `eventPath` 引用的 Lifecycle 已軟刪除 | 21 §4、D110 |
 * | `event_path.blocked`、`event_path.replay_incomplete` | advisory | `eventPath` 從初始狀態重放走不通，或超過檢查預算沒有重放 | 11 §7.5〔推得：D241〕 |
 * | `anchor.lifecycle_missing`、`anchor.event_missing`、`anchor.state_missing` | error | Rule 的錨點引用的 Lifecycle、公開事件或狀態不存在 | 11 §7.3、§7.4、21 §2、D110 |
 * | `anchor.not_condition_event` | error | condition 錨點的事件存在、但不是條件事件（結構性引用的目標種類不對） | 11 §7.3、21 §4〔推得：D110、D250〕 |
 * | `anchor.lifecycle_deleted` | warning | 錨點引用的 Lifecycle 已軟刪除（裡面的名稱不存在也只算這個） | 11 §7.4、D110 |
 * | `lifecycle.condition_event_unanchored` | advisory | 條件事件沒有 condition Rule（種類是未完成，`kind: 'unfinished'`，D276）；由操作觸發的條件事件，觸發它的操作上的 condition、permission Rule 也算 | 11 §7.3、§7.4、D232、D241、D463 (4) |
 * | `lifecycle.define_warning`、`assertion_failed`、`check_incomplete` 和整合層的 lint（`src/platform/semantic/lifecycle-lint.ts`） | advisory | 沒有軟刪除的 Lifecycle 的 merifold 檢查和整合層檢查，每一筆帶 `kind` | 11 §7.4、24 §1、D241、D265、D276 |
 * | `lifecycle.state_unreachable_under_guards`、`guard_check_incomplete`、`guard_value_changed_by_operation`；`assertion_failed` 照決策表的 guard 重新分類（`src/platform/semantic/guard-abstraction.ts`） | advisory | 有條件事件的 guard 或由操作觸發的事件的 Lifecycle：照 guard（決策表的 guard 和由操作推出的 guard）之下的結論改列資訊、保留已知矛盾附反例的值、guard 之下走不到的狀態是未完成，組合超過上限或表不能分析時檢查沒有完成；guard 讀的名詞被操作的結果改掉是資訊 | 11 §7.4、D396、D405、D463 (4)、D493 (4) |
 * | `anchor.event_triggered_by_operation`、`anchor.operation_reads_created_state` | error | 錨在由操作觸發的事件上的錨點（D463 (4)）；錨在操作上的 condition、permission 讀它 `creates` 的 Lifecycle 的狀態（D493 (3)）。Rule 實際上已刪除時是 warning | 11 §7.3〔推得：D463、D493〕 |
 * | `operation.event_unavailable_unhandled`、`operation.event_check_incomplete` | advisory | 結果觸發的事件在可達的快照不可用又沒有 `whenUnavailable`（未完成），或可達的快照超過檢查預算（檢查沒有完成；`src/platform/semantic/operation-lifecycle.ts`） | 11 §7.4、D463 (3)、D493 (3) |
 * | `noun.per_*`、`noun.outside_changed`、`noun.initial_*`、`lifecycle.per_*`（`src/platform/semantic/noun-state-check.ts`）；`operation.creates_unnamed`、`creates_shared_subject`、`when_exists_*`（`operation-creates.ts`）；`claim.*` 的 error（`claim-check.ts`，主張還不能寫） | error | 狀態模型的欄位寫得不對；持有它的資源已軟刪除時降成 warning | 17 §9.2〔共識：D563〕 |
 * | `semantic.text_looks_like_id` | advisory | 沒有實際上已刪除的 Rule statement、名詞 `definition`、Scenario 步驟（F-06）的文字片段裡有像內部 ID 的字串（`kind: 'information'`，不屬於 D276 的四種；F-03，`src/platform/semantic/fragments.ts`） | 21 §2〔共識：D324〕〔推得：D276、D324、D342〕 |
 * | `semantic.text_number_unmarked` | advisory | 沒有實際上已刪除、沒有標「不需要正規化」的 Rule 的 statement 文字片段裡有沒有標示的數字，每個文字片段一筆（`kind: 'information'`，不屬於 D276 的四種；W-08，`src/platform/semantic/normalization.ts`） | 11 §6〔共識：D413〕 |
 *
 * merge 前的驗證另外比對目標分支（{@link vanishedNodes}）：
 *
 * | 診斷碼 | 等級 | 檢查 | 依據 |
 * | --- | --- | --- | --- |
 * | `validation.resource_vanished` | error | 目標分支上存在的資源檔（集合資源，包括 Rule；Asset）在 merge 結果裡整個不見了（不是軟刪除），或同一個 ID 換成另一種資源 | 21 §4〔推得：D58、D134〕〔共識：D321〕 |
 *
 * - 已軟刪除的來源（Rule 包括所屬的 Feature 已軟刪除）持有的引用：目標不存在、種類不對、Lifecycle 名稱不存在都只警告
 *   （21 §4〔共識：D257〕〔推得：D257〕）。決策表的建議性診斷只算沒有刪除的 Rule（和讀取一致）。
 * - 合併前的限制只看 `error`（{@link blocksMerge}）；`warning` 照 22 §3 只警告；`advisory` 從不擋。
 * - 結果依檔案、位置、診斷碼排序，同樣的 Workspace 一定得到同樣的結果。
 */

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

function sortDiagnostics(list: readonly ValidationDiagnostic[]): readonly ValidationDiagnostic[] {
	return [...list].sort((a, b) => compareCodeUnits(a.file ?? '', b.file ?? '') || compareCodeUnits(a.path, b.path) || compareCodeUnits(a.code, b.code) || compareCodeUnits(a.node ?? '', b.node ?? '') || compareCodeUnits(a.message, b.message))
}

/** 上層已軟刪除的那一筆警告最多列幾個 ID。 */
const MAX_LISTED_CONTAINED = 20

function describe(node: IndexedNode): string {
	return `${node.kind} ${node.file}`
}

/** 在一個衍生索引上驗證（不比對其他分支），主張等到有結果；沒有結果時丟出 `ClaimRunError`。 */
export function validateDerivedIndex(index: DerivedIndex): Promise<readonly ValidationDiagnostic[]> {
	return validateWith(index, claimGate('wait'))
}

/**
 * 在一個衍生索引上驗證，主張怎麼處理照 `gate`（D499）。閘門是 `now` 時馬上有結果：還沒有結果的主張不在診斷裡，記在 `gate.open`，**呼叫端一定要看它**，不能把這份診斷
 * 當成全部。不是主張的檢查只看內容，每份索引算一次。
 */
export async function validateWith(index: DerivedIndex, gate: ClaimGate): Promise<readonly ValidationDiagnostic[]> {
	if (index.pendingAssetContent.length > 0) throw new TypeError('The Asset contents of this index are not checked yet; call withAssetContent first.')
	const claims = await claimDiagnostics(index, gate, { exampleRows: true })
	const { repeated, replaced } = covered.get(claims) ?? NOTHING_COVERED
	const found = sortDiagnostics([...(await contentDiagnostics(index)).map(item => replaced.get(item) ?? item), ...claims])
	covered.set(found, { repeated, replaced })
	return found
}

/** 一份驗證結果裡沒有列出來的（{@link coveredRanges}），和因此附上走法的既有的診斷。 */
type Covered = Pick<ReturnType<typeof withoutRepeatedRange>, 'repeated' | 'replaced'>
const NOTHING_COVERED: Covered = { repeated: [], replaced: new Map() }
const covered = new WeakMap<readonly ValidationDiagnostic[], Covered>()

/** 走得到的不合型別，既有的診斷已經說過，所以 {@link validateWith} 沒有列出來的（17 §9.2），和說過的是哪幾筆。既有的是本來就有的、走得到卻是新造成的時，比對的那一邊把它列回來（`new-contradictions.ts`，D594）。 */
export const coveredRanges = (found: readonly ValidationDiagnostic[]): readonly CoveredRange[] => covered.get(found)?.repeated ?? []

/** {@link validateWith} 只看主張的部分：不跑其他檢查，所以只想知道哪些主張還沒有結果時不必付整份驗證的時間（這時沒查完選不選得到的結果也不看例子列，D531，診斷會比 {@link validateWith} 多）。主張很多時分段做，中間讓別的請求做事。 */
export async function claimDiagnostics(index: DerivedIndex, gate: ClaimGate, options: Pick<ValidationContext, 'exampleRows'> = {}): Promise<readonly ValidationDiagnostic[]> {
	const context = { ...(index.config.context ?? {}), ...options, claims: gate, content: () => contentDiagnostics(index) }
	const found: ValidationDiagnostic[] = []
	const breathe = breather()
	for (const contributor of index.config.contributors) {
		if (!contributor.claims) continue
		for (const resource of index.resources) {
			if (resource.kind !== contributor.kind) continue
			found.push(...await contributor.claims(resource, index, context))
			await breathe()
		}
	}
	if (!found.some(item => item.code === CLAIM_OUT_OF_RANGE)) return found
	const { kept, repeated, replaced } = withoutRepeatedRange(index, found, await contentDiagnostics(index))
	covered.set(kept, { repeated, replaced })
	return kept
}

/** 一份索引要檢查的主張（`claim-plan.ts` 的 `claimMarks`）；狀態模型的主張帶上和 {@link claimDiagnostics} 一樣的錯。沒有這種主張時不看規格的錯。 */
export function indexClaimMarks(index: DerivedIndex): Promise<ReadonlySet<string>> {
	return claimMarks(indexWorld(index), async ({ rule, claim }) => specErrors(index, await contentDiagnostics(index)).ids(rule, claim))
}

const contents = new WeakMap<DerivedIndex, Promise<readonly ValidationDiagnostic[]>>()

/** 不是主張的檢查，每份索引算一次；失敗的不留著。Asset 的內容還沒有比對時少了那幾筆，只有 {@link claimDiagnostics} 可以用。 */
export function contentDiagnostics(index: DerivedIndex): Promise<readonly ValidationDiagnostic[]> {
	let found = contents.get(index)
	if (!found) {
		found = checkContent(index)
		contents.set(index, found)
		found.catch(() => contents.delete(index))
	}
	return found
}

async function checkContent(index: DerivedIndex): Promise<readonly ValidationDiagnostic[]> {
	const found: ValidationDiagnostic[] = [...index.diagnostics]

	// ID 唯一（20 §7）：每一份各報一筆，位置是它所在的檔案。
	for (const [id, nodes] of index.nodes) {
		if (nodes.length < 2) continue
		for (const node of nodes) {
			const others = nodes.filter(other => other !== node).map(describe)
			found.push({ level: 'error', code: 'validation.duplicate_id', path: '/', file: node.file, node: id, message: `${id} is also the ID of ${others.join(', ')}; an internal ID belongs to one resource (20 §7).` })
		}
	}

	// 名稱空間（11 §2〔共識：D324、D341〕）：沒有刪除的定義同名（ASCII 小寫比較）時，每個定義各報一筆，位置是它的名稱。已軟刪除的定義
	// 不佔名稱。兩個變更集各自加的同名在這裡擋 merge（兩個檔案沒有 Git 衝突，只有驗證抓得到）。
	for (const entries of index.names.values()) {
		const live = entries.filter(entry => !entry.deleted)
		if (new Set(live.map(entry => entry.id)).size < 2) continue
		for (const entry of live) {
			const others = live.filter(other => other.id !== entry.id).map(other => `${other.kind} ${other.id} (${other.key}, ${other.file})`)
			found.push({ level: 'error', code: 'validation.name_duplicate', path: entry.path, file: entry.file, node: entry.id, message: `The name ${entry.key} of the ${entry.kind} ${entry.id} is also the name of ${others.join(', ')}; names in the Workspace are unique ignoring case (D324, D341). Rename one of them before merging.` })
		}
	}

	// 內嵌元素的 ID 唯一（11 §2〔推得：D57、D321〕、20 §7）：同一個元素 ID 出現在兩個以上的檔案（例如兩個變更集各自把同一個 ID 帶進不同的
	// Rule），或和某個資源的 ID 相同，每一份各報一筆。同一個檔案裡的重複是那個檔案的 schema 錯誤。
	for (const [id, elements] of index.elements) {
		const nodes = index.resolve(id)
		const files = new Set(elements.map(element => element.file))
		if (files.size < 2 && nodes.length === 0) continue
		for (const element of elements) {
			const others = [...elements.filter(other => other.file !== element.file).map(other => `the ${other.kind} in ${other.file}`), ...nodes.map(describe)]
			found.push({ level: 'error', code: 'semantic.element_id_duplicate', path: element.path, file: element.file, node: id, message: `${id} is also the ID of ${[...new Set(others)].join(', ')}; an element ID belongs to one element (11 §2, 20 §7). Give one of them a new ID (${element.kind === 'outcome' ? 'write a new UUIDv7 as its id: without an id, an outcome keeps the one it has under the same key' : 'leave its id out when writing'}).` })
		}
	}

	// 引用的目標（21 §4、D110）。上層已軟刪除的資源依上層分組，最後每個上層報一筆。
	const deletedContainers = new Map<string, string[]>()
	for (const reference of index.references) {
		if (reference.resolvedBy === 'contributor') continue
		const targets = index.resolveTarget(reference.target)
		const at = { file: reference.file, path: reference.path, node: reference.source.id, target: reference.target }
		if (targets.length === 0) {
			// 來源本身已軟刪除時只警告，來源復原之後照 D110 擋 merge（21 §4〔共識：D257〕）。
			found.push(reference.source.deleted
				? { level: 'warning', code: 'validation.target_missing', ...at, message: `${reference.relation} of the deleted ${reference.source.kind} ${reference.source.id} names ${reference.target}, which does not exist; it only warns while the source is deleted, and blocks the merge once the source is restored (D257).` }
				: { level: 'error', code: 'validation.target_missing', ...at, message: `${reference.relation} names ${reference.target}, which does not exist (D110); fix or remove the reference before merging.` })
			continue
		}
		// 既有的種類不對的關係擋 merge：21 §4〔推得：D110、D250〕（20 §7「關係合法」、22 §3 圖完整性）；寫入時只拒絕新加的（11 §2）。
		if (reference.allowed && !targets.some(target => reference.allowed!.includes(target.kind))) {
			// 已刪除的來源持有的種類不對的關係也只警告（21 §4〔推得：D257〕）。
			found.push({ level: reference.source.deleted ? 'warning' : 'error', code: 'validation.target_kind', ...at, message: `${reference.relation} from a ${reference.source.kind} names ${reference.target}, a ${[...new Set(targets.map(target => target.kind))].join(' and ')}; it targets ${reference.allowed.join(', ')} (${reference.category === 'structural' ? '21 §2: a structural reference' : '21 §3, 11 §2'}).` })
			continue
		}
		if (targets.every(target => target.deleted)) {
			if (reference.container) deletedContainers.set(reference.target, [...(deletedContainers.get(reference.target) ?? []), reference.source.id])
			else found.push({ level: 'warning', code: 'validation.target_deleted', ...at, message: `${reference.relation} names ${reference.target}, which is deleted (D58, D110).` })
		}
	}
	for (const [id, sources] of deletedContainers) {
		const container = index.resolve(id).find(node => node.deleted)!
		const listed = [...new Set(sources)].sort()
		const shown = listed.slice(0, MAX_LISTED_CONTAINED)
		found.push({ level: 'warning', code: 'validation.target_deleted', file: container.file, path: '/', node: id, target: id, message: `The ${container.kind} ${id} is deleted, so its ${listed.length} ${listed.length === 1 ? 'Rule counts' : 'Rules count'} as deleted too (${shown.join(', ')}${listed.length > shown.length ? `, and ${listed.length - shown.length} more` : ''}); references to them only warn. Restore the ${container.kind} to bring them back, or delete them too (D58, D110, 11 §2).` })
	}

	// 每次 validate 一個 `run`：check 共用一次 validate 的狀態（例子表的求值預算，W-03f）。
	const context = { ...(index.config.context ?? {}), run: {} }
	const breathe = breather()
	for (const contributor of index.config.contributors) {
		if (!contributor.check) continue
		for (const resource of index.resources) {
			if (resource.kind !== contributor.kind) continue
			found.push(...await contributor.check(resource, index, context))
			await breathe()
		}
	}
	return found
}

/**
 * merge 前的驗證（`validation.resource_vanished`）：目標分支（`base`）上存在的資源檔（集合資源，D321 之後包括每條 Rule；Asset），在
 * merge 結果（`result`）裡仍然要存在，軟刪除的照樣算存在（21 §4〔共識：D321〕〔推得：D58、D134〕）。整個不見（例如繞過服務直接刪檔），
 * 或同一個 ID 換成另一種資源（例如 Story 檔刪掉、同 ID 的 Feature 檔出現）都算不見；Rule 換 `parent`（搬移）還是同一個 Rule 檔，不算。
 * 讀不懂的檔案照樣算存在（由 `validation.unreadable_resource` 報）。
 */
export function vanishedNodes(base: DerivedIndex, result: DerivedIndex): readonly ValidationDiagnostic[] {
	const found: ValidationDiagnostic[] = []
	for (const [id, nodes] of base.nodes) {
		const node = nodes[0]!
		const now = result.resolve(id)
		// 還要是同一個種類：ID 由工具配發、種類不會變（21 §4〔推得：D58、D134〕）。
		if (now.some(item => item.kind === node.kind)) continue
		found.push({ level: 'error', code: 'validation.resource_vanished', path: '/', file: node.file, node: id, message: now.length > 0
			? `The ${node.kind} ${id} is on the target branch (${node.file}) but in the result of the merge that ID is a ${now.map(item => item.kind).join(' and ')}; an ID keeps its kind, so the ${node.kind} is gone (21 §4, D134).`
			: `The ${node.kind} ${id} is on the target branch (${node.file}) but its file is gone from the result of the merge; resources are soft-deleted, not removed (21 §4, D58, D321).` })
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

/**
 * 診斷在 base 上「同一筆」的比對鍵（`validate_change_set` 的 `preExisting`，handoff §1.2.20；交接的 `readiness`，18 §2、D459）：等級、診斷碼、
 * 檔案、位置、節點和目標，不比訊息（Lifecycle 的反例等文字可能因為不相關的修改而不同）。
 */
export function diagnosticMatchKey(item: ValidationDiagnostic): string {
	return [item.level, item.code, item.file ?? '', item.path, item.node ?? '', item.target ?? ''].join('\u0000')
}

const OUTCOME_POSITION = /^\/outcomes\/(\d+)(\/.*)?$/u
/** 操作裡換順序不算修改的清單的一項（D516）：`/params/<i>`，或一個結果底下的 `/changes/<i>`、`/returns/<i>`、`/events/<i>`。 */
const OPERATION_ITEM_POSITION = /^\/(params|changes|returns|events)\/(\d+)(\/.*)?$/u

/**
 * 一份索引上診斷位置不隨順序改變的寫法（D483 (2)，比照它推得）：例子表的列索引換成那一列的 ID（`stableFindingPath`，和豁免的 finding 同一種寫法）、Rule 的錨點換成
 * 錨點內容的 digest（和豁免相同，`handoff/waivers.ts`）、操作的結果（`/outcomes/<i>`）換成結果的 ID，
 * 操作的 `params`、結果的 `changes`、`returns` 的一項換成名詞的 ID、`events` 的一項換成 Lifecycle 和事件的 ID（D516）。找不到時照原本的位置。
 */
export function stablePathIn(index: DerivedIndex): (node: string, path: string) => string {
	const resources = new Map<string, Readonly<Record<string, unknown>>>()
	for (const resource of index.resources) if (!resources.has(resource.id)) resources.set(resource.id, resource.data)
	const listOf = (node: string, field: string): readonly unknown[] => {
		const data = resources.get(node)
		const value = field === 'rows' ? (isRecord(data?.examples) ? data.examples.rows : undefined) : data?.[field]
		return Array.isArray(value) ? value : []
	}
	const cached = new Map<string, readonly (string | undefined)[]>()
	const ids = (node: string, field: 'rows' | 'anchors' | 'outcomes'): readonly (string | undefined)[] => {
		const key = `${node}\u0000${field}`
		let found = cached.get(key)
		if (!found) {
			const list = listOf(node, field)
			cached.set(key, found = field === 'anchors'
				? list.map(anchor => isRecord(anchor) ? sha256Digest(canonicalJsonBytes(anchor)) : undefined)
				: list.map(item => isRecord(item) && typeof item.id === 'string' ? item.id : undefined))
		}
		return found
	}
	const stableItem = (holder: unknown, path: string): string => {
		const [, field, position, rest] = OPERATION_ITEM_POSITION.exec(path) ?? []
		const list = field !== undefined && isRecord(holder) ? holder[field] : undefined
		const item: unknown = Array.isArray(list) ? list[Number(position)] : undefined
		const key = typeof item === 'string' ? item : isRecord(item) && typeof item.lifecycleId === 'string' && typeof item.event === 'string' ? `${item.lifecycleId}.${item.event}` : undefined
		return key === undefined ? path : `/${field}/${key}${rest ?? ''}`
	}
	return (node, path) => {
		const outcome = OUTCOME_POSITION.exec(path)
		if (outcome) {
			const at = Number(outcome[1])
			const id = ids(node, 'outcomes')[at]
			return id === undefined ? path : `/outcomes/${id}${stableItem(listOf(node, 'outcomes')[at], outcome[2] ?? '')}`
		}
		if (path.startsWith('/params/')) return stableItem(resources.get(node), path)
		return stableFindingPath(path, position => ids(node, 'rows')[position], position => ids(node, 'anchors')[position])
	}
}

/**
 * {@link diagnosticMatchKey} 在一份索引上的版本（D483 (2)）：位置換成不隨順序改變的寫法再比（{@link stablePathIn}：例子列換成列 ID、錨點換成內容的 digest、
 * 操作的結果換成結果 ID、操作的清單的一項換成它指的名詞或事件），在不符的列前面插一列、在前面插一個結果不會讓同一筆變成新的。診斷本身的 `path` 不變。merge（新造成的已知矛盾）、
 * `validate_change_set` 和交接的 `preExisting`（D459）都用這一個，兩邊各用自己的索引。狀態模型的主張另外帶內容的 digest：改寫過的主張問的是另一件事，不是同一筆（17 §5.4〔共識：D594〕）。
 */
export function diagnosticMatchKeyIn(index: DerivedIndex): (item: ValidationDiagnostic) => string {
	const stable = stablePathIn(index)
	const contents = new Map<string, ReadonlyMap<string, string>>()
	const contentOf = (node: string, path: string): string | undefined => {
		let own = contents.get(node)
		if (!own) contents.set(node, own = new Map(ruleClaims(index.resources.find(item => item.id === node)?.data.expression).map(item => [item.path, claimContentDigest(item.claim)])))
		return own.get(path)
	}
	return (item) => {
		const node = item.node
		const content = node !== undefined && item.level === 'advisory' && item.path.startsWith('/expression/claims/') ? contentOf(node, item.path) : undefined
		if (content !== undefined) return diagnosticMatchKey({ ...item, path: `${item.path}#${content}` })
		return node === undefined ? diagnosticMatchKey(item) : diagnosticMatchKey({ ...item, path: stable(node, item.path) })
	}
}

/**
 * 標出 base 上就有的項目：依 `items` 的順序，`key` 相同的項目 base 上有幾筆，就最多標幾筆。回傳和 `items` 一一對應的結果。validate 和交接的
 * `readiness` 用同一份，兩邊標的是同樣的診斷（D459）。
 */
export function markPreExisting<T>(items: readonly T[], base: readonly T[], key: (item: T) => string, baseKey: (item: T) => string = key): readonly boolean[] {
	const remaining = new Map<string, number>()
	for (const item of base) remaining.set(baseKey(item), (remaining.get(baseKey(item)) ?? 0) + 1)
	return items.map((item) => {
		const at = key(item)
		const left = remaining.get(at) ?? 0
		if (left > 0) remaining.set(at, left - 1)
		return left > 0
	})
}
