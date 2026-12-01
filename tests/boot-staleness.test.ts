import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'

import { afterEach, describe, expect, it } from 'vitest'

import { BOOT_ID_RETRY_COOLDOWN_MS, BOOT_STALENESS_TOLERANCE_MS, currentBootId, currentBootTimeMs, isFromEarlierBoot, predatesCurrentBoot, recordedOnAnotherHost, resetBootIdForTests } from '../src/persistence/boot-staleness'

// Owner ruling 2026-10-23 (https://github.com/DevilTea/uiux/discussions/241#discussioncomment-19145490):
// a host lock or hold file from an earlier boot is stale whatever it records. A recorded boot
// session identifier decides; only a record without one falls back to the modification time.
//
// 原本這裡也測 server hold（`.server-hold.json`）的殘留判斷；P0-08 以實例守衛（作業系統的檔案鎖，不需要判斷
// 殘留，見 `src/platform/instance-guard/data-directory.ts`）取代 server hold，那些測試一起移除。名冊鎖的殘留判斷跟著
// P0-18 拿掉的檔案名冊一起移除；開機的判斷仍然給 CLI 讀 `instance.json` 用（`src/cli/server-origin.ts`）。

const BOOT_ID = await currentBootId()

afterEach(() => {
	resetBootIdForTests()
})

describe('predatesCurrentBoot', () => {
	const boot = 1_800_000_000_000

	it('calls a file stale only when it was written before boot by more than the tolerance', () => {
		expect(predatesCurrentBoot({ mtimeMs: boot - BOOT_STALENESS_TOLERANCE_MS - 1 }, boot)).toBe(true)
		expect(predatesCurrentBoot({ mtimeMs: boot - 86_400_000 }, boot)).toBe(true)
		expect(predatesCurrentBoot({ mtimeMs: boot - BOOT_STALENESS_TOLERANCE_MS }, boot)).toBe(false)
		expect(predatesCurrentBoot({ mtimeMs: boot - 1_000 }, boot)).toBe(false)
		expect(predatesCurrentBoot({ mtimeMs: boot }, boot)).toBe(false)
		expect(predatesCurrentBoot({ mtimeMs: boot + 1 }, boot)).toBe(false)
	})

	it('never calls a file written now stale', () => {
		expect(predatesCurrentBoot({ mtimeMs: Date.now() })).toBe(false)
		expect(currentBootTimeMs()).toBeLessThanOrEqual(Date.now())
	})
})

describe('currentBootId', () => {
	it('keeps a successful read for the process', async () => {
		let reads = 0
		resetBootIdForTests({ read: async () => { reads += 1; return '7E8CCF7B-4C7E-4216-B79F-38117883D218\n' } })
		expect(await Promise.all([currentBootId(), currentBootId()])).toEqual(['7e8ccf7b-4c7e-4216-b79f-38117883d218', '7e8ccf7b-4c7e-4216-b79f-38117883d218'])
		expect(await currentBootId()).toBe('7e8ccf7b-4c7e-4216-b79f-38117883d218')
		expect(reads).toBe(1)
	})

	it('answers undefined after a failed read, and reads again only after the cooldown', async () => {
		let now = 1_000
		let reads = 0
		let answer: () => Promise<string | undefined> = async () => { throw new Error('sysctl timed out') }
		resetBootIdForTests({ read: () => { reads += 1; return answer() }, now: () => now })
		expect(await currentBootId()).toBeUndefined()
		now += BOOT_ID_RETRY_COOLDOWN_MS - 1
		expect(await currentBootId()).toBeUndefined()
		expect(reads).toBe(1)
		answer = async () => 'not a boot id'
		now += 1
		expect(await currentBootId()).toBeUndefined()
		expect(reads).toBe(2)
		answer = async () => '7e8ccf7b-4c7e-4216-b79f-38117883d218'
		now += BOOT_ID_RETRY_COOLDOWN_MS
		expect(await currentBootId()).toBe('7e8ccf7b-4c7e-4216-b79f-38117883d218')
		now += 10 * BOOT_ID_RETRY_COOLDOWN_MS
		expect(await currentBootId()).toBe('7e8ccf7b-4c7e-4216-b79f-38117883d218')
		expect(reads).toBe(3)
	})
})

describe('recordedOnAnotherHost', () => {
	it('names another host only for a record whose hostname differs', () => {
		expect(recordedOnAnotherHost({ hostname: 'elsewhere' }, 'here')).toBe(true)
		expect(recordedOnAnotherHost({ hostname: 'here' }, 'here')).toBe(false)
		for (const record of [undefined, null, '', 5, {}, { hostname: 7 }])
			expect(recordedOnAnotherHost(record, 'here')).toBe(false)
	})
})

describe('isFromEarlierBoot', () => {
	const boot = 1_800_000_000_000
	const current = '7e8ccf7b-4c7e-4216-b79f-38117883d218'
	const beforeBoot = { mtimeMs: boot - 60_000 }
	const sinceBoot = { mtimeMs: boot + 60_000 }

	it('decides by the recorded boot identifier, whatever the modification time says', () => {
		expect(isFromEarlierBoot({ bootId: current }, beforeBoot, current, boot)).toBe(false)
		expect(isFromEarlierBoot({ bootId: current.toUpperCase() }, beforeBoot, current, boot)).toBe(false)
		expect(isFromEarlierBoot({ bootId: randomUUID() }, sinceBoot, current, boot)).toBe(true)
	})

	it('never calls the record of another host stale by boot', () => {
		const elsewhere = `${hostname()}-elsewhere`
		expect(isFromEarlierBoot({ hostname: elsewhere, bootId: randomUUID() }, beforeBoot, current, boot)).toBe(false)
		expect(isFromEarlierBoot({ hostname: elsewhere }, beforeBoot, current, boot)).toBe(false)
		expect(isFromEarlierBoot({ hostname: hostname(), bootId: randomUUID() }, sinceBoot, current, boot)).toBe(true)
	})

	it('falls back to the modification time without a usable recorded or current identifier', () => {
		for (const record of [undefined, null, 5, {}, { bootId: 7 }, { bootId: 'not-a-boot-id' }]) {
			expect(isFromEarlierBoot(record, beforeBoot, current, boot)).toBe(true)
			expect(isFromEarlierBoot(record, sinceBoot, current, boot)).toBe(false)
		}
		expect(isFromEarlierBoot({ bootId: randomUUID() }, sinceBoot, undefined, boot)).toBe(false)
		expect(isFromEarlierBoot({ bootId: randomUUID() }, beforeBoot, undefined, boot)).toBe(true)
	})

	it.skipIf(!['linux', 'darwin'].includes(process.platform))('reads the boot identifier of this host once, as a lowercase UUID', async () => {
		expect(BOOT_ID).toMatch(/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/u)
		expect(await currentBootId()).toBe(BOOT_ID)
	})
})
