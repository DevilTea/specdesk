import { createHash } from 'node:crypto'

import { validateDigest, Validator, type ValidationResult } from './validation'

/**
 * Asset 的內容模型（20 §8；D31、D115、D154、D249）：各區塊共用的二進位檔，一個內部 ID 加上中繼資料。
 *
 * - 內容是不透明的位元組，specdesk 不解壓縮、不轉檔、不解析；`size` 和 `digest` 由儲存引擎照實際寫入的位元組算出，呼叫端不能指定。
 * - `name` 是顯示名稱（也是下載時建議的檔名），可以隨時修改（D57）；`mediaType` 是呼叫端宣告的 `type/subtype`。
 * - 檔案配置和 revision 在 `src/persistence/assets.ts`；大小上限、宣告和內容不符的拒絕在服務（`src/server/projects/assets.ts`）。
 */
export type AssetMetadata = Readonly<{
	name: string
	mediaType: string
	/** 內容的位元組數。 */
	size: number
	/** 內容的 `sha256:<hex>`（20 §3：證據和套件也用 sha256 識別）。 */
	digest: string
}>

/** 顯示名稱最多幾個字元（UTF-16 code unit），和變更集標題同一個上限。 */
export const ASSET_NAME_MAX_LENGTH = 200

/**
 * 名稱裡不接受的字元：換行、控制字元和行、段落分隔字元（名稱只能是一行）；落單的 surrogate（不是合法的 Unicode，
 * `encodeURIComponent` 會丟出錯誤）；雙向文字的覆寫和隔離控制字元 U+202A–U+202E、U+2066–U+2069（可以讓顯示的檔名和副檔名
 * 看起來和實際不同）。
 */
const REFUSED_NAME_CHARACTERS = /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}\u202A-\u202E\u2066-\u2069]/u
/** RFC 9110 的 token 字元；media type 寫成 `type/subtype`，不帶參數，比對時一律小寫。 */
const MEDIA_TYPE_PATTERN = /^[!#$%&'*+.^`|~0-9a-z-]+\/[!#$%&'*+.^`|~0-9a-z-]+$/u
const MEDIA_TYPE_MAX_LENGTH = 127

/** 顯示名稱：去掉前後空白，1–{@link ASSET_NAME_MAX_LENGTH} 個字元，一行；不合法時回傳 undefined。 */
export function normalizeAssetName(raw: unknown): string | undefined {
	if (typeof raw !== 'string') return undefined
	const name = raw.trim()
	if (name === '' || name.length > ASSET_NAME_MAX_LENGTH || REFUSED_NAME_CHARACTERS.test(name)) return undefined
	return name
}

/** media type：`type/subtype`，轉成小寫，不帶參數；不合法時回傳 undefined。 */
export function normalizeMediaType(raw: unknown): string | undefined {
	if (typeof raw !== 'string') return undefined
	const mediaType = raw.trim().toLowerCase()
	if (mediaType.length > MEDIA_TYPE_MAX_LENGTH || !MEDIA_TYPE_PATTERN.test(mediaType)) return undefined
	return mediaType
}

/**
 * 嚴格的 base64（RFC 4648 §4，不接受空白、URL-safe 字元和多餘的位元）解出來的位元組數；格式不對時回傳 undefined。只看長度和
 * 結尾的 `=`，不解碼：超過大小上限的內容在解碼之前就能拒絕。
 */
export function base64DecodedLength(text: string): number | undefined {
	if (text.length % 4 !== 0) return undefined
	const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0
	return text.length / 4 * 3 - padding
}

/**
 * 嚴格解碼 base64；格式不對或不是唯一的寫法（多餘的位元不是 0）時回傳 undefined。不用正規表示式（幾 MB 的字串會讓回溯的
 * 正規表示式丟出 RangeError）：Node 解碼時略過不認得的字元、也接受 URL-safe 字元，但重新編碼一定是標準的寫法，所以「重新編碼後
 * 和輸入完全相同」就排除了空白、URL-safe 字元、錯位的 `=` 和多餘的位元。
 */
export function decodeStrictBase64(text: string): Buffer | undefined {
	if (base64DecodedLength(text) === undefined) return undefined
	const bytes = Buffer.from(text, 'base64')
	return bytes.toString('base64') === text ? bytes : undefined
}

export function assetDigest(bytes: Uint8Array): string {
	return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

/**
 * 認得出的檔案簽章對應的 media type（只認幾種常見的圖片和 PDF、SVG）；認不出時回傳 undefined。用來拒絕宣告和內容不符的上傳：
 * 認得出時宣告一定要相同，認不出時照宣告的值保存（服務端一律不照內容猜類型，下載時另外防護）。
 */
export function detectSignatureMediaType(bytes: Uint8Array): string | undefined {
	if (startsWith(bytes, [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])) return 'image/png'
	if (startsWith(bytes, [0xFF, 0xD8, 0xFF])) return 'image/jpeg'
	if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return 'image/gif'
	if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2D])) return 'application/pdf'
	if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'image/webp'
	// latin1 解碼：UTF-8 的 BOM 是 EF BB BF 三個字元。
	const prefix = ascii(bytes, 0, Math.min(bytes.length, 1024)).replace(/^ï»¿/u, '').trimStart()
	if (/^(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE svg[^>]*>\s*)?<svg\b/iu.test(prefix)) return 'image/svg+xml'
	return undefined
}

/**
 * 下載時可以照宣告的類型直接在瀏覽器裡顯示的 media type：只有不會執行程式的點陣圖。其他類型（包括 SVG、HTML、PDF）一律當成附件
 * 下載，避免上傳的內容在 specdesk 的 origin 執行（content-type spoofing、stored XSS）。
 */
export const INLINE_ASSET_MEDIA_TYPES: readonly string[] = Object.freeze(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

/** `asset.json` 裡的中繼資料（引擎管理的 `id`、`deleted` 另外檢查）：讀檔和寫檔前都檢查形狀。 */
export function validateAssetMetadata(input: unknown): ValidationResult<AssetMetadata> {
	const v = new Validator()
	const root = v.object(input, '')
	if (!root) return v.finish<AssetMetadata>(input)
	if (normalizeAssetName(root.name) !== root.name)
		v.issue('asset.invalid_name', '/name', `The Asset name is one line of 1–${ASSET_NAME_MAX_LENGTH} characters without surrounding spaces.`)
	if (normalizeMediaType(root.mediaType) !== root.mediaType)
		v.issue('asset.invalid_media_type', '/mediaType', 'The Asset media type is a lowercase type/subtype without parameters.')
	if (typeof root.size !== 'number' || !Number.isSafeInteger(root.size) || root.size < 0)
		v.issue('asset.invalid_size', '/size', 'The Asset size is a non-negative integer number of bytes.')
	validateDigest(root.digest, '/digest', v)
	for (const key of Object.keys(root)) {
		if (!['name', 'mediaType', 'size', 'digest'].includes(key))
			v.issue('schema.unknown_key', `/${key}`, `${key} is not an Asset field.`)
	}
	return v.finish<AssetMetadata>(input)
}

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
	return bytes.length >= signature.length && signature.every((value, index) => bytes[index] === value)
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
	return Buffer.from(bytes.buffer, bytes.byteOffset + start, Math.max(0, Math.min(length, bytes.length - start))).toString('latin1')
}
