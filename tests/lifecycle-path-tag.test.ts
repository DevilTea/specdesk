import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { lifecyclePathTag } from '../src/platform/semantic/lifecycle-path-tag'

// 驗收依據：D338、D348（11 §7.5）。`@spec:path:` 是 `lifecycleId` 和事件 ID 序列以 `\n` 連接（UTF-8、結尾不加換行、ID 用連字號的
// 小寫 UUID 原文）的 SHA-256 前 10 個位元組，Crockford base32（`0123456789abcdefghjkmnpqrstvwxyz`、高位在前、小寫、不補位）16 個
// 字元；沒有事件時只有 `lifecycleId`。測試向量另外用 Python 的 `hashlib` 和 `base64.b32encode`（RFC 4648 字母表逐字換成
// Crockford 的）算出，不是用這份實作算的。

const LIFECYCLE = '0193f1a0-0000-7000-8000-000000000401'
const SUBMIT = '0193f1a0-0000-7000-8000-000000000421'
const ACCEPTED = '0193f1a0-0000-7000-8000-000000000422'

describe('衍生路徑的 @spec:path: 摘要（D348）', () => {
	it('固定的測試向量', () => {
		// 沒有事件（global 覆蓋的初始案例）：SHA-256 前 10 個位元組是 8a728dbfa94338b92377。
		expect(lifecyclePathTag(LIFECYCLE, [])).toBe('h9s8vfx98cwbj8vq')
		// 一個事件：b0384a9fb360f8d35485。
		expect(lifecyclePathTag(LIFECYCLE, [SUBMIT])).toBe('p0w4n7xkc3wd6n45')
		// 兩個事件：ae9b84a3427b42d44d2c。
		expect(lifecyclePathTag(LIFECYCLE, [SUBMIT, ACCEPTED])).toBe('ntdr98t2fd1d8k9c')
	})

	it('序列化：以 \\n 連接、結尾沒有換行，ID 原文；摘要是 16 個小寫 Crockford 字元', () => {
		const prefix = (text: string) => createHash('sha256').update(text, 'utf8').digest().subarray(0, 10).toString('hex')
		expect(prefix(`${LIFECYCLE}\n${SUBMIT}`)).toBe('b0384a9fb360f8d35485')
		expect(prefix(`${LIFECYCLE}\n${SUBMIT}\n`)).not.toBe('b0384a9fb360f8d35485')
		expect(lifecyclePathTag(LIFECYCLE, [SUBMIT])).toMatch(/^[0-9a-hjkmnp-tv-z]{16}$/u)
		// 事件順序、Lifecycle 不同就是不同的路徑。
		expect(lifecyclePathTag(LIFECYCLE, [ACCEPTED, SUBMIT])).not.toBe(lifecyclePathTag(LIFECYCLE, [SUBMIT, ACCEPTED]))
		expect(lifecyclePathTag(SUBMIT, [])).not.toBe(lifecyclePathTag(LIFECYCLE, []))
	})
})
