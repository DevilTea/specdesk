import { rm } from 'node:fs/promises'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DerivedIndex, ValidationDiagnostic } from '../src/platform/derived-index/index'
import { checkedNow, compareForMerge } from '../src/platform/derived-index/merge-check'
import { preExistingIn } from '../src/platform/derived-index/new-contradictions'
import { claimDiagnostics, validateDerivedIndex } from '../src/platform/derived-index/validate'
import { knownContradictionsIn, waiverEvaluator } from '../src/platform/handoff/waivers'
import { setCheckLimits } from '../src/platform/semantic/check-limits'
import { claimInSlice, claimWorld } from '../src/platform/semantic/claim-job'
import { claimGate } from '../src/platform/semantic/claim-plan'
import { claimsSettled, requestClaims, setClaimExecutor } from '../src/platform/semantic/claim-runner'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { claimContentDigest } from '../src/platform/semantic/claim-format'
import { answerStateClaim, askedClaim, stoppedStateClaim, type StateClaimAnswer, type StateClaimQuestion } from '../src/platform/semantic/state-claim'
import { constructsUsed } from '../src/platform/semantic/state-model/constructs'
import type { Trace } from '../src/platform/semantic/state-model/check-claim'
import { relevantTo } from '../src/platform/semantic/state-model/relevant'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { nodeContradictions } from '../src/server/projects/semantic-views'
import { useSlicedClaims } from './support/expressions'
import { does, flag, n, not, number, plus, TRUE } from './support/state-claim'
import { claimsWorkspace, cmp, effect, failure, FEATURE, int, type Json, lamp, noun, operation, outcome, predicated, read, rule, STATE_CLAIM_CODES, stateIndex, type StateSpace, TEXT, update, yes } from './support/state-model'

// 狀態模型的主張的診斷（17 §5.4、§9.2，計畫 4a (3)），還沒有開放，只有測試的設定打得開。驗收：
// (F1) 九種診斷各有會報和不會報的規格，等級和種類照 §9.2；沒有主張時一筆都不多。
// (F2) 操作和名詞的提醒同一個地方只報一筆，列出牽連到它的主張；主張因為別的原因不往下查時也報。
// (F3) 新造成的才擋 merge（§5.4）：目標分支成立或沒有這條主張是新的；那裡也不成立是本來就有的；沒有查完不算新造成的；還沒有結果時要等。
// (F4) 豁免綁定走狀態時讀得到的每一個節點。

vi.setConfig({ testTimeout: 60_000 })

const cleanup: string[] = []
/** 沒有對照過的寫法在產品裡一律沒有查完；這裡全部當成對照過。 */
let broken = false
beforeEach(() => setClaimExecutor(async (job) => {
	if (broken) throw new Error('壞了')
	return structuredClone(job.subject.kind === 'stateClaim' ? answered(claimWorld(structuredClone(job)), job.subject) : await claimInSlice(structuredClone(job)))
}))
afterEach(async () => {
	broken = false
	useSlicedClaims()
	setCheckLimits(undefined)
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})
function answered(world: ReturnType<typeof claimWorld>, question: StateClaimQuestion): StateClaimAnswer {
	const claim = askedClaim(question)
	return answerStateClaim(world, question, { maxTime: 20_000, compared: new Set(constructsUsed(world, relevantTo(world, claim), claim, question.rule).keys()) })
}

/** 一步就走到不合型別的走法：最後一步之後沒有狀態。 */
function wentOut(world: ReturnType<typeof claimWorld>): Trace {
	const [made] = world.operations()
	const start = { exists: new Map(), nouns: new Map([[world.nouns()[0]!.id, '0']]), lifecycles: new Map(), others: new Map(), picked: [], happened: undefined }
	return { start, steps: [{ label: { kind: 'call', operation: made!.id, outcome: made!.outcomes[0]!.id, params: new Map(), picked: new Map() } }], asked: { names: new Map(), given: new Map() } } as unknown as Trace
}
/** 診斷附的走法：起點的值和幾步。 */
const went = ({ reached }: ValidationDiagnostic) => reached && `${reached.operation.key}/${reached.outcome.key}/${reached.noun.key}: ${String(reached.path?.start.values?.[0]?.value)} +${reached.path?.steps.length}`

const invariant = (assert: Json): Json => ({ kind: 'invariant', assert })
const workspace = (spec: readonly SemanticOperation[], claims?: Json) => claimsWorkspace(cleanup, [FEATURE, ...spec, rule('tmp:claims', claims ? { expression: { claims } } : {})])
/** 名稱換回來的診斷，只列狀態模型的。 */
function shown(space: StateSpace, index: DerivedIndex, found: readonly ValidationDiagnostic[]) {
	const names = new Map(Object.entries(space.ids).map(([alias, id]) => [id, alias.slice(4)]))
	const claims = new Map(index.resources.flatMap(item => Object.entries((item.data.expression as { claims?: Record<string, { key: string }> } | undefined)?.claims ?? {}).map(([id, { key }]) => [id, key])))
	return found.filter(item => STATE_CLAIM_CODES.has(item.code)).map(item => [item.code, names.get(item.node!), item.path.replace(/claims\/(.*)$/u, (_, id: string) => `claims/${claims.get(id)}`), ...(item.target === undefined ? [] : [names.get(item.target)]), ...(item.claims ? [item.claims.map(({ claim }) => claims.get(claim)).sort().join(' ')] : []), ...(item.reasons ? [item.reasons.map(({ code }) => code).join(' ')] : [])].join(' '))
}
async function findings(spec: readonly SemanticOperation[], claims?: Json) {
	const space = await workspace(spec, claims)
	const index = await stateIndex(space)
	return shown(space, index, await validateDerivedIndex(index)).sort()
}

const count = [number('a', 0), ...does('add', { a: plus('a', 1) })]
const atMost = (key: string, most: number) => invariant(cmp('lte', n(key), int(most)))
const capped = [number('a', 0), ...does('add', { a: plus('a', 1) }, { when: cmp('lt', n('a'), int(2)) })]
/** 沒有操作會改的。 */
const OPEN = noun('open', { type: 'boolean' }, { initial: false })
const ACCOUNT: Json = { per: { nounId: 'tmp:acc' } }
const register = (extra: Json = {}) => [noun('acc', TEXT), lamp('account', ACCOUNT), operation('register', [failure('taken'), outcome('done', { creates: 'tmp:account', ...extra })], ['acc'])]
const known = invariant({ state: { lifecycleId: 'tmp:account' }, in: ['off', 'on'] })

describe('會報和不會報（F1）', () => {
	it('claim.counterexample', async () => {
		expect(await findings(count, { c: atMost('a', 2) })).toEqual(['claim.counterexample claims /expression/claims/c'])
		expect(await findings(capped, { c: atMost('a', 2) })).toEqual([])
	})

	it('claim.counterexample 走不到時寫出是哪一組 `for`', async () => {
		const space = await workspace([noun('kind', { type: 'integer', min: '1', max: '2' }), number('last', 1), ...does('set', { last: n('kind') }, { params: ['kind'], when: cmp('eq', n('kind'), int(1)) })], { c: { kind: 'reachability', for: ['kind'], assert: cmp('eq', n('last'), n('kind')) } })
		const found = (await validateDerivedIndex(await stateIndex(space))).filter(item => item.code === 'claim.counterexample')
		expect(found.map(item => item.message)).toEqual(['This claim does not hold: the specification lets it be broken from the start (17 §5.4). No sequence reaches it for kind = "2".'])
	})

	it('claim.check_incomplete 帶原因；超過主張數量的上限時也報', async () => {
		const spec = [number('a', 0), operation('add', [outcome('done', { changes: ['a'] })])]
		expect(await findings(spec, { c: atMost('a', 2) })).toEqual(['claim.check_incomplete claims /expression/claims/c effect_missing'])
		setCheckLimits({ lifecycleWork: 4_000_000, proofCases: 4096, claims: 0 })
		expect(await findings(capped, { c: atMost('a', 2) })).toEqual(['claim.check_incomplete claims /expression/claims/c over_claim_limit'])
	})

	it('規格有錯時，原因寫錯在哪裡和錯誤碼', async () => {
		// 沒有說 `k` 怎麼變，主張不能讀它（B 級）。
		const space = await workspace([noun('k', { type: 'integer' })], { c: atMost('k', 2) })
		const found = (await validateDerivedIndex(await stateIndex(space))).find(item => item.code === 'claim.check_incomplete')!
		expect(found.reasons).toContainEqual({ code: 'spec_invalid', node: space.ids['tmp:claims'], errors: ['claim.reads_unknown_noun'] })
		expect(found.message).toContain('claim.reads_unknown_noun')
	})

	it('claim.vacuous', async () => {
		const never = (when: Json): Json => ({ kind: 'recoverability', when, assert: cmp('eq', n('a'), int(0)) })
		expect(await findings([...capped, OPEN], { c: never(yes(n('open'))) })).toEqual(['claim.vacuous claims /expression/claims/c'])
		expect(await findings([...capped, ...does('reset', { a: int(0) })], { c: never(cmp('gt', n('a'), int(0))) })).toEqual([])
		// 主體從來沒有建立過。
		const closed = [lamp('car'), OPEN, operation('make', [failure('closed'), outcome('done', { creates: 'tmp:car' })]), predicated('condition', 'tmp:isOpen', 'make', 'closed', yes(n('open')))]
		expect(await findings(closed, { c: invariant({ state: { lifecycleId: 'tmp:car' }, in: ['off'] }) })).toEqual(['claim.vacuous claims /expression/claims/c'])
	})

	it('noun.per_missing、noun.initial_missing', async () => {
		const bare = [noun('a', { type: 'integer' }), ...does('add', { a: plus('a', 1) })]
		expect(await findings(bare, { c: atMost('a', 2) })).toEqual(['claim.check_incomplete claims /expression/claims/c owner_missing', 'noun.initial_missing a / c', 'noun.per_missing a / c'])
		expect(await findings(bare)).toEqual([])
		// 沒有牽連到的不報。
		expect(await findings([...capped, noun('b', { type: 'integer' }), ...does('bump', { b: plus('b', 1) })], { c: atMost('a', 2) })).toEqual([])
		const outside = [noun('a', { type: 'integer' }, { per: 'system', outside: 'free' }), ...does('add', { a: plus('a', 1) })]
		expect((await findings(outside, { c: atMost('a', 2) })).filter(item => item.startsWith('noun.'))).toEqual([])
	})

	it('operation.exists_unhandled', async () => {
		const found = await findings(register(), { c: known })
		expect(found).toContain('operation.exists_unhandled register /outcomes/1/creates c')
		expect((await findings(register({ whenExists: 'taken' }), { c: known })).filter(item => item.startsWith('operation.'))).toEqual([])
		expect(await findings(register())).toEqual([])
	})

	it('operation.creates_and_changes', async () => {
		const spec = (events: Json) => [lamp('car'), operation('make', [outcome('done', { creates: 'tmp:car' }), failure('relit', events)]), predicated('condition', 'tmp:off', 'make', 'relit', yes(n('open'))), OPEN]
		const claims = { c: invariant({ state: { lifecycleId: 'tmp:car' }, in: ['off', 'on'] }) }
		const both = spec({ events: [{ lifecycleId: 'tmp:car', event: 'turnOn' }] })
		expect(await findings(both, claims)).toEqual(['claim.check_incomplete claims /expression/claims/c subject_unclear', 'operation.creates_and_changes make / car c'])
		expect(await findings(both)).toEqual([])
		expect((await findings(spec({}), claims)).filter(item => item.startsWith('operation.'))).toEqual([])
	})

	it('operation.subject_unclear', async () => {
		const spec = (params: readonly string[]) => [
			noun('acc', TEXT), noun('van', TEXT), noun('used', { type: 'boolean' }, { initial: false, ...ACCOUNT }), noun('full', { type: 'boolean' }, { initial: false, per: { nounId: 'tmp:van' } }),
			operation('load', [outcome('done', { changes: ['used', 'full'] })], params), effect('tmp:loadEffect', 'load', 'done', { used: TRUE, full: TRUE }),
		]
		const claims = { c: invariant(not(yes(n('used')))) }
		expect(await findings(spec(['acc']), claims)).toContain('operation.subject_unclear load / c')
		expect((await findings(spec(['acc', 'van']), claims)).filter(item => item.startsWith('operation.'))).toEqual([])
		expect(await findings(spec(['acc']))).toEqual([])
	})

	describe('claim.out_of_range_reached（給定的、沒有給的，和走狀態的那一邊真的算出來的）', () => {
		const stock = (min?: string) => [noun('stock', { type: 'integer', ...(min === undefined ? {} : { min }) }, { initial: '0', per: 'system' }), ...does('sell', { stock: cmp('sub', n('stock'), int(1)) })]
		const WENT = 'sell/done/stock: 0 +1'
		async function reached(spec: readonly SemanticOperation[], given: boolean | 'walked') {
			const space = await workspace(spec, { c: atMost('stock', 2), d: atMost('stock', 3) })
			const index = await stateIndex(space)
			setClaimExecutor(async (job) => {
				if (job.subject.kind !== 'stateClaim') return structuredClone(await claimInSlice(structuredClone(job)))
				const own = claimWorld(structuredClone(job))
				const answer = answered(own, job.subject)
				if (given === 'walked') return structuredClone(answer)
				const rest = { ...answer, outOfRange: undefined }
				const made = own.operations()[0]!
				return structuredClone({ ...rest, ...(given ? { outOfRange: [{ operation: made.id, outcome: made.outcomes[0]!.id, noun: own.nouns()[0]!.id, trace: wentOut(own) }] } : {}) })
			})
			return (await validateDerivedIndex(index)).filter(item => item.code.endsWith('out_of_range_reached') || item.code.endsWith('_out_of_range')).map(item => [item.code, item.kind, item.path, item.target === space.ids['tmp:stock'], item.claims?.length, went(item)])
		}

		it('有就報一筆，沒有就不報', async () => {
			expect(await reached(stock(), true)).toEqual([['claim.out_of_range_reached', 'knownContradiction', '/outcomes/0', true, 2, WENT]])
			expect(await reached(stock(), false)).toEqual([])
		})

		it('走狀態真的走到時才報，附真的走法；走不到的不報', async () => {
			expect(await reached(stock('0'), 'walked')).toEqual([['effect.result_out_of_range', 'knownContradiction', '/outcomes/0', true, undefined, WENT]])
			expect(await reached(stock(), 'walked')).toEqual([])
		})

		it('例子列說過的也附上走法，不改到共用的那一份', async () => {
			const scenario = { op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 'S', given: [], when: ['做 {{ref:sell}}'], then: ['完成'], demonstrates: ['tmp:sellEffect'], examples: { inputs: ['stock'], expects: [{ outcome: true }, { after: 'stock' }], rows: [{ title: '賣', source: 'requirement', values: { stock: '0' }, expect: { outcome: 'done', 'after.stock': '0' } }] } } } as unknown as SemanticOperation
			const codes = async (given: boolean) => (await reached([...stock('0'), scenario], given)).map(item => [item[0], item.at(-1)]).sort()
			expect(await codes(true)).toEqual([['effect.result_out_of_range', WENT], ['example.effect_out_of_range', WENT]])
			expect(await codes(false)).toEqual([['effect.result_out_of_range', undefined], ['example.effect_out_of_range', undefined]])
		})

		it('同一個結果和名詞已經有既有的診斷時只留那一筆，走法附在上面', async () => {
			expect(await reached(stock('0'), true)).toEqual([['effect.result_out_of_range', 'knownContradiction', '/outcomes/0', true, undefined, WENT]])
			expect(await reached(stock('0'), false)).toEqual([['effect.result_out_of_range', 'knownContradiction', '/outcomes/0', true, undefined, undefined]])
		})
	})

	it('等級都是 advisory，種類照分級', async () => {
		const space = await workspace([...count, noun('b', { type: 'integer' }), ...does('bump', { b: plus('b', 1) })], { c: atMost('a', 2), d: atMost('b', 2) })
		const found = (await validateDerivedIndex(await stateIndex(space))).filter(item => STATE_CLAIM_CODES.has(item.code))
		expect(new Set(found.map(item => `${item.level} ${item.kind} ${item.code}`))).toEqual(new Set(['advisory knownContradiction claim.counterexample', 'advisory checkIncomplete claim.check_incomplete', 'advisory unfinished noun.per_missing', 'advisory unfinished noun.initial_missing']))
	})
})

it('同一個地方只報一筆，列出牽連到的主張（F2）', async () => {
	const bare = [noun('a', { type: 'integer' }), ...does('add', { a: plus('a', 1) })]
	const space = await claimsWorkspace(cleanup, [FEATURE, ...bare, rule('tmp:claims', { expression: { claims: { c: atMost('a', 2), d: atMost('a', 3) } } }), rule('tmp:more', { expression: { claims: { e: atMost('a', 4) } } })])
	const index = await stateIndex(space)
	const found = await validateDerivedIndex(index)
	expect(shown(space, index, found).filter(item => item.startsWith('noun.'))).toEqual(['noun.initial_missing a / c d e', 'noun.per_missing a / c d e'])
	expect(found.find(item => item.code === 'noun.per_missing')!.message).toMatch(/per: \{ lifecycleId: .*per: "system".*This affects the claims c, d, e\.$/u)
})

describe('新造成的（F3）', () => {
	const DONE = new Promise<void>(() => {})
	const settle = async (...indexes: readonly DerivedIndex[]) => {
		for (const index of indexes) {
			const gate = claimGate('now')
			await claimDiagnostics(index, gate)
			await claimsSettled(await requestClaims('test', gate.open), DONE)
		}
	}
	/** 從 `before` 改成 `after` 的 merge：擋的矛盾，和要等幾條。`ready` 是先算完哪一邊。 */
	async function merged(before: (space: StateSpace) => Promise<void>, after: (space: StateSpace) => Promise<void>, ready: 'both' | 'result' | 'failed' = 'both') {
		const space = await workspace([...capped, flag('x')], { c: atMost('a', 2) })
		await before(space)
		const base = await stateIndex(space)
		await after(space)
		const result = await stateIndex(space)
		await settle(result, ...(ready === 'both' ? [base] : []))
		if (ready === 'failed') {
			broken = true
			await settle(base)
		}
		const [own, there] = [await checkedNow(result), await checkedNow(base)]
		const merge = await compareForMerge(own, there)
		const marked = await preExistingIn(there, { index: result, diagnostics: merge.diagnostics }, claimGate('now'))
		return { blocks: merge.contradictions.map(item => item.code), open: merge.open.filter(item => item.subject.kind === 'stateClaim').length, before: merge.diagnostics.flatMap((item, at) => item.code === 'claim.counterexample' ? [marked[at]] : []) }
	}
	const nothing = async () => {}
	const edit = (fields: Json) => async (space: StateSpace) => {
		const id = space.ids['tmp:a']!
		await update(space, 'noun', id, Object.fromEntries(Object.entries({ ...await read(space, id), ...fields }).filter(([, value]) => value !== null)))
	}
	const start = (initial: string) => edit({ initial })
	const claims = (expression: Json) => async (space: StateSpace) => update(space, 'rule', space.ids['tmp:claims']!, { ...Object.fromEntries(Object.entries(await read(space, space.ids['tmp:claims']!)).filter(([field]) => field !== 'expression')), ...expression })
	const without = claims({})
	const claimed = claims({ expression: { claims: { c: atMost('a', 2) } } })

	it('目標分支成立，或沒有這條主張：新造成的', async () => {
		expect(await merged(nothing, start('5'))).toEqual({ blocks: ['claim.counterexample'], open: 0, before: [false] })
		expect(await merged(async (space) => { await without(space); await start('5')(space) }, claimed)).toEqual({ blocks: ['claim.counterexample'], open: 0, before: [false] })
	})
	it('目標分支也不成立：本來就有的', async () => expect(await merged(start('5'), start('6'))).toEqual({ blocks: [], open: 0, before: [true] }))
	it('目標分支沒有查完：不算新造成的，列出來', async () => expect(await merged(edit({ per: null }), edit({ per: 'system', initial: '5' }))).toEqual({ blocks: [], open: 0, before: [false] }))
	it('目標分支的還沒有結果：要等它', async () => expect(await merged(nothing, start('5'), 'result')).toEqual({ blocks: [], open: 1, before: [false] }))
	it('目標分支的算過沒有結果：照新造成的擋', async () => expect(await merged(nothing, start('5'), 'failed')).toMatchObject({ blocks: ['claim.counterexample'], open: 0 }))
	describe('同一個 ID 的主張改寫過內容（D594 (1)）', () => {
		/** 主張換成 `change` 改過的；`initial` 是 `a` 的起始值。 */
		const rewritten = (initial: string, change: (claim: Json) => Json) => async (space: StateSpace) => {
			await start(initial)(space)
			const now = await read(space, space.ids['tmp:claims']!)
			const own = (now.expression as { claims: Record<string, Json> }).claims
			await update(space, 'rule', space.ids['tmp:claims']!, { ...now, expression: { claims: Object.fromEntries(Object.entries(own).map(([id, claim]) => [id, change(claim)])) } })
		}
		const most = (limit: number) => (claim: Json): Json => ({ ...claim, assert: { op: 'lte', args: [((claim.assert as Json).args as unknown[])[0], int(limit)] } })
		it('兩邊都不成立也是新造成的', async () => expect(await merged(rewritten('5', most(2)), rewritten('5', most(3)))).toEqual({ blocks: ['claim.counterexample'], open: 0, before: [false] }))
		it('只改名稱，或欄位的順序不同，還是同一條', async () => {
			expect(await merged(start('5'), rewritten('6', claim => ({ ...claim, key: 'other', title: '別的標題' })))).toEqual({ blocks: [], open: 0, before: [true] })
			expect(await merged(start('5'), rewritten('6', claim => Object.fromEntries(Object.entries(claim).reverse())))).toEqual({ blocks: [], open: 0, before: [true] })
		})
		it('正規化：欄位順序、寫了預設值、數字的寫法不算改過', () => {
			const ordered = (key: Json) => ({ kind: 'invariant', assert: { op: 'exists', list: { op: 'collect', list: 'l', orderBy: [{ by: { field: 'x' }, ...key }] } } })
			expect(claimContentDigest({ key: 'a', ...ordered({}) })).toBe(claimContentDigest({ ...ordered({ direction: 'asc' }), title: 'T', key: 'b' }))
			expect(claimContentDigest({ key: 'a', ...ordered({}) })).not.toBe(claimContentDigest({ key: 'a', ...ordered({ direction: 'desc' }) }))
			expect(claimContentDigest({ key: 'a', assert: int(1) })).toBe(claimContentDigest({ key: 'a', assert: { literal: { value: '1.0', type: 'integer' } } }))
		})
	})
	describe('確定走得到的不合型別（答案用給的）', () => {
		/** 兩條主張 `c`、`d` 都牽連到 `a`。`states` 是每一條在兩邊的結論；`reached` 是哪一邊走得到。 */
		async function ranged(states: Readonly<Record<'base' | 'result', readonly ('holds' | 'cpu' | 'none')[]>>, { reached = ['result'], max, baseMax = max, added = false }: Readonly<{ reached?: readonly string[]; max?: string; baseMax?: string | null; added?: boolean }> = {}) {
			const type = (limit?: string | null) => ({ type: 'integer', ...(typeof limit !== 'string' ? {} : { max: limit }) })
			const space = await workspace([noun('a', type(baseMax), { initial: '0', per: 'system' }), ...does('add', { a: plus('a', 1) })], { c: atMost('a', 2), ...(added ? {} : { d: atMost('a', 3) }) })
			const base = await stateIndex(space)
			await edit({ type: type(max), initial: '1' })(space)
			if (added) {
				const now = await read(space, space.ids['tmp:claims']!)
				await update(space, 'rule', space.ids['tmp:claims']!, { ...now, expression: { claims: { ...(now.expression as { claims: Json }).claims, d: atMost('a', 3) } } })
			}
			const result = await stateIndex(space)
			setClaimExecutor(async (job) => {
				if (job.subject.kind !== 'stateClaim') return structuredClone(await claimInSlice(structuredClone(job)))
				const own = claimWorld(structuredClone(job))
				const side = own.nouns()[0]!.data.initial === '0' ? 'base' : 'result'
				const made = own.operations()[0]!
				const state = states[side][JSON.stringify(job.subject.content).includes('"value":"2"') ? 0 : 1]!
				if (state === 'none') return new Promise(() => {})
				return { ...(state === 'cpu' ? stoppedStateClaim('cpu') : { rows: new Map(), states: 1, status: 'holds', limits: [] }), ...(reached.includes(side) && state === 'holds' ? { outOfRange: [{ operation: made.id, outcome: made.outcomes[0]!.id, noun: own.nouns()[0]!.id, trace: wentOut(own) }] } : {}) }
			})
			for (const index of [base, result]) {
				const gate = claimGate('now')
				await claimDiagnostics(index, gate)
				await claimsSettled(await requestClaims(index === base ? 'base' : 'result', gate.open), new Promise(resolve => setTimeout(resolve, 3000)))
			}
			const own = await checkedNow(result)
			// 既有的診斷要先重放，才知道是不是本來就有的。
			const replays = (await compareForMerge(own, await checkedNow(base))).open.filter(item => item.subject.kind !== 'stateClaim')
			await claimsSettled(await requestClaims('replays', replays), DONE)
			const merge = await compareForMerge(own, await checkedNow(base))
			return { blocks: merge.contradictions.map(item => item.code), listed: merge.diagnostics.map(item => item.code).filter(code => code.includes('out_of_range')).sort(), shown: merge.diagnostics.filter(item => item.code.includes('out_of_range')).every(item => went(item) === WENT), open: merge.open.filter(item => item.subject.kind === 'stateClaim').length, waivable: knownContradictionsIn(own.diagnostics).map(item => item.code).filter(code => code.startsWith('claim.')), offered: nodeContradictions(own.diagnostics, space.ids['tmp:add']!, (_node, path) => path).map(item => [item.code, item.reached?.length]) }
		}
		const BOTH = ['holds', 'holds'] as const
		const REACHED = 'claim.out_of_range_reached'
		const ALONE = 'effect.result_out_of_range'
		const WENT = 'add/done/a: 0 +1'
		it('有一條確定是新造成的就是，不管別條有沒有查完（D594 (2)）', async () => {
			expect(await ranged({ base: ['cpu', 'holds'], result: BOTH })).toMatchObject({ blocks: [REACHED], open: 0 })
			expect(await ranged({ base: ['none', 'holds'], result: BOTH })).toMatchObject({ blocks: [REACHED], open: 0 })
			expect(await ranged({ base: ['cpu', 'none'], result: BOTH })).toMatchObject({ blocks: [], open: 1 })
			expect(await ranged({ base: ['cpu', 'cpu'], result: BOTH })).toMatchObject({ blocks: [], open: 0 })
			expect(await ranged({ base: ['cpu', 'cpu'], result: BOTH }, { added: true })).toMatchObject({ blocks: [REACHED], open: 0 })
		})
		it('既有的那一筆是本來就有的，走得到是新造成的：兩筆都留，走得到的擋（D594 (4)）', async () => {
			expect(await ranged({ base: BOTH, result: BOTH }, { max: '9' })).toEqual({ blocks: [REACHED], listed: [REACHED, ALONE], shown: true, open: 0, waivable: [REACHED], offered: [[ALONE, 1], [REACHED, 1]] })
			// 那裡也走得到，或分不出來：只留既有的。
			expect(await ranged({ base: BOTH, result: BOTH }, { max: '9', reached: ['base', 'result'] })).toMatchObject({ blocks: [], listed: [ALONE], open: 0 })
			expect(await ranged({ base: ['cpu', 'cpu'], result: BOTH }, { max: '9' })).toMatchObject({ blocks: [], listed: [ALONE], open: 0 })
			expect(await ranged({ base: ['none', 'none'], result: BOTH }, { max: '9' })).toMatchObject({ blocks: [], listed: [ALONE], open: 2 })
			// 既有的那一筆自己就是新造成的：只留它。
			expect(await ranged({ base: BOTH, result: BOTH }, { max: '9', baseMax: null })).toMatchObject({ blocks: [ALONE], listed: [ALONE], open: 0 })
		})
	})
	it('沒有查完的不擋', async () => expect(await merged(nothing, edit({ per: null }))).toEqual({ blocks: [], open: 0, before: [] }))
})

it('豁免綁定主張走狀態時讀得到的節點，無關的不綁（F4）', async () => {
	const space = await workspace([...capped, number('b', 0), ...does('bump', { b: plus('b', 1) })], { c: atMost('a', 1) })
	const index = await stateIndex(space)
	const found = (await validateDerivedIndex(index)).find(item => item.code === 'claim.counterexample')!
	const names = new Map(Object.entries(space.ids).map(([alias, id]) => [id, alias.slice(4)]))
	const nodes = waiverEvaluator(index, PRODUCT_IMPACT_POLICY).involved(found.node!, found.path)!.map(item => names.get(item.node)).sort()
	expect(nodes).toEqual(['a', 'add', 'addCheck', 'addEffect', 'claims'])
})
