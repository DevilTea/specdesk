import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject, type JsonValue } from '../../domain/validation'
import { validateAnchorsField, validateGuardAnchors, type Anchor } from './anchors'
import { validateOperationTable } from './operation-table'
import { decisionTableWhySlots, mapDecisionTableWhy, validateDecisionTableField, type StoredDecisionTable } from './decision-table'
import { validateEventPathField, type EventPath } from './event-path'
import { validateExamplesField, validateStepValues, type StoredExamples } from './examples'
import { localExpressionIssues } from './expression-compile'
import { checksConsistency, type CheckScope } from './grades'
import { EFFECT_INVALID, ruleEffects, validateRuleExpression, type StoredRuleExpression } from './expression-format'
import { validateNounState, type StoredOutside, type StoredPer } from './noun-state'
import { validateNounType, type StoredNounType } from './noun-type'
import { validateOperationData, type OperationData } from './operation'
import { DEFINED_BY_FIELD, validateDefinedByField, type StoredDefinedBy } from './defined-by'
import { isRank, MAX_RANK_LENGTH } from './rule-rank'
import { validateFragments, type Fragment } from './fragments'

/**
 * 語意節點的內容格式和寫入時的檢查（P1-01、F-01；11 §2–§4，D59、D66、D69、D84、D153、D165、D250、D321、D336）。
 *
 * 節點種類沿用 spec-tool 的模型（D165），D336 之後只有 Story、Feature、Rule、Scenario（Contract 和 Clause 拿掉）。每個節點是自己的
 * 檔案（`semantic/<集合>/<id>.json`，20 §2、D321）：Rule 不再內嵌在 Feature 裡，帶所屬 Feature 的內部 ID（`parent`）和只在同一個
 * `parent` 底下比較的排序鍵 `rank`（`rule-rank.ts`）。所以 Impact、Review 錨點和交接的 pin 的節點粒度就是資源粒度（D321 修訂 D247）。
 * 檔案是內部格式（D54），欄位名稱是實作的細節：
 *
 * | 種類 | 欄位 | 依據 |
 * | --- | --- | --- |
 * | Story | `title`、`actor`、`goal`、`value`；`motivates`（Feature，至少一個） | 11 §2、spec-tool |
 * | Feature | `title`、`summary`（只放自己的欄位，沒有 Rule）；選填的 `keyScenarios`（關鍵情境，Scenario 內部 ID 的有順序清單，D457、D460）、`chapter`（所屬的章）和工具配發的 `rank`（D460）；舊的 `mainScenario` 只在讀取時相容（D460 第 (2) 點） | 11 §2、§6、D321、D457、D460 |
 * | Rule | `parent`（Feature 的內部 ID）、`rank`（工具配發）、`statement`（片段陣列，F-03，`fragments.ts`）；`uiNotNeeded`（「不需要 UI」，只存 `true`）；`normalizationNotNeeded`（「不需要正規化」，只存 `true`，W-07、D402）；選填的 `constrains`（Feature 或 Rule，有寫就至少一個、不能指向自己的 `parent`）、`anchors`（P1-18，`anchors.ts`）、`decisionTable`（W-03e 的 SpecDesk 決策表格式，`decision-table.ts`）、`decisionTableExample`（閱讀模式的例子，決策表裡一條規則的 ID，D440）、`expression`（公式和 Predicate，W-03d，`expression-format.ts`）。D321 拿掉領域定義的 `definition` 標示（F-02），寫了是不認得的欄位 | 11 §2、§7.3、§8、D84、D321、D336、D440 |
 * | 名詞 | `key`（小寫開頭的 camelCase，在 Workspace 的名稱空間裡唯一，`names.ts`）、`title`（一行）、`definition`（片段陣列，必填，可以引用 Rule 和名詞，D340）；選填的 `type`（W-03d，`noun-type.ts`） | 11 §2「名詞」、D321、D340、D341、D358、D359 |
 * | 操作 | `key`（進 Workspace 的名稱空間）、`title`、選填的 `params`（名詞 ID）、有順序的 `outcomes`（帶 ID 的結果元素，`operation.ts`） | 11 §2「操作」、D463、D489 |
 * | Scenario | `title`；三段步驟 `given`（可以是空的）、`when`、`then`（各至少一步），每一步是 `{ text: <片段陣列> }`（F-06）；`demonstrates`（Rule、Feature，至少一個）；選填的 `eventPath`（`{ lifecycleId, events }`，P1-21，`event-path.ts`）、`examples`（例子表，W-03f，`examples.ts`） | 11 §2、§7.5、D66、D331、D336、D354、D356、spec-tool |
 *
 * - 每種節點都可以帶 `notes`（不屬於規格，D69）和 `derivedFrom`（指向主題，21 §3；Rule 是自己的資源，一樣可以帶，11 §2〔推得：D95、
 *   D321〕）。語意節點沒有狀態欄位（11 §4、D153）。`id` 和 `deleted` 由儲存引擎管理，檔名就是 `id`。
 * - 刪除一律是軟刪除（D58），Rule 也一樣（D321）：檔案帶刪除標記，保留 ID 和內容，可以用同一個 ID 復原。所屬的 Feature 軟刪除時，
 *   它的 Rule 實際上也算已刪除，Rule 的檔案不動（11 §2〔推得：D58、D321〕）；這要看另一個資源，所以在衍生索引和讀取時算，不在這裡。
 * - `parent` 是指向 Feature 的結構性引用（21 §2〔推得：D321、D336〕），照 D110 處理：這裡只檢查格式；目標不存在、不是 Feature 擋
 *   merge，已軟刪除只警告（`validate`）。
 * - 文字欄位必填、去掉空白後不能是空的（spec-tool）。Feature、Scenario 的 title 只能有一行，不含任何換行字元（包括 U+2028、U+2029）
 *   （11 §2、D253；spec-tool 的 `Scenario:` 行）。
 * - **Scenario 的三段步驟**（F-06；11 §2「內部模型和 Gherkin 分開」〔推得：D331〕）：`given`、`when`、`then` 三個步驟陣列就是
 *   Gherkin 的 `Given* → When+ → Then+`，寫不出不合法的順序，所以沒有關鍵字欄位，也不檢查順序；`when`、`then` 是空的照樣拒絕。
 *   段落的名稱不帶語言（D66），And 是匯出（`gherkin.ts`）的呈現。寫入時可以省略 `given`，檢查之前補成空陣列（`nodes.ts`），
 *   所以存檔一定有三段、同樣的內容存成同樣的位元組；少了 `given` 的存檔（繞過服務）是 error（11 §2〔推得：D331〕）。D331 之前的 `steps[]`（`{ keyword, text }`）不再是欄位，寫了拒絕；繞過服務留下的舊格式檔案
 *   是不合法的內容（validate 的 error，擋 merge），不轉換（D112、D162，F-00 設計提案 §8）。
 * - **步驟的文字是片段陣列**（F-06；11 §2〔推得：D324、D331〕，21 §2）：和 statement 同一種片段陣列（`fragments.ts`），但引用只能
 *   指向名詞（{@link STEP_REF_TARGET_KINDS}；`when` 也可以指向受測的操作，{@link WHEN_REF_TARGET_KINDS}，D490 (1)；目標的種類照 D110 由 validate 檢查，寫入時不檢查）。每一步匯出後是一行（11 §2「一行」的定義
 *   〔推得：D165、D331〕）：文字片段不能有換行字元，名詞的 `title` 本來就是一行。值的佔位片段 `{ value: <欄 ID> }`（匯出時換成例子列的值，
 *   W-03f；11 §2「值的佔位」〔推得：D250、D328〕）只能指向這個 Scenario 例子表的欄（`examples.ts` 的 `validateStepValues`）；F-06 的
 *   `semantic.step_value_not_supported` 拿掉。
 * - 驗證是嚴格的：不認得的欄位不通過。
 * - Scenario 選填的 `fixtures`（P1-08）：引用的範例資料（11 §2 的表格、D91），內部 ID 的列表，是結構性引用，不是關係（21 §2）。
 *   格式和關係目標相同（UUIDv7、不重複、有寫就至少一個），順序照寫入的保留。目標不存在、已軟刪除、不是範例資料都牽涉其他資源，
 *   照 D110 只產生診斷（`validate`），寫入時不檢查。
 * - Rule 的 `statement` 和名詞的 `definition` 是片段陣列（F-03，21 §2〔共識：D324〕，`fragments.ts`）：文字片段和引用片段
 *   `{ ref: <內部 ID> }`，儲存的格式裡沒有標記。片段本身的格式錯誤寫入時拒絕；引用的目標不存在、已軟刪除、種類不對牽涉其他資源，
 *   照 D110 只產生診斷（`validate`）。字串加上 `{{ref:…}}` 的寫法只在批次寫入的輸入邊界轉換（`batch.ts`，D342）。
 *
 * **寫入時就拒絕**（11 §2、D250：資源本身看得出來、和其他資源無關的錯誤）：上面的格式錯誤（包括 Scenario 的 `when`、`then` 是空的、
 * 步驟有換行字元）、同一個關係重複同一個目標、Rule 的 `constrains` 指向自己的 `parent`（11 §2〔推得：D336〕），以及關係的
 * 目標存在但種類不在允許範圍內（{@link checkRelationKinds}）。目標不存在、已軟刪除只產生診斷，不擋寫入（D110），這裡不檢查。
 */

/** 以檔案儲存的六種語意節點（D336 之後沒有 Contract、Clause；名詞是 D321 加上的種類，F-02；操作是 D463 加上的種類），也是它們在儲存引擎裡的集合種類。 */
export const SEMANTIC_RESOURCE_KINDS = Object.freeze(['story', 'feature', 'rule', 'scenario', 'noun', 'operation'] as const)
export type SemanticResourceKind = typeof SEMANTIC_RESOURCE_KINDS[number]

export function isSemanticResourceKind(value: unknown): value is SemanticResourceKind {
	return typeof value === 'string' && (SEMANTIC_RESOURCE_KINDS as readonly string[]).includes(value)
}

/**
 * Lifecycle（P1-17，11 §7）：屬於語意規格分類（D243），在儲存引擎裡是另一個集合（`semantic/lifecycles`，20 §2），格式和檢查在
 * `lifecycle-elements.ts`、`lifecycle-check.ts`。它不在 {@link SEMANTIC_RESOURCE_KINDS} 裡：那五種節點共用 `validateSemanticData` 和關係的
 * 規則，Lifecycle 只有 `derivedFrom`，內容是元素格式（F-04b，11 §7.2）。
 */
export const LIFECYCLE_RESOURCE_KIND = 'lifecycle'
export type LifecycleResourceKind = typeof LIFECYCLE_RESOURCE_KIND

/** 語意規格分類裡以檔案儲存的資源：五種語意節點和 Lifecycle。 */
export type SemanticStoredKind = SemanticResourceKind | LifecycleResourceKind

export function isSemanticStoredKind(value: unknown): value is SemanticStoredKind {
	return value === LIFECYCLE_RESOURCE_KIND || isSemanticResourceKind(value)
}

/** Scenario 的三段步驟（11 §2〔推得：D331〕）：段落的名稱就是匯出時的關鍵字種類，不帶語言（D66）。 */
export const SCENARIO_SECTIONS = Object.freeze(['given', 'when', 'then'] as const)
export type ScenarioSection = typeof SCENARIO_SECTIONS[number]

/** 一步：文字是片段陣列（F-06），物件留給之後可能加的欄位（F-00 設計提案 §5.1）。 */
export type ScenarioStep = Readonly<{ text: readonly Fragment[] }>

export type StoryData = Readonly<{ title: string; actor: string; goal: string; value: string; motivates: readonly string[]; notes?: string; derivedFrom?: readonly string[] }>
export type FeatureData = Readonly<{ title: string; summary: string; keyScenarios?: readonly string[]; chapter?: string; rank?: string; mainScenario?: string; notes?: string; derivedFrom?: readonly string[] }>
export type RuleData = Readonly<{ parent: string; rank: string; statement: readonly Fragment[]; uiNotNeeded?: true; normalizationNotNeeded?: true; constrains?: readonly string[]; anchors?: readonly Anchor[]; decisionTable?: StoredDecisionTable; decisionTableExample?: string; expression?: StoredRuleExpression; notes?: string; derivedFrom?: readonly string[] }>
export type ScenarioData = Readonly<{ title: string; given: readonly ScenarioStep[]; when: readonly ScenarioStep[]; then: readonly ScenarioStep[]; demonstrates: readonly string[]; eventPath?: EventPath; examples?: StoredExamples; notes?: string; derivedFrom?: readonly string[]; fixtures?: readonly string[] }>
export type NounData = Readonly<{ key: string; title: string; definition: readonly Fragment[]; type?: StoredNounType; definedBy?: StoredDefinedBy; per?: StoredPer; initial?: JsonValue; outside?: StoredOutside; notes?: string; derivedFrom?: readonly string[] }>

export type SemanticData = Readonly<{ story: StoryData; feature: FeatureData; rule: RuleData; scenario: ScenarioData; noun: NounData; operation: OperationData }>

/** 關係（11 §2、21 §3）：三種語意關係加上記來源的 `derivedFrom`。 */
export type SemanticRelation = 'motivates' | 'demonstrates' | 'constrains' | 'derivedFrom'

/** Rule 指向所屬 Feature 的欄位（結構性引用，21 §2〔推得：D321、D336〕）。 */
export const RULE_PARENT_FIELD = 'parent'
/** `parent` 允許的目標種類（D336 之後一律是 Feature）。 */
export const RULE_PARENT_TARGET_KINDS: readonly string[] = Object.freeze(['feature'])

/**
 * `derivedFrom`（P1-09；21 §3、D63）：語意節點的來源。五種資源（包括 Rule、名詞，11 §2〔推得：D95、D321〕）和 Lifecycle 都可以帶（21 §3
 * 「資源 → 主題、草圖、View」，存在來源資源上；11 §7.3〔推得：D250〕）。Lifecycle 的格式在 `lifecycle.ts`。內部 ID 的列表，格式和
 * 其他關係相同（UUIDv7、不重複、有寫就至少一個），選填。目標種類目前只有主題（`topic`）：草圖和 View 在之後的階段，加上時在
 * {@link DERIVED_FROM_TARGET_KINDS} 補上。目標存在但不是主題是 B 級（2026-12-18 D472 修訂；原本寫入拒絕），validate 報 error；不存在、已軟刪除只產生診斷（D110）。Impact
 * 不沿 `derivedFrom` 擴散（D147，`src/product/workspace-impact.ts`），只改它也不算修改（D271）。
 */
export const DERIVED_FROM_FIELD = 'derivedFrom'
export const DERIVED_FROM_TARGET_KINDS: readonly string[] = Object.freeze(['topic'])

/** `derivedFrom` 欄位的格式（選填；Lifecycle 的外殼也用，11 §7.3〔推得：D250〕）。 */
export function validateDerivedFromField(data: Record<string, unknown>): readonly Diagnostic[] {
	const issues = new Issues()
	targets(issues, data, '', DERIVED_FROM_FIELD, false)
	return issues.list
}

/** 一份內容裡 `derivedFrom` 的目標（照寫入的順序；不是字串的項目略過）。 */
export function derivedFromRefs(data: Readonly<Record<string, unknown>>): readonly string[] {
	const list = data[DERIVED_FROM_FIELD]
	return Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : []
}

/** 一份 Rule 內容裡的 `parent`（格式不對時是 undefined）。 */
export function ruleParentOf(data: Readonly<Record<string, unknown>>): string | undefined {
	const parent = data[RULE_PARENT_FIELD]
	return isUuidV7(parent) ? parent : undefined
}

/**
 * 每個關係欄位允許的目標種類（11 §2、21 §3）：`motivates` Story → Feature；`demonstrates` Scenario → Rule、Feature；`constrains`
 * Rule → Feature、Rule（D336）。
 */
export const RELATION_TARGET_KINDS: Readonly<Record<'story.motivates' | 'scenario.demonstrates' | 'rule.constrains', readonly SemanticResourceKind[]>> = Object.freeze({
	'story.motivates': Object.freeze(['feature'] as const),
	'scenario.demonstrates': Object.freeze(['rule', 'feature'] as const),
	'rule.constrains': Object.freeze(['feature', 'rule'] as const),
})

/**
 * 一個關係最多幾個目標（每一條寫入路徑都檢查）：防止一次寫入或一批操作在單一節點上堆出幾萬個目標、讓寫入佔住鎖太久（P1-03
 * review）。數字是實作的上限，不是規格。
 */
export const MAX_RELATION_TARGETS = 1000

/** 一個節點內容裡的一組關係目標：JSON pointer、關係、允許的目標種類和目標 ID。 */
export type RelationField = Readonly<{ path: string; relation: SemanticRelation; allowed: readonly string[]; targets: readonly string[] }>

/**
 * 內容檢查不通過：寫入時拒絕（11 §2、D250），`diagnostics` 列出每一個問題。儲存引擎的內容檢查（`collections.ts`）丟出的錯誤
 * 帶 `resource`，標出是哪一個資源，批次寫入（P1-03）用它把診斷對回操作。
 */
export class SemanticValidationError extends Error {
	readonly code = 'semantic.invalid_node'
	readonly diagnostics: readonly Diagnostic[]
	readonly resource?: Readonly<{ kind: SemanticStoredKind; id: string }>

	constructor(message: string, diagnostics: readonly Diagnostic[], resource?: Readonly<{ kind: SemanticStoredKind; id: string }>) {
		super(message)
		this.name = 'SemanticValidationError'
		this.diagnostics = diagnostics
		if (resource) this.resource = resource
	}
}

class Issues {
	readonly list: Diagnostic[] = []

	add(code: string, path: string, message: string): void {
		this.list.push({ code, path, message })
	}
}

/**
 * 檢查一份節點內容本身（不讀其他資源）：格式、Scenario 的三段步驟、重複的關係、Rule 的 `constrains` 不指向自己的 `parent`。回傳的診斷是空的就
 * 通過。預設兩級都檢查：A 級（無法存放，寫入拒絕）和 B 級（資料不一致，寫入不擋、validate 報 error）；寫入的路徑用 `scope: 'storage'` 只檢查
 * A 級（`grades.ts`，21 §4「問題的分級」，D472）。
 */
export function validateSemanticData(kind: SemanticResourceKind, data: unknown, options: SemanticValidationOptions = {}): readonly Diagnostic[] {
	const issues = new Issues()
	if (!isRecord(data)) {
		issues.add('semantic.invalid_value', '', 'A semantic node is a JSON object.')
		return issues.list
	}
	switch (kind) {
		case 'story':
			fields(issues, data, '', ['title', 'actor', 'goal', 'value', 'motivates', 'notes', DERIVED_FROM_FIELD])
			for (const field of ['title', 'actor', 'goal', 'value']) text(issues, data, '', field)
			targets(issues, data, '', 'motivates', true)
			break
		case 'feature':
			fields(issues, data, '', ['title', 'summary', FEATURE_KEY_SCENARIOS_FIELD, FEATURE_CHAPTER_FIELD, 'rank', FEATURE_MAIN_SCENARIO_FIELD, 'notes', DERIVED_FROM_FIELD])
			text(issues, data, '', 'title', true)
			text(issues, data, '', 'summary')
			// 舊的 `mainScenario`（D436）：存著的檔案照樣合法，讀取時當成一項的 `keyScenarios`；寫入帶它時拒絕（D460 第 (2) 點，`batch.ts`）。
			// 暫時的相容（D460 第 (2) 點；owner 2026-12-19 要求記下來、不要殘留，D477）：`specdesk-spec` 的 Feature 都改成 `keyScenarios` 之後移除（docs/plan/spec-migration-record.md §4.8 的相容清單）。
			if (Object.hasOwn(data, FEATURE_MAIN_SCENARIO_FIELD) && !isUuidV7(data[FEATURE_MAIN_SCENARIO_FIELD]))
				issues.add('semantic.invalid_id', `/${FEATURE_MAIN_SCENARIO_FIELD}`, `${FEATURE_MAIN_SCENARIO_FIELD} is the lowercase UUIDv7 internal ID of a Scenario (D57, D436).`)
			keyScenarios(issues, data)
			if (Object.hasOwn(data, FEATURE_CHAPTER_FIELD) && !isUuidV7(data[FEATURE_CHAPTER_FIELD]))
				issues.add('semantic.invalid_id', `/${FEATURE_CHAPTER_FIELD}`, `${FEATURE_CHAPTER_FIELD} is the lowercase UUIDv7 ID of a chapter in semantic/chapters.json (D57, D460).`)
			// `rank` 選填：D460 之前寫的 Feature 沒有排序鍵，排在同一組的最前面（`compareFeatureRanks`，D477）。暫時的相容：`specdesk-spec`
			// 的 Feature 都補上 `rank` 之後改成必填（docs/plan/spec-migration-record.md §4.8 的相容清單）。
			if (Object.hasOwn(data, 'rank') && typeof data.rank !== 'string')
				issues.add('semantic.invalid_value', '/rank', 'rank is the order key the tool assigns (11 §6, D460).')
			break
		case 'rule':
			fields(issues, data, '', [RULE_PARENT_FIELD, 'rank', 'statement', 'uiNotNeeded', 'normalizationNotNeeded', 'constrains', 'anchors', 'decisionTable', RULE_DECISION_TABLE_EXAMPLE_FIELD, RULE_EXPRESSION_FIELD, 'notes', DERIVED_FROM_FIELD])
			rule(issues, data, options)
			break
		case 'noun':
			noun(issues, data, options.scope)
			break
		case 'operation':
			// 操作（D463、D489，`operation.ts`）：`notes`、`derivedFrom` 照共用的檢查（下面），其他欄位都在 `validateOperationData`。
			issues.list.push(...validateOperationData(data))
			break
		case 'scenario':
			scenarioFields(issues, data)
			text(issues, data, '', 'title', true)
			for (const section of SCENARIO_SECTIONS) steps(issues, data, section)
			targets(issues, data, '', 'demonstrates', true)
			issues.list.push(...validateEventPathField(data))
			// 例子表和步驟的值佔位（W-03f；11 §2「例子表」「值的佔位」，`examples.ts`）。
			issues.list.push(...validateExamplesField(data, options.scope))
			issues.list.push(...validateStepValues(data, SCENARIO_SECTIONS, options.scope))
			targets(issues, data, '', SCENARIO_FIXTURES_FIELD, false, FIXTURE_REFERENCES)
			break
	}
	targets(issues, data, '', DERIVED_FROM_FIELD, false)
	notes(issues, data, '')
	return issues.list
}

/**
 * 舊的 Feature 主情境（D436）：D460 之後由 {@link FEATURE_KEY_SCENARIOS_FIELD} 取代。存著的檔案照樣合法，讀取時當成一項的 `keyScenarios`
 * （{@link featureKeyScenariosOf}、{@link featureReadData}）；寫入帶它時拒絕，訊息指向新欄位（D460 第 (2) 點）。
 * 暫時的相容（D460 第 (2) 點；owner 2026-12-19 要求記下來、不要殘留，D477）：`specdesk-spec` 的 Feature 都改成 `keyScenarios` 之後移除（docs/plan/spec-migration-record.md §4.8 的相容清單）。用到它的地方都標了這段說明。
 */
export const FEATURE_MAIN_SCENARIO_FIELD = 'mainScenario'

/**
 * 決策表的例子（D440）：這條 Rule 的決策表裡一條規則的 ID，Workbench 的閱讀模式拿它當第 2 層的例子；沒有寫時用第一條規則。它和
 * {@link FEATURE_MAIN_SCENARIO_FIELD} 一樣是顯示的提示，不算進 digest、不讓引用方受影響、不讓交接過期（11 §8〔推得：D440〕，
 * `workspace-impact.ts`）。MCP 寫規則的 `key` 或 ID，讀出寫 `key`（`batch.ts`、`reads.ts`，同 D323）。指的是同一個檔案裡的東西，所以
 * Rule 沒有決策表、或寫的不是這張表的規則時寫入拒絕（{@link validateDecisionTableExample}）。
 */
export const RULE_DECISION_TABLE_EXAMPLE_FIELD = 'decisionTableExample'

/**
 * Feature 的關鍵情境（11 §2「Feature 的關鍵情境」〔共識：D457、D460〕）：Scenario 內部 ID 的有順序清單，取代 {@link FEATURE_MAIN_SCENARIO_FIELD}。
 * 它是顯示的提示：不算進 digest、不讓引用方受影響，Impact 不沿它擴散（`workspace-impact.ts`）。同一個 Scenario 出現兩次寫入拒絕；目標不存在、
 * 已軟刪除、種類不對或不示範這個 Feature 和它的 Rule 時，`validate` 給 warning、不擋寫入和 merge（D472，`index-contributors.ts`）。
 */
export const FEATURE_KEY_SCENARIOS_FIELD = 'keyScenarios'

/** Feature 所屬的章（11 §6「章」〔共識：D460〕）：`semantic/chapters.json` 裡一章的 ID。只有 `move` 改得了，比照 Rule 的 `parent`。 */
export const FEATURE_CHAPTER_FIELD = 'chapter'

function keyScenarios(issues: Issues, data: Record<string, unknown>): void {
	if (!Object.hasOwn(data, FEATURE_KEY_SCENARIOS_FIELD)) return
	const item = data[FEATURE_KEY_SCENARIOS_FIELD]
	const at = `/${FEATURE_KEY_SCENARIOS_FIELD}`
	if (!Array.isArray(item)) {
		issues.add('semantic.invalid_value', at, `${FEATURE_KEY_SCENARIOS_FIELD} is a list of Scenario internal IDs in display order (D460).`)
		return
	}
	if (item.length === 0) issues.add('semantic.required', at, `${FEATURE_KEY_SCENARIOS_FIELD} needs at least one Scenario; leave it out instead.`)
	if (item.length > MAX_RELATION_TARGETS) {
		issues.add('semantic.too_many_targets', at, `${FEATURE_KEY_SCENARIOS_FIELD} names ${item.length} Scenarios; a Feature names at most ${MAX_RELATION_TARGETS}.`)
		return
	}
	const seen = new Set<string>()
	for (const [index, target] of item.entries()) {
		if (!isUuidV7(target)) issues.add('semantic.invalid_id', jsonPointer(at, index), 'A key scenario is the lowercase UUIDv7 internal ID of a Scenario (D57).')
		else if (seen.has(target)) issues.add('semantic.key_scenario_duplicate', jsonPointer(at, index), `${FEATURE_KEY_SCENARIOS_FIELD} names ${target} more than once; each Scenario is listed once (D460).`)
		else seen.add(target)
	}
}

/**
 * 一份 Feature 內容的關鍵情境（讀取的形式）：`keyScenarios` 裡的 UUIDv7；沒有 `keyScenarios` 時，舊的 `mainScenario` 當成只有一項的清單
 * （D460 第 (2) 點）。舊欄位的部分是暫時的相容（D460 第 (2) 點；owner 2026-12-19 要求記下來、不要殘留，D477）：`specdesk-spec` 的 Feature 都改成 `keyScenarios` 之後移除（docs/plan/spec-migration-record.md §4.8 的相容清單）。
 */
export function featureKeyScenariosOf(data: JsonObject): readonly string[] {
	const list = data[FEATURE_KEY_SCENARIOS_FIELD]
	if (Array.isArray(list)) return list.filter((item): item is string => isUuidV7(item))
	const main = featureMainScenarioOf(data)
	return main === undefined ? [] : [main]
}

/**
 * Feature 讀取時的內容（D460 第 (2) 點）：舊的 `mainScenario` 換成一項的 `keyScenarios`，讀到的內容可以原樣寫回。
 * 暫時的相容（D460 第 (2) 點；owner 2026-12-19 要求記下來、不要殘留，D477）：`specdesk-spec` 的 Feature 都改成 `keyScenarios` 之後移除（docs/plan/spec-migration-record.md §4.8 的相容清單）。
 */
export function featureReadData<T extends JsonObject>(data: T): T {
	if (!Object.hasOwn(data, FEATURE_MAIN_SCENARIO_FIELD)) return data
	const { [FEATURE_MAIN_SCENARIO_FIELD]: main, ...rest } = data
	if (Object.hasOwn(rest, FEATURE_KEY_SCENARIOS_FIELD) || !isUuidV7(main)) return rest as T
	return { ...rest, [FEATURE_KEY_SCENARIOS_FIELD]: [main] } as unknown as T
}

/** {@link RULE_DECISION_TABLE_EXAMPLE_FIELD} 的檢查：格式是 UUIDv7，Rule 有決策表，而且是這張表的一條規則（D440）。 */
function validateDecisionTableExample(issues: Issues, data: Record<string, unknown>): void {
	if (!Object.hasOwn(data, RULE_DECISION_TABLE_EXAMPLE_FIELD)) return
	const value = data[RULE_DECISION_TABLE_EXAMPLE_FIELD]
	const path = `/${RULE_DECISION_TABLE_EXAMPLE_FIELD}`
	if (!isUuidV7(value)) {
		issues.add('semantic.invalid_id', path, `${RULE_DECISION_TABLE_EXAMPLE_FIELD} is stored as the lowercase UUIDv7 ID of one of the Rule's decision table rules (D440); MCP writes the rule's key.`)
		return
	}
	const table = data.decisionTable
	if (!isRecord(table)) {
		issues.add('semantic.invalid_value', path, `${RULE_DECISION_TABLE_EXAMPLE_FIELD} names the decision table rule the reading view shows as the example, but this Rule has no decisionTable; leave it out (D440).`)
		return
	}
	const rules = Array.isArray(table.rules) ? table.rules : []
	if (!rules.some(entry => isRecord(entry) && entry.id === value))
		issues.add('semantic.invalid_value', path, `${RULE_DECISION_TABLE_EXAMPLE_FIELD} ${value} is not a rule of this Rule's decisionTable; name one of its rules, or leave it out to show the first rule (D440).`)
}

/** 一份 Feature 內容的主情境（D436）；沒有寫或不是 UUIDv7 時是 `undefined`。暫時的相容（D460 第 (2) 點；owner 2026-12-19 要求記下來、不要殘留，D477）：`specdesk-spec` 的 Feature 都改成 `keyScenarios` 之後移除（docs/plan/spec-migration-record.md §4.8 的相容清單）。 */
export function featureMainScenarioOf(data: JsonObject): string | undefined {
	const value = data[FEATURE_MAIN_SCENARIO_FIELD]
	return isUuidV7(value) ? value : undefined
}

/** Rule 的公式和 Predicate（W-03d，`expression-format.ts`）。 */
export const RULE_EXPRESSION_FIELD = 'expression'

/**
 * 內容檢查的選項：`id` 是資源的 ID（Rule 的公式和 Predicate 閉包在同一條 Rule 裡時的型別檢查要用它把診斷對回 Rule，W-03d；`constrains` 指向
 * 自己也要用它）；沒給時用一個固定的 ID，診斷的位置不受影響，`constrains` 指向自己不檢查。`scope`：`'storage'` 只檢查 A 級（寫入時拒絕的），
 * 預設 `'all'` 兩級都檢查（`grades.ts`，21 §4「問題的分級」，D472）。
 */
export type SemanticValidationOptions = Readonly<{
	id?: string
	scope?: CheckScope
	/**
	 * Rule 的決策表有沒有結果的輸出（D489 (1)：`condition`、`permission` 錨點這時不寫 `predicate`、`outcome`）。批次寫入的決策表等整批套用之後才換成存放的形式，
	 * 先檢查其他欄位時表還不在內容裡，由呼叫端照寫的表告訴這裡；沒給時看內容裡的表。
	 */
	decidesOutcome?: boolean
	/**
	 * 主張（`expression.claims`）開放了沒有（17 §9.1〔共識：D563〕）：檢查主張的部分做好之前，沒有傳 `true` 時整個 `claims` 是 `semantic.not_supported_yet`。只有測試傳，
	 * 產品沒有環境變數或設定可以打開。
	 */
	claims?: boolean
}>

/** Rule 自己的欄位（F-01；11 §2「Rule 檔的欄位」〔推得：D321、D324、D336〕）。 */
function rule(issues: Issues, data: Record<string, unknown>, options: SemanticValidationOptions): void {
	const parent = data[RULE_PARENT_FIELD]
	if (parent === undefined) issues.add('semantic.required', `/${RULE_PARENT_FIELD}`, 'parent is required: the internal ID of the Feature the Rule belongs to (D321).')
	else if (!isUuidV7(parent)) issues.add('semantic.invalid_id', `/${RULE_PARENT_FIELD}`, 'parent is the lowercase UUIDv7 internal ID of a Feature (D57, D321).')
	if (data.rank === undefined) issues.add('semantic.required', '/rank', 'rank is required; the tool assigns it from the position (11 §2).')
	else if (!isRank(data.rank)) issues.add('semantic.invalid_value', '/rank', `rank is an order key of 1 to ${MAX_RANK_LENGTH} characters of 0-9, A-Z and a-z (an integer part, then a fraction not ending in 0); the tool assigns it (11 §2).`)
	issues.list.push(...validateFragments(data.statement, '/statement', 'statement', { markedText: true }))
	issues.list.push(...validateAnchorsField(data, '', options.decidesOutcome))
	issues.list.push(...validateDecisionTableField(data, '', options.scope))
	// 決策表的操作欄、結果的輸出和錨點的對照（D489 (2)）：同一條 Rule 的欄位組合，A 級。
	issues.list.push(...validateOperationTable(data, ''))
	// guard 的事件不是這條 Rule 的 condition 錨點的事件：B 級，不擋寫入（D472，11 §7.3）。
	if (checksConsistency(options.scope)) issues.list.push(...validateGuardAnchors(data, ''))
	validateDecisionTableExample(issues, data)
	if (Object.hasOwn(data, 'uiNotNeeded') && data.uiNotNeeded !== true)
		issues.add('semantic.invalid_value', '/uiNotNeeded', 'uiNotNeeded is stored only as true; leave it out when the Rule needs UI.')
	if (Object.hasOwn(data, 'normalizationNotNeeded') && data.normalizationNotNeeded !== true)
		issues.add('semantic.invalid_value', '/normalizationNotNeeded', 'normalizationNotNeeded is stored only as true; leave it out when the Rule counts toward the normalization coverage (D402).')
	// 公式和 Predicate（W-03d；11 §2〔推得：D250〕）：格式通過之後，閉包都在這條 Rule 裡的定義照樣編譯（`expression-compile.ts`）。型別、幣別、單位、scale
	// 和循環錯誤不論閉包在哪裡都是 B 級：不擋寫入，validate 報 error（D472）。編譯的工作量用完是檢查沒有完成（D 級），不在這裡（`expression.limit`）。
	if (Object.hasOwn(data, RULE_EXPRESSION_FIELD)) {
		const shape = validateRuleExpression(data[RULE_EXPRESSION_FIELD], `/${RULE_EXPRESSION_FIELD}`, options.scope, options.claims)
		issues.list.push(...shape)
		// 效果（D463、D489 (1)）：每一筆的結果要是這條 Rule 某個 `effect` 錨點的結果（同一個資源裡的欄位組合，A 級，D472）。
		const effectOutcomes = new Set(Array.isArray(data.anchors) ? data.anchors.filter(anchor => isRecord(anchor) && anchor.kind === 'effect' && Object.hasOwn(anchor, 'operationId') && typeof anchor.outcome === 'string').map(anchor => (anchor as Record<string, unknown>).outcome as string) : [])
		for (const effect of ruleEffects(data[RULE_EXPRESSION_FIELD]))
			if (!effectOutcomes.has(effect.outcome)) issues.add(EFFECT_INVALID, `${effect.path}/outcome`, `The effect for the outcome ${effect.outcome} has no effect anchor with that outcome; add { operationId, kind: "effect", outcome } to anchors, or write the effect under an outcome this Rule anchors (11 §7.3, D489).`)
		if (shape.length === 0 && checksConsistency(options.scope)) issues.list.push(...localExpressionIssues(options.id ?? LOCAL_RULE_ID, data as JsonObject))
	}
	targets(issues, data, '', 'constrains', false)
	// `constrains` 是「除了所屬的 Feature 之外」也約束的地方，不能指向自己的 Feature，也不能指向這條 Rule 自己（11 §2〔共識：D336〕）。B 級：不擋寫入，
	// validate 報 error（D472）。指向自己要知道這條 Rule 的 ID（`options.id`；validate 和儲存引擎的檢查都會給）。
	if (Array.isArray(data.constrains) && checksConsistency(options.scope)) {
		for (const [index, target] of data.constrains.entries()) {
			if (isUuidV7(parent) && target === parent) issues.add('semantic.constrains_own_parent', jsonPointer('/constrains', index), `constrains names ${parent}, the Rule's own Feature; a Rule already constrains its Feature, so constrains lists only the other Features or Rules it also constrains (D336).`)
			else if (options.id !== undefined && target === options.id) issues.add('semantic.constrains_self', jsonPointer('/constrains', index), `constrains names ${options.id}, the Rule itself; a Rule constrains other Features or Rules (D336).`)
		}
	}
}

/** 名詞的 `key`（11 §2「名詞」〔共識：D340〕）：小寫開頭的 camelCase，只有 ASCII 英文字母和數字。 */
export const NOUN_KEY_PATTERN = /^[a-z][A-Za-z0-9]*$/u
/** `key` 最長幾個字元（實作的上限，不是規格；F-00 設計提案 §2.1）。 */
export const MAX_NOUN_KEY_LENGTH = 64

export function isNounKey(value: unknown): value is string {
	return typeof value === 'string' && value.length <= MAX_NOUN_KEY_LENGTH && NOUN_KEY_PATTERN.test(value)
}

/** 名詞的欄位。`noun-state.ts` 的三個和 `defined-by.ts` 的 `definedBy` 直接寫名稱：那兩個檔案和這裡互相引用，載入時它們的常數可能還沒有值。 */
const NOUN_FIELDS: readonly string[] = Object.freeze(['key', 'title', 'definition', 'type', 'definedBy', 'per', 'initial', 'outside', 'notes', DERIVED_FROM_FIELD])

/** 沒給資源 ID 時，閉包在同一條 Rule 裡的型別檢查用的 ID（只用來把診斷對回同一份內容）。 */
const LOCAL_RULE_ID = '00000000-0000-7000-8000-000000000000'

/**
 * 名詞自己的欄位（F-02；11 §2「名詞」〔共識：D321、D340〕）：
 * - `key`：小寫開頭的 camelCase（{@link NOUN_KEY_PATTERN}，最長 {@link MAX_NOUN_KEY_LENGTH} 字元）。在名稱空間裡唯一要看其他資源，
 *   在 `names.ts` 和集合的寫入檢查（`collections.ts`）。
 * - `title`：一行，必填。
 * - `definition`：片段陣列，必填（`fragments.ts` 的 `validateFragments`）；可以引用其他名詞和 Rule（D340）。
 * - `type`：選填的型別（W-03d；11 §2「`type` 的寫法」，`noun-type.ts`）：寫入時檢查形狀、範圍、格點、元素 ID 和單位（F-02 的
 *   `semantic.noun_type_not_supported` 拿掉）。
 * - `definedBy`：選填的定義（D468，`defined-by.ts`）：寫入時只檢查形狀（A 級）；目標存在、種類和型別相同（D485）是 B 級，由 validate 檢查。
 * - `per`、`initial`、`outside`：狀態模型的欄位（17 §9.1，`noun-state.ts`），都選填。
 * - 沒有 `parent` 或分組欄位（11 §2「不分組」〔推得：D324〕）。
 */
function noun(issues: Issues, data: Record<string, unknown>, scope: CheckScope | undefined): void {
	for (const key of Object.keys(data)) {
		if (!NOUN_FIELDS.includes(key)) issues.add('semantic.unknown_field', jsonPointer('', key), `${key} is not a field of this node.`)
	}
	if (Object.hasOwn(data, 'type')) issues.list.push(...validateNounType(data.type, '/type', scope))
	if (Object.hasOwn(data, DEFINED_BY_FIELD)) issues.list.push(...validateDefinedByField(data[DEFINED_BY_FIELD]))
	issues.list.push(...validateNounState(data))
	const key = data.key
	if (key === undefined) issues.add('semantic.required', '/key', 'key is required: the noun\'s English identifier in camelCase, unique in the Workspace (11 §2).')
	else if (!isNounKey(key)) issues.add('semantic.invalid_key', '/key', `key is camelCase starting with a lowercase letter, ASCII letters and digits only, at most ${MAX_NOUN_KEY_LENGTH} characters, for example orderId (11 §2, D340).`)
	text(issues, data, '', 'title', true)
	issues.list.push(...validateFragments(data.definition, '/definition', 'definition'))
}

/** 一份（已經通過 {@link validateSemanticData} 的）節點內容裡的所有關係目標。 */
export function relationFields(kind: SemanticResourceKind, data: JsonObject): readonly RelationField[] {
	const list = (value: unknown): readonly string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
	const result: RelationField[] = []
	switch (kind) {
		case 'story':
			result.push({ path: '/motivates', relation: 'motivates', allowed: RELATION_TARGET_KINDS['story.motivates'], targets: list(data.motivates) })
			break
		case 'scenario':
			result.push({ path: '/demonstrates', relation: 'demonstrates', allowed: RELATION_TARGET_KINDS['scenario.demonstrates'], targets: list(data.demonstrates) })
			break
		case 'rule':
			if (Object.hasOwn(data, 'constrains')) result.push({ path: '/constrains', relation: 'constrains', allowed: RELATION_TARGET_KINDS['rule.constrains'], targets: list(data.constrains) })
			break
		case 'feature':
		case 'noun':
		case 'operation':
			break
	}
	// 每種語意節點都可以帶 `derivedFrom`（P1-09；名詞也是，11 §2「名詞」）。
	if (Object.hasOwn(data, DERIVED_FROM_FIELD)) result.push({ path: `/${DERIVED_FROM_FIELD}`, relation: DERIVED_FROM_FIELD, allowed: DERIVED_FROM_TARGET_KINDS, targets: list(data[DERIVED_FROM_FIELD]) })
	return result
}

/** Scenario 引用範例資料的欄位（P1-08，D91；結構性引用，21 §2）。 */
export const SCENARIO_FIXTURES_FIELD = 'fixtures'

/** 一份 Scenario 內容裡引用的範例資料 ID（照寫入的順序；不是字串的項目略過）。 */
export function scenarioFixtureRefs(data: JsonObject): readonly string[] {
	const list = data[SCENARIO_FIXTURES_FIELD]
	return Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : []
}

// ---- 內部的檢查 ----

function fields(issues: Issues, value: Record<string, unknown>, path: string, allowed: readonly string[]): void {
	for (const key of Object.keys(value)) {
		if (!allowed.includes(key)) issues.add('semantic.unknown_field', jsonPointer(path, key), `${key} is not a field of this node.`)
	}
}

function text(issues: Issues, value: Record<string, unknown>, path: string, field: string, singleLine = false): void {
	const item = value[field]
	const at = jsonPointer(path, field)
	if (item === undefined) issues.add('semantic.required', at, `${field} is required.`)
	else if (typeof item !== 'string') issues.add('semantic.invalid_value', at, `${field} is text.`)
	else if (item.trim() === '') issues.add('semantic.required', at, `${field} cannot be empty.`)
	else if (singleLine && /[\n\v\f\r\u0085\u2028\u2029]/u.test(item)) issues.add('semantic.invalid_value', at, `${field} is a single line.`)
}

function notes(issues: Issues, value: Record<string, unknown>, path: string): void {
	if (Object.hasOwn(value, 'notes') && typeof value.notes !== 'string')
		issues.add('semantic.invalid_value', jsonPointer(path, 'notes'), 'notes is text.')
}

/** {@link targets} 診斷裡的用語：關係的目標，或 Scenario 引用的範例資料（結構性引用，不是關係，21 §2）。 */
type TargetWords = Readonly<{ item: string; one: string; items: string; holder: string }>
const RELATION_TARGETS: TargetWords = Object.freeze({ item: 'A relation target', one: 'target', items: 'targets', holder: 'a relation' })
const FIXTURE_REFERENCES: TargetWords = Object.freeze({ item: 'An example data reference', one: 'example dataset', items: 'example datasets', holder: 'a Scenario\'s fixtures' })

/** 關係目標：UUIDv7 的陣列（D57、D134），同一個目標不能重複（D250）；`required` 時至少一個，選填的有寫也至少一個（spec-tool）。 */
function targets(issues: Issues, value: Record<string, unknown>, path: string, field: string, required: boolean, words: TargetWords = RELATION_TARGETS): void {
	const item = value[field]
	const at = jsonPointer(path, field)
	if (item === undefined) {
		if (required) issues.add('semantic.required', at, `${field} is required.`)
		return
	}
	if (!Array.isArray(item)) {
		issues.add('semantic.invalid_value', at, `${field} is a list of internal IDs.`)
		return
	}
	if (item.length === 0) issues.add('semantic.required', at, `${field} needs at least one ${words.one}${required ? '' : '; leave it out instead'}.`)
	if (item.length > MAX_RELATION_TARGETS) {
		issues.add('semantic.too_many_targets', at, `${field} names ${item.length} ${words.items}; ${words.holder} names at most ${MAX_RELATION_TARGETS}.`)
		return
	}
	const seen = new Set<string>()
	for (const [index, target] of item.entries()) {
		if (!isUuidV7(target)) issues.add('semantic.invalid_id', jsonPointer(at, index), `${words.item} is a lowercase UUIDv7 internal ID (D57).`)
		else if (seen.has(target)) issues.add('semantic.duplicate_relation', jsonPointer(at, index), `${field} names ${target} more than once (D250).`)
		else seen.add(target)
	}
}

/** Scenario 的欄位（D331 之前的 `steps` 另外說明，不只是「不認得的欄位」）。 */
// `examples` 寫成字面值（`examples.ts` 的 `EXAMPLES_FIELD`）：那個模組經由 `decision-table.ts` 的匯入鏈可能比這裡晚初始化，模組載入時讀它的常數會是 undefined。
const SCENARIO_FIELDS: readonly string[] = Object.freeze(['title', ...SCENARIO_SECTIONS, 'demonstrates', 'eventPath', 'examples', 'notes', SCENARIO_FIXTURES_FIELD, DERIVED_FROM_FIELD])

function scenarioFields(issues: Issues, value: Record<string, unknown>): void {
	for (const key of Object.keys(value)) {
		if (key === 'steps') issues.add('semantic.unknown_field', '/steps', 'steps is not a field of a Scenario: its steps are three lists, given (may be empty), when and then (at least one step each), each step { text: <fragments> }; there is no keyword field (11 §2, D331).')
		else if (!SCENARIO_FIELDS.includes(key)) issues.add('semantic.unknown_field', jsonPointer('', key), `${key} is not a field of this node.`)
	}
}

/**
 * Scenario 的一段步驟（F-06；11 §2〔推得：D331〕）：步驟陣列，`when`、`then` 至少一步，`given` 可以是空的（存檔一定有三段；寫入時
 * 省略的 `given` 在 `nodes.ts` 先補成空陣列）；每一步只有 `text`，
 * 是只能引用名詞、只有一行的片段陣列（`fragments.ts` 的 {@link validateFragments}）。
 */
function steps(issues: Issues, value: Record<string, unknown>, section: ScenarioSection): void {
	const list = value[section]
	const at = `/${section}`
	if (list === undefined) {
		// 寫入時省略的 `given` 在這之前已經補成空陣列（`nodes.ts`），所以這裡只會遇到繞過服務、少了 `given` 的存檔（11 §2〔推得：D331〕）。
		issues.add('semantic.required', at, section === 'given' ? 'given is required in a stored Scenario: a list of steps, empty when there are none (a write may leave it out, and it is stored as []) (11 §2).' : `${section} is required: a list of at least one step, each { text: <fragments> } (11 §2).`)
		return
	}
	if (!Array.isArray(list)) {
		issues.add('semantic.invalid_value', at, `${section} is a list of steps, each { text: <fragments> } (11 §2).${typeof list === 'string' ? STEP_TEXT_HINT : ''}`)
		return
	}
	if (list.length === 0 && section !== 'given') issues.add('semantic.required', at, `${section} needs at least one step: Gherkin is Given* → When+ → Then+ (11 §2).`)
	for (const [index, step] of list.entries()) {
		const path = jsonPointer(at, index)
		if (!isRecord(step)) {
			issues.add('semantic.invalid_value', path, `A step is an object { text: <fragments> } (11 §2).${typeof step === 'string' ? STEP_TEXT_HINT : ''}`)
			continue
		}
		fields(issues, step, path, ['text'])
		issues.list.push(...validateFragments(step.text, jsonPointer(path, 'text'), 'text', section === 'when' ? WHEN_FRAGMENTS : STEP_FRAGMENTS))
	}
}

/** 步驟寫成字串時的提示：字串只在批次寫入的輸入邊界換成片段（和 `validateFragments` 對字串的提示相同，D324、D342）。 */
const STEP_TEXT_HINT = ' A step written as text with {{ref:…}} is accepted only by the batch write tool (write_semantic_nodes), which turns it into { text: <fragments> }; stored content is always fragments (D324).'

/** 步驟的片段陣列：只能引用名詞、只有一行、可以有值的佔位（11 §2〔推得：D165、D250、D324、D331〕）。 */
const STEP_FRAGMENTS = Object.freeze({ refTargets: 'a noun', singleLine: true, valuePlaceholders: true })

/** `when` 步驟的片段陣列：另外可以引用受測的操作（D490 (1)）。 */
const WHEN_FRAGMENTS = Object.freeze({ ...STEP_FRAGMENTS, refTargets: 'a noun or the operation under test' })

/** Scenario 步驟的引用片段允許的目標種類（11 §2〔推得：D324、D331〕：步驟寫的是情境，只能綁到名詞）。 */
export const STEP_REF_TARGET_KINDS: readonly string[] = Object.freeze(['noun'])

/** `when` 步驟的引用片段允許的目標種類（D490 (1)）：名詞，或受測的操作。`given`、`then` 的引用指向操作是種類不對。 */
export const WHEN_REF_TARGET_KINDS: readonly string[] = Object.freeze(['noun', 'operation'])

/**
 * 一份節點內容裡存片段陣列的位置（F-03、F-06）：Rule 的 `statement`、名詞的 `definition`、Scenario 每一步的 `text`（照 `given`、`when`、
 * `then` 和步驟的順序）。內容的形狀不對的地方（不是陣列的段落、不是物件的步驟）略過，格式錯誤另外在 {@link validateSemanticData}。
 */
export function fragmentSlots(kind: SemanticResourceKind, data: Readonly<Record<string, unknown>>): readonly Readonly<{ path: string; value: unknown }>[] {
	// Rule：statement，以及決策表的規則和不可能的組合的理由（W-03e，11 §8：`why` 是片段陣列）。
	if (kind === 'rule') return [...(Object.hasOwn(data, 'statement') ? [{ path: '/statement', value: data.statement }] : []), ...decisionTableWhySlots(data.decisionTable)]
	if (kind === 'noun') return Object.hasOwn(data, 'definition') ? [{ path: '/definition', value: data.definition }] : []
	if (kind !== 'scenario') return []
	const slots: { path: string; value: unknown }[] = []
	for (const section of SCENARIO_SECTIONS) {
		const list = data[section]
		if (!Array.isArray(list)) continue
		for (const [index, step] of list.entries()) {
			if (isRecord(step) && Object.hasOwn(step, 'text')) slots.push({ path: `/${section}/${index}/text`, value: step.text })
		}
	}
	return slots
}

/**
 * 換掉一份節點內容裡每一段片段陣列（{@link fragmentSlots} 的位置），回傳新的內容（不改原本的物件）。
 */
export function mapFragmentSlots(kind: SemanticResourceKind, data: Readonly<Record<string, unknown>>, map: (value: unknown, path: string) => unknown): Record<string, unknown> {
	const copy: Record<string, unknown> = { ...data }
	if (kind === 'rule' || kind === 'noun') {
		const field = kind === 'rule' ? 'statement' : 'definition'
		if (Object.hasOwn(copy, field)) copy[field] = map(copy[field], `/${field}`)
		if (kind === 'rule' && Object.hasOwn(copy, 'decisionTable')) copy.decisionTable = mapDecisionTableWhy(copy.decisionTable, map)
		return copy
	}
	if (kind !== 'scenario') return copy
	for (const section of SCENARIO_SECTIONS) {
		const list = copy[section]
		if (!Array.isArray(list)) continue
		copy[section] = list.map((step, index) => isRecord(step) && Object.hasOwn(step, 'text') ? { ...step, text: map(step.text, `/${section}/${index}/text`) } : step)
	}
	return copy
}
