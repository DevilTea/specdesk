import { z } from 'zod'

import { CHANGE_SET_STATES, type ChangeSetState } from '../platform/change-sets/store'
import type { ProjectActor, ProjectService } from '../platform/projects/service'
import { projectRefusal, type ProjectOperation, type ProjectStateFlags } from '../platform/projects/state'
import type { TokenIdentity, TokenService } from '../platform/projects/tokens'
import { DEFAULT_HANDOFF_LIMIT, MAX_HANDOFF_LIMIT } from '../platform/handoff/context'
import { DECISION_TABLE_REGION_BOX_LIMIT, DECISION_TABLE_REGION_GROUP_LIMIT } from '../platform/semantic/decision-table-check-view'
import { MAX_RECORD_DEPTH, MAX_RESOLVED_FIELDS } from '../platform/semantic/noun-type'
import { DEFAULT_TRACEABILITY_LIMIT, MAX_TRACEABILITY_LIMIT } from '../platform/semantic/traceability-view'
import { CORE_MODULE, isModuleEnabled, type OptionalModule, type WorkspaceModule, type WorkspaceSettingsChange } from '../platform/workspace/settings'
import { acceptTargetSchema, openSchema, renameSchema, retargetSchema, withLifecycleKeyViews } from '../server/change-sets-http'
import { assetIdSchema, listAssetsQuerySchema, renameAssetSchema, replaceAssetSchema, revisionOnlySchema, uploadAssetSchema } from '../server/assets-http'
import { fixtureIdSchema, listFixturesQuerySchema } from '../server/fixtures-http'
import { listTopicsQuerySchema, topicIdSchema, topicStatusSchema } from '../server/topics-http'
import type { AssetService } from '../server/projects/assets'
import type { ChangeSetService } from '../server/projects/change-sets'
import type { MergeWaits } from '../server/projects/merge-waits'
import type { FixtureService } from '../server/projects/fixtures'
import type { HandoffService } from '../server/projects/handoff'
import type { SpecAt } from '../server/projects/spec-source'
import { handoffToolSchema, specAtSchema } from '../server/handoff-http'
import type { TopicService } from '../server/projects/topics'
import type { InboxService } from '../server/projects/inbox'
import { inboxQuerySchema } from '../server/inbox-http'
import type { ReviewService } from '../server/projects/reviews'
import { listReviewThreadsSchema, openImpactThreadSchema, openReviewThreadSchema, replyReviewThreadSchema, reviewListQuery, reviewMessagePageSchema, reviewTransitionSchema } from '../server/reviews-http'
import type { SemanticService } from '../server/projects/semantic'
import type { SemanticViewService } from '../server/projects/semantic-views'
import { traceabilitySchema } from '../server/semantic-views-http'
import { changesQuerySchema, derivedScenariosQuerySchema, evaluateQuerySchema, recheckWaits, validateQueryShape, impactQuerySchema, mcpNodeQuerySchema, namesQuerySchema, nodeReadOptions, outlineQuerySchema, replayEventsQuerySchema, searchQuerySchema, semanticBatchSchema } from '../server/semantic-http'
import type { WorkspaceSettingsService } from '../server/projects/workspace-settings'
import type { RejectionCountStore } from '../platform/rejections/counts'
import { configureSchema } from '../server/workspace-settings-http'

/**
 * P0-17 的 MCP 工具目錄（24 §1；D46、D54、D117、D122、D165、D179、D223）。
 *
 * **每個工具只是服務的薄包裝**：輸入用 HTTP 介面同一份 schema（再加上 `changeSetId`，讀內容的工具是 `at`），呼叫同一個服務方法，回傳和 HTTP
 * 回應一樣的 body。權限、專案狀態、鎖和操作紀錄都在服務裡判斷（`src/server/projects/*`），所以同一個 token 透過 MCP 不會
 * 比透過 HTTP 多做任何事。工具清單的篩選只是給 Agent 的方便，不是權限的依據。
 *
 * **D223**：MCP 沒有 session，寫入和變更集操作的工具一律帶 `changeSetId`，沒有預設的變更集。
 *
 * **讀內容的工具收 `at`**（Issue #265，owner 2026-12-17 選定的 B3 a'；24 §1 把參數留給實作決定，D165）：`at` 是 `{ changeSetId }` 或
 * `{ branch }`（長期分支，`branch-reader.ts`），讀 main 不用先開變更集；沒有預設值（D84），頂層的
 * `changeSetId` 拒絕（{@link readInput}）。以變更集為對象的工具（validate、`get_changes`、`get_impact`、影響確認、寫入和變更集
 * 操作）照 D223 維持頂層的 `changeSetId`。
 *
 * **不提供的工具**：核准、merge、分支合併、建立長期分支（22 §2：MCP 不提供不能授予 Agent token 的動作）；token 的管理（22 §1.2：
 * 不能用 token 管理 token）；專案的 G0（24 §1）；用本機的內容覆蓋遠端備份和解除自稱的 merge（由人判斷，D209、D218）；Review 留言串的
 * resolve、dismiss、接受 `ready` 和改阻擋性（24 §1：定案權限不能給 Agent token，D122、D126）。
 *
 * **Review 留言串**（P1-10）的工具不帶 `changeSetId` 參數：留言串不綁分支和變更集（27 §1），看的版本寫在 `at`，錨定在變更集上時寫在
 * `anchor`。開留言串、回覆和標成 `ready` 可以帶 `mentions`（P1-12）；`list_inbox` 讀擁有者的收件匣，標成已讀只由人在 Workbench
 * 做（`projects/inbox.ts`）。
 *
 * **列出的條件**（每個請求重新判斷）：
 * - 專案狀態開放 `operation`（29 §8；封存和認證失效時只剩讀取工具）；
 * - `module` 已經啟用（D46、D82；看專案預設分支上的設定，23 §2〔推得：D166〕；讀不到時只算核心）；
 * - `listing`：`everyone` 所有成員；`any-permission` token 目前有效的權限不是空的（權限是空的 token 只能讀，22 §1.2〔推得：D198〕，例如
 *   留言）；`any-write` 有任何一個分類的撰寫權限（23 §3 第 1 點：開變更集要撰寫權限；標成可以審查
 *   透過 token 也要，22 §1.2〔推得：D198〕）；`any-write-or-merge` 撰寫權限或 `changeset.merge`（改標題、放棄、取消「算完後
 *   merge」，22 §1.2〔推得：D198〕、D547）；權限 key（例如 `config.write`）是那個分類的寫入工具（D122）。
 *
 * 呼叫沒有列出的工具時，模組沒有啟用和專案狀態不開放直接回傳有代碼的拒絕（`workspace.module_disabled`、`project.*`）；
 * 權限交給服務判斷（`auth.scope_denied`），和 HTTP 得到同一個代碼。
 */

export type McpCallContext = Readonly<{
	projectId: string
	slug: string
	/** 和 HTTP 的 `actorOf` 一樣的身分：擁有者透過這個 token，帶這次請求有效的權限。 */
	actor: Extract<ProjectActor, { kind: 'account' }>
	identity: TokenIdentity
	state: ProjectStateFlags
	/** 專案預設分支上啟用的選配模組（讀不到時是空的，只有核心）。 */
	modules: readonly OptionalModule[]
}>

export type McpServices = Readonly<{
	projects: () => Promise<ProjectService>
	tokens: () => Promise<TokenService>
	changeSets: () => ChangeSetService
	/** 「算完後 merge」（D506）：MCP 只能取消，不能開始（D547）。 */
	mergeWaits: () => Pick<MergeWaits, 'cancel'>
	workspaceSettings: () => WorkspaceSettingsService
	assets: () => AssetService
	semantic: () => SemanticService
	fixtures: () => FixtureService
	topics: () => TopicService
	reviews: () => ReviewService
	inbox: () => InboxService
	handoff: () => HandoffService
	/** Workbench 的語意規格畫面讀的資料；MCP 只用追溯矩陣的測試依據覆蓋（`get_coverage`，D425）。 */
	semanticViews: () => SemanticViewService
	/** 寫入被拒的計數表（D283、D462）；沒有給時用伺服器的平台資料庫（還沒有啟動時不記）。 */
	rejections?: () => Promise<RejectionCountStore>
}>

type Listing = 'everyone' | 'any-permission' | 'any-write' | 'any-write-or-merge' | `${string}.write`

export type McpTool = Readonly<{
	name: string
	title: string
	description: string
	module: WorkspaceModule
	operation: ProjectOperation
	listing: Listing
	readOnly: boolean
	destructive?: boolean
	idempotent?: boolean
	input: z.ZodObject
	run: (input: never, context: McpCallContext, services: McpServices) => Promise<unknown>
}>

const changeSetId = z.string().min(1).max(100).describe('The change set ID (D223: there is no default change set).')
/**
 * 讀內容的工具讀哪一份（Issue #265，B3 a'）：一律寫在 `at`，沒有預設值（D84）。舊的頂層 `changeSetId` 曾經是 `at: { changeSetId }` 的別名，
 * 2026-12-29 拿掉（D477 (4)，docs/plan/spec-migration-record.md §4.8）。
 */
const readAt = specAtSchema({
	branch: 'A long-lived branch such as main, as of the service\'s last fetch: reading it needs no change set.',
	changeSetId: 'A change set: its current content.',
}, 'Name what to read with at: { branch } or { changeSetId } (D84, no default).').describe('What to read (D84, no default): exactly one of branch or changeSetId.')
/**
 * 讀內容的工具的輸入：`at` 加上工具自己的參數，不認得的參數拒絕。頂層的 `changeSetId` 也是不認得的參數，訊息另外說明改寫成
 * `at: { changeSetId }`，不會被忽略、改讀別的來源。
 */
function readInput<Shape extends z.ZodRawShape>(shape: Shape) {
	return z.strictObject({ at: readAt, ...shape }, {
		error: issue => issue.code === 'unrecognized_keys' && issue.keys.includes('changeSetId')
			? `Unrecognized ${issue.keys.length === 1 ? 'key' : 'keys'}: ${issue.keys.map(key => JSON.stringify(key)).join(', ')}. This tool takes no top-level changeSetId; name the change set with at: { changeSetId }.`
			: undefined,
	})
}
/** 讀取的來源，和去掉 `at` 之後的其他參數。 */
function splitReadSource<T extends Readonly<{ at: SpecAt }>>(input: T): readonly [SpecAt, Omit<T, 'at'>] {
	const { at, ...rest } = input
	return [at, rest]
}
/** 讀內容的工具的說明最後都帶這一段：主要用途在前面，來源的細節在 `at` 參數的說明裡。 */
const READ_AT = ' Reads at: { branch } (a long-lived branch such as main; no change set needed) or { changeSetId }. A revision read on a branch equals the one in a change set synced to the same commit when the change set has not changed that resource.'
const fixtureId = fixtureIdSchema
const fixtureName = z.string().max(1000).describe('The display name: one line, 1–200 characters.')
const fixtureValue = z.unknown().describe('The dataset itself: any JSON value. The stored file (indented JSON) is at most 2 MiB, so deeply nested values hold less.')
const fixtureNoun = z.string().min(1).max(200).describe('The noun this example data is typed by: its key (case-insensitive, live nouns only) or internal ID. value then follows the JSON Schema made from the noun (numbers as decimal strings, durations and instants in ISO 8601, a set as a list of its values, list fields by key, enum values by value); a value that does not fit is a validate error that blocks the merge (19 §4, D333).')
// 和 Asset 一樣在 schema 裡是選填，由服務判斷：衝突中沒帶時回 D230 的說明（`src/server/projects/fixtures.ts`）。
const expectedRevision = z.string().max(200).optional().describe('The revision read before the change (list_fixtures or get_fixture); always required, and while the example dataset is conflicted it must be the revision of the target version (D230).')
// 主題（P1-09）：內容的規則由服務檢查（`src/platform/topics/topic.ts`），這裡只限型別和列表的長度。
const topicId = topicIdSchema
const topicTitle = z.string().describe('A short name: one line, not empty.')
const topicSummary = z.string().describe('The idea in natural language: what problem it solves, for whom, roughly how. Not empty.')
const topicUserStories = z.array(z.string()).max(1000).describe('Draft user stories as free text ("As a … I want … so that …"), at least one when given; not Story nodes yet (10 §4).')
const topicLinks = z.array(z.string().max(2048)).max(1000).describe('Reference material: https links (pages, documents, designs elsewhere), no repeats, at least one when given.')
const topicReferences = z.array(z.string().max(100)).max(1000).describe('Reference material: IDs of Assets (screenshots, hand drawings; upload_asset), no repeats, at least one when given.')
const topicStatus = topicStatusSchema
const threadId = z.string().min(1).max(100).describe('The ID of a review thread.')
const topicRevision = z.string().max(200).optional().describe('The revision read before the change (list_topics or get_topic); always required, and while the topic is conflicted it must be the revision of the target version (D230).')

function tool<S extends z.ZodObject>(definition: Omit<McpTool, 'input' | 'run'> & Readonly<{ input: S; run: (input: z.infer<S>, context: McpCallContext, services: McpServices) => Promise<unknown> }>): McpTool {
	return Object.freeze(definition as unknown as McpTool)
}

const CHANGE_SET_LIST_STATES = [...CHANGE_SET_STATES, 'all'] as const

export const MCP_TOOLS: readonly McpTool[] = Object.freeze([
	tool({
		name: 'get_identity',
		title: 'Who am I in this project',
		description: 'Returns this token\'s owner, the token (type, name, expiry, the roles it is limited to), the permission keys in effect for this request, the authoring guidance of its roles, and the project (slug, state, enabled modules). Read it before writing: the guidance is a soft limit, the permissions are the hard one.',
		module: CORE_MODULE,
		operation: 'mcp.connect',
		listing: 'everyone',
		readOnly: true,
		input: z.object({}).strict(),
		run: async (_input, context, services) => {
			const project = await (await services.projects()).findProject(context.projectId)
			const tokens = await services.tokens()
			const { identity } = context
			return {
				project: {
					id: context.projectId,
					slug: context.slug,
					name: project?.name ?? context.slug,
					phase: context.state.phase,
					states: project?.states ?? [],
					modules: [CORE_MODULE, ...context.modules],
				},
				owner: identity.account,
				token: { id: identity.tokenId, type: identity.type, name: identity.name, roleIds: identity.roleIds, expiresAt: new Date(identity.expiresAt).toISOString() },
				permissions: identity.permissions,
				roles: await tokens.authoringGuidance(identity),
			}
		},
	}),
	tool({
		name: 'list_change_sets',
		title: 'List change sets',
		description: 'Lists the project\'s change sets: open ones by default, or state "merged", "abandoned" or "all".',
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: z.object({ state: z.enum(CHANGE_SET_LIST_STATES).optional() }).strict(),
		run: async (input, context, services) => ({
			changeSets: await services.changeSets().list(context.projectId, context.actor, input.state === 'all' ? {} : { states: [(input.state ?? 'open') as ChangeSetState] }),
		}),
	}),
	tool({
		name: 'get_change_set',
		title: 'Read a change set',
		description: 'Returns a change set: title, target branch, draft flag, write sequence, base and head, sync state, conflicted resources, authors, changed Workspace files (changedPaths: base to head; for a merged change set base to its merge commit, for an abandoned one base to its last head; changedPathsAvailable is false when the list cannot be read, e.g. the head of an abandoned change set was cleaned up, and then changedPaths is empty without meaning nothing changed), backup state, `overlaps` (other open change sets on the same target branch that change the same files; a hint only, 23 §4), and for an open change set targetCommit (the target branch\'s commit, as of the last fetch or merge; null when the branch is missing or cannot be read) and targetMoved, and mergeWait: null, or the merge someone asked the server to do once the checks are done (state waiting; changed: the content or target changed since, so it will not merge; stopped: it did not merge, stopped says why). targetMoved is true when the target branch is no longer at the base, for example just after another change set was merged: the content, changedPaths and checks do not include those later changes yet. The change set is synced after the next fetch and before its own merge; sync_change_set does it now.',
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: z.object({ changeSetId }).strict(),
		run: async (input, context, services) => ({ changeSet: await services.changeSets().get(context.projectId, input.changeSetId, context.actor) }),
	}),
	tool({
		name: 'get_change_set_conflicts',
		title: 'Read the conflicts of a change set',
		description: 'Returns each conflicted resource with both versions: ours (the change set before the sync) and theirs (the target branch). Rewrite it on top of the target version: read it in the change set and pass its revision as expectedRevision, which every write to a conflicted resource requires (D230). Or take the target version with accept_target_version (23 §4). For a Lifecycle, ours and theirs also carry keyView, the key view write_semantic_nodes takes: to keep your version, write ours.keyView back whole; its element ids are kept, so anchors and other references stay intact (D352).',
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: z.object({ changeSetId }).strict(),
		run: async (input, context, services) => ({ conflicts: withLifecycleKeyViews(await services.changeSets().conflicts(context.projectId, input.changeSetId, context.actor)) }),
	}),
	tool({
		name: 'open_change_set',
		title: 'Open a change set',
		description: 'Opens a draft change set with a one-line title, targeting targetBranch or the default target branch. Every write lands in a change set; pass its id to the other tools.',
		module: CORE_MODULE,
		operation: 'changeset.manage',
		listing: 'any-write',
		readOnly: false,
		input: openSchema,
		run: async (input, context, services) => ({ changeSet: await services.changeSets().open(context.projectId, input, context.actor) }),
	}),
	tool({
		name: 'rename_change_set',
		title: 'Rename a change set',
		description: 'Changes the title of a change set (its creator, someone who wrote to it, or a holder of changeset.merge).',
		module: CORE_MODULE,
		operation: 'changeset.manage',
		listing: 'any-write-or-merge',
		readOnly: false,
		idempotent: true,
		input: z.object({ changeSetId, ...renameSchema.shape }).strict(),
		run: async (input, context, services) => ({ changeSet: await services.changeSets().rename(context.projectId, input.changeSetId, input.title, context.actor) }),
	}),
	tool({
		name: 'mark_change_set_ready',
		title: 'Mark a change set ready for review',
		description: 'Clears the draft flag so people can approve and merge it. Later writes do not make it a draft again, but they void the approvals given so far. Approval and merge are done by people, not through MCP.',
		module: CORE_MODULE,
		operation: 'changeset.manage',
		listing: 'any-write',
		readOnly: false,
		idempotent: true,
		input: z.object({ changeSetId }).strict(),
		run: async (input, context, services) => ({ changeSet: await services.changeSets().markReady(context.projectId, input.changeSetId, context.actor) }),
	}),
	tool({
		name: 'abandon_change_set',
		title: 'Abandon a change set',
		description: 'Abandons a change set (its creator or a holder of changeset.merge) and deletes its remote backup. This cannot be undone.',
		module: CORE_MODULE,
		operation: 'changeset.manage',
		listing: 'any-write-or-merge',
		readOnly: false,
		destructive: true,
		input: z.object({ changeSetId }).strict(),
		run: async (input, context, services) => ({ changeSet: await services.changeSets().abandon(context.projectId, input.changeSetId, context.actor) }),
	}),
	tool({
		name: 'cancel_merge_wait',
		title: 'Cancel a merge that waits for the checks',
		description: 'Cancels the merge someone asked the server to do once the checks are done (mergeWait in get_change_set), or clears the reason it stopped. Allowed when the owner of this token asked for that merge or created the change set, or when the token itself holds changeset.merge. After it returns, the server starts no merge for that request; when the merge had already gone through, it answers change_set.closed. One exception: while mergePending is set, an earlier push has no known result, and the server may still find that it merged. Works while the Git credentials of the project fail, but not when the project is archived. Does nothing when no merge waits. Starting such a merge is done by people in the Workbench, not through MCP.',
		module: CORE_MODULE,
		operation: 'changeset.cancel_merge',
		listing: 'any-write-or-merge',
		readOnly: false,
		idempotent: true,
		input: z.object({ changeSetId }).strict(),
		run: async (input, context, services) => ({ changeSet: await services.mergeWaits().cancel(context.projectId, input.changeSetId, context.actor) }),
	}),
	tool({
		name: 'retarget_change_set',
		title: 'Change the target branch of a change set',
		description: 'Moves a change set to another target branch and syncs it there; conflicts are reported per resource. Retargeting voids every approval.',
		module: CORE_MODULE,
		operation: 'changeset.manage',
		listing: 'any-write',
		readOnly: false,
		input: z.object({ changeSetId, ...retargetSchema.shape }).strict(),
		run: async (input, context, services) => ({ changeSet: await services.changeSets().retarget(context.projectId, input.changeSetId, { targetBranch: input.targetBranch }, context.actor) }),
	}),
	tool({
		name: 'sync_change_set',
		title: 'Sync a change set with its target branch',
		description: 'Fetches and replays the change set onto the latest target branch. A resource both sides changed differently becomes a conflict; the rest carries over and keeps its approvals. A conflict whose resource is by now the same on the target branch as in ours is cleared without counting as a write (D547).',
		module: CORE_MODULE,
		operation: 'changeset.manage',
		listing: 'any-write',
		readOnly: false,
		input: z.object({ changeSetId }).strict(),
		run: async (input, context, services) => ({ changeSet: await services.changeSets().sync(context.projectId, input.changeSetId, context.actor) }),
	}),
	tool({
		name: 'accept_target_version',
		title: 'Resolve a conflict with the target version',
		description: 'Resolves one conflicted resource (its Workspace path, from get_change_set_conflicts) by taking the target branch\'s version, including a deletion. It counts as a write.',
		module: CORE_MODULE,
		operation: 'changeset.manage',
		listing: 'any-write',
		readOnly: false,
		input: z.object({ changeSetId, ...acceptTargetSchema.shape }).strict(),
		run: async (input, context, services) => ({ changeSet: await services.changeSets().acceptTarget(context.projectId, input.changeSetId, { path: input.path }, context.actor) }),
	}),
	tool({
		name: 'list_change_set_backups',
		title: 'List remote change set backups',
		description: 'Lists the change set backups on the remote (for example after the server lost its data directory) and whether each can be restored.',
		module: CORE_MODULE,
		operation: 'changeset.manage',
		listing: 'any-write',
		readOnly: true,
		input: z.object({}).strict(),
		run: async (_input, context, services) => ({ backups: await services.changeSets().listBackups(context.projectId, context.actor) }),
	}),
	tool({
		name: 'restore_change_set_backup',
		title: 'Restore a remote change set backup',
		description: 'Restores a remote backup (by its change set ID) as a change set here. It comes back as a draft without approvals. Merge change set backups are not restored here (they need branch.merge, which MCP does not offer).',
		module: CORE_MODULE,
		operation: 'changeset.manage',
		listing: 'any-write',
		readOnly: false,
		input: z.object({ changeSetId }).strict(),
		// 合併變更集的備份要 `branch.merge`，MCP 不提供（22 §2〔推得〕），服務照 `via: 'mcp'` 拒絕。
		run: async (input, context, services) => ({ changeSet: await services.changeSets().restoreBackup(context.projectId, input.changeSetId, context.actor, { via: 'mcp' }) }),
	}),
	tool({
		name: 'get_workspace_settings',
		title: 'Read the merged Workspace settings',
		description: 'Returns the Workspace settings merged on the project\'s default branch, or on another branch. read.state is absent before the Workspace is initialized.',
		module: CORE_MODULE,
		operation: 'config.read',
		listing: 'everyone',
		readOnly: true,
		input: z.object({ branch: z.string().max(1000).optional() }).strict(),
		run: async (input, context, services) => services.workspaceSettings().view(context.projectId, context.actor, input.branch === undefined ? {} : { branch: input.branch }),
	}),
	tool({
		name: 'get_change_set_workspace_settings',
		title: 'Read the Workspace settings in a change set',
		description: 'Returns the Workspace settings as they are in a change set, with the revision to pass as expectedRevision to update_workspace_settings.',
		module: CORE_MODULE,
		operation: 'config.read',
		listing: 'everyone',
		readOnly: true,
		input: z.object({ changeSetId }).strict(),
		run: async (input, context, services) => ({ workspace: await services.workspaceSettings().readInChangeSet(context.projectId, input.changeSetId, context.actor) }),
	}),
	tool({
		name: 'update_workspace_settings',
		title: 'Change the Workspace configuration in a change set',
		description: 'Changes the Workspace configuration inside a change set (config.write). change.op is one of: initialize (create the Workspace in an uninitialized project); replace { settings }; update { branches?, approvals?, personalTokenElevatedPermissions?, modules?, review?, handoff? } (review.archive: waitHours 1–168, offPeakHour 0–23 in UTC, maxCommitBytes 262144–8388608; handoff.blockingCoverageGaps: the coverage gap kinds that block the handoff gate G2, any of testBasis, uiRequirements, uiOutcomes, exampleTargets, otherLocales, staleEvidence, default none); enable_module / disable_module { module: ui | i18n | api | test }. Pass expectedRevision from get_change_set_workspace_settings to refuse a stale write; while the settings are conflicted in the change set it is required and must be that revision of the target version (D230). Like every change, it takes effect only after people approve and merge the change set.',
		module: CORE_MODULE,
		operation: 'config.write',
		listing: 'config.write',
		readOnly: false,
		input: z.object({ changeSetId, ...configureSchema.shape }).strict(),
		run: async (input, context, services) => services.workspaceSettings().configure(context.projectId, input.changeSetId, input.change as WorkspaceSettingsChange, context.actor, input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision }),
	}),
	// Asset（P1-07；20 §8、24 §1「Asset 的寫入工具」；D154：有任何一個內容分類的撰寫權限就能寫，所以列出條件是 `any-write`）。
	tool({
		name: 'list_assets',
		title: 'List the Assets',
		description: 'Lists the Assets (shared binary files such as screenshots, sketches and logos) in at, without their content: id, name, mediaType, size, digest and the revision to pass as expectedRevision. Deleted Assets are left out unless includeDeleted is true. unreferenced: true lists only the Assets no resource refers to (candidates for soft deletion; nothing is cleaned up automatically). References from topics (their references) count; topic files that cannot be read count as referring to nothing, and validate_change_set reports them.' + READ_AT,
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: readInput(listAssetsQuerySchema.shape),
		run: async (input, context, services) => ({ assets: await services.assets().list(context.projectId, input.at, context.actor, { includeDeleted: input.includeDeleted === true, unreferenced: input.unreferenced === true }) }),
	}),
	tool({
		name: 'get_asset',
		title: 'Read an Asset',
		description: 'Returns one Asset in at: its metadata and revision, and with includeContent: true its content as base64 (contentBase64).' + READ_AT,
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: readInput({ assetId: assetIdSchema, includeContent: z.boolean().optional() }),
		run: async (input, context, services) => {
			if (input.includeContent !== true) return { asset: await services.assets().get(context.projectId, input.at, input.assetId, context.actor) }
			const read = await services.assets().content(context.projectId, input.at, input.assetId, context.actor)
			return { asset: read.asset, contentBase64: read.content.toString('base64') }
		},
	}),
	tool({
		name: 'upload_asset',
		title: 'Upload an Asset into a change set',
		description: 'Uploads a new Asset into a change set: a display name, its media type (type/subtype, such as image/png) and the content as standard base64. Any write permission in the project is enough (Assets have no category of their own). The platform limits the size of one file; larger content is refused. The returned id is how other resources refer to it. An Asset needs no approval of its own, but the change set still needs people to merge it.',
		module: CORE_MODULE,
		operation: 'content.write',
		listing: 'any-write',
		readOnly: false,
		input: z.object({ changeSetId, ...uploadAssetSchema.shape }).strict(),
		run: async (input, context, services) => services.assets().upload(context.projectId, input.changeSetId, input, context.actor),
	}),
	tool({
		name: 'replace_asset',
		title: 'Replace the content of an Asset',
		description: 'Replaces the content (and optionally the name) of an existing Asset, keeping its id, so everything that refers to it shows the new content; the resources referring to it count as affected. Pass expectedRevision from list_assets or get_asset; while the Asset is conflicted in the change set it must be the revision of the target version (D230).',
		module: CORE_MODULE,
		operation: 'content.write',
		listing: 'any-write',
		readOnly: false,
		input: z.object({ changeSetId, assetId: assetIdSchema, ...replaceAssetSchema.shape }).strict(),
		run: async (input, context, services) => services.assets().replace(context.projectId, input.changeSetId, input.assetId, input, context.actor),
	}),
	tool({
		name: 'rename_asset',
		title: 'Rename an Asset',
		description: 'Changes only the display name of an Asset; its id, content and digest stay the same. Pass expectedRevision from list_assets or get_asset.',
		module: CORE_MODULE,
		operation: 'content.write',
		listing: 'any-write',
		readOnly: false,
		idempotent: true,
		input: z.object({ changeSetId, assetId: assetIdSchema, ...renameAssetSchema.shape }).strict(),
		run: async (input, context, services) => services.assets().rename(context.projectId, input.changeSetId, input.assetId, input, context.actor),
	}),
	tool({
		name: 'delete_asset',
		title: 'Delete an Asset (soft)',
		description: 'Marks an Asset as deleted in a change set. It keeps its id and content and can be restored with restore_asset; references to it become warnings. Pass expectedRevision from list_assets or get_asset.',
		module: CORE_MODULE,
		operation: 'content.write',
		listing: 'any-write',
		readOnly: false,
		destructive: true,
		input: z.object({ changeSetId, assetId: assetIdSchema, ...revisionOnlySchema.shape }).strict(),
		run: async (input, context, services) => services.assets().remove(context.projectId, input.changeSetId, input.assetId, input, context.actor),
	}),
	tool({
		name: 'restore_asset',
		title: 'Restore a deleted Asset',
		description: 'Restores an Asset deleted with delete_asset. Pass expectedRevision from list_assets (includeDeleted: true) or get_asset.',
		module: CORE_MODULE,
		operation: 'content.write',
		listing: 'any-write',
		readOnly: false,
		input: z.object({ changeSetId, assetId: assetIdSchema, ...revisionOnlySchema.shape }).strict(),
		run: async (input, context, services) => services.assets().restore(context.projectId, input.changeSetId, input.assetId, input, context.actor),
	}),
	// 語意節點（P1-03；24 §1「語意節點的批次寫入工具」：一個批次寫入工具加上幾個聚焦的讀取工具，D67、D250）。
	tool({
		name: 'get_semantic_outline',
		title: 'Outline the semantic spec',
		description: 'Lists the Stories, Features, Scenarios, nouns, operations and Lifecycles in at by kind and ID, except Features, which come in chapter order (each chapter\'s Features by rank, then ID; Ungrouped last, D460): each with its revision (for expectedRevisions), title and relations (motivates, demonstrates), a noun or operation with its key; chapters is the ordered chapter list with its revision (the chapters operation of write_semantic_nodes takes it as expectedRevision); each Feature with its chapter (when it is in the list), rank and Rules in order (rank, then ID): their IDs, revisions, statements (display text: each reference shown as the display text of its target) and constrains. Deleted resources and Rules (a Rule of a deleted Feature counts as deleted) are left out unless includeDeleted is true. Pages with cursor and limit; read full content with get_semantic_node.' + READ_AT,
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: readInput(outlineQuerySchema.shape),
		run: async (input, context, services) => {
			const [source, options] = splitReadSource(input)
			return services.semantic().outline(context.projectId, source, context.actor, options)
		},
	}),
	tool({
		name: 'get_semantic_node',
		title: 'Read one semantic node',
		description: 'Returns one node by internal ID: a Story, Feature, Rule, Scenario, noun, operation or Lifecycle with its whole content (an operation\'s nouns as { id, key }, its events\' event as { id, key } and whenUnavailable and whenExists as outcome keys); or a noun or operation by its key instead of id (case-insensitive; only nouns that are not deleted have a name, D341; when two live nouns share the name, which validate reports as an error, it refuses with semantic.name_ambiguous and lists their IDs). A Feature also carries rules, its Rules in order (rank, then ID). A Lifecycle\'s data is the key view (11 §7.2): elements keyed by key with their id inside, references written as keys; write it back as read to replace it. A Lifecycle also carries lifecycle: the behavior digest (keys and wording are left out, D323, D339), the Lifecycle model checks (model warnings, assertion results, check incomplete) and the integration checks (missing event titles, initiators or state narratives, a transient step with one outcome, an empty state machine, states a user alone cannot finish from, nondeterminism in the folded view), none of which block writing (D241); each finding has a kind (unfinished, checkIncomplete, knownContradiction, coverageGap or information; 11 §7.4, D265, D276), left out where the RFC has not classified it yet; their paths point into the stored element format (/machines/<machine id>/…) and their messages name elements by key. lifecycleViews [diagrams, folded, enabled, config] adds lifecycleViews: one state diagram per FSM member, the folded abstract view, the available events table (11 §7.5) and the Config with keys as names. References into a Lifecycle (Rule anchors, decision table Lifecycle conditions and guards, Scenario eventPath events) are read as { id, key }; an anchor also carries display, its path as text such as merge=unknown, and the predicate of an invariant anchor is read by name when the name resolves back to it (11 §7.3). A Scenario with an eventPath also carries replay: the events replayed on the Lifecycle from its initial state (walked with the reached states, blocked at a step with the events that could happen there, unknown when the Lifecycle check did not finish, or unresolved when an event is missing), its diagnostics and whether it marks the demonstrated Rules as checked (11 §6, §7.5). A Scenario\'s examples is the key view write_semantic_nodes takes (columns and row cells by name, enum values by value, states by key; IDs where a name would not resolve back), and a value placeholder reads {{value:<column>}} in stepsText; the node also carries examples.rows, each row computed the way validate checks it (expected columns, guarded events on the eventPath, the decision tables the row gives every input of, and its position; the same as evaluate_expressions with scenario), left out when the Scenario is deleted or its examples table has validate errors. A Scenario with an examples table that is not deleted also carries boundaries (D425): one entry per Rule it demonstrates or its rows reach (via demonstrates, examples), only for Rules with a threshold or a declared range end: rule { id, statement }, boundaries (that Rule\'s boundary coverage over every example row in the Workspace that reaches it: rows, thresholds and domainEnds { covered, total }, uncovered, leftOut when some are proved impossible to cover and so are not counted (D538), claim) and findings, only that Rule\'s uncovered boundaries (example.boundary_uncovered, information only, D328) with suggestions: suggested example rows with inputs filled (noun, key, title, value) and the expectation left for you to fill from the requirement (D347); unreachable lists boundaries no input can reach (its text says so when a row where something has no value may still be on one), suggestionsSkipped those left without suggestions when the shared sampling budget ran out, and suggestionsPending or suggestionsUnavailable those whose suggestions have no result yet. The read never waits for proofs and samples (D499): checksPending: true on an entry of definitions or properties (instead of checks) means its check is still running in the background, and checksUnavailable: true that the check worker stopped before giving a result (this read started it again). Neither is a pass, and neither is checksSkipped, a claim beyond the limit on claims; read the node again in a moment, or call validate_change_set with wait: true. The same computation as the Workbench Rule view and the boundaries and findings of get_coverage, which lists the Rule\'s other coverage findings too and writes the suggested rows by noun ID only. A Rule that holds claims also carries claims (17 §9.4): what each one says (kind, for, conditions as text) and how far it is checked. checked: true comes with result: conclusion (holds, fails or undecided), level when it holds (proved, or bounded: only within its limits), about and owned (which subjects it is about, and whose each piece of data is: check them first, a wrong per gives a wrong answer), limits (every limit of the conclusion), excluded (subjects left out because they never exist), vacuous (subject or premise: it checked nothing; unsure: it may have checked nothing; when vacuous is there, level proved is not a proof of anything), outOfRange (calls the check certainly reaches that give a noun a value its type does not allow, each with its path; any conclusion can carry it, fix those first), reasons (why it is undecided, as codes with their place, 17 §5.6) and path (step by step, the counterexample of fails or the way a reachability claim is met; a reachability claim with for that fails has given instead, one set of values that no sequence reaches; possiblePath when undecided; an unknown value is null and listed in unknown, null alone is no value). checked: false is not a pass and not a failure: state says queued, running or unavailable, a result with over_claim_limit means it is beyond the limit, and neither means this version does not check claims. A Rule with a decision table also carries decisionTableCheck (D425): the findings of the decision table check (the same as validate_change_set reports for it, paths under /decisionTable) and analysis (status; whether a gap or a contradiction exists, with a witness; the regions of gaps, overlaps and contradictions (gaps leave out the state combinations a Lifecycle never reaches, unless that Lifecycle is deleted, D263, D579); unreachable and ineffective rows; the region each row matches and decides; each output value\'s region; each guard\'s occurs and absent regions). Each region is { boxes, total }: boxes are when entries in the key view, at most ' + `${DECISION_TABLE_REGION_BOX_LIMIT} per region, and overlaps, contradictions and each output's value groups list at most ${DECISION_TABLE_REGION_GROUP_LIMIT} groups; total` + ' is the real count. In a change set these three are read from its latest write (its head commit), so a write that lands between the two reads can make them newer than the node itself; on a branch both come from the same commit. A noun also carries referencedBy (D425): the nodes that reference it or its fields and enum values (id, kind, deleted, title, relations, elements); truncated means its local relation graph hit the limit, so the list may be incomplete. resource is the node\'s own resource with the revision to pass in expectedRevisions (a Rule has its own revision). A deleted node is returned with deleted: true (a Rule of a deleted Feature also with parentDeleted: true: restore the Feature); a Feature\'s deleted Rules are listed only with includeDeletedRules. A Rule statement and a noun definition are fragments, [{ text } | { ref: <id> }] (D324); a Rule statement may also hold { number: "<text>" } and { plain: "<text>" } fragments, read as stored (D413), and a Rule whose statement text has digits not marked as either also carries unmarkedNumbers: [{ fragment: <index of the text fragment>, numbers: [{ start, text }] }], the same items validate reports as semantic.text_number_unmarked. On read each reference fragment also carries kind (rule, noun, or the wrong kind it names), key (a noun), display (a Rule: the first line of its statement, cut short, with Rules inside shown as … and nouns by title; a noun: its title; D258) and status (deleted, or missing with the ID as display); the node also carries statementText or definitionText, the whole display text. The text of each Scenario step (given, when, then) is fragments the same way, and a Scenario also carries stepsText: { given, when, then }, the display text of each step. Write data back as read: those fields are ignored on write.' + READ_AT,
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: readInput(mcpNodeQuerySchema.shape).refine(value => (value.id === undefined) !== (value.key === undefined), { message: 'Give id or key, not both.' }),
		run: async (input, context, services) => {
			const [source, query] = splitReadSource(input)
			return query.key !== undefined
				? services.semantic().nodeByKey(context.projectId, source, query.key, context.actor, nodeReadOptions(query))
				: services.semantic().node(context.projectId, source, query.id!, context.actor, nodeReadOptions(query))
		},
	}),
	tool({
		name: 'search_semantic_nodes',
		title: 'Search the semantic spec',
		description: 'Finds nodes whose text contains query (case-insensitive): titles, summaries, Story fields, Rule statements, Scenario step texts, noun keys and definitions, operation keys and outcome keys, codes and titles, Lifecycle subjects, event titles and state narratives, and notes. Rule statements and noun definitions are matched by their display text, so a Rule is found by the title of a noun it refers to (D324). Returns each match with its kind, ID, the matching fields, its resource and a label (a Rule: its statement display text); deleted nodes (and the Rules of a deleted Feature) are left out.' + READ_AT,
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: readInput(searchQuerySchema.shape),
		run: async (input, context, services) => {
			const [source, options] = splitReadSource(input)
			return services.semantic().search(context.projectId, source, context.actor, options)
		},
	}),
	// 公式、Predicate 和名詞的型別（W-03d；設計第三版 §5：查名稱、試算，D328 第 3 點、D341）。
	tool({
		name: 'find_semantic_names',
		title: 'List names in the Workspace namespace',
		description: 'Lists the names in the Workspace namespace in at (11 §2, D324): nouns, formulas, predicates, decision tables and operations that are not deleted (a deleted definition holds no name, D341), filtered by prefix (case-insensitive) and kinds. Each name has its kind, id, holder (the noun itself, or the Rule that holds the formula, predicate or decision table), title, type (a summary such as integer, decimal(2), money TWD(0), enum(3), duration(0), instant, text(40), set, list(2 fields)), currency and unit (the normal unit text such as 1/kg, never the currency) when it has them, and referencedBy (how many other resources refer to it, a noun counting references to its fields and enum values). Sorted by name; total counts all matches.' + READ_AT,
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: readInput(namesQuerySchema.shape),
		run: async (input, context, services) => {
			const [source, options] = splitReadSource(input)
			return services.semantic().names(context.projectId, source, context.actor, options)
		},
	}),
	tool({
		name: 'evaluate_expressions',
		title: 'Compute formulas, predicates and decision tables on given values',
		description: 'Computes formulas, predicates and decision tables in at (by name or ID) on values you give for the nouns they read; nothing is written (D328). A formula or predicate that reads a decision table output ({ output }, D468) takes the output\'s value in inputs too, keyed "<table key>.<output key>". A formula or predicate that reads a Lifecycle state ({ state, in }, D463) takes it in states, keyed like a decision table\'s Lifecycle column (the root machine key, or the member key path), as a state key; when two Lifecycles share that name, key it by the Lifecycle ID (followed by /<member ID path> for a member) instead, since a key naming more than one is refused (expression.input_ambiguous). A decision table\'s formula and predicate columns are computed from the same noun values, its Lifecycle columns take states, and its operation column ({ operation: true }, D489) takes operation (the operation key or ID); an output of operation outcomes shows the outcome key; its result has status decided, gap or contradiction, the rules (keys) that matched and that decided, and the outputs by output key (enum values by value), or failed with a code (INPUT_DOMAIN for a value outside a column\'s domain or an infeasible combination). Values are written like the JSON Schema made from the noun: numbers as decimal strings without units or currency (they come from the noun type), enum values by value, durations and instants in ISO 8601, a set as a list of enum values, a record as an object and a list as objects keyed by field key (a field without a value left out). An optional noun without a value is null (D498); an optional formula without one answers type absent, value null. Each result has the value (decimal string, boolean, enum value, ISO 8601 duration or instant, text, a set as a list of enum values, or a record as an object keyed by field key), its type, currency and unit (normal unit text, never the currency), or failed with a code (for example DIVISION_BY_ZERO, RESULT_OUT_OF_RANGE or VALUE_ABSENT). dataVersions.unicode is the version of the Unicode data the results depend on, given when a definition uses foldCase with letters unicode (D500); scenario.dataVersions is the same for the rows of the scenario. comparisons: true also lists each comparison computed and its two sides. When a formula or predicate does not compile or a value does not fit, results is empty and diagnostics says why. Expected values in examples come from the requirements: use this to check a formula, never to fill in an expected value (claim repeats this). scenario (a Scenario ID) also computes every row of its examples table the way validate does (W-03f): each expected column with the expected and computed value and a status (consistent, mismatch, infeasible, outOfRange, conflict: two effects of the outcome disagree, notEvaluable, gap, incomplete, unverifiable: expressed, not verified by the model, D464, or notCompared: the row gives an outcome the environment decides, so only its after columns are compared, D578), each guarded conditional event on its eventPath and whether the decision produces it, each decision table the row gives every input of with whether it falls in a declared infeasible combination (tables: consistent, infeasible, notEvaluable or incomplete; D380), and the row\'s position; definitions and inputs may then be left out. When the Scenario has no examples table, is deleted or its examples table has validate errors, rows is left out and unavailable (noExamples, deleted or invalid) with reason says why.' + READ_AT,
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: readInput(evaluateQuerySchema.shape),
		run: async (input, context, services) => {
			const [source, query] = splitReadSource(input)
			return services.semantic().evaluate(context.projectId, source, context.actor, query)
		},
	}),
	tool({
		name: 'validate_change_set',
		title: 'Validate the content of a change set',
		description: 'Runs the structural checks on the Workspace in a change set (24 §1 validate): relation and reference targets exist, have an allowed kind and are not deleted; internal IDs are unique; files changed outside specdesk are well-formed and fit the layout; Asset metadata matches its content; decision tables, including the Lifecycles they name. Each diagnostic has a level: error blocks the merge (D110), warning only warns (a deleted target, D58, or a missing target held by a deleted source, D257), advisory blocks only when it is a known contradiction (kind knownContradiction, for example example.mismatch) that this change set brings and nobody has waived (D472). A diagnostic with reached is about a value that checking a claim certainly reached: operation, outcome, noun and the path to it. Every diagnostic the merge would refuse carries blocksMerge: true, whatever its level; file is the Workspace path and path a JSON pointer in it; resource names the resource that file holds (kind, id and title: a Rule\'s statement text, a Lifecycle\'s subject title), and a diagnostic in a Lifecycle file also carries keyPath, the path in the key view with elements named by key (path itself stays in the stored element format, D353). The same checks also run on the change set\'s base (the target branch commit it is synced to, returned as base): a diagnostic reported there too, with the same level, code, file, path, node and target, carries preExisting: true, so it was not caused by this change set; preExisting counts them per level. base and preExisting are null when the base cannot be read. validate looks at what the writes of the change set committed, the same content the merge looks at. A diagnostic with uncommitted: true is only about files left in the working folder of the change set that no write committed: it never blocks this merge, though a later write may take those files in. summary counts it too, so read mergeBlocked, not summary.errors, to know whether the merge is blocked. A write that leaves an error still succeeds; fix it before merging. A resource file on the target branch (every Rule is its own file) that disappears is an error too (validation.resource_vanished). Checks the merge makes on the rest of the content are errors here too: invalid Workspace settings (workspace.* codes, in workspace.json), a file that belongs to no content category so no approval rule covers it (approval.unknown_resource), files outside the Workspace folder (merge.outside_workspace), a change set that changes nothing (merge.empty), and for a merge change set a source that is already merged, a conflict outside the Workspace or lost content (merge.source_merged, merge.outside_conflict, merge.content_lost). mergeBlocked says whether the merge would refuse because of the content of the change set (22 §3, D127), with the checks, the comparison and the waivers the merge itself uses: true when a diagnostic has blocksMerge and the base can be read; false when none has and everything the merge needs is known; null when it is not known yet, because checks.mergeOpen is not 0, the base cannot be read (always null then, even when a diagnostic has blocksMerge: that error blocks once the base is readable again), or a diagnostic validation.merge_unknown says why. Only false means the content does not block. null is not a pass: call again with wait: true. Fix a blocking known contradiction, or ask someone who may finalize to waive it by resolving a review thread on its node. mergeBlocked compares with base, and the merge syncs to the target branch first, so it can change when the target branch moves. It does not look at the other restrictions and stays false while they still block, such as the draft flag, conflicts, the merge direction and settings of the target branch, approvals, open blocking review threads (review.open_blocking_thread, D126) or impact confirmations (D149). The merge checks those separately; read them with get_change_set (draft, conflicts), list_review_threads (changeSetId, blocking) and get_impact_confirmations; approvals are given and shown in the Workbench. checks says how far the proofs and samples of formulas, predicates, properties, invariant anchors and effects are (each one is a claim, computed in the background, D499): complete, and total, done, running, queued, unavailable and skipped counts, with open listing the claims without a result (node, path, claim, state, resource). While checks.complete is false, diagnostics leaves out whatever those claims would find: never report the change set as passing then; call again with wait: true until complete is true. The merge refuses with merge.checks_pending while claims it affects are unfinished. unavailable means the check worker stopped on that claim; wait: true tries it again, and if it keeps happening simplify or remove it. skipped claims are beyond the limit of the platform (SPECDESK_CLAIM_LIMIT), waiting does not help, and each has a diagnostic that says so. baseOpen (present only when not 0) counts unfinished claims of the base: until then preExisting may be missing on a diagnostic. mergeOpen (present only when not 0) counts the claims without a result that the merge would wait for: those this change set affects, and those needed to tell whether a contradiction is new. It can be there while complete is true, and complete can be false without it when only claims this change set does not affect are unfinished.',
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: z.object({ changeSetId, ...validateQueryShape.shape }).strict().refine(...recheckWaits),
		run: async (input, context, services) => services.semantic().validate(context.projectId, input.changeSetId, context.actor, { wait: input.wait, recheck: input.recheck }),
	}),
	tool({
		name: 'get_changes',
		title: 'Read the semantic diff of a change set',
		description: 'Compares the change set\'s content with its base, the target branch commit it is synced to (24 §1 get_changes; base: another full commit ID in this project). One entry per node that differs: a resource (a Rule is its own resource, D321), an Asset, or a row of a Scenario\'s examples table (kind exampleRow, holder: its Scenario, holderTitle: its title; a Scenario\'s own entry leaves its rows out, D357). Each entry carries title, its display name in the change set (a removed node: in the base): a Rule\'s statement text, the title of other resources, an Asset\'s name, and an empty string for an example row. status is added, removed, deleted, restored, modified or unchanged; affectsReferrers is false only for unchanged, where just notes (notesChanged), a display hint (hintsChanged: which of keyScenarios and decisionTableExample; absent when none, D534), derivedFrom (sourceChanged: true, D271), the Feature of a Rule (movedFrom: the Feature it moved from, ID kept) or its order among its Feature\'s Rules (reordered: one of the fewest Rules that must move to turn the base order into this one, so when two orders can be explained by different moves only one of them is shown; a Rule whose key the tool reassigned without changing the order is not listed) changed, which never affect referrers (D147, D254, D271, D321). A Feature\'s chapter and order work the same way (D460): parent is its chapter (absent when Ungrouped), movedFrom the chapter it moved from (null: from Ungrouped), reordered its order within the chapter. The chapter list (semantic/chapters.json) is one entry of its own, id and kind chapters, status added, modified or removed, affectsReferrers false, with chapterChanges { added, removed, renamed: chapter IDs, removedTitles: the base titles of the removed chapters, reordered }. A Feature is modified only when its own fields change, not when Rules are added, moved or deleted. Conflicted resources hold the target branch version until resolved, so this change set\'s edits to them are not listed (conflicts). Relation target lists are sets: reordering them is no change. Paged like get_semantic_outline: limit (default 100, at most 500) and cursor (nextCursor of the previous page); total counts all nodes that differ. This lists only what the change set itself changed: the nodes affected through references and through formula and decision dependencies (D330), and the behavior difference of changed decision tables and Lifecycles (decisionTables, lifecycles), are in get_impact, not here. Each page is computed on the change set\'s current content: if changeSet.headCommit or writeSequence differs between pages, start again from the first page.',
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: z.object({ changeSetId, ...changesQuerySchema.shape }).strict(),
		run: async (input, context, services) => {
			const { changeSetId: id, ...options } = input
			return services.semantic().changes(context.projectId, id, context.actor, options)
		},
	}),
	tool({
		name: 'get_impact',
		title: 'Read who is affected by a change set',
		description: 'Change impact (21 §5, D147): the nodes that reference what this change set changed (sources, from get_changes with affectsReferrers), through relations and structural references, at node level (D247: changing one Rule affects only who references that Rule; who references the Feature is affected only when the Feature\'s own fields change). Not affected: derivedFrom (neither followed nor a change by itself, D271), topics and sketches, notes-only and order-only changes; governedBy counts both ways. Each affected node has its content category (impact confirmation threads are per category, 27 §3.1), changed (this change set changes it too, D149), deleted, and via (the changed node, relation, file and JSON pointer of each reference). An example row is its own node held by its Scenario (D357): adding, removing or editing rows changes those rows, not the Scenario, so a Scenario whose rows alone changed is not changed here (changed: false, and it needs a confirmation when it is affected), while an affected row has holder: its Scenario and its own changed. To see which Scenarios had rows changed, read get_changes (kind exampleRow, holder). The Workbench summary of what changed lists a changed row under its Scenario for reading only; it does not change changed here. Check before changing upstream: refs lists who references those nodes now, as if they changed (unknownRefs: IDs not in the change set); a Scenario in refs lists every row of its example table (D404). Give refs or base, not both. affected is paged like get_semantic_outline: limit (default 100, at most 500) and cursor (nextCursor of the previous page), totalAffected counts them all; sources lists at most 500 (totalSources; read them all with get_changes). Values change along formula and decision dependencies (D330): a changed noun type, formula, predicate or decision table also affects the Rules whose formulas, predicates or decision tables depend on it (relation expression.dependency or decisionTable.dependency). A Rule whose claims (17 §9.3) do not read what changed, but are answered by running it, is affected with relation claim.indirect and indirect: true on via; indirect: true on the node means every cause is like that, so look at it last. Without refs, decisionTables adds the behavior difference of each decision table among the sources and affected Rules (compareDecisionTables: kind output-changed, coverage-gained, coverage-lost, contradiction-added, contradiction-removed or domain-changed, with before, after and the region of inputs, shown with column names and enum values); status not_comparable when the columns or their domains changed, unavailable when one side does not compile, incomplete over the analysis budget. Without refs, lifecycles adds the behavior difference of each Lifecycle among the sources (21 §5, D323: elements are aligned by ID, so a rename is same): status same, different, incomplete (over the analysis budget), not_comparable (the shapes do not align, e.g. a removed member) or unavailable (one side is missing, deleted, does not compile or its model check ran over the budget); alignment exact or project (project when names were added: what was added is not a difference, D234); elements lists what was added, removed or changed by ID; witness is one event path to the first difference with the observations before and after; anchors lists the Rules anchored on a changed event or state (on: element) or on the last event of the witness or a state that differs after it (on: witness); paths counts the derived test paths whose observations changed and whether each still walks in the new model (walks: walked, blocked, also when an event of the path no longer exists, or unknown). At most 20 Lifecycles are compared (truncated lists the rest). Both are extra information and never narrow affected (D243). Each page is computed on the change set\'s current content: if changeSet.headCommit or writeSequence differs between pages, start again from the first page.',
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: z.object({ changeSetId, ...impactQuerySchema.shape }).strict().refine(value => value.refs === undefined || value.base === undefined, { message: 'Give refs or base, not both.' }),
		run: async (input, context, services) => {
			const { changeSetId: id, ...options } = input
			return services.semantic().impact(context.projectId, id, context.actor, options)
		},
	}),
	// 衍生的 Scenario（P1-22；24 §1 第 1 階段補充的工具：依 Lifecycle 和覆蓋方式回傳衍生的 Scenario 和測試路徑；重放一條 eventPath）。
	tool({
		name: 'get_derived_scenarios',
		title: 'Derive Scenarios and test paths from a Lifecycle',
		description: 'Computes the Scenarios and test paths derived from a Lifecycle model in at (11 §7.5); nothing is written or stored. coverage effects (default) gives one shortest case per distinct event effect (Lifecycle effects coverage); global one per reachable edge; compact drops a case whose path is a strict prefix of another. Each scenario has its stable path id (a digest of the Lifecycle ID and the event IDs, D338, D348; renaming keys keeps it), tags @spec:lifecycle:<id> and @spec:path:<path id>, events as { id, key }, given (the states reached before the last event, as paths such as merge=unknown) and then (the states the last event changes; for a self-loop, the receiving members\' states). file is the derived .feature (Given: state narratives, When: the last event\'s title, Then: narratives of the changed states), in language (default en); includeFile: false leaves it out. scenarios is paged: limit (default 100) and cursor (nextCursor of the previous page); cases counts them all. status truncated means the case limit (counted before compaction) or the check budget was reached and only part is listed; unavailable means the Lifecycle model check did not finish, so there are no paths. claim says what the paths are: planned from the model, not executed tests. A deleted Lifecycle is still read, with lifecycle.deleted: true.' + READ_AT,
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: readInput(derivedScenariosQuerySchema.shape),
		run: async (input, context, services) => {
			const [source, options] = splitReadSource(input)
			return services.semantic().derivedScenarios(context.projectId, source, context.actor, options)
		},
	}),
	tool({
		name: 'replay_event_path',
		title: 'Replay events on a Lifecycle model',
		description: 'Replays public events (each its key or element ID) in order from the initial state of a Lifecycle model in at, the same way a Scenario eventPath is replayed (11 §7.5); nothing is written. status walked returns reached (the states at the end, as paths such as merge=unknown); blocked returns the step (from 0), the event as { id, key }, the states there and the events that could happen; unknown means the check or the replay did not finish within its budget or the model is not valid; unresolved means an event is not a public event of the Lifecycle (findings name each one).' + READ_AT,
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: readInput(replayEventsQuerySchema.shape),
		run: async (input, context, services) => {
			const [source, options] = splitReadSource(input)
			return services.semantic().replayEvents(context.projectId, source, context.actor, options)
		},
	}),
	tool({
		name: 'write_semantic_nodes',
		title: 'Write semantic nodes in one batch',
		description: [
			'Applies a list of operations to the semantic spec in a change set as one transaction (semantic.write): all of them or none. Operations run in order, each on the result of the ones before it.',
				'A Scenario may name the example data its steps use in fixtures: [ids of example datasets] (create_fixture); a missing one blocks the merge, a deleted one only warns.',
			'Any node (Story, Feature, Rule, Scenario, noun, operation, Lifecycle) may name the topics it comes from in derivedFrom: [topic ids] (create_topic; D63); derivedFrom never makes anything affected in get_impact, and changing only it is no change (D147, D271).',
			'Every Rule is its own node with parent (its Feature) and an order among its Feature\'s Rules that the tool keeps as rank; a Feature holds only its own fields (D321). A Rule may have constrains: the other Features or Rules it also constrains besides its own Feature (never its own Feature, D336).',
			'Chapters (11 §6, D460) group Features in product-flow order, one level only. op: chapters { list: [{ id?, alias?, title }], expectedRevision? } replaces the whole ordered list (semantic/chapters.json): keep an existing chapter by its id, leave id out for a new one (the tool assigns its ID; alias names it as tmp:… for this batch), leave a chapter out to remove it; one chapters operation per batch; expectedRevision is chapters.revision from get_semantic_outline, required once the list exists. A Feature has an optional chapter and an order within its chapter (or within Ungrouped) that the tool keeps as rank, like a Rule: create takes chapter in data and place; move { id: <Feature>, chapter?: <chapter ID or tmp: alias, or null for Ungrouped>, place? } changes them; update keeps them (write them unchanged or leave them out), and gives a stored Feature without a rank one, last in its chapter. A chapter that is not in the list only warns, and the Feature shows under Ungrouped; removing a chapter that still has Features answers semantic.chapter_missing warnings for them in validation. Chapters, chapter and rank are display only: no digest, no Impact; get_changes still lists a Feature moved to another chapter (movedFrom) or reordered, and the chapter list as an entry of its own. To add a chapter and move a Feature into it, put both in one batch.',
			'A Feature may list its key scenarios in keyScenarios: ordered Scenario IDs (or tmp: aliases) that demonstrate it or its Rules, each listed once (a repeat is refused); they become the tabs of the Feature page\'s scenario switcher (D457, D460). It is a display hint: no digest, no Impact; a missing, deleted, wrong-kind or unrelated entry only warns (semantic.key_scenario_unusable, D472).',
			'A domain definition is a noun { key, title, definition }, its own node (D321, D340); its definition may refer to Rules and other nouns like a statement: its key is a camelCase name unique in the whole Workspace ignoring case (orderId and orderID cannot both exist, D341); a deleted noun holds no name, and restoring one whose key a live noun now uses is refused until that noun is renamed. Two change sets that each add the same name both write, and validate then reports validation.name_duplicate, which blocks the merge (D324).',
			'A noun may have a type (11 §2): { type: boolean } | { type: integer, min?, max?, unit? } | { type: decimal, scale, min?, max?, unit? } | { type: money, currency, scale, min?, max?, unit? } | { type: enum, values: ["IN_PROGRESS", …] or [{ value, title? }] } | { type: duration, scale?, min?, max? } | { type: instant, min?, max? } | { type: text, maxLength?, pattern? } | { type: set, of: <enum noun> } | { type: set, of: { type: text, maxLength?, pattern? } | { type: integer, min?, max?, unit? } | { type: ref, list: <list noun> }, maxItems? } | { type: list, fields: [{ key, title?, type }], maxItems?, identity?, ordered? } | { type: record, fields: [{ key, title?, type }] } (several fields that belong to one value, D498; see the record paragraph below). min and max are decimal strings on the scale\'s grid; for duration and instant they are ISO 8601 (D465): a duration in days, hours, minutes and seconds (P30D, PT12H, PT0.5S; only seconds have fractions, at most scale digits, scale defaults to 0), an instant in UTC with whole seconds (2026-01-01T00:00:00Z). text is one line of text; maxLength counts characters (D467). pattern is a pattern the whole text has to match (D497), a subset of regular expressions without ^ and $: characters, ., \\d \\w \\s (ASCII digits and letters) and their capitals, [...] and [^...], *, +, ?, {n}, {n,}, {n,m} (at most 100), |, (...), (?:...) and named parts (?<name>...); lookahead, lookbehind, back references, \\b and \\p{...} are refused, and \\ goes before a literal ^ $ \\ . * + ? ( ) [ ] { } | /. A pattern that no text within maxLength matches is reported by validate and blocks the merge. A set is a set of the values of the enum noun named by of, or of text, integers or identities of a list, when of is the type of each value (see the set paragraph below); an of that is a name (its key, a tmp: alias or its ID; stored as the ID): of naming nothing, something other than an enum noun, or a deleted noun is reported by validate (noun.set_of_missing, noun.set_of_kind block the merge; noun.set_of_deleted warns; D466). A list may name an identity field (identity: <field key or ID>; text, integer or enum): its values are unique in the list. Naming no field of the list is refused; naming a field of another type, a ref included, is reported by validate (noun.identity_type blocks the merge), and the list has no identity until it is fixed. ordered: true (no other value) says that the order of the items means something: only then does an item have a position, and only then do two lists have to be in the same order to be equal. A list field may be { type: ref, list: <list noun> } (the noun\'s key, a tmp: alias or its ID; stored as the ID): its value is the identity of an item of that list, written like that identity field (an enum identity by its value). list naming nothing, something other than a list noun with an identity, or a deleted noun is reported by validate (noun.ref_missing, noun.ref_kind block the merge; noun.ref_deleted warns; D467). A list may also be a field of a record or of another list (D508; see the record paragraph below); when the child has its own identity or is read on its own, write one-to-many as a ref field on the child list instead. In example data and examples rows a duplicate identity or a ref to no item is an error (fixture.value_mismatch, example.value_invalid); a row checks a ref only when it also gives the target list, and example data alone checks only its own identities and refs to itself (D487). A decision table column or output takes boolean, integer, decimal, money or enum only (for a field of a record, use a formula that reads it as the column). A decision table input column may also read another table\'s output, written "<table key>.<output key>" or { output: … } (D468); each table is still checked on its own, over every value of that output\'s type. unit (integer, decimal, money only) is an object of unit names to nonzero integer exponents ({ "kg": -1 }) or text ("1/kg", "kg*m/s^2": * multiplies, ^ gives the exponent, at most one /, everything after it is the denominator); names are your own (kg, g, 箱), case-sensitive, no spaces, *, /, ^ or brackets; there is no conversion between names (D359, D367). Currency stays in currency, never in unit. Fields and enum values are elements with an id the tool assigns: on update an element keeps its id by id, else by the same key (field) or value (enum value) (D342, D358).',
			'An operation (11 §2, D463, D489) is its own node (create kind operation, semantic/operations/<id>.json), not part of a Feature: { key, title, params?: [<noun>…], outcomes: [{ key, code, title, kind: success|failure, source?: environment, changes?: [<noun>…], returns?: [<noun>…], choices?: [{ noun: <noun>, fresh?: true } | <noun>…], events?: [{ lifecycleId, event: <public event>, whenUnavailable?: <failure outcome key> }], creates?: <Lifecycle>, whenExists?: <failure outcome key> }…], notes?, derivedFrom? }. Its key is a name in the Workspace namespace like a noun key (D324). params are the nouns a caller gives (left out means none, the same as []; read back as []), never one with definedBy, whose value its definition decides (operation.param_computed, blocks the merge); changes are the nouns an outcome changes (left out means none; nouns it does not list keep their values; one with definedBy may be listed and needs no effect); returns are the nouns an outcome gives to the caller (at least one, or leave it out): their values belong to that call only and are not stored. A returned noun with definedBy (D515) is computed by its definition before and after the operation, so conditions and effects may read it; one without has no value before the operation or after an outcome that does not return it. Another operation cannot list a returned noun in its changes (operation.changes_returned_noun, blocks the merge: store it in another noun); it may take it as a param, unless the noun has definedBy (operation.param_computed_returned_noun, blocks the merge). A noun in returns cannot also be in params or in the changes of any outcome of the operation (refused on write, semantic.operation_returns_param, semantic.operation_returns_changed). choices (D524) are the nouns whose values the system picks itself in the outcome, where any value that meets the limits is right: a new number, one host of several that tie. Each needs a limit, or it blocks the merge (operation.choice_unconstrained): a Rule anchored on the outcome as kind choice whose Predicate reads the noun, or fresh: true, which means different from every identity now in each list the outcome\'s effects add an item to (edit.add) with this noun itself as the identity, and from the other fresh nouns added to the same list. fresh takes a text, integer, enum or boolean noun that always has a value (operation.fresh_type); of these, an enum, a boolean and an integer with min and max can run out of values, and then there is nothing to pick (operation.choice_impossible); when the identity is computed from it or no list takes it, fresh is not compared with that list and validate says so (operation.fresh_not_compared, unfinished): write a choice Rule instead. A picked value belongs to that one call: its noun cannot be in params, returns or any changes of the operation (refused on write, semantic.operation_choice_conflict), in the changes of another operation (operation.changes_chosen_noun) or have definedBy (operation.choice_computed); to keep it, write it into another noun with an effect. Conditions and permissions cannot read it, nor can effects, invariants and choices of outcomes that do not pick it (anchor.operation_reads_chosen_noun, effect.reads_unpicked_noun), nor any Rule on another operation that does not list it itself (anchor.operation_reads_unsourced_noun, effect.reads_unsourced_noun, D528: read the noun it was stored in, or take it as a param); these block the merge. Nouns are written by key, tmp: alias or ID and stored as IDs; read back as { id, key }. Outcomes are elements with an id the tool assigns, kept by id or else by the same key (case-insensitive); an outcome id is unique in the Workspace, deleted operations included, so leave the ids out when you copy an operation (semantic.element_id_duplicate, refused on write); their order is the priority among failures. An outcome key is unique in the operation ignoring case, a code unique and case-sensitive, at least one outcome; only a failure may have source: environment; whenUnavailable and whenExists must be a failure outcome of this operation (all refused on write; semantic.operation_when_unavailable, semantic.operation_when_exists). A Lifecycle, event or creates target that does not resolve blocks the merge (operation.event_lifecycle_missing, operation.event_missing, validation.target_kind), a deleted Lifecycle only warns. What events and creates do (D463, D493): an event an outcome lists is triggered by the operation, not by the environment, so Rules anchor on the operation, not on that event (a Rule anchor on it blocks the merge, anchor.event_triggered_by_operation), the operation\'s condition and permission Rules count as the condition Rule of a condition event it triggers (lifecycle.condition_event_unanchored), and every event it triggers follows the guard derived from those Rules (the inputs that select an outcome listing it, params and text-only anchors left open; the Lifecycle check reports a noun those guards read that an outcome changes as information, lifecycle.guard_value_changed_by_operation, except the first values an outcome gives the subject it creates, D533). If any event of the outcome is unavailable in the state before the operation, the whole outcome is replaced by the earliest whenUnavailable (in outcomes order) of the unavailable events, again if its own events are unavailable; events on the same Lifecycle are taken in events order, each later one judged in the state the earlier ones reach (D494), and events on different Lifecycles each from the state before the operation; an event that is unavailable in some reachable state and has no whenUnavailable is unfinished (operation.event_unavailable_unhandled; operation.event_check_incomplete when the Lifecycle is too large to list). creates: the outcome makes a new subject of that Lifecycle, starting at the initial state, so its events on that Lifecycle are judged from the initial state; a condition or permission Rule of the operation must not read that Lifecycle\'s state (anchor.operation_reads_created_state). When the Lifecycle has per: { nounId } (see the state paragraph), the created subject is the one that noun names, so the noun is in params or in the choices of that outcome (operation.creates_unnamed); that subject may already exist unless the pick is fresh: whenExists names the failure outcome the operation then returns instead, with nothing changed. That outcome lists no changes, events, creates or choices (operation.when_exists_effects) and needs no Rule that gives it; whenExists on an outcome that creates nothing or always a fresh one, or on a subject no noun names, is an error (operation.when_exists_unused, operation.when_exists_not_named); a Lifecycle whose per names another Lifecycle or "system" starts with it and cannot be created (operation.creates_shared_subject); all of these block the merge. An example row cannot say whether the subject exists: a row that expects the whenExists outcome where the model computes the creating one is not a mismatch but cannot be verified (example.model_unverifiable).',
			'Stored data (17 §1, D554): a noun may say per, initial and outside; a Lifecycle may say per. per is whose data it is: { lifecycleId: <Lifecycle> } (each subject of it has its own), { nounId: <noun> } (each value of that noun has its own; the noun is given by callers or picked and has one plain value: never stored, computed, a list, a record or a set; noun.per_target_unsuitable) or "system" (one for the whole system), with no shorter form; following per may not lead back to where it starts (noun.per_cycle, lifecycle.per_cycle); at most one Lifecycle names a noun in per directly (lifecycle.per_duplicate, D569): another side of the same subject says { lifecycleId } of that one, starts with it and is never created; on a noun only when an operation changes it or it has outside (noun.per_not_allowed). initial is the value at first, written like a value of an examples row, a list whole; null means no value at first and is only for a noun with optional: true; leaving it out means not known, which get_semantic_node shows as initialUnknown: true on a stored noun. outside says the value is decided outside the product: "fixed" never changes, "free" can change at any time; fixed takes no initial, no operation may change it (noun.outside_changed), and a noun with definedBy takes neither (semantic.noun_outside_conflict). Refused on write: an initial that does not fit the noun\'s own type (semantic.noun_initial_invalid), and what is not supported yet (semantic.not_supported_yet): outside: "increasing", anchors of kind mustRun and expression.claims. Reported by validate and blocking the merge: a per target that is missing, deleted or stored (noun.per_target_missing, noun.per_deleted, noun.per_target_stored; lifecycle.… for a Lifecycle), an initial that does not fit a borrowed type or refers to an item its list does not start with (noun.initial_type, noun.initial_ref_missing). Checks of operations and Rules do not use these fields yet.',
			'A Rule about the shape of data (which fields a file or a response has, which are required) anchors on the fields of a noun (11 §6, §7.3): anchors [{ nounId: <noun key, tmp: alias or ID>, kind: "shape", fields: ["title", "infeasible.why"] }], keys joined with dots through records, lists and fields that take the type of a noun, stored as IDs and read back as keys. Write one such anchor per noun with all its fields. A name that is not a field of the noun after this batch is refused (semantic.ref_key_unresolved); a field removed later blocks the merge (anchor.field_missing). It is evidence of its own kind in the coverage: write example data or an example row that gives every field to raise it from structure to examples.',
			'A Rule may anchor on an operation (D463, D489): anchors [{ operationId: <operation key, tmp: alias or ID>, kind: condition|permission|effect|invariant|choice, outcome?: <outcome key or ID>, predicate?: <Predicate name or ID> }]. condition and permission: predicate must hold for the operation to go ahead, and outcome (a failure outcome, required with a predicate or with text only) is what it returns when it does not, unless the Rule\'s decision table decides it: a table with an input column { operation: true } (cells: operation keys among the operations this Rule anchors as condition or permission; at most one) and an output { key, type: { outcome: true } } (values: outcome keys, resolved against the row\'s operation; when the Rule anchors several operations each row names exactly one; at most one such output) leaves those anchors as { operationId, kind } without predicate or outcome (semantic.anchor_decided_by_table), a success outcome meaning the Rule passes; operation cells and outcome values are stored as IDs and read back as keys, and an outcome that is not one of the row\'s operation blocks the merge (decision_table.outcome_missing); effect: outcome (required) is the outcome, success or failure, whose changes and returns the Rule\'s expression.effects set, no predicate; invariant: outcome (required) and predicate, which must hold after that outcome; no assume (refused on write, semantic.anchor_assume_misplaced, D491: its evidence comes from the example rows that test the operation); choice (D524): outcome and predicate (both required, semantic.anchor_choice_predicate), what the values the outcome picks must meet: the Predicate must read a noun in the outcome\'s choices, directly or through a definition (anchor.choice_reads_no_choice, blocks the merge), may read the values before the operation and its params, and not a returned noun without definedBy or a noun only another outcome picks. A Rule may anchor on several operations and mix Lifecycle anchors. A wrong combination is refused on write (semantic.anchor_outcome_required, semantic.anchor_predicate_kind, semantic.anchor_kind_target); an operation that does not exist or is not an operation, an outcome that is not one of its outcomes, or a success outcome on a condition or permission anchor blocks the merge (anchor.operation_missing, anchor.operation_kind, anchor.outcome_missing, anchor.outcome_kind); a deleted operation only warns. operationId and outcome are stored and read back as IDs. Effects: expression.effects [{ operationId?: <the operation the outcome belongs to, written as in an anchor: needed when the Rule has effect anchors on outcomes with the same key in several operations; it only resolves outcome and is not stored, D535>, outcome: <the outcome of one of this Rule\'s effect anchors>, set: { <noun>: <expression of the values before the operation and its params> } }] (refused on write when the outcome is not one of them or not one of operationId, semantic.effect_invalid); a list noun takes { op: map, as?, set } (every item), { edit: { remove?: { as?, where }, change?: { as?, where?, set: { <field>: <expression> } }, add?: [{ record: { <field>: <expression> } }] } } (at least one part; items are removed, then changed, then added, and every part reads the list before the operation) or { formula: <name of a list formula> } to replace all of it; remove, add and replacing do not work yet on a list whose items hold a list or a set of text, integers or refs; a noun that neither the outcome\'s changes nor its returns list (effect.change_unlisted), a noun the operation returns that has no definedBy, read by an effect directly or through a definition (effect.reads_returned_noun; it has no value before the operation, so read what it is computed from), a noun with definedBy (effect.set_computed) or a value of the wrong type blocks the merge. A condition or permission Rule reads the state before the operation, and must not read a state its operation changes (anchor.operation_reads_triggered_state): in a composition, a member that any event of any outcome reaches, through dispatch or routes, even where it leaves the state as it is; a single state machine as a whole; a member no event reaches can be read (D503). A table that decides the outcome is held to the same, reported on the column that reads the state. Nor may either read, directly or through a definition, a noun without definedBy its operation returns (anchor.operation_reads_returned_noun; in a table shared by several operations, a column that only rows of the other operations look at does not count). validate composes the outcomes on the operation (D463): any failure → the earliest one in outcomes, all pass → the one success, several successes → a decision table decides (keep the choice in one table: where two tables give different successes, none is selected and the checks of those outcomes stay unfinished); it reports a failure outcome no Rule gives (operation.outcome_not_given; not for source: "environment" or one a whenUnavailable names), one every input of which already gives an earlier failure (operation.outcome_shadowed) and several successes with no table outputting them (operation.success_undecided) as unfinished, an outcome that no valid input selects (operation.outcome_never_selected, D531, also unfinished: proved from the content of the conditions, e.g. stock >= 5 and stock <= 3, so its effects and invariants are checked for no input; the message names the conditions that exclude each other, and outcomes with the same reason are one finding on the first of them; not for source: "environment", and not when some input is undecided; operation.selection_check_incomplete when this was not settled and no example row computes to the outcome: add a row whose inputs give it, with the outcome as an expected column), a noun in returns that no effect of the outcome sets and that has no definedBy (operation.return_not_computed; an effect sets a returned list noun to a list formula, { formula: <name> }; how a list inside a returned record or item is computed cannot be written yet) also as unfinished, a noun in changes that no effect of the outcome sets and that has no definedBy (operation.change_not_computed, D530; one per noun, for source: "environment" too) also as unfinished, and Rules giving different failures for the same inputs as information (operation.failures_overlap); each Predicate and text-only anchor counts as an independent condition (18 §2.1). validate also checks the effects on the model, for the inputs that select each outcome (D464 (2), D495; text-only anchors are projected out, a whenUnavailable outcome adds the inputs of the outcomes replaced by it, Lifecycle states read are limited to reachable ones): two effects of one outcome that can compute different values of a noun is effect.conflict on the operation (a list noun compares only the fields both effects change, item by item; one effect removing an item the other changes is a conflict too; removals and additions are all applied, and two effects adding the same item is information, effect.add_repeated); two effects adding to the same ordered list (effect.add_order_unknown) or one replacing a list another edits (effect.replace_and_edit) blocks the merge; an effect that makes an invariant anchored on the same outcome false, starting from a value that satisfies it (when everything it reads, also through definitions and tables, is a param that no outcome of the operation changes, it must hold for every call and nothing is assumed about it before the operation, D521; when it reads a noun the operation returns, with or without definedBy, nothing is assumed about the Predicate before the operation, since a returned value belongs to that one call; a counterexample is a known contradiction whatever the conditions read, unless the Predicate or the effects it depends on also read stored data: then one that exists only without that assumption leaves the check unfinished, D525; sampling.inputs may show an arbitrary value of the returned noun), is anchor.effect_breaks_invariant on the invariant Rule (both known contradictions; a new one blocks the merge, also when only sampling finds it, D505). The values after each outcome must also fit their types (D519), with or without an examples row that reaches them: a value out of range, too long or not matching its pattern, an identity used twice, more items than maxItems, or a value left where its onlyIf does not hold is effect.result_out_of_range, and a ref that points to no item afterwards is effect.ref_target_missing (target is the noun that holds the ref, also when the outcome does not change it: removing an item needs the refs to it removed or changed in the same outcome, or a condition that refuses it); both are known contradictions on the operation. A list that is only a param of the call keeps its refs unchecked. An outcome with source: environment is checked for every input except the combinations the operation\'s decision tables declare infeasible (D517). A check left unfinished is effect.conflict_check_incomplete, effect.result_check_incomplete or anchor.invariant_proof_incomplete (check incomplete), and an invariant whose premise is proved never to hold is anchor.invariant_vacuous (unfinished; the anchor is then not verification evidence even when every example row agrees, and the same goes for an invariant anchor on a Lifecycle whose assume is proved never to hold, anchor.assume_vacuous, D579). An invariant or a property is proved only when it also has a value for every input it covers: when a formula it reads divides by zero or leaves its declared range for some of them, the check did not finish (check incomplete: anchor.invariant_proof_incomplete, property.sampling_incomplete) and names the input and the formula (D539). A division written directly in an effect that has no value for an input that selects the outcome is effect.evaluation_failure (unfinished, with the input); in the assume of a property or an anchor it is property.evaluation_failure or anchor.evaluation_failure (D540); a formula or Predicate reports its own as formula.evaluation_failure. An invariant that is neither proved nor sampled is anchor.invariant_not_checked (unfinished, D530; the message says why and what to change): it reads a noun the outcome changes or returns with no effect, a noun only another outcome returns, the state of a Lifecycle the outcome changes, or the output of a decision table that reads such a state, a noun the outcome changes or one the operation returns (use a formula instead of the output); when it reads a noun two effects disagree on, effect.conflict is the one report, and when it reads a noun the system picks only in another outcome, anchor.operation_reads_chosen_noun is. Picked values (D524): every check holds for any picked value that meets the limits. When validate finds inputs that select the outcome and for which no value meets them, that is operation.choice_impossible on the operation (a known contradiction; a new one blocks the merge); when it cannot settle whether some value always does, operation.choice_check_incomplete. A check that needs the limits is not called proved while either is open: it says that its premise is not settled. So do not put a condition on the inputs in a choice Rule (picked host is free and amount is over 5): refuse those inputs with a condition Rule. A data anchor is for an event that no operation triggers (D536); on an event an operation triggers it blocks the merge (anchor.event_triggered_by_operation).',
			'An expression may read a Lifecycle state (D463): { state: { lifecycleId, member?: [<member key>…] }, in: [<state key>…] } is true when that FSM is in one of the states (keys stored as element IDs, read back as { id, key }). An examples row gives it from a state column of the same Lifecycle and member, or else from the last state of the Scenario\'s eventPath; a state that does not exist blocks the merge.',
			'A noun computed from a definition (D468) has definedBy: exactly one of { formula: <name> }, { predicate: <name> } or { output: "<decision table key>.<output key>" } (or the ID; stored as the ID, read back by name when the name resolves to it). Names in definedBy and { output } resolve as of after the whole batch, so a table created or renamed in the same batch is named by its new key (D486). Such a noun is not a free input: formulas, predicates and decision tables that read it use the computed value, and an examples table may use it only as an expected column (as an input column it is example.column_kind); a property\'s followUp cannot change it (property.follow_up_computed, an error that blocks the merge, D486). Its type must be exactly the definition\'s type (boolean for a predicate, the declared type of a formula, the output\'s type): kind, scale, currency, unit, min, max, maxLength, pattern (compared as written), of, maxItems of a set, enum values, optional and onlyIf (D485, D498, D509); write the formula\'s or output\'s type as { noun: <this noun> } to keep them equal. validate reports noun.defined_by_missing, noun.defined_by_kind and noun.defined_by_type (a noun without type too) as errors that block the merge and cannot be waived, and noun.defined_by_deleted as a warning. A loop through computed nouns, formulas, predicates and decision tables is semantic.dependency_cycle, an error wherever the definitions sit (a loop of formulas and predicates alone stays a composition error).',
			'A Rule may hold formulas and predicates in expression (11 §2, D324): { formulas: { <key>: { title?, type: <a scalar, record or list type as above> | { noun: <noun name> }, expression } }, predicates: { <key>: { title?, predicate } } }. Expressions follow bedrock/expression: { literal: { type, value, currency?, unit? } }, { noun: <name> }, { formula: <name> }, { output: "<decision table key>.<output key>" } (a decision table output, D468: the checks of a formula or predicate on its own take any value of the output\'s type; a property, the assume of an anchor and the claims about an operation take the value the table decides from its inputs, and where the table has no single answer the check has not finished (D542); examples rows use the decided value), { op: add|sub|mul|div|round|min|max|if|sum, … } (div takes args, scale and rounding, round takes arg, scale and rounding; rounding is one of half-up (a tie goes away from zero), half-even (a tie goes to the even digit), down (towards zero), up (away from zero), floor, ceiling); predicates { op: eq|neq|gt|gte|lt|lte|in|all|any|not, args } or { predicate: <name> }; inside a sum, { field: <field key> } of its list noun. Lists (D466, D467): list is a list noun, or a list inside a record noun written { noun: <record noun>, follow: [<field key>, …] } (D508); { op: count, list: <list noun>, where? } is the number of items (where filters them; { op: count, arg } is the size of a set), { op: unionOver|intersectOver, list, of: <a set of each item> } joins or intersects the sets of every item (intersectOver of no items is every value); predicates { op: forall|exists, list, holds: <predicate of each item> } say every item / at least one item holds (forall of no items is true). Inside sum, count, unionOver, intersectOver, forall and exists, { field: <key> } reads the item, and { field: <ref field key>, follow: [<field key>, …] } reads along refs (each step is a field of the list the previous ref points to; an example row must then give the lists it reaches). They nest (D487): give the item a name with as (names in reach of each other differ in more than letter case) and say which item a field belongs to with of, for example { op: forall, list: orders, as: order, holds: { op: exists, list: payments, as: p, holds: { op: eq, args: [{ field: order, of: p }, { field: id, of: order }] } } }. In a list with ordered: true, { position: <item name> } is the place of that item in its own list, counted from 1 (the name is always needed; without ordered it is a type error). With one item in reach as and of may be left out; inside a nested one every { field } needs of. The names follow the key syntax, are local to the operator and differ from every name around it; a repeated or unknown name, or a field that does not say which item, is refused on write. A list inside an item is read as list: { field: lines, of: order } (follow works too). To say that nothing is duplicated: every a has a count of 1 over the same list where b equals a. The first item (D498): { op: collect, list, first: true, as?, where?, orderBy?: [{ by: <expression of the item>, direction?: asc|desc }, …], of?: <result, a value or a { record }> } filters the items, sorts them (a later entry of orderBy only breaks a tie of the earlier ones) and gives of for the first one (the whole item without of). When no item matches it has no value, so say what that means: optional: true on the type, or a coalesce around it when the requirement states a default. On a list with ordered: true, orderBy may be left out, and the order of the list settles what orderBy leaves tied. On any other list, when several items come first with different results there is no answer (ORDER_TIED): validate reports formula.order_tied, property.order_tied, effect.order_tied or anchor.order_tied (unfinished, does not block the merge) with an input that does it; add an entry to orderBy that tells them apart, usually the identity field. A list formula: a formula whose type is a list ({ type: list, identity?, ordered?, maxItems?, fields }, or { noun: <list noun> }) has one collect without first as its whole expression: { op: collect, list, as?, where?, orderBy?, limit?: <a number of items>, of?: { record } } keeps the items that match, sorts them, takes the first limit of them and rewrites each one with of (the whole item without of). limit is an expression outside the items (a literal or a noun, for example) and needs orderBy unless the list is ordered; so does a type with ordered: true. When limit cuts between items that tie and their results differ there is no answer (ORDER_TIED, reported as above); equal results are fine. A negative limit, a repeated identity or more items than maxItems is outside the declared range (formula.result_out_of_range). A list formula always has a value, possibly empty, so it is never optional. Read it with list: { formula: <name> } wherever a list is read; the whole list may only be a side of eq or neq (both lists of one noun type). An examples row gives its expected value as a list of items. A collect without first may not be written inside another expression, and a list noun cannot be defined by a list formula yet; an effect or followUp sets a whole list noun to one with { formula: <name> }. Ranking by counting (keep an item when fewer than N items of the same list have a larger value) leaves equal values tied: validate reports formula.rank_tied or effect.rank_tied (unfinished); use orderBy with limit, or also compare the identity when the values are equal. Join lists with { op: concat, args: [<collect without first>, …] } as the whole expression of a list formula: the parts follow each other, nothing is removed as a duplicate (a repeated identity is outside the declared range), and an ordered type needs an order in every part. The map of a followUp or an effect takes as too ({ op: map, as?, set }). A predicate written by name may not be used where items are read, but a noun computed by its definedBy (formula or predicate) may. Write "every item" and "at least one item" with forall and exists, not as a count compared with 0. Proofs over lists reach proved only within the proof limits (a few items per list; follow costs more); beyond them, or on a list without maxItems, checks report the largest number of items per list that was checked completely (bounded), or Sampled, not proved, when that size cannot reach what the claim compares with. Time and sets (D465, D466): a duration or instant literal is { literal: { type: duration|instant, value: "<ISO 8601>" } }; instant − instant is a duration, instant ± duration is an instant (the duration must have scale 0: round it first), duration × or ÷ a plain number is a duration, duration ÷ duration is a decimal; gt, gte, lt, lte compare two durations or two instants. A text literal is { literal: { type: text, value } }, compared by eq, neq and, in code point order, gt, gte, lt, lte (not in). Two text operators (D497): the predicate { op: matches, args: [<text>], pattern: "[a-z][A-Za-z0-9]*" } holds when the whole text matches (the same patterns as a noun type), and { op: foldCase, arg: <text>, letters: ascii|unicode } is the text with letter case removed: fold both sides of a comparison to compare ignoring case (ascii folds only A–Z; unicode uses the full Unicode case folding, so STRASSE equals straße; letters is required). Proofs treat a text as opaque: the same text and pattern give the same result, but two different patterns are never related, so such claims report Sampled. A set literal is { literal: { type: set, values: [<enum value>, …] } } (empty is allowed); { op: union|intersect|difference, args: [a, b] } give sets, { op: count, arg } is the number of values; predicates { op: contains, args: [<set>, <enum value>] }, { op: subset, args: [a, b] } and { op: isEmpty, args: [<set>] }; sets are not compared with eq, neq or in. Set literal values are written like enum literals and looked up in the set\'s enum (the other set, the element of contains, or the declared type). Sets of text, integer and ref: of holds the type of each value, and maxItems the largest size; give maxItems whenever there is one, because without it a claim over a set of text is only checked up to a small size. An of of { type: ref, list } holds identities of items of that list noun (which needs an identity): in an examples row each value must be the identity of an item of that list in the same row, when the row gives the list. A literal of text or integers names its type: { literal: { type: set, of: text|integer, values: ["a", …] } }; an identity set takes the literal of the identity\'s type. The operators are the same (contains takes a literal or value of the element type); unionOver works, intersectOver does not (write forall with contains). Two sets go together only when their element types do (text with text, integer with the same unit, identities with the type of the identity), and identities of two different lists never do, neither as two sets nor as contains(<set>, <identity of another list>): a type error that blocks the merge (D551); a list noun made with loosen counts as the noun it comes from; to compare them as plain text, declare one of them as { type: set, of: { type: text } }, a field in its own type and a noun through a formula of that type. in is { op: in, args: [<expression>, [<option>, …]] }: the options are a non-empty array of expressions (literals, nouns, formulas) of the left side\'s type, true when the left side equals one of them. Enum values are data and case-sensitive: an enum literal is { literal: { type: enum, value: "IN_PROGRESS" } } with the value as written in the enum\'s values (no values list in the literal), looked up in the enum on the other side (eq, neq, the left side or options of in, the other branch of if, a formula\'s declared type), or else in the enums the definition uses when exactly one has it; write the enum value\'s id when it is ambiguous. A decision table cell, output value or guard value and an examples value of an enum are the plain value string ("IN_PROGRESS") or the enum value\'s id; a decision table has no in: a cell that is an array is the union of its values (["CARD", "CASH"]) or intervals. References are written by name (case-insensitive, live definitions after the whole batch) or ID and stored as IDs, so renaming a key never breaks them. Formula and predicate keys are names in the Workspace namespace like noun keys. Units must match for add, sub, comparisons, min, max, if branches and in options (UNIT_MISMATCH); mul and div combine them; convert with a literal that carries a unit (÷ 1000 g/kg). A type, currency, unit, scale or cycle error does not refuse the write, wherever its definitions sit: validation in the response lists it, and validate reports it as an error that blocks the merge (D472).',
			'A value that may be left out (D498): write optional: true on a scalar or record noun type, a field of a list or record (a ref or a list too) or a formula type ({ noun: <noun name>, optional: true } as well); a list noun, an identity field and a decision table output always have a value. No value is not false, 0, an empty text or an empty set. Using it directly has no answer (VALUE_ABSENT): validate reports formula.value_absent, property.value_absent, effect.value_absent or anchor.value_absent (unfinished, does not block the merge) with an input that does it and, in missing, the noun or field left out, or, in unmatched, the list of a collect that no item of matched. Ask { op: isPresent, args: [<expression>] } first (all, any and if stop at the first answer, in the order written), say what happens without it (use { op: coalesce, args: [<expression>, <default>] } only when the requirement states a default), or leave such items out with where: sum, count, forall and exists compute every item, so one item without the value leaves the whole result without an answer. { absent: true } is no value in an expression: a branch of if, or the value of an optional formula, of a followUp or of an effect\'s set; comparing or computing with it is a type error. An effect that sets a noun to no value writes { absent: true }. How to give no value: { absent: true } in a decision table cell ({ absent: false } is any value; a column left out of when matches both, a single value or an interval matches only a given value, so a table that does not say what no value means has a gap); null for a whole column of an examples row or its expect (leaving the column out is still a missing value); in a list item, a record or example data the field is left out, and null is refused.',
			'A field that exists only in some cases (D509): onlyIf: { <key of an enum field of the same item or record>: [<value>, …] } on the type of a list or record field (exactly one key; field key and values, or their IDs) means the field is required when that field has one of these values and may not be given otherwise, also when that field itself has no value. For example { key: percent, type: { type: integer, onlyIf: { kind: ["PERCENT"] } } }. It does not go together with optional, on a noun or formula type itself, or on an identity field, and fields cannot depend on each other in a loop (refused). A field it names that is not an enum, or a value the enum noun it takes its type from does not have, is reported by validate and blocks the merge (noun.only_if); until then the field counts as optional. Reading the field after asking its condition (if kind eq PERCENT) always has a value; without asking it is a value that may be left out (…value_absent). A record a formula or an effect builds needs the field when the condition holds (formula.value_absent, effect.value_absent) and must leave it out when it does not: validate reports that for a formula (formula.result_out_of_range) and for an effect (effect.result_out_of_range; example.effect_out_of_range on an examples row that reaches it), like any value outside the declared range. Several effects of one outcome that map the same list are judged together, field by field. An examples row or example data that breaks the condition is an error at that field.',
			'Data that comes in and may be refused: the type of a noun may be { noun: <noun>, loosen: [<field path>, …] }, the same type as that noun except that the listed fields (keys joined with dots, such as "infeasible.why", down records and lists; read back the same way) may be left out and their pattern, min, max, maxLength and maxItems are not checked. Write the examples of refused input with that noun, so the strict noun is not copied. A field of a noun may have it too ({ noun, loosen, optional? }); a formula type may not: take the type of a loosened noun with { noun }. A field removed afterwards, or the identity of a list, is reported by validate and blocks the merge (noun.loosen).',
			'A record (D498) groups fields into one value: { type: record, fields: [{ key, title?, type }] } on a noun, on a list field, on a field of another record or as a formula type. A field type is a scalar type, a set, another record, a list, or { noun: <noun name>, optional? } to take the type of another noun (a field or a formula may, the type of a noun itself may not unless it writes loosen: semantic.noun_type_invalid) (stored as the ID; it follows that noun when it changes, and is optional when that noun is); a ref is a field only inside the items of a list. noun naming nothing, a noun without a type, a loop of such nouns, or more than ' + `${MAX_RECORD_DEPTH} levels (the outermost record or list is the first) or ${MAX_RESOLVED_FIELDS} fields once written out` + ' is reported by validate and blocks the merge (noun.field_noun_missing, noun.field_noun_kind, noun.field_noun_cycle, noun.field_noun_limit); a deleted noun warns (noun.field_noun_deleted). Read a field with follow: { noun: <record noun>, follow: [<field key>, …] }, the same on { formula } and { field }, also through nested records; when it is not clear which record a key belongs to, write the field ID. Write a whole record as { record: { <field key>: <expression>, … } } where the type is known: a formula with a record type, the other side of eq or neq, a branch of if or coalesce there, or an effect\'s set. A field left out of it has no value: allowed for an optional field, a type error for a required one, and so is a key the type does not have. An effect sets the whole record, so give the fields that stay the same too ({ noun: response, follow: [status] }). Reading a field of a record that has no value has no answer: ask isPresent on the record first; and a record with one field that has no answer has none as a whole. eq and neq compare every field (a field left out on both sides is equal; two records that have no value as a whole have no answer); records have no order and no in. Two nouns that each write the same fields have different types: use { noun: … } to share one. A list as a field (D508): { type: list, fields, maxItems?, identity?, ordered? } or { noun: <list noun> }, optional or not; each value has its own identities, a ref from elsewhere cannot point into it, and no value differs from an empty list. In a record noun, count, sum, unionOver, intersectOver, forall and exists read it as list: { noun: order, follow: [lines] }, and isPresent asks for it. A formula with a record type may put a list noun or such a list in the field of the same list type; two fields that each write the same fields have different types, so name one list noun in both. An effect or a followUp keeps the lists inside a record: write { noun: order, follow: [lines] } for the same field (inside map, { field: box, follow: [lines] }), or { absent: true } for an optional one. eq and neq also compare two whole lists of the same list type, and records that hold them: a list with ordered: true item by item in order, any other list by its items and how many times each occurs, so the same item twice is not the same as once; the items of a list that a ref reaches are compared only from the item they belong to. A list inside the items of another list is read with a nested operator: list: { field: lines, of: <item name> } (D487). Values in examples rows, example data and inputs are objects keyed by field key, for example { "status": "200", "body": { "code": "ok" } }; findings name the full path, such as response.body.code.',
			'op: create { kind: story|feature|rule|scenario|noun|operation|lifecycle, data, alias?, place? } (a rule: data.parent is its Feature, place says where it goes: { first: true }, { last: true } (default), { before: <Rule> } or { after: <Rule> } of the same Feature; never write rank); update { id, data } (its whole content; a Rule keeps parent and rank, which only move changes); delete / restore { id } (soft, D58; the Rules of a deleted Feature count as deleted and come back when it is restored); move { id, parent?, place? } (a Rule into another Feature and/or another place, keeping its ID; only the Rule changes); relate { id, relation: motivates|demonstrates|constrains|derivedFrom, add?, remove? } (removing the last derivedFrom or constrains target removes the field). To create a Feature with its Rules, create the Feature with an alias and each Rule with that alias as parent in the same batch.',
			'IDs are assigned by the tool: give a create an alias such as "tmp:f1" and use it anywhere this batch writes an ID (parent, relations, place, statement references, lifecycleId); the response maps aliases to IDs. A duplicate or undefined alias refuses the whole batch.',
			'A Rule statement and a noun definition are fragments [{ text: "…" }, { ref: <Rule or noun ID or tmp: alias> }] (stored with internal IDs only, D324), or text: {{ref:<internal ID>}}, {{ref:tmp:<alias>}} or {{ref:<noun key>}} in text becomes a reference. A noun key is matched ignoring case against the live nouns after the whole batch (a noun this batch creates or renames counts; a deleted noun has no name, D341); a key no live noun uses, or that two live nouns share, refuses the whole batch like an undefined alias. Text has no escape: to keep {{ref: as literal text, send fragments. A lookalike ({{REF:, {{ ref:, full-width characters, {{ref:Order-1}}, no closing }}) is kept as text and diagnostics answers semantic.text_looks_like_ref; text that looks like an internal ID gets semantic.text_looks_like_id in validation. Neither blocks. Adjacent text fragments are merged and empty ones dropped; at least one fragment has text; at most 100 different references per statement, counted toward the batch target limit. A missing or wrong-kind target (anything but a Rule or a noun) blocks the merge, a deleted one only warns, and the referrer is affected when the target changes (get_impact).',
			'Numbers in a Rule statement (21 §2, 11 §6, D413): mark a meaningful number or threshold as a number fragment { number: "<text as written>" } (in text {{number:10,000}}, {{number:2 秒}}, {{number:30%}}) and a number that is not a value (a section, a decision number, "第 3 點") as a plain-text fragment { plain: "<text as written>" } (in text {{plain:§7.4}}). Both keep the text exactly as written (not blank, one line, no braces in the text form) and read back as that text: the display string, search and labels do not change, and the fragments come back as stored. Only a Rule statement has them: in a noun definition, a Scenario step or a decision table why they are refused as fragments, and as text markers kept as text with semantic.text_looks_like_ref; so are lookalikes ({{Number:, {{ number:, full-width characters, an empty {{number:}}, no closing }}) and {{value:…}} in a statement (a value placeholder belongs to a Scenario step; write {{number:…}}). A Rule with a number fragment and no decision table, formula or Predicate gets rule.normalization_hint listing the number fragments nothing checks; a number counts as checked when every number in it equals an integer, decimal or money literal in the Predicate an invariant anchor of the Rule links (with the formulas and Predicates it uses and the anchor\'s assume; 30% matches 30 or 0.3; units and currency are not compared). Digits and % left in a statement\'s text fragments are listed by validate as semantic.text_number_unmarked (information, one per text fragment; not for a Rule marked normalizationNotNeeded) until each is marked one way or the other. Marking changes the Rule\'s digest like any change to its statement.',
			'A Scenario has three lists of steps, given (may be empty or left out), when and then (at least one step each); there is no keyword field and no order to get wrong, and the export writes the first step of each list with its keyword and the rest with And (11 §2, D331). A step is { text: <fragments> } like a statement but referring only to nouns, or text with {{ref:…}} given as the step itself or as its text: "given": ["a cart with a {{ref:coupon}}"]. A step is one line (no line breaks); a reference to a Rule or anything but a noun blocks the merge, except that a when step may name an operation by key, the operation under test of the examples table (D490); the Scenario is affected when a noun it names changes, and when the operation under test or a Rule anchored on it changes.',
			'A Scenario may hold an examples table (11 §2, D312, D318, D354, D356): examples: { inputs: [<noun name> | { lifecycleId, member?: [<member key>] } (a state column; leave member out when the root is an FSM)], expects: [<formula or predicate name> | "<decision table>.<output key>" | <name of a noun with definedBy> | { outcome: true } | { after: <noun name> }], rows: [{ id?, title?, source: requirement | derived, values: { <column>: <value> }, expect: { <column>: <value> } }] }. A column is named by its source (a member key path for a state column); values follow the JSON Schema made from the noun (decimal strings, enum values by value, durations and instants in ISO 8601, text as written, a set as a list of enum values, a record and list items as objects keyed by field key) or { fixture: <example data id> } of the column\'s noun; a state column takes a state key. Every row gives every input; expect may name only some expected columns. source is required: requirement (the expected values come from the requirements) or derived (computed, or derived from other specs); it decides the hint shown when the row disagrees. A row keeps its ID: write id back, or keep its title (rows with a title are unique by title in the Scenario); a row left out is deleted, and adding it back with its id restores it (D356). A Scenario uses an eventPath or a state column of a Lifecycle, not both (D354); a Scenario testing an operation that creates a Lifecycle gives neither for that Lifecycle (example.created_lifecycle_state, blocks the merge, D493). A step can show a row\'s value with {{value:<column>}} in its text (only columns of this table; an expected column only when every row gives it); the Gherkin export writes one Scenario per row with its values filled in (@spec:id:<row id>, @spec:examples:<Scenario id>). validate checks the columns and values (out of range blocks the merge, D314, D318) and evaluates every row on the formulas, predicates, decision tables and the eventPath: a disagreement is a known contradiction (example.mismatch, example.infeasible, formula.result_out_of_range), an expectation that cannot be computed is unfinished (D312). A row that gives every input of any decision table is checked against its declared infeasible combinations even without an expected column (example.infeasible, a known contradiction, D379, D380); a guarded event on the eventPath whose decision table the rows do not give the inputs of is unfinished, one finding per event listing the rows and the missing inputs (D381). Expected values come from the requirements: never copy a computed value into one (D328). The operation under test (D464, D490) is the operation a when step names with {{ref:<operation key>}}; at most one (a when step naming two operations is semantic.examples error example.operation_multiple), and a given or then step naming an operation is the wrong kind. The input columns are the values before the operation, its params included as ordinary noun columns; the eventPath is the situation before it, along which values stay unchanged. The expected column { outcome: true }, named outcome in values, expect and {{value:…}}, takes an outcome key of that operation (stored as the outcome ID); { after: <noun name> }, named after.<noun key>, takes the noun\'s value after the operation (a list item by item). The outcome column has no other form: when another column is also named outcome (a noun named outcome), only that column written by name is refused; write it by ID, and the cells and {{value:…}} of both columns by column ID, and they read back the same way. An after column named like another column (a decision table named after) is written by ID like any duplicate display name (D377, D490). Writing either without an operation under test is refused. validate composes the outcome from the Rules anchored on the operation (D463 (3)) and computes the after values: a noun not in the outcome\'s changes keeps its value, a noun with an effect follows the effect, a noun with a definedBy is recomputed from the after values, and a noun the operation returns has a value only after an outcome that returns it (after another outcome leave its column out of the row\'s expect; as an input column it is example.column_kind, because it has no value before the operation); a noun the system picks (an outcome\'s choices, D524) is an ordinary input column holding the value it actually picked: give null in every row whose outcome does not pick it, and a value there, null where the outcome picks it, or a value that does not meet the choice Rules or fresh is example.mismatch on that cell; a difference is example.mismatch (a known contradiction), an effect giving a value out of range or a list breaking referential integrity is example.effect_out_of_range, two effects of the outcome computing different values for one noun is example.effect_conflict (both known contradictions; a value that differs only in the order of a list without ordered: true matches, with the information example.list_order; a list noun compares only the fields both effects map, and the after value takes each field from the effect that maps it, D495), and a changed or returned noun with no effect or an outcome that only text-only anchors leave open is example.model_unverifiable (expressed, not verified by the model; unfinished). When a row expects an outcome the environment decides (source: "environment") and the model composes another one, the row says that the outside system gave it this time: the outcome column is not compared, and the after columns are computed from that outcome; when one of its events is unavailable and whenUnavailable replaces it, that is example.mismatch (D578). Triggered events (D493): the composed outcome is replaced by whenUnavailable when one of its events is unavailable in the state before the operation (the Lifecycle\'s state columns, else the end of the eventPath, else every reachable state; available in some of those states and not in others makes the outcome example.not_evaluable); after the operation the Lifecycle moves on by the events of the outcome (from the initial state when the outcome creates it), and reading its state after the operation reads that state; an invariant anchored on that state counts the row, evaluated on the after values. An eventPath that takes an event an operation triggers is checked against the guard derived from that operation\'s Rules: a row whose values select no outcome triggering it is example.mismatch, missing inputs are unfinished (one finding per event). A noun the effects set without reading it needs no input column, and a noun no outcome lists in changes keeps its value even when the outcome cannot be computed. An invariant anchored on the operation counts the rows that test it and whose computed outcome is the anchor\'s outcome, evaluating its Predicate on the after values.',
			'A Lifecycle (create kind lifecycle, 11 §7.2) is written as its key view and every write replaces it whole: { subject: { title, summary }, root: <machine key>, machines: { <machine key>: { id?, kind: fsm, title?, initial: <state key>, states: { <state key>: { id?, title?, narrative?, on?: { <event key>: <state key> }, final?: true, transient?: true } }, events: { <event key>: { id?, title?, initiator?, condition?: true, interrupt?: true } }, signals?, observables?: { <observable key>: { id?, predicate, title? } }, assertions? } | { id?, kind: composition, title?, members: { <member key>: { id?, machine: <machine key>, title? } }, events: { <event key>: { id?, dispatch: [{ member: <member key>, event: <event key of that member\'s machine> }], title?, initiator?, condition?: true, interrupt?: true } }, routes?, finalMembers?, signals?, observables?, assertions? } }, fold?, per?, notes?, derivedFrom? } (per: see the stored data paragraph). The Lifecycle itself has no key: other nodes name it by lifecycleId (its ID or a tmp: alias), and subject.title is only its display. Every element (machine, member, state, event, signal, observable, assertion) is keyed by its key, an English camelCase name starting with a lowercase letter (letters and digits only), and never has a key field; machine keys are unique in the Lifecycle, the others within their machine (different kinds may share a key, D250, D323); Lifecycle keys are not in the Workspace namespace. References inside it (root, initial, on targets, a member\'s machine) are keys. Keep an element\'s id to rename it; an element without id keeps the id of the element with the same key, or is new; an element left out is removed (D342, D352). When the root is an FSM, machines holds only the root and its events are the public events. A state column (an examples input or a decision table input { lifecycleId, member? }) is named in rows, {{value:…}} and a decision table\'s when by its member key path joined with . (payment, order.payment), or by the root machine\'s key when the root is an FSM (root door: the column is door, not the subject title), matched ignoring case; its value is a state key of that FSM, case-sensitive, or the state\'s id.',
			'expectedRevisions: the revision you read (get_semantic_outline, get_semantic_node) of every existing resource the batch changes, keyed by resource ID (a Rule has its own revision). Rules whose order keys the tool reassigns to make room (only the tied neighbours next to the place) are written without a revision; if one of them conflicts with the target branch, the whole batch is refused with semantic.rank_conflicted, with or without its revision: resolve that conflict first (D230, D286). A conflicted resource needs the revision of the target version (D230).',
			'Refused on write: malformed content (including a Scenario without a when or then step, a step with a line break, or the old steps list with keywords), a noun key that this write adds (new, or changed beyond letter case) while another live noun uses it (semantic.name_duplicate; a duplicate already in the change set does not block other writes), a relation naming the same target twice, or a place that is not a live Rule of the same Feature (11 §2); for a Lifecycle, a key view that is malformed or names elements it lacks, keys that are not camelCase, an id that is not a lowercase UUIDv7 or that another element already uses (D352), wording or flags on events other than the root\'s public events, an assertion without necessary, or a model the Lifecycle model check rejects (11 §7.2); a Lifecycle reference written as a key that does not resolve (semantic.lifecycle_ref_unresolved); for a decision table (11 §8), a name, enum value, state key or guard event key that does not resolve or names more than one thing (semantic.decision_table_ref_unresolved, semantic.decision_table_ref_ambiguous: write the ID), two columns shown by the same name, or a table that is malformed (semantic.decision_table_invalid; sizes over the limits are semantic.decision_table_too_large). Written, and reported in validation as errors that block the merge and G2 until fixed (21 §4, D472): a relation to a target of the wrong kind, a Rule whose constrains names its own Feature or the Rule itself, a guard event the same Rule has no condition anchor on, a type, currency, unit, scale or cycle error (even when every definition sits in this Rule), a noun type that contradicts itself (min over max, a bound off the scale, an empty enum), decision table values that do not fit their type, and an example row without a value a column needs. An FSM event no transition or signal uses is unfinished (lifecycle.unused_event, advisory), not an error. Lifecycle model warnings, failed assertions and checks that ran out of budget are returned in diagnostics and do not block the write; their paths name keys in the key view, like the data you write (D353). A target that does not exist or is deleted is allowed, including a Rule\'s parent (a missing parent or one that is not a Feature blocks the merge; a Rule created in or restored into a deleted Feature counts as deleted and only warns): validation in the response lists the problems of the resources this batch wrote (same levels as validate_change_set), and a missing target blocks the merge (D110). The write does not wait for proofs and samples (D499): checks says how far the claims this batch affects are, the ones of the resources it wrote and of every other Rule that reads what it changed, with the same fields as checks of validate_change_set. total counts only those claims: 0 with complete true means this batch affects none, not that the change set has been checked. While checks.complete is false, validation leaves out the contradictions those claims would find: a formula out of its declared range or failing to evaluate, an if branch that is never reached, a property counterexample, an anchor whose assume has a counterexample, two effects that disagree, an effect that breaks an invariant, and a value that may be left out used where nothing guarantees it (D498). Problems of example rows, decision tables, Lifecycles, references and types are always complete here. validation never lists the problems of other Rules, so finish with validate_change_set and wait: true. Limits: 200 operations, 10000 relation targets and 20 Lifecycles per batch, 1000 targets per relation.',
		].join(' '),
		module: CORE_MODULE,
		operation: 'content.write',
		listing: 'semantic.write',
		readOnly: false,
		input: z.object({ changeSetId, ...semanticBatchSchema.shape }).strict(),
		run: async (input, context, services) => {
			const { changeSetId: id, ...batch } = input
			return services.semantic().write(context.projectId, id, batch, context.actor)
		},
	}),
	// 範例資料（P1-08；24 §1「範例資料的寫入工具」：建立、修改、軟刪除，D91）。寫入的列出條件是 `fixture.write`（D122），讀取所有成員。
	tool({
		name: 'list_fixtures',
		title: 'List the example data',
		description: 'Lists the example datasets (named JSON data that Scenarios refer to in fixtures) in at, without their value: id, name, deleted and the revision to pass as expectedRevision. Deleted ones are left out unless includeDeleted is true.' + READ_AT,
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: readInput(listFixturesQuerySchema.shape),
		run: async (input, context, services) => services.fixtures().list(context.projectId, input.at, context.actor, { includeDeleted: input.includeDeleted === true }),
	}),
	tool({
		name: 'get_fixture',
		title: 'Read one example dataset',
		description: 'Returns one example dataset with its value and revision (a deleted one too, with deleted: true), noun (the noun it is typed by: id and key) when it has one, and referencedBy: the Scenarios that name it in fixtures.' + READ_AT,
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: readInput({ fixtureId }),
		run: async (input, context, services) => services.fixtures().get(context.projectId, input.at, input.fixtureId, context.actor),
	}),
	tool({
		name: 'create_fixture',
		title: 'Create an example dataset',
		description: 'Creates an example dataset in a change set (fixture.write): a display name (one line, 1–200 characters) and value, the data itself as any JSON value (stored as indented JSON of at most 2 MiB). noun (optional) types it by a noun with a type: value is then checked against the noun by validate (not on write). The tool assigns the id; a Scenario refers to it with fixtures: [id] (write_semantic_nodes). Example data does not refer to other example data.',
		module: CORE_MODULE,
		operation: 'content.write',
		listing: 'fixture.write',
		readOnly: false,
		input: z.object({ changeSetId, name: fixtureName, value: fixtureValue, noun: fixtureNoun.optional() }).strict(),
		run: async (input, context, services) => services.fixtures().create(context.projectId, input.changeSetId, { name: input.name, value: input.value, ...(input.noun !== undefined ? { noun: input.noun } : {}) }, context.actor),
	}),
	tool({
		name: 'update_fixture',
		title: 'Change an example dataset',
		description: 'Changes the name, the value, the noun or several of them of an example dataset, keeping its id; what is left out stays, and noun: null removes the noun. Pass expectedRevision from list_fixtures or get_fixture; while it is conflicted in the change set it must be the revision of the target version (D230).',
		module: CORE_MODULE,
		operation: 'content.write',
		listing: 'fixture.write',
		readOnly: false,
		idempotent: true,
		input: z.object({ changeSetId, fixtureId, expectedRevision, name: fixtureName.optional(), value: fixtureValue, noun: fixtureNoun.nullable().optional() }).strict(),
		run: async (input, context, services) => services.fixtures().update(context.projectId, input.changeSetId, input.fixtureId, { expectedRevision: input.expectedRevision, name: input.name, value: input.value, ...(input.noun !== undefined ? { noun: input.noun } : {}) }, context.actor),
	}),
	tool({
		name: 'delete_fixture',
		title: 'Delete an example dataset (soft)',
		description: 'Marks an example dataset as deleted in a change set. It keeps its id and value and can be restored with restore_fixture; Scenarios that still name it get a warning (D58, D110). Pass expectedRevision from list_fixtures or get_fixture.',
		module: CORE_MODULE,
		operation: 'content.write',
		listing: 'fixture.write',
		readOnly: false,
		destructive: true,
		input: z.object({ changeSetId, fixtureId, expectedRevision }).strict(),
		run: async (input, context, services) => services.fixtures().remove(context.projectId, input.changeSetId, input.fixtureId, { expectedRevision: input.expectedRevision }, context.actor),
	}),
	tool({
		name: 'restore_fixture',
		title: 'Restore a deleted example dataset',
		description: 'Restores an example dataset deleted with delete_fixture. Pass expectedRevision from list_fixtures (includeDeleted: true) or get_fixture.',
		module: CORE_MODULE,
		operation: 'content.write',
		listing: 'fixture.write',
		readOnly: false,
		input: z.object({ changeSetId, fixtureId, expectedRevision }).strict(),
		run: async (input, context, services) => services.fixtures().restore(context.projectId, input.changeSetId, input.fixtureId, { expectedRevision: input.expectedRevision }, context.actor),
	}),
	// 主題（P1-09；24 §1「主題的寫入工具」：建立、修改、軟刪除，D63–D65）。寫入的列出條件是 `topic.write`（D122），讀取所有成員。
	tool({
		name: 'list_topics',
		title: 'List the topics',
		description: 'Lists the topics (rough ideas, 10 §2) in at without their summary and drafts: id, title, status (active or archived), deleted and the revision to pass as expectedRevision. Deleted ones are left out unless includeDeleted is true; status keeps only active or only archived ones.' + READ_AT,
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: readInput(listTopicsQuerySchema.shape),
		run: async (input, context, services) => services.topics().list(context.projectId, input.at, context.actor, { includeDeleted: input.includeDeleted === true, ...(input.status ? { status: input.status } : {}) }),
	}),
	tool({
		name: 'get_topic',
		title: 'Read one topic',
		description: 'Returns one topic with its whole content and revision (a deleted one too, with deleted: true), and derivedBy: the Stories, Features, Rules, Scenarios and Lifecycles that name it in derivedFrom. Open questions about a topic are Review threads anchored on it (D65), not part of the topic.' + READ_AT,
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: readInput({ topicId }),
		run: async (input, context, services) => services.topics().get(context.projectId, input.at, input.topicId, context.actor),
	}),
	tool({
		name: 'create_topic',
		title: 'Create a topic',
		description: [
			'Creates a topic in a change set (topic.write): a rough idea before it becomes semantic nodes (10 §2). title: a short name, one line; summary?: what problem it solves, for whom and roughly how; userStories?: draft "As a … I want … so that …" sentences as free text (not Story nodes yet); links?: https URLs of reference material; references?: IDs of Assets such as screenshots and hand drawings (upload_asset first); status?: active (default) or archived.',
			'The tool assigns the id. Semantic nodes created from the topic name it in derivedFrom (write_semantic_nodes, D63).',
			'Topics need no approval by default (D143): to keep a topic, or to split it over several change sets, merge a change set holding only the topic first and point the later change sets at it; a topic that exists only in a change set goes away with that change set if it is abandoned (D144, D132).',
		].join(' '),
		module: CORE_MODULE,
		operation: 'content.write',
		listing: 'topic.write',
		readOnly: false,
		input: z.object({ changeSetId, title: topicTitle, summary: topicSummary.optional(), userStories: topicUserStories.optional(), links: topicLinks.optional(), references: topicReferences.optional(), status: topicStatus.optional() }).strict(),
		run: async (input, context, services) => services.topics().create(context.projectId, input.changeSetId, { title: input.title, summary: input.summary, userStories: input.userStories, links: input.links, references: input.references, status: input.status }, context.actor),
	}),
	tool({
		name: 'update_topic',
		title: 'Change a topic',
		description: 'Changes a topic, keeping its id: what is left out stays, and null removes summary, userStories, links or references. Archive or reopen it with status: archived or active (10 §3). Pass expectedRevision from list_topics or get_topic; while it is conflicted in the change set it must be the revision of the target version (D230).',
		module: CORE_MODULE,
		operation: 'content.write',
		listing: 'topic.write',
		readOnly: false,
		idempotent: true,
		input: z.object({ changeSetId, topicId, expectedRevision: topicRevision, title: topicTitle.optional(), summary: topicSummary.nullable().optional(), userStories: topicUserStories.nullable().optional(), links: topicLinks.nullable().optional(), references: topicReferences.nullable().optional(), status: topicStatus.optional() }).strict(),
		run: async (input, context, services) => services.topics().update(context.projectId, input.changeSetId, input.topicId, { expectedRevision: input.expectedRevision, title: input.title, summary: input.summary, userStories: input.userStories, links: input.links, references: input.references, status: input.status }, context.actor),
	}),
	tool({
		name: 'delete_topic',
		title: 'Delete a topic (soft)',
		description: 'Marks a topic as deleted in a change set (not the same as archiving it). It keeps its id and content and can be restored with restore_topic; semantic nodes that still name it in derivedFrom get a warning (D58, D110). Pass expectedRevision from list_topics or get_topic.',
		module: CORE_MODULE,
		operation: 'content.write',
		listing: 'topic.write',
		readOnly: false,
		destructive: true,
		input: z.object({ changeSetId, topicId, expectedRevision: topicRevision }).strict(),
		run: async (input, context, services) => services.topics().remove(context.projectId, input.changeSetId, input.topicId, { expectedRevision: input.expectedRevision }, context.actor),
	}),
	tool({
		name: 'restore_topic',
		title: 'Restore a deleted topic',
		description: 'Restores a topic deleted with delete_topic. Pass expectedRevision from list_topics (includeDeleted: true) or get_topic.',
		module: CORE_MODULE,
		operation: 'content.write',
		listing: 'topic.write',
		readOnly: false,
		input: z.object({ changeSetId, topicId, expectedRevision: topicRevision }).strict(),
		run: async (input, context, services) => services.topics().restore(context.projectId, input.changeSetId, input.topicId, { expectedRevision: input.expectedRevision }, context.actor),
	}),
	tool({
		name: 'list_review_threads',
		title: 'List review threads',
		description: 'Lists the project\'s review threads (27 §2): id, anchor, state (open, ready, resolved, dismissed), blocking, the change set it belongs to (null when it was opened on a long-lived branch) and how many messages it has. Filter by states, changeSetId (threads of that change set: anchored on it or opened on its version; their blocking open or ready ones keep it from merging, D126), anchorKind with anchorId (node, topicId, changeSetId or resourceId; with node, anchorRow for the threads on a row of a Scenario\'s examples table) and blocking. Paged by cursor.',
		module: CORE_MODULE,
		operation: 'content.read',
		listing: 'everyone',
		readOnly: true,
		input: listReviewThreadsSchema,
		run: async (input, context, services) => services.reviews().list(context.projectId, context.actor, reviewListQuery(input)),
	}),
	tool({
		name: 'get_review_thread',
		title: 'Read one review thread',
		description: 'Returns a review thread with its messages in order (paged: pass nextCursor as cursor for more): comments, state changes and blocking changes. Each message records the version its author read (seen: the change set or branch, the commit, and whether the anchor was present, deleted or missing there with its digest, 27 §4, D73), so you can tell whether a message is about an older version than the one you are working on. It takes no at or changeSetId: a thread is not bound to a version (27 §1), and passing either is refused.',
		module: CORE_MODULE,
		operation: 'content.read',
		listing: 'everyone',
		readOnly: true,
		input: reviewMessagePageSchema.extend({ threadId }),
		run: async (input, context, services) => services.reviews().get(context.projectId, input.threadId, context.actor, { ...(input.cursor !== undefined ? { cursor: input.cursor } : {}), ...(input.limit !== undefined ? { limit: input.limit } : {}) }),
	}),
	tool({
		name: 'open_review_thread',
		title: 'Open a review thread',
		description: [
			'Opens a review thread with its first message (27 §2, §3). anchor is what it is about: { node } a semantic node (a Rule by its own ID, not its Feature, D321), { node, row } a row of a Scenario\'s examples table (D357; when the row is later removed the thread is archived like one on a deleted node), { topicId } a topic (open questions, D65), { changeSetId } a whole open change set, or { resourceId } any other resource such as an example dataset or an Asset.',
			'at is the version you read: { changeSetId } of the open change set you work in, or { branch } of a long-lived branch; the anchor must exist there (a deleted one counts, D58). Leave at out for a { changeSetId } anchor.',
			'With an Agent token the thread starts as a suggestion and blocking: true is refused (D126); later only someone who may finalize it can make it blocking (D288). With a personal token it blocks by default and blocking: false makes it only a suggestion. People resolve or dismiss threads in the Workbench or over the API; an Agent may mark them ready (mark_review_thread_ready) and take back a ready that an Agent marked (reopen_review_thread).',
		].join(' '),
		module: CORE_MODULE,
		operation: 'content.comment',
		listing: 'any-permission',
		readOnly: false,
		input: openReviewThreadSchema,
		run: async (input, context, services) => services.reviews().open(context.projectId, input, context.actor),
	}),
	tool({
		name: 'reply_review_thread',
		title: 'Reply to a review thread',
		description: 'Adds a message to an open or ready review thread. at is the version you read ({ changeSetId } or { branch }); for a thread anchored on a change set that is still open it may be left out. Resolved and dismissed threads take no more replies.',
		module: CORE_MODULE,
		operation: 'content.comment',
		listing: 'any-permission',
		readOnly: false,
		input: replyReviewThreadSchema.extend({ threadId }),
		run: async (input, context, services) => services.reviews().reply(context.projectId, input.threadId, { body: input.body, at: input.at, mentions: input.mentions }, context.actor),
	}),
	tool({
		name: 'mark_review_thread_ready',
		title: 'Mark a review thread ready',
		description: 'Marks an open review thread ready: you think it is addressed, for example after writing the fix into a change set; say where in body and pass at (the change set you wrote it in). A person accepts it (resolve) or not; a ready blocking thread still keeps its change set from merging until then (27 §3). Besides this, an Agent may only take back a ready that an Agent marked (reopen_review_thread, D288); resolving and dismissing are for people (27 §2).',
		module: CORE_MODULE,
		operation: 'content.comment',
		listing: 'any-permission',
		readOnly: false,
		input: reviewTransitionSchema.extend({ threadId }),
		run: async (input, context, services) => services.reviews().markReady(context.projectId, input.threadId, { body: input.body, at: input.at, mentions: input.mentions }, context.actor),
	}),
	tool({
		name: 'list_mention_targets',
		title: 'List members and roles to mention',
		description: 'Lists who a review message can mention (27 §5, D150): the project\'s current members (accountId, username, displayName) and its roles (roleId, name). Put them in mentions as { accountId } or { roleId } when you open, reply to, mark ready or reopen a thread; a role notifies every member holding it when the message is sent. Agents are not on the roster: mention the person who owns the Agent.',
		module: CORE_MODULE,
		operation: 'content.read',
		listing: 'everyone',
		readOnly: true,
		input: z.object({}).strict(),
		run: async (_input, context, services) => services.inbox().mentionTargets(context.projectId, context.actor),
	}),
	tool({
		name: 'list_inbox',
		title: 'Read the inbox',
		description: 'Lists the inbox of the person who owns this token in this project (27 §5, D150): every message that mentioned them, directly or through a role they held when it was sent, newest first, with its thread, whether it is read, and the unread count. An impact thread comes without its impact data (the affected nodes and the confirmation): read it with get_review_thread. Paged by cursor; unread: true lists only unread items. Reading does not mark anything read: the person marks items read in the Workbench.',
		module: CORE_MODULE,
		operation: 'content.read',
		listing: 'everyone',
		readOnly: true,
		input: inboxQuerySchema,
		run: async (input, context, services) => services.inbox().list(context.projectId, context.actor, input),
	}),
	tool({
		name: 'reopen_review_thread',
		title: 'Take a review thread back from ready to open',
		description: 'Moves a ready review thread back to open, with a note in body saying why (required): it is not addressed after all. An Agent may only take back a ready that an Agent marked; a ready a person marked stays until a person decides (D288). A blocking thread blocks its change set in both states.',
		module: CORE_MODULE,
		operation: 'content.comment',
		listing: 'any-permission',
		readOnly: false,
		input: replyReviewThreadSchema.extend({ threadId }),
		run: async (input, context, services) => services.reviews().reopen(context.projectId, input.threadId, { body: input.body, at: input.at, mentions: input.mentions }, context.actor),
	}),
	tool({
		name: 'get_impact_confirmations',
		title: 'Read the impact confirmations of a change set',
		description: 'Returns what the change set affects downstream and how far it is confirmed (27 §3.1): each affected node with its category, whether this change set changes it too (then it needs no confirmation, D149), and its status: unlisted (in no impact confirmation thread), pending (its thread is open), confirmed, or stale (its upstream changed again after the confirmation, D152). status is reported for changed nodes too: a node with changed: true needs no impact confirmation thread, so unlisted there means only that no thread lists it, and the merge does not check it (D149); listing it in a thread is optional. changed follows get_impact: an example row is its own node (D357), so a Scenario whose rows alone changed has changed: false. Also the impact confirmation threads (with the nodes later threads superseded, and for open ones the two lists a confirmation would record now: adjusted and unaffected, D151) and, per affected category, whether any member may finalize it (D149). lifecycles is the behavior difference of each Lifecycle this change set changes, the same as in get_impact (21 §5): extra information for whoever confirms, computed at read time and not stored in the threads. The merge needs every open impact thread confirmed, every affected node changed or confirmed, and a finalizer for every affected category.',
		module: CORE_MODULE,
		operation: 'changeset.read',
		listing: 'everyone',
		readOnly: true,
		input: z.object({ changeSetId }).strict(),
		run: async (input, context, services) => services.reviews().impactConfirmations(context.projectId, input.changeSetId, context.actor),
	}),
	tool({
		name: 'open_impact_thread',
		title: 'Open an impact confirmation thread',
		description: [
			'Opens an impact confirmation thread on an open change set for one affected category (27 §3.1, D148), so the people downstream know before the merge. The service lists, for that category, each affected node with the upstream nodes causing it that no confirmation still covers (a confirmation covers only the node × upstream pairs listed in its thread, D302; get_impact shows the impact, get_impact_confirmations shows what is covered), mentions the roles holding <category>.finalize, and adds your mentions (at most 50 of yours). A long list is split into several threads so each one can be archived; thread is the first and threads lists all of them. body says what changed upstream and why.',
			'The thread always blocks the merge until someone with <category>.finalize confirms it in the Workbench; it cannot be dismissed, and the result (adjusted or no impact) is decided from what this change set changes (D151). To adjust downstream content, write it into this same change set before the confirmation. If an upstream node changes again after the confirmation, the service opens a new thread by itself (D152).',
		].join(' '),
		module: CORE_MODULE,
		operation: 'content.comment',
		listing: 'any-permission',
		readOnly: false,
		input: openImpactThreadSchema.extend({ changeSetId }),
		run: async (input, context, services) => services.reviews().openImpact(context.projectId, input.changeSetId, { category: input.category, body: input.body, mentions: input.mentions }, context.actor),
	}),
	// 測試依據覆蓋（D425；24 §1「測試依據覆蓋的讀取工具」，D67 的聚焦讀取工具）：和 Workbench 的追溯矩陣同一份計算（`semantic-views.ts`、
	// `traceability-view.ts`；D84「同一份計算」），來源和交接一樣由呼叫端指定（`at`），從 Git 物件讀，所以權限照交接（`content.read`）。
	tool({
		name: 'get_coverage',
		title: 'Read the evidence coverage of the Rules',
		description: [
			'The evidence coverage of every Rule (11 §6, D264), the same computation as the traceability matrix in the Workbench and the coverage in get_spec_materials (D84), read from a source you name with at (D84, no default): { branch } a long-lived branch, the merged content, or { changeSetId } an open change set (its latest write). Read it after writing Rules to see which have no evidence yet.',
			'rows has one row per Rule that is not deleted (a Rule of a deleted Feature counts as deleted), ordered by Feature ID, then the Rule order (rank, then ID): rule { id, statement } (statement is the display text), feature { id, title }, status (covered, gap, or undecided: no evidence so far, but the claims behind an invariant anchor have no result yet, D499, so do not report it as a gap), checksPending or checksUnavailable (true when such claims are still running, or the check worker stopped on them; evidence may then be incomplete and strongestLevel may still rise; read again in a moment), strongestLevel (the strongest level among its evidence, absent on a gap, D451 (6); covered still means any evidence, D264), evidence (each piece with kind, level, claim and assumptions; kind scenario, decision_table, invariant_anchor, shape or accepted; shape is a Rule about the fields of a noun, with nounId and fields: structure when the noun declares them, examples when example data or example rows with a valid value give every one of them; level structure, examples, sampled, bounded or proved, from weakest to strongest; bounded means every valid input with at most a stated number of items in each list was checked, D306, D312, D496), scenarios (the Scenarios that demonstrate it, with their marks), lifecycle (its anchors with their state on the Lifecycle), marks (the decision table checker), boundaries (boundary coverage of its comparisons and declared ranges, information only, D328; leftOut counts the thresholds and the ends of declared formula ranges that are not in the totals and have no finding, because it is proved that no row can cover them, D538), normalization (its structured content, normalizationNotNeeded and the hint, D402), findings (uncovered boundaries with suggested example rows written by noun ID, empty invariant anchor scopes, the normalization hint) and exampleTargets (D455 (1), a report only: it changes neither covered nor the evidence and blocks nothing). A shape anchor is a target of kind shape (anchor, nounId, fields), passed when samples give every field and not_hit otherwise; example data counts too, so it can pass without scenarios. exampleTargets lists each claim target of the Rule, located by element ID and path in the Rule file: kind formula or predicate (its own, definition), threshold (a numeric comparison in them, definition and operator), decision_branch (a rule of its decision table, table and branch), guard (a guard of the table whose event the Rule has a condition anchor on, event, eventKey (the condition event\'s key, for display) and lifecycleId; one target per Lifecycle) or invariant_anchor (an invariant anchor linked to a Predicate, anchor, predicate, lifecycleId and display, the anchored place as the Lifecycle column shows it), with key where it has a name. A row hits what its evaluation actually reads: the branch that decides, not one with an equal output; a formula or Predicate whose value is read, not the side of an if that is not taken; a walked eventPath alone asserts nothing. A check asserts every target its computation goes through. When it agrees, all of them pass (passedVia on a formula or Predicate tells whether a row expected its value directly or only went through it upstream); when it disagrees, only the direct targets mismatch (the definition the row expects a value of with its own thresholds, the deciding branch, the guard, the invariant anchor with its Predicate) and the definitions upstream are inconclusive. Its result: passed, mismatch (any row disagrees: one passing row does not hide it), inconclusive (a related row disagrees, so whether this one is wrong cannot be told), not_evaluable (a row expects a value through it but it cannot be computed or the check did not finish, including the thresholds a computation stopped before), no_expected (rows hit it, none expects a value that goes through it), not_hit, unchecked (no row hit it, and a row the evaluation budget skipped could reach it) or unreachable (the decision table checker proves the branch never decides). scenarios lists the Scenarios involved: title is the Scenario\'s title, counts gives the number of rows by result (unchecked for skipped rows), rows up to 3 row IDs whose result is the target\'s. A threshold no row hits has boundaryFinding when the example.boundary_uncovered finding of the same path and target carries the suggested example rows (expectations left for you to fill). counts counts the targets by result; textOnly marks a Rule with no target, whose obligation is text the examples cannot check. get_semantic_node on a Scenario with examples reads the same boundaries for the Rules it reaches, with the suggested rows also carrying each noun\'s key and title. claims (17 §9.3, a report only, absent when the Rule has none) lists each claim about how the system runs as a target: id, key, title, checked, state while it has no result, conclusion (holds, fails, undecided), level (proved, or bounded: only within limits), vacuous and covered. Only a claim that holds and whose condition is met is covered; undecided and vacuous ones are not, and a vacuous one is not proved even when level says so.',
			'operations (D491 (2), a report only, not filtered by feature or paged) lists every operation that is not deleted: nodeId, key, file, counts, outcomes, one target per outcome (outcome ID, key, kind, source, path in the operation file, result, gap and scenarios as for exampleTargets), and incomplete: true when some of its outcome targets are unchecked because an evaluation budget ran out, so whether they are gaps is unknown (a check incomplete, D276). A row hits an outcome when its operation under test is this operation and the model computes this outcome, with or without an outcome column; when the row expects an outcome the environment decides (source: "environment") and the model computes another one, only the expected outcome is hit, and its result comes from the after columns: passed when the row fills at least one and all of them match, no_expected when it fills none (D578). Result: passed (the outcome column matches), mismatch (the expected and the computed outcome both mismatch), not_evaluable (the row expects it but the model cannot compute the outcome), no_expected (rows hit it without an outcome column), not_hit (no row) or unchecked. As for exampleTargets, every result except passed, unchecked and unreachable is a coverage gap (gap: true; D472 E, D492): handoff.blockingCoverageGaps with exampleTargets makes the gaps of the operations the handoff\'s Rules anchor on block, and lists each of those operations with incomplete as a check incomplete (coverage.outcome_targets_incomplete) in readiness.advisory. The Rule targets of the outcome anchors and effects stay in exampleTargets.',
			'Accepted evidence and Lifecycle waivers recorded as Decisions on review threads count the way they count in the handoff (D278, D391, D394). Coverage gaps do not block G2 (D90, not connected yet).',
			`feature keeps the Rules of one Feature (semantic.node_not_found when it is not one). summary counts the filtered rows (counted, covered, gaps, undecided when there are any, byLevel: the covered Rules by strongest level, shapeOnly when there are any: the covered Rules whose only evidence is a shape, declared rather than checked, normalization, exampleTargets: the targets by result and the Rules with textOnly, operationOutcomes: the operation outcome targets of the whole Workspace by result, with operations and gaps, the outcomes without a passing row, D492, claims when there are any: targets, covered, proved, bounded and unchecked), workspace the whole Workspace the same way, total the filtered rows before paging. Pages with offset and limit (default ${DEFAULT_TRACEABILITY_LIMIT}, at most ${MAX_TRACEABILITY_LIMIT}); nextOffset is the next page. checksPending is true when any filtered row, on this page or not, has claims still running. The response also has columns, features (the Features that have rows), source and gitCommit.`,
		].join(' '),
		module: CORE_MODULE,
		operation: 'content.read',
		listing: 'everyone',
		readOnly: true,
		input: traceabilitySchema,
		run: async (input, context, services) => {
			const { at, ...options } = input
			return services.semanticViews().traceability(context.projectId, context.actor, at, Object.fromEntries(Object.entries(options).filter(([, item]) => item !== undefined)))
		},
	}),
	// 取用規格材料（W-03h1、P1-16；24 §1 的 `get_spec_materials(at, scope, materials, detail, cursor, limit, contextId, gitCommit, uri)`，18 §2、
	// D78、D84、D458、D461）。舊名 `get_implementation_context` 不留別名，呼叫時拒絕、訊息指向新名（{@link RENAMED_MCP_TOOLS}）。來源由呼叫端
	// 指定（`at`），內容用 `uri` 按需讀取（同一個工具給 `uri`；這個伺服器沒有 MCP 的 resources）。
	tool({
		name: 'get_spec_materials',
		title: 'Read the spec materials of a scope',
		description: [
			'Version-pinned spec materials of a scope (18 §1, §2, D458) for whatever the work is: implementing, testing, reviewing or writing the spec. The scope is a Feature, Rule, Scenario or Lifecycle, read from a source you name with at (D84, no default): { branch } a long-lived branch, the merged content, or { changeSetId } an open change set, a preview marked unapproved (provenance.approval). Nothing is stored (D78): every call computes it from the source\'s current content. Nothing is handed over before every claim (proof or sample) in the scope has a result (D499), because readiness and the evidence depend on them: the call waits up to 40 seconds, then refuses with handoff.checks_pending and checksPending { remaining }; call again, the check goes on in the background. handoff.checks_unavailable means the check worker stopped on the claims listed in diagnostics; calling again tries them once more, and if they keep failing, simplify or remove them in a change set. Claims outside the scope never hold it up. affectedClaims (with readiness, absent when there are none; 17 §9.4) lists the claims about how the system runs that the operations of the Rules in scope affect, wherever they are written: rule, id, key, title, operations, checked, conclusion, level, limits, reasons and given, without the path; read the Rule for the rest. One outside the scope that has no result yet is listed with checked: false, and with a state only while it is being checked; the handoff does not start it or wait for it.',
			'materials (optional, D461) picks the kinds of material to return: rules, scenarios, lifecycles, definitions (the nouns and the formulas, Predicates and decision tables they depend on: the nouns and definitions fields), decisions, fixtures, readiness (with unresolved and normalization). Leave it out for all of them, the same as before; an empty list or an unknown kind is refused. Whatever you pick, the response has the header (contextId, scope, pinned, provenance, authority, assumptions), the scope node itself in items, references and stories; the fields of the kinds you did not pick are left out, and items keeps the scope node (with the Features a Lifecycle scope expands to, which always come back too) and the Rules and Scenarios you picked. A field derived from a kind you did not pick is still returned, but it goes stale on a change in its source only when you picked that source: a Rule\'s coverage and evidence come from Scenarios, a Lifecycle\'s anchors from Rules. Review threads and Decisions never make the result stale, whatever you pick (D281), though they can change coverage and evidence. For example, a review needs rules and scenarios; tests need scenarios, fixtures and lifecycles; before editing a Rule, definitions and decisions.',
			'Scope expansion (18 §2, D336, D389): a Feature brings its Rules, the Scenarios that demonstrate it or its Rules, and the Rules elsewhere that constrain it or its Rules (role constraint; their Features are listed in references only); a Rule brings the Scenarios that demonstrate it and the Rules that constrain it; a Scenario brings the Rules it demonstrates; a Lifecycle brings the Features of the Rules anchored to it, each expanded like a Feature scope (18 §2.1, D250), so items, coverage and readiness also cover the Rules of those Features that are not anchored on the Lifecycle (for example their coverage gaps); lifecycles[].anchors lists which Rules are anchored. items lists them in order, each with ref, kind, role, title, summary and uri; a Rule also has parent, coverage, strongestLevel (the strongest evidence level, absent on a gap, D451 (6)) and evidence (kind, level, claim and assumptions of each piece of evidence). references are nodes the scope points to but does not expand (ref, kind, title, uri, the relations that lead there): the Features of constraining Rules, Rules outside the scope, the Rules that hold an expanded definition, the Rules outside the scope anchored on a Lifecycle brought in (relation lifecycle.anchor, from that Lifecycle), and what the definition text of an expanded noun refers to (relation definition.ref, from that noun); stories are the motivating Stories (actor, goal, value); fixtures the example datasets the Scenarios use; decisions the Decisions recorded on the review threads anchored in the scope that count in the handoff, and the waivers of a decision table a dependency brings in from outside the scope (D76, D391, D394, D411; see readiness).',
			'Structured content (18 §2.1, D362, P1-25): lifecycles are the Lifecycles brought in whole, the ones a Rule in scope anchors on or names in a decision-table condition, a Scenario walks with eventPath or names in an examples state column, and a Lifecycle scope itself; each has ref, title, digest, the relations and nodes that lead there (from), status, anchors (per event or state, the Rules anchored on it and the anchor kind), assertions (key, necessary, status), diagnostics, the size of its enabled-events table and derived paths, and the fixed assumptions of the analysis. nouns and definitions are expanded transitively along dependencies: every noun, formula, Predicate and decision table that a node in scope references, with the definitions those depend on (only the definition, not the rest of the Rule that holds it, which is listed in references); a noun with definedBy brings the formula, Predicate or decision table that computes it, a { output } reference brings its decision table, and a set noun brings the enum noun of its of (D468). A noun has key, title, definition, type and jsonSchema; a definition has ref (the element ID), kind, key, holder (the Rule), text for a formula or Predicate, and dependencies (the refs of the definitions and nouns it uses). patterns on either lists the text patterns it holds, each with its structure (part) and examples made by the tool that match and that do not (matching, failing), D497; dataVersions.unicode on a definition, or on a Rule in items (its formulas, predicates, properties, effects and decision table together), is the version of the Unicode case folding it uses (D500). assumptions are the notes that apply to the whole context.',
			'normalization is the normalization coverage of the Rules in items (11 §6, D402): counted (Rules not marked normalizationNotNeeded), structured (those with a decision table, formula, Predicate or Lifecycle anchor), notNeeded and hints.',
			'authority states the rule for reading it (D261): structured content (decision tables, formulas, Predicates, Lifecycle anchors, examples tables) decides; statements and step text are a summary.',
			'readiness (01 §3, D276): blocking lists known contradictions (a decision table whose rules contradict under unique or deny-overrides, D392; an eventPath that cannot be walked; a guard that always or never holds on a complete table), dangling links (a target that is missing or deleted), the other validate errors in scope that a merge refuses anyway (kind validationError, D393: a reference to the wrong kind of node, content that breaks the schema; warnings do not block), and open blocking review threads; advisory lists unfinished content, checks that did not complete, Rules without evidence (coverage.no_evidence), known contradictions covered by a waiver in effect, a failed exploratory Lifecycle assertion (kind information), and a Rule whose statement has a number fragment nothing checks: no decision table, formula or Predicate, and not in the Predicate an invariant anchor links (D413; kind information, code rule.normalization_hint, D402). The diagnostics of the Lifecycles brought in count like those of the nodes in scope: a failed necessary assertion is a known contradiction and blocks. So do the known contradictions of a decision table or a formula that only a dependency brings in while the Rule that holds it stays outside the scope (D411, D423; for a formula, those at its own position, such as formula.result_out_of_range, and an out-of-range result of a formula that sampling a Predicate brought in this way reaches, reported at the Predicate, D314): they block, and the waive Decisions recorded on that Rule for the table or the formula count and are listed in decisions (one whose finding is on it, listed with inEffect false once it lapses; or one without a finding while it covers a contradiction of it, no longer listed once it does not); nothing else on that Rule is listed (its other diagnostics, including the rest of those of its Predicates and those of its properties, the table\'s unfinished content, its other threads and Decisions), except this: when a check of a decision table, a formula, a Predicate or an operation that only a dependency brings in did not complete, that is listed in advisory (kind checkIncomplete, at its own position, D579), so you see what is not known about a definition you build from. The handoff does not wait for every one of these checks: whether any input selects an outcome of such an operation (operation.selection_check_incomplete) is listed only once it was computed, so advisory can gain or lose an entry between two reads of the same content; blocking does not. Coverage gaps (kind coverageGap, 20 §2, D472) are advisory by default; the Workspace setting handoff.blockingCoverageGaps lists the kinds that block instead: testBasis moves Rules without evidence to blocking, and exampleTargets adds a blocking coverage.example_target entry for each formula or decision-table target that no examples row hits with a passing expected value (D455), and for each outcome of an operation the scope\'s Rules anchor on that no row tests with a passing outcome column (or, for an outcome the environment decides, with passing after columns; node is the operation, path /outcomes/<i>, D492, D578), plus an advisory coverage.outcome_targets_incomplete entry (kind checkIncomplete, path /outcomes) for each of those operations whose outcome targets an evaluation budget left unchecked. When the Workspace settings of the source cannot be read or are invalid, gaps are listed as advisory and advisory has a handoff.settings_unreadable entry (kind checkIncomplete) saying so (D483 (4)); you still get the materials, but which gaps should block is not known, so do not take an empty blocking as ready: a formal handoff is refused until the settings are fixed (D578). Each entry has kind, finding { code, path, node?, file? } and message: finding.node is the node the entry is on; an entry that is on no node, such as handoff.settings_unreadable, has file (the Workspace file, here workspace.json) instead of node and is never waived, since a waiver binds nodes (D483 (5)). unresolved lists the open threads (openThreads), the dangling links (danglingLinks) and those other validate errors (validation) in scope. In a preview of a change set, readiness also has base, the commit on the target branch the change set is synced to, and an entry that comes from a validate diagnostic or the coverage report and is already there on base carries preExisting: true, so this change set did not cause it (D459; matched like validate_change_set: level, code, file, path, node and target for a diagnostic, code, node, path and target for coverage, an operation outcome gap by its outcome ID rather than its position, never the message; as many as base has); the matching entries of unresolved danglingLinks and validation carry it too. Nothing moves between blocking and advisory for it, and open blocking threads are never marked. base is null when it cannot be read, and then nothing is marked; a long-lived branch has no base. Threads and the Decisions on them count when they were opened on long-lived content, belong to a merged change set whose merge the source contains (one merged into dev does not count on main until main has that merge, D394), or belong to the change set a preview reads; those of an abandoned change set or of another open one do not count and their Decisions are not listed (D387, D391). Waivers (11 §7.4, D278, D329): a known contradiction covered by a waive Decision that still has effect moves from blocking to advisory with waiver, the ref of that Decision in decisions. A Decision with a kind (waive, or accept_as_evidence, which gives a Rule accepted evidence) lists kind, binds (the nodes or example rows it bound, each with its digest then), finding (the contradiction it waives, if it names one) and inEffect; it stops having effect when the digest of any bound node changes, when the contradiction comes to involve a node it did not bind, or when the named contradiction no longer appears. Only people with the finalize permission record them, when resolving a review thread.',
			'pinned records gitCommit, the expanded node list, and one entry per node, per row of an examples table (holder: its Scenario, D357), per motivating Story, per example dataset, per Lifecycle brought in, and per expanded noun and definition (a formula, Predicate or decision table has holder: its Rule, and no revision): ref, kind, digest and revision. A change to any definition on a dependency chain makes the context stale (D362); a Lifecycle\'s digest covers its behaviour, so renaming a key or editing wording does not. contextId identifies this exact content (source, scope, node list and digests). Staleness (D281): pass the contextId you hold as contextId, or just keep using its cursor or uris; when the content differs now the response has stale { contextId }, and with gitCommit (the pinned.gitCommit you hold) stale.changes lists which digests changed and which nodes were added or removed. Changes to notes, derivedFrom or Rule order do not make it stale; the revision changes but the digest does not. With materials, pinned.nodes still lists every expanded node, but pinned.resources has only the scope node (and the Features of a Lifecycle scope), the Stories and what you picked (all of it when you pick readiness, which depends on everything in scope), and contextId also covers the list of materials: only what you picked and what always comes back makes it stale, so a change to the content of example data does not when you did not pick fixtures (referencing one more dataset changes a Scenario, which does when you picked scenarios), and stale.changes lists only those (D461, D478). Review threads, Decisions, coverage and readiness count the same whichever kinds you pick. Picking every kind pins the same as leaving materials out, under another contextId.',
			`Paging: the first call (at, scope) returns the whole header and the first items (limit, default ${DEFAULT_HANDOFF_LIMIT}, at most ${MAX_HANDOFF_LIMIT}); pass nextCursor as cursor with the same at, scope and materials for more items, which return only contextId, items, totalItems and nextCursor. If a page has stale, start again from the first page. detail full adds each item's content (data, statementText or stepsText, definitions, properties, replay, examples, diagnostics), the same as get_semantic_node, and on the first page the content of each Lifecycle and definition.`,
			'Read one node on demand: pass uri alone (from an item, reference, Story, fixture, Lifecycle, noun or definition); it remembers the materials it came with, and a node of a kind you did not pick is not in them (handoff.ref_not_in_context). The result has its content, its current digest, changed (whether it differs from the digest the uri carries) and stale as above. A Lifecycle\'s content is its key view (data), the check result (lifecycle) and lifecycleViews: the enabled-events table and the derived paths (derived from the model, not executed) with the fixed assumptions of the analysis. A formula or Predicate reads as its key view with its entry of definitions (text, dependencies, range, proof and sampling results); a decision table as data.decisionTable with analysis and its diagnostics.',
			'Not yet in the context: tags as a source (phase 6), the cross-model check of decision-table guards and gaps against the reachable states of the Lifecycles (P1-33, D263, D282), and optional modules.',
		].join(' '),
		module: CORE_MODULE,
		operation: 'content.read',
		listing: 'everyone',
		readOnly: true,
		input: handoffToolSchema.refine(value => value.uri !== undefined ? value.at === undefined && value.scope === undefined && value.materials === undefined && value.cursor === undefined && value.limit === undefined && value.detail === undefined && value.contextId === undefined : value.at !== undefined && value.scope !== undefined, { message: 'Give uri alone (gitCommit is allowed with it) to read one node, or at and scope (and materials if you want only some kinds) to read the materials.' }),
		run: async (input, context, services) => {
			const optional = <T extends object>(value: T) => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> }
			if (input.uri !== undefined) return services.handoff().read(context.projectId, context.actor, { uri: input.uri, ...optional({ gitCommit: input.gitCommit }) })
			return services.handoff().page(context.projectId, context.actor, { at: input.at!, scope: input.scope!, ...optional({ materials: input.materials, detail: input.detail, cursor: input.cursor, limit: input.limit, contextId: input.contextId, gitCommit: input.gitCommit }) })
		},
	}),
])

/**
 * 改了名、不留別名的工具（D461 第 (1) 點：`get_implementation_context` 改名為 `get_spec_materials`）：不列出，呼叫舊名時拒絕
 * （`tool.renamed`），訊息指向新名（`server.ts`）。
 */
export const RENAMED_MCP_TOOLS: Readonly<Record<string, string>> = Object.freeze({ get_implementation_context: 'get_spec_materials' })

export type ToolRefusal = Readonly<{ status: 'blocked'; code: string; message: string; diagnostics: readonly Readonly<{ code: string; path: string; message: string }>[] }>

/** 呼叫改了名的舊工具時的拒絕（{@link RENAMED_MCP_TOOLS}）。 */
export function renamedToolRefusal(name: string, renamedTo: string): ToolRefusal {
	return refusal('tool.renamed', `${name} was renamed to ${renamedTo} (D461) and the old name is gone; call ${renamedTo} instead, with the same arguments.`)
}

function refusal(code: string, message: string): ToolRefusal {
	return { status: 'blocked', code, message, diagnostics: [{ code, path: '/', message }] }
}

/**
 * 呼叫這個工具之前的拒絕：專案狀態不開放（29 §8）或模組沒有啟用（D46、D82）。權限不在這裡判斷，交給服務。
 */
export function toolCallRefusal(definition: McpTool, context: McpCallContext): ToolRefusal | undefined {
	const state = projectRefusal(context.state, definition.operation)
	if (state) return refusal(state.code, state.message)
	if (!isModuleEnabled({ modules: context.modules }, definition.module))
		return refusal('workspace.module_disabled', `${definition.name} belongs to the ${definition.module} module, which is not enabled on the project's default branch (D46). Enable it with a configuration change set; it takes effect once merged.`)
	return undefined
}

/** 這個請求要不要列出這個工具：呼叫不會先被拒絕，而且 token 有 `listing` 要的權限（D122）。 */
export function toolListed(definition: McpTool, context: McpCallContext): boolean {
	if (toolCallRefusal(definition, context)) return false
	const permissions = context.identity.permissions
	if (definition.listing === 'everyone') return true
	if (definition.listing === 'any-permission') return permissions.length > 0
	const anyWrite = permissions.some(key => key.endsWith('.write'))
	if (definition.listing === 'any-write') return anyWrite
	if (definition.listing === 'any-write-or-merge') return anyWrite || permissions.includes('changeset.merge')
	return (permissions as readonly string[]).includes(definition.listing)
}
