import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createUuidV7Generator, isUuidV7 } from '../src/domain/uuid-v7'
import type { JsonObject } from '../src/domain/validation'
import type { FileNativePersistence } from '../src/persistence'
import { resourceJsonByteLength, resourceJsonBytes } from '../src/persistence/file-native'
import { categoryOfResource } from '../src/platform/change-sets/categories'
import { buildDerivedIndex, clearDerivedIndexCache, MAX_RESOURCE_BYTES, type DerivedIndex, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { clearFocusedCache, validateResources } from '../src/platform/derived-index/focused'
import { engineSnapshot, gitTreeSnapshot } from '../src/platform/derived-index/snapshot'
import { withGitSession } from '../src/platform/git/isolated-git'
import { blocksMerge, validateDerivedIndex } from '../src/platform/derived-index/validate'
import { FIXTURE_DIRECTORY, FIXTURE_RESOURCE_KIND, FixtureValidationError, MAX_FIXTURE_FILE_BYTES, validateFixtureData } from '../src/platform/fixtures/fixture'
import { applySemanticBatch, SemanticBatchError } from '../src/platform/semantic/batch'
import { createSemanticNode, deleteSemanticNode, readSemanticNode, type SemanticInput } from '../src/platform/semantic/nodes'
import { SemanticValidationError, validateSemanticData } from '../src/platform/semantic/schema'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { commitAll, git } from './support/git'
import { makeStorageProject } from './support/storage-project'
import { HEAVY_TEST_TIMEOUT_MS } from './support/timeouts'

// 驗收依據（P1-08，docs/plan/phase-1.md）：「Scenario 引用已軟刪除的範例資料時出現警告；範例資料不屬於任何 Partition」。其他行為照 RFC：
// - 19 §4、D91：具名的 JSON 資料集，有內部 ID（D57、D134：工具配發），可以軟刪除（D58）；不屬於任何 Partition（D475 之後核心沒有 Partition，多出來的欄位照樣拒絕）；schema 驗證留到第 4 階段。
// - D114：範例資料之間不互相引用。20 §2：`fixtures/<id>.json`。22 §1.1、D130：分類 `fixture`。
// - 11 §2（D91）：Scenario 欄位「引用的範例資料」；21 §2：Scenario → 範例資料是結構性引用，不是關係；21 §4（D110、D257）：目標不存在
//   擋 merge、已軟刪除只警告，已軟刪除的來源持有的引用只警告；24 §1（D250）：寫內部 ID 的地方都接受同一批的暫時代號。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
})

const newId = createUuidV7Generator()

async function setup() {
	const project = await makeStorageProject(cleanup)
	const engine = project.open(project.repo, { collections: [...PRODUCT_RESOURCE_COLLECTIONS] })
	return { engine, root: join(project.repo, '.specdesk') }
}

const scenario = (fixtures?: readonly string[], demonstrates: readonly string[] = [newId()]): SemanticInput['scenario'] => ({
	title: '登入後看到專案列表',
	given: [{ text: [{ text: '有三個專案' }] }], when: [{ text: [{ text: '登入' }] }], then: [{ text: [{ text: '看到三個專案' }] }],
	demonstrates,
	...(fixtures ? { fixtures } : {}),
})

const fixtures = (engine: FileNativePersistence) => engine.collection(FIXTURE_RESOURCE_KIND)

async function refusal(promise: Promise<unknown>): Promise<Error> {
	try {
		await promise
	}
	catch (error) {
		if (error instanceof Error) return error
		throw error
	}
	throw new Error('expected a refusal')
}

async function validate(engine: FileNativePersistence): Promise<readonly ValidationDiagnostic[]> {
	return validateDerivedIndex(await indexOf(engine))
}

function indexOf(engine: FileNativePersistence): Promise<DerivedIndex> {
	return engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX))
}

const pick = (list: readonly ValidationDiagnostic[]) => list.map(item => [item.level, item.code, item.file, item.path])

describe('example data resources (19 §4, D91, D58, D114)', () => {
	it('stores a named JSON dataset at fixtures/<tool-assigned id>.json, of any JSON value, in the fixture category (20 §2, D57, D134, D130)', async () => {
		const { engine, root } = await setup()
		const created = await fixtures(engine).create({ name: '三個專案', value: [{ slug: 'a' }, { slug: 'b' }, { slug: 'c' }] })
		expect(isUuidV7(created.id)).toBe(true)
		expect(JSON.parse(await readFile(join(root, FIXTURE_DIRECTORY, `${created.id}.json`), 'utf8'))).toEqual({ id: created.id, name: '三個專案', value: [{ slug: 'a' }, { slug: 'b' }, { slug: 'c' }] })
		for (const value of ['text', 0, false, null, {}, { nested: { deep: [1, 2] } }]) expect(validateFixtureData({ name: 'x', value }), JSON.stringify(value)).toEqual([])
		expect(categoryOfResource(FIXTURE_RESOURCE_KIND)).toBe('fixture')
	})

	it('has no other fields and no schema in phase 1: an old partition field or a schema field is refused like any unknown field, without naming Partition (acceptance; 19 §4, D91, D475)', async () => {
		const { engine } = await setup()
		const cases: readonly [JsonObject, string][] = [[{ partitionId: newId() }, '/partitionId'], [{ partition: 'web' }, '/partition'], [{ schema: '#/components/schemas/Project' }, '/schema'], [{ refs: [newId()] }, '/refs']]
		for (const [extra, code] of cases) {
			const error = await refusal(fixtures(engine).create({ name: 'x', value: 1, ...extra }))
			expect(error, code).toBeInstanceOf(FixtureValidationError)
			expect((error as FixtureValidationError).diagnostics, code).toEqual([expect.objectContaining({ code: 'fixture.unknown_field', path: code })])
			if (code !== '/schema') expect((error as FixtureValidationError).diagnostics[0]!.message, code).toBe(`${code.slice(1)} is not a field of an example dataset; it has name, value and noun.`)
		}
		expect((await validate(engine))).toEqual([])
	})

	it('refuses a dataset without a one-line name or without a value, too large or too deep, on create and on update', async () => {
		const { engine } = await setup()
		const cases: readonly [Record<string, unknown>, string, string][] = [
			[{ value: 1 }, 'fixture.required', '/name'],
			[{ name: 'x' }, 'fixture.required', '/value'],
			[{ name: '', value: 1 }, 'fixture.invalid_name', '/name'],
			[{ name: ' x', value: 1 }, 'fixture.invalid_name', '/name'],
			[{ name: 'a\nb', value: 1 }, 'fixture.invalid_name', '/name'],
			[{ name: 'x'.repeat(201), value: 1 }, 'fixture.invalid_name', '/name'],
			[{ name: 'x', value: 'y'.repeat(MAX_FIXTURE_FILE_BYTES) }, 'fixture.too_large', '/value'],
			[{ name: 'x', value: JSON.parse(`${'['.repeat(70)}${']'.repeat(70)}`) as unknown }, 'fixture.too_deep', '/value'],
		]
		for (const [data, code, path] of cases) expect(validateFixtureData(data), JSON.stringify(data).slice(0, 80)).toEqual([expect.objectContaining({ code, path })])
		expect(validateFixtureData({ name: 'x', value: 'y'.repeat(MAX_FIXTURE_FILE_BYTES - 200) })).toEqual([])
		const created = await fixtures(engine).create({ name: 'x', value: 1 })
		const error = await refusal(fixtures(engine).update({ id: created.id, expectedRevision: created.revision, data: { name: 'x' } }))
		expect(error).toBeInstanceOf(FixtureValidationError)
		expect((await fixtures(engine).read(created.id))!.data).toEqual({ name: 'x', value: 1 })
	})

	it('measures the size of the file it writes, not the canonical JSON, so whatever it accepts stays readable by validation (21 §4, 22 §3)', { timeout: HEAVY_TEST_TIMEOUT_MS }, async () => {
		const { engine, root } = await setup()
		// 縮排把巢狀的小陣列放大很多：52 萬個 0 的二維陣列，canonical JSON 約 1 MB，寫出來約 4.7 MB，超過衍生索引單檔的上限。
		const amplified = Array.from({ length: 520 }, () => Array.from({ length: 1000 }, () => 0))
		expect(JSON.stringify(amplified).length).toBeLessThan(MAX_FIXTURE_FILE_BYTES)
		expect(resourceJsonBytes({ name: 'x', value: amplified }).length).toBeGreaterThan(MAX_RESOURCE_BYTES)
		expect(validateFixtureData({ name: 'x', value: amplified })).toEqual([expect.objectContaining({ code: 'fixture.too_large', path: '/value' })])
		expect(await refusal(fixtures(engine).create({ name: 'x', value: amplified }))).toBeInstanceOf(FixtureValidationError)
		// 同樣形狀、剛好在上限內的內容寫得進去，連軟刪除之後，檔案都在上限內，驗證讀得懂。
		const accepted = Array.from({ length: 200 }, () => Array.from({ length: 1000 }, () => 0))
		const created = await fixtures(engine).create({ name: 'x', value: accepted })
		await fixtures(engine).delete({ id: created.id, expectedRevision: created.revision })
		const size = (await readFile(join(root, FIXTURE_DIRECTORY, `${created.id}.json`))).length
		expect(size).toBeLessThanOrEqual(MAX_FIXTURE_FILE_BYTES)
		expect(MAX_FIXTURE_FILE_BYTES).toBeLessThan(MAX_RESOURCE_BYTES)
		expect(await validate(engine)).toEqual([])
	})

	it('counts the written bytes exactly like the writer formats them (resourceJsonByteLength)', () => {
		const samples: unknown[] = [0, 'é😀"\\\n', null, [], {}, [[], {}], { b: [1, { 'ключ': 'значение' }], a: true }, Array.from({ length: 5 }, (_, i) => ({ i, nested: [[[i]]] })), { deleted: true, id: newId(), name: '三個專案', value: [{ slug: 'a' }] }]
		for (const sample of samples) expect(resourceJsonByteLength(sample), JSON.stringify(sample)).toBe(resourceJsonBytes(sample).length)
		const big = { value: Array.from({ length: 100 }, () => [1, 2, 3]) }
		const exact = resourceJsonBytes(big).length
		expect(resourceJsonByteLength(big, exact)).toBe(exact)
		expect(resourceJsonByteLength(big, exact - 1)).toBe(exact)
	})

	it('reports a fixtures folder that is a file or a symbolic link as off the layout, in the worktree and in the Git tree; an empty folder is fine (21 §4)', async () => {
		for (const make of ['file', 'symlink'] as const) {
			const project = await makeStorageProject(cleanup)
			const engine = project.open(project.repo, { collections: [...PRODUCT_RESOURCE_COLLECTIONS] })
			const root = join(project.repo, '.specdesk')
			await mkdir(join(root, FIXTURE_DIRECTORY), { recursive: true })
			expect(await validate(engine), make).toEqual([])
			await rm(join(root, FIXTURE_DIRECTORY), { recursive: true })
			if (make === 'file') await writeFile(join(root, FIXTURE_DIRECTORY), 'x')
			else {
				await mkdir(join(project.base, 'elsewhere'), { recursive: true })
				await symlink(join(project.base, 'elsewhere'), join(root, FIXTURE_DIRECTORY))
			}
			const expected = [['error', 'validation.off_layout_file', FIXTURE_DIRECTORY, '/']]
			expect(pick(await validate(engine)), make).toEqual(expected)
			commitAll(project.repo, make)
			const head = git(project.repo, 'rev-parse', 'HEAD').trim()
			const fromGit = await withGitSession({ kind: 'none' }, async session => buildDerivedIndex(await gitTreeSnapshot(session, project.repo, { commit: head, workspacePath: '.specdesk' }), PRODUCT_WORKSPACE_INDEX))
			expect(pick(await validateDerivedIndex(fromGit)), make).toEqual(expected)
		}
	})

	it('soft-deletes and restores a dataset, keeping its ID and value (D58)', async () => {
		const { engine } = await setup()
		const created = await fixtures(engine).create({ name: 'x', value: { a: 1 } })
		const deleted = await fixtures(engine).delete({ id: created.id, expectedRevision: created.revision })
		expect(deleted.ok).toBe(true)
		expect(await fixtures(engine).read(created.id)).toMatchObject({ deleted: true, data: { name: 'x', value: { a: 1 } } })
		expect(await fixtures(engine).list()).toEqual([])
		expect((await fixtures(engine).list({ includeDeleted: true })).map(item => item.id)).toEqual([created.id])
		const restored = await fixtures(engine).restore({ id: created.id, expectedRevision: deleted.ok ? deleted.revision : created.revision })
		expect(restored.ok).toBe(true)
		expect(await fixtures(engine).read(created.id)).toMatchObject({ deleted: false, data: { name: 'x', value: { a: 1 } } })
	})
})

describe('Scenario references to example data (11 §2, 21 §2, §4, D91, D110, D257)', () => {
	it('keeps the fixtures of a Scenario in the written order and refuses a malformed list on write', async () => {
		const { engine } = await setup()
		const [a, b] = [(await fixtures(engine).create({ name: 'a', value: 1 })).id, (await fixtures(engine).create({ name: 'b', value: 2 })).id]
		const created = await createSemanticNode(engine, 'scenario', scenario([b, a]))
		expect(created.data.fixtures).toEqual([b, a])
		const cases: readonly [unknown, string, string][] = [
			[[], 'semantic.required', '/fixtures'],
			['x', 'semantic.invalid_value', '/fixtures'],
			[['not-an-id'], 'semantic.invalid_id', '/fixtures/0'],
			[[a, a], 'semantic.duplicate_relation', '/fixtures/1'],
		]
		for (const [value, code, path] of cases) {
			expect(validateSemanticData('scenario', { ...scenario(), fixtures: value }), JSON.stringify(value)).toEqual([expect.objectContaining({ code, path })])
			const error = await refusal(createSemanticNode(engine, 'scenario', { ...scenario(), fixtures: value } as SemanticInput['scenario']))
			expect(error).toBeInstanceOf(SemanticValidationError)
		}
		// 只有 Scenario 有這個欄位。
		expect(validateSemanticData('story', { title: 't', actor: 'a', goal: 'g', value: 'v', motivates: [newId()], fixtures: [a] })).toEqual([expect.objectContaining({ code: 'semantic.unknown_field', path: '/fixtures' })])
	})

	it('indexes a Scenario\'s fixtures as structural references, which validate clean while the datasets are live', async () => {
		const { engine } = await setup()
		const feature = await createSemanticNode(engine, 'feature', { title: '專案列表', summary: '列出專案' })
		const rule = await createSemanticNode(engine, 'rule', { parent: feature.id, statement: [{ text: '登入後列出專案' }] })
		const fixture = await fixtures(engine).create({ name: '三個專案', value: [1, 2, 3] })
		const created = await createSemanticNode(engine, 'scenario', scenario([fixture.id], [rule.id]))
		const index = await indexOf(engine)
		expect(index.resolve(fixture.id)).toEqual([expect.objectContaining({ kind: 'fixture', deleted: false, file: `fixtures/${fixture.id}.json` })])
		expect(index.referencesTo(fixture.id).map(item => [item.relation, item.category, item.source.id, item.path, item.allowed])).toEqual([['fixtures', 'structural', created.id, '/fixtures/0', ['fixture']]])
		expect(await validateDerivedIndex(index)).toEqual([])
	})

	it('warns, without blocking the merge, when a Scenario refers to a soft-deleted dataset, and is clean again once it is restored (acceptance; D58, D110)', async () => {
		const { engine } = await setup()
		const feature = await createSemanticNode(engine, 'feature', { title: 'F', summary: 'S' })
		const fixture = await fixtures(engine).create({ name: 'x', value: 1 })
		const created = await createSemanticNode(engine, 'scenario', scenario([fixture.id], [feature.id]))
		const deleted = await fixtures(engine).delete({ id: fixture.id, expectedRevision: fixture.revision })
		const diagnostics = await validate(engine)
		expect(pick(diagnostics)).toEqual([['warning', 'validation.target_deleted', `semantic/scenarios/${created.id}.json`, '/fixtures/0']])
		expect(diagnostics[0]).toMatchObject({ node: created.id, target: fixture.id })
		expect(blocksMerge(diagnostics)).toEqual([])
		// 寫入回應用的只看寫到的資源的驗證，得到同樣的結果。
		expect(pick(await engine.withReadLock(() => validateResources(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX, [`semantic/scenarios/${created.id}.json`])))).toEqual(pick(diagnostics))
		await fixtures(engine).restore({ id: fixture.id, expectedRevision: deleted.ok ? deleted.revision : fixture.revision })
		expect(await validate(engine)).toEqual([])
	})

	it('lets a write name a dataset that does not exist or is not example data, and reports it as an error that blocks the merge (D110, 21 §4)', async () => {
		const { engine } = await setup()
		const feature = await createSemanticNode(engine, 'feature', { title: 'F', summary: 'S' })
		const missing = newId()
		const created = await createSemanticNode(engine, 'scenario', scenario([missing, feature.id], [feature.id]))
		const diagnostics = await validate(engine)
		expect(pick(diagnostics)).toEqual([
			['error', 'validation.target_missing', `semantic/scenarios/${created.id}.json`, '/fixtures/0'],
			['error', 'validation.target_kind', `semantic/scenarios/${created.id}.json`, '/fixtures/1'],
		])
		expect(blocksMerge(diagnostics)).toHaveLength(2)
	})

	it('only warns about a missing dataset while the Scenario itself is soft-deleted, and blocks again once it is restored (D257)', async () => {
		const { engine } = await setup()
		const feature = await createSemanticNode(engine, 'feature', { title: 'F', summary: 'S' })
		const missing = newId()
		const created = await createSemanticNode(engine, 'scenario', scenario([missing], [feature.id]))
		await deleteSemanticNode(engine, 'scenario', { id: created.id, expectedRevision: created.revision })
		const deleted = await validate(engine)
		expect(deleted.map(item => [item.level, item.code, item.target])).toEqual([['warning', 'validation.target_missing', missing]])
		expect(blocksMerge(deleted)).toEqual([])
		const stored = (await readSemanticNode(engine, 'scenario', created.id))!
		expect((await engine.collection('scenario').restore({ id: created.id, expectedRevision: stored.revision })).ok).toBe(true)
		expect(pick(blocksMerge(await validate(engine)))).toEqual([['error', 'validation.target_missing', `semantic/scenarios/${created.id}.json`, '/fixtures/0']])
	})

	it('reports a dataset file changed outside specdesk that is not valid, and files in fixtures/ that do not fit the layout (22 §3, 21 §4)', async () => {
		const { engine, root } = await setup()
		const id = newId()
		await mkdir(join(root, FIXTURE_DIRECTORY), { recursive: true })
		await writeFile(join(root, FIXTURE_DIRECTORY, `${id}.json`), resourceJsonBytes({ id, name: 'x', value: 1, partitionId: newId() }))
		await writeFile(join(root, FIXTURE_DIRECTORY, 'README.md'), 'notes')
		expect(pick(await validate(engine))).toEqual([
			['error', 'fixture.unknown_field', `${FIXTURE_DIRECTORY}/${id}.json`, '/partitionId'],
			['error', 'validation.off_layout_file', `${FIXTURE_DIRECTORY}/README.md`, '/'],
		])
	})

	it('accepts fixtures in a semantic batch, with tmp: aliases resolved like every other internal ID (24 §1, D250)', async () => {
		const { engine } = await setup()
		const fixture = await fixtures(engine).create({ name: 'x', value: 1 })
		const result = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 'S' } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { ...scenario(), demonstrates: ['tmp:f'], fixtures: [fixture.id, 'tmp:f'] } },
		] })
		const scenarioId = result.aliases['tmp:s']!
		expect((await readSemanticNode(engine, 'scenario', scenarioId))!.data.fixtures).toEqual([fixture.id, result.aliases['tmp:f']])
		// 代號換成的是語意節點，不是範例資料：寫入照樣成功，validate 報種類不對（D110）。
		const kind = await validate(engine)
		expect(pick(kind)).toEqual([['error', 'validation.target_kind', `semantic/scenarios/${scenarioId}.json`, '/fixtures/1']])
		expect(kind[0]!.message).toContain('21 §2: a structural reference')
		// 範例資料不在這個工具建立：沒有定義的代號說明要先用 create_fixture（24 §1〔推得：D250〕）。
		const error = await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'scenario', data: { ...scenario(), fixtures: ['tmp:nowhere'] } }] }))
		expect(error).toBeInstanceOf(SemanticBatchError)
		expect(error).toMatchObject({ code: 'semantic.invalid_batch', diagnostics: [expect.objectContaining({ code: 'semantic.alias_undefined', path: '/operations/0/data/fixtures/0', message: expect.stringContaining('create_fixture') })] })
		// 關係的代號照原本的說明。
		const relationAlias = await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'scenario', data: { ...scenario(), demonstrates: ['tmp:nowhere'] } }] }))
		expect((relationAlias as SemanticBatchError).diagnostics[0]!.message).not.toContain('create_fixture')
		// 範例資料的引用的訊息不說「relation」。
		for (const value of [[fixture.id, fixture.id], Array.from({ length: 1001 }, () => newId()), ['x']]) {
			const messages = validateSemanticData('scenario', { ...scenario(), fixtures: value }).map(item => item.message)
			expect(messages.length, JSON.stringify(value).slice(0, 40)).toBeGreaterThan(0)
			for (const message of messages) expect(message).not.toMatch(/relation/iu)
		}
		// 改寫 Scenario 時，內容檢查的診斷對回請求的位置。
		const stored = (await readSemanticNode(engine, 'scenario', scenarioId))!
		const invalid = await refusal(applySemanticBatch(engine, { operations: [{ op: 'update', id: scenarioId, data: { ...scenario(), demonstrates: [result.aliases['tmp:f']!], fixtures: [fixture.id, fixture.id] } }], expectedRevisions: { [scenarioId]: stored.revision } }))
		expect(invalid).toMatchObject({ code: 'semantic.invalid_node', diagnostics: [expect.objectContaining({ code: 'semantic.duplicate_relation', path: '/operations/0/data/fixtures/1' })] })
	})
})
