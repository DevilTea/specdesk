import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'
import { validateAnchorsField, validateGuardAnchors, type Anchor } from './anchors'
import { validateDecisionTableField, type DecisionTable } from './decision-table'
import { validateEventPathField, type EventPath } from './event-path'
import { textRefIssues } from './text-refs'

/**
 * 語意節點的內容格式和寫入時的檢查（P1-01；11 §2–§4，D59、D66、D69、D84、D153、D165、D250）。
 *
 * 六種節點沿用 spec-tool 的模型（D165，11 §2、research/spec-tool.md）。Story、Feature、Contract、Scenario 各自是一個檔案
 * （`semantic/<集合>/<id>.json`，20 §2）；Rule 內嵌在 Feature、Clause 內嵌在 Contract，各自帶內部 ID（D57），所以之後 Impact、
 * Review 錨點和交接的 pin 可以以節點為單位（D247）。檔案是內部格式（D54），欄位名稱是實作的細節：
 *
 * | 種類 | 欄位 | 依據 |
 * | --- | --- | --- |
 * | Story | `title`、`actor`、`goal`、`value`；`motivates`（Feature，至少一個） | 11 §2、spec-tool |
 * | Feature | `title`、`summary`；`rules[]`（可以是空的） | 11 §2、spec-tool |
 * | Rule | `id`、`statement`；`uiNotNeeded`（「不需要 UI」，只存 `true`）；`definition`（領域定義，只存 `true`，P1-15）；選填的 `anchors`（P1-18，格式和解析在 `anchors.ts`） | 11 §2、§7.3、D84、D280 |
 * | Contract | `title`、`summary`；`constrains`（Feature，至少一個）；`clauses[]` | 11 §2、spec-tool |
 * | Clause | `id`、`statement`；`constrains`（Feature 或 Rule；有寫就是完整取代 Contract 的範圍，至少一個）；選填的 `anchors`（P1-18） | 11 §2、§7.3、spec-tool |
 * | Scenario | `title`；`steps[]`（`{ keyword, text }`，關鍵字不帶語言）；`demonstrates`（Rule、Clause、Feature、Contract，至少一個）；選填的 `eventPath`（`{ lifecycleId, events }`，P1-21，格式和重放在 `event-path.ts`） | 11 §2、§7.5、D66、spec-tool |
 *
 * - 每種節點都可以帶 `notes`（不屬於規格，D69）。語意節點沒有狀態欄位（11 §4、D153）。
 * - 刪除 Rule、Clause 是軟刪除（D252，11 §2「內嵌節點的 ID 和刪除」）：節點帶 `deleted: true` 留在檔案裡，保留 ID 和內容，
 *   可以用同一個 ID 復原；它仍然存在，所以指向它的關係照 D110 的「已軟刪除」處理（不擋寫入，種類照樣檢查）。
 * - 文字欄位必填、去掉空白後不能是空的（spec-tool）。Feature、Contract、Scenario 的 title 和步驟文字只能有一行，不含任何換行字元（包括 U+2028、U+2029）
 *   （11 §2、D253；spec-tool 的 `Scenario:` 行）。
 * - 步驟關鍵字只有 `given`、`when`、`then`（D66）：spec-tool 的 And、But 讀進來時就換成前一步的種類，儲存的也只有這三種；
 *   要寫成 And 是匯出（P1-06）的呈現。
 * - 驗證是嚴格的：不認得的欄位不通過。之後的工作項目加上的欄位（`anchors`、`decisionTable`、`eventPath`、範例資料的引用、
 *   `derivedFrom`）在各自的工作項目加進這裡。Rule、Clause 選填的 `decisionTable`（P1-20，11 §8）的格式和寫入時的拒絕在
 *   `decision-table.ts`。Rule、Clause 選填的 `anchors`（P1-18，11 §7.3）的格式、寫入時的拒絕（種類和目標的組合、名稱的寫法、
 *   重複），以及決策表的 `guards[].event` 要是同一條 Rule 的 condition 錨點的事件，在 `anchors.ts`。
 * - Scenario 選填的 `fixtures`（P1-08）：引用的範例資料（11 §2 的表格、D91），內部 ID 的列表，是結構性引用，不是關係（21 §2）。
 *   格式和關係目標相同（UUIDv7、不重複、有寫就至少一個），順序照寫入的保留。目標不存在、已軟刪除、不是範例資料都牽涉其他資源，
 *   照 D110 只產生診斷（`validate`），寫入時不檢查。
 * - Rule、Clause 的 `statement` 裡的 `{{ref:<內部 ID>}}`（P1-05，21 §2）：寫法和解析在 `text-refs.ts`。標記本身寫錯（中間不是
 *   UUIDv7、沒有收尾）寫入時拒絕（`semantic.invalid_text_ref`）；目標不存在、已軟刪除、種類不對牽涉其他資源，照 D110 只產生診斷。
 *
 * **寫入時就拒絕**（11 §2、D250：資源本身看得出來、和其他資源無關的錯誤）：上面的格式錯誤、步驟順序不是
 * `Given* → When+ → Then+`、同一個關係重複同一個目標，以及關係的目標存在但種類不在允許範圍內（{@link checkRelationKinds}）。
 * 目標不存在、已軟刪除只產生診斷，不擋寫入（D110），這裡不檢查；同一個 ID 出現在兩個檔案也是 validate 的檢查（20 §7）。
 */

/** 以檔案儲存的四種語意節點，也是它們在儲存引擎裡的集合種類。 */
export const SEMANTIC_RESOURCE_KINDS = Object.freeze(['story', 'feature', 'contract', 'scenario'] as const)
export type SemanticResourceKind = typeof SEMANTIC_RESOURCE_KINDS[number]

/** 內嵌在 Feature、Contract 裡的節點種類。 */
export type EmbeddedNodeKind = 'rule' | 'clause'
export type SemanticNodeKind = SemanticResourceKind | EmbeddedNodeKind

export function isSemanticResourceKind(value: unknown): value is SemanticResourceKind {
	return typeof value === 'string' && (SEMANTIC_RESOURCE_KINDS as readonly string[]).includes(value)
}

/**
 * Lifecycle（P1-17，11 §7）：屬於語意規格分類（D243），在儲存引擎裡是另一個集合（`semantic/lifecycles`，20 §2），格式和檢查在
 * `lifecycle.ts`、`lifecycle-check.ts`。它不在 {@link SEMANTIC_RESOURCE_KINDS} 裡：那四種節點共用 `validateSemanticData` 和關係的
 * 規則，Lifecycle 沒有關係，內容是 merifold 的 Config 加外殼。
 */
export const LIFECYCLE_RESOURCE_KIND = 'lifecycle'
export type LifecycleResourceKind = typeof LIFECYCLE_RESOURCE_KIND

/** 語意規格分類裡以檔案儲存的資源：四種語意節點和 Lifecycle。 */
export type SemanticStoredKind = SemanticResourceKind | LifecycleResourceKind

export function isSemanticStoredKind(value: unknown): value is SemanticStoredKind {
	return value === LIFECYCLE_RESOURCE_KIND || isSemanticResourceKind(value)
}

export const STEP_KEYWORDS = Object.freeze(['given', 'when', 'then'] as const)
export type StepKeyword = typeof STEP_KEYWORDS[number]

export type ScenarioStep = Readonly<{ keyword: StepKeyword; text: string }>

export type StoryData = Readonly<{ title: string; actor: string; goal: string; value: string; motivates: readonly string[]; notes?: string; derivedFrom?: readonly string[] }>
export type RuleData = Readonly<{ id: string; statement: string; uiNotNeeded?: true; definition?: true; anchors?: readonly Anchor[]; decisionTable?: DecisionTable; notes?: string; deleted?: true }>
export type FeatureData = Readonly<{ title: string; summary: string; rules: readonly RuleData[]; notes?: string; derivedFrom?: readonly string[] }>
export type ClauseData = Readonly<{ id: string; statement: string; constrains?: readonly string[]; anchors?: readonly Anchor[]; decisionTable?: DecisionTable; notes?: string; deleted?: true }>
export type ContractData = Readonly<{ title: string; summary: string; constrains: readonly string[]; clauses: readonly ClauseData[]; notes?: string; derivedFrom?: readonly string[] }>
export type ScenarioData = Readonly<{ title: string; steps: readonly ScenarioStep[]; demonstrates: readonly string[]; eventPath?: EventPath; notes?: string; derivedFrom?: readonly string[]; fixtures?: readonly string[] }>

export type SemanticData = Readonly<{ story: StoryData; feature: FeatureData; contract: ContractData; scenario: ScenarioData }>

/** 三種關係（11 §2、21 §3）。 */
export type SemanticRelation = 'motivates' | 'demonstrates' | 'constrains' | 'derivedFrom'

/**
 * `derivedFrom`（P1-09；21 §3、D63）：語意節點的來源。Story、Feature、Contract、Scenario 這四種資源和 Lifecycle 都可以帶（21 §3「資源 → 主題、
 * 草圖、View」，存在來源資源上；11 §7.3〔推得：D250〕；Rule、Clause 是內嵌節點，不是資源）。Lifecycle 的格式在 `lifecycle.ts`。內部 ID 的列表，格式和其他關係相同（UUIDv7、不重複、有寫就
 * 至少一個），選填。目標種類目前只有主題（`topic`）：草圖和 View 在之後的階段，加上時在 {@link DERIVED_FROM_TARGET_KINDS} 補上。
 * 目標存在但不是主題時寫入拒絕（11 §2、D250）；不存在、已軟刪除只產生診斷（D110）。Impact 不沿 `derivedFrom` 擴散（D147，
 * `src/product/workspace-impact.ts`）。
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

/**
 * 每個關係欄位允許的目標種類（11 §2、21 §3，沿用 spec-tool）：`motivates` Story → Feature；`demonstrates` Scenario → Rule、
 * Clause、Feature、Contract；`constrains` Contract → Feature，Clause → Feature 或 Rule（research/spec-tool.md）。
 */
export const RELATION_TARGET_KINDS: Readonly<Record<'story.motivates' | 'scenario.demonstrates' | 'contract.constrains' | 'clause.constrains', readonly SemanticNodeKind[]>> = Object.freeze({
	'story.motivates': Object.freeze(['feature'] as const),
	'scenario.demonstrates': Object.freeze(['rule', 'clause', 'feature', 'contract'] as const),
	'contract.constrains': Object.freeze(['feature'] as const),
	'clause.constrains': Object.freeze(['feature', 'rule'] as const),
})

/**
 * 一個關係最多幾個目標（每一條寫入路徑都檢查）：防止一次寫入或一批操作在單一節點上堆出幾萬個目標、讓寫入佔住鎖太久（P1-03
 * review）。數字是實作的上限，不是規格。
 */
export const MAX_RELATION_TARGETS = 1000

/**
 * 一個 Feature、Contract 最多幾個內嵌節點（包括已軟刪除的，它們也留在檔案裡）：每一次改寫都要處理整份列表，沒有上限時一批
 * 操作在上萬條 Rule 的檔案上會佔住鎖十幾秒（P1-03 review）。每一條寫入路徑都檢查；數字是實作的上限，不是規格。
 */
export const MAX_EMBEDDED_NODES = 1000

/**
 * 一個節點內容裡的一組關係目標：JSON pointer、關係、允許的目標種類和目標 ID。`node` 是這組關係所屬的節點（資源本身是
 * `''`，Clause 是它的 ID），用來和改寫前的版本對照。
 */
export type RelationField = Readonly<{ path: string; node: string; relation: SemanticRelation; allowed: readonly string[]; targets: readonly string[] }>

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
 * 檢查一份節點內容本身（不讀其他資源）：格式、步驟順序、重複的關係、內嵌節點的 ID。`id` 是這個資源的 ID，內嵌節點不能和它
 * 相同。回傳的診斷是空的就通過。
 */
export function validateSemanticData(kind: SemanticResourceKind, id: string, data: unknown): readonly Diagnostic[] {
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
			fields(issues, data, '', ['title', 'summary', 'rules', 'notes', DERIVED_FROM_FIELD])
			text(issues, data, '', 'title', true)
			text(issues, data, '', 'summary')
			embedded(issues, data, id, 'rules', (item, path) => {
				fields(issues, item, path, ['id', 'statement', 'uiNotNeeded', 'definition', 'anchors', 'decisionTable', 'notes', 'deleted'])
				text(issues, item, path, 'statement')
				issues.list.push(...validateAnchorsField(item, path))
				issues.list.push(...validateDecisionTableField(item, path))
				issues.list.push(...validateGuardAnchors(item, path))
				if (Object.hasOwn(item, 'uiNotNeeded') && item.uiNotNeeded !== true)
					issues.add('semantic.invalid_value', jsonPointer(path, 'uiNotNeeded'), 'uiNotNeeded is stored only as true; leave it out when the Rule needs UI.')
				// 領域定義的標示（D267、D280）：只存 `true`；Clause 沒有這個欄位（不在 Clause 的欄位清單裡，寫了是不認得的欄位）。
				if (Object.hasOwn(item, 'definition') && item.definition !== true)
					issues.add('semantic.invalid_value', jsonPointer(path, 'definition'), 'definition is stored only as true: it marks a domain definition Rule, which test-basis and UI requirement coverage leave out (D267, D280); leave it out otherwise.')
				notes(issues, item, path)
			})
			break
		case 'contract':
			fields(issues, data, '', ['title', 'summary', 'constrains', 'clauses', 'notes', DERIVED_FROM_FIELD])
			text(issues, data, '', 'title', true)
			text(issues, data, '', 'summary')
			targets(issues, data, '', 'constrains', true)
			embedded(issues, data, id, 'clauses', (item, path) => {
				fields(issues, item, path, ['id', 'statement', 'constrains', 'anchors', 'decisionTable', 'notes', 'deleted'])
				text(issues, item, path, 'statement')
				issues.list.push(...validateAnchorsField(item, path))
				issues.list.push(...validateDecisionTableField(item, path))
				issues.list.push(...validateGuardAnchors(item, path))
				targets(issues, item, path, 'constrains', false)
				notes(issues, item, path)
			})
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
	// Rule、Clause 的 statement 裡的 `{{ref:<內部 ID>}}`（P1-05，`text-refs.ts`）：標記本身寫錯時寫入拒絕（11 §2）。
	statementRefs(issues, kind, data)
	notes(issues, data, '')
	return issues.list
}

/** 一份（已經通過 {@link validateSemanticData} 的）節點內容裡的所有關係目標。 */
export function relationFields(kind: SemanticResourceKind, data: JsonObject): readonly RelationField[] {
	const own = kindRelationFields(kind, data)
	// 四種資源都可以帶 `derivedFrom`（P1-09）：資源本身的關係，所以 `node` 是 `''`。
	if (!Object.hasOwn(data, DERIVED_FROM_FIELD)) return own
	const targets = Array.isArray(data[DERIVED_FROM_FIELD]) ? (data[DERIVED_FROM_FIELD] as unknown[]).filter((item): item is string => typeof item === 'string') : []
	return [...own, { path: `/${DERIVED_FROM_FIELD}`, node: '', relation: DERIVED_FROM_FIELD, allowed: DERIVED_FROM_TARGET_KINDS, targets }]
}

function kindRelationFields(kind: SemanticResourceKind, data: JsonObject): readonly RelationField[] {
	const list = (value: unknown): readonly string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
	switch (kind) {
		case 'story':
			return [{ path: '/motivates', node: '', relation: 'motivates', allowed: RELATION_TARGET_KINDS['story.motivates'], targets: list(data.motivates) }]
		case 'scenario':
			return [{ path: '/demonstrates', node: '', relation: 'demonstrates', allowed: RELATION_TARGET_KINDS['scenario.demonstrates'], targets: list(data.demonstrates) }]
		case 'contract': {
			const result: RelationField[] = [{ path: '/constrains', node: '', relation: 'constrains', allowed: RELATION_TARGET_KINDS['contract.constrains'], targets: list(data.constrains) }]
			for (const [index, clause] of (Array.isArray(data.clauses) ? data.clauses : []).entries()) {
				if (isRecord(clause) && Object.hasOwn(clause, 'constrains'))
					result.push({ path: `/clauses/${index}/constrains`, node: typeof clause.id === 'string' ? clause.id : `#${index}`, relation: 'constrains', allowed: RELATION_TARGET_KINDS['clause.constrains'], targets: list(clause.constrains) })
			}
			return result
		}
		case 'feature':
			return []
	}
}

/** 一份節點內容裡內嵌節點的 ID 和種類（Feature 的 Rule、Contract 的 Clause）。 */
export function embeddedNodes(kind: SemanticResourceKind, data: JsonObject): readonly Readonly<{ id: string; kind: EmbeddedNodeKind; deleted: boolean }>[] {
	const field = EMBEDDED_FIELDS[kind]
	if (!field || !Array.isArray(data[field])) return []
	const nodeKind: EmbeddedNodeKind = kind === 'feature' ? 'rule' : 'clause'
	return (data[field] as unknown[]).flatMap(item => isRecord(item) && typeof item.id === 'string' ? [{ id: item.id, kind: nodeKind, deleted: item.deleted === true }] : [])
}

/** Scenario 引用範例資料的欄位（P1-08，D91；結構性引用，21 §2）。 */
export const SCENARIO_FIXTURES_FIELD = 'fixtures'

/** 一份 Scenario 內容裡引用的範例資料 ID（照寫入的順序；不是字串的項目略過）。 */
export function scenarioFixtureRefs(data: JsonObject): readonly string[] {
	const list = data[SCENARIO_FIXTURES_FIELD]
	return Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : []
}

/** 內嵌節點所在的欄位：Feature 的 `rules`、Contract 的 `clauses`。 */
export const EMBEDDED_FIELDS: Readonly<Partial<Record<SemanticResourceKind, 'rules' | 'clauses'>>> = Object.freeze({ feature: 'rules', contract: 'clauses' })

/**
 * 一組關係在這次寫入之前的目標（以節點判斷：搬到另一個檔案的 Clause，看它原本所在檔案裡的關係，11 §2〔推得：D110、D250〕）；
 * 這個節點原本沒有這個關係時是 `undefined`。
 */
export type PreviousRelations = (field: RelationField) => Promise<ReadonlySet<string> | undefined>

/** 找出一個 ID 是哪一種節點或資源；不存在時是 `undefined`（D110：不擋寫入）。 */
export type NodeKindResolver = (id: string) => Promise<string | undefined>

/**
 * 關係的目標存在、但種類不在允許範圍內時寫入拒絕（11 §2、D250）。目標不存在不在這裡處理（D110）；已軟刪除的目標仍然存在，
 * 照樣檢查種類。`resolve` 回傳的種類可以是語意節點以外的資源（例如其他集合），一樣不允許。
 *
 * 只檢查這次寫入**新加**的關係：同一個節點在這次寫入之前已經有的同一個目標（`previous`，以節點判斷）不再檢查。原本合法的關係可能因為
 * 目標改了種類（Rule 和 Clause 互轉）而變成種類不對，那牽涉其他節點，照 D110 只產生診斷，不擋寫入（11 §2〔推得：D110、
 * D250〕）；不然轉換的那一次寫入，以及之後任何一次改寫這個資源，都會因為不是這次寫的關係被拒絕。
 */
export async function checkRelationKinds(kind: SemanticResourceKind, data: JsonObject, resolve: NodeKindResolver, previous?: PreviousRelations): Promise<readonly Diagnostic[]> {
	const issues = new Issues()
	for (const field of relationFields(kind, data)) {
		const kept = await previous?.(field)
		for (const [index, target] of field.targets.entries()) {
			if (kept?.has(target)) continue
			const targetKind = await resolve(target)
			if (targetKind !== undefined && !(field.allowed as readonly string[]).includes(targetKind))
				issues.add('semantic.relation_target_kind', jsonPointer(field.path, index), `${field.relation} from a ${field.node !== '' ? 'clause' : kind} cannot target a ${targetKind} (${target}); it targets ${field.allowed.join(', ')} (11 §2).`)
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

/** 內嵌節點的陣列：每一個都是 object、ID 是 UUIDv7，在檔案裡不重複，也不等於檔案本身的 ID。 */
function embedded(issues: Issues, value: Record<string, unknown>, ownerId: string, field: string, check: (item: Record<string, unknown>, path: string) => void): void {
	const list = value[field]
	const at = jsonPointer('', field)
	if (list === undefined) {
		issues.add('semantic.required', at, `${field} is required (it may be empty).`)
		return
	}
	if (!Array.isArray(list)) {
		issues.add('semantic.invalid_value', at, `${field} is a list.`)
		return
	}
	if (list.length > MAX_EMBEDDED_NODES) {
		issues.add('semantic.too_many_nodes', at, `${field} has ${list.length} entries, deleted ones included; a Feature or Contract holds at most ${MAX_EMBEDDED_NODES}.`)
		return
	}
	const seen = new Set<string>([ownerId])
	for (const [index, item] of list.entries()) {
		const path = jsonPointer(at, index)
		if (!isRecord(item)) {
			issues.add('semantic.invalid_value', path, 'An embedded node is an object.')
			continue
		}
		if (!isUuidV7(item.id)) issues.add('semantic.invalid_id', jsonPointer(path, 'id'), 'An embedded node has a lowercase UUIDv7 internal ID (D57).')
		else if (seen.has(item.id)) issues.add('semantic.duplicate_node_id', jsonPointer(path, 'id'), `${item.id} is used more than once in this node.`)
		else seen.add(item.id)
		if (Object.hasOwn(item, 'deleted') && item.deleted !== true)
			issues.add('semantic.invalid_value', jsonPointer(path, 'deleted'), 'deleted is stored only as true (D252); leave it out for a live node.')
		check(item, path)
	}
}

/** Rule、Clause 的 statement 裡不合法的 `{{ref:…}}`（`text-refs.ts`）。內嵌節點的列表本身不合法時由 {@link embedded} 報出，這裡只看讀得到的 statement。 */
function statementRefs(issues: Issues, kind: SemanticResourceKind, data: Record<string, unknown>): void {
	const field = EMBEDDED_FIELDS[kind]
	const list = field === undefined ? undefined : data[field]
	if (!Array.isArray(list) || list.length > MAX_EMBEDDED_NODES) return
	for (const [index, item] of list.entries()) {
		if (isRecord(item) && typeof item.statement === 'string') issues.list.push(...textRefIssues(item.statement, jsonPointer(jsonPointer(`/${field}`, index), 'statement')))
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
