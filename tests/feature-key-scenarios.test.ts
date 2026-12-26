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
import { applySemanticBatch, SemanticBatchError } from '../src/platform/semantic/batch'
import { createSemanticNode, deleteSemanticNode, readSemanticNode, type SemanticInput } from '../src/platform/semantic/nodes'
import { handoffItemContent } from '../src/platform/handoff/context'
import { readSemanticNodeById, searchSemanticNodes, semanticOutline } from '../src/platform/semantic/reads'
import { PRODUCT_RESOURCE_COLLECTIONS, PRODUCT_RESOURCE_DOCUMENTS } from '../src/product/workspace-collections'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { changedByChangeSet } from '../src/server/projects/impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { commitAll, git } from './support/git'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { makeStorageProject, NOTES } from './support/storage-project'

// 驗收依據：RFC 11 §2「Feature 的關鍵情境」〔共識：D457、D460〕〔推得：D439、D453、D457〕、D472。
// - `keyScenarios` 選填，是 Scenario 內部 ID 的有順序清單（順序照寫的存）；不是 UUIDv7 被拒（D57）；同一個 Scenario 出現兩次寫入拒絕（D460 (1)）。
// - 目標存在卻不是 Scenario（包括已軟刪除的）不擋寫入（D472）。
// - validate：每一項目標不存在、已軟刪除、不是 Scenario、沒有 demonstrates 這個 Feature 或它的 Rule 時各一筆 warning，不擋 merge；只看幾個資源的驗證相同。
// - 舊的 `mainScenario`：讀取當成一項的 `keyScenarios`；寫入帶它被拒，訊息指向新欄位（D460 (2)）。
// - 不進 digest、不算 Impact 的引用（D457、D460 (4)）。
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
	const engine = project.open(project.repo, { collections: [...PRODUCT_RESOURCE_COLLECTIONS, NOTES], documents: PRODUCT_RESOURCE_DOCUMENTS })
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

/** 照 MCP 的寫法（批次寫入）整份改寫 Feature 的關鍵情境。 */
async function setKeys(engine: FileNativePersistence, id: string, keyScenarios: readonly string[]) {
	const current = (await readSemanticNode(engine, 'feature', id))!
	const { mainScenario: _legacy, ...data } = current.data as JsonObject
	void _legacy
	return applySemanticBatch(engine, { operations: [{ op: 'update', id, data: { ...data, keyScenarios } }], expectedRevisions: { [id]: current.revision } })
}

async function refusal(promise: Promise<unknown>): Promise<SemanticBatchError> {
	try {
		await promise
	}
	catch (error) {
		if (error instanceof SemanticBatchError) return error
		throw error
	}
	throw new Error('expected a SemanticBatchError')
}

async function validate(engine: FileNativePersistence): Promise<readonly ValidationDiagnostic[]> {
	return withoutLifecycleChecks(await validateDerivedIndex(await engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX))))
}

const keyWarnings = (list: readonly ValidationDiagnostic[]) => list.filter(item => item.code === 'semantic.key_scenario_unusable').map(item => [item.level, item.file, item.path, item.target])

describe('Feature keyScenarios (11 §2, D457, D460, D472)', () => {
	it('keeps the list in the order written and warns about nothing when every entry demonstrates the Feature or one of its Rules', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		await setKeys(engine, ids.f.id, [ids.viaRule, ids.viaFeature])
		expect((await readSemanticNode(engine, 'feature', ids.f.id))!.data.keyScenarios).toEqual([ids.viaRule, ids.viaFeature])
		await setKeys(engine, ids.f.id, [ids.viaFeature, ids.viaRule])
		expect((await readSemanticNode(engine, 'feature', ids.f.id))!.data.keyScenarios).toEqual([ids.viaFeature, ids.viaRule])
		expect(keyWarnings(await validate(engine))).toEqual([])
	})

	it('refuses a value that is not a UUIDv7 and a Scenario listed twice; a target of the wrong kind is only a warning (D472)', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		expect((await refusal(setKeys(engine, ids.f.id, ['main']))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.invalid_id', path: '/operations/0/data/keyScenarios/0' })])
		expect((await refusal(setKeys(engine, ids.f.id, [ids.viaRule, ids.viaRule]))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.key_scenario_duplicate', path: '/operations/0/data/keyScenarios/1' })])
		// Rule 不是 Scenario：寫入成功，validate 給 warning。
		await setKeys(engine, ids.f.id, [ids.r])
		expect(keyWarnings(await validate(engine))).toEqual([['warning', `semantic/features/${ids.f.id}.json`, '/keyScenarios/0', ids.r]])
	})

	it('warns once per unusable entry, without blocking, when the target is missing, deleted, or does not demonstrate the Feature or its Rules; focused validation agrees', async () => {
		const { engine } = await setup()
		const ids = await graph(engine)
		const file = `semantic/features/${ids.f.id}.json`
		const missing = newId()
		await setKeys(engine, ids.f.id, [ids.viaRule, ids.elsewhere, missing])
		const full = await validate(engine)
		expect(keyWarnings(full)).toEqual([['warning', file, '/keyScenarios/1', ids.elsewhere], ['warning', file, '/keyScenarios/2', missing]])
		// 關鍵情境不是關聯，目標不存在不擋 merge（只有警告）。
		expect(full.filter(item => item.file === file).map(item => item.level)).toEqual(['warning', 'warning'])

		const scenarioNow = (await readSemanticNode(engine, 'scenario', ids.viaRule))!
		expect((await deleteSemanticNode(engine, 'scenario', { id: ids.viaRule, expectedRevision: scenarioNow.revision })).ok).toBe(true)
		const afterDelete = await validate(engine)
		expect(keyWarnings(afterDelete)[0]).toEqual(['warning', file, '/keyScenarios/0', ids.viaRule])
		const focused = await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [file]))
		expect(focused).toEqual(afterDelete.filter(item => item.file === file))
	})

	it('reads a stored mainScenario as a one-item keyScenarios, checks it the same way, and refuses mainScenario on write (D460 (2))', async () => {
		const { engine, root } = await setup()
		const ids = await graph(engine)
		const file = `semantic/features/${ids.f.id}.json`
		const path = join(root, file)
		const stored = JSON.parse(await readFile(path, 'utf8')) as JsonObject
		await writeFile(path, resourceJsonBytes({ ...stored, mainScenario: ids.elsewhere }))
		const read = await readSemanticNodeById({ collection: kind => engine.collection(kind) }, ids.f.id)
		expect(read.view!.node.data).toMatchObject({ keyScenarios: [ids.elsewhere] })
		expect(read.view!.node.data).not.toHaveProperty('mainScenario')
		expect(keyWarnings(await validate(engine))).toEqual([['warning', file, '/mainScenario', ids.elsewhere]])
		// 其他讀取也不露出原始的 mainScenario：交接材料的節點內容、大綱、搜尋（review 第 10 點）。
		clearDerivedIndexCache()
		const index = await engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX))
		const content = await handoffItemContent(index, ids.f.id)
		expect(content!.data).toMatchObject({ keyScenarios: [ids.elsewhere] })
		expect(content!.data).not.toHaveProperty('mainScenario')
		const source = { collection: (kind: string) => engine.collection(kind) }
		expect(JSON.stringify(await semanticOutline(source))).not.toContain('mainScenario')
		const found = await searchSemanticNodes(source, { query: '變更集' })
		expect(found.matches.map(match => match.id)).toContain(ids.f.id)
		expect(JSON.stringify(found)).not.toContain('mainScenario')

		const current = (await readSemanticNode(engine, 'feature', ids.f.id))!
		const refused = await refusal(applySemanticBatch(engine, { operations: [{ op: 'update', id: ids.f.id, data: { title: '變更集', summary: 's', mainScenario: ids.viaRule } }], expectedRevisions: { [ids.f.id]: current.revision } }))
		expect(refused.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.main_scenario_replaced', path: '/operations/0/data/mainScenario', message: expect.stringContaining('keyScenarios') })])
		const created = await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'feature', data: { title: 'H', summary: 'h', mainScenario: ids.viaRule } }] }))
		expect(created.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.main_scenario_replaced', path: '/operations/0/data/mainScenario' })])
		// 讀到的內容原樣寫回（換成 keyScenarios）就過。
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: ids.f.id, data: read.view!.node.data }], expectedRevisions: { [ids.f.id]: current.revision } })
		const after = (await readSemanticNode(engine, 'feature', ids.f.id))!.data
		expect(after.keyScenarios).toEqual([ids.elsewhere])
		expect(after).not.toHaveProperty('mainScenario')
	})

	it('resolves tmp: aliases in a batch', async () => {
		const { engine } = await setup()
		const result = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '表單', summary: '送出表單', keyScenarios: ['tmp:s', 'tmp:t'] } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '標題必填' } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '送出', ...steps, demonstrates: ['tmp:r'] } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:t', data: { title: '再送出', ...steps, demonstrates: ['tmp:f'] } },
		] })
		expect((await readSemanticNode(engine, 'feature', result.aliases['tmp:f']!))!.data.keyScenarios).toEqual([result.aliases['tmp:s'], result.aliases['tmp:t']])
		expect(keyWarnings(await validate(engine))).toEqual([])
	})

	it('is not part of the digest, makes no referrer affected, and is listed as a hint, not as notes (D460, D534)', async () => {
		const { engine, root, repo } = await setup()
		const ids = await graph(engine)
		commitAll(repo, 'base')
		const base = git(repo, 'rev-parse', 'HEAD').trim()
		const path = join(root, `semantic/features/${ids.f.id}.json`)
		const data = JSON.parse(await readFile(path, 'utf8')) as JsonObject
		await writeFile(path, resourceJsonBytes({ ...data, keyScenarios: [ids.viaFeature, ids.viaRule] }))
		commitAll(repo, 'key scenarios')
		const head = git(repo, 'rev-parse', 'HEAD').trim()
		const at = (commit: string) => withGitSession({ kind: 'none' }, async session => buildDerivedIndex(await gitTreeSnapshot(session, repo, { commit, workspacePath: '.specdesk' }), PRODUCT_WORKSPACE_INDEX))
		const before = await at(base)
		const after = await at(head)
		const diff = semanticDiff(before, after, PRODUCT_IMPACT_POLICY)
		expect(diff.nodes.map(node => [node.id, node.status, node.affectsReferrers, node.notesChanged, node.hintsChanged])).toEqual([[ids.f.id, 'unchanged', false, false, ['keyScenarios']]])
		// D149 的「這個變更集也改到它」照舊算改到。
		expect([...changedByChangeSet(diff.nodes)]).toEqual([ids.f.id])
		const changed = new Set(diff.nodes.filter(node => node.affectsReferrers).map(node => node.id))
		expect(computeImpact(after, changed, PRODUCT_IMPACT_POLICY, new Set(diff.nodes.map(node => node.id)), before)).toEqual([])

		// 備註和提示一起改時兩個都標；只改備註時沒有提示；內容也改了時照樣列出提示。
		const change = async (next: JsonObject) => {
			await writeFile(path, resourceJsonBytes(next))
			commitAll(repo, 'change')
			return semanticDiff(before, await at(git(repo, 'rev-parse', 'HEAD').trim()), PRODUCT_IMPACT_POLICY).nodes.map(node => [node.status, node.notesChanged, node.hintsChanged])
		}
		expect(await change({ ...data, notes: '備註', keyScenarios: [ids.viaRule] })).toEqual([['unchanged', true, ['keyScenarios']]])
		expect(await change({ ...data, notes: '備註' })).toEqual([['unchanged', true, undefined]])
		expect(await change({ ...data, summary: '改了摘要。', keyScenarios: [ids.viaRule] })).toEqual([['modified', false, ['keyScenarios']]])
		// 舊的 `mainScenario` 是同一個提示（D460 第 (2) 點的暫時相容）。
		expect(await change({ ...data, mainScenario: ids.viaRule })).toEqual([['unchanged', false, ['keyScenarios']]])
	}, 20_000)
})
