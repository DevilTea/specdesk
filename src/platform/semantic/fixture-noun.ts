import { defineExpression, evaluateExpression } from 'bedrock/expression'

import { isUuidV7 } from '../../domain/uuid-v7'
import { jsonPointer, type Diagnostic, type JsonValue } from '../../domain/validation'
import type { DerivedIndex, IndexedResource, ValidationDiagnostic } from '../derived-index/index'
import { FIXTURE_NOUN_FIELD } from '../fixtures/fixture'
import { droppedTypeNote } from './expression-world'
import { indexWorld } from './index-contributors'
import { listIntegrityProblems, type IntegrityStep } from './list-integrity'
import { mapTypedValue, tooManyValues, toBedrockType, type ListLookup, type SetUniverse, type StoredNounType } from './noun-type'

/**
 * 範例資料的值符不符合它的名詞（W-03d；19 §4〔共識：D333〕〔推得：D110、D333、D358〕）：值照由名詞產生的 JSON Schema 寫（數值是十進位字串、
 * 依數學上的值判斷格點和範圍，list 和 `record` 的欄位用 `key`、enum 用傳輸值 `value`）。檢查用 `bedrock/expression` 對同一個型別的輸入檢查（和 JSON
 * Schema 描述同一種寫法，`docs/expression/wire-format.md` 的「值」）：名詞的型別以 `key` 命名換成 bedrock 的型別，值當成那個名詞的輸入。
 *
 * - duration、instant 寫 ISO 8601，text 寫字串，集合寫 enum 傳輸值的陣列（D465–D467）；集合的值域是 `of` 指到的 enum 名詞的值（`universe`）。
 * - 識別欄位和 ref（D467 (2)、D487 (1)）：ref 寫對方識別欄位的值。範例資料單獨存在時只檢查識別值重複和指向自己這個 list 的 ref
 *   （{@link listIntegrityProblems}，`fixture.value_mismatch`，訊息寫出是重複的識別值還是找不到的那一筆）；指向別的 list 的 ref 只檢查型別，
 *   等被例子列引用時才在那一列檢查（`examples-check.ts`）。
 * - 值不符合：`fixture.value_mismatch`，error，擋 merge。
 * - 名詞沒有型別（只有文字定義）：`fixture.noun_kind`，error：範例資料要以有型別的名詞當型別。
 * - 名詞不存在、不是名詞、已刪除：validate 的一般規則（`fixture.noun` 的結構性引用，D110）。
 * - 範例資料本身實際上已刪除時，error 降成 warning（21 §4〔共識：D257〕）。
 */
export function fixtureValueIssues(type: StoredNounType, value: unknown, universe: SetUniverse, lists: ListLookup = () => undefined, self?: Readonly<{ id: string; key: string }>): readonly Diagnostic[] {
	return fixtureValueCheck(type, universe, lists, self)(value)
}

/** {@link fixtureValueIssues}，同一個名詞檢查好幾個值時型別只換一次。 */
export function fixtureValueCheck(type: StoredNounType, universe: SetUniverse, lists: ListLookup = () => undefined, self?: Readonly<{ id: string; key: string }>): (value: unknown) => readonly Diagnostic[] {
	const name = 'value'
	// ref 換成對方識別欄位的型別、拿掉識別欄位：bedrock 只檢查型別，參照完整性在下面照 D487 (1) 的範圍檢查。
	const converted = toBedrockType(type, 'key', universe, { identity: lists })
	const { identity: _identity, ...checked } = converted as typeof converted & { identity?: string }
	void _identity
	const defined = defineExpression({ nouns: { [name]: { type: checked } } })
	if (!defined.valid) return () => [{ code: 'fixture.noun_kind', path: `/${FIXTURE_NOUN_FIELD}`, message: 'The noun\'s type cannot be checked (it is not valid); fix the noun first (19 §4).' }]
	return (value) => {
		const result = evaluateExpression(defined.data, { [name]: value }, { formulas: [], predicates: [] })
		if (result.success) {
			// 識別欄位是 enum 的 ref 集合換成 enum 值的集合檢查，`maxItems` 要另外看（補格式組 2d）；其他的上面已經看過。
			const many: Diagnostic[] = []
			mapTypedValue(value, type, lists, {
				field: (key, fields) => fields.find(field => field.key === key),
				name: field => field.key,
				scalar: (entry, scalar, path) => {
					const problem = scalar.type === 'set' ? tooManyValues(scalar, entry) : undefined
					if (problem !== undefined) many.push({ code: 'fixture.value_mismatch', path: path.reduce<string>((at, step) => jsonPointer(at, step), '/value'), message: `${problem} (11 §2, 19 §4).` })
					return entry
				},
			})
			if (many.length > 0) return many
			if (type.type !== 'list' || !Array.isArray(value)) return []
			const list = { id: self?.id ?? '', key: self?.key ?? 'this list', type, value, at: (steps: readonly IntegrityStep[]) => steps.reduce<string>((at, step) => jsonPointer(at, typeof step === 'number' ? step : step.key), '/value') }
			return listIntegrityProblems([list]).map(problem => ({ code: 'fixture.value_mismatch', path: problem.path, message: problem.message }))
		}
		return result.diagnostics.map(diagnostic => ({ code: 'fixture.value_mismatch', path: diagnostic.path.slice(1).reduce<string>((at, segment) => jsonPointer(at, segment), '/value'), message: `${diagnostic.code}: ${diagnostic.message}. The value follows the JSON Schema made from the noun: numbers as decimal strings, durations and instants in ISO 8601, sets as arrays of values, list and record fields by key, enum values by value (19 §4, D333, D358, D465, D466).` }))
	}
}

/** 衍生索引上的檢查（產品設定給範例資料的 contributor 用）。 */
export async function fixtureNounFindings(resource: IndexedResource, index: DerivedIndex): Promise<readonly ValidationDiagnostic[]> {
	const nounId = resource.data[FIXTURE_NOUN_FIELD]
	if (!isUuidV7(nounId)) return []
	const world = indexWorld(index)
	const noun = world.noun(nounId)
	if (!noun) return []
	const level = resource.deleted ? 'warning' as const : 'error' as const
	const at = { file: resource.file, node: resource.id, target: nounId }
	if (!noun.type) return [{ level, code: 'fixture.noun_kind', path: `/${FIXTURE_NOUN_FIELD}`, ...at, message: `The noun ${nounId} has no type; example data is typed by a noun with a type (19 §4, D333).${droppedTypeNote(world, nounId)}` }]
	return fixtureValueIssues(noun.type, resource.data.value as JsonValue, world.universe, world.lists, { id: nounId, key: world.keyOf(nounId) ?? nounId }).map(issue => ({ ...issue, level, ...at }))
}
