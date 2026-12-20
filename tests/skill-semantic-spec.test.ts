import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { MCP_TOOLS } from '../src/mcp/tools'

// 驗收依據：phase-1.md 的 W-03j（skill 提到的工具名稱都存在，測試檢查）、P1-29、24 §2（D266：撰寫方法和審查準則是兩份文件）。

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const skillDir = join(root, 'skills', 'specdesk-semantic-spec')
const documents = ['SKILL.md', 'authoring.md', 'review.md']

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

/** 服務回報的診斷代碼：`code: '<代碼>'`、`report('<種類>', '<代碼>'`、例子表檢查的 `add('<層級>', '<代碼>'`、錯誤類別的建構式 `…Error('<代碼>'` 寫出來的，或列在代碼對 HTTP 狀態碼的表裡（`'<代碼>': 404,`；交接的代碼用樣板字串組出來，只出現在這張表）。 */
function reportedCodes(): Set<string> {
	const codes = new Set<string>()
	for (const file of sourceFiles(join(root, 'src'))) {
		for (const match of readFileSync(file, 'utf8').matchAll(/(?:code: |report\('[a-zA-Z]+', |add\('(?:error|warning)', |Error\()'([a-z][a-zA-Z]*\.[a-z][a-z_]*)'/g)) codes.add(match[1]!)
		for (const match of readFileSync(file, 'utf8').matchAll(/^\s*'([a-z][a-zA-Z]*\.[a-z][a-z_]*)': [1-5]\d\d,?\s*$/gm)) codes.add(match[1]!)
	}
	return codes
}

/** skill 裡寫成 `a.b`、但第一段剛好也是診斷代碼的種類的欄位路徑。 */
const FIELD_PATHS = new Set(['expression.properties'])

describe('specdesk-semantic-spec skill', () => {
	const contents = new Map(documents.map(name => [name, readFileSync(join(skillDir, name), 'utf8')]))

	it('names only MCP tools that exist', () => {
		const tools = new Set(MCP_TOOLS.map(tool => tool.name))
		const mentioned = [...contents.values()].flatMap(toolLikeNames)
		expect(mentioned.length).toBeGreaterThan(5)
		expect(mentioned.filter(name => !tools.has(name))).toEqual([])
	})

	it('names only diagnostic codes the service reports', () => {
		const reported = reportedCodes()
		const namespaces = new Set([...reported].map(code => code.split('.')[0]))
		const codes = [...new Set([...contents.values()].flatMap(dottedSpans))].filter(span => namespaces.has(span.split('.')[0]) && !FIELD_PATHS.has(span))
		expect(codes.length).toBeGreaterThan(5)
		expect(codes.filter(code => !reported.has(code))).toEqual([])
	})

	it('names only bedrock diagnostic codes that exist', () => {
		const bedrock = sourceFiles(join(root, 'packages', 'bedrock', 'src')).map(file => readFileSync(file, 'utf8')).join('\n')
		const codes = [...new Set([...contents.values()].flatMap(upperCodes))]
		expect(codes.length).toBeGreaterThan(0)
		expect(codes.filter(code => !bedrock.includes(`'${code}'`))).toEqual([])
	})

	it('has the entry file and the two documents of D266, linked from it', () => {
		const entry = contents.get('SKILL.md')!
		expect(entry).toMatch(/^---\nname: specdesk-semantic-spec\ndescription: \S/)
		expect(entry).toContain('](authoring.md)')
		expect(entry).toContain('](review.md)')
	})

	// P1-29 驗收 1 的另一半：工具分組表列出目錄裡的每一個工具，各一次；新增或拿掉工具而沒有改 skill 時這裡會失敗（24 §1 的分組）。
	it('groups every tool of the catalogue exactly once in the entry file', () => {
		const entry = contents.get('SKILL.md')!
		const start = entry.indexOf('## Tools by group')
		expect(start).toBeGreaterThan(0)
		// 只讀這一節的第一張表：之後 SKILL.md 再加別的表不會被算進來。
		const table = /(?:^\|.*\n)+/m.exec(entry.slice(start))?.[0] ?? ''
		const rows = table.split('\n').filter(line => line.startsWith('| ') && !line.startsWith('| Group') && !line.startsWith('| ---'))
		expect(rows.length).toBeGreaterThan(10)
		const grouped = rows.flatMap(row => [...row.matchAll(/`([a-z_]+)`/g)].map(match => match[1]!))
		expect([...grouped].sort()).toEqual(MCP_TOOLS.map(tool => tool.name).sort())
	})

	// P1-29 驗收 3（D266）：兩份文件各涵蓋 D266 列的項目，加上 phase-1.md P1-29 那一列點名的主題。只檢查章節在不在，內容由 review 看。
	it('covers the items of D266 and of the P1-29 row in the two documents', () => {
		const headings = (name: string) => [...contents.get(name)!.matchAll(/^#{2,3} (?:\d+\. )?(.+)$/gm)].map(match => match[1]!)
		const authoring = headings('authoring.md')
		for (const title of [
			'From a requirement sentence to nodes', // 句型：EARS、Design by Contract → 錨點
			'Granularity', // 粒度
			'Questions every requirement must answer', // 失敗和例外問題
			'Choosing a representation', // 表示法的選擇、不該用 Lifecycle 的反例（D262）
			'Decision table or formula',
			'Where definitions go', // 定義放在哪裡（D267）
			'Writing a Lifecycle',
			'Counts and time', // D243、D416、D417
			'Temporary aliases',
			'Check Impact first', // D147
			'Topics and review threads',
		]) expect(authoring, title).toContain(title)
		const text = contents.get('authoring.md')!
		for (const phrase of ['EARS', 'Design by Contract', '**When not to use a Lifecycle.**', '**A counter as a member**', '**A counter that resets**', '(D144)']) expect(text, phrase).toContain(phrase)
		for (const kind of ['condition', 'permission', 'data', 'invariant']) expect(text, kind).toContain(`| \`${kind}\` |`)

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
