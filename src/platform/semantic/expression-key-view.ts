import { formatExpressionUnit, normalizeExpressionUnit, type ExpressionUnit } from 'bedrock/expression'

import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject, type JsonValue } from '../../domain/validation'
import { formulaScalarType } from './expression-compile'
import { ruleDefinitions, type DefinitionKind, type StoredFormula } from './expression-format'
import type { ExpressionWorld } from './expression-world'
import { nameMatch } from './names'
import { nounTypeFromKeyView, nounTypeKeyView, type StoredListType, type StoredNounType, type StoredScalarType } from './noun-type'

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
 *   沒有刪除的定義，D341），`{ field }` 寫欄位的 `key`（在那個 `sum` 的 list 名詞裡找），enum 字面值的 `value` 寫傳輸值。也可以直接寫 ID。
 *   名稱解析看整批套用之後的狀態（同一批建立或改名的名詞、公式也算，不論操作的先後），和 `{{ref:<key>}}` 相同（21 §2〔推得：D250、D324、
 *   D341、D342〕）；先找同一條 Rule 這次寫的定義。找不到、同名的超過一個、或種類不對時整批拒絕，不替呼叫端挑一個、也不默默存成文字。
 * - **enum 字面值**：傳輸值在「這個定義用到的 enum」裡找（公式宣告的 enum 型別、引用的 enum 名詞和 list 名詞的 enum 欄位、引用的公式宣告的
 *   enum 型別）；剛好一個 enum 值符合時用它的 ID，沒有或超過一個時拒絕，請直接寫 enum 值的 ID。這是 MCP 寫法的實作細節（24 §1：工具的
 *   參數是實作細節），存放的形式照 11 §2 存 enum 值的 ID。
 * - **元素的 ID**（D342、D352 的規則，11 §2〔推得：D57、D352、D356〕）：有 `id` 就是那個元素；沒有 `id` 時沿用這條 Rule 裡同種、同 `key` 的
 *   既有元素的 ID；找不到時工具配發。明寫的 `id` 在這條 Rule 裡找不到時，只要是格式正確的小寫 UUIDv7、Workspace 裡沒有別的公式或
 *   Predicate 使用（公式和 Predicate 的唯一範圍是整個 Workspace），就當成這個元素的 ID。
 * - **單位**：型別和字面值的 `unit` 接受物件或字串（D367），存成正規的物件。
 * - 讀取的 key 檢視（{@link ruleExpressionKeyView}）反過來：ID 換成名稱（解析不到的照寫 ID），`unit` 寫正規字串（不含幣別）。原樣寫回時
 *   得到同樣的存放內容。
 */

/** 這一批要換的一條 Rule 的 `expression`（key 檢視）。 */
export type PendingExpression = Readonly<{ rule: string; input: unknown; existing: unknown; path: string }>

/** 換好的結果：存放的形式，以及把存放格式的位置換回 key 檢視的位置的函式。 */
export type ExpressionConversion = Readonly<{ rule: string; expression?: JsonObject; issues: readonly Diagnostic[]; keyPath: (pointer: string) => string }>

type Assigned = { kind: DefinitionKind; id: string; key: string; rule: string; at: string; value: Record<string, unknown> }

const SECTIONS = [['formulas', 'formula'], ['predicates', 'predicate']] as const

/**
 * 把這一批的 key 檢視換成存放的形式。`world` 是整批套用之後的 Workspace（這些 Rule 的 `expression` 已經拿掉）；`newId` 配發元素 ID。
 */
export function convertExpressions(pending: readonly PendingExpression[], world: ExpressionWorld, newId: () => string): readonly ExpressionConversion[] {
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
					const owner = typeof written === 'string' ? world.nameTable().byId(written) : undefined
					if (typeof written !== 'string' || !isUuidV7(written)) {
						issues.push({ code: 'semantic.expression_invalid', path: jsonPointer(at, 'id'), message: `${JSON.stringify(written)} is not an element ID: element IDs are lowercase UUIDv7 (D57); leave id out to have the tool assign one (D134).` })
						id = newId()
					}
					else if ((owner !== undefined && owner.resource !== item.rule) || (takenInBatch.has(written) && takenInBatch.get(written) !== at) || world.noun(written)) {
						issues.push({ code: 'semantic.expression_invalid', path: jsonPointer(at, 'id'), message: `${written} is already the ID of another element (${owner ? `the ${owner.kind} ${owner.key} of ${owner.resource}` : takenInBatch.get(written) ?? 'a noun'}); formula and predicate IDs are unique in the Workspace (11 §2, D352).` })
						id = newId()
					}
					else id = written
				}
				else id = existing.find(element => element.kind === kind && element.key === key && !list.some(other => other.id === element.id))?.id ?? newId()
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
		const existingDefinitions = ruleDefinitions(item.existing)
		const lookup = (kinds: readonly string[], name: string, at: string, what: string): string | undefined => {
			if (isUuidV7(name)) return name
			const local = list.filter(entry => nameMatch(entry.key) === nameMatch(name))
			if (local.length === 1 && kinds.includes(local[0]!.kind)) return local[0]!.id
			const inBatch = (batchNames.get(nameMatch(name)) ?? []).filter(entry => entry.rule !== item.rule)
			const live = world.nameTable().get(nameMatch(name)).filter(entry => !entry.deleted && !(pendingRules.has(entry.resource)))
			const candidates = [...local.map(entry => ({ kind: entry.kind, id: entry.id, key: entry.key })), ...inBatch.map(entry => ({ kind: entry.kind, id: entry.id, key: entry.key })), ...live.map(entry => ({ kind: entry.kind, id: entry.id, key: entry.key }))]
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
		/** 一個定義會用到的 enum 值（enum 字面值用傳輸值寫時從這裡找）。 */
		const enumValuesFor = (entry: Assigned, refs: ReadonlySet<string>, declared: StoredScalarType | undefined): readonly Readonly<{ id: string; value: string }>[] => {
			const found: { id: string; value: string }[] = []
			const fromType = (type: StoredScalarType | StoredNounType | undefined) => {
				if (!type) return
				if (type.type === 'enum') found.push(...type.values.map(value => ({ id: value.id, value: value.value })))
				if (type.type === 'list') for (const field of (type as StoredListType).fields) fromType(field.type)
			}
			fromType(declared)
			for (const ref of refs) {
				const noun = world.noun(ref)
				if (noun?.type) fromType(noun.type)
				const definition = world.definition(ref)
				if (definition?.element.formula && !pendingRules.has(definition.rule)) fromType(formulaScalarType(world, definition.element.formula))
				const sibling = [...assigned.values()].flat().find(other => other.id === ref && other !== entry)
				if (sibling?.kind === 'formula') fromType(declaredTypes.get(sibling.id))
			}
			return found
		}
		const declaredTypes = new Map<string, StoredScalarType | undefined>()
		for (const entry of [...assigned.values()].flat()) {
			if (entry.kind !== 'formula') continue
			const type = entry.value.type
			if (isRecord(type) && Object.hasOwn(type, 'noun')) {
				const target = typeof type.noun === 'string' ? (isUuidV7(type.noun) ? type.noun : world.nameTable().get(nameMatch(type.noun)).find(name => !name.deleted && name.kind === 'noun')?.id) : undefined
				const noun = target === undefined ? undefined : world.noun(target)
				declaredTypes.set(entry.id, noun?.type && noun.type.type !== 'list' ? noun.type : undefined)
			}
		}
		const formulas: Record<string, JsonObject> = {}
		const predicates: Record<string, JsonObject> = {}
		for (const entry of list) {
			const { id: _id, ...rest } = entry.value
			void _id
			const element: Record<string, unknown> = { key: entry.key, ...rest }
			const refs = new Set<string>()
			// 公式的型別：`{ noun: <名稱> }` 或純量型別（直接寫的 enum 的值照名詞 enum 的 key 檢視，D358）。
			if (entry.kind === 'formula') {
				const type = rest.type
				if (isRecord(type) && Object.hasOwn(type, 'noun') && Object.keys(type).length === 1 && typeof type.noun === 'string') {
					const target = lookup(['noun'], type.noun, jsonPointer(jsonPointer(entry.at, 'type'), 'noun'), 'The type noun')
					if (target) {
						element.type = { noun: target }
						refs.add(target)
					}
				}
				else if (Object.hasOwn(rest, 'type')) {
					const previous = existingDefinitions.find(definition => definition.id === entry.id)?.formula?.type
					const converted = nounTypeFromKeyView(type, isRecord(previous) && !Object.hasOwn(previous, 'noun') ? previous : undefined, newId, jsonPointer(entry.at, 'type'))
					issues.push(...converted.issues.map(issue => ({ ...issue, code: 'semantic.expression_invalid' })))
					element.type = converted.type
					declaredTypes.set(entry.id, isRecord(converted.type) ? converted.type as unknown as StoredScalarType : undefined)
				}
			}
			const declared = entry.kind === 'formula' ? declaredTypes.get(entry.id) : undefined
			const unresolvedEnums: { holder: Record<string, unknown>; value: string; at: string }[] = []
			const node = (value: unknown, at: string, list?: string): unknown => {
				if (!isRecord(value)) return value
				if (Object.hasOwn(value, 'literal') && isRecord(value.literal)) {
					const literal: Record<string, unknown> = { ...value.literal }
					if (Object.hasOwn(literal, 'unit')) {
						const parsed = normalizeExpressionUnit(literal.unit)
						if (!parsed.ok) issues.push({ code: 'semantic.expression_invalid', path: `${at}/literal/unit`, message: `${parsed.message}. unit is an object such as { "kg": -1 } or text such as "1/kg" (11 §2, D367).` })
						else if (parsed.unit === undefined) delete literal.unit
						else literal.unit = parsed.unit
					}
					if (literal.type === 'enum' && typeof literal.value === 'string' && !isUuidV7(literal.value)) unresolvedEnums.push({ holder: literal, value: literal.value, at: `${at}/literal/value` })
					return { ...value, literal }
				}
				if (Object.keys(value).length === 1) {
					for (const [kind, kinds] of [['noun', ['noun']], ['formula', ['formula']]] as const) {
						if (typeof value[kind] !== 'string') continue
						const target = lookup(kinds, value[kind] as string, `${at}/${kind}`, `The ${kind} reference`)
						if (target) refs.add(target)
						return { [kind]: target ?? value[kind] }
					}
					if (typeof value.field === 'string') {
						if (isUuidV7(value.field)) return value
						const noun = list === undefined ? undefined : world.noun(list)
						const field = noun?.type?.type === 'list' ? (noun.type as StoredListType).fields.find(item => item.key === value.field) : undefined
						if (!field) {
							issues.push({ code: 'semantic.expression_ref_unresolved', path: `${at}/field`, message: `The field ${JSON.stringify(value.field)} is not a field of the list ${list === undefined ? '(unknown)' : list} this sum reads (D358).` })
							return value
						}
						return { field: field.id }
					}
				}
				const copy: Record<string, unknown> = { ...value }
				if (value.op === 'sum') {
					const target = typeof value.list === 'string' ? lookup(['noun'], value.list, `${at}/list`, 'The list') : undefined
					if (target) {
						copy.list = target
						refs.add(target)
					}
					if (Object.hasOwn(value, 'of')) copy.of = node(value.of, `${at}/of`, target)
					if (Object.hasOwn(value, 'where')) copy.where = predicate(value.where, `${at}/where`, target)
					return copy
				}
				if (value.op === 'if') {
					if (Object.hasOwn(value, 'condition')) copy.condition = predicate(value.condition, `${at}/condition`, list)
					for (const branch of ['then', 'else']) if (Object.hasOwn(value, branch)) copy[branch] = node(value[branch], `${at}/${branch}`, list)
					return copy
				}
				if (Object.hasOwn(value, 'arg')) copy.arg = node(value.arg, `${at}/arg`, list)
				if (Array.isArray(value.args)) copy.args = value.args.map((item, index) => node(item, `${at}/args/${index}`, list))
				return copy
			}
			const predicate = (value: unknown, at: string, list?: string): unknown => {
				if (!isRecord(value)) return value
				if (Object.keys(value).length === 1 && typeof value.predicate === 'string') {
					const target = lookup(['predicate'], value.predicate, `${at}/predicate`, 'The predicate reference')
					if (target) refs.add(target)
					return { predicate: target ?? value.predicate }
				}
				if (!Array.isArray(value.args)) return value
				const copy: Record<string, unknown> = { ...value }
				if (value.op === 'all' || value.op === 'any' || value.op === 'not') copy.args = value.args.map((item, index) => predicate(item, `${at}/args/${index}`, list))
				else if (value.op === 'in') copy.args = value.args.map((item, index) => index === 1 && Array.isArray(item) ? item.map((option, position) => node(option, `${at}/args/1/${position}`, list)) : node(item, `${at}/args/${index}`, list))
				else copy.args = value.args.map((item, index) => node(item, `${at}/args/${index}`, list))
				return copy
			}
			if (entry.kind === 'formula' && Object.hasOwn(rest, 'expression')) element.expression = node(rest.expression, jsonPointer(entry.at, 'expression'))
			if (entry.kind === 'predicate' && Object.hasOwn(rest, 'predicate')) element.predicate = predicate(rest.predicate, jsonPointer(entry.at, 'predicate'))
			if (unresolvedEnums.length > 0) {
				const candidates = enumValuesFor(entry, refs, declared)
				for (const literal of unresolvedEnums) {
					const ids = [...new Set(candidates.filter(candidate => candidate.value === literal.value).map(candidate => candidate.id))]
					if (ids.length === 1) literal.holder.value = ids[0]
					else issues.push({ code: ids.length === 0 ? 'semantic.expression_ref_unresolved' : 'semantic.expression_ref_ambiguous', path: literal.at, message: ids.length === 0 ? `${JSON.stringify(literal.value)} is not a value of an enum this ${entry.kind} uses (its declared type, the nouns and formulas it reads); write a value of that enum, or the enum value's ID (D358).` : `${JSON.stringify(literal.value)} is a value of more than one enum this ${entry.kind} uses (${ids.join(', ')}); write the enum value's ID (D358).` })
				}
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

/** 存放的 `expression` 換成讀取的 key 檢視（見檔頭）。內容不合法時照存放的原樣。 */
export function ruleExpressionKeyView(expression: unknown, world: ExpressionWorld): JsonValue {
	if (!isRecord(expression)) return expression as JsonValue
	const definitions = ruleDefinitions(expression)
	const name = (id: string): string => world.keyOf(id) ?? id
	const node = (value: unknown, list?: string): unknown => {
		if (Array.isArray(value)) return value.map(item => node(item, list))
		if (!isRecord(value)) return value
		if (isRecord(value.literal)) {
			const literal: Record<string, unknown> = { ...value.literal }
			if (literal.type === 'enum' && typeof literal.value === 'string') literal.value = world.enumValue(literal.value)?.value ?? literal.value
			if (isRecord(literal.unit)) literal.unit = formatExpressionUnit(literal.unit as ExpressionUnit)
			return { ...value, literal }
		}
		if (Object.keys(value).length === 1) {
			for (const kind of ['noun', 'formula', 'predicate'] as const) if (typeof value[kind] === 'string') return { [kind]: name(value[kind] as string) }
			if (typeof value.field === 'string') {
				const noun = list === undefined ? undefined : world.noun(list)
				const field = noun?.type?.type === 'list' ? (noun.type as StoredListType).fields.find(item => item.id === value.field) : undefined
				return { field: field?.key ?? value.field }
			}
		}
		const copy: Record<string, unknown> = {}
		const listId = value.op === 'sum' && typeof value.list === 'string' ? value.list : list
		for (const [key, item] of Object.entries(value)) {
			if (key === 'list' && value.op === 'sum' && typeof item === 'string') copy.list = name(item)
			else copy[key] = node(item, listId)
		}
		return copy
	}
	const out: JsonObject = {}
	for (const [section] of SECTIONS) {
		if (!isRecord(expression[section])) {
			if (Object.hasOwn(expression, section)) out[section] = expression[section] as JsonValue
			continue
		}
		const map: JsonObject = {}
		for (const definition of definitions.filter(item => item.path.startsWith(`/expression/${section}/`))) {
			const element = (definition.formula ?? definition.predicate) as Record<string, unknown>
			const { key: _key, ...rest } = element
			void _key
			const view: Record<string, unknown> = { id: definition.id }
			for (const [field, item] of Object.entries(rest)) {
				if (field === 'type') {
					const type = item as StoredFormula['type']
					view.type = isRecord(type) && Object.hasOwn(type, 'noun') ? { noun: name((type as Readonly<{ noun: string }>).noun) } : nounTypeKeyView(type)
				}
				else if (field === 'expression' || field === 'predicate') view[field] = node(item)
				else view[field] = item
			}
			map[Object.hasOwn(map, definition.key) ? definition.id : definition.key] = view as JsonObject
		}
		out[section] = map
	}
	return out
}
