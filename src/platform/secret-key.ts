import { createCipheriv, createDecipheriv, createHmac, createSecretKey, hkdfSync, randomBytes, timingSafeEqual, type KeyObject } from 'node:crypto'
import { inspect } from 'node:util'

/**
 * `SPECDESK_SECRET_KEY` 和它導出的子金鑰（29 §4、D121、D187、D190）。
 *
 * - 主金鑰是 base64（標準或 URL-safe 字母表，padding 可有可無），解碼後至少 32 bytes。
 * - 用 HKDF-SHA256 導出兩把互相獨立的子金鑰，`info` 標籤不同：一把簽 session，一把加密 Git 認證；另外導出一把
 *   只用來計算 Git 認證指紋（HMAC）的子金鑰，指紋不能拿來離線猜 token（29 §4〔推得：D187〕）；一把只用來簽變更集的
 *   遠端備份（HMAC，D210）；一把只用來簽變更集 merge 進目標分支的 squash commit（HMAC，D216）。merge 和備份各用一把子金鑰
 *   （`info` 不同），一種簽章拿到另一種用途一定驗不過。
 *   另外導出一個公開的 key id，讓密文記得自己是哪一把主金鑰加密的；key id 是 HKDF 的輸出，
 *   不能反推主金鑰。
 * - 輪替（D187）：目前的金鑰加上一份舊金鑰清單。Git 認證解密時依密文的 key id 找目前或舊的金鑰，
 *   呼叫端可以改用目前的金鑰重新加密；session 只接受目前的金鑰，所以換掉金鑰會讓所有人登出，
 *   Git 認證則透過舊金鑰清單繼續解得開。
 *
 * 金鑰材料只存在 private field 和 `KeyObject` 裡，這個模組的物件在 `JSON.stringify`、`String()`、
 * `util.inspect` 底下都只顯示 `[redacted]` 和 key id。
 */

/** 主金鑰解碼後的最少位元組數。 */
export const SECRET_KEY_MIN_BYTES = 32

/** 產生金鑰的指令，放進錯誤訊息和 README。 */
export const SECRET_KEY_GENERATE_HINT = 'Generate one with `openssl rand -base64 32` or `node -e "console.log(require(\'node:crypto\').randomBytes(32).toString(\'base64\'))"`.'

const HKDF_SALT = Buffer.from('specdesk platform secret key', 'utf8')
const INFO_SESSION_SIGNING = 'specdesk/session-signing/v1'
const INFO_GIT_CREDENTIAL_ENCRYPTION = 'specdesk/git-credential-encryption/v1'
const INFO_KEY_ID = 'specdesk/key-id/v1'
/** Git 認證指紋的子金鑰（HMAC，29 §4〔推得：D187〕）：只用來辨認是哪一個 token，不讓人拿資料庫或畫面上的指紋離線猜 token。 */
const INFO_GIT_CREDENTIAL_FINGERPRINT = 'specdesk/git-credential-fingerprint/v1'
/** 變更集遠端備份的簽章（HMAC，D210）：只有驗得過的備份才自動採用為服務自己的。 */
const INFO_CHANGE_SET_BACKUP_SIGNING = 'specdesk/change-set-backup-signing/v1'
const INFO_CHANGE_SET_MERGE_SIGNING = 'specdesk/change-set-merge-signing/v1'
const SUBKEY_BYTES = 32
const KEY_ID_BYTES = 8

const BASE64_SHAPE = /^[A-Za-z0-9+/_-]+={0,2}$/u

export type SecretKeyDecoding = Readonly<{ ok: true; bytes: Buffer }> | Readonly<{ ok: false; reason: string }>

/**
 * 解析主金鑰的文字。失敗的原因只描述格式和長度，不包含金鑰內容。
 */
export function decodeSecretKey(text: string): SecretKeyDecoding {
	if (!BASE64_SHAPE.test(text) || (text.includes('=') && text.length % 4 !== 0))
		return { ok: false, reason: 'is not base64 (standard or URL-safe alphabet, no whitespace)' }
	const standard = text.replaceAll('-', '+').replaceAll('_', '/').replace(/=+$/u, '')
	if (standard.length % 4 === 1) return { ok: false, reason: 'is not base64 (its length is impossible for base64)' }
	const bytes = Buffer.from(standard, 'base64')
	// Buffer.from 對不合法的輸入很寬鬆；重新編碼比對，確保每個字元都被用到。
	if (bytes.toString('base64').replace(/=+$/u, '') !== standard) return { ok: false, reason: 'is not canonical base64' }
	if (bytes.length < SECRET_KEY_MIN_BYTES) return { ok: false, reason: `decodes to ${bytes.length} bytes; at least ${SECRET_KEY_MIN_BYTES} are required` }
	if (bytes.every(byte => byte === bytes[0])) return { ok: false, reason: 'repeats a single byte value, which looks like a placeholder' }
	// 弱金鑰的經驗法則：隨機產生的 base64 幾乎一定同時有大寫和小寫字母；只用小寫、數字和 `-` 拼成的
	// 句子（`your-secret-key-here-change-me-please-123456`）或十六進位字串則沒有。
	// 誤拒率：32 bytes 的隨機金鑰編碼成 43 個有效字元，缺大寫或缺小寫的機率約 3.7e-10（更長的金鑰更低）。
	// 不另外要求數字：43 個字元裡沒有數字的機率約 6.5e-4，等於每 1,500 把 `openssl rand` 產生的金鑰就會
	// 誤拒一把，不算可以忽略。
	if (!/[A-Z]/u.test(text) || !/[a-z]/u.test(text)) return { ok: false, reason: 'lacks uppercase or lowercase letters, so it does not look randomly generated (hex and passphrases are not accepted)' }
	return { ok: true, bytes }
}

/**
 * 嚴格解碼 base64url（不帶 padding）：重新編碼後要和輸入完全相同，所以 padding 位元不為 0、
 * 多一個字元這類「解出來一樣」的變體都會被拒絕。`length` 指定時，解碼後的長度也要相符。
 */
function decodeCanonicalBase64url(text: string, length?: number): Buffer | undefined {
	if (!/^[A-Za-z0-9_-]*$/u.test(text)) return undefined
	const bytes = Buffer.from(text, 'base64url')
	if (bytes.toString('base64url') !== text) return undefined
	if (length !== undefined && bytes.length !== length) return undefined
	return bytes
}

export type DerivedSubkeys = Readonly<{
	/** 公開的 key id（16 個 hex 字元），寫進密文。 */
	keyId: string
	sessionSigning: Buffer
	gitCredentialEncryption: Buffer
}>

/** 從主金鑰導出子金鑰和 key id。只在這個模組和測試裡使用，回傳的 Buffer 是金鑰材料。 */
export function deriveSubkeys(master: Uint8Array): DerivedSubkeys {
	const derive = (info: string, length: number) => Buffer.from(hkdfSync('sha256', master, HKDF_SALT, Buffer.from(info, 'utf8'), length))
	return {
		keyId: derive(INFO_KEY_ID, KEY_ID_BYTES).toString('hex'),
		sessionSigning: derive(INFO_SESSION_SIGNING, SUBKEY_BYTES),
		gitCredentialEncryption: derive(INFO_GIT_CREDENTIAL_ENCRYPTION, SUBKEY_BYTES),
	}
}

type KeyGeneration = Readonly<{ keyId: string; session: KeyObject; credential: KeyObject; fingerprint: KeyObject; backup: KeyObject; merge: KeyObject }>

function generationOf(master: Uint8Array): KeyGeneration {
	const subkeys = deriveSubkeys(master)
	const fingerprintKey = Buffer.from(hkdfSync('sha256', master, HKDF_SALT, Buffer.from(INFO_GIT_CREDENTIAL_FINGERPRINT, 'utf8'), SUBKEY_BYTES))
	const backupKey = Buffer.from(hkdfSync('sha256', master, HKDF_SALT, Buffer.from(INFO_CHANGE_SET_BACKUP_SIGNING, 'utf8'), SUBKEY_BYTES))
	const mergeKey = Buffer.from(hkdfSync('sha256', master, HKDF_SALT, Buffer.from(INFO_CHANGE_SET_MERGE_SIGNING, 'utf8'), SUBKEY_BYTES))
	const generation = { keyId: subkeys.keyId, session: createSecretKey(subkeys.sessionSigning), credential: createSecretKey(subkeys.gitCredentialEncryption), fingerprint: createSecretKey(fingerprintKey), backup: createSecretKey(backupKey), merge: createSecretKey(mergeKey) }
	fingerprintKey.fill(0)
	backupKey.fill(0)
	mergeKey.fill(0)
	subkeys.sessionSigning.fill(0)
	subkeys.gitCredentialEncryption.fill(0)
	return generation
}

const REDACTED = '[redacted]'

/** 簽 session 用的介面：只認目前的金鑰。 */
export interface SessionSigner {
	/** `payload` 的簽章（base64url）。 */
	sign(payload: string): string
	/** 簽章是否由目前的金鑰對 `payload` 產生；舊金鑰的簽章一律不通過。 */
	verify(payload: string, signature: string): boolean
}

/**
 * 簽變更集遠端備份用的介面（D210）：用目前的金鑰簽，驗證時接受目前和舊的金鑰（簽章帶 key id）。簽的內容由呼叫端
 * 組成（`src/platform/change-sets/signature.ts`）。
 */
export interface BackupSigner {
	/** `message` 的簽章：`v1.<key id>.<base64url HMAC-SHA256>`。 */
	sign(message: string): string
	/** 簽章是否由目前或舊的金鑰對 `message` 產生（固定時間比較）；格式不對、key id 不認得都不通過。 */
	verify(message: string, signature: string): boolean
}

export type CredentialDecryption = Readonly<{
	plaintext: Buffer
	/** 加密時用的主金鑰的 key id。 */
	keyId: string
	/** 是不是用舊金鑰加密的；是的話，呼叫端應該用 {@link CredentialCipher.encrypt} 重新加密後存回去。 */
	stale: boolean
}>

/** 加密 Git 認證用的介面：用目前的金鑰加密，解密時接受目前和舊的金鑰。 */
export interface CredentialCipher {
	/**
	 * 用目前的金鑰加密。`context` 是密文綁定的用途（例如專案 ID 加上認證種類），解密時要給一樣的值，
	 * 密文搬到別的列就解不開。
	 */
	encrypt(plaintext: string | Uint8Array, context: string): string
	/** 依密文的 key id 用目前或舊的金鑰解密；失敗時丟出 {@link CredentialDecryptionError}。 */
	decrypt(sealed: string, context: string): CredentialDecryption
	/** 解密後用目前的金鑰重新加密；已經是目前的金鑰時 `changed` 為 false，`sealed` 原樣回傳。 */
	reencrypt(sealed: string, context: string): Readonly<{ sealed: string; changed: boolean }>
	/**
	 * 機密的指紋：用目前的金鑰導出的子金鑰做 HMAC-SHA256（`HMAC-SHA256:<base64>`）。可以顯示和比對，但不能離線
	 * 驗證猜測的值；換掉主金鑰之後指紋跟著改變。
	 */
	fingerprint(plaintext: string, context: string): string
}

export type CredentialDecryptionFailure = 'malformed' | 'unknown_key' | 'authentication_failed'

/** 解密失敗。訊息只提 key id 和原因，不包含密文或明文。 */
export class CredentialDecryptionError extends Error {
	readonly code: CredentialDecryptionFailure
	readonly keyId: string | undefined

	constructor(code: CredentialDecryptionFailure, message: string, keyId?: string) {
		super(message)
		this.name = 'CredentialDecryptionError'
		this.code = code
		this.keyId = keyId
	}
}

const SEALED_VERSION = 'v1'
const NONCE_BYTES = 12
const TAG_BYTES = 16
const SESSION_SIGNATURE_BYTES = 32
const SEALED_PATTERN = /^v1\.([0-9a-f]{16})\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]*)\.([A-Za-z0-9_-]{22})$/u
const BACKUP_SIGNATURE_PATTERN = /^v1\.([0-9a-f]{16})\.([A-Za-z0-9_-]{43})$/u
const BACKUP_SIGNATURE_BYTES = 32

function backupSigningMessage(message: string): Buffer {
	return Buffer.from(`specdesk change-set backup ${SEALED_VERSION}\0${message}`, 'utf8')
}

function mergeSigningMessage(message: string): Buffer {
	return Buffer.from(`specdesk change-set merge ${SEALED_VERSION}\0${message}`, 'utf8')
}

function credentialAad(keyId: string, context: string): Buffer {
	return Buffer.from(`specdesk git credential ${SEALED_VERSION}\0${keyId}\0${context}`, 'utf8')
}

function sessionMessage(payload: string): Buffer {
	return Buffer.from(`specdesk session ${SEALED_VERSION}\0${payload}`, 'utf8')
}

function requireContext(context: string): void {
	if (typeof context !== 'string' || context.length === 0) throw new TypeError('A Git credential context must be a non-empty string.')
}

/**
 * 目前的金鑰加上舊金鑰清單。用 {@link SecretKeyring.fromKeys} 建立；平台設定（`src/platform/config.ts`）
 * 從 `SPECDESK_SECRET_KEY` 和 `SPECDESK_SECRET_KEY_PREVIOUS` 建立一份。
 */
export class SecretKeyring {
	readonly #current: KeyGeneration
	readonly #byKeyId: ReadonlyMap<string, KeyGeneration>
	readonly currentKeyId: string
	readonly previousKeyIds: readonly string[]
	readonly sessions: SessionSigner
	readonly gitCredentials: CredentialCipher
	readonly changeSetBackups: BackupSigner
	/** 簽變更集 merge 的 squash commit（D216），介面和備份相同，金鑰是另一把子金鑰。 */
	readonly changeSetMerges: BackupSigner

	private constructor(current: KeyGeneration, previous: readonly KeyGeneration[]) {
		this.#current = current
		this.#byKeyId = new Map([current, ...previous].map(generation => [generation.keyId, generation]))
		this.currentKeyId = current.keyId
		this.previousKeyIds = Object.freeze(previous.map(generation => generation.keyId))
		this.sessions = Object.freeze({
			sign: (payload: string) => this.#signSession(payload),
			verify: (payload: string, signature: string) => this.#verifySession(payload, signature),
			toJSON: () => REDACTED,
			[inspect.custom]: () => '[SessionSigner]',
		})
		this.gitCredentials = Object.freeze({
			encrypt: (plaintext: string | Uint8Array, context: string) => this.#encrypt(plaintext, context),
			decrypt: (sealed: string, context: string) => this.#decrypt(sealed, context),
			reencrypt: (sealed: string, context: string) => this.#reencrypt(sealed, context),
			fingerprint: (plaintext: string, context: string) => {
				requireContext(context)
				return `HMAC-SHA256:${createHmac('sha256', this.#current.fingerprint).update(`${context}\0${plaintext}`, 'utf8').digest('base64').replace(/=+$/u, '')}`
			},
			toJSON: () => REDACTED,
			[inspect.custom]: () => '[CredentialCipher]',
		})
		this.changeSetBackups = Object.freeze({
			sign: (message: string) => `${SEALED_VERSION}.${this.#current.keyId}.${createHmac('sha256', this.#current.backup).update(backupSigningMessage(message)).digest('base64url')}`,
			verify: (message: string, signature: string) => this.#verifyHmac('backup', message, signature),
			toJSON: () => REDACTED,
			[inspect.custom]: () => '[BackupSigner]',
		})
		this.changeSetMerges = Object.freeze({
			sign: (message: string) => `${SEALED_VERSION}.${this.#current.keyId}.${createHmac('sha256', this.#current.merge).update(mergeSigningMessage(message)).digest('base64url')}`,
			verify: (message: string, signature: string) => this.#verifyHmac('merge', message, signature),
			toJSON: () => REDACTED,
			[inspect.custom]: () => '[MergeSigner]',
		})
		Object.freeze(this)
	}

	/**
	 * 從主金鑰的位元組建立。`previous` 裡和目前的金鑰相同、或彼此重複的項目丟出錯誤（訊息只說位置）。
	 */
	static fromKeys(current: Uint8Array, previous: readonly Uint8Array[] = []): SecretKeyring {
		const generations = [current, ...previous].map(generationOf)
		const seen = new Set<string>()
		generations.forEach((generation, index) => {
			if (seen.has(generation.keyId)) throw new Error(`Previous secret key ${index} repeats an earlier key.`)
			seen.add(generation.keyId)
		})
		return new SecretKeyring(generations[0]!, generations.slice(1))
	}

	#signSession(payload: string): string {
		return createHmac('sha256', this.#current.session).update(sessionMessage(payload)).digest('base64url')
	}

	#verifySession(payload: string, signature: string): boolean {
		if (typeof signature !== 'string') return false
		// 只接受標準編碼：同一個簽章不能有第二種寫法。
		const presented = decodeCanonicalBase64url(signature, SESSION_SIGNATURE_BYTES)
		if (!presented) return false
		const expected = createHmac('sha256', this.#current.session).update(sessionMessage(payload)).digest()
		return timingSafeEqual(presented, expected)
	}

	#verifyHmac(use: 'backup' | 'merge', message: string, signature: string): boolean {
		if (typeof message !== 'string' || typeof signature !== 'string') return false
		const match = BACKUP_SIGNATURE_PATTERN.exec(signature)
		const presented = match ? decodeCanonicalBase64url(match[2]!, BACKUP_SIGNATURE_BYTES) : undefined
		const generation = match ? this.#byKeyId.get(match[1]!) : undefined
		if (!presented || !generation) return false
		const expected = use === 'backup'
			? createHmac('sha256', generation.backup).update(backupSigningMessage(message)).digest()
			: createHmac('sha256', generation.merge).update(mergeSigningMessage(message)).digest()
		return timingSafeEqual(presented, expected)
	}

	#encrypt(plaintext: string | Uint8Array, context: string): string {
		requireContext(context)
		const keyId = this.#current.keyId
		const nonce = randomBytes(NONCE_BYTES)
		const cipher = createCipheriv('aes-256-gcm', this.#current.credential, nonce, { authTagLength: TAG_BYTES })
		cipher.setAAD(credentialAad(keyId, context))
		const data = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext
		const ciphertext = Buffer.concat([cipher.update(data), cipher.final()])
		return [SEALED_VERSION, keyId, nonce.toString('base64url'), ciphertext.toString('base64url'), cipher.getAuthTag().toString('base64url')].join('.')
	}

	#decrypt(sealed: string, context: string): CredentialDecryption {
		requireContext(context)
		const match = typeof sealed === 'string' ? SEALED_PATTERN.exec(sealed) : null
		// 每一段都要是標準的 base64url，所以同一份密文只有一種寫法，`reencrypt` 原樣回傳的也一定是標準寫法。
		const nonce = match ? decodeCanonicalBase64url(match[2]!, NONCE_BYTES) : undefined
		const ciphertext = match ? decodeCanonicalBase64url(match[3]!) : undefined
		const tag = match ? decodeCanonicalBase64url(match[4]!, TAG_BYTES) : undefined
		if (!match || !nonce || !ciphertext || !tag) throw new CredentialDecryptionError('malformed', 'The encrypted Git credential is malformed.')
		const keyId = match[1]!
		const generation = this.#byKeyId.get(keyId)
		if (!generation) {
			throw new CredentialDecryptionError(
				'unknown_key',
				`The Git credential was encrypted with secret key ${keyId}, which is neither SPECDESK_SECRET_KEY nor in SPECDESK_SECRET_KEY_PREVIOUS. Restore that key, or set the credential again.`,
				keyId,
			)
		}
		try {
			const decipher = createDecipheriv('aes-256-gcm', generation.credential, nonce, { authTagLength: TAG_BYTES })
			decipher.setAAD(credentialAad(keyId, context))
			decipher.setAuthTag(tag)
			const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
			return { plaintext, keyId, stale: keyId !== this.#current.keyId }
		}
		catch {
			throw new CredentialDecryptionError('authentication_failed', `The Git credential encrypted with secret key ${keyId} failed authentication: it was altered, or it belongs to another context.`, keyId)
		}
	}

	#reencrypt(sealed: string, context: string): Readonly<{ sealed: string; changed: boolean }> {
		const decrypted = this.#decrypt(sealed, context)
		try {
			if (!decrypted.stale) return { sealed, changed: false }
			return { sealed: this.#encrypt(decrypted.plaintext, context), changed: true }
		}
		finally {
			decrypted.plaintext.fill(0)
		}
	}

	toJSON(): string {
		return REDACTED
	}

	toString(): string {
		return `[SecretKeyring ${this.currentKeyId}]`
	}

	[inspect.custom](): string {
		return `SecretKeyring { currentKeyId: '${this.currentKeyId}', previousKeyIds: [${this.previousKeyIds.map(id => `'${id}'`).join(', ')}], keys: ${REDACTED} }`
	}
}
