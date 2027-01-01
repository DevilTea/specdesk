import { rm } from 'node:fs/promises'

import { afterEach, expect, it, vi } from 'vitest'

import { rng } from './support/random-spec'
import { randomTexts } from './support/random-texts'
import { claimSpace } from './support/state-claim'

// 有樣式、有長度的文字：引擎說成立或不成立的，和走完每一個狀態的答案一樣（17 §1.1、§5.1〔D564 (4)(5)〕；`support/random-texts.ts`）。

vi.setConfig({ testTimeout: 1_200_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const FIRST = Number(process.env.SPECDESK_TEST_SEED ?? 1)
const COUNT = Number(process.env.SPECDESK_TEST_COUNT ?? 25)

it(`種子 ${FIRST} 開始的 ${COUNT} 份`, async () => {
	const wrong: string[] = []
	const count = { holds: 0, fails: 0, undecided: 0 }
	for (let seed = FIRST; seed < FIRST + COUNT; seed++) {
		const spec = randomTexts(rng(seed))
		const space = await claimSpace(cleanup, spec.operations, Object.fromEntries(spec.claims.map((claim, index) => [`c${index}`, claim])))
		for (const index of spec.claims.keys()) {
			const answer = space.answer(`c${index}`, { maxTime: 5_000 })
			const { status } = answer
			count[status]++
			if (status !== 'undecided' && status !== spec.truth(index)) wrong.push(`${seed}/c${index} ${status} ${spec.shown}`)
		}
	}
	if (process.env.SPECDESK_TEST_SEED !== undefined) console.log(JSON.stringify(count))
	expect(wrong).toEqual([])
	// 兩種都要出現，不然什麼都沒有比到。
	expect(Math.min(count.holds, count.fails)).toBeGreaterThan(0)
})
