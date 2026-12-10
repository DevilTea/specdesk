import type { ResourceRevision } from '../../application/dto/revisions'
import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, type Diagnostic, type JsonObject } from '../../domain/validation'
import { ASSET_RESOURCE_KIND } from '../../persistence/assets'
import { PersistenceError } from '../../persistence/errors'
import type { StoredResource } from '../../persistence/file-native'
import { FIXTURE_RESOURCE_KIND } from '../fixtures/fixture'
import { SEMANTIC_DIRECTORIES } from './collections'
import { displayFragments, fragmentRefs, ruleLabel, type DisplayedFragment, type RefDisplay } from './fragments'
import type { SemanticSource } from './nodes'
import { LIFECYCLE_RESOURCE_KIND, RULE_PARENT_FIELD, SEMANTIC_RESOURCE_KINDS } from './schema'

/**
 * 片段陣列在讀取時的顯示（F-03；21 §2「顯示」〔推得：D258、D324〕，`fragments.ts`）。一次讀取（單一節點、大綱、搜尋）建一個
 * {@link FragmentDisplay}：先 {@link FragmentDisplay.load} 要顯示的片段陣列（讀目標、目標 Rule 第一行裡的名詞和 Rule 所屬的 Feature，
 * 依 ID 快取，每個檔案最多讀一次），之後同步算顯示。顯示只在讀取時算、不存檔，所以目標改了，下一次讀取的顯示就跟著變。
 *
 * - **Rule**：目標 statement 顯示字串的第一行，截短；裡面的 Rule 引用顯示成「…」、名詞照樣顯示 `title`（`fragments.ts` 的 `ruleLabel`）。
 *   Rule 自己帶刪除標記、或所屬的 Feature 已軟刪除（實際上已刪除，11 §2〔推得：D58、D321〕）時 `status: 'deleted'`。
 * - **名詞**：`title`，另外帶 `key`；已軟刪除時 `status: 'deleted'`。
 * - **不存在**：顯示 ID，`status: 'missing'`（D258）。
 * - **種類不對**（validate 會報 error，只有繞過服務或寫入時目標還不存在才會有）：每個集合（語意節點、Lifecycle、範例資料）和 Asset 各列
 *   一次 ID 認出種類，顯示資源的 title（Lifecycle 是主體的 title，範例資料、Asset 是名稱），沒有或讀不懂時顯示 ID。
 * - 檔案在、但讀不懂時顯示 ID（不是「不存在」），檔案記進 `skipped`（`semantic.unreadable_resource`），每個檔案只記一次。
 */

type StoredRead = Readonly<{ id: string; revision: ResourceRevision; deleted: boolean; data: JsonObject }>

/** 顯示要讀的內容：讀取的來源（`SemanticSource`）或 Gherkin 匯出的來源都符合（只用到逐一讀和列 ID）。 */
export type FragmentDisplaySource = Readonly<{
	collection(kind: string): Readonly<{ read(id: string): Promise<StoredResource | undefined>; ids(): Promise<readonly string[]> }>
	assets?: SemanticSource['assets']
}>

/** 種類不對的目標最多讀幾個檔案來取 title（超過的顯示 ID）；只有繞過服務的檔案才可能超過（寫入時一段最多 100 個引用）。 */
export const MAX_OTHER_TARGET_READS = 200

export class FragmentDisplay {
	/** 讀過的 Rule、名詞（`null` 是讀不懂，`undefined` 是不存在）。 */
	private readonly rules = new Map<string, StoredRead | null | undefined>()
	private readonly nouns = new Map<string, StoredRead | null | undefined>()
	/** Feature 是否已軟刪除（讀不懂、不存在的不算）。 */
	private readonly features = new Map<string, boolean>()
	/** 不是 Rule、名詞的目標的種類和顯示（列過其他集合之後才有）。 */
	private readonly others = new Map<string, RefDisplay>()
	/** 算過的 Rule 顯示文字（依 ID）：同一條 Rule 被引用很多次時只算一次。 */
	private readonly titles = new Map<string, string>()

	constructor(private readonly source: FragmentDisplaySource, private readonly skipped: Diagnostic[]) {}

	/** 已經讀過的資源放進快取（大綱、搜尋本來就讀了全部的 Rule、名詞），不再讀一次。 */
	prime(kind: 'rule' | 'noun' | 'feature', reads: readonly StoredRead[]): void {
		for (const read of reads) {
			if (kind === 'feature') this.features.set(read.id, read.deleted)
			else (kind === 'rule' ? this.rules : this.nouns).set(read.id, read)
		}
	}

	/** 讀這些片段陣列顯示要用到的資源：引用的目標、目標 Rule 的 Feature 和它 statement 裡的名詞。 */
	async load(values: readonly unknown[]): Promise<void> {
		const targets = new Set<string>()
		for (const value of values) for (const { id } of fragmentRefs(value)) targets.add(id)
		const nested = new Set<string>()
		const unresolved = new Set<string>()
		for (const id of targets) {
			const rule = await this.readRule(id)
			if (rule) {
				await this.featureDeleted(rule.data)
				for (const ref of fragmentRefs(rule.data.statement)) nested.add(ref.id)
				continue
			}
			if (rule === null) continue
			if (await this.readNoun(id) === undefined && !this.others.has(id)) unresolved.add(id)
		}
		if (unresolved.size > 0) await this.listOthers(unresolved)
		// 目標 Rule 的 statement 裡的引用：只要知道是不是名詞、名詞的 title（Rule 引用顯示成「…」）。
		for (const id of nested) {
			if (!this.rules.has(id)) await this.readNoun(id)
		}
	}

	/** 一段片段陣列的顯示字串和帶輸出欄位的片段（要先 {@link load}）。 */
	show(value: unknown, valueText?: (column: string) => string): Readonly<{ text: string; fragments: readonly DisplayedFragment[] }> {
		return displayFragments(value, id => this.resolve(id), valueText)
	}

	/** Rule 自己的 title（被引用時的顯示文字，D258；要先 {@link load} 它的 statement）。 */
	ruleTitle(data: JsonObject): string {
		return ruleLabel(data.statement, id => this.kindOf(id), id => this.nounTitle(id))
	}

	/** 一個引用目標的顯示（要先 {@link load}）。 */
	resolve(id: string): RefDisplay {
		const rule = this.rules.get(id)
		if (rule === null) return { kind: 'rule', display: id }
		if (rule) {
			const deleted = rule.deleted || this.features.get(String(rule.data[RULE_PARENT_FIELD])) === true
			let display = this.titles.get(id)
			if (display === undefined) this.titles.set(id, display = this.ruleTitle(rule.data))
			return { kind: 'rule', display, ...(deleted ? { status: 'deleted' as const } : {}) }
		}
		const noun = this.nouns.get(id)
		if (noun === null) return { kind: 'noun', display: id }
		if (noun) {
			const key = typeof noun.data.key === 'string' ? noun.data.key : undefined
			return { kind: 'noun', ...(key !== undefined ? { key } : {}), display: typeof noun.data.title === 'string' && noun.data.title !== '' ? noun.data.title : id, ...(noun.deleted ? { status: 'deleted' as const } : {}) }
		}
		return this.others.get(id) ?? { display: id, status: 'missing' }
	}

	private kindOf(id: string): string | undefined {
		if (this.nouns.get(id)) return 'noun'
		if (this.rules.get(id)) return 'rule'
		return undefined
	}

	private nounTitle(id: string): string {
		const noun = this.nouns.get(id)
		return noun && typeof noun.data.title === 'string' && noun.data.title !== '' ? noun.data.title : id
	}

	private async readRule(id: string): Promise<StoredRead | null | undefined> {
		if (this.rules.has(id)) return this.rules.get(id)
		const read = await this.readFile('rule', id)
		this.rules.set(id, read)
		return read
	}

	private async readNoun(id: string): Promise<StoredRead | null | undefined> {
		if (this.nouns.has(id)) return this.nouns.get(id)
		const read = await this.readFile('noun', id)
		this.nouns.set(id, read)
		return read
	}

	private async readFile(kind: 'rule' | 'noun' | 'feature', id: string): Promise<StoredRead | null | undefined> {
		if (!isUuidV7(id)) return undefined
		try { return await this.source.collection(kind).read(id) as StoredRead | undefined }
		catch (error) {
			if (!(error instanceof PersistenceError)) throw error
			const path = `${SEMANTIC_DIRECTORIES[kind]}/${id}.json`
			if (!this.skipped.some(item => item.path === path)) this.skipped.push({ code: 'semantic.unreadable_resource', path, message: `This file cannot be read (${error.code}), so it was left out; it was changed outside specdesk.` })
			return null
		}
	}

	/** Rule 所屬的 Feature 已軟刪除（讀不懂、不存在、不是 Feature 的不算：那是 validate 的 error，D110）。 */
	private async featureDeleted(data: JsonObject): Promise<boolean> {
		const parent = data[RULE_PARENT_FIELD]
		if (!isUuidV7(parent)) return false
		if (!this.features.has(parent)) this.features.set(parent, (await this.readFile('feature', parent))?.deleted === true)
		return this.features.get(parent)!
	}

	/** 不是 Rule、名詞的目標：每個集合和 Asset 各列一次 ID，認出種類和 title（見檔頭「種類不對」）。 */
	private async listOthers(ids: ReadonlySet<string>): Promise<void> {
		const remaining = new Set(ids)
		const hits: { id: string; kind: string }[] = []
		for (const kind of [...SEMANTIC_RESOURCE_KINDS.filter(kind => kind !== 'rule' && kind !== 'noun'), LIFECYCLE_RESOURCE_KIND, FIXTURE_RESOURCE_KIND]) {
			if (remaining.size === 0) break
			for (const id of await this.source.collection(kind).ids()) {
				if (remaining.delete(id)) hits.push({ id, kind })
			}
		}
		if (this.source.assets && remaining.size > 0) {
			for (const id of await this.source.assets.ids()) {
				if (remaining.delete(id)) hits.push({ id, kind: ASSET_RESOURCE_KIND })
			}
		}
		for (const [index, { id, kind }] of hits.entries()) {
			let display = id
			let deleted = false
			if (index < MAX_OTHER_TARGET_READS) {
				try {
					const read = kind === ASSET_RESOURCE_KIND ? await this.source.assets!.read(id) : await this.source.collection(kind).read(id)
					display = (kind === ASSET_RESOURCE_KIND ? (read as Readonly<{ metadata: Readonly<{ name: string }> }> | undefined)?.metadata.name : otherTitle(kind, (read as StoredRead | undefined)?.data)) || id
					deleted = read?.deleted === true
				}
				catch (error) {
					if (!(error instanceof PersistenceError)) throw error
				}
			}
			this.others.set(id, { kind, display, ...(deleted ? { status: 'deleted' as const } : {}) })
		}
	}
}

/** 種類不對的目標的 title：語意節點的 `title`、Lifecycle 主體的 `title`、範例資料的 `name`。 */
function otherTitle(kind: string, data: JsonObject | undefined): string {
	if (!data) return ''
	const holder = kind === LIFECYCLE_RESOURCE_KIND ? data.subject : data
	const field = kind === FIXTURE_RESOURCE_KIND ? 'name' : 'title'
	return isRecord(holder) && typeof holder[field] === 'string' ? holder[field] : ''
}
