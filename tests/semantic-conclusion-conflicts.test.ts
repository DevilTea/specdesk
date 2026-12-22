import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { newKnownContradictions } from '../src/platform/derived-index/merge-check'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import { canonicalJsonBytes } from '../src/domain/canonical-json'
import type { JsonObject } from '../src/domain/validation'
import { sha256Digest } from '../src/platform/derived-index/snapshot'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext } from '../src/platform/handoff/context'
import { bindDecision, knownContradictionsIn, validationOf, waiverEvaluator } from '../src/platform/handoff/waivers'
import { computeImpact } from '../src/platform/impact/impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { claimInSlice } from '../src/platform/semantic/claim-job'
import { ClaimRunError, setClaimExecutor } from '../src/platform/semantic/claim-runner'
import { contradictionScope } from '../src/platform/semantic/contradiction-scope'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { checkEffectConflict, checkOperationInvariant, effectConflictFindings, effectConflictSubjects, invariantProofFindings, invariantSubject } from '../src/platform/semantic/operation-conclusions'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, revisionOf, stored, useSlicedClaims, validate, write } from './support/expressions'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { keyViewOf } from './support/lifecycle-elements'
import { softDelete } from './support/semantic'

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
// PR #299 第一輪 review：
// (8) 好幾個 `effect` 每一對都比（list 只比共同欄位，相等不遞移）；兩個運算式直接比，不經 `followUp`。
// (9) 結果沒有 `effect` 時操作後的值就是操作前的值。
// (10) 前提照實際選到這個結果的情況（D495 (1)、D463 (3)、D493 (2)、D494）：觸發事件的結果要事件依序都可用；換到的結果只併上「事件不可用」的快照；
//      讀到的決策表輸出照表算（D468），反例都是真的。（好幾個 `success` 時沒有表決定的輸入：第二輪改成檢查沒有完成，見 semantic-conclusion-premise.test.ts。）
// (11) 覆蓋：預算用完時層級照例子一致，證明排在 Lifecycle 錨點的抽樣之後（另見 semantic-coverage-claim-limit.test.ts）。
// (12) 結果觸發的 Lifecycle 改了也列進 Impact；牽涉的節點只在 invariant 錨點的位置上加上操作；新造成的已知矛盾照結果 ID、錨點的身分比。

// 覆蓋呼叫證明的次數（範圍裡沒有例子列的 invariant 不證）：照原樣轉呼叫。
vi.mock('../src/platform/semantic/operation-conclusions', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../src/platform/semantic/operation-conclusions')>()
	return { ...actual, checkOperationInvariant: vi.fn(actual.checkOperationInvariant) }
})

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

	it('checks the comparison and the invariant of the same index again after they had no result (D499)', async () => {
		const { engine } = await workspace([effectRule('tmp:a', { tokenCount: add({ noun: 'tokenCount' }, int('1')) }), effectRule('tmp:b', { tokenCount: add({ noun: 'tokenCount' }, int('2')) }), invariantRule('tmp:inv', { op: 'eq', args: [{ noun: 'auditLogged' }, bool(true)] })])
		const index = await indexOf(engine)
		try {
			// Rule 在操作前面驗證：invariant 沒有結果時停在它，補上之後才輪到 `effect` 的比對。
			for (const missing of ['invariant', 'effect']) {
				setClaimExecutor(async (job) => {
					if (job.subject.kind === missing) throw new ClaimRunError('no result')
					return claimInSlice(job)
				})
				await expect(validateDerivedIndex(index), missing).rejects.toBeInstanceOf(ClaimRunError)
			}
		}
		finally { useSlicedClaims() }
		expect(conclusions(await validateDerivedIndex(index)).map(item => item.code)).toContain('effect.conflict')
	}, 30_000)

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

describe('effects that set an enum value (PR #299 fourth review; D375, D464 (2))', () => {
	// bedrock 把值沒有交集的 enum 比較當成型別錯誤（D375）；兩個 effect 設成不同的值是要找的矛盾，不是檢查沒有完成。
	const value = (name: string) => ({ literal: { type: 'enum', value: name } })
	const set = (...values: string[]) => ({ literal: { type: 'set', values } })
	const isToken = { op: 'eq', args: [{ noun: 'callerIsToken' }, bool(true)] }
	const when = (condition: unknown, then: unknown, other: unknown) => ({ op: 'if', condition, then, else: other })
	const NOUNS: readonly SemanticOperation[] = [
		{ op: 'create', kind: 'noun', alias: 'tmp:tier', data: noun('memberTier', { type: 'enum', values: ['gold', 'silver', 'basic'] }) },
		{ op: 'create', kind: 'noun', alias: 'tmp:held', data: noun('heldTiers', { type: 'set', of: 'memberTier' }) },
		{ op: 'create', kind: 'noun', alias: 'tmp:tickets', data: noun('tickets', { type: 'list', maxItems: 2, fields: [{ key: 'status', type: { type: 'enum', values: ['open', 'closed'] } }, { key: 'tags', type: { type: 'set', of: 'memberTier' } }] }) },
		{ op: 'create', kind: 'operation', alias: 'tmp:set', data: { key: 'setTier', title: '設定等級', outcomes: [outcome('done', 'success', { changes: ['memberTier', 'heldTiers', 'tickets'] }), outcome('denied', 'failure', { changes: ['memberTier'] })] } },
	]
	const onSet = (alias: string, target: string, kind: string, extra: Readonly<Record<string, unknown>>, expression: unknown): SemanticOperation =>
		({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的規則。`, anchors: [{ operationId: 'setTier', kind, outcome: target, ...extra }], expression } })
	const effects = (noun: string, first: unknown, second: unknown, target = 'done') => ([['tmp:a', first], ['tmp:b', second]] as const).map(([alias, item]) => onSet(alias, target, 'effect', {}, { effects: [{ outcome: target, set: { [noun]: item } }] }))
	const compare = async (rules: readonly SemanticOperation[]) => conclusions(await validate((await workspace([...NOUNS, ...rules])).engine)).map(item => [item.kind, item.code, item.path])
	const conflict = [['knownContradiction', 'effect.conflict', '/outcomes/0']]

	it('reports two different values as a conflict, for a scalar and a set', async () => {
		expect(await compare(effects('memberTier', value('gold'), value('basic')))).toEqual(conflict)
		expect(await compare(effects('memberTier', when(isToken, value('gold'), { noun: 'memberTier' }), value('basic')))).toEqual(conflict)
		expect(await compare(effects('memberTier', when(isToken, value('gold'), value('basic')), value('basic')))).toEqual(conflict)
		expect(await compare(effects('heldTiers', set('gold'), set('basic')))).toEqual(conflict)
		expect(await compare(effects('memberTier', value('gold'), value('gold')))).toEqual([])
	})

	it('compares enum and set fields of a list item by item', async () => {
		const map = (fields: Readonly<Record<string, unknown>>) => ({ op: 'map', set: fields })
		expect(await compare(effects('tickets', map({ status: value('open') }), map({ status: value('closed') })))).toEqual(conflict)
		expect(await compare(effects('tickets', map({ tags: set('gold') }), map({ tags: set('basic') })))).toEqual(conflict)
		// 兩邊都讀操作前那一筆的欄位：open 的那一筆一個改成 closed、一個不變。
		const isOpen = { op: 'eq', args: [{ field: 'status' }, value('open')] }
		expect(await compare(effects('tickets', map({ status: when(isOpen, value('closed'), { field: 'status' }) }), map({ status: { field: 'status' } })))).toEqual(conflict)
		// 不是 open 就是 closed：兩種寫法算出同一個值。
		expect(await compare(effects('tickets', map({ status: when(isOpen, value('closed'), value('open')) }), map({ status: when({ op: 'eq', args: [{ field: 'status' }, value('closed')] }, value('open'), value('closed')) })))).toEqual([])
	})

	it('proves effects with several conditions equal, instead of leaving them to sampling', async () => {
		// 每一支都等於原值：直接比兩個 `if` 會超過證明的上限，逐支比就證得出來。
		const counts: readonly SemanticOperation[] = [{ op: 'create', kind: 'noun', alias: 'tmp:left', data: noun('leftCount', { type: 'integer', min: '0', max: '3' }) }, { op: 'create', kind: 'noun', alias: 'tmp:right', data: noun('rightCount', { type: 'integer', min: '0', max: '3' }) }]
		const equal = { op: 'eq', args: [{ noun: 'leftCount' }, { noun: 'rightCount' }] }
		const keep = (name: string) => when({ op: 'eq', args: [{ noun: 'memberTier' }, value(name)] }, value(name), { noun: 'memberTier' })
		const nested = when({ op: 'all', args: [{ op: 'not', args: [isToken] }, equal] }, keep('silver'), when({ op: 'all', args: [equal, { op: 'lte', args: [{ noun: 'leftCount' }, int('1')] }] }, keep('gold'), when({ op: 'gte', args: [{ noun: 'leftCount' }, { noun: 'rightCount' }] }, keep('basic'), { noun: 'memberTier' })))
		const { engine, ids } = await workspace([...NOUNS, ...counts, ...effects('memberTier', nested, { noun: 'memberTier' })])
		const index = await indexOf(engine)
		const world = indexWorld(index)
		const [subject] = effectConflictSubjects(world, ids['tmp:set']!)
		expect((await checkEffectConflict(world, subject!, indexLifecycleResolver(index))).verdict).toEqual({ status: 'proved' })
	})

	it('still needs the values a simplified comparison no longer reads', async () => {
		// 兩支都是 gold，比較化簡之後不讀 vip；silver 時 vip 沒有答案，第二個 effect 求不出。
		const level: SemanticOperation = { op: 'create', kind: 'rule', alias: 'tmp:level', data: { parent: 'tmp:f', statement: '等級。', decisionTable: { key: 'levelTable', inputs: ['memberTier'], outputs: [{ key: 'vip', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'g', when: { memberTier: 'gold' }, then: { vip: true } }, { key: 'b', when: { memberTier: 'basic' }, then: { vip: false } }] } } }
		const byVip = when({ op: 'eq', args: [{ output: 'levelTable.vip' }, bool(true)] }, value('gold'), value('gold'))
		expect(await compare([level, ...effects('memberTier', value('gold'), byVip)])).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/0']])
	})

	it('compares a ref field by the item it names', async () => {
		// view 的 app 指到 apps 的識別值：兩個 effect 指到不同的 app。
		const lists: readonly SemanticOperation[] = [
			{ op: 'create', kind: 'noun', alias: 'tmp:apps', data: noun('apps', { type: 'list', maxItems: 2, identity: 'name', fields: [{ key: 'name', type: { type: 'enum', values: ['web', 'admin'] } }] }) },
			{ op: 'create', kind: 'noun', alias: 'tmp:views', data: noun('views', { type: 'list', maxItems: 2, fields: [{ key: 'app', type: { type: 'ref', list: 'apps' } }] }) },
			{ op: 'create', kind: 'operation', alias: 'tmp:move', data: { key: 'move', title: '搬移', outcomes: [outcome('done', 'success', { changes: ['views'] })] } }]
		const move = (alias: string, app: string): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的效果。`, anchors: [{ operationId: 'move', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { views: { op: 'map', set: { app: value(app) } } } }] } } })
		expect(await compare([...lists, move('tmp:a', 'web'), move('tmp:b', 'admin')])).toEqual(conflict)
		expect(await compare([...lists, move('tmp:a', 'web'), move('tmp:b', 'web')])).toEqual([])
	})

	it('answers an invariant on a list field the effect sets to a value the Predicate does not name (D361)', async () => {
		const map = (fields: Readonly<Record<string, unknown>>) => ({ op: 'map', set: fields })
		const close = (status: unknown) => onSet('tmp:a', 'done', 'effect', {}, { effects: [{ outcome: 'done', set: { tickets: map({ status }) } }] })
		const every = (holds: unknown) => onSet('tmp:inv', 'done', 'invariant', { predicate: 'p' }, { predicates: { p: { predicate: { op: 'forall', list: 'tickets', holds } } } })
		const isOpen = { op: 'eq', args: [{ field: 'status' }, value('open')] }
		expect(await compare([close(value('closed')), every(isOpen)])).toEqual([['knownContradiction', 'anchor.effect_breaks_invariant', '/anchors/0']])
		const kept = await workspace([...NOUNS, close(value('closed')), every({ op: 'not', args: [isOpen] }),
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '全部關閉', when: ['呼叫 {{ref:setTier}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:inv'], examples: { inputs: ['tickets'], expects: [{ outcome: true }], rows: [{ title: '一張', source: 'requirement', values: { tickets: [{ status: 'closed', tags: [] }] }, expect: { outcome: 'done' } }] } } }])
		expect(conclusions(await validate(kept.engine))).toEqual([])
		expect((await computeCoverage(await indexOf(kept.engine))).rows.find(row => row.nodeId === kept.ids['tmp:inv'])!.evidence.filter(item => item.kind === 'invariant_anchor').map(item => item.level)).toEqual(['proved'])
	})

	it('does not report the check as incomplete where the outcome is never selected', async () => {
		// denied 的條件永遠成立：選不到 denied，兩個 effect 不比。
		const always = onSet('tmp:c', 'denied', 'condition', { predicate: 'always' }, { predicates: { always: { predicate: { op: 'any', args: [isToken, { op: 'not', args: [isToken] }] } } } })
		expect(await compare([always, ...effects('memberTier', value('gold'), value('basic'), 'denied')])).toEqual([])
	})

	it('does not leave an invariant on that noun incomplete', async () => {
		const keeps = onSet('tmp:inv', 'done', 'invariant', { predicate: 'p' }, { predicates: { p: { predicate: { op: 'eq', args: [{ noun: 'memberTier' }, value('gold')] } } } })
		expect(await compare([keeps, ...effects('memberTier', value('gold'), value('basic'))])).toEqual(conflict)
		// 一致時照常證明：呼叫者是 token 或不是，兩個 effect 都是 gold。
		const { engine, ids } = await workspace([...NOUNS, keeps, ...effects('memberTier', value('gold'), when(isToken, value('gold'), value('gold')))])
		const index = await indexOf(engine)
		const world = indexWorld(index)
		expect((await checkOperationInvariant(world, invariantSubject(world, ids['tmp:inv']!, 0)!, indexLifecycleResolver(index))).verdict).toEqual({ status: 'proved' })
	})
})

describe('every pair of effects, compared directly (PR #299 review)', () => {
	const map = (set: Readonly<Record<string, unknown>>) => ({ op: 'map', set })
	const allSeen = { op: 'forall', list: 'tokens', holds: { op: 'eq', args: [{ field: 'seen' }, bool(true)] } }

	it('compares every pair of list effects field by field, not only against the first', async () => {
		// A 只改 active；B 把 seen 設成 true、C 設成 false：B 和 C 不一致，A 和兩個都一致。
		const { engine, ids } = await workspace([
			effectRule('tmp:a', { tokens: map({ active: bool(true) }) }),
			effectRule('tmp:b', { tokens: map({ seen: bool(true) }) }),
			effectRule('tmp:c', { tokens: map({ active: bool(true), seen: bool(false) }) }),
			invariantRule('tmp:inv', allSeen),
			scenario(FIRST),
		])
		const found = conclusions(await validate(engine))
		expect(found.map(item => [item.code, item.target])).toEqual([['effect.conflict', ids['tmp:tokens']]])
		expect(found[0]!.message).toContain(`Rule ${ids['tmp:b']}`)
		expect(found[0]!.message).toContain(`Rule ${ids['tmp:c']}`)
		// 「每筆 seen 都是 true」讀到不一致的名詞：不證、不算依據（D355 (3)）。
		const index = await indexOf(engine)
		const world = indexWorld(index)
		expect((await checkOperationInvariant(world, invariantSubject(world, ids['tmp:inv']!, 0)!, indexLifecycleResolver(index))).verdict).toMatchObject({ status: 'skipped', reason: 'conflict' })
		expect((await computeCoverage(index)).rows.find(row => row.nodeId === ids['tmp:inv'])!.evidence.filter(item => item.kind === 'invariant_anchor')).toEqual([])
	})

	it('compares two values directly, even when one is out of the noun\'s range', async () => {
		// 第一個 effect 永遠算出 10（超出 0..9）：經過 followUp 時每個樣本都被捨棄，比對做不完。
		const { engine, ids } = await workspace([effectRule('tmp:a', { tokenCount: int('10') }), effectRule('tmp:b', { tokenCount: int('1') })])
		const found = conclusions(await validate(engine))
		expect(found.map(item => [item.kind, item.code, item.target])).toEqual([['knownContradiction', 'effect.conflict', ids['tmp:count']]])
		expect(found[0]!.sampling).toMatchObject({ claim: 'effect', found: 'proof' })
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

	it('checks an invariant on an outcome without effects against the values before the operation', async () => {
		// full 不改任何名詞：操作後就是操作前，「滿了」在選到 full 時成立（tokenCount ≥ 5）。
		const invariant = (predicate: unknown): SemanticOperation => ({ op: 'create', kind: 'rule', alias: 'tmp:inv', data: { parent: 'tmp:f', statement: '滿了之後還是滿的。', anchors: [{ operationId: 'createToken', kind: 'invariant', outcome: 'full', predicate: 'big' }], expression: { predicates: { big: { predicate } } } } })
		const { engine, ids } = await workspace([invariant({ op: 'gte', args: [{ noun: 'tokenCount' }, int('5')] })])
		expect(conclusions(await validate(engine))).toEqual([])
		const index = await indexOf(engine)
		const world = indexWorld(index)
		expect((await checkOperationInvariant(world, invariantSubject(world, ids['tmp:inv']!, 0)!, indexLifecycleResolver(index))).verdict).toEqual({ status: 'proved' })
	})

	it('assumes the invariant holds before the operation', async () => {
		// effect 照抄操作前的值：操作前 auditLogged 是 true 時操作後也是；不假設操作前成立的話 false 會是假的反例。
		const { engine } = await workspace([effectRule('tmp:a', { auditLogged: { noun: 'auditLogged' } }), invariantRule('tmp:inv', { op: 'eq', args: [{ noun: 'auditLogged' }, bool(true)] })])
		expect(conclusions(await validate(engine))).toEqual([])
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

	it('selects an outcome only in the snapshots its events lead to it (D463 (3), D493 (2), D494)', async () => {
		const differ = (state: string) => ({ op: 'if', condition: { state: { lifecycleId: 'tmp:lamp' }, in: [state] }, then: int('2'), else: int('1') })
		const light = (alreadyOn: unknown, lit: unknown) => workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP },
			{ op: 'create', kind: 'operation', alias: 'tmp:light', data: { key: 'lightLamp', title: '開燈', outcomes: [
				outcome('lit', 'success', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'alreadyOn' }] }),
				outcome('alreadyOn', 'failure', { changes: ['tokenCount'] }),
			] } },
			...([['tmp:a', 'alreadyOn', int('1')], ['tmp:b', 'alreadyOn', alreadyOn], ['tmp:c', 'lit', int('1')], ['tmp:d', 'lit', lit]] as const).map(([alias, target, value]): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的效果。`, anchors: [{ operationId: 'lightLamp', kind: 'effect', outcome: target }], expression: { effects: [{ outcome: target, set: { tokenCount: value } }] } } })),
		])
		// alreadyOn 只在燈開著時（turnOn 不可用）、lit 只在燈關著時：各自只在另一種狀態不一致，不是矛盾。
		const apart = await light(differ('off'), differ('on'))
		expect(conclusions(await validate(apart.engine))).toEqual([])
		// 在會選到它的狀態不一致：兩個都報。
		const together = await light(differ('on'), differ('off'))
		expect(conclusions(await validate(together.engine)).map(item => [item.code, item.path])).toEqual([['effect.conflict', '/outcomes/0'], ['effect.conflict', '/outcomes/1']])
	})

	it('does not compare where no decision table decides between several successes: check incomplete, not a conflict (D495 (1))', async () => {
		// small、large 兩個 success：表在 tokenCount < 3 選 small、≥ 5 選 large，3、4 沒有表決定：合成求不出，small 可能被選到。
		const { engine } = await workspace([
			{ op: 'create', kind: 'operation', alias: 'tmp:buy', data: { key: 'buy', title: '買', outcomes: [outcome('small', 'success', { changes: ['tokenCount'] }), outcome('large', 'success', { changes: ['tokenCount'] })] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:size', data: { parent: 'tmp:f', statement: '大小。', anchors: [{ operationId: 'buy', kind: 'condition' }], decisionTable: { key: 'sizeTable', inputs: ['tokenCount'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
				{ key: 'few', when: { tokenCount: { lt: '3' } }, then: { result: 'small' } },
				{ key: 'many', when: { tokenCount: { gte: '5' } }, then: { result: 'large' } },
			] } } },
			...(['tmp:a', 'tmp:b'] as const).map((alias, at): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的效果。`, anchors: [{ operationId: 'buy', kind: 'effect', outcome: 'small' }], expression: { effects: [{ outcome: 'small', set: { tokenCount: at === 0 ? int('1') : { op: 'if', condition: { op: 'gte', args: [{ noun: 'tokenCount' }, int('3')] }, then: int('2'), else: int('1') } } }] } } })),
		])
		const found = conclusions(await validate(engine))
		expect(found.map(item => [item.kind, item.code, item.path])).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', '/outcomes/0']])
		expect(found[0]!.message).toContain('the decision table sizeTable has no single answer for some inputs (no rule answers them)')
	})

	it('computes the outputs of a decision table the premise reads, so a counterexample is real (D468)', async () => {
		// condition 表讀 levelTable.vip（gold 時 true）：vip 是 false 時被拒絕，所以 in 只在 gold 時選到。
		const nouns: SemanticOperation[] = [
			{ op: 'create', kind: 'noun', alias: 'tmp:tier', data: noun('memberTier', { type: 'enum', values: ['gold', 'basic'] }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:level', data: { parent: 'tmp:f', statement: '等級。', decisionTable: { key: 'levelTable', inputs: ['memberTier'], outputs: [{ key: 'vip', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [
				{ key: 'gold', when: { memberTier: 'gold' }, then: { vip: true } }, { key: 'basic', when: { memberTier: 'basic' }, then: { vip: false } },
			] } } },
			{ op: 'create', kind: 'operation', alias: 'tmp:enter', data: { key: 'enter', title: '進入', outcomes: [outcome('entered', 'success', { changes: ['tokenCount'] }), outcome('denied', 'failure')] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:gate', data: { parent: 'tmp:f', statement: '只有 VIP。', anchors: [{ operationId: 'enter', kind: 'condition' }], decisionTable: { key: 'enterTable', inputs: [{ output: 'levelTable.vip' }], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
				{ key: 'no', when: { 'levelTable.vip': false }, then: { result: 'denied' } }, { key: 'yes', when: { 'levelTable.vip': true }, then: { result: 'entered' } },
			] } } },
		]
		const tier = (value: string) => ({ op: 'eq', args: [{ noun: 'memberTier' }, { literal: { type: 'enum', value } }] })
		const enter = (when: string) => workspace([
			...nouns,
			...(['tmp:a', 'tmp:b'] as const).map((alias, at): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的效果。`, anchors: [{ operationId: 'enter', kind: 'effect', outcome: 'entered' }], expression: { effects: [{ outcome: 'entered', set: { tokenCount: at === 0 ? int('1') : { op: 'if', condition: tier(when), then: int('2'), else: int('1') } } }] } } })),
		])
		// 只在 basic 時不同：basic 時 vip 是 false、選不到 entered。
		const basic = await enter('basic')
		expect(conclusions(await validate(basic.engine))).toEqual([])
		const gold = await enter('gold')
		const found = conclusions(await validate(gold.engine))
		expect(found.map(item => item.code)).toEqual(['effect.conflict'])
		expect(Object.values(found[0]!.sampling!.inputs!)).toContain(true)
	})

	it('does not report a counterexample when the table of an output it reads was deleted', async () => {
		// levelTable 的 Rule 軟刪除了（引用另外報）：vip 沒有值，讀它的 effect 求不出（D495 (1)）。
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'noun', alias: 'tmp:tier', data: noun('memberTier', { type: 'enum', values: ['gold', 'basic'] }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:level', data: { parent: 'tmp:f', statement: '等級。', decisionTable: { key: 'levelTable', inputs: ['memberTier'], outputs: [{ key: 'vip', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [
				{ key: 'gold', when: { memberTier: 'gold' }, then: { vip: true } }, { key: 'basic', when: { memberTier: 'basic' }, then: { vip: false } },
			] } } },
			effectRule('tmp:a', { tokenCount: { op: 'if', condition: { op: 'eq', args: [{ output: 'levelTable.vip' }, bool(true)] }, then: int('2'), else: int('1') } }),
			effectRule('tmp:b', { tokenCount: int('1') }),
		])
		// 表還在時照表算：vip 在 gold 時是 true，兩個 effect 確實不同。
		expect(conclusions(await validate(engine)).map(item => item.code)).toEqual(['effect.conflict'])
		await softDelete(engine, 'rule', ids['tmp:level']!)
		clearDerivedIndexCache()
		const found = conclusions(await validate(engine))
		expect(found.map(item => [item.kind, item.code, item.target])).toEqual([['checkIncomplete', 'effect.conflict_check_incomplete', ids['tmp:count']]])
		expect(found[0]!.message).toContain('levelTable.vip is not valid or was deleted')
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
		// 範圍裡沒有列：不證（結果反正不算依據）。
		vi.mocked(checkOperationInvariant).mockClear()
		expect(await evidence(empty.engine, empty.ids['tmp:inv']!)).toEqual([])
		expect(vi.mocked(checkOperationInvariant)).not.toHaveBeenCalled()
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
		// 豁免用的位置寫法（錨點內容的 digest）也一樣。
		const anchor = ((await stored(engine, 'rule', ids['tmp:keep']!)).anchors as unknown[])[0]
		expect(nodes(ids['tmp:keep']!, `/anchors/${sha256Digest(canonicalJsonBytes(anchor))}`)).toEqual(onRule)
		// 同一條 Rule 別的位置（Predicate 的矛盾）照原本的範圍：不加上操作和錨在它上面的 Rule。
		const elsewhere = nodes(ids['tmp:keep']!, '/expression/predicates/atMostFive')
		expect(elsewhere).toContain(ids['tmp:keep'])
		for (const alias of ['tmp:op', 'tmp:a', 'tmp:b', 'tmp:room']) expect(elsewhere).not.toContain(ids[alias])
	})

	it('binds a conflict to the Lifecycles the outcomes trigger or create', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:gate', data: GATE },
			{ op: 'create', kind: 'operation', alias: 'tmp:light', data: { key: 'lightLamp', title: '開燈', outcomes: [
				outcome('lit', 'success', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'alreadyOn' }], creates: 'tmp:gate' }),
				outcome('alreadyOn', 'failure'),
			] } },
		])
		const scope = contradictionScope(await indexOf(engine))
		const onOperation = scope.of(ids['tmp:light']!, '/outcomes/0')!.map(unit => unit.node)
		expect(onOperation).toContain(ids['tmp:lamp'])
		expect(onOperation).toContain(ids['tmp:gate'])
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

	it('lists the invariant and effect Rules when only the anchor of a condition Rule changes (21 §5)', async () => {
		// Predicate 不變，只把錨點的 outcome 從 full 換成 forbidden：結果的合成改了。
		const { engine, ids } = await conflicting()
		const room = ids['tmp:room']!
		const base = await indexOf(engine)
		const data = (await readSemanticNodeById(engine, room)).view!.node.data
		await write(engine, [{ op: 'update', id: room, data: { ...data, anchors: (data.anchors as JsonObject[]).map(anchor => ({ ...anchor, outcome: 'forbidden' })) } }], { [room]: await revisionOf(engine, 'rule', room) })
		expect(withoutLifecycleChecks(await validate(engine)).filter(item => item.node === room && item.level === 'error')).toEqual([])
		const listed = computeImpact(await indexOf(engine), [room], PRODUCT_IMPACT_POLICY, new Set(), base).filter(node => node.via.some(via => via.relation === 'anchors.dependency' && via.changed === room)).map(node => node.id).sort()
		expect(listed).toEqual([ids['tmp:a'], ids['tmp:b'], ids['tmp:inv'], ids['tmp:keep']].sort())
	})

	it('lists the invariant and effect Rules when a Lifecycle the outcomes trigger changes (21 §5, D493 (2))', async () => {
		const { engine, ids } = await workspace([
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP },
			{ op: 'create', kind: 'operation', alias: 'tmp:light', data: { key: 'lightLamp', title: '開燈', outcomes: [
				outcome('lit', 'success', { changes: ['tokenCount'], events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'alreadyOn' }] }),
				outcome('alreadyOn', 'failure', { changes: ['tokenCount'] }),
			] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:fx', data: { parent: 'tmp:f', statement: '已經開著時加一。', anchors: [{ operationId: 'lightLamp', kind: 'effect', outcome: 'alreadyOn' }], expression: { effects: [{ outcome: 'alreadyOn', set: { tokenCount: int('1') } }] } } },
			{ op: 'create', kind: 'rule', alias: 'tmp:inv', data: { parent: 'tmp:f', statement: '已經開著時最多 5 個。', anchors: [{ operationId: 'lightLamp', kind: 'invariant', outcome: 'alreadyOn', predicate: 'small' }], expression: { predicates: { small: { predicate: { op: 'lte', args: [{ noun: 'tokenCount' }, int('5')] } } } } } },
		])
		const lamp = ids['tmp:lamp']!
		const base = await indexOf(engine)
		// 燈開著時也能 turnOn（回到 off）：alreadyOn 再也選不到。
		const always = keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off', turnOn: 'off' } } } } } as never)
		await write(engine, [{ op: 'update', id: lamp, data: always }], { [lamp]: await revisionOf(engine, 'lifecycle', lamp) })
		const listed = computeImpact(await indexOf(engine), [lamp], PRODUCT_IMPACT_POLICY, new Set(), base).filter(node => node.via.some(via => via.relation === 'anchors.dependency')).map(node => node.id).sort()
		expect(listed).toEqual([ids['tmp:fx'], ids['tmp:inv']].sort())
		expect(conclusions(await validate(engine)).map(item => item.code)).toEqual(['anchor.invariant_vacuous'])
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

	it('moves the conflict to advisory when a waiver on the operation\'s thread covers it (D411)', async () => {
		const { engine, ids } = await conflicting()
		const index = await indexOf(engine)
		const op = ids['tmp:op']!
		const found = knownContradictionsIn(await validationOf(index))
		const bound = bindDecision(waiverEvaluator(index, PRODUCT_IMPACT_POLICY), found, { node: op, kind: 'operation' }, { kind: 'waive', finding: { code: 'effect.conflict', node: op, path: '/outcomes/0' } })
		if (!bound.ok) throw new Error('the waiver does not bind')
		const thread = { id: 't1', kind: 'review', anchor: { node: op }, state: 'resolved', blocking: true, changeSetId: null, decision: { text: '先照第一個 effect。', recordedAt: '2026-12-22T00:00:00.000Z', binding: bound.binding } }
		const context = await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids['tmp:f']!, gitCommit: 'commit-1', threads: async (anchors: readonly string[]) => anchors.includes(op) ? [thread] as never : [] })
		expect(context.readiness.blocking.filter(item => item.finding.code === 'effect.conflict')).toEqual([])
		expect(context.readiness.advisory.filter(item => item.finding.code === 'effect.conflict').map(item => item.finding.node)).toEqual([op])
	})

	it('matches known contradictions by outcome ID and anchor identity, so inserting one before does not make them new (D483 (2))', async () => {
		const { engine, ids } = await workspace([
			effectRule('tmp:a', { tokenCount: add({ noun: 'tokenCount' }, int('1')) }),
			effectRule('tmp:b', { tokenCount: add({ noun: 'tokenCount' }, int('2')) }),
			effectRule('tmp:c', { auditLogged: bool(false) }),
			{ op: 'create', kind: 'rule', alias: 'tmp:inv', data: { parent: 'tmp:f', statement: '建立之後有紀錄。', anchors: [{ operationId: 'createToken', kind: 'invariant', outcome: 'created', predicate: 'logged' }], expression: { predicates: {
				logged: { predicate: { op: 'eq', args: [{ noun: 'auditLogged' }, bool(true)] } },
				loose: { predicate: { op: 'lte', args: [{ noun: 'tokenCount' }, int('9')] } },
			} } } },
		])
		const known = async (index: Awaited<ReturnType<typeof indexOf>>) => (await validationOf(index)).filter(item => item.kind === 'knownContradiction' && CODES.includes(item.code))
		const baseIndex = await indexOf(engine)
		expect((await known(baseIndex)).map(item => [item.code, item.path])).toEqual([['effect.conflict', '/outcomes/0'], ['anchor.effect_breaks_invariant', '/anchors/0']])
		// 在前面插一個結果、在 invariant 前面插一個錨點：同一筆矛盾的位置變了，不是新的。
		const op = ids['tmp:op']!
		const inv = ids['tmp:inv']!
		const opData = await stored(engine, 'operation', op)
		const invData = (await readSemanticNodeById(engine, inv)).view!.node.data
		await write(engine, [
			{ op: 'update', id: op, data: { ...opData, outcomes: [outcome('pending', 'failure'), ...(opData.outcomes as Record<string, unknown>[])] } },
			{ op: 'update', id: inv, data: { ...invData, anchors: [{ operationId: 'createToken', kind: 'invariant', outcome: 'forbidden', predicate: 'loose' }, ...(invData.anchors as JsonObject[])] } },
		], { [op]: await revisionOf(engine, 'operation', op), [inv]: await revisionOf(engine, 'rule', inv) })
		clearDerivedIndexCache()
		const resultIndex = await indexOf(engine)
		const result = await known(resultIndex)
		expect(result.map(item => [item.code, item.path])).toEqual([['effect.conflict', '/outcomes/1'], ['anchor.effect_breaks_invariant', '/anchors/1']])
		expect(newKnownContradictions(result, await known(baseIndex), { result: resultIndex, base: baseIndex })).toEqual([])
		// 照位置比的話兩筆都是新的。
		expect(newKnownContradictions(result, await known(baseIndex)).map(item => item.code)).toEqual(['effect.conflict', 'anchor.effect_breaks_invariant'])
	})
})
