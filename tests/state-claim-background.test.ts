import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { readForValidation } from '../src/platform/derived-index/focused'
import { buildDerivedIndex, type DerivedIndex, type WorkspaceIndexConfig } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { claimDiagnostics, validateDerivedIndex, validateWith } from '../src/platform/derived-index/validate'
import { setCheckLimits } from '../src/platform/semantic/check-limits'
import { claimInSlice } from '../src/platform/semantic/claim-job'
import { claimGate, claimsIn, type OpenClaim } from '../src/platform/semantic/claim-plan'
import { claimsSettled, requestClaims, runClaim, setClaimExecutor } from '../src/platform/semantic/claim-runner'
import type { AskedSubject } from '../src/platform/semantic/claim-slice'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { readStateClaim, type StateClaimSubject } from '../src/platform/semantic/state-claim'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { useSlicedClaims } from './support/expressions'
import { does, n, number, plus } from './support/state-claim'
import { claimsWorkspace, CLAIMS_WORKSPACE_INDEX, cmp, FEATURE, int, type Json, rule, stateIndex, type StateSpace } from './support/state-model'

// 狀態模型的主張接到背景檢查（D499，計畫 4a (3)），但是還沒有開放（17 §9.1）。驗收：
// (B1) 沒有開關時什麼都不變：檔案裡寫了 `claims` 也不列、不算，診斷和多寫這幾條之前相同。
// (B2) 開關打開時，還沒有結果的列給背景算，算完就有結果；不產生診斷，要等結果的驗證也不等它。
// (B3) 只看幾個資源的驗證不問：它的索引只有一部分的規格。
// (B4) 有 A、B 級的錯時照 17 §5.4：牽連到的是 `spec_invalid`，無關的不影響。

const cleanup: string[] = []
afterEach(async () => {
	useSlicedClaims()
	setCheckLimits(undefined)
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

/** 記下算了哪些。 */
function counted(): AskedSubject[] {
	const asked: AskedSubject[] = []
	setClaimExecutor(async (job) => {
		asked.push(job.subject)
		return structuredClone(await claimInSlice(structuredClone(job)))
	})
	return asked
}
const SPEC = [FEATURE, number('a', 0), number('b', 0), ...does('add', { a: plus('a', 1) }), ...does('bump', { b: plus('b', 1) }), rule('tmp:small', { expression: { predicates: { small: { predicate: cmp('lte', n('a'), int(3)) } } } })]
const CLAIMS: Json = { one: { kind: 'invariant', assert: { predicate: 'small' } }, two: { kind: 'invariant', assert: cmp('lte', n('b'), int(3)) } }
const workspace = () => claimsWorkspace(cleanup, [...SPEC, rule('tmp:claims', { expression: { claims: CLAIMS } })])
type Change = (resource: Readonly<{ id: string; data: Json }>) => Json
/** 繞過服務改了檔案之後的索引。 */
async function changedIndex(space: StateSpace, config: WorkspaceIndexConfig, change: Change): Promise<DerivedIndex> {
	const snapshot = engineSnapshot(space.engine)
	const files = new Map((await stateIndex(space)).resources.map(item => [item.file, item]))
	const read = async (paths: readonly string[]) => new Map([...await snapshot.read(paths)].map(([path, bytes]) => [path, files.has(path) ? Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(bytes).toString()) as Json, ...change(files.get(path)!) })) : bytes]))
	return space.engine.withReadLock(() => buildDerivedIndex({ ...snapshot, read }, config))
}
const productIndex = (space: StateSpace, change: Change = ({ data }) => data) => changedIndex(space, PRODUCT_WORKSPACE_INDEX, change)
const states = (open: readonly OpenClaim[]) => open.filter(item => item.subject.kind === 'stateClaim')
async function looked(index: DerivedIndex) {
	const gate = claimGate('now')
	const found = await claimDiagnostics(index, gate)
	return { gate, found, open: states(gate.open) }
}

describe('沒有開關時（B1）', () => {
	it('不列、不算，也不為它看規格的錯', async () => {
		const space = await workspace()
		const asked = counted()
		const index = await productIndex(space)
		const gate = claimGate('now')
		await validateWith(index, gate)
		expect(gate.open.length).toBeGreaterThan(0)
		expect(states(gate.open)).toEqual([])
		expect(gate.seen.filter(item => item.subject.kind === 'stateClaim')).toEqual([])
		expect(claimsIn(indexWorld(index)).filter(item => item.subject.kind === 'stateClaim')).toEqual([])
		await validateDerivedIndex(index)
		expect(asked.filter(item => item.kind === 'stateClaim')).toEqual([])
		expect(asked.length).toBeGreaterThan(0)
	})

	it('檔案裡的 `claims` 只多一筆還沒有開放的錯', async () => {
		const space = await workspace()
		const found = await validateDerivedIndex(await productIndex(space))
		const without = await validateDerivedIndex(await productIndex(space, ({ id, data }) => id === space.ids['tmp:claims'] ? { ...data, expression: undefined } : data))
		const extra = found.filter(item => !without.some(other => JSON.stringify(other) === JSON.stringify(item)))
		expect(extra.filter(item => item.level === 'error').map(item => [item.code, item.file?.includes(space.ids['tmp:claims']!), item.path])).toEqual([['semantic.not_supported_yet', true, '/expression/claims']])
	})
})

describe('開關打開時', () => {
	it('還沒有結果的列給背景，算完就有；不產生診斷（B2）', async () => {
		const space = await workspace()
		const index = await stateIndex(space)
		const asked = counted()
		const { gate, found, open } = await looked(index)
		expect(open.map(item => [item.node, item.path.split('/').slice(1, 3).join('/'), item.status.state])).toEqual([1, 2].map(() => [space.ids['tmp:claims'], 'expression/claims', 'idle']))
		await claimsSettled(await requestClaims('test', gate.open), new Promise(() => {}))
		const after = await looked(index)
		expect(after.open).toEqual([])
		expect(after.gate.seen.filter(item => item.subject.kind === 'stateClaim')).toHaveLength(2)
		expect(after.found.filter(item => item.path.startsWith('/expression/claims'))).toEqual([])
		expect(found.filter(item => item.path.startsWith('/expression/claims'))).toEqual([])
		// 結果拿得到，不再算一次。
		const count = asked.length
		const answer = readStateClaim(await runClaim(indexWorld(index), open[0]!.subject))
		expect(answer.status).toBe('undecided')
		expect(asked).toHaveLength(count)
	})

	it('要等結果的驗證不等它（B2）', async () => {
		const index = await stateIndex(await workspace())
		const asked = counted()
		await validateDerivedIndex(index)
		expect(asked.filter(item => item.kind === 'stateClaim')).toEqual([])
	})

	it('數量的上限：排在最後面，有沒有錯都照同一條算（B2）', async () => {
		const index = await stateIndex(await workspace())
		const all = claimsIn(indexWorld(index))
		expect(all.slice(-2).map(item => item.subject.kind)).toEqual(['stateClaim', 'stateClaim'])
		setCheckLimits({ lifecycleWork: 4_000_000, proofCases: 4096, claims: all.length - 1 })
		const gate = claimGate('now')
		const [first, second] = all.slice(-2).map(item => item.subject as StateClaimSubject)
		const place = { node: '', path: '' }
		expect(gate.look(indexWorld(index), { ...first!, invalid: ['x'] }, place)).toBe('pending')
		expect(gate.look(indexWorld(index), { ...second!, invalid: ['x'] }, place)).toBe('skipped')
	})

	it('只看幾個資源的驗證不問（B3）', async () => {
		const space = await workspace()
		const file = (await stateIndex(space)).resources.find(item => item.id === space.ids['tmp:claims'])!.file
		const asked = counted()
		const gate = claimGate('now')
		await (await space.engine.withReadLock(() => readForValidation(engineSnapshot(space.engine), CLAIMS_WORKSPACE_INDEX, [file]))).validate(gate)
		expect(states(gate.open)).toEqual([])
		expect(asked.filter(item => item.kind === 'stateClaim')).toEqual([])
	})
})

describe('規格有錯時（B4）', () => {
	/** 每一條主張的 `spec_invalid` 指到哪裡。 */
	async function invalid(edit: (space: StateSpace) => Change): Promise<Readonly<Record<string, readonly string[]>>> {
		const space = await workspace()
		const built = await stateIndex(space)
		const index = await changedIndex(space, CLAIMS_WORKSPACE_INDEX, edit(space))
		const names = new Map(Object.entries(space.ids).map(([alias, id]) => [id, alias.slice(4)]))
		const { open } = await looked(index)
		const keys = new Map(Object.entries((built.resources.find(item => item.id === space.ids['tmp:claims'])!.data.expression as { claims: Record<string, { key: string }> }).claims).map(([id, { key }]) => [id, key]))
		return Object.fromEntries(await Promise.all(open.map(async ({ subject }) => {
			const answer = readStateClaim(await runClaim(indexWorld(index), subject))
			return [keys.get((subject as StateClaimSubject).claim)!, answer.status !== 'undecided' ? [] : answer.reasons.flatMap(({ code, noun, rule: by }) => code === 'spec_invalid' ? [names.get((noun ?? by)!) ?? 'element'] : []).sort()]
		})))
	}
	const replace = (alias: string, from: string, to: string) => (space: StateSpace) => ({ id, data }: Readonly<{ id: string; data: Json }>): Json => {
		if (id !== space.ids[alias]) return data
		const text = JSON.stringify(data)
		if (!text.includes(from)) throw new Error(`沒有 ${from}：${text}`)
		return JSON.parse(text.replace(from, to)) as Json
	}

	it('沒有錯', async () => expect(await invalid(() => ({ data }) => data)).toEqual({ one: [], two: [] }))
	it('主張讀的 Predicate 有錯', async () => expect(await invalid(replace('tmp:small', '"op":"lte"', '"op":"contains"'))).toEqual({ one: expect.arrayContaining(['element']), two: [] }))
	it('名詞有錯', async () => expect(await invalid(replace('tmp:b', '"initial":"0"', '"initial":"x"'))).toEqual({ one: [], two: expect.arrayContaining(['b']) }))
	it('主張自己有錯，別條不影響', async () => expect(await invalid(replace('tmp:claims', '"op":"lte"', '"op":"contains"'))).toEqual({ one: [], two: expect.arrayContaining(['claims']) }))
	it('錨在操作上的 Rule 錯到讀不出來，也標到操作', async () => {
		const found = await invalid((space) => ({ data }) => Array.isArray(data.anchors) && JSON.stringify(data).includes(space.ids['tmp:add']!) ? { ...data, expression: 3 } : data)
		expect(found).toEqual({ one: expect.arrayContaining(['add']), two: [] })
	})
})
