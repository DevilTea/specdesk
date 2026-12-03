import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import { ASSET_RESOURCE_KIND } from '../../persistence/assets'
import { resourceJsonByteLength, type ResourceCollectionDefinition } from '../../persistence/file-native'
import { MAX_RESOURCE_BYTES, type ContributedResource, type IndexContributor, type IndexedResource } from '../derived-index/index'

/**
 * 主題（P1-09；10 §1–§4、20 §2；D63、D64、D65、D143、D144、D147、D153）：粗略的想法，核心的獨立資源。
 *
 * - **存放**：`topics/<id>.json`，每個主題一個檔案（20 §2）；ID 由工具配發的 UUIDv7（D57、D134），呼叫端不能指定。
 * - **內容**（10 §2〔共識：D153〕；檔案是內部格式，D54，欄位名稱是實作的細節）：
 *
 *   | 欄位 | 10 §2 | 規則 |
 *   | --- | --- | --- |
 *   | `title` | 標題：簡短的名稱 | 必填，一行，去掉空白後不能是空的 |
 *   | `summary` | 想法簡述：自然語言描述 | 選填的文字，可以多行；有寫就不能是空的 |
 *   | `userStories` | user story 草稿：自由文字（10 §4），還不是正式的 Story 節點 | 選填的文字列表；有寫就至少一句，每一句不能是空的 |
 *   | `links` | 參考資料：連結 | 選填的 https 網址列表；不重複，有寫就至少一個，每個最多 {@link MAX_TOPIC_LINK_LENGTH} 字元 |
 *   | `references` | 參考資料：截圖、手繪稿（Asset） | 選填的 Asset 內部 ID 列表；UUIDv7、不重複，有寫就至少一個 |
 *   | `status` | 狀態（10 §3〔共識：D64〕）：進行中、已封存 | 必填，`active` 或 `archived`；服務建立時預設 `active` |
 *
 *   草圖（10 §2 最後一列）存在草圖那邊，用 `derivedFrom` 指向主題，主題本身不記；草圖在之後的階段。
 * - **不屬於任何 Partition**（10 §1、D64）：驗證是嚴格的，多出來的欄位（例如 `partitionId`）一律拒絕。
 * - **待確認問題**（D65）是錨定在主題上的 Review 留言串（P1-10），主題本身沒有問題清單的欄位。
 * - **參考資料 → Asset** 是結構性引用（21 §2：資源內容的一部分；不是 21 §3 的九種關係），進衍生索引，目標的存在、種類和軟刪除照
 *   D110、D257 由 validate 檢查（不擋寫入）；也是 Asset 的引用來源，「沒有引用的 Asset」看得到（D115，`src/server/projects/topics.ts`）。
 * - **語意節點 → 主題**用 `derivedFrom`（D63，21 §3），存在語意節點上（`src/platform/semantic/schema.ts`）。
 * - **不是權威內容**：Impact 裡主題不算受影響，`derivedFrom` 也不算（D147，`src/product/workspace-impact.ts`）；分類 `topic`
 *   （22 §1.1、D130），核准規則預設 0（D143，`src/platform/change-sets/approvals.ts`）。
 * - **軟刪除**（D58）：儲存引擎的刪除標記，保留 ID 和內容，可以復原；和「已封存」是兩回事：已封存的主題照樣列出、可以被引用。
 * - **大小**：寫出來的檔案最多 {@link MAX_TOPIC_FILE_BYTES} 位元組（和範例資料相同，衍生索引單一資源檔上限的一半，服務寫得進去的主題
 *   驗證一定讀得懂）；列表最多 {@link MAX_TOPIC_LIST_ITEMS} 項。實作的上限，不是規格。
 */

export const TOPIC_RESOURCE_KIND = 'topic'
export const TOPIC_DIRECTORY = 'topics'

/** 主題的兩種狀態（10 §3、D64）：進行中、已封存。 */
export const TOPIC_STATUSES = Object.freeze(['active', 'archived'] as const)
export type TopicStatus = typeof TOPIC_STATUSES[number]

/** 參考資料的欄位。 */
export const TOPIC_REFERENCES_FIELD = 'references'

/** 參考資料引用 Asset 的結構性引用名稱（衍生索引、Impact 用）。 */
export const TOPIC_REFERENCES_RELATION = 'topic.references'

/** 主題的檔案最多幾個位元組（寫出來的樣子，UTF-8）：衍生索引單一資源檔上限的一半。 */
export const MAX_TOPIC_FILE_BYTES = MAX_RESOURCE_BYTES / 2

/** `userStories`、`links`、`references` 最多幾項。 */
export const MAX_TOPIC_LIST_ITEMS = 1000

/** 算檔案大小時代表 `id` 的值（長度和真的 UUIDv7 相同）。 */
const SIZING_ID = '00000000-0000-7000-8000-000000000000'

/** 一個連結最多幾個字元。實作的上限，不是規格。 */
export const MAX_TOPIC_LINK_LENGTH = 2048

export type TopicData = Readonly<{ title: string; summary?: string; userStories?: readonly string[]; links?: readonly string[]; references?: readonly string[]; status: TopicStatus }>

const FIELDS = ['title', 'summary', 'userStories', 'links', 'references', 'status'] as const

/** 參考資料允許的目標種類：Asset（10 §2、20 §8）。 */
const REFERENCE_TARGET_KINDS: readonly string[] = Object.freeze([ASSET_RESOURCE_KIND])

/** 檢查一個主題的內容（不讀其他資源）；回傳的診斷是空的就通過。 */
export function validateTopicData(data: unknown): readonly Diagnostic[] {
	const issues: Diagnostic[] = []
	const add = (code: string, path: string, message: string) => issues.push({ code, path, message })
	if (!isRecord(data)) return [{ code: 'topic.invalid_value', path: '', message: 'A topic is a JSON object with title and status.' }]
	for (const key of Object.keys(data)) {
		if (!(FIELDS as readonly string[]).includes(key))
			add('topic.unknown_field', `/${key}`, key === 'partitionId' || key === 'partition' ? 'A topic belongs to no Partition (10 §1, D64).' : `${key} is not a field of a topic; it has title, summary, userStories, links, references and status.`)
	}
	text(data, 'title', true, true, add)
	text(data, 'summary', false, false, add)
	if (Object.hasOwn(data, 'userStories')) {
		const list = data.userStories
		if (!Array.isArray(list)) add('topic.invalid_value', '/userStories', 'userStories is a list of draft user stories (free text).')
		else if (list.length === 0) add('topic.required', '/userStories', 'userStories needs at least one draft; leave it out instead.')
		else if (list.length > MAX_TOPIC_LIST_ITEMS) add('topic.too_many_items', '/userStories', `userStories has ${list.length} entries; a topic holds at most ${MAX_TOPIC_LIST_ITEMS}.`)
		else for (const [index, item] of list.entries()) {
			if (typeof item !== 'string' || item.trim() === '') add('topic.invalid_value', jsonPointer('/userStories', index), 'A draft user story is non-empty text.')
		}
	}
	if (Object.hasOwn(data, TOPIC_REFERENCES_FIELD)) {
		const list = data[TOPIC_REFERENCES_FIELD]
		const at = `/${TOPIC_REFERENCES_FIELD}`
		if (!Array.isArray(list)) add('topic.invalid_value', at, 'references is a list of Asset IDs.')
		else if (list.length === 0) add('topic.required', at, 'references needs at least one Asset; leave it out instead.')
		else if (list.length > MAX_TOPIC_LIST_ITEMS) add('topic.too_many_items', at, `references names ${list.length} Assets; a topic names at most ${MAX_TOPIC_LIST_ITEMS}.`)
		else {
			const seen = new Set<string>()
			for (const [index, item] of list.entries()) {
				if (!isUuidV7(item)) add('topic.invalid_id', jsonPointer(at, index), 'A reference is the lowercase UUIDv7 internal ID of an Asset (D57); upload the file first with upload_asset.')
				else if (seen.has(item)) add('topic.duplicate_reference', jsonPointer(at, index), `references names ${item} more than once.`)
				else seen.add(item)
			}
		}
	}
	if (Object.hasOwn(data, 'links')) {
		// 參考資料的連結（10 §2「連結」）：外部網址，不是 Asset，也不是引用（不進衍生索引）。只收 https，不帶帳號密碼。
		const list = data.links
		if (!Array.isArray(list)) add('topic.invalid_value', '/links', 'links is a list of https URLs.')
		else if (list.length === 0) add('topic.required', '/links', 'links needs at least one URL; leave it out instead.')
		else if (list.length > MAX_TOPIC_LIST_ITEMS) add('topic.too_many_items', '/links', `links has ${list.length} URLs; a topic holds at most ${MAX_TOPIC_LIST_ITEMS}.`)
		else {
			const seen = new Set<string>()
			for (const [index, item] of list.entries()) {
				const at = jsonPointer('/links', index)
				if (!isHttpsLink(item)) add('topic.invalid_link', at, `A link is an absolute https URL of at most ${MAX_TOPIC_LINK_LENGTH} characters, without spaces or a user name and password.`)
				else if (seen.has(item)) add('topic.duplicate_link', at, `links names ${item} more than once.`)
				else seen.add(item)
			}
		}
	}
	if (!Object.hasOwn(data, 'status')) add('topic.required', '/status', 'status is required: active or archived (10 §3).')
	else if (!(TOPIC_STATUSES as readonly unknown[]).includes(data.status)) add('topic.invalid_status', '/status', 'status is active (in progress) or archived (10 §3, D64).')
	if (issues.length === 0) {
		// 軟刪除不再檢查內容，所以連刪除標記一起算。
		const bytes = resourceJsonByteLength({ ...data, deleted: true, id: SIZING_ID }, MAX_TOPIC_FILE_BYTES)
		if (bytes > MAX_TOPIC_FILE_BYTES) add('topic.too_large', '', `The topic would be stored as more than ${MAX_TOPIC_FILE_BYTES} bytes; shorten the summary or the drafts.`)
	}
	return issues
}

function text(data: Record<string, unknown>, field: string, required: boolean, singleLine: boolean, add: (code: string, path: string, message: string) => void): void {
	if (!Object.hasOwn(data, field)) {
		if (required) add('topic.required', `/${field}`, `${field} is required.`)
		return
	}
	const value = data[field]
	if (typeof value !== 'string') add('topic.invalid_value', `/${field}`, `${field} is text.`)
	else if (value.trim() === '') add('topic.required', `/${field}`, required ? `${field} cannot be empty.` : `${field} cannot be empty; leave it out instead.`)
	else if (singleLine && /[\n\v\f\r\u0085\u2028\u2029]/u.test(value)) add('topic.invalid_value', `/${field}`, `${field} is a single line.`)
}

function isHttpsLink(value: unknown): value is string {
	if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TOPIC_LINK_LENGTH || /\s/u.test(value) || [...value].some(char => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7F)) return false
	let url: URL
	try { url = new URL(value) }
	catch { return false }
	return url.protocol === 'https:' && url.hostname !== '' && url.username === '' && url.password === ''
}

/** 一個主題內容裡的參考資料（Asset ID，照寫入的順序；不是字串的項目略過）。 */
export function topicAssetRefs(data: JsonObject): readonly string[] {
	const list = data[TOPIC_REFERENCES_FIELD]
	return Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : []
}

/** 主題的內容檢查不通過：寫入時拒絕，`diagnostics` 列出每一個問題（位置相對於資源內容）。 */
export class TopicValidationError extends Error {
	readonly code = 'topic.invalid'
	readonly diagnostics: readonly Diagnostic[]

	constructor(message: string, diagnostics: readonly Diagnostic[]) {
		super(message)
		this.name = 'TopicValidationError'
		this.diagnostics = diagnostics
	}
}

/** 主題在儲存引擎裡的集合：經過儲存引擎的每一次建立和改寫都檢查內容。 */
export const TOPIC_COLLECTION: ResourceCollectionDefinition = Object.freeze({
	kind: TOPIC_RESOURCE_KIND,
	directory: TOPIC_DIRECTORY,
	validate: ({ data }) => {
		const issues = validateTopicData(data)
		if (issues.length > 0) throw new TopicValidationError(`The topic is not valid: ${issues.slice(0, 3).map(item => `${item.code} at ${item.path || '/'}`).join('; ')}.`, issues)
	},
})

/**
 * 主題怎麼進衍生索引（P1-04）：資源本身是節點（被語意節點的 `derivedFrom` 指向）；參考資料是指向 Asset 的結構性引用，目標的存在、
 * 種類和軟刪除由 validate 照 D110、D257 判斷。schema 是寫入時的同一份檢查，只有繞過服務的檔案才會有。
 */
export const TOPIC_INDEX_CONTRIBUTOR: IndexContributor = Object.freeze({
	kind: TOPIC_RESOURCE_KIND,
	directory: TOPIC_DIRECTORY,
	extract: (resource: IndexedResource): ContributedResource => ({
		diagnostics: validateTopicData(resource.data),
		nodes: [],
		references: topicAssetRefs(resource.data).flatMap((target, index) => isUuidV7(target)
			? [{ source: resource.id, path: `/${TOPIC_REFERENCES_FIELD}/${index}`, relation: TOPIC_REFERENCES_RELATION, category: 'structural' as const, target, allowed: REFERENCE_TARGET_KINDS }]
			: []),
	}),
})
