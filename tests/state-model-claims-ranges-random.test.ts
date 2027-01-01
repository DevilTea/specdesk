import { rm } from 'node:fs/promises'

import { afterEach, expect, it, vi } from 'vitest'

import { randomRanges } from './support/random-ranges'
import { rng } from './support/random-spec'
import { claimSpace } from './support/state-claim'

// 隨機的規格，值存進寬窄不同的型別：走得到放不下的那一次時不能有確定的結論（`support/random-ranges.ts`）。多跑的時候用 `SPECDESK_TEST_SEED`、`SPECDESK_TEST_COUNT`。

vi.setConfig({ testTimeout: 300_000 })
const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const FIRST = Number(process.env.SPECDESK_TEST_SEED ?? 1)
const COUNT = Number(process.env.SPECDESK_TEST_COUNT ?? 40)

it(`種子 ${FIRST} 開始的 ${COUNT} 份不說錯`, async () => {
	const found: string[] = []
	const counts: Record<string, number> = {}
	for (let seed = FIRST; seed < FIRST + COUNT; seed++) {
		const { operations, claims } = randomRanges(rng(seed))
		const space = await claimSpace(cleanup, operations, Object.fromEntries(claims.map((claim, index) => [`c${index}`, claim.json])))
		for (const [index, { lossy }] of claims.entries()) {
			const answer = space.ask(`c${index}`)
			const [status] = answer.split(' ')
			counts[`${lossy ? 'lossy' : 'fine'} ${status}`] = (counts[`${lossy ? 'lossy' : 'fine'} ${status}`] ?? 0) + 1
			if (lossy ? !answer.includes('value_out_of_type') : status === 'fails') found.push(`${seed}/c${index} ${lossy}: ${answer}`)
		}
	}
	if (process.env.SPECDESK_TEST_SEED) console.log(counts)
	expect(found).toEqual([])
	expect(counts['lossy undecided'] ?? 0).toBeGreaterThan(COUNT / 3)
	expect(counts['fine holds'] ?? 0).toBeGreaterThan(COUNT / 8)
})
