import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { MCP_TOOLS } from '../src/mcp/tools'

// 驗收依據：phase-1.md 的 W-03j（skill 提到的工具名稱都存在，測試檢查）、P1-29、24 §2（D266：撰寫方法和審查準則是兩份文件）。

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const skillDir = join(root, 'skills', 'specdesk-semantic-spec')
const documents = ['SKILL.md', 'authoring.md', 'review.md']

/** 去掉 fenced code block 之後的行內 code span；JSON 範例在 fenced block 裡，不算提到工具。 */
function inlineCodeSpans(markdown: string): string[] {
	const prose = markdown.replace(/^```[^\n]*\n[\s\S]*?^```[ \t]*$/gm, '')
	return [...prose.matchAll(/`([^`\n]+)`/g)].map(match => match[1]!)
}

/** 像工具名稱的 token：小寫 snake_case，至少一個底線。 */
function toolLikeNames(markdown: string): string[] {
	return inlineCodeSpans(markdown).filter(span => /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(span))
}

/** 文件裡寫成 `a.b` 的欄位路徑，不是診斷代碼。 */
const FIELD_PATHS = new Set(['expression.properties', 'examples.rows', 'readiness.blocking', 'readiness.advisory'])

/** 像診斷代碼的 token：`<種類>.<代碼>`，例如 `example.mismatch`；欄位路徑除外。 */
function diagnosticLikeCodes(markdown: string): string[] {
	return inlineCodeSpans(markdown).filter(span => /^[a-z][a-zA-Z]*\.[a-z][a-z_]*$/.test(span) && !FIELD_PATHS.has(span))
}

function sourceText(dir: string): string {
	let text = ''
	for (const entry of readdirSync(dir)) {
		const path = join(dir, entry)
		if (statSync(path).isDirectory()) text += sourceText(path)
		else if (path.endsWith('.ts')) text += readFileSync(path, 'utf8')
	}
	return text
}

describe('specdesk-semantic-spec skill', () => {
	const contents = new Map(documents.map(name => [name, readFileSync(join(skillDir, name), 'utf8')]))

	it('names only MCP tools that exist', () => {
		const tools = new Set(MCP_TOOLS.map(tool => tool.name))
		const mentioned = [...contents.values()].flatMap(toolLikeNames)
		expect(mentioned.length).toBeGreaterThan(5)
		expect(mentioned.filter(name => !tools.has(name))).toEqual([])
	})

	it('names only diagnostic codes the service reports', () => {
		const src = sourceText(join(root, 'src'))
		const codes = [...new Set([...contents.values()].flatMap(diagnosticLikeCodes))]
		expect(codes.length).toBeGreaterThan(5)
		expect(codes.filter(code => !src.includes(`'${code}'`))).toEqual([])
	})

	it('has the entry file and the two documents of D266, linked from it', () => {
		const entry = contents.get('SKILL.md')!
		expect(entry).toMatch(/^---\nname: specdesk-semantic-spec\ndescription: \S/)
		expect(entry).toContain('](authoring.md)')
		expect(entry).toContain('](review.md)')
	})

	it('finds tool names only outside fenced code blocks', () => {
		const markdown = 'Use `get_impact` first.\n\n```json\n{ "tool": "`not_a_tool`" }\n```\n\nThen `validate_change_set`.\n'
		expect(toolLikeNames(markdown)).toEqual(['get_impact', 'validate_change_set'])
	})
})
