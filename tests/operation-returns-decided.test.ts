import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { buildHandoffContext } from '../src/platform/handoff/context'
import { computeImpact } from '../src/platform/impact/impact'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { checkOperationInvariant, invariantSubject } from '../src/platform/semantic/operation-conclusions'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace, indexOf, revisionOf, stored, validate, write } from './support/expressions'
import { restore, softDelete } from './support/semantic'

// 驗收依據：D515（docs/rfc/decisions.md，11 §2、§7.3、§7.4）。
// (1) 有 `definedBy` 的回傳名詞，操作前、操作後都照定義算：「剩餘額度」由「上限」和「已用」算出來，操作回傳它，condition 也可以看它。條件、權限、`effect`、例子表和一般由定義算出的名詞相同。
//     定義（遞移）讀到這個操作回傳的其他資料時，操作前沒有值，讀它是 B 級；訊息說出是經過哪個名詞讀到的。invariant 讀到這個操作回傳的名詞時，不論有沒有 `definedBy`，都不假設操作前成立：回傳的資料只屬於這一次呼叫。
// (2) 一個操作回傳的名詞，別的操作不能列在 `changes`（B 級）；可以列在 `params`，有 `definedBy` 的除外。例：「建立匯出」回傳「下載代碼」，「下載」把它當參數；要記下最後用過的代碼，另外寫一個名詞。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

type Extra = Readonly<Record<string, unknown>>
const noun = (key: string, type: unknown, extra: Extra = {}): SemanticOperation => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type, ...extra } }) as never
const computed = (key: string, definedBy: unknown, type: unknown = { type: 'integer' }) => noun(key, type, { definedBy })
const operation = (key: string, outcomes: readonly unknown[], params?: readonly string[]): SemanticOperation => ({ op: 'create', kind: 'operation', alias: `tmp:${key}`, data: { key, title: key, ...(params ? { params } : {}), outcomes } }) as never
const rule = (alias: string, data: Extra): SemanticOperation => ({ op: 'create', kind: 'rule', alias: `tmp:${alias}`, data: { parent: 'tmp:f', statement: `${alias}。`, ...data } }) as never
const feature = (alias: string): SemanticOperation => ({ op: 'create', kind: 'feature', alias: `tmp:${alias}`, data: { title: alias, summary: alias } })
const outcome = (key: string, kind: 'success' | 'failure', extra: Extra = {}) => ({ key, code: key.toUpperCase(), title: key, kind, ...extra })
const int = (value: string) => ({ literal: { type: 'integer', value } })
const formulas = (entries: Extra) => ({ formulas: Object.fromEntries(Object.entries(entries).map(([key, expression]) => [key, { type: { type: 'integer' }, expression }])) })
const atLeast = (left: unknown, right: unknown) => ({ op: 'gte', args: [left, right] })
const sub = (left: unknown, right: unknown) => ({ op: 'sub', args: [left, right] })
/** 錨在 `consume` 上、連到自己的 Predicate 的 Rule。 */
const onConsume = (alias: string, kind: string, at: string, predicate: unknown) => rule(alias, { anchors: [{ operationId: 'consume', kind, outcome: at, predicate: `${alias}Holds` }], expression: { predicates: { [`${alias}Holds`]: { predicate } } } })
const effect = (alias: string, set: Extra) => rule(alias, { anchors: [{ operationId: 'consume', kind: 'effect', outcome: 'accepted' }], expression: { effects: [{ outcome: 'accepted', set }] } })

async function workspace(operations: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	return { engine, ids: (await write(engine, operations)).aliases }
}
type Engine = Awaited<ReturnType<typeof workspace>>['engine']
const pick = (list: readonly ValidationDiagnostic[], prefixes: readonly string[]) => list.filter(item => item.kind !== 'information' && prefixes.some(prefix => item.code.startsWith(prefix)))
const problems = (list: readonly ValidationDiagnostic[]) => pick(list, ['example.', 'anchor.', 'effect.', 'operation.', 'expression.', 'semantic.', 'validation.', 'noun.'])
const shape = (list: readonly ValidationDiagnostic[]) => list.map(item => [item.level, item.code, item.path])

/** 剩餘額度 = 上限 − 已用。用掉 `amount`：超過剩餘額度是 `exceeded`，其他是 `accepted`；`accepted` 回傳剩餘額度。 */
const QUOTA = (outcomes: readonly unknown[] = [outcome('exceeded', 'failure'), outcome('accepted', 'success', { changes: ['used'], returns: ['remaining'] })]): readonly SemanticOperation[] => [
	feature('f'),
	noun('quota', { type: 'integer', min: '0', max: '100' }),
	noun('used', { type: 'integer', min: '0', max: '200' }),
	noun('amount', { type: 'integer', min: '1', max: '10' }),
	computed('remaining', { formula: 'remainingFormula' }),
	rule('definition', { expression: formulas({ remainingFormula: sub({ noun: 'quota' }, { noun: 'used' }) }) }),
	operation('consume', outcomes, ['amount']),
]
const withinQuota = onConsume('within', 'condition', 'exceeded', atLeast({ noun: 'remaining' }, { noun: 'amount' }))
const useIt = effect('use', { used: { op: 'add', args: [{ noun: 'used' }, { noun: 'amount' }] } })

type Row = Readonly<{ values: Extra; expect: Extra }>
const scenario = (rows: readonly Row[], extra: Readonly<{ inputs?: readonly string[]; expects?: readonly unknown[]; demonstrates?: string }> = {}): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: {
	title: '用額度',
	when: ['呼叫 {{ref:consume}}'],
	then: ['結果是 {{value:outcome}}'],
	demonstrates: [extra.demonstrates ?? 'tmp:within'],
	examples: { inputs: extra.inputs ?? ['quota', 'used', 'amount'], expects: extra.expects ?? [{ outcome: true }, { after: 'remaining' }], rows: rows.map((row, at) => ({ title: `第 ${at} 列`, source: 'requirement', ...row })) },
} }) as never
const statuses = async (engine: Engine, id: string) => (await readSemanticNodeById(engine, id)).view!.examples!.rows!.map(row => Object.fromEntries(row.expects.map(item => [item.display, [item.status, item.actual]])))

describe('a returned noun with definedBy has a value before the operation (D515 (1))', () => {
	it('is read by a condition, a permission and an effect like any computed noun', async () => {
		const { engine } = await workspace([
			...QUOTA([outcome('exceeded', 'failure'), outcome('forbidden', 'failure'), outcome('accepted', 'success', { changes: ['used'], returns: ['remaining'] })]),
			withinQuota,
			onConsume('allowed', 'permission', 'forbidden', atLeast({ noun: 'remaining' }, int('1'))),
			// 剩下的全部用掉。
			effect('use', { used: { op: 'add', args: [{ noun: 'used' }, { noun: 'remaining' }] } }),
		])
		// 沒有剩下的時候一定超過上限，先給的是 exceeded，所以 forbidden 選不到（D531）。
		expect(problems(await validate(engine))).toMatchObject([{ code: 'operation.outcome_never_selected', path: '/outcomes/1' }])
	})

	it('decides the outcome from the value before, and compares the value after', async () => {
		const { engine, ids } = await workspace([...QUOTA(), withinQuota, useIt, scenario([
			// 操作前剩 2：用 2 可以，操作後剩 0。
			{ values: { quota: '10', used: '8', amount: '2' }, expect: { 'outcome': 'accepted', 'after.remaining': '0' } },
			// 用 3 超過。`exceeded` 沒有回傳它，操作後仍照定義算：已用沒變，還是 2。
			{ values: { quota: '10', used: '8', amount: '3' }, expect: { 'outcome': 'exceeded', 'after.remaining': '2' } },
			// 操作前的值當成操作後的：不符。
			{ values: { quota: '10', used: '8', amount: '1' }, expect: { 'outcome': 'accepted', 'after.remaining': '2' } },
		])])
		expect(await statuses(engine, ids['tmp:s']!)).toEqual([
			{ 'outcome': ['consistent', 'accepted'], 'after.remaining': ['consistent', '0'] },
			{ 'outcome': ['consistent', 'exceeded'], 'after.remaining': ['consistent', '2'] },
			{ 'outcome': ['consistent', 'accepted'], 'after.remaining': ['mismatch', '1'] },
		])
		expect(problems(await validate(engine)).map(item => [item.kind, item.code, item.path])).toEqual([['knownContradiction', 'example.mismatch', expect.stringContaining('/examples/rows/2/')]])
	})

	it('is not an input column, for the ordinary reason, reported once', async () => {
		const { engine } = await workspace([...QUOTA(), withinQuota, useIt, scenario([{ values: { quota: '10', used: '8', amount: '2', remaining: '2' }, expect: { outcome: 'accepted' } }], { inputs: ['quota', 'used', 'amount', 'remaining'], expects: [{ outcome: true }] })])
		const found = pick(await validate(engine), ['example.column_kind'])
		expect(shape(found)).toEqual([['error', 'example.column_kind', '/examples/inputs/3/source']])
		expect(found[0]!.message).toContain('computed by its definedBy')
	})

	it('decides the outcome in a decision table that looks at it', async () => {
		const { engine, ids } = await workspace([...QUOTA(), useIt, rule('table', { anchors: [{ operationId: 'consume', kind: 'condition' }], decisionTable: { key: 'decides', inputs: ['remaining'], outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', rules: [
			{ key: 'some', when: { remaining: { gte: '1' } }, then: { result: 'accepted' } }, { key: 'none', when: { remaining: { lt: '1' } }, then: { result: 'exceeded' } },
		] } }), scenario([
			{ values: { quota: '10', used: '9', amount: '1' }, expect: { 'outcome': 'accepted', 'after.remaining': '0' } },
			{ values: { quota: '10', used: '10', amount: '1' }, expect: { 'outcome': 'exceeded', 'after.remaining': '0' } },
		], { demonstrates: 'tmp:table' })])
		expect(pick(await validate(engine), ['anchor.', 'example.'])).toEqual([])
		expect((await statuses(engine, ids['tmp:s']!)).map(row => row.outcome)).toEqual([['consistent', 'accepted'], ['consistent', 'exceeded']])
	})
})

describe('reading what the operation returns through a definition (D515 (1))', () => {
	/** `receipt` 是回傳的、沒有 `definedBy`；`left` = 上限 − receipt，`half` = left − 1。 */
	const receiptQuota = (returns: readonly string[] = ['receipt']) => [
		...QUOTA([outcome('exceeded', 'failure'), outcome('accepted', 'success', { changes: ['used'], returns }), outcome('forbidden', 'failure')]),
		noun('receipt', { type: 'integer', min: '0', max: '100' }),
		computed('left', { formula: 'leftFormula' }),
		computed('half', { formula: 'halfFormula' }),
		rule('more', { expression: formulas({ leftFormula: sub({ noun: 'quota' }, { noun: 'receipt' }), halfFormula: sub({ noun: 'left' }, int('1')) }) }),
		effect('give', { receipt: { noun: 'amount' } }),
	]
	const messages = async (operations: readonly SemanticOperation[], code: string) => {
		const { engine, ids } = await workspace(operations)
		return { ids, found: pick(await validate(engine), [code]) }
	}

	it.each([
		['directly', 'receipt', 'reads receipt, which an outcome'],
		['through one noun', 'left', 'reads left, which is computed from receipt, which an outcome'],
		['through two nouns', 'half', 'reads half, which is computed from left, which is computed from receipt, which an outcome'],
	])('blocks a condition that reads it %s, and names the way', async (_title, read, says) => {
		const { ids, found } = await messages([...receiptQuota(), onConsume('look', 'condition', 'exceeded', atLeast({ noun: read }, { noun: 'amount' }))], 'anchor.operation_reads')
		expect(found.map(item => [item.level, item.code, item.path, item.target])).toEqual([['error', 'anchor.operation_reads_returned_noun', '/anchors/0/predicate', ids['tmp:receipt']]])
		expect(found[0]!.message).toContain(says)
	})

	it('blocks a permission that reads a returned computed noun whose definition reads it', async () => {
		const { ids, found } = await messages([...receiptQuota(['receipt', 'left']), onConsume('look', 'permission', 'forbidden', atLeast({ noun: 'left' }, int('0')))], 'anchor.operation_reads')
		expect(found.map(item => [item.level, item.target])).toEqual([['error', ids['tmp:receipt']]])
		expect(found[0]!.message).toContain('reads left, which is computed from receipt')
	})

	it.each([['left', 'receipt'], ['receipt', 'left']])('says it directly when the Predicate reads it both ways (%s, %s)', async (first, second) => {
		const { found } = await messages([...receiptQuota(), onConsume('look', 'condition', 'exceeded', atLeast({ noun: first }, { noun: second }))], 'anchor.operation_reads')
		expect(found).toHaveLength(1)
		expect(found[0]!.message).toContain('reads receipt, which an outcome')
	})

	it('blocks an effect that reads it through a noun, and names the way', async () => {
		const { ids, found } = await messages([...receiptQuota(), effect('use', { used: { noun: 'left' } })], 'effect.reads')
		expect(found.map(item => [item.level, item.code, item.path, item.target])).toEqual([['error', 'effect.reads_returned_noun', `/expression/effects/0/set/${ids['tmp:used']}/noun`, ids['tmp:receipt']]])
		expect(found[0]!.message).toContain('reads left, which is computed from receipt, which the operation')
	})

	it('names the noun computed by a decision table output', async () => {
		const { found } = await messages([
			...receiptQuota(),
			computed('level', { output: 'levels.value' }),
			rule('levels', { decisionTable: { key: 'levels', inputs: ['receipt'], outputs: [{ key: 'value', type: { type: 'integer' } }], hitPolicy: 'unique', rules: [{ key: 'all', when: {}, then: { value: '1' } }] } }),
			onConsume('look', 'condition', 'exceeded', atLeast({ noun: 'level' }, { noun: 'amount' })),
		], 'anchor.operation_reads')
		expect(found.map(item => item.message)).toEqual([expect.stringContaining('reads level, which is computed from receipt, which an outcome')])
	})
})

describe('invariants on a returned noun (D515 (1))', () => {
	const verdictOf = async (engine: Engine, id: string) => {
		const index = await indexOf(engine)
		return (await checkOperationInvariant(indexWorld(index), invariantSubject(indexWorld(index), id, 0)!, indexLifecycleResolver(index))).verdict
	}
	const notNegative = (at: string, read = 'remaining') => onConsume('inv', 'invariant', at, atLeast({ noun: read }, int('0')))

	/** `twice` = `amount` 的兩倍，2 到 20。只讀這一次呼叫的資料，沒有條件。 */
	const TWICE = (outcomes: readonly unknown[]) => [
		feature('f'), noun('amount', { type: 'integer', min: '1', max: '10' }), computed('twice', { formula: 'twiceFormula' }),
		rule('definition', { expression: formulas({ twiceFormula: { op: 'add', args: [{ noun: 'amount' }, { noun: 'amount' }] } }) }),
		operation('consume', outcomes, ['amount']),
		onConsume('inv', 'invariant', 'accepted', atLeast(int('5'), { noun: 'twice' })),
	]

	it('finds the call that breaks it when everything it reads belongs to that call', async () => {
		// `amount` 是 3 以上時 `twice` 超過 5。假設「操作前 twice <= 5」的話前提就是結論，會證出錯的成立。
		const { engine, ids } = await workspace(TWICE([outcome('accepted', 'success', { returns: ['twice'] })]))
		const verdict = await verdictOf(engine, ids['tmp:inv']!)
		expect(verdict).toMatchObject({ status: 'counterexample' })
		expect(Number((verdict as unknown as { inputs: Record<string, unknown> }).inputs[ids['tmp:amount']!])).toBeGreaterThan(2)
		const found = pick(await validate(engine), ['anchor.effect_breaks'])
		expect(found.map(item => [item.kind, item.path])).toEqual([['knownContradiction', '/anchors/0']])
		expect(found[0]!.message).not.toContain('before the operation')
		expect(found[0]!.message).toContain(ids['tmp:amount']!)
	})

	it('finds it after an outcome that does not return the noun either', async () => {
		// 沒有條件，所以選到的一定是 `accepted`；回傳 `twice` 的是另一個結果。
		const { engine, ids } = await workspace(TWICE([outcome('exceeded', 'failure', { returns: ['twice'] }), outcome('accepted', 'success')]))
		expect(await verdictOf(engine, ids['tmp:inv']!)).toMatchObject({ status: 'counterexample' })
	})

	it('leaves it unfinished when only stored data that already breaks it does', async () => {
		// `exceeded` 什麼都不改，但資料本身准許已用超過上限：剩餘額度會是負的。分不出是矛盾還是不該有的資料。
		const { engine, ids } = await workspace([...QUOTA([outcome('exceeded', 'failure', { returns: ['remaining'] }), outcome('accepted', 'success', { changes: ['used'] })]), withinQuota, useIt, notNegative('exceeded')])
		expect(await verdictOf(engine, ids['tmp:inv']!)).toMatchObject({ status: 'incomplete', reason: expect.stringContaining('remaining, which the operation returns') })
	})

	it('proves it from the value after the effect, also after an outcome that does not return it', async () => {
		for (const returning of ['accepted', 'exceeded']) {
			const { engine, ids } = await workspace([...QUOTA([outcome('exceeded', 'failure', returning === 'exceeded' ? { returns: ['remaining'] } : {}), outcome('accepted', 'success', { changes: ['used'], ...(returning === 'accepted' ? { returns: ['remaining'] } : {}) })]), withinQuota, useIt, notNegative('accepted')])
			expect(await verdictOf(engine, ids['tmp:inv']!), returning).toEqual({ status: 'proved' })
		}
	})

	it('finds the effect that breaks it', async () => {
		// 沒有條件：用掉的可以超過剩下的。
		const { engine, ids } = await workspace([...QUOTA(), useIt, notNegative('accepted')])
		expect(await verdictOf(engine, ids['tmp:inv']!)).toMatchObject({ status: 'counterexample' })
		expect(pick(await validate(engine), ['anchor.effect_breaks']).map(item => item.message)).toEqual([expect.stringContaining('the effects of the outcome make the Predicate invHolds false after')])
	})

	/** `gap` = 餘額 − receipt；receipt 只有操作後有值，效果把它設成 0。餘額可以是負的，所以操作後 `gap >= 0` 不一定成立。 */
	const GAP = (returns: readonly string[]) => [
		...QUOTA([outcome('exceeded', 'failure'), outcome('accepted', 'success', { returns })]),
		noun('credit', { type: 'integer', min: '-5', max: '100' }),
		noun('receipt', { type: 'integer', min: '0', max: '100' }),
		computed('gap', { formula: 'gapFormula' }),
		rule('gapRule', { expression: formulas({ gapFormula: sub({ noun: 'credit' }, { noun: 'receipt' }) }) }),
		effect('give', { receipt: int('0') }),
		notNegative('accepted', 'gap'),
	]

	it.each([[['receipt']], [['receipt', 'gap']]])('does not assume it when the definition reads a value that exists only after (returns %j)', async (returns) => {
		const { engine, ids } = await workspace(GAP(returns))
		// 假設「操作前 gap >= 0」的話，receipt 不是負的會推出餘額不是負的，就會證出錯的成立。
		expect(await verdictOf(engine, ids['tmp:inv']!)).toMatchObject({ status: 'incomplete', reason: expect.stringMatching(/receipt.*, which the operation returns/) })
	})

	it('proves nothing when the definition cannot be used', async () => {
		// 定義繞回自己；`exceeded` 什麼都不改，把它當成一般的名詞就會因為「操作前成立」而證出來。
		const cyclic = QUOTA().filter(item => (item as { alias?: string }).alias !== 'tmp:definition')
		const { engine, ids } = await workspace([...cyclic, rule('definition', { expression: formulas({ remainingFormula: sub({ noun: 'remaining' }, int('0')) }) }), notNegative('exceeded')])
		expect(pick(await validate(engine), ['semantic.dependency_cycle']).length).toBeGreaterThan(0)
		expect(await verdictOf(engine, ids['tmp:inv']!)).toMatchObject({ status: 'skipped', reason: 'unverifiable', detail: expect.stringContaining('does not resolve') })
	})

	it('says in the evidence whether the Predicate is assumed before the operation', async () => {
		const evidenceOf = async (operations: readonly SemanticOperation[]) => {
			const { engine, ids } = await workspace(operations)
			return (await computeCoverage(await indexOf(engine))).rows.find(item => item.nodeId === ids['tmp:inv'])!.evidence.find(item => item.kind === 'invariant_anchor')!
		}
		const evidence = (returns: Extra) => evidenceOf([...QUOTA([outcome('exceeded', 'failure'), outcome('accepted', 'success', { changes: ['used'], ...returns })]), withinQuota, useIt, notNegative('accepted'), scenario([{ values: { quota: '10', used: '8', amount: '2' }, expect: { 'outcome': 'accepted', 'after.remaining': '0' } }], { demonstrates: 'tmp:inv' })])
		const [returned, plain] = [await evidence({ returns: ['remaining'] }), await evidence({})]
		expect([returned.level, plain.level]).toEqual(['proved', 'proved'])
		expect(returned.assumptions.join(' ')).toContain('nothing is assumed about the Predicate before the operation')
		expect(returned.claim).not.toContain('satisfies the Predicate before')
		expect(plain.assumptions.join(' ')).toContain('the Predicate holds before the operation')
	})
})

/** 建立匯出回傳下載代碼；下載把它當參數。 */
const EXPORT = (download: Readonly<{ params?: readonly string[]; changes?: readonly string[] }> = { params: ['downloadCode'] }): readonly SemanticOperation[] => [
	feature('f'), feature('g'),
	noun('downloadCode', { type: 'text' }),
	noun('lastDownloadCode', { type: 'text' }),
	operation('createExport', [outcome('created', 'success', { returns: ['downloadCode'] })]),
	operation('download', [outcome('missing', 'failure'), outcome('downloaded', 'success', { changes: download.changes ?? [] })], download.params),
	// 兩個 Feature 各有一條錨在其中一個操作上的 Rule（交接的範圍）。
	{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '建立。', anchors: [{ operationId: 'createExport', kind: 'effect', outcome: 'created' }] } } as never,
	{ op: 'create', kind: 'rule', data: { parent: 'tmp:g', statement: '下載。', anchors: [{ operationId: 'download', kind: 'condition', outcome: 'missing' }] } } as never,
]
const CROSS = ['operation.changes_returned', 'operation.param_computed']

describe('a noun one operation returns is not stored by another (D515 (2))', () => {
	const cross = async (engine: Engine) => pick(await validate(engine), CROSS)

	it('may be a param of another operation, and what was used last is another noun', async () => {
		const { engine } = await workspace([
			...EXPORT({ params: ['downloadCode'], changes: ['lastDownloadCode'] }),
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:g', statement: '記下來。', anchors: [{ operationId: 'download', kind: 'effect', outcome: 'downloaded' }], expression: { effects: [{ outcome: 'downloaded', set: { lastDownloadCode: { noun: 'downloadCode' } } }] } } } as never,
		])
		expect(problems(await validate(engine)).filter(item => item.level === 'error')).toEqual([])
	})

	it('is blocked in the changes of another operation, and both operations say so', async () => {
		const { engine, ids } = await workspace(EXPORT({ changes: ['lastDownloadCode', 'downloadCode'] }))
		const found = await cross(engine)
		expect(found.map(item => [item.level, item.code, item.node, item.path, item.target]).sort()).toEqual([
			['error', 'operation.changes_returned_noun', ids['tmp:createExport'], '/outcomes/0/returns/0', ids['tmp:downloadCode']],
			['error', 'operation.changes_returned_noun', ids['tmp:download'], '/outcomes/1/changes/1', ids['tmp:downloadCode']],
		].sort())
		const at = found.find(item => item.node === ids['tmp:download'])!
		expect(at.message).toContain('downloadCode, which the operation createExport returns')
		expect(at.message).toContain('Store it in another noun')
		expect(found.find(item => item.node === ids['tmp:createExport'])!.message).toContain('which the operation download lists in the changes')
	})

	it('does not count a soft-deleted operation on either side', async () => {
		for (const deleted of ['tmp:createExport', 'tmp:download']) {
			const { engine, ids } = await workspace(EXPORT({ changes: ['downloadCode'] }))
			await softDelete(engine, 'operation', ids[deleted]!)
			clearDerivedIndexCache()
			expect(await cross(engine), deleted).toEqual([])
			await restore(engine, 'operation', ids[deleted]!)
			clearDerivedIndexCache()
			expect(await cross(engine), deleted).toHaveLength(2)
		}
	})

	it('lets two operations return the same noun, and names both when a third changes it', async () => {
		const { engine, ids } = await workspace([...EXPORT(), operation('copyExport', [outcome('copied', 'success', { returns: ['downloadCode'] })])])
		expect(await cross(engine)).toEqual([])
		await write(engine, [operation('store', [outcome('saved', 'success', { changes: ['downloadCode'] })])])
		clearDerivedIndexCache()
		const found = await cross(engine)
		expect(found).toHaveLength(3)
		const at = found.find(item => item.path === '/outcomes/0/changes/0')!
		for (const key of ['createExport', 'copyExport']) expect(at.message).toContain(key)
		expect(at.message).toContain('return:')
		expect(at.target).toBe(ids['tmp:downloadCode'])
	})

	it('is not a param when it has definedBy: its definition decides the value', async () => {
		const withDefined = (extra: readonly SemanticOperation[]) => workspace([...QUOTA(), withinQuota, useIt, ...extra])
		const { engine, ids } = await withDefined([operation('report', [outcome('shown', 'success')], ['amount', 'remaining'])])
		const found = await cross(engine)
		expect(found.map(item => [item.level, item.code, item.node, item.path, item.target]).sort()).toEqual([
			['error', 'operation.param_computed_returned_noun', ids['tmp:consume'], '/outcomes/1/returns/0', ids['tmp:remaining']],
			['error', 'operation.param_computed_returned_noun', ids['tmp:report'], '/params/1', ids['tmp:remaining']],
		].sort())
		expect(found.find(item => item.node === ids['tmp:report'])!.message).toContain('remaining is computed by its definedBy, and the operation consume returns it')
		// 沒有列在參數裡、只是也回傳它：可以。
		expect(await cross((await withDefined([operation('report', [outcome('shown', 'success', { returns: ['remaining'] })])])).engine)).toEqual([])
	})

	it('finds the same when only one of the two operations is validated, whichever was written', async () => {
		const focusedOn = async (engine: Engine, id: string) => {
			clearFocusedCache()
			return engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [`semantic/operations/${id}.json`]))
		}
		for (const [operations, keys] of [[EXPORT({ changes: ['downloadCode'] }), ['tmp:createExport', 'tmp:download']], [[...QUOTA(), withinQuota, operation('report', [outcome('shown', 'success')], ['remaining'])], ['tmp:consume', 'tmp:report']]] as const) {
			const { engine, ids } = await workspace(operations)
			const full = await validate(engine)
			for (const key of keys) {
				const file = `semantic/operations/${ids[key]}.json`
				const focused = await focusedOn(engine, ids[key]!)
				expect(focused, key).toEqual(full.filter(item => item.file === file))
				expect(pick(focused, CROSS), key).toHaveLength(1)
			}
		}
	})

	it('blocks the handoff of either operation', async () => {
		const blocking = async (operations: readonly SemanticOperation[], scope: string) => {
			const { engine, ids } = await workspace(operations)
			const context = await buildHandoffContext({ index: await indexOf(engine), policy: PRODUCT_IMPACT_POLICY, source: { branch: 'main' }, scope: ids[scope]!, gitCommit: '0'.repeat(40), threads: async () => [] })
			return context.readiness.blocking.map(entry => [entry.kind, entry.finding.code])
		}
		for (const scope of ['tmp:f', 'tmp:g']) {
			expect(await blocking(EXPORT(), scope), scope).toEqual([])
			expect(await blocking(EXPORT({ changes: ['downloadCode'] }), scope), scope).toEqual([['validationError', 'operation.changes_returned_noun']])
		}
	})

	it('reaches the Rules of both operations from a change of the noun', async () => {
		const { engine, ids } = await workspace(EXPORT())
		const base = await indexOf(engine)
		const code = ids['tmp:downloadCode']!
		const data = await stored(engine, 'noun', code)
		await write(engine, [{ op: 'update', id: code, data: { ...data, type: { type: 'integer' } } as JsonObject as never }], { [code]: await revisionOf(engine, 'noun', code) })
		const reached = computeImpact(await indexOf(engine), [code], PRODUCT_IMPACT_POLICY, new Set(), base).map(node => node.id)
		expect(reached).toEqual(expect.arrayContaining([ids['tmp:createExport'], ids['tmp:download']]))
	})
})
