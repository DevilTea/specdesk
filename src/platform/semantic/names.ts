import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, type Diagnostic, type JsonObject } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import type { ResourceLookup, StoredResource } from '../../persistence/file-native'
import type { ContributedName } from '../derived-index/index'
import { ruleDefinitions } from './expression-format'
import type { SemanticSource } from './nodes'
import { isNounKey, MAX_NOUN_KEY_LENGTH, RULE_PARENT_FIELD } from './schema'

/**
 * Workspace 的名稱空間（F-02；11 §2「名詞、公式和 Predicate」〔共識：D324、D341〕〔推得：D255、D324〕）。
 *
 * - **範圍**：整個 Workspace 一個名稱空間：名詞的 `key`（F-02），以及 Rule 的公式和 Predicate 的 `key`（W-03d；內嵌的定義用自己的元素 ID，
 *   {@link definedNames}）；決策表的 `key`（W-03e，D324 第 4 點）；操作的 `key`（D463）。操作的結果的 `key`、Lifecycle 元素的 `key`、Feature 的 title 不在裡面（11 §2〔推得：D323、D324〕）。
 * - **比對**：`key` 照寫的大小寫存，重複的判斷用 ASCII 小寫（{@link nameMatch}，D341）。`key` 只能是 ASCII 英文字母和數字
 *   （`schema.ts`），所以不會有 Unicode 大小寫轉換的差異（例如 Kelvin 符號）。
 * - **已軟刪除的定義不佔名稱**（D341）：寫入時的檢查、`validate` 和名稱的解析都只看沒有刪除的定義，而且三處都用「實際上已刪除」：資源
 *   自己帶刪除標記，或 {@link NameSource.parent} 指向的上層已軟刪除（和衍生索引的 `IndexedNode.deleted` 相同，11 §2〔推得：D58、D321〕）。
 *   名詞沒有上層；Rule 的上層是所屬的 Feature。Feature 的復原（{@link restoredFeatureNameCollisions}）、Rule 從已刪除的 Feature 搬出來
 *   （{@link newNameCollisions}：改寫前實際上已刪除、改寫後不是時，全部名稱都算新加的）也會讓名稱重新算數，兩條寫入路徑都經過 D341 的撞名
 *   檢查（docs/plan/phase-1.md 的 W-03d 驗收第 3 點）。
 * - **寫入時拒絕新加的重複**（D324；〔推得：D255、D324〕）：這次寫入新加進來的名稱（新建，或比對用的名稱改了）和變更集裡另一個沒有
 *   刪除的定義同名時拒絕（`semantic.name_duplicate`），看的是整批寫入之後的狀態（同一批的其他操作，不論前後）。變更集裡已經存在的
 *   重複（例如同步帶進來的）不擋其他寫入，也不擋只改其他欄位、或只改大小寫的寫入：它們沒有新加名稱。
 * - **復原時撞名拒絕**（D341）：復原的定義的名稱已經被沒有刪除的定義用了，拒絕復原，要先把那個定義改名（已軟刪除的定義要先復原才能改，
 *   D58）。
 * - **兩個變更集各自加的重複**由 `validate` 報 error 擋 merge（`src/platform/derived-index/validate.ts` 的 `validation.name_duplicate`）。
 * - 這裡的檢查只拒絕，從不改寫任何資源：重複由人改名解決，工具不代替人決定留哪一個。
 * - **名稱表**（{@link NameTable}）：一次寫入（批次寫入是整批）或一次讀取建一張，每個資源檔解析出的名稱依內容戳記快取
 *   （`ResourceLookup.stamps`，比照 `focused.ts` 的引用方快取），之後只重讀改過的檔案。批次寫入解析字串裡的 `{{ref:<key>}}`（F-03，
 *   `batch.ts` 的 `resolveKeys`）時一批建一張（{@link nameTableOf}），再疊上這一批改到的名詞（{@link overlayNameTable}），不是每個引用
 *   各建一次。
 */

/** 定義名稱的一種資源：它的種類，以及它跟著哪個上層一起算已刪除（沒有上層時不寫）。 */
export type NameSource = Readonly<{ kind: string; parent?: (data: JsonObject) => Readonly<{ id: string; kinds: readonly string[] }> | undefined }>

/** Rule 的上層：所屬的 Feature（11 §2〔推得：D58、D321〕）。 */
function ruleParent(data: JsonObject): Readonly<{ id: string; kinds: readonly string[] }> | undefined {
	const parent = data[RULE_PARENT_FIELD]
	return typeof parent === 'string' ? { id: parent, kinds: ['feature'] } : undefined
}

/** 定義名稱的語意節點種類：名詞（F-02）、持有公式、Predicate 的 Rule（W-03d，上層是 Feature），以及操作（D463）。 */
export const NAME_SOURCES: readonly NameSource[] = Object.freeze([Object.freeze({ kind: 'noun' }), Object.freeze({ kind: 'rule', parent: ruleParent }), Object.freeze({ kind: 'operation' })])
export const NAME_SOURCE_KINDS: readonly string[] = Object.freeze(NAME_SOURCES.map(source => source.kind))

/** 比對用的名稱：ASCII 小寫（D341）。只轉 A–Z，其他字元不動。 */
export function nameMatch(key: string): string {
	return key.replace(/[A-Z]/gu, letter => letter.toLowerCase())
}

/**
 * 引用名稱的寫法（F-03：MCP 字串裡的 `{{ref:<key>}}`，`batch.ts`）：ASCII 英文字母開頭、只有英文字母和數字，最長和 `key` 相同。比對不分
 * 大小寫（D341），所以 `{{ref:Coupon}}` 和 `{{ref:coupon}}` 指同一個名詞；寫法和內部 ID（有連字號）、`tmp:` 代號（有冒號）不重疊。
 */
export function isNameReference(value: string): boolean {
	return value.length <= MAX_NOUN_KEY_LENGTH && /^[A-Za-z][A-Za-z0-9]*$/u.test(value)
}

/**
 * 一份內容定義的名稱（`key` 格式不對的不算：那是內容本身的錯誤，由 schema 診斷擋）：名詞是它自己的 `key`；Rule 是公式、Predicate 和決策表的
 * `key`，`id` 是元素 ID、`kind` 是 `formula`、`predicate`、`decisionTable`。
 */
export function definedNames(kind: string, id: string, data: unknown): readonly ContributedName[] {
	if (typeof data !== 'object' || data === null) return []
	if (kind === 'rule') {
		const record = data as Readonly<Record<string, unknown>>
		const names: ContributedName[] = ruleDefinitions(record.expression).filter(item => isNounKey(item.key)).map(item => ({ id: item.id, kind: item.kind, key: item.key, match: nameMatch(item.key), path: `${item.path}/key` }))
		// 決策表的名稱（W-03e，11 §8〔共識：D324〕）：表的 `key`，`id` 是表的元素 ID。
		const table = record.decisionTable
		if (isRecord(table) && isUuidV7(table.id) && isNounKey(table.key)) names.push({ id: table.id, kind: 'decisionTable', key: table.key, match: nameMatch(table.key), path: '/decisionTable/key' })
		return names
	}
	// 名詞和操作（D463：操作的 `key` 進名稱空間）的名稱是自己的 `key`。
	if (kind !== 'noun' && kind !== 'operation') return []
	const key = (data as Readonly<Record<string, unknown>>).key
	return isNounKey(key) ? [{ id, kind, key, match: nameMatch(key), path: '/key' }] : []
}

/** 名稱表裡的一個定義；`deleted` 是實際上已刪除。 */
export type NameEntry = Readonly<{ id: string; kind: string; key: string; resource: string; deleted: boolean }>

/** 一次寫入或讀取看到的名稱空間：比對用的名稱 → 定義（包括實際上已刪除的）。`unreadable` 是讀不懂、略過的資源檔。 */
export type NameTable = Readonly<{
	get(match: string): readonly NameEntry[]
	/** 用定義 ID 找（包括實際上已刪除的）；同一個 ID 有好幾份時取第一份。 */
	byId(id: string): NameEntry | undefined
	unreadable: readonly Readonly<{ kind: string; id: string }>[]
}>

/** 建名稱表要的讀取：儲存引擎的 {@link ResourceLookup}（寫入檢查），或讀取來源（{@link SemanticSource}）轉成的同一種形狀。 */
type NameReader = Readonly<{
	kinds?: readonly string[]
	ids(kind: string): Promise<readonly string[]>
	read(kind: string, id: string): Promise<StoredResource | undefined>
	stamps?(kind: string): Promise<ReadonlyMap<string, string>>
}>

/** 一個資源檔解析出的結果（讀不懂的是 `null`），依內容戳記快取。 */
type Parsed = Readonly<{ deleted: boolean; names: readonly ContributedName[]; parent?: Readonly<{ id: string; kinds: readonly string[] }> }> | null

const parsedCache = new Map<string, Parsed>()
const PARSED_CACHE_LIMIT = 50_000

function remember(key: string, value: Parsed): void {
	parsedCache.delete(key)
	parsedCache.set(key, value)
	while (parsedCache.size > PARSED_CACHE_LIMIT) parsedCache.delete(parsedCache.keys().next().value!)
}

/** 測試用：清掉名稱的快取。 */
export function clearNameCache(): void {
	parsedCache.clear()
}

async function parse(reader: NameReader, source: NameSource, id: string): Promise<Parsed> {
	let stored: StoredResource | undefined
	try { stored = await reader.read(source.kind, id) }
	catch (error) {
		// 讀不懂的檔案（繞過服務的修改）不擋寫入，由 validate 報（D110）。
		if (error instanceof PersistenceError) return null
		throw error
	}
	if (!stored) return null
	const parent = source.parent?.(stored.data)
	return { deleted: stored.deleted, names: definedNames(source.kind, id, stored.data), ...(parent ? { parent } : {}) }
}

/** 建一張名稱表；`sources` 只給測試換（例如帶上層的定義）。 */
export async function buildNameTable(reader: NameReader, sources: readonly NameSource[] = NAME_SOURCES): Promise<NameTable> {
	const byMatch = new Map<string, NameEntry[]>()
	const unreadable: { kind: string; id: string }[] = []
	const parentDeleted = new Map<string, Promise<boolean>>()
	const isDeleted = (parent: Readonly<{ id: string; kinds: readonly string[] }>) => {
		let found = parentDeleted.get(parent.id)
		if (!found) {
			parentDeleted.set(parent.id, found = (async () => {
				for (const kind of parent.kinds) {
					if (reader.kinds && !reader.kinds.includes(kind)) continue
					try {
						const stored = await reader.read(kind, parent.id)
						if (stored) return stored.deleted
					}
					catch (error) {
						// 讀不懂的上層不算已刪除（validate 另外報）。
						if (!(error instanceof PersistenceError)) throw error
					}
				}
				return false
			})())
		}
		return found
	}
	for (const source of sources) {
		if (reader.kinds && !reader.kinds.includes(source.kind)) continue
		const stamps = await reader.stamps?.(source.kind)
		for (const id of await reader.ids(source.kind)) {
			const stamp = stamps?.get(id)
			const key = stamp === undefined ? undefined : `${source.kind}\0${id}\0${stamp}`
			let parsed: Parsed
			if (key !== undefined && parsedCache.has(key)) parsed = parsedCache.get(key)!
			else {
				parsed = await parse(reader, source, id)
				if (key !== undefined) remember(key, parsed)
			}
			if (parsed === null) {
				unreadable.push({ kind: source.kind, id })
				continue
			}
			if (parsed.names.length === 0) continue
			const deleted = parsed.deleted || (parsed.parent !== undefined && await isDeleted(parsed.parent))
			for (const name of parsed.names) {
				const entry: NameEntry = { id: name.id, kind: name.kind, key: name.key, resource: id, deleted }
				const list = byMatch.get(name.match)
				if (list) list.push(entry)
				else byMatch.set(name.match, [entry])
			}
		}
	}
	const ids = new Map<string, NameEntry>()
	for (const list of byMatch.values()) for (const entry of list) if (!ids.has(entry.id)) ids.set(entry.id, entry)
	return Object.freeze({ get: (match: string) => byMatch.get(match) ?? [], byId: (id: string) => ids.get(id), unreadable })
}

/** 一次寫入（批次寫入是整批，共用同一份 {@link ResourceLookup}）的名稱表，只建一次。 */
const tables = new WeakMap<ResourceLookup, Promise<NameTable>>()

export function nameTableOf(lookup: ResourceLookup): Promise<NameTable> {
	let found = tables.get(lookup)
	if (!found) tables.set(lookup, found = buildNameTable(lookup))
	return found
}

/**
 * 在名稱表上疊上一批還沒寫進磁碟的資源（F-03：批次寫入在整批套用之後解析 `{{ref:<key>}}`，`batch.ts`）：這些資源在表裡原本的名稱
 * 拿掉，換成它們現在的內容定義的名稱；`deleted` 是實際上已刪除（呼叫端照 {@link NameSource.parent} 算：Rule 所屬的 Feature 已軟刪除時也算，
 * 寫入檢查、validate 和名稱解析用同一個語意）。上層在這一批裡改了刪除狀態時，表裡那個上層的其他 Rule 也要疊上（呼叫端給）。
 */
export function overlayNameTable(table: NameTable, resources: readonly Readonly<{ kind: string; id: string; data: unknown; deleted: boolean }>[]): NameTable {
	if (resources.length === 0) return table
	const replaced = new Set(resources.map(resource => resource.id))
	const added = new Map<string, NameEntry[]>()
	for (const resource of resources) {
		for (const name of definedNames(resource.kind, resource.id, resource.data)) {
			const entry: NameEntry = { id: name.id, kind: name.kind, key: name.key, resource: resource.id, deleted: resource.deleted }
			const list = added.get(name.match)
			if (list) list.push(entry)
			else added.set(name.match, [entry])
		}
	}
	const addedIds = new Map<string, NameEntry>()
	for (const list of added.values()) for (const entry of list) if (!addedIds.has(entry.id)) addedIds.set(entry.id, entry)
	return Object.freeze({
		get: (match: string) => [...table.get(match).filter(entry => !replaced.has(entry.resource)), ...(added.get(match) ?? [])],
		byId: (id: string) => addedIds.get(id) ?? (() => {
			const entry = table.byId(id)
			return entry && !replaced.has(entry.resource) ? entry : undefined
		})(),
		unreadable: table.unreadable.filter(item => !replaced.has(item.id)),
	})
}

/** 讀取來源的名稱表（讀取時一次建一張；有內容戳記時依戳記快取）。 */
export function sourceNameTable(source: SemanticSource): Promise<NameTable> {
	return buildNameTable({
		ids: kind => source.collection(kind).ids(),
		read: (kind, id) => source.collection(kind).read(id),
		stamps: kind => source.collection(kind).stamps?.() ?? Promise.resolve(new Map()),
	})
}

/** 一個資源實際上是否已刪除：自己的刪除標記，或上層已軟刪除（{@link NameSource.parent}）。 */
async function effectivelyDeleted(lookup: ResourceLookup, kind: string, data: JsonObject, deleted: boolean): Promise<boolean> {
	if (deleted) return true
	const parent = NAME_SOURCES.find(source => source.kind === kind)?.parent?.(data)
	if (!parent) return false
	for (const parentKind of parent.kinds) {
		if (!lookup.kinds.includes(parentKind)) continue
		try {
			const stored = await lookup.read(parentKind, parent.id)
			if (stored) return stored.deleted
		}
		catch (error) {
			if (!(error instanceof PersistenceError)) throw error
		}
	}
	return false
}

/**
 * 寫入時的名稱檢查（集合的 `validate`，`collections.ts`）：這次寫入新加進來、和另一個沒有刪除的定義同名的名稱，每個一筆診斷。
 * 寫入的資源本身實際上已刪除時（工具機械地改寫已刪除的資源，或上層已軟刪除）不檢查：已刪除的定義不佔名稱。改寫前實際上已刪除、改寫後
 * 不是時（Rule 從已軟刪除的 Feature 搬到沒有刪除的 Feature），它的名稱重新算數，全部都算新加的（D341；W-03d 驗收第 3 點）。
 */
export async function newNameCollisions(lookup: ResourceLookup, input: Readonly<{ kind: string; id: string; data: unknown; previous?: unknown }>): Promise<readonly Diagnostic[]> {
	const names = definedNames(input.kind, input.id, input.data)
	if (names.length === 0) return []
	const self = await lookup.read(input.kind, input.id)
	const revived = input.previous !== undefined && await effectivelyDeleted(lookup, input.kind, input.previous as JsonObject, false)
	const before = new Set(revived ? [] : definedNames(input.kind, input.id, input.previous).map(name => `${name.id}\0${name.match}`))
	const added = names.filter(name => !before.has(`${name.id}\0${name.match}`))
	if (added.length === 0) return []
	if (await effectivelyDeleted(lookup, input.kind, input.data as JsonObject, self?.deleted === true)) return []
	const table = await nameTableOf(lookup)
	const issues: Diagnostic[] = []
	for (const name of added) {
		const others = table.get(name.match).filter(other => other.id !== name.id && !other.deleted)
		if (others.length === 0) continue
		issues.push({ code: 'semantic.name_duplicate', path: name.path, message: `${name.key} is already the name of ${describe(others)} in this change set; names in the Workspace are unique ignoring case, so ${name.key} and ${others[0]!.key} cannot both be used (D324, D341). Pick another ${name.path === '/key' ? 'key' : 'name'}.` })
	}
	return issues
}

/**
 * 復原時的名稱檢查（集合的 `validateRestore`）：復原的定義的名稱已經被沒有刪除的定義用了（D341）。上層仍然已軟刪除時，復原之後
 * 名稱還是不算數，不檢查。
 */
export async function restoredNameCollisions(lookup: ResourceLookup, input: Readonly<{ kind: string; id: string; data: unknown }>): Promise<readonly Diagnostic[]> {
	const names = definedNames(input.kind, input.id, input.data)
	if (names.length === 0) return []
	if (await effectivelyDeleted(lookup, input.kind, input.data as JsonObject, false)) return []
	const table = await nameTableOf(lookup)
	const issues: Diagnostic[] = []
	for (const name of names) {
		const others = table.get(name.match).filter(other => other.id !== name.id && !other.deleted)
		if (others.length === 0) continue
		issues.push({ code: 'semantic.name_duplicate', path: '', message: `Restoring the ${input.kind} ${input.id} would bring back the name ${name.key}, which ${describe(others)} uses now; a deleted definition does not hold its name. Rename ${others.length === 1 ? 'that one' : 'those'} first (or keep this one deleted), then restore (D341).` })
	}
	return issues
}

/**
 * Feature 復原時的名稱檢查（Feature 集合的 `validateRestore`，`collections.ts`）：它底下沒有自己帶刪除標記的 Rule 跟著回來（11 §2
 * 〔推得：D58、D321〕），那些 Rule 的公式和 Predicate 的名稱重新算數；和另一個沒有刪除的定義同名時拒絕復原（D341；W-03d 驗收第 3 點）。
 * 一起回來的兩條 Rule 彼此同名也拒絕。
 */
export async function restoredFeatureNameCollisions(lookup: ResourceLookup, featureId: string): Promise<readonly Diagnostic[]> {
	if (!lookup.kinds.includes('rule')) return []
	const table = await nameTableOf(lookup)
	const issues: Diagnostic[] = []
	for (const id of await lookup.ids('rule')) {
		let stored: StoredResource | undefined
		try { stored = await lookup.read('rule', id) }
		catch (error) {
			if (error instanceof PersistenceError) continue
			throw error
		}
		if (!stored || stored.deleted || stored.data[RULE_PARENT_FIELD] !== featureId) continue
		for (const name of definedNames('rule', id, stored.data)) {
			const others = table.get(name.match).filter(other => other.id !== name.id && !other.deleted)
			if (others.length === 0) continue
			issues.push({ code: 'semantic.name_duplicate', path: '', message: `Restoring the feature ${featureId} brings back its Rule ${id}, whose ${name.kind} ${name.id} is named ${name.key}, which ${describe(others)} uses now; a deleted definition does not hold its name. Rename ${others.length === 1 ? 'that one' : 'those'} first (or keep the Feature deleted), then restore (D341).` })
		}
	}
	return issues
}

function describe(others: readonly NameEntry[]): string {
	return others.map(other => `the ${other.kind} ${other.id} (${other.key})`).join(', ')
}

/** 名稱解析的結果（{@link resolveName}）。 */
export type NameResolution =
	/** `resource` 是持有定義的資源（名詞是自己，公式和 Predicate 是 Rule）。 */
	| Readonly<{ status: 'found'; kind: string; id: string; key: string; resource: string }>
	/** 同名的沒有刪除的定義超過一個（同步帶進來的重複，validate 會報 error）：不替呼叫端挑一個。 */
	| Readonly<{ status: 'ambiguous'; matches: readonly Readonly<{ kind: string; id: string; key: string }>[] }>
	/** 沒有沒刪除的定義用這個名稱；`deleted` 是用這個名稱的實際上已刪除的定義（只給提示，不會解析到它們）。 */
	| Readonly<{ status: 'missing'; deleted: readonly Readonly<{ kind: string; id: string; key: string }>[] }>

/** 在一張名稱表上解析一個名稱（比對和名稱空間相同，ASCII 小寫；只看沒有刪除的定義，D341）。 */
export function resolveIn(table: NameTable, key: string): NameResolution {
	const entries = table.get(nameMatch(key))
	const pick = (entry: NameEntry) => ({ kind: entry.kind, id: entry.id, key: entry.key })
	const live = entries.filter(entry => !entry.deleted)
	if (live.length === 1) return { status: 'found', ...pick(live[0]!), resource: live[0]!.resource }
	if (live.length > 1) return { status: 'ambiguous', matches: live.map(pick) }
	return { status: 'missing', deleted: entries.filter(entry => entry.deleted).map(pick) }
}

/**
 * MCP 用名稱找定義（24 §1「讀寫工具接受名稱」〔共識：D323、D324〕；只看沒有刪除的定義，D341）。比對不分大小寫（ASCII 小寫，
 * 11 §2〔推得：D324、D341〕）。同名的沒有刪除的定義超過一個時回 `ambiguous`，不替呼叫端挑。讀不懂的檔案略過，記進 `skipped`。
 * 要解析好幾個名稱時，先建一張表（{@link sourceNameTable}）再用 {@link resolveIn}。
 */
export async function resolveName(source: SemanticSource, key: string, skipped: Readonly<{ kind: string; id: string }>[] = []): Promise<NameResolution> {
	const table = await sourceNameTable(source)
	for (const item of table.unreadable) skipped.push(item)
	return resolveIn(table, key)
}
