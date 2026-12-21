import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext } from '../src/platform/handoff/context'
import { computeImpact } from '../src/platform/impact/impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { contradictionScope } from '../src/platform/semantic/contradiction-scope'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { checkOperationInvariant, effectConflictFindings, invariantProofFindings, invariantSubject } from '../src/platform/semantic/operation-conclusions'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, revisionOf, stored, validate, write } from './support/expressions'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據（建模擴充第 7 步「結論衝突的比對」，docs/plan/phase-1.md；11 §7.4〔共識：D464 (2)、D495〕；D361、D472、D355 (3)、D483 (3)）：
// (1) 同一個操作、同一個結果，兩條 Rule 的 `effect` 改同一個名詞，在合成選到這個結果的區域裡值可能不同是已知矛盾（`effect.conflict`，操作的 `/outcomes/<i>`）；
//     區域外不同不算（D495 (1)）。
// (2) list 名詞以欄位為單位：只比兩個 `effect` 都改的欄位（D495 (2)）。
// (3) 錨在操作上的 invariant：前提是選到這個結果的區域加上操作前 invariant 成立，`effect` 之後不成立是已知矛盾（`anchor.effect_breaks_invariant`）；
//     前提永遠不成立是未完成（`anchor.invariant_vacuous`）；讀到「已表達、模型不可驗」的名詞、結果改的 Lifecycle 的狀態不證（11 §7.4）。
// (4) 前提照 D495 (1)：`whenUnavailable` 換成的結果併上換到它的區域；讀到的 Lifecycle 狀態只取可達的狀態。
// (5) 證明和抽樣共用一次 validate 的預算，用完是檢查沒有完成（帶 `budgetExhausted`）。
// (6) 覆蓋：範圍裡有例子列時證明升層級；反例、讀到兩個 `effect` 不一致的名詞（D355 (3)）時不算依據。
// (7) 牽涉的節點、Impact（Q8）、只看幾個資源的驗證等於全量、交接展開的操作上的 `effect.conflict` 擋交接。

const cleanup: string[] = []
afterEach(async () => {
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
const add = (left: unknown, right: unknown) => ({ op: 'add', args: [left, right] })

const BASE: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'noun', alias: 'tmp:caller', data: noun('callerIsToken', { type: 'boolean' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:count', data: noun('tokenCount', { type: 'integer', min: '0', max: '9' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:logged', data: noun('auditLogged', { type: 'boolean' }) },
	{ op: 'create', kind: 'noun', alias: 'tmp:tokens', data: noun('tokens', { type: 'list', maxItems: 3, fields: [{ key: 'active', type: { type: 'boolean' } }, { key: 'seen', type: { type: 'boolean' } }] }) },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'token', summary: '建立 token。' } },
	{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'createToken', title: '建立 token', params: ['callerIsToken'], outcomes: [
		outcome('created', 'success', { changes: ['tokenCount', 'tokens', 'auditLogged'] }),
		outcome('forbidden', 'failure'),
		outcome('full', 'failure'),
	] } },
	{ op: 'create', kind: 'rule', alias: 'tmp:perm', data: { parent: 'tmp:f', statement: 'token 不能建立 token。', anchors: [{ operationId: 'createToken', kind: 'permission', outcome: 'forbidden', predicate: 'notToken' }], expression: { predicates: { notToken: { predicate: { op: 'eq', args: [{ noun: 'callerIsToken' }, bool(false)] } } } } } },
	{ op: 'create', kind: 'rule', alias: 'tmp:room', data: { parent: 'tmp:f', statement: '最多 5 個 token。', anchors: [{ operationId: 'createToken', kind: 'condition', outcome: 'full', predicate: 'hasRoom' }], expression: {
		predicates: { hasRoom: { predicate: { op: 'lt', args: [{ noun: 'tokenCount' }, int('5')] } } },
	} } },
]

const effectRule = (alias: string, set: Readonly<Record<string, unknown>>, statement = `${alias} 的效果。`): SemanticOperation =>
	({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement, anchors: [{ operationId: 'createToken', kind: 'effect', outcome: 'created' }], expression: { effects: [{ outcome: 'created', set }] } } })

const invariantRule = (alias: string, predicate: unknown): SemanticOperation =>
	({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的 invariant。`, anchors: [{ operationId: 'createToken', kind: 'invariant', outcome: 'created', predicate: 'after' }], expression: { predicates: { after: { predicate } } } } })

/** 燈：off -turnOn-> on -turnOff-> off。 */
const LAMP = keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never)
/** 閘：idle -arm-> armed -disarm-> idle；broken 走不到。 */
const GATE = keyViewOf({ subject: { title: '閘', summary: '上膛' }, model: { kind: 'fsm', id: 'gate', initial: 'idle', states: { idle: { on: { arm: 'armed' } }, armed: { on: { disarm: 'idle' } }, broken: {} } } } as never)

async function workspace(extra: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	const result = await write(engine, [...BASE, ...extra])
	return { engine, ids: result.aliases }
}

const CODES = ['effect.conflict', 'effect.conflict_check_incomplete', 'anchor.effect_breaks_invariant', 'anchor.invariant_proof_incomplete', 'anchor.invariant_vacuous']
const conclusions = (list: readonly ValidationDiagnostic[]) => withoutLifecycleChecks(list).filter(item => CODES.includes(item.code))

describe('two effects of an outcome on the same noun (D464 (2), D495)', () => {
	it('reports effects that compute different values for inputs that select the outcome', async () => {
		const { engine, ids } = await workspace([effectRule('tmp:a', { tokenCount: add({ noun: 'tokenCount' }, int('1')) }), effectRule('tmp:b', { tokenCount: add({ noun: 'tokenCount' }, int('2')) })])
		const found = conclusions(await validate(engine))
		expect(found.map(item => [item.level, item.kind, item.code, item.file, item.path, item.target])).toEqual([['advisory', 'knownContradiction', 'effect.conflict', `semantic/operations/${ids['tmp:op']}.json`, '/outcomes/0', ids['tmp:count']]])
		expect(found[0]!.sampling).toMatchObject({ claim: 'effect', found: 'proof' })
	})

	it('accepts effects that always agree', async () => {
		const { engine } = await workspace([effectRule('tmp:a', { tokenCount: add({ noun: 'tokenCount' }, int('1')) }), effectRule('tmp:b', { tokenCount: add(int('1'), { noun: 'tokenCount' }) })])
		expect(conclusions(await validate(engine))).toEqual([])
	})

	it('only compares inputs that select the outcome (D495 (1))', async () => {
		// 呼叫者是 token 時給 forbidden、滿了給 full：只有在 created 的區域外兩個 effect 才不同。
		const differs = { op: 'if', condition: { op: 'any', args: [{ op: 'eq', args: [{ noun: 'callerIsToken' }, bool(true)] }, { op: 'gte', args: [{ noun: 'tokenCount' }, int('5')] }] }, then: int('0'), else: add({ noun: 'tokenCount' }, int('1')) }
		const { engine } = await workspace([effectRule('tmp:a', { tokenCount: differs }), effectRule('tmp:b', { tokenCount: add({ noun: 'tokenCount' }, int('1')) })])
		expect(conclusions(await validate(engine))).toEqual([])
	})

	it('compares a set noun as a set', async () => {
		const set = (...values: string[]) => ({ literal: { type: 'set', values } })
		const nouns: SemanticOperation[] = [
			{ op: 'create', kind: 'noun', alias: 'tmp:tier', data: noun('memberTier', { type: 'enum', values: ['gold', 'silver'] }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:held', data: noun('heldTiers', { type: 'set', of: 'memberTier' }) },
		]
		const withHeld = (first: unknown, second: unknown) => workspace([
			...nouns,
			{ op: 'create', kind: 'operation', alias: 'tmp:grant', data: { key: 'grantTiers', title: '給等級', outcomes: [outcome('granted', 'success', { changes: ['heldTiers'] })] } },
			...([['tmp:a', first], ['tmp:b', second]] as const).map(([alias, value]): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的效果。`, anchors: [{ operationId: 'grantTiers', kind: 'effect', outcome: 'granted' }], expression: { effects: [{ outcome: 'granted', set: { heldTiers: value } }] } } })),
		])
		const same = await withHeld(set('gold', 'silver'), set('silver', 'gold'))
		expect(conclusions(await validate(same.engine))).toEqual([])
		const different = await withHeld(set('gold'), { op: 'union', args: [{ noun: 'heldTiers' }, set('gold')] })
		expect(conclusions(await validate(different.engine)).map(item => [item.code, item.target])).toEqual([['effect.conflict', different.ids['tmp:held']]])
	})

	it('compares a list noun field by field (D495 (2))', async () => {
		const map = (set: Readonly<Record<string, unknown>>) => ({ op: 'map', set })
		const apart = await workspace([effectRule('tmp:a', { tokens: map({ active: bool(true) }) }), effectRule('tmp:b', { tokens: map({ seen: bool(false) }) })])
		expect(conclusions(await validate(apart.engine))).toEqual([])
		const shared = await workspace([effectRule('tmp:a', { tokens: map({ active: bool(true) }) }), effectRule('tmp:b', { tokens: map({ active: bool(false), seen: bool(false) }) })])
		expect(conclusions(await validate(shared.engine)).map(item => [item.code, item.target])).toEqual([['effect.conflict', shared.ids['tmp:tokens']]])
	})
})

describe('an effect that breaks an invariant of the same outcome (D464 (2), D495)', () => {
	const atMostFive = { op: 'lte', args: [{ noun: 'tokenCount' }, int('5')] }

	it('proves an invariant the effects keep, under the outcome\'s region', async () => {
		const { engine } = await workspace([effectRule('tmp:a', { tokenCount: add({ noun: 'tokenCount' }, int('1')) }), invariantRule('tmp:inv', atMostFive)])
		expect(conclusions(await validate(engine))).toEqual([])
	})

	it('reports an effect that makes the invariant false', async () => {
		const { engine, ids } = await workspace([effectRule('tmp:a', { tokenCount: add({ noun: 'tokenCount' }, int('2')) }), invariantRule('tmp:inv', atMostFive)])
		const found = conclusions(await validate(engine))
		expect(found.map(item => [item.kind, item.code, item.file, item.path])).toEqual([['knownContradiction', 'anchor.effect_breaks_invariant', `semantic/rules/${ids['tmp:inv']}.json`, '/anchors/0']])
		expect(found[0]!.sampling).toMatchObject({ claim: 'invariant', found: 'proof', inputs: { [ids['tmp:count']!]: '4' } })
	})

	it('applies the effects on a list noun field by field (D495 (2))', async () => {
		const map = (set: Readonly<Record<string, unknown>>) => ({ op: 'map', set })
		const allSeen = { op: 'forall', list: 'tokens', holds: { op: 'eq', args: [{ field: 'seen' }, bool(true)] } }
		const { engine } = await workspace([effectRule('tmp:a', { tokens: map({ active: bool(true) }) }), effectRule('tmp:b', { tokens: map({ seen: bool(false) }) }), invariantRule('tmp:inv', allSeen)])
		// 第二個 effect 把 seen 改成 false：有一筆以上時不成立。
		expect(conclusions(await validate(engine)).map(item => item.code)).toEqual(['anchor.effect_breaks_invariant'])
	})

	it('reports an invariant whose premise never holds as unfinished', async () => {
		const { engine } = await workspace([effectRule('tmp:a', { tokenCount: add({ noun: 'tokenCount' }, int('1')) }), invariantRule('tmp:inv', { op: 'eq', args: [{ noun: 'callerIsToken' }, bool(true)] })])
		expect(conclusions(await validate(engine)).map(item => [item.kind, item.code])).toEqual([['unfinished', 'anchor.invariant_vacuous']])
	})

	it('does not prove an invariant that reads a noun the outcome changes without an effect', async () => {
		const { engine } = await workspace([effectRule('tmp:a', { tokenCount: add({ noun: 'tokenCount' }, int('1')) }), invariantRule('tmp:inv', { op: 'eq', args: [{ noun: 'auditLogged' }, bool(true)] })])
		expect(conclusions(await validate(engine))).toEqual([])
	})
})

describe('the premise: replaced outcomes and reachable states (D495 (1))', () => {
	it('adds the region of an outcome replaced when its event is unavailable', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP },
			{ op: 'create', kind: 'operation', alias: 'tmp:light', data: { key: 'lightLamp', title: '開燈', outcomes: [
				outcome('lit', 'success', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'alreadyOn' }] }),
				outcome('alreadyOn', 'failure', { changes: ['tokenCount'] }),
			] } },
			...(['tmp:a', 'tmp:b'] as const).map((alias, at): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的效果。`, anchors: [{ operationId: 'lightLamp', kind: 'effect', outcome: 'alreadyOn' }], expression: { effects: [{ outcome: 'alreadyOn', set: { tokenCount: add({ noun: 'tokenCount' }, int(String(at + 1))) } }] } } })),
		])
		// 沒有 Rule 給 alreadyOn：它只在燈已經開著時由 lit 換過來，區域是 lit 的。
		expect(conclusions(await validate(engine)).map(item => [item.code, item.file, item.path])).toEqual([['effect.conflict', `semantic/operations/${ids['tmp:light']}.json`, '/outcomes/1']])
	})

	it('only reads the reachable states of a Lifecycle', async () => {
		const broken = { state: { lifecycleId: 'tmp:gate' }, in: ['broken'] }
		const { engine } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: GATE },
			effectRule('tmp:a', { tokenCount: { op: 'if', condition: broken, then: int('0'), else: add({ noun: 'tokenCount' }, int('1')) } }),
			effectRule('tmp:b', { tokenCount: add({ noun: 'tokenCount' }, int('1')) }),
		])
		// broken 走不到：兩個 effect 在可達的狀態上一致。
		expect(conclusions(await validate(engine))).toEqual([])
	})
})

describe('invariants that are not proved (11 §7.4)', () => {
	const verdict = async (engine: Engine, rule: string) => {
		const index = await indexOf(engine)
		const world = indexWorld(index)
		return (await checkOperationInvariant(world, invariantSubject(world, rule, 0)!, indexLifecycleResolver(index))).verdict
	}

	it('does not prove an invariant reading a noun the outcome lists without an effect, or a Lifecycle the outcome changes', async () => {
		const { engine, ids } = await workspace([
			effectRule('tmp:a', { tokenCount: add({ noun: 'tokenCount' }, int('1')) }),
			invariantRule('tmp:inv', { op: 'eq', args: [{ noun: 'auditLogged' }, bool(true)] }),
		])
		expect(await verdict(engine, ids['tmp:inv']!)).toMatchObject({ status: 'skipped', reason: 'unverifiable' })
		const lamp = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP },
			{ op: 'create', kind: 'operation', alias: 'tmp:light', data: { key: 'lightLamp', title: '開燈', outcomes: [outcome('lit', 'success', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'alreadyOn' }] }), outcome('alreadyOn', 'failure')] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:inv', data: { parent: 'tmp:f', statement: '開燈之後燈是關的。', anchors: [{ operationId: 'lightLamp', kind: 'invariant', outcome: 'lit', predicate: 'off' }], expression: { predicates: { off: { predicate: { state: { lifecycleId: 'tmp:lamp' }, in: ['off'] } } } } } },
		])
		expect(await verdict(lamp.engine, lamp.ids['tmp:inv']!)).toMatchObject({ status: 'skipped', reason: 'state' })
		expect(conclusions(await validate(lamp.engine))).toEqual([])
	})

	it('does not prove an invariant reading a noun two effects disagree on, and reports only the conflict (D355 (3))', async () => {
		const { engine, ids } = await workspace([
			effectRule('tmp:a', { tokenCount: add({ noun: 'tokenCount' }, int('1')) }),
			effectRule('tmp:b', { tokenCount: add({ noun: 'tokenCount' }, int('2')) }),
			invariantRule('tmp:inv', { op: 'lte', args: [{ noun: 'tokenCount' }, int('9')] }),
		])
		expect(await verdict(engine, ids['tmp:inv']!)).toMatchObject({ status: 'skipped', reason: 'conflict' })
		expect(conclusions(await validate(engine)).map(item => item.code)).toEqual(['effect.conflict'])
	})
})

describe('the sampling budget (11 §7.4, D483 (3))', () => {
	it('lists the checks after the budget runs out as check incomplete, marked budgetExhausted', async () => {
		const { engine, ids } = await workspace([
			effectRule('tmp:a', { tokenCount: add({ noun: 'tokenCount' }, int('1')) }),
			effectRule('tmp:b', { tokenCount: add({ noun: 'tokenCount' }, int('2')) }),
			invariantRule('tmp:inv', { op: 'lte', args: [{ noun: 'tokenCount' }, int('5')] }),
		])
		const index = await indexOf(engine)
		const world = indexWorld(index)
		const conflicts = await effectConflictFindings(world, ids['tmp:op']!, indexLifecycleResolver(index), { remaining: 0 })
		expect(conflicts.map(item => [item.kind, item.code, item.path, item.sampling.budgetExhausted])).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/0', true]])
		const invariants = await invariantProofFindings(world, ids['tmp:inv']!, indexLifecycleResolver(index), { remaining: 0 })
		expect(invariants.map(item => [item.kind, item.code, item.path, item.sampling.budgetExhausted])).toEqual([['checkIncomplete', 'anchor.invariant_proof_incomplete', '/anchors/0', true]])
		// 預算夠時照常檢查，扣掉用掉的。
		const budget = { remaining: 1_000 }
		expect((await effectConflictFindings(world, ids['tmp:op']!, indexLifecycleResolver(index), budget)).map(item => item.code)).toEqual(['effect.conflict'])
		expect(budget.remaining).toBeLessThan(1_000)
	})
})

type Engine = Awaited<ReturnType<typeof workspace>>['engine']

/** 例子表：測 createToken，三列（建立、被拒絕、滿了）。 */
const scenario = (rows: readonly Readonly<{ values: Readonly<Record<string, unknown>>; outcome: string }>[]): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: {
	title: '建立 token', given: ['已經有 {{ref:tokenCount}} 個 token'], when: ['呼叫 {{ref:createToken}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:perm'],
	examples: { inputs: ['callerIsToken', 'tokenCount'], expects: [{ outcome: true }], rows: rows.map((row, at) => ({ title: `列 ${at}`, source: 'requirement', values: row.values, expect: { outcome: row.outcome } })) },
} })
const FIRST = [{ values: { callerIsToken: false, tokenCount: '0' }, outcome: 'created' }]

describe('coverage of an invariant anchored on an operation (D464 (2), D491 (1), D355 (3))', () => {
	const evidence = async (engine: Engine, rule: string) => (await computeCoverage(await indexOf(engine))).rows.find(row => row.nodeId === rule)!.evidence.filter(item => item.kind === 'invariant_anchor').map(item => item.level)

	it('raises the level to proved when the effects keep the invariant, and only with example rows in scope', async () => {
		const { engine, ids } = await workspace([effectRule('tmp:a', { tokenCount: add({ noun: 'tokenCount' }, int('1')) }), invariantRule('tmp:inv', { op: 'lte', args: [{ noun: 'tokenCount' }, int('5')] }), scenario(FIRST)])
		expect(await evidence(engine, ids['tmp:inv']!)).toEqual(['proved'])
		const empty = await workspace([effectRule('tmp:a', { tokenCount: add({ noun: 'tokenCount' }, int('1')) }), invariantRule('tmp:inv', { op: 'lte', args: [{ noun: 'tokenCount' }, int('5')] })])
		expect(await evidence(empty.engine, empty.ids['tmp:inv']!)).toEqual([])
	})

	it('raises the level to sampled when only sampling checks the effects', async () => {
		// 非線性（平方）：證明層證不出，抽樣沒有反例。
		const square = { op: 'lte', args: [{ op: 'mul', args: [{ noun: 'tokenCount' }, { noun: 'tokenCount' }] }, int('36')] }
		const { engine, ids } = await workspace([effectRule('tmp:a', { tokenCount: add({ noun: 'tokenCount' }, int('1')) }), invariantRule('tmp:inv', square), scenario(FIRST)])
		expect(conclusions(await validate(engine))).toEqual([])
		expect(await evidence(engine, ids['tmp:inv']!)).toEqual(['sampled'])
	})

	it('does not count an invariant the effects break, even when the example rows agree', async () => {
		// 列從 0 個建立，之後是 1 ≤ 4；從 4 個建立之後是 5，模型上的反例。
		const { engine, ids } = await workspace([effectRule('tmp:a', { tokenCount: add({ noun: 'tokenCount' }, int('1')) }), invariantRule('tmp:inv', { op: 'lte', args: [{ noun: 'tokenCount' }, int('4')] }), scenario(FIRST)])
		expect(conclusions(await validate(engine)).map(item => item.code)).toEqual(['anchor.effect_breaks_invariant'])
		expect(await evidence(engine, ids['tmp:inv']!)).toEqual([])
	})

	it('does not count an invariant reading a noun two effects disagree on, even when the rows agree (D355 (3))', async () => {
		// 從 0 個建立時兩個 effect 都是 1；從 3 個以上建立時不同。
		const second = { op: 'if', condition: { op: 'gte', args: [{ noun: 'tokenCount' }, int('3')] }, then: add({ noun: 'tokenCount' }, int('2')), else: add({ noun: 'tokenCount' }, int('1')) }
		const { engine, ids } = await workspace([effectRule('tmp:a', { tokenCount: add({ noun: 'tokenCount' }, int('1')) }), effectRule('tmp:b', { tokenCount: second }), invariantRule('tmp:inv', { op: 'lte', args: [{ noun: 'tokenCount' }, int('9')] }), scenario(FIRST)])
		expect(conclusions(await validate(engine)).map(item => item.code)).toEqual(['effect.conflict'])
		expect(await evidence(engine, ids['tmp:inv']!)).toEqual([])
	})
})

describe('the nodes a conclusion conflict involves, Impact, focused validation and handoff', () => {
	const conflicting = () => workspace([
		effectRule('tmp:a', { tokenCount: add({ noun: 'tokenCount' }, int('1')) }),
		effectRule('tmp:b', { tokenCount: add({ noun: 'tokenCount' }, int('2')) }),
		invariantRule('tmp:inv', { op: 'lte', args: [{ noun: 'auditLogged' }, bool(true)] }),
		{ op: 'create', kind: 'rule', alias: 'tmp:keep', data: { parent: 'tmp:f', statement: '建立之後最多 5 個。', anchors: [{ operationId: 'createToken', kind: 'invariant', outcome: 'created', predicate: 'atMostFive' }], expression: { predicates: { atMostFive: { predicate: { op: 'lte', args: [{ noun: 'tokensLeftOver' }, int('5')] } } } } } },
		{ op: 'create', kind: 'noun', alias: 'tmp:over', data: noun('tokensLeftOver', { type: 'integer', min: '0', max: '9' }) },
	])

	it('binds a conflict to the operation, the Rules anchored on it and what they read (D410)', async () => {
		const { engine, ids } = await conflicting()
		const scope = contradictionScope(await indexOf(engine))
		const nodes = (node: string, path: string) => scope.of(node, path)!.map(unit => unit.node)
		const onOperation = nodes(ids['tmp:op']!, '/outcomes/0')
		for (const alias of ['tmp:op', 'tmp:a', 'tmp:b', 'tmp:perm', 'tmp:room', 'tmp:count', 'tmp:caller']) expect(onOperation).toContain(ids[alias])
		const onRule = nodes(ids['tmp:keep']!, '/anchors/0')
		for (const alias of ['tmp:keep', 'tmp:op', 'tmp:a', 'tmp:b', 'tmp:room']) expect(onRule).toContain(ids[alias])
	})

	it('lists the invariant and effect Rules on the same outcome when an effect or a condition Rule changes (21 §5)', async () => {
		const { engine, ids } = await conflicting()
		const base = await indexOf(engine)
		const a = ids['tmp:a']!
		const data = await stored(engine, 'rule', a)
		await write(engine, [{ op: 'update', id: a, data: { ...data, expression: { effects: [{ outcome: 'created', set: { tokenCount: add({ noun: 'tokenCount' }, int('3')) } }] } } }], { [a]: await revisionOf(engine, 'rule', a) })
		const head = await indexOf(engine)
		const viaAnchors = (list: ReturnType<typeof computeImpact>) => list.filter(node => node.via.some(via => via.relation === 'anchors.dependency')).map(node => node.id).sort()
		const affected = (changed: string, before: typeof base) => viaAnchors(computeImpact(head, [changed], PRODUCT_IMPACT_POLICY, new Set(), before))
		expect(affected(a, base)).toEqual([ids['tmp:b'], ids['tmp:inv'], ids['tmp:keep']].sort())
		// 只改 statement：沒有值的改變，不列。
		const again = await indexOf(engine)
		await write(engine, [{ op: 'update', id: a, data: { ...(await stored(engine, 'rule', a)), statement: '改寫的說明。' } }], { [a]: await revisionOf(engine, 'rule', a) })
		expect(viaAnchors(computeImpact(await indexOf(engine), [a], PRODUCT_IMPACT_POLICY, new Set(), again))).toEqual([])
		// condition Rule（結果的合成）改了：同一個操作的 invariant 和 effect 的 Rule 都列。
		const room = ids['tmp:room']!
		const beforeRoom = await indexOf(engine)
		const roomData = await stored(engine, 'rule', room)
		await write(engine, [{ op: 'update', id: room, data: { ...roomData, anchors: [{ operationId: ids['tmp:op'], kind: 'condition', outcome: ((await stored(engine, 'operation', ids['tmp:op']!)).outcomes as { id: string }[])[1]!.id, predicate: ((roomData.anchors as { predicate: string }[])[0]!).predicate }] } }], { [room]: await revisionOf(engine, 'rule', room) })
		expect(viaAnchors(computeImpact(await indexOf(engine), [room], PRODUCT_IMPACT_POLICY, new Set(), beforeRoom))).toEqual([a, ids['tmp:b'], ids['tmp:inv'], ids['tmp:keep']].sort())
	})

	it('gives the same diagnostics for the written operation or invariant Rule as a full validation', async () => {
		const sameAsFull = async (engine: Engine, file: string) => {
			const full = withoutLifecycleChecks(await validate(engine)).filter(item => item.file === file)
			clearFocusedCache()
			const focused = withoutLifecycleChecks(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file])))
			expect(focused).toEqual(full)
			return full.filter(item => CODES.includes(item.code)).map(item => item.code)
		}
		const { engine, ids } = await conflicting()
		expect(await sameAsFull(engine, `semantic/operations/${ids['tmp:op']}.json`)).toEqual(['effect.conflict'])
		// invariant 的 Rule 只寫到自己：要讀錨在同一個操作上的 effect 和 condition Rule。
		const broken = await workspace([effectRule('tmp:a', { tokenCount: add({ noun: 'tokenCount' }, int('1')) }), invariantRule('tmp:inv', { op: 'lte', args: [{ noun: 'tokenCount' }, int('4')] })])
		expect(await sameAsFull(broken.engine, `semantic/rules/${broken.ids['tmp:inv']}.json`)).toEqual(['anchor.effect_breaks_invariant'])
		// 結果觸發的 Lifecycle（`whenUnavailable` 換成的結果）也要讀。
		const lamp = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP },
			{ op: 'create', kind: 'operation', alias: 'tmp:light', data: { key: 'lightLamp', title: '開燈', outcomes: [
				outcome('lit', 'success', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'alreadyOn' }] }),
				outcome('alreadyOn', 'failure', { changes: ['tokenCount'] }),
			] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:fx', data: { parent: 'tmp:f', statement: '已經開著時加二。', anchors: [{ operationId: 'lightLamp', kind: 'effect', outcome: 'alreadyOn' }], expression: { effects: [{ outcome: 'alreadyOn', set: { tokenCount: add({ noun: 'tokenCount' }, int('2')) } }] } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:inv', data: { parent: 'tmp:f', statement: '已經開著時最多 8 個。', anchors: [{ operationId: 'lightLamp', kind: 'invariant', outcome: 'alreadyOn', predicate: 'small' }], expression: { predicates: { small: { predicate: { op: 'lte', args: [{ noun: 'tokenCount' }, int('8')] } } } } } },
		])
		expect(await sameAsFull(lamp.engine, `semantic/rules/${lamp.ids['tmp:inv']}.json`)).toEqual(['anchor.effect_breaks_invariant'])
	})

	it('blocks a handoff on a conflict of an operation its Rules bring in (18 §2.1)', async () => {
		const { engine, ids } = await conflicting()
		const context = await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:f']!, gitCommit: 'commit-1', threads: async () => [] })
		expect(context.readiness.blocking.filter(item => item.finding.code === 'effect.conflict').map(item => [item.kind, item.finding.node, item.finding.path])).toEqual([['knownContradiction', ids['tmp:op'], '/outcomes/0']])
	})
})
