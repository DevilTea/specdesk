import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { contradictions, opposed } from './support/opposed'
import type { Verdict } from './support/random-claims'
import { rng } from './support/random-spec'
import { randomSubjects } from './support/random-subjects'
import { claimSpace, type ClaimSpace } from './support/state-claim'

// 好幾個主體互相影響的隨機小規格：引擎的結論和直接照 17 章寫的窮舉比（`support/random-subjects.ts`），同一份換一種寫法時答案也要一樣。同一件事用 `invariant` 和 `reachability` 各問一次，也不能互相矛盾（`support/opposed.ts`）。只看有沒有說錯；沒有查完的不算錯，但是不能太多。

vi.setConfig({ testTimeout: 300_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

/** 說錯了的話，是哪一種。窮舉沒有看完時（`open`），只有找到的才算數。 */
function wrong(kind: string, answer: string, { counter, open, lost }: Verdict, relevant: readonly string[]): string | undefined {
	const [holds, fails] = [answer.startsWith('holds'), answer.startsWith('fails')]
	if (holds && relevant.some(key => lost.has(key.replace(/[xy]$/u, ''))) && kind !== 'reachability') return 'holds'
	if (kind === 'reachability') return holds && counter && !open ? 'holds' : fails && !counter ? 'fails' : undefined
	if (kind === 'recoverability') return open ? undefined : holds && counter ? 'holds' : fails && !counter ? 'fails' : undefined
	return holds && counter ? 'holds' : fails && !counter && !open ? 'fails' : undefined
}

/** 從 60 開始：只放一個的那一段把「別的主體有沒有建立過不知道」改壞時，這 12 份裡抓得到（種子 62）。 */
const FIRST = Number(process.env.SPECDESK_TEST_SEED ?? 60)
const COUNT = Number(process.env.SPECDESK_TEST_COUNT ?? 12)
/** 主張說的那一種只間接影響別人的形狀，編號也可能是整數。 */
const LINKED = Number(process.env.SPECDESK_TEST_LINKED ?? 8)

describe('好幾個主體的隨機規格不說錯', () => {
	it.each([[COUNT, false], [LINKED, true]] as const)(`種子 ${FIRST} 開始的 %i 份，間接影響：%s`, async (total, linked) => {
		const found: string[] = []
		const short = new Set<string>()
		let concluded = 0
		let all = 0
		for (let seed = FIRST; seed < FIRST + total; seed++) {
			const spec = randomSubjects(rng(seed), undefined, 5, linked)
			const other = randomSubjects(rng(seed), rng(seed + 1_000_000), 5, linked)
			const spaces: ClaimSpace[] = []
			for (const { operations, claims } of [spec, other]) {
				const asked = Object.fromEntries(claims.map((claim, index) => [`c${index}`, claim.json]))
				const pairs = operations === spec.operations ? opposed(asked) : {}
				const space = await claimSpace(cleanup, operations, { ...asked, ...pairs })
				found.push(...contradictions(space, pairs, { maxTime: 1_000, maxStates: 10_000 }).map(item => `${seed}/${item}`))
				spaces.push(space)
			}
			const verdicts = spec.verdicts()
			for (const [index, claim] of spec.claims.entries()) {
				const answers = spaces.map(space => space.ask(`c${index}`, { maxTime: 3_000, maxStates: 30_000 }))
				if (!answers[0]!.startsWith('undecided')) concluded++
				all++
				for (const [at, answer] of answers.entries()) {
					const error = wrong(claim.kind, answer, verdicts[index]!, spaces[at]!.names(spaces[at]!.relevant(`c${index}`).operations.keys()))
					// 主體、清單或數字放多一點就看得到的，是已知的限定大小（strictness 第 55 列）；另外數，不能多。
					const later = () => [{ subjects: 4 }, { margin: 8 }, { subjects: 4, margin: 8 }].some(more => spaces[at]!.answer(`c${index}`, { ...more, maxTime: 20_000 }).status !== 'holds')
					if (error === 'holds' && later()) short.add(`${seed}/c${index} ${claim.kind}: ${answer}`)
					else if (error || answer.includes('replay_mismatch')) found.push(`${seed}/c${index} ${at} ${claim.kind}: ${answer}`)
				}
				if (new Set(answers.map(answer => answer.split(' ')[0])).size > 1 && !answers.some(answer => answer.includes('budget'))) found.push(`${seed}/c${index} ${claim.kind}: ${answers.join(' <> ')}`)
			}
		}
		expect(found).toEqual([])
		expect([...short].slice(0, Math.floor(total / 20))).toEqual([...short])
		// 量過的大約八成有結論。
		expect(concluded / all).toBeGreaterThan(0.6)
	})
})
