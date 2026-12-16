import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { handoffLifecycleContent, handoffLifecycles } from '../src/platform/handoff/structured'
import type { HandoffExpansion } from '../src/platform/handoff/expansion'
import { LIFECYCLE_ANALYSIS_ASSUMPTIONS, lifecycleFacts, necessaryAssertionFailures } from '../src/platform/semantic/coverage'
import { checkLifecycle } from '../src/platform/semantic/lifecycle-check'
import { contradictionScope } from '../src/platform/semantic/contradiction-scope'
import { GUARD_ABSTRACTION_ASSUMPTION, guardAbstraction } from '../src/platform/semantic/guard-abstraction'
import { GUARD_LIMITS_DEFAULT, setGuardLimits, type GuardAbstractionLimits } from '../src/platform/semantic/guard-limits'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { lifecycleCompiledName } from '../src/platform/semantic/lifecycle-elements'
import { clearNameCache } from '../src/platform/semantic/names'
import { expressionWorkspace, indexOf, stored, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

/**
 * guard 抽象（W-05，11 §7.4〔共識：D396、D405〕）：D405 的例子。訂單送出後由審核表決定自動核准或送審，核准之後由分期表決定提供分期。assertion
 * 「分期一定經過審核」寫成「不會到『沒有審核就分期』這個狀態」。
 */

const CHAIN_LENGTH = 1500
const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	setGuardLimits(undefined)
})

const state = (is: string) => ({ kind: 'state', is })
const ORDER = {
	subject: { title: '訂單', summary: '送出、核准和分期。' },
	model: {
		kind: 'fsm',
		id: 'order',
		initial: 'submitted',
		states: {
			submitted: { on: { autoApprove: 'autoApproved', sendToReview: 'reviewing' } },
			reviewing: { on: { approve: 'reviewedApproved' } },
			autoApproved: { on: { offerInstalment: 'instalmentUnreviewed', finish: 'done' } },
			reviewedApproved: { on: { offerInstalment: 'instalment', finish: 'done' } },
			instalmentUnreviewed: { on: { finish: 'done' } },
			instalment: { on: { finish: 'done' } },
			done: { type: 'final' },
		},
		assertions: {
			instalmentReviewed: { kind: 'invariant', assert: { kind: 'not', of: state('instalmentUnreviewed') } },
			canOfferInstalment: { kind: 'reachability', assert: state('instalment') },
		},
	},
	events: { autoApprove: { condition: true }, sendToReview: { condition: true }, offerInstalment: { condition: true } },
	assertions: { instalmentReviewed: { necessary: true } },
}

type Engine = Awaited<ReturnType<typeof expressionWorkspace>>['engine']

const opposite = (condition: Readonly<Record<string, string>>): Record<string, string> => Object.hasOwn(condition, 'gte') ? { lt: condition.gte! } : { gte: condition.lt! }

/** 訂單的 Workspace：總額、兩張表。`instalment` 是提供分期的總額條件（`gte` 或 `lt`），`reviewBelow` 是自動核准的上限。 */
async function workspace(engine: Engine, options: Readonly<{ instalment: Readonly<Record<string, string>>; reviewBelow?: string; nouns?: readonly string[]; extraRule?: (feature: string, lifecycle: string) => JsonObject; model?: JsonObject }>): Promise<Readonly<{ lifecycle: string; review: string; instalment: string }>> {
	const order = keyViewOf({ ...ORDER, ...(options.model ? { model: options.model } : {}) } as never)
	const setup = await write(engine, [
		{ op: 'create', kind: 'noun', data: { key: 'total', title: '總額', definition: '訂單的總額。', type: { type: 'money', currency: 'TWD', scale: 0, min: '0' } } },
		...(options.nouns ?? []).map(key => ({ op: 'create' as const, kind: 'noun' as const, data: { key, title: key, definition: `${key} 的定義。`, type: { type: 'boolean' } } })),
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '訂單', summary: '訂單的規則。' } },
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:order', data: order },
	])
	const lifecycle = setup.aliases['tmp:order']!
	const feature = setup.aliases['tmp:f']!
	const below = options.reviewBelow ?? '10000'
	const rules = await write(engine, [
		{ op: 'create', kind: 'rule', alias: 'tmp:review', data: { parent: feature, statement: '總額低於門檻自動核准，其他送審。', anchors: [{ lifecycleId: lifecycle, event: 'autoApprove', kind: 'condition' }, { lifecycleId: lifecycle, event: 'sendToReview', kind: 'condition' }], decisionTable: { key: 'review', inputs: ['total'], outputs: [{ key: 'verdict', type: { type: 'enum', values: ['auto', 'review'] } }], hitPolicy: 'unique', rules: [{ key: 'small', when: { total: { lt: below } }, then: { verdict: 'auto' } }, { key: 'large', when: { total: { gte: below } }, then: { verdict: 'review' } }], guards: [{ event: 'autoApprove', output: 'verdict', values: ['auto'] }, { event: 'sendToReview', output: 'verdict', values: ['review'] }] } } },
		{ op: 'create', kind: 'rule', alias: 'tmp:instalment', data: { parent: feature, statement: '總額達到門檻提供分期。', anchors: [{ lifecycleId: lifecycle, event: 'offerInstalment', kind: 'condition' }], decisionTable: { key: 'instalment', inputs: ['total'], outputs: [{ key: 'offer', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'yes', when: { total: options.instalment }, then: { offer: true } }, { key: 'no', when: { total: opposite(options.instalment) }, then: { offer: false } }], guards: [{ event: 'offerInstalment', output: 'offer', values: [true] }] } } },
		...(options.extraRule ? [{ op: 'create' as const, kind: 'rule' as const, data: options.extraRule(feature, lifecycle) }] : []),
	])
	expect(rules.aliases['tmp:review']).toBeDefined()
	return { lifecycle, review: rules.aliases['tmp:review']!, instalment: rules.aliases['tmp:instalment']! }
}

async function abstraction(engine: Engine, lifecycle: string, limits?: GuardAbstractionLimits) {
	const index = await indexOf(engine)
	return guardAbstraction(lifecycle, (await stored(engine, 'lifecycle', lifecycle)), { world: indexWorld(index), lifecycles: indexLifecycleResolver(index), ...(limits ? { limits } : {}) })
}

/** D414 的上限（改成可調之前寫死的數值）：測上限本身的行為時用。 */
const SMALL_LIMITS: GuardAbstractionLimits = { combinations: 4096, work: 2_000_000 }

/** 一張讀幾個 boolean 的表當 finish 的 guard：有任何一個旗標就不結案。連同總額的三類，組合數是 3 × 2ⁿ。 */
const flagsRule = (flags: readonly string[]) => (feature: string, id: string): JsonObject => ({ parent: feature, statement: '有任何一個旗標就先不結案。', anchors: [{ lifecycleId: id, event: 'finish', kind: 'condition' }], decisionTable: { key: 'flags', inputs: [...flags], outputs: [{ key: 'close', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [...flags.map(flag => ({ key: flag, when: { [flag]: true }, then: { close: false } })), { key: 'none', then: { close: true } }], guards: [{ event: 'finish', output: 'close', values: [true] }] } })

const GUARD_CODES = new Set(['lifecycle.assertion_failed', 'lifecycle.state_unreachable_under_guards', 'lifecycle.guard_check_incomplete'])
const lifecycleFindings = (list: Awaited<ReturnType<typeof validate>>, lifecycle: string) => list.filter(item => item.node === lifecycle && GUARD_CODES.has(item.code)).map(item => [item.code, item.kind])

describe('guard abstraction (W-05, D405)', () => {
	it('lists a failure whose counterexample the guards rule out as information, with the assumption; the state it needed is unfinished', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const { lifecycle } = await workspace(engine, { instalment: { gte: '30000' } })
		const result = await abstraction(engine, lifecycle)
		expect(result.applied).toBe(true)
		const failed = result.findings.filter(item => item.code === 'lifecycle.assertion_failed')
		expect(failed).toHaveLength(1)
		expect(failed[0]).toMatchObject({ kind: 'information', message: expect.stringContaining('it holds for every combination of values, so this counterexample is information') })
		expect(failed[0]!.message).toContain(GUARD_ABSTRACTION_ASSUMPTION)
		expect(failed[0]!.message).toContain('instalmentReviewed')
		const unreachable = result.findings.filter(item => item.code === 'lifecycle.state_unreachable_under_guards')
		expect(unreachable.map(item => [item.kind, item.message.match(/state (\S+)/u)?.[1]])).toEqual([['unfinished', 'instalmentUnreviewed']])
		// 衍生路徑保留，標出走不到的那條（事件是編譯名稱）。
		const event = await eventIds(engine, lifecycle)
		expect(result.pathUnreachable([event('autoApprove'), event('offerInstalment')])).toBe(true)
		// validate 照 guard 之下的結論；寫入的回應（只看幾個資源的驗證）照原本的分析，不報假的「檢查沒有完成」。
		expect(lifecycleFindings(await validate(engine), lifecycle)).toEqual([['lifecycle.assertion_failed', 'information'], ['lifecycle.state_unreachable_under_guards', 'unfinished']])
		const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [`semantic/lifecycles/${lifecycle}.json`]))
		expect(lifecycleFindings(focused, lifecycle)).toEqual([['lifecycle.assertion_failed', 'knownContradiction']])
		// 覆蓋（invariant 錨點的 `necessary_assertion_failed`）照 guard 之下的結論：改列資訊的不算 FAIL。
		const data = await stored(engine, 'lifecycle', lifecycle)
		expect(necessaryAssertionFailures(data, lifecycleFacts(data))).toEqual(['instalmentReviewed'])
		expect(necessaryAssertionFailures(data, lifecycleFacts(data), result)).toEqual([])
		expect(result.pathUnreachable([event('sendToReview'), event('approve'), event('offerInstalment')])).toBe(false)
		expect(result.pathUnreachable([event('autoApprove'), event('finish')])).toBe(false)
		// validate 的診斷就是這份結果（readiness、交接讀它）。
		const diagnostics = await validate(engine)
		expect(lifecycleFindings(diagnostics, lifecycle)).toEqual(expect.arrayContaining([['lifecycle.assertion_failed', 'information'], ['lifecycle.state_unreachable_under_guards', 'unfinished']]))
		expect(lifecycleFindings(diagnostics, lifecycle).filter(([, kind]) => kind === 'knownContradiction')).toEqual([])
	})

	it('keeps a failure the guards still allow as a known contradiction, with the counterexample value 5,000', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const { lifecycle, review, instalment } = await workspace(engine, { instalment: { gte: '5000' } })
		const result = await abstraction(engine, lifecycle)
		const failed = result.findings.filter(item => item.code === 'lifecycle.assertion_failed')
		expect(failed).toHaveLength(1)
		expect(failed[0]).toMatchObject({ kind: 'knownContradiction', message: expect.stringContaining('still fails with total = 5000') })
		expect(failed[0]!.message).toContain(GUARD_ABSTRACTION_ASSUMPTION)
		expect(result.findings.filter(item => item.code === 'lifecycle.state_unreachable_under_guards')).toEqual([])
		expect(result.assertions.get(['assertions', lifecycleCompiledName((failed[0]!.assertion)!)].join('/'))).toBe('fail')
		const data = await stored(engine, 'lifecycle', lifecycle)
		expect(necessaryAssertionFailures(data, lifecycleFacts(data), result)).toEqual(['instalmentReviewed'])
		// 豁免綁定的範圍（D410）：Lifecycle 加上當它 guard 的表的 Rule 和表讀的名詞。
		const index = await indexOf(engine)
		const total = index.resources.find(item => item.kind === 'noun' && (item.data as { key?: string }).key === 'total')!.id
		expect(contradictionScope(index).of(lifecycle, failed[0]!.path)?.map(unit => unit.node)).toEqual([lifecycle, review, instalment, total].sort())
	})

	it('reports an assertion that holds in the model but fails under the guards', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		// 分期只給總額低於 5,000 的訂單，送審要 10,000 以上：「可以到分期中」在模型裡成立，加上 guard 之後沒有任何總額走得到。
		const { lifecycle } = await workspace(engine, { instalment: { lt: '5000' } })
		const result = await abstraction(engine, lifecycle)
		const failed = result.findings.filter(item => item.code === 'lifecycle.assertion_failed')
		expect(failed.map(item => [item.kind, /canOfferInstalment/u.test(item.message), /holds in the model but fails under the decision-table guards/u.test(item.message)])).toEqual([
			// 「分期一定經過審核」：原本 FAIL，總額 4,999 自動核准之後分期，照樣是已知矛盾。
			['knownContradiction', false, false],
			// 探索性的：資訊（D265）。
			['information', true, true],
		])
		expect(failed[0]!.message).toContain('still fails with total = 0')
		expect(result.findings.filter(item => item.code === 'lifecycle.state_unreachable_under_guards').map(item => item.message.match(/state (\S+)/u)?.[1])).toEqual(['instalment'])
	})

	it('judges enabled and deadEnd by the guards too (D429)', async () => {
		// 自動核准只給 10,000 以下，分期要 30,000 以上：在自動核准之後，分期的 guard 在每一組都不產生事件。
		const offer = { ...ORDER.model, assertions: { ...ORDER.model.assertions, noOfferAfterAuto: { kind: 'invariant', when: state('autoApproved'), assert: { kind: 'not', of: { kind: 'enabled', event: 'offerInstalment' } } } } }
		const first = await expressionWorkspace(cleanup)
		const { lifecycle } = await workspace(first.engine, { instalment: { gte: '30000' }, model: offer })
		const result = await abstraction(first.engine, lifecycle)
		const about = (key: string) => result.findings.filter(item => item.code === 'lifecycle.assertion_failed' && item.message.includes(key))
		// 模型本身「分期」一直可用所以不成立；照 guard 判斷可不可用之後，沒有任何一組走得到反例（D429 之前這裡照樣不成立）。
		expect(about('noOfferAfterAuto')).toEqual([expect.objectContaining({ kind: 'information', message: expect.stringContaining('it holds for every combination of values, so this counterexample is information') })])
		// 有一個旗標時結案的 guard 不產生事件：「自動核准後分期」的狀態只有結案一個出口，在那一組卡住。模型本身沒有卡住的狀態。
		const stuck = { ...ORDER.model, assertions: { ...ORDER.model.assertions, noStuck: { kind: 'invariant', assert: { kind: 'not', of: { kind: 'deadEnd' } } } } }
		const second = await expressionWorkspace(cleanup)
		const other = await workspace(second.engine, { instalment: { gte: '5000' }, nouns: ['hold'], extraRule: flagsRule(['hold']), model: stuck })
		const under = await abstraction(second.engine, other.lifecycle)
		const failed = under.findings.filter(item => item.code === 'lifecycle.assertion_failed' && item.message.includes('noStuck'))
		expect(failed).toEqual([expect.objectContaining({ kind: 'information', message: expect.stringContaining('holds in the model but fails under the decision-table guards') })])
		expect(failed[0]!.message).toContain('hold = true')
	})

	it('reports the check incomplete over the combination limit, naming the setting, and runs the same Lifecycle under the default limit (D415)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		// 十一個 boolean：3 × 2¹¹ = 6144 組，超過 D414 的 4096，在預設的上限（D415）以內。
		const flags = Array.from({ length: 11 }, (_, at) => `flag${at}`)
		expect(3 * 2 ** flags.length).toBeGreaterThan(SMALL_LIMITS.combinations)
		expect(3 * 2 ** flags.length).toBeLessThan(GUARD_LIMITS_DEFAULT.combinations)
		const { lifecycle } = await workspace(engine, { instalment: { gte: '30000' }, nouns: flags, extraRule: flagsRule(flags) })
		const result = await abstraction(engine, lifecycle, SMALL_LIMITS)
		expect(result.applied).toBe(false)
		expect(result.statistics).toBeUndefined()
		const incomplete = result.findings.filter(item => item.code === 'lifecycle.guard_check_incomplete')
		expect(incomplete).toHaveLength(1)
		expect(incomplete[0]).toMatchObject({ kind: 'checkIncomplete', message: expect.stringMatching(/with 6144 combinations, over the limit of 4096 \(SPECDESK_GUARD_COMBINATION_LIMIT; checked 0 of 6144\)/u) })
		// 原本的分析結果照舊：必要 assertion 的 FAIL 仍是已知矛盾。
		expect(result.findings.filter(item => item.code === 'lifecycle.assertion_failed').map(item => item.kind)).toEqual(['knownContradiction'])
		// 預設的上限下照常檢查：總額 30,000 以上才分期，一定經過審核，原本的 FAIL 變成資訊。
		const byDefault = await abstraction(engine, lifecycle)
		expect(byDefault.applied).toBe(true)
		expect(byDefault.findings.filter(item => item.code === 'lifecycle.guard_check_incomplete')).toEqual([])
		expect(byDefault.findings.filter(item => item.code === 'lifecycle.assertion_failed').map(item => item.kind)).toEqual(['information'])
		expect(byDefault.statistics).toMatchObject({ combinations: 6144 })
		expect(byDefault.statistics!.work).toBeGreaterThanOrEqual(6144)
	})

	it('takes its limits from the platform setting in effect (D415)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		// 八個 boolean：3 × 2⁸ = 768 組。
		const flags = Array.from({ length: 8 }, (_, at) => `flag${at}`)
		const { lifecycle } = await workspace(engine, { instalment: { gte: '30000' }, nouns: flags, extraRule: flagsRule(flags) })
		const result = await abstraction(engine, lifecycle)
		expect(result.applied).toBe(true)
		expect(result.findings.filter(item => item.code === 'lifecycle.guard_check_incomplete')).toEqual([])
		// 真的在 guard 之下檢查過：原本的 FAIL 變成資訊。
		expect(result.findings.filter(item => item.code === 'lifecycle.assertion_failed').map(item => item.kind)).toContain('information')
		// 設定把組合上限調低：同一個世界、同一份 Lifecycle 重新算，不拿剛才的結果。
		setGuardLimits({ combinations: 767, work: GUARD_LIMITS_DEFAULT.work })
		const lowered = await abstraction(engine, lifecycle)
		expect(lowered.applied).toBe(false)
		expect(lowered.findings.find(item => item.code === 'lifecycle.guard_check_incomplete')?.message).toMatch(/with 768 combinations, over the limit of 767 \(SPECDESK_GUARD_COMBINATION_LIMIT; checked 0 of 768\)/u)
		setGuardLimits({ combinations: 768, work: GUARD_LIMITS_DEFAULT.work })
		expect((await abstraction(engine, lifecycle)).applied).toBe(true)
		// 工作量上限調低：做到一半停下來。每一組至少算一個工作量。
		setGuardLimits({ combinations: 768, work: 1000 })
		const short = await abstraction(engine, lifecycle)
		expect(short.applied).toBe(false)
		const match = short.findings.find(item => item.code === 'lifecycle.guard_check_incomplete')?.message.match(/did not finish within its work budget of 1000 \(SPECDESK_GUARD_WORK_LIMIT; checked (\d+) of 768 combinations\)/u)
		expect(match).not.toBeNull()
		expect(Number(match![1])).toBeLessThan(768)
	})

	it('stops at the work budget while scanning combinations that repeat the same removed edges (D414), and finishes under the default budget without holding the thread (D415)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		// 十個 boolean（3072 組）加上一長串各有 finish 的狀態：「被拿掉的邊」只有幾種，工作量花在每一組掃過每個快照的邊。
		const flags = Array.from({ length: 10 }, (_, at) => `flag${at}`)
		const length = CHAIN_LENGTH
		const states: Record<string, unknown> = { ...ORDER.model.states, instalment: { on: { finish: 'done', start: 'c0' } } }
		for (let at = 0; at < length; at++) states[`c${at}`] = { on: { finish: 'done', ...(at + 1 < length ? { step: `c${at + 1}` } : {}) } }
		const { lifecycle } = await workspace(engine, { instalment: { gte: '30000' }, nouns: flags, model: { ...ORDER.model, states } as never, extraRule: flagsRule(flags) })
		const result = await abstraction(engine, lifecycle, SMALL_LIMITS)
		expect(result.applied).toBe(false)
		const incomplete = result.findings.filter(item => item.code === 'lifecycle.guard_check_incomplete')
		expect(incomplete).toHaveLength(1)
		const match = incomplete[0]!.message.match(/did not finish within its work budget of 2000000 \(SPECDESK_GUARD_WORK_LIMIT; checked (\d+) of 3072 combinations\)/u)
		expect(match).not.toBeNull()
		// 沒有這個檢查的時候要掃到第 1024 組才停。
		expect(Number(match![1])).toBeLessThan(1024)
		// 預設的工作量上限下做得完（約五百萬個工作量）；這段時間定時讓出執行緒，計時器照常觸發。
		let ticks = 0
		const timer = setInterval(() => { ticks++ }, 10)
		try {
			const started = performance.now()
			const byDefault = await abstraction(engine, lifecycle)
			const elapsed = performance.now() - started
			expect(byDefault.applied).toBe(true)
			expect(byDefault.statistics).toMatchObject({ combinations: 3072 })
			expect(byDefault.statistics!.work).toBeGreaterThan(SMALL_LIMITS.work)
			expect(byDefault.statistics!.removedEdgeSets).toBeLessThan(16)
			// 每 50 毫秒讓出一次：計時器觸發的次數跟著花的時間走，不是只在開頭的讀取觸發一次。
			expect(ticks).toBeGreaterThan(0)
			expect(ticks, `ticks ${ticks} in ${Math.round(elapsed)} ms`).toBeGreaterThanOrEqual(Math.floor(elapsed / 250))
		}
		finally {
			clearInterval(timer)
		}
	}, 60_000)

	it('leaves a Lifecycle without guards as the original analysis', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const setup = await write(engine, [{ op: 'create', kind: 'lifecycle', alias: 'tmp:order', data: keyViewOf(ORDER as never) }])
		const lifecycle = setup.aliases['tmp:order']!
		const result = await abstraction(engine, lifecycle)
		expect(result.applied).toBe(false)
		const data = await stored(engine, 'lifecycle', lifecycle)
		expect(result.findings).toEqual(checkLifecycle(data).findings.filter(item => item.level === 'advisory'))
		const event = await eventIds(engine, lifecycle)
		expect(result.pathUnreachable([event('autoApprove'), event('offerInstalment')])).toBe(false)
		const index = await indexOf(engine)
		expect(handoffLifecycleContent(index, lifecycle, result)?.assumptions).toEqual(LIFECYCLE_ANALYSIS_ASSUMPTIONS)
		// 原本的分析：必要 assertion 的 FAIL 是已知矛盾。
		expect(lifecycleFindings(await validate(engine), lifecycle)).toContainEqual(['lifecycle.assertion_failed', 'knownContradiction'])
	})

	it('adds the assumption to the handoff, gives each assertion its result under the guards, and marks the derived path the guards rule out', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const { lifecycle } = await workspace(engine, { instalment: { gte: '30000' } })
		const index = await indexOf(engine)
		const guards = await abstraction(engine, lifecycle)
		const content = handoffLifecycleContent(index, lifecycle, guards)!
		expect(content.assumptions).toEqual([...LIFECYCLE_ANALYSIS_ASSUMPTIONS, GUARD_ABSTRACTION_ASSUMPTION])
		const marked = content.derivedPaths.paths.filter(path => path.unreachableUnderGuards).map(path => path.events.map(event => event.key))
		expect(marked.length).toBeGreaterThan(0)
		for (const events of marked) expect(events.slice(0, 2)).toEqual(['autoApprove', 'offerInstalment'])
		expect(content.derivedPaths.paths.some(path => path.events[0]?.key === 'sendToReview' && !path.unreachableUnderGuards)).toBe(true)
		const expansion = { lifecycles: [{ id: lifecycle, relations: [], from: [] }] } as unknown as HandoffExpansion
		const [summary] = handoffLifecycles(index, expansion, [], () => undefined, id => id, id => id === lifecycle ? guards : undefined)
		expect(summary!.assumptions).toEqual([...LIFECYCLE_ANALYSIS_ASSUMPTIONS, GUARD_ABSTRACTION_ASSUMPTION])
		expect(summary!.assertions.map(item => [item.key, item.status, item.underGuards])).toEqual([['instalmentReviewed', 'fail', 'pass'], ['canOfferInstalment', 'pass', 'pass']])
		// 沒有給 guard 抽象時照原本的分析。
		const [plain] = handoffLifecycles(index, expansion, [], () => undefined, id => id)
		expect(plain!.assumptions).toEqual(LIFECYCLE_ANALYSIS_ASSUMPTIONS)
		expect(plain!.assertions.every(item => item.underGuards === undefined)).toBe(true)
	})
})

/** 根的公開事件 key → 編譯名稱。 */
async function eventIds(engine: Engine, lifecycle: string): Promise<(key: string) => string> {
	const data = await stored(engine, 'lifecycle', lifecycle) as unknown as Readonly<{ root: string; machines: Readonly<Record<string, Readonly<{ events?: Readonly<Record<string, Readonly<{ key: string }>>> }>>> }>
	const events = data.machines[data.root]!.events ?? {}
	return (key: string) => lifecycleCompiledName(Object.entries(events).find(([, item]) => item.key === key)![0])
}
