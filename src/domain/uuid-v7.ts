import { randomFillSync } from 'node:crypto'

/**
 * UUIDv7（RFC 9562 §5.7）：specdesk 新資源的內部 ID 一律由工具配發（D57、D134）。
 *
 * 版面：48 位元的 Unix 毫秒時間戳記、4 位元版本 `7`、12 位元的 `rand_a`、2 位元變體 `10`、62 位元的
 * `rand_b`。`rand_a` 當成同一毫秒內的遞增計數器（RFC 9562 §6.2 方法 1），所以同一個產生器配發的 ID
 * 依字串排序就是配發順序：
 *
 * - 換到新的毫秒時，計數器從一個隨機值開始，最高位元固定是 0，留一半空間給同一毫秒內的遞增；
 * - 同一毫秒內計數器加一；計數器用完時借用下一毫秒；
 * - 時鐘倒退時沿用上一次的時間戳記，不讓順序倒退。
 */
export const UUID_V7_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

export type UuidV7Source = Readonly<{
	/** 目前的 Unix 毫秒；預設 `Date.now`。 */
	now?: () => number
	/** 以隨機位元組填滿 `bytes`；預設 `crypto.randomFillSync`。 */
	random?: (bytes: Uint8Array) => void
}>

const MAX_TIMESTAMP = 2 ** 48 - 1
const COUNTER_MAX = 0xFFF

/** 建立一個 UUIDv7 產生器；同一個產生器配發的 ID 嚴格遞增。 */
export function createUuidV7Generator(source: UuidV7Source = {}): () => string {
	const now = source.now ?? Date.now
	const random = source.random ?? ((bytes: Uint8Array) => { randomFillSync(bytes) })
	let lastTimestamp = -1
	let counter = 0
	return () => {
		const bytes = new Uint8Array(16)
		random(bytes)
		let timestamp = Math.floor(now())
		if (!Number.isSafeInteger(timestamp) || timestamp < 0 || timestamp > MAX_TIMESTAMP)
			throw new RangeError('UUIDv7 timestamp is outside the 48-bit millisecond range.')
		if (timestamp > lastTimestamp) {
			// 新的毫秒：計數器從隨機值開始，最高位元是 0。
			counter = ((bytes[6]! & 0x07) << 8) | bytes[7]!
		}
		else {
			timestamp = lastTimestamp
			counter += 1
			if (counter > COUNTER_MAX) {
				timestamp += 1
				if (timestamp > MAX_TIMESTAMP) throw new RangeError('UUIDv7 timestamp overflowed.')
				counter = ((bytes[6]! & 0x07) << 8) | bytes[7]!
			}
		}
		lastTimestamp = timestamp
		// 48 位元時間戳記，大端序。
		let remaining = timestamp
		for (let index = 5; index >= 0; index -= 1) {
			bytes[index] = remaining % 256
			remaining = Math.floor(remaining / 256)
		}
		bytes[6] = 0x70 | (counter >> 8)
		bytes[7] = counter & 0xFF
		bytes[8] = 0x80 | (bytes[8]! & 0x3F)
		const hex = Buffer.from(bytes).toString('hex')
		return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
	}
}

/** 整個程序共用的產生器，讓同一個程序配發的 ID 維持順序。 */
export const generateUuidV7: () => string = createUuidV7Generator()

/** 是否為小寫、版本 7、RFC 9562 變體的 UUID 字串。 */
export function isUuidV7(value: unknown): value is string {
	return typeof value === 'string' && UUID_V7_PATTERN.test(value)
}

/** UUIDv7 記錄的 Unix 毫秒。 */
export function uuidV7Timestamp(value: string): number {
	if (!isUuidV7(value)) throw new TypeError('Not a UUIDv7.')
	return Number.parseInt(value.slice(0, 8) + value.slice(9, 13), 16)
}
