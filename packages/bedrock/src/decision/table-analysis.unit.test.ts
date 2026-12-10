import type { DecisionTable, DecisionTableAnalysis, DecisionTableExistence, DecisionTableInputs, DecisionTableRegion } from './table-types'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { allInputs, whenHolds } from '../../tests/decision/oracles/table-oracle'
import { analyzeDecisionTable, defineDecisionTable, matchDecisionTable } from './index'
import { compiledTable } from './table'
import { analyzeTable, DEFAULT_TABLE_LIMITS } from './table-analysis'
import { compileExclusions } from './table-define'

// 決策表的分析（W-03c2 驗收第 1–4 點）：每一項的區域、格點上精確、額外排除的區域、預算和 solver 後援。

type Complete = Extract<DecisionTableAnalysis, { status: 'complete' }>

function define(table: unknown): ReturnType<typeof defineDecisionTable> & { valid: true } {
	const defined = defineDecisionTable(table)
	if (!defined.valid)
		throw new Error(JSON.stringify(defined.diagnostics))
	return defined
}

function analyze(table: unknown, options?: unknown): Complete {
	const result = analyzeDecisionTable(define(table).data, options as never)
	if (!result.success || result.status !== 'complete')
		throw new Error(JSON.stringify(result))
	return result
}

function witness(existence: DecisionTableExistence): DecisionTableInputs {
	if (existence.exists !== true)
		throw new Error(JSON.stringify(existence))
	return existence.witness
}

const fixture = (name: string): DecisionTable => JSON.parse(readFileSync(new URL(`../../fixtures/decision/tables/${name}.json`, import.meta.url), 'utf8')) as DecisionTable

/** 有限值域上的區域有幾組輸入。 */
function size(table: DecisionTable, region: DecisionTableRegion): number {
	return allInputs(table)
		.filter(inputs => region.some(when => whenHolds(table, when, inputs)))
		.length
}

function band(type: object, low: object, high: object): object {
	return {
		inputs: { x: type },
		outputs: { band: { type: 'enum', values: ['low', 'high'] } },
		hitPolicy: 'unique',
		rules: [{ id: 'low', when: { x: low }, then: { band: 'low' } }, { id: 'high', when: { x: high }, then: { band: 'high' } }],
	}
}

describe('exact on the lattice', () => {
	it('finds no gap between lt 1000 and gte 1000 at scale 0', () => {
		for (const type of [{ type: 'integer' }, { type: 'decimal', scale: 0 }, { type: 'money', currency: 'TWD', scale: 0 }]) {
			const analysis = analyze(band(type, { lt: '1000' }, { gte: '1000' }))
			expect([analysis.gaps, analysis.gap], JSON.stringify(type))
				.toEqual([[], { exists: false }])
			expect(analysis.outputs.band!.map(entry => [entry.values.map(item => item.value), entry.region]))
				.toEqual([[['low'], [{ x: { lte: '999' } }]], [['high'], [{ x: { gte: '1000' } }]]])
		}
	})

	it('finds the gap 999.01–999.99 between lte 999 and gte 1000 at scale 2', () => {
		const table = band({ type: 'decimal', scale: 2 }, { lte: '999' }, { gte: '1000' })
		const analysis = analyze(table)
		expect(analysis.gaps)
			.toEqual([{ x: { gte: '999.01', lte: '999.99' } }])
		expect(analysis.gap)
			.toEqual({ exists: true, witness: { x: { type: 'decimal', value: '999.01' } } })
		expect(matchDecisionTable(define(table).data, { x: { type: 'decimal', value: '999.99' } }))
			.toMatchObject({ status: 'gap' })
		expect(analyze(band({ type: 'decimal', scale: 2 }, { lte: '999.99' }, { gte: '1000' })).gaps)
			.toEqual([])
	})
})

const PAYMENT = {
	inputs: {
		matches: { type: 'boolean' },
		method: { type: 'enum', values: ['card', 'cashOnDelivery'] },
		total: { type: 'money', currency: 'TWD', scale: 0, min: '0' },
	},
	outputs: {
		allowed: { type: 'boolean' },
		reason: { type: 'enum', values: ['none', 'amountMismatch', 'cashOnDeliveryLimit'] },
	},
	hitPolicy: 'first',
	rules: [
		{ id: 'mismatch', when: { matches: false }, then: { allowed: false, reason: 'amountMismatch' } },
		{ id: 'codLimit', when: { method: 'cashOnDelivery', total: { gt: '20000' } }, then: { allowed: false, reason: 'cashOnDeliveryLimit' } },
		{ id: 'accept', then: { allowed: true, reason: 'none' } },
	],
}

describe('the analysis under each hit policy', () => {
	it('first: later rules decide only what earlier rules leave; there are no overlaps or contradictions', () => {
		const analysis = analyze(PAYMENT)
		expect(analysis)
			.toEqual({
				success: true,
				status: 'complete',
				boxes: 4,
				gap: { exists: false },
				contradiction: { exists: false },
				possible: [{}],
				rules: [
					{ id: 'mismatch', matches: [{ matches: false }], decides: [{ matches: false }] },
					{ id: 'codLimit', matches: [{ method: 'cashOnDelivery', total: { gte: '20001' } }], decides: [{ matches: true, method: 'cashOnDelivery', total: { gte: '20001' } }] },
					{ id: 'accept', matches: [{}], decides: [{ matches: true, method: 'card' }, { matches: true, method: 'cashOnDelivery', total: { lte: '20000' } }] },
				],
				unreachable: [],
				gaps: [],
				overlaps: [],
				contradictions: [],
				ineffective: [],
				outputs: {
					allowed: [
						{ values: [{ type: 'boolean', value: false }], region: [{ matches: false }, { matches: true, method: 'cashOnDelivery', total: { gte: '20001' } }] },
						{ values: [{ type: 'boolean', value: true }], region: [{ matches: true, method: 'card' }, { matches: true, method: 'cashOnDelivery', total: { lte: '20000' } }] },
					],
					reason: [
						{ values: [{ type: 'enum', value: 'amountMismatch' }], region: [{ matches: false }] },
						{ values: [{ type: 'enum', value: 'cashOnDeliveryLimit' }], region: [{ matches: true, method: 'cashOnDelivery', total: { gte: '20001' } }] },
						{ values: [{ type: 'enum', value: 'none' }], region: [{ matches: true, method: 'card' }, { matches: true, method: 'cashOnDelivery', total: { lte: '20000' } }] },
					],
				},
			})
		// 被前面的規則完全蓋住的規則不會生效；沒有命中任何可能輸入的規則到不了。
		const shadowed = analyze({ ...PAYMENT, rules: [...PAYMENT.rules, { id: 'late', when: { matches: true }, then: { allowed: true, reason: 'none' } }, { id: 'never', when: { total: { lt: '0' } }, then: { allowed: true, reason: 'none' } }] })
		expect([shadowed.ineffective, shadowed.unreachable])
			.toEqual([['late'], ['never']])
		expect(shadowed.rules.slice(3))
			.toEqual([{ id: 'late', matches: [{ matches: true }], decides: [] }, { id: 'never', matches: [], decides: [] }])
	})

	it('unique: several rules with the same outputs overlap, with different outputs contradict; outputs count where the deciding rules agree', () => {
		const analysis = analyze({ ...PAYMENT, hitPolicy: 'unique', rules: [...PAYMENT.rules.slice(0, 2), { id: 'accept', when: { matches: true }, then: { allowed: true, reason: 'none' } }, { id: 'small', when: { matches: true, total: { lte: '100' } }, then: { allowed: true, reason: 'none' } }] })
		expect(analysis.gaps)
			.toEqual([])
		expect(analysis.overlaps)
			.toEqual([{ rules: ['accept', 'small'], region: [{ matches: true, total: { lte: '100' } }] }])
		expect(analysis.contradictions)
			.toEqual([
				{ rules: ['mismatch', 'codLimit'], region: [{ matches: false, method: 'cashOnDelivery', total: { gte: '20001' } }] },
				{ rules: ['codLimit', 'accept'], region: [{ matches: true, method: 'cashOnDelivery', total: { gte: '20001' } }] },
			])
		expect(analysis.contradiction)
			.toEqual({ exists: true, witness: { matches: { type: 'boolean', value: false }, method: { type: 'enum', value: 'cashOnDelivery' }, total: { type: 'money', currency: 'TWD', value: '20001' } } })
		// 輸出的區域依決定結果的規則在那個輸出上給出的值的集合分組：mismatch 和 codLimit 的 allowed 都是 false，所以那裡
		// 是 {false}；reason 不同，是 {amountMismatch, cashOnDeliveryLimit}。集合照值第一次出現的順序排列。
		expect(analysis.outputs.allowed!.map(entry => [entry.values.map(item => item.value), entry.region]))
			.toEqual([
				[[false], [{ matches: false }]],
				[[false, true], [{ matches: true, method: 'cashOnDelivery', total: { gte: '20001' } }]],
				[[true], [{ matches: true, total: { lte: '100' } }, { matches: true, method: 'card', total: { gte: '101' } }, { matches: true, method: 'cashOnDelivery', total: { gte: '101', lte: '20000' } }]],
			])
		expect(analysis.outputs.reason!.map(entry => [entry.values.map(item => item.value), entry.region]))
			.toEqual([
				[['amountMismatch'], [{ matches: false, method: 'card' }, { matches: false, method: 'cashOnDelivery', total: { lte: '20000' } }]],
				[['amountMismatch', 'cashOnDeliveryLimit'], [{ matches: false, method: 'cashOnDelivery', total: { gte: '20001' } }]],
				[['cashOnDeliveryLimit', 'none'], [{ matches: true, method: 'cashOnDelivery', total: { gte: '20001' } }]],
				[['none'], [{ matches: true, total: { lte: '100' } }, { matches: true, method: 'card', total: { gte: '101' } }, { matches: true, method: 'cashOnDelivery', total: { gte: '101', lte: '20000' } }]],
			])
		expect(analysis.rules.map(rule => rule.decides.length))
			.toEqual([1, 1, 1, 1])
		expect([analysis.ineffective, analysis.unreachable])
			.toEqual([[], []])
	})

	it('deny-overrides: deny rules override the others, disagreeing deny rules contradict, and overlaps are not listed', () => {
		const table = {
			inputs: { role: { type: 'enum', values: ['guest', 'member', 'admin'] }, locked: { type: 'boolean' } },
			outputs: { access: { type: 'enum', values: ['allow', 'deny', 'block'] } },
			hitPolicy: 'deny-overrides',
			deny: { output: 'access', values: ['deny', 'block'] },
			rules: [
				{ id: 'members', when: { role: ['member', 'admin'] }, then: { access: 'allow' } },
				{ id: 'admins', when: { role: 'admin' }, then: { access: 'allow' } },
				{ id: 'locked', when: { locked: true }, then: { access: 'deny' } },
				{ id: 'lockedGuest', when: { locked: true, role: 'guest' }, then: { access: 'block' } },
				{ id: 'adminLocked', when: { locked: true, role: 'admin' }, then: { access: 'allow' } },
				{ id: 'memberOpen', when: { locked: false, role: 'member' }, then: { access: 'block' } },
			],
		}
		const analysis = analyze(table)
		expect(analysis.gaps)
			.toEqual([{ role: 'guest', locked: false }])
		expect(analysis.overlaps)
			.toEqual([])
		expect(analysis.contradictions)
			.toEqual([{ rules: ['locked', 'lockedGuest'], region: [{ role: 'guest', locked: true }] }])
		// adminLocked 每次都被 locked 蓋過；members 只在 admin 沒鎖時和 admins 一起決定。
		expect(analysis.ineffective)
			.toEqual(['adminLocked'])
		expect(analysis.rules.find(rule => rule.id === 'members')!.decides)
			.toEqual([{ role: 'admin', locked: false }])
		expect(analysis.outputs.access!.map(entry => [entry.values.map(item => item.value), entry.region]))
			.toEqual([
				[['allow'], [{ role: 'admin', locked: false }]],
				[['deny'], [{ role: ['member', 'admin'], locked: true }]],
				[['deny', 'block'], [{ role: 'guest', locked: true }]],
				[['block'], [{ role: 'member', locked: false }]],
			])
		// 只有一條 deny 規則命中時，其他規則不影響結果。
		expect(matchDecisionTable(define(table).data, { role: { type: 'enum', value: 'admin' }, locked: { type: 'boolean', value: true } }))
			.toMatchObject({ status: 'decided', deciding: ['locked'] })
	})
})

describe('the possible domain', () => {
	const TABLE = {
		inputs: { level: { type: 'enum', values: ['guest', 'member', 'gold'] }, card: { type: 'boolean' }, age: { type: 'integer', min: '0', max: '150' } },
		outputs: { ok: { type: 'boolean' } },
		hitPolicy: 'unique',
		rules: [
			{ id: 'member', when: { level: ['member', 'gold'] }, then: { ok: true } },
			{ id: 'guestGold', when: { level: 'guest', card: true }, then: { ok: false } },
			{ id: 'old', when: { age: { gt: '150' } }, then: { ok: false } },
		],
		infeasible: [{ id: 'guestCard', when: { level: 'guest', card: true } }],
	}

	it('leaves out infeasible combinations: rules that only match them are unreachable and they are not gaps (D371)', () => {
		const analysis = analyze(TABLE)
		expect(analysis.possible)
			.toEqual([{ level: ['member', 'gold'] }, { level: 'guest', card: false }])
		expect(analysis.gaps)
			.toEqual([{ level: 'guest', card: false }])
		expect(analysis.unreachable)
			.toEqual(['guestGold', 'old'])
	})

	it('also leaves out the excluded regions, validated like when', () => {
		const analysis = analyze(TABLE, { exclude: [{ level: 'guest', age: { lt: '18' } }, { card: false, level: 'guest' }] })
		expect(analysis.possible)
			.toEqual([{ level: ['member', 'gold'] }])
		expect([analysis.gaps, analysis.gap])
			.toEqual([[], { exists: false }])
		expect(analyze(TABLE, { exclude: [] }))
			.toEqual(analyze(TABLE))
		expect(analyze(TABLE, {}))
			.toEqual(analyze(TABLE))
		// 永遠不成立的排除區域（空的區間）不影響結果。
		expect(analyze(TABLE, { exclude: [{ age: { gt: '5', lt: '6' } }] }))
			.toEqual(analyze(TABLE))
		const all = analyze(TABLE, { exclude: [{}] })
		expect([all.possible, all.gaps, all.unreachable])
			.toEqual([[], [], ['member', 'guestGold', 'old']])
	})

	it('rejects invalid options and handles that define did not create', () => {
		const data = define(TABLE).data
		const failure = (options: unknown): unknown => analyzeDecisionTable(data, options as never)
		expect(failure({ exclude: [{ size: 'big' }, { level: 'vip' }, 'x', { age: { gt: '1', gte: '2' } }] }))
			.toEqual({ success: false, diagnostics: [
				{ code: 'INPUT_NOT_FOUND', severity: 'error', path: ['exclude', 0, 'size'], message: 'The column is not an input of the table' },
				{ code: 'CELL_INVALID', severity: 'error', path: ['exclude', 1, 'level'], message: 'The value is not one of the enum values' },
				{ code: 'SCHEMA_INVALID', severity: 'error', path: ['exclude', 2], message: 'Expected an object' },
				{ code: 'SCHEMA_INVALID', severity: 'error', path: ['exclude', 3, 'age'], message: 'An interval has at most one lower bound (gt or gte), at most one upper bound (lt or lte) and at least one of them' },
			] })
		expect(failure({ exclude: {} }))
			.toEqual({ success: false, diagnostics: [{ code: 'SCHEMA_INVALID', severity: 'error', path: ['exclude'], message: 'Expected an array' }] })
		expect(failure({ limit: 3 }))
			.toEqual({ success: false, diagnostics: [{ code: 'QUERY_INVALID', severity: 'error', path: ['limit'], message: 'Unexpected option' }] })
		for (const options of [null, [], 'x']) {
			expect(failure(options), JSON.stringify(options))
				.toEqual({ success: false, diagnostics: [{ code: 'QUERY_INVALID', severity: 'error', path: [], message: 'Expected an options object' }] })
		}
		expect(failure({ exclude: [{ level: () => 'guest' }] }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'QUERY_INVALID', path: ['exclude', 0, 'level'] }] })
		const deep: unknown[] = []
		let cursor = deep
		for (let index = 0; index < 1_000; index++) {
			const next: unknown[] = []
			cursor.push(next)
			cursor = next
		}
		expect(failure({ exclude: [{ level: 'x'.repeat(10_000_001) }] }))
			.toEqual({ success: false, diagnostics: [{ code: 'INSPECTION_LIMIT', severity: 'error', path: ['exclude'], message: 'Decision table inspection exceeded its resource limit' }] })
		expect(compileExclusions([{ level: 'guest' }, { level: 'member' }], TABLE.inputs as never, 8))
			.toEqual({ limit: 'Decision table inspection exceeded its resource limit' })
		expect(compileExclusions([{ level: 'guest' }], TABLE.inputs as never, 8))
			.toMatchObject({ regions: [expect.any(Map)] })
		expect(failure({ exclude: deep }))
			.toMatchObject({ success: false, diagnostics: [{ code: 'INSPECTION_LIMIT', path: [] }] })
		expect(analyzeDecisionTable({ ...data } as never))
			.toEqual({ success: false, diagnostics: [{ code: 'DEFINITION_NOT_VALIDATED', severity: 'error', path: [], message: 'Analysis requires a validated decision table' }] })
	})
})

describe('output regions by value set', () => {
	// 兩條規則在同一個輸入上給不同的值時，那個輸入的值的集合是兩個值：用「集合 ⊆ 指定的值」判斷某個值是否一定出現時，
	// A、B 都算；只看單一值的區域會以為 A、B 永遠不出現。
	const TABLE = {
		inputs: { x: { type: 'boolean' } },
		outputs: { o: { type: 'enum', values: ['A', 'B', 'C'] } },
		hitPolicy: 'unique',
		rules: [
			{ id: 'r1', when: { x: true }, then: { o: 'A' } },
			{ id: 'r2', when: { x: true }, then: { o: 'B' } },
			{ id: 'r3', when: { x: false }, then: { o: 'C' } },
		],
	}

	it('lists the inputs where the deciding rules give several values under that set', () => {
		const analysis = analyze(TABLE)
		expect(analysis.outputs.o)
			.toEqual([
				{ values: [{ type: 'enum', value: 'A' }, { type: 'enum', value: 'B' }], region: [{ x: true }] },
				{ values: [{ type: 'enum', value: 'C' }], region: [{ x: false }] },
			])
	})

	it('keeps value sets apart even when their positions read the same without separators ({v1, v2} and {v12})', () => {
		const values = Array.from({ length: 13 }, (_, index) => `v${index}`)
		const analysis = analyze({
			inputs: { x: { type: 'integer', min: '0', max: '20' } },
			outputs: { o: { type: 'enum', values } },
			hitPolicy: 'unique',
			rules: [
				...values.map((value, index) => ({ id: `r${index}`, when: { x: String(index + 1) }, then: { o: value } })),
				{ id: 'clash', when: { x: '2' }, then: { o: 'v2' } },
			],
		})
		expect(analysis.outputs.o!.filter(entry => entry.values.some(item => ['v1', 'v2', 'v12'].includes(item.value as string)))
			.map(entry => [entry.values.map(item => item.value), entry.region]))
			.toEqual([[['v1', 'v2'], [{ x: '2' }]], [['v2'], [{ x: '3' }]], [['v12'], [{ x: '13' }]]])
	})

	it('lets a caller tell, for any set of values, where they always occur, never occur or are undetermined', () => {
		const analysis = analyze({ ...TABLE, rules: [...TABLE.rules, { id: 'r4', when: { x: false }, then: { o: 'A' } }], hitPolicy: 'first' })
		const classify = (wanted: readonly string[]): Record<string, number> => {
			const counts: Record<string, number> = { occurs: 0, absent: 0, undetermined: 0 }
			for (const entry of analysis.outputs.o!) {
				const values = entry.values.map(item => item.value as string)
				const kind = values.every(value => wanted.includes(value)) ? 'occurs' : values.some(value => wanted.includes(value)) ? 'undetermined' : 'absent'
				counts[kind]! += entry.region.length
			}
			return counts
		}
		// first：x = true 由 r1 決定（A），x = false 由 r3 決定（C）。
		expect(classify(['A', 'B']))
			.toEqual({ occurs: 1, absent: 1, undetermined: 0 })
		const unique = analyze(TABLE)
		const sets = unique.outputs.o!.map(entry => entry.values.map(item => item.value))
		expect(sets)
			.toEqual([['A', 'B'], ['C']])
	})
})

describe('ordering', () => {
	it('lists groups in rule order: by the first differing rule, shorter groups first', () => {
		const analysis = analyze({
			inputs: { x: { type: 'integer', min: '0', max: '9' }, flag: { type: 'boolean' } },
			outputs: { y: { type: 'integer' } },
			hitPolicy: 'unique',
			rules: [
				{ id: 'a', when: { x: { lte: '5' } }, then: { y: '1' } },
				{ id: 'b', when: { x: { lte: '7' } }, then: { y: '2' } },
				{ id: 'c', when: { x: { lte: '2' } }, then: { y: '3' } },
				{ id: 'd', when: { x: { gte: '7' }, flag: true }, then: { y: '2' } },
			],
			infeasible: [{ id: 'none', when: { x: '0', flag: false } }],
		})
		expect(analysis.contradictions.map(group => group.rules))
			.toEqual([['a', 'b'], ['a', 'b', 'c']])
		expect(analysis.overlaps.map(group => group.rules))
			.toEqual([['b', 'd']])
	})
})

describe('numeric cells', () => {
	it('handles unions, single values, empty intervals and values outside the column range', () => {
		const analysis = analyze({
			inputs: { x: { type: 'integer', min: '0', max: '10' } },
			outputs: { y: { type: 'integer' } },
			hitPolicy: 'unique',
			rules: [
				{ id: 'ends', when: { x: ['0', { gte: '9' }, '10', '20'] }, then: { y: '1' } },
				{ id: 'empty', when: { x: { gt: '3', lt: '4' } }, then: { y: '2' } },
				{ id: 'middle', when: { x: { gte: '2', lte: '5' } }, then: { y: '3.0' } },
			],
		})
		expect(analysis.rules.map(rule => rule.matches))
			.toEqual([[{ x: ['0', { gte: '9' }] }], [], [{ x: { gte: '2', lte: '5' } }]])
		expect(analysis.gaps)
			.toEqual([{ x: ['1', { gte: '6', lte: '8' }] }])
		expect(analysis.unreachable)
			.toEqual(['empty'])
		expect(analysis.outputs.y!.map(entry => entry.values))
			.toEqual([[{ type: 'integer', value: '1' }], [{ type: 'integer', value: '3' }]])
	})
})

describe('the tables from exit condition 3', () => {
	const project = fixture('project-state-operations')
	const git = fixture('git-failure')

	it('state × operation: the same gaps, overlaps and contradictions as the brute-force checker, under unique and deny-overrides', () => {
		const unique = analyze(project)
		expect(size(project, unique.possible))
			.toBe(170)
		expect(size(project, unique.gaps))
			.toBe(19)
		expect(unique.overlaps.reduce((total, group) => total + size(project, group.region), 0))
			.toBe(29)
		expect(unique.contradictions.reduce((total, group) => total + size(project, group.region), 0))
			.toBe(48)
		expect([unique.unreachable, unique.ineffective])
			.toEqual([[], []])
		const deny = analyze({ ...project, hitPolicy: 'deny-overrides', deny: { output: 'allowed', values: ['no'] } })
		expect(size(project, deny.gaps))
			.toBe(19)
		expect([deny.overlaps, deny.contradictions, deny.unreachable, deny.ineffective])
			.toEqual([[], [], [], []])
	})

	it('git failures: the two later rules close the push gaps; R8 and R9 contradict; the condition event occurs on 8 inputs and not on 9', () => {
		const without = analyze({ ...git, rules: git.rules.filter(rule => !['R1b-stale-lease', 'R1c-ref-locked'].includes(rule.id)) })
		expect(without.gaps)
			.toEqual([{ gitOp: 'push', signal: ['staleLease', 'refLocked'] }])
		const full = analyze(git)
		expect([full.gaps, full.unreachable, full.ineffective, full.overlaps])
			.toEqual([[], [], [], []])
		expect(full.contradictions)
			.toEqual([{ rules: ['R8-transient', 'R9-push-unknown'], region: [{ gitOp: 'push', signal: 'transientNetwork' }] }])
		// 只看 projectEvent 時，R8、R9 的矛盾在這個輸出上一致（都是 none），所以落在 {none}；action 上不一致，是兩個值的集合。
		expect(full.outputs.projectEvent!.map(entry => [entry.values.map(item => item.value), size(git, entry.region)]))
			.toEqual([[['none'], 9], [['credentialsFailed'], 8]])
		expect(full.outputs.action!.find(entry => entry.values.length > 1))
			.toEqual({ values: [{ type: 'enum', value: 'logAndRetry' }, { type: 'enum', value: 'resultUnknown' }], region: [{ gitOp: 'push', signal: 'transientNetwork' }] })
		expect(size(git, full.possible))
			.toBe(17)
	})
})

describe('budget and solver fallback', () => {
	const TABLE = {
		inputs: { x: { type: 'integer', min: '0' }, y: { type: 'decimal', scale: 1 }, kind: { type: 'enum', values: ['a', 'b'] } },
		outputs: { out: { type: 'enum', values: ['p', 'q'] } },
		hitPolicy: 'unique',
		rules: [
			{ id: 'low', when: { x: { lt: '10' } }, then: { out: 'p' } },
			{ id: 'high', when: { x: { gte: '10' }, y: { gt: '0' } }, then: { out: 'q' } },
			{ id: 'edge', when: { x: '9', kind: 'b' }, then: { out: 'q' } },
		],
		infeasible: [{ id: 'none', when: { kind: 'a', y: '5' } }],
	}
	const handle = define(TABLE).data
	const table = compiledTable(handle)!
	const limits = (change: Partial<typeof DEFAULT_TABLE_LIMITS>): typeof DEFAULT_TABLE_LIMITS => ({ ...DEFAULT_TABLE_LIMITS, ...change })

	it('uses the solver for gaps and contradictions when the working set exceeds the box limit, listing the regions it already has', () => {
		const boxes = analyze(TABLE)
		const result = analyzeTable(table, [], limits({ maxBoxes: boxes.possible.length + 1 }))
		expect(result)
			.toMatchObject({ success: true, status: 'fallback', possible: boxes.possible, gap: { exists: true }, contradiction: { exists: true } })
		if (!result.success)
			return
		expect(result.boxes)
			.toBeGreaterThan(boxes.possible.length + 1)
		expect(matchDecisionTable(handle, witness(result.gap)))
			.toMatchObject({ status: 'gap' })
		expect(matchDecisionTable(handle, witness(result.contradiction)))
			.toMatchObject({ status: 'contradiction', deciding: ['low', 'edge'] })
		// 每條規則的區域已經算完、切割才超過預算時，rules 和 unreachable 照列。
		const later = Array.from({ length: 50 }, (_, index) => analyzeTable(table, [], limits({ maxBoxes: index + 1 })))
			.find(item => item.success && item.status !== 'complete' && item.rules)
		expect(later)
			.toMatchObject({ status: 'fallback', unreachable: [], rules: boxes.rules.map(({ id, matches }) => ({ id, matches })) })
		// 計算量在每條規則的區域算完之前用完時，只列可能的值域。
		const partial = Array.from({ length: 100 }, (_, index) => analyzeTable(table, [], limits({ maxWork: index * 3 })))
			.find(item => item.success && item.status !== 'complete' && item.possible)!
		expect(Object.keys(partial))
			.toEqual(['success', 'status', 'boxes', 'gap', 'contradiction', 'possible'])
		expect(partial)
			.toMatchObject({ status: 'fallback', possible: expect.any(Array) as unknown })
	})

	it('reports what the solver proves absent and lists nothing it did not finish when the work runs out at once', () => {
		const result = analyzeTable(table, [], limits({ maxWork: 0 }))
		expect(result)
			.toEqual({ success: true, status: 'fallback', boxes: 0, gap: expect.objectContaining({ exists: true }) as unknown, contradiction: expect.objectContaining({ exists: true }) as unknown })
		const closed = define({ ...TABLE, rules: [{ id: 'all', then: { out: 'p' } }] })
		expect(analyzeTable(compiledTable(closed.data)!, [], limits({ maxWork: 0 })))
			.toEqual({ success: true, status: 'fallback', boxes: 0, gap: { exists: false }, contradiction: { exists: false } })
	})

	it('charges unions of many points by their size, so they run out of work instead of running long (review of W-03c2)', () => {
		const points = define({
			inputs: { n: { type: 'integer' } },
			outputs: { o: { type: 'boolean' } },
			hitPolicy: 'unique',
			rules: Array.from({ length: 10 }, (_, rule) => ({ id: `r${rule}`, when: { n: Array.from({ length: 20 }, (_, point) => String(point * 10 + rule)) }, then: { o: true } })),
		})
		const compiled = compiledTable(points.data)!
		expect(analyzeTable(compiled, [], limits({ maxWork: 2_000 })))
			.toMatchObject({ status: 'fallback', gap: { exists: true }, contradiction: { exists: false } })
		expect(analyzeTable(compiled, [], limits({ maxWork: 200_000 })))
			.toMatchObject({ status: 'complete', gaps: [{ n: [{ lte: '-1' }, { gte: '200' }] }] })
	})

	it('charges large enum masks by their size, so the same table runs out of work sooner (review of W-03c2)', () => {
		const table = (size: number): ReturnType<typeof define> => define({
			inputs: { e: { type: 'enum', values: Array.from({ length: size }, (_, index) => `v${index}`) }, n: { type: 'integer' } },
			outputs: { o: { type: 'integer' } },
			hitPolicy: 'unique',
			rules: [
				...Array.from({ length: 5 }, (_, index) => ({ id: `n${index}`, when: { n: String(index) }, then: { o: '1' } })),
				...Array.from({ length: 5 }, (_, index) => ({ id: `e${index}`, when: { e: `v${index}` }, then: { o: '2' } })),
			],
		})
		// 同樣的形狀：16 個值的 enum 在 1,000 單位內算完，16,384 個值的遮罩一次 17 單位，超過預算。
		expect(analyzeTable(compiledTable(table(16).data)!, [], limits({ maxWork: 1_000 })))
			.toMatchObject({ status: 'complete' })
		expect(analyzeTable(compiledTable(table(16_384).data)!, [], limits({ maxWork: 1_000 })))
			.toMatchObject({ status: 'fallback', gap: { exists: true }, contradiction: { exists: true } })
	})

	it('uses the documented default limits', () => {
		expect(DEFAULT_TABLE_LIMITS)
			.toEqual({ maxBoxes: 100_000, maxWork: 20_000_000, maxSolverWork: 2_000_000 })
	})

	it('keeps the column bounds and lists unreachable rules in the fallback', () => {
		// x 只到 10：solver 要記得範圍，否則會在 11 找到缺口。
		const bounded = define({
			inputs: { x: { type: 'integer', min: '0', max: '10' }, kind: { type: 'enum', values: ['a', 'b'] } },
			outputs: { out: { type: 'boolean' } },
			hitPolicy: 'unique',
			rules: [
				{ id: 'low', when: { x: { lte: '4' } }, then: { out: true } },
				{ id: 'high', when: { x: { gte: '5', lte: '10' }, kind: ['a', 'b'] }, then: { out: false } },
				{ id: 'beyond', when: { x: { gt: '10' } }, then: { out: true } },
				{ id: 'below', when: { x: { lt: '0' } }, then: { out: true } },
			],
		})
		const compiled = compiledTable(bounded.data)!
		expect(analyzeTable(compiled, [], limits({ maxWork: 0 })))
			.toMatchObject({ status: 'fallback', gap: { exists: false }, contradiction: { exists: false } })
		const later = Array.from({ length: 20 }, (_, index) => analyzeTable(compiled, [], limits({ maxBoxes: index + 1 })))
			.find(item => item.success && item.status !== 'complete' && item.rules)
		expect(later)
			.toMatchObject({ status: 'fallback', unreachable: ['beyond', 'below'] })
	})

	it('reports incomplete when the solver runs out too, still listing the regions it has', () => {
		const result = analyzeTable(table, [], limits({ maxBoxes: 1, maxSolverWork: 0 }))
		expect(result)
			.toMatchObject({ success: true, status: 'incomplete', gap: { exists: 'unknown' }, contradiction: { exists: 'unknown' } })
		// 缺口很快就找得到、矛盾要比較多的計算時（500 單位夠找缺口、不夠找矛盾），只有矛盾是 unknown，仍然是 incomplete。
		const slow = define({
			inputs: { x: { type: 'integer' } },
			outputs: { out: { type: 'enum', values: ['p', 'q'] } },
			hitPolicy: 'unique',
			rules: [
				...Array.from({ length: 8 }, (_, index) => ({ id: `n${index}`, when: { x: { gte: String(index * 10), lte: String(index * 10 + 5) } }, then: { out: 'p' } })),
				{ id: 'clash', when: { x: '75' }, then: { out: 'q' } },
			],
		})
		expect(analyzeTable(compiledTable(slow.data)!, [], limits({ maxBoxes: 1, maxSolverWork: 500 })))
			.toMatchObject({ status: 'incomplete', gap: { exists: true }, contradiction: { exists: 'unknown' } })
		const first = define({ ...TABLE, hitPolicy: 'first' })
		expect(analyzeTable(compiledTable(first.data)!, [], limits({ maxBoxes: 1, maxSolverWork: 0 })))
			.toMatchObject({ status: 'incomplete', gap: { exists: 'unknown' }, contradiction: { exists: false } })
	})

	it('applies the excluded regions in the solver fallback too', () => {
		const exclude = [{ x: { lt: '10' } }]
		const boxes = analyze(TABLE, { exclude })
		const options = compiledTable(define({ ...TABLE, infeasible: [{ id: 'e', when: exclude[0]! }] }).data)!.infeasible.map(entry => entry.when)
		const result = analyzeTable(table, options, limits({ maxWork: 0 }))
		expect([boxes.gap.exists, boxes.contradiction.exists])
			.toEqual([true, false])
		expect(result)
			.toMatchObject({ status: 'fallback', gap: { exists: true, witness: { x: { value: expect.not.stringMatching(/^\d$/u) as unknown } } }, contradiction: { exists: false } })
	})

	it('falls back for deny-overrides tables as well', () => {
		const deny = define({ ...TABLE, hitPolicy: 'deny-overrides', deny: { output: 'out', values: ['q'] }, rules: [...TABLE.rules, { id: 'big', when: { x: { gte: '100' } }, then: { out: 'p' } }] })
		const result = analyzeTable(compiledTable(deny.data)!, [], limits({ maxWork: 0 }))
		expect(result)
			.toMatchObject({ status: 'fallback', contradiction: { exists: false } })
		const clash = define({ ...TABLE, hitPolicy: 'deny-overrides', deny: { output: 'out', values: ['p', 'q'] } })
		const both = analyzeTable(compiledTable(clash.data)!, [], limits({ maxWork: 0 }))
		expect(both)
			.toMatchObject({ status: 'fallback', contradiction: { exists: true } })
		if (both.success && both.contradiction.exists === true) {
			expect(matchDecisionTable(clash.data, both.contradiction.witness))
				.toMatchObject({ status: 'contradiction' })
		}
	})
})
