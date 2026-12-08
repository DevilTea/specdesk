import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { DECISION_TABLE_MAX_COMBINATIONS, validateDecisionTable, type DecisionTable, type DecisionTableWhen } from '../src/platform/semantic/decision-table'
import {
	analyzeDecisionTable,
	checkDecisionTable,
	NO_LIFECYCLES,
	readDecisionTableReport,
	type DecisionTableCombination,
	type LifecycleDomainResolver,
} from '../src/platform/semantic/decision-table-check'
import { createSemanticNode, readSemanticNode, updateSemanticNode } from '../src/platform/semantic/nodes'
import { SemanticValidationError } from '../src/platform/semantic/schema'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { makeStorageProject, NOTES } from './support/storage-project'

// 驗收依據（P1-20，docs/plan/phase-1.md）：「結束條件 3 的決策表兩點；引用不存在的 Lifecycle 狀態照 D110；三種 hit policy 各有測試；
// 超過上限的表拒絕寫入」。行為照 RFC：
// - 11 §2（D250）寫入時拒絕表格本身的不一致：`when` 不在 domain 裡、引用不存在的條件或輸出、domain 是空的、規則 ID 重複、
//   deny-overrides 沒有指定 deny 值、`guards[]` 引用不存在的輸出或不在輸出 domain 裡的值；引用 Lifecycle 的名稱不存在照 D110。
// - 11 §8（D235、D241、D250）：格式；statement 照樣必填；完整性（宣告不可能的除外）、矛盾和重疊、到不了的規則、在這個 hit policy
//   下不會生效的規則都是診斷，不擋寫入；笛卡兒積超過上限拒絕寫入；condition Rule 的 `guards[]`，發生和不發生都要有組合。
// - 21 §2（D250）：引用 Lifecycle 的兩層解析，Lifecycle 存在但名稱不存在算目標不存在，Lifecycle 已軟刪除算已軟刪除。
// - 結束條件 3：試作的兩張表（docs/research/2026-12-02-spikes/spike-rules/dt/）轉成 11 §8 的格式當 fixture，結果和試作的紀錄
//   （`out/dt-*.json`）一致；git 失敗分類表拿掉 D237 的規則時找出 push 的 staleLease、refLocked 兩個缺口。

const SPIKE_OUT = join(import.meta.dirname, '..', 'docs', 'research', '2026-12-02-spikes', 'spike-rules', 'out')
const FIXTURES = join(import.meta.dirname, 'fixtures', 'decision-tables')
const json = <T>(path: string): T => JSON.parse(readFileSync(path, 'utf8')) as T

type GitFixture = { d237RuleIds: string[]; table: DecisionTable }
type ProjectFixture = { lifecycleId: string; lifecycleStates: Record<string, string[]>; deny: { output: string; values: string[] }; table: DecisionTable }
type SpikeResult = { total: number; infeasible: number; feasible: number; gaps: DecisionTableCombination[]; overlaps: { combo: string }[]; conflicts: { combo: string; rules: string[] }[]; unreachable: string[]; neverEffective: string[] }

const LIFECYCLE = '019ae000-0000-7000-8000-000000000002'

/**
 * 決策表引用 Lifecycle 的地方存元素 ID（member 路徑、狀態、guard 的事件，D323）。測試裡用名稱寫，{@link sid} 換成依名稱固定的 ID，
 * {@link named} 把結果裡的 ID 換回名稱比較。
 */
const NAMES = new Map<string, string>()
function sid(name: string): string {
	const id = `019ae000-0000-7000-8000-${createHash('sha256').update(name).digest('hex').slice(0, 12)}`
	NAMES.set(id, name)
	return id
}
function named<T>(value: T): T {
	if (typeof value === 'string') return (NAMES.get(value) ?? value) as T
	if (Array.isArray(value)) return value.map(named) as T
	if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, named(item)])) as T
	return value
}

/** 名稱寫的表（Lifecycle 條件的 `member` 寫成 `a.b`）換成存放的形狀：member 路徑、Lifecycle 條件的值和 guard 的事件換成 ID。 */
function withIds(table: unknown): DecisionTable {
	const source = table as DecisionTable & { conditions: (DecisionTable['conditions'][number] & { member?: string | string[] })[] }
	const lifecycleNames = new Set(source.conditions.filter(condition => 'lifecycleId' in condition).map(condition => condition.name))
	const when = (value: DecisionTableWhen | undefined) => value && Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, lifecycleNames.has(name) ? (Array.isArray(entry) ? entry.map(sid) : sid(entry as string)) : entry]))
	return {
		...source,
		conditions: source.conditions.map(condition => 'lifecycleId' in condition && typeof condition.member === 'string' ? { ...condition, member: String(condition.member).split('.').map(sid) } : condition) as DecisionTable['conditions'],
		...(source.infeasible ? { infeasible: source.infeasible.map(item => ({ ...item, when: when(item.when)! })) } : {}),
		rules: source.rules.map(rule => rule.when === undefined ? rule : { ...rule, when: when(rule.when) }),
		...(source.guards ? { guards: source.guards.map(guard => ({ ...guard, event: sid(guard.event) })) } : {}),
	}
}

/** 一張小表：兩個條件、一個輸出。 */
function small(rules: DecisionTable['rules'], extra: Partial<DecisionTable> = {}): DecisionTable {
	return {
		conditions: [{ name: 'role', domain: ['admin', 'member', 'guest'] }, { name: 'state', domain: ['open', 'closed'] }],
		outputs: [{ name: 'allowed', domain: ['yes', 'no'] }],
		hitPolicy: 'unique',
		rules,
		...extra,
	}
}

/** 測試用的 Lifecycle 解析：`states` 是每個 member 路徑（名稱以 `.` 連接）的狀態名稱；`deleted` 時是已軟刪除。domain 是狀態的 ID。 */
function stubLifecycles(lifecycleId: string, states: Record<string, readonly string[]>, deleted = false): LifecycleDomainResolver {
	return (ref) => {
		if (ref.lifecycleId !== lifecycleId) return { status: 'lifecycle_missing' }
		const found = ref.member === undefined ? undefined : states[ref.member.map(id => NAMES.get(id) ?? id).join('.')]
		return found ? { status: 'found', deleted, states: found.map(sid), label: (id: string) => NAMES.get(id) ?? id } : { status: 'member_missing' }
	}
}

const codes = (diagnostics: readonly { code: string; path: string }[]) => diagnostics.map(item => [item.code, item.path])

describe('decision table format and write-time refusals (11 §2, §8, D250)', () => {
	it('accepts a well-formed table, including Lifecycle conditions whose values it cannot check yet', () => {
		expect(validateDecisionTable(small([{ id: 'r1', when: { role: 'admin' }, then: { allowed: 'yes' } }, { id: 'r2', then: { allowed: 'no' } }], {
			hitPolicy: 'first',
			infeasible: [{ when: { role: 'guest', state: 'closed' }, why: '訪客看不到關閉的項目' }],
			guards: [{ event: sid('accessDenied'), output: 'allowed', values: ['no'] }],
		}), '')).toEqual([])
		const lifecycleTable = withIds({
			conditions: [{ name: 'phase', lifecycleId: LIFECYCLE, member: 'setup' }, { name: 'single', lifecycleId: LIFECYCLE }],
			outputs: [{ name: 'allowed', domain: ['yes', 'no'] }],
			hitPolicy: 'deny-overrides',
			deny: { output: 'allowed', values: ['no'] },
			rules: [{ id: 'r1', when: { phase: ['anything', 'goes'], single: 'idle' }, then: { allowed: 'no' } }],
		})
		expect(validateDecisionTable(lifecycleTable, '')).toEqual([])
		// 引用 Lifecycle 的地方存元素 ID（D323）：名稱、不是 ID 陣列的 member 路徑在寫入時拒絕；是不是那台 FSM 的狀態照 D110 寫入時不查。
		expect(codes(validateDecisionTable({ ...lifecycleTable, conditions: [{ name: 'phase', lifecycleId: LIFECYCLE, member: 'setup' }, { name: 'single', lifecycleId: LIFECYCLE }], rules: [{ id: 'r1', when: { phase: ['anything'], single: 'idle' }, then: { allowed: 'no' } }] } as unknown as DecisionTable, ''))).toEqual([
			['semantic.invalid_value', '/conditions/0/member'],
			['semantic.invalid_id', '/rules/0/when/phase/0'],
			['semantic.invalid_id', '/rules/0/when/single'],
		])
		expect(codes(validateDecisionTable(small([{ id: 'r', then: { allowed: 'no' } }], { guards: [{ event: 'accessDenied', output: 'allowed', values: ['no'] }] }), ''))).toEqual([['semantic.invalid_id', '/guards/0/event']])
	})

	it('refuses when-values outside the domain, unknown conditions and outputs, empty domains, duplicate rule IDs', () => {
		expect(codes(validateDecisionTable(small([
			{ id: 'r1', when: { role: 'owner', state: ['open', 'archived'] }, then: { allowed: 'maybe' } },
			{ id: 'r1', when: { colour: 'red' }, then: { allowed: 'yes', reason: 'x' } },
		], { infeasible: [{ when: { state: 'gone' }, why: 'x' }] }), ''))).toEqual([
			['semantic.decision_table_value_outside_domain', '/infeasible/0/when/state'],
			['semantic.decision_table_value_outside_domain', '/rules/0/when/role'],
			['semantic.decision_table_value_outside_domain', '/rules/0/when/state/1'],
			['semantic.decision_table_value_outside_domain', '/rules/0/then/allowed'],
			['semantic.decision_table_duplicate_rule_id', '/rules/1/id'],
			['semantic.decision_table_unknown_condition', '/rules/1/when/colour'],
			['semantic.decision_table_unknown_output', '/rules/1/then/reason'],
		])
		expect(codes(validateDecisionTable({ conditions: [{ name: 'a', domain: [] }], outputs: [{ name: 'o', domain: [] }], hitPolicy: 'unique', rules: [] }, ''))).toEqual([
			['semantic.decision_table_empty_domain', '/conditions/0/domain'],
			['semantic.decision_table_empty_domain', '/outputs/0/domain'],
		])
		// 每條規則決定每個輸出；名稱、domain 的值不重複。
		expect(codes(validateDecisionTable({
			conditions: [{ name: 'a', domain: ['x', 'x'] }, { name: 'a', domain: ['y'] }],
			outputs: [{ name: 'o', domain: ['1'] }, { name: 'p', domain: ['2'] }],
			hitPolicy: 'unique',
			rules: [{ id: 'r1', then: { o: '1' } }],
		}, ''))).toEqual([
			['semantic.decision_table_duplicate_value', '/conditions/0/domain/1'],
			['semantic.decision_table_duplicate_name', '/conditions/1/name'],
			['semantic.decision_table_missing_output', '/rules/0/then/p'],
		])
	})

	it('refuses deny-overrides without deny values, and deny on another hit policy', () => {
		expect(codes(validateDecisionTable(small([], { hitPolicy: 'deny-overrides' }), ''))).toEqual([['semantic.decision_table_missing_deny', '/deny']])
		expect(codes(validateDecisionTable(small([], { hitPolicy: 'deny-overrides', deny: { output: 'verdict', values: ['no'] } }), ''))).toEqual([['semantic.decision_table_unknown_output', '/deny/output']])
		expect(codes(validateDecisionTable(small([], { hitPolicy: 'deny-overrides', deny: { output: 'allowed', values: ['never'] } }), ''))).toEqual([['semantic.decision_table_value_outside_domain', '/deny/values/0']])
		expect(codes(validateDecisionTable(small([], { hitPolicy: 'first', deny: { output: 'allowed', values: ['no'] } }), ''))).toEqual([['semantic.invalid_value', '/deny']])
		expect(codes(validateDecisionTable(small([], { hitPolicy: 'collect' as never }), ''))).toEqual([['semantic.invalid_value', '/hitPolicy']])
	})

	it('refuses guards that name a missing output or a value outside its domain', () => {
		expect(codes(validateDecisionTable(small([], { guards: [{ event: sid('denied'), output: 'verdict', values: ['no'] }, { event: sid('denied'), output: 'allowed', values: ['no', 'never'] }, { event: '', output: 'allowed', values: [] }] }), ''))).toEqual([
			['semantic.decision_table_guard_unknown_output', '/guards/0/output'],
			['semantic.decision_table_guard_value_outside_domain', '/guards/1/values/1'],
			['semantic.required', '/guards/2/values'],
			['semantic.required', '/guards/2/event'],
		])
	})

	it('refuses a table whose own conditions make more combinations than the cap; Lifecycle conditions do not count at write time', () => {
		const values = (count: number) => Array.from({ length: count }, (_, index) => `v${index}`)
		const at = (first: number, second: number) => ({ conditions: [{ name: 'a', domain: values(first) }, { name: 'b', domain: values(second) }], outputs: [{ name: 'o', domain: ['x'] }], hitPolicy: 'first', rules: [{ id: 'r', then: { o: 'x' } }] })
		expect(DECISION_TABLE_MAX_COMBINATIONS).toBe(10_000)
		expect(validateDecisionTable(at(100, 100), '')).toEqual([])
		expect(codes(validateDecisionTable(at(101, 100), ''))).toEqual([['semantic.decision_table_too_large', '/conditions']])
		const withLifecycle = { ...at(100, 100), conditions: [...at(100, 100).conditions, { name: 'phase', lifecycleId: LIFECYCLE, member: [sid('setup')] }] }
		expect(validateDecisionTable(withLifecycle, '')).toEqual([])
	})

	it('refuses malformed parts: unknown fields, a domain on a Lifecycle condition, a bad lifecycleId, empty value lists, missing why', () => {
		expect(codes(validateDecisionTable({
			conditions: [{ name: 'phase', lifecycleId: 'project', domain: ['a'] }],
			outputs: [{ name: 'o', domain: ['x'] }],
			hitPolicy: 'unique',
			infeasible: [{ when: {} }],
			rules: [{ id: 'r', when: { phase: [] }, then: { o: 'x' }, source: '23 §5' }],
			title: 'x',
		}, '/rules/0/decisionTable'))).toEqual([
			['semantic.unknown_field', '/rules/0/decisionTable/title'],
			['semantic.unknown_field', '/rules/0/decisionTable/conditions/0/domain'],
			['semantic.invalid_id', '/rules/0/decisionTable/conditions/0/lifecycleId'],
			['semantic.required', '/rules/0/decisionTable/infeasible/0/why'],
			['semantic.unknown_field', '/rules/0/decisionTable/rules/0/source'],
			['semantic.invalid_value', '/rules/0/decisionTable/rules/0/when/phase'],
		])
	})
})

describe('decision table checker: hit policies (11 §8, D235, D241)', () => {
	const analyze = (table: DecisionTable) => analyzeDecisionTable(table, new Map(table.conditions.map(condition => [condition.name, 'domain' in condition ? condition.domain : []])))

	it('unique: reports gaps, consistent overlaps, contradictions and rules that match only infeasible combinations', () => {
		const result = analyze(small([
			{ id: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } },
			{ id: 'open', when: { state: 'open' }, then: { allowed: 'yes' } },
			{ id: 'member-closed', when: { role: 'member', state: 'closed' }, then: { allowed: 'no' } },
			{ id: 'admin-closed', when: { role: 'admin', state: 'closed' }, then: { allowed: 'no' } },
			{ id: 'guest-closed', when: { role: 'guest', state: 'closed' }, then: { allowed: 'no' } },
		], { infeasible: [{ when: { role: 'guest', state: 'closed' }, why: '訪客看不到關閉的項目' }] }))
		expect(result.combinations).toEqual({ total: 6, infeasible: 1, feasible: 5 })
		expect(result.gaps).toEqual([])
		expect(result.overlaps).toEqual([{ rules: ['admin', 'open'], combinations: [{ role: 'admin', state: 'open' }] }])
		expect(result.contradictions).toEqual([{ rules: ['admin', 'admin-closed'], combinations: [{ role: 'admin', state: 'closed' }] }])
		expect(result.unreachable).toEqual(['guest-closed'])
		expect(result.ineffective).toEqual([])
		// 拿掉 member-closed：member × closed 沒有答案。
		expect(analyze(small([{ id: 'open', when: { state: 'open' }, then: { allowed: 'yes' } }, { id: 'admin', when: { role: 'admin' }, then: { allowed: 'no' } }])).gaps).toEqual([{ role: 'member', state: 'closed' }, { role: 'guest', state: 'closed' }])
	})

	it('first: overlaps are how the policy works; a rule always behind earlier ones never takes effect', () => {
		const result = analyze(small([
			{ id: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } },
			{ id: 'closed', when: { state: 'closed' }, then: { allowed: 'no' } },
			{ id: 'admin-closed', when: { role: 'admin', state: 'closed' }, then: { allowed: 'no' } },
			{ id: 'fallback', then: { allowed: 'yes' } },
		], { hitPolicy: 'first' }))
		expect(result.gaps).toEqual([])
		expect(result.overlaps).toEqual([])
		expect(result.contradictions).toEqual([])
		expect(result.unreachable).toEqual([])
		expect(result.ineffective).toEqual(['admin-closed'])
		// 同一張表在 unique 下：矛盾、重疊都列出來，也沒有不會生效的規則（命中的規則都決定結果）。
		const unique = analyze(small([
			{ id: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } },
			{ id: 'closed', when: { state: 'closed' }, then: { allowed: 'no' } },
		]))
		expect(unique.contradictions).toEqual([{ rules: ['admin', 'closed'], combinations: [{ role: 'admin', state: 'closed' }] }])
		expect(unique.gaps).toEqual([{ role: 'member', state: 'open' }, { role: 'guest', state: 'open' }])
		expect(unique.ineffective).toEqual([])
	})

	it('deny-overrides: deny rules win without a contradiction; disagreeing deny rules contradict; overridden rules never take effect', () => {
		const table: DecisionTable = {
			conditions: [{ name: 'role', domain: ['admin', 'member'] }, { name: 'state', domain: ['open', 'closed', 'archived'] }],
			outputs: [{ name: 'allowed', domain: ['yes', 'no'] }, { name: 'reason', domain: ['ok', 'closed', 'archived'] }],
			hitPolicy: 'deny-overrides',
			deny: { output: 'allowed', values: ['no'] },
			rules: [
				{ id: 'everyone', then: { allowed: 'yes', reason: 'ok' } },
				{ id: 'closed', when: { state: ['closed', 'archived'] }, then: { allowed: 'no', reason: 'closed' } },
				{ id: 'archived', when: { state: 'archived' }, then: { allowed: 'no', reason: 'archived' } },
				{ id: 'admin-archived', when: { role: 'admin', state: 'archived' }, then: { allowed: 'yes', reason: 'ok' } },
			],
		}
		const result = analyze(table)
		expect(result.gaps).toEqual([])
		expect(result.overlaps).toEqual([])
		// closed、archived 兩條 deny 規則在 archived 的理由不同；everyone 被 deny 蓋過不算矛盾。
		expect(result.contradictions).toEqual([{ rules: ['closed', 'archived'], combinations: [{ role: 'admin', state: 'archived' }, { role: 'member', state: 'archived' }] }])
		expect(result.ineffective).toEqual(['admin-archived'])
		expect(result.unreachable).toEqual([])
	})

	it('turns the analysis into advisory findings with paths under the table, and caps long lists', async () => {
		const check = await checkDecisionTable(small([
			{ id: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } },
			{ id: 'admin-again', when: { role: 'admin', state: 'open' }, then: { allowed: 'yes' } },
			{ id: 'admin-closed', when: { role: 'admin', state: 'closed' }, then: { allowed: 'no' } },
		], { infeasible: [{ when: { role: 'guest' }, why: '訪客不能操作' }] }), NO_LIFECYCLES, '/decisionTable')
		expect(check.findings.map(item => [item.level, item.code, item.path])).toEqual([
			['advisory', 'decision_table.gap', '/decisionTable/rules'],
			['advisory', 'decision_table.gap', '/decisionTable/rules'],
			['advisory', 'decision_table.overlap', '/decisionTable/rules/0'],
			['advisory', 'decision_table.contradiction', '/decisionTable/rules/0'],
		])
		expect(check.findings[0]!.message).toContain('role=member, state=open')
		const wide = small([], { conditions: [{ name: 'a', domain: Array.from({ length: 150 }, (_, index) => `v${index}`) }] })
		const findings = (await checkDecisionTable(wide)).findings
		expect(findings.filter(item => item.code === 'decision_table.gap')).toHaveLength(100)
		expect(findings.at(-1)).toMatchObject({ code: 'decision_table.more_findings', message: expect.stringContaining('50 more decision_table.gap') })
	})
})

describe('condition Rule guards (11 §8, D232, D235)', () => {
	const guarded = (rules: DecisionTable['rules'], hitPolicy: DecisionTable['hitPolicy'] = 'first') => small(rules, { hitPolicy, guards: [{ event: 'accessDenied', output: 'allowed', values: ['no'] }] })

	it('passes when some combination produces the conditional event and some does not', async () => {
		const check = await checkDecisionTable(guarded([{ id: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } }, { id: 'rest', then: { allowed: 'yes' } }]))
		expect(check.analysis!.guards).toEqual([{ index: 0, event: 'accessDenied', occurs: 2, absent: 4, undetermined: 0 }])
		expect(check.findings).toEqual([])
	})

	it('reports an event that never happens and one that always happens', async () => {
		expect(codes((await checkDecisionTable(guarded([{ id: 'all', then: { allowed: 'yes' } }]))).findings)).toEqual([['decision_table.guard_never_occurs', '/guards/0']])
		expect(codes((await checkDecisionTable(guarded([{ id: 'all', then: { allowed: 'no' } }]))).findings)).toEqual([['decision_table.guard_always_occurs', '/guards/0']])
	})

	it('counts neither side for gaps and for combinations where the deciding rules disagree', async () => {
		const check = await checkDecisionTable(guarded([
			{ id: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } },
			{ id: 'open', when: { state: 'open' }, then: { allowed: 'yes' } },
		], 'unique'))
		// guest × open：兩條規則矛盾，不算發生也不算不發生；member、admin × closed 是缺口。
		expect(check.analysis!.guards).toEqual([{ index: 0, event: 'accessDenied', occurs: 1, absent: 2, undetermined: 1 }])
		expect(check.findings.filter(item => item.code.startsWith('decision_table.guard'))).toEqual([])
	})
})

describe('conditions that name a Lifecycle (11 §2, §8, 21 §2, D110)', () => {
	const table: DecisionTable = withIds({
		conditions: [{ name: 'op', domain: ['read', 'write'] }, { name: 'setup', lifecycleId: LIFECYCLE, member: 'setup' }],
		outputs: [{ name: 'allowed', domain: ['yes', 'no'] }],
		hitPolicy: 'unique',
		infeasible: [{ when: { setup: 'gone' }, why: '已經沒有這個狀態' }],
		rules: [
			{ id: 'read', when: { op: 'read' }, then: { allowed: 'yes' } },
			{ id: 'write-normal', when: { op: 'write', setup: ['normal', 'renamed'] }, then: { allowed: 'yes' } },
		],
	})

	it('takes the domain from the Lifecycle member and reports names that do not exist as missing targets', async () => {
		const check = await checkDecisionTable(table, stubLifecycles(LIFECYCLE, { setup: ['configuring', 'normal'] }))
		expect(check.findings.map(item => [item.level, item.code, item.path])).toEqual([
			['missing_target', 'decision_table.state_missing', '/infeasible/0/when/setup'],
			['missing_target', 'decision_table.state_missing', '/rules/1/when/setup/1'],
			['advisory', 'decision_table.gap', '/rules'],
		])
		expect(named(check.analysis!.gaps)).toEqual([{ op: 'write', setup: 'configuring' }])
		// 訊息裡的狀態顯示 key（解析器的 label）。
		expect(check.findings.find(item => item.code === 'decision_table.gap')!.message).toContain('setup=configuring')
	})

	it('reports a missing Lifecycle or member as a missing target and skips the analysis; a deleted Lifecycle only warns', async () => {
		// Lifecycle 不存在和 member 不存在各有自己的代碼，等級一樣是 missing_target（D110；P1-04 review）。
		for (const [resolve, code] of [[NO_LIFECYCLES, 'decision_table.lifecycle_missing'], [stubLifecycles(LIFECYCLE, { other: ['a'] }), 'decision_table.member_missing']] as const) {
			const check = await checkDecisionTable(table, resolve)
			expect(check.findings.map(item => [item.level, item.code, item.path])).toEqual([['missing_target', code, '/conditions/1']])
			expect(check.analysis).toBeUndefined()
		}
		const deleted = await checkDecisionTable(table, stubLifecycles(LIFECYCLE, { setup: ['configuring', 'normal', 'renamed', 'gone'] }, true))
		expect(deleted.findings.map(item => [item.level, item.code])).toEqual([['deleted_target', 'decision_table.lifecycle_deleted'], ['advisory', 'decision_table.gap']])
		expect(deleted.analysis!.combinations).toEqual({ total: 8, infeasible: 2, feasible: 6 })
	})

	it('reports "check not done" when the Lifecycle states push the combinations over the cap', async () => {
		const wide: DecisionTable = { ...table, conditions: [{ name: 'op', domain: Array.from({ length: 5_001 }, (_, index) => `op${index}`) }, table.conditions[1]!], infeasible: [], rules: [{ id: 'r', then: { allowed: 'yes' } }] }
		expect(validateDecisionTable(wide, '')).toEqual([])
		const check = await checkDecisionTable(wide, stubLifecycles(LIFECYCLE, { setup: ['configuring', 'normal'] }))
		expect(check.findings.map(item => [item.level, item.code, item.path])).toEqual([['advisory', 'decision_table.check_incomplete', '/conditions']])
		expect(check.analysis).toBeUndefined()
	})
})

describe('spike tables as fixtures (exit condition 3)', () => {
	it('git failure table: without the D237 rules the checker finds the push staleLease and refLocked gaps, as the spike recorded', async () => {
		const raw = json<GitFixture>(join(FIXTURES, 'git-failure.json'))
		const fixture = { ...raw, table: withIds(raw.table) }
		expect(validateDecisionTable(fixture.table, '')).toEqual([])
		const spike = json<SpikeResult>(join(SPIKE_OUT, 'dt-git-failure.json'))
		const withoutD237: DecisionTable = { ...fixture.table, rules: fixture.table.rules.filter(rule => !fixture.d237RuleIds.includes(rule.id)) }
		const before = (await checkDecisionTable(withoutD237)).analysis!
		expect(before.combinations).toEqual({ total: spike.total, infeasible: spike.infeasible, feasible: spike.feasible })
		expect(before.gaps).toEqual(spike.gaps)
		expect(before.gaps).toEqual([{ gitOp: 'push', signal: 'staleLease' }, { gitOp: 'push', signal: 'refLocked' }])
		expect(before.contradictions.flatMap(group => group.combinations.map(combination => [combination, group.rules]))).toEqual(spike.conflicts.map(conflict => [
			Object.fromEntries(conflict.combo.split(' ').map(part => part.split('='))),
			conflict.rules.map(rule => rule.split('→')[0]),
		]))
		expect([before.overlaps, before.unreachable, before.ineffective]).toEqual([spike.overlaps, spike.unreachable, spike.neverEffective])
		// 加上 D237 的規則：沒有缺口，只剩試作就有的 R8、R9 矛盾。
		const full = await checkDecisionTable(fixture.table)
		expect(full.analysis!.gaps).toEqual([])
		expect(codes(full.findings)).toEqual([['decision_table.contradiction', '/rules/9']])
		// 當成條件事件 credentialsFailed 的 condition Rule：發生和不發生都有組合。
		expect(named(full.analysis!.guards)).toEqual([{ index: 0, event: 'credentialsFailed', occurs: 8, absent: 9, undetermined: 0 }])
	})

	it('project state × operation table: the unanswered combinations match the spike under unique and deny-overrides', async () => {
		const raw = json<ProjectFixture>(join(FIXTURES, 'project-state-ops.json'))
		const fixture = { ...raw, table: withIds(raw.table) }
		expect(validateDecisionTable(fixture.table, '')).toEqual([])
		const resolve = stubLifecycles(fixture.lifecycleId, fixture.lifecycleStates)
		const unique = (await checkDecisionTable(fixture.table, resolve)).analysis!
		const spikeUnique = json<SpikeResult>(join(SPIKE_OUT, 'dt-project-unique.json'))
		expect(unique.combinations).toEqual({ total: spikeUnique.total, infeasible: spikeUnique.infeasible, feasible: spikeUnique.feasible })
		expect(named(unique.gaps)).toEqual(spikeUnique.gaps)
		expect(unique.gaps).toHaveLength(19)
		expect(unique.overlaps.flatMap(group => group.combinations)).toHaveLength(spikeUnique.overlaps.length)
		expect(unique.contradictions.flatMap(group => group.combinations)).toHaveLength(spikeUnique.conflicts.length)
		expect([unique.unreachable, unique.ineffective]).toEqual([spikeUnique.unreachable, spikeUnique.neverEffective])

		const denyTable: DecisionTable = { ...fixture.table, hitPolicy: 'deny-overrides', deny: fixture.deny }
		expect(validateDecisionTable(denyTable, '')).toEqual([])
		const deny = (await checkDecisionTable(denyTable, resolve)).analysis!
		const spikeDeny = json<SpikeResult>(join(SPIKE_OUT, 'dt-project-deny-overrides.json'))
		expect(named(deny.gaps)).toEqual(spikeDeny.gaps)
		expect([deny.unreachable, deny.ineffective]).toEqual([spikeDeny.unreachable, spikeDeny.neverEffective])
		// 只有一個輸出：deny 規則一律勝出，沒有矛盾，重疊也不是 deny-overrides 的問題。
		expect([deny.contradictions, deny.overlaps]).toEqual([[], []])
	})

	it('project table: a state the Lifecycle no longer has leaves missing targets (spike guard-demo; with IDs a rename keeps the ID, D323)', async () => {
		const raw = json<ProjectFixture>(join(FIXTURES, 'project-state-ops.json'))
		const fixture = { ...raw, table: withIds(raw.table) }
		const renamed = stubLifecycles(fixture.lifecycleId, { ...fixture.lifecycleStates, cred: ['valid', 'credentialFailed'] })
		const findings = (await checkDecisionTable(fixture.table, renamed)).findings.filter(item => item.level === 'missing_target')
		// 試作記錄規則裡有 11 處；infeasible 裡的 cred=failed 也是同一個名稱。
		expect(findings.filter(item => item.path.startsWith('/rules/'))).toHaveLength(11)
		expect(findings.filter(item => item.path.startsWith('/infeasible/')).map(item => item.path)).toEqual(['/infeasible/0/when/cred'])
	})
})

describe('decision tables on stored Rules (P1-01 write and read paths)', () => {
	const cleanup: string[] = []
	afterEach(async () => {
		await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	})

	async function openEngine(): Promise<FileNativePersistence> {
		const project = await makeStorageProject(cleanup)
		return project.open(project.repo, { collections: [...PRODUCT_RESOURCE_COLLECTIONS, NOTES] })
	}

	async function refusal(promise: Promise<unknown>): Promise<SemanticValidationError> {
		try {
			await promise
		}
		catch (error) {
			if (error instanceof SemanticValidationError) return error
			throw error
		}
		throw new Error('expected a SemanticValidationError')
	}

	const gapTable = small([{ id: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }])

	it('stores a decision table on a Rule, keeps the statement required, and reports advisory findings without refusing the write', async () => {
		const engine = await openEngine()
		const feature = await createSemanticNode(engine, 'feature', { title: 'F', summary: 'S' })
		const withTable = await createSemanticNode(engine, 'rule', { parent: feature.id, statement: [{ text: '只有管理者可以操作' }], decisionTable: gapTable })
		const plain = await createSemanticNode(engine, 'rule', { parent: feature.id, statement: [{ text: '沒有表的 Rule' }] })
		expect((await readSemanticNode(engine, 'rule', withTable.id))!).toMatchObject({ diagnostics: [], data: { decisionTable: gapTable } })
		const report = (await readDecisionTableReport(engine, withTable.id))!
		expect([report.nodeId, report.nodeKind]).toEqual([withTable.id, 'rule'])
		expect(report.findings.map(item => [item.level, item.code, item.path])).toEqual(Array.from({ length: 4 }, () => ['advisory', 'decision_table.gap', '/decisionTable/rules']))
		expect(await readDecisionTableReport(engine, plain.id)).toBeNull()
		expect(await readDecisionTableReport(engine, feature.id)).toBeUndefined()
		// statement 照樣必填（11 §8）。
		expect(codes((await refusal(createSemanticNode(engine, 'rule', { parent: feature.id, decisionTable: gapTable } as never))).diagnostics)).toEqual([['semantic.required', '/statement']])
		const complete = await createSemanticNode(engine, 'rule', { parent: feature.id, statement: [{ text: 'CLI 依角色拒絕' }], decisionTable: { ...gapTable, rules: [...gapTable.rules, { id: 'rest', when: { role: ['member', 'guest'] }, then: { allowed: 'no' } }] } })
		expect(await readDecisionTableReport(engine, complete.id)).toEqual(expect.objectContaining({ nodeId: complete.id, nodeKind: 'rule', findings: [] }))
	})

	it('refuses an inconsistent table through the service and directly through the storage engine, at the caller\'s path', async () => {
		const engine = await openEngine()
		const feature = await createSemanticNode(engine, 'feature', { title: 'F', summary: 'S' })
		const broken = small([{ id: 'r1', when: { role: 'owner' }, then: { allowed: 'yes' } }])
		expect(codes((await refusal(createSemanticNode(engine, 'rule', { parent: feature.id, statement: [{ text: 'B' }], decisionTable: broken }))).diagnostics)).toEqual([['semantic.decision_table_value_outside_domain', '/decisionTable/rules/0/when/role']])
		const created = await createSemanticNode(engine, 'rule', { parent: feature.id, statement: [{ text: 'A' }] })
		const updated = await refusal(updateSemanticNode(engine, 'rule', { id: created.id, expectedRevision: created.revision, data: { statement: [{ text: 'A' }], decisionTable: { ...gapTable, hitPolicy: 'deny-overrides' } } }))
		expect(codes(updated.diagnostics)).toEqual([['semantic.decision_table_missing_deny', '/decisionTable/deny']])
		const duplicated = { ...gapTable, rules: [...gapTable.rules, gapTable.rules[0]!] } as unknown as JsonObject
		const direct = await refusal(engine.collection('rule').create({ parent: feature.id, rank: 'a2', statement: [{ text: 'A' }], decisionTable: duplicated }))
		expect(codes(direct.diagnostics)).toEqual([['semantic.decision_table_duplicate_rule_id', '/decisionTable/rules/1/id']])
	})

	it('writes a table that names a missing Lifecycle state (D110) and reports it on read with the given resolver', async () => {
		const engine = await openEngine()
		const table: DecisionTable = withIds({ conditions: [{ name: 'setup', lifecycleId: LIFECYCLE, member: 'setup' }], outputs: [{ name: 'allowed', domain: ['yes', 'no'] }], hitPolicy: 'first', rules: [{ id: 'normal', when: { setup: 'normal' }, then: { allowed: 'yes' } }, { id: 'typo', when: { setup: 'nromal' }, then: { allowed: 'no' } }] })
		const feature = await createSemanticNode(engine, 'feature', { title: 'F', summary: 'S' })
		const rule = await createSemanticNode(engine, 'rule', { parent: feature.id, statement: [{ text: '正常狀態才能寫' }], decisionTable: table })
		// 沒有這份 Lifecycle：預設的解析一律不存在。
		expect((await readDecisionTableReport(engine, rule.id))!.findings.map(item => [item.level, item.code, item.path])).toEqual([['missing_target', 'decision_table.lifecycle_missing', '/decisionTable/conditions/0']])
		const report = (await readDecisionTableReport(engine, rule.id, { lifecycles: stubLifecycles(LIFECYCLE, { setup: ['configuring', 'normal'] }) }))!
		expect(report.findings.map(item => [item.level, item.code, item.path])).toEqual([
			['missing_target', 'decision_table.state_missing', '/decisionTable/rules/1/when/setup'],
			['advisory', 'decision_table.gap', '/decisionTable/rules'],
			['advisory', 'decision_table.unreachable_rule', '/decisionTable/rules/1'],
		])
	})

	it('reads a deleted Rule\'s table by its ID, and reports a table broken outside the service as invalid', async () => {
		const engine = await openEngine()
		const feature = await createSemanticNode(engine, 'feature', { title: 'F', summary: 'S' })
		const rule = await createSemanticNode(engine, 'rule', { parent: feature.id, statement: [{ text: 'A' }], decisionTable: gapTable })
		const deleted = await engine.collection('rule').delete({ id: rule.id, expectedRevision: rule.revision })
		if (!deleted.ok) throw new Error('unexpected conflict')
		expect((await readDecisionTableReport(engine, rule.id))!.nodeId).toBe(rule.id)

		const { writeFile } = await import('node:fs/promises')
		const other = await createSemanticNode(engine, 'rule', { parent: feature.id, statement: [{ text: 'A' }], decisionTable: gapTable })
		const path = join(engine.worktreeRoot, '.specdesk', 'semantic', 'rules', `${other.id}.json`)
		const stored = JSON.parse(readFileSync(path, 'utf8')) as { decisionTable: { hitPolicy: string } }
		stored.decisionTable.hitPolicy = 'collect'
		await writeFile(path, `${JSON.stringify(stored)}\n`)
		expect((await readDecisionTableReport(engine, other.id))!.findings.map(item => [item.level, item.code, item.path])).toEqual([['invalid', 'semantic.invalid_value', '/decisionTable/hitPolicy']])
	})
})

describe('decision table size limits and checker budget (11 §8)', () => {
	const range = (count: number, make: (index: number) => string) => Array.from({ length: count }, (_, index) => make(index))

	/** 每個上限全滿的表：64 個條件（13 個二值、51 個單值，8,192 個組合）、64 個輸出、1,000 條規則、1,000 個不可能的組合、64 個 guard。 */
	function maxTable(hitPolicy: DecisionTable['hitPolicy']): DecisionTable {
		const binary = range(13, index => `b${index}`)
		const single = range(51, index => `s${index}`)
		const outputs = range(64, index => `o${index}`)
		return {
			conditions: [...binary.map(name => ({ name, domain: ['0', '1'] })), ...single.map(name => ({ name, domain: ['only'] }))],
			outputs: outputs.map(name => ({ name, domain: ['x', 'y'] })),
			hitPolicy,
			...(hitPolicy === 'deny-overrides' ? { deny: { output: 'o0', values: ['y'] } } : {}),
			// 每個不可能的組合把 13 個二值條件寫死成一個不同的組合。
			infeasible: range(1_000, String).map((_, index) => ({ when: Object.fromEntries(binary.map((name, bit) => [name, String((index >> bit) & 1)])), why: '測試' })),
			// 每條規則寫滿 64 個條件，只限制一個二值條件，所以每個組合命中大約一半的規則。
			rules: range(1_000, index => `r${index}`).map((id, index) => ({
				id,
				when: { ...Object.fromEntries(single.map(name => [name, 'only'])), [binary[index % 13]!]: String(index % 2) },
				then: Object.fromEntries(outputs.map((name, output) => [name, (index + output) % 2 === 0 ? 'x' : 'y'])),
			})),
			guards: outputs.map(output => ({ event: sid(`event${output}`), output, values: ['x'] })),
		}
	}

	it('refuses more conditions, outputs, rules, infeasible entries or guards than the limits, and accepts exactly the limits', () => {
		for (const hitPolicy of ['unique', 'first', 'deny-overrides'] as const) expect(validateDecisionTable(maxTable(hitPolicy), '')).toEqual([])
		const table = maxTable('first')
		const over = (patch: Partial<DecisionTable>) => codes(validateDecisionTable({ ...table, ...patch }, ''))
		expect(over({ conditions: [...table.conditions, { name: 'extra', domain: ['only'] }] })).toEqual([['semantic.decision_table_too_large', '/conditions']])
		expect(over({ outputs: [...table.outputs, { name: 'extra', domain: ['x'] }], rules: table.rules.map(rule => ({ ...rule, then: { ...rule.then, extra: 'x' } })) })).toEqual([['semantic.decision_table_too_large', '/outputs']])
		expect(over({ rules: [...table.rules, { id: 'extra', then: table.rules[0]!.then }] })).toEqual([['semantic.decision_table_too_large', '/rules']])
		expect(over({ infeasible: [...table.infeasible!, table.infeasible![0]!] })).toEqual([['semantic.decision_table_too_large', '/infeasible']])
		expect(over({ guards: [...table.guards!, table.guards![0]!] })).toEqual([['semantic.decision_table_too_large', '/guards']])
	})

	it('refuses thousands of single-value conditions, and still enumerates them iteratively (no stack overflow) if a file has them', () => {
		const conditions = range(5_000, index => `c${index}`).map(name => ({ name, domain: ['only'] }))
		const table: DecisionTable = { conditions, outputs: [{ name: 'o', domain: ['x'] }], hitPolicy: 'first', rules: [{ id: 'r', when: { c4999: 'only' }, then: { o: 'x' } }] }
		expect(codes(validateDecisionTable(table, ''))).toEqual([['semantic.decision_table_too_large', '/conditions']])
		const analysis = analyzeDecisionTable(table, new Map(conditions.map(condition => [condition.name, condition.domain])))
		expect([analysis.combinations, analysis.gaps, analysis.unreachable]).toEqual([{ total: 1, infeasible: 0, feasible: 1 }, [], []])
	})

	it('says "more than" the combination limit instead of printing the product', async () => {
		const huge = range(64, index => `c${index}`).map(name => ({ name, domain: range(10_000, value => `v${value}`) }))
		const refused = validateDecisionTable({ conditions: huge, outputs: [{ name: 'o', domain: ['x'] }], hitPolicy: 'first', rules: [] }, '')
		expect(refused.map(item => [item.code, item.message])).toEqual([['semantic.decision_table_too_large', expect.stringContaining('more than 10000 combinations')]])
		expect(refused[0]!.message).not.toMatch(/Infinity|e\+/)
		const lifecycle: DecisionTable = { conditions: [{ name: 'a', domain: ['x', 'y'] }, { name: 'phase', lifecycleId: LIFECYCLE }], outputs: [{ name: 'o', domain: ['x'] }], hitPolicy: 'first', rules: [] }
		const check = await checkDecisionTable(lifecycle, () => ({ status: 'found', deleted: false, states: range(6_000, value => `s${value}`) }))
		expect(check.findings.map(item => [item.code, item.message])).toEqual([['decision_table.check_incomplete', expect.stringContaining('more than the 10000 combinations')]])
	})

	it('analyses a table at every limit within the budget under each hit policy', async () => {
		for (const hitPolicy of ['unique', 'first', 'deny-overrides'] as const) {
			const table = maxTable(hitPolicy)
			const started = performance.now()
			const check = await checkDecisionTable(table)
			const elapsed = performance.now() - started
			expect(check.analysis!.combinations).toEqual({ total: 8_192, infeasible: 1_000, feasible: 7_192 })
			expect(check.analysis!.guards).toHaveLength(64)
			// 寬鬆的上限：本機約一秒內完成，CI 和平行測試留足空間。
			expect(elapsed).toBeLessThan(20_000)
		}
	}, 120_000)

	it('caps the listed unreachable and ineffective rules like the other kinds', async () => {
		const rules = [{ id: 'all', then: { allowed: 'yes' } }, ...range(150, index => `never${index}`).map(id => ({ id, when: { role: 'guest', state: 'closed' }, then: { allowed: 'no' } }))]
		const unreachable = (await checkDecisionTable(small(rules, { hitPolicy: 'first', infeasible: [{ when: { role: 'guest', state: 'closed' }, why: '不可能' }] }))).findings
		expect(unreachable.filter(item => item.code === 'decision_table.unreachable_rule')).toHaveLength(100)
		expect(unreachable.at(-1)).toMatchObject({ code: 'decision_table.more_findings', message: expect.stringContaining('50 more decision_table.unreachable_rule') })
		const ineffective = (await checkDecisionTable(small(rules, { hitPolicy: 'first' }))).findings
		expect(ineffective.filter(item => item.code === 'decision_table.ineffective_rule')).toHaveLength(100)
		expect(ineffective.at(-1)).toMatchObject({ code: 'decision_table.more_findings', message: expect.stringContaining('50 more decision_table.ineffective_rule') })
	})
})

describe('decision table checker agrees with a direct reference implementation', () => {
	/** 逐條規則、逐個組合直接判斷的參考實作（照模組註解的定義），用來對照位元遮罩的做法。 */
	function reference(table: DecisionTable) {
		const conditions = table.conditions as readonly { name: string; domain: readonly string[] }[]
		const matches = (when: DecisionTableWhen | undefined, combination: Record<string, string>) => Object.entries(when ?? {}).every(([name, entry]) => typeof entry === 'string' ? entry === combination[name] : entry.includes(combination[name]!))
		const combinations = conditions.reduce<Record<string, string>[]>((list, condition) => list.flatMap(prefix => condition.domain.map(value => ({ ...prefix, [condition.name]: value }))), [{}])
		const outputs = table.outputs.map(output => output.name)
		const same = (a: DecisionTable['rules'][number], b: DecisionTable['rules'][number]) => outputs.every(name => a.then[name] === b.then[name])
		const hits = new Map(table.rules.map(rule => [rule.id, 0]))
		const effective = new Map(table.rules.map(rule => [rule.id, 0]))
		const guards = (table.guards ?? []).map(() => ({ occurs: 0, absent: 0, undetermined: 0 }))
		const gaps: Record<string, string>[] = []
		let overlaps = 0
		let contradictions = 0
		let infeasible = 0
		for (const combination of combinations) {
			if ((table.infeasible ?? []).some(item => matches(item.when, combination))) {
				infeasible += 1
				continue
			}
			const hit = table.rules.filter(rule => matches(rule.when, combination))
			for (const rule of hit) hits.set(rule.id, hits.get(rule.id)! + 1)
			if (hit.length === 0) {
				gaps.push(combination)
				continue
			}
			let chosen = hit
			if (table.hitPolicy === 'first') chosen = [hit[0]!]
			if (table.hitPolicy === 'deny-overrides') {
				const denying = hit.filter(rule => table.deny!.values.includes(rule.then[table.deny!.output]!))
				if (denying.length > 0) chosen = denying
			}
			if (chosen.length > 1 && chosen.some(rule => !same(rule, chosen[0]!))) contradictions += 1
			else if (chosen.length > 1 && table.hitPolicy === 'unique') overlaps += 1
			for (const rule of chosen) effective.set(rule.id, effective.get(rule.id)! + 1)
			for (const [index, guard] of (table.guards ?? []).entries()) {
				const produced = chosen.filter(rule => guard.values.includes(rule.then[guard.output]!)).length
				if (produced === chosen.length) guards[index]!.occurs += 1
				else if (produced === 0) guards[index]!.absent += 1
				else guards[index]!.undetermined += 1
			}
		}
		return {
			infeasible,
			gaps,
			overlaps,
			contradictions,
			unreachable: table.rules.filter(rule => hits.get(rule.id) === 0).map(rule => rule.id),
			ineffective: table.rules.filter(rule => hits.get(rule.id)! > 0 && effective.get(rule.id) === 0).map(rule => rule.id),
			guards,
		}
	}

	it('matches on random tables under all three hit policies', () => {
		let seed = 20_261_203
		const random = (limit: number) => {
			seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0
			return (seed >>> 8) % limit
		}
		const pick = <T>(items: readonly T[]) => items[random(items.length)]!
		for (let round = 0; round < 400; round++) {
			const conditions = Array.from({ length: random(4) }, (_, index) => ({ name: `c${index}`, domain: Array.from({ length: 1 + random(3) }, (_, value) => `v${value}`) }))
			const outputs = Array.from({ length: 1 + random(2) }, (_, index) => ({ name: `o${index}`, domain: ['x', 'y', 'z'] }))
			const when = () => Object.fromEntries(conditions.filter(() => random(2) === 0).map(condition => [condition.name, random(3) === 0 ? [...new Set([condition.domain[0]!, ...condition.domain.filter(() => random(2) === 0)])] : pick(condition.domain)]))
			const hitPolicy = pick(['unique', 'first', 'deny-overrides'] as const)
			const table: DecisionTable = {
				conditions,
				outputs,
				hitPolicy,
				...(hitPolicy === 'deny-overrides' ? { deny: { output: 'o0', values: ['z'] } } : {}),
				infeasible: Array.from({ length: random(2) }, () => ({ when: when(), why: '測試' })),
				// 規則數有時跨過 32，涵蓋遮罩的第二個字。
				rules: Array.from({ length: random(3) === 0 ? 33 + random(8) : random(6) }, (_, index) => ({ id: `r${index}`, when: when(), then: Object.fromEntries(outputs.map(output => [output.name, pick(output.domain)])) })),
				guards: Array.from({ length: random(3) }, () => ({ event: sid('e'), output: pick(outputs).name, values: ['x', 'z'].slice(0, 1 + random(2)) })),
			}
			expect(validateDecisionTable(table, '')).toEqual([])
			const actual = analyzeDecisionTable(table, new Map(conditions.map(condition => [condition.name, condition.domain])))
			expect({
				infeasible: actual.combinations.infeasible,
				gaps: actual.gaps,
				overlaps: actual.overlaps.reduce((sum, group) => sum + group.combinations.length, 0),
				contradictions: actual.contradictions.reduce((sum, group) => sum + group.combinations.length, 0),
				unreachable: actual.unreachable,
				ineffective: actual.ineffective,
				guards: actual.guards.map(({ occurs, absent, undetermined }) => ({ occurs, absent, undetermined })),
			}).toEqual(reference(table))
		}
	})
})
