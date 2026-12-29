import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { rng } from './support/random-spec'
import { randomClaims, type RandomClaim, type Verdict } from './support/random-claims'
import { claimSpace } from './support/state-claim'

// 隨機的小規格：引擎的結論和直接照 17 章寫的窮舉比（`support/random-claims.ts`）。只看有沒有說錯；沒有查完的不算錯，但是不能太多。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

/** 說錯了的話，是哪一種。窮舉沒有看完時（`open`），只有找到的才算數。`relevant` 裡的操作走得到不合型別的一步時（`lost`），之後什麼都不知道，不能說一直成立。 */
function wrong({ kind }: RandomClaim, answer: string, { counter, open, lost }: Verdict, relevant: readonly string[]): string | undefined {
	const [holds, fails] = [answer.startsWith('holds'), answer.startsWith('fails')]
	if (holds && relevant.some(key => lost.has(key)) && kind !== 'reachability') return 'holds'
	if (kind === 'reachability') return holds && counter && !open ? 'holds' : fails && !counter ? 'fails' : undefined
	if (kind === 'recoverability') return open ? undefined : holds && counter ? 'holds' : fails && !counter ? 'fails' : undefined
	return holds && counter ? 'holds' : fails && !counter && !open ? 'fails' : undefined
}

const FIRST = Number(process.env.SPECDESK_TEST_SEED ?? 1)
const COUNT = Number(process.env.SPECDESK_TEST_COUNT ?? 15)

/** 限定裡被封頂的數，型別自己都少寫一邊：封頂是照規則來的，不是該走到型別的上下限卻沒有走（D584 (2)）。 */
const openEnded = (limits: readonly string[], operations: readonly SemanticOperation[]): boolean => {
	const capped = limits.flatMap(limit => /^(\S+) capped$/u.exec(limit)?.[1] ?? [])
	return capped.length > 0 && capped.every(key => operations.some((item) => {
		const { key: own, type } = (item as unknown as { data?: { key?: string; type?: { min?: string; max?: string } } }).data ?? {}
		return own === key && (type?.min === undefined || type.max === undefined)
	}))
}

describe('隨機的規格不說錯', () => {
	it(`種子 ${FIRST} 開始的 ${COUNT} 份`, async () => {
		const found: string[] = []
		const counts: Record<string, number> = {}
		for (let seed = FIRST; seed < FIRST + COUNT; seed++) {
			const spec = randomClaims(rng(seed))
			const space = await claimSpace(cleanup, spec.operations, Object.fromEntries(spec.claims.map((claim, index) => [`c${index}`, claim.json])))
			const verdicts = spec.verdicts()
			for (const [index, claim] of spec.claims.entries()) {
				const answer = space.ask(`c${index}`, { maxTime: 3_000, maxStates: 20_000 })
				const [status] = answer.split(' ')
				counts[`${claim.kind} ${status}`] = (counts[`${claim.kind} ${status}`] ?? 0) + 1
				const error = wrong(claim, answer, verdicts[index]!, space.names(space.relevant(`c${index}`).operations.keys()))
				// 清單放多一點就看得到反例的，是已知的限定大小（strictness 第 55 列：被擋的那一步不會馬上讓比較翻面）；另外數，不能多。
				// 沒有上限的數先封頂，擋住了會讓別的數超出型別的那一步，也是同一列。
				const later = (key: string) => space.answer(key, { rows: 4, maxTime: 20_000 }).status !== 'holds' || (verdicts[index]!.lost.size > 0 && !verdicts[index]!.counter && openEnded(space.limits(key), spec.operations))
				if (error === 'holds' && later(`c${index}`)) counts.short = (counts.short ?? 0) + 1
				else if (error || answer.includes('replay_mismatch')) found.push(`${seed}/c${index} ${claim.kind}: ${answer}`)
			}
		}
		expect(found).toEqual([])
		expect(counts.short ?? 0).toBeLessThanOrEqual(COUNT / 20)
		expect(Object.entries(counts).filter(([key]) => key !== 'short' && !key.endsWith('undecided')).reduce((sum, [, count]) => sum + count, 0)).toBeGreaterThan(COUNT * 1.5)
	})
})
