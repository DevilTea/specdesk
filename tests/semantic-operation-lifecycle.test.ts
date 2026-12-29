import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext } from '../src/platform/handoff/context'
import { computeImpact } from '../src/platform/impact/impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { contradictionScope } from '../src/platform/semantic/contradiction-scope'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { DERIVED_GUARD_ASSUMPTION, GUARD_ABSTRACTION_ASSUMPTION, guardAbstraction } from '../src/platform/semantic/guard-abstraction'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { resolveFromCandidates } from '../src/platform/semantic/operation-lifecycle'
import { examplesOf } from '../src/platform/semantic/examples'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { EXAMPLE_ROW_KIND, PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, revisionOf, stored, validate, write } from './support/expressions'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { keyViewOf } from './support/lifecycle-elements'
import { softDelete } from './support/semantic'

// 可用事件表超過檢查預算（D421）的情況：模型定義通過、只有列可達快照超過預算，在小的上限下做不出來，這裡讓 bedrock 的可用事件表回「沒有完成」。
const budget = vi.hoisted(() => ({ reachIncomplete: false }))
vi.mock('bedrock/lifecycle', async (importOriginal) => {
	const original = await importOriginal<typeof import('bedrock/lifecycle')>()
	return { ...original, getLifecycleEnabledEventTable: ((...args: Parameters<typeof original.getLifecycleEnabledEventTable>) => budget.reachIncomplete ? { status: 'incomplete' } as unknown as ReturnType<typeof original.getLifecycleEnabledEventTable> : original.getLifecycleEnabledEventTable(...args)) }
})

// 驗收依據（建模擴充第 6 步「Lifecycle 的接合」，docs/plan/phase-1.md；11 §2、§6、§7.3、§7.4〔共識：D463 (3)(4)、D493〕和協調者轉述的推得；D355、D381、D405、D472）：
// (1) 由操作觸發的條件事件：觸發它的操作上的 condition、permission Rule 算它的 condition Rule（`lifecycle.condition_event_unanchored` 只看有標的事件，D493 (4)）。
// (2) 事件在可達的快照不可用又沒有 `whenUnavailable`：`operation.event_unavailable_unhandled`（未完成，位置是那個事件）；同一個結果 `creates` 那份 Lifecycle 時從初始狀態判斷（D493 (3)）。
// (3) Rule 的事件錨點錨在由操作觸發的事件上是 B 級（`anchor.event_triggered_by_operation`，D463 (4)：一個事件要嘛由操作觸發，要嘛是環境事件）。
// (4) `creates`：操作的 condition、permission Rule 讀建立的 Lifecycle 的狀態是 B 級；測建立操作的例子表寫了那份 Lifecycle 的狀態欄或 `eventPath` 是 B 級（D493 (3)）。
// (5) 事件不可用時換結果（D493 (2)）：整個結果換掉；好幾個不可用取 `whenUnavailable` 在 `outcomes` 順序最前面的；換成的結果再照同一條規則換；循環求不出。
//     操作之前的快照：狀態欄、否則 `eventPath` 走完的快照、否則全部的可達快照；有的可用有的不可用時求不出。
// (6) 操作後的快照（D493 (1)(3)）：操作後讀狀態讀新的快照；`creates` 從初始狀態開始再照事件走；錨在那個狀態上的 invariant 用操作後的值檢查。
// (7) 推出的 guard（D463 (4)、D493 (4)）：被操作觸發的事件（不論有沒有標成條件事件）照操作的合成判斷；操作的參數投影掉；guard 讀的名詞被操作改掉是資訊。
// (8) `eventPath` 經過被操作觸發的事件：用推出的 guard 檢查，不在裡面是已知矛盾，缺輸入照 D381 是未完成。
// (10) PR #298 第一輪 review：同一份 Lifecycle 的好幾個事件依序判斷（D494）；換掉的結果的事件全部不發生（D493 (2)）；新主體的名詞初值照 `effect`（D493 (3)）；
//      推不出 guard、可用事件表超過預算是檢查沒有完成；D381 每個事件合併成一筆；交接列到的 Rule 都讀得到（18 §2.1）；推出的 guard 的成本和假設說明（D405 (3)、D415、D463 (4)）。
// (11) PR #298 第二輪 review：併成 boolean 的保護條件（決策表 guard 讀的、讀快照狀態的、區域沒有值、超過組合上限）；找區域外的值算工作量、定時讓出（D415 (3)）；
//      訊息和假設照實際套用的 guard；候選的快照各自換結果，一致才算得出（D493 (2)、D494）；effect 錨點不算 condition Rule、不列進交接。
// (9) 只看幾個資源的驗證等於全量；Impact 把 Lifecycle 和觸發事件的操作算進列的依賴；交接的 `lifecycles[].anchors` 列觸發的操作上的 Rule。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
	budget.reachIncomplete = false
})

const noun = (key: string, type: unknown, extra: Readonly<Record<string, unknown>> = {}) => ({ key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type, ...extra })
const outcome = (key: string, kind: 'success' | 'failure', extra: Readonly<Record<string, unknown>> = {}) => ({ key, code: key.toUpperCase(), title: key, kind, ...extra })
const int = (value: string) => ({ literal: { type: 'integer', value } })
const bool = (value: boolean) => ({ literal: { type: 'boolean', value } })

/** 門：closed -open-> opened -close-> closed；`open` 是條件事件。 */
const DOOR = keyViewOf({ subject: { title: '門', summary: '刷卡開門' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } }, events: { open: { condition: true } } } as never)
/** 燈：off -turnOn-> on -turnOff-> off。 */
const LAMP = keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never)
/** 閘：idle -arm-> armed -fire-> fired（都不是條件事件）。 */
const GATE = keyViewOf({ subject: { title: '閘', summary: '先上膛再擊發' }, model: { kind: 'fsm', id: 'gate', initial: 'idle', states: { idle: { on: { arm: 'armed' } }, armed: { on: { fire: 'fired' } }, fired: {} } } } as never)

async function workspace(operations: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門禁', summary: '門、燈和閘。' } },
		{ op: 'create', kind: 'rule', alias: 'tmp:base', data: { parent: 'tmp:f', statement: '門禁的說明。' } },
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: DOOR },
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP },
		...operations,
	])
	return { engine, ids: result.aliases }
}

type Engine = Awaited<ReturnType<typeof workspace>>['engine']

const pick = (list: readonly ValidationDiagnostic[], prefixes: readonly string[]) =>
	withoutLifecycleChecks(list).filter(item => prefixes.some(prefix => item.code.startsWith(prefix))).map(item => [item.level, item.code, item.file ?? '', item.path] as const)

/** 只看幾個資源的驗證和全量的驗證，對寫到的檔案的診斷相同（Lifecycle 的 guard 抽象只在全量做，兩邊都拿掉）。 */
async function expectFocusedEqualsFull(engine: Engine, file: string): Promise<readonly ValidationDiagnostic[]> {
	const full = withoutLifecycleChecks(await validate(engine)).filter(item => item.file === file)
	clearFocusedCache()
	const focused = withoutLifecycleChecks(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file])))
	expect(focused).toEqual(full)
	return full
}

/** 例子表每一列每個預期欄的狀態（以欄的顯示名稱為 key）。 */
async function rowStatuses(engine: Engine, scenarioId: string): Promise<readonly Readonly<Record<string, readonly [string, unknown]>>[]> {
	const view = (await readSemanticNodeById(engine, scenarioId)).view!
	return view.examples!.rows!.map(row => Object.fromEntries(row.expects.map(item => [item.display, [item.status, item.actual] as const])))
}

const scenario = (title: string, when: string, examples: JsonObject, extra: Readonly<Record<string, unknown>> = {}) => ({ title, given: ['開始'], when: [when], then: ['結束'], demonstrates: ['tmp:base'], examples, ...extra })

describe('condition events and triggered events (acceptance 1, 3)', () => {
	it('counts the condition and permission Rules of the operations that trigger a condition event (D463 (4))', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:card', data: noun('cardValid', { type: 'boolean' }) },
			{ op: 'create', kind: 'operation', alias: 'tmp:open', data: { key: 'openDoor', title: '開門', outcomes: [outcome('opened', 'success', { events: [{ lifecycleId: 'tmp:door', event: 'open', whenUnavailable: 'jammed' }] }), outcome('rejected', 'failure'), outcome('jammed', 'failure')] } },
		])
		const door = `semantic/lifecycles/${ids['tmp:door']}.json`
		const unanchored = (list: readonly ValidationDiagnostic[]) => list.filter(item => item.code === 'lifecycle.condition_event_unanchored')
		const before = unanchored(await validate(engine))
		expect(before.map(item => [item.file, item.path])).toHaveLength(1)
		// 沒有 Rule 錨在觸發它的操作上：訊息指向操作。
		expect(before[0]!.message).toContain('openDoor')
		await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:cardRule', data: { parent: ids['tmp:f'], statement: '卡片無效不開門。', anchors: [{ operationId: 'openDoor', kind: 'permission', outcome: 'rejected', predicate: 'valid' }], expression: { predicates: { valid: { predicate: { op: 'eq', args: [{ noun: 'cardValid' }, bool(true)] } } } } } }])
		expect(unanchored(await validate(engine))).toEqual([])
		// 只看 Lifecycle 的驗證要讀觸發它的操作和錨在上面的 Rule（兩層）。
		expect(unanchored(await expectFocusedEqualsFull(engine, door))).toEqual([])
		// 操作軟刪除之後不算觸發。
		await softDelete(engine, 'operation', ids['tmp:open']!)
		expect(unanchored(await validate(engine)).map(item => item.file)).toEqual([door])
	})

	it('keeps data for events no operation triggers, and blocks the merge on one that an operation triggers (D536)', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'operation', alias: 'tmp:open', data: { key: 'openDoor', title: '開門', outcomes: [outcome('opened', 'success', { events: [{ lifecycleId: 'tmp:door', event: 'open', whenUnavailable: 'jammed' }] }), outcome('jammed', 'failure')] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:byCaller', data: { parent: 'tmp:f', statement: '開門之後記下時間。', anchors: [{ lifecycleId: 'tmp:door', event: 'open', kind: 'data' }] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:outside', data: { parent: 'tmp:f', statement: '燈亮了之後記下時間。', anchors: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', kind: 'data' }] } },
		])
		const list = await validate(engine)
		expect(pick(list, ['anchor.'])).toEqual([['error', 'anchor.event_triggered_by_operation', `semantic/rules/${ids['tmp:byCaller']}.json`, '/anchors/0/event']])
		// 操作不收 `data`，訊息要說改成哪一種。
		const { message } = list.find(item => item.code === 'anchor.event_triggered_by_operation')!
		expect(message).toContain('kind: "effect", outcome }')
		expect(message).toContain('kind: "condition", outcome: <the failure outcome')
		// 照訊息寫得進去：只有文字的條件一定要寫 `outcome`（D489 (1)）。
		const moved = (anchor: object) => workspace([
			{ op: 'create', kind: 'operation', alias: 'tmp:open', data: { key: 'openDoor', title: '開門', outcomes: [outcome('opened', 'success', { events: [{ lifecycleId: 'tmp:door', event: 'open', whenUnavailable: 'jammed' }] }), outcome('jammed', 'failure')] } },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '開門之後記下時間。', anchors: [{ operationId: 'openDoor', ...anchor }] } },
		])
		for (const anchor of [{ kind: 'effect', outcome: 'opened' }, { kind: 'condition', outcome: 'jammed' }]) expect(pick(await validate((await moved(anchor)).engine), ['anchor.'])).toEqual([])
	})

	it('reports a Rule anchored on an event an operation triggers as an error, and the focused validation of the Rule agrees (D463 (4), Q6)', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'operation', alias: 'tmp:open', data: { key: 'openDoor', title: '開門', outcomes: [outcome('opened', 'success', { events: [{ lifecycleId: 'tmp:door', event: 'open', whenUnavailable: 'jammed' }] }), outcome('jammed', 'failure')] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '只有住戶能開門。', anchors: [{ lifecycleId: 'tmp:door', event: 'open', kind: 'permission' }, { lifecycleId: 'tmp:lamp', event: 'turnOn', kind: 'permission' }] } },
		])
		const file = `semantic/rules/${ids['tmp:r']}.json`
		expect(pick(await validate(engine), ['anchor.event_triggered'])).toEqual([['error', 'anchor.event_triggered_by_operation', file, '/anchors/0/event']])
		expect(pick(await expectFocusedEqualsFull(engine, file), ['anchor.event_triggered'])).toEqual([['error', 'anchor.event_triggered_by_operation', file, '/anchors/0/event']])
		// 環境事件（沒有操作觸發）照舊；操作軟刪除之後也是環境事件。
		await softDelete(engine, 'operation', ids['tmp:open']!)
		expect(pick(await validate(engine), ['anchor.event_triggered'])).toEqual([])
	})
})

describe('unavailable events and whenUnavailable (acceptance 2, 5)', () => {
	it('reports an event unavailable in a reachable state without whenUnavailable, judging an event on a created Lifecycle from its initial state (D463 (3), D493 (3))', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'operation', alias: 'tmp:open', data: { key: 'openDoor', title: '開門', outcomes: [outcome('opened', 'success', { events: [{ lifecycleId: 'tmp:door', event: 'open' }, { lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'dark' }] }), outcome('dark', 'failure')] } },
			{ op: 'create', kind: 'operation', alias: 'tmp:install', data: { key: 'installDoor', title: '裝門', outcomes: [outcome('installed', 'success', { creates: 'tmp:door', events: [{ lifecycleId: 'tmp:door', event: 'open' }] })] } },
			{ op: 'create', kind: 'operation', alias: 'tmp:bad', data: { key: 'installClosed', title: '裝門再關', outcomes: [outcome('installed', 'success', { creates: 'tmp:door', events: [{ lifecycleId: 'tmp:door', event: 'close' }] })] } },
		])
		const file = (alias: string) => `semantic/operations/${ids[alias]}.json`
		const found = (await validate(engine)).filter(item => item.code.startsWith('operation.event_'))
		expect(found.map(item => [item.code, item.file, item.path, item.kind])).toEqual([
			['operation.event_unavailable_unhandled', file('tmp:open'), '/outcomes/0/events/0', 'unfinished'],
			['operation.event_unavailable_unhandled', file('tmp:bad'), '/outcomes/0/events/0', 'unfinished'],
		])
		expect(found[1]!.message).toContain('initial state')
		for (const alias of ['tmp:open', 'tmp:install', 'tmp:bad']) await expectFocusedEqualsFull(engine, file(alias))
	})

	it('replaces the outcome by the earliest whenUnavailable, again for the replacing outcome, and cannot compute a cycle or a mixed state (D493 (2))', async () => {
		const both = { key: 'useBoth', title: '開門開燈', outcomes: [outcome('ok', 'success', { events: [{ lifecycleId: 'tmp:door', event: 'open', whenUnavailable: 'second' }, { lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'first' }] }), outcome('first', 'failure'), outcome('second', 'failure')] }
		const chain = { key: 'chain', title: '連鎖', outcomes: [outcome('ok', 'success', { events: [{ lifecycleId: 'tmp:door', event: 'open', whenUnavailable: 'retry' }] }), outcome('retry', 'failure', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'gaveUp' }] }), outcome('gaveUp', 'failure')] }
		const loop = { key: 'loop', title: '循環', outcomes: [outcome('ok', 'success', { events: [{ lifecycleId: 'tmp:door', event: 'open', whenUnavailable: 'a' }] }), outcome('a', 'failure', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'b' }] }), outcome('b', 'failure', { events: [{ lifecycleId: 'tmp:door', event: 'open', whenUnavailable: 'a' }] })] }
		const states = (door: string, lamp: string, expected: string) => ({ title: `${door}-${lamp}`, source: 'requirement', values: { door, lamp }, expect: { outcome: expected } })
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'operation', alias: 'tmp:both', data: both },
			{ op: 'create', kind: 'operation', alias: 'tmp:chain', data: chain },
			{ op: 'create', kind: 'operation', alias: 'tmp:loop', data: loop },
			{ op: 'create', kind: 'scenario', alias: 'tmp:both-s', data: { ...scenario('兩個都不可用', '做 {{ref:useBoth}}', { inputs: [{ lifecycleId: 'tmp:door' }, { lifecycleId: 'tmp:lamp' }], expects: [{ outcome: true }], rows: [states('opened', 'on', 'first'), states('opened', 'off', 'second'), states('closed', 'off', 'ok')] }) } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:chain-s', data: { ...scenario('連鎖', '做 {{ref:chain}}', { inputs: [{ lifecycleId: 'tmp:door' }, { lifecycleId: 'tmp:lamp' }], expects: [{ outcome: true }], rows: [states('opened', 'on', 'gaveUp'), states('opened', 'off', 'retry')] }) } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:loop-s', data: { ...scenario('循環', '做 {{ref:loop}}', { inputs: [{ lifecycleId: 'tmp:door' }, { lifecycleId: 'tmp:lamp' }], expects: [{ outcome: true }], rows: [states('opened', 'on', 'a')] }) } },
			// 沒有狀態欄、也沒有 eventPath：候選是全部的可達快照，`open` 有的可用有的不可用。
			{ op: 'create', kind: 'scenario', alias: 'tmp:mixed-s', data: { ...scenario('不知道門在哪', '做 {{ref:chain}}', { inputs: [{ lifecycleId: 'tmp:lamp' }], expects: [{ outcome: true }], rows: [{ title: '燈開著', source: 'requirement', values: { lamp: 'on' }, expect: { outcome: 'ok' } }] }) } },
			// `eventPath` 走完的快照：open 之後門開著，再 open 不可用。
			{ op: 'create', kind: 'scenario', alias: 'tmp:path-s', data: { ...scenario('門已經開了', '做 {{ref:chain}}', { inputs: [{ lifecycleId: 'tmp:lamp' }], expects: [{ outcome: true }], rows: [{ title: '燈關著', source: 'requirement', values: { lamp: 'off' }, expect: { outcome: 'retry' } }] }, { eventPath: { lifecycleId: 'tmp:door', events: ['open'] } }) } },
		])
		expect(await rowStatuses(engine, ids['tmp:both-s']!)).toEqual([{ outcome: ['consistent', 'first'] }, { outcome: ['consistent', 'second'] }, { outcome: ['consistent', 'ok'] }])
		expect(await rowStatuses(engine, ids['tmp:chain-s']!)).toEqual([{ outcome: ['consistent', 'gaveUp'] }, { outcome: ['consistent', 'retry'] }])
		expect(await rowStatuses(engine, ids['tmp:loop-s']!)).toEqual([{ outcome: ['notEvaluable', undefined] }])
		expect(await rowStatuses(engine, ids['tmp:mixed-s']!)).toEqual([{ outcome: ['notEvaluable', undefined] }])
		expect(await rowStatuses(engine, ids['tmp:path-s']!)).toEqual([{ outcome: ['consistent', 'retry'] }])
		const found = (await validate(engine)).filter(item => item.code.startsWith('example.'))
		const of = (alias: string) => found.filter(item => item.file === `semantic/scenarios/${ids[alias]}.json`)
		expect(of('tmp:loop-s').map(item => [item.code, item.kind])).toEqual([['example.not_evaluable', 'unfinished']])
		expect(of('tmp:loop-s')[0]!.message).toContain('ok → a → b → a replace each other')
		expect(of('tmp:mixed-s').map(item => [item.code, item.kind])).toEqual([['example.not_evaluable', 'unfinished']])
		expect(of('tmp:mixed-s')[0]!.message).toContain('available in some of the states')
		for (const alias of ['tmp:both-s', 'tmp:chain-s', 'tmp:path-s']) expect(of(alias)).toEqual([])
		for (const alias of ['tmp:both-s', 'tmp:loop-s', 'tmp:path-s']) await expectFocusedEqualsFull(engine, `semantic/scenarios/${ids[alias]}.json`)
	})

	it('reports a mismatch when the row expects the original outcome but the event is unavailable (D493 (2))', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'operation', alias: 'tmp:chain', data: { key: 'chain', title: '連鎖', outcomes: [outcome('ok', 'success', { events: [{ lifecycleId: 'tmp:door', event: 'open', whenUnavailable: 'retry' }] }), outcome('retry', 'failure')] } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { ...scenario('門開著', '做 {{ref:chain}}', { inputs: [{ lifecycleId: 'tmp:door' }], expects: [{ outcome: true }], rows: [{ title: '開著', source: 'requirement', values: { door: 'opened' }, expect: { outcome: 'ok' } }] }) } },
		])
		expect(await rowStatuses(engine, ids['tmp:s']!)).toEqual([{ outcome: ['mismatch', 'retry'] }])
		const found = (await validate(engine)).filter(item => item.code === 'example.mismatch')
		expect(found).toHaveLength(1)
		expect(found[0]!.message).toContain('replaced')
	})
})

describe('creates and the snapshot after the operation (acceptance 4, 6)', () => {
	const STATE_RULES: readonly SemanticOperation[] = [
		{ op: 'create', kind: 'noun', alias: 'tmp:isOpen', data: noun('doorIsOpen', { type: 'boolean' }, { definedBy: { predicate: 'isOpen' } }) },
		{ op: 'create', kind: 'noun', alias: 'tmp:count', data: noun('openCount', { type: 'integer', min: '0', max: '9' }) },
		{ op: 'create', kind: 'rule', alias: 'tmp:state', data: { parent: 'tmp:f', statement: '門開著就是開著。', expression: { predicates: { isOpen: { predicate: { state: { lifecycleId: 'tmp:door' }, in: ['opened'] } } } } } },
	]

	it('reports a condition Rule reading the state of a created Lifecycle and a Scenario giving its state as errors (D493 (3))', async () => {
		const { engine, ids } = await workspace([
			...STATE_RULES,
			// 只建立、不觸發：讀狀態的 condition 報建立的那一種（同一份也觸發時報觸發的那一種，anchor.operation_reads_triggered_state）。
			{ op: 'create', kind: 'operation', alias: 'tmp:install', data: { key: 'installDoor', title: '裝門', outcomes: [outcome('installed', 'success', { creates: 'tmp:door' }), outcome('refused', 'failure')] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:cond', data: { parent: 'tmp:f', statement: '門開著時不裝。', anchors: [{ operationId: 'installDoor', kind: 'condition', outcome: 'refused', predicate: 'notOpen' }], expression: { predicates: { notOpen: { predicate: { op: 'not', args: [{ state: { lifecycleId: 'tmp:door' }, in: ['opened'] }] } } } } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:col', data: { ...scenario('裝門', '裝 {{ref:installDoor}}', { inputs: [{ lifecycleId: 'tmp:door' }], expects: [{ outcome: true }], rows: [{ title: '關著', source: 'requirement', values: { door: 'closed' }, expect: { outcome: 'installed' } }] }) } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:path', data: { ...scenario('裝門', '裝 {{ref:installDoor}}', { inputs: ['openCount'], expects: [{ outcome: true }], rows: [{ title: '零', source: 'requirement', values: { openCount: '0' }, expect: { outcome: 'installed' } }] }, { eventPath: { lifecycleId: 'tmp:door', events: ['open'] } }) } },
		])
		const found = pick(await validate(engine), ['anchor.operation_reads', 'example.created'])
		expect(found).toEqual([
			['error', 'anchor.operation_reads_created_state', `semantic/rules/${ids['tmp:cond']}.json`, '/anchors/0/predicate'],
			['error', 'example.created_lifecycle_state', `semantic/scenarios/${ids['tmp:col']}.json`, '/examples/inputs/0/source'],
			['error', 'example.created_lifecycle_state', `semantic/scenarios/${ids['tmp:path']}.json`, '/eventPath'],
		])
		for (const file of [`semantic/rules/${ids['tmp:cond']}.json`, `semantic/scenarios/${ids['tmp:col']}.json`]) await expectFocusedEqualsFull(engine, file)
	})

	it('reads the state after the operation, starting a created Lifecycle at its initial state (D493 (1)(3))', async () => {
		const { engine, ids } = await workspace([
			...STATE_RULES,
			{ op: 'create', kind: 'operation', alias: 'tmp:open', data: { key: 'openDoor', title: '開門', outcomes: [outcome('opened', 'success', { events: [{ lifecycleId: 'tmp:door', event: 'open', whenUnavailable: 'jammed' }] }), outcome('jammed', 'failure')] } },
			{ op: 'create', kind: 'operation', alias: 'tmp:install', data: { key: 'installDoor', title: '裝門', outcomes: [outcome('installed', 'success', { creates: 'tmp:door', events: [{ lifecycleId: 'tmp:door', event: 'open' }] })] } },
			{ op: 'create', kind: 'operation', alias: 'tmp:mount', data: { key: 'mountDoor', title: '掛門', outcomes: [outcome('mounted', 'success', { creates: 'tmp:door' })] } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:open-s', data: { ...scenario('開門', '開 {{ref:openDoor}}', { inputs: [{ lifecycleId: 'tmp:door' }], expects: [{ outcome: true }, { after: 'doorIsOpen' }], rows: [
				{ title: '關著', source: 'requirement', values: { door: 'closed' }, expect: { outcome: 'opened', 'after.doorIsOpen': true } },
				{ title: '開著', source: 'requirement', values: { door: 'opened' }, expect: { outcome: 'jammed', 'after.doorIsOpen': false } },
			] }) } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:install-s', data: { ...scenario('裝門', '裝 {{ref:installDoor}}', { inputs: ['openCount'], expects: [{ after: 'doorIsOpen' }], rows: [{ title: '裝好就開', source: 'requirement', values: { openCount: '0' }, expect: { 'after.doorIsOpen': true } }] }) } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:mount-s', data: { ...scenario('掛門', '掛 {{ref:mountDoor}}', { inputs: ['openCount'], expects: [{ after: 'doorIsOpen' }], rows: [{ title: '掛好是關的', source: 'requirement', values: { openCount: '0' }, expect: { 'after.doorIsOpen': true } }] }) } },
		])
		// 開著時 open 不可用：換成 jammed，原本的事件不發生，門還是開著（after.doorIsOpen 讀操作之前的狀態欄……）。
		expect(await rowStatuses(engine, ids['tmp:open-s']!)).toEqual([
			{ 'outcome': ['consistent', 'opened'], 'after.doorIsOpen': ['consistent', true] },
			{ 'outcome': ['consistent', 'jammed'], 'after.doorIsOpen': ['mismatch', true] },
		])
		expect(await rowStatuses(engine, ids['tmp:install-s']!)).toEqual([{ 'after.doorIsOpen': ['consistent', true] }])
		// 只建立、不觸發事件：操作後在初始狀態。
		expect(await rowStatuses(engine, ids['tmp:mount-s']!)).toEqual([{ 'after.doorIsOpen': ['mismatch', false] }])
		await expectFocusedEqualsFull(engine, `semantic/scenarios/${ids['tmp:open-s']}.json`)
	})

	it('counts the snapshot after the operation for invariants anchored on its state, with the after values (D493 (1))', async () => {
		const { engine, ids } = await workspace([
			...STATE_RULES,
			{ op: 'create', kind: 'operation', alias: 'tmp:open', data: { key: 'openDoor', title: '開門', outcomes: [outcome('opened', 'success', { changes: ['openCount'], events: [{ lifecycleId: 'tmp:door', event: 'open', whenUnavailable: 'jammed' }] }), outcome('jammed', 'failure')] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:fx', data: { parent: 'tmp:f', statement: '開門一次計數加一。', anchors: [{ operationId: 'openDoor', kind: 'effect', outcome: 'opened' }], expression: { effects: [{ outcome: 'opened', set: { openCount: { op: 'add', args: [{ noun: 'openCount' }, int('1')] } } }] } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:inv', data: { parent: 'tmp:f', statement: '門開著時至少開過兩次。', anchors: [{ lifecycleId: 'tmp:door', state: 'opened', kind: 'invariant', predicate: 'twice' }], expression: { predicates: { twice: { predicate: { op: 'gte', args: [{ noun: 'openCount' }, int('2')] } } } } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { ...scenario('開門', '開 {{ref:openDoor}}', { inputs: [{ lifecycleId: 'tmp:door' }, 'openCount'], expects: [{ outcome: true }], rows: [
				{ title: '第一次', source: 'requirement', values: { door: 'closed', openCount: '0' }, expect: { outcome: 'opened' } },
				{ title: '第二次', source: 'requirement', values: { door: 'closed', openCount: '1' }, expect: { outcome: 'opened' } },
			] }) } },
		])
		const file = `semantic/scenarios/${ids['tmp:s']}.json`
		const found = (await validate(engine)).filter(item => item.file === file && item.code.startsWith('example.'))
		// 第一列操作後 openCount = 1 < 2：落在 opened 的 invariant 不成立；第二列操作後是 2，成立。
		expect(found.map(item => [item.code, item.path, item.kind])).toEqual([['example.invariant_violated', '/examples/rows/0', 'knownContradiction']])
		expect(found[0]!.message).toContain('After openDoor')
		// 預算用完：沒檢查的列可能走到這個狀態，不能說沒有列（D276）。
		const cell = async (examplesBudget: number) => (await computeCoverage(await indexOf(engine), { examplesBudget })).rows.find(item => item.nodeId === ids['tmp:inv'])!.lifecycle[0]!.status
		expect([await cell(1000), await cell(0)]).toEqual(['predicate_violated', 'check_incomplete'])
		await expectFocusedEqualsFull(engine, file)
	})
})

/** 上膛要 mode = a，擊發要 mode = b（兩張表讀同一個名詞，同一個變數）。 */
const gate = (params: readonly string[] = []): readonly SemanticOperation[] => [
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: GATE },
	{ op: 'create', kind: 'noun', alias: 'tmp:mode', data: noun('mode', { type: 'enum', values: ['a', 'b'] }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:other', data: noun('other', { type: 'boolean' }) },
	{ op: 'create', kind: 'operation', alias: 'tmp:arm', data: { key: 'armGate', title: '上膛', ...(params.length > 0 ? { params } : {}), outcomes: [outcome('armed', 'success', { events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'refused' }] }), outcome('refused', 'failure')] } },
	{ op: 'create', kind: 'operation', alias: 'tmp:fire', data: { key: 'fireGate', title: '擊發', outcomes: [outcome('fired', 'success', { events: [{ lifecycleId: 'tmp:gate', event: 'fire', whenUnavailable: 'blocked' }] }), outcome('blocked', 'failure')] } },
	{ op: 'create', kind: 'rule', alias: 'tmp:armRule', data: { parent: 'tmp:f', statement: 'a 模式才能上膛。', anchors: [{ operationId: 'armGate', kind: 'condition' }], decisionTable: { key: 'armTable', inputs: ['mode'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'a', when: { mode: 'a' }, then: { result: 'armed' } }, { key: 'b', when: { mode: 'b' }, then: { result: 'refused' } }] } } },
	{ op: 'create', kind: 'rule', alias: 'tmp:fireRule', data: { parent: 'tmp:f', statement: 'b 模式才能擊發。', anchors: [{ operationId: 'fireGate', kind: 'condition' }], decisionTable: { key: 'fireTable', inputs: ['mode'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'a', when: { mode: 'a' }, then: { result: 'blocked' } }, { key: 'b', when: { mode: 'b' }, then: { result: 'fired' } }] } } },
]

describe('guards derived from operations (acceptance 7, 8)', () => {
	const lifecycleCodes = (list: readonly ValidationDiagnostic[], file: string) => list.filter(item => item.file === file && (item.code === 'lifecycle.state_unreachable_under_guards' || item.code === 'lifecycle.guard_check_incomplete' || item.code === 'lifecycle.guard_value_changed_by_operation')).map(item => [item.code, item.kind])

	it('applies the derived guard to every triggered event, even one not marked as a condition event (D463 (4), D493 (4))', async () => {
		const { engine, ids } = await workspace(gate())
		const file = `semantic/lifecycles/${ids['tmp:gate']}.json`
		const found = lifecycleCodes(await validate(engine), file)
		// mode 在整條路徑上不變：上膛（a）之後不能擊發（b），fired 走不到。
		expect(found).toEqual([['lifecycle.state_unreachable_under_guards', 'unfinished']])
	})

	it('adds the region of an outcome whose triggered event names the outcome in whenUnavailable (D463 (3), Q5b)', async () => {
		// fireGate 在閘還沒上膛時 fire 不可用，換成 rearm，rearm 觸發 arm：arm 也在 mode = b 時發生，fired 走得到。
		const operations = gate().map(item => item.op === 'create' && item.alias === 'tmp:fire'
			? { ...item, data: { key: 'fireGate', title: '擊發', outcomes: [outcome('fired', 'success', { events: [{ lifecycleId: 'tmp:gate', event: 'fire', whenUnavailable: 'rearm' }] }), outcome('rearm', 'failure', { events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'blocked' }] }), outcome('blocked', 'failure')] } }
			: item)
		const { engine, ids } = await workspace(operations)
		expect(lifecycleCodes(await validate(engine), `semantic/lifecycles/${ids['tmp:gate']}.json`)).toEqual([])
	})

	it('binds the waiver of a Lifecycle contradiction to the operations triggering its events and their Rules (D329, D463 (4))', async () => {
		const { engine, ids } = await workspace(gate())
		const nodes = contradictionScope(await indexOf(engine)).of(ids['tmp:gate']!, '')!.map(unit => unit.node)
		expect(nodes).toEqual(expect.arrayContaining([ids['tmp:gate'], ids['tmp:arm'], ids['tmp:fire'], ids['tmp:armRule'], ids['tmp:fireRule'], ids['tmp:mode']]))
	})

	it('projects the params of the operation out of the derived guard (D463 (1), Q5b)', async () => {
		const { engine, ids } = await workspace(gate(['tmp:mode']))
		expect(lifecycleCodes(await validate(engine), `semantic/lifecycles/${ids['tmp:gate']}.json`)).toEqual([])
	})

	it('reports a noun a guard reads that an outcome changes as information (D405, Q5c)', async () => {
		const { engine, ids } = await workspace([...gate(), { op: 'create', kind: 'operation', alias: 'tmp:switch', data: { key: 'switchMode', title: '切換模式', outcomes: [outcome('switched', 'success', { changes: ['mode'] })] } }])
		const found = (await validate(engine)).filter(item => item.code === 'lifecycle.guard_value_changed_by_operation')
		expect(found.map(item => [item.file, item.kind])).toEqual([[`semantic/lifecycles/${ids['tmp:gate']}.json`, 'information']])
		expect(found[0]!.message).toContain('switchMode.switched')
	})

	describe('the values an outcome gives a new subject (D493 (3), D533)', () => {
		type Extra = readonly SemanticOperation[]
		const changedBy = async (created: Readonly<Record<string, unknown>>, extra: Extra = [], operation: Readonly<Record<string, unknown>> = {}) => {
			const { engine } = await workspace([
				...gate(),
				{ op: 'create', kind: 'noun', alias: 'tmp:given', data: noun('givenMode', { type: 'enum', values: ['a', 'b'] }) },
				{ op: 'create', kind: 'operation', alias: 'tmp:make', data: { key: 'makeGate', title: '建立閘', params: ['givenMode'], outcomes: [outcome('made', 'success', { changes: ['mode'], ...created }), outcome('taken', 'failure')], ...operation } },
				...extra,
			])
			return (await validate(engine)).filter(item => item.code === 'lifecycle.guard_value_changed_by_operation').map(item => item.message)
		}
		const creates = { creates: 'tmp:gate' }
		const rule = (data: Readonly<Record<string, unknown>>): SemanticOperation => ({ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '建立閘的規則。', ...data } })
		const effect = (set: Readonly<Record<string, unknown>>, outcome = 'made') => rule({ anchors: [{ operationId: 'makeGate', kind: 'effect', outcome }], expression: { effects: [{ outcome, set }] } })
		const code = (value: string) => ({ literal: { type: 'enum', value } })
		const isA = { predicate: { op: 'eq', args: [{ noun: 'mode' }, code('a')] } }

		it('are its first values, not a change along a path', async () => {
			expect(await changedBy(creates)).toEqual([])
			expect(await changedBy(creates, [effect({ mode: { op: 'if', condition: { op: 'eq', args: [{ noun: 'givenMode' }, code('a')] }, then: code('a'), else: code('b') } })])).toEqual([])
		})

		it('still count as a change when the outcome creates no subject or another one', async () => {
			for (const other of [{}, { creates: 'tmp:door' }]) expect(await changedBy(other, [effect({ mode: { noun: 'givenMode' } })])).toEqual([expect.stringContaining('makeGate.made')])
		})

		it('still count as a change when the operation reads the value from before', async () => {
			// condition、permission 的 Predicate。
			for (const kind of ['condition', 'permission']) expect(await changedBy(creates, [rule({ anchors: [{ operationId: 'makeGate', kind, outcome: 'taken', predicate: 'isA' }], expression: { predicates: { isA } } })])).toEqual([expect.stringContaining('makeGate.made')])
			// 決定結果的決策表。
			expect(await changedBy(creates, [rule({ anchors: [{ operationId: 'makeGate', kind: 'condition' }], decisionTable: { key: 'makeTable', inputs: ['mode'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'a', when: { mode: 'a' }, then: { result: 'made' } }, { key: 'b', when: { mode: 'b' }, then: { result: 'taken' } }] } })])).toEqual([expect.stringContaining('makeGate.made')])
			// 系統挑值的限制：挑的時候讀的是操作前的值。
			const picks = { params: ['other'], outcomes: [outcome('made', 'success', { changes: ['mode'], choices: ['givenMode'], ...creates }), outcome('taken', 'failure')] }
			const choice = (args: readonly object[]) => rule({ anchors: [{ operationId: 'makeGate', kind: 'choice', outcome: 'made', predicate: 'fits' }], expression: { predicates: { fits: { predicate: { op: 'eq', args } } } } })
			expect(await changedBy({}, [choice([{ noun: 'givenMode' }, { noun: 'mode' }])], picks)).toEqual([expect.stringContaining('makeGate.made')])
			expect(await changedBy({}, [choice([{ noun: 'givenMode' }, code('a')])], picks)).toEqual([])
			// 這個結果的 `effect`（沿 Predicate 讀到也算）。
			expect(await changedBy(creates, [rule({ anchors: [{ operationId: 'makeGate', kind: 'effect', outcome: 'made' }], expression: { predicates: { isA }, effects: [{ outcome: 'made', set: { mode: { op: 'if', condition: { predicate: 'isA' }, then: code('b'), else: code('a') } } }] } })])).toEqual([expect.stringContaining('makeGate.made')])
		})

		it('do not depend on what the effect of another outcome reads', async () => {
			const outcomes = [outcome('made', 'success', { changes: ['mode'], ...creates }), outcome('taken', 'failure', { changes: ['other'] })]
			expect(await changedBy(creates, [effect({ other: { op: 'if', condition: { predicate: 'isA' }, then: bool(true), else: bool(false) } }, 'taken'), rule({ expression: { predicates: { isA } } })], { outcomes })).toEqual([])
		})

		it('leave the outcomes of other operations in the message', async () => {
			const messages = await changedBy(creates, [{ op: 'create', kind: 'operation', data: { key: 'switchMode', title: '切換模式', outcomes: [outcome('switched', 'success', { changes: ['mode'] })] } }])
			expect(messages).toEqual([expect.stringContaining('switchMode.switched')])
			expect(messages[0]).not.toContain('makeGate')
		})
	})

	it('checks an eventPath through a triggered event against the derived guard (Q8, D381)', async () => {
		const { engine, ids } = await workspace([
			...gate(),
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '上膛', given: ['閘上膛了'], when: ['看看'], then: ['好'], demonstrates: ['tmp:base'], eventPath: { lifecycleId: 'tmp:gate', events: ['arm'] }, examples: { inputs: ['mode'], expects: [], rows: [{ title: 'a', source: 'requirement', values: { mode: 'a' }, expect: {} }, { title: 'b', source: 'requirement', values: { mode: 'b' }, expect: {} }] } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:missing', data: { title: '不知道模式', given: ['閘上膛了'], when: ['看看'], then: ['好'], demonstrates: ['tmp:base'], eventPath: { lifecycleId: 'tmp:gate', events: ['arm'] }, examples: { inputs: ['other'], expects: [], rows: [{ title: 'x', source: 'requirement', values: { other: true }, expect: {} }, { title: 'y', source: 'requirement', values: { other: false }, expect: {} }] } } },
		])
		const full = await validate(engine)
		// D381：缺輸入的列每個事件合併成一筆，列出每一列。
		const merged = full.find(item => item.file === `semantic/scenarios/${ids['tmp:missing']}.json` && item.code === 'example.not_evaluable')!
		expect((merged as { example?: { rows?: readonly string[] } }).example?.rows).toEqual(examplesOf(await stored(engine, 'scenario', ids['tmp:missing']!))!.rows.map(row => row.id))
		const of = (alias: string) => full.filter(item => item.file === `semantic/scenarios/${ids[alias]}.json` && item.code.startsWith('example.')).map(item => [item.code, item.path, item.kind])
		expect(of('tmp:s')).toEqual([['example.mismatch', '/examples/rows/1', 'knownContradiction']])
		expect(of('tmp:missing')).toEqual([['example.not_evaluable', '/eventPath/events/0', 'unfinished']])
		for (const alias of ['tmp:s', 'tmp:missing']) await expectFocusedEqualsFull(engine, `semantic/scenarios/${ids[alias]}.json`)
	})
})

describe('Impact and handoff (acceptance 9)', () => {
	it('lists the rows testing an operation when a Lifecycle it triggers changes, and the rows whose eventPath it triggers when its Rule changes', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: GATE },
			{ op: 'create', kind: 'noun', alias: 'tmp:mode', data: noun('mode', { type: 'enum', values: ['a', 'b'] }) },
			{ op: 'create', kind: 'operation', alias: 'tmp:open', data: { key: 'openDoor', title: '開門', outcomes: [outcome('opened', 'success', { events: [{ lifecycleId: 'tmp:door', event: 'open', whenUnavailable: 'jammed' }] }), outcome('jammed', 'failure')] } },
			{ op: 'create', kind: 'operation', alias: 'tmp:arm', data: { key: 'armGate', title: '上膛', outcomes: [outcome('armed', 'success', { events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'refused' }] }), outcome('refused', 'failure')] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:armRule', data: { parent: 'tmp:f', statement: 'a 模式才能上膛。', anchors: [{ operationId: 'armGate', kind: 'condition', outcome: 'refused', predicate: 'isA' }], expression: { predicates: { isA: { predicate: { op: 'eq', args: [{ noun: 'mode' }, { literal: { type: 'enum', value: 'a' } }] } } } } } },
			// 沒有門的狀態欄、也沒有 eventPath：列只透過受測的操作觸發的事件依賴門。
			{ op: 'create', kind: 'scenario', alias: 'tmp:open-s', data: { ...scenario('開門', '開 {{ref:openDoor}}', { inputs: ['mode'], expects: [{ outcome: true }], rows: [{ title: 'a', source: 'requirement', values: { mode: 'a' }, expect: { outcome: 'opened' } }] }) } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:path-s', data: { title: '上膛', given: ['閘上膛了'], when: ['看看'], then: ['好'], demonstrates: ['tmp:base'], eventPath: { lifecycleId: 'tmp:gate', events: ['arm'] }, examples: { inputs: ['mode'], expects: [], rows: [{ title: 'a', source: 'requirement', values: { mode: 'a' }, expect: {} }] } } },
		])
		const rowsOf = async (alias: string) => examplesOf(await stored(engine, 'scenario', ids[alias]!))!.rows.map(row => row.id)
		// Lifecycle 的行為改了（加一個狀態）：測觸發它的操作的列受影響。
		const before = await indexOf(engine)
		const door = await stored(engine, 'lifecycle', ids['tmp:door']!)
		const changed = keyViewOf({ subject: { title: '門', summary: '刷卡開門' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed', lock: 'locked' } }, locked: {} } }, events: { open: { condition: true } } } as never)
		await write(engine, [{ op: 'update', id: ids['tmp:door']!, data: { ...changed, subject: door.subject } }], { [ids['tmp:door']!]: await revisionOf(engine, 'lifecycle', ids['tmp:door']!) })
		const affected = computeImpact(await indexOf(engine), [ids['tmp:door']!], PRODUCT_IMPACT_POLICY, new Set(), before).filter(node => node.kind === EXAMPLE_ROW_KIND).map(node => node.id)
		expect(affected).toEqual(await rowsOf('tmp:open-s'))
		// 觸發路徑上的事件的操作上的 Rule 改了：路徑經過那個事件的列受影響。
		const base = await indexOf(engine)
		const rule = await stored(engine, 'rule', ids['tmp:armRule']!)
		const expression = structuredClone(rule.expression) as JsonObject
		const predicate = Object.values(expression.predicates as Record<string, JsonObject>)[0]!.predicate as { args: [JsonObject, { literal: { value: unknown } }] }
		predicate.args[1].literal.value = ((await stored(engine, 'noun', ids['tmp:mode']!)).type as { values: JsonObject[] }).values[1]!.id
		await write(engine, [{ op: 'update', id: ids['tmp:armRule']!, data: { ...rule, expression } }], { [ids['tmp:armRule']!]: await revisionOf(engine, 'rule', ids['tmp:armRule']!) })
		const second = computeImpact(await indexOf(engine), [ids['tmp:armRule']!], PRODUCT_IMPACT_POLICY, new Set(), base).filter(node => node.kind === EXAMPLE_ROW_KIND).map(node => node.id)
		expect(second).toEqual(await rowsOf('tmp:path-s'))
	})

	it('lists the condition and permission Rules of the triggering operations in lifecycles[].anchors (D463 (4))', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:card', data: noun('cardValid', { type: 'boolean' }) },
			{ op: 'create', kind: 'operation', alias: 'tmp:open', data: { key: 'openDoor', title: '開門', outcomes: [outcome('opened', 'success', { events: [{ lifecycleId: 'tmp:door', event: 'open', whenUnavailable: 'jammed' }] }), outcome('rejected', 'failure'), outcome('jammed', 'failure')] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:cardRule', data: { parent: 'tmp:f', statement: '卡片無效不開門。', anchors: [{ operationId: 'openDoor', kind: 'permission', outcome: 'rejected', predicate: 'valid' }], expression: { predicates: { valid: { predicate: { op: 'eq', args: [{ noun: 'cardValid' }, bool(true)] } } } } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '開門', given: ['門關著'], when: ['開門'], then: ['門開了'], demonstrates: ['tmp:cardRule'], eventPath: { lifecycleId: 'tmp:door', events: ['open'] } } },
		])
		const built = await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:f']!, gitCommit: 'commit-1', threads: async () => [] })
		const door = built.lifecycles.find(item => item.ref === ids['tmp:door'])!
		const open = door.anchors.find(item => item.on === 'event' && item.name === 'open')!
		expect(open.rules).toEqual([{ ref: ids['tmp:cardRule'], kind: 'permission' }])
	})
})

/** 閥：closed 可以 open 或 check（留在 closed）；opened 只能 close。 */
const VALVE = keyViewOf({ subject: { title: '閥', summary: '開關閥' }, model: { kind: 'fsm', id: 'valve', initial: 'closed', states: { closed: { on: { open: 'opened', check: 'closed' } }, opened: { on: { close: 'closed' } } } } } as never)

describe('PR #298 review round 1', () => {
	const statePredicates: readonly SemanticOperation[] = [
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: GATE },
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:valve', data: VALVE },
		{ op: 'create', kind: 'noun', alias: 'tmp:gateFired', data: noun('gateFired', { type: 'boolean' }, { definedBy: { predicate: 'isFired' } }) },
		{ op: 'create', kind: 'noun', alias: 'tmp:valveOpen', data: noun('valveOpen', { type: 'boolean' }, { definedBy: { predicate: 'isValveOpen' } }) },
		{ op: 'create', kind: 'noun', alias: 'tmp:lampOn', data: noun('lampOn', { type: 'boolean' }, { definedBy: { predicate: 'isLampOn' } }) },
		{ op: 'create', kind: 'rule', alias: 'tmp:states', data: { parent: 'tmp:f', statement: '狀態的說法。', expression: { predicates: {
			isFired: { predicate: { state: { lifecycleId: 'tmp:gate' }, in: ['fired'] } },
			isValveOpen: { predicate: { state: { lifecycleId: 'tmp:valve' }, in: ['opened'] } },
			isLampOn: { predicate: { state: { lifecycleId: 'tmp:lamp' }, in: ['on'] } },
		} } } },
	]

	it('takes the events of one Lifecycle in order, from the snapshot the earlier ones reach (D494)', async () => {
		const { engine, ids } = await workspace([
			...statePredicates,
			// arm 之後 fire：從 idle 依序成立；fire 自己在 idle 不可用，但不單獨判斷。
			{ op: 'create', kind: 'operation', alias: 'tmp:shoot', data: { key: 'shoot', title: '上膛擊發', outcomes: [outcome('shot', 'success', { events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'busy' }, { lifecycleId: 'tmp:gate', event: 'fire' }] }), outcome('busy', 'failure')] } },
			{ op: 'create', kind: 'operation', alias: 'tmp:build', data: { key: 'buildGate', title: '造閘', outcomes: [outcome('built', 'success', { creates: 'tmp:gate', events: [{ lifecycleId: 'tmp:gate', event: 'arm' }, { lifecycleId: 'tmp:gate', event: 'fire' }] })] } },
			// open 之後 check：check 在 closed 可用，但 open 之後在 opened 不可用，換成 stuck。
			{ op: 'create', kind: 'operation', alias: 'tmp:openCheck', data: { key: 'openCheck', title: '開閥再檢查', outcomes: [outcome('ok', 'success', { events: [{ lifecycleId: 'tmp:valve', event: 'open', whenUnavailable: 'stuck' }, { lifecycleId: 'tmp:valve', event: 'check', whenUnavailable: 'stuck' }] }), outcome('stuck', 'failure')] } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:shoot-s', data: { ...scenario('上膛擊發', '做 {{ref:shoot}}', { inputs: [{ lifecycleId: 'tmp:gate' }], expects: [{ outcome: true }, { after: 'gateFired' }], rows: [
				{ title: 'idle', source: 'requirement', values: { gate: 'idle' }, expect: { 'outcome': 'shot', 'after.gateFired': true } },
				{ title: 'armed', source: 'requirement', values: { gate: 'armed' }, expect: { 'outcome': 'busy', 'after.gateFired': false } },
			] }) } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:valve-s', data: { ...scenario('開閥再檢查', '做 {{ref:openCheck}}', { inputs: [{ lifecycleId: 'tmp:valve' }], expects: [{ outcome: true }, { after: 'valveOpen' }], rows: [{ title: 'closed', source: 'requirement', values: { valve: 'closed' }, expect: { 'outcome': 'stuck', 'after.valveOpen': false } }] }) } },
		])
		expect((await validate(engine)).filter(item => item.code.startsWith('operation.event_'))).toEqual([])
		expect(await rowStatuses(engine, ids['tmp:shoot-s']!)).toEqual([
			{ 'outcome': ['consistent', 'shot'], 'after.gateFired': ['consistent', true] },
			{ 'outcome': ['consistent', 'busy'], 'after.gateFired': ['consistent', false] },
		])
		// 換掉整個結果：open 也不發生，閥維持 closed。
		expect(await rowStatuses(engine, ids['tmp:valve-s']!)).toEqual([{ 'outcome': ['consistent', 'stuck'], 'after.valveOpen': ['consistent', false] }])
	})

	it('reports an event without whenUnavailable that is unavailable after the events before it (D494)', async () => {
		const { engine, ids } = await workspace([
			...statePredicates,
			{ op: 'create', kind: 'operation', alias: 'tmp:openCheck', data: { key: 'openCheck', title: '開閥再檢查', outcomes: [outcome('ok', 'success', { events: [{ lifecycleId: 'tmp:valve', event: 'open', whenUnavailable: 'stuck' }, { lifecycleId: 'tmp:valve', event: 'check' }] }), outcome('stuck', 'failure')] } },
		])
		const found = (await validate(engine)).filter(item => item.code.startsWith('operation.event_'))
		expect(found.map(item => [item.code, item.path])).toEqual([['operation.event_unavailable_unhandled', '/outcomes/0/events/1']])
		expect(found[0]!.message).toContain('after open')
		await expectFocusedEqualsFull(engine, `semantic/operations/${ids['tmp:openCheck']}.json`)
	})

	it('judges each Lifecycle from the snapshot before the operation, and none of the replaced outcome\'s events happen (D493 (2), D494)', async () => {
		const { engine, ids } = await workspace([
			...statePredicates,
			{ op: 'create', kind: 'operation', alias: 'tmp:both', data: { key: 'doorAndLamp', title: '開門開燈', outcomes: [outcome('ok', 'success', { events: [{ lifecycleId: 'tmp:door', event: 'open', whenUnavailable: 'jammed' }, { lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'jammed' }] }), outcome('jammed', 'failure')] } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { ...scenario('開門開燈', '做 {{ref:doorAndLamp}}', { inputs: [{ lifecycleId: 'tmp:door' }, { lifecycleId: 'tmp:lamp' }], expects: [{ outcome: true }, { after: 'lampOn' }], rows: [
				{ title: '都關著', source: 'requirement', values: { door: 'closed', lamp: 'off' }, expect: { 'outcome': 'ok', 'after.lampOn': true } },
				{ title: '門開著', source: 'requirement', values: { door: 'opened', lamp: 'off' }, expect: { 'outcome': 'jammed', 'after.lampOn': false } },
			] }) } },
		])
		expect(await rowStatuses(engine, ids['tmp:s']!)).toEqual([
			{ 'outcome': ['consistent', 'ok'], 'after.lampOn': ['consistent', true] },
			{ 'outcome': ['consistent', 'jammed'], 'after.lampOn': ['consistent', false] },
		])
	})

	it('computes the nouns of a new subject from the effect of the creating outcome (D493 (3))', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:count', data: noun('openCount', { type: 'integer', min: '0', max: '9' }) },
			{ op: 'create', kind: 'operation', alias: 'tmp:install', data: { key: 'installDoor', title: '裝門', outcomes: [outcome('installed', 'success', { creates: 'tmp:door', changes: ['openCount'] })] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:fx', data: { parent: 'tmp:f', statement: '新門的開門次數從零開始。', anchors: [{ operationId: 'installDoor', kind: 'effect', outcome: 'installed' }], expression: { effects: [{ outcome: 'installed', set: { openCount: int('0') } }] } } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { ...scenario('裝門', '裝 {{ref:installDoor}}', { inputs: ['openCount'], expects: [{ outcome: true }, { after: 'openCount' }], rows: [{ title: '舊值不算', source: 'requirement', values: { openCount: '5' }, expect: { 'outcome': 'installed', 'after.openCount': '0' } }] }) } },
		])
		expect(await rowStatuses(engine, ids['tmp:s']!)).toEqual([{ 'outcome': ['consistent', 'installed'], 'after.openCount': ['consistent', '0'] }])
	})

	it('reports the reachable states over the check budget as check incomplete on the operation (D421, D463 (3))', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'operation', alias: 'tmp:open', data: { key: 'openDoor', title: '開門', outcomes: [outcome('opened', 'success', { events: [{ lifecycleId: 'tmp:door', event: 'open' }] })] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '開門之後門是開的。', anchors: [{ operationId: 'openDoor', kind: 'effect', outcome: 'opened' }] } },
		])
		budget.reachIncomplete = true
		const found = (await validate(engine)).filter(item => item.code.startsWith('operation.event_'))
		expect(found.map(item => [item.code, item.kind, item.file, item.path])).toEqual([['operation.event_check_incomplete', 'checkIncomplete', `semantic/operations/${ids['tmp:open']}.json`, '/outcomes/0/events/0']])
		// 交接只因依賴帶進這個操作：沒查完的列成建議（D579 (3)）。
		const { readiness } = await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:r']!, gitCommit: 'commit-1', threads: async () => [] })
		expect(readiness.advisory.filter(entry => entry.finding.node === ids['tmp:open']).map(entry => [entry.kind, entry.finding.code, entry.finding.path])).toEqual([['checkIncomplete', 'operation.event_check_incomplete', '/outcomes/0/events/0']])
	})

	it('reports guards that cannot be derived as check incomplete, naming the derived guards (D405 (4), D463 (4))', async () => {
		// 錨在操作上的決策表讀的名詞改成 boolean 之後，表的格子不合型別、編譯不出來（validate 另外報），合成算不出，推不出區域。
		const { engine, ids } = await workspace([...gate()])
		const mode = await stored(engine, 'noun', ids['tmp:mode']!)
		await write(engine, [{ op: 'update', id: ids['tmp:mode']!, data: { ...mode, type: { type: 'boolean' } } }], { [ids['tmp:mode']!]: await revisionOf(engine, 'noun', ids['tmp:mode']!) })
		const all = await validate(engine)
		const found = all.filter(item => item.file === `semantic/lifecycles/${ids['tmp:gate']}.json` && item.code === 'lifecycle.guard_check_incomplete')
		expect(found.map(item => item.kind)).toEqual(['checkIncomplete'])
		expect(found[0]!.message).toContain('under the guards derived from the operations that trigger its events')
		expect(found[0]!.message).not.toContain('decision-table guards')
	})

	it('skips the guard check for events whose triggering operations have no Rules, and folds the values only one event reads into one (D415, D463 (4))', async () => {
		const texts = ['a', 'b', 'c', 'd']
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: GATE },
			{ op: 'create', kind: 'operation', alias: 'tmp:open', data: { key: 'openDoor', title: '開門', outcomes: [outcome('opened', 'success', { events: [{ lifecycleId: 'tmp:door', event: 'open', whenUnavailable: 'jammed' }] }), outcome('jammed', 'failure')] } },
			{ op: 'create', kind: 'operation', alias: 'tmp:arm', data: { key: 'armGate', title: '上膛', outcomes: [outcome('armed', 'success', { events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'refused' }] }), outcome('refused', 'failure')] } },
			...texts.map((text): SemanticOperation => ({ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: `上膛的條件 ${text}。`, anchors: [{ operationId: 'armGate', kind: 'condition', outcome: 'refused' }] } })),
		])
		const index = await indexOf(engine)
		const analyze = async (alias: string, combinations: number) => guardAbstraction(ids[alias]!, await stored(engine, 'lifecycle', ids[alias]!), { world: indexWorld(index), lifecycles: indexLifecycleResolver(index), limits: { combinations, work: 50_000_000 } })
		// openDoor 沒有 Rule：open 不受限，不做組合。
		const door = await analyze('tmp:door', 1_048_576)
		expect([door.applied, door.statistics]).toEqual([false, undefined])
		// arm 的區域讀四個只有文字的欄（16 組），只有 arm 讀：併成一個 boolean，2 組，不超過上限 8。
		const gate = await analyze('tmp:gate', 8)
		expect([gate.applied, gate.statistics?.combinations]).toEqual([true, 2])
		expect(gate.findings.filter(item => item.code === 'lifecycle.guard_check_incomplete')).toEqual([])
		expect(gate.assumptions).toEqual([GUARD_ABSTRACTION_ASSUMPTION, DERIVED_GUARD_ASSUMPTION])
		// 交接的 Lifecycle 假設也有推出的 guard 那一句。
		const built = await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:gate']!, gitCommit: 'commit-1', threads: async () => [] })
		expect(built.lifecycles.find(item => item.ref === ids['tmp:gate'])!.assumptions).toContain(DERIVED_GUARD_ASSUMPTION)
	})

	it('leaves an event free when one triggering operation has no Rules, so the values only the other events read fold into one (D415, D463 (4))', async () => {
		const table = (key: string, operation: string, pass: string, fail: string, allowed: string): SemanticOperation => ({ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: `${key}。`, anchors: [{ operationId: operation, kind: 'condition' }], decisionTable: { key, inputs: ['mode'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'pass', when: { mode: allowed }, then: { result: pass } }, { key: 'fail', when: { mode: ['a', 'b', 'c'].filter(value => value !== allowed) }, then: { result: fail } }] } } })
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: GATE },
			{ op: 'create', kind: 'noun', alias: 'tmp:mode', data: noun('mode', { type: 'enum', values: ['a', 'b', 'c'] }) },
			// arm 由 armFree（沒有 Rule）和 armA（mode = a）觸發：armFree 讓 arm 不受限。fire 只由 fireB（mode = b）觸發。
			{ op: 'create', kind: 'operation', alias: 'tmp:armFree', data: { key: 'armFree', title: '直接上膛', outcomes: [outcome('armed', 'success', { events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'refused' }] }), outcome('refused', 'failure')] } },
			{ op: 'create', kind: 'operation', alias: 'tmp:armA', data: { key: 'armA', title: 'a 上膛', outcomes: [outcome('armed', 'success', { events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'refused' }] }), outcome('refused', 'failure')] } },
			{ op: 'create', kind: 'operation', alias: 'tmp:fireB', data: { key: 'fireB', title: 'b 擊發', outcomes: [outcome('fired', 'success', { events: [{ lifecycleId: 'tmp:gate', event: 'fire', whenUnavailable: 'blocked' }] }), outcome('blocked', 'failure')] } },
			table('armTable', 'armA', 'armed', 'refused', 'a'),
			table('fireTable', 'fireB', 'fired', 'blocked', 'b'),
		])
		const index = await indexOf(engine)
		const gate = await guardAbstraction(ids['tmp:gate']!, await stored(engine, 'lifecycle', ids['tmp:gate']!), { world: indexWorld(index), lifecycles: indexLifecycleResolver(index), limits: { combinations: 1_048_576, work: 50_000_000 } })
		// mode 只剩 fire 讀：併成一個 boolean，2 組（不併時 mode 的三個值各一組）。
		expect([gate.applied, gate.statistics?.combinations]).toEqual([true, 2])
		expect(gate.findings.filter(item => item.code === 'lifecycle.state_unreachable_under_guards')).toEqual([])
	})

	it('lists the operations and Rules that lifecycles[].anchors names as references when they are outside the scope (18 §2.1, D463 (4))', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'feature', alias: 'tmp:f2', data: { title: '巡檢', summary: '巡檢門。' } },
			{ op: 'create', kind: 'noun', alias: 'tmp:card', data: noun('cardValid', { type: 'boolean' }) },
			{ op: 'create', kind: 'operation', alias: 'tmp:open', data: { key: 'openDoor', title: '開門', outcomes: [outcome('opened', 'success', { events: [{ lifecycleId: 'tmp:door', event: 'open', whenUnavailable: 'jammed' }] }), outcome('rejected', 'failure'), outcome('jammed', 'failure')] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r1', data: { parent: 'tmp:f', statement: '卡片無效不開門。', anchors: [{ operationId: 'openDoor', kind: 'permission', outcome: 'rejected', predicate: 'valid' }], expression: { predicates: { valid: { predicate: { op: 'eq', args: [{ noun: 'cardValid' }, bool(true)] } } } } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r2', data: { parent: 'tmp:f2', statement: '巡檢的人可以關門。', anchors: [{ lifecycleId: 'tmp:door', event: 'close', kind: 'permission' }] } },
		])
		const built = await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:f2']!, gitCommit: 'commit-1', threads: async () => [] })
		const open = built.lifecycles.find(item => item.ref === ids['tmp:door'])!.anchors.find(item => item.on === 'event' && item.name === 'open')!
		expect(open.rules).toEqual([{ ref: ids['tmp:r1'], kind: 'permission' }])
		// 列到的 Rule 都讀得到：r1 和觸發 open 的操作列參照；`from` 是持有引用的範圍內節點（18 §2），兩個都是門的 Lifecycle，不是只列參照的操作。
		const references = new Map(built.references.map(item => [item.ref, item]))
		expect([references.get(ids['tmp:r1']!)?.kind, references.get(ids['tmp:r1']!)?.relations, references.get(ids['tmp:r1']!)?.from]).toEqual(['rule', ['operation.anchor'], [ids['tmp:door']]])
		expect([references.get(ids['tmp:open']!)?.kind, references.get(ids['tmp:open']!)?.relations, references.get(ids['tmp:open']!)?.from]).toEqual(['operation', ['operation.events'], [ids['tmp:door']]])
	})
})

describe('PR #298 review round 2', () => {
	const LIMITS = { combinations: 1_048_576, work: 50_000_000 }
	const analyzeGate = async (engine: Engine, ids: Readonly<Record<string, string>>, limits: Readonly<{ combinations: number; work: number }> = LIMITS) => {
		const index = await indexOf(engine)
		return guardAbstraction(ids['tmp:gate']!, await stored(engine, 'lifecycle', ids['tmp:gate']!), { world: indexWorld(index), lifecycles: indexLifecycleResolver(index), limits })
	}
	const guardCodes = (result: Awaited<ReturnType<typeof analyzeGate>>) => result.findings.filter(item => item.code === 'lifecycle.state_unreachable_under_guards' || item.code === 'lifecycle.guard_check_incomplete').map(item => item.code === 'lifecycle.state_unreachable_under_guards' ? `${item.code} ${item.message.match(/The state (\S+)/u)?.[1]}` : item.code)
	const armGate: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:arm', data: { key: 'armGate', title: '上膛', outcomes: [outcome('armed', 'success', { events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'refused' }] }), outcome('refused', 'failure')] } }
	const armTable = (inputs: readonly unknown[], rules: readonly unknown[]): SemanticOperation => ({ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '上膛的條件。', anchors: [{ operationId: 'armGate', kind: 'condition' }], decisionTable: { key: 'armTable', inputs, outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'first', rules } } })
	/**
	 * 第一個名詞是 b、或其他任何一個名詞是 a 就上膛：區域外只有 (a, b, …, b) 那一組，不是便宜的候選（全取第一個或最後一個等價類、從全取第一個只換一個變數），
	 * 照等價類依序列舉要列到一半。
	 */
	const middle = (keys: readonly string[]): SemanticOperation[] => [
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: GATE },
		...keys.map((key): SemanticOperation => ({ op: 'create', kind: 'noun', data: noun(key, { type: 'enum', values: ['a', 'b'] }) })),
		armGate,
		armTable(keys, [...keys.map((key, at) => ({ key, when: { [key]: at === 0 ? 'b' : 'a' }, then: { result: 'armed' } })), { key: 'other', then: { result: 'refused' } }]),
	]

	it('counts folding a region into one value as work and yields while it searches (D415 (3))', async () => {
		const { engine, ids } = await workspace(middle(['m0', 'm1', 'm2']))
		const small = await analyzeGate(engine, ids, { combinations: LIMITS.combinations, work: 20 })
		expect(guardCodes(small)).toEqual(['lifecycle.guard_check_incomplete'])
		expect(small.findings.find(item => item.code === 'lifecycle.guard_check_incomplete')!.message).toMatch(/did not finish within its work budget of 20 \(SPECDESK_GUARD_WORK_LIMIT; stopped while folding the values only arm reads into one, after checking \d+ of their 8 combinations\)/u)
		const enough = await analyzeGate(engine, ids)
		expect([enough.applied, enough.statistics?.combinations]).toEqual([true, 2])
		// 找區域外的值的工作量算進統計。
		expect(enough.statistics!.work).toBeGreaterThan(20)
	})

	it('yields every 50 ms while it searches for a value outside a region (D415 (3))', async () => {
		const keys = Array.from({ length: 18 }, (_, at) => `m${at}`)
		const { engine, ids } = await workspace(middle(keys))
		const index = await indexOf(engine)
		const data = await stored(engine, 'lifecycle', ids['tmp:gate']!)
		let ticks = 0
		const timer = setInterval(() => { ticks++ }, 10)
		try {
			const started = performance.now()
			const result = await guardAbstraction(ids['tmp:gate']!, data, { world: indexWorld(index), lifecycles: indexLifecycleResolver(index), limits: LIMITS })
			const elapsed = performance.now() - started
			expect([result.applied, result.statistics?.combinations]).toEqual([true, 2])
			expect(ticks, `ticks ${ticks} in ${Math.round(elapsed)} ms`).toBeGreaterThanOrEqual(Math.max(1, Math.floor(elapsed / 250)))
		}
		finally {
			clearInterval(timer)
		}
	}, 60_000)

	it('does not fold a value a decision-table guard reads (M-table)', async () => {
		const gateFire = keyViewOf({ subject: { title: '閘', summary: '先上膛再擊發' }, model: { kind: 'fsm', id: 'gate', initial: 'idle', states: { idle: { on: { arm: 'armed' } }, armed: { on: { fire: 'fired' } }, fired: {} } }, events: { fire: { condition: true } } } as never)
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: gateFire },
			{ op: 'create', kind: 'noun', data: noun('mode', { type: 'enum', values: ['a', 'b'] }) },
			armGate,
			armTable(['mode'], [{ key: 'a', when: { mode: 'a' }, then: { result: 'armed' } }, { key: 'other', then: { result: 'refused' } }]),
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: 'b 才擊發。', anchors: [{ lifecycleId: 'tmp:gate', event: 'fire', kind: 'condition' }], decisionTable: { key: 'fireTable', inputs: ['mode'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'b', when: { mode: 'b' }, then: { ok: true } }, { key: 'a', when: { mode: 'a' }, then: { ok: false } }], guards: [{ event: 'fire', output: 'ok', values: [true] }] } } },
		])
		const result = await analyzeGate(engine, ids)
		// mode 在整條路徑上不變：a 才上膛、b 才擊發，fired 走不到。
		expect([result.applied, result.statistics?.combinations, guardCodes(result)]).toEqual([true, 2, ['lifecycle.state_unreachable_under_guards fired']])
		expect(result.findings.find(item => item.code === 'lifecycle.state_unreachable_under_guards')!.message).toContain('under the decision-table guards and the guards derived from the operations')
	})

	it('does not fold a region that reads the state of the Lifecycle itself (M-self)', async () => {
		// 條件讀的是 arm 不會改到的 member（11 §7.3，D503 (3)）：保險由環境事件開關。
		const both = keyViewOf({ subject: { title: '閘和保險', summary: '保險打開才能上膛' }, model: { kind: 'composition', id: 'gate', defs: {
			bolt: { kind: 'fsm', id: 'bolt', initial: 'idle', states: { idle: { on: { arm: 'armed' } }, armed: { on: { fire: 'fired' } }, fired: {} } },
			safety: { kind: 'fsm', id: 'safety', initial: 'locked', states: { locked: { on: { unlock: 'unlocked' } }, unlocked: {} } },
		}, members: { bolt: 'bolt', safety: 'safety' }, events: { arm: [{ member: 'bolt', event: 'arm' }], fire: [{ member: 'bolt', event: 'fire' }], unlock: [{ member: 'safety', event: 'unlock' }] } } } as never)
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: both },
			armGate,
			armTable([{ lifecycleId: 'tmp:gate', member: ['safety'] }], [{ key: 'open', when: { safety: 'unlocked' }, then: { result: 'armed' } }, { key: 'other', then: { result: 'refused' } }]),
		])
		expect((await validate(engine)).filter(item => item.code.startsWith('anchor.operation_reads_'))).toEqual([])
		const result = await analyzeGate(engine, ids)
		// 保險打開之後就能上膛：armed、fired 都走得到。
		expect([result.applied, guardCodes(result)]).toEqual([true, []])
	})

	it('keeps an event whose region holds no value out of every path (M-never)', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: GATE },
			{ op: 'create', kind: 'noun', data: noun('x', { type: 'integer', min: '0', max: '100' }) },
			armGate,
			armTable(['x'], [{ key: 'over', when: { x: { gt: '200' } }, then: { result: 'armed' } }, { key: 'other', then: { result: 'refused' } }]),
		])
		const result = await analyzeGate(engine, ids)
		expect([result.applied, guardCodes(result)]).toEqual([true, ['lifecycle.state_unreachable_under_guards armed', 'lifecycle.state_unreachable_under_guards fired']])
	})

	it('does not fold a region over the combination limit when no cheap value lies outside it (M-heuristic)', async () => {
		const { engine, ids } = await workspace(middle(['m0', 'm1', 'm2']))
		// 2 × 2 × 2 = 8 組超過上限 7：便宜的候選都在區域裡，不列舉、不併，照原本的方式算也超過上限。
		const over = await analyzeGate(engine, ids, { combinations: 7, work: LIMITS.work })
		expect([over.applied, guardCodes(over)]).toEqual([false, ['lifecycle.guard_check_incomplete']])
		expect(over.findings.find(item => item.code === 'lifecycle.guard_check_incomplete')!.message).toContain('with 8 combinations, over the limit of 7')
		// 上限 8 時列舉得到 (a, b, b)，併成一個 boolean。
		const within = await analyzeGate(engine, ids, { combinations: 8, work: LIMITS.work })
		expect([within.applied, within.statistics?.combinations]).toEqual([true, 2])
	})

	it('folds a region over the combination limit when a cheap value lies outside it (D415)', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: GATE },
			{ op: 'create', kind: 'noun', data: noun('x', { type: 'integer', min: '0', max: '9' }) },
			{ op: 'create', kind: 'noun', data: noun('y', { type: 'integer', min: '0', max: '9' }) },
			armGate,
			// 兩個都小於 5 或兩個都不小於 5 才上膛：兩端都在區域裡，只換一個變數的 (x ≥ 5, y < 5) 在區域外。
			armTable(['x', 'y'], [{ key: 'low', when: { x: { lt: '5' }, y: { lt: '5' } }, then: { result: 'armed' } }, { key: 'high', when: { x: { gte: '5' }, y: { gte: '5' } }, then: { result: 'armed' } }, { key: 'other', then: { result: 'refused' } }]),
		])
		// 2 × 2 = 4 組超過上限 3，不列舉也找得到區域外的值，併成一個 boolean。
		const result = await analyzeGate(engine, ids, { combinations: 3, work: LIMITS.work })
		expect([result.applied, result.statistics?.combinations, guardCodes(result)]).toEqual([true, 2, []])
	})

	it('names only the guards it applies, and its assumptions agree (D405 (3), D463 (4))', async () => {
		const gateFire = keyViewOf({ subject: { title: '閘', summary: '先上膛再擊發' }, model: { kind: 'fsm', id: 'gate', initial: 'idle', states: { idle: { on: { arm: 'armed' } }, armed: { on: { fire: 'fired' } }, fired: {} } }, events: { fire: { condition: true } } } as never)
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: gateFire },
			{ op: 'create', kind: 'noun', data: noun('mode', { type: 'enum', values: ['a', 'b'] }) },
			// arm 由沒有 Rule 的操作觸發：不受限，推出的 guard 不套用。
			armGate,
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '從不擊發。', anchors: [{ lifecycleId: 'tmp:gate', event: 'fire', kind: 'condition' }], decisionTable: { key: 'fireTable', inputs: ['mode'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'b', when: { mode: 'b' }, then: { ok: false } }, { key: 'a', when: { mode: 'a' }, then: { ok: false } }], guards: [{ event: 'fire', output: 'ok', values: [true] }] } } },
		])
		const result = await analyzeGate(engine, ids)
		expect([result.applied, guardCodes(result)]).toEqual([true, ['lifecycle.state_unreachable_under_guards fired']])
		expect(result.assumptions).toEqual([GUARD_ABSTRACTION_ASSUMPTION])
		const message = result.findings.find(item => item.code === 'lifecycle.state_unreachable_under_guards')!.message
		expect(message).toContain('under the decision-table guards no combination')
		expect(message).not.toContain('derived')
	})

	it('says that the derived region includes outcomes reached through whenUnavailable (D463 (3)(4))', () => {
		expect(DERIVED_GUARD_ASSUMPTION).toContain('whenUnavailable')
	})

	it('resolves the outcome from each candidate snapshot, computable when they all agree (D493 (2), D494)', async () => {
		// 栓：s0 -arm-> s1 -reset-> s0；fire 只在 s2 可用（s2 走不到）。
		const latch = keyViewOf({ subject: { title: '栓', summary: '上栓' }, model: { kind: 'fsm', id: 'latch', initial: 's0', states: { s0: { on: { arm: 's1' } }, s1: { on: { reset: 's0' } }, s2: { on: { fire: 's0' } } } } } as never)
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:latch', data: latch },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: GATE },
			// 沒有狀態欄：s0 停在 fire、s1 停在 arm，兩邊都換成 busy。
			{ op: 'create', kind: 'operation', alias: 'tmp:latchOp', data: { key: 'armFire', title: '上栓擊發', outcomes: [outcome('ok', 'success', { events: [{ lifecycleId: 'tmp:latch', event: 'arm', whenUnavailable: 'busy' }, { lifecycleId: 'tmp:latch', event: 'fire', whenUnavailable: 'busy' }] }), outcome('busy', 'failure')] } },
			// 閘：idle 依序成立（ok），armed、fired 停在 arm（busy）：候選不一致，求不出。
			{ op: 'create', kind: 'operation', alias: 'tmp:gateOp', data: { key: 'shoot', title: '上膛擊發', outcomes: [outcome('ok', 'success', { events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'busy' }, { lifecycleId: 'tmp:gate', event: 'fire', whenUnavailable: 'busy' }] }), outcome('busy', 'failure')] } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:latch-s', data: scenario('上栓擊發', '做 {{ref:armFire}}', { inputs: [], expects: [{ outcome: true }], rows: [{ title: '任何狀態', source: 'requirement', values: {}, expect: { outcome: 'busy' } }] }) },
			{ op: 'create', kind: 'scenario', alias: 'tmp:gate-s', data: scenario('上膛擊發', '做 {{ref:shoot}}', { inputs: [], expects: [{ outcome: true }], rows: [{ title: '任何狀態', source: 'requirement', values: {}, expect: { outcome: 'busy' } }] }) },
		])
		expect(await rowStatuses(engine, ids['tmp:latch-s']!)).toEqual([{ outcome: ['consistent', 'busy'] }])
		expect(await rowStatuses(engine, ids['tmp:gate-s']!)).toEqual([{ outcome: ['notEvaluable', undefined] }])
		const found = (await validate(engine)).filter(item => item.code === 'example.not_evaluable')
		expect(found.map(item => item.file)).toEqual([`semantic/scenarios/${ids['tmp:gate-s']}.json`])
		expect(found[0]!.message).toContain('is available in some of the states any reachable state (no state column of it, and no eventPath) allows and not in others, and the outcome then is ok or busy')
	})

	it('does not count effect Rules of a triggering operation as condition Rules of its events (D463 (4))', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:count', data: noun('openCount', { type: 'integer', min: '0', max: '9' }) },
			{ op: 'create', kind: 'operation', alias: 'tmp:open', data: { key: 'openDoor', title: '開門', outcomes: [outcome('opened', 'success', { changes: ['openCount'], events: [{ lifecycleId: 'tmp:door', event: 'open', whenUnavailable: 'jammed' }] }), outcome('jammed', 'failure')] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:fx', data: { parent: 'tmp:f', statement: '開門後次數是一。', anchors: [{ operationId: 'openDoor', kind: 'effect', outcome: 'opened' }], expression: { effects: [{ outcome: 'opened', set: { openCount: int('1') } }] } } },
		])
		const unanchored = (await validate(engine)).filter(item => item.code === 'lifecycle.condition_event_unanchored')
		expect(unanchored.map(item => item.file)).toEqual([`semantic/lifecycles/${ids['tmp:door']}.json`])
		const built = await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:door']!, gitCommit: 'commit-1', threads: async () => [] })
		const open = built.lifecycles.find(item => item.ref === ids['tmp:door'])!.anchors.find(item => item.on === 'event' && item.name === 'open')
		expect(open?.rules ?? []).toEqual([])
		// 觸發的操作照樣列參照，effect Rule 不列。
		expect(built.references.map(item => item.ref)).toContain(ids['tmp:open'])
		expect(built.references.map(item => item.ref)).not.toContain(ids['tmp:fx'])
	})
})

describe('PR #298 review round 3', () => {
	const LIMITS = { combinations: 1_048_576, work: 50_000_000 }
	const GATE_FIRE = keyViewOf({ subject: { title: '閘', summary: '先上膛再擊發' }, model: { kind: 'fsm', id: 'gate', initial: 'idle', states: { idle: { on: { arm: 'armed' } }, armed: { on: { fire: 'fired' } }, fired: {} } }, events: { fire: { condition: true } } } as never)
	/** fire 的決策表 guard 永遠不成立：fired 走不到。 */
	const neverFire: SemanticOperation = { op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '從不擊發。', anchors: [{ lifecycleId: 'tmp:gate', event: 'fire', kind: 'condition' }], decisionTable: { key: 'fireTable', inputs: ['mode'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'b', when: { mode: 'b' }, then: { ok: false } }, { key: 'a', when: { mode: 'a' }, then: { ok: false } }], guards: [{ event: 'fire', output: 'ok', values: [true] }] } } }
	const analyze = async (engine: Engine, ids: Readonly<Record<string, string>>) => {
		const index = await indexOf(engine)
		return guardAbstraction(ids['tmp:gate']!, await stored(engine, 'lifecycle', ids['tmp:gate']!), { world: indexWorld(index), lifecycles: indexLifecycleResolver(index), limits: LIMITS })
	}

	it('does not name the derived guards for an event whose folded region holds every value (D405 (3), D463 (4))', async () => {
		// arm 由 armed、refused 兩個結果觸發，refused 由兩條只有文字的 Rule 給出：arm 受限，但併成一個值之後每組值都在區域裡，不套用。
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: GATE_FIRE },
			{ op: 'create', kind: 'noun', alias: 'tmp:mode', data: noun('mode', { type: 'enum', values: ['a', 'b'] }) },
			{ op: 'create', kind: 'operation', data: { key: 'armGate', title: '上膛', outcomes: [outcome('armed', 'success', { events: [{ lifecycleId: 'tmp:gate', event: 'arm' }] }), outcome('refused', 'failure', { events: [{ lifecycleId: 'tmp:gate', event: 'arm' }] })] } },
			...['甲', '乙'].map((text): SemanticOperation => ({ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: `上膛的條件${text}。`, anchors: [{ operationId: 'armGate', kind: 'condition', outcome: 'refused' }] } })),
			neverFire,
		])
		const result = await analyze(engine, ids)
		const unreachable = result.findings.filter(item => item.code === 'lifecycle.state_unreachable_under_guards')
		expect([result.applied, unreachable.length, result.assumptions]).toEqual([true, 1, [GUARD_ABSTRACTION_ASSUMPTION]])
		expect(unreachable[0]!.message).toContain('under the decision-table guards no combination')
		expect(unreachable[0]!.message).not.toContain('derived')
	})

	it('does not name the derived guards before deriving when every triggered event is free (D405 (3), D463 (4))', async () => {
		// arm 由沒有 Rule 的操作觸發（不受限）；fire 的表在 mode 改型別之後分析不了，訊息在推出 guard 之前就產生。
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: GATE_FIRE },
			{ op: 'create', kind: 'noun', alias: 'tmp:mode', data: noun('mode', { type: 'enum', values: ['a', 'b'] }) },
			{ op: 'create', kind: 'operation', data: { key: 'armGate', title: '上膛', outcomes: [outcome('armed', 'success', { events: [{ lifecycleId: 'tmp:gate', event: 'arm' }] })] } },
			neverFire,
		])
		const mode = await stored(engine, 'noun', ids['tmp:mode']!)
		await write(engine, [{ op: 'update', id: ids['tmp:mode']!, data: { ...mode, type: { type: 'boolean' } } }], { [ids['tmp:mode']!]: await revisionOf(engine, 'noun', ids['tmp:mode']!) })
		const broken = await analyze(engine, ids)
		const incomplete = broken.findings.filter(item => item.code === 'lifecycle.guard_check_incomplete')
		expect(incomplete).toHaveLength(1)
		expect(incomplete[0]!.message).toContain('under the decision-table guards did not run')
		expect(incomplete[0]!.message).not.toContain('derived')
	})

	it('stops resolving the candidate snapshots at the first two that disagree (D493 (2), D494)', () => {
		// n 份 Lifecycle 各有兩個候選快照：第 0 列 arm 可用，第 1 列不可用。ok 觸發每一份的 arm，不可用時換成 w_i；outcomes 的順序是 ok、w_{n-1}、…、w_0。
		// 每個候選組合換成的結果不同；全部算完要 2^n 份，第一組不一致就停只要 O(n) 份。
		const n = 12
		const reach = { status: 'complete' as const, rows: [{ keys: ['idle'], states: [], next: new Map([['arm', 1]]) }, { keys: ['armed'], states: [], next: new Map() }] }
		const events = Array.from({ length: n }, (_, at) => ({ lifecycleId: `L${at}`, event: 'arm', whenUnavailable: `w${at}` }))
		const outcomes = [{ id: 'ok', key: 'ok', code: 'OK', title: 'ok', kind: 'success' as const, changes: [], events }, ...Array.from({ length: n }, (_, at) => n - 1 - at).map(at => ({ id: `w${at}`, key: `w${at}`, code: `W${at}`, title: `w${at}`, kind: 'failure' as const, changes: [] }))]
		let calls = 0
		const result = resolveFromCandidates({ id: 'op', data: {}, deleted: false, outcomes }, 'ok', () => {
			calls++
			return { reach, rows: [0, 1], given: 'any reachable state', describe: rows => rows.join(',') }
		}, event => event.event)
		// 更深一層的候選不一致時，整組候選也不一致：原因照原樣往上，不加「哪些候選狀態」。
		expect('reason' in result && result.reason).toMatch(/^arm is available in some of the states any reachable state allows and not in others, and the outcome then is ok or w\d+ \(D493 \(2\), D494\)$/u)
		expect(calls, `${calls} calls`).toBeLessThan(200)
	})

	it('names the candidate states in which only some of them meet a cycle (D493 (2), D494)', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: GATE },
			// idle：arm 可用，結果是 ok；armed、fired：arm 不可用，a、b 互相換（循環）。
			{ op: 'create', kind: 'operation', alias: 'tmp:loop', data: { key: 'loopArm', title: '循環', outcomes: [outcome('ok', 'success', { events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'a' }] }), outcome('a', 'failure', { events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'b' }] }), outcome('b', 'failure', { events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'a' }] })] } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: scenario('不知道閘在哪', '做 {{ref:loopArm}}', { inputs: [], expects: [{ outcome: true }], rows: [{ title: '任何狀態', source: 'requirement', values: {}, expect: { outcome: 'ok' } }] }) },
		])
		expect(await rowStatuses(engine, ids['tmp:s']!)).toEqual([{ outcome: ['notEvaluable', undefined] }])
		const found = (await validate(engine)).filter(item => item.code === 'example.not_evaluable')
		expect(found).toHaveLength(1)
		expect(found[0]!.message).toContain(`from the states armed, fired of the Lifecycle ${ids['tmp:gate']}, some of the states any reachable state`)
		expect(found[0]!.message).toContain('a → b → a replace each other')
	})
})
