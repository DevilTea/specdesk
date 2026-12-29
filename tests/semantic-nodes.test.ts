import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { ResourceRevision } from '../src/application/dto/revisions'
import { createUuidV7Generator, isUuidV7 } from '../src/domain/uuid-v7'
import type { JsonObject } from '../src/domain/validation'
import { PersistenceError, type FileNativePersistence, type FileNativePersistenceOptions } from '../src/persistence'
import { categoryOfResource } from '../src/platform/change-sets/categories'
import { SEMANTIC_COLLECTIONS } from '../src/platform/semantic/collections'
import {
	createSemanticNode,
	deleteSemanticNode,
	listSemanticNodes,
	readSemanticNode,
	rulesOf,
	updateSemanticNode,
	type SemanticInput,
} from '../src/platform/semantic/nodes'
import { SemanticValidationError } from '../src/platform/semantic/schema'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { validate } from './support/expressions'
import { makeStorageProject, NOTES } from './support/storage-project'

// 驗收依據（P1-01、F-01、F-06，docs/plan/phase-1.md）：「~~步驟順序不合法~~（F-06 (1)：D331 之後是三段步驟，`when`、`then` 至少一步）、
// 關係目標種類不對、重複關係在寫入時拒絕（D250）；寫入照 revision CAS；
// 寫到語意節點的變更集算 `semantic` 分類」；F-01 (1)「每條 Rule 一個檔案，檔名是 ID，帶 `parent`、`rank`；Feature 檔案沒有 Rule（D321）」、
// (8)「Rule 可以帶 `derivedFrom`」、(10)「沒有 Contract 和 Clause；`constrains` 在 Rule 上，指向 Feature 或 Rule，不能指向自己的 `parent`；
// `demonstrates` 指向 Rule、Feature（D336）」。變更集那一點在 platform-projects-semantic.test.ts。其他行為照 RFC：
// - 11 §2（D165、D321、D336）：Story、Feature、Rule、Scenario 四種節點和欄位；關係和允許的目標種類（motivates Story → Feature；
//   demonstrates Scenario → Rule、Feature；constrains Rule → Feature、Rule）；Scenario 的 `given`、`when`、`then` 三段步驟（D331）、每一步一行。
// - D66：步驟關鍵字不帶語言。D69：每個節點都有不屬於規格的 `notes`。D84：Rule 的「不需要 UI」。
// - D110、D250：目標不存在、已軟刪除不擋寫入；目標存在但種類不對、同一個關係重複在寫入時拒絕。Rule 的 `parent` 照 D110 不在寫入時檢查。
// - 20 §2、§3、D57、D134：每個節點一個檔案、ID 由工具配發，呼叫端不能指定；`rank` 也由工具配發（11 §2〔推得：D321、D57〕）。D58：軟刪除。

const cleanup: string[] = []

afterEach(async () => {
	const { rm } = await import('node:fs/promises')
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

/** 登記產品的語意集合，加上測試用的 `note` 集合（語意以外的資源）。 */
async function openEngine(options: Partial<FileNativePersistenceOptions> = {}): Promise<{ engine: FileNativePersistence; root: string }> {
	const project = await makeStorageProject(cleanup)
	const engine = project.open(project.repo, { collections: [...PRODUCT_RESOURCE_COLLECTIONS, NOTES], ...options })
	return { engine, root: join(project.repo, '.specdesk') }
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

/**
 * validate 報的 B 級診斷（21 §4〔共識：D472〕：寫入不擋，validate 報 error、擋 merge）：`[code, node, path, level]`，只留 `codes` 裡的代碼。
 * 關係的目標種類不對是 `validation.target_kind`（存放的順序，排序之後），`constrains` 指向自己或自己的 Feature 是 `semantic.constrains_*`。
 */
async function inconsistencies(engine: FileNativePersistence, codes: readonly string[] = ['validation.target_kind', 'semantic.constrains_own_parent', 'semantic.constrains_self']): Promise<readonly (readonly [string, string, string, string])[]> {
	return (await validate(engine)).filter(item => codes.includes(item.code)).map(item => [item.code, item.node ?? '', item.path, item.level] as const)
}

const story = (motivates: readonly string[], extra: Partial<SemanticInput['story']> = {}): SemanticInput['story'] => ({ title: '撰寫規格', actor: 'PM', goal: '寫下需求', value: '團隊有共同的依據', motivates, ...extra })
const feature = (extra: Partial<SemanticInput['feature']> = {}): SemanticInput['feature'] => ({ title: '變更集', summary: '開、寫、merge', ...extra })
const rule = (parent: string, extra: Partial<SemanticInput['rule']> = {}): SemanticInput['rule'] => ({ parent, statement: [{ text: '標題必填' }], ...extra })
const step = (text: string) => ({ text: [{ text }] })
const scenario = (demonstrates: readonly string[], extra: Partial<SemanticInput['scenario']> = {}): SemanticInput['scenario'] => ({ title: '開一個變更集', given: [step('第 1 步')], when: [step('第 2 步')], then: [step('第 3 步')], demonstrates, ...extra })

/** 兩個 Feature（第一個有兩條 Rule）和一個 Story，當關係的目標。 */
async function graph(engine: FileNativePersistence) {
	const f = await createSemanticNode(engine, 'feature', feature())
	const r1 = await createSemanticNode(engine, 'rule', rule(f.id, { statement: [{ text: '標題必填' }] }))
	const r2 = await createSemanticNode(engine, 'rule', rule(f.id, { statement: [{ text: '標題不超過 200 字' }] }))
	const other = await createSemanticNode(engine, 'feature', feature({ title: '共用政策' }))
	const s = await createSemanticNode(engine, 'story', story([f.id]))
	return { featureId: f.id, ruleId: r1.id, otherRuleId: r2.id, otherFeatureId: other.id, storyId: s.id }
}

/** 一個沒有被任何資源使用的 UUIDv7（目標不存在）。 */
const missingId = () => createUuidV7Generator()()

describe('semantic node storage (11 §2, 20 §2, D57, D59, D134, D321)', () => {
	it('stores every node, each Rule included, in its own JSON file named by its ID; a Feature file holds no Rules (F-01 acceptance 1)', async () => {
		const { engine, root } = await openEngine()
		const { featureId, ruleId, otherRuleId, storyId } = await graph(engine)
		const created = await createSemanticNode(engine, 'scenario', scenario([ruleId, featureId]))
		for (const id of [featureId, ruleId, otherRuleId, storyId, created.id]) expect(isUuidV7(id)).toBe(true)
		for (const [directory, id] of [['stories', storyId], ['features', featureId], ['rules', ruleId], ['rules', otherRuleId], ['scenarios', created.id]] as const) {
			const bytes = await readFile(join(root, 'semantic', directory, `${id}.json`), 'utf8')
			expect(JSON.parse(bytes)).toMatchObject({ id })
			expect(bytes.endsWith('}\n')).toBe(true)
		}
		// Feature 只放自己的欄位；Rule 帶 `parent` 和工具配發的 `rank`（D321）。D336 之後沒有 contracts 資料夾。
		expect(JSON.parse(await readFile(join(root, 'semantic', 'features', `${featureId}.json`), 'utf8'))).toEqual({ id: featureId, title: '變更集', summary: '開、寫、merge', rank: 'a0' })
		const first = JSON.parse(await readFile(join(root, 'semantic', 'rules', `${ruleId}.json`), 'utf8')) as Record<string, unknown>
		const second = JSON.parse(await readFile(join(root, 'semantic', 'rules', `${otherRuleId}.json`), 'utf8')) as Record<string, unknown>
		expect(first).toEqual({ id: ruleId, parent: featureId, rank: expect.stringMatching(/^[0-9A-Za-z]+$/u), statement: [{ text: '標題必填' }] })
		expect(second).toMatchObject({ parent: featureId, statement: [{ text: '標題不超過 200 字' }] })
		expect(String(first.rank) < String(second.rank)).toBe(true)
		expect(await readdir(join(root, 'semantic'))).not.toContain('contracts')
		// 一個 Feature 的 Rule 依 rank 再依 ID（11 §2）。
		expect((await rulesOf(engine, featureId)).map(item => item.id)).toEqual([ruleId, otherRuleId])
		// 步驟以 JSON 儲存，關鍵字不帶語言（D66）；關係目標依 ID 排序，同樣的內容寫出同樣的位元組。
		const read = await readSemanticNode(engine, 'scenario', created.id)
		expect(read).toMatchObject({ kind: 'scenario', deleted: false, diagnostics: [], data: { given: [{ text: [{ text: '第 1 步' }] }], when: [{ text: [{ text: '第 2 步' }] }], then: [{ text: [{ text: '第 3 步' }] }], demonstrates: [featureId, ruleId].sort() } })
		expect((await listSemanticNodes(engine, 'story')).map(item => item.id)).toEqual([storyId])
	})

	it('assigns the semantic category to every semantic collection, the Rule and noun collections included (22 §1.1, D130, D321; F-02 acceptance 1)', () => {
		expect(SEMANTIC_COLLECTIONS.map(collection => [collection.kind, collection.directory, categoryOfResource(collection.kind)])).toEqual([
			['story', 'semantic/stories', 'semantic'],
			['feature', 'semantic/features', 'semantic'],
			['rule', 'semantic/rules', 'semantic'],
			['scenario', 'semantic/scenarios', 'semantic'],
			['noun', 'semantic/nouns', 'semantic'],
			['operation', 'semantic/operations', 'semantic'],
		])
		// D336：Contract 和 Clause 拿掉，沒有對應的分類。
		expect(categoryOfResource('contract')).toBeUndefined()
	})

	it('refuses a Feature that carries Rules and a caller-written rank; an update keeps the Rule\'s position (11 §2, D321)', async () => {
		const { engine } = await openEngine()
		expect((await refusal(createSemanticNode(engine, 'feature', { ...feature(), rules: [{ statement: 'A' }] } as never))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.unknown_field', path: '/rules' })])
		const f = await createSemanticNode(engine, 'feature', feature())
		const other = await createSemanticNode(engine, 'feature', feature({ title: '另一個' }))
		expect((await refusal(createSemanticNode(engine, 'rule', { ...rule(f.id), rank: 'a' }))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.rank_assigned_by_tool', path: '/rank' })])
		const r = await createSemanticNode(engine, 'rule', rule(f.id))
		// 改寫時省略位置或原樣帶回都保留；換 parent 或 rank 要用搬移（批次寫入的 move）。
		const omitted = await updateSemanticNode(engine, 'rule', { id: r.id, expectedRevision: r.revision, data: { statement: [{ text: '標題必填（改過）' }] } })
		if (!omitted.ok) throw new Error('unexpected conflict')
		expect(omitted.data).toEqual({ parent: f.id, rank: r.data.rank, statement: [{ text: '標題必填（改過）' }] })
		const same = await updateSemanticNode(engine, 'rule', { id: r.id, expectedRevision: omitted.revision, data: omitted.data })
		expect(same).toMatchObject({ ok: true, revision: omitted.revision })
		const moved = await refusal(updateSemanticNode(engine, 'rule', { id: r.id, expectedRevision: omitted.revision, data: { ...omitted.data, parent: other.id, rank: 'a8' } }))
		expect(moved.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.position_changed', '/parent'], ['semantic.position_changed', '/rank']])
	})

	it('validates every write through the storage engine, not only the service functions (11 §2, D250)', async () => {
		const { engine } = await openEngine()
		// 直接用儲存引擎寫：rank 不合法、parent 不是 UUIDv7、步驟順序不對都拒絕。
		expect((await refusal(engine.collection('rule').create({ parent: 'feature-1', rank: 'a00', statement: [{ text: 'A' }] }))).diagnostics.map(item => [item.code, item.path])).toEqual([
			['semantic.invalid_id', '/parent'],
			['semantic.invalid_value', '/rank'],
		])
		expect((await refusal(engine.collection('rule').create({ statement: [{ text: 'A' }] }))).diagnostics.map(item => [item.code, item.path])).toEqual([
			['semantic.required', '/parent'],
			['semantic.required', '/rank'],
		])
		// D331 之前的 `steps` 不再是欄位，直接寫進集合也一樣拒絕（F-06）。
		expect((await refusal(engine.collection('scenario').create({ title: 'S', steps: [{ keyword: 'then', text: 'x' }, { keyword: 'when', text: 'y' }], demonstrates: [missingId()] }))).diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.unknown_field', '/steps'], ['semantic.required', '/given'], ['semantic.required', '/when'], ['semantic.required', '/then']])
		expect(await engine.collection('rule').list({ includeDeleted: true })).toEqual([])
		expect(await engine.collection('scenario').list({ includeDeleted: true })).toEqual([])
	})

	it('refuses malformed content: missing or empty text, unknown fields, wrong types, multi-line Scenario text (11 §2, spec-tool)', async () => {
		const { engine } = await openEngine()
		const target = missingId()
		const cases: readonly [string, Promise<unknown>, readonly (readonly [string, string])[]][] = [
			['story without actor', createSemanticNode(engine, 'story', { ...story([target]), actor: '  ' }), [['semantic.required', '/actor']]],
			['story without motivates', createSemanticNode(engine, 'story', { title: 'T', actor: 'A', goal: 'G', value: 'V' } as never), [['semantic.required', '/motivates']]],
			['story with empty motivates', createSemanticNode(engine, 'story', story([])), [['semantic.required', '/motivates']]],
			['story with a state field (11 §4)', createSemanticNode(engine, 'story', { ...story([target]), status: 'approved' } as never), [['semantic.unknown_field', '/status']]],
			['feature without summary', createSemanticNode(engine, 'feature', { title: 'T' } as never), [['semantic.required', '/summary']]],
			['rule without statement', createSemanticNode(engine, 'rule', rule(target, { statement: [{ text: '' }] })), [['semantic.required', '/statement']]],
			['rule with empty constrains', createSemanticNode(engine, 'rule', rule(target, { constrains: [] })), [['semantic.required', '/constrains']]],
			['rule with a kind field (11 §2: no kind in the file)', createSemanticNode(engine, 'rule', { ...rule(target), kind: 'clause' } as never), [['semantic.unknown_field', '/kind']]],
			['scenario without demonstrates', createSemanticNode(engine, 'scenario', scenario([])), [['semantic.required', '/demonstrates']]],
			['scenario with a two-line step', createSemanticNode(engine, 'scenario', scenario([target], { when: [{ text: [{ text: 'a\nb' }] }], then: [{ text: [{ text: 'c' }] }] })), [['semantic.invalid_value', '/when/0/text/0/text']]],
			['scenario with a two-line title', createSemanticNode(engine, 'scenario', scenario([target], { title: 'a\r\nb' })), [['semantic.invalid_value', '/title']]],
			// D331：步驟存在三段裡，沒有關鍵字欄位（11 §2〔推得：D331〕）。
			['scenario step with a keyword field', createSemanticNode(engine, 'scenario', scenario([target], { when: [{ keyword: 'when', text: [{ text: 'a' }] } as never] })), [['semantic.unknown_field', '/when/0/keyword']]],
			['scenario step written as plain text (only the batch write takes text)', createSemanticNode(engine, 'scenario', scenario([target], { then: [{ text: 'b' } as never] })), [['semantic.invalid_value', '/then/0/text']]],
			['scenario step that is not an object', createSemanticNode(engine, 'scenario', scenario([target], { then: ['b' as never] })), [['semantic.invalid_value', '/then/0']]],
			['scenario with the old steps list', createSemanticNode(engine, 'scenario', { title: 'S', steps: [{ keyword: 'when', text: 'a' }, { keyword: 'then', text: 'b' }], demonstrates: [target] } as never), [['semantic.unknown_field', '/steps'], ['semantic.required', '/when'], ['semantic.required', '/then']]],
			['relation target that is not a UUIDv7', createSemanticNode(engine, 'story', story(['FEATURE-1'])), [['semantic.invalid_id', '/motivates/0']]],
			['notes that are not text', createSemanticNode(engine, 'rule', rule(target, { notes: 3 as never })), [['semantic.invalid_value', '/notes']]],
			['uiNotNeeded that is not a boolean', createSemanticNode(engine, 'rule', rule(target, { uiNotNeeded: 'yes' as never })), [['semantic.invalid_value', '/uiNotNeeded']]],
		]
		// 每個嘗試一建立就開始跑（建立 Rule 要先讀同一個 Feature 的 Rule），先接住拒絕，下面逐一檢查，不留下未處理的 rejection。
		for (const [, attempt] of cases) attempt.catch(() => undefined)
		for (const [label, attempt, expected] of cases) {
			const error = await refusal(attempt)
			expect(error.diagnostics.map(item => [item.code, item.path]), label).toEqual(expected)
		}
		for (const kind of ['story', 'feature', 'rule', 'scenario'] as const) expect(await listSemanticNodes(engine, kind, { includeDeleted: true })).toEqual([])
	})

	it('keeps notes and derivedFrom on every node kind, a Rule included, and the "no UI needed" flag only as true (D69, D84, F-01 acceptance 8)', async () => {
		const { engine } = await openEngine()
		const topic = await engine.collection('topic').create({ title: '主題', status: 'active' })
		const f = await createSemanticNode(engine, 'feature', feature({ notes: 'Feature 的備註' }))
		const a = await createSemanticNode(engine, 'rule', rule(f.id, { statement: [{ text: 'A' }], uiNotNeeded: true, notes: '後端的檢查', derivedFrom: [topic.id] }))
		const b = await createSemanticNode(engine, 'rule', rule(f.id, { statement: [{ text: 'B' }], uiNotNeeded: false }))
		expect([a.data.uiNotNeeded, b.data.uiNotNeeded]).toEqual([true, undefined])
		expect((await readSemanticNode(engine, 'rule', a.id))!.data).toEqual({ parent: f.id, rank: a.data.rank, statement: [{ text: 'A' }], uiNotNeeded: true, notes: '後端的檢查', derivedFrom: [topic.id] })
		expect((await readSemanticNode(engine, 'feature', f.id))!.data).toEqual({ title: '變更集', summary: '開、寫、merge', rank: 'a0', notes: 'Feature 的備註' })
		const s = await createSemanticNode(engine, 'story', story([f.id], { notes: 'Story 的備註' }))
		const sc = await createSemanticNode(engine, 'scenario', scenario([f.id], { notes: 'Scenario 的備註' }))
		expect((await readSemanticNode(engine, 'story', s.id))!.data.notes).toBe('Story 的備註')
		expect((await readSemanticNode(engine, 'scenario', sc.id))!.data.notes).toBe('Scenario 的備註')
		// Rule 的 derivedFrom 只能指向主題（21 §3）；種類不對是 B 級，寫入不擋，validate 報 error（21 §4，D472）。
		const wrong = await createSemanticNode(engine, 'rule', rule(f.id, { derivedFrom: [f.id] }))
		expect(await inconsistencies(engine)).toEqual([['validation.target_kind', wrong.id, '/derivedFrom/0', 'error']])
	})

	it('reports diagnostics when reading a file changed around the service', async () => {
		const { engine, root } = await openEngine()
		const s = await createSemanticNode(engine, 'story', story([missingId()]))
		const path = join(root, 'semantic', 'stories', `${s.id}.json`)
		const raw = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
		await writeFile(path, `${JSON.stringify({ ...raw, goal: '' }, null, 2)}\n`)
		expect((await readSemanticNode(engine, 'story', s.id))!.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.required', path: '/goal' })])
	})
})

describe('Scenario steps are three sections: given, when, then (F-06 acceptance 1; 11 §2, D331)', () => {
	// D331 之後 Gherkin 的 Given* → When+ → Then+ 就是三段的結構（11 §2〔推得：D331〕）：寫不出不合法的順序，所以沒有順序檢查；
	// `when`、`then` 是空的照樣拒絕（11 §2「寫入時就拒絕的錯誤」）。
	it('stores given, when and then, given possibly empty or left out, and has no keyword field or order check', async () => {
		const { engine, root } = await openEngine()
		const target = missingId()
		const accepted: Partial<SemanticInput['scenario']>[] = [
			{ given: [] },
			{ given: undefined },
			{ given: [step('甲'), step('乙')], when: [step('丙'), step('丁')], then: [step('戊'), step('己')] },
		]
		const ids: string[] = []
		for (const extra of accepted) {
			const data: Record<string, unknown> = { ...scenario([target]), ...extra }
			if (extra.given === undefined && 'given' in extra) delete data.given
			ids.push((await createSemanticNode(engine, 'scenario', data as SemanticInput['scenario'])).id)
		}
		// 省略的 `given` 存成空陣列：和寫空陣列存成同樣的位元組。
		const bytes = await Promise.all(ids.slice(0, 2).map(id => readFile(join(root, 'semantic', 'scenarios', `${id}.json`), 'utf8')))
		expect(bytes[0]!.replace(ids[0]!, '')).toBe(bytes[1]!.replace(ids[1]!, ''))
		expect((await readSemanticNode(engine, 'scenario', ids[1]!))!.data.given).toEqual([])
		// 存放格式只有一種寫法：直接寫進集合（不經過補 `given` 的服務）時，少了 `given` 是不合法的內容（11 §2〔推得：D331〕）。
		const bare = { title: 'S', when: [step('丙')], then: [step('戊')], demonstrates: [target] }
		expect((await refusal(engine.collection('scenario').create(bare))).diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.required', '/given']])
		// 直接寫入不收字串的步驟，訊息指向接受字串的批次寫入工具（和 `{ text: '…' }` 的提示相同，D324、D342）。
		for (const [extra, path] of [[{ when: ['a'] }, '/when/0'], [{ then: 'b' }, '/then'], [{ when: [{ text: 'a' }] }, '/when/0/text']] as const) {
			const [diagnostic] = (await refusal(createSemanticNode(engine, 'scenario', { ...scenario([target]), ...extra } as never))).diagnostics
			expect(diagnostic, path).toMatchObject({ code: 'semantic.invalid_value', path })
			expect(diagnostic!.message, path).toContain('write_semantic_nodes')
		}
		expect((await readSemanticNode(engine, 'scenario', ids[2]!))!.data).toMatchObject({ given: [step('甲'), step('乙')], when: [step('丙'), step('丁')], then: [step('戊'), step('己')] })
		const refused: readonly [Partial<SemanticInput['scenario']> | Record<string, unknown>, readonly (readonly [string, string])[]][] = [
			[{ when: [] }, [['semantic.required', '/when']]],
			[{ then: [] }, [['semantic.required', '/then']]],
			[{ when: undefined, then: undefined }, [['semantic.required', '/when'], ['semantic.required', '/then']]],
			[{ given: step('甲') }, [['semantic.invalid_value', '/given']]],
		]
		for (const [extra, expected] of refused) {
			const data: Record<string, unknown> = { ...scenario([target]), ...extra }
			for (const [key, value] of Object.entries(extra)) if (value === undefined) delete data[key]
			const error = await refusal(createSemanticNode(engine, 'scenario', data as SemanticInput['scenario']))
			expect(error.diagnostics.map(item => [item.code, item.path]), JSON.stringify(extra)).toEqual(expected)
		}
		expect(await listSemanticNodes(engine, 'scenario')).toHaveLength(accepted.length)
	})

	it('refuses an update that empties when and leaves the stored Scenario as it was', async () => {
		const { engine } = await openEngine()
		const created = await createSemanticNode(engine, 'scenario', scenario([missingId()]))
		await refusal(updateSemanticNode(engine, 'scenario', { id: created.id, expectedRevision: created.revision, data: scenario(created.data.demonstrates, { when: [] }) }))
		expect((await readSemanticNode(engine, 'scenario', created.id))!.revision).toBe(created.revision)
	})
})

describe('relation targets: the kind and self are B, written and reported by validate (11 §2, 21 §3–§4, D110, D250, D336, D472)', () => {
	it('accepts the allowed target kinds of motivates, demonstrates and constrains (F-01 acceptance 10)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		await createSemanticNode(engine, 'scenario', scenario([g.ruleId, g.featureId]))
		// Rule 的 constrains 指向其他 Feature 或 Rule（D336），加在所屬的 Feature 之外。
		const r = await createSemanticNode(engine, 'rule', rule(g.otherFeatureId, { statement: [{ text: '共用政策' }], constrains: [g.featureId, g.ruleId] }))
		expect((await readSemanticNode(engine, 'rule', r.id))!.data.constrains).toEqual([g.featureId, g.ruleId].sort())
		await createSemanticNode(engine, 'story', story([g.featureId]))
	})

	it('writes a Rule whose constrains names its own Feature; validate reports it as an error (11 §2〔推得：D336〕, 21 §4 B, D472)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const created = await createSemanticNode(engine, 'rule', rule(g.featureId, { constrains: [g.otherFeatureId, g.featureId] }))
		const current = (await readSemanticNode(engine, 'rule', g.ruleId))!
		expect((await updateSemanticNode(engine, 'rule', { id: g.ruleId, expectedRevision: current.revision, data: { statement: [{ text: 'X' }], constrains: [g.featureId] } })).ok).toBe(true)
		// 直接用儲存引擎寫也一樣：寫入只檢查 A 級。
		const direct = await engine.collection('rule').create({ parent: g.featureId, rank: 'a2', statement: [{ text: 'X' }], constrains: [g.featureId] })
		// 存放的 constrains 排過序；位置是存放的位置。
		expect(new Set(await inconsistencies(engine))).toEqual(new Set([
			['semantic.constrains_own_parent', created.id, `/constrains/${[g.otherFeatureId, g.featureId].sort().indexOf(g.featureId)}`, 'error'],
			['semantic.constrains_own_parent', g.ruleId, '/constrains/0', 'error'],
			['semantic.constrains_own_parent', direct.id, '/constrains/0', 'error'],
		]))
	})

	it('refuses a target that exists but has a kind the relation does not allow', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const sc = await createSemanticNode(engine, 'scenario', scenario([g.ruleId]))
		// 語意以外的資源：用產品的主題（衍生索引認得的種類；測試用的 `note` 集合不在索引裡，會變成目標不存在）。
		const note = await engine.collection('topic').create({ title: '語意以外的資源', status: 'active' })
		const cases: readonly [string, Promise<unknown>, string, string][] = [
			['story motivates a rule', createSemanticNode(engine, 'story', story([g.ruleId])), '/motivates/0', 'rule'],
			['story motivates a story', createSemanticNode(engine, 'story', story([g.storyId])), '/motivates/0', 'story'],
			['story motivates a scenario', createSemanticNode(engine, 'story', story([sc.id])), '/motivates/0', 'scenario'],
			['scenario demonstrates a story', createSemanticNode(engine, 'scenario', scenario([g.storyId])), '/demonstrates/0', 'story'],
			['scenario demonstrates a scenario', createSemanticNode(engine, 'scenario', scenario([sc.id])), '/demonstrates/0', 'scenario'],
			['scenario demonstrates a non-semantic resource', createSemanticNode(engine, 'scenario', scenario([note.id])), '/demonstrates/0', 'topic'],
			['rule constrains a story', createSemanticNode(engine, 'rule', rule(g.featureId, { constrains: [g.storyId] })), '/constrains/0', 'story'],
			['rule constrains a scenario', createSemanticNode(engine, 'rule', rule(g.featureId, { constrains: [sc.id] })), '/constrains/0', 'scenario'],
		]
		// 寫入不擋（B 級，D472）：每一筆都寫進去，validate 對每一筆報一個種類不對的 error。
		const written = await Promise.all(cases.map(([, attempt]) => attempt as Promise<{ id: string }>))
		const found = await validate(engine)
		for (const [position, [label, , path, kind]] of cases.entries()) {
			const diagnostics = found.filter(item => item.node === written[position]!.id && item.code === 'validation.target_kind')
			expect(diagnostics.map(item => [item.path, item.level]), label).toEqual([[path, 'error']])
			expect(diagnostics[0]!.message, label).toContain(`a ${kind};`)
		}
		expect(await listSemanticNodes(engine, 'story')).toHaveLength(4)
	})

	it('refuses a relation to the node itself, judged on the content being written', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const sc = await createSemanticNode(engine, 'scenario', scenario([g.ruleId]))
		// Scenario 示範它自己：寫入不擋，validate 報種類不對（21 §4 B，D472）。
		expect((await updateSemanticNode(engine, 'scenario', { id: sc.id, expectedRevision: sc.revision, data: scenario([sc.id]) })).ok).toBe(true)
		expect(await inconsistencies(engine)).toEqual([['validation.target_kind', sc.id, '/demonstrates/0', 'error']])
		// Rule 的 constrains 指向自己：`semantic.constrains_self`，validate 才看得到 Rule 自己的 ID。
		const current = (await readSemanticNode(engine, 'rule', g.otherRuleId))!
		expect((await updateSemanticNode(engine, 'rule', { id: g.otherRuleId, expectedRevision: current.revision, data: { statement: [{ text: 'X' }], constrains: [g.otherRuleId] } })).ok).toBe(true)
		expect(await inconsistencies(engine, ['semantic.constrains_self'])).toEqual([['semantic.constrains_self', g.otherRuleId, '/constrains/0', 'error']])
	})

	it('accepts a target that does not exist or is soft-deleted (D110: diagnostics later, not a write refusal), but still checks a soft-deleted target\'s kind', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		await createSemanticNode(engine, 'story', story([missingId()]))
		await createSemanticNode(engine, 'scenario', scenario([missingId(), g.ruleId]))
		const f = (await readSemanticNode(engine, 'feature', g.featureId))!
		expect((await deleteSemanticNode(engine, 'feature', { id: f.id, expectedRevision: f.revision })).ok).toBe(true)
		// 已軟刪除的 Feature 和它的 Rule 仍然存在：種類照樣檢查（D58），種類不對是 validate 的 error（21 §4 B，D472）。
		await createSemanticNode(engine, 'story', story([g.featureId]))
		await createSemanticNode(engine, 'scenario', scenario([g.ruleId]))
		const wrongRule = await createSemanticNode(engine, 'story', story([g.ruleId]))
		const s = (await readSemanticNode(engine, 'story', g.storyId))!
		expect((await deleteSemanticNode(engine, 'story', { id: s.id, expectedRevision: s.revision })).ok).toBe(true)
		const wrongStory = await createSemanticNode(engine, 'scenario', scenario([g.storyId]))
		expect(new Set(await inconsistencies(engine))).toEqual(new Set([
			['validation.target_kind', wrongRule.id, '/motivates/0', 'error'],
			['validation.target_kind', wrongStory.id, '/demonstrates/0', 'error'],
		]))
	})

	it('writes a Rule whose parent does not exist or is not a Feature: the parent is a structural reference checked by validate (11 §2〔推得：D110、D321〕)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const orphan = await createSemanticNode(engine, 'rule', rule(missingId()))
		const misplaced = await createSemanticNode(engine, 'rule', rule(g.storyId))
		expect((await readSemanticNode(engine, 'rule', orphan.id))!.diagnostics).toEqual([])
		expect((await readSemanticNode(engine, 'rule', misplaced.id))!.data.parent).toBe(g.storyId)
	})

	it('does not let an unreadable file elsewhere in the Workspace block the write', async () => {
		const { engine, root } = await openEngine()
		await mkdir(join(root, 'semantic', 'features'), { recursive: true })
		const broken = missingId()
		await writeFile(join(root, 'semantic', 'features', `${broken}.json`), '{ not json')
		await createSemanticNode(engine, 'scenario', scenario([missingId()]))
		// 讀不懂的檔案本身照樣算存在：檔名在 features 裡，所以算 Feature。
		await createSemanticNode(engine, 'story', story([broken]))
		expect((await listSemanticNodes(engine, 'story')).map(item => item.data.motivates)).toEqual([[broken]])
		// Rule 加在它底下也照樣寫得進去（位置只看讀得懂的 Rule）。
		await createSemanticNode(engine, 'rule', rule(broken))
	})

	it('refuses a relation that names the same target twice instead of merging it (D250)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const cases: readonly [Promise<unknown>, string][] = [
			[createSemanticNode(engine, 'story', story([g.featureId, g.featureId])), '/motivates/1'],
			[createSemanticNode(engine, 'scenario', scenario([g.ruleId, g.featureId, g.ruleId])), '/demonstrates/2'],
			[createSemanticNode(engine, 'rule', rule(g.otherFeatureId, { constrains: [g.ruleId, g.ruleId] })), '/constrains/1'],
		]
		for (const [attempt] of cases) attempt.catch(() => undefined)
		for (const [attempt, path] of cases) {
			const error = await refusal(attempt)
			// 位置是呼叫端寫的位置（排序之前）：重複的是第二次出現的那一個。
			expect(error.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.duplicate_relation', path]])
		}
	})

	it('writes a batch whose relation names a node created earlier in it with the wrong kind; validate reports it', async () => {
		// 固定的 ID 產生器：先算出同一批第一個操作會拿到的 ID。
		const source = { now: () => 1_700_000_000_000, random: (bytes: Uint8Array) => { bytes.fill(7) } }
		const ids = createUuidV7Generator(source)
		const preview = createUuidV7Generator(source)
		const { engine } = await openEngine({ generateId: ids })
		const storyId = preview()
		const result = engine.writeBatch([
			{ action: 'create', kind: 'story', data: story([missingId()]) as unknown as JsonObject },
			{ action: 'create', kind: 'scenario', data: scenario([storyId]) as unknown as JsonObject },
		])
		await result
		const [scenarioNode] = await listSemanticNodes(engine, 'scenario')
		expect(await inconsistencies(engine)).toEqual([['validation.target_kind', scenarioNode!.id, '/demonstrates/0', 'error']])
	})

	it('reports a wrong kind whether it was already stored or added by this write (11 §2〔推得：D110、D250〕, D472)', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		// 繞過服務把 Rule 的 constrains 改成指向一個 Story。
		const r = await createSemanticNode(engine, 'rule', rule(g.otherFeatureId, { constrains: [g.featureId] }))
		const path = join(root, 'semantic', 'rules', `${r.id}.json`)
		const stored = JSON.parse(await readFile(path, 'utf8')) as JsonObject
		await writeFile(path, `${JSON.stringify({ ...stored, constrains: [g.storyId] }, null, 2)}\n`)
		const current = (await readSemanticNode(engine, 'rule', r.id))!
		// 原本就在的關係和這次新加的種類不對的關係都不擋寫入，validate 都報（21 §4 B，D472）。
		const kept = await updateSemanticNode(engine, 'rule', { id: r.id, expectedRevision: current.revision, data: { statement: [{ text: '改過' }], constrains: [g.storyId] } })
		expect(kept.ok).toBe(true)
		const revision = kept.ok ? kept.revision : current.revision
		const sc = await createSemanticNode(engine, 'scenario', scenario([g.ruleId]))
		expect((await updateSemanticNode(engine, 'rule', { id: r.id, expectedRevision: revision, data: { statement: [{ text: '改過' }], constrains: [g.storyId, sc.id] } })).ok).toBe(true)
		const stored2 = [g.storyId, sc.id].sort()
		expect(new Set(await inconsistencies(engine))).toEqual(new Set([
			['validation.target_kind', r.id, `/constrains/${stored2.indexOf(g.storyId)}`, 'error'],
			['validation.target_kind', r.id, `/constrains/${stored2.indexOf(sc.id)}`, 'error'],
		]))
	})
})

describe('semantic writes follow revision CAS (20 §7, D134)', () => {
	it('refuses an update with a stale revision and leaves the file unchanged; the current revision succeeds', async () => {
		const { engine, root } = await openEngine()
		const created = await createSemanticNode(engine, 'story', story([missingId()]))
		const first = await updateSemanticNode(engine, 'story', { id: created.id, expectedRevision: created.revision, data: story(created.data.motivates, { title: '第一次修改' }) })
		if (!first.ok) throw new Error('unexpected conflict')
		const path = join(root, 'semantic', 'stories', `${created.id}.json`)
		const before = await readFile(path, 'utf8')
		const stale = await updateSemanticNode(engine, 'story', { id: created.id, expectedRevision: created.revision, data: story(created.data.motivates, { title: '用舊的 revision' }) })
		expect(stale).toEqual({ ok: false, conflict: { code: 'revision_conflict', currentRevision: first.revision } })
		expect(await readFile(path, 'utf8')).toBe(before)
		expect((await readSemanticNode(engine, 'story', created.id))!.data.title).toBe('第一次修改')
	})

	it('lets exactly one of two concurrent updates of a Rule with the same expected revision win (a Rule has its own revision, D321)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const created = (await readSemanticNode(engine, 'rule', g.ruleId))!
		const write = (statement: string) => updateSemanticNode(engine, 'rule', { id: created.id, expectedRevision: created.revision, data: { statement: [{ text: statement }] } })
		const results = await Promise.all([write('甲'), write('乙')])
		expect(results.filter(result => result.ok)).toHaveLength(1)
		expect(results.filter(result => !result.ok)).toEqual([{ ok: false, conflict: { code: 'revision_conflict', currentRevision: expect.any(String) as unknown as ResourceRevision } }])
		const winner = results.find(result => result.ok)!
		expect((await readSemanticNode(engine, 'rule', created.id))!.revision).toBe(winner.ok ? winner.revision : undefined)
		// 改一條 Rule 不改它的 Feature 或另一條 Rule。
		const featureBefore = (await readSemanticNode(engine, 'feature', g.featureId))!.revision
		const other = (await readSemanticNode(engine, 'rule', g.otherRuleId))!
		await write('丙').catch(() => undefined)
		expect((await readSemanticNode(engine, 'feature', g.featureId))!.revision).toBe(featureBefore)
		expect((await readSemanticNode(engine, 'rule', g.otherRuleId))!.revision).toBe(other.revision)
	})

	it('reports a missing or soft-deleted node with the storage engine\'s codes', async () => {
		const { engine } = await openEngine()
		const created = await createSemanticNode(engine, 'story', story([missingId()]))
		await expect(updateSemanticNode(engine, 'story', { id: missingId(), expectedRevision: created.revision, data: story([missingId()]) })).rejects.toMatchObject({ code: 'persistence.resource_not_found' })
		const deleted = await deleteSemanticNode(engine, 'story', { id: created.id, expectedRevision: created.revision })
		if (!deleted.ok) throw new Error('unexpected conflict')
		// revision 不對時先回報衝突（和儲存引擎同樣的順序），不論節點有沒有被刪除、內容合不合法。
		expect(await updateSemanticNode(engine, 'story', { id: created.id, expectedRevision: created.revision, data: { title: '' } as never })).toEqual({ ok: false, conflict: { code: 'revision_conflict', currentRevision: deleted.revision } })
		const error = await updateSemanticNode(engine, 'story', { id: created.id, expectedRevision: deleted.revision, data: story([missingId()]) }).catch((caught: unknown) => caught)
		expect(error).toBeInstanceOf(PersistenceError)
		expect(error).toMatchObject({ code: 'persistence.resource_deleted' })
	})

	it('checks the revision before the content in the storage engine: a stale write with invalid content is a conflict', async () => {
		const { engine } = await openEngine()
		const created = await createSemanticNode(engine, 'scenario', scenario([missingId()]))
		const updated = await updateSemanticNode(engine, 'scenario', { id: created.id, expectedRevision: created.revision, data: scenario(created.data.demonstrates, { title: '第二版' }) })
		if (!updated.ok) throw new Error('unexpected conflict')
		const invalid = { title: '', when: [], then: [{ text: [{ text: 'x' }] }], demonstrates: [] }
		expect(await engine.collection('scenario').update({ id: created.id, expectedRevision: created.revision, data: invalid })).toEqual({ ok: false, conflict: { code: 'revision_conflict', currentRevision: updated.revision } })
		expect(await updateSemanticNode(engine, 'scenario', { id: created.id, expectedRevision: created.revision, data: invalid as never })).toEqual({ ok: false, conflict: { code: 'revision_conflict', currentRevision: updated.revision } })
	})
})

describe('diagnostic paths point at what the caller wrote (11 §2, D250)', () => {
	it('reports duplicate relations at the caller\'s index, before relation targets are sorted; a wrong kind is reported by validate at the stored position', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		// UUIDv7 依建立順序遞增：Story 的 ID 比 Feature 的大，排序之後順序相反。
		expect(g.storyId > g.featureId && g.storyId > g.ruleId).toBe(true)
		// 種類錯誤是 B 級（D472）：寫入不擋，validate 報在存放的位置（排序之後，Story 在後面）。
		const a = await createSemanticNode(engine, 'story', story([g.storyId, g.featureId]))
		const b = await createSemanticNode(engine, 'rule', rule(g.otherFeatureId, { constrains: [g.storyId, g.ruleId] }))
		expect(new Set(await inconsistencies(engine))).toEqual(new Set([
			['validation.target_kind', a.id, '/motivates/1', 'error'],
			['validation.target_kind', b.id, '/constrains/1', 'error'],
		]))
		// 重複（排序之前檢查）：第二次出現的位置，排序之後它會在別的位置。
		expect((await refusal(createSemanticNode(engine, 'scenario', scenario([g.ruleId, g.ruleId, g.featureId])))).diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.duplicate_relation', '/demonstrates/1']])
		// 寫進去的內容仍然排序。
		const written = await createSemanticNode(engine, 'scenario', scenario([g.ruleId, g.featureId]))
		expect((await readSemanticNode(engine, 'scenario', written.id))!.data.demonstrates).toEqual([g.featureId, g.ruleId].sort())
	})
})

describe('Rules are soft-deleted like any resource (D58, D321)', () => {
	it('keeps a deleted Rule in its own file with its content and restores it with the same ID, without touching its Feature (F-01 acceptance 5)', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		const featureBytes = await readFile(join(root, 'semantic', 'features', `${g.featureId}.json`), 'utf8')
		const current = (await readSemanticNode(engine, 'rule', g.ruleId))!
		const deleted = await deleteSemanticNode(engine, 'rule', { id: g.ruleId, expectedRevision: current.revision })
		if (!deleted.ok) throw new Error('unexpected conflict')
		expect(JSON.parse(await readFile(join(root, 'semantic', 'rules', `${g.ruleId}.json`), 'utf8'))).toEqual({ id: g.ruleId, deleted: true, ...current.data })
		expect((await rulesOf(engine, g.featureId)).map(item => item.id)).toEqual([g.otherRuleId])
		expect((await rulesOf(engine, g.featureId, { includeDeleted: true })).map(item => item.id)).toEqual([g.ruleId, g.otherRuleId])
		expect(await readFile(join(root, 'semantic', 'features', `${g.featureId}.json`), 'utf8')).toBe(featureBytes)
		const restored = await engine.collection('rule').restore({ id: g.ruleId, expectedRevision: deleted.revision })
		expect(restored.ok).toBe(true)
		expect((await rulesOf(engine, g.featureId)).map(item => item.id)).toEqual([g.ruleId, g.otherRuleId])
	})

	it('accepts a relation to a deleted Rule; a wrong kind is written and reported by validate (D110, D250, D472)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const current = (await readSemanticNode(engine, 'rule', g.ruleId))!
		expect((await deleteSemanticNode(engine, 'rule', { id: g.ruleId, expectedRevision: current.revision })).ok).toBe(true)
		await createSemanticNode(engine, 'scenario', scenario([g.ruleId]))
		await createSemanticNode(engine, 'rule', rule(g.otherFeatureId, { constrains: [g.ruleId] }))
		const wrong = await createSemanticNode(engine, 'story', story([g.ruleId]))
		expect(await inconsistencies(engine)).toEqual([['validation.target_kind', wrong.id, '/motivates/0', 'error']])
	})

	it('runs a collection\'s validate on create and update only, not on soft delete or restore', async () => {
		const calls: string[] = []
		const checked = { kind: 'checked', directory: 'checked', validate: ({ data }: { data: JsonObject }) => { calls.push(String(data.title)) } }
		const { engine } = await openEngine({ collections: [checked] })
		const created = await engine.collection('checked').create({ title: 'create' })
		const updated = await engine.collection('checked').update({ id: created.id, expectedRevision: created.revision, data: { title: 'update' } })
		if (!updated.ok) throw new Error('unexpected conflict')
		const deleted = await engine.collection('checked').delete({ id: created.id, expectedRevision: updated.revision })
		if (!deleted.ok) throw new Error('unexpected conflict')
		expect((await engine.collection('checked').restore({ id: created.id, expectedRevision: deleted.revision })).ok).toBe(true)
		expect(calls).toEqual(['create', 'update'])
	})
})

describe('titles and step text are a single line (11 §2, D165, D253)', () => {
	// 「一行」不含任何換行字元，包括 U+2028、U+2029（11 §2〔推得：D165〕，spec-tool 也拒絕）；Feature 的 title 也只能一行（D253）。
	const breaks = ['\n', '\r', '\r\n', '\v', '\f', '\u0085', ' ', ' ']

	it('refuses a Feature or Scenario title, or a step, that spans more than one line', async () => {
		const { engine } = await openEngine()
		const f = await createSemanticNode(engine, 'feature', feature())
		const at = (path: string) => [expect.objectContaining({ code: 'semantic.invalid_value', path })]
		for (const line of breaks) {
			const label = JSON.stringify(line)
			expect((await refusal(createSemanticNode(engine, 'feature', feature({ title: `第一行${line}第二行` })))).diagnostics, label).toEqual(at('/title'))
			expect((await refusal(createSemanticNode(engine, 'scenario', scenario([f.id], { title: `A${line}B` })))).diagnostics, label).toEqual(at('/title'))
			expect((await refusal(createSemanticNode(engine, 'scenario', scenario([f.id], { when: [{ text: [{ text: `a${line}b` }] }], then: [{ text: [{ text: 'c' }] }] })))).diagnostics, label).toEqual(at('/when/0/text/0/text'))
			// 每一段、每一個文字片段都檢查（F-06 驗收 4；11 §2「一行」〔推得：D165、D331〕）。
			expect((await refusal(createSemanticNode(engine, 'scenario', scenario([f.id], { given: [{ text: [{ text: 'a' }, { ref: missingId() }, { text: `${line}b` }] }] })))).diagnostics, label).toEqual(at('/given/0/text/2/text'))
		}
		// summary、statement 和 notes 可以有好幾行。
		const multi = await createSemanticNode(engine, 'feature', { title: 'F', summary: '一\n二' })
		expect(multi.data.summary).toBe('一\n二')
		const statement = await createSemanticNode(engine, 'rule', rule(f.id, { statement: [{ text: '一\n二' }], notes: '一\n二' }))
		expect(statement.data.statement).toEqual([{ text: '一\n二' }])
	})
})
