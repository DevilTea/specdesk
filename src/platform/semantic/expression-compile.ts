import { compileExpressionEvaluation, compileExpressionProperty, describeExpressionPattern, defineExpression, evaluateExpression, evaluateExpressionProperty, formatExpressionUnit, type DefineExpressionResult, type ExpressionComparisonRecord, type ExpressionDefinition, type ExpressionDiagnostic, type ExpressionEvaluationResult, type ExpressionFormula, type ExpressionInputs, type ExpressionLimits, type ExpressionNoun, type ExpressionOutputValue, type ExpressionPredicateDefinition, type ExpressionProperty, type ExpressionPropertyEvaluation, type ExpressionReadTarget, type ExpressionRecordType, type ExpressionUnit, type SourcePath, type ValidatedExpressionDefinition } from 'bedrock/expression'

import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import { effectReferences, formulaTypeReferences, PROPERTY_INVALID, ruleEffects, type RuleEffect, storedPredicateReferences, walkNode, walkPredicate, walkProperty, type ExpressionReference, type WalkContext } from './expression-format'
import { definedByOf } from './defined-by'
import { definitionGraph } from './definition-graph'
import { droppedTypeNote, ExpressionWorld, formulaValueType, worldOutputs, worldTypes, type WorldDefinition, type WorldProperty, type WorldResource } from './expression-world'
import { DERIVED_PREDICATE_PREFIX, lifecycleCompiledName, lifecycleElementIdOfName, STATE_VARIABLE_PREFIX } from './lifecycle-elements'
import { borrowedIdentityIssues, compiledNamesToIds, enterItem, fieldValueType, identityField, isFormulaListForm, itemRead, itemStart, mapTypedValue, setElementType, type StoredSetType, MAX_RECORD_DEPTH, MAX_RESOLVED_FIELDS, NOUN_IDENTITY_TYPE, NOUN_ONLY_IF, nounFieldReferences, onlyIfIssues, refIssue, readableType, refReferences, requiredType, setOfIssue, setReferences, storedTypePath, toBedrockScalar, toBedrockType, typeFieldsDeep, valuePath, type ReachedItem, type StoredFieldType, type StoredListSource, type StoredNounType, type StoredScalarType, type ValuePathStep } from './noun-type'
import { nameMatch } from './names'

/**
 * 公式和 Predicate 的編譯器（W-03d；11 §2「名詞、公式和 Predicate」〔推得：D337、D343〕、§8「編譯器都放在 specdesk」〔推得：D325、D343、
 * D344〕）：SpecDesk 的格式（`expression-format.ts`、`noun-type.ts`）→ `bedrock/expression` 的定義，以及把 bedrock 的結果對回定義的 ID。
 *
 * - **名稱**（D337、D343）：名詞、公式、Predicate、list 的欄位、enum 值一律用元素 ID 衍生的名稱（`x` 加上 ID 去掉連字號）。分析只看 digest
 *   涵蓋的內容，所以任意改 `key`（和欄位的 `key`、enum 的 `value`）不改變任何分析結果；bedrock 回傳的名稱去掉 `x` 就是 ID。
 * - **編譯的範圍是閉包**（{@link closureOf}）：從要分析的定義出發，沿運算式的引用（`noun`、`formula`、`predicate`、`sum` 的 `list`、公式
 *   型別的 `{ noun }`）走到的定義和名詞。名詞的型別內嵌；公式的 `type: { noun }` 換成那個名詞的純量型別。
 * - **診斷對回 ID**（{@link CompiledExpressions.locate}）：bedrock 的位置（`['formulas', <名稱>, 'expression', …]`）換成持有那個定義的資源和
 *   存放格式裡的 JSON pointer；訊息裡 ID 衍生的名稱換回 ID（不換成 `key`：改 `key` 不改變診斷）。
 * - **閉包在同一條 Rule 裡的型別檢查**（{@link localExpressionIssues}，11 §2）：閉包都在同一條 Rule 裡的定義（只引用同一條 Rule 的公式、
 *   Predicate 和字面值）照樣編譯。2026-12-18 D472 之後錯誤是 B 級，不擋寫入，validate 報 error；編譯的工作量用完是 D 級（`expression.limit`）。
 * - **validate**（{@link ruleCompositionFindings}，21 §4、D110、D359）：閉包用到別的資源的定義，引用都解析得到時編譯它的閉包，錯誤（型別、
 *   幣別、單位、scale、循環）是 error、擋 merge；閉包有不存在或種類不對的引用時不編譯（那些引用本身已經是 error）。每條 Rule 各自編譯
 *   自己的閉包，結果只看閉包，不看 Workspace 裡其他不相干的定義（所以只看幾個資源的驗證和整個 Workspace 的驗證結果相同）。
 * - **定義的組合**（D468，`definition-graph.ts`）：`{ output }` 編譯成以輸出 ID 衍生名稱的名詞，型別是輸出的型別（每張表各自檢查，下游把上游輸出的值域當成
 *   輸入的值域）；性質和錨點的 `assume` 讀到的輸出照表算，由呼叫端給式子（{@link ComputedOutputs}，D542）；`definedBy` 指到公式或 Predicate、型別相同、不在循環上的名詞換成那個定義（公式寫 `{ formula }`，Predicate 寫成取值成 boolean 的 `if`），
 *   不再是閉包的名詞。性質的 `followUp` 改的名詞照舊是名詞。
 */

export { formulaValueType }

export type CompileLimits = Partial<ExpressionLimits>

/** 一個引用解析不到的原因：目標不存在、種類不對（不是名詞、公式或 Predicate，或是沒有型別、不是純量的名詞）。 */
export type ClosureProblem = Readonly<{ reference: ExpressionReference; reason: 'missing' | 'kind' | 'untyped' | 'notScalar' | 'notList' | 'computedList' | 'fieldMissing' | 'notRef' | 'tooLarge' | 'typeInvalid' | 'memberMissing' | 'stateMissing'; detail?: string }>

/**
 * `{ state, in }`（D463 (2)）讀的一個狀態變數：一份 Lifecycle 的一個 member（根是 FSM 時沒有 `member`）。編譯成一個 enum 名詞，值域是那台 FSM 宣告的全部狀態
 * （和可達性無關，和決策表的 Lifecycle 欄相同，D282）。`name` 是編譯後的名詞名稱，`input` 是求值時給值的 key（{@link stateInputKey}）。
 */
export type StateVariable = Readonly<{ name: string; input: string; lifecycleId: string; member?: readonly string[]; states: readonly string[] }>

/** 求值時給狀態變數的值用的 key：Lifecycle ID，有 member 時接著 `/` 和 member 路徑。值是狀態的元素 ID。 */
export function stateInputKey(lifecycleId: string, member: readonly string[] | undefined): string {
	return [lifecycleId, ...(member ?? [])].join('/')
}

/**
 * 一個狀態變數的顯示名稱：member 的 `key` 路徑，根是 FSM 時是根機器的 `key`（和決策表的 Lifecycle 欄相同，`lifecycle-check.ts` 的 `lifecycleColumnDisplay`）；
 * 讀不到 Lifecycle 時是 {@link stateInputKey}。
 */
export function stateDisplay(world: ExpressionWorld, variable: Readonly<{ lifecycleId: string; member?: readonly string[] }>): string {
	const model = world.lifecycle(variable.lifecycleId)?.model
	if (!model) return stateInputKey(variable.lifecycleId, variable.member)
	return variable.member === undefined || variable.member.length === 0 ? model.doc.machines[model.doc.root]?.key ?? model.doc.root : model.displayMember(variable.member)
}

/**
 * 給人看的輸入：狀態變數寫成 `state of <顯示名稱>` 和狀態的 `key`，決策表輸出的 enum 值寫傳輸值，不露出編譯後的名稱；名詞和輸出照原樣寫 ID（改 `key` 不改變）。兩份 Lifecycle 的顯示名稱相同時寫 {@link stateInputKey}。
 */
export function shownStates(world: ExpressionWorld, inputs: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
	const out: Record<string, unknown> = {}
	for (const [name, value] of Object.entries(inputs)) {
		const [lifecycleId, ...member] = name.startsWith(STATE_VARIABLE_PREFIX) ? (name.slice(STATE_VARIABLE_PREFIX.length).match(/.{32}/gu) ?? []).map(id => lifecycleElementIdOfName(`x${id}`) ?? id) : []
		if (lifecycleId === undefined) {
			const output = worldOutputs(world).get(name)?.type
			out[name] = output ? valueBack(world, output, value) : value
			continue
		}
		const state = typeof value === 'string' ? lifecycleElementIdOfName(value) ?? value : undefined
		const shown = `state of ${stateDisplay(world, { lifecycleId, member })}`
		out[Object.hasOwn(out, shown) ? `state of ${stateInputKey(lifecycleId, member)}` : shown] = state === undefined ? value : world.lifecycle(lifecycleId)?.model?.keyOf(state) ?? state
	}
	return out
}

/** 訊息裡的輸入（{@link shownStates} 的 JSON），太長時截斷（完整的在診斷的 `sampling.inputs`）。每一種檢查的訊息都用這一份。 */
export function show(world: ExpressionWorld, inputs: Readonly<Record<string, unknown>>): string {
	const text = JSON.stringify(shownStates(world, inputs))
	return text.length > 400 ? `${text.slice(0, 400)}…` : text
}

/** 狀態變數編譯後的名詞名稱（不是 ID 衍生的名稱，`locate` 對它回 undefined）。 */
function stateVariableName(lifecycleId: string, member: readonly string[] | undefined): string {
	return `${STATE_VARIABLE_PREFIX}${[lifecycleId, ...(member ?? [])].map(id => id.replaceAll('-', '')).join('')}`
}

/** 編譯時換掉的名詞（D468）：`definedBy` 指到的公式或 Predicate。 */
export type Substitution = Readonly<{ kind: 'formula' | 'predicate'; target: string }>

export type Closure = Readonly<{
	/** 閉包裡的公式和 Predicate。 */
	definitions: ReadonlySet<string>
	/** 當起點的性質（W-03g2，D361）。性質不被引用，所以只會是起點。 */
	properties: ReadonlySet<string>
	nouns: ReadonlySet<string>
	/**
	 * {@link nouns} 裡只當公式型別（`{ noun }`）的名詞：編譯要宣告它，但它的值沒有被讀，求值不用給（D468：`type: { noun: <由這個公式算出的名詞> }` 不是值的依賴，
	 * 不然公式會要自己算出的值當輸入）。
	 */
	typeOnly: ReadonlySet<string>
	/** 閉包讀的決策表輸出（D468）：編譯成名詞，求值要給的輸入。 */
	outputs: ReadonlySet<string>
	/** 閉包裡換成定義的名詞（D468）。 */
	substituted: ReadonlyMap<string, Substitution>
	/** 閉包讀的 Lifecycle 狀態（D463 (2)），依 {@link StateVariable.input}。 */
	states: ReadonlyMap<string, StateVariable>
	problems: readonly ClosureProblem[]
	/** 閉包裡每個定義的直接引用（解析得到的）。 */
	direct: ReadonlyMap<string, Readonly<{ nouns: readonly string[]; formulas: readonly string[]; predicates: readonly string[]; outputs: readonly string[] }>>
}>

/** 一個定義或性質的引用（`ExpressionReference`），名稱換成 ID 衍生的名稱。 */
function referencesOf(definition: WorldDefinition | WorldProperty): readonly ExpressionReference[] {
	const references: ExpressionReference[] = []
	const context: WalkContext = { definition: definition.id, references }
	if (!('kind' in definition)) {
		walkProperty(definition.element.property, definition.element.path, context)
		return references
	}
	if (definition.element.formula) {
		const type = definition.element.formula.type
		references.push(...formulaTypeReferences(type, `${definition.element.path}/type`, definition.id))
		walkNode(definition.element.formula.expression, `${definition.element.path}/expression`, context)
	}
	else walkPredicate(definition.element.predicate?.predicate, `${definition.element.path}/predicate`, context)
	return references
}

/**
 * 從 `roots` 出發的閉包（{@link Closure}）。`roots` 可以是公式、Predicate 或性質的 ID。`extra` 是不屬於任何定義的運算式的引用（invariant 錨點的 `assume`，
 * W-03g2，D368）：它引用的名詞和定義也算進閉包，解析不到的列在 `problems`，但它不在 `direct` 裡。
 */
export function closureOf(world: ExpressionWorld, roots: Iterable<string>, extra: readonly ExpressionReference[] = []): Closure {
	const definitions = new Set<string>()
	const properties = new Set<string>()
	const nouns = new Set<string>()
	const outputs = new Set<string>()
	const substituted = new Map<string, Substitution>()
	const states = new Map<string, StateVariable>()
	const problems: ClosureProblem[] = []
	const direct = new Map<string, { nouns: string[]; formulas: string[]; predicates: string[]; outputs: string[] }>()
	const queue = [...roots]
	const graph = definitionGraph(world)
	const tableValues: { reference: ExpressionReference; table: string }[] = []
	/** 當值讀的名詞（`noun`、`list`、`{ field }` 所在的 list）；其他留在 `nouns` 的是只當型別的。 */
	const read = new Set<string>()
	const push = (list: string[], target: string) => {
		if (!list.includes(target)) list.push(target)
	}
	const take = (entry: { nouns: string[]; formulas: string[]; predicates: string[]; outputs: string[] }, references: readonly ExpressionReference[]) => {
		for (const reference of references) {
			switch (reference.kind) {
				case 'noun':
				case 'list':
				case 'typeNoun': {
					const noun = world.noun(reference.target)
					if (!noun) {
						problems.push({ reference, reason: world.definition(reference.target) ? 'kind' : 'missing' })
						break
					}
					if (!noun.type) {
						problems.push({ reference, reason: 'untyped' })
						break
					}
					if (reference.kind === 'list' && noun.type.type !== 'list') problems.push({ reference, reason: 'notList' })
					else if (reference.kind !== 'list' && noun.type.type === 'list' && !reference.whole) problems.push({ reference, reason: 'notScalar' })
					// 逐筆讀的清單要是輸入：由定義算出的名詞換成公式之後，公式的清單讀不到（D508）。
					else if (reference.source && graph.substitute(noun.id)) problems.push({ reference, reason: 'computedList' })
					else if (reference.kind === 'noun' && graph.substitute(noun.id) && !isFollowUpTarget(reference)) {
						// 由定義算出的名詞（D468）：換成那個定義，閉包往定義走。
						const substitution = graph.substitute(noun.id)!
						substituted.set(noun.id, substitution)
						push(entry.nouns, noun.id)
						queue.push(substitution.target)
					}
					else {
						nouns.add(noun.id)
						if (reference.kind !== 'typeNoun') read.add(noun.id)
						push(entry.nouns, noun.id)
					}
					break
				}
				case 'formula':
				case 'predicate': {
					const target = world.definition(reference.target)
					if (!target) problems.push({ reference, reason: world.noun(reference.target) ? 'kind' : 'missing' })
					else if (target.kind !== reference.kind) problems.push({ reference, reason: 'kind' })
					else {
						push(reference.kind === 'formula' ? entry.formulas : entry.predicates, target.id)
						queue.push(target.id)
					}
					break
				}
				case 'output': {
					// 決策表的輸出（D468）：要解析得到、型別是決策表收的純量（D484 (4)）。
					const output = worldOutputs(world).get(reference.target)
					if (!output) problems.push({ reference, reason: world.noun(reference.target) || world.definition(reference.target) || world.decisionTable(reference.target) ? 'kind' : 'missing' })
					else if (!output.type) problems.push({ reference, reason: 'untyped' })
					else {
						outputs.add(output.id)
						push(entry.outputs, output.id)
					}
					break
				}
				case 'field': {
					// 欄位寫的值是不是在它要放進去的 `record` 裡，由 bedrock 的型別檢查（D498 (3)）。
					if (reference.written) break
					// 沿 ref 或 `record` 讀的一步（D467 (3)、D498 (3)）：經過 ref 時，那個 list 的值也是要讀的輸入。
					const step = referencedField(world, reference)
					if (step === 'notRef') problems.push({ reference, reason: 'notRef' })
					else if (step && !step.field) problems.push({ reference, reason: 'fieldMissing' })
					else if (step?.list !== undefined && reference.via) {
						nouns.add(step.list)
						read.add(step.list)
						push(entry.nouns, step.list)
					}
					break
				}
				// 主張的操作和 `for`（17 §2）不是讀到的值，由 `claim-check.ts` 檢查。
				case 'happens':
				case 'with':
				case 'subject': break
				case 'state': {
					// Lifecycle 的狀態（D463 (2)）：兩層解析（Lifecycle 和 member、`in` 的狀態在那台 FSM 裡）。
					const domain = world.stateDomain(reference.target, reference.member)
					if (domain.status === 'lifecycle_missing') problems.push({ reference, reason: 'missing' })
					else if (domain.status === 'member_missing') problems.push({ reference, reason: 'memberMissing', detail: domain.reason })
					else {
						const outside = (reference.states ?? []).filter(state => !domain.states.includes(state))
						if (outside.length > 0) problems.push({ reference, reason: 'stateMissing', detail: outside.join(', ') })
						else {
							const input = stateInputKey(reference.target, reference.member)
							if (!states.has(input)) states.set(input, { name: stateVariableName(reference.target, reference.member), input, lifecycleId: reference.target, ...(reference.member ? { member: reference.member } : {}), states: domain.states })
						}
					}
					break
				}
				case 'enumValue': {
					// 決策表輸出直接寫的 enum 值（W-03e）也在 enum 值的表裡，公式和 Predicate 只有在閉包讀那張表的輸出時（D468）才能拿它的值比較，其他時候算不存在（D358）。
					const value = world.enumValue(reference.target)
					if (!value) problems.push({ reference, reason: 'missing' })
					else if (value.holder.kind === 'decisionTable') tableValues.push({ reference, table: value.holder.id })
					break
				}
			}
		}
	}
	if (extra.length > 0) take({ nouns: [], formulas: [], predicates: [], outputs: [] }, extra)
	while (queue.length > 0) {
		const id = queue.shift()!
		if (definitions.has(id) || properties.has(id)) continue
		const definition = world.definition(id) ?? world.property(id)
		if (!definition) continue
		if ('kind' in definition) definitions.add(id)
		else properties.add(id)
		const entry = { nouns: [] as string[], formulas: [] as string[], predicates: [] as string[], outputs: [] as string[] }
		direct.set(id, entry)
		take(entry, referencesOf(definition))
		// 公式直接寫的 `record` 沿用的名詞都有型別，但換成實際的型別之後太大（{@link resolveNounTypes}）。
		const formula = 'kind' in definition ? definition.element.formula : undefined
		const type: unknown = formula?.type
		// 看不懂的型別（手改 Git 的內容）：格式檢查已經指到 `type`，這裡只讓讀到它的都停下來，不拿別的型別代替。
		const unreadable = formula !== undefined && !(isRecord(type) && Object.hasOwn(type, 'noun') ? isUuidV7(type.noun) : readableType(type))
		if (unreadable) problems.push({ reference: { path: `${definition.element.path}/type`, kind: 'typeNoun', target: id, definition: id }, reason: 'typeInvalid' })
		const inline = unreadable || !isRecord(type) || Object.hasOwn(type, 'noun') ? [] : nounFieldReferences(type)
		if (inline.length > 0 && inline.every(reference => world.noun(reference.target)?.type !== undefined) && !formulaValueType(world, (definition as WorldDefinition).element.formula!)) problems.push({ reference: { path: `${definition.element.path}/type`, kind: 'typeNoun', target: inline[0]!.target, definition: id }, reason: 'tooLarge' })
	}
	// 公式直接寫的型別裡的清單可以有 ref（D508）：它指到的 list 名詞也要宣告。
	for (const id of definitions) {
		const formula = world.definition(id)?.element.formula
		for (const reference of formula ? refReferences(formulaValueType(world, formula)) : []) if (world.noun(reference.target)?.type) nouns.add(reference.target)
	}
	const readTables = new Set([...outputs].map(id => worldOutputs(world).get(id)?.table.id))
	for (const { reference, table } of tableValues) if (!readTables.has(table)) problems.push({ reference, reason: 'missing' })
	// ref 指到的 list 名詞（D467 (2)、D468 (3)）：型別要一起宣告（遞移），沒有沿 ref 讀時只當型別，求值不用給它的值。
	const pending = [...nouns]
	while (pending.length > 0) {
		const type = world.noun(pending.shift()!)?.type
		for (const reference of refReferences(type)) {
			if (nouns.has(reference.target) || !world.noun(reference.target)) continue
			nouns.add(reference.target)
			pending.push(reference.target)
		}
	}
	return { definitions, properties, nouns, typeOnly: new Set([...nouns].filter(id => !read.has(id))), outputs, substituted, states, problems, direct }
}

/**
 * 讀的一個欄位（`{ field }`，或 `follow` 的一步）走到哪裡（{@link valuePath}）：那一步能寫的欄位、所在的 list 名詞，和那個欄位（沒有這個欄位時沒有 `field`）。
 * 前面的欄位不存在、或名詞沒有型別時是 undefined（那個問題另外報）；前一步不能再往下走（不是 ref 也不是 `record`）時是 `notRef`。
 */
export function referencedField(world: ExpressionWorld, reference: Pick<ExpressionReference, 'target' | 'list' | 'items' | 'via' | 'base'>): ValuePathStep | 'notRef' | undefined {
	const { base, via = [] } = reference
	const list = reference.list ?? reference.items
	const steps = [...via, reference.target]
	const nounType = (id: string) => world.noun(id)?.type
	if (base) {
		const definition = base.kind === 'formula' ? world.definition(base.id)?.element.formula : undefined
		const type = base.kind === 'noun' ? nounType(base.id) : definition && formulaValueType(world, definition)
		if (type && type.type !== 'record') return 'notRef'
		return last(valuePath({ type }, steps, nounType))
	}
	return list === undefined ? undefined : last(valuePath(itemStart(list, worldTypes(world)), steps, nounType))
}

/** 路徑的最後一步；前一步有欄位、卻走不下去時是 `notRef`。 */
function last(path: readonly (ValuePathStep | undefined)[]): ValuePathStep | 'notRef' | undefined {
	return path.at(-1) ?? (path.at(-2)?.field ? 'notRef' : undefined)
}

/** 性質的 `followUp` 改的名詞（照舊是名詞，不換成定義）。 */
function isFollowUpTarget(reference: ExpressionReference): boolean {
	// 效果的 `set` 改的名詞（D463）也一樣。
	return /(?:\/followUp|\/effects\/\d+\/set)\/[^/]+$/u.test(reference.path)
}

/**
 * 換掉一個由定義算出的名詞（{@link Closure.substituted}）：公式是 `{ formula }`，Predicate 是取值成 boolean 的 `if`。`run` 照樣帶（D361）。
 *
 * 由 Predicate 算出的名詞在逐筆求值的地方（`sum`、`count(list, where)`、`unionOver`、`intersectOver`、`forall`、`exists` 的每一筆，以及性質的 `map`）：
 * bedrock 不讓那裡引用具名的 Predicate（`FIELD_OUTSIDE_LIST`，作者在每一筆裡直接寫具名的 Predicate 照舊拒絕），所以換成一個取值成 boolean 的隱藏公式
 * （{@link derivedPredicateName}），和由公式算出的名詞一樣用 `{ formula }` 引用。名詞的值和每一筆無關，它的定義照自己的規則檢查（D487 (2)）。
 */
function substitutedNode(substitution: Substitution, run: unknown, noun: string, inItem: boolean, hidden: Map<string, string>): unknown {
	const extra = run === undefined ? {} : { run }
	if (substitution.kind === 'formula') return { formula: lifecycleCompiledName(substitution.target), ...extra }
	if (inItem) {
		hidden.set(derivedPredicateName(noun), substitution.target)
		return { formula: derivedPredicateName(noun), ...extra }
	}
	return predicateAsValue(substitution.target, extra)
}

/** Predicate 取值成 boolean：`if (predicate) then true else false`。 */
function predicateAsValue(predicate: string, extra: Readonly<Record<string, unknown>>): unknown {
	return { op: 'if', condition: { predicate: lifecycleCompiledName(predicate), ...extra }, then: { literal: { type: 'boolean', value: true } }, else: { literal: { type: 'boolean', value: false } } }
}

/** 由 Predicate 算出的名詞在逐筆求值的地方換成的隱藏公式的名稱（不是 ID 衍生的名稱，`locate` 對它回 undefined）。 */
function derivedPredicateName(noun: string): string {
	return `${DERIVED_PREDICATE_PREFIX}${noun.replaceAll('-', '')}`
}

/** {@link derivedPredicateName} 的反向：隱藏公式名稱 → 名詞 ID；不是隱藏公式時是 undefined。 */
function derivedPredicateNoun(name: string): string | undefined {
	return name.startsWith(DERIVED_PREDICATE_PREFIX) ? lifecycleElementIdOfName(`x${name.slice(DERIVED_PREDICATE_PREFIX.length)}`) : undefined
}

/** 編譯閉包時的 walk：由定義算出的名詞換成它的定義；用到的隱藏公式記在 `hidden`（名稱 → Predicate 的 ID）。 */
function compileContext(closure: Closure, definition: string, hidden: Map<string, string>, computed: ComputedOutputs): WalkContext {
	return {
		definition,
		references: [],
		// 主張的條件（`claim-check.ts`）；寫在別的地方的 `{ happens }` 格式檢查已經拒絕，不會到這裡。
		happens: true,
		substitute: (noun, run, inItem) => {
			const output = computed.nouns.get(noun)
			if (output !== undefined) return { [computed.outputs.has(output) ? 'formula' : 'noun']: lifecycleCompiledName(output), ...(run === undefined ? {} : { run }) }
			const substitution = closure.substituted.get(noun)
			return substitution ? substitutedNode(substitution, run, noun, inItem, hidden) : undefined
		},
		computedOutput: output => computed.outputs.has(output),
		// `{ state, in }`（D463 (2)）：那個狀態變數的 `in`，狀態是 enum 字面值（狀態 ID 衍生的名稱）。解析不到時閉包有問題，不會編譯到這裡。
		state: (reference) => {
			const variable = closure.states.get(stateInputKey(reference.target, reference.member))
			return variable ? { op: 'in', args: [{ noun: variable.name }, (reference.states ?? []).map(state => ({ literal: { type: 'enum', value: lifecycleCompiledName(state) } }))] } : undefined
		},
	}
}

/**
 * 由表的輸入算出的決策表輸出（D542）：`outputs` 是輸出 → 它的運算式（存放的格式，`output-facts.ts` 的 `expression`），編譯成以輸出 ID 衍生名稱的公式，不再是輸入；性質的 `run: "followUp"` 也就
 * 照第二組輸入重算。`nouns` 是由輸出算出的名詞 → 輸出，讀它就是讀那個輸出（公式，或不在 `outputs` 裡、當成任何值的名詞）。`again` 是當成任何值的輸出裡，第二組輸入可能不同的：性質的
 * `followUp` 把它改成另一個任何值（{@link secondOutput}）。
 */
export type ComputedOutputs = Readonly<{ outputs: ReadonlyMap<string, unknown>; nouns: ReadonlyMap<string, string>; again?: readonly string[] }>
/** 第二組輸入的輸出在編譯後的定義裡的名稱；不是 ID 衍生的名稱，所以不會撞名。 */
export const secondOutput = (output: string): string => `${lifecycleCompiledName(output)}Second`
const NONE_COMPUTED: ComputedOutputs = { outputs: new Map(), nouns: new Map() }

/** 編譯的結果：bedrock 的定義、`defineExpression` 的結果，以及把 bedrock 的位置對回存放格式的函式。 */
export type CompiledExpressions = Readonly<{
	definition: ExpressionDefinition
	result: DefineExpressionResult
	/** bedrock 的位置 → 持有它的資源（名詞或 Rule）和存放格式裡的 JSON pointer，以及所在的定義 ID。 */
	locate(path: SourcePath): Located | undefined
}>

export type Located = Readonly<{ kind: 'noun' | 'rule'; id: string; pointer: string; definition?: string }>

/**
 * 編譯時換掉的公式和 Predicate（規格 mutation，`spec-mutation.ts`）：以編譯後的名稱為 key，值是 bedrock 的寫法（mutant 改過的那一個定義）。閉包裡沒有的名稱
 * 不管。
 */
export type CompiledReplacement = Readonly<{ formulas?: Readonly<Record<string, ExpressionFormula>>; predicates?: Readonly<Record<string, ExpressionPredicateDefinition>> }>

/**
 * 編譯一組定義（閉包裡的全部定義和名詞都要解析得到；解析不到的引用照原樣交給 bedrock，由它報）。`extra.predicates` 是不存在 Rule 的 `expression` 裡的
 * Predicate 運算式（存放的形式），以呼叫端給的名稱加進編譯後的定義（invariant 錨點的 `assume`，W-03g2）；名稱不能是 ID 衍生的名稱，`locate` 對它回 undefined。
 * `extra.replace` 把閉包裡的公式、Predicate 換成給的 bedrock 寫法（{@link CompiledReplacement}）。`extra.computed` 是由表的輸入算出的輸出（{@link ComputedOutputs}），它們的運算式讀的也要在閉包裡。
 */
export function compileDefinitions(world: ExpressionWorld, closure: Closure, limits?: CompileLimits, extra: Readonly<{ predicates?: Readonly<Record<string, unknown>>; properties?: Readonly<Record<string, unknown>>; replace?: CompiledReplacement; computed?: ComputedOutputs }> = {}): CompiledExpressions {
	const computed = extra.computed ?? NONE_COMPUTED
	const nouns: Record<string, ExpressionNoun> = {}
	for (const id of [...closure.nouns].sort()) {
		const noun = world.noun(id)
		if (computed.nouns.has(id)) continue
		if (!noun?.type) continue
		// 識別欄位的型別不對時（`noun.identity_type`）當成沒有識別欄位，{@link toBedrockType} 也是。
		const origin = noun.type.type === 'list' && identityField(noun.type) !== undefined ? world.identitiesOf(id) : id
		nouns[lifecycleCompiledName(id)] = { type: toBedrockType(noun.type, 'id', world.universe, { names: lifecycleCompiledName }), ...(origin === id ? {} : { identitiesOf: lifecycleCompiledName(origin) }) }
	}
	// 決策表的輸出（D468）：以輸出 ID 衍生的名稱當名詞，型別是輸出的型別。
	for (const id of [...closure.outputs].sort()) {
		const type = worldOutputs(world).get(id)?.type
		if (type && !computed.outputs.has(id)) nouns[lifecycleCompiledName(id)] = { type: toBedrockScalar(type, 'id', world.universe) }
		if (type && computed.again?.includes(id)) nouns[secondOutput(id)] = { type: toBedrockScalar(type, 'id', world.universe) }
	}
	// Lifecycle 的狀態（D463 (2)）：enum 名詞，值域是那台 FSM 的全部狀態。
	for (const variable of [...closure.states.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) nouns[variable.name] = { type: { type: 'enum', values: variable.states.map(lifecycleCompiledName) } }
	const formulas: Record<string, ExpressionFormula> = {}
	const predicates: Record<string, ExpressionPredicateDefinition> = {}
	const hidden = new Map<string, string>()
	for (const [id, expression] of [...computed.outputs].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) formulas[lifecycleCompiledName(id)] = { type: toBedrockScalar(worldOutputs(world).get(id)!.type!, 'id', world.universe), expression: walkNode(expression, '', compileContext(closure, id, hidden, computed)) as ExpressionFormula['expression'] }
	for (const id of [...closure.definitions].sort()) {
		const definition = world.definition(id)!
		const context = compileContext(closure, id, hidden, computed)
		if (definition.element.formula) {
			const type = formulaValueType(world, definition.element.formula)
			formulas[lifecycleCompiledName(id)] = {
				type: type ? toBedrockType(type, 'id', world.universe, { names: lifecycleCompiledName }) : { type: 'boolean' },
				expression: walkNode(definition.element.formula.expression, '', context) as ExpressionFormula['expression'],
			}
		}
		else predicates[lifecycleCompiledName(id)] = { predicate: walkPredicate(definition.element.predicate?.predicate, '', context) as ExpressionPredicateDefinition['predicate'] }
	}
	for (const [name, predicate] of Object.entries(extra.predicates ?? {})) predicates[name] = { predicate: walkPredicate(predicate, '', compileContext(closure, name, hidden, computed)) as ExpressionPredicateDefinition['predicate'] }
	for (const [name, formula] of Object.entries(extra.replace?.formulas ?? {})) if (Object.hasOwn(formulas, name)) formulas[name] = formula
	for (const [name, predicate] of Object.entries(extra.replace?.predicates ?? {})) if (Object.hasOwn(predicates, name)) predicates[name] = predicate
	// 性質（W-03g2，D361）：名稱也用 ID 衍生的名稱，所以改 `key` 不改變編譯結果（D337）。
	const properties: Record<string, ExpressionProperty> = {}
	for (const id of [...closure.properties].sort()) properties[lifecycleCompiledName(id)] = walkProperty(world.property(id)!.element.property, '', compileContext(closure, id, hidden, computed)) as ExpressionProperty
	// 不在 Rule 的 `properties` 裡的性質（效果的 `set` 包成的性質，D463），以呼叫端給的名稱加進去。
	for (const [name, property] of Object.entries(extra.properties ?? {})) {
		const written = walkProperty(property, '', compileContext(closure, name, hidden, computed)) as ExpressionProperty
		const again = Object.fromEntries((computed.again ?? []).map(id => [lifecycleCompiledName(id), { noun: secondOutput(id) }]))
		const walked: ExpressionProperty = written.followUp === undefined ? written : { ...written, followUp: { ...written.followUp, ...again } }
		const sourceOnly = isRecord(property) ? sourceOnlyNames(property.sourceOnly, walked.followUp, nouns) : []
		properties[name] = { ...walked, ...(sourceOnly.length === 0 ? {} : { sourceOnly }) }
	}
	for (const [name, predicate] of [...hidden].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) formulas[name] = { type: { type: 'boolean' }, expression: predicateAsValue(predicate, {}) as ExpressionFormula['expression'] }
	const definition: ExpressionDefinition = { nouns, ...(Object.keys(formulas).length > 0 ? { formulas } : {}), ...(Object.keys(predicates).length > 0 ? { predicates } : {}), ...(Object.keys(properties).length > 0 ? { properties } : {}) }
	const result = defineExpression(definition, limits ? { limits } : {})
	const mixed = result.valid ? mixedLiteralUnions(world, definition) : []
	return { definition, result: mixed.length > 0 ? { valid: false, diagnostics: mixed } : result, locate: path => locate(world, path) }
}

/**
 * 兩邊都直接寫字面值的 `union` 不用有交集（D537），但是兩邊要是同一個 enum 的值。bedrock 的字面值沒有寫來自哪一個 enum，所以在這裡查：沒有一個 enum 在兩邊都有值時是
 * `TYPE_MISMATCH`。不知道來自哪裡的值不算（解析不到的引用另外報）。
 */
function mixedLiteralUnions(world: ExpressionWorld, definition: ExpressionDefinition): readonly ExpressionDiagnostic[] {
	const found: ExpressionDiagnostic[] = []
	const enumsOf = (arg: unknown): readonly (string | undefined)[] | undefined => {
		const literal = isRecord(arg) && isRecord(arg.literal) ? arg.literal : undefined
		if (literal?.type !== 'set' || Object.hasOwn(literal, 'of') || !Array.isArray(literal.values)) return undefined
		return literal.values.map((value) => {
			const known = world.enumValue(lifecycleElementIdOfName(String(value)) ?? '')
			return known && JSON.stringify([known.holder.kind, known.holder.id, known.field])
		})
	}
	const visit = (value: unknown, path: SourcePath): void => {
		if (Array.isArray(value)) return value.forEach((item, index) => visit(item, [...path, index]))
		if (!isRecord(value)) return
		const [left, right] = value.op === 'union' && Array.isArray(value.args) ? value.args.map(enumsOf) : []
		if (left?.length && right?.length && ![...left, ...right].includes(undefined) && !left.some(item => right.includes(item)))
			found.push({ code: 'TYPE_MISMATCH', severity: 'error', path, message: 'The two set literals of this union have values of different enums; a set has values of one enum' })
		for (const [key, item] of Object.entries(value)) visit(item, [...path, key])
	}
	for (const section of ['formulas', 'predicates', 'properties'] as const) visit(definition[section], [section])
	return found
}

/**
 * 呼叫端給的性質的 `sourceOnly`（名詞 ID，只屬於操作前的）換成編譯後的名稱：沒有讀到的和 `followUp` 改的不寫。作者撰寫的性質沒有這個欄位（{@link walkProperty} 不讀）。
 */
function sourceOnlyNames(ids: unknown, followUp: ExpressionProperty['followUp'], nouns: Readonly<Record<string, ExpressionNoun>>): readonly string[] {
	return !followUp || !Array.isArray(ids) ? [] : ids.map(lifecycleCompiledName).filter(name => Object.hasOwn(nouns, name) && !Object.hasOwn(followUp, name))
}

/** `base` 底下的位置，ID 衍生的名稱換回 ID。 */
function storedPointer(base: string, path: SourcePath): string {
	return path.reduce<string>((at, segment) => jsonPointer(at, typeof segment === 'string' ? lifecycleElementIdOfName(segment) ?? segment : segment), base)
}

function locate(world: ExpressionWorld, path: SourcePath): Located | undefined {
	const [section, name, ...rest] = path
	const id = typeof name === 'string' ? lifecycleElementIdOfName(name) : undefined
	if (id === undefined) return undefined
	if (section === 'nouns') {
		const noun = world.noun(id)
		if (!noun?.type) return undefined
		return { kind: 'noun', id, pointer: rest[0] === 'type' ? storedTypePath(noun.data.type as unknown as StoredNounType, '/type', rest.slice(1)) : '/type' }
	}
	if (section === 'properties') {
		const property = world.property(id)
		// `followUp` 的名詞、`map` 的欄位在 bedrock 的位置裡是 ID 衍生的名稱，換回 ID。
		return property ? { kind: 'rule', id: property.rule, pointer: storedPointer(property.element.path, rest), definition: id } : undefined
	}
	const definition = world.definition(id)
	if (!definition) return undefined
	const base = definition.element.path
	let pointer: string
	if (rest[0] === 'type' && definition.element.formula) {
		const type = definition.element.formula.type
		pointer = isRecord(type) && Object.hasOwn(type, 'noun') ? `${base}/type` : storedTypePath(type as StoredNounType, `${base}/type`, rest.slice(1))
	}
	// `{ record }` 的欄位在 bedrock 的位置裡是 ID 衍生的名稱，換回 ID。
	else pointer = storedPointer(base, rest)
	return { kind: 'rule', id: definition.rule, pointer, definition: id }
}

/** 一個定義的閉包是不是都在它所在的 Rule 裡（只引用同一條 Rule 的公式、Predicate、直接寫的 enum 值和字面值）。 */
function localTo(world: ExpressionWorld, closure: Closure, rule: string): boolean {
	if (closure.nouns.size > 0 || closure.outputs.size > 0 || closure.substituted.size > 0 || closure.states.size > 0 || closure.problems.length > 0) return false
	for (const id of closure.definitions) if (world.definition(id)?.rule !== rule) return false
	for (const id of closure.properties) if (world.property(id)?.rule !== rule) return false
	for (const id of [...closure.definitions, ...closure.properties]) {
		// 直接寫的集合型別（D466）讀 `of` 指到的 enum 名詞的值，不在這條 Rule 裡；`record` 的欄位沿用的名詞已經在 {@link Closure.nouns}。
		if (setReferences(world.definition(id)?.element.formula?.type).length > 0 || refReferences(world.definition(id)?.element.formula?.type).length > 0) return false
		for (const reference of referencesOf((world.definition(id) ?? world.property(id))!)) {
			if (reference.kind === 'field') return false
			if (reference.kind === 'enumValue') {
				const holder = world.enumValue(reference.target)?.holder
				if (!holder || holder.kind !== 'formula' || world.definition(holder.id)?.rule !== rule) return false
			}
		}
	}
	return true
}

/**
 * 閉包在同一條 Rule 裡的型別檢查（11 §2）：一條 Rule（`data` 是它的內容，格式已經通過 `validateRuleExpression`）裡閉包都在這條 Rule 裡的
 * 定義，照樣編譯；型別、幣別、單位、scale、循環錯誤是 `semantic.expression_invalid`（性質是 `semantic.property_invalid`）。2026-12-18 D472 之後這些
 * 都是 B 級：不擋寫入，validate 報 error（`schema.ts` 標成資料不一致）。編譯的工作量用完不在這裡（D 級，`expression.limit`）。閉包用到別的資源的定義
 * 不在這裡檢查。
 */
export function localExpressionIssues(id: string, data: JsonObject, limits?: CompileLimits): readonly Diagnostic[] {
	const world = new ExpressionWorld([{ kind: 'rule', id, deleted: false, data }])
	// 性質（W-03g2）照同樣的規則：閉包都在這條 Rule 裡的性質一起編譯，錯誤落在性質上時診斷碼是 `semantic.property_invalid`。
	const local = [...world.definitionsOf(id), ...world.propertiesOf(id)].filter(definition => localTo(world, closureOf(world, [definition.id]), id))
	if (local.length === 0) return []
	const compiled = compileDefinitions(world, closureOf(world, local.map(definition => definition.id)), limits)
	// 編譯的工作量用完（`incomplete`）是檢查沒有完成（D 級），不是內容的錯（設計 §13.4，D472）：validate 報 `expression.limit`（{@link ruleCompositionFindings}）。
	return compiled.result.diagnostics.filter(diagnostic => diagnostic.severity !== 'incomplete').map((diagnostic) => {
		const place = compiled.locate(diagnostic.path)
		return { code: diagnostic.path[0] === 'properties' ? PROPERTY_INVALID : 'semantic.expression_invalid', path: place?.pointer ?? '/expression', message: `${diagnostic.code}: ${shownMessage(world, diagnostic.message)} (11 §2).` }
	})
}

/** validate 的一筆公式和 Predicate 的診斷（等級照 D110、D257）。 */
export type ExpressionFinding = Diagnostic & Readonly<{ level: 'error' | 'warning' | 'advisory'; kind?: 'checkIncomplete' | 'unfinished'; target?: string }>

/**
 * 一條 Rule 的公式和 Predicate 在整個 Workspace 上的檢查（validate；21 §4、D110、D359）：
 * - 兩層的引用（`{ field }` 是 `sum` 的 list 名詞的欄位、enum 字面值是某個 enum 的值）和種類（`sum` 的 `list` 要是 list 名詞、`{ noun }` 和
 *   公式型別的 `{ noun }` 要是有型別的純量名詞）：`expression.reference_missing`、`expression.reference_kind`，error。目標所在的資源已軟刪除
 *   只警告（`expression.reference_deleted`）。一般規則的「目標不存在、種類不對、已刪除」在 validate 的引用檢查（`validate.ts`）。
 * - 閉包用到別的資源、引用都解析得到的定義：編譯閉包，錯誤是 `expression.composition_invalid`（error，擋 merge）；超過編譯的上限是
 *   `expression.limit`（建議性、檢查沒有完成）。閉包都在這條 Rule 裡的定義也編譯，只報 `expression.limit`（錯誤由節點本身的檢查報，
 *   {@link localExpressionIssues}；D472 之前工作量用完是寫入拒絕，設計 §13.4 改成檢查沒有完成）。
 * - Rule 實際上已刪除時，error 都降成 warning（21 §4〔共識：D257〕〔推得：D257〕）。
 */
export function ruleCompositionFindings(world: ExpressionWorld, ruleId: string, limits?: CompileLimits, setOfTarget: SetOfTargetLookup = worldSetOfTarget(world)): readonly ExpressionFinding[] {
	const deleted = world.ruleDeleted(ruleId)
	const level = (wanted: 'error' | 'warning') => deleted ? 'warning' as const : wanted
	const findings: ExpressionFinding[] = []
	// 性質（W-03g2）和公式、Predicate 走同一套：兩層的引用、種類，閉包用到別的資源時的組合錯誤。
	const definitions: readonly (WorldDefinition | WorldProperty)[] = [...world.definitionsOf(ruleId), ...world.propertiesOf(ruleId)]
	const roots: string[] = []
	for (const definition of definitions) {
		const closure = closureOf(world, [definition.id])
		// 這條 Rule 自己的引用的兩層解析和種類（別的 Rule 的引用由那條 Rule 自己報）。
		for (const problem of closure.problems) {
			if (problem.reference.definition !== definition.id) continue
			const finding = problemFinding(world, problem, level('error'))
			if (finding) findings.push(finding)
		}
		findings.push(...deletedReferenceFindings(world, referencesOf(definition), ruleId))
		const setOf = 'kind' in definition ? inlineSetOfFindings(setOfTarget, definition, level) : []
		findings.push(...setOf)
		// 沿用來的識別欄位型別不對（D508）：和名詞一樣是 `noun.identity_type`；那份清單當成沒有識別欄位，照樣編譯。
		if ('kind' in definition && definition.element.formula)
			for (const issue of borrowedIdentityIssues(definition.element.formula.type, formulaValueType(world, definition.element.formula) as StoredFieldType | undefined, `${definition.element.path}/type`)) findings.push({ level: level('error'), code: NOUN_IDENTITY_TYPE, ...issue })
		// 同樣沿用來的 `onlyIf` 看的欄位（D509）：不是有那些值的 enum 時，受它決定的欄位當成可以不給。
		if ('kind' in definition && definition.element.formula)
			for (const issue of onlyIfIssues(definition.element.formula.type, noun => world.noun(noun)?.type, `${definition.element.path}/type`)) findings.push({ level: level('error'), code: NOUN_ONLY_IF, ...issue })
		// 性質的 `followUp` 寫了有 `definedBy` 的名詞（D486 (1)）：B 級；這個性質不編譯、不檢查（不然 followUp 給的值被定義蓋掉，錯的主張也證得出來）。
		const computed = 'kind' in definition ? [] : computedFollowUps(world, definition)
		for (const noun of computed) findings.push({ level: level('error'), code: 'property.follow_up_computed', path: jsonPointer(`${definition.element.path}/followUp`, noun), target: noun, message: `followUp changes ${world.keyOf(noun) ?? noun}, a noun computed by its definedBy, which is not a free input; change the nouns its definition reads instead (D486, 11 §6).` })
		if (computed.length > 0) continue
		// `of` 指錯（不是指到已刪除的 enum 名詞）時值域是空的，不編譯；Rule 已刪除、error 降成 warning 時也一樣。
		if (closure.problems.length > 0 || setOf.some(item => item.code !== 'expression.reference_deleted')) continue
		roots.push(definition.id)
	}
	for (const root of roots) {
		// 閉包都在這條 Rule 裡的定義：錯誤由節點本身的檢查報（`semantic.expression_invalid`，B 級，D472），這裡只報編譯的工作量用完（D 級，設計 §13.4）。
		const local = localTo(world, closureOf(world, [root]), ruleId)
		const compiled = compileDefinitions(world, closureOf(world, [root]), limits)
		for (const diagnostic of compiled.result.diagnostics) {
			const place = compiled.locate(diagnostic.path)
			// 只報落在這個定義上的診斷：閉包裡別的定義的錯誤由持有它的 Rule 報。
			if (diagnostic.severity !== 'incomplete' && local) continue
			if (diagnostic.severity === 'incomplete') {
				if (findings.some(item => item.code === 'expression.limit' && item.path === definitions.find(definition => definition.id === root)!.element.path)) continue
				findings.push({ level: 'advisory', kind: 'checkIncomplete', code: 'expression.limit', path: definitions.find(definition => definition.id === root)!.element.path, message: `${diagnostic.code}: ${shownMessage(world, diagnostic.message)}; the formula or predicate was not checked (11 §6).` })
				continue
			}
			if (place?.definition !== root) continue
			if (findings.some(item => item.code === 'expression.composition_invalid' && item.path === place.pointer && item.message.startsWith(`${diagnostic.code}:`))) continue
			findings.push({ level: level('error'), code: 'expression.composition_invalid', path: place.pointer, message: `${diagnostic.code}: ${shownMessage(world, diagnostic.message)} (21 §4, D110${diagnostic.code === 'UNIT_MISMATCH' ? ', D359' : ''}).` })
		}
	}
	return findings
}

// ---- 效果（D463）----

/** 效果包成的性質在編譯後的定義裡的名稱（不是 ID 衍生的名稱，`locate` 對它回 undefined）。 */
const EFFECT_PROPERTY_NAME = 'operationEffect'
/** 包成性質時的 `holds`（一定成立）：只檢查 `set` 的型別、單位，不證明任何東西。 */
const EFFECT_HOLDS = Object.freeze({ op: 'eq', args: [{ literal: { type: 'boolean', value: true } }, { literal: { type: 'boolean', value: true } }] })

/**
 * 一條 Rule 的效果（`expression.effects`，D463）在整個 Workspace 上的檢查：兩層的引用和種類、引用已軟刪除只警告，和性質的 `followUp` 相同；`set` 寫了有 `definedBy` 的
 * 名詞是 `effect.set_computed`（B 級，D468、D486），這一筆不編譯；其他的包成只有 `followUp` 的性質編譯，型別、單位錯誤是 `expression.composition_invalid`（B 級），
 * 超過編譯上限是 `expression.limit`（D 級）。改了結果的 `changes`、`returns` 都沒列的名詞要讀操作，在 `index-contributors.ts`。Rule 實際上已刪除時 error 降成 warning（D257）。
 */
export function effectCompositionFindings(world: ExpressionWorld, ruleId: string, limits?: CompileLimits): readonly ExpressionFinding[] {
	const rule = world.rule(ruleId)
	if (!rule) return []
	const level = world.ruleDeleted(ruleId) ? 'warning' as const : 'error' as const
	const findings: ExpressionFinding[] = []
	for (const effect of ruleEffects(rule.data.expression)) {
		const references = effectReferences(effect)
		const closure = closureOf(world, [], references)
		for (const problem of closure.problems) {
			if (!references.includes(problem.reference)) continue
			const finding = problemFinding(world, problem, level)
			if (finding) findings.push(finding)
		}
		findings.push(...deletedReferenceFindings(world, references, ruleId))
		const computed = Object.keys(effect.set).filter(noun => definedByOf(world.noun(noun)?.data) !== undefined)
		for (const noun of computed) findings.push({ level, code: 'effect.set_computed', path: jsonPointer(`${effect.path}/set`, noun), target: noun, message: `The effect sets ${world.keyOf(noun) ?? noun}, a noun computed by its definedBy, which is not a free input; set the nouns its definition reads instead (11 §7.3, D463, D486).` })
		if (computed.length > 0 || closure.problems.length > 0) continue
		const compiled = compileDefinitions(world, closure, limits, { properties: { [EFFECT_PROPERTY_NAME]: { followUp: effect.set, holds: EFFECT_HOLDS } } })
		for (const diagnostic of compiled.result.diagnostics) {
			if (diagnostic.severity === 'incomplete') {
				if (!findings.some(item => item.code === 'expression.limit' && item.path === effect.path)) findings.push({ level: 'advisory', kind: 'checkIncomplete', code: 'expression.limit', path: effect.path, message: `${diagnostic.code}: ${shownMessage(world, diagnostic.message)}; the effect was not checked (11 §6).` })
				continue
			}
			const [section, name, head, ...rest] = diagnostic.path
			if (section !== 'properties' || name !== EFFECT_PROPERTY_NAME || head !== 'followUp') continue
			const pointer = storedPointer(`${effect.path}/set`, rest)
			if (findings.some(item => item.code === 'expression.composition_invalid' && item.path === pointer && item.message.startsWith(`${diagnostic.code}:`))) continue
			findings.push({ level, code: 'expression.composition_invalid', path: pointer, message: `${diagnostic.code}: ${shownMessage(world, diagnostic.message)} (11 §7.3, 21 §4, D463${diagnostic.code === 'UNIT_MISMATCH' ? ', D359' : ''}).` })
		}
	}
	return findings
}

/** 性質的 `followUp` 寫的、有 `definedBy` 的名詞（D486 (1)：不能寫，B 級）。 */
export function computedFollowUps(world: ExpressionWorld, property: WorldProperty): readonly string[] {
	const followUp = property.element.property.followUp
	return isRecord(followUp) ? Object.keys(followUp).filter(noun => definedByOf(world.noun(noun)?.data) !== undefined) : []
}

/**
 * 集合的 `of` 指到的資源：種類、是否已刪除，名詞時加上型別；不存在（或是內嵌元素的 ID）時 undefined。validate 用衍生索引判斷
 * （`index-contributors.ts`，和名詞型別的 `noun.set_of_*` 同一個判斷），只看幾個資源和整個 Workspace 的驗證結果相同。
 */
export type SetOfTarget = Readonly<{ kind: string; deleted: boolean; type?: unknown }>
export type SetOfTargetLookup = (id: string) => SetOfTarget | undefined

/** 沒有衍生索引時（直接呼叫）：只認得 world 裡的名詞。 */
function worldSetOfTarget(world: ExpressionWorld): SetOfTargetLookup {
	return (id) => {
		const noun = world.noun(id)
		return noun && { kind: 'noun', deleted: noun.deleted, ...(noun.type ? { type: noun.type } : {}) }
	}
}

/**
 * 公式直接寫的集合型別的 `of`（D466）：和名詞型別的 `noun.set_of_*` 同樣的判斷和說明。指到不存在的資源是 `expression.reference_missing`，不是名詞或不是
 * enum 的名詞是 `expression.reference_kind`（error，擋 merge；Rule 已刪除時只警告）；指到已刪除的 enum 名詞是 `expression.reference_deleted`（warning）。
 * 指錯時這個公式不編譯，不另外報值域是空的 `SHAPE_INVALID`。
 */
function inlineSetOfFindings(setOfTarget: SetOfTargetLookup, definition: WorldDefinition, level: (wanted: 'error' | 'warning') => 'error' | 'warning'): readonly ExpressionFinding[] {
	const findings: ExpressionFinding[] = []
	for (const reference of setReferences(definition.element.formula?.type, `${definition.element.path}/type`)) {
		const target = setOfTarget(reference.target)
		const problem = setOfIssue(reference.target, target)
		if (problem) findings.push({ level: level('error'), code: target ? 'expression.reference_kind' : 'expression.reference_missing', path: reference.path, target: reference.target, message: problem })
		else if (target?.deleted) findings.push({ level: 'warning', code: 'expression.reference_deleted', path: reference.path, target: reference.target, message: `of names the enum noun ${reference.target}, which is deleted; the set keeps its values, but restore the noun or point of at a live enum noun (D110, D466).` })
	}
	// 裡面的清單的 ref（D508）：和名詞型別的 `noun.ref_*` 同樣的判斷。
	for (const reference of refReferences(definition.element.formula?.type, `${definition.element.path}/type`)) {
		const target = setOfTarget(reference.target)
		const problem = refIssue(reference.target, target)
		if (problem) findings.push({ level: level('error'), code: target ? 'expression.reference_kind' : 'expression.reference_missing', path: reference.path, target: reference.target, message: problem })
		else if (target?.deleted) findings.push({ level: 'warning', code: 'expression.reference_deleted', path: reference.path, target: reference.target, message: `list names the list noun ${reference.target}, which is deleted; restore it or point the ref at a live list noun (D110, D467).` })
	}
	return findings
}

/** 訊息裡清單的寫法：一筆裡面的是 `名詞.欄位`（`key`，D508），清單公式是它的 `key`；list 名詞寫 ID，和直接讀它時相同。 */
export function listSourceText(world: ExpressionWorld, source: StoredListSource): string {
	if (typeof source === 'string') return source
	if ('formula' in source) return world.keyOf(source.formula) ?? source.formula
	return ['item' in source ? typeof source.item === 'string' ? world.keyOf(source.item) ?? source.item : listSourceText(world, source.item) : world.keyOf(source.noun) ?? source.noun, ...source.follow.map(step => world.fieldOf(step)?.key ?? step)].join('.')
}

/** 一個解析不到的引用的診斷（兩層的引用和種類）；一般規則已經報的（名詞、公式、Predicate 不存在或種類不對）是 undefined。 */
export function problemFinding(world: ExpressionWorld, problem: ClosureProblem, level: 'error' | 'warning'): ExpressionFinding | undefined {
	const reference = problem.reference
	if (reference.kind === 'noun' || reference.kind === 'list' || reference.kind === 'typeNoun') {
		if (problem.reason === 'missing' || problem.reason === 'kind' || problem.reason === 'typeInvalid') return undefined
		const message = problem.reason === 'untyped'
			? `${reference.target} is a noun without a type; a formula or predicate uses only typed nouns (11 §2).${droppedTypeNote(world, reference.target)}`
			: problem.reason === 'tooLarge' ? `The record type is too large once the nouns its fields take their types from are written out: at most ${MAX_RESOLVED_FIELDS} fields, nested at most ${MAX_RECORD_DEPTH} deep, counting the outermost one (11 §2, D498).` : problem.reason === 'computedList' ? `${world.keyOf(reference.target) ?? reference.target} is computed by its definedBy, and a sum, count, forall, exists, unionOver, intersectOver or collect reads only a list that is an input: read the list from the noun its definition takes it from (11 §2, D468, D508).` : reference.kind === 'typeNoun' ? `${reference.target} is a list noun, so this formula gives a list, which always has a value (it can be empty): leave out optional (11 §2).` : problem.reason === 'notList' ? `The list of a sum, or of a followUp map or edit, names ${reference.target}, a noun that is not a list (11 §2).` : `${reference.target} is a list noun; an expression reads its items with sum, count, forall, exists, unionOver, intersectOver or collect, a record field can take it whole, and an effect or a followUp changes it with map or edit, or replaces it with a list formula (11 §2, 21 §2).`
		return { level, code: 'expression.reference_kind', path: reference.path, target: reference.target, message }
	}
	if (reference.kind === 'field' && problem.reason === 'notRef') return { level, code: 'expression.reference_kind', path: reference.path, target: reference.target, message: `follow reads along refs and into records, but ${reference.via && reference.via.length > 0 ? `the field before ${reference.target}` : `the ${reference.base?.kind ?? 'noun'} before ${reference.target}`} is neither (11 §2, D467, D498).` }
	if (reference.kind === 'field' && reference.via) return { level, code: 'expression.reference_missing', path: reference.path, target: reference.target, message: `${reference.target} is not a field of the record it is read from, or of the list that the ref before it points to (D358, D467, D498, 21 §2).` }
	if (reference.kind === 'field') return { level, code: 'expression.reference_missing', path: reference.path, target: reference.target, message: `${reference.target} is not a field of the list ${reference.list ?? (reference.items ? listSourceText(world, reference.items) : '(unknown)')} that this sum, count, forall, exists, unionOver, intersectOver, collect, followUp map or edit reads (D358, D467, 21 §2).` }
	if (reference.kind === 'enumValue') return { level, code: 'expression.reference_missing', path: reference.path, target: reference.target, message: `${reference.target} is not a value of any enum this formula or predicate can read; a value of a decision table output is read only together with { output } of that table (D358, D468, 21 §2).` }
	// Lifecycle 的狀態（D463 (2)）：Lifecycle 不存在、member 路徑解析不到 FSM、`in` 的狀態不在那台 FSM 裡（21 §2 的兩層解析，B 級）。
	if (reference.kind === 'state') {
		if (problem.reason === 'missing') return { level, code: 'expression.reference_missing', path: reference.path, target: reference.target, message: `The state predicate reads the Lifecycle ${reference.target}, which does not exist in this change set, or whose content cannot be read (11 §7.3, D463, D110).` }
		if (problem.reason === 'memberMissing') return { level, code: 'expression.reference_missing', path: reference.path.replace(/\/lifecycleId$/u, '/member'), target: reference.target, message: `The member path of the state predicate does not lead to an FSM of the Lifecycle ${reference.target}: ${problem.detail ?? ''} (11 §7.2, D463).` }
		return { level, code: 'expression.reference_missing', path: reference.path.replace(/\/state\/lifecycleId$/u, '/in'), target: reference.target, message: `in lists ${problem.detail ?? ''}, which ${problem.detail?.includes(',') ? 'are not states' : 'is not a state'} of the FSM the state predicate reads in the Lifecycle ${reference.target} (11 §7.3, D463).` }
	}
	// 決策表的輸出（D468）：不存在、種類不對由一般規則報；輸出的型別解析不到時這裡報。
	if (reference.kind === 'output' && problem.reason === 'untyped') return { level, code: 'expression.reference_kind', path: reference.path, target: reference.target, message: `The decision table output ${reference.target} has no type that resolves, so a formula or predicate cannot read it (11 §8, D468).` }
	return undefined
}

/** 引用的欄位或 enum 值所在的資源已軟刪除：只警告（D58、D110）。同一條 Rule 的公式直接寫的 enum 值不算。 */
function deletedReferenceFindings(world: ExpressionWorld, references: readonly ExpressionReference[], ruleId: string): readonly ExpressionFinding[] {
	const findings: ExpressionFinding[] = []
	for (const reference of references) {
		if (reference.kind === 'field') {
			const step = reference.written ? undefined : referencedField(world, reference)
			const list = typeof step === 'object' && step.field && step.list !== undefined ? world.noun(step.list) : undefined
			if (list?.deleted) findings.push({ level: 'warning', code: 'expression.reference_deleted', path: reference.path, target: reference.target, message: `${reference.target} is a field of the deleted noun ${list.id} (D58, D110).` })
		}
		// 讀已軟刪除的 Lifecycle 的狀態（D463 (2)）：只警告（D58、D110）。
		if (reference.kind === 'state' && world.lifecycle(reference.target)?.deleted) findings.push({ level: 'warning', code: 'expression.reference_deleted', path: reference.path, target: reference.target, message: `The state predicate reads the Lifecycle ${reference.target}, which is deleted (D58, D110).` })
		if (reference.kind === 'enumValue') {
			const value = world.enumValue(reference.target)
			const holderDeleted = value && (value.holder.kind === 'noun' ? world.noun(value.holder.id)?.deleted === true : world.definition(value.holder.id)?.deleted === true)
			if (holderDeleted && !(value.holder.kind === 'formula' && world.definition(value.holder.id)?.rule === ruleId)) findings.push({ level: 'warning', code: 'expression.reference_deleted', path: reference.path, target: reference.target, message: `${reference.target} is a value of an enum in a deleted resource (D58, D110).` })
		}
	}
	return findings
}

// ---- invariant 錨點的 assume（W-03g2，D368）----

/** 錨點的 `assume` 在編譯後的定義裡的名稱。ID 衍生的名稱是 `x` 加 32 個十六進位字元，所以不會撞名；名稱固定，編譯結果才不隨錨點的位置變。 */
export const ANCHOR_ASSUME_NAME = 'anchorAssume'

/**
 * 一筆 invariant 錨點的 `assume` 和它連到的 Predicate 一起編譯（11 §6「抽樣和 `assume`」〔共識：D368〕）：
 * - `findings`：`assume` 自己的問題，位置在 `at`（`/anchors/<位置>/assume`）底下。兩層的引用和種類、和 Predicate 的閉包組合起來的錯誤
 *   （`expression.composition_invalid`，error，擋 merge）、超過編譯上限（`expression.limit`，檢查沒有完成）。Predicate 那一邊的問題由持有它的 Rule 報。
 *   Rule 實際上已刪除時 error 降成 warning（D257）。
 * - `handle`：兩邊都編譯得過時的定義；`assume` 的名稱是 {@link ANCHOR_ASSUME_NAME}。
 * `predicate` 要是現存的 Predicate（不是的話由錨點的兩層解析報，這裡回空的結果）。
 */
export function compileAnchorAssume(world: ExpressionWorld, ruleId: string, predicate: string, assume: unknown, at: string, limits?: CompileLimits): Readonly<{ findings: readonly ExpressionFinding[]; handle?: ValidatedExpressionDefinition; definition?: ExpressionDefinition }> {
	if (world.definition(predicate)?.kind !== 'predicate') return { findings: [] }
	const level = world.ruleDeleted(ruleId) ? 'warning' as const : 'error' as const
	const references = storedPredicateReferences(assume, at, predicate)
	const closure = closureOf(world, [predicate], references)
	const own = closure.problems.filter(problem => references.includes(problem.reference))
	const findings: ExpressionFinding[] = [...own.flatMap(problem => problemFinding(world, problem, level) ?? []), ...deletedReferenceFindings(world, references, ruleId)]
	if (closure.problems.length > 0) return { findings }
	const compiled = compileDefinitions(world, closure, limits, { predicates: { [ANCHOR_ASSUME_NAME]: assume } })
	for (const diagnostic of compiled.result.diagnostics) {
		if (diagnostic.severity === 'incomplete') {
			if (!findings.some(item => item.code === 'expression.limit')) findings.push({ level: 'advisory', kind: 'checkIncomplete', code: 'expression.limit', path: at, message: `${diagnostic.code}: ${shownMessage(world, diagnostic.message)}; the assume was not checked (11 §6).` })
			continue
		}
		const [section, name, head, ...rest] = diagnostic.path
		if (section !== 'predicates' || name !== ANCHOR_ASSUME_NAME) continue
		const pointer = (head === 'predicate' || head === undefined ? rest : [head, ...rest]).reduce<string>((pointerAt, segment) => jsonPointer(pointerAt, segment), at)
		if (findings.some(item => item.code === 'expression.composition_invalid' && item.path === pointer && item.message.startsWith(`${diagnostic.code}:`))) continue
		findings.push({ level, code: 'expression.composition_invalid', path: pointer, message: `${diagnostic.code}: ${shownMessage(world, diagnostic.message)} (21 §4, D110${diagnostic.code === 'UNIT_MISMATCH' ? ', D359' : ''}).` })
	}
	return compiled.result.valid ? { findings, handle: compiled.result.data, definition: compiled.definition } : { findings }
}

// ---- 試算 ----

/** 一個值的寫法，和試算的輸入相同：數值、時間、文字是字串，enum 是傳輸值，集合是傳輸值的陣列；`record` 以欄位的 `key` 為 key，沒有值的欄位不列（D498 (3)），裡面的清單是每一筆的陣列（D508）。 */
export type EvaluationPlainValue = string | boolean | readonly EvaluationPlainValue[] | Readonly<{ [field: string]: EvaluationPlainValue }>

/** 試算的一個結果：公式的值（數值是十進位字串；帶幣別、正規的單位字串，D367）或 Predicate 的真假，或求不出值的原因。 */
export type EvaluationValue =
	/** `type` 是 `absent`、`value` 是 null 時沒有值（`optional` 的公式，D498 (1)）。 */
	| Readonly<{ status: 'value'; type: string; value: EvaluationPlainValue | null; currency?: string; unit?: string }>
	| Readonly<{ status: 'failed'; code: string; message: string; definition?: string }>

/** 求值實際讀到的：定義、這一列給值的名詞，或決策表的輸出（ID；由定義算出的名詞是它的定義或輸出）。 */
export type ReadTarget = Readonly<{ kind: 'definition' | 'noun' | 'output'; id: string }>

/** 一次求值裡，`from` 這個定義的本體實際讀到 `to` 的值（`bedrock/expression` 的 `reads`，`if` 沒走到的一邊不算）。 */
export type EvaluationRead = Readonly<{ from: string; to: ReadTarget }>

export type EvaluationOutcome =
	| Readonly<{ ok: true; results: ReadonlyMap<string, EvaluationValue>; comparisons?: readonly Readonly<{ definition: string; rule: string; path: string; operator: string; left: string | boolean; right: string | boolean; result: boolean; item?: number }>[]; reads?: readonly EvaluationRead[] }>
	| Readonly<{ ok: false; diagnostics: readonly Diagnostic[] }>

/**
 * 試算（D328 第 3 點）：對一組名詞的值算公式和 Predicate，不寫入。`inputs` 以名詞 ID 為 key，值照由名詞產生的 JSON Schema 寫（數值是
 * 十進位字串、list 的欄位用 `key`、enum 用傳輸值，D333、D358）；結果以定義 ID 為 key。閉包有解析不到的引用、或定義本身有錯時回傳診斷。
 */
export function evaluateDefinitions(world: ExpressionWorld, ids: readonly string[], inputs: Readonly<Record<string, unknown>>, options: Readonly<{ comparisons?: boolean; limits?: CompileLimits }> = {}): EvaluationOutcome {
	const prepared = prepareEvaluation(world, ids, options)
	return prepared.ok ? prepared.evaluate(inputs) : prepared
}

/**
 * 編譯一次、對很多組輸入求值（例子表的每一列，W-03f）：{@link evaluateDefinitions} 拆成編譯和求值兩步，結果相同。`nouns` 是閉包讀值的名詞（求值要給的
 * 輸入；只當公式型別的名詞不在裡面，D468）。求值時的 `sourceOnly` 是輸入照操作後的值給、但只屬於操作前的名詞：不檢查它們的 ref 指不指得到。閉包有解析不到的引用、或定義本身有錯時回傳診斷。編譯不記求值結果，記在呼叫端的 {@link EvaluationMemo}。
 */
export type PreparedEvaluation =
	| Readonly<{ ok: true; nouns: ReadonlySet<string>; outputs: ReadonlySet<string>; states: ReadonlyMap<string, StateVariable>; evaluate: (inputs: Readonly<Record<string, unknown>>, sourceOnly?: readonly string[]) => EvaluationOutcome }>
	| Readonly<{ ok: false; diagnostics: readonly Diagnostic[] }>

/** 求值讀到的東西的 ID；讀隱藏公式（{@link derivedPredicateName}）就是讀它換成的 Predicate。Lifecycle 的狀態不列。 */
function readTarget(closure: Closure, { kind, name }: ExpressionReadTarget): ReadTarget | undefined {
	const hidden = derivedPredicateNoun(name)
	const id = hidden === undefined ? lifecycleElementIdOfName(name) : closure.substituted.get(hidden)?.target
	if (id === undefined) return undefined
	if (kind !== 'noun') return { kind: 'definition', id }
	return closure.outputs.has(id) ? { kind: 'output', id } : closure.nouns.has(id) ? { kind: 'noun', id } : undefined
}

/** 第一次用原本的求值器，第二次起用編譯過的（結果完全相同）：只求一次的不必花時間編譯。 */
function repeatedly<T>(once: (inputs: unknown) => T, compile: () => (inputs: unknown) => T): (inputs: unknown) => T {
	let run: ((inputs: unknown) => T) | undefined
	return (inputs) => {
		if (run) return run(inputs)
		run = (next) => {
			run = compile()
			return run(next)
		}
		return once(inputs)
	}
}

export function prepareEvaluation(world: ExpressionWorld, ids: readonly string[], options: Readonly<{ comparisons?: boolean; reads?: boolean; limits?: CompileLimits; replace?: CompiledReplacement }> = {}): PreparedEvaluation {
	const closure = closureOf(world, ids)
	if (closure.problems.length > 0) return { ok: false, diagnostics: closure.problems.map(problem => ({ code: 'expression.reference_unresolved', path: problem.reference.path, message: problem.reason === 'typeInvalid' ? `The type of the formula ${world.keyOf(problem.reference.target) ?? problem.reference.target} is not valid (validate says why); fix it before evaluating.` : `The ${problem.reference.kind} reference ${problem.reference.target} in ${problem.reference.definition} does not resolve (${problem.reason}); fix it before evaluating.` })) }
	const compiled = compileDefinitions(world, closure, options.limits, options.replace ? { replace: options.replace } : {})
	if (!compiled.result.valid) return { ok: false, diagnostics: compiled.result.diagnostics.map(diagnostic => ({ code: `expression.${diagnostic.code.toLowerCase()}`, path: compiled.locate(diagnostic.path)?.pointer ?? '', message: shownMessage(world, diagnostic.message) })) }
	const data = compiled.result.data
	const formulas = ids.filter(id => world.definition(id)?.kind === 'formula').map(lifecycleCompiledName)
	const predicates = ids.filter(id => world.definition(id)?.kind === 'predicate').map(lifecycleCompiledName)
	const repeated = new Map<string, (inputs: unknown) => ExpressionEvaluationResult>()
	/** 不記過程的求值；`sourceOnly` 不同的各編譯一份。 */
	const plain = (converted: Readonly<Record<string, unknown>>, before: readonly string[]): ExpressionEvaluationResult => {
		const key = JSON.stringify(before)
		let run = repeated.get(key)
		if (!run) {
			const request = { formulas, predicates, ...(before.length === 0 ? {} : { sourceOnly: before }) }
			repeated.set(key, run = repeatedly(given => evaluateExpression(data, given, request), () => compileExpressionEvaluation(data, request)))
		}
		return run(converted)
	}
	const evaluate = (inputs: Readonly<Record<string, unknown>>, sourceOnly: readonly string[] = []): EvaluationOutcome => {
		const { converted, issues } = convertInputs(world, closure, inputs)
		if (issues.length > 0) return { ok: false, diagnostics: issues }
		const before = sourceOnly.map(lifecycleCompiledName).filter(name => Object.hasOwn(compiled.definition.nouns, name))
		const evaluated = !options.comparisons && !options.reads ? plain(converted, before) : evaluateExpression(data, converted, { formulas, predicates, ...(before.length === 0 ? {} : { sourceOnly: before }), ...(options.comparisons ? { comparisons: true } : {}), ...(options.reads ? { reads: true } : {}) })
		if (!evaluated.success) return { ok: false, diagnostics: evaluated.diagnostics.map(diagnostic => inputDiagnostic(world, diagnostic, closure.states)) }
		const results = new Map<string, EvaluationValue>()
		for (const [name, item] of Object.entries(evaluated.formulas)) {
			const id = lifecycleElementIdOfName(name)!
			const type = formulaValueType(world, world.definition(id)!.element.formula!)!
			if (item.status === 'failed') results.set(id, failedValue(world, item.diagnostic))
			else results.set(id, outputValue(world, type, item.value))
		}
		for (const [name, item] of Object.entries(evaluated.predicates)) {
			const id = lifecycleElementIdOfName(name)!
			results.set(id, item.status === 'failed' ? failedValue(world, item.diagnostic) : { status: 'value', type: 'boolean', value: item.value })
		}
		const comparisons = options.comparisons ? (evaluated.comparisons ?? []).map((record: ExpressionComparisonRecord) => {
			const place = compiled.locate(record.path)
			return { definition: place?.definition ?? '', rule: place?.id ?? '', path: place?.pointer ?? '', operator: record.operator, left: enumBack(world, record.left), right: enumBack(world, record.right), result: record.result, ...(record.item === undefined ? {} : { item: record.item }) }
		}) : undefined
		const reads = options.reads
			? (evaluated.reads ?? []).flatMap((record) => {
					// 隱藏公式（{@link derivedPredicateName}）：讀它就是讀它換成的 Predicate；它自己讀 Predicate 的那一筆不列。
					if (derivedPredicateNoun(record.from.name) !== undefined) return []
					const to = readTarget(closure, record.to)
					const from = lifecycleElementIdOfName(record.from.name)
					return from === undefined || to === undefined ? [] : [{ from, to }]
				})
			: undefined
		return { ok: true, results, ...(comparisons ? { comparisons } : {}), ...(reads ? { reads } : {}) }
	}
	return { ok: true, nouns: new Set([...closure.nouns].filter(id => !closure.typeOnly.has(id))), outputs: closure.outputs, states: closure.states, evaluate }
}

/** 不屬於任何 Rule 的一個條件（存放格式的 Predicate，例如一個定義裡的一個比較）在編譯後的定義裡的名稱；和 {@link ANCHOR_ASSUME_NAME} 一樣不會和 ID 衍生的名稱撞名。 */
const LOOSE_CONDITION_NAME = 'looseCondition'

/**
 * 只看 Lifecycle 狀態的一個條件（不屬於任何定義）：編譯一次，之後給狀態（{@link stateInputKey} → 狀態的元素 ID）求值。讀到名詞或決策表的輸出、編譯不過時是 undefined；
 * 求不出值（例如除以零）時 `evaluate` 回 `failed`，輸入不對時是 undefined。
 */
export function prepareStateCondition(world: ExpressionWorld, condition: unknown): Readonly<{ states: ReadonlyMap<string, StateVariable>; evaluate: (inputs: Readonly<Record<string, unknown>>) => boolean | 'failed' | undefined }> | undefined {
	const closure = closureOf(world, [], storedPredicateReferences(condition, '', ''))
	if (closure.problems.length > 0 || closure.outputs.size > 0 || [...closure.nouns].some(id => !closure.typeOnly.has(id))) return undefined
	const compiled = compileDefinitions(world, closure, undefined, { predicates: { [LOOSE_CONDITION_NAME]: condition } })
	if (!compiled.result.valid) return undefined
	const { data } = compiled.result
	return { states: closure.states, evaluate: (inputs) => {
		const { converted, issues } = convertInputs(world, closure, inputs)
		if (issues.length > 0) return undefined
		const evaluated = evaluateExpression(data, converted, { formulas: [], predicates: [LOOSE_CONDITION_NAME] })
		const result = evaluated.success ? evaluated.predicates[LOOSE_CONDITION_NAME] : undefined
		return result?.status === 'value' ? result.value : result?.status === 'failed' ? 'failed' : undefined
	} }
}

/**
 * 一次計算（一次 validate、一次覆蓋）記下的求值結果：求值是輸入的純函式，同一份編譯遇到同一組輸入時直接用（每份編譯最多 {@link EVALUATION_MEMO_MAX} 組）。
 * 例子表的列大多只差在定義沒讀的欄位，一個 Predicate 讀的名詞的組合遠比列少；結果的合成（D463 (3)）每一列都要算全部錨點的 Predicate，靠這個不重算。
 * 只活在那一次計算（呼叫端持有，算完就丟）：編譯可以跟著索引共用，記下的結果不跟著索引留在快取裡（PR #296 review）。
 */
export type EvaluationMemo = WeakMap<PreparedEvaluation, Map<string, EvaluationOutcome>>

export function createEvaluationMemo(): EvaluationMemo {
	return new WeakMap()
}

/** 用 `memo` 記下的結果求值（{@link EvaluationMemo}）；`sourceOnly` 見 {@link prepareEvaluation}。 */
export function evaluateMemoized(memo: EvaluationMemo, prepared: Extract<PreparedEvaluation, { ok: true }>, inputs: Readonly<Record<string, unknown>>, sourceOnly: readonly string[] = []): EvaluationOutcome {
	let entries = memo.get(prepared)
	if (!entries) memo.set(prepared, entries = new Map())
	const key = `${sourceOnly.length === 0 ? '' : JSON.stringify(sourceOnly)}${memoKey(inputs)}`
	let found = entries.get(key)
	if (!found) {
		found = prepared.evaluate(inputs, sourceOnly)
		if (entries.size < EVALUATION_MEMO_MAX) entries.set(key, found)
	}
	return found
}

/** 一份編譯在一份 {@link EvaluationMemo} 裡最多記幾組輸入的求值結果。 */
const EVALUATION_MEMO_MAX = 1024

/** 一組求值輸入的 key：照 key 排序，沒有值（`undefined`）和沒給分開。 */
function memoKey(inputs: Readonly<Record<string, unknown>>): string {
	return JSON.stringify(Object.keys(inputs).sort().map(name => [name, inputs[name] === undefined ? 0 : 1, inputs[name] ?? null]))
}

/** 求值的輸入（以名詞、輸出 ID 或 {@link stateInputKey} 為 key，照 JSON Schema 寫）換成編譯後的名稱（{@link prepareEvaluation}、{@link prepareEffect} 共用）。 */
function convertInputs(world: ExpressionWorld, closure: Closure, inputs: Readonly<Record<string, unknown>>): Readonly<{ converted: Record<string, unknown>; issues: readonly Diagnostic[] }> {
	const issues: Diagnostic[] = []
	const converted: Record<string, unknown> = {}
	for (const [nounId, value] of Object.entries(inputs)) {
		// Lifecycle 的狀態（D463 (2)）：key 是 {@link stateInputKey}，值是狀態的元素 ID。
		const state = closure.states.get(nounId)
		if (state) {
			converted[state.name] = typeof value === 'string' && state.states.includes(value) ? lifecycleCompiledName(value) : value
			continue
		}
		// 決策表的輸出（D468）：值照輸出的型別寫，由呼叫端照決策算好給。
		const output = closure.outputs.has(nounId) ? worldOutputs(world).get(nounId) : undefined
		if (output?.type) {
			converted[lifecycleCompiledName(nounId)] = inputValue(world, output.type, value)
			continue
		}
		const noun = world.noun(nounId)
		// 只當型別讀的名詞（`{ noun }` 型別，D485）和被代換的名詞（D468）一樣不是輸入。
		if (!noun?.type || !closure.nouns.has(nounId) || closure.typeOnly.has(nounId)) {
			issues.push({ code: 'expression.input_unexpected', path: `/${nounId}`, message: `${nounId} is not a noun these formulas and predicates read.` })
			continue
		}
		converted[lifecycleCompiledName(nounId)] = inputValue(world, noun.type, value)
	}
	return { converted, issues }
}

/** 套用一筆效果時算到的：每個名詞的值、另外給的條件（`holds`）實際讀到的（直接或經過別的定義），和算到的比較跟兩邊的值（直接寫在效果裡的不屬於任何定義，不列）。 */
export type EffectTrace = Readonly<{
	reads: ReadonlyMap<string, readonly ReadTarget[]>
	holds: readonly ReadTarget[]
	comparisons: readonly Readonly<{ definition: string; path: string; item?: number; left: string | boolean; right: string | boolean }>[]
}>

/**
 * 一筆效果（`expression.effects`，D463）套在一組操作前的值上的結果（例子表的 after，建模擴充第 5 步，D464 (1)）：`applied` 是 `set` 改的名詞算出的操作後的值
 * （以名詞 ID 為 key，照 JSON Schema 寫：list 的欄位寫 `key`、enum 寫傳輸值），`holds` 是另外給的條件成不成立（{@link prepareEffect}）；`discarded` 是算出的值超出名詞的範圍或不符合參照完整性（`dangling`：有 ref 指不到任何一筆）；`failed` 是求不出
 * （例如除以 0、超過求值的上限，`incomplete`）；`missing` 是缺的輸入。`trace` 是算到了什麼（{@link EffectTrace}），只在 `record` 時有；`discarded`、`failed` 的只有算到那裡為止的，輸入就不對時沒有。
 */
export type EffectApplication =
	| Readonly<{ status: 'applied'; values: ReadonlyMap<string, unknown>; holds: boolean; trace?: EffectTrace }>
	| Readonly<{ status: 'discarded'; message: string; dangling?: true; trace?: EffectTrace }>
	| Readonly<{ status: 'failed'; message: string; incomplete?: true; trace?: EffectTrace }>
	| Readonly<{ status: 'missing'; nouns: readonly string[] }>

/**
 * 編譯一筆效果一次、對很多組輸入套用（例子表的每一列）：和 `effectCompositionFindings` 一樣包成只有 `followUp` 的性質，用 `bedrock/expression` 的
 * `evaluateExpressionProperty` 算第二組輸入（不改 bedrock；list 名詞的 `map` 每一筆各自算）。`set` 寫了有 `definedBy` 的名詞、引用解析不到或編譯不過時回傳原因。
 *
 * `holds` 是另外要問的條件（讀操作前的值）。`given` 是 `effect` 沒有讀、但有給值就要一起看的名詞：它們的 ref 指到 `effect` 改的清單時，被移除的那一筆才看得出來（設計 docs/rfc/research/logic-extension.md §4.2）。
 * `sourceOnly` 是只屬於這一次呼叫的參數（{@link callOnly}）：操作後不看它們的 ref 指不指得到。`record` 時結果另外帶 `trace`。
 */
export type PreparedEffect =
	| Readonly<{ ok: true; nouns: ReadonlySet<string>; outputs: ReadonlySet<string>; states: ReadonlyMap<string, StateVariable>; sets: readonly string[]; apply: (inputs: Readonly<Record<string, unknown>>) => EffectApplication }>
	| Readonly<{ ok: false; reason: string; incomplete?: true }>

export function prepareEffect(world: ExpressionWorld, effect: RuleEffect, limits?: CompileLimits, { holds, given = [], sourceOnly = [], record = false }: Readonly<{ holds?: unknown; given?: readonly string[]; sourceOnly?: readonly string[]; record?: boolean }> = {}): PreparedEffect {
	const references = [...effectReferences(effect)]
	if (holds !== undefined) walkPredicate(holds, '/holds', { definition: effect.outcome, references })
	const closure = closureOf(world, [], [...references, ...given.map((target): ExpressionReference => ({ path: '/given', kind: 'noun', target, definition: effect.outcome, whole: true }))])
	if (closure.problems.length > 0) return { ok: false, reason: `it cannot be read (${closure.problems.map(problem => problem.reason === 'typeInvalid' ? `the type of the formula ${world.keyOf(problem.reference.target) ?? problem.reference.target} is not valid` : `the reference ${problem.reference.target} does not resolve: ${problem.reason}`).join('; ')}); validate reports it` }
	const sets = Object.keys(effect.set)
	if (sets.some(noun => definedByOf(world.noun(noun)?.data) !== undefined)) return { ok: false, reason: 'it sets a noun computed by its definedBy (effect.set_computed); validate reports it' }
	const compiled = compileDefinitions(world, closure, limits, { properties: { [EFFECT_PROPERTY_NAME]: { ...(sets.length === 0 ? {} : { followUp: effect.set, sourceOnly }), holds: holds ?? EFFECT_HOLDS } } })
	if (!compiled.result.valid) {
		const incomplete = compiled.result.diagnostics.some(diagnostic => diagnostic.severity === 'incomplete')
		return { ok: false, reason: `it does not compile (${compiled.result.diagnostics.map(diagnostic => shownMessage(world, diagnostic.message)).join('; ')})${incomplete ? '' : '; validate reports why'}`, ...(incomplete ? { incomplete: true as const } : {}) }
	}
	const handle = compiled.result.data
	// 只被 `set` 寫、沒被讀的純量名詞不是輸入（D463 (1)：`set` 給的是操作後的值）；例子表只要給 `effect` 真的讀的名詞（`map` 的 list 要讀它的項目）。
	const written = new Set(sets.map(noun => jsonPointer(`${effect.path}/set`, noun)))
	const reads = closureOf(world, [], references.filter(reference => !(reference.kind === 'noun' && written.has(reference.path))))
	const nouns = new Set([...reads.nouns].filter(id => !reads.typeOnly.has(id)))
	// 整份換掉、沒有讀的清單：別的輸入有 ref 指到它時要給操作前的值，佔位的空清單會讓那些 ref 指不到。
	for (const noun of sets) if (world.noun(noun)?.type?.type === 'list' && [...nouns, ...given].some(other => other !== noun && refReferences(world.noun(other)?.type).some(reference => reference.target === noun))) nouns.add(noun)
	// bedrock 的 `followUp` 要每個改到的名詞都有操作前的值：只寫不讀的名詞（純量，或整份換掉的 list）給一個型別裡的佔位值，算出的值和它無關（不改 bedrock）。
	const placeholders: Record<string, unknown> = {}
	for (const noun of sets) {
		if (nouns.has(noun)) continue
		const type = compiled.definition.nouns?.[lifecycleCompiledName(noun)]?.type
		if (type) placeholders[lifecycleCompiledName(noun)] = placeholderOf(type)
	}
	const recorded = record ? { comparisons: true, reads: true } : {}
	const evaluateEffect = (given: unknown): ExpressionPropertyEvaluation => evaluateExpressionProperty(handle, EFFECT_PROPERTY_NAME, given, recorded)
	const evaluate = record ? evaluateEffect : repeatedly(evaluateEffect, () => compileExpressionProperty(handle, EFFECT_PROPERTY_NAME))
	const apply = (inputs: Readonly<Record<string, unknown>>): EffectApplication => {
		const { converted, issues } = convertInputs(world, closure, inputs)
		if (issues.length > 0) return { status: 'failed', message: issues.map(issue => issue.message).join('; ') }
		const result = evaluate({ ...placeholders, ...converted })
		if (!result.success) {
			const missing = result.diagnostics.filter(diagnostic => diagnostic.code === 'INPUT_MISSING').flatMap(diagnostic => typeof diagnostic.path[0] === 'string' ? [lifecycleElementIdOfName(diagnostic.path[0]) ?? diagnostic.path[0]] : [])
			if (missing.length > 0) return { status: 'missing', nouns: missing }
			return { status: 'failed', message: result.diagnostics.map(diagnostic => inputDiagnostic(world, diagnostic, closure.states).message).join('; '), ...(result.diagnostics.some(diagnostic => diagnostic.severity === 'incomplete' || diagnostic.code === 'EVALUATION_LIMIT') ? { incomplete: true as const } : {}) }
		}
		const targetsRead = (reads: readonly ExpressionReadTarget[] = []): readonly ReadTarget[] => reads.flatMap(read => readTarget(closure, read) ?? [])
		const trace: Readonly<{ trace?: EffectTrace }> = record
			? { trace: {
					reads: new Map(sets.map(noun => [noun, targetsRead(result.reads?.[lifecycleCompiledName(noun)])])),
					holds: targetsRead(result.holdsReads),
					comparisons: (result.comparisons ?? []).flatMap((comparison) => {
						const place = compiled.locate(comparison.path)
						return place?.definition === undefined || place.pointer === undefined
							? []
							: [{ definition: place.definition, path: place.pointer, ...(comparison.item === undefined ? {} : { item: comparison.item }), left: enumBack(world, comparison.left), right: enumBack(world, comparison.right) }]
					}),
				} }
			: {}
		if (result.outcome === 'discarded') return { status: 'discarded', message: shownMessage(world, result.diagnostic.message), ...(result.diagnostic.code === 'INPUT_INVALID' ? { dangling: true as const } : {}), ...trace }
		if (result.outcome === 'failed') return { status: 'failed', message: `${result.diagnostic.code}: ${shownMessage(world, result.diagnostic.message)}`, ...(result.diagnostic.code === 'EVALUATION_LIMIT' ? { incomplete: true as const } : {}), ...trace }
		const after = result.followUp ? inputsBack(world, result.followUp) : {}
		return { status: 'applied', values: new Map(sets.map(noun => [noun, after[noun]])), holds: result.outcome === 'holds', ...trace }
	}
	return { ok: true, nouns, outputs: closure.outputs, states: closure.states, sets, apply }
}

/** 符合樣式的最短的文字（D497）；型別通過檢查，`maxLength` 一定放得下。 */
function shortestMatch(pattern: string): string {
	const described = describeExpressionPattern(pattern)
	return described.valid ? described.matching[0] ?? '' : ''
}

/** 一個純量或 `record` 型別裡的一個值（bedrock 的輸入寫法）：`effect` 只寫不讀的名詞的佔位值。 */
function placeholderOf(type: ExpressionNoun['type'] | ExpressionRecordType['fields'][string]): unknown {
	switch (type.type) {
		case 'boolean': return false
		case 'enum': return type.values[0]
		case 'text': return type.pattern === undefined ? '' : shortestMatch(type.pattern)
		case 'set': return []
		case 'duration': return type.min ?? type.max ?? 'PT0S'
		case 'instant': return type.min ?? type.max ?? '1970-01-01T00:00:00Z'
		case 'list': return []
		// 名詞或公式的 `record` 裡沒有 ref。
		case 'ref': return undefined
		case 'record': {
			// 有 `onlyIf` 的欄位（D509）：看的欄位的佔位值是那幾個值之一時才給。
			const given = (name: string): boolean => {
				const field = type.fields[name]!
				if (field.optional) return false
				return Object.entries(field.onlyIf ?? {}).every(([key, values]) => given(key) && values.includes(String(placeholderOf(type.fields[key]!))))
			}
			return Object.fromEntries(Object.keys(type.fields).filter(given).map(name => [name, placeholderOf(type.fields[name]!)]))
		}
		default: return type.min ?? type.max ?? '0'
	}
}

/** bedrock 的輸入（ID 衍生的名稱）換回試算輸入的寫法：名詞 ID 為 key，list 的欄位用 `key`，enum 用傳輸值。 */
export function inputsBack(world: ExpressionWorld, inputs: ExpressionInputs): Readonly<Record<string, unknown>> {
	const out: Record<string, unknown> = {}
	for (const [name, value] of Object.entries(inputs)) {
		const id = lifecycleElementIdOfName(name)
		const type = id === undefined ? undefined : world.noun(id)?.type
		out[id ?? name] = type ? valueBack(world, type, value) : value
	}
	return out
}

/** 集合的值是 enum 的值時的那些值；文字、整數的集合是 undefined（{@link setElementType}）。 */
function setEnumValues(world: ExpressionWorld, type: StoredSetType): readonly Readonly<{ id: string; value: string }>[] | undefined {
	const element = setElementType(type, world.universe, world.lists)
	return element?.type === 'enum' ? element.values : undefined
}

/** 一個 bedrock 的值換回傳輸值（{@link inputsBack} 的一格）。 */
export function valueBack(world: ExpressionWorld, type: StoredNounType, value: unknown): unknown {
	const scalar = (raw: unknown, scalarType: StoredScalarType): unknown => {
		// 集合（D466）：ID 衍生的名稱換回 enum 的傳輸值；文字、整數照原樣（補格式組 2d）。
		if (scalarType.type === 'set' && Array.isArray(raw)) {
			const values = setEnumValues(world, scalarType)
			return values ? raw.map(item => values.find(candidate => lifecycleCompiledName(candidate.id) === item)?.value ?? item) : raw
		}
		if (scalarType.type !== 'enum' || typeof raw !== 'string') return raw
		return scalarType.values.find(item => lifecycleCompiledName(item.id) === raw)?.value ?? raw
	}
	return mapTypedValue(value, type, world.lists, { field: (name, fields) => fields.find(candidate => lifecycleCompiledName(candidate.id) === name), name: field => field.key, scalar })
}

/** {@link inputsBack} 反過來：換回 ID 衍生的名稱，拿到另一份內容上求值（`replay.ts`）時不受改 `key` 影響。名詞以外的（輸出、狀態）值本來就沒有換。 */
export function inputsAgain(world: ExpressionWorld, inputs: Readonly<Record<string, unknown>>): ExpressionInputs {
	return Object.fromEntries(Object.entries(inputs).map(([id, value]) => {
		const type = world.noun(id)?.type
		return [isUuidV7(id) ? lifecycleCompiledName(id) : id, type ? inputValue(world, type, value) : value]
	})) as ExpressionInputs
}

/** 只留這份定義宣告的名詞和欄位：輸入來自另一份內容時，那裡可能多了幾個。少的不補。 */
export function declaredInputs({ nouns }: ExpressionDefinition, inputs: ExpressionInputs): ExpressionInputs {
	const kept = (type: unknown, value: unknown): unknown => {
		if (!isRecord(type) || !isRecord(type.fields)) return value
		const { fields } = type
		const item = (entry: unknown) => isRecord(entry) ? Object.fromEntries(Object.entries(entry).filter(([name]) => Object.hasOwn(fields, name)).map(([name, inner]) => [name, kept(fields[name], inner)])) : entry
		return Array.isArray(value) ? value.map(item) : item(value)
	}
	return Object.fromEntries(Object.entries(inputs).filter(([name]) => Object.hasOwn(nouns, name)).map(([name, value]) => [name, kept(nouns[name]!.type, value)])) as ExpressionInputs
}

/**
 * 求不出值的一項（W-03g1）：`definition` 是診斷位置指到的公式或 Predicate（`['formulas', <名稱>]`）。依賴的公式超出宣告範圍時，失敗的是求值的那一項，矛盾所在的
 * 卻是那個依賴的公式（D314），一致性檢查照它歸屬矛盾，不論從哪一項發現（11 §6〔共識：D355〕第 3 點）。
 */
function failedValue(world: ExpressionWorld, diagnostic: ExpressionDiagnostic): Extract<EvaluationValue, { status: 'failed' }> {
	const [section, name] = diagnostic.path
	const definition = (section === 'formulas' || section === 'predicates') && typeof name === 'string' ? lifecycleElementIdOfName(name) : undefined
	return { status: 'failed', code: diagnostic.code, message: shownMessage(world, diagnostic.message), ...(definition === undefined ? {} : { definition }) }
}

/** 一組名詞的值（以名詞 ID 為 key，照名詞的 JSON Schema 寫）換成編譯後的輸入：只留 `nouns` 裡有型別的名詞。 */
export function compiledInputs(world: ExpressionWorld, nouns: ReadonlySet<string>, values: ReadonlyMap<string, unknown>): Record<string, unknown> {
	const inputs: Record<string, unknown> = {}
	for (const [nounId, value] of values) {
		const type = world.noun(nounId)?.type
		if (type && nouns.has(nounId) && value !== undefined) inputs[lifecycleCompiledName(nounId)] = inputValue(world, type, value)
	}
	return inputs
}

/** 輸入的值換成編譯後的寫法：list 和 `record` 的欄位 `key` 換成欄位 ID 衍生的名稱，enum 的傳輸值換成 enum 值 ID 衍生的名稱；其他照原樣交給 bedrock 檢查。 */
function inputValue(world: ExpressionWorld, type: StoredNounType, value: unknown): unknown {
	const transport = (values: readonly Readonly<{ id: string; value: string }>[], raw: unknown): unknown => {
		if (typeof raw !== 'string') return raw
		const found = values.find(item => item.value === raw)
		return found ? lifecycleCompiledName(found.id) : raw
	}
	const scalar = (raw: unknown, scalarType: StoredScalarType): unknown => {
		if (scalarType.type === 'enum') return transport(scalarType.values, raw)
		// 集合（D466）：陣列裡的每個傳輸值換成那個 enum 的值；文字、整數照原樣（補格式組 2d）。
		if (scalarType.type === 'set' && Array.isArray(raw)) {
			const values = setEnumValues(world, scalarType)
			return values ? raw.map(item => transport(values, item)) : raw
		}
		return raw
	}
	return mapTypedValue(value, type, world.lists, { field: (key, fields) => fields.find(candidate => candidate.key === key), name: field => lifecycleCompiledName(field.id), scalar })
}

/** bedrock 的輸入診斷換回名詞 ID 和欄位的 `key`。 */
function inputDiagnostic(world: ExpressionWorld, diagnostic: ExpressionDiagnostic, states: ReadonlyMap<string, StateVariable>): Diagnostic {
	const [name, ...rest] = diagnostic.path
	// Lifecycle 狀態（D463 (2)）：不露出編譯後的內部名稱，寫 Lifecycle 的 key（和決策表的 Lifecycle 欄同一種顯示名稱）和 {@link stateInputKey}。位置是
	// `/states/<名稱>`；閉包裡另一個狀態變數的顯示名稱相同（ASCII 小寫比對）時名稱分不出來，位置改寫 {@link stateInputKey}。
	const state = typeof name === 'string' ? [...states.values()].find(variable => variable.name === name) : undefined
	if (state) {
		const display = stateDisplay(world, state)
		const shared = [...states.values()].some(other => other !== state && nameMatch(stateDisplay(world, other)) === nameMatch(display))
		const message = diagnostic.code === 'INPUT_MISSING'
			? `Missing the state of the Lifecycle ${display} (${state.input}): give it in states, keyed by ${shared ? state.input : `${display} like a decision table's Lifecycle column, or by ${state.input}`}${shared ? ` (another Lifecycle state these read is also named ${display})` : ''}, as a state key.`
			: diagnostic.message.replaceAll(state.name, `${display} (${state.input})`)
		return { code: `expression.${diagnostic.code.toLowerCase()}`, path: jsonPointer('/states', shared ? state.input : display), message: enumMessage(world, compiledNamesToIds(message)) }
	}
	const nounId = typeof name === 'string' ? lifecycleElementIdOfName(name) : undefined
	const noun = nounId ? world.noun(nounId) : undefined
	const fields = typeFieldsDeep(noun?.type)
	const segments = rest.map((segment) => {
		const fieldId = typeof segment === 'string' ? lifecycleElementIdOfName(segment) : undefined
		return fieldId === undefined ? segment : fields.find(field => field.id === fieldId)?.key ?? segment
	})
	const path = [nounId ?? name, ...segments].filter(segment => segment !== undefined).reduce<string>((at, segment) => jsonPointer(at, segment as string | number), '')
	return { code: `expression.${diagnostic.code.toLowerCase()}`, path, message: enumMessage(world, shownMessage(world, diagnostic.message)) }
}

/**
 * 訊息裡的編譯名稱換回看得懂的寫法：`record` 的欄位（D498 (3)）是 `key`，其他是 ID。欄位對不起來、而兩邊有同名的欄位時，是兩個名詞各自寫了一樣的形狀：
 * 只看 `key` 看不出哪裡不同，所以說明要共用一個名詞（D504）。
 */
export function shownMessage(world: ExpressionWorld, message: string): string {
	// 取第一筆沒寫 `of` 時是整筆：清單的欄位放不進另外寫的 `record` 型別，欄位同名也一樣（D498 (2)）。
	const whole = /^Unknown field "([^"]+)": the \S+ has /u.exec(message)
	const item = whole ? lifecycleElementIdOfName(whole[1]!) ?? whole[1]! : undefined
	if (item !== undefined && world.recordFieldKey(item) === undefined && world.fieldOf(item)) return `${shownMessage(world, message.replace(whole![1]!, world.fieldOf(item)!.key))}. Here ${world.fieldOf(item)!.key} is a field of the items of a list, which are not this record: write each field in of: { record: { … } }`
	const ids = new Map<string, string>()
	let twins = false
	// 不同清單的識別值（D551 (12)）：寫清單的 `key`，只看 ID 看不出是哪兩份。
	const named = /Cannot (?:combine identities|look for an identity) of /u.test(message) ? message.replaceAll(/x[0-9a-f]{32}/gu, name => world.keyOf(lifecycleElementIdOfName(name) ?? name) ?? name) : message
	const shown = compiledNamesToIds(named).replaceAll(/"noun":"([^"]+)"/gu, (text, id: string) => world.keyOf(id) === undefined ? text : `"noun":${JSON.stringify(world.keyOf(id))}`).replaceAll(/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gu, (id) => {
		const key = world.recordFieldKey(id)
		if (key === undefined) return id
		if ((ids.get(key) ?? id) !== id) twins = true
		ids.set(key, id)
		return key
	})
	// 兩份清單的型別不同（D508 (3)）：平台上「同一份清單」就是同一個 list 名詞。
	if (/two lists have the same type only/u.test(message)) return `${shown}: write the list as one list noun and use { noun } for the field in both places (D508); a list that is loosened, or that has a loosened field, is not the same type as the original list, so read its items instead (11 §2)`
	if (!twins || !/with different fields|^Unknown field/u.test(message)) return shown
	return `${shown.replace(/(only one of them has )(.+)$/u, (_, head: string, list: string) => head + [...new Set(list.split(', '))].join(', '))}. Fields with the same name here belong to different records: two nouns that each write the same fields are different types. Write the shared shape as one noun and use { noun } in both places (D504)`
}

/** 訊息裡的 enum 值 ID 換成傳輸值（輸入的錯誤給呼叫端看的是它寫的值）。 */
function enumMessage(world: ExpressionWorld, message: string): string {
	return message.replaceAll(/[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gu, id => world.enumValue(id)?.value ?? id)
}

function enumBack(world: ExpressionWorld, value: string | boolean): string | boolean {
	if (typeof value !== 'string') return value
	const id = lifecycleElementIdOfName(value)
	return id ? world.enumValue(id)?.value ?? id : value
}

function outputValue(world: ExpressionWorld, type: StoredNounType, value: ExpressionOutputValue): Extract<EvaluationValue, { status: 'value' }> {
	// 裡面的清單（D508）：每一筆照清單的欄位寫。
	if (value.type === 'list') return { status: 'value', type: 'list', value: value.items.map(item => outputValue(world, type, item).value!) }
	if (value.type === 'record') {
		const fields = type.type === 'record' || type.type === 'list' ? type.fields : []
		return { status: 'value', type: 'record', value: Object.fromEntries(Object.entries(value.fields).flatMap(([name, item]) => {
			const field = fields.find(candidate => lifecycleCompiledName(candidate.id) === name)
			const fieldType = fieldValueType(field?.type, world.lists)
			const inside = fieldType ? outputValue(world, fieldType, item).value : null
			return field && inside !== null ? [[field.key, inside]] : []
		})) }
	}
	if (value.type === 'absent') return { status: 'value', type: 'absent', value: null }
	const unit = 'unit' in type && type.unit ? formatExpressionUnit(type.unit as ExpressionUnit) : undefined
	// 集合（D466）的值是 enum 傳輸值的陣列，照 enum 的順序；text、時間、文字和整數的集合照原樣，剛好和 ID 衍生的名稱同樣寫法的文字不能換。
	if (value.type === 'set') return { status: 'value', type: 'set', value: type.type === 'set' && !setEnumValues(world, type) ? value.values : value.values.map(item => enumBack(world, item) as string) }
	const shown = value.type === 'enum' ? enumBack(world, value.value) : value.value
	return { status: 'value', type: value.type, value: shown, ...('currency' in value && value.currency ? { currency: value.currency } : {}), ...(unit ? { unit } : {}) }
}

// ---- 依賴和由結構產生的文字 ----

export type DependencyRef = Readonly<{ kind: 'noun' | 'formula' | 'predicate' | 'output'; id: string; key?: string; rule?: string }>

/**
 * 一個定義的依賴（D306「讀取附上依賴」、D330 的依賴圖）：直接的和遞移的名詞、公式、Predicate 和決策表輸出（D468）。由定義算出的名詞算名詞，遞移的依賴也包括
 * 它的定義；決策表輸出的 `key` 是 `<表的 key>.<輸出的 key>`，`rule` 是持有那張表的 Rule。
 */
export type DefinitionDependencies = Readonly<{ direct: readonly DependencyRef[]; transitive: readonly DependencyRef[]; unresolved: readonly string[] }>

export function definitionDependencies(world: ExpressionWorld, id: string): DefinitionDependencies {
	const closure = closureOf(world, [id])
	const ref = (kind: DependencyRef['kind'], target: string): DependencyRef => {
		if (kind === 'output') {
			const output = worldOutputs(world).get(target)
			return { kind, id: target, ...(output ? { key: `${output.table.key}.${output.key}`, rule: output.table.rule } : {}) }
		}
		const definition = world.definition(target)
		const key = world.keyOf(target)
		return { kind, id: target, ...(key ? { key } : {}), ...(definition ? { rule: definition.rule } : {}) }
	}
	const entry = closure.direct.get(id)
	const direct = entry ? [...entry.nouns.map(item => ref('noun', item)), ...entry.formulas.map(item => ref('formula', item)), ...entry.predicates.map(item => ref('predicate', item)), ...entry.outputs.map(item => ref('output', item))] : []
	const transitive = [
		...[...new Set([...closure.nouns, ...closure.substituted.keys()])].sort().map(item => ref('noun', item)),
		...[...closure.definitions].filter(item => item !== id).sort().map(item => ref(world.definition(item)!.kind, item)),
		...[...closure.outputs].sort().map(item => ref('output', item)),
	]
	return { direct, transitive, unresolved: [...new Set(closure.problems.filter(problem => problem.reason !== 'typeInvalid').map(problem => problem.reference.target))].sort() }
}

const OPERATORS: Readonly<Record<string, string>> = Object.freeze({ add: '+', sub: '−', mul: '×', div: '÷', eq: '=', neq: '≠', gt: '>', gte: '≥', lt: '<', lte: '≤' })
/** 集合的運算（D466）；`unionOver`、`intersectOver` 寫成 `union of …`、`intersection of …`。 */
const SET_OPERATORS = Object.freeze({ union: 'union', intersect: 'intersect', difference: 'except' })

/**
 * 由結構產生的文字（D306「審查時從結構產生文字，和 statement 並排比對」）：運算式寫成中序的式子，引用寫名詞、公式、Predicate 的 `title`
 * （沒有時寫 `key`），欄位寫 `title` 或 `key`，enum 寫傳輸值；帶幣別和單位的字面值寫成 `1000 TWD`、`1000 g/kg`、`80 TWD/kg`（幣別在前，
 * 11 §2〔推得：D359、D367〕：`TWD/kg` 只出現在顯示和由結構產生的文字）。不存在的引用寫 ID。
 */
export function definitionText(world: ExpressionWorld, id: string): string | undefined {
	const definition = world.definition(id)
	if (!definition) return undefined
	const text = storedExpressionText(world)
	const label = definition.element.title ?? definition.element.key
	return definition.element.formula ? `${label} = ${text.expression(definition.element.formula.expression)}` : `${label} ⇔ ${text.predicate(definition.element.predicate?.predicate)}`
}

/** {@link definitionText} 的寫法，給任何存放的運算式和條件用（`effect` 的 `set`，`effect-views.ts`）；`items` 是所在的那一筆。`other` 先看一個條件，回得出文字時用它的（主張，`state-model-views.ts`）。 */
export function storedExpressionText(world: ExpressionWorld, other?: (value: Readonly<Record<string, unknown>>, expression: (value: unknown, items?: ReachedItem) => string, items: ReachedItem | undefined) => string | undefined): Readonly<{ expression: (value: unknown, items?: ReachedItem) => string; predicate: (value: unknown, items?: ReachedItem) => string }> {
	const name = (target: string): string => {
		const noun = world.noun(target)
		if (noun) return typeof noun.data.title === 'string' ? noun.data.title : (world.keyOf(target) ?? target)
		const other = world.definition(target)
		return other ? (other.element.title ?? other.element.key) : target
	}
	const nounType = (target: string) => world.noun(target)?.type
	/** `follow` 的每一步的名稱，前面加上起點。 */
	const pathText = (start: string, path: readonly (ValuePathStep | undefined)[], steps: readonly unknown[]): string => [start, ...steps.map((step, index) => {
		const field = path[index]?.field
		return field ? field.title ?? field.key : typeof step === 'string' ? step : '?'
	})].join('.')
	/** 讀一筆的欄位（D467 (3)）：`欄位.欄位`，每一步的欄位在前一步的 ref 指到的 list 裡；寫了代號時前面加代號（D487 (2)）。 */
	const fieldText = (value: Readonly<Record<string, unknown>>, items: ReachedItem | undefined): string => {
		const list = itemRead(value, items)?.list
		const steps = [value.field, ...(Array.isArray(value.follow) ? value.follow : [])]
		const path = pathText('', list === undefined ? [] : valuePath(itemStart(list, worldTypes(world)), steps, nounType), steps)
		return typeof value.of === 'string' ? `${value.of}${path}` : path.slice(1)
	}
	/** 逐筆讀的清單：list 名詞、清單公式，或 `名詞.欄位`（D508），前面是這一筆的代號。 */
	const sourceName = (operator: Readonly<Record<string, unknown>>, items: ReachedItem | undefined): string => {
		const { list, as } = operator
		const text = typeof list === 'string' ? name(list) : !isRecord(list) ? '?' : isFormulaListForm(list) ? node(list) : typeof list.field === 'string' ? fieldText(list, items) : typeof list.noun === 'string' && Array.isArray(list.follow) ? pathText(name(list.noun), valuePath({ type: nounType(list.noun) }, list.follow, nounType), list.follow) : '?'
		return typeof as === 'string' ? `${as} in ${text}` : text
	}
	const literal = (value: Record<string, unknown>): string => {
		if (value.type === 'enum') return typeof value.value === 'string' ? (world.enumValue(value.value)?.value ?? value.value) : '?'
		if (value.type === 'boolean') return String(value.value)
		if (value.type === 'set') return `{${(Array.isArray(value.values) ? value.values : []).map(item => typeof item !== 'string' ? '?' : value.of === undefined ? world.enumValue(item)?.value ?? item : value.of === 'text' ? JSON.stringify(item) : item).join(', ')}}`
		const unit = isRecord(value.unit) ? formatExpressionUnit(value.unit as ExpressionUnit) : undefined
		const suffix = value.type === 'money' ? ` ${String(value.currency)}${unit ? (unit.startsWith('1/') ? unit.slice(1) : `·${unit}`) : ''}` : unit ? ` ${unit}` : ''
		return `${String(value.value)}${suffix}`
	}
	const node = (value: unknown, items?: ReachedItem): string => {
		if (!isRecord(value)) return '?'
		if (value.absent === true) return 'no value'
		if (isRecord(value.literal)) return literal(value.literal)
		if (typeof value.noun === 'string') return Array.isArray(value.follow) ? pathText(name(value.noun), valuePath({ type: nounType(value.noun) }, value.follow, nounType), value.follow) : name(value.noun)
		if (typeof value.formula === 'string') {
			if (!Array.isArray(value.follow)) return name(value.formula)
			const formula = world.definition(value.formula)?.element.formula
			return pathText(name(value.formula), valuePath({ type: formula && formulaValueType(world, formula) }, value.follow, nounType), value.follow)
		}
		// 組一筆 `record`（D498 (3)）：`{ 欄位: 值, … }`。
		if (isRecord(value.record)) return `{ ${Object.entries(value.record).map(([field, item]) => `${world.fieldLabel(field) ?? field}: ${node(item, items)}`).join(', ')} }`
		// 決策表的輸出（D468）：`<表>.<輸出>`。
		if (typeof value.output === 'string') return world.keyOf(value.output) ?? value.output
		if (typeof value.field === 'string') return fieldText(value, items)
		if (typeof value.position === 'string') return `the position of ${value.position}`
		const args = Array.isArray(value.args) ? value.args : []
		switch (value.op) {
			case 'add':
			case 'sub':
			case 'mul':
			case 'div': {
				const rounding = typeof value.scale === 'number' ? `[scale ${value.scale}, ${String(value.rounding)}]` : ''
				return `(${node(args[0], items)} ${OPERATORS[value.op]} ${node(args[1], items)})${rounding}`
			}
			case 'round':
				return `round(${node(value.arg, items)}, ${String(value.scale)}, ${String(value.rounding)})`
			case 'min':
			case 'max':
			case 'coalesce':
				return `${value.op}(${args.map(item => node(item, items)).join(', ')})`
			case 'if':
				return `if ${predicate(value.condition, items)} then ${node(value.then, items)} else ${node(value.else, items)}`
			// 不分大小寫（D497）：`ascii` 只有 A–Z。
			case 'foldCase':
				return `${node(value.arg, items)} ignoring ${value.letters === 'ascii' ? 'A–Z case' : 'case'}`
			case 'sum': {
				const item = enterItem(value, items)
				return `sum of ${node(value.of, item)} over ${sourceName(value, items)}${value.where ? ` where ${predicate(value.where, item)}` : ''}`
			}
			case 'count': {
				if (!Object.hasOwn(value, 'list')) return `count(${node(value.arg, items)})`
				return `count of ${sourceName(value, items)}${value.where ? ` where ${predicate(value.where, enterItem(value, items))}` : ''}`
			}
			// 集合的運算（D466）：外面加括號，和加減乘除相同。
			case 'union':
			case 'intersect':
			case 'difference':
				return `(${node(args[0], items)} ${SET_OPERATORS[value.op]} ${node(args[1], items)})`
			case 'unionOver':
			case 'intersectOver': {
				return `${value.op === 'unionOver' ? 'union' : 'intersection'} of ${node(value.of, enterItem(value, items))} over ${sourceName(value, items)}`
			}
			// 取第一筆（D498 (2)）：沒有寫 `of` 是整筆，沒有寫 `orderBy` 是清單原本的順序。沒有 `first` 的是清單公式：留下的每一筆，有 `limit` 時只留前幾筆。
			case 'collect': {
				const item = enterItem(value, items)
				const keys = Array.isArray(value.orderBy) ? value.orderBy.map((key: unknown) => isRecord(key) ? `${node(key.by, item)} ${key.direction === 'desc' ? 'descending' : 'ascending'}` : '?') : []
				const taken = value.first === true ? `the first ${typeof value.as === 'string' ? '' : 'of '}` : value.limit === undefined ? `each ${typeof value.as === 'string' ? '' : 'of '}` : `the first ${isRecord(value.limit) && value.limit.op !== undefined ? `(${node(value.limit, items)})` : node(value.limit, items)} of `
				return `${value.of === undefined ? '' : `${node(value.of, item)} of `}${taken}${sourceName(value, items)}${value.where ? ` where ${predicate(value.where, item)}` : ''}${keys.length === 0 ? '' : ` ordered by ${keys.join(', then ')}`}`
			}
			// 接起幾份清單（補格式組 2c-3）。
			case 'concat':
				return args.map(item => node(item, items)).join(', followed by ')
			default:
				return '?'
		}
	}
	const predicate = (value: unknown, items?: ReachedItem): string => {
		if (!isRecord(value)) return '?'
		const written = other?.(value, node, items)
		if (written !== undefined) return written
		if (typeof value.predicate === 'string') return name(value.predicate)
		const args = Array.isArray(value.args) ? value.args : []
		switch (value.op) {
			case 'forall':
			case 'exists': {
				return `${value.op === 'forall' ? 'every item' : 'some item'} ${typeof value.as === 'string' ? '' : 'of '}${sourceName(value, items)} has ${predicate(value.holds, enterItem(value, items))}`
			}
			case 'all':
			case 'any':
				return `(${args.map(item => predicate(item, items)).join(value.op === 'all' ? ' and ' : ' or ')})`
			case 'not':
				return `not ${predicate(args[0], items)}`
			case 'isPresent':
				return `${node(args[0], items)} has a value`
			case 'matches':
				return `${node(args[0], items)} matches the pattern /${String(value.pattern)}/`
			case 'contains':
				return `${node(args[0], items)} contains ${node(args[1], items)}`
			case 'subset':
				return `${node(args[0], items)} is a subset of ${node(args[1], items)}`
			case 'isEmpty':
				return `${node(args[0], items)} is empty`
			case 'in':
				return `${node(args[0], items)} in {${Array.isArray(args[1]) ? args[1].map(item => node(item, items)).join(', ') : '?'}}`
			default:
				return typeof value.op === 'string' && OPERATORS[value.op] ? `${node(args[0], items)} ${OPERATORS[value.op]} ${node(args[1], items)}` : '?'
		}
	}
	return { expression: node, predicate }
}

/**
 * 型別的摘要（查名稱、讀取用）：`integer`、`decimal(2)`、`money TWD(0)`、`enum(3)`、`list(2 fields)`、`record(2 fields)`，帶單位時加上正規字串；`duration(3)`、`instant`、
 * `text`、`text(40)`、`text(40) matching /[a-z]+/`（D497）、`set`（D465–D467）、`set of text(20) (at most 10)`、`set of ref`（補格式組 2d）；可以不給的前面加 `optional`（D498 (1)）。
 */
export function typeSummary(type: StoredNounType | StoredScalarType | undefined): string | undefined {
	if (!type) return undefined
	if (type.optional === true) return `optional ${typeSummary(requiredType(type))}`
	if (type.type === 'list') return `list(${type.fields.length} field${type.fields.length === 1 ? '' : 's'})`
	if (type.type === 'record') return `record(${type.fields.length} field${type.fields.length === 1 ? '' : 's'})`
	if (type.type === 'enum') return `enum(${type.values.length})`
	if (type.type === 'boolean') return 'boolean'
	if (type.type === 'duration') return `duration(${type.scale ?? 0})`
	if (type.type === 'instant') return 'instant'
	if (type.type === 'set') return `set${typeof type.of === 'string' ? '' : ` of ${type.of.type === 'ref' ? 'ref' : typeSummary(type.of)}`}${type.maxItems === undefined ? '' : ` (at most ${type.maxItems})`}`
	if (type.type === 'text') return `text${type.maxLength === undefined ? '' : `(${type.maxLength})`}${type.pattern === undefined ? '' : ` matching /${type.pattern}/`}`
	const unit = type.unit ? ` ${formatExpressionUnit(type.unit)}` : ''
	if (type.type === 'integer') return `integer${unit}`
	if (type.type === 'decimal') return `decimal(${type.scale ?? 0})${unit}`
	return `money ${type.currency ?? ''}(${type.scale ?? 0})${unit}`
}

/** 衍生索引的資源換成 {@link ExpressionWorld} 的來源。Scenario 和範例資料只用來看名詞的值有沒有地方用到（D520，`noun-uses.ts`）。 */
export function worldResources(resources: Iterable<Readonly<{ kind: string; id: string; deleted: boolean; data: JsonObject; file?: string }>>): readonly WorldResource[] {
	return [...resources].filter(resource => resource.kind === 'noun' || resource.kind === 'rule' || resource.kind === 'feature' || resource.kind === 'lifecycle' || resource.kind === 'operation' || resource.kind === 'scenario' || resource.kind === 'fixture')
}

