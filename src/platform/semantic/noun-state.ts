import { canonicalExpressionDecimal } from 'bedrock/expression'

import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonValue } from '../../domain/validation'
import { isDecimalString, valueProblem } from './decision-table'
import { DEFINED_BY_FIELD } from './defined-by'
import { listIntegrityProblems } from './list-integrity'
import {
	fieldValueType,
	isRichType,
	mapTypedValue,
	onlyIfOf,
	onlyIfText,
	richValueProblem,
	setElementType,
	validateNounType,
	type ListLookup,
	type SetUniverse,
	type StoredField,
	type StoredFieldType,
	type StoredNounType,
	type StoredScalarType,
} from './noun-type'

/**
 * 狀態模型在名詞和 Lifecycle 上的欄位（17 §1.1、§4、§9.1〔共識：D503 (1)、D554、D560、D563〕）：
 *
 * - `per`（名詞、Lifecycle）：會變的資料屬於誰。`{ lifecycleId }`、`{ nounId }` 或 `"system"`，存 ID，沒有簡寫。
 * - `initial`（名詞）：一開始的值。和例子列的一格同一種存法（`examples-columns.ts`）；`null` 是沒有值，省略是不知道。
 * - `outside`（名詞）：值由外面決定。`"fixed"`、`"free"`；`"increasing"` 還沒有做到檢查，寫了就拒絕。
 *
 * 這裡只有寫入時拒絕的（A 級），只看同一個資源。要讀別的資源才知道的在 `noun-state-check.ts`（B 級）。三個欄位都沒寫時什麼都不做。
 */

export const PER_FIELD = 'per'
export const INITIAL_FIELD = 'initial'
export const OUTSIDE_FIELD = 'outside'

/** 屬於整個系統的（17 §1.1）。 */
export const PER_SYSTEM = 'system'

export type StoredPer = Readonly<{ lifecycleId: string }> | Readonly<{ nounId: string }> | typeof PER_SYSTEM
export type StoredOutside = 'fixed' | 'free'

/** 還沒有做到檢查的寫法（17 §9.1〔共識：D563〕）：寫了就拒絕，不會有寫得進去、卻沒有人檢查的內容。 */
export const NOT_SUPPORTED_YET = 'semantic.not_supported_yet'
export const NOUN_INITIAL_INVALID = 'semantic.noun_initial_invalid'
export const NOUN_OUTSIDE_CONFLICT = 'semantic.noun_outside_conflict'

const PER_SHAPE = 'per is { lifecycleId: <Lifecycle> } (each subject of that Lifecycle has its own), { nounId: <noun> } (each value of that noun has its own) or "system" (one for the whole system) (17 §1.1)'

/** `per` 指到的資源；`"system"`、形狀不對時是 undefined。`path` 相對於資源。 */
export function perTarget(per: unknown): Readonly<{ kind: 'lifecycle' | 'noun'; id: string; path: string }> | undefined {
	if (!isRecord(per)) return undefined
	if (isUuidV7(per.lifecycleId)) return { kind: 'lifecycle', id: per.lifecycleId, path: `/${PER_FIELD}/lifecycleId` }
	return isUuidV7(per.nounId) ? { kind: 'noun', id: per.nounId, path: `/${PER_FIELD}/nounId` } : undefined
}

/** `per` 的形狀（名詞和 Lifecycle 相同）。 */
export function validatePer(per: unknown): readonly Diagnostic[] {
	const path = `/${PER_FIELD}`
	if (per === PER_SYSTEM) return []
	const keys = isRecord(per) ? Object.keys(per) : []
	if (!isRecord(per) || keys.length !== 1 || (keys[0] !== 'lifecycleId' && keys[0] !== 'nounId')) return [{ code: 'semantic.invalid_value', path, message: `${PER_SHAPE}.` }]
	const field = keys[0]
	return isUuidV7(per[field]) ? [] : [{ code: 'semantic.invalid_id', path: jsonPointer(path, field), message: field === 'nounId' ? 'per.nounId is the internal ID (a lowercase UUIDv7) of a noun; write_semantic_nodes takes the noun\'s key (17 §9.1).' : 'per.lifecycleId is the internal ID (a lowercase UUIDv7) of a Lifecycle (17 §9.1).' }]
}

/** 名詞的 `per`、`outside`、`initial`（A 級）。 */
export function validateNounState(data: Readonly<Record<string, unknown>>): readonly Diagnostic[] {
	const issues: Diagnostic[] = []
	if (Object.hasOwn(data, PER_FIELD)) issues.push(...validatePer(data.per))
	const computed = Object.hasOwn(data, DEFINED_BY_FIELD)
	const conflict = (field: string, message: string) => issues.push({ code: NOUN_OUTSIDE_CONFLICT, path: `/${field}`, message })
	if (Object.hasOwn(data, OUTSIDE_FIELD)) {
		const { outside } = data
		if (outside === 'increasing') issues.push({ code: NOT_SUPPORTED_YET, path: `/${OUTSIDE_FIELD}`, message: 'outside: "increasing" (the current time) is not supported yet: nothing checks it, so it is refused. Leave outside out for now (17 §9.1).' })
		else if (outside !== 'fixed' && outside !== 'free') issues.push({ code: 'semantic.invalid_value', path: `/${OUTSIDE_FIELD}`, message: 'outside is "fixed" (decided outside, never changes) or "free" (decided outside, can change at any time); leave it out when the system\'s own operations change the value (17 §4).' })
		else if (computed) conflict(OUTSIDE_FIELD, 'This noun is computed by definedBy, so nothing outside decides its value: remove outside, or remove definedBy (17 §4, §5.4).')
	}
	if (!Object.hasOwn(data, INITIAL_FIELD)) return issues
	if (computed) conflict(INITIAL_FIELD, 'This noun is computed by definedBy, so it has no first value of its own: remove initial and write initial on the stored nouns it is computed from (17 §5.4).')
	else if (data.outside === 'fixed') conflict(INITIAL_FIELD, 'outside: "fixed" says that the value is decided outside and can be any value of the type, so it has no initial: remove initial, or remove outside (17 §4, §5.4).')
	else {
		if (data.type === undefined) issues.push({ code: NOUN_INITIAL_INVALID, path: `/${INITIAL_FIELD}`, message: 'initial is a value of the noun\'s type, and this noun has no type: write type, or leave initial out (17 §9.1).' })
		// 型別本身不合法時另外報，這裡沒有可以對照的型別。
		else if (validateNounType(data.type).length === 0) for (const problem of initialProblems(data.initial, data.type as StoredNounType)) issues.push({ code: NOUN_INITIAL_INVALID, path: problem.path, message: `${problem.message} (17 §1.2, §9.1).` })
	}
	return issues
}

/** 沿用別的名詞的型別、集合和 ref 要讀的東西（`ExpressionWorld` 的 `universe`、`lists`）。 */
export type InitialTypes = Readonly<{ universe: SetUniverse; lists: ListLookup }>

export type InitialProblem = Readonly<{ path: string; message: string }>

/** 沒有值的寫法（選填的名詞寫 `null`；裡面的欄位省略）。 */
const NO_VALUE_FIX = 'leave it out when it has no value'

/**
 * 一開始的值不合型別的地方，位置是存放的位置（欄位寫 ID）。範圍、長度和筆數也要合。
 *
 * 沒有給 `types` 時 `type` 是存放的型別，只看這個名詞自己寫的部分：沿用別的名詞的（`{ noun }`、集合的 `of` 指到的 enum 名詞、ref）略過，由 `noun-state-check.ts` 用換成實際型別的 `type` 和
 * `types` 再看一次。
 */
export function initialProblems(value: unknown, type: StoredNounType, types?: InitialTypes): readonly InitialProblem[] {
	const problems: InitialProblem[] = []
	const add = (path: string, message: string) => problems.push({ path, message })
	const borrowed = (item: StoredFieldType | StoredNounType) => types === undefined && (Object.hasOwn(item, 'noun') || item.type === 'ref')
	const check = (entry: unknown, declared: StoredFieldType | StoredNounType, path: string, what: string): void => {
		if (borrowed(declared)) return
		const actual = fieldValueType(declared, types?.lists)
		// 查不到 ref 指到的清單：ref 本身另外報。
		if (!actual) return
		if (actual.type === 'list') {
			if (!Array.isArray(entry)) {
				add(path, `${what} is a list: write a list of items keyed by field ([] is an empty list)`)
				return
			}
			if (actual.maxItems !== undefined && entry.length > actual.maxItems) add(path, `${what} has ${entry.length} items, more than its maxItems ${actual.maxItems}`)
			for (const [index, item] of entry.entries()) {
				if (isRecord(item)) fields(item, actual.fields, jsonPointer(path, index), `item ${index} of ${what}`)
				else add(jsonPointer(path, index), `An item of ${what} is an object keyed by field`)
			}
			return
		}
		if (actual.type === 'record') {
			if (isRecord(entry)) fields(entry, actual.fields, path, what)
			else add(path, `${what} is a record: write an object keyed by field`)
			return
		}
		const problem = scalarProblem(entry, actual, types)
		if (problem) add(path, `${what}: ${problem}`)
	}
	const fields = (item: Readonly<Record<string, unknown>>, declared: readonly StoredField[], path: string, what: string): void => {
		for (const name of Object.keys(item)) if (!declared.some(field => field.id === name)) add(jsonPointer(path, name), `${name} is not a field of ${what}`)
		for (const field of declared) {
			const given = Object.hasOwn(item, field.id)
			const at = jsonPointer(path, field.id)
			const shown = `the field ${field.key} of ${what}`
			const condition = onlyIfOf(field.type, declared)
			if (condition) {
				const holds = condition.values.some(entry => entry.id === item[condition.field.id])
				if (holds && !given) add(path, `${what} has no value for the field ${field.key}, which is given when ${onlyIfText(condition)}`)
				else if (!holds && given) add(at, `${shown} is given only when ${onlyIfText(condition)}: leave it out`)
			}
			// 沿用來的欄位可不可以不給照它自己寫的（D498），不用讀那個名詞。`onlyIf` 看的是沿用的 enum 時，沒有給 `types` 就不知道條件成不成立。
			else if (!given && field.type.optional !== true && field.type.onlyIf === undefined) add(path, `${what} has no value for the field ${field.key}`)
			if (!given) continue
			if (item[field.id] === null) add(at, `${shown} is null: ${NO_VALUE_FIX}`)
			else check(item[field.id], field.type, at, shown)
		}
	}
	const root = `/${INITIAL_FIELD}`
	if (value === null) {
		if (!borrowed(type) && (type.type === 'list' || type.optional !== true)) add(root, `initial: null means that there is no value at first, but this ${type.type} always has one: write a value${type.type === 'list' ? ' ([] is an empty list)' : ', or make the type optional if the requirement says that it may be missing'}, or leave initial out when the first value is not known`)
		return problems
	}
	check(value, type, root, INITIAL_FIELD)
	// 清單裡的識別值不重複（D467）。值要先合型別才比得出來。
	if (problems.length === 0) problems.push(...listIntegrityProblems([{ id: INITIAL_FIELD, key: INITIAL_FIELD, type, value: initialSchemaValue(value, type, types), at: initialPath }]).filter(problem => problem.kind === 'duplicate').map(({ path, message }) => ({ path, message: message.replace(/ \(11 §2, [^)]*\)\.$/u, '') })))
	return problems
}

/** `list-integrity.ts` 走進值的步驟換成存放的位置。 */
export function initialPath(steps: readonly (number | StoredField)[]): string {
	return steps.reduce<string>((path, step) => jsonPointer(path, typeof step === 'number' ? step : step.id), `/${INITIAL_FIELD}`)
}

/** 存放的值換成 `list-integrity.ts` 讀的寫法：欄位用 `key`，enum 用傳輸值。 */
export function initialSchemaValue(value: unknown, type: StoredNounType, types?: InitialTypes): unknown {
	const transport = (entry: unknown, scalar: StoredScalarType | undefined) => scalar?.type === 'enum' ? scalar.values.find(item => item.id === entry)?.value ?? entry : entry
	return mapTypedValue(value, type, types?.lists, {
		field: (name, fields) => fields.find(field => field.id === name),
		name: field => field.key,
		scalar: (entry, scalar) => {
			if (scalar.type !== 'set' || !Array.isArray(entry)) return transport(entry, scalar)
			const element = setElementType(scalar, types?.universe ?? (() => undefined), types?.lists)
			return entry.map(item => transport(item, element))
		},
	})
}

function scalarProblem(value: unknown, type: StoredScalarType, types: InitialTypes | undefined): string | undefined {
	if (value === null) return `null is not a value of the type ${type.type}`
	if (type.type === 'set' && types === undefined && (typeof type.of === 'string' || type.of.type === 'ref')) return Array.isArray(value) ? undefined : 'the type is set: write a list of values'
	if (!isRichType(type)) return valueProblem(value, type, true)
	return richValueProblem(value, type, types?.universe ?? (() => undefined), types?.lists)?.message
}

/** 寫入時的正規化（D369）：數值換成正規形式，文字和 enum 照寫的存。`types` 和 {@link initialProblems} 相同；沿用的部分沒有給 `types` 時照原樣。 */
export function normalizeInitial(value: unknown, type: StoredNounType, types?: InitialTypes): JsonValue {
	const numeric = (item: StoredScalarType | undefined) => item?.type === 'integer' || item?.type === 'decimal' || item?.type === 'money'
	const canonical = (entry: unknown) => isDecimalString(entry) ? canonicalExpressionDecimal(entry) : entry
	return mapTypedValue(value, type, types?.lists, {
		field: (name, fields) => fields.find(field => field.id === name),
		name: field => field.id,
		scalar: (entry, scalar) => {
			if (scalar.type === 'set' && Array.isArray(entry)) return numeric(setElementType(scalar, types?.universe ?? (() => undefined), types?.lists)) ? entry.map(canonical) : entry
			return numeric(scalar) ? canonical(entry) : entry
		},
	}) as JsonValue
}
