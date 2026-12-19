import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, jsonPointer, type Diagnostic, type JsonObject } from '../../domain/validation'

/**
 * 章（11 §6「章」〔共識：D457、D460〕）：只有一層的選填分組，照產品流程排序。章的清單存在 `semantic/chapters.json`，內容是
 * `{ chapters: [{ id, title }] }`，陣列的順序就是章的順序。章的 ID 由工具配發（D57），改標題不影響 Feature；兩個變更集同時改這個檔案，照
 * D176 是衝突（檔案是衝突的單位）。Feature 用 `chapter` 指它（`schema.ts` 的 `FEATURE_CHAPTER_FIELD`）。
 *
 * 這個檔案不 import `schema.ts`（衍生索引的設定在 `schema.ts` 之前載入，避免循環 import 的初始化順序問題）；儲存引擎登記的文件資源
 * （`CHAPTERS_DOCUMENT`）在 `collections.ts`。
 *
 * 章只是顯示用的分組：不影響規格的語意，所以不算進 digest、不算 Impact，`chapter` 指到清單裡沒有的章時 validate 只給 warning（D460 第 (4) 點）。
 */
export const CHAPTERS_RESOURCE_KIND = 'chapters'
export const CHAPTERS_PATH = 'semantic/chapters.json'
/** 章的上限（實作的保護，RFC 沒有規定數量）。 */
export const MAX_CHAPTERS = 500

export type Chapter = Readonly<{ id: string; title: string }>

/** 章的清單的內容檢查：格式、ID 是 UUIDv7 而且不重複、標題是不空的一行字。 */
export function validateChaptersData(data: unknown): readonly Diagnostic[] {
	const issues: Diagnostic[] = []
	if (!isRecord(data)) return [{ code: 'semantic.invalid_value', path: '', message: 'The chapter list is a JSON object { chapters: [{ id, title }] } (D460).' }]
	for (const key of Object.keys(data)) {
		if (key !== 'chapters') issues.push({ code: 'semantic.unknown_field', path: jsonPointer('', key), message: `${key} is not a field of the chapter list; it holds only chapters (D460).` })
	}
	const list = data.chapters
	if (!Array.isArray(list)) {
		issues.push({ code: 'semantic.invalid_value', path: '/chapters', message: 'chapters is a list of { id, title } in chapter order (D460).' })
		return issues
	}
	if (list.length > MAX_CHAPTERS) issues.push({ code: 'semantic.too_many_chapters', path: '/chapters', message: `The chapter list has ${list.length} chapters; it holds at most ${MAX_CHAPTERS}.` })
	const seen = new Set<string>()
	for (const [index, item] of list.entries()) {
		const at = `/chapters/${index}`
		if (!isRecord(item)) {
			issues.push({ code: 'semantic.invalid_value', path: at, message: 'A chapter is { id, title }.' })
			continue
		}
		for (const key of Object.keys(item)) {
			if (key !== 'id' && key !== 'title') issues.push({ code: 'semantic.unknown_field', path: jsonPointer(at, key), message: `${key} is not a field of a chapter; a chapter is { id, title }.` })
		}
		if (!isUuidV7(item.id)) issues.push({ code: 'semantic.invalid_id', path: `${at}/id`, message: 'A chapter ID is a lowercase UUIDv7 the tool assigns (D57).' })
		else if (seen.has(item.id)) issues.push({ code: 'semantic.chapter_duplicate', path: `${at}/id`, message: `The chapter ${item.id} is listed more than once.` })
		else seen.add(item.id)
		issues.push(...chapterTitleIssues(item.title, `${at}/title`))
	}
	return issues
}

/** 章的標題：不空的一行字（比照 Feature 的 `title`）。 */
export function chapterTitleIssues(title: unknown, path: string): readonly Diagnostic[] {
	if (title === undefined) return [{ code: 'semantic.required', path, message: 'title is required.' }]
	if (typeof title !== 'string') return [{ code: 'semantic.invalid_value', path, message: 'title is text.' }]
	if (title.trim() === '') return [{ code: 'semantic.required', path, message: 'title cannot be empty.' }]
	if (/[\n\v\f\r\u0085\u2028\u2029]/u.test(title)) return [{ code: 'semantic.invalid_value', path, message: 'title is a single line.' }]
	return []
}

/** 合法的章清單裡的章（照順序）；內容不合法時是空的。 */
export function chaptersOf(data: JsonObject | undefined): readonly Chapter[] {
	if (data === undefined || validateChaptersData(data).length > 0) return []
	return (data.chapters as unknown as readonly Chapter[]).map(item => ({ id: item.id, title: item.title }))
}
