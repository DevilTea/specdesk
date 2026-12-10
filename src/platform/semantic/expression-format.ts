import { canonicalExpressionDecimal, checkExpressionShape } from 'bedrock/expression'

import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, jsonValueNestingExceeds, type Diagnostic, type JsonObject } from '../../domain/validation'
import { lifecycleCompiledName } from './lifecycle-elements'
import { compiledNamesToIds, NOUN_TYPE_INVALID, storedUnitIssue, validateNounType, type StoredScalarType } from './noun-type'

/**
 * Rule 的 `expression`：公式和 Predicate 的存放格式（W-03d；11 §2「公式和 Predicate」〔推得：D57、D321、D324、D343〕，D343、D344）。
 *
 * ```text
 * expression: {
 *   formulas?:   { <公式 ID>: { key, title?, type: <純量型別> | { noun: <名詞 ID> }, expression: <運算式> } },
 *   predicates?: { <Predicate ID>: { key, title?, predicate: <Predicate> } }
 * }
 * ```
 *
 * - **元素**：公式和 Predicate 以元素 ID（工具配發的 UUIDv7）為 key；`key` 進 Workspace 的名稱空間（D324、D341，`names.ts`），在這條
 *   Rule 裡也不重複（比對用 ASCII 小寫，和名稱空間相同）。`title` 選填、一行。
 * - **運算式**：形狀照 `bedrock/expression` 的 `ExpressionNode`、`ExpressionPredicate`，引用改成 ID（D324、D343）：`{ noun }`、`{ formula }`、
 *   `{ predicate }`、`sum` 的 `list` 存定義的 ID；`{ field }` 存欄位的 ID，enum 字面值的 `value` 存 enum 值的 ID（D358）。公式的 `type`
 *   可以直接寫純量型別（直接寫的 enum 照名詞 enum 的寫法，值是帶 ID 的元素，D358），也可以寫 `{ noun }` 沿用純量名詞的型別。
 * - **數值**：字面值的值寫入時轉成正規形式（D369），帶單位的字面值的 `unit` 是正規的存放形式（D359、D366）。
 * - **作者撰寫的性質**（`properties`，D361）屬於 W-03g2，現在寫了拒絕。
 *
 * **寫入時拒絕**（11 §2〔推得：D250〕，{@link validateRuleExpression}）：形狀不對（交給 bedrock 的只檢查形狀的入口，引用先換成 ID 衍生
 * 的名稱）；元素的 `key` 在這條 Rule 裡重複；引用的格式不是 ID；元素 ID 重複或格式不對。閉包都在這條 Rule 裡時的型別、幣別、單位、scale
 * 和循環錯誤在 `expression-compile.ts`（{@link import('./expression-compile').localExpressionIssues}）；閉包用到別的資源時是 validate 的
 * error（D110、21 §4）。
 */

/** 存放的公式和 Predicate。 */
export type StoredFormula = Readonly<{ key: string; title?: string; type: StoredScalarType | Readonly<{ noun: string }>; expression: unknown }>
export type StoredPredicate = Readonly<{ key: string; title?: string; predicate: unknown }>
export type StoredRuleExpression = Readonly<{ formulas?: Readonly<Record<string, StoredFormula>>; predicates?: Readonly<Record<string, StoredPredicate>> }>

/** 定義的種類（名稱空間裡的種類，`names.ts`）。 */
export type DefinitionKind = 'formula' | 'predicate'

/** 寫入時拒絕的診斷碼（設計第三版 §3.9）。 */
export const EXPRESSION_INVALID = 'semantic.expression_invalid'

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

const KEY_PATTERN = /^[a-z][A-Za-z0-9]*$/u
const MAX_KEY_LENGTH = 64
const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/u
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u

/** 運算式裡的一個引用：位置（相對於 Rule 的 JSON pointer）、種類、目標 ID。 */
export type ExpressionReference = Readonly<{
	path: string
	/** `noun`：`{ noun }`；`list`：`sum` 的 `list`；`typeNoun`：公式的 `type: { noun }`；`formula`、`predicate`；`field`：`{ field }`（`list` 是那個 `sum` 的 list 名詞）；`enumValue`：enum 字面值。 */
	kind: 'noun' | 'list' | 'typeNoun' | 'formula' | 'predicate' | 'field' | 'enumValue'
	target: string
	/** `field` 所在的 `sum` 的 list 名詞（格式正確時）。 */
	list?: string
	/** 引用所在的定義。 */
	definition: string
}>

/** 一條 Rule 裡的一個定義（公式或 Predicate），依 ID 排序。 */
export type RuleDefinition = Readonly<{ kind: DefinitionKind; id: string; key: string; title?: string; path: string; formula?: StoredFormula; predicate?: StoredPredicate }>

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
			found.push({ kind, id, key: element.key, ...(typeof element.title === 'string' ? { title: element.title } : {}), path: `/expression/${section}/${id}`, ...(kind === 'formula' ? { formula: element as unknown as StoredFormula } : { predicate: element as unknown as StoredPredicate }) })
		}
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
}>

function refName(context: WalkContext, kind: ExpressionReference['kind'], id: string): string {
	return context.name ? context.name(kind, id) : lifecycleCompiledName(id)
}

function idAt(context: WalkContext, value: unknown, path: string, kind: ExpressionReference['kind'], label: string, list?: string): string | undefined {
	if (!isUuidV7(value)) {
		context.issues?.push({ code: EXPRESSION_INVALID, path, message: `${label} is stored as the internal ID (a lowercase UUIDv7) of its target (D324); write names only through write_semantic_nodes, which turns them into IDs.` })
		return undefined
	}
	context.references.push({ path, kind, target: value, definition: context.definition, ...(list ? { list } : {}) })
	return value
}

export function walkNode(value: unknown, path: string, context: WalkContext, list?: string): unknown {
	if (!isRecord(value)) return value
	if (Object.hasOwn(value, 'literal')) {
		const literal = value.literal
		if (!isRecord(literal)) return value
		if (literal.type === 'enum') {
			const id = idAt(context, literal.value, `${path}/literal/value`, 'enumValue', 'An enum literal\'s value')
			return { ...value, literal: { ...literal, value: id === undefined ? literal.value : refName(context, 'enumValue', id) } }
		}
		if (Object.hasOwn(literal, 'unit')) {
			const problem = storedUnitIssue(literal.unit)
			if (problem) context.issues?.push({ code: EXPRESSION_INVALID, path: `${path}/literal/unit`, message: `${problem}.` })
		}
		return value
	}
	if (Object.keys(value).length === 1) {
		for (const kind of ['noun', 'formula', 'field'] as const) {
			if (!Object.hasOwn(value, kind)) continue
			if (kind === 'field') {
				const id = idAt(context, value.field, `${path}/field`, 'field', 'A field reference', list)
				return id === undefined ? value : { field: refName(context, 'field', id) }
			}
			const id = idAt(context, value[kind], `${path}/${kind}`, kind, `A ${kind} reference`)
			return id === undefined ? value : { [kind]: refName(context, kind, id) }
		}
	}
	const copy: Record<string, unknown> = { ...value }
	if (value.op === 'sum') {
		const listId = idAt(context, value.list, `${path}/list`, 'list', 'The list of a sum')
		if (listId !== undefined) copy.list = refName(context, 'list', listId)
		if (Object.hasOwn(value, 'of')) copy.of = walkNode(value.of, `${path}/of`, context, listId)
		if (Object.hasOwn(value, 'where')) copy.where = walkPredicate(value.where, `${path}/where`, context, listId)
		return copy
	}
	if (value.op === 'if') {
		if (Object.hasOwn(value, 'condition')) copy.condition = walkPredicate(value.condition, `${path}/condition`, context, list)
		for (const branch of ['then', 'else']) if (Object.hasOwn(value, branch)) copy[branch] = walkNode(value[branch], `${path}/${branch}`, context, list)
		return copy
	}
	if (Object.hasOwn(value, 'arg')) copy.arg = walkNode(value.arg, `${path}/arg`, context, list)
	if (Array.isArray(value.args)) copy.args = value.args.map((item, index) => walkNode(item, `${path}/args/${index}`, context, list))
	return copy
}

export function walkPredicate(value: unknown, path: string, context: WalkContext, list?: string): unknown {
	if (!isRecord(value)) return value
	if (Object.keys(value).length === 1 && Object.hasOwn(value, 'predicate')) {
		const id = idAt(context, value.predicate, `${path}/predicate`, 'predicate', 'A predicate reference')
		return id === undefined ? value : { predicate: refName(context, 'predicate', id) }
	}
	if (!Array.isArray(value.args)) return value
	const copy: Record<string, unknown> = { ...value }
	if (value.op === 'all' || value.op === 'any' || value.op === 'not') copy.args = value.args.map((item, index) => walkPredicate(item, `${path}/args/${index}`, context, list))
	else if (value.op === 'in') copy.args = value.args.map((item, index) => index === 1 && Array.isArray(item) ? item.map((option, at) => walkNode(option, `${path}/args/1/${at}`, context, list)) : walkNode(item, `${path}/args/${index}`, context, list))
	else copy.args = value.args.map((item, index) => walkNode(item, `${path}/args/${index}`, context, list))
	return copy
}

/** 一條 Rule 的 `expression` 裡的全部引用（格式不對的略過），依定義、位置。 */
export function expressionReferences(expression: unknown): readonly ExpressionReference[] {
	const references: ExpressionReference[] = []
	for (const definition of ruleDefinitions(expression)) {
		const context: WalkContext = { definition: definition.id, references }
		if (definition.formula) {
			const type = definition.formula.type
			if (isRecord(type) && Object.hasOwn(type, 'noun') && isUuidV7((type as Record<string, unknown>).noun)) references.push({ path: `${definition.path}/type/noun`, kind: 'typeNoun', target: (type as Readonly<{ noun: string }>).noun, definition: definition.id })
			walkNode(definition.formula.expression, `${definition.path}/expression`, context)
		}
		else walkPredicate(definition.predicate?.predicate, `${definition.path}/predicate`, context)
	}
	return references
}

/** 公式直接寫的型別裡的元素（直接寫的 enum 的值，D358）：ID 和位置。 */
export function inlineEnumValues(expression: unknown): readonly Readonly<{ id: string; value: string; path: string; definition: string }>[] {
	const found: { id: string; value: string; path: string; definition: string }[] = []
	for (const definition of ruleDefinitions(expression)) {
		const type = definition.formula?.type as Record<string, unknown> | undefined
		if (!isRecord(type) || type.type !== 'enum' || !Array.isArray(type.values)) continue
		for (const [index, item] of type.values.entries()) {
			if (isRecord(item) && isUuidV7(item.id) && typeof item.value === 'string') found.push({ id: item.id, value: item.value, path: `${definition.path}/type/values/${index}`, definition: definition.id })
		}
	}
	return found
}

/**
 * 檢查存放的 `expression`（不讀其他資源）。回傳的診斷是空的就通過；閉包在這條 Rule 裡的型別檢查另外做（`expression-compile.ts`）。
 */
export function validateRuleExpression(value: unknown, path = '/expression'): readonly Diagnostic[] {
	const issues: Diagnostic[] = []
	if (!isRecord(value)) return [{ code: EXPRESSION_INVALID, path, message: 'expression is an object { formulas?, predicates? }, each keyed by element ID (11 §2).' }]
	for (const key of Object.keys(value)) {
		if (key === 'properties') issues.push({ code: 'semantic.expression_properties_not_supported', path: jsonPointer(path, key), message: 'Authored properties (expression.properties, D361) cannot be written yet: they come with property-based testing (W-03g2). Leave properties out.' })
		else if (key !== 'formulas' && key !== 'predicates') issues.push({ code: EXPRESSION_INVALID, path: jsonPointer(path, key), message: `${key} is not a field of expression; it has formulas and predicates (11 §2).` })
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
				formulaType(element.type, jsonPointer(elementAt, 'type'), issues, claim)
				if (!Object.hasOwn(element, 'expression')) issues.push({ code: EXPRESSION_INVALID, path: jsonPointer(elementAt, 'expression'), message: 'expression is required: the formula\'s expression (11 §2).' })
				else shape(walkNode(element.expression, jsonPointer(elementAt, 'expression'), context), 'expression', jsonPointer(elementAt, 'expression'), issues)
			}
			else if (!Object.hasOwn(element, 'predicate')) issues.push({ code: EXPRESSION_INVALID, path: jsonPointer(elementAt, 'predicate'), message: 'predicate is required (11 §2).' })
			else shape(walkPredicate(element.predicate, jsonPointer(elementAt, 'predicate'), context), 'predicate', jsonPointer(elementAt, 'predicate'), issues)
		}
	}
	if (count === 0 && issues.length === 0) issues.push({ code: EXPRESSION_INVALID, path, message: 'expression has no formula or predicate; leave expression out instead (11 §2).' })
	if (count > MAX_RULE_DEFINITIONS) issues.push({ code: EXPRESSION_INVALID, path, message: `A Rule has at most ${MAX_RULE_DEFINITIONS} formulas and predicates.` })
	return issues
}

/** 公式的型別：純量型別（直接寫的 enum 的值是帶 ID 的元素），或 `{ noun: <名詞 ID> }`。 */
function formulaType(value: unknown, path: string, issues: Diagnostic[], claim: (id: string, at: string) => void): void {
	if (isRecord(value) && Object.hasOwn(value, 'noun')) {
		if (Object.keys(value).length !== 1) issues.push({ code: EXPRESSION_INVALID, path, message: 'A type taken from a noun is { noun: <noun ID> } alone (11 §2).' })
		else if (!isUuidV7(value.noun)) issues.push({ code: EXPRESSION_INVALID, path: jsonPointer(path, 'noun'), message: 'noun is the internal ID (a lowercase UUIDv7) of a scalar noun (D324).' })
		return
	}
	if (isRecord(value) && value.type === 'list') {
		issues.push({ code: EXPRESSION_INVALID, path: jsonPointer(path, 'type'), message: 'A formula has a scalar type: boolean, integer, decimal, money or enum (11 §2).' })
		return
	}
	for (const issue of validateNounType(value, path)) issues.push({ ...issue, code: issue.code === NOUN_TYPE_INVALID ? EXPRESSION_INVALID : issue.code })
	if (isRecord(value) && value.type === 'enum' && Array.isArray(value.values)) {
		for (const [index, item] of value.values.entries()) if (isRecord(item) && isUuidV7(item.id)) claim(item.id, `${path}/values/${index}`)
	}
}

/** bedrock 的只檢查形狀的入口（引用已經換成 ID 衍生的名稱）；診斷換回 Rule 裡的位置。 */
function shape(value: unknown, kind: 'expression' | 'predicate', path: string, issues: Diagnostic[]): void {
	const result = checkExpressionShape(value, kind)
	for (const diagnostic of result.diagnostics) issues.push({ code: EXPRESSION_INVALID, path: diagnostic.path.reduce<string>((pointer, segment) => jsonPointer(pointer, segment), path), message: `${diagnostic.code}: ${compiledNamesToIds(diagnostic.message)} (11 §2).` })
}

/** 寫入時的正規化（D369）：數值字面值和公式型別的範圍轉成正規形式。給已經通過檢查的內容用。 */
export function normalizeRuleExpression(expression: StoredRuleExpression): JsonObject {
	const node = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(node)
		if (!isRecord(value)) return value
		const copy: Record<string, unknown> = {}
		for (const [key, item] of Object.entries(value)) copy[key] = node(item)
		if (Object.hasOwn(value, 'literal') && isRecord(value.literal) && typeof value.literal.value === 'string' && value.literal.type !== 'enum' && NUMBER.test(value.literal.value))
			copy.literal = { ...(copy.literal as Record<string, unknown>), value: canonicalExpressionDecimal(value.literal.value) }
		return copy
	}
	const bound = (type: unknown): unknown => {
		if (!isRecord(type) || Object.hasOwn(type, 'noun')) return type
		const copy: Record<string, unknown> = { ...type }
		for (const key of ['min', 'max']) if (typeof copy[key] === 'string' && NUMBER.test(copy[key] as string)) copy[key] = canonicalExpressionDecimal(copy[key] as string)
		return copy
	}
	const result: Record<string, unknown> = {}
	if (expression.formulas) result.formulas = Object.fromEntries(Object.entries(expression.formulas).map(([id, formula]) => [id, { ...formula, type: bound(formula.type), expression: node(formula.expression) }]))
	if (expression.predicates) result.predicates = Object.fromEntries(Object.entries(expression.predicates).map(([id, predicate]) => [id, { ...predicate, predicate: node(predicate.predicate) }]))
	return result as JsonObject
}

