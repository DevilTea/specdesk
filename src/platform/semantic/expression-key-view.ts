import { formatExpressionUnit, normalizeExpressionUnit, type ExpressionUnit } from 'bedrock/expression'

import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, jsonValueNestingExceeds, type Diagnostic, type JsonObject, type JsonValue } from '../../domain/validation'
import { CLAIM_CONDITIONS, CLAIM_INVALID, claimConditions, happensWith, isHappens, ruleClaims } from './claim-format'
import { formulaValueType, listSourceText } from './expression-compile'
import { EFFECT_INVALID, expressionTooDeep, isListEdit, isListMap, MAX_EXPRESSION_JSON_DEPTH, PROPERTY_INVALID, ruleDefinitions, ruleProperties, walkNode, walkPredicate, type DefinitionKind, type ExpressionReference, type StoredFormula } from './expression-format'
import { droppedTypeNote, type ExpressionWorld, worldOutputs } from './expression-world'
import { nameMatch } from './names'
import { outputKeyName, resolveOutputName } from './defined-by-key-view'
import { NOUN_TYPE_INVALID, readableType, setElementType, asciiLower, enterItem, fieldValueType, isFieldForm, isFormulaListForm, isInnerListForm, isItemListForm, isPositionForm, itemRead, itemStart, listSourceOf, nounTypeElements, nounTypeFromKeyView, nounTypeKeyView, reached, readsList, resolveOnlyIfValues, validateNounType, valuePath, type ListLookup, type ReachedItem, type StoredField, type StoredListSource, type StoredListType, type StoredNounType, type StoredRecordType, type StoredValueType, type ValuePathStart } from './noun-type'

/**
 * Rule 的 `expression` 的 MCP key 檢視（W-03d；11 §2「MCP 的 key 檢視以名稱為 key、引用寫名稱，`id` 放在元素裡」〔推得：D323、D324〕，D342）。
 *
 * ```text
 * expression: {
 *   formulas?:   { <key>: { id?, title?, type: <型別的 key 檢視> | { noun: <名稱> }, expression: <運算式> } },
 *   predicates?: { <key>: { id?, title?, predicate: <Predicate> } },
 *   properties?: { <key>: { id?, title?, assume?: <Predicate>, followUp?: { <名詞的名稱>: <運算式> | { op: "map", as?, set: { <欄位的 key>: <運算式> } }
 *                       | { edit: { remove?: { as?, where }, change?: { as?, where?, set: { <欄位的 key>: <運算式> } }, add?: [{ record: { <欄位的 key>: <運算式> } }] } } }, holds: <Predicate> } }
 * }
 * ```
 *
 * - **性質**（W-03g2，D361）：以 `key` 為 key；`assume`、`followUp`、`holds` 裡的引用和 enum 字面值照下面公式、Predicate 的寫法，`holds` 裡的
 *   引用可以加 `run: "followUp"`。`followUp` 的 key 寫名詞的名稱，`map`、`edit` 的 `set` 和 `add` 的 `record` 的 key 寫那個 list 名詞的欄位的 `key`（都可以直接寫 ID）；
 *   `set` 裡的 `{ field }` 讀的是同一個 list 名詞的欄位。性質不在名稱空間裡，`key` 只在這條 Rule 的性質之間唯一；`id` 沒寫時沿用這條 Rule
 *   裡同 `key` 的既有性質的 ID（ASCII 小寫比對），找不到時工具配發；性質的 ID 只和同一條 Rule 的元素對照（持有者範圍）。
 *
 * - **主張**（`claims`，17 §2、§9.1；還沒有開放，{@link convertExpressions} 的 `claims`）：以 `key` 為 key，`id` 的規則和性質相同。`for` 寫名詞的名稱，條件照 Predicate 的寫法；
 *   `{ happens }` 的 `operationId` 寫操作的 `key`、`with` 的 key 寫名詞的名稱、`outcome` 寫結果的 `key`（由 `batch.ts` 換），都可以寫 ID；讀取時 `outcome` 寫 ID，和效果的一樣。
 * - **錨點的 `assume`**（W-03g2，D368：寫法和性質的 `assume` 相同）：存在 Rule 的 `anchors` 裡，不在 `expression` 裡。寫入照下面引用和 enum 字面值的
 *   寫法（{@link convertAnchorAssume}，名稱看整批套用之後的 Workspace，先找這條 Rule 自己的定義），讀取照下面讀取的 key 檢視（{@link anchorAssumeKeyView}）。
 *
 * - **引用寫名稱**：`{ noun }`、`{ formula }`、`{ predicate }`、`sum` 的 `list`、公式型別的 `{ noun }` 寫定義的 `key`（比對不分大小寫，只看
 *   沒有刪除的定義，D341），`{ field }` 寫欄位的 `key`（在那個 `sum` 的 list 名詞裡找，不分大小寫，D374），enum 字面值的 `value` 寫傳輸值。
 *   也可以直接寫 ID。名稱解析看整批套用之後的狀態（同一批建立或改名的名詞、公式也算，不論操作的先後），和 `{{ref:<key>}}` 相同（21 §2
 *   〔推得：D250、D324、D341、D342〕）；先找同一條 Rule 這次寫的定義。找不到、同名的超過一個、或種類不對時整批拒絕，不替呼叫端挑一個。
 * - **逐筆的運算和沿 ref 讀**（D467）：`count`（寫 `list` 的那一種）、`unionOver`、`intersectOver`、`forall`、`exists` 的 `list` 和 `sum` 一樣寫名詞的名稱；
 *   也可以是外面那一筆裡面的清單 `{ field, of?, follow? }`。`as`、`of` 是代號（D487 (2)），照寫的存和讀回；欄位的 `key` 在 `of` 指的那一筆裡找，代號不存在時拒絕。
 *   `{ field, follow }` 的 `follow` 每一步寫前一步的 ref 指到的 list 名詞、或前一步的 `record` 裡的欄位 `key`（也可以寫 ID）。
 * - **`record`**（D498 (3)）：`{ noun, follow }`、`{ formula, follow }` 的 `follow` 每一步寫欄位的 `key` 或 ID。`{ record: { <key>: <運算式> } }` 自己不寫是哪一個 `record`，由它放進去的地方
 *   決定：公式宣告的型別、`effect` 和 `followUp` 改的名詞或欄位、比較的另一邊、`if` 的另一支、`coalesce` 的其他運算元，或外層 `record` 的那個欄位。看不出來時只能寫欄位的 ID。
 *   存放時 key 是欄位 ID；公式直接寫的 `record` 型別的欄位 `{ noun }`、集合的 `of` 也可以寫名詞的名稱。
 * - **決策表的輸出**（D468）：`{ output: "<表的 key>.<輸出的 key>" }`，也可以直接寫輸出的 ID。名稱照整批套用之後的狀態解析（D486 (2)：同一批新建、改名的表和輸出
 *   照寫完之後的名稱對到，`batch.ts` 換兩輪）；讀取時名稱解析得回同一個輸出才寫名稱，否則寫 ID。enum 字面值也在輸出的型別裡找。
 * - **enum 字面值的傳輸值**（{@link typedParts}）：先看比較的另一邊（`eq`、`neq` 的另一個運算元、`in` 的左邊或選項、`if` 的另一支或公式
 *   宣告的型別）是哪一個 enum，只在那個 enum 裡找；看不出另一邊的 enum 時，才在「這個定義用到的 enum」裡找，剛好一個符合時用它。找不到或
 *   有歧義時拒絕，請直接寫 enum 值的 ID。型別本身由 bedrock 檢查（enum 的值要有交集）。這是 MCP 寫法的實作細節（24 §1）。
 * - **元素的 ID**（D342、D352 的規則，11 §2〔推得：D57、D255、D341、D352、D356〕）：有 `id` 就是那個元素；沒有 `id` 時沿用這條 Rule 裡同種、
 *   同 `key` 的既有元素的 ID，`key` 用 ASCII 小寫比對（只改大小寫不算改名稱）；找不到時工具配發。明寫的 `id` 在這條 Rule 裡找不到時，只要
 *   是格式正確的小寫 UUIDv7、Workspace 裡沒有別的資源或元素使用（公式和 Predicate 的唯一範圍是整個 Workspace），就當成這個元素的 ID；
 *   別的資源或元素正在使用時拒絕。
 * - **單位**：型別和字面值的 `unit` 接受物件或字串（D367），存成正規的物件。
 * - **讀取的 key 檢視**（{@link ruleExpressionKeyView}，11 §2〔推得：D324、D341〕）：引用只在名稱原樣寫回會解析回同一個 ID 時寫名稱；目標已
 *   刪除、不存在、同名的有好幾個、種類對不上、或被這條 Rule 自己的同名定義遮住時直接寫 ID，enum 字面值同理。所以讀到的內容原樣寫回，
 *   存檔逐字相同，引用不會默默換成另一個同名的定義（D324：引用存 ID，名稱不是契約）。
 */

/**
 * 這一批要換的一條 Rule 的 `expression`（key 檢視）。`existing` 是沿用 ID 的來源（同種、同 `key` 的元素）；`owned` 是寫入前的內容，判斷明寫的 `id` 是不是
 * 這條 Rule 自己的（沒給時同 `existing`）。批次換第二輪時兩者不同：沿用第一輪配發的 ID，明寫的 ID 照寫入前的內容檢查（`batch.ts`）。
 */
export type PendingExpression = Readonly<{ rule: string; input: unknown; existing: unknown; owned?: unknown; path: string }>

/** 換好的結果：存放的形式，以及把存放格式的位置換回 key 檢視的位置的函式。 */
export type ExpressionConversion = Readonly<{ rule: string; expression?: JsonObject; issues: readonly Diagnostic[]; keyPath: (pointer: string) => string }>

/** 明寫的 `id` 被誰用了（整個 Workspace 的資源和元素）；沒有人用時是 undefined。 */
export type TakenIds = (id: string) => string | undefined

type Assigned = { kind: DefinitionKind; id: string; key: string; rule: string; at: string; value: Record<string, unknown> }

/** 這一批的一個性質：配發的 ID、寫的 `key`、位置和內容。 */
type AssignedProperty = { id: string; key: string; at: string; value: Record<string, unknown> }

/** 公式的型別是不是 `{ noun, optional? }`（D498 (1)）；有別的欄位時照原樣交給格式檢查拒絕。 */
function nounFormulaType(type: unknown): type is Readonly<{ noun: unknown; optional?: true }> {
	return isRecord(type) && Object.hasOwn(type, 'noun') && Object.keys(type).every(key => key === 'noun' || key === 'optional')
}

/** 一個引用（`{ noun }` 這類只有一個 key 的物件，性質的 `holds` 裡可以多一個 `run`）是不是只有引用本身的欄位。 */
function referenceOnly(value: Record<string, unknown>): boolean {
	return Object.keys(value).length === (Object.hasOwn(value, 'run') ? 2 : 1)
}

/** 引用上的 `run`（照原樣留著，能不能寫由 bedrock 的形狀檢查決定）。 */
function runOf(value: Record<string, unknown>): Record<string, unknown> {
	return Object.hasOwn(value, 'run') ? { run: value.run } : {}
}

type EnumValue = Readonly<{ id: string; value: string }>

/** 一步寫的欄位：先看 ID，再看 `key`（ASCII 小寫比對，D374）；讀取和寫入用同一個，讀到的 `key` 寫回時解析回同一個欄位。 */
function writtenField(fields: readonly StoredField[], step: unknown): StoredField | undefined {
	if (typeof step !== 'string') return undefined
	return isUuidV7(step) ? fields.find(field => field.id === step) : fields.find(field => asciiLower(field.key) === asciiLower(step))
}

/** 欄位顯示的寫法：寫回會解析回同一個欄位時是 `key`，否則是 ID。 */
function shownField(fields: readonly StoredField[], id: string): string {
	const field = fields.find(item => item.id === id)
	return field && writtenField(fields, field.key)?.id === id ? field.key : id
}

/** 一個讀欄位的運算式（`{ field, follow? }`、`{ noun, follow }`、`{ formula, follow }`）從哪裡開始走、走哪幾步；不是讀欄位時是 undefined。 */
function fieldRead(value: Readonly<Record<string, unknown>>, items: ReachedItem | undefined, lookup: TypeLookup): Readonly<{ start: ValuePathStart; steps: readonly unknown[] }> | undefined {
	const follow = Array.isArray(value.follow) ? value.follow as readonly unknown[] : undefined
	if (typeof value.field === 'string') {
		const list = itemRead(value, items)?.list
		return { start: list === undefined ? { type: undefined } : itemStart(list, lookup), steps: [value.field, ...(follow ?? [])] }
	}
	if (!follow) return undefined
	if (typeof value.noun === 'string') return { start: { type: lookup.noun(value.noun) }, steps: follow }
	return typeof value.formula === 'string' ? { start: { type: lookup.formula(value.formula) }, steps: follow } : undefined
}

/** 型別的查詢：名詞的型別、公式宣告的型別（`{ noun }` 已經換成名詞的型別）、集合的值域（`of` 指到的 enum 名詞的值，D466）。 */
type TypeLookup = Readonly<{ noun(id: string): StoredNounType | undefined; formula(id: string): StoredNounType | undefined; output(id: string): StoredValueType | undefined; universe(id: string): readonly EnumValue[] | undefined }>

/** ref 指到的 list 名詞（D467），由名詞的型別查。 */
function listsOf(lookup: TypeLookup): ListLookup {
	return (id) => {
		const type = lookup.noun(id)
		return type?.type === 'list' ? { type: type as StoredListType } : undefined
	}
}

const SECTIONS = [['formulas', 'formula'], ['predicates', 'predicate']] as const

/** enum 型別的值；集合（D466）是它的值域（`of` 指到的 enum 名詞的值）。 */
function enumValues(type: StoredNounType | undefined, lookup?: TypeLookup): readonly EnumValue[] | undefined {
	// 文字、整數的集合沒有 enum 值；ref 的集合看對方的識別欄位（補格式組 2d）。
	if (type?.type === 'set') return lookup && enumValues(setElementType(type, lookup.universe, listsOf(lookup)))
	return type?.type === 'enum' ? type.values.map(item => ({ id: item.id, value: item.value })) : undefined
}

/** 一個位置要放什麼：哪些 enum 值，或哪一個 `record`（D498 (3)）。 */
type Expected = readonly EnumValue[] | StoredRecordType
const isRecordType = (expected: Expected | undefined): expected is StoredRecordType => expected !== undefined && !Array.isArray(expected)

function expectedOf(type: StoredNounType | undefined, lookup: TypeLookup): Expected | undefined {
	return type?.type === 'record' ? type : enumValues(type, lookup)
}

/** 幾個看得出來的合起來：enum 取聯集（D375），`record` 取第一個（型別要相同，由 bedrock 檢查）。 */
function merged(parts: readonly (Expected | undefined)[]): Expected | undefined {
	const known = parts.filter(part => part !== undefined)
	const record = known.find(isRecordType)
	return record ?? (known.length === 0 ? undefined : (known as readonly (readonly EnumValue[])[]).flat())
}

/** 一個 `{ record }`（D498 (3)）和它要放進去的 `record`（看不出來時沒有）；`rename` 換掉欄位的名稱，`path` 是 `record` 的位置（寫的名稱）。 */
type RecordLiteral = Readonly<{ path: string; keys: readonly string[]; rename: (names: ReadonlyMap<string, string>) => void; fields?: readonly StoredField[] }>

/**
 * 一個 enum 值的字面值和它比較的另一邊的 enum（看不出來時沒有 `expected`）：enum 字面值的 `value`，或集合字面值（D466）`values` 的一項。`value` 是
 * 寫的值，`assign` 換掉它。
 */
type EnumLiteral = Readonly<{ path: string; value: unknown; assign: (value: string) => void; expected?: readonly EnumValue[] }>

/**
 * 一個定義（存 ID 的形式；enum 字面值可以還是傳輸值）裡每個 enum 字面值和它比較的另一邊的 enum：`eq`、`neq` 的另一個運算元、`in` 的左邊或
 * 選項、`if` 的另一支、`coalesce` 的其他運算元（D498 (1)）或公式宣告的型別。讀取和寫入用同一個函式，讀到的內容寫回時解析回同一個 ID。
 *
 * 集合（D466）：集合字面值的每一項比照 enum 字面值，另一邊是集合的值域：`union`、`intersect`、`difference`、`subset` 的另一個運算元、`contains`
 * 的元素（反過來，`contains` 的元素是 enum 字面值時，另一邊是集合的值域）、`if` 的另一支或公式宣告的集合型別。
 *
 * `{ record }`（D498 (3)）要放進哪一個 `record` 照同一個走法看，它的每個欄位要放的是那個欄位的型別。`items` 是整個運算式逐筆讀的那一筆（`map` 的 `set`，D361、D463）。
 */
function typedParts(root: unknown, kind: DefinitionKind, base: string, declared: StoredNounType | undefined, lookup: TypeLookup, items?: ReachedItem): Readonly<{ literals: readonly EnumLiteral[]; records: readonly RecordLiteral[] }> {
	const found: EnumLiteral[] = []
	const records: RecordLiteral[] = []
	const staticType = (value: unknown, items: ReachedItem | undefined): Expected | undefined => {
		if (!isRecord(value)) return undefined
		// 讀欄位（D467、D498 (3)）：最後一步的欄位；ref 欄位本身的值是對方識別欄位的值。
		const read = fieldRead(value, items, lookup)
		if (read) return expectedOf(fieldValueType(valuePath(read.start, read.steps, lookup.noun, writtenField).at(-1)?.field?.type, listsOf(lookup)), lookup)
		if (typeof value.noun === 'string') {
			const type = lookup.noun(value.noun)
			return type?.type === 'list' ? undefined : expectedOf(type, lookup)
		}
		if (typeof value.formula === 'string') return expectedOf(lookup.formula(value.formula), lookup)
		// 決策表的輸出（D468）：輸出的型別。
		if (typeof value.output === 'string') return expectedOf(lookup.output(value.output), lookup)
		// 集合的運算（D466）：看得出的那幾個運算元的值域合起來。
		if (SET_OPS.has(String(value.op)) && Array.isArray(value.args)) return merged(value.args.map(item => staticType(item, items)))
		// `if` 的兩支取聯集（D375）：看得出的那幾支的值合起來。
		if (value.op === 'if') return merged([staticType(value.then, items), staticType(value.else, items)])
		// `coalesce`（D498 (1)）：每一個都是同一種值，和 `if` 的兩支一樣。
		if (value.op === 'coalesce' && Array.isArray(value.args)) return othersType(value.args, -1, items)
		// 取第一筆（D498 (2)）：沒有寫 `of` 時是整筆，欄位和清單的相同。
		if (value.op === 'collect') {
			const item = enterItem(value, items)
			if (Object.hasOwn(value, 'of')) return staticType(value.of, item)
			const fields = item.list === undefined ? undefined : valuePath(itemStart(item.list, lookup), [''], lookup.noun)[0]?.fields
			return fields && { type: 'record', fields }
		}
		return undefined
	}
	/** 除了第 `skip` 個以外，看得出的那幾個合起來。 */
	const othersType = (args: readonly unknown[], skip: number, items: ReachedItem | undefined): Expected | undefined => merged(args.map((item, index) => index === skip ? undefined : staticType(item, items)))
	const node = (value: unknown, at: string, items: ReachedItem | undefined, wanted: Expected | undefined): void => {
		if (!isRecord(value)) return
		if (isRecord(value.record)) {
			const record = value.record
			const fields = isRecordType(wanted) ? wanted.fields : undefined
			records.push({ path: `${at}/record`, keys: Object.keys(record), rename: (names) => { value.record = Object.fromEntries(Object.entries(record).map(([key, item]) => [names.get(key) ?? key, item])) }, ...(fields ? { fields } : {}) })
			for (const [key, item] of Object.entries(record)) node(item, jsonPointer(`${at}/record`, key), items, expectedOf(fieldValueType(fields && writtenField(fields, key)?.type, listsOf(lookup)), lookup))
			return
		}
		if (isRecord(value.literal)) {
			const literal = value.literal
			const expected = isRecordType(wanted) ? undefined : wanted
			if (literal.type === 'enum') found.push({ path: `${at}/literal/value`, value: literal.value, assign: (id) => { literal.value = id }, ...(expected ? { expected } : {}) })
			// 寫了 `of` 的是文字或整數的集合，值照原樣（補格式組 2d）。
			if (literal.type === 'set' && !Object.hasOwn(literal, 'of') && Array.isArray(literal.values)) {
				const values = literal.values
				values.forEach((item, index) => found.push({ path: `${at}/literal/values/${index}`, value: item, assign: (id) => { values[index] = id }, ...(expected ? { expected } : {}) }))
			}
			return
		}
		if (value.op === 'if') {
			predicate(value.condition, `${at}/condition`, items)
			node(value.then, `${at}/then`, items, wanted ?? staticType(value.else, items))
			node(value.else, `${at}/else`, items, wanted ?? staticType(value.then, items))
			return
		}
		if (readsList(value)) {
			const inner = enterItem(value, items)
			// `collect` 的結果就是 `of`（D498 (2)）；清單公式的每一筆是 `of`，`wanted` 是它的型別的欄位組成的 `record`。其他的 `of` 是拿來合起來的值。
			node(value.of, `${at}/of`, inner, value.op === 'collect' ? wanted : undefined)
			predicate(value.where, `${at}/where`, inner)
			node(value.limit, `${at}/limit`, items, undefined)
			if (Array.isArray(value.orderBy)) value.orderBy.forEach((key: unknown, index) => node(isRecord(key) ? key.by : undefined, `${at}/orderBy/${index}/by`, inner, undefined))
			return
		}
		if (SET_OPS.has(String(value.op)) && Array.isArray(value.args)) {
			const [left, right] = value.args as unknown[]
			node(left, `${at}/args/0`, items, wanted ?? staticType(right, items))
			node(right, `${at}/args/1`, items, staticType(left, items) ?? wanted)
			return
		}
		// 接起來的每一份都是同一種清單（補格式組 2c-3），`wanted` 是它的一筆。
		if (value.op === 'concat' && Array.isArray(value.args)) {
			value.args.forEach((item, index) => node(item, `${at}/args/${index}`, items, wanted))
			return
		}
		if (value.op === 'coalesce' && Array.isArray(value.args)) {
			const args = value.args as unknown[]
			args.forEach((item, index) => node(item, `${at}/args/${index}`, items, wanted ?? othersType(args, index, items)))
			return
		}
		if (Object.hasOwn(value, 'arg')) node(value.arg, `${at}/arg`, items, undefined)
		if (Array.isArray(value.args)) value.args.forEach((item, index) => node(item, `${at}/args/${index}`, items, undefined))
	}
	const predicate = (value: unknown, at: string, items: ReachedItem | undefined): void => {
		// 主張的 `{ happens }`（17 §2）：`with` 的每一項和那個參數比較。
		if (isHappens(value)) {
			for (const [noun, item] of happensWith(value)) node(item, jsonPointer(`${at}/happens/with`, noun), items, staticType({ noun }, items))
			return
		}
		if (isRecord(value) && readsList(value)) {
			predicate(value.holds, `${at}/holds`, enterItem(value, items))
			return
		}
		if (!isRecord(value) || !Array.isArray(value.args)) return
		const args = value.args
		if (value.op === 'all' || value.op === 'any' || value.op === 'not') args.forEach((item, index) => predicate(item, `${at}/args/${index}`, items))
		else if (value.op === 'in') {
			const options = Array.isArray(args[1]) ? args[1] : []
			const left = staticType(args[0], items)
			node(args[0], `${at}/args/0`, items, left ? undefined : options.map(option => staticType(option, items)).find(Boolean))
			options.forEach((option, index) => node(option, `${at}/args/1/${index}`, items, left))
		}
		else {
			node(args[0], `${at}/args/0`, items, staticType(args[1], items))
			node(args[1], `${at}/args/1`, items, staticType(args[0], items))
		}
	}
	if (kind === 'formula') node(root, base, items, declared?.type === 'list' ? { type: 'record', fields: declared.fields } : expectedOf(declared, lookup))
	else predicate(root, base, items)
	return { literals: found, records }
}

/** 結果是集合的運算（D466）。 */
const SET_OPS: ReadonlySet<string> = new Set(['union', 'intersect', 'difference'])

/** 看不出比較的另一邊時，「這個定義用到的 enum」：宣告的型別、引用的名詞（含 list 名詞的 enum 欄位）、引用的公式宣告的型別。 */
function fallbackEnumValues(root: unknown, kind: DefinitionKind, declared: StoredNounType | undefined, lookup: TypeLookup): readonly EnumValue[] {
	const references: ExpressionReference[] = []
	const context = { definition: '', references, happens: true as const, name: (_: ExpressionReference['kind'], id: string) => id }
	if (kind === 'formula') walkNode(root, '', context)
	else walkPredicate(root, '', context)
	const found: EnumValue[] = []
	const fromType = (type: StoredNounType | undefined) => {
		if (type?.type === 'enum' || type?.type === 'set') found.push(...enumValues(type, lookup) ?? [])
		if (type?.type === 'list' || type?.type === 'record') for (const field of type.fields) fromType(fieldValueType(field.type, listsOf(lookup)))
	}
	fromType(declared)
	for (const reference of references) {
		if (reference.kind === 'noun' || reference.kind === 'list') fromType(lookup.noun(reference.target))
		if (reference.kind === 'formula') fromType(lookup.formula(reference.target))
		if (reference.kind === 'output') fromType(lookup.output(reference.target))
	}
	return found
}

/** 一個傳輸值在看得到的 enum 裡對到的 enum 值 ID（`expected` 優先；沒有時在 `fallback` 裡找，剛好一個才算）。 */
function enumIdsOf(value: string, literal: EnumLiteral, fallback: () => readonly EnumValue[]): readonly string[] {
	const pool = literal.expected ?? fallback()
	return [...new Set(pool.filter(item => item.value === value).map(item => item.id))]
}

function worldLookup(world: ExpressionWorld): TypeLookup {
	return {
		noun: id => world.noun(id)?.type,
		formula: (id) => {
			const formula = world.definition(id)?.element.formula
			return formula ? formulaValueType(world, formula) : undefined
		},
		output: id => worldOutputs(world).get(id)?.type,
		universe: id => world.setUniverse(id)?.map(item => ({ id: item.id, value: item.value })),
	}
}

/**
 * 一個名稱的候選定義挑出唯一的一個：沒有候選、超過一個或種類不對時記一筆診斷、回傳 undefined（不替呼叫端挑一個，D324、D341）。
 */
function pickCandidate(candidates: readonly Readonly<{ kind: string; id: string }>[], world: ExpressionWorld, kinds: readonly string[], name: string, at: string, what: string, issues: Diagnostic[]): string | undefined {
	if (candidates.length === 0) {
		const deleted = world.nameTable().get(nameMatch(name)).filter(entry => entry.deleted)
		issues.push({ code: 'semantic.expression_ref_unresolved', path: at, message: `${what} ${JSON.stringify(name)} is not the name of a live definition in this change set after this batch.${deleted.length > 0 ? ` A deleted definition holds no name (D341): ${deleted.map(entry => `${entry.kind} ${entry.id}`).join(', ')}; restore it, or write its ID.` : ' Create it (in this batch or before), or check the spelling (names are camelCase, compared ignoring case).'}` })
		return undefined
	}
	if (candidates.length > 1) {
		issues.push({ code: 'semantic.expression_ref_ambiguous', path: at, message: `${what} ${JSON.stringify(name)} names more than one live definition (${candidates.map(entry => `${entry.kind} ${entry.id}`).join(', ')}); names are unique ignoring case and validate reports this as an error (D324, D341). Write the ID, or rename all but one first.` })
		return undefined
	}
	if (!kinds.includes(candidates[0]!.kind)) {
		issues.push({ code: 'semantic.expression_ref_unresolved', path: at, message: `${what} ${JSON.stringify(name)} names the ${candidates[0]!.kind} ${candidates[0]!.id}, not ${kinds.join(' or ')} (11 §2).` })
		return undefined
	}
	return candidates[0]!.id
}

/** 用這個名稱（ASCII 小寫比對，D341）的沒刪除的操作。 */
const operationsNamed = (world: ExpressionWorld, name: string): readonly string[] => world.operations().filter(item => !item.deleted && typeof item.data.key === 'string' && nameMatch(item.data.key) === nameMatch(name)).map(item => item.id)

/** 操作顯示的寫法：名稱寫回會解析回同一個操作時是名稱，否則是 ID。 */
function operationShown(world: ExpressionWorld, id: string): string {
	const key = world.operation(id)?.data.key
	if (typeof key !== 'string') return id
	const matches = operationsNamed(world, key)
	return matches.length === 1 && matches[0] === id ? key : id
}

/** 名稱換成 ID 的函式：`kinds` 是接受的種類，換不到時記一筆診斷、回傳 undefined。 */
type ResolveName = (kinds: readonly string[], name: string, at: string, what: string) => string | undefined

/**
 * 把 key 檢視的運算式換成存放的形式的函式（引用的名稱換成 ID、單位換成正規的物件、enum 字面值的傳輸值換成 ID）。名稱怎麼解析由 `resolve` 決定：
 * Rule 的 `expression` 看這一批（{@link convertExpressions}），錨點的 `assume` 看整批套用之後的 Workspace（{@link convertAnchorAssume}）。
 */
function writers(world: ExpressionWorld, lookup: TypeLookup, resolve: ResolveName, issues: Diagnostic[]) {
	/** 訊息裡逐筆讀的清單的寫法。 */
	const listText = (list: StoredListSource): string => listSourceText(world, list)
	/** 運算的 `list`：名詞的名稱、清單公式（`{ formula }`）、`record` 名詞裡面的清單（`{ noun, follow }`，D508），或外面那一筆裡面的清單（`{ field, of }`，D487 (2)）；`source` 是解析得到的那一份。沒有 `source` 時已經報過錯，逐筆讀的欄位不再報。 */
	const listOf = (value: unknown, at: string, items: ReachedItem | undefined): Readonly<{ list: unknown; source?: StoredListSource }> => {
		if (typeof value === 'string') {
			const target = resolve(['noun'], value, at, 'The list')
			return target === undefined ? { list: value } : { list: target, source: target }
		}
		if (!isFormulaListForm(value) && !isInnerListForm(value) && !isItemListForm(value)) {
			issues.push({ code: 'semantic.expression_invalid', path: at, message: 'list is the name of a list noun, { formula } for the list a formula gives, { noun, follow } for a list inside a record noun, or { field, of?, follow? } for a list inside an item that is read here (11 §2, D487, D508).' })
			return { list: value }
		}
		const reported = issues.length
		const list = node(value, at, items)
		const source = issues.length > reported ? undefined : listSourceOf(list, items)
		return { list, ...(source ? { source } : {}) }
	}
	/** 存放的 ID → 寫的名稱：`{ record }` 的欄位（D498 (3)）和 `{ happens }` 的 `with`（17 §2），診斷的位置要換回寫的名稱。 */
	const recordNames = new Map<string, string>()
	const node = (value: unknown, at: string, items?: ReachedItem): unknown => {
		if (!isRecord(value)) return value
		if (Object.hasOwn(value, 'literal') && isRecord(value.literal)) {
			const literal: Record<string, unknown> = { ...value.literal }
			// 集合字面值的值換成 ID 時就地改這個陣列（{@link typedParts}），先複製一份，不改到呼叫端的輸入。
			if (Array.isArray(literal.values)) literal.values = [...literal.values]
			if (Object.hasOwn(literal, 'unit')) {
				const parsed = normalizeExpressionUnit(literal.unit)
				if (!parsed.ok) issues.push({ code: 'semantic.expression_invalid', path: `${at}/literal/unit`, message: `${parsed.message}. unit is an object such as { "kg": -1 } or text such as "1/kg" (11 §2, D367).` })
				else if (parsed.unit === undefined) delete literal.unit
				else literal.unit = parsed.unit
			}
			return { ...value, literal }
		}
		if (isRecord(value.record)) return { ...value, record: Object.fromEntries(Object.entries(value.record).map(([key, item]) => [key, node(item, jsonPointer(`${at}/record`, key), items)])) }
		// 一筆的位置：代號寫錯和 `of` 寫錯一樣，寫入時就拒絕。
		if (isPositionForm(value)) {
			if (typeof value.position !== 'string' || !namesOf(items).includes(value.position)) issues.push({ code: 'semantic.expression_invalid', path: `${at}/position`, message: `position: ${JSON.stringify(value.position)} ${unknownItem(items)}` })
			return value
		}
		// 沿 ref 讀、讀 `record` 裡面（D467 (3)、D498 (3)）：每一步的欄位 `key` 換成 ID。
		const inItem = typeof value.field === 'string' && isFieldForm(value)
		if (inItem || (Array.isArray(value.follow) && ['noun', 'formula'].some(kind => typeof value[kind] === 'string') && Object.keys(value).every(key => ['noun', 'formula', 'follow', 'run'].includes(key)))) {
			const item = inItem ? itemRead(value, items) : undefined
			// 代號寫錯（D487 (2)）：不知道是哪一份清單，欄位不用再找。
			if (items && inItem && !item) {
				issues.push({ code: 'semantic.expression_invalid', path: `${at}/of`, message: `of: ${JSON.stringify(value.of)} ${unknownItem(items)}` })
				return value
			}
			if (inItem && !item) {
				issues.push({ code: 'semantic.expression_invalid', path: `${at}/field`, message: 'No item is read here, so { field } has nothing to read: it goes inside a sum, count, forall, exists, unionOver, intersectOver or collect over a list, or inside a map. Read a field of a record noun with { noun, follow } (11 §2, D467, D498).' })
				return value
			}
			const head: Record<string, unknown> = {}
			for (const kind of ['noun', 'formula'] as const) if (typeof value[kind] === 'string') head[kind] = resolve([kind], value[kind], `${at}/${kind}`, `The ${kind} reference`) ?? value[kind]
			const read = fieldRead({ ...value, ...head }, items, lookup)!
			const path = valuePath(read.start, read.steps, lookup.noun, writtenField)
			// 名稱解析不到的名詞、公式和清單已經報過，後面的欄位不再報。
			const known = inItem ? item?.list !== undefined : Object.values(head).every(isUuidV7)
			const ids = read.steps.map((step, index) => {
				const found = path[index]?.field
				if (found) return found.id
				if (typeof step === 'string' && isUuidV7(step)) return step
				// 只報第一個解析不到的一步：之後的每一步都跟著解析不到。
				if (known && path.slice(0, index).every(item => item?.field)) issues.push({ code: 'semantic.expression_ref_unresolved', path: inItem && index === 0 ? `${at}/field` : `${at}/follow/${index - (inItem ? 1 : 0)}`, message: followProblem(step, path[index]?.fields, index === 0 ? undefined : path[index - 1]?.field, inItem && index === 0 && item?.list !== undefined ? listText(item.list) : undefined, index === 0 && typeof head.noun === 'string' ? droppedTypeNote(world, head.noun) : '', inItem && value.of === undefined && items?.outer !== undefined) })
				return step
			})
			if (inItem) return { ...value, field: ids[0], ...(Array.isArray(value.follow) ? { follow: ids.slice(1) } : {}) }
			return { ...head, follow: ids, ...runOf(value) }
		}
		if (referenceOnly(value)) {
			for (const kind of ['noun', 'formula'] as const) {
				if (typeof value[kind] !== 'string') continue
				return { [kind]: resolve([kind], value[kind] as string, `${at}/${kind}`, `The ${kind} reference`) ?? value[kind], ...runOf(value) }
			}
			// 決策表的輸出（D468）：`<表的 key>.<輸出的 key>` 或輸出 ID。
			if (typeof value.output === 'string') {
				const resolved = resolveOutputName(world, value.output)
				if ('id' in resolved) return { output: resolved.id, ...runOf(value) }
				issues.push({ code: resolved.ambiguous ? 'semantic.expression_ref_ambiguous' : 'semantic.expression_ref_unresolved', path: `${at}/output`, message: `The output reference: ${resolved.problem}` })
				return value
			}
		}
		const copy: Record<string, unknown> = { ...value }
		if (readsList(value)) {
			const { list, source } = listOf(value.list, `${at}/list`, items)
			const inner = reached(source, value.as, items)
			if (list !== undefined) copy.list = list
			if (Object.hasOwn(value, 'of')) copy.of = node(value.of, `${at}/of`, inner)
			if (Object.hasOwn(value, 'where')) copy.where = predicate(value.where, `${at}/where`, inner)
			// 取前幾筆的 `limit` 在清單外面求。
			if (Object.hasOwn(value, 'limit')) copy.limit = node(value.limit, `${at}/limit`, items)
			if (Array.isArray(value.orderBy)) copy.orderBy = value.orderBy.map((key: unknown, index) => isRecord(key) && Object.hasOwn(key, 'by') ? { ...key, by: node(key.by, `${at}/orderBy/${index}/by`, inner) } : key)
			return copy
		}
		if (value.op === 'if') {
			if (Object.hasOwn(value, 'condition')) copy.condition = predicate(value.condition, `${at}/condition`, items)
			for (const branch of ['then', 'else']) if (Object.hasOwn(value, branch)) copy[branch] = node(value[branch], `${at}/${branch}`, items)
			return copy
		}
		if (Object.hasOwn(value, 'arg')) copy.arg = node(value.arg, `${at}/arg`, items)
		if (Array.isArray(value.args)) copy.args = value.args.map((item, index) => node(item, `${at}/args/${index}`, items))
		return copy
	}
	const predicate = (value: unknown, at: string, items?: ReachedItem): unknown => {
		if (!isRecord(value)) return value
		// 主張的 `{ happens }`（17 §2）：`operationId` 寫操作的名稱，`with` 的 key 寫名詞的名稱；`outcome` 寫 `key` 時由批次寫入換（`batch.ts`）。
		if (isHappens(value) && isRecord(value.happens)) {
			const { happens } = value
			const written: Record<string, unknown> = { ...happens }
			if (typeof happens.operationId === 'string' && !isUuidV7(happens.operationId)) {
				const matches = operationsNamed(world, happens.operationId)
				if (matches.length === 1) written.operationId = matches[0]
				else issues.push(matches.length === 0
					? { code: 'semantic.expression_ref_unresolved', path: `${at}/happens/operationId`, message: `operationId: ${JSON.stringify(happens.operationId)} is not the key of a live operation in this change set after this batch; write the key, tmp: alias or ID of the operation that was just called (17 §2).` }
					: { code: 'semantic.expression_ref_ambiguous', path: `${at}/happens/operationId`, message: `operationId: ${JSON.stringify(happens.operationId)} is the key of more than one live operation (${matches.join(', ')}); write the ID (17 §2).` })
			}
			if (isRecord(happens.with)) {
				const given: Record<string, unknown> = {}
				for (const [name, item] of Object.entries(happens.with)) {
					const itemAt = jsonPointer(`${at}/happens/with`, name)
					const target = resolve(['noun'], name, itemAt, 'The param or choice in with') ?? name
					if (Object.hasOwn(given, target)) issues.push({ code: CLAIM_INVALID, path: itemAt, message: `with names the noun ${target} more than once; each param or choice equals one value (17 §2).` })
					if (target !== name) recordNames.set(target, name)
					given[target] = node(item, itemAt, items)
				}
				written.with = given
			}
			return { ...value, happens: written }
		}
		if (referenceOnly(value) && typeof value.predicate === 'string') return { predicate: resolve(['predicate'], value.predicate, `${at}/predicate`, 'The predicate reference') ?? value.predicate, ...runOf(value) }
		// `forall`、`exists`（D467 (3)）。
		if (readsList(value)) {
			const { list, source } = listOf(value.list, `${at}/list`, items)
			return { ...value, ...(list === undefined ? {} : { list }), ...(Object.hasOwn(value, 'holds') ? { holds: predicate(value.holds, `${at}/holds`, reached(source, value.as, items)) } : {}) }
		}
		if (!Array.isArray(value.args)) return value
		const copy: Record<string, unknown> = { ...value }
		if (value.op === 'all' || value.op === 'any' || value.op === 'not') copy.args = value.args.map((item, index) => predicate(item, `${at}/args/${index}`, items))
		else if (value.op === 'in') copy.args = value.args.map((item, index) => index === 1 && Array.isArray(item) ? item.map((option, position) => node(option, `${at}/args/1/${position}`, items)) : node(item, `${at}/args/${index}`, items))
		else copy.args = value.args.map((item, index) => node(item, `${at}/args/${index}`, items))
		return copy
	}
	// enum 字面值的傳輸值：先看比較的另一邊是哪個 enum（引用已經換成 ID），看不出來時才在這個定義用到的 enum 裡找。
	// `{ record }`（D498 (3)）的 key 看它放進去的 `record` 換成欄位 ID；換過的名稱記在 `recordNames`。
	const resolveByType = (converted: unknown, kind: DefinitionKind, bodyAt: string, declared: StoredNounType | undefined, what: string, items?: ReachedItem): void => {
		let fallback: readonly EnumValue[] | undefined
		const { literals, records } = typedParts(converted, kind, bodyAt, declared, lookup, items)
		for (const record of records) {
			const names = new Map<string, string>()
			for (const key of record.keys) {
				const field = record.fields && writtenField(record.fields, key)
				const id = field?.id ?? key
				if (!field && !isUuidV7(key)) {
					issues.push({ code: 'semantic.expression_ref_unresolved', path: jsonPointer(record.path, key), message: record.fields
						? `${JSON.stringify(key)} is not a field of the record this value goes into; its fields are ${record.fields.map(item => item.key).join(', ')} (D358, D498).`
						: `Nothing here says which record this value is, so ${JSON.stringify(key)} cannot be found: put it where the type is known (a formula whose type is the record, or the other side of a comparison with one), or write the field ID. If the type names a noun, validate reports when that noun cannot be used here, for example a list (D358, D498).` })
				}
				else if ([...names.values()].includes(id)) issues.push({ code: 'semantic.expression_invalid', path: jsonPointer(record.path, key), message: `This record gives the field ${field?.key ?? id} more than once (11 §2, D498).` })
				names.set(key, id)
				if (id !== key) recordNames.set(id, key)
			}
			record.rename(names)
		}
		for (const literal of literals) {
			const value = literal.value
			if (typeof value !== 'string' || isUuidV7(value)) continue
			const ids = enumIdsOf(value, literal, () => fallback ??= fallbackEnumValues(converted, kind, declared, lookup))
			if (ids.length === 1) literal.assign(ids[0]!)
			else if (literal.expected && ids.length > 1) issues.push({ code: 'semantic.expression_ref_ambiguous', path: literal.path, message: `${JSON.stringify(value)} is a value of more than one enum it is compared with (${ids.join(', ')}); write the enum value's ID (D358).` })
			else if (literal.expected) issues.push({ code: 'semantic.expression_ref_unresolved', path: literal.path, message: `${JSON.stringify(value)} is not a value of the enum it is compared with (${literal.expected.map(item => item.value).join(', ')}); write one of those values, or the enum value's ID (D358).` })
			else issues.push({ code: ids.length === 0 ? 'semantic.expression_ref_unresolved' : 'semantic.expression_ref_ambiguous', path: literal.path, message: ids.length === 0 ? `${JSON.stringify(value)} is not a value of an enum this ${what} uses (its declared type, the nouns and formulas it reads); write a value of that enum, or the enum value's ID (D358).` : `${JSON.stringify(value)} is a value of more than one enum this ${what} uses (${ids.join(', ')}); write the enum value's ID (D358).` })
		}
	}
	return { node, predicate, resolveByType, recordNames }
}

/** 讀得到的幾筆的代號，由外到內（D487 (2)）。 */
const namesOf = (items: ReachedItem | undefined): readonly string[] => items ? [...namesOf(items.outer), ...(items.as === undefined ? [] : [items.as])] : []

/** 代號不是這裡讀得到的一筆的說明。 */
function unknownItem(items: ReachedItem | undefined): string {
	const names = namesOf(items)
	return `is not the name of an item here; ${names.length === 0 ? 'name the item with as on the sum, count, forall, exists, unionOver, intersectOver, collect or map that reads the list' : `the items here are ${names.join(', ')}`} (11 §2, D487).`
}

/** 讀欄位的一步找不到欄位的說明：`fields` 是那裡有的欄位（不能再往下走時沒有）`previous` 是前一步的欄位，`dropped` 是起點的名詞沒有型別的原因（{@link droppedTypeNote}），`list` 是逐筆讀的 list（第一步寫 `{ field }` 時），`unnamed` 是讀得到不只一筆、卻沒有寫是哪一筆。 */
function followProblem(step: unknown, fields: readonly StoredField[] | undefined, previous: StoredField | undefined, list: string | undefined, dropped: string, unnamed: boolean): string {
	const name = `The field ${JSON.stringify(step)}`
	// 清單寫錯了別的東西：指出要改的是 `list`，不是這個欄位。
	if (list !== undefined && !fields) return `${name} cannot be read: ${list} is not a list, so change the list of the operator that reads it (a list inside an item is reached through records only, not along a ref) (D467, D487).`
	if (list !== undefined) return `${name} is not a field of the list ${list} this sum, count, forall, exists, unionOver, intersectOver or collect reads${unnamed ? '; more than one item can be read here, so name each with as and say which one with of' : ''} (D358, D467).`
	if (previous?.type.type === 'ref') return `${name} is not a field of the list that the ref before it points to; each step of follow is a field of the list the previous ref points to (D358, D467).`
	// 名詞的型別指錯了別的名詞（B 級，D472）：查不到它的欄位，說明要先改哪裡。
	if (!fields && dropped) return `${name} cannot be found.${dropped} Fix that first, or write the field ID (D358, D498).`
	if (!fields) return `${name} cannot be read: ${previous ? `${previous.key} is not a record or a ref` : 'what follow starts from is not a record'}, so it has no fields (D358, D498).`
	return `${name} is not a field of the record ${previous ? `${previous.key}` : 'that follow starts from'}; its fields are ${fields.map(field => field.key).join(', ')} (D358, D498).`
}

/** 公式直接寫的型別裡的名稱換成 ID：集合的 `of`（D466）、欄位沿用的名詞（`{ noun }`，D498 (3)）、裡面的清單的 ref 的 `list`（D508），在第幾層都可以。 */
function typeNames(type: unknown, path: string, nounByName: (name: string) => string | undefined): Readonly<{ type: unknown; issues: readonly Diagnostic[] }> {
	const issues: Diagnostic[] = []
	const convert = (value: unknown, at: string): unknown => {
		if (!isRecord(value)) return value
		if (value.type === 'set' && isRecord(value.of)) return { ...value, of: convert(value.of, jsonPointer(at, 'of')) }
		const key = value.type === 'set' ? 'of' : value.type === 'ref' ? 'list' : Object.hasOwn(value, 'noun') ? 'noun' : undefined
		if (key) {
			const written = value[key]
			if (typeof written !== 'string' || isUuidV7(written)) return value
			const target = nounByName(written)
			if (target !== undefined) return { ...value, [key]: target }
			issues.push({ code: 'semantic.expression_ref_unresolved', path: jsonPointer(at, key), message: `${key}: ${JSON.stringify(written)} is not the name of a live noun in this change set after this batch; ${key === 'of' ? 'a set is made of the values of an enum noun (11 §2, D466)' : key === 'list' ? 'a ref points to a list noun with an identity (11 §2, D467)' : 'a field takes the type of a noun (11 §2, D498, D508)'}.` })
			return value
		}
		if ((value.type !== 'record' && value.type !== 'list') || !Array.isArray(value.fields)) return value
		return { ...value, fields: value.fields.map((field, index) => isRecord(field) ? { ...field, type: convert(field.type, jsonPointer(jsonPointer(jsonPointer(at, 'fields'), index), 'type')) } : field) }
	}
	return { type: convert(type, path), issues }
}

/**
 * 把這一批的 key 檢視換成存放的形式。`world` 是整批套用之後的 Workspace（這些 Rule 的 `expression` 已經拿掉）；`newId` 配發元素 ID；`taken`
 * 回答明寫的 `id` 是不是別的資源或元素正在用。`claims` 是主張開放了沒有（17 §9.1）：沒有時照原樣留著，由內容檢查整個拒絕。
 */
export function convertExpressions(pending: readonly PendingExpression[], world: ExpressionWorld, newId: () => string, taken: TakenIds = () => undefined, claims = false): readonly ExpressionConversion[] {
	// 第一輪：每條 Rule 的定義配發 ID，登記這一批的名稱。
	const assigned = new Map<string, Assigned[]>()
	const assignedProperties = new Map<string, AssignedProperty[]>()
	const assignedClaims = new Map<string, AssignedProperty[]>()
	const batchNames = new Map<string, Assigned[]>()
	const issuesOf = new Map<string, Diagnostic[]>()
	const takenInBatch = new Map<string, string>()
	for (const item of pending) {
		const issues: Diagnostic[] = []
		issuesOf.set(item.rule, issues)
		const list: Assigned[] = []
		assigned.set(item.rule, list)
		const propertyList: AssignedProperty[] = []
		assignedProperties.set(item.rule, propertyList)
		const claimList: AssignedProperty[] = []
		assignedClaims.set(item.rule, claimList)
		if (!isRecord(item.input)) continue
		const existing = ruleDefinitions(item.existing)
		const owned = Object.hasOwn(item, 'owned') ? ruleDefinitions(item.owned) : existing
		// 性質（W-03g2，D361）和主張（17 §9.1）：不在名稱空間裡，ID 是持有者範圍（只和同一條 Rule 的元素對照，由內容檢查做）。
		for (const [section, code, before, assignedList] of [['properties', PROPERTY_INVALID, ruleProperties(item.existing), propertyList], ['claims', CLAIM_INVALID, ruleClaims(item.existing), claimList]] as const) {
			const map = item.input[section]
			if (!isRecord(map) || (section === 'claims' && !claims)) continue
			for (const [key, value] of Object.entries(map)) {
				const at = jsonPointer(jsonPointer(item.path, section), key)
				if (!isRecord(value)) {
					assignedList.push({ id: newId(), key, at, value: {} })
					continue
				}
				let id: string
				if (value.id === undefined) id = before.find(element => asciiLower(element.key) === asciiLower(key) && !assignedList.some(other => other.id === element.id))?.id ?? newId()
				else if (typeof value.id === 'string' && isUuidV7(value.id)) id = value.id
				else {
					issues.push({ code, path: jsonPointer(at, 'id'), message: `${JSON.stringify(value.id)} is not an element ID: element IDs are lowercase UUIDv7 (D57); leave id out to have the tool assign one (D134).` })
					id = newId()
				}
				assignedList.push({ id, key, at, value })
			}
		}
		for (const [section, kind] of SECTIONS) {
			const map = item.input[section]
			if (!isRecord(map)) continue
			for (const [key, value] of Object.entries(map)) {
				const at = jsonPointer(jsonPointer(item.path, section), key)
				if (!isRecord(value)) {
					list.push({ kind, id: newId(), key, rule: item.rule, at, value: {} })
					continue
				}
				let id: string
				if (value.id !== undefined) {
					const written = value.id
					const own = typeof written === 'string' ? owned.find(element => element.id === written) : undefined
					const occupant = typeof written === 'string' && !own ? taken(written) : undefined
					if (typeof written !== 'string' || !isUuidV7(written)) {
						issues.push({ code: 'semantic.expression_invalid', path: jsonPointer(at, 'id'), message: `${JSON.stringify(written)} is not an element ID: element IDs are lowercase UUIDv7 (D57); leave id out to have the tool assign one (D134).` })
						id = newId()
					}
					else if (own !== undefined && own.kind !== kind) {
						issues.push({ code: 'semantic.expression_invalid', path: jsonPointer(at, 'id'), message: `${written} is the ID of the ${own.kind} ${own.key} of this Rule, so this ${kind} cannot take it; element IDs are unique (11 §2, D352).` })
						id = newId()
					}
					else if (occupant !== undefined || (takenInBatch.has(written) && takenInBatch.get(written) !== at)) {
						issues.push({ code: 'semantic.expression_invalid', path: jsonPointer(at, 'id'), message: `${written} is already the ID of ${occupant ?? takenInBatch.get(written)}; formula and predicate IDs are unique in the Workspace, so a written id must not belong to another resource or element (11 §2, D352, D356).` })
						id = newId()
					}
					else id = written
				}
				// 沒有 `id`：同種、同 `key`（ASCII 小寫比對：只改大小寫不算改名稱，11 §2〔推得：D255、D341〕、D342）的既有元素的 ID。
				else id = existing.find(element => element.kind === kind && nameMatch(element.key) === nameMatch(key) && !list.some(other => other.id === element.id))?.id ?? newId()
				if (takenInBatch.has(id) && takenInBatch.get(id) !== at) {
					issues.push({ code: 'semantic.expression_invalid', path: at, message: `This ${kind} takes the ID ${id}, which ${takenInBatch.get(id)} also takes in the same write; element IDs are unique (11 §2, D342). Write the rename and the new element in two writes.` })
					id = newId()
				}
				takenInBatch.set(id, at)
				const entry: Assigned = { kind, id, key, rule: item.rule, at, value }
				list.push(entry)
				if (!world.ruleDeleted(item.rule)) {
					const names = batchNames.get(nameMatch(key)) ?? []
					names.push(entry)
					batchNames.set(nameMatch(key), names)
				}
			}
		}
	}
	const pendingRules = new Set(pending.map(item => item.rule))
	const all = [...assigned.values()].flat()
	// 這一批的公式宣告的型別（整批套用之後的版本）：`{ noun }` 換成名詞的型別，直接寫的型別換成存放的形式（ID 在第二輪配發，先記下 key 檢視）。
	const declaredTypes = new Map<string, StoredNounType | undefined>()
	const nounByName = (name: string): string | undefined => isUuidV7(name) ? name : world.nameTable().get(nameMatch(name)).find(entry => !entry.deleted && entry.kind === 'noun')?.id
	const convertedTypes = new Map<string, Readonly<{ type: unknown; issues: readonly Diagnostic[] }>>()
	for (const item of pending) {
		const existing = ruleDefinitions(item.existing)
		for (const entry of assigned.get(item.rule)!) {
			if (entry.kind !== 'formula' || !Object.hasOwn(entry.value, 'type')) continue
			const type = entry.value.type
			if (nounFormulaType(type)) {
				const target = typeof type.noun === 'string' ? nounByName(type.noun) : undefined
				const noun = target === undefined ? undefined : world.noun(target)
				// 清單公式不能寫 `optional`：照樣用清單的欄位解析，讓 `optional` 自己的訊息出得來。
				declaredTypes.set(entry.id, noun?.type && noun.type.type !== 'list' && type.optional ? { ...noun.type, optional: true } : noun?.type)
				continue
			}
			// 直接寫的型別（直接寫的 enum 的值照名詞 enum 的 key 檢視，D358）：先全部換好，同一批裡任何定義引用它時看到的都是同一個型別。
			const previous = existing.find(definition => definition.id === entry.id)?.formula?.type
			const written = nounTypeFromKeyView(type, isRecord(previous) && !Object.hasOwn(previous, 'noun') ? previous : undefined, newId, jsonPointer(entry.at, 'type'))
			const named = typeNames(written.type, jsonPointer(entry.at, 'type'), nounByName)
			// `onlyIf` 看的欄位沿用 enum 名詞時，名詞換成 ID 之後才知道它的值（D509）。
			const converted = { type: resolveOnlyIfValues(named.type, noun => world.noun(noun)?.type), issues: [...written.issues, ...named.issues] }
			convertedTypes.set(entry.id, converted)
			// `record` 和清單的欄位可以沿用名詞的型別（`{ noun }`，D498 (3)）：換成實際的型別；寫錯的由內容檢查報，這裡當成看不出型別。
			const inside = isRecord(converted.type) && (converted.type.type === 'record' || converted.type.type === 'list')
			const { optional, ...bare } = isRecord(converted.type) ? converted.type : {}
			const declared = isRecord(converted.type) && converted.type.type === 'list' && optional === true ? bare : converted.type
			const usable = readableType(declared) && (!inside || validateNounType(declared, '/type', 'storage').length === 0)
			declaredTypes.set(entry.id, usable ? inside ? world.resolveType(declared) : converted.type as unknown as StoredNounType : undefined)
		}
	}
	// 這一批的公式直接寫的 enum 值和 `record` 的欄位（換好之後的 ID）也是 Workspace 裡的元素：明寫的公式、Predicate `id` 不能佔用它們，和單獨寫時由
	// `taken` 擋下的結果一致（review P2）。
	const inlineOwners = new Map<string, string>()
	for (const [owner, converted] of convertedTypes) {
		for (const element of nounTypeElements(converted.type)) inlineOwners.set(element.id, `${element.kind === 'field' ? 'a field' : 'an enum value'} of the formula ${owner}`)
	}
	for (const item of pending) {
		if (!isRecord(item.input)) continue
		for (const entry of assigned.get(item.rule)!) {
			const occupant = typeof entry.value.id === 'string' && entry.value.id === entry.id ? inlineOwners.get(entry.id) : undefined
			if (occupant !== undefined) issuesOf.get(item.rule)!.push({ code: 'semantic.expression_invalid', path: jsonPointer(entry.at, 'id'), message: `${entry.id} is already the ID of ${occupant}; formula and predicate IDs are unique in the Workspace, so a written id must not belong to another resource or element (11 §2, D352, D356).` })
		}
	}
	const base = worldLookup(world)
	const lookup: TypeLookup = {
		noun: base.noun,
		formula: id => declaredTypes.has(id) ? declaredTypes.get(id) : all.some(entry => entry.id === id) ? undefined : base.formula(id),
		output: base.output,
		universe: base.universe,
	}
	// 第二輪：型別和運算式。
	return pending.map((item): ExpressionConversion => {
		const issues = issuesOf.get(item.rule)!
		const list = assigned.get(item.rule)!
		const propertyList = assignedProperties.get(item.rule)!
		const claimList = assignedClaims.get(item.rule)!
		const keyOfId = new Map([...list, ...propertyList, ...claimList].map(entry => [entry.id, entry.key]))
		// 性質的 `followUp`：存放的 key 是名詞和欄位的 ID，診斷的位置換回寫的名稱。
		const followUpNames = new Map<string, Map<string, Readonly<{ name: string; fields: Map<string, string> }>>>()
		const keyPath = (pointer: string): string => {
			const prefix = `${item.path}/`
			if (!pointer.startsWith(prefix)) return pointer
			const segments = pointer.slice(prefix.length).split('/')
			const written = (name: string): string => jsonPointer('', name).slice(1)
			if (segments[0] === 'properties' && segments[2] === 'followUp' && segments.length >= 4) {
				const noun = followUpNames.get(segments[1]!)?.get(segments[3]!)
				if (noun) {
					// `map` 的欄位在 `set` 底下，`edit` 的在 `edit/change/set` 底下。
					const field = segments[4] === 'set' ? 5 : segments[4] === 'edit' && segments[5] === 'change' && segments[6] === 'set' ? 7 : undefined
					if (field !== undefined && noun.fields.has(segments[field] ?? '')) segments[field] = written(noun.fields.get(segments[field]!)!)
					segments[3] = written(noun.name)
				}
			}
			for (let index = 2; index < segments.length - 1; index++) if ((segments[index] === 'record' || segments[index] === 'with') && recordNames.has(segments[index + 1]!)) segments[index + 1] = written(recordNames.get(segments[index + 1]!)!)
			if (segments.length >= 2 && keyOfId.has(segments[1]!)) segments[1] = written(keyOfId.get(segments[1]!)!)
			return `${prefix}${segments.join('/')}`
		}
		let recordNames: ReadonlyMap<string, string> = new Map()
		if (!isRecord(item.input)) return { rule: item.rule, issues, keyPath, ...(item.input === undefined ? {} : { expression: item.input as JsonObject }) }
		// 不認得的欄位照原樣留著，由內容檢查報。
		const resolve = (kinds: readonly string[], name: string, at: string, what: string): string | undefined => {
			if (isUuidV7(name)) return name
			const local = list.filter(entry => nameMatch(entry.key) === nameMatch(name))
			if (local.length === 1 && kinds.includes(local[0]!.kind)) return local[0]!.id
			const inBatch = (batchNames.get(nameMatch(name)) ?? []).filter(entry => entry.rule !== item.rule)
			const live = world.nameTable().get(nameMatch(name)).filter(entry => !entry.deleted && !(pendingRules.has(entry.resource)))
			const candidates = [...local.map(entry => ({ kind: entry.kind, id: entry.id })), ...inBatch.map(entry => ({ kind: entry.kind, id: entry.id })), ...live.map(entry => ({ kind: entry.kind, id: entry.id }))]
			return pickCandidate(candidates, world, kinds, name, at, what, issues)
		}
		const { node, predicate, resolveByType, ...names } = writers(world, lookup, resolve, issues)
		recordNames = names.recordNames
		/**
		 * 性質的 `followUp`、效果的 `set`（D463）：key 是名詞（`map`、`edit` 的 `set` 的 key 是那個 list 名詞的欄位），值是運算式。`names` 記下存放的 ID 對回寫的名稱（診斷位置用）。
		 */
		const convertFollowUp = (source: Readonly<Record<string, unknown>>, at: string, names: Map<string, Readonly<{ name: string; fields: Map<string, string> }>>, code: string, what: string): Record<string, unknown> => {
			const followUp: Record<string, unknown> = {}
			for (const [name, value] of Object.entries(source)) {
				const entryAt = jsonPointer(at, name)
				const target = resolve(['noun'], name, entryAt, `The noun changed by ${what}`)
				const type = target === undefined ? undefined : world.noun(target)?.type
				const fields = new Map<string, string>()
				if (target !== undefined && Object.hasOwn(followUp, target)) {
					issues.push({ code, path: entryAt, message: `${what} names the noun ${target} more than once; each noun takes one new value (11 §6, D361, D463).` })
					continue
				}
				if (target !== undefined) names.set(target, { name, fields })
				const listFields = type?.type === 'list' ? (type as StoredListType).fields : []
				const owner = what === 'followUp' ? 'property' : 'effect'
				/** `map` 或 `edit` 的 `change` 的 `set`：欄位的名稱換成 ID，運算式讀 `as` 這一筆。 */
				const convertSet = (source: Readonly<Record<string, unknown>>, setAt: string, form: 'map' | 'edit', as: unknown): Record<string, unknown> => {
					const set: Record<string, unknown> = {}
					for (const [fieldKey, fieldValue] of Object.entries(source)) {
						const fieldAt = jsonPointer(setAt, fieldKey)
						const field = isUuidV7(fieldKey) ? listFields.find(candidate => candidate.id === fieldKey) : listFields.find(candidate => asciiLower(candidate.key) === asciiLower(fieldKey))
						if (!field && !isUuidV7(fieldKey) && target !== undefined) issues.push({ code: 'semantic.expression_ref_unresolved', path: fieldAt, message: `The field ${JSON.stringify(fieldKey)} is not a field of the list ${target} this ${what} ${form} changes (D358, D361).` })
						if (field && !isUuidV7(fieldKey)) fields.set(field.id, fieldKey)
						const stored = field?.id ?? fieldKey
						if (Object.hasOwn(set, stored)) {
							issues.push({ code, path: fieldAt, message: `This ${what} ${form} sets the field ${stored} more than once (11 §6, D361, D463).` })
							continue
						}
						const from = reached(target, as)
						set[stored] = node(fieldValue, fieldAt, from)
						resolveByType(set[stored], 'formula', fieldAt, fieldValueType(field?.type, listsOf(lookup)), owner, from)
					}
					return set
				}
				if (isListMap(value)) followUp[target ?? name] = { ...value, set: convertSet(value.set, `${entryAt}/set`, 'map', value.as) }
				else if (isListEdit(value)) {
					const { remove, change, add } = value.edit
					const editAt = `${entryAt}/edit`
					const convertWhere = (part: Readonly<Record<string, unknown>>, whereAt: string) => {
						if (!Object.hasOwn(part, 'where')) return {}
						const from = reached(target, part.as)
						const where = predicate(part.where, whereAt, from)
						resolveByType(where, 'predicate', whereAt, undefined, owner, from)
						return { where }
					}
					const edit: Record<string, unknown> = { ...value.edit }
					if (isRecord(remove)) edit.remove = { ...remove, ...convertWhere(remove, `${editAt}/remove/where`) }
					if (isRecord(change)) edit.change = { ...change, ...convertWhere(change, `${editAt}/change/where`), ...(isRecord(change.set) ? { set: convertSet(change.set, `${editAt}/change/set`, 'edit', change.as) } : {}) }
					// 新增的一筆放進這份清單，所以 `record` 的欄位就是清單的欄位。
					if (Array.isArray(add)) {
						const items = edit.add = add.map((item, index) => node(item, `${editAt}/add/${index}`)) as unknown[]
						items.forEach((item, index) => resolveByType(item, 'formula', `${editAt}/add/${index}`, type?.type === 'list' ? type : undefined, owner))
					}
					followUp[target ?? name] = { ...value, edit }
				}
				else {
					followUp[target ?? name] = node(value, entryAt)
					resolveByType(followUp[target ?? name], 'formula', entryAt, type !== undefined && type.type !== 'list' ? type : undefined, what === 'followUp' ? 'property' : 'effect')
				}
			}
			return followUp
		}
		const formulas: Record<string, JsonObject> = {}
		const predicates: Record<string, JsonObject> = {}
		for (const entry of list) {
			const { id: _id, ...rest } = entry.value
			void _id
			const element: Record<string, unknown> = { key: entry.key, ...rest }
			const body = entry.kind === 'formula' ? rest.expression : rest.predicate
			// 太深的運算式先拒絕：下面的轉換是遞迴的（N1）。
			if (jsonValueNestingExceeds(body, MAX_EXPRESSION_JSON_DEPTH)) {
				issues.push(expressionTooDeep(jsonPointer(entry.at, entry.kind === 'formula' ? 'expression' : 'predicate')))
				continue
			}
			// 公式的型別：`{ noun: <名稱> }` 或純量型別（直接寫的 enum 的值照名詞 enum 的 key 檢視，D358）。
			if (entry.kind === 'formula') {
				const type = rest.type
				if (nounFormulaType(type) && typeof type.noun === 'string') {
					const target = resolve(['noun'], type.noun, jsonPointer(jsonPointer(entry.at, 'type'), 'noun'), 'The type noun')
					if (target) element.type = { ...type, noun: target }
				}
				else if (convertedTypes.has(entry.id)) {
					const converted = convertedTypes.get(entry.id)!
					issues.push(...converted.issues.map(issue => ({ ...issue, code: 'semantic.expression_invalid' })))
					element.type = converted.type
				}
			}
			const bodyAt = jsonPointer(entry.at, entry.kind === 'formula' ? 'expression' : 'predicate')
			let converted: unknown
			if (entry.kind === 'formula' && Object.hasOwn(rest, 'expression')) converted = element.expression = node(rest.expression, bodyAt)
			if (entry.kind === 'predicate' && Object.hasOwn(rest, 'predicate')) converted = element.predicate = predicate(rest.predicate, bodyAt)
			const found = issues.length
			resolveByType(converted, entry.kind, bodyAt, entry.kind === 'formula' ? declaredTypes.get(entry.id) : undefined, entry.kind)
			// 型別寫錯時，運算式裡的名稱也跟著找不到：先說型別錯在哪裡。
			const written = issues.length > found ? convertedTypes.get(entry.id) : undefined
			if (written?.issues.length === 0) issues.splice(found, 0, ...validateNounType(written.type, jsonPointer(entry.at, 'type'), 'storage').filter(issue => issue.code === NOUN_TYPE_INVALID).map(issue => ({ ...issue, code: 'semantic.expression_invalid' })))
			;(entry.kind === 'formula' ? formulas : predicates)[entry.id] = element as JsonObject
		}
		// 性質（W-03g2，D361）：`assume`、`holds` 是 Predicate；`followUp` 的 key 是名詞（`map` 的 `set` 的 key 是那個 list 名詞的欄位）。
		const properties: Record<string, JsonObject> = {}
		for (const entry of propertyList) {
			const { id: _id, ...rest } = entry.value
			void _id
			const element: Record<string, unknown> = { key: entry.key, ...rest }
			// 太深的性質先拒絕：下面的轉換是遞迴的（N1）。
			if (jsonValueNestingExceeds(rest, MAX_EXPRESSION_JSON_DEPTH)) {
				issues.push({ ...expressionTooDeep(entry.at), code: PROPERTY_INVALID })
				continue
			}
			if (Object.hasOwn(rest, 'assume')) {
				element.assume = predicate(rest.assume, `${entry.at}/assume`)
				resolveByType(element.assume, 'predicate', `${entry.at}/assume`, undefined, 'property')
			}
			if (isRecord(rest.followUp)) {
				const names = new Map<string, Readonly<{ name: string; fields: Map<string, string> }>>()
				followUpNames.set(entry.id, names)
				element.followUp = convertFollowUp(rest.followUp, `${entry.at}/followUp`, names, PROPERTY_INVALID, 'followUp')
			}
			if (Object.hasOwn(rest, 'holds')) {
				element.holds = predicate(rest.holds, `${entry.at}/holds`)
				resolveByType(element.holds, 'predicate', `${entry.at}/holds`, undefined, 'property')
			}
			properties[entry.id] = element as JsonObject
		}
		// 主張（17 §2、§9.1）：`for` 的名詞寫名稱，條件是 Predicate。
		const stated: Record<string, JsonObject> = {}
		for (const entry of claimList) {
			const { id: _id, ...rest } = entry.value
			void _id
			const element: Record<string, unknown> = { key: entry.key, ...rest }
			if (Array.isArray(rest.for)) element.for = rest.for.map((noun, index) => typeof noun === 'string' ? resolve(['noun'], noun, `${entry.at}/for/${index}`, 'The noun in for') ?? noun : noun)
			for (const field of claimConditions(rest)) {
				const at = `${entry.at}/${field}`
				// 太深的條件先拒絕：下面的轉換是遞迴的（N1）。
				if (jsonValueNestingExceeds(rest[field], MAX_EXPRESSION_JSON_DEPTH)) {
					issues.push({ ...expressionTooDeep(at), code: CLAIM_INVALID })
					continue
				}
				element[field] = predicate(rest[field], at)
				const found = issues.length
				resolveByType(element[field], 'predicate', at, undefined, 'claim')
				// `with` 的 key 已經換成 ID，位置換回寫的名稱。
				issues.push(...issues.splice(found).map(issue => ({ ...issue, path: keyPath(issue.path) })))
			}
			stated[entry.id] = element as JsonObject
		}
		// 效果（D463）：`set` 照性質的 `followUp` 換；`outcome` 寫結果的 `key` 時由批次寫入照這條 Rule 的 `effect` 錨點換（`batch.ts`）。
		const effects = Array.isArray(item.input.effects)
			? item.input.effects.map((effect, position) => {
					if (!isRecord(effect) || !isRecord(effect.set)) return effect
					const at = `${item.path}/effects/${position}/set`
					if (jsonValueNestingExceeds(effect.set, MAX_EXPRESSION_JSON_DEPTH)) {
						issues.push({ ...expressionTooDeep(at), code: EFFECT_INVALID })
						return effect
					}
					return { ...effect, set: convertFollowUp(effect.set, at, new Map(), EFFECT_INVALID, 'effect') }
				})
			: undefined
		const expression: JsonObject = {}
		for (const key of Object.keys(item.input)) {
			if (key === 'effects') expression.effects = (effects ?? item.input.effects) as JsonValue
			else if (key === 'properties') expression.properties = isRecord(item.input.properties) ? properties : item.input.properties as JsonValue
			else if (key === 'claims') expression.claims = isRecord(item.input.claims) && claims ? stated : item.input.claims as JsonValue
			else if (key === 'formulas') expression.formulas = isRecord(item.input.formulas) ? formulas : item.input.formulas as JsonValue
			else if (key === 'predicates') expression.predicates = isRecord(item.input.predicates) ? predicates : item.input.predicates as JsonValue
			else expression[key] = item.input[key] as JsonValue
		}
		return { rule: item.rule, expression, issues, keyPath }
	})
}

/**
 * 把存放的運算式換成讀取的 key 檢視的函式（見檔頭「讀取的 key 檢視」）：`expression` 是持有這段內容的 Rule 存放的 `expression`（寫入時先找同一條 Rule
 * 的定義，所以它的同名定義會遮住別處的）。
 */
function readers(expression: unknown, world: ExpressionWorld) {
	const definitions = ruleDefinitions(expression)
	// 這條 Rule 自己的定義依比對用的名稱分組：同一個名稱對到兩個以上（繞過服務帶進來的重複）時，寫回解析不到唯一一個，一律寫 ID。
	const own = new Map<string, string[]>()
	for (const definition of definitions) own.set(nameMatch(definition.key), [...(own.get(nameMatch(definition.key)) ?? []), definition.id])
	const lookup = worldLookup(world)
	/** 名稱寫回會不會解析回這個 ID：沒刪除、唯一、種類對、沒有被這條 Rule 自己的同名定義遮住（寫入時先找同一條 Rule）。 */
	const name = (id: string, kinds: readonly string[]): string => {
		const key = world.keyOf(id)
		if (key === undefined) return id
		const mine = own.get(nameMatch(key))
		if (mine !== undefined && (mine.length > 1 || mine[0] !== id)) return id
		const shadow = mine?.[0]
		// 這條 Rule 自己的定義：寫回時先找同一條 Rule，一定解析回它。
		if (shadow === id) return kinds.includes(world.definition(id)?.kind ?? '') ? key : id
		const found = world.resolveName(key)
		return found.status === 'found' && found.id === id && kinds.includes(found.kind) ? key : id
	}
	const node = (value: unknown, items?: ReachedItem): unknown => {
		if (Array.isArray(value)) return value.map(item => node(item, items))
		if (!isRecord(value)) return value
		if (isRecord(value.literal)) {
			const literal: Record<string, unknown> = { ...value.literal }
			if (isRecord(literal.unit)) literal.unit = formatExpressionUnit(literal.unit as ExpressionUnit)
			return { ...value, literal }
		}
		// 主張的 `{ happens }`（17 §2）：操作和 `with` 的名詞寫名稱；`outcome` 寫 ID（和效果的一樣，寫入也收 ID）。
		if (isHappens(value) && isRecord(value.happens)) {
			const { happens } = value
			return { ...value, happens: {
				...happens,
				...(typeof happens.operationId === 'string' ? { operationId: operationShown(world, happens.operationId) } : {}),
				...(isRecord(happens.with) ? { with: Object.fromEntries(Object.entries(happens.with).map(([noun, item]) => [name(noun, ['noun']), node(item, items)])) } : {}),
			} }
		}
		if (referenceOnly(value)) {
			for (const kind of ['noun', 'formula', 'predicate'] as const) if (typeof value[kind] === 'string') return { [kind]: name(value[kind] as string, [kind]), ...runOf(value) }
			if (typeof value.output === 'string') return { output: outputKeyName(world, value.output), ...runOf(value) }
		}
		// 組一筆 `record`（D498 (3)）：欄位的名稱已經換好（`shown`），裡面的運算式照走；欄位的名稱可能剛好是 `noun`、`literal`，不能當成節點。
		if (isRecord(value.record)) return { ...value, record: Object.fromEntries(Object.entries(value.record).map(([key, item]) => [key, node(item, items)])) }
		// 讀一筆的欄位、沿 ref 讀、讀 `record` 裡面（D467 (3)、D498 (3)）：每一步寫回時找回同一個欄位時才寫 `key`。
		const read = Array.isArray(value.follow) || typeof value.field === 'string' ? fieldRead(value, items, lookup) : undefined
		if (read) {
			const path = valuePath(read.start, read.steps, lookup.noun)
			const steps = read.steps.map((step, index) => typeof step === 'string' ? shownField(path[index]?.fields ?? [], step) : step)
			if (typeof value.field === 'string') return { ...value, field: steps[0], ...(Array.isArray(value.follow) ? { follow: steps.slice(1) } : {}) }
			return { ...value, ...(typeof value.noun === 'string' ? { noun: name(value.noun, ['noun']) } : { formula: name(value.formula as string, ['formula']) }), follow: steps }
		}
		const copy: Record<string, unknown> = {}
		const inner = readsList(value) ? enterItem(value, items) : items
		for (const [key, item] of Object.entries(value)) {
			if (key === 'list' && readsList(value)) copy.list = typeof item === 'string' ? name(item, ['noun']) : node(item, items)
			else if (key === 'limit') copy.limit = node(item, items)
			else copy[key] = node(item, inner)
		}
		return copy
	}
	/** 一段內容的顯示版本：enum 字面值寫回會解析回同一個 ID 時寫傳輸值，`{ record }` 的欄位寫回會解析回同一個欄位時寫 `key`。 */
	const shown = (body: unknown, kind: DefinitionKind, declared: StoredNounType | undefined, items?: ReachedItem): unknown => {
		const display = structuredClone(body) as unknown
		let fallback: readonly EnumValue[] | undefined
		const { literals, records } = typedParts(display, kind, '', declared, lookup, items)
		for (const record of records) if (record.fields) record.rename(new Map(record.keys.map(key => [key, shownField(record.fields!, key)])))
		for (const literal of literals) {
			const id = literal.value
			if (typeof id !== 'string') continue
			const value = world.enumValue(id)?.value
			if (value === undefined || isUuidV7(value)) continue
			const ids = enumIdsOf(value, literal, () => fallback ??= fallbackEnumValues(body, kind, declared, lookup))
			if (ids.length === 1 && ids[0] === id) literal.assign(value)
		}
		return node(display, items)
	}
	return { definitions, name, shown }
}

/**
 * 存放的 `expression` 換成讀取的 key 檢視（見檔頭）：引用只在名稱寫回會解析回同一個 ID 時寫名稱，否則寫 ID（這條 Rule 自己的同名定義會遮住
 * 別處的定義）。內容不合法時照存放的原樣。
 */
export function ruleExpressionKeyView(expression: unknown, world: ExpressionWorld): JsonValue {
	if (!isRecord(expression)) return expression as JsonValue
	const { definitions, name, shown } = readers(expression, world)
	const out: JsonObject = {}
	for (const [section, kind] of SECTIONS) {
		if (!isRecord(expression[section])) {
			if (Object.hasOwn(expression, section)) out[section] = expression[section] as JsonValue
			continue
		}
		const map: JsonObject = {}
		for (const definition of definitions.filter(item => item.kind === kind)) {
			const element = (definition.formula ?? definition.predicate) as Record<string, unknown>
			const { key: _key, ...rest } = element
			void _key
			const body = kind === 'formula' ? element.expression : element.predicate
			const declared = definition.formula ? formulaValueType(world, definition.formula) : undefined
			const view: Record<string, unknown> = { id: definition.id }
			for (const [field, item] of Object.entries(rest)) {
				if (field === 'type') {
					const type = item as StoredFormula['type']
					view.type = isRecord(type) && Object.hasOwn(type, 'noun') ? { ...type, noun: name((type as Readonly<{ noun: string }>).noun, ['noun']) } : nounTypeKeyView(type, noun => world.noun(noun)?.type)
				}
				else if (field === 'expression' || field === 'predicate') view[field] = shown(body, kind, declared)
				else view[field] = item
			}
			map[Object.hasOwn(map, definition.key) ? definition.id : definition.key] = view as JsonObject
		}
		out[section] = map
	}
	/** 性質的 `followUp`、效果的 `set`（D463）：名詞和 `map`、`edit` 的欄位照引用的規則寫名稱或 ID；enum 字面值照同一個規則。 */
	const followUpView = (item: Readonly<Record<string, unknown>>): Record<string, unknown> => {
		const followUp: Record<string, unknown> = {}
		for (const [nounId, entry] of Object.entries(item)) {
			const type = world.noun(nounId)?.type
			const shownNoun = name(nounId, ['noun'])
			const fields = type?.type === 'list' ? (type as StoredListType).fields : []
			const setView = (source: Readonly<Record<string, unknown>>, as: unknown): Record<string, unknown> => {
				const set: Record<string, unknown> = {}
				for (const [fieldId, value] of Object.entries(source)) {
					const found = fields.find(candidate => candidate.id === fieldId)
					const back = found ? fields.find(candidate => asciiLower(candidate.key) === asciiLower(found.key)) : undefined
					set[found && back?.id === found.id ? found.key : fieldId] = shown(value, 'formula', fieldValueType(found?.type, world.lists), reached(nounId, as))
				}
				return set
			}
			if (isListMap(entry)) followUp[shownNoun] = { ...entry, set: setView(entry.set, entry.as) }
			else if (isListEdit(entry)) {
				const { remove, change, add } = entry.edit
				const whereView = (part: Readonly<Record<string, unknown>>) => Object.hasOwn(part, 'where') ? { where: shown(part.where, 'predicate', undefined, reached(nounId, part.as)) } : {}
				followUp[shownNoun] = { ...entry, edit: {
					...entry.edit,
					...(isRecord(remove) ? { remove: { ...remove, ...whereView(remove) } } : {}),
					...(isRecord(change) ? { change: { ...change, ...whereView(change), ...(isRecord(change.set) ? { set: setView(change.set, change.as) } : {}) } } : {}),
					...(Array.isArray(add) ? { add: add.map(item => shown(item, 'formula', type?.type === 'list' ? type : undefined)) } : {}),
				} }
			}
			else followUp[shownNoun] = shown(entry, 'formula', type !== undefined && type.type !== 'list' ? type : undefined)
		}
		return followUp
	}
	// 效果（D463）：`set` 照 `followUp` 寫；`outcome` 寫結果的 ID（寫入也收 ID）。
	if (Object.hasOwn(expression, 'effects')) out.effects = (Array.isArray(expression.effects) ? expression.effects.map(effect => isRecord(effect) && isRecord(effect.set) && !jsonValueNestingExceeds(effect.set, MAX_EXPRESSION_JSON_DEPTH) ? { ...effect, set: followUpView(effect.set) } : effect) : expression.effects) as JsonValue
	// 性質（W-03g2，D361）：`followUp` 的名詞和 `map` 的欄位照引用的規則寫名稱或 ID；enum 字面值照同一個規則。
	if (Object.hasOwn(expression, 'properties')) {
		if (!isRecord(expression.properties)) out.properties = expression.properties as JsonValue
		else {
			const map: JsonObject = {}
			for (const property of ruleProperties(expression)) {
				const { key: _key, ...rest } = property.property as Record<string, unknown>
				void _key
				const view: Record<string, unknown> = { id: property.id }
				for (const [field, item] of Object.entries(rest)) {
					if (field === 'assume' || field === 'holds') view[field] = shown(item, 'predicate', undefined)
					else if (field === 'followUp' && isRecord(item)) view.followUp = followUpView(item)
					else view[field] = item
				}
				map[Object.hasOwn(map, property.key) ? property.id : property.key] = view as JsonObject
			}
			out.properties = map
		}
	}
	// 主張（17 §2、§9.1）：`for` 的名詞和條件照引用的規則寫名稱或 ID。
	if (Object.hasOwn(expression, 'claims')) {
		if (!isRecord(expression.claims)) out.claims = expression.claims as JsonValue
		else {
			const map: JsonObject = {}
			for (const { id, key, claim } of ruleClaims(expression)) {
				const { key: _key, ...rest } = claim as Record<string, unknown>
				void _key
				const view: Record<string, unknown> = { id }
				for (const [field, item] of Object.entries(rest)) {
					if ((CLAIM_CONDITIONS as readonly string[]).includes(field)) view[field] = jsonValueNestingExceeds(item, MAX_EXPRESSION_JSON_DEPTH) ? item : shown(item, 'predicate', undefined)
					else if (field === 'for' && Array.isArray(item)) view.for = item.map(noun => typeof noun === 'string' ? name(noun, ['noun']) : noun)
					else view[field] = item
				}
				map[Object.hasOwn(map, key) ? id : key] = view as JsonObject
			}
			out.claims = map
		}
	}
	return out
}

/**
 * invariant 錨點的 `assume`（W-03g2，D368）的 MCP 寫法換成存放的形式：一段 Predicate，引用和 enum 字面值照 Rule 的 `expression` 的寫法（名稱或 ID、
 * 傳輸值或 ID，見檔頭）。名稱在整批套用之後的 Workspace 上解析（`world`）：先找這條 Rule 自己的定義，再找名稱空間，只看沒有刪除的定義（D341）；
 * 找不到、同名的超過一個或種類不對時回傳診斷，位置在 `path` 底下。形狀由錨點的格式檢查負責，這裡不檢查。
 */
export function convertAnchorAssume(assume: unknown, rule: string, world: ExpressionWorld, path: string): Readonly<{ assume: unknown; issues: readonly Diagnostic[] }> {
	const issues: Diagnostic[] = []
	// 太深的內容不走遞迴的轉換，照原樣交給格式檢查拒絕（N1）。
	if (!isRecord(assume) || jsonValueNestingExceeds(assume, MAX_EXPRESSION_JSON_DEPTH)) return { assume, issues }
	const own = world.definitionsOf(rule)
	const resolve: ResolveName = (kinds, name, at, what) => {
		if (isUuidV7(name)) return name
		const local = own.filter(definition => nameMatch(definition.element.key) === nameMatch(name))
		if (local.length === 1 && kinds.includes(local[0]!.kind)) return local[0]!.id
		const live = world.nameTable().get(nameMatch(name)).filter(entry => !entry.deleted && !local.some(definition => definition.id === entry.id))
		return pickCandidate([...local.map(entry => ({ kind: entry.kind, id: entry.id })), ...live.map(entry => ({ kind: entry.kind, id: entry.id }))], world, kinds, name, at, what, issues)
	}
	const { predicate, resolveByType } = writers(world, worldLookup(world), resolve, issues)
	const converted = predicate(assume, path)
	resolveByType(converted, 'predicate', path, undefined, 'assume')
	return { assume: converted, issues }
}

/**
 * 存放的錨點 `assume` 換成讀取的 key 檢視：引用和 enum 字面值只在寫回會解析回同一個 ID 時寫名稱、傳輸值，否則寫 ID（和 {@link ruleExpressionKeyView}
 * 相同，所以讀到的內容原樣寫回，存檔逐字相同）。`expression` 是這條 Rule 存放的 `expression`。
 */
export function anchorAssumeKeyView(assume: unknown, expression: unknown, world: ExpressionWorld): unknown {
	if (!isRecord(assume) || jsonValueNestingExceeds(assume, MAX_EXPRESSION_JSON_DEPTH)) return assume
	return readers(expression, world).shown(assume, 'predicate', undefined)
}
