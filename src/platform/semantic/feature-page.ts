import type { JsonObject } from '../../domain/validation'
import type { DerivedIndex, IndexedResource } from '../derived-index/index'
import { ANCHOR_OPERATION_RELATION, anchorsOf, resourceDeleted } from './anchors'
import type { CoverageRow } from './coverage'
import { eventPathOf } from './event-path'
import type { ExampleTargetRowResult, RuleExampleTargets } from './example-targets'
import { scenarioPathReader, type ReadingStory, type ScenarioPathView } from './feature-reading'
import { STEP_REF_RELATION } from './fragments'
import { keyScenarioProblem, type KeyScenarioProblem } from './index-contributors'
import type { MemberDiagram } from './lifecycle-lint'
import { nodeTitles } from './node-extras'
import type { SemanticSource } from './nodes'
import { compareRules } from './rule-rank'
import { lifecycleDiagrams } from './scenario-reading'
import { featureKeyScenariosOf, LIFECYCLE_RESOURCE_KIND, RULE_PARENT_FIELD } from './schema'

/**
 * Feature 頁（11 §6「Feature 頁」〔共識：D457、D460〕）要的資料：閱讀和作者兩種模式共用，作者模式另外顯示結果和提示。只讀、不改任何東西。
 *
 * - `stories`：`motivates` 這個 Feature、沒有刪除的 Story，依 ID（D439 (2)、D460 (6)）。
 * - `keyScenarios`：`keyScenarios`（舊的 `mainScenario` 當成一項，D460 (2)）裡可以用的項目，照清單的順序；失效的跳過（D460 (1)），
 *   作者模式從 `keyScenarioProblems` 看到原因（和 validate 的 `semantic.key_scenario_unusable` 同一份判斷）。工具不自動挑選（D457 (4)）。
 * - `otherScenarios`：示範這個 Feature 或它的 Rule、沒有刪除的 Scenario，扣掉關鍵情境，依 ID（D460 (7)）。`scenarios` 是兩者每一個的內容。
 * - `rules`：自己的 Rule（照 `rank`）；`constraints`：`constrains` 指向這個 Feature 或它的 Rule 的其他 Feature 的 Rule，另列一組，依所屬的
 *   Feature 的 ID、再照 `rank`；示範那些 Rule 的 Scenario 不算進情境（D460 (7)）。
 * - `nouns`：自己的 Rule（statement、公式、Predicate、決策表）和情境（步驟、例子欄）直接引用的名詞，不遞移展開；`lifecycles`：自己的 Rule
 *   錨定或決策表條件指到的，加上情境的 `eventPath` 和例子表狀態欄指到的（D460 (7)）；`operations`：自己的 Rule 錨定的，加上情境的 `when` 引用的操作（D550 (3)）。
 * - 每個情境的 `strong`（情境 `demonstrates` 的 Rule）、`weak`（錨點落在情境的 `eventPath` 上、不是強關聯的 Rule，畫面帶「路徑經過」，
 *   D460 (8)）、`nouns`（步驟和例子欄引用的名詞）、`lifecycles`（`eventPath` 和例子表狀態欄的 Lifecycle）、
 *   `operations`（`when` 引用的操作，D490）；`path` 是 `eventPath` 在狀態圖上的路徑，
 *   `diagrams` 是路徑走得完的 Lifecycle 的狀態圖（畫面把路徑上色）。
 * - **正確性**（D457 (6)、D460 (10)）：每條 Rule 的 `mark` 看這條 Rule 在 D455 報告（覆蓋的 `exampleTargets`）裡的全部結果，不隨情境改變；
 *   每個情境的 `results` 是這個情境的列對每條 Rule 的每個目標的結果（作者模式）；`summary` 是自己的 Rule 依標記的條數，和覆蓋（次要）。
 */
export type FeaturePageView = Readonly<{
	stories: readonly ReadingStory[]
	keyScenarios: readonly string[]
	keyScenarioProblems: readonly Readonly<{ id: string; problem: KeyScenarioProblem }>[]
	otherScenarios: readonly string[]
	scenarios: Readonly<Record<string, FeatureScenarioView>>
	rules: readonly FeatureRuleView[]
	constraints: readonly FeatureRuleView[]
	nouns: readonly Readonly<{ id: string; title: string; key: string }>[]
	lifecycles: readonly Readonly<{ id: string; title: string }>[]
	operations: readonly Readonly<{ id: string; title: string; key: string }>[]
	diagrams: Readonly<Record<string, readonly MemberDiagram[]>>
	summary: FeatureCorrectnessSummary
}>

/**
 * 閱讀模式每條 Rule 的標記（D460 (10)）：`mismatch` 任何一列不符；`verified` 扣掉經證實走不到的目標之後每個目標都通過；`text_only` 沒有可以定位的
 * 目標；`partial` 其他情況（有建模，但有目標沒命中、缺預期值、求不出值、還沒檢查或分析沒有完成）。
 */
export type RuleMark = 'verified' | 'mismatch' | 'partial' | 'text_only'

export type FeatureRuleView = Readonly<{
	id: string
	statement: string
	/** `constraints` 才有：Rule 所屬的 Feature。 */
	feature?: Readonly<{ id: string; title: string }>
	/** 覆蓋裡沒有這條 Rule 時沒有（例如讀不懂的檔案）。 */
	mark?: RuleMark
	/** 測試依據覆蓋（D264）：有沒有被接受的驗證依據。覆蓋裡沒有這條 Rule 時沒有。 */
	covered?: boolean
	/** 這條 Rule 有證據的主張還在算、或算過沒有結果（D499）：沒有 `covered` 時還不知道有沒有依據。 */
	checksPending?: true
	checksUnavailable?: true
}>

/**
 * 一個情境的列對一條 Rule 的結果（作者模式，D457 (6)，例子是「這個情境的兩列結果：一列通過、一列缺預期值」）：每一種結果的列數，每一列算一次，取它碰到的這條
 * Rule 的目標裡最強的結果（D476 的排序，`example-targets.ts` 的 `RuleScenarioRows`）；沒有列碰到時 `counts` 是空的。`textOnly` 是這條 Rule 沒有目標。
 */
export type ScenarioRuleResult = Readonly<{ counts: Readonly<Partial<Record<ExampleTargetRowResult | 'unchecked', number>>>; textOnly?: true }>

export type FeatureScenarioView = Readonly<{
	id: string
	title: string
	/** 有沒有 `eventPath`：沒有時作者模式寫「這個情境沒有 `eventPath`，狀態路徑沒有驗證」（D457 (5)）。 */
	eventPath: boolean
	path?: ScenarioPathView
	strong: readonly string[]
	weak: readonly string[]
	nouns: readonly string[]
	lifecycles: readonly string[]
	operations: readonly string[]
	/** 以 Rule 的 ID 為 key：頁上每條 Rule（自己的和其他 Feature 的約束）。 */
	results: Readonly<Record<string, ScenarioRuleResult>>
}>

/** 作者模式的頁首摘要（D457 (6)、D460 (10)）：自己的 Rule 依標記的條數（先講正確性），和覆蓋（`covered` 條有驗證依據，共 `counted` 條；`undecided` 是主張還沒有結果、還不知道的，不算在 `counted`，沒有時沒有這個欄位）。 */
export type FeatureCorrectnessSummary = Readonly<Record<RuleMark, number> & { covered: number; counted: number; undecided?: number }>

const text = (value: unknown): string => typeof value === 'string' ? value : ''
const list = (value: unknown): readonly string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
const compareCodeUnits = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const byId = <T extends Readonly<{ id: string }>>(left: T, right: T) => compareCodeUnits(left.id, right.id)
const collator = new Intl.Collator('zh-TW')

/** 名詞的引用：自己的 Rule 的 statement、公式、Predicate、決策表、形狀的錨點；情境的步驟、例子欄（D460 (7)）。 */
const RULE_NOUN_RELATION = /^(?:statement\.ref|expression\.|decisionTable\.|anchors\.noun)/u
const SCENARIO_NOUN_RELATION = /^(?:step\.ref|examples\.)/u
/** Lifecycle 的引用：自己的 Rule 的錨點、決策表條件；情境的 `eventPath`、例子表狀態欄（D460 (7)）。 */
const RULE_LIFECYCLE_RELATIONS: ReadonlySet<string> = new Set(['anchors.lifecycle', 'decisionTable.lifecycle'])
const SCENARIO_LIFECYCLE_RELATIONS: ReadonlySet<string> = new Set(['eventPath.lifecycle', 'examples.lifecycle'])
/** 操作的引用：自己的 Rule 的錨點（D550 (3)，Rule 只有錨點能指到操作）；情境的 `when`（D490，步驟的其他引用是名詞）。 */
const RULE_OPERATION_RELATIONS: ReadonlySet<string> = new Set([ANCHOR_OPERATION_RELATION])
const SCENARIO_OPERATION_RELATIONS: ReadonlySet<string> = new Set([STEP_REF_RELATION])

/** 一條 Rule 的閱讀模式標記（D460 (10)，見 {@link RuleMark}）。 */
export function ruleMark(targets: RuleExampleTargets): RuleMark {
	if (targets.textOnly || targets.targets.length === 0) return 'text_only'
	if (targets.targets.some(target => target.result === 'mismatch')) return 'mismatch'
	const open = targets.targets.filter(target => target.result !== 'unreachable')
	return open.length > 0 && open.every(target => target.result === 'passed') ? 'verified' : 'partial'
}

function scenarioRuleResult(targets: RuleExampleTargets, scenarioId: string): ScenarioRuleResult {
	if (targets.textOnly || targets.targets.length === 0) return { counts: {}, textOnly: true }
	return { counts: targets.scenarioRows?.find(item => item.scenarioId === scenarioId)?.counts ?? {} }
}

function titleOf(resource: IndexedResource): string {
	return resource.kind === LIFECYCLE_RESOURCE_KIND
		? text(typeof resource.data.subject === 'object' && resource.data.subject !== null ? (resource.data.subject as JsonObject).title : undefined)
		: text(resource.data.title)
}

export async function featurePage(index: DerivedIndex, source: SemanticSource, featureId: string, coverage: readonly CoverageRow[]): Promise<FeaturePageView> {
	const live = (kind: string) => index.resources.filter(resource => resource.kind === kind && !resourceDeleted(index, resource))
	const resources = new Map(index.resources.filter(resource => !resourceDeleted(index, resource)).map(resource => [resource.id, resource]))
	const feature = index.resources.find(resource => resource.kind === 'feature' && resource.id === featureId)
	const stories = live('story')
		.filter(story => list(story.data.motivates).includes(featureId))
		.map(story => ({ id: story.id, title: text(story.data.title), actor: text(story.data.actor), goal: text(story.data.goal), value: text(story.data.value) }))
		.sort(byId)

	// Rule：自己的（照 rank），和其他 Feature 指向這個 Feature 或它的 Rule 的約束。情境示範的 Rule 算上已刪除的自己的 Rule（和 validate 的判斷相同）。
	const allOwn = new Set(index.resources.filter(resource => resource.kind === 'rule' && resource.data[RULE_PARENT_FIELD] === featureId).map(resource => resource.id))
	const ruleOrder = (a: IndexedResource, b: IndexedResource) => compareRules({ id: a.id, rank: a.data.rank }, { id: b.id, rank: b.data.rank })
	const ownRules = live('rule').filter(rule => rule.data[RULE_PARENT_FIELD] === featureId).sort(ruleOrder)
	const constraintRules = live('rule')
		.filter(rule => rule.data[RULE_PARENT_FIELD] !== featureId && list(rule.data.constrains).some(target => target === featureId || allOwn.has(target)))
		.sort((a, b) => compareCodeUnits(text(a.data[RULE_PARENT_FIELD]), text(b.data[RULE_PARENT_FIELD])) || ruleOrder(a, b))
	const pageRules = [...ownRules, ...constraintRules]
	const statement = await nodeTitles(index, pageRules.map(rule => ({ id: rule.id, kind: 'rule' })))
	const rows = new Map(coverage.map(row => [row.nodeId, row]))
	const ruleView = (rule: IndexedResource, other: boolean): FeatureRuleView => {
		const row = rows.get(rule.id)
		const parent = text(rule.data[RULE_PARENT_FIELD])
		const owner = resources.get(parent)
		return {
			id: rule.id,
			statement: statement({ id: rule.id, kind: 'rule' }),
			...(other ? { feature: { id: parent, title: owner ? titleOf(owner) : '' } } : {}),
			...(row ? { mark: ruleMark(row.exampleTargets), ...(row.status === 'undecided' ? {} : { covered: row.status === 'covered' }) } : {}),
			...(row?.checksPending ? { checksPending: true as const } : {}),
			...(row?.checksUnavailable ? { checksUnavailable: true as const } : {}),
		}
	}

	// 情境：示範這個 Feature 或它的 Rule、沒有刪除的；關鍵情境照清單的順序（失效的跳過，重複的只算一次），其他的依 ID。
	const pageScenarios = live('scenario').filter(scenario => list(scenario.data.demonstrates).some(target => target === featureId || allOwn.has(target))).sort(byId)
	const keyProblems: { id: string; problem: KeyScenarioProblem }[] = []
	const keyScenarios: string[] = []
	for (const id of feature ? featureKeyScenariosOf(feature.data) : []) {
		const problem = keyScenarioProblem(index, featureId, id)
		if (problem) keyProblems.push({ id, problem })
		else if (!keyScenarios.includes(id) && pageScenarios.some(scenario => scenario.id === id)) keyScenarios.push(id)
	}
	const otherScenarios = pageScenarios.filter(scenario => !keyScenarios.includes(scenario.id)).map(scenario => scenario.id)

	const nounOf = (target: string): string | undefined => {
		const direct = resources.get(target)
		if (direct) return direct.kind === 'noun' ? direct.id : undefined
		const holder = index.elements.get(target)?.[0]?.holder
		return holder?.kind === 'noun' && resources.has(holder.id) ? holder.id : undefined
	}
	const lifecycleOf = (target: string): string | undefined => resources.get(target)?.kind === LIFECYCLE_RESOURCE_KIND ? target : undefined
	const operationOf = (target: string): string | undefined => resources.get(target)?.kind === 'operation' ? target : undefined
	const referenced = (id: string, relation: (name: string) => boolean, resolve: (target: string) => string | undefined): readonly string[] =>
		[...new Set(index.referencesFrom(id).filter(reference => relation(reference.relation)).flatMap(reference => resolve(reference.target) ?? []))]

	const pathOf = scenarioPathReader(source)
	const scenarios: Record<string, FeatureScenarioView> = {}
	const walked = new Set<string>()
	for (const scenario of pageScenarios) {
		const eventPath = eventPathOf(scenario.data)
		const path = await pathOf(scenario.data)
		if (path?.status === 'walked') walked.add(path.lifecycleId)
		const demonstrates = new Set(list(scenario.data.demonstrates))
		const strong = pageRules.filter(rule => demonstrates.has(rule.id)).map(rule => rule.id)
		const events = new Set(eventPath?.events ?? [])
		const states = new Set((path?.steps ?? []).flatMap(step => step.states.map(state => state.id)))
		const weak = eventPath
			? pageRules.filter(rule => !demonstrates.has(rule.id) && anchorsOf(rule.data).some(anchor => anchor.lifecycleId === eventPath.lifecycleId && (anchor.event !== undefined ? events.has(anchor.event) : states.has(anchor.state)))).map(rule => rule.id)
			: []
		const results: Record<string, ScenarioRuleResult> = {}
		for (const rule of pageRules) {
			const row = rows.get(rule.id)
			if (row) results[rule.id] = scenarioRuleResult(row.exampleTargets, scenario.id)
		}
		scenarios[scenario.id] = {
			id: scenario.id,
			title: text(scenario.data.title),
			eventPath: eventPath !== undefined,
			...(path ? { path } : {}),
			strong,
			weak,
			nouns: referenced(scenario.id, name => SCENARIO_NOUN_RELATION.test(name), nounOf),
			lifecycles: referenced(scenario.id, name => SCENARIO_LIFECYCLE_RELATIONS.has(name), lifecycleOf),
			operations: referenced(scenario.id, name => SCENARIO_OPERATION_RELATIONS.has(name), operationOf),
			results,
		}
	}

	const nounIds = new Set([
		...ownRules.flatMap(rule => referenced(rule.id, name => RULE_NOUN_RELATION.test(name), nounOf)),
		...Object.values(scenarios).flatMap(scenario => scenario.nouns),
	])
	const keyed = (ids: ReadonlySet<string>) => [...ids].map(id => ({ id, title: text(resources.get(id)!.data.title), key: text(resources.get(id)!.data.key) }))
		.sort((a, b) => collator.compare(a.title, b.title) || compareCodeUnits(a.key, b.key) || compareCodeUnits(a.id, b.id))
	const nouns = keyed(nounIds)
	const operations = keyed(new Set([
		...ownRules.flatMap(rule => referenced(rule.id, name => RULE_OPERATION_RELATIONS.has(name), operationOf)),
		...Object.values(scenarios).flatMap(scenario => scenario.operations),
	]))
	const lifecycleIds = new Set([
		...ownRules.flatMap(rule => referenced(rule.id, name => RULE_LIFECYCLE_RELATIONS.has(name), lifecycleOf)),
		...Object.values(scenarios).flatMap(scenario => scenario.lifecycles),
	])
	const lifecycles = [...lifecycleIds].map(id => ({ id, title: titleOf(resources.get(id)!) }))
		.sort((a, b) => collator.compare(a.title, b.title) || compareCodeUnits(a.id, b.id))
	const diagrams: Record<string, readonly MemberDiagram[]> = {}
	for (const id of [...walked].sort()) {
		const found = await lifecycleDiagrams(source, id)
		if (found) diagrams[id] = found
	}

	const own = ownRules.map(rule => ruleView(rule, false))
	const summary = { verified: 0, mismatch: 0, partial: 0, text_only: 0, covered: 0, counted: 0 }
	const undecided = own.filter(rule => rule.mark !== undefined && rule.covered === undefined).length
	for (const rule of own) {
		if (rule.mark) summary[rule.mark] += 1
		if (rule.covered !== undefined) {
			summary.counted += 1
			if (rule.covered) summary.covered += 1
		}
	}
	return {
		stories,
		keyScenarios,
		keyScenarioProblems: keyProblems,
		otherScenarios,
		scenarios,
		rules: own,
		constraints: constraintRules.map(rule => ruleView(rule, true)),
		nouns,
		lifecycles,
		operations,
		diagrams,
		summary: { ...summary, ...(undecided > 0 ? { undecided } : {}) },
	}
}
