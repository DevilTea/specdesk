import { canonicalExpressionDecimal, defineExpression, evaluateExpression, expressionValueSchema, formatExpressionUnit, normalizeExpressionUnit, parseExpressionDuration, parseExpressionInstant, type ExpressionFieldType, type ExpressionJsonSchema, type ExpressionListType, type ExpressionOpenSetType, type ExpressionRecordType, type ExpressionScalarType, type ExpressionUnit, type ExpressionValueType } from 'bedrock/expression'

import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject, type JsonValue } from '../../domain/validation'
import { checksConsistency, type CheckScope } from './grades'
import { lifecycleCompiledName, lifecycleElementIdOfName } from './lifecycle-elements'

/**
 * 名詞的 `type`（W-03d；11 §2「`type` 的寫法」〔推得：D306、D326、D358、D359、D367、D369、D370〕〔共識：D358、D359、D367、D369、D370〕）。
 *
 * **存放的形式**（檔案是內部格式，D54）：
 *
 * | 種類 | 欄位 |
 * | --- | --- |
 * | `boolean` | 沒有其他欄位 |
 * | `integer` | `min`、`max`（十進位字串）、`unit` 選填 |
 * | `decimal` | `scale`；`min`、`max`、`unit` 選填 |
 * | `money` | `currency`、`scale`；`min`、`max`、`unit` 選填 |
 * | `enum` | `values`：`{ id, value, title? }` 的陣列，至少一個 |
 * | `duration` | `scale`（預設 0）、`min`、`max`（ISO 8601 的期間，例如 `PT1S`）選填（D465） |
 * | `instant` | `min`、`max`（ISO 8601 的 UTC 時間點，例如 `2026-01-01T00:00:00Z`）選填（D465） |
 * | `text` | `maxLength`（正整數）、`pattern`（整段文字要符合的樣式，寫法見 `bedrock/expression` 的 wire format，D497）選填（D467） |
 * | `set` | `of`：enum 名詞的 ID；值是那個 enum 的值組成的集合（D466）。或 `of` 直接寫每一個值的型別：`text`、`integer` 或 `ref`（某份清單的識別值），另外可以有 `maxItems`（補格式組 2d） |
 * | `list` | `fields`：`{ id, key, title?, type }` 的陣列，至少一個；`maxItems`、`identity`、`ordered` 選填 |
 * | `record` | 一筆資料（D498 (3)）。`fields`：和 list 相同的陣列，至少一個；欄位的型別可以是另一個 `record` 或裡面的清單 |
 * | 欄位裡的 `list` | 裡面的清單（D498 (3)、D508）：寫法和 list 名詞相同，另外可以 `optional`。識別值在那一筆的清單裡不重複；ref 指不到它 |
 * | `ref`（只在 list 的一筆裡，包括那一筆裡的 `record`） | `list`：list 名詞的 ID；值是對方一筆的識別值（D467 (2)） |
 *
 * - **沿用另一個名詞的型別**：欄位的型別可以寫 `{ noun: <名詞 ID>, optional? }`，和公式借型別相同（D485）：是那個名詞的型別，欄位和 enum 值也是它的（ID 相同），
 *   那個名詞可以不給時欄位就可以不給。指到 list 名詞的是裡面的清單：同一個 list 名詞的才算同一種型別（D508 (3)）。指到不存在的、沒有合法型別的名詞，或繞回自己是 B 級的資料不一致（{@link nounFieldIssue}）。`ExpressionWorld` 先把它換成實際的型別
 *   （{@link resolveNounTypes}），其他地方看到的 {@link StoredNounType} 都已經換好。
 * - **可以不給**（D498 (1)）：純量、`record` 和 ref 都可以加 `optional: true`（只收 true，必填就不寫）。沒給的值和 `false`、`"0"`、空的文字、空的集合都不同，直接拿來算
 *   是求不出值。list 名詞本身不收（一定有值，可以是空的）；識別欄位寫成 `optional` 是 A 級。JSON Schema：欄位不列進 `required`，名詞本身可以是 null。
 * - **別的欄位是某些值時才有**（D509）：欄位的型別（包括 `{ noun }`、ref 和裡面的清單）可以寫 `onlyIf: { <欄位 ID>: [<enum 值 ID>, …] }`，看同一筆的一個 enum 欄位：是這幾個值時
 *   必填，其他時候（包括那個欄位自己沒有值）不能給。不能和 `optional` 一起寫，識別欄位不能有，不能繞回自己；看的欄位不存在、值不是那個欄位直接寫的 enum 的值也是 A 級。看的欄位不是
 *   enum，或值不是它沿用的 enum 名詞的值是 B 級（`noun.only_if`，{@link onlyIfIssues}），修好之前當成 `optional`（{@link resolveNounTypes}）。沿用的名詞可以不給時，寫了 `onlyIf` 就照 `onlyIf`。
 * - **欄位和 enum 值是帶 ID 的元素**（D358）：工具配發的 UUIDv7，引用存 ID（公式的 `{ field }`、enum 字面值），改名只改名詞。欄位的
 *   `key` 和名詞的 `key` 寫法相同，同一個名詞裡的重複不分大小寫（D374）；enum 只有一個傳輸值 `value`，任意不空的一行字串，去掉前後空白之後不能是空的（D370）。元素 ID 在這個
 *   名詞裡唯一（11 §2：欄位和 enum 值的唯一範圍是持有它的名詞；跨檔案的重複由 validate 報）。
 * - **單位**（D359、D367）：`integer`、`decimal`、`money` 選填的 `unit`，存成單位名稱 → 非零整數指數的物件，是正規的形式：不空、名稱是
 *   NFC、指數非零（`bedrock/expression` 的正規化，D366：bedrock 的格式只收存放的形式）。無量綱不寫 `unit`。boolean、enum 寫了 `unit`
 *   拒絕。幣別照舊在 money 的 `currency`，不放進 `unit`。
 * - **數值的值**（D369）：`min`、`max` 依數學上的值判斷是否在格點上；寫入時轉成正規形式（{@link normalizeStoredNounType}）。
 * - **時間、文字和集合**（D465、D466、D467）：duration、instant 的 `min`、`max` 寫 ISO 8601，照寫的存（RFC 沒有定 ISO 8601 的正規形式）。`set` 的 `of` 存
 *   enum 名詞的 ID：格式不對是 A 級；指到不存在、不是 enum 的名詞是 B 級的資料不一致（D472，{@link setOfIssue}）。集合的值是那個 enum 的值，引用存 enum 值的 ID，
 *   JSON Schema 和範例資料寫傳輸值 `value`。`of` 直接寫型別的集合（補格式組 2d）：文字、整數照值存；`ref` 的和 ref 欄位相同，存對方識別欄位的值，`list` 指錯也照 ref 欄位報（{@link refIssue}）。
 * - **識別欄位和 ref**（D467 (2)、D487）：list 的 `identity` 存欄位 ID，那個欄位的型別是 `text`、`integer` 或 `enum`：指到不存在的欄位是 A 級，
 *   指到其他型別的欄位是 B 級（`noun.identity_type`，D472）。ref 欄位
 *   `{ type: "ref", list }` 的 `list` 存 list 名詞的 ID：格式不對是 A 級；指到不存在、不是 list 或沒有識別欄位的名詞是 B 級的資料不一致（D472，
 *   {@link refIssue}）。ref 的值是對方識別欄位的值：存放時照那個欄位的寫法（enum 識別存 enum 值 ID），JSON Schema 和範例資料寫傳輸值。
 *
 * **寫入時拒絕**（11 §2〔推得：D250、D358〕，{@link validateNounType}）：型別的形狀不對（包括不認得的欄位、boolean 或 enum 寫了 `unit`）；
 * 欄位的 `key` 或 enum 的 `value` 在同一個名詞裡重複；元素 ID 重複或格式不對；單位不是正規的存放形式。`min` 大於 `max`、範圍不在 `scale` 的
 * 格點上、沒有文字同時符合 `pattern` 和 `maxLength`、enum 沒有值是型別定義自己矛盾，2026-12-18 D472 之後是 B 級：不擋寫入，validate 報 error（標成資料不一致，`grades.ts`）。純量本身的檢查（scale、幣別、格點、範圍、位數、單位名稱）交給 `bedrock/expression`：先把存放的形式換成
 * bedrock 的型別（名稱用 ID 衍生的名稱，D337、D343），再 `defineExpression`，診斷的位置換回存放的形式。
 *
 * **MCP 的 key 檢視**（{@link nounTypeFromKeyView}、{@link nounTypeKeyView}；11 §2〔推得：D342、D358、D367〕）：
 * - 欄位寫 `key`，enum 的值可以只寫字串；`unit` 接受物件（`{ "kg": -1 }`）或字串（`"1/kg"`、`"kg*m/s^2"`），輸出寫正規字串（不含幣別）。
 * - 整份取代時元素依 `id` 對應；沒有 `id` 時沿用同一個名詞裡同 `key`（欄位，ASCII 小寫比對，D374）或同 `value`（同一個 enum 的值，分大小寫）的元素的 ID；找不到時工具
 *   配發。明寫的 `id` 在這個名詞裡找不到時，只要是格式正確的小寫 UUIDv7、這個名詞裡沒有別的元素使用，就當成這個元素的 ID（D352 的規則，
 *   11 §2〔推得：D57、D352、D356〕）。同一次寫入重複明寫、或照 `key`、`value` 沿用的 ID 又被別的元素明寫時拒絕。
 * - 字串的文法不對、單位名稱不合法、指數不是非零整數時拒絕（11 §2〔推得：D250、D367〕）。
 * - list 的 `identity` 可以寫欄位的 `key` 或 ID，存欄位 ID；ref 的 `list` 和集合的 `of` 一樣可以寫名詞的 `key`、`tmp:` 代號或 ID（`batch.ts` 換成 ID，D467）。
 *   輸出照存放的寫 ID。
 * - `onlyIf`（D509）可以寫欄位的 `key` 和 enum 的傳輸值，或 ID；輸出寫 `key` 和傳輸值。看的欄位沿用 enum 名詞時，值在整批套用之後才換（{@link resolveOnlyIfValues}）。
 */

export type StoredEnumValue = Readonly<{ id: string; value: string; title?: string }>
/** 同一筆的哪個 enum 欄位（欄位 ID）是哪些值（enum 值 ID）時才有這個欄位（D509）；剛好一個 key。 */
export type StoredOnlyIf = Readonly<Record<string, readonly string[]>>
/** 可以不給（D498 (1)）：名詞、list 的欄位和公式的型別都可以寫 `optional`；`onlyIf`（D509）只有欄位的型別可以寫，兩個不會同時有。 */
export type StoredOptional = Readonly<{ optional?: true; onlyIf?: StoredOnlyIf }>
export type StoredNumericType = Readonly<{ type: 'integer' | 'decimal' | 'money'; scale?: number; currency?: string; min?: string; max?: string; unit?: ExpressionUnit }> & StoredOptional
export type StoredEnumType = Readonly<{ type: 'enum'; values: readonly StoredEnumValue[] }> & StoredOptional
/** 時間（D465）：duration 的 `scale` 預設 0；`min`、`max` 是 ISO 8601。 */
export type StoredTimeType = (Readonly<{ type: 'duration'; scale?: number; min?: string; max?: string }> | Readonly<{ type: 'instant'; min?: string; max?: string }>) & StoredOptional
/** 一行文字（D467 (1)）；`pattern` 是整段文字要符合的樣式（D497）。 */
export type StoredTextType = Readonly<{ type: 'text'; maxLength?: number; pattern?: string }> & StoredOptional
/** 集合直接寫的每一個值的型別（補格式組 2d）；ref 的值是對方一筆的識別值。 */
export type StoredSetElement = Readonly<{ type: 'text'; maxLength?: number; pattern?: string }> | Readonly<{ type: 'integer'; min?: string; max?: string; unit?: ExpressionUnit }> | Readonly<{ type: 'ref'; list: string }>
/** 集合：`of` 是 enum 名詞的 ID（D466），或每一個值的型別（這時可以有 `maxItems`，補格式組 2d）。 */
export type StoredSetType = (Readonly<{ type: 'set'; of: string; maxItems?: undefined }> | Readonly<{ type: 'set'; of: StoredSetElement; maxItems?: number }>) & StoredOptional
export type StoredBooleanType = Readonly<{ type: 'boolean' }> & StoredOptional
export type StoredScalarType = StoredBooleanType | StoredNumericType | StoredEnumType | StoredTimeType | StoredTextType | StoredSetType
/** ref（D467 (2)）：list 的欄位指到另一個 list 名詞（`list` 是名詞 ID），值是對方一筆的識別值。 */
export type StoredRefType = Readonly<{ type: 'ref'; list: string }> & StoredOptional
/** 一筆資料（D498 (3)）：欄位可以是純量、另一筆或裡面的清單；在 list 的一筆裡面時也可以是 ref。 */
export type StoredRecordType = Readonly<{ type: 'record'; fields: readonly StoredField[] }> & StoredOptional
/** 一個值的型別：純量，或一筆資料。 */
export type StoredValueType = StoredScalarType | StoredRecordType
/** 欄位的型別（`{ noun }` 已經換成實際的型別，{@link resolveNounTypes}）。 */
export type StoredFieldType = StoredNounType | StoredRefType
export type StoredField = Readonly<{ id: string; key: string; title?: string; type: StoredFieldType }>
/** list（D306、D467）：`identity` 是識別欄位的 ID（選填）。`ordered` 是順序有意義：每一筆才有位置，兩份比相不相同時也看順序（11 §2「順序和相同」）。`optional` 只有欄位裡的清單（D508）可以寫，list 名詞一定有值。 */
export type StoredListType = Readonly<{ type: 'list'; fields: readonly StoredField[]; maxItems?: number; identity?: string; ordered?: true }> & StoredOptional
export type StoredNounType = StoredValueType | StoredListType

/** 欄位的 `key`（和名詞的 `key` 寫法相同，D358）。 */
const FIELD_KEY_PATTERN = /^[a-z][A-Za-z0-9]*$/u
const MAX_FIELD_KEY_LENGTH = 64
/** 換行字元（11 §2「一行」的定義）。 */
const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/u
/** 一個名詞最多幾個欄位、一個 enum 最多幾個值（實作的上限，不是規格）。 */
export const MAX_NOUN_FIELDS = 200
export const MAX_ENUM_VALUES = 1000
/** `record` 和裡面的清單合起來最多幾層（list 名詞自己不算）；沿用的名詞換成實際的型別之後也照這個上限（實作的上限，不是規格）。 */
export const MAX_RECORD_DEPTH = 16
/** 沿用的名詞換成實際的型別之後，一個名詞最多幾個欄位（實作的上限）。 */
export const MAX_RESOLVED_FIELDS = 1000

const SCALAR_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
	boolean: Object.freeze(['type', 'optional', 'onlyIf']),
	integer: Object.freeze(['type', 'min', 'max', 'unit', 'optional', 'onlyIf']),
	decimal: Object.freeze(['type', 'scale', 'min', 'max', 'unit', 'optional', 'onlyIf']),
	money: Object.freeze(['type', 'currency', 'scale', 'min', 'max', 'unit', 'optional', 'onlyIf']),
	enum: Object.freeze(['type', 'values', 'optional', 'onlyIf']),
	duration: Object.freeze(['type', 'scale', 'min', 'max', 'optional', 'onlyIf']),
	instant: Object.freeze(['type', 'min', 'max', 'optional', 'onlyIf']),
	text: Object.freeze(['type', 'maxLength', 'pattern', 'optional', 'onlyIf']),
	set: Object.freeze(['type', 'of', 'maxItems', 'optional', 'onlyIf']),
})

/** 集合直接寫的元素型別能有的欄位；`optional`、`onlyIf` 寫在集合上。 */
const SET_ELEMENT_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
	integer: Object.freeze(['type', 'min', 'max', 'unit']),
	text: Object.freeze(['type', 'maxLength', 'pattern']),
	ref: Object.freeze(['type', 'list']),
})

const RECORD_FIELDS: readonly string[] = Object.freeze(['type', 'fields', 'optional', 'onlyIf'])

/** 純量型別的種類（訊息用）。 */
const SCALAR_KINDS = 'boolean | integer | decimal | money | enum | duration | instant | text | set'

/**
 * 集合的值域：enum 名詞的 ID → 它的 enum 值（不存在、不是 enum 名詞時是 undefined）。換成 bedrock 的型別時用（{@link toBedrockType}）；只檢查型別本身
 * （{@link validateNounType}）時不看別的名詞。
 */
export type SetUniverse = (enumNoun: string) => readonly StoredEnumValue[] | undefined
const LIST_FIELDS: readonly string[] = Object.freeze(['type', 'fields', 'maxItems', 'identity', 'ordered'])
const INNER_LIST_FIELDS: readonly string[] = Object.freeze([...LIST_FIELDS, 'optional', 'onlyIf'])

/** 識別欄位可以用的型別（D467 (2)）。 */
const IDENTITY_KINDS: ReadonlySet<string> = new Set(['text', 'integer', 'enum'])

/**
 * ref 指到的 list 名詞（D467 (2)）：名詞 ID → 它的型別（list 名詞）和 `key`；不存在、不是 list 名詞時是 undefined。換成 bedrock 的型別時用。
 */
export type ListLookup = (listNoun: string) => Readonly<{ key?: string; type: StoredListType }> | undefined

/**
 * ref 欄位換成 bedrock 的型別的方式（{@link toBedrockType}）：
 * - `{ names }`：保留成 ref，對方的名稱由 `names` 給（編譯整組定義時，對方也是定義裡的名詞）。
 * - `{ identity }`：換成對方識別欄位的型別（只檢查一個名詞的值時，對方不在定義裡）；`self` 是這個名詞在定義裡的名稱，指向自己的 ref 保留成 ref。
 * - 查不到對方時換成 `text`（型別本身的檢查不看別的名詞；validate 另外報 ref 指錯，{@link refIssue}）。
 */
export type RefConversion = Readonly<{ names: (listNoun: string) => string }> | Readonly<{ identity: ListLookup; self?: Readonly<{ id: string; name: string }> }>

/** 只檢查型別本身時：ref 換成 `text`。 */
const PLACEHOLDER_REFS: RefConversion = Object.freeze({ identity: () => undefined })

/** `onlyIf` 看的欄位不是 enum，或值不是它沿用的 enum 名詞的值（B 級，D472、D509）。 */
export const NOUN_ONLY_IF = 'noun.only_if'

/** `loosen` 指到的欄位不存在，或是識別欄位（B 級，D472）。 */
export const NOUN_LOOSEN = 'noun.loosen'

/** 寫入時拒絕的診斷碼（設計第三版 §3.9 的 `semantic.noun_type_invalid`）。 */
export const NOUN_TYPE_INVALID = 'semantic.noun_type_invalid'
/** list 的 `identity` 指到的欄位不是 text、integer、enum（B 級，D472）。 */
export const NOUN_IDENTITY_TYPE = 'noun.identity_type'

/** 一個名詞的元素：欄位（`record` 裡面的也是）、enum 值（欄位裡的也是），以及它在存放形式裡的位置。`field` 是它所在的欄位（最外層的欄位、名詞自己的 enum 值沒有）。沿用別的名詞的欄位（`{ noun }`）裡面的元素是那個名詞的，不列。 */
export type NounTypeElement = Readonly<{ id: string; kind: 'field' | 'enumValue'; path: string; key?: string; value?: string; field?: string }>

/** 比對用的欄位 `key`：ASCII 小寫（D374，和名稱空間的 D341 相同）。enum 的 `value` 是資料，分大小寫。 */
export function asciiLower(key: string): string {
	return key.replace(/[A-Z]/gu, letter => letter.toLowerCase())
}

export function isFieldKey(value: unknown): value is string {
	return typeof value === 'string' && value.length <= MAX_FIELD_KEY_LENGTH && FIELD_KEY_PATTERN.test(value)
}

/** enum 的傳輸值（D358、D370）：不空的一行字串，去掉前後空白之後不能是空的。 */
export function isEnumTransportValue(value: unknown): value is string {
	return typeof value === 'string' && value.trim() !== '' && !LINE_BREAK.test(value)
}

/** 存放的單位要是正規形式（不空、名稱是 NFC、指數非零，D359、D366）；不合法時回傳原因。 */
export function storedUnitIssue(value: unknown): string | undefined {
	if (!isRecord(value) || Object.keys(value).length === 0) return 'unit is an object of unit names to nonzero integer exponents, such as { "kg": -1 }; leave it out when the value has no unit (11 §2, D359)'
	const parsed = normalizeExpressionUnit(value)
	if (!parsed.ok) return `${parsed.message} (11 §2, D359, D370)`
	const unit = parsed.unit ?? {}
	const keys = Object.keys(value)
	if (keys.length !== Object.keys(unit).length || keys.some(name => unit[name] !== value[name]))
		return 'unit is stored in its normal form: names in Unicode NFC, each name once, exponents nonzero (11 §2, D359, D367)'
	return undefined
}

/**
 * 檢查存放的名詞型別（`path` 是 `type` 欄位的 JSON pointer）。回傳的診斷是空的就通過。先做元素和結構的檢查，通過之後才交給
 * `bedrock/expression` 檢查純量本身。`scope` 是 `'storage'` 時只檢查 A 級（寫入時拒絕的），型別定義自己矛盾的 B 級不列（`grades.ts`，D472）。
 */
export function validateNounType(value: unknown, path = '/type', scope: CheckScope = 'all'): readonly Diagnostic[] {
	const issues: Diagnostic[] = []
	// 型別定義自己矛盾（B 級，D472）：enum 沒有值（位置是那個型別），以及 bedrock 的 `RANGE_INVALID`、`SCALE_MISMATCH`。
	const contradictions: Diagnostic[] = []
	const emptyEnums = new Set<string>()
	const ids = new Map<string, string>()
	const claim = (id: unknown, at: string) => {
		if (!isUuidV7(id)) {
			issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, 'id'), message: 'An element of a noun type (a list field or an enum value) has id, a lowercase UUIDv7 the tool assigns (D57, D358).' })
			return
		}
		const first = ids.get(id)
		if (first !== undefined) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, 'id'), message: `${id} is also the ID of the element at ${first}; element IDs are unique in a noun (11 §2, D358).` })
		else ids.set(id, at)
	}
	if (!isRecord(value)) return [{ code: NOUN_TYPE_INVALID, path, message: 'type is an object such as { "type": "integer", "min": "0" } (11 §2).' }]
	const checkFields = (fields: unknown, at: string, owner: 'list' | 'record', inList: boolean, depth: number): void => {
		if (!Array.isArray(fields) || fields.length === 0) issues.push({ code: NOUN_TYPE_INVALID, path: at, message: `A ${owner} type has fields: a list of at least one { key, title?, type } (11 §2).` })
		else if (fields.length > MAX_NOUN_FIELDS) issues.push({ code: NOUN_TYPE_INVALID, path: at, message: `A ${owner} type has at most ${MAX_NOUN_FIELDS} fields.` })
		else {
			const keys = new Map<string, number>()
			for (const [index, field] of fields.entries()) {
				const fieldAt = jsonPointer(at, index)
				if (!isRecord(field)) {
					issues.push({ code: NOUN_TYPE_INVALID, path: fieldAt, message: 'A field is { id, key, title?, type } (11 §2, D358).' })
					continue
				}
				for (const key of Object.keys(field)) if (!['id', 'key', 'title', 'type'].includes(key)) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(fieldAt, key), message: `${key} is not a field of a ${owner} field; it has id, key, title and type (11 §2).` })
				claim(field.id, fieldAt)
				if (!isFieldKey(field.key)) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(fieldAt, 'key'), message: `key is camelCase starting with a lowercase letter, ASCII letters and digits only, at most ${MAX_FIELD_KEY_LENGTH} characters, like a noun key (D358).` })
				else if (keys.has(asciiLower(field.key))) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(fieldAt, 'key'), message: `The key ${field.key} is also the key of field ${keys.get(asciiLower(field.key))}, ignoring letter case; field keys are unique in a noun ignoring case, so orderId and orderID cannot both be fields (11 §2, D374).` })
				else keys.set(asciiLower(field.key), index)
				title(field, fieldAt, issues)
				fieldType(field.type, jsonPointer(fieldAt, 'type'), inList, depth)
			}
			conditions(fields, at, issues, contradictions)
		}
	}
	const recordType = (record: Readonly<Record<string, unknown>>, at: string, inList: boolean, depth: number, field: boolean): void => {
		for (const key of Object.keys(record)) if (!RECORD_FIELDS.includes(key)) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, key), message: `${key} is not a field of a record type; it has fields and optional (11 §2, D498).` })
		optionalFlag(record, at, issues, field)
		if (depth > MAX_RECORD_DEPTH) issues.push({ code: NOUN_TYPE_INVALID, path: at, message: DEEP_NESTING })
		else checkFields(record.fields, jsonPointer(at, 'fields'), 'record', inList, depth)
	}
	// 清單的欄位和識別欄位；`depth` 是清單自己的那一層（list 名詞是 0）。
	const listFields = (list: Readonly<Record<string, unknown>>, at: string, depth: number): void => {
		const fields = list.fields
		if (Object.hasOwn(list, 'ordered') && list.ordered !== true) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, 'ordered'), message: 'ordered is true when the order of the items means something; leave it out otherwise (11 §2, D498).' })
		checkFields(fields, jsonPointer(at, 'fields'), 'list', true, depth)
		if (Array.isArray(fields) && fields.length > 0 && fields.length <= MAX_NOUN_FIELDS && Object.hasOwn(list, 'identity')) identity(list.identity, fields, jsonPointer(at, 'identity'), issues, contradictions)
	}
	const innerListType = (list: Readonly<Record<string, unknown>>, at: string, depth: number): void => {
		for (const key of Object.keys(list)) if (!INNER_LIST_FIELDS.includes(key)) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, key), message: `${key} is not a field of a list inside a record or an item; it has fields, maxItems, identity, ordered, and optional or onlyIf (11 §2, D498, D508, D509).` })
		optionalFlag(list, at, issues, true)
		if (depth > MAX_RECORD_DEPTH) issues.push({ code: NOUN_TYPE_INVALID, path: at, message: DEEP_NESTING })
		else listFields(list, at, depth)
	}
	const fieldType = (type: unknown, at: string, inList: boolean, depth: number): void => {
		if (isRecord(type) && Object.hasOwn(type, 'noun')) {
			for (const key of Object.keys(type)) if (key !== 'noun' && key !== 'optional' && key !== 'onlyIf' && key !== 'loosen') issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, key), message: 'A field that takes the type of a noun is { noun: <noun ID> }, with optional: true when the field may be left out, or onlyIf when another field decides (11 §2, D485, D498, D509).' })
			optionalFlag(type, at, issues, true)
			if (Object.hasOwn(type, 'loosen')) loosenShape(type.loosen, jsonPointer(at, 'loosen'), issues)
			if (!isUuidV7(type.noun)) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, 'noun'), message: 'noun is the internal ID (a lowercase UUIDv7) of the noun whose type the field takes (11 §2, D324, D498, D508).' })
		}
		else if (isRecord(type) && type.type === 'record') recordType(type, at, inList, depth + 1, true)
		else if (isRecord(type) && type.type === 'list') innerListType(type, at, depth + 1)
		else if (isRecord(type) && type.type === 'ref') {
			if (inList) refType(type, at, issues)
			else issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, 'type'), message: 'A ref is the type of a field inside an item of a list noun, not of a field of a record noun or formula (11 §2, D467, D498).' })
		}
		else scalar(type, at, issues, claim, emptyEnums, true)
	}
	// 名詞自己的型別由另一個名詞放寬而來（11 §2「`loosen`」）：實際的型別要讀那個名詞才知道（{@link resolveNounTypes}），這裡只看寫法。
	if (Object.hasOwn(value, 'noun')) {
		for (const key of Object.keys(value)) if (key !== 'noun' && key !== 'loosen') issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(path, key), message: `${key} does not go with noun: a noun whose type is a looser form of another noun's is { noun: <noun ID>, loosen: [<field path>, …] } (11 §2).` })
		if (!isUuidV7(value.noun)) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(path, 'noun'), message: 'noun is the internal ID (a lowercase UUIDv7) of the noun whose type is loosened (11 §2, D324).' })
		if (Object.hasOwn(value, 'loosen')) loosenShape(value.loosen, jsonPointer(path, 'loosen'), issues)
		else issues.push({ code: NOUN_TYPE_INVALID, path, message: 'A noun does not take the whole type of another noun: use that noun itself, or write loosen with the fields that may be left out here (11 §2).' })
		return issues
	}
	if (value.type === 'list') {
		for (const key of Object.keys(value)) if (!LIST_FIELDS.includes(key)) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(path, key), message: key === 'optional' ? 'A list always has a value, an empty list when there is nothing; optional goes on a scalar or record noun, or on a field (11 §2, D498).' : `${key} is not a field of a list type; it has fields and maxItems (11 §2).` })
		listFields(value, path, 0)
	}
	else if (value.type === 'record') recordType(value, path, false, 1, false)
	else if (isRecord(value) && value.type === 'ref') issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(path, 'type'), message: 'A ref is the type of a field of a list noun, not of a noun (11 §2, D467).' })
	else scalar(value, path, issues, claim, emptyEnums)
	for (const at of emptyEnums) contradictions.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, 'values'), message: 'An enum has values: a list of at least one { value, title? } (11 §2).' })
	const result = (list: readonly Diagnostic[]) => checksConsistency(scope) ? [...list, ...contradictions] : list
	if (issues.length > 0) return result(issues)
	// 純量本身（scale、幣別、格點、範圍、位數、單位名稱）交給 bedrock（D326 的 core），診斷換回存放的位置。enum 沒有值時 bedrock 在那個型別上報
	// `SHAPE_INVALID`，已經算在上面的矛盾裡，不重複列。
	// 集合只檢查型別本身：值域換成一個佔位的值，`of` 指到的名詞由 validate 檢查（{@link setOfIssue}）。
	const defined = defineExpression({ nouns: { [NOUN_NAME]: { type: toBedrockType(value as StoredNounType, 'id', PLACEHOLDER_UNIVERSE, PLACEHOLDER_REFS) } } })
	for (const diagnostic of defined.diagnostics) {
		const at = storedTypePath(value as StoredNounType, path, diagnostic.path.slice(3))
		if (diagnostic.code === 'SHAPE_INVALID' && emptyEnums.has(at)) continue
		const issue = { code: NOUN_TYPE_INVALID, path: at, message: `${diagnostic.code}: ${compiledNamesToIds(diagnostic.message)} (11 §2).` }
		// 型別定義自己矛盾（`min` 大於 `max`、範圍不在 `scale` 的格點上）是 B 級：不擋寫入，validate 報 error（11 §2、D472）。
		;(TYPE_CONTRADICTIONS.has(diagnostic.code) ? contradictions : issues).push(issue)
	}
	return result(issues)
}

const DEEP_NESTING = `Records and the lists inside them are nested more than ${MAX_RECORD_DEPTH} deep.`

/** 單獨檢查名詞型別時 bedrock 定義裡的名詞名稱。 */
const NOUN_NAME = 'noun'

/** 只檢查型別本身時集合的值域：一個以 `of` 為 ID 的佔位值。 */
const PLACEHOLDER_UNIVERSE: SetUniverse = enumNoun => [{ id: enumNoun, value: enumNoun }]

/**
 * bedrock 的型別檢查裡屬於「型別定義自己矛盾」的診斷碼（11 §2〔共識：D472〕）：`min` 大於 `max`、沒有文字同時符合 `pattern` 和 `maxLength`（`RANGE_INVALID`）、範圍的端點不在 `scale` 的格點上
 * （`SCALE_MISMATCH`，型別本身只有範圍的端點會報）。其他（數值寫錯、scale 不合法、單位名稱不合法、位數超過上限）是 A 級的形狀或字面值。
 */
const TYPE_CONTRADICTIONS: ReadonlySet<string> = new Set(['RANGE_INVALID', 'SCALE_MISMATCH'])

/** ref 欄位的型別（D467 (2)）：`{ type: "ref", list: <list 名詞的 ID> }`。指到的名詞由 validate 檢查（{@link refIssue}）。 */
function refType(value: Readonly<Record<string, unknown>>, path: string, issues: Diagnostic[]): void {
	optionalFlag(value, path, issues, true)
	for (const key of Object.keys(value)) if (key !== 'type' && key !== 'list' && key !== 'optional' && key !== 'onlyIf') issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(path, key), message: `${key} is not a field of a ref type; a ref is { "type": "ref", "list": <the ID of a list noun> } (11 §2, D467).` })
	if (!isUuidV7(value.list)) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(path, 'list'), message: 'A ref is { "type": "ref", "list": <the ID of a list noun with an identity> }; its value is the identity of an item of that list (11 §2, D467).' })
}

/** `optional`（D498 (1)）只收 true：必填就不寫。`onlyIf`（D509）只有欄位的型別（`field`）可以寫，而且不能和 `optional` 一起；它的內容要看同一筆的欄位（{@link conditions}）。 */
function optionalFlag(value: Readonly<Record<string, unknown>>, path: string, issues: Diagnostic[], field: boolean): void {
	if (Object.hasOwn(value, 'optional') && value.optional !== true) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(path, 'optional'), message: 'optional is true, or left out when the value is always given (11 §2, D498).' })
	if (!Object.hasOwn(value, 'onlyIf')) return
	if (!field) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(path, 'onlyIf'), message: 'onlyIf goes on the type of a field of a list or a record, and looks at another field of the same item or record; a noun or a formula has no other field to look at (11 §2, D509).' })
	else if (Object.hasOwn(value, 'optional')) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(path, 'onlyIf'), message: 'Write optional or onlyIf, not both: onlyIf already says when the field is given (required) and when it is not (11 §2, D509).' })
}

/** `loosen` 的寫法：至少一條欄位 ID 的路徑，不重複。欄位在不在要讀沿用的名詞才知道（B 級，{@link loosenIssues}）。 */
function loosenShape(value: unknown, path: string, issues: Diagnostic[]): void {
	if (!Array.isArray(value) || value.length === 0) {
		issues.push({ code: NOUN_TYPE_INVALID, path, message: 'loosen lists the fields that may be left out here, as paths from the noun down, such as ["infeasible.why"]; at least one (11 §2).' })
		return
	}
	const seen = new Set<string>()
	for (const [index, item] of value.entries()) {
		if (!Array.isArray(item) || item.length === 0 || !item.every(isUuidV7)) {
			issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(path, index), message: 'A field of loosen is stored as the IDs of the fields from the noun down (D323); write_semantic_nodes takes keys joined with dots, such as "infeasible.why", in the type of a noun (11 §2).' })
			continue
		}
		const key = item.join('.')
		if (seen.has(key)) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(path, index), message: 'loosen names each field once (11 §2).' })
		seen.add(key)
	}
}

const isOnlyIfShape = (value: unknown): value is StoredOnlyIf => isRecord(value) && Object.keys(value).length === 1 && Object.values(value).every(values => Array.isArray(values) && values.length > 0 && values.every(item => typeof item === 'string'))

/** 一份欄位的 `onlyIf`（D509）：形狀、看的欄位在不在同一筆裡、值是不是它直接寫的 enum 的值、有沒有繞回自己。看的欄位不是 enum 是 B 級；沿用名詞的欄位由 validate 看（{@link onlyIfIssues}）。 */
function conditions(fields: readonly unknown[], path: string, issues: Diagnostic[], contradictions: Diagnostic[]): void {
	const owners = new Map<string, string>()
	const found = fields.flatMap((field, index) => isRecord(field) && isRecord(field.type) && Object.hasOwn(field.type, 'onlyIf')
		? [{ field, value: field.type.onlyIf, at: jsonPointer(jsonPointer(jsonPointer(path, index), 'type'), 'onlyIf') }]
		: [])
	for (const { field, value, at } of found) {
		if (!isOnlyIfShape(value)) {
			issues.push({ code: NOUN_TYPE_INVALID, path: at, message: 'onlyIf is { <one enum field of the same item or record>: [<its values that give this field>] }, with exactly one field and at least one value (11 §2, D509).' })
			continue
		}
		const [key, values] = Object.entries(value)[0]!
		const governor = fields.find(item => isRecord(item) && item.id === key)
		if (!isUuidV7(key) || !isRecord(governor)) {
			issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, key), message: `onlyIf names ${JSON.stringify(key)}, which is not a field of the same item or record; the fields are ${fields.flatMap(item => isRecord(item) ? [String(item.key)] : []).join(', ')} (11 §2, D509).` })
			continue
		}
		if (typeof field.id === 'string') owners.set(field.id, key)
		if (new Set(values).size !== values.length) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, key), message: 'onlyIf names each value once (11 §2, D509).' })
		if (!isRecord(governor.type)) continue
		if (Object.hasOwn(governor.type, 'noun')) {
			for (const [index, item] of values.entries()) if (!isUuidV7(item)) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(jsonPointer(at, key), index), message: `${JSON.stringify(item)} is not a value of the noun ${String(governor.type.noun)}, whose type the field ${String(governor.key)} takes; onlyIf names values of that enum, which the noun lists (11 §2, D358, D509).` })
			continue
		}
		if (governor.type.type !== 'enum') {
			contradictions.push({ code: NOUN_ONLY_IF, path: jsonPointer(at, key), message: `onlyIf looks at the field ${String(governor.key)}, whose type is ${String(governor.type.type)}; it looks at an enum field, so until it is fixed the field ${String(field.key)} is treated as optional (11 §2, D472, D509).` })
			continue
		}
		const declared = Array.isArray(governor.type.values) ? governor.type.values.filter(isRecord) : []
		for (const [index, item] of values.entries()) {
			if (!declared.some(entry => entry.id === item)) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(jsonPointer(at, key), index), message: `${JSON.stringify(item)} is not a value of the field ${String(governor.key)}; its values are ${declared.map(entry => String(entry.value)).join(', ') || '(none)'} (11 §2, D509).` })
		}
	}
	for (const { field, at } of found) {
		// 沿著看的欄位走；每個欄位最多看一個，走過的步數不會超過欄位數。
		let next = typeof field.id === 'string' ? owners.get(field.id) : undefined
		for (let steps = 0; next !== undefined && next !== field.id && steps < owners.size; steps++) next = owners.get(next)
		if (next !== undefined && next === field.id) issues.push({ code: NOUN_TYPE_INVALID, path: at, message: `Whether the field ${String(field.key)} is given depends on itself: following onlyIf leads back to it (11 §2, D509).` })
	}
}

/** 一個欄位的 `onlyIf` 看的欄位和值；看的欄位不是 enum、或值不是它的（B 級）時是 undefined。`fields` 是同一筆的欄位（`{ noun }` 已經換成實際的型別）。 */
export function onlyIfOf(type: Readonly<{ onlyIf?: StoredOnlyIf }>, fields: readonly StoredField[]): Readonly<{ field: StoredField; values: readonly StoredEnumValue[] }> | undefined {
	const entry = type.onlyIf && Object.entries(type.onlyIf)[0]
	const field = entry && fields.find(item => item.id === entry[0])
	if (!entry || field?.type.type !== 'enum') return undefined
	const { values } = field.type
	const chosen = entry[1].flatMap(id => values.filter(value => value.id === id))
	return chosen.length === entry[1].length ? { field, values: chosen } : undefined
}

/** 這個值可能沒有：寫了 `optional`（D498），或有 `onlyIf`（D509）。 */
export function mayLack(type: StoredOptional | undefined): boolean {
	return type?.optional === true || type?.onlyIf !== undefined
}

/** `onlyIf` 的條件寫成文字：`kind is PERCENT or FIXED`。 */
export function onlyIfText({ field, values }: Readonly<{ field: StoredField; values: readonly StoredEnumValue[] }>): string {
	return `${field.key} is ${values.map(value => value.value).join(' or ')}`
}

/** 沿用名詞的 enum 欄位被 `onlyIf` 看、但那個名詞不是 enum 或沒有那個值（`noun.only_if`，B 級）：在存放形式裡的位置和說明。直接寫的欄位寫入時已經看過。 */
export function onlyIfIssues(stored: unknown, noun: (id: string) => StoredNounType | undefined, path: string): readonly Readonly<{ path: string; message: string }>[] {
	if (!isRecord(stored) || (stored.type !== 'list' && stored.type !== 'record') || !Array.isArray(stored.fields)) return []
	const fields = stored.fields as readonly Readonly<{ id: string; key: string; type: Readonly<Record<string, unknown>> }>[]
	return fields.flatMap((field, index) => {
		const at = `${path}/fields/${index}/type`
		const inside = onlyIfIssues(field.type, noun, at)
		const [key, values] = isOnlyIfShape(field.type.onlyIf) ? Object.entries(field.type.onlyIf)[0]! : []
		const governor = fields.find(item => item.id === key)
		if (!governor || !values || typeof governor.type.noun !== 'string') return inside
		const type = noun(governor.type.noun)
		// 沒有型別的名詞另外報（`noun.field_noun_*`）。
		if (!type) return inside
		const tail = `until it is fixed the field ${field.key} is treated as optional (11 §2, D472, D509).`
		if (type.type !== 'enum') return [...inside, { path: `${at}/onlyIf/${key}`, message: `onlyIf looks at the field ${governor.key}, which takes the type of a noun that is ${type.type}, not enum; ${tail}` }]
		const missing = values.filter(value => !type.values.some(item => item.id === value))
		return missing.length === 0 ? inside : [...inside, { path: `${at}/onlyIf/${key}`, message: `onlyIf names ${missing.join(', ')}, not a value of the enum noun ${governor.type.noun} that the field ${governor.key} takes its type from; its values are ${type.values.map(item => item.value).join(', ') || '(none)'}; ${tail}` }]
	})
}

/**
 * 識別欄位（D467 (2)）：這個 list 的一個欄位的 ID，那個欄位的型別是 text、integer 或 enum。指到不存在的欄位是 A 級（引用同一個資源裡不存在的元素）；
 * 指到其他型別的欄位是型別錯誤，B 級（D472，{@link NOUN_IDENTITY_TYPE}）：寫得進去，validate 報 error，這個 list 當成沒有識別欄位。
 */
function identity(value: unknown, fields: readonly unknown[], path: string, issues: Diagnostic[], contradictions: Diagnostic[]): void {
	const field = fields.find(item => isRecord(item) && item.id === value)
	if (!isUuidV7(value) || !isRecord(field)) {
		issues.push({ code: NOUN_TYPE_INVALID, path, message: 'identity is the ID of a field of this list; that field\'s values are unique in the list (11 §2, D467).' })
		return
	}
	// 每一筆都要認得出來（D498 (1)，A 級）。
	if (isRecord(field.type) && Object.hasOwn(field.type, 'optional')) issues.push({ code: NOUN_TYPE_INVALID, path, message: `identity names the field ${String(field.key)}, which is optional; every item is recognized by its identity, so an identity field always has a value: leave optional out of it, or name another field (11 §2, D498).` })
	if (isRecord(field.type) && Object.hasOwn(field.type, 'onlyIf')) issues.push({ code: NOUN_TYPE_INVALID, path, message: `identity names the field ${String(field.key)}, which has onlyIf; every item is recognized by its identity, so an identity field always has a value (11 §2, D467, D509).` })
	// 沿用名詞的型別（`{ noun }`）要看那個名詞才知道，由 validate 檢查（{@link identityTypeIssue}）。
	if (isRecord(field.type) && Object.hasOwn(field.type, 'noun')) return
	const kind = isRecord(field.type) ? String(field.type.type) : undefined
	if (kind === undefined || !IDENTITY_KINDS.has(kind)) contradictions.push({ code: NOUN_IDENTITY_TYPE, path, message: `identity names the field ${String(field.key)}, whose type is ${kind ?? 'not valid'}; an identity field is text, integer or enum, so the list has no identity until it is fixed, and refs to it are reported as noun.ref_kind (11 §2, D467, D472).` })
}

function title(element: Readonly<Record<string, unknown>>, at: string, issues: Diagnostic[]): void {
	if (!Object.hasOwn(element, 'title')) return
	if (typeof element.title !== 'string' || element.title.trim() === '' || LINE_BREAK.test(element.title))
		issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, 'title'), message: 'title is one line of text that is not empty; leave it out when there is none.' })
}

function scalar(value: unknown, path: string, issues: Diagnostic[], claim: (id: unknown, at: string) => void, emptyEnums: Set<string>, field = false): void {
	if (!isRecord(value) || typeof value.type !== 'string' || !Object.hasOwn(SCALAR_FIELDS, value.type)) {
		issues.push({ code: NOUN_TYPE_INVALID, path: isRecord(value) ? jsonPointer(path, 'type') : path, message: `A type is { "type": ${SCALAR_KINDS} } (a noun may also be a record or a list of fields) (11 §2).` })
		return
	}
	const allowed = SCALAR_FIELDS[value.type]!
	optionalFlag(value, path, issues, field)
	for (const key of Object.keys(value)) {
		if (allowed.includes(key)) continue
		issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(path, key), message: key === 'unit' ? `A ${value.type} has no unit; only integer, decimal and money carry a unit (11 §2, D359).` : `${key} is not a field of a ${value.type} type (11 §2).` })
	}
	numericSettings(value, path, issues, allowed)
	if (value.type === 'set') setShape(value, path, issues)
	if (value.type !== 'enum') return
	enumShape(value, path, issues, claim, emptyEnums)
}

/** 單位和範圍的寫法。 */
function numericSettings(value: Readonly<Record<string, unknown>>, path: string, issues: Diagnostic[], allowed: readonly string[]): void {
	if (Object.hasOwn(value, 'unit') && allowed.includes('unit')) {
		const problem = storedUnitIssue(value.unit)
		if (problem) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(path, 'unit'), message: `${problem}.` })
	}
	for (const bound of ['min', 'max']) {
		if (!Object.hasOwn(value, bound) || !allowed.includes(bound) || typeof value[bound] === 'string') continue
		const example = value.type === 'duration' ? 'an ISO 8601 duration such as "PT1S" or "P30D" (11 §2, D465)' : value.type === 'instant' ? 'an ISO 8601 UTC instant such as "2026-01-01T00:00:00Z" (11 §2, D465)' : 'a decimal string such as "0" or "12.50" (11 §2, D369)'
		issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(path, bound), message: `${bound} is ${example}.` })
	}
}

/** 集合的 `of`：enum 名詞的 ID（D466），或每一個值的型別（補格式組 2d）；後者才有 `maxItems`。 */
function setShape(value: Readonly<Record<string, unknown>>, path: string, issues: Diagnostic[]): void {
	const { of } = value
	if (isUuidV7(of)) {
		if (Object.hasOwn(value, 'maxItems')) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(path, 'maxItems'), message: 'A set of the values of an enum noun never holds more than that enum has, so it takes no maxItems; maxItems goes on a set of text, integer or ref (11 §2, D466).' })
		return
	}
	const at = jsonPointer(path, 'of')
	if (!isRecord(of) || typeof of.type !== 'string' || !Object.hasOwn(SET_ELEMENT_FIELDS, of.type)) {
		issues.push({ code: NOUN_TYPE_INVALID, path: at, message: 'The of of a set is the ID of an enum noun, or the type of each value: { "type": "text", maxLength?, pattern? }, { "type": "integer", min?, max?, unit? } or { "type": "ref", "list": <the ID of a list noun with an identity> } (11 §2, D466).' })
		return
	}
	const allowed = SET_ELEMENT_FIELDS[of.type]!
	for (const key of Object.keys(of)) if (!allowed.includes(key)) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, key), message: key === 'optional' || key === 'onlyIf' ? `${key} goes on the set, not on its of: every value in a set is there (11 §2, D466, D498).` : `${key} is not a field of the ${of.type} in a set; it has ${allowed.join(', ')} (11 §2).` })
	numericSettings(of, at, issues, allowed)
	if (of.type === 'ref' && !isUuidV7(of.list)) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, 'list'), message: 'A set of refs is { "type": "set", "of": { "type": "ref", "list": <the ID of a list noun with an identity> } }; its values are identities of items of that list (11 §2, D466, D467).' })
}

function enumShape(value: Readonly<Record<string, unknown>>, path: string, issues: Diagnostic[], claim: (id: unknown, at: string) => void, emptyEnums: Set<string>): void {
	const values = value.values
	if (!Array.isArray(values)) {
		issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(path, 'values'), message: 'An enum has values: a list of at least one { value, title? } (11 §2).' })
		return
	}
	// enum 沒有值是型別定義自己矛盾：B 級，不擋寫入，validate 報 error（11 §2、D472）。
	if (values.length === 0) {
		emptyEnums.add(path)
		return
	}
	if (values.length > MAX_ENUM_VALUES) {
		issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(path, 'values'), message: `An enum has at most ${MAX_ENUM_VALUES} values.` })
		return
	}
	const seen = new Map<string, number>()
	for (const [index, item] of values.entries()) {
		const at = jsonPointer(jsonPointer(path, 'values'), index)
		if (!isRecord(item)) {
			issues.push({ code: NOUN_TYPE_INVALID, path: at, message: 'An enum value is { id, value, title? } (11 §2, D358).' })
			continue
		}
		for (const key of Object.keys(item)) if (!['id', 'value', 'title'].includes(key)) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, key), message: `${key} is not a field of an enum value; it has id, value and title (11 §2).` })
		claim(item.id, at)
		if (!isEnumTransportValue(item.value)) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, 'value'), message: 'value is the transport value: one line of text, not empty after trimming spaces, for example IN_PROGRESS (11 §2, D358, D370).' })
		else if (seen.has(item.value)) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, 'value'), message: `${JSON.stringify(item.value)} is also value ${seen.get(item.value)} of this enum; enum values are unique (11 §2).` })
		else seen.set(item.value, index)
		title(item, at, issues)
	}
}

/**
 * bedrock 回報的型別位置（`type` 之後的那幾段）換回存放的 JSON pointer：list 的欄位在 bedrock 以名稱為 key，存放時是陣列；其他的
 * 結構相同。
 */
export function storedTypePath(type: StoredNounType, path: string, rest: readonly (string | number)[]): string {
	let pointer = path
	let current: unknown = type
	// 整個型別由另一個名詞放寬而來：裡面的部分在那個名詞裡。
	if (isRecord(type) && Object.hasOwn(type, 'noun')) return jsonPointer(pointer, 'noun')
	for (let index = 0; index < rest.length; index++) {
		const segment = rest[index]!
		if (segment === 'fields' && isRecord(current) && (current.type === 'list' || current.type === 'record') && index + 1 < rest.length) {
			const name = String(rest[index + 1])
			const fields = (current as StoredListType | StoredRecordType).fields
			const at = fields.findIndex(field => lifecycleCompiledName(field.id) === name || field.key === name)
			if (at < 0) return pointer
			pointer = jsonPointer(jsonPointer(pointer, 'fields'), at)
			current = fields[at]
			// bedrock 的欄位就是它的型別；存放時型別在欄位的 `type` 底下。
			pointer = jsonPointer(pointer, 'type')
			current = (current as StoredField).type
			// 沿用名詞的型別（`{ noun }`）：裡面的部分在那個名詞裡，指到這個引用。
			if (Object.hasOwn(current as object, 'noun')) return jsonPointer(pointer, 'noun')
			index += 1
			continue
		}
		pointer = jsonPointer(pointer, segment)
		current = isRecord(current) || Array.isArray(current) ? (current as Record<string | number, unknown>)[segment] : undefined
	}
	return pointer
}

/** 訊息裡 ID 衍生的名稱換回 ID（D337：去掉 `x` 就是 ID）。 */
export function compiledNamesToIds(message: string): string {
	return message.replaceAll(/x[0-9a-f]{32}/gu, name => lifecycleElementIdOfName(name) ?? name)
}

/**
 * 存放的型別換成 `bedrock/expression` 的型別（只給通過 {@link validateNounType} 結構檢查的型別）：
 * - `id`：list 的欄位以欄位 ID 衍生的名稱為 key，enum 的值是 enum 值 ID 衍生的名稱（D337、D343：分析只看 digest 涵蓋的內容，改 `key`、
 *   `value` 不改變任何分析結果）。
 * - `key`：欄位用 `key`、enum 用傳輸值 `value`。給由名詞產生的 JSON Schema 和範例資料的值用：那是匯出的資料契約，欄位名稱照舊用名詞的
 *   `key`（11 §2〔推得：D333、D340〕）。
 *
 * 集合（D466）的值域是 `of` 指到的 enum 名詞的值，由 `universe` 查；查不到時值域是空的，bedrock 的形狀檢查會報（validate 另外報 `of` 指錯，{@link setOfIssue}）。
 */
export function toBedrockType(type: StoredNounType, naming: 'id' | 'key', universe: SetUniverse, refs: RefConversion): ExpressionValueType {
	return type.type === 'list' ? toBedrockList(type, naming, universe, refs) : toBedrockValue(type, naming, universe, refs)
}

/** 清單換成 bedrock 的型別；欄位裡的清單（D508）另外看 `optional`。 */
function toBedrockList(type: StoredListType, naming: 'id' | 'key', universe: SetUniverse, refs: RefConversion): ExpressionListType {
	// 識別欄位的型別不對時（B 級）當成沒有識別欄位。
	const identity = identityField(type)
	return { type: 'list', fields: bedrockFields(type.fields, naming, universe, refs), ...(type.maxItems === undefined ? {} : { maxItems: type.maxItems }), ...(identity ? { identity: naming === 'id' ? lifecycleCompiledName(identity.id) : identity.key } : {}), ...(type.ordered ? { ordered: true as const } : {}) }
}

/** 純量或 `record` 換成 bedrock 的型別。 */
export function toBedrockValue(type: StoredValueType, naming: 'id' | 'key', universe: SetUniverse, refs: RefConversion = PLACEHOLDER_REFS): BedrockScalar | ExpressionRecordType {
	if (type.type === 'record') return { type: 'record', fields: bedrockFields(type.fields, naming, universe, refs), ...(type.optional ? { optional: true } : {}) }
	return toBedrockScalar(type, naming, universe, refs)
}

/** 一個純量換成的型別：直接寫元素型別的集合（補格式組 2d）在 bedrock 是另一種。 */
type BedrockScalar = ExpressionScalarType | ExpressionOpenSetType

function bedrockFields(fields: readonly StoredField[], naming: 'id' | 'key', universe: SetUniverse, refs: RefConversion): Record<string, ExpressionFieldType> {
	const result: Record<string, ExpressionFieldType> = {}
	const nameOf = (field: StoredField): string => naming === 'id' ? lifecycleCompiledName(field.id) : field.key
	for (const field of fields) {
		const given: ExpressionFieldType = field.type.type === 'ref'
			? toBedrockRef(field.type, naming, universe, refs)
			// 只檢查型別本身時（{@link validateNounType}）沿用的名詞還沒換成實際的型別。
			: Object.hasOwn(field.type, 'noun') ? { type: 'text' }
				: field.type.type === 'list' ? { ...toBedrockList(field.type, naming, universe, refs), ...(field.type.optional ? { optional: true } : {}) } : toBedrockValue(field.type, naming, universe, refs)
		const condition = onlyIfOf(field.type, fields)
		// 看的欄位不是 enum（B 級），或只檢查型別本身時沿用名詞的欄位還沒換成實際的型別：當成可以不給。
		result[nameOf(field)] = condition ? { ...given, onlyIf: { [nameOf(condition.field)]: condition.values.map(value => naming === 'id' ? lifecycleCompiledName(value.id) : value.value) } } : field.type.onlyIf ? { ...given, optional: true } : given
	}
	return result
}

/** ref 欄位換成 bedrock 的型別（{@link RefConversion}）。 */
function toBedrockRef(type: StoredRefType, naming: 'id' | 'key', universe: SetUniverse, refs: RefConversion): ExpressionFieldType {
	const optional = type.optional ? { optional: true as const } : {}
	const list = refName(type.list, refs)
	if (list !== undefined) return { type: 'ref', list, ...optional }
	const target = 'identity' in refs ? identityField(refs.identity(type.list)?.type) : undefined
	return target ? { ...toBedrockScalar(target.type as StoredScalarType, naming, universe), ...optional } : { type: 'text', ...optional }
}

/** 保留成 ref 時對方在定義裡的名稱（{@link RefConversion}）；換成對方識別欄位的型別時是 undefined。 */
function refName(list: string, refs: RefConversion): string | undefined {
	if ('names' in refs) return refs.names(list)
	return refs.self?.id === list ? refs.self.name : undefined
}

/**
 * 集合裡每一個值的型別：`of` 指到的 enum 名詞的值、直接寫的文字或整數，或 ref 對方識別欄位的型別。指錯了（查不到）時是 undefined。
 */
export function setElementType(type: StoredSetType, universe: SetUniverse, lists: ListLookup | undefined): StoredEnumType | StoredTextType | StoredNumericType | undefined {
	const { of } = type
	if (typeof of === 'string') {
		const values = universe(of)
		return values && { type: 'enum', values }
	}
	return of.type === 'ref' ? identityField(lists?.(of.list)?.type)?.type as StoredEnumType | StoredTextType | StoredNumericType | undefined : of
}

/** 欄位的值的型別（D467 (2)）：純量、`record` 和裡面的清單照原樣；ref 是對方識別欄位的型別（可不可以不給照 ref 自己的），查不到對方或它沒有識別欄位時是 undefined。 */
export function fieldValueType(type: StoredFieldType | undefined, lists: ListLookup | undefined): StoredNounType | undefined {
	if (type?.type !== 'ref') return type
	const target = identityField(lists?.(type.list)?.type)?.type as StoredScalarType | undefined
	return target && mayLack(type) ? { ...target, ...(type.optional ? { optional: true } : { onlyIf: type.onlyIf! }) } : target
}

/** list 的識別欄位（D467 (2)）；沒有、或指到的不是 text、integer、enum 欄位時是 undefined。 */
export function identityField(type: StoredListType | undefined): StoredField | undefined {
	const field = type?.identity === undefined ? undefined : type.fields.find(item => item.id === type.identity)
	return field && isIdentityType(field.type) ? field : undefined
}

/** 沿用名詞的型別（`{ noun }`）的識別欄位：清單自己的和裡面每份清單的（D508）。整份沿用別的名詞的欄位不看，那個名詞自己會報。 */
function borrowedIdentities(stored: unknown, type: StoredFieldType | undefined, path: string): readonly Readonly<{ path: string; identity: StoredField }>[] {
	if (!isRecord(stored) || (stored.type !== 'list' && stored.type !== 'record') || !Array.isArray(stored.fields) || (type?.type !== 'list' && type?.type !== 'record')) return []
	return (stored.fields as readonly Readonly<{ id: string; type: unknown }>[]).flatMap((field, index) => {
		const resolved = type.fields[index]
		if (!resolved || !isRecord(field.type)) return []
		if (Object.hasOwn(field.type, 'noun')) return stored.type === 'list' && stored.identity === field.id ? [{ path: `${path}/identity`, identity: resolved }] : []
		return borrowedIdentities(field.type, resolved.type, `${path}/fields/${index}/type`)
	})
}

/** 沿用來的識別欄位的型別不能當識別欄位（`noun.identity_type`，B 級）：在存放形式裡的位置和說明。 */
export function borrowedIdentityIssues(stored: unknown, type: StoredFieldType | undefined, path: string): readonly Readonly<{ path: string; message: string }>[] {
	return borrowedIdentities(stored, type, path)
		.filter(({ identity }) => !isIdentityType(identity.type))
		.map(({ path: at, identity }) => ({ path: at, message: `identity names the field ${identity.key}, which takes the type of a noun that is ${identity.type.optional ? 'optional' : `a ${identity.type.type}`}; an identity is a field of type integer, text or enum that every item has (11 §2, D467, D498).` }))
}

/** 能當識別欄位的型別（D467 (2)）：integer、text 或 enum，而且一定有值。 */
export function isIdentityType(type: StoredFieldType): boolean {
	return IDENTITY_KINDS.has(type.type) && !mayLack(type)
}

export function toBedrockScalar(type: Exclude<StoredScalarType, StoredSetType>, naming: 'id' | 'key', universe: SetUniverse, refs?: RefConversion): ExpressionScalarType
export function toBedrockScalar(type: StoredScalarType, naming: 'id' | 'key', universe: SetUniverse, refs?: RefConversion): BedrockScalar
export function toBedrockScalar(type: StoredScalarType, naming: 'id' | 'key', universe: SetUniverse, refs: RefConversion = PLACEHOLDER_REFS): BedrockScalar {
	const given = toBedrockGiven(type, naming, universe, refs)
	return type.optional ? { ...given, optional: true } : given
}

/** 不看 `optional` 的部分。 */
function toBedrockGiven(type: StoredScalarType, naming: 'id' | 'key', universe: SetUniverse, refs: RefConversion): BedrockScalar {
	const bounds = (value: Readonly<{ min?: string; max?: string }>) => ({ ...(value.min === undefined ? {} : { min: value.min }), ...(value.max === undefined ? {} : { max: value.max }) })
	switch (type.type) {
		case 'boolean':
			return { type: 'boolean' }
		case 'enum':
			return { type: 'enum', values: type.values.map(item => naming === 'id' ? lifecycleCompiledName(item.id) : item.value) }
		case 'duration':
			return { type: 'duration', ...(type.scale === undefined ? {} : { scale: type.scale }), ...bounds(type) }
		case 'instant':
			return { type: 'instant', ...bounds(type) }
		case 'text':
			return { type: 'text', ...(type.maxLength === undefined ? {} : { maxLength: type.maxLength }), ...(type.pattern === undefined ? {} : { pattern: type.pattern }) }
		case 'set':
			return typeof type.of === 'string' ? { type: 'set', values: (universe(type.of) ?? []).map(item => naming === 'id' ? lifecycleCompiledName(item.id) : item.value) } : toBedrockOpenSet(type.of, type.maxItems, naming, universe, refs)
		default: {
			const numeric = type as StoredNumericType
			const range = { ...(numeric.min === undefined ? {} : { min: numeric.min }), ...(numeric.max === undefined ? {} : { max: numeric.max }), ...(numeric.unit === undefined ? {} : { unit: numeric.unit }) }
			if (numeric.type === 'integer') return { type: 'integer', ...range }
			if (numeric.type === 'decimal') return { type: 'decimal', scale: numeric.scale!, ...range }
			return { type: 'money', currency: numeric.currency!, scale: numeric.scale!, ...range }
		}
	}
}

/**
 * 直接寫元素型別的集合（補格式組 2d）。ref 換成對方識別欄位的型別時，識別欄位是 enum 的變成 enum 值的集合：那種集合沒有 `maxItems`，要另外檢查個數（{@link tooManyValues}）。
 */
function toBedrockOpenSet(of: StoredSetElement, maxItems: number | undefined, naming: 'id' | 'key', universe: SetUniverse, refs: RefConversion): BedrockScalar {
	const most = maxItems === undefined ? {} : { maxItems }
	if (of.type !== 'ref') return { type: 'set', of: toBedrockScalar(of, naming, universe) as ExpressionOpenSetType['of'], ...most }
	const list = refName(of.list, refs)
	if (list !== undefined) return { type: 'set', of: { type: 'ref', list }, ...most }
	const target = 'identity' in refs ? identityField(refs.identity(of.list)?.type)?.type as StoredEnumType | StoredTextType | StoredNumericType | undefined : undefined
	const element = target ? toBedrockScalar(target, naming, universe) : { type: 'text' as const }
	return element.type === 'enum' ? { type: 'set', values: element.values } : { type: 'set', of: element as ExpressionOpenSetType['of'], ...most }
}

/** 集合的個數超過 `maxItems` 的說明；沒有超過是 undefined。 */
export function tooManyValues(type: StoredSetType, value: unknown): string | undefined {
	return type.maxItems !== undefined && Array.isArray(value) && value.length > type.maxItems ? `The set has ${value.length} values, more than its maxItems ${type.maxItems}` : undefined
}

/** 一個名詞型別的元素（欄位、enum 值，list 欄位裡的 enum 值也算），依存放的順序。 */
export function nounTypeElements(type: unknown, path = '/type'): readonly NounTypeElement[] {
	const found: NounTypeElement[] = []
	const enumValues = (value: unknown, at: string, field?: string) => {
		if (!isRecord(value) || value.type !== 'enum' || !Array.isArray(value.values)) return
		for (const [index, item] of value.values.entries()) {
			if (isRecord(item) && isUuidV7(item.id)) found.push({ id: item.id, kind: 'enumValue', path: jsonPointer(jsonPointer(at, 'values'), index), ...(typeof item.value === 'string' ? { value: item.value } : {}), ...(field ? { field } : {}) })
		}
	}
	const typeElements = (value: unknown, at: string, holder?: string): void => {
		if (!isRecord(value) || (value.type !== 'list' && value.type !== 'record') || !Array.isArray(value.fields)) return enumValues(value, at, holder)
		for (const [index, field] of value.fields.entries()) {
			if (!isRecord(field)) continue
			const fieldAt = jsonPointer(jsonPointer(at, 'fields'), index)
			const id = isUuidV7(field.id) ? field.id : undefined
			if (id) found.push({ id, kind: 'field', path: fieldAt, ...(typeof field.key === 'string' ? { key: field.key } : {}), ...(holder ? { field: holder } : {}) })
			typeElements(field.type, jsonPointer(fieldAt, 'type'), id)
		}
	}
	typeElements(type, path)
	return found
}

/** 數值的範圍寫成正規形式（D369）；其他照原樣。給已經通過檢查的型別用（寫入時，{@link normalizeStoredNounType}）。 */
function normalizeScalar<T extends StoredNounType | StoredRefType>(type: T): T {
	if (type.type === 'list' || type.type === 'record') return { ...type, fields: type.fields.map(field => ({ ...field, type: normalizeScalar(field.type) })) }
	if (type.type === 'set' && typeof type.of !== 'string') return { ...type, of: normalizeScalar(type.of as StoredScalarType | StoredRefType) } as T
	if (type.type !== 'integer' && type.type !== 'decimal' && type.type !== 'money') return type
	const copy: Record<string, unknown> = { ...type }
	for (const bound of ['min', 'max'] as const) if (typeof copy[bound] === 'string') copy[bound] = canonicalExpressionDecimal(copy[bound] as string)
	return copy as T
}

/** 寫入時的正規化：`min`、`max` 轉成正規形式（D369）。 */
export function normalizeStoredNounType(type: StoredNounType): StoredNounType {
	return normalizeScalar(type)
}

// ---- MCP 的 key 檢視 ----

/** key 檢視換成存放形式的結果；`issues` 不是空的時整份拒絕（位置是 key 檢視裡的位置，和存放形式相同）。 */
export type NounTypeConversion = Readonly<{ type: unknown; issues: readonly Diagnostic[] }>

/**
 * MCP 的 key 檢視換成存放的形式（整份取代，D342）：`existing` 是目前存放的型別（新建時沒有），`newId` 配發新元素的 ID。不是物件、或明顯
 * 不是型別的內容原樣交給 {@link validateNounType} 報錯。
 */
export function nounTypeFromKeyView(input: unknown, existing: unknown, newId: () => string, path = '/type'): NounTypeConversion {
	const issues: Diagnostic[] = []
	if (!isRecord(input)) return { type: input, issues }
	const old = nounTypeElements(existing)
	const byId = new Map(old.map(element => [element.id, element]))
	// 先收集明寫的 ID：照 `key`、`value` 沿用的 ID 如果也被別的元素明寫，就是 D342 字面上的重複。
	const explicit = new Map<string, string>()
	const note = (value: unknown, at: string) => {
		if (isRecord(value) && typeof value.id === 'string' && !explicit.has(value.id)) explicit.set(value.id, at)
	}
	const fieldsOf = (value: unknown) => isRecord(value) && (value.type === 'list' || value.type === 'record') && Array.isArray(value.fields) ? value.fields : undefined
	const valuesOf = (value: unknown) => isRecord(value) && value.type === 'enum' && Array.isArray(value.values) ? value.values : undefined
	const noteType = (value: unknown, at: string): void => {
		for (const [position, item] of (valuesOf(value) ?? []).entries()) note(item, jsonPointer(jsonPointer(at, 'values'), position))
		for (const [index, field] of (fieldsOf(value) ?? []).entries()) {
			const fieldAt = jsonPointer(jsonPointer(at, 'fields'), index)
			note(field, fieldAt)
			if (isRecord(field)) noteType(field.type, jsonPointer(fieldAt, 'type'))
		}
	}
	noteType(input, path)
	const used = new Map<string, string>()
	const assign = (value: Record<string, unknown>, at: string, kind: NounTypeElement['kind'], matched: string | undefined): string => {
		if (value.id !== undefined) {
			const id = value.id
			if (typeof id !== 'string' || !isUuidV7(id)) {
				issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, 'id'), message: `${JSON.stringify(id)} is not an element ID: element IDs are lowercase UUIDv7 (D57); leave id out to have the tool assign one (D134).` })
				return newId()
			}
			const owner = byId.get(id)
			if (owner !== undefined && owner.kind !== kind) {
				issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, 'id'), message: `${id} is the ID of an existing ${owner.kind === 'field' ? 'field' : 'enum value'} of this noun, so this ${kind === 'field' ? 'field' : 'enum value'} cannot take it; element IDs are unique in a noun (11 §2, D352).` })
				return newId()
			}
			if (explicit.get(id) !== at || used.has(id)) {
				issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, 'id'), message: `This element names the ID ${id}, which ${used.get(id) ?? explicit.get(id)} also takes in the same write; element IDs are unique in a noun (11 §2, D342, D352).` })
				return newId()
			}
			used.set(id, at)
			return id
		}
		if (matched !== undefined) {
			const claimed = explicit.get(matched)
			if (claimed !== undefined || used.has(matched)) {
				issues.push({ code: NOUN_TYPE_INVALID, path: at, message: `This element has no id, so it takes the ID ${matched} of the existing element with the same ${kind === 'field' ? 'key' : 'value'} (D342); but ${claimed ?? used.get(matched)} takes that ID in the same write, and element IDs are unique (11 §2). Write the rename and the new element in two writes.` })
				return newId()
			}
			used.set(matched, at)
			return matched
		}
		return newId()
	}
	const enumOf = (value: Record<string, unknown>, at: string, field: string | undefined): Record<string, unknown> => {
		const values = Array.isArray(value.values) ? value.values : value.values
		if (!Array.isArray(values)) return value
		const previous = new Map(old.filter(element => element.kind === 'enumValue' && element.field === field && element.value !== undefined).map(element => [element.value!, element.id]))
		return {
			...value,
			values: values.map((item, index) => {
				const itemAt = jsonPointer(jsonPointer(at, 'values'), index)
				const written: unknown = typeof item === 'string' ? { value: item } : item
				if (!isRecord(written)) return item
				const { id: _id, ...rest } = written
				void _id
				const matched = typeof written.value === 'string' ? previous.get(written.value) : undefined
				return { id: assign(written, itemAt, 'enumValue', matched), ...rest }
			}),
		}
	}
	const typeOf = (value: unknown, at: string, field: string | undefined): unknown => {
		if (!isRecord(value)) return value
		const inside = fieldsOf(value)
		if (inside) return withIdentity({ ...value, fields: withConditions(convertFields(inside, jsonPointer(at, 'fields'), field)) })
		// 集合直接寫的元素型別（補格式組 2d）：單位和範圍的寫法和欄位的相同。
		if (value.type === 'set' && isRecord(value.of)) return { ...value, of: typeOf(value.of, jsonPointer(at, 'of'), field) }
		let copy: Record<string, unknown> = { ...value }
		if (Object.hasOwn(copy, 'unit') && ['integer', 'decimal', 'money'].includes(String(copy.type))) {
			const parsed = normalizeExpressionUnit(copy.unit)
			if (!parsed.ok) issues.push({ code: NOUN_TYPE_INVALID, path: jsonPointer(at, 'unit'), message: `${parsed.message}. unit is an object such as { "kg": -1 } or text such as "1/kg" or "kg*m/s^2": names joined by *, exponents after ^, at most one /, everything after it is the denominator; names have no spaces, *, /, ^ or brackets (11 §2, D367).` })
			else if (parsed.unit === undefined) delete copy.unit
			else copy.unit = parsed.unit
		}
		for (const bound of ['min', 'max']) {
			if (typeof copy[bound] === 'string' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u.test(copy[bound] as string)) copy[bound] = canonicalExpressionDecimal(copy[bound] as string)
		}
		if (copy.type === 'enum') copy = enumOf(copy, at, field)
		return copy
	}
	// 沒有 `id` 的欄位依 ASCII 小寫比對沿用同一個欄位的 ID：只改大小寫是改名（D374）。`record` 裡面的欄位和同一個欄位裡面原本的比。
	const convertFields = (fields: readonly unknown[], fieldsAt: string, holder: string | undefined): readonly unknown[] => {
		const previous = new Map(old.filter(element => element.kind === 'field' && element.field === holder && element.key !== undefined).map(element => [asciiLower(element.key!), element.id]))
		return fields.map((field, index) => {
			const at = jsonPointer(fieldsAt, index)
			if (!isRecord(field)) return field
			const { id: _id, ...rest } = field
			void _id
			const id = assign(field, at, 'field', typeof field.key === 'string' ? previous.get(asciiLower(field.key)) : undefined)
			return { id, ...rest, ...(Object.hasOwn(field, 'type') ? { type: typeOf(field.type, jsonPointer(at, 'type'), id) } : {}) }
		})
	}
	return { type: typeOf(input, path, undefined), issues }
}

/** 清單的識別欄位（D467 (2)）可以寫欄位的 `key`（ASCII 小寫比對，D374）或 ID；換成這一次寫入後的欄位 ID。找不到時照原樣，由型別的檢查拒絕。 */
function withIdentity(type: Readonly<Record<string, unknown>> & Readonly<{ fields: readonly unknown[] }>): Readonly<Record<string, unknown>> {
	const written = type.identity
	if (type.type !== 'list' || typeof written !== 'string' || isUuidV7(written)) return type
	const found = type.fields.find(field => isRecord(field) && typeof field.key === 'string' && asciiLower(field.key) === asciiLower(written))
	return isRecord(found) ? { ...type, identity: found.id } : type
}

/** `onlyIf`（D509）可以寫欄位的 `key` 和 enum 的傳輸值：換成 ID。`valuesOf` 給看的欄位的 enum 值；還不知道的（沿用名詞的）和找不到的照原樣。 */
function convertConditions(fields: readonly unknown[], valuesOf: (type: Readonly<Record<string, unknown>>) => readonly unknown[] | undefined): readonly unknown[] {
	return fields.map((field) => {
		if (!isRecord(field) || !isRecord(field.type) || !isRecord(field.type.onlyIf)) return field
		const onlyIf = Object.fromEntries(Object.entries(field.type.onlyIf).map(([key, values]) => {
			const governor = fields.find(item => isRecord(item) && (item.id === key || (typeof item.key === 'string' && asciiLower(item.key) === asciiLower(key))))
			if (!isRecord(governor)) return [key, values]
			const declared = isRecord(governor.type) ? valuesOf(governor.type) : undefined
			const idOf = (value: unknown) => {
				const found = declared?.find(item => isRecord(item) && item.value === value)
				return isRecord(found) ? found.id : value
			}
			return [String(governor.id), Array.isArray(values) && declared ? values.map(idOf) : values]
		}))
		return { ...field, type: { ...field.type, onlyIf } }
	})
}

/** 直接寫的 enum 的值；沿用名詞的不知道。 */
const inlineValues = (type: Readonly<Record<string, unknown>>): readonly unknown[] | undefined => type.type === 'enum' && Array.isArray(type.values) ? type.values : undefined
const withConditions = (fields: readonly unknown[]): readonly unknown[] => convertConditions(fields, inlineValues)

/** `onlyIf` 看的欄位沿用名詞時，寫的每個值換成 `mapped`（D509）；直接寫的 enum 的值不動。沒有這種欄位時回傳同一個物件。 */
export function mapOnlyIfValues(type: unknown, mapped: (value: string) => string): unknown {
	if (!isRecord(type) || (type.type !== 'list' && type.type !== 'record') || !Array.isArray(type.fields)) return type
	const fields = type.fields as readonly unknown[]
	const converted = fields.map((field) => {
		if (!isRecord(field)) return field
		const inside = mapOnlyIfValues(field.type, mapped)
		if (!isRecord(inside) || !isRecord(inside.onlyIf)) return inside === field.type ? field : { ...field, type: inside }
		const onlyIf = Object.fromEntries(Object.entries(inside.onlyIf).map(([key, values]) => {
			const governor = fields.find(item => isRecord(item) && item.id === key)
			const borrowed = isRecord(governor) && isRecord(governor.type) && Object.hasOwn(governor.type, 'noun')
			return [key, borrowed && Array.isArray(values) ? values.map(value => typeof value === 'string' ? mapped(value) : value) : values]
		}))
		return { ...field, type: { ...inside, onlyIf } }
	})
	return converted.every((field, index) => field === fields[index]) ? type : { ...type, fields: converted }
}

/**
 * `onlyIf` 看的欄位沿用 enum 名詞時，用傳輸值寫的值換成 ID（D509）。整批套用、名詞的名稱都換成 ID 之後才知道那個名詞的值，所以和 {@link nounTypeFromKeyView} 分開；沒有要換的時回傳同一個物件。
 */
export function resolveOnlyIfValues(type: unknown, noun: (id: string) => unknown): unknown {
	if (!isRecord(type) || (type.type !== 'list' && type.type !== 'record') || !Array.isArray(type.fields)) return type
	const pending = (value: unknown): boolean => isRecord(value) && ((isRecord(value.onlyIf) && Object.values(value.onlyIf).some(values => Array.isArray(values) && values.some(item => typeof item === 'string' && !isUuidV7(item)))) || (Array.isArray(value.fields) && value.fields.some(field => isRecord(field) && pending(field.type))))
	if (!pending(type)) return type
	const fields = type.fields.map(field => isRecord(field) ? { ...field, type: resolveOnlyIfValues(field.type, noun) } : field)
	return { ...type, fields: convertConditions(fields, (governor) => {
		const target = typeof governor.noun === 'string' ? noun(governor.noun) : governor
		return isRecord(target) ? inlineValues(target) : undefined
	}) }
}

/** 型別裡每個 `loosen` 的每一項換成 `mapped` 的結果（`target` 是它放寬的名詞，`at` 是那一項的位置）；沒有 `loosen` 時回傳同一個物件。 */
export function mapLoosen(type: unknown, mapped: (item: unknown, target: unknown, at: string) => unknown, path = '/type'): unknown {
	if (!isRecord(type)) return type
	if (Object.hasOwn(type, 'noun')) return Array.isArray(type.loosen) ? { ...type, loosen: type.loosen.map((item: unknown, index) => mapped(item, type.noun, jsonPointer(jsonPointer(path, 'loosen'), index))) } : type
	if ((type.type !== 'list' && type.type !== 'record') || !Array.isArray(type.fields)) return type
	const fields = type.fields as readonly unknown[]
	const converted = fields.map((field, index) => {
		if (!isRecord(field)) return field
		const inside = mapLoosen(field.type, mapped, jsonPointer(jsonPointer(jsonPointer(path, 'fields'), index), 'type'))
		return inside === field.type ? field : { ...field, type: inside }
	})
	return converted.every((field, index) => field === fields[index]) ? type : { ...type, fields: converted }
}

/** 型別裡有沒有 `loosen`。 */
export function hasLoosen(type: unknown): boolean {
	let found = false
	mapLoosen(type, (item) => {
		found = true
		return item
	})
	return found
}

/**
 * 沿著名詞 `target` 存放的型別走一條路徑（沿用的名詞由 `noun` 查存放的型別），每一段寫欄位 ID 或 `key`；走不到時是 undefined。讀取和寫入都用這個走法：
 * 沿用的名詞有 B 級的問題、換不成實際的型別時，讀出來的照樣寫得回去。
 */
function walkStoredFields(target: unknown, path: readonly unknown[], noun: (id: string) => unknown): readonly Readonly<{ id: string; key: string }>[] | undefined {
	const found: { id: string; key: string }[] = []
	let here = typeof target === 'string' ? noun(target) : undefined
	for (const step of path) {
		// 沿用的名詞自己又沿用別的名詞；指成循環時走到上限就停。
		for (let hops = 0; isRecord(here) && typeof here.noun === 'string' && hops < MAX_RESOLVED_FIELDS; hops++) here = noun(here.noun)
		const field: unknown = isRecord(here) && Array.isArray(here.fields) ? here.fields.find(item => isRecord(item) && (item.id === step || (typeof item.key === 'string' && typeof step === 'string' && asciiLower(item.key) === asciiLower(step)))) : undefined
		if (!isRecord(field) || typeof field.key !== 'string' || typeof field.id !== 'string') return undefined
		found.push({ id: field.id, key: field.key })
		here = field.type
	}
	return found
}

/** `loosen` 的一項（`"infeasible.why"`，每一段是 `key` 或 ID）換成欄位 ID 的路徑；`noun` 給名詞存放的型別。 */
export function resolveLoosenField(target: unknown, written: string, noun: (id: string) => unknown): readonly string[] | undefined {
	return walkStoredFields(target, written.split('.'), noun)?.map(field => field.id)
}

/** 存放的型別換成 MCP 的 key 檢視：元素帶 `id`，`unit` 寫正規字串（不含幣別，11 §2〔推得：D359、D367〕），`onlyIf` 寫欄位的 `key` 和傳輸值（D509）；`noun` 給沿用的 enum 名詞的型別，查不到的值寫 ID。 */
export function nounTypeKeyView(type: unknown, noun: (id: string) => unknown = () => undefined): JsonValue {
	if (!isRecord(type)) return type as JsonValue
	const copy: JsonObject = { ...(type as JsonObject) }
	if (isRecord(type.unit)) copy.unit = formatExpressionUnit(type.unit as ExpressionUnit)
	if (type.type === 'set' && isRecord(type.of)) copy.of = nounTypeKeyView(type.of)
	// `loosen` 寫欄位 `key` 的路徑；找不到的欄位照存的寫 ID。
	if (Object.hasOwn(type, 'noun')) return mapLoosen(copy, (item, target) => Array.isArray(item) ? walkStoredFields(target, item, noun)?.map(field => field.key).join('.') ?? item : item) as JsonValue
	if ((type.type !== 'list' && type.type !== 'record') || !Array.isArray(type.fields)) return copy
	const fields = type.fields as readonly unknown[]
	copy.fields = fields.map((field) => {
		if (!isRecord(field)) return field as JsonValue
		const view = nounTypeKeyView(field.type, noun)
		if (!isRecord(field.type) || !isRecord(field.type.onlyIf)) return { ...(field as JsonObject), type: view }
		const onlyIf = Object.fromEntries(Object.entries(field.type.onlyIf).map(([key, values]) => {
			const governor = fields.find(item => isRecord(item) && item.id === key)
			if (!isRecord(governor) || !isRecord(governor.type)) return [key, values]
			const target = typeof governor.type.noun === 'string' ? noun(governor.type.noun) : governor.type
			const declared = isRecord(target) ? inlineValues(target) : undefined
			return [String(governor.key), Array.isArray(values) ? values.map(id => declared?.find((item): item is Readonly<Record<string, unknown>> => isRecord(item) && item.id === id)?.value ?? id) : values]
		}))
		return { ...(field as JsonObject), type: { ...(view as JsonObject), onlyIf: onlyIf as JsonValue } }
	})
	return copy
}

/**
 * 由名詞型別產生的 JSON Schema（11 §2：欄位名稱用 `key`、enum 用傳輸值，數值是十進位字串，帶單位的數值有 `x-bedrock-unit`；duration、instant 是
 * ISO 8601 的字串，text 是字串，集合是 enum 傳輸值的陣列，D465–D467）。
 */
export function nounJsonSchema(type: StoredNounType, universe: SetUniverse, lists: ListLookup): ExpressionJsonSchema | undefined {
	// ref（D467）：以對方的 `key` 命名，值的寫法是對方識別欄位的寫法（`x-bedrock-ref` 寫對方的 `key`）。
	const name = (id: string) => lists(id)?.key ?? id
	const refs: Record<string, ExpressionScalarType> = {}
	for (const reference of refReferences(type)) {
		const target = identityField(lists(reference.target)?.type)
		if (target) refs[name(reference.target)] = toBedrockScalar(target.type as StoredEnumType | StoredTextType | StoredNumericType, 'key', universe)
	}
	const result = expressionValueSchema(toBedrockType(type, 'key', universe, { names: name }), { refs })
	return result.valid ? result.schema : undefined
}

/** duration、instant、text、set（D465–D467）：值不是十進位字串、boolean 或單一的 enum 值的型別。 */
export type StoredRichType = StoredTimeType | StoredTextType | StoredSetType

export function isRichType(type: Readonly<{ type: string }>): type is StoredRichType {
	return type.type === 'duration' || type.type === 'instant' || type.type === 'text' || type.type === 'set'
}

/**
 * duration、instant、text、set 的值不合型別的原因（存放的寫法：集合是 enum 值 ID 的陣列，D358）。用 `bedrock/expression` 對同一個型別的輸入檢查；
 * `range` 是值本身寫對了、只是超出型別宣告的範圍或長度。合型別時是 undefined。集合的訊息寫傳輸值（`value`），不寫 enum 值 ID。
 * 同一個型別的定義只建一次（例子表每一格都要檢查）。沒有值（`optional`，D498 (1)）由呼叫端先處理：這裡只看給了的值。ref 的集合只看值合不合對方識別欄位的型別，指不指得到由呼叫端看整列（`list-integrity.ts`）。
 */
export function richValueProblem(value: unknown, type: StoredRichType, universe: SetUniverse, lists?: ListLookup): Readonly<{ message: string; range: boolean }> | undefined {
	const element = type.type === 'set' ? setElementType(type, universe, lists) : undefined
	if (type.type === 'set' && !element) return { message: `the type set cannot be checked (its of ${typeof type.of === 'string' ? `${type.of} is not an enum noun` : 'names a list noun that has no identity'})`, range: false }
	const scalar = toBedrockScalar(requiredType(type), 'key', universe, { identity: lists ?? (() => undefined) })
	const key = JSON.stringify(scalar)
	let defined = richDefinitions.get(key)
	if (!defined) {
		if (richDefinitions.size >= RICH_DEFINITION_CACHE) richDefinitions.clear()
		richDefinitions.set(key, defined = defineExpression({ nouns: { [NOUN_NAME]: { type: scalar } } }))
	}
	if (!defined.valid) return { message: `the type ${type.type} cannot be checked (it is not valid)`, range: false }
	const values = element?.type === 'enum' ? element.values : undefined
	// 存放的集合只寫 enum 值 ID：寫成傳輸值的不能因為換成傳輸值檢查而通過。
	const written = values && Array.isArray(value) ? value.find(item => !isUuidV7(item)) : undefined
	if (written !== undefined) return { message: `${JSON.stringify(written)} is not an enum value ID; a stored set holds the IDs of the enum values (D358, D466)`, range: false }
	// 不在 enum 裡的 ID 直接報錯：不能退回原字串，否則剛好等於某個傳輸值時會誤放行。
	const unknown = values && Array.isArray(value) ? value.find(item => !values.some(entry => entry.id === item)) : undefined
	if (values && unknown !== undefined) return { message: `${JSON.stringify(unknown)} is not the ID of a value of ${typeof (type as StoredSetType).of === 'string' ? `the enum noun ${(type as StoredSetType).of as string}` : 'the enum that identifies the items of the list'}; the values are ${values.map(entry => entry.value).join(', ') || '(none)'} (D358, D466)`, range: false }
	const input = values && Array.isArray(value) ? value.map(item => values.find(entry => entry.id === item)!.value) : value
	const result = evaluateExpression(defined.data, { [NOUN_NAME]: input }, { formulas: [], predicates: [] })
	if (result.success) {
		const many = type.type === 'set' ? tooManyValues(type, value) : undefined
		return many === undefined ? undefined : { message: many, range: true }
	}
	const first = result.diagnostics[0]!
	return { message: first.message, range: first.code === 'INPUT_OUT_OF_RANGE' }
}
const richDefinitions = new Map<string, ReturnType<typeof defineExpression>>()
const RICH_DEFINITION_CACHE = 256

/** 集合的每一個值比對用的寫法：整數依數學上的值（`1` 和 `1.0` 相同），其他照字串。 */
function setValueKeys(type: Readonly<{ type: string }>, value: readonly unknown[], lists: ListLookup | undefined): readonly unknown[] {
	const integers = 'of' in type && isRecord(type.of) && setElementType(type as StoredSetType, () => undefined, lists)?.type === 'integer'
	return integers ? value.map(item => canonicalForm({ type: 'integer' }, item, lists)) : value
}

/** 兩個同型別的值相同（duration、instant 依秒數，`PT60S` 和 `PT1M` 相同；集合不看順序，整數的集合依數學上的值，ref 的集合要給 `lists`）。不是這些型別時用 `===`。 */
export function sameRichValue(type: Readonly<{ type: string }>, left: unknown, right: unknown, lists?: ListLookup): boolean {
	// 沒有值（null 或省略，D498 (1)）只和沒有值相同。
	if (left === undefined || left === null || right === undefined || right === null) return left === right
	if (type.type === 'duration' || type.type === 'instant') {
		const parse = type.type === 'duration' ? parseExpressionDuration : parseExpressionInstant
		const a = typeof left === 'string' ? parse(left) : undefined
		const b = typeof right === 'string' ? parse(right) : undefined
		return a !== undefined && a === b
	}
	if (type.type === 'set') {
		if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
		const found = new Set(setValueKeys(type, right, lists))
		return setValueKeys(type, left, lists).every(item => found.has(item))
	}
	return left === right
}

/** 同一個型別，一定有值（拿掉 `optional` 和 `onlyIf`，D498 (1)、D509）。 */
export function requiredType<T extends StoredOptional>(type: T): T {
	if (!mayLack(type)) return type
	const { optional, onlyIf, ...rest } = type
	void optional
	void onlyIf
	return rest as T
}

/** 兩個照 JSON Schema 寫的值（欄位用 `key`）相同：list 逐筆（順序要相同）、`record` 逐欄位（兩邊都沒有值算相同）比，純量照 `scalar` 比。`only` 只比 list 的這幾個欄位。 */
export function sameTypedValue(type: StoredNounType | undefined, left: unknown, right: unknown, lists: ListLookup | undefined, scalar: (type: StoredScalarType | undefined, left: unknown, right: unknown) => boolean, only?: ReadonlySet<string>): boolean {
	const fields = (list: readonly StoredField[], a: unknown, b: unknown): boolean => {
		if (!isRecord(a) || !isRecord(b)) return (a ?? null) === (b ?? null)
		return list.every(field => (only !== undefined && !only.has(field.key)) || sameTypedValue(fieldValueType(field.type, lists), a[field.key], b[field.key], lists, scalar))
	}
	if (type?.type === 'record') return fields(type.fields, left, right)
	if (type?.type !== 'list') return scalar(type, left, right)
	// 裡面的清單可以沒有值（D508）：只和沒有值相同，和空的清單不同。
	if ((left ?? null) === null || (right ?? null) === null) return (left ?? null) === (right ?? null)
	return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => isRecord(item) && isRecord(right[index]) && fields(type.fields, item, right[index]))
}

/** 型別的欄位裡（`record` 裡面的也算）有沒有清單（D508）；list 名詞自己不算。 */
export function holdsInnerList(type: StoredFieldType | undefined): boolean {
	return (type?.type === 'list' || type?.type === 'record') && type.fields.some(field => field.type.type === 'list' || holdsInnerList(field.type))
}

/**
 * 兩個照 JSON Schema 寫的值的關係（11 §2「順序和相同」，和公式裡的 `eq` 同一個定義）：{@link sameTypedValue} 是 `same`；只有沒宣告 `ordered` 的清單順序不同是 `unordered`，算相同；其他是
 * `different`。
 */
export function typedValueRelation(...[type, left, right, lists, scalar]: Parameters<typeof sameTypedValue>): 'same' | 'unordered' | 'different' {
	if (sameTypedValue(type, left, right, lists, scalar)) return 'same'
	return (type?.type === 'list' || holdsInnerList(type)) && canonicalForm(type, left, lists) === canonicalForm(type, right, lists) ? 'unordered' : 'different'
}

/** 值的一種寫法：值相同（數值、時間照數學上的值，集合和沒宣告 `ordered` 的清單不管順序）時寫法相同。 */
function canonicalForm(type: StoredNounType | undefined, value: unknown, lists: ListLookup | undefined): string {
	const fields = (declared: readonly StoredField[], item: unknown): string => isRecord(item)
		? `{${declared.filter(field => (item[field.key] ?? null) !== null).map(field => `${field.id}:${canonicalForm(fieldValueType(field.type, lists), item[field.key], lists)}`).join(',')}}`
		: JSON.stringify(item) ?? ''
	if (type?.type === 'record') return fields(type.fields, value)
	if (type?.type === 'list' && Array.isArray(value)) {
		const items = value.map(item => fields(type.fields, item))
		return `[${(type.ordered ? items : items.sort()).join(',')}]`
	}
	if (type?.type === 'set' && Array.isArray(value)) return JSON.stringify([...setValueKeys(type, value, lists)].sort())
	if (typeof value !== 'string') return JSON.stringify(value) ?? ''
	if (type?.type === 'duration') return parseExpressionDuration(value) ?? value
	if (type?.type === 'instant') return parseExpressionInstant(value) ?? value
	if (type?.type !== 'integer' && type?.type !== 'decimal' && type?.type !== 'money') return JSON.stringify(value)
	try {
		return canonicalExpressionDecimal(value)
	}
	catch {
		return JSON.stringify(value)
	}
}

/** 一筆裡面的清單：`record` 名詞裡的（`noun`，D508），或逐筆讀到的一筆裡的（`item` 是外面那一份，D487 (2)）。`follow` 是往裡面走的欄位 ID，最後一個是清單欄位。 */
export type InnerListSource = Readonly<{ noun: string; follow: readonly string[] }> | Readonly<{ item: StoredListSource; follow: readonly string[] }>
/** 清單公式的結果（11 §2「清單公式」）：公式的 ID。 */
export type FormulaListSource = Readonly<{ formula: string }>
/** 逐筆讀的清單：list 名詞的 ID、清單公式的結果，或一筆裡面的清單。 */
export type StoredListSource = string | FormulaListSource | InnerListSource

/**
 * 逐筆求值時讀得到的一筆（D487 (2)）：`list` 是它所在的清單（寫法不對時沒有），`as` 是代號，`outer` 是外面的那一筆。
 */
export type ReachedItem = Readonly<{ list?: StoredListSource; as?: string; outer?: ReachedItem }>

export function reached(list: StoredListSource | undefined, as: unknown, outer?: ReachedItem): ReachedItem {
	return { ...(list === undefined ? {} : { list }), ...(typeof as === 'string' ? { as } : {}), ...(outer ? { outer } : {}) }
}

/** 進到逐筆的運算（`list`、`as`）的一筆裡面。 */
export function enterItem(operator: Readonly<Record<string, unknown>>, outer?: ReachedItem): ReachedItem {
	return reached(listSourceOf(operator.list, outer), operator.as, outer)
}

/** `{ field, of }` 讀的那一筆：沒有寫 `of` 時是最裡面的（讀得到不只一筆時形狀檢查會拒絕）；代號不存在時是 undefined。 */
export function itemRead(value: Readonly<Record<string, unknown>>, items: ReachedItem | undefined): ReachedItem | undefined {
	let found = items
	while (found && value.of !== undefined && found.as !== value.of) found = found.outer
	return found
}

/** 逐筆讀清單的運算（D466、D467、D498 (2)）：`of`、`where`、`holds`、`orderBy` 對每一筆求值。集合的 `count` 寫 `arg`，不算。 */
export function readsList(value: Readonly<Record<string, unknown>>): boolean {
	return ['sum', 'unionOver', 'intersectOver', 'forall', 'exists', 'collect'].includes(String(value.op)) || (value.op === 'count' && Object.hasOwn(value, 'list'))
}

/** 清單從哪個名詞或公式來：list 名詞自己、清單公式，或裡面有它的名詞。 */
export function listSourceOrigin(source: StoredListSource): string {
	return typeof source === 'string' ? source : 'item' in source ? listSourceOrigin(source.item) : 'formula' in source ? source.formula : source.noun
}

/** 運算寫的 `list` 是哪一份清單（只看寫法，不看型別）；`items` 是這個運算所在的地方讀得到的幾筆。寫法不對時是 undefined。 */
export function listSourceOf(value: unknown, items?: ReachedItem): StoredListSource | undefined {
	if (typeof value === 'string') return value
	if (isFormulaListForm(value)) return typeof value.formula === 'string' ? { formula: value.formula } : undefined
	if (isItemListForm(value)) {
		const item = itemRead(value, items)?.list
		const follow = [value.field, ...(value.follow as readonly unknown[] | undefined) ?? []]
		return item !== undefined && follow.every(step => typeof step === 'string') ? { item, follow: follow as readonly string[] } : undefined
	}
	return isInnerListForm(value) && typeof value.noun === 'string' && value.follow.every(step => typeof step === 'string') ? { noun: value.noun, follow: value.follow as readonly string[] } : undefined
}

/** `{ formula }` 的寫法：讀清單公式的結果（裡面的值還沒檢查）。 */
export function isFormulaListForm(value: unknown): value is Readonly<{ formula: unknown }> {
	return isRecord(value) && Object.keys(value).length === 1 && Object.hasOwn(value, 'formula')
}

/** `{ noun, follow }` 的寫法（裡面的值還沒檢查）。 */
export function isInnerListForm(value: unknown): value is Readonly<{ noun: unknown; follow: readonly unknown[] }> {
	return isRecord(value) && Object.keys(value).length === 2 && Object.hasOwn(value, 'noun') && Array.isArray(value.follow)
}

/** `{ field, of, follow }` 的寫法：逐筆讀到的一筆裡面的清單（裡面的值還沒檢查）。 */
export function isItemListForm(value: unknown): value is Readonly<Record<string, unknown>> {
	return isRecord(value) && isFieldForm(value) && !Object.hasOwn(value, 'run')
}

/** `{ position: <代號> }`：這一筆是它那份清單的第幾筆（11 §2「順序和相同」）；代號照原樣，沒有要換的 ID。 */
export function isPositionForm(value: Readonly<Record<string, unknown>>): value is Readonly<{ position: unknown }> {
	return Object.hasOwn(value, 'position') && Object.keys(value).length === 1
}

/** `{ field }`，可以有 `of`、`follow`（和引用的 `run`，能不能寫由 bedrock 檢查）。 */
export function isFieldForm(value: Readonly<Record<string, unknown>>): boolean {
	return Object.hasOwn(value, 'field') && Object.keys(value).every(key => key === 'field' || key === 'of' || key === 'follow' || key === 'run') && (!Object.hasOwn(value, 'follow') || Array.isArray(value.follow))
}

/** 名詞和公式的型別（解析過的），依 ID。 */
export type ValueTypes = Readonly<{ noun: (id: string) => StoredNounType | undefined; formula: (id: string) => StoredNounType | undefined }>

/** 從一份清單的一筆開始讀（{@link valuePath} 的起點）。 */
export function itemStart(source: StoredListSource, types: ValueTypes): ValuePathStart {
	if (typeof source === 'string') return { list: source }
	const type = 'formula' in source ? types.formula(source.formula) : valuePath('item' in source ? itemStart(source.item, types) : { type: types.noun(source.noun) }, source.follow, types.noun).at(-1)?.field?.type
	return { items: type?.type === 'list' ? type : undefined }
}

/** {@link valuePath} 的起點：一個 list 名詞的一筆、一筆裡面的清單或清單公式的一筆（`items`，D508），或一個值的型別（`record` 名詞、公式）。 */
export type ValuePathStart = Readonly<{ list: string }> | Readonly<{ items: StoredListType | undefined }> | Readonly<{ type: StoredNounType | undefined }>
/** 走到的一步：這一步能寫的欄位、它們所在的 list 名詞（不在 list 的一筆裡時沒有），和寫的那一個（找不到時沒有）。 */
export type ValuePathStep = Readonly<{ fields: readonly StoredField[]; list?: string; field?: StoredField }>

/**
 * 一條讀欄位的路徑（`{ field, follow }`、`{ noun, follow }`、`{ formula, follow }`；D467 (3)、D498 (3)）每一步走到哪裡：走到 `record` 欄位是往它裡面走，走到 ref 是換到對方那個
 * list 的一筆。前一步找不到欄位，或不能再往下走（不是 `record` 也不是 ref）時，那一步之後都是 undefined。
 */
export function valuePath(start: ValuePathStart, steps: readonly unknown[], noun: (id: string) => StoredNounType | undefined, find: (fields: readonly StoredField[], step: unknown) => StoredField | undefined = (fields, step) => fields.find(field => field.id === step)): readonly (ValuePathStep | undefined)[] {
	const listOf = (id: string): ValuePathStep | undefined => {
		const type = noun(id)
		return type?.type === 'list' ? { fields: type.fields, list: id } : undefined
	}
	let here: ValuePathStep | undefined = 'list' in start ? listOf(start.list) : 'items' in start ? start.items && { fields: start.items.fields } : start.type?.type === 'record' ? { fields: start.type.fields } : undefined
	return steps.map((step) => {
		if (!here) return undefined
		const field = find(here.fields, step)
		const found: ValuePathStep = field ? { ...here, field } : here
		const type = field?.type
		here = type?.type === 'ref' ? listOf(type.list) : type?.type === 'record' ? { fields: type.fields, ...(here.list === undefined ? {} : { list: here.list }) } : undefined
		return found
	})
}

/** 一個值的型別裡每個純量欄位（遞迴；不進裡面的清單）：走到它的欄位，和可以沒有的 `record`、清單欄位本身。`record` 本身是空的路徑，不列。 */
export function recordLeaves(type: StoredNounType | undefined): readonly Readonly<{ follow: readonly StoredField[]; type: StoredNounType }>[] {
	if (type?.type !== 'record') return []
	return type.fields.flatMap((field): readonly Readonly<{ follow: readonly StoredField[]; type: StoredNounType }>[] => {
		if (field.type.type === 'ref') return []
		if (field.type.type === 'list') return mayLack(field.type) ? [{ follow: [field], type: field.type }] : []
		if (field.type.type !== 'record') return [{ follow: [field], type: field.type }]
		return [...(mayLack(field.type) ? [{ follow: [field], type: field.type }] : []), ...recordLeaves(field.type).map(leaf => ({ ...leaf, follow: [field, ...leaf.follow] }))]
	})
}

/** 型別裡全部的欄位（`record` 裡面的也是），依出現的順序。 */
export function typeFieldsDeep(type: StoredNounType | StoredFieldType | undefined): readonly StoredField[] {
	return type?.type === 'list' || type?.type === 'record' ? type.fields.flatMap(field => [field, ...typeFieldsDeep(field.type)]) : []
}

const readable = new WeakMap<object, boolean>()

/**
 * 型別的形狀看不看得懂：種類是字串，enum 有值的清單，list 和 `record` 有欄位的清單，集合和 ref 寫出指到誰，裡面的型別也是。公式直接寫的型別沒有先檢查過就會被讀（忘了寫一個欄位，或手改 Git 的內容）；看不懂的當成沒有型別，
 * 錯在哪裡由 {@link validateNounType} 說。只看讀的時候會用到的部分，通過不代表型別合法。
 */
export function readableType(type: unknown): type is StoredNounType {
	if (!isRecord(type)) return false
	const known = readable.get(type)
	if (known !== undefined) return known
	const fields = () => Array.isArray(type.fields) && type.fields.every(field => isRecord(field) && typeof field.id === 'string' && typeof field.key === 'string' && isRecord(field.type)
		&& (field.type.type === 'ref' ? typeof field.type.list === 'string' : Object.hasOwn(field.type, 'noun') ? isUuidV7(field.type.noun) && !Object.hasOwn(field.type, 'type') : readableType(field.type)))
	const element = (of: unknown) => typeof of === 'string' || (isRecord(of) && (of.type === 'ref' ? typeof of.list === 'string' : of.type === 'text' || of.type === 'integer'))
	const found = typeof type.type === 'string'
		&& (type.type === 'enum' ? Array.isArray(type.values) && type.values.every(item => isRecord(item) && typeof item.id === 'string' && typeof item.value === 'string')
			: type.type === 'list' || type.type === 'record' ? fields()
				: type.type !== 'set' || element(type.of))
	readable.set(type, found)
	return found
}

/**
 * 一個值照型別走一次（list 的每一筆、`record` 的每個欄位，遞迴），欄位名稱和純量照 `mapping` 換；型別對不上的部分照原樣。寫法之間的轉換（ID、`key`、傳輸值、編譯後的名稱）都用它。
 */
export type ValueMapping = Readonly<{
	/** 寫的欄位名稱是哪個欄位。 */
	field: (name: string, fields: readonly StoredField[]) => StoredField | undefined
	/** 換成什麼名稱；`taken` 是這一筆已經用掉的，`top` 是最外層的 `record`。 */
	name: (field: StoredField, fields: readonly StoredField[], taken: Readonly<Record<string, unknown>>, top: boolean) => string
	scalar: (value: unknown, type: StoredScalarType, path: readonly (string | number)[]) => unknown
	/** 找不到的欄位（照原樣留著）。 */
	unknown?: (name: string, fields: readonly StoredField[], path: readonly (string | number)[]) => void
	/** 同一筆前面已經寫過的欄位（例如 `key` 只差大小寫，或 `key` 和 ID 都寫）；後面的蓋過前面的。 */
	repeated?: (field: StoredField, path: readonly (string | number)[]) => void
}>

export function mapTypedValue(value: unknown, type: StoredNounType | undefined, lists: ListLookup | undefined, mapping: ValueMapping, path: readonly (string | number)[] = []): unknown {
	if (!type) return value
	const inside = (item: unknown, fields: readonly StoredField[], at: readonly (string | number)[]): unknown => {
		if (!isRecord(item)) return item
		const out: Record<string, unknown> = {}
		for (const [name, entry] of Object.entries(item)) {
			const field = mapping.field(name, fields)
			if (!field) {
				mapping.unknown?.(name, fields, [...at, name])
				out[name] = entry
			}
			// ref（D467）的值是對方識別欄位的值，照那個欄位的型別換。
			else {
				const target = mapping.name(field, fields, out, at.length === 0)
				if (Object.hasOwn(out, target)) mapping.repeated?.(field, [...at, name])
				out[target] = mapTypedValue(entry, fieldValueType(field.type, lists), lists, mapping, [...at, name])
			}
		}
		return out
	}
	if (type.type === 'list') return Array.isArray(value) ? value.map((item, index) => inside(item, type.fields, [...path, index])) : value
	return type.type === 'record' ? inside(value, type.fields, path) : mapping.scalar(value, type, path)
}

/** 決策表的欄和輸出能用的純量型別（11 §8：`bedrock/decision` 的值域）。 */
export type DecisionScalarType = StoredBooleanType | StoredNumericType | StoredEnumType

/**
 * 決策表的欄和輸出只收 boolean、integer、decimal、money、enum（11 §8）：duration、instant、text、集合和 `record` 的輸入欄和輸出都不收（D466、D484 (4)、D498 (3)）；
 * 集合先用 `contains`、`subset` 變成 boolean。
 */
export function isDecisionScalar(type: StoredNounType): type is DecisionScalarType {
	return type.type === 'boolean' || type.type === 'integer' || type.type === 'decimal' || type.type === 'money' || type.type === 'enum'
}

/** 決策表收得進的型別；收不進的（或沒有型別）是 undefined。 */
export function decisionScalar(type: StoredNounType | undefined): DecisionScalarType | undefined {
	return type && isDecisionScalar(type) ? type : undefined
}

/** 型別裡每個集合的 `of`（list 的欄位也算）和它在存放形式裡的位置。 */
export function setReferences(type: unknown, path = '/type'): readonly Readonly<{ path: string; target: string }>[] {
	if (!isRecord(type)) return []
	if (type.type === 'set') return isUuidV7(type.of) ? [{ path: jsonPointer(path, 'of'), target: type.of }] : []
	return typeFields(type, path).flatMap(field => setReferences(field.type, field.path))
}

/** 型別的欄位（list、`record`）和它的 `type` 的位置；其他型別沒有。 */
function typeFields(type: unknown, path: string): readonly Readonly<{ id: unknown; type: unknown; path: string }>[] {
	if (!isRecord(type) || (type.type !== 'list' && type.type !== 'record') || !Array.isArray(type.fields)) return []
	return type.fields.flatMap((field, index) => isRecord(field) ? [{ id: field.id, type: field.type, path: jsonPointer(jsonPointer(jsonPointer(path, 'fields'), index), 'type') }] : [])
}

/** 每個 ref 欄位和裝識別值的集合的 `list`（D467 (2)、補格式組 2d）和它在存放形式裡的位置。 */
export function refReferences(type: unknown, path = '/type'): readonly Readonly<{ path: string; target: string }>[] {
	if (!isRecord(type)) return []
	if (type.type === 'ref') return isUuidV7(type.list) ? [{ path: jsonPointer(path, 'list'), target: type.list }] : []
	if (type.type === 'set') return refReferences(type.of, jsonPointer(path, 'of'))
	return typeFields(type, path).flatMap(field => refReferences(field.type, field.path))
}

/** 沿用別的名詞的型別的欄位（`{ noun }`，D498 (3)）、或整個型別由它放寬而來（`{ noun, loosen }`）時指到的名詞，和它在存放形式裡的位置。 */
export function nounFieldReferences(type: unknown, path = '/type'): readonly Readonly<{ path: string; target: string }>[] {
	if (isRecord(type) && Object.hasOwn(type, 'noun')) return isUuidV7(type.noun) ? [{ path: jsonPointer(path, 'noun'), target: type.noun }] : []
	return typeFields(type, path).flatMap(field => nounFieldReferences(field.type, field.path))
}

/** 型別指到的全部名詞：集合的 `of`、ref 的 `list`、欄位的 `{ noun }`。 */
export function typeReferences(type: unknown, path = '/type'): readonly Readonly<{ path: string; target: string }>[] {
	return [...setReferences(type, path), ...refReferences(type, path), ...nounFieldReferences(type, path)]
}

/** 換成實際的型別之後的大小（{@link resolveNounTypes}）。 */
type Resolved = Readonly<{ type: StoredFieldType | StoredNounType; fields: number; depth: number }>

/**
 * 把欄位的 `{ noun }` 換成那個名詞的型別（遞移）。`types` 是形狀合法的型別（名詞 ID → 存放的型別）；回傳換得成的，換不成的（指到沒有型別的名詞，
 * 走得到循環，或換完超過 {@link MAX_RESOLVED_FIELDS}、{@link MAX_RECORD_DEPTH}）不在裡面。結果和給的順序無關。
 */
export function resolveNounTypes(types: ReadonlyMap<string, unknown>): ReadonlyMap<string, StoredNounType> {
	const memo = new Map<string, Resolved | undefined>()
	const open = new Set<string>()
	const nounType = (id: string): Resolved | undefined => {
		if (memo.has(id)) return memo.get(id)
		if (open.has(id) || !types.has(id)) return undefined
		open.add(id)
		const found = resolve(types.get(id) as Readonly<Record<string, unknown>>)
		open.delete(id)
		// list 名詞自己不算一層，裡面的清單算（和寫入時的檢查相同）。
		const kept = found && found.fields <= MAX_RESOLVED_FIELDS && found.depth - (found.type.type === 'list' ? 1 : 0) <= MAX_RECORD_DEPTH ? found : undefined
		memo.set(id, kept)
		return kept
	}
	const resolve = (type: Readonly<Record<string, unknown>>): Resolved | undefined => {
		if (Object.hasOwn(type, 'noun')) {
			const borrowed = nounType(type.noun as string)
			if (!borrowed) return undefined
			const target = Array.isArray(type.loosen) ? { ...borrowed, type: loosened(borrowed.type, type.loosen as readonly (readonly string[])[]) } : borrowed
			if (type.onlyIf) return { ...target, type: { ...requiredType(target.type), onlyIf: type.onlyIf } as StoredFieldType }
			return type.optional ? { ...target, type: { ...target.type, optional: true } as StoredFieldType } : target
		}
		if (type.type !== 'list' && type.type !== 'record') return { type: type as unknown as StoredFieldType, fields: 0, depth: 0 }
		let fields = 0
		let depth = 0
		const converted: StoredField[] = []
		for (const field of type.fields as readonly StoredField[]) {
			const inside = resolve(field.type)
			if (!inside) return undefined
			fields += 1 + inside.fields
			depth = Math.max(depth, inside.depth)
			converted.push(inside.type === field.type ? field : { ...field, type: inside.type as StoredFieldType })
		}
		// `onlyIf` 看的欄位不是 enum、或沒有那個值（B 級，D509）：修好之前當成可以不給。
		const settled = converted.map(field => field.type.onlyIf === undefined || onlyIfOf(field.type, converted) ? field : { ...field, type: { ...requiredType(field.type), optional: true } as StoredFieldType })
		return { type: { ...type, fields: settled } as unknown as StoredNounType, fields, depth: depth + 1 }
	}
	const result = new Map<string, StoredNounType>()
	for (const [id, type] of types) {
		// 沒有沿用的照原本的物件：既有的規格不多做、結果也不變。
		const found = nounFieldReferences(type).length === 0 && !brokenOnlyIf(type as StoredNounType) ? type as StoredNounType : nounType(id)?.type as StoredNounType | undefined
		if (found) result.set(id, found)
	}
	return result
}

/** 只看值本身的限制（樣式、範圍、長度、筆數）：放寬的欄位都不檢查。 */
const LIMITS: ReadonlySet<string> = new Set(['min', 'max', 'pattern', 'maxLength', 'maxItems', 'onlyIf'])

/**
 * 把 `paths` 的欄位放寬（`loosen`，11 §2）：可以不給，也不檢查樣式和範圍；型別的種類、`scale`、單位、enum 的值照舊。欄位的 ID 不變，所以和原本的名詞是同一種型別（D504 (1)）。指到不
 * 存在的欄位、識別欄位的路徑不放寬（{@link loosenIssues}）。
 */
function loosened<Type extends StoredFieldType | StoredNounType>(type: Type, paths: readonly (readonly string[])[]): Type {
	if (type.type !== 'list' && type.type !== 'record') return type
	return { ...type, fields: type.fields.map((field) => {
		const own = paths.filter(path => path[0] === field.id)
		if (own.length === 0) return field
		const inside = loosened(field.type, own.filter(path => path.length > 1).map(path => path.slice(1)))
		if (!own.some(path => path.length === 1) || (type.type === 'list' && type.identity === field.id)) return { ...field, type: inside }
		const free = (value: object) => Object.fromEntries(Object.entries(value).filter(([key]) => !LIMITS.has(key)))
		return { ...field, type: { ...free(inside), ...(inside.type === 'set' && typeof inside.of !== 'string' ? { of: free(inside.of) } : {}), optional: true } as StoredFieldType }
	}) }
}

/** `loosen` 指到不存在的欄位或識別欄位（B 級，D472）：在存放形式裡的位置和說明。`noun` 給沿用的名詞實際的型別，沒有型別時那個名詞自己會報。 */
export function loosenIssues(stored: unknown, noun: (id: string) => Readonly<{ key: string; type?: StoredNounType }> | undefined): readonly Readonly<{ path: string; message: string }>[] {
	const found: { path: string; message: string }[] = []
	mapLoosen(stored, (item, target, path) => {
		const source = typeof target === 'string' ? noun(target) : undefined
		if (!source?.type || !Array.isArray(item)) return item
		let here: StoredFieldType | StoredNounType | undefined = source.type
		let holder: StoredFieldType | StoredNounType | undefined
		let field: StoredField | undefined
		for (const step of item) {
			holder = here
			field = here?.type === 'list' || here?.type === 'record' ? here.fields.find(candidate => candidate.id === step) : undefined
			here = field?.type
		}
		if (!field) found.push({ path, message: `loosen names ${item.join('.')}, which is not a field of the noun ${source.key}; until it is fixed nothing is loosened there (11 §2, D472).` })
		else if (holder?.type === 'list' && holder.identity === field.id) found.push({ path, message: `loosen names ${field.key}, the identity of its list; an identity always has a value, so it is not loosened (11 §2, D467).` })
		return item
	})
	return found
}

/** 直接寫的型別裡有沒有看的欄位不是 enum 的 `onlyIf`（B 級，D509）。 */
export function brokenOnlyIf(type: StoredFieldType | undefined): boolean {
	return (type?.type === 'list' || type?.type === 'record') && type.fields.some(field => (field.type.onlyIf !== undefined && !onlyIfOf(field.type, type.fields)) || brokenOnlyIf(field.type))
}

/**
 * ref 的 `list` 指錯（B 級的資料不一致，D467、D472）：`target` 是 `list` 指到的資源（沒有時是不存在；`type` 是存放的型別，由別的名詞放寬而來時 `actual` 是實際的型別：展開後的元素 ID 會重複，寫法只查存放的），回傳問題的說明；指到有識別欄位的 list 名詞時回傳 undefined。
 */
export function refIssue(list: string, target: Readonly<{ kind: string; type?: unknown; actual?: StoredNounType }> | undefined): string | undefined {
	const tail = 'a ref points to a list noun with an identity, and holds the identity of one of its items (11 §2, D467).'
	if (!target) return `list names ${list}, which does not exist; ${tail}`
	if (target.kind !== 'noun') return `list names the ${target.kind} ${list}; ${tail}`
	const type: unknown = target.actual ?? target.type
	if (!isRecord(type) || type.type !== 'list') return `list names the noun ${list}, ${isRecord(type) && Object.hasOwn(type, 'noun') ? 'whose type is not valid' : 'which is not a list'}; ${tail}`
	if (validateNounType(target.type, '/type', 'storage').length > 0) return `list names the list noun ${list}, whose type is not valid; ${tail}`
	if (!identityField(type as unknown as StoredListType)) return `list names the list noun ${list}, which has no identity; ${tail}`
	return undefined
}

/**
 * 欄位沿用的名詞（`{ noun }`，D485、D498 (3)）指錯（B 級的資料不一致，D472）：`target` 是它指到的資源（沒有時是不存在），回傳問題的說明；指到有合法型別的名詞時回傳
 * undefined（繞回自己、換成實際的型別之後太大另外報）。
 */
export function nounFieldIssue(noun: string, target: Readonly<{ kind: string; type?: unknown }> | undefined): string | undefined {
	const tail = 'a field takes the type of a noun (11 §2, D485, D498, D508).'
	if (!target) return `noun names ${noun}, which does not exist; ${tail}`
	if (target.kind !== 'noun') return `noun names the ${target.kind} ${noun}; ${tail}`
	if (!isRecord(target.type)) return `noun names the noun ${noun}, which has no type; ${tail}`
	if (validateNounType(target.type, '/type', 'storage').length > 0) return `noun names the noun ${noun}, whose type is not valid; ${tail}`
	return undefined
}

/**
 * 集合的 `of` 指錯（B 級的資料不一致，D466、D472）：`target` 是 `of` 指到的資源（沒有時是不存在），回傳問題的說明；指到 enum 名詞時回傳 undefined。
 */
export function setOfIssue(of: string, target: Readonly<{ kind: string; type?: unknown }> | undefined): string | undefined {
	if (!target) return `of names ${of}, which does not exist; a set's values are the values of an enum noun (11 §2, D466).`
	if (target.kind !== 'noun') return `of names the ${target.kind} ${of}; a set's values are the values of an enum noun (11 §2, D466).`
	if (!isRecord(target.type) || target.type.type !== 'enum') return `of names the noun ${of}, which is not an enum; a set's values are the values of an enum noun (11 §2, D466).`
	return undefined
}

/** 型別裡（包括巢狀的）`onlyIf` 看的欄位：ID → `key`。 */
export function fieldKeysOf(type: unknown): readonly (readonly [string, string])[] {
	if (!isRecord(type) || !Array.isArray(type.fields)) return []
	const fields = type.fields.filter(isRecord)
	const governors = new Set(fields.flatMap(field => isRecord(field.type) && isRecord(field.type.onlyIf) ? Object.keys(field.type.onlyIf) : []))
	return fields.flatMap((field): readonly (readonly [string, string])[] => [
		...(typeof field.id === 'string' && typeof field.key === 'string' && governors.has(field.id) ? [[field.id, field.key] as const] : []),
		...fieldKeysOf(field.type),
	])
}
