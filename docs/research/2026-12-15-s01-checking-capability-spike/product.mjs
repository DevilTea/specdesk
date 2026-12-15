// S-01 實驗 1b：把計數器 member 的模型交給 specdesk 現有的 Lifecycle 管線（元素格式、檢查、整合層 lint、衍生路徑），
// 看現在的產品不改任何程式時接不接得住。
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

const root = process.env.SPECDESK_ROOT ?? fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/u, '')
const { importLegacyLifecycle } = await import(`${root}/src/platform/semantic/lifecycle-import.ts`)
const { checkLifecycle } = await import(`${root}/src/platform/semantic/lifecycle-check.ts`)
const { deriveLifecyclePaths } = await import(`${root}/src/platform/semantic/derived-paths.ts`)
const { lifecycleModelOf } = await import(`${root}/src/platform/semantic/lifecycle-model.ts`)

function model(limit, { finalCap = false } = {}) {
	const counter = { kind: 'fsm', id: 'retries', initial: 'c0', states: {} }
	for (let i = 0; i <= limit; i++) counter.states[`c${i}`] = i < limit ? { on: { inc: `c${i + 1}` } } : (finalCap ? { type: 'final' } : {})
	return {
		kind: 'composition',
		id: 'push',
		defs: {
			job: { kind: 'fsm', id: 'job', initial: 'idle', states: { idle: { on: { start: 'pushing' } }, pushing: { on: { succeed: 'done', fail: 'waiting' } }, waiting: { on: { retry: 'pushing', giveUp: 'failed' } }, done: { type: 'final' }, failed: { type: 'final' } } },
			retries: counter,
		},
		members: { job: 'job', retries: 'retries' },
		events: {
			start: [{ member: 'job', event: 'start' }],
			succeed: [{ member: 'job', event: 'succeed' }],
			fail: [{ member: 'job', event: 'fail' }],
			giveUp: [{ member: 'job', event: 'giveUp' }],
			retry: [{ member: 'job', event: 'retry' }, { member: 'retries', event: 'inc' }],
		},
		finalMembers: ['job'],
		assertions: {
			mustFinish: { kind: 'response', assert: { kind: 'final' }, within: 2 * limit + 3 },
			noRetryAtLimit: { kind: 'invariant', when: { kind: 'state', member: 'retries', is: `c${limit}` }, assert: { kind: 'not', of: { kind: 'enabled', event: 'retry' } } },
		},
	}
}

function shell(limit) {
	const events = {}
	for (const [key, title, initiator] of [['start', '開始推送', 'user'], ['succeed', '推送成功', 'service'], ['fail', '推送失敗', 'service'], ['giveUp', '放棄', 'user'], ['retry', '重試', 'user']]) events[key] = { title, initiator }
	const states = { 'job=idle': { narrative: '還沒推送' }, 'job=pushing': { narrative: '推送中', transient: true }, 'job=waiting': { narrative: '推送失敗，等待處理' }, 'job=done': { narrative: '已推送' }, 'job=failed': { narrative: '推送失敗，已放棄' } }
	for (let i = 0; i <= limit; i++) states[`retries=c${i}`] = { narrative: `已重試 ${i} 次` }
	return { events, states, assertions: { mustFinish: { necessary: true }, noRetryAtLimit: { necessary: true } } }
}

for (const [limit, finalCap] of [[3, false], [3, true], [10, false], [100, false], [1000, true]]) {
	const t0 = performance.now()
	const imported = importLegacyLifecycle({ subject: { title: '推送', summary: '把內容推送到遠端，失敗可以重試' }, model: model(limit, { finalCap }), ...shell(limit) })
	if (!imported.ok && !imported.value) {
		console.log(`N=${limit} 匯入失敗`, JSON.stringify(imported).slice(0, 1500))
		continue
	}
	const data = imported.value
	const check = checkLifecycle(data)
	const t1 = performance.now()
	const config = lifecycleModelOf(data).compiled.config
	const effects = deriveLifecyclePaths(config, { coverage: 'effects' })
	const global = deriveLifecyclePaths(config, { coverage: 'global', compact: true })
	console.log(`N=${limit} 上限狀態${finalCap ? '標成 final' : '不是 final'} | 檢查 ${check.status} ${(t1 - t0).toFixed(1)} ms | assertion ${check.assertions?.results.map(r => r.status).join(',')} | 衍生 effects ${effects.status} ${effects.paths.length} 條、global+compact ${global.status} ${global.paths.length} 條`)
	const byCode = {}
	for (const f of check.findings) (byCode[`${f.code}(${f.kind ?? f.level})`] ??= []).push(f.message.slice(0, 160))
	for (const [code, list] of Object.entries(byCode)) console.log(`   ${code} ×${list.length}: ${list[0]}`)
	if (limit === 3 && !finalCap) for (const p of effects.paths) console.log(`     ${p.events.length} 步 given[${p.given.length}] then[${p.then.length}]`)
}

// k 個互不相關的計數器（上限都是 3）在產品的上限下：快照數相乘。
console.log('== k 個獨立的計數器（上限 3），產品現有的上限')
for (const k of [1, 2, 3, 4, 5, 6, 7]) {
	const base = model(3, { finalCap: true })
	for (let i = 1; i < k; i++) {
		base.defs[`other${i}`] = { ...base.defs.retries, id: `other${i}` }
		base.members[`other${i}`] = `other${i}`
		base.events[`tick${i}`] = [{ member: `other${i}`, event: 'inc' }]
	}
	base.assertions = { noRetryAtLimit: base.assertions.noRetryAtLimit }
	const imported = importLegacyLifecycle({ subject: { title: '推送', summary: '把內容推送到遠端，失敗可以重試' }, model: base })
	const t0 = performance.now()
	const check = checkLifecycle(imported.value)
	const t1 = performance.now()
	const config = lifecycleModelOf(imported.value).compiled.config
	const effects = deriveLifecyclePaths(config, { coverage: 'effects' })
	const global = deriveLifecyclePaths(config, { coverage: 'global', compact: true })
	const incomplete = check.findings.filter(f => f.code === 'lifecycle.check_incomplete').length
	console.log(`k=${k} | 邏輯上的快照（算式 17×4^(k−1)） ${17 * 4 ** (k - 1)} | 檢查 ${check.status} ${(t1 - t0).toFixed(0)} ms，「檢查沒有完成」${incomplete} 筆 | 衍生 effects ${effects.status} ${effects.paths.length} 條、global+compact ${global.status}${global.reason ? `（${global.reason}）` : ''} ${global.paths.length} 條`)
}
