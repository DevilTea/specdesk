import { formatExpressionUnit, normalizeExpressionUnit, type ExpressionUnit } from 'bedrock/expression'

import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, jsonValueNestingExceeds, type Diagnostic, type JsonObject, type JsonValue } from '../../domain/validation'
import { formulaScalarType } from './expression-compile'
import { expressionTooDeep, MAX_EXPRESSION_JSON_DEPTH, ruleDefinitions, walkNode, walkPredicate, type DefinitionKind, type ExpressionReference, type StoredFormula } from './expression-format'
import type { ExpressionWorld } from './expression-world'
import { nameMatch } from './names'
import { asciiLower, nounTypeFromKeyView, nounTypeKeyView, type StoredListType, type StoredNounType, type StoredScalarType } from './noun-type'

/**
 * Rule 的 `expression` 的 MCP key 檢視（W-03d；11 §2「MCP 的 key 檢視以名稱為 key、引用寫名稱，`id` 放在元素裡」〔推得：D323、D324〕，D342）。
 *
 * ```text
 * expression: {
 *   formulas?:   { <key>: { id?, title?, type: <型別的 key 檢視> | { noun: <名稱> }, expression: <運算式> } },
 *   predicates?: { <key>: { id?, title?, predicate: <Predicate> } }
 * }
 * ```
 *
 * - **引用寫名稱**：`{ noun }`、`{ formula }`、`{ predicate }`、`sum` 的 `list`、公式型別的 `{ noun }` 寫定義的 `key`（比對不分大小寫，只看
 *   沒有刪除的定義，D341），`{ field }` 寫欄位的 `key`（在那個 `sum` 的 list 名詞裡找，不分大小寫，D374），enum 字面值的 `value` 寫傳輸值。
 *   也可以直接寫 ID。名稱解析看整批套用之後的狀態（同一批建立或改名的名詞、公式也算，不論操作的先後），和 `{{ref:<key>}}` 相同（21 §2
 *   〔推得：D250、D324、D341、D342〕）；先找同一條 Rule 這次寫的定義。找不到、同名的超過一個、或種類不對時整批拒絕，不替呼叫端挑一個。
 * - **enum 字面值的傳輸值**（{@link enumLiterals}）：先看比較的另一邊（`eq`、`neq` 的另一個運算元、`in` 的左邊或選項、`if` 的另一支或公式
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

/** 這一批要換的一條 Rule 的 `expression`（key 檢視）。 */
export type PendingExpression = Readonly<{ rule: string; input: unknown; existing: unknown; path: string }>

/** 換好的結果：存放的形式，以及把存放格式的位置換回 key 檢視的位置的函式。 */
export type ExpressionConversion = Readonly<{ rule: string; expression?: JsonObject; issues: readonly Diagnostic[]; keyPath: (pointer: string) => string }>

/** 明寫的 `id` 被誰用了（整個 Workspace 的資源和元素）；沒有人用時是 undefined。 */
export type TakenIds = (id: string) => string | undefined

type Assigned = { kind: DefinitionKind; id: string; key: string; rule: string; at: string; value: Record<string, unknown> }

type EnumValue = Readonly<{ id: string; value: string }>

/** 型別的查詢：名詞的型別、公式宣告的型別（`{ noun }` 已經換成名詞的型別）。 */
type TypeLookup = Readonly<{ noun(id: string): StoredNounType | undefined; formula(id: string): StoredScalarType | undefined }>

const SECTIONS = [['formulas', 'formula'], ['predicates', 'predicate']] as const

function enumValues(type: StoredScalarType | StoredNounType | undefined): readonly EnumValue[] | undefined {
	return type?.type === 'enum' ? type.values.map(item => ({ id: item.id, value: item.value })) : undefined
}

/** 一個 enum 字面值和它比較的另一邊的 enum（看不出來時沒有 `expected`）。 */
type EnumLiteral = Readonly<{ path: string; literal: Record<string, unknown>; expected?: readonly EnumValue[] }>

/**
 * 一個定義（存 ID 的形式；enum 字面值可以還是傳輸值）裡每個 enum 字面值和它比較的另一邊的 enum：`eq`、`neq` 的另一個運算元、`in` 的左邊或
 * 選項、`if` 的另一支或公式宣告的型別。讀取和寫入用同一個函式，讀到的內容寫回時解析回同一個 ID。
 */
function enumLiterals(root: unknown, kind: DefinitionKind, base: string, declared: StoredScalarType | undefined, lookup: TypeLookup): readonly EnumLiteral[] {
	const found: EnumLiteral[] = []
	const staticEnum = (value: unknown, list: string | undefined): readonly EnumValue[] | undefined => {
		if (!isRecord(value)) return undefined
		if (typeof value.noun === 'string') {
			const type = lookup.noun(value.noun)
			return type?.type === 'list' ? undefined : enumValues(type)
		}
		if (typeof value.formula === 'string') return enumValues(lookup.formula(value.formula))
		if (typeof value.field === 'string') {
			const type = list === undefined ? undefined : lookup.noun(list)
			return type?.type === 'list' ? enumValues((type as StoredListType).fields.find(field => field.id === value.field)?.type) : undefined
		}
		// `if` 的兩支取聯集（D375）：看得出的那幾支的值合起來。
		if (value.op === 'if') {
			const branches = [staticEnum(value.then, list), staticEnum(value.else, list)].filter((item): item is readonly EnumValue[] => item !== undefined)
			return branches.length === 0 ? undefined : branches.flat()
		}
		return undefined
	}
	const node = (value: unknown, at: string, list: string | undefined, expected: readonly EnumValue[] | undefined): void => {
		if (!isRecord(value)) return
		if (isRecord(value.literal)) {
			if (value.literal.type === 'enum') found.push({ path: `${at}/literal/value`, literal: value.literal, ...(expected ? { expected } : {}) })
			return
		}
		if (value.op === 'if') {
			predicate(value.condition, `${at}/condition`, list)
			node(value.then, `${at}/then`, list, expected ?? staticEnum(value.else, list))
			node(value.else, `${at}/else`, list, expected ?? staticEnum(value.then, list))
			return
		}
		if (value.op === 'sum') {
			const inner = typeof value.list === 'string' ? value.list : undefined
			node(value.of, `${at}/of`, inner, undefined)
			predicate(value.where, `${at}/where`, inner)
			return
		}
		if (Object.hasOwn(value, 'arg')) node(value.arg, `${at}/arg`, list, undefined)
		if (Array.isArray(value.args)) value.args.forEach((item, index) => node(item, `${at}/args/${index}`, list, undefined))
	}
	const predicate = (value: unknown, at: string, list: string | undefined): void => {
		if (!isRecord(value) || !Array.isArray(value.args)) return
		const args = value.args
		if (value.op === 'all' || value.op === 'any' || value.op === 'not') args.forEach((item, index) => predicate(item, `${at}/args/${index}`, list))
		else if (value.op === 'in') {
			const options = Array.isArray(args[1]) ? args[1] : []
			const left = staticEnum(args[0], list)
			node(args[0], `${at}/args/0`, list, left ? undefined : options.map(option => staticEnum(option, list)).find(Boolean))
			options.forEach((option, index) => node(option, `${at}/args/1/${index}`, list, left))
		}
		else {
			node(args[0], `${at}/args/0`, list, staticEnum(args[1], list))
			node(args[1], `${at}/args/1`, list, staticEnum(args[0], list))
		}
	}
	if (kind === 'formula') node(root, base, undefined, enumValues(declared))
	else predicate(root, base, undefined)
	return found
}

/** 看不出比較的另一邊時，「這個定義用到的 enum」：宣告的型別、引用的名詞（含 list 名詞的 enum 欄位）、引用的公式宣告的型別。 */
function fallbackEnumValues(root: unknown, kind: DefinitionKind, declared: StoredScalarType | undefined, lookup: TypeLookup): readonly EnumValue[] {
	const references: ExpressionReference[] = []
	const context = { definition: '', references, name: (_: ExpressionReference['kind'], id: string) => id }
	if (kind === 'formula') walkNode(root, '', context)
	else walkPredicate(root, '', context)
	const found: EnumValue[] = []
	const fromType = (type: StoredScalarType | StoredNounType | undefined) => {
		if (type?.type === 'enum') found.push(...enumValues(type)!)
		if (type?.type === 'list') for (const field of (type as StoredListType).fields) fromType(field.type)
	}
	fromType(declared)
	for (const reference of references) {
		if (reference.kind === 'noun' || reference.kind === 'list') fromType(lookup.noun(reference.target))
		if (reference.kind === 'formula') fromType(lookup.formula(reference.target))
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
			return formula ? formulaScalarType(world, formula) : undefined
		},
	}
}

/**
 * 把這一批的 key 檢視換成存放的形式。`world` 是整批套用之後的 Workspace（這些 Rule 的 `expression` 已經拿掉）；`newId` 配發元素 ID；`taken`
 * 回答明寫的 `id` 是不是別的資源或元素正在用。
 */
export function convertExpressions(pending: readonly PendingExpression[], world: ExpressionWorld, newId: () => string, taken: TakenIds = () => undefined): readonly ExpressionConversion[] {
	// 第一輪：每條 Rule 的定義配發 ID，登記這一批的名稱。
	const assigned = new Map<string, Assigned[]>()
	const batchNames = new Map<string, Assigned[]>()
	const issuesOf = new Map<string, Diagnostic[]>()
	const takenInBatch = new Map<string, string>()
	for (const item of pending) {
		const issues: Diagnostic[] = []
		issuesOf.set(item.rule, issues)
		const list: Assigned[] = []
		assigned.set(item.rule, list)
		if (!isRecord(item.input)) continue
		const existing = ruleDefinitions(item.existing)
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
					const own = typeof written === 'string' ? existing.find(element => element.id === written) : undefined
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
	const declaredTypes = new Map<string, StoredScalarType | undefined>()
	const nounByName = (name: string): string | undefined => isUuidV7(name) ? name : world.nameTable().get(nameMatch(name)).find(entry => !entry.deleted && entry.kind === 'noun')?.id
	const convertedTypes = new Map<string, Readonly<{ type: unknown; issues: readonly Diagnostic[] }>>()
	for (const item of pending) {
		const existing = ruleDefinitions(item.existing)
		for (const entry of assigned.get(item.rule)!) {
			if (entry.kind !== 'formula' || !Object.hasOwn(entry.value, 'type')) continue
			const type = entry.value.type
			if (isRecord(type) && Object.hasOwn(type, 'noun') && Object.keys(type).length === 1) {
				const target = typeof type.noun === 'string' ? nounByName(type.noun) : undefined
				const noun = target === undefined ? undefined : world.noun(target)
				declaredTypes.set(entry.id, noun?.type && noun.type.type !== 'list' ? noun.type : undefined)
				continue
			}
			// 直接寫的型別（直接寫的 enum 的值照名詞 enum 的 key 檢視，D358）：先全部換好，同一批裡任何定義引用它時看到的都是同一個型別。
			const previous = existing.find(definition => definition.id === entry.id)?.formula?.type
			const converted = nounTypeFromKeyView(type, isRecord(previous) && !Object.hasOwn(previous, 'noun') ? previous : undefined, newId, jsonPointer(entry.at, 'type'))
			convertedTypes.set(entry.id, converted)
			declaredTypes.set(entry.id, isRecord(converted.type) ? converted.type as unknown as StoredScalarType : undefined)
		}
	}
	// 這一批的公式直接寫的 enum 值（換好之後的 ID）也是 Workspace 裡的元素：明寫的公式、Predicate `id` 不能佔用它們，和單獨寫時由
	// `taken` 擋下的結果一致（review P2）。
	const inlineOwners = new Map<string, string>()
	for (const [owner, converted] of convertedTypes) {
		const values = isRecord(converted.type) && Array.isArray(converted.type.values) ? converted.type.values : []
		for (const value of values) if (isRecord(value) && typeof value.id === 'string') inlineOwners.set(value.id, `an enum value of the formula ${owner}`)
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
	}
	// 第二輪：型別和運算式。
	return pending.map((item): ExpressionConversion => {
		const issues = issuesOf.get(item.rule)!
		const list = assigned.get(item.rule)!
		const keyOfId = new Map(list.map(entry => [entry.id, entry.key]))
		const keyPath = (pointer: string): string => {
			const prefix = `${item.path}/`
			if (!pointer.startsWith(prefix)) return pointer
			const segments = pointer.slice(prefix.length).split('/')
			if (segments.length >= 2 && keyOfId.has(segments[1]!)) segments[1] = jsonPointer('', keyOfId.get(segments[1]!)!).slice(1)
			return `${prefix}${segments.join('/')}`
		}
		if (!isRecord(item.input)) return { rule: item.rule, issues, keyPath, ...(item.input === undefined ? {} : { expression: item.input as JsonObject }) }
		// 不認得的欄位（包括 `properties`）照原樣留著，由內容檢查報。
		const resolve = (kinds: readonly string[], name: string, at: string, what: string): string | undefined => {
			if (isUuidV7(name)) return name
			const local = list.filter(entry => nameMatch(entry.key) === nameMatch(name))
			if (local.length === 1 && kinds.includes(local[0]!.kind)) return local[0]!.id
			const inBatch = (batchNames.get(nameMatch(name)) ?? []).filter(entry => entry.rule !== item.rule)
			const live = world.nameTable().get(nameMatch(name)).filter(entry => !entry.deleted && !(pendingRules.has(entry.resource)))
			const candidates = [...local.map(entry => ({ kind: entry.kind, id: entry.id })), ...inBatch.map(entry => ({ kind: entry.kind, id: entry.id })), ...live.map(entry => ({ kind: entry.kind, id: entry.id }))]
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
				if (isRecord(type) && Object.hasOwn(type, 'noun') && Object.keys(type).length === 1 && typeof type.noun === 'string') {
					const target = resolve(['noun'], type.noun, jsonPointer(jsonPointer(entry.at, 'type'), 'noun'), 'The type noun')
					if (target) element.type = { noun: target }
				}
				else if (convertedTypes.has(entry.id)) {
					const converted = convertedTypes.get(entry.id)!
					issues.push(...converted.issues.map(issue => ({ ...issue, code: 'semantic.expression_invalid' })))
					element.type = converted.type
				}
			}
			const node = (value: unknown, at: string, sumList?: string): unknown => {
				if (!isRecord(value)) return value
				if (Object.hasOwn(value, 'literal') && isRecord(value.literal)) {
					const literal: Record<string, unknown> = { ...value.literal }
					if (Object.hasOwn(literal, 'unit')) {
						const parsed = normalizeExpressionUnit(literal.unit)
						if (!parsed.ok) issues.push({ code: 'semantic.expression_invalid', path: `${at}/literal/unit`, message: `${parsed.message}. unit is an object such as { "kg": -1 } or text such as "1/kg" (11 §2, D367).` })
						else if (parsed.unit === undefined) delete literal.unit
						else literal.unit = parsed.unit
					}
					return { ...value, literal }
				}
				if (Object.keys(value).length === 1) {
					for (const kind of ['noun', 'formula'] as const) {
						if (typeof value[kind] !== 'string') continue
						return { [kind]: resolve([kind], value[kind] as string, `${at}/${kind}`, `The ${kind} reference`) ?? value[kind] }
					}
					if (typeof value.field === 'string') {
						if (isUuidV7(value.field)) return value
						const noun = sumList === undefined ? undefined : world.noun(sumList)
						const field = noun?.type?.type === 'list' ? (noun.type as StoredListType).fields.find(candidate => asciiLower(candidate.key) === asciiLower(value.field as string)) : undefined
						if (!field) {
							issues.push({ code: 'semantic.expression_ref_unresolved', path: `${at}/field`, message: `The field ${JSON.stringify(value.field)} is not a field of the list ${sumList === undefined ? '(unknown)' : sumList} this sum reads (D358).` })
							return value
						}
						return { field: field.id }
					}
				}
				const copy: Record<string, unknown> = { ...value }
				if (value.op === 'sum') {
					const target = typeof value.list === 'string' ? resolve(['noun'], value.list, `${at}/list`, 'The list') : undefined
					if (target) copy.list = target
					if (Object.hasOwn(value, 'of')) copy.of = node(value.of, `${at}/of`, target)
					if (Object.hasOwn(value, 'where')) copy.where = predicate(value.where, `${at}/where`, target)
					return copy
				}
				if (value.op === 'if') {
					if (Object.hasOwn(value, 'condition')) copy.condition = predicate(value.condition, `${at}/condition`, sumList)
					for (const branch of ['then', 'else']) if (Object.hasOwn(value, branch)) copy[branch] = node(value[branch], `${at}/${branch}`, sumList)
					return copy
				}
				if (Object.hasOwn(value, 'arg')) copy.arg = node(value.arg, `${at}/arg`, sumList)
				if (Array.isArray(value.args)) copy.args = value.args.map((item, index) => node(item, `${at}/args/${index}`, sumList))
				return copy
			}
			const predicate = (value: unknown, at: string, sumList?: string): unknown => {
				if (!isRecord(value)) return value
				if (Object.keys(value).length === 1 && typeof value.predicate === 'string') return { predicate: resolve(['predicate'], value.predicate, `${at}/predicate`, 'The predicate reference') ?? value.predicate }
				if (!Array.isArray(value.args)) return value
				const copy: Record<string, unknown> = { ...value }
				if (value.op === 'all' || value.op === 'any' || value.op === 'not') copy.args = value.args.map((item, index) => predicate(item, `${at}/args/${index}`, sumList))
				else if (value.op === 'in') copy.args = value.args.map((item, index) => index === 1 && Array.isArray(item) ? item.map((option, position) => node(option, `${at}/args/1/${position}`, sumList)) : node(item, `${at}/args/${index}`, sumList))
				else copy.args = value.args.map((item, index) => node(item, `${at}/args/${index}`, sumList))
				return copy
			}
			const bodyAt = jsonPointer(entry.at, entry.kind === 'formula' ? 'expression' : 'predicate')
			let converted: unknown
			if (entry.kind === 'formula' && Object.hasOwn(rest, 'expression')) converted = element.expression = node(rest.expression, bodyAt)
			if (entry.kind === 'predicate' && Object.hasOwn(rest, 'predicate')) converted = element.predicate = predicate(rest.predicate, bodyAt)
			// enum 字面值的傳輸值：先看比較的另一邊是哪個 enum（引用已經換成 ID），看不出來時才在這個定義用到的 enum 裡找。
			const declared = entry.kind === 'formula' ? declaredTypes.get(entry.id) : undefined
			let fallback: readonly EnumValue[] | undefined
			for (const literal of enumLiterals(converted, entry.kind, bodyAt, declared, lookup)) {
				const value = literal.literal.value
				if (typeof value !== 'string' || isUuidV7(value)) continue
				const ids = enumIdsOf(value, literal, () => fallback ??= fallbackEnumValues(converted, entry.kind, declared, lookup))
				if (ids.length === 1) literal.literal.value = ids[0]
				else if (literal.expected && ids.length > 1) issues.push({ code: 'semantic.expression_ref_ambiguous', path: literal.path, message: `${JSON.stringify(value)} is a value of more than one enum it is compared with (${ids.join(', ')}); write the enum value's ID (D358).` })
				else if (literal.expected) issues.push({ code: 'semantic.expression_ref_unresolved', path: literal.path, message: `${JSON.stringify(value)} is not a value of the enum it is compared with (${literal.expected.map(item => item.value).join(', ')}); write one of those values, or the enum value's ID (D358).` })
				else issues.push({ code: ids.length === 0 ? 'semantic.expression_ref_unresolved' : 'semantic.expression_ref_ambiguous', path: literal.path, message: ids.length === 0 ? `${JSON.stringify(value)} is not a value of an enum this ${entry.kind} uses (its declared type, the nouns and formulas it reads); write a value of that enum, or the enum value's ID (D358).` : `${JSON.stringify(value)} is a value of more than one enum this ${entry.kind} uses (${ids.join(', ')}); write the enum value's ID (D358).` })
			}
			;(entry.kind === 'formula' ? formulas : predicates)[entry.id] = element as JsonObject
		}
		const expression: JsonObject = {}
		for (const key of Object.keys(item.input)) {
			if (key === 'formulas') expression.formulas = isRecord(item.input.formulas) ? formulas : item.input.formulas as JsonValue
			else if (key === 'predicates') expression.predicates = isRecord(item.input.predicates) ? predicates : item.input.predicates as JsonValue
			else expression[key] = item.input[key] as JsonValue
		}
		return { rule: item.rule, expression, issues, keyPath }
	})
}

/**
 * 存放的 `expression` 換成讀取的 key 檢視（見檔頭）：引用只在名稱寫回會解析回同一個 ID 時寫名稱，否則寫 ID（這條 Rule 自己的同名定義會遮住
 * 別處的定義）。內容不合法時照存放的原樣。
 */
export function ruleExpressionKeyView(expression: unknown, world: ExpressionWorld): JsonValue {
	if (!isRecord(expression)) return expression as JsonValue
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
	const node = (value: unknown, list?: string): unknown => {
		if (Array.isArray(value)) return value.map(item => node(item, list))
		if (!isRecord(value)) return value
		if (isRecord(value.literal)) {
			const literal: Record<string, unknown> = { ...value.literal }
			if (isRecord(literal.unit)) literal.unit = formatExpressionUnit(literal.unit as ExpressionUnit)
			return { ...value, literal }
		}
		if (Object.keys(value).length === 1) {
			for (const kind of ['noun', 'formula', 'predicate'] as const) if (typeof value[kind] === 'string') return { [kind]: name(value[kind] as string, [kind]) }
			if (typeof value.field === 'string') {
				const noun = list === undefined ? undefined : world.noun(list)
				const fields = noun?.type?.type === 'list' ? (noun.type as StoredListType).fields : []
				const field = fields.find(item => item.id === value.field)
				// 寫回時依 ASCII 小寫找第一個同名的欄位：只有找回同一個欄位時才寫 `key`。
				const back = field ? fields.find(item => asciiLower(item.key) === asciiLower(field.key)) : undefined
				return { field: field && back?.id === field.id ? field.key : value.field }
			}
		}
		const copy: Record<string, unknown> = {}
		const listId = value.op === 'sum' && typeof value.list === 'string' ? value.list : list
		for (const [key, item] of Object.entries(value)) {
			if (key === 'list' && value.op === 'sum' && typeof item === 'string') copy.list = name(item, ['noun'])
			else copy[key] = node(item, listId)
		}
		return copy
	}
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
			const declared = definition.formula ? formulaScalarType(world, definition.formula) : undefined
			// enum 字面值：寫回時用同一個規則解析傳輸值，解析回同一個 ID 才寫傳輸值，否則寫 ID。
			const display = structuredClone(body) as unknown
			let fallback: readonly EnumValue[] | undefined
			for (const literal of enumLiterals(display, kind, '', declared, lookup)) {
				const id = literal.literal.value
				if (typeof id !== 'string') continue
				const value = world.enumValue(id)?.value
				if (value === undefined || isUuidV7(value)) continue
				const ids = enumIdsOf(value, literal, () => fallback ??= fallbackEnumValues(body, kind, declared, lookup))
				if (ids.length === 1 && ids[0] === id) literal.literal.value = value
			}
			const view: Record<string, unknown> = { id: definition.id }
			for (const [field, item] of Object.entries(rest)) {
				if (field === 'type') {
					const type = item as StoredFormula['type']
					view.type = isRecord(type) && Object.hasOwn(type, 'noun') ? { noun: name((type as Readonly<{ noun: string }>).noun, ['noun']) } : nounTypeKeyView(type)
				}
				else if (field === 'expression' || field === 'predicate') view[field] = node(display)
				else view[field] = item
			}
			map[Object.hasOwn(map, definition.key) ? definition.id : definition.key] = view as JsonObject
		}
		out[section] = map
	}
	return out
}
