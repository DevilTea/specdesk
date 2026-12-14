import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, isSha256Digest } from '../../domain/validation'

/**
 * Decision 的種類和綁定（W-03h2；11 §7.4〔共識：D76、D265、D278、D329〕〔推得：D353、D357〕，27 §4）。規則在
 * `src/server/projects/reviews.ts`（記錄）和 `src/platform/handoff/waivers.ts`（效力）；這裡是資料的形狀和驗證，資料庫的
 * `review_decisions.binding` 和歸檔的 `thread.json` 共用。
 *
 * - **種類**（D278）：`waive`（豁免已知矛盾）或 `accept_as_evidence`（接受為驗證依據）。沒有種類的 Decision 是一般的結論紀錄
 *   （D76），沒有這份資料。
 * - **綁定**（`binds[]`）：每一筆是節點（`{ node }`）或例子列（`{ node: <Scenario ID>, row: <列 ID> }`，D357）和它在記錄當下的
 *   digest（和留言 `seen.digest` 同一種：`pinDigestOf`，Lifecycle 是行為投影的 digest，D323、D339）。任何一個 digest 改變，這份
 *   Decision 的效力就失效（D329）；Decision 的說明被標記刪除時種類、綁定和效力都不變（D298）。
 * - **`finding`**：豁免的那一個矛盾，診斷碼加位置（`node`、`path`）。位置用 validate 那一層的元素 ID（改 `key` 不變，D353）；例子列的
 *   位置寫列 ID（`/examples/rows/<列 ID>/…`，{@link stableFindingPath}），不寫列在表裡的順序；Rule 的錨點沒有元素 ID、順序又沒有
 *   意義（11 §7.3），位置寫那筆錨點內容的 digest（`/anchors/sha256:…/…`〔判讀〕）。多個節點時必填；單一節點時選填，
 *   沒寫就涵蓋那個 digest 下的全部已知矛盾；`accept_as_evidence` 沒有 `finding`。
 *
 * 同一份內容只有一種寫法（歸檔的格式要求，`archive-format.ts`）：`binds` 依節點、列排序，不重複。
 */

export const DECISION_KINDS = ['waive', 'accept_as_evidence'] as const
export type DecisionKind = typeof DECISION_KINDS[number]

/** 綁定的一個節點或例子列，和記錄當下的 digest。 */
export type DecisionBind = Readonly<{ node: string; row?: string; digest: string }>

/** 豁免的那一個矛盾（11 §7.4：診斷碼加位置）。 */
export type DecisionFinding = Readonly<{ code: string; node: string; path: string }>

export type DecisionBinding = Readonly<{ kind: DecisionKind; binds: readonly DecisionBind[]; finding?: DecisionFinding }>

/**
 * schema 的上限：一份 Decision 最多綁幾個節點（RFC 沒有規定，D74 把大小上限留給實作）。數值讓最大的 `thread.json`（綁到上限、每個 ID 和
 * 說明都用最壞的跳脫寫法）放得進一個歸檔 commit（`REVIEW_ARCHIVE_COMMIT_MAX_BYTES`，review-archive-format.test.ts 驗證）。
 */
export const DECISION_BINDS_MAX = 500
const CODE_MAX = 200
const NODE_MAX = 100
const PATH_MAX = 2000

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

/** 綁定的單位：例子列是列 ID，其他是節點 ID（和 `pinDigestOf` 的鍵相同）。 */
export function bindUnit(bind: Readonly<{ node: string; row?: string }>): string {
	return bind.row ?? bind.node
}

function compareBinds(a: DecisionBind, b: DecisionBind): number {
	return compareCodeUnits(a.node, b.node) || compareCodeUnits(a.row ?? '', b.row ?? '')
}

/** 依固定的順序排好（同一份內容只有一種寫法）。 */
export function normalizeDecisionBinding(binding: DecisionBinding): DecisionBinding {
	return {
		kind: binding.kind,
		binds: [...binding.binds].sort(compareBinds).map(bind => ({ node: bind.node, ...(bind.row === undefined ? {} : { row: bind.row }), digest: bind.digest })),
		...(binding.finding ? { finding: { code: binding.finding.code, node: binding.finding.node, path: binding.finding.path } } : {}),
	}
}

/** 寫進資料庫和歸檔檔案的欄位（`finding` 沒有時不寫）。 */
export function decisionBindingJson(binding: DecisionBinding): Record<string, unknown> {
	const normalized = normalizeDecisionBinding(binding)
	return {
		kind: normalized.kind,
		binds: normalized.binds.map(bind => ({ node: bind.node, ...(bind.row === undefined ? {} : { row: bind.row }), digest: bind.digest })),
		...(normalized.finding ? { finding: { code: normalized.finding.code, node: normalized.finding.node, path: normalized.finding.path } } : {}),
	}
}

function text(value: unknown, max: number, allowEmpty = false): value is string {
	return typeof value === 'string' && value.length <= max && (allowEmpty || value !== '') && !value.includes('\u0000')
}

/**
 * 驗證並讀出種類和綁定（歸檔檔案的 schema 驗證，`archive-format.ts`；也用來讀資料庫的欄位）。`value` 是帶 `kind`、`binds` 和選填
 * `finding` 的物件，其他欄位不看（歸檔的 `decision` 物件直接傳進來）。`issue` 收到每一個問題（JSON Pointer 相對於 `path`）；有問題時
 * 回傳 undefined。
 */
export function parseDecisionBinding(value: Readonly<Record<string, unknown>>, path: string, issue: (path: string, message: string) => void): DecisionBinding | undefined {
	let ok = true
	const fail = (at: string, message: string) => {
		ok = false
		issue(at, message)
	}
	const kind = (DECISION_KINDS as readonly unknown[]).includes(value.kind) ? value.kind as DecisionKind : undefined
	if (kind === undefined) fail(`${path}/kind`, 'must be waive or accept_as_evidence.')
	const binds: DecisionBind[] = []
	if (!Array.isArray(value.binds) || value.binds.length === 0 || value.binds.length > DECISION_BINDS_MAX) fail(`${path}/binds`, `must be a list of 1 to ${DECISION_BINDS_MAX} bound nodes.`)
	else {
		for (const [index, item] of value.binds.entries()) {
			const at = `${path}/binds/${index}`
			if (!isRecord(item)) {
				fail(at, 'must be an object.')
				continue
			}
			for (const key of Object.keys(item)) if (key !== 'node' && key !== 'row' && key !== 'digest') fail(`${at}/${key}`, 'is not a known field.')
			if (!text(item.node, NODE_MAX)) fail(`${at}/node`, `must be a non-empty string of at most ${NODE_MAX} characters without NUL.`)
			if (Object.hasOwn(item, 'row') && !isUuidV7(item.row)) fail(`${at}/row`, 'must be a UUIDv7 (a row of a Scenario\'s examples table).')
			if (!isSha256Digest(item.digest)) fail(`${at}/digest`, 'must be a sha256 digest.')
			if (text(item.node, NODE_MAX) && isSha256Digest(item.digest) && (!Object.hasOwn(item, 'row') || isUuidV7(item.row))) binds.push({ node: item.node, ...(Object.hasOwn(item, 'row') ? { row: item.row as string } : {}), digest: item.digest })
		}
		if (ok) {
			for (let index = 1; index < binds.length; index += 1) {
				const order = compareBinds(binds[index - 1]!, binds[index]!)
				if (order === 0) fail(`${path}/binds/${index}`, 'binds the same node or row twice.')
				else if (order > 0) fail(`${path}/binds/${index}`, 'must be sorted by node, then row.')
			}
		}
	}
	let finding: DecisionFinding | undefined
	if (Object.hasOwn(value, 'finding')) {
		const at = `${path}/finding`
		if (!isRecord(value.finding)) fail(at, 'must be an object.')
		else {
			for (const key of Object.keys(value.finding)) if (key !== 'code' && key !== 'node' && key !== 'path') fail(`${at}/${key}`, 'is not a known field.')
			const { code, node, path: position } = value.finding
			if (!text(code, CODE_MAX)) fail(`${at}/code`, `must be a non-empty string of at most ${CODE_MAX} characters without NUL.`)
			if (!text(node, NODE_MAX)) fail(`${at}/node`, `must be a non-empty string of at most ${NODE_MAX} characters without NUL.`)
			if (!text(position, PATH_MAX, true) || (position !== '' && !position.startsWith('/'))) fail(`${at}/path`, `must be a JSON Pointer of at most ${PATH_MAX} characters.`)
			if (text(code, CODE_MAX) && text(node, NODE_MAX) && text(position, PATH_MAX, true)) finding = { code, node, path: position }
		}
		if (kind === 'accept_as_evidence') fail(at, 'does not go with accept_as_evidence (11 §7.4).')
	}
	else if (binds.length > 1) fail(`${path}/finding`, 'is required when more than one node is bound (D329).')
	if (!ok || kind === undefined) return undefined
	return { kind, binds, ...(finding ? { finding } : {}) }
}

/** 讀資料庫的欄位（只有 `store.ts` 寫這一欄，寫之前已經驗證）。 */
export function decisionBindingOfColumn(column: string | null): DecisionBinding | null {
	if (column === null) return null
	const value: unknown = JSON.parse(column)
	const parsed = isRecord(value) ? parseDecisionBinding(value, '', () => {}) : undefined
	if (!parsed) throw new Error('review_decisions.binding does not hold a Decision binding.')
	return parsed
}

const ROW_POSITION = /^\/examples\/rows\/(\d+)(\/.*)?$/u
const ANCHOR_POSITION = /^\/anchors\/(\d+)(\/.*)?$/u

/**
 * 診斷的位置換成不隨順序改變的寫法（11 §7.4〔推得：D353、D357〕）。validate 用順序回報兩種位置，而那個順序不算進 digest（只換順序
 * digest 不變，豁免卻會對到別的元素）：
 *
 * - 例子列（`/examples/rows/<順序>/…`）：每一列有自己的 digest（D357），換成列 ID。`rowIdAt` 回傳那個順序上的列 ID。
 * - Rule 的錨點（`/anchors/<順序>/…`）：錨點的順序沒有意義、不算修改（11 §7.3），錨點也沒有元素 ID，換成 `anchorKeyAt` 給的識別
 *   〔判讀：用錨點內容的 digest，見 `handoff/waivers.ts`〕。
 *
 * 查不到時位置不變。換過的寫法不是純數字，所以再換一次不會變。
 */
export function stableFindingPath(path: string, rowIdAt: (index: number) => string | undefined, anchorKeyAt: (index: number) => string | undefined = () => undefined): string {
	const row = ROW_POSITION.exec(path)
	if (row) {
		const id = rowIdAt(Number(row[1]))
		return id === undefined ? path : `/examples/rows/${id}${row[2] ?? ''}`
	}
	const anchor = ANCHOR_POSITION.exec(path)
	if (anchor) {
		const key = anchorKeyAt(Number(anchor[1]))
		return key === undefined ? path : `/anchors/${key}${anchor[2] ?? ''}`
	}
	return path
}
