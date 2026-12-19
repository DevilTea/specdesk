import { describe, expect, it } from 'vitest'

import { headingProblems } from '../scripts/rfc-headings.mjs'
import { frozenEntries, frozenProblems, migratedSections } from '../scripts/rfc-migrated.mjs'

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

// 已轉移章節的凍結（scripts/rfc-migrated.mjs，D456 (1)）：標〔已轉移：specdesk-spec <commit>〕的章節內容和凍結清單的 sha256 比對；
// 〔已轉移、待同步：…〕的章節還能改。同樣只用構造的文件。
const CHAPTER = [
	'# 22 職責〔已轉移、待同步：specdesk-spec 96839f9〕',
	'',
	'## 1. 已確認〔共識：見各條〕',
	'',
	'### 1.1 權限〔共識：D122〕',
	'',
	'- 權限的內容。',
	'',
	'### 1.2 token〔共識：D85〕〔已轉移：specdesk-spec 81a7114〕',
	'',
	'- 一個 token 只屬於一個專案。',
	'',
	'#### 細節',
	'',
	'- token 的細節。',
	'',
	'### 1.3 效期〔共識：D186〕',
	'',
	'- 效期的內容。',
	'',
	'## 2. 核准〔共識：D135〕〔已轉移、待同步：specdesk-spec 96839f9〕',
	'',
	'- 核准的內容。',
	'',
].join('\n')
const FILE = 'cross-cutting/22-access-approval.md'
const docsOf = (text: string) => [{ file: FILE, text }]
const MANIFEST = { sections: frozenEntries(docsOf(CHAPTER)) }
const messages = (text: string, manifest: { sections: unknown[] } = MANIFEST) => frozenProblems(docsOf(text), manifest).map(problem => problem.message)

describe('RFC migrated sections (scripts/rfc-migrated.mjs)', () => {
	it('reads both markers and lists only the frozen section, ranging from its heading to the next heading of the same or a higher level', () => {
		const { sections, problems } = migratedSections(CHAPTER)
		expect(problems).toEqual([])
		expect(sections.map(({ line, kind, commit, heading }) => ({ line, kind, commit, heading }))).toEqual([
			{ line: 0, kind: '已轉移、待同步', commit: '96839f9', heading: '# 22 職責' },
			{ line: 8, kind: '已轉移', commit: '81a7114', heading: '### 1.2 token' },
			{ line: 20, kind: '已轉移、待同步', commit: '96839f9', heading: '## 2. 核准' },
		])
		expect(MANIFEST.sections).toEqual([{ file: FILE, heading: '### 1.2 token', commit: '81a7114', sha256: expect.stringMatching(/^[0-9a-f]{64}$/u) }])
		expect(messages(CHAPTER)).toEqual([])
	})

	it('fails when one character of a frozen section changes, including its heading and its subsections', () => {
		expect(messages(CHAPTER.replace('只屬於一個專案', '只屬於兩個專案'))).toEqual([expect.stringMatching(/^已轉移的章節內容和凍結清單不符.*### 1\.2 token$/u)])
		expect(messages(CHAPTER.replace('token 的細節', 'token 的細節！'))).toHaveLength(1)
		expect(messages(CHAPTER.replace('〔共識：D85〕', '〔共識：D86〕'))).toHaveLength(1)
	})

	it('lets pending sections and the sections around a frozen one change', () => {
		expect(messages(CHAPTER.replace('核准的內容', '核准的新內容'))).toEqual([])
		expect(messages(CHAPTER.replace('權限的內容', '權限的新內容'))).toEqual([])
		// 同級的下一節（### 1.3）結束凍結的範圍
		expect(messages(CHAPTER.replace('效期的內容', '效期的新內容'))).toEqual([])
		// 凍結章節結尾的空行不算內容，下一節之前多一個空行不會失敗
		expect(messages(CHAPTER.replace('- token 的細節。\n', '- token 的細節。\n\n'))).toEqual([])
		// CRLF 和 LF 算同一份內容
		expect(messages(CHAPTER.replaceAll('\n', '\r\n'))).toEqual([])
	})

	it('passes when the content and the list change together', () => {
		const edited = CHAPTER.replace('只屬於一個專案', '只屬於兩個專案')
		expect(messages(edited, { sections: frozenEntries(docsOf(edited)) })).toEqual([])
	})

	it('fails when the markers and the list disagree', () => {
		// 標了凍結卻不在清單
		expect(messages(CHAPTER, { sections: [] })).toEqual(['標了〔已轉移〕，但凍結清單沒有這一節：### 1.2 token'])
		// 在清單卻沒標（拿掉標記，或改標成待同步）
		const unmarked = CHAPTER.replace('〔已轉移：specdesk-spec 81a7114〕', '')
		expect(messages(unmarked)).toEqual(['凍結清單有這一節，但 RFC 沒有標〔已轉移〕：### 1.2 token'])
		expect(messages(CHAPTER.replace('〔已轉移：specdesk-spec 81a7114〕', '〔已轉移、待同步：specdesk-spec 81a7114〕'))).toEqual(['凍結清單有這一節，但 RFC 沒有標〔已轉移〕：### 1.2 token'])
		// 標記的 commit 和清單不同
		const otherCommit = { sections: MANIFEST.sections.map(entry => ({ ...entry, commit: 'c8c5a7b' })) }
		expect(messages(CHAPTER, otherCommit)).toEqual(['標記的 commit 81a7114 和凍結清單的 c8c5a7b 不同：### 1.2 token'])
	})

	it('reports markers that are not on a heading, have no commit, or repeat; ignores code blocks and inline code', () => {
		expect(migratedSections('# A\n\n- 內容〔已轉移：specdesk-spec 81a7114〕\n').problems).toEqual([{ line: 2, message: '〔已轉移〕只能標在 H1–H3 的標題上' }])
		expect(migratedSections('# A\n\n#### 細節〔已轉移：specdesk-spec 81a7114〕\n').problems).toEqual([{ line: 2, message: '〔已轉移〕只能標在 H1–H3 的標題上' }])
		expect(migratedSections('# A〔已轉移〕\n').problems).toEqual([{ line: 0, message: '〔已轉移〕的說明要寫成「specdesk-spec <commit>」' }])
		expect(migratedSections('# A〔已轉移、待同步：specdesk-spec main〕\n').problems).toHaveLength(1)
		expect(migratedSections('# A〔已轉移：specdesk-spec 81a7114〕〔已轉移：specdesk-spec 81a7114〕\n').problems).toEqual([{ line: 0, message: '一個標題只能有一個〔已轉移〕標記' }])
		expect(migratedSections('# A\n\n```\n## 1. x〔已轉移：specdesk-spec 81a7114〕\n```\n- 寫法是 `〔已轉移：specdesk-spec <commit>〕`\n')).toEqual({ sections: [], problems: [] })
		// 劃掉的標記是歷史紀錄，不算
		expect(migratedSections('# A\n\n## 1. x ~~〔已轉移：specdesk-spec 81a7114〕~~\n')).toEqual({ sections: [], problems: [] })
	})

	it('reports a migrated marker inside a frozen section and a section listed twice', () => {
		const nested = '# A〔已轉移：specdesk-spec 81a7114〕\n\n## 1. x〔已轉移、待同步：specdesk-spec 81a7114〕\n\n- 內容\n'
		expect(migratedSections(nested).problems).toEqual([{ line: 2, message: '凍結的章節（第 1 行）裡不能再標〔已轉移、待同步〕' }])
		// 待同步的章節裡可以再標
		expect(migratedSections('# A〔已轉移、待同步：specdesk-spec 81a7114〕\n\n## 1. x〔已轉移：specdesk-spec 81a7114〕\n').problems).toEqual([])
		expect(messages(CHAPTER, { sections: [...MANIFEST.sections, ...MANIFEST.sections] })).toEqual(['清單重複列了同一節：### 1.2 token'])
	})
})
