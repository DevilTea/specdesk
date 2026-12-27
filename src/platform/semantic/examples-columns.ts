import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord } from '../../domain/validation'
import type { ValueType } from './decision-table'
import { exampleColumnKind, exampleColumnTarget, type ExampleColumnKind, type StoredExpectSource, type StoredInputSource } from './examples'
import { formulaValueType } from './expression-compile'
import { worldOutputs, type ExpressionWorld, type WorldOutput } from './expression-world'
import { lifecycleColumnDisplay } from './lifecycle-check'
import type { LifecycleModel } from './lifecycle-model'
import { fieldValueType, mapTypedValue, setElementType, type ListLookup, type SetUniverse, type StoredEnumValue, type StoredNounType, type StoredScalarType } from './noun-type'

/**
 * 例子表的欄怎麼對到其他資源（W-03f；11 §2「例子表」，`examples.ts`）：欄的顯示名稱、型別，以及值在存放的寫法（存 ID）和 key 檢視的寫法（傳輸值、
 * 欄位的 `key`、狀態的 `key`）之間的轉換。批次寫入的 key 檢視、讀取、validate、一致性檢查和 Gherkin 匯出共用。
 *
 * - **顯示名稱**（設計第三版 §10：實作細節）：名詞、公式、Predicate 是定義的 `key`；決策表的輸出是 `<表的 key>.<輸出的 key>`（設計第三版 §2.4 的
 *   `paymentDecision.allowed`）；狀態欄是 member 的 `key` 路徑，根是 FSM 時是根機器的 `key`（和決策表的 Lifecycle 欄相同）。
 * - **型別**：名詞的型別（純量或 list）、公式宣告的型別、Predicate 是 boolean、輸出的型別（直接寫的純量型別或 `{ noun }`），狀態欄是那台 FSM 的狀態。
 * - **`record`**（D498 (3)）：和 list 的一筆相同，存以欄位 ID 為 key 的物件，key 檢視寫欄位的 `key`；沒有值的欄位省略。
 * - **集合**（D466）：存 enum 值 ID 的陣列，key 檢視寫傳輸值的陣列；值域是 `of` 指到的 enum 名詞（`universe`）。
 * - **ref**（D467）：list 的 ref 欄位的值是對方識別欄位的值，照那個欄位的型別轉換（enum 識別存 enum 值 ID，key 檢視寫傳輸值；`lists`）。
 * - **結果欄和 after 欄**（D464、D490 (2)）：顯示名稱是 `outcome` 和 `after.<名詞 key>`。結果欄的型別是受測的操作的結果，當成一個 enum：存結果 ID，key 檢視寫結果的
 *   `key`（`operation` 是受測的操作，`operation-under-test.ts`；沒有時解析不到）。after 欄的型別是名詞的型別。
 */

/** 讀 Lifecycle 的模型（同步；呼叫端先載入）。`deleted` 是 Lifecycle 已軟刪除。 */
export type ExampleLifecycleLookup = (id: string) => Readonly<{ deleted: boolean; model?: LifecycleModel }> | undefined

/** 欄看得到的型別：純量（含狀態）、`record`，或 list 名詞。 */
export type ExampleValueType = ValueType | StoredNounType

export { worldOutputs, type WorldOutput }

/** 一個欄解析好的樣子。`resolved` 是來源解析得到（顯示名稱是名稱，不是 ID）；`type` 解析不到時沒有。 */
export type ExampleColumnInfo = Readonly<{
	kind: ExampleColumnKind
	target: string
	display: string
	resolved: boolean
	type?: ExampleValueType
	/** 狀態欄：Lifecycle 的模型、member 路徑和那台 FSM。 */
	model?: LifecycleModel
	member?: readonly string[]
	machine?: string
	/** 預期欄是決策表的輸出時：那個輸出。 */
	output?: WorldOutput
	/** 集合的值域（D466，`ExpressionWorld.universe`）。 */
	universe?: SetUniverse
	/** ref 指到的 list 名詞（D467，`ExpressionWorld.lists`）。 */
	lists?: ListLookup
}>

/** 結果欄的顯示名稱（D490 (2)）。 */
export const OUTCOME_COLUMN_DISPLAY = 'outcome'

/** after 欄的顯示名稱（D490 (2)）：`after.<名詞 key>`。 */
export function afterColumnDisplay(nounKey: string): string {
	return `after.${nounKey}`
}

/**
 * 欄的顯示名稱和型別（讀取和寫入用同一個函式，讀到的顯示名稱寫回時對到同一個欄）。`operation` 是 Scenario 的受測的操作（結果欄的值域，D464、D490）。
 */
export function exampleColumnInfo(source: StoredInputSource | StoredExpectSource, world: ExpressionWorld, lifecycles: ExampleLifecycleLookup, operation?: string): ExampleColumnInfo {
	const kind = exampleColumnKind(source)
	const target = exampleColumnTarget(source)
	const base = { kind, target, universe: world.universe, lists: world.lists }
	switch (kind) {
		case 'outcome': {
			// 受測的操作的結果當成一個 enum：值存結果 ID，key 檢視寫結果的 `key`。
			const found = operation === undefined ? undefined : world.operation(operation)
			if (!found) return { ...base, display: OUTCOME_COLUMN_DISPLAY, resolved: false }
			return { ...base, target: found.id, display: OUTCOME_COLUMN_DISPLAY, resolved: true, type: { type: 'enum', values: found.outcomes.map(outcome => ({ id: outcome.id, value: outcome.key })) } }
		}
		case 'after': {
			const noun = world.noun(target)
			const key = world.keyOf(target)
			return { ...base, display: noun && key !== undefined ? afterColumnDisplay(key) : target, resolved: noun !== undefined && key !== undefined, ...(noun?.type ? { type: noun.type } : {}) }
		}
		case 'lifecycle': {
			const member = (source as Readonly<{ member?: readonly string[] }>).member
			const model = lifecycles(target)?.model
			const machine = model?.memberMachine(member)
			if (!model || !machine?.ok) return { ...base, display: target, resolved: false, ...(member ? { member } : {}) }
			return { ...base, display: lifecycleColumnDisplay(model, member), resolved: true, type: { type: 'states', states: model.statesOf(machine.machine) }, model, machine: machine.machine, ...(member ? { member } : {}) }
		}
		case 'noun': {
			const noun = world.noun(target)
			const key = world.keyOf(target)
			return { ...base, display: noun && key !== undefined ? key : target, resolved: noun !== undefined && key !== undefined, ...(noun?.type ? { type: noun.type } : {}) }
		}
		case 'output': {
			const output = worldOutputs(world).get(target)
			if (!output) return { ...base, display: target, resolved: false }
			return { ...base, display: `${output.table.key}.${output.key}`, resolved: true, output, ...(output.type ? { type: output.type } : {}) }
		}
		default: {
			const definition = world.definition(target)
			if (!definition || definition.kind !== kind) return { ...base, display: target, resolved: false }
			const type: StoredNounType | undefined = kind === 'predicate' ? { type: 'boolean' } : formulaValueType(world, definition.element.formula!)
			return { ...base, display: definition.element.key, resolved: true, ...(type ? { type } : {}) }
		}
	}
}

/**
 * 例子表的欄（或 list 名詞的欄位）是不是數值（寫入時的正規化用，`examples.ts` 的 `normalizeExamples`）：數值型別是 true，其他知道型別的是 false，
 * 不知道型別時是 undefined。
 */
export function exampleColumnNumeric(info: ExampleColumnInfo | undefined, field?: string): boolean | undefined {
	const type = info?.type
	if (!type) return undefined
	const found = field === undefined ? type : exampleField(type, field, info?.lists)
	// 集合看它的每一個值（補格式組 2d）。
	const scalar = found?.type === 'set' ? setElementType(found, info?.universe ?? (() => undefined), info?.lists) ?? found : found
	if (!scalar || scalar.type === 'list' || scalar.type === 'record') return undefined
	return scalar.type === 'integer' || scalar.type === 'decimal' || scalar.type === 'money'
}

// ---- 值的轉換 ----

/** enum 值 ID 換成傳輸值：只在原樣寫回會換回同一個 ID 時才換。 */
function enumToKey(value: string, values: readonly StoredEnumValue[]): string {
	const found = values.find(item => item.id === value)
	const back = found ? values.find(item => item.value === found.value) : undefined
	return found && back?.id === value && !isUuidV7(found.value) ? found.value : value
}

/** 集合的值是 enum 的值（`of` 是 enum 名詞，或 ref 的識別欄位是 enum）時的那些值；文字和整數照原樣，是 undefined。 */
function setEnumValues(type: Extract<StoredScalarType, { type: 'set' }>, info: Pick<ExampleColumnInfo, 'universe' | 'lists'> | undefined): readonly StoredEnumValue[] | undefined {
	const element = setElementType(type, info?.universe ?? (() => undefined), info?.lists)
	return element?.type === 'enum' ? element.values : undefined
}

function scalarToKey(value: unknown, type: StoredScalarType | ValueType | undefined, info?: ExampleColumnInfo): unknown {
	if (type?.type === 'set' && Array.isArray(value)) {
		const values = setEnumValues(type, info)
		return values ? value.map(item => typeof item === 'string' && isUuidV7(item) ? enumToKey(item, values) : item) : value
	}
	if (typeof value !== 'string' || !isUuidV7(value) || !type) return value
	if (type.type === 'enum') return enumToKey(value, type.values)
	if (type.type === 'states' && info?.model) {
		const key = info.model.keyOf(value)
		if (key === undefined || !type.states.includes(value) || isUuidV7(key)) return value
		const machine = info.machine === undefined ? undefined : info.model.doc.machines[info.machine]
		const states = machine?.kind === 'fsm' ? Object.entries(machine.states).filter(([, state]) => state.key === key) : []
		return states.length === 1 && states[0]![0] === value ? key : value
	}
	return value
}

/**
 * 存放的值換成 key 檢視的寫法（讀取用）：enum 值寫傳輸值、list 的欄位寫 `key`、狀態寫 `key`；只在原樣寫回會換回同一個 ID 時才換，否則寫 ID。
 * `{ fixture }`、boolean、數值照原樣。
 */
export function storedToKeyValue(value: unknown, info: ExampleColumnInfo | undefined): unknown {
	const type = info?.type
	if (!type) return value
	if (type.type !== 'list' && type.type !== 'record') return scalarToKey(value, type, info)
	if (isFixtureValue(value)) return value
	return mapTypedValue(value, type, info?.lists, {
		field: (name, fields) => fields.find(candidate => candidate.id === name),
		// 只有一個欄位 `fixture` 的一筆會和引用範例資料的 `{ fixture }` 分不出來，所以最外層的這個欄位寫 ID。
		name: (field, fields, taken, top) => fields.filter(candidate => candidate.key.toLowerCase() === field.key.toLowerCase()).length === 1 && !Object.hasOwn(taken, field.key) && !(top && field.key === 'fixture') ? field.key : field.id,
		scalar: (entry, scalar) => scalarToKey(entry, scalar, info),
	})
}

/** 引用範例資料的 `{ fixture: <ID 或代號> }`；一筆資料剛好也叫 `fixture` 的欄位用欄位 ID 寫。 */
export function isFixtureValue(value: unknown): value is Readonly<{ fixture: string }> {
	return isRecord(value) && Object.keys(value).length === 1 && typeof value.fixture === 'string'
}

/** 一個傳輸值或狀態 `key` 換成 ID；找不到時回報。ID、boolean、數值照原樣。 */
function scalarToStored(value: unknown, type: StoredScalarType | ValueType | undefined, info?: ExampleColumnInfo): Readonly<{ value: unknown; problem?: string }> {
	if (type?.type === 'set' && Array.isArray(value)) {
		const values = setEnumValues(type, info) ?? (typeof type.of === 'string' ? [] : undefined)
		if (!values) return { value }
		const unknown = value.filter(item => typeof item === 'string' && !isUuidV7(item) && !values.some(candidate => candidate.value === item))
		const converted = value.map(item => typeof item === 'string' && !isUuidV7(item) ? values.find(candidate => candidate.value === item)?.id ?? item : item)
		return unknown.length === 0 ? { value: converted } : { value: converted, problem: `${unknown.map(item => JSON.stringify(item)).join(', ')} ${unknown.length === 1 ? 'is not a value' : 'are not values'} of the enum the set is made of (${values.map(item => item.value).join(', ')}); write those values, or the enum values' IDs (D358, D466).` }
	}
	if (typeof value !== 'string' || isUuidV7(value) || !type) return { value }
	if (type.type === 'enum') {
		const found = type.values.find(item => item.value === value)
		return found ? { value: found.id } : { value, problem: `${JSON.stringify(value)} is not a value of the enum (${type.values.map(item => item.value).join(', ')}); write one of those values, or the enum value's ID (D358).` }
	}
	if (type.type === 'states' && info?.model) {
		const machine = info.machine === undefined ? undefined : info.model.doc.machines[info.machine]
		const found = machine?.kind === 'fsm' ? Object.entries(machine.states).filter(([, state]) => state.key === value) : []
		return found.length === 1 ? { value: found[0]![0] } : { value, problem: `${JSON.stringify(value)} is not the key of a state of the member ${info.display}; write the state's key or element ID (D354).` }
	}
	return { value }
}

/**
 * key 檢視的值換成存放的寫法（批次寫入用）：enum 寫傳輸值或 ID，list 的欄位以 `key`（比對不分大小寫，D374）或欄位 ID 為 key，狀態寫 `key` 或 ID。
 * `{ fixture }`、boolean、數值照原樣交給寫入時的檢查。解析不到的回報在 `problems`（相對於這個值的 JSON pointer 片段）。
 */
export function keyToStoredValue(value: unknown, info: ExampleColumnInfo | undefined): Readonly<{ value: unknown; problems: readonly Readonly<{ at: readonly (string | number)[]; message: string; repeated?: true }>[] }> {
	const type = info?.type
	if (!type) return { value, problems: [] }
	if ((type.type === 'list' || type.type === 'record') && !isFixtureValue(value)) {
		const problems: { at: (string | number)[]; message: string; repeated?: true }[] = []
		const converted = mapTypedValue(value, type, info?.lists, {
			field: (name, fields) => fields.find(candidate => candidate.id === name) ?? fields.find(candidate => candidate.key.toLowerCase() === name.toLowerCase()),
			name: field => field.id,
			scalar: (entry, scalar, path) => {
				const result = scalarToStored(entry, scalar, info)
				if (result.problem) problems.push({ at: [...path], message: result.problem })
				return result.value
			},
			unknown: (name, fields, path) => problems.push({ at: [...path], message: `${JSON.stringify(name)} is not a field of the noun ${info!.display} (${fields.map(candidate => candidate.key).join(', ')}); write a field key or field ID (D358).` }),
			repeated: (field, path) => problems.push({ at: [...path], message: `This value gives the field ${field.key} more than once; write it once (D358).`, repeated: true }),
		})
		return { value: converted, problems }
	}
	if (type.type === 'list' || type.type === 'record' || isRecord(value)) return { value, problems: [] }
	const converted = scalarToStored(value, type, info)
	return { value: converted.value, problems: converted.problem ? [{ at: [], message: converted.problem }] : [] }
}

/**
 * 存放的值換成由名詞產生的 JSON Schema 的寫法（求值用）：list 的欄位用 `key`、enum 用傳輸值，集合是傳輸值的陣列（D333、D358、D466）。型別對不上的
 * 部分照原樣。
 */
export function storedToSchemaValue(value: unknown, type: StoredNounType, universe: SetUniverse, lists?: ListLookup): unknown {
	const scalar = (entry: unknown, scalarType: StoredScalarType) => {
		if (scalarType.type === 'set' && Array.isArray(entry)) {
			const values = setEnumValues(scalarType, { universe, ...(lists ? { lists } : {}) })
			return values ? entry.map(item => values.find(candidate => candidate.id === item)?.value ?? item) : entry
		}
		if (scalarType.type !== 'enum' || typeof entry !== 'string') return entry
		return scalarType.values.find(item => item.id === entry)?.value ?? entry
	}
	return mapTypedValue(value, type, lists, { field: (name, fields) => fields.find(candidate => candidate.id === name), name: field => field.key, scalar })
}

/** list 或 `record` 裡面的一個欄位（欄位 ID，不管在第幾層）的值的型別。 */
export function exampleField(type: ExampleValueType, field: string, lists: ListLookup | undefined): StoredNounType | undefined {
	if (type.type !== 'list' && type.type !== 'record') return undefined
	for (const candidate of type.fields) {
		const inside = fieldValueType(candidate.type, lists)
		if (candidate.id === field) return inside
		const found = inside?.type === 'record' || inside?.type === 'list' ? exampleField(inside, field, lists) : undefined
		if (found) return found
	}
	return undefined
}
