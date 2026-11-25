import type { PermissionKey } from '../../application/access/keys'
import { PROJECT_OPERATION_OF_ACCESS } from '../../application/access/policy'
import type { Principal } from '../../application/access/principal'
import type { ScopedWriteGuard } from '../../application/access/scoped-session'
import { missingProjectKeys } from '../../application/access/transitional-keys'
import { PROJECT_ADMIN_KEY } from '../../platform/projects/permissions'
import type { ProjectService } from '../../platform/projects/service'
import type { TokenService } from '../../platform/projects/tokens'
import { projectRefusal, type ProjectOperation, type ProjectStateRefusalCode } from '../../platform/projects/state'

/**
 * 專案寫入的閘門（P0-06）：請求一開始檢查過專案狀態，寫入可能在那之後很久才發生（例如 body 慢慢送來）。為了讓
 * 封存（29 §7、D185 的「設成唯讀」）之後一定沒有寫入落地：
 *
 * - 每次寫入在 {@link ProjectWriteGate.shared} 裡、真正寫入之前，重新從資料庫讀專案狀態和寫的人的成員資格
 *   （{@link guardProjectWrite}）；
 * - 封存和開始刪除在 {@link ProjectWriteGate.exclusive} 裡寫入資料庫：先等進行中的寫入結束、擋住新的寫入，commit
 *   之後才放行。所以閘門裡的寫入不是在封存之前完成，就是在之後重新讀到封存的狀態而被拒絕。
 * - 移出專案、拿掉職責不在獨占區段裡：檢查之後才開始的寫入會被拒絕，但已經在 `run()` 裡的寫入仍然可能落地。
 *
 * P0-07：閘門裡也用當下的權限重新檢查這個操作需要的專案權限（例如租約 `workspace` 要 `config.write`），不只是成員資格和
 * `project.admin`。請求開始時的名冊 key 檢查照舊；token 的權限每次從資料庫重新計算（{@link principalPermissions}）。
 *
 * 閘門在程序內（以專案為單位的讀寫鎖，寫者優先）；伺服器是單一實例（D191、D194），CLI 不寫 Workspace 內容
 * （D193）。
 */
export interface ProjectWriteGate {
	shared<T>(projectId: string, run: () => Promise<T>): Promise<T>
	exclusive<T>(projectId: string, run: () => Promise<T>): Promise<T>
}

type Waiter = { exclusive: boolean; resolve: () => void }
type Lock = { readers: number; writer: boolean; waiters: Waiter[] }

export function createProjectWriteGate(): ProjectWriteGate {
	const locks = new Map<string, Lock>()
	const lockOf = (projectId: string): Lock => {
		let lock = locks.get(projectId)
		if (!lock) {
			lock = { readers: 0, writer: false, waiters: [] }
			locks.set(projectId, lock)
		}
		return lock
	}
	const free = (lock: Lock, exclusive: boolean) => exclusive ? !lock.writer && lock.readers === 0 : !lock.writer
	const take = (lock: Lock, exclusive: boolean) => {
		if (exclusive) lock.writer = true
		else lock.readers += 1
	}
	function drain(projectId: string, lock: Lock): void {
		while (lock.waiters.length > 0 && free(lock, lock.waiters[0]!.exclusive)) {
			const waiter = lock.waiters.shift()!
			take(lock, waiter.exclusive)
			waiter.resolve()
			if (waiter.exclusive) break
		}
		if (!lock.writer && lock.readers === 0 && lock.waiters.length === 0) locks.delete(projectId)
	}
	async function hold<T>(projectId: string, exclusive: boolean, run: () => Promise<T>): Promise<T> {
		const lock = lockOf(projectId)
		// 寫者優先：已經有人在等時排在後面，封存不會被源源不絕的寫入餓死。
		if (lock.waiters.length === 0 && free(lock, exclusive)) take(lock, exclusive)
		else await new Promise<void>(resolve => lock.waiters.push({ exclusive, resolve }))
		try {
			return await run()
		}
		finally {
			if (exclusive) lock.writer = false
			else lock.readers -= 1
			drain(projectId, lock)
		}
	}
	return Object.freeze({
		shared: <T>(projectId: string, run: () => Promise<T>) => hold(projectId, false, run),
		exclusive: <T>(projectId: string, run: () => Promise<T>) => hold(projectId, true, run),
	})
}

/** 寫入在最後一刻被拒絕的原因：專案狀態（`project.*`），或寫的人已經不是成員、沒有需要的專案權限。 */
export type ProjectWriteRefusal = Readonly<{ code: ProjectStateRefusalCode | 'auth.scope_denied'; message: string; requiredKeys?: readonly string[] }>

export type ProjectWriteGuardInput = Readonly<{
	gate: ProjectWriteGate
	projects: () => Promise<ProjectService>
	projectId: string
	/**
	 * 寫的人現在在這個專案的權限（22 §1.1 的 key），每次從資料庫重新讀（{@link principalPermissions}）：cookie session
	 * 是帳號的成員資格，token 是 token 這次重新計算的權限（22 §1.2）。undefined 是已經不能寫：不是成員、token 失效。
	 */
	permissionsOf: () => Promise<readonly string[] | undefined>
}>

export type ProjectWriteGuardOptions = Readonly<{
	requireAdmin?: boolean
	/**
	 * 這次寫入需要的過渡期名冊 key（例如租約的種類對應的撰寫 key）：在閘門裡依 `transitional-keys.ts` 換成專案權限，
	 * 用當下的權限重新檢查（P0-07）。
	 */
	rosterKeys?: readonly PermissionKey[]
}>

/** 在閘門裡、真正寫入之前重新檢查一次（{@link ProjectWriteGate} 的說明）。 */
export type ProjectWriteGuard = <T>(operation: ProjectOperation | null, run: () => Promise<T>, options?: ProjectWriteGuardOptions) => Promise<Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; refusal: ProjectWriteRefusal }>>

export function guardProjectWrite(input: ProjectWriteGuardInput): ProjectWriteGuard {
	return async (operation, run, options = {}) => input.gate.shared(input.projectId, async () => {
		const projects = await input.projects()
		const state = await projects.projectState(input.projectId)
		if (operation !== null) {
			const refusal = !state || state.deleted
				? { code: 'project.not_found' as const, message: 'This project does not exist or was deleted, so its endpoints are gone.' }
				: projectRefusal(state, operation)
			if (refusal) return { ok: false as const, refusal: { code: refusal.code, message: refusal.message } }
		}
		const permissions = await input.permissionsOf()
		if (permissions === undefined) return { ok: false as const, refusal: { code: 'auth.scope_denied' as const, message: 'The writer is no longer an active member of this project, or the token no longer works.', requiredKeys: [] } }
		if (options.requireAdmin && !permissions.includes(PROJECT_ADMIN_KEY))
			return { ok: false as const, refusal: { code: 'auth.scope_denied' as const, message: 'This needs the permission key `project.admin` in this project.', requiredKeys: [PROJECT_ADMIN_KEY] } }
		const missing = missingProjectKeys(options.rosterKeys ?? [], permissions)
		if (missing.length > 0) {
			const requiredKeys = [...new Set(missing.flatMap(item => item.anyOf))]
			const message = `This write needs ${missing.map(item => item.anyOf.length === 0 ? `\`${item.key}\`, which no project permission grants` : `one of ${item.anyOf.map(key => `\`${key}\``).join(', ')} (for \`${item.key}\`)`).join('; ')} in this project, checked again just before writing.`
			return { ok: false as const, refusal: { code: 'auth.scope_denied' as const, message, requiredKeys } }
		}
		return { ok: true as const, value: await run() }
	})
}

/** {@link principalPermissions} 需要的服務。 */
export type PrincipalPermissionSources = Readonly<{
	projects: () => Promise<ProjectService>
	tokens?: () => Promise<TokenService>
	projectId: string
}>

/**
 * 寫的人現在的專案權限（每次讀資料庫）：cookie session 的帳號看成員資格；token 重新計算它的權限（擁有者的成員資格、
 * 職責、token 的範圍、到期和政策，22 §1.2）。系統憑證和沒有帳號的 principal 沒有任何權限。
 */
export function principalPermissions(principal: Principal, sources: PrincipalPermissionSources): () => Promise<readonly string[] | undefined> {
	return async () => {
		if (principal.type === 'member' && principal.token) {
			if (!sources.tokens) return undefined
			const result = await (await sources.tokens()).recheck(principal.token.id, sources.projectId)
			return result.ok ? result.identity.permissions : undefined
		}
		const accountId = principal.type === 'account' ? principal.account.id : principal.type === 'member' ? principal.account?.id : undefined
		if (accountId === undefined) return undefined
		return (await (await sources.projects()).membership(sources.projectId, accountId))?.permissions
	}
}

/** 給 scoped session 用的檢查：過渡期操作依 `PROJECT_OPERATION_OF_ACCESS` 對應到專案的介面，需要的名冊 key 換成專案權限檢查。 */
export function scopedWriteGuard(guard: ProjectWriteGuard): ScopedWriteGuard {
	return (operation, run, rosterKeys) => guard(Object.hasOwn(PROJECT_OPERATION_OF_ACCESS, operation) ? PROJECT_OPERATION_OF_ACCESS[operation] : 'content.write', run, { rosterKeys })
}
