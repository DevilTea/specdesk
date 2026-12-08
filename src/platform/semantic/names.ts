import type { Diagnostic } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import type { ResourceLookup } from '../../persistence/file-native'
import type { ContributedName } from '../derived-index/index'
import type { SemanticSource } from './nodes'
import { isNounKey, type SemanticResourceKind } from './schema'

/**
 * Workspace 的名稱空間（F-02；11 §2「名詞、公式和 Predicate」〔共識：D324、D341〕〔推得：D255、D324〕）。
 *
 * - **範圍**：整個 Workspace 一個名稱空間。F-02 只有名詞的 `key`；W-03d 加上公式、Predicate、決策表的名稱，各自在
 *   {@link definedNames} 加上自己的定義（內嵌的定義用自己的 ID），這裡的檢查、衍生索引的名稱索引和 `validate` 不用改。Lifecycle
 *   元素的 `key`、Feature 的 title 不在裡面（11 §2〔推得：D323、D324〕）。
 * - **比對**：`key` 照寫的大小寫存，重複的判斷用 ASCII 小寫（{@link nameMatch}，D341）。`key` 只能是 ASCII 英文字母和數字
 *   （`schema.ts`），所以不會有 Unicode 大小寫轉換的差異（例如 Kelvin 符號）。
 * - **已軟刪除的定義不佔名稱**（D341）：寫入時的檢查、`validate` 和名稱的解析都只看沒有刪除的定義。
 * - **寫入時拒絕新加的重複**（D324；〔推得：D255、D324〕）：這次寫入新加進來的名稱（新建，或比對用的名稱改了）和變更集裡另一個沒有
 *   刪除的定義同名時拒絕（`semantic.name_duplicate`），看的是整批寫入之後的狀態（同一批的其他操作，不論前後）。變更集裡已經存在的
 *   重複（例如同步帶進來的）不擋其他寫入，也不擋只改其他欄位、或只改大小寫的寫入：它們沒有新加名稱。
 * - **復原時撞名拒絕**（D341）：復原的定義的名稱已經被沒有刪除的定義用了，拒絕復原，要先把那個定義改名（已軟刪除的定義要先復原才能改，
 *   D58）。
 * - **兩個變更集各自加的重複**由 `validate` 報 error 擋 merge（`src/platform/derived-index/validate.ts` 的 `validation.name_duplicate`）。
 * - 這裡的檢查只拒絕，從不改寫任何資源：重複由人改名解決，工具不代替人決定留哪一個。
 */

/** 定義名稱的語意節點種類（F-02 只有名詞；W-03d 加上持有公式、Predicate、決策表的 Rule）。 */
export const NAME_SOURCE_KINDS: readonly SemanticResourceKind[] = Object.freeze(['noun'])

/** 比對用的名稱：ASCII 小寫（D341）。只轉 A–Z，其他字元不動。 */
export function nameMatch(key: string): string {
	return key.replace(/[A-Z]/gu, letter => letter.toLowerCase())
}

/** 一份內容定義的名稱（`key` 格式不對的不算：那是內容本身的錯誤，由 schema 診斷擋）。 */
export function definedNames(kind: string, id: string, data: unknown): readonly ContributedName[] {
	if (kind !== 'noun' || typeof data !== 'object' || data === null) return []
	const key = (data as Readonly<Record<string, unknown>>).key
	return isNounKey(key) ? [{ id, kind, key, match: nameMatch(key), path: '/key' }] : []
}

type LiveName = Readonly<{ id: string; kind: string; key: string; resource: string }>

/** 一次寫入（批次寫入是整批）看到的名稱空間：比對用的名稱 → 沒有刪除的定義。整批共用同一份查詢（{@link ResourceLookup}）時只讀一次。 */
const namespaces = new WeakMap<ResourceLookup, Promise<ReadonlyMap<string, readonly LiveName[]>>>()

function namespaceOf(lookup: ResourceLookup): Promise<ReadonlyMap<string, readonly LiveName[]>> {
	let found = namespaces.get(lookup)
	if (!found) namespaces.set(lookup, found = readNamespace(lookup))
	return found
}

async function readNamespace(lookup: ResourceLookup): Promise<ReadonlyMap<string, readonly LiveName[]>> {
	const map = new Map<string, LiveName[]>()
	for (const kind of NAME_SOURCE_KINDS) {
		if (!lookup.kinds.includes(kind)) continue
		for (const id of await lookup.ids(kind)) {
			let stored
			try { stored = await lookup.read(kind, id) }
			catch (error) {
				// 讀不懂的檔案（繞過服務的修改）不擋這次寫入，由 validate 報（D110）。
				if (error instanceof PersistenceError) continue
				throw error
			}
			if (!stored || stored.deleted) continue
			for (const name of definedNames(kind, id, stored.data)) {
				const list = map.get(name.match)
				const entry = { id: name.id, kind: name.kind, key: name.key, resource: id }
				if (list) list.push(entry)
				else map.set(name.match, [entry])
			}
		}
	}
	return map
}

/**
 * 寫入時的名稱檢查（集合的 `validate`，`collections.ts`）：這次寫入新加進來、和另一個沒有刪除的定義同名的名稱，每個一筆診斷。
 * 寫入的資源本身已軟刪除時（工具機械地改寫已刪除的資源）不檢查：已刪除的定義不佔名稱。
 */
export async function newNameCollisions(lookup: ResourceLookup, input: Readonly<{ kind: string; id: string; data: unknown; previous?: unknown }>): Promise<readonly Diagnostic[]> {
	const names = definedNames(input.kind, input.id, input.data)
	if (names.length === 0) return []
	const before = new Set(definedNames(input.kind, input.id, input.previous).map(name => `${name.id}\0${name.match}`))
	const added = names.filter(name => !before.has(`${name.id}\0${name.match}`))
	if (added.length === 0) return []
	if ((await lookup.read(input.kind, input.id))?.deleted === true) return []
	const namespace = await namespaceOf(lookup)
	const issues: Diagnostic[] = []
	for (const name of added) {
		const others = (namespace.get(name.match) ?? []).filter(other => other.id !== name.id)
		if (others.length === 0) continue
		issues.push({ code: 'semantic.name_duplicate', path: name.path, message: `${name.key} is already the name of ${describe(others)} in this change set; names in the Workspace are unique ignoring case, so ${name.key} and ${others[0]!.key} cannot both be used (D324, D341). Pick another ${name.path === '/key' ? 'key' : 'name'}.` })
	}
	return issues
}

/** 復原時的名稱檢查（集合的 `validateRestore`）：復原的定義的名稱已經被沒有刪除的定義用了（D341）。 */
export async function restoredNameCollisions(lookup: ResourceLookup, input: Readonly<{ kind: string; id: string; data: unknown }>): Promise<readonly Diagnostic[]> {
	const names = definedNames(input.kind, input.id, input.data)
	if (names.length === 0) return []
	const namespace = await namespaceOf(lookup)
	const issues: Diagnostic[] = []
	for (const name of names) {
		const others = (namespace.get(name.match) ?? []).filter(other => other.id !== name.id)
		if (others.length === 0) continue
		issues.push({ code: 'semantic.name_duplicate', path: '', message: `Restoring the ${input.kind} ${input.id} would bring back the name ${name.key}, which ${describe(others)} uses now; a deleted definition does not hold its name. Rename ${others.length === 1 ? 'that one' : 'those'} first (or keep this one deleted), then restore (D341).` })
	}
	return issues
}

function describe(others: readonly LiveName[]): string {
	return others.map(other => `the ${other.kind} ${other.id} (${other.key})`).join(', ')
}

/** 名稱解析的結果（{@link resolveName}）。 */
export type NameResolution =
	| Readonly<{ status: 'found'; kind: string; id: string; key: string }>
	/** 同名的沒有刪除的定義超過一個（同步帶進來的重複，validate 會報 error）：不替呼叫端挑一個。 */
	| Readonly<{ status: 'ambiguous'; matches: readonly Readonly<{ kind: string; id: string; key: string }>[] }>
	/** 沒有沒刪除的定義用這個名稱；`deleted` 是用這個名稱的已軟刪除定義（只給提示，不會解析到它們）。 */
	| Readonly<{ status: 'missing'; deleted: readonly Readonly<{ kind: string; id: string; key: string }>[] }>

/**
 * MCP 用名稱找定義（24 §1「讀寫工具接受名稱」〔共識：D323、D324〕；只看沒有刪除的定義，D341）。比對和名稱空間相同，不分大小寫
 * （ASCII 小寫，11 §2〔推得：D341〕）。同名的沒有刪除的定義超過一個時回 `ambiguous`，不替呼叫端挑。讀不懂的檔案略過，記進 `skipped`。
 */
export async function resolveName(source: SemanticSource, key: string, skipped: string[] = []): Promise<NameResolution> {
	const match = nameMatch(key)
	const live: { kind: string; id: string; key: string }[] = []
	const deleted: { kind: string; id: string; key: string }[] = []
	for (const kind of NAME_SOURCE_KINDS) {
		const collection = source.collection(kind)
		for (const id of await collection.ids()) {
			let stored
			try { stored = await collection.read(id) }
			catch (error) {
				if (!(error instanceof PersistenceError)) throw error
				skipped.push(id)
				continue
			}
			if (!stored) continue
			for (const name of definedNames(kind, id, stored.data)) {
				if (name.match !== match) continue
				;(stored.deleted ? deleted : live).push({ kind: name.kind, id: name.id, key: name.key })
			}
		}
	}
	if (live.length === 1) return { status: 'found', ...live[0]! }
	if (live.length > 1) return { status: 'ambiguous', matches: live }
	return { status: 'missing', deleted }
}
