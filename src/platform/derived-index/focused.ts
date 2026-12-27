import { isUuidV7 } from '../../domain/uuid-v7'
import { isJsonObject, jsonNestingExceeds, type JsonObject } from '../../domain/validation'
import { ASSET_CONTENT_FILENAME, ASSET_DIRECTORY, ASSET_METADATA_FILENAME, ASSET_RESOURCE_KIND } from '../../persistence/assets'
import { buildDerivedIndex, DerivedIndex, MAX_RESOURCE_BYTES, MAX_SNAPSHOT_ASSET_BYTES, MAX_SNAPSHOT_JSON_BYTES, MAX_ASSET_CONTENT_BYTES, type IndexContributor, type IndexedNode, type IndexedResource, type ValidationDiagnostic, type WorkspaceIndexConfig } from './index'
import type { SnapshotEntry, WorkspaceSnapshot } from './snapshot'
import { claimGate, type ClaimGate } from '../semantic/claim-plan'
import { validateWith } from './validate'

/**
 * 只看幾個資源的驗證（P1-04、F-01；24 §1：批次寫入成功時，其他檢查結果附在回應的診斷裡）。結果等於整個 Workspace 的驗證篩選到這些
 * 檔案（測試比對）：它們自己的 schema、它們持有的引用（照目前的狀態解析：目標存在、種類、已軟刪除，D110、D257）、決策表、
 * 牽涉到它們的節點 ID 的重複（20 §7，包括和其他資源、Asset 重複），以及沒有檔案的 `validation.too_large`。
 *
 * 不建整個 Workspace 的索引：
 * - 這些檔案和它們引用的資源檔照常讀、解析；
 * - 讀進來的資源有 `parent`（Rule 所屬的 Feature，實際上已刪除要看它，11 §2〔推得：D58、D321〕）時，`parent` 的檔案也讀進來（只看
 *   一層）；
 * - 其他資源和 Asset 只看檔名和資料夾名稱（`list`，不讀內容）；
 * - 寫到的資源所在的集合標了 `checksReferrers`（它的檢查要讀引用方，例如 Lifecycle 的條件事件要有 condition 錨點，P1-18）時，
 *   `referrerSource` 集合（Rule）裡引用它的檔案也一起讀進索引。那些集合的每個檔案解析一次就依內容戳記（`SnapshotEntry.stamp`：Git 的
 *   blob OID、worktree 的大小、修改時間、ctime 和 inode）快取引用的目標和 `parent`，之後的寫入只重讀改過的檔案。ctime 不能用 utimes
 *   設回去，所以同樣大小、修改時間被設回原值的改寫也不會拿到舊的結果。
 * - 寫到的資源定義了名稱（名詞的 `key`，F-02）時，`nameSource` 集合（名詞）的每個檔案同樣依內容戳記快取它定義的名稱，和寫到的資源
 *   同名（比對用的名稱相同）的檔案一起讀進索引，`validation.name_duplicate` 才和整個 Workspace 的驗證相同。
 *
 * - 寫到的資源所在的集合還標了 `followsReferrers`（操作的結果的合成，D463 (3)）時，這樣讀進來的引用方也沿它們的引用往下讀（和下一點的 `targetReferrers` 相同）。
 * - 這樣讀進來的引用方本身是 `checksReferrers`、`followsReferrers` 的資源（操作）時，引用它們的檔案也讀進來、沿引用往下讀（再一層）：Lifecycle 的條件事件要看觸發它的
 *   操作上的 condition、permission Rule，`eventPath` 經過被操作觸發的事件時推出的 guard 要看操作的結果的合成（D463 (4)）。
 * - `targetReferrerKinds`：和 `targetReferrers` 一樣，只讀指定種類的引用方（Rule 的事件錨點只要知道觸發那份 Lifecycle 的事件的操作，D463 (4)）。種類指名了，所以不必是 `referrerSource` 的集合（
 *   Lifecycle 的 `per` 要看別的 Lifecycle 是不是也指到同一個名詞，D569）。
 * - 擷取結果的 `readReferrers`：寫到的資源本身要看指定種類的引用方時也一起讀（名詞寫了 `per`、`outside` 時看哪些操作會改它，17 §9.2）。
 * - `targetHolders`：寫到的資源的這些關係的目標，一路往回讀引用它們的同一種資源（操作改的清單 → 有 ref 指到它的名詞），再讀引用那些資源的指定種類的資源（D519）。
 * - `closureReferrers`：寫到的資源有指定的關係時，沿閉包讀進來的檔案（公式、`definedBy` 沿路的名詞）被哪些種類的資源引用，那些資源本身也讀進來（Rule 讀到的名詞是不是別的操作挑的，D528）。
 * - `checkedWithReferrers`：引用寫到的資源的指定種類的資源當成也寫到了，這一段的每一點都照樣對它們做，但不列它們的診斷（操作 → 測它的 Scenario：沒查完選不選得到的結果要看列算出什麼，D531）。
 * - `targetReferencesReferrers`：經由 `targetReferences` 的這些關係讀進來的檔案，它們的引用方也讀進來（受測的操作觸發的 Lifecycle 上的錨點，D493 (1)）。
 * - 寫到的資源所在的集合標了 `targetReferrers`（W-03f：Scenario 的 `eventPath` 那份 Lifecycle 上有 guard 的 condition Rule；W-03g1 加上狀態欄的 Lifecycle 上的
 *   invariant 錨點）時，`referrerSource` 集合裡引用同一個目標的檔案也一起讀進索引，再沿它們的元素引用往下讀（決策表的欄、錨點的 Predicate）。
 * - 寫到的資源所在的集合標了 `targetReferences`（W-03g1：Scenario `demonstrates` 的 Rule 的錨點）時，經由那些關係讀進來的目標檔案，它們的指定關係的目標也一起讀
 *   （Lifecycle 照檔名，Predicate 這種內嵌元素再沿閉包往下讀）。
 * - 寫到的資源引用內嵌元素（公式、Predicate、名詞的欄位和 enum 值，W-03d），或自己帶內嵌元素時，`elementSource` 集合（Rule、名詞）的
 *   每個檔案同樣依內容戳記快取它的元素 ID 和引用的目標：持有被引用元素的檔案、和寫到的資源有同一個元素 ID 的檔案一起讀進索引，再沿這些
 *   檔案的引用往下讀（公式的閉包），公式的組合錯誤和 `semantic.element_id_duplicate` 才和整個 Workspace 的驗證相同。
 * - 讀進來的資源的 `followedRelations`（集合的 `of`、ref 的 `list`、名詞的 `definedBy`）的目標也讀；目標是內嵌元素（D468：`definedBy` 指的公式、Predicate、決策表的輸出）時，
 *   持有它的檔案同樣讀進來，再沿閉包往下讀。依賴循環（`semantic.dependency_cycle`）在名詞或 Rule 往前走得到的範圍裡，所以這樣讀到的範圍就夠判斷循環和代換。
 *
 * 不做的檢查：不符合版面的檔案、Asset 的一致性、和目標分支比對節點 ID（那些在 `validate` 和 merge 時做）；Lifecycle 的 guard 抽象（W-05）照原本的分析，
 * 結論改看 guard 之下的 assertion 和兩種 guard 的診斷只有 `validate` 有（`ValidationContext.focused`）。寫入的回應另外在整個 Workspace 的索引上
 * 算寫到的 Lifecycle 的 guard 抽象，取代原本的分析（`src/server/projects/semantic.ts`，2026-12-18 D472 修訂 11 §7.4）。`too_large` 照列出的
 * 大小估算（Asset 的內容只看列出的大小）。
 */

type CachedFile = Readonly<{ targets: readonly string[]; parent?: string; names?: readonly string[]; elements?: readonly string[]; elementTargets?: readonly string[] }> | null

/** `referrerSource`、`nameSource` 集合的檔案：路徑和內容戳記 → 引用的目標、`parent` 和定義的名稱（比對用的形式；讀不懂的是 `null`）。只放在記憶體，數量有上限。 */
const referrerCache = new Map<string, CachedFile>()
const REFERRER_CACHE_LIMIT = 50_000

/** 測試用：清掉引用方的快取。 */
export function clearFocusedCache(): void {
	referrerCache.clear()
}

function remember(key: string, value: CachedFile): void {
	referrerCache.delete(key)
	referrerCache.set(key, value)
	while (referrerCache.size > REFERRER_CACHE_LIMIT) referrerCache.delete(referrerCache.keys().next().value!)
}

function decode(bytes: Uint8Array, id: string): Readonly<{ deleted: boolean; data: JsonObject }> | undefined {
	let text: string
	try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
	catch { return undefined }
	if (jsonNestingExceeds(text)) return undefined
	let value: unknown
	try { value = JSON.parse(text) }
	catch { return undefined }
	if (!isJsonObject(value) || value.id !== id || (Object.hasOwn(value, 'deleted') && value.deleted !== true)) return undefined
	const { id: _id, deleted: _deleted, ...data } = value
	void _id
	void _deleted
	return { deleted: value.deleted === true, data: data as JsonObject }
}

const resourceId = (entry: SnapshotEntry, directory: string): string | undefined => {
	const name = entry.path.slice(directory.length + 1)
	if (!entry.regular || name.includes('/') || !name.endsWith('.json')) return undefined
	const id = name.slice(0, -'.json'.length)
	return isUuidV7(id) ? id : undefined
}

export async function validateResources(source: WorkspaceSnapshot, config: WorkspaceIndexConfig, files: readonly string[]): Promise<readonly ValidationDiagnostic[]> {
	return (await readForValidation(source, config, files)).validate()
}

/** 讀好的內容（{@link readForValidation}）：`resource` 查讀進來的資源，`validate` 只用讀好的內容算，不再讀 `source`。 */
export type ReadValidation = Readonly<{ resource: (file: string) => IndexedResource | undefined; validate: (gate?: ClaimGate) => Promise<readonly ValidationDiagnostic[]> }>

/**
 * {@link validateResources} 讀內容的部分：呼叫端在鎖裡呼叫，放掉鎖之後再 `validate()`（D499）。`validate` 預設等主張都有結果，要算很久，不能佔著鎖；給 `now` 的閘門時不等，沒有結果的記在閘門的 `open`。結果對應讀的那一刻的內容，之後的寫入不影響。
 */
export async function readForValidation(source: WorkspaceSnapshot, config: WorkspaceIndexConfig, files: readonly string[]): Promise<ReadValidation> {
	if (files.length === 0) return { resource: () => undefined, validate: async () => [] }
	// 每個資料夾只列一次（建索引時會再列一次集合目錄）。
	const listed = new Map<string, Promise<readonly SnapshotEntry[]>>()
	const snapshot: WorkspaceSnapshot = Object.freeze({
		...source,
		list: (directory: string) => {
			let found = listed.get(directory)
			if (!found) listed.set(directory, found = source.list(directory))
			return found
		},
	})
	const maxResource = config.limits?.resourceBytes ?? MAX_RESOURCE_BYTES
	const listings = new Map<IndexContributor, readonly SnapshotEntry[]>()
	for (const contributor of config.contributors) listings.set(contributor, await snapshot.list(contributor.directory))
	const assets = await snapshot.list(ASSET_DIRECTORY)
	const written = new Set(files)
	const contributorOf = (file: string) => config.contributors.find(item => file.startsWith(`${item.directory}/`))
	/** 一個 ID 在各集合裡的檔案（只看列出的檔名）。 */
	const filesOf = (id: string): readonly string[] => {
		const found: string[] = []
		for (const [other, entries] of listings) {
			const path = `${other.directory}/${id}.json`
			if (entries.some(entry => entry.path === path)) found.push(path)
		}
		return found
	}

	const included = new Set(files)
	/** 讀進來的檔案（寫到的和它們引用的）各自的 `parent`：再讀一層。 */
	const parents = new Set<string>()
	const extract = (file: string, bytes: Uint8Array | undefined) => {
		const contributor = contributorOf(file)
		const id = file.slice(file.lastIndexOf('/') + 1, -'.json'.length)
		const decoded = contributor && bytes ? decode(bytes, id) : undefined
		return contributor && decoded ? { contributor, id, extracted: contributor.extract({ kind: contributor.kind, id, deleted: decoded.deleted, data: decoded.data, file }) } : undefined
	}
	/** 一個集合的檔案照戳記快取解析（沒有快取的才讀）：引用的目標、`parent`、定義的名稱和內嵌元素。 */
	const parseCollection = async (contributor: IndexContributor, entries: readonly SnapshotEntry[]): Promise<ReadonlyMap<string, CachedFile>> => {
		const parsed = new Map<string, CachedFile>()
		const stale: { entry: SnapshotEntry; id: string; key: string }[] = []
		for (const entry of entries) {
			const id = resourceId(entry, contributor.directory)
			if (id === undefined || written.has(entry.path) || (entry.size ?? 0) > maxResource) continue
			const key = `${entry.path}\0${entry.stamp ?? ''}`
			if (entry.stamp !== undefined && referrerCache.has(key)) parsed.set(entry.path, referrerCache.get(key)!)
			else stale.push({ entry, id, key })
		}
		for (let start = 0; start < stale.length; start += 500) {
			const batch = stale.slice(start, start + 500)
			const contents = await snapshot.read(batch.map(item => item.entry.path))
			for (const { entry, key } of batch) {
				const found = extract(entry.path, contents.get(entry.path))
				const value: CachedFile = found ? { targets: [...new Set(found.extracted.references.map(reference => reference.target))], ...(found.extracted.parent ? { parent: found.extracted.parent.id } : {}), ...(found.extracted.names?.length ? { names: found.extracted.names.map(name => name.match) } : {}), ...(found.extracted.elements?.length ? { elements: [...new Set(found.extracted.elements.map(element => element.id))] } : {}), ...(found.extracted.references.some(reference => reference.element === true) ? { elementTargets: [...new Set(found.extracted.references.filter(reference => reference.element === true).map(reference => reference.target))] } : {}) } : null
				if (entry.stamp !== undefined) remember(key, value)
				parsed.set(entry.path, value)
			}
		}
		return parsed
	}

	// `checkedWithReferrers`（D531）：引用寫到的資源的這幾種資源（操作 → 測它的 Scenario），下面當成也寫到了。
	const alongside: string[] = []
	for (const [contributor, entries] of listings) {
		const ids = new Set(files.filter(file => contributorOf(file)?.checkedWithReferrers?.includes(contributor.kind) === true).map(file => file.slice(file.lastIndexOf('/') + 1, -'.json'.length)))
		if (ids.size === 0) continue
		for (const [path, value] of await parseCollection(contributor, entries)) if (value?.targets.some(target => ids.has(target)) === true) alongside.push(path)
	}
	for (const path of alongside) included.add(path)
	const roots = [...files, ...alongside]
	// 這些檔案持有的引用的目標裡是資源檔的：照檔名找，一起讀（要知道種類和是否已軟刪除）。
	const writtenContents = await snapshot.read(roots)
	// 寫到的資源裡，檢查要讀引用方的（`checksReferrers`）；寫到的資源定義的名稱（比對用的形式）。
	const watched = new Set<string>()
	/** 寫到的 `checksReferrers` 資源裡，引用方還要沿引用往下讀的（`followsReferrers`）。 */
	const watchedFollowed = new Set<string>()
	/** 寫到的資源的 `targetReferrers` 關係的目標（W-03f）。 */
	const watchedTargets = new Set<string>()
	/** 寫到的資源的 `targetReferrerKinds` 關係的目標：目標 → 只讀這些種類的引用方。 */
	const watchedTargetKinds = new Map<string, Set<string>>()
	/** 寫到的資源的 `targetHolders` 關係的目標：持有者的種類 → 目標和要再讀的引用方的種類。 */
	const heldTargets = new Map<string, { targets: Set<string>; referrers: Set<string> }>()
	/** 寫到的資源的 `closureReferrers`：要讀閉包的引用方的種類。 */
	const closureReferrers = new Set<string>()
	const writtenNames = new Set<string>()
	const targetFiles = new Set<string>()
	/** 寫到的資源（和之後沿閉包讀進來的檔案）引用的目標、寫到的資源的元素 ID（W-03d）。 */
	const referenced = new Set<string>()
	const writtenElements = new Set<string>()
	/** 寫到的資源的 `targetReferences`（W-03g1）：目標的 ID → 那個目標要再往外讀的關係。 */
	const followed = new Map<string, Set<string>>()
	/** 寫到的資源的 `targetReferencesReferrers`。 */
	const writtenTargetReferencesReferrers = new Set<string>()
	for (const file of roots) {
		const found = extract(file, writtenContents.get(file))
		if (!found) continue
		for (const relation of found.contributor.targetReferencesReferrers ?? []) writtenTargetReferencesReferrers.add(relation)
		for (const reference of found.extracted.references) {
			const relations = found.contributor.targetReferences?.[reference.relation]
			if (!relations) continue
			const set = followed.get(reference.target) ?? new Set<string>()
			for (const relation of relations) set.add(relation)
			followed.set(reference.target, set)
		}
		if (found.contributor.checksReferrers === true) watched.add(found.id)
		if (found.contributor.checksReferrers === true && found.contributor.followsReferrers === true) watchedFollowed.add(found.id)
		for (const reference of found.extracted.references) if (found.contributor.targetReferrers?.includes(reference.relation) === true) watchedTargets.add(reference.target)
		for (const reference of found.extracted.references) {
			const kinds = found.contributor.targetReferrerKinds?.[reference.relation]
			if (!kinds) continue
			const set = watchedTargetKinds.get(reference.target) ?? new Set<string>()
			for (const kind of kinds) set.add(kind)
			watchedTargetKinds.set(reference.target, set)
		}
		if (found.extracted.readReferrers) watchedTargetKinds.set(found.id, new Set([...watchedTargetKinds.get(found.id) ?? [], ...found.extracted.readReferrers]))
		for (const reference of found.extracted.references) {
			const holders = found.contributor.targetHolders?.[reference.relation]
			if (!holders) continue
			const known = heldTargets.get(holders.kind) ?? { targets: new Set<string>(), referrers: new Set<string>() }
			known.targets.add(reference.target)
			for (const kind of holders.referrers) known.referrers.add(kind)
			heldTargets.set(holders.kind, known)
		}
		for (const reference of found.extracted.references) for (const kind of found.contributor.closureReferrers?.[reference.relation] ?? []) closureReferrers.add(kind)
		for (const kind of found.extracted.closureReferrers ?? []) closureReferrers.add(kind)
		for (const name of found.extracted.names ?? []) writtenNames.add(name.match)
		for (const element of found.extracted.elements ?? []) writtenElements.add(element.id)
		for (const reference of found.extracted.references) if (reference.element === true) referenced.add(reference.target)
		if (found.extracted.parent) parents.add(found.extracted.parent.id)
		for (const reference of found.extracted.references) {
			for (const path of filesOf(reference.target)) {
				if (!included.has(path)) targetFiles.add(path)
				included.add(path)
			}
		}
	}
	// 引用的目標的 `parent`（例如被引用的 Rule 所屬的 Feature 已軟刪除時，目標實際上算已刪除）。
	const targetContents = await snapshot.read([...targetFiles].filter(path => (contributorOf(path) !== undefined)))
	for (const path of targetFiles) {
		const found = extract(path, targetContents.get(path))
		if (found?.extracted.parent) parents.add(found.extracted.parent.id)
		// `targetReferences`（W-03g1）：例如 Scenario `demonstrates` 的 Rule 的錨點引用的 Lifecycle 和 Predicate。
		const relations = found && followed.get(found.id)
		if (!found || !relations) continue
		for (const reference of found.extracted.references) {
			if (!relations.has(reference.relation)) continue
			if (reference.element === true) referenced.add(reference.target)
			else for (const file of filesOf(reference.target)) included.add(file)
			// `targetReferencesReferrers`（D493 (1)）：這樣讀進來的目標，引用它的檔案也讀。
			if (reference.element !== true && writtenTargetReferencesReferrers.has(reference.relation)) watchedTargets.add(reference.target)
		}
	}

	// `referrerSource` 集合的其他檔案：只在寫到 `checksReferrers` 的資源時需要。讀進來的引用方是 `checksReferrers`、`followsReferrers` 的資源（操作）時，
	// 再掃一輪讀它們的引用方（D463 (4)，見檔頭）。
	let names = writtenNames.size > 0
	for (let round = 0; round < 2 && (watched.size > 0 || names || watchedTargets.size > 0 || watchedTargetKinds.size > 0); round++) {
		/** 這一輪讀進來的 `checksReferrers`、`followsReferrers` 引用方（下一輪的 `watchedFollowed`）。 */
		const nested = new Set<string>()
		for (const [contributor, entries] of listings) {
			const referrers = (watched.size > 0 || watchedTargets.size > 0) && contributor.referrerSource === true
			const kinded = [...watchedTargetKinds.values()].some(kinds => kinds.has(contributor.kind))
			const sameNames = names && contributor.nameSource === true
			if (!referrers && !sameNames && !kinded) continue
			const parsed = await parseCollection(contributor, entries)
			// 引用寫到的 `checksReferrers` 資源的檔案（例如錨定在寫到的 Lifecycle 上的 Rule）、和寫到的資源同名的定義一起讀進索引。
			for (const [path, value] of parsed) {
				// 已經讀進來的也要往下讀：可能只是別的資源引用的目標（例如 Scenario `demonstrates` 的 Rule，它的決策表還讀別的操作的結果）。
				if (!value) continue
				const sameTarget = (referrers && value.targets.some(target => watchedTargets.has(target))) || (kinded && value.targets.some(target => watchedTargetKinds.get(target)?.has(contributor.kind) === true))
				const referrer = (referrers && value.targets.some(target => watched.has(target))) || sameTarget
				const sameName = sameNames && value.names?.some(name => writtenNames.has(name)) === true
				if (!referrer && !sameName) continue
				included.add(path)
				if (value.parent !== undefined) parents.add(value.parent)
				// 引用同一個目標的檔案（W-03f）、引用 `followsReferrers` 資源的檔案（D463 (3)）：沿它的引用往下讀（決策表的欄引用的公式、名詞和其他 Lifecycle）。
				if (sameTarget || (referrers && value.targets.some(target => watchedFollowed.has(target)))) {
					for (const target of value.elementTargets ?? []) referenced.add(target)
					for (const target of value.targets) if (!(value.elementTargets ?? []).includes(target)) for (const file of filesOf(target)) included.add(file)
				}
				// 只沿 `watched`、`targetReferrers` 讀進來的操作再走一層；`targetReferrerKinds` 讀進來的只要它本身。
				const plain = referrers && (value.targets.some(target => watched.has(target)) || value.targets.some(target => watchedTargets.has(target)))
				if (plain && contributor.checksReferrers === true && contributor.followsReferrers === true) nested.add(path.slice(path.lastIndexOf('/') + 1, -'.json'.length))
			}
		}
		// 下一輪只找這一輪讀進來的操作的引用方。
		watched.clear()
		watchedFollowed.clear()
		watchedTargets.clear()
		watchedTargetKinds.clear()
		names = false
		for (const id of nested) {
			watched.add(id)
			watchedFollowed.add(id)
		}
	}

	// `targetHolders`（D519）：從目標往回找，直到沒有新的持有者，再找引用持有者的資源。一起寫到的檔案已經讀進來，但也要沿著它找。
	const holdingFiles = async (kind: string): Promise<readonly (readonly [string, string, NonNullable<CachedFile>])[]> => {
		const found: (readonly [string, string, NonNullable<CachedFile>])[] = []
		for (const [contributor, entries] of listings) {
			if (contributor.kind !== kind) continue
			for (const [path, value] of await parseCollection(contributor, entries)) if (value) found.push([path, path.slice(path.lastIndexOf('/') + 1, -'.json'.length), value])
			for (const file of files) {
				const own = file.startsWith(`${contributor.directory}/`) ? extract(file, writtenContents.get(file)) : undefined
				if (own) found.push([file, own.id, { targets: own.extracted.references.map(reference => reference.target) }])
			}
		}
		return found
	}
	for (const [kind, { targets, referrers }] of heldTargets) {
		const candidates = await holdingFiles(kind)
		const held = new Set<string>()
		for (let next = [...targets]; next.length > 0;) {
			const from = new Set(next)
			const holding = candidates.filter(([, id, value]) => !held.has(id) && value.targets.some(target => from.has(target)))
			for (const [path, id] of holding) {
				held.add(id)
				included.add(path)
			}
			next = holding.map(([, id]) => id)
		}
		for (const referrer of referrers) for (const [path, , value] of await holdingFiles(referrer)) if (value.targets.some(target => held.has(target))) {
			included.add(path)
			// Rule 所屬的 Feature 已軟刪除時，它實際上也算已刪除。
			if (value.parent !== undefined) parents.add(value.parent)
		}
	}

	// 內嵌元素（W-03d）：寫到的資源引用的目標不是資源檔（公式、Predicate、欄位、enum 值），或寫到的資源自己帶元素時，找出持有那些元素的檔案、
	// 和寫到的資源有同一個元素 ID 的檔案，再沿讀進來的檔案的引用往下讀（公式的閉包）。`elementSource` 集合只在用到時解析一次。
	let elementIndex: Readonly<{ cached: ReadonlyMap<string, CachedFile>; holders: ReadonlyMap<string, readonly string[]> }> | undefined
	const elementHolders = async () => {
		if (elementIndex) return elementIndex
		const cached = new Map<string, CachedFile>()
		const holders = new Map<string, string[]>()
		for (const [contributor, entries] of listings) {
			if (contributor.elementSource !== true) continue
			for (const [path, value] of await parseCollection(contributor, entries)) {
				cached.set(path, value)
				for (const element of value?.elements ?? []) holders.set(element, [...(holders.get(element) ?? []), path])
			}
		}
		return elementIndex = { cached, holders }
	}
	const visited = new Set<string>()
	/** 從這些元素出發沿閉包讀進持有它們的檔案（`seeds` 是寫到的資源的元素 ID：持有同一個 ID 的檔案）。 */
	const readClosure = async (targets: Iterable<string>, seeds: Iterable<string> = []) => {
		const { cached, holders } = await elementHolders()
		const queue = [...targets]
		const take = (path: string) => {
			if (included.has(path) && !cached.has(path)) return
			if (visited.has(path)) return
			visited.add(path)
			included.add(path)
			const value = cached.get(path)
			if (value?.parent !== undefined) parents.add(value.parent)
			// 公式的閉包：沿元素引用往下讀；名詞等資源檔的目標照上面的規則已經讀進來（被讀進來的檔案自己的一般引用不必再往下讀，
			// 要往下讀的由 `followedRelations` 指定，例如名詞的 `definedBy`，D468）。
			for (const target of value?.elementTargets ?? []) queue.push(target)
			for (const target of value?.targets ?? []) if (!(value?.elementTargets ?? []).includes(target)) for (const file of filesOf(target)) included.add(file)
		}
		for (const id of seeds) for (const path of holders.get(id) ?? []) take(path)
		while (queue.length > 0) {
			const target = queue.shift()!
			for (const path of [...filesOf(target), ...(holders.get(target) ?? [])]) take(path)
		}
	}
	if (referenced.size > 0 || writtenElements.size > 0) await readClosure(referenced, writtenElements)
	// `followedRelations`（D466、D468）：讀進來的這種資源的這些引用的目標也一起讀，讀到新的檔案時再看一輪。目標是內嵌元素時（名詞的 `definedBy` 指到
	// 公式、Predicate、決策表的輸出）沿它的閉包讀，依賴鏈上的名詞、定義和決策表才和整個 Workspace 的驗證相同（循環、代換，D468）。
	const following = config.contributors.filter(contributor => (contributor.followedRelations?.length ?? 0) > 0)
	const followedFiles = new Set<string>()
	while (following.length > 0) {
		const pending = [...included].filter(path => !followedFiles.has(path) && following.some(contributor => path.startsWith(`${contributor.directory}/`)))
		if (pending.length === 0) break
		const contents = await snapshot.read(pending)
		const elementTargets: string[] = []
		for (const path of pending) {
			followedFiles.add(path)
			const found = extract(path, contents.get(path))
			if (!found) continue
			for (const reference of found.extracted.references) {
				if (found.contributor.followedRelations?.includes(reference.relation) !== true) continue
				if (reference.element === true) elementTargets.push(reference.target)
				else for (const file of filesOf(reference.target)) included.add(file)
			}
		}
		if (elementTargets.length > 0) await readClosure(elementTargets)
	}
	for (const parent of parents) {
		for (const path of filesOf(parent)) included.add(path)
	}
	// `closureReferrers`（D528）：閉包讀完之後，引用裡面任何一個檔案的這幾種資源，只要它本身。
	if (closureReferrers.size > 0) {
		const reached = new Set([...included].filter(path => path.endsWith('.json')).map(path => path.slice(path.lastIndexOf('/') + 1, -'.json'.length)))
		for (const [contributor, entries] of listings) {
			if (!closureReferrers.has(contributor.kind)) continue
			for (const [path, value] of await parseCollection(contributor, entries)) if (value?.targets.some(target => reached.has(target)) === true) included.add(path)
		}
	}
	// 文件資源（D460 的章清單）很小，一律讀進來：Feature 的 `chapter` 指到清單裡沒有的章時的 warning 要它。
	for (const document of config.documents ?? []) included.add(document.path)

	const focused: WorkspaceSnapshot = Object.freeze({
		list: async (directory: string) => (await snapshot.list(directory)).filter(entry => included.has(entry.path)),
		read: (paths: readonly string[]) => snapshot.read(paths.filter(path => included.has(path))),
		digests: (paths: readonly string[], maxBytes: number) => snapshot.digests(paths.filter(path => included.has(path)), maxBytes),
	})
	// 不符合版面的檔案不在這裡檢查（`layoutRoots` 不列，省掉整個語意資料夾的走訪）。
	const core = await buildDerivedIndex(focused, { ...config, layoutRoots: [] })

	// 其他節點：資源和 Asset 照名稱。
	const extra: IndexedNode[] = []
	let jsonBytes = 0
	let assetBytes = 0
	for (const [contributor, entries] of listings) {
		for (const entry of entries) {
			const id = resourceId(entry, contributor.directory)
			if (id === undefined) continue
			if ((entry.size ?? 0) <= maxResource) jsonBytes += entry.size ?? 0
			if (included.has(entry.path)) continue
			extra.push({ id, kind: contributor.kind, deleted: false, file: entry.path })
		}
	}
	// 每個有 asset.json 或內容檔的 `assets/<UUIDv7>/` 是一個節點（和整個索引相同）。
	const assetIds = new Set<string>()
	for (const entry of assets) {
		const [, id, name, ...rest] = entry.path.split('/')
		if (!entry.regular || !id || !isUuidV7(id) || rest.length > 0 || (name !== ASSET_METADATA_FILENAME && name !== ASSET_CONTENT_FILENAME)) continue
		assetIds.add(id)
		if (name === ASSET_METADATA_FILENAME) {
			if ((entry.size ?? 0) <= maxResource) jsonBytes += entry.size ?? 0
		}
		else if ((entry.size ?? 0) <= MAX_ASSET_CONTENT_BYTES) assetBytes += entry.size ?? 0
	}
	for (const id of assetIds) extra.push({ id, kind: ASSET_RESOURCE_KIND, deleted: false, file: `${ASSET_DIRECTORY}/${id}/${ASSET_METADATA_FILENAME}` })

	const index = new DerivedIndex({ nodes: [...[...core.nodes.values()].flat(), ...extra], references: core.references, resources: core.resources, diagnostics: core.diagnostics, config: { ...core.config, context: { ...core.config.context, focused: true, written } }, names: [...core.names.values()].flat(), elements: [...core.elements.values()].flat(), documents: [...core.documents.values()] })
	const resources = new Map(index.resources.map(resource => [resource.file, resource]))
	return {
		resource: file => resources.get(file),
		validate: async (gate: ClaimGate = claimGate('wait')) => {
			const nodes = new Set([...index.nodes.values()].flat().filter(node => written.has(node.file)).map(node => node.id))
			// 上層已軟刪除的警告每個上層一筆、位置是上層的檔案（`validate.ts`）：寫到的資源的上層的那一筆也列出，訊息改成只講這次寫到的資源
			// （聚焦的索引只讀進寫到的檔案，數量不是那個上層底下的全部）。
			const containers = new Map<string, string[]>()
			for (const reference of index.references) {
				if (reference.container && written.has(reference.file)) containers.set(reference.target, [...(containers.get(reference.target) ?? []), reference.source.id])
			}
			const found = (await validateWith(index, gate)).flatMap((item) => {
				if (item.code === 'validation.target_deleted' && item.node !== undefined && containers.has(item.node) && !(item.file !== undefined && written.has(item.file))) {
					const ids = [...new Set(containers.get(item.node))].sort()
					const container = index.resolve(item.node).find(node => node.deleted)
					return [{ ...item, message: `The ${container?.kind ?? 'resource'} ${item.node} is deleted, so ${ids.length === 1 ? 'the Rule' : `the ${ids.length} Rules`} written here count${ids.length === 1 ? 's' : ''} as deleted too (${ids.join(', ')}); references to ${ids.length === 1 ? 'it' : 'them'} only warn. Restore the ${container?.kind ?? 'resource'} to bring ${ids.length === 1 ? 'it' : 'them'} back (D58, D110, 11 §2).` }]
				}
				return (item.file !== undefined && written.has(item.file)) || (item.code === 'validation.duplicate_id' && item.node !== undefined && nodes.has(item.node)) ? [item] : []
			})
			if (jsonBytes > (config.limits?.snapshotBytes ?? MAX_SNAPSHOT_JSON_BYTES) || assetBytes > (config.limits?.assetBytes ?? MAX_SNAPSHOT_ASSET_BYTES))
				found.push({ level: 'error', code: 'validation.too_large', path: '/', message: 'The Workspace has more resource or Asset bytes than one validation reads, so some were not read or checked; the merge is blocked until it is smaller (21 §4).' })
			return found
		},
	}
}
