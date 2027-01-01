import { rm } from 'node:fs/promises'

import { afterEach, expect, it, vi } from 'vitest'

import { randomGaps } from './support/random-gaps'
import { rng } from './support/random-spec'
import { claimSpace } from './support/state-claim'

// 隨機的規格，值之間差一個數：引擎的結論和窮舉比（`support/random-gaps.ts`）。多跑的時候用 `SPECDESK_TEST_SEED`、`SPECDESK_TEST_COUNT`。

vi.setConfig({ testTimeout: 300_000 })
const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const FIRST = Number(process.env.SPECDESK_TEST_SEED ?? 1)
const COUNT = Number(process.env.SPECDESK_TEST_COUNT ?? 40)

it(`種子 ${FIRST} 開始的 ${COUNT} 份不說錯`, async () => {
	const found: string[] = []
	const counts: Record<string, number> = {}
	for (let seed = FIRST; seed < FIRST + COUNT; seed++) {
		const spec = randomGaps(rng(seed))
		const space = await claimSpace(cleanup, spec.operations, Object.fromEntries(spec.claims.map((claim, index) => [`c${index}`, claim.json])))
		for (const [index, { kind, counter }] of spec.claims.entries()) {
			const answer = space.ask(`c${index}`)
			const [status] = answer.split(' ')
			const key = `${spec.product ? 'product' : 'linear'} ${counter ? 'wrong' : 'right'} ${status}`
			counts[key] = (counts[key] ?? 0) + 1
			if ((status === 'holds' && counter) || (status === 'fails' && !counter) || answer.includes('replay_mismatch')) found.push(`${seed}/c${index} ${kind}: ${answer}`)
		}
	}
	if (process.env.SPECDESK_TEST_SEED) console.log(counts)
	expect(found).toEqual([])
	// 抽得到會錯的，而且多半查得出來。
	expect(counts['linear wrong fails'] ?? 0).toBeGreaterThan(COUNT)
	expect(counts['linear right holds'] ?? 0).toBeGreaterThan(COUNT / 4)
})
