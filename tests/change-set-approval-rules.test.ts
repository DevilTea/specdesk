import { describe, expect, it } from 'vitest'

import {
	ApprovalRulesError,
	evaluateApprovals,
	maxAssignment,
	resolveApprovalRules,
	type ApprovalSettings,
	type ApproverState,
	type EvaluationInput,
	type ProjectRoleInfo,
	type StoredApproval,
} from '../src/platform/change-sets/approvals'
import { formatApprovedBy } from '../src/platform/change-sets/trailers'
import type { ContentCategory } from '../src/platform/projects/permissions'

// 驗收依據（P0-12，docs/plan/phase-0.md）：「核准帶的寫入序號不符就拒絕；一人多職勾兩個職責能滿足兩個條件」。其他行為照 RFC：
// - 22 §2.1、D124：每個分類可以列出多個條件（「N 位有這個分類核准權限的人」或「有某個職責的 N 位」），全部滿足才算；預設每個
//   被改到的分類需要 1 位，N 設成 0 就不需要；D143：主題和草圖預設是 0。
// - D173：解析不到的職責條件改成「N 位有這個分類核准權限的人」，Workbench 提示規則需要修改。
// - D177：以職責身分核准；一次核准算進勾選的職責涵蓋、變更集有改到的分類；一個人可以用不同的職責滿足同一分類的不同條件；
//   「N 位有核准權限的人」同一個人只算一次；「不同的人」開關預設關閉；merge 時用當下的職責和權限重新計算。
// - D23、D178：設定成「核准人必須不是作者」時，那個分類的作者對那個分類的核准不算；D85：token 寫的算擁有者寫的；
//   23 §3 第 7 點〔推得：D184〕：`*` 算作變更集改到的每個分類的作者。
// - 23 §3 第 8 點、D182：核准同時比對寫入序號和目標世代。
// 這裡測純粹的計數；資料庫、權限和鎖在 `platform-projects-approvals.test.ts`。

const BACKEND: ProjectRoleInfo = { id: 'r-backend', name: '後端', permissions: ['api.write', 'api.approve', 'fixture.approve'] }
const FRONTEND: ProjectRoleInfo = { id: 'r-frontend', name: '前端', permissions: ['ui.approve', 'api.approve'] }
const PM: ProjectRoleInfo = { id: 'r-pm', name: 'PM', permissions: ['semantic.approve', 'topic.approve'] }
const WRITER: ProjectRoleInfo = { id: 'r-writer', name: '只能寫', permissions: ['api.write'] }
const ROLES = [BACKEND, FRONTEND, PM, WRITER]

let counter = 0
function approval(accountId: string, roleIds: readonly string[], overrides: Partial<StoredApproval> = {}): StoredApproval {
	counter++
	return {
		id: `a-${counter}`,
		changeSetId: 'cs',
		accountId,
		via: '',
		displayName: `Person ${accountId}`,
		writeSequence: 3,
		targetGeneration: 1,
		createdAt: Date.UTC(2026, 10, 30),
		roles: roleIds.map(roleId => ({ roleId, roleName: ROLES.find(role => role.id === roleId)?.name ?? roleId })),
		...overrides,
	}
}

/** 核准人目前擁有這些職責，權限是它們的聯集。 */
function holding(...roles: readonly ProjectRoleInfo[]): ApproverState {
	return { active: true, roleIds: roles.map(role => role.id), permissions: [...new Set(roles.flatMap(role => role.permissions))] }
}

function evaluate(input: Readonly<{
	categories: readonly ContentCategory[]
	settings?: ApprovalSettings
	approvals?: readonly (readonly [StoredApproval, ApproverState])[]
	authors?: EvaluationInput['authors']
	roles?: readonly ProjectRoleInfo[]
	unclassifiedPaths?: readonly string[]
}>) {
	const roles = input.roles ?? ROLES
	const pairs = input.approvals ?? []
	return evaluateApprovals({
		writeSequence: 3,
		targetGeneration: 1,
		categories: input.categories,
		unclassifiedPaths: input.unclassifiedPaths ?? [],
		rules: resolveApprovalRules(input.settings, new Set(roles.map(role => role.id))),
		roles,
		authors: input.authors ?? [],
		approvals: pairs.map(([item]) => item),
		approvers: new Map(pairs.map(([item, state]) => [item.id, state])),
	})
}

describe('approval rules (22 §2.1, D124, D143, D173)', () => {
	it('defaults to one approver with the category\'s approve permission per changed category; topic and sketch need none', () => {
		const rules = resolveApprovalRules(undefined, new Set())
		expect(rules).toMatchObject({ source: 'default', selfApproval: 'allow', distinctApprovers: false })
		expect(rules.conditions.api).toEqual([{ kind: 'permission', count: 1 }])
		expect(rules.conditions.config).toEqual([{ kind: 'permission', count: 1 }])
		expect(rules.conditions.topic).toEqual([])
		expect(rules.conditions.sketch).toEqual([])
		const empty = evaluate({ categories: ['topic', 'sketch'] })
		expect(empty.satisfied).toBe(true)
		expect(empty.categories.map(category => category.required)).toEqual([false, false])
		expect(evaluate({ categories: ['topic', 'api'] }).satisfied).toBe(false)
	})

	it('uses the listed conditions for listed categories and the defaults for the rest; N = 0 means none needed', () => {
		const rules = resolveApprovalRules({ categories: { api: [{ count: 1, roleId: 'r-backend' }, { count: 1, roleId: 'r-frontend' }], ui: [{ count: 0 }], topic: [{ count: 2 }] } }, new Set(ROLES.map(role => role.id)))
		expect(rules.source).toBe('workspace')
		expect(rules.conditions.api).toEqual([{ kind: 'role', count: 1, roleId: 'r-backend' }, { kind: 'role', count: 1, roleId: 'r-frontend' }])
		expect(rules.conditions.ui).toEqual([])
		expect(rules.conditions.topic).toEqual([{ kind: 'permission', count: 2 }])
		expect(rules.conditions.semantic).toEqual([{ kind: 'permission', count: 1 }])
	})

	it('turns a condition on a role that no longer exists into a permission condition and flags the rule (D173)', () => {
		const settings: ApprovalSettings = { categories: { api: [{ count: 1, roleId: 'r-deleted' }] } }
		expect(resolveApprovalRules(settings, new Set(['r-backend'])).conditions.api).toEqual([{ kind: 'permission', count: 1, unresolvedRoleId: 'r-deleted' }])
		const result = evaluate({ categories: ['api'], settings, approvals: [[approval('p1', ['r-backend']), holding(BACKEND)]] })
		expect(result.satisfied).toBe(true)
		expect(result.categories[0]!.conditions[0]).toMatchObject({ kind: 'permission', unresolvedRoleId: 'r-deleted', satisfied: true })
		expect(result.diagnostics).toEqual([expect.objectContaining({ code: 'approval.rule_needs_fix', severity: 'warning', category: 'api' })])
	})

	it('rejects malformed rules (the caller fails closed)', () => {
		const roles = new Set<string>()
		expect(() => resolveApprovalRules({ selfApproval: 'maybe' } as unknown as ApprovalSettings, roles)).toThrow(ApprovalRulesError)
		expect(() => resolveApprovalRules({ distinctApprovers: 'yes' } as unknown as ApprovalSettings, roles)).toThrow(ApprovalRulesError)
		expect(() => resolveApprovalRules({ categories: { nope: [] } } as unknown as ApprovalSettings, roles)).toThrow(ApprovalRulesError)
		expect(() => resolveApprovalRules({ categories: { api: [{ count: -1 }] } }, roles)).toThrow(ApprovalRulesError)
		expect(() => resolveApprovalRules({ categories: { api: [{ count: 1.5 }] } }, roles)).toThrow(ApprovalRulesError)
		expect(() => resolveApprovalRules({ categories: { api: [{ count: 101 }] } }, roles)).toThrow(ApprovalRulesError)
		expect(() => resolveApprovalRules({ categories: { api: [{ count: 1, roleId: '' }] } }, roles)).toThrow(ApprovalRulesError)
		expect(() => resolveApprovalRules({ categories: { api: { count: 1 } } } as unknown as ApprovalSettings, roles)).toThrow(ApprovalRulesError)
	})
})

describe('counting approvals (D177)', () => {
	const backendPlusFrontend: ApprovalSettings = { categories: { api: [{ count: 1, roleId: 'r-backend' }, { count: 1, roleId: 'r-frontend' }] } }

	it('lets one person holding two roles tick both and satisfy both conditions (acceptance)', () => {
		const both = holding(BACKEND, FRONTEND)
		const result = evaluate({ categories: ['api'], settings: backendPlusFrontend, approvals: [[approval('p1', ['r-backend', 'r-frontend']), both]] })
		expect(result.satisfied).toBe(true)
		expect(result.categories[0]!.conditions.map(condition => [condition.roleName, condition.filled])).toEqual([['後端', 1], ['前端', 1]])
		// 只勾一個職責時只滿足那一個條件。
		const one = evaluate({ categories: ['api'], settings: backendPlusFrontend, approvals: [[approval('p1', ['r-backend']), both]] })
		expect(one.satisfied).toBe(false)
		expect(one.categories[0]!.conditions.map(condition => condition.satisfied)).toEqual([true, false])
		expect(one.diagnostics).toEqual([expect.objectContaining({ code: 'approval.category_unsatisfied', category: 'api' })])
	})

	it('requires different people for the conditions of one category when the switch is on (D177)', () => {
		const settings: ApprovalSettings = { ...backendPlusFrontend, distinctApprovers: true }
		const both = holding(BACKEND, FRONTEND)
		expect(evaluate({ categories: ['api'], settings, approvals: [[approval('p1', ['r-backend', 'r-frontend']), both]] }).satisfied).toBe(false)
		const two = evaluate({ categories: ['api'], settings, approvals: [[approval('p1', ['r-backend', 'r-frontend']), both], [approval('p2', ['r-frontend']), holding(FRONTEND)]] })
		expect(two.satisfied).toBe(true)
		// 分配不受核准的順序影響：p1 也勾了前端，但要讓給只能填前端的 p2。
		const reversed = evaluate({ categories: ['api'], settings, approvals: [[approval('p2', ['r-frontend']), holding(FRONTEND)], [approval('p1', ['r-backend', 'r-frontend']), both]] })
		expect(reversed.satisfied).toBe(true)
	})

	it('counts a person once for "N with the approve permission", even with two roles ticked (D177)', () => {
		const settings: ApprovalSettings = { categories: { api: [{ count: 2 }] } }
		const both = holding(BACKEND, FRONTEND)
		const alone = evaluate({ categories: ['api'], settings, approvals: [[approval('p1', ['r-backend', 'r-frontend']), both]] })
		expect(alone.satisfied).toBe(false)
		expect(alone.categories[0]!.conditions[0]).toMatchObject({ filled: 1, eligible: ['p1'] })
		expect(evaluate({ categories: ['api'], settings, approvals: [[approval('p1', ['r-backend']), both], [approval('p2', ['r-frontend']), holding(FRONTEND)]] }).satisfied).toBe(true)
	})

	it('uses one (person, role) for at most one condition of a category when the switch is off', () => {
		// 「後端 1 位，加上任何有 api 核准權限的 1 位」：只勾後端的人只填一個條件；勾兩個職責的人可以各填一個。
		const settings: ApprovalSettings = { categories: { api: [{ count: 1, roleId: 'r-backend' }, { count: 1 }] } }
		expect(evaluate({ categories: ['api'], settings, approvals: [[approval('p1', ['r-backend']), holding(BACKEND)]] }).satisfied).toBe(false)
		expect(evaluate({ categories: ['api'], settings, approvals: [[approval('p1', ['r-backend', 'r-frontend']), holding(BACKEND, FRONTEND)]] }).satisfied).toBe(true)
	})

	it('counts an approval toward every changed category its ticked roles cover, and only those (D177)', () => {
		const result = evaluate({ categories: ['api', 'ui', 'semantic'], approvals: [[approval('p1', ['r-frontend']), holding(FRONTEND, PM)]] })
		expect(result.categories.map(category => [category.category, category.satisfied])).toEqual([['semantic', false], ['ui', true], ['api', true]])
		expect(result.approvals[0]!.roles[0]).toMatchObject({ roleId: 'r-frontend', categories: ['ui', 'api'], reason: null })
		expect(result.approvedBy).toEqual([{ identity: { displayName: 'Person p1', accountId: 'p1', via: '' }, roleId: 'r-frontend', roleName: '前端', categories: ['ui', 'api'] }])
		expect(formatApprovedBy(result.approvedBy[0]!)).toBe('Person p1 <account:p1> as 前端 for ui,api')
	})

	it('needs the approver to hold the ticked role and the category\'s approve permission now (D177: recomputed at merge)', () => {
		const ticked = approval('p1', ['r-backend'])
		// 職責被拿掉了。
		expect(evaluate({ categories: ['api'], approvals: [[ticked, holding(FRONTEND)]] }).approvals[0]!.roles[0]).toMatchObject({ categories: [], reason: 'role_not_held' })
		// 職責還在，但核准人（例如透過個人 token）現在的權限裡沒有 api.approve。
		const capped: ApproverState = { active: true, roleIds: ['r-backend'], permissions: ['api.write'] }
		expect(evaluate({ categories: ['api'], approvals: [[approval('p1', ['r-backend']), capped]] })).toMatchObject({ satisfied: false, approvals: [{ roles: [{ reason: 'not_applicable' }] }] })
		// 職責被刪掉了。
		expect(evaluate({ categories: ['api'], roles: [FRONTEND], approvals: [[approval('p1', ['r-backend']), holding(BACKEND)]] }).approvals[0]!.roles[0]).toMatchObject({ reason: 'role_deleted', currentRoleName: null })
		// 已經不是成員、或透過的 token 已經失效。
		expect(evaluate({ categories: ['api'], approvals: [[approval('p1', ['r-backend']), { active: false, reason: 'not_member' }]] }).approvals[0]!.roles[0]!.reason).toBe('not_member')
		expect(evaluate({ categories: ['api'], approvals: [[approval('p1', ['r-backend']), { active: false, reason: 'token_inactive' }]] }).approvals[0]!.roles[0]!.reason).toBe('token_inactive')
		// 職責沒有核准權限（只能寫）。
		expect(evaluate({ categories: ['api'], approvals: [[approval('p1', ['r-writer']), holding(WRITER, BACKEND)]] })).toMatchObject({ satisfied: false, approvals: [{ roles: [{ reason: 'not_applicable' }] }] })
	})

	it('only counts approvals that carry the current write sequence and target generation (23 §3, D182)', () => {
		expect(evaluate({ categories: ['api'], approvals: [[approval('p1', ['r-backend'], { writeSequence: 2 }), holding(BACKEND)]] })).toMatchObject({ satisfied: false, approvals: [{ current: false, roles: [{ reason: 'stale' }] }] })
		expect(evaluate({ categories: ['api'], approvals: [[approval('p1', ['r-backend'], { targetGeneration: 0 }), holding(BACKEND)]] })).toMatchObject({ satisfied: false, approvals: [{ current: false }] })
		expect(evaluate({ categories: ['api'], approvals: [[approval('p1', ['r-backend']), holding(BACKEND)]] }).satisfied).toBe(true)
	})

	it('does not count an author\'s approval for the categories they wrote when self-approval is off (D23, D178)', () => {
		const deny: ApprovalSettings = { selfApproval: 'deny' }
		const both = holding(BACKEND, FRONTEND)
		// 允許（預設）：作者可以核准自己的變更。
		expect(evaluate({ categories: ['api'], authors: [{ accountId: 'p1', category: 'api' }], approvals: [[approval('p1', ['r-backend']), both]] }).satisfied).toBe(true)
		const strict = evaluate({ categories: ['api', 'ui'], settings: deny, authors: [{ accountId: 'p1', category: 'api' }], approvals: [[approval('p1', ['r-frontend']), both]] })
		// 寫了 api 的人只能核准 ui（依分類判斷作者，D178）。
		expect(strict.approvals[0]!.roles[0]).toMatchObject({ categories: ['ui'], selfAuthored: ['api'], reason: null })
		expect(strict.categories.map(category => [category.category, category.satisfied])).toEqual([['ui', true], ['api', false]])
		// 只寫了 api 的另一個人可以核准 api。
		expect(evaluate({ categories: ['api'], settings: deny, authors: [{ accountId: 'p1', category: 'api' }], approvals: [[approval('p2', ['r-backend']), holding(BACKEND)]] }).satisfied).toBe(true)
		// 從備份還原、不知道分類的寫入者（`*`）算作每個改到的分類的作者。
		const restored = evaluate({ categories: ['api', 'ui'], settings: deny, authors: [{ accountId: 'p1', category: '*' }], approvals: [[approval('p1', ['r-frontend']), both]] })
		expect(restored.approvals[0]!.roles[0]).toMatchObject({ categories: [], selfAuthored: ['ui', 'api'], reason: 'self_authored' })
		expect(restored.satisfied).toBe(false)
	})

	it('fails closed on changed files that belong to no category and on unreadable rules', () => {
		const unknown = evaluate({ categories: ['api'], unclassifiedPaths: ['notes.txt'], approvals: [[approval('p1', ['r-backend']), holding(BACKEND)]] })
		expect(unknown.satisfied).toBe(false)
		expect(unknown.diagnostics).toEqual([expect.objectContaining({ code: 'approval.unknown_resource', path: 'notes.txt' })])
		const unreadable = evaluateApprovals({ writeSequence: 3, targetGeneration: 1, categories: ['api'], unclassifiedPaths: [], rules: { unavailable: 'broken' }, roles: ROLES, authors: [], approvals: [], approvers: new Map() })
		expect(unreadable).toMatchObject({ satisfied: false, rules: null })
		expect(unreadable.diagnostics.map(item => item.code)).toEqual(['approval.rules_unavailable'])
	})

	it('treats a change set that changes nothing as passing the rules (the "not empty" check is P0-13\'s, D127)', () => {
		expect(evaluate({ categories: [] })).toMatchObject({ satisfied: true, categories: [] })
	})
})

describe('maxAssignment', () => {
	it('finds the best assignment regardless of order', () => {
		// 條件 0 兩個人都可以，條件 1 只有 b 可以：要把 b 留給條件 1。
		expect(maxAssignment([1, 1], [[{ person: 'b', unit: 'b' }, { person: 'a', unit: 'a' }], [{ person: 'b', unit: 'b' }]])).toEqual([1, 1])
		expect(maxAssignment([2], [[{ person: 'a', unit: 'a:x' }, { person: 'a', unit: 'a:y' }]])).toEqual([1])
		expect(maxAssignment([], [])).toEqual([])
		expect(maxAssignment([3], [[{ person: 'a', unit: 'a' }, { person: 'b', unit: 'b' }]])).toEqual([2])
	})
})
