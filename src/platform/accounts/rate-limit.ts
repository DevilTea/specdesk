import { isIP } from 'node:net'

/**
 * 登入頻率限制（29 §3、§4，D192：預設每 60 秒 10 次）。
 *
 * - 只算失敗：`windowSeconds` 秒內同一個 key 失敗 `maxAttempts` 次之後，在最早那次失敗滿一個視窗之前，
 *   同一個 key 的嘗試一律拒絕，連密碼都不驗。
 * - 登入用兩個 key 同時限制：連線來源的 IP（擋一個來源猜很多帳號），以及輸入的帳號名稱或 email
 *   （擋很多來源猜同一個帳號）。代價是有人可以刻意讓某個帳號在一個視窗內登不進去；視窗結束就恢復。
 * - 狀態只在記憶體裡：同一個資料目錄只有一個實例（D191），重新啟動後歸零。
 */
export type RateLimitPolicy = Readonly<{ maxAttempts: number; windowSeconds: number }>

/** 記憶體裡最多記幾個 key；超過時先丟掉過期的，再丟掉最舊的。 */
const MAX_KEYS = 10_000

export class FailureRateLimiter {
	readonly #failures = new Map<string, number[]>()
	readonly #policy: () => RateLimitPolicy
	readonly #now: () => number

	constructor(policy: RateLimitPolicy | (() => RateLimitPolicy), now: () => number = Date.now) {
		this.#policy = typeof policy === 'function' ? policy : () => policy
		this.#now = now
	}

	#recent(key: string): number[] {
		const entries = this.#failures.get(key)
		if (!entries) return []
		const cutoff = this.#now() - this.#policy().windowSeconds * 1000
		const recent = entries.filter(at => at > cutoff)
		if (recent.length === 0) this.#failures.delete(key)
		else if (recent.length !== entries.length) this.#failures.set(key, recent)
		return recent
	}

	/** 這些 key 有任何一個已經到上限時，回傳還要等幾秒；否則 undefined。 */
	blocked(keys: readonly string[]): number | undefined {
		const { maxAttempts, windowSeconds } = this.#policy()
		let wait: number | undefined
		for (const key of keys) {
			const recent = this.#recent(key)
			if (recent.length < maxAttempts) continue
			const oldest = recent[recent.length - maxAttempts]!
			const seconds = Math.max(1, Math.ceil((oldest + windowSeconds * 1000 - this.#now()) / 1000))
			wait = Math.max(wait ?? 0, seconds)
		}
		return wait
	}

	/** 記下一次失敗。 */
	fail(keys: readonly string[]): void {
		const now = this.#now()
		const { maxAttempts } = this.#policy()
		for (const key of keys) {
			const recent = this.#recent(key)
			// 只需要留最近 maxAttempts 筆就能判斷是否到上限。
			this.#failures.set(key, [...recent, now].slice(-maxAttempts))
		}
		this.#prune()
	}

	/** 成功後清掉某個 key 的紀錄（例如登入成功的帳號）。 */
	clear(key: string): void {
		this.#failures.delete(key)
	}

	#prune(): void {
		if (this.#failures.size <= MAX_KEYS) return
		for (const key of [...this.#failures.keys()]) this.#recent(key)
		while (this.#failures.size > MAX_KEYS) this.#failures.delete(this.#failures.keys().next().value!)
	}
}

/**
 * 頻率限制用的連線來源（`SPECDESK_TRUST_PROXY`）。
 *
 * - 預設（`false`）：TCP 連線的對端位址，不讀任何轉送 header。reverse proxy 後面的所有人共用 proxy 的位址，
 *   也就共用同一個上限；帳號那一個 key 仍然各自計算。
 * - `true`：取 `X-Forwarded-For` 最右邊的位址，也就是緊鄰的 proxy 看到的連線來源。用戶端自己送的
 *   `X-Forwarded-For` 會在它左邊，不影響結果。只信任一層 proxy；最右邊不是合法的 IP 位址時退回連線位址。
 *   這個設定只影響頻率限制，Host、Origin 和 cookie 的 `Secure` 一律不看轉送 header。
 *   只有在每一條連線都經過這個 proxy 時才能打開（specdesk 只 listen loopback，或用防火牆擋住原始 port），
 *   否則直接連進來的人可以自己填 `X-Forwarded-For`，每次換一個位址。
 */
export function clientAddress(input: Readonly<{ remoteAddress: string | undefined; forwardedFor: string | undefined; trustProxy: boolean }>): string {
	const direct = normalizeAddress(input.remoteAddress) ?? 'unknown'
	if (!input.trustProxy || !input.forwardedFor) return direct
	const last = input.forwardedFor.split(',').map(part => part.trim()).filter(part => part !== '').at(-1)
	return normalizeAddress(last) ?? direct
}

/** IPv4-mapped IPv6（`::ffff:1.2.3.4`）改成 IPv4，大寫改小寫；不是合法位址時回傳 undefined。 */
function normalizeAddress(address: string | undefined): string | undefined {
	if (!address) return undefined
	let value = address.trim().toLowerCase()
	if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
	if (value.startsWith('::ffff:') && isIP(value.slice(7)) === 4) value = value.slice(7)
	return isIP(value) === 0 ? undefined : value
}
