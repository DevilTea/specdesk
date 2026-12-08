import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it } from 'vitest'

import { headingProblems } from '../docs/rfc/tools/headings.mjs'

// RFC 檢查（docs/rfc/tools/check.mjs）的標題結構檢查：一個檔案只有一個 H1、H2 的章節編號不重複。PR #124 的 review 抓到
// String.replace 把新文字裡的 $` 換成「符合處之前的全部文字」，11 章的檔頭（H1、§1、§2 的開頭）被插進 §2 中間，原本的檢查都沒有報錯。

const RFC = join(import.meta.dirname, '..', 'docs', 'rfc')

function markdownFiles(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? markdownFiles(join(directory, entry.name)) : entry.name.endsWith('.md') ? [join(directory, entry.name)] : [])
}

describe('RFC heading structure (docs/rfc/tools/headings.mjs)', () => {
	it('finds no problem in the RFC as it is', () => {
		const found = markdownFiles(RFC).flatMap(file => headingProblems(readFileSync(file, 'utf8')).map(problem => `${relative(RFC, file)}:${problem.line + 1} ${problem.message}`))
		expect(found).toEqual([])
	})

	it('catches the start of a file copied into its middle, the way a replacement with $` does it', () => {
		const original = readFileSync(join(RFC, 'domains', '11-semantic-spec.md'), 'utf8')
		const anchor = '`^[a-z][A-Za-z0-9]*'
		const at = original.indexOf(anchor) + anchor.length
		expect(at).toBeGreaterThan(anchor.length)
		// 和 e5716c57 一樣：「$`」被換成符合處之前的文字（從檔頭開始），後面接回原本的句子。
		const broken = original.slice(0, at) + original.slice(0, at) + original.slice(at)
		expect(headingProblems(original)).toEqual([])
		const problems = headingProblems(broken)
		expect(problems.map(problem => problem.message)).toEqual(expect.arrayContaining([expect.stringMatching(/^重複的 H2 編號 1（/u), expect.stringMatching(/^重複的 H2 編號 2（/u)]))
	})

	it('reports a second H1 and a repeated section number, and ignores code blocks and subsection numbers', () => {
		expect(headingProblems('# A\n\n## 1. a\n## 1.1 b\n## 2. c\n```\n# not a heading\n## 2. not a heading\n```\n')).toEqual([])
		expect(headingProblems('# A\n## 1. a\n# B\n## 1. again\n')).toEqual([
			{ line: 2, message: '重複的 H1（第一個在第 1 行）：B' },
			{ line: 3, message: '重複的 H2 編號 1（第一個在第 2 行）' },
		])
	})
})
