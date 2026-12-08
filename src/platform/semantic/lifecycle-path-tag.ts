import { createHash } from 'node:crypto'

/**
 * 衍生 Scenario 的 `@spec:path:` 摘要（11 §7.5，D338、D348）。F-04a 先實作和固定測試向量，F-04b 接進衍生 Scenario；現在沒有任何
 * 儲存或匯出用它。
 *
 * 序列化（D348）：`lifecycleId` 和各事件 ID 依序以 `\n` 連接、結尾不加換行，UTF-8；ID 用連字號的小寫 UUID 原文（不是 `x…` 編譯
 * 名稱）；沒有事件的路徑（global 覆蓋的初始案例）只有 `lifecycleId`。SHA-256 取前 10 個位元組（80 位元），用 Crockford base32
 * （字母表 `0123456789abcdefghjkmnpqrstvwxyz`、高位在前、小寫、不補位）編成 16 個字元。不加版本前綴：要換算法就換 tag 名稱。
 */

const CROCKFORD_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'
const DIGEST_BYTES = 10

/** 一條衍生路徑的 `@spec:path:` 摘要（16 個小寫 Crockford base32 字元）。 */
export function lifecyclePathTag(lifecycleId: string, eventIds: readonly string[]): string {
	const digest = createHash('sha256').update([lifecycleId, ...eventIds].join('\n'), 'utf8').digest().subarray(0, DIGEST_BYTES)
	let bits = 0n
	for (const byte of digest) bits = (bits << 8n) | BigInt(byte)
	let text = ''
	for (let shift = BigInt(DIGEST_BYTES * 8 - 5); shift >= 0n; shift -= 5n) text += CROCKFORD_ALPHABET[Number((bits >> shift) & 31n)]
	return text
}
