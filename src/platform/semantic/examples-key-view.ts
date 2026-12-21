import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject, type JsonValue } from '../../domain/validation'
import { EXAMPLES_INVALID, exampleColumnIdentity, exampleColumnKind, exampleColumnTarget, STEP_VALUE_INVALID, type StoredExpectSource, type StoredInputSource } from './examples'
import { exampleColumnInfo, keyToStoredValue, storedToKeyValue, worldOutputs, type ExampleColumnInfo, type ExampleLifecycleLookup } from './examples-columns'
import type { TakenIds } from './expression-key-view'
import type { ExpressionWorld } from './expression-world'
import { isKey, resolveMemberPath, written } from './lifecycle-refs'
import type { LifecycleModel } from './lifecycle-model'
import { nameMatch } from './names'

/**
 * Scenario 的 `examples` 和步驟值佔位的 MCP key 檢視（W-03f；11 §2「例子表」「值的佔位」、「MCP 的 key 檢視以名稱為 key、引用寫名稱，`id` 放在元素裡」
 * 〔推得：D323、D324〕、「讀取的 key 檢視只在名稱原樣寫回會解析回同一個 ID 時寫名稱」〔推得：D324、D341〕，D342、D354、D356、D358）。
 *
 * ```text
 * examples: {
 *   inputs:  [<名詞的名稱或 ID> | { noun } | { lifecycleId, member?: [<member 的 key 或 ID>…] } | { id?, source: <同左> }],
 *   expects: [<公式、Predicate 或由定義算出的名詞（D468）的名稱或 ID> | "<表>.<輸出>" | <輸出 ID> | { formula } | { predicate } | { output } | { noun } | { outcome: true } | { after: <名詞的名稱或 ID> } | { id?, source: <同左> }],
 *   rows:    [{ id?, title?, source, values: { <欄的顯示名稱或 ID>: <值> }, expect: { <欄的顯示名稱或 ID>: <值> } }]
 * }
 * 步驟的字串：{{value:<欄的顯示名稱或欄 ID>}}
 * ```
 *
 * - **欄的顯示名稱**（`examples-columns.ts`）：名詞、公式、Predicate 的 `key`，`<表>.<輸出>`，狀態欄是 member 的 `key` 路徑（根是 FSM 時是根機器的
 *   `key`），結果欄是 `outcome`，after 欄是 `after.<名詞 key>`（D490 (2)）。`values`、`expect` 的 key 和步驟的 `{{value:…}}` 寫顯示名稱（比對不分大小寫）或欄 ID。用名稱寫的欄和別的欄顯示名稱相同時寫入拒絕，兩個
 *   都用 ID 寫時可以（比照決策表的 D377：讀取的 key 檢視遇到撞名改寫 ID，原樣寫回照樣成功）。
 * - **值**：enum 寫傳輸值 `value`（分大小寫，D374）或 enum 值的 ID；list 寫以欄位 `key`（比對不分大小寫，D374）或欄位 ID 為 key 的 record；狀態欄寫
 *   狀態的 `key` 或 ID；結果欄寫受測的操作的結果的 `key` 或結果 ID（D490 (2)）；數值、boolean 和 `{ fixture: <範例資料 ID> }` 照存放的寫法。
 * - **名稱解析**和決策表相同：整批套用之後的名稱空間，只看沒有刪除的定義（D341）；找不到、同名的超過一個或種類不對時整批拒絕。
 * - **欄的 ID**：有 `id` 就是那個欄；沒有時沿用目前的例子表裡同一個來源的欄，找不到時工具配發。欄 ID 的唯一範圍是這個 Scenario。
 * - **列的身分**（D356）：列帶的 `id` 在這個 Scenario 裡找不到時，只要是格式正確的小寫 UUIDv7、Workspace 裡也沒有別的元素使用，就當成這一列的 ID；
 *   別處正在用、同一次寫入重複明寫、格式不對拒絕。沒帶 `id` 的列沿用同一個 Scenario 裡 `title` 相同的列的 ID；沒有 `title` 也沒有 `id` 的是新列。
 * - **讀取的 key 檢視**（{@link examplesKeyView}）：名稱、顯示名稱、傳輸值和 `key` 只在原樣寫回會解析回同一個 ID 時寫，否則寫 ID，所以讀到的內容原樣
 *   寫回，存檔逐字相同。
 */

/** 這一批要換的一個 Scenario 的 `examples`（key 檢視）和步驟裡的值佔位；`operation` 是它的受測的操作（結果欄的 key 依它解析，D490 (2)）。 */
/** `operation` 是受測的操作（D490 (1)）；`noWhenRefs` 是 `when` 沒有任何 ref 片段（結果欄、after 欄這時是 A 級，和存放內容的檢查相同）。 */
export type PendingExamples = Readonly<{ scenario: string; input: unknown; existing: unknown; path: string; operation?: string; noWhenRefs?: boolean }>

export type ExamplesConversion = Readonly<{
	scenario: string
	examples?: unknown
	issues: readonly Diagnostic[]
	/** 欄的顯示名稱或欄 ID → 欄 ID（步驟的 `{{value:…}}` 用）；解析不到時回報原因。 */
	column: (name: string) => Readonly<{ id?: string; problem?: string }>
}>

const UNRESOLVED = 'semantic.examples_ref_unresolved'
const AMBIGUOUS = 'semantic.examples_ref_ambiguous'

function asciiLower(value: string): string {
	return value.replace(/[A-Z]/gu, letter => letter.toLowerCase())
}

/** 把 `ExampleLifecycleLookup` 包成只回傳模型的查詢（key 檢視只需要模型）。 */
function modelOf(lifecycles: ExampleLifecycleLookup, id: string): LifecycleModel | undefined {
	return lifecycles(id)?.model
}

/**
 * 把這一批的 key 檢視換成存放的形式。`world` 是整批套用之後的 Workspace（公式、Predicate、決策表已經換好）；`lifecycles` 讀整批套用之後的 Lifecycle；
 * `newId` 配發元素 ID；`taken` 回答明寫的列 `id` 是不是別的資源或元素正在用。
 */
export function convertExamples(pending: readonly PendingExamples[], world: ExpressionWorld, lifecycles: ExampleLifecycleLookup, newId: () => string, taken: TakenIds = () => undefined): readonly ExamplesConversion[] {
	/** 每個 Scenario 換好之後的列 ID 和位置（整批換完再一起檢查，結果不取決於操作的順序）。 */
	const finalRows: { scenario: string; id: string; path: string; issues: Diagnostic[]; fresh: boolean }[] = []
	const conversions = pending.map((item): ExamplesConversion => {
		const issues: Diagnostic[] = []
		const unresolved = (path: string, message: string) => issues.push({ code: UNRESOLVED, path, message })
		const input = item.input
		const existing = isRecord(item.existing) ? item.existing : undefined
		const at = item.path
		const columnsSeen: { id: string; info?: ExampleColumnInfo; path: string; byName: boolean; field: 'inputs' | 'expects' }[] = []
		const noColumns = (name: string) => ({ problem: `${JSON.stringify(name)} is not a column of this Scenario's examples table (it has none).` })
		if (!isRecord(input)) return { scenario: item.scenario, issues, column: noColumns, ...(input === undefined ? {} : { examples: input }) }
		const out: Record<string, unknown> = {}
		for (const [field, value] of Object.entries(input)) if (!['inputs', 'expects', 'rows'].includes(field)) out[field] = value

		const resolveName = (name: string, kinds: readonly string[], path: string, what: string): Readonly<{ kind: string; id: string }> | undefined => {
			const entries = world.nameTable().get(nameMatch(name))
			const live = entries.filter(entry => !entry.deleted)
			if (live.length === 0) {
				const deleted = entries.filter(entry => entry.deleted)
				unresolved(path, `${what} ${JSON.stringify(name)} is not the name of a live definition in this change set after this batch.${deleted.length > 0 ? ` A deleted definition holds no name (D341): ${deleted.map(entry => `${entry.kind} ${entry.id}`).join(', ')}; restore it, or write its ID.` : ' Create it (in this batch or before), or check the spelling (names are camelCase, compared ignoring case).'}`)
				return undefined
			}
			if (live.length > 1) {
				issues.push({ code: AMBIGUOUS, path, message: `${what} ${JSON.stringify(name)} names more than one live definition (${live.map(entry => `${entry.kind} ${entry.id}`).join(', ')}); names are unique ignoring case and validate reports this as an error (D324, D341). Write the ID, or rename all but one first.` })
				return undefined
			}
			if (!kinds.includes(live[0]!.kind)) {
				unresolved(path, `${what} ${JSON.stringify(name)} names the ${live[0]!.kind} ${live[0]!.id}, not ${kinds.join(' or ')} (11 §2).`)
				return undefined
			}
			return { kind: live[0]!.kind, id: live[0]!.id }
		}
		/** `<表>.<輸出>` 換成輸出 ID。 */
		const resolveOutput = (name: string, path: string): string | undefined => {
			const dot = name.indexOf('.')
			const table = resolveName(name.slice(0, dot), ['decisionTable'], path, 'The decision table')
			if (!table) return undefined
			const key = name.slice(dot + 1)
			const outputs = [...worldOutputs(world).values()].filter(output => output.table.id === table.id && asciiLower(output.key) === asciiLower(key))
			if (outputs.length !== 1) {
				unresolved(path, `${JSON.stringify(key)} is not an output of the decision table ${name.slice(0, dot)}; write <table>.<output key> or the output's ID (11 §2, §8).`)
				return undefined
			}
			return outputs[0]!.id
		}
		const inputSource = (raw: unknown, path: string): unknown => {
			if (typeof raw === 'string') {
				if (isUuidV7(raw)) return { noun: raw }
				const found = resolveName(raw, ['noun'], path, 'The input column')
				return found ? { noun: found.id } : raw
			}
			if (!isRecord(raw)) return raw
			if (Object.hasOwn(raw, 'lifecycleId')) {
				const member = Array.isArray(raw.member) ? raw.member : undefined
				if (!member) return raw
				if (!member.some(entry => isKey(written(entry)))) return { ...raw, member: member.map(written) }
				const model = typeof raw.lifecycleId === 'string' && isUuidV7(raw.lifecycleId) ? modelOf(lifecycles, raw.lifecycleId) : undefined
				if (!model) {
					unresolved(jsonPointer(path, 'member'), `The member path cannot be resolved: the Lifecycle ${String(raw.lifecycleId)} does not exist in this change set after this batch, or its content cannot be read. Write member IDs instead (D354, D323).`)
					return raw
				}
				const resolved = resolveMemberPath(model, member)
				if (resolved.problem) {
					unresolved(jsonPointer(jsonPointer(path, 'member'), resolved.problem.index), `${String(written(member[resolved.problem.index]))} does not resolve: ${resolved.problem.message} Write the member's element ID instead, or fix the key (D354, D323).`)
					return raw
				}
				return { ...raw, member: resolved.ids }
			}
			if (Object.keys(raw).length === 1 && typeof raw.noun === 'string' && !isUuidV7(raw.noun)) {
				const found = resolveName(raw.noun, ['noun'], jsonPointer(path, 'noun'), 'The noun')
				return found ? { noun: found.id } : raw
			}
			return raw
		}
		const expectSource = (raw: unknown, path: string): unknown => {
			if (typeof raw === 'string') {
				if (isUuidV7(raw)) {
					const definition = world.definition(raw)
					if (definition) return { [definition.kind]: raw }
					if (worldOutputs(world).has(raw)) return { output: raw }
					// 由定義算出的名詞（D468）：名詞有沒有 `definedBy` 由 validate 看。
					if (world.noun(raw)) return { noun: raw }
					unresolved(path, `${raw} is not a formula, predicate, decision table output or noun in this change set after this batch; to keep a reference to a missing one, write { formula: "${raw}" } (or predicate, output, noun) (11 §2).`)
					return raw
				}
				const text: string = raw
				if (text.includes('.')) {
					const output = resolveOutput(text, path)
					return output ? { output } : raw
				}
				const found = resolveName(text, ['formula', 'predicate', 'noun'], path, 'The expected column')
				return found ? { [found.kind]: found.id } : raw
			}
			if (!isRecord(raw) || Object.keys(raw).length !== 1) return raw
			// after 欄（D464）：名詞的名稱或 ID。結果欄 `{ outcome: true }` 照原樣。
			if (typeof raw.after === 'string' && !isUuidV7(raw.after)) {
				const found = resolveName(raw.after, ['noun'], jsonPointer(path, 'after'), 'The noun')
				return found ? { after: found.id } : raw
			}
			const kind = ['formula', 'predicate', 'output', 'noun'].find(candidate => Object.hasOwn(raw, candidate))
			const name = kind === undefined ? undefined : raw[kind]
			if (kind === undefined || typeof name !== 'string' || isUuidV7(name)) return raw
			const text: string = name
			if (kind === 'output') {
				const output = text.includes('.') ? resolveOutput(text, jsonPointer(path, 'output')) : undefined
				if (!text.includes('.')) unresolved(jsonPointer(path, 'output'), `${JSON.stringify(name)} is not <table>.<output key> or an output ID (11 §2).`)
				return output ? { output } : raw
			}
			const found = resolveName(text, [kind], jsonPointer(path, kind), `The ${kind}`)
			return found ? { [kind]: found.id } : raw
		}
		/** 呼叫端用名稱寫的來源（名詞、公式、Predicate、輸出的名稱，或 member 的 `key`）。 */
		const byName = (raw: unknown): boolean => {
			if (typeof raw === 'string') return !isUuidV7(raw)
			if (!isRecord(raw)) return false
			if (Object.hasOwn(raw, 'lifecycleId')) return Array.isArray(raw.member) && raw.member.some(entry => isKey(written(entry)))
			// 結果欄 `{ outcome: true }` 沒有 ID 寫法（比照決策表的操作欄，§7.3）：撞名時只拒絕用名稱寫的另一欄，那一欄改寫 ID、`values`、`expect` 寫欄 ID（D377、D490 (2)）。
			if (raw.outcome === true) return false
			return ['noun', 'formula', 'predicate', 'output', 'after'].some(kind => typeof raw[kind] === 'string' && !isUuidV7(raw[kind]))
		}
		const existingColumns = [...(Array.isArray(existing?.inputs) ? existing.inputs : []), ...(Array.isArray(existing?.expects) ? existing.expects : [])].filter(isRecord)
		const usedColumnIds = new Set<string>()
		const columns = (field: 'inputs' | 'expects') => {
			const list = input[field]
			if (!Array.isArray(list)) {
				if (Object.hasOwn(input, field)) out[field] = list
				return
			}
			out[field] = list.map((raw, index) => {
				const path = jsonPointer(jsonPointer(at, field), index)
				const wrapped = isRecord(raw) && Object.hasOwn(raw, 'source')
				const rawSource = wrapped ? (raw as Record<string, unknown>).source : raw
				const sourceAt = wrapped ? jsonPointer(path, 'source') : path
				const source = field === 'inputs' ? inputSource(rawSource, sourceAt) : expectSource(rawSource, sourceAt)
				const valid = isRecord(source) && (['noun', 'formula', 'predicate', 'output', 'lifecycleId', 'after'].some(kind => typeof (source as Record<string, unknown>)[kind] === 'string') || (source as Record<string, unknown>).outcome === true)
				const identity = valid ? exampleColumnIdentity(source as StoredInputSource) : undefined
				const reused = identity === undefined ? undefined : existingColumns.find(column => isRecord(column.source) && exampleColumnIdentity(column.source as StoredInputSource) === identity && !usedColumnIds.has(String(column.id)))?.id
				const id = wrapped && (raw as Record<string, unknown>).id !== undefined ? (raw as Record<string, unknown>).id : typeof reused === 'string' ? reused : newId()
				usedColumnIds.add(String(id))
				const extra = wrapped ? Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter(([key]) => key !== 'id' && key !== 'source')) : {}
				columnsSeen.push({ id: String(id), path, byName: byName(rawSource), field, ...(valid ? { info: exampleColumnInfo(source as StoredInputSource | StoredExpectSource, world, lifecycles, item.operation) } : {}) })
				return { ...extra, id, source }
			})
		}
		columns('inputs')
		columns('expects')
		// 結果欄、after 欄要有受測的操作（11 §2、D464、D490）：`when` 沒有任何 ref 片段時是 A 級，在這裡就拒絕（列的格子照樣找得到結果欄，不另外報）。
		if (item.noWhenRefs) {
			for (const column of columnsSeen) {
				if (column.info?.kind === 'outcome' || column.info?.kind === 'after')
					issues.push({ code: EXAMPLES_INVALID, path: column.path, message: `The ${column.info.kind === 'outcome' ? 'outcome' : 'after'} column needs the operation under test: write the operation in a when step as {{ref:<operation key>}} (11 §2, D464, D490).` })
			}
		}
		// 顯示名稱不能重複：`values`、`expect` 和 `{{value:…}}` 用它找欄（比照決策表的 D377：只拒絕用名稱寫、和別的欄撞名的欄）。
		const byDisplay = new Map<string, number[]>()
		for (const [index, column] of columnsSeen.entries()) {
			// 結果欄的顯示名稱固定（D490 (2)），受測的操作解析不到時也用它找欄。
			if (!column.info?.resolved && column.info?.kind !== 'outcome') continue
			const match = asciiLower(column.info.display)
			byDisplay.set(match, [...(byDisplay.get(match) ?? []), index])
		}
		for (const [index, column] of columnsSeen.entries()) {
			const same = column.info?.resolved ? byDisplay.get(asciiLower(column.info.display))! : []
			if (same.length < 2 || !column.byName) continue
			const other = same.find(entry => entry !== index)!
			issues.push({ code: EXAMPLES_INVALID, path: column.path, message: `This column's display name ${column.info!.display} is also the display name of the column at ${columnsSeen[other]!.path}; rows and {{value:…}} find a column by its display name, so two columns cannot have the same one; write the columns by ID if both are meant (11 §2, D377).` })
		}
		const columnFor = (key: string, field?: 'inputs' | 'expects'): Readonly<{ column?: typeof columnsSeen[number]; problem?: string }> => {
			const byId = columnsSeen.find(column => column.id === key)
			if (byId) return byId.field === field || field === undefined ? { column: byId } : { problem: `${key} is an ${byId.field === 'inputs' ? 'input' : 'expected'} column; it belongs in ${byId.field === 'inputs' ? 'values' : 'expect'} (11 §2).` }
			const same = byDisplay.get(asciiLower(key)) ?? []
			if (same.length > 1) return { problem: `${JSON.stringify(key)} is the display name of ${same.length} columns of this table (${same.map(index => columnsSeen[index]!.id).join(', ')}), so it cannot tell which one; write the column's ID (D377).` }
			const found = same.length === 1 ? columnsSeen[same[0]!] : undefined
			if (!found) return { problem: `${JSON.stringify(key)} is not a column of this Scenario's examples table: write the column's display name (its source's name, <table>.<output>, a Lifecycle member's key path, outcome or after.<noun>) or its ID (11 §2, D490).` }
			if (field !== undefined && found.field !== field) return { problem: `${JSON.stringify(key)} is an ${found.field === 'inputs' ? 'input' : 'expected'} column; it belongs in ${found.field === 'inputs' ? 'values' : 'expect'} (11 §2).` }
			return { column: found }
		}
		const cells = (raw: unknown, path: string, field: 'inputs' | 'expects'): unknown => {
			if (!isRecord(raw)) return raw
			const cellsOut: Record<string, unknown> = {}
			for (const [key, value] of Object.entries(raw)) {
				const cellAt = jsonPointer(path, key)
				const found = columnFor(key, field)
				if (!found.column) {
					unresolved(cellAt, found.problem!)
					cellsOut[key] = value
					continue
				}
				if (Object.hasOwn(cellsOut, found.column.id)) {
					issues.push({ code: EXAMPLES_INVALID, path: cellAt, message: `The column ${found.column.info?.display ?? found.column.id} is written twice in this row (11 §2).` })
					continue
				}
				const converted = keyToStoredValue(value, found.column.info)
				for (const problem of converted.problems) unresolved(problem.at.reduce<string>((pointer, segment) => jsonPointer(pointer, segment), cellAt), problem.message)
				cellsOut[found.column.id] = converted.value
			}
			return cellsOut
		}

		// ---- 列 ----
		const existingRows = Array.isArray(existing?.rows) ? existing.rows.filter(isRecord) : []
		const ownRowIds = new Set(existingRows.map(row => String(row.id)))
		const keptByTitle = new Set<string>()
		// 明寫的 ID 優先（D356 第 1 點）：先收集，依 title 沿用時不能用已經明寫在別列的 ID，兩種列的順序結果相同。
		const explicit = new Map<string, number>()
		if (Array.isArray(input.rows)) for (const [index, raw] of input.rows.entries()) if (isRecord(raw) && typeof raw.id === 'string' && isUuidV7(raw.id) && !explicit.has(raw.id)) explicit.set(raw.id, index)
		if (Array.isArray(input.rows)) {
			out.rows = input.rows.map((raw, index) => {
				const path = jsonPointer(jsonPointer(at, 'rows'), index)
				if (!isRecord(raw)) return raw
				let id: unknown
				if (raw.id !== undefined) {
					id = raw.id
					if (typeof raw.id === 'string' && isUuidV7(raw.id) && !ownRowIds.has(raw.id)) {
						const occupant = taken(raw.id)
						if (occupant !== undefined) issues.push({ code: EXAMPLES_INVALID, path: jsonPointer(path, 'id'), message: `${raw.id} is already the ID of ${occupant}; a row's ID is unique in the Workspace, so a written id must be this Scenario's row or an ID nothing else uses (D356).` })
					}
				}
				else {
					// 明寫佔用的 ID 不從候選裡拿掉，才會在兩種列的順序都報出撞名；依 title 已經沿用過的不再沿用。
					const previous = typeof raw.title === 'string' ? existingRows.find(row => row.title === raw.title && !keptByTitle.has(String(row.id))) : undefined
					const kept = typeof previous?.id === 'string' ? previous.id : undefined
					if (kept !== undefined && explicit.has(kept)) {
						// 依 title 沿用的 ID 又被另一列明寫：同一次寫入裡沿用的 ID 和明寫的 ID 撞在一起，拒絕（比照 11 §2「同一次寫入重複明寫」）。
						issues.push({ code: EXAMPLES_INVALID, path, message: `This row has no id, so it would keep the ID ${kept} of the row titled ${JSON.stringify(raw.title)} by its title, but the row at ${jsonPointer(jsonPointer(at, 'rows'), explicit.get(kept)!)} writes that ID explicitly; a rewrite keeps a row's ID by title only when no other row writes it (D356). Give this row its own id, or drop the explicit one.` })
						id = newId()
					}
					else {
						id = kept ?? newId()
						if (kept !== undefined) keptByTitle.add(kept)
					}
				}
				if (typeof id === 'string' && isUuidV7(id)) finalRows.push({ scenario: item.scenario, id, path: raw.id !== undefined ? jsonPointer(path, 'id') : path, issues, fresh: !ownRowIds.has(id) })
				const row: Record<string, unknown> = { ...raw, id }
				if (Object.hasOwn(raw, 'values')) row.values = cells(raw.values, jsonPointer(path, 'values'), 'inputs')
				if (Object.hasOwn(raw, 'expect')) row.expect = cells(raw.expect, jsonPointer(path, 'expect'), 'expects')
				const ordered: Record<string, unknown> = {}
				for (const key of ['id', 'title', 'source', 'values', 'expect']) if (Object.hasOwn(row, key)) ordered[key] = row[key]
				for (const [key, value] of Object.entries(row)) if (!Object.hasOwn(ordered, key)) ordered[key] = value
				return ordered
			})
		}
		else if (Object.hasOwn(input, 'rows')) out.rows = input.rows
		const ordered: Record<string, unknown> = {}
		for (const key of ['inputs', 'expects', 'rows']) if (Object.hasOwn(out, key)) ordered[key] = out[key]
		for (const [key, value] of Object.entries(out)) if (!Object.hasOwn(ordered, key)) ordered[key] = value
		const column = (name: string): Readonly<{ id?: string; problem?: string }> => {
			if (isUuidV7(name)) return { id: name }
			const found = columnFor(name)
			return found.column ? { id: found.column.id } : { problem: found.problem! }
		}
		return { scenario: item.scenario, examples: ordered, issues, column }
	})
	// 整批的最終列 ID 不能重複（D356：列 ID 的唯一範圍是整個 Workspace）：同一批裡兩個 Scenario 拿到同一個 ID（明寫或依 title 沿用）時，每一處都拒絕，不取決於
	// 操作的順序。同一批裡 A 拿掉、B 帶走的 ID 只出現一次，可以寫入（搬移）。不在這一批的 Scenario 的列由 `taken` 檢查。
	const byId = new Map<string, typeof finalRows>()
	for (const entry of finalRows) byId.set(entry.id, [...(byId.get(entry.id) ?? []), entry])
	for (const [id, entries] of byId) {
		const scenarios = new Set(entries.map(entry => entry.scenario))
		// 只在有一邊是新帶進來的 ID 時拒絕（11 §2：在持有它的地方找不到才對照）；兩邊都是原本就有的（照讀到的原樣寫回既有的重複）由 validate 報。
		if (scenarios.size < 2 || !entries.some(entry => entry.fresh)) continue
		for (const entry of entries) {
			const others = [...scenarios].filter(scenario => scenario !== entry.scenario)
			entry.issues.push({ code: EXAMPLES_INVALID, path: entry.path, message: `${id} is also the ID of a row of the Scenario ${others.join(', ')} after this batch; a row's ID is unique in the Workspace, so two Scenarios cannot both hold it (D356). Leave it in one of them.` })
		}
	}
	return conversions
}

/**
 * 步驟裡用名稱寫的值佔位（批次寫入先換成 `{ value: <名稱> }`）換成欄 ID：`column` 是這個 Scenario 例子表的解析（沒有例子表時一律解析不到）。回傳換好的
 * 步驟和解析不到的地方。
 */
export function resolveStepValues(steps: Readonly<Record<string, unknown>>, sections: readonly string[], column: (name: string) => Readonly<{ id?: string; problem?: string }>, path: string): Readonly<{ steps: Record<string, unknown>; issues: readonly Diagnostic[] }> {
	const issues: Diagnostic[] = []
	const out: Record<string, unknown> = {}
	for (const section of sections) {
		const list = steps[section]
		if (!Array.isArray(list)) continue
		out[section] = list.map((step, index) => {
			if (!isRecord(step) || !Array.isArray(step.text)) return step
			return {
				...step,
				text: step.text.map((fragment) => {
					if (!isRecord(fragment) || typeof fragment.value !== 'string' || isUuidV7(fragment.value)) return fragment
					const found = column(fragment.value)
					if (found.id === undefined) issues.push({ code: STEP_VALUE_INVALID, path: `${path}/${section}/${index}/text`, message: `{{value:${fragment.value}}} does not resolve: ${found.problem} (11 §2).` })
					return found.id === undefined ? fragment : { value: found.id }
				}),
			}
		})
	}
	return { steps: out, issues }
}

// ---- 讀取的 key 檢視 ----

/** 例子表每個欄的解析（依欄 ID），給讀取的 key 檢視、步驟的顯示和 Gherkin 匯出用。`operation` 是 Scenario 的受測的操作（D490）。 */
export function examplesColumnInfos(examples: unknown, world: ExpressionWorld, lifecycles: ExampleLifecycleLookup, operation?: string): ReadonlyMap<string, ExampleColumnInfo> {
	const infos = new Map<string, ExampleColumnInfo>()
	if (!isRecord(examples)) return infos
	for (const field of ['inputs', 'expects'] as const) {
		for (const column of Array.isArray(examples[field]) ? examples[field] : []) {
			if (isRecord(column) && typeof column.id === 'string' && isRecord(column.source) && !infos.has(column.id)) infos.set(column.id, exampleColumnInfo(column.source as StoredInputSource | StoredExpectSource, world, lifecycles, operation))
		}
	}
	return infos
}

/** 欄在 key 檢視裡的寫法（顯示名稱唯一、解析得到、而且不會被當成別的欄的 ID 時寫顯示名稱，否則寫欄 ID）。 */
export function examplesColumnNames(examples: unknown, infos: ReadonlyMap<string, ExampleColumnInfo>): ReadonlyMap<string, string> {
	const names = new Map<string, string>()
	const counts = new Map<string, number>()
	for (const info of infos.values()) if (info.resolved) counts.set(asciiLower(info.display), (counts.get(asciiLower(info.display)) ?? 0) + 1)
	for (const [id, info] of infos) names.set(id, info.resolved && counts.get(asciiLower(info.display)) === 1 && !infos.has(info.display) ? info.display : id)
	void examples
	return names
}

/** 例子表一個欄的稱呼（給 Workbench 排表，W-03i2）：`key` 是 key 檢視的 `values`、`expect` 裡寫這個欄用的 key，`display` 是欄頭的名稱。 */
export type ExampleColumnName = Readonly<{ id: string; key: string; display: string; kind: ExampleColumnInfo['kind']; target: string }>

/**
 * 存放的 `examples` 每個欄的稱呼（輸入欄在前、預期欄在後，各自照存放的順序）。和 {@link examplesKeyView} 用同一份判斷，所以這裡的 `key`
 * 一定對得上那份檢視的 `values` 和 `expect`。`target` 是欄指到的名詞、Lifecycle、公式、Predicate 或輸出的 ID。內容不合法時是空的。
 */
export function examplesColumnViews(examples: unknown, world: ExpressionWorld, lifecycles: ExampleLifecycleLookup, operation?: string): readonly ExampleColumnName[] {
	const infos = examplesColumnInfos(examples, world, lifecycles, operation)
	const names = examplesColumnNames(examples, infos)
	return [...infos].map(([id, info]) => ({ id, key: names.get(id) ?? id, display: info.display, kind: info.kind, target: info.target }))
}

/**
 * 存放的 `examples` 換成讀取的 key 檢視（見檔頭）：欄的來源、`values`、`expect` 的 key、值都只在寫回會解析回同一個 ID 時寫名稱，否則寫 ID。內容不合法時
 * 照存放的原樣。
 */
export function examplesKeyView(examples: unknown, world: ExpressionWorld, lifecycles: ExampleLifecycleLookup, operation?: string): JsonValue {
	if (!isRecord(examples) || !Array.isArray(examples.inputs) || !Array.isArray(examples.expects) || !Array.isArray(examples.rows)) return examples as JsonValue
	const infos = examplesColumnInfos(examples, world, lifecycles, operation)
	const names = examplesColumnNames(examples, infos)
	const sourceName = (id: string, kind: string): string | undefined => {
		const key = world.keyOf(id)
		if (key === undefined) return undefined
		const found = world.resolveName(key)
		return found.status === 'found' && found.id === id && found.kind === kind ? key : undefined
	}
	const columnView = (column: unknown) => {
		if (!isRecord(column) || !isRecord(column.source)) return column as JsonValue
		const source = column.source as StoredInputSource | StoredExpectSource
		const kind = exampleColumnKind(source)
		const target = exampleColumnTarget(source)
		const info = typeof column.id === 'string' ? infos.get(column.id) : undefined
		const unique = typeof column.id === 'string' && names.get(column.id) !== column.id
		let view: unknown = column.source
		if (kind === 'lifecycle') {
			const model = modelOf(lifecycles, target)
			const member = (column.source as Readonly<{ member?: readonly unknown[] }>).member
			if (member && model && unique) {
				const keys = member.map(id => typeof id === 'string' ? model.keyOf(id) ?? id : id)
				const back = resolveMemberPath(model, keys)
				view = { ...column.source, member: back.problem ? member : back.ids.map((id, index) => id === member[index] ? keys[index] : member[index]) }
			}
		}
		else if (kind === 'output') {
			if (unique && info?.output) {
				const tableName = sourceName(info.output.table.id, 'decisionTable')
				const sameKey = [...worldOutputs(world).values()].filter(output => output.table.id === info.output!.table.id && asciiLower(output.key) === asciiLower(info.output!.key))
				if (tableName !== undefined && sameKey.length === 1) view = `${tableName}.${info.output.key}`
			}
		}
		else if (kind === 'after') {
			// after 欄（D464）：顯示名稱唯一、名詞的名稱原樣寫回會解析回同一個名詞時才寫名稱，撞名時寫 ID（D377、D490 (2)）。
			const name = unique ? sourceName(target, 'noun') : undefined
			if (name !== undefined) view = { after: name }
		}
		else if (kind === 'outcome') view = column.source
		else if (unique) {
			const name = sourceName(target, kind)
			if (name !== undefined) view = name
		}
		return { id: column.id, source: view } as JsonObject
	}
	const cellsView = (cells: unknown) => isRecord(cells) ? Object.fromEntries(Object.entries(cells).map(([column, value]) => [names.get(column) ?? column, storedToKeyValue(value, infos.get(column))])) : cells
	const view: Record<string, unknown> = {}
	for (const [field, value] of Object.entries(examples)) {
		if (field === 'inputs' || field === 'expects') view[field] = (value as unknown[]).map(columnView)
		else if (field === 'rows') view.rows = (value as unknown[]).map(row => isRecord(row) ? { ...row, ...(Object.hasOwn(row, 'values') ? { values: cellsView(row.values) } : {}), ...(Object.hasOwn(row, 'expect') ? { expect: cellsView(row.expect) } : {}) } : row)
		else view[field] = value
	}
	return view as JsonObject
}
