import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createUuidV7Generator, isUuidV7 } from '../src/domain/uuid-v7'
import type { FileNativePersistence } from '../src/persistence'
import { categoryOfResource } from '../src/platform/change-sets/categories'
import { buildDerivedIndex, clearDerivedIndexCache, type DerivedIndex, type ValidationDiagnostic } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { computeImpact } from '../src/platform/impact/impact'
import { nodeDigests } from '../src/platform/impact/semantic-diff'
import { applySemanticBatch, SemanticBatchError } from '../src/platform/semantic/batch'
import { createSemanticNode, readSemanticNode, type SemanticInput } from '../src/platform/semantic/nodes'
import { validateSemanticData } from '../src/platform/semantic/schema'
import { MAX_TOPIC_FILE_BYTES, MAX_TOPIC_LINK_LENGTH, TOPIC_DIRECTORY, TOPIC_RESOURCE_KIND, TopicValidationError, validateTopicData } from '../src/platform/topics/topic'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { elementsOf, keyViewOf } from './support/lifecycle-elements'
import { makeStorageProject } from './support/storage-project'

// 驗收依據（P1-09，docs/plan/phase-1.md）：「主題：標題、想法簡述、user story 草稿、參考資料（Asset）；進行中、已封存；語意節點用
// `derivedFrom` 指向主題；分類 `topic`」。其他行為照 RFC：
// - 10 §1–§3（D64、D153）：主題是核心的獨立資源（D475 之後核心沒有 Partition）；內容是標題、想法簡述、user story 草稿、參考資料（Asset）；
//   狀態只有進行中、已封存。20 §2：`topics/<id>.json`；D57、D134：ID 由工具配發；D58：軟刪除可以復原。22 §1.1、D130：分類 `topic`。
// - 10 §4、21 §3（D63）：語意節點用 `derivedFrom` 以內部 ID 指向主題，存在來源資源上。11 §2（D250）：關係的目標存在但種類不對時寫入
//   拒絕；21 §4（D110、D257）：目標不存在擋 merge、已軟刪除只警告。24 §1（D250）：寫內部 ID 的地方接受同一批的暫時代號。
// - 20 §8（D153）：想法的參考資料引用 Asset；21 §2：資源內容裡的引用是結構性引用，照 D110 檢查。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
})

const newId = createUuidV7Generator()
const PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1])

async function setup() {
	const project = await makeStorageProject(cleanup)
	const engine = project.open(project.repo, { collections: [...PRODUCT_RESOURCE_COLLECTIONS] })
	return { engine, root: join(project.repo, '.specdesk') }
}

const topics = (engine: FileNativePersistence) => engine.collection(TOPIC_RESOURCE_KIND)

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

function indexOf(engine: FileNativePersistence): Promise<DerivedIndex> {
	return engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX))
}

async function validate(engine: FileNativePersistence): Promise<readonly ValidationDiagnostic[]> {
	return withoutLifecycleChecks(await validateDerivedIndex(await indexOf(engine)))
}

const pick = (list: readonly ValidationDiagnostic[]) => list.map(item => [item.level, item.code, item.file, item.path])

const feature = (extra: Partial<SemanticInput['feature']> = {}): SemanticInput['feature'] => ({ title: '專案列表', summary: '列出專案', ...extra })

describe('topic resources (10 §2–§3, 20 §2, D64, D58)', () => {
	it('stores a topic at topics/<tool-assigned id>.json with title, summary, draft user stories, links, Asset references and status, in the topic category (acceptance; 10 §2, D57, D130)', async () => {
		const { engine, root } = await setup()
		const asset = await engine.assets.create({ name: 'sketch.png', mediaType: 'image/png', content: PNG })
		const data = { title: '專案收藏', summary: '讓使用者收藏常用的專案。\n先只做個人收藏。', userStories: ['身為 PM，我想要收藏專案，以便快速打開'], links: ['https://example.com/research?q=收藏#結果'], references: [asset.id], status: 'active' }
		const created = await topics(engine).create(data)
		expect(isUuidV7(created.id)).toBe(true)
		expect(JSON.parse(await readFile(join(root, TOPIC_DIRECTORY, `${created.id}.json`), 'utf8'))).toEqual({ id: created.id, ...data })
		expect(categoryOfResource(TOPIC_RESOURCE_KIND)).toBe('topic')
		// 只有標題和狀態是必填的；封存是另一個狀態值（10 §3）。
		expect(validateTopicData({ title: '只有標題', status: 'archived' })).toEqual([])
		expect(await validate(engine)).toEqual([])
	})

	it('refuses malformed content on create and on update, and any unknown field such as an old partitionId (10 §1, D64, D475)', async () => {
		const { engine } = await setup()
		const id = newId()
		const cases: readonly [Record<string, unknown>, string, string][] = [
			[{ status: 'active' }, 'topic.required', '/title'],
			[{ title: '  ', status: 'active' }, 'topic.required', '/title'],
			[{ title: 'a\nb', status: 'active' }, 'topic.invalid_value', '/title'],
			[{ title: 'a\u2028b', status: 'active' }, 'topic.invalid_value', '/title'],
			[{ title: 't' }, 'topic.required', '/status'],
			[{ title: 't', status: 'done' }, 'topic.invalid_status', '/status'],
			[{ title: 't', status: 'active', summary: '' }, 'topic.required', '/summary'],
			[{ title: 't', status: 'active', summary: 1 }, 'topic.invalid_value', '/summary'],
			[{ title: 't', status: 'active', userStories: [] }, 'topic.required', '/userStories'],
			[{ title: 't', status: 'active', userStories: ['ok', ' '] }, 'topic.invalid_value', '/userStories/1'],
			[{ title: 't', status: 'active', userStories: 'x' }, 'topic.invalid_value', '/userStories'],
			[{ title: 't', status: 'active', references: [] }, 'topic.required', '/references'],
			[{ title: 't', status: 'active', references: ['not-an-id'] }, 'topic.invalid_id', '/references/0'],
			[{ title: 't', status: 'active', references: [id, id] }, 'topic.duplicate_reference', '/references/1'],
			[{ title: 't', status: 'active', references: Array.from({ length: 1001 }, () => newId()) }, 'topic.too_many_items', '/references'],
			[{ title: 't', status: 'active', partitionId: newId() }, 'topic.unknown_field', '/partitionId'],
			[{ title: 't', status: 'active', questions: ['?'] }, 'topic.unknown_field', '/questions'],
			[{ title: 't', status: 'active', summary: 'y'.repeat(MAX_TOPIC_FILE_BYTES) }, 'topic.too_large', ''],
			// 參考資料的連結（10 §2「連結」）：https 網址、不重複、有寫就至少一個。
			[{ title: 't', status: 'active', links: [] }, 'topic.required', '/links'],
			[{ title: 't', status: 'active', links: 'https://example.com' }, 'topic.invalid_value', '/links'],
			[{ title: 't', status: 'active', links: ['http://example.com'] }, 'topic.invalid_link', '/links/0'],
			[{ title: 't', status: 'active', links: ['javascript:alert(1)'] }, 'topic.invalid_link', '/links/0'],
			[{ title: 't', status: 'active', links: ['https://user:pass@example.com'] }, 'topic.invalid_link', '/links/0'],
			[{ title: 't', status: 'active', links: ['https://example.com/a b'] }, 'topic.invalid_link', '/links/0'],
			[{ title: 't', status: 'active', links: ['example.com'] }, 'topic.invalid_link', '/links/0'],
			[{ title: 't', status: 'active', links: [`https://example.com/${String.fromCharCode(1)}`] }, 'topic.invalid_link', '/links/0'],
			[{ title: 't', status: 'active', links: [`https://example.com/${'a'.repeat(MAX_TOPIC_LINK_LENGTH)}`] }, 'topic.invalid_link', '/links/0'],
			[{ title: 't', status: 'active', links: ['https://example.com/x', 'https://example.com/x'] }, 'topic.duplicate_link', '/links/1'],
			[{ title: 't', status: 'active', links: Array.from({ length: 1001 }, (_, index) => `https://example.com/${index}`) }, 'topic.too_many_items', '/links'],
		]
		for (const [data, code, path] of cases) {
			expect(validateTopicData(data), JSON.stringify(data).slice(0, 80)).toEqual([expect.objectContaining({ code, path })])
			expect(await refusal(topics(engine).create(data as never)), code).toBeInstanceOf(TopicValidationError)
		}
		// D475：核心沒有 Partition，`partitionId` 和其他不認得的欄位一樣拒絕，訊息不再提 Partition。
		expect(validateTopicData({ title: 't', status: 'active', partitionId: newId() })).toEqual([{ code: 'topic.unknown_field', path: '/partitionId', message: 'partitionId is not a field of a topic; it has title, summary, userStories, links, references and status.' }])
		expect((await topics(engine).list({ includeDeleted: true }))).toEqual([])
		const created = await topics(engine).create({ title: 't', status: 'active' })
		expect(await refusal(topics(engine).update({ id: created.id, expectedRevision: created.revision, data: { title: 't', status: 'paused' } }))).toBeInstanceOf(TopicValidationError)
		expect((await topics(engine).read(created.id))!.data).toEqual({ title: 't', status: 'active' })
	})

	it('reports a missing or deleted Asset in the references like any structural reference, and a non-Asset target as the wrong kind (21 §2, §4, D110, D257)', async () => {
		const { engine } = await setup()
		const asset = await engine.assets.create({ name: 'sketch.png', mediaType: 'image/png', content: PNG })
		const other = await createSemanticNode(engine, 'feature', feature())
		const missing = newId()
		const topic = await topics(engine).create({ title: '想法', status: 'active', references: [asset.id, missing, other.id] })
		const file = `${TOPIC_DIRECTORY}/${topic.id}.json`
		expect(pick(await validate(engine))).toEqual([
			['error', 'validation.target_missing', file, '/references/1'],
			['error', 'validation.target_kind', file, '/references/2'],
		])
		await engine.assets.delete({ id: asset.id, expectedRevision: (await engine.assets.read(asset.id))!.revision })
		expect(pick(await validate(engine))).toContainEqual(['warning', 'validation.target_deleted', file, '/references/0'])
		// 已軟刪除的主題持有的引用只警告（D257）。
		const current = (await topics(engine).read(topic.id))!
		await topics(engine).delete({ id: topic.id, expectedRevision: current.revision })
		expect((await validate(engine)).every(item => item.level === 'warning')).toBe(true)
	})
})

describe('derivedFrom from semantic nodes to topics (10 §4, 21 §3, D63, D110)', () => {
	it('lets a Story, Feature, Rule and Scenario name their topics in derivedFrom, kept as a sorted set (21 §3: from a resource; a Rule is one since D321)', async () => {
		const { engine } = await setup()
		const [a, b] = [(await topics(engine).create({ title: 'A', status: 'active' })).id, (await topics(engine).create({ title: 'B', status: 'archived' })).id]
		const f = await createSemanticNode(engine, 'feature', feature({ derivedFrom: [b, a] }))
		expect(f.data.derivedFrom).toEqual([a, b].sort())
		const story = await createSemanticNode(engine, 'story', { title: '收藏', actor: 'PM', goal: '收藏專案', value: '快速打開', motivates: [f.id], derivedFrom: [a] })
		const rule = await createSemanticNode(engine, 'rule', { parent: f.id, statement: [{ text: '收藏的專案排在前面' }], derivedFrom: [b, a] })
		expect(rule.data.derivedFrom).toEqual([a, b].sort())
		await createSemanticNode(engine, 'scenario', { title: '收藏一個專案', when: [{ text: [{ text: '收藏' }] }], then: [{ text: [{ text: '看到' }] }], demonstrates: [f.id], derivedFrom: [b] })
		expect(await validate(engine)).toEqual([])
		expect((await readSemanticNode(engine, 'story', story.id))!.data.derivedFrom).toEqual([a])
		const cases: readonly [unknown, string, string][] = [
			[[], 'semantic.required', '/derivedFrom'],
			['x', 'semantic.invalid_value', '/derivedFrom'],
			[['not-an-id'], 'semantic.invalid_id', '/derivedFrom/0'],
			[[a, a], 'semantic.duplicate_relation', '/derivedFrom/1'],
		]
		for (const [value, code, path] of cases) expect(validateSemanticData('feature', { ...feature(), rank: 'a0', derivedFrom: value }), JSON.stringify(value)).toEqual([expect.objectContaining({ code, path })])
		for (const [value, code, path] of cases) expect(validateSemanticData('rule', { parent: f.id, rank: 'a2', statement: [{ text: 's' }], derivedFrom: value }), JSON.stringify(value)).toEqual([expect.objectContaining({ code, path })])
	})

	it('writes a derivedFrom to an existing node that is not a topic and validate reports it (B, D472); a missing topic blocks the merge and a deleted one only warns (11 §2, D250, D110)', async () => {
		const { engine } = await setup()
		const other = await createSemanticNode(engine, 'feature', feature())
		const wrong = await createSemanticNode(engine, 'feature', feature({ derivedFrom: [other.id] }))
		// Rule 自己的 derivedFrom：訊息說的是 rule。
		const wrongRule = await createSemanticNode(engine, 'rule', { parent: other.id, statement: [{ text: 's' }], derivedFrom: [other.id] })
		const kinds = (await validate(engine)).filter(item => item.code === 'validation.target_kind')
		expect(pick(kinds)).toEqual([
			['error', 'validation.target_kind', `semantic/features/${wrong.id}.json`, '/derivedFrom/0'],
			['error', 'validation.target_kind', `semantic/rules/${wrongRule.id}.json`, '/derivedFrom/0'],
		])
		expect(kinds.map(item => item.message)).toEqual([expect.stringContaining('derivedFrom from a feature names'), expect.stringContaining('derivedFrom from a rule names')])

		const missing = newId()
		const dangling = await createSemanticNode(engine, 'feature', feature({ derivedFrom: [missing] }))
		expect(pick((await validate(engine)).filter(item => item.code !== 'validation.target_kind'))).toEqual([['error', 'validation.target_missing', `semantic/features/${dangling.id}.json`, '/derivedFrom/0']])
		const topic = await topics(engine).create({ title: '想法', status: 'active' })
		const derived = await createSemanticNode(engine, 'feature', feature({ derivedFrom: [topic.id] }))
		await topics(engine).delete({ id: topic.id, expectedRevision: topic.revision })
		expect(pick(await validate(engine))).toContainEqual(['warning', 'validation.target_deleted', `semantic/features/${derived.id}.json`, '/derivedFrom/0'])
	})

	it('writes derivedFrom in a batch: in create data, with relate add and remove (removing the last one drops the field), and explains an undefined alias (24 §1, D250)', async () => {
		const { engine } = await setup()
		const topic = (await topics(engine).create({ title: '想法', status: 'active' })).id
		const second = (await topics(engine).create({ title: '另一個', status: 'active' })).id
		const created = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { ...feature(), derivedFrom: [topic] } },
			{ op: 'create', kind: 'story', alias: 'tmp:s', data: { title: '收藏', actor: 'PM', goal: 'g', value: 'v', motivates: ['tmp:f'] } },
		] })
		const featureId = created.aliases['tmp:f']!
		const storyId = created.aliases['tmp:s']!
		expect((await readSemanticNode(engine, 'feature', featureId))!.data.derivedFrom).toEqual([topic])
		const revisionOf = async (kind: 'feature' | 'story', id: string) => (await readSemanticNode(engine, kind, id))!.revision
		await applySemanticBatch(engine, { operations: [{ op: 'relate', id: storyId, relation: 'derivedFrom', add: [topic, second] }], expectedRevisions: { [storyId]: await revisionOf('story', storyId) } })
		expect((await readSemanticNode(engine, 'story', storyId))!.data.derivedFrom).toEqual([topic, second].sort())
		await applySemanticBatch(engine, { operations: [{ op: 'relate', id: storyId, relation: 'derivedFrom', remove: [topic, second] }], expectedRevisions: { [storyId]: await revisionOf('story', storyId) } })
		expect(Object.hasOwn((await readSemanticNode(engine, 'story', storyId))!.data, 'derivedFrom')).toBe(false)
		// relate 的 derivedFrom 指向 Feature：種類不對是 B 級，寫入不擋，validate 報（21 §4，D472）。
		await applySemanticBatch(engine, { operations: [{ op: 'relate', id: storyId, relation: 'derivedFrom', add: [featureId] }], expectedRevisions: { [storyId]: await revisionOf('story', storyId) } })
		expect(pick((await validate(engine)).filter(item => item.code === 'validation.target_kind'))).toEqual([['error', 'validation.target_kind', `semantic/stories/${storyId}.json`, '/derivedFrom/0']])
		await applySemanticBatch(engine, { operations: [{ op: 'relate', id: storyId, relation: 'derivedFrom', remove: [featureId] }], expectedRevisions: { [storyId]: await revisionOf('story', storyId) } })
		// 主題不在這個工具建立：沒有定義的代號說明要先用 create_topic。
		const alias = await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'feature', data: { ...feature(), derivedFrom: ['tmp:idea'] } }] }))
		expect(alias).toBeInstanceOf(SemanticBatchError)
		expect((alias as SemanticBatchError).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.alias_undefined', path: '/operations/0/data/derivedFrom/0', message: expect.stringContaining('create_topic') })])
		// Rule 是自己的資源（D321），一樣可以用 relate 加上 derivedFrom（11 §2〔推得：D95、D321〕）。
		const rule = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: featureId, statement: 's' } }] })
		const ruleId = rule.aliases['tmp:r']!
		await applySemanticBatch(engine, { operations: [{ op: 'relate', id: ruleId, relation: 'derivedFrom', add: [topic] }], expectedRevisions: { [ruleId]: (await readSemanticNode(engine, 'rule', ruleId))!.revision } })
		expect((await readSemanticNode(engine, 'rule', ruleId))!.data.derivedFrom).toEqual([topic])
	})
})

describe('derivedFrom on a Lifecycle (11 §7.3〔推得：D250〕, 21 §3)', () => {
	const DOOR = {
		subject: { title: '門', summary: '開、關' },
		model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } },
	}
	/** 批次寫入用的 key 檢視（F-04b）；`extra` 蓋過最上層的欄位。 */
	const door = (extra: Record<string, unknown> = {}) => ({ ...keyViewOf(DOOR), ...extra })

	it('lets a Lifecycle name its topics in derivedFrom, checks the format on write and the kind and D110 on validate, and never makes it affected (D147, D472)', async () => {
		const { engine } = await setup()
		const topic = await topics(engine).create({ title: '門禁', status: 'active' })
		const created = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: door({ derivedFrom: [topic.id] }) }] })
		const lifecycleId = created.aliases['tmp:door']!
		expect((await engine.collection('lifecycle').read(lifecycleId))!.data.derivedFrom).toEqual([topic.id])
		expect(await validate(engine)).toEqual([])
		// 改主題（被 derivedFrom 指向）不讓 Lifecycle 受影響。
		const index = await indexOf(engine)
		expect(index.references.filter(reference => reference.source.id === lifecycleId)).toEqual([expect.objectContaining({ relation: 'derivedFrom', category: 'relation', target: topic.id, path: '/derivedFrom/0' })])
		expect(computeImpact(index, [topic.id], PRODUCT_IMPACT_POLICY)).toEqual([])

		// 格式錯誤在寫入時拒絕（A 級）；代號沒有定義時說明要先用 create_topic。種類不對是 B 級，寫入不擋，validate 報（21 §4，D472）。
		const other = await createSemanticNode(engine, 'feature', feature())
		for (const [value, code, path] of [[[], 'semantic.required', '/derivedFrom'], [['x'], 'semantic.invalid_id', '/derivedFrom/0']] as const) {
			const error = await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', data: door({ derivedFrom: value }) }] }))
			expect(error, code).toBeInstanceOf(SemanticBatchError)
			expect((error as SemanticBatchError).diagnostics, code).toEqual([expect.objectContaining({ code, path: `/operations/0/data${path}` })])
		}
		const alias = await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', data: door({ derivedFrom: ['tmp:idea'] }) }] }))
		expect((alias as SemanticBatchError).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.alias_undefined', message: expect.stringContaining('create_topic') })])
		const wrongKind = (await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:w', data: door({ derivedFrom: [other.id] }) }] })).aliases['tmp:w']!
		expect(pick(await validate(engine))).toEqual([['error', 'validation.target_kind', `semantic/lifecycles/${wrongKind}.json`, '/derivedFrom/0']])
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: wrongKind }], expectedRevisions: { [wrongKind]: (await engine.collection('lifecycle').read(wrongKind))!.revision } })
		// 已刪除的 Lifecycle 持有的種類不對的關係只警告（21 §4〔共識：D257〕）。
		expect(pick(await validate(engine))).toEqual([['warning', 'validation.target_kind', `semantic/lifecycles/${wrongKind}.json`, '/derivedFrom/0']])

		// 目標不存在擋 merge，已軟刪除只警告（D110）。
		const missing = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:m', data: door({ derivedFrom: [newId()] }) }] })
		expect(pick((await validate(engine)).filter(item => item.level === 'error'))).toEqual([['error', 'validation.target_missing', `semantic/lifecycles/${missing.aliases['tmp:m']}.json`, '/derivedFrom/0']])
		await topics(engine).delete({ id: topic.id, expectedRevision: topic.revision })
		expect(pick(await validate(engine))).toContainEqual(['warning', 'validation.target_deleted', `semantic/lifecycles/${lifecycleId}.json`, '/derivedFrom/0'])
	})
})

describe('derivedFrom refusals and set semantics found in review (11 §2, D250, 21 §5)', () => {
	const DOOR = {
		subject: { title: '門', summary: '開、關' },
		model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } },
	}
	/** 批次寫入用的 key 檢視（F-04b）；`extra` 蓋過最上層的欄位。 */
	const door = (extra: Record<string, unknown> = {}) => ({ ...keyViewOf(DOOR), ...extra })
	const lifecycleRevision = async (engine: FileNativePersistence, id: string) => (await engine.collection('lifecycle').read(id))!.revision

	it('relates derivedFrom on a Lifecycle (and only derivedFrom), dropping the field with the last target', async () => {
		const { engine } = await setup()
		const topic = (await topics(engine).create({ title: '門禁', status: 'active' })).id
		const id = (await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: door() }] })).aliases['tmp:door']!
		await applySemanticBatch(engine, { operations: [{ op: 'relate', id, relation: 'derivedFrom', add: [topic] }], expectedRevisions: { [id]: await lifecycleRevision(engine, id) } })
		expect((await engine.collection('lifecycle').read(id))!.data.derivedFrom).toEqual([topic])
		const other = await refusal(applySemanticBatch(engine, { operations: [{ op: 'relate', id, relation: 'demonstrates', add: [topic] }], expectedRevisions: { [id]: await lifecycleRevision(engine, id) } }))
		expect((other as SemanticBatchError).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.invalid_relation', message: expect.stringContaining('only derivedFrom') })])
		await applySemanticBatch(engine, { operations: [{ op: 'relate', id, relation: 'derivedFrom', remove: [topic] }], expectedRevisions: { [id]: await lifecycleRevision(engine, id) } })
		expect(Object.hasOwn((await engine.collection('lifecycle').read(id))!.data, 'derivedFrom')).toBe(false)
	})

	it('writes a Lifecycle derivedFrom pointing to itself, and a Feature or Lifecycle derivedFrom pointing to an Asset; validate reports each (B, D472)', async () => {
		const { engine } = await setup()
		const id = (await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: door() }] })).aliases['tmp:door']!
		await applySemanticBatch(engine, { operations: [{ op: 'relate', id, relation: 'derivedFrom', add: [id] }], expectedRevisions: { [id]: await lifecycleRevision(engine, id) } })
		const asset = await engine.assets.create({ name: 'sketch.png', mediaType: 'image/png', content: PNG })
		const featureNode = await createSemanticNode(engine, 'feature', feature({ derivedFrom: [asset.id] }))
		const lifecycleId = (await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:a', data: door({ derivedFrom: [asset.id] }) }] })).aliases['tmp:a']!
		// 其他關係也一樣：Story 的 motivates 指向 Asset（11 §2）。
		const story = await createSemanticNode(engine, 'story', { title: 's', actor: 'a', goal: 'g', value: 'v', motivates: [asset.id] })
		const kinds = (await validate(engine)).filter(item => item.code === 'validation.target_kind')
		expect(new Set(pick(kinds).map(item => JSON.stringify(item)))).toEqual(new Set([
			['error', 'validation.target_kind', `semantic/lifecycles/${id}.json`, '/derivedFrom/0'],
			['error', 'validation.target_kind', `semantic/features/${featureNode.id}.json`, '/derivedFrom/0'],
			['error', 'validation.target_kind', `semantic/lifecycles/${lifecycleId}.json`, '/derivedFrom/0'],
			['error', 'validation.target_kind', `semantic/stories/${story.id}.json`, '/motivates/0'],
		].map(item => JSON.stringify(item))))
		expect(kinds.find(item => item.node === id)!.message).toContain('a lifecycle;')
		expect(kinds.find(item => item.node === featureNode.id)!.message).toContain('a asset;')
	})

	it('still updates other fields of a Lifecycle whose existing derivedFrom already names a wrong kind (only newly added targets are checked)', async () => {
		const { engine, root } = await setup()
		const f = await createSemanticNode(engine, 'feature', feature())
		const id = newId()
		await mkdir(join(root, 'semantic', 'lifecycles'), { recursive: true })
		await writeFile(join(root, 'semantic', 'lifecycles', `${id}.json`), resourceJsonBytes({ id, ...elementsOf(DOOR), derivedFrom: [f.id] }))
		await applySemanticBatch(engine, { operations: [{ op: 'update', id, data: door({ subject: { title: '門（改）', summary: '開、關' }, derivedFrom: [f.id] }) }], expectedRevisions: { [id]: await lifecycleRevision(engine, id) } })
		expect((await engine.collection('lifecycle').read(id))!.data.subject).toEqual({ title: '門（改）', summary: '開、關' })
		expect(pick(await validate(engine))).toEqual([['error', 'validation.target_kind', `semantic/lifecycles/${id}.json`, '/derivedFrom/0']])
	})

	it('treats the references of a topic as a set: only reordering them is not a change (21 §5〔推得：D147、D254〕)', async () => {
		const { engine } = await setup()
		const [a, b] = [await engine.assets.create({ name: 'a.png', mediaType: 'image/png', content: PNG }), await engine.assets.create({ name: 'b.png', mediaType: 'image/png', content: Buffer.concat([PNG, Buffer.from([2])]) })]
		const topic = await topics(engine).create({ title: '想法', status: 'active', references: [a.id, b.id] })
		const before = nodeDigests(await indexOf(engine), PRODUCT_IMPACT_POLICY).get(topic.id)
		expect(before).toBeDefined()
		await topics(engine).update({ id: topic.id, expectedRevision: topic.revision, data: { title: '想法', status: 'active', references: [b.id, a.id] } })
		clearDerivedIndexCache()
		expect(nodeDigests(await indexOf(engine), PRODUCT_IMPACT_POLICY).get(topic.id)).toEqual(before)
	})
})
