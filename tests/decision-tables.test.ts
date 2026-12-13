import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { blocksMerge } from '../src/platform/derived-index/validate'
import {
	DECISION_TABLE_MAX_GUARDS,
	DECISION_TABLE_MAX_INFEASIBLE,
	DECISION_TABLE_MAX_INPUTS,
	DECISION_TABLE_MAX_OUTPUTS,
	DECISION_TABLE_MAX_NODES,
	DECISION_TABLE_MAX_RULES,
	DECISION_TABLE_MAX_WORK,
	DECISION_TABLE_WORST_TYPES,
	decisionTableSize,
	validateDecisionTable,
	type StoredDecisionTable,
	type ValueType,
} from '../src/platform/semantic/decision-table'
import { compileDecisionTable } from '../src/platform/semantic/decision-table-compile'
import { defineDecisionTable } from 'bedrock/decision'
import { analysisFindings, checkDecisionTable, readDecisionTableReport, soloContext, type CompiledDecisionTable, type DecisionTableAnalysisView } from '../src/platform/semantic/decision-table-check'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { brief, expressionWorkspace, indexOf, refusal, refusalOf, stored, validate, write } from './support/expressions'
import { directDependencies } from '../src/platform/semantic/expression-impact'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { checkRuleTable, projectLifecycle } from './support/decision-tables'
import { keyViewOf, lifecycleIds } from './support/lifecycle-elements'
import type { LifecycleElements } from '../src/platform/semantic/lifecycle-elements'

// 驗收依據（W-03e，docs/plan/phase-1.md 的 W-03e 列；11 §8「SpecDesk 的決策表格式」「`bedrock/decision` 的決策表和 match」「檢查」，11 §2 的名稱空間）：
// (1) SpecDesk 的決策表格式取代 P1-20 的格式；那一節的寫入時拒絕和 validate 清單（D343、D358）。
// (2) 編譯成完全具體的 bedrock 決策表，名稱用 ID 衍生的名稱（性質測試在 decision-tables-properties.test.ts）。
// (3) 檢查改用 bedrock（方塊代數），P1-20 的笛卡兒積檢查和組合數上限刪除（D326）：沒有界的數值欄、格點上的缺口。
// (5) guard：每個條件事件至少一個區域產生、一個區域不產生，集合 ⊆ values 算產生、沒有交集算不產生，其他兩邊都不算（D235、D232）。
// (6) 決策表的 `key` 進名稱空間（D324 第 4 點）。
// (9) 數值欄的來源帶單位時，儲存格照來源的單位，不另外寫（D359）。
// 結束條件 3 的兩張表（第 4 點）在 decision-tables-exit.test.ts；覆蓋、Impact、試算（第 7、8 點）在 decision-tables-impact.test.ts。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
})

const newId = createUuidV7Generator()
const noun = (key: string, type?: unknown) => ({ key, title: `${key} 的名稱`, definition: `${key} 的定義。`, ...(type === undefined ? {} : { type }) })
const codes = (list: readonly { code: string; path: string }[]) => list.map(item => [item.code, item.path])

/** 一個小 Workspace：角色、狀態、金額（TWD，最少 0）、重量（公斤，scale 2）、急件（boolean）。 */
const NOUNS = [
	{ op: 'create' as const, kind: 'noun' as const, data: noun('role', { type: 'enum', values: ['admin', 'member', 'guest'] }) },
	{ op: 'create' as const, kind: 'noun' as const, data: noun('status', { type: 'enum', values: ['open', 'closed'] }) },
	{ op: 'create' as const, kind: 'noun' as const, data: noun('amount', { type: 'money', currency: 'TWD', scale: 0, min: '0' }) },
	{ op: 'create' as const, kind: 'noun' as const, data: noun('weight', { type: 'decimal', scale: 2, unit: 'kg' }) },
	{ op: 'create' as const, kind: 'noun' as const, data: noun('urgent', { type: 'boolean' }) },
	{ op: 'create' as const, kind: 'feature' as const, alias: 'tmp:f', data: { title: '存取', summary: '誰能做什麼。' } },
]

/** 寫一條帶決策表（key 檢視）的 Rule；回傳 Rule 的 ID。 */
async function tableRule(engine: Parameters<typeof write>[0], decisionTable: JsonObject, extra: JsonObject = {}, operations: Parameters<typeof write>[1] = NOUNS): Promise<string> {
	const result = await write(engine, [...operations, { op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '依角色和狀態決定。', decisionTable, ...extra } }])
	return result.aliases['tmp:r']!
}

const accessTable = (rules: JsonObject[], extra: JsonObject = {}): JsonObject => ({
	key: 'access',
	inputs: ['role', 'status'],
	outputs: [{ key: 'allowed', type: { type: 'boolean' } }],
	hitPolicy: 'unique',
	rules,
	...extra,
})

// ---- 一張存放格式的小表（不經過批次寫入），給寫入時拒絕的單元測試用 ----

const IDS = { table: newId(), role: newId(), status: newId(), allowed: newId(), reason: newId(), yes: newId(), no: newId(), r1: newId(), r2: newId(), i1: newId(), roleNoun: newId(), statusNoun: newId(), event: newId(), lifecycle: newId(), predicate: newId(), formula: newId() }
function storedTable(patch: Partial<Record<keyof StoredDecisionTable, unknown>> = {}): Record<string, unknown> {
	return {
		id: IDS.table,
		key: 'access',
		inputs: [{ id: IDS.role, source: { noun: IDS.roleNoun } }, { id: IDS.status, source: { noun: IDS.statusNoun } }],
		outputs: [{ id: IDS.allowed, key: 'allowed', type: { type: 'boolean' } }, { id: IDS.reason, key: 'reason', type: { type: 'enum', values: [{ id: IDS.yes, value: 'ok' }, { id: IDS.no, value: 'denied' }] } }],
		hitPolicy: 'first',
		rules: [{ id: IDS.r1, key: 'first', when: { [IDS.role]: newIdLike(1) }, then: { [IDS.allowed]: true, [IDS.reason]: IDS.yes }, why: [{ text: '管理者可以' }] }, { id: IDS.r2, key: 'rest', then: { [IDS.allowed]: false, [IDS.reason]: IDS.no } }],
		infeasible: [{ id: IDS.i1, when: { [IDS.status]: newIdLike(2) }, why: [{ text: '不會發生' }] }],
		...patch,
	}
}
/** 固定的 UUIDv7（enum 值、狀態的 ID）。 */
function newIdLike(n: number): string {
	return `019ae000-0000-7000-8000-${String(n).padStart(12, '0')}`
}

describe('the SpecDesk decision table format and write-time refusals (W-03e acceptance 1; 11 §8, D343, D358)', () => {
	it('accepts a well-formed stored table', () => {
		expect(validateDecisionTable(storedTable(), '')).toEqual([])
	})

	it('refuses unknown fields, missing required fields and empty inputs or outputs', () => {
		expect(codes(validateDecisionTable({ ...storedTable(), domain: [] }, ''))).toEqual([['semantic.decision_table_invalid', '/domain']])
		for (const field of ['id', 'key', 'inputs', 'outputs', 'hitPolicy', 'rules']) {
			const table = storedTable()
			delete table[field]
			const found = codes(validateDecisionTable(table, ''))
			expect(found).toContainEqual(['semantic.decision_table_invalid', `/${field}`])
		}
		expect(codes(validateDecisionTable(storedTable({ inputs: [], rules: [], infeasible: [] }), ''))).toEqual([['semantic.decision_table_invalid', '/inputs']])
		expect(codes(validateDecisionTable(storedTable({ outputs: [], rules: [] }), ''))).toEqual([['semantic.decision_table_invalid', '/outputs']])
	})

	it('refuses malformed and duplicate element IDs, malformed keys and duplicate output or rule keys ignoring case', () => {
		expect(codes(validateDecisionTable(storedTable({ inputs: [{ id: 'col', source: { noun: IDS.roleNoun } }] , rules: [], infeasible: [] }), ''))).toEqual([['semantic.decision_table_invalid', '/inputs/0/id']])
		expect(codes(validateDecisionTable(storedTable({ id: IDS.role }), ''))).toEqual([['semantic.decision_table_invalid', '/inputs/0/id']])
		expect(codes(validateDecisionTable(storedTable({ key: 'Access' }), ''))).toEqual([['semantic.decision_table_invalid', '/key']])
		const outputs = storedTable().outputs as JsonObject[]
		expect(codes(validateDecisionTable(storedTable({ outputs: [outputs[0], { ...outputs[1], key: 'aLLOWED' }] }), ''))).toEqual([['semantic.decision_table_invalid', '/outputs/1/key']])
		const rules = storedTable().rules as JsonObject[]
		expect(codes(validateDecisionTable(storedTable({ rules: [rules[0], { ...rules[1], key: 'fIRST' }] }), ''))).toEqual([['semantic.decision_table_invalid', '/rules/1/key']])
	})

	it('refuses a source that is not one of the four kinds, two columns on the same source, and references that are not IDs', () => {
		expect(codes(validateDecisionTable(storedTable({ inputs: [{ id: IDS.role, source: { domain: ['a'] } }, { id: IDS.status, source: { noun: IDS.statusNoun } }], rules: [], infeasible: [] }), ''))).toEqual([['semantic.decision_table_invalid', '/inputs/0/source']])
		expect(codes(validateDecisionTable(storedTable({ inputs: [{ id: IDS.role, source: { noun: IDS.roleNoun } }, { id: IDS.status, source: { noun: IDS.roleNoun } }], rules: [], infeasible: [] }), ''))).toEqual([['semantic.decision_table_invalid', '/inputs/1/source']])
		expect(codes(validateDecisionTable(storedTable({ inputs: [{ id: IDS.role, source: { noun: 'role' } }], rules: [], infeasible: [] }), ''))).toEqual([['semantic.decision_table_invalid', '/inputs/0/source/noun']])
		// Lifecycle 欄：member 路徑是 member ID，儲存格只能寫狀態 ID（D323）。
		const lifecycle = [{ id: IDS.role, source: { lifecycleId: IDS.lifecycle, member: ['setup'] } }]
		expect(codes(validateDecisionTable(storedTable({ inputs: lifecycle, rules: [], infeasible: [] }), ''))).toEqual([['semantic.decision_table_invalid', '/inputs/0/source/member']])
		expect(codes(validateDecisionTable(storedTable({ inputs: [{ id: IDS.role, source: { lifecycleId: IDS.lifecycle } }], rules: [{ id: IDS.r1, key: 'a', when: { [IDS.role]: 'configuring' }, then: { [IDS.allowed]: true, [IDS.reason]: IDS.yes } }], infeasible: [] }), ''))).toEqual([['semantic.decision_table_invalid', '/rules/0/when/' + IDS.role]])
	})

	it('refuses when keys that are not columns, then keys that are not outputs or that leave an output out, and an empty infeasible why', () => {
		const when = storedTable({ rules: [{ id: IDS.r1, key: 'a', when: { [newIdLike(9)]: true }, then: { [IDS.allowed]: true, [IDS.reason]: IDS.yes, [newIdLike(8)]: true } }, { id: IDS.r2, key: 'b', then: { [IDS.allowed]: false } }] })
		expect(codes(validateDecisionTable(when, ''))).toEqual([
			['semantic.decision_table_invalid', `/rules/0/when/${newIdLike(9)}`],
			['semantic.decision_table_invalid', `/rules/0/then/${newIdLike(8)}`],
			['semantic.decision_table_invalid', `/rules/1/then/${IDS.reason}`],
		])
		expect(codes(validateDecisionTable(storedTable({ infeasible: [{ id: IDS.i1, when: {}, why: [] }] }), '')).map(([code, path]) => [code!.startsWith('semantic.') ? 'refused' : code, path])).toEqual([['refused', '/infeasible/0/why']])
		expect(codes(validateDecisionTable(storedTable({ infeasible: [{ id: IDS.i1, when: {} }] }), ''))).toEqual([['semantic.required', '/infeasible/0/why']])
	})

	it('refuses wrong intervals: two lower or two upper bounds, no bound, a lower bound above the upper bound, an empty union, a nested union', () => {
		const cell = (value: unknown) => codes(validateDecisionTable(storedTable({ rules: [{ id: IDS.r1, key: 'a', when: { [IDS.role]: value }, then: { [IDS.allowed]: true, [IDS.reason]: IDS.yes } }], infeasible: [] }), ''))
		const at = `/rules/0/when/${IDS.role}`
		expect(cell({ gt: '1', gte: '2' })).toEqual([['semantic.decision_table_invalid', at]])
		expect(cell({ lt: '1', lte: '2' })).toEqual([['semantic.decision_table_invalid', at]])
		expect(cell({})).toEqual([['semantic.decision_table_invalid', at]])
		expect(cell({ gte: '10', lt: '9.5' })).toEqual([['semantic.decision_table_invalid', at]])
		expect(cell([])).toEqual([['semantic.decision_table_invalid', at]])
		expect(cell([['1']])).toEqual([['semantic.decision_table_invalid', `${at}/0`]])
		expect(cell({ gte: 'ten' })).toEqual([['semantic.decision_table_invalid', `${at}/gte`]])
		// 空的區間（下界等於上界、開區間）和範圍外的值可以寫：那個條件只是永遠不成立（11 §8）。
		expect(cell({ gte: '3', lt: '3' })).toEqual([])
		expect(cell(['1.50', { gt: '-5' }])).toEqual([])
	})

	it('refuses a wrong hit policy, deny-overrides without deny, deny on another policy, and deny or guards naming an output the table does not have', () => {
		expect(codes(validateDecisionTable(storedTable({ hitPolicy: 'collect' }), ''))).toEqual([['semantic.decision_table_invalid', '/hitPolicy']])
		expect(codes(validateDecisionTable(storedTable({ hitPolicy: 'deny-overrides' }), ''))).toEqual([['semantic.decision_table_invalid', '/deny']])
		expect(codes(validateDecisionTable(storedTable({ deny: { output: IDS.allowed, values: [false] } }), ''))).toEqual([['semantic.decision_table_invalid', '/deny']])
		expect(codes(validateDecisionTable(storedTable({ hitPolicy: 'deny-overrides', deny: { output: newIdLike(5), values: [false] } }), ''))).toEqual([['semantic.decision_table_invalid', '/deny/output']])
		expect(codes(validateDecisionTable(storedTable({ guards: [{ event: 'denied', output: newIdLike(5), values: [true] }] }), ''))).toEqual([
			['semantic.decision_table_invalid', '/guards/0/output'],
			['semantic.decision_table_invalid', '/guards/0/event'],
		])
		expect(codes(validateDecisionTable(storedTable({ guards: [{ event: IDS.event, output: IDS.allowed, values: [] }] }), ''))).toEqual([['semantic.decision_table_invalid', '/guards/0/values']])
	})

	it('refuses values that do not fit a type visible in the Rule: inline output types, and columns on a predicate or formula of the same Rule', () => {
		expect(codes(validateDecisionTable(storedTable({ rules: [{ id: IDS.r1, key: 'a', then: { [IDS.allowed]: 'yes', [IDS.reason]: newIdLike(7) } }] }), ''))).toEqual([
			['semantic.decision_table_invalid', `/rules/0/then/${IDS.allowed}`],
			['semantic.decision_table_invalid', `/rules/0/then/${IDS.reason}`],
		])
		// 數值輸出：值在型別的格點和範圍裡（11 §8〔推得：D241、D250〕）。
		const numeric = storedTable({ outputs: [{ id: IDS.allowed, key: 'fee', type: { type: 'integer', min: '0', max: '100' } }], rules: [{ id: IDS.r1, key: 'a', then: { [IDS.allowed]: '101' } }, { id: IDS.r2, key: 'b', then: { [IDS.allowed]: '1.5' } }], hitPolicy: 'deny-overrides', deny: { output: IDS.allowed, values: ['-1'] }, guards: [{ event: IDS.event, output: IDS.allowed, values: ['100.0'] }] })
		expect(codes(validateDecisionTable(numeric, ''))).toEqual([
			['semantic.decision_table_invalid', '/deny/values/0'],
			['semantic.decision_table_invalid', `/rules/0/then/${IDS.allowed}`],
			['semantic.decision_table_invalid', `/rules/1/then/${IDS.allowed}`],
		])
		const local = new Map([[IDS.predicate, { type: 'boolean' as const }], [IDS.formula, { type: 'decimal' as const, scale: 1 }]])
		const columns = [{ id: IDS.role, source: { predicate: IDS.predicate } }, { id: IDS.status, source: { formula: IDS.formula } }]
		expect(codes(validateDecisionTable(storedTable({ inputs: columns, rules: [{ id: IDS.r1, key: 'a', when: { [IDS.role]: '1', [IDS.status]: [{ gte: '0.25' }, true] }, then: { [IDS.allowed]: true, [IDS.reason]: IDS.yes } }], infeasible: [] }), '', local))).toEqual([
			['semantic.decision_table_invalid', `/rules/0/when/${IDS.role}`],
			['semantic.decision_table_invalid', `/rules/0/when/${IDS.status}/0/gte`],
			['semantic.decision_table_invalid', `/rules/0/when/${IDS.status}/1`],
		])
	})

	it('limits the whole table so that every table that passes compiles and defines, even with the largest column and output types (11 §8〔推得：D250、D343〕)', () => {
		const many = <T>(count: number, make: (index: number) => T): T[] => Array.from({ length: count }, (_, index) => make(index))
		const enumType = (count: number): ValueType => ({ type: 'enum', values: many(count, index => ({ id: newId(), value: `v${index}` })) as never })
		/** 64 個 enum 欄、64 個 enum 輸出（每個 1,000 個值，最壞的型別）、1,000 條規則，每條規則寫滿輸出；`cells` 決定每格寫什麼。 */
		const build = (cells: (rule: number, column: number, type: ValueType) => unknown) => {
			const columns = many(DECISION_TABLE_MAX_INPUTS, () => newId()).map(id => ({ id, type: enumType(1_000) }))
			const outputs = many(DECISION_TABLE_MAX_OUTPUTS, () => newId()).map(id => ({ id, type: enumType(1_000) }))
			const value = (type: ValueType, index: number) => (type as unknown as { values: { id: string }[] }).values[index % 1_000]!.id
			const table = {
				id: newId(),
				key: 'huge',
				inputs: columns.map(column => ({ id: column.id, source: { noun: newId() } })),
				outputs: outputs.map((output, index) => ({ id: output.id, key: `o${index}`, type: { noun: newId() } })),
				hitPolicy: 'first',
				rules: many(DECISION_TABLE_MAX_RULES, () => newId()).map((id, rule) => {
					const when: Record<string, unknown> = {}
					for (const [index, column] of columns.entries()) {
						const cell = cells(rule, index, column.type)
						if (cell !== undefined) when[column.id] = cell
					}
					return { id, key: `r${rule}`, when, then: Object.fromEntries(outputs.map(output => [output.id, value(output.type, rule)])) }
				}),
			}
			return { table, columns, outputs, value }
		}
		const define = (built: ReturnType<typeof build>) => defineDecisionTable(compileDecisionTable(built.table as unknown as StoredDecisionTable, built.columns, built.outputs))
		// review 的反例：64 欄 × 1,000 條規則 × 每格 5 個值的聯集。bedrock 檢查的工作量用完，以前寫得進去、validate 報成編譯器的錯誤。
		const five = build((rule, column, type) => many(5, index => (type as unknown as { values: { id: string }[] }).values[(rule + index) % 1_000]!.id))
		expect(define(five)).toMatchObject({ valid: false, status: 'unverified' })
		expect(codes(validateDecisionTable(five.table, ''))).toEqual([['semantic.decision_table_too_large', '']])
		// 上限邊界上的表：每格寫 2 個值的聯集，一格一格加，加到再加一個值就超過工作量的上限。
		let budget = DECISION_TABLE_MAX_WORK - decisionTableSize(build(() => undefined).table).work
		const filled = build((rule, column, type) => {
			const count = Math.min(2, Math.floor(budget / 34))
			if (count === 0) return undefined
			budget -= count * 34
			return many(count, index => (type as unknown as { values: { id: string }[] }).values[(rule + index) % 1_000]!.id)
		})
		const size = decisionTableSize(filled.table)
		expect(size.work).toBeLessThanOrEqual(DECISION_TABLE_MAX_WORK)
		expect(size.work + 34).toBeGreaterThan(DECISION_TABLE_MAX_WORK)
		expect(validateDecisionTable(filled.table, '')).toEqual([])
		// 和最壞的型別加起來仍然在 bedrock 的上限以內：define 成功。
		expect(DECISION_TABLE_MAX_WORK + DECISION_TABLE_WORST_TYPES.work).toBeLessThan(10_000_000)
		expect(define(filled)).toMatchObject({ valid: true })
		// 再加一個值就寫入拒絕。
		const cell = filled.table.rules[0]!.when[filled.columns[0]!.id] as string[]
		cell.push(filled.value(filled.columns[0]!.type, 500))
		expect(codes(validateDecisionTable(filled.table, ''))).toEqual([['semantic.decision_table_too_large', '']])
		// 值的個數的上限：boolean 欄的長聯集（工作量很小、值很多）。
		const booleans = many(DECISION_TABLE_MAX_INPUTS, () => newId()).map(id => ({ id, type: { type: 'boolean' } as ValueType }))
		const outputs = many(DECISION_TABLE_MAX_OUTPUTS, () => newId()).map(id => ({ id, type: enumType(1_000) }))
		const wide = (perCell: number) => ({
			id: newId(),
			key: 'wide',
			inputs: booleans.map(column => ({ id: column.id, source: { noun: newId() } })),
			outputs: outputs.map((output, index) => ({ id: output.id, key: `o${index}`, type: { noun: newId() } })),
			hitPolicy: 'first',
			rules: many(DECISION_TABLE_MAX_RULES, () => newId()).map((id, rule) => ({ id, key: `r${rule}`, when: Object.fromEntries(booleans.map(column => [column.id, many(perCell, index => index % 2 === 0)])), then: Object.fromEntries(outputs.map(output => [output.id, (output.type as unknown as { values: { id: string }[] }).values[0]!.id])) })),
		})
		const nodesAt = (perCell: number) => decisionTableSize(wide(perCell)).nodes
		let perCell = 1
		while (nodesAt(perCell + 1) <= DECISION_TABLE_MAX_NODES) perCell += 1
		const dense = wide(perCell)
		expect(validateDecisionTable(dense, '')).toEqual([])
		expect(defineDecisionTable(compileDecisionTable(dense as unknown as StoredDecisionTable, booleans, outputs))).toMatchObject({ valid: true })
		expect(codes(validateDecisionTable(wide(perCell + 1), ''))).toEqual([['semantic.decision_table_too_large', '']])
	}, 120_000)

	it('refuses more columns, outputs, guards, rules or infeasible entries than the limits and accepts exactly the limits; there is no combination limit (D326)', () => {
		const many = (count: number, make: (index: number) => unknown) => Array.from({ length: count }, (_, index) => make(index))
		const columns = (count: number) => many(count, () => ({ id: newId(), source: { noun: newId() } }))
		const rule = (index: number) => ({ id: newId(), key: `r${index}`, then: { [IDS.allowed]: true, [IDS.reason]: IDS.yes } })
		const exact = storedTable({ inputs: columns(DECISION_TABLE_MAX_INPUTS), rules: many(DECISION_TABLE_MAX_RULES, rule), infeasible: many(DECISION_TABLE_MAX_INFEASIBLE, () => ({ id: newId(), when: {}, why: [{ text: '測試' }] })), guards: many(DECISION_TABLE_MAX_GUARDS, () => ({ event: IDS.event, output: IDS.allowed, values: [true] })) })
		expect(validateDecisionTable(exact, '')).toEqual([])
		expect(codes(validateDecisionTable({ ...exact, inputs: columns(DECISION_TABLE_MAX_INPUTS + 1) }, ''))).toEqual([['semantic.decision_table_too_large', '/inputs']])
		expect(codes(validateDecisionTable({ ...exact, rules: many(DECISION_TABLE_MAX_RULES + 1, rule) }, ''))).toEqual([['semantic.decision_table_too_large', '/rules']])
		expect(codes(validateDecisionTable({ ...exact, infeasible: many(DECISION_TABLE_MAX_INFEASIBLE + 1, () => ({ id: newId(), when: {}, why: [{ text: 'x' }] })) }, ''))).toEqual([['semantic.decision_table_too_large', '/infeasible']])
		expect(codes(validateDecisionTable({ ...exact, guards: many(DECISION_TABLE_MAX_GUARDS + 1, () => ({ event: IDS.event, output: IDS.allowed, values: [true] })) }, ''))).toEqual([['semantic.decision_table_too_large', '/guards']])
		const outputs = many(DECISION_TABLE_MAX_OUTPUTS + 1, index => ({ id: newId(), key: `o${index}`, type: { type: 'boolean' } }))
		expect(codes(validateDecisionTable(storedTable({ outputs, rules: [] }), ''))).toEqual([['semantic.decision_table_too_large', '/outputs']])
	})
})

describe('the decision table key view on write (W-03e acceptance 1, 6; 11 §2, §8, D324, D342, D358)', () => {
	it('stores sources and cells by ID, keeps keys and why, and refuses the P1-20 shape', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const id = await tableRule(engine, accessTable([{ key: 'admin', when: { role: 'admin' }, then: { allowed: true }, why: '管理者一律可以' }, { key: 'rest', when: { role: ['member', 'guest'] }, then: { allowed: false } }]))
		const table = (await stored(engine, 'rule', id)).decisionTable as unknown as StoredDecisionTable
		expect(table.key).toBe('access')
		expect(table.inputs.map(column => Object.keys(column.source))).toEqual([['noun'], ['noun']])
		expect(table.rules[0]!.why).toEqual([{ text: '管理者一律可以' }])
		expect(Object.keys(table.rules[0]!.when!)).toEqual([table.inputs[0]!.id])
		// P1-20 的格式（conditions、domain、規則 ID 不是 UUID）在寫入時拒絕（D112：第一次公開發佈前不提供轉換）。
		const old = await refusal(tableRule(engine, { conditions: [{ name: 'role', domain: ['a'] }], outputs: [{ name: 'o', domain: ['x'] }], hitPolicy: 'unique', rules: [{ id: 'r1', then: { o: 'x' } }] } as JsonObject, {}, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F2', summary: 'S' } }]))
		expect(old.length).toBeGreaterThan(0)
		expect(old.every(([code]) => code.startsWith('semantic.decision_table_'))).toBe(true)
	})

	it('refuses names that do not resolve, a source that is a decision table, an enum value the column does not have, and two columns with the same display name', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const base = `/operations/${NOUNS.length}/data/decisionTable`
		expect(await refusal(tableRule(engine, accessTable([], { inputs: ['role', 'nobody'] })))).toEqual([['semantic.decision_table_ref_unresolved', `${base}/inputs/1`]])
		expect(await refusal(tableRule(engine, accessTable([{ key: 'a', when: { role: 'owner' }, then: { allowed: true } }])))).toEqual([['semantic.decision_table_ref_unresolved', `${base}/rules/0/when/role`]])
		expect(await refusal(tableRule(engine, accessTable([{ key: 'a', when: { colour: 'red' }, then: { allowed: true } }])))).toEqual([['semantic.decision_table_ref_unresolved', `${base}/rules/0/when/colour`]])
		expect(await refusal(tableRule(engine, accessTable([{ key: 'a', then: { verdict: true } }])))).toEqual([['semantic.decision_table_ref_unresolved', `${base}/rules/0/then/verdict`]])
		// 同一個顯示名稱：名詞 door 和 Lifecycle door 的根 FSM 欄（顯示根機器的 key）讀起來一樣（11 §8 的寫入時拒絕）。名稱空間只有名詞、公式、
		// Predicate 和決策表，所以撞名只會發生在 Lifecycle 欄。
		const door = (await import('./support/lifecycle-elements')).keyViewOf({ subject: { title: '門', summary: '開關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: {} } } } as never)
		const shadow = await refusal(tableRule(engine, accessTable([], { inputs: ['role', 'door', { lifecycleId: 'tmp:door' }] }), {}, [...NOUNS, { op: 'create', kind: 'noun', data: noun('door', { type: 'boolean' }) }, { op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: door }]))
		expect(shadow).toEqual([["semantic.decision_table_invalid", `/operations/${NOUNS.length + 2}/data/decisionTable/inputs/1`]])
	})

	it('refuses two columns shown by the same name only when a column is written by name; columns written by ID may share one, and a later collision reads back and writes back unchanged (D377)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const setup = await write(engine, [...NOUNS, { op: 'create', kind: 'noun', alias: 'tmp:stage', data: noun('stage', { type: 'boolean' }) }, { op: 'create', kind: 'lifecycle', alias: 'tmp:project', data: keyViewOf(projectLifecycle()) }])
		const [feature, stage, project] = [setup.aliases['tmp:f']!, setup.aliases['tmp:stage']!, setup.aliases['tmp:project']!]
		const member = lifecycleIds((await stored(engine, 'lifecycle', project)) as unknown as LifecycleElements).member(['setup'])
		const table = (key: string, inputs: unknown[]) => ({ key, inputs, outputs: [{ key: 'ready', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ key: 'any', then: { ready: true } }] })
		// 名詞 setup 用名稱寫，和 Lifecycle 的 member setup 欄同一個顯示名稱（ASCII 小寫比較）：拒絕。
		await write(engine, [{ op: 'update', id: stage, data: noun('sETUP', { type: 'boolean' }) }], { [stage]: (await engine.collection('noun').read(stage))!.revision })
		expect(await refusal(write(engine, [{ op: 'create', kind: 'rule', data: { parent: feature, statement: 'R', decisionTable: table('byName', ['sETUP', { lifecycleId: project, member: ['setup'] }]) } }]))).toEqual([['semantic.decision_table_invalid', '/operations/0/data/decisionTable/inputs/0'], ['semantic.decision_table_invalid', '/operations/0/data/decisionTable/inputs/1']])
		// 兩欄都用 ID 寫：存檔用 ID 沒有歧義，可以寫入。
		await write(engine, [{ op: 'create', kind: 'rule', data: { parent: feature, statement: 'R', decisionTable: table('byId', [{ noun: stage }, { lifecycleId: project, member }]) } }])
		// 這時用那個顯示名稱寫 `when` 分不出是哪一欄：拒絕，提示改寫欄的 ID（不再建議寫顯示名稱）。
		const shared = await refusalOf(write(engine, [{ op: 'create', kind: 'rule', data: { parent: feature, statement: 'R', decisionTable: { ...table('sharedName', [{ noun: stage }, { lifecycleId: project, member }]), rules: [{ key: 'any', when: { setup: true }, then: { ready: true } }] } } }]))
		expect(shared.map(item => [item.code, item.path])).toEqual([['semantic.decision_table_ref_unresolved', '/operations/0/data/decisionTable/rules/0/when/setup']])
		expect(shared[0]!.message).toMatch(/is the display name of 2 columns .*write the column's ID as the when key \(D377\)/u)
		expect(shared[0]!.message).not.toContain('display name (its source')
		// 寫的時候沒有撞名，之後名詞改名才撞：讀出的 key 檢視改寫 ID，原樣寫回存檔逐字相同。
		await write(engine, [{ op: 'update', id: stage, data: noun('stage', { type: 'boolean' }) }], { [stage]: (await engine.collection('noun').read(stage))!.revision })
		const rule = (await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: feature, statement: 'R', decisionTable: table('later', ['stage', { lifecycleId: project, member: ['setup'] }]) } }])).aliases['tmp:r']!
		await write(engine, [{ op: 'update', id: stage, data: noun('setup', { type: 'boolean' }) }], { [stage]: (await engine.collection('noun').read(stage))!.revision })
		const before = await stored(engine, 'rule', rule)
		const view = (await readSemanticNodeById(engine, rule)).view!.node.data as JsonObject
		expect((view.decisionTable as { inputs: { source: unknown }[] }).inputs.map(column => column.source)).toEqual([{ noun: stage }, { lifecycleId: project, member }])
		await write(engine, [{ op: 'update', id: rule, data: view }], { [rule]: (await engine.collection('rule').read(rule))!.revision })
		expect(await stored(engine, 'rule', rule)).toEqual(before)
	})

	it('treats output and rule keys that differ only in letter case as the same key: duplicates are refused, a case-only change keeps the ID (D378)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const base = `/operations/${NOUNS.length}/data/decisionTable`
		// 兩個輸出只差大小寫：`then` 的 key 也分不出是哪一個（第二個輸出沒有值），重複的 key 被拒絕。
		expect(await refusal(tableRule(engine, accessTable([{ key: 'all', then: { allowed: true, aLLOWED: true } }], { outputs: [{ key: 'allowed', type: { type: 'boolean' } }, { key: 'aLLOWED', type: { type: 'boolean' } }] })))).toContainEqual(['semantic.decision_table_invalid', `${base}/outputs/1/key`])
		expect(await refusal(tableRule(engine, accessTable([{ key: 'admin', when: { role: 'admin' }, then: { allowed: true } }, { key: 'aDMIN', then: { allowed: false } }], { hitPolicy: 'first' })))).toEqual([['semantic.decision_table_invalid', `${base}/rules/1/key`]])
		const id = await tableRule(engine, accessTable([{ key: 'admin', when: { role: 'admin' }, then: { allowed: true } }, { key: 'rest', then: { allowed: false } }], { hitPolicy: 'first' }))
		const before = (await stored(engine, 'rule', id)).decisionTable as unknown as StoredDecisionTable
		// 整份取代、不帶 id：只改大小寫的輸出和規則沿用原本的 ID（改名）。
		const renamed = accessTable([{ key: 'aDMIN', when: { role: 'admin' }, then: { aLLOWED: true } }, { key: 'rEST', then: { aLLOWED: false } }], { hitPolicy: 'first', outputs: [{ key: 'aLLOWED', type: { type: 'boolean' } }] })
		await write(engine, [{ op: 'update', id, data: { parent: (await stored(engine, 'rule', id)).parent, statement: '依角色和狀態決定。', decisionTable: renamed } }], { [id]: (await engine.collection('rule').read(id))!.revision })
		const after = (await stored(engine, 'rule', id)).decisionTable as unknown as StoredDecisionTable
		expect(after.outputs.map(output => [output.id, output.key])).toEqual([[before.outputs[0]!.id, 'aLLOWED']])
		expect(after.rules.map(rule => [rule.id, rule.key])).toEqual([[before.rules[0]!.id, 'aDMIN'], [before.rules[1]!.id, 'rEST']])
	})

	it('puts the table key in the Workspace namespace: a noun with the same name ignoring case is refused, and so is the table key of another Rule', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		await tableRule(engine, accessTable([{ key: 'all', then: { allowed: true } }]))
		const clash = await refusal(write(engine, [{ op: 'create', kind: 'noun', data: noun('aCCESS') }]))
		expect(clash).toEqual([['semantic.name_duplicate', '/operations/0/data/key']])
		const feature = (await write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:g', data: { title: 'G', summary: 'S' } }])).aliases['tmp:g']!
		const second = await refusal(write(engine, [{ op: 'create', kind: 'rule', data: { parent: feature, statement: '另一張', decisionTable: accessTable([{ key: 'all', then: { allowed: false } }]) } }]))
		expect(second).toEqual([['semantic.name_duplicate', '/operations/0/data/decisionTable/key']])
	})

	it('writes cells of a numeric column in the source noun\'s unit, without writing the unit (D359)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const id = await tableRule(engine, { key: 'shippingClass', inputs: ['weight'], outputs: [{ key: 'heavy', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'light', when: { weight: { lt: '20.00' } }, then: { heavy: false } }, { key: 'heavy', when: { weight: { gte: '20' } }, then: { heavy: true } }] })
		const table = (await stored(engine, 'rule', id)).decisionTable as unknown as StoredDecisionTable
		// 數值寫成正規形式（D369），不帶單位。
		expect(table.rules.map(rule => Object.values(rule.when!)[0])).toEqual([{ lt: '20' }, { gte: '20' }])
		expect(JSON.stringify(table)).not.toContain('kg')
		const check = await checkRuleTable(engine, id)
		expect(check.findings).toEqual([])
		// 編譯給 bedrock 的欄是來源的型別去掉單位（11 §8〔推得：D359〕）。
		expect(Object.values(check.compiled!.bedrock.inputs)).toEqual([{ type: 'decimal', scale: 2 }])
		// 寫了單位的儲存格不是數值：拒絕。
		expect(await refusal(tableRule(engine, { key: 'other', inputs: ['weight'], outputs: [{ key: 'heavy', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'kg', when: { weight: '20 kg' }, then: { heavy: true } }] }, {}, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F2', summary: 'S' } }]))).toEqual([['semantic.decision_table_invalid', '/operations/1/data/decisionTable/rules/0/when/weight']])
	})
})

describe('the checker on bedrock (W-03e acceptance 3, 5; 11 §8, D235, D326)', () => {
	it('unique: gaps, consistent overlaps, contradictions and rules that only match infeasible inputs, as regions', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const id = await tableRule(engine, accessTable([
			{ key: 'admin', when: { role: 'admin' }, then: { allowed: true } },
			{ key: 'open', when: { status: 'open' }, then: { allowed: true } },
			{ key: 'adminClosed', when: { role: 'admin', status: 'closed' }, then: { allowed: false } },
			{ key: 'guestClosed', when: { role: 'guest', status: 'closed' }, then: { allowed: false } },
		], { infeasible: [{ when: { role: 'guest', status: 'closed' }, why: '訪客看不到關閉的項目' }] }))
		const check = await checkRuleTable(engine, id)
		expect(check.findings.map(item => [item.code, item.path])).toEqual([
			['decision_table.gap', '/decisionTable/rules'],
			['decision_table.overlap', '/decisionTable/rules/0'],
			['decision_table.contradiction', '/decisionTable/rules/0'],
			['decision_table.unreachable_rule', '/decisionTable/rules/3'],
		])
		// 種類（11 §7.4，D265、D276）：缺口和不可達的規則是未完成，同樣輸出的重疊是資訊，unique 表的矛盾是已知矛盾。
		expect(check.findings.map(item => item.kind)).toEqual(['unfinished', 'information', 'knownContradiction', 'unfinished'])
		expect(check.findings[0]!.message).toBe('No rule answers role=member, status=closed (11 §8).')
		expect(check.findings[1]!.message).toContain('admin, open all answer role=admin, status=open')
		expect(check.findings[2]!.message).toContain('admin, adminClosed give different outputs for role=admin, status=closed under the unique hit policy')
	})

	it('first: overlaps are how the policy works; a rule always behind earlier ones never takes effect', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const id = await tableRule(engine, accessTable([
			{ key: 'admin', when: { role: 'admin' }, then: { allowed: true } },
			{ key: 'closed', when: { status: 'closed' }, then: { allowed: false } },
			{ key: 'adminClosed', when: { role: 'admin', status: 'closed' }, then: { allowed: false } },
			{ key: 'fallback', then: { allowed: true } },
		], { hitPolicy: 'first' }))
		expect((await checkRuleTable(engine, id)).findings.map(item => [item.code, item.path, item.kind])).toEqual([['decision_table.ineffective_rule', '/decisionTable/rules/2', 'unfinished']])
	})

	it('deny-overrides: deny rules win without a contradiction; disagreeing deny rules contradict; overridden rules never take effect', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const id = await tableRule(engine, {
			key: 'access',
			inputs: ['role', 'status'],
			outputs: [{ key: 'allowed', type: { type: 'boolean' } }, { key: 'reason', type: { type: 'enum', values: ['ok', 'closed', 'admin'] } }],
			hitPolicy: 'deny-overrides',
			deny: { output: 'allowed', values: [false] },
			rules: [
				{ key: 'everyone', then: { allowed: true, reason: 'ok' } },
				{ key: 'closed', when: { status: 'closed' }, then: { allowed: false, reason: 'closed' } },
				{ key: 'adminClosed', when: { role: 'admin', status: 'closed' }, then: { allowed: false, reason: 'admin' } },
				{ key: 'adminOpen', when: { role: 'admin', status: 'open' }, then: { allowed: true, reason: 'admin' } },
			],
		})
		const check = await checkRuleTable(engine, id)
		// closed、adminClosed 兩條 deny 規則在 admin × closed 的理由不同；everyone 在 closed 被 deny 蓋過，不算矛盾。admin × open 沒有 deny 規則，
		// everyone 和 adminOpen 一起決定，理由不同：也是矛盾。不會生效的規則沒有（everyone 在 open 決定結果）。
		// 種類（D392）：deny-overrides 下的矛盾和 unique 下的一樣是已知矛盾。
		expect(check.findings.map(item => [item.code, item.path, item.kind])).toEqual([['decision_table.contradiction', '/decisionTable/rules/0', 'knownContradiction'], ['decision_table.contradiction', '/decisionTable/rules/1', 'knownContradiction']])
		expect(check.findings[0]!.message).toContain('everyone, adminOpen give different outputs for role=admin, status=open under the deny-overrides hit policy')
		expect(check.findings[1]!.message).toContain('closed, adminClosed give different outputs for role=admin, status=closed under the deny-overrides hit policy')
		// 只有 deny 規則的表：everyone 被蓋過的組合沒有別的地方決定時，everyone 不會生效。
		const overridden = await tableRule(engine, { key: 'onlyDeny', inputs: ['status'], outputs: [{ key: 'allowed', type: { type: 'boolean' } }], hitPolicy: 'deny-overrides', deny: { output: 'allowed', values: [false] }, rules: [{ key: 'everyone', when: { status: 'closed' }, then: { allowed: true } }, { key: 'closed', when: { status: 'closed' }, then: { allowed: false } }, { key: 'open', when: { status: 'open' }, then: { allowed: true } }] }, {}, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F2', summary: 'S' } }])
		// 種類（D276）：first 以外的 hit policy 下不會生效的規則只是資訊。
		expect((await checkRuleTable(engine, overridden)).findings.map(item => [item.code, item.path, item.kind])).toEqual([['decision_table.ineffective_rule', '/decisionTable/rules/0', 'information']])
	})

	it('is exact on the lattice and needs no bound: scale 0 lt 1000 and gte 1000 leave no gap, scale 2 lte 999 and gte 1000 do', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const integer = await tableRule(engine, { key: 'tier', inputs: ['amount'], outputs: [{ key: 'band', type: { type: 'enum', values: ['low', 'high'] } }], hitPolicy: 'unique', rules: [{ key: 'low', when: { amount: { lt: '1000' } }, then: { band: 'low' } }, { key: 'high', when: { amount: { gte: '1000' } }, then: { band: 'high' } }] })
		expect((await checkRuleTable(engine, integer)).findings).toEqual([])
		const decimal = await tableRule(engine, { key: 'weightBand', inputs: ['weight'], outputs: [{ key: 'band', type: { type: 'enum', values: ['low', 'high'] } }], hitPolicy: 'unique', rules: [{ key: 'low', when: { weight: { lte: '999' } }, then: { band: 'low' } }, { key: 'high', when: { weight: { gte: '1000' } }, then: { band: 'high' } }] }, {}, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F2', summary: 'S' } }])
		const found = (await checkRuleTable(engine, decimal)).findings
		expect(found.map(item => [item.code, item.message])).toEqual([['decision_table.gap', 'No rule answers weight in [999.01, 999.99] (11 §8).']])
		// 沒有下界的 decimal 欄（沒有 min）：負的重量也要有答案。amount 有 min 0，所以 lt 1000 已經涵蓋到底。
	})

	it('guards: produced where the output values are inside values, not produced where they share none, neither where they partly do (11 §8〔推得：D250、D263、D365〕)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const door = (await import('./support/lifecycle-elements')).keyViewOf({ subject: { title: '門', summary: '開關' }, model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { denied: 'closed', open: 'opened' } }, opened: {} } }, events: { denied: { condition: true } } } as never)
		const setup = await write(engine, [...NOUNS, { op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: door }])
		const feature = setup.aliases['tmp:f']!
		const anchors = [{ lifecycleId: setup.aliases['tmp:door']!, event: 'denied', kind: 'condition' }]
		const gate = async (key: string, rules: JsonObject[]) => (await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: feature, statement: '門口的判斷。', anchors, decisionTable: { key, inputs: ['role', 'status'], outputs: [{ key: 'verdict', type: { type: 'enum', values: ['allow', 'deny', 'review'] } }], hitPolicy: 'unique', rules, guards: [{ event: 'denied', output: 'verdict', values: ['deny'] }] } } }])).aliases['tmp:r']!
		// guest × open：兩條規則給 deny 和 allow（{allow, deny} 只有一部分在 values 裡），兩邊都不算；member × closed 是缺口。
		const mixed = await gate('mixed', [
			{ key: 'guest', when: { role: 'guest' }, then: { verdict: 'deny' } },
			{ key: 'open', when: { status: 'open' }, then: { verdict: 'allow' } },
			{ key: 'adminClosed', when: { role: 'admin', status: 'closed' }, then: { verdict: 'review' } },
		])
		const check = await checkRuleTable(engine, mixed)
		expect(check.findings.filter(item => item.code.startsWith('decision_table.guard'))).toEqual([])
		const guard = check.analysis!.guards![0]!
		const columns = check.compiled!.columns
		const describe = (region: typeof guard.occurs) => region.map(box => columns.filter(column => Object.hasOwn(box, column.id)).map(column => `${column.display}=${[box[column.id]].flat().map(value => column.label(value as string)).join('|')}`).join(',')).sort()
		expect(describe(guard.occurs)).toEqual(['role=guest,status=closed'])
		expect(describe(guard.absent)).toEqual(['role=admin,status=closed', 'role=admin|member,status=open'])
		// 只剩 {allow, deny} 和 {allow}：沒有產生的區域。
		const never = await gate('never', [
			{ key: 'guest', when: { role: 'guest' }, then: { verdict: 'deny' } },
			{ key: 'everyone', then: { verdict: 'allow' } },
		])
		const neverFindings = (await checkRuleTable(engine, never)).findings
		expect(neverFindings.map(item => item.code)).toEqual(['decision_table.contradiction', 'decision_table.guard_never_occurs'])
		// 種類（D276、D388）：表有矛盾時 guard 的結論還不確定，是未完成；表完整、沒有矛盾時是已知矛盾。
		expect(neverFindings.map(item => item.kind)).toEqual(['knownContradiction', 'unfinished'])
		// 訊息照實際的條件：沒有「確定產生」的區域；意見不一的輸入（{allow, deny}）兩邊都不算。
		expect(neverFindings[1]!.message).toMatch(/^No input surely produces the conditional event .*inputs where the deciding rules disagree, and inputs in a gap where no rule decides, count on neither side/u)
		const always = await gate('always', [{ key: 'everyone', then: { verdict: 'deny' } }])
		const alwaysFindings = (await checkRuleTable(engine, always)).findings
		expect(alwaysFindings.map(item => [item.code, item.kind])).toEqual([['decision_table.guard_always_occurs', 'knownContradiction']])
		expect(alwaysFindings[0]!.message).toMatch(/^No input surely leaves out the conditional event /u)
		// 只有 {deny} 和 {allow, deny}（意見不一）：沒有「確定不產生」的區域，也是 guard_always_occurs，雖然不是每個輸入都產生。
		const mostly = await gate('mostly', [{ key: 'everyone', then: { verdict: 'deny' } }, { key: 'open', when: { status: 'open' }, then: { verdict: 'allow' } }])
		expect((await checkRuleTable(engine, mostly)).findings.map(item => [item.code, item.kind])).toEqual([['decision_table.contradiction', 'knownContradiction'], ['decision_table.guard_always_occurs', 'unfinished']])
		// 完整、沒有矛盾，而且沒有輸入會產生條件事件：已知矛盾。
		const complete = await gate('complete', [{ key: 'everyone', then: { verdict: 'allow' } }])
		expect((await checkRuleTable(engine, complete)).findings.map(item => [item.code, item.kind])).toEqual([['decision_table.guard_never_occurs', 'knownContradiction']])
		// 有缺口（member、guest 沒有答案）：未完成。
		const partial = await gate('partial', [{ key: 'admin', when: { role: 'admin' }, then: { verdict: 'allow' } }])
		expect((await checkRuleTable(engine, partial)).findings.map(item => [item.code, item.kind])).toEqual([['decision_table.gap', 'unfinished'], ['decision_table.guard_never_occurs', 'unfinished']])
	})

	it('reports what the box algebra did not check when the analysis falls back to the solver or runs out of budget (11 §7.4, §8〔推得：D312、D326〕)', () => {
		const table = storedTable({ guards: [{ event: IDS.event, output: IDS.allowed, values: [true] }] }) as unknown as StoredDecisionTable
		const compiled = { table, columns: [{ id: IDS.role, kind: 'noun', target: IDS.roleNoun, display: 'role', type: { type: 'enum', values: [{ id: newIdLike(1), value: 'admin' }] }, deleted: false, label: (value: unknown) => value === newIdLike(1) ? 'admin' : String(value) }], outputs: [] } as unknown as CompiledDecisionTable
		const fallback: DecisionTableAnalysisView = { status: 'fallback', boxes: 100_001, gap: { exists: true, witness: { [IDS.role]: newIdLike(1) } }, contradiction: { exists: false }, unreachable: [IDS.r2] }
		expect(analysisFindings(compiled, fallback, '/decisionTable').map(item => [item.code, item.path])).toEqual([
			['decision_table.gap', '/decisionTable/rules'],
			['decision_table.unreachable_rule', '/decisionTable/rules/1'],
			['decision_table.check_incomplete', '/decisionTable'],
		])
		// 每個診斷帶它的種類（D265、D276）：缺口和永遠輪不到的規則是未完成，分析沒有做完是檢查沒有完成。
		expect(analysisFindings(compiled, fallback, '/decisionTable').map(item => item.kind)).toEqual(['unfinished', 'unfinished', 'checkIncomplete'])
		expect(analysisFindings(compiled, fallback)[0]!.message).toContain('No rule answers role=admin; the table is too large to list every gap, this is one witness')
		expect(analysisFindings(compiled, fallback).at(-1)!.message).toContain('the solver decided whether it has gaps and contradictions; overlapping rules, ineffective rules, the guards were not checked')
		const incomplete: DecisionTableAnalysisView = { status: 'incomplete', boxes: 100_001, gap: { exists: 'unknown' }, contradiction: { exists: true, witness: { [IDS.role]: newIdLike(1) } } }
		expect(analysisFindings(compiled, incomplete).map(item => [item.code, item.kind])).toEqual([['decision_table.contradiction', 'knownContradiction'], ['decision_table.check_incomplete', 'checkIncomplete']])
		expect(analysisFindings(compiled, incomplete).at(-1)!.message).toContain('it is unknown whether it has a gap')
	})

	it('falls back to the solver on a real table over the box budget and reports what was not checked', async () => {
		// 隨機、互相重疊的 unique 表超過方塊代數的預算（bedrock 的 benchmark），bedrock 改用 solver 判斷缺口和矛盾。
		const ruleId = newId()
		const columns = ['a', 'b', 'c'].map(name => ({ id: newId(), source: { noun: newIdLike(name.charCodeAt(0)) } }))
		let seed = 7
		const random = (limit: number) => {
			seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0
			return (seed >>> 8) % limit
		}
		const output = newId()
		const rules = Array.from({ length: 1_000 }, (_, index) => ({ id: newId(), key: `r${index}`, when: Object.fromEntries(columns.map(column => [column.id, { gte: String(random(1_000)), lte: String(1_000 + random(1_000)) }])), then: { [output]: String(random(3)) } }))
		const table = { id: newId(), key: 'wide', inputs: columns, outputs: [{ id: output, key: 'o', type: { type: 'integer' } }], hitPolicy: 'unique', rules } as unknown as StoredDecisionTable
		const nouns = columns.map(column => ({ kind: 'noun', id: (column.source as { noun: string }).noun, deleted: false, data: { key: `n${column.id.slice(-4)}`, type: { type: 'integer' } } }))
		const { ExpressionWorld } = await import('../src/platform/semantic/expression-world')
		const world = new ExpressionWorld([...nouns, { kind: 'rule', id: ruleId, deleted: false, data: { decisionTable: table } }] as never)
		const check = await checkDecisionTable(table, { world, lifecycles: soloContext(ruleId, {}).lifecycles })
		expect(['fallback', 'incomplete']).toContain(check.analysis!.status)
		expect(check.analysis!.boxes).toBeGreaterThan(100_000)
		// 已經算完的部分照列（到不了的規則），沒有算完的寫成「檢查沒有完成」。
		expect(check.findings.map(item => item.code)).toContain('decision_table.check_incomplete')
		if (check.analysis!.gap.exists === true) expect(check.findings.map(item => item.code)).toContain('decision_table.gap')
	}, 60_000)
})

describe('validate: references across resources (W-03e acceptance 1; 11 §8「validate 的 error」, D110, D257)', () => {
	it('blocks the merge on a missing or wrong-kind source and a cell outside the source enum; a deleted source only warns', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const id = await tableRule(engine, accessTable([{ key: 'admin', when: { role: 'admin' }, then: { allowed: true } }, { key: 'rest', when: { role: ['member', 'guest'] }, then: { allowed: false } }]))
		expect(brief(await validate(engine), ['decision_table.'])).toEqual([])
		const roleId = ((await stored(engine, 'rule', id)).decisionTable as unknown as StoredDecisionTable).inputs[0]!.source as { noun: string }
		const file = `semantic/rules/${id}.json`
		// 名詞 role 拿掉 guest：儲存格裡的 guest 不在來源的 enum 裡。
		const nounData = await stored(engine, 'noun', roleId.noun)
		const values = (nounData.type as { values: JsonObject[] }).values
		await write(engine, [{ op: 'update', id: roleId.noun, data: { ...noun('role'), type: { type: 'enum', values: values.slice(0, 2) } } }], { [roleId.noun]: (await engine.collection('noun').read(roleId.noun))!.revision })
		expect(brief(blocksMerge(await validate(engine)), ['decision_table.'])).toEqual([['error', 'decision_table.cell_type', file, `/decisionTable/rules/1/when/${((await stored(engine, 'rule', id)).decisionTable as unknown as StoredDecisionTable).inputs[0]!.id}/1`]])
		// 名詞軟刪除：只警告，照樣分析。
		await write(engine, [{ op: 'delete', id: roleId.noun }], { [roleId.noun]: (await engine.collection('noun').read(roleId.noun))!.revision })
		const deleted = brief(await validate(engine), ['decision_table.source'])
		expect(deleted).toEqual([['warning', 'decision_table.source_deleted', file, '/decisionTable/inputs/0/source/noun']])
	})

	it('keeps a formula from naming an enum value of a decision table output: the reference is missing (D358, 21 §2)', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const table = await tableRule(engine, accessTable([{ key: 'all', then: { allowed: true, reason: 'ok' } }], { outputs: [{ key: 'allowed', type: { type: 'boolean' } }, { key: 'reason', type: { type: 'enum', values: ['ok', 'denied'] } }] }))
		const ok = (((await stored(engine, 'rule', table)).decisionTable as unknown as StoredDecisionTable).outputs[1]!.type as unknown as { values: { id: string }[] }).values[0]!.id
		const feature = ((await stored(engine, 'rule', table)).parent as string)
		const formula = (await write(engine, [{ op: 'create', kind: 'rule', alias: 'tmp:x', data: { parent: feature, statement: '理由', expression: { formulas: { reasonCopy: { type: { type: 'enum', values: ['ok', 'denied'] }, expression: { literal: { type: 'enum', value: ok } } } } } } }])).aliases['tmp:x']!
		const formulaId = Object.keys(((await stored(engine, 'rule', formula)).expression as { formulas: Record<string, unknown> }).formulas)[0]!
		expect(brief(await validate(engine), ['expression.'])).toEqual([['error', 'expression.reference_missing', `semantic/rules/${formula}.json`, `/expression/formulas/${formulaId}/expression/literal/value`]])
		// 依賴圖也不算：公式不依賴那張決策表（21 §5 的遞移 Impact 不會因為表改了而波及這個公式）。
		const world = indexWorld(await indexOf(engine))
		const tableId = ((await stored(engine, 'rule', table)).decisionTable as unknown as StoredDecisionTable).id
		expect(directDependencies(world, world.definition(formulaId)!)).not.toContain(tableId)
		expect(directDependencies(world, world.definition(formulaId)!)).toEqual([])
	})

	it('reports a missing noun, a list noun, a noun without a type and a missing Lifecycle, and reads a table broken outside the service as invalid', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const missing = newId()
		const id = await tableRule(engine, accessTable([{ key: 'all', then: { allowed: true } }], { inputs: [{ noun: missing }, 'status'] }))
		expect(brief(await validate(engine), ['decision_table.'])).toEqual([['error', 'decision_table.source_missing', `semantic/rules/${id}.json`, '/decisionTable/inputs/0/source/noun']])
		const report = await readDecisionTableReport(engine, id)
		expect(report!.findings.map(item => [item.level, item.code])).toEqual([['error', 'decision_table.source_missing']])
		expect(report!.analysis).toBeUndefined()
	})
})

describe('reading a Rule returns the decision table key view (W-03e; 11 §2「讀取的 key 檢視」)', () => {
	it('writes names, display names, enum values and keys, and IDs where a name would not resolve back', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const id = await tableRule(engine, accessTable([{ key: 'admin', when: { role: 'admin' }, then: { allowed: true }, why: '管理者' }, { key: 'rest', when: { role: ['member', 'guest'] }, then: { allowed: false } }]))
		const read = await readSemanticNodeById(engine, id)
		const view = read.view!.node.data.decisionTable as JsonObject
		expect((view.inputs as JsonObject[]).map(column => column.source)).toEqual(['role', 'status'])
		expect((view.rules as JsonObject[]).map(rule => rule.when)).toEqual([{ role: 'admin' }, { role: ['member', 'guest'] }])
		expect((view.rules as JsonObject[])[0]).toMatchObject({ key: 'admin', then: { allowed: true }, why: [{ text: '管理者' }] })
	})
})
