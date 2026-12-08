import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import { validateAnchorsField, validateGuardAnchors, type Anchor } from './anchors'
import { validateDecisionTableField, type DecisionTable } from './decision-table'
import { validateEventPathField, type EventPath } from './event-path'
import { isRank, MAX_RANK_LENGTH } from './rule-rank'
import { textRefIssues } from './text-refs'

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
 * | Feature | `title`、`summary`（只放自己的欄位，沒有 Rule） | 11 §2、D321 |
 * | Rule | `parent`（Feature 的內部 ID）、`rank`（工具配發）、`statement`；`uiNotNeeded`（「不需要 UI」，只存 `true`）；選填的 `constrains`（Feature 或 Rule，有寫就至少一個、不能指向自己的 `parent`）、`anchors`（P1-18，`anchors.ts`）、`decisionTable`（P1-20，`decision-table.ts`）。D321 拿掉領域定義的 `definition` 標示（F-02），寫了是不認得的欄位 | 11 §2、§7.3、§8、D84、D321、D336 |
 * | 名詞 | `key`（小寫開頭的 camelCase，在 Workspace 的名稱空間裡唯一，`names.ts`）、`title`（一行）、`definition`（片段陣列，必填；F-02 只有文字片段）；選填的 `type` 留給 W-03d，寫了拒絕 | 11 §2「名詞」、D321、D340、D341 |
 * | Scenario | `title`；`steps[]`（`{ keyword, text }`，關鍵字不帶語言）；`demonstrates`（Rule、Feature，至少一個）；選填的 `eventPath`（`{ lifecycleId, events }`，P1-21，`event-path.ts`） | 11 §2、§7.5、D66、D336、spec-tool |
 *
 * - 每種節點都可以帶 `notes`（不屬於規格，D69）和 `derivedFrom`（指向主題，21 §3；Rule 是自己的資源，一樣可以帶，11 §2〔推得：D95、
 *   D321〕）。語意節點沒有狀態欄位（11 §4、D153）。`id` 和 `deleted` 由儲存引擎管理，檔名就是 `id`。
 * - 刪除一律是軟刪除（D58），Rule 也一樣（D321）：檔案帶刪除標記，保留 ID 和內容，可以用同一個 ID 復原。所屬的 Feature 軟刪除時，
 *   它的 Rule 實際上也算已刪除，Rule 的檔案不動（11 §2〔推得：D58、D321〕）；這要看另一個資源，所以在衍生索引和讀取時算，不在這裡。
 * - `parent` 是指向 Feature 的結構性引用（21 §2〔推得：D321、D336〕），照 D110 處理：這裡只檢查格式；目標不存在、不是 Feature 擋
 *   merge，已軟刪除只警告（`validate`）。
 * - 文字欄位必填、去掉空白後不能是空的（spec-tool）。Feature、Scenario 的 title 和步驟文字只能有一行，不含任何換行字元（包括 U+2028、U+2029）
 *   （11 §2、D253；spec-tool 的 `Scenario:` 行）。
 * - 步驟關鍵字只有 `given`、`when`、`then`（D66）：spec-tool 的 And、But 讀進來時就換成前一步的種類，儲存的也只有這三種；
 *   要寫成 And 是匯出（P1-06）的呈現。
 * - 驗證是嚴格的：不認得的欄位不通過。
 * - Scenario 選填的 `fixtures`（P1-08）：引用的範例資料（11 §2 的表格、D91），內部 ID 的列表，是結構性引用，不是關係（21 §2）。
 *   格式和關係目標相同（UUIDv7、不重複、有寫就至少一個），順序照寫入的保留。目標不存在、已軟刪除、不是範例資料都牽涉其他資源，
 *   照 D110 只產生診斷（`validate`），寫入時不檢查。
 * - Rule 的 `statement` 裡的 `{{ref:<內部 ID>}}`（P1-05，21 §2）：寫法和解析在 `text-refs.ts`。標記本身寫錯（中間不是
 *   UUIDv7、沒有收尾）寫入時拒絕（`semantic.invalid_text_ref`）；目標不存在、已軟刪除、種類不對牽涉其他資源，照 D110 只產生診斷。
 *
 * **寫入時就拒絕**（11 §2、D250：資源本身看得出來、和其他資源無關的錯誤）：上面的格式錯誤、步驟順序不是
 * `Given* → When+ → Then+`、同一個關係重複同一個目標、Rule 的 `constrains` 指向自己的 `parent`（11 §2〔推得：D336〕），以及關係的
 * 目標存在但種類不在允許範圍內（{@link checkRelationKinds}）。目標不存在、已軟刪除只產生診斷，不擋寫入（D110），這裡不檢查。
 */

/** 以檔案儲存的五種語意節點（D336 之後沒有 Contract、Clause；名詞是 D321 加上的種類，F-02），也是它們在儲存引擎裡的集合種類。 */
export const SEMANTIC_RESOURCE_KINDS = Object.freeze(['story', 'feature', 'rule', 'scenario', 'noun'] as const)
export type SemanticResourceKind = typeof SEMANTIC_RESOURCE_KINDS[number]

export function isSemanticResourceKind(value: unknown): value is SemanticResourceKind {
	return typeof value === 'string' && (SEMANTIC_RESOURCE_KINDS as readonly string[]).includes(value)
}

/**
 * Lifecycle（P1-17，11 §7）：屬於語意規格分類（D243），在儲存引擎裡是另一個集合（`semantic/lifecycles`，20 §2），格式和檢查在
 * `lifecycle.ts`、`lifecycle-check.ts`。它不在 {@link SEMANTIC_RESOURCE_KINDS} 裡：那五種節點共用 `validateSemanticData` 和關係的
 * 規則，Lifecycle 沒有關係，內容是 merifold 的 Config 加外殼。
 */
export const LIFECYCLE_RESOURCE_KIND = 'lifecycle'
export type LifecycleResourceKind = typeof LIFECYCLE_RESOURCE_KIND

/** 語意規格分類裡以檔案儲存的資源：五種語意節點和 Lifecycle。 */
export type SemanticStoredKind = SemanticResourceKind | LifecycleResourceKind

export function isSemanticStoredKind(value: unknown): value is SemanticStoredKind {
	return value === LIFECYCLE_RESOURCE_KIND || isSemanticResourceKind(value)
}

export const STEP_KEYWORDS = Object.freeze(['given', 'when', 'then'] as const)
export type StepKeyword = typeof STEP_KEYWORDS[number]

export type ScenarioStep = Readonly<{ keyword: StepKeyword; text: string }>

export type StoryData = Readonly<{ title: string; actor: string; goal: string; value: string; motivates: readonly string[]; notes?: string; derivedFrom?: readonly string[] }>
export type FeatureData = Readonly<{ title: string; summary: string; notes?: string; derivedFrom?: readonly string[] }>
export type RuleData = Readonly<{ parent: string; rank: string; statement: string; uiNotNeeded?: true; constrains?: readonly string[]; anchors?: readonly Anchor[]; decisionTable?: DecisionTable; notes?: string; derivedFrom?: readonly string[] }>
export type ScenarioData = Readonly<{ title: string; steps: readonly ScenarioStep[]; demonstrates: readonly string[]; eventPath?: EventPath; notes?: string; derivedFrom?: readonly string[]; fixtures?: readonly string[] }>
/** 片段陣列的文字片段（21 §2〔推得：D324〕）。引用片段 `{ ref }` 在 F-03 加上。 */
export type TextFragment = Readonly<{ text: string }>
export type NounData = Readonly<{ key: string; title: string; definition: readonly TextFragment[]; notes?: string; derivedFrom?: readonly string[] }>

export type SemanticData = Readonly<{ story: StoryData; feature: FeatureData; rule: RuleData; scenario: ScenarioData; noun: NounData }>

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
 * {@link DERIVED_FROM_TARGET_KINDS} 補上。目標存在但不是主題時寫入拒絕（11 §2、D250）；不存在、已軟刪除只產生診斷（D110）。Impact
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
 * 檢查一份節點內容本身（不讀其他資源）：格式、步驟順序、重複的關係、Rule 的 `constrains` 不指向自己的 `parent`。回傳的診斷是空的就
 * 通過。
 */
export function validateSemanticData(kind: SemanticResourceKind, data: unknown): readonly Diagnostic[] {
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
			fields(issues, data, '', ['title', 'summary', 'notes', DERIVED_FROM_FIELD])
			text(issues, data, '', 'title', true)
			text(issues, data, '', 'summary')
			break
		case 'rule':
			fields(issues, data, '', [RULE_PARENT_FIELD, 'rank', 'statement', 'uiNotNeeded', 'constrains', 'anchors', 'decisionTable', 'notes', DERIVED_FROM_FIELD])
			rule(issues, data)
			break
		case 'noun':
			noun(issues, data)
			break
		case 'scenario':
			fields(issues, data, '', ['title', 'steps', 'demonstrates', 'eventPath', 'notes', SCENARIO_FIXTURES_FIELD, DERIVED_FROM_FIELD])
			text(issues, data, '', 'title', true)
			steps(issues, data)
			targets(issues, data, '', 'demonstrates', true)
			issues.list.push(...validateEventPathField(data))
			targets(issues, data, '', SCENARIO_FIXTURES_FIELD, false, FIXTURE_REFERENCES)
			break
	}
	targets(issues, data, '', DERIVED_FROM_FIELD, false)
	notes(issues, data, '')
	return issues.list
}

/** Rule 自己的欄位（F-01；11 §2「Rule 檔的欄位」〔推得：D321、D324、D336〕）。 */
function rule(issues: Issues, data: Record<string, unknown>): void {
	const parent = data[RULE_PARENT_FIELD]
	if (parent === undefined) issues.add('semantic.required', `/${RULE_PARENT_FIELD}`, 'parent is required: the internal ID of the Feature the Rule belongs to (D321).')
	else if (!isUuidV7(parent)) issues.add('semantic.invalid_id', `/${RULE_PARENT_FIELD}`, 'parent is the lowercase UUIDv7 internal ID of a Feature (D57, D321).')
	if (data.rank === undefined) issues.add('semantic.required', '/rank', 'rank is required; the tool assigns it from the position (11 §2).')
	else if (!isRank(data.rank)) issues.add('semantic.invalid_value', '/rank', `rank is an order key of 1 to ${MAX_RANK_LENGTH} characters of 0-9, A-Z and a-z (an integer part, then a fraction not ending in 0); the tool assigns it (11 §2).`)
	text(issues, data, '', 'statement')
	issues.list.push(...validateAnchorsField(data, ''))
	issues.list.push(...validateDecisionTableField(data, ''))
	issues.list.push(...validateGuardAnchors(data, ''))
	if (Object.hasOwn(data, 'uiNotNeeded') && data.uiNotNeeded !== true)
		issues.add('semantic.invalid_value', '/uiNotNeeded', 'uiNotNeeded is stored only as true; leave it out when the Rule needs UI.')
	targets(issues, data, '', 'constrains', false)
	// `constrains` 是「除了所屬的 Feature 之外」也約束的地方，不能指向自己的 Feature（11 §2〔共識：D336〕；寫入時拒絕〔推得：D336〕）。
	if (isUuidV7(parent) && Array.isArray(data.constrains)) {
		for (const [index, target] of data.constrains.entries()) {
			if (target === parent) issues.add('semantic.constrains_own_parent', jsonPointer('/constrains', index), `constrains names ${parent}, the Rule's own Feature; a Rule already constrains its Feature, so constrains lists only the other Features or Rules it also constrains (D336).`)
		}
	}
	// statement 裡的 `{{ref:<內部 ID>}}`（P1-05，`text-refs.ts`）：標記本身寫錯時寫入拒絕（11 §2）。
	if (typeof data.statement === 'string') issues.list.push(...textRefIssues(data.statement, '/statement'))
}

/** 名詞的 `key`（11 §2「名詞」〔共識：D340〕）：小寫開頭的 camelCase，只有 ASCII 英文字母和數字。 */
export const NOUN_KEY_PATTERN = /^[a-z][A-Za-z0-9]*$/u
/** `key` 最長幾個字元（實作的上限，不是規格；F-00 設計提案 §2.1）。 */
export const MAX_NOUN_KEY_LENGTH = 64

export function isNounKey(value: unknown): value is string {
	return typeof value === 'string' && value.length <= MAX_NOUN_KEY_LENGTH && NOUN_KEY_PATTERN.test(value)
}

/** 名詞的欄位（`type` 另外處理：W-03d 之前寫了拒絕）。 */
const NOUN_FIELDS: readonly string[] = Object.freeze(['key', 'title', 'definition', 'notes', DERIVED_FROM_FIELD])

/**
 * 名詞自己的欄位（F-02；11 §2「名詞」〔共識：D321、D340〕）：
 * - `key`：小寫開頭的 camelCase（{@link NOUN_KEY_PATTERN}，最長 {@link MAX_NOUN_KEY_LENGTH} 字元）。在名稱空間裡唯一要看其他資源，
 *   在 `names.ts` 和集合的寫入檢查（`collections.ts`）。
 * - `title`：一行，必填。
 * - `definition`：片段陣列，必填（{@link validateTextFragments}）。F-02 只接受文字片段，引用片段在 F-03 加上。
 * - `type`：選填的型別，寫法由 W-03 定；W-03d 之前寫了拒絕（F-02 驗收 6）。
 * - 沒有 `parent` 或分組欄位（11 §2「不分組」〔推得：D324〕）。
 */
function noun(issues: Issues, data: Record<string, unknown>): void {
	for (const key of Object.keys(data)) {
		if (key === 'type') issues.add('semantic.noun_type_not_supported', '/type', 'A noun\'s type (fields, types, units, ranges, precision, enumerations, D306) cannot be written yet: its form comes with W-03. Leave type out and describe the noun in definition (11 §2).')
		else if (!NOUN_FIELDS.includes(key)) issues.add('semantic.unknown_field', jsonPointer('', key), `${key} is not a field of this node.`)
	}
	const key = data.key
	if (key === undefined) issues.add('semantic.required', '/key', 'key is required: the noun\'s English identifier in camelCase, unique in the Workspace (11 §2).')
	else if (!isNounKey(key)) issues.add('semantic.invalid_key', '/key', `key is camelCase starting with a lowercase letter, ASCII letters and digits only, at most ${MAX_NOUN_KEY_LENGTH} characters, for example orderId (11 §2, D340).`)
	text(issues, data, '', 'title', true)
	issues.list.push(...validateTextFragments(data.definition, '/definition', 'definition'))
}

/**
 * 片段陣列（21 §2〔推得：D324〕）的格式：每個片段是只有一個欄位的物件。F-02 只有文字片段 `{ text: <字串> }`（名詞的 `definition`）；
 * 引用片段 `{ ref }` 在 F-03 加上，現在寫了拒絕。至少要有一段去掉空白之後不是空的文字。正規化（相鄰的文字片段合併、空字串的片段
 * 拿掉）在 `nodes.ts`。
 */
export function validateTextFragments(value: unknown, path: string, field: string): readonly Diagnostic[] {
	const issues = new Issues()
	if (value === undefined) {
		issues.add('semantic.required', path, `${field} is required: a list of fragments such as [{ "text": "…" }].`)
		return issues.list
	}
	if (!Array.isArray(value)) {
		issues.add('semantic.invalid_value', path, `${field} is a list of fragments such as [{ "text": "…" }] (21 §2).`)
		return issues.list
	}
	let wellFormed = true
	let filled = false
	for (const [index, fragment] of value.entries()) {
		const at = jsonPointer(path, index)
		if (isRecord(fragment) && Object.hasOwn(fragment, 'ref')) {
			issues.add('semantic.fragment_ref_not_supported', at, `${field} takes only text fragments for now; references to Rules and nouns come with F-03. Write the text instead.`)
			wellFormed = false
		}
		else if (!isRecord(fragment) || Object.keys(fragment).length !== 1 || typeof fragment.text !== 'string') {
			issues.add('semantic.invalid_value', at, 'A fragment is { "text": <text> } (21 §2).')
			wellFormed = false
		}
		else if (fragment.text.trim() !== '') filled = true
	}
	if (wellFormed && !filled) issues.add('semantic.required', path, `${field} cannot be empty: at least one text fragment has text other than spaces.`)
	return issues.list
}

/** 一份內容裡片段陣列的文字（文字片段依序接起來；F-02 只有文字片段）。 */
export function fragmentsText(value: unknown): string {
	return Array.isArray(value) ? value.map(fragment => isRecord(fragment) && typeof fragment.text === 'string' ? fragment.text : '').join('') : ''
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

/** 找出一個 ID 是哪一種資源；不存在時是 `undefined`（D110：不擋寫入）。 */
export type NodeKindResolver = (id: string) => Promise<string | undefined>

/**
 * 關係的目標存在、但種類不在允許範圍內時寫入拒絕（11 §2、D250）。目標不存在不在這裡處理（D110）；已軟刪除的目標仍然存在，
 * 照樣檢查種類。`resolve` 回傳的種類可以是語意節點以外的資源（例如其他集合），一樣不允許。
 *
 * 只檢查這次寫入**新加**的關係：這個資源寫入之前已經有的同一個目標（`previous`）不再檢查。原本合法的關係可能因為繞過服務的修改而
 * 變成種類不對，那牽涉其他資源，照 D110 只產生診斷，不擋寫入（11 §2〔推得：D110、D250〕）；不然之後任何一次改寫這個資源，都會因為
 * 不是這次寫的關係被拒絕。搬移 Rule 只改 `parent`，原本的關係照樣不算新加（11 §2〔推得：D110、D321〕）。
 */
export async function checkRelationKinds(kind: SemanticResourceKind, data: JsonObject, resolve: NodeKindResolver, previous?: JsonObject): Promise<readonly Diagnostic[]> {
	const issues = new Issues()
	const before = new Map((previous ? relationFields(kind, previous) : []).map(field => [field.relation, new Set(field.targets)]))
	for (const field of relationFields(kind, data)) {
		const kept = before.get(field.relation)
		for (const [index, target] of field.targets.entries()) {
			if (kept?.has(target)) continue
			const targetKind = await resolve(target)
			if (targetKind !== undefined && !(field.allowed as readonly string[]).includes(targetKind))
				issues.add('semantic.relation_target_kind', jsonPointer(field.path, index), `${field.relation} from a ${kind} cannot target a ${targetKind} (${target}); it targets ${field.allowed.join(', ')} (11 §2).`)
		}
	}
	return issues.list
}

/** 步驟順序是否為 `Given* → When+ → Then+`（11 §2，spec-tool）。 */
export function isValidStepOrder(keywords: readonly StepKeyword[]): boolean {
	let phase = 0
	let whens = 0
	let thens = 0
	for (const keyword of keywords) {
		const next = STEP_KEYWORDS.indexOf(keyword)
		if (next < phase) return false
		phase = next
		if (keyword === 'when') whens += 1
		if (keyword === 'then') thens += 1
	}
	return whens > 0 && thens > 0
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

function steps(issues: Issues, value: Record<string, unknown>): void {
	const list = value.steps
	if (list === undefined) {
		issues.add('semantic.required', '/steps', 'steps is required.')
		return
	}
	if (!Array.isArray(list)) {
		issues.add('semantic.invalid_value', '/steps', 'steps is a list.')
		return
	}
	const keywords: StepKeyword[] = []
	let wellFormed = true
	for (const [index, step] of list.entries()) {
		const path = jsonPointer('/steps', index)
		if (!isRecord(step)) {
			issues.add('semantic.invalid_value', path, 'A step is an object with keyword and text.')
			wellFormed = false
			continue
		}
		fields(issues, step, path, ['keyword', 'text'])
		if (!(STEP_KEYWORDS as readonly unknown[]).includes(step.keyword)) {
			issues.add('semantic.invalid_value', jsonPointer(path, 'keyword'), `keyword is one of ${STEP_KEYWORDS.join(', ')}, without a language (D66).`)
			wellFormed = false
		}
		else keywords.push(step.keyword as StepKeyword)
		text(issues, step, path, 'text', true)
	}
	if (wellFormed && !isValidStepOrder(keywords))
		issues.add('semantic.step_order', '/steps', 'Steps go Given* → When+ → Then+: any givens first, then at least one when, then at least one then (11 §2).')
}
