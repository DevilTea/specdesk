import * as nodeCrypto from 'node:crypto'
import { randomBytes, timingSafeEqual } from 'node:crypto'

/**
 * 本機密碼的雜湊（29 §3、D118：argon2id）。
 *
 * 實作：Node.js 24.7 起內建的 `crypto.argon2`（OpenSSL 3.2 以上的 Argon2），最低支援版本 24.11 也有。
 * 不需要原生模組或 WebAssembly 套件，所以 npm 套件、Nitro 輸出和容器映像都不用另外處理；運算在 libuv 的
 * thread pool 上進行，不會卡住事件迴圈。用的是系統 OpenSSL 而不是 Node.js 內建 OpenSSL 的 Node.js 版本，
 * OpenSSL 太舊時沒有這個函式，伺服器啟動時就會失敗（{@link assertArgon2Available}），不會等到第一次登入。
 *
 * - 參數（{@link ARGON2ID_PARAMETERS}）是 OWASP Password Storage Cheat Sheet 的 argon2id 建議值之一：
 *   記憶體 19 MiB、2 次、平行度 1。參數和 salt 一起存在雜湊字串裡（PHC 格式
 *   `$argon2id$v=19$m=…,t=…,p=…$<salt>$<hash>`），之後調整參數時舊的雜湊照樣能驗證，登入成功時再改用新的
 *   參數重新雜湊（`needsRehash`）。
 * - 密碼先做 Unicode NFKC 正規化（NIST SP 800-63B §5.1.1.2），同一個密碼在不同輸入法下得到同一個雜湊。
 * - 比對雜湊用固定時間的 `timingSafeEqual`。帳號不存在、停用或還沒設定密碼時，呼叫端改用
 *   {@link verifyAgainstDummy} 跑一次同樣成本的驗證，讓這些情況和密碼錯誤花的時間相同。
 */

export type Argon2idParameters = Readonly<{
	/** 記憶體，以 KiB 計。 */
	memory: number
	/** 次數（iterations）。 */
	passes: number
	parallelism: number
	/** 雜湊長度（bytes）。 */
	tagLength: number
}>

export const ARGON2ID_PARAMETERS: Argon2idParameters = Object.freeze({ memory: 19_456, passes: 2, parallelism: 1, tagLength: 32 })

/** salt 長度（bytes）。 */
export const PASSWORD_SALT_BYTES = 16

/** 密碼最長的字元數（正規化後的 code point）；只為了擋掉過大的輸入，不是政策。 */
export const PASSWORD_MAX_LENGTH = 1024

/** Argon2 的版本 0x13（19），PHC 字串裡的 `v=19`。 */
const ARGON2_VERSION = 19

/**
 * 從資料庫讀回的參數上限：被竄改的雜湊不能讓一次驗證吃掉大量記憶體或時間。
 */
const MAX_MEMORY_KIB = 1024 * 1024
const MAX_PASSES = 16
const MAX_PARALLELISM = 16

const PHC_PATTERN = /^\$argon2id\$v=(\d+)\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/u

type Argon2Function = (algorithm: 'argon2id', parameters: nodeCrypto.Argon2Parameters, callback: (error: Error | null, derivedKey: Buffer) => void) => void

/** 執行階段的 `crypto.argon2`；這個 Node.js 沒有時是 undefined。 */
function argon2Function(): Argon2Function | undefined {
	const candidate = (nodeCrypto as { argon2?: unknown }).argon2
	return typeof candidate === 'function' ? candidate as Argon2Function : undefined
}

/** 這個 Node.js 沒有 `crypto.argon2` 時丟出錯誤（伺服器和 CLI 啟動時檢查）。 */
export function assertArgon2Available(): void {
	if (!argon2Function())
		throw new Error(`This Node.js (${process.version}, OpenSSL ${process.versions.openssl ?? 'unknown'}) has no crypto.argon2, which specdesk needs for password hashing. Use Node.js 24.11 or later built with its bundled OpenSSL (the official builds and container images are).`)
}

/**
 * 同時進行的 argon2id 運算上限（整個程序共用）。argon2id 在 libuv 的 thread pool 上執行（預設 4 條），
 * 檔案系統、DNS 和其他 crypto 也用同一個 pool；最多佔一半，大量的登入請求不會讓其他工作排不上。
 * 超過的運算依序排隊。
 */
export const ARGON2_MAX_CONCURRENCY = Math.max(1, Math.floor((Number(process.env.UV_THREADPOOL_SIZE) || 4) / 2))

let running = 0
const waiting: (() => void)[] = []
let peak = 0

/** 測試用：開始以來同時進行的 argon2id 運算最多幾個，並歸零。 */
export function takeArgon2Peak(): number {
	const value = peak
	peak = running
	return value
}

/**
 * 排隊等 argon2id 的運算最多幾個。超過時馬上拒絕（{@link Argon2BusyError}），不讓大量請求在記憶體裡越排越長；
 * 呼叫端回 `503 auth.busy` 加 `Retry-After`。
 */
export const ARGON2_MAX_QUEUE = 64

let maxQueue = ARGON2_MAX_QUEUE

/** 測試用：改變排隊上限；不給值時回到預設。 */
export function setArgon2QueueLimitForTests(limit?: number): void {
	maxQueue = limit ?? ARGON2_MAX_QUEUE
}

/** 排隊的 argon2id 運算已經滿了：這次不做，請稍後再試。 */
export class Argon2BusyError extends Error {
	constructor() {
		super('Too many password checks are waiting; try again in a moment.')
		this.name = 'Argon2BusyError'
	}
}

async function withArgon2Slot<T>(run: () => Promise<T>): Promise<T> {
	// 排隊的運算直接接手前一個釋放的名額，名額數不會在交接的空檔被別人插隊超過上限。
	if (running >= ARGON2_MAX_CONCURRENCY && waiting.length >= maxQueue) throw new Argon2BusyError()
	if (running >= ARGON2_MAX_CONCURRENCY) await new Promise<void>(resolve => waiting.push(resolve))
	else running += 1
	peak = Math.max(peak, running)
	try {
		return await run()
	}
	finally {
		const next = waiting.shift()
		if (next) next()
		else running -= 1
	}
}

function derive(password: string, salt: Uint8Array, parameters: Argon2idParameters): Promise<Buffer> {
	const argon2 = argon2Function()
	if (!argon2) return Promise.reject(new Error('crypto.argon2 is not available in this Node.js.'))
	return withArgon2Slot(() => new Promise((resolve, reject) => {
		argon2('argon2id', { message: Buffer.from(password, 'utf8'), nonce: salt, ...parameters }, (error, key) => error ? reject(error) : resolve(key))
	}))
}

/** 雜湊前的正規化：NFKC。 */
export function normalizePassword(password: string): string {
	return password.normalize('NFKC')
}

/** 正規化後的長度（Unicode code point 數），政策的最短長度依這個數。 */
export function passwordLength(password: string): number {
	return [...normalizePassword(password)].length
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64').replace(/=+$/u, '')

/** 雜湊一個密碼，回傳帶參數和 salt 的 PHC 字串。 */
export async function hashPassword(password: string, parameters: Argon2idParameters = ARGON2ID_PARAMETERS): Promise<string> {
	const salt = randomBytes(PASSWORD_SALT_BYTES)
	const hash = await derive(normalizePassword(password), salt, parameters)
	return `$argon2id$v=${ARGON2_VERSION}$m=${parameters.memory},t=${parameters.passes},p=${parameters.parallelism}$${b64(salt)}$${b64(hash)}`
}

export type ParsedPasswordHash = Readonly<{ parameters: Argon2idParameters; salt: Buffer; hash: Buffer }>

/** 解析 PHC 字串；格式不對或參數超出範圍時回傳 undefined。 */
export function parsePasswordHash(phc: string): ParsedPasswordHash | undefined {
	const match = PHC_PATTERN.exec(phc)
	if (!match) return undefined
	const [, version, memory, passes, parallelism, saltText, hashText] = match
	const parameters = { memory: Number(memory), passes: Number(passes), parallelism: Number(parallelism) }
	if (Number(version) !== ARGON2_VERSION) return undefined
	if (parameters.parallelism < 1 || parameters.parallelism > MAX_PARALLELISM) return undefined
	if (parameters.passes < 1 || parameters.passes > MAX_PASSES) return undefined
	if (parameters.memory < 8 * parameters.parallelism || parameters.memory > MAX_MEMORY_KIB) return undefined
	const salt = Buffer.from(saltText!, 'base64')
	const hash = Buffer.from(hashText!, 'base64')
	if (salt.length < 8 || hash.length < 16 || hash.length > 64) return undefined
	return { parameters: Object.freeze({ ...parameters, tagLength: hash.length }), salt, hash }
}

export type PasswordVerification = Readonly<{ ok: boolean; needsRehash: boolean }>

/**
 * 驗證密碼。雜湊字串無法解析時一樣跑一次假的驗證再回傳失敗，花的時間和密碼錯誤相同。
 */
export async function verifyPassword(password: string, phc: string): Promise<PasswordVerification> {
	const parsed = parsePasswordHash(phc)
	if (!parsed) {
		await verifyAgainstDummy(password)
		return { ok: false, needsRehash: false }
	}
	const candidate = await derive(normalizePassword(password), parsed.salt, parsed.parameters)
	const ok = candidate.length === parsed.hash.length && timingSafeEqual(candidate, parsed.hash)
	const current = ARGON2ID_PARAMETERS
	const needsRehash = parsed.parameters.memory !== current.memory || parsed.parameters.passes !== current.passes
		|| parsed.parameters.parallelism !== current.parallelism || parsed.parameters.tagLength !== current.tagLength
	return { ok, needsRehash: ok && needsRehash }
}

let dummyHash: Promise<string> | undefined

/**
 * 對一個隨機產生的假雜湊跑一次驗證，結果一律丟掉。帳號不存在、停用或沒有密碼時用它，讓這些情況花的
 * 時間和「密碼錯誤」相同，不能從回應時間猜出帳號是否存在。
 */
export async function verifyAgainstDummy(password: string): Promise<void> {
	// 產生假雜湊失敗（例如排隊滿了）時不留著失敗的結果，下一次重新產生。
	dummyHash ??= hashPassword(randomBytes(32).toString('base64')).catch((error: unknown) => {
		dummyHash = undefined
		throw error
	})
	const parsed = parsePasswordHash(await dummyHash)!
	const candidate = await derive(normalizePassword(password), parsed.salt, parsed.parameters)
	timingSafeEqual(candidate, parsed.hash)
}
