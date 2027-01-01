import { readdirSync, readFileSync, statSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { dirname, join, posix, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { MCP_TOOLS } from '../src/mcp/tools'
import { computeCoverage } from '../src/platform/semantic/coverage'
import { EXAMPLE_TARGET_RESULTS } from '../src/platform/semantic/example-targets'
import { expressionWorkspace, indexOf, validate, write } from './support/expressions'
import { skillDocuments, skillExamples } from './support/skill-examples'

// 驗收依據：phase-1.md 的 W-03j（skill 提到的工具名稱都存在，測試檢查）、P1-29、24 §2（D266：撰寫方法和審查準則是兩份文件）；
// 建模擴充第 8 步的 skill 改寫（D522）：每一種寫法有一個跑得過的例子，格式改了而 skill 沒有跟著改時這裡會失敗。
// 撰寫方法的細節放在 `authoring/` 底下，要寫哪一種才讀哪一份。

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 去掉 fenced code block 的文字；JSON 範例在 fenced block 裡，內容是欄位和值，不是提到工具。 */
function prose(markdown: string): string {
	return markdown.replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*$/gm, '')
}

/**
 * 像工具名稱的 token：小寫 snake_case、至少一個底線，不管在不在 code span 或連結文字裡。前後是 `.` 的不算
 * （`validation.name_duplicate` 這類診斷代碼的一段）。
 */
function toolLikeNames(markdown: string): string[] {
	return [...prose(markdown).matchAll(/(?<![\w.])[a-z][a-z0-9]*(?:_[a-z0-9]+)+(?![\w.])/g)].map(match => match[0])
}

/** 行內 code span 裡的樣式，例如 `*.value_absent`、`*_check_incomplete`：要對得到至少一個代碼。 */
function wildcardSpans(markdown: string): string[] {
	return [...prose(markdown).matchAll(/`(\*[._][a-z_]+)`/g)].map(match => match[1]!)
}

/** 行內 code span 裡的一個 camelCase 名稱：欄位、運算、列舉值，或例子裡的名稱。 */
function camelCaseSpans(markdown: string): string[] {
	return [...prose(markdown).matchAll(/`([a-z]+(?:[A-Z][a-z0-9]*)+)`/g)].map(match => match[1]!)
}

/** 寫成 `種類.代碼` 的行內 code span；文件裡寫成 `a.b` 的欄位路徑由呼叫端排除。 */
function dottedSpans(markdown: string): string[] {
	return [...prose(markdown).matchAll(/`([a-z][a-zA-Z]*\.[a-z][a-z_]*)`/g)].map(match => match[1]!)
}

/** 大寫 snake_case 的 code span，例如 `UNIT_MISMATCH`。 */
function upperCodes(markdown: string): string[] {
	return [...prose(markdown).matchAll(/`([A-Z]+(?:_[A-Z]+)+)`/g)].map(match => match[1]!)
}

function sourceFiles(dir: string): string[] {
	return readdirSync(dir).flatMap(entry => {
		const path = join(dir, entry)
		if (statSync(path).isDirectory()) return sourceFiles(path)
		return path.endsWith('.ts') && !path.endsWith('.test.ts') ? [path] : []
	})
}

/** 服務回報的診斷代碼：`code: '<代碼>'`、`report('<種類>', '<代碼>'`、例子表檢查的 `add('<層級>', '<代碼>'`、錯誤類別的建構式 `…Error('<代碼>'`、merge 只看內容的檢查 `contentDiagnostic('<代碼>'` 寫出來的，名詞型別的 `NOUN_…` 常數和名稱是 `…_CODE` 的常數，或列在代碼對 HTTP 狀態碼的表裡（`'<代碼>': 404,`；交接的代碼用樣板字串組出來，只出現在這張表）。 */
function reportedCodes(): Set<string> {
	const codes = new Set<string>()
	for (const file of sourceFiles(join(root, 'src'))) {
		for (const match of readFileSync(file, 'utf8').matchAll(/(?:code: |report\('[a-zA-Z]+', |add\('(?:error|warning)', |Error\(|contentDiagnostic\()'([a-z][a-zA-Z]*\.[a-z][a-z_]*)'/g)) codes.add(match[1]!)
		for (const match of readFileSync(file, 'utf8').matchAll(/^export const (?:NOUN_(?!\w*RELATION)[A-Z_]+|CLAIM_(?!\w*RELATION)[A-Z_]+|NOT_SUPPORTED_YET|[A-Z_]+_CODE) = '([a-z][a-zA-Z]*\.[a-z][a-z_]*)'$/gm)) codes.add(match[1]!)
		for (const match of readFileSync(file, 'utf8').matchAll(/^\s*'([a-z][a-zA-Z]*\.[a-z][a-z_]*)': [1-5]\d\d,?\s*$/gm)) codes.add(match[1]!)
	}
	return codes
}

/** 主張沒有查完的原因（17 §5.6）：`ReasonCode` 列的，和超過條數上限的那一個（D593）。 */
function reasonCodes(): string[] {
	const listed = /export type ReasonCode =((?:\s*\| '[a-z_]+')+)/.exec(readFileSync(join(root, 'src/platform/semantic/state-model/reasons.ts'), 'utf8'))![1]!
	return ['over_claim_limit', ...[...listed.matchAll(/'([a-z_]+)'/g)].map(match => match[1]!)]
}

/** 文件裡虛構的名稱（審查準則裡發現的例子、還沒有寫出完整例子的事件和狀態），不是欄位。 */
const MADE_UP_NAMES = new Set(['attemptLimitReached', 'cN', 'feePerKg', 'totalAmount', 'deliveryDecision', 'totalIsSum', 'orderSize'])

/** 一次會被讀進去的大小（位元組）：入口每次都讀，其他的照要寫的種類才讀。超過時拆開或刪減，不是調高上限。 */
const ENTRY_MAX_BYTES = 8_000
const DOCUMENT_MAX_BYTES = 16_000

describe('specdesk-semantic-spec skill', () => {
	const contents = skillDocuments()

	it('names only MCP tools that exist', () => {
		// 覆蓋報告裡目標的結果（`not_hit` 等）和主張沒有查完的原因也是 snake_case，不是工具。
		const tools = new Set<string>([...MCP_TOOLS.map(tool => tool.name), ...EXAMPLE_TARGET_RESULTS, ...reasonCodes()])
		const mentioned = [...contents.values()].flatMap(toolLikeNames)
		expect(mentioned.length).toBeGreaterThan(5)
		expect(mentioned.filter(name => !tools.has(name))).toEqual([])
	})

	it('names only diagnostic codes the service reports', () => {
		const reported = reportedCodes()
		const namespaces = new Set([...reported].map(code => code.split('.')[0]))
		const codes = [...new Set([...contents.values()].flatMap(dottedSpans))].filter(span => namespaces.has(span.split('.')[0]))
		expect(codes.length).toBeGreaterThan(5)
		expect(codes.filter(code => !reported.has(code))).toEqual([])
		const wildcards = [...new Set([...contents.values()].flatMap(wildcardSpans))]
		expect(wildcards.length).toBeGreaterThan(2)
		expect(wildcards.filter(pattern => ![...reported].some(code => code.endsWith(pattern.slice(1))))).toEqual([])
	})

	it('names only fields, operators and values that exist', () => {
		const source = [join(root, 'src'), join(root, 'packages', 'bedrock', 'src')].flatMap(sourceFiles).map(file => readFileSync(file, 'utf8')).join('\n')
		const known = new Set(source.match(/[A-Za-z][A-Za-z0-9]*/g))
		// 例子裡定義的名稱也算：說明會提到例子的名詞、公式和 Predicate。
		const examples = new Set(JSON.stringify([...skillExamples().values()]).match(/[A-Za-z][A-Za-z0-9]*/g))
		const names = [...new Set([...contents.values()].flatMap(camelCaseSpans))]
		expect(names.length).toBeGreaterThan(20)
		expect(names.filter(name => !known.has(name) && !examples.has(name) && !MADE_UP_NAMES.has(name))).toEqual([])
	})

	it('names only bedrock diagnostic codes that exist', () => {
		const bedrock = sourceFiles(join(root, 'packages', 'bedrock', 'src')).map(file => readFileSync(file, 'utf8')).join('\n')
		const codes = [...new Set([...contents.values()].flatMap(upperCodes))]
		expect(codes.length).toBeGreaterThan(0)
		expect(codes.filter(code => !bedrock.includes(`'${code}'`))).toEqual([])
	})

	it('stays small enough to read: the entry file always, the others only when needed', () => {
		const sizes = [...contents].map(([name, text]) => [name, Buffer.byteLength(text)] as const)
		expect(sizes.filter(([name, size]) => size > (name === 'SKILL.md' ? ENTRY_MAX_BYTES : DOCUMENT_MAX_BYTES))).toEqual([])
	})

	it('links only to files that exist, and names every file in the entry file', () => {
		for (const [name, text] of contents) {
			for (const [, target] of text.matchAll(/\]\(([^)#]+\.md)\)/g)) expect(contents.has(posix.normalize(posix.join(posix.dirname(name), target!))), `${name} → ${target}`).toBe(true)
		}
		const entry = contents.get('SKILL.md')!
		expect([...contents.keys()].filter(name => name !== 'SKILL.md' && !entry.includes(`](${name})`))).toEqual([])
	})

	it('has the entry file and the two documents of D266, linked from it', () => {
		const entry = contents.get('SKILL.md')!
		expect(entry).toMatch(/^---\nname: specdesk-semantic-spec\ndescription: \S/)
		expect(entry).toContain('](authoring.md)')
		expect(entry).toContain('](review.md)')
	})

	// P1-29 驗收 1 的另一半：工具分組表列出目錄裡的每一個工具，各一次；新增或拿掉工具而沒有改 skill 時這裡會失敗（24 §1 的分組）。
	it('groups every tool of the catalogue exactly once', () => {
		const tools = contents.get('tools.md')!
		const start = tools.indexOf('## 1. Tools by group')
		expect(start).toBeGreaterThan(0)
		// 只讀這一節的第一張表：之後再加別的表不會被算進來。
		const table = /(?:^\|.*\n)+/m.exec(tools.slice(start))?.[0] ?? ''
		const rows = table.split('\n').filter(line => line.startsWith('| ') && !line.startsWith('| Group') && !line.startsWith('| ---'))
		expect(rows.length).toBeGreaterThan(10)
		const grouped = rows.flatMap(row => [...row.matchAll(/`([a-z_]+)`/g)].map(match => match[1]!))
		expect([...grouped].sort()).toEqual(MCP_TOOLS.map(tool => tool.name).sort())
	})

	// P1-29 驗收 3（D266）：兩份文件各涵蓋 D266 列的項目，加上 phase-1.md P1-29 那一列點名的主題。只檢查章節在不在，內容由 review 看。
	it('covers the items of D266 and of the P1-29 row in the two documents', () => {
		const headings = (name: string) => [...contents.get(name)!.matchAll(/^#{1,3} (?:\d+\. )?(.+)$/gm)].map(match => match[1]!)
		for (const [name, title] of [
			['authoring.md', 'From a requirement sentence to nodes'], // 句型：EARS、Design by Contract → 錨點
			['authoring.md', 'Questions every requirement must answer'], // 失敗和例外問題
			['authoring.md', 'Choosing a representation'], // 表示法的選擇、不該用 Lifecycle 的反例（D262）
			['authoring.md', 'Declared, not logic, or no format yet'], // 只有宣告、不是邏輯、還寫不出來（D496）
			['authoring.md', 'Granularity'], // 粒度
			['authoring.md', 'Statements, numbers and definitions'], // 定義放在哪裡（D267）、數值片段（D413）
			['authoring.md', 'Temporary aliases and a first batch'],
			['authoring/calculations.md', 'Formula, Predicate or decision table'],
			['authoring/calculations.md', 'Measured targets'], // 非功能需求（D471）
			['authoring/lifecycles.md', 'Lifecycles'],
			['authoring/lifecycles.md', 'Counts and time'], // D243、D416、D417
			['authoring/examples.md', 'Expected values come from the requirement'], // D328
			['authoring/checks.md', 'Before you hand over'], // D523：沒有查完、只有抽樣、只有文字的邏輯都要處理
			['tools.md', 'Check Impact first'], // D147
			['tools.md', 'Topics and review threads'], // D144
		] as const) expect(headings(name), title).toContain(title)
		const text = [...contents].filter(([name]) => name.startsWith('authoring')).map(([, markdown]) => markdown).join('\n')
		for (const phrase of ['EARS', 'Design by Contract', '**When not to use a Lifecycle.**', '**A counter as a member**', '**A counter that resets**']) expect(text, phrase).toContain(phrase)
		for (const kind of ['condition', 'permission', 'effect', 'data', 'invariant', 'choice', 'shape']) expect(contents.get('authoring.md')!, kind).toContain(`| \`${kind}\` |`)

		const review = headings('review.md')
		for (const title of ['Requirement quality (IEEE 29148)', 'Lifecycle fit and misuse', 'Statements, Scenarios and relations', 'Topics, threads and confirmations']) expect(review, title).toContain(title)
		// IEEE 29148 對單一需求列的九個特性。
		for (const characteristic of ['Necessary', 'Appropriate', 'Unambiguous', 'Complete', 'Singular', 'Feasible', 'Verifiable', 'Correct', 'Conforming']) expect(contents.get('review.md')!, characteristic).toContain(`| ${characteristic} |`)
	})

	it('finds tool names in prose, code spans and links, but not in fenced code or diagnostic codes', () => {
		const markdown = 'Use get_impact, [get_changes](x) and `validate_change_set(scope)`.\n\n```json\n{ "tool": "not_a_tool" }\n```\n\nSee `example.boundary_uncovered`.\n'
		expect(toolLikeNames(markdown)).toEqual(['get_impact', 'get_changes', 'validate_change_set'])
	})
})

describe('the complete examples of the skill', () => {
	const cleanup: string[] = []
	afterEach(async () => {
		await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	})
	const examples = skillExamples()
	const writeTool = MCP_TOOLS.find(tool => tool.name === 'write_semantic_nodes')!

	it('gives one for every kind of content', () => {
		const files = [...skillDocuments().keys()].filter(name => name.startsWith('authoring/') && name !== 'authoring/checks.md')
		expect([...examples.keys()]).toEqual(['authoring.md', ...files])
		// 計畫列的寫法（phase-1.md 第 8 步，D522）各出現至少一次。
		const text = JSON.stringify([...examples.values()])
		for (const type of ['set', 'duration', 'instant', 'text', 'record', 'list', 'money', 'enum', 'ref']) expect(text, type).toContain(`"type":"${type}"`)
		for (const op of ['forall', 'exists', 'count', 'collect', 'concat', 'subset', 'contains', 'matches', 'foldCase', 'isPresent', 'coalesce']) expect(text, op).toContain(`"op":"${op}"`)
		for (const kind of ['condition', 'permission', 'effect', 'invariant', 'choice', 'data', 'shape']) expect(text, kind).toContain(`"kind":"${kind}"`)
		for (const field of ['params', 'changes', 'returns', 'choices', 'fresh', 'events', 'creates', 'whenUnavailable', 'effects', 'edit', 'add', 'remove', 'first', 'limit', 'orderBy', 'position', 'definedBy', 'onlyIf', 'loosen', 'infeasible', 'properties', 'followUp', 'state', 'eventPath', 'assertions', 'after']) expect(text, field).toContain(`"${field}":`)
		expect(text).toContain('"source":"environment"')
	})

	it('has only JSON in the fenced blocks', () => {
		for (const [name, text] of skillDocuments()) {
			for (const [, info, body] of text.matchAll(/^```([^\n]*)\n([\s\S]*?)^```[ \t]*$/gm)) {
				expect(['json batch', 'json'], name).toContain(info)
				expect(() => JSON.parse(body!) as unknown, name).not.toThrow()
			}
		}
	})

	// 照 MCP 的輸入 schema 檢查，再走批次寫入和 validate（工具在伺服器上呼叫的同一個函式；權限和傳輸不在這裡測）。例子示範的是做完的樣子，所以除了
	// 「資訊」以外什麼都不能有：沒有 error，也沒有已知矛盾、未完成和檢查沒有完成。
	it.each([...examples])('writes and validates the example of %s', { timeout: 120_000 }, async (_name, operations) => {
		expect(writeTool.input.safeParse({ changeSetId: '0193a1b2-0000-7000-8000-000000000000', operations }).error?.issues ?? []).toEqual([])
		const { engine } = await expressionWorkspace(cleanup)
		const written = await write(engine, operations)
		expect(written.diagnostics.filter(item => (item as Readonly<{ kind?: string }>).kind !== 'information')).toEqual([])
		const found = (await validate(engine)).filter(item => item.level !== 'advisory' || item.kind !== 'information')
		expect(found.map(item => [item.level, item.kind, item.code, item.path, item.message])).toEqual([])
	})

	// `authoring/worked-example.md` 說的結果：兩個 invariant 查到限定的筆數，改錯一處時例子一定抓得到，其中寫了主張的那幾種沒有例子也抓得到。
	it('reports what the worked example says it does, and every mistake planted in it', { timeout: 240_000 }, async () => {
		const text = JSON.stringify(examples.get('authoring/worked-example.md')!)
		const problems = async (content: string, rows: boolean) => {
			const { engine } = await expressionWorkspace(cleanup)
			await write(engine, (JSON.parse(content) as { kind?: string }[]).filter(item => rows || item.kind !== 'scenario') as never)
			return { engine, codes: new Set((await validate(engine)).filter(item => (item as Readonly<{ kind?: string }>).kind !== 'information').map(item => item.code)) }
		}
		const { engine } = await problems(text, true)
		const evidence = (await computeCoverage(await indexOf(engine))).rows.flatMap(row => row.evidence).filter(item => item.kind === 'invariant_anchor')
		expect(evidence.map(item => [item.level, /at most (\d+) item/.exec(item.claim)?.[1]])).toEqual([['bounded', '8'], ['bounded', '9']])
		const add = '{"op":"add","args":[{"noun":"startsAt"},{"noun":"length"}]}'
		const before = (op: string) => `{"op":"${op}","args":[{"field":"startsAt","of":"v"},${add}]}`
		const effect = '"callerPoints":{"op":"sub","args":[{"noun":"callerPoints"},{"formula":"price"}]}'
		for (const [name, from, to, claim] of [
			['a booking may not end when another starts', before('lt'), before('lte'), undefined],
			['the points are not taken', effect, '"callerPoints":{"noun":"callerPoints"}', undefined],
			['a started hour is free', '"rounding":"ceiling"', '"rounding":"floor"', 'property.counterexample'],
			['managers need points', '"condition":{"predicate":"callerIsManager"},"then":{"literal":{"type":"integer","value":"0"}}', '"condition":{"predicate":"callerIsManager"},"then":{"literal":{"type":"integer","value":"10"}}', 'property.counterexample'],
			['no mail is added', '{"edit":{"add":[{"record":{"booking":{"noun":"bookingId"}}}]}}', '{"op":"map","as":"m","set":{"booking":{"field":"booking","of":"m"}}}', 'anchor.effect_breaks_invariant'],
		] as const) {
			expect(text.split(from).length, name).toBe(2)
			const wrong = text.replace(from, () => to)
			expect([...(await problems(wrong, true)).codes], name).toContain('example.mismatch')
			const alone = (await problems(wrong, false)).codes
			if (claim) expect([...alone], name).toContain(claim)
			else expect([...alone].filter(code => code.startsWith('property.') || code.startsWith('anchor.effect')), name).toEqual([])
		}
	})

	// `authoring/lifecycles.md`：Rule 沒有辦法連到 assertion，最接近的寫法是結構的依據，而且仍然算只有文字。能連之後要改 skill。
	it('gives a Rule checked by an assertion no more than structure', { timeout: 120_000 }, async () => {
		const { engine } = await expressionWorkspace(cleanup)
		await write(engine, examples.get('authoring/lifecycles.md')!)
		const row = (await computeCoverage(await indexOf(engine))).rows.find(item => item.lifecycle.some(cell => cell.member !== undefined))!
		expect([row.status, row.strongestLevel, row.exampleTargets.textOnly]).toEqual(['covered', 'structure', true])
		expect(row.normalization.hint).toBe(true)
	})
})
