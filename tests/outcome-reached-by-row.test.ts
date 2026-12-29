import { rm } from 'node:fs/promises'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { claimDiagnostics, validateDerivedIndex } from '../src/platform/derived-index/validate'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { setCheckLimits } from '../src/platform/semantic/check-limits'
import { claimGate, claimsIn } from '../src/platform/semantic/claim-plan'
import * as examplesCheck from '../src/platform/semantic/examples-check'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { outcomeSelectionFindings } from '../src/platform/semantic/outcome-selection'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, revisionOf, stored, validate, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

vi.mock('../src/platform/semantic/examples-check', async original => ({ ...await original<typeof examplesCheck>(), analyzeExamples: vi.fn((await original<typeof examplesCheck>()).analyzeExamples) }))

// 驗收依據（D531；11 §7.4）：
// - 沒查完選不選得到的結果，有例子列在檢查時真的算出它就不報（`operation.selection_check_incomplete`）：列的輸入合法、求得出值、算出的結果就是它。預期欄這樣寫、算出的是別的不算。
// - 算數的列要是主張問的合法輸入，不確定就不算：同一份 Lifecycle 的狀態一起走得到、不在操作自己的表宣告不可能的組合裡（宣告寫到的欄沒給齊就不知道）。別的表的宣告不看，局部和整份才相同。
// - 列沒有檢查（例子表不合法、Scenario 已刪除、預算用完、沒有結果欄）照舊報。超過主張數量上限的也一樣。
// - 證明了選不到的，列算出它也照報：那是工具的錯，不能吞掉。
// - 主張的結果不看例子列；只看幾個資源的驗證和整份驗證相同。

const cleanup: string[] = []
afterEach(async () => {
	setCheckLimits(undefined)
	vi.mocked(examplesCheck.analyzeExamples).mockClear()
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})

type Data = Readonly<Record<string, unknown>>
const INCOMPLETE = 'operation.selection_check_incomplete'
const op = (name: string, ...args: unknown[]) => ({ op: name, args })
const int = (value: string) => ({ literal: { type: 'integer', value } })
const noun = (key: string, type: unknown): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type } })
const rule = (alias: string, data: Data): SemanticOperation => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias} 的規則。`, ...data } })
const SIDE = { type: 'integer', min: '0', max: '1000000' }
/** 兩個很大的數相乘剛好等於 1013 × 1019：證明做不完，抽樣也抽不到。 */
const area = (value: string) => op('eq', op('mul', { noun: 'left' }, { noun: 'right' }), int(value))
const HIT = { left: '1013', right: '1019' }
const outcome = (key: string, kind: string, extra: Data = {}) => ({ key, code: key.toUpperCase(), title: key, kind, ...extra })
const operation = (extra: readonly unknown[] = []): SemanticOperation => ({ op: 'create', kind: 'operation', alias: 'tmp:cut', data: { key: 'cut', title: '裁切', outcomes: [outcome('done', 'success'), outcome('refused', 'failure'), ...extra] } })
const condition = (key: string, predicate: unknown, give = 'refused'): SemanticOperation => rule(`tmp:${key}`, { anchors: [{ operationId: 'cut', kind: 'condition', outcome: give, predicate: key }], expression: { predicates: { [key]: { predicate } } } })
const FITS = condition('fits', area('1032247'))
const BASE: readonly SemanticOperation[] = [noun('left', SIDE), noun('right', SIDE), { op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '裁切', summary: '裁切。' } }]
type Row = readonly [values: Data, expect: Data]
const scenario = (rows: readonly Row[], examples: Data = {}, data: Data = {}, alias = 'tmp:s'): SemanticOperation => ({
	op: 'create', kind: 'scenario', alias, data: { title: '裁切一塊', when: ['用 {{ref:cut}} 裁切'], then: ['有結果'], demonstrates: ['tmp:fits'], ...data, examples: { inputs: ['left', 'right'], expects: [{ outcome: true }], rows: rows.map(([values, expected], index) => ({ title: `第 ${index} 列`, source: 'requirement', values, expect: expected })), ...examples } },
})

async function workspace(extra: readonly SemanticOperation[], base: readonly SemanticOperation[] = [operation(), FITS]) {
	const { engine, root } = await expressionWorkspace(cleanup)
	const { aliases: ids } = await write(engine, [...BASE, ...base, ...extra])
	return { engine, root, ids }
}
type Engine = Awaited<ReturnType<typeof workspace>>['engine']
const open = (items: readonly ValidationDiagnostic[]) => items.filter(item => item.code === INCOMPLETE).map(item => item.message.slice(0, item.message.indexOf(' was not ')))
const DONE = 'Whether any valid input selects the outcome done'

/** 只看寫到的檔案的驗證和整份的相同。 */
async function sameWhenFocused(engine: Engine, full: readonly ValidationDiagnostic[], files: readonly string[]) {
	for (const list of [...files.map(file => [file]), files]) {
		clearFocusedCache()
		expect(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, list)), list.join()).toEqual(full.filter(item => list.includes(item.file ?? '')))
	}
}

describe('an outcome an example row computes to is not left unsettled (D531)', () => {
	it('tells how to settle it, and is silent once a row computes to it', async () => {
		const { engine, ids } = await workspace([])
		const before = (await validate(engine)).filter(item => item.code === INCOMPLETE)
		expect(before).toHaveLength(1)
		expect(before[0]).toMatchObject({ path: '/outcomes/0', kind: 'checkIncomplete', level: 'advisory' })
		expect(before[0]!.message).toMatch(/^Whether any valid input selects the outcome done was not settled: .+\. Add an example row whose inputs give that outcome, with the outcome as an expected column; a row that computes to it shows that it can be selected \(11 §7\.4, D531\)\.$/)
		const added = await write(engine, [scenario([[HIT, { outcome: 'done' }]], {}, { demonstrates: [ids['tmp:fits']!] })])
		const items = await validate(engine)
		expect(items.filter(item => item.level !== 'advisory' || item.kind !== 'information')).toEqual([])
		await sameWhenFocused(engine, items, [`semantic/operations/${ids['tmp:cut']}.json`, `semantic/scenarios/${added.aliases['tmp:s']}.json`, `semantic/rules/${ids['tmp:fits']}.json`])
	})

	it.each<readonly [name: string, extra: readonly SemanticOperation[], expected: readonly string[]]>([
		['the row expects another outcome but computes to it', [scenario([[HIT, { outcome: 'refused' }]])], []],
		['the row only expects it', [scenario([[{ left: '1', right: '1' }, { outcome: 'done' }]])], [DONE]],
		['the row has no expected outcome, so nothing composes it', [scenario([[HIT, {}]], { expects: ['fits'] })], [DONE]],
		['the row leaves out what the condition reads', [scenario([[{ left: '1013' }, { outcome: 'done' }]], { inputs: ['left'] })], [DONE]],
		['the row is a combination a table of no operation declares infeasible, which the claim does not look at either', [rule('tmp:size', { decisionTable: { key: 'size', inputs: ['left'], outputs: [{ key: 'fast', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'some', when: { left: { lt: '1000' } }, then: { fast: true } }], infeasible: [{ when: { left: { gte: '1000' } }, why: [{ text: '沒有這麼長的。' }] }] } }), scenario([[HIT, { 'outcome': 'done', 'size.fast': true }]], { expects: [{ outcome: true }, 'size.fast'] })], []],
		['another Scenario before it computes to it', [scenario([[HIT, { outcome: 'done' }]]), scenario([[{ left: '1', right: '1' }, { outcome: 'refused' }]], {}, { title: '另一個' }, 'tmp:t')], []],
		['another Scenario computes to it', [scenario([[{ left: '1', right: '1' }, { outcome: 'refused' }]]), scenario([[HIT, { outcome: 'done' }]], {}, { title: '另一個' }, 'tmp:t')], []],
	])('%s', async (_name, extra, expected) => {
		const { engine, ids } = await workspace(extra)
		const items = await validate(engine)
		expect(open(items)).toEqual(expected)
		await sameWhenFocused(engine, items, [`semantic/operations/${ids['tmp:cut']}.json`, `semantic/scenarios/${ids['tmp:s']}.json`])
	})

	it('does not count the rows of a deleted Scenario, or of a table that does not validate', async () => {
		const { engine, ids } = await workspace([scenario([[HIT, { outcome: 'done' }]])])
		expect(open(await validate(engine))).toEqual([])
		// 名詞改小之後，列的值超出範圍。
		await write(engine, [{ op: 'update', id: ids['tmp:left']!, data: { ...await stored(engine, 'noun', ids['tmp:left']!), type: { ...SIDE, max: '1000' } } as never }], { [ids['tmp:left']!]: await revisionOf(engine, 'noun', ids['tmp:left']!) })
		clearDerivedIndexCache()
		const narrow = await validate(engine)
		expect(narrow.map(item => item.code)).toContain('example.input_out_of_range')
		expect(open(narrow)).toEqual([DONE])
		await write(engine, [{ op: 'update', id: ids['tmp:left']!, data: { ...await stored(engine, 'noun', ids['tmp:left']!), type: SIDE } as never }], { [ids['tmp:left']!]: await revisionOf(engine, 'noun', ids['tmp:left']!) })
		await write(engine, [{ op: 'delete', id: ids['tmp:s']! }], { [ids['tmp:s']!]: await revisionOf(engine, 'scenario', ids['tmp:s']!) })
		clearDerivedIndexCache()
		const items = await validate(engine)
		expect(open(items)).toEqual([DONE])
		await sameWhenFocused(engine, items, [`semantic/operations/${ids['tmp:cut']}.json`])
	})

	it('does not count a row the evaluation budget did not reach', async () => {
		const { engine } = await workspace([scenario([[HIT, { outcome: 'done' }]])])
		const checks = vi.mocked(examplesCheck.analyzeExamples), real = checks.getMockImplementation()!
		checks.mockImplementationOnce((data, deleted, context) => real(data, deleted, { ...context, budget: { remaining: 0 } }))
		const items = await validate(engine)
		expect(items.map(item => item.code)).toContain('example.evaluation_incomplete')
		expect(open(items)).toEqual([DONE])
	})

	it('keeps the outcomes no row reaches in the finding', async () => {
		const extra = [operation([outcome('odd', 'failure')]), FITS, condition('strange', op('not', area('1046407')), 'odd')]
		const none = await workspace([], extra)
		const one = await workspace([scenario([[HIT, { outcome: 'done' }]])], extra)
		const names = (items: readonly ValidationDiagnostic[]) => open(items).join(' | ')
		expect(names(await validate(none.engine))).toContain('done')
		expect(names(await validate(one.engine))).not.toContain('done')
	})

	it('names what is left when the limit on the number of claims was reached, and nothing when rows reach all of them', async () => {
		const limited = async (rows: readonly Row[]) => {
			const { engine } = await workspace([scenario(rows)], [operation([outcome('jammed', 'failure', { source: 'environment' })]), FITS])
			setCheckLimits({ lifecycleWork: 4_000_000, proofCases: 4096, claims: claimsIn(indexWorld(await indexOf(engine))).length - 1 })
			clearDerivedIndexCache()
			const found = (await validate(engine)).filter(item => item.code === INCOMPLETE)
			setCheckLimits(undefined)
			return found
		}
		const left = await limited([[HIT, { outcome: 'done' }]])
		expect(left.map(item => item.path)).toEqual(['/outcomes'])
		expect(left[0]!.message).toContain('so whether any valid input selects the outcome refused was not checked. Add an example row')
		expect(await limited([[HIT, { outcome: 'done' }], [{ left: '1', right: '1' }, { outcome: 'refused' }]])).toEqual([])
	})

	it('counts the outcome the model computes on a row that names one the environment decides (D578 (3))', async () => {
		const base = [operation([outcome('jammed', 'failure', { source: 'environment' })]), FITS]
		expect(open(await validate((await workspace([scenario([[HIT, { outcome: 'jammed' }]])], base)).engine))).toEqual([])
		expect(open(await validate((await workspace([scenario([[{ left: '1', right: '1' }, { outcome: 'jammed' }]])], base)).engine))).toEqual([DONE])
	})

	it('still reports an outcome proved to be out of reach when a row says otherwise: one of the two checks is wrong', async () => {
		const { engine, ids } = await workspace([], [operation(), condition('between', op('all', op('gte', { noun: 'left' }, int('5')), op('lte', { noun: 'left' }, int('3'))))])
		const index = await indexOf(engine)
		const world = indexWorld(index)
		const all = new Set(world.operation(ids['tmp:cut']!)!.outcomes.map(item => item.id))
		const { findings: found } = await outcomeSelectionFindings(world, ids['tmp:cut']!, indexLifecycleResolver(index), claimGate('wait'), async () => all)
		expect(found.map(item => [item.code, item.path])).toEqual([['operation.outcome_never_selected', '/outcomes/0']])
	})

	it('checks each examples table once, and not at all when only the open claims are asked for', async () => {
		const { engine } = await workspace([scenario([[HIT, { outcome: 'done' }]])])
		const index = await indexOf(engine)
		const checks = vi.mocked(examplesCheck.analyzeExamples)
		checks.mockClear()
		await claimDiagnostics(index, claimGate('now'))
		expect(checks).not.toHaveBeenCalled()
		await validateDerivedIndex(index)
		await validateDerivedIndex(index)
		expect(checks).toHaveBeenCalledTimes(1)
	})

	it('does not check the examples of a written operation when its outcomes are settled', async () => {
		const { engine, ids } = await workspace([scenario([[{ left: '9', right: '1' }, { outcome: 'done' }]], {}, { demonstrates: ['tmp:big'] })], [operation(), condition('big', op('gte', { noun: 'left' }, int('5')))])
		const checks = vi.mocked(examplesCheck.analyzeExamples)
		checks.mockClear()
		await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [`semantic/operations/${ids['tmp:cut']}.json`]))
		expect(checks).not.toHaveBeenCalled()
	})

	it('reads the other operation a table decides, when the Scenario demonstrates the Rule of the table', async () => {
		const table = rule('tmp:both', {
			anchors: [{ operationId: 'cut', kind: 'condition' }, { operationId: 'trim', kind: 'condition' }],
			decisionTable: { key: 'decides', inputs: [{ operation: true }, 'left'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
				{ key: 'long', when: { operation: 'cut', left: { gte: '5' } }, then: { result: 'done' } },
				{ key: 'short', when: { operation: 'cut', left: { lt: '5' } }, then: { result: 'refused' } },
				{ key: 'trim', when: { operation: 'trim' }, then: { result: 'trimmed' } },
			] },
		})
		const trim: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:trim', data: { key: 'trim', title: '修邊', outcomes: [outcome('trimmed', 'success'), outcome('kept', 'failure')] } }
		const { engine, ids } = await workspace([scenario([[HIT, { outcome: 'done' }]], {}, { demonstrates: ['tmp:both'] })], [operation(), trim, FITS, table])
		const items = await validate(engine)
		expect(items.filter(item => item.code.startsWith('example.'))).toEqual([])
		expect(open(items)).toEqual([])
		await sameWhenFocused(engine, items, [`semantic/operations/${ids['tmp:cut']}.json`, `semantic/scenarios/${ids['tmp:s']}.json`])
	})

	it('reads what the rows need when only the operation is written: a definition, a state and a fixture', async () => {
		const lamp: SemanticOperation = { op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never) }
		const { engine, ids } = await workspace([], [
			lamp,
			rule('tmp:note', { expression: { formulas: { shown: { type: { type: 'integer' }, expression: op('add', op('mul', { noun: 'left' }, { noun: 'right' }), int('1')) } } } }),
			{ op: 'create', kind: 'operation', alias: 'tmp:cut', data: { key: 'cut', title: '裁切', outcomes: [outcome('done', 'success', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOff', whenUnavailable: 'refused' }] }), outcome('refused', 'failure')] } },
			FITS,
		])
		const wide = await engine.collection('fixture').create({ name: '寬', noun: ids['tmp:right']!, value: '1019' })
		const written = await write(engine, [scenario([[{ left: '1013', right: { fixture: wide.id }, lamp: 'on' }, { outcome: 'done', shown: '1032248' }]], { inputs: ['left', 'right', { lifecycleId: ids['tmp:lamp']! }], expects: [{ outcome: true }, 'shown'] }, { demonstrates: [ids['tmp:note']!] })])
		const items = await validate(engine)
		expect(items.filter(item => item.level === 'error')).toEqual([])
		expect(open(items)).toEqual([])
		await sameWhenFocused(engine, items, [`semantic/operations/${ids['tmp:cut']}.json`, `semantic/scenarios/${written.aliases['tmp:s']}.json`])
	})

	const REFUSED = 'Whether any valid input selects the outcome refused'
	const LC = { lifecycleId: 'tmp:lamp' }
	const lifecycle = (model: Data): SemanticOperation => ({ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model } as never) })
	/** `broken` 沒有邊走得到。 */
	const LAMP = lifecycle({ kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } }, broken: { on: { turnOff: 'off' } } } })
	/** 兩個 member 一定一起切換。 */
	const PAIR = lifecycle({ kind: 'composition', id: 'pair', defs: { toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } }, members: { near: 'toggle', far: 'toggle' }, events: { flipBoth: [{ member: 'near', event: 'flip' }, { member: 'far', event: 'flip' }] } })
	const NEAR = { ...LC, member: ['near'] }, FAR = { ...LC, member: ['far'] }
	/** 只有左右剛好乘出 1032247、而且在這些狀態時不成立。 */
	const only = (...states: readonly unknown[]) => condition('fits', op('not', op('all', area('1032247'), ...states)))
	const inState = (source: Data, state: string) => ({ state: source, in: [state] })
	const EXTRA = noun('extra', { type: 'integer', min: '0', max: '9' })
	/** 操作自己的表，排在 `refused` 後面的 `late` 由它給。 */
	const ownTable = (infeasible: readonly unknown[], inputs: readonly unknown[] = ['left', 'extra']) => rule('tmp:own', { anchors: [{ operationId: 'cut', kind: 'condition' }], decisionTable: { key: 'own', inputs, outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'low', when: { extra: { lte: '4' } }, then: { result: 'late' } }, { key: 'high', when: { extra: { gte: '5' } }, then: { result: 'done' } }], infeasible: infeasible.map(when => ({ when, why: [{ text: '沒有這種。' }] })) } })
	const LATE = [EXTRA, operation([outcome('late', 'failure')]), only()]
	/** 不是操作自己的表；宣告 `left` ≥ 1000 不可能。`reads` 是讀它的輸出、一定成立的條件。 */
	const upstream = (inputs: readonly unknown[] = ['left'], infeasible: Data = { left: { gte: '1000' } }) => rule('tmp:up', { decisionTable: { key: 'up', inputs, outputs: [{ key: 'fast', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'low', when: { left: { lt: '500' } }, then: { fast: true } }, { key: 'high', when: { left: { gte: '500' } }, then: { fast: false } }], infeasible: [{ when: infeasible, why: [{ text: '沒有這種。' }] }] } })
	const fast = (value: boolean) => op('eq', { output: 'up.fast' }, { literal: { type: 'boolean', value } })
	const reads = (give: string) => condition('either', op('any', fast(true), fast(false)), give)
	const refusedRow = (values: Data, inputs: readonly unknown[]) => scenario([[values, { outcome: 'refused' }]], { inputs })

	it.each<readonly [name: string, base: readonly SemanticOperation[], extra: readonly SemanticOperation[], expected: readonly string[]]>([
		['a state no path reaches', [LAMP, operation(), only(inState(LC, 'broken'))], [refusedRow({ ...HIT, lamp: 'broken' }, ['left', 'right', LC])], [REFUSED]],
		['a state no path reaches, which the condition does not read', [LAMP, operation(), only()], [refusedRow({ ...HIT, lamp: 'broken' }, ['left', 'right', LC])], [REFUSED]],
		['a state a path reaches', [LAMP, operation(), only(inState(LC, 'on'))], [refusedRow({ ...HIT, lamp: 'on' }, ['left', 'right', LC])], []],
		['two members that are never in these states together', [PAIR, operation(), only(inState(NEAR, 'on'), inState(FAR, 'off'))], [refusedRow({ ...HIT, near: 'on', far: 'off' }, ['left', 'right', NEAR, FAR])], [REFUSED]],
		['two members that are in these states together', [PAIR, operation(), only(inState(NEAR, 'on'), inState(FAR, 'on'))], [refusedRow({ ...HIT, near: 'on', far: 'on' }, ['left', 'right', NEAR, FAR])], []],
		['a combination the own table declares infeasible, without a column of the table', LATE, [ownTable([{ left: { gte: '1000' } }]), refusedRow(HIT, ['left', 'right'])], [REFUSED]],
		['the same with every column', LATE, [ownTable([{ left: { gte: '1000' } }]), refusedRow({ ...HIT, extra: '1' }, ['left', 'right', 'extra'])], [REFUSED]],
		['outside what the own table declares, without a column the declaration does not read', LATE, [ownTable([{ left: { gte: '2000' } }]), refusedRow(HIT, ['left', 'right'])], []],
		['a column the declaration reads is not given', LATE, [ownTable([{ left: { gte: '1000' }, extra: { gte: '5' } }]), refusedRow(HIT, ['left', 'right'])], [REFUSED]],
		['one of the declarations reads a column that is not given', LATE, [ownTable([{ left: { gte: '2000' } }, { extra: '9' }]), refusedRow(HIT, ['left', 'right'])], [REFUSED]],
		['outside what the own table declares, with every column', LATE, [ownTable([{ left: { gte: '1000' }, extra: { gte: '5' } }]), refusedRow({ ...HIT, extra: '1' }, ['left', 'right', 'extra'])], []],
		['a combination a table declares infeasible whose output a condition of the outcome reads', [...LATE, upstream(), reads('refused')], [refusedRow(HIT, ['left', 'right'])], [REFUSED]],
		['the same, read only by a condition of a later outcome', [...LATE, upstream(), reads('late')], [refusedRow(HIT, ['left', 'right'])], []],
		['a table whose output a condition reads declares a combination with a column that is not given', [...LATE, upstream(['left', 'extra'], { left: { gte: '1000' }, extra: '9' }), reads('refused')], [refusedRow(HIT, ['left', 'right'])], [REFUSED]],
		['outside what a table declares whose output a condition reads', [...LATE, upstream(['left', 'extra'], { left: { gte: '1000' }, extra: '9' }), reads('refused')], [refusedRow({ ...HIT, extra: '1' }, ['left', 'right', 'extra'])], []],
		['an own table that declares nothing, without a column of the table', LATE, [ownTable([]), refusedRow(HIT, ['left', 'right'])], []],
	])('counts a row only when it is a valid input: %s', async (_name, base, extra, expected) => {
		const { engine, ids } = await workspace(extra, base)
		const items = await validate(engine)
		expect(items.filter(item => item.level === 'error')).toEqual([])
		expect(open(items).filter(text => text.includes('refused'))).toEqual(expected)
		await sameWhenFocused(engine, items, [`semantic/operations/${ids['tmp:cut']}.json`])
	})

	it('does not count a row whose states cannot be checked because the reachable ones were not listed', async () => {
		const { engine } = await workspace([refusedRow({ ...HIT, lamp: 'on' }, ['left', 'right', LC])], [LAMP, operation(), only()])
		const index = await indexOf(engine)
		expect(open(await validateDerivedIndex(index))).toEqual([])
		setCheckLimits({ lifecycleWork: 1, proofCases: 4096 })
		clearDerivedIndexCache()
		expect(open(await validate(engine))).toEqual([REFUSED])
	})

	it('does not count example data that is not a valid value of its noun', async () => {
		const { engine, ids } = await workspace([])
		const wide = await engine.collection('fixture').create({ name: '寬', noun: ids['tmp:right']!, value: '1019' })
		await write(engine, [scenario([[{ left: '1013', right: { fixture: wide.id } }, { outcome: 'done' }]], {}, { demonstrates: [ids['tmp:fits']!] })])
		expect(open(await validate(engine))).toEqual([])
		const right = async (max: string) => write(engine, [{ op: 'update', id: ids['tmp:right']!, data: { ...await stored(engine, 'noun', ids['tmp:right']!), type: { ...SIDE, max } } as never }], { [ids['tmp:right']!]: await revisionOf(engine, 'noun', ids['tmp:right']!) })
		await right('1000')
		clearDerivedIndexCache()
		const items = await validate(engine)
		expect(items.map(item => item.code)).toContain('fixture.value_mismatch')
		expect(open(items)).toEqual([DONE])
		await sameWhenFocused(engine, items, [`semantic/operations/${ids['tmp:cut']}.json`])
	})

	it('does not count a row that contradicts the model anywhere but in what it expects', async () => {
		// 結果挑的值不合限制（位置是 `values` 裡的一格）；路徑上的事件這一列觸發不了（位置是整列）。都是 `example.mismatch`。
		const picks: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:cut', data: { key: 'cut', title: '裁切', outcomes: [outcome('done', 'success', { choices: [{ noun: 'extra' }] }), outcome('refused', 'failure')] } }
		const small = rule('tmp:small', { anchors: [{ operationId: 'cut', kind: 'choice', outcome: 'done', predicate: 'small' }], expression: { predicates: { small: { predicate: op('lte', { noun: 'extra' }, int('5')) } } } })
		const turn: SemanticOperation = { op: 'create', kind: 'operation', alias: 'tmp:turn', data: { key: 'turn', title: '開燈', outcomes: [outcome('lit', 'success', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn' }] }), outcome('tooLong', 'failure')] } }
		const short = rule('tmp:short', { anchors: [{ operationId: 'turn', kind: 'condition', outcome: 'tooLong', predicate: 'short' }], expression: { predicates: { short: { predicate: op('lt', { noun: 'left' }, int('1000')) } } } })
		for (const [base, row, at] of [
			[[EXTRA, picks, FITS, small], scenario([[{ ...HIT, extra: '9' }, { outcome: 'done' }]], { inputs: ['left', 'right', 'extra'] }), /^\/examples\/rows\/0\/values\//],
			[[LAMP, turn, short, operation(), FITS], scenario([[HIT, { outcome: 'done' }]], {}, { eventPath: { lifecycleId: 'tmp:lamp', events: ['turnOn'] } }), /^\/examples\/rows\/0$/],
		] as const) {
			const { engine, ids } = await workspace([row], base)
			const items = await validate(engine)
			expect(items.filter(item => item.level === 'error')).toEqual([])
			expect(items.filter(item => item.code === 'example.mismatch').map(item => item.path)).toEqual([expect.stringMatching(at)])
			expect(open(items)).toEqual([DONE])
			await sameWhenFocused(engine, items, [`semantic/operations/${ids['tmp:cut']}.json`])
		}
	})

	it('tells to write a condition that has only text as a Predicate first, only when it keeps a row from computing the outcome', async () => {
		const text = (give: string) => rule('tmp:text', { anchors: [{ operationId: 'cut', kind: 'condition', outcome: give }] })
		const early = [operation([outcome('late', 'failure')]), only()], late = [operation([outcome('late', 'failure')]), condition('fits', op('not', area('1032247')), 'late')]
		const messages = async (base: readonly SemanticOperation[], extra: readonly SemanticOperation[]) => {
			const { engine } = await workspace(extra, base)
			return (await validate(engine)).filter(item => item.code === INCOMPLETE).map(item => item.message)
		}
		const FIRST = 'First write the conditions that have only text as Predicates, because a row cannot compute an outcome that depends on one of them. Then, add an example row'
		// `refused` 排在 `late` 前面：只有文字的 `late` 擋不到它，加列就好。
		const free = await messages(early, [text('late')])
		expect(free).toEqual([expect.stringContaining('selects the outcome refused was not settled')])
		expect(free[0]).not.toContain('First write')
		expect(await messages([...early, text('late')], [refusedRow(HIT, ['left', 'right'])])).toEqual([])
		// 反過來時擋得到：加了列也算不出來。
		// 只有 `late` 自己沒查完（`done` 證明了選不到，`down` 由外部系統決定）：前面沒有東西擋著，但只有文字的條件給它，一樣算不出來。
		const alone = await messages([operation([outcome('late', 'failure'), outcome('down', 'failure', { source: 'environment' })]), condition('fits', area('1032247')), text('late'), condition('both', op('all', op('gt', { noun: 'left' }, int('5')), op('lt', { noun: 'left' }, int('3'))), 'down')], [])
		expect(alone).toEqual([expect.stringContaining(FIRST)])
		expect(alone[0]).toContain('selects the outcome late was not settled')
		for (const extra of [[], [scenario([[HIT, { outcome: 'late' }]])]]) expect(await messages([...late, text('refused')], extra)).toEqual([expect.stringContaining(FIRST)])
	})

	it('checks all the examples tables with one evaluation budget, whoever asks first', async () => {
		const { engine } = await workspace([scenario([[{ left: '1', right: '1' }, { outcome: 'refused' }]]), scenario([[HIT, { outcome: 'done' }]], {}, { title: '另一個' }, 'tmp:t')])
		const index = await indexOf(engine)
		const checks = vi.mocked(examplesCheck.analyzeExamples)
		checks.mockClear()
		await claimDiagnostics(index, claimGate('wait'), { exampleRows: true })
		expect(checks).toHaveBeenCalledTimes(2)
		const budgets = checks.mock.calls.map(([, , context]) => context.budget)
		expect(budgets[0]).toBeDefined()
		expect(budgets[1]).toBe(budgets[0])
	})
})
