import { isUuidV7 } from '../../domain/uuid-v7'
import type { Diagnostic } from '../../domain/validation'
import { PersistenceError } from '../../persistence/errors'
import type { StoredResource } from '../../persistence/file-native'
import { DEFAULT_GHERKIN_LANGUAGE, GHERKIN_KEYWORDS, isGherkinLanguage, type GherkinKeywords } from './gherkin-keywords'
import { embeddedNodes, validateSemanticData, type ScenarioData, type StepKeyword } from './schema'

/**
 * Gherkin 的最小匯出（P1-06；11 §2「第 1 階段的最小匯出」，D59、D66、D250、D252）。
 *
 * - 範圍是一個 Feature 或一個 Contract，產生一個 `.feature` 檔；`Feature:` 標頭用 Feature 或 Contract 的 title。
 * - 內容是 `demonstrates` 範圍內的手寫 Scenario：範圍是 Feature 本身和它沒有刪除的 Rule，或 Contract 本身和它沒有刪除的
 *   Clause（D252：匯出預設排除已刪除的節點）。只指向已刪除的 Rule、Clause 的 Scenario 不在範圍內；已軟刪除的 Scenario 不列出。
 * - 每個 Scenario 前面是 `@spec:id:<id>`，接著每個 `demonstrates` 目標一個 `@spec:demonstrates:<id>`，依 ID 排序；只有這兩種
 *   tag，寫法和 spec-tool 相同（`src/v1/scenario.ts` 的 `renderMetadata`）。tag 列出 Scenario 的全部目標，包括範圍以外、
 *   已刪除或不存在的目標：tag 是 Scenario 本身的關係，不因匯出的範圍改變。
 * - 版面照 spec-tool 產生的檔案：標頭後面直接接第一個 Scenario，Scenario 之間空一行；tag 和 `Scenario:` 縮排 2 格、步驟縮排
 *   4 格，結尾有換行。Scenario 依 ID（UUIDv7，建立的順序）排序，同樣的內容一律產生同樣的位元組。
 * - 關鍵字語言是參數，預設英文，只接受 Gherkin 官方支援的語言代碼（`gherkin-keywords.ts`）；英文以外的檔案第一行是
 *   `# language: <代碼>`（{@link renderFeatureFile}）。儲存的步驟關鍵字只有 `given`、
 *   `when`、`then`（D66）；連續同一種類的步驟從第二步起寫成 And（11 §2：And、But 是匯出時的呈現；spec-tool 匯出時每一步都寫
 *   自己的關鍵字，讀進來時才接受 And、But）。儲存的內容沒有 But，所以不會產生 But。
 * - title 和步驟文字去掉前後的空白（parser 讀的時候也會去掉），所以匯出的檔案讀回來的文字和寫出去的相同。
 *
 * 步驟順序在寫入時就檢查（D250），正常情況下匯出不會遇到不合法的內容；繞過服務修改的檔案讀不懂、或範圍內的節點內容不合法
 * 時整個匯出拒絕（`gherkin.invalid_source`），不默默略過，給測試工具的檔案不會少了 Scenario。
 *
 * Feature、Contract 的 title 可以有好幾行（11 §2 只限制 Scenario 的 title 和步驟），Gherkin 的標頭只有一行；RFC 和 spec-tool
 * 都沒有規定怎麼處理（spec-tool 的 `Feature:` 標頭是檔案的標籤，不是 Feature 節點的 title）。在 owner 決定之前先拒絕匯出
 * （`gherkin.multiline_title`），不自己決定換行要怎麼呈現。
 */

export type GherkinScopeKind = 'feature' | 'contract'

/** 匯出要讀的內容：變更集的唯讀檢視（`ChangeSetReader`）或儲存引擎都符合。 */
export type GherkinSource = Readonly<{
	collection(kind: string): Readonly<{
		read(id: string): Promise<StoredResource | undefined>
		list(options?: Readonly<{ includeDeleted?: boolean }>): Promise<readonly StoredResource[]>
	}>
}>

export type GherkinFile = Readonly<{ name: string; content: string }>

export type GherkinExport = Readonly<{
	language: string
	/** 第 1 階段只有手寫 Scenario 的一個檔案；模型衍生的 Scenario（11 §7.5，P1-22）之後由參數另外要求，輸出成另一個檔案。 */
	files: readonly GherkinFile[]
}>

export const GHERKIN_EXPORT_ERROR_HTTP_STATUS = Object.freeze({
	'gherkin.unsupported_language': 400,
	'gherkin.node_not_found': 404,
	'gherkin.node_deleted': 404,
	'gherkin.invalid_source': 422,
	'gherkin.multiline_title': 422,
} as const)

export type GherkinExportErrorCode = keyof typeof GHERKIN_EXPORT_ERROR_HTTP_STATUS

export class GherkinExportError extends Error {
	readonly code: GherkinExportErrorCode
	readonly diagnostics: readonly Diagnostic[]

	constructor(code: GherkinExportErrorCode, message: string, diagnostics: readonly Diagnostic[] = []) {
		super(message)
		this.name = 'GherkinExportError'
		this.code = code
		this.diagnostics = diagnostics
	}
}

const SCOPE_LABEL: Readonly<Record<GherkinScopeKind, string>> = Object.freeze({ feature: 'Feature', contract: 'Contract' })

/** 匯出一個 Feature 或 Contract 範圍內的手寫 Scenario。`language` 不是官方的語言代碼時丟出 `gherkin.unsupported_language`。 */
export async function exportGherkin(source: GherkinSource, input: Readonly<{ kind: GherkinScopeKind; id: string; language?: unknown }>): Promise<GherkinExport> {
	const language = input.language === undefined ? DEFAULT_GHERKIN_LANGUAGE : input.language
	if (!isGherkinLanguage(language))
		throw new GherkinExportError('gherkin.unsupported_language', `language is a Gherkin language code such as en or zh-TW (case-sensitive); ${typeof language === 'string' ? JSON.stringify(language) : 'the value'} is not one.`)
	const label = SCOPE_LABEL[input.kind]
	const notFound = () => new GherkinExportError('gherkin.node_not_found', `No ${label} ${input.id} in this change set.`)
	if (!isUuidV7(input.id)) throw notFound()
	const owner = await readable(() => source.collection(input.kind).read(input.id))
	if (!owner) throw notFound()
	if (owner.deleted) throw new GherkinExportError('gherkin.node_deleted', `The ${label} ${input.id} is deleted; deleted nodes are not exported (D252).`)
	const ownerIssues = validateSemanticData(input.kind, owner.id, owner.data)
	if (ownerIssues.length > 0) throw invalidSource([{ kind: input.kind, id: owner.id, issues: ownerIssues }])
	const title = (owner.data.title as string).trim()
	if (/[\r\n]/u.test(title))
		throw new GherkinExportError('gherkin.multiline_title', `The ${label}'s title has more than one line, and a Gherkin Feature: header has one; how to export it is not decided yet.`, [{ code: 'gherkin.multiline_title', path: '/title', message: 'The title spans more than one line.' }])
	const scope = new Set([owner.id, ...embeddedNodes(input.kind, owner.data).filter(node => !node.deleted).map(node => node.id)])
	const scenarios: (ScenarioData & Readonly<{ id: string }>)[] = []
	const broken: Readonly<{ kind: string; id: string; issues: readonly Diagnostic[] }>[] = []
	for (const stored of await readable(() => source.collection('scenario').list())) {
		const targets = Array.isArray(stored.data.demonstrates) ? stored.data.demonstrates : []
		if (!targets.some(target => typeof target === 'string' && scope.has(target))) continue
		const issues = validateSemanticData('scenario', stored.id, stored.data)
		if (issues.length > 0) broken.push({ kind: 'scenario', id: stored.id, issues })
		else scenarios.push({ id: stored.id, ...(stored.data as unknown as ScenarioData) })
	}
	if (broken.length > 0) throw invalidSource(broken)
	scenarios.sort((left, right) => compareCodeUnits(left.id, right.id))
	return { language, files: [{ name: `${owner.id}.feature`, content: renderFeatureFile(title, scenarios, language) }] }
}

/**
 * 產生 `.feature` 檔的內容（Scenario 已經排好順序、內容已經檢查過）。英文以外的語言第一行是 `# language: <代碼>`：Gherkin
 * 的 parser 和測試工具照這一行選關鍵字的語言，沒有這一行就當成英文。英文不寫這一行（parser 的預設，也和 spec-tool 相同）。
 */
export function renderFeatureFile(title: string, scenarios: readonly (ScenarioData & Readonly<{ id: string }>)[], language: string): string {
	const keywords: GherkinKeywords = GHERKIN_KEYWORDS[language]!
	const header = language === DEFAULT_GHERKIN_LANGUAGE ? [] : [`# language: ${language}`]
	const blocks = scenarios.map(scenario => [
		`  @spec:id:${scenario.id}`,
		...[...scenario.demonstrates].sort(compareCodeUnits).map(target => `  @spec:demonstrates:${target}`),
		`  ${keywords.scenario}: ${scenario.title.trim()}`,
		...renderSteps(scenario.steps, keywords),
	].join('\n'))
	return `${[...header, `${keywords.feature}: ${title.trim()}`, blocks.join('\n\n')].filter(part => part !== '').join('\n')}\n`
}

function renderSteps(steps: ScenarioData['steps'], keywords: GherkinKeywords): string[] {
	let previous: StepKeyword | undefined
	return steps.map((step) => {
		const keyword = step.keyword === previous ? keywords.and : keywords[step.keyword]
		previous = step.keyword
		return `    ${keyword}${step.text.trim()}`
	})
}

function compareCodeUnits(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0
}

/** 讀不懂的檔案（繞過服務的修改）讓匯出拒絕，帶儲存引擎的診斷。 */
async function readable<T>(read: () => Promise<T>): Promise<T> {
	try { return await read() }
	catch (error) {
		if (!(error instanceof PersistenceError)) throw error
		throw new GherkinExportError('gherkin.invalid_source', `A semantic file cannot be read, so the export would be incomplete: ${error.message}`, error.diagnostics.length > 0 ? error.diagnostics : [{ code: error.code, path: '', message: error.message }])
	}
}

function invalidSource(nodes: readonly Readonly<{ kind: string; id: string; issues: readonly Diagnostic[] }>[]): GherkinExportError {
	const diagnostics = nodes.flatMap(node => node.issues.map(issue => ({ ...issue, message: `${node.kind} ${node.id}: ${issue.message}` })))
	return new GherkinExportError('gherkin.invalid_source', `${nodes.map(node => `The ${node.kind} ${node.id}`).join(', ')} ${nodes.length > 1 ? 'are' : 'is'} not valid (changed outside specdesk?), so the export would be incomplete; run validate.`, diagnostics)
}

