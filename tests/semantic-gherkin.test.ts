import { AstBuilder, compile, dialects, GherkinClassicTokenMatcher, Parser } from '@cucumber/gherkin'
import { IdGenerator, type GherkinDocument } from '@cucumber/messages'
import { afterEach, describe, expect, it } from 'vitest'

import { generateUuidV7 } from '../src/domain/uuid-v7'
import { PersistenceError, type FileNativePersistence, type StoredResource } from '../src/persistence'
import { exportGherkin, GherkinExportError, type GherkinSource } from '../src/platform/semantic/gherkin'
import { GHERKIN_KEYWORDS, type GherkinKeywords } from '../src/platform/semantic/gherkin-keywords'
import { createSemanticNode, deleteSemanticNode, updateSemanticNode } from '../src/platform/semantic/nodes'
import type { ScenarioStep } from '../src/platform/semantic/schema'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { makeStorageProject } from './support/storage-project'

// 驗收依據（P1-06，docs/plan/phase-1.md）：「匯出結果能被 `@cucumber/gherkin` 解析；tag 的寫法和 spec-tool 相同；關鍵字語言可以
// 切換」。其他行為照 RFC：
// - 11 §2「第 1 階段的最小匯出」（D250）：範圍是一個 Feature 或一個 Contract、一個範圍一個 `.feature` 檔、`Feature:` 標頭用
//   title；內容是 `demonstrates` 範圍內節點（Feature 和它的 Rule；Contract 和它的 Clause）的手寫 Scenario；每個 Scenario 帶
//   `@spec:id:<id>` 和每個目標的 `@spec:demonstrates:<id>`，只有這兩種 tag；關鍵字語言預設英文、只接受官方的語言代碼。
// - D66：步驟關鍵字不帶語言；11 §2：And、But 是匯出時的呈現。D252：匯出排除已刪除的節點。
// - spec-tool c153b6b `src/v1/scenario.ts`：tag 的格式（`  @spec:id:`、`  @spec:demonstrates:` 依 ID 排序）、`  Scenario: `、
//   步驟縮排 4 格、Scenario 之間空一行、標頭後面直接接第一個 Scenario。

const cleanup: string[] = []

afterEach(async () => {
	const { rm } = await import('node:fs/promises')
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function openEngine(): Promise<FileNativePersistence> {
	const project = await makeStorageProject(cleanup)
	return project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
}

/** 用 `@cucumber/gherkin` 解析（不指定語言：英文以外靠檔案的 `# language:` 那一行），再編成 pickle。 */
function parse(content: string): Readonly<{ document: GherkinDocument; pickles: ReturnType<typeof compile> }> {
	const parser = new Parser(new AstBuilder(IdGenerator.incrementing()), new GherkinClassicTokenMatcher())
	const document = parser.parse(content)
	return { document, pickles: compile(document, 'export.feature', IdGenerator.incrementing()) }
}

async function refusal(promise: Promise<unknown>): Promise<GherkinExportError> {
	try {
		await promise
	}
	catch (error) {
		if (error instanceof GherkinExportError) return error
		throw error
	}
	throw new Error('expected a GherkinExportError')
}

const steps = (...list: readonly [ScenarioStep['keyword'], string][]): ScenarioStep[] => list.map(([keyword, text]) => ({ keyword, text }))
const SIX_STEPS = steps(['given', '已登入'], ['given', '有一個變更集'], ['when', '標成可以審查'], ['then', '狀態是可以審查'], ['then', '審查人收到通知'])

/** 一個 Feature（兩條 Rule，第二條之後刪掉）、另一個 Feature、一個 Contract，和各種範圍內外的 Scenario。 */
async function fixture(engine: FileNativePersistence) {
	const feature = await createSemanticNode(engine, 'feature', { title: '變更集', summary: '開、寫、merge', rules: [{ statement: '標題必填' }, { statement: '之後刪掉' }] })
	const [kept, removed] = feature.data.rules
	const other = await createSemanticNode(engine, 'feature', { title: '其他', summary: 'S', rules: [{ statement: '別的 Rule' }] })
	const contract = await createSemanticNode(engine, 'contract', { title: 'CLI', summary: 'specdesk CLI', constrains: [feature.id], clauses: [{ statement: 'CLI 回傳 JSON' }] })
	const scenario = (title: string, demonstrates: readonly string[], list: ScenarioStep[] = steps(['when', '做一件事'], ['then', '看到結果'])) => createSemanticNode(engine, 'scenario', { title, steps: list, demonstrates })
	const onFeature = await scenario('Feature 本身', [feature.id], SIX_STEPS)
	const onRule = await scenario('Rule 和別的 Feature 的 Rule', [other.data.rules[0]!.id, kept!.id])
	const elsewhere = await scenario('只有別的 Feature', [other.id])
	const onRemoved = await scenario('只有刪掉的 Rule', [removed!.id])
	const onClause = await scenario('Clause', [contract.data.clauses[0]!.id])
	const deletedScenario = await scenario('刪掉的 Scenario', [feature.id])
	expect((await deleteSemanticNode(engine, 'scenario', { id: deletedScenario.id, expectedRevision: deletedScenario.revision })).ok).toBe(true)
	const deleting = await updateSemanticNode(engine, 'feature', { id: feature.id, expectedRevision: feature.revision, data: { title: '變更集', summary: '開、寫、merge', rules: [{ id: kept!.id, statement: '標題必填' }, { id: removed!.id, deleted: true }] } })
	expect(deleting.ok).toBe(true)
	return { feature, kept: kept!, removed: removed!, other, contract, onFeature, onRule, elsewhere, onRemoved, onClause, deletedScenario }
}

/** 照 `gherkin-keywords.ts` 寫的規則，從 `@cucumber/gherkin` 的 dialects 重新選一次關鍵字。 */
function selectKeywords(): Record<string, GherkinKeywords> {
	const STEP = ['given', 'when', 'then', 'and', 'but'] as const
	const result: Record<string, GherkinKeywords> = {}
	for (const [code, dialect] of Object.entries(dialects)) {
		const all = [...new Set(STEP.flatMap(type => dialect[type]))].filter(keyword => keyword !== '* ')
		const pick = (type: typeof STEP[number]): string => {
			const unique = dialect[type].filter(keyword => keyword !== '* ' && STEP.filter(other => dialect[other].includes(keyword)).length === 1)
			return unique.find(keyword => !all.some(other => other !== keyword && other.startsWith(keyword))) ?? unique[0]!
		}
		result[code] = { feature: dialect.feature[0]!, scenario: dialect.scenario.at(-1)!, given: pick('given'), when: pick('when'), then: pick('then'), and: pick('and') }
	}
	return result
}

describe('Gherkin export (P1-06)', () => {
	it('keeps the keyword table in step with the official Gherkin languages of @cucumber/gherkin', () => {
		expect(GHERKIN_KEYWORDS).toEqual(selectKeywords())
		expect(Object.keys(GHERKIN_KEYWORDS).length).toBeGreaterThanOrEqual(80)
	})

	it('exports a Feature\'s hand-written Scenarios with spec-tool\'s tags and layout, defaulting to English (acceptance; 11 §2, D250, D252)', async () => {
		const engine = await openEngine()
		const f = await fixture(engine)
		const exported = await exportGherkin(engine, { kind: 'feature', id: f.feature.id })
		expect(exported.language).toBe('en')
		expect(exported.files).toHaveLength(1)
		expect(exported.files[0]!.name).toBe(`${f.feature.id}.feature`)
		// 範圍內：指向 Feature 的、指向沒刪除的 Rule 的。範圍外：只指向別的 Feature、只指向刪掉的 Rule（D252）、指向 Clause 的、已刪除的 Scenario。
		// tag 列出全部目標並依 ID 排序；連續同一種類的步驟從第二步起寫成 And。
		const ruleTags = [f.other.data.rules[0]!.id, f.kept.id].sort()
		expect(exported.files[0]!.content).toBe([
			'Feature: 變更集',
			`  @spec:id:${f.onFeature.id}`,
			`  @spec:demonstrates:${f.feature.id}`,
			'  Scenario: Feature 本身',
			'    Given 已登入',
			'    And 有一個變更集',
			'    When 標成可以審查',
			'    Then 狀態是可以審查',
			'    And 審查人收到通知',
			'',
			`  @spec:id:${f.onRule.id}`,
			...ruleTags.map(id => `  @spec:demonstrates:${id}`),
			'  Scenario: Rule 和別的 Feature 的 Rule',
			'    When 做一件事',
			'    Then 看到結果',
			'',
		].join('\n'))
		const { document, pickles } = parse(exported.files[0]!.content)
		expect(document.feature?.name).toBe('變更集')
		const scenarios = document.feature!.children.map(child => child.scenario!)
		expect(scenarios.map(item => item.name)).toEqual(['Feature 本身', 'Rule 和別的 Feature 的 Rule'])
		expect(scenarios[1]!.tags.map(tag => tag.name)).toEqual([`@spec:id:${f.onRule.id}`, ...ruleTags.map(id => `@spec:demonstrates:${id}`)])
		expect(pickles[0]!.steps.map(step => [step.type, step.text])).toEqual([['Context', '已登入'], ['Context', '有一個變更集'], ['Action', '標成可以審查'], ['Outcome', '狀態是可以審查'], ['Outcome', '審查人收到通知']])
		// 同樣的內容產生同樣的位元組。
		expect(await exportGherkin(engine, { kind: 'feature', id: f.feature.id, language: 'en' })).toEqual(exported)
	})

	it('exports a Contract with the Scenarios demonstrating it or its live Clauses (11 §2, D252)', async () => {
		const engine = await openEngine()
		const f = await fixture(engine)
		const clause = f.contract.data.clauses[0]!
		const both = await createSemanticNode(engine, 'scenario', { title: '契約和 Clause', steps: steps(['when', '執行 CLI'], ['then', '輸出 JSON']), demonstrates: [f.contract.id, clause.id] })
		const second = await updateSemanticNode(engine, 'contract', { id: f.contract.id, expectedRevision: f.contract.revision, data: { title: 'CLI', summary: 'specdesk CLI', constrains: [f.feature.id], clauses: [{ id: clause.id, statement: 'CLI 回傳 JSON' }, { statement: '之後刪掉' }] } })
		if (!second.ok) throw new Error('update failed')
		const removed = second.data.clauses[1]!
		const onRemoved = await createSemanticNode(engine, 'scenario', { title: '只有刪掉的 Clause', steps: steps(['when', 'a'], ['then', 'b']), demonstrates: [removed.id] })
		const withRemoved = await exportGherkin(engine, { kind: 'contract', id: f.contract.id })
		expect(parse(withRemoved.files[0]!.content).document.feature!.children.map(child => child.scenario!.name)).toEqual(['Clause', '契約和 Clause', '只有刪掉的 Clause'])
		expect((await updateSemanticNode(engine, 'contract', { id: f.contract.id, expectedRevision: second.revision, data: { title: 'CLI', summary: 'specdesk CLI', constrains: [f.feature.id], clauses: [{ id: clause.id, statement: 'CLI 回傳 JSON' }, { id: removed.id, deleted: true }] } })).ok).toBe(true)
		const exported = await exportGherkin(engine, { kind: 'contract', id: f.contract.id })
		expect(exported.files[0]!.name).toBe(`${f.contract.id}.feature`)
		const { document } = parse(exported.files[0]!.content)
		expect(document.feature?.name).toBe('CLI')
		expect(document.feature!.children.map(child => [child.scenario!.name, child.scenario!.tags.map(tag => tag.name)])).toEqual([
			['Clause', [`@spec:id:${f.onClause.id}`, `@spec:demonstrates:${clause.id}`]],
			['契約和 Clause', [`@spec:id:${both.id}`, ...[f.contract.id, clause.id].sort().map(id => `@spec:demonstrates:${id}`)]],
		])
		expect(exported.files[0]!.content).not.toContain(onRemoved.id)
	})

	it('switches the keyword language to every official Gherkin language, and the parser reads back the same Scenarios (acceptance; D66)', async () => {
		const engine = await openEngine()
		const f = await fixture(engine)
		const english = parse((await exportGherkin(engine, { kind: 'feature', id: f.feature.id })).files[0]!.content)
		const summary = (parsed: ReturnType<typeof parse>) => ({
			feature: parsed.document.feature?.name,
			scenarios: parsed.pickles.map(pickle => ({ name: pickle.name, tags: pickle.tags.map(tag => tag.name), steps: pickle.steps.map(step => [step.type, step.text]) })),
		})
		for (const [language, keywords] of Object.entries(GHERKIN_KEYWORDS)) {
			const exported = await exportGherkin(engine, { kind: 'feature', id: f.feature.id, language })
			expect(exported.language).toBe(language)
			const content = exported.files[0]!.content
			expect(content.startsWith(language === 'en' ? 'Feature: ' : `# language: ${language}\n${keywords.feature}: `), language).toBe(true)
			const parsed = parse(content)
			expect(summary(parsed), language).toEqual(summary(english))
			// 每一步讀回來的關鍵字就是表上那一個（沒有被更長的關鍵字吃掉），連續同一種類的第二步是 And。
			expect(parsed.document.feature!.children[0]!.scenario!.steps.map(step => step.keyword), language).toEqual([keywords.given, keywords.and, keywords.when, keywords.then, keywords.and])
			expect(parsed.document.feature!.children[0]!.scenario!.keyword, language).toBe(keywords.scenario)
		}
		const chinese = (await exportGherkin(engine, { kind: 'feature', id: f.feature.id, language: 'zh-TW' })).files[0]!.content
		expect(chinese.split('\n').slice(0, 9)).toEqual(['# language: zh-TW', '功能: 變更集', `  @spec:id:${f.onFeature.id}`, `  @spec:demonstrates:${f.feature.id}`, '  劇本: Feature 本身', '    假如已登入', '    而且有一個變更集', '    當標成可以審查', '    那麼狀態是可以審查'])
	})

	it('accepts only official Gherkin language codes, exactly as written (11 §2, D250)', async () => {
		const engine = await openEngine()
		const f = await fixture(engine)
		for (const language of ['zh-tw', 'EN', 'english', 'xx', '', ['en', 'fr'], 1, null]) {
			const error = await refusal(exportGherkin(engine, { kind: 'feature', id: f.feature.id, language }))
			expect(error.code, String(language)).toBe('gherkin.unsupported_language')
		}
	})

	it('exports a Feature without Scenarios as just its header, and trims titles and step text the way the parser reads them', async () => {
		const engine = await openEngine()
		const lonely = await createSemanticNode(engine, 'feature', { title: '  沒有 Scenario  \n', summary: 'S', rules: [] })
		const empty = await exportGherkin(engine, { kind: 'feature', id: lonely.id })
		expect(empty.files[0]!.content).toBe('Feature: 沒有 Scenario\n')
		expect(parse(empty.files[0]!.content).document.feature?.name).toBe('沒有 Scenario')
		await createSemanticNode(engine, 'scenario', { title: ' 前後有空白 ', steps: steps(['when', '  做  '], ['then', '結果 ']), demonstrates: [lonely.id] })
		const content = (await exportGherkin(engine, { kind: 'feature', id: lonely.id, language: 'ja' })).files[0]!.content
		expect(content).toContain('  シナリオ: 前後有空白\n    もし做\n    ならば結果\n')
		expect(parse(content).pickles[0]!.steps.map(step => step.text)).toEqual(['做', '結果'])
	})

	it('refuses a Feature or Contract title with more than one line until the owner decides how to export it', async () => {
		const engine = await openEngine()
		const feature = await createSemanticNode(engine, 'feature', { title: '第一行\n第二行', summary: 'S', rules: [] })
		expect(await refusal(exportGherkin(engine, { kind: 'feature', id: feature.id }))).toMatchObject({ code: 'gherkin.multiline_title' })
		const contract = await createSemanticNode(engine, 'contract', { title: 'A\r\nB', summary: 'S', constrains: [feature.id], clauses: [] })
		expect(await refusal(exportGherkin(engine, { kind: 'contract', id: contract.id }))).toMatchObject({ code: 'gherkin.multiline_title' })
	})

	it('reports a missing, mistyped or deleted scope as not found (D252)', async () => {
		const engine = await openEngine()
		const f = await fixture(engine)
		expect(await refusal(exportGherkin(engine, { kind: 'feature', id: generateUuidV7() }))).toMatchObject({ code: 'gherkin.node_not_found' })
		expect(await refusal(exportGherkin(engine, { kind: 'feature', id: 'not-an-id' }))).toMatchObject({ code: 'gherkin.node_not_found' })
		// 種類不對：Contract 的 ID 當成 Feature、Rule 的 ID 當成 Feature。
		expect(await refusal(exportGherkin(engine, { kind: 'feature', id: f.contract.id }))).toMatchObject({ code: 'gherkin.node_not_found' })
		expect(await refusal(exportGherkin(engine, { kind: 'feature', id: f.kept.id }))).toMatchObject({ code: 'gherkin.node_not_found' })
		const current = await engine.collection('feature').read(f.other.id)
		expect((await deleteSemanticNode(engine, 'feature', { id: f.other.id, expectedRevision: current!.revision })).ok).toBe(true)
		expect(await refusal(exportGherkin(engine, { kind: 'feature', id: f.other.id }))).toMatchObject({ code: 'gherkin.node_deleted' })
	})
})

describe('Gherkin export from content changed outside specdesk', () => {
	const featureId = generateUuidV7()
	const stored = (id: string, data: Record<string, unknown>, deleted = false): StoredResource => ({ id, revision: 'r' as StoredResource['revision'], deleted, data: data as StoredResource['data'] })
	const scenario = (id: string, data: Record<string, unknown>) => stored(id, { title: 'S', steps: [{ keyword: 'when', text: 'a' }, { keyword: 'then', text: 'b' }], demonstrates: [featureId], ...data })
	const source = (scenarios: () => Promise<readonly StoredResource[]>, feature: StoredResource = stored(featureId, { title: 'F', summary: 'S', rules: [] })): GherkinSource => ({
		collection: kind => ({
			read: async id => (kind === 'feature' && id === featureId ? feature : undefined),
			list: kind === 'scenario' ? scenarios : async () => [],
		}),
	})

	it('orders Scenarios and their demonstrates tags by ID whatever order the storage has them in', async () => {
		const ids = [generateUuidV7(), generateUuidV7(), generateUuidV7()]
		const later = generateUuidV7()
		const reversed = source(async () => [...ids].reverse().map((id, index) => scenario(id, { title: `S${index}`, demonstrates: [later, featureId] })))
		const content = (await exportGherkin(reversed, { kind: 'feature', id: featureId })).files[0]!.content
		expect([...content.matchAll(/@spec:id:(\S+)/gu)].map(match => match[1])).toEqual(ids)
		expect(content.split('\n').slice(1, 4)).toEqual([`  @spec:id:${ids[0]}`, `  @spec:demonstrates:${featureId}`, `  @spec:demonstrates:${later}`])
	})

	it('refuses the whole export when a Scenario in scope is not valid, instead of leaving it out', async () => {
		const broken = generateUuidV7()
		const outside = generateUuidV7()
		const error = await refusal(exportGherkin(source(async () => [
			scenario(broken, { steps: [{ keyword: 'then', text: 'b' }, { keyword: 'when', text: 'a' }] }),
			scenario(outside, { steps: 'nope', demonstrates: [generateUuidV7()] }),
		]), { kind: 'feature', id: featureId }))
		expect(error.code).toBe('gherkin.invalid_source')
		expect(error.diagnostics.map(item => [item.code, item.message.startsWith(`scenario ${broken}:`)])).toEqual([['semantic.step_order', true]])
		// 範圍外的不合法 Scenario 不影響匯出。
		expect((await exportGherkin(source(async () => [scenario(outside, { steps: 'nope', demonstrates: [generateUuidV7()] })]), { kind: 'feature', id: featureId })).files[0]!.content).toBe('Feature: F\n')
	})

	it('refuses the export when the scope itself is not valid or a file cannot be read', async () => {
		expect(await refusal(exportGherkin(source(async () => [], stored(featureId, { summary: 'S', rules: [] })), { kind: 'feature', id: featureId }))).toMatchObject({ code: 'gherkin.invalid_source', diagnostics: [expect.objectContaining({ code: 'semantic.required', path: '/title' })] })
		const unreadable = source(async () => {
			throw new PersistenceError('persistence.invalid_resource', 'Resource semantic/scenarios/x.json is not a JSON object.')
		})
		expect(await refusal(exportGherkin(unreadable, { kind: 'feature', id: featureId }))).toMatchObject({ code: 'gherkin.invalid_source', diagnostics: [expect.objectContaining({ code: 'persistence.invalid_resource' })] })
	})
})
