import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, type JsonObject } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import { inlineEnumValues, ruleDefinitions, ruleProperties, type DefinitionKind, type RuleDefinition, type RuleProperty, type StoredFormula } from './expression-format'
import { definedNames, nameMatch, resolveIn, type NameEntry, type NameResolution, type NameTable } from './names'
import { brokenOnlyIf, identityField, isDecisionScalar, NOUN_IDENTITY_TYPE, NOUN_ONLY_IF, nounFieldReferences, nounTypeElements, readableType, refReferences, requiredType, resolveNounTypes, setReferences, typeFieldsDeep, validateNounType, type ListLookup, type SetUniverse, type StoredEnumValue, type StoredListType, type StoredNounType, type StoredScalarType, type ValueTypes } from './noun-type'
import type { SemanticSource } from './nodes'
import { lifecycleModelOf, type LifecycleModel } from './lifecycle-model'
import { operationOutcomes, type StoredOutcome } from './operation'
import { RULE_PARENT_FIELD } from './schema'

/**
 * 公式和 Predicate 看到的 Workspace（W-03d）：名詞、Rule（和它們的公式、Predicate）、Feature 的刪除狀態，以 ID 查。編譯器
 * （`expression-compile.ts`）、validate、試算、讀取和批次寫入的 key 檢視都從這裡解析引用，所以「實際上已刪除」只有一份：資源自己帶
 * 刪除標記，或 Rule 所屬的 Feature 已軟刪除（11 §2〔推得：D58、D321〕；名稱空間的寫入檢查和 validate 用同一個語意，`names.ts`）。
 *
 * 來源可以是衍生索引的資源（validate）、讀取來源（MCP 的讀取和試算），或批次寫入整批套用之後的版本。同一個 ID 有好幾份時（繞過服務的
 * 檔案，validate 報 `validation.duplicate_id`、`semantic.element_id_duplicate`），查詢取第一份（依來源給的順序）。
 */

export type WorldResource = Readonly<{ kind: string; id: string; deleted: boolean; data: JsonObject; file?: string }>

/** 一個名詞。`deleted` 是自己的刪除標記；`type` 是通過檢查的型別（沒有、或不合法時沒有），欄位沿用的名詞（`{ noun }`，D498 (3)）已經換成實際的型別。 */
export type WorldNoun = Readonly<{ id: string; data: JsonObject; deleted: boolean; type?: StoredNounType; file?: string }>

/** 一個公式或 Predicate：所在的 Rule、它在 Rule 裡的內容，以及實際上是否已刪除（Rule 實際上已刪除）。 */
export type WorldDefinition = Readonly<{ kind: DefinitionKind; id: string; rule: string; element: RuleDefinition; deleted: boolean; file?: string }>

/** 一個作者撰寫的性質（W-03g2，D361）：所在的 Rule、它在 Rule 裡的內容，以及實際上是否已刪除。性質不被引用，也沒有名稱空間裡的名稱。 */
export type WorldProperty = Readonly<{ id: string; rule: string; element: RuleProperty; deleted: boolean; file?: string }>

/** 一張決策表（W-03e）：所在的 Rule、存放的內容（格式正確與否都收，用的一方自己檢查），以及實際上是否已刪除。 */
export type WorldDecisionTable = Readonly<{ id: string; key: string; rule: string; table: JsonObject; deleted: boolean; file?: string }>

/**
 * `{ state, in }`（D463 (2)）讀的那個 member 的狀態：找到時是那台 FSM 宣告的全部狀態（元素 ID，和決策表的 Lifecycle 欄相同，D282），`deleted` 是 Lifecycle 已軟刪除；
 * Lifecycle 不存在（或內容讀不懂）、member 路徑解析不到 FSM。
 */
export type WorldStateDomain =
	| Readonly<{ status: 'found'; deleted: boolean; machine: string; states: readonly string[]; model: LifecycleModel }>
	| Readonly<{ status: 'lifecycle_missing' }>
	| Readonly<{ status: 'member_missing'; deleted: boolean; reason: string }>

/** 一個操作（D463）：存放的內容和自己的刪除標記。決策表的操作欄、結果的輸出和操作的結果的合成讀它（D489 (2)、D463 (3)）。 */
export type WorldOperation = Readonly<{ id: string; data: JsonObject; deleted: boolean; outcomes: readonly StoredOutcome[]; file?: string }>

/** 一個操作的結果和持有它的操作。 */
export type WorldOutcome = Readonly<{ outcome: StoredOutcome; operation: string }>

/** 一個 enum 值：持有它的名詞或公式（直接寫的 enum），以及它的傳輸值。 */
export type WorldEnumValue = Readonly<{ id: string; value: string; holder: Readonly<{ kind: 'noun' | 'formula' | 'decisionTable'; id: string }>; field?: string }>

export class ExpressionWorld {
	private readonly nounMap = new Map<string, WorldNoun>()
	/** 型別本身合法、因為 `set` 的 `of` 或 ref 的 `list` 指錯（或指到沒有合法型別的名詞）而當成沒有型別的名詞。 */
	private readonly droppedByReference = new Set<string>()
	private readonly ruleMap = new Map<string, WorldResource>()
	private readonly featureDeleted = new Map<string, boolean>()
	private readonly definitionMap = new Map<string, WorldDefinition>()
	private readonly propertyMap = new Map<string, WorldProperty>()
	private readonly enumMap = new Map<string, WorldEnumValue>()
	private readonly tableMap = new Map<string, WorldDecisionTable>()
	/** Lifecycle（D463 (2) 的 `{ state, in }` 讀它的狀態）：模型第一次用到時才建。 */
	private readonly lifecycleMap = new Map<string, { deleted: boolean; data: JsonObject; model?: LifecycleModel | null }>()
	private readonly operationMap = new Map<string, WorldOperation>()
	private readonly outcomeMap = new Map<string, WorldOutcome>()
	private table?: NameTable
	/** 給的資源，照原本的順序；同一個種類、ID 有好幾份時 {@link resource} 取第一份。 */
	readonly resources: readonly WorldResource[]
	private readonly resourceMap = new Map<string, WorldResource>()

	/**
	 * `names` 是名稱空間（選用）：只放了幾個資源的 Workspace 照整個來源的名稱表解析名稱（例如讀名詞的 `definedBy` 時只讀它指到的 Rule，`reads.ts`）；
	 * 沒給時用這些資源自己建一張。
	 */
	constructor(resources: Iterable<WorldResource>, names?: NameTable) {
		if (names) this.table = names
		const types = new Map<string, unknown>()
		const rules: WorldResource[] = []
		this.resources = [...resources]
		for (const resource of this.resources) {
			const key = `${resource.kind}\u0000${resource.id}`
			if (!this.resourceMap.has(key)) this.resourceMap.set(key, resource)
			if (resource.kind === 'noun' && !this.nounMap.has(resource.id)) {
				const type = resource.data.type
				// 識別欄位的型別不對（`noun.identity_type`，B 級）時，這個 list 照樣有型別，只是當成沒有識別欄位（`identityField`）；指向它的 ref 照 `refIssue` 報。
				// `onlyIf` 看的欄位不是 enum（`noun.only_if`，B 級）時也有型別，那個欄位當成可以不給（`resolveNounTypes`）。
				const valid = type !== undefined && validateNounType(type).every(issue => issue.code === NOUN_IDENTITY_TYPE || issue.code === NOUN_ONLY_IF)
				this.nounMap.set(resource.id, { id: resource.id, data: resource.data, deleted: resource.deleted, ...(resource.file ? { file: resource.file } : {}) })
				if (valid) types.set(resource.id, type)
				for (const element of valid ? nounTypeElements(type) : []) {
					if (element.kind === 'enumValue' && element.value !== undefined && !this.enumMap.has(element.id))
						this.enumMap.set(element.id, { id: element.id, value: element.value, holder: { kind: 'noun', id: resource.id }, ...(element.field ? { field: element.field } : {}) })
				}
			}
			else if (resource.kind === 'rule' && !this.ruleMap.has(resource.id)) {
				this.ruleMap.set(resource.id, resource)
				rules.push(resource)
			}
			else if (resource.kind === 'feature' && !this.featureDeleted.has(resource.id)) this.featureDeleted.set(resource.id, resource.deleted)
			else if (resource.kind === 'lifecycle' && !this.lifecycleMap.has(resource.id)) this.lifecycleMap.set(resource.id, { deleted: resource.deleted, data: resource.data })
			else if (resource.kind === 'operation' && !this.operationMap.has(resource.id)) {
				const outcomes = operationOutcomes(resource.data)
				this.operationMap.set(resource.id, { id: resource.id, data: resource.data, deleted: resource.deleted, outcomes, ...(resource.file ? { file: resource.file } : {}) })
				for (const outcome of outcomes) if (!this.outcomeMap.has(outcome.id)) this.outcomeMap.set(outcome.id, { outcome, operation: resource.id })
			}
		}
		// 欄位沿用的名詞（`{ noun }`）換成實際的型別；換不成的當成沒有合法的型別（validate 另外報，`nounFieldIssue`）。
		const resolved = resolveNounTypes(types)
		for (const id of types.keys()) {
			const type = resolved.get(id)
			if (type) this.nounMap.set(id, { ...this.nounMap.get(id)!, type })
			else this.droppedByReference.add(id)
		}
		// 集合的 `of` 要指到 enum 名詞（D466）、ref 的 `list` 要指到有識別欄位的 list 名詞（D467）：指錯的名詞的型別換不成 bedrock 的型別，當成沒有合法的
		// 型別（validate 另外報，`setOfIssue`、`refIssue`）。ref 指到的名詞自己沒有合法的型別時也一樣，所以一直拿掉到沒有變化為止。
		for (let changed = true; changed;) {
			changed = false
			for (const noun of [...this.nounMap.values()]) {
				if (!noun.type || (setReferences(noun.type).every(reference => this.setUniverse(reference.target) !== undefined) && refReferences(noun.type).every(reference => identityField(this.lists(reference.target)?.type) !== undefined))) continue
				const { type: _type, ...rest } = noun
				void _type
				this.nounMap.set(noun.id, rest)
				this.droppedByReference.add(noun.id)
				changed = true
			}
		}
		for (const rule of rules) {
			const deleted = this.ruleDeleted(rule.id)
			for (const element of ruleDefinitions(rule.data.expression)) {
				if (!this.definitionMap.has(element.id)) this.definitionMap.set(element.id, { kind: element.kind, id: element.id, rule: rule.id, element, deleted, ...(rule.file ? { file: rule.file } : {}) })
			}
			// 元素 ID 和公式、Predicate 相同的性質不收（同一個 ID 不能是兩個元素，寫入時拒絕；繞過服務的檔案由 validate 報重複）。
			for (const element of ruleProperties(rule.data.expression)) {
				if (!this.propertyMap.has(element.id) && !this.definitionMap.has(element.id)) this.propertyMap.set(element.id, { id: element.id, rule: rule.id, element, deleted, ...(rule.file ? { file: rule.file } : {}) })
			}
			for (const item of inlineEnumValues(rule.data.expression)) {
				if (!this.enumMap.has(item.id)) this.enumMap.set(item.id, { id: item.id, value: item.value, holder: { kind: 'formula', id: item.definition } })
			}
			const table = rule.data.decisionTable
			if (isRecord(table) && isUuidV7(table.id) && typeof table.key === 'string' && !this.tableMap.has(table.id)) {
				this.tableMap.set(table.id, { id: table.id, key: table.key, rule: rule.id, table: table as JsonObject, deleted, ...(rule.file ? { file: rule.file } : {}) })
				// 輸出直接寫的 enum 的值（D358）也是 enum 值，持有它的是決策表。
				for (const output of Array.isArray(table.outputs) ? table.outputs : []) {
					const values = isRecord(output) && isRecord(output.type) && output.type.type === 'enum' && Array.isArray(output.type.values) ? output.type.values : []
					for (const value of values) if (isRecord(value) && isUuidV7(value.id) && typeof value.value === 'string' && !this.enumMap.has(value.id)) this.enumMap.set(value.id, { id: value.id, value: value.value, holder: { kind: 'decisionTable', id: table.id } })
				}
			}
		}
	}

	/** Rule 實際上是否已刪除：自己帶刪除標記，或所屬的 Feature 已軟刪除（11 §2〔推得：D58、D321〕）。不在這個來源裡的 Rule 是 false。 */
	ruleDeleted(id: string): boolean {
		const rule = this.ruleMap.get(id)
		if (!rule) return false
		if (rule.deleted) return true
		const parent = rule.data[RULE_PARENT_FIELD]
		return typeof parent === 'string' && this.featureDeleted.get(parent) === true
	}

	/** 一個資源（照種類和 ID）；不在這個來源裡時是 undefined。 */
	resource(kind: string, id: string): WorldResource | undefined {
		return this.resourceMap.get(`${kind}\u0000${id}`)
	}

	noun(id: string): WorldNoun | undefined {
		return this.nounMap.get(id)
	}

	/** 這個 list 名詞的識別值算哪一份清單的（D551 (12)）：放寬而來的（`{ noun, loosen }`，放寬好幾層也是）是最原本的那一份，其他是它自己。 */
	identitiesOf(id: string): string {
		const seen = new Set([id])
		for (let at = id; ;) {
			const type = this.nounMap.get(at)?.data.type
			const from = isRecord(type) && typeof type.noun === 'string' ? type.noun : undefined
			if (from === undefined || seen.has(from)) return at
			seen.add(at = from)
		}
	}

	/** 一份 Lifecycle 和它的模型（內容不合法時沒有模型）；不在這個來源裡時是 undefined。 */
	lifecycle(id: string): Readonly<{ deleted: boolean; model?: LifecycleModel }> | undefined {
		const found = this.lifecycleMap.get(id)
		if (!found) return undefined
		if (found.model === undefined) found.model = lifecycleModelOf(found.data) ?? null
		return { deleted: found.deleted, ...(found.model ? { model: found.model } : {}) }
	}

	/** `{ state: { lifecycleId, member? } }` 讀的狀態的值域（{@link WorldStateDomain}，11 §7.2 的 member 路徑）。 */
	stateDomain(lifecycleId: string, member: readonly string[] | undefined): WorldStateDomain {
		const lifecycle = this.lifecycle(lifecycleId)
		if (!lifecycle?.model) return { status: 'lifecycle_missing' }
		const machine = lifecycle.model.memberMachine(member)
		if (!machine.ok) return { status: 'member_missing', deleted: lifecycle.deleted, reason: machine.reason }
		return { status: 'found', deleted: lifecycle.deleted, machine: machine.machine, states: lifecycle.model.statesOf(machine.machine), model: lifecycle.model }
	}

	/**
	 * 名詞沒有型別的原因是它指到的名詞（`set` 的 `of`、ref 的 `list`），不是型別本身：讀它的公式、例子表、範例資料報「沒有型別」時，加一句指回根因
	 * （`noun.set_of_*`、`noun.ref_*`）。
	 */
	typeDroppedByReference(id: string): boolean {
		return this.droppedByReference.has(id)
	}

	/** 一個欄位（名詞或公式直接寫的型別裡的，在第幾層都可以）的顯示名稱：`title`，沒有時是 `key`。 */
	fieldLabel(id: string): string | undefined {
		const field = this.fieldOf(id)
		return field?.title ?? field?.key
	}

	/** 一個欄位（{@link fieldLabel}）的 `key` 和 `title`。 */
	fieldOf(id: string): Readonly<{ key: string; title?: string }> | undefined {
		if (!this.fieldLabels) {
			this.fieldLabels = new Map()
			for (const type of [...this.nounMap.values()].map(noun => noun.type).concat([...this.definitionMap.values()].map(definition => definition.element.formula?.type as StoredNounType | undefined)))
				for (const field of readableType(type) ? typeFieldsDeep(type) : []) if (!this.fieldLabels.has(field.id)) this.fieldLabels.set(field.id, field)
		}
		return this.fieldLabels.get(id)
	}

	/** `record` 和裡面的清單的欄位，以及清單欄位和 `record` 欄位（名詞或公式直接寫的型別裡的，在第幾層都可以；D498 (3)、D508）的 `key`；其他欄位（list 名詞的純量欄位）是 undefined。 */
	recordFieldKey(id: string): string | undefined {
		if (!this.recordKeys) {
			this.recordKeys = new Map()
			const visit = (type: StoredNounType | undefined, inner = false): void => {
				if ((type?.type !== 'list' && type?.type !== 'record') || !readableType(type)) return
				for (const field of type.fields) {
					if ((inner || type.type === 'record' || field.type.type === 'list' || field.type.type === 'record') && !this.recordKeys!.has(field.id)) this.recordKeys!.set(field.id, field.key)
					visit(field.type as StoredNounType, inner || field.type.type === 'list')
				}
			}
			for (const noun of this.nounMap.values()) visit(noun.type)
			for (const definition of this.definitionMap.values()) visit(definition.element.formula?.type as StoredNounType | undefined)
		}
		return this.recordKeys.get(id)
	}

	private recordKeys: Map<string, string> | undefined

	private fieldLabels: Map<string, Readonly<{ key: string; title?: string }>> | undefined

	/** 不屬於名詞的型別（公式直接寫的 `record`）裡沿用的名詞換成實際的型別；換不成時是 undefined。 */
	resolveType(type: unknown): StoredNounType | undefined {
		if (typeof type !== 'object' || type === null) return undefined
		const cached = this.resolvedTypes.get(type)
		if (cached !== undefined) return cached ?? undefined
		const nouns = new Map<string, unknown>([['', type]])
		for (const reference of nounFieldReferences(type)) {
			const found = this.nounMap.get(reference.target)?.type
			if (found) nouns.set(reference.target, found)
		}
		const found = resolveNounTypes(nouns).get('')
		this.resolvedTypes.set(type, found ?? null)
		return found
	}

	private readonly resolvedTypes = new WeakMap<object, StoredNounType | null>()

	/** 集合的值域（D466）：enum 名詞的值；不存在、不是 enum 名詞時是 undefined。已刪除的名詞照舊查得到（validate 另外警告）。 */
	setUniverse(id: string): readonly StoredEnumValue[] | undefined {
		const type = this.nounMap.get(id)?.type
		return type?.type === 'enum' ? type.values : undefined
	}

	/** {@link setUniverse} 當成換型別時用的函式（`noun-type.ts` 的 `toBedrockType`）。 */
	readonly universe: SetUniverse = id => this.setUniverse(id)

	/** ref 指到的 list 名詞（D467）：有合法型別的 list 名詞和它的 `key`；不存在、不是 list 時是 undefined。已刪除的名詞照舊查得到（validate 另外警告）。 */
	readonly lists: ListLookup = (id) => {
		const noun = this.nounMap.get(id)
		if (noun?.type?.type !== 'list') return undefined
		const key = noun.data.key
		return { type: noun.type as StoredListType, ...(typeof key === 'string' ? { key } : {}) }
	}

	rule(id: string): WorldResource | undefined {
		return this.ruleMap.get(id)
	}

	/** 一個操作（不在這個來源裡時是 undefined）。 */
	operation(id: string): WorldOperation | undefined {
		return this.operationMap.get(id)
	}

	/** 全部的操作（包括已軟刪除的），依來源的順序。 */
	operations(): readonly WorldOperation[] {
		return [...this.operationMap.values()]
	}

	/** 一個結果和持有它的操作（結果的元素 ID 在整個 Workspace 不重複，20 §7）。 */
	outcome(id: string): WorldOutcome | undefined {
		return this.outcomeMap.get(id)
	}

	definition(id: string): WorldDefinition | undefined {
		return this.definitionMap.get(id)
	}

	enumValue(id: string): WorldEnumValue | undefined {
		return this.enumMap.get(id)
	}

	nouns(): readonly WorldNoun[] {
		return [...this.nounMap.values()]
	}

	rules(): readonly WorldResource[] {
		return [...this.ruleMap.values()]
	}

	definitions(): readonly WorldDefinition[] {
		return [...this.definitionMap.values()]
	}

	decisionTable(id: string): WorldDecisionTable | undefined {
		return this.tableMap.get(id)
	}

	decisionTables(): readonly WorldDecisionTable[] {
		return [...this.tableMap.values()]
	}

	/** 一條 Rule 的決策表（同一個 ID 有好幾份時是第一份）。 */
	decisionTableOf(ruleId: string): WorldDecisionTable | undefined {
		const table = this.ruleMap.get(ruleId)?.data.decisionTable
		const found = isRecord(table) && typeof table.id === 'string' ? this.tableMap.get(table.id) : undefined
		return found?.rule === ruleId ? found : undefined
	}

	/** 一條 Rule 的定義（依種類、ID）。 */
	definitionsOf(ruleId: string): readonly WorldDefinition[] {
		const rule = this.ruleMap.get(ruleId)
		return rule ? ruleDefinitions(rule.data.expression).map(element => this.definitionMap.get(element.id)!).filter(item => item.rule === ruleId) : []
	}

	property(id: string): WorldProperty | undefined {
		return this.propertyMap.get(id)
	}

	/** 一條 Rule 的性質（依 ID）。 */
	propertiesOf(ruleId: string): readonly WorldProperty[] {
		const rule = this.ruleMap.get(ruleId)
		return rule ? ruleProperties(rule.data.expression).map(element => this.propertyMap.get(element.id)).filter((item): item is WorldProperty => item?.rule === ruleId) : []
	}

	/** 一個定義或名詞的名稱（`key`）。 */
	keyOf(id: string): string | undefined {
		const noun = this.nounMap.get(id)
		if (noun) return typeof noun.data.key === 'string' ? noun.data.key : undefined
		const found = this.definitionMap.get(id)?.element.key ?? this.tableMap.get(id)?.key
		if (found !== undefined) return found
		// 決策表的輸出（D468，公式和 Predicate 讀得到）：`<表>.<輸出>`。
		const output = worldOutputs(this).get(id)
		return output ? `${output.table.key}.${output.key}` : undefined
	}

	/** 這個來源的名稱表（名稱空間的規則和 `names.ts` 相同：ASCII 小寫比對，實際上已刪除的定義不佔名稱，D341）。 */
	nameTable(): NameTable {
		if (this.table) return this.table
		const byMatch = new Map<string, NameEntry[]>()
		const add = (kind: string, id: string, data: JsonObject, deleted: boolean) => {
			for (const name of definedNames(kind, id, data)) {
				const list = byMatch.get(name.match) ?? []
				list.push({ id: name.id, kind: name.kind, key: name.key, resource: id, deleted })
				byMatch.set(name.match, list)
			}
		}
		for (const noun of this.nounMap.values()) add('noun', noun.id, noun.data, noun.deleted)
		for (const rule of this.ruleMap.values()) add('rule', rule.id, rule.data, this.ruleDeleted(rule.id))
		const ids = new Map<string, NameEntry>()
		for (const list of byMatch.values()) for (const entry of list) if (!ids.has(entry.id)) ids.set(entry.id, entry)
		this.table = Object.freeze({ get: (match: string) => byMatch.get(match) ?? [], byId: (id: string) => ids.get(id), unreadable: [] })
		return this.table
	}

	/** 用名稱找定義（只看沒有刪除的，D341）。 */
	resolveName(key: string): NameResolution {
		return resolveIn(this.nameTable(), key)
	}

	/** 比對用的名稱（ASCII 小寫）有沒有沒刪除的定義。 */
	hasLiveName(key: string): boolean {
		return this.nameTable().get(nameMatch(key)).some(entry => !entry.deleted)
	}
}

/** {@link worldFromSource} 用到的部分。 */
export type WorldSource = Pick<SemanticSource, 'world'> & Readonly<{ collection(kind: string): Pick<ReturnType<SemanticSource['collection']>, 'read' | 'ids'> }>

/**
 * 從讀取來源建一份 Workspace（MCP 的讀取和試算）：讀全部的名詞、Rule 和 Feature；讀不懂的檔案略過，記進 `skipped`（Workspace 裡的
 * 路徑），由 validate 報（D110）。
 */
export async function worldFromSource(source: WorldSource, skipped: string[] = []): Promise<ExpressionWorld> {
	return source.world ? source.world(() => buildWorld(source, [])) : buildWorld(source, skipped)
}

async function buildWorld(source: WorldSource, skipped: string[]): Promise<ExpressionWorld> {
	const resources: WorldResource[] = []
	const directories: Readonly<Record<string, string>> = { noun: 'semantic/nouns', rule: 'semantic/rules', feature: 'semantic/features', lifecycle: 'semantic/lifecycles', operation: 'semantic/operations' }
	// Lifecycle：`{ state, in }`（D463 (2)）讀它的狀態。操作：決策表的操作欄和結果的輸出（D489 (2)）。
	for (const kind of ['noun', 'rule', 'feature', 'lifecycle', 'operation']) {
		const collection = source.collection(kind)
		for (const id of await collection.ids()) {
			try {
				const stored = await collection.read(id)
				if (stored && isRecord(stored.data)) resources.push({ kind, id, deleted: stored.deleted, data: stored.data as JsonObject, file: `${directories[kind]}/${id}.json` })
			}
			catch (error) {
				if (!(error instanceof PersistenceError)) throw error
				skipped.push(`${directories[kind]}/${id}.json`)
			}
		}
	}
	// 和衍生索引同樣依檔案排（`DerivedIndex.resources`）：順序算進主張的鍵（`claim-slice.ts`），排得不同時同樣的內容會重算一次，讀節點也看不到 validate 已經算好的結果（D499）。
	return new ExpressionWorld(resources.sort((a, b) => a.file! < b.file! ? -1 : a.file! > b.file! ? 1 : 0))
}

/** `id` 是不是格式正確的內部 ID。 */
export function isElementId(value: unknown): value is string {
	return isUuidV7(value)
}

/** 公式宣告的型別（`{ noun }` 換成那個名詞的型別，直接寫的 `record` 的欄位沿用的名詞也換成實際的型別，`{ noun, optional: true }` 再加上可以不給，D498 (1)）；解析不到時是 undefined。 */
export function formulaValueType(world: ExpressionWorld, formula: StoredFormula): StoredNounType | undefined {
	const type = formula.type
	if (isRecord(type) && Object.hasOwn(type, 'noun')) {
		const noun = world.noun((type as Readonly<{ noun: string }>).noun)
		if (!(type as Readonly<{ optional?: true }>).optional) return noun?.type
		// 清單公式一定有值，不能另外加可以沒有值。
		return noun?.type && noun.type.type !== 'list' ? { ...noun.type, optional: true } : undefined
	}
	if (!readableType(type)) return undefined
	return nounFieldReferences(type).length === 0 && !brokenOnlyIf(type as StoredNounType) ? type as StoredNounType : world.resolveType(type)
}

/** 名詞和公式的型別（{@link ValueTypes}）。 */
export function worldTypes(world: ExpressionWorld): ValueTypes {
	return {
		noun: id => world.noun(id)?.type,
		formula: (id) => {
			const formula = world.definition(id)?.element.formula
			return formula && formulaValueType(world, formula)
		},
	}
}

/** 一個決策表的輸出：持有它的表、輸出本身（存放的內容）和看得到的型別。 */
export type WorldOutput = Readonly<{ id: string; key: string; table: WorldDecisionTable; type?: StoredScalarType }>

const outputMaps = new WeakMap<ExpressionWorld, ReadonlyMap<string, WorldOutput>>()

/** 這個 Workspace 裡全部的決策表輸出（依輸出 ID；同一個 ID 有好幾份時取第一份）。 */
export function worldOutputs(world: ExpressionWorld): ReadonlyMap<string, WorldOutput> {
	let found = outputMaps.get(world)
	if (found) return found
	const map = new Map<string, WorldOutput>()
	for (const table of world.decisionTables()) {
		for (const output of Array.isArray(table.table.outputs) ? table.table.outputs : []) {
			if (!isRecord(output) || !isUuidV7(output.id) || typeof output.key !== 'string' || map.has(output.id)) continue
			const type = outputType(output.type, world)
			map.set(output.id, { id: output.id, key: output.key, table, ...(type ? { type } : {}) })
		}
	}
	outputMaps.set(world, found = map)
	return found
}

/** 決策一定給一個值：`{ noun }` 沿用的型別不帶 `optional`（D498 (1)）。 */
function outputType(type: unknown, world: ExpressionWorld): StoredScalarType | undefined {
	if (!isRecord(type)) return undefined
	if (Object.hasOwn(type, 'noun')) {
		const noun = typeof type.noun === 'string' ? world.noun(type.noun) : undefined
		return noun?.type && noun.type.type !== 'list' && isDecisionScalar(noun.type) ? requiredType(noun.type) : undefined
	}
	return type.type === 'list' || !isDecisionScalar(type as unknown as StoredScalarType) ? undefined : type as unknown as StoredScalarType
}

/** 名詞因為指到的名詞而沒有型別時，「沒有型別」的訊息後面加的一句（{@link ExpressionWorld.typeDroppedByReference}）；其他情況是空字串。 */
export function droppedTypeNote(world: ExpressionWorld, id: string): string {
	if (!world.typeDroppedByReference(id)) return ''
	// 有欄位沿用名詞的型別（D498 (3)）時，問題也可能在那個名詞。
	const fields = nounFieldReferences(world.noun(id)?.data.type).length > 0
	return ` Its own type is valid, but a ${fields ? 'field noun, ref list' : 'ref list'} or set of in it names a noun with a problem (${fields ? 'noun.field_noun_*, ' : ''}noun.ref_* or noun.set_of_* on this noun or on the noun it names), so it has no type until that is fixed.`
}
