import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage, operationOutcomeGaps } from '../src/platform/semantic/coverage'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, validate, write } from './support/expressions'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據：11 §6「受測的操作和結果」〔共識：D578 (3)〕（補充 D463、D464）。例子列指定由環境決定的結果（`source: "environment"`）、模型算出的不是它時，當成外部系統這次回了它：
// (1) 結果欄不比，after 欄照這個結果算：`changes` 沒列的維持原值，列了的照 `effect`，由定義算出的名詞重算（D464 (1)、D468）；不符是已知矛盾。
// (2) 至少填一個 after 欄、而且都相符，才算這個結果有例子通過；沒有填是缺預期值，照樣是缺口（D455、D472）。
// (3) 它的事件不能發生而換成別的結果（`whenUnavailable`，D493 (2)）時是不符；看不出能不能發生時求不出。
// (5) 錨在操作上的 invariant 看這一列的結果〔推得：D578 (3)〕：這一列是環境決定的那個結果，不看模型合成的那一個。
// (4) 模型自己算出的就是它時（別的結果換成它）照一般的比對。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const noun = (key: string, type: unknown, extra: Readonly<Record<string, unknown>> = {}) => ({ key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type, ...extra })
const outcome = (key: string, kind: 'success' | 'failure', extra: Readonly<Record<string, unknown>> = {}) => ({ key, code: key.toUpperCase(), title: key, kind, ...extra })
const int = (value: string) => ({ literal: { type: 'integer', value } })
const bool = (value: boolean) => ({ literal: { type: 'boolean', value } })

/** 工作：running -stop-> stopped。 */
const JOB = keyViewOf({ subject: { title: '工作', summary: '抓取的工作。' }, model: { kind: 'fsm', id: 'job', initial: 'running', states: { running: { on: { stop: 'stopped' } }, stopped: { on: { start: 'running' } } } } } as never)

type Options = Readonly<{ offline?: Readonly<Record<string, unknown>>; fetched?: Readonly<Record<string, unknown>>; effect?: boolean; extra?: readonly SemanticOperation[]; expects?: readonly unknown[]; inputs?: readonly unknown[] }>
type Row = Readonly<{ values?: Readonly<Record<string, unknown>>; expect: Readonly<Record<string, unknown>> }>

/** 抓取更新：成功時核准清掉；網路中斷（由環境決定）時嘗試次數加一，核准不變。 */
async function workspace(rows: readonly Row[], options: Options = {}) {
	const { engine } = await expressionWorkspace(cleanup)
	const expects = options.expects ?? [{ outcome: true }, { after: 'approved' }, { after: 'attempts' }, { after: 'attemptsLeft' }]
	const { aliases: ids } = await write(engine, [
		{ op: 'create', kind: 'noun', data: noun('blocked', { type: 'boolean' }) },
		{ op: 'create', kind: 'noun', data: noun('approved', { type: 'boolean' }) },
		{ op: 'create', kind: 'noun', alias: 'tmp:attempts', data: noun('attempts', { type: 'integer', min: '0', max: '9' }) },
		{ op: 'create', kind: 'noun', data: noun('attemptsLeft', { type: 'integer' }, { definedBy: { formula: 'left' } }) },
		{ op: 'create', kind: 'lifecycle', alias: 'tmp:job', data: JOB },
		{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '抓取', summary: '抓取更新。' } },
		{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'fetch', title: '抓取更新', params: ['blocked'], outcomes: [
			outcome('fetched', 'success', { changes: ['approved'], ...options.fetched }),
			outcome('refused', 'failure'),
			outcome('busy', 'failure'),
			outcome('offline', 'failure', { source: 'environment', changes: ['attempts'], ...options.offline }),
		] } },
		{ op: 'create', kind: 'rule', alias: 'tmp:may', data: { parent: 'tmp:f', statement: '停用時不抓取。', anchors: [{ operationId: 'fetch', kind: 'condition', outcome: 'refused', predicate: 'allowed' }], expression: {
			formulas: { left: { type: { noun: 'attemptsLeft' }, expression: { op: 'sub', args: [int('9'), { noun: 'attempts' }] } } },
			predicates: { allowed: { predicate: { op: 'eq', args: [{ noun: 'blocked' }, bool(false)] } } },
		} } },
		{ op: 'create', kind: 'rule', alias: 'tmp:clears', data: { parent: 'tmp:f', statement: '抓到之後清掉核准。', anchors: [{ operationId: 'fetch', kind: 'effect', outcome: 'fetched' }], expression: { effects: [{ outcome: 'fetched', set: { approved: bool(false) } }] } } },
		...(options.effect === false ? [] : [{ op: 'create' as const, kind: 'rule' as const, alias: 'tmp:counts', data: { parent: 'tmp:f', statement: '網路中斷時多記一次。', anchors: [{ operationId: 'fetch', kind: 'effect', outcome: 'offline' }], expression: { effects: [{ outcome: 'offline', set: { attempts: { op: 'add', args: [{ noun: 'attempts' }, int('1')] } } }] } } as unknown as JsonObject }]),
		...options.extra ?? [],
		{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '網路中斷', given: ['開始'], when: ['呼叫 {{ref:fetch}}'], then: ['結束'], demonstrates: ['tmp:may'], examples: {
			inputs: [...(options.inputs ?? []), 'blocked', 'approved', 'attempts'],
			expects,
			rows: rows.map((row, at) => ({ title: `第 ${at + 1} 列`, source: 'requirement', values: { blocked: false, approved: true, attempts: '2', ...row.values }, expect: row.expect })),
		} } } as unknown as SemanticOperation,
	])
	return { engine, ids }
}
type Engine = Awaited<ReturnType<typeof workspace>>['engine']

const examplesFindings = (list: readonly ValidationDiagnostic[]) => list.filter(item => item.code.startsWith('example.') && item.kind !== 'information')
async function statuses(engine: Engine, id: string | undefined) {
	const view = (await readSemanticNodeById(engine, id!)).view!
	return view.examples!.rows!.map(row => Object.fromEntries(row.expects.map(item => [item.display, [item.status, item.actual] as const])))
}
async function outcomeResults(engine: Engine, id: string | undefined) {
	const report = await computeCoverage(await indexOf(engine))
	return Object.fromEntries(report.operations.find(row => row.nodeId === id)!.outcomes.map(item => [item.key, item.result]))
}

describe('a row that names an outcome the environment decides (D578 (3))', () => {
	it('does not compare the outcome column and computes the after columns from that outcome', async () => {
		const { engine, ids } = await workspace([{ expect: { 'outcome': 'offline', 'after.approved': true, 'after.attempts': '3', 'after.attemptsLeft': '6' } }])
		expect(examplesFindings(await validate(engine))).toEqual([])
		expect(await statuses(engine, ids['tmp:s'])).toEqual([{ 'outcome': ['notCompared', undefined], 'after.approved': ['consistent', true], 'after.attempts': ['consistent', '3'], 'after.attemptsLeft': ['consistent', '6'] }])
		// 外部系統回的是 offline，模型合成的 fetched 不是這一列的結果。
		expect(await outcomeResults(engine, ids['tmp:op'])).toEqual({ fetched: 'not_hit', refused: 'not_hit', busy: 'not_hit', offline: 'passed' })
		const report = await computeCoverage(await indexOf(engine))
		expect(report.rows.find(row => row.nodeId === ids['tmp:counts'])!.exampleTargets.targets.map(target => [target.kind, target.result])).toEqual([['effect', 'passed']])
		// 三個 after 欄都一致，標「例子表一致」；結果欄沒有比，不算一個值。
		expect(report.rows.find(row => row.nodeId === ids['tmp:may'])!.scenarios.map(cell => cell.examplesMark?.claim)).toEqual([expect.stringContaining('3 expected value(s)')])
		// 條件的錨點算到了，但沒有預期值經過它：不能靠這一列算通過。
		expect(report.rows.find(row => row.nodeId === ids['tmp:may'])!.exampleTargets.targets.find(target => target.kind === 'outcome')!.result).toBe('no_expected')
	})

	it('reports an after value that the outcome does not give as a known contradiction on that column', async () => {
		const { engine, ids } = await workspace([{ expect: { 'outcome': 'offline', 'after.approved': false, 'after.attempts': '3' } }])
		const found = examplesFindings(await validate(engine))
		expect(found.map(item => [item.code, item.kind])).toEqual([['example.mismatch', 'knownContradiction']])
		expect(found[0]!.message).toContain('offline')
		expect(await statuses(engine, ids['tmp:s'])).toEqual([{ 'outcome': ['notCompared', undefined], 'after.approved': ['mismatch', true], 'after.attempts': ['consistent', '3'] }])
		expect(await outcomeResults(engine, ids['tmp:op'])).toMatchObject({ fetched: 'not_hit', offline: 'mismatch' })
	})

	it('needs at least one after column before the outcome has a passing example', async () => {
		const { engine, ids } = await workspace([{ expect: { outcome: 'offline' } }])
		expect(examplesFindings(await validate(engine))).toEqual([])
		expect(await outcomeResults(engine, ids['tmp:op'])).toMatchObject({ fetched: 'not_hit', offline: 'no_expected' })
		const report = await computeCoverage(await indexOf(engine))
		const gap = operationOutcomeGaps(report.operations, true).find(item => item.path === '/outcomes/3')!
		expect(gap.message).toContain('after column')
		// 什麼都沒有比對的表不標「例子表一致」。
		expect(report.rows.find(row => row.nodeId === ids['tmp:may'])!.scenarios.map(cell => cell.examplesMark)).toEqual([undefined])
	})

	it('leaves the after value of a changed noun without an effect expressed, not verified', async () => {
		const { engine, ids } = await workspace([{ expect: { 'outcome': 'offline', 'after.approved': true, 'after.attempts': '3' } }], { effect: false })
		expect(examplesFindings(await validate(engine)).map(item => [item.code, item.kind])).toEqual([['example.model_unverifiable', 'unfinished']])
		expect(await statuses(engine, ids['tmp:s'])).toEqual([{ 'outcome': ['notCompared', undefined], 'after.approved': ['consistent', true], 'after.attempts': ['unverifiable', undefined] }])
		expect(await outcomeResults(engine, ids['tmp:op'])).toMatchObject({ offline: 'not_evaluable' })
	})

	it('takes the outcome from the row also when the Rules refuse it or cannot decide', async () => {
		const row = { expect: { 'outcome': 'offline', 'after.attempts': '3' } }
		const refused = await workspace([{ ...row, values: { blocked: true } }])
		expect(examplesFindings(await validate(refused.engine))).toEqual([])
		expect(await outcomeResults(refused.engine, refused.ids['tmp:op'])).toMatchObject({ refused: 'not_hit', offline: 'passed' })
		const text = await workspace([row], { extra: [{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '維護中不抓取。', anchors: [{ operationId: 'fetch', kind: 'condition', outcome: 'refused' }] } }] })
		expect(examplesFindings(await validate(text.engine))).toEqual([])
		expect(await outcomeResults(text.engine, text.ids['tmp:op'])).toMatchObject({ offline: 'passed' })
	})
})

describe('the events of an outcome the environment decides (D493, D578 (3))', () => {
	const stops = { offline: { events: [{ lifecycleId: 'tmp:job', event: 'stop', whenUnavailable: 'busy' }] } }
	const IS_STOPPED: readonly SemanticOperation[] = [
		{ op: 'create', kind: 'noun', data: noun('jobStopped', { type: 'boolean' }, { definedBy: { predicate: 'isStopped' } }) },
		{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '停了就是停了。', expression: { predicates: { isStopped: { predicate: { state: { lifecycleId: 'tmp:job' }, in: ['stopped'] } } } } } },
	]
	const expects = [{ outcome: true }, { after: 'attempts' }]

	it('moves the Lifecycle on by the events of the outcome when they are available', async () => {
		const { engine, ids } = await workspace([{ values: { job: 'running' }, expect: { 'outcome': 'offline', 'after.jobStopped': true } }], { ...stops, extra: IS_STOPPED, inputs: [{ lifecycleId: 'tmp:job' }], expects: [{ outcome: true }, { after: 'jobStopped' }] })
		expect(examplesFindings(await validate(engine))).toEqual([])
		expect(await statuses(engine, ids['tmp:s'])).toEqual([{ 'outcome': ['notCompared', undefined], 'after.jobStopped': ['consistent', true] }])
	})

	it('is a mismatch when an event is unavailable and another outcome replaces it', async () => {
		const { engine, ids } = await workspace([{ values: { job: 'stopped' }, expect: { 'outcome': 'offline', 'after.attempts': '2' } }], { ...stops, inputs: [{ lifecycleId: 'tmp:job' }], expects })
		const found = examplesFindings(await validate(engine))
		expect(found.map(item => [item.code, item.kind])).toEqual([['example.mismatch', 'knownContradiction']])
		expect(found[0]!.message).toContain('offline')
		expect(found[0]!.message).toContain('busy')
		// 換成 busy 之後 after 照 busy 算：次數不變。
		expect(await statuses(engine, ids['tmp:s'])).toEqual([{ 'outcome': ['mismatch', 'busy'], 'after.attempts': ['consistent', '2'] }])
		expect(await outcomeResults(engine, ids['tmp:op'])).toMatchObject({ fetched: 'not_hit', busy: 'mismatch', offline: 'mismatch' })
	})

	it('cannot be computed when the row does not tell whether the event is available', async () => {
		const { engine, ids } = await workspace([{ expect: { 'outcome': 'offline', 'after.attempts': '3' } }], { ...stops, expects })
		expect(examplesFindings(await validate(engine)).map(item => [item.code, item.kind])).toEqual([['example.not_evaluable', 'unfinished'], ['example.not_evaluable', 'unfinished']])
		expect(await outcomeResults(engine, ids['tmp:op'])).toMatchObject({ fetched: 'not_hit', offline: 'not_evaluable' })
	})

	it('compares the outcome column as usual when the model itself gives the outcome', async () => {
		const { engine, ids } = await workspace([{ values: { job: 'stopped' }, expect: { outcome: 'offline' } }], { fetched: { events: [{ lifecycleId: 'tmp:job', event: 'stop', whenUnavailable: 'offline' }] }, inputs: [{ lifecycleId: 'tmp:job' }] })
		expect(await statuses(engine, ids['tmp:s'])).toEqual([{ outcome: ['consistent', 'offline'] }])
		expect(await outcomeResults(engine, ids['tmp:op'])).toMatchObject({ offline: 'passed' })
	})
})

describe('invariants and focused validation', () => {
	const invariant = (outcomeKey: string, predicate: JsonObject): SemanticOperation => ({ op: 'create', kind: 'rule', alias: 'tmp:inv', data: { parent: 'tmp:f', statement: '之後一定成立。', anchors: [{ operationId: 'fetch', kind: 'invariant', outcome: outcomeKey, predicate: 'after' }], expression: { predicates: { after: { predicate } } } } })
	const row = { expect: { 'outcome': 'offline', 'after.attempts': '3' } }

	it('does not check an invariant of the outcome the model composes on a row that gives another outcome', async () => {
		// 抓到之後核准一定清掉：這一列是網路中斷，核准還在，不是反例。
		const { engine } = await workspace([row], { extra: [invariant('fetched', { op: 'eq', args: [{ noun: 'approved' }, bool(false)] })] })
		expect(withoutLifecycleChecks(await validate(engine)).filter(item => item.code === 'example.invariant_violated')).toEqual([])
	})

	it('checks an invariant of the outcome the row gives with the values after it', async () => {
		const holds = await workspace([row], { extra: [invariant('offline', { op: 'gte', args: [{ noun: 'attempts' }, int('1')] })] })
		expect(examplesFindings(await validate(holds.engine))).toEqual([])
		const report = await computeCoverage(await indexOf(holds.engine))
		expect(report.rows.find(item => item.nodeId === holds.ids['tmp:inv'])!.exampleTargets.targets.find(target => target.kind === 'invariant_anchor')!.result).toBe('passed')
		// 操作後是 3 次：上限 2 次的規則不成立。
		const broken = await workspace([row], { extra: [invariant('offline', { op: 'lte', args: [{ noun: 'attempts' }, int('2')] })] })
		expect(examplesFindings(await validate(broken.engine)).map(item => [item.code, item.kind])).toEqual([['example.invariant_violated', 'knownContradiction']])
	})

	it('agrees with the validation of the whole Workspace when only the Scenario is validated', async () => {
		const { engine, ids } = await workspace([row, { expect: { 'outcome': 'offline', 'after.attempts': '4' } }])
		const file = `semantic/scenarios/${ids['tmp:s']}.json`
		const full = (await validate(engine)).filter(item => item.file === file)
		expect(full.map(item => item.code)).toContain('example.mismatch')
		clearFocusedCache()
		expect(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))).toEqual(full)
	})
})

// 11 §6〔推得：D265、D312、D578 (3)〕：列填了環境決定的結果時，模型合成的結果沒有拿來比對。只有合成讀到的條件沒有被檢查過，它的 Rule 不算「例子求值一致」，邊界覆蓋也不記；
// 同一個定義另外被預期欄、`effect` 或 invariant 讀到時照舊算，和誰先算無關。
describe('what only the composition of such a row reads (D265, D578 (3))', () => {
	const LIMIT = (op: string) => ({ op, args: [{ noun: 'size' }, int('5')] })
	const sizes = ['0', '4', '5', '6', '9']
	const at = (size: string) => Number(size) <= 5
	type Extra = Readonly<{ findings?: readonly string[]; op?: string; table?: 'whole' | 'gap'; reader?: true; expects?: readonly unknown[]; expected?: (size: string) => Readonly<Record<string, unknown>>; fetched?: Readonly<Record<string, unknown>>; effects?: readonly unknown[]; changes?: readonly string[]; rules?: readonly SemanticOperation[]; rows?: readonly Readonly<Record<string, unknown>>[] }>

	async function measured(extra: Extra = {}) {
		const { engine } = await expressionWorkspace(cleanup)
		const { aliases: ids } = await write(engine, [
			{ op: 'create', kind: 'noun', data: noun('size', { type: 'integer', min: '0', max: '9' }) },
			{ op: 'create', kind: 'noun', data: noun('saved', { type: 'boolean' }) },
			{ op: 'create', kind: 'noun', data: noun('fits', { type: 'boolean' }, { definedBy: { predicate: 'allowed' } }) },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:job', data: JOB },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '抓取', summary: '抓取更新。' } },
			{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'fetch', title: '抓取更新', outcomes: [outcome('fetched', 'success', extra.fetched), outcome('refused', 'failure'), outcome('offline', 'failure', { source: 'environment', ...(extra.changes ? { changes: extra.changes } : {}) })] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:cond', data: { parent: 'tmp:f', statement: '太大的不抓取。', anchors: [{ operationId: 'fetch', kind: 'condition', outcome: 'refused', predicate: 'allowed' }], expression: { predicates: { allowed: { predicate: LIMIT(extra.op ?? 'lte') } } } } },
			...(extra.effects ? [{ op: 'create' as const, kind: 'rule' as const, alias: 'tmp:fx', data: { parent: 'tmp:f', statement: '網路中斷時記下來。', anchors: [{ operationId: 'fetch', kind: 'effect', outcome: 'offline' }], expression: { effects: extra.effects } } as unknown as JsonObject }] : []),
			...(extra.table ? [{ op: 'create' as const, kind: 'rule' as const, alias: 'tmp:table', data: { parent: 'tmp:f', statement: '照大小決定。', anchors: [{ operationId: 'fetch', kind: 'condition' }], decisionTable: { key: 'gate', inputs: ['size'], outputs: [{ key: 'gives', type: { outcome: true } }, { key: 'big', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'small', when: { size: { lte: '5' } }, then: { gives: 'fetched', big: false } }, ...(extra.table === 'whole' ? [{ key: 'large', when: { size: { gt: '5' } }, then: { gives: 'refused', big: true } }] : [])] } } as unknown as JsonObject }] : []),
			...(extra.reader ? [{ op: 'create' as const, kind: 'rule' as const, alias: 'tmp:reader', data: { parent: 'tmp:f', statement: '放得下的走快的那條。', decisionTable: { key: 'lane', inputs: ['allowed'], outputs: [{ key: 'fast', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'yes', when: { allowed: true }, then: { fast: true } }, { key: 'no', when: { allowed: false }, then: { fast: false } }] } } as unknown as JsonObject }] : []),
			...extra.rules ?? [],
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '網路中斷', when: ['呼叫 {{ref:fetch}}'], then: ['結束'], demonstrates: ['tmp:cond', ...(extra.table ? ['tmp:table'] : []), ...(extra.reader ? ['tmp:reader'] : []), ...(extra.effects ? ['tmp:fx'] : [])], examples: {
				inputs: ['size', 'saved', ...(extra.fetched ? [{ lifecycleId: 'tmp:job' }] : [])],
				expects: extra.expects ?? [{ outcome: true }, { after: 'saved' }],
				rows: extra.rows ?? sizes.map(size => ({ title: `大小 ${size}`, source: 'requirement', values: { size, saved: false, ...(extra.fetched ? { job: 'stopped' } : {}) }, expect: { outcome: 'offline', ...(extra.expected ?? (() => ({ 'after.saved': false })))(size) } })),
			} } } as unknown as SemanticOperation,
		])
		const report = await computeCoverage(await indexOf(engine))
		expect(examplesFindings(await validate(engine)).map(finding => finding.code)).toEqual(extra.findings ?? [])
		const row = report.rows.find(item => item.nodeId === ids['tmp:cond'])!
		const table = report.rows.find(item => item.nodeId === ids['tmp:table'])
		const cell = (alias: string) => report.rows.find(item => item.nodeId === ids[alias])?.evidence.find(item => item.kind === 'scenario')?.level
		const readerTargets = report.rows.find(item => item.nodeId === ids['tmp:reader'])?.exampleTargets.targets.map(target => target.result)
		return { readerTargets, tableLevel: table?.strongestLevel, reader: cell('tmp:reader'), effect: cell('tmp:fx'), tableEnds: table?.boundaries?.domainEnds, tableRows: table?.boundaries?.rows, table: cell('tmp:table'), level: row.strongestLevel, boundaries: row.boundaries, targets: row.exampleTargets.targets.map(target => [target.kind, target.result]) }
	}
	const covered = async (extra?: Extra) => {
		const { boundaries } = await measured(extra)
		return [boundaries?.thresholds, boundaries?.domainEnds]
	}

	it.each(['lte', 'gt'])('leaves the condition Rule at structure, whatever the condition says (%s)', async (op) => {
		const { level, targets } = await measured({ op })
		expect(level).toBe('structure')
		// 命中照記，缺預期值。
		expect(targets.map(item => item[1])).toEqual(targets.map(() => 'no_expected'))
	})

	it('does not count its values as boundary examples', async () => {
		const [thresholds, ends] = await covered()
		expect(thresholds).toMatchObject({ covered: 0 })
		expect(ends).toMatchObject({ covered: 0 })
	})

	it.each<readonly [name: string, extra: Extra]>([
		['an expected column before the outcome', { expects: ['allowed', { outcome: true }, { after: 'saved' }], expected: size => ({ 'allowed': at(size), 'after.saved': false }) }],
		['an expected column after the outcome', { expects: [{ outcome: true }, { after: 'saved' }, 'allowed'], expected: size => ({ 'after.saved': false, 'allowed': at(size) }) }],
		['an after column computed from it', { expects: [{ outcome: true }, { after: 'fits' }], expected: size => ({ 'after.fits': at(size) }) }],
		['an effect of the outcome', { changes: ['saved'], effects: [{ outcome: 'offline', set: { saved: { noun: 'fits' } } }], expected: size => ({ 'after.saved': at(size) }) }],
		['an invariant of the outcome', { expects: [{ outcome: true }], expected: () => ({}), rules: [{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '存著的大小合理。', anchors: [{ operationId: 'fetch', kind: 'invariant', outcome: 'offline', predicate: 'sane' }], expression: { predicates: { sane: { predicate: { op: 'any', args: [{ predicate: 'allowed' }, { op: 'gt', args: [{ noun: 'size' }, int('5')] }] } } } } } }] }],
		['the model giving the same outcome', { fetched: { events: [{ lifecycleId: 'tmp:job', event: 'stop', whenUnavailable: 'offline' }] }, rows: ['0', '4', '5'].map(size => ({ title: `大小 ${size}`, source: 'requirement', values: { size, saved: false, job: 'stopped' }, expect: { 'outcome': 'offline', 'after.saved': false } })) }],
	])('counts the condition when something else checks it: %s', async (_name, extra) => {
		const { level, boundaries } = await measured(extra)
		expect(level).toBe('examples')
		expect(boundaries!.domainEnds.covered).toBeGreaterThan(0)
	})

	// 給齊了輸入的表照樣看有沒有落在不可能的組合裡（D380），但是表的答案沒有和填的值比對。
	it('does not count a decision table that is only looked at for infeasible combinations', async () => {
		expect(await measured({ table: 'whole' })).toMatchObject({ level: 'structure', table: 'structure', tableRows: 0 })
		expect(await measured({ table: 'gap' })).toMatchObject({ table: 'structure', tableLevel: 'structure', tableRows: 0 })
	})

	it.each(['lte', 'gt'])('does not count the condition when such a table reads it (%s)', async (op) => {
		const { level, reader, readerTargets, boundaries } = await measured({ op, reader: true })
		expect([level, reader, boundaries!.domainEnds.covered]).toEqual(['structure', 'structure', 0])
		// 命中照記，缺預期值。
		expect(readerTargets).toEqual(['no_expected', 'no_expected'])
	})

	it('still reports a row in an infeasible combination of such a table (D379, D380)', async () => {
		const rules: readonly SemanticOperation[] = [{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '不會到 9。', decisionTable: { key: 'capped', inputs: ['size'], outputs: [{ key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'any', then: { ok: true } }], infeasible: [{ when: { size: '9' }, why: '上限是 8。' }] } } as unknown as JsonObject }]
		expect(await measured({ rules, findings: ['example.infeasible'] })).toMatchObject({ level: 'structure' })
	})

	it.each<readonly [name: string, extra: Extra, expected: object]>([
		['the output of the table that gives the outcomes', { table: 'gap', rows: ['0', '5'].map(size => ({ title: `大小 ${size}`, source: 'requirement', values: { size, saved: false }, expect: { 'outcome': 'offline', 'gate.big': false } })), expects: [{ outcome: true }, 'gate.big'] }, { table: 'examples', tableRows: 2, level: 'structure' }],
		['the output of the table that reads the condition', { reader: true, expects: [{ outcome: true }, 'lane.fast'], expected: size => ({ 'lane.fast': at(size) }) }, { reader: 'examples', level: 'examples' }],
		['the outcome, which the model gives too', { reader: true, expects: [{ outcome: true }], fetched: { events: [{ lifecycleId: 'tmp:job', event: 'stop', whenUnavailable: 'offline' }] }, rows: ['0', '4', '5'].map(size => ({ title: `大小 ${size}`, source: 'requirement', values: { size, saved: false, job: 'stopped' }, expect: { outcome: 'offline' } })) }, { reader: 'examples', level: 'examples' }],
		['the condition itself', { reader: true, expects: [{ outcome: true }, 'allowed'], expected: size => ({ allowed: at(size) }) }, { reader: 'structure', level: 'examples' }],
		['an invariant, after the table was looked at', { reader: true, rules: [{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '快的就是放得下的。', anchors: [{ operationId: 'fetch', kind: 'invariant', outcome: 'offline', predicate: 'same' }], expression: { predicates: { same: { predicate: { op: 'eq', args: [{ output: 'lane.fast' }, { noun: 'fits' }] } } } } } }] }, { reader: 'examples', level: 'examples' }],
		['an effect whose value an invariant reads', { changes: ['saved'], effects: [{ outcome: 'offline', set: { saved: { noun: 'fits' } } }], expects: [{ outcome: true }], expected: () => ({}), rules: [{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '記下來的是放不放得下。', anchors: [{ operationId: 'fetch', kind: 'invariant', outcome: 'offline', predicate: 'same' }], expression: { predicates: { same: { predicate: { op: 'any', args: [{ op: 'eq', args: [{ noun: 'saved' }, bool(true)] }, { op: 'gt', args: [{ noun: 'size' }, int('5')] }] } } } } } }] }, { effect: 'examples', level: 'examples' }],
		['an effect, before the table was looked at', { reader: true, changes: ['saved'], effects: [{ outcome: 'offline', set: { saved: { noun: 'fits' } } }], expected: size => ({ 'after.saved': at(size) }) }, { reader: 'structure', effect: 'examples', level: 'examples' }],
	])('counts what the row compares with a value: %s', async (_name, extra, expected) => {
		expect(await measured(extra)).toMatchObject(expected)
	})

	// 一般的列照舊（docs/plan/strictness.md 第 67 項）。
	it('still counts such a table on a row whose outcome the model gives', async () => {
		const rows = sizes.map(size => ({ title: `大小 ${size}`, source: 'requirement', values: { size, saved: false }, expect: { outcome: at(size) ? 'fetched' : 'refused' } }))
		expect(await measured({ reader: true, expects: [{ outcome: true }], rows })).toMatchObject({ reader: 'examples', level: 'examples' })
	})

	it('does not count an effect that only a table of such an invariant reads', async () => {
		const extra: Extra = { changes: ['saved'], effects: [{ outcome: 'offline', set: { saved: { noun: 'fits' } } }], expects: [{ outcome: true }], expected: () => ({}), rules: [
			{ op: 'create', kind: 'noun', data: noun('paused', { type: 'boolean' }) },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '照存著的決定。', decisionTable: { key: 'kept', inputs: ['saved'], outputs: [{ key: 'yes', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'on', when: { saved: true }, then: { yes: true } }, { key: 'off', when: { saved: false }, then: { yes: false } }] } } as unknown as JsonObject },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '沒有一起發生。', anchors: [{ operationId: 'fetch', kind: 'invariant', outcome: 'offline', predicate: 'apart' }], expression: { predicates: { apart: { predicate: { op: 'any', args: [{ op: 'eq', args: [{ output: 'kept.yes' }, bool(true)] }, { op: 'eq', args: [{ noun: 'paused' }, bool(true)] }] } } } } } },
		] }
		const { level, effect, boundaries } = await measured(extra)
		expect([level, effect, boundaries!.domainEnds.covered, boundaries!.thresholds.covered]).toEqual(['structure', 'structure', 0, 0])
	})

	it('does not count what an invariant reads when the row is left out of it', async () => {
		// `paused` 這張例子表沒有給：invariant 求不出，這一列依位置排除（D355），讀到的表、`effect` 和條件都沒有比對。
		const extra: Extra = { table: 'whole', changes: ['saved'], effects: [{ outcome: 'offline', set: { saved: { noun: 'fits' } } }], expects: [{ outcome: true }, { after: 'size' }], expected: size => ({ 'after.size': size }), rules: [
			{ op: 'create', kind: 'noun', data: noun('paused', { type: 'boolean' }) },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '沒有一起發生。', anchors: [{ operationId: 'fetch', kind: 'invariant', outcome: 'offline', predicate: 'apart' }], expression: { predicates: { apart: { predicate: { op: 'any', args: [{ op: 'eq', args: [{ noun: 'saved' }, bool(true)] }, { op: 'eq', args: [{ output: 'gate.big' }, bool(true)] }, { op: 'eq', args: [{ noun: 'paused' }, bool(true)] }] } } } } } },
		] }
		expect(await measured(extra)).toMatchObject({ level: 'structure', table: 'structure', tableRows: 0, effect: 'structure' })
	})

	it('counts the value of a formula only when something else reads it', async () => {
		// 表讀的 `paused` 這張例子表沒有給，合成只算到 `same` 那一欄。
		const partial: readonly SemanticOperation[] = [
			{ op: 'create', kind: 'noun', data: noun('paused', { type: 'boolean' }) },
			{ op: 'create', kind: 'rule', alias: 'tmp:table', data: { parent: 'tmp:f', statement: '暫停時不抓取。', anchors: [{ operationId: 'fetch', kind: 'condition' }], expression: { formulas: { same: { type: { type: 'integer', min: '0', max: '9' }, expression: { op: 'add', args: [{ noun: 'size' }, int('0')] } } } }, decisionTable: { key: 'gate', inputs: ['same', 'paused'], outputs: [{ key: 'gives', type: { outcome: true } }], hitPolicy: 'unique', rules: [{ key: 'on', when: { paused: false }, then: { gives: 'fetched' } }, { key: 'off', when: { paused: true, same: { gte: '0' } }, then: { gives: 'refused' } }] } } } as unknown as SemanticOperation,
		]
		expect((await measured({ rules: partial })).tableEnds).toMatchObject({ covered: 0 })
		for (const expects of [['same', { outcome: true }], [{ outcome: true }, 'same']]) {
			const { tableEnds } = await measured({ rules: partial, expects, expected: size => ({ same: size }) })
			expect(tableEnds!.covered).toBe(tableEnds!.total)
		}
	})

	it('does not count the condition for an invariant that does not read it', async () => {
		const { level } = await measured({ expects: [{ outcome: true }], expected: () => ({}), rules: [{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '沒有存下來。', anchors: [{ operationId: 'fetch', kind: 'invariant', outcome: 'offline', predicate: 'unsaved' }], expression: { predicates: { unsaved: { predicate: { op: 'eq', args: [{ noun: 'saved' }, bool(false)] } } } } } }] })
		expect(level).toBe('structure')
	})
})
