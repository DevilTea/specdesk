import { getQuery, type H3Event } from 'h3'
import { z } from 'zod'

import { DEFAULT_HANDOFF_LIMIT, MAX_HANDOFF_LIMIT } from '../platform/handoff/context'
import { SPEC_MATERIALS } from '../platform/handoff/materials'
import { projectQuery, routeParam, runProjectRoute } from './projects-http'
import type { HandoffService } from './projects/handoff'
import { getServerRuntime } from './runtime'

/**
 * 交接的 HTTP 介面（W-03h1、P1-16；18 §2、D78、D84；規則見 `projects/handoff.ts`）。和其他 `/api/projects/:slug/*` 一樣接受 Workbench 的
 * session cookie 或那個專案的 Bearer token；所有成員都能讀（D122），不是成員的人得到 404。MCP 的 `get_spec_materials` 呼叫
 * 同一個服務、用這裡同一份 schema（MCP 另外分頁）。
 *
 * - `GET /api/projects/:slug/handoff?scope=…&branch=…|changeSetId=…[&materials=…&detail=full&contextId=…&gitCommit=…]`：一次輸出整份
 *   交接（取用規格材料，D78、D458）。`materials` 是材料種類，逗號分隔（例如 `materials=rules,scenarios`，和語意規格畫面的 `kinds`、
 *   `lifecycleViews` 和留言串清單的 `states` 同一種寫法）；驗證、拒絕、回應、`uri` 和 `contextId` 和 MCP 相同，不給時全給（D461、D478）。`branch` 是長期分支，`changeSetId` 是開啟中的變更集（預覽，「未核准」），兩個給一個，沒有預設值（D84）。`detail=full`
 *   時每個項目、每份帶進來的 Lifecycle 和每個展開的定義帶內容（W-03h3）。`contextId` 是之前讀到的那一份：和現在的不同時回應帶 `stale`；再給之前的 `gitCommit` 時 `stale.changes` 列出差別。
 * - `GET /api/projects/:slug/handoff/node?uri=…[&gitCommit=…]`：用交接裡的 `uri` 讀一個節點、一份 Lifecycle、一個名詞或
 *   一個展開的定義的內容（18 §2「內容透過 `uri` 按需讀取」）。
 */

const id = z.string().min(1).max(100)

/**
 * 來源 `at` 的形狀（D84：`{ branch }` 或 `{ changeSetId }`，二擇一、沒有預設值），交接、語意規格畫面和 MCP 讀內容的工具（Issue #265）共用；
 * 各自換說明文字；`missing` 是沒有給來源時的訊息。
 */
export function specAtSchema(describe: Readonly<{ branch: string; changeSetId: string }>, missing?: string) {
	return z.union([
		z.object({ branch: z.string().min(1).max(255).describe(describe.branch) }).strict(),
		z.object({ changeSetId: id.describe(describe.changeSetId) }).strict(),
	], { error: issue => issue.input === undefined ? missing : undefined })
}

export const handoffAtSchema = specAtSchema({
	branch: 'A long-lived branch (as of the service\'s last fetch): the handoff of merged content.',
	changeSetId: 'An open change set: a preview of the handoff, marked unapproved.',
}).describe('The source of the handoff (D84): exactly one of branch or changeSetId. There is no default.')

const scope = id.describe('The scope: the internal ID of a Feature, Rule, Scenario or Lifecycle.')
const detail = z.enum(['summary', 'full']).optional().describe('summary (default): each item has its title, summary and uri. full: each item also has its content, the same as get_semantic_node returns, and so does each Lifecycle and definition.')
const contextId = z.string().min(1).max(100).optional().describe('The contextId you read before. When the context differs now, the response has stale.')
const gitCommit = z.string().min(1).max(100).optional().describe('pinned.gitCommit of the context you read before (a full commit ID). With it, stale.changes lists which pinned digests and nodes differ.')
const uri = z.string().min(1).max(2048).describe('The uri of an item, reference, Story, example dataset, Lifecycle, noun or definition, copied from what get_spec_materials or the handoff returned.')

/**
 * 材料種類的白名單（18 §2「材料種類」，D461）：選填，至少一個；不認得的值和空陣列由 schema 拒絕（和 `detail` 不認得的值一樣是
 * `malformed_payload`）。重複的值當成一個。HTTP 和 MCP 共用。
 */
const materials = z.array(z.enum(SPEC_MATERIALS)).min(1).max(100).optional().describe(`The kinds of material to return (D461), at least one of: ${SPEC_MATERIALS.join(', ')}. definitions are the nouns and the formulas, Predicates and decision tables; readiness also brings unresolved and normalization. Leave it out for all of them. A field derived from a kind you did not pick (a Rule's coverage and evidence come from Scenarios, a Lifecycle's anchors from Rules) is returned, but a change in its source makes the result stale only when you picked the source kind. Review threads and Decisions never make it stale (D281).`)

export const handoffQuerySchema = z.object({ at: handoffAtSchema, scope, materials, detail, contextId, gitCommit }).strict()

export const handoffReadSchema = z.object({ uri, gitCommit }).strict()

/** MCP 的 `get_spec_materials`：給 `uri` 讀一個節點，不然給 `at` 和 `scope`（和選填的 `materials`）讀交接（分頁）。 */
export const handoffToolSchema = z.object({
	at: handoffAtSchema.optional(),
	scope: scope.optional(),
	materials,
	detail,
	cursor: z.string().min(1).max(200).optional().describe('nextCursor of the previous page (with the same at and scope).'),
	limit: z.number().int().min(1).max(MAX_HANDOFF_LIMIT).optional().describe(`Items per page (default ${DEFAULT_HANDOFF_LIMIT}).`),
	contextId,
	gitCommit,
	uri: uri.optional(),
}).strict()

export type HttpHandoffServices = Readonly<{ handoff: () => HandoffService }>

const defaults: HttpHandoffServices = { handoff: () => getServerRuntime().handoff }

export async function getHandoffForHttp(event: H3Event, services: HttpHandoffServices = defaults) {
	const query = getQuery(event)
	const at = Object.fromEntries(Object.entries({ branch: query.branch, changeSetId: query.changeSetId }).filter(([, value]) => value !== undefined))
	// 清單照其他 HTTP 路由的寫法逗號分隔（`semantic-views-http.ts` 的 `kinds`）；空字串不拆，由 schema 照「不是清單」拒絕。
	const materials = typeof query.materials === 'string' && query.materials !== '' ? query.materials.split(',') : query.materials
	const parsed = projectQuery(event, handoffQuerySchema, { at, scope: query.scope, materials, detail: query.detail, contextId: query.contextId, gitCommit: query.gitCommit })
	if (!parsed.ok) return parsed.response
	const { materials: picked, detail: wanted, contextId: known, gitCommit: commit, ...rest } = parsed.data
	return runProjectRoute(event, async actor => services.handoff().context(routeParam(event, 'slug'), actor, { ...rest, ...(picked === undefined ? {} : { materials: picked }), ...(wanted === undefined ? {} : { detail: wanted }), ...(known === undefined ? {} : { contextId: known }), ...(commit === undefined ? {} : { gitCommit: commit }) }))
}

export async function getHandoffNodeForHttp(event: H3Event, services: HttpHandoffServices = defaults) {
	const query = getQuery(event)
	const parsed = projectQuery(event, handoffReadSchema, { uri: query.uri, gitCommit: query.gitCommit })
	if (!parsed.ok) return parsed.response
	return runProjectRoute(event, async actor => services.handoff().read(routeParam(event, 'slug'), actor, { uri: parsed.data.uri, ...(parsed.data.gitCommit === undefined ? {} : { gitCommit: parsed.data.gitCommit }) }))
}
