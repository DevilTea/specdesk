import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { newKnownContradictions } from '../src/platform/derived-index/merge-check'
import { validationOf } from '../src/platform/handoff/waivers'
import { computeImpact } from '../src/platform/impact/impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches } from '../src/platform/semantic/coverage'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { checkOperationInvariant, invariantSubject } from '../src/platform/semantic/operation-conclusions'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { expressionWorkspace, indexOf, revisionOf, stored, validate, write } from './support/expressions'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據（PR #299 第二輪 review；11 §7.4「結論衝突的比對」〔共識：D464 (2)、D495〕）：
// (1) invariant 的 Predicate 讀到的決策表輸出（遞移）讀這個結果改的名詞、或結果觸發的 Lifecycle 時，操作後的輸出算不出來，不證（D468、「已表達、模型不可驗」）。
// (2) 換結果照 D493 (2)：`whenUnavailable` 取 `outcomes` 順序最前面的；不可用的事件有一個沒有 `whenUnavailable` 就求不出；`creates` 的 Lifecycle 從初始狀態（D493 (3)）。
//     求不出（循環、沒有 `whenUnavailable`）的路經過目標結果時，目標結果是檢查沒有完成（D495 (1)）；不經過的不受影響。
// (3) 好幾個 `success` 卻沒有表決定時，比對和 invariant 是檢查沒有完成，不報 `anchor.invariant_vacuous`（D495 (1)）。
// (4) 決策表輸出的條件遞移（表讀表）；表完全沒有答案時輸出不可能有值；有操作欄的表寫不出條件，反例可能不是真的。
// (5) Lifecycle 讀不到、快照組合超過上限只影響和它有關的結果。
// (6) merge 前比對時，base 的預算用完的位置用 base 的索引換成結果 ID；Impact 看 base 的操作觸發的 Lifecycle。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const noun = (key: string, type: unknown) => ({ key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type })
const outcome = (key: string, kind: 'success' | 'failure', extra: Readonly<Record<string, unknown>> = {}) => ({ key, code: key.toUpperCase(), title: key, kind, ...extra })
const int = (value: string) => ({ literal: { type: 'integer', value } })
const bool = (value: boolean) => ({ literal: { type: 'boolean', value } })
const tier = (value: string) => ({ op: 'eq', args: [{ noun: 'memberTier' }, { literal: { type: 'enum', value } }] })
const state = (lifecycle: string, value: string) => ({ state: { lifecycleId: lifecycle }, in: [value] })
const all = (...args: unknown[]) => ({ op: 'all', args })
/** 條件成立時是 2、否則是 1：和固定是 1 的 `effect` 只在條件成立時不同。 */
const differ = (condition: unknown) => ({ op: 'if', condition, then: int('2'), else: int('1') })

const BASE: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'noun', alias: 'tmp:count', data: noun('tokenCount', { type: 'integer', min: '0', max: '9' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:tier', data: noun('memberTier', { type: 'enum', values: ['gold', 'basic'] }) },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '會員', summary: '會員的操作。' } },
]

async function workspace(extra: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...BASE, ...extra])
	return { engine, ids: result.aliases }
}

type Engine = Awaited<ReturnType<typeof workspace>>['engine']

const effect = (alias: string, operation: string, target: string, set: Readonly<Record<string, unknown>>): SemanticOperation =>
	({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的效果。`, anchors: [{ operationId: operation, kind: 'effect', outcome: target }], expression: { effects: [{ outcome: target, set }] } } })
/** 同一個結果上兩個改 tokenCount 的 `effect`：一個是 1，一個在 `condition` 成立時是 2。 */
const pair = (operation: string, target: string, condition: unknown): readonly SemanticOperation[] =>
	[effect(`tmp:${target}1`, operation, target, { tokenCount: int('1') }), effect(`tmp:${target}2`, operation, target, { tokenCount: differ(condition) })]
const invariant = (alias: string, operation: string, target: string, predicate: unknown): SemanticOperation =>
	({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的 invariant。`, anchors: [{ operationId: operation, kind: 'invariant', outcome: target, predicate: 'p' }], expression: { predicates: { p: { predicate } } } } })

/** vip 照 memberTier 算：gold 是 true。 */
const LEVEL: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:level', data: { parent: 'tmp:f', statement: '等級。', decisionTable: { key: 'levelTable', inputs: ['memberTier'], outputs: [{ key: 'vip', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [
	{ key: 'gold', when: { memberTier: 'gold' }, then: { vip: true } }, { key: 'basic', when: { memberTier: 'basic' }, then: { vip: false } },
] } } }
const VIP = { output: 'levelTable.vip' }

/** 燈：off -turnOn-> on -turnOff-> off。 */
const lampModel = (id = 'lamp') => keyViewOf({ subject: { title: `燈 ${id}`, summary: '開關燈' }, model: { kind: 'fsm', id, initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never)
/** 閘：idle -arm-> armed -disarm-> idle。 */
const GATE = keyViewOf({ subject: { title: '閘', summary: '上膛' }, model: { kind: 'fsm', id: 'gate', initial: 'idle', states: { idle: { on: { arm: 'armed' } }, armed: { on: { disarm: 'idle' } } } } } as never)
const LIFECYCLES: readonly SemanticOperation[] = [{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: lampModel() }, { op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: GATE }]
const operation = (key: string, outcomes: readonly unknown[]): SemanticOperation => ({ op: 'create', kind: 'operation', alias: `tmp:${key}`, data: { key, title: key, outcomes } })

const CODES = ['effect.conflict', 'effect.conflict_check_incomplete', 'anchor.effect_breaks_invariant', 'anchor.invariant_proof_incomplete', 'anchor.invariant_vacuous']
const conclusions = (list: readonly ValidationDiagnostic[]) => withoutLifecycleChecks(list).filter(item => CODES.includes(item.code))
const found = async (engine: Engine) => conclusions(await validate(engine)).map(item => [item.code, item.path])

async function verdict(engine: Engine, rule: string) {
	const index = await indexOf(engine)
	const world = indexWorld(index)
	return (await checkOperationInvariant(world, invariantSubject(world, rule, 0)!, indexLifecycleResolver(index))).verdict
}

describe('an invariant reading a decision table output after the effects (D468)', () => {
	it('does not prove it when the table reads a noun the outcome changes: the output is not computed again', async () => {
		// upgrade 把 tier 改成 gold：操作後 vip 是 true，invariant「vip 是 false」其實不成立（證明裡的 vip 還是操作前的值，會假的證明成立）。
		const upgrade = await workspace([LEVEL, operation('upgrade', [outcome('done', 'success', { changes: ['memberTier'] })]), effect('tmp:a', 'upgrade', 'done', { memberTier: { literal: { type: 'enum', value: 'gold' } } }), invariant('tmp:inv', 'upgrade', 'done', { op: 'eq', args: [VIP, bool(false)] })])
		expect(await verdict(upgrade.engine, upgrade.ids['tmp:inv']!)).toMatchObject({ status: 'skipped', reason: 'unverifiable' })
		// downgrade 把 tier 改成 basic：操作後 vip 是 false，「不是 vip 或是 gold」其實成立（證明裡的 vip 還是 true，會報假的矛盾）。
		const keeps = { op: 'any', args: [{ op: 'eq', args: [VIP, bool(false)] }, tier('gold')] }
		const downgrade = await workspace([LEVEL, operation('downgrade', [outcome('done', 'success', { changes: ['memberTier'] })]), effect('tmp:a', 'downgrade', 'done', { memberTier: { literal: { type: 'enum', value: 'basic' } } }), invariant('tmp:inv', 'downgrade', 'done', keeps)])
		const skipped = await verdict(downgrade.engine, downgrade.ids['tmp:inv']!)
		expect(skipped).toMatchObject({ status: 'skipped', reason: 'unverifiable' })
		expect(skipped.status === 'skipped' && skipped.detail).toContain('levelTable.vip')
		expect(await found(downgrade.engine)).toEqual([])
		// 結果只改 tokenCount：vip 不受影響，照常證明。
		const other = await workspace([LEVEL, operation('touch', [outcome('done', 'success', { changes: ['tokenCount'] })]), effect('tmp:a', 'touch', 'done', { tokenCount: int('1') }), invariant('tmp:inv', 'touch', 'done', keeps)])
		expect(await verdict(other.engine, other.ids['tmp:inv']!)).toEqual({ status: 'proved' })
	})

	it('follows a table that reads another table, and a table reading the state of a Lifecycle the outcome changes', async () => {
		const allow: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:allow', data: { parent: 'tmp:f', statement: '允許。', decisionTable: { key: 'allowTable', inputs: ['levelTable.vip'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [
			{ key: 'y', when: { 'levelTable.vip': true }, then: { ok: true } }, { key: 'n', when: { 'levelTable.vip': false }, then: { ok: false } },
		] } } }
		const keeps = { op: 'any', args: [{ op: 'eq', args: [{ output: 'allowTable.ok' }, bool(false)] }, tier('gold')] }
		const chained = await workspace([LEVEL, allow, operation('downgrade', [outcome('done', 'success', { changes: ['memberTier'] })]), effect('tmp:a', 'downgrade', 'done', { memberTier: { literal: { type: 'enum', value: 'basic' } } }), invariant('tmp:inv', 'downgrade', 'done', keeps)])
		expect(await verdict(chained.engine, chained.ids['tmp:inv']!)).toMatchObject({ status: 'skipped', reason: 'unverifiable' })
		// 表讀燈的狀態，結果觸發 turnOn：操作後的狀態不是名詞值的函數。
		const lit: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:lit', data: { parent: 'tmp:f', statement: '亮。', decisionTable: { key: 'litTable', inputs: [{ lifecycleId: 'tmp:lamp' }], outputs: [{ key: 'bright', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [
			{ key: 'on', when: { lamp: 'on' }, then: { bright: true } }, { key: 'off', when: { lamp: 'off' }, then: { bright: false } },
		] } } }
		const lamp = await workspace([...LIFECYCLES, lit, operation('light', [outcome('lit', 'success', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'already' }] }), outcome('already', 'failure')]), invariant('tmp:inv', 'light', 'lit', { op: 'eq', args: [{ output: 'litTable.bright' }, bool(false)] })])
		expect(await verdict(lamp.engine, lamp.ids['tmp:inv']!)).toMatchObject({ status: 'skipped', reason: 'state' })
	})
})

describe('replacing outcomes when events are unavailable (D463 (3), D493 (2), D494, D495 (1))', () => {
	it('replaces with the whenUnavailable earliest in outcomes when several events are unavailable', async () => {
		// ok 觸發 lamp.turnOn（換 lampOn）和 gate.arm（換 gateArmed）：燈開著、閘上膛時兩個都不可用，換成前面的 lampOn。
		const both = (condition: unknown) => workspace([...LIFECYCLES,
			operation('go', [
				outcome('ok', 'success', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'lampOn' }, { lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'gateArmed' }] }),
				outcome('lampOn', 'failure', { changes: ['tokenCount'] }), outcome('gateArmed', 'failure', { changes: ['tokenCount'] })]),
			...pair('go', 'gateArmed', condition)])
		expect(await found((await both(all(state('tmp:lamp', 'on'), state('tmp:gate', 'armed')))).engine)).toEqual([])
		expect(await found((await both(all(state('tmp:lamp', 'off'), state('tmp:gate', 'armed')))).engine)).toEqual([['effect.conflict', '/outcomes/2']])
	})

	it('selects nothing when one of the unavailable events has no whenUnavailable', async () => {
		// ok 觸發 lamp.turnOn（換 lampOn）和 gate.arm（沒有 whenUnavailable）：燈開著、閘上膛時求不出，不是 lampOn；lampOn 只在燈開著、閘沒上膛時。
		const mixed = (condition: unknown) => workspace([...LIFECYCLES,
			operation('go', [
				outcome('ok', 'success', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'lampOn' }, { lifecycleId: 'tmp:gate', event: 'arm' }] }),
				outcome('lampOn', 'failure', { changes: ['tokenCount'] })]),
			...pair('go', 'lampOn', condition)])
		expect(await found((await mixed(state('tmp:gate', 'armed'))).engine)).toEqual([])
		expect(await found((await mixed(state('tmp:gate', 'idle'))).engine)).toEqual([['effect.conflict', '/outcomes/1']])
	})

	it('reports check incomplete when an unsolvable replacement passes through the outcome, and leaves other outcomes alone', async () => {
		// ok -(燈開著)-> a -(閘上膛)-> b -(燈開著)-> a：燈開著、閘上膛時循環，求不出，a 可能就是選到的那個。
		// other 由外部決定，和這條路無關：照常比。
		const { engine } = await workspace([...LIFECYCLES,
			operation('go', [
				outcome('ok', 'success', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'a' }] }),
				outcome('a', 'failure', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'b' }] }),
				outcome('b', 'failure', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'a' }] }),
				outcome('other', 'failure', { changes: ['tokenCount'], source: 'environment' })]),
			...pair('go', 'a', state('tmp:gate', 'idle')),
			...pair('go', 'other', tier('gold')),
		])
		const list = conclusions(await validate(engine))
		expect(list.map(item => [item.kind, item.code, item.path])).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/1'], ['knownContradiction', 'effect.conflict', '/outcomes/3']])
		expect(list[0]!.message).toContain('a cycle')
	})

	it('judges the events of an outcome that creates the Lifecycle from its initial state (D493 (3))', async () => {
		// made 建立燈再 turnOn（初始是 off，一定可用），永遠不換成 fb；reused 觸發 turnOff（換 fb2），所以燈也從操作之前的快照判斷。
		const { engine } = await workspace([...LIFECYCLES,
			{ op: 'create', kind: 'noun', alias: 'tmp:new', data: noun('makeNew', { type: 'boolean' }) },
			{ op: 'create', kind: 'operation', alias: 'tmp:make', data: { key: 'make', title: 'make', params: ['makeNew'], outcomes: [
				outcome('made', 'success', { changes: ['tokenCount'], creates: 'tmp:lamp', events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'fb' }] }),
				outcome('reused', 'success', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOff', whenUnavailable: 'fb2' }] }),
				outcome('fb', 'failure', { changes: ['tokenCount'] }),
				outcome('fb2', 'failure', { changes: ['tokenCount'] })] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:pick', data: { parent: 'tmp:f', statement: '新的或重用。', anchors: [{ operationId: 'make', kind: 'condition' }], decisionTable: { key: 'pick', inputs: ['makeNew'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
				{ key: 'n', when: { makeNew: true }, then: { result: 'made' } }, { key: 'r', when: { makeNew: false }, then: { result: 'reused' } }] } } },
			...pair('make', 'fb', state('tmp:lamp', 'on')),
			...pair('make', 'fb2', state('tmp:lamp', 'off')),
		])
		// fb 永遠選不到（兩個 effect 不比）；fb2 在燈關著時選到，兩個 effect 在那裡不同。
		expect(await found(engine)).toEqual([['effect.conflict', '/outcomes/3']])
	})

	it('only lets the Lifecycles and snapshot combinations of related outcomes make the check incomplete', async () => {
		// ok 觸發九盞燈的 turnOn（換 fail）：每盞燈兩類快照，2^9 = 512 種組合超過上限，fail 是檢查沒有完成；other 和它無關，照常比。
		const lamps = Array.from({ length: 9 }, (_, at): SemanticOperation => ({ op: 'create', kind: 'lifecycle', alias: `tmp:lamp${at}`, data: lampModel(`lamp${at}`) }))
		const { engine } = await workspace([...lamps,
			operation('go', [
				outcome('ok', 'success', { changes: ['tokenCount'], events: lamps.map((_, at) => ({ lifecycleId: `tmp:lamp${at}`, event: 'turnOn', whenUnavailable: 'fail' })) }),
				outcome('fail', 'failure', { changes: ['tokenCount'] }),
				outcome('other', 'failure', { changes: ['tokenCount'], source: 'environment' })]),
			...pair('go', 'fail', tier('gold')),
			...pair('go', 'other', tier('gold')),
		])
		const list = conclusions(await validate(engine))
		expect(list.map(item => [item.kind, item.code, item.path])).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/1'], ['knownContradiction', 'effect.conflict', '/outcomes/2']])
		expect(list[0]!.message).toContain('more than 256 combinations')
	})
})

describe('several successes without a deciding table (D463, D495 (1))', () => {
	it('reports check incomplete instead of a vacuous invariant', async () => {
		const { engine, ids } = await workspace([
			operation('buy', [outcome('small', 'success', { changes: ['tokenCount'] }), outcome('large', 'success', { changes: ['tokenCount'] })]),
			effect('tmp:a', 'buy', 'small', { tokenCount: int('1') }),
			invariant('tmp:inv', 'buy', 'large', tier('gold')),
		])
		const list = withoutLifecycleChecks(await validate(engine)).filter(item => item.code.startsWith('anchor.') || item.code.startsWith('operation.'))
		expect(list.map(item => [item.kind, item.code, item.node])).toEqual([['unfinished', 'operation.success_undecided', ids['tmp:buy']], ['checkIncomplete', 'anchor.invariant_proof_incomplete', ids['tmp:inv']]])
		expect(list[1]!.message).toContain('no decision table decides')
	})
})

describe('decision table outputs the premise reads (D468)', () => {
	// 進入：讀 allowTable.ok 的表在 ok 是 false 時拒絕；兩個 effect 在 basic 時不同。
	const enter = (tables: readonly SemanticOperation[], output: string) => workspace([...tables,
		operation('enter', [outcome('entered', 'success', { changes: ['tokenCount'] }), outcome('denied', 'failure')]),
		{ op: 'create', kind: 'rule', alias: 'tmp:gate', data: { parent: 'tmp:f', statement: '只有允許的。', anchors: [{ operationId: 'enter', kind: 'condition' }], decisionTable: { key: 'enterTable', inputs: [output], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
			{ key: 'no', when: { [output]: false }, then: { result: 'denied' } }] } } },
		...pair('enter', 'entered', tier('basic'))])

	it('follows a table that reads another table', async () => {
		const allow: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:allow', data: { parent: 'tmp:f', statement: '允許。', decisionTable: { key: 'allowTable', inputs: ['levelTable.vip'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [
			{ key: 'y', when: { 'levelTable.vip': true }, then: { ok: true } }, { key: 'n', when: { 'levelTable.vip': false }, then: { ok: false } },
		] } } }
		// basic 時 vip 是 false、ok 是 false，選不到 entered。
		expect(await found((await enter([LEVEL, allow], 'allowTable.ok')).engine)).toEqual([])
	})

	it('treats an output the table never gives as impossible, and an output of a table with an operation column as a free value', async () => {
		// 表唯一的列對不到任何輸入（tokenCount 最多是 9）：ok 沒有值，選到 entered 的情況永遠不成立，不比。
		const empty: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:allow', data: { parent: 'tmp:f', statement: '允許。', decisionTable: { key: 'allowTable', inputs: ['tokenCount'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'x', when: { tokenCount: { gt: '20' } }, then: { ok: true } }] } } }
		expect(await found((await enter([empty], 'allowTable.ok')).engine)).toEqual([])
		// 有操作欄的表（錨在 other 上）：ok 寫不出條件，反例可能不是真的，是檢查沒有完成。
		const operated: readonly SemanticOperation[] = [
			operation('other', [outcome('done', 'success'), outcome('no', 'failure')]),
			{ op: 'create', kind: 'rule', alias: 'tmp:allow', data: { parent: 'tmp:f', statement: '允許。', anchors: [{ operationId: 'other', kind: 'condition' }], decisionTable: { key: 'allowTable', inputs: [{ operation: true }, 'memberTier'], outputs: [{ key: 'result', type: { outcome: true } }, { key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [
				{ key: 'g', when: { operation: 'other', memberTier: 'gold' }, then: { result: 'done', ok: true } }, { key: 'b', when: { operation: 'other', memberTier: 'basic' }, then: { result: 'no', ok: false } },
			] } } },
		]
		const list = conclusions(await validate((await enter(operated, 'allowTable.ok')).engine))
		expect(list.map(item => [item.kind, item.code])).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete']])
		expect(list[0]!.message).toContain('operation column')
	})
})

describe('merge and Impact (D483 (3), 21 §5)', () => {
	it('places a check the budget skipped on the base by the base index', async () => {
		const { engine, ids } = await workspace([
			operation('buy', [outcome('bought', 'success', { changes: ['tokenCount'] }), outcome('refused', 'failure', { source: 'environment' })]),
			...pair('buy', 'bought', tier('gold')),
		])
		const op = ids['tmp:buy']!
		const baseIndex = await indexOf(engine)
		const data = await stored(engine, 'operation', op)
		await write(engine, [{ op: 'update', id: op, data: { ...data, outcomes: [outcome('pending', 'failure', { source: 'environment' }), ...(data.outcomes as Record<string, unknown>[])] } }], { [op]: await revisionOf(engine, 'operation', op) })
		clearDerivedIndexCache()
		const resultIndex = await indexOf(engine)
		const result = (await validationOf(resultIndex)).filter(item => item.code === 'effect.conflict')
		expect(result.map(item => item.path)).toEqual(['/outcomes/1'])
		// base 在 bought（base 的 /outcomes/0）預算用完：同一個結果的矛盾比不出是不是新的，只擋 G2。
		const skipped = (path: string): ValidationDiagnostic => ({ level: 'advisory', kind: 'checkIncomplete', code: 'effect.conflict_check_incomplete', path, node: op, target: ids['tmp:count']!, message: 'budget', sampling: { claim: 'effect', budgetExhausted: true } })
		const indexes = { result: resultIndex, base: baseIndex }
		expect(newKnownContradictions(result, [skipped('/outcomes/0')], indexes)).toEqual([])
		// base 的 /outcomes/1 是 refused：不是同一個結果，矛盾照樣是新的。
		expect(newKnownContradictions(result, [skipped('/outcomes/1')], indexes).map(item => item.path)).toEqual(['/outcomes/1'])
	})

	it('lists the Rules when a Lifecycle only the base operation triggers changes', async () => {
		const { engine, ids } = await workspace([...LIFECYCLES,
			operation('light', [outcome('lit', 'success', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'already' }] }), outcome('already', 'failure', { changes: ['tokenCount'] })]),
			effect('tmp:fx', 'light', 'already', { tokenCount: int('1') }),
		])
		const base = await indexOf(engine)
		const op = ids['tmp:light']!
		const lamp = ids['tmp:lamp']!
		const data = await stored(engine, 'operation', op)
		const always = keyViewOf({ subject: { title: '燈 lamp', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off', turnOn: 'off' } } } } } as never)
		await write(engine, [
			{ op: 'update', id: op, data: { ...data, outcomes: (data.outcomes as Record<string, unknown>[]).map(item => Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'events'))) } },
			{ op: 'update', id: lamp, data: always },
		], { [op]: await revisionOf(engine, 'operation', op), [lamp]: await revisionOf(engine, 'lifecycle', lamp) })
		clearDerivedIndexCache()
		// head 的操作不再觸發燈，base 的觸發：燈改了照樣列 effect 的 Rule。
		const listed = computeImpact(await indexOf(engine), [lamp], PRODUCT_IMPACT_POLICY, new Set(), base).filter(node => node.via.some(via => via.relation === 'anchors.dependency' && via.changed === lamp)).map(node => node.id)
		expect(listed).toEqual([ids['tmp:fx']])
	})
})
