import { describe, expect, it } from 'vitest'

import { headingProblems } from '../scripts/rfc-headings.mjs'

// RFC 檢查（docs/rfc/tools/check.mjs）的標題結構檢查（scripts/rfc-headings.mjs）：一個檔案只有一個 H1、H2 的章節編號不重複。PR #124 的
// review 抓到 String.replace 把新文字裡的 $` 換成「符合處之前的全部文字」，11 章的檔頭（H1、§1、§2 的開頭）被插進 §2 中間，原本的檢查
// 都沒有報錯。RFC 本身的內容由 CI 的 static job 跑 check.mjs 檢查；這裡不讀 RFC，只用構造的文件，只改文件的 PR 不必跑全部測試。

/** 和 11 章同樣形狀的小文件：H1、§1、§2（底下有一條寫了 regex 的項目）、§3。 */
const DOCUMENT = [
	'# 11 語意規格',
	'',
	'[← 索引](../README.md)',
	'',
	'## 1. 定位〔共識：D1〕',
	'',
	'- 內容。',
	'',
	'## 2. 重用的模型〔共識：D2〕',
	'',
	'- `key` 只用 ASCII 英文字母和數字（`^[a-z][A-Za-z0-9]*$`）。',
	'',
	'## 2.1 細節〔共識：D2〕',
	'',
	'## 3. 問題紀錄',
	'',
].join('\n')

describe('RFC heading structure (scripts/rfc-headings.mjs)', () => {
	it('catches the start of a file copied into its middle, the way a replacement with $` does it', () => {
		expect(headingProblems(DOCUMENT)).toEqual([])
		const anchor = '`^[a-z][A-Za-z0-9]*'
		// 和 e5716c57 一樣：要加的文字裡 `$` 後面接著反引號，`String.replace` 把它換成符合處之前的全部文字（從檔頭開始）。
		const broken = DOCUMENT.replace('[A-Za-z0-9]*$`', '[A-Za-z0-9]*$`')
		expect(broken.indexOf('# 11 語意規格', 1)).toBeGreaterThan(DOCUMENT.indexOf(anchor))
		expect(headingProblems(broken).map(problem => problem.message)).toEqual([expect.stringMatching(/^重複的 H2 編號 1（/u), expect.stringMatching(/^重複的 H2 編號 2（/u)])
	})

	it('reports a second H1 and a repeated section number, and ignores code blocks and subsection numbers', () => {
		expect(headingProblems('# A\n\n## 1. a\n## 1.1 b\n## 2. c\n```\n# not a heading\n## 2. not a heading\n```\n')).toEqual([])
		expect(headingProblems('# A\n## 1. a\n# B\n## 1. again\n')).toEqual([
			{ line: 2, message: '重複的 H1（第一個在第 1 行）：B' },
			{ line: 3, message: '重複的 H2 編號 1（第一個在第 2 行）' },
		])
	})
})
