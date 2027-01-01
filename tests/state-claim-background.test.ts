import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { MCP_TOOLS } from '../src/mcp/tools'
import { readForValidation } from '../src/platform/derived-index/focused'
import { buildDerivedIndex, type DerivedIndex, type WorkspaceIndexConfig } from '../src/platform/derived-index/index'
import { checkedNow, compareForMerge } from '../src/platform/derived-index/merge-check'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { claimDiagnostics, validateDerivedIndex, validateWith } from '../src/platform/derived-index/validate'
import { setCheckLimits } from '../src/platform/semantic/check-limits'
import { claimInSlice } from '../src/platform/semantic/claim-job'
import { claimGate, claimsIn, type OpenClaim } from '../src/platform/semantic/claim-plan'
import { claimMayDiffer, claimsSettled, requestClaims, runClaim, setClaimExecutor } from '../src/platform/semantic/claim-runner'
import type { AskedSubject } from '../src/platform/semantic/claim-slice'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { readStateClaim, type StateClaimSubject, stoppedStateClaim } from '../src/platform/semantic/state-claim'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { createWorkspaceValidationService, writtenChecks } from '../src/server/projects/workspace-validation'
import { validateQuerySchema } from '../src/server/semantic-http'
import { useSlicedClaims } from './support/expressions'
import { does, n, number, plus } from './support/state-claim'
import { claimsWorkspace, CLAIMS_WORKSPACE_INDEX, cmp, FEATURE, int, type Json, rule, stateIndex, type StateSpace } from './support/state-model'

// 狀態模型的主張接到背景檢查（D499，計畫 4a (3)），但是還沒有開放（17 §9.1）。驗收：
// (B1) 沒有開關時什麼都不變：檔案裡寫了 `claims` 也不列、不算，診斷和多寫這幾條之前相同。
// (B2) 開關打開時，還沒有結果的列給背景算，算完就有結果；要等結果的驗證會等它。診斷在 `state-claim-findings.test.ts`。
// (B3) 只看幾個資源的驗證不問：它的索引只有一部分的規格。
// (B4) 有 A、B 級的錯時照 17 §5.4：牽連到的是 `spec_invalid`，無關的不影響；看不出有沒有關的當成有關（D591）。
// (B5) 比對兩份內容時，沒有改到的狀態主張認得出來，不用等它；規格的錯改變了問題時也認得出來。
// (B6) 用完 CPU 時間的結果隨機器快慢不同：等結果時最多自動再算一次，再多要有人要求；再算的時候舊的結果照樣在。

vi.setConfig({ testTimeout: 60_000 })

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
/** 繞過服務改了檔案之後的索引；`files` 是多出來的、或整份換掉的檔案，`null` 是拿掉。 */
async function changedIndex(space: StateSpace, config: WorkspaceIndexConfig, change: Change, replaced: Readonly<Record<string, string | null>> = {}): Promise<DerivedIndex> {
	const original = engineSnapshot(space.engine)
	const given = new Map(Object.entries(replaced))
	const snapshot: typeof original = {
		...original,
		list: async directory => [...(await original.list(directory)).filter(({ path }) => !given.has(path)), ...[...given].flatMap(([path, text]) => text !== null && path.startsWith(`${directory}/`) ? [{ path, regular: true, size: text.length }] : [])],
		read: async paths => new Map([...await original.read(paths.filter(path => !given.has(path))), ...paths.flatMap((path): [string, Buffer][] => typeof given.get(path) === 'string' ? [[path, Buffer.from(given.get(path)!)]] : [])]),
	}
	const files = new Map((await stateIndex(space)).resources.map(item => [item.file, item]))
	const read = async (paths: readonly string[]) => new Map([...await snapshot.read(paths)].map(([path, bytes]) => [path, files.has(path) && !given.has(path) ? Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(bytes).toString()) as Json, ...change(files.get(path)!) })) : bytes]))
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
	it('還沒有結果的列給背景，算完就有診斷（B2）', async () => {
		const space = await workspace()
		const index = await stateIndex(space)
		const asked = counted()
		const { gate, found, open } = await looked(index)
		expect(open.map(item => [item.node, item.path.split('/').slice(1, 3).join('/'), item.status.state])).toEqual([1, 2].map(() => [space.ids['tmp:claims'], 'expression/claims', 'idle']))
		await claimsSettled(await requestClaims('test', gate.open), new Promise(() => {}))
		const after = await looked(index)
		expect(after.open).toEqual([])
		expect(after.gate.seen.filter(item => item.subject.kind === 'stateClaim')).toHaveLength(2)
		expect(after.found.filter(item => item.path.startsWith('/expression/claims')).map(item => item.code)).toEqual(['claim.check_incomplete', 'claim.check_incomplete'])
		expect(found.filter(item => item.path.startsWith('/expression/claims'))).toEqual([])
		// 結果拿得到，不再算一次。
		const count = asked.length
		const answer = readStateClaim(await runClaim(indexWorld(index), open[0]!.subject))
		expect(answer.status).toBe('undecided')
		expect(asked).toHaveLength(count)
	})

	it('要等結果的驗證也算它（B2）', async () => {
		const index = await stateIndex(await workspace())
		const asked = counted()
		await validateDerivedIndex(index)
		expect(asked.filter(item => item.kind === 'stateClaim')).toHaveLength(2)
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
	async function invalid(edit: (space: StateSpace) => Change, files: (fileOf: (alias: string) => string, textOf: (alias: string) => string) => Readonly<Record<string, string | null>> = () => ({})): Promise<Readonly<Record<string, readonly string[]>>> {
		// 內容相同的已經有結果，不會再列出來。
		useSlicedClaims()
		const space = await workspace()
		const built = await stateIndex(space)
		const resourceOf = (alias: string) => built.resources.find(item => item.id === space.ids[alias])!
		const index = await changedIndex(space, CLAIMS_WORKSPACE_INDEX, edit(space), files(alias => resourceOf(alias).file, alias => JSON.stringify({ id: resourceOf(alias).id, ...resourceOf(alias).data })))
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

	const same: Parameters<typeof invalid>[0] = () => ({ data }) => data
	const both = { one: expect.arrayContaining(['claims']), two: expect.arrayContaining(['claims']) }
	it('檔案在、但是沒有讀進來的，每一條都有關', async () => {
		for (const alias of ['tmp:f', 'tmp:bumpEffect', 'tmp:b', 'tmp:bump']) expect(await invalid(same, fileOf => ({ [fileOf(alias)]: '{' })), alias).toEqual(both)
		// 放在資料夾外面、子資料夾裡，或檔名不對。
		for (const path of ['semantic/rule.json', 'semantic/rules/more/rule.json', 'semantic/scenarios/more/rule.json', 'semantic/rules/README.md']) expect(await invalid(same, () => ({ [path]: '{}' })), path).toEqual(both)
		expect(await invalid(same, () => ({ 'assets/rule.json': '{}' }))).toEqual({ one: [], two: [] })
		// 讀不懂的範例不是規格。
		expect(await invalid(same, () => ({ 'semantic/scenarios/01900000-0000-7000-8000-00000000dead.json': '{' }))).toEqual({ one: [], two: [] })
	})

	it('Rule、操作放在別種的資料夾裡，每一條都有關', async () => {
		for (const [alias, to] of [['tmp:bumpEffect', 'scenarios'], ['tmp:bumpEffect', 'nouns'], ['tmp:bump', 'scenarios']] as const)
			expect(await invalid(same, (fileOf, textOf) => ({ [fileOf(alias)]: null, [fileOf(alias).replace(/\/[a-z]+\//u, `/${to}/`)]: textOf(alias) })), `${alias} ${to}`).toEqual(both)
	})

	it('Rule 讀不出錨在哪裡、操作讀不出碰到什麼，每一條都有關；已刪除的不影響', async () => {
		const edited = (alias: string, edit: (data: Json) => Json, more: Json = {}) => invalid(space => ({ id, data }) => id === space.ids[alias] ? { ...data, ...edit(data), ...more } : data)
		const outcomes = (edit: (outcome: Json) => Json) => (data: Json) => ({ outcomes: (data.outcomes as readonly Json[]).map(edit) })
		for (const anchors of [3, [], [3], [{ kind: 'effect' }], [{ operationId: 'x', kind: 'effect' }], [{ operationId: '01900000-0000-7000-8000-00000000dead', kind: 'effect' }]]) {
			expect(await edited('tmp:addEffect', () => ({ anchors })), JSON.stringify(anchors)).toEqual(both)
			expect(await edited('tmp:addEffect', () => ({ anchors }), { deleted: true }), JSON.stringify(anchors)).toEqual({ one: [], two: [] })
		}
		expect(await edited('tmp:add', outcomes(outcome => ({ ...outcome, events: [] })))).toEqual(both)
		expect(await edited('tmp:add', outcomes(outcome => ({ ...outcome, creates: 3 })))).toEqual(both)
		expect(await edited('tmp:add', () => ({ outcomes: 3 }))).toEqual(both)
		// 讀得出來的只影響走得到它的。
		expect(await edited('tmp:add', outcomes(outcome => ({ ...outcome, kind: 'x' })))).toEqual({ one: expect.arrayContaining(['add']), two: [] })
	})

	it('切片拿掉的欄位的錯不算', async () => {
		const missing = '01900000-0000-7000-8000-00000000dead'
		for (const [alias, fields] of [['tmp:small', { derivedFrom: [{ id: missing }] }], ['tmp:small', { constrains: [missing] }], ['tmp:small', { statement: 3 }], ['tmp:a', { definition: 3 }], ['tmp:add', { title: 3 }]] as const)
			expect(await invalid(space => ({ id, data }) => id === space.ids[alias] ? { ...data, ...fields } : data), `${alias} ${JSON.stringify(fields)}`).toEqual({ one: [], two: [] })
	})
})

describe('改到了哪些（B5）', () => {
	/** 從 `from` 改成 `to`，要等的狀態主張。 */
	async function affected(from: (space: StateSpace) => Change, to: (space: StateSpace) => Change): Promise<readonly string[]> {
		const space = await workspace()
		setClaimExecutor(() => new Promise(() => {}))
		const [before, after] = await Promise.all([from, to].map(edit => changedIndex(space, CLAIMS_WORKSPACE_INDEX, edit(space))))
		const claims = (after!.resources.find(item => item.id === space.ids['tmp:claims'])!.data.expression as { claims: Record<string, { key: string }> }).claims
		const { open } = await compareForMerge(await checkedNow(after!), await checkedNow(before!))
		return states(open).map(({ subject }) => claims[(subject as StateClaimSubject).claim]!.key).sort()
	}
	const edit = (alias: string, fields: Json) => (space: StateSpace): Change => ({ id, data }) => id === space.ids[alias] ? { ...data, ...fields } : data
	const nothing = edit('tmp:a', {})
	const wrong = edit('tmp:b', { initial: 'x' })

	it('內容和錯都相同的不用等，改到的要等', async () => {
		expect(await affected(nothing, nothing)).toEqual([])
		expect(await affected(wrong, wrong)).toEqual([])
		expect(await affected(nothing, edit('tmp:a', { definition: '別的說明' }))).toEqual([])
		expect(await affected(nothing, edit('tmp:b', { initial: '1' }))).toEqual(['one', 'two'])
	})

	it('內容沒有改、規格的錯不同時也要等', async () => {
		// 讀不懂的檔案不在切出來的內容裡。
		const space = await workspace()
		setClaimExecutor(() => new Promise(() => {}))
		const same: Change = ({ data }) => data
		const clean = await changedIndex(space, CLAIMS_WORKSPACE_INDEX, same)
		const extra = await changedIndex(space, CLAIMS_WORKSPACE_INDEX, same, { 'semantic/rules/01900000-0000-7000-8000-00000000dead.json': '{' })
		const keys = async (after: DerivedIndex, before: DerivedIndex) => states((await compareForMerge(await checkedNow(after), await checkedNow(before))).open).length
		expect([await keys(extra, clean), await keys(clean, extra), await keys(extra, extra)]).toEqual([2, 2, 0])
	})
})

describe('用完 CPU 時間而沒有查完的（B6）', () => {
	/** 一個變更集的驗證服務，內容固定是 `index`，`baseIndex` 沒給時 base 沒有主張。 */
	async function validator(index: DerivedIndex, waitMs = 20_000, baseIndex?: DerivedIndex) {
		const base = { commit: 'base', index: baseIndex ?? await stateIndex(await claimsWorkspace(cleanup, [FEATURE])) }
		const service = createWorkspaceValidationService({ waitMs, changeSets: () => ({
			read: async (_project: string, _id: string, _actor: unknown, run: (reader: unknown) => Promise<unknown>) => run({ origin: { projectId: 'project' }, derivedIndex: async () => index, headIndex: async () => index, uncommittedIndex: async () => undefined }),
			compareIndexes: async () => ({ head: { commit: 'head', index }, base }),
			view: async () => ({ state: 'open', baseCommit: 'base', headCommit: 'head' }),
		}) as never })
		return async (input: Readonly<{ wait?: boolean; recheck?: boolean }>) => (await service.validate('project', 'change-set', { kind: 'user', id: 'u' } as never, input)).checks
	}

	it('等結果時自動再算一次，平常看不重算；別的結果不重算', async () => {
		const validate = await validator(await stateIndex(await workspace()))
		// 第一次：`one` 用完 CPU 時間，`two` 用完狀態數；之後都查得完。
		const asked: string[] = []
		setClaimExecutor(async (job) => {
			if (job.subject.kind !== 'stateClaim') return structuredClone(await claimInSlice(structuredClone(job)))
			const which = JSON.stringify(job.subject.content).includes('"predicate"') ? 'one' : 'two'
			const first = !asked.includes(which)
			asked.push(which)
			return { rows: new Map(), states: 0, ...(first ? { status: 'undecided', reasons: [{ code: 'budget', detail: which === 'one' ? 'cpu' : 'states' }] } : { status: 'holds', limits: [] }) }
		})
		expect(await validate({ wait: true })).toMatchObject({ complete: true })
		expect(asked.toSorted()).toEqual(['one', 'two'])
		for (let at = 0; at < 3; at++) expect(await validate({})).toMatchObject({ complete: true })
		expect(asked).toHaveLength(2)
		expect(await validate({ wait: true })).toMatchObject({ complete: true })
		expect(asked.slice(2)).toEqual(['one'])
		// 這次查完了：有人要求也不再重算。
		for (const recheck of [false, true]) expect(await validate({ wait: true, recheck })).toMatchObject({ complete: true })
		expect(asked).toHaveLength(3)
	})

	it('目標分支那一邊用完的也再算一次；兩邊內容相同的只算一次（D594 (3)）', async () => {
		const space = await workspace()
		const index = await stateIndex(space)
		const base = await changedIndex(space, CLAIMS_WORKSPACE_INDEX, ({ id, data }) => id === space.ids['tmp:b'] ? { ...data, initial: '1' } : data)
		for (const [there, distinct] of [[base, 4], [index, 2]] as const) {
			const runs = new Map<string, number>()
			setClaimExecutor(async (job) => {
				if (job.subject.kind !== 'stateClaim') return structuredClone(await claimInSlice(structuredClone(job)))
				runs.set(job.key, (runs.get(job.key) ?? 0) + 1)
				return stoppedStateClaim('cpu')
			})
			const validate = await validator(index, 20_000, there)
			await validate({ wait: true })
			for (let at = 0; at < 3; at++) await validate({ wait: true })
			expect([...runs.values()]).toEqual(Array.from({ length: distinct }, () => 2))
			await validate({ wait: true, recheck: true })
			expect([...runs.values()]).toEqual(Array.from({ length: distinct }, () => 3))
		}
	})

	it('很多條都用完、等不到全部算完時，舊的結果一直都在，每一條最多自動再算一次；有人要求才再算', async () => {
		const COUNT = 8
		const space = await claimsWorkspace(cleanup, [FEATURE, number('a', 0), ...does('add', { a: plus('a', 1) }), rule('tmp:claims', { expression: { claims: Object.fromEntries(Array.from({ length: COUNT }, (_, at) => [`c${at}`, { kind: 'invariant', assert: cmp('lte', n('a'), int(at)) }])) } })])
		const validate = await validator(await stateIndex(space), 150)
		const runs = new Map<string, number>()
		/** 再算到一半被停掉的。 */
		let interrupted = 0
		let line: Promise<unknown> = Promise.resolve()
		// 一次算一條，每條 50 毫秒：一次等待算不完 8 條。沒有人要的停掉，不算算過。
		setClaimExecutor((job, control) => {
			if (job.subject.kind !== 'stateClaim') return claimInSlice(structuredClone(job)).then(value => structuredClone(value))
			let stopped = false
			control!.cancelled(() => {
				stopped = true
				if (runs.has(job.key)) interrupted++
			})
			const result = line.then(async () => {
				if (!stopped) await new Promise(resolve => setTimeout(resolve, 50))
				if (stopped) throw new Error('停掉了')
				runs.set(job.key, (runs.get(job.key) ?? 0) + 1)
				return stoppedStateClaim('cpu')
			})
			line = result.catch(() => {})
			return result
		})
		const total = () => [...runs.values()].reduce((sum, count) => sum + count, 0)
		await vi.waitFor(async () => expect(await validate({ wait: true })).toMatchObject({ complete: true }), { timeout: 20_000 })
		// 中間夾著平常看的，也不會打斷正在再算的。
		await vi.waitFor(async () => {
			for (const wait of [true, false]) expect((await validate({ wait })).complete || 'incomplete').toBe(true)
			expect(total()).toBe(COUNT * 2)
		}, { timeout: 20_000 })
		expect(interrupted).toBe(0)
		for (let at = 0; at < 3; at++) expect(await validate({ wait: true })).toMatchObject({ complete: true })
		expect([...runs.values()]).toEqual(Array.from({ length: COUNT }, () => 2))
		expect(await validate({ recheck: true })).toMatchObject({ complete: true })
		await vi.waitFor(() => expect([...runs.values()]).toEqual(Array.from({ length: COUNT }, () => 3)), { timeout: 20_000 })
	})

	it('看的時候算過幾次和現在不同時用新的，不再算；再算時算不出來也照舊用之前的', async () => {
		const index = await stateIndex(await workspace())
		let count = 0
		let broken = false
		setClaimExecutor(async () => {
			count++
			if (broken) throw new Error('壞了')
			return stoppedStateClaim('cpu')
		})
		const { open } = await looked(index)
		const settled = async (again?: number) => claimsSettled(await requestClaims('test', open.map(({ world, subject }) => ({ world, subject, ...(again === undefined ? {} : { again }) }))), new Promise(() => {}))
		await settled()
		await settled()
		expect([count, claimMayDiffer(open[0]!.key)]).toEqual([2, { runs: 1, running: false }])
		await settled(1)
		await settled(1)
		expect([count, claimMayDiffer(open[0]!.key)]).toEqual([4, { runs: 2, running: false }])
		broken = true
		await settled(2)
		expect([count, claimMayDiffer(open[0]!.key)]).toEqual([6, { runs: 3, running: false }])
		expect((await looked(index)).open).toEqual([])
	})
})

describe('參數和寫入的回應（D593）', () => {
	it('`recheck` 要和 `wait` 一起帶，HTTP 和 MCP 相同', () => {
		const tool = MCP_TOOLS.find(item => item.name === 'validate_change_set')!
		for (const [input, accepted] of [[{}, true], [{ wait: true }, true], [{ wait: true, recheck: true }, true], [{ recheck: true }, false], [{ wait: false, recheck: true }, false], [{ recheck: false }, true]] as const) {
			expect(validateQuerySchema.safeParse(input).success, JSON.stringify(input)).toBe(accepted)
			expect(tool.input.safeParse({ changeSetId: '01900000-0000-7000-8000-000000000001', ...input }).success, JSON.stringify(input)).toBe(accepted)
		}
	})

	it('寫到的 Rule 裡還沒有結果的主張列在 `checks`，用名稱寫位置；改了別的資源而要重算的不列', async () => {
		const space = await workspace()
		const before = await stateIndex(space)
		const after = await changedIndex(space, CLAIMS_WORKSPACE_INDEX, ({ id, data }) => id === space.ids['tmp:b'] ? { ...data, initial: '1' } : data)
		setClaimExecutor(() => new Promise(() => {}))
		const listedFor = async (alias: string) => {
			const { complete, open } = await (await writtenChecks(before, after, new Set([space.ids[alias]!]))).view([])
			return [complete || open.length > 0, open.filter(item => item.claim === 'stateClaim').map(item => [item.node, item.path])]
		}
		expect(await listedFor('tmp:claims')).toEqual([true, ['one', 'two'].map(key => [space.ids['tmp:claims'], `/expression/claims/${key}`])])
		expect(await listedFor('tmp:b')).toEqual([true, []])
	})
})
