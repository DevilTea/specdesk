import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import type { ContributedResource, DerivedIndex, IndexContributor, IndexedResource, ValidationContext, ValidationDiagnostic, ValidationLevel } from '../derived-index/index'
import type { ResourceRevision } from '../../application/dto/revisions'
import { FIXTURE_RESOURCE_KIND } from '../fixtures/fixture'
import { anchorAssumeReferences, anchorFindingsIn, anchorsOf, ANCHOR_NOUN_RELATION, ANCHOR_OPERATION_RELATION, indexedOperation, isOperationAnchor, ANCHOR_PREDICATE_RELATION, ANCHOR_RELATION, conditionEventFindings, resolveAnchorPredicates, resourceDeleted, type AnchorPredicateTarget, type OperationAnchor } from './anchors'
import { breather } from './breather'
import { LIFECYCLE_DIRECTORY, SEMANTIC_DIRECTORIES } from './collections'
import { decisionTableElements, decisionTableReferences, decisionTableWhySlots, localDefinitionTypes, validateDecisionTable, type DecisionTableReference, type StoredDecisionTable } from './decision-table'
import { checkDecisionTable, type DecisionTableFindingLevel, type LifecycleDomainResolver } from './decision-table-check'
import { eventPathOf, replayEventPath, type EventPathLifecycle, type EventPathReplay } from './event-path'
import { EXAMPLES_FIELD, examplesElements, examplesReferences, type ExamplesReference } from './examples'
import { guardAbstraction, type GuardAbstraction } from './guard-abstraction'
import { analyzeExamples, columnStatesRead, compileTableForExamples, EXAMPLES_VALIDATE_BUDGET, operationName, returnedOnlyAfter, statesReadBy, type ExampleFixture, type ExamplesContext, type ExamplesFinding, type StateRead } from './examples-check'
import type { ExampleLifecycleLookup } from './examples-columns'
import { decisionTableColumnNames } from './decision-table-key-view'
import { columnsLookedAt, tableDecidesOutcome } from './operation-table'
import { shapeAnchorFindings } from './shape-anchors'
import { invariantAnchorIndex, type InvariantAnchorIndex } from './invariant-anchors'
import { lifecycleModelOf } from './lifecycle-model'
import { membersReached } from './lifecycle-touch'
import { compileAnchorAssume, createEvaluationMemo, effectCompositionFindings, ruleCompositionFindings, worldResources, type EvaluationMemo, type SetOfTarget } from './expression-compile'
import { claimFindings } from './claim-check'
import { ruleClaims as statedClaims } from './claim-format'
import { claimsAreOpen, openClaims } from './state-claim'
import { stateClaimFindings } from './state-claim-findings'
import { expressionReferences, inlineTypeElements, isListChange, ruleDefinitions, ruleEffects, ruleProperties, type ExpressionReference } from './expression-format'
import { anchorSamplingFindings, ruleSamplingFindings } from './expression-sampling'
import { ExpressionWorld } from './expression-world'
import { nounStateFindings, perFindings, sharedSubjectFindings, type NounStateFinding } from './noun-state-check'
import { OUTSIDE_FIELD, PER_FIELD, perTarget } from './noun-state'
import { borrowedIdentityIssues, holdsInnerList, loosenIssues, MAX_RECORD_DEPTH, MAX_RESOLVED_FIELDS, NOUN_IDENTITY_TYPE, NOUN_LOOSEN, NOUN_ONLY_IF, nounFieldIssue, nounFieldReferences, nounTypeElements, onlyIfIssues, refIssue, refReferences, setOfIssue, setReferences, type StoredListType } from './noun-type'
import { checkLifecycle, lifecycleDomainResolver, lifecycleModelRefusals } from './lifecycle-check'
import { validateLifecycleElements } from './lifecycle-elements'
import { definedNames, NAME_SOURCE_KINDS } from './names'
import { chosenNouns, OPERATION_CHANGES_RELATION, OPERATION_CHOICES_RELATION, OPERATION_CREATES_RELATION, OPERATION_EVENTS_RELATION, OPERATION_PARAMS_RELATION, OPERATION_RETURNS_RELATION, OUTCOME_ELEMENT_KIND, operationChoices, operationEventFindings, operationOutcomes, operationReferences, outcomeEventsRepaired, outcomeRepaired, outcomeReturns, returnedNouns } from './operation'
import { listEffectFindings } from './effect-values'
import { changedValueFindings, computedParamFindings, NO_INNER_LIST, nounUses, returnedElsewhereFindings, returnedReadByCondition, returnedReadByEffect, returnedValueFindings, shownRead } from './operation-returns'
import { outcomeSelectionFindings } from './outcome-selection'
import { operationCompositionFindings } from './operation-composition'
import { lifecycleTriggers, operationAvailabilityFindings, operationHasConditionRules } from './operation-lifecycle'
import { rankTieFindings } from './rank-ties'
import { replaceable } from './list-map'
import { choiceCheckFindings } from './choice-checks'
import { createsFindings } from './operation-creates'
import { effectResultFindings } from './effect-results'
import { choiceAnchorFindings, choiceFindings, nounsReadByAnchor, unpickedByEffect, unsourcedNouns } from './operation-choices'
import { effectConflictFindings, effectValueFindings, invariantProofFindings } from './operation-conclusions'
import type { SemanticSource } from './nodes'
import { CHAPTERS_RESOURCE_KIND, chaptersOf } from './chapters'
import { CLAIMS_OPEN } from './claims-open'
import { dataInconsistencies } from './grades'
import { DEFINED_BY_FIELD, definedByOf, describeStoredType, sameDefinedType } from './defined-by'
import { cycleFindings, resolveDefinedBy } from './definition-graph'
import { DERIVED_FROM_FIELD, DERIVED_FROM_TARGET_KINDS, derivedFromRefs, FEATURE_CHAPTER_FIELD, FEATURE_KEY_SCENARIOS_FIELD, featureKeyScenariosOf, fragmentSlots, LIFECYCLE_RESOURCE_KIND, relationFields, RULE_PARENT_FIELD, RULE_PARENT_TARGET_KINDS, ruleParentOf, SCENARIO_FIXTURES_FIELD, scenarioFixtureRefs, SEMANTIC_RESOURCE_KINDS, STEP_REF_TARGET_KINDS, validateSemanticData, WHEN_REF_TARGET_KINDS, type SemanticResourceKind } from './schema'
import { statementUnmarkedNumbers, unmarkedNumberMessage } from './normalization'
import { DEFINITION_REF_RELATION, FRAGMENT_REF_TARGET_KINDS, fragmentRefs, idLikeTextHints, STATEMENT_REF_RELATION, STEP_REF_RELATION } from './fragments'

/** Scenario 的 `fixtures` 允許的目標種類：範例資料（P1-08）。 */
const SCENARIO_FIXTURE_TARGET_KINDS: readonly string[] = Object.freeze([FIXTURE_RESOURCE_KIND])

/**
 * 語意節點的五個集合怎麼進衍生索引（P1-04、F-01、F-02；`src/platform/derived-index/index.ts`）：
 *
 * - **節點**：每個資源本身（D321 之後 Rule 是自己的資源，沒有內嵌節點）。Rule 的 `parent` 交給索引算實際上已刪除：所屬的 Feature
 *   軟刪除時 Rule 也算已刪除（11 §2〔推得：D58、D321〕）。
 * - **關聯**（21 §3）：Story 的 `motivates`、Scenario 的 `demonstrates`、Rule 的 `constrains`（D336），允許的目標種類照 `schema.ts` 的
 *   `RELATION_TARGET_KINDS`（11 §2）；每種資源的 `derivedFrom`（P1-09）。
 * - **名稱**（F-02）：名詞的 `key` 進名稱索引（`names.ts`；11 §2〔共識：D324、D341〕），`validate` 報沒有刪除的定義同名。
 * - **結構性引用**（21 §2）：Rule 的 `parent` → Feature（`parent`，照 D110 由驗證檢查：不存在、不是 Feature 擋 merge，已軟刪除只警告，
 *   21 §2〔推得：D321、D336〕）；Rule 的決策表（W-03e）：欄的來源 → 名詞、公式、Predicate、Lifecycle，輸出的 `{ noun }` → 名詞，理由的引用片段 →
 *   Rule、名詞（{@link DECISION_TABLE_REF_RELATIONS}；來源的存在、種類和軟刪除由決策表的檢查報，`resolvedBy: 'contributor'`），表和裡面帶 ID 的
 *   元素是內嵌元素；Scenario 的 `eventPath` → Lifecycle
 *   （`eventPath.lifecycle`，P1-21）。Lifecycle 本身和裡面的元素（member、狀態、事件，存元素 ID，D323）的兩層解析由這裡的檢查做（`resolvedBy: 'contributor'`），
 *   驗證不另外報目標不存在。Scenario 的 `fixtures` → 範例資料（P1-08，D91），允許的種類是 `fixture`，由驗證照 D110、D257 檢查。
 *   Rule 的 statement、名詞的 `definition` 的引用片段 → Rule、名詞（F-03，`statement.ref`、`definition.ref`，`fragments.ts`），Scenario
 *   步驟的引用片段 → 名詞（F-06，`step.ref`），由驗證照 D110、D257 檢查；文字片段裡像內部 ID 的字串是建議性診斷
 *   （`semantic.text_looks_like_id`，D324）。Rule 的 statement 文字片段裡沒有標示的數字也是建議性診斷（`semantic.text_number_unmarked`，W-08，D413）。
 * - **錨點**（P1-18，`anchors.ts`）：Rule 的 `anchors` → Lifecycle（`anchors.lifecycle`，結構性引用），兩層解析和 D257 的降級在 Rule
 *   的檢查裡；Lifecycle 的檢查列出沒有 condition Rule 的條件事件（D232，建議性診斷），它要讀引用它的 Rule，所以 Lifecycle 的
 *   contributor 標 `checksReferrers`、Rule 的標 `referrerSource`。invariant 錨點連到的 Predicate（W-03g1，`anchors.predicate`）是內嵌元素的結構性引用，
 *   兩層解析在 Rule 的檢查裡。Scenario 的例子表要讀錨定在它的位置上（`eventPath`、狀態欄的 Lifecycle）和它 `demonstrates` 的 Rule 的錨點（`targetReferrers`、
 *   `targetReferences`），只看幾個資源的驗證才讀得到同樣的錨點。
 * - **`eventPath` 的重放**（P1-21，`event-path.ts`）：D110 的診斷加上重放走不通、沒有完成的建議性診斷；重放成功的 Scenario 在
 *   {@link checkedScenarioCells} 給出「經過檢查」的格子。
 * - **schema**：`validateSemanticData`（寫入時的同一份檢查），只有繞過服務的檔案才會有；內容不合法時引用照樣盡量取出，只收 UUIDv7
 *   的目標（不合法的 ID 已經在 schema 診斷裡）。
 * - **檢查**：決策表的檢查（`decision-table-check.ts`，W-03e 改用 `bedrock/decision`），等級照 D110、D241：`error`、`warning`、`advisory`；
 *   實際上已軟刪除的 Rule 不列建議性診斷（和讀取一樣排除已刪除的節點），error 降成 warning（21 §4〔共識：D257〕、D376）。表格本身不合法的
 *   已經在 schema 診斷裡，不重複分析。
 */

const LEVELS: Readonly<Record<DecisionTableFindingLevel, ValidationLevel>> = Object.freeze({ invalid: 'error', error: 'error', warning: 'warning', advisory: 'advisory' })

/** 決策表的引用在衍生索引裡的關係名稱（W-03e；21 §2 的 W-03 結構性引用表）。 */
export const DECISION_TABLE_REF_RELATIONS: Readonly<Record<DecisionTableReference['kind'] | 'why', string>> = Object.freeze({
	noun: 'decisionTable.noun',
	formula: 'decisionTable.formula',
	predicate: 'decisionTable.predicate',
	output: 'decisionTable.output',
	lifecycle: 'decisionTable.lifecycle',
	typeNoun: 'decisionTable.typeNoun',
	why: 'decisionTable.why',
})

/** 例子表的引用在衍生索引裡的關係名稱（W-03f；21 §2 的 W-03 結構性引用表）。 */
export const EXAMPLES_REF_RELATIONS: Readonly<Record<ExamplesReference['kind'], string>> = Object.freeze({
	noun: 'examples.noun',
	formula: 'examples.formula',
	predicate: 'examples.predicate',
	output: 'examples.output',
	lifecycle: 'examples.lifecycle',
	fixture: 'examples.fixture',
	enumValue: 'examples.enumValue',
	field: 'examples.field',
	after: 'examples.after',
	outcomeValue: 'examples.outcome',
})

/**
 * 帶例子表的 Scenario 的 `when` 引用 → 可能是受測的操作（D464 (1)、D490 (1)）。種類寫入時不檢查、由 `step.ref` 那一筆照一般規則報，這一筆不另外檢查
 * （`resolvedBy: 'contributor'`）。例子表的檢查要讀受測的操作、錨在它上面的 Rule 和它們的閉包（結果的合成、`effect`、錨在操作上的 invariant），只看幾個資源的驗證
 * 照這一筆讀（`targetReferrers`），交接照這一筆把操作當成定義展開（`expansion.ts`）。
 */
export const EXAMPLES_OPERATION_RELATION = 'examples.operation'

/**
 * 集合型別的 `of` → enum 名詞（D466）：名詞的型別（包括 list 的欄位）是 `type.setOf`，公式直接寫的集合型別是 `expression.setOf`。結構性引用，
 * 存在、種類和軟刪除由名詞的檢查（`noun.set_of_*`）和 Rule 的檢查（`expression.reference_*`）報（`resolvedBy: 'contributor'`，不和 D110 的一般規則重複報）。
 * 只看幾個資源的驗證讀到集合名詞時一起讀 `of` 指的 enum 名詞（`followedRelations`），值域才和整個 Workspace 的驗證相同。
 */
export const NOUN_SET_OF_RELATION = 'type.setOf'
/**
 * list 的 ref 欄位 → 它指到的 list 名詞（D467 (2)、D468 (3)）：`type.ref`，結構性引用，存在、種類和軟刪除由名詞的檢查（`noun.ref_*`）報。只看幾個資源的驗證讀到
 * 有 ref 的 list 名詞時一起讀它指到的名詞（`followedRelations`，遞移），型別才解析得到，結果和整個 Workspace 的驗證相同。
 */
export const NOUN_REF_RELATION = 'type.ref'
/**
 * 欄位沿用型別的名詞（`{ noun }`，D498 (3)）：`type.noun`，結構性引用，存在、種類、循環和軟刪除由名詞的檢查（`noun.field_noun_*`）報。只看幾個資源的驗證讀到名詞時一起讀它沿用的名詞
 * （`followedRelations`，遞移），型別才解析得到。公式直接寫的 `record` 沿用的名詞是 `expression.typeNoun`，照一般規則。
 */
export const NOUN_FIELD_NOUN_RELATION = 'type.noun'
export const EXPRESSION_SET_OF_RELATION = 'expression.setOf'
/** 公式直接寫的型別裡的清單的 ref 欄位 → 它指到的 list 名詞（D467、D508）：和名詞的 `type.ref` 相同，存在、種類和軟刪除由 Rule 的檢查報。 */
export const EXPRESSION_REF_RELATION = 'expression.ref'

/**
 * 名詞的 `definedBy` → 公式、Predicate 或決策表的輸出（D468）：內嵌元素的結構性引用，存在、種類、型別（D485）和軟刪除由名詞的檢查報（`noun.defined_by_*`，
 * `resolvedBy: 'contributor'`）。只看幾個資源的驗證讀到名詞時沿它讀定義和它的閉包（`followedRelations`），依賴鏈上的循環和代換才和整個 Workspace 的驗證相同。
 */
export const NOUN_DEFINED_BY_RELATION = 'noun.definedBy'

/**
 * 名詞、Lifecycle 的 `per` → 主體的 Lifecycle 或名詞（17 §1.1）：結構性引用，存在、種類、軟刪除和「不能是存下來的」由 `noun-state-check.ts` 報（`noun.per_*`、`lifecycle.per_*`）。
 */
export const NOUN_PER_RELATION = 'noun.per'
export const LIFECYCLE_PER_RELATION = 'lifecycle.per'

/** 公式和 Predicate 的引用在衍生索引裡的關係名稱（W-03d；21 §2 的 W-03 結構性引用表）。 */
export const EXPRESSION_REF_RELATIONS: Readonly<Record<ExpressionReference['kind'], string>> = Object.freeze({
	noun: 'expression.noun',
	list: 'expression.list',
	typeNoun: 'expression.typeNoun',
	formula: 'expression.formula',
	predicate: 'expression.predicate',
	output: 'expression.output',
	field: 'expression.field',
	enumValue: 'expression.enumValue',
	// `{ state, in }`（D463）：Lifecycle 和狀態的兩層解析在 Rule 的檢查（`expression-compile.ts` 的閉包）。
	state: 'expression.state',
	// 主張（17 §2）：`{ happens }` 的操作、`with` 和 `for` 的名詞。
	happens: 'claim.happens',
	with: 'claim.with',
	subject: 'claim.for',
})

/**
 * 運算式的引用允許的目標種類（21 §2〔推得：D95、D110、D324、D333、D358〕）：`noun`、`sum` 的 `list`、公式型別的 `{ noun }` → 名詞；
 * `formula` → 公式；`predicate` → Predicate；`output` → 決策表的輸出（D468），照一般規則（不存在擋 merge、種類不對擋 merge、已刪除只警告）。`{ field }`、enum 字面值是兩層
 * 解析（名詞，加上裡面的元素），由 Rule 的檢查做（`expression-compile.ts` 的 `ruleCompositionFindings`）。
 */
const EXPRESSION_REF_TARGET_KINDS: Readonly<Partial<Record<ExpressionReference['kind'], readonly string[]>>> = Object.freeze({ noun: ['noun'], list: ['noun'], typeNoun: ['noun'], formula: ['formula'], predicate: ['predicate'], output: ['decisionTableOutput'] })

function extract(kind: SemanticResourceKind, resource: IndexedResource, claims: boolean): ContributedResource {
	const data = resource.data
	if (claims) openClaims(resource)
	// schema 診斷只有 A 級（無法存放，只有繞過服務的檔案才會有）；B 級的資料不一致在檢查階段報（{@link dataInconsistencyFindings}，21 §4，D472）。
	const diagnostics = validateSemanticData(kind, data, { id: resource.id, scope: 'storage', claims })
	const elements: { id: string; kind: string; path: string }[] = []
	const references: ContributedResource['references'][number][] = []
	for (const relation of relationFields(kind, data)) {
		for (const [index, target] of relation.targets.entries()) {
			if (isUuidV7(target)) references.push({ path: jsonPointer(relation.path, index), relation: relation.relation, category: 'relation', target, allowed: relation.allowed })
		}
	}
	let parent: ContributedResource['parent']
	if (kind === 'rule') {
		// Rule 的 `parent` → Feature（21 §2〔推得：D321、D336〕）。
		const id = ruleParentOf(data)
		if (id !== undefined) {
			references.push({ path: `/${RULE_PARENT_FIELD}`, relation: RULE_PARENT_FIELD, category: 'structural', target: id, allowed: RULE_PARENT_TARGET_KINDS, container: true })
			parent = { id, kinds: RULE_PARENT_TARGET_KINDS }
		}
		// 決策表（W-03e，11 §8；21 §2 的 W-03 結構性引用表）：欄的來源、輸出的 `{ noun }` 是結構性引用，存在、種類和軟刪除由決策表的檢查報
		// （兩層解析和 D257 的降級在 {@link checkRule}）；理由的引用片段和 statement 相同，由 validate 照 D110、D257 檢查。
		for (const reference of decisionTableReferences(data.decisionTable))
			references.push({ path: reference.path, relation: DECISION_TABLE_REF_RELATIONS[reference.kind], category: 'structural', target: reference.target, resolvedBy: 'contributor', ...(reference.kind === 'formula' || reference.kind === 'predicate' || reference.kind === 'output' ? { element: true as const } : {}) })
		for (const slot of decisionTableWhySlots(data.decisionTable)) {
			const seen = new Set<string>()
			for (const { id: target, index } of fragmentRefs(slot.value)) {
				if (seen.has(target)) continue
				seen.add(target)
				references.push({ path: `${slot.path}/${index}/ref`, relation: DECISION_TABLE_REF_RELATIONS.why, category: 'structural', target, allowed: FRAGMENT_REF_TARGET_KINDS })
			}
		}
		for (const element of decisionTableElements(data.decisionTable)) elements.push({ id: element.id, kind: element.kind, path: `/decisionTable${element.path.slice(0, -'/id'.length) || ''}` })
		// 公式和 Predicate（W-03d）：引用存 ID（D324），每個引用一筆結構性引用；公式、Predicate 和直接寫的 enum 值是內嵌元素。
		for (const reference of expressionReferences(data.expression)) {
			// 主張的引用全部由 `claim-check.ts` 報：引用已刪除在那裡是 error（17 §9.2），一般規則只警告。
			const allowed = reference.path.startsWith('/expression/claims/') ? undefined : EXPRESSION_REF_TARGET_KINDS[reference.kind]
			const element = reference.kind === 'formula' || reference.kind === 'predicate' || reference.kind === 'output' || reference.kind === 'field' || reference.kind === 'enumValue'
			references.push({ path: reference.path, relation: EXPRESSION_REF_RELATIONS[reference.kind], category: 'structural', target: reference.target, ...(allowed ? { allowed } : { resolvedBy: 'contributor' as const }), ...(element ? { element: true as const } : {}) })
		}
		for (const definition of ruleDefinitions(data.expression)) {
			elements.push({ id: definition.id, kind: definition.kind, path: definition.path })
			for (const reference of setReferences(definition.formula?.type, `${definition.path}/type`))
				references.push({ path: reference.path, relation: EXPRESSION_SET_OF_RELATION, category: 'structural', target: reference.target, resolvedBy: 'contributor' })
			for (const reference of refReferences(definition.formula?.type, `${definition.path}/type`))
				references.push({ path: reference.path, relation: EXPRESSION_REF_RELATION, category: 'structural', target: reference.target, resolvedBy: 'contributor' })
		}
		// 性質也是帶 ID 的元素（D361）：同一個 ID 出現在兩個檔案時擋 merge，和公式、Predicate 相同（11 §2）。
		for (const property of ruleProperties(data.expression)) elements.push({ id: property.id, kind: 'property', path: property.path })
		for (const claim of statedClaims(data.expression)) elements.push({ id: claim.id, kind: 'claim', path: claim.path })
		for (const element of inlineTypeElements(data.expression)) elements.push({ id: element.id, kind: element.kind === 'field' ? 'nounField' : 'enumValue', path: element.path })
		// statement 的引用片段（F-03，21 §2〔共識：D324〕，`fragments.ts`）：每個不同的目標一筆結構性引用，位置是第一次出現的片段，
		// 目標的存在、種類和軟刪除由 validate 照 D110、D257 判斷。
		for (const { id: target, index } of fragmentRefs(data.statement))
			references.push({ path: `/statement/${index}/ref`, relation: STATEMENT_REF_RELATION, category: 'structural', target, allowed: FRAGMENT_REF_TARGET_KINDS })
		// `anchors` → Lifecycle（P1-18，21 §2）：Lifecycle 本身和事件、狀態名稱的兩層解析在 `anchors.ts` 的 `anchorFindingsIn`。
		if (Array.isArray(data.anchors)) {
			for (const [index, anchor] of data.anchors.entries()) {
				if (isRecord(anchor) && isUuidV7(anchor.lifecycleId))
					references.push({ path: `/anchors/${index}/lifecycleId`, relation: ANCHOR_RELATION, category: 'structural', target: anchor.lifecycleId, resolvedBy: 'contributor' })
				// 錨在操作上（D463、D489）：錨點 → 操作，兩層解析（操作和它的結果）在 `anchors.ts` 的 `resolveOperationAnchors`。
				if (isRecord(anchor) && isUuidV7(anchor.operationId))
					references.push({ path: `/anchors/${index}/operationId`, relation: ANCHOR_OPERATION_RELATION, category: 'structural', target: anchor.operationId, resolvedBy: 'contributor' })
				// 錨在名詞上（`shape-anchors.ts`）：名詞的存在、種類和軟刪除照一般規則，欄位在 {@link checkRule}。
				if (isRecord(anchor) && isUuidV7(anchor.nounId))
					references.push({ path: `/anchors/${index}/nounId`, relation: ANCHOR_NOUN_RELATION, category: 'structural', target: anchor.nounId, allowed: ['noun'] })
				// 連到的 Predicate（W-03g1，11 §7.3）：Rule 裡的內嵌元素，兩層解析在 {@link checkRule}；Impact 和只看幾個資源的驗證沿它讀 Predicate 的閉包。
				if (isRecord(anchor) && isUuidV7(anchor.predicate))
					references.push({ path: `/anchors/${index}/predicate`, relation: ANCHOR_PREDICATE_RELATION, category: 'structural', target: anchor.predicate, resolvedBy: 'contributor', element: true })
			}
			// 錨點的 `assume`（W-03g2，D368）：和公式、Predicate 的引用同一套關係，名詞、公式、Predicate 不存在擋 merge、已刪除只警告。
			for (const reference of anchorAssumeReferences(data.anchors)) {
				const allowed = EXPRESSION_REF_TARGET_KINDS[reference.kind]
				const element = reference.kind === 'formula' || reference.kind === 'predicate' || reference.kind === 'output' || reference.kind === 'field' || reference.kind === 'enumValue'
				references.push({ path: reference.path, relation: EXPRESSION_REF_RELATIONS[reference.kind], category: 'structural', target: reference.target, ...(allowed ? { allowed } : { resolvedBy: 'contributor' as const }), ...(element ? { element: true as const } : {}) })
			}
		}
	}
	if (kind === 'feature') {
		// Feature 的關鍵情境 → Scenario（D457、D460）：結構性引用，存在、種類和軟刪除由 {@link checkKeyScenarios} 報 warning，不擋 merge
		// （11 §2〔推得：D439、D453、D457〕、D472）；Impact 不沿它擴散（`workspace-impact.ts` 的 `excludedRelations`）。
		for (const [index, target] of featureKeyScenariosOf(data).entries())
			references.push({ path: `/${FEATURE_KEY_SCENARIOS_FIELD}/${index}`, relation: FEATURE_KEY_SCENARIOS_FIELD, category: 'structural', target, resolvedBy: 'contributor' })
	}
	if (kind === 'scenario') {
		// Scenario 的 `eventPath` → Lifecycle（P1-21，21 §2）：Lifecycle 本身和事件名稱的兩層解析在 {@link checkEventPath}。
		if (isRecord(data.eventPath) && isUuidV7(data.eventPath.lifecycleId))
			references.push({ path: '/eventPath/lifecycleId', relation: 'eventPath.lifecycle', category: 'structural', target: data.eventPath.lifecycleId, resolvedBy: 'contributor' })
		// 引用的範例資料（P1-08，D91）：結構性引用（21 §2），目標的存在、種類和軟刪除由 validate 照 D110、D257 判斷。
		for (const [index, target] of scenarioFixtureRefs(data).entries()) {
			if (isUuidV7(target)) references.push({ path: `/${SCENARIO_FIXTURES_FIELD}/${index}`, relation: SCENARIO_FIXTURES_FIELD, category: 'structural', target, allowed: SCENARIO_FIXTURE_TARGET_KINDS })
		}
		// 例子表（W-03f；21 §2 的 W-03 結構性引用表）：欄 → 名詞、公式、Predicate、決策表的輸出、Lifecycle（兩層解析和種類由例子表的檢查報，
		// `resolvedBy: 'contributor'`）；列的值 → 範例資料（一般規則）。欄和列是內嵌元素（列的唯一範圍是整個 Workspace，D356）。
		for (const reference of examplesReferences(data[EXAMPLES_FIELD])) {
			const element = reference.kind === 'formula' || reference.kind === 'predicate' || reference.kind === 'output' || reference.kind === 'enumValue' || reference.kind === 'field' || reference.kind === 'outcomeValue'
			references.push({ path: reference.path, relation: EXAMPLES_REF_RELATIONS[reference.kind], category: 'structural', target: reference.target, ...(reference.kind === 'fixture' ? { allowed: SCENARIO_FIXTURE_TARGET_KINDS } : { resolvedBy: 'contributor' as const }), ...(element ? { element: true as const } : {}) })
		}
		for (const element of examplesElements(data[EXAMPLES_FIELD])) elements.push({ id: element.id, kind: element.kind, path: element.path })
		// 步驟的引用片段 → 名詞（F-06，21 §2〔推得：D321、D323、D324、D336〕的「Scenario 步驟的引用」，一般規則）：整個 Scenario 每個不同的
		// 目標一筆，位置是第一次出現的片段（和 statement 一樣）。名詞改了引用它的 Scenario 在 Impact（D147）就是靠這一筆。`when` 的引用另外可以指向
		// 受測的操作（D490 (1)）：`when` 和 `given`、`then` 的允許種類不同，各自去重（`given`、`then` 指向操作是種類不對）。
		const seen = new Set<string>()
		for (const slot of fragmentSlots('scenario', data)) {
			const inWhen = slot.path.startsWith('/when/')
			for (const { id: target, index } of fragmentRefs(slot.value)) {
				const key = `${inWhen ? 'when' : 'step'}\u0000${target}`
				if (seen.has(key)) continue
				seen.add(key)
				references.push({ path: `${slot.path}/${index}/ref`, relation: STEP_REF_RELATION, category: 'structural', target, allowed: inWhen ? WHEN_REF_TARGET_KINDS : STEP_REF_TARGET_KINDS })
			}
		}
		if (Object.hasOwn(data, EXAMPLES_FIELD)) {
			const tested = new Set<string>()
			for (const slot of fragmentSlots('scenario', data)) {
				if (!slot.path.startsWith('/when/')) continue
				for (const { id: target, index } of fragmentRefs(slot.value)) {
					if (tested.has(target)) continue
					tested.add(target)
					references.push({ path: `${slot.path}/${index}/ref`, relation: EXAMPLES_OPERATION_RELATION, category: 'structural', target, resolvedBy: 'contributor' })
				}
			}
		}
	}
	if (kind === 'noun') {
		// 名詞 `definition` 的引用片段 → Rule、名詞（F-03，21 §2〔推得：D324〕、D340）：和 statement 相同的一般規則。
		for (const { id: target, index } of fragmentRefs(data.definition))
			references.push({ path: `/definition/${index}/ref`, relation: DEFINITION_REF_RELATION, category: 'structural', target, allowed: FRAGMENT_REF_TARGET_KINDS })
		// 名詞型別的欄位和 enum 值（W-03d，D358）：內嵌元素。
		for (const element of nounTypeElements(data.type)) elements.push({ id: element.id, kind: element.kind === 'field' ? 'nounField' : 'enumValue', path: element.path })
		for (const reference of setReferences(data.type))
			references.push({ path: reference.path, relation: NOUN_SET_OF_RELATION, category: 'structural', target: reference.target, resolvedBy: 'contributor' })
		for (const reference of refReferences(data.type))
			references.push({ path: reference.path, relation: NOUN_REF_RELATION, category: 'structural', target: reference.target, resolvedBy: 'contributor' })
		for (const reference of nounFieldReferences(data.type))
			references.push({ path: reference.path, relation: NOUN_FIELD_NOUN_RELATION, category: 'structural', target: reference.target, resolvedBy: 'contributor' })
		references.push(...perReferences(data, NOUN_PER_RELATION))
		const definedBy = definedByOf(data)
		if (definedBy) references.push({ path: `/${DEFINED_BY_FIELD}/${definedBy.kind}`, relation: NOUN_DEFINED_BY_RELATION, category: 'structural', target: definedBy.target, resolvedBy: 'contributor', element: true })
	}
	if (kind === 'operation') {
		// 操作（D463、D489，`operation.ts`；21 §2「建模擴充新增的結構性引用」）：`params`、`changes`、`returns` → 名詞，`creates` → Lifecycle 照一般規則（不存在、種類不對擋 merge，
		// 已刪除只警告）；`events` → Lifecycle 的兩層解析（事件是公開事件）在 {@link checkOperation}。結果是內嵌元素（元素 ID 在整個 Workspace 不重複，20 §7）。
		for (const reference of operationReferences(data)) {
			if (reference.relation === OPERATION_EVENTS_RELATION) references.push({ path: reference.path, relation: reference.relation, category: 'structural', target: reference.target, resolvedBy: 'contributor' })
			else references.push({ path: reference.path, relation: reference.relation, category: 'structural', target: reference.target, allowed: reference.relation === OPERATION_CREATES_RELATION ? OPERATION_CREATES_TARGET_KINDS : OPERATION_NOUN_TARGET_KINDS })
		}
		for (const [position, outcome] of operationOutcomes(data).entries()) elements.push({ id: outcome.id, kind: OUTCOME_ELEMENT_KIND, path: `/outcomes/${outcomePosition(data, outcome.id) ?? position}` })
	}
	// 名詞的 `key`（F-02，名稱空間，D324、D341；`names.ts`）：衍生索引的名稱索引，`validate` 報重複。
	const names = definedNames(kind, resource.id, data)
	// 名詞有沒有操作會改（`noun-state-check.ts`）：只有寫了 `per` 或 `outside` 的要看。
	const readReferrers = kind === 'noun' && (Object.hasOwn(data, PER_FIELD) || Object.hasOwn(data, OUTSIDE_FIELD)) ? { readReferrers: ['operation'] } : {}
	// 主張讀到的名詞是不是存下來的，要看有沒有操作會改它（17 §2）。
	const closureReferrers = kind === 'rule' && statedClaims(data.expression).length > 0 ? { closureReferrers: ['operation'] } : {}
	return { diagnostics, references, ...readReferrers, ...closureReferrers, ...(parent ? { parent } : {}), ...(names.length > 0 ? { names } : {}), ...(elements.length > 0 ? { elements } : {}) }
}

/** `per` 的引用（沒有寫、是 `"system"` 時是空的）。 */
function perReferences(data: JsonObject, relation: string): ContributedResource['references'] {
	const target = perTarget(data.per)
	return target ? [{ path: target.path, relation, category: 'structural', target: target.id, resolvedBy: 'contributor' }] : []
}

/** 操作的 `params`、`changes`、`returns` 允許的目標（名詞）和 `creates` 允許的目標（Lifecycle）。 */
const OPERATION_NOUN_TARGET_KINDS: readonly string[] = Object.freeze(['noun'])
const OPERATION_CREATES_TARGET_KINDS: readonly string[] = Object.freeze([LIFECYCLE_RESOURCE_KIND])

/** 結果在 `outcomes` 裡的位置（格式不對的筆也算位置）。 */
function outcomePosition(data: JsonObject, id: string): number | undefined {
	const list = Array.isArray(data.outcomes) ? data.outcomes : []
	const position = list.findIndex(item => isRecord(item) && item.id === id)
	return position < 0 ? undefined : position
}

/**
 * 操作的檢查：結果觸發的事件的兩層解析（D489 (3)，`operation.ts` 的 `operationEventFindings`），和結果的合成的檢查（D463 (3)，`operation-composition.ts`；
 * 同一個 ID 有好幾份檔案時只檢查索引裡的第一份）。合成要讀錨在這個操作上的 Rule，所以只看幾個資源的驗證寫到操作時一起讀那些 Rule 和它們的閉包
 * （{@link SEMANTIC_INDEX_CONTRIBUTORS} 的 `checksReferrers`、`followsReferrers`）。
 */
async function checkOperation(resource: IndexedResource, index: DerivedIndex, context: ValidationContext): Promise<readonly ValidationDiagnostic[]> {
	const found: ValidationDiagnostic[] = operationEventFindings(resource.data, id => indexedLifecycle(index, id), { sourceDeleted: resource.deleted, modelOf: lifecycleModelOf }).map(finding => ({ ...finding, file: resource.file, node: resource.id }))
	if (!resource.deleted && fullSemanticCheck('operation', resource).length === 0 && indexWorld(index).operation(resource.id)?.file === resource.file) {
		for (const finding of await operationCompositionFindings(indexWorld(index), resource.id, context.lifecycles?.(index) ?? indexLifecycleResolver(index))) found.push({ ...finding, file: resource.file, node: resource.id })
		// 事件在可達的快照不可用又沒有 `whenUnavailable`（D463 (3)，`operation-lifecycle.ts`）：讀事件的 Lifecycle（結構性引用，只看幾個資源的驗證照樣讀得到）。
		for (const finding of operationAvailabilityFindings(indexWorld(index), resource.id)) found.push({ ...finding, file: resource.file, node: resource.id })
		// 別的操作改了這個操作回傳的名詞，或反過來（D515，`operation-returns.ts`）。
		for (const finding of [...returnedElsewhereFindings(indexWorld(index), resource.id), ...computedParamFindings(indexWorld(index), resource.id)]) found.push({ ...finding, file: resource.file, node: resource.id })
		// `creates` 建立的是哪一個主體、`whenExists`（17 §1.2、§1.4，`operation-creates.ts`）。
		for (const finding of createsFindings(indexWorld(index), resource.id)) found.push({ ...finding, file: resource.file, node: resource.id })
		// 系統自己挑的值（D524，`operation-choices.ts`）。
		for (const finding of choiceFindings(indexWorld(index), resource.id)) found.push({ ...finding, file: resource.file, node: resource.id })
		// 列在 `changes`、`returns`、沒有寫怎麼算的名詞（`operation-returns.ts`）。
		for (const finding of [...changedValueFindings(indexWorld(index), resource.id), ...returnedValueFindings(indexWorld(index), resource.id)]) found.push({ ...finding, file: resource.file, node: resource.id })
		// 同一個結果的好幾個 `effect` 改同一份清單（`effect-values.ts`）。
		for (const finding of listEffectFindings(indexWorld(index), resource.id)) found.push({ ...finding, file: resource.file, node: resource.id })
	}
	return found
}

/** 一份索引的公式和 Predicate 看到的 Workspace（每份索引建一次）。 */
export function indexWorld(index: DerivedIndex): ExpressionWorld {
	let world = worlds.get(index)
	if (!world) worlds.set(index, world = new ExpressionWorld(worldResources(index.resources)))
	return world
}
const worlds = new WeakMap<DerivedIndex, ExpressionWorld>()

/** Rule 的檢查：決策表（P1-20）和錨點的兩層解析（P1-18；D110、D257）。 */
async function checkRule(resource: IndexedResource, index: DerivedIndex, context: ValidationContext): Promise<readonly ValidationDiagnostic[]> {
	const found: ValidationDiagnostic[] = []
	const deleted = resourceDeleted(index, resource)
	// 表格本身不合法的已經在 schema 診斷裡（`validateSemanticData`）。同一個 ID 有好幾份 Rule 檔時只檢查索引裡的第一份（和公式一樣）。
	if (Object.hasOwn(resource.data, 'decisionTable') && validateDecisionTable(resource.data.decisionTable, '/decisionTable', localDefinitionTypes(resource.data.expression)).length === 0 && indexWorld(index).rule(resource.id)?.file === resource.file) {
		const checked = await checkDecisionTable(resource.data.decisionTable as unknown as StoredDecisionTable, { world: indexWorld(index), lifecycles: context.lifecycles?.(index) ?? indexLifecycleResolver(index), rule: resource.id }, '/decisionTable')
		for (const finding of checked.findings) {
			if (deleted && finding.level === 'advisory') continue
			const { level, ...diagnostic } = finding
			// 已軟刪除的 Rule 上的錯誤只警告（21 §4〔共識：D257〕、D376）。
			const mapped = deleted && (level === 'error' || level === 'invalid') ? 'warning' : LEVELS[level]
			found.push({ ...diagnostic, level: mapped, file: resource.file, node: resource.id })
		}
	}
	// 公式、Predicate 和決策表的輸入欄經過名詞的 `definedBy` 或決策表輸出的依賴循環（D468，B 級）：同一個 ID 有好幾份 Rule 檔時只檢查索引裡的第一份。
	if (indexWorld(index).rule(resource.id)?.file === resource.file) {
		for (const finding of cycleFindings(indexWorld(index), { kind: 'rule', id: resource.id })) found.push({ ...finding, level: deleted ? 'warning' : 'error', file: resource.file, node: resource.id })
	}
	found.push(...anchorFindingsIn(resource, index))
	found.push(...shapeAnchorFindings(resource, indexWorld(index), deleted))
	found.push(...operationRuleFindings(resource, index))
	found.push(...triggeredEventAnchorFindings(resource, index))
	found.push(...anchorPredicateFindings(resource, index))
	found.push(...anchorAssumeFindings(resource, index))
	found.push(...idLikeFindings(resource, index, 'rule'))
	found.push(...unmarkedNumberFindings(resource, index))
	// 公式和 Predicate（W-03d）：兩層的引用、種類，以及閉包用到別的資源時的組合錯誤（21 §4、D110、D359）。內容本身不合法的已經在 schema
	// 診斷裡；同一個 ID 有好幾份 Rule 檔時只檢查索引裡的第一份。
	if (Object.hasOwn(resource.data, 'expression') && diagnosticsFree(resource) && indexWorld(index).rule(resource.id)?.file === resource.file) {
		for (const finding of ruleCompositionFindings(indexWorld(index), resource.id, undefined, id => setOfTarget(index, id))) found.push({ ...finding, file: resource.file, node: resource.id })
		// 效果（D463）：兩層的引用、型別和單位，`set` 寫了有 `definedBy` 的名詞。
		for (const finding of effectCompositionFindings(indexWorld(index), resource.id)) found.push({ ...finding, file: resource.file, node: resource.id })
		// 主張（17 §9.2）：引用、`for`、`assume` 和 `{ happens }`。
		for (const finding of claimFindings(indexWorld(index), resource.id)) found.push({ ...finding, file: resource.file, node: resource.id })
	}
	return found
}

/**
 * 錨在操作上的 Rule 要讀操作才知道的問題（B 級；Rule 實際上已刪除時降成 warning，D257）：
 * - 效果的 `set` 改了那個結果的 `changes`、`returns` 都沒列的名詞（`effect.change_unlisted`，11 §7.3〔共識：D463〕）。結果所在的操作照這條 Rule 的 `effect` 錨點找；
 *   操作或結果解析不到時由錨點的兩層解析報（`anchor.operation_*`、`anchor.outcome_*`），這裡不重複報。
 * - `condition`、`permission` 錨點連到的 Predicate 讀了這個操作的結果會改到的 Lifecycle 狀態（不限寫法：閉包裡的 `{ state }`，或沿決策表的輸出、由定義算出的名詞讀到
 *   那份 Lifecycle 的欄或狀態）（`anchor.operation_reads_triggered_state`，
 *   11 §7.3〔共識：D463、D503 (3)〕）：條件在操作之前判斷。決定結果的決策表（D489 (2)，錨點不寫 `predicate`）讀什麼就是條件讀什麼，位置是讀它的那一欄；操作欄確定不屬於這個操作的列看的欄不算
 *   （{@link columnsLookedAt}），同一欄對好幾個錨點、操作都不對時是一筆。照 member 分：結果的任何一個事件送得到的 member（{@link membersReached}）不能讀，其他 member 可以讀，讀到的是操作之前的狀態；根是 FSM 時整份不能讀。
 * - 讀了這個操作會回傳（`returns`）、沒有 `definedBy` 的名詞（D515；有 `definedBy` 的操作前也照定義算）：`condition`、`permission` 的 Predicate 或決定結果的決策表（`anchor.operation_reads_returned_noun`），`effect` 的 `set`
 *   （`effect.reads_returned_noun`；list 的 `map` 讀它自己原來的值，也算）。都沿公式、`definedBy`、決策表的輸出往上找，訊息說出是經過哪個名詞讀到的。回傳的值操作之後才有，這些都用操作前的值算。
 * - 讀了系統挑的名詞、這裡卻沒有它的值（D524 (6)）：`condition`、`permission` 讀這個操作挑的任何名詞，`choice`、`invariant` 讀只有別的結果才挑的（`anchor.operation_reads_chosen_noun`），`effect` 讀它的結果沒有挑的
 *   （`effect.reads_unpicked_noun`）。
 * - 五種都一樣：讀了別的操作挑的、在這個操作裡沒有來源的名詞（D528，`unsourcedNouns`；`anchor.operation_reads_unsourced_noun`、`effect.reads_unsourced_noun`）。
 */
function operationRuleFindings(resource: IndexedResource, index: DerivedIndex): readonly ValidationDiagnostic[] {
	const anchors = anchorsOf(resource.data)
	if (!anchors.some(isOperationAnchor)) return []
	const level = resourceDeleted(index, resource) ? 'warning' as const : 'error' as const
	const found: ValidationDiagnostic[] = []
	const operationOf = (id: string) => {
		const target = indexedOperation(index, id)
		return target?.kind === 'operation' && target.data !== undefined ? target.data : undefined
	}
	const world = indexWorld(index)
	/** 讀到沒有來源的名詞（D528）的訊息。 */
	const unsourced = (operation: string, noun: string, through: readonly string[], who: string, { code, path }: Readonly<{ code: string; path: string }>) => {
		const shown = world.keyOf(noun) ?? noun
		const pickers = nounUses(world).choices.get(noun)!.map(id => operationName(world, id))
		found.push({ level, code, path, target: noun, message: `${who} reads ${shownRead(world, noun, through)}, which only the operation${pickers.length === 1 ? '' : 's'} ${pickers.join(', ')} let${pickers.length === 1 ? 's' : ''} the system pick. A picked value belongs to the one call that picks it and is not stored, so nothing gives ${shown} a value in the operation ${operationName(world, operation)}. If the caller gives it, list it in the params; if the system picks it here too, list it in the choices of the outcome; if it is the value picked earlier, let an effect of the operation that picks it store it in another noun, and read that noun (11 §2, D528).`, file: resource.file, node: resource.id })
	}
	const effectAnchors = anchors.filter(isOperationAnchor).filter(anchor => anchor.kind === 'effect' && anchor.outcome !== undefined)
	for (const effect of ruleEffects(resource.data.expression)) {
		const anchor = effectAnchors.find(item => item.outcome === effect.outcome)
		const data = anchor ? operationOf(anchor.operationId) : undefined
		const outcome = data === undefined ? undefined : operationOutcomes(data).find(item => item.id === effect.outcome)
		if (!anchor || !outcome) continue
		for (const noun of Object.keys(effect.set)) {
			// 清單的形狀不對（手改 Git）時不知道列了什麼，A 級已經報了。
			if (outcomeRepaired(outcome) || outcome.changes.includes(noun) || outcomeReturns(outcome, noun)) continue
			// 操作用到 `returns` 時訊息兩種都說；沒有用到的操作訊息照舊。
			const [missing, fix] = returnedNouns(operationOutcomes(data)).size > 0
				? ['which is in neither that outcome\'s changes nor its returns', `add it to the changes (stored data) or the returns (given to the caller) of ${outcome.key}`]
				: ['which is not in that outcome\'s changes', `add it to the changes of ${outcome.key}`]
			found.push({ level, code: 'effect.change_unlisted', path: jsonPointer(`${effect.path}/set`, noun), target: noun, message: `The effect for the outcome ${outcome.key} sets ${world.keyOf(noun) ?? noun}, ${missing}; ${fix} on the operation ${anchor.operationId}, or leave it out of the effect (11 §7.3, D463).`, file: resource.file, node: resource.id })
		}
		for (const [noun, { path, through }] of returnedReadByEffect(world, effect, unpickedByEffect(world, anchor.operationId, outcome.id))) {
			const picking = world.operation(anchor.operationId)!.outcomes.filter(item => chosenNouns(item).includes(noun)).map(item => item.key).join(', ')
			found.push({ level, code: 'effect.reads_unpicked_noun', path, target: noun, message: `The effect for the outcome ${outcome.key} reads ${shownRead(world, noun, through)}, which the system picks only in the outcome ${picking}, so it has no value here. Add it to the choices of ${outcome.key}, or read something else (11 §7.3, D524).`, file: resource.file, node: resource.id })
		}
		for (const [noun, { path, through }] of returnedReadByEffect(world, effect, unsourcedNouns(world, anchor.operationId))) unsourced(anchor.operationId, noun, through, `The effect for the outcome ${outcome.key}`, { code: 'effect.reads_unsourced_noun', path })
		for (const [noun, { path, through }] of returnedReadByEffect(world, effect, returnedOnlyAfter(world, anchor.operationId))) {
			const shown = world.keyOf(noun) ?? noun
			const own = Object.hasOwn(effect.set, noun) && isListChange(effect.set[noun]) && path.startsWith(jsonPointer(`${effect.path}/set`, noun))
			found.push({ level, code: 'effect.reads_returned_noun', path, target: noun, message: `The effect for the outcome ${outcome.key} reads ${shownRead(world, noun, through)}, which the operation ${anchor.operationId} returns: a returned value exists only after the outcome, and an effect reads the values before the operation. ${own ? `map and edit change the items the list already has, and ${shown} has none before the operation. ${replaceable(world.noun(noun)!.type as StoredListType) ? 'Set the whole list to a list formula ({ formula: <name> }) instead' : `The items of ${shown} hold a list, or a set of texts, integers or refs, and a list with such items cannot be replaced by a formula yet: take ${shown} out of the effect and say what it contains in the statement of a Rule`}` : `Read what ${shown} is computed from instead${holdsInnerList(world.noun(noun)?.type) ? `; for the list in it ${NO_INNER_LIST}` : ''}`} (11 §2, §7.3).`, file: resource.file, node: resource.id })
		}
	}
	/** 決定結果的決策表（D489 (2)），和它的欄讀到的不能讀的狀態：同一欄、同一份 Lifecycle 一筆，記下是對哪些操作。 */
	const deciding = tableDecidesOutcome(resource.data) ? world.decisionTableOf(resource.id) : undefined
	const columnsRead = new Map<string, Readonly<{ column: ReadColumn; kind: 'triggered' | 'created'; lifecycleId: string; operations: Map<string, string> }>>()
	const noteColumn = (column: ReadColumn, kind: 'triggered' | 'created', lifecycleId: string, operation: string, what: string) => {
		const key = `${column.position}\u0000${kind}\u0000${lifecycleId}`
		const entry = columnsRead.get(key) ?? { column, kind, lifecycleId, operations: new Map<string, string>() }
		entry.operations.set(operation, what)
		columnsRead.set(key, entry)
	}
	for (const [position, anchor] of anchors.entries()) {
		if (!isOperationAnchor(anchor) || anchor.kind === 'effect') continue
		const data = operationOf(anchor.operationId)
		if (data === undefined) continue
		const reading = `This ${anchor.kind} of the operation ${operationName(world, anchor.operationId)}${anchor.predicate === undefined ? ' is decided by a table that' : ''}`
		for (const [noun, through] of nounsReadByAnchor(world, resource.id, resource.data, anchor, unsourcedNouns(world, anchor.operationId))) unsourced(anchor.operationId, noun, through, reading, { code: 'anchor.operation_reads_unsourced_noun', path: `/anchors/${position}${anchor.predicate === undefined ? '' : '/predicate'}` })
		if (anchor.kind === 'invariant') {
			// 只有別的結果才挑的名詞，這個結果之後沒有它的值（D524 (6)）。操作後的值照規則讀，其他的讀法不限制。
			const outcome = operationOutcomes(data).find(item => item.id === anchor.outcome)
			if (!outcome || outcomeRepaired(outcome)) continue
			for (const [noun, through] of nounsReadByAnchor(world, resource.id, resource.data, anchor, unpickedByEffect(world, anchor.operationId, outcome.id))) {
				const picking = operationOutcomes(data).filter(item => chosenNouns(item).includes(noun)).map(item => item.key).join(', ')
				found.push({ level, code: 'anchor.operation_reads_chosen_noun', path: `/anchors/${position}/predicate`, target: noun, message: `This invariant of the outcome ${outcome.key} reads ${shownRead(world, noun, through)}, which the system picks only in the outcome ${picking}, so it has no value after ${outcome.key}. Anchor the invariant on ${picking}, add the noun to the choices of ${outcome.key}, or read something else (11 §2, D524).`, file: resource.file, node: resource.id })
			}
			continue
		}
		if (anchor.kind === 'choice') for (const finding of choiceAnchorFindings(world, anchor, `/anchors/${position}`)) found.push({ ...finding, level, file: resource.file, node: resource.id })
		else for (const [noun, through] of returnedReadByCondition(world, resource.id, resource.data, anchor, operationChoices(operationOutcomes(data)))) {
			found.push({ level, code: 'anchor.operation_reads_chosen_noun', path: `/anchors/${position}${anchor.predicate === undefined ? '' : '/predicate'}`, target: noun, message: `This ${anchor.kind} of the operation ${anchor.operationId} ${anchor.predicate === undefined ? 'is decided by a table that reads' : 'reads'} ${shownRead(world, noun, through)}, which the system picks only after an outcome is selected; a ${anchor.kind} is judged before that. State what the pick must meet in a Rule anchored as { operationId, kind: "choice", outcome, predicate } instead (11 §7.3, D524).`, file: resource.file, node: resource.id })
		}
		// 決定結果的決策表（D489 (2)）：錨點不寫 `predicate`，表的欄讀什麼就是條件讀什麼。
		for (const [noun, through] of returnedReadByCondition(world, resource.id, resource.data, anchor, returnedOnlyAfter(world, anchor.operationId))) {
			const shown = world.keyOf(noun) ?? noun
			found.push({ level, code: 'anchor.operation_reads_returned_noun', path: `/anchors/${position}${anchor.predicate === undefined ? '' : '/predicate'}`, target: noun, message: `This ${anchor.kind} of the operation ${anchor.operationId} ${anchor.predicate === undefined ? 'is decided by a table that reads' : 'reads'} ${shownRead(world, noun, through)}, which an outcome of that operation returns; a condition or permission is judged before the operation, and a returned value exists only after it. Read what ${shown} is computed from instead (11 §2, §7.3).`, file: resource.file, node: resource.id })
		}
		if (anchor.predicate === undefined) {
			if (deciding) {
				for (const { states, ...column } of columnStatesRead(world, deciding, columnsLookedAt(deciding.table, resource.data.anchors, anchor.operationId))) {
					const { changed, created } = forbiddenStates(world, data, anchor.kind, states)
					for (const [lifecycleId, what] of changed) noteColumn(column, 'triggered', lifecycleId, anchor.operationId, what)
					for (const lifecycleId of created) noteColumn(column, 'created', lifecycleId, anchor.operationId, '')
				}
			}
			continue
		}
		// 不限寫法（D463 (2)）：直接讀狀態，或沿決策表的輸出、由定義算出的名詞讀到有那份 Lifecycle 的欄、讀它的狀態的上游。
		const { changed, created } = forbiddenStates(world, data, anchor.kind, statesReadBy(world, { kind: 'definition', id: anchor.predicate }))
		for (const lifecycleId of created)
			found.push({ level, code: 'anchor.operation_reads_created_state', path: `/anchors/${position}/predicate`, target: lifecycleId, message: `This ${anchor.kind} of the operation ${anchor.operationId} reads the state of the Lifecycle ${lifecycleId}, whose new subject an outcome of that operation creates; before the operation the subject does not exist, so this ${anchor.kind} cannot read its state (11 §7.3, D463, D493).`, file: resource.file, node: resource.id })
		for (const [lifecycleId, what] of changed)
			found.push({ level, code: 'anchor.operation_reads_triggered_state', path: `/anchors/${position}/predicate`, target: lifecycleId, message: `This ${anchor.kind} of the operation ${operationName(world, anchor.operationId)} reads ${what}. ${CHANGED_STATE_FIX}`, file: resource.file, node: resource.id })
	}
	const names = deciding && columnsRead.size > 0 ? decisionTableColumnNames(deciding.table, world, id => world.lifecycle(id)?.model, resource.data.anchors) : []
	for (const { column, kind, lifecycleId, operations } of columnsRead.values()) {
		const ids = [...operations.keys()]
		const shown = names.find(item => item.id === column.id)?.display
		const who = `The column${shown === undefined ? '' : ` ${shown}`} of the table that decides the operation${ids.length === 1 ? '' : 's'} ${ids.map(id => operationName(world, id)).join(', ')}`
		const base = { level, path: `/decisionTable/inputs/${column.position}`, target: lifecycleId, file: resource.file, node: resource.id }
		if (kind === 'created') found.push({ ...base, code: 'anchor.operation_reads_created_state', message: `${who} reads the state of the Lifecycle ${lifecycleId}, whose new subject an outcome creates; before the operation the subject does not exist, so its state cannot decide the outcome (11 §7.3, D463, D489, D493).` })
		else found.push({ ...base, code: 'anchor.operation_reads_triggered_state', message: `${who} reads ${ids.length === 1 ? operations.get(ids[0]!)! : ids.map(id => `for ${operationName(world, id)}, ${operations.get(id)!}`).join('; ')}. ${CHANGED_STATE_FIX}` })
	}
	return found
}

/** 決策表的一欄：ID 和在 `inputs` 的位置。 */
type ReadColumn = Readonly<{ id: string; position: number }>

const CHANGED_STATE_FIX = 'A condition or permission is judged before the operation, so it cannot depend on a state the operation changes; whenUnavailable gives the outcome when an event is not available. A member that no event of the operation reaches can be read (11 §7.3, D463, D503).'

/**
 * 一個條件讀到的狀態（`reads`）裡不能讀的（依 Lifecycle 的 ID 排）。`changed`：會被這個操作改到的（{@link changedStatesRead}）；系統挑值（`choice`）時讀的是操作前的狀態，不是用狀態決定結果，所以可以讀。
 * `created`：這個操作 `creates` 的 Lifecycle（D493 (3)），建立之前主體還不存在，哪一個 member 都不能讀；同一份也被觸發、讀到會改到的 member 時只算 `changed`。
 */
function forbiddenStates(world: ExpressionWorld, data: JsonObject, kind: OperationAnchor['kind'], reads: readonly StateRead[]): Readonly<{ changed: ReadonlyMap<string, string>; created: readonly string[] }> {
	if (reads.length === 0) return { changed: new Map(), created: [] }
	const targets = (relation: string) => [...new Set(operationReferences(data).filter(reference => reference.relation === relation).map(reference => reference.target))].sort()
	const triggered = targets(OPERATION_EVENTS_RELATION)
	const changed = kind === 'choice' ? new Map<string, string>() : changedStatesRead(world, data, triggered, reads)
	const created = targets(OPERATION_CREATES_RELATION).filter(id => !(kind === 'choice' ? triggered.includes(id) : changed.has(id)) && reads.some(state => state.lifecycleId === id))
	return { changed, created }
}

/**
 * 操作的條件讀到的狀態裡，這個操作會改到的（D463 (2)、D503 (3)）：觸發的 Lifecycle → 讀到哪些 member、哪些事件送得到它們（訊息的一段）。Lifecycle、事件解析不到，或結果的 `events` 讀不懂時
 * 不知道會改到哪裡，整份都算。
 */
function changedStatesRead(world: ExpressionWorld, data: JsonObject, triggered: readonly string[], reads: readonly StateRead[]): ReadonlyMap<string, string> {
	const found = new Map<string, string>()
	const outcomes = operationOutcomes(data)
	for (const lifecycleId of triggered) {
		const read = reads.filter(state => state.lifecycleId === lifecycleId)
		if (read.length === 0) continue
		const entry = world.lifecycle(lifecycleId)
		const model = entry?.model
		const shown = `the Lifecycle ${lifecycleId}`
		const events = [...new Set(outcomes.flatMap(outcome => (outcome.events ?? []).filter(event => event.lifecycleId === lifecycleId).map(event => event.event)))]
		if (!model || outcomes.some(outcomeEventsRepaired) || events.some(event => !model.publicEvents.has(event))) {
			found.set(lifecycleId, `the state of ${shown}, and which part of it the events of the operation change is not known`)
			continue
		}
		const names = (items: readonly string[]) => items.map(event => model.eventKey(event) ?? event).join(', ')
		if (model.rootKind === 'fsm') {
			found.set(lifecycleId, `the state of ${shown}, which the operation changes with ${names(events)}`)
			continue
		}
		const reached = new Map(events.map(event => [event, new Set(membersReached(model, event).map(path => path.join('.')))]))
		const members = read.flatMap(({ member }) => {
			const by = events.filter(event => reached.get(event)!.has((member ?? []).join('.')))
			return by.length === 0 ? [] : [`${model.displayMember(member ?? [])} (${names(by)} reach${by.length === 1 ? 'es' : ''} it)`]
		})
		if (members.length > 0) found.set(lifecycleId, `the state of ${members.length === 1 ? 'the member' : 'the members'} ${members.sort().join(', ')} of ${shown}, which the operation changes`)
	}
	return found
}

/**
 * 錨在由操作觸發的事件上的錨點（D463 (4)：由操作觸發的事件，錨點只寫在操作上；一個事件要嘛由操作觸發，要嘛是環境事件）：B 級（資料不一致，兩個變更集各自加時也會出現，
 * D472 (B)），四種事件錨點都算（`anchor.event_triggered_by_operation`，位置是錨點的 `event`）；Rule 實際上已刪除時降成 warning（D257）。觸發看沒有軟刪除的操作，
 * Lifecycle 已軟刪除時不報（錨點另外警告）。只看幾個資源的驗證寫到 Rule 時，一起讀觸發同一份 Lifecycle 的事件的操作（`targetReferrers` 的 `anchors.lifecycle`）。
 */
function triggeredEventAnchorFindings(resource: IndexedResource, index: DerivedIndex): readonly ValidationDiagnostic[] {
	const anchors = anchorsOf(resource.data)
	if (!anchors.some(anchor => !isOperationAnchor(anchor) && typeof anchor.event === 'string')) return []
	const world = indexWorld(index)
	const level = resourceDeleted(index, resource) ? 'warning' as const : 'error' as const
	const found: ValidationDiagnostic[] = []
	for (const [position, anchor] of anchors.entries()) {
		if (isOperationAnchor(anchor) || typeof anchor.event !== 'string' || typeof anchor.lifecycleId !== 'string') continue
		const lifecycle = world.lifecycle(anchor.lifecycleId)
		if (!lifecycle || lifecycle.deleted) continue
		const triggers = lifecycleTriggers(world, anchor.lifecycleId).get(anchor.event)
		if (!triggers || triggers.length === 0) continue
		const operations = [...new Set(triggers.map(item => operationKey(world, item.operation)))].sort()
		const shown = lifecycle.model?.eventKey(anchor.event) ?? anchor.event
		const where = operations.length === 1 ? 'it' : 'one of them'
		// 操作不收 `data`：資料上的後果是 `effect`，資料合不合法是 `condition`（11 §7.3，D463）。條件的 `outcome` 只有用決策表決定結果時不寫（D489 (1)）。
		const refusing = 'outcome: <the failure outcome when it does not hold> } (without outcome when the decision table of this Rule decides the outcome)'
		const how = anchor.kind === 'data'
			? `anchor what this Rule says happens to the data on ${where} with { operationId, kind: "effect", outcome }, or which data it accepts with { operationId, kind: "condition", ${refusing}`
			: `anchor this ${anchor.kind} Rule on ${where} with { operationId, kind, ${anchor.kind === 'condition' || anchor.kind === 'permission' ? refusing : 'outcome }'}`
		found.push({ level, code: 'anchor.event_triggered_by_operation', path: `/anchors/${position}/event`, target: anchor.lifecycleId, message: `The event ${shown} of the Lifecycle ${anchor.lifecycleId} is triggered by the operation${operations.length === 1 ? '' : 's'} ${operations.join(', ')}, so its anchors belong on the operation: ${how} (an event is either triggered by operations or an environment event, 11 §7.3, D463).`, file: resource.file, node: resource.id })
	}
	return found
}

/** 操作的 `key`（讀不到時是 ID）。 */
function operationKey(world: ExpressionWorld, id: string): string {
	const key = world.operation(id)?.data.key
	return typeof key === 'string' ? key : id
}

/** 主張的診斷加上所在的資源。執行主張的地方沒有結果（`ClaimRunError`，例如 worker 死掉）時丟出去，不能當成沒有矛盾；不等的閘門不會走到（D499）。 */
const placed = (resource: IndexedResource, findings: readonly (Diagnostic & Readonly<{ level: 'advisory' }>)[]): readonly ValidationDiagnostic[] => findings.map(finding => ({ ...finding, file: resource.file, node: resource.id }))

/**
 * 一條 Rule 的主張（{@link IndexContributor.claims}）：公式、Predicate、性質（W-03g2，11 §6）；寫了 `assume` 的 invariant 錨點，只有算進來的才抽樣（`invariant-anchors.ts`：
 * Lifecycle 存在而且沒有軟刪除、錨定處解析得到、Predicate 現存）；`effect` 會不會讀到沒給的值（D498 (1)）和錨在操作上的 invariant 在結果的 `effect` 之後的證明（D464 (2)、D495，都在 `operation-conclusions.ts`，讀錨在同一個操作上的
 * Rule，{@link SEMANTIC_INDEX_CONTRIBUTORS} 的 `targetReferrerKinds`）。都是建議性診斷。內容本身不合法的、已刪除的、同一個 ID 的第二份檔案不檢查。
 */
async function ruleClaims(resource: IndexedResource, index: DerivedIndex, context: ValidationContext): Promise<readonly ValidationDiagnostic[]> {
	const world = indexWorld(index)
	if (world.rule(resource.id)?.file !== resource.file || resourceDeleted(index, resource)) return []
	const found: ValidationDiagnostic[] = []
	const anchors = anchorsOf(resource.data)
	if (anchors.some(anchor => anchor.assume !== undefined)) {
		const counted = new Set(indexInvariantAnchors(index).ofRule(resource.id).map(anchor => anchor.index))
		for (const [position, anchor] of anchors.entries()) {
			if (anchor.kind !== 'invariant' || anchor.predicate === undefined || anchor.assume === undefined || !counted.has(position)) continue
			found.push(...placed(resource, await anchorSamplingFindings(world, resource.id, position, context.claims)))
		}
	}
	if (!diagnosticsFree(resource)) return found
	if (Object.hasOwn(resource.data, 'expression'))
		found.push(...placed(resource, await ruleSamplingFindings(world, resource.id, context.claims)), ...placed(resource, rankTieFindings(world, resource.id)))
	const lifecycles = context.lifecycles?.(index) ?? indexLifecycleResolver(index)
	found.push(...placed(resource, await effectValueFindings(world, resource.id, lifecycles, context.claims)))
	found.push(...placed(resource, await invariantProofFindings(world, resource.id, lifecycles, context.claims)))
	return found
}

/**
 * 狀態模型的主張（17 §2、§9.2；`state-claim-findings.ts`）的診斷，位置在這個資源的。一次驗證算一份，Rule、操作和名詞各拿自己的：同一個名詞沒寫 `per`，好幾條主張牽連到時只報一筆。
 * 還沒有開放，所以平常一筆都沒有。
 */
const stateFindings = async (resource: IndexedResource, index: DerivedIndex, context: ValidationContext): Promise<readonly ValidationDiagnostic[]> => (await stateClaimFindings(index, context)).get(resource.file) ?? []

/** 一個操作的主張：同一個結果的兩個 `effect` 不一致（D464 (2)、D495，`operation-conclusions.ts`），系統挑不挑得到值（D524，`choice-checks.ts`），操作後的值合不合型別（D519，`effect-results.ts`），和有沒有輸入選得到每個結果（D531，`outcome-selection.ts`）。 */
async function operationClaims(resource: IndexedResource, index: DerivedIndex, context: ValidationContext): Promise<readonly ValidationDiagnostic[]> {
	const world = indexWorld(index)
	if (resource.deleted || fullSemanticCheck('operation', resource).length > 0 || world.operation(resource.id)?.file !== resource.file) return []
	const lifecycles = context.lifecycles?.(index) ?? indexLifecycleResolver(index)
	const selection = await outcomeSelectionFindings(world, resource.id, lifecycles, context.claims, context.exampleRows ? async () => (await scenarioExamples(index, context)).selected.get(resource.id) ?? new Set() : undefined)
	return placed(resource, [...await effectConflictFindings(world, resource.id, lifecycles, context.claims), ...await choiceCheckFindings(world, resource.id, lifecycles, context.claims, selection.never), ...await effectResultFindings(world, resource.id, lifecycles, context.claims), ...selection.findings])
}

/** invariant 錨點連到的 Predicate 的兩層解析（W-03g1，`anchors.ts` 的 `resolveAnchorPredicates`；D110、D257）。 */
function anchorPredicateFindings(resource: IndexedResource, index: DerivedIndex): readonly ValidationDiagnostic[] {
	const anchors = anchorsOf(resource.data)
	if (!anchors.some(anchor => anchor.predicate !== undefined)) return []
	const world = indexWorld(index)
	const targetOf = (id: string): AnchorPredicateTarget => {
		const definition = world.definition(id)
		if (definition) return definition.kind === 'predicate' ? { kind: 'predicate', deleted: definition.deleted, rule: definition.rule } : { kind: definition.kind }
		const kind = index.resolve(id)[0]?.kind ?? index.elements.get(id)?.[0]?.kind
		return kind === undefined ? undefined : { kind }
	}
	return resolveAnchorPredicates(anchors, targetOf, { sourceDeleted: resourceDeleted(index, resource) }).map(finding => ({ ...finding, file: resource.file, node: resource.id, target: anchors[Number(finding.path.split('/')[2])]!.predicate! }))
}

/**
 * invariant 錨點的 `assume`（W-03g2；11 §6「抽樣和 `assume`」〔共識：D368〕）：`assume` 和連到的 Predicate 組合起來的錯誤（error，擋 merge；Rule 實際上已刪除時
 * 只警告）。在 `assume` 下抽樣的結果是主張（{@link ruleClaims}）。同一個 ID 有好幾份 Rule 檔時只檢查索引裡的第一份。
 */
function anchorAssumeFindings(resource: IndexedResource, index: DerivedIndex): readonly ValidationDiagnostic[] {
	const anchors = anchorsOf(resource.data)
	if (!anchors.some(anchor => anchor.assume !== undefined)) return []
	const world = indexWorld(index)
	if (world.rule(resource.id)?.file !== resource.file) return []
	const found: ValidationDiagnostic[] = []
	for (const [position, anchor] of anchors.entries()) {
		if (anchor.kind !== 'invariant' || anchor.predicate === undefined || anchor.assume === undefined) continue
		for (const finding of compileAnchorAssume(world, resource.id, anchor.predicate, anchor.assume, `/anchors/${position}/assume`).findings) found.push({ ...finding, file: resource.file, node: resource.id })
	}
	return found
}

/** 一份 Rule 的 `expression` 本身通過寫入時的檢查（繞過服務的檔案不分析，schema 診斷已經報了）。 */
function diagnosticsFree(resource: IndexedResource): boolean {
	return !fullSemanticCheck('rule', resource).some(item => item.path.startsWith('/expression'))
}

const fullChecks = new WeakMap<IndexedResource, readonly Diagnostic[]>()

/**
 * 節點內容兩級都檢查的結果（`validateSemanticData` 的 `'all'`），每個索引裡的資源算一次：B 級的資料不一致（{@link dataInconsistencyFindings}）和
 * Rule 的公式能不能拿去組合檢查（{@link diagnosticsFree}）共用，同一條 Rule 的本地定義不必為了這兩個各編譯一次。
 */
function fullSemanticCheck(kind: SemanticResourceKind, resource: IndexedResource): readonly Diagnostic[] {
	let found = fullChecks.get(resource)
	if (!found) {
		found = validateSemanticData(kind, resource.data, { id: resource.id, claims: claimsAreOpen(resource) })
		fullChecks.set(resource, found)
	}
	return found
}

/**
 * 文字片段裡像內部 ID 的字串（F-03，`fragments.ts`；21 §2〔共識：D324〕）：建議性診斷，種類是資訊（不屬於 D276 的四種），不擋 merge。
 * 實際上已刪除的資源不列（和其他建議性診斷一致）。
 */
function idLikeFindings(resource: IndexedResource, index: DerivedIndex, kind: SemanticResourceKind): readonly ValidationDiagnostic[] {
	if (resourceDeleted(index, resource)) return []
	return fragmentSlots(kind, resource.data).flatMap(slot => idLikeTextHints(slot.value, slot.path)).map(hint => ({ ...hint, level: 'advisory' as const, kind: 'information' as const, file: resource.file, node: resource.id }))
}

/**
 * Rule 的 statement 文字片段裡沒有標示的數字（W-08，`normalization.ts`；11 §6「沒有標示的數字」〔共識：D413〕）：建議性診斷，種類是資訊，
 * 不擋 merge。每個文字片段一筆，`path` 是那個片段的 `text`。實際上已刪除、標了「不需要正規化」的 Rule 不列；決策表的 `why` 不看（只看
 * statement）。
 */
function unmarkedNumberFindings(resource: IndexedResource, index: DerivedIndex): readonly ValidationDiagnostic[] {
	if (resourceDeleted(index, resource)) return []
	return statementUnmarkedNumbers(resource.data).map(item => ({ code: 'semantic.text_number_unmarked', path: `/statement/${item.fragment}/text`, message: unmarkedNumberMessage(item.numbers), level: 'advisory' as const, kind: 'information' as const, file: resource.file, node: resource.id }))
}

/**
 * Feature 的顯示提示的 warning（不擋 merge，D472）。實際上已軟刪除的 Feature 不列。
 * - 關鍵情境（D457、D460；11 §2〔推得：D439、D453、D457〕）的每一項用不了時一筆 `semantic.key_scenario_unusable`：目標不存在、不是 Scenario
 *   （包括已軟刪除的，D472）、已軟刪除，或不示範這個 Feature 和它的 Rule（`demonstrates` 沒有這個 Feature，也沒有 `parent` 是它的 Rule）。
 *   Feature 頁的情境切換器跳過它，作者模式顯示這筆 warning。
 * - `chapter` 指到章清單（`semantic/chapters.json`）裡沒有的章時 `semantic.chapter_missing`（D460 第 (4) 點）：這個 Feature 排進「未分章」。
 */
function checkFeatureHints(resource: IndexedResource, index: DerivedIndex): readonly ValidationDiagnostic[] {
	if (resourceDeleted(index, resource)) return []
	const found: ValidationDiagnostic[] = []
	for (const [position, target] of featureKeyScenariosOf(resource.data).entries()) {
		const problem = keyScenarioProblem(index, resource.id, target)
		if (problem !== undefined) found.push({ code: 'semantic.key_scenario_unusable', path: `/${FEATURE_KEY_SCENARIOS_FIELD}/${position}`, message: `The key scenario ${target} ${KEY_SCENARIO_PROBLEM_TEXT[problem](index, target)}; the Feature page skips it (D460).`, level: 'warning', file: resource.file, node: resource.id, target })
	}
	const chapter = resource.data[FEATURE_CHAPTER_FIELD]
	if (isUuidV7(chapter) && !chaptersOf(index.documents.get(CHAPTERS_RESOURCE_KIND)?.data).some(item => item.id === chapter))
		found.push({ code: 'semantic.chapter_missing', path: `/${FEATURE_CHAPTER_FIELD}`, message: `chapter ${chapter} is not in the chapter list (semantic/chapters.json); the outline puts this Feature under Ungrouped. Move it into a listed chapter, or add the chapter back (D460).`, level: 'warning', file: resource.file, node: resource.id })
	return found
}

/** 關鍵情境用不了的原因（D460 第 (1) 點）：不存在、不是 Scenario、已軟刪除、不示範這個 Feature 或它的 Rule。 */
export type KeyScenarioProblem = 'missing' | 'not_scenario' | 'deleted' | 'not_demonstrating'

/** validate 訊息裡的原因（英文，接在 ID 後面）。 */
const KEY_SCENARIO_PROBLEM_TEXT: Readonly<Record<KeyScenarioProblem, (index: DerivedIndex, target: string) => string>> = {
	missing: () => 'does not exist',
	not_scenario: (index, target) => `is a ${index.resolve(target)[0]?.kind ?? 'node'}, not a Scenario`,
	deleted: () => 'is deleted',
	not_demonstrating: () => 'does not demonstrate this Feature or one of its Rules',
}

/** 關鍵情境用不了的原因；用得了時是 `undefined`。validate（`semantic.key_scenario_unusable`）和 Feature 頁（`feature-page.ts`）用同一份判斷。 */
export function keyScenarioProblem(index: DerivedIndex, feature: string, target: string): KeyScenarioProblem | undefined {
	const found = index.resolve(target)
	if (found.length === 0) return 'missing'
	const scenario = found.find(node => node.kind === 'scenario')
	if (!scenario) return 'not_scenario'
	if (scenario.deleted) return 'deleted'
	const demonstrated = index.referencesFrom(target).filter(reference => reference.relation === 'demonstrates').map(reference => reference.target)
	const shows = demonstrated.some(id => id === feature || index.resolve(id).some(node => node.kind === 'rule' && node.parent === feature))
	return shows ? undefined : 'not_demonstrating'
}

/** 索引裡的 Lifecycle（讀不懂的檔案不在 `resources` 裡，算不存在，D110）。每份索引建一次。 */
function indexedLifecycle(index: DerivedIndex, id: string): EventPathLifecycle {
	let map = lifecycleMaps.get(index)
	if (!map) lifecycleMaps.set(index, map = new Map(index.resources.filter(resource => resource.kind === LIFECYCLE_RESOURCE_KIND).map(resource => [resource.id, resource])))
	const found = map.get(id)
	return found ? { deleted: found.deleted, data: found.data } : undefined
}
const lifecycleMaps = new WeakMap<DerivedIndex, ReadonlyMap<string, IndexedResource>>()

/** 一個 Scenario 的 `eventPath` 在這份索引上的重放（沒有寫或格式不合法時是 `undefined`；格式錯誤已經在 schema 診斷裡）。 */
export function replayIn(index: DerivedIndex, resource: IndexedResource): EventPathReplay | undefined {
	const eventPath = eventPathOf(resource.data)
	return eventPath && replayEventPath(eventPath, indexedLifecycle(index, eventPath.lifecycleId), { scenarioDeleted: resource.deleted })
}

/**
 * Scenario 的 `eventPath`（P1-21，`event-path.ts`）：D110 的兩層解析和重放的結果，等級已經是 `validate` 的用詞；已軟刪除的
 * Scenario 只留 D110 的兩種、`error` 降成 `warning`（21 §4〔共識：D257〕），建議性診斷不列（和決策表一致，D252），都在
 * `replayEventPath` 裡套用，讀取拿到同一份結果。
 */
async function checkEventPath(resource: IndexedResource, index: DerivedIndex): Promise<readonly ValidationDiagnostic[]> {
	const replay = replayIn(index, resource)
	if (!replay) return []
	return replay.findings.map(finding => ({ ...finding, file: resource.file, node: resource.id, target: replay.lifecycleId }))
}

/**
 * Scenario 的例子表（W-03f，`examples-check.ts`）：欄的兩層解析、值的型別和範圍、範例資料（validate 的 error 和 warning），加上一致性檢查（D241 的建議性
 * 診斷，帶 D265 的種類）。同一個 ID 有好幾份 Scenario 檔時每一份各自檢查。
 */
async function checkScenarioExamples(resource: IndexedResource, index: DerivedIndex, context: ValidationContext): Promise<readonly ValidationDiagnostic[]> {
	if (!Object.hasOwn(resource.data, EXAMPLES_FIELD)) return []
	// 只看幾個資源的驗證裡，只為別的檢查讀進來的 Scenario（例如寫到的操作的例子）診斷不會列出來，不必算。
	if (context.written && !context.written.has(resource.file)) return []
	const found = (await scenarioExamples(index, context)).findings.get(resource.file) ?? []
	return found.map(finding => ({ ...finding, file: resource.file, node: resource.id }))
}

/** 一份索引裡全部 Scenario 的例子表檢查一次的結果：每個檔案的診斷，和每個操作有哪些結果真的有列算得出來（D531）。 */
type ScenarioExamples = Readonly<{ findings: ReadonlyMap<string, readonly ExamplesFinding[]>; selected: ReadonlyMap<string, ReadonlySet<string>> }>
const scenarioExampleResults = new WeakMap<DerivedIndex, Promise<ScenarioExamples>>()

/**
 * 照檔案的順序檢查全部的例子表，每份索引一次：Scenario 的檢查和操作的主張（D531）用同一份，誰先要都一樣，求值預算也只用一次。
 * 只留診斷和算出的結果，求值的東西算完就丟掉（PR #296 review）；失敗的不留著。
 */
function scenarioExamples(index: DerivedIndex, context: ValidationContext): Promise<ScenarioExamples> {
	let found = scenarioExampleResults.get(index)
	if (!found) {
		found = checkScenarios(index, { ...context, run: {} })
		scenarioExampleResults.set(index, found)
		found.catch(() => scenarioExampleResults.delete(index))
	}
	return found
}

async function checkScenarios(index: DerivedIndex, context: ValidationContext): Promise<ScenarioExamples> {
	const findings = new Map<string, readonly ExamplesFinding[]>()
	const selected = new Map<string, Set<string>>()
	const breathe = breather()
	for (const resource of index.resources) {
		if (resource.kind !== 'scenario' || !Object.hasOwn(resource.data, EXAMPLES_FIELD)) continue
		const analysis = await analyzeExamples(resource.data, resource.deleted, indexExamplesContext(index, context, { invariants: true }))
		findings.set(resource.file, analysis.findings)
		if (analysis.selected) selected.set(analysis.selected.operation, new Set([...selected.get(analysis.selected.operation) ?? [], ...analysis.selected.outcomes]))
		await breathe()
	}
	return { findings, selected }
}

/**
 * 例子表的檢查在一份索引上看到的 Workspace（validate、覆蓋和試算共用）：名詞、定義和決策表（編譯結果依表 ID 快取）、Lifecycle、範例資料，以及一次 validate 共用的
 * 求值預算（設計第三版 §3.11）。`options.invariants` 加上連到 Predicate 的 invariant 錨點（W-03g1，validate 和覆蓋），`options.collectFacts` 收集每一列算到的
 * 比較和值（覆蓋的邊界覆蓋），`options.budget` 是呼叫端自己的一份預算（覆蓋的一次計算）。
 */
export function indexExamplesContext(index: DerivedIndex, context: ValidationContext = {}, options: Readonly<{ invariants?: boolean; collectFacts?: boolean; budget?: { remaining: number }; outcomeTargetBudget?: { remaining: number } }> = {}): ExamplesContext {
	const world = indexWorld(index)
	const lifecycleDomains = context.lifecycles?.(index) ?? indexLifecycleResolver(index)
	// 一次 validate 共用一份預算（`context.run`）；試算、讀取沒有 `run`，每次一份。
	let budget = options.budget ?? (context.run ? budgets.get(context.run) : undefined)
	if (!budget) {
		budget = { remaining: EXAMPLES_VALIDATE_BUDGET }
		if (context.run) budgets.set(context.run, budget)
	}
	// 求值結果也是一次 validate（`run`）一份、其他每次呼叫（一次覆蓋、試算、讀取）一份，算完和 context 一起丟掉（PR #296 review：不留在索引上）。
	let evaluations = context.run ? evaluationMemos.get(context.run) : undefined
	if (!evaluations) {
		evaluations = createEvaluationMemo()
		if (context.run) evaluationMemos.set(context.run, evaluations)
	}
	return {
		...(options.invariants ? { invariants: indexInvariantAnchors(index) } : {}),
		...(options.collectFacts ? { collectFacts: true } : {}),
		...(options.outcomeTargetBudget ? { outcomeTargetBudget: options.outcomeTargetBudget } : {}),
		world,
		lifecycles: indexExampleLifecycles(index),
		lifecycleDomains,
		fixture: id => indexFixtures(index).get(id),
		kindOf: id => index.resolve(id)[0]?.kind,
		budget,
		evaluations,
		compiledTable: (tableId) => {
			let cache = compiledTables.get(index)
			if (!cache) compiledTables.set(index, cache = new Map())
			let compiled = cache.get(tableId)
			if (!compiled) cache.set(tableId, compiled = compileTableForExamples(world.decisionTable(tableId)!, world, lifecycleDomains))
			return compiled
		},
	}
}
const budgets = new WeakMap<object, { remaining: number }>()
const evaluationMemos = new WeakMap<object, EvaluationMemo>()

/** 一份索引裡連到 Predicate 的 invariant 錨點（`invariant-anchors.ts`）。每份索引建一次。 */
export function indexInvariantAnchors(index: DerivedIndex): InvariantAnchorIndex {
	let found = invariantIndexes.get(index)
	if (!found) invariantIndexes.set(index, found = invariantAnchorIndex(indexWorld(index), indexExampleLifecycles(index)))
	return found
}
const invariantIndexes = new WeakMap<DerivedIndex, InvariantAnchorIndex>()
const compiledTables = new WeakMap<DerivedIndex, Map<string, ReturnType<typeof compileTableForExamples>>>()

/** 索引裡的範例資料（例子列的 `{ fixture }`）：名詞和值。每份索引建一次。 */
function indexFixtures(index: DerivedIndex): ReadonlyMap<string, ExampleFixture> {
	let map = fixtureMaps.get(index)
	if (!map) {
		map = new Map()
		for (const resource of index.resources) {
			if (resource.kind !== FIXTURE_RESOURCE_KIND || map.has(resource.id)) continue
			const noun = resource.data.noun
			map.set(resource.id, { deleted: resource.deleted, value: resource.data.value, ...(typeof noun === 'string' ? { noun } : {}) })
		}
		fixtureMaps.set(index, map)
	}
	return map
}
const fixtureMaps = new WeakMap<DerivedIndex, Map<string, ExampleFixture>>()

/** 索引裡的 Lifecycle 給例子表的狀態欄用（讀不懂的檔案不在索引裡，算不存在）。 */
export function indexExampleLifecycles(index: DerivedIndex): ExampleLifecycleLookup {
	return (id) => {
		const found = indexedLifecycle(index, id)
		if (!found) return undefined
		const model = lifecycleModelOf(found.data)
		return { deleted: found.deleted, ...(model ? { model } : {}) }
	}
}

/** Feature 寫入時沿關鍵情境往下讀的關係（D460）。 */
const FEATURE_TARGET_REFERENCES: Readonly<Record<string, readonly string[]>> = Object.freeze({ [FEATURE_KEY_SCENARIOS_FIELD]: Object.freeze(['demonstrates']) })

type SemanticCheck = (resource: IndexedResource, index: DerivedIndex, context: ValidationContext) => Promise<readonly ValidationDiagnostic[]>

/**
 * 名詞型別裡集合的 `of`（D466，11 §2）：要指到 enum 名詞。指到不存在的資源（`noun.set_of_missing`）、不是名詞或不是 enum 的名詞
 * （`noun.set_of_kind`）是 B 級的資料不一致（D472）：error，擋 merge；集合的名詞本身已刪除時只警告（D483）。指到已刪除的 enum 名詞是 warning
 * （`noun.set_of_deleted`，比照結構性引用指到已刪除的資源，D110）。`of` 寫成 enum 名詞以外的東西時，這個名詞在公式裡當成沒有型別（`expression-world.ts`）。
 */
function setOfFindings(resource: IndexedResource, index: DerivedIndex): readonly ValidationDiagnostic[] {
	const found: ValidationDiagnostic[] = []
	const holderDeleted = resourceDeleted(index, resource)
	for (const reference of setReferences(resource.data.type)) {
		const target = setOfTarget(index, reference.target)
		const problem = setOfIssue(reference.target, target)
		const at = { path: reference.path, file: resource.file, node: resource.id, target: reference.target }
		if (problem) found.push({ level: holderDeleted ? 'warning' : 'error', code: target ? 'noun.set_of_kind' : 'noun.set_of_missing', message: problem, ...at })
		else if (target?.deleted && !holderDeleted) found.push({ level: 'warning', code: 'noun.set_of_deleted', message: `of names the enum noun ${reference.target}, which is deleted; the set keeps its values, but restore the noun or point of at a live enum noun (D110, D466).`, ...at })
	}
	return found
}

/**
 * list 的 ref 欄位的 `list`（D467 (2)，11 §2）：要指到有識別欄位的 list 名詞。指到不存在的資源（`noun.ref_missing`）、不是名詞、不是 list 或沒有識別欄位的名詞
 * （`noun.ref_kind`）是 B 級的資料不一致（D472）：error，擋 merge 和 G2；這個名詞本身已刪除時只警告（D483）。指到已刪除的 list 名詞是 warning（`noun.ref_deleted`，
 * D110）。指錯時這個名詞在公式裡當成沒有型別（`expression-world.ts`）。
 */
function refFindings(resource: IndexedResource, index: DerivedIndex): readonly ValidationDiagnostic[] {
	const found: ValidationDiagnostic[] = []
	const holderDeleted = resourceDeleted(index, resource)
	for (const reference of refReferences(resource.data.type)) {
		const target = setOfTarget(index, reference.target)
		const problem = refIssue(reference.target, target)
		const at = { path: reference.path, file: resource.file, node: resource.id, target: reference.target }
		if (problem) found.push({ level: holderDeleted ? 'warning' : 'error', code: target ? 'noun.ref_kind' : 'noun.ref_missing', message: problem, ...at })
		else if (target?.deleted && !holderDeleted) found.push({ level: 'warning', code: 'noun.ref_deleted', message: `list names the list noun ${reference.target}, which is deleted; the ref keeps its type, but restore the noun or point list at a live list noun (D110, D467).`, ...at })
	}
	return found
}

/**
 * 欄位沿用型別的名詞（`{ noun }`，D485、D498 (3)，11 §2）：要指到有型別的名詞（list 名詞是裡面的清單，D508）。不存在（`noun.field_noun_missing`）、不是名詞或沒有型別（`noun.field_noun_kind`）、
 * 沿著這些欄位繞回自己（`noun.field_noun_cycle`）、換成實際的型別之後太大（`noun.field_noun_limit`），拿它當識別欄位而型別不合（`noun.identity_type`），或 `onlyIf` 看它而它不是有那些值的 enum（`noun.only_if`，D509）是 B 級的資料不一致
 * （D472）：error，擋 merge 和 G2；這個名詞本身已刪除時只警告（D483）。指到已刪除的名詞是 warning（`noun.field_noun_deleted`，D110）。指錯時這個名詞在公式裡當成沒有型別。
 */
function fieldNounFindings(resource: IndexedResource, index: DerivedIndex): readonly ValidationDiagnostic[] {
	const references = nounFieldReferences(resource.data.type)
	if (references.length === 0) return []
	const found: ValidationDiagnostic[] = []
	const holderDeleted = resourceDeleted(index, resource)
	const level = holderDeleted ? 'warning' as const : 'error' as const
	const world = indexWorld(index)
	let cyclic = false
	for (const reference of references) {
		const target = setOfTarget(index, reference.target)
		const problem = nounFieldIssue(reference.target, target)
		const at = { path: reference.path, file: resource.file, node: resource.id, target: reference.target }
		if (problem) found.push({ level, code: target ? 'noun.field_noun_kind' : 'noun.field_noun_missing', message: problem, ...at })
		else if (fieldNounReaches(world, reference.target, resource.id)) {
			cyclic = true
			found.push({ level, code: 'noun.field_noun_cycle', message: `This field takes the type of the noun ${reference.target}, whose own fields lead back to this noun, so the type would never end; take the type of a noun that does not contain this one, or point at an item of a list with a ref (11 §2, D498).`, ...at })
		}
		else if (target?.deleted && !holderDeleted) found.push({ level: 'warning', code: 'noun.field_noun_deleted', message: `noun names the noun ${reference.target}, which is deleted; the field keeps its type, but restore the noun or point noun at a live one (D110, D498).`, ...at })
	}
	if (world.noun(resource.id)?.file !== resource.file) return found
	const type = world.noun(resource.id)?.type
	const at = { file: resource.file, node: resource.id }
	// 每個名詞自己都有型別，合起來卻太大：循環裡的、或沿用的名詞自己有問題時，先修那個。
	if (!type && !cyclic && found.every(item => item.level === 'warning') && references.every(reference => world.noun(reference.target)?.type)) found.push({ level, code: 'noun.field_noun_limit', path: '/type', message: `The type is too large once the nouns its fields take their types from are written out: at most ${MAX_RESOLVED_FIELDS} fields, nested at most ${MAX_RECORD_DEPTH} deep, counting the outermost one (11 §2, D498).`, ...at })
	for (const { path, message } of borrowedIdentityIssues(resource.data.type, type, '/type')) found.push({ level, code: NOUN_IDENTITY_TYPE, path, message, ...at })
	for (const { path, message } of onlyIfIssues(resource.data.type, noun => world.noun(noun)?.type, '/type')) found.push({ level, code: NOUN_ONLY_IF, path, message, ...at })
	for (const { path, message } of loosenIssues(resource.data.type, id => world.noun(id) && { key: world.keyOf(id) ?? id, type: world.noun(id)!.type })) found.push({ level, code: NOUN_LOOSEN, path, message, ...at })
	return found
}

/** 從 `from` 沿著沿用型別的欄位走不走得到 `target`。 */
function fieldNounReaches(world: ExpressionWorld, from: string, target: string): boolean {
	const seen = new Set<string>()
	const queue = [from]
	while (queue.length > 0) {
		const id = queue.pop()!
		if (id === target) return true
		if (seen.has(id)) continue
		seen.add(id)
		queue.push(...nounFieldReferences(world.noun(id)?.data.type).map(reference => reference.target))
	}
	return false
}

const DEFINED_BY_LABEL: Readonly<Record<string, string>> = Object.freeze({ formula: 'a formula', predicate: 'a predicate', output: 'a decision table output' })

/**
 * 名詞的 `definedBy`（D468、D485，11 §2「由定義算出的名詞」）：指到不存在的東西（`noun.defined_by_missing`）、種類不對（`noun.defined_by_kind`）、型別和定義不完全
 * 相同（`noun.defined_by_type`，名詞沒有 `type` 也算）是 B 級（D472）：error，擋 merge 和 G2；名詞本身已刪除時只警告（D483）。定義所在的 Rule 已刪除是 warning
 * （`noun.defined_by_deleted`，D110）。經過這個名詞的依賴循環是 `semantic.dependency_cycle`（B 級，`definition-graph.ts`）。同一個 ID 有好幾份名詞檔時只檢查索引裡的第一份。
 */
function definedByFindings(resource: IndexedResource, index: DerivedIndex): readonly ValidationDiagnostic[] {
	const world = indexWorld(index)
	if (!definedByOf(resource.data) || world.noun(resource.id)?.file !== resource.file) return []
	const deleted = resourceDeleted(index, resource)
	const level = deleted ? 'warning' as const : 'error' as const
	const kindOf = (id: string): string | undefined => {
		const kind = index.resolve(id)[0]?.kind ?? index.elements.get(id)?.[0]?.kind
		return kind === 'decisionTableOutput' ? 'decision table output' : kind === 'decisionTable' ? 'decision table' : kind
	}
	const resolved = resolveDefinedBy(world, resource.id, kindOf)
	if (!resolved) return []
	const at = { file: resource.file, node: resource.id, target: resolved.target, path: `/${DEFINED_BY_FIELD}/${resolved.kind}` }
	const found: ValidationDiagnostic[] = []
	const wanted = DEFINED_BY_LABEL[resolved.kind]!
	switch (resolved.status) {
		case 'missing':
			found.push({ level, code: 'noun.defined_by_missing', message: `definedBy.${resolved.kind} names ${resolved.target}, which does not exist; it names ${wanted} that computes this noun (11 §2, D468).`, ...at })
			break
		case 'kind':
			found.push({ level, code: 'noun.defined_by_kind', message: `definedBy.${resolved.kind} names the ${resolved.actual} ${resolved.target}, not ${wanted} (11 §2, D468).`, ...at })
			break
		case 'type': {
			const type = world.noun(resource.id)?.type
			// 決策表的輸出和 Predicate 一定有值（D498 (1)）：可以不給的名詞只能拿掉自己的 `optional`，把輸出的型別寫成 `{ noun }` 也不會相同。
			const required = resolved.kind !== 'formula' && type !== undefined && type.type !== 'list' && type.optional === true ? { ...type, optional: undefined } : undefined
			// 兩邊各自寫了一樣的欄位或 enum 值：寫出來看不出差別，要說不同的是 ID。
			const [own, wants] = [describeStoredType(type), describeStoredType(resolved.type)]
			const fixes = [
				...(own === wants ? ['They read the same, but fields and enum values written in two places have different IDs, so they are different types (D485, D504).'] : []),
				...(required ? [`A ${resolved.kind === 'output' ? 'decision table output' : 'Predicate'} always has a value: remove optional from this noun's type.`] : []),
				...(required && resolved.type.type !== 'list' && sameDefinedType(required, resolved.type) ? [] : resolved.type.type === 'list' ? ['A noun cannot be computed by a formula that gives a list yet: remove definedBy, and read the list with { formula } where it is needed.'] : ['Write the formula\'s or output\'s type as { noun: <this noun> }.']),
			]
			found.push({ level, code: 'noun.defined_by_type', message: `The noun's type (${own}) is not the same as the type of the ${resolved.kind === 'output' ? 'decision table output' : resolved.kind} ${resolved.target} (${wants}); a noun computed by definedBy has exactly its definition's type: kind, scale, currency, unit, min, max, maxLength, pattern (compared as written), of, maxItems of a set, enum values, optional and onlyIf (D485, D498, D509). ${fixes.join(' ')}`, ...at })
			break
		}
		default:
			break
	}
	if ((resolved.status === 'ok' || resolved.status === 'type') && resolved.deleted && !deleted)
		found.push({ level: 'warning', code: 'noun.defined_by_deleted', message: `definedBy names ${resolved.target}, whose Rule is deleted; restore it or point definedBy at a live definition (D58, D110, D468).`, ...at })
	for (const finding of cycleFindings(world, { kind: 'noun', id: resource.id })) found.push({ ...finding, level, file: resource.file, node: resource.id })
	return found
}

/**
 * 集合的 `of` 指到的資源（名詞型別的 {@link setOfFindings} 和公式直接寫的集合型別共用，`expression-compile.ts`）：依衍生索引的節點判斷種類和刪除，
 * 名詞時加上型別。內嵌元素（公式、enum 值）的 ID 不是資源，當成不存在。
 */
function setOfTarget(index: DerivedIndex, id: string): SetOfTarget | undefined {
	const nodes = index.resolve(id)
	const node = nodes.find(item => item.kind === 'noun') ?? nodes[0]
	if (!node) return undefined
	const resource = node.kind === 'noun' ? index.resources.find(item => item.kind === 'noun' && item.id === id && item.file === node.file) : undefined
	// 由另一個名詞放寬而來的型別（`loosen`）要看實際的型別才知道是不是清單。
	const actual = resource && isRecord(resource.data.type) && Object.hasOwn(resource.data.type, 'noun') ? indexWorld(index).noun(id)?.type : undefined
	return { kind: node.kind, deleted: node.deleted, ...(resource ? { type: resource.data.type } : {}), ...(actual ? { actual } : {}) }
}

/** 名詞的 `per`、`initial`、`outside` 要讀別的資源的檢查（17 §9.2 的 B 級，`noun-state-check.ts`）。同一個 ID 有好幾份名詞檔時只檢查索引裡的第一份。 */
function stateFieldFindings(resource: IndexedResource, index: DerivedIndex): readonly ValidationDiagnostic[] {
	const world = indexWorld(index)
	if (world.noun(resource.id)?.file !== resource.file) return []
	const level = resourceDeleted(index, resource) ? 'warning' as const : 'error' as const
	return nounStateFindings(world, resource.id, id => index.resolveTarget(id)[0]).map(finding => ({ ...finding, level, file: resource.file, node: resource.id }))
}

/** 各種語意節點自己的檢查（B 級的資料不一致另外由 {@link dataInconsistencyFindings} 報，每一種都有）。 */
const SEMANTIC_CHECKS: Readonly<Partial<Record<SemanticResourceKind, SemanticCheck>>> = Object.freeze({
	rule: (resource, index, context) => checkRule(resource, index, context),
	noun: async (resource, index) => [...idLikeFindings(resource, index, 'noun'), ...setOfFindings(resource, index), ...refFindings(resource, index), ...fieldNounFindings(resource, index), ...definedByFindings(resource, index), ...stateFieldFindings(resource, index)],
	feature: async (resource, index) => checkFeatureHints(resource, index),
	scenario: async (resource, index, context) => [...await checkEventPath(resource, index), ...idLikeFindings(resource, index, 'scenario'), ...await checkScenarioExamples(resource, index, context)],
	operation: async (resource, index, context) => checkOperation(resource, index, context),
})

/**
 * 節點內容本身看得出來的 B 級問題（資料不一致，21 §4「問題的分級」〔共識：D472〕）：型別、單位、循環（即使閉包在這個資源裡）、型別定義自己矛盾、
 * 值不合型別、例子列缺欄位要的值、欄的來源種類不對、`constrains` 指向自己或自己的 Feature、guard 的事件不是 condition 錨點的事件（`grades.ts`）。
 * 寫入不擋；validate 報 error，擋 merge 和 G2，不能豁免。實際上已刪除的資源只警告（21 §4〔共識：D257〕、D376：已刪除來源上的 error 降成 warning）。
 * 診斷碼和訊息和原本寫入拒絕時相同（`semantic.*`），帶 `node`。
 */
function dataInconsistencyFindings(kind: SemanticResourceKind, resource: IndexedResource, index: DerivedIndex): readonly ValidationDiagnostic[] {
	const found = dataInconsistencies(fullSemanticCheck(kind, resource), validateSemanticData(kind, resource.data, { id: resource.id, scope: 'storage', claims: claimsAreOpen(resource) }))
	if (found.length === 0) return []
	const level = resourceDeleted(index, resource) ? 'warning' as const : 'error' as const
	return found.map(item => ({ ...item, level, file: resource.file, node: resource.id }))
}

/** 引用同一個名詞的其他操作也要讀（D515）：一個操作回傳的名詞，別的操作不能改它，兩邊都報（`returnedElsewhereFindings`）。 */
const OPERATION_NOUN_REFERRERS: Readonly<Record<string, readonly string[]>> = Object.freeze(Object.fromEntries([OPERATION_PARAMS_RELATION, OPERATION_CHANGES_RELATION, OPERATION_RETURNS_RELATION, OPERATION_CHOICES_RELATION].map(relation => [relation, ['operation']])))

/** `per` 指到的名詞是不是存下來的，要看有沒有操作會改它；Lifecycle 的另外要看有沒有別的 Lifecycle 也指到它（D569）。 */
const PER_TARGET_REFERRERS: Readonly<Record<string, readonly string[]>> = Object.freeze({ [NOUN_PER_RELATION]: ['operation'], [LIFECYCLE_PER_RELATION]: ['operation', LIFECYCLE_RESOURCE_KIND] })

/** 有 ref 指到操作改的清單的名詞，和用到那些名詞的值的資源（D519、D520）。 */
const OPERATION_NOUN_HOLDERS = Object.freeze({ kind: 'noun', referrers: Object.freeze(['operation', 'rule', 'scenario', 'fixture']) })

/**
 * 語意節點的六個集合（`story`、`feature`、`rule`、`scenario`、`noun`、`operation`）。`claims` 是主張開放了沒有：產品一律不開（{@link SEMANTIC_INDEX_CONTRIBUTORS}），只有測試傳
 * `true`（17 §9.1〔共識：D563〕）。
 */
export const semanticIndexContributors = ({ claims = CLAIMS_OPEN }: Readonly<{ claims?: boolean }> = {}): readonly IndexContributor[] => Object.freeze(SEMANTIC_RESOURCE_KINDS.map((kind) => {
	const own = SEMANTIC_CHECKS[kind]
	return Object.freeze({
		kind,
		directory: SEMANTIC_DIRECTORIES[kind],
		extract: (resource: IndexedResource) => extract(kind, resource, claims),
		check: async (resource: IndexedResource, index: DerivedIndex, context: ValidationContext) => [...dataInconsistencyFindings(kind, resource, index), ...(own ? await own(resource, index, context) : [])],
		...(kind === 'rule' || kind === 'operation' || kind === 'noun'
			? { claims: async (resource: IndexedResource, index: DerivedIndex, context: ValidationContext) => [...kind === 'rule' ? await ruleClaims(resource, index, context) : kind === 'operation' ? await operationClaims(resource, index, context) : [], ...await stateFindings(resource, index, context)] }
			: {}),
		// 操作也是引用方（D463 (4)）：Lifecycle 的條件事件、Rule 的事件錨點和 `eventPath` 經過的事件要知道哪些操作觸發它。
		...(kind === 'rule' || kind === 'operation' ? { referrerSource: true } : {}),
		// 讀到的名詞是不是別的操作挑的、有沒有操作存著它（D528）：要讀引用閉包裡的名詞的操作（`closureReferrers`）。
		// 錨在操作上的 invariant 的證明（D464 (2)、D495）：讀錨在同一個操作上的其他 Rule（結果的合成和 `effect`），和操作的結果觸發、建立的 Lifecycle。
		...(kind === 'rule' ? { targetReferrerKinds: { [ANCHOR_RELATION]: ['operation'], [ANCHOR_OPERATION_RELATION]: ['rule'] }, targetReferences: { [ANCHOR_OPERATION_RELATION]: [OPERATION_EVENTS_RELATION, OPERATION_CREATES_RELATION] }, closureReferrers: { [ANCHOR_OPERATION_RELATION]: ['operation'] } } : {}),
		// 操作的結果的合成（D463 (3)）：要讀錨在它上面的 Rule，和那些 Rule 的決策表讀到的定義。
		// 沒查完選不選得到的結果（D531）：看測它的 Scenario 的列算出什麼，要讀那些 Scenario 的檢查讀的全部。
		// 操作後的值（D519）：要讀 ref 指到它改的清單的名詞，和那些名詞有沒有操作存下來、是不是只當型別用（D520，`noun-uses.ts`）。
		...(kind === 'operation' ? { checksReferrers: true, followsReferrers: true, targetReferrerKinds: OPERATION_NOUN_REFERRERS, targetHolders: { [OPERATION_CHANGES_RELATION]: OPERATION_NOUN_HOLDERS, [OPERATION_RETURNS_RELATION]: OPERATION_NOUN_HOLDERS }, checkedWithReferrers: ['scenario'] } : {}),
		...(NAME_SOURCE_KINDS.includes(kind) ? { nameSource: true } : {}),
		...(kind === 'rule' || kind === 'noun' || kind === 'scenario' || kind === 'operation' ? { elementSource: true } : {}),
		...(kind === 'noun' ? { followedRelations: [NOUN_SET_OF_RELATION, NOUN_REF_RELATION, NOUN_FIELD_NOUN_RELATION, NOUN_DEFINED_BY_RELATION, NOUN_PER_RELATION], targetReferrerKinds: PER_TARGET_REFERRERS } : {}),
		...(kind === 'rule' ? { followedRelations: [EXPRESSION_SET_OF_RELATION, EXPRESSION_REF_RELATION] } : {}),
		// 讀進來的操作列的名詞也讀：主張切出來的內容帶著它們（`claim-slice.ts`），少一個，換出來的 ID、樣本和反例就和整個 Workspace 的驗證不同。
		...(kind === 'operation' ? { followedRelations: [OPERATION_PARAMS_RELATION, OPERATION_CHANGES_RELATION, OPERATION_RETURNS_RELATION, OPERATION_CHOICES_RELATION] } : {}),
		// Feature 的關鍵情境（D460）：只看幾個資源的驗證寫到 Feature 時，一起讀關鍵情境的 Scenario `demonstrates` 的 Rule（看它們的 `parent`）。
		...(kind === 'feature' ? { targetReferences: FEATURE_TARGET_REFERENCES } : {}),
		// 受測的操作（D464）：錨在它上面的 Rule 和它們的閉包（`EXAMPLES_OPERATION_RELATION`）。
		...(kind === 'scenario' ? { targetReferrers: ['eventPath.lifecycle', EXAMPLES_REF_RELATIONS.lifecycle, EXAMPLES_OPERATION_RELATION], targetReferences: { demonstrates: [ANCHOR_RELATION, ANCHOR_PREDICATE_RELATION], [EXAMPLES_OPERATION_RELATION]: [OPERATION_EVENTS_RELATION, OPERATION_CREATES_RELATION] }, targetReferencesReferrers: [OPERATION_EVENTS_RELATION, OPERATION_CREATES_RELATION] } : {}),
	})
}))

export const SEMANTIC_INDEX_CONTRIBUTORS: readonly IndexContributor[] = semanticIndexContributors()

/**
 * 追溯矩陣 Scenario 格的「經過檢查」（11 §6〔共識：D250〕；給 P1-15 的覆蓋計算和 P1-26 的矩陣）：帶 `eventPath` 的 Scenario 重放
 * 成功（`checked`：`walked`，而且 Lifecycle 沒有軟刪除），標在它 `demonstrates` 的每一條 Rule 上（矩陣一列是一條 Rule，11 §6）。
 * - 已軟刪除的 Scenario 不標；目標實際上已軟刪除（Rule 本身或所屬的 Feature）、不存在或不是 Rule（Feature 不是矩陣的列）的不列。
 * - 依 Scenario 檔案、`demonstrates` 的順序排列。
 * 「經過檢查」不改變測試依據覆蓋算不算通過（11 §6、21 §2）。
 */
export type CheckedScenarioCell = Readonly<{ nodeId: string; nodeKind: 'rule'; scenarioId: string; lifecycleId: string }>

export function checkedScenarioCells(index: DerivedIndex): readonly CheckedScenarioCell[] {
	const cells: CheckedScenarioCell[] = []
	for (const resource of index.resources) {
		if (resource.kind !== 'scenario' || resource.deleted) continue
		const replay = replayIn(index, resource)
		if (!replay?.checked) continue
		const targets = Array.isArray(resource.data.demonstrates) ? resource.data.demonstrates : []
		for (const target of new Set(targets.filter((item): item is string => typeof item === 'string'))) {
			const node = index.resolve(target).find(item => !item.deleted && item.kind === 'rule')
			if (node) cells.push({ nodeId: target, nodeKind: 'rule', scenarioId: resource.id, lifecycleId: replay.lifecycleId })
		}
	}
	return cells
}

/**
 * Lifecycle 的集合（P1-17，`semantic/lifecycles/<id>.json`）：資源本身是節點，往外的引用只有 `derivedFrom`。schema 是寫入時的同一份檢查
 * （元素格式的 `validateLifecycleElements` 和編譯後 `define()` 的 error，`lifecycle-check.ts`，F-04b），只有繞過服務的檔案才會有；超過檢查預算的
 * `define()` 和 assertion 是建議性的結果，不在 schema 裡（D241）。檢查列出沒有 condition Rule 的條件事件（P1-18，`anchors.ts`），
 * 以及 `checkLifecycle` 的建議性診斷：`define()` 的 warning、assertion 的 FAIL、「檢查沒有完成」和整合層的 lint（P1-19；24 §1：
 * `validate` 包含 Lifecycle 的全部檢查），每一筆帶 `kind`（D265、D276）。已軟刪除的 Lifecycle 不列建議性診斷（和決策表一致，D252）。
 */
export const LIFECYCLE_INDEX_CONTRIBUTOR: IndexContributor = Object.freeze({
	kind: LIFECYCLE_RESOURCE_KIND,
	directory: LIFECYCLE_DIRECTORY,
	extract: (resource: IndexedResource): ContributedResource => {
		const local = validateLifecycleElements(resource.data)
		// `derivedFrom` → 主題（P1-09，11 §7.3〔推得：D250〕）：關係，目標的存在、種類和軟刪除由 validate 照 D110、D257 判斷；Impact 不沿它擴散（D147）。
		const references = derivedFromRefs(resource.data).flatMap((target, index) => isUuidV7(target) ? [{ path: `/${DERIVED_FROM_FIELD}/${index}`, relation: DERIVED_FROM_FIELD, category: 'relation' as const, target, allowed: DERIVED_FROM_TARGET_KINDS }] : [])
		return { diagnostics: local.length > 0 ? local : lifecycleModelRefusals(resource.data), references: [...references, ...perReferences(resource.data, LIFECYCLE_PER_RELATION)] }
	},
	// 條件事件沒有 condition Rule（P1-18，11 §7.3、§7.4，D232、D241）：要看錨定它的 Rule。
	checksReferrers: true,
	targetReferrerKinds: PER_TARGET_REFERRERS,
	// 操作的 `creates` 讀到它的 `per` 指到的名詞（`operation-creates.ts` 的訊息）。
	followedRelations: [LIFECYCLE_PER_RELATION],
	check: async (resource: IndexedResource, index: DerivedIndex, context: ValidationContext) => [...lifecyclePerFindings(resource, index).map(finding => ({ ...finding, level: resource.deleted ? 'warning' as const : 'error' as const, file: resource.file, node: resource.id })), ...conditionEventFindings(resource, index, event => triggeringOperations(index, resource.id, event)), ...await lifecycleCheckFindings(resource, index, context)],
})

/** Lifecycle 的 `per`：自己指得對不對；對的時候再看是不是有好幾份指到同一個名詞（D569）。 */
function lifecyclePerFindings(resource: IndexedResource, index: DerivedIndex): readonly NounStateFinding[] {
	const { id, data: { per } } = resource
	const world = indexWorld(index)
	const own = perFindings(world, 'lifecycle', id, per, target => index.resolveTarget(target)[0])
	const target = perTarget(per)
	if (own.length > 0 || target?.kind !== 'noun') return own
	return sharedSubjectFindings(world, id, per, index.referencesTo(target.id).filter(({ relation, source }) => relation === LIFECYCLE_PER_RELATION && !source.deleted).map(({ source }) => source.id))
}

/** 觸發這個事件的操作（`key`）和其中有沒有 `condition`、`permission` Rule（D463 (4)：它們算條件事件的 condition Rule）。 */
function triggeringOperations(index: DerivedIndex, lifecycleId: string, event: string): Readonly<{ operations: readonly string[]; anchored: boolean }> {
	const world = indexWorld(index)
	const ids = [...new Set((lifecycleTriggers(world, lifecycleId).get(event) ?? []).map(item => item.operation))]
	return { operations: ids.map(id => operationKey(world, id)).sort(), anchored: ids.some(id => operationHasConditionRules(world, id)) }
}

/**
 * 一份 Lifecycle 的建議性檢查結果，換成 `validate` 的診斷（內容本身不合法的已經在 schema 診斷裡）。條件事件有決策表的 guard 時，assertion 的結果經過
 * guard 抽象（W-05，`guard-abstraction.ts`，11 §7.4〔共識：D405〕）；只看幾個資源的驗證（`ValidationContext.focused`）照原本的分析。
 */
async function lifecycleCheckFindings(resource: IndexedResource, index: DerivedIndex, context: ValidationContext = {}): Promise<readonly ValidationDiagnostic[]> {
	if (resource.deleted) return []
	// 只看幾個資源的驗證（寫入的回應）不做 guard 抽象：索引不一定有表讀的名詞，算出來的會是假的「檢查沒有完成」。
	const findings = context.focused ? checkLifecycle(resource.data).findings.filter(finding => finding.level === 'advisory') : (await indexGuardAbstraction(index, resource, context)).findings
	return findings
		.map(finding => ({ ...finding, level: 'advisory' as const, file: resource.file, node: resource.id }))
}

/** 一份索引裡一份 Lifecycle 的 guard 抽象（validate、交接和覆蓋共用，依世界快取）。 */
export function indexGuardAbstraction(index: DerivedIndex, resource: IndexedResource, context: ValidationContext = {}): Promise<GuardAbstraction> {
	return guardAbstraction(resource.id, resource.data, { world: indexWorld(index), lifecycles: context.lifecycles?.(index) ?? indexLifecycleResolver(index) })
}

/**
 * 衍生索引裡的資源當成讀取的來源（只讀得到讀得懂的資源）。`revisionOf` 給每個檔案的 revision（交接的讀取要帶，W-03h1）；沒有給時留空
 * （檢查用不到）。
 */
export function indexSemanticSource(index: DerivedIndex, revisionOf?: (file: string) => string | undefined): SemanticSource {
	// 索引不會變：每種集合只整理一次（交接一次讀很多個節點）。
	const collections = new Map<string, ReturnType<SemanticSource['collection']>>()
	return Object.freeze({
		collection: (kind: string) => {
			const known = collections.get(kind)
			if (known) return known
			const resources = new Map(index.resources.filter(resource => resource.kind === kind).map(resource => [resource.id, { id: resource.id, deleted: resource.deleted, data: resource.data, revision: (revisionOf?.(resource.file) ?? '') as ResourceRevision }]))
			const collection = Object.freeze({
				read: async (id: string) => resources.get(id),
				list: async (options?: Readonly<{ includeDeleted?: boolean }>) => [...resources.values()].filter(resource => options?.includeDeleted === true || !resource.deleted),
				ids: async () => [...resources.keys()].sort(),
			})
			collections.set(kind, collection)
			return collection
		},
		world: (build) => {
			let world = sourceWorlds.get(index)
			if (!world) sourceWorlds.set(index, world = build())
			return world
		},
		// 章的清單（D460）：索引裡讀得懂的那一份。
		chapters: async () => {
			const document = index.documents.get(CHAPTERS_RESOURCE_KIND)
			return document ? { data: document.data, revision: (revisionOf?.(document.file) ?? '') as ResourceRevision } : undefined
		},
	})
}

const sourceWorlds = new WeakMap<DerivedIndex, Promise<ExpressionWorld>>()

/**
 * 決策表條件引用 Lifecycle 時的 domain，從衍生索引裡的 Lifecycle 解析（P1-17 的 `lifecycleDomainResolver`：兩層解析、D256 的
 * member 路徑、已軟刪除的 Lifecycle 照樣解析並標 `deleted`）。讀不懂的 Lifecycle 檔案算不存在（D110），本身另有 error。
 */
export function indexLifecycleResolver(index: DerivedIndex): LifecycleDomainResolver {
	// 每份索引一個解析器（每個 Lifecycle 只解析一次），不必每條 Rule 各建一個。
	let resolver = resolvers.get(index)
	if (!resolver) resolvers.set(index, resolver = lifecycleDomainResolver(indexSemanticSource(index)))
	return resolver
}
const resolvers = new WeakMap<DerivedIndex, LifecycleDomainResolver>()
