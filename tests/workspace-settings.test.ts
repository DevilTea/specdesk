import { describe, expect, it } from 'vitest'

import { createUuidV7Generator, isUuidV7 } from '../src/domain/uuid-v7'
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
	type WorkspaceSettings,
} from '../src/platform/workspace/settings'

// 驗收依據（P0-15，docs/plan/phase-0.md：Workspace 設定、模組啟用和依賴、Partition）。欄位和預設值照 RFC 推導，不從實作反推：
// - 20 §2、§6、23 §2 第 1.6、4 點：Workspace 設定放分支政策（長期分支、merge 方向、預設目標分支、歸檔分支）、能否核准自己的
//   變更；repo 的預設分支是預設目標分支和歸檔分支的初始值；未初始化時允許的目標分支只有預設分支。
// - D23（預設允許核准自己的變更）、D124（核准規則：每個分類多個條件，「N 位有核准權限的人」或「某職責的 N 位」，職責用內部
//   ID 引用；預設每個分類 1 位，N 是 0 就不需要）、D143（主題、草圖預設 0）、D177（「不同的人」開關，預設關閉）、D130（分類 ID）。
// - D85：Workspace 設定可以禁止個人 token 帶不能授予 Agent token 的權限，預設允許。
// - D46、D82：核心和選配模組（UI、i18n、API、測試案例），初始化時只啟用核心；模組之間沒有硬性依賴，部分規則要兩個模組同時
//   啟用才適用。
// - D51、D57、D134：初始化時自動建立 `default` Partition；Partition 有內部 ID（UUIDv7，由工具配發，呼叫端不能指定），名稱可以
//   隨時修改。

const ids = createUuidV7Generator()
const initial = (defaultBranch = 'main') => initialWorkspaceSettings({ schemaVersion: 1, defaultBranch, generateId: ids })

function codes(input: unknown): readonly string[] {
	const result = validateWorkspaceSettings(input)
	return result.ok ? [] : result.diagnostics.map(item => `${item.code} ${item.path}`)
}

function with_(edit: (settings: Record<string, any>) => void): unknown { // eslint-disable-line @typescript-eslint/no-explicit-any
	const copy = structuredClone(initial()) as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
	edit(copy)
	return copy
}

describe('initial Workspace settings (20 §6 steps 1–3, D51, D82, D83)', () => {
	it('takes the repository default branch as the default target and archive branch and the only allowed target, enables only the core, and creates the default Partition', () => {
		const settings = initial('trunk')
		expect(validateWorkspaceSettings(settings)).toEqual({ ok: true, settings })
		expect(settings.branches).toEqual({ longLived: ['trunk'], changeSetTargets: ['trunk'], branchMerges: [], defaultTarget: 'trunk', archive: 'trunk' })
		expect(settings.approvals).toEqual({ allowSelfApproval: true, distinctApprovers: false, rules: {} })
		expect(settings.personalTokenElevatedPermissions).toBe('allow')
		expect(settings.modules).toEqual([])
		const partitions = Object.entries(settings.partitions)
		expect(partitions).toHaveLength(1)
		expect(isUuidV7(partitions[0]![0])).toBe(true)
		expect(partitions[0]![1]).toEqual({ name: 'default' })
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
		const partitionId = ids()
		expect(codes(with_((s) => { s.partitions = { [partitionId]: { name: 'default', designSystem: ids() } } }))).toEqual([`workspace.unknown_field /partitions/${partitionId}/designSystem`])
		expect(codes(with_((s) => { s.aprovals = s.approvals; delete s.approvals }))).toEqual(['workspace.unknown_field /aprovals', 'workspace.missing_field /approvals'])
	})

	it('needs every setting', () => {
		for (const key of ['schemaVersion', 'branches', 'approvals', 'personalTokenElevatedPermissions', 'modules', 'partitions'])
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
		expect(codes(with_((s) => { s.branches.longLived = ['main', 'release/*', 'specdesk/notes']; s.branches.changeSetTargets = ['release/*']; s.branches.defaultTarget = 'release/2.0'; s.branches.archive = 'specdesk/notes' }))).toEqual([])
	})

	it('takes as default target only a long-lived branch change sets may target, and as archive branch only a long-lived branch (P0-14, D83)', () => {
		expect(codes(with_((s) => { s.branches.defaultTarget = 'develop' }))).toEqual(['workspace.default_target_not_allowed /branches/defaultTarget'])
		expect(codes(with_((s) => { s.branches.longLived = ['main', 'develop']; s.branches.defaultTarget = 'develop' }))).toEqual(['workspace.default_target_not_allowed /branches/defaultTarget'])
		expect(codes(with_((s) => { s.branches.changeSetTargets = ['main', 'develop']; s.branches.defaultTarget = 'develop' }))).toEqual(['workspace.default_target_not_allowed /branches/defaultTarget'])
		expect(codes(with_((s) => { s.branches.longLived = ['main', '[a-z]*']; s.branches.changeSetTargets = ['dev*']; s.branches.defaultTarget = 'develop' }))).toEqual([])
		expect(codes(with_((s) => { s.branches.archive = 'notes' }))).toEqual(['workspace.archive_not_long_lived /branches/archive'])
		// 清單本身不合法時不另外報一致性的問題。
		expect(codes(with_((s) => { s.branches.longLived = ['two words'] }))).toEqual(['workspace.invalid_branch_pattern /branches/longLived/0'])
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

	it('keys Partitions by tool-assigned UUIDv7 IDs and checks their names (D51, D57, D134)', () => {
		expect(codes(with_((s) => { s.partitions = { 'not-an-id': { name: 'x' } } }))).toEqual(['workspace.invalid_partition_id /partitions/not-an-id'])
		expect(codes(with_((s) => { s.partitions = { '01936b3e-7d2a-4c4e-8f00-000000000001': { name: 'x' } } }))).toEqual(['workspace.invalid_partition_id /partitions/01936b3e-7d2a-4c4e-8f00-000000000001'])
		for (const name of ['', ' front', 'a\nb', 'x'.repeat(101), 3]) {
			const id = ids()
			expect(codes(with_((s) => { s.partitions = { [id]: { name } } })), JSON.stringify(name)).toEqual([`workspace.invalid_partition_name /partitions/${id}/name`])
		}
	})

	it('needs at least one Partition and unique names, compared after NFKC, collapsed spaces and case folding (D213)', () => {
		expect(codes(with_((s) => { s.partitions = {} }))).toEqual(['workspace.no_partition /partitions'])
		for (const [first, second] of [['前台', '前台'], ['Front', 'front'], ['ＡＢ', 'ab'], ['a  b', 'A b'], ['Straße', 'STRASSE']]) {
			const a = ids()
			const b = ids()
			expect(codes(with_((s) => { s.partitions = { [a]: { name: first }, [b]: { name: second } } })), `${first} / ${second}`).toEqual([`workspace.duplicate_partition_name /partitions/${b}/name`])
		}
		expect(codes(with_((s) => { s.partitions = { [ids()]: { name: '前台' }, [ids()]: { name: '後台' } } }))).toEqual([])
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
		const enabled = applySettingsChange(base, { op: 'enable_module', module: 'i18n' }, ids).settings
		const both = applySettingsChange(enabled as unknown as JsonObject, { op: 'enable_module', module: 'ui' }, ids).settings
		expect(both.modules).toEqual(['ui', 'i18n'])
		expect(applySettingsChange(both as unknown as JsonObject, { op: 'enable_module', module: 'ui' }, ids).settings.modules).toEqual(['ui', 'i18n'])
		const disabled = applySettingsChange(both as unknown as JsonObject, { op: 'disable_module', module: 'ui' }, ids).settings
		expect(disabled.modules).toEqual(['i18n'])
		// 停用模組只改設定（D82：資料保留）。
		expect(disabled.partitions).toEqual(base.partitions)
		expect(base.modules).toEqual([])
		expect(() => applySettingsChange(base, { op: 'enable_module', module: 'core' }, ids)).toThrow(expect.objectContaining({ code: 'workspace.invalid_change' }))
		expect(() => applySettingsChange(base, { op: 'enable_module', module: 'views' }, ids)).toThrow(expect.objectContaining({ code: 'workspace.invalid_change' }))
	})

	it('adds a Partition under an ID the tool assigns and renames one by its ID (D57, D134)', () => {
		const assigned = ids()
		const added = applySettingsChange(current(), { op: 'add_partition', name: '  後台 ' }, () => assigned)
		expect(added.partitionId).toBe(assigned)
		expect(added.settings.partitions[assigned]).toEqual({ name: '後台' })
		const renamed = applySettingsChange(added.settings as unknown as JsonObject, { op: 'rename_partition', partitionId: assigned, name: 'Admin' }, ids)
		expect(renamed.settings.partitions[assigned]).toEqual({ name: 'Admin' })
		expect(() => applySettingsChange(current(), { op: 'rename_partition', partitionId: ids(), name: 'x' }, ids)).toThrow(expect.objectContaining({ code: 'workspace.partition_not_found' }))
		expect(() => applySettingsChange(current(), { op: 'add_partition', name: '' }, ids)).toThrow(expect.objectContaining({ code: 'workspace.invalid_change' }))
	})

	it('replaces the whole settings but keeps schemaVersion and only existing Partition IDs', () => {
		const base = current()
		const next = { ...structuredClone(base), schemaVersion: 9, modules: ['api'] }
		expect(applySettingsChange(base, { op: 'replace', settings: next }, ids).settings).toMatchObject({ schemaVersion: 1, modules: ['api'] })
		const foreign = { ...structuredClone(base), partitions: { [ids()]: { name: 'mine' } } }
		expect(() => applySettingsChange(base, { op: 'replace', settings: foreign }, ids)).toThrow(expect.objectContaining({ code: 'workspace.invalid_change' }))
	})

	it('removes a Partition by its ID but never the last one, and a replacement follows the same rules (D213)', () => {
		const base = current()
		const [first] = Object.keys(base.partitions as object)
		expect(() => applySettingsChange(base, { op: 'remove_partition', partitionId: first }, ids)).toThrow(expect.objectContaining({ code: 'workspace.last_partition' }))
		expect(() => applySettingsChange(base, { op: 'remove_partition', partitionId: ids() }, ids)).toThrow(expect.objectContaining({ code: 'workspace.partition_not_found' }))
		const second = ids()
		const two = applySettingsChange(base, { op: 'add_partition', name: '後台' }, () => second).settings as unknown as JsonObject
		expect(applySettingsChange(two, { op: 'remove_partition', partitionId: first }, ids).settings.partitions).toEqual({ [second]: { name: '後台' } })
		expect(() => applySettingsChange(base, { op: 'add_partition', name: 'DEFAULT' }, ids)).toThrow(expect.objectContaining({ code: 'workspace.invalid_settings', diagnostics: [expect.objectContaining({ code: 'workspace.duplicate_partition_name' })] }))
		// replace：刪掉一個可以，全部刪掉不行，名稱重複也不行。
		expect(applySettingsChange(two, { op: 'replace', settings: { ...structuredClone(two), partitions: { [second]: { name: '後台' } } } }, ids).settings.partitions).toEqual({ [second]: { name: '後台' } })
		expect(() => applySettingsChange(two, { op: 'replace', settings: { ...structuredClone(two), partitions: {} } }, ids)).toThrow(expect.objectContaining({ diagnostics: [expect.objectContaining({ code: 'workspace.no_partition' })] }))
		expect(() => applySettingsChange(two, { op: 'replace', settings: { ...structuredClone(two), partitions: { [first!]: { name: 'x' }, [second]: { name: 'X' } } } }, ids)).toThrow(expect.objectContaining({ diagnostics: [expect.objectContaining({ code: 'workspace.duplicate_partition_name' })] }))
	})

	it('repairs settings with no Partition it can keep: the replacement\'s Partitions get IDs the tool assigns (D134)', () => {
		const broken = { schemaVersion: 1, i18n: { defaultLocale: 'en-US' }, viewports: {}, themes: {} } as JsonObject
		const assigned = ids()
		const fixed = applySettingsChange(broken, { op: 'replace', settings: { ...structuredClone(current()), partitions: { 'my-key': { name: 'default' } } } }, () => assigned)
		expect(fixed.assignedPartitionIds).toEqual({ 'my-key': assigned })
		expect(fixed.settings.partitions).toEqual({ [assigned]: { name: 'default' } })
		expect(validateWorkspaceSettings(fixed.settings).ok).toBe(true)
	})

	it('updates sections field by field and refuses a result that is not valid, naming each problem', () => {
		const roleId = ids()
		const updated = applySettingsChange(current(), { op: 'update', branches: { longLived: ['main', 'develop', 'release/*'], defaultTarget: 'develop', changeSetTargets: ['develop', 'release/*'] }, approvals: { rules: { api: [{ kind: 'role', roleId, count: 1 }] } }, personalTokenElevatedPermissions: 'deny' }, ids).settings
		expect(updated.branches).toEqual({ longLived: ['main', 'develop', 'release/*'], changeSetTargets: ['develop', 'release/*'], branchMerges: [], defaultTarget: 'develop', archive: 'main' })
		expect(updated.approvals).toEqual({ allowSelfApproval: true, distinctApprovers: false, rules: { api: [{ kind: 'role', roleId, count: 1 }] } })
		expect(updated.personalTokenElevatedPermissions).toBe('deny')
		let refused: unknown
		try { applySettingsChange(current(), { op: 'update', branches: { defaultTarget: 'a b' }, modules: ['ui', 'ui'] }, ids) }
		catch (error) { refused = error }
		expect(refused).toBeInstanceOf(WorkspaceSettingsError)
		expect((refused as WorkspaceSettingsError).code).toBe('workspace.invalid_settings')
		expect((refused as WorkspaceSettingsError).diagnostics.map(item => item.path)).toEqual(['/branches/defaultTarget', '/modules/1'])
		expect(() => applySettingsChange(current(), { op: 'update' }, ids)).toThrow(expect.objectContaining({ code: 'workspace.invalid_change' }))
		expect(() => applySettingsChange(current(), { op: 'nope' } as never, ids)).toThrow(expect.objectContaining({ code: 'workspace.invalid_change' }))
	})
})
