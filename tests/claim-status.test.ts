import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { validateDerivedIndex, validateWith } from '../src/platform/derived-index/validate'
import { setCheckLimits } from '../src/platform/semantic/check-limits'
import { claimGate, claimsIn, claimSkipped } from '../src/platform/semantic/claim-plan'
import { claimsSettled, claimStatus, releaseClaims, requestClaims, runClaim } from '../src/platform/semantic/claim-runner'
import type { ClaimSubject } from '../src/platform/semantic/claim-slice'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { checkMergeIndexes } from '../src/platform/derived-index/merge-check'
import { holdClaims, reads } from './support/claims'
import { expressionWorkspace, indexOf, useSlicedClaims, write } from './support/expressions'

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
	return { index, world, claim, ruleOf: (key: string) => aliases[`tmp:${key}`]! }
}
const limitTo = (claims: number) => setCheckLimits({ lifecycleWork: 4_000_000, proofCases: 4096, claims })
const contradictions = (list: readonly Readonly<{ code: string; node?: string }>[]) => list.filter(item => item.code === 'formula.result_out_of_range').map(item => item.node)

describe('claims asked for in the background (D499)', () => {
	it('tells queued, running and done apart, and starts each claim once, in the order it was asked for', async () => {
		const { claim } = await workspace({ a: '0', b: '0' })
		const status = (key: string) => claimStatus(claim(key).world, claim(key).subject)!.status.state
		const claims = holdClaims({ startsLater: true })
		expect([status('a'), status('b')]).toEqual(['idle', 'idle'])
		const keys = requestClaims('x', [claim('b'), claim('a')])
		requestClaims('y', [claim('a')])
		expect([status('a'), status('b')]).toEqual(['queued', 'queued'])
		expect(claims.started.map(job => job.key)).toEqual(keys)
		claims.release(reads('"b"'))
		await claimsSettled([keys[0]!], new Promise(() => {}))
		expect([status('a'), status('b')]).toEqual(['queued', 'done'])
		const running = holdClaims()
		requestClaims('x', [claim('a')])
		expect(status('a')).toBe('running')
		running.open()
	})

	it('stops what no owner wants and nobody waits for, and nothing else', async () => {
		const { claim } = await workspace({ a: '0', b: '0', c: '0' })
		const claims = holdClaims()
		requestClaims('x', [claim('a'), claim('b'), claim('c')])
		requestClaims('y', [claim('b')])
		const waited = runClaim(claim('c').world, claim('c').subject, () => undefined)
		requestClaims('x', [])
		expect(claims.aborted.map(reads('"a"'))).toEqual([true])
		releaseClaims('y')
		expect(claims.aborted).toHaveLength(2)
		// 有人在等的照樣算完；停掉的不是失敗，再要一次就重新算。
		claims.open()
		await waited
		expect(claimStatus(claim('a').world, claim('a').subject)!.status.state).toBe('idle')
		await claimsSettled(requestClaims('x', [claim('a')]), new Promise(() => {}))
		expect(claimStatus(claim('a').world, claim('a').subject)!.status.state).toBe('done')
	})

	it('remembers that a claim had no result, and tries it again only when asked to', async () => {
		const { claim } = await workspace({ a: '0' })
		const claims = holdClaims({ open: true, dies: () => true })
		const forever = new Promise(() => {})
		await claimsSettled(requestClaims('x', [claim('a')]), forever)
		expect(claimStatus(claim('a').world, claim('a').subject)!.status).toEqual({ state: 'unavailable', reason: 'the check worker stopped' })
		await claimsSettled(requestClaims('x', [claim('a')]), forever)
		expect(claims.started).toHaveLength(1)
		await claimsSettled(requestClaims('x', [claim('a')], { retry: true }), forever)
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
		const keys = requestClaims('x', gate.open)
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

describe('the limit on the number of claims (SPECDESK_CLAIM_LIMIT, D499)', () => {
	it('checks the first claims in the order of the IDs, whatever is asked first, and says that the others were not checked', async () => {
		const { index, world, claim, ruleOf } = await workspace({ a: '1', b: '1', c: '1' })
		limitTo(2)
		expect(claimsIn(world).map(item => item.holder)).toEqual([ruleOf('a'), ruleOf('b')])
		const claims = holdClaims({ open: true })
		const gate = claimGate('now')
		await validateWith(index, gate)
		expect(gate.counts.skipped).toBe(1)
		await claimsSettled(requestClaims('x', gate.open), new Promise(() => {}))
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
