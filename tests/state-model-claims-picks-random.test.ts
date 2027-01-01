import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { contradictions, opposed } from './support/opposed'
import { randomPicks } from './support/random-picks'
import { rng } from './support/random-spec'
import { claimSpace } from './support/state-claim'

// 別人先用 `fresh` 挑走一個值的隨機小規格：引擎的結論和直接照 17 章寫的窮舉比（`support/random-picks.ts`）。同一件事用 `invariant` 和 `reachability` 各問一次，也不能互相矛盾（`support/opposed.ts`）。只看有沒有說錯；沒有查完的不算錯，但是不能太多。

vi.setConfig({ testTimeout: 300_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

/** 從 144 開始的 12 份抓得到：只把整數算成挑走（144、147、155）、看不到的操作用掉值有限的文字時不列限定（144）、`for` 的值不試一開始就用掉的（147）、用不完的不看同一組的別的操作（152）、寫在公式和 `definedBy` 裡的固定的值沒有試（146）。242 另外抓得到決策表輸出的整數沒有試。 */
const FIRST = Number(process.env.SPECDESK_TEST_SEED ?? 144)
const COUNT = Number(process.env.SPECDESK_TEST_COUNT ?? 12)
const SEEDS = [...Array.from({ length: COUNT }, (_, at) => FIRST + at), ...(process.env.SPECDESK_TEST_SEED === undefined ? [242] : [])]

/** 先存進有關的名詞、再挑的形狀（`gated`）。從 13 開始的 8 份抓得到：`invariant`、`absence` 沒有放有關的名詞（13、16、20，D587 (13)）。 */
const GATED = Number(process.env.SPECDESK_TEST_GATED ?? 8)
const GATED_FIRST = Number(process.env.SPECDESK_TEST_SEED ?? 13)

describe('用 fresh 挑走值的隨機規格不說錯', () => {
	it.each<readonly [string, readonly number[], boolean]>([
		[`種子 ${FIRST} 開始的 ${COUNT} 份，共 ${SEEDS.length} 份`, SEEDS, false],
		[`先存進有關的名詞再挑：種子 ${GATED_FIRST} 開始的 ${GATED} 份`, Array.from({ length: GATED }, (_, at) => GATED_FIRST + at), true],
	])('%s', async (_, seeds, gated) => {
		const found: string[] = []
		let concluded = 0
		let all = 0
		for (const seed of seeds) {
			const spec = randomPicks(rng(seed), undefined, gated)
			const claims = Object.fromEntries(spec.claims.map((claim, index) => [`c${index}`, claim.json]))
			const pairs = opposed(claims)
			const space = await claimSpace(cleanup, spec.operations, { ...claims, ...pairs })
			found.push(...contradictions(space, pairs, { maxTime: 1_000, maxStates: 10_000 }).map(item => `${seed}/${item}`))
			const verdicts = spec.verdicts()
			for (const [index, { kind }] of spec.claims.entries()) {
				const answer = space.ask(`c${index}`, { maxTime: 3_000, maxStates: 30_000 })
				const { counter, open, unseen } = verdicts[index]!
				all++
				if (!answer.startsWith('undecided')) concluded++
				if ((answer.startsWith('holds') && counter) || (answer.startsWith('fails') && !counter && !open) || answer.includes('replay_mismatch') || (answer.startsWith('holds') && unseen && !space.limits(`c${index}`, { maxTime: 3_000, maxStates: 30_000 }).some(limit => limit.startsWith('names_apart')))) found.push(`${seed}/c${index} ${kind}: ${answer}`)
			}
		}
		expect(found).toEqual([])
		expect(concluded / all).toBeGreaterThan(0.3)
	})
})
