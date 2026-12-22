import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { newKnownContradictions } from '../src/platform/derived-index/merge-check'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { validationOf } from '../src/platform/handoff/waivers'
import { computeImpact } from '../src/platform/impact/impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { setCheckLimits } from '../src/platform/semantic/check-limits'
import { clearCoverageCaches } from '../src/platform/semantic/coverage'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { checkOperationInvariant, invariantSubject } from '../src/platform/semantic/operation-conclusions'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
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
// (7)（第三輪 review）由決策表輸出算出的名詞（`definedBy: { output }`）就是那個輸出（D468）：操作前照表算，操作後和輸出一樣判斷要不要證；定義算不出來時不報反例。
// (8)（第三輪）合成只有一部分求不出時，確定的部分照樣查：反例是已知矛盾（D464 (2)、D472），沒有反例才是檢查沒有完成；已經確定換掉的結果不算求不出（D493 (2)）。
// (9)（第三輪）讀到同一份 Lifecycle 好幾個 member 的狀態時，反例要在可達的快照裡；可達快照列不出來時不報反例（D355）。
// (6) merge 前比對時，base 的預算用完的位置用 base 的索引換成結果 ID；Impact 看 base 的操作觸發的 Lifecycle。

const cleanup: string[] = []
afterEach(async () => {
	setCheckLimits(undefined)
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const noun = (key: string, type: unknown, extra: Readonly<Record<string, unknown>> = {}) => ({ key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type, ...extra })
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

/** 由 levelTable.vip 算出的名詞（D468）。 */
const IS_VIP: SemanticOperation = { op: 'create', kind: 'noun', alias: 'tmp:isVip', data: noun('isVip', { type: 'boolean' }, { definedBy: VIP }) }
const is = (left: unknown, value: boolean) => ({ op: 'eq', args: [left, bool(value)] })
/** 一欄 boolean 的表：輸出 yes 就是那一欄的值。 */
const echo = (key: string, input: unknown, column: string): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${key}`, data: { parent: 'tmp:f', statement: `${key} 的表。`, decisionTable: { key, inputs: [input], outputs: [{ key: 'yes', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [
	{ key: 'y', when: { [column]: true }, then: { yes: true } }, { key: 'n', when: { [column]: false }, then: { yes: false } },
] } } })
/** 讀燈的狀態的表：開著是 bright。 */
const LIT: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:lit', data: { parent: 'tmp:f', statement: '亮。', decisionTable: { key: 'litTable', inputs: [{ lifecycleId: 'tmp:lamp' }], outputs: [{ key: 'bright', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [
	{ key: 'on', when: { lamp: 'on' }, then: { bright: true } }, { key: 'off', when: { lamp: 'off' }, then: { bright: false } },
] } } }

/** 燈：off -turnOn-> on -turnOff-> off。 */
const lampModel = (id = 'lamp') => keyViewOf({ subject: { title: `燈 ${id}`, summary: '開關燈' }, model: { kind: 'fsm', id, initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never)
/** 閘：idle -arm-> armed -disarm-> idle。 */
const GATE = keyViewOf({ subject: { title: '閘', summary: '上膛' }, model: { kind: 'fsm', id: 'gate', initial: 'idle', states: { idle: { on: { arm: 'armed' } }, armed: { on: { disarm: 'idle' } } } } } as never)
const LIFECYCLES: readonly SemanticOperation[] = [{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: lampModel() }, { op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: GATE }]
const operation = (key: string, outcomes: readonly unknown[]): SemanticOperation => ({ op: 'create', kind: 'operation', alias: `tmp:${key}`, data: { key, title: key, outcomes } })

const CODES = ['effect.conflict', 'effect.conflict_check_incomplete', 'anchor.effect_breaks_invariant', 'anchor.invariant_proof_incomplete', 'anchor.invariant_vacuous']
const conclusions = (list: readonly ValidationDiagnostic[]) => withoutLifecycleChecks(list).filter(item => CODES.includes(item.code))
const kinds = async (engine: Engine) => conclusions(await validate(engine)).map(item => [item.kind, item.code, item.path])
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
		const lamp = await workspace([...LIFECYCLES, LIT, operation('light', [outcome('lit', 'success', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'already' }] }), outcome('already', 'failure')]), invariant('tmp:inv', 'light', 'lit', { op: 'eq', args: [{ output: 'litTable.bright' }, bool(false)] })])
		expect(await verdict(lamp.engine, lamp.ids['tmp:inv']!)).toMatchObject({ status: 'skipped', reason: 'state' })
	})
})

const tierTo = (operationKey: string, value: string): readonly SemanticOperation[] => [operation(operationKey, [outcome('done', 'success', { changes: ['memberTier'] })]), effect('tmp:a', operationKey, 'done', { memberTier: { literal: { type: 'enum', value } } })]
const light: SemanticOperation = operation('light', [outcome('lit', 'success', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'already' }] }), outcome('already', 'failure')])

describe('an invariant reading a value a decision table output determines (D468)', () => {
	const unverifiable = { status: 'skipped', reason: 'unverifiable' }

	it('treats a noun defined by an output as that output after the effects', async () => {
		// upgrade 之後 isVip 是 true；downgrade 之後「不是 isVip 或是 gold」成立。
		const upgrade = await workspace([LEVEL, IS_VIP, ...tierTo('upgrade', 'gold'), invariant('tmp:inv', 'upgrade', 'done', is({ noun: 'isVip' }, false))])
		expect(await verdict(upgrade.engine, upgrade.ids['tmp:inv']!)).toMatchObject(unverifiable)
		const keeps = { op: 'any', args: [is({ noun: 'isVip' }, false), tier('gold')] }
		const downgrade = await workspace([LEVEL, IS_VIP, ...tierTo('downgrade', 'basic'), invariant('tmp:inv', 'downgrade', 'done', keeps)])
		expect(await verdict(downgrade.engine, downgrade.ids['tmp:inv']!)).toMatchObject(unverifiable)
		expect(await found(downgrade.engine)).toEqual([])
		// 只改 tokenCount：isVip 不受影響，照表算之後證得出（isVip 和 gold 同時成立或同時不成立）。
		const other = await workspace([LEVEL, IS_VIP, operation('touch', [outcome('done', 'success', { changes: ['tokenCount'] })]), effect('tmp:a', 'touch', 'done', { tokenCount: { op: 'if', condition: all(is({ noun: 'isVip' }, true), tier('basic')), then: int('9'), else: int('1') } }), invariant('tmp:inv', 'touch', 'done', all(keeps, { op: 'lte', args: [{ noun: 'tokenCount' }, int('5')] }))])
		expect(await verdict(other.engine, other.ids['tmp:inv']!)).toEqual({ status: 'proved' })
		// effect 直接寫 isVip（error 另外報，D468）：操作後的值照定義，不照 effect。
		const written = await workspace([LEVEL, IS_VIP, operation('force', [outcome('done', 'success', { changes: ['isVip'] })]), effect('tmp:a', 'force', 'done', { isVip: bool(true) }), invariant('tmp:inv', 'force', 'done', keeps)])
		expect(await verdict(written.engine, written.ids['tmp:inv']!)).toEqual({ status: 'proved' })
	})

	it('follows a table that reads such a noun, and such a noun whose table reads a Lifecycle the outcome changes', async () => {
		const chained = await workspace([LEVEL, IS_VIP, echo('vipTable', 'isVip', 'isVip'), ...tierTo('upgrade', 'gold'), invariant('tmp:inv', 'upgrade', 'done', is({ output: 'vipTable.yes' }, false))])
		expect(await verdict(chained.engine, chained.ids['tmp:inv']!)).toMatchObject(unverifiable)
		const bright: SemanticOperation = { op: 'create', kind: 'noun', alias: 'tmp:bright', data: noun('isBright', { type: 'boolean' }, { definedBy: { output: 'litTable.bright' } }) }
		const lamp = await workspace([...LIFECYCLES, LIT, bright, light, invariant('tmp:inv', 'light', 'lit', is({ noun: 'isBright' }, false))])
		expect(await verdict(lamp.engine, lamp.ids['tmp:inv']!)).toMatchObject({ status: 'skipped', reason: 'state' })
	})

	it('follows what the Predicate column of the table reads: a noun, an output and a Lifecycle state', async () => {
		const reads = (predicate: unknown): readonly SemanticOperation[] => [{ op: 'create', kind: 'rule', alias: 'tmp:q', data: { parent: 'tmp:f', statement: '判斷。', expression: { predicates: { q: { predicate } } } } }, echo('qTable', { predicate: 'q' }, 'q')]
		const never = (operationKey: string, target: string) => invariant('tmp:inv', operationKey, target, is({ output: 'qTable.yes' }, false))
		const byNoun = await workspace([...reads(tier('gold')), ...tierTo('upgrade', 'gold'), never('upgrade', 'done')])
		expect(await verdict(byNoun.engine, byNoun.ids['tmp:inv']!)).toMatchObject(unverifiable)
		const byOutput = await workspace([LEVEL, ...reads(is(VIP, true)), ...tierTo('upgrade', 'gold'), never('upgrade', 'done')])
		expect(await verdict(byOutput.engine, byOutput.ids['tmp:inv']!)).toMatchObject(unverifiable)
		const byState = await workspace([...LIFECYCLES, ...reads(state('tmp:lamp', 'on')), light, never('light', 'lit')])
		expect(await verdict(byState.engine, byState.ids['tmp:inv']!)).toMatchObject({ status: 'skipped', reason: 'state' })
	})

	it('does not prove an invariant on the state of a Lifecycle the outcome only creates', async () => {
		const { engine, ids } = await workspace([...LIFECYCLES, operation('make', [outcome('made', 'success', { creates: 'tmp:lamp' })]), invariant('tmp:inv', 'make', 'made', state('tmp:lamp', 'on'))])
		expect(await verdict(engine, ids['tmp:inv']!)).toMatchObject({ status: 'skipped', reason: 'state' })
	})

	it('ignores a noun it only reads as a type: its value is not read', async () => {
		// cnt 的型別照 otherCount 寫，值是 tokenCount；otherCount 在 changes 裡、沒有 effect，不影響：操作後 cnt 是 0，違反「至少 1」。
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:other', data: noun('otherCount', { type: 'integer', min: '0', max: '9' }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:cnt', data: { parent: 'tmp:f', statement: '數量。', expression: { formulas: { cnt: { type: { noun: 'otherCount' }, expression: { noun: 'tokenCount' } } } } } },
			operation('zero', [outcome('done', 'success', { changes: ['tokenCount', 'otherCount'] })]), effect('tmp:a', 'zero', 'done', { tokenCount: int('0') }),
			invariant('tmp:inv', 'zero', 'done', { op: 'gte', args: [{ formula: 'cnt' }, int('1')] }),
		])
		expect(await verdict(engine, ids['tmp:inv']!)).toMatchObject({ status: 'counterexample' })
		expect(await kinds(engine)).toEqual([['knownContradiction', 'anchor.effect_breaks_invariant', '/anchors/0']])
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

	it('checks the certain part of an outcome an unsolvable replacement may select, and leaves other outcomes alone', async () => {
		// ok -(燈開著)-> a -(閘上膛)-> b -(燈開著)-> a：燈開著、閘上膛時循環，求不出，a 可能就是選到的那個。
		// other 由外部決定，和這條路無關：照常比。
		const go = (condition: unknown) => workspace([...LIFECYCLES,
			operation('go', [
				outcome('ok', 'success', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'a' }] }),
				outcome('a', 'failure', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'b' }] }),
				outcome('b', 'failure', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'a' }] }),
				outcome('other', 'failure', { changes: ['tokenCount'], source: 'environment' })]),
			...pair('go', 'a', condition),
			...pair('go', 'other', tier('gold')),
		])
		// 閘沒上膛、燈開著時確定選到 a：兩個 effect 在那裡不同，是已知矛盾。
		expect(await kinds((await go(state('tmp:gate', 'idle'))).engine)).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/1'], ['knownContradiction', 'effect.conflict', '/outcomes/3']])
		// 只在閘上膛時不同：那裡求不出，確定的部分沒有反例。
		const list = conclusions(await validate((await go(state('tmp:gate', 'armed'))).engine))
		expect(list.map(item => [item.kind, item.code, item.path])).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/1'], ['knownContradiction', 'effect.conflict', '/outcomes/3']])
		expect(list[0]!.message).toContain('a cycle')
	})

	it('checks where the outcome is certain when its event has no whenUnavailable', async () => {
		const go = (...rules: readonly SemanticOperation[]) => workspace([...LIFECYCLES, operation('go', [outcome('ok', 'success', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn' }] })]), ...rules])
		// 燈關著時確定選到 ok。
		expect(await kinds((await go(...pair('go', 'ok', state('tmp:lamp', 'off')))).engine)).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/0']])
		expect(await kinds((await go(...pair('go', 'ok', state('tmp:lamp', 'on')))).engine)).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/0']])
		const atLeastOne = { op: 'gte', args: [{ noun: 'tokenCount' }, int('1')] }
		expect(await kinds((await go(effect('tmp:a', 'go', 'ok', { tokenCount: int('0') }), invariant('tmp:inv', 'go', 'ok', atLeastOne))).engine)).toEqual([['knownContradiction', 'anchor.effect_breaks_invariant', '/anchors/0']])
		// 確定的部分沒有反例：不能升到證明，也不是 vacuous（前提在確定的部分永遠不成立時，求不出的部分還沒查）。
		const keeps = await go(effect('tmp:a', 'go', 'ok', { tokenCount: int('1') }), invariant('tmp:inv', 'go', 'ok', atLeastOne))
		expect(await verdict(keeps.engine, keeps.ids['tmp:inv']!)).toMatchObject({ status: 'incomplete' })
		const vacuous = await go(effect('tmp:a', 'go', 'ok', { tokenCount: int('1') }), invariant('tmp:inv', 'go', 'ok', { op: 'gt', args: [{ noun: 'tokenCount' }, int('20')] }))
		expect(await kinds(vacuous.engine)).toEqual([['checkIncomplete', 'anchor.invariant_proof_incomplete', '/anchors/0']])
	})

	it('checks an invariant in the certain part when the effects agree there', async () => {
		// 兩個 effect 都是 0（一致）；燈開著時求不出，燈關著時確定選到 ok，操作後違反「至少 1」。
		const { engine } = await workspace([...LIFECYCLES, operation('go', [outcome('ok', 'success', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn' }] })]),
			effect('tmp:a', 'go', 'ok', { tokenCount: int('0') }), effect('tmp:b', 'go', 'ok', { tokenCount: int('0') }),
			invariant('tmp:inv', 'go', 'ok', { op: 'gte', args: [{ noun: 'tokenCount' }, int('1')] })])
		expect((await kinds(engine)).sort()).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/0'], ['knownContradiction', 'anchor.effect_breaks_invariant', '/anchors/0']])
	})

	it('does not count an outcome that is certainly replaced before the unsolvable step', async () => {
		// ok -(燈開著)-> a；a 的 arm 沒有 whenUnavailable：燈開著、閘上膛時求不出，但確定不是 ok。
		const go = (target: string, condition: unknown) => workspace([...LIFECYCLES, operation('go', [
			outcome('ok', 'success', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'a' }] }),
			outcome('a', 'failure', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:gate', event: 'arm' }] })]), ...pair('go', target, condition)])
		expect(await kinds((await go('ok', state('tmp:lamp', 'on'))).engine)).toEqual([])
		expect(await kinds((await go('ok', state('tmp:lamp', 'off'))).engine)).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/0']])
		expect(await kinds((await go('a', state('tmp:gate', 'armed'))).engine)).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/1']])
		// a、b 循環：ok 在循環之前就確定換掉了。
		const loop = await workspace([...LIFECYCLES, operation('go', [
			outcome('ok', 'success', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'a' }] }),
			outcome('a', 'failure', { events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'b' }] }),
			outcome('b', 'failure', { events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'a' }] })]), ...pair('go', 'ok', state('tmp:lamp', 'on'))])
		expect(await kinds(loop.engine)).toEqual([])
	})

	it('does not judge the events after the first unavailable one of the same Lifecycle (D494)', async () => {
		// 燈開著：turnOn 不可用，換成 b；turnOff 沒有快照可以判斷，不算不可用，所以 a（在 b 前面）永遠選不到。
		const { engine } = await workspace([...LIFECYCLES, operation('go', [
			outcome('ok', 'success', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'b' }, { lifecycleId: 'tmp:lamp', event: 'turnOff', whenUnavailable: 'a' }] }),
			outcome('a', 'failure', { changes: ['tokenCount'] }), outcome('b', 'failure', { changes: ['tokenCount'] })]),
		...pair('go', 'a', tier('gold')), ...pair('go', 'b', tier('gold'))])
		expect(await kinds(engine)).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/2']])
	})

	it('ignores an unreadable Lifecycle of an outcome no table selects, and keeps the certain part of the others', async () => {
		// unused 沒有 Rule 給出，它的燈刪掉了；fail 只在 gate 的 arm 不可用時由 ok 換到。
		const outcomes = (unused: Readonly<Record<string, unknown>>) => [
			outcome('ok', 'success', { events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'fail' }] }),
			outcome('unused', 'failure', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'fail' }], ...unused }),
			outcome('fail', 'failure', { changes: ['tokenCount'] })]
		const deleted = async (unused: Readonly<Record<string, unknown>>, condition: unknown) => {
			const { engine, ids } = await workspace([...LIFECYCLES, operation('go', outcomes(unused)), ...pair('go', 'fail', condition)])
			const lamp = ids['tmp:lamp']!
			await write(engine, [{ op: 'delete', id: lamp }], { [lamp]: await revisionOf(engine, 'lifecycle', lamp) })
			clearDerivedIndexCache()
			return await kinds(engine)
		}
		expect(await deleted({}, state('tmp:gate', 'armed'))).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/2']])
		expect(await deleted({}, state('tmp:gate', 'idle'))).toEqual([])
		// unused 由外部決定（可能選到）：它換不換成 fail 不知道；確定的部分照樣有反例，沒有反例時是檢查沒有完成。
		expect(await deleted({ source: 'environment' }, state('tmp:gate', 'armed'))).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/2']])
		expect(await deleted({ source: 'environment' }, state('tmp:gate', 'idle'))).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/2']])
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
		// ok 本身：九盞燈都關著時確定選到，其他快照確定換成 fail，不必列組合。
		const own = (condition: unknown) => workspace([...lamps, operation('go', [
			outcome('ok', 'success', { changes: ['tokenCount'], events: lamps.map((_, at) => ({ lifecycleId: `tmp:lamp${at}`, event: 'turnOn', whenUnavailable: 'fail' })) }),
			outcome('fail', 'failure')]), ...pair('go', 'ok', condition)])
		expect(await kinds((await own(state('tmp:lamp3', 'off'))).engine)).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/0']])
		expect(await kinds((await own(state('tmp:lamp3', 'on'))).engine)).toEqual([])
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

	it('checks the inputs a table decides, even when it leaves others undecided', async () => {
		// 表在 < 3 選 small、≥ 5 選 large：3、4 沒有決定。
		const size: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:size', data: { parent: 'tmp:f', statement: '大小。', anchors: [{ operationId: 'buy', kind: 'condition' }], decisionTable: { key: 'sizeTable', inputs: ['tokenCount'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
			{ key: 'few', when: { tokenCount: { lt: '3' } }, then: { result: 'small' } }, { key: 'many', when: { tokenCount: { gte: '5' } }, then: { result: 'large' } }] } } }
		const { engine } = await workspace([operation('buy', [outcome('small', 'success', { changes: ['tokenCount'] }), outcome('large', 'success', { changes: ['tokenCount'] })]), size,
			...pair('buy', 'small', { op: 'lt', args: [{ noun: 'tokenCount' }, int('1')] }),
			effect('tmp:l', 'buy', 'large', { tokenCount: int('0') }), invariant('tmp:inv', 'buy', 'large', { op: 'gte', args: [{ noun: 'tokenCount' }, int('1')] })])
		expect((await kinds(engine)).sort()).toEqual([['knownContradiction', 'anchor.effect_breaks_invariant', '/anchors/0'], ['knownContradiction', 'effect.conflict', '/outcomes/0']])
	})

	it('reports check incomplete for an outcome an undecided success may be replaced by', async () => {
		// small、large 沒有表決定；燈開著時 small 換成 fail。
		const { engine } = await workspace([...LIFECYCLES, operation('buy', [
			outcome('small', 'success', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'fail' }] }), outcome('large', 'success'),
			outcome('fail', 'failure', { changes: ['tokenCount'] })]), ...pair('buy', 'fail', tier('gold'))])
		const list = conclusions(await validate(engine))
		expect(list.map(item => [item.kind, item.code, item.path])).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/2']])
		expect(list[0]!.message).toContain('small replaced by it')
	})

	it('still checks an outcome an outside system decides when a table of the operation cannot be analyzed', async () => {
		// 表的輸入改了型別之後編譯不出來（error 另外報）：ok 求不出；down 由外部決定，區域不受限。
		const table: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:t', data: { parent: 'tmp:f', statement: '拒絕。', anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'goTable', inputs: ['memberTier'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'b', when: { memberTier: 'basic' }, then: { result: 'denied' } }] } } }
		const { engine, ids } = await workspace([operation('go', [outcome('ok', 'success', { changes: ['tokenCount'] }), outcome('denied', 'failure'), outcome('down', 'failure', { source: 'environment', changes: ['tokenCount'] })]), table,
			...pair('go', 'ok', { op: 'lt', args: [{ noun: 'tokenCount' }, int('5')] }), ...pair('go', 'down', { op: 'lt', args: [{ noun: 'tokenCount' }, int('5')] })])
		const id = ids['tmp:tier']!
		const data = await stored(engine, 'noun', id)
		await write(engine, [{ op: 'update', id, data: { ...data, type: { type: 'boolean' } } }], { [id]: await revisionOf(engine, 'noun', id) })
		clearDerivedIndexCache()
		expect(await kinds(engine)).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/0'], ['knownContradiction', 'effect.conflict', '/outcomes/2']])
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

describe('nouns a decision table output determines, in the premise and the effects (D468)', () => {
	const enter = (extra: readonly SemanticOperation[], condition: unknown) => workspace([LEVEL, IS_VIP, operation('enter', [outcome('entered', 'success', { changes: ['tokenCount'] }), outcome('denied', 'failure')]), ...extra, ...pair('enter', 'entered', condition)])
	const gate: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:gate', data: { parent: 'tmp:f', statement: '只有 VIP。', anchors: [{ operationId: 'enter', kind: 'condition' }], decisionTable: { key: 'enterTable', inputs: ['isVip'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'no', when: { isVip: false }, then: { result: 'denied' } }] } } }

	it('computes the noun by the table in the condition table and in the effects', async () => {
		// basic 時 isVip 是 false：選不到 entered。gold 時選得到。
		expect(await kinds((await enter([gate], tier('basic'))).engine)).toEqual([])
		expect(await kinds((await enter([gate], tier('gold'))).engine)).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/0']])
		// effect 自己讀 isVip：basic 而且 isVip 不可能；gold 而且 isVip 可能。
		expect(await kinds((await enter([], all(tier('basic'), is({ noun: 'isVip' }, true)))).engine)).toEqual([])
		expect(await kinds((await enter([], all(tier('gold'), is({ noun: 'isVip' }, true)))).engine)).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/0']])
	})

	it('does not report a counterexample on a noun whose definition does not resolve', async () => {
		// isVip 的型別改成整數，和輸出的型別不同（error 另外報）：值算不出來，反例可能不是真的。
		const { engine, ids } = await enter([], is({ noun: 'isVip' }, true))
		expect(await kinds(engine)).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/0']])
		const id = ids['tmp:level']!
		const data = JSON.parse(JSON.stringify(await stored(engine, 'rule', id)))
		data.decisionTable.outputs[0].type = { type: 'integer', min: '0', max: '1' }
		for (const [at, row] of data.decisionTable.rules.entries()) row.then = { [data.decisionTable.outputs[0].id]: at === 0 ? '1' : '0' }
		await write(engine, [{ op: 'update', id, data }], { [id]: await revisionOf(engine, 'rule', id) })
		clearDerivedIndexCache()
		const list = conclusions(await validate(engine))
		expect(list.map(item => [item.kind, item.code])).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete']])
		expect(list[0]!.message).toContain('the definition of the noun')
	})

	it('gives the same diagnostics for the written operation or Rule as a full validation', async () => {
		const { engine, ids } = await enter([gate, invariant('tmp:inv', 'enter', 'entered', all(is({ noun: 'isVip' }, true), { op: 'gte', args: [{ noun: 'tokenCount' }, int('2')] }))], tier('basic'))
		const full = withoutLifecycleChecks(await validate(engine))
		for (const file of [`semantic/operations/${ids['tmp:enter']}.json`, `semantic/rules/${ids['tmp:inv']}.json`]) {
			clearFocusedCache()
			expect(withoutLifecycleChecks(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file])))).toEqual(full.filter(item => item.file === file))
		}
		expect(conclusions(full).map(item => item.code)).toEqual(['anchor.effect_breaks_invariant'])
	})
})

describe('Lifecycle states a counterexample reads (D355)', () => {
	/** 兩台一起動的機器：go 讓左右同時從 0 走到 1，所以「左 1、右 0」走不到。 */
	const PAIR = keyViewOf({ subject: { title: '一對', summary: '一起動' }, model: { kind: 'composition', id: 'both', defs: {
		left: { kind: 'fsm', id: 'left', initial: 'l0', states: { l0: { on: { go: 'l1' } }, l1: { type: 'final' } } },
		right: { kind: 'fsm', id: 'right', initial: 'r0', states: { r0: { on: { go: 'r1' } }, r1: { type: 'final' } } },
	}, members: { left: 'left', right: 'right' }, events: { go: [{ member: 'left', event: 'go' }, { member: 'right', event: 'go' }] }, finalMembers: ['left', 'right'] } } as never)
	const at = (member: string, value: string) => ({ state: { lifecycleId: 'tmp:pair', member: [member] }, in: [value] })
	const go = (condition: unknown) => workspace([{ op: 'create', kind: 'lifecycle', alias: 'tmp:pair', data: PAIR }, operation('go', [outcome('ok', 'success', { changes: ['tokenCount'] })]), ...pair('go', 'ok', condition)])

	it('only reports a combination of member states some reachable snapshot has', async () => {
		expect(await kinds((await go(all(at('left', 'l1'), at('right', 'r0')))).engine)).toEqual([])
		expect(await kinds((await go(all(at('left', 'l1'), at('right', 'r1')))).engine)).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/0']])
	})

	it('reports check incomplete when the reachable snapshots cannot be listed', async () => {
		const { engine } = await go(at('left', 'l1'))
		setCheckLimits({ lifecycleWork: 1, proofCases: 1024 })
		clearDerivedIndexCache()
		const list = conclusions(await validate(engine))
		expect(list.map(item => [item.kind, item.code])).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete']])
		expect(list[0]!.message).toContain('may be in a state the Lifecycle never reaches')
	})
})

describe('merge and Impact (D483 (3), 21 §5)', () => {
	it('does not count a conflict as new when only the missing whenUnavailable is added', async () => {
		const { engine, ids } = await workspace([...LIFECYCLES, operation('go', [
			outcome('ok', 'success', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn' }] }), outcome('fail', 'failure', { source: 'environment' })]),
		effect('tmp:a', 'go', 'ok', { tokenCount: int('1') }), effect('tmp:b', 'go', 'ok', { tokenCount: int('2') })])
		const base = await indexOf(engine)
		const id = ids['tmp:go']!
		const data = JSON.parse(JSON.stringify(await stored(engine, 'operation', id)))
		data.outcomes[0].events[0].whenUnavailable = data.outcomes[1].id
		await write(engine, [{ op: 'update', id, data }], { [id]: await revisionOf(engine, 'operation', id) })
		clearDerivedIndexCache()
		const result = await indexOf(engine)
		const [after, before] = [await validationOf(result), await validationOf(base)]
		expect([before, after].map(list => list.filter(item => item.code === 'effect.conflict').length)).toEqual([1, 1])
		expect(newKnownContradictions(after, before, { result, base })).toEqual([])
	})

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
