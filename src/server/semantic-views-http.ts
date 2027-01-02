import { getQuery, type H3Event } from 'h3'
import { z } from 'zod'

import { LIFECYCLE_VIEW_NAMES } from '../platform/semantic/lifecycle-lint'
import { DEFAULT_RELATION_DEPTH, DEFAULT_RELATION_LIMIT, MAX_RELATION_DEPTH, MAX_RELATION_LIMIT } from '../platform/semantic/local-relations'
import { MAX_OUTLINE_VIEW_LIMIT, OUTLINE_KINDS } from '../platform/semantic/reads'
import { DEFAULT_TRACEABILITY_LIMIT, MAX_TRACEABILITY_LIMIT } from '../platform/semantic/traceability-view'
import { handoffAtSchema } from './handoff-http'
import { projectQuery, routeParam, runProjectRoute } from './projects-http'
import type { SemanticViewService } from './projects/semantic-views'
import { getServerRuntime } from './runtime'

/**
 * Workbench 的語意規格畫面的 HTTP 讀取（P1-26、W-03i1；11 §6；規則見 `projects/semantic-views.ts`）。和其他 `/api/projects/:slug/*` 一樣接受
 * Workbench 的 session cookie 或那個專案的 Bearer token；所有成員都能讀（D122），不是成員的人得到 404。都是唯讀（D9），輸出不帶 `revision`。
 *
 * 來源和交接相同（D84，沒有預設值）：`branch=<長期分支>` 或 `changeSetId=<開啟中的變更集>` 給一個；兩個都沒給或都給回 400
 * `malformed_payload`，不是長期分支或沒有這個開啟中的變更集回 404 `semantic.source_not_found`，暫時讀不到回 409
 * `semantic.source_unavailable`。每個回應帶 `source` 和 `gitCommit`（讀的是哪個 commit）。
 *
 * - `GET /api/projects/:slug/semantic[?kinds=story,feature&includeDeleted=true&cursor=…&limit=…]`：大綱樹，`{ entries, nextCursor? }`，`limit` 最多 5000；
 *   Feature 帶它的 Rule，Story 帶 `motivates`，Scenario 帶 `demonstrates`，名詞帶 `key`。
 * - `GET /api/projects/:slug/semantic/nodes/:nodeId[?includeDeletedRules=true&lifecycleViews=diagrams,…]`：一個節點；Rule 的錨點帶顯示字串，
 *   決策表是 key 檢視，另外帶 `decisionTableColumns`（每個輸入欄在 key 檢視的 `when` 裡用的鍵和顯示名稱，照 `inputs` 的順序）和
 *   `decisionTableCheck`（檢查結果和分析出來的區域，區域用 key 檢視的 `when` 寫，W-03i2）；名詞帶 `referencedBy`（被誰引用）。節點不存在
 *   回 404 `semantic.node_not_found`。
 * - `GET /api/projects/:slug/semantic/traceability[?feature=<Feature ID>&offset=…&limit=…]`：追溯矩陣，一列一條 Rule，欄是 Scenario 和
 *   Lifecycle（D46、D116）；每一列帶依據（種類和證據層級分開，D312）、檢查標示（寫出實際檢查了什麼，D265）、邊界覆蓋和落在它上面的其他
 *   覆蓋診斷。`summary` 是篩選之後的，`workspace` 是整個 Workspace 的。`feature` 不是這個來源裡的 Feature 回 404 `semantic.node_not_found`。
 * - `GET /api/projects/:slug/semantic/relations/:nodeId[?depth=1|2&limit=…]`：局部關聯圖，`{ center, depth, nodes, edges, truncated }`。
 * - `GET /api/projects/:slug/semantic/rules/:nodeId/examples[?mutation=true]`（W-03i2）：一條 Rule 和例子有關的讀取，
 *   `{ rule, values, boundaries?, findings, mutation? }`：公式和 Predicate 在算到它的例子列上的值、邊界覆蓋、覆蓋對它的其他診斷（帶建議的
 *   例子列，不儲存，D347）；`mutation=true` 時另外算規格 mutation（按需計算，D345、D360）。不是這個來源裡的 Rule 回 404
 *   `semantic.node_not_found`。
 */

export type HttpSemanticViewServices = Readonly<{ semanticViews: () => SemanticViewService }>

const defaults: HttpSemanticViewServices = { semanticViews: () => getServerRuntime().semanticViews }

const id = z.string().min(1).max(100)

const outlineSchema = z.object({
	at: handoffAtSchema,
	kinds: z.array(z.enum(OUTLINE_KINDS)).min(1).max(OUTLINE_KINDS.length).optional(),
	includeDeleted: z.boolean().optional(),
	cursor: z.string().min(1).max(200).optional(),
	limit: z.number().int().min(1).max(MAX_OUTLINE_VIEW_LIMIT).optional(),
}).strict()

const nodeSchema = z.object({
	at: handoffAtSchema,
	id,
	includeDeletedRules: z.boolean().optional(),
	lifecycleViews: z.array(z.enum(LIFECYCLE_VIEW_NAMES)).min(1).max(LIFECYCLE_VIEW_NAMES.length).optional(),
}).strict()

export const traceabilitySchema = z.object({
	at: handoffAtSchema,
	feature: id.optional().describe('Only the Rules of this Feature.'),
	offset: z.number().int().min(0).optional(),
	limit: z.number().int().min(1).max(MAX_TRACEABILITY_LIMIT).optional().describe(`Rows per page (default ${DEFAULT_TRACEABILITY_LIMIT}).`),
}).strict()

const relationsSchema = z.object({
	at: handoffAtSchema,
	id,
	depth: z.number().int().min(1).max(MAX_RELATION_DEPTH).optional().describe(`Hops from the centre (default ${DEFAULT_RELATION_DEPTH}).`),
	limit: z.number().int().min(1).max(MAX_RELATION_LIMIT).optional().describe(`Nodes to list (default ${DEFAULT_RELATION_LIMIT}).`),
}).strict()

const ruleExamplesSchema = z.object({
	at: handoffAtSchema,
	id,
	mutation: z.boolean().optional().describe('Also run the specification mutation of this Rule (computed on demand).'),
}).strict()

const list = (value: unknown): unknown => typeof value === 'string' && value !== '' ? value.split(',') : value
const flag = (value: unknown): unknown => value === 'true' ? true : value === 'false' ? false : value
const integer = (value: unknown): unknown => typeof value === 'string' && /^\d{1,6}$/u.test(value) ? Number(value) : value
const atOf = (query: Record<string, unknown>) => Object.fromEntries(Object.entries({ branch: query.branch, changeSetId: query.changeSetId }).filter(([, value]) => value !== undefined))
/** 沒有給的選項不帶（`exactOptionalPropertyTypes`）。 */
const given = <T extends Record<string, unknown>>(value: T): { [K in keyof T]?: Exclude<T[K], undefined> } => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> }

export async function getSemanticViewOutlineForHttp(event: H3Event, services: HttpSemanticViewServices = defaults) {
	const query = getQuery(event)
	const parsed = projectQuery(event, outlineSchema, { at: atOf(query), kinds: list(query.kinds), includeDeleted: flag(query.includeDeleted), cursor: query.cursor, limit: integer(query.limit) })
	if (!parsed.ok) return parsed.response
	const { at, ...options } = parsed.data
	return runProjectRoute(event, async actor => services.semanticViews().outline(routeParam(event, 'slug'), actor, at, given(options)))
}

export async function getSemanticViewNodeForHttp(event: H3Event, services: HttpSemanticViewServices = defaults) {
	const query = getQuery(event)
	const parsed = projectQuery(event, nodeSchema, { at: atOf(query), id: routeParam(event, 'nodeId'), includeDeletedRules: flag(query.includeDeletedRules), lifecycleViews: list(query.lifecycleViews) })
	if (!parsed.ok) return parsed.response
	const { at, id: nodeId, ...options } = parsed.data
	return runProjectRoute(event, async actor => services.semanticViews().node(routeParam(event, 'slug'), actor, at, nodeId, given(options)))
}

export async function getSemanticViewTraceabilityForHttp(event: H3Event, services: HttpSemanticViewServices = defaults) {
	const query = getQuery(event)
	const parsed = projectQuery(event, traceabilitySchema, { at: atOf(query), feature: query.feature, offset: integer(query.offset), limit: integer(query.limit) })
	if (!parsed.ok) return parsed.response
	const { at, ...options } = parsed.data
	return runProjectRoute(event, async actor => services.semanticViews().traceability(routeParam(event, 'slug'), actor, at, given(options)))
}

export async function getSemanticViewRelationsForHttp(event: H3Event, services: HttpSemanticViewServices = defaults) {
	const query = getQuery(event)
	const parsed = projectQuery(event, relationsSchema, { at: atOf(query), id: routeParam(event, 'nodeId'), depth: integer(query.depth), limit: integer(query.limit) })
	if (!parsed.ok) return parsed.response
	const { at, id: nodeId, ...options } = parsed.data
	return runProjectRoute(event, async actor => services.semanticViews().relations(routeParam(event, 'slug'), actor, at, nodeId, given(options)))
}

export async function getSemanticViewRuleExamplesForHttp(event: H3Event, services: HttpSemanticViewServices = defaults) {
	const query = getQuery(event)
	const parsed = projectQuery(event, ruleExamplesSchema, { at: atOf(query), id: routeParam(event, 'nodeId'), mutation: flag(query.mutation) })
	if (!parsed.ok) return parsed.response
	const { at, id: ruleId, ...options } = parsed.data
	return runProjectRoute(event, async actor => services.semanticViews().ruleExamples(routeParam(event, 'slug'), actor, at, ruleId, given(options)))
}
