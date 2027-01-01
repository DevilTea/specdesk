import { rm } from 'node:fs/promises'

import { afterEach, expect, it, vi } from 'vitest'

import { randomAlone } from './support/random-alone'
import { rng } from './support/random-spec'
import { claimSpace } from './support/state-claim'

// 隨機的規格，別的主體只有走到「不知道會變成什麼」時有關係：那時「走不到」「回不去」不是確定的（`support/random-alone.ts`）。多跑的時候用 `SPECDESK_TEST_SEED`、`SPECDESK_TEST_COUNT`。

vi.setConfig({ testTimeout: 300_000 })
const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const FIRST = Number(process.env.SPECDESK_TEST_SEED ?? 1)
const COUNT = Number(process.env.SPECDESK_TEST_COUNT ?? 40)

it(`種子 ${FIRST} 開始的 ${COUNT} 份不說錯`, async () => {
	const found: string[] = []
	const counts: Record<string, number> = {}
	for (let seed = FIRST; seed < FIRST + COUNT; seed++) {
		const { operations, claims } = randomAlone(rng(seed))
		const space = await claimSpace(cleanup, operations, Object.fromEntries(claims.map((claim, index) => [`c${index}`, claim.json])))
		for (const [index, { kind, verdict }] of claims.entries()) {
			const answer = space.ask(`c${index}`)
			const [status] = answer.split(' ')
			const { wrong, lost } = verdict(space.names(space.relevant(`c${index}`).operations.keys()))
			const key = `${lost ? 'lost' : wrong ? 'wrong' : 'right'} ${status}`
			counts[key] = (counts[key] ?? 0) + 1
			if (status === 'fails' ? !wrong || lost : status === 'holds' && (wrong || (lost && kind === 'recoverability'))) found.push(`${seed}/c${index} ${kind} ${JSON.stringify({ wrong, lost })}: ${answer}`)
		}
	}
	if (process.env.SPECDESK_TEST_SEED) console.log(counts)
	expect(found).toEqual([])
	expect(counts['lost undecided'] ?? 0).toBeGreaterThan(COUNT / 4)
	expect(counts['wrong fails'] ?? 0).toBeGreaterThan(COUNT / 4)
	expect(counts['right holds'] ?? 0).toBeGreaterThan(COUNT / 4)
})
