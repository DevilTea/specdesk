import { canonicalExpressionDecimal, checkExpressionShape } from 'bedrock/expression'

import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, jsonValueNestingExceeds, type Diagnostic, type JsonObject } from '../../domain/validation'
import { CLAIM_INVALID, claimReferences, isHappens, ruleClaims, validateClaims, walkHappens, type StoredClaim } from './claim-format'
import type { CheckScope } from './grades'
import { memberPathProblem } from './lifecycle'
import { lifecycleCompiledName } from './lifecycle-elements'
import { compiledNamesToIds, hasLoosen, NOUN_TYPE_INVALID, enterItem, isFieldForm, isFormulaListForm, isInnerListForm, isItemListForm, itemRead, nounFieldReferences, normalizeStoredNounType, nounTypeElements, storedUnitIssue, validateNounType, type StoredListSource, type NounTypeElement, type ReachedItem, reached, readsList, type StoredNounType } from './noun-type'

/**
 * Rule 的 `expression`：公式和 Predicate 的存放格式（W-03d；11 §2「公式和 Predicate」〔推得：D57、D321、D324、D343〕，D343、D344）。
 *
 * ```text
 * expression: {
 *   formulas?:   { <公式 ID>: { key, title?, type: <純量型別> | { noun: <名詞 ID> }, expression: <運算式> } },
 *   predicates?: { <Predicate ID>: { key, title?, predicate: <Predicate> } },
 *   properties?: { <性質 ID>: { key, title?, assume?: <Predicate>, followUp?: { <名詞 ID>: <運算式> | <list 的改法> }, holds: <Predicate> } },
 *   effects?:    [{ outcome: <結果 ID>, set: { <名詞 ID>: <運算式> | <list 的改法> } }],
 *   claims?:     { <主張 ID>: … }   （`claim-format.ts`，還沒有開放）
 * }
 * <list 的改法> = { op: "map", as?, set: { <欄位 ID>: <運算式> } }
 *   | { edit: { remove?: { as?, where: <Predicate> }, change?: { as?, where?: <Predicate>, set: { <欄位 ID>: <運算式> } }, add?: [{ record: { <欄位 ID>: <運算式> } }] } }
 *   | { formula: <清單公式 ID> }
 * ```

 * - **效果**（`effects`，建模擴充第 4 步；11 §7.3「錨在操作上」〔共識：D463〕，D489）：錨在操作上的 `effect` Rule 寫「某個結果把名詞改成什麼」。`set` 重用性質
 *   `followUp` 的形狀（名詞 ID → 由操作前的值算出的新值，list 名詞用 `map` 改每一筆的欄位，用 `edit` 移除、改、新增幾筆，或整份換成一個清單公式）。一筆效果對一個結果，`outcome` 要是這條 Rule 某個 `effect` 錨點的
 *   結果（同一個資源裡的欄位組合，寫入時拒絕，`anchors.ts`）；同一個結果只能寫一筆。改了結果的 `changes`、`returns` 都沒列的名詞、寫了有 `definedBy` 的名詞是 validate 的 B 級
 *   （`index-contributors.ts`，D463、D468、D486）。
 * - **Lifecycle 的狀態**（`{ state: { lifecycleId, member? }, in: [<狀態 ID>…] }`，D463 (2)）：Predicate 的一種，「那份 Lifecycle（member 路徑指到的 FSM）目前的狀態在這幾個
 *   狀態裡」。編譯時那個 member 的狀態是一個 enum 變數（值域是那台 FSM 的全部狀態，和決策表的 Lifecycle 欄相同，D282），`in` 換成 bedrock 的 `in`；不升 bedrock 的
 *   格式版本（D344：SpecDesk 的詞彙留在 specdesk）。Lifecycle 不存在、狀態不在那台 FSM 裡是 validate 的 B 級。
 *
 * - **元素**：公式和 Predicate 以元素 ID（工具配發的 UUIDv7）為 key；`key` 進 Workspace 的名稱空間（D324、D341，`names.ts`），在這條
 *   Rule 裡也不重複（比對用 ASCII 小寫，和名稱空間相同）。`title` 選填、一行。
 * - **運算式**：形狀照 `bedrock/expression` 的 `ExpressionNode`、`ExpressionPredicate`，引用改成 ID（D324、D343）：`{ noun }`、`{ formula }`、
 *   `{ predicate }`、`sum`、`count`、`unionOver`、`intersectOver`、`forall`、`exists` 的 `list` 存名詞的 ID，`record` 名詞裡面的清單 `{ noun, follow }`（D508），或外面那一筆裡面的清單 `{ field, of?, follow? }`（D487 (2)）；`as` 替一筆取代號，欄位的 `of` 說讀的是哪一筆，兩個都照寫的存；`{ field }` 和沿 ref 讀的 `follow` 存欄位的 ID，
 *   enum 字面值的 `value` 存 enum 值的 ID（D358、D467）。公式的 `type`
 *   可以直接寫純量型別（直接寫的 enum 照名詞 enum 的寫法，值是帶 ID 的元素，D358），也可以寫 `{ noun }` 沿用純量名詞的型別；加 `optional: true` 是可以沒有值（D498 (1)），兩種寫法都可以加。
 * - **數值**：字面值的值寫入時轉成正規形式（D369），帶單位的字面值的 `unit` 是正規的存放形式（D359、D366）。
 * - **主張**（`claims`，17 §2〔共識：D555、D560〕）：以元素 ID 為 key，格式在 `claim-format.ts`；還沒有開放寫入。
 * - **作者撰寫的性質**（`properties`，W-03g2；11 §6「撰寫格式」〔共識：D361〕）：以元素 ID 為 key。`assume` 是來源輸入要滿足的 Predicate；`followUp` 是第二組
 *   輸入，名詞 ID → 由來源輸入算出的新值，list 名詞用 `{ op: "map", set }` 改每一筆的欄位（欄位 ID → 運算式），或照效果的寫法用 `edit`、`{ formula }`；`holds` 是要成立的 Predicate，引用加上
 *   `run: "followUp"` 時讀第二組輸入的值（只有寫了 `followUp` 的性質可以用）。性質不被引用，不進名稱空間，`key` 只在這條 Rule 的性質之間不重複
 *   〔推得：D324〕。寫入時拒絕的診斷碼是 {@link PROPERTY_INVALID}。
 *
 * **寫入時拒絕**（11 §2〔推得：D250〕，{@link validateRuleExpression}）：形狀不對（交給 bedrock 的只檢查形狀的入口，引用先換成 ID 衍生
 * 的名稱）；元素的 `key` 在這條 Rule 裡重複；引用的格式不是 ID；元素 ID 重複或格式不對。閉包都在這條 Rule 裡時的型別、幣別、單位、scale
 * 和循環錯誤在 `expression-compile.ts`（{@link import('./expression-compile').localExpressionIssues}）；閉包用到別的資源時是 validate 的
 * error（D110、21 §4）。
 */

/** 存放的公式和 Predicate。 */
export type StoredFormula = Readonly<{ key: string; title?: string; type: StoredNounType | Readonly<{ noun: string; optional?: true }>; expression: unknown }>
export type StoredPredicate = Readonly<{ key: string; title?: string; predicate: unknown }>
/** 存放的性質（D361）。`followUp` 的 key 是名詞 ID；list 名詞的值是 `{ op: 'map', set: { <欄位 ID>: 運算式 } }`。 */
export type StoredProperty = Readonly<{ key: string; title?: string; assume?: unknown; followUp?: Readonly<Record<string, unknown>>; holds: unknown }>
export type StoredRuleExpression = Readonly<{ formulas?: Readonly<Record<string, StoredFormula>>; predicates?: Readonly<Record<string, StoredPredicate>>; properties?: Readonly<Record<string, StoredProperty>>; effects?: readonly StoredEffect[]; claims?: Readonly<Record<string, StoredClaim>> }>

/** 定義的種類（名稱空間裡的種類，`names.ts`）。 */
export type DefinitionKind = 'formula' | 'predicate'

/** 寫入時拒絕的診斷碼（設計第三版 §3.9）。 */
export const EXPRESSION_INVALID = 'semantic.expression_invalid'

/** 性質寫入時拒絕的診斷碼（設計第三版 §3.9）。 */
export const PROPERTY_INVALID = 'semantic.property_invalid'

/**
 * 一個運算式或 Predicate 的 JSON 最多幾層巢狀：Rule 檔整份最多 `MAX_JSON_DEPTH`（64）層，運算式在檔案的第 5 層（`expression`、`formulas`、
 * 元素、`expression`），留一點餘裕。轉換和檢查都是遞迴的，先用不遞迴的方式量深度，太深的直接拒絕，不會用完堆疊（實作的上限）。
 */
export const MAX_EXPRESSION_JSON_DEPTH = 56

/** 運算式太深（{@link MAX_EXPRESSION_JSON_DEPTH}）時的診斷。 */
export function expressionTooDeep(path: string): Diagnostic {
	return { code: EXPRESSION_INVALID, path, message: `The expression nests deeper than ${MAX_EXPRESSION_JSON_DEPTH} JSON levels; split it into several formulas (11 §2).` }
}

/** 一條 Rule 最多幾個公式和 Predicate（實作的上限，不是規格）。 */
export const MAX_RULE_DEFINITIONS = 200

/** 一條 Rule 最多幾個性質（實作的上限，不是規格）。 */
export const MAX_RULE_PROPERTIES = 200

const KEY_PATTERN = /^[a-z][A-Za-z0-9]*$/u
const MAX_KEY_LENGTH = 64
const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/u
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u

/** 運算式裡的一個引用：位置（相對於 Rule 的 JSON pointer）、種類、目標 ID。 */
export type ExpressionReference = Readonly<{
	path: string
	/**
	 * `noun`：`{ noun }`，或性質的 `followUp` 改的純量名詞；`list`：`sum` 的 `list`，或性質的 `followUp` 用 `map` 改的 list 名詞；`typeNoun`：公式的 `type: { noun }`；`formula`、`predicate`；`output`：決策表的輸出 `{ output }`（D468，編譯成 bedrock 的名詞，值域是輸出的型別）；`field`：`{ field }`
	 * （`list` 是那個 `sum` 的 list 名詞），或性質的 `followUp` 的 `map` 改的欄位（`list` 是那個 list 名詞），或沿 ref 讀的 `follow` 的一步（`via` 不空）；
	 * `enumValue`：enum 字面值。`sum`、`count`、`unionOver`、`intersectOver`、`forall`、`exists` 的 `list` 都是 `list`（D467）。
	 */
	kind: 'noun' | 'list' | 'typeNoun' | 'formula' | 'predicate' | 'output' | 'field' | 'enumValue' | 'state' | 'happens' | 'with' | 'subject'
	target: string
	/** `field` 所在的 `sum`（或其他逐筆的運算）的 list 名詞（格式正確時）。 */
	list?: string
	/** `field` 所在的逐筆的運算讀的是一筆裡面的清單（D508、D487 (2)）時，那一份清單；這時沒有 `list`。 */
	items?: Exclude<StoredListSource, string>
	/** `noun`：逐筆讀這個名詞裡面的清單（運算的 `list` 寫 `{ noun, follow }`，D508）。 */
	source?: true
	/** `noun`、`typeNoun`：這裡可以放整份清單（`record` 的欄位的值、`eq` 和 `neq` 的一邊、欄位沿用的型別，D508）。 */
	whole?: true
	/**
	 * 沿 ref 讀（D467 (3)）：`{ field, follow }` 的 `follow` 的一步是 `field`，`list` 是逐筆的那個 list 名詞，`via` 是從那個 list 走到這一步經過的 ref 欄位
	 * （第一個在 `list` 裡，之後每一個在前一個 ref 指到的 list 裡）。欄位在哪個 list 要用名詞的型別解析（`expression-compile.ts` 的 {@link followedList}）。
	 */
	via?: readonly string[]
	/** 讀名詞或公式的 `record` 裡面的欄位（`{ noun, follow }`、`{ formula, follow }`，D498 (3)）：`via` 從哪裡開始走（不在 `list` 的一筆裡）。 */
	base?: Readonly<{ kind: 'noun' | 'formula'; id: string }>
	/** `{ record: { <欄位 ID>: … } }` 寫的欄位：屬於哪一個 `record` 由它要放進去的地方決定，交給 bedrock 的型別檢查。 */
	written?: true
	/** 引用所在的定義（公式、Predicate 或性質的 ID；效果是它的結果 ID）。 */
	definition: string
	/** `state`（D463）：`target` 是 Lifecycle 的 ID，`member` 是 member 路徑，`states` 是 `in` 列的狀態 ID。 */
	member?: readonly string[]
	states?: readonly string[]
	/** `happens`（主張，17 §2）：`target` 是操作的 ID，`outcome` 是指定的結果，`given` 是 `with` 寫的名詞（每一個另外有一筆 `with`）。`subject` 是主張的 `for` 列的名詞。 */
	outcome?: string
	given?: readonly string[]
}>

/** 一條 Rule 裡的一個定義（公式或 Predicate），依 ID 排序。 */
export type RuleDefinition = Readonly<{ kind: DefinitionKind; id: string; key: string; title?: string; path: string; formula?: StoredFormula; predicate?: StoredPredicate }>

/** 公式、Predicate 在持有它的 Rule 檔案裡的位置（JSON pointer）：它的診斷都在這裡（`expression-sampling.ts`）。 */
export function definitionPath(kind: DefinitionKind, id: string): string {
	return `/expression/${kind === 'formula' ? 'formulas' : 'predicates'}/${id}`
}

/** 一條 Rule 的 `expression` 裡的定義（不合法的略過）；依種類、ID 排序。 */
export function ruleDefinitions(expression: unknown): readonly RuleDefinition[] {
	if (!isRecord(expression)) return []
	const found: RuleDefinition[] = []
	for (const [section, kind] of [['formulas', 'formula'], ['predicates', 'predicate']] as const) {
		const map = expression[section]
		if (!isRecord(map)) continue
		for (const id of Object.keys(map).sort()) {
			const element = map[id]
			if (!isUuidV7(id) || !isRecord(element) || typeof element.key !== 'string') continue
			found.push({ kind, id, key: element.key, ...(typeof element.title === 'string' ? { title: element.title } : {}), path: definitionPath(kind, id), ...(kind === 'formula' ? { formula: element as unknown as StoredFormula } : { predicate: element as unknown as StoredPredicate }) })
		}
	}
	return found
}

/** 一條 Rule 裡的一個性質（D361）。 */
export type RuleProperty = Readonly<{ id: string; key: string; title?: string; path: string; property: StoredProperty }>

/** 一條 Rule 的 `expression.properties`（不合法的略過）；依 ID 排序。 */
export function ruleProperties(expression: unknown): readonly RuleProperty[] {
	if (!isRecord(expression) || !isRecord(expression.properties)) return []
	const found: RuleProperty[] = []
	for (const id of Object.keys(expression.properties).sort()) {
		const element = expression.properties[id]
		if (!isUuidV7(id) || !isRecord(element) || typeof element.key !== 'string') continue
		found.push({ id, key: element.key, ...(typeof element.title === 'string' ? { title: element.title } : {}), path: `/expression/properties/${id}`, property: element as unknown as StoredProperty })
	}
	return found
}

/**
 * 運算式（存放的形式）換成 bedrock 的形式：引用的 ID 換成 ID 衍生的名稱（D337、D343）；記下每個引用。`issues` 收集引用的格式錯誤
 * （不是 ID）和字面值的單位不是存放的形式。不認得的形狀照原樣，由 bedrock 的形狀檢查報。
 */
export type WalkContext = Readonly<{
	definition: string
	references: ExpressionReference[]
	issues?: Diagnostic[]
	/** 引用換成什麼：預設是 ID 衍生的名稱。 */
	name?: (kind: ExpressionReference['kind'], id: string) => string
	/**
	 * 由定義算出的名詞（D468）：`{ noun }` 換成它的定義（編譯用，`definition-graph.ts`）。回傳 undefined 時照一般的名詞。`run` 是引用帶的 `run`（性質的
	 * `holds` 讀第二組輸入，D361），換成的定義照樣帶。`inItem` 是引用在逐筆求值的地方。
	 */
	substitute?: (noun: string, run: unknown, inItem: boolean) => unknown
	/** `{ output }` 換成讀公式還是名詞（預設）：由表的輸入算出的輸出是公式（D542，`expression-compile.ts` 的 `extra.outputs`）。 */
	computedOutput?: (output: string) => boolean
	/** `{ state, in }`（D463）換成什麼：編譯時換成那個狀態變數的 `in`（`expression-compile.ts`）；沒給時換成只為了形狀檢查的佔位。 */
	state?: (reference: ExpressionReference) => unknown
	/** 在主張（`expression.claims`）裡：可以寫 `{ happens }`（17 §2）。其他地方寫了是 {@link CLAIM_INVALID}。 */
	happens?: true | undefined
}>

/** 格式錯誤改用持有者的診斷碼；`{ happens }` 寫錯地方維持 {@link CLAIM_INVALID}。 */
const under = (code: string) => (issue: Diagnostic): Diagnostic => issue.code === CLAIM_INVALID ? issue : { ...issue, code }

function refName(context: WalkContext, kind: ExpressionReference['kind'], id: string): string {
	return context.name ? context.name(kind, id) : lifecycleCompiledName(id)
}

/** 讀欄位的運算式讀的是哪一份清單的一筆。 */
function scopeOf(value: Readonly<Record<string, unknown>>, items: ReachedItem | undefined): Pick<ExpressionReference, 'list' | 'items'> {
	const list = itemRead(value, items)?.list
	return list === undefined ? {} : typeof list === 'string' ? { list } : { items: list }
}

function idAt(context: WalkContext, value: unknown, path: string, kind: ExpressionReference['kind'], label: string, extra: Pick<ExpressionReference, 'list' | 'items' | 'source' | 'whole'> = {}): string | undefined {
	if (!isUuidV7(value)) {
		context.issues?.push({ code: EXPRESSION_INVALID, path, message: `${label} is stored as the internal ID (a lowercase UUIDv7) of its target (D324); write names only through write_semantic_nodes, which turns them into IDs.` })
		return undefined
	}
	context.references.push({ path, kind, target: value, definition: context.definition, ...extra })
	return value
}

/**
 * 逐筆的運算的 `list`：list 名詞、清單公式的結果、`record` 名詞裡面的清單（D508），或外面讀到的一筆裡面的清單（D487 (2)）；`item` 是進到這個運算的一筆裡面。其他寫法照原樣，由 bedrock 的形狀檢查報。
 */
function walkListSource(operator: Readonly<Record<string, unknown>>, path: string, context: WalkContext, items: ReachedItem | undefined): Readonly<{ list?: unknown; item: ReachedItem }> {
	const { list: value } = operator
	const label = `The list of ${String(operator.op)}`
	const item = enterItem(operator, items)
	if (isFormulaListForm(value)) return { list: walkNode(value, path, context), item: isUuidV7(value.formula) ? item : reached(undefined, operator.as, items) }
	if (isItemListForm(value)) return { list: walkField(value, path, context, items), item }
	if (isInnerListForm(value)) {
		const id = idAt(context, value.noun, `${path}/noun`, 'noun', label, { source: true })
		const follow = walkFollow(value.follow, path, context, [], id === undefined ? {} : { base: { kind: 'noun', id } })
		return { list: { noun: id === undefined ? value.noun : refName(context, 'noun', id), follow }, item: id !== undefined && value.follow.every(isUuidV7) ? item : reached(undefined, operator.as, items) }
	}
	if (isRecord(value)) return { list: value, item }
	const id = idAt(context, value, path, 'list', label)
	return id === undefined ? { ...(value === undefined ? {} : { list: value }), item: reached(undefined, operator.as, items) } : { list: refName(context, 'list', id), item }
}

/** `{ field, of, follow }`：`field` 和 `follow` 的每一步是欄位 ID（D467 (3)、D498 (3)）；`of` 是代號，照原樣（D487 (2)）。 */
function walkField(value: Readonly<Record<string, unknown>>, path: string, context: WalkContext, items: ReachedItem | undefined): unknown {
	const from = scopeOf(value, items)
	const id = idAt(context, value.field, `${path}/field`, 'field', 'A field reference', from)
	const follow = Array.isArray(value.follow) ? walkFollow(value.follow, path, context, typeof value.field === 'string' ? [value.field] : [], from) : undefined
	return { ...value, field: id === undefined ? value.field : refName(context, 'field', id), ...(follow ? { follow } : {}) }
}

/** `whole`：這個位置可以放整份清單（`record` 的欄位的值、`eq` 和 `neq` 的一邊，D508）。 */
export function walkNode(value: unknown, path: string, context: WalkContext, items?: ReachedItem, whole = false): unknown {
	if (!isRecord(value)) return value
	if (Object.hasOwn(value, 'literal')) {
		const literal = value.literal
		if (!isRecord(literal)) return value
		if (literal.type === 'enum') {
			const id = idAt(context, literal.value, `${path}/literal/value`, 'enumValue', 'An enum literal\'s value')
			return { ...value, literal: { ...literal, value: id === undefined ? literal.value : refName(context, 'enumValue', id) } }
		}
		// 集合字面值（D466）：每一項是 enum 值的 ID，和 enum 字面值一樣。寫了 `of` 的是文字或整數的集合，值照原樣，由 bedrock 檢查（補格式組 2d）。
		if (literal.type === 'set' && !Object.hasOwn(literal, 'of') && Array.isArray(literal.values)) {
			const values = literal.values.map((item, index) => {
				const id = idAt(context, item, `${path}/literal/values/${index}`, 'enumValue', 'A set literal\'s value')
				return id === undefined ? item : refName(context, 'enumValue', id)
			})
			return { ...value, literal: { ...literal, values } }
		}
		if (Object.hasOwn(literal, 'unit')) {
			const problem = storedUnitIssue(literal.unit)
			if (problem) context.issues?.push({ code: EXPRESSION_INVALID, path: `${path}/literal/unit`, message: `${problem}.` })
		}
		return value
	}
	// 組一筆 `record`（D498 (3)）：`{ record: { <欄位 ID>: <運算式> } }`。
	if (Object.hasOwn(value, 'record') && isRecord(value.record) && Object.keys(value).length === 1) {
		const record: Record<string, unknown> = {}
		for (const [field, item] of Object.entries(value.record)) {
			const at = jsonPointer(`${path}/record`, field)
			const id = isUuidV7(field) ? field : undefined
			if (id === undefined) idAt(context, field, at, 'field', 'A field of a record')
			else context.references.push({ path: at, kind: 'field', target: id, definition: context.definition, written: true })
			record[id === undefined ? field : refName(context, 'field', id)] = walkNode(item, at, context, items, true)
		}
		return { record }
	}
	if (isFieldForm(value)) return walkField(value, path, context, items)
	// 讀名詞、公式的 `record` 裡面的欄位（D498 (3)）：`{ noun, follow }`、`{ formula, follow }`，性質的 `holds` 裡可以另外帶 `run`。
	for (const kind of ['noun', 'formula'] as const) {
		if (!Object.hasOwn(value, kind) || !Array.isArray(value.follow) || !Object.keys(value).every(key => key === kind || key === 'follow' || key === 'run')) continue
		const id = idAt(context, value[kind], `${path}/${kind}`, kind, `A ${kind} reference`)
		const follow = walkFollow(value.follow, path, context, [], id === undefined ? {} : { base: { kind, id } })
		const substituted = id !== undefined && kind === 'noun' ? context.substitute?.(id, value.run, items !== undefined) : undefined
		if (isRecord(substituted)) return { ...substituted, follow }
		return { ...value, [kind]: id === undefined ? value[kind] : refName(context, kind, id), follow }
	}
	// 引用：只有一個 key，或另外帶 `run`（性質的 `holds` 裡讀第二組輸入，D361；能不能寫、值對不對由 bedrock 的形狀檢查報）。
	if (Object.keys(value).length === 1 || (Object.keys(value).length === 2 && Object.hasOwn(value, 'run'))) {
		for (const kind of ['noun', 'formula', 'output'] as const) {
			if (!Object.hasOwn(value, kind)) continue
			const id = idAt(context, value[kind], `${path}/${kind}`, kind, `A ${kind === 'output' ? 'decision table output' : kind} reference`, whole && kind === 'noun' ? { whole: true } : {})
			if (id === undefined) return value
			// 決策表的輸出（D468）：bedrock 沒有輸出的節點，編譯成以輸出 ID 衍生名稱的名詞，值域是輸出的型別（每張表各自檢查，交接的假設說明照舊）。
			if (kind === 'output') {
				const { output: _output, ...rest } = value
				void _output
				return { ...rest, [context.computedOutput?.(id) ? 'formula' : 'noun']: refName(context, 'output', id) }
			}
			if (kind === 'noun') {
				const substituted = context.substitute?.(id, value.run, items !== undefined)
				if (substituted !== undefined) return substituted
			}
			return { ...value, [kind]: refName(context, kind, id) }
		}
	}
	const copy: Record<string, unknown> = { ...value }
	// 逐筆的運算（`sum`、D467 的 `count(list, where)`、D466 的 `unionOver`、`intersectOver`、D498 的 `collect`）：`list` 是一份清單，`of`、`where`、`orderBy` 逐筆讀它的欄位。集合的
	// `count` 寫 `arg`，照一般的運算。
	if (readsList(value) && value.op !== 'forall' && value.op !== 'exists') {
		const { list: walked, item } = walkListSource(value, `${path}/list`, context, items)
		if (walked !== undefined) copy.list = walked
		if (Object.hasOwn(value, 'of')) copy.of = walkNode(value.of, `${path}/of`, context, item)
		if (Object.hasOwn(value, 'where')) copy.where = walkPredicate(value.where, `${path}/where`, context, item)
		if (Array.isArray(value.orderBy)) copy.orderBy = value.orderBy.map((key: unknown, index) => isRecord(key) && Object.hasOwn(key, 'by') ? { ...key, by: walkNode(key.by, `${path}/orderBy/${index}/by`, context, item) } : key)
		// 取前幾筆的 `limit` 在清單外面求。
		if (Object.hasOwn(value, 'limit')) copy.limit = walkNode(value.limit, `${path}/limit`, context, items)
		return copy
	}
	if (value.op === 'if') {
		if (Object.hasOwn(value, 'condition')) copy.condition = walkPredicate(value.condition, `${path}/condition`, context, items)
		for (const branch of ['then', 'else']) if (Object.hasOwn(value, branch)) copy[branch] = walkNode(value[branch], `${path}/${branch}`, context, items, whole)
		return copy
	}
	if (Object.hasOwn(value, 'arg')) copy.arg = walkNode(value.arg, `${path}/arg`, context, items)
	if (Array.isArray(value.args)) copy.args = value.args.map((item, index) => walkNode(item, `${path}/args/${index}`, context, items, whole && value.op === 'coalesce'))
	return copy
}

/** 公式型別沿用的名詞：`{ noun }`，和直接寫的 `record` 的欄位的 `{ noun }`（D498 (3)）。 */
export function formulaTypeReferences(type: unknown, path: string, definition: string): readonly ExpressionReference[] {
	// 沿用 list 名詞的是清單公式；清單公式一定有值，寫了 `optional` 的不收。
	if (isRecord(type) && Object.hasOwn(type, 'noun')) return typeof type.noun === 'string' ? [{ path: `${path}/noun`, kind: 'typeNoun', target: type.noun, definition, ...(type.optional === true ? {} : { whole: true as const }) }] : []
	return nounFieldReferences(type, path).map(reference => ({ ...reference, kind: 'typeNoun' as const, definition, whole: true as const }))
}

/** `follow` 的每一步是欄位 ID；記成引用，`via` 是走到這一步經過的欄位。 */
function walkFollow(steps: readonly unknown[], path: string, context: WalkContext, start: readonly string[], from: Pick<ExpressionReference, 'list' | 'items' | 'base'>): readonly unknown[] {
	const via = [...start]
	return steps.map((step, index) => {
		const id = isUuidV7(step) ? step : undefined
		if (id === undefined) idAt(context, step, `${path}/follow/${index}`, 'field', 'A field read along a ref or a record')
		else context.references.push({ path: `${path}/follow/${index}`, kind: 'field', target: id, definition: context.definition, ...from, via: [...via] })
		if (typeof step === 'string') via.push(step)
		return id === undefined ? step : refName(context, 'field', id)
	})
}

export function walkPredicate(value: unknown, path: string, context: WalkContext, items?: ReachedItem): unknown {
	if (!isRecord(value)) return value
	if (Object.hasOwn(value, 'state')) return walkState(value, path, context)
	if (isHappens(value)) return walkHappens(value, path, context, items)
	if (Object.hasOwn(value, 'predicate') && (Object.keys(value).length === 1 || (Object.keys(value).length === 2 && Object.hasOwn(value, 'run')))) {
		const id = idAt(context, value.predicate, `${path}/predicate`, 'predicate', 'A predicate reference')
		return id === undefined ? value : { ...value, predicate: refName(context, 'predicate', id) }
	}
	// `forall`、`exists`（D467 (3)）：`holds` 逐筆讀 `list` 的欄位。
	if (value.op === 'forall' || value.op === 'exists') {
		const { list: walked, item } = walkListSource(value, `${path}/list`, context, items)
		return { ...value, ...(walked === undefined ? {} : { list: walked }), ...(Object.hasOwn(value, 'holds') ? { holds: walkPredicate(value.holds, `${path}/holds`, context, item) } : {}) }
	}
	if (!Array.isArray(value.args)) return value
	const copy: Record<string, unknown> = { ...value }
	if (value.op === 'all' || value.op === 'any' || value.op === 'not') copy.args = value.args.map((item, index) => walkPredicate(item, `${path}/args/${index}`, context, items))
	else if (value.op === 'in') copy.args = value.args.map((item, index) => index === 1 && Array.isArray(item) ? item.map((option, at) => walkNode(option, `${path}/args/1/${at}`, context, items)) : walkNode(item, `${path}/args/${index}`, context, items))
	else copy.args = value.args.map((item, index) => walkNode(item, `${path}/args/${index}`, context, items, value.op === 'eq' || value.op === 'neq'))
	return copy
}

/** `{ state }` 的欄位（D463）。 */
const STATE_FIELDS = ['state', 'in']
/** `in` 最多幾個狀態（實作的上限）。 */
const MAX_STATE_OPTIONS = 1000
/** 只為了形狀檢查的佔位（沒有 {@link WalkContext.state} 時）。 */
const STATE_PLACEHOLDER = Object.freeze({ op: 'in', args: [{ noun: 'lifecycleState' }, [{ literal: { type: 'enum', value: 'lifecycleState' } }]] })

/**
 * `{ state: { lifecycleId, member? }, in: [<狀態 ID>…] }`（D463 (2)）：格式（寫入時拒絕）記進 `context.issues`，引用記成 `state`（目標是 Lifecycle），換成
 * {@link WalkContext.state} 給的節點。
 */
function walkState(value: Readonly<Record<string, unknown>>, path: string, context: WalkContext): unknown {
	const issue = (at: string, message: string) => context.issues?.push({ code: EXPRESSION_INVALID, path: at, message: `${message} (11 §7.3, D463).` })
	for (const key of Object.keys(value)) if (!STATE_FIELDS.includes(key)) issue(jsonPointer(path, key), `${key} is not a field of a state predicate; it is { state: { lifecycleId, member? }, in: [<state>…] }`)
	const state = value.state
	let lifecycleId: string | undefined
	let member: readonly string[] | undefined
	if (!isRecord(state)) issue(`${path}/state`, 'state is { lifecycleId, member? }: the Lifecycle and, when its root is a composition, the member path down to the FSM')
	else {
		for (const key of Object.keys(state)) if (key !== 'lifecycleId' && key !== 'member') issue(jsonPointer(`${path}/state`, key), `${key} is not a field of state; it has lifecycleId and member`)
		if (!isUuidV7(state.lifecycleId)) issue(`${path}/state/lifecycleId`, 'lifecycleId is the internal ID (a lowercase UUIDv7) of a Lifecycle; write_semantic_nodes also takes a tmp: alias')
		else lifecycleId = state.lifecycleId
		if (Object.hasOwn(state, 'member')) {
			const problem = memberPathProblem(state.member)
			if (problem !== undefined) issue(`${path}/state/member`, problem.replace(/ \(11 §7\.2\)\.$|\.$/u, ''))
			else member = state.member as readonly string[]
		}
	}
	const states: string[] = []
	if (!Array.isArray(value.in) || value.in.length === 0) issue(`${path}/in`, 'in is a non-empty list of the states the Lifecycle may be in')
	else if (value.in.length > MAX_STATE_OPTIONS) issue(`${path}/in`, `in lists ${value.in.length} states; at most ${MAX_STATE_OPTIONS}`)
	else {
		for (const [index, item] of value.in.entries()) {
			if (!isUuidV7(item)) issue(`${path}/in/${index}`, `${JSON.stringify(item)} is not an element ID: a state is stored as its element ID (D323); write_semantic_nodes also takes the state key`)
			else if (states.includes(item)) issue(`${path}/in/${index}`, `in lists the state ${item} more than once`)
			else states.push(item)
		}
	}
	if (lifecycleId === undefined) return STATE_PLACEHOLDER
	const reference: ExpressionReference = { path: `${path}/state/lifecycleId`, kind: 'state', target: lifecycleId, definition: context.definition, ...(member ? { member } : {}), states }
	context.references.push(reference)
	return context.state?.(reference) ?? STATE_PLACEHOLDER
}

/**
 * 性質（存放的形式）換成 bedrock 的 `ExpressionProperty`：`assume`、`holds` 照 Predicate，`followUp` 的名詞 ID、`map`、`edit` 的欄位 ID 換成 ID 衍生的名稱並記成
 * 引用（`noun`、`field`）。`map`、`edit` 的運算式讀的是來源那一筆的欄位，所以 `{ field }` 的 list 是那個名詞。形狀不對的部分照原樣，由 bedrock 的形狀檢查報。
 */
export function walkProperty(value: unknown, path: string, context: WalkContext): unknown {
	if (!isRecord(value)) return value
	const copy: Record<string, unknown> = {}
	if (Object.hasOwn(value, 'assume')) copy.assume = walkPredicate(value.assume, `${path}/assume`, context)
	if (Object.hasOwn(value, 'followUp')) copy.followUp = walkFollowUp(value.followUp, `${path}/followUp`, context)
	if (Object.hasOwn(value, 'holds')) copy.holds = walkPredicate(value.holds, `${path}/holds`, context)
	return copy
}

/**
 * 性質的 `followUp`、效果的 `set`（D463）：名詞 ID → 運算式；list 名詞用 `{ op: "map", set: { <欄位 ID>: <運算式> } }`、`{ edit: { remove?, change?, add? } }`，或整份換成一個清單公式 `{ formula }`
 * （補格式組 3b）。名詞 ID、欄位 ID 換成 ID 衍生的名稱並記成引用（`noun`、`list`、`field`）；`map`、`remove`、`change` 讀的是來源那一筆的欄位，`add` 的每一筆沒有「這一筆」可以讀。`at` 是這個物件的位置。
 */
export function walkFollowUp(value: unknown, at: string, context: WalkContext): unknown {
	if (!isRecord(value)) return value
	const followUp: Record<string, unknown> = {}
	for (const [noun, entry] of Object.entries(value)) {
		const entryAt = jsonPointer(at, noun)
		// `map` 和 `edit` 讀這份 list 原來的內容（引用的種類是 `list`，和 `sum` 的 `list` 一樣要是 list 名詞）；整份換成一個公式只寫不讀；其他是純量名詞。
		const kind = isListChange(entry) ? 'list' : 'noun'
		const id = idAt(context, noun, entryAt, kind, 'A noun changed by followUp', isWholeChange(entry) ? { whole: true } : {})
		const name = id === undefined ? noun : refName(context, kind, id)
		const fields = (set: Readonly<Record<string, unknown>>, setAt: string, what: string, as: unknown): Record<string, unknown> => {
			const copy: Record<string, unknown> = {}
			const from = reached(id, as)
			for (const [field, item] of Object.entries(set)) {
				const fieldAt = jsonPointer(setAt, field)
				const fieldId = idAt(context, field, fieldAt, 'field', `A field changed by a followUp ${what}`, id === undefined ? {} : { list: id })
				copy[fieldId === undefined ? field : refName(context, 'field', fieldId)] = walkNode(item, fieldAt, context, from)
			}
			return copy
		}
		if (isListMap(entry)) followUp[name] = { ...entry, set: fields(entry.set, `${entryAt}/set`, 'map', entry.as) }
		else if (isListEdit(entry)) {
			const { remove, change, add } = entry.edit
			const where = (part: Readonly<Record<string, unknown>>, partAt: string) => Object.hasOwn(part, 'where') ? { where: walkPredicate(part.where, `${partAt}/where`, context, reached(id, part.as)) } : {}
			const edit: Record<string, unknown> = { ...entry.edit }
			if (isRecord(remove)) edit.remove = { ...remove, ...where(remove, `${entryAt}/edit/remove`) }
			if (isRecord(change)) edit.change = { ...change, ...where(change, `${entryAt}/edit/change`), ...(isRecord(change.set) ? { set: fields(change.set, `${entryAt}/edit/change/set`, 'edit', change.as) } : {}) }
			if (Array.isArray(add)) edit.add = add.map((item, index) => walkNode(item, `${entryAt}/edit/add/${index}`, context))
			followUp[name] = { ...entry, edit }
		}
		else followUp[name] = walkNode(entry, entryAt, context)
	}
	return followUp
}

/** `followUp`、`set` 對 list 名詞的 `map`。 */
export type StoredListMap = Readonly<{ op: 'map'; as?: unknown; set: Readonly<Record<string, unknown>> }>
export const isListMap = (entry: unknown): entry is StoredListMap => isRecord(entry) && entry.op === 'map' && isRecord(entry.set)
/** `followUp`、`set` 對 list 名詞的 `edit`（補格式組 3b）：先移除、再改、再新增，三段都讀原來的內容。裡面的形狀由 bedrock 檢查。 */
export type StoredListEdit = Readonly<{ edit: Readonly<Record<string, unknown>> }>
export const isListEdit = (entry: unknown): entry is StoredListEdit => isRecord(entry) && isRecord(entry.edit)
/** 逐筆改一份清單的寫法：讀它原來的內容。 */
export const isListChange = (entry: unknown): entry is StoredListMap | StoredListEdit => isListMap(entry) || isListEdit(entry)
/** 整份換成一個公式（{@link isListChange} 以外，list 名詞唯一的寫法）：不讀原來的內容。 */
const isWholeChange = (entry: unknown): boolean => isRecord(entry) && typeof entry.formula === 'string' && Object.keys(entry).length === 1

/** 存放的一筆效果（D463）。 */
export type StoredEffect = Readonly<{ outcome: string; set: Readonly<Record<string, unknown>> }>
/** 一條 Rule 裡的一筆效果：位置、結果和 `set`（格式不對的略過）。 */
export type RuleEffect = Readonly<{ index: number; path: string; outcome: string; set: Readonly<Record<string, unknown>> }>

/** 一條 Rule 的 `expression.effects`（格式不對的筆略過），照寫的順序。 */
export function ruleEffects(expression: unknown): readonly RuleEffect[] {
	if (!isRecord(expression) || !Array.isArray(expression.effects)) return []
	const found: RuleEffect[] = []
	for (const [index, effect] of expression.effects.entries()) {
		if (isRecord(effect) && isUuidV7(effect.outcome) && isRecord(effect.set)) found.push({ index, path: `/expression/effects/${index}`, outcome: effect.outcome, set: effect.set })
	}
	return found
}

/** 一筆效果的引用（`set` 改的名詞、欄位，和讀的名詞、定義）；`definition` 是它的結果 ID。 */
export function effectReferences(effect: RuleEffect): readonly ExpressionReference[] {
	const references: ExpressionReference[] = []
	if (!jsonValueNestingExceeds(effect.set, MAX_EXPRESSION_JSON_DEPTH)) walkFollowUp(effect.set, `${effect.path}/set`, { definition: effect.outcome, references })
	return references
}

/** 一條 Rule 的 `expression` 裡的全部引用（格式不對的略過），依定義、位置；性質的引用排在公式和 Predicate 之後，再來是效果，主張最後。 */
export function expressionReferences(expression: unknown): readonly ExpressionReference[] {
	const references: ExpressionReference[] = []
	for (const definition of ruleDefinitions(expression)) {
		const context: WalkContext = { definition: definition.id, references }
		if (definition.formula) {
			references.push(...formulaTypeReferences(definition.formula.type, `${definition.path}/type`, definition.id).filter(reference => isUuidV7(reference.target)))
			walkNode(definition.formula.expression, `${definition.path}/expression`, context)
		}
		else walkPredicate(definition.predicate?.predicate, `${definition.path}/predicate`, context)
	}
	for (const property of ruleProperties(expression)) walkProperty(property.property, property.path, { definition: property.id, references })
	for (const effect of ruleEffects(expression)) references.push(...effectReferences(effect))
	for (const claim of ruleClaims(expression)) references.push(...claimReferences(claim))
	return references
}

/** 公式直接寫的型別裡的元素（D358）：enum 的值、`record` 的欄位，ID 和位置。 */
export function inlineTypeElements(expression: unknown): readonly (NounTypeElement & Readonly<{ definition: string }>)[] {
	return ruleDefinitions(expression).flatMap(definition => nounTypeElements(definition.formula?.type, `${definition.path}/type`).map(element => ({ ...element, definition: definition.id })))
}

/** {@link inlineTypeElements} 裡的 enum 值。 */
export function inlineEnumValues(expression: unknown): readonly Readonly<{ id: string; value: string; path: string; definition: string }>[] {
	return inlineTypeElements(expression).flatMap(element => element.kind === 'enumValue' && element.value !== undefined ? [{ id: element.id, value: element.value, path: element.path, definition: element.definition }] : [])
}

/**
 * 檢查存放的 `expression`（不讀其他資源）。回傳的診斷是空的就通過；閉包在這條 Rule 裡的型別檢查另外做（`expression-compile.ts`）。
 * `scope` 是 `'storage'` 時公式型別自己矛盾的 B 級不列（`grades.ts`，D472）。`claims` 還沒有開放：沒有明確傳 `true` 時整個拒絕（`claim-format.ts`，17 §9.1）。
 */
export function validateRuleExpression(value: unknown, path = '/expression', scope: CheckScope = 'all', claims = false): readonly Diagnostic[] {
	const issues: Diagnostic[] = []
	if (!isRecord(value)) return [{ code: EXPRESSION_INVALID, path, message: 'expression is an object { formulas?, predicates?, properties? }, each keyed by element ID (11 §2).' }]
	for (const key of Object.keys(value)) {
		if (key !== 'formulas' && key !== 'predicates' && key !== 'properties' && key !== 'effects' && key !== 'claims') issues.push({ code: EXPRESSION_INVALID, path: jsonPointer(path, key), message: `${key} is not a field of expression; it has formulas, predicates, properties and effects (11 §2, D463).` })
	}
	const ids = new Map<string, string>()
	const keys = new Map<string, string>()
	let count = 0
	const claim = (id: string, at: string) => {
		const first = ids.get(id)
		if (first !== undefined) issues.push({ code: EXPRESSION_INVALID, path: at, message: `${id} is also the ID of the element at ${first}; element IDs are unique (11 §2).` })
		else ids.set(id, at)
	}
	for (const [section, kind] of [['formulas', 'formula'], ['predicates', 'predicate']] as const) {
		if (!Object.hasOwn(value, section)) continue
		const map = value[section]
		const at = jsonPointer(path, section)
		if (!isRecord(map)) {
			issues.push({ code: EXPRESSION_INVALID, path: at, message: `${section} is an object keyed by element ID (11 §2).` })
			continue
		}
		for (const [id, element] of Object.entries(map)) {
			count += 1
			const elementAt = jsonPointer(at, id)
			if (!isUuidV7(id)) {
				issues.push({ code: EXPRESSION_INVALID, path: elementAt, message: `${section} is keyed by element ID, a lowercase UUIDv7 the tool assigns (D57); write ${section} keyed by key only through write_semantic_nodes.` })
				continue
			}
			claim(id, elementAt)
			if (!isRecord(element)) {
				issues.push({ code: EXPRESSION_INVALID, path: elementAt, message: kind === 'formula' ? 'A formula is { key, title?, type, expression } (11 §2).' : 'A predicate is { key, title?, predicate } (11 §2).' })
				continue
			}
			const allowed = kind === 'formula' ? ['key', 'title', 'type', 'expression'] : ['key', 'title', 'predicate']
			for (const field of Object.keys(element)) if (!allowed.includes(field)) issues.push({ code: EXPRESSION_INVALID, path: jsonPointer(elementAt, field), message: `${field} is not a field of a ${kind}; it has ${allowed.join(', ')} (11 §2).` })
			if (typeof element.key !== 'string' || element.key.length > MAX_KEY_LENGTH || !KEY_PATTERN.test(element.key))
				issues.push({ code: EXPRESSION_INVALID, path: jsonPointer(elementAt, 'key'), message: `key is camelCase starting with a lowercase letter, ASCII letters and digits only, at most ${MAX_KEY_LENGTH} characters; it is a name in the Workspace namespace (11 §2, D324).` })
			else {
				const match = element.key.replace(/[A-Z]/gu, letter => letter.toLowerCase())
				const first = keys.get(match)
				if (first !== undefined) issues.push({ code: EXPRESSION_INVALID, path: jsonPointer(elementAt, 'key'), message: `The key ${element.key} is also the key of ${first} in this Rule; formula and predicate keys are unique ignoring case (11 §2, D341).` })
				else keys.set(match, elementAt)
			}
			if (Object.hasOwn(element, 'title') && (typeof element.title !== 'string' || element.title.trim() === '' || LINE_BREAK.test(element.title)))
				issues.push({ code: EXPRESSION_INVALID, path: jsonPointer(elementAt, 'title'), message: 'title is one line of text that is not empty; leave it out when there is none.' })
			const context: WalkContext = { definition: id, references: [], issues }
			const body = kind === 'formula' ? element.expression : element.predicate
			if (jsonValueNestingExceeds(body, MAX_EXPRESSION_JSON_DEPTH)) {
				issues.push(expressionTooDeep(jsonPointer(elementAt, kind === 'formula' ? 'expression' : 'predicate')))
				continue
			}
			if (kind === 'formula') {
				formulaType(element.type, jsonPointer(elementAt, 'type'), issues, claim, scope)
				if (!Object.hasOwn(element, 'expression')) issues.push({ code: EXPRESSION_INVALID, path: jsonPointer(elementAt, 'expression'), message: 'expression is required: the formula\'s expression (11 §2).' })
				else shape(walkNode(element.expression, jsonPointer(elementAt, 'expression'), context), 'expression', jsonPointer(elementAt, 'expression'), issues)
			}
			else if (!Object.hasOwn(element, 'predicate')) issues.push({ code: EXPRESSION_INVALID, path: jsonPointer(elementAt, 'predicate'), message: 'predicate is required (11 §2).' })
			else shape(walkPredicate(element.predicate, jsonPointer(elementAt, 'predicate'), context), 'predicate', jsonPointer(elementAt, 'predicate'), issues)
		}
	}
	const properties = Object.hasOwn(value, 'properties') ? validateProperties(value.properties, jsonPointer(path, 'properties'), issues, claim) : 0
	const effects = Object.hasOwn(value, 'effects') ? validateEffects(value.effects, jsonPointer(path, 'effects'), issues) : 0
	const stated = Object.hasOwn(value, 'claims') ? validateClaims(value.claims, jsonPointer(path, 'claims'), issues, claim, claims) : 0
	if (count === 0 && properties === 0 && effects === 0 && stated === 0 && issues.length === 0) issues.push({ code: EXPRESSION_INVALID, path, message: 'expression has no formula, predicate, property or effect; leave expression out instead (11 §2).' })
	if (count > MAX_RULE_DEFINITIONS) issues.push({ code: EXPRESSION_INVALID, path, message: `A Rule has at most ${MAX_RULE_DEFINITIONS} formulas and predicates.` })
	return issues
}

const PROPERTY_FIELDS = ['key', 'title', 'assume', 'followUp', 'holds']

/**
 * `expression.properties` 的檢查（D361；不讀其他資源）：以元素 ID 為 key，每個性質是 `{ key, title?, assume?, followUp?, holds }`。`key` 只在性質之間不重複
 * （不進名稱空間，11 §6〔推得：D324〕）；引用的格式是 ID；形狀交給 bedrock 的形狀檢查（包在一份只有這個性質的定義裡）。回傳性質的個數。
 */
function validateProperties(map: unknown, at: string, issues: Diagnostic[], claim: (id: string, at: string) => void): number {
	if (!isRecord(map)) {
		issues.push({ code: PROPERTY_INVALID, path: at, message: 'properties is an object keyed by element ID (11 §6, D361).' })
		return 0
	}
	const keys = new Map<string, string>()
	const entries = Object.entries(map)
	if (entries.length > MAX_RULE_PROPERTIES) issues.push({ code: PROPERTY_INVALID, path: at, message: `A Rule has at most ${MAX_RULE_PROPERTIES} properties.` })
	for (const [id, element] of entries) {
		const elementAt = jsonPointer(at, id)
		if (!isUuidV7(id)) {
			issues.push({ code: PROPERTY_INVALID, path: elementAt, message: 'properties is keyed by element ID, a lowercase UUIDv7 the tool assigns (D57); write properties keyed by key only through write_semantic_nodes.' })
			continue
		}
		claim(id, elementAt)
		if (!isRecord(element)) {
			issues.push({ code: PROPERTY_INVALID, path: elementAt, message: 'A property is { key, title?, assume?, followUp?, holds } (11 §6, D361).' })
			continue
		}
		for (const field of Object.keys(element)) if (!PROPERTY_FIELDS.includes(field)) issues.push({ code: PROPERTY_INVALID, path: jsonPointer(elementAt, field), message: `${field} is not a field of a property; it has ${PROPERTY_FIELDS.join(', ')} (11 §6, D361).` })
		if (typeof element.key !== 'string' || element.key.length > MAX_KEY_LENGTH || !KEY_PATTERN.test(element.key))
			issues.push({ code: PROPERTY_INVALID, path: jsonPointer(elementAt, 'key'), message: `key is camelCase starting with a lowercase letter, ASCII letters and digits only, at most ${MAX_KEY_LENGTH} characters (11 §6).` })
		else {
			const match = element.key.replace(/[A-Z]/gu, letter => letter.toLowerCase())
			const first = keys.get(match)
			if (first !== undefined) issues.push({ code: PROPERTY_INVALID, path: jsonPointer(elementAt, 'key'), message: `The key ${element.key} is also the key of ${first} in this Rule; property keys are unique within a Rule, ignoring case (11 §6).` })
			else keys.set(match, elementAt)
		}
		if (Object.hasOwn(element, 'title') && (typeof element.title !== 'string' || element.title.trim() === '' || LINE_BREAK.test(element.title)))
			issues.push({ code: PROPERTY_INVALID, path: jsonPointer(elementAt, 'title'), message: 'title is one line of text that is not empty; leave it out when there is none.' })
		const body = { ...(Object.hasOwn(element, 'assume') ? { assume: element.assume } : {}), ...(Object.hasOwn(element, 'followUp') ? { followUp: element.followUp } : {}), ...(Object.hasOwn(element, 'holds') ? { holds: element.holds } : {}) }
		if (jsonValueNestingExceeds(body, MAX_EXPRESSION_JSON_DEPTH)) {
			issues.push({ ...expressionTooDeep(elementAt), code: PROPERTY_INVALID })
			continue
		}
		if (!Object.hasOwn(element, 'holds')) {
			issues.push({ code: PROPERTY_INVALID, path: jsonPointer(elementAt, 'holds'), message: 'holds is required: the Predicate that has to hold (11 §6, D361).' })
			continue
		}
		const found: Diagnostic[] = []
		const walked = walkProperty(body, elementAt, { definition: id, references: [], issues: found })
		issues.push(...found.map(under(PROPERTY_INVALID)))
		// bedrock 只檢查形狀的入口沒有單獨的性質：包成只有這個性質的定義，診斷的位置去掉前兩段（`properties`、名稱）。
		const result = checkExpressionShape({ nouns: {}, properties: { property: walked } }, 'definition')
		for (const diagnostic of result.diagnostics) {
			const inside = diagnostic.path[0] === 'properties' && diagnostic.path[1] === 'property' ? diagnostic.path.slice(2) : []
			issues.push({ code: PROPERTY_INVALID, path: inside.reduce<string>((pointer, segment) => jsonPointer(pointer, compiledNamesToIds(String(segment))), elementAt), message: `${diagnostic.code}: ${compiledNamesToIds(diagnostic.message)} (11 §6, D361).` })
		}
	}
	return entries.length
}

/** 效果寫入時拒絕的診斷碼（D463）。 */
export const EFFECT_INVALID = 'semantic.effect_invalid'
/** 一條 Rule 最多幾筆效果（實作的上限）。 */
export const MAX_RULE_EFFECTS = 200
const EFFECT_FIELDS = ['outcome', 'set']
/** 包成性質做形狀檢查時的 `holds`（一定成立）。 */
const TRUE_PREDICATE = Object.freeze({ op: 'eq', args: [{ literal: { type: 'boolean', value: true } }, { literal: { type: 'boolean', value: true } }] })

/**
 * `expression.effects` 的檢查（D463；不讀其他資源）：不空的陣列，每一筆 `{ outcome: <結果 ID>, set }`，同一個結果只寫一筆；`set` 是不空的物件，形狀和性質的 `followUp`
 * 相同（交給 bedrock 的形狀檢查，包在一份只有這個性質的定義裡）。回傳效果的筆數。
 */
function validateEffects(list: unknown, at: string, issues: Diagnostic[]): number {
	if (!Array.isArray(list)) {
		issues.push({ code: EFFECT_INVALID, path: at, message: 'effects is a list of { outcome, set }: the outcome of an operation this Rule has an effect anchor on, and the new values of the nouns it changes (11 §7.3, D463).' })
		return 0
	}
	if (list.length === 0) issues.push({ code: EFFECT_INVALID, path: at, message: 'effects needs at least one effect; leave it out instead.' })
	if (list.length > MAX_RULE_EFFECTS) {
		issues.push({ code: EFFECT_INVALID, path: at, message: `A Rule has at most ${MAX_RULE_EFFECTS} effects.` })
		return list.length
	}
	const seen = new Map<string, number>()
	for (const [index, effect] of list.entries()) {
		const effectAt = jsonPointer(at, index)
		if (!isRecord(effect)) {
			issues.push({ code: EFFECT_INVALID, path: effectAt, message: 'An effect is { outcome, set } (11 §7.3, D463).' })
			continue
		}
		for (const field of Object.keys(effect)) if (!EFFECT_FIELDS.includes(field)) issues.push({ code: EFFECT_INVALID, path: jsonPointer(effectAt, field), message: `${field} is not a field of an effect; it has outcome and set (11 §7.3, D463).` })
		if (!isUuidV7(effect.outcome)) issues.push({ code: EFFECT_INVALID, path: jsonPointer(effectAt, 'outcome'), message: 'outcome is stored as the ID of an outcome of the operation; write_semantic_nodes also takes the outcome\'s key (D489).' })
		else if (seen.has(effect.outcome)) issues.push({ code: EFFECT_INVALID, path: jsonPointer(effectAt, 'outcome'), message: `The outcome ${effect.outcome} already has an effect at ${jsonPointer(at, seen.get(effect.outcome)!)}; write all its changes in one set (11 §7.3, D463).` })
		else seen.set(effect.outcome, index)
		if (!isRecord(effect.set) || Object.keys(effect.set).length === 0) {
			issues.push({ code: EFFECT_INVALID, path: jsonPointer(effectAt, 'set'), message: 'set is a non-empty object: each noun the outcome changes and its new value, written like a property\'s followUp (11 §7.3, D463).' })
			continue
		}
		if (jsonValueNestingExceeds(effect.set, MAX_EXPRESSION_JSON_DEPTH)) {
			issues.push({ ...expressionTooDeep(jsonPointer(effectAt, 'set')), code: EFFECT_INVALID })
			continue
		}
		const found: Diagnostic[] = []
		const walked = walkFollowUp(effect.set, jsonPointer(effectAt, 'set'), { definition: '', references: [], issues: found })
		issues.push(...found.map(under(EFFECT_INVALID)))
		// bedrock 只檢查形狀的入口：包成只有 `followUp` 和一定成立的 `holds` 的性質，`followUp` 底下的位置換回 `set` 底下。
		const result = checkExpressionShape({ nouns: {}, properties: { effect: { followUp: walked, holds: TRUE_PREDICATE } } }, 'definition')
		for (const diagnostic of result.diagnostics) {
			const inside = diagnostic.path[0] === 'properties' && diagnostic.path[1] === 'effect' && diagnostic.path[2] === 'followUp' ? diagnostic.path.slice(3) : undefined
			if (inside === undefined) continue
			issues.push({ code: EFFECT_INVALID, path: inside.reduce<string>((pointer, segment) => jsonPointer(pointer, compiledNamesToIds(String(segment))), jsonPointer(effectAt, 'set')), message: `${diagnostic.code}: ${compiledNamesToIds(diagnostic.message)} (11 §7.3, D463).` })
		}
	}
	return list.length
}

/** 公式的型別：純量、`record` 或清單型別（直接寫的 enum 的值和 `record`、清單的欄位是帶 ID 的元素），或 `{ noun: <名詞 ID>, optional? }`。 */
function formulaType(value: unknown, path: string, issues: Diagnostic[], claim: (id: string, at: string) => void, scope: CheckScope): void {
	if (isRecord(value) && Object.hasOwn(value, 'noun')) {
		if (Object.keys(value).some(key => key !== 'noun' && key !== 'optional')) issues.push({ code: EXPRESSION_INVALID, path, message: 'A type taken from a noun is { noun: <noun ID> }, with optional: true when the formula may have no value (11 §2, D498).' })
		else if (Object.hasOwn(value, 'optional') && value.optional !== true) issues.push({ code: EXPRESSION_INVALID, path: jsonPointer(path, 'optional'), message: 'optional is true, or left out when the value is always given (11 §2, D498).' })
		else if (!isUuidV7(value.noun)) issues.push({ code: EXPRESSION_INVALID, path: jsonPointer(path, 'noun'), message: 'noun is the internal ID (a lowercase UUIDv7) of a noun (D324).' })
		return
	}
	// 公式的型別沒有自己的放寬：把放寬後的形狀寫成名詞，再用 `{ noun }` 引用（11 §2「`loosen`」）。
	if (hasLoosen(value)) {
		issues.push({ code: EXPRESSION_INVALID, path, message: 'loosen goes on the type of a noun or of its fields; write the looser shape as a noun and take its type here with { noun: <noun> } (11 §2).' })
		return
	}
	for (const issue of validateNounType(value, path, scope)) issues.push({ ...issue, code: issue.code === NOUN_TYPE_INVALID ? EXPRESSION_INVALID : issue.code })
	for (const element of nounTypeElements(value, path)) claim(element.id, element.path)
}

/**
 * 一個單獨存放的 Predicate 運算式（invariant 錨點的 `assume`，W-03g2，D368）的格式：巢狀深度、引用要是 ID、bedrock 的形狀。`code` 是診斷碼。
 */
export function storedPredicateIssues(value: unknown, path: string, code: string): readonly Diagnostic[] {
	if (jsonValueNestingExceeds(value, MAX_EXPRESSION_JSON_DEPTH)) return [{ ...expressionTooDeep(path), code }]
	const found: Diagnostic[] = []
	const walked = walkPredicate(value, path, { definition: '', references: [], issues: found })
	shape(walked, 'predicate', path, found)
	return found.map(under(code))
}

/** 一個單獨存放的 Predicate 運算式的引用（格式不對的略過）；`owner` 記在引用的 `definition`。 */
export function storedPredicateReferences(value: unknown, path: string, owner: string): readonly ExpressionReference[] {
	const references: ExpressionReference[] = []
	if (!jsonValueNestingExceeds(value, MAX_EXPRESSION_JSON_DEPTH)) walkPredicate(value, path, { definition: owner, references })
	return references
}

/** bedrock 的只檢查形狀的入口（引用已經換成 ID 衍生的名稱）；診斷換回 Rule 裡的位置。 */
function shape(value: unknown, kind: 'expression' | 'predicate', path: string, issues: Diagnostic[]): void {
	const result = checkExpressionShape(value, kind)
	for (const diagnostic of result.diagnostics) issues.push({ code: EXPRESSION_INVALID, path: diagnostic.path.reduce<string>((pointer, segment) => jsonPointer(pointer, compiledNamesToIds(String(segment))), path), message: `${diagnostic.code}: ${compiledNamesToIds(diagnostic.message)} (11 §2).` })
}

/** 寫入時的正規化（D369）：一段運算式或 Predicate 裡的數值字面值轉成正規形式。給已經通過檢查的內容用。 */
const NUMERIC_LITERAL_TYPES: ReadonlySet<string> = new Set(['integer', 'decimal', 'money'])

export function normalizeExpressionLiterals(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(normalizeExpressionLiterals)
	if (!isRecord(value)) return value
	const copy: Record<string, unknown> = {}
	for (const [key, item] of Object.entries(value)) copy[key] = normalizeExpressionLiterals(item)
	// 只有數值字面值（integer、decimal、money）：text 字面值的 "1.50" 照寫的存（D467），duration、instant 照寫的 ISO 8601 存。
	if (Object.hasOwn(value, 'literal') && isRecord(value.literal) && typeof value.literal.value === 'string' && NUMERIC_LITERAL_TYPES.has(String(value.literal.type)) && NUMBER.test(value.literal.value))
		copy.literal = { ...(copy.literal as Record<string, unknown>), value: canonicalExpressionDecimal(value.literal.value) }
	// 整數的集合（補格式組 2d）。
	if (Object.hasOwn(value, 'literal') && isRecord(value.literal) && value.literal.type === 'set' && value.literal.of === 'integer' && Array.isArray(value.literal.values))
		copy.literal = { ...(copy.literal as Record<string, unknown>), values: value.literal.values.map(item => typeof item === 'string' && NUMBER.test(item) ? canonicalExpressionDecimal(item) : item) }
	return copy
}

/** 寫入時的正規化（D369）：數值字面值和公式型別的範圍轉成正規形式。給已經通過檢查的內容用。 */
export function normalizeRuleExpression(expression: StoredRuleExpression): JsonObject {
	const node = normalizeExpressionLiterals
	const bound = (type: unknown): unknown => {
		return !isRecord(type) || Object.hasOwn(type, 'noun') ? type : normalizeStoredNounType(type as unknown as StoredNounType)
	}
	const result: Record<string, unknown> = {}
	if (expression.formulas) result.formulas = Object.fromEntries(Object.entries(expression.formulas).map(([id, formula]) => [id, { ...formula, type: bound(formula.type), expression: node(formula.expression) }]))
	if (expression.predicates) result.predicates = Object.fromEntries(Object.entries(expression.predicates).map(([id, predicate]) => [id, { ...predicate, predicate: node(predicate.predicate) }]))
	if (expression.properties) result.properties = Object.fromEntries(Object.entries(expression.properties).map(([id, property]) => [id, node(property)]))
	if (expression.effects) result.effects = expression.effects.map(effect => node(effect))
	if (expression.claims) result.claims = Object.fromEntries(Object.entries(expression.claims).map(([id, claim]) => [id, node(claim)]))
	return result as JsonObject
}

