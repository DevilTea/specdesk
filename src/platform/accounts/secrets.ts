import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

import { isUuidV7 } from '../../domain/uuid-v7'
import type { SessionSigner } from '../secret-key'

/**
 * 帳號相關的權杖格式：一次性設定連結和 session cookie（29 §3、D118、D186、D187）。
 *
 * - 資料庫只存權杖的 SHA-256（`sha256:<hex>`）；權杖本身只出現在設定連結的 URL fragment 和 cookie 裡。
 * - 兩種權杖都有固定的形狀，log 遮蔽（`redactCredentials`）認得它們，萬一被印出來也會遮掉。
 */

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'

function base32(bytes: Uint8Array): string {
	let bits = 0
	let value = 0
	let output = ''
	for (const byte of bytes) {
		value = (value << 8) | byte
		bits += 8
		while (bits >= 5) {
			output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31]
			bits -= 5
		}
	}
	if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31]
	return output
}

/** `sha256:<hex>`。 */
export function hashSecret(value: string): string {
	return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`
}

/** 固定時間比對 `value` 的雜湊和存下來的雜湊。 */
export function secretMatchesHash(value: string, storedHash: string): boolean {
	const expected = Buffer.from(storedHash, 'utf8')
	const actual = Buffer.from(hashSecret(value), 'utf8')
	return expected.length === actual.length && timingSafeEqual(expected, actual)
}

// ---- 設定連結 ----

/** 設定連結的權杖：`specdesk_setup_` 加上 32 個隨機 bytes 的小寫 base32（52 個字元）。 */
export const SETUP_TOKEN_PATTERN = /^specdesk_setup_[a-z2-7]{52}$/u
/** log 遮蔽用的形狀（全域、不錨定）。 */
export const SETUP_TOKEN_SCAN_PATTERN = /specdesk_setup_[a-z2-7]{52}/gu

export function generateSetupToken(): string {
	return `specdesk_setup_${base32(randomBytes(32))}`
}

// ---- 專案的 token（P0-07）----

/**
 * 專案的 token（22 §1.2）：`specdesk_tk_<查詢 ID>_<秘密>`。查詢 ID 是 10 個小寫 base32 字元（公開，遮罩後的顯示和
 * 查詢用），秘密是 32 個隨機 bytes 的小寫 base32（52 個字元）。資料庫只存整個字串的 SHA-256。固定的前綴讓 log
 * 遮蔽和 secret scanner 認得出來。
 */
export const PROJECT_TOKEN_PATTERN = /^specdesk_tk_([a-z2-7]{10})_([a-z2-7]{52})$/u
/** log 遮蔽用的形狀（全域、不錨定）。 */
export const PROJECT_TOKEN_SCAN_PATTERN = /specdesk_tk_[a-z2-7]{10}_[a-z2-7]{52}/gu
export const PROJECT_TOKEN_PREFIX = 'specdesk_tk_'

export function generateProjectToken(): Readonly<{ publicId: string; value: string }> {
	const publicId = base32(randomBytes(7)).slice(0, 10)
	return { publicId, value: `${PROJECT_TOKEN_PREFIX}${publicId}_${base32(randomBytes(32))}` }
}

/** token 字串的查詢 ID；形狀不對時回傳 undefined。 */
export function parseProjectToken(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined
	return PROJECT_TOKEN_PATTERN.exec(value)?.[1]
}

/** 遮罩後的顯示：前綴和查詢 ID，秘密的部分完全不顯示。 */
export function maskProjectToken(publicId: string): string {
	return `${PROJECT_TOKEN_PREFIX}${publicId}_${'*'.repeat(8)}`
}

/** 設定連結的網址：權杖放在 fragment，不會進伺服器 log 或 Referer。 */
export function setupLinkUrl(origin: string, token: string): string {
	return `${origin}/setup-password#${token}`
}

/**
 * 建立第一位平台管理員的一次性連結（29 §2〔推得：D433〕）：權杖和設定連結同一個形狀，萬一被 log 印出來照樣會遮掉；
 * 伺服器自己印的那一次另外直接寫到標準輸出（`src/server/first-admin.ts`）。
 */
export function firstAdminLinkUrl(origin: string, token: string): string {
	return `${origin}/setup-admin#${token}`
}

// ---- session cookie ----

/**
 * 平台 session 的 cookie 名稱。整個平台只有一個，和舊的 Workspace 名冊 cookie
 * （`specdesk_session_<hint>`）不同名。
 */
export const SESSION_COOKIE_NAME = 'specdesk_session'

/**
 * cookie 的值：`<session ID>.<到期的 Unix 秒>.<隨機值>.<簽章>`。
 *
 * - session ID 是 UUIDv7；隨機值是 32 bytes 的 base64url，資料庫只存它的 SHA-256。
 * - 簽章是 `SPECDESK_SECRET_KEY` 導出的 session 子金鑰對前三段的 HMAC（`SessionSigner`），只接受目前的
 *   金鑰，所以換金鑰會讓所有人登出（29 §4〔推得：D187〕）。
 * - 到期時間寫在簽過的內容裡：簽章本身沒有期限，伺服器另外比對資料庫的 session 狀態（作廢、閒置）。
 */
export const SESSION_COOKIE_VALUE_PATTERN = /^([0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.(\d{1,12})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/u
/** log 遮蔽用的形狀（全域、不錨定）。 */
export const SESSION_COOKIE_SCAN_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.\d{1,12}\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}/gu

export type IssuedSessionCookie = Readonly<{ value: string; secretHash: string }>

export function issueSessionCookie(signer: SessionSigner, sessionId: string, expiresAtMs: number): IssuedSessionCookie {
	const secret = randomBytes(32).toString('base64url')
	const payload = `${sessionId}.${Math.floor(expiresAtMs / 1000)}.${secret}`
	return { value: `${payload}.${signer.sign(payload)}`, secretHash: hashSecret(secret) }
}

export type ParsedSessionCookie = Readonly<{ sessionId: string; expiresAtMs: number; secret: string }>

/** 檢查形狀和簽章；不通過時回傳 undefined。到期和資料庫裡的狀態由呼叫端檢查。 */
export function parseSessionCookie(signer: SessionSigner, value: string | undefined): ParsedSessionCookie | undefined {
	if (value === undefined) return undefined
	const match = SESSION_COOKIE_VALUE_PATTERN.exec(value)
	if (!match) return undefined
	const [, sessionId, expires, secret, signature] = match
	if (!isUuidV7(sessionId)) return undefined
	if (!signer.verify(`${sessionId}.${expires}.${secret}`, signature!)) return undefined
	return { sessionId: sessionId!, expiresAtMs: Number(expires) * 1000, secret: secret! }
}
