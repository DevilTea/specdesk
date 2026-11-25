import { PROJECT_OPERATION_OF_ACCESS } from '../../application/access/policy'
import type { Principal } from '../../application/access/principal'
import type { ScopedWriteGuard } from '../../application/access/scoped-session'
import type { ProjectService } from '../../platform/projects/service'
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
 * P0-07：寫入的權限目前由名冊 key 在請求開始時判斷（過渡期）。改成資料庫的權限之後，閘門裡也要用當下的成員資格重新
 * 檢查這個操作需要的權限 key（例如 `config.write`），不只是成員資格和 `project.admin`。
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
export type ProjectWriteRefusal = Readonly<{ code: ProjectStateRefusalCode | 'auth.scope_denied'; message: string }>

export type ProjectWriteGuardInput = Readonly<{
	gate: ProjectWriteGate
	projects: () => Promise<ProjectService>
	projectId: string
	/** 寫的人的帳號（cookie session，或連結到帳號的名冊 token）；沒有時不檢查成員資格（名冊 Agent 成員的 token，過渡期）。 */
	accountOf: () => Promise<string | undefined>
}>

/** 在閘門裡、真正寫入之前重新檢查一次（{@link ProjectWriteGate} 的說明）。 */
export type ProjectWriteGuard = <T>(operation: ProjectOperation | null, run: () => Promise<T>, options?: Readonly<{ requireAdmin?: boolean }>) => Promise<Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; refusal: ProjectWriteRefusal }>>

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
		const accountId = await input.accountOf()
		if (accountId !== undefined) {
			const membership = await projects.membership(input.projectId, accountId)
			if (!membership) return { ok: false as const, refusal: { code: 'auth.scope_denied' as const, message: 'The account is no longer a member of this project.' } }
			if (options.requireAdmin && !membership.permissions.includes('project.admin'))
				return { ok: false as const, refusal: { code: 'auth.scope_denied' as const, message: 'This needs the permission key `project.admin` in this project.' } }
		}
		return { ok: true as const, value: await run() }
	})
}

/** 帳號在寫入閘門眼中的樣子：cookie session 的帳號，或名冊 token 的成員連結的帳號。 */
export function principalAccount(principal: Principal, rosterAccountOf: (memberId: string) => Promise<string | undefined>): () => Promise<string | undefined> {
	return async () => {
		if (principal.type === 'account') return principal.account.id
		if (principal.type !== 'member') return undefined
		if (principal.account) return principal.account.id
		return rosterAccountOf(principal.memberId)
	}
}

/** 給 scoped session 用的檢查：過渡期操作依 `PROJECT_OPERATION_OF_ACCESS` 對應到專案的介面。 */
export function scopedWriteGuard(guard: ProjectWriteGuard): ScopedWriteGuard {
	return (operation, run) => guard(Object.hasOwn(PROJECT_OPERATION_OF_ACCESS, operation) ? PROJECT_OPERATION_OF_ACCESS[operation] : 'content.write', run)
}
