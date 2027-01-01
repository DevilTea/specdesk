import { rm } from 'node:fs/promises'

import { afterEach, expect, it, vi } from 'vitest'

import { randomApart } from './support/random-apart'
import { rng } from './support/random-spec'
import { claimSpace } from './support/state-claim'

// 沒有列「不同的編號之間當成不會重複」的成立，讓編號可以相同時也找不到反例（17 §5.3〔D559〕；`support/random-apart.ts`）。

vi.setConfig({ testTimeout: 1_200_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const FIRST = Number(process.env.SPECDESK_TEST_SEED ?? 71_000)
const COUNT = Number(process.env.SPECDESK_TEST_COUNT ?? 20)

it(`種子 ${FIRST} 開始的 ${COUNT} 份`, async () => {
	const found: string[] = []
	const count = { proven: 0, listed: 0, needed: 0 }
	for (let seed = FIRST; seed < FIRST + COUNT; seed++) {
		const spec = randomApart(rng(seed))
		const space = await claimSpace(cleanup, spec.operations, Object.fromEntries(spec.claims.map((claim, index) => [`c${index}`, claim])))
		for (const index of spec.claims.keys()) {
			const options = { maxTime: 3_000, maxStates: 30_000 }
			const answer = space.answer(`c${index}`, options)
			if (answer.status !== 'holds') continue
			const listed = answer.limits.some(limit => limit.kind === 'names_apart')
			const most = Object.fromEntries([...space.limits(`c${index}`, options).join('\n').matchAll(/^([ab]s)<=(\d+)$/gmu)].map(([, list, rows]) => [list, Number(rows)]))
			const clashes = spec.clashes(index, most)
			count[listed ? 'listed' : 'proven']++
			if (clashes) count.needed++
			if (clashes && !listed) found.push(`${seed}/c${index}`)
		}
	}
	if (process.env.SPECDESK_TEST_SEED !== undefined) console.log(JSON.stringify(count))
	expect(found).toEqual([])
	// 兩種都要出現，不然什麼都沒有比到。
	expect(Math.min(count.proven, count.needed)).toBeGreaterThan(0)
})
