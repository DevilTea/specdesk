import { mkdir, readFile, writeFile } from 'node:fs/promises'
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
	updateSemanticNode,
	type SemanticInput,
} from '../src/platform/semantic/nodes'
import { isValidStepOrder, SemanticValidationError, type StepKeyword } from '../src/platform/semantic/schema'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { makeStorageProject, NOTES } from './support/storage-project'

// 驗收依據（P1-01，docs/plan/phase-1.md）：「步驟順序不合法、關係目標種類不對、重複關係在寫入時拒絕（D250）；寫入照 revision CAS；
// 寫到語意節點的變更集算 `semantic` 分類」。變更集那一點在 platform-projects-semantic.test.ts。其他行為照 RFC：
// - 11 §2（D165，沿用 spec-tool）：六種節點和欄位、Rule 內嵌在 Feature、Clause 內嵌在 Contract；三種關係和允許的目標種類
//   （motivates Story → Feature；demonstrates Scenario → Rule、Clause、Feature、Contract；constrains Contract → Feature、
//   Clause → Feature 或 Rule，research/spec-tool.md）；Gherkin 步驟 `Given* → When+ → Then+`、每一步一行。
// - D66：步驟關鍵字不帶語言（`given`、`when`、`then`）。D69：每個節點都有不屬於規格的 `notes`。D84：Rule 的「不需要 UI」。
// - D110、D250：目標不存在、已軟刪除不擋寫入；目標存在但種類不對、同一個關係重複在寫入時拒絕。
// - 20 §2、§3、D57、D134：每個節點一個檔案、ID 由工具配發（內嵌的 Rule、Clause 也是），呼叫端不能指定。D58：軟刪除。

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

const story = (motivates: readonly string[], extra: Partial<SemanticInput['story']> = {}): SemanticInput['story'] => ({ title: '撰寫規格', actor: 'PM', goal: '寫下需求', value: '團隊有共同的依據', motivates, ...extra })
const feature = (rules: SemanticInput['feature']['rules'] = [{ statement: '標題必填' }]): SemanticInput['feature'] => ({ title: '變更集', summary: '開、寫、merge', rules })
const contract = (constrains: readonly string[], clauses: SemanticInput['contract']['clauses'] = [{ statement: 'CLI 回傳 JSON' }]): SemanticInput['contract'] => ({ title: 'CLI', summary: 'specdesk CLI', constrains, clauses })
const steps = (...keywords: StepKeyword[]): SemanticInput['scenario']['steps'] => keywords.map((keyword, index) => ({ keyword, text: `第 ${index + 1} 步` }))
const scenario = (demonstrates: readonly string[], extra: Partial<SemanticInput['scenario']> = {}): SemanticInput['scenario'] => ({ title: '開一個變更集', steps: steps('given', 'when', 'then'), demonstrates, ...extra })

/** 一個 Feature（帶兩條 Rule）和一個 Contract（帶一條 Clause），當關係的目標。 */
async function graph(engine: FileNativePersistence) {
	const f = await createSemanticNode(engine, 'feature', feature([{ statement: '標題必填' }, { statement: '標題不超過 200 字' }]))
	const c = await createSemanticNode(engine, 'contract', contract([f.id]))
	const s = await createSemanticNode(engine, 'story', story([f.id]))
	return { featureId: f.id, ruleId: f.data.rules[0]!.id, otherRuleId: f.data.rules[1]!.id, contractId: c.id, clauseId: c.data.clauses[0]!.id, storyId: s.id }
}

/** 一個沒有被任何資源使用的 UUIDv7（目標不存在）。 */
const missingId = () => createUuidV7Generator()()

describe('semantic node storage (11 §2, 20 §2, D57, D59, D134)', () => {
	it('stores each node in its own JSON file under semantic/, with tool-assigned IDs for the node and its embedded Rules and Clauses', async () => {
		const { engine, root } = await openEngine()
		const { featureId, ruleId, otherRuleId, contractId, clauseId, storyId } = await graph(engine)
		const created = await createSemanticNode(engine, 'scenario', scenario([ruleId, featureId]))
		for (const id of [featureId, ruleId, otherRuleId, contractId, clauseId, storyId, created.id]) expect(isUuidV7(id)).toBe(true)
		expect(new Set([featureId, ruleId, otherRuleId, contractId, clauseId, storyId, created.id]).size).toBe(7)
		for (const [directory, id] of [['stories', storyId], ['features', featureId], ['contracts', contractId], ['scenarios', created.id]] as const) {
			const bytes = await readFile(join(root, 'semantic', directory, `${id}.json`), 'utf8')
			expect(JSON.parse(bytes)).toMatchObject({ id })
			expect(bytes.endsWith('}\n')).toBe(true)
		}
		// Rule 內嵌在 Feature 的檔案裡，依寫入的順序；Clause 內嵌在 Contract 裡（11 §2）。
		const stored = JSON.parse(await readFile(join(root, 'semantic', 'features', `${featureId}.json`), 'utf8')) as { rules: { id: string; statement: string }[] }
		expect(stored.rules).toEqual([{ id: ruleId, statement: '標題必填' }, { id: otherRuleId, statement: '標題不超過 200 字' }])
		// 步驟以 JSON 儲存，關鍵字不帶語言（D66）；關係目標依 ID 排序，同樣的內容寫出同樣的位元組。
		const read = await readSemanticNode(engine, 'scenario', created.id)
		expect(read).toMatchObject({ kind: 'scenario', deleted: false, diagnostics: [], data: { steps: [{ keyword: 'given', text: '第 1 步' }, { keyword: 'when', text: '第 2 步' }, { keyword: 'then', text: '第 3 步' }], demonstrates: [featureId, ruleId].sort() } })
		expect((await listSemanticNodes(engine, 'story')).map(item => item.id)).toEqual([storyId])
	})

	it('assigns the semantic category to every semantic collection (22 §1.1, D130)', () => {
		expect(SEMANTIC_COLLECTIONS.map(collection => [collection.kind, collection.directory, categoryOfResource(collection.kind)])).toEqual([
			['story', 'semantic/stories', 'semantic'],
			['feature', 'semantic/features', 'semantic'],
			['contract', 'semantic/contracts', 'semantic'],
			['scenario', 'semantic/scenarios', 'semantic'],
		])
	})

	it('keeps embedded IDs on update, gives new embedded nodes new IDs, and never takes an embedded ID from the caller (D57, D134)', async () => {
		const { engine } = await openEngine()
		const created = await createSemanticNode(engine, 'feature', feature([{ statement: 'A' }, { statement: 'B' }]))
		const [a, b] = created.data.rules
		// 重排、改內容、新增：保留原本的 ID，新的 Rule 拿到新的 ID。
		const updated = await updateSemanticNode(engine, 'feature', { id: created.id, expectedRevision: created.revision, data: feature([{ id: b!.id, statement: 'B2' }, { statement: 'C' }, { id: a!.id, statement: 'A' }]) })
		if (!updated.ok) throw new Error('unexpected conflict')
		expect(updated.data.rules.map(rule => rule.statement)).toEqual(['B2', 'C', 'A'])
		expect(updated.data.rules[0]!.id).toBe(b!.id)
		expect(updated.data.rules[2]!.id).toBe(a!.id)
		expect(isUuidV7(updated.data.rules[1]!.id)).toBe(true)
		expect([a!.id, b!.id]).not.toContain(updated.data.rules[1]!.id)
		// 不是這個 Feature 的 Rule 的 ID：拒絕。
		const foreign = missingId()
		expect((await refusal(updateSemanticNode(engine, 'feature', { id: created.id, expectedRevision: updated.revision, data: feature([...updated.data.rules, { id: foreign, statement: 'X' }]) }))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.unknown_node_id', path: '/rules/3/id' })])
		// 建立時帶 ID：拒絕。
		expect((await refusal(createSemanticNode(engine, 'contract', contract([created.id], [{ id: foreign, statement: 'X' }])))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.id_assigned_by_caller', path: '/clauses/0/id' })])
		expect((await readSemanticNode(engine, 'feature', created.id))!.revision).toBe(updated.revision)
		expect(await listSemanticNodes(engine, 'contract')).toEqual([])
	})

	it('validates every write through the storage engine, not only the service functions (11 §2, D250)', async () => {
		const { engine } = await openEngine()
		const ruleId = missingId()
		// 直接用儲存引擎寫：同一個 Feature 裡重複的 Rule ID、和 Feature 本身相同的 ID、不是 UUIDv7 的 ID 都拒絕。
		expect((await refusal(engine.collection('feature').create({ title: 'F', summary: 'S', rules: [{ id: ruleId, statement: 'A' }, { id: ruleId, statement: 'B' }, { id: 'rule-1', statement: 'C' }] }))).diagnostics.map(item => [item.code, item.path])).toEqual([
			['semantic.duplicate_node_id', '/rules/1/id'],
			['semantic.invalid_id', '/rules/2/id'],
		])
		expect((await refusal(engine.collection('scenario').create({ title: 'S', steps: [{ keyword: 'then', text: 'x' }, { keyword: 'when', text: 'y' }], demonstrates: [missingId()] }))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.step_order' })])
		expect(await engine.collection('feature').list({ includeDeleted: true })).toEqual([])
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
			['feature without rules', createSemanticNode(engine, 'feature', { title: 'T', summary: 'S' } as never), [['semantic.required', '/rules']]],
			['rule without statement', createSemanticNode(engine, 'feature', feature([{ statement: '' }])), [['semantic.required', '/rules/0/statement']]],
			['contract without constrains', createSemanticNode(engine, 'contract', { title: 'T', summary: 'S', clauses: [] } as never), [['semantic.required', '/constrains']]],
			['clause with empty constrains override', createSemanticNode(engine, 'contract', contract([target], [{ statement: 'X', constrains: [] }])), [['semantic.required', '/clauses/0/constrains']]],
			['scenario without demonstrates', createSemanticNode(engine, 'scenario', scenario([])), [['semantic.required', '/demonstrates']]],
			['scenario with a two-line step', createSemanticNode(engine, 'scenario', scenario([target], { steps: [{ keyword: 'when', text: 'a\nb' }, { keyword: 'then', text: 'c' }] })), [['semantic.invalid_value', '/steps/0/text']]],
			['scenario with a two-line title', createSemanticNode(engine, 'scenario', scenario([target], { title: 'a\r\nb' })), [['semantic.invalid_value', '/title']]],
			['scenario step with an English keyword', createSemanticNode(engine, 'scenario', scenario([target], { steps: [{ keyword: 'When' as never, text: 'a' }, { keyword: 'then', text: 'b' }] })), [['semantic.invalid_value', '/steps/0/keyword']]],
			['scenario step with a Chinese keyword', createSemanticNode(engine, 'scenario', scenario([target], { steps: [{ keyword: '當' as never, text: 'a' }, { keyword: 'then', text: 'b' }] })), [['semantic.invalid_value', '/steps/0/keyword']]],
			['scenario step with an And keyword', createSemanticNode(engine, 'scenario', scenario([target], { steps: [{ keyword: 'when', text: 'a' }, { keyword: 'and' as never, text: 'b' }, { keyword: 'then', text: 'c' }] })), [['semantic.invalid_value', '/steps/1/keyword']]],
			['relation target that is not a UUIDv7', createSemanticNode(engine, 'story', story(['FEATURE-1'])), [['semantic.invalid_id', '/motivates/0']]],
			['notes that are not text', createSemanticNode(engine, 'feature', { ...feature([{ statement: 'A', notes: 3 as never }]) }), [['semantic.invalid_value', '/rules/0/notes']]],
			['uiNotNeeded that is not a boolean', createSemanticNode(engine, 'feature', feature([{ statement: 'A', uiNotNeeded: 'yes' as never }])), [['semantic.invalid_value', '/rules/0/uiNotNeeded']]],
		]
		for (const [label, attempt, expected] of cases) {
			const error = await refusal(attempt)
			expect(error.diagnostics.map(item => [item.code, item.path]), label).toEqual(expected)
		}
		for (const kind of ['story', 'feature', 'contract', 'scenario'] as const) expect(await listSemanticNodes(engine, kind, { includeDeleted: true })).toEqual([])
	})

	it('keeps notes on all six node kinds and the "no UI needed" flag on Rules only as true (D69, D84)', async () => {
		const { engine } = await openEngine()
		const f = await createSemanticNode(engine, 'feature', { ...feature([{ statement: 'A', uiNotNeeded: true, notes: '後端的檢查' }, { statement: 'B', uiNotNeeded: false }]), notes: 'Feature 的備註' })
		expect(f.data.rules.map(rule => rule.uiNotNeeded)).toEqual([true, undefined])
		expect((await readSemanticNode(engine, 'feature', f.id))!.data).toEqual({ title: '變更集', summary: '開、寫、merge', notes: 'Feature 的備註', rules: [{ id: f.data.rules[0]!.id, statement: 'A', uiNotNeeded: true, notes: '後端的檢查' }, { id: f.data.rules[1]!.id, statement: 'B' }] })
		const c = await createSemanticNode(engine, 'contract', { ...contract([f.id], [{ statement: 'X', notes: 'Clause 的備註' }]), notes: 'Contract 的備註' })
		const s = await createSemanticNode(engine, 'story', story([f.id], { notes: 'Story 的備註' }))
		const sc = await createSemanticNode(engine, 'scenario', scenario([f.id], { notes: 'Scenario 的備註' }))
		expect((await readSemanticNode(engine, 'contract', c.id))!.data).toMatchObject({ notes: 'Contract 的備註', clauses: [{ notes: 'Clause 的備註' }] })
		expect((await readSemanticNode(engine, 'story', s.id))!.data.notes).toBe('Story 的備註')
		expect((await readSemanticNode(engine, 'scenario', sc.id))!.data.notes).toBe('Scenario 的備註')
		// 「不需要 UI」是 Rule 的欄位（D84），Clause 沒有。
		expect((await refusal(createSemanticNode(engine, 'contract', contract([f.id], [{ statement: 'X', uiNotNeeded: true } as never])))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.unknown_field', path: '/clauses/0/uiNotNeeded' })])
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

describe('Gherkin step order is refused at write time (11 §2, D250)', () => {
	it('accepts Given* → When+ → Then+ and refuses every other order', async () => {
		const { engine } = await openEngine()
		const target = missingId()
		const valid: StepKeyword[][] = [['when', 'then'], ['given', 'when', 'then'], ['given', 'given', 'when', 'when', 'then', 'then']]
		const invalid: StepKeyword[][] = [[], ['given'], ['when'], ['then'], ['given', 'when'], ['given', 'then'], ['then', 'when'], ['when', 'given', 'then'], ['given', 'when', 'then', 'given'], ['when', 'then', 'when', 'then'], ['given', 'then', 'when', 'then']]
		for (const keywords of valid) {
			expect(isValidStepOrder(keywords), keywords.join(',')).toBe(true)
			await createSemanticNode(engine, 'scenario', scenario([target], { steps: steps(...keywords) }))
		}
		for (const keywords of invalid) {
			expect(isValidStepOrder(keywords), keywords.join(',')).toBe(false)
			const error = await refusal(createSemanticNode(engine, 'scenario', scenario([target], { steps: steps(...keywords) })))
			expect(error.diagnostics, keywords.join(',')).toEqual([expect.objectContaining({ code: 'semantic.step_order', path: '/steps' })])
		}
		expect(await listSemanticNodes(engine, 'scenario')).toHaveLength(valid.length)
	})

	it('refuses an update that breaks the order and leaves the stored Scenario as it was', async () => {
		const { engine } = await openEngine()
		const created = await createSemanticNode(engine, 'scenario', scenario([missingId()]))
		await refusal(updateSemanticNode(engine, 'scenario', { id: created.id, expectedRevision: created.revision, data: scenario(created.data.demonstrates, { steps: steps('then', 'when') }) }))
		expect((await readSemanticNode(engine, 'scenario', created.id))!.revision).toBe(created.revision)
	})
})

describe('relation targets are checked at write time (11 §2, 21 §3–§4, D110, D250)', () => {
	it('accepts the allowed target kinds of motivates, demonstrates and constrains', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		await createSemanticNode(engine, 'scenario', scenario([g.ruleId, g.clauseId, g.featureId, g.contractId]))
		await createSemanticNode(engine, 'contract', contract([g.featureId], [{ statement: 'X', constrains: [g.featureId, g.ruleId] }]))
		await createSemanticNode(engine, 'story', story([g.featureId]))
	})

	it('refuses a target that exists but has a kind the relation does not allow', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const sc = await createSemanticNode(engine, 'scenario', scenario([g.ruleId]))
		const note = await engine.collection('note').create({ title: '語意以外的資源' })
		const cases: readonly [string, Promise<unknown>, string, string][] = [
			['story motivates a rule', createSemanticNode(engine, 'story', story([g.ruleId])), '/motivates/0', 'rule'],
			['story motivates a story', createSemanticNode(engine, 'story', story([g.storyId])), '/motivates/0', 'story'],
			['story motivates a contract', createSemanticNode(engine, 'story', story([g.contractId])), '/motivates/0', 'contract'],
			['story motivates a scenario', createSemanticNode(engine, 'story', story([sc.id])), '/motivates/0', 'scenario'],
			['story motivates a clause', createSemanticNode(engine, 'story', story([g.clauseId])), '/motivates/0', 'clause'],
			['scenario demonstrates a story', createSemanticNode(engine, 'scenario', scenario([g.storyId])), '/demonstrates/0', 'story'],
			['scenario demonstrates a scenario', createSemanticNode(engine, 'scenario', scenario([sc.id])), '/demonstrates/0', 'scenario'],
			['scenario demonstrates a non-semantic resource', createSemanticNode(engine, 'scenario', scenario([note.id])), '/demonstrates/0', 'note'],
			['contract constrains a rule', createSemanticNode(engine, 'contract', contract([g.ruleId])), '/constrains/0', 'rule'],
			['contract constrains a contract', createSemanticNode(engine, 'contract', contract([g.contractId])), '/constrains/0', 'contract'],
			['clause constrains a clause', createSemanticNode(engine, 'contract', contract([g.featureId], [{ statement: 'X', constrains: [g.clauseId] }])), '/clauses/0/constrains/0', 'clause'],
			['clause constrains a story', createSemanticNode(engine, 'contract', contract([g.featureId], [{ statement: 'X', constrains: [g.storyId] }])), '/clauses/0/constrains/0', 'story'],
		]
		for (const [label, attempt, path, kind] of cases) {
			const error = await refusal(attempt)
			expect(error.diagnostics, label).toEqual([expect.objectContaining({ code: 'semantic.relation_target_kind', path })])
			expect(error.diagnostics[0]!.message, label).toContain(`cannot target a ${kind}`)
		}
		expect((await listSemanticNodes(engine, 'story')).map(item => item.id)).toEqual([g.storyId])
		expect((await listSemanticNodes(engine, 'scenario')).map(item => item.id)).toEqual([sc.id])
		expect((await listSemanticNodes(engine, 'contract')).map(item => item.id)).toEqual([g.contractId])
	})

	it('refuses a relation to the node itself or to a sibling in the same file, judged on the content being written', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const sc = await createSemanticNode(engine, 'scenario', scenario([g.ruleId]))
		// Scenario 示範它自己。
		const self = await refusal(updateSemanticNode(engine, 'scenario', { id: sc.id, expectedRevision: sc.revision, data: scenario([sc.id]) }))
		expect(self.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.relation_target_kind', path: '/demonstrates/0' })])
		// Contract 約束它自己；Clause 約束同一個 Contract 裡的另一條 Clause（只存在於這次寫入的內容裡）。
		const current = (await readSemanticNode(engine, 'contract', g.contractId))!
		const own = await refusal(updateSemanticNode(engine, 'contract', { id: g.contractId, expectedRevision: current.revision, data: contract([g.contractId], [{ id: g.clauseId, statement: 'X' }]) }))
		expect(own.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.relation_target_kind', path: '/constrains/0' })])
		const sibling = await refusal(updateSemanticNode(engine, 'contract', { id: g.contractId, expectedRevision: current.revision, data: contract([g.featureId], [{ id: g.clauseId, statement: 'A' }, { statement: 'B', constrains: [g.clauseId] }]) }))
		expect(sibling.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.relation_target_kind', path: '/clauses/1/constrains/0' })])
		expect((await readSemanticNode(engine, 'contract', g.contractId))!.revision).toBe(current.revision)
	})

	it('accepts a target that does not exist or is soft-deleted (D110: diagnostics later, not a write refusal), but still checks a soft-deleted target\'s kind', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		await createSemanticNode(engine, 'story', story([missingId()]))
		await createSemanticNode(engine, 'scenario', scenario([missingId(), g.ruleId]))
		const f = (await readSemanticNode(engine, 'feature', g.featureId))!
		expect((await deleteSemanticNode(engine, 'feature', { id: f.id, expectedRevision: f.revision })).ok).toBe(true)
		// 已軟刪除的 Feature 和它內嵌的 Rule 仍然存在：種類對就接受，種類不對照樣拒絕（D58）。
		await createSemanticNode(engine, 'story', story([g.featureId]))
		await createSemanticNode(engine, 'scenario', scenario([g.ruleId]))
		expect((await refusal(createSemanticNode(engine, 'story', story([g.ruleId])))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.relation_target_kind' })])
		const s = (await readSemanticNode(engine, 'story', g.storyId))!
		expect((await deleteSemanticNode(engine, 'story', { id: s.id, expectedRevision: s.revision })).ok).toBe(true)
		expect((await refusal(createSemanticNode(engine, 'scenario', scenario([g.storyId])))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.relation_target_kind' })])
	})

	it('does not let an unreadable file elsewhere in the Workspace block the write', async () => {
		const { engine, root } = await openEngine()
		await mkdir(join(root, 'semantic', 'features'), { recursive: true })
		const broken = missingId()
		await writeFile(join(root, 'semantic', 'features', `${broken}.json`), '{ not json')
		// 找內嵌節點時要掃過所有 Feature：讀不懂的那一個略過，目標當成不存在。
		await createSemanticNode(engine, 'scenario', scenario([missingId()]))
		// 讀不懂的檔案本身照樣算存在：檔名在 features 裡，所以算 Feature。
		await createSemanticNode(engine, 'story', story([broken]))
		expect((await listSemanticNodes(engine, 'story')).map(item => item.data.motivates)).toEqual([[broken]])
	})

	it('refuses a relation that names the same target twice instead of merging it (D250)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const cases: readonly [Promise<unknown>, string][] = [
			[createSemanticNode(engine, 'story', story([g.featureId, g.featureId])), '/motivates/1'],
			[createSemanticNode(engine, 'scenario', scenario([g.ruleId, g.featureId, g.ruleId])), '/demonstrates/2'],
			[createSemanticNode(engine, 'contract', contract([g.featureId, g.featureId])), '/constrains/1'],
			[createSemanticNode(engine, 'contract', contract([g.featureId], [{ statement: 'X', constrains: [g.ruleId, g.ruleId] }])), '/clauses/0/constrains/1'],
		]
		for (const [attempt, path] of cases) {
			const error = await refusal(attempt)
			// 位置是呼叫端寫的位置（排序之前）：重複的是第二次出現的那一個。
			expect(error.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.duplicate_relation', path]])
		}
		// 不同的目標、Clause 覆寫和 Contract 的範圍相同都不算重複。
		await createSemanticNode(engine, 'contract', contract([g.featureId], [{ statement: 'X', constrains: [g.featureId] }]))
	})

	it('sees operations earlier in the same batch when it checks a target kind, and writes nothing when one is refused', async () => {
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
		const error = await refusal(result)
		expect(error.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.relation_target_kind', path: '/demonstrates/0' })])
		expect(await listSemanticNodes(engine, 'story', { includeDeleted: true })).toEqual([])
		expect(await listSemanticNodes(engine, 'scenario', { includeDeleted: true })).toEqual([])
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

	it('lets exactly one of two concurrent updates with the same expected revision win', async () => {
		const { engine } = await openEngine()
		const created = await createSemanticNode(engine, 'feature', feature())
		const write = (statement: string) => updateSemanticNode(engine, 'feature', { id: created.id, expectedRevision: created.revision, data: feature([{ id: created.data.rules[0]!.id, statement }]) })
		const results = await Promise.all([write('甲'), write('乙')])
		expect(results.filter(result => result.ok)).toHaveLength(1)
		expect(results.filter(result => !result.ok)).toEqual([{ ok: false, conflict: { code: 'revision_conflict', currentRevision: expect.any(String) as unknown as ResourceRevision } }])
		const winner = results.find(result => result.ok)!
		expect((await readSemanticNode(engine, 'feature', created.id))!.revision).toBe(winner.ok ? winner.revision : undefined)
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
		const invalid = { title: '', steps: [{ keyword: 'then', text: 'x' }], demonstrates: [] }
		expect(await engine.collection('scenario').update({ id: created.id, expectedRevision: created.revision, data: invalid })).toEqual({ ok: false, conflict: { code: 'revision_conflict', currentRevision: updated.revision } })
		expect(await updateSemanticNode(engine, 'scenario', { id: created.id, expectedRevision: created.revision, data: invalid as never })).toEqual({ ok: false, conflict: { code: 'revision_conflict', currentRevision: updated.revision } })
	})
})

describe('diagnostic paths point at what the caller wrote (11 §2, D250)', () => {
	it('reports relation errors at the caller\'s index, before relation targets are sorted', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		// UUIDv7 依建立順序遞增：Story 的 ID 比 Feature 的大，排序之後順序相反。
		expect(g.storyId > g.featureId && g.contractId > g.featureId && g.storyId > g.ruleId).toBe(true)
		// 種類錯誤（儲存引擎回報、換回排序前的位置）：服務函式和直接用儲存引擎寫都指向呼叫端的第 0 個。
		expect((await refusal(createSemanticNode(engine, 'story', story([g.storyId, g.featureId])))).diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.relation_target_kind', '/motivates/0']])
		expect((await refusal(engine.collection('story').create({ ...story([g.storyId, g.featureId]) } as unknown as JsonObject))).diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.relation_target_kind', '/motivates/0']])
		expect((await refusal(createSemanticNode(engine, 'contract', contract([g.featureId], [{ statement: 'X', constrains: [g.storyId, g.ruleId] }])))).diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.relation_target_kind', '/clauses/0/constrains/0']])
		// 重複（排序之前檢查）：第二次出現的位置，排序之後它會在別的位置。
		expect((await refusal(createSemanticNode(engine, 'scenario', scenario([g.contractId, g.contractId, g.featureId])))).diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.duplicate_relation', '/demonstrates/1']])
		// 寫進去的內容仍然排序。
		const written = await createSemanticNode(engine, 'scenario', scenario([g.contractId, g.featureId]))
		expect((await readSemanticNode(engine, 'scenario', written.id))!.data.demonstrates).toEqual([g.featureId, g.contractId])
	})
})

describe('embedded Rules and Clauses are soft-deleted (D252, 11 §2)', () => {
	it('keeps a deleted Clause in the file with its content, hides it from reads by default, and restores it with the same ID', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		const c = await createSemanticNode(engine, 'contract', contract([g.featureId], [{ statement: '甲', notes: '備註' }, { statement: '乙' }]))
		const [first, second] = c.data.clauses
		const deleted = await updateSemanticNode(engine, 'contract', { id: c.id, expectedRevision: c.revision, data: contract([g.featureId], [{ id: first!.id, deleted: true }, { id: second!.id, statement: '乙' }]) })
		if (!deleted.ok) throw new Error('unexpected conflict')
		const stored = JSON.parse(await readFile(join(root, 'semantic', 'contracts', `${c.id}.json`), 'utf8')) as { clauses: unknown[] }
		// 已刪除的節點移到最後（D252 的正規化）。
		expect(stored.clauses).toEqual([{ id: second!.id, statement: '乙' }, { id: first!.id, statement: '甲', notes: '備註', deleted: true }])
		expect((await readSemanticNode(engine, 'contract', c.id))!.data.clauses.map(clause => clause.id)).toEqual([second!.id])
		expect((await readSemanticNode(engine, 'contract', c.id, { includeDeletedNodes: true }))!.data.clauses.map(clause => [clause.id, clause.deleted])).toEqual([[second!.id, undefined], [first!.id, true]])
		expect((await listSemanticNodes(engine, 'contract')).find(item => item.id === c.id)!.data.clauses).toHaveLength(1)
		expect((await listSemanticNodes(engine, 'contract', { includeDeletedNodes: true })).find(item => item.id === c.id)!.data.clauses).toHaveLength(2)
		// 拿預設的讀取結果整份改寫：省略的已刪除節點照原樣保留（在最後）。
		const read = (await readSemanticNode(engine, 'contract', c.id))!
		const rewritten = await updateSemanticNode(engine, 'contract', { id: c.id, expectedRevision: read.revision, data: { ...read.data, title: '新標題' } })
		if (!rewritten.ok) throw new Error('unexpected conflict')
		expect(rewritten.data.clauses).toEqual([{ id: second!.id, statement: '乙' }, { id: first!.id, statement: '甲', notes: '備註', deleted: true }])
		// 用同一個 ID 再寫一次完整內容就是復原。
		const restored = await updateSemanticNode(engine, 'contract', { id: c.id, expectedRevision: rewritten.revision, data: contract([g.featureId], [{ id: first!.id, statement: '甲（復原）' }, { id: second!.id, statement: '乙' }]) })
		if (!restored.ok) throw new Error('unexpected conflict')
		expect((await readSemanticNode(engine, 'contract', c.id))!.data.clauses).toEqual([{ id: first!.id, statement: '甲（復原）' }, { id: second!.id, statement: '乙' }])
	})

	it('writes back a read unchanged without a new revision, whether deleted nodes were left out or included (D252)', async () => {
		const { engine, root } = await openEngine()
		const f = await createSemanticNode(engine, 'feature', feature([{ statement: 'A' }, { statement: 'B' }, { statement: 'C' }]))
		const [a, b, c] = f.data.rules
		expect(a!.id < b!.id && b!.id < c!.id).toBe(true)
		// 就地刪除 C 和 A（寫的順序和 ID 的順序相反）：已刪除的節點移到最後、依 ID 排序。
		const deleted = await updateSemanticNode(engine, 'feature', { id: f.id, expectedRevision: f.revision, data: feature([{ id: c!.id, deleted: true }, { id: b!.id, statement: 'B' }, { id: a!.id, deleted: true }]) })
		if (!deleted.ok) throw new Error('unexpected conflict')
		const path = join(root, 'semantic', 'features', `${f.id}.json`)
		const bytes = await readFile(path, 'utf8')
		expect((JSON.parse(bytes) as { rules: { id: string }[] }).rules.map(rule => rule.id)).toEqual([b!.id, a!.id, c!.id])
		// 預設的讀取（排除已刪除的節點）原樣寫回。
		const read = (await readSemanticNode(engine, 'feature', f.id))!
		expect(read.data.rules.map(rule => rule.id)).toEqual([b!.id])
		const same = await updateSemanticNode(engine, 'feature', { id: f.id, expectedRevision: read.revision, data: read.data })
		expect(same).toMatchObject({ ok: true, revision: deleted.revision })
		// 包含已刪除節點的讀取原樣寫回，已刪除的節點放在前面也一樣：完整內容加上 deleted 算「刪除、內容不變」。
		const all = (await readSemanticNode(engine, 'feature', f.id, { includeDeletedNodes: true }))!
		const shuffled = [all.data.rules[2]!, all.data.rules[1]!, all.data.rules[0]!]
		const again = await updateSemanticNode(engine, 'feature', { id: f.id, expectedRevision: all.revision, data: { ...all.data, rules: shuffled } })
		expect(again).toMatchObject({ ok: true, revision: deleted.revision })
		expect(await readFile(path, 'utf8')).toBe(bytes)
		// 已刪除節點的內容不能改。
		const changed = await refusal(updateSemanticNode(engine, 'feature', { id: f.id, expectedRevision: all.revision, data: { ...all.data, rules: [all.data.rules[0]!, { ...all.data.rules[1]!, statement: '改過' }, all.data.rules[2]!] } }))
		expect(changed.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.invalid_value', '/rules/1/deleted']])
	})

	it('maps read diagnostics to the positions of the nodes it returns and leaves out those inside deleted nodes', async () => {
		const { engine, root } = await openEngine()
		const f = await createSemanticNode(engine, 'feature', feature([{ statement: 'A' }, { statement: 'B' }]))
		const [a, b] = f.data.rules
		// 繞過服務改檔案：已刪除的 A 和沒刪除的 B 都缺 statement。
		const path = join(root, 'semantic', 'features', `${f.id}.json`)
		const raw = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
		await writeFile(path, `${JSON.stringify({ ...raw, rules: [{ id: a!.id, statement: '', deleted: true }, { id: b!.id, statement: '' }] }, null, 2)}\n`)
		expect((await readSemanticNode(engine, 'feature', f.id))!.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.required', '/rules/0/statement']])
		expect((await readSemanticNode(engine, 'feature', f.id, { includeDeletedNodes: true }))!.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.required', '/rules/0/statement'], ['semantic.required', '/rules/1/statement']])
		expect((await listSemanticNodes(engine, 'feature'))[0]!.diagnostics.map(item => item.path)).toEqual(['/rules/0/statement'])
	})

	it('refuses an update that leaves out a live Rule instead of deleting it, and malformed deletions', async () => {
		const { engine } = await openEngine()
		const f = await createSemanticNode(engine, 'feature', feature([{ statement: 'A' }, { statement: 'B' }]))
		const [a, b] = f.data.rules
		const omitted = await refusal(updateSemanticNode(engine, 'feature', { id: f.id, expectedRevision: f.revision, data: feature([{ id: a!.id, statement: 'A' }]) }))
		expect(omitted.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.embedded_node_omitted', path: '/rules' })])
		expect(omitted.diagnostics[0]!.message).toContain(b!.id)
		// 刪除只能寫 id 和 deleted；新的節點不能寫成已刪除；deleted 只能是 true。
		const malformed = await refusal(updateSemanticNode(engine, 'feature', { id: f.id, expectedRevision: f.revision, data: feature([{ id: a!.id, deleted: true, statement: '改內容' } as never, { id: b!.id, deleted: false } as never, { statement: 'C', deleted: true } as never]) }))
		expect(malformed.diagnostics.map(item => [item.code, item.path])).toEqual([['semantic.invalid_value', '/rules/0/deleted'], ['semantic.invalid_value', '/rules/1/deleted'], ['semantic.invalid_value', '/rules/2/deleted']])
		expect((await refusal(engine.collection('feature').update({ id: f.id, expectedRevision: f.revision, data: { ...f.data, rules: [{ ...a!, deleted: false }, b!] } as unknown as JsonObject }))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.invalid_value', path: '/rules/0/deleted' })])
		expect((await readSemanticNode(engine, 'feature', f.id))!.revision).toBe(f.revision)
	})

	it('treats a deleted embedded node as soft-deleted for relations: accepted when the kind is allowed, refused when it is not (D110, D250)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const f = (await readSemanticNode(engine, 'feature', g.featureId))!
		const deleted = await updateSemanticNode(engine, 'feature', { id: f.id, expectedRevision: f.revision, data: feature([{ id: g.ruleId, deleted: true }, { id: g.otherRuleId, statement: '標題不超過 200 字' }]) })
		if (!deleted.ok) throw new Error('unexpected conflict')
		await createSemanticNode(engine, 'scenario', scenario([g.ruleId]))
		await createSemanticNode(engine, 'contract', contract([g.featureId], [{ statement: 'X', constrains: [g.ruleId] }]))
		expect((await refusal(createSemanticNode(engine, 'story', story([g.ruleId])))).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.relation_target_kind', path: '/motivates/0' })])
		// 同一個 Contract 裡刪除的 Clause 也還是 Clause：另一條 Clause 不能約束它。
		const c = (await readSemanticNode(engine, 'contract', g.contractId))!
		const own = await refusal(updateSemanticNode(engine, 'contract', { id: c.id, expectedRevision: c.revision, data: contract([g.featureId], [{ id: g.clauseId, deleted: true }, { statement: 'Y', constrains: [g.clauseId] }]) }))
		expect(own.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.relation_target_kind', path: '/clauses/1/constrains/0' })])
	})
})

describe('the storage engine enforces what it can of tool-assigned embedded IDs (D57, D134)', () => {
	it('refuses an embedded ID that is already another resource or another file\'s embedded node', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const cases: readonly [string, string][] = [['story', g.storyId], ['contract', g.contractId], ['rule', g.ruleId], ['clause', g.clauseId]]
		for (const [kind, id] of cases) {
			const error = await refusal(engine.collection('feature').create({ title: 'F', summary: 'S', rules: [{ id: missingId(), statement: 'A' }, { id, statement: 'B' }] }))
			expect(error.diagnostics, kind).toEqual([expect.objectContaining({ code: 'semantic.duplicate_node_id', path: '/rules/1/id' })])
			expect(error.diagnostics[0]!.message, kind).toContain(`ID of a ${kind}`)
		}
		// 同一個檔案改寫時，自己原本的節點不算重複。
		const f = (await readSemanticNode(engine, 'feature', g.featureId))!
		expect((await engine.collection('feature').update({ id: f.id, expectedRevision: f.revision, data: f.data })).ok).toBe(true)
	})

	it('checks the kind of the relations a write adds, not the ones the stored version already had (11 §2〔推得：D110、D250〕)', async () => {
		const { engine, root } = await openEngine()
		const g = await graph(engine)
		// 繞過服務把 Clause 的 constrains 改成指向另一個 Clause（例如 Rule 轉成 Clause 之後留下的關係）。
		const path = join(root, 'semantic', 'contracts', `${g.contractId}.json`)
		const stored = JSON.parse(await readFile(path, 'utf8')) as JsonObject & { clauses: JsonObject[] }
		const otherClause = missingId()
		await writeFile(path, `${JSON.stringify({ ...stored, clauses: [{ ...stored.clauses[0], constrains: [otherClause] }, { id: otherClause, statement: 'K2' }] }, null, 2)}\n`)
		const current = (await readSemanticNode(engine, 'contract', g.contractId))!
		// 原本就在的關係不擋改寫；這次新加的、種類不對的關係照樣拒絕。
		const kept = await updateSemanticNode(engine, 'contract', { id: g.contractId, expectedRevision: current.revision, data: { ...contract([g.featureId], [{ id: g.clauseId, statement: '改過', constrains: [otherClause] }, { id: otherClause, statement: 'K2' }]) } })
		expect(kept.ok).toBe(true)
		const revision = kept.ok ? kept.revision : current.revision
		const added = await refusal(updateSemanticNode(engine, 'contract', { id: g.contractId, expectedRevision: revision, data: contract([g.featureId], [{ id: g.clauseId, statement: '改過', constrains: [otherClause] }, { id: otherClause, statement: 'K2', constrains: [g.clauseId] }]) }))
		expect(added.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.relation_target_kind', path: '/clauses/1/constrains/0' })])
	})

	it('accepts a relation to an embedded node the same write removes from its file entirely (target does not exist, D110)', async () => {
		const { engine } = await openEngine()
		const g = await graph(engine)
		const c = (await readSemanticNode(engine, 'contract', g.contractId))!
		// 直接用儲存引擎把 Clause 從檔案拿掉（例如 P1-03 搬到別處），另一條 Clause 指向它：目標不存在，不擋寫入。
		const result = await engine.collection('contract').update({ id: c.id, expectedRevision: c.revision, data: { ...c.data, clauses: [{ id: missingId(), statement: 'Y', constrains: [g.clauseId] }] } as unknown as JsonObject })
		expect(result.ok).toBe(true)
	})

	it('sees an embedded node created earlier in the same batch when it checks a target kind', async () => {
		const { engine } = await openEngine()
		const ruleId = missingId()
		const batch = engine.writeBatch([
			{ action: 'create', kind: 'feature', data: { title: 'F', summary: 'S', rules: [{ id: ruleId, statement: 'A' }] } },
			{ action: 'create', kind: 'story', data: story([ruleId]) as unknown as JsonObject },
		])
		expect((await refusal(batch)).diagnostics).toEqual([expect.objectContaining({ code: 'semantic.relation_target_kind', path: '/motivates/0' })])
		expect(await listSemanticNodes(engine, 'feature', { includeDeleted: true })).toEqual([])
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
	// 「一行」不含任何換行字元，包括 U+2028、U+2029（11 §2〔推得：D165〕，spec-tool 也拒絕）；Feature、Contract 的 title 也只能一行（D253）。
	const breaks = ['\n', '\r', '\r\n', '\v', '\f', '\u0085', ' ', ' ']

	it('refuses a Feature, Contract or Scenario title, or a step, that spans more than one line', async () => {
		const { engine } = await openEngine()
		const f = await createSemanticNode(engine, 'feature', feature([]))
		const at = (path: string) => [expect.objectContaining({ code: 'semantic.invalid_value', path })]
		for (const line of breaks) {
			const label = JSON.stringify(line)
			expect((await refusal(createSemanticNode(engine, 'feature', { ...feature([]), title: `第一行${line}第二行` }))).diagnostics, label).toEqual(at('/title'))
			expect((await refusal(createSemanticNode(engine, 'contract', { ...contract([f.id], []), title: `A${line}B` }))).diagnostics, label).toEqual(at('/title'))
			expect((await refusal(createSemanticNode(engine, 'scenario', scenario([f.id], { title: `A${line}B` })))).diagnostics, label).toEqual(at('/title'))
			expect((await refusal(createSemanticNode(engine, 'scenario', scenario([f.id], { steps: [{ keyword: 'when', text: `a${line}b` }, { keyword: 'then', text: 'c' }] })))).diagnostics, label).toEqual(at('/steps/0/text'))
		}
		// summary、statement 和 notes 可以有好幾行。
		const multi = await createSemanticNode(engine, 'feature', { title: 'F', summary: '一\n二', rules: [{ statement: '一 二', notes: '一\n二' }] })
		expect(multi.data.summary).toBe('一\n二')
	})
})
