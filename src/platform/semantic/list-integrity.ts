import { canonicalExpressionDecimal } from 'bedrock/expression'

import { isRecord } from '../../domain/validation'
import { identityField, type StoredField, type StoredListType } from './noun-type'

/**
 * list 的參照完整性（D467 (2)、D487 (1)）：範例資料和例子列的值照由名詞產生的 JSON Schema 寫（欄位用 `key`，enum 用傳輸值）時，
 * - 有識別欄位的 list 裡識別值不重複；
 * - ref 欄位的值是對方 list 裡某一筆的識別值，只檢查對方也在 `lists` 裡的 ref（例子列沒有給對方的值、或範例資料指向別的 list 時不檢查，D487 (1)）。
 *
 * 值的型別由呼叫端先檢查（`bedrock/expression` 的輸入檢查）；這裡只比較值：integer 依數學上的值（`1` 和 `1.0` 相同），text、enum 照字串。問題照
 * `lists` 的順序、筆的順序、欄位的順序列。
 */

/**
 * 一個 list 的值：`id` 是名詞 ID，`key` 是訊息裡的名稱，`items` 照 JSON Schema 的寫法；`at` 給一筆（和欄位）的位置。`checkedAlone` 是範例資料：它自己的
 * 識別值重複和指向自己的 ref 已經由範例資料的檢查報（`fixture-noun.ts`），這裡只看它指向別的 list 的 ref。
 */
export type IntegrityList = Readonly<{ id: string; key: string; type: StoredListType; items: readonly unknown[]; at: (index: number, follow?: readonly StoredField[]) => string; checkedAlone?: boolean }>

export type IntegrityProblem = Readonly<{ kind: 'duplicate' | 'missing'; path: string; message: string }>

export function listIntegrityProblems(lists: readonly IntegrityList[]): readonly IntegrityProblem[] {
	const problems: IntegrityProblem[] = []
	const identities = new Map<string, ReadonlySet<string>>()
	for (const list of lists) {
		const identity = identityField(list.type)
		if (!identity || identities.has(list.id)) continue
		const seen = new Map<string, number>()
		for (const [index, item] of list.items.entries()) {
			const value = comparable(isRecord(item) ? item[identity.key] : undefined, identity)
			if (value === undefined) continue
			const first = seen.get(value)
			if (first === undefined) seen.set(value, index)
			else if (!list.checkedAlone) problems.push({ kind: 'duplicate', path: list.at(index, [identity]), message: `The identity ${identity.key} ${shown(isRecord(item) ? item[identity.key] : undefined)} of item ${index} is also the identity of item ${first} of ${list.key}; identities are unique in a list (11 §2, D467, D487).` })
		}
		identities.set(list.id, new Set(seen.keys()))
	}
	for (const list of lists) {
		for (const follow of refPaths(list.type.fields)) {
			const field = follow.at(-1)!
			const name = follow.map(step => step.key).join('.')
			const target = lists.find(candidate => candidate.id === (field.type as Readonly<{ list: string }>).list)
			const known = target ? identities.get(target.id) : undefined
			const identity = target ? identityField(target.type) : undefined
			if (!target || !known || !identity || (list.checkedAlone && target === list)) continue
			for (const [index, item] of list.items.entries()) {
				const raw = follow.reduce<unknown>((value, step) => isRecord(value) ? value[step.key] : undefined, item)
				const value = comparable(raw, identity)
				if (value !== undefined && !known.has(value)) problems.push({ kind: 'missing', path: list.at(index, follow), message: `The ref ${name} of item ${index} of ${list.key} is ${shown(raw)}, but no item of ${target.key} has that identity; a ref holds the identity of an item of its list (11 §2, D467, D487).` })
			}
		}
	}
	return problems
}

/** 一筆裡的每個 ref 欄位（`record` 裡面的也是，D498 (3)）：走到它的欄位。 */
function refPaths(fields: readonly StoredField[]): readonly (readonly StoredField[])[] {
	return fields.flatMap(field => field.type.type === 'ref' ? [[field]] : field.type.type === 'record' ? refPaths(field.type.fields).map(rest => [field, ...rest]) : [])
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
