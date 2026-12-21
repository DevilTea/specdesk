import { readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { defineLifecycle, getEnabledEvents, getReachableStates, transition, type ValidLifecycleDefinition } from 'bedrock/lifecycle'
import { afterEach, describe, expect, it } from 'vitest'

import { DIAGNOSTIC_KINDS } from '../src/domain/diagnostic-kinds'
import { validateResources } from '../src/platform/derived-index/focused'
import { buildDerivedIndex, clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { blocksMerge, validateDerivedIndex } from '../src/platform/derived-index/validate'
import type { LifecycleAnchor as Anchor } from '../src/platform/semantic/anchors'
import { applySemanticBatch } from '../src/platform/semantic/batch'
import { anchorCell, lifecycleFacts, necessaryAssertionFailures, type LifecycleView } from '../src/platform/semantic/coverage'
import { CHECK_LIMITS_DEFAULT, eventPathReplayWorkFor, LIFECYCLE_WORK_LIMIT_DEFAULT, LIFECYCLE_WORK_LIMIT_MIN, lifecycleAnalysisLimitsFor, setCheckLimits } from '../src/platform/semantic/check-limits'
import { lifecycleMemberDeclarations, type LifecycleData } from '../src/platform/semantic/lifecycle'
import { assertionKey, checkLifecycle, defineLifecycleModel } from '../src/platform/semantic/lifecycle-check'
import { validateLifecycleElements, type LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { LIFECYCLE_FINDING_LIST_LIMIT, lifecycleAnalysisLimits, lifecycleViews, lintLifecycle } from '../src/platform/semantic/lifecycle-lint'
import { lifecycleModelOf } from '../src/platform/semantic/lifecycle-model'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { nodeQuerySchema, nodeReadOptions } from '../src/server/semantic-http'
import { elementsOf, keyViewOf, lifecycleIds } from './support/lifecycle-elements'
import { makeStorageProject } from './support/storage-project'
import { HEAVY_TEST_TIMEOUT_MS } from './support/timeouts'

// 驗收依據（P1-19，docs/plan/phase-1.md）：結束條件 3 的前三點——
// - slice A 的最終模型：`defineLifecycle()` 有效（lifecycles.test.ts）。
// - D219 之前的變體：`escapeHatch` FAIL、最終模型 PASS（lifecycles.test.ts）；D218 之前的變體：`defineLifecycle()` 的 dead end warning
//   （lifecycles.test.ts）。整合層 lint 的輸出和試作紀錄（`out/a-07-final.lint.txt`、`out/a-variant-pre-D219.escape.txt`）逐行一致，
//   名稱照轉換後的格式對照（這個檔案）。
// - 空的狀態機被 lint 標出來，訊息照 D260 改成「不需要 Lifecycle，改寫成 Rule（或決策表）」（試作的 slice-c 輸出寫的是舊的
//   「改寫成 Contract／Clause」，只比對有沒有標出來）。
// 其他行為照 RFC：11 §7.4 的整合層檢查表（缺用語、過渡步驟只有一種結果、只用使用者無條件事件到不了 final 只檢查有 final 的
// 模型、折疊的非決定性）；11 §7.5 的檢視（每個 member 的狀態圖、依 fold 的抽象圖、可用事件表）；D265、D276 的四種診斷和 D296
// 的資訊；11 §7.2 的檢查預算。試作的原型在 docs/research/2026-12-02-spikes/spike-lifecycle/lib/（lint.mjs、escape.mjs、
// trivial.mjs、fold.mjs）。

const FIXTURES = join(import.meta.dirname, 'fixtures', 'lifecycles')
const SPIKE_OUT = join(import.meta.dirname, '..', 'docs', 'research', '2026-12-02-spikes', 'spike-lifecycle', 'out')
/** 測試裡可以改寫的 Lifecycle 內容；交給檢查之前用 {@link asData} 轉型。 */
type Data = { -readonly [Key in keyof Omit<LifecycleData, 'model'>]: Omit<LifecycleData, 'model'>[Key] } & { model: Record<string, unknown> }
const asData = (data: Data): LifecycleData => data as unknown as LifecycleData
const fixture = (name: string): Data => structuredClone((JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8')) as { data: Data }).data)
const spike = (name: string): string[] => readFileSync(join(SPIKE_OUT, name), 'utf8').split('\n').filter(line => line.trim() !== '')
const lint = (data: Data) => lintLifecycle(asData(data), defineLifecycleModel(data.model))
/**
 * 整合層 lint 本身在 Config 加外殼（編譯結果的形狀）上算，這裡的大部分測試直接用舊格式寫的資料；經過 `checkLifecycle`、儲存和 validate 的測試
 * 用匯入器轉成存放的元素格式（F-04b），位置是存放格式裡的 JSON pointer。
 */
const el = (data: Data): LifecycleElements => elementsOf(data as never)
const codes = (findings: readonly { code: string; path: string }[]) => findings.map(item => [item.code, item.path])

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

/** 單一 FSM，外殼寫齊用語；`extra` 覆寫外殼。 */
function fsm(states: Record<string, unknown>, initial: string, extra: Partial<Data> = {}): Data {
	const events = new Set<string>()
	for (const state of Object.values(states)) for (const event of Object.keys((state as { on?: Record<string, string> }).on ?? {})) events.add(event)
	return {
		subject: { title: '主體', summary: '測試用' },
		model: { kind: 'fsm', id: 'subject', initial, states },
		events: Object.fromEntries([...events].map(event => [event, { title: `發生 ${event}`, initiator: 'user' }])),
		states: Object.fromEntries(Object.keys(states).map(state => [state, { narrative: `在 ${state}` }])),
		...extra,
	} as Data
}

describe('the spike records of slice A, line by line (exit condition 3)', () => {
	/** `escape.mjs` 的輸出：第一行是可達狀態數、到不了 final 的總數和其中不是過渡步驟的數量，之後每個不是過渡步驟的狀態一行。 */
	function escapeRecord(name: string) {
		const [summary, ...rest] = spike(name)
		const match = /^可達狀態 (\d+)；只靠使用者的無條件事件到不了 final 的：(\d+)（其中不是過渡步驟的：(\d+)）$/u.exec(summary!)
		expect(match, name).not.toBeNull()
		return { reachable: Number(match![1]), stuck: Number(match![2]), stable: Number(match![3]), lines: rest.map(line => line.trim()) }
	}
	/** 和 `escape.mjs` 相同的寫法：snapshot 的 member 依字母排序，寫成 `member=state`。 */
	const stuckLine = (keys: readonly string[]) => `STUCK ${[...keys].sort().join(' ')}`

	it('lists the states a user alone cannot finish from in the pre-D219 variant exactly as out/a-variant-pre-D219.escape.txt', () => {
		const record = escapeRecord('a-variant-pre-D219.escape.txt')
		expect(record).toMatchObject({ reachable: 50, stuck: 14, stable: 2 })
		const result = lint(fixture('slice-a-pre-d219'))
		expect(result.userCannotFinish).toMatchObject({ reachable: record.reachable, stuck: record.stuck })
		expect(result.userCannotFinish!.stable.map(stuckLine)).toEqual(record.lines)
		const finding = result.findings.find(item => item.code === 'lifecycle.user_cannot_finish')!
		// D296：只列成資訊，不屬於四種。
		expect(finding).toMatchObject({ level: 'advisory', kind: 'information', path: '/model' })
		expect(finding.message).toContain('2 reachable state(s) that are not transient steps cannot reach a final state (14 of 50 reachable states')
		expect(finding.message).toContain('[approval=satisfied claim=clear lifecycle=open merge=unknown review=reviewable sync=inSync]')
	})

	it('lists the same for the final model as out/a-08-escape.txt (the escape hatch of D219 does not make it reach final)', () => {
		const record = escapeRecord('a-08-escape.txt')
		const result = lint(fixture('slice-a-final'))
		expect(result.userCannotFinish).toMatchObject({ reachable: record.reachable, stuck: record.stuck })
		expect(result.userCannotFinish!.stable.map(stuckLine)).toEqual(record.lines)
	})

	/** `lint.mjs` 的輸出：`single-exit  <id>/defs/<宣告>/<狀態>  只能經由 <事件> 離開 → <目標>`。 */
	function singleExitRecord(name: string) {
		return spike(name).map((line) => {
			const match = /^single-exit {2}changeSet\/defs\/(\w+)\/(\w+) {2}只能經由 (\w+) 離開 → (\w+)$/u.exec(line)
			expect(match, line).not.toBeNull()
			return { path: `/model/defs/${match![1]}/states/${match![2]}`, event: match![3], target: match![4] }
		})
	}

	it('matches out/a-07-final.lint.txt line by line, with serviceCrashed marked as an interrupt in the envelope (D300)', () => {
		const record = singleExitRecord('a-07-final.lint.txt')
		expect(record).toHaveLength(2)
		// 試作用 --ignore=crashed 不算崩潰事件；D300 之後 fixture 把 serviceCrashed 標成中斷（interrupt），模型不變。
		const data = fixture('slice-a-final')
		expect(data.events!.serviceCrashed).toMatchObject({ interrupt: true })
		const result = lint(data)
		expect(result.singleOutcome.map(step => ({ path: step.path, event: step.event, target: step.target }))).toEqual(record)
		expect(result.singleOutcome.map(step => step.key)).toEqual(['merge=fetching', 'merge=committing'])
		expect(result.findings.filter(item => item.code === 'lifecycle.single_outcome_step')).toEqual([
			expect.objectContaining({ level: 'advisory', kind: 'unfinished', path: '/model/defs/mergeAttempt/states/fetching', message: expect.stringContaining('merge=fetching has only one outcome: it is left only on fetched (to syncing)') }),
			expect.objectContaining({ path: '/model/defs/mergeAttempt/states/committing' }),
		])
	})

	it('counts the crash event as an outcome again once its interrupt mark is removed', () => {
		// 沒有標成中斷時，離開過渡步驟的每個事件都是一種結果：fetching 有 fetched、crashed 兩個，不算只有一種結果。
		const data = fixture('slice-a-final')
		data.events = { ...data.events, serviceCrashed: { title: '服務在 merge 中途崩潰後重新啟動', initiator: 'environment' } }
		expect(lint(data).singleOutcome).toEqual([])
	})

	it('flags the empty state machines of slice C with the D260 message, and not the resource model next to them', () => {
		const emptyDoc = el(fixture('slice-c-forced-empty'))
		const empty = checkLifecycle(emptyDoc)
		const flagged = empty.findings.find(item => item.code === 'lifecycle.empty_state_machine')!
		expect(flagged).toMatchObject({ level: 'advisory', kind: 'unfinished', path: `/machines/${emptyDoc.root}` })
		// 訊息照 D260：不需要 Lifecycle，改寫成 Rule（或決策表）；不再建議 Contract、Clause。
		expect(flagged.message).toMatch(/does not need a Lifecycle; write it as Rules \(or a decision table\)/u)
		expect(flagged.message).not.toMatch(/Contract|Clause/u)
		// 只有自我迴圈的反例（slice-c/02-forced-selfloop）：沒有 dead end，照樣是空的狀態機。
		const selfLoop = fsm({ valid: { on: { write: 'valid', validate: 'valid' } } }, 'valid')
		const selfLoopDoc = el(selfLoop)
		expect(codes(checkLifecycle(selfLoopDoc).findings)).toEqual([['lifecycle.empty_state_machine', `/machines/${selfLoopDoc.root}`]])
		// 對照組（slice-c/03-resource）：會改變狀態，不標。
		const resource = fsm({ absent: { on: { create: 'live' } }, live: { on: { write: 'live', rename: 'live', softDelete: 'softDeleted' } }, softDeleted: { on: { restore: 'live' } } }, 'absent')
		expect(checkLifecycle(el(resource)).findings).toEqual([])
		expect(lint(resource).empty).toBe(false)
	})
})

describe('missing wording (11 §7.4, D276)', () => {
	it('reports public events without a title or an initiator and states without a narrative, as unfinished', () => {
		const data = fsm({ closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } }, 'closed', {
			events: { open: { title: '開門' }, close: { initiator: 'user' } },
			states: { closed: { narrative: '關著' } },
		})
		const found = lint(data).findings
		expect(codes(found)).toEqual([['lifecycle.event_wording_missing', '/events/open'], ['lifecycle.event_wording_missing', '/events/close'], ['lifecycle.state_wording_missing', '/states/opened']])
		expect(found.every(item => item.kind === 'unfinished' && item.level === 'advisory')).toBe(true)
		expect(found[0]!.message).toContain('has no initiator')
		expect(found[1]!.message).toContain('has no title')
	})

	it('checks the public events of a composition and the state keys of nested member paths (D256), not member events', () => {
		const data: Data = {
			subject: { title: '巢狀', summary: '測試用' },
			model: {
				kind: 'composition',
				id: 'top',
				defs: {
					toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } },
					pair: { kind: 'composition', id: 'pair', members: { inner: 'toggle' }, events: { flip: [{ member: 'inner', event: 'flip' }] } },
				},
				members: { outer: 'pair', top: 'toggle' },
				events: { press: [{ member: 'outer', event: 'flip' }], tap: [{ member: 'top', event: 'flip' }] },
			},
			events: { press: { title: '按', initiator: 'user' } },
			states: { 'outer.inner=off': { narrative: '內層關' }, 'top=off': { narrative: '上層關' }, 'top=on': { narrative: '上層開' } },
		}
		expect(codes(lint(data).findings)).toEqual([['lifecycle.event_wording_missing', '/events/tap'], ['lifecycle.state_wording_missing', '/states/outer.inner=on']])
	})

	it('lists at most the limit per kind and folds the rest into one finding', () => {
		const states: Record<string, unknown> = {}
		const size = LIFECYCLE_FINDING_LIST_LIMIT + 5
		for (let index = 0; index < size; index++) states[`s${index}`] = { on: { next: `s${(index + 1) % size}` } }
		const data = fsm(states, 's0', { states: {} })
		const found = lint(data).findings
		expect(found.filter(item => item.code === 'lifecycle.state_wording_missing')).toHaveLength(LIFECYCLE_FINDING_LIST_LIMIT)
		expect(found.filter(item => item.code === 'lifecycle.more_findings')).toEqual([expect.objectContaining({ kind: 'unfinished', message: '5 more lifecycle.state_wording_missing findings are not listed.' })])
	})
})

describe('a transient step with only one outcome (11 §7.4, D276)', () => {
	it('flags a transient step left on one event only; self-loops, final states and steps that are not transient do not count', () => {
		const data = fsm({
			idle: { on: { start: 'working' } },
			working: { on: { done: 'idle', ping: 'working' } },
			checking: { on: { pass: 'idle', fail: 'idle' } },
			stuck: { on: { retry: 'stuck' } },
			end: { type: 'final' },
		}, 'idle')
		data.states = { ...data.states, working: { narrative: '做事中', transient: true }, checking: { narrative: '檢查中', transient: true }, stuck: { narrative: '卡住', transient: true } }
		// idle 只有一個出口但不是過渡步驟；checking 有兩種結果（同一個目標也是兩種）；stuck 只有自我迴圈（沒有出口，不是一種結果）。
		expect(lint(data).singleOutcome).toEqual([{ key: 'working', path: '/model/states/working', event: 'done', target: 'idle' }])
	})

	it('runs on the structure even when define() did not finish', () => {
		const data = fsm({ a: { on: { go: 'b' } }, b: { on: { back: 'a' } } }, 'a')
		data.states = { ...data.states, a: { narrative: 'a', transient: true } }
		const result = lintLifecycle(asData(data), defineLifecycle(data.model, { validation: { maxWork: 1 } }))
		expect(codes(result.findings)).toEqual([['lifecycle.single_outcome_step', '/model/states/a']])
		expect(result.empty).toBeUndefined()
	})
})

describe('states a user alone cannot finish from (11 §7.4, D296)', () => {
	const machine = (extra: Partial<Data> = {}) => fsm({
		draft: { on: { submit: 'review' } },
		review: { on: { approve: 'done', reject: 'draft', expire: 'expired' } },
		expired: { on: { renew: 'draft' } },
		done: { type: 'final' },
	}, 'draft', extra)

	it('follows only unconditional user events: condition events and other initiators do not count', () => {
		const data = machine()
		expect(lint(data).userCannotFinish).toEqual({ reachable: 4, stuck: 0, stable: [] })
		data.events = { ...data.events, approve: { title: '核准', initiator: 'user', condition: true } }
		expect(lint(data).userCannotFinish).toEqual({ reachable: 4, stuck: 3, stable: [['draft'], ['review'], ['expired']] })
		data.events = { ...data.events, approve: { title: '核准', initiator: 'service' } }
		expect(lint(data).userCannotFinish!.stuck).toBe(3)
		// 沒寫發動者的事件不算使用者事件。
		data.events = { ...data.events, approve: { title: '核准' } }
		expect(lint(data).userCannotFinish!.stuck).toBe(3)
	})

	it('lists only the states that are not transient steps, and reports nothing when all stuck states are transient', () => {
		const data = machine()
		data.events = { ...data.events, approve: { title: '核准', initiator: 'service' }, reject: { title: '退回', initiator: 'service' }, expire: { title: '逾時', initiator: 'environment' } }
		data.states = { ...data.states, review: { narrative: '審查中', transient: true } }
		// draft → review 是使用者事件，但 review 之後只有服務和環境的事件；expired → draft → review 也一樣。
		expect(lint(data).userCannotFinish).toEqual({ reachable: 4, stuck: 3, stable: [['draft'], ['expired']] })
		expect(lint(data).findings.filter(item => item.code === 'lifecycle.user_cannot_finish')).toHaveLength(1)
		const onlyTransient = machine()
		onlyTransient.events = { ...onlyTransient.events, approve: { title: '核准', initiator: 'service' } }
		onlyTransient.states = { ...onlyTransient.states, review: { narrative: '審查中', transient: true } }
		// review 卡住，draft、expired 走得到 review 但 review 本身是過渡步驟：draft 和 expired 也到不了 final。
		expect(lint(onlyTransient).userCannotFinish!.stable).toEqual([['draft'], ['expired']])
		const transientOnly = fsm({ start: { on: { go: 'step' } }, step: { on: { finish: 'end' } }, end: { type: 'final' } }, 'start')
		transientOnly.events = { ...transientOnly.events, finish: { title: '完成', initiator: 'service' } }
		transientOnly.states = { ...transientOnly.states, step: { narrative: '進行中', transient: true }, start: { narrative: '開始', transient: true } }
		expect(lint(transientOnly).userCannotFinish).toEqual({ reachable: 3, stuck: 2, stable: [] })
		expect(lint(transientOnly).findings.map(item => item.code)).not.toContain('lifecycle.user_cannot_finish')
	})

	it('only checks models with final (11 §7.4)', () => {
		const data = fsm({ off: { on: { toggle: 'on' } }, on: { on: { toggle: 'off' } } }, 'off')
		data.events = { toggle: { title: '切換', initiator: 'service' } }
		expect(lint(data).userCannotFinish).toBeUndefined()
		expect(lint(data).findings).toEqual([])
	})
})

describe('the folded view and its nondeterminism (11 §7.4, §7.5, D276)', () => {
	/** `fold.mjs` 輸出的 mermaid 邊：`  a --> b: e1 / e2`。 */
	function foldRecord(section: string) {
		const lines = spike('a-fold.txt')
		const start = lines.indexOf(section)
		const edges: string[] = []
		for (const line of lines.slice(start + 3)) {
			if (line === '```') break
			edges.push(line.trim())
		}
		return edges
	}

	it('projects slice A onto the lifecycle member with its fold and matches the folded edges of out/a-fold.txt, without nondeterminism', () => {
		const data = fixture('slice-a-final')
		const views = lifecycleViews(asData(data), defineLifecycleModel(data.model), ['folded'])
		const folded = views.folded
		if (!folded || folded.status !== 'complete') throw new Error('expected a folded view')
		const record = foldRecord('# 折疊：slice-a/07-final.model.json 投影到成員 lifecycle，併入 {"abandonedPendingOutcome":"abandoned"}')
		expect(record).toHaveLength(3)
		const ours = folded.edges.filter(edge => edge.source !== edge.target)
		// 事件的順序：試作依 merifold 的發現順序，這裡排序；邊的集合和每條邊的事件集合一致。
		const parse = (line: string) => {
			const [pair, events] = line.split(': ')
			return { pair, events: events!.split(' / ').sort() }
		}
		expect(ours.map(edge => ({ pair: `${edge.source} --> ${edge.target}`, events: [...edge.events] })).sort((a, b) => a.pair.localeCompare(b.pair))).toEqual(record.map(parse).sort((a, b) => a.pair!.localeCompare(b.pair!)))
		expect(folded).toMatchObject({ member: 'lifecycle', merge: { abandonedPendingOutcome: 'abandoned' }, initial: 'open', nondeterministic: [] })
		expect(folded.states).toEqual(['open', 'abandoned', 'merged'])
		expect(folded.mermaid.split('\n')).toEqual(expect.arrayContaining(['stateDiagram-v2', '  [*] --> open', '  merged --> [*]', '  abandoned --> [*]']))
		expect(folded.mermaid).not.toMatch(/open --> open/u)
		expect(lint(data).nondeterministic).toEqual([])
	})

	it('reports one coarse state reaching different coarse states on the same event as information, counting staying put', () => {
		const data = fsm({
			idle: { on: { start: 'a' } },
			a: { on: { go: 'done', poke: 'a' } },
			b: { on: { go: 'failed', poke: 'idle' } },
			done: { type: 'final' },
			failed: { type: 'final' },
		}, 'idle')
		;(data.model.states as Record<string, { on: Record<string, string> }>).idle!.on.alt = 'b'
		data.events = { ...data.events, alt: { title: '另一條', initiator: 'user' } }
		data.fold = { merge: { a: 'working', b: 'working' } }
		// fold 的粗狀態要是模型裡的狀態：把 working 加進模型（沒有人到得了，只當粗狀態的名字）。
		;(data.model.states as Record<string, unknown>).working = { on: { never: 'working' } }
		data.events = { ...data.events, never: { title: '不會發生', initiator: 'user' } }
		data.states = { ...data.states, working: { narrative: '做事中' } }
		expect(() => el(data)).not.toThrow()
		const result = lint(data)
		expect(result.nondeterministic).toEqual([
			{ source: 'working', event: 'go', targets: ['done', 'failed'] },
			{ source: 'working', event: 'poke', targets: ['idle', 'working'] },
		])
		expect(result.findings.filter(item => item.code === 'lifecycle.fold_nondeterministic')).toEqual([
			expect.objectContaining({ level: 'advisory', kind: 'information', path: '/fold', message: expect.stringContaining('the event go from the coarse state working leads to different coarse states (done, failed)') }),
			expect.objectContaining({ kind: 'information', message: expect.stringContaining('the event poke from the coarse state working') }),
		])
		// 沒有 fold 時沒有折疊檢視，也不檢查。
		delete data.fold
		expect(lint(data).nondeterministic).toBeUndefined()
		expect(lifecycleViews(asData(data), defineLifecycleModel(data.model), ['folded']).folded).toBeNull()
	})

	it('accepts a fold.merge chain, folds it transitively and asks the author to rewrite it; a cycle gives no folded view (D301)', () => {
		const ring = { a: { on: { next: 'b' } }, b: { on: { next: 'c' } }, c: { on: { next: 'd' } }, d: { on: { next: 'a' } } }
		const chained = fsm(ring, 'a', { fold: { merge: { a: 'b', b: 'c' } } })
		// 寫入時不拒絕（D301）。
		expect(() => el(chained)).not.toThrow()
		const result = lint(chained)
		expect(result.findings.filter(item => item.code === 'lifecycle.fold_chain')).toEqual([
			expect.objectContaining({ level: 'advisory', kind: 'unfinished', path: '/fold/merge/a', message: expect.stringContaining('(a → b → c); the folded view follows the chain to c, but write a: c directly') }),
		])
		const folded = lifecycleViews(asData(chained), defineLifecycleModel(chained.model), ['folded']).folded
		// a、b 都照鏈併進 c：粗狀態只剩 c、d。
		expect(folded).toMatchObject({ status: 'complete', initial: 'c', states: ['c', 'd'] })
		// 非決定性也在照鏈併好的粗狀態上算：c 的 next 有時留在 c（從 a、b 出發），有時到 d。
		expect(result.nondeterministic).toEqual([{ source: 'c', event: 'next', targets: ['c', 'd'] }])
		// 循環：沒有折疊檢視，只有 fold_chain 的診斷，也不檢查非決定性。
		const cyclic = fsm(ring, 'a', { fold: { merge: { a: 'b', b: 'a' } } })
		expect(() => el(cyclic)).not.toThrow()
		const cycle = lint(cyclic)
		expect(cycle.findings.filter(item => item.code.startsWith('lifecycle.fold_'))).toEqual([
			expect.objectContaining({ code: 'lifecycle.fold_chain', kind: 'unfinished', path: '/fold/merge/a', message: expect.stringContaining('(a → b → a) runs into a cycle') }),
			expect.objectContaining({ code: 'lifecycle.fold_chain', path: '/fold/merge/b' }),
		])
		expect(cycle.nondeterministic).toBeUndefined()
		expect(lifecycleViews(asData(cyclic), defineLifecycleModel(cyclic.model), ['folded']).folded).toMatchObject({ status: 'unavailable', reason: 'fold_cycle' })
		// 直接寫成留下的粗狀態時沒有診斷。
		expect(lint(fsm(ring, 'a', { fold: { merge: { a: 'c', b: 'c' } } })).findings.map(item => item.code)).not.toContain('lifecycle.fold_chain')
	})
})

describe('the views of a Lifecycle (11 §7.5)', () => {
	it('draws one state diagram per FSM member with its declared transitions', () => {
		const data = fixture('slice-a-final')
		const { diagrams } = lifecycleViews(asData(data), defineLifecycleModel(data.model), ['diagrams'])
		expect(diagrams!.truncated).toBe(false)
		expect(diagrams!.members.map(item => item.member)).toEqual(['lifecycle', 'review', 'approval', 'sync', 'claim', 'merge'])
		const merge = diagrams!.members.find(item => item.member === 'merge')!
		expect(merge.initial).toBe('idle')
		expect(merge.states).toContainEqual({ name: 'done', key: 'merge=done', final: true, narrative: 'merge 已經落地' })
		// 轉換帶送來它的公開事件給人看的名稱（D435 (5)，閱讀模式的圖寫它）。
		expect(merge.transitions).toContainEqual({ source: 'fetching', event: 'fetched', target: 'syncing', titles: ['服務 fetch 目標分支完成'] })
		expect(merge.transitions).toHaveLength(28)
		expect(merge.mermaid.split('\n')).toEqual(expect.arrayContaining(['stateDiagram-v2', '  [*] --> idle', '  fetching --> syncing: fetched', '  pushing --> idle: pushRetryExhausted / pushRejectedPermission', '  done --> [*]']))
		// 單一 FSM 一張圖，沒有 member。
		const single = fsm({ a: { on: { go: 'b' } }, b: { type: 'final' } }, 'a')
		expect(lifecycleViews(asData(single), defineLifecycleModel(single.model), ['diagrams']).diagrams!.members).toEqual([{ initial: 'a', states: [{ name: 'a', key: 'a', final: false, narrative: '在 a' }, { name: 'b', key: 'b', final: true, narrative: '在 b' }], transitions: [{ source: 'a', event: 'go', target: 'b', titles: ['發生 go'] }], mermaid: 'stateDiagram-v2\n  [*] --> a\n  a --> b: go\n  b --> [*]' }])
		// 事件沒有 title 時，給人看的名稱就是事件名稱，不另外寫。
		const plain = fsm({ a: { on: { go: 'b' } }, b: { type: 'final' } }, 'a', { events: { go: { initiator: 'user' } } })
		expect(lifecycleViews(asData(plain), defineLifecycleModel(plain.model), ['diagrams']).diagrams!.members[0]!.transitions).toEqual([{ source: 'a', event: 'go', target: 'b' }])
		// 狀態的 title 和敘述跟著圖上的狀態（D437：圖上顯示 title，敘述給滑過和第 3 層）。
		const titled = fsm({ a: { on: { go: 'b' } }, b: { type: 'final' } }, 'a', { states: { a: { title: '草稿', narrative: '還在寫' }, b: { narrative: '寫完了' } } })
		expect(lifecycleViews(asData(titled), defineLifecycleModel(titled.model), ['diagrams']).diagrams!.members[0]!.states).toEqual([{ name: 'a', key: 'a', final: false, title: '草稿', narrative: '還在寫' }, { name: 'b', key: 'b', final: true, narrative: '寫完了' }])
	})

	it('lists for every reachable state the public events that can happen and where they lead, agreeing with merifold', () => {
		const data = fixture('slice-a-final')
		const definition = defineLifecycleModel(data.model) as ValidLifecycleDefinition
		const { enabled } = lifecycleViews(asData(data), definition, ['enabled'])
		if (!enabled || enabled.status === 'unavailable') throw new Error('expected the table')
		expect(enabled).toMatchObject({ status: 'complete', total: 52 })
		expect(enabled.events).toHaveLength(Object.keys(data.model.events as object).length)
		const snapshots = [...getReachableStates(definition)]
		expect(enabled.rows).toHaveLength(snapshots.length)
		for (const [index, snapshot] of snapshots.entries()) {
			const row = enabled.rows[index]!
			expect(row.transitions.map(item => item.event)).toEqual([...getEnabledEvents(definition, snapshot)].sort())
			for (const cell of row.transitions) {
				const target = transition(definition, snapshot, cell.event)!.transition.target as Record<string, string>
				expect(cell.target).toEqual(Object.entries(target).map(([member, state]) => `${member}=${state}`))
			}
		}
		expect(enabled.rows[0]).toMatchObject({ state: ['approval=unsatisfied', 'claim=clear', 'lifecycle=open', 'merge=idle', 'review=draft', 'sync=inSync'], final: false })
		expect(enabled.rows.filter(row => row.final).every(row => row.transitions.length === 0)).toBe(true)
	})

	it('reports the views as unavailable when the model is over the lint\'s own limit, without marking a model merifold verified as incomplete (D279)', () => {
		// 16 個互不相干的開關：merifold 分解計算，defineLifecycle() 和 verifyLifecycleAssertions 在預算內完成，但可達狀態有 65,536 個，超過整合層檢查的上限。
		const data = switches(16)
		const definition = defineLifecycleModel(data.model)
		expect(definition.valid).toBe(true)
		expect(2 ** 16).toBeGreaterThan(lifecycleAnalysisLimits().maxSnapshots)
		const doc = el(data)
		const check = checkLifecycle(doc)
		// `status` 只看 defineLifecycle() 和 verifyLifecycleAssertions：整合層的上限只多一筆「檢查沒有完成」。
		expect(check.status).toBe('complete')
		expect(check.findings).toEqual([expect.objectContaining({ code: 'lifecycle.check_incomplete', kind: 'checkIncomplete', path: `/machines/${doc.root}`, message: expect.stringContaining('65536 reachable states') })])
		const views = lifecycleViews(asData(data), definition, ['enabled', 'diagrams'])
		expect(views.enabled).toMatchObject({ status: 'unavailable', reason: 'budget' })
		expect(views.diagrams!.members).toHaveLength(16)
		// 覆蓋（P1-15，D279 的條件 2）照樣把 invariant 錨點算成衍生路徑的證據。
		const lifecycleId = '019a0000-0000-7000-8000-0000000000aa'
		const view: LifecycleView = { deleted: false, facts: lifecycleFacts(doc), model: lifecycleModelOf(doc)!, necessaryFailures: [] }
		expect(view.facts.status).toBe('complete')
		const target = lifecycleIds(doc).state('on', ['m3'])
		const covered = anchorCell({ lifecycleId, kind: 'invariant', ...target } as Anchor, view)
		expect(covered.cell.status).toBe('derived_path_evidence')
		expect(covered.evidence).toMatchObject({ kind: 'invariant_anchor', ...target, claim: expect.stringContaining('state m3=on') })
	})

	it('reports the integration checks and views as not finished when the reachable transitions are over the limit, with the fold too (11 §7.2, F-05)', { timeout: HEAVY_TEST_TIMEOUT_MS }, () => {
		// 13 個開關：8,192 個可達狀態在上限內，可達轉換 106,496 條超過 10 萬條。
		const data = { ...switches(13), fold: { member: 'm0', merge: {} } }
		const definition = defineLifecycleModel(data.model)
		expect(definition.valid).toBe(true)
		expect(13 * 2 ** 13).toBeGreaterThan(lifecycleAnalysisLimits().maxTransitions)
		const result = lint(data)
		const incomplete = result.findings.filter(item => item.code === 'lifecycle.check_incomplete')
		expect(incomplete).toEqual([expect.objectContaining({ kind: 'checkIncomplete', path: '/model', message: expect.stringContaining('the model has more than 100000 reachable transitions') })])
		expect(result).not.toHaveProperty('empty')
		expect(result).not.toHaveProperty('nondeterministic')
		const views = lifecycleViews(asData(data), definition, ['enabled', 'folded'])
		expect(views.enabled).toMatchObject({ status: 'unavailable', reason: 'budget', message: expect.stringContaining('more than 100000 reachable transitions') })
		expect(views.folded).toMatchObject({ status: 'unavailable', reason: 'budget' })
		// 少一個開關就在上限內：上限真的在起作用。
		const fewer = { ...switches(12), fold: { member: 'm0', merge: {} } }
		expect(lint(fewer).findings.filter(item => item.code === 'lifecycle.check_incomplete')).toEqual([])
		expect(lifecycleViews(asData(fewer), defineLifecycleModel(fewer.model), ['enabled']).enabled).toMatchObject({ status: 'truncated', total: 4096 })
	})

	it('scales the integration checks\' limits with SPECDESK_LIFECYCLE_WORK_LIMIT, the same numbers as before at the default (11 §7.2, D427)', { timeout: HEAVY_TEST_TIMEOUT_MS }, () => {
		try {
			// 預設 4,000,000 之下和 D427 之前的固定值相同；重放是 1/4。
			expect(lifecycleAnalysisLimitsFor(LIFECYCLE_WORK_LIMIT_DEFAULT)).toEqual({ maxWork: 20_000_000, maxSnapshots: 20_000, maxTransitions: 100_000 })
			expect(lifecycleAnalysisLimits()).toEqual(lifecycleAnalysisLimitsFor(LIFECYCLE_WORK_LIMIT_DEFAULT))
			expect(eventPathReplayWorkFor(LIFECYCLE_WORK_LIMIT_DEFAULT)).toBe(1_000_000)
			// 調高：13 個開關的 106,496 條可達轉換在預設之下超過上限（上面那個測試），2 倍時查得完。
			setCheckLimits({ ...CHECK_LIMITS_DEFAULT, lifecycleWork: 8_000_000 })
			expect(lifecycleAnalysisLimits()).toEqual({ maxWork: 40_000_000, maxSnapshots: 40_000, maxTransitions: 200_000 })
			const wide = { ...switches(13), fold: { member: 'm0', merge: {} } }
			expect(lint(wide).findings.filter(item => item.code === 'lifecycle.check_incomplete')).toEqual([])
			expect(lifecycleViews(asData(wide), defineLifecycleModel(wide.model), ['folded']).folded).not.toMatchObject({ status: 'unavailable' })
			// 調低：12 個開關（49,152 條轉換）在預設之下查得完，1/4 時超過 25,000 條，訊息寫出設定的名稱和現在的值。
			setCheckLimits({ ...CHECK_LIMITS_DEFAULT, lifecycleWork: 1_000_000 })
			const narrow = { ...switches(12), fold: { member: 'm0', merge: {} } }
			expect(lint(narrow).findings.filter(item => item.code === 'lifecycle.check_incomplete')).toEqual([expect.objectContaining({ message: expect.stringContaining('the model has more than 25000 reachable transitions, the most the integration checks examine; these limits follow SPECDESK_LIFECYCLE_WORK_LIMIT, now 1000000') })])
			// 最低的設定：快照數的上限也跟著降（10,000 / 200 = 50）。9 個開關的 512 個可達狀態在 defineLifecycle() 分解計算之下通過，
			// 在整合層的快照數停下（較少的開關在這個設定下 defineLifecycle() 自己就沒有完成，到不了整合層）。
			setCheckLimits({ ...CHECK_LIMITS_DEFAULT, lifecycleWork: LIFECYCLE_WORK_LIMIT_MIN })
			const small = { ...switches(9), fold: { member: 'm0', merge: {} } }
			expect(lint(small).findings.filter(item => item.code === 'lifecycle.check_incomplete').map(item => item.message)).toEqual([expect.stringContaining('the model has 512 reachable states, more than the 50 the integration checks examine; these limits follow SPECDESK_LIFECYCLE_WORK_LIMIT, now 10000')])
		}
		finally {
			setCheckLimits(undefined)
		}
	})

	it('reads the views with a Lifecycle by ID only when asked (24 §1)', async () => {
		const project = await makeStorageProject(cleanup)
		const engine = project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
		const written = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:a', data: keyViewOf(fixture('slice-a-final') as never) }] })
		const id = written.aliases['tmp:a']!
		expect((await readSemanticNodeById(engine, id)).view).not.toHaveProperty('lifecycleViews')
		const view = (await readSemanticNodeById(engine, id, nodeReadOptions(nodeQuerySchema.parse({ id, lifecycleViews: ['folded', 'enabled'] })))).view!
		expect(Object.keys(view.lifecycleViews!).sort()).toEqual(['enabled', 'folded'])
		expect(view.lifecycleViews!.folded).toMatchObject({ status: 'complete', member: 'lifecycle' })
		// 批次寫入的回應也帶整合層的診斷和種類。
		expect(written.diagnostics.map(item => [item.code, item.kind])).toEqual([['lifecycle.single_outcome_step', 'unfinished'], ['lifecycle.single_outcome_step', 'unfinished'], ['lifecycle.user_cannot_finish', 'information']])
		expect(nodeQuerySchema.safeParse({ id, lifecycleViews: ['model'] }).success).toBe(false)
		expect(nodeQuerySchema.safeParse({ id, lifecycleViews: ['config'] }).success).toBe(true)
		expect(nodeQuerySchema.safeParse({ id, lifecycleViews: [] }).success).toBe(false)
	})
})

describe('diagnostic kinds (D265, D276)', () => {
	it('labels every integration-layer finding with one of the kinds, and the member listing stops at its limit', () => {
		for (const name of ['slice-a-final', 'slice-a-pre-d218', 'slice-a-pre-d219', 'slice-c-forced-empty']) {
			for (const finding of lint(fixture(name)).findings) expect(DIAGNOSTIC_KINDS, `${name} ${finding.code}`).toContain(finding.kind)
		}
		expect(lifecycleMemberDeclarations(fixture('slice-a-final').model, 2)).toMatchObject({ truncated: true, members: [{ member: 'lifecycle' }, { member: 'review' }] })
	})
})

describe('interrupts are not outcomes of a transient step (D300)', () => {
	/** 一個過渡步驟 working：完成或崩潰；`wrap` 時多包一層合成（D256 的 member 路徑）。 */
	function job(wrap: boolean, publicCrash: Record<string, unknown>): Data {
		const step = { kind: 'fsm', id: 'step', initial: 'idle', states: { idle: { on: { start: 'working' } }, working: { on: { done: 'idle', crash: 'idle' } } } }
		const crashRoutes = (member: string) => Object.fromEntries(Object.keys(publicCrash).map(name => [name, [{ member, event: 'crash' }]]))
		const model = wrap
			? { kind: 'composition', id: 'outer', defs: { step, wrap: { kind: 'composition', id: 'wrap', members: { job: 'step' }, events: { start: [{ member: 'job', event: 'start' }], done: [{ member: 'job', event: 'done' }], crash: [{ member: 'job', event: 'crash' }] } } }, members: { w: 'wrap' }, events: { begin: [{ member: 'w', event: 'start' }], finish: [{ member: 'w', event: 'done' }], ...crashRoutes('w') } }
			: { kind: 'composition', id: 'jobs', defs: { step }, members: { job: 'step' }, events: { begin: [{ member: 'job', event: 'start' }], finish: [{ member: 'job', event: 'done' }], ...crashRoutes('job') } }
		const prefix = wrap ? 'w.job' : 'job'
		return {
			subject: { title: '工作', summary: '測試用' },
			model,
			events: { begin: { title: '開始', initiator: 'user' }, finish: { title: '完成', initiator: 'service' }, ...publicCrash },
			states: { [`${prefix}=idle`]: { narrative: '閒置' }, [`${prefix}=working`]: { narrative: '進行中', transient: true } },
		} as Data
	}

	it('validates interrupt like the other event flags: stored only as true', () => {
		const doc = el(job(false, { crash: { title: '崩潰', initiator: 'environment', interrupt: true } }))
		const crash = lifecycleIds(doc).event('crash')
		const changed = structuredClone(doc) as unknown as { machines: Record<string, { events: Record<string, Record<string, unknown>> }> }
		changed.machines[doc.root]!.events[crash]!.interrupt = false
		expect(codes(validateLifecycleElements(changed))).toEqual([['semantic.invalid_value', `/machines/${doc.root}/events/${crash}/interrupt`]])
	})

	it('drops an exit only when every public event reaching it is an interrupt, through nested member paths', () => {
		const marked = { title: '崩潰', initiator: 'environment', interrupt: true }
		expect(lint(job(false, { crash: marked })).singleOutcome).toEqual([{ key: 'job=working', path: '/model/defs/step/states/working', event: 'done', target: 'idle' }])
		// 沒標中斷：崩潰算一種結果。
		expect(lint(job(false, { crash: { title: '崩潰', initiator: 'environment' } })).singleOutcome).toEqual([])
		// 送來同一個 member 事件的公開事件有一個不是中斷（作者沒有把 abort 標成中斷）：仍然算一種結果。
		expect(lint(job(false, { crash: marked, abort: { title: '取消', initiator: 'user' } })).singleOutcome).toEqual([])
		expect(lint(job(false, { crash: marked, abort: { title: '取消', initiator: 'user', interrupt: true } })).singleOutcome).toHaveLength(1)
		// 巢狀合成：公開事件 crash → w.crash → job.crash。
		expect(lint(job(true, { crash: marked })).singleOutcome).toEqual([{ key: 'w.job=working', path: '/model/defs/step/states/working', event: 'done', target: 'idle' }])
		expect(lint(job(true, { crash: { title: '崩潰', initiator: 'environment' } })).singleOutcome).toEqual([])
	})
})

describe('kinds of the merifold findings (D276, D265, D277)', () => {
	it('labels every define() warning as unfinished, not only dead ends', () => {
		const data = fsm({ a: { on: { go: 'b' } }, b: { on: { back: 'a' } }, island: { on: { stay: 'island' } } }, 'a')
		const warnings = checkLifecycle(el(data)).findings.filter(item => item.code === 'lifecycle.define_warning')
		expect(warnings.some(item => item.message.includes('UNREACHABLE_STATE'))).toBe(true)
		expect(warnings.every(item => item.kind === 'unfinished')).toBe(true)
	})

	it('labels a failed exploratory assertion as information and keys it by its qualified path, so same-named assertions in nested defs stay apart', () => {
		const toggle = (id: string) => ({ kind: 'fsm', id, initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } }, assertions: { stayOff: { kind: 'invariant', assert: { kind: 'state', is: 'off' } } } })
		const data: Data = {
			subject: { title: '兩個開關', summary: '測試用' },
			model: { kind: 'composition', id: 'pair', defs: { left: toggle('left'), right: toggle('right') }, members: { a: 'left', b: 'right' }, events: { flipA: [{ member: 'a', event: 'flip' }], flipB: [{ member: 'b', event: 'flip' }] } },
			events: { flipA: { title: '切 A', initiator: 'user' }, flipB: { title: '切 B', initiator: 'user' } },
			states: { 'a=off': { narrative: 'A 關' }, 'a=on': { narrative: 'A 開' }, 'b=off': { narrative: 'B 關' }, 'b=on': { narrative: 'B 開' } },
		}
		const doc = el(data)
		const ids = lifecycleIds(doc)
		const [left, right] = [ids.assertion('stayOff', 'left'), ids.assertion('stayOff', 'right')]
		const failed = checkLifecycle(doc).findings.filter(item => item.code === 'lifecycle.assertion_failed')
		// assertion 以元素 ID 識別，同名的 assertion 分得開；訊息用機器和 assertion 的 key。
		expect(failed.map(item => [item.assertion, item.path, item.kind]).sort()).toEqual([
			[left, `/machines/${ids.machine('left')}/assertions/${left}`, 'information'],
			[right, `/machines/${ids.machine('right')}/assertions/${right}`, 'information'],
		].sort())
		expect(failed.map(item => item.message).join('\n')).toContain('assertion left/stayOff fails')
		// 覆蓋計算看 assertion 元素的必要標示（D323）。
		const marked = structuredClone(doc) as unknown as { machines: Record<string, { assertions: Record<string, { necessary: boolean }> }> }
		marked.machines[ids.machine('left')]!.assertions[left]!.necessary = true
		expect(necessaryAssertionFailures(marked, lifecycleFacts(marked))).toEqual(['left/stayOff'])
	})

	it('keys a top-level assertion by its bare name (11 §7.2)', () => {
		expect(assertionKey(['assertions', 'escapeHatch'])).toBe('escapeHatch')
		expect(assertionKey(['defs', 'outer', 'defs', 'inner', 'assertions', 'x'])).toBe('outer/inner/x')
		const doc = el(fixture('slice-a-pre-d219'))
		const escape = lifecycleIds(doc).assertion('escapeHatch')
		const failed = checkLifecycle(doc).findings.find(item => item.code === 'lifecycle.assertion_failed')!
		expect(failed).toMatchObject({ assertion: escape, path: `/machines/${doc.root}/assertions/${escape}`, message: expect.stringContaining('assertion escapeHatch fails') })
	})
})

describe('a transient step left only by interrupts (D276, D300)', () => {
	it('flags a transient step whose only exits are interrupt events as unfinished', () => {
		const data = fsm({ idle: { on: { start: 'working' } }, working: { on: { crash: 'idle', abort: 'idle', tick: 'working' } } }, 'idle')
		data.events = { ...data.events, crash: { title: '崩潰', initiator: 'environment', interrupt: true }, abort: { title: '取消', initiator: 'user', interrupt: true } }
		data.states = { ...data.states, working: { narrative: '進行中', transient: true } }
		const result = lint(data)
		expect(result.interruptOnly).toEqual([{ key: 'working', path: '/model/states/working', events: ['crash', 'abort'] }])
		expect(result.singleOutcome).toEqual([])
		expect(result.findings.filter(item => item.code === 'lifecycle.interrupt_only_step')).toEqual([
			expect.objectContaining({ level: 'advisory', kind: 'unfinished', path: '/model/states/working', message: expect.stringContaining('is left only by interrupt events (crash, abort)') }),
		])
		// 有一個離開的事件不是中斷時，回到「只有一種結果」。
		data.events = { ...data.events, abort: { title: '取消', initiator: 'user' } }
		expect(lint(data)).toMatchObject({ interruptOnly: [], singleOutcome: [{ key: 'working', event: 'abort' }] })
	})
})

describe('validate covers the Lifecycle checks (24 §1)', () => {
	it('lists the define() warnings, assertion results and integration lints of live Lifecycles with their kinds, in the whole Workspace and the focused check', async () => {
		const project = await makeStorageProject(cleanup)
		const engine = project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
		const written = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:a', data: keyViewOf(fixture('slice-a-pre-d218') as never) }] })
		const id = written.aliases['tmp:a']!
		const file = `semantic/lifecycles/${id}.json`
		const whole = async () => validateDerivedIndex(await engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX)))
		const lifecycleChecks = (list: readonly ValidationDiagnostic[]) => list.filter(item => item.file === file && item.code !== 'lifecycle.condition_event_unanchored').map(item => [item.level, item.code, item.kind, item.path])
		const found = await whole()
		const stored = (await engine.collection('lifecycle').read(id))!.data as unknown as LifecycleElements
		const ids = lifecycleIds(stored)
		const merge = ids.machine('mergeAttempt')
		const stateOf = (key: string) => `/machines/${merge}/states/${Object.entries((stored.machines[merge] as { states: Record<string, { key: string }> }).states).find(([, state]) => state.key === key)![0]}`
		expect(lifecycleChecks(found)).toEqual(expect.arrayContaining([
			['advisory', 'lifecycle.define_warning', 'unfinished', expect.stringMatching(/^\/machines\//u)],
			['advisory', 'lifecycle.assertion_failed', 'information', `/machines/${stored.root}/assertions/${ids.assertion('claimCanBeLifted')}`],
			['advisory', 'lifecycle.single_outcome_step', 'unfinished', stateOf('committing')],
			['advisory', 'lifecycle.single_outcome_step', 'unfinished', stateOf('fetching')],
			['advisory', 'lifecycle.user_cannot_finish', 'information', `/machines/${stored.root}`],
		]))
		expect(lifecycleChecks(found)).toHaveLength(5)
		expect(found.filter(item => item.file === file).every(item => item.node === id)).toBe(true)
		// 建議性診斷不擋 merge。
		expect(blocksMerge(found)).toEqual([])
		const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))
		expect(lifecycleChecks(focused)).toEqual(lifecycleChecks(found))
		// 已軟刪除的 Lifecycle 不列建議性診斷（D252）。
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id }], expectedRevisions: { [id]: written.resources[0]!.revision } })
		clearDerivedIndexCache()
		expect(lifecycleChecks(await whole())).toEqual([])
	})
})

/** `count` 個互不相干的開關（merifold 分解計算），外殼寫齊用語。 */
function switches(count: number): Data {
	const members: Record<string, string> = {}
	const events: Record<string, unknown> = {}
	const states: Record<string, { narrative: string }> = {}
	for (let index = 0; index < count; index++) {
		members[`m${index}`] = 'toggle'
		events[`e${index}`] = [{ member: `m${index}`, event: 'flip' }]
		states[`m${index}=off`] = { narrative: '關' }
		states[`m${index}=on`] = { narrative: '開' }
	}
	return {
		subject: { title: '開關', summary: '很多' },
		model: { kind: 'composition', id: 'switches', defs: { toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } }, members, events },
		events: Object.fromEntries(Object.keys(events).map(event => [event, { title: event, initiator: 'user' }])),
		states,
	}
}
