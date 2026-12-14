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

/** 服務回報的診斷代碼：`code: '<代碼>'` 或 `report('<種類>', '<代碼>'` 寫出來的。 */
function reportedCodes(): Set<string> {
	const codes = new Set<string>()
	for (const file of sourceFiles(join(root, 'src'))) {
		for (const match of readFileSync(file, 'utf8').matchAll(/(?:code: |report\('[a-zA-Z]+', )'([a-z][a-zA-Z]*\.[a-z][a-z_]*)'/g)) codes.add(match[1]!)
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

	it('finds tool names in prose, code spans and links, but not in fenced code or diagnostic codes', () => {
		const markdown = 'Use get_impact, [get_changes](x) and `validate_change_set(scope)`.\n\n```json\n{ "tool": "not_a_tool" }\n```\n\nSee `example.boundary_uncovered`.\n'
		expect(toolLikeNames(markdown)).toEqual(['get_impact', 'get_changes', 'validate_change_set'])
	})
})
