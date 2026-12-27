import { LOCK_WAIT_LIMIT_MS, lockWaitExpired } from './keyed-queue'

/**
 * 專案寫入的閘門（P0-06）：請求一開始檢查過專案狀態，寫入可能在那之後很久才發生（例如 body 慢慢送來）。為了讓
 * 封存（29 §7、D185 的「設成唯讀」）之後一定沒有寫入落地：
 *
 * - 每次寫入在 {@link ProjectWriteGate.shared} 裡、真正寫入之前，由各服務重新從資料庫讀專案狀態和寫的人的權限
 *   （例如變更集、核准、merge、token 的建立和調整）；
 * - 封存和開始刪除在 {@link ProjectWriteGate.exclusive} 裡寫入資料庫：先等進行中的寫入結束、擋住新的寫入，commit
 *   之後才放行。所以閘門裡的寫入不是在封存之前完成，就是在之後重新讀到封存的狀態而被拒絕。
 * - 移出專案、拿掉職責不在獨占區段裡：檢查之後才開始的寫入會被拒絕，但已經在 `run()` 裡的寫入仍然可能落地。
 *
 * 閘門在程序內（以專案為單位的讀寫鎖，寫者優先）；伺服器是單一實例（D191、D194），CLI 不寫 Workspace 內容
 * （D193）。
 *
 * 等的時間有上限（`keyed-queue.ts` 的 `LOCK_WAIT_LIMIT_MS`）：超過就離開隊伍、丟出 `persistence.lock_busy`，`run` 不會執行。
 */
export interface ProjectWriteGate {
	shared<T>(projectId: string, run: () => Promise<T>): Promise<T>
	exclusive<T>(projectId: string, run: () => Promise<T>): Promise<T>
}

type Waiter = { exclusive: boolean; resolve: () => void }
type Lock = { readers: number; writer: boolean; waiters: Waiter[] }

export function createProjectWriteGate(options: Readonly<{ what?: string; waitMs?: number }> = {}): ProjectWriteGate {
	const what = options.what ?? 'the write gate of project'
	const waitMs = options.waitMs ?? LOCK_WAIT_LIMIT_MS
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
		else {
			await new Promise<void>((resolve, reject) => {
				const waiter: Waiter = { exclusive, resolve: () => {
					clearTimeout(timer)
					resolve()
				} }
				const timer = setTimeout(() => {
					lock.waiters.splice(lock.waiters.indexOf(waiter), 1)
					reject(lockWaitExpired(what, projectId, waitMs))
					// 離開的可能是擋在前面的寫者：後面等的重新看一次。
					drain(projectId, lock)
				}, waitMs)
				timer.unref()
				lock.waiters.push(waiter)
			})
		}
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
