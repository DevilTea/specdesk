import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import {
	APPROVAL_CONDITION_MAX_COUNT,
	APPROVAL_CONDITIONS_MAX,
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
import { formatApprovedBy, parseApprovedBy } from '../src/platform/change-sets/trailers'
import type { ContentCategory } from '../src/platform/projects/permissions'
import { initialWorkspaceSettings } from '../src/platform/workspace/settings'
import { APPROVAL_ROLES_MAX, approvalRulesFromWorkspace } from '../src/server/projects/approvals'
import type { WorkspaceSettingsRead } from '../src/server/projects/workspace-settings'
import { HEAVY_TEST_TIMEOUT_MS } from './support/timeouts'

// 驗收依據（P0-12，docs/plan/phase-0.md）：「核准帶的寫入序號不符就拒絕；一人多職勾兩個職責能滿足兩個條件」。其他行為照 RFC：
// - 22 §2.1、D124：每個分類可以列出多個條件（「N 位有這個分類核准權限的人」或「有某個職責的 N 位」），全部滿足才算；預設每個
//   被改到的分類需要 1 位，N 設成 0 就不需要；D143：主題和草圖預設是 0。
// - D173：解析不到的職責條件改成「N 位有這個分類核准權限的人」，Workbench 提示規則需要修改。
// - D546 (3)：改看核准權限的職責條件，和本來的權限條件一起取最大的人數，不相加；本來的權限條件照舊相加。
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
		rules: resolveApprovalRules(input.settings, roles),
		roles,
		authors: input.authors ?? [],
		approvals: pairs.map(([item]) => item),
		approvers: new Map(pairs.map(([item, state]) => [item.id, state])),
	})
}

describe('approval rules (22 §2.1, D124, D143, D173)', () => {
	it('defaults to one approver with the category\'s approve permission per changed category; topic and sketch need none', () => {
		const rules = resolveApprovalRules(undefined, [])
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
		const rules = resolveApprovalRules({ categories: { api: [{ count: 1, roleId: 'r-backend' }, { count: 1, roleId: 'r-frontend' }], ui: [{ count: 0 }], topic: [{ count: 2 }] } }, ROLES)
		expect(rules.source).toBe('workspace')
		expect(rules.conditions.api).toEqual([{ kind: 'role', count: 1, roleId: 'r-backend' }, { kind: 'role', count: 1, roleId: 'r-frontend' }])
		expect(rules.conditions.ui).toEqual([])
		expect(rules.conditions.topic).toEqual([{ kind: 'permission', count: 2 }])
		expect(rules.conditions.semantic).toEqual([{ kind: 'permission', count: 1 }])
	})

	it('turns a condition on a role that no longer exists into a permission condition and flags the rule (D173)', () => {
		const settings: ApprovalSettings = { categories: { api: [{ count: 1, roleId: 'r-deleted' }] } }
		expect(resolveApprovalRules(settings, [BACKEND]).conditions.api).toEqual([{ kind: 'permission', count: 1, unresolvedRoleId: 'r-deleted', unresolvedReason: 'role_missing' }])
		const result = evaluate({ categories: ['api'], settings, approvals: [[approval('p1', ['r-backend']), holding(BACKEND)]] })
		expect(result.satisfied).toBe(true)
		expect(result.categories[0]!.conditions[0]).toMatchObject({ kind: 'permission', unresolvedRoleId: 'r-deleted', satisfied: true })
		expect(result.diagnostics).toEqual([expect.objectContaining({ code: 'approval.rule_needs_fix', severity: 'warning', category: 'api' })])
	})

	it('rejects malformed rules (the caller fails closed)', () => {
		const roles: ProjectRoleInfo[] = []
		expect(() => resolveApprovalRules({ selfApproval: 'maybe' } as unknown as ApprovalSettings, roles)).toThrow(ApprovalRulesError)
		expect(() => resolveApprovalRules({ distinctApprovers: 'yes' } as unknown as ApprovalSettings, roles)).toThrow(ApprovalRulesError)
		expect(() => resolveApprovalRules({ categories: { nope: [] } } as unknown as ApprovalSettings, roles)).toThrow(ApprovalRulesError)
		expect(() => resolveApprovalRules({ categories: { api: [{ count: -1 }] } }, roles)).toThrow(ApprovalRulesError)
		expect(() => resolveApprovalRules({ categories: { api: [{ count: 1.5 }] } }, roles)).toThrow(ApprovalRulesError)
		expect(() => resolveApprovalRules({ categories: { api: [{ count: 101 }] } }, roles)).toThrow(ApprovalRulesError)
		expect(() => resolveApprovalRules({ categories: { api: [{ count: 1, roleId: '' }] } }, roles)).toThrow(ApprovalRulesError)
		expect(() => resolveApprovalRules({ categories: { api: { count: 1 } } } as unknown as ApprovalSettings, roles)).toThrow(ApprovalRulesError)
	})

	it('treats a condition on a role that exists but cannot approve the category like an unresolvable role (〔推得：D173〕)', () => {
		const release: ProjectRoleInfo = { id: 'r-release', name: 'Release', permissions: ['changeset.merge'] }
		const settings: ApprovalSettings = { categories: { api: [{ count: 1, roleId: 'r-release' }] } }
		expect(resolveApprovalRules(settings, [...ROLES, release]).conditions.api).toEqual([{ kind: 'permission', count: 1, unresolvedRoleId: 'r-release', unresolvedReason: 'role_lacks_permission' }])
		// 職責有那個分類的核准權限時照常是職責條件。
		expect(resolveApprovalRules({ categories: { api: [{ count: 1, roleId: 'r-backend' }] } }, ROLES).conditions.api).toEqual([{ kind: 'role', count: 1, roleId: 'r-backend' }])
		const result = evaluate({ categories: ['api'], settings, roles: [...ROLES, release], approvals: [[approval('p1', ['r-backend']), holding(BACKEND, release)]] })
		expect(result.satisfied).toBe(true)
		expect(result.categories[0]!.conditions[0]).toMatchObject({ kind: 'permission', unresolvedRoleId: 'r-release', unresolvedReason: 'role_lacks_permission' })
		expect(result.diagnostics).toEqual([expect.objectContaining({ code: 'approval.rule_needs_fix', category: 'api', message: expect.stringContaining('cannot approve api') })])
	})

	it(`caps the conditions of a category at ${APPROVAL_CONDITIONS_MAX}`, () => {
		expect(resolveApprovalRules({ categories: { api: Array.from({ length: APPROVAL_CONDITIONS_MAX }, () => ({ count: 1 })) } }, ROLES).conditions.api).toHaveLength(APPROVAL_CONDITIONS_MAX)
		expect(() => resolveApprovalRules({ categories: { api: Array.from({ length: APPROVAL_CONDITIONS_MAX + 1 }, () => ({ count: 0 })) } }, ROLES)).toThrow(ApprovalRulesError)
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

	it('counts a person once across all the permission conditions of a category (〔推得：D177〕)', () => {
		// 兩個「1 位有 api 核准權限的人」和「2 位」一樣，都要兩個人；勾兩個職責也一樣。
		const settings: ApprovalSettings = { categories: { api: [{ count: 1 }, { count: 1 }] } }
		const both = holding(BACKEND, FRONTEND)
		const alone = evaluate({ categories: ['api'], settings, approvals: [[approval('p1', ['r-backend', 'r-frontend']), both]] })
		expect(alone.satisfied).toBe(false)
		expect(alone.categories[0]!.conditions.map(condition => condition.filled).sort()).toEqual([0, 1])
		expect(evaluate({ categories: ['api'], settings, approvals: [[approval('p1', ['r-backend', 'r-frontend']), both], [approval('p2', ['r-frontend']), holding(FRONTEND)]] }).satisfied).toBe(true)
		// 職責條件仍然照 D211：同一個人用另一個職責可以填職責條件，再加上一個權限條件。
		const mixed: ApprovalSettings = { categories: { api: [{ count: 1, roleId: 'r-backend' }, { count: 1 }] } }
		expect(evaluate({ categories: ['api'], settings: mixed, approvals: [[approval('p1', ['r-backend', 'r-frontend']), both]] }).satisfied).toBe(true)
	})

	it('uses one (person, role) for at most one condition of a category when the switch is off (D211)', () => {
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

	it('lists every still-valid approval for the trailer, with `for -` when it is eligible for no category (〔推得：D129〕)', () => {
		const result = evaluate({
			categories: ['api'],
			approvals: [
				[approval('p1', ['r-backend', 'r-writer']), holding(BACKEND, WRITER)],
				[approval('p2', ['r-backend'], { writeSequence: 2 }), holding(BACKEND)],
				[approval('p3', ['r-backend']), { active: false, reason: 'token_inactive' }],
			],
		})
		// 過時的 p2 不列；p1 的「只能寫」和 token 失效的 p3 算不進任何分類，照樣列出，寫成 `for -`。
		expect(result.approvedBy.map(entry => [entry.identity.accountId, entry.roleId, entry.categories])).toEqual([['p1', 'r-backend', ['api']], ['p1', 'r-writer', []], ['p3', 'r-backend', []]])
		expect(result.approvedBy.map(entry => formatApprovedBy(entry))).toEqual(['Person p1 <account:p1> as 後端 for api', 'Person p1 <account:p1> as 只能寫 for -', 'Person p3 <account:p3> as 後端 for -'])
	})

	it('reads an Approved-By value back by its last " for " (categories are fixed IDs; "-" is none), even when the role name has " for " in it', () => {
		const identity = { displayName: 'Lin', accountId: 'acc-1', via: 'personal-token:tok-1' as const }
		const session = { ...identity, via: '' as const }
		const tricky = formatApprovedBy({ identity, roleName: 'Lead for api as UX', categories: ['api', 'design-system'] })
		expect(tricky).toBe('Lin <account:acc-1> via personal-token:tok-1 as Lead for api as UX for api,design-system')
		expect(parseApprovedBy(tricky)).toEqual({ identity, roleName: 'Lead for api as UX', categories: ['api', 'design-system'] })
		// 沒有分類時寫 `for -`；職責名稱以「 for <分類 ID>」結尾也讀得回來。
		const none = formatApprovedBy({ identity: session, roleName: 'Lead for api', categories: [] })
		expect(none).toBe('Lin <account:acc-1> as Lead for api for -')
		expect(parseApprovedBy(none)).toEqual({ identity: session, roleName: 'Lead for api', categories: [] })
		// 格式不對：沒有 `for`、`for` 後面不是分類 ID 或 `-`、沒有身分。
		expect(parseApprovedBy('Lin <account:acc-1> as 後端')).toBeUndefined()
		expect(parseApprovedBy('Lin <account:acc-1> as 前端 for 全部')).toBeUndefined()
		expect(parseApprovedBy('no identity as 後端 for api')).toBeUndefined()
	})

	it('does not pass while the change set\'s Git ref is ahead of its record (an interrupted write)', () => {
		const input = { categories: ['api'] as ContentCategory[], approvals: [[approval('p1', ['r-backend']), holding(BACKEND)]] as const }
		expect(evaluate(input).satisfied).toBe(true)
		const ahead = evaluateApprovals({ writeSequence: 3, targetGeneration: 1, categories: ['api'], unclassifiedPaths: [], rules: resolveApprovalRules(undefined, ROLES), roles: ROLES, authors: [], approvals: [input.approvals[0][0]], approvers: new Map([[input.approvals[0][0].id, input.approvals[0][1]]]), unrecordedHead: true })
		expect(ahead.satisfied).toBe(false)
		expect(ahead.diagnostics.map(item => item.code)).toEqual(['approval.not_reconciled'])
	})

	it('treats a change set that changes nothing as passing the rules (the "not empty" check is P0-13\'s, D127)', () => {
		expect(evaluate({ categories: [] })).toMatchObject({ satisfied: true, categories: [] })
	})
})

describe('role conditions that fall back to the approve permission take the largest count (D546 (3))', () => {
	const people = (count: number) => Array.from({ length: count }, (_, index) => [approval(`p${index + 1}`, ['r-backend']), holding(BACKEND)] as const)
	const met = (conditions: NonNullable<ApprovalSettings['categories']>['api'], count: number) => evaluate({ categories: ['api'], settings: { categories: { api: conditions! } }, approvals: people(count) })

	it('needs one approver when both roles of "A: 1, B: 1" are deleted (the example of D546)', () => {
		const conditions = [{ count: 1, roleId: 'r-gone-a' }, { count: 1, roleId: 'r-gone-b' }]
		expect(met(conditions, 0)).toMatchObject({ satisfied: false, categories: [{ satisfied: false, conditions: [{ filled: 0, satisfied: false }, { filled: 0, satisfied: false }] }] })
		const one = met(conditions, 1)
		expect(one).toMatchObject({ satisfied: true, categories: [{ satisfied: true, conditions: [{ filled: 1, satisfied: true }, { filled: 1, satisfied: true }] }] })
		// 兩個條件都還要修。
		expect(one.diagnostics.map(item => item.code)).toEqual(['approval.rule_needs_fix', 'approval.rule_needs_fix'])
		// 職責還在、但是沒有那個分類的核准權限時一樣處理（22 §2.1〔推得：D173〕）。
		expect(met([{ count: 1, roleId: 'r-pm' }, { count: 1, roleId: 'r-gone-b' }], 1).satisfied).toBe(true)
	})

	it('adds the ordinary permission conditions first, then takes the largest of that sum and each fallen-back count', () => {
		// 1 + 1 = 2，解析不到的要 1：需要 2 位。
		const small = [{ count: 1 }, { count: 1 }, { count: 1, roleId: 'r-gone' }]
		expect(met(small, 1).satisfied).toBe(false)
		expect(met(small, 2).satisfied).toBe(true)
		// 解析不到的要 3：需要 3 位，不是 5 位。
		const large = [{ count: 1 }, { count: 3, roleId: 'r-gone' }, { count: 1 }]
		const two = met(large, 2)
		expect(two.satisfied).toBe(false)
		expect(two.categories[0]!.conditions[1]).toMatchObject({ count: 3, filled: 2, satisfied: false })
		expect(met(large, 3).satisfied).toBe(true)
		// 填的人數最多寫到這個條件要的，不會出現「3／1」。
		expect(met([{ count: 3 }, { count: 1, roleId: 'r-gone' }], 3).categories[0]!.conditions.map(item => item.filled)).toEqual([3, 1])
		// 好幾個解析不到的只看最大的那一個，和順序無關。
		for (const counts of [[1, 3, 2], [3, 2, 1], [2, 1, 3]]) {
			const conditions = counts.map((count, index) => ({ count, roleId: `r-gone-${index}` }))
			expect(met(conditions, 2).satisfied).toBe(false)
			expect(met(conditions, 3).satisfied).toBe(true)
		}
	})

	it('still needs the conditions of roles that exist on top (D211)', () => {
		// 後端 1 位的條件照舊：只勾後端的一個人填不了兩個條件。
		const conditions = [{ count: 1, roleId: 'r-backend' }, { count: 1, roleId: 'r-gone-a' }, { count: 1, roleId: 'r-gone-b' }]
		expect(met(conditions, 1).satisfied).toBe(false)
		expect(met(conditions, 2).satisfied).toBe(true)
	})

	/**
	 * 照 22 §2.1 的文字窮舉的對照：權限條件合起來要 max(本來的權限條件相加, 每個解析不到的) 位不同的人；每個職責條件要 N 位勾了
	 * 那個職責的人；一個（人，職責）只填一個條件，開關打開時一個人只填一個條件。
	 */
	function reference(conditions: readonly Readonly<{ count: number; roleId?: string }>[], ticked: readonly (readonly string[])[], distinct: boolean): boolean {
		const known = new Set(['r-backend', 'r-frontend'])
		const permission = Math.max(conditions.filter(item => item.roleId === undefined).reduce((sum, item) => sum + item.count, 0), ...conditions.filter(item => item.roleId !== undefined && !known.has(item.roleId)).map(item => item.count), 0)
		/** 要填的位子；`permission` 是權限條件的位子，其他是職責條件的編號。 */
		const seats: (number | 'permission')[] = [...Array.from({ length: permission }, () => 'permission' as const), ...conditions.flatMap((item, index) => item.roleId !== undefined && known.has(item.roleId) ? Array.from({ length: item.count }, () => index) : [])]
		const used = new Set<string>()
		const fill = (at: number): boolean => {
			if (at === seats.length) return true
			const seat = seats[at]!
			return ticked.some((roles, person) => roles.some((role) => {
				if (seat !== 'permission' && conditions[seat]!.roleId !== role) return false
				const keys = [`seat ${seat} ${person}`, distinct ? `person ${person}` : `unit ${person} ${role}`]
				if (keys.some(key => used.has(key))) return false
				for (const key of keys) used.add(key)
				const done = fill(at + 1)
				for (const key of keys) used.delete(key)
				return done
			}))
		}
		return fill(0)
	}

	it('agrees with a brute-force reading of 22 §2.1 on random rules and approvals, with and without fallen-back roles', () => {
		const condition = fc.record({ count: fc.integer({ min: 0, max: 3 }), roleId: fc.constantFrom(undefined, 'r-backend', 'r-frontend', 'r-pm', 'r-gone-a', 'r-gone-b') }).map(({ count, roleId }) => roleId === undefined ? { count } : { count, roleId })
		const seen = { satisfied: 0, unsatisfied: 0 }
		fc.assert(fc.property(fc.array(condition, { maxLength: 4 }), fc.array(fc.subarray(['r-backend', 'r-frontend'], { minLength: 1 }), { maxLength: 4 }), fc.boolean(), (conditions, ticked, distinct) => {
			const result = evaluate({ categories: ['api'], settings: { distinctApprovers: distinct, categories: { api: conditions } }, approvals: ticked.map((roles, index) => [approval(`p${index}`, roles), holding(BACKEND, FRONTEND)] as const) })
			seen[result.satisfied ? 'satisfied' : 'unsatisfied']++
			expect(result.satisfied).toBe(reference(conditions, ticked, distinct))
		}), { numRuns: 3000 })
		// 兩種結果都要真的出現過，不然等於沒有對照。
		expect(Math.min(seen.satisfied, seen.unsatisfied)).toBeGreaterThan(300)
	}, HEAVY_TEST_TIMEOUT_MS)
})

describe('approval rules from the Workspace settings on the target branch (P0-15, D166)', () => {
	const settings = (approvals: Record<string, unknown>) => ({ state: 'valid', branch: 'main', commit: 'c'.repeat(40), settings: { ...initialWorkspaceSettings({ schemaVersion: 1, defaultBranch: 'main' }), approvals } }) as WorkspaceSettingsRead

	it('converts valid settings: allowSelfApproval, distinctApprovers and permission or role conditions', () => {
		const read = settings({ allowSelfApproval: false, distinctApprovers: true, rules: { api: [{ kind: 'role', roleId: 'r-backend', count: 1 }, { kind: 'permission', count: 2 }], topic: [{ kind: 'permission', count: 0 }] } })
		expect(approvalRulesFromWorkspace(read)).toEqual({ selfApproval: 'deny', distinctApprovers: true, categories: { api: [{ roleId: 'r-backend', count: 1 }, { count: 2 }], topic: [{ count: 0 }] } })
		expect(approvalRulesFromWorkspace(settings({ allowSelfApproval: true, distinctApprovers: false, rules: {} }))).toEqual({ selfApproval: 'allow', distinctApprovers: false, categories: {} })
	})

	it('uses the defaults when the target branch has no Workspace yet (the initialization change set)', () => {
		expect(approvalRulesFromWorkspace({ state: 'absent', branch: 'main', commit: 'c'.repeat(40) })).toBeUndefined()
	})

	it('fails closed on a missing branch, an unopenable or unsupported Workspace, or invalid settings, naming the state and the first diagnostic', () => {
		const diagnostic = { code: 'workspace.invalid_approval_rule', path: '/approvals/rules/api', message: 'x' }
		const cases: [WorkspaceSettingsRead, RegExp][] = [
			[{ state: 'missing_ref', branch: 'release' }, /release are missing ref/u],
			[{ state: 'unopenable', branch: 'main', commit: 'c'.repeat(40), diagnostics: [{ code: 'workspace.unopenable', path: '/', message: 'x' }] }, /main are unopenable \(workspace\.unopenable \/\)/u],
			[{ state: 'unsupported', branch: 'main', commit: 'c'.repeat(40), schemaVersion: 9, diagnostics: [{ code: 'workspace.schema_unsupported', path: '/schemaVersion', message: 'x' }] }, /unsupported \(workspace\.schema_unsupported/u],
			[{ state: 'invalid', branch: 'main', commit: 'c'.repeat(40), diagnostics: [diagnostic] }, /main are invalid \(workspace\.invalid_approval_rule \/approvals\/rules\/api\)/u],
		]
		for (const [read, message] of cases) expect(() => approvalRulesFromWorkspace(read), read.state).toThrow(message)
		for (const [read] of cases) expect(() => approvalRulesFromWorkspace(read)).toThrow(ApprovalRulesError)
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

	it('takes from its queue in O(1): it never shifts an array', () => {
		const original = Array.prototype.shift
		let shifts = 0
		let filled: number[]
		Array.prototype.shift = function (this: unknown[]) {
			shifts++
			return original.call(this)
		}
		try {
			filled = maxAssignment([2, 1], [[{ person: 'a', unit: 'a' }, { person: 'b', unit: 'b' }], [{ person: 'c', unit: 'c' }]])
		}
		finally {
			Array.prototype.shift = original
		}
		expect(filled).toEqual([2, 1])
		expect(shifts).toBe(0)
	})

	it('lets a shared gate pass one person across conditions', () => {
		const options = [[{ person: 'a', unit: 'a:x', gate: 'g:a' }], [{ person: 'a', unit: 'a:y', gate: 'g:a' }]]
		expect(maxAssignment([1, 1], options).reduce((sum, value) => sum + value, 0)).toBe(1)
		expect(maxAssignment([1, 1], options.map(list => list.map(option => ({ person: option.person, unit: option.unit }))))).toEqual([1, 1])
	})

	it(`handles the largest rules allowed (${APPROVAL_CONDITIONS_MAX} conditions of ${APPROVAL_CONDITION_MAX_COUNT}, 200 approvers with ${APPROVAL_ROLES_MAX} roles each)`, { timeout: HEAVY_TEST_TIMEOUT_MS }, () => {
		const slots = Array.from({ length: APPROVAL_CONDITIONS_MAX }, () => APPROVAL_CONDITION_MAX_COUNT)
		const options = slots.map((_, k) => Array.from({ length: 200 * APPROVAL_ROLES_MAX }, (_, i) => {
			const person = `p${Math.floor(i / APPROVAL_ROLES_MAX)}`
			return { person, unit: `${person}:r${i % APPROVAL_ROLES_MAX}`, ...(k % 2 === 0 ? { gate: `permission:${person}` } : {}) }
		}))
		const filled = maxAssignment(slots, options)
		// 權限條件（偶數）共用每個人的閘門：200 人合起來最多 200 位；職責條件（奇數）每個條件各 100 位。
		expect(filled.filter((_, k) => k % 2 === 0).reduce((sum, value) => sum + value, 0)).toBe(200)
		expect(filled.filter((_, k) => k % 2 === 1)).toEqual(Array.from({ length: APPROVAL_CONDITIONS_MAX / 2 }, () => APPROVAL_CONDITION_MAX_COUNT))
	})
})
