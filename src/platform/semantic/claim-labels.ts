import { createHash } from 'node:crypto'

import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, type JsonObject, type JsonValue } from '../../domain/validation'
import type { WorldResource } from './expression-world'
import { DERIVED_PREDICATE_PREFIX, lifecycleCompiledName, lifecycleElementIdOfName, STATE_VARIABLE_PREFIX } from './lifecycle-elements'
import { INITIAL_FIELD } from './noun-state'

/**
 * 由內容決定的 ID（11 §7.4「證明和抽樣在哪裡算」的「結果不隨內部 ID 改變」）：切出來的內容算之前，把每個 ID 換成由它指的東西的內容算出來的 ID，算完再換回來。
 *
 * **為什麼整份換**：ID 是隨機的，卻會影響結果：抽樣的種子是定義的內容（名稱就是 ID）、欄位和名詞照名稱排（決定亂數給誰、求解器先看哪個變數），語意層有好幾處照 ID 排。一處一處改容易漏，
 * 之後新增的也會再漏；算的那一邊只看得到換過的 ID，結果就不可能隨 ID 改變。
 *
 * **怎麼算**：分兩段。
 * 1. 往「讀到的東西」看的顏色（{@link Colors}，整個世界共用）：資源的顏色是它的內容的雜湊，裡面的 ID 換成指到的東西的顏色；元素（欄位、enum 值、公式、結果…）是持有它的資源的顏色加上元素自己的內容。
 *    互相指到的一起算，重複換到分得出的種類不再變多為止。
 * 2. 顏色相同的（同一種型別的兩個欄位、兩個 Feature…）再看切出來的內容裡誰用到它、用在哪裡（{@link labelsOf}）。還是分不出來的，除了名稱都相同，誰先誰後結論都一樣：挑名稱排在前面的一個、再分一次，所以同樣的內容（包括名稱）
 *    連反例也相同。
 *
 * **名稱不算**（{@link NAMES}）：改 `key`、改文字不改變結果（D328、D337）。
 *
 * **文字不是 ID**（{@link isText}、{@link textual}）：文字字面值、樣式和文字名詞的值剛好長得像 ID 也照原樣，不換、不算引用。換了的話，照字元排、比前幾碼的結論就錯了。
 *
 * **順序沒有意義的**：物件的 key 照換過的 ID 排；{@link unordered} 的陣列也是。其他的陣列（運算元、結果、`rules`、錨點…）順序有意義，照原樣。
 */
export type Labels = Readonly<{
	/** 換成由內容決定的 ID（字串裡是 ID、或 ID 衍生的名稱才換）；`value` 是一個資源的內容時，`holder` 是那個資源的 ID（一開始的值是不是文字要看它的型別）。 */
	apply: <T>(value: T, holder?: string) => T
	/** 換回原本的 ID。 */
	revert: <T>(value: T) => T
}>

type Lookup = Readonly<{
	/** 資源給檢查讀的內容（`claim-slice.ts` 拿掉不讀的欄位之後的）。 */
	dataOf: (resource: WorldResource) => JsonObject
	/** 一個 ID 解析到的資源。 */
	holderOf: (id: string) => WorldResource | undefined
	/** 整份世界的資源：清單的欄位這些元素，世界不能用 ID 查，從宣告的地方找。 */
	resources: readonly WorldResource[]
}>

const hash = (...parts: readonly unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0

/** 只給人讀的欄位：不影響顏色（值是 ID 的照樣算）。 */
const NAMES = new Set(['key', 'code', 'title', 'summary', 'statement', 'definition', 'narrative', 'notes', 'why'])
const named = (field: string, value: unknown): boolean => NAMES.has(field) && !(typeof value === 'string' && isUuidV7(value)) && !isRecord(value)

/** 操作的結果改了哪些、回傳哪些和參數，寫的順序沒有意義。 */
const SETS = new Set(['changes', 'returns', 'params'])
/** 順序沒有意義的陣列：上面幾個、結果挑的名詞（`choices`，每一筆是寫了 `noun` 的物件，D524），和 `record`、list 的欄位。 */
function unordered(name: string | undefined, value: readonly unknown[]): boolean {
	return name !== undefined && ((SETS.has(name) && value.every(item => typeof item === 'string')) || (name === 'choices' && value.every(item => isRecord(item) && typeof item.noun === 'string')) || (name === 'fields' && value.every(item => isRecord(item) && typeof item.id === 'string')))
}

/** `holder` 的這個欄位寫的是文字：文字的字面值（單一的、集合的）、enum 值的傳輸值、樣式，和文字名詞一開始的值（17 §9.1；型別要看別的名詞的，{@link replaced} 另外看）。 */
export function isText(field: string, holder: Readonly<Record<string, unknown>>): boolean {
	return field === 'pattern' || (field === 'value' && (holder.type === 'text' || isUuidV7(holder.id))) || (field === 'values' && holder.type === 'set' && holder.of === 'text') || (field === INITIAL_FIELD && isWrittenText(holder.type))
}
const isWrittenText = (type: unknown): boolean => type === 'text' || (isRecord(type) && (type.type === 'text' || (type.type === 'set' && isWrittenText(type.of))))

/** 一個 ID 在內容裡怎麼寫。 */
type Token = (id: string) => string

function written(value: unknown, token: Token, name?: string): string {
	if (typeof value === 'string') return isUuidV7(value) ? `#${token(value)}` : JSON.stringify(value)
	if (Array.isArray(value)) {
		const items = value.map(item => written(item, token))
		return `[${(unordered(name, value) ? items.sort() : items).join(',')}]`
	}
	if (isRecord(value)) return `{${Object.entries(value).filter(([key, item]) => item !== undefined && !named(key, item)).map(([key, item]) => `${isUuidV7(key) ? `#${token(key)}` : JSON.stringify(key)}:${isText(key, value) ? JSON.stringify(item) : written(item, token, key)}`).sort().join(',')}}`
	return JSON.stringify(value) ?? 'null'
}

/** 內容裡的一步：欄位名稱或陣列的位置，或用 ID 當欄位名稱的那個 ID。 */
type Step = string | Readonly<{ id: string }>
/** 內容裡出現一次的 ID；`steps` 是走到它的路。 */
type Use = Readonly<{ id: string; steps: readonly Step[] }>
/** `declared` 是裡面宣告的元素和它的內容。 */
type Shape = Readonly<{ declared: ReadonlyMap<string, unknown>; uses: readonly Use[] }>

/**
 * 內容裡宣告的元素和出現的 ID。宣告有兩種寫法：`id` 欄位，和用 ID 當欄位名稱、內容寫了 `key` 的（公式、Predicate、Lifecycle 的元素；`effect` 的 `set` 和 `record` 的欄位也用 ID 當名稱，但內容是
 * 運算式，沒有 `key`）。
 */
function shapeOf(data: unknown): Shape {
	const declared = new Map<string, unknown>()
	const uses: Use[] = []
	const walk = (value: unknown, steps: readonly Step[], name?: string): void => {
		if (typeof value === 'string') {
			if (isUuidV7(value)) uses.push({ id: value, steps })
		}
		else if (Array.isArray(value)) {
			const free = unordered(name, value)
			value.forEach((item, index) => walk(item, [...steps, free ? '*' : String(index)]))
		}
		else if (isRecord(value)) {
			// 自己有 `id` 的，裡面的都算在它底下。
			const own = isUuidV7(value.id) ? [...steps, { id: value.id }] : steps
			if (isUuidV7(value.id) && !declared.has(value.id)) declared.set(value.id, value)
			for (const [key, item] of Object.entries(value)) {
				if (isText(key, value)) continue
				if (isUuidV7(key)) {
					uses.push({ id: key, steps: own })
					if (isRecord(item) && typeof item.key === 'string' && !declared.has(key)) declared.set(key, item)
				}
				walk(item, [...own, isUuidV7(key) ? { id: key } : key], key)
			}
		}
	}
	walk(data, [])
	return { declared, uses }
}

/** 解析不到的 ID（指到不存在的東西）照原樣。 */
const unresolved = (id: string) => `?${id}`

type Paint = Readonly<{ color: string; elements: ReadonlyMap<string, string> }>
const UNPAINTED: Paint = { color: '?', elements: new Map() }

/** 重複算到分得出的種類不再變多。 */
function settled<K>(first: ReadonlyMap<K, string>, next: (known: ReadonlyMap<K, string>) => ReadonlyMap<K, string>): ReadonlyMap<K, string> {
	let known = first
	for (let kinds = new Set(known.values()).size; ;) {
		known = next(known)
		const now = new Set(known.values()).size
		if (now === kinds) return known
		kinds = now
	}
}

/** 一份世界裡每個資源和元素往「讀到的東西」看的顏色，用到時才算。 */
export class Colors {
	private readonly shapes = new Map<WorldResource, Shape>()
	private readonly painted = new Map<WorldResource, Paint>()
	private readonly holders = new Map<string, WorldResource | undefined>()
	private declarers: Map<string, WorldResource> | undefined

	constructor(private readonly lookup: Lookup) {}

	/** 一個 ID 指的東西的顏色。 */
	token(id: string): string {
		const holder = this.holderOf(id)
		if (!holder) return unresolved(id)
		if (!this.painted.has(holder)) this.settle(holder)
		return nameIn(this.painted.get(holder)!, holder, id)
	}

	/** 持有一個 ID 的資源。 */
	private holderOf(id: string): WorldResource | undefined {
		if (!this.holders.has(id)) this.holders.set(id, this.lookup.holderOf(id) ?? this.declarerOf(id))
		return this.holders.get(id)
	}

	private declarerOf(id: string): WorldResource | undefined {
		if (!this.declarers) {
			this.declarers = new Map()
			for (const resource of this.lookup.resources) for (const item of this.shape(resource).declared.keys()) if (!this.declarers.has(item)) this.declarers.set(item, resource)
		}
		return this.declarers.get(id)
	}

	private shape(resource: WorldResource): Shape {
		let shape = this.shapes.get(resource)
		if (!shape) this.shapes.set(resource, shape = shapeOf(this.lookup.dataOf(resource)))
		return shape
	}

	private paint(resource: WorldResource, known: ReadonlyMap<WorldResource, Paint>): Paint {
		const outside = (id: string, holder: WorldResource | undefined) => holder ? nameIn(known.get(holder) ?? this.painted.get(holder)!, holder, id) : unresolved(id)
		const tokens = (elements: ReadonlyMap<string, string>): Token => (id) => {
			const holder = this.holderOf(id)
			return id === resource.id ? '@' : holder === resource ? `@${elements.get(id) ?? '?'}` : outside(id, holder)
		}
		const { declared } = this.shape(resource)
		const elements = settled(new Map([...declared.keys()].map(id => [id, ''])), (before) => {
			const token = tokens(before)
			return new Map([...declared].map(([id, value]) => [id, hash(before.get(id), written(value, other => other === id ? '.' : token(other)))]))
		})
		return { color: hash(resource.kind, resource.deleted, written(this.lookup.dataOf(resource), tokens(elements))), elements }
	}

	/** 讀得到的資源由裡往外算；互相指到的（強連通的一組）一起算（Tarjan）。不用遞迴：引用可以接得很長。 */
	private settle(root: WorldResource): void {
		const order = new Map<WorldResource, number>()
		const low = new Map<WorldResource, number>()
		const stack: WorldResource[] = []
		const open = new Set<WorldResource>()
		const enter = (resource: WorldResource) => {
			order.set(resource, order.size)
			low.set(resource, order.get(resource)!)
			stack.push(resource)
			open.add(resource)
			const rest = [...new Set(this.shape(resource).uses.flatMap(({ id }) => this.holderOf(id) ?? []))].filter(other => other !== resource && !this.painted.has(other))
			return { resource, rest }
		}
		const walk = [enter(root)]
		while (walk.length > 0) {
			const { resource, rest } = walk.at(-1)!
			const next = rest.pop()
			if (next) {
				if (!order.has(next)) walk.push(enter(next))
				else if (open.has(next)) low.set(resource, Math.min(low.get(resource)!, order.get(next)!))
				continue
			}
			walk.pop()
			const parent = walk.at(-1)?.resource
			if (parent) low.set(parent, Math.min(low.get(parent)!, low.get(resource)!))
			if (low.get(resource) !== order.get(resource)) continue
			const group = stack.splice(stack.indexOf(resource))
			for (const item of group) open.delete(item)
			this.paintGroup(group)
		}
	}

	private paintGroup(group: readonly WorldResource[]): void {
		let paints = new Map(group.map(resource => [resource, UNPAINTED]))
		if (group.length === 1) paints = new Map([[group[0]!, this.paint(group[0]!, paints)]])
		else {
			settled(new Map(group.map(resource => [resource, '?'])), () => {
				paints = new Map(group.map(resource => [resource, this.paint(resource, paints)]))
				return new Map([...paints].map(([resource, { color }]) => [resource, color]))
			})
		}
		for (const [resource, paint] of paints) this.painted.set(resource, paint)
	}
}

function nameIn({ color, elements }: Paint, holder: WorldResource, id: string): string {
	return id === holder.id ? color : `${color}/${elements.get(id) ?? '?'}`
}

/** 雜湊寫成 UUIDv7 的樣子：語意層照格式認 ID。 */
function idOf(color: string): string {
	return `${color.slice(0, 8)}-${color.slice(8, 12)}-7${color.slice(12, 15)}-8${color.slice(15, 18)}-${color.slice(18, 30)}`
}

/**
 * 一份切出來的內容的 ID 要換成什麼；`slice` 是裡面的資源和給檢查讀的內容。同樣的內容不管用哪一組 ID、照什麼順序給，換出來的都相同。
 *
 * `whole` 是給整份規格用的：分不出來的先全部照名稱分，名稱也相同的一群一群分（{@link apart}），不是一次挑一個。一次一個的時間隨分不出來的數量平方成長，整份規格常有幾百個長得一樣的名詞、只有文字的 Rule。代價是改名可能換
 * 出不同的 ID；整份規格的鍵本來就含名稱。
 */
export function labelsOf(colors: Colors, slice: ReadonlyMap<WorldResource, JsonObject>, whole = false): Labels {
	const shapes = [...slice].map(([resource, data]) => ({ resource, data, ...shapeOf(data) }))
	const placed = shapes.map(({ resource, uses }) => ({ owner: resource.id, uses }))
	const names = new Map(shapes.flatMap(({ resource, data, declared }) => [[resource.id, data] as const, ...declared]).map(([id, data]) => [id, isRecord(data) && typeof data.key === 'string' ? data.key : '']))
	const known = new Map<string, string>()
	for (const { owner, uses } of placed) {
		for (const id of [owner, ...uses.map(use => use.id)]) if (!known.has(id)) known.set(id, colors.token(id))
	}
	split(known, placed, names, whole)
	const to = new Map<string, string>()
	const back = new Map<string, string>()
	for (const [id, color] of known) {
		if (color === unresolved(id)) continue
		const label = idOf(hash(color))
		to.set(id, label)
		back.set(label, id)
	}
	const texts = textual(new Map(shapes.flatMap(({ resource, data, declared }) => [[resource.id, data] as const, ...declared])))
	// 換過的 ID 由內容的雜湊算出，不會剛好和文字相同，所以換回來時不必分。
	return { apply: (value, holder) => replaced(value, to, texts, undefined, holder !== undefined && texts.has(holder)) as typeof value, revert: value => replaced(value, back) as typeof value }
}

/** 值是文字（或指到用文字識別的一筆）的名詞、欄位和公式：主張帶著的輸入和例子的值寫在它們的 ID（或衍生的名稱）底下，只有看型別才知道是不是 ID。 */
function textual(contents: ReadonlyMap<string, unknown>): ReadonlySet<string> {
	const found = new Set<string>()
	const isTextType = (type: unknown, seen: ReadonlySet<string>): boolean => {
		if (type === 'text') return true
		if (!isRecord(type)) return false
		if (type.type === 'text') return true
		if (type.type === 'set') return isTextType(type.of, seen)
		const list = type.type === 'ref' ? typeOf(type.list) : undefined
		// ref 的值是那份清單的識別值；欄位也可以直接用一個名詞的型別。
		const next = type.type === 'ref' ? isRecord(list) ? list.identity : undefined : type.noun
		return typeof next === 'string' && !seen.has(next) && isTextType(typeOf(next), new Set([...seen, next]))
	}
	const typeOf = (id: unknown): unknown => {
		const content = typeof id === 'string' ? contents.get(id) : undefined
		return isRecord(content) ? content.type : undefined
	}
	for (const id of contents.keys()) if (isTextType(typeOf(id), new Set([id]))) found.add(id)
	return found
}

/** 顏色相同的 ID 分開（檔頭第 2 段）：每一輪用「誰在哪裡用到它」和「它裡面用到什麼」換一次顏色，分不出更多時挑名稱（`names`）排在前面的一個，直到每個 ID 的顏色都不同。 */
function split(known: Map<string, string>, placed: readonly Readonly<{ owner: string; uses: readonly Use[] }>[], names: ReadonlyMap<string, string>, whole: boolean): void {
	const groupsOf = (ids: Iterable<string>) => {
		const groups = new Map<string, string[]>()
		for (const id of ids) {
			const same = groups.get(known.get(id)!)
			if (same) same.push(id)
			else groups.set(known.get(id)!, [id])
		}
		return [...groups.values()].filter(same => same.length > 1)
	}
	let tied = groupsOf(known.keys())
	if (tied.length === 0) return
	const wanted = new Set(tied.flat())
	const around = new Map([...wanted].map(id => [id, [] as Readonly<{ sign: string; owner: string; use: Use; from: number }>[]]))
	for (const { owner, uses } of placed) {
		for (const use of uses) {
			around.get(use.id)?.push({ sign: 'in', owner, use, from: 0 })
			around.get(owner)?.push({ sign: 'has', owner, use, from: 0 })
			use.steps.forEach((step, at) => { if (typeof step !== 'string') around.get(step.id)?.push({ sign: 'has', owner, use, from: at + 1 }) })
		}
	}
	const color = (id: string) => known.get(id)!
	while (tied.length > 0) {
		const before = tied.reduce((sum, same) => sum + same.length, 0) - tied.length
		const next = tied.flat().map((id): [string, string] => [id, hash(color(id), around.get(id)!.map(({ sign, owner, use, from }) =>
			`${sign} ${color(owner)} ${color(use.id)} ${use.steps.slice(from).map(step => typeof step === 'string' ? step : `#${color(step.id)}`).join('/')}`).sort())])
		for (const [id, now] of next) known.set(id, now)
		tied = groupsOf(tied.flat())
		if (tied.reduce((sum, same) => sum + same.length, 0) - tied.length < before) continue
		if (whole) {
			const left = tied.length
			for (const id of tied.flat()) known.set(id, hash(color(id), names.get(id) ?? ''))
			const still = groupsOf(tied.flat())
			if (still.length !== left || still.flat().length !== tied.flat().length) {
				tied = still
				continue
			}
			apart(known, tied.flat(), placed)
			tied = groupsOf(tied.flat())
			continue
		}
		const [first] = [...tied].sort((a, b) => compare(color(a[0]!), color(b[0]!)))
		const [chosen] = [...first!].sort((a, b) => compare(names.get(a) ?? '', names.get(b) ?? ''))
		known.set(chosen!, hash(color(chosen!), 'first'))
		tied = groupsOf(tied.flat())
	}
}

/**
 * 名稱也分不出來的（`ids`），照「直接或間接用到彼此」分成互不相干的幾群：顏色相同的兩群整群對調，內容不變，所以誰先誰後都一樣，一次全部編號。只剩自己一群、裡面還有相同的（例如繞成一圈的），挑一個出來。
 * 每一輪不是分完同樣的群，就是每一群各挑一個，所以輪數看一群有多大，不看有幾群。
 */
function apart(known: Map<string, string>, ids: readonly string[], placed: readonly Readonly<{ owner: string; uses: readonly Use[] }>[]): void {
	const parent = new Map(ids.map(id => [id, id]))
	const rootOf = (id: string): string => {
		let root = id
		while (parent.get(root) !== root) root = parent.get(root)!
		for (let at = id; at !== root;) {
			const next = parent.get(at)!
			parent.set(at, root)
			at = next
		}
		return root
	}
	for (const { owner, uses } of placed) {
		for (const { id, steps } of uses) {
			const [first, ...rest] = [owner, id, ...steps.flatMap(step => typeof step === 'string' ? [] : [step.id])].filter(item => parent.has(item))
			for (const other of rest) parent.set(rootOf(other), rootOf(first!))
		}
	}
	const clusters = new Map<string, string[]>()
	for (const id of ids) {
		const root = rootOf(id)
		const cluster = clusters.get(root)
		if (cluster) cluster.push(id)
		else clusters.set(root, [id])
	}
	const alike = new Map<string, string[][]>()
	for (const cluster of clusters.values()) {
		const sign = hash(cluster.map(id => known.get(id)!).sort())
		const same = alike.get(sign)
		if (same) same.push(cluster)
		else alike.set(sign, [cluster])
	}
	for (const [sign, same] of alike) {
		// 顏色相同、群的樣子不同的（三個一圈和六個一圈）也在這裡分開。
		for (const [at, cluster] of same.entries()) for (const id of cluster) known.set(id, hash(known.get(id)!, sign, at))
		if (same.length > 1) continue
		const counts = new Map<string, number>()
		for (const id of same[0]!) counts.set(known.get(id)!, (counts.get(known.get(id)!) ?? 0) + 1)
		const chosen = same[0]!.filter(id => counts.get(known.get(id)!)! > 1).sort((a, b) => compare(known.get(a)!, known.get(b)!))[0]
		if (chosen !== undefined) known.set(chosen, hash(known.get(chosen)!, 'first'))
	}
}

const BARE = '[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}'
/** 文字裡的 ID：原本的寫法，和編譯時由 ID 衍生的名稱裡去掉連字號的（狀態變數接了好幾個）。衍生的名稱多一種時要加在這裡，否則結果裡的名稱對不回原本的 ID，反例也不能重放。 */
const IDS = new RegExp(`[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|(?<=x|${STATE_VARIABLE_PREFIX}|${DERIVED_PREDICATE_PREFIX})(?:${BARE})+`, 'gu')

/** 有 `texts`（{@link textual}）時是換成由內容決定的 ID：文字不換，物件的 key 和順序沒有意義的陣列照換過的 ID 排好，內容的順序才不隨 ID 改變；換回來時照原樣。`textual` 是這份內容屬於一個文字名詞。 */
function replaced(value: unknown, table: ReadonlyMap<string, string>, texts?: ReadonlySet<string>, name?: string, textual = false): unknown {
	const order = texts !== undefined
	const text = (from: string) => from.length < 33 ? from : from.replaceAll(IDS, (found) => {
		if (found.includes('-')) return table.get(found) ?? found
		return (found.match(/.{32}/gu) ?? []).map((bare) => {
			const id = table.get(lifecycleElementIdOfName(`x${bare}`) ?? '')
			return id === undefined ? bare : lifecycleCompiledName(id).slice(1)
		}).join('')
	})
	if (typeof value === 'string') return text(value)
	if (Array.isArray(value)) {
		const items = value.map(item => replaced(item, table, texts))
		return order && unordered(name, items) ? items.sort((a, b) => compare(sortedBy(a), sortedBy(b))) : items
	}
	if (value instanceof Map) return new Map([...value].map(([key, item]) => [replaced(key, table, texts), replaced(item, table, texts)]))
	if (value instanceof Set) return new Set([...value].map(item => replaced(item, table, texts)))
	if (typeof value === 'object' && value !== null) {
		const raw = (key: string, item: unknown) => texts !== undefined && (isText(key, value as Record<string, unknown>) || ((texts.has(lifecycleElementIdOfName(key) ?? key) || (textual && key === INITIAL_FIELD)) && isPlainText(item)))
		const entries = Object.entries(value).map(([key, item]): [string, unknown] => [text(key), raw(key, item) ? item : replaced(item, table, texts, key)])
		return Object.fromEntries(order ? entries.sort(([a], [b]) => compare(a, b)) : entries)
	}
	return value
}

/** 一個文字，或一個集合的文字；運算式不是。 */
const isPlainText = (value: unknown): boolean => typeof value === 'string' || (Array.isArray(value) && value.every(item => typeof item === 'string'))

const sortedBy = (item: unknown): string => {
	if (typeof item === 'string') return item
	const { id, noun } = item as { id?: string; noun?: string }
	return id ?? noun ?? ''
}

/** 切出來的資源換成由內容決定的 ID，照換過的 ID 排。檔名裡有 ID，檢查不讀，拿掉。 */
export function relabeled(resources: readonly WorldResource[], labels: Labels): readonly WorldResource[] {
	return resources.map((resource): WorldResource => ({ kind: resource.kind, id: labels.apply(resource.id), deleted: resource.deleted, data: labels.apply(resource.data as JsonValue, resource.id) as JsonObject }))
		.sort((a, b) => compare(a.id, b.id) || compare(a.kind, b.kind))
}
