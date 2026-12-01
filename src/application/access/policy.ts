import { canonicalJsonStringify } from '../../domain/canonical-json'
import { projectRefusal, type ProjectOperation, type ProjectStateFlags, type ProjectStateRefusal } from '../../platform/projects/state'
import { inCatalogOrder, isHumanOnlyKey, writeKeyForKind, type PermissionKey } from './keys'
import type { MemberPrincipal, Principal } from './principal'

/**
 * The permission policy as data for the transitional `/api/*` routes (P0-17's MCP endpoint does not use it; the project
 * services decide there): each operation declares the
 * permission keys it needs (Clauses 01a11485-fa00-72da-bc46-98302a3c106e,
 * 01a11485-fa21-7b77-8ae5-1d7d0618e8a3, 01a11485-fa44-7b6a-99f8-de4e1e8edcfc,
 * 01a11bb1-b35a-7e69-bba5-978e3f47c4fa and 01a11485-fa66-7cde-a10f-b8b796d01469). A member may do
 * exactly what its keys allow: no key implies another, and an operation checks only its own keys
 * (Rule 01a11485-eaac-7523-998b-26123d7618df).
 *
 * - `requiredKeys`: the keys the operation needs; an operation that needs none is open to every member.
 * - `sessionOnly`: a Workbench cookie session only; bearer Tokens are refused.
 * - `system`: on the system credential allowlist (Clause 01a11c09-a3bb-7ad4-a889-d50b124d3679).
 * - `perResourceKeys`: the keys depend on the resources the request names, so the operation is
 *   authorized only with them (`authorizeLeaseAcquire`); authorized alone, it is refused.
 *
 * A `humanOnly` key (Clause 01a11c09-a26e-73bb-9a29-eed40aae37bd) takes effect only on its human
 * holder's cookie session (Rule 01a11c09-bec8-7dee-971a-4c10eaf83eef), so an operation needing one
 * is human-only and session-only without a flag of its own.
 */
export type OperationRule = Readonly<{
	requiredKeys: readonly PermissionKey[]
	sessionOnly?: boolean
	system?: boolean
	perResourceKeys?: boolean
}>

export const ACCESS_OPERATIONS = {
	// `workspace.read`: reads, Preview, Evidence, artifacts, Handoff readiness, the lease list.
	readPointResource: { requiredKeys: ['workspace.read'], system: true },
	listPointResources: { requiredKeys: ['workspace.read'], system: true },
	searchPointResources: { requiredKeys: ['workspace.read'], system: true },
	listEvidence: { requiredKeys: ['workspace.read'], system: true },
	readArtifact: { requiredKeys: ['workspace.read'], system: true },
	readAssetContent: { requiredKeys: ['workspace.read'], system: true },
	readPreview: { requiredKeys: ['workspace.read'], system: true },
	assessHandoffReadiness: { requiredKeys: ['workspace.read'] },
	listLeases: { requiredKeys: ['workspace.read'] },
	// Clause 01a11485-fa00-72da-bc46-98302a3c106e: `GET /api/events`, for members only (Rule 01a11485-f34a-7c7e-a69c-fba14914d62d).
	subscribeEvents: { requiredKeys: ['workspace.read'] },
	// Clause 01a11bb1-b3c2-7937-96fb-e139c5e566f5: the Product Kit file, its build state and findings need no Product Kit key.
	readProductKit: { requiredKeys: ['workspace.read'] },
	// Clause 01a18120-f903-7f8d-9b44-d581ab520c0d: the requirement coverage, `specdesk://requirements`.
	readRequirements: { requiredKeys: ['workspace.read'] },
	// Clause 01a19bb9-8f1f-7482-b6fd-f131a284178e: View thumbnails (read, list the states, request) need `workspace.read` and no other
	// key, and no system credential gains them (a capture is server-internal).
	readViewThumbnail: { requiredKeys: ['workspace.read'] },
	listViewThumbnails: { requiredKeys: ['workspace.read'] },
	requestViewThumbnails: { requiredKeys: ['workspace.read'] },
	// Clause 01a11485-fa00-72da-bc46-98302a3c106e: reading the Access presets on HTTP.
	readAccessPresets: { requiredKeys: ['workspace.read'] },
	// The Workbench's read-only view of the changes since a Git base: the list, one resource's semantic
	// diff and an Asset's base image need `workspace.read` and no other key (Feature 01a1ece7-8d4e-763c-8897-2c35ef129a4d).
	listChanges: { requiredKeys: ['workspace.read'] },
	readChangeDiff: { requiredKeys: ['workspace.read'] },
	readChangeBlob: { requiredKeys: ['workspace.read'] },
	// The session routes need no key, for cookie sessions only (Clause 01a11485-faa9-74fe-8e0a-068cd770ff1c).
	readSession: { requiredKeys: [], sessionOnly: true },
	endSession: { requiredKeys: [], sessionOnly: true },
	// Review actions (actor stamped). Authorship (and, for retract, engagement) is checked in the
	// domain service, not here (Rule 01a11544-5a05-7750-9268-fd666980dd2f).
	createReviewThread: { requiredKeys: ['reviews.write'] },
	appendReviewMessage: { requiredKeys: ['reviews.write'] },
	reanchorReviewThread: { requiredKeys: ['reviews.write'] },
	setReviewDisplayHint: { requiredKeys: ['reviews.write'] },
	editReviewMessage: { requiredKeys: ['reviews.write'] },
	retractReviewThread: { requiredKeys: ['reviews.write'] },
	submitReadyForReview: { requiredKeys: ['reviews.submit'] },
	reopenReviewThread: { requiredKeys: ['reviews.submit'] },
	promoteReviewToDecision: { requiredKeys: ['reviews.promote'] },
	// Clause 01a11485-fa21-7b77-8ae5-1d7d0618e8a3: another Decision from a promoted thread.
	createDecisionFromReview: { requiredKeys: ['reviews.promote'] },
	// Clauses 01a11485-fa44-7b6a-99f8-de4e1e8edcfc (defer, reopen) and the `decisions.decide` Clause of the Access Contract (decide, `humanOnly`).
	deferDecision: { requiredKeys: ['views.write'] },
	reopenDecision: { requiredKeys: ['views.write'] },
	decideDecision: { requiredKeys: ['decisions.decide'] },
	// Clause 01a11485-fa87-7cf8-8ec1-275793457228. 解決 Review 的路由和拒絕順序隨 Review 領域移出版控（D188）。
	resolveReviewThread: { requiredKeys: ['reviews.resolve'] },
	// Authoring, capture and Handoff export.
	createView: { requiredKeys: ['views.write'] },
	updateViewSpec: { requiredKeys: ['views.write'] },
	updateViewStructure: { requiredKeys: ['views.write'] },
	// Clause 01a11485-fa44-7b6a-99f8-de4e1e8edcfc: the delete operations need the kind's write key; an Agent may delete, but acknowledges a non-empty impact like anyone.
	deleteView: { requiredKeys: ['views.write'] },
	// Clause 01a11485-fa44-7b6a-99f8-de4e1e8edcfc: `update_view_metadata`（它的 MCP tool 和 HTTP 路由隨 View 領域移出版控，D188）。
	updateViewMetadata: { requiredKeys: ['views.write'] },
	updateWorkspaceSettings: { requiredKeys: ['settings.write'] },
	createLocale: { requiredKeys: ['locales.write'] },
	updateLocale: { requiredKeys: ['locales.write'] },
	createFlow: { requiredKeys: ['flows.write'] },
	updateFlow: { requiredKeys: ['flows.write'] },
	deleteFlow: { requiredKeys: ['flows.write'] },
	createAsset: { requiredKeys: ['assets.write'] },
	replaceAsset: { requiredKeys: ['assets.write'] },
	deleteAsset: { requiredKeys: ['assets.write'] },
	// Clause 01a11bb1-b35a-7e69-bba5-978e3f47c4fa. Each also needs the keys of what its change touches,
	// decided on the Product Kit file it replaces: see `productKitChangeKeys`.
	composeProductKit: { requiredKeys: ['product-kit.compose'] },
	updateProductKit: { requiredKeys: ['product-kit.write'] },
	updateComponentRegistry: { requiredKeys: ['product-kit.write'] },
	// Clause 01a11bb1-b35a-7e69-bba5-978e3f47c4fa: restarting the kit build (`restart_kit_build`) and reading its log.
	restartKitBuild: { requiredKeys: ['product-kit.write'] },
	readKitBuildLog: { requiredKeys: ['product-kit.source.read'] },
	// Clause 01a11bb1-b35a-7e69-bba5-978e3f47c4fa: the kit file Resources, list_kit_files, get_component_source and
	// compare_component_copies, and their Workbench mirrors.
	readKitSource: { requiredKeys: ['product-kit.source.read'] },
	captureFormalEvidence: { requiredKeys: ['evidence.capture'] },
	// Clause 01a172cc-e195-711b-bfa9-5de6c1c8ff87: formal UX Flow Evidence is captured like formal capture.
	captureFlowEvidence: { requiredKeys: ['evidence.capture'] },
	// Clause 01a17762-b85b-77d6-a399-e26843475501: replayable interaction Evidence takes the key of Flow Evidence.
	captureInteractionEvidence: { requiredKeys: ['evidence.capture'] },
	// Clause 01a17671-11bf-7711-887b-121a02602cf4: recording a Run Checks result, by a Workbench or an Agent（它的 tool 和路由隨證據移出版控，D188）。
	recordChecksRun: { requiredKeys: ['evidence.capture'] },
	// Clause 01a172cc-de18-79ea-a611-c8ea5a34e250: validating a Flow only reads it.
	validateFlow: { requiredKeys: ['workspace.read'] },
	// Run Checks' Product Kit part (Discussion #139 decision 7) in the Workbench, so Workbench sessions
	// only. It launches the capture browser, so it needs `evidence.capture` as formal capture does
	// (Clause 01a11485-fa44-7b6a-99f8-de4e1e8edcfc; owner ruling 1 of
	// https://github.com/DevilTea/uiux/discussions/139#discussioncomment-18945630). Its props and emits
	// check also needs `product-kit.source.read` (`readKitSource`)（執行它的 session 方法隨 Product Kit 移出版控，D188）。
	runProductKitChecks: { requiredKeys: ['evidence.capture'], sessionOnly: true },
	exportHandoff: { requiredKeys: ['handoff.export'] },
	// Acquiring needs each requested kind's write key (Rule 01a11c09-c125-752e-aa98-b4c063b2b7fb): see
	// `authorizeLeaseAcquire`. Releasing one's own leases needs no key.
	acquireLeases: { requiredKeys: [], perResourceKeys: true },
	releaseLeases: { requiredKeys: [] },
	forceReleaseLease: { requiredKeys: ['locks.force-release'] },
	// Served only on a loopback origin or an `https` configured origin (Rule 01a12500-b105-7773-822f-359d4dcbd1da);
	// the HTTP layer refuses every other origin before this rule runs (Clause 01a12500-a619-7fa5-b7f6-797adaf52f34).
	administerAccess: { requiredKeys: ['members.manage'], sessionOnly: true },
	// Clause 01a11485-fa66-7cde-a10f-b8b796d01469: `presets.manage` allows `update_access_presets`, on HTTP
	// only (Rule 01a11c09-cbea-7341-9d5a-01719e9c5d94). The key is `humanOnly`, so only a human member's
	// Workbench cookie session can use it.
	updateAccessPresets: { requiredKeys: ['presets.manage'] },
} as const satisfies Record<string, OperationRule>

export type AccessOperation = keyof typeof ACCESS_OPERATIONS

const READ: ProjectOperation = 'content.read'
const COMMENT: ProjectOperation = 'content.comment'
const WRITE: ProjectOperation = 'content.write'
const FINALIZE: ProjectOperation = 'thread.finalize'

/**
 * 每個過渡期操作對應的專案介面（29 §8，`src/platform/projects/state.ts`），`null` 是和專案狀態無關（自己的 session、
 * 放掉自己的租約）。專案狀態不開放時，操作在檢查權限之前就被拒絕（{@link projectStateRefusal}）：例如封存中的
 * 專案只能讀（29 §7）。P0-18 依 RFC 重建這些過渡期路由時一併重寫這張表（P0-17 起 MCP 不用這張表）。
 */
export const PROJECT_OPERATION_OF_ACCESS: Readonly<Record<AccessOperation, ProjectOperation | null>> = Object.freeze({
	readPointResource: READ,
	listPointResources: READ,
	searchPointResources: READ,
	listEvidence: READ,
	readArtifact: READ,
	readAssetContent: READ,
	readPreview: READ,
	assessHandoffReadiness: READ,
	listLeases: READ,
	subscribeEvents: READ,
	readProductKit: READ,
	readRequirements: READ,
	readViewThumbnail: READ,
	listViewThumbnails: READ,
	requestViewThumbnails: READ,
	readAccessPresets: READ,
	listChanges: READ,
	readChangeDiff: READ,
	readChangeBlob: READ,
	readSession: null,
	endSession: null,
	createReviewThread: COMMENT,
	appendReviewMessage: COMMENT,
	reanchorReviewThread: COMMENT,
	setReviewDisplayHint: COMMENT,
	editReviewMessage: COMMENT,
	retractReviewThread: COMMENT,
	submitReadyForReview: COMMENT,
	reopenReviewThread: COMMENT,
	promoteReviewToDecision: COMMENT,
	createDecisionFromReview: COMMENT,
	deferDecision: FINALIZE,
	reopenDecision: FINALIZE,
	decideDecision: FINALIZE,
	resolveReviewThread: FINALIZE,
	createView: WRITE,
	updateViewSpec: WRITE,
	updateViewStructure: WRITE,
	deleteView: WRITE,
	updateViewMetadata: WRITE,
	updateWorkspaceSettings: 'config.write',
	createLocale: WRITE,
	updateLocale: WRITE,
	createFlow: WRITE,
	updateFlow: WRITE,
	deleteFlow: WRITE,
	createAsset: WRITE,
	replaceAsset: WRITE,
	deleteAsset: WRITE,
	composeProductKit: WRITE,
	updateProductKit: WRITE,
	updateComponentRegistry: WRITE,
	restartKitBuild: WRITE,
	readKitBuildLog: READ,
	readKitSource: READ,
	captureFormalEvidence: WRITE,
	captureFlowEvidence: WRITE,
	captureInteractionEvidence: WRITE,
	recordChecksRun: WRITE,
	validateFlow: READ,
	runProductKitChecks: WRITE,
	// 產生交接資料只是讀取：封存中的專案 token 仍然能讀，例如拿來產生交接資料（29 §7）。
	exportHandoff: READ,
	acquireLeases: WRITE,
	releaseLeases: null,
	forceReleaseLease: WRITE,
	// 名冊管理（成員和 token）依每個路由是增加還是縮減存取分別檢查（D197，`src/server/access/admin-http.ts`）。
	administerAccess: null,
	updateAccessPresets: WRITE,
} satisfies Record<AccessOperation, ProjectOperation | null>)

/**
 * 專案目前的狀態不開放這個操作時回傳拒絕（`project.archived` 等）；`state` 是 undefined（專案不存在或已刪除）時
 * 一律回 `project.not_found`，和狀態無關的操作除外。
 */
export function projectStateRefusal(operation: AccessOperation, state: ProjectStateFlags | undefined): ProjectStateRefusal | undefined {
	const projectOperation = Object.hasOwn(PROJECT_OPERATION_OF_ACCESS, operation) ? PROJECT_OPERATION_OF_ACCESS[operation] : 'content.write'
	if (projectOperation === null) return undefined
	if (!state) return { code: 'project.not_found', operation: projectOperation, message: 'The project does not exist or was deleted.' }
	return projectRefusal(state, projectOperation)
}

/**
 * Clause 01a11485-f9bd-78a3-a1d0-1b4f64e9883e: a permission refusal names the keys the request
 * lacks. A system credential lacks every key the operation needs; a refusal for the credential
 * type alone (a session-only operation over a bearer Token) lacks none.
 */
export type ScopeDenied = Readonly<{
	code: 'auth.scope_denied'
	requiredKeys: readonly PermissionKey[]
	message: string
}>

/**
 * The keys that take effect for this request: a system credential holds none (Clause
 * 01a114ec-ea96-764e-876b-464e3319b3db), and a `humanOnly` key counts only on a human member's
 * cookie session (Rule 01a11c09-bec8-7dee-971a-4c10eaf83eef).
 */
export function effectiveKeys(principal: Principal): readonly PermissionKey[] {
	// 系統憑證和還不是名冊成員的平台帳號（P0-05 的過渡做法）都沒有任何 key。專案的 token（P0-07，Agent token 和個人
	// token 都一樣）不是 cookie session，所以也不帶 humanOnly 的過渡期 key：過渡期的名冊管理、Access presets 和強制放掉
	// 租約只給 Workbench 的人。帶專案管理的個人 token 改用專案的 API（`/api/projects/:slug/*`）。
	if (principal.type !== 'member') return []
	if (principal.kind === 'human' && principal.credential === 'session') return principal.keys
	return principal.keys.filter(key => !isHumanOnlyKey(key))
}

function list(keys: readonly string[]): string {
	return keys.map(key => `\`${key}\``).join(', ')
}

function missingKeysMessage(principal: MemberPrincipal, operation: string, missing: readonly PermissionKey[]): string {
	const plural = missing.length > 1
	const parts = [`${operation} requires the permission key${plural ? 's' : ''} ${list(missing)}; ${principal.nickname} lacks ${plural ? 'them' : 'it'}.`]
	const humanOnly = missing.filter(isHumanOnlyKey)
	if (humanOnly.length > 0) {
		if (principal.kind === 'agent')
			parts.push(`${list(humanOnly)} ${humanOnly.length > 1 ? 'are' : 'is'} humanOnly: an Agent never holds ${humanOnly.length > 1 ? 'them' : 'it'}.`)
		else if (principal.credential !== 'session' && humanOnly.some(key => principal.keys.includes(key)))
			parts.push(`${list(humanOnly)} ${humanOnly.length > 1 ? 'are' : 'is'} humanOnly and takes effect only on a signed-in Workbench session; a bearer Token acts without ${humanOnly.length > 1 ? 'them' : 'it'}.`)
	}
	return parts.join(' ')
}

/**
 * Returns `undefined` when the principal may perform the operation, otherwise the
 * `auth.scope_denied` refusal. `additionalKeys` are keys this request needs beyond the
 * operation's own, such as the keys a Product Kit change touches.
 */
export function authorizeOperation(principal: Principal, operation: AccessOperation, additionalKeys: readonly PermissionKey[] = []): ScopeDenied | undefined {
	// Fail closed: an operation outside the policy data, or a per-resource operation named without
	// the keys of its resources, is refused rather than allowed by an empty key list.
	const rule: OperationRule | undefined = Object.hasOwn(ACCESS_OPERATIONS, operation) ? ACCESS_OPERATIONS[operation] : undefined
	if (!rule) return refuse(`${String(operation)} is not a known operation, so it is refused.`)
	if (rule.perResourceKeys && additionalKeys.length === 0) return refuse(`${operation} is authorized for the resources it names; a request naming none is refused.`)
	const needed = inCatalogOrder([...rule.requiredKeys, ...additionalKeys])
	if (principal.type === 'system') {
		return rule.system && additionalKeys.length === 0
			? undefined
			: { code: 'auth.scope_denied', requiredKeys: needed, message: `${operation} is not available to the internal ${principal.id} credential.` }
	}
	const held = new Set(effectiveKeys(principal))
	const missing = needed.filter(key => !held.has(key))
	if (missing.length > 0) {
		if (principal.type === 'account')
			return { code: 'auth.scope_denied', requiredKeys: missing, message: `${operation} requires the permission key${missing.length > 1 ? 's' : ''} ${list(missing)}. The platform account ${principal.account.username} is signed in but is not a member of this project; a project administrator adds it to the project's members.` }
		return { code: 'auth.scope_denied', requiredKeys: missing, message: missingKeysMessage(principal, operation, missing) }
	}
	if (rule.sessionOnly && principal.credential !== 'session')
		return { code: 'auth.scope_denied', requiredKeys: [], message: `${operation} requires a signed-in Workbench session; bearer tokens cannot perform it.` }
	return undefined
}

function refuse(message: string): ScopeDenied {
	return { code: 'auth.scope_denied', requiredKeys: [], message }
}

/**
 * Rule 01a11c09-c125-752e-aa98-b4c063b2b7fb: acquiring needs the write key of each requested
 * resource's kind. No kind, or a kind with no write key, is refused.
 */
export function authorizeLeaseAcquire(principal: Principal, kinds: readonly string[]): ScopeDenied | undefined {
	const keys: PermissionKey[] = []
	for (const kind of kinds) {
		const writeKey = writeKeyForKind(kind)
		if (!writeKey) return refuse(`acquireLeases needs the write key of each requested kind, and ${kind} has none.`)
		keys.push(writeKey)
	}
	return authorizeOperation(principal, 'acquireLeases', keys)
}

/** The Product Kit members whose change needs `product-kit.write` besides Adapter configuration. */
const PRODUCT_KIT_WRITE_MEMBERS = ['styles', 'themes', 'components', 'widgets'] as const

/**
 * Clause 01a11bb1-b35a-7e69-bba5-978e3f47c4fa: the keys a change of the
 * Product Kit file needs, by what it changes between the file a write replaces (`current`) and the
 * file it writes (`next`). Changing `designSystems` or the Adapter specifiers or their order needs
 * `product-kit.compose`; changing an Adapter's `config`, `styles`, `themes`, `components` or
 * `widgets` needs `product-kit.write`. An Adapter's `config` is compared with that of the entry
 * holding the same specifier at the same occurrence in `current`, so a composition that keeps an
 * entry's configuration changes none; an added entry with a `config` changes one. Members are
 * compared as canonical JSON, and a missing or malformed member is compared as it is, so any
 * difference counts as a change and the check fails closed.
 */
export function productKitChangeKeys(current: unknown, next: unknown): readonly PermissionKey[] {
	const record = (value: unknown): Readonly<Record<string, unknown>> => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
	const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right)
	const before = record(current)
	const after = record(next)
	const entries = (value: unknown) => Array.isArray(value) ? value.map(entry => record(entry)) : undefined
	const beforeAdapters = entries(before.adapters)
	const afterAdapters = entries(after.adapters)
	const keys: PermissionKey[] = []

	const specifiers = (list: readonly Readonly<Record<string, unknown>>[] | undefined) => list?.map(entry => entry.moduleSpecifier)
	if (!same(before.designSystems, after.designSystems) || !Array.isArray(before.adapters) || !Array.isArray(after.adapters)
		|| !same(specifiers(beforeAdapters), specifiers(afterAdapters)))
		keys.push('product-kit.compose')

	let configChanged = !beforeAdapters || !afterAdapters
	if (beforeAdapters && afterAdapters) {
		const configs = new Map<string, unknown[]>()
		for (const entry of beforeAdapters) {
			const specifier = canonicalJsonStringify(entry.moduleSpecifier)
			configs.set(specifier, [...(configs.get(specifier) ?? []), entry.config])
		}
		const seen = new Map<string, number>()
		for (const entry of afterAdapters) {
			const specifier = canonicalJsonStringify(entry.moduleSpecifier)
			const occurrence = seen.get(specifier) ?? 0
			seen.set(specifier, occurrence + 1)
			const previous = configs.get(specifier)
			if (previous !== undefined && occurrence < previous.length ? !same(previous[occurrence], entry.config) : entry.config !== undefined)
				configChanged = true
		}
	}
	if (configChanged || PRODUCT_KIT_WRITE_MEMBERS.some(member => !same(before[member], after[member])))
		keys.push('product-kit.write')
	return inCatalogOrder(keys)
}
