import { describe, expect, it } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import type { JsonObject } from '../src/domain/validation'
import { CONTENT_CATEGORIES } from '../src/platform/projects/permissions'
import {
	applySettingsChange,
	approvalConditionsFor,
	DEFAULT_APPROVAL_SETTINGS,
	initialWorkspaceSettings,
	isModuleEnabled,
	modulesEnabled,
	OPTIONAL_MODULES,
	validateWorkspaceSettings,
	WorkspaceSettingsError,
	workspaceSettingsWarnings,
	type WorkspaceSettings,
} from '../src/platform/workspace/settings'

// 驗收依據（P0-15，docs/plan/phase-0.md：Workspace 設定、模組啟用和依賴；phase-1「拿掉核心的 Partition」）。欄位和預設值照 RFC 推導，不從實作反推：
// - 20 §2、§6、23 §2 第 1.6、4 點：Workspace 設定放分支政策（長期分支、merge 方向、預設目標分支、歸檔分支）、能否核准自己的
//   變更；repo 的預設分支是預設目標分支和歸檔分支的初始值；未初始化時允許的目標分支只有預設分支。
// - D23（預設允許核准自己的變更）、D124（核准規則：每個分類多個條件，「N 位有核准權限的人」或「某職責的 N 位」，職責用內部
//   ID 引用；預設每個分類 1 位，N 是 0 就不需要）、D143（主題、草圖預設 0）、D177（「不同的人」開關，預設關閉）、D130（分類 ID）。
// - D85：Workspace 設定可以禁止個人 token 帶不能授予 Agent token 的權限，預設允許。
// - D46、D82：核心和選配模組（UI、i18n、API、測試案例），初始化時只啟用核心；模組之間沒有硬性依賴，部分規則要兩個模組同時
//   啟用才適用。
// - D475 (1)、(7)：Workspace 設定沒有 Partition，初始化不建立 `default`；新增、改名、刪除 Partition 的修改不再接受。
// - D475 (8) 之後 owner 2026-12-19 的決定（暫時的相容，docs/plan/spec-migration-record.md §4.8）：已經初始化的 Workspace 帶著舊的
//   `partitions` 時照樣讀得到（忽略它，給提醒），下一次寫設定時拿掉；其他不認得的欄位照舊拒絕。

const ids = createUuidV7Generator()
const initial = (defaultBranch = 'main') => initialWorkspaceSettings({ schemaVersion: 1, defaultBranch })

function codes(input: unknown): readonly string[] {
	const result = validateWorkspaceSettings(input)
	return result.ok ? [] : result.diagnostics.map(item => `${item.code} ${item.path}`)
}

function with_(edit: (settings: Record<string, any>) => void): unknown { // eslint-disable-line @typescript-eslint/no-explicit-any
	const copy = structuredClone(initial()) as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
	edit(copy)
	return copy
}

describe('initial Workspace settings (20 §6 steps 1–2, D82, D83, D475)', () => {
	it('takes the repository default branch as the default target and archive branch and the only allowed target, enables only the core, and has no Partition (D475 (1))', () => {
		const settings = initial('trunk')
		expect(validateWorkspaceSettings(settings)).toEqual({ ok: true, settings })
		expect(settings.branches).toEqual({ longLived: ['trunk'], changeSetTargets: ['trunk'], branchMerges: [], defaultTarget: 'trunk', archive: 'trunk' })
		expect(settings.approvals).toEqual({ allowSelfApproval: true, distinctApprovers: false, rules: {} })
		expect(settings.personalTokenElevatedPermissions).toBe('allow')
		expect(settings.modules).toEqual([])
		expect(Object.keys(settings).sort()).toEqual(['approvals', 'branches', 'modules', 'personalTokenElevatedPermissions', 'schemaVersion'])
		expect(workspaceSettingsWarnings(settings)).toEqual([])
	})

	it('refuses an invalid default branch', () => {
		expect(() => initial('refs/heads/main')).toThrow(WorkspaceSettingsError)
		expect(() => initial('a..b')).toThrow(WorkspaceSettingsError)
	})
})

describe('Workspace settings validation', () => {
	it('refuses unknown fields at every level, so a misspelt setting is never silently a default', () => {
		expect(codes({ ...initial(), i18n: { defaultLocale: 'en-US' } })).toEqual(['workspace.unknown_field /i18n'])
		expect(codes(with_((s) => { s.branches.default = 'main' }))).toEqual(['workspace.unknown_field /branches/default'])
		expect(codes(with_((s) => { s.approvals.rules = { api: [{ kind: 'permission', count: 1, roleId: ids() }] } }))).toEqual(['workspace.unknown_field /approvals/rules/api/0/roleId'])
		expect(codes(with_((s) => { s.apps = {} }))).toEqual(['workspace.unknown_field /apps'])
		expect(codes(with_((s) => { s.aprovals = s.approvals; delete s.approvals }))).toEqual(['workspace.unknown_field /aprovals', 'workspace.missing_field /approvals'])
	})

	it('reads settings that still carry the old top-level partitions: ignored whatever they hold, with a warning; any other unknown field is still refused (D475 (8), spec-migration-record §4.8)', () => {
		const legacy = { ...structuredClone(initial()), partitions: { [ids()]: { name: 'default' } } }
		expect(validateWorkspaceSettings(legacy)).toEqual({ ok: true, settings: legacy })
		const warnings = (settings: unknown) => workspaceSettingsWarnings(settings as WorkspaceSettings)
		expect(warnings(legacy)).toEqual([{ code: 'workspace.ignored_field', path: '/partitions', message: expect.stringContaining('D475') }])
		// 內容不檢查：舊版不會寫出的形狀也一樣忽略。
		for (const partitions of [{}, { 'not-an-id': { name: '' } }, 'x', null]) {
			expect(codes({ ...initial(), partitions }), JSON.stringify(partitions)).toEqual([])
			expect(warnings({ ...initial(), partitions }).map(item => item.code)).toEqual(['workspace.ignored_field'])
		}
		// 只有頂層的 `partitions`；其他不認得的欄位、別的層的 `partitions` 照舊拒絕。
		expect(codes({ ...legacy, apps: {} })).toEqual(['workspace.unknown_field /apps'])
		expect(codes({ ...initial(), partition: {} })).toEqual(['workspace.unknown_field /partition'])
		expect(codes(with_((s) => { s.branches.partitions = {} }))).toEqual(['workspace.unknown_field /branches/partitions'])
		expect(codes(with_((s) => { s.review = { partitions: {} } }))).toEqual(['workspace.unknown_field /review/partitions'])
	})

	it('needs every setting', () => {
		for (const key of ['schemaVersion', 'branches', 'approvals', 'personalTokenElevatedPermissions', 'modules'])
			expect(codes(with_((s) => { delete s[key] })), key).toContain(`workspace.missing_field /${key}`)
		expect(codes(with_((s) => { delete s.branches.archive }))).toEqual(['workspace.missing_field /branches/archive'])
		expect(codes(null)).toEqual(['schema.expected_object /'])
	})

	it('checks branches and branch patterns (D83, D189 for the shape only; P0-14 owns matching)', () => {
		expect(codes(with_((s) => { s.branches.longLived = ['main', 'release/*', '[0-9]*'] }))).toEqual([])
		expect(codes(with_((s) => { s.branches.branchMerges = [{ from: 'release/*', to: 'main' }, { from: 'release/*', to: 'develop' }] }))).toEqual([])
		expect(codes(with_((s) => { s.branches.defaultTarget = 'refs/heads/main' }))).toEqual(['workspace.invalid_branch /branches/defaultTarget'])
		expect(codes(with_((s) => { s.branches.archive = 'release/*' }))).toEqual(['workspace.invalid_branch /branches/archive'])
		expect(codes(with_((s) => { s.branches.changeSetTargets = ['main', 'two words', 'refs/heads/x', ''] }))).toEqual([
			'workspace.invalid_branch_pattern /branches/changeSetTargets/1',
			'workspace.invalid_branch_pattern /branches/changeSetTargets/2',
			'workspace.invalid_branch_pattern /branches/changeSetTargets/3',
		])
		expect(codes(with_((s) => { s.branches.longLived = ['main', 'main'] }))).toEqual(['workspace.duplicate_entry /branches/longLived/1'])
		expect(codes(with_((s) => { s.branches.branchMerges = [{ from: 'a', to: 'b' }, { from: 'a', to: 'b' }] }))).toEqual(['workspace.duplicate_entry /branches/branchMerges/1'])
	})

	it('takes as default target and archive branch only what a change set may target: not HEAD, not a specdesk/<id> backup branch (D83, D87)', () => {
		for (const name of ['HEAD', 'specdesk/01936b3e-7d2a-7c4e-8f00-000000000099', 'refs/main', '-x', 'a:b', 'a..b', 'main~1', 'x.lock']) {
			expect(codes(with_((s) => { s.branches.defaultTarget = name })), name).toEqual(['workspace.invalid_branch /branches/defaultTarget'])
			expect(codes(with_((s) => { s.branches.archive = name })), name).toEqual(['workspace.invalid_branch /branches/archive'])
		}
		expect(codes(with_((s) => { s.branches.defaultTarget = 'release/2.0'; s.branches.archive = 'specdesk/notes' }))).toEqual([])
	})

	it('only warns, never refuses, when the default target or the archive branch is not a long-lived branch change sets may target (P0-14)', () => {
		const warnings = (change: (settings: WorkspaceSettings) => void) => {
			const settings = structuredClone(initial()) as WorkspaceSettings
			change(settings)
			expect(validateWorkspaceSettings(settings).ok).toBe(true)
			return workspaceSettingsWarnings(settings).map(item => `${item.code} ${item.path}`)
		}
		expect(warnings(() => {})).toEqual([])
		expect(warnings((s) => { (s.branches as { defaultTarget: string }).defaultTarget = 'develop' })).toEqual(['workspace.default_target_not_allowed /branches/defaultTarget'])
		expect(warnings((s) => { Object.assign(s.branches, { longLived: ['main', 'develop'], defaultTarget: 'develop' }) })).toEqual(['workspace.default_target_not_allowed /branches/defaultTarget'])
		expect(warnings((s) => { Object.assign(s.branches, { longLived: ['main', '[a-z]*'], changeSetTargets: ['dev*'], defaultTarget: 'develop' }) })).toEqual([])
		expect(warnings((s) => { (s.branches as { archive: string }).archive = 'notes' })).toEqual(['workspace.archive_not_long_lived /branches/archive'])
	})

	it('refuses branch patterns Git would refuse as branch names once the pattern characters are set aside (D189)', () => {
		for (const pattern of ['-x', 'a:b', '..', 'a..b', '@{u}', 'main~1', 'main^', 'HEAD', 'a\\b', 'x.lock', 'refs/x', '/x', 'x/', 'a//b', '.hidden', 'a/.b'])
			expect(codes(with_((s) => { s.branches.longLived = [pattern] })), pattern).toEqual(['workspace.invalid_branch_pattern /branches/longLived/0'])
		expect(codes(with_((s) => { s.branches.longLived = ['main', 'release/*', 'release/**', '[0-9]*', 'v?.?', 'hotfix/[a-z]*'] }))).toEqual([])
	})

	it('checks approval rules: content categories (D130), permission or role conditions with a count (D124), role IDs (D124)', () => {
		const roleId = ids()
		expect(codes(with_((s) => { s.approvals.rules = { api: [{ kind: 'role', roleId, count: 1 }, { kind: 'role', roleId: ids(), count: 1 }], topic: [{ kind: 'permission', count: 0 }] } }))).toEqual([])
		expect(codes(with_((s) => { s.approvals.rules = { views: [{ kind: 'permission', count: 1 }] } }))).toEqual(['workspace.unknown_category /approvals/rules/views'])
		expect(codes(with_((s) => { s.approvals.rules = { api: [] } }))).toEqual(['workspace.invalid_approval_rule /approvals/rules/api'])
		expect(codes(with_((s) => { s.approvals.rules = { api: [{ kind: 'permission', count: -1 }, { kind: 'permission', count: 1.5 }, { kind: 'role', count: 1 }, { kind: 'role', roleId: 'backend', count: 1 }, { kind: 'anyone', count: 1 }] } }))).toEqual([
			'workspace.invalid_approval_rule /approvals/rules/api/0/count',
			'workspace.invalid_approval_rule /approvals/rules/api/1/count',
			'workspace.missing_field /approvals/rules/api/2/roleId',
			'workspace.invalid_approval_rule /approvals/rules/api/2/roleId',
			'workspace.invalid_approval_rule /approvals/rules/api/3/roleId',
			'workspace.invalid_approval_rule /approvals/rules/api/4',
		])
		// 一個分類最多 10 個條件（P0-12 的計數也照這個上限）。
		expect(codes(with_((s) => { s.approvals.rules = { api: Array.from({ length: 10 }, () => ({ kind: 'permission', count: 1 })) } }))).toEqual([])
		expect(codes(with_((s) => { s.approvals.rules = { api: Array.from({ length: 11 }, () => ({ kind: 'permission', count: 1 })) } }))).toEqual(['workspace.invalid_approval_rule /approvals/rules/api'])
		expect(codes(with_((s) => { s.approvals.allowSelfApproval = 'yes' }))).toEqual(['workspace.invalid_value /approvals/allowSelfApproval'])
		expect(codes(with_((s) => { s.approvals.distinctApprovers = 1 }))).toEqual(['workspace.invalid_value /approvals/distinctApprovers'])
		expect(codes(with_((s) => { s.personalTokenElevatedPermissions = 'warn' }))).toEqual(['workspace.invalid_value /personalTokenElevatedPermissions'])
	})

	it('lists only optional modules, once each; the core is always on (D46, D82)', () => {
		expect(codes(with_((s) => { s.modules = [...OPTIONAL_MODULES] }))).toEqual([])
		expect(codes(with_((s) => { s.modules = ['core'] }))).toEqual(['workspace.unknown_module /modules/0'])
		expect(codes(with_((s) => { s.modules = ['ui', 'ui'] }))).toEqual(['workspace.duplicate_entry /modules/1'])
		expect(codes(with_((s) => { s.modules = 'ui' }))).toEqual(['schema.expected_array /modules'])
	})

	it('checks schemaVersion is a positive integer', () => {
		expect(codes(with_((s) => { s.schemaVersion = 1.5 }))).toEqual(['workspace.invalid_schema_version /schemaVersion'])
	})
})

describe('approval rule defaults (D124, D143, D23, D177)', () => {
	it('needs one person with the approval permission for each changed category, none for topics and sketches, unless the rules list conditions', () => {
		for (const category of CONTENT_CATEGORIES)
			expect(approvalConditionsFor(DEFAULT_APPROVAL_SETTINGS, category), category).toEqual([{ kind: 'permission', count: category === 'topic' || category === 'sketch' ? 0 : 1 }])
		const roleId = ids()
		const rules = { api: [{ kind: 'role' as const, roleId, count: 1 }, { kind: 'permission' as const, count: 2 }] }
		expect(approvalConditionsFor({ ...DEFAULT_APPROVAL_SETTINGS, rules }, 'api')).toEqual(rules.api)
		expect(approvalConditionsFor({ ...DEFAULT_APPROVAL_SETTINGS, rules }, 'ui')).toEqual([{ kind: 'permission', count: 1 }])
		expect(DEFAULT_APPROVAL_SETTINGS).toMatchObject({ allowSelfApproval: true, distinctApprovers: false })
	})
})

describe('modules (D46, D82)', () => {
	it('always counts the core as enabled; a rule needing two modules applies only when both are on', () => {
		const settings = { modules: ['ui'] as WorkspaceSettings['modules'] }
		expect(isModuleEnabled({ modules: [] }, 'core')).toBe(true)
		expect(isModuleEnabled(settings, 'ui')).toBe(true)
		expect(isModuleEnabled(settings, 'i18n')).toBe(false)
		expect(modulesEnabled(settings, ['ui', 'i18n'])).toBe(false)
		expect(modulesEnabled({ modules: ['ui', 'i18n'] }, ['ui', 'i18n'])).toBe(true)
	})
})

describe('changes to the settings', () => {
	const current = () => structuredClone(initial()) as unknown as JsonObject

	it('enables and disables optional modules in a stable order, leaving everything else; the core cannot be named', () => {
		const base = current()
		const enabled = applySettingsChange(base, { op: 'enable_module', module: 'i18n' }).settings
		const both = applySettingsChange(enabled as unknown as JsonObject, { op: 'enable_module', module: 'ui' }).settings
		expect(both.modules).toEqual(['ui', 'i18n'])
		expect(applySettingsChange(both as unknown as JsonObject, { op: 'enable_module', module: 'ui' }).settings.modules).toEqual(['ui', 'i18n'])
		const disabled = applySettingsChange(both as unknown as JsonObject, { op: 'disable_module', module: 'ui' }).settings
		expect(disabled.modules).toEqual(['i18n'])
		// 停用模組只改模組（D82：資料保留）。
		expect(disabled.branches).toEqual(base.branches)
		expect(base.modules).toEqual([])
		expect(() => applySettingsChange(base, { op: 'enable_module', module: 'core' })).toThrow(expect.objectContaining({ code: 'workspace.invalid_change' }))
		expect(() => applySettingsChange(base, { op: 'enable_module', module: 'views' })).toThrow(expect.objectContaining({ code: 'workspace.invalid_change' }))
	})

	it('no longer takes the Partition changes D475 removed, and says why (D475 (7))', () => {
		for (const op of ['add_partition', 'rename_partition', 'remove_partition']) {
			let refused: unknown
			try { applySettingsChange(current(), { op, name: 'x', partitionId: ids() } as never) }
			catch (error) { refused = error }
			expect(refused, op).toBeInstanceOf(WorkspaceSettingsError)
			expect((refused as WorkspaceSettingsError).code).toBe('workspace.invalid_change')
			expect((refused as WorkspaceSettingsError).message).toContain(`"${op}" is no longer a Workspace settings change`)
			expect((refused as WorkspaceSettingsError).message).toContain('D475')
		}
	})

	it('replaces the whole settings but keeps schemaVersion, and repairs settings written around the service', () => {
		const base = current()
		const next = { ...structuredClone(base), schemaVersion: 9, modules: ['api'] }
		expect(applySettingsChange(base, { op: 'replace', settings: next }).settings).toMatchObject({ schemaVersion: 1, modules: ['api'] })
		const broken = { schemaVersion: 1, i18n: { defaultLocale: 'en-US' }, viewports: {}, themes: {} } as JsonObject
		const fixed = applySettingsChange(broken, { op: 'replace', settings: current() })
		expect(fixed.settings).toEqual(initial())
		expect(() => applySettingsChange(base, { op: 'replace', settings: { ...structuredClone(base), apps: {} } })).toThrow(expect.objectContaining({ code: 'workspace.invalid_settings', diagnostics: [expect.objectContaining({ code: 'workspace.unknown_field', path: '/apps' })] }))
	})

	it('drops the ignored partitions on every write, a replacement that carries them included (D475 (8), spec-migration-record §4.8)', () => {
		const legacy = { ...current(), partitions: { [ids()]: { name: 'default' } } } as JsonObject
		const changes = [
			{ op: 'enable_module', module: 'ui' },
			{ op: 'disable_module', module: 'ui' },
			{ op: 'update', personalTokenElevatedPermissions: 'deny' },
			{ op: 'replace', settings: legacy },
		] as const
		for (const change of changes) {
			const written = applySettingsChange(legacy, change).settings
			expect(Object.keys(written), change.op).not.toContain('partitions')
			expect(workspaceSettingsWarnings(written), change.op).toEqual([])
		}
		// 拿掉的是寫入的結果，讀到的設定不變。
		expect(Object.keys(legacy)).toContain('partitions')
	})

	it('updates sections field by field and refuses a result that is not valid, naming each problem', () => {
		const roleId = ids()
		const updated = applySettingsChange(current(), { op: 'update', branches: { defaultTarget: 'develop', changeSetTargets: ['develop', 'release/*'] }, approvals: { rules: { api: [{ kind: 'role', roleId, count: 1 }] } }, personalTokenElevatedPermissions: 'deny' }).settings
		expect(updated.branches).toEqual({ longLived: ['main'], changeSetTargets: ['develop', 'release/*'], branchMerges: [], defaultTarget: 'develop', archive: 'main' })
		expect(updated.approvals).toEqual({ allowSelfApproval: true, distinctApprovers: false, rules: { api: [{ kind: 'role', roleId, count: 1 }] } })
		expect(updated.personalTokenElevatedPermissions).toBe('deny')
		let refused: unknown
		try { applySettingsChange(current(), { op: 'update', branches: { defaultTarget: 'a b' }, modules: ['ui', 'ui'] }) }
		catch (error) { refused = error }
		expect(refused).toBeInstanceOf(WorkspaceSettingsError)
		expect((refused as WorkspaceSettingsError).code).toBe('workspace.invalid_settings')
		expect((refused as WorkspaceSettingsError).diagnostics.map(item => item.path)).toEqual(['/branches/defaultTarget', '/modules/1'])
		expect(() => applySettingsChange(current(), { op: 'update' })).toThrow(expect.objectContaining({ code: 'workspace.invalid_change' }))
		expect(() => applySettingsChange(current(), { op: 'nope' } as never)).toThrow(expect.objectContaining({ code: 'workspace.invalid_change' }))
	})
})
