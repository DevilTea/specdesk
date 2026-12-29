import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import { generateUuidV7 } from '../src/domain/uuid-v7'
import { FileNativePersistence, resourceJsonBytes } from '../src/persistence/file-native'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import { applySemanticBatch, type SemanticBatchInput } from '../src/platform/semantic/batch'
import { BRANCH_MERGE_ERROR_HTTP_STATUS, BranchMergeError, BranchMergeStore } from '../src/platform/change-sets/branch-merges'
import { MergeError } from '../src/platform/change-sets/merge'
import { ProjectService } from '../src/platform/projects/service'
import { bindDecision, knownContradictionsIn, waiverEvaluator } from '../src/platform/handoff/waivers'
import type { DecisionBinding } from '../src/platform/reviews/decision-binding'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../src/product/workspace-schema'
import type { BranchMergeService } from '../src/server/projects/branch-merges'
import { createProjectGitLock } from '../src/server/projects/git-lock'
import { TEST_DATABASE_KINDS } from './support/database'
import type { BareRepository } from './support/g0'
import { indexOf, write } from './support/expressions'
import { git, makeDirectoryOutsideGit } from './support/git'
import { deferred } from './support/storage-project'
import { stopGitWhen } from './support/stopped-git'
import { CLI, GIT_HEAVY_MS, RELEASE, setModules, renameNote, editNote, editJson, pushTo, remoteHead, parentsOf, installHook, type Opened, type Harness, useBranchMergesSuite } from './support/branch-merges-suite'

// 分支合併的合併前限制、不會 merge 兩次、non-fast-forward 的重試、fetch 失敗和結果不明。

// 第二個不衝突的資源（tests/support/test-resource.ts）：第 0 階段的產品只有 manifest 一個資源。
vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))

describe.each(TEST_DATABASE_KINDS)('branch merges on %s', (kind) => {
	const { state, refusal, quietly, harness, changeOn, auditOf } = useBranchMergesSuite(kind)
	let projects: ProjectService
	let branchStore: BranchMergeStore
	beforeAll(() => {
		({ projects, branchStore } = state())
	})

	// P1-04（22 §3「分支合併」那一欄、D110、D58）：分支合併的結果也要通過衍生索引的驗證。目的分支上有人直接 push 了指向不存在目標的
	// Scenario：分支合併被擋；修正成指向已軟刪除的 Feature 之後照常 merge，回應帶警告。
	it('blocks a branch merge whose result references a missing target, and only warns about a soft-deleted one (P1-04; 22 §3, D110, D58)', async () => {
		const h = await harness()
		const scenarioId = generateUuidV7()
		const featureId = generateUuidV7()
		const missing = generateUuidV7()
		const scenario = (target: string) => resourceJsonBytes({ id: scenarioId, title: '送出', given: [], when: [{ text: [{ text: '送出' }] }], then: [{ text: [{ text: '看到結果' }] }], demonstrates: [target] })
		pushTo(h.remote, 'main', (workTree) => {
			mkdirSync(join(workTree, '.specdesk/semantic/scenarios'), { recursive: true })
			mkdirSync(join(workTree, '.specdesk/semantic/features'), { recursive: true })
			writeFileSync(join(workTree, `.specdesk/semantic/scenarios/${scenarioId}.json`), scenario(missing))
			writeFileSync(join(workTree, `.specdesk/semantic/features/${featureId}.json`), resourceJsonBytes({ id: featureId, deleted: true, title: '舊的', summary: '已刪除', rank: 'a0' }))
		}, 'a dangling reference pushed outside specdesk')
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const before = remoteHead(h.remote, 'main')
		const refused = await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)) as BranchMergeError
		expect(refused.code).toBe('branch_merge.restrictions')
		expect(refused.diagnostics).toEqual([
			expect.objectContaining({ code: 'branch_merge.invalid_result', path: '/' }),
			expect.objectContaining({ code: 'validation.target_missing', level: 'error', file: `semantic/scenarios/${scenarioId}.json`, target: missing }),
		])
		expect(remoteHead(h.remote, 'main')).toBe(before)
		pushTo(h.remote, 'main', workTree => writeFileSync(join(workTree, `.specdesk/semantic/scenarios/${scenarioId}.json`), scenario(featureId)), 'point it at a deleted Feature')
		const merged = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(merged).toMatchObject({ kind: 'merged', recovered: false, warnings: [{ code: 'validation.target_deleted', level: 'warning', target: featureId }] })
	}, GIT_HEAVY_MS)

	// P1-04（21 §4〔推得：D58、D252〕）：資源一律軟刪除；有人直接在來源分支 push 刪掉整個 Feature 檔（外部 commit，D180），開出的
	// 合併變更集核准之後，merge 照樣被擋：目的分支上的 Feature 在 merge 結果裡整個不見了。
	it('blocks merging a merge change set whose external commit deleted a Feature file outright (P1-04; 21 §4)', async () => {
		const h = await harness()
		const featureId = generateUuidV7()
		const file = `.specdesk/semantic/features/${featureId}.json`
		pushTo(h.remote, 'main', (workTree) => {
			mkdirSync(join(workTree, '.specdesk/semantic/features'), { recursive: true })
			writeFileSync(join(workTree, file), resourceJsonBytes({ id: featureId, title: '表單', summary: '送出表單', rank: 'a0' }))
		}, 'a Feature on main')
		git(h.remote.workTree, 'fetch', '-q', 'origin')
		git(h.remote.workTree, 'push', '-q', '--force', 'origin', `origin/main:refs/heads/${RELEASE}`)
		const external = pushTo(h.remote, RELEASE, workTree => rmSync(join(workTree, file)), 'delete the Feature file outside specdesk')
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		expect(opened.externalCommits).toEqual([{ commit: external, paths: [file] }])
		const role = (await projects.listRoles(h.projectId, CLI)).find(item => item.id === h.settingsRole)!
		await projects.updateRole(h.projectId, h.settingsRole, { permissions: [...role.permissions, 'semantic.write', 'semantic.approve'] }, CLI)
		await h.approvals.approve(h.projectId, opened.changeSet.id, { writeSequence: opened.changeSet.writeSequence, targetGeneration: opened.changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		const before = remoteHead(h.remote, 'main')
		const blocked = await refusal(h.merges.merge(h.projectId, opened.changeSet.id, h.admin)) as MergeError
		expect(blocked.diagnostics).toEqual([
			expect.objectContaining({ code: 'merge.invalid_result' }),
			expect.objectContaining({ code: 'validation.resource_vanished', level: 'error', node: featureId, file: `semantic/features/${featureId}.json` }),
		])
		expect(remoteHead(h.remote, 'main')).toBe(before)
	}, GIT_HEAVY_MS)

	/** 讓「專案設定」職責也能寫和核准語意節點（changeOn 用它核准）。 */
	async function allowSemantic(h: Harness): Promise<void> {
		const role = (await projects.listRoles(h.projectId, CLI)).find(item => item.id === h.settingsRole)!
		await projects.updateRole(h.projectId, h.settingsRole, { permissions: [...role.permissions, 'semantic.write', 'semantic.approve'] }, CLI)
	}

	/** 在 `branch` 上透過變更集寫一批語意節點（核准、merge）。 */
	async function semanticOn(h: Harness, branch: string, batch: (engine: FileNativePersistence) => Promise<SemanticBatchInput>): Promise<void> {
		// 直接 push 的內容要先 fetch 進來，變更集才看得到。
		await h.fetcher.fetchNow(h.projectId)
		await changeOn(h, branch, async (engine) => { await applySemanticBatch(engine, await batch(engine)) })
	}

	// P1-04：錯誤只在來源分支那一邊才看得到。main 上有人直接刪掉 Rule 檔；release 上（透過服務，那時 Rule 還在）新增指向那條
	// Rule 的 Scenario。兩邊各自都通過驗證，合起來的結果裡 Scenario 指向不存在的 Rule，分支合併被擋。
	it('blocks a branch merge whose result is broken only by combining both sides: a reference added on the source to a Rule deleted on the target (P1-04)', async () => {
		const h = await harness()
		await allowSemantic(h)
		const featureId = generateUuidV7()
		const ruleId = generateUuidV7()
		const file = `.specdesk/semantic/rules/${ruleId}.json`
		pushTo(h.remote, 'main', (workTree) => {
			mkdirSync(join(workTree, '.specdesk/semantic/features'), { recursive: true })
			mkdirSync(join(workTree, '.specdesk/semantic/rules'), { recursive: true })
			writeFileSync(join(workTree, `.specdesk/semantic/features/${featureId}.json`), resourceJsonBytes({ id: featureId, title: '表單', summary: '送出表單', rank: 'a0' }))
			writeFileSync(join(workTree, file), resourceJsonBytes({ id: ruleId, parent: featureId, rank: 'a2', statement: [{ text: '標題必填' }] }))
		}, 'a Feature and its Rule on main')
		git(h.remote.workTree, 'fetch', '-q', 'origin')
		git(h.remote.workTree, 'push', '-q', '--force', 'origin', `origin/main:refs/heads/${RELEASE}`)
		pushTo(h.remote, 'main', workTree => rmSync(join(workTree, file)), 'delete the Rule on main outside specdesk')
		await semanticOn(h, RELEASE, async () => ({ operations: [{ op: 'create', kind: 'scenario', data: { title: '送出', when: [{ text: [{ text: '送出' }] }], then: [{ text: [{ text: '看到結果' }] }], demonstrates: [ruleId] } }] }))
		const before = remoteHead(h.remote, 'main')
		const refused = await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)) as BranchMergeError
		expect(refused.diagnostics).toEqual([
			expect.objectContaining({ code: 'branch_merge.invalid_result' }),
			expect.objectContaining({ code: 'validation.target_missing', level: 'error', target: ruleId }),
		])
		expect(remoteHead(h.remote, 'main')).toBe(before)
	}, GIT_HEAVY_MS)

	// C 級（21 §4、22 §3「分支合併」那一欄〔共識：D472〕）：兩邊各自沒有矛盾，合起來才有：release 上（透過服務）新增示範決策表的 Scenario，
	// main 上有人直接 push 改了表的輸出。分支合併的結果有目的分支沒有的已知矛盾，被擋（`branch_merge.new_contradiction`，後面列出那一筆）；
	// 目的分支上也有了同樣的 Scenario（同樣的診斷碼、節點和位置）之後不算新的，照常 merge。
	it('blocks a branch merge with a known contradiction the target does not have, and not once the target has the same one (C, 21 §4, 22 §3, D472)', async () => {
		// 豁免查詢拿到的 `contains`（D394、D482 (4)）：答的是目的分支或來源分支的歷史裡有沒有那個 commit。
		const asked: { changeSetId: string | null; anchorIds: readonly string[]; contains: (mergedCommit: string) => Promise<boolean> }[] = []
		const h = await harness({ branchMerges: { contradictionWaivers: async (_projectId, changeSetId, anchorIds, contains) => {
			asked.push({ changeSetId, anchorIds, contains })
			return []
		} } })
		await allowSemantic(h)
		const table = { key: 'access', inputs: ['role'], outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }], hitPolicy: 'unique', rules: [{ key: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }, { key: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } }] }
		let made: Readonly<Record<string, string>> = {}
		const batchOn = async (input: SemanticBatchInput) => {
			await h.fetcher.fetchNow(h.projectId)
			await changeOn(h, RELEASE, async (engine) => { made = { ...made, ...(await applySemanticBatch(engine, input)).aliases } })
		}
		await batchOn({ operations: [
			{ op: 'create', kind: 'noun', data: { key: 'role', title: '角色', definition: '使用者的角色。', type: { type: 'enum', values: ['admin', 'guest'] } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門禁', summary: '誰能開門。' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '管理員可以開門，訪客不行。', decisionTable: table } },
		] })
		// main 也有這張表（同一個 commit）。
		git(h.remote.workTree, 'fetch', '-q', 'origin')
		git(h.remote.workTree, 'push', '-q', '--force', 'origin', `origin/${RELEASE}:refs/heads/main`)
		await batchOn({ operations: [{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '管理員開門', when: ['刷卡'], then: ['門打開'], demonstrates: [made['tmp:r']!], examples: { inputs: ['role'], expects: ['access.allowed'], rows: [{ title: '管理員', source: 'requirement', values: { role: 'admin' }, expect: { 'access.allowed': 'yes' } }] } } }] })
		const scenario = made['tmp:s']!
		const scenarioFile = `semantic/scenarios/${scenario}.json`
		pushTo(h.remote, 'main', workTree => editJson(workTree, `semantic/rules/${made['tmp:r']}.json`, (rule) => {
			// enum 的值存 ID：管理員那一列改成訪客那一列的值（no）。
			const stored = rule.decisionTable as { rules: { key: string; then: Record<string, unknown> }[] }
			const no = stored.rules.find(item => item.key === 'guest')!.then
			return { ...rule, decisionTable: { ...stored, rules: stored.rules.map(item => item.key === 'admin' ? { ...item, then: no } : item) } }
		}), 'admins may not open the door any more, outside specdesk')
		await h.fetcher.fetchNow(h.projectId)
		const before = remoteHead(h.remote, 'main')
		const refused = await refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)) as BranchMergeError
		expect(refused.code).toBe('branch_merge.restrictions')
		expect(refused.diagnostics.map(item => [item.code, (item as { node?: string }).node ?? null])).toEqual([['branch_merge.new_contradiction', null], ['example.mismatch', scenario]])
		expect(remoteHead(h.remote, 'main')).toBe(before)
		expect(asked.map(item => [item.changeSetId, item.anchorIds])).toEqual([[null, [scenario]]])
		const developTip = pushTo(h.remote, 'develop', () => {}, 'only on develop')
		await h.fetcher.fetchNow(h.projectId)
		const { contains } = asked[0]!
		expect(await contains(before)).toBe(true)
		expect(await contains(remoteHead(h.remote, RELEASE))).toBe(true)
		expect(await contains(developTip)).toBe(false)
		// main 上也有了同樣的 Scenario：不是這次新造成的。
		const content = git(h.remote.workTree, 'show', `origin/${RELEASE}:.specdesk/${scenarioFile}`)
		pushTo(h.remote, 'main', (workTree) => {
			mkdirSync(join(workTree, '.specdesk/semantic/scenarios'), { recursive: true })
			writeFileSync(join(workTree, '.specdesk', scenarioFile), content)
		}, 'the same Scenario on main, outside specdesk')
		await h.fetcher.fetchNow(h.projectId)
		expect(await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).toMatchObject({ kind: 'merged' })
	}, GIT_HEAVY_MS)

	// 合併變更集（22 §3 第三欄〔共識：D472〕）：外部 commit 在來源分支帶進目的分支沒有的已知矛盾，分支合併開出合併變更集；核准之後 merge 被擋
	// （`merge.new_contradiction`）。豁免查詢拿到的 `contains` 也看來源分支：合併變更集的 head 重放到目的分支上，歷史裡沒有來源分支（D394、D482 (4)）。
	it('blocks merging a merge change set that brings a known contradiction, and asks about waivers against the source branch too (C, 22 §3, D472, D482)', async () => {
		const asked: { changeSetId: string | null; anchorIds: readonly string[]; contains: (mergedCommit: string) => Promise<boolean> }[] = []
		let waivers: readonly DecisionBinding[] = []
		const h = await harness({ merge: { contradictionWaivers: async (_projectId, changeSetId, anchorIds, contains) => {
			asked.push({ changeSetId, anchorIds, contains })
			return waivers
		} } })
		await allowSemantic(h)
		const engineHome = await makeDirectoryOutsideGit('specdesk-merge-change-set-contradiction-')
		const table = { key: 'access', inputs: ['role'], outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }], hitPolicy: 'unique', rules: [{ key: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } }, { key: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } }] }
		git(h.remote.workTree, 'fetch', '-q', 'origin')
		git(h.remote.workTree, 'checkout', '-q', '-B', 'local-contradiction', `origin/${RELEASE}`)
		const engine = new FileNativePersistence({ worktreeRoot: h.remote.workTree, dataDirectory: engineHome, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY, collections: PRODUCT_RESOURCE_COLLECTIONS })
		const written = await write(engine, [
			{ op: 'create', kind: 'noun', data: { key: 'role', title: '角色', definition: '使用者的角色。', type: { type: 'enum', values: ['admin', 'guest'] } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門禁', summary: '誰能開門。' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '管理員可以開門，訪客不行。', decisionTable: table } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '訪客開門', when: ['刷卡'], then: ['門打開'], demonstrates: ['tmp:r'], examples: { inputs: ['role'], expects: ['access.allowed'], rows: [{ title: '訪客', source: 'requirement', values: { role: 'guest' }, expect: { 'access.allowed': 'yes' } }] } } },
		])
		const scenario = written.aliases['tmp:s']!
		// 豁免這筆不符的 Decision（綁在外部 commit 的內容上；merge 結果的內容相同，digest 相同）。
		const index = await indexOf(engine)
		const diagnostics = await validateDerivedIndex(index)
		const mismatch = diagnostics.find(item => item.code === 'example.mismatch' && item.node === scenario)!
		const bound = bindDecision(waiverEvaluator(index, PRODUCT_IMPACT_POLICY), knownContradictionsIn(diagnostics), { node: scenario, kind: 'scenario' }, { kind: 'waive', finding: { code: mismatch.code, node: scenario, path: mismatch.path } })
		if (!bound.ok) throw new Error(bound.message)
		await rm(engineHome, { recursive: true, force: true })
		git(h.remote.workTree, 'add', '-A')
		git(h.remote.workTree, 'commit', '-q', '-m', 'a contradiction on release outside specdesk')
		const external = git(h.remote.workTree, 'rev-parse', 'HEAD').trim()
		git(h.remote.workTree, 'push', '-q', 'origin', `HEAD:refs/heads/${RELEASE}`)
		await h.fetcher.fetchNow(h.projectId)
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		expect(opened.externalCommits.map(item => item.commit)).toEqual([external])
		await h.approvals.approve(h.projectId, opened.changeSet.id, { writeSequence: opened.changeSet.writeSequence, targetGeneration: opened.changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		const before = remoteHead(h.remote, 'main')
		const blocked = await refusal(h.merges.merge(h.projectId, opened.changeSet.id, h.admin)) as MergeError
		expect(blocked.diagnostics.map(item => [item.code, (item as { node?: string }).node ?? null])).toEqual([['merge.new_contradiction', null], ['example.mismatch', scenario]])
		expect(remoteHead(h.remote, 'main')).toBe(before)
		expect(asked.map(item => [item.changeSetId, item.anchorIds])).toEqual([[opened.changeSet.id, [scenario]]])
		const developTip = pushTo(h.remote, 'develop', () => {}, 'only on develop')
		await h.fetcher.fetchNow(h.projectId)
		const { contains } = asked[0]!
		expect(await contains(before)).toBe(true)
		expect(await contains(external)).toBe(true)
		expect(await contains(developTip)).toBe(false)
		// 豁免涵蓋這筆矛盾時 merge 通過。
		waivers = [bound.binding]
		await h.merges.merge(h.projectId, opened.changeSet.id, h.admin)
		expect(remoteHead(h.remote, 'main')).not.toBe(before)
	}, GIT_HEAVY_MS)

	// F-01 驗收 (6)（21 §4〔共識：D321〕）：每條 Rule 是自己的檔案；有人直接在來源分支 push 刪掉一條 Rule 的檔案（外部 commit），
	// 開出的合併變更集核准之後 merge 照樣被擋：目的分支上的 Rule 在 merge 結果裡整個不見了。Feature 檔本身還在。
	it('blocks merging a merge change set whose external commit deleted a Rule file outright (F-01 acceptance 6; 21 §4, D321)', async () => {
		const h = await harness()
		const featureId = generateUuidV7()
		const ruleId = generateUuidV7()
		const file = `.specdesk/semantic/rules/${ruleId}.json`
		pushTo(h.remote, 'main', (workTree) => {
			mkdirSync(join(workTree, '.specdesk/semantic/features'), { recursive: true })
			mkdirSync(join(workTree, '.specdesk/semantic/rules'), { recursive: true })
			writeFileSync(join(workTree, `.specdesk/semantic/features/${featureId}.json`), resourceJsonBytes({ id: featureId, title: '表單', summary: '送出表單', rank: 'a0' }))
			writeFileSync(join(workTree, file), resourceJsonBytes({ id: ruleId, parent: featureId, rank: 'a2', statement: [{ text: '標題必填' }] }))
		}, 'a Feature and its Rule on main')
		git(h.remote.workTree, 'fetch', '-q', 'origin')
		git(h.remote.workTree, 'push', '-q', '--force', 'origin', `origin/main:refs/heads/${RELEASE}`)
		const external = pushTo(h.remote, RELEASE, workTree => rmSync(join(workTree, file)), 'delete the Rule file outside specdesk')
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Opened
		expect(opened.externalCommits).toEqual([{ commit: external, paths: [file] }])
		await allowSemantic(h)
		await h.approvals.approve(h.projectId, opened.changeSet.id, { writeSequence: opened.changeSet.writeSequence, targetGeneration: opened.changeSet.targetGeneration, roleIds: [h.settingsRole] }, h.admin)
		const before = remoteHead(h.remote, 'main')
		const blocked = await refusal(h.merges.merge(h.projectId, opened.changeSet.id, h.admin)) as MergeError
		expect(blocked.diagnostics).toEqual([
			expect.objectContaining({ code: 'merge.invalid_result' }),
			expect.objectContaining({ code: 'validation.resource_vanished', level: 'error', node: ruleId, file: `semantic/rules/${ruleId}.json` }),
		])
		expect(remoteHead(h.remote, 'main')).toBe(before)
	}, GIT_HEAVY_MS)

	it('refuses to merge a merge change set whose source the target already contains (nothing left to merge)', async () => {
		const h = await harness()
		const external = pushTo(h.remote, RELEASE, workTree => editNote(workTree, 'Pushed'))
		const opened = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Extract<Awaited<ReturnType<BranchMergeService['merge']>>, { kind: 'change_set' }>
		// 有人繞過服務把 release 直接 merge 進 main（fast-forward）。
		git(h.remote.workTree, 'push', '-q', 'origin', `${external}:refs/heads/main`)
		await h.approvals.approve(h.projectId, opened.changeSet.id, { writeSequence: 0, targetGeneration: 0, roleIds: [h.settingsRole] }, h.admin)
		const refused = await refusal(h.merges.merge(h.projectId, opened.changeSet.id, h.admin)) as MergeError
		expect(refused.diagnostics.map(item => item.code)).toContain('merge.source_merged')
		expect(remoteHead(h.remote, 'main')).toBe(external)
	}, GIT_HEAVY_MS)

	it('never merges twice: a crash before the push re-pushes the same commit once; a crash after the push is settled by the next fetch and on startup (23 §5.1, D183)', async () => {
		const crash = { before: true, after: false }
		const h = await harness({ branchMerges: {
			afterRecordPending: async () => { if (crash.before) throw new Error('crash before the push') },
			afterPush: async () => { if (crash.after) throw new Error('crash after the push') },
		} })
		const hook = await installHook(h.remote, { branch: 'main' })
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const before = remoteHead(h.remote, 'main')
		await expect(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).rejects.toThrow('crash before the push')
		const [pending] = await branchStore.pending(h.projectId)
		expect(pending).toMatchObject({ sourceBranch: RELEASE, targetBranch: 'main', baseCommit: before })
		expect(remoteHead(h.remote, 'main')).toBe(before)
		// fetch 之後目的分支還是 base：結果不明，紀錄留著。
		await h.fetcher.fetchNow(h.projectId)
		expect(await branchStore.pending(h.projectId)).toHaveLength(1)
		crash.before = false
		const again = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)
		expect(again).toMatchObject({ kind: 'merged', commit: pending!.mergeCommit, recovered: true })
		expect(hook.attempts()).toBe(1)
		// push 之後崩潰：遠端已經有 merge commit；下一次 fetch 照祖先關係記成已 merge，再按也不會有第二個 merge commit。
		crash.after = true
		await changeOn(h, RELEASE, engine => renameNote(engine, 'After'))
		await expect(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).rejects.toThrow('crash after the push')
		const landed = remoteHead(h.remote, 'main')
		const [unsettled] = await branchStore.pending(h.projectId)
		expect(unsettled?.mergeCommit).toBe(landed)
		// 服務重新啟動：有結果不明的紀錄的專案先 fetch，fetch 之後確定。
		const restarted = h.makeBranches()
		h.holder.branches = restarted
		await restarted.recoverOnStartup()
		expect(await branchStore.pending(h.projectId)).toEqual([])
		expect(await branchStore.get(h.projectId, unsettled!.id)).toMatchObject({ state: 'merged' })
		expect(await refusal(restarted.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin))).toMatchObject({ code: 'branch_merge.up_to_date' })
		expect(hook.attempts()).toBe(2)
		const merges = git(h.remote.path, 'log', '--format=%H', '--merges', `${before}..main`).trim().split('\n')
		expect(merges).toHaveLength(2)
	}, GIT_HEAVY_MS)

	it('retries a non-fast-forward push over the new target, and does not retry a push refused by branch protection (D183, D24)', async () => {
		let moved: string | undefined
		const ref: { remote?: BareRepository } = {}
		const h = await harness({ branchMerges: { beforePush: async (attempt) => {
			if (attempt === 1 && moved === undefined && ref.remote) moved = pushTo(ref.remote, 'main', workTree => writeFileSync(join(workTree, 'code.txt'), 'c\n'), 'code PR')
		} } })
		ref.remote = h.remote
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const result = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Extract<Awaited<ReturnType<BranchMergeService['merge']>>, { kind: 'merged' }>
		expect(parentsOf(h.remote, result.commit)[0]).toBe(moved)
		const cleared = (await auditOf(h.projectId)).filter(event => event.action === 'branch_merge.pending_cleared')
		expect(cleared).toHaveLength(1)
		// 分支保護：遠端明確拒絕、分支沒有動，不重試。
		await changeOn(h, RELEASE, engine => renameNote(engine, 'Protected'))
		const hook = await installHook(h.remote, { branch: 'main', reject: 'GH006: Protected branch update failed for refs/heads/main.' })
		const before = remoteHead(h.remote, 'main')
		const refused = await quietly(() => refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)))
		expect(refused).toMatchObject({ code: 'branch_merge.push_rejected' })
		expect(hook.attempts()).toBe(1)
		expect(remoteHead(h.remote, 'main')).toBe(before)
		expect(await branchStore.pending(h.projectId)).toEqual([])
		expect((await auditOf(h.projectId)).filter(event => event.action === 'branch_merge.refused').at(-1)).toMatchObject({ details: { reason: 'push_rejected' } })
	}, GIT_HEAVY_MS)

	/** 專案的 fetch 健康紀錄（`project.fetch_failing`／`project.fetch_recovered`，22 §4〔推得：D202〕），由舊到新。 */
	async function fetchHealth(projectId: string) {
		return (await auditOf(projectId)).filter(event => event.action.startsWith('project.fetch_')).map(event => [event.action, event.details])
	}

	it('stops a branch merge whose fetch fails for a reason other than the credentials: nothing is recorded or refused and the project keeps its credentials (〔推得：D244〕, D205, D202)', async () => {
		const h = await harness({ http: true })
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const before = remoteHead(h.remote, 'main')
		const events = (await auditOf(h.projectId)).filter(event => event.action.startsWith('branch_merge.')).length
		// 遠端暫時連不上（HTTP 503）：暫時性的網路錯誤（D202）。人重試一次，還是失敗。
		h.http!.setUnavailable(true)
		for (let round = 0; round < 2; round++) {
			const refused = await quietly(() => refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)))
			expect(refused).toMatchObject({ code: 'branch_merge.fetch_failed', failure: 'network' })
			expect(refused.message).toContain('nothing was merged')
			expect(refused.message).not.toMatch(/unable to access|503|127\.0\.0\.1/u)
		}
		expect(BRANCH_MERGE_ERROR_HTTP_STATUS['branch_merge.fetch_failed']).toBe(502)
		expect(await branchStore.pending(h.projectId)).toEqual([])
		expect((await auditOf(h.projectId)).filter(event => event.action.startsWith('branch_merge.'))).toHaveLength(events)
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		expect(await fetchHealth(h.projectId)).toEqual([['project.fetch_failing', { failure: 'network' }]])
		expect(remoteHead(h.remote, 'main')).toBe(before)
		h.http!.setUnavailable(false)
		expect(await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).toMatchObject({ kind: 'merged' })
	}, GIT_HEAVY_MS)

	it('keeps an unknown branch merge when git is stopped while it is being settled, and answers branch_merge.result_unknown when a lock is held too long (D183, D244)', async () => {
		const crash = { before: true }
		const h = await harness({ branchMerges: { afterRecordPending: async () => { if (crash.before) throw new Error('crash before the push') } } })
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		await expect(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).rejects.toThrow('crash before the push')
		crash.before = false
		const [pending] = await branchStore.pending(h.projectId)
		const kept = async () => expect((await branchStore.pending(h.projectId)).map(item => item.id)).toEqual([pending!.id])
		const again = (branches = h.branches) => quietly(() => refusal(branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)))
		// 目的分支還是 base；讀它的 git 被砍掉，不能當成「分支不見了」。
		const tip = await stopGitWhen('refs/remotes/origin/main^{commit}')
		try {
			await quietly(() => h.branches.afterFetch(h.projectId))
			expect(tip.hits()).toBeGreaterThan(0)
			await kept()
			expect(await again()).toMatchObject({ code: 'branch_merge.result_unknown', recordedSourceCommit: pending!.sourceCommit })
			await kept()
		}
		finally { await tip.restore() }
		const gitLock = createProjectGitLock({ waitMs: 200 })
		const release = deferred()
		const held = gitLock.exclusive(h.projectId, () => release.promise)
		expect(await again(h.makeBranches({ gitLock }))).toMatchObject({ code: 'branch_merge.result_unknown', recordedSourceCommit: pending!.sourceCommit })
		release.resolve()
		await held
		await kept()
		// 已經停下來之後才按（服務關閉中、封存中）。
		h.merges.stopMerges(h.projectId)
		expect(await again()).toMatchObject({ code: 'branch_merge.result_unknown', recordedSourceCommit: pending!.sourceCommit })
		// 別的來源和目的沒有結果不明的：照舊說停下來了。
		expect(await quietly(() => refusal(h.branches.merge(h.projectId, { source: 'main', target: RELEASE }, h.admin)))).toMatchObject({ code: 'branch_merge.stopped' })
		h.merges.resumeMerges(h.projectId)
		await kept()
		// 已經落地；比對祖先的 git 被砍掉，不能當成「不在目的分支上」。
		git(h.clone, 'push', '-q', h.remote.path, `${pending!.mergeCommit}:refs/heads/main`)
		const ancestor = await stopGitWhen(`--is-ancestor ${pending!.mergeCommit}`)
		try {
			await quietly(() => h.fetcher.fetchNow(h.projectId))
			expect(ancestor.hits()).toBeGreaterThan(0)
			await kept()
		}
		finally { await ancestor.restore() }
		await h.fetcher.fetchNow(h.projectId)
		expect(await branchStore.get(h.projectId, pending!.id)).toMatchObject({ state: 'merged' })
	}, GIT_HEAVY_MS)

	it('keeps an unknown branch merge and answers branch_merge.result_unknown when the fetch before merging again fails, also in the round after a non-fast-forward push (〔推得：D244〕, D183)', async () => {
		const crash = { before: true }
		const ref: { h?: Harness; moved?: string; armed: boolean; moveOnPush: boolean } = { armed: false, moveOnPush: false }
		const h = await harness({
			http: true,
			onFetchNow: () => {
				if (ref.armed) ref.h!.http!.setUnavailable(true)
			},
			branchMerges: {
				afterRecordPending: async () => { if (crash.before) throw new Error('crash before the push') },
				beforePush: async (attempt) => {
					// 第一次 push 之前有人推了別的 commit：non-fast-forward，紀錄留著，從 fetch 再做一次；第二輪的 fetch 連不上。
					if (!ref.moveOnPush || attempt !== 1) return
					ref.moveOnPush = false
					ref.moved = pushTo(ref.h!.remote, 'main', workTree => writeFileSync(join(workTree, 'code.txt'), 'c\n'), 'code PR')
					ref.armed = true
				},
			},
		})
		ref.h = h
		await changeOn(h, RELEASE, engine => setModules(engine, ['ui']))
		const before = remoteHead(h.remote, 'main')
		// 記下 commit 之後、push 之前中斷：結果不明（目的分支還是 base）。
		await expect(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).rejects.toThrow('crash before the push')
		crash.before = false
		const [pending] = await branchStore.pending(h.projectId)
		expect(pending).toMatchObject({ sourceBranch: RELEASE, targetBranch: 'main', baseCommit: before })
		h.http!.setUnavailable(true)
		const unknown = await quietly(() => refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)))
		expect(unknown).toMatchObject({ code: 'branch_merge.result_unknown', failure: 'network', recordedSourceCommit: pending!.sourceCommit })
		expect(unknown.message).not.toContain('nothing was merged')
		// 只有同一組來源和目的的紀錄算數：同一個目的分支、別的來源，這次請求確實沒有 merge 任何東西，照樣回應 fetch_failed。
		expect(await quietly(() => refusal(h.branches.merge(h.projectId, { source: 'develop', target: 'main' }, h.admin)))).toMatchObject({ code: 'branch_merge.fetch_failed', failure: 'network' })
		expect((await branchStore.pending(h.projectId)).map(item => item.id)).toEqual([pending!.id])
		expect((await auditOf(h.projectId)).filter(event => event.action === 'branch_merge.refused')).toEqual([])
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		// 連線恢復：再按一次推同一個 commit。
		h.http!.setUnavailable(false)
		expect(await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)).toMatchObject({ kind: 'merged', commit: pending!.mergeCommit, recovered: true })
		// non-fast-forward 之後的第二輪 fetch 失敗：紀錄留著，回應結果不明。
		await changeOn(h, RELEASE, engine => renameNote(engine, 'Second'))
		ref.moveOnPush = true
		const second = await quietly(() => refusal(h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin)))
		ref.armed = false
		expect(second).toMatchObject({ code: 'branch_merge.result_unknown', failure: 'network' })
		const [kept] = await branchStore.pending(h.projectId)
		expect(kept).toBeDefined()
		expect(remoteHead(h.remote, 'main')).toBe(ref.moved)
		expect((await auditOf(h.projectId)).filter(event => event.action === 'branch_merge.refused')).toEqual([])
		expect((await projects.projectState(h.projectId))?.credentialsFailed).toBe(false)
		// 連線恢復、fetch：目的分支已經移到不含記下的 commit 的地方，確定沒有落地，紀錄清掉；再合併照常進行。
		h.http!.setUnavailable(false)
		await h.fetcher.fetchNow(h.projectId)
		expect(await branchStore.pending(h.projectId)).toEqual([])
		const merged = await h.branches.merge(h.projectId, { source: RELEASE, target: 'main' }, h.admin) as Extract<Awaited<ReturnType<BranchMergeService['merge']>>, { kind: 'merged' }>
		expect(parentsOf(h.remote, merged.commit)[0]).toBe(ref.moved)
	}, GIT_HEAVY_MS)
})
