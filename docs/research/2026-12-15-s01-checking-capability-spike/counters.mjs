// S-01 實驗 1：有上限的計數器和列舉，寫成 composition 裡多一台 FSM member。
import { performance } from 'node:perf_hooks'
import { defineLifecycle, generateTestPlan, getLifecycleEnabledEventTable, getReachableStateCount, replayLifecycleEvents, verifyLifecycleAssertions } from 'bedrock/lifecycle'

function ms(fn) {
	const t = performance.now()
	const value = fn()
	return [value, performance.now() - t]
}

// 推送工作：失敗後可以重試。
const job = {
	kind: 'fsm',
	id: 'job',
	initial: 'idle',
	states: {
		idle: { on: { start: 'pushing' } },
		pushing: { on: { succeed: 'done', fail: 'waiting' } },
		waiting: { on: { retry: 'pushing', giveUp: 'failed' } },
		done: { type: 'final' },
		failed: { type: 'final' },
	},
}

// (a) 現況（D243）：次數用具名事件代表。
export const named = {
	kind: 'fsm',
	id: 'pushNamed',
	initial: 'idle',
	states: {
		idle: { on: { start: 'pushing' } },
		pushing: { on: { succeed: 'done', fail: 'waiting' } },
		waiting: { on: { retry: 'pushing', retryLimitReached: 'failed', giveUp: 'failed' } },
		done: { type: 'final' },
		failed: { type: 'final' },
	},
	assertions: {
		canFinish: { kind: 'recoverability', assert: { kind: 'final' } },
		mustFinish: { kind: 'response', assert: { kind: 'final' }, within: 9 },
	},
}

function counter(id, limit, event) {
	const states = {}
	for (let i = 0; i <= limit; i++) states[`c${i}`] = i < limit ? { on: { [event]: `c${i + 1}` } } : {}
	return { kind: 'fsm', id, initial: 'c0', states }
}

// (b) 計數器 member：公開事件 retry 同時送給 job.retry 和 retries.inc；計數器到上限時 inc 不可用，retry 就不可用。
export function counted(limit, counters = 1) {
	const defs = { job }
	const members = { job: 'job' }
	const retry = [{ member: 'job', event: 'retry' }]
	for (let k = 0; k < counters; k++) {
		defs[`counter${k}`] = counter(`counter${k}`, limit, 'inc')
		members[`n${k}`] = `counter${k}`
	}
	// 多個計數器時各自獨立：n0 數 retry，其餘各有自己的公開事件（模擬模型裡別處的計數）。
	const events = {
		start: [{ member: 'job', event: 'start' }],
		succeed: [{ member: 'job', event: 'succeed' }],
		fail: [{ member: 'job', event: 'fail' }],
		giveUp: [{ member: 'job', event: 'giveUp' }],
		retry: [...retry, { member: 'n0', event: 'inc' }],
	}
	for (let k = 1; k < counters; k++) events[`tick${k}`] = [{ member: `n${k}`, event: 'inc' }]
	return {
		kind: 'composition',
		id: 'pushCounted',
		defs,
		members,
		events,
		finalMembers: ['job'],
		assertions: {
			canFinish: { kind: 'recoverability', assert: { kind: 'final' } },
			// 最長的路徑：start、(fail、retry)×limit、fail、giveUp。
			mustFinish: { kind: 'response', assert: { kind: 'final' }, within: 2 * limit + 3 + (counters - 1) * limit },
			noRetryAtLimit: { kind: 'invariant', when: { kind: 'state', member: 'n0', is: `c${limit}` }, assert: { kind: 'not', of: { kind: 'enabled', event: 'retry' } } },
			limitReachable: { kind: 'reachability', assert: { kind: 'state', member: 'n0', is: `c${limit}` } },
		},
	}
}

function summarize(config, label) {
	const [definition, tDefine] = ms(() => defineLifecycle(config))
	if (!definition.valid) {
		console.log(`${label} | define 沒有完成：${definition.diagnostics.filter(item => item.severity !== 'warning').map(item => item.message).join('；')}（已列舉 ${definition.statistics?.materializedSnapshots ?? '?'} 個快照）`)
		return
	}
	const states = getReachableStateCount(definition)
	const [report, tVerify] = ms(() => verifyLifecycleAssertions(definition))
	const [effects, tEffects] = ms(() => generateTestPlan(definition, { coverage: { kind: 'effects' } }))
	const [global, tGlobal] = ms(() => generateTestPlan(definition, { coverage: { kind: 'global' }, compact: true }))
	const count = plan => plan.scopes ? plan.scopes.reduce((n, s) => n + (s.cases?.length ?? 0), 0) : plan.cases?.length
	const results = report.results.map(r => `${r.path.at(-1)}=${r.status}${r.maximumSteps === undefined ? '' : `(${r.maximumSteps})`}`).join(' ')
	console.log(`${label} | 快照 ${states} | define ${tDefine.toFixed(1)} ms | verify ${report.status} ${tVerify.toFixed(1)} ms work ${report.statistics?.work ?? '?'} | effects ${effects.status} ${count(effects)} 案例 ${tEffects.toFixed(1)} ms | global+compact ${global.status} ${count(global)} 案例 ${tGlobal.toFixed(1)} ms`)
	console.log(`   ${results}`)
	return definition
}

console.log(`node ${process.version}`)
console.log('== (a) 具名事件（D243 現況）')
const a = summarize(named, 'named')
// 模型擋不住第 4 次重試：
const walk = replayLifecycleEvents(a, ['start', 'fail', 'retry', 'fail', 'retry', 'fail', 'retry', 'fail', 'retry', 'fail', 'retry'])
console.log('   重試 5 次的路徑：', walk.status)

console.log('== (b) 計數器 member，一個計數器，上限 N')
for (const n of [1, 3, 5, 10, 50, 100, 500, 1000]) summarize(counted(n), `N=${n}`)
const b3 = defineLifecycle(counted(3))
const walk3 = replayLifecycleEvents(b3, ['start', 'fail', 'retry', 'fail', 'retry', 'fail', 'retry', 'fail', 'retry'])
console.log('   N=3，第 4 次重試：', walk3.status, JSON.stringify(walk3).slice(0, 300))

console.log('== (b) k 個獨立的計數器，上限都是 3')
for (const k of [1, 2, 3, 4, 6, 8]) summarize(counted(3, k), `k=${k}`)
console.log('== (b) k 個獨立的計數器，上限都是 10')
for (const k of [1, 2, 3, 4, 5]) summarize(counted(10, k), `k=${k}`)

// (c) 對照：同樣 k 個獨立的計數器，但拿掉 finalMembers（和需要它的 canFinish、mustFinish）。
// bedrock/lifecycle 對沒有 final 閘門的獨立乘積會做精確的相依分解，不用把乘積列舉出來。
function countedUngated(limit, counters) {
	const config = counted(limit, counters)
	delete config.finalMembers
	const { noRetryAtLimit, limitReachable } = config.assertions
	config.assertions = { noRetryAtLimit, limitReachable }
	return config
}
console.log('== (c) 對照：k 個獨立的計數器（上限 3），沒有 final 閘門')
for (const k of [4, 6, 8, 10]) {
	const [definition, tDefine] = ms(() => defineLifecycle(countedUngated(3, k)))
	if (!definition.valid) {
		console.log(`k=${k} | define 沒有完成`)
		continue
	}
	const [report, tVerify] = ms(() => verifyLifecycleAssertions(definition))
	console.log(`k=${k} | 邏輯上的快照 ${getReachableStateCount(definition)} | 實際建立的快照 ${definition.statistics?.materializedSnapshots ?? '?'} | define ${tDefine.toFixed(1)} ms | verify ${report.status} ${tVerify.toFixed(1)} ms | ${report.results.map(r => `${r.path.at(-1)}=${r.status}`).join(' ')}`)
}

// (d) 會歸零的計數器：成功後開始新的一輪（done 不是 final，可以再 start），成功時計數器歸零。
function countedWithReset(limit) {
	const retries = counter('retries', limit, 'inc')
	for (const state of Object.values(retries.states)) (state.on ??= {}).reset = 'c0'
	return {
		kind: 'composition',
		id: 'pushRounds',
		defs: {
			job: { kind: 'fsm', id: 'job', initial: 'idle', states: { idle: { on: { start: 'pushing' } }, pushing: { on: { succeed: 'idle', fail: 'waiting' } }, waiting: { on: { retry: 'pushing', giveUp: 'failed' } }, failed: { type: 'final' } } },
			retries,
		},
		members: { job: 'job', n0: 'retries' },
		events: {
			start: [{ member: 'job', event: 'start' }],
			succeed: [{ member: 'job', event: 'succeed' }, { member: 'n0', event: 'reset' }],
			fail: [{ member: 'job', event: 'fail' }],
			giveUp: [{ member: 'job', event: 'giveUp' }],
			retry: [{ member: 'job', event: 'retry' }, { member: 'n0', event: 'inc' }],
		},
		finalMembers: ['job'],
		assertions: {
			canFinish: { kind: 'recoverability', assert: { kind: 'final' } },
			mustFinish: { kind: 'response', assert: { kind: 'final' }, within: 2 * limit + 3 },
			// 每一輪仍然有上限：從「等待處理」出發，2N+1 步內一定離開這一輪（回到 idle 或放棄）。
			roundEnds: { kind: 'response', when: { kind: 'state', member: 'job', is: 'waiting' }, assert: { kind: 'any', of: [{ kind: 'state', member: 'job', is: 'idle' }, { kind: 'state', member: 'job', is: 'failed' }] }, within: 2 * limit + 1 },
			noRetryAtLimit: { kind: 'invariant', when: { kind: 'state', member: 'n0', is: `c${limit}` }, assert: { kind: 'not', of: { kind: 'enabled', event: 'retry' } } },
			limitReachable: { kind: 'reachability', assert: { kind: 'state', member: 'n0', is: `c${limit}` } },
		},
	}
}
console.log('== (d) 會歸零的計數器（成功後歸零，可以再開始新的一輪）')
for (const n of [3, 10, 100]) summarize(countedWithReset(n), `N=${n}`)
