import { execFile } from 'node:child_process'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { build } from 'esbuild'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { validateResources } from '../src/platform/derived-index/focused'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { setCheckLimits } from '../src/platform/semantic/check-limits'
import { claimInSlice } from '../src/platform/semantic/claim-job'
import { ClaimRunError, claimsSettled, releaseClaims, requestClaims, runClaim, setClaimExecutor, type ClaimControl, type ClaimUrgency } from '../src/platform/semantic/claim-runner'
import { claimJob, type ClaimJob, type ClaimSubject } from '../src/platform/semantic/claim-slice'
import { computeCoverage } from '../src/platform/semantic/coverage'
import { ruleSamplingFindings } from '../src/platform/semantic/expression-sampling'
import { ExpressionWorld, type WorldResource } from '../src/platform/semantic/expression-world'
import { ruleSpecMutation } from '../src/platform/semantic/spec-mutation'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { bundleClaimWorker } from '../src/server/checks/bundle-claim-worker.mjs'
import { createClaimPool, PASS_LIMIT, SLOW_MS, type ClaimPool } from '../src/server/checks/claim-pool'
import { expressionWorkspace, indexOf, useSlicedClaims, validate, write } from './support/expressions'
import { makeDirectoryOutsideGit } from './support/git'
import { keyViewOf } from './support/lifecycle-elements'

// 主張在 worker thread 算（D499，組 0a-1）。驗收：
// (A4) worker 算的結果和直接算相同，和順序、有沒有快取無關；預算的扣法相同。
// (A5) 算的時候處理請求的執行緒照樣做事。
// (A6) worker 死掉時重試一次，再死就丟錯；不快取，不能當成通過，下一次重新算；關閉時沒算完的也是丟錯。寫入的回應不能失敗，講明那幾個沒有結果。

const id = (n: number) => `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`
const int = (value: string) => ({ literal: { type: 'integer', value } })
const resource = (kind: string, n: number, data: Readonly<Record<string, unknown>>): WorldResource => ({ kind, id: id(n), deleted: false, data: data as WorldResource['data'], file: `semantic/${kind}s/${id(n)}.json` })

const is = (field: number) => ({ op: 'eq', args: [{ field: id(field) }, { literal: { type: 'boolean', value: true } }] })

/** 一個很慢的性質：明細很多筆的加總，證明要用完全部的工作量。 */
const SLOW = 40
const slowWorld = (limit = '1000', maxItems = 20) => new ExpressionWorld([
	resource('noun', 1, { key: 'rows', type: { type: 'list', maxItems, fields: [{ id: id(11), key: 'amount', type: { type: 'integer', min: '0', max: '100' } }, { id: id(12), key: 'paid', type: { type: 'boolean' } }, { id: id(13), key: 'gift', type: { type: 'boolean' } }] } }),
	resource('rule', 2, { parent: id(9), expression: {
		formulas: {
			[id(SLOW + 1)]: { key: 'paidTotal', type: { type: 'integer' }, expression: { op: 'sum', list: id(1), of: { field: id(11) }, where: is(12) } },
			[id(SLOW + 2)]: { key: 'total', type: { type: 'integer' }, expression: { op: 'sum', list: id(1), of: { field: id(11) }, where: { op: 'any', args: [is(12), is(13)] } } },
		},
		properties: { [id(SLOW)]: { key: 'paidAtMostTotal', assume: { op: 'lte', args: [{ formula: id(SLOW + 1) }, int(limit)] }, holds: { op: 'lte', args: [{ formula: id(SLOW + 1) }, { formula: id(SLOW + 2) }] } } },
	} }),
])
const property: ClaimSubject = { kind: 'definition', id: id(SLOW) }
const fast: ClaimSubject = { kind: 'definition', id: id(SLOW + 2) }

/** 開過幾個 worker。 */
const opened = vi.hoisted(() => ({ count: 0 }))
vi.mock('node:worker_threads', async (original) => {
	const actual = await original<typeof import('node:worker_threads')>()
	class Worker extends actual.Worker {
		constructor(...given: ConstructorParameters<typeof actual.Worker>) {
			super(...given)
			opened.count++
		}
	}
	return { ...actual, default: { ...actual, Worker }, Worker }
})

let code: string
beforeAll(async () => { code = await bundleClaimWorker() }, 60_000)
const pools: ClaimPool[] = []
const pool = (source = code) => {
	const opened = createClaimPool(source)
	pools.push(opened)
	return opened
}
afterEach(async () => {
	useSlicedClaims()
	await Promise.all(pools.splice(0).map(item => item.close()))
})

/** 假的 worker：照 `body` 回應。 */
const fake = (body: string) => `const { parentPort } = require('node:worker_threads'); parentPort.on('message', ({ id, job }) => { ${body} })`

/** 很多個小主張，每條 Rule 一個。 */
function many(count: number) {
	const world = new ExpressionWorld([
		resource('noun', 1, { key: 'n', type: { type: 'integer', min: '0', max: '9' } }),
		...Array.from({ length: count }, (_, at) => resource('rule', 1000 + at, { parent: id(9), expression: { formulas: { [id(100_000 + at)]: { key: `f${at}`, type: { type: 'integer' }, expression: { op: 'add', args: [{ noun: id(1) }, int(String(at))] } } } } })),
	])
	return { world, items: Array.from({ length: count }, (_, at) => ({ world, subject: { kind: 'definition' as const, id: id(100_000 + at) } })) }
}

describe('claims checked in a worker thread (D499)', () => {
	it('gives the result the claim has here, in any order, and keeps the calling thread free', async () => {
		const world = slowWorld()
		const { execute } = pool()
		let turns = 0
		const timer = setInterval(() => { turns++ }, 5)
		const started = performance.now()
		const [slow, quick] = await Promise.all([execute(claimJob(world, property)), execute(claimJob(world, fast))])
		const elapsed = performance.now() - started
		clearInterval(timer)
		// 用完預算的證明在 worker 裡算了一段時間，這個執行緒的計時器照樣跑。
		expect(elapsed).toBeGreaterThan(200)
		expect(turns).toBeGreaterThan(elapsed / 5 / 10)
		expect(slow).toMatchObject({ claims: { property: { status: 'sampled', proof: 'budget' } } })
		expect(slow).toEqual(await claimInSlice(claimJob(world, property)))
		const other = pool()
		expect(await other.execute(claimJob(world, fast))).toEqual(quick)
		expect(await other.execute(claimJob(world, property))).toEqual(slow)
	}, 60_000)

	it('reuses a result for the same content in another Workspace, computes it once at a time, and charges the same budget', async () => {
		const jobs: ClaimJob[] = []
		setClaimExecutor(async (job) => { jobs.push(job); return structuredClone(await claimInSlice(job)) })
		const spend = async (world: ExpressionWorld) => {
			const budget = { remaining: 200_000 }
			const findings = await ruleSamplingFindings(world, id(2), budget)
			return { findings, spent: 200_000 - budget.remaining }
		}
		const [first, second] = await Promise.all([spend(slowWorld()), spend(slowWorld())])
		expect(jobs).toHaveLength(3)
		const third = await spend(slowWorld())
		expect(jobs).toHaveLength(3)
		expect(first.spent).toBeGreaterThan(0)
		expect([second, third]).toEqual([first, first])
		// 沒有 worker 時在這裡算，結果和扣的預算相同。
		setClaimExecutor(undefined)
		expect(await spend(slowWorld())).toEqual(first)
	}, 60_000)

	it('checks the claim again on a new worker when the worker dies once', async () => {
		// 收到幾次記在兩邊共用的記憶體：第一次收到就死掉，換一個 worker 之後照常回應。
		const seen = new Int32Array(new SharedArrayBuffer(4))
		const { execute } = pool(fake('if (Atomics.add(job.seen, 0, 1) === 0) process.exit(7); parentPort.postMessage({ id, value: job.key })'))
		await expect(execute({ key: 'fine', seen } as unknown as ClaimJob)).resolves.toBe('fine')
		expect(seen[0]).toBe(2)
	})

	/** 照 `job.gate` 放行的主張：0 是等著，放行前佔住 worker；`job.starts` 記開始過幾次。 */
	const GATED = 'if (job.starts) Atomics.add(job.starts, 0, 1); if (job.gate) Atomics.wait(job.gate, 0, 0); parentPort.postMessage({ id, value: job.key })'
	const gated = (key: string) => {
		const gate = new Int32Array(new SharedArrayBuffer(4))
		const starts = new Int32Array(new SharedArrayBuffer(4))
		return { job: { key, content: key, gate, starts } as unknown as ClaimJob, starts: () => starts[0], release: () => { Atomics.store(gate, 0, 1); Atomics.notify(gate, 0) } }
	}
	const small = (key: string) => ({ key, content: key }) as unknown as ClaimJob

	it('does not make the small claims of others wait for a claim that takes long', async () => {
		const { execute } = pool(fake(GATED))
		const [first, second] = [gated('first'), gated('second')]
		const slow = [execute(first.job), execute(second.job)]
		try {
			// 兩個慢的主張都沒有放行，別人的小主張照樣一個接一個算完。
			for (const key of ['a', 'b', 'c']) expect(await execute(small(key))).toBe(key)
			await vi.waitFor(() => expect([first.starts(), second.starts()]).toEqual([1, 1]))
		}
		finally {
			first.release()
			second.release()
		}
		// 停掉的從頭算完：每個最多停一次，結果一樣。
		expect(await Promise.all(slow)).toEqual(['first', 'second'])
		expect(first.starts()).toBe(1)
		expect(second.starts()).toBe(2)
	}, 20_000)

	const control = (part: Partial<ClaimControl> = {}): ClaimControl => ({ started: () => {}, cancelled: () => {}, urgency: () => 'background', raised: () => {}, ...part })

	it('drops a claim nobody needs any more: a queued one never starts, and a running one gives its worker back', async () => {
		const { execute } = pool(fake(GATED))
		const [first, second, third] = [gated('first'), gated('second'), gated('third')]
		const started: string[] = []
		const stops: Record<string, () => void> = {}
		const run = (item: ReturnType<typeof gated>) => execute(item.job, control({ started: () => { started.push(item.job.key) }, cancelled: (stop) => { stops[item.job.key] = stop } }))
		const running = run(first)
		const refusedRunning = expect(running).rejects.toBeInstanceOf(ClaimRunError)
		const kept = run(second)
		const queued = run(third)
		const refusedQueued = expect(queued).rejects.toBeInstanceOf(ClaimRunError)
		try {
			await vi.waitFor(() => expect(first.starts()).toBe(1))
			stops.third!()
			stops.first!()
			await Promise.all([refusedRunning, refusedQueued])
			// 讓出來的 worker 給別的主張用；停掉的不重試。
			expect(await execute(small('other'))).toBe('other')
		}
		finally { second.release() }
		expect(await kept).toBe('second')
		expect(first.starts()).toBe(1)
		expect(third.starts()).toBe(0)
		expect(started).not.toContain('third')
	})

	it('opens no worker for claims that are stopped together, however many are queued', async () => {
		// 第一個停在 worker 上，其他的排隊。
		setClaimExecutor(pool(fake('setTimeout(() => parentPort.postMessage({ id, value: { cost: 1 } }), 100)')).execute)
		const before = opened.count
		const { world, items } = many(400)
		await requestClaims('x', items)
		expect(opened.count - before).toBe(1)
		releaseClaims('x')
		await new Promise(resolve => setImmediate(resolve))
		expect(opened.count - before).toBe(1)
		// 停完之後照常算別的，只多開一個。
		await runClaim(world, items[0]!.subject, () => undefined)
		expect(opened.count - before).toBe(2)
	})

	it('checks a claim somebody waits for before the background ones, moves a queued one up when somebody starts to wait, and still reaches the background', async () => {
		const { execute } = pool(fake(GATED))
		const first = gated('first')
		const started: string[] = []
		const levels = new Map<string, ClaimUrgency>()
		const raise = new Map<string, () => void>()
		const run = (key: string, level: ClaimUrgency, job = small(key)) => {
			levels.set(key, level)
			return execute(job, control({ started: () => { started.push(key) }, urgency: () => levels.get(key)!, raised: (changed) => { raise.set(key, changed) } }))
		}
		const all = [run('first', 'background', first.job), ...['b1', 'b2', 'b3'].map(key => run(key, 'background')), run('w1', 'wait'), run('w2', 'wait')]
		const reads = Array.from({ length: PASS_LIMIT + 1 }, (_, at) => `r${at}`)
		all.push(...reads.map(key => run(key, 'read')))
		// 在背景排在最後的，有人開始等。
		levels.set('b3', 'read')
		raise.get('b3')!()
		first.release()
		await Promise.all(all)
		const order = started.slice(1)
		expect(order.slice(0, PASS_LIMIT)).toEqual(reads.slice(0, PASS_LIMIT))
		// 越過 PASS_LIMIT 次之後輪到背景的，再輪到 wait 的，讀取的一直在前面。
		expect(order.slice(PASS_LIMIT, PASS_LIMIT + 2)).toEqual(['b1', 'w1'])
		expect(order.indexOf('b3')).toBeLessThan(order.indexOf('b2'))
		expect(order.indexOf('b3')).toBeLessThan(order.indexOf('w2'))
	})

	it('leaves the second worker to claims somebody waits for', async () => {
		const { execute } = pool(fake(GATED))
		const slow = [gated('slow 1'), gated('slow 2')]
		const before = opened.count
		const background = slow.map(item => execute(item.job, control()))
		try {
			await vi.waitFor(() => expect(slow[0]!.starts()).toBe(1))
			// 久到第一個已經算慢的：背景的第二個還是等著，有人在等的馬上有 worker。
			await new Promise(resolve => setTimeout(resolve, SLOW_MS + 50))
			expect(await execute(small('read'), control({ urgency: () => 'read' }))).toBe('read')
			expect(slow[1]!.starts()).toBe(0)
		}
		finally { for (const item of slow) item.release() }
		expect(await Promise.all(background)).toEqual(['slow 1', 'slow 2'])
		expect(slow.map(item => item.starts())).toEqual([1, 1])
		expect(opened.count - before).toBe(2)
	})

	it('tells the pool who waits: a read, a wait for many, or nobody', async () => {
		const { world, items } = many(3)
		const seen: { key: string; now: () => ClaimUrgency; raised: number }[] = []
		const done: (() => void)[] = []
		setClaimExecutor((job, given) => new Promise((resolve) => {
			const entry = { key: job.key, now: given!.urgency, raised: 0 }
			given!.raised(() => { entry.raised++ })
			seen.push(entry)
			done.push(() => resolve({ cost: 1 }))
		}))
		const keys = await requestClaims('x', items.slice(0, 2))
		expect(seen.map(item => item.now())).toEqual(['background', 'background'])
		let leave!: () => void
		const waiting = claimsSettled(keys.slice(1), new Promise<void>((resolve) => { leave = resolve }))
		expect(seen.map(item => [item.now(), item.raised])).toEqual([['background', 0], ['wait', 1]])
		const reading = runClaim(world, items[1]!.subject, () => undefined)
		const fresh = runClaim(world, items[2]!.subject, () => undefined)
		expect(seen.map(item => [item.now(), item.raised])).toEqual([['background', 0], ['read', 2], ['read', 0]])
		leave()
		await waiting
		done[1]!()
		done[2]!()
		await Promise.all([reading, fresh])
		expect(seen[0]!.now()).toBe('background')
		done[0]!()
	})

	it('wakes a waiting claim up even when the clock passes the limit between two looks (D499)', async () => {
		const { execute } = pool(fake(GATED))
		const held = gated('held')
		const clock = vi.spyOn(performance, 'now')
		try {
			// 每看一次時鐘就走 100 毫秒：第二個主張排進來時，前一眼還不算慢，再看一眼就超過了。
			let time = 0
			clock.mockImplementation(() => time += 100)
			const slow = execute(held.job)
			expect(await execute(small('a'))).toBe('a')
			held.release()
			expect(await slow).toBe('held')
		}
		finally {
			clock.mockRestore()
			held.release()
		}
	}, 10_000)

	it('sends the content again when the worker no longer has it', async () => {
		const { execute } = pool(fake('parentPort.postMessage(job.resources ? { id, value: job.resources } : { id, missing: true })'))
		const job = { key: 'k', content: 'same', resources: ['the content'] } as unknown as ClaimJob
		expect([await execute(job), await execute(job)]).toEqual([['the content'], ['the content']])
	})

	it('checks a claim under the limits of the job, not of the worker', async () => {
		const { execute } = pool()
		const status = async (proofCases: number) => {
			setCheckLimits({ lifecycleWork: 4_000_000, proofCases })
			const { claims } = await execute(claimJob(slowWorld('10', 2), property)) as { claims: { property: { status: string } } }
			return claims.property.status
		}
		try { expect([await status(1), await status(4096), await status(1)]).toEqual(['sampled', 'proved', 'sampled']) }
		finally { setCheckLimits(undefined) }
	}, 60_000)

	it('does not let one caller change a result the others share', async () => {
		setClaimExecutor(async () => ({ list: [{ value: 1 }] }))
		const world = slowWorld()
		const found = await runClaim(world, fast, () => ({ list: [{ value: 0 }] }))
		expect(() => { found.list[0]!.value = 2 }).toThrow(TypeError)
		expect(await runClaim(world, fast, () => ({ list: [{ value: 0 }] }))).toEqual({ list: [{ value: 1 }] })
	})

	it('does not keep the process alive when there is nothing to check', async () => {
		const directory = await makeDirectoryOutsideGit('specdesk-claims-')
		try {
			// 用過 worker、沒有呼叫 close 的程序自己結束。
			const program = await build({ stdin: { contents: `import { createClaimPool } from './src/server/checks/claim-pool'\nconst pool = createClaimPool(${JSON.stringify(fake('parentPort.postMessage({ id, value: job.key })'))})\npool.execute({ key: 'done', content: 'c' }).then(value => console.log(value))`, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', tsconfigRaw: {}, write: false })
			const file = join(directory, 'program.cjs')
			await writeFile(file, program.outputFiles[0]!.text)
			const { stdout } = await promisify(execFile)(process.execPath, [file], { timeout: 15_000 })
			expect(stdout.trim()).toBe('done')
		}
		finally { await rm(directory, { recursive: true, force: true }) }
	}, 30_000)

	it('gives an error, not a result, when the worker dies twice, and goes on with the other claims', async () => {
		const { execute } = pool(fake('if (job.key === "dies") process.exit(7); parentPort.postMessage({ id, value: job.key })'))
		const dying = execute({ key: 'dies' } as unknown as ClaimJob)
		const next = execute({ key: 'next' } as unknown as ClaimJob)
		await expect(dying).rejects.toBeInstanceOf(ClaimRunError)
		await expect(next).resolves.toBe('next')
	})

	it('does not keep a failure: a validation that needs the claim fails, and the next one checks it again', async () => {
		let dead = true
		setClaimExecutor(async (job) => {
			if (dead) throw new ClaimRunError('no result')
			return claimInSlice(job)
		})
		const world = slowWorld()
		await expect(ruleSamplingFindings(world, id(2), { remaining: 200_000 })).rejects.toBeInstanceOf(ClaimRunError)
		await expect(runClaim(world, fast, () => 'here')).rejects.toBeInstanceOf(ClaimRunError)
		dead = false
		expect(await ruleSamplingFindings(world, id(2), { remaining: 200_000 })).toEqual([])
	}, 60_000)

	it('says in the answer of a write that there is no result, keeps the other diagnostics, and refuses a whole validation', async () => {
		const cleanup: string[] = []
		try {
			const { engine } = await expressionWorkspace(cleanup)
			const { aliases } = await write(engine, [
				{ op: 'create', kind: 'noun', data: { key: 'count', title: '數量', definition: '數量。', type: { type: 'integer', min: '0', max: '9' } } },
				{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
				{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '多 1 個。', expression: { formulas: { next: { type: { type: 'integer', min: '0', max: '9' }, expression: { op: 'add', args: [{ noun: 'count' }, int('1')] } } } } } },
			])
			const focused = () => engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [`semantic/rules/${aliases['tmp:r']!}.json`]))
			expect((await focused()).map(item => [item.kind, item.code])).toEqual([['knownContradiction', 'formula.result_out_of_range'], ['information', 'semantic.text_number_unmarked']])
			setClaimExecutor(async () => { throw new ClaimRunError('no result') })
			expect((await focused()).map(item => [item.kind, item.code, item.path])).toEqual([['checkIncomplete', 'formula.sampling_incomplete', '/expression'], ['information', 'semantic.text_number_unmarked', '/statement/0/text']])
			await expect(validate(engine)).rejects.toBeInstanceOf(ClaimRunError)
		}
		finally { await Promise.all(cleanup.map(path => rm(path, { recursive: true, force: true }))) }
	}, 30_000)

	it('computes the coverage of the same commit again after a claim had no result', async () => {
		const cleanup: string[] = []
		try {
			const { engine } = await expressionWorkspace(cleanup)
			const lamp = keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never)
			const { aliases } = await write(engine, [
				{ op: 'create', kind: 'noun', data: { key: 'count', title: '數量', definition: '數量。', type: { type: 'integer', min: '0', max: '9' } } },
				{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
				{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: lamp },
				{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '亮的時候不多。', anchors: [{ lifecycleId: 'tmp:lamp', kind: 'invariant', state: 'on', predicate: 'few' }], expression: { predicates: { few: { predicate: { op: 'lte', args: [{ noun: 'count' }, int('9')] } } } } } },
				{ op: 'create', kind: 'scenario', data: { title: '算', when: ['算'], then: ['看到'], demonstrates: ['tmp:r'], examples: { inputs: ['count'], expects: ['few'], rows: [{ title: '五', source: 'requirement', values: { count: '5' }, expect: { few: true } }] } } },
			])
			const index = await indexOf(engine)
			setClaimExecutor(async () => { throw new ClaimRunError('no result') })
			await expect(computeCoverage(index)).rejects.toBeInstanceOf(ClaimRunError)
			await expect(ruleSpecMutation(index, aliases['tmp:r']!)).rejects.toBeInstanceOf(ClaimRunError)
			useSlicedClaims()
			expect((await computeCoverage(index)).rows).toHaveLength(1)
			expect((await ruleSpecMutation(index, aliases['tmp:r']!)).counts.mutants).toBeGreaterThan(0)
		}
		finally { await Promise.all(cleanup.map(path => rm(path, { recursive: true, force: true }))) }
	}, 30_000)

	it('passes on an error of the check without a second try', async () => {
		const { execute } = pool()
		const job = claimJob(slowWorld(), fast)
		await expect(execute({ ...job, subject: { kind: 'effect', operation: id(77), outcome: id(78), noun: id(79) } })).rejects.toThrow('the slice of the claim is too small')
	}, 30_000)

	it('leaves no claim waiting when it closes', async () => {
		const opened = pool(fake(''))
		const waiting = [opened.execute({ key: 'a' } as unknown as ClaimJob), opened.execute({ key: 'b' } as unknown as ClaimJob)]
		const settled = Promise.allSettled(waiting)
		await opened.close()
		expect((await settled).map(item => item.status === 'rejected' && item.reason instanceof ClaimRunError)).toEqual([true, true])
		await expect(opened.execute({ key: 'c' } as unknown as ClaimJob)).rejects.toBeInstanceOf(ClaimRunError)
	})
})
