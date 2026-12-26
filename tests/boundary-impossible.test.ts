import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { coverageWithoutDecisions } from '../src/platform/handoff/context'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { claimGate } from '../src/platform/semantic/claim-plan'
import { claimsSettled, requestClaims } from '../src/platform/semantic/claim-runner'
import { clearCoverageCaches, computeCoverage, type CoverageReport } from '../src/platform/semantic/coverage'
import { clearNameCache } from '../src/platform/semantic/names'
import { holdClaims } from './support/claims'
import { expressionWorkspace, indexOf, useSlicedClaims, validate, write } from './support/expressions'
import { HEAVY_TEST_TIMEOUT_MS } from './support/timeouts'

// 驗收依據：D538（修訂 D426 (2)、D328），11 §6「邊界覆蓋」。
// (1) 缺的點全部證明了哪一列都落不上去時，不報 `example.boundary_uncovered`，也不算進門檻和端點的總數；主張寫出扣掉幾個。
// (2) 只有一部分證明了、證不出來、還沒算完的照舊報、照舊算；算完之後同一份內容要更新。
// (3) 證明的前提比例子列窄時不扣：定義求不出值的列、宣告不可能的組合、操作後指不到任何一筆的參照。這些列真的蓋得到。
// (4) 名詞的端點照舊報。
// (5) 覆蓋、依據、層級、範例的目標都不變。

const cleanup: string[] = []
afterEach(async () => {
	useSlicedClaims()
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearCoverageCaches()
})

const integer = (min: number, max: number) => ({ type: 'integer', min: String(min), max: String(max) })
const int = (value: number) => ({ literal: { type: 'integer', value: String(value) } })
const cmp = (op: string, left: unknown, right: unknown) => ({ op, args: [left, right] })
const noun = (key: string, type: unknown, extra: Readonly<Record<string, unknown>> = {}) => ({ op: 'create', kind: 'noun', alias: `tmp:${key}`, data: { key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type, ...extra } }) as unknown as SemanticOperation
const rule = (data: Readonly<Record<string, unknown>>, alias = 'tmp:r') => ({ op: 'create', kind: 'rule', alias, data: { parent: 'tmp:f', statement: `${alias.slice(4)} 的規則。`, ...data } }) as unknown as SemanticOperation
const scenario = (examples: Readonly<Record<string, unknown>>, when = '看結果') => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '例子', when: [when], then: ['看到結果'], demonstrates: ['tmp:r'], examples } }) as unknown as SemanticOperation
const row = (values: unknown, expected: unknown) => ({ source: 'requirement', values, expect: expected })
const FEATURE: SemanticOperation = { op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '功能', summary: '功能。' } }

async function workspace(operations: readonly SemanticOperation[]) {
	const { engine } = await expressionWorkspace(cleanup)
	const ids = (await write(engine, [FEATURE, ...operations])).aliases
	expect((await validate(engine)).filter(item => item.level === 'error')).toEqual([])
	return { index: await indexOf(engine), ids }
}
const of = (report: CoverageReport, ruleId: string) => {
	const { boundaries } = report.rows.find(item => item.nodeId === ruleId)!
	return { boundaries: boundaries!, findings: report.findings.filter(item => item.code === 'example.boundary_uncovered' && item.nodeId === ruleId) }
}
const boundaries = async (operations: readonly SemanticOperation[]) => {
	const { index, ids } = await workspace(operations)
	return of(await computeCoverage(index), ids['tmp:r']!)
}

/** 每個代碼只出現一次：自己一定算一個，所以個數是 0（差 −1）的列不存在。裡面比代碼的 `eq` 是另一個門檻，例子列蓋得到。 */
const codes = (maxItems?: number) => noun('codes', { type: 'list', ...(maxItems === undefined ? {} : { maxItems }), fields: [{ key: 'code', type: integer(1, 9) }] })
const UNIQUE = rule({ expression: { predicates: { unique: { predicate: { op: 'forall', list: 'codes', as: 'i', holds: cmp('eq', { op: 'count', list: 'codes', as: 'j', where: cmp('eq', { field: 'code', of: 'j' }, { field: 'code', of: 'i' }) }, int(1)) } } } } })
const listed = (...rows: readonly (readonly number[])[]) => scenario({ inputs: ['codes'], expects: ['unique'], rows: rows.map(row_ => row({ codes: row_.map(code => ({ code: String(code) })) }, { unique: new Set(row_).size === row_.length })) })

describe('boundaries that no row can cover (D538)', { timeout: HEAVY_TEST_TIMEOUT_MS }, () => {
	it('leaves out a threshold whose missing points are all proved impossible, and says how many', async () => {
		const { boundaries: found, findings } = await boundaries([codes(3), UNIQUE, listed([1, 2], [1, 1])])
		expect(findings).toEqual([])
		expect(found).toMatchObject({ thresholds: { covered: 1, total: 1 }, uncovered: [], leftOut: { thresholds: 1, domainEnds: 0 } })
		expect(found.claim).toContain('thresholds with examples on both sides: 1/1')
		expect(found.claim).toContain('proved that no row can cover them: 1 threshold(s), 0 domain end(s) (D538)')
	})

	it('still reports one when only some of the missing points are proved, or nothing is', async () => {
		// 缺差 1（兩個一樣的代碼）：寫得出來，差 −1 照舊另外標。
		const some = await boundaries([codes(3), UNIQUE, listed([1, 2])])
		expect(some.boundaries).toMatchObject({ thresholds: { covered: 1, total: 2 }, uncovered: [{ missing: ['d = -1', 'd = 1'] }] })
		expect(some.boundaries).not.toHaveProperty('leftOut')
		expect(some.findings).toMatchObject([{ unreachable: ['d = -1'], message: expect.stringMatching(/No input can be on d = -1 \(proved\), so no example can cover it\.$/u) }])
		// 沒有寫最多幾筆：抽樣沒找到，也證不出來。
		const open = await boundaries([codes(), UNIQUE, listed([1, 2], [1, 1])])
		expect(open.boundaries).toMatchObject({ thresholds: { covered: 1, total: 2 }, uncovered: [{ missing: ['d = -1'] }] })
		expect(open.findings).toHaveLength(1)
		expect(open.findings[0]).not.toHaveProperty('unreachable')
	})

	it('reports it until the proof is done, then leaves it out, and changes nothing else', async () => {
		const { index, ids } = await workspace([codes(3), UNIQUE, listed([1, 2], [1, 1])])
		const claims = holdClaims()
		const gate = claimGate('now')
		const partial = await coverageWithoutDecisions(index, gate)
		expect(of(partial, ids['tmp:r']!)).toMatchObject({ boundaries: { thresholds: { covered: 1, total: 2 } }, findings: [{ suggestionsPending: true }] })
		expect(of(partial, ids['tmp:r']!).boundaries).not.toHaveProperty('leftOut')
		claims.open()
		await claimsSettled(await requestClaims('t', gate.open), new Promise<void>(() => {}))
		const complete = await coverageWithoutDecisions(index, claimGate('now'))
		expect(of(complete, ids['tmp:r']!)).toMatchObject({ boundaries: { thresholds: { covered: 1, total: 1 }, leftOut: { thresholds: 1 } }, findings: [] })
		const rest = (report: CoverageReport) => {
			const row_ = { ...report.rows.find(item => item.nodeId === ids['tmp:r'])!, boundaries: undefined }
			return { row: row_, summary: report.summary, gaps: report.gaps, operations: report.operations }
		}
		expect(rest(complete)).toEqual(rest(partial))
		expect(rest(complete).row).toMatchObject({ status: 'covered', strongestLevel: 'examples' })
	})

	it('keeps a point that a row can be on while the definition itself has no value', async () => {
		// 兩邊相等時算出 9，超出宣告的最大值：求得出值的輸入落不上差 0，但例子列在失敗之前算過那個比較。
		const capped = rule({ expression: { formulas: { capped: { type: integer(0, 8), expression: { op: 'if', condition: cmp('eq', { noun: 'left' }, { noun: 'right' }), then: int(9), else: { noun: 'right' } } } } } })
		const base = [noun('left', integer(0, 8)), noun('right', integer(0, 8)), capped]
		const rows = [row({ left: '3', right: '4' }, { capped: '4' }), row({ left: '4', right: '3' }, { capped: '3' })]
		const table = (list: readonly unknown[]) => scenario({ inputs: ['left', 'right'], expects: ['capped'], rows: list })
		const threshold = (found: Awaited<ReturnType<typeof boundaries>>) => found.findings.filter(item => item.path.endsWith('/condition'))
		const one = await boundaries([...base, table(rows)])
		expect(threshold(one)).toMatchObject([{ unreachable: ['d = 0'], message: expect.stringContaining('while everything it is computed with has a value (proved); a row where something has no value may still be on it.') }])
		expect(one.boundaries.thresholds).toEqual({ covered: 0, total: 1 })
		// 那一列真的蓋得到。
		const two = await boundaries([...base, table([...rows, row({ left: '4', right: '4' }, { capped: '0' })])])
		expect(threshold(two)).toEqual([])
		expect(two.boundaries.thresholds).toEqual({ covered: 1, total: 1 })
	})

	it('keeps a point of a decision table that only lies in a combination declared infeasible', async () => {
		const decision = rule({ decisionTable: { key: 'pay', inputs: ['amount'], outputs: [{ key: 'allowed', type: { type: 'boolean' } }], hitPolicy: 'unique',
			infeasible: [{ when: { amount: { gt: '5' } }, why: '上游擋掉。' }],
			rules: [{ key: 'small', when: { amount: { lte: '5' } }, then: { allowed: true } }] } })
		const { boundaries: found, findings } = await boundaries([noun('amount', integer(0, 9)), decision, scenario({ inputs: ['amount'], expects: ['pay.allowed'], rows: [row({ amount: '5' }, { 'pay.allowed': true })] })])
		const cell = findings.filter(item => item.path.startsWith('/decisionTable/'))
		expect(cell).toHaveLength(1)
		expect(cell[0]).not.toHaveProperty('unreachable')
		expect(found.thresholds).toEqual({ covered: 0, total: 1 })
	})

	it('leaves out a decision table point beyond the values of the column, but not one where another column has no value', async () => {
		const decision = (inputs: readonly string[], extra: Readonly<Record<string, unknown>> = {}) => rule({ decisionTable: { key: 'pay', inputs, outputs: [{ key: 'allowed', type: { type: 'boolean' } }], hitPolicy: 'first',
			rules: [{ key: 'none', when: { amount: { lte: '0' } }, then: { allowed: false } }, { key: 'some', when: {}, then: { allowed: true } }], ...extra } })
		const rows = (list: readonly number[]) => scenario({ inputs: ['amount'], expects: ['pay.allowed'], rows: list.map(amount => row({ amount: String(amount) }, { 'pay.allowed': amount > 0 })) })
		// 金額最多 0：`lte 0` 的另一側（1）不是合法的金額。
		const beyond = await boundaries([noun('amount', integer(-3, 0)), decision(['amount']), rows([0])])
		expect(beyond.findings.filter(item => item.path.startsWith('/decisionTable/'))).toEqual([])
		expect(beyond.boundaries).toMatchObject({ thresholds: { covered: 0, total: 0 }, leftOut: { thresholds: 1, domainEnds: 0 } })
		// 另一欄在金額 0 求不出值：只證明了每一欄都求得出值的輸入落不上去。
		const spare = rule({ expression: { formulas: { spare: { type: integer(0, 9), expression: { op: 'sub', args: [{ noun: 'amount' }, int(1)] } } } } }, 'tmp:spare')
		const failing = await boundaries([noun('amount', integer(0, 9)), spare, decision(['amount', 'spare']), rows([1])])
		expect(failing.findings.filter(item => item.path.startsWith('/decisionTable/'))).toMatchObject([{ unreachable: ['0'], message: expect.stringContaining('may still be on it') }])
		expect(failing.boundaries.thresholds).toEqual({ covered: 0, total: 1 })
		// 名詞的端點也是：0 是合法的金額，只是另一欄求不出值。
		expect(failing.findings.filter(item => item.message.includes('the noun amount at its declared min 0'))).toMatchObject([{ unreachable: ['0'], message: expect.stringContaining('may still be on it') }])
		expect(failing.boundaries).not.toHaveProperty('leftOut')
	})

	it('keeps a point that a row can be on after an operation removed what a parameter refers to', async () => {
		const users = noun('users', { type: 'list', identity: 'id', maxItems: 3, fields: [{ key: 'id', type: integer(1, 9) }] })
		const targets = noun('targets', { type: 'list', maxItems: 2, fields: [{ key: 'user', type: { type: 'ref', list: 'users' } }] })
		const isTarget = cmp('eq', { field: 'id', of: 'x' }, { field: 'user', of: 't' })
		const single = rule({ expression: { predicates: { single: { predicate: { op: 'forall', list: 'targets', as: 't', holds: cmp('eq', { op: 'count', list: 'users', as: 'x', where: isTarget }, int(1)) } } } } })
		/** 數參照指到幾筆的那個比較（裡面比識別值的是另一個）。 */
		const outer = (found: Awaited<ReturnType<typeof boundaries>>) => found.findings.filter(item => item.path.endsWith('/holds'))
		const before = row({ users: [{ id: '1' }, { id: '2' }], targets: [{ user: '1' }] }, { single: true })
		const plain = await boundaries([users, targets, single, scenario({ inputs: ['users', 'targets'], expects: ['single'], rows: [before] })])
		// 參照一定指得到剛好一筆：差 −1、1 都沒有。
		expect(outer(plain)).toEqual([])
		expect(plain.boundaries.leftOut).toEqual({ thresholds: 1, domainEnds: 0 })
		// 有一個操作移除那一筆之後，那次呼叫的參照指不到，操作後的個數是 0。
		const remove = [
			{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'removeUser', title: '移除', params: ['targets'], outcomes: [{ key: 'done', code: 'DONE', title: '完成', kind: 'success', changes: ['users'] }] } } as unknown as SemanticOperation,
			rule({ anchors: [{ operationId: 'removeUser', kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { users: { edit: { remove: { as: 'x', where: { op: 'exists', list: 'targets', as: 't', holds: isTarget } } } } } }] } }, 'tmp:effect'),
		]
		const removing = await boundaries([users, targets, single, ...remove, scenario({ inputs: ['users', 'targets'], expects: ['single'], rows: [before] })])
		expect(outer(removing)).toMatchObject([{ unreachable: ['d = -1', 'd = 1'], message: expect.stringContaining('may still be on it') }])
		expect(removing.boundaries.thresholds).toMatchObject({ total: 2 })
		// 那一列真的蓋得到差 −1（操作後的值沿名詞的定義求）。
		const stillThere = noun('stillThere', { type: 'boolean' }, { definedBy: { predicate: 'single' } })
		const after = await boundaries([users, targets, single, stillThere, ...remove, scenario({ inputs: ['users', 'targets'], expects: [{ after: 'stillThere' }], rows: [row({ users: [{ id: '1' }, { id: '2' }], targets: [{ user: '1' }] }, { 'after.stillThere': false })] }, '呼叫 {{ref:removeUser}}')])
		expect(outer(after).map(item => item.unreachable)).toEqual([['d = 1']])
	})

	it('leaves out a declared end the formula cannot give, but keeps the ends of a noun', async () => {
		const next = rule({ expression: { formulas: { next: { type: integer(0, 20), expression: { op: 'add', args: [{ noun: 'count' }, int(1)] } } } } })
		const counted = await boundaries([noun('count', integer(0, 9)), next, scenario({ inputs: ['count'], expects: ['next'], rows: [row({ count: '3' }, { next: '4' })] })])
		expect(counted.findings.map(item => item.message.match(/the (noun|formula) (\w+) at its declared (min|max)/u)!.slice(1, 4).join(' ')).sort()).toEqual(['noun count max', 'noun count min'])
		expect(counted.boundaries).toMatchObject({ domainEnds: { covered: 0, total: 2 }, leftOut: { thresholds: 0, domainEnds: 2 } })
	})
})
