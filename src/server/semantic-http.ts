import { getQuery, type H3Event } from 'h3'
import { MAX_CHAPTERS } from '../platform/semantic/chapters'
import { z } from 'zod'

import { MAX_SEMANTIC_BATCH_OPERATIONS, SEMANTIC_ALIAS_PATTERN } from '../platform/semantic/batch'
import { DERIVED_COVERAGES } from '../platform/semantic/derived-paths'
import { DEFAULT_DERIVED_SCENARIOS_LIMIT, MAX_DERIVED_SCENARIOS_LIMIT } from '../platform/semantic/derived-scenarios'
import { MAX_EVENT_PATH_EVENTS } from '../platform/semantic/event-path'
import { DEFAULT_NAMES_LIMIT, MAX_NAMES_LIMIT, NAME_KINDS } from '../platform/semantic/expression-reads'
import { exportGherkin } from '../platform/semantic/gherkin'
import { LIFECYCLE_VIEW_NAMES } from '../platform/semantic/lifecycle-lint'
import { MAX_OUTLINE_LIMIT, MAX_SEARCH_LIMIT, OUTLINE_KINDS } from '../platform/semantic/reads'
import { LIFECYCLE_RESOURCE_KIND, SEMANTIC_RESOURCE_KINDS } from '../platform/semantic/schema'
import { projectQuery, routeParam, runProjectRoute } from './projects-http'
import type { ChangeSetService } from './projects/change-sets'
import { DEFAULT_IMPACT_LIMIT, MAX_IMPACT_LIMIT } from './projects/impact'
import type { MergeContentChecks } from './projects/workspace-validation'
import { createSemanticService } from './projects/semantic'
import { getServerRuntime } from './runtime'

/**
 * 語意規格的 HTTP 讀取：P1-03 的聚焦讀取（給 Workbench）和 P1-06 的 Gherkin 匯出。D9：規格內容由 Agent 透過 MCP 撰寫，所以
 * **沒有寫入的路由**，批次寫入只有 MCP 的 `write_semantic_nodes`。MCP 的讀取工具呼叫同一個服務（`src/server/projects/semantic.ts`），
 * 輸入用這裡同一份 schema；Gherkin 匯出只走 API，不另外提供 MCP 工具（24 §1、D250）。
 *
 * 和其他 `/api/projects/:slug/*` 一樣接受 Workbench 的 session cookie 或那個專案的 Bearer token；能讀變更集的人（所有成員，
 * D122）就能讀，不是成員的人（包括沒有加進專案的平台管理員）得到 404。讀的是變更集 worktree 裡的內容（`ChangeSetService.read`）。
 *
 * - `GET /api/projects/:slug/change-sets/:changeSetId/semantic[?kinds=story,feature&includeDeleted=true&cursor=…&limit=…]`：
 *   大綱，`{ entries, nextCursor? }`；每一筆帶 revision、標題、關係，Feature 帶它的 Rule（ID、revision、statement 的顯示字串，依 `rank` 再依 ID）。
 * - `GET /api/projects/:slug/change-sets/:changeSetId/semantic/nodes/:nodeId[?includeDeletedRules=true]`：一個節點（Story、Feature、
 *   Rule、Scenario、Lifecycle），`{ node, resource, diagnostics }`；`resource` 是它的資源和 revision；Feature 另外帶 `rules`。
 * - `GET /api/projects/:slug/change-sets/:changeSetId/semantic/search?q=…[&kinds=rule&limit=…]`：搜尋文字欄位，
 *   `{ matches, truncated }`。
 * - 讀取都帶 `diagnostics`：讀不懂、所以略過的檔案（繞過服務的修改），不讓一個壞掉的檔案擋住整個讀取。
 * - Lifecycle（P1-17、F-04b）：大綱的 `kinds` 和搜尋的 `kinds` 多了 `lifecycle`；用 ID 讀到的 Lifecycle 的 `data` 是 key 檢視（11 §7.2〔推得：D323〕），
 *   附上 `lifecycle`（行為投影的 digest 和模型檢查的結果，`src/platform/semantic/lifecycle-check.ts`）。
 *   `?lifecycleViews=diagrams,folded,enabled,config` 時另外附上 `lifecycleViews`（P1-19，11 §7.5、24 §1：每個 member 的狀態圖、折疊後的
 *   抽象圖、可用事件表，`src/platform/semantic/lifecycle-lint.ts`；`config` 是以 `key` 為名稱編譯的 Config，D337）；讀到的不是 Lifecycle 時不理會。
 *
 * 驗證（P1-04；24 §1 的 `validate`，MCP 的 `validate_change_set` 呼叫同一個服務）：
 *
 * - `GET /api/projects/:slug/change-sets/:changeSetId/validation`：`{ diagnostics, summary: { errors, warnings, advisories }, mergeBlocked, … }`。
 *   每一筆診斷帶 `level`（`error` 擋 merge，D110；`warning` 是已軟刪除的目標，D58；`advisory` 只有這個變更集新造成、沒有豁免的已知矛盾才擋，
 *   D472）、`file`（Workspace 裡的路徑）和 `path`（檔案裡的 JSON pointer），擋 merge 的標 `blocksMerge`。`mergeBlocked` 是 null 時還不知道，
 *   讀不到 base 時即使有標 `blocksMerge` 的也是 null（D547，`workspace-validation.ts`）。
 *
 * 語意 diff 和 Impact（P1-13；21 §5、24 §1，D147：變更集頁隨時可以查；MCP 的 `get_changes`、`get_impact` 呼叫同一個服務，
 * `src/server/projects/impact.ts`）：
 *
 * - `GET /api/projects/:slug/change-sets/:changeSetId/changes[?base=<commit>]`：`{ changeSet, base, head, nodes }`，每個有差別的節點
 *   （資源、Asset）一筆，帶 `status`、`affectsReferrers`、`notesChanged`、`hintsChanged`（改了的顯示提示：`keyScenarios`、`decisionTableExample`；沒改時不出現，D534）、`movedFrom`、`reordered`（從 base 的順序變成 head 的順序最少要搬的 Rule，是推定：同一個結果有不同搬法時只列一組；工具重新配發但順序沒變的不列）。
 *   Feature 的章和順序比照 Rule（`movedFrom` 是原本的章，從未分章搬來是 `null`）；章的清單自己一筆（`kind: 'chapters'`，帶 `chapterChanges`，D477）。
 * - `GET /api/projects/:slug/change-sets/:changeSetId/impact[?base=<commit> | ?refs=<id>,<id>]`：`{ changeSet, base, head, sources,
 *   affected, unknownRefs }`；`affected` 每一筆帶分類、`changed`（這個變更集也改到它）和造成影響的引用（`via`）。`refs` 和 `base`
 *   擇一，兩個都給回 400 `malformed_payload`；`base` 不是這個專案裡的 commit 回 400 `change_set.invalid_base`。
 * - 兩者都分頁（`&limit=…&cursor=…`，和大綱一樣）：`nodes`、`affected` 是這一頁，`total`、`totalAffected` 是總數，還有下一頁時帶
 *   `nextCursor`；`cursor` 不對回 400 `semantic.invalid_cursor`。`sources` 最多 500 筆，`totalSources` 是總數。
 *
 * Gherkin 匯出（P1-06；11 §2「第 1 階段的最小匯出」、D59、D250）。從長期分支讀等交接（P1-16）需要從 Git 物件讀語意集合時一起做
 * （11 §2〔推得：D250〕）。
 *
 * - `GET /api/projects/:slug/change-sets/:changeSetId/semantic/features/:nodeId/gherkin[?language=<代碼>]`（範圍是一個 Feature，D336）
 *
 * 回傳 `{ language, files: [{ name, content }], diagnostics }`（`diagnostics` 列出讀不懂、所以略過的檔案）：`name` 是 `<nodeId>.feature`，`content` 是檔案內容。`language` 預設 `en`，
 * 只接受 Gherkin 官方支援的語言代碼，其他值（包括重複的參數）回 400 `gherkin.unsupported_language`；這個檢查在讀變更集的權限
 * 檢查之後，不能拿參數探測專案或變更集。節點不存在回 404 `gherkin.node_not_found`，已軟刪除回 404 `gherkin.node_deleted`；
 * 範圍本身讀不懂或不合法、範圍內的 Scenario 不合法（包括繞過服務改成多行的 title）回 422 `gherkin.invalid_source`；步驟寫出來會被
 * 讀成另一個關鍵字時回 422 `gherkin.ambiguous_step`。
 *
 * 模型衍生的 Scenario（P1-22；11 §2、§7.5）：`?derived=true[&coverage=effects|global][&compact=true]` 時，`files` 在手寫 Scenario
 * 的檔案之後，範圍牽涉的每個 Lifecycle 加一個 `<Lifecycle ID>.derived.feature`（帶 `derived`：Lifecycle、digest、覆蓋方式、案例數、
 * 是否截斷），規則在 `src/platform/semantic/gherkin.ts`。參數不對（包括沒有 `derived=true` 卻給了 `coverage`、`compact`）回 400
 * `gherkin.invalid_option`，同樣在權限檢查之後。
 */

export type HttpSemanticServices = Readonly<{ changeSets: () => ChangeSetService; merges?: () => MergeContentChecks }>

const defaults: HttpSemanticServices = { changeSets: () => getServerRuntime().changeSets, merges: () => getServerRuntime().merges }

const semanticOf = (services: HttpSemanticServices) => createSemanticService(services)

const SEMANTIC_NODE_KINDS = [...SEMANTIC_RESOURCE_KINDS, LIFECYCLE_RESOURCE_KIND] as const
/** 大綱的種類：Story、Feature、Scenario、名詞（F-02）和 Lifecycle（P1-17）；Rule 列在 Feature 底下。 */
const OUTLINE_KIND_VALUES = OUTLINE_KINDS

const nodeId = z.string().min(1).max(100)
const nodeRef = z.string().min(1).max(100).describe('An internal ID (lowercase UUIDv7) or a tmp: alias defined by a create in this batch.')
const nodeRefs = z.array(nodeRef).max(1000)
const alias = z.string().regex(SEMANTIC_ALIAS_PATTERN).describe('A temporary alias for the new node, such as tmp:feature1; other operations of this batch can use it wherever they write an internal ID.')
const content = (description: string) => z.object({}).passthrough().describe(description)
/** Rule 的位置（11 §2「`rank`」、24 §1）：呼叫端不寫 `rank`，只說放在哪裡。 */
const place = z.union([
	z.object({ first: z.literal(true) }).strict(),
	z.object({ last: z.literal(true) }).strict(),
	z.object({ before: nodeRef }).strict(),
	z.object({ after: nodeRef }).strict(),
]).describe('Where the Rule goes among its Feature\'s Rules, or the Feature among the Features of its chapter: { first: true }, { last: true } (default), { before: <ID> } or { after: <ID> } (a live Rule of the same Feature, or a live Feature of the same chapter). The tool assigns the order key (rank); never write rank.')

/** 讀一個節點（HTTP 的 `semantic/nodes/:nodeId`；MCP `get_semantic_node` 另外接受 `key`，{@link mcpNodeQuerySchema}）。 */
export const nodeQuerySchema = z.object({
	id: nodeId.describe('The internal ID of a Story, Feature, Rule, Scenario, noun, operation or Lifecycle.'),
	includeDeletedRules: z.boolean().optional().describe('For a Feature, also list its deleted Rules in rules (D58).'),
	lifecycleViews: z.array(z.enum(LIFECYCLE_VIEW_NAMES)).min(1).max(LIFECYCLE_VIEW_NAMES.length).optional().describe('For a Lifecycle, the views to compute from its model (11 §7.5): diagrams (one state diagram per FSM member, with mermaid), folded (the abstract view by fold, with its nondeterminism; null without fold), enabled (the available events table: for each reachable state, the events that can happen and the state they lead to), config (the Lifecycle model Config with keys as names, for reading; analysis uses ID names, D337). Names in views are element keys. Ignored for other nodes.'),
}).strict()

/**
 * MCP `get_semantic_node` 的輸入：`id` 或名稱擇一（24 §1「讀寫工具接受和回傳名稱」〔共識：D323、D324〕；F-02 的名稱是名詞的 `key`，只看
 * 沒有刪除的名詞，D341）。
 */
export const mcpNodeQuerySchema = z.object({
	...nodeQuerySchema.shape,
	id: nodeId.optional().describe('The internal ID of a Story, Feature, Rule, Scenario, noun, operation or Lifecycle. Give id or key.'),
	key: z.string().min(1).max(100).optional().describe('Instead of id: a name in the Workspace namespace (case-insensitive; D341): the key of a noun or an operation, or of a formula, predicate or decision table, which reads the Rule that holds it. Only definitions that are not deleted have a name.'),
}).strict()

/** 查名稱（MCP `find_semantic_names`，W-03d）。 */
export const namesQuerySchema = z.object({
	prefix: z.string().max(64).optional().describe('Only names that start with this text (case-insensitive, like the namespace; D341).'),
	kinds: z.array(z.enum(NAME_KINDS)).min(1).max(NAME_KINDS.length).optional().describe('Only these kinds of definition.'),
	limit: z.number().int().min(1).max(MAX_NAMES_LIMIT).optional().describe(`Names to list (default ${DEFAULT_NAMES_LIMIT}).`),
}).strict()

/** 試算（MCP `evaluate_expressions`，W-03d、W-03e，D328 第 3 點）。 */
export const evaluateQuerySchema = z.object({
	definitions: z.array(z.string().min(1).max(100)).max(100).optional().describe('The formulas, predicates and decision tables to compute: names (case-insensitive) or IDs. May be left out when only scenario is given.'),
	scenario: z.string().min(1).max(100).optional().describe('A Scenario ID: also compute every row of its examples table as validate does (expected and computed values, the status of each, the guards on its eventPath and the row\'s position), W-03f.'),
	inputs: z.record(z.string().min(1).max(100), z.unknown()).optional().describe('Values of the nouns they read, keyed by noun name or ID, written like the JSON Schema made from the noun: numbers as decimal strings ("1080", "12.50"; no units or currency, they come from the noun type), booleans, enum values by value, a list as objects with field keys.'),
	states: z.record(z.string().min(1).max(200), z.string().min(1).max(100)).optional().describe('For decision tables with Lifecycle columns, and formulas and predicates that read a Lifecycle state ({ state, in }, D463): the state of each, keyed by the column\'s name (the member key path, or the root machine key) or column ID, as a state key or ID; a formula or predicate state may also be keyed by the Lifecycle ID (followed by /<member ID path>), which tells apart two Lifecycles of the same name.'),
	operation: z.string().min(1).max(100).optional().describe('For decision tables with an operation column ({ operation: true }, D489): which operation, by its key (case-insensitive) or ID; one of the operations the table\'s Rule anchors as condition or permission.'),
	comparisons: z.boolean().optional().describe('Also list every comparison that was computed and the values on both sides (boundaries, 11 §6).'),
}).strict()

/** 大綱（MCP `get_semantic_outline`）。 */
export const outlineQuerySchema = z.object({
	kinds: z.array(z.enum(OUTLINE_KIND_VALUES)).min(1).max(OUTLINE_KIND_VALUES.length).optional(),
	includeDeleted: z.boolean().optional().describe('Also list deleted resources and deleted Rules (D58).'),
	cursor: z.string().max(200).optional().describe('nextCursor of the previous page.'),
	limit: z.number().int().min(1).max(MAX_OUTLINE_LIMIT).optional(),
}).strict()

/** 搜尋（MCP `search_semantic_nodes`）。 */
export const searchQuerySchema = z.object({
	query: z.string().min(1).max(200).describe('Text to find, case-insensitive, in titles, summaries, statements, step texts, noun keys and definitions, Lifecycle event titles and state narratives, and notes.'),
	kinds: z.array(z.enum(SEMANTIC_NODE_KINDS)).min(1).max(SEMANTIC_NODE_KINDS.length).optional(),
	limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional(),
}).strict()

const baseCommit = z.string().min(1).max(100).describe('A full commit ID in this project to compare with instead of the change set\'s base (the target branch commit it is synced to).')

const impactPage = {
	cursor: z.string().max(1000).optional().describe('nextCursor of the previous page.'),
	limit: z.number().int().min(1).max(MAX_IMPACT_LIMIT).optional().describe(`Entries per page (default ${DEFAULT_IMPACT_LIMIT}).`),
}

/** 語意 diff（MCP `get_changes`）。 */
/** `validate`（24 §1）的參數，HTTP 和 MCP 共用。 */
export const validateQueryShape = z.object({
	wait: z.boolean().optional().describe('Wait until every claim has a result, for at most 40 seconds, and then report; without it the report comes at once with what is known so far (D499).'),
	recheck: z.boolean().optional().describe('Only with wait: true. Check once more the claims about how the system runs (claims of a Rule) that ran out of CPU time; wait alone already does that once for the same content. Until the new result is there, the last one is reported (17 §9.4, D593).'),
}).strict()
type ValidateQuery = z.infer<typeof validateQueryShape>
/** 參數之間的規則：`recheck` 單獨帶是參數錯誤（17 §9.4〔共識：D593〕）。 */
export const recheckWaits: [(value: ValidateQuery) => boolean, { message: string; path: string[] }] = [value => value.recheck !== true || value.wait === true, { message: 'recheck: true only works together with wait: true.', path: ['recheck'] }]
export const validateQuerySchema = validateQueryShape.refine(...recheckWaits)

export const changesQuerySchema = z.object({ base: baseCommit.optional(), ...impactPage }).strict()

/** Impact（MCP `get_impact`）：`refs` 和 `base` 擇一（24 §1 的 `get_impact(refs | base)`）。 */
export const impactQuerySchema = z.object({
	refs: z.array(nodeId).min(1).max(200).optional().describe('Internal IDs to check before changing them: lists who references these nodes now, as if they changed. A Rule is its own node (D321): give the Rule ID, not its Feature. A Scenario lists every row of its example table (D404).'),
	base: baseCommit.optional(),
	...impactPage,
}).strict().refine(value => value.refs === undefined || value.base === undefined, { message: 'Give refs or base, not both.' })

/**
 * 批次寫入的輸入（只給 MCP 的 `write_semantic_nodes`，D9）。內容（`data`）的欄位在這裡不展開，由 `nodes.ts` 檢查，診斷的位置
 * 照樣對應請求。
 */
export const semanticBatchSchema = z.object({
	operations: z.array(z.discriminatedUnion('op', [
		z.object({
			op: z.literal('create'),
			kind: z.enum(SEMANTIC_NODE_KINDS),
			alias: alias.optional(),
			place: place.optional().describe('Only for a rule (among its Feature\'s Rules) or a feature (among the Features of its chapter, or of Ungrouped); default last.'),
			data: content('The node\'s content without ids. Story { title, actor, goal, value, motivates[], notes? }; Feature { title, summary, keyScenarios?[ordered IDs or tmp: aliases of Scenarios that demonstrate it or its Rules, each listed once: the tabs of the Feature page\'s scenario switcher; a display hint, not a relation, it never makes anything affected, D460], chapter?[the ID or tmp: alias of a chapter from the chapters operation; leave it out for Ungrouped], notes? } (its Rules are separate rule nodes; never write rank); rule { parent (its Feature, may be a tmp: alias), statement (fragments [{ text } | { ref: <Rule or noun ID or tmp: alias> } | { number: <a meaningful number as written> } | { plain: <a number that is not a value, as written> }], or text with {{ref:<ID | tmp:alias | noun key>}}, {{number:…}}, {{plain:…}}; D413), uiNotNeeded?, normalizationNotNeeded?[true only when the Rule is not logic and a person judges it, e.g. a tone of voice; a measured target such as a response time is a typed noun and a Predicate, and logic with no format yet stays unmarked with the reason in notes; a marked Rule is left out of the normalization coverage and gets no hint, D402], constrains?[other Features or Rules it also constrains, never its own Feature, D336], anchors?, decisionTable?, decisionTableExample?[the key of one of its decisionTable rules: the example row in the Workbench reading view, the first rule when left out; not in the digest, D440], notes? } (never write rank: give place); Scenario { title, given?[step], when[step, at least one], then[step, at least one] (each step { text: fragments [{ text } | { ref: <noun ID or tmp: alias> }] } or text with {{ref:<ID | tmp:alias | noun key>}}, one line; no keyword field, D331), demonstrates[Rules or Features], eventPath?{ lifecycleId, events[<public event>] }, fixtures?[example dataset IDs], notes? }; noun { key (camelCase starting with a lowercase letter, unique in the Workspace ignoring case: a new or renamed key that another live noun already uses is refused, D324, D341), title (one line), definition (fragments or text with {{ref:…}}, like a statement; may refer to Rules and nouns, D340), notes? } (a domain definition is a noun, not a Rule, D321), type? (the shape of its values, as the description of the tool says), definedBy?, per?, initial?, outside?; operation { key, title, params?[nouns], outcomes[{ key, code, title, kind: success|failure, source?: environment, changes?[nouns], events?[{ lifecycleId, event, whenUnavailable?: <failure outcome key> }], creates?: <Lifecycle>, whenExists?: <failure outcome key> }], notes? } (D463; a Rule anchors on it with anchors[{ operationId, kind: condition|permission|effect|invariant, outcome?, predicate? }]); every node may also carry derivedFrom?[topic IDs] (the topics it comes from, create_topic). References into a Lifecycle are stored as element IDs (D323); each such place takes the element key, its ID, or { id, key } as read (id wins), and a key is resolved in the Lifecycle after this batch (a key that does not resolve refuses the batch): anchors[{ lifecycleId, event: <public event>, kind } or { lifecycleId, state: <state>, member?: [<member> from the root down to the FSM; required when the root is a composition, left out when it is an FSM], kind }], kind condition (on a condition event), data and permission anchor an event only, invariant an event or a state (11 §7.3); an invariant anchor may add predicate: the name or ID of a Predicate (stored as its ID, read by name), whose example rows at the anchored place make it verification evidence (11 §6, D312); display on a read anchor is ignored. An anchor on the shape of a noun is { nounId: <noun key, tmp: alias or ID>, kind: "shape", fields: ["<field key>", "<record or list field>.<field key>", …] } (11 §6, §7.3): the fields the Rule is about, at least one, through records, lists and fields that take the type of a noun; one such anchor per noun in a Rule. decisionTable { id?, key (camelCase, a name in the Workspace namespace like nouns, formulas and predicates, D324), title?, inputs[<source> or { id?, source: <source> }] (a source is the name or ID of a typed scalar noun, a formula or a predicate, { noun | formula | predicate: <name or ID> }, or { lifecycleId, member?: [<member>…] }; no domain of its own, one column per source, and a column is shown by its source\'s name, a Lifecycle member by its key path), outputs[{ id?, key, title?, type: <scalar type like a noun type> or { noun: <name> } }], hitPolicy: unique|first|deny-overrides, deny?{ output: <output key>, values }, rules[{ id?, key, title?, when?: { <column name>: <cell> }, then: { <output key>: <value> }, why?: <fragments or text> }] (order matters for first), infeasible?[{ id?, when, why }] (why required), guards?[{ event, output: <output key>, values }] (each event is the event of one of the Rule\'s condition anchors) } (11 §8): a cell is true/false, an enum value, a Lifecycle state key, a decimal string in the column type\'s own unit ("20000"), or an interval { gt|gte, lt|lte }, or a list of those as a union; a value in then, deny or guards is written like one cell; ids are kept as read (an output or rule without id keeps the ID of the one with the same key, a column the one with the same source); eventPath events are public events. A lifecycleId may be a tmp: alias. lifecycle is the key view (11 §7.2): { subject { title, summary }, root: <machine key>, machines: { <key>: { id?, kind: fsm, initial: <state>, states: { <key>: { id?, on?: { <event>: <state> }, final?: true, transient?: true, title?[a short one-line name shown on the state diagram, not in the digest, D437], narrative? } }, events: { <key>: { id?, title?, initiator?: user|service|environment, condition?: true, interrupt?: true } }, signals?, observables?, assertions?: { <key>: { id?, necessary: true|false (required, D323), kind, when?, assert, event?, within?, title? } }, title? } or { id?, kind: composition, members: { <key>: { id?, machine: <machine key>, title? } }, events: { <key>: { id?, dispatch: [{ member, event }], title?, initiator?, condition?, interrupt? } }, routes?, signals?, finalMembers?, observables?, assertions?, title? } }, fold?{ member?: [<member>…], merge: { <state>: <state> } }, notes? }; references inside are keys. A write replaces the whole Lifecycle (D342): an element with id is that existing element (changing its key renames it, and every reference keeps pointing at it); an id this Lifecycle does not have, if it is a lowercase UUIDv7 no other element uses, becomes the ID of that element (so writing back your own version from get_change_set_conflicts, or adding back a removed element with its old id, keeps the references, D352); without id it keeps the ID of the existing element with the same key in the same scope; any other key is a new element; an existing element left out is removed. The paths of Lifecycle diagnostics in responses name keys in this view (D353). Only the root\'s public events carry title, initiator, condition and interrupt.'),
		}).strict(),
		z.object({
			op: z.literal('update'),
			id: nodeRef,
			data: content('The node\'s whole content, without id. A Rule keeps its parent and rank, a Feature its chapter and rank: leave them out or write them unchanged; change them with move.'),
		}).strict(),
		z.object({ op: z.literal('delete'), id: nodeRef }).strict(),
		z.object({ op: z.literal('restore'), id: nodeRef }).strict(),
		z.object({
			op: z.literal('move'),
			id: nodeRef.describe('The Rule or Feature to move; it keeps its ID.'),
			parent: nodeRef.optional().describe('Only for a Rule: the Feature to move it into (default: its current Feature).'),
			chapter: nodeRef.nullable().optional().describe('Only for a Feature: the chapter to move it into (an ID, or a tmp: alias from the chapters operation of this batch), or null for Ungrouped (default: its current chapter).'),
			place: place.optional().describe('Where it goes among that Feature\'s Rules, or among the Features of that chapter (default last when parent or chapter changes).'),
		}).strict(),
		z.object({
			op: z.literal('chapters'),
			list: z.array(z.object({
				id: z.string().min(1).max(100).optional().describe('An existing chapter\'s ID; leave it out for a new chapter (the tool assigns its ID).'),
				alias: alias.optional().describe('A temporary alias for a new chapter; Feature create data.chapter and move chapter can use it in this batch.'),
				title: z.string().max(1000),
			}).strict()).max(MAX_CHAPTERS).describe('The whole chapter list in order; it replaces the stored list (D460). Removing a chapter that Features still name is allowed: validate warns and the outline puts them under Ungrouped.'),
			expectedRevision: z.string().max(200).optional().describe('The revision of the chapter list you read (get_semantic_outline chapters.revision); required once the list exists, left out before.'),
		}).strict(),
		z.object({
			op: z.literal('relate'),
			id: nodeRef,
			relation: z.enum(['motivates', 'demonstrates', 'constrains', 'derivedFrom']),
			add: nodeRefs.optional(),
			remove: nodeRefs.optional(),
		}).strict(),
	])).min(1).max(MAX_SEMANTIC_BATCH_OPERATIONS),
	expectedRevisions: z.record(z.string().max(100), z.string().max(200)).optional().describe('The revision you read of every existing resource this batch changes, keyed by resource ID (a Rule has its own revision). Required; a conflicted resource needs the revision of the target version (D230).'),
}).strict()

/** 讀一個節點的選項（HTTP 和 MCP 共用）。 */
export function nodeReadOptions(input: Pick<z.infer<typeof nodeQuerySchema>, 'includeDeletedRules' | 'lifecycleViews'>): Readonly<{ includeDeletedRules?: true; lifecycleViews?: typeof input.lifecycleViews }> {
	return { ...(input.includeDeletedRules === true ? { includeDeletedRules: true } : {}), ...(input.lifecycleViews ? { lifecycleViews: input.lifecycleViews } : {}) }
}

function list(value: unknown): unknown {
	return typeof value === 'string' && value !== '' ? value.split(',') : value
}

function flag(value: unknown): unknown {
	return value === 'true' ? true : value === 'false' ? false : value
}

function integer(value: unknown): unknown {
	return typeof value === 'string' && /^\d{1,6}$/u.test(value) ? Number(value) : value
}

export async function getSemanticOutlineForHttp(event: H3Event, services: HttpSemanticServices = defaults) {
	const query = getQuery(event)
	const parsed = projectQuery(event, outlineQuerySchema, { kinds: list(query.kinds), includeDeleted: flag(query.includeDeleted), cursor: query.cursor, limit: integer(query.limit) })
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, async actor => semanticOf(services).outline(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor, parsed.data))
}

export async function getSemanticNodeForHttp(event: H3Event, services: HttpSemanticServices = defaults) {
	const query = getQuery(event)
	const parsed = projectQuery(event, nodeQuerySchema, { id: routeParam(event, 'nodeId'), includeDeletedRules: flag(query.includeDeletedRules), lifecycleViews: list(query.lifecycleViews) })
	if (!parsed.ok) return parsed.response
	// `at`（只有 `base`）不在 MCP 共用的 schema 裡：只給 Workbench 的「改了哪裡」用，檢查在服務裡、權限檢查之後。
	const at = query.at
	return runProjectRoute(event, async actor => at === undefined
		? semanticOf(services).node(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), parsed.data.id, actor, nodeReadOptions(parsed.data))
		: semanticOf(services).nodeAt(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), parsed.data.id, at, actor, nodeReadOptions(parsed.data)))
}

export async function searchSemanticNodesForHttp(event: H3Event, services: HttpSemanticServices = defaults) {
	const query = getQuery(event)
	const parsed = projectQuery(event, searchQuerySchema, { query: query.q, kinds: list(query.kinds), limit: integer(query.limit) })
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, async actor => semanticOf(services).search(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor, parsed.data))
}

/** 變更集內容的驗證（P1-04，24 §1 的 `validate`；MCP `validate_change_set`）。 */
export async function getChangeSetValidationForHttp(event: H3Event, services: HttpSemanticServices = defaults) {
	const parsed = projectQuery(event, validateQuerySchema, { wait: flag(getQuery(event).wait), recheck: flag(getQuery(event).recheck) })
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, async actor => semanticOf(services).validate(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor, parsed.data))
}

/** 變更集的語意 diff（P1-13，24 §1 的 `get_changes`；MCP `get_changes`）。 */
export async function getChangeSetChangesForHttp(event: H3Event, services: HttpSemanticServices = defaults) {
	const query = getQuery(event)
	const parsed = projectQuery(event, changesQuerySchema, { base: query.base, cursor: query.cursor, limit: integer(query.limit) })
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, async actor => semanticOf(services).changes(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor, parsed.data))
}

/** 變更集的 Impact（P1-13，24 §1 的 `get_impact`；MCP `get_impact`）。 */
export async function getChangeSetImpactForHttp(event: H3Event, services: HttpSemanticServices = defaults) {
	const query = getQuery(event)
	const parsed = projectQuery(event, impactQuerySchema, { refs: list(query.refs), base: query.base, cursor: query.cursor, limit: integer(query.limit) })
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, async actor => semanticOf(services).impact(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor, parsed.data))
}

export function exportGherkinForHttp(event: H3Event, services: HttpSemanticServices = defaults) {
	const { language, derived, coverage, compact } = getQuery(event)
	return runProjectRoute(event, async actor => services.changeSets().read(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor, reader =>
		exportGherkin(reader, { id: routeParam(event, 'nodeId'), language, derived, coverage, compact })))
}

// ---- 衍生的 Scenario（P1-22；24 §1 第 1 階段補充的工具，只有 MCP：`get_derived_scenarios`、`replay_event_path`） ----

const lifecycleRef = z.string().min(1).max(100).describe('The internal ID of a Lifecycle.')

/** 衍生的 Scenario（MCP `get_derived_scenarios`）。 */
export const derivedScenariosQuerySchema = z.object({
	lifecycleId: lifecycleRef,
	coverage: z.enum(DERIVED_COVERAGES).optional().describe('effects (default): one shortest case per distinct event effect (Lifecycle effects coverage, 11 §7.5); global: one case per reachable edge, for comparison.'),
	compact: z.boolean().optional().describe('Drop a case whose path is a strict prefix of another kept case.'),
	language: z.string().max(20).optional().describe('Gherkin keyword language of the file, such as en (default) or zh-TW.'),
	includeFile: z.boolean().optional().describe('Include the whole derived .feature file (default true); pass false for a large model and read the scenarios page by page.'),
	cursor: z.string().max(100).optional().describe('nextCursor of the previous page of scenarios.'),
	limit: z.number().int().min(1).max(MAX_DERIVED_SCENARIOS_LIMIT).optional().describe(`Scenarios per page (default ${DEFAULT_DERIVED_SCENARIOS_LIMIT}).`),
}).strict()

/** 在模型上重放一串事件（MCP `replay_event_path`）。 */
export const replayEventsQuerySchema = z.object({
	lifecycleId: lifecycleRef,
	events: z.array(z.string().min(1).max(200)).min(1).max(MAX_EVENT_PATH_EVENTS).describe('Public events replayed in order from the initial state: each its key or element ID.'),
}).strict()
