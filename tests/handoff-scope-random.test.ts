import { createHash } from 'node:crypto'

import { afterEach, describe, expect, it } from 'vitest'

import { buildDerivedIndex, clearDerivedIndexCache, type DerivedIndex } from '../src/platform/derived-index/index'
import type { WorkspaceSnapshot } from '../src/platform/derived-index/snapshot'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import { buildHandoffContext, handoffContentReader } from '../src/platform/handoff/context'
import { HandoffScopeError } from '../src/platform/handoff/expansion'
import { knownContradictionsIn } from '../src/platform/handoff/waivers'
import { setCheckLimits } from '../src/platform/semantic/check-limits'
import { claimGate, type ClaimGate } from '../src/platform/semantic/claim-plan'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { whenChecked } from '../src/server/projects/claim-wait'
import { holdClaims } from './support/claims'
import { useSlicedClaims } from './support/expressions'
import { generate, mutate, rng, type R } from './support/random-spec'

// 隨機對照（D499，組 0a-2b）：交接只看範圍內的主張，等到它們都有結果時，內容、證據、`readiness` 和 `preExisting` 要和全部算完時相同；範圍內的矛盾一個都不能少。
// `HANDOFF_SCOPE_SEEDS` 調大種子的數量。
const SEEDS = Number(process.env.HANDOFF_SCOPE_SEEDS ?? 4)

afterEach(() => {
	useSlicedClaims()
	setCheckLimits(undefined)
	clearDerivedIndexCache()
})

function snapshot(resources: readonly R[]): WorkspaceSnapshot {
	const files = new Map(resources.map(item => [item.file, Buffer.from(JSON.stringify({ id: item.id, ...(item.deleted ? { deleted: true } : {}), ...item.data }))]))
	const names = [...files.keys()].sort()
	return {
		list: async (directory: string) => names.filter(name => name.startsWith(`${directory}/`)).map(path => ({ path, regular: true, size: files.get(path)!.length, stamp: createHash('sha1').update(files.get(path)!).digest('hex') })),
		read: async (paths: readonly string[]) => new Map(paths.flatMap(path => files.has(path) ? [[path, files.get(path)!] as const] : [])),
		digests: async () => new Map(),
	} as never
}

async function handoff(index: DerivedIndex, base: DerivedIndex, scope: string, gate: ClaimGate, baseGate: ClaimGate) {
	const context = await buildHandoffContext({ index, policy: PRODUCT_IMPACT_POLICY, source: { changeSetId: 'c' }, scope, gitCommit: 'x', threads: async () => [], base: { commit: 'b', index: base }, gate, baseGate })
	const read = handoffContentReader(index, undefined, gate)
	const contents: unknown[] = []
	for (const item of [...context.items, ...context.definitions, ...context.lifecycles]) contents.push([item.ref, await read(item.ref)])
	return { context, contents }
}

describe('handoffs of random specs (D499)', () => {
	it.each(Array.from({ length: SEEDS }, (_, seed) => seed))('gives the same with only the claims in the scope checked as with all of them (seed %i)', async (seed) => {
		setCheckLimits({ lifecycleWork: 200_000, proofCases: 16, claims: 20_000 })
		const random = rng(seed)
		const before = generate(random)
		const after = mutate(random, mutate(random, before).ws).ws
		const read = async () => {
			clearDerivedIndexCache()
			return { head: await buildDerivedIndex(snapshot(after), PRODUCT_WORKSPACE_INDEX), base: await buildDerivedIndex(snapshot(before), PRODUCT_WORKSPACE_INDEX) }
		}
		const all = await read()
		useSlicedClaims()
		const contradictions = knownContradictionsIn(await validateDerivedIndex(all.head))
		await validateDerivedIndex(all.base)
		for (const scope of after.filter(item => ['feature', 'scenario', 'lifecycle'].includes(item.kind))) {
			let expected: Awaited<ReturnType<typeof handoff>>
			useSlicedClaims()
			try { expected = await handoff(all.head, all.base, scope.id, claimGate('wait'), claimGate('wait')) }
			catch (error) {
				if (error instanceof HandoffScopeError) continue
				throw error
			}
			holdClaims({ open: true })
			const only = await read()
			const found = await whenChecked(`scope:${scope.id}`, (gate, baseGate) => handoff(only.head, only.base, scope.id, gate, baseGate), 100_000)
			expect(found).toEqual({ state: 'complete', value: expected })
			// 範圍內的 Rule 上整份驗證找到的矛盾都在 `readiness` 裡。
			const rules = new Set(expected.context.items.filter(item => item.kind === 'rule').map(item => item.ref))
			const listed = new Set([...expected.context.readiness.blocking, ...expected.context.readiness.advisory].map(item => `${item.finding.code} ${item.finding.node} ${item.finding.path}`))
			expect(contradictions.filter(item => rules.has(item.node) && !listed.has(`${item.code} ${item.node} ${item.path}`))).toEqual([])
		}
	}, 120_000)
})
