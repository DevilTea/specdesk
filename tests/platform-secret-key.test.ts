import { randomBytes } from 'node:crypto'
import { inspect } from 'node:util'

import { describe, expect, it } from 'vitest'

import { CredentialDecryptionError, decodeSecretKey, deriveSubkeys, SECRET_KEY_MIN_BYTES, SecretKeyring } from '../src/platform/secret-key'

// 驗收依據：29 §4（HKDF 導出兩把子金鑰、輪替清單）、D121、D187（只想讓所有 session 失效時不必丟掉
// Git 認證）、D190（金鑰必填、不自動產生）。

const master = () => randomBytes(32)

/** 一段文字裡有沒有出現金鑰材料的任何常見編碼。 */
function leaks(text: string, ...secrets: Uint8Array[]): boolean {
	return secrets.some((secret) => {
		const buffer = Buffer.from(secret)
		return [buffer.toString('base64'), buffer.toString('base64url'), buffer.toString('hex'), buffer.toString('base64').replace(/=+$/u, '')].some(encoded => text.includes(encoded))
	})
}

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

/** 把最後一個字元的 padding 位元設成 1：解碼結果不變，但不是標準編碼。 */
function withPaddingBitsSet(text: string): string {
	const paddingBits = (text.length * 6) % 8
	if (paddingBits === 0) throw new Error(`${text} has no padding bits.`)
	const last = BASE64URL_ALPHABET.indexOf(text.at(-1)!)
	return `${text.slice(0, -1)}${BASE64URL_ALPHABET[last | ((1 << paddingBits) - 1)]}`
}

describe('SPECDESK_SECRET_KEY format', () => {
	it('rarely rejects randomly generated keys as weak', () => {
		// 誤拒率約 3.7e-10；1,000 把隨機金鑰一把都不該被拒。
		for (let index = 0; index < 1000; index++) {
			const bytes = randomBytes(32)
			for (const text of [bytes.toString('base64'), bytes.toString('base64url')]) expect(decodeSecretKey(text).ok, text).toBe(true)
		}
	})

	it('accepts standard and URL-safe base64, padded or not, of at least 32 bytes', () => {
		const bytes = randomBytes(48)
		for (const text of [bytes.toString('base64'), bytes.toString('base64url'), bytes.toString('base64').replace(/=+$/u, '')]) {
			const decoded = decodeSecretKey(text)
			expect(decoded.ok, text).toBe(true)
			if (decoded.ok) expect(decoded.bytes.equals(bytes)).toBe(true)
		}
		expect(decodeSecretKey(randomBytes(SECRET_KEY_MIN_BYTES).toString('base64')).ok).toBe(true)
	})

	it('refuses short keys, non-base64 text, whitespace, non-canonical encodings and placeholders, without echoing the key', () => {
		const cases: [string, string][] = [
			[randomBytes(31).toString('base64'), 'decodes to 31 bytes; at least 32 are required'],
			['this is not base64!', 'is not base64'],
			[`${randomBytes(32).toString('base64')} `, 'is not base64'],
			[` ${randomBytes(32).toString('base64')}`, 'is not base64'],
			// 64 個 hex 字元也是合法的 base64 字母，但 `AB` 這種尾端位元不為 0 的寫法不是標準編碼。
			[`${randomBytes(33).toString('base64url')}B`, 'is not'],
			[Buffer.alloc(32).toString('base64'), 'placeholder'],
			['', 'is not base64'],
			// 弱金鑰：字元都在 base64 字母表裡、長度也夠，但不是隨機產生的。
			['your-secret-key-here-change-me-please-123456', 'does not look randomly generated'],
			['thisismysupersecretpasswordforspecdeskserver', 'does not look randomly generated'],
			[randomBytes(32).toString('hex'), 'does not look randomly generated'],
			['THISISMYSUPERSECRETPASSWORDFORSPECDESKSERVER', 'does not look randomly generated'],
		]
		for (const [text, reason] of cases) {
			const decoded = decodeSecretKey(text)
			expect(decoded, JSON.stringify(text)).toMatchObject({ ok: false, reason: expect.stringContaining(reason) })
			if (!decoded.ok && text.trim() !== '') expect(decoded.reason).not.toContain(text.trim())
		}
	})
})

describe('HKDF subkeys', () => {
	it('derives two 32-byte subkeys that differ from each other and from the master key', () => {
		const key = master()
		const subkeys = deriveSubkeys(key)
		expect(subkeys.sessionSigning).toHaveLength(32)
		expect(subkeys.gitCredentialEncryption).toHaveLength(32)
		expect(subkeys.sessionSigning.equals(subkeys.gitCredentialEncryption)).toBe(false)
		expect(subkeys.sessionSigning.equals(key)).toBe(false)
		expect(subkeys.gitCredentialEncryption.equals(key)).toBe(false)
		// 比 32 bytes 長的主金鑰：子金鑰也不是主金鑰的前綴。
		const long = randomBytes(64)
		const longSubkeys = deriveSubkeys(long)
		expect(longSubkeys.sessionSigning.equals(long.subarray(0, 32))).toBe(false)
		expect(longSubkeys.gitCredentialEncryption.equals(long.subarray(0, 32))).toBe(false)
	})

	it('is stable for the same key and different for another key', () => {
		const key = master()
		const first = deriveSubkeys(key)
		const second = deriveSubkeys(Buffer.from(key))
		expect(second.sessionSigning.equals(first.sessionSigning)).toBe(true)
		expect(second.gitCredentialEncryption.equals(first.gitCredentialEncryption)).toBe(true)
		expect(second.keyId).toBe(first.keyId)
		const other = deriveSubkeys(master())
		expect(other.sessionSigning.equals(first.sessionSigning)).toBe(false)
		expect(other.gitCredentialEncryption.equals(first.gitCredentialEncryption)).toBe(false)
		expect(other.keyId).not.toBe(first.keyId)
	})

	it('keeps the derivation fixed across releases (a change would make stored Git credentials undecryptable)', () => {
		// 固定向量：主金鑰是 0x00..0x1f。改了 salt、info 或長度就會不符。這些值另外用 OpenSSL 3 核對過：
		// openssl kdf -keylen 32 -kdfopt digest:SHA256 -kdfopt hexkey:000102…1f
		//   -kdfopt "salt:specdesk platform secret key" -kdfopt "info:specdesk/session-signing/v1" HKDF
		// （key id 用 info `specdesk/key-id/v1`、長度 8；Git 認證用 `specdesk/git-credential-encryption/v1`）。
		const fixed = Buffer.from(Array.from({ length: 32 }, (_, index) => index))
		const subkeys = deriveSubkeys(fixed)
		expect({ keyId: subkeys.keyId, session: subkeys.sessionSigning.toString('hex'), credential: subkeys.gitCredentialEncryption.toString('hex') }).toMatchInlineSnapshot(`
			{
			  "credential": "893ec842c7e10a22443c1154f258911a2d21f0e8aabe5c137a3612a677da51e6",
			  "keyId": "7a2aa142f4b16e42",
			  "session": "a21aba4a316b83ee3542fdf738d8eb14477f4a9c2c2af24235ec8211a35c3996",
			}
		`)
	})
})

describe('session signing', () => {
	it('verifies its own signatures and rejects tampered payloads or signatures', () => {
		const keyring = SecretKeyring.fromKeys(master())
		const signature = keyring.sessions.sign('session-123')
		expect(signature).toMatch(/^[A-Za-z0-9_-]{43}$/u)
		expect(keyring.sessions.verify('session-123', signature)).toBe(true)
		expect(keyring.sessions.verify('session-124', signature)).toBe(false)
		// 改解碼後的位元組，不改字元：最後一個字元的低位元是 padding，改字元可能解出一樣的位元組。
		for (const index of [0, 15, 31]) {
			const bytes = Buffer.from(signature, 'base64url')
			bytes[index]! ^= 1
			expect(keyring.sessions.verify('session-123', bytes.toString('base64url')), String(index)).toBe(false)
		}
		for (const malformed of ['', 'short', `${signature}A`, signature.replace(/./u, '+')])
			expect(keyring.sessions.verify('session-123', malformed), malformed).toBe(false)
	})

	it('accepts only the canonical encoding of a signature', () => {
		const keyring = SecretKeyring.fromKeys(master())
		const signature = keyring.sessions.sign('session-123')
		const variant = withPaddingBitsSet(signature)
		// 前提：這個變體解碼後和原本的簽章是同樣的位元組。
		expect(Buffer.from(variant, 'base64url').equals(Buffer.from(signature, 'base64url'))).toBe(true)
		expect(keyring.sessions.verify('session-123', variant)).toBe(false)
		expect(keyring.sessions.verify('session-123', `${signature}=`)).toBe(false)
	})

	it('verifies again after a restart with the same key', () => {
		const key = master()
		const signature = SecretKeyring.fromKeys(key).sessions.sign('session-123')
		expect(SecretKeyring.fromKeys(Buffer.from(key)).sessions.verify('session-123', signature)).toBe(true)
	})

	it('rejects a signature made with the previous key after rotation, even though that key is still listed', () => {
		const oldKey = master()
		const signature = SecretKeyring.fromKeys(oldKey).sessions.sign('session-123')
		const rotated = SecretKeyring.fromKeys(master(), [oldKey])
		expect(rotated.previousKeyIds).toHaveLength(1)
		expect(rotated.sessions.verify('session-123', signature)).toBe(false)
	})
})

describe('Git credential encryption', () => {
	it('round-trips with the current key, binds the context and uses a fresh nonce', () => {
		const keyring = SecretKeyring.fromKeys(master())
		const plaintext = 'ghp_example-https-token-1234567890'
		const sealed = keyring.gitCredentials.encrypt(plaintext, 'project:p1/https-token')
		expect(sealed).not.toContain(plaintext)
		expect(sealed.split('.')[1]).toBe(keyring.currentKeyId)
		expect(keyring.gitCredentials.encrypt(plaintext, 'project:p1/https-token')).not.toBe(sealed)
		const decrypted = keyring.gitCredentials.decrypt(sealed, 'project:p1/https-token')
		expect(decrypted.plaintext.toString('utf8')).toBe(plaintext)
		expect(decrypted).toMatchObject({ keyId: keyring.currentKeyId, stale: false })
		expect(() => keyring.gitCredentials.decrypt(sealed, 'project:p2/https-token')).toThrow(expect.objectContaining({ code: 'authentication_failed' }))
		expect(() => keyring.gitCredentials.encrypt(plaintext, '')).toThrow(TypeError)
	})

	it('refuses altered and malformed ciphertexts without revealing the plaintext', () => {
		const keyring = SecretKeyring.fromKeys(master())
		const plaintext = 'secret-ssh-private-key-material'
		const sealed = keyring.gitCredentials.encrypt(plaintext, 'ctx')
		const parts = sealed.split('.')
		const body = Buffer.from(parts[3]!, 'base64url')
		body[0]! ^= 1
		const altered = [...parts.slice(0, 3), body.toString('base64url'), parts[4]].join('.')
		for (const [input, code] of [[altered, 'authentication_failed'], ['v1.nothing', 'malformed'], ['', 'malformed']] as const) {
			let caught: unknown
			try {
				keyring.gitCredentials.decrypt(input, 'ctx')
			}
			catch (error) {
				caught = error
			}
			expect(caught).toBeInstanceOf(CredentialDecryptionError)
			expect((caught as CredentialDecryptionError).code).toBe(code)
			expect((caught as Error).message).not.toContain(plaintext)
		}
	})

	it('refuses non-canonical encodings of a sealed credential, and reencrypt never returns one unchanged', () => {
		const keyring = SecretKeyring.fromKeys(master())
		// 11 bytes 的明文編成 15 個字元，最後一個字元有 2 個 padding 位元；12 bytes 編成 16 個字元，沒有。
		const sealed = keyring.gitCredentials.encrypt('https-token', 'ctx')
		const aligned = keyring.gitCredentials.encrypt('https-token!', 'ctx')
		const replace = (input: string, index: number, value: string) => input.split('.').map((part, at) => at === index ? value : part).join('.')
		const variants: [variant: string, source: string, index: number][] = [
			[replace(sealed, 3, withPaddingBitsSet(sealed.split('.')[3]!)), sealed, 3],
			[replace(sealed, 4, withPaddingBitsSet(sealed.split('.')[4]!)), sealed, 4],
			// 長度除以 4 餘 1 的結尾字元會被 Buffer 忽略。
			[replace(aligned, 3, `${aligned.split('.')[3]!}A`), aligned, 3],
		]
		for (const [variant, source, index] of variants) {
			// 前提：變體解碼後的位元組和原本相同，只是寫法不同。
			expect(Buffer.from(variant.split('.')[index]!, 'base64url').equals(Buffer.from(source.split('.')[index]!, 'base64url'))).toBe(true)
			expect(() => keyring.gitCredentials.decrypt(variant, 'ctx'), variant).toThrow(expect.objectContaining({ code: 'malformed' }))
			expect(() => keyring.gitCredentials.reencrypt(variant, 'ctx'), variant).toThrow(expect.objectContaining({ code: 'malformed' }))
		}
		expect(keyring.gitCredentials.reencrypt(sealed, 'ctx')).toEqual({ sealed, changed: false })
	})

	it('decrypts with a previous key after rotation and re-encrypts with the current key', () => {
		const oldKey = master()
		const before = SecretKeyring.fromKeys(oldKey)
		const sealed = before.gitCredentials.encrypt('https-token', 'project:p1')

		const newKey = master()
		const rotated = SecretKeyring.fromKeys(newKey, [oldKey])
		const decrypted = rotated.gitCredentials.decrypt(sealed, 'project:p1')
		expect(decrypted.plaintext.toString('utf8')).toBe('https-token')
		expect(decrypted).toMatchObject({ keyId: before.currentKeyId, stale: true })

		const moved = rotated.gitCredentials.reencrypt(sealed, 'project:p1')
		expect(moved.changed).toBe(true)
		expect(moved.sealed.split('.')[1]).toBe(rotated.currentKeyId)
		expect(rotated.gitCredentials.decrypt(moved.sealed, 'project:p1')).toMatchObject({ keyId: rotated.currentKeyId, stale: false })
		expect(rotated.gitCredentials.reencrypt(moved.sealed, 'project:p1')).toEqual({ sealed: moved.sealed, changed: false })

		// 舊金鑰移出清單後，重新加密過的資料仍然解得開，沒有重新加密的就解不開。
		const withoutOld = SecretKeyring.fromKeys(Buffer.from(newKey))
		expect(withoutOld.gitCredentials.decrypt(moved.sealed, 'project:p1').plaintext.toString('utf8')).toBe('https-token')
		expect(() => withoutOld.gitCredentials.decrypt(sealed, 'project:p1')).toThrow(expect.objectContaining({ code: 'unknown_key' }))
	})

	it('names the missing key id when a ciphertext was encrypted with a key that is no longer configured', () => {
		const oldKey = master()
		const sealed = SecretKeyring.fromKeys(oldKey).gitCredentials.encrypt('https-token', 'ctx')
		const newKey = master()
		const forgotten = SecretKeyring.fromKeys(newKey)
		expect(() => forgotten.gitCredentials.decrypt(sealed, 'ctx')).toThrow(expect.objectContaining({ code: 'unknown_key', keyId: sealed.split('.')[1] }))
		expect(() => forgotten.gitCredentials.decrypt(sealed, 'ctx')).toThrow(/SPECDESK_SECRET_KEY_PREVIOUS/u)
	})

	it('refuses a previous key list that repeats a key', () => {
		const key = master()
		expect(() => SecretKeyring.fromKeys(key, [Buffer.from(key)])).toThrow(/repeats/u)
		const old = master()
		expect(() => SecretKeyring.fromKeys(master(), [old, Buffer.from(old)])).toThrow(/repeats/u)
	})
})

describe('key material never appears in string forms', () => {
	it('redacts the keyring and its interfaces in JSON, String and inspect output', () => {
		const current = master()
		const previous = master()
		const keyring = SecretKeyring.fromKeys(current, [previous])
		const subkeys = [deriveSubkeys(current), deriveSubkeys(previous)].flatMap(item => [item.sessionSigning, item.gitCredentialEncryption])
		const forms = [
			JSON.stringify(keyring),
			JSON.stringify({ keyring, sessions: keyring.sessions, gitCredentials: keyring.gitCredentials }),
			String(keyring),
			`${keyring}`,
			inspect(keyring),
			inspect(keyring, { showHidden: true, depth: Infinity }),
			inspect(keyring, { customInspect: false, showHidden: true, depth: Infinity }),
			inspect(keyring.sessions, { customInspect: false, showHidden: true, depth: Infinity }),
			inspect(keyring.gitCredentials, { customInspect: false, showHidden: true, depth: Infinity }),
		]
		for (const form of forms) expect(leaks(form, current, previous, ...subkeys), form).toBe(false)
		expect(inspect(keyring)).toContain(keyring.currentKeyId)
	})
})
