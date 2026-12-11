import { isRecord, isSha256Digest } from '../../domain/validation'
import { resourceJsonBytes } from '../../persistence/file-native'
import { CONTENT_CATEGORIES } from '../projects/permissions'
import { REVIEW_MESSAGE_MAX_LENGTH } from './threads'

/**
 * 影響確認串的資料（P1-14；27 §3.1，D148、D149、D151、D152、D247、D275）。規則在 `src/server/projects/reviews.ts`；這裡是資料的
 * 形狀、驗證（資料庫的 `review_threads.impact` 和歸檔的 `thread.json` 共用），以及「哪個留言串涵蓋哪個資源」的判斷。
 *
 * - **一個留言串一個分類**（D148）：`category` 是受影響的內容分類（D130）。`affected` 是開的時候系統依 Impact（21 §5，D147）帶入的
 *   受影響節點清單（以節點為單位，D247），每一筆記下造成影響的引用（`via`：被改的上游節點、關係、方向），`upstream` 是這些上游節點
 *   和它們的分類（D23 判斷誰是改動者時用）。清單在開的時候固定，之後出現的受影響資源要另外確認（27 §3.1「新出現、還沒被任何確認串
 *   涵蓋的受影響資源，要補確認」）。
 * - **確認**（D151、D302）：resolve 時記下確認的時間點（變更集的 base、head 兩個 commit 和寫入序號），以及每個節點在確認當時的上游
 *   原因（`causes`，D302：確認綁定「下游資源 × 確認當時造成影響的上游」）。結果由系統判斷：清單裡這個變更集改過的記為 `adjusted`
 *   （已知道，已調整完畢），其餘記為 `unaffected`（已知道，沒有影響）。
 * - **再寫入**（D152、D302）：確認之後，確認當時的上游原因又被修改，或另一個上游被修改、而且它影響這個已確認的節點時，系統開的新
 *   留言串帶 `reopened`：被取代的舊確認（留言串和它的確認時間點）和自上次確認以來被修改的上游節點（狀態和前後的 digest）。舊留言串本身不變（27 §3.1：紀錄不變），取代的關係由
 *   {@link latestImpactThread} 從之後的留言串推出來。
 *
 * - **例子列**（W-03f；21 §5〔共識：D357〕，27 §3.1）：Impact 以例子列為單位，清單上的一列寫 `{ id: <列 ID>, kind: 'exampleRow', holder: <Scenario ID>, … }`
 *   （「Scenario 加列」），確認、`adjusted`、`unaffected` 和 `causes` 照列 ID 記。`holder` 選填，只有列有；歸檔格式照現在的規則，第一次公開發佈前維持 1
 *   （27 §4〔推得：D112、D329、D357〕）。
 *
 * 同一份內容只有一種寫法（歸檔的格式要求，`archive-format.ts`）：清單依檔案、ID 排序，`via` 依上游、關係、方向排序，`adjusted`、
 * `unaffected` 依 ID 排序。
 */

export type ImpactVia = Readonly<{ changed: string; relation: string; direction: 'referrer' | 'target' }>

/** 清單上的一個受影響節點（開的時候的狀態）。 */
export type ImpactListedNode = Readonly<{
	id: string
	kind: string
	file: string
	/** 開的時候已經軟刪除（21 §5：已軟刪除的引用方照樣列出並標明）。 */
	deleted: boolean
	/** 例子列（W-03f，D357）：持有它的 Scenario。 */
	holder?: string
	via: readonly ImpactVia[]
}>

/** 造成清單上的影響的上游節點。 */
export type ImpactUpstream = Readonly<{ id: string; kind: string; category: string | null }>

/** 再寫入時被取代的舊確認（D152：舊確認串的連結）。 */
export type ImpactPrevious = Readonly<{ thread: string; base: string; head: string }>

/** 自上次確認以來被修改的上游節點（D152：附上差異）和它的分類（D23 判斷改動者時用）。 */
export type ImpactModified = Readonly<{ id: string; kind: string; category: string | null; status: string; before: string | null; after: string | null }>

export type ImpactReopened = Readonly<{ previous: readonly ImpactPrevious[]; modified: readonly ImpactModified[] }>

/**
 * 一個節點被這個確認涵蓋的上游原因（D302：確認綁定「下游資源 × 上游」）：就是清單上列給確認的人看的那些（`via`，D151：確認的人看過
 * 清單後送出），之後才出現、沒有列在任何清單上的原因不算。
 */
export type ImpactCause = Readonly<{ node: string; upstream: readonly string[] }>

/**
 * resolve 時記下的確認（D151、D152、D302）。`targetGeneration`：確認時變更集的目標世代，改目標之後確認失效（比照核准，D182：Impact 是
 * 相對於目標分支算的）。
 */
export type ImpactConfirmation = Readonly<{ base: string; head: string; writeSequence: number; targetGeneration: number; adjusted: readonly string[]; unaffected: readonly string[]; causes: readonly ImpactCause[] }>

export type ImpactThreadData = Readonly<{
	category: string
	affected: readonly ImpactListedNode[]
	upstream: readonly ImpactUpstream[]
	reopened?: ImpactReopened
	confirmation?: ImpactConfirmation
}>

/**
 * schema 的上限：一個影響確認串的清單最多幾個節點、上游最多幾個（RFC 沒有規定，D74 把大小上限留給實作）。實際上一串列多少由
 * {@link splitImpactListing} 照歸檔的大小決定，這裡只是防止繞過服務的檔案寫了不合理的數字。
 */
export const IMPACT_THREAD_MAX_NODES = 2000
/** schema 的上限：一個節點在一串裡最多列幾個上游原因（超過時拆到好幾串，不截斷，{@link splitImpactListing}）。 */
export const IMPACT_VIA_MAX = 200
/**
 * `thread.json` 裡影響確認串資料以外的部分最多佔多少位元組：Decision 的說明最壞的寫法（每個字元 `\u00XX`）加上其他欄位的餘裕。
 */
export const IMPACT_ARCHIVE_OVERHEAD_BYTES = REVIEW_MESSAGE_MAX_LENGTH * 6 + 16 * 1024

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u
const NODE_STATUSES = ['added', 'removed', 'deleted', 'restored', 'modified', 'unchanged']

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

/** 依固定的順序排好（同一份內容只有一種寫法）。 */
export function normalizeImpactThreadData(data: ImpactThreadData): ImpactThreadData {
	const affected = [...data.affected]
		.map(node => ({ ...node, via: [...node.via].sort((a, b) => compareCodeUnits(a.changed, b.changed) || compareCodeUnits(a.relation, b.relation) || compareCodeUnits(a.direction, b.direction)) }))
		.sort((a, b) => compareCodeUnits(a.file, b.file) || compareCodeUnits(a.id, b.id))
	const upstream = [...data.upstream].sort((a, b) => compareCodeUnits(a.id, b.id))
	return {
		category: data.category,
		affected,
		upstream,
		...(data.reopened
			? { reopened: { previous: [...data.reopened.previous].sort((a, b) => compareCodeUnits(a.thread, b.thread)), modified: [...data.reopened.modified].sort((a, b) => compareCodeUnits(a.id, b.id)) } }
			: {}),
		...(data.confirmation
			? { confirmation: { ...data.confirmation, adjusted: [...data.confirmation.adjusted].sort(), unaffected: [...data.confirmation.unaffected].sort(), causes: [...data.confirmation.causes].map(cause => ({ node: cause.node, upstream: [...cause.upstream].sort() })).sort((a, b) => compareCodeUnits(a.node, b.node)) } }
			: {}),
	}
}

/** 寫進資料庫和歸檔檔案的 JSON（欄位依字母排序由寫入端處理；`reopened`、`confirmation` 沒有時不寫）。 */
export function impactThreadJson(data: ImpactThreadData): Record<string, unknown> {
	return jsonAsIs(normalizeImpactThreadData(data))
}

function jsonAsIs(normalized: ImpactThreadData): Record<string, unknown> {
	return {
		category: normalized.category,
		affected: normalized.affected.map(node => ({ id: node.id, kind: node.kind, file: node.file, deleted: node.deleted, ...(node.holder === undefined ? {} : { holder: node.holder }), via: node.via.map(item => ({ changed: item.changed, relation: item.relation, direction: item.direction })) })),
		upstream: normalized.upstream.map(item => ({ id: item.id, kind: item.kind, category: item.category })),
		...(normalized.reopened
			? { reopened: { previous: normalized.reopened.previous.map(item => ({ thread: item.thread, base: item.base, head: item.head })), modified: normalized.reopened.modified.map(item => ({ id: item.id, kind: item.kind, category: item.category, status: item.status, before: item.before, after: item.after })) } }
			: {}),
		...(normalized.confirmation
			? { confirmation: { base: normalized.confirmation.base, head: normalized.confirmation.head, writeSequence: normalized.confirmation.writeSequence, targetGeneration: normalized.confirmation.targetGeneration, adjusted: [...normalized.confirmation.adjusted], unaffected: [...normalized.confirmation.unaffected], causes: normalized.confirmation.causes.map(cause => ({ node: cause.node, upstream: [...cause.upstream] })) } }
			: {}),
	}
}

/**
 * 驗證並讀出影響確認串的資料（歸檔檔案的 schema 驗證，`archive-format.ts`；也用來讀資料庫的欄位）。`issue` 收到每一個問題（JSON
 * Pointer 相對於 `path`）；有問題時回傳 undefined。
 */
export function parseImpactThreadData(value: unknown, path: string, issue: (path: string, message: string) => void): ImpactThreadData | undefined {
	let ok = true
	const fail = (at: string, message: string) => {
		ok = false
		issue(at, message)
	}
	const keys = (raw: unknown, at: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> | undefined => {
		if (!isRecord(raw)) {
			fail(at, 'must be an object.')
			return undefined
		}
		for (const key of required) if (!Object.hasOwn(raw, key)) fail(`${at}/${key}`, 'is required.')
		for (const key of Object.keys(raw)) if (!required.includes(key) && !optional.includes(key)) fail(`${at}/${key}`, 'is not a known field.')
		return raw
	}
	const text = (raw: unknown, at: string, max: number): string => {
		if (typeof raw !== 'string' || raw === '' || raw.length > max || raw.includes('\u0000')) {
			fail(at, `must be a non-empty string of at most ${max} characters without NUL.`)
			return ''
		}
		return raw
	}
	const commit = (raw: unknown, at: string): string => {
		if (typeof raw !== 'string' || !COMMIT_ID.test(raw)) {
			fail(at, 'must be a full commit ID.')
			return ''
		}
		return raw
	}
	const digest = (raw: unknown, at: string): string | null => {
		if (raw === null) return null
		if (!isSha256Digest(raw)) {
			fail(at, 'must be a sha256:<hex> digest or null.')
			return null
		}
		return raw
	}
	const list = (raw: unknown, at: string, max: number): unknown[] => {
		if (!Array.isArray(raw) || raw.length > max) {
			fail(at, `must be a list of at most ${max} entries.`)
			return []
		}
		return raw as unknown[]
	}
	const ids = (raw: unknown, at: string): string[] => list(raw, at, IMPACT_THREAD_MAX_NODES).map((item, index) => text(item, `${at}/${index}`, 100))

	const record = keys(value, path, ['category', 'affected', 'upstream'], ['reopened', 'confirmation'])
	if (!record) return undefined
	const category = text(record.category, `${path}/category`, 64)
	if (category !== '' && !(CONTENT_CATEGORIES as readonly string[]).includes(category)) fail(`${path}/category`, `must be a content category (${CONTENT_CATEGORIES.join(', ')}).`)
	const affectedRaw = list(record.affected, `${path}/affected`, IMPACT_THREAD_MAX_NODES)
	if (affectedRaw.length === 0) fail(`${path}/affected`, 'lists at least one affected node.')
	const affected: ImpactListedNode[] = affectedRaw.map((item, index) => {
		const at = `${path}/affected/${index}`
		const node = keys(item, at, ['id', 'kind', 'file', 'deleted', 'via'], ['holder'])
		if (!node) return { id: '', kind: '', file: '', deleted: false, via: [] }
		if (typeof node.deleted !== 'boolean') fail(`${at}/deleted`, 'must be true or false.')
		const via = list(node.via, `${at}/via`, IMPACT_VIA_MAX).map((entry, position) => {
			const where = `${at}/via/${position}`
			const raw = keys(entry, where, ['changed', 'relation', 'direction'])
			if (!raw) return { changed: '', relation: '', direction: 'referrer' as const }
			if (raw.direction !== 'referrer' && raw.direction !== 'target') fail(`${where}/direction`, 'must be referrer or target.')
			return { changed: text(raw.changed, `${where}/changed`, 100), relation: text(raw.relation, `${where}/relation`, 64), direction: raw.direction === 'target' ? 'target' as const : 'referrer' as const }
		})
		return {
			id: text(node.id, `${at}/id`, 100),
			kind: text(node.kind, `${at}/kind`, 64),
			file: text(node.file, `${at}/file`, 1024),
			deleted: node.deleted === true,
			...(node.holder === undefined ? {} : { holder: text(node.holder, `${at}/holder`, 100) }),
			via,
		}
	})
	const upstream: ImpactUpstream[] = list(record.upstream, `${path}/upstream`, IMPACT_THREAD_MAX_NODES).map((item, index) => {
		const at = `${path}/upstream/${index}`
		const raw = keys(item, at, ['id', 'kind', 'category'])
		if (!raw) return { id: '', kind: '', category: null }
		const itemCategory = raw.category === null ? null : text(raw.category, `${at}/category`, 64)
		return { id: text(raw.id, `${at}/id`, 100), kind: text(raw.kind, `${at}/kind`, 64), category: itemCategory }
	})
	let reopened: ImpactReopened | undefined
	if (record.reopened !== undefined) {
		const raw = keys(record.reopened, `${path}/reopened`, ['previous', 'modified'])
		if (raw) {
			const previous = list(raw.previous, `${path}/reopened/previous`, IMPACT_THREAD_MAX_NODES).map((item, index) => {
				const at = `${path}/reopened/previous/${index}`
				const entry = keys(item, at, ['thread', 'base', 'head'])
				return entry ? { thread: text(entry.thread, `${at}/thread`, 100), base: commit(entry.base, `${at}/base`), head: commit(entry.head, `${at}/head`) } : { thread: '', base: '', head: '' }
			})
			const modified = list(raw.modified, `${path}/reopened/modified`, IMPACT_THREAD_MAX_NODES).map((item, index) => {
				const at = `${path}/reopened/modified/${index}`
				const entry = keys(item, at, ['id', 'kind', 'category', 'status', 'before', 'after'])
				if (!entry) return { id: '', kind: '', category: null, status: '', before: null, after: null }
				if (!NODE_STATUSES.includes(entry.status as string)) fail(`${at}/status`, `must be one of ${NODE_STATUSES.join(', ')}.`)
				return { id: text(entry.id, `${at}/id`, 100), kind: text(entry.kind, `${at}/kind`, 64), category: entry.category === null ? null : text(entry.category, `${at}/category`, 64), status: String(entry.status), before: digest(entry.before, `${at}/before`), after: digest(entry.after, `${at}/after`) }
			})
			if (previous.length === 0) fail(`${path}/reopened/previous`, 'lists at least one earlier confirmation.')
			reopened = { previous, modified }
		}
	}
	let confirmation: ImpactConfirmation | undefined
	if (record.confirmation !== undefined) {
		const raw = keys(record.confirmation, `${path}/confirmation`, ['base', 'head', 'writeSequence', 'targetGeneration', 'adjusted', 'unaffected', 'causes'])
		if (raw) {
			if (typeof raw.writeSequence !== 'number' || !Number.isSafeInteger(raw.writeSequence) || raw.writeSequence < 0) fail(`${path}/confirmation/writeSequence`, 'must be a non-negative integer.')
			if (typeof raw.targetGeneration !== 'number' || !Number.isSafeInteger(raw.targetGeneration) || raw.targetGeneration < 0) fail(`${path}/confirmation/targetGeneration`, 'must be a non-negative integer.')
			const causes = list(raw.causes, `${path}/confirmation/causes`, IMPACT_THREAD_MAX_NODES).map((item, index) => {
				const at = `${path}/confirmation/causes/${index}`
				const entry = keys(item, at, ['node', 'upstream'])
				return entry ? { node: text(entry.node, `${at}/node`, 100), upstream: list(entry.upstream, `${at}/upstream`, IMPACT_VIA_MAX).map((id, position) => text(id, `${at}/upstream/${position}`, 100)) } : { node: '', upstream: [] }
			})
			confirmation = { base: commit(raw.base, `${path}/confirmation/base`), head: commit(raw.head, `${path}/confirmation/head`), writeSequence: Number(raw.writeSequence), targetGeneration: Number(raw.targetGeneration), adjusted: ids(raw.adjusted, `${path}/confirmation/adjusted`), unaffected: ids(raw.unaffected, `${path}/confirmation/unaffected`), causes }
		}
	}
	if (!ok) return undefined
	const data: ImpactThreadData = { category, affected, upstream, ...(reopened ? { reopened } : {}), ...(confirmation ? { confirmation } : {}) }
	// 同一份內容只有一種寫法：順序要和 {@link normalizeImpactThreadData} 相同。
	if (JSON.stringify(jsonAsIs(data)) !== JSON.stringify(impactThreadJson(data))) {
		issue(path, 'lists its entries out of order (affected by file and ID, via by upstream, relation and direction, the rest by ID).')
		return undefined
	}
	return data
}

/** 影響確認串（資料庫或歸檔裡的）在判斷涵蓋關係時要的欄位。 */
export type ImpactThreadEntry = Readonly<{ id: string; state: string; closedBy: string | null; impact: ImpactThreadData }>

/** 這串的清單有沒有列出「這個節點 × 這個上游」（D302）。 */
export function listsImpactPair(thread: ImpactThreadEntry, nodeId: string, upstream: string): boolean {
	return thread.impact.affected.some(node => node.id === nodeId && node.via.some(via => via.changed === upstream))
}

/**
 * 涵蓋「這個節點 × 這個上游」的最新的影響確認串（27 §3.1：merge 前只看最新的確認；D302：確認以「下游資源 × 上游」為單位）：
 * `threads` 依建立的順序（UUIDv7 的 ID 順序）排好，回傳最後一個清單裡列了這一對的留言串。之前的留言串對這一對的確認就是「已被之後的
 * 修改取代」（D152）。
 */
export function latestImpactThreadFor<T extends ImpactThreadEntry>(threads: readonly T[], nodeId: string, upstream: string): T | undefined {
	for (let index = threads.length - 1; index >= 0; index--) if (listsImpactPair(threads[index]!, nodeId, upstream)) return threads[index]
	return undefined
}

/** 清單裡有這個節點的最新影響確認串（不分上游；顯示用）。 */
export function latestImpactThread<T extends ImpactThreadEntry>(threads: readonly T[], nodeId: string): T | undefined {
	for (let index = threads.length - 1; index >= 0; index--) if (threads[index]!.impact.affected.some(node => node.id === nodeId)) return threads[index]
	return undefined
}

/** `thread` 清單上的「節點 × 上游」被之後哪個留言串取代（D152）：之後第一個也列了這一對的留言串。 */
export function supersededImpactNodes<T extends ImpactThreadEntry>(threads: readonly T[], thread: T): readonly Readonly<{ id: string; upstream: string; by: string }>[] {
	const position = threads.findIndex(item => item.id === thread.id)
	if (position < 0) return []
	const later = threads.slice(position + 1)
	return thread.impact.affected.flatMap(node => [...new Set(node.via.map(via => via.changed))].sort().flatMap((upstream) => {
		const by = later.find(item => listsImpactPair(item, node.id, upstream))
		return by ? [{ id: node.id, upstream, by: by.id }] : []
	}))
}

/** 每一串可以用多少位元組放影響確認串的資料：歸檔 commit 的上限留四分之一的餘裕，再扣掉 `thread.json` 其他部分最壞的大小。 */
export function impactThreadBudget(maxCommitBytes: number): number {
	return Math.max(Math.floor(maxCommitBytes * 3 / 4) - IMPACT_ARCHIVE_OVERHEAD_BYTES, 4 * 1024)
}

/**
 * 這串確認之後寫進 `thread.json` 的影響確認串資料最大有多大（位元組）：照最壞的確認紀錄（最長的 commit ID、最大的數字、每個節點都記在
 * 結果和原因裡）算，寫法和歸檔相同。
 */
export function impactArchiveBytes(data: ImpactThreadData): number {
	const worst: ImpactThreadData = {
		...data,
		confirmation: {
			base: 'f'.repeat(64),
			head: 'f'.repeat(64),
			writeSequence: Number.MAX_SAFE_INTEGER,
			targetGeneration: Number.MAX_SAFE_INTEGER,
			adjusted: [],
			unaffected: data.affected.map(node => node.id),
			causes: data.affected.map(node => ({ node: node.id, upstream: [...new Set(node.via.map(via => via.changed))] })),
		},
	}
	return resourceJsonBytes({ impact: impactThreadJson(worst) }, 'impact confirmation thread').length
}

/**
 * 把要列的節點拆成好幾串（27 §3.1；歸檔的大小上限 D74、D99）：每一串確認之後的 `thread.json` 放得進 `budget`（{@link impactThreadBudget}），
 * 清單、上游和每個節點的原因都在 schema 的上限裡（{@link IMPACT_THREAD_MAX_NODES}、{@link IMPACT_VIA_MAX}）。原因太多的節點拆成好幾段放在
 * 不同的串（同一串裡一個節點只出現一次），不截斷；拆的時候同一個上游的引用（不同的關係、方向）放在同一段，所以每一對「節點 × 上游」
 * 剛好在一串裡。`build` 把一串的清單組成完整的資料（帶上游、
 * `reopened`），用來量大小。
 */
export function splitImpactListing(nodes: readonly ImpactListedNode[], budget: number, build: (listed: readonly ImpactListedNode[]) => ImpactThreadData): readonly (readonly ImpactListedNode[])[] {
	const pieces = nodes.flatMap((node) => {
		// 依上游分組，一組不拆開（一對「節點 × 上游」只在一段裡）；只有單一上游的引用就超過上限時才不得不切開那一組。
		const groups = new Map<string, ImpactListedNode['via'][number][]>()
		for (const via of node.via) groups.set(via.changed, [...(groups.get(via.changed) ?? []), via])
		const parts: ImpactListedNode[] = []
		let current: ImpactListedNode['via'][number][] = []
		const flush = () => {
			if (current.length > 0) parts.push({ ...node, via: current })
			current = []
		}
		for (const group of groups.values()) {
			if (current.length + group.length > IMPACT_VIA_MAX) flush()
			for (let start = 0; start < group.length; start += IMPACT_VIA_MAX) {
				const slice = group.slice(start, start + IMPACT_VIA_MAX)
				if (current.length + slice.length > IMPACT_VIA_MAX) flush()
				current.push(...slice)
			}
		}
		flush()
		return parts.length > 0 ? parts : [node]
	})
	const empty = impactArchiveBytes(build([]))
	const fits = (listed: readonly ImpactListedNode[]) => {
		const data = build(listed)
		return listed.length <= IMPACT_THREAD_MAX_NODES && data.upstream.length <= IMPACT_THREAD_MAX_NODES && impactArchiveBytes(data) <= budget
	}
	const chunks: ImpactListedNode[][] = []
	let current: ImpactListedNode[] = []
	let estimate = empty
	let upstream = new Set<string>()
	for (const piece of pieces) {
		// 估計值偏大（共用的上游也各算一次），最後再照實際的大小確認。
		const cost = impactArchiveBytes(build([piece])) - empty
		const added = new Set([...upstream, ...piece.via.map(via => via.changed)])
		if (current.length > 0 && (current.some(item => item.id === piece.id) || current.length + 1 > IMPACT_THREAD_MAX_NODES || added.size > IMPACT_THREAD_MAX_NODES || estimate + cost > budget)) {
			chunks.push(current)
			current = []
			estimate = empty
			upstream = new Set()
		}
		current.push(piece)
		estimate += cost
		for (const via of piece.via) upstream.add(via.changed)
	}
	if (current.length > 0) chunks.push(current)
	// 照實際的大小確認；還是放不下的對半拆（一段只有一個節點時已經是最小的單位）。
	const result: (readonly ImpactListedNode[])[] = []
	const settle = (chunk: readonly ImpactListedNode[]): void => {
		if (chunk.length <= 1 || fits(chunk)) result.push(chunk)
		else {
			const middle = Math.ceil(chunk.length / 2)
			settle(chunk.slice(0, middle))
			settle(chunk.slice(middle))
		}
	}
	for (const chunk of chunks) settle(chunk)
	return result
}
