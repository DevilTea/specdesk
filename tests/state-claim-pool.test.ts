import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { runClaim, claimStatus, setClaimExecutor } from '../src/platform/semantic/claim-runner'
import { claimJob, type ClaimSubject } from '../src/platform/semantic/claim-slice'
import { ExpressionWorld, type WorldResource } from '../src/platform/semantic/expression-world'
import { readStateClaim } from '../src/platform/semantic/state-claim'
import { bundleClaimWorker } from '../src/server/checks/bundle-claim-worker.mjs'
import { createClaimPool, STATE_MEMORY_MB, STATE_PASS_LIMIT, type ClaimPool, type StateLimits } from '../src/server/checks/claim-pool'
import { useSlicedClaims } from './support/expressions'

// 狀態模型的主張在 worker 上的上限（17 §5.6 的 `budget`，計畫 §3.3）。驗收：
// (P1) 卡住、用太多 CPU、記憶體用完時停得掉，結果是沒有查完，寫出是哪一種；同樣的內容不再卡一次。
// (P2) 不影響別的主張：它們照樣有結果，照舊在沒有上限的 worker 上算。
// (P3) 記憶體的結果和那個 worker 之前算過什麼無關。
// (P4) 和別的主張交錯著要時，同一種的排在一起，不會每一個都換 worker；別的一直來時也輪得到。
//
// 上限的數字（`STATE_MEMORY_MB`）：31 條真實的主張各在新的 worker 上、照 heap 上限 32、48、64 MB… 由小到大跑，第一個算得完的是 32 MB 30 條、64 MB 1 條（C2）；CPU 最多 2.6 秒（C2），其他 1.4 秒以內
// （2027-01-01，Node 24.15、Apple Silicon）。另外三份用完 10 秒 CPU 的（3、5、8 個各自加一的計數器，走了 161,854、97,844、77,860 個狀態）：第一份 256 MB 不夠、512 MB 夠，另外兩份 128 MB 不夠、256 MB 夠。

const id = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`
const resource = (kind: string, n: number, data: Readonly<Record<string, unknown>>): WorldResource => ({ kind, id: id(n), deleted: false, data: data as WorldResource['data'] })
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const claim = (most: number) => ({ key: `c${most}`, kind: 'invariant', assert: { op: 'lte', args: [{ noun: id(1) }, int(most)] } })
const world = new ExpressionWorld([
	resource('noun', 1, { key: 'n', type: { type: 'integer', min: '0', max: '9' }, per: 'system', initial: '0' }),
	resource('rule', 2, { parent: id(9), expression: { formulas: { [id(20)]: { key: 'f', type: { type: 'integer' }, expression: { op: 'add', args: [{ noun: id(1) }, int(1)] } } }, claims: { [id(31)]: claim(1), [id(32)]: claim(2), [id(33)]: claim(3) } } }),
])
const state = (at: number): ClaimSubject => ({ kind: 'stateClaim', rule: id(2), claim: id(30 + at) })
const formula: ClaimSubject = { kind: 'definition', id: id(20) }

/** 開過的 worker 的 heap 上限；沒有設的是 undefined。 */
const opened = vi.hoisted(() => [] as (number | undefined)[])
vi.mock('node:worker_threads', async (original) => {
	const actual = await original<typeof import('node:worker_threads')>()
	class Worker extends actual.Worker {
		constructor(...given: ConstructorParameters<typeof actual.Worker>) {
			super(...given)
			opened.push(given[1]?.resourceLimits?.maxOldGenerationSizeMb)
		}
	}
	return { ...actual, default: { ...actual, Worker }, Worker }
})

let code: string
beforeAll(async () => { code = await bundleClaimWorker() }, 60_000)
const pools: ClaimPool[] = []
const pool = (source = code, limits?: StateLimits) => {
	const made = createClaimPool(source, limits)
	pools.push(made)
	setClaimExecutor(made.execute)
	return made
}
afterEach(async () => {
	useSlicedClaims()
	opened.length = 0
	await Promise.all(pools.splice(0).map(item => item.close()))
})

/** 假的 worker：狀態主張照 `body` 做（`most` 是主張裡的那個數），其他的馬上回答。 */
const fake = (body: string) => `const { parentPort } = require('node:worker_threads'); const kept = []; let served = 0; parentPort.on('message', ({ id, job }) => { served++; const done = value => parentPort.postMessage({ id, value }); if (job.subject.kind !== 'stateClaim') return done('ok'); const most = Number(job.subject.content.assert.args[1].literal.value); ${body} })`
const FILL = (mb: number) => `for (let at = 0; at < ${mb}; at++) kept.push(Array.from({ length: 131072 }, (_, index) => index + 0.5));`
const SMALL: StateLimits = { memoryMb: 64, cpuMs: 1500, watchMs: 50 }
const budget = (detail: string) => ({ rows: new Map(), states: 0, status: 'undecided', reasons: [{ code: 'budget', detail }] })

describe('狀態主張的上限', () => {
	it('真的 worker 算得出答案', async () => {
		pool()
		const answer = readStateClaim(await runClaim(world, state(1)))
		expect(answer.status === 'undecided' && answer.reasons.map(item => item.code)).toContain('construct_not_compared')
		expect(opened).toEqual([STATE_MEMORY_MB])
	}, 30_000)

	it.each([
		['停不下來的迴圈', 'for (;;) {}', 'cpu'],
		['記憶體一直長', 'for (;;) { kept.push(Array.from({ length: 1000 }, (_, index) => index + 0.5)) }', 'memory'],
	])('%s：停掉，結果是沒有查完，不重試也不再算一次', async (_, body, detail) => {
		pool(fake(body), SMALL)
		const [stuck, other] = await Promise.all([runClaim(world, state(1)), runClaim(world, formula)])
		expect(stuck).toEqual(budget(detail))
		expect(other).toBe('ok')
		expect(opened.filter(limit => limit === SMALL.memoryMb)).toHaveLength(1)
		// 已經有結果：再要一次、再看一次都不開 worker。
		const count = opened.length
		expect(claimStatus(world, state(1))?.status).toEqual({ state: 'done' })
		expect(await runClaim(world, state(1))).toEqual(budget(detail))
		expect(opened).toHaveLength(count)
		// 別的主張照樣算得出來。
		expect(await runClaim(world, formula)).toBe('ok')
	}, 30_000)

	it('前面算過的留著的記憶體不算在這一條上', async () => {
		pool(fake(`${FILL(40)} done(served)`), { ...SMALL, cpuMs: 20_000 })
		expect(await runClaim(world, state(1))).toBe(1)
		// 同一個 worker 放不下第二次：換新的，從頭算。
		expect(await runClaim(world, state(2))).toBe(1)
		expect(opened).toEqual([64, 64])
	}, 30_000)

	it('CPU 只算這一條用的，等別人的時間不算', async () => {
		const burn = (ms: number) => `const from = process.threadCpuUsage(); for (let used = 0; used < ${ms * 1000};) { for (let at = 0; at < 1e6; at++) kept[0] = Math.sqrt(at); const { user, system } = process.threadCpuUsage(from); used = user + system } done(most)`
		pool(fake(burn(400)), { ...SMALL, cpuMs: 900 })
		for (const at of [1, 2, 3]) expect(await runClaim(world, state(at))).toBe(at)
		expect(opened).toHaveLength(1)
		// 睡著不用 CPU。
		pool(fake('setTimeout(() => done(most), 1500)'), { ...SMALL, cpuMs: 500 })
		expect(await runClaim(world, state(1))).toBe(1)
	}, 30_000)

	it('別種主張照舊用沒有上限的 worker，也沒有人看著它', async () => {
		const { execute } = pool(fake('done(most)'), SMALL)
		const job = claimJob(world, formula).job
		expect(await execute(job)).toBe('ok')
		expect(await execute(job)).toBe('ok')
		expect(opened).toEqual([undefined])
		expect(await execute(claimJob(world, state(2)).job)).toBe(2)
		expect(await execute(job)).toBe('ok')
		expect(opened).toEqual([undefined, 64, undefined])
	}, 30_000)

	it('worker 因為別的原因死掉時照舊重試一次，再死就是沒有結果', async () => {
		pool(fake('process.exit(3)'), SMALL)
		await expect(runClaim(world, state(1))).rejects.toThrow('stopped twice')
		expect(claimStatus(world, state(1))?.status.state).toBe('unavailable')
		expect(opened).toEqual([64, 64])
	}, 30_000)

	it('交錯著要的排在一起算，不會一直換 worker（P4）', async () => {
		const { execute } = pool(fake('done(most)'), SMALL)
		const jobs = [claimJob(world, formula).job, claimJob(world, state(1)).job]
		const order: string[] = []
		await Promise.all(Array.from({ length: 30 }, async (_, at) => {
			const job = jobs[at % 2]!
			await execute({ ...job, key: String(at) })
			order.push(job.subject.kind)
		}))
		expect(opened).toEqual([undefined, 64])
		expect(order.lastIndexOf('definition')).toBeLessThan(order.indexOf('stateClaim'))
	}, 30_000)

	it('別種的一直來時，也輪得到狀態主張（P4）', async () => {
		const { execute } = pool(fake('done(most)'), SMALL)
		const [other, asked] = [claimJob(world, formula).job, claimJob(world, state(1)).job]
		let before = 0
		let found = false
		const others = Array.from({ length: STATE_PASS_LIMIT * 3 }, async () => {
			await execute(other)
			if (!found) before++
		})
		await execute(asked).then(() => { found = true })
		expect(before).toBeLessThanOrEqual(STATE_PASS_LIMIT + 2)
		await Promise.all(others)
	}, 30_000)
})
