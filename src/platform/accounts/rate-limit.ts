import { BlockList, isIP } from 'node:net'

/**
 * 登入頻率限制（29 §3、§4，D192：預設每 60 秒 10 次）。
 *
 * - 只算失敗：`windowSeconds` 秒內同一個 key 失敗 `maxAttempts` 次之後，在最早那次失敗滿一個視窗之前，
 *   同一個 key 的嘗試一律拒絕，連密碼都不驗。
 * - 先記再驗（{@link FailureRateLimiter.attempt}）：每次嘗試在驗證密碼之前就先記成一次失敗，驗證成功才
 *   撤回。同時送出很多個請求時，超過上限的那些在第一次 `await` 之前就被擋下，不會全部跑完 argon2id。
 * - 登入用兩個 key 同時限制：連線來源（IPv6 以 /64 為單位，{@link rateLimitAddressKey}），以及帳號（輸入的
 *   帳號名稱或 email 對得到帳號時用帳號 ID，對不到時用正規化後的輸入）。代價是有人可以刻意讓某個帳號在一個
 *   視窗內登不進去；視窗結束就恢復。
 * - 狀態只在記憶體裡：同一個資料目錄只有一個實例（D191），重新啟動後歸零。key 的數量有上限，超過時先丟掉
 *   過期的，再丟掉最舊的「還沒被擋」的 key；正在被擋的 key 一律保留，大量新 key 不能把它們擠掉。
 */
export type RateLimitPolicy = Readonly<{ maxAttempts: number; windowSeconds: number }>

/** 記憶體裡最多記幾個 key（正在被擋的 key 不受這個上限影響，見 {@link FailureRateLimiter}）。 */
export const MAX_RATE_LIMIT_KEYS = 10_000

type Entry = { readonly at: number }

/** {@link FailureRateLimiter.attempt} 的結果：被擋時要等幾秒；否則用 `settle` 說這次是否失敗。 */
export type RateLimitAttempt
	= | Readonly<{ blocked: number }>
		| Readonly<{ blocked: undefined; settle: (failed: boolean) => void }>

export class FailureRateLimiter {
	readonly #failures = new Map<string, Entry[]>()
	readonly #policy: () => RateLimitPolicy
	readonly #now: () => number
	readonly #maxKeys: number

	constructor(policy: RateLimitPolicy | (() => RateLimitPolicy), now: () => number = Date.now, options: Readonly<{ maxKeys?: number }> = {}) {
		this.#policy = typeof policy === 'function' ? policy : () => policy
		this.#now = now
		this.#maxKeys = options.maxKeys ?? MAX_RATE_LIMIT_KEYS
	}

	#recent(key: string): Entry[] {
		const entries = this.#failures.get(key)
		if (!entries) return []
		const cutoff = this.#now() - this.#policy().windowSeconds * 1000
		const recent = entries.filter(entry => entry.at > cutoff)
		if (recent.length === 0) this.#failures.delete(key)
		else if (recent.length !== entries.length) this.#failures.set(key, recent)
		return recent
	}

	#isBlocked(key: string): boolean {
		return this.#recent(key).length >= this.#policy().maxAttempts
	}

	/** 這些 key 有任何一個已經到上限時，回傳還要等幾秒；否則 undefined。 */
	blocked(keys: readonly string[]): number | undefined {
		const { maxAttempts, windowSeconds } = this.#policy()
		let wait: number | undefined
		for (const key of keys) {
			const recent = this.#recent(key)
			if (recent.length < maxAttempts) continue
			const oldest = recent[recent.length - maxAttempts]!
			const seconds = Math.max(1, Math.ceil((oldest.at + windowSeconds * 1000 - this.#now()) / 1000))
			wait = Math.max(wait ?? 0, seconds)
		}
		return wait
	}

	#charge(keys: readonly string[]): Entry {
		const entry: Entry = { at: this.#now() }
		for (const key of keys) {
			const recent = this.#recent(key)
			this.#failures.delete(key)
			// 重新插入，讓 Map 的順序代表最近一次活動（淘汰時從最舊的開始）。
			this.#failures.set(key, [...recent, entry])
		}
		this.#prune()
		return entry
	}

	/**
	 * 開始一次嘗試：到上限時回傳要等幾秒；否則先把這次記成失敗（同步，在呼叫端第一次 `await` 之前），回傳
	 * `settle`。`settle(false)` 撤回這次的紀錄，`settle(true)` 保留。
	 */
	attempt(keys: readonly string[]): RateLimitAttempt {
		const wait = this.blocked(keys)
		if (wait !== undefined) return { blocked: wait }
		const entry = this.#charge(keys)
		let settled = false
		return {
			blocked: undefined,
			settle: (failed) => {
				if (settled || failed) {
					settled = true
					return
				}
				settled = true
				for (const key of keys) {
					const entries = this.#failures.get(key)
					if (!entries) continue
					const rest = entries.filter(item => item !== entry)
					if (rest.length === 0) this.#failures.delete(key)
					else this.#failures.set(key, rest)
				}
			},
		}
	}

	/** 記下一次失敗。 */
	fail(keys: readonly string[]): void {
		this.#charge(keys)
	}

	/** 成功後清掉某個 key 的紀錄（例如登入成功的帳號）。 */
	clear(key: string): void {
		this.#failures.delete(key)
	}

	/** 目前記著幾個 key（測試用）。 */
	get size(): number {
		return this.#failures.size
	}

	#prune(): void {
		if (this.#failures.size <= this.#maxKeys) return
		for (const key of [...this.#failures.keys()]) this.#recent(key)
		// 從最舊的開始丟，但正在被擋的 key 不丟：大量新 key 不能讓攻擊者重新拿到嘗試次數。
		for (const key of [...this.#failures.keys()]) {
			if (this.#failures.size <= this.#maxKeys) break
			if (!this.#isBlocked(key)) this.#failures.delete(key)
		}
	}
}

/**
 * 要不要信任 reverse proxy 送來的 `X-Forwarded-For`（`SPECDESK_TRUST_PROXY`）：`false`、`true`，或信任的 proxy
 * 位址清單（IP 或 CIDR，用 {@link parseTrustedProxy} 檢查過）。
 */
export type TrustProxy = boolean | readonly string[]

/**
 * 頻率限制用的連線來源（`SPECDESK_TRUST_PROXY`）。
 *
 * - 預設（`false`）：TCP 連線的對端位址，不讀任何轉送 header。reverse proxy 後面的所有人共用 proxy 的位址，
 *   也就共用同一個上限；帳號那一個 key 仍然各自計算。
 * - `true`：取 `X-Forwarded-For` 最右邊的位址，也就是緊鄰的 proxy 看到的連線來源。用戶端自己送的
 *   `X-Forwarded-For` 會在它左邊，不影響結果。只信任一層 proxy；最右邊不是合法的 IP 位址時退回連線位址。
 *   只有在每一條連線都經過這個 proxy 時才能打開（specdesk 只 listen loopback，或用防火牆擋住原始 port），
 *   否則直接連進來的人可以自己填 `X-Forwarded-For`，每次換一個位址。
 * - 清單：給前面有好幾層 proxy，或別的程式也連得到原始 port 的部署用。連線的對端不在清單裡時不讀 header；在清單
 *   裡時從 `X-Forwarded-For` 的最右邊往左跳過清單裡的位址，第一個不在清單裡的就是連線來源。碰到不是 IP 位址的
 *   項目，或全部都在清單裡時，用最後一個可信的位址（再往左的內容沒有可信的 proxy 作證）。
 *
 * 這個設定只影響頻率限制，Host、Origin 和 cookie 的 `Secure` 一律不看轉送 header。
 */
export function clientAddress(input: Readonly<{ remoteAddress: string | undefined; forwardedFor: string | undefined; trustProxy: TrustProxy }>): string {
	const direct = normalizeAddress(input.remoteAddress)
	if (input.trustProxy === false || !input.forwardedFor) return direct ?? 'unknown'
	const hops = input.forwardedFor.split(',').map(part => part.trim()).filter(part => part !== '')
	if (input.trustProxy === true) return normalizeAddress(hops.at(-1)) ?? direct ?? 'unknown'
	if (direct === undefined) return 'unknown'
	const trusted = trustedProxies(input.trustProxy)
	let address = direct
	while (trusted.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4')) {
		const next = normalizeAddress(hops.pop())
		if (next === undefined) break
		address = next
	}
	return address
}

/**
 * 檢查信任清單的一個項目，回傳正規化後的寫法（IP，或 `IP/前綴長度`）；不合法時回傳 undefined。前綴長度 0
 * 等於信任所有人，任何用戶端都能自己填位址，所以不接受。IPv4-mapped IPv6 只接受單一位址（改成 IPv4）。
 */
export function parseTrustedProxy(raw: string): string | undefined {
	const [addressPart = '', prefixPart, ...rest] = raw.split('/')
	if (rest.length > 0) return undefined
	const address = normalizeAddress(addressPart)
	if (address === undefined) return undefined
	if (prefixPart === undefined) return address
	if (addressPart.toLowerCase().startsWith('::ffff:') && isIP(address) === 4) return undefined
	if (!/^\d{1,3}$/u.test(prefixPart)) return undefined
	const prefix = Number(prefixPart)
	return prefix < 1 || prefix > (isIP(address) === 6 ? 128 : 32) ? undefined : `${address}/${prefix}`
}

/** 每份清單只建一次；清單是啟動時讀進來、之後不變的設定。 */
const trustedProxyLists = new WeakMap<readonly string[], BlockList>()

function trustedProxies(entries: readonly string[]): BlockList {
	let list = trustedProxyLists.get(entries)
	if (list) return list
	list = new BlockList()
	for (const entry of entries) {
		const [address = '', prefix] = entry.split('/')
		const family = isIP(address) === 6 ? 'ipv6' : 'ipv4'
		if (prefix === undefined) list.addAddress(address, family)
		else list.addSubnet(address, Number(prefix), family)
	}
	trustedProxyLists.set(entries, list)
	return list
}

/** IPv4-mapped IPv6（`::ffff:1.2.3.4`）改成 IPv4，大寫改小寫；不是合法位址時回傳 undefined。 */
function normalizeAddress(address: string | undefined): string | undefined {
	if (!address) return undefined
	let value = address.trim().toLowerCase()
	if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
	if (value.startsWith('::ffff:') && isIP(value.slice(7)) === 4) value = value.slice(7)
	return isIP(value) === 0 ? undefined : value
}

/**
 * 連線來源在頻率限制裡的 key：IPv4 是整個位址；IPv6 取前 64 位元。一個 /64 通常屬於同一個用戶端或網段，
 * 只算完整位址的話，一個來源換個位址就能重新拿到嘗試次數。
 */
export function rateLimitAddressKey(address: string): string {
	if (isIP(address) !== 6) return address
	const compressed = address.includes('::')
	const [head = '', tail = ''] = address.split('::', 2)
	const left = head === '' ? [] : head.split(':')
	const right = compressed && tail !== '' ? tail.split(':') : []
	// IPv4 結尾（例如 64:ff9b::1.2.3.4）占兩組，只影響後 64 位元。
	const width = (groups: readonly string[]) => groups.reduce((sum, group) => sum + (group.includes('.') ? 2 : 1), 0)
	const groups = compressed ? [...left, ...Array.from({ length: Math.max(0, 8 - width(left) - width(right)) }, () => '0'), ...right] : left
	return `${groups.slice(0, 4).map(group => (Number.parseInt(group, 16) || 0).toString(16)).join(':')}::/64`
}
