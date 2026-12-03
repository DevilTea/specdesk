/**
 * 上傳 Asset 時宣告的 media type（D249：類型由上傳的人宣告，伺服器認得出簽章時檢查兩者一致）。
 *
 * 瀏覽器有時不給檔案類型（`File.type` 是空字串，例如沒有副檔名、或作業系統不認得的副檔名）。這時先照副檔名推斷常見的類型；推斷
 * 不出來時由使用者從 {@link DECLARABLE_MEDIA_TYPES} 選。不直接宣告成 `application/octet-stream`：認得出的 PNG、JPEG 等會因為宣告
 * 和內容不符被拒絕（`asset.media_type_mismatch`），使用者卻沒有辦法修正。
 */

/** 可以選的類型（認得出簽章的圖片和 PDF、SVG，加上常見的文字格式和「其他二進位檔」）。 */
export const DECLARABLE_MEDIA_TYPES: readonly string[] = Object.freeze([
	'image/png',
	'image/jpeg',
	'image/gif',
	'image/webp',
	'image/svg+xml',
	'application/pdf',
	'text/plain',
	'text/markdown',
	'text/csv',
	'application/json',
	'application/octet-stream',
])

const BY_EXTENSION: Readonly<Record<string, string>> = Object.freeze({
	png: 'image/png',
	jpg: 'image/jpeg',
	jpeg: 'image/jpeg',
	gif: 'image/gif',
	webp: 'image/webp',
	svg: 'image/svg+xml',
	pdf: 'application/pdf',
	txt: 'text/plain',
	md: 'text/markdown',
	markdown: 'text/markdown',
	csv: 'text/csv',
	json: 'application/json',
})

/**
 * 瀏覽器給的類型，沒有時照副檔名推斷；都沒有時回傳 undefined（要使用者選）。瀏覽器給 `application/octet-stream` 等於說不知道，
 * 一樣照副檔名推斷。
 */
export function inferMediaType(file: Readonly<{ name: string; type: string }>): string | undefined {
	if (file.type && file.type !== 'application/octet-stream') return file.type
	const extension = /\.([^.]+)$/u.exec(file.name)?.[1]?.toLowerCase()
	return extension !== undefined && Object.hasOwn(BY_EXTENSION, extension) ? BY_EXTENSION[extension] : undefined
}
