import { canonicalExpressionDecimal } from 'bedrock/expression'

import { isRecord } from '../../domain/validation'
import { identityField, type StoredSetType, type StoredField, type StoredFieldType, type StoredListType, type StoredNounType } from './noun-type'

/**
 * list 的參照完整性（D467 (2)、D487 (1)）：範例資料和例子列的值照由名詞產生的 JSON Schema 寫（欄位用 `key`，enum 用傳輸值）時，
 * - 有識別欄位的 list（包括一筆裡面的清單，D508）裡識別值不重複；
 * - ref 欄位的值、裝識別值的集合（補格式組 2d）的每一個值是對方 list 裡某一筆的識別值，只檢查對方也在 `lists` 裡的 ref（例子列沒有給對方的值、或範例資料指向別的 list 時不檢查，D487 (1)）。
 *
 * 值的型別由呼叫端先檢查（`bedrock/expression` 的輸入檢查）；這裡只比較值：integer 依數學上的值（`1` 和 `1.0` 相同），text、enum 照字串。問題照
 * `lists` 的順序、筆的順序、欄位的順序列。
 */

/** 走進一個值的一步：第幾筆，或哪個欄位。 */
export type IntegrityStep = number | StoredField

/**
 * 一個 list 名詞（或裡面有清單的 `record` 名詞，D508）的值：`id` 是名詞 ID，`key` 是訊息裡的名稱，`value` 照 JSON Schema 的寫法；`at` 給走進去的位置。`checkedAlone` 是範例資料：它
 * 自己的識別值重複和指向自己的 ref 已經由範例資料的檢查報（`fixture-noun.ts`），這裡只看它指向別的 list 的 ref。
 */
export type IntegrityList = Readonly<{ id: string; key: string; type: StoredNounType; value: unknown; at: (steps: readonly IntegrityStep[]) => string; checkedAlone?: boolean }>

export type IntegrityProblem = Readonly<{ kind: 'duplicate' | 'missing'; path: string; message: string }>

export function listIntegrityProblems(lists: readonly IntegrityList[]): readonly IntegrityProblem[] {
	const problems: IntegrityProblem[] = []
	/** 一份清單的識別值；重複的報在 `steps`（這份清單的位置）裡。 */
	const identitiesOf = (list: IntegrityList, type: StoredListType, items: unknown, steps: readonly IntegrityStep[]): ReadonlySet<string> | undefined => {
		const identity = identityField(type)
		if (!identity || !Array.isArray(items)) return undefined
		const seen = new Map<string, number>()
		for (const [index, item] of items.entries()) {
			const value = comparable(isRecord(item) ? item[identity.key] : undefined, identity)
			if (value === undefined) continue
			const first = seen.get(value)
			if (first === undefined) seen.set(value, index)
			else if (!list.checkedAlone) problems.push({ kind: 'duplicate', path: list.at([...steps, index, identity]), message: `The identity ${identity.key} ${shown(isRecord(item) ? item[identity.key] : undefined)} of item ${index} is also the identity of item ${first} of ${placeName(list.key, steps)}; identities are unique in a list (11 §2, D467, D487).` })
		}
		return new Set(seen.keys())
	}
	const identities = new Map<string, ReadonlySet<string>>()
	for (const list of lists) {
		if (list.type.type !== 'list' || identities.has(list.id)) continue
		const found = identitiesOf(list, list.type, list.value, [])
		if (found) identities.set(list.id, found)
	}
	// 裡面的清單（D508）：識別值只在那一筆的那一份清單裡不重複，ref 指不到它。
	for (const list of lists) {
		for (const { field, follow } of fieldPaths(list.type, 'list')) {
			for (const place of placesOf(list.type, list.value, follow)) identitiesOf(list, field.type as StoredListType, place.value, place.steps)
		}
	}
	for (const list of lists) {
		for (const { type, follow } of refPaths(list.type)) {
			const target = lists.find(candidate => candidate.id === (type.type === 'set' ? type.of : type).list)
			const known = target ? identities.get(target.id) : undefined
			const identity = target?.type.type === 'list' ? identityField(target.type) : undefined
			if (!target || !known || !identity || (list.checkedAlone && target === list)) continue
			for (const { value: raw, steps } of placesOf(list.type, list.value, follow)) {
				if (type.type === 'set') {
					if (!Array.isArray(raw)) continue
					for (const [index, item] of raw.entries()) {
						const value = comparable(item, identity)
						if (value !== undefined && !known.has(value)) problems.push({ kind: 'missing', path: list.at([...steps, index]), message: `The set ${placeName(list.key, steps)} holds ${shown(item)}, but no item of ${target.key} has that identity; a set of refs holds identities of items of its list (11 §2, D466, D467, D487).` })
					}
					continue
				}
				const value = comparable(raw, identity)
				if (value === undefined || known.has(value)) continue
				// ref 一定在某份清單的一筆裡：最後一個筆數之前是那份清單，之後是欄位的名稱。
				const at = steps.findLastIndex(step => typeof step === 'number')
				problems.push({ kind: 'missing', path: list.at(steps), message: `The ref ${steps.slice(at + 1).map(step => (step as StoredField).key).join('.')} of item ${String(steps[at])} of ${placeName(list.key, steps.slice(0, at))} is ${shown(raw)}, but no item of ${target.key} has that identity; a ref holds the identity of an item of its list (11 §2, D467, D487).` })
			}
		}
	}
	return problems
}

/** 訊息裡的位置：`order.lines`、`orders[2].lines`。 */
function placeName(key: string, steps: readonly IntegrityStep[]): string {
	return steps.reduce<string>((name, step) => typeof step === 'number' ? `${name}[${step}]` : `${name}.${step.key}`, key)
}

/** 裝識別值的集合。 */
type RefSet = Readonly<{ type: 'set'; of: Readonly<{ type: 'ref'; list: string }> }>
const isRefSet = (type: StoredFieldType): type is Extract<StoredSetType, { type: 'set' }> & RefSet => type.type === 'set' && typeof type.of !== 'string' && type.of.type === 'ref'

/** 型別裡每個 ref 欄位和裝識別值的集合（名詞自己是這種集合時也算，這時沒有經過的欄位）。 */
function refPaths(type: StoredFieldType): readonly Readonly<{ type: RefSet | Extract<StoredFieldType, { type: 'ref' }>; follow: readonly StoredField[] }>[] {
	if (type.type === 'ref' || isRefSet(type)) return [{ type, follow: [] }]
	return type.type === 'list' || type.type === 'record' ? type.fields.flatMap(field => refPaths(field.type).map(inner => ({ ...inner, follow: [field, ...inner.follow] }))) : []
}

/** 型別裡有沒有裝識別值的集合（補格式組 2d）。 */
export function holdsRefSet(type: StoredFieldType): boolean {
	return refPaths(type).some(found => found.type.type === 'set')
}

/** 型別裡（`record` 和裡面的清單，D498 (3)、D508）每個清單欄位，和走到它經過的欄位（包括它自己）。 */
function fieldPaths(type: StoredFieldType, kind: 'list'): readonly Readonly<{ field: StoredField; follow: readonly StoredField[] }>[] {
	if (type.type !== 'list' && type.type !== 'record') return []
	return type.fields.flatMap(field => [
		...(field.type.type === kind ? [{ field, follow: [field] }] : []),
		...fieldPaths(field.type, kind).map(inner => ({ ...inner, follow: [field, ...inner.follow] })),
	])
}

/** 沿欄位走到的每一個值（清單的每一筆都走），和走進去的每一步。 */
function placesOf(type: StoredFieldType, value: unknown, follow: readonly StoredField[], steps: readonly IntegrityStep[] = []): readonly Readonly<{ value: unknown; steps: readonly IntegrityStep[] }>[] {
	if (follow.length === 0) return [{ value, steps }]
	const [field, ...rest] = follow as readonly [StoredField, ...StoredField[]]
	const into = (item: unknown, at: readonly IntegrityStep[]) => isRecord(item) ? placesOf(field.type, item[field.key], rest, [...at, field]) : []
	if (type.type === 'list') return Array.isArray(value) ? value.flatMap((item, index) => into(item, [...steps, index])) : []
	return into(value, steps)
}

/** 比較用的字串：integer 依數學上的值；不是字串（型別不對，呼叫端另外報）時是 undefined。 */
function comparable(value: unknown, identity: StoredField): string | undefined {
	if (typeof value !== 'string') return undefined
	if (identity.type.type !== 'integer') return value
	try {
		return canonicalExpressionDecimal(value)
	}
	catch {
		return value
	}
}

function shown(value: unknown): string {
	return JSON.stringify(value)
}
