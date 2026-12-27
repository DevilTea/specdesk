import { diagnostics } from '../../logging/diagnostics'
import { PersistenceError } from '../../persistence/errors'

/**
 * 等專案層的鎖和佇列最多多久（毫秒）：變更集的鎖、目標分支的 merge 佇列、備份、歸檔的物件、寫入閘門和 git 鎖共用。持有者通常
 * 比這個短（一次 git 操作最多兩分鐘，merge 前的 fetch 最多等 `FETCH_WAIT_LIMIT_MS`）。例外是重新 clone：它獨占 git 鎖最多十分鐘
 * （`CLONE_TIMEOUT_MS`），大的 repo 可能真的要那麼久，這段時間等 git 鎖的也只等五分鐘。所以等到上限不一定是持有者卡住；呼叫端拿到明確、
 * 可以重試的錯誤，不會一直等下去。
 */
export const LOCK_WAIT_LIMIT_MS = 5 * 60_000

/**
 * 等不到鎖：寫一筆 log（說出等的是哪一把，才查得到是誰卡住），回傳 `persistence.lock_busy`，和儲存引擎的鎖等到逾時同一個錯誤
 * （HTTP 和 MCP 回可以重試的 `persistence.busy`，`src/persistence/busy.ts`）。
 */
export function lockWaitExpired(what: string, key: string, waitedMs: number): PersistenceError {
	diagnostics.warn(`specdesk: gave up waiting for ${what} ${key.replaceAll('\u0000', ' ')} after ${Math.round(waitedMs / 1000)} s; whatever holds it is still running.`)
	return new PersistenceError('persistence.lock_busy', `Another operation has held ${what} for too long, so this one did not start; try again later.`)
}

/**
 * 以 key 為單位、一次一個、照順序的佇列（程序內；伺服器是單一實例，D191、D194）。
 *
 * 輪到之前最多等 `waitMs`：超過就丟出 {@link lockWaitExpired}，這個工作之後也不會執行（呼叫端已經回報沒有做）。開始之後不計時，
 * 做到完為止，所以同一個 key 絕不會有兩個工作同時在做。
 */
export class KeyedQueue {
	readonly #chains = new Map<string, Promise<unknown>>()
	readonly #what: string
	readonly #waitMs: number

	constructor(what: string, waitMs = LOCK_WAIT_LIMIT_MS) {
		this.#what = what
		this.#waitMs = waitMs
	}

	run<T>(key: string, work: () => Promise<T>): Promise<T> {
		const previous = this.#chains.get(key)
		let expired = false
		let timer: NodeJS.Timeout | undefined
		const current = (previous ?? Promise.resolve()).catch(() => undefined).then(() => {
			clearTimeout(timer)
			return expired ? undefined as T : work()
		})
		this.#chains.set(key, current)
		// 先登記，呼叫端接著 `tryRun` 時才看不到已經做完的這一個。
		void current.finally(() => { if (this.#chains.get(key) === current) this.#chains.delete(key) }).catch(() => {})
		if (!previous) return current
		return new Promise<T>((resolve, reject) => {
			timer = setTimeout(() => {
				expired = true
				reject(lockWaitExpired(this.#what, key, this.#waitMs))
			}, this.#waitMs)
			timer.unref()
			current.then(resolve, reject)
		})
	}

	/** 沒有人持有、也沒有人在等時才執行；否則回傳 `{ skipped: true }`，不等（fetch 之後的同步不能卡在 merge 持有的鎖上）。 */
	async tryRun<T>(key: string, work: () => Promise<T>): Promise<Readonly<{ skipped: true }> | Readonly<{ skipped: false; value: T }>> {
		if (this.#chains.has(key)) return { skipped: true }
		return { skipped: false, value: await this.run(key, work) }
	}
}
