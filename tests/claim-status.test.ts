import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { validateDerivedIndex, validateWith } from '../src/platform/derived-index/validate'
import { setCheckLimits } from '../src/platform/semantic/check-limits'
import { claimGate, claimsIn, claimSkipped } from '../src/platform/semantic/claim-plan'
import { claimOwners, claimsSettled, claimStatus, releaseClaims, requestClaims, runClaim } from '../src/platform/semantic/claim-runner'
import type { ClaimJob, ClaimSubject } from '../src/platform/semantic/claim-slice'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { checkMergeIndexes } from '../src/platform/derived-index/merge-check'
import type { JsonObject } from '../src/domain/validation'
import type { DerivedIndex, ValidationDiagnostic } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { whenChecked } from '../src/server/projects/claim-wait'
import { requestChangeSetClaims, writtenChecks } from '../src/server/projects/workspace-validation'
import { keyViewOf } from './support/lifecycle-elements'
import { holdClaims, reads } from './support/claims'
import { expressionWorkspace, indexOf, revisionOf, useSlicedClaims, write } from './support/expressions'

// 主張的狀態、背景的要求和數量的上限（D499，組 0a-2；research/logic-extension §1.5）。

const cleanup: string[] = []
afterEach(async () => {
	useSlicedClaims()
	setCheckLimits(undefined)
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

/** 每條 Rule 一個公式（一個主張）：數量加 `plus`，上限 9，所以 `plus` 大於 0 時有反例。 */
async function workspace(rules: Readonly<Record<string, string>>) {
	const { engine } = await expressionWorkspace(cleanup)
	const { aliases } = await write(engine, [
		{ op: 'create', kind: 'noun', data: { key: 'count', title: '數量', definition: '數量。', type: { type: 'integer', min: '0', max: '9' } } },
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
		...Object.entries(rules).map(([key, plus]) => ({ op: 'create' as const, kind: 'rule' as const, alias: `tmp:${key}`, data: { parent: 'tmp:f', statement: key, expression: { formulas: { [key]: { type: { type: 'integer', min: '0', max: '9' }, expression: { op: 'add', args: [{ noun: 'count' }, { literal: { type: 'integer', value: plus } }] } } } } } })),
	])
	const index = await indexOf(engine)
	const world = indexWorld(index)
	const claim = (key: string): Readonly<{ world: typeof world; subject: ClaimSubject }> => ({ world, subject: claimsIn(world).find(item => item.holder === aliases[`tmp:${key}`])!.subject })
	return { engine, aliases, index, world, claim, ruleOf: (key: string) => aliases[`tmp:${key}`]! }
}
/** 把一條 Rule 的公式改成加 `plus`，回傳寫好的 Workspace。 */
async function rewriteFormula({ engine, aliases }: Readonly<{ engine: Awaited<ReturnType<typeof expressionWorkspace>>['engine']; aliases: Readonly<Record<string, string>> }>, key: string, plus: string) {
	const rule = aliases[`tmp:${key}`]!
	await write(engine, [{ op: 'update', id: rule, data: { parent: aliases['tmp:f']!, statement: key, expression: { formulas: { [key]: { type: { type: 'integer', min: '0', max: '9' }, expression: { op: 'add', args: [{ noun: 'count' }, { literal: { type: 'integer', value: plus } }] } } } } } }], { [rule]: await revisionOf(engine, 'rule', rule) })
	return engine
}
const limitTo = (claims: number) => setCheckLimits({ lifecycleWork: 4_000_000, proofCases: 4096, claims })
const contradictions = (list: readonly Readonly<{ code: string; node?: string }>[]) => list.filter(item => item.code === 'formula.result_out_of_range').map(item => item.node)

describe('claims asked for in the background (D499)', () => {
	it('tells queued, running and done apart, and starts each claim once, in the order it was asked for', async () => {
		const { claim } = await workspace({ a: '0', b: '0' })
		const status = (key: string) => claimStatus(claim(key).world, claim(key).subject)!.status.state
		const claims = holdClaims({ startsLater: true })
		expect([status('a'), status('b')]).toEqual(['idle', 'idle'])
		const keys = await requestClaims('x', [claim('b'), claim('a')])
		await requestClaims('y', [claim('a')])
		expect([status('a'), status('b')]).toEqual(['queued', 'queued'])
		expect(claims.started.map(job => job.key)).toEqual(keys)
		claims.release(reads('"b"'))
		await claimsSettled([keys[0]!], new Promise(() => {}))
		expect([status('a'), status('b')]).toEqual(['queued', 'done'])
		const running = holdClaims()
		await requestClaims('x', [claim('a')])
		expect(status('a')).toBe('running')
		running.open()
	})

	it('stops what no owner wants and nobody waits for, and nothing else', async () => {
		const { claim } = await workspace({ a: '0', b: '0', c: '0' })
		const claims = holdClaims()
		await requestClaims('x', [claim('a'), claim('b'), claim('c')])
		await requestClaims('y', [claim('b')])
		const waited = runClaim(claim('c').world, claim('c').subject)
		await requestClaims('x', [])
		expect(claims.aborted.map(reads('"a"'))).toEqual([true])
		releaseClaims('y')
		expect(claims.aborted).toHaveLength(2)
		// 有人在等的照樣算完；停掉的不是失敗，再要一次就重新算。
		claims.open()
		await waited
		expect(claimStatus(claim('a').world, claim('a').subject)!.status.state).toBe('idle')
		await claimsSettled(await requestClaims('x', [claim('a')]), new Promise(() => {}))
		expect(claimStatus(claim('a').world, claim('a').subject)!.status.state).toBe('done')
	})

	it('remembers that a claim had no result, and tries it again only when asked to', async () => {
		const { claim } = await workspace({ a: '0' })
		const claims = holdClaims({ open: true, dies: () => true })
		const forever = new Promise(() => {})
		await claimsSettled(await requestClaims('x', [claim('a')]), forever)
		expect(claimStatus(claim('a').world, claim('a').subject)!.status).toEqual({ state: 'unavailable', reason: 'the check worker stopped' })
		await claimsSettled(await requestClaims('x', [claim('a')]), forever)
		expect(claims.started).toHaveLength(1)
		await claimsSettled(await requestClaims('x', [claim('a')], { retry: true }), forever)
		expect(claims.started).toHaveLength(2)
	})
})

describe('a validation that does not wait (D499)', () => {
	it('leaves an unfinished claim out of the diagnostics and names it, and has the same diagnostics as a waiting one when all are done', async () => {
		const { index, ruleOf } = await workspace({ a: '1', b: '1' })
		const waited = await validateDerivedIndex(index)
		expect(contradictions(waited)).toEqual([ruleOf('a'), ruleOf('b')])
		const claims = holdClaims()
		const gate = claimGate('now')
		expect(contradictions(await validateWith(index, gate))).toEqual([])
		expect(gate.open.map(item => [item.node, item.status.state])).toEqual([[ruleOf('a'), 'idle'], [ruleOf('b'), 'idle']])
		const keys = await requestClaims('x', gate.open)
		claims.release(reads('"a"'))
		await claimsSettled([keys[0]!], new Promise(() => {}))
		const half = claimGate('now')
		expect(contradictions(await validateWith(index, half))).toEqual([ruleOf('a')])
		expect(half.open.map(item => item.node)).toEqual([ruleOf('b')])
		claims.open()
		await claimsSettled(keys, new Promise(() => {}))
		const last = claimGate('now')
		expect(await validateWith(index, last)).toEqual(waited)
		expect(last.open).toEqual([])
	})
})

/** 每一種主張都有的內容：公式和 Predicate；兩個 `effect` 對同一個名詞；`effect` 之後的 invariant；`effect` 讀到沒給的值；操作後的值放不進型別；有條件的操作的結果；寫了 `assume` 的錨點；系統自己挑的值挑不到。每一種都有反例。 */
async function everyKind() {
	const { engine } = await expressionWorkspace(cleanup)
	const int = (value: string) => ({ literal: { type: 'integer', value } })
	const atMost = (limit: string) => ({ predicates: { small: { predicate: { op: 'lte', args: [{ noun: 'count' }, int(limit)] } } } })
	const effect = (alias: string, plus: string) => ({ op: 'create' as const, kind: 'rule' as const, alias, data: { parent: 'tmp:f', statement: alias, anchors: [{ operationId: 'add', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { count: { op: 'add', args: [{ noun: 'count' }, int(plus)] } } }] } } })
	const { aliases } = await write(engine, [
		{ op: 'create', kind: 'noun', data: { key: 'count', title: '數量', definition: '數量。', type: { type: 'integer', min: '0', max: '9' } } },
		{ op: 'create', kind: 'noun', data: { key: 'total', title: '合計', definition: '合計。', type: { type: 'integer', min: '0', max: '9' } } },
		{ op: 'create', kind: 'noun', data: { key: 'bonus', title: '加碼', definition: '加碼。', type: { type: 'integer', min: '0', max: '9', optional: true } } },
		{ op: 'create', kind: 'noun', data: { key: 'extra', title: '另外', definition: '另外。', type: { type: 'integer', min: '0', max: '9' } } },
		{ op: 'create', kind: 'noun', data: { key: 'picked', title: '挑的', definition: '挑的。', type: { type: 'integer', min: '0', max: '9' } } },
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
		{ op: 'create', kind: 'operation', alias: 'tmp:pick', data: { key: 'pick', title: '挑', outcomes: [{ key: 'done', code: 'DONE', title: '好了', kind: 'success', choices: ['picked'] }] } },
		{ op: 'create', kind: 'rule', alias: 'tmp:above', data: { parent: 'tmp:f', statement: '比數量大。', anchors: [{ operationId: 'pick', kind: 'choice', outcome: 'done', predicate: 'above' }], expression: { predicates: { above: { predicate: { op: 'gt', args: [{ noun: 'picked' }, { noun: 'count' }] } } } } } },
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never) },
		{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'add', title: '加', outcomes: [{ key: 'done', code: 'DONE', title: '好了', kind: 'success', changes: ['count', 'total', 'extra'] }, { key: 'full', code: 'FULL', title: '滿了', kind: 'failure' }] } },
		{ op: 'create', kind: 'rule', alias: 'tmp:room', data: { parent: 'tmp:f', statement: '還有空位。', anchors: [{ operationId: 'add', kind: 'condition', outcome: 'full', predicate: 'room' }], expression: { predicates: { room: { predicate: { op: 'lte', args: [{ noun: 'count' }, int('8')] } } } } } },
		effect('tmp:one', '1'),
		effect('tmp:two', '2'),
		{ op: 'create', kind: 'rule', alias: 'tmp:total', data: { parent: 'tmp:f', statement: '合計加一。', anchors: [{ operationId: 'add', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { total: { op: 'add', args: [{ noun: 'total' }, int('1')] } } }] } } },
		{ op: 'create', kind: 'rule', alias: 'tmp:bonus', data: { parent: 'tmp:f', statement: '另外是加碼。', anchors: [{ operationId: 'add', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { extra: { noun: 'bonus' } } }] } } },
		{ op: 'create', kind: 'rule', alias: 'tmp:inv', data: { parent: 'tmp:f', statement: '合計最多五。', anchors: [{ operationId: 'add', kind: 'invariant', outcome: 'done', predicate: 'five' }], expression: { predicates: { five: { predicate: { op: 'lte', args: [{ noun: 'total' }, int('5')] } } } } } },
		{ op: 'create', kind: 'rule', alias: 'tmp:lit', data: { parent: 'tmp:f', statement: '燈開著時很少。', anchors: [{ lifecycleId: 'tmp:lamp', state: 'on', kind: 'invariant', predicate: 'small', assume: { op: 'gte', args: [{ noun: 'count' }, int('5')] } }], expression: atMost('7') } },
	])
	const index = await indexOf(engine)
	return { engine, index, world: indexWorld(index), ids: aliases }
}

describe('every kind of claim goes through the gate (D499)', () => {
	it('leaves each kind out while it has no result and names it in the same place as its diagnostic', async () => {
		const { index, world } = await everyKind()
		const sampled = (list: readonly ValidationDiagnostic[]) => list.filter(item => item.sampling)
		const waited = await validateDerivedIndex(index)
		expect(sampled(waited).map(item => item.code)).toEqual(expect.arrayContaining(['effect.conflict', 'effect.value_absent', 'effect.result_out_of_range', 'anchor.effect_breaks_invariant', 'anchor.assume_counterexample', 'operation.choice_impossible']))
		const claims = holdClaims()
		const gate = claimGate('now')
		expect(sampled(await validateWith(index, gate))).toEqual([])
		const all = claimsIn(world).map(item => JSON.stringify(item.subject)).sort()
		expect(new Set(claimsIn(world).map(item => item.subject.kind))).toEqual(new Set(['definition', 'effect', 'effectValues', 'effectResult', 'outcomeSelection', 'invariant', 'anchor', 'choice']))
		expect(gate.open.map(item => JSON.stringify(item.subject)).sort()).toEqual(all)
		for (const item of sampled(waited)) expect(gate.open.some(open => open.node === item.node && item.path.startsWith(open.path) && open.target === item.target), `${item.code} ${item.path}`).toBe(true)
		claims.open()
		await claimsSettled(await requestClaims('x', gate.open), new Promise(() => {}))
		expect(await validateWith(index, claimGate('now'))).toEqual(waited)
	})

	it('says that each kind was not checked when it is over the limit', async () => {
		const { index, world } = await everyKind()
		const total = claimsIn(world).length
		limitTo(0)
		const claims = holdClaims({ open: true })
		const gate = claimGate('now')
		const skipped = (await validateWith(index, gate)).filter(item => item.message.includes('SPECDESK_CLAIM_LIMIT'))
		expect(claims.started).toEqual([])
		expect([gate.open.length, gate.counts.skipped]).toEqual([0, total])
		expect(skipped).toHaveLength(total)
		expect(new Set(skipped.map(item => item.code))).toEqual(new Set(['formula.sampling_incomplete', 'operation.choice_check_incomplete', 'anchor.sampling_incomplete', 'anchor.invariant_proof_incomplete', 'effect.conflict_check_incomplete', 'effect.value_check_incomplete', 'effect.result_check_incomplete', 'operation.selection_check_incomplete']))
	})

	it('compares with the target branch by the stable place of an anchor, not by its position', async () => {
		const { engine, ids } = await everyKind()
		const rule = ids['tmp:inv']!
		const onLamp = { lifecycleId: ids['tmp:lamp']!, state: 'on', kind: 'invariant', predicate: 'five' }
		const onOperation = { operationId: 'add', kind: 'invariant', outcome: 'done', predicate: 'five' }
		const rewrite = async (anchors: readonly JsonObject[]) => {
			await write(engine, [{ op: 'update', id: rule, data: { parent: ids['tmp:f']!, statement: '合計最多五。', anchors, expression: { predicates: { five: { predicate: { op: 'lte', args: [{ noun: 'total' }, { literal: { type: 'integer', value: '5' } }] } } } } } as unknown as JsonObject }], { [rule]: await revisionOf(engine, 'rule', rule) })
			return indexOf(engine)
		}
		const base = await rewrite([onLamp, onOperation])
		const result = await rewrite([onOperation, onLamp])
		const claims = holdClaims()
		const known = await requestClaims('x', claimsIn(indexWorld(result)).map(item => ({ world: indexWorld(result), subject: item.subject })))
		claims.release()
		await claimsSettled(known, new Promise(() => {}))
		// 結果這邊都算完了，目標分支那邊改過的還沒：錨點換了順序，還是同一筆，不能說是新的。
		const first = await checkMergeIndexes({ result, base })
		expect(first.contradictions).toEqual([])
		// `effect` 的比對也讀到錨在這個操作上的 Rule，所以它在兩邊也不同。等的是把反例拿到目標分支重放（D505），位置是結果上的。
		// 操作上有兩筆：兩個 `effect` 不一致，和合計加一之後超出範圍（D519）。
		expect(first.open.map(item => [item.subject.kind, item.node, item.path])).toEqual([['replay', ids['tmp:op'], '/outcomes/0'], ['replay', ids['tmp:op'], '/outcomes/0'], ['replay', rule, '/anchors/0']])
		claims.open()
		await claimsSettled(await requestClaims('y', first.open), new Promise(() => {}))
		expect(await checkMergeIndexes({ result, base })).toMatchObject({ contradictions: [], open: [] })
	})
})

describe('the order of the background and who still wants what (D499)', () => {
	it('checks what the change set changed first, then the rest, then the target branch', async () => {
		const base = await workspace({ kept: '0', changed: '0' })
		const head = await indexOf(await rewriteFormula(base, 'changed', '1'))
		const claims = holdClaims({ startsLater: true })
		await requestChangeSetClaims('c', head, base.index)
		const name = (job: ClaimJob) => `${reads('"changed"')(job) ? 'changed' : 'kept'}${reads('"value":"1"')(job) ? ' new' : ''}`
		expect(claims.started.map(name)).toEqual(['changed new', 'kept', 'changed'])
	})

	it('forgets an owner once its claims are done or stopped, also when it is released or replaced while they are being queued', async () => {
		const { claim } = await workspace({ a: '0', b: '0' })
		const claims = holdClaims()
		const first = requestClaims('x', [claim('a')])
		const second = requestClaims('x', [claim('b')])
		await Promise.all([first, second])
		// 後來的那一次算數。
		expect(claims.waiting().map(reads('"b"'))).toEqual([true])
		const late = requestClaims('y', [claim('a')])
		releaseClaims(owner => owner === 'y')
		await late
		expect(claimOwners()).toEqual(['x'])
		claims.release()
		await vi.waitFor(() => expect(claimOwners()).toEqual([]))
		await requestClaims('x', [claim('b')])
		expect(claimOwners()).toEqual([])
	})

	it('stops queueing the rest when the owner is released halfway', async () => {
		const { world } = await workspace(Object.fromEntries(Array.from({ length: 20 }, (_, at) => [`f${at}`, String(at % 9)])))
		const claims = holdClaims()
		// 每一步都讓出，所以看得到排到一半。
		let now = 0
		const clock = vi.spyOn(performance, 'now').mockImplementation(() => now += 20)
		try {
			const queueing = requestClaims('x', claimsIn(world).map(item => ({ world, subject: item.subject })))
			while (claims.started.length < 3) await new Promise(resolve => setImmediate(resolve))
			releaseClaims('x')
			await queueing
			expect(claims.started.length).toBeLessThan(10)
			expect(claims.waiting()).toEqual([])
		}
		finally { clock.mockRestore() }
	})

	it('lets other work run while it cuts and queues many claims', async () => {
		const { index } = await workspace(Object.fromEntries(Array.from({ length: 60 }, (_, at) => [`f${at}`, String(at % 9)])))
		holdClaims()
		// 每一步都當成做了很久：時鐘每看一次就前進，每一步之後都要讓出。
		let now = 0
		const clock = vi.spyOn(performance, 'now').mockImplementation(() => now += 20)
		const yields = vi.spyOn(globalThis, 'setImmediate')
		try {
			await requestChangeSetClaims('c', index, index)
			// 60 條 Rule：找缺的主張、排隊時每條各讓出一次以上。
			expect(yields.mock.calls.length).toBeGreaterThan(120)
		}
		finally {
			clock.mockRestore()
			yields.mockRestore()
		}
	})
})

describe('the limit on the number of claims (SPECDESK_CLAIM_LIMIT, D499)', () => {
	it('checks the first claims in the order of the IDs, whatever is asked first, and says that the others were not checked', async () => {
		const { index, world, claim, ruleOf } = await workspace({ a: '1', b: '1', c: '1' })
		limitTo(2)
		expect(claimsIn(world).map(item => item.holder)).toEqual([ruleOf('a'), ruleOf('b')])
		const claims = holdClaims({ open: true })
		const gate = claimGate('now')
		await validateWith(index, gate)
		expect(gate.counts.skipped).toBe(1)
		await claimsSettled(await requestClaims('x', gate.open), new Promise(() => {}))
		expect(claims.started).toHaveLength(2)
		const found = await validateWith(index, claimGate('now'))
		expect(contradictions(found)).toEqual([ruleOf('a'), ruleOf('b')])
		expect(found.filter(item => item.code === 'formula.sampling_incomplete')).toEqual([expect.objectContaining({ node: ruleOf('c'), level: 'advisory', kind: 'checkIncomplete', message: expect.stringContaining('SPECDESK_CLAIM_LIMIT') })])
		expect(await validateDerivedIndex(index)).toEqual(found)
		limitTo(3)
		expect(claimSkipped(world, claim('c').subject)).toBe(false)
		expect(contradictions(await validateDerivedIndex(index))).toEqual([ruleOf('a'), ruleOf('b'), ruleOf('c')])
	})

	it('does not call a contradiction new when the target branch did not check it, over the limit', async () => {
		const { index } = await workspace({ a: '1', b: '1' })
		limitTo(1)
		// 兩邊同樣的內容、同樣的上限：超過的在兩邊都是檢查沒有完成，不擋。
		const merged = await checkMergeIndexes({ result: index, base: index })
		expect(merged.contradictions).toEqual([])
		expect(merged.open).toEqual([])
	})
})

describe('claims with the same content are not the same claim (D526)', () => {
	const settle = async (open: Parameters<typeof requestClaims>[1]) => claimsSettled(await requestClaims('m', open), new Promise(() => {}))
	const rule = (alias: string, parent: string, most: string): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${alias}`, data: { parent, statement: alias, expression: { properties: { most: { holds: { op: 'lte', args: [{ noun: 'count' }, { literal: { type: 'integer', value: most } }] } } } } } }) as SemanticOperation
	/** 每條 Rule 一個性質：數量（0 到 9）最多多少；再加一條和 `of` 相同的。 */
	async function copied(rules: Readonly<Record<string, string>>, of: string) {
		const { engine } = await expressionWorkspace(cleanup)
		const { aliases } = await write(engine, [
			{ op: 'create', kind: 'noun', data: { key: 'count', title: '數量', definition: '數量。', type: { type: 'integer', min: '0', max: '9' } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			...Object.entries(rules).map(([alias, most]) => rule(alias, 'tmp:f', most)),
		])
		const base = await indexOf(engine)
		const { aliases: added } = await write(engine, [rule('copy', aliases['tmp:f']!, rules[of]!)])
		return { base, result: await indexOf(engine), copy: added['tmp:copy']!, ruleOf: (alias: string) => aliases[`tmp:${alias}`]! }
	}
	const broken = (list: readonly ValidationDiagnostic[]) => list.filter(item => item.code === 'property.counterexample').map(item => item.node)

	it('makes the merge wait for a copied Rule, and blocks its contradiction', async () => {
		for (const known of [false, true]) {
			useSlicedClaims()
			const { base, result, copy, ruleOf } = await copied({ one: '5', other: '9' }, 'one')
			if (known) await validateWith(result, claimGate('wait'))
			const first = await checkMergeIndexes({ result, base })
			// 目標分支上本來就有的那一條不用等。
			expect(first.open.map(item => item.node)).toEqual(known ? [] : [copy])
			await settle(first.open)
			const done = await checkMergeIndexes({ result, base })
			expect([broken(done.contradictions), done.open]).toEqual([[copy], []])
			expect(broken(done.diagnostics).sort()).toEqual([ruleOf('one'), copy].sort())
		}
	})

	it('makes the merge wait for a copied operation whose pick is impossible, and blocks its contradiction (D524)', async () => {
		const operation = (key: string) => ({ key, title: '挑', outcomes: [{ key: 'done', code: 'DONE', title: '好了', kind: 'success', choices: ['picked'] }] })
		const above = (parent: string, key: string, name: string) => ({ parent, statement: '比數量大。', anchors: [{ operationId: key, kind: 'choice', outcome: 'done', predicate: name }], expression: { predicates: { [name]: { predicate: { op: 'gt', args: [{ noun: 'picked' }, { noun: 'count' }] } } } } })
		const create = (kind: 'operation' | 'rule', alias: string, data: unknown) => ({ op: 'create', kind, alias, data }) as SemanticOperation
		const { engine } = await expressionWorkspace(cleanup)
		const { aliases } = await write(engine, [
			...['count', 'picked'].map(key => ({ op: 'create', kind: 'noun', data: { key, title: key, definition: key, type: { type: 'integer', min: '0', max: '9' } } }) as SemanticOperation),
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			create('operation', 'tmp:op', operation('pick')), create('rule', 'tmp:above', above('tmp:f', 'pick', 'above')),
		])
		const [first, limit, feature] = [aliases['tmp:op']!, aliases['tmp:above']!, aliases['tmp:f']!]
		const base = await indexOf(engine)
		// 原本的改名，再照原本的名稱寫一份：複本讀到的內容和目標分支上的那一個完全相同（操作的名稱也在內容裡）。
		await write(engine, [{ op: 'update', id: first, data: operation('old') as unknown as JsonObject }, { op: 'update', id: limit, data: above(feature, first, 'oldAbove') as unknown as JsonObject }], { [first]: await revisionOf(engine, 'operation', first), [limit]: await revisionOf(engine, 'rule', limit) })
		const { aliases: added } = await write(engine, [create('operation', 'tmp:op', operation('pick')), create('rule', 'tmp:above', above(feature, 'tmp:op', 'above'))])
		const [result, copy] = [await indexOf(engine), added['tmp:op']!]
		const keyOf = (index: DerivedIndex, node: string) => claimStatus(indexWorld(index), claimsIn(indexWorld(index)).find(item => item.subject.kind === 'choice' && item.holder === node)!.subject)!.key
		expect(keyOf(result, copy)).toBe(keyOf(base, first))
		const asked = await checkMergeIndexes({ result, base })
		expect(asked.contradictions).toEqual([])
		expect(asked.open.filter(item => item.subject.kind === 'choice').map(item => item.node)).toEqual([first, copy])
		await settle(asked.open)
		let done = await checkMergeIndexes({ result, base })
		// 原本就有的那一個拿到目標分支重放。
		await settle(done.open)
		done = await checkMergeIndexes({ result, base })
		expect([done.open, done.contradictions.map(item => [item.code, item.node])]).toEqual([[], [['operation.choice_impossible', copy]]])
	})

	it('does not wait for any kind of claim the merge does not touch', async () => {
		const { engine, index: base } = await everyKind()
		await write(engine, [{ op: 'create', kind: 'feature', data: { title: '別的', summary: '別的。' } }])
		holdClaims()
		const result = await indexOf(engine)
		expect((await checkMergeIndexes({ result, base })).open).toEqual([])
		expect((await (await writtenChecks(base, result, new Set())).view([])).total).toBe(0)
	})

	it('checks the copy before what the change set did not change', async () => {
		const { base, result } = await copied({ first: '9', one: '5' }, 'one')
		const claims = holdClaims({ startsLater: true })
		await requestChangeSetClaims('c', result, base)
		expect(claims.started.map(reads('"value":"5"'))).toEqual([true, false])
	})

	it('counts a claim that was not there before the write as affected', async () => {
		const { base, result, copy } = await copied({ one: '5' }, 'one')
		holdClaims()
		// 不靠「寫到的資源」認出來。
		expect((await (await writtenChecks(base, result, new Set())).view([])).open.map(item => item.node)).toEqual([copy])
	})

	it('names every claim that has no result, not one of those with the same content', async () => {
		const { result, copy, ruleOf } = await copied({ one: '5' }, 'one')
		holdClaims({ open: true, dies: () => true })
		const waited = await whenChecked('w', async (gate, optional) => {
			await validateWith(result, gate)
			await validateWith(result, optional)
		})
		expect(waited.state === 'unavailable' && waited.claims.map(item => item.node).sort()).toEqual([ruleOf('one'), copy].sort())
	})
})
