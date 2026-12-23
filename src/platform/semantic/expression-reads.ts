import { formatExpressionUnit } from 'bedrock/expression'

import { isUuidV7 } from '../../domain/uuid-v7'
import { jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import type { DerivedIndex } from '../derived-index/index'
import { matchDecisionTable } from 'bedrock/decision'

import { localDefinitionTypes, validateDecisionTable, type StoredDecisionTable, type StoredInput } from './decision-table'
import { compileForCheck, uncompiledReason, type ResolvedColumn } from './decision-table-check'
import { compiledName, idOf, literalFor, storedValue } from './decision-table-compile'
import { resolveOutputName } from './defined-by-key-view'
import { closureOf, definitionDependencies, definitionText, evaluateDefinitions, formulaValueType, stateDisplay, typeSummary, type DefinitionDependencies, type EvaluationValue } from './expression-compile'
import { ClaimRunError } from './claim-runner'
import { claimGate, type ClaimGate, type ClaimPlace } from './claim-plan'
import { claimChecks, type ClaimCheck } from './expression-sampling'
import { worldOutputs, type ExpressionWorld } from './expression-world'
import { exampleRowResults, type ExampleRowResult } from './examples-check'
import { indexExamplesContext, indexLifecycleResolver, indexWorld } from './index-contributors'
import { nameMatch } from './names'
import { compiledNamesToIds, declaredOnlyLists, nounJsonSchema, type StoredNounType } from './noun-type'
import { dataVersionsOf, expressionPatterns, typePatterns, type DataVersions, type PatternView } from './text-patterns'
import { SemanticReadError } from './reads'

/**
 * 公式、Predicate 和名詞的讀取（W-03d；24 §1、設計第三版 §5，D306、D328、D341、D367）：查名稱、試算、讀節點時附上的依賴和由結構產生的
 * 文字。都不寫入。單位一律寫正規的單位字串，不含幣別（幣別在 `currency`，11 §2〔推得：D359、D367〕）。
 */

/** 一個定義的型別資訊：摘要、幣別、單位字串（帶單位的數值才有）。 */
export type TypeInfo = Readonly<{ type?: string; currency?: string; unit?: string }>

function typeInfo(type: StoredNounType | undefined): TypeInfo {
	if (!type) return {}
	const summary = typeSummary(type)
	const numeric = type as Readonly<{ currency?: string; unit?: Readonly<Record<string, number>> }>
	return { ...(summary ? { type: summary } : {}), ...(numeric.currency ? { currency: numeric.currency } : {}), ...(numeric.unit ? { unit: formatExpressionUnit(numeric.unit) } : {}) }
}

/**
 * 讀 Rule 時附上的每個公式和 Predicate：依賴（D330 的依賴圖）、由結構產生的文字（D306）和型別，以及每個自動推出的主張檢查到哪裡（`checks`，
 * W-03g2；11 §6〔共識：D312、D347 第 4 點、D360〕：證明或抽樣通過，是證據層級的顯示，不是驗證依據）。定義編譯不起來時沒有 `checks`；超過主張數量的上限
 * （`claim-plan.ts`，和 validate 同一個）、不檢查的也沒有，另外標 `checksSkipped`；還沒算完時標 `checksPending`、檢查的 worker 沒有給結果時標 `checksUnavailable`（D499）：不是超過上限，也不是通過，再讀一次會重新算。`patterns` 是它的
 * `matches` 和直接寫的型別的樣式（D497），`dataVersions` 是用到的 Unicode 資料的版本（D500）。
 */
export type DefinitionView = Readonly<{ kind: 'formula' | 'predicate'; id: string; key: string; title?: string; text?: string; dependencies: DefinitionDependencies; patterns?: readonly PatternView[]; dataVersions?: DataVersions; checks?: readonly ClaimCheck[]; checksPending?: true; checksSkipped?: true; checksUnavailable?: true } & TypeInfo>

/** 讀 Rule 時附上的每個作者撰寫的性質（W-03g2，D361）：檢查到哪裡、自己的 `matches` 的樣式和用到的 Unicode 資料的版本，欄位同 {@link DefinitionView}。 */
export type PropertyView = Readonly<{ id: string; key: string; title?: string; patterns?: readonly PatternView[]; dataVersions?: DataVersions; checks?: readonly ClaimCheck[]; checksPending?: true; checksSkipped?: true; checksUnavailable?: true }>

type Checked = Readonly<{ checks?: readonly ClaimCheck[]; checksPending?: true; checksSkipped?: true; checksUnavailable?: true }>

/** 一個定義或性質的 `checks`：超過上限時標 `checksSkipped`，還沒算完時標 `checksPending`，算過沒有結果時標 `checksUnavailable`。 */
async function checksOf(world: ExpressionWorld, id: string, place: ClaimPlace, gate: ClaimGate): Promise<Checked> {
	const look = gate.look(world, { kind: 'definition', id }, place)
	if (look === 'skipped') return { checksSkipped: true }
	if (look === 'pending') return { checksPending: true }
	if (look === 'unavailable') return { checksUnavailable: true }
	if (look === 'outside') return {}
	try {
		const checks = await claimChecks(world, id)
		return checks && checks.length > 0 ? { checks } : {}
	}
	catch (error) {
		if (error instanceof ClaimRunError) return { checksUnavailable: true }
		throw error
	}
}

/** 一條 Rule 的公式和 Predicate，不含檢查的結果（{@link withClaimChecks}）。 */
export function ruleDefinitionContents(world: ExpressionWorld, ruleId: string): readonly DefinitionView[] {
	return world.definitionsOf(ruleId).map((definition) => {
		const text = definitionText(world, definition.id)
		const type = definition.element.formula ? formulaValueType(world, definition.element.formula) : undefined
		const patterns = [...typePatterns(definition.element.formula?.type), ...expressionPatterns(definition.element.formula?.expression ?? definition.element.predicate?.predicate)]
		const dataVersions = dataVersionsOf(world, { ids: [definition.id] })
		return {
			kind: definition.kind,
			id: definition.id,
			key: definition.element.key,
			...(definition.element.title ? { title: definition.element.title } : {}),
			...(text ? { text } : {}),
			...(definition.kind === 'predicate' ? { type: 'boolean' } : typeInfo(type)),
			dependencies: definitionDependencies(world, definition.id),
			...(patterns.length > 0 ? { patterns } : {}),
			...(dataVersions ? { dataVersions } : {}),
		}
	})
}

/** 一條 Rule 的性質，不含檢查的結果。 */
export function rulePropertyContents(world: ExpressionWorld, ruleId: string): readonly PropertyView[] {
	return world.propertiesOf(ruleId).map((property) => {
		const patterns = expressionPatterns(property.element)
		const dataVersions = dataVersionsOf(world, { ids: [property.id] })
		return {
			id: property.id,
			key: property.element.key,
			...(property.element.title ? { title: property.element.title } : {}),
			...(patterns.length > 0 ? { patterns } : {}),
			...(dataVersions ? { dataVersions } : {}),
		}
	})
}

/** 一個定義或性質在 Rule 檔案裡的位置，和它的診斷相同。 */
const elementPath = (view: DefinitionView | PropertyView) => `/expression/${'kind' in view ? view.kind === 'formula' ? 'formulas' : 'predicates' : 'properties'}/${view.id}`

/**
 * 補上每個主張檢查到哪裡。`gate` 是 `wait` 時會等證明算完，所以只用讀好的內容（`world`），不在鎖裡呼叫（D499）；是 `now` 時不等，沒有結果的標出來。依序算。
 */
export async function withClaimChecks<View extends DefinitionView | PropertyView>(world: ExpressionWorld, ruleId: string, views: readonly View[], gate: ClaimGate = claimGate('wait')): Promise<readonly View[]> {
	const checked: View[] = []
	for (const view of views) checked.push({ ...view, ...await checksOf(world, view.id, { node: ruleId, path: elementPath(view) }, gate) })
	return checked
}

/** {@link ruleDefinitionContents} 加上檢查的結果。 */
export function ruleDefinitionViews(world: ExpressionWorld, ruleId: string): Promise<readonly DefinitionView[]> {
	return withClaimChecks(world, ruleId, ruleDefinitionContents(world, ruleId))
}

/** {@link rulePropertyContents} 加上檢查的結果。 */
export function rulePropertyViews(world: ExpressionWorld, ruleId: string): Promise<readonly PropertyView[]> {
	return withClaimChecks(world, ruleId, rulePropertyContents(world, ruleId))
}

/** 讀名詞時附上的型別資訊、文字的樣式的說明（D497）、只有宣告的清單（D508 (1)，沒有時不寫）和由名詞產生的 JSON Schema（11 §2：欄位用 `key`、enum 用傳輸值，帶單位的數值有 `x-bedrock-unit`）。 */
export type NounView = TypeInfo & Readonly<{ patterns?: readonly PatternView[]; declaredOnly?: readonly string[]; jsonSchema?: JsonObject }>

export function nounView(world: ExpressionWorld, nounId: string): NounView | undefined {
	const noun = world.noun(nounId)
	if (!noun?.type) return undefined
	const schema = nounJsonSchema(noun.type, world.universe, world.lists)
	const patterns = typePatterns(noun.type)
	const declaredOnly = declaredOnlyLists(noun.type)
	return { ...typeInfo(noun.type), ...(patterns.length > 0 ? { patterns } : {}), ...(declaredOnly.length > 0 ? { declaredOnly } : {}), ...(schema ? { jsonSchema: schema as JsonObject } : {}) }
}

// ---- 查名稱 ----

export const DEFAULT_NAMES_LIMIT = 100
export const MAX_NAMES_LIMIT = 500
export const NAME_KINDS = Object.freeze(['noun', 'formula', 'predicate', 'decisionTable', 'operation'] as const)
export type NameKind = typeof NAME_KINDS[number]

export type NameListing = Readonly<{
	names: readonly (Readonly<{ name: string; kind: NameKind; id: string; holder: Readonly<{ kind: 'noun' | 'rule' | 'operation'; id: string }>; title?: string; referencedBy: number }> & TypeInfo)[]
	total: number
	truncated: boolean
}>

/**
 * 查名稱（設計第三版 §5「依前綴或種類列出名稱、種類、型別摘要、持有它的節點、被引用的次數，只列沒刪除的定義」，D341）：前綴的比對和
 * 名稱空間相同（ASCII 小寫）。被引用的次數是引用它（名詞包括它的欄位和 enum 值）的資源數，不算持有它的資源自己。依名稱、ID 排序。
 */
export function listNames(index: DerivedIndex, options: Readonly<{ prefix?: string; kinds?: readonly NameKind[]; limit?: number }> = {}): NameListing {
	const world = indexWorld(index)
	const prefix = options.prefix === undefined ? '' : nameMatch(options.prefix)
	const kinds = new Set<string>(options.kinds ?? NAME_KINDS)
	const referrers = (id: string, holder: string): number => {
		const targets = [id, ...(world.noun(id) ? index.elementsIn(id).map(element => element.id) : [])]
		return new Set(targets.flatMap(target => index.referencesTo(target)).filter(reference => reference.relation !== 'derivedFrom' && reference.source.id !== holder).map(reference => reference.source.id)).size
	}
	const found: NameListing['names'][number][] = []
	for (const noun of world.nouns()) {
		if (!kinds.has('noun') || noun.deleted || typeof noun.data.key !== 'string' || !nameMatch(noun.data.key).startsWith(prefix)) continue
		found.push({ name: noun.data.key, kind: 'noun', id: noun.id, holder: { kind: 'noun', id: noun.id }, ...(typeof noun.data.title === 'string' ? { title: noun.data.title } : {}), ...typeInfo(noun.type), referencedBy: referrers(noun.id, noun.id) })
	}
	for (const definition of world.definitions()) {
		if (!kinds.has(definition.kind) || definition.deleted || !nameMatch(definition.element.key).startsWith(prefix)) continue
		const type = definition.element.formula ? typeInfo(formulaValueType(world, definition.element.formula)) : { type: 'boolean' }
		found.push({ name: definition.element.key, kind: definition.kind, id: definition.id, holder: { kind: 'rule', id: definition.rule }, ...(definition.element.title ? { title: definition.element.title } : {}), ...type, referencedBy: referrers(definition.id, definition.rule) })
	}
	// 決策表（W-03e，D324 第 4 點）：型別寫欄和輸出的個數。
	for (const table of world.decisionTables()) {
		if (!kinds.has('decisionTable') || table.deleted || !nameMatch(table.key).startsWith(prefix)) continue
		const count = (field: string) => Array.isArray(table.table[field]) ? (table.table[field] as unknown[]).length : 0
		found.push({ name: table.key, kind: 'decisionTable', id: table.id, holder: { kind: 'rule', id: table.rule }, ...(typeof table.table.title === 'string' ? { title: table.table.title } : {}), type: `decision table (${count('inputs')} inputs, ${count('outputs')} outputs, ${count('rules')} rules)`, referencedBy: referrers(table.id, table.rule) })
	}
	// 操作（D463）：進名稱空間，持有它的是操作自己；型別寫結果的個數。
	for (const resource of index.resources) {
		if (resource.kind !== 'operation' || !kinds.has('operation') || resource.deleted || typeof resource.data.key !== 'string' || !nameMatch(resource.data.key).startsWith(prefix)) continue
		const outcomes = Array.isArray(resource.data.outcomes) ? resource.data.outcomes.length : 0
		found.push({ name: resource.data.key, kind: 'operation', id: resource.id, holder: { kind: 'operation', id: resource.id }, ...(typeof resource.data.title === 'string' ? { title: resource.data.title } : {}), type: `operation (${outcomes} outcomes)`, referencedBy: referrers(resource.id, resource.id) })
	}
	found.sort((a, b) => nameMatch(a.name) < nameMatch(b.name) ? -1 : nameMatch(a.name) > nameMatch(b.name) ? 1 : a.id < b.id ? -1 : 1)
	const limit = Math.min(Math.max(options.limit ?? DEFAULT_NAMES_LIMIT, 1), MAX_NAMES_LIMIT)
	return { names: found.slice(0, limit), total: found.length, truncated: found.length > limit }
}

// ---- 試算 ----

export type EvaluationInput = Readonly<{
	/** 要算的公式、Predicate 和決策表：名稱（不分大小寫）或 ID。只算 Scenario 的例子列時可以省略。 */
	definitions?: readonly string[]
	/** 名詞的值：名詞的名稱或 ID → 值（照由名詞產生的 JSON Schema 寫）。 */
	inputs?: Readonly<Record<string, unknown>>
	/** 也算這個 Scenario 的例子表的每一列（W-03f，D364）：Scenario 的 ID。 */
	scenario?: string
	/**
	 * 決策表的 Lifecycle 欄的狀態：欄的顯示名稱（member 的 `key` 路徑）或欄的 ID → 狀態的 `key` 或 ID（W-03e）。公式和 Predicate 讀的 Lifecycle 狀態（`{ state, in }`，D463）
	 * 也從這裡給，key 寫同一種顯示名稱，或 Lifecycle ID（member 時接著 `/` 和 member 的 ID 路徑，用來分開同名的兩份 Lifecycle）。
	 */
	states?: Readonly<Record<string, string>>
	/** 決策表的操作欄（`{ operation: true }`，D489 (2)）的值：操作的 `key`（不分大小寫）或 ID，是那條 Rule 的 condition、permission 錨點錨定的操作之一。 */
	operation?: string
	comparisons?: boolean
}>

/** 試算一張決策表的結果（W-03e）：狀態、命中和決定結果的規則（`key`）、輸出（以輸出的 `key` 為 key，enum 寫傳輸值），或求不出的原因。 */
export type DecisionEvaluation =
	| Readonly<{ status: 'decided' | 'gap' | 'contradiction'; matched: readonly string[]; deciding: readonly string[]; outputs?: Readonly<Record<string, string | boolean>> }>
	| Readonly<{ status: 'failed'; code: string; message: string }>

export type EvaluationView = Readonly<{
	/**
	 * 給了 `scenario` 時：每一列的求值結果（和 validate 的一致性檢查同一份判斷，`examples-check.ts`）。Scenario 沒有例子表、已刪除，或例子表有 validate 的
	 * error 時沒有 `rows`，`unavailable` 和 `reason` 說明原因。`dataVersions` 是這些列的結果用到的（D500）。
	 */
	scenario?: Readonly<{ id: string; rows?: readonly ExampleRowResult[]; dataVersions?: DataVersions; unavailable?: 'noExamples' | 'deleted' | 'invalid'; reason?: string }>
	results: readonly ((Readonly<{ name: string; kind: 'formula' | 'predicate'; id: string; rule: string }> & EvaluationValue) | (Readonly<{ name: string; kind: 'decisionTable'; id: string; rule: string }> & DecisionEvaluation))[]
	comparisons?: readonly unknown[]
	/** 結果用到的 Unicode 資料的版本（D500）：這些定義用到 `foldCase` 的 `unicode` 時才有。 */
	dataVersions?: DataVersions
	diagnostics: readonly Diagnostic[]
	claim: string
}>

/** 試算的回應裡固定的提醒（D328 第 3 點：預期值要從需求寫，不照抄算出來的值）。 */
export const EVALUATION_CLAIM = 'Values computed from the current formulas and predicates of this change set, for checking them. Expected values in examples come from the requirements: do not copy these results into an example (D328).'

/**
 * 試算（D328 第 3 點，設計第三版 §5）：在變更集的衍生索引上，對給定的名詞值算公式和 Predicate，不寫入。名稱解析只看沒有刪除的定義
 * （D341）；找不到、同名的超過一個或種類不對時拒絕（`semantic.invalid_query`）。定義有錯、或輸入不合法時 `results` 是空的，原因在
 * `diagnostics`。
 */
export async function evaluateInIndex(index: DerivedIndex, input: EvaluationInput): Promise<EvaluationView> {
	// 例子列（W-03f，D364：例子列加進試算）：照 validate 的一致性檢查算每一列，結果和讀 Scenario 時附上的相同。
	if ((input.definitions?.length ?? 0) === 0 && input.scenario === undefined) throw new SemanticReadError('semantic.invalid_query', 'Give definitions to compute, a scenario whose examples table to compute, or both.')
	let scenario: EvaluationView['scenario']
	if (input.scenario !== undefined) {
		const resource = isUuidV7(input.scenario) ? index.resources.find(item => item.kind === 'scenario' && item.id === input.scenario) : undefined
		if (!resource) throw new SemanticReadError('semantic.invalid_query', `${input.scenario} is not a Scenario in this change set; give the Scenario's ID.`)
		const rows = await exampleRowResults(resource.data, resource.deleted, indexExamplesContext(index))
		scenario = { id: resource.id, ...rows }
	}
	const view = await evaluateDefinitionsInIndex(index, { ...input, definitions: input.definitions ?? [], inputs: input.inputs ?? {} })
	return scenario ? { scenario, ...view } : view
}

async function evaluateDefinitionsInIndex(index: DerivedIndex, input: EvaluationInput & Readonly<{ definitions: readonly string[]; inputs: Readonly<Record<string, unknown>> }>): Promise<EvaluationView> {
	const world = indexWorld(index)
	const resolve = (name: string, kinds: readonly string[], what: string): string => {
		if (isUuidV7(name)) {
			const kind = world.noun(name) ? 'noun' : world.definition(name)?.kind ?? (world.decisionTable(name) ? 'decisionTable' : undefined)
			if (kind === undefined || !kinds.includes(kind)) throw new SemanticReadError('semantic.invalid_query', `${name} is not ${what} in this change set.`)
			return name
		}
		const found = world.resolveName(name)
		if (found.status === 'found' && kinds.includes(found.kind)) return found.id
		if (found.status === 'ambiguous') throw new SemanticReadError('semantic.invalid_query', `${name} names more than one live definition (${found.matches.map(item => `${item.kind} ${item.id}`).join(', ')}); give the ID (D324, D341).`)
		if (found.status === 'found') throw new SemanticReadError('semantic.invalid_query', `${name} names the ${found.kind} ${found.id}, not ${what}.`)
		throw new SemanticReadError('semantic.invalid_query', `${name} is not the name of ${what} in this change set (only definitions that are not deleted have a name, D341).`)
	}
	const requested = [...new Set(input.definitions.map(name => resolve(name, ['formula', 'predicate', 'decisionTable'], 'a formula, predicate or decision table')))]
	const ids = requested.filter(id => world.definition(id) !== undefined)
	const tableIds = requested.filter(id => world.decisionTable(id) !== undefined)
	const inputs: Record<string, unknown> = {}
	for (const [name, value] of Object.entries(input.inputs)) {
		// 公式和 Predicate 讀的決策表輸出（D468）：寫 `<表>.<輸出>` 或輸出的 ID，給輸出的值（照輸出的型別寫）。
		const output = !world.noun(name) && (name.includes('.') || worldOutputs(world).has(name)) ? resolveOutputName(world, name) : undefined
		if (output && 'id' in output && worldOutputs(world).has(output.id)) inputs[output.id] = value
		else if (output && 'problem' in output && name.includes('.')) throw new SemanticReadError('semantic.invalid_query', output.problem)
		else inputs[resolve(name, ['noun'], 'a noun')] = value
	}
	// 決策表（W-03e）：編譯好的表，以及欄的來源裡的公式和 Predicate（用同樣的名詞值算）。
	const tables: { id: string; outcome: Awaited<ReturnType<typeof compileForCheck>> }[] = []
	for (const id of tableIds) {
		const table = world.decisionTable(id)!
		const rule = world.rule(table.rule)!
		if (validateDecisionTable(table.table, '', localDefinitionTypes(rule.data.expression)).length > 0) tables.push({ id, outcome: { findings: [{ level: 'invalid', code: 'decision_table.not_valid', path: '/decisionTable', message: 'The decision table is not valid (changed outside specdesk?); validate reports why.' }] } })
		else tables.push({ id, outcome: await compileForCheck(table.table as unknown as StoredDecisionTable, { world, lifecycles: indexLifecycleResolver(index), rule: table.rule }, '/decisionTable') })
	}
	const columnDefinitions = new Set<string>()
	const nounColumns = new Set<string>()
	for (const { outcome } of tables) {
		for (const column of outcome.compiled?.columns ?? []) {
			if (column.kind === 'formula' || column.kind === 'predicate') columnDefinitions.add(column.target)
			if (column.kind === 'noun') nounColumns.add(column.target)
		}
	}
	// 試算要的名詞：公式和 Predicate 的閉包，加上決策表直接讀的名詞；其他名詞是多給的，照 W-03d 拒絕。
	if (tableIds.length > 0) {
		const closure = closureOf(world, [...ids, ...columnDefinitions])
		const allowed = new Set([...[...closure.nouns].filter(id => !closure.typeOnly.has(id)), ...closure.outputs, ...nounColumns])
		const extra = Object.keys(inputs).filter(id => !allowed.has(id))
		if (extra.length > 0) return { results: [], diagnostics: extra.map(id => ({ code: 'expression.input_unexpected', path: `/${id}`, message: `${id} is not a noun these formulas, predicates and decision tables read.` })), claim: EVALUATION_CLAIM }
	}
	// 公式和 Predicate 讀的 Lifecycle 狀態（D463 (2)）：`states` 的 key 寫 Lifecycle 的顯示名稱（根是 FSM 時是根機器的 `key`，否則是 member 的 `key` 路徑；
	// 和決策表的 Lifecycle 欄相同，ASCII 小寫比對）或 {@link stateInputKey}，值寫狀態的 `key` 或 ID。沒有對到的 key 照決策表的規則不理。比照決策表的
	// `decision_table.input_ambiguous`：一個 key 對到兩個以上的狀態變數（兩份 Lifecycle 的顯示名稱相同）、或兩個 key 對到同一個變數時拒絕，不替呼叫端挑一個。
	const stateVariables = [...closureOf(world, [...ids, ...columnDefinitions]).states.values()].map(variable => ({ variable, display: stateDisplay(world, variable) }))
	const stateWritten = new Map<string, string>()
	const ambiguousStates: string[] = []
	for (const [key, written] of Object.entries(input.states ?? {})) {
		const matches = stateVariables.filter(({ variable, display }) => key === variable.input || nameMatch(key) === nameMatch(display))
		if (matches.length > 1 || (matches.length === 1 && stateWritten.has(matches[0]!.variable.input))) ambiguousStates.push(key)
		else if (matches.length === 1) stateWritten.set(matches[0]!.variable.input, written)
	}
	if (ambiguousStates.length > 0) return { results: [], diagnostics: ambiguousStates.map(key => ({ code: 'expression.input_ambiguous', path: jsonPointer('/states', key), message: `In states, ${JSON.stringify(key)} names more than one Lifecycle state these formulas and predicates read, or a state another key already names (names compare ignoring case); key each state by its Lifecycle ID, followed by /<member ID path> for a member (${stateVariables.filter(({ variable, display }) => key === variable.input || nameMatch(key) === nameMatch(display)).map(({ variable, display }) => `${variable.input} for ${display}`).join('; ')}).` })), claim: EVALUATION_CLAIM }
	const stateValues = (definitions: readonly string[]): Record<string, unknown> => {
		const found: Record<string, unknown> = {}
		for (const variable of closureOf(world, definitions).states.values()) {
			const written = stateWritten.get(variable.input)
			if (written === undefined) continue
			const model = world.lifecycle(variable.lifecycleId)?.model
			found[variable.input] = variable.states.includes(written) ? written : variable.states.find(state => model?.keyOf(state) === written) ?? written
		}
		return found
	}
	const pick = (definitions: readonly string[]) => {
		const closure = closureOf(world, definitions)
		const nouns = tableIds.length === 0 ? inputs : Object.fromEntries(Object.entries(inputs).filter(([id]) => (closure.nouns.has(id) && !closure.typeOnly.has(id)) || closure.outputs.has(id)))
		return { ...nouns, ...stateValues(definitions) }
	}
	const outcome = ids.length > 0 ? evaluateDefinitions(world, ids, pick(ids), { comparisons: input.comparisons === true }) : { ok: true as const, results: new Map<string, EvaluationValue>() }
	if (!outcome.ok) return { results: [], diagnostics: outcome.diagnostics, claim: EVALUATION_CLAIM }
	const columnValues = columnDefinitions.size > 0 ? evaluateDefinitions(world, [...columnDefinitions], pick([...columnDefinitions])) : { ok: true as const, results: new Map<string, EvaluationValue>() }
	const results: EvaluationView['results'][number][] = ids.map((id) => {
		const definition = world.definition(id)!
		return { name: definition.element.key, kind: definition.kind, id, rule: definition.rule, ...outcome.results.get(id)! }
	})
	for (const { id, outcome: compiledTable } of tables) {
		const table = world.decisionTable(id)!
		const head = { name: table.key, kind: 'decisionTable' as const, id, rule: table.rule }
		const compiled = compiledTable.compiled
		if (!compiled) {
			// 表太大、檢查沒有完成時回 `decision_table.check_incomplete`，不說「編譯不出來」。
			results.push({ ...head, status: 'failed', ...uncompiledReason(compiledTable.findings) })
			continue
		}
		// Lifecycle 欄的狀態：key 是欄的 ID，或欄的顯示名稱（ASCII 小寫比對，和其他名稱一致）；對到兩個以上的欄、或兩個 key 對到同一欄時拒絕，
		// 不替呼叫端挑一個。
		const states = new Map<string, string>()
		const ambiguous: string[] = []
		for (const [key, written] of Object.entries(input.states ?? {})) {
			const matches = compiled.columns.filter(column => column.kind === 'lifecycle' && (column.id === key || nameMatch(column.display) === nameMatch(key)))
			if (matches.length > 1 || (matches.length === 1 && states.has(matches[0]!.id))) ambiguous.push(key)
			else if (matches.length === 1) states.set(matches[0]!.id, written)
		}
		if (ambiguous.length > 0) {
			results.push({ ...head, status: 'failed', code: 'decision_table.input_ambiguous', message: `In states, ${ambiguous.map(key => JSON.stringify(key)).join(', ')} ${ambiguous.length === 1 ? 'names' : 'name'} more than one Lifecycle column, or a column another key already names (names compare ignoring case); key the state by the column ID.` })
			continue
		}
		const literals: Record<string, unknown> = {}
		const missing: string[] = []
		for (const column of compiled.columns) {
			const value = columnInput(column, world, inputs, states, columnValues.ok ? columnValues.results : new Map(), input.operation)
			if (value === undefined) missing.push(column.display)
			else literals[compiledName(column.id)] = value
		}
		if (!columnValues.ok && columnDefinitions.size > 0 && missing.length > 0) {
			results.push({ ...head, status: 'failed', code: 'decision_table.input_missing', message: `The formulas or predicates the table reads cannot be computed: ${columnValues.diagnostics.map(item => item.message).join('; ')}` })
			continue
		}
		if (missing.length > 0) {
			results.push({ ...head, status: 'failed', code: 'decision_table.input_missing', message: `Give a value for every column: ${missing.join(', ')} ${missing.length === 1 ? 'has' : 'have'} none (nouns in inputs, Lifecycle columns in states, the operation column in operation; formula and predicate columns are computed from inputs).` })
			continue
		}
		const matched = matchDecisionTable(compiled.handle, literals)
		if (!matched.success) {
			results.push({ ...head, status: 'failed', code: matched.diagnostics[0]?.code ?? 'INPUT_DOMAIN', message: matched.diagnostics.map(item => compiledNamesToIds(item.message)).join('; ') })
			continue
		}
		const keyOf = new Map(compiled.table.rules.map(rule => [rule.id, rule.key]))
		const outputs = matched.status === 'decided' ? Object.fromEntries(compiled.outputs.map((output) => {
			const value = storedValue(matched.outputs[compiledName(output.id)]!)
			return [output.key, typeof value === 'string' && output.type.type === 'enum' ? output.label(value) : value]
		})) : undefined
		results.push({ ...head, status: matched.status, matched: matched.matched.map(rule => keyOf.get(idOf(rule)) ?? idOf(rule)), deciding: matched.deciding.map(rule => keyOf.get(idOf(rule)) ?? idOf(rule)), ...(outputs ? { outputs } : {}) })
	}
	const dataVersions = dataVersionsOf(world, { ids, tables: tableIds.map(id => world.decisionTable(id)!.table) })
	return { results, ...(dataVersions ? { dataVersions } : {}), ...(outcome.ok && 'comparisons' in outcome && outcome.comparisons ? { comparisons: outcome.comparisons } : {}), diagnostics: [], claim: EVALUATION_CLAIM }
}

/** 一個欄的 match 輸入（`bedrock/decision` 的字面值）；沒有給值時是 undefined。`operation` 是操作欄的值（操作的 `key` 或 ID，D489 (2)）。 */
function columnInput(column: ResolvedColumn, world: ExpressionWorld, inputs: Readonly<Record<string, unknown>>, states: ReadonlyMap<string, string>, computed: ReadonlyMap<string, EvaluationValue>, operation?: string): unknown {
	let value: unknown
	if (column.kind === 'operation') {
		if (operation === undefined || column.type.type !== 'enum') return undefined
		// 操作欄的值域是錨定的操作（enum 的值是操作 ID、傳輸值是 `key`）；`key` 照名稱空間的規則不分大小寫。
		value = column.type.values.find(item => item.id === operation || nameMatch(item.value) === nameMatch(operation))?.id ?? operation
	}
	else if (column.kind === 'noun') {
		if (!Object.hasOwn(inputs, column.target)) return undefined
		value = inputs[column.target]
	}
	else if (column.kind === 'lifecycle') {
		const written = states.get(column.id)
		if (written === undefined || column.type.type !== 'states') return undefined
		value = column.type.states.includes(written) ? written : column.type.states.find(state => column.label(state) === written) ?? written
	}
	else {
		const result = computed.get(column.target)
		if (result?.status !== 'value') return undefined
		value = result.value
	}
	// enum 的傳輸值換成 enum 值的 ID；其他照給的寫法交給 bedrock 檢查。
	if (column.type.type === 'enum' && typeof value === 'string' && !isUuidV7(value)) value = column.type.values.find(item => item.value === value)?.id ?? value
	return literalFor(column.type, value as StoredInput | null) ?? { type: column.type.type === 'states' ? 'enum' : column.type.type, value }
}
