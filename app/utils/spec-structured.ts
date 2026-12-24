import type { DecisionColumnName, DecisionTableLayout } from './spec-view'
import type { DiagramState, DiagramTransition } from './state-diagram'

/**
 * 結構化內文畫面（P1-26、W-03i2；11 §6、§7.5、§8）用的純函式：把伺服器給的資料排成畫面要的形狀。這裡不讀資料、不決定規格的意思，只做
 * 排版：區域的方塊放進決策表的哪一欄、例子表的格對上哪一欄、傳輸值怎麼寫成一行字。伺服器才是權威；對不上的東西照原樣列出來，不猜。
 */

type Json = Readonly<Record<string, unknown>>
const isJson = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined
const lower = (value: string): string => value.toLowerCase()

// ---- 值 ----

/**
 * 一個傳輸值寫成一行字（11 §2 的傳輸格式）：十進位字串、enum 的值、狀態的 key 照寫，boolean 寫 `true`、`false`；清單寫成
 * `[{單價: 500, 數量: 2}; …]`（欄位照資料裡的 key）；沒有給的格是空字串。`none` 是 null（沒有值，D498 (1)）的寫法，清單裡沒有值的欄位不寫。
 */
export function transportValueText(value: unknown, none = ''): string {
	if (value === undefined) return ''
	if (value === null) return none
	if (typeof value === 'string') return value
	if (typeof value === 'boolean' || typeof value === 'number') return String(value)
	if (Array.isArray(value)) return `[${value.map(item => transportValueText(item, none)).join('; ')}]`
	if (isJson(value)) return `{${Object.entries(value).map(([key, item]) => `${key}: ${transportValueText(item, none)}`).join(', ')}}`
	return ''
}

// ---- 決策表的區域 ----

export type DecisionBox = Readonly<{
	/** 每個輸入欄一格，順序和 `layout.inputs` 相同；沒寫的欄是任何值。 */
	cells: readonly (unknown | undefined)[]
	/** 對不上任何欄的 key（照原樣列出來）。 */
	rest: readonly Readonly<{ key: string; value: unknown }>[]
}>

/**
 * 分析結果的一個方塊（key 檢視的 `when`：欄的 key → 儲存格）排進決策表的輸入欄。哪個 key 是哪一欄照伺服器給的 `names`（和表格本身同一份
 * 判斷，`decisionTableLayout`）；對不上的 key 不猜，放在 `rest`。
 */
export function decisionBoxCells(layout: DecisionTableLayout, names: readonly DecisionColumnName[], box: unknown): DecisionBox {
	const named = new Map(names.map(name => [name.id, name]))
	const known = new Map<string, number>()
	for (const [index, column] of layout.inputs.entries()) known.set(lower(column.id), index)
	for (const [index, column] of layout.inputs.entries()) {
		const key = named.get(column.id)?.key ?? column.label
		if (key !== '' && !known.has(lower(key))) known.set(lower(key), index)
	}
	const cells: (unknown | undefined)[] = layout.inputs.map(() => undefined)
	const rest: { key: string; value: unknown }[] = []
	if (isJson(box)) {
		for (const [key, value] of Object.entries(box)) {
			const index = known.get(lower(key))
			if (index === undefined) rest.push({ key, value })
			else cells[index] = value
		}
	}
	return { cells, rest }
}

export type DecisionElementName = Readonly<{ key: string; title?: string }>

function elementNames(items: unknown): ReadonlyMap<string, DecisionElementName> {
	const names = new Map<string, DecisionElementName>()
	if (!Array.isArray(items)) return names
	for (const item of items) {
		if (!isJson(item) || typeof item.id !== 'string') continue
		const title = text(item.title)
		names.set(item.id, { key: text(item.key) ?? item.id, ...(title === undefined ? {} : { title }) })
	}
	return names
}

/** 決策表每一列的名稱（列的 ID → key 和標題），給檢查結果裡提到的列用。 */
export function decisionRuleNames(table: unknown): ReadonlyMap<string, DecisionElementName> {
	return elementNames(isJson(table) ? table.rules : undefined)
}

/** 決策表每個輸出的名稱（輸出的 ID → key 和標題）。 */
export function decisionOutputNames(table: unknown): ReadonlyMap<string, DecisionElementName> {
	return elementNames(isJson(table) ? table.outputs : undefined)
}

// ---- 例子表 ----

/** 伺服器給的每個欄的稱呼（`examplesColumns`）。 */
export type ExampleColumnNameLike = Readonly<{ id: string; key: string; display: string; kind: string; target: string }>
/** 伺服器給的每一列的求值結果（`examples.rows`）。 */
export type ExampleRowResultLike = Readonly<{
	row: string
	position: Readonly<{ reached?: readonly string[]; states?: Readonly<Record<string, string>> }>
	expects: readonly Readonly<{ column: string; status: string; actual?: unknown; code?: string }>[]
	guards: readonly Readonly<{ step: number; event: string; table: string; produced?: boolean; status: string; code?: string }>[]
	tables: readonly Readonly<{ table: string; status: string; code?: string }>[]
}>

export type ExampleColumn = Readonly<{ id: string; label: string; kind: string; target?: string }>
export type ExampleExpectCell = Readonly<{ expected: unknown | undefined; status?: string; actual?: unknown; code?: string }>
export type ExampleRowLayout = Readonly<{
	id: string
	title?: string
	source: string
	inputs: readonly (unknown | undefined)[]
	expects: readonly ExampleExpectCell[]
	/** 這一列有沒有求值結果（例子表不能求值時每一列都沒有）。 */
	evaluated: boolean
	reached: readonly string[]
	states: readonly Readonly<{ key: string; state: string }>[]
	guards: ExampleRowResultLike['guards']
	tables: ExampleRowResultLike['tables']
}>
export type ExampleTableLayout = Readonly<{ inputs: readonly ExampleColumn[]; expects: readonly ExampleColumn[]; rows: readonly ExampleRowLayout[] }>

/**
 * Scenario 的例子表（伺服器讀取時的 key 檢視，`examples-key-view.ts`）排成一張表：一欄一個輸入、一欄一個預期，一列一個例子。`values` 和
 * `expect` 的 key 對到哪一欄照伺服器給的 `names`；沒有 `names` 的欄只認欄的 ID 和來源的名稱。預期值照例子表寫的（key 檢視），求值結果
 * （狀態、算出的值、位置）照 `results`，用列的 ID 和欄的 ID 對。格式不對的表回傳 undefined。
 */
export function exampleTableLayout(examples: unknown, names: readonly ExampleColumnNameLike[] = [], results: readonly ExampleRowResultLike[] | undefined = undefined): ExampleTableLayout | undefined {
	if (!isJson(examples) || !Array.isArray(examples.inputs) || !Array.isArray(examples.expects) || !Array.isArray(examples.rows)) return undefined
	const named = new Map(names.map(name => [name.id, name]))
	type Keyed = Readonly<{ column: ExampleColumn; keys: readonly string[] }>
	const columnOf = (raw: unknown, index: number, prefix: string): Keyed => {
		const column = isJson(raw) ? raw : {}
		const id = text(column.id) ?? `${prefix}${index}`
		const name = named.get(id)
		const source = text(column.source)
		const label = name?.display ?? source ?? ''
		return { column: { id, label, kind: name?.kind ?? '', ...(name ? { target: name.target } : {}) }, keys: [id, ...(name ? [name.key] : source === undefined ? [] : [source])] }
	}
	const inputs = examples.inputs.map((raw, index) => columnOf(raw, index, 'in'))
	const expects = examples.expects.map((raw, index) => columnOf(raw, index, 'out'))
	const cellOf = (cells: unknown, column: Keyed): unknown | undefined => {
		if (!isJson(cells)) return undefined
		for (const key of column.keys) if (Object.hasOwn(cells, key)) return cells[key]
		const wanted = new Set(column.keys.map(lower))
		const found = Object.keys(cells).find(key => wanted.has(lower(key)))
		return found === undefined ? undefined : cells[found]
	}
	const byRow = new Map((results ?? []).map(result => [result.row, result]))
	const rows = examples.rows.filter(isJson).map((row, position): ExampleRowLayout => {
		const id = text(row.id) ?? String(position)
		const result = byRow.get(id)
		const title = text(row.title)
		return {
			id,
			...(title === undefined ? {} : { title }),
			source: text(row.source) ?? '',
			inputs: inputs.map(column => cellOf(row.values, column)),
			expects: expects.map((column) => {
				const computed = result?.expects.find(item => item.column === column.column.id)
				return { expected: cellOf(row.expect, column), ...(computed ? { status: computed.status, ...(computed.actual === undefined ? {} : { actual: computed.actual }), ...(computed.code === undefined ? {} : { code: computed.code }) } : {}) }
			}),
			evaluated: result !== undefined,
			reached: result?.position.reached ?? [],
			states: Object.entries(result?.position.states ?? {}).map(([key, state]) => ({ key, state })),
			guards: result?.guards ?? [],
			tables: result?.tables ?? [],
		}
	})
	return { inputs: inputs.map(item => item.column), expects: expects.map(item => item.column), rows }
}

// ---- 名詞的型別 ----

/** `optional`：可以不給（D498 (1)）。`onlyIf`：同一筆的 `field`（沒有 `title` 時是 `key`）是這幾個值時才有，而且必填（D509）。`loosen`：沿用的名詞裡在這裡放寬的欄位（11 §2）。 */
export type NounField = Readonly<{ id: string; key: string; title?: string; type: string; optional?: true; loosen?: readonly string[]; onlyIf?: Readonly<{ field: string; values: readonly string[] }> }>
export type NounEnumValue = Readonly<{ id: string; value: string; title?: string }>
export type NounTypeLayout = Readonly<{
	/** 型別的種類（`money`、`enum`、`list` 這些，資料裡的寫法）。 */
	kind: string
	/** 其他的設定（`min`、`max`、`scale` 這些），照資料裡的順序；值寫成一行字。 */
	settings: readonly Readonly<{ name: string; value: string }>[]
	fields: readonly NounField[]
	values: readonly NounEnumValue[]
	/** 可以不給（D498 (1)）。 */
	optional?: true
	/** 整個型別由另一個名詞（`noun` 是 ID）放寬而來，和放寬的欄位（11 §2）；這時沒有自己的欄位。 */
	loosened?: Readonly<{ noun: string; fields: readonly string[] }>
}>

/** key 檢視的 `loosen`：找不到的欄位是 ID 的陣列。 */
const loosenOf = (value: unknown): readonly string[] => Array.isArray(value) ? value.map(item => Array.isArray(item) ? item.join('.') : transportValueText(item)) : []

/**
 * 一個欄位的型別寫成一行字：種類，加上幣別或單位，加上範圍（`[0, 100]`、`≥ 1`）。ref（D467）加上指到的 list 名詞：`listKey` 是它的 key，
 * 沒有時寫 key 檢視裡的 ID。沿用另一個名詞的型別（`{ noun }`，D498 (3)）時寫那個名詞的名稱：key 檢視裡是 ID，名稱由 `nounName` 查，查不到時寫 ID。
 */
export function scalarTypeText(type: unknown, listKey?: string, nounName?: (id: string) => string | undefined): string {
	if (!isJson(type)) return ''
	const borrowed = type.type === undefined ? text(type.noun) : undefined
	if (borrowed) return `= ${nounName?.(borrowed) ?? borrowed}`
	const parts = [text(type.type) ?? '']
	const list = type.type === 'ref' ? listKey ?? text(type.list) : undefined
	if (list) parts.push(`→ ${list}`)
	// 集合直接寫的元素型別（補格式組 2d）；ref 的 `listKey` 是它指到的清單。
	if (type.type === 'set' && isJson(type.of)) parts.push(`of ${setElementText(type.of, listKey)}`)
	if (type.type === 'set' && type.maxItems !== undefined) parts.push(`maxItems ${transportValueText(type.maxItems)}`)
	const currency = text(type.currency)
	if (currency) parts.push(currency)
	if (isJson(type.unit)) parts.push(Object.entries(type.unit).map(([unit, power]) => power === 1 ? unit : `${unit}^${String(power)}`).join('·'))
	// 裡面的清單（D508）的筆數上限和順序有沒有意義；純量沒有這個設定。
	if (type.type === 'list' && type.maxItems !== undefined) parts.push(`maxItems ${transportValueText(type.maxItems)}`)
	if (type.type === 'list' && type.ordered === true) parts.push('ordered')
	const min = text(type.min)
	const max = text(type.max)
	if (min !== undefined && max !== undefined) parts.push(`[${min}, ${max}]`)
	else if (min !== undefined) parts.push(`≥ ${min}`)
	else if (max !== undefined) parts.push(`≤ ${max}`)
	return parts.filter(Boolean).join(' ')
}

/** 集合的元素型別寫成一行字：和欄位的型別相同，文字另外寫出長度和樣式。 */
function setElementText(of: Readonly<Record<string, unknown>>, listKey?: string): string {
	return [scalarTypeText(of, listKey), ...(of.maxLength === undefined ? [] : [`maxLength ${transportValueText(of.maxLength)}`]), ...(text(of.pattern) === undefined ? [] : [`/${text(of.pattern)}/`])].join(' ')
}

/**
 * 名詞的型別（key 檢視的 `data.type`）排成畫面要的樣子：種類、設定、清單和 `record` 的欄位、enum 的值。`record` 和裡面的清單的欄位接在它後面，`key` 寫完整的路徑（`body.code`，和提醒的寫法相同；D498 (3)、D508）。沒有型別或格式不對時回傳 undefined。`jsonSchema` 是
 * 由名詞產生的 JSON Schema（讀取的 `noun.jsonSchema`）：ref 欄位從它的 `x-bedrock-ref` 拿到指到的 list 名詞的 key（D467），沒有時寫 ID。`nounName` 見 {@link scalarTypeText}。
 */
export function nounTypeLayout(type: unknown, jsonSchema?: unknown, nounName?: (id: string) => string | undefined): NounTypeLayout | undefined {
	if (isJson(type) && typeof type.noun === 'string') return { kind: '', settings: [], fields: [], values: [], loosened: { noun: type.noun, fields: loosenOf(type.loosen) } }
	if (!isJson(type) || typeof type.type !== 'string') return undefined
	const settings = Object.entries(type).filter(([name]) => !['type', 'fields', 'values', 'unit', 'optional'].includes(name)).map(([name, value]) => ({ name, value: name === 'of' && isJson(value) ? setElementText(value, refListKey(jsonSchema, [])) : transportValueText(value) }))
	if (isJson(type.unit)) settings.push({ name: 'unit', value: Object.entries(type.unit).map(([unit, power]) => power === 1 ? unit : `${unit}^${String(power)}`).join('·') })
	const fieldsOf = (record: Readonly<Record<string, unknown>>, above: readonly string[], place: string): readonly NounField[] => (Array.isArray(record.fields) ? record.fields : []).filter(isJson).flatMap((field, index): readonly NounField[] => {
		const title = text(field.title)
		const path = [...above, text(field.key) ?? '']
		const id = text(field.id) ?? `${place}${String(index)}`
		// 沿用的名詞可以不給時欄位也可以不給：型別裡看不出來，看由名詞產生的 JSON Schema 有沒有要求它。
		const condition = isJson(field.type) ? onlyIfOf(field.type.onlyIf, record.fields as readonly unknown[]) : undefined
		const borrowed = !condition && isJson(field.type) && field.type.type === undefined && schemaRequires(jsonSchema, path) === false
		const shown = { id, key: path.join('.'), ...(title === undefined ? {} : { title }), type: scalarTypeText(field.type, refListKey(jsonSchema, path), nounName), ...(borrowed || (isJson(field.type) && field.type.optional === true) ? { optional: true as const } : {}), ...(isJson(field.type) && field.type.loosen !== undefined ? { loosen: loosenOf(field.type.loosen) } : {}), ...(condition ? { onlyIf: condition } : {}) }
		return [shown, ...(isJson(field.type) && (field.type.type === 'record' || field.type.type === 'list') ? fieldsOf(field.type, path, `${id}.`) : [])]
	})
	const fields = fieldsOf(type, [], '')
	// 識別欄位（D467）存欄位 ID：畫面寫那個欄位的 key。
	const identity = settings.find(setting => setting.name === 'identity')
	const identityField = identity ? fields.find(field => field.id === identity.value) : undefined
	if (identity && identityField?.key) settings.splice(settings.indexOf(identity), 1, { name: 'identity', value: identityField.key })
	const values = (Array.isArray(type.values) ? type.values : []).map((item, index): NounEnumValue => {
		if (!isJson(item)) return { id: String(index), value: transportValueText(item) }
		const title = text(item.title)
		return { id: text(item.id) ?? String(index), value: text(item.value) ?? '', ...(title === undefined ? {} : { title }) }
	})
	return { kind: type.type, settings, fields, values, ...(type.optional === true ? { optional: true as const } : {}) }
}

/** 欄位的 `onlyIf`（key 檢視：`{ <欄位的 key>: [<值>] }`，D509）：看的欄位寫 `title`，沒有時寫 `key`。 */
function onlyIfOf(value: unknown, fields: readonly unknown[]): NounField['onlyIf'] {
	const [key, values] = isJson(value) ? Object.entries(value)[0] ?? [] : []
	if (key === undefined || !Array.isArray(values)) return undefined
	const governor = fields.filter(isJson).find(field => field.key === key || field.id === key)
	return { field: text(governor?.title) ?? text(governor?.key) ?? key, values: values.map(value => transportValueText(value)) }
}

/** 由名詞產生的 JSON Schema 裡 `path` 這個欄位的 schema：list（裡面的也是）從每一筆開始走，可以不給的 `record` 名詞從值的那一支開始。 */
function schemaAt(jsonSchema: unknown, path: readonly string[]): unknown {
	const item = (schema: unknown): unknown => isJson(schema) ? schema.items ?? schema : undefined
	let at: unknown = isJson(jsonSchema) && Array.isArray(jsonSchema.anyOf) ? jsonSchema.anyOf[0] : jsonSchema
	for (const key of path) {
		const holder = item(at)
		at = isJson(holder) && isJson(holder.properties) ? holder.properties[key] : undefined
	}
	return at
}

/** 這個欄位一定要有值嗎；沒有 schema 或找不到欄位時是 `undefined`。 */
function schemaRequires(jsonSchema: unknown, path: readonly string[]): boolean | undefined {
	const above = schemaAt(jsonSchema, path.slice(0, -1))
	const record = isJson(above) ? above.items ?? above : undefined
	const key = path.at(-1)!
	return isJson(record) && isJson(record.properties) && record.properties[key] !== undefined ? Array.isArray(record.required) && record.required.includes(key) : undefined
}

/** 由名詞產生的 JSON Schema 裡，list 每一筆裡 `path` 這個欄位是 ref 時指到的 list 名詞的 key（`x-bedrock-ref`）。 */
function refListKey(jsonSchema: unknown, path: readonly string[]): string | undefined {
	const property = schemaAt(jsonSchema, path)
	// 裝識別值的集合（補格式組 2d）寫在每一個值的 schema 上。
	const items = isJson(property) && isJson(property.items) ? property.items : undefined
	return isJson(property) ? text(property['x-bedrock-ref']) ?? text(items?.['x-bedrock-ref']) : undefined
}

/** 名詞型別裡每個元素的名稱（欄位的 ID → key，enum 值的 ID → 值），給「被誰引用」裡提到的元素用。 */
export function nounElementNames(layout: NounTypeLayout | undefined): ReadonlyMap<string, string> {
	const names = new Map<string, string>()
	for (const field of layout?.fields ?? []) names.set(field.id, field.key)
	for (const value of layout?.values ?? []) names.set(value.id, value.value)
	return names
}

// ---- Lifecycle 的圖 ----

/** 伺服器給的一個 member 的狀態圖（`lifecycleViews.diagrams.members[]`）。 */
export type MemberDiagramLike = Readonly<{ initial: string; states: readonly Readonly<{ name: string; key: string; final: boolean; title?: string }>[]; transitions: readonly Readonly<{ source: string; event: string; target: string; titles?: readonly string[] }>[] }>
/** 伺服器給的折疊圖（`lifecycleViews.folded`，`status: 'complete'` 時）。 */
export type FoldedDiagramLike = Readonly<{ initial: string; states: readonly string[]; edges: readonly Readonly<{ source: string; target: string; events: readonly string[] }>[] }>

export type DiagramInput = Readonly<{ states: readonly DiagramState[]; transitions: readonly DiagramTransition[]; initial: string }>

/** 一個 member 的狀態圖換成排版的輸入：狀態用 member 裡的名稱（轉換寫的就是它），一個宣告的轉換一條。完整的路徑（`key`）在表格裡。 */
export function memberDiagramInput(member: MemberDiagramLike, options: Readonly<{ eventTitles?: boolean }> = {}): DiagramInput {
	return {
		initial: member.initial,
		// 方塊上寫狀態的 title，沒有時寫名稱（D437）。
		states: member.states.map(state => ({ id: state.name, label: state.title ?? state.name, final: state.final })),
		// 閱讀模式的轉換寫送來它的公開事件的名稱（和路徑那一串一樣，D435 (5)），作者模式寫 member 內部的事件名稱。
		transitions: member.transitions.flatMap(transition => options.eventTitles && transition.titles?.length
			? transition.titles.map(label => ({ source: transition.source, target: transition.target, label }))
			: [{ source: transition.source, target: transition.target, label: transition.event }]),
	}
}

/** 折疊圖換成排版的輸入：一條邊上的每個公開事件一條轉換（排版時同一對狀態收成一條線）。 */
export function foldedDiagramInput(folded: FoldedDiagramLike): DiagramInput {
	return {
		initial: folded.initial,
		states: folded.states.map(state => ({ id: state, label: state })),
		transitions: folded.edges.flatMap(edge => edge.events.map(event => ({ source: edge.source, target: edge.target, label: event }))),
	}
}

/** 狀態圖上一條轉換的身分（`source` 到 `target`）：路徑上色用。 */
export const diagramEdgeKey = (source: string, target: string): string => `${source}\u0000${target}`

/** 路徑在一張狀態圖上要上色的狀態，和每條轉換是第幾步（事件編號，從 1 起）。 */
export type DiagramHighlight = Readonly<{ states: ReadonlySet<string>; edges: ReadonlyMap<string, readonly number[]> }>

type PathStepLike = Readonly<{ states: readonly Readonly<{ key: string; member?: string }>[] }>

/**
 * 一個 Scenario 的路徑在一個 member 的狀態圖上（11 §6〔共識：D435 (5)〕）：走過的狀態，和每一步從哪個狀態到哪個狀態。`steps[0]` 是初始狀態。
 * 狀態以名稱對到圖上的方塊（根是 FSM 時 `member` 是 `undefined`）。`moved`：只有這個 member 的狀態變了才算一步（組合的 Lifecycle 每個 member
 * 一張圖；別的 member 動了，這張圖不畫）；根是 FSM 時每個事件都算（自我轉換也是一步）。這個 member 不在路徑上時是 `undefined`。
 */
export function pathHighlight(steps: readonly PathStepLike[], member: string | undefined, moved: boolean): DiagramHighlight | undefined {
	const states = new Set<string>()
	const edges = new Map<string, number[]>()
	let previous: string | undefined
	for (const [index, step] of steps.entries()) {
		const state = step.states.find(item => item.member === member)?.key
		if (state === undefined) continue
		states.add(state)
		if (index > 0 && previous !== undefined && (!moved || previous !== state)) {
			const key = diagramEdgeKey(previous, state)
			edges.set(key, [...edges.get(key) ?? [], index])
		}
		previous = state
	}
	return states.size === 0 ? undefined : { states, edges }
}
