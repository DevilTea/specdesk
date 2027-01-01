import { rm } from 'node:fs/promises'

import { UNKNOWN_VALUE } from 'bedrock/expression'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { DerivedIndex } from '../src/platform/derived-index/index'
import { buildHandoffContext } from '../src/platform/handoff/context'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { setCheckLimits } from '../src/platform/semantic/check-limits'
import type { ClaimPath, ClaimResultView, Named, NounValue, ShownValue } from '../src/platform/semantic/claim-evidence'
import { claimResultView } from '../src/platform/semantic/claim-evidence'
import { ruleClaims } from '../src/platform/semantic/claim-format'
import { computeCoverage } from '../src/platform/semantic/coverage'
import { claimInSlice, claimWorld } from '../src/platform/semantic/claim-job'
import { claimGate } from '../src/platform/semantic/claim-plan'
import { ruleClaimResults, type ClaimCheckView } from '../src/platform/semantic/claim-results'
import { claimsSettled, requestClaims, setClaimExecutor } from '../src/platform/semantic/claim-runner'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { answerStateClaim, askedClaim, type StateClaimAnswer } from '../src/platform/semantic/state-claim'
import { constructsUsed } from '../src/platform/semantic/state-model/constructs'
import { relevantTo } from '../src/platform/semantic/state-model/relevant'
import { checkedStateModelViews } from '../src/platform/semantic/state-model-views'
import { traceabilityView } from '../src/platform/semantic/traceability-view'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { useSlicedClaims } from './support/expressions'
import { does, flag, n, number, plus, SYSTEM, TRUE } from './support/state-claim'
import { claimsWorkspace, cmp, effect, failure, FEATURE, field, int, type Json, lamp, noun, operation, outcome, rule, stateIndex, type StateSpace, TEXT, yes } from './support/state-model'

// 狀態模型的主張的結果怎麼寫給讀取、MCP 和 Workbench（17 §5.3、§5.6、§9.4，計畫 4a (3)），還沒有開放，只有測試的設定打得開。驗收：
// (E1) 成立分得出證明和限定大小，列出每一項限定；說的是誰、每一份資料屬於誰照 `per` 寫出來。
// (E2) 反例一步一步寫：誰做的、帶入什麼、結果、哪些值和狀態從什麼變成什麼、建立了什麼；名稱和傳輸值，不露出 ID 衍生的名稱。
// (E3) 沒有查完的每一個原因都有代碼和名稱；沒有結果的、超過上限的、還沒有開放的分得出來，都不是 `checked: true`。
// (E4) 走狀態的那一邊之後多給的欄位和限定，認不得也不會漏掉；格式不對的丟錯。

vi.setConfig({ testTimeout: 60_000 })
const cleanup: string[] = []
afterEach(async () => {
	useSlicedClaims()
	setCheckLimits(undefined)
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

/** 沒有對照過的寫法在產品裡一律沒有查完；這裡全部當成對照過。 */
const compared = () => setClaimExecutor(async (job) => {
	if (job.subject.kind !== 'stateClaim') return structuredClone(await claimInSlice(structuredClone(job)))
	const world = claimWorld(structuredClone(job))
	const claim = askedClaim(job.subject)
	return structuredClone(answerStateClaim(world, job.subject, { maxTime: 20_000, compared: new Set(constructsUsed(world, relevantTo(world, claim), claim, job.subject.rule).keys()) }))
})
const workspace = (spec: readonly SemanticOperation[], claims: Json): Promise<StateSpace> => claimsWorkspace(cleanup, [FEATURE, ...spec, rule('tmp:claims', { expression: { claims } })])
async function checked(spec: readonly SemanticOperation[], claim: Json): Promise<ClaimCheckView> {
	compared()
	const space = await workspace(spec, { c: claim })
	return only(await ruleClaimResults(await stateIndex(space), space.ids['tmp:claims']!, claimGate('wait')))
}
function only(found: ReadonlyMap<string, ClaimCheckView>): ClaimCheckView {
	expect(found.size).toBe(1)
	return [...found.values()][0]!
}
async function result(spec: readonly SemanticOperation[], claim: Json): Promise<ClaimResultView> {
	const found = await checked(spec, claim)
	expect(found.checked).toBe(true)
	return found.result!
}

const keys = (items: readonly Named[] | undefined) => items?.map(item => item.key)
const text = ({ value, unknown }: ShownValue) => unknown ? `${JSON.stringify(value)}?${unknown.join(',')}` : JSON.stringify(value)
const given = (items: readonly NounValue[] = []) => items.map(item => `${item.noun.key}=${text(item)}`).join(' ')
/** 一條走法寫成幾行。 */
function lines({ start, steps, given: names, watchedFrom }: ClaimPath): readonly string[] {
	return [
		[`start ${given(start.values)}`, ...(start.states ?? []).map(item => `${item.lifecycle.key}:${item.state?.key ?? '?'}`), ...names ? [`| ${given(names)}`] : []].join(' ').trim(),
		...steps.map((step) => {
			const what = step.kind === 'call' ? `${step.operation.key}(${[...step.params ?? [], ...step.picked ?? []].map(item => `${item.noun.key}=${text(item)}`).join(' ')}):${step.outcome?.key}` : step.kind === 'event' ? `${step.lifecycle.key}!${step.event.key}` : step.kind === 'outside' ? `outside ${step.noun.key}=${text(step)}` : 'idle'
			return [what, ...(step.created ?? []).map(item => `+${item.key}`), ...(step.changes ?? []).map(item => `${item.other ? 'other ' : ''}${'noun' in item ? `${item.noun.key}:${text(item.before)}→${text(item.after)}` : `${item.lifecycle.key}:${item.from?.key ?? '?'}→${item.to?.key ?? '?'}`}`), ...(step.doubts ?? []).map(item => `~${item.code}`)].join(' ')
		}),
		...(watchedFrom === undefined ? [] : [`from ${watchedFrom}`]),
	]
}

const invariant = (assert: Json): Json => ({ kind: 'invariant', assert })
const atMost = (key: string, most: number) => invariant(cmp('lte', n(key), int(most)))
const capped = [number('a', 0), ...does('add', { a: plus('a', 1) }, { when: cmp('lt', n('a'), int(2)) })]
const count = [number('a', 0), ...does('add', { a: plus('a', 1) })]
const ACCOUNT: Json = { per: { nounId: 'tmp:acc' } }
const register = [noun('acc', TEXT), lamp('account', ACCOUNT), noun('bad', { type: 'boolean' }, { per: { lifecycleId: 'tmp:account' } }), operation('register', [failure('taken'), outcome('done', { creates: 'tmp:account', whenExists: 'taken', changes: ['bad'] })], ['acc']), effect('tmp:e', 'register', 'done', { bad: TRUE })]

describe('成立（E1）', () => {
	it('沒有限定是證明；說的是整個系統', async () => {
		const found = await result(capped, atMost('a', 2))
		expect([found.conclusion, found.level, found.limits, found.about]).toEqual(['holds', 'proved', undefined, []])
		expect(found.owned?.map(({ subject, nouns }) => [subject?.key, keys(nouns)])).toEqual([[undefined, ['a']]])
		expect(found.owned![0]!.nouns[0]).toMatchObject({ key: 'a', title: 'a 的名稱' })
	})

	it('設定的值是一項限定，帶現在的值', async () => {
		const found = await result([number('a', 0), noun('most', { type: 'integer' }, { initial: '2' }), ...does('add', { a: plus('a', 1) }, { when: cmp('lt', n('a'), n('most')) })], atMost('a', 2))
		expect([found.conclusion, found.level, found.limits?.map(({ kind, noun: own, value }) => [kind, own?.key, value])]).toEqual(['holds', 'bounded', [['setting', 'most', '2']]])
	})

	it('說的是每一個主體，照 per 寫出每一份屬於誰', async () => {
		const found = await result(register, invariant(cmp('eq', n('bad'), TRUE)))
		expect([found.conclusion, found.about?.map(item => [item.kind, item.key]), found.owned?.map(({ subject, nouns }) => [subject?.kind, subject?.key, keys(nouns)])]).toEqual(['holds', [['noun', 'acc']], [['noun', 'acc', ['bad']]]])
	})
})

describe('走法（E2）', () => {
	it('每一步寫做了什麼、結果和變了的值', async () => {
		const found = await result(count, atMost('a', 1))
		expect(found.conclusion).toBe('fails')
		expect(found.level).toBeUndefined()
		expect(lines(found.path!)).toEqual(['start a="0"', 'add():done a:"0"→"1"', 'add():done a:"1"→"2"'])
	})

	it('建立主體、帶入的參數和 enum 的值照傳輸值寫', async () => {
		const mode = { type: 'enum', values: [{ value: 'slow' }, { value: 'fast' }] }
		const found = await result([noun('mode', mode, { initial: 'slow', per: 'system' }), ...does('set', { mode: n('mode') }, { params: ['mode'] })], invariant(cmp('eq', n('mode'), { literal: { type: 'enum', value: 'slow' } })))
		expect(lines(found.path!)).toEqual(['start mode="slow"', 'set(mode="fast"):done mode:"slow"→"fast"'])
		const made = await result(register, { kind: 'reachability', for: ['acc'], assert: cmp('eq', n('bad'), TRUE) })
		expect(made.conclusion).toBe('holds')
		expect(made.path!.steps.at(-1)).toMatchObject({ kind: 'call', operation: { key: 'register' }, created: [{ kind: 'noun', key: 'acc' }] })
	})

	it('狀態寫 Lifecycle 和狀態的名稱', async () => {
		const spec = [lamp('lamp', { per: 'system' }), operation('press', [failure('stuck'), outcome('done', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'stuck' }] })])]
		const found = await result(spec, invariant({ state: { lifecycleId: 'tmp:lamp' }, in: ['off'] }))
		expect(lines(found.path!).join('\n')).toMatch(/lamp:off[\s\S]*lamp:off→on/u)
	})

	it('走不到沒有走法：有 `for` 時帶是哪一組，和走法的 `given` 同一種寫法；其他種類寫在走法裡', async () => {
		const spec = [noun('kind', { type: 'integer', min: '1', max: '2' }), number('last', 1), ...does('set', { last: n('kind') }, { params: ['kind'], when: cmp('eq', n('kind'), int(1)) })]
		const own = { for: ['kind'], assert: cmp('eq', n('last'), n('kind')) }
		const reached = await result(spec, { kind: 'reachability', ...own })
		expect([reached.conclusion, given(reached.given), reached.path]).toEqual(['fails', 'kind="2"', undefined])
		const back = await result(spec, { kind: 'recoverability', ...own })
		expect([back.conclusion, back.given, given(back.path?.given)]).toEqual(['fails', undefined, 'kind="2"'])
		expect((await result([flag('on')], { kind: 'reachability', assert: yes(n('on')) })).given).toBeUndefined()
	})

	it('可能的走法標出哪一步不確定', async () => {
		const spec = [...count, rule('tmp:text', { anchors: [{ operationId: 'add', kind: 'condition', outcome: 'refused' }] })].map(item => item)
		spec[1] = operation('add', [failure('refused'), outcome('done', { changes: ['a'] })])
		const found = await result(spec, atMost('a', 0))
		expect(found.conclusion).toBe('undecided')
		expect(found.reasons?.map(item => [item.code, item.operation?.key])).toContainEqual(['outcome_undecided', 'add'])
		expect(lines(found.possiblePath!).at(-1)).toMatch(/^add\(\):done a:"0"→"1" ~outcome_undecided$/u)
	})
})

describe('沒有查完和沒有檢查（E3）', () => {
	it('原因帶操作、結果和名詞的名稱', async () => {
		const found = await result([number('a', 0), operation('add', [outcome('done', { changes: ['a'] })])], atMost('a', 2))
		expect(found.conclusion).toBe('undecided')
		expect(found.reasons?.map(({ code, operation: by, outcome: own, nouns }) => [code, by?.key, own?.key, keys(nouns)])).toEqual([['effect_missing', 'add', 'done', ['a']]])
	})

	it('超過數量上限的帶原因，不算檢查過', async () => {
		compared()
		const space = await workspace(capped, { c: atMost('a', 2) })
		setCheckLimits({ lifecycleWork: 4_000_000, proofCases: 4096, claims: 0 })
		const found = only(await ruleClaimResults(await stateIndex(space), space.ids['tmp:claims']!, claimGate('now')))
		expect(found).toMatchObject({ checked: false, result: { conclusion: 'undecided', reasons: [{ code: 'over_claim_limit' }] } })
	})

	it('還沒有結果的寫算到哪裡，不等', async () => {
		const space = await workspace(capped, { c: atMost('a', 2) })
		const index = await stateIndex(space)
		const look = async (at: DerivedIndex) => {
			const gate = claimGate('now')
			const { claims } = await checkedStateModelViews(at, { kind: 'rule', id: space.ids['tmp:claims']! }, gate)
			return { claim: claims![0]!, open: gate.open }
		}
		setClaimExecutor(async () => { throw new Error('壞了') })
		const first = await look(index)
		expect([first.claim.checked, 'state' in first.claim && first.claim.state, first.open.length]).toEqual([false, 'queued', 1])
		await claimsSettled(await requestClaims('test', first.open), new Promise(() => {}))
		expect((await look(index)).claim).toMatchObject({ checked: false, state: 'unavailable' })
		// 還沒有開放時兩個都沒有，也不算。
		const closed = await look(await stateIndex({ ...space, claims: undefined } as never))
		expect([closed.claim.checked, Object.keys(closed.claim).filter(key => key === 'state' || key === 'result'), closed.open.length]).toEqual([false, [], 0])
	})
})

it('認不得的限定照樣列出來，不問的主體寫出名字（E4）', async () => {
	const space = await workspace([...register, number('a', 0), flag('x')], { c: atMost('a', 2) })
	const index = await stateIndex(space)
	const world = indexWorld(index)
	const [claim] = ruleClaims(world.rule(space.ids['tmp:claims']!)!.data.expression)
	const answer = { rows: new Map(), states: 1, status: 'holds', limits: [{ kind: 'later', noun: space.ids['tmp:a'], subject: space.ids['tmp:acc'], operation: space.ids['tmp:register'], most: 3, value: '2' }, { kind: 'later', place: space.ids['tmp:x'] }, { kind: 'names_apart', nouns: [space.ids['tmp:a'], space.ids['tmp:acc']] }], excluded: [new Map([[space.ids['tmp:acc'], 'ab']])] } as unknown as StateClaimAnswer
	const found = claimResultView(world, claim!, answer, new Map())
	expect([found.level, found.limits?.map(item => [item.kind, item.noun?.key, keys(item.nouns), item.subject?.key, item.operation?.key, item.most, item.value]), found.excluded?.map(given)]).toEqual(['bounded', [['later', 'a', undefined, 'acc', 'register', 3, '2'], ['later', 'x', undefined, undefined, undefined, undefined, undefined], ['names_apart', undefined, ['a', 'acc'], undefined, undefined, undefined, undefined]], ['acc="ab"']])
	// 沒有的是還沒有給；格式不對的不能當成沒有。
	expect(claimResultView(world, claim!, { ...answer, excluded: undefined } as unknown as StateClaimAnswer, new Map())).not.toHaveProperty('excluded')
	for (const excluded of ['ab', [{ [space.ids['tmp:acc']!]: 'ab' }], { 0: new Map() }]) expect(() => claimResultView(world, claim!, { ...answer, excluded } as unknown as StateClaimAnswer, new Map())).toThrow(TypeError)
	const unsure = claimResultView(world, claim!, { rows: new Map(), states: 0, status: 'undecided', reasons: [{ code: 'budget', detail: 'cpu' }], possible: { start: { exists: new Map(), nouns: new Map([[space.ids['tmp:a']!, UNKNOWN_VALUE]]), lifecycles: new Map(), others: new Map(), picked: [], happened: undefined }, steps: [], asked: { names: new Map(), given: new Map() } } }, new Map())
	expect([unsure.reasons, lines(unsure.possiblePath!)]).toEqual([[{ code: 'budget', detail: 'cpu' }], ['start a=null?']])
})

it('走狀態真的排除掉的主體寫出名字；沒有排除的不列（E4）', async () => {
	// 不相干的清單一開始就有 `ab`，`fresh` 永遠挑不到它，所以不會有叫 `ab` 的車（17 §2，D592）。
	const cars = (taken: readonly Json[]) => [
		noun('car', TEXT), lamp('carLife', { per: { nounId: 'tmp:car' } }), flag('gone', false, { per: { nounId: 'tmp:car' } }), ...does('drive', { gone: TRUE }, { params: ['car'] }),
		operation('addCar', [outcome('done', { creates: 'tmp:carLife', choices: [{ noun: 'car', fresh: true }] })]),
		noun('o', { type: 'list', identity: 'id', fields: [field('id', TEXT)] }, { ...SYSTEM, initial: taken }),
	]
	const gone: Json = { kind: 'reachability', assert: yes(n('gone')) }
	const found = await result(cars([{ id: 'ab' }]), gone)
	expect([found.conclusion, found.excluded?.map(given)]).toEqual(['holds', ['car="ab"']])
	const none = await result(cars([]), gone)
	expect([none.conclusion, none.excluded]).toEqual(['holds', undefined])
})

it('確定走得到的不合型別帶走法，不論結論是哪一種（E7）', async () => {
	const space = await workspace([number('a', 0), ...does('add', { a: plus('a', 1) })], { c: atMost('a', 2) })
	const world = indexWorld(await stateIndex(space))
	const [claim] = ruleClaims(world.rule(space.ids['tmp:claims']!)!.data.expression)
	const [add, a] = [space.ids['tmp:add']!, space.ids['tmp:a']!]
	const done = world.operation(add)!.outcomes[0]!.id
	const asked = { names: new Map(), given: new Map() }
	const start = { exists: new Map(), nouns: new Map([[a, '0']]), lifecycles: new Map(), others: new Map(), picked: [], happened: undefined }
	const trace = { start, steps: [{ label: { kind: 'call', operation: add, outcome: done, params: new Map(), picked: new Map() } }], asked }
	for (const answer of [{ status: 'holds', limits: [] }, { status: 'fails' }, { status: 'undecided', reasons: [{ code: 'value_out_of_type' }] }]) {
		const read = (outOfRange?: unknown) => claimResultView(world, claim!, { rows: new Map(), states: 1, ...answer, ...(outOfRange ? { outOfRange } : {}) } as unknown as StateClaimAnswer, new Map())
		expect(read([{ operation: add, outcome: done, noun: a, trace }]).outOfRange?.map(item => [item.operation.key, item.outcome.key, item.noun.key, lines(item.path!)])).toEqual([['add', 'done', 'a', ['start a="0"', 'add():done']]])
		expect(read([{ operation: add, outcome: done, noun: a }]).outOfRange?.map(item => Object.keys(item))).toEqual([['operation', 'outcome', 'noun']])
		expect(read()).not.toHaveProperty('outOfRange')
	}
})

describe('覆蓋和交接', () => {
	// (E5) 覆蓋：每一條主張是一個目標，標結論和層級；沒有查完、前提碰不到、不成立的都不算有覆蓋（§9.3）。
	// (E6) 交接：會被範圍裡的操作影響的主張列參照，附結論、限定和原因（§9.4）。
	const claims: Json = {
		proved: atMost('a', 2), fails: atMost('a', 1), other: atMost('b', 0),
		empty: { kind: 'absence', after: cmp('gt', n('a'), int(7)), never: cmp('gt', n('a'), int(9)) },
	}
	const spec = [...capped, number('b', 0), ...does('bump', { b: int(0) })]
	const openedWith = async () => {
		compared()
		const space = await workspace(spec, claims)
		return { space, index: await stateIndex(space) }
	}

	it('成立而且前提碰得到的才算有覆蓋，標層級；不改變 Rule 的覆蓋（E5）', async () => {
		const { space, index } = await openedWith()
		const report = await computeCoverage(index)
		const row = report.rows.find(item => item.nodeId === space.ids['tmp:claims'])!
		expect([...row.claims!].sort((a, b) => a.key < b.key ? -1 : 1).map(({ key, conclusion, level, vacuous, covered }) => [key, conclusion, level, vacuous, covered])).toEqual([
			['empty', 'holds', 'proved', 'premise', false], ['fails', 'fails', undefined, undefined, false], ['other', 'holds', 'proved', undefined, true], ['proved', 'holds', 'proved', undefined, true],
		])
		expect(row.status).toBe('gap')
		// 追溯矩陣和 `get_coverage` 帶同一份。
		const view = await traceabilityView(index, report)
		expect([view.rows.find(item => item.rule.id === row.nodeId)!.claims, view.summary.claims]).toEqual([row.claims, report.summary.claims])
		expect(report.summary.claims).toEqual({ targets: 4, covered: 2, proved: 2, bounded: 0, unchecked: 0 })
		// 還沒有開放時沒有這個欄位。
		const closed = await computeCoverage(await stateIndex({ ...space, claims: undefined } as never))
		expect([closed.summary.claims, closed.rows.some(item => 'claims' in item)]).toEqual([undefined, false])
	})

	it('只列相關的主張，不論寫在哪一條 Rule，不帶走法（E6）', async () => {
		const { space, index } = await openedWith()
		const context = await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: space.ids['tmp:addEffect']!, gitCommit: 'c', threads: async () => [] })
		expect(context.affectedClaims?.map(item => [item.key, item.rule, item.operations, item.conclusion]).sort()).toEqual(['empty', 'fails', 'proved'].map(key => [key, space.ids['tmp:claims'], [space.ids['tmp:add']], key === 'fails' ? 'fails' : 'holds']))
		expect(context.affectedClaims!.every(item => !('path' in item))).toBe(true)
		// 範圍外的主張還沒有結果時不擋交接（D499）；沒有人在算，不寫在排隊（D595 (4)）。
		const fresh = await openedWith()
		const gate = claimGate('now')
		const early = await buildHandoffContext({ index: fresh.index, gate, policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: fresh.space.ids['tmp:addEffect']!, gitCommit: 'c', threads: async () => [] })
		expect([early.affectedClaims?.map(item => [item.checked, item.state]), gate.open.filter(item => item.subject.kind === 'stateClaim').length]).toEqual([[1, 2, 3].map(() => [false, undefined]), 0])
		// 別的地方正在算的才寫算到哪裡。
		setClaimExecutor(() => new Promise(() => {}))
		const asked = claimGate('now')
		await ruleClaimResults(fresh.index, fresh.space.ids['tmp:claims']!, asked)
		await requestClaims('elsewhere', asked.open)
		const busy = await buildHandoffContext({ index: fresh.index, gate: claimGate('now'), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: fresh.space.ids['tmp:addEffect']!, gitCommit: 'c', threads: async () => [] })
		expect(busy.affectedClaims?.map(item => [item.checked, item.state === 'running' || item.state === 'queued'])).toEqual([1, 2, 3].map(() => [false, true]))
	})

	it('走不到的那一組 `for` 也帶在交接裡', async () => {
		compared()
		const space = await workspace([noun('kind', { type: 'integer', min: '1', max: '2' }), number('last', 1), ...does('set', { last: n('kind') }, { params: ['kind'], when: cmp('eq', n('kind'), int(1)) })], { c: { kind: 'reachability', for: ['kind'], assert: cmp('eq', n('last'), n('kind')) } })
		const context = await buildHandoffContext({ index: await stateIndex(space), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: space.ids['tmp:setEffect']!, gitCommit: 'c', threads: async () => [] })
		// 範圍外的主張這時還沒有結果；等它算完再讀一次。
		await ruleClaimResults(await stateIndex(space), space.ids['tmp:claims']!, claimGate('wait'))
		const again = await buildHandoffContext({ index: await stateIndex(space), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: space.ids['tmp:setEffect']!, gitCommit: 'c', threads: async () => [] })
		expect(context.affectedClaims).toHaveLength(1)
		expect(again.affectedClaims?.map(item => [item.conclusion, given(item.given)])).toEqual([['fails', 'kind="2"']])
	})

	it('範圍裡的主張走到的不合型別擋交接，帶走法（E8）', async () => {
		const stock = (min?: string) => [noun('stock', { type: 'integer', ...(min === undefined ? {} : { min }) }, { initial: '0', per: 'system' }), ...does('sell', { stock: cmp('sub', n('stock'), int(1)) })]
		const entries = async (given: boolean, min?: string) => {
			compared()
			const space = await workspace(stock(min), { c: atMost('stock', 2) })
			const index = await stateIndex(space)
			// 型別沒有下限時走狀態不會超出；用給的，才只有這一筆。
			if (given) setClaimExecutor(async (job) => {
				if (job.subject.kind !== 'stateClaim') return structuredClone(await claimInSlice(structuredClone(job)))
				const world = claimWorld(structuredClone(job))
				const [made] = world.operations()
				const start = { exists: new Map(), nouns: new Map([[space.ids['tmp:stock']!, '0']]), lifecycles: new Map(), others: new Map(), picked: [], happened: undefined }
				const label = { kind: 'call', operation: made!.id, outcome: made!.outcomes[0]!.id, params: new Map(), picked: new Map() }
				return { rows: new Map(), states: 1, status: 'holds', limits: [], outOfRange: [{ operation: made!.id, outcome: made!.outcomes[0]!.id, noun: space.ids['tmp:stock']!, trace: { start, steps: [{ label }], asked: { names: new Map(), given: new Map() } } }] }
			})
			const { readiness } = await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: space.ids['tmp:f']!, gitCommit: 'c', threads: async () => [] })
			return readiness.blocking.filter(item => item.finding.node === space.ids['tmp:sell']).map(item => [item.finding.code, item.finding.path, item.reached?.noun.key, item.reached?.path?.steps.length])
		}
		expect(await entries(true)).toEqual([['claim.out_of_range_reached', '/outcomes/0', 'stock', 1]])
		expect(await entries(false)).toEqual([])
		expect(await entries(false, '0')).toEqual([['effect.result_out_of_range', '/outcomes/0', 'stock', 1]])
	})
})
