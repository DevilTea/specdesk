import { normalizeAssetName } from '../../domain/assets'
import { isJsonValue, isRecord, jsonValueNestingExceeds, MAX_JSON_DEPTH, type Diagnostic, type JsonValue } from '../../domain/validation'
import { resourceJsonByteLength, type ResourceCollectionDefinition } from '../../persistence/file-native'
import { MAX_RESOURCE_BYTES, type ContributedResource, type IndexContributor, type IndexedResource } from '../derived-index/index'

/**
 * 範例資料（P1-08；19 §4、D91、D114、D58、20 §2）：具名的 JSON 資料集，核心共用資源。
 *
 * - **存放**：`fixtures/<id>.json`，每份資料集一個檔案（20 §2）；ID 由工具配發的 UUIDv7（D57、D134），呼叫端不能指定。
 * - **內容**（檔案是內部格式，D54）：`name`（顯示名稱，可以隨時修改，不是契約的識別，20 §3；規則和 Asset 的名稱相同：去掉前後空白後
 *   1–200 個字元、一行）和 `value`（資料集本身，任何 JSON 值）。名稱沿用交接 `fixtures[]` 的 `name`（18 §2）。
 * - **不屬於任何 Partition**（19 §4、D91）：內容沒有 Partition 的欄位；驗證是嚴格的，多出來的欄位（例如 `partitionId`）一律拒絕。
 * - **不互相引用**（D114）：第一版每份資料集各自獨立，`value` 裡的字串不解析成引用，所以範例資料不持有任何引用。
 * - **schema 驗證**（19 §4：啟用 API 模組時可以指定 OpenAPI 的 schema）留到第 4 階段（P1-08）；現在沒有 `schema` 欄位，寫了就拒絕。
 * - **軟刪除**（D58）：儲存引擎的刪除標記，保留 ID 和內容，可以復原；指向已刪除資料集的引用只警告（D110，`validate`）。
 * - **分類**：`fixture`（22 §1.1、D130，`src/platform/change-sets/categories.ts`），寫入要 `fixture.write`。
 * - **大小**：寫出來的檔案（縮排的 JSON，連同 `id` 和刪除標記）最多 {@link MAX_FIXTURE_FILE_BYTES} 位元組，巢狀深度在檔案的上限之內。
 *   上限從衍生索引讀一個資源檔的上限（`MAX_RESOURCE_BYTES`）推出來、留一半的餘裕：服務寫得進去的範例資料，驗證一定讀得懂，
 *   不會變成「在 specdesk 之外被改過」的讀不懂的檔案、擋住 merge。量的是實際寫出的位元組，不是 canonical JSON：縮排會讓巢狀很深
 *   的小陣列放大好幾倍。實作的上限，不是規格。
 */

export const FIXTURE_RESOURCE_KIND = 'fixture'
export const FIXTURE_DIRECTORY = 'fixtures'

/** 範例資料的檔案最多幾個位元組（寫出來的樣子，UTF-8）：衍生索引單一資源檔上限的一半。 */
export const MAX_FIXTURE_FILE_BYTES = MAX_RESOURCE_BYTES / 2

/** 算檔案大小時代表 `id` 的值（長度和真的 UUIDv7 相同）。 */
const SIZING_ID = '00000000-0000-7000-8000-000000000000'

export type FixtureData = Readonly<{ name: string; value: JsonValue }>

const FIELDS = ['name', 'value'] as const

/** 檢查一份範例資料的內容（不讀其他資源）；回傳的診斷是空的就通過。 */
export function validateFixtureData(data: unknown): readonly Diagnostic[] {
	const issues: Diagnostic[] = []
	if (!isRecord(data)) return [{ code: 'fixture.invalid_value', path: '', message: 'An example dataset is a JSON object with name and value.' }]
	for (const key of Object.keys(data)) {
		if (!(FIELDS as readonly string[]).includes(key))
			issues.push({ code: 'fixture.unknown_field', path: `/${key}`, message: key === 'partitionId' || key === 'partition' ? 'An example dataset belongs to no Partition (19 §4, D91).' : key === 'schema' ? 'Schema validation of example data comes with the API module (phase 4); leave schema out.' : `${key} is not a field of an example dataset; it has name and value.` })
	}
	if (!Object.hasOwn(data, 'name')) issues.push({ code: 'fixture.required', path: '/name', message: 'name is required.' })
	else if (normalizeAssetName(data.name) !== data.name) issues.push({ code: 'fixture.invalid_name', path: '/name', message: 'name is one line of 1–200 characters without surrounding spaces.' })
	if (!Object.hasOwn(data, 'value')) issues.push({ code: 'fixture.required', path: '/value', message: 'value is required: the dataset itself, any JSON value.' })
	else issues.push(...valueIssues(data.value, typeof data.name === 'string' ? data.name : ''))
	return issues
}

function valueIssues(value: unknown, name: string): readonly Diagnostic[] {
	// 檔案本身是一層物件，所以 `value` 最多比檔案的上限少一層。先查深度，避免遞迴的檢查用完堆疊。
	if (jsonValueNestingExceeds(value, MAX_JSON_DEPTH - 1)) return [{ code: 'fixture.too_deep', path: '/value', message: `value nests deeper than ${MAX_JSON_DEPTH - 1} levels.` }]
	if (!isJsonValue(value)) return [{ code: 'fixture.invalid_value', path: '/value', message: 'value is a JSON value.' }]
	// 軟刪除不再檢查內容，所以連刪除標記一起算。
	const bytes = resourceJsonByteLength({ deleted: true, id: SIZING_ID, name, value }, MAX_FIXTURE_FILE_BYTES)
	if (bytes > MAX_FIXTURE_FILE_BYTES) return [{ code: 'fixture.too_large', path: '/value', message: `The example dataset would be stored as more than ${MAX_FIXTURE_FILE_BYTES} bytes of indented JSON (deeply nested values grow most); make value smaller or flatter.` }]
	return []
}

/** 範例資料的內容檢查不通過：寫入時拒絕，`diagnostics` 列出每一個問題（位置相對於資源內容）。 */
export class FixtureValidationError extends Error {
	readonly code = 'fixture.invalid'
	readonly diagnostics: readonly Diagnostic[]

	constructor(message: string, diagnostics: readonly Diagnostic[]) {
		super(message)
		this.name = 'FixtureValidationError'
		this.diagnostics = diagnostics
	}
}

/** 範例資料在儲存引擎裡的集合：經過儲存引擎的每一次建立和改寫都檢查內容。 */
export const FIXTURE_COLLECTION: ResourceCollectionDefinition = Object.freeze({
	kind: FIXTURE_RESOURCE_KIND,
	directory: FIXTURE_DIRECTORY,
	validate: ({ data }) => {
		const issues = validateFixtureData(data)
		if (issues.length > 0) throw new FixtureValidationError(`The example dataset is not valid: ${issues.slice(0, 3).map(item => `${item.code} at ${item.path || '/'}`).join('; ')}.`, issues)
	},
})

/**
 * 範例資料怎麼進衍生索引（P1-04）：資源本身是節點，被 Scenario 的 `fixtures` 引用（`src/platform/semantic/index-contributors.ts`）；
 * 它自己不持有引用（D114）。schema 是寫入時的同一份檢查，只有繞過服務的檔案才會有。
 */
export const FIXTURE_INDEX_CONTRIBUTOR: IndexContributor = Object.freeze({
	kind: FIXTURE_RESOURCE_KIND,
	directory: FIXTURE_DIRECTORY,
	extract: (resource: IndexedResource): ContributedResource => ({ diagnostics: validateFixtureData(resource.data), nodes: [], references: [] }),
})
