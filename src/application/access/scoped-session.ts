import type { Diagnostic } from '../../domain/validation'
import type { PointResourceKind } from '../dto/point-resources'
import type { PointResourceRead, WorkspaceApplicationSession } from '../services/workspace-session'
import type { AccessPresetsAuthoringResult, AccessPresetsRead, UpdateAccessPresetsCommand } from '../services/access-presets-authoring'
import { writeKeyForKind, type PermissionKey } from './keys'
import {
	LOCKABLE_KINDS,
	MAX_ACQUIRE_RESOURCES,
	isValidLeaseAddress,
	publicLease,
	type LeaseAddress,
	type LeaseHolder,
	type LeaseManager,
	type LockableKind,
	type PublicLease,
} from './leases'
import {
	ACCESS_OPERATIONS,
	authorizeLeaseAcquire,
	authorizeOperation,
	effectiveKeys,
	projectStateRefusal,
	type AccessOperation,
	type ScopeDenied,
} from './policy'
import type { Principal } from './principal'
import { ProjectStateError, type ProjectStateFlags, type ProjectStateRefusalCode } from '../../platform/projects/state'

/**
 * The principal-scoped facade over the selected-Workspace application session. The transitional `/api/*` routes
 * build one per request (P0-17's MCP endpoint calls the project services instead) from the authenticated principal; it authorizes
 * against the permission keys and checks or takes agent edit leases before every domain write
 * (accepted identity decisions 5, 6, 7 and 11).
 *
 * View、Flow、Review、Locale、Asset、Product Kit、證據和交接匯出的操作隨後續階段的程式碼移出版控
 * （D188）；Review 寫入時由伺服器蓋上 actor 和時間的機制也跟著移出。
 *
 * P0-06：給了專案的狀態（`project`）時，每個操作先依專案狀態（29 §8）判斷開不開放，再檢查權限：例如封存中的
 * 專案只能讀（`project.archived`）。
 */
export type AccessTransport = 'http' | 'mcp'

export type AccessRefusal = Readonly<{
	status: 'blocked'
	key: string
	/** `auth.scope_denied`，或專案狀態不開放這個操作時的 `project.*`（P0-06）。 */
	code: 'auth.scope_denied' | ProjectStateRefusalCode
	/** The permission keys the request lacks (Clause 01a11485-f9bd-78a3-a1d0-1b4f64e9883e). */
	requiredKeys: readonly string[]
	message: string
	diagnostics: readonly Diagnostic[]
}>

export type LockedRefusal = Readonly<{
	status: 'locked'
	key: string
	code: 'resource.locked'
	message: string
	lock: PublicLease
}>

/** Non-fatal diagnostics. */
export type AccessWarnings = Readonly<{ warnings?: readonly Diagnostic[] }>

export type Scoped<R> = (R & AccessWarnings) | AccessRefusal | LockedRefusal

export type AcquireLeasesOutcome =
	| Readonly<{ status: 'acquired'; leases: readonly Readonly<{ kind: LockableKind; key: string; expiresAt: string }>[] }>
	| Readonly<{ status: 'locked'; code: 'resource.locked'; message: string; locks: readonly PublicLease[] }>
	| Readonly<{ status: 'invalid'; code: 'lease.invalid_resources'; message: string; diagnostics: readonly Diagnostic[] }>
	| AccessRefusal

export type ReleaseLeasesOutcome =
	| Readonly<{ status: 'released'; released: readonly Readonly<{ kind: LockableKind; key: string }>[] }>
	| Readonly<{ status: 'invalid'; code: 'lease.invalid_resources'; message: string; diagnostics: readonly Diagnostic[] }>
	| AccessRefusal

export type ForceReleaseOutcome =
	| Readonly<{ status: 'released'; lease: PublicLease }>
	| Readonly<{ status: 'not_found'; kind: string; key: string }>
	| Readonly<{ status: 'invalid'; code: 'lease.invalid_resources'; message: string; diagnostics: readonly Diagnostic[] }>
	| AccessRefusal

export interface ScopedWorkspaceSession {
	readonly principal: Principal
	readonly transport: AccessTransport
	/** Throws {@link AccessDeniedError} if the principal cannot perform the operation. */
	assert(operation: AccessOperation): void
	/**
	 * 在寫入閘門裡執行 `run`（P0-06）：重新檢查專案狀態和成員資格，不通過時回傳拒絕。給不經過 `write` 的改變
	 * （例如 MCP 的租約）使用。
	 */
	guard<T>(operation: AccessOperation, key: string, run: () => T | Promise<T>, rosterKeys?: readonly PermissionKey[]): Promise<T | AccessRefusal>
	authorize(operation: AccessOperation): ScopeDenied | ProjectStateDenied | undefined
	readPointResource(kind: PointResourceKind, key: string): Promise<PointResourceRead | undefined>
	/** The Access presets resource; `workspace.read` only, HTTP only (Rule 01a11c09-cbea-7341-9d5a-01719e9c5d94). */
	readAccessPresets(): Promise<AccessPresetsRead | undefined>
	/**
	 * `update_access_presets` (Clause 01a11c09-a50e-7531-b16e-74ba685c6bad): needs `presets.manage`, a
	 * `humanOnly` key, so only a human member's Workbench session; takes no lease (no Agent writes it).
	 */
	updateAccessPresets(command: UpdateAccessPresetsCommand): Promise<Scoped<AccessPresetsAuthoringResult>>
	acquireLeases(input: unknown): AcquireLeasesOutcome
	/** With no `resources`, an Agent releases every lease it holds. */
	releaseLeases(input: unknown): Promise<ReleaseLeasesOutcome>
	listLeases(): readonly PublicLease[]
	forceReleaseLease(address: unknown): ForceReleaseOutcome
}

/** 專案狀態不開放這個操作（P0-06）：沒有缺少的權限 key。寫入前最後一刻發現已經不是成員時是 `auth.scope_denied`。 */
export type ProjectStateDenied = Readonly<{ code: ProjectStateRefusalCode | 'auth.scope_denied'; requiredKeys: readonly string[]; message: string }>

/**
 * 寫入前最後一刻的檢查（P0-06，`src/server/projects/write-gate.ts`）：在專案的寫入閘門裡重新讀專案狀態和成員資格，
 * 通過才執行 `run`。封存之後就不會有寫入落地，即使請求在封存之前就開始了。P0-07：`rosterKeys` 是這次寫入需要的名冊 key，
 * 閘門換成專案權限、用當下的權限再檢查一次。
 */
export type ScopedWriteGuard = <T>(operation: AccessOperation, run: () => Promise<T>, rosterKeys: readonly PermissionKey[]) => Promise<Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; refusal: Readonly<{ code: ProjectStateRefusalCode | 'auth.scope_denied'; message: string; requiredKeys?: readonly string[] }> }>>

export class AccessDeniedError extends Error {
	readonly refusal: ScopeDenied
	constructor(refusal: ScopeDenied) {
		super(refusal.message)
		this.name = 'AccessDeniedError'
		this.refusal = refusal
	}
}

export type ScopedSessionOptions = Readonly<{
	transport: AccessTransport
	leases: LeaseManager
	now?: () => Date
	/**
	 * 請求的專案目前的狀態（P0-06）；`null` 是專案不存在或已刪除。沒有給時不檢查專案狀態（沒有平台資料庫的
	 * 測試）。
	 */
	project?: ProjectStateFlags | null
	/** 寫入前最後一刻的檢查；沒有給時不檢查（沒有平台資料庫的測試）。 */
	writeGuard?: ScopedWriteGuard
}>

const SUCCESS = new Set(['created', 'updated', 'deleted'])

export function lockedMessage(lease: PublicLease): string {
	return `${lease.kind} ${lease.key} is locked by ${lease.holder.nickname} until ${lease.expiresAt}.`
}

export function refusalFromScope(key: string, denied: ScopeDenied | ProjectStateDenied): AccessRefusal {
	return {
		status: 'blocked',
		key,
		code: denied.code,
		requiredKeys: denied.requiredKeys,
		message: denied.message,
		diagnostics: [{ code: denied.code, path: '/', message: denied.message }],
	}
}

export function createScopedWorkspaceSession(
	app: WorkspaceApplicationSession,
	principal: Principal,
	options: ScopedSessionOptions,
): ScopedWorkspaceSession {
	const { transport, leases } = options
	const holder: LeaseHolder | undefined = principal.type === 'member'
		? { memberId: principal.memberId, nickname: principal.nickname, kind: principal.kind }
		: undefined

	/** 專案狀態不開放這個操作時的拒絕；沒有給專案狀態時不檢查。 */
	function stateDenied(operation: AccessOperation): ProjectStateDenied | undefined {
		if (options.project === undefined) return undefined
		const refusal = projectStateRefusal(operation, options.project ?? undefined)
		return refusal ? { code: refusal.code, requiredKeys: [], message: refusal.message } : undefined
	}

	function denied(operation: AccessOperation): ScopeDenied | ProjectStateDenied | undefined {
		return stateDenied(operation) ?? authorizeOperation(principal, operation)
	}

	function assert(operation: AccessOperation): void {
		const state = options.project === undefined ? undefined : projectStateRefusal(operation, options.project ?? undefined)
		if (state) throw new ProjectStateError(state)
		const refusal = authorizeOperation(principal, operation)
		if (refusal) throw new AccessDeniedError(refusal)
	}

	function withWarnings<R extends object>(result: R, warnings: readonly Diagnostic[]): R & AccessWarnings {
		return warnings.length > 0 ? { ...result, warnings } : result
	}

	/** Authorize, check or reserve the lease, run the domain write, then keep or drop the reservation. */
	async function write<R extends { status: string; key: string }>(
		operation: AccessOperation,
		key: string,
		target: LeaseAddress | undefined,
		run: () => Promise<R>,
		warnings: readonly Diagnostic[] = [],
	): Promise<Scoped<R>> {
		const refusal = denied(operation)
		if (refusal) return refusalFromScope(key, refusal)
		let ticket: { commit(): void; abort(): void; rekey(key: string): void } | undefined
		if (target && holder) {
			// An Agent's write takes the lease only when the Agent holds the kind's write key.
			const writeKey = writeKeyForKind(target.kind)
			const autoAcquire = holder.kind === 'agent' && writeKey !== undefined && effectiveKeys(principal).includes(writeKey)
			const begun = leases.beginWrite(target, holder, { autoAcquire })
			if (begun.status === 'locked') {
				const lock = publicLease(begun.lease)
				return { status: 'locked', key: target.key, code: 'resource.locked', message: lockedMessage(lock), lock }
			}
			ticket = begun.ticket
		}
		let result: R
		try {
			const guarded = options.writeGuard ? await options.writeGuard(operation, run, ACCESS_OPERATIONS[operation].requiredKeys) : { ok: true as const, value: await run() }
			if (!guarded.ok) {
				ticket?.abort()
				return refusalFromScope(key, { code: guarded.refusal.code, requiredKeys: guarded.refusal.requiredKeys ?? [], message: guarded.refusal.message })
			}
			result = guarded.value
		}
		catch (error) {
			ticket?.abort()
			throw error
		}
		if (SUCCESS.has(result.status)) {
			if (target && result.key !== target.key && target.kind !== 'workspace') ticket?.rekey(result.key)
			ticket?.commit()
			// A deleted resource has nothing left to lease: the Agent's reservation ends with it.
			if (result.status === 'deleted' && target && holder) leases.release(holder, [target])
		}
		else {
			ticket?.abort()
		}
		return withWarnings(result, warnings)
	}

	function parseAddresses(input: unknown, required: boolean): { ok: true; addresses: LeaseAddress[] | undefined } | { ok: false; diagnostics: Diagnostic[] } {
		const resources = typeof input === 'object' && input !== null ? (input as Record<string, unknown>).resources : undefined
		if (resources === undefined && !required) return { ok: true, addresses: undefined }
		if (!Array.isArray(resources) || resources.length < 1 || resources.length > MAX_ACQUIRE_RESOURCES)
			return { ok: false, diagnostics: [{ code: 'lease.invalid_resources', path: '/resources', message: `resources must list 1 to ${MAX_ACQUIRE_RESOURCES} { kind, key } entries.` }] }
		const diagnostics: Diagnostic[] = []
		resources.forEach((entry, index) => {
			if (!isValidLeaseAddress(entry))
				diagnostics.push({ code: 'lease.invalid_resources', path: `/resources/${index}`, message: 'Each resource must be { kind: view | flow | locale | asset | workspace | product-kit, key }; the workspace key is "workspace" and the product-kit key "product-kit". Review threads are never locked.' })
		})
		if (diagnostics.length > 0) return { ok: false, diagnostics }
		const seen = new Map<string, LeaseAddress>()
		for (const entry of resources as LeaseAddress[]) seen.set(`${entry.kind}\u0000${entry.key}`, { kind: entry.kind, key: entry.key })
		return { ok: true, addresses: [...seen.values()] }
	}

	const invalidLeases = (diagnostics: Diagnostic[]) => ({ status: 'invalid' as const, code: 'lease.invalid_resources' as const, message: 'The lease resources are invalid.', diagnostics })

	return {
		principal,
		transport,
		assert,
		authorize: operation => denied(operation),
		async guard(operation, key, run, rosterKeys) {
			if (!options.writeGuard) return run()
			const guarded = await options.writeGuard(operation, async () => run(), rosterKeys ?? ACCESS_OPERATIONS[operation].requiredKeys)
			return guarded.ok ? guarded.value : refusalFromScope(key, { code: guarded.refusal.code, requiredKeys: guarded.refusal.requiredKeys ?? [], message: guarded.refusal.message })
		},

		async readPointResource(kind, key) { assert('readPointResource'); return app.readPointResource(kind, key) },
		async readAccessPresets() { assert('readAccessPresets'); return app.readAccessPresets() },
		updateAccessPresets: command => write('updateAccessPresets', 'access-presets', undefined, () => app.updateAccessPresets(command)),

		acquireLeases(input) {
			const state = stateDenied('acquireLeases')
			if (state) return refusalFromScope('locks', state)
			if (!holder) return refusalFromScope('locks', authorizeLeaseAcquire(principal, LOCKABLE_KINDS)!)
			const parsed = parseAddresses(input, true)
			if (!parsed.ok) {
				// A member that may lease no kind at all is refused before its input is examined.
				if (LOCKABLE_KINDS.every(kind => authorizeLeaseAcquire(principal, [kind]) !== undefined))
					return refusalFromScope('locks', authorizeLeaseAcquire(principal, LOCKABLE_KINDS)!)
				return invalidLeases(parsed.diagnostics)
			}
			const denied = authorizeLeaseAcquire(principal, parsed.addresses!.map(address => address.kind))
			if (denied) return refusalFromScope('locks', denied)
			const outcome = leases.acquire(parsed.addresses!, holder)
			if (outcome.status === 'locked') {
				const locks = outcome.conflicts.map(publicLease)
				return { status: 'locked', code: 'resource.locked', message: locks.map(lockedMessage).join(' '), locks }
			}
			return { status: 'acquired', leases: outcome.leases.map(lease => ({ kind: lease.kind, key: lease.key, expiresAt: lease.expiresAt })) }
		},
		async releaseLeases(input) {
			const refusal = authorizeOperation(principal, 'releaseLeases')
			if (refusal || !holder) return refusalFromScope('locks', refusal ?? authorizeOperation(principal, 'releaseLeases')!)
			const parsed = parseAddresses(input, false)
			if (!parsed.ok) return invalidLeases(parsed.diagnostics)
			const released = leases.release(holder, parsed.addresses)
			return { status: 'released', released: released.map(lease => ({ kind: lease.kind, key: lease.key })) }
		},
		listLeases() {
			assert('listLeases')
			return leases.list().map(publicLease)
		},
		forceReleaseLease(address) {
			const refusal = denied('forceReleaseLease')
			if (refusal) return refusalFromScope('locks', refusal)
			if (!isValidLeaseAddress(address))
				return invalidLeases([{ code: 'lease.invalid_resources', path: '/', message: 'Lease address must be { kind: view | flow | locale | asset | workspace | product-kit, key }.' }])
			const released = leases.forceRelease(address)
			return released ? { status: 'released', lease: publicLease(released) } : { status: 'not_found', kind: address.kind, key: address.key }
		},
	}
}
