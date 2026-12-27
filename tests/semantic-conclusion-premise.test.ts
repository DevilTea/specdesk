import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { newKnownContradictions } from '../src/platform/derived-index/merge-check'
import { replayedOn } from '../src/platform/derived-index/new-contradictions'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { computeImpact } from '../src/platform/impact/impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { setCheckLimits } from '../src/platform/semantic/check-limits'
import { claimGate } from '../src/platform/semantic/claim-plan'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { checkOperationInvariant, invariantSubject } from '../src/platform/semantic/operation-conclusions'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, revisionOf, stored, useSlicedClaims, validate, write } from './support/expressions'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據（PR #299 第二輪 review；11 §7.4「結論衝突的比對」〔共識：D464 (2)、D495〕）：
// (1) invariant 的 Predicate 讀到的決策表輸出（遞移）讀這個結果改的名詞、或結果觸發的 Lifecycle 時，操作後的輸出算不出來，不證（D468、「已表達、模型不可驗」）。
// (2) 換結果照 D493 (2)：`whenUnavailable` 取 `outcomes` 順序最前面的；不可用的事件有一個沒有 `whenUnavailable` 就求不出；`creates` 的 Lifecycle 從初始狀態（D493 (3)）。
//     求不出（循環、沒有 `whenUnavailable`）的路經過目標結果時，目標結果是檢查沒有完成（D495 (1)）；不經過的不受影響。
// (3) 好幾個 `success` 卻沒有表決定時，比對和 invariant 是檢查沒有完成，不報 `anchor.invariant_vacuous`（D495 (1)）。
// (4) 決策表輸出的條件遞移（表讀表）；有操作欄的表、刪掉的表，輸出沒有值。
// (5) Lifecycle 讀不到、快照組合超過上限只影響和它有關的結果。
// (7)（第三輪 review）由決策表輸出算出的名詞（`definedBy: { output }`）就是那個輸出（D468）：操作前照表算，操作後和輸出一樣判斷要不要證；定義算不出來時不報反例。
// (8)（第三輪）合成只有一部分求不出時，確定的部分照樣查：反例是已知矛盾（D464 (2)、D472），沒有反例才是檢查沒有完成；已經確定換掉的結果不算求不出（D493 (2)）。
// (9)（第三輪）讀到同一份 Lifecycle 好幾個 member 的狀態時，反例要在可達的快照裡；可達快照列不出來時不報反例（D355）。
// (10)（第四輪）讀到的表沒有單一答案的輸入（缺口、互相矛盾）是求不出（D495 (1)）：確定的部分有反例照樣是已知矛盾；沒有反例、而前提碰得到那些輸入時是檢查沒有完成，
//      不是證明成立，也不是前提永遠不成立。宣告成 infeasible 的組合不會發生；只有無關的 effect 讀到時不影響。
// (6) merge 前比對時，base 超過上限而沒有檢查的位置上的矛盾也算，靠重放分新舊（D505）；Impact 看 base 的操作觸發的 Lifecycle。

/** 有值時，決策表的分析當成超過方塊代數的預算、改用 solver 的結果（真的超過要上千列）。 */
const solver = vi.hoisted((): { answer?: Readonly<{ gap: boolean; contradiction?: boolean }> } => ({}))
vi.mock('../src/platform/semantic/decision-table-check', async (importOriginal) => {
	const original = await importOriginal<typeof import('../src/platform/semantic/decision-table-check')>()
	return { ...original, checkDecisionTable: async (...args: Parameters<typeof original.checkDecisionTable>) => {
		const check = await original.checkDecisionTable(...args)
		return solver.answer === undefined ? check : { ...check, analysis: { status: 'fallback', boxes: 100_001, gap: solver.answer.gap ? { exists: true, witness: {} } : { exists: false }, contradiction: solver.answer.contradiction ? { exists: true, witness: {} } : { exists: false } } }
	} }
})

/** 是 true 時證明層丟出例外（模擬內部錯誤）。 */
const broken = vi.hoisted(() => ({ proof: false }))
vi.mock('bedrock/expression', async (importOriginal) => {
	const original = await importOriginal<typeof import('bedrock/expression')>()
	const guarded = <Args extends unknown[], Result>(run: (...args: Args) => Result) => (...args: Args): Result => {
		if (broken.proof) throw new Error('Internal error: broken on purpose')
		return run(...args)
	}
	return { ...original, checkExpression: guarded(original.checkExpression), proveExpression: guarded(original.proveExpression) }
})

const cleanup: string[] = []
afterEach(async () => {
	broken.proof = false
	delete solver.answer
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

const CODES = ['effect.conflict', 'effect.conflict_check_incomplete', 'anchor.effect_breaks_invariant', 'anchor.invariant_proof_incomplete', 'anchor.invariant_vacuous', 'anchor.invariant_not_checked']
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
		expect(await found(downgrade.engine)).toEqual([['anchor.invariant_not_checked', '/anchors/0']])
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
		expect(await found(downgrade.engine)).toEqual([['anchor.invariant_not_checked', '/anchors/0']])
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

	it('takes a noun with a definition by its definition, even when the outcome lists it in its changes', async () => {
		// changes 列了由定義算出的名詞（effect 不能寫它，D468）：值照定義，定義讀的 memberTier 沒有改，操作後不變。直接讀、經過表讀都一樣。
		const isGold: readonly SemanticOperation[] = [{ op: 'create', kind: 'rule', alias: 'tmp:g', data: { parent: 'tmp:f', statement: 'gold。', expression: { predicates: { goldTier: { predicate: tier('gold') } } } } },
			{ op: 'create', kind: 'noun', alias: 'tmp:isGold', data: noun('isGold', { type: 'boolean' }, { definedBy: { predicate: 'goldTier' } }) }]
		for (const [changed, reads, extra] of [['isVip', { noun: 'isVip' }, [LEVEL, IS_VIP]], ['isVip', { output: 'vipTable.yes' }, [LEVEL, IS_VIP, echo('vipTable', 'isVip', 'isVip')]], ['isGold', { output: 'goldTable.yes' }, [...isGold, echo('goldTable', 'isGold', 'isGold')]]] as const) {
			const { engine, ids } = await workspace([...extra, operation('touch', [outcome('done', 'success', { changes: [changed] })]), invariant('tmp:inv', 'touch', 'done', is(reads, true))])
			expect(await verdict(engine, ids['tmp:inv']!)).toEqual({ status: 'proved' })
		}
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
		// 確定的部分沒有反例：不能升到證明。Predicate 在任何輸入都不成立時，求不出的部分也不會發生，是 vacuous。
		const keeps = await go(effect('tmp:a', 'go', 'ok', { tokenCount: int('1') }), invariant('tmp:inv', 'go', 'ok', atLeastOne))
		expect(await verdict(keeps.engine, keeps.ids['tmp:inv']!)).toMatchObject({ status: 'incomplete' })
		const vacuous = await go(effect('tmp:a', 'go', 'ok', { tokenCount: int('1') }), invariant('tmp:inv', 'go', 'ok', { op: 'gt', args: [{ noun: 'tokenCount' }, int('20')] }))
		expect(await kinds(vacuous.engine)).toEqual([['unfinished', 'anchor.invariant_vacuous', '/anchors/0']])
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
		expect(list.map(item => [item.kind, item.code, item.node])).toEqual([['unfinished', 'operation.success_undecided', ids['tmp:buy']], ['unfinished', 'operation.change_not_computed', ids['tmp:buy']], ['checkIncomplete', 'anchor.invariant_proof_incomplete', ids['tmp:inv']]])
		expect(list[2]!.message).toContain('no decision table decides')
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
			{ key: 'no', when: { [output]: false }, then: { result: 'denied' } }, { key: 'yes', when: { [output]: true }, then: { result: 'entered' } }] } } },
		...pair('enter', 'entered', tier('basic'))])

	it('follows a table that reads another table', async () => {
		const allow: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:allow', data: { parent: 'tmp:f', statement: '允許。', decisionTable: { key: 'allowTable', inputs: ['levelTable.vip'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [
			{ key: 'y', when: { 'levelTable.vip': true }, then: { ok: true } }, { key: 'n', when: { 'levelTable.vip': false }, then: { ok: false } },
		] } } }
		// basic 時 vip 是 false、ok 是 false，選不到 entered。
		expect(await found((await enter([LEVEL, allow], 'allowTable.ok')).engine)).toEqual([])
	})

	it('cannot tell the outcome where the table gives no output, or the table has an operation column', async () => {
		// 表唯一的列對不到任何輸入（tokenCount 最多是 9）：ok 永遠沒有值，選不選得到 entered 求不出。
		const empty: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:allow', data: { parent: 'tmp:f', statement: '允許。', decisionTable: { key: 'allowTable', inputs: ['tokenCount'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'x', when: { tokenCount: { gt: '20' } }, then: { ok: true } }] } } }
		expect(await found((await enter([empty], 'allowTable.ok')).engine)).toEqual([['effect.conflict_check_incomplete', '/outcomes/0']])
		// 有操作欄的表（錨在 other 上）：ok 只在 other 裡有值，是檢查沒有完成。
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
	const gate: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:gate', data: { parent: 'tmp:f', statement: '只有 VIP。', anchors: [{ operationId: 'enter', kind: 'condition' }], decisionTable: { key: 'enterTable', inputs: ['isVip'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'no', when: { isVip: false }, then: { result: 'denied' } }, { key: 'yes', when: { isVip: true }, then: { result: 'entered' } }] } } }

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

	it('has no answer where a table reads a noun whose definition does not resolve', async () => {
		// condition 的 Predicate 讀 vipTable，vipTable 讀 isVip；isVip 的型別和輸出不同之後沒有值，選不選得到 entered 求不出。
		const passes: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:passes', data: { parent: 'tmp:f', statement: '通過。', anchors: [{ operationId: 'enter', kind: 'condition', outcome: 'denied', predicate: 'passes' }], expression: { predicates: { passes: { predicate: is({ output: 'vipTable.yes' }, true) } } } } }
		const { engine, ids } = await enter([echo('vipTable', 'isVip', 'isVip'), passes], tier('gold'))
		expect(await kinds(engine)).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/0']])
		const id = ids['tmp:level']!
		const data = JSON.parse(JSON.stringify(await stored(engine, 'rule', id)))
		data.decisionTable.outputs[0].type = { type: 'integer', min: '0', max: '1' }
		for (const [at, row] of data.decisionTable.rules.entries()) row.then = { [data.decisionTable.outputs[0].id]: at === 0 ? '1' : '0' }
		await write(engine, [{ op: 'update', id, data }], { [id]: await revisionOf(engine, 'rule', id) })
		clearDerivedIndexCache()
		expect(await kinds(engine)).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/0']])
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

	it('calls an invariant vacuous when only a combination no snapshot has satisfies the premise', async () => {
		const never = await workspace([{ op: 'create', kind: 'lifecycle', alias: 'tmp:pair', data: PAIR }, operation('go', [outcome('ok', 'success', { changes: ['tokenCount'] })]), effect('tmp:a', 'go', 'ok', { tokenCount: int('1') }), invariant('tmp:inv', 'go', 'ok', all(at('left', 'l1'), at('right', 'r0')))])
		expect(await kinds(never.engine)).toEqual([['unfinished', 'anchor.invariant_vacuous', '/anchors/0']])
		const both = await workspace([{ op: 'create', kind: 'lifecycle', alias: 'tmp:pair', data: PAIR }, operation('go', [outcome('ok', 'success', { changes: ['tokenCount'] })]), effect('tmp:a', 'go', 'ok', { tokenCount: int('1') }), invariant('tmp:inv', 'go', 'ok', all(at('left', 'l1'), at('right', 'r1')))])
		expect(await verdict(both.engine, both.ids['tmp:inv']!)).toEqual({ status: 'proved' })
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
		const [after, before] = [await validateDerivedIndex(result), await validateDerivedIndex(base)]
		expect([before, after].map(list => list.filter(item => item.code === 'effect.conflict').length)).toEqual([1, 1])
		expect(newKnownContradictions(after, before, { result, base })).toEqual([])
	})

	it('counts a contradiction where the base skipped the check: replaying it on the base tells whether it is new (D505)', async () => {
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
		const result = (await validateDerivedIndex(resultIndex)).filter(item => item.code === 'effect.conflict')
		expect(result.map(item => item.path)).toEqual(['/outcomes/1'])
		// base 在 bought（base 的 /outcomes/0）超過上限、沒有檢查：比位置分不出新舊，留給重放；base 有同樣的矛盾，所以不是新的。
		const skipped = (path: string): ValidationDiagnostic => ({ level: 'advisory', kind: 'checkIncomplete', code: 'effect.conflict_check_incomplete', path, node: op, target: ids['tmp:count']!, message: 'budget', sampling: { claim: 'effect', budgetExhausted: true } })
		const indexes = { result: resultIndex, base: baseIndex }
		expect(newKnownContradictions(result, [skipped('/outcomes/0')], indexes).map(item => item.path)).toEqual(['/outcomes/1'])
		expect(await replayedOn(baseIndex, resultIndex, result, claimGate('wait'))).toEqual(['before'])
	})

	it('lists the Rules when a Lifecycle a decision table column reads changes, like a Predicate reading the same state', async () => {
		// 表的 Lifecycle 欄、condition 的 Predicate、effect 和 invariant 讀到的輸出：燈的可達狀態變了，前提或值就可能變。
		const O = operation('go', [outcome('ok', 'success', { changes: ['tokenCount'] }), outcome('no', 'failure')])
		const one = effect('tmp:e', 'go', 'ok', { tokenCount: int('1') })
		const holds = (extra: unknown = { op: 'gte', args: [{ noun: 'tokenCount' }, int('1')] }) => invariant('tmp:inv', 'go', 'ok', extra)
		const gate = (inputs: readonly unknown[], column: string, yes: unknown, no: unknown): SemanticOperation => ({ op: 'create', kind: 'rule', alias: 'tmp:c', data: { parent: 'tmp:f', statement: '看狀態。', anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'gate', inputs, outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'y', when: { [column]: yes }, then: { result: 'ok' } }, { key: 'n', when: { [column]: no }, then: { result: 'no' } }] } } })
		const listed = async (...rules: readonly SemanticOperation[]) => {
			const { engine, ids } = await workspace([{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: lampModel() }, O, ...rules])
			const base = await indexOf(engine)
			const lamp = ids['tmp:lamp']!
			// 不再走得到 on。
			const stuck = keyViewOf({ subject: { title: '燈 lamp', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'off' } }, on: { on: { turnOff: 'off' } } } } } as never)
			await write(engine, [{ op: 'update', id: lamp, data: stuck }], { [lamp]: await revisionOf(engine, 'lifecycle', lamp) })
			clearDerivedIndexCache()
			const names = new Map(Object.entries(ids).map(([alias, id]) => [id, alias]))
			return computeImpact(await indexOf(engine), [lamp], PRODUCT_IMPACT_POLICY, new Set(), base).map(item => names.get(item.id)).filter(name => name === 'tmp:e' || name === 'tmp:inv').sort()
		}
		expect(await listed(gate([{ lifecycleId: 'tmp:lamp' }], 'lamp', 'on', 'off'), one, holds())).toEqual(['tmp:e', 'tmp:inv'])
		expect(await listed(LIT, gate(['litTable.bright'], 'litTable.bright', true, false), one, holds())).toEqual(['tmp:e', 'tmp:inv'])
		expect(await listed(LIT, effect('tmp:e', 'go', 'ok', { tokenCount: differ(is({ output: 'litTable.bright' }, true)) }), holds())).toEqual(['tmp:e', 'tmp:inv'])
		// 只有 invariant 讀得到時只列它。
		expect(await listed(LIT, one, holds(is({ output: 'litTable.bright' }, true)))).toEqual(['tmp:inv'])
		expect(await listed(LIT, one, holds())).toEqual([])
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

describe('decision table inputs without a single answer (D468, D495 (1); PR #299 fourth review)', () => {
	const RANK: SemanticOperation = { op: 'create', kind: 'noun', alias: 'tmp:rank', data: noun('rank', { type: 'enum', values: ['gold', 'silver', 'basic'] }) }
	const FLAG: SemanticOperation = { op: 'create', kind: 'noun', alias: 'tmp:flag', data: noun('flag', { type: 'boolean' }) }
	const rank = (value: string) => ({ op: 'eq', args: [{ noun: 'rank' }, { literal: { type: 'enum', value } }] })
	/** vip 照 rank 算：gold 是 true、basic 是 false；silver 沒有列（缺口），`extra` 補其他的列或宣告。 */
	const level = (rules: readonly unknown[] = [], extra: Readonly<Record<string, unknown>> = {}): SemanticOperation => ({ op: 'create', kind: 'rule', alias: 'tmp:level', data: { parent: 'tmp:f', statement: '等級。', decisionTable: { key: 'levelTable', inputs: ['rank'], outputs: [{ key: 'vip', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [
		{ key: 'gold', when: { rank: 'gold' }, then: { vip: true } }, { key: 'basic', when: { rank: 'basic' }, then: { vip: false } }, ...rules], ...extra } } })
	const condition = (alias: string, target: string, predicate: unknown): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${alias}`, data: { parent: 'tmp:f', statement: `${alias} 的條件。`, anchors: [{ operationId: 'enter', kind: 'condition', outcome: target, predicate: alias }], expression: { predicates: { [alias]: { predicate } } } } })
	/** 只有 vip 進得去。 */
	const onlyVip = condition('onlyVip', 'denied', is(VIP, true))
	const ENTER = operation('enter', [outcome('closed', 'failure', { changes: ['tokenCount'] }), outcome('entered', 'success', { changes: ['tokenCount', 'flag'] }), outcome('denied', 'failure', { changes: ['tokenCount'] })])
	const enter = (...rules: readonly SemanticOperation[]) => workspace([RANK, FLAG, ENTER, ...rules])
	const zeroOn = (when: unknown) => effect('tmp:a', 'enter', 'entered', { tokenCount: { op: 'if', condition: when, then: int('0'), else: int('1') } })
	const atLeastOne = { op: 'gte', args: [{ noun: 'tokenCount' }, int('1')] }
	const invariantOf = async (...rules: readonly SemanticOperation[]) => {
		const { engine, ids } = await enter(...rules)
		return await verdict(engine, ids['tmp:inv']!)
	}
	const keeps = invariant('tmp:inv', 'enter', 'entered', atLeastOne)

	it('reports check incomplete where only the unanswered inputs could differ', async () => {
		const list = conclusions(await validate((await enter(level(), onlyVip, ...pair('enter', 'entered', rank('silver')))).engine))
		expect(list.map(item => [item.kind, item.code, item.path])).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/1']])
		expect(list[0]!.message).toContain('levelTable.vip has no single answer for some inputs (no rule answers them)')
		// 表有答案的 gold 就不同：照樣是已知矛盾。
		expect(await kinds((await enter(level(), onlyVip, ...pair('enter', 'entered', rank('gold')))).engine)).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/1']])
	})

	it('does not prove an invariant, and does not call it vacuous, while the premise can hold on unanswered inputs', async () => {
		expect(await invariantOf(level(), onlyVip, zeroOn(rank('silver')), keeps)).toMatchObject({ status: 'incomplete' })
		const onlySilver = await enter(level(), onlyVip, effect('tmp:a', 'enter', 'entered', { tokenCount: int('1') }), invariant('tmp:inv', 'enter', 'entered', rank('silver')))
		expect(await kinds(onlySilver.engine)).toEqual([['checkIncomplete', 'anchor.invariant_proof_incomplete', '/anchors/0']])
		// silver 補上答案、或宣告成不可能之後照常。
		expect(await invariantOf(level([{ key: 'silver', when: { rank: 'silver' }, then: { vip: true } }]), onlyVip, zeroOn(rank('silver')), keeps)).toMatchObject({ status: 'counterexample' })
		expect(await invariantOf(level([], { infeasible: [{ when: { rank: 'silver' }, why: [{ text: '沒有這種。' }] }] }), onlyVip, zeroOn(rank('silver')), keeps)).toEqual({ status: 'proved' })
	})

	it('ignores the unanswered inputs when the premise excludes them', async () => {
		// 更前面的 closed 擋掉 silver：選到 entered 時 vip 一定有答案。
		const notSilver = condition('notSilver', 'closed', { op: 'not', args: [rank('silver')] })
		expect(await invariantOf(level(), notSilver, onlyVip, zeroOn(rank('silver')), keeps)).toEqual({ status: 'proved' })
		expect(await kinds((await enter(level(), notSilver, onlyVip, ...pair('enter', 'entered', rank('silver')))).engine)).toEqual([])
		// closed 在 denied 前面：silver 時確定是 closed，vip 有沒有答案不影響（和例子列相同），反例是真的。
		expect(await kinds((await enter(level(), notSilver, onlyVip, ...pair('enter', 'closed', rank('silver')))).engine)).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/0']])
	})

	it('keeps an input that is certain through one Rule although another Rule reads an unanswered output', async () => {
		// denied 由兩條 Rule 給：不是 vip，或 flag 是 false。silver、flag 是 false 時確定選到 denied。
		const flagged = condition('flagged', 'denied', is({ noun: 'flag' }, true))
		expect(await kinds((await enter(level(), onlyVip, flagged, ...pair('enter', 'denied', all(rank('silver'), is({ noun: 'flag' }, false))))).engine)).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/2']])
		expect(await kinds((await enter(level(), onlyVip, flagged, ...pair('enter', 'denied', all(rank('silver'), is({ noun: 'flag' }, true))))).engine)).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/2']])
	})

	it('follows a gap through another table and through a noun defined by the output', async () => {
		expect(await invariantOf(level(), echo('passTable', VIP, 'levelTable.vip'), condition('passes', 'denied', is({ output: 'passTable.yes' }, true)), zeroOn(rank('silver')), keeps)).toMatchObject({ status: 'incomplete' })
		expect(await invariantOf(level(), IS_VIP, condition('passes', 'denied', is({ noun: 'isVip' }, true)), zeroOn(rank('silver')), keeps)).toMatchObject({ status: 'incomplete' })
	})

	it('only applies the effects on nouns the invariant reads', async () => {
		// 改 flag 的 effect 讀 vip（silver 求不出），和 tokenCount 無關：silver 時 tokenCount 確定變成 0。
		const other = effect('tmp:b', 'enter', 'entered', { flag: { op: 'if', condition: is(VIP, true), then: bool(true), else: { noun: 'flag' } } })
		expect(await invariantOf(level(), other, zeroOn(rank('silver')), keeps)).toMatchObject({ status: 'counterexample' })
		// 經過公式讀到 tokenCount 時照樣算。
		const viaFormula = invariant('tmp:inv', 'enter', 'entered', { op: 'gte', args: [{ formula: 'cnt' }, int('1')] })
		const formula: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:cnt', data: { parent: 'tmp:f', statement: '數量。', expression: { formulas: { cnt: { type: { noun: 'tokenCount' }, expression: { noun: 'tokenCount' } } } } } }
		expect(await invariantOf(level(), other, formula, zeroOn(rank('silver')), viaFormula)).toMatchObject({ status: 'counterexample' })
		// 經過 definedBy 的名詞讀到也一樣。
		const copy: SemanticOperation = { op: 'create', kind: 'noun', alias: 'tmp:copy', data: noun('countCopy', { type: 'integer', min: '0', max: '9' }, { definedBy: { formula: 'cnt' } }) }
		expect(await invariantOf(level(), other, formula, copy, zeroOn(rank('silver')), invariant('tmp:inv', 'enter', 'entered', { op: 'gte', args: [{ noun: 'countCopy' }, int('1')] }))).toMatchObject({ status: 'counterexample' })
	})

	it('does not prove an invariant where one of the effects on its noun cannot be computed', async () => {
		// 第一個 effect 永遠是 1；第二個讀 vip，silver 時求不出，兩個一不一致不知道。
		const second = effect('tmp:b', 'enter', 'entered', { tokenCount: { op: 'if', condition: is(VIP, true), then: int('1'), else: int('1') } })
		expect(await invariantOf(level(), effect('tmp:a', 'enter', 'entered', { tokenCount: int('1') }), second, keeps)).toMatchObject({ status: 'incomplete' })
		// silver 宣告成不可能：第一個 effect 只在 silver 時是 0，不會發生。
		expect(await invariantOf(level([], { infeasible: [{ when: { rank: 'silver' }, why: [{ text: '沒有這種。' }] }] }), zeroOn(rank('silver')), second, keeps)).toEqual({ status: 'proved' })
	})

	it('reports the same on the example rows and the model, and keeps the examples level (D491 (1))', async () => {
		const scenario = (value: string, count: string): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '進場', when: ['呼叫 {{ref:enter}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:inv'], examples: { inputs: ['rank', 'tokenCount'], expects: [{ outcome: true }], rows: [{ title: value, source: 'requirement', values: { rank: value, tokenCount: count }, expect: { outcome: 'entered' } }] } } })
		const levels = async (engine: Engine, rule: string) => (await computeCoverage(await indexOf(engine))).rows.find(row => row.nodeId === rule)!.evidence.filter(item => item.kind === 'invariant_anchor').map(item => item.level)
		const gold = await enter(level(), onlyVip, zeroOn(rank('silver')), keeps, scenario('gold', '1'))
		expect(await levels(gold.engine, gold.ids['tmp:inv']!)).toEqual(['examples'])
		// silver 的列求不出結果，不在範圍裡；模型層是檢查沒有完成，不是證明成立。
		const silver = await enter(level(), onlyVip, zeroOn(rank('silver')), keeps, scenario('silver', '1'))
		expect((await validate(silver.engine)).filter(item => /^(example|anchor)\./.test(item.code)).map(item => [item.kind, item.code]).sort()).toEqual([
			['checkIncomplete', 'anchor.invariant_proof_incomplete'], ['information', 'example.invariant_out_of_scope'], ['unfinished', 'example.not_evaluable'],
		])
		expect(await levels(silver.engine, silver.ids['tmp:inv']!)).toEqual([])
	})

	it('treats inputs whose rules contradict each other like unanswered ones', async () => {
		// gold 同時輸出 true 和 false（表的矛盾另外報）：vip 是哪一個不知道，不能任選一個當反例。
		const contradictory = level([{ key: 'silver', when: { rank: 'silver' }, then: { vip: true } }, { key: 'again', when: { rank: 'gold' }, then: { vip: false } }])
		const list = conclusions(await validate((await enter(contradictory, ...pair('enter', 'entered', all(rank('gold'), is(VIP, false))))).engine))
		expect(list.map(item => [item.kind, item.code])).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete']])
		expect(list[0]!.message).toContain('its rules contradict each other')
		expect(await kinds((await enter(contradictory, ...pair('enter', 'entered', all(rank('basic'), is(VIP, false))))).engine)).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/1']])
	})

	it('reports check incomplete, not proved, while a table the claim reads has no value at all', async () => {
		// 表刪掉之後 vip 沒有值；兩個 effect、invariant 在任何 vip 之下都成立，仍然求不出選不選得到 entered。
		const { engine, ids } = await enter(level([{ key: 'silver', when: { rank: 'silver' }, then: { vip: true } }]), onlyVip, ...pair('enter', 'entered', { op: 'gt', args: [{ noun: 'tokenCount' }, int('20')] }), keeps)
		expect(await verdict(engine, ids['tmp:inv']!)).toEqual({ status: 'proved' })
		const id = ids['tmp:level']!
		await write(engine, [{ op: 'delete', id }], { [id]: await revisionOf(engine, 'rule', id) })
		clearDerivedIndexCache()
		expect((await kinds(engine)).sort()).toEqual([['checkIncomplete', 'anchor.invariant_proof_incomplete', '/anchors/0'], ['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/1']])
	})

	it('reports check incomplete, not proved, for an output that has a value only in another operation or depends on itself', async () => {
		const passes = (output: string) => condition('passes', 'denied', is({ output }, true))
		const one = effect('tmp:a', 'enter', 'entered', { tokenCount: int('1') })
		const operated: readonly SemanticOperation[] = [operation('other', [outcome('done', 'success'), outcome('no', 'failure')]),
			{ op: 'create', kind: 'rule', alias: 'tmp:allow', data: { parent: 'tmp:f', statement: '允許。', anchors: [{ operationId: 'other', kind: 'condition' }], decisionTable: { key: 'allowTable', inputs: [{ operation: true }], outputs: [{ key: 'result', type: { outcome: true } }, { key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'g', when: { operation: 'other' }, then: { result: 'done', ok: true } }] } } }]
		expect(await invariantOf(...operated, passes('allowTable.ok'), one, keeps)).toMatchObject({ status: 'incomplete' })
		// 兩張表互相讀對方的輸出（循環的 error 另外報）。
		expect(await invariantOf(echo('leftTable', 'rightTable.yes', 'rightTable.yes'), echo('rightTable', 'leftTable.yes', 'leftTable.yes'), passes('leftTable.yes'), one, keeps)).toMatchObject({ status: 'incomplete' })
	})

	it('takes the output as a free value when the table is too large to list but is known to answer every input', async () => {
		const answered = level([{ key: 'silver', when: { rank: 'silver' }, then: { vip: true } }])
		const { engine, ids } = await enter(answered, onlyVip, ...pair('enter', 'entered', { op: 'gt', args: [{ noun: 'tokenCount' }, int('20')] }), keeps)
		solver.answer = { gap: false }
		// 不論 vip 是什麼都成立：證明成立。
		expect(await verdict(engine, ids['tmp:inv']!)).toEqual({ status: 'proved' })
		clearDerivedIndexCache()
		useSlicedClaims()
		for (const answer of [{ gap: true }, { gap: false, contradiction: true }]) {
			solver.answer = answer
			clearDerivedIndexCache()
			useSlicedClaims()
			expect(await verdict(engine, ids['tmp:inv']!)).toMatchObject({ status: 'incomplete' })
		}
		// 反例的 vip 可能不是真的。
		const differs = await enter(answered, onlyVip, ...pair('enter', 'entered', rank('gold')))
		solver.answer = { gap: false }
		clearDerivedIndexCache()
		useSlicedClaims()
		const list = conclusions(await validate(differs.engine))
		expect(list.map(item => item.code)).toEqual(['effect.conflict_check_incomplete'])
		expect(list[0]!.message).toContain('may not be real')
	})

	it('does not prove it for a table too large to list where a column may have no value', async () => {
		const NOTE: SemanticOperation = { op: 'create', kind: 'noun', alias: 'tmp:note', data: noun('note', { type: 'integer', min: '0', max: '9', optional: true }) }
		const noted = { op: 'gte', args: [{ noun: 'note' }, int('1')] }
		const column = (predicate: unknown): SemanticOperation => ({ op: 'create', kind: 'rule', alias: 'tmp:notedRule', data: { parent: 'tmp:f', statement: '備註。', expression: { predicates: { noted: { predicate } } } } })
		const passes = condition('passes', 'denied', is({ output: 'notedTable.yes' }, true))
		const one = effect('tmp:a', 'enter', 'entered', { tokenCount: int('1') })
		solver.answer = { gap: false }
		// 沒給備註時表沒有答案，不知道選不選得到 entered。
		expect(await invariantOf(NOTE, column(noted), echo('notedTable', 'noted', 'noted'), passes, one, keeps)).toMatchObject({ status: 'incomplete' })
		// invariant 自己讀到那個輸出也一樣。
		expect(await invariantOf(NOTE, column(noted), echo('notedTable', 'noted', 'noted'), one, invariant('tmp:inv', 'enter', 'entered', { op: 'any', args: [is({ output: 'notedTable.yes' }, true), is({ output: 'notedTable.yes' }, false)] }))).toMatchObject({ status: 'incomplete' })
		// 先問過有沒有給的每一組都有答案。
		expect(await invariantOf(NOTE, column({ op: 'all', args: [{ op: 'isPresent', args: [{ noun: 'note' }] }, noted] }), echo('notedTable', 'noted', 'noted'), passes, one, keeps)).toEqual({ status: 'proved' })
	})

	/** 給結果的表：每列是（rank、結果）。 */
	const picks = (alias: string, ...rows: readonly (readonly [string, string])[]): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${alias}`, data: { parent: 'tmp:f', statement: `${alias} 的表。`, anchors: [{ operationId: 'buy', kind: 'condition' }], decisionTable: { key: alias, inputs: ['rank'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: rows.map(([value, result], at) => ({ key: `r${'abcdef'[at]}`, when: { rank: value }, then: { result } })) } } })
	const buy = (target: string, when: unknown, ...tables: readonly SemanticOperation[]) => workspace([RANK, FLAG,
		operation('buy', [outcome('closed', 'failure'), outcome('small', 'success', { changes: ['tokenCount'] }), outcome('large', 'success', { changes: ['tokenCount'] }), outcome('denied', 'failure', { changes: ['tokenCount'] })]),
		...tables, ...pair('buy', target, when)])

	it('cannot tell the outcome where the table that gives it contradicts itself', async () => {
		// gold 同時給 small 和 denied：選到哪一個不知道；silver 確定是 small、basic 確定是 denied。
		const table = picks('pick', ['gold', 'small'], ['gold', 'denied'], ['silver', 'small'], ['basic', 'denied'])
		for (const [target, sure, path] of [['small', 'silver', '/outcomes/1'], ['denied', 'basic', '/outcomes/3']] as const) {
			expect(await kinds((await buy(target, rank('gold'), table)).engine)).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', path]])
			expect(await kinds((await buy(target, rank(sure), table)).engine)).toEqual([['knownContradiction', 'effect.conflict', path]])
		}
		// 更前面的 closed 已經擋掉 gold：表在那裡的矛盾不影響。
		const closed: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:c', data: { parent: 'tmp:f', statement: '關門。', anchors: [{ operationId: 'buy', kind: 'condition' }], decisionTable: { key: 'closing', inputs: ['rank'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'g', when: { rank: 'gold' }, then: { result: 'closed' } }, { key: 'o', when: { rank: ['silver', 'basic'] }, then: { result: 'small' } }] } } }
		expect(await kinds((await buy('denied', rank('gold'), table, closed)).engine)).toEqual([])
		// 另一條 Rule 在 gold 確定給 denied：不論表是 small 或 denied，結果都是 denied。
		const also: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:d', data: { parent: 'tmp:f', statement: 'gold 拒絕。', anchors: [{ operationId: 'buy', kind: 'condition', outcome: 'denied', predicate: 'notGold' }], expression: { predicates: { notGold: { predicate: { op: 'not', args: [rank('gold')] } } } } } }
		expect(await kinds((await buy('denied', rank('gold'), table, also)).engine)).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/3']])
	})

	it('cannot tell the outcome where two tables decide different successes', async () => {
		const tables = [picks('first', ['gold', 'small'], ['silver', 'small'], ['basic', 'large']), picks('second', ['gold', 'large'], ['silver', 'small'], ['basic', 'large'])]
		expect(await kinds((await buy('small', rank('gold'), ...tables)).engine)).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/1']])
		expect(await kinds((await buy('small', rank('silver'), ...tables)).engine)).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/1']])
		expect(await kinds((await buy('large', rank('gold'), ...tables)).engine)).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/2']])
	})
})

describe('claims that stay unproved or incomplete (PR #299 fourth review)', () => {
	const between = { op: 'all', args: [{ op: 'gte', args: [{ noun: 'tokenCount' }, int('1')] }, { op: 'lte', args: [{ noun: 'tokenCount' }, int('1')] }] }

	it('leaves an invariant incomplete when comparing the effects did not finish', async () => {
		// 一個 effect 整個設定 list、一個用 map：寫不出逐筆的比較。
		const items: SemanticOperation = { op: 'create', kind: 'noun', alias: 'tmp:items', data: noun('items', { type: 'list', maxItems: 2, fields: [{ key: 'qty', type: { type: 'integer', min: '0', max: '9' } }] }) }
		const list = await workspace([items, operation('go', [outcome('ok', 'success', { changes: ['items'] })]), effect('tmp:a', 'go', 'ok', { items: { op: 'map', set: { qty: int('1') } } }), effect('tmp:b', 'go', 'ok', { items: { noun: 'items' } }),
			invariant('tmp:inv', 'go', 'ok', { op: 'forall', list: 'items', holds: { op: 'gte', args: [{ field: 'qty' }, int('1')] } })])
		expect(await verdict(list.engine, list.ids['tmp:inv']!)).toMatchObject({ status: 'incomplete' })
		// 可達的快照列不出來：兩個 effect 在燈開著時不同，是不是真的不知道。只差求不出的部分時才能照確定的部分查 invariant。
		const lamp = await workspace([...LIFECYCLES, operation('go', [outcome('ok', 'success', { changes: ['tokenCount'] })]), ...pair('go', 'ok', state('tmp:lamp', 'on')), invariant('tmp:inv', 'go', 'ok', between)])
		setCheckLimits({ lifecycleWork: 1, proofCases: 1024 })
		clearDerivedIndexCache()
		expect(await verdict(lamp.engine, lamp.ids['tmp:inv']!)).toMatchObject({ status: 'incomplete' })
		expect((await kinds(lamp.engine)).sort()).toEqual([['checkIncomplete', 'anchor.invariant_proof_incomplete', '/anchors/0'], ['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/0']])
	})

	it('judges the events of the checked outcome itself from the initial state when it creates the Lifecycle (D493 (3))', async () => {
		const make = (event: string, ...rules: readonly SemanticOperation[]) => workspace([...LIFECYCLES, operation('make', [
			outcome('made', 'success', { changes: ['tokenCount'], creates: 'tmp:lamp', events: [{ lifecycleId: 'tmp:lamp', event, whenUnavailable: 'no' }] }), outcome('no', 'failure')]), ...rules])
		// turnOn 從初始的 off 一定可用：別盞燈開著時照樣選到 made。
		expect(await kinds((await make('turnOn', ...pair('make', 'made', state('tmp:lamp', 'on')))).engine)).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/0']])
		// turnOff 從初始的 off 一定不可用：永遠選不到 made。
		expect(await kinds((await make('turnOff', ...pair('make', 'made', tier('gold')))).engine)).toEqual([])
	})

	it('cannot tell whether the outcome is selected when the Lifecycle of its own event was deleted', async () => {
		const { engine, ids } = await workspace([...LIFECYCLES, operation('go', [outcome('ok', 'success', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'no' }] }), outcome('no', 'failure')]), ...pair('go', 'ok', tier('gold'))])
		const lamp = ids['tmp:lamp']!
		await write(engine, [{ op: 'delete', id: lamp }], { [lamp]: await revisionOf(engine, 'lifecycle', lamp) })
		clearDerivedIndexCache()
		expect(await kinds(engine)).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/0']])
	})

	it('only calls the other snapshots certain when every event is replaced for good, over the combination limit', async () => {
		// 九盞燈：2^9 種組合超過上限，只知道九盞燈都關著時確定選到 target。
		const lamps = Array.from({ length: 9 }, (_, at): SemanticOperation => ({ op: 'create', kind: 'lifecycle', alias: `tmp:lamp${at}`, data: lampModel(`lamp${at}`) }))
		const turnOn = (whenUnavailable: (at: number) => string | undefined) => lamps.map((_, at) => ({ lifecycleId: `tmp:lamp${at}`, event: 'turnOn', ...(whenUnavailable(at) === undefined ? {} : { whenUnavailable: whenUnavailable(at) }) }))
		const incomplete = [['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/0']]
		// 最後一盞沒有 whenUnavailable：它開著時求不出，不是確定換掉。
		const missing = await workspace([...lamps, operation('go', [outcome('ok', 'success', { changes: ['tokenCount'], events: turnOn(at => at === 8 ? undefined : 'fail') }), outcome('fail', 'failure')]), ...pair('go', 'ok', state('tmp:lamp8', 'on'))])
		expect(await kinds(missing.engine)).toEqual(incomplete)
		// 換成的 back 又換回來：循環，求不出。
		const loop = await workspace([...lamps, operation('go', [outcome('down', 'failure', { changes: ['tokenCount'], source: 'environment', events: turnOn(() => 'back') }), outcome('ok', 'success'), outcome('back', 'failure', { events: [{ lifecycleId: 'tmp:lamp0', event: 'turnOn', whenUnavailable: 'down' }] })]), ...pair('go', 'down', state('tmp:lamp0', 'on'))])
		expect(await kinds(loop.engine)).toEqual(incomplete)
		// 有一盞燈的 Lifecycle 刪掉了：它的事件可不可用不知道。
		const deleted = await workspace([...lamps, ...LIFECYCLES, operation('go', [outcome('ok', 'success', { changes: ['tokenCount'], events: [...turnOn(() => 'fail'), { lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'fail' }] }), outcome('fail', 'failure')]), ...pair('go', 'ok', tier('gold'))])
		const gate = deleted.ids['tmp:gate']!
		await write(deleted.engine, [{ op: 'delete', id: gate }], { [gate]: await revisionOf(deleted.engine, 'lifecycle', gate) })
		clearDerivedIndexCache()
		expect(await kinds(deleted.engine)).toEqual(incomplete)
	})

	it('does not prove an invariant reading a noun whose definition does not resolve, directly or through a table', async () => {
		// levelTable.vip 改成整數之後，isVip 的型別和輸出不同（error 另外報）：操作後的值算不出來。
		const retype = async (engine: Engine, id: string) => {
			const data = JSON.parse(JSON.stringify(await stored(engine, 'rule', id)))
			data.decisionTable.outputs[0].type = { type: 'integer', min: '0', max: '1' }
			for (const [at, row] of data.decisionTable.rules.entries()) row.then = { [data.decisionTable.outputs[0].id]: at === 0 ? '1' : '0' }
			await write(engine, [{ op: 'update', id, data }], { [id]: await revisionOf(engine, 'rule', id) })
			clearDerivedIndexCache()
		}
		const touch = [operation('touch', [outcome('done', 'success', { changes: ['tokenCount'] })]), effect('tmp:a', 'touch', 'done', { tokenCount: int('1') })]
		for (const [reads, extra] of [[{ noun: 'isVip' }, []], [{ output: 'vipTable.yes' }, [echo('vipTable', 'isVip', 'isVip')]]] as const) {
			const { engine, ids } = await workspace([LEVEL, IS_VIP, ...extra, ...touch, invariant('tmp:inv', 'touch', 'done', is(reads, true))])
			expect(await verdict(engine, ids['tmp:inv']!)).toEqual({ status: 'proved' })
			await retype(engine, ids['tmp:level']!)
			const skipped = await verdict(engine, ids['tmp:inv']!)
			expect(skipped).toMatchObject({ status: 'skipped', reason: 'unverifiable' })
			expect(skipped.status === 'skipped' && skipped.detail).toContain('the definition of the noun isVip does not resolve')
		}
	})

	it('writes the snapshots of a Lifecycle with many members by the members that matter', async () => {
		// 五個 member 各四個狀態，1024 個快照；goA 只看 a，全部列出來會超過定義的大小上限。
		const names = ['a', 'b', 'c', 'd', 'e']
		const step = { kind: 'fsm', id: 'step', initial: 's0', states: { s0: { on: { go: 's1' } }, s1: { on: { go: 's2' } }, s2: { on: { go: 's3' } }, s3: { on: { back: 's0' } } } }
		const steps = keyViewOf({ subject: { title: '五個步驟', summary: '各走各的' }, model: { kind: 'composition', id: 'steps', defs: { step }, members: Object.fromEntries(names.map(name => [name, 'step'])), events: Object.fromEntries(names.flatMap(name => [[`go${name.toUpperCase()}`, [{ member: name, event: 'go' }]], [`back${name.toUpperCase()}`, [{ member: name, event: 'back' }]]])) } } as never)
		const at = (member: string, value: string) => ({ state: { lifecycleId: 'tmp:steps', member: [member] }, in: [value] })
		const go = async (target: string, when: unknown) => await kinds((await workspace([{ op: 'create', kind: 'lifecycle', alias: 'tmp:steps', data: steps }, operation('go', [
			outcome('ok', 'success', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:steps', event: 'goA', whenUnavailable: 'no' }] }), outcome('no', 'failure', { changes: ['tokenCount'] })]), ...pair('go', target, when)])).engine)
		expect(await go('ok', at('a', 's3'))).toEqual([])
		expect(await go('ok', at('b', 's3'))).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/0']])
		expect(await go('no', at('a', 's0'))).toEqual([])
		expect(await go('no', at('a', 's3'))).toEqual([['knownContradiction', 'effect.conflict', '/outcomes/1']])
	})
})

describe('inputs a table that gives the outcome leaves unanswered (D463 (3), D495 (1), D388)', () => {
	const RANKS = ['gold', 'silver', 'basic'] as const
	const RANK: SemanticOperation = { op: 'create', kind: 'noun', alias: 'tmp:rank', data: noun('rank', { type: 'enum', values: [...RANKS] }) }
	const FLAG: SemanticOperation = { op: 'create', kind: 'noun', alias: 'tmp:flag', data: noun('flag', { type: 'boolean' }) }
	const rank = (value: string) => ({ op: 'eq', args: [{ noun: 'rank' }, { literal: { type: 'enum', value } }] })
	const ACT = operation('act', [outcome('closed', 'failure', { changes: ['tokenCount'] }), outcome('entered', 'success', { changes: ['tokenCount'] }), outcome('denied', 'failure', { changes: ['tokenCount'] }), outcome('late', 'failure', { changes: ['tokenCount'] })])
	/** 給結果的表：每列是（rank、結果）。 */
	const table = (alias: string, rows: readonly (readonly [string, string])[], extra: Readonly<Record<string, unknown>> = {}): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${alias}`, data: { parent: 'tmp:f', statement: `${alias} 的表。`, anchors: [{ operationId: 'act', kind: 'condition' }], decisionTable: { key: alias, inputs: ['rank'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: rows.map(([value, result], at) => ({ key: `r${'abcdef'[at]}`, when: { rank: value }, then: { result } })), ...extra } } })
	/** gold 進得去、basic 拒絕；silver 沒有寫。 */
	const ENTRY = table('entry', [['gold', 'entered'], ['basic', 'denied']])
	const condition = (alias: string, target: string, predicate: unknown): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${alias}`, data: { parent: 'tmp:f', statement: `${alias} 的條件。`, anchors: [{ operationId: 'act', kind: 'condition', outcome: target, predicate: alias }], expression: { predicates: { [alias]: { predicate } } } } })
	const flagOn = (target: string) => condition('flagOn', target, is({ noun: 'flag' }, true))
	const act = (...rules: readonly SemanticOperation[]) => workspace([RANK, FLAG, ACT, ...rules])
	const incomplete = (at: number) => [['checkIncomplete', 'effect.conflict_check_incomplete', `/outcomes/${at}`]]
	const conflict = (at: number) => [['knownContradiction', 'effect.conflict', `/outcomes/${at}`]]
	const atLeastOne = { op: 'gte', args: [{ noun: 'tokenCount' }, int('1')] }
	const keeps = invariant('tmp:inv', 'act', 'entered', atLeastOne)
	const zeroOn = (when: unknown) => effect('tmp:zero', 'act', 'entered', { tokenCount: { op: 'if', condition: when, then: int('0'), else: int('1') } })

	it('reports check incomplete where the effects differ only on inputs no row answers, and a conflict where a row answers', async () => {
		const list = conclusions(await validate((await act(ENTRY, ...pair('act', 'entered', rank('silver')))).engine))
		expect(list.map(item => [item.kind, item.code, item.path])).toEqual(incomplete(1))
		expect(list[0]!.message).toContain('the decision table entry has no single answer for some inputs (no rule answers them)')
		expect(await kinds((await act(ENTRY, ...pair('act', 'entered', rank('gold')))).engine)).toEqual(conflict(1))
		expect(await kinds((await act(ENTRY, ...pair('act', 'denied', rank('silver')))).engine)).toEqual(incomplete(2))
		expect(await kinds((await act(ENTRY, ...pair('act', 'denied', rank('basic')))).engine)).toEqual(conflict(2))
	})

	it('neither proves nor refutes an invariant broken only on inputs no row answers, until they are declared infeasible', async () => {
		const open = await act(ENTRY, zeroOn(rank('silver')), keeps)
		expect(await verdict(open.engine, open.ids['tmp:inv']!)).toMatchObject({ status: 'incomplete' })
		const closed = await act(table('entry', [['gold', 'entered'], ['basic', 'denied']], { infeasible: [{ when: { rank: 'silver' }, why: [{ text: '沒有這種。' }] }] }), zeroOn(rank('silver')), keeps)
		expect(await verdict(closed.engine, closed.ids['tmp:inv']!)).toEqual({ status: 'proved' })
		// 補上答案之後才知道是真的矛盾。
		const answered = await act(table('entry', [['gold', 'entered'], ['silver', 'entered'], ['basic', 'denied']]), zeroOn(rank('silver')), keeps)
		expect(await verdict(answered.engine, answered.ids['tmp:inv']!)).toMatchObject({ status: 'counterexample' })
	})

	it('counts an input an earlier failure, or the same failure of another Rule, already decides', async () => {
		// flag 是 false 時給 closed，比 entry 可能給的 denied 前面：silver 也確定是 closed。
		const silverOff = all(rank('silver'), is({ noun: 'flag' }, false))
		expect(await kinds((await act(ENTRY, flagOn('closed'), ...pair('act', 'closed', silverOff))).engine)).toEqual(conflict(0))
		// 另一條 Rule 也給 denied：不論 entry 補成什麼都是 denied。
		expect(await kinds((await act(ENTRY, flagOn('denied'), ...pair('act', 'denied', silverOff))).engine)).toEqual(conflict(2))
		// late 在 denied 後面：entry 補成 denied 時就不是 late，求不出。
		expect(await kinds((await act(ENTRY, flagOn('late'), ...pair('act', 'late', silverOff))).engine)).toEqual(incomplete(3))
		// 更前面的 closed 擋掉整個 silver：缺口碰不到。
		const noSilver = condition('noSilver', 'closed', { op: 'not', args: [rank('silver')] })
		const proved = await act(ENTRY, noSilver, zeroOn(rank('silver')), keeps)
		expect(await verdict(proved.engine, proved.ids['tmp:inv']!)).toEqual({ status: 'proved' })
	})

	it('leaves the outcomes a possible outcome is replaced by open too, and outcomes an outside system decides alone', async () => {
		const go = (target: string, when: unknown) => workspace([...LIFECYCLES, RANK, FLAG, operation('act', [
			outcome('entered', 'success', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'lit' }] }), outcome('denied', 'failure'),
			outcome('lit', 'failure', { changes: ['tokenCount'] }), outcome('down', 'failure', { source: 'environment', changes: ['tokenCount'] })]), ENTRY, ...pair('act', target, when)])
		// 燈開著時 entered 換成 lit：gold 確定，silver 求不出。
		expect(await kinds((await go('lit', all(rank('gold'), state('tmp:lamp', 'on')))).engine)).toEqual(conflict(2))
		expect(await kinds((await go('lit', rank('silver'))).engine)).toEqual(incomplete(2))
		expect(await kinds((await go('down', rank('silver'))).engine)).toEqual(conflict(3))
	})

	it('only looks at the rows and the inputs of this operation in a table with an operation column', async () => {
		/** act 和 other 共用一張表；`missing` 的那個操作沒有寫 silver。 */
		const shared = (missing: 'act' | 'other'): readonly SemanticOperation[] => [operation('other', [outcome('fine', 'success'), outcome('refused', 'failure')]),
			{ op: 'create', kind: 'rule', alias: 'tmp:shared', data: { parent: 'tmp:f', statement: '共用。', anchors: [{ operationId: 'act', kind: 'condition' }, { operationId: 'other', kind: 'condition' }], decisionTable: { key: 'shared', inputs: [{ operation: true }, 'rank'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
				{ key: 'ag', when: { operation: 'act', rank: missing === 'act' ? 'gold' : ['gold', 'silver'] }, then: { result: 'entered' } }, { key: 'ab', when: { operation: 'act', rank: 'basic' }, then: { result: 'denied' } },
				{ key: 'og', when: { operation: 'other', rank: missing === 'other' ? 'gold' : ['gold', 'silver'] }, then: { result: 'fine' } }, { key: 'ob', when: { operation: 'other', rank: 'basic' }, then: { result: 'refused' } },
			] } } }]
		expect(await kinds((await act(...shared('act'), ...pair('act', 'entered', rank('silver')))).engine)).toEqual(incomplete(1))
		expect(await kinds((await act(...shared('other'), ...pair('act', 'entered', rank('silver')))).engine)).toEqual(conflict(1))
		const proved = await act(...shared('other'), zeroOn(rank('basic')), keeps)
		expect(await verdict(proved.engine, proved.ids['tmp:inv']!)).toEqual({ status: 'proved' })
	})

	it('only counts unanswered combinations of Lifecycle states that some snapshot has', async () => {
		// pair 的左右一起走：「左 l1、右 r0」走不到，表沒有寫它不算缺口。
		const both = keyViewOf({ subject: { title: '一對', summary: '一起動' }, model: { kind: 'composition', id: 'both', defs: {
			left: { kind: 'fsm', id: 'left', initial: 'l0', states: { l0: { on: { go: 'l1' } }, l1: { type: 'final' } } }, right: { kind: 'fsm', id: 'right', initial: 'r0', states: { r0: { on: { go: 'r1' } }, r1: { type: 'final' } } },
		}, members: { left: 'left', right: 'right' }, events: { go: [{ member: 'left', event: 'go' }, { member: 'right', event: 'go' }] }, finalMembers: ['left', 'right'] } } as never)
		const byState = (rows: readonly (readonly [string, string, string])[]): readonly SemanticOperation[] => [{ op: 'create', kind: 'lifecycle', alias: 'tmp:both', data: both },
			{ op: 'create', kind: 'rule', alias: 'tmp:entry', data: { parent: 'tmp:f', statement: '看狀態。', anchors: [{ operationId: 'act', kind: 'condition' }], decisionTable: { key: 'entry', inputs: [{ lifecycleId: 'tmp:both', member: ['left'] }, { lifecycleId: 'tmp:both', member: ['right'] }], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: rows.map(([left, right, result], at) => ({ key: `r${'abc'[at]}`, when: { left, right }, then: { result } })) } } }]
		const full = await act(...byState([['l0', 'r0', 'entered'], ['l1', 'r1', 'denied']]), zeroOn(rank('silver')), effect('tmp:other', 'act', 'denied', { tokenCount: int('1') }), invariant('tmp:inv', 'act', 'denied', atLeastOne))
		expect(await verdict(full.engine, full.ids['tmp:inv']!)).toEqual({ status: 'proved' })
		const half = await act(...byState([['l0', 'r0', 'entered']]), effect('tmp:other', 'act', 'entered', { tokenCount: int('1') }), keeps)
		// 少了走得到的「左 l1、右 r1」；表只可能給 entered（通過），和例子列一樣當成通過。
		expect(await verdict(half.engine, half.ids['tmp:inv']!)).toEqual({ status: 'proved' })
		const missing = await act(...byState([['l0', 'r0', 'denied']]), effect('tmp:other', 'act', 'entered', { tokenCount: int('1') }), keeps)
		expect(await verdict(missing.engine, missing.ids['tmp:inv']!)).toMatchObject({ status: 'incomplete' })
	})

	it('leaves the success open where a table reads an unanswered output, even when it refuses for every value', async () => {
		// silver 時 vip 沒有值，entry 沒有答案（和例子列相同）：不知道會不會通過。
		const levels: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:level', data: { parent: 'tmp:f', statement: '等級。', decisionTable: { key: 'levelTable', inputs: ['rank'], outputs: [{ key: 'vip', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'g', when: { rank: 'gold' }, then: { vip: true } }, { key: 'b', when: { rank: 'basic' }, then: { vip: false } }] } } }
		const refuse: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:entry', data: { parent: 'tmp:f', statement: '都拒絕。', anchors: [{ operationId: 'act', kind: 'condition' }], decisionTable: { key: 'entry', inputs: ['levelTable.vip'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'y', when: { 'levelTable.vip': true }, then: { result: 'denied' } }, { key: 'n', when: { 'levelTable.vip': false }, then: { result: 'denied' } }] } } }
		expect(await kinds((await act(levels, refuse, ...pair('act', 'entered', rank('silver')))).engine)).toEqual(incomplete(1))
	})

	it('cannot tell the success where one of the tables that decide it has no answer', async () => {
		// gold：first 給 small，second 沒有寫。second 可能給 large，所以不確定是 small（和例子列相同）。
		const tables = (...rows: readonly (readonly [string, string])[]) => workspace([RANK, FLAG, operation('act', [outcome('small', 'success', { changes: ['tokenCount'] }), outcome('large', 'success')]),
			table('first', [['gold', 'small'], ['silver', 'small'], ['basic', 'large']]), table('second', [...rows, ['silver', 'small'], ['basic', 'large']]), ...pair('act', 'small', rank('gold'))])
		expect(await kinds((await tables()).engine)).toEqual(incomplete(0))
		expect(await kinds((await tables(['gold', 'small'])).engine)).toEqual(conflict(0))
		// second 只可能給 small 也一樣：它在 gold 沒有答案，不知道決定的是哪個 `success`（例子列同樣求不出）。
		const same = await workspace([RANK, FLAG, operation('act', [outcome('small', 'success', { changes: ['tokenCount'] }), outcome('large', 'success'), outcome('denied', 'failure')]),
			table('first', [['gold', 'small'], ['silver', 'small'], ['basic', 'large']]), table('second', [['silver', 'small'], ['basic', 'small']]), ...pair('act', 'small', rank('gold'))])
		expect(await kinds(same.engine)).toEqual(incomplete(0))
	})

	it('leaves a third success open where two tables decide two others', async () => {
		// gold：first 給 mid、second 給 large，決定不同的 `success`，哪一個都可能（和例子列相同）；silver 確定是 small。
		const three = async (when: unknown) => await kinds((await workspace([RANK, FLAG, operation('act', [outcome('small', 'success', { changes: ['tokenCount'] }), outcome('mid', 'success'), outcome('large', 'success')]),
			table('first', [['gold', 'mid'], ['silver', 'small'], ['basic', 'mid']]), table('second', [['gold', 'large'], ['silver', 'small'], ['basic', 'mid']]), ...pair('act', 'small', when)])).engine)
		expect(await three(rank('gold'))).toEqual(incomplete(0))
		expect(await three(rank('silver'))).toEqual(conflict(0))
	})

	it('does not leave a check open for inputs that select the outcome for certain in another way, or that the invariant excludes', async () => {
		// 燈關著時：entered 換成 down（silver 求不出 entered），但 down 本來就由外部決定，一定選到；兩個 effect 只在燈開著、選不到 down 時不同。
		const other = await workspace([...LIFECYCLES, RANK, FLAG, operation('act', [
			outcome('entered', 'success', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOff', whenUnavailable: 'down' }] }), outcome('denied', 'failure'),
			outcome('down', 'failure', { source: 'environment', changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'denied' }] })]), ENTRY, ...pair('act', 'down', state('tmp:lamp', 'on'))])
		expect(await kinds(other.engine)).toEqual([])
		// a、b 在燈開著、閘上膛時循環；a 的 invariant 只看燈關著的時候，那裡沒有求不出的快照。
		const loop = await workspace([...LIFECYCLES, operation('go', [outcome('ok', 'success'),
			outcome('a', 'failure', { source: 'environment', changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:gate', event: 'arm', whenUnavailable: 'b' }] }),
			outcome('b', 'failure', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'a' }] })]), effect('tmp:a', 'go', 'a', { tokenCount: int('1') }), invariant('tmp:inv', 'go', 'a', state('tmp:lamp', 'off'))])
		expect(await verdict(loop.engine, loop.ids['tmp:inv']!)).toEqual({ status: 'proved' })
	})

	it('counts a failure only a text-only anchor gives as selected for any input (D489 (1))', async () => {
		const text: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:text', data: { parent: 'tmp:f', statement: '看情況拒絕。', anchors: [{ operationId: 'act', kind: 'condition', outcome: 'denied' }] } }
		const given = await act(text, ...pair('act', 'denied', rank('gold')), invariant('tmp:inv', 'act', 'late', rank('gold')))
		expect((await kinds(given.engine)).sort()).toEqual([...conflict(2), ['unfinished', 'anchor.invariant_vacuous', '/anchors/0']])
		// 給不給都可能，所以也可能通過。
		expect(await kinds((await act(text, ...pair('act', 'entered', rank('gold')))).engine)).toEqual(conflict(1))
	})

	it('checks every table that leaves inputs unanswered, not only the first', async () => {
		// first 的缺口（basic、flag 是 false）碰不到：second 在 basic 給更前面的 closed。silver 是 second 的缺口。
		const first: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:first', data: { parent: 'tmp:f', statement: '第一張。', anchors: [{ operationId: 'act', kind: 'condition' }], decisionTable: { key: 'first', inputs: ['rank', 'flag'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
			{ key: 'a', when: { rank: ['gold', 'silver'] }, then: { result: 'entered' } }, { key: 'b', when: { rank: 'basic', flag: true }, then: { result: 'denied' } }] } } }
		expect(await kinds((await act(first, table('second', [['gold', 'entered'], ['basic', 'closed']]), ...pair('act', 'entered', rank('silver')))).engine)).toEqual(incomplete(1))
	})

	it('reads both the gap of the table itself and the gap of an output it reads', async () => {
		const levels: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:level', data: { parent: 'tmp:f', statement: '等級。', decisionTable: { key: 'levelTable', inputs: ['rank'], outputs: [{ key: 'vip', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'g', when: { rank: 'gold' }, then: { vip: true } }, { key: 'b', when: { rank: 'basic' }, then: { vip: false } }] } } }
		const entry: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:entry', data: { parent: 'tmp:f', statement: '看等級。', anchors: [{ operationId: 'act', kind: 'condition' }], decisionTable: { key: 'entry', inputs: ['levelTable.vip', 'flag'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
			{ key: 'y', when: { 'levelTable.vip': true, flag: true }, then: { result: 'entered' } }, { key: 'n', when: { 'levelTable.vip': false, flag: true }, then: { result: 'denied' } }] } } }
		const list = conclusions(await validate((await act(levels, entry, ...pair('act', 'entered', all(rank('silver'), is({ noun: 'flag' }, true))))).engine))
		expect(list.map(item => [item.kind, item.code, item.path])).toEqual(incomplete(1))
		// flag 一定是 true 時，只剩讀到的輸出有缺口。
		const { engine, ids } = await act(levels, entry, zeroOn(rank('silver')), invariant('tmp:inv', 'act', 'entered', all(atLeastOne, is({ noun: 'flag' }, true))))
		expect(await verdict(engine, ids['tmp:inv']!)).toMatchObject({ status: 'incomplete' })
	})

	it('has nothing left open when a complete table decides between several successes', async () => {
		const { engine, ids } = await workspace([RANK, FLAG, operation('act', [outcome('small', 'success', { changes: ['tokenCount'] }), outcome('large', 'success')]),
			table('size', [['gold', 'small'], ['silver', 'small'], ['basic', 'large']]), effect('tmp:a', 'act', 'small', { tokenCount: int('1') }), effect('tmp:b', 'act', 'small', { tokenCount: differ(rank('basic')) }), invariant('tmp:inv', 'act', 'small', atLeastOne)])
		expect(await verdict(engine, ids['tmp:inv']!)).toEqual({ status: 'proved' })
		expect(await kinds(engine)).toEqual([])
	})

	it('has no answer where the rules contradict each other about another output of the table', async () => {
		// silver 的兩條規則都給 entered，但 note 不同：整張表在那裡沒有答案（和例子列相同）。
		const noted: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:entry', data: { parent: 'tmp:f', statement: '有備註。', anchors: [{ operationId: 'act', kind: 'condition' }], decisionTable: { key: 'entry', inputs: ['rank'], outputs: [{ key: 'result', type: { outcome: true } }, { key: 'note', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [
			{ key: 'g', when: { rank: 'gold' }, then: { result: 'entered', note: true } }, { key: 's', when: { rank: 'silver' }, then: { result: 'entered', note: true } }, { key: 't', when: { rank: 'silver' }, then: { result: 'entered', note: false } }, { key: 'b', when: { rank: 'basic' }, then: { result: 'denied', note: false } }] } } }
		expect(await kinds((await act(noted, ...pair('act', 'entered', rank('silver')))).engine)).toEqual(incomplete(1))
		expect(await kinds((await act(noted, ...pair('act', 'entered', rank('gold')))).engine)).toEqual(conflict(1))
	})

	it('ignores unanswered inputs another table of the operation declares infeasible', async () => {
		const other = table('other', [['gold', 'entered'], ['basic', 'entered']], { infeasible: [{ when: { rank: 'silver' }, why: [{ text: '沒有這種。' }] }] })
		const { engine, ids } = await act(ENTRY, other, zeroOn(rank('silver')), keeps)
		expect(await verdict(engine, ids['tmp:inv']!)).toEqual({ status: 'proved' })
	})

	it('only takes the outcomes the rows of this operation give as possible', async () => {
		// act 的列只給 entered，silver 沒有寫：和例子列一樣是通過。other 的列給什麼不影響。
		const shared: readonly SemanticOperation[] = [operation('other', [outcome('fine', 'success'), outcome('refused', 'failure')]),
			{ op: 'create', kind: 'rule', alias: 'tmp:shared', data: { parent: 'tmp:f', statement: '共用。', anchors: [{ operationId: 'act', kind: 'condition' }, { operationId: 'other', kind: 'condition' }], decisionTable: { key: 'shared', inputs: [{ operation: true }, 'rank'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
				{ key: 'a', when: { operation: 'act', rank: ['gold', 'basic'] }, then: { result: 'entered' } }, { key: 'o', when: { operation: 'other' }, then: { result: 'refused' } }] } } }]
		expect(await kinds((await act(...shared, ...pair('act', 'entered', rank('silver')))).engine)).toEqual(conflict(1))
	})

	it('charges the proof that no unanswered input is left to the sampling budget (D483 (3))', async () => {
		const costOf = async (...rules: readonly SemanticOperation[]) => {
			const { engine, ids } = await act(...rules, effect('tmp:a', 'act', 'entered', { tokenCount: int('1') }), keeps)
			const index = await indexOf(engine)
			const world = indexWorld(index)
			const checked = await checkOperationInvariant(world, invariantSubject(world, ids['tmp:inv']!, 0)!, indexLifecycleResolver(index))
			expect(checked.verdict).toEqual({ status: 'proved' })
			return checked.cost
		}
		// 兩個模型都證得成立；第一個另外證明 silver 的缺口碰不到。
		const noSilver = condition('noSilver', 'closed', { op: 'not', args: [rank('silver')] })
		expect(await costOf(ENTRY, noSilver)).toBeGreaterThan(await costOf(table('entry', [['gold', 'entered'], ['silver', 'entered'], ['basic', 'denied']]), noSilver))
	})

	// 決定結果的表有好幾列時照樣證得出來：前提寫成「落在給這個結果的列裡」，不必否定每一條拒絕的列。
	it('proves and refutes claims under a table with many rows', async () => {
		const LEVELS = ['la', 'lb', 'lc', 'ld']
		const nouns: readonly SemanticOperation[] = [
			{ op: 'create', kind: 'noun', alias: 'tmp:amount', data: noun('amount', { type: 'integer', min: '0', max: '1000' }) }, { op: 'create', kind: 'noun', alias: 'tmp:balance', data: noun('balance', { type: 'integer', min: '0', max: '1000' }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:tierOf', data: noun('levelOf', { type: 'enum', values: LEVELS }) }, { op: 'create', kind: 'noun', alias: 'tmp:open', data: noun('open', { type: 'boolean' }) },
			operation('pay', [outcome('paid', 'success', { changes: ['balance'] }), outcome('no', 'failure'), outcome('bad', 'failure')])]
		const tableOf = (hitPolicy: string, rows: readonly (readonly [Readonly<Record<string, unknown>>, string])[]): SemanticOperation => ({ op: 'create', kind: 'rule', alias: 'tmp:gate', data: { parent: 'tmp:f', statement: '付款。', anchors: [{ operationId: 'pay', kind: 'condition' }], decisionTable: { key: 'gate', inputs: ['levelOf', 'open', 'amount'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy, rules: rows.map(([when, result], at) => ({ key: `r${'abcdefghijklmnopqrstuvwxyz'[at]}`, when, then: { result } })) } } })
		const refuse = tableOf('first', [...Array.from({ length: 8 }, (_, at) => [{ levelOf: LEVELS[at % 4], open: at % 3 === 0, amount: { gte: String(100 + at * 37), lte: String(130 + at * 37) } }, at % 2 ? 'no' : 'bad'] as const), [{}, 'paid']])
		const whole = tableOf('unique', LEVELS.flatMap((level, at) => [true, false].flatMap((open, side) => [0, 1].map(band => [{ levelOf: level, open, amount: band === 0 ? { lte: '499' } : { gte: '500' } }, ['paid', 'no', 'bad'][(at * 4 + side * 2 + band) % 3]!] as const))))
		const left = { op: 'max', args: [int('0'), { op: 'sub', args: [{ noun: 'balance' }, { noun: 'amount' }] }] }
		const only = (amount: string) => all({ op: 'eq', args: [{ noun: 'levelOf' }, { literal: { type: 'enum', value: 'la' } }] }, is({ noun: 'open' }, true), { op: 'eq', args: [{ noun: 'amount' }, int(amount)] }, { op: 'gt', args: [{ noun: 'balance' }, int('900')] })
		const effects = (when?: unknown) => [effect('tmp:a', 'pay', 'paid', { balance: left }), effect('tmp:b', 'pay', 'paid', { balance: when === undefined ? { op: 'sub', args: [{ noun: 'balance' }, { op: 'min', args: [{ noun: 'balance' }, { noun: 'amount' }] }] } : { op: 'if', condition: when, then: int('5'), else: left } })]
		for (const [gate, amount] of [[refuse, '777'], [whole, '7']] as const) {
			const list = conclusions(await validate((await workspace([...nouns, gate, ...effects(only(amount))])).engine))
			expect(list.map(item => [item.kind, item.code, item.sampling?.found])).toEqual([['knownContradiction', 'effect.conflict', 'proof']])
			const equal = await workspace([...nouns, gate, ...effects(), invariant('tmp:inv', 'pay', 'paid', { op: 'gte', args: [{ noun: 'balance' }, int('0')] })])
			expect(await verdict(equal.engine, equal.ids['tmp:inv']!)).toEqual({ status: 'proved' })
		}
		const drains = await workspace([...nouns, refuse, effect('tmp:b', 'pay', 'paid', { balance: { op: 'if', condition: only('777'), then: int('0'), else: { noun: 'balance' } } }), invariant('tmp:inv', 'pay', 'paid', { op: 'gte', args: [{ noun: 'balance' }, int('1')] })])
		expect(await verdict(drains.engine, drains.ids['tmp:inv']!)).toMatchObject({ status: 'counterexample', found: 'proof' })
	})

	it('does not take an anchor that gives an outcome of another operation as passing', async () => {
		type Data = { anchors: { outcome: string }[]; decisionTable: { rules: { then: Record<string, string> }[] }; expression?: { predicates: Record<string, { key: string; predicate: unknown }> } }
		/** 把一條 Rule 給的結果換成這個操作沒有的結果（error 另外報），改之前先確認其他部分算得出來。 */
		const dangling = async (alias: string, change: (data: Data, missing: string) => void, ...rules: readonly SemanticOperation[]) => {
			const made = await act(...rules)
			const before = await kinds(made.engine)
			const id = made.ids[alias]!
			const { expression, ...data } = JSON.parse(JSON.stringify(await stored(made.engine, 'rule', id))) as Data
			change(data, made.ids['tmp:act']!.replace(/.$/, last => last === '0' ? '1' : '0'))
			// 寫入時 Predicate 用 key 當 key，ID 放在裡面；不帶 ID 會變成新的 Predicate，錨點就指不到。
			const predicates = Object.fromEntries(Object.entries(expression?.predicates ?? {}).map(([predicate, { key, ...rest }]) => [key, { id: predicate, ...rest }]))
			await write(made.engine, [{ op: 'update', id, data: { ...data, ...(expression ? { expression: { predicates } } : {}) } }], { [id]: await revisionOf(made.engine, 'rule', id) })
			clearDerivedIndexCache()
			const list = conclusions(await validate(made.engine))
			return [before, list.map(item => [item.kind, item.code, item.path]), list.every(item => item.message.includes('does not have') || item.message.includes('is not valid'))]
		}
		const toMissing = (data: Data, missing: string) => {
			data.anchors[0]!.outcome = missing
		}
		// Predicate 不成立時給什麼不知道；成立時（flag 是 true）照樣是通過。
		expect(await dangling('tmp:flagOn', toMissing, flagOn('closed'), ...pair('act', 'entered', is({ noun: 'flag' }, false)))).toEqual([[], incomplete(1), true])
		expect((await dangling('tmp:flagOn', toMissing, flagOn('closed'), ...pair('act', 'entered', is({ noun: 'flag' }, true))))[1]).toEqual(conflict(1))
		// 只有文字的錨點：通不通過都不知道。
		const text: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:text', data: { parent: 'tmp:f', statement: '看情況拒絕。', anchors: [{ operationId: 'act', kind: 'condition', outcome: 'closed' }] } }
		expect(await dangling('tmp:text', toMissing, text, ...pair('act', 'entered', rank('gold')))).toEqual([conflict(1), incomplete(1), true])
		// 表的一列給了不存在的結果：整張表不合法。
		expect(await dangling('tmp:entry', (data, missing) => {
			const then = data.decisionTable.rules[1]!.then
			then[Object.keys(then)[0]!] = missing
		}, table('entry', [['gold', 'entered'], ['silver', 'entered'], ['basic', 'entered']]), ...pair('act', 'entered', rank('gold')))).toEqual([conflict(1), incomplete(1), true])
		// Predicate 讀的 vip 在 silver 沒有答案：那裡成不成立也不知道。
		const levels: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:level', data: { parent: 'tmp:f', statement: '等級。', decisionTable: { key: 'levelTable', inputs: ['rank'], outputs: [{ key: 'vip', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'g', when: { rank: ['gold', 'basic'] }, then: { vip: true } }] } } }
		const passes = condition('passes', 'closed', { op: 'any', args: [is(VIP, true), is(VIP, false)] })
		expect(await dangling('tmp:passes', toMissing, levels, passes, ...pair('act', 'entered', rank('silver')))).toEqual([incomplete(1), incomplete(1), true])
	})

	// 例子列（#296）和模型層用同一套合成規則：每一組輸入，例子列算出結果 X 的，模型上 X 在那裡的反例是真的；例子列求不出的，模型上是檢查沒有完成。
	it.each<[string, readonly SemanticOperation[]]>([
		['an unanswered input and an earlier failure', [ENTRY, flagOn('closed')]],
		['an unanswered input and the same failure of another Rule', [ENTRY, flagOn('denied')]],
		['an unanswered input and a later failure', [ENTRY, flagOn('late')]],
		['a table that only passes', [table('pass', [['gold', 'entered'], ['basic', 'entered']]), flagOn('denied')]],
		['rules that contradict each other', [table('entry', [['gold', 'entered'], ['silver', 'denied'], ['silver', 'late'], ['basic', 'late']]), flagOn('closed')]],
		['a table that reads an unanswered output', [
			{ op: 'create', kind: 'rule', alias: 'tmp:level', data: { parent: 'tmp:f', statement: '等級。', decisionTable: { key: 'levelTable', inputs: ['rank'], outputs: [{ key: 'vip', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'g', when: { rank: 'gold' }, then: { vip: true } }, { key: 'b', when: { rank: 'basic' }, then: { vip: false } }] } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:entry', data: { parent: 'tmp:f', statement: '都拒絕。', anchors: [{ operationId: 'act', kind: 'condition' }], decisionTable: { key: 'entry', inputs: ['levelTable.vip'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'y', when: { 'levelTable.vip': true }, then: { result: 'denied' } }, { key: 'n', when: { 'levelTable.vip': false }, then: { result: 'denied' } }] } } },
			flagOn('closed')]],
	])('agrees with the example rows on every input: %s', async (_, rules) => {
		const cells = RANKS.flatMap(value => [true, false].map(flag => ({ value, flag, noun: `${value}${flag ? 'On' : 'Off'}` })))
		const outcomes = [['closed', 'failure'], ['entered', 'success'], ['denied', 'failure'], ['late', 'failure']] as const
		const changes = cells.map(cell => cell.noun)
		const { engine, ids } = await workspace([RANK, FLAG, ...cells.map((cell): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${cell.noun}`, data: noun(cell.noun, { type: 'integer', min: '0', max: '9' }) })),
			operation('act', outcomes.map(([key, kind]) => outcome(key, kind, { changes }))), ...rules,
			...outcomes.flatMap(([key]) => [
				effect(`tmp:${key}One`, 'act', key, Object.fromEntries(cells.map(cell => [cell.noun, int('1')]))),
				effect(`tmp:${key}Two`, 'act', key, Object.fromEntries(cells.map(cell => [cell.noun, differ(all(rank(cell.value), is({ noun: 'flag' }, cell.flag)))]))),
			]),
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '每一組', when: ['呼叫 {{ref:act}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:f'], examples: { inputs: ['rank', 'flag'], expects: [{ outcome: true }], rows: cells.map(cell => ({ title: cell.noun, source: 'derived', values: { rank: cell.value, flag: cell.flag }, expect: { outcome: 'entered' } })) } } },
		])
		const actual = (await readSemanticNodeById(engine, ids['tmp:s']!)).view!.examples!.rows!.map(row => row.expects[0]!.actual as string | undefined)
		const found = conclusions(await validate(engine))
		const codeAt = (at: number, cell: string) => found.find(item => item.path === `/outcomes/${at}` && item.target === ids[`tmp:${cell}`])?.code
		const open = new Set<string>()
		for (const [at, [key]] of outcomes.entries()) {
			for (const [index, cell] of cells.entries()) {
				const code = codeAt(at, cell.noun)
				expect([key, cell.noun, code === 'effect.conflict']).toEqual([key, cell.noun, actual[index] === key])
				if (code === 'effect.conflict_check_incomplete') open.add(key)
			}
		}
		// 有一格求不出時，可能選到的結果有求不出的部分；每一格都算得出時沒有。
		expect(open.size > 0).toBe(actual.includes(undefined))
	})
})

describe('an internal error of the proof layer', () => {
	it('leaves only the claims it could not check incomplete, and the rest of the Workspace checked', async () => {
		const { engine, ids } = await workspace([operation('go', [outcome('ok', 'success', { changes: ['tokenCount'] })]), ...pair('go', 'ok', tier('gold')), invariant('tmp:inv', 'go', 'ok', { op: 'gte', args: [{ noun: 'tokenCount' }, int('1')] }),
			{ op: 'create', kind: 'rule', alias: 'tmp:prop', data: { parent: 'tmp:f', statement: '性質。', expression: { formulas: { twice: { type: { type: 'integer' }, expression: { op: 'add', args: [{ noun: 'tokenCount' }, { noun: 'tokenCount' }] } } }, properties: { grows: { followUp: { tokenCount: int('0') }, holds: { op: 'gte', args: [{ formula: 'twice' }, { formula: 'twice', run: 'followUp' }] } } } } } }])
		broken.proof = true
		const list = withoutLifecycleChecks(await validate(engine))
		expect(conclusions(list).map(item => [item.kind, item.code])).toEqual(expect.arrayContaining([['checkIncomplete', 'effect.conflict_check_incomplete'], ['checkIncomplete', 'anchor.invariant_proof_incomplete']]))
		expect(conclusions(list)[0]!.message).toContain('internal error')
		expect(list.filter(item => item.code === 'property.sampling_incomplete').map(item => item.node)).toEqual([ids['tmp:prop']])
		expect((await computeCoverage(await indexOf(engine))).rows.length).toBeGreaterThan(0)
	})
})
