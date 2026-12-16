import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { buildDerivedIndex, clearDerivedIndexCache, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { clearSnapshotDigestCache, engineSnapshot, gitTreeSnapshot } from '../src/platform/derived-index/snapshot'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import { withGitSession } from '../src/platform/git/isolated-git'
import { computeImpact } from '../src/platform/impact/impact'
import { semanticDiff } from '../src/platform/impact/semantic-diff'
import { applySemanticBatch } from '../src/platform/semantic/batch'
import { createSemanticNode, deleteSemanticNode, readSemanticNode, updateSemanticNode, type SemanticInput } from '../src/platform/semantic/nodes'
import { SemanticValidationError } from '../src/platform/semantic/schema'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { commitAll, git } from './support/git'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { makeStorageProject, NOTES } from './support/storage-project'

// 驗收依據：RFC 11 §2「Feature 的主情境」〔共識：D436〕〔推得：D439〕。
// - `mainScenario` 選填，值是一個 Scenario 的內部 ID；不是 UUIDv7 寫入被拒（D57）。
// - 寫入時目標存在但不是 Scenario 被拒（和關聯的種類檢查一樣，只看新寫的值）。
// - validate：目標不存在、已軟刪除、不是 Scenario、沒有 demonstrates 這個 Feature 或它的 Rule 時只警告（D439），閱讀檢視改用後備。
// - 不進 digest、不算 Impact 的引用（像 notes，D439）。
// - 批次寫入可以用 `tmp:` 代號（24 §1）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearSnapshotDigestCache()
	clearFocusedCache()
})

const newId = createUuidV7Generator()
const steps = { when: [{ text: [{ text: '開' }] }], then: [{ text: [{ text: '看到' }] }] }
const scenario = (demonstrates: readonly string[], title = '開一個變更集'): SemanticInput['scenario'] => ({ title, ...steps, demonstrates })

async function setup() {
	const project = await makeStorageProject(cleanup)
	const engine = project.open(project.repo, { collections: [...PRODUCT_RESOURCE_COLLECTIONS, NOTES] })
	return { engine, root: join(project.repo, '.specdesk'), repo: project.repo }
}

/** Feature F（Rule r）、另一個 Feature G；Scenario viaRule demonstrates r、viaFeature demonstrates F、elsewhere demonstrates G。 */
async function graph(engine: FileNativePersistence) {
	const f = await createSemanticNode(engine, 'feature', { title: '變更集', summary: '開、寫、merge' })
	const r = await createSemanticNode(engine, 'rule', { parent: f.id, statement: [{ text: '標題必填' }] })
	const g = await createSemanticNode(engine, 'feature', { title: '另一個', summary: '別的' })
	const viaRule = await createSemanticNode(engine, 'scenario', scenario([r.id], '透過 Rule'))
	const viaFeature = await createSemanticNode(engine, 'scenario', scenario([f.id], '透過 Feature'))
	const elsewhere = await createSemanticNode(engine, 'scenario', scenario([g.id], '別的 Feature'))
	return { f, r: r.id, g: g.id, viaRule: viaRule.id, viaFeature: viaFeature.id, elsewhere: elsewhere.id }
}

async function setMain(engine: FileNativePersistence, id: string, mainScenario: string) {
	const current = (await readSemanticNode(engine, 'feature', id))!
	return updateSemanticNode(engine, 'feature', { id, expectedRevision: current.revision, data: { ...current.data, mainScenario } })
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

async function validate(engine: FileNativePersistence): Promise<readonly ValidationDiagnostic[]> {
	return withoutLifecycleChecks(await validateDerivedIndex(await engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX))))
}

const mainWarnings = (list: readonly ValidationDiagnostic[]) => list.filter(item => item.code === 'semantic.main_scenario_unusable').map(item => [item.level, item.file, item.path, item.target])

describe('Feature mainScenario (11 §2, D436, D439)', () => {
	it('accepts a Scenario that demonstrates the Feature or one of its Rules, with no warning', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		for (const target of [ids.viaRule, ids.viaFeature]) {
			const written = await setMain(engine, ids.f.id, target)
			expect(written.ok).toBe(true)
			expect((await readSemanticNode(engine, 'feature', ids.f.id))!.data.mainScenario).toBe(target)
			expect(mainWarnings(await validate(engine))).toEqual([])
		}
	})

	it('refuses a value that is not a UUIDv7, and a target that exists but is not a Scenario', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		expect((await refusal(setMain(engine, ids.f.id, 'main'))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.invalid_id', path: '/mainScenario' })])
		expect((await refusal(setMain(engine, ids.f.id, ids.r))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.main_scenario_kind', path: '/mainScenario' })])
		expect((await refusal(createSemanticNode(engine, 'feature', { title: 'H', summary: 'h', mainScenario: ids.g }))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.main_scenario_kind', path: '/mainScenario' })])
	})

	it('warns, without blocking, when the target is missing, deleted, or does not demonstrate the Feature or its Rules; focused validation agrees', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		const file = `semantic/features/${ids.f.id}.json`

		await setMain(engine, ids.f.id, ids.elsewhere)
		expect(mainWarnings(await validate(engine))).toEqual([['warning', file, '/mainScenario', ids.elsewhere]])

		const missing = newId()
		await setMain(engine, ids.f.id, missing)
		const full = await validate(engine)
		expect(mainWarnings(full)).toEqual([['warning', file, '/mainScenario', missing]])
		// mainScenario 不是關聯，目標不存在不擋 merge（只有這一條警告）。
		expect(full.filter(item => item.file === file).map(item => item.code)).toEqual(['semantic.main_scenario_unusable'])

		await setMain(engine, ids.f.id, ids.viaRule)
		const scenarioNow = (await readSemanticNode(engine, 'scenario', ids.viaRule))!
		expect((await deleteSemanticNode(engine, 'scenario', { id: ids.viaRule, expectedRevision: scenarioNow.revision })).ok).toBe(true)
		const afterDelete = await validate(engine)
		expect(mainWarnings(afterDelete)).toEqual([['warning', file, '/mainScenario', ids.viaRule]])
		const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))
		expect(focused).toEqual(afterDelete.filter(item => item.file === file))
	})

	it('focused validation of the Feature follows the Scenario\'s demonstrates (no warning when it demonstrates a Rule)', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		await setMain(engine, ids.f.id, ids.viaRule)
		const file = `semantic/features/${ids.f.id}.json`
		const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))
		expect(focused).toEqual((await validate(engine)).filter(item => item.file === file))
		expect(mainWarnings(focused)).toEqual([])
	})

	it('resolves a tmp: alias in a batch', async () => {
		const { engine } = await setup()
		const result = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '表單', summary: '送出表單', mainScenario: 'tmp:s' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '標題必填' } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '送出', ...steps, demonstrates: ['tmp:r'] } },
		] })
		expect((await readSemanticNode(engine, 'feature', result.aliases['tmp:f']!))!.data.mainScenario).toBe(result.aliases['tmp:s'])
		expect(mainWarnings(await validate(engine))).toEqual([])
	})

	it('is not part of the digest and makes no referrer affected (like notes)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		commitAll(repo, 'base')
		const base = git(repo, 'rev-parse', 'HEAD').trim()
		const path = join(root, `semantic/features/${ids.f.id}.json`)
		const data = JSON.parse(await readFile(path, 'utf8')) as JsonObject
		await writeFile(path, resourceJsonBytes({ ...data, mainScenario: ids.viaFeature }))
		commitAll(repo, 'main scenario')
		const head = git(repo, 'rev-parse', 'HEAD').trim()
		const at = (commit: string) => withGitSession({ kind: 'none' }, async session => buildDerivedIndex(await gitTreeSnapshot(session, repo, { commit, workspacePath: '.specdesk' }), PRODUCT_WORKSPACE_INDEX))
		const before = await at(base)
		const after = await at(head)
		const diff = semanticDiff(before, after, PRODUCT_IMPACT_POLICY)
		expect(diff.nodes.map(node => [node.id, node.affectsReferrers, node.notesChanged])).toEqual([[ids.f.id, false, true]])
		const changed = new Set(diff.nodes.filter(node => node.affectsReferrers).map(node => node.id))
		expect(computeImpact(after, changed, PRODUCT_IMPACT_POLICY, new Set(diff.nodes.map(node => node.id)), before)).toEqual([])
	})
})
