import { getQuery, type H3Event } from 'h3'
import { z } from 'zod'

import { MAX_SEMANTIC_BATCH_OPERATIONS, SEMANTIC_ALIAS_PATTERN } from '../platform/semantic/batch'
import { MAX_OUTLINE_LIMIT, MAX_SEARCH_LIMIT } from '../platform/semantic/reads'
import { SEMANTIC_RESOURCE_KINDS } from '../platform/semantic/schema'
import { projectQuery, routeParam, runProjectRoute } from './projects-http'
import type { SemanticService } from './projects/semantic'
import { createSemanticService } from './projects/semantic'
import { getServerRuntime } from './runtime'

/**
 * 語意節點的 HTTP 讀取（P1-03，給 Workbench；D9：規格內容由 Agent 透過 MCP 撰寫，所以**沒有寫入的路由**，批次寫入只有 MCP 的
 * `write_semantic_nodes`）。MCP 的讀取工具呼叫同一個服務（`src/server/projects/semantic.ts`），輸入用這裡同一份 schema。
 *
 * 和其他 `/api/projects/:slug/*` 一樣接受 Workbench 的 session cookie 或那個專案的 Bearer token；所有成員都能讀（D122），
 * 不是成員的人得到 404。
 *
 * - `GET /api/projects/:slug/change-sets/:changeSetId/semantic[?kinds=story,feature&includeDeleted=true&cursor=…&limit=…]`：
 *   大綱，`{ entries, nextCursor? }`；每一筆帶 revision、標題、關係，Feature 和 Contract 帶 Rule、Clause 的 ID 和 statement。
 * - `GET /api/projects/:slug/change-sets/:changeSetId/semantic/nodes/:nodeId[?includeDeletedNodes=true]`：一個節點（資源或 Rule、
 *   Clause），`{ node, resource, diagnostics }`；`resource` 是所在的資源和它的 revision。
 * - `GET /api/projects/:slug/change-sets/:changeSetId/semantic/search?q=…[&kinds=rule,clause&limit=…]`：搜尋文字欄位，
 *   `{ matches, truncated }`。
 */

export type HttpSemanticServices = Readonly<{ semantic: () => SemanticService }>

const defaults: HttpSemanticServices = { semantic: () => createSemanticService({ changeSets: () => getServerRuntime().changeSets }) }

const SEMANTIC_NODE_KINDS = [...SEMANTIC_RESOURCE_KINDS, 'rule', 'clause'] as const

const nodeId = z.string().min(1).max(100)
const nodeRef = z.string().min(1).max(100).describe('An internal ID (lowercase UUIDv7) or a tmp: alias defined by a create in this batch.')
const nodeRefs = z.array(nodeRef).max(1000)
const alias = z.string().regex(SEMANTIC_ALIAS_PATTERN).describe('A temporary alias for the new node, such as tmp:feature1; other operations of this batch can use it wherever they write an internal ID.')
const content = (description: string) => z.object({}).passthrough().describe(description)

/** 讀一個節點（MCP `get_semantic_node`）。 */
export const nodeQuerySchema = z.object({
	id: nodeId.describe('The internal ID of a Story, Feature, Contract, Scenario, Rule or Clause.'),
	includeDeletedNodes: z.boolean().optional().describe('Also return the deleted Rules or Clauses of a Feature or Contract (D252).'),
}).strict()

/** 大綱（MCP `get_semantic_outline`）。 */
export const outlineQuerySchema = z.object({
	kinds: z.array(z.enum(SEMANTIC_RESOURCE_KINDS)).min(1).max(4).optional(),
	includeDeleted: z.boolean().optional().describe('Also list deleted resources and deleted Rules and Clauses (D58, D252).'),
	cursor: z.string().max(200).optional().describe('nextCursor of the previous page.'),
	limit: z.number().int().min(1).max(MAX_OUTLINE_LIMIT).optional(),
}).strict()

/** 搜尋（MCP `search_semantic_nodes`）。 */
export const searchQuerySchema = z.object({
	query: z.string().min(1).max(200).describe('Text to find, case-insensitive, in titles, summaries, statements, step texts and notes.'),
	kinds: z.array(z.enum(SEMANTIC_NODE_KINDS)).min(1).max(6).optional(),
	limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).optional(),
}).strict()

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
			owner: nodeRef.optional().describe('For a new rule or clause: the Feature or Contract it is appended to.'),
			data: content('The node\'s content without ids. Story { title, actor, goal, value, motivates[], notes? }; Feature { title, summary, rules[{ statement, uiNotNeeded?, notes?, alias? }], notes? }; Contract { title, summary, constrains[], clauses[{ statement, constrains?, notes?, alias? }], notes? }; Scenario { title, steps[{ keyword: given|when|then, text }], demonstrates[], notes? }; rule { statement, uiNotNeeded?, notes? }; clause { statement, constrains?, notes? }.'),
		}).strict(),
		z.object({
			op: z.literal('update'),
			id: nodeRef,
			data: content('A Story, Feature, Contract or Scenario: its whole content. Keep each existing Rule or Clause by writing its id; one without id is new; leaving out a live one is refused (delete it instead). A Rule or Clause: its whole content, without id.'),
		}).strict(),
		z.object({ op: z.literal('delete'), id: nodeRef }).strict(),
		z.object({ op: z.literal('restore'), id: nodeRef }).strict(),
		z.object({
			op: z.literal('move'),
			id: nodeRef.describe('The Rule or Clause to move; it keeps its ID.'),
			to: nodeRef.describe('A Feature (the node becomes a Rule) or a Contract (it becomes a Clause).'),
			constrains: nodeRefs.optional().describe('Rule becoming a Clause: its own constrains (Features or Rules); leave out to follow the Contract\'s scope.'),
			dropConstrains: z.literal(true).optional().describe('Clause becoming a Rule: confirms that its own constrains are removed.'),
		}).strict(),
		z.object({
			op: z.literal('relate'),
			id: nodeRef,
			relation: z.enum(['motivates', 'demonstrates', 'constrains']),
			add: nodeRefs.optional(),
			remove: nodeRefs.optional(),
		}).strict(),
	])).min(1).max(MAX_SEMANTIC_BATCH_OPERATIONS),
	expectedRevisions: z.record(z.string().max(100), z.string().max(200)).optional().describe('The revision you read of every existing resource this batch changes, keyed by resource ID (for a Rule or Clause, its Feature or Contract). Required; a conflicted resource needs the revision of the target version (D230).'),
}).strict()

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
	return runProjectRoute(event, async actor => services.semantic().outline(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor, parsed.data))
}

export async function getSemanticNodeForHttp(event: H3Event, services: HttpSemanticServices = defaults) {
	const query = getQuery(event)
	const parsed = projectQuery(event, nodeQuerySchema, { id: routeParam(event, 'nodeId'), includeDeletedNodes: flag(query.includeDeletedNodes) })
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, async actor => services.semantic().node(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), parsed.data.id, actor, parsed.data.includeDeletedNodes === true ? { includeDeletedNodes: true } : {}))
}

export async function searchSemanticNodesForHttp(event: H3Event, services: HttpSemanticServices = defaults) {
	const query = getQuery(event)
	const parsed = projectQuery(event, searchQuerySchema, { query: query.q, kinds: list(query.kinds), limit: integer(query.limit) })
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, async actor => services.semantic().search(routeParam(event, 'slug'), routeParam(event, 'changeSetId'), actor, parsed.data))
}
