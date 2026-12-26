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
		['the row is a combination a table declares infeasible', [rule('tmp:size', { decisionTable: { key: 'size', inputs: ['left'], outputs: [{ key: 'fast', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'some', when: { left: { lt: '1000' } }, then: { fast: true } }], infeasible: [{ when: { left: { gte: '1000' } }, why: [{ text: '沒有這麼長的。' }] }] } }), scenario([[HIT, { 'outcome': 'done', 'size.fast': true }]], { expects: [{ outcome: true }, 'size.fast'] })], [DONE]],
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

	it('still reports an outcome proved to be out of reach when a row says otherwise: one of the two checks is wrong', async () => {
		const { engine, ids } = await workspace([], [operation(), condition('between', op('all', op('gte', { noun: 'left' }, int('5')), op('lte', { noun: 'left' }, int('3'))))])
		const index = await indexOf(engine)
		const world = indexWorld(index)
		const all = new Set(world.operation(ids['tmp:cut']!)!.outcomes.map(item => item.id))
		const found = await outcomeSelectionFindings(world, ids['tmp:cut']!, indexLifecycleResolver(index), claimGate('wait'), async () => all)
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
})
