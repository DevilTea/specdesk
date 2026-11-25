import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'

/**
 * 專案的 SSH 金鑰（23 §7 第 1 點、D27、D119）：
 *
 * - **服務產生（建議）**：每個專案一組 ed25519 金鑰對。在程序內產生，直接編碼成 OpenSSH 的私鑰格式
 *   （`openssh-key-v1`，沒有 passphrase），私鑰不寫到磁碟、不經過 `ssh-keygen`；之後加密存進平台資料庫
 *   （`src/platform/repositories/store.ts`）。公鑰給人註冊成 deploy key。
 * - **匯入既有的私鑰**：只接受沒有 passphrase 的 key（第一版的限制）。格式和公鑰由 `ssh-keygen -y` 判斷
 *   （`isolated-git.ts` 的 `inspectPrivateKey`），這裡只做大小和外觀的檢查。
 *
 * 指紋和 `ssh-keygen -l` 一樣是 `SHA256:<base64，不含 padding>`，算的是公鑰本身，可以顯示（23 §2 第 4 點：
 * Workbench 只顯示指紋）。
 */

export type GeneratedSshKey = Readonly<{
	/** OpenSSH 格式的私鑰（PEM 外框）。機密。 */
	privateKey: string
	/** `ssh-ed25519 <base64> <comment>`。 */
	publicKey: string
	fingerprint: string
}>

/** 匯入的私鑰最多幾個字元（RSA 16384 位元的 PEM 大約 12 KB）。 */
export const PRIVATE_KEY_MAX_LENGTH = 16 * 1024

const ED25519 = 'ssh-ed25519'

function sshString(value: Buffer | string): Buffer {
	const data = typeof value === 'string' ? Buffer.from(value, 'utf8') : value
	const length = Buffer.alloc(4)
	length.writeUInt32BE(data.length)
	return Buffer.concat([length, data])
}

function uint32(value: number): Buffer {
	const data = Buffer.alloc(4)
	data.writeUInt32BE(value >>> 0)
	return data
}

function pem(label: string, body: Buffer): string {
	const base64 = body.toString('base64')
	const lines = base64.match(/.{1,70}/gu) ?? []
	return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`
}

/** 公鑰的 blob（`string "ssh-ed25519" || string pub`）。 */
function ed25519PublicBlob(publicKey: Buffer): Buffer {
	return Buffer.concat([sshString(ED25519), sshString(publicKey)])
}

/** 公鑰那一行（`<type> <base64> [comment]`）的指紋；格式不對時回傳 undefined。 */
export function sshPublicKeyFingerprint(publicKeyLine: string): string | undefined {
	const blob = publicKeyLine.trim().split(/\s+/u)[1]
	if (!blob || !/^[A-Za-z0-9+/]+={0,2}$/u.test(blob)) return undefined
	return `SHA256:${createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/u, '')}`
}

/** 註解只留安全的字元（公鑰會顯示給人、貼到平台上）。 */
function safeComment(comment: string): string {
	return comment.replace(/[^\w.@:+-]/gu, '-').slice(0, 100)
}

/** 產生一組 ed25519 金鑰對（OpenSSH 格式，沒有 passphrase）。 */
export function generateEd25519SshKey(comment: string): GeneratedSshKey {
	const { publicKey, privateKey } = generateKeyPairSync('ed25519')
	const publicJwk = publicKey.export({ format: 'jwk' })
	const privateJwk = privateKey.export({ format: 'jwk' })
	const pub = Buffer.from(publicJwk.x!, 'base64url')
	const seed = Buffer.from(privateJwk.d!, 'base64url')
	const cleanComment = safeComment(comment)
	try {
		const publicBlob = ed25519PublicBlob(pub)
		const check = randomBytes(4).readUInt32BE(0)
		const secret = Buffer.concat([seed, pub])
		let privateSection = Buffer.concat([uint32(check), uint32(check), sshString(ED25519), sshString(pub), sshString(secret), sshString(cleanComment)])
		secret.fill(0)
		// 沒有加密時 block size 是 8，補 1、2、3…… 到 8 的倍數。
		const padding = (8 - (privateSection.length % 8)) % 8
		privateSection = Buffer.concat([privateSection, Buffer.from(Array.from({ length: padding }, (_, index) => index + 1))])
		const body = Buffer.concat([
			Buffer.from('openssh-key-v1\0', 'binary'),
			sshString('none'),
			sshString('none'),
			sshString(''),
			uint32(1),
			sshString(publicBlob),
			sshString(privateSection),
		])
		privateSection.fill(0)
		const encoded = pem('OPENSSH PRIVATE KEY', body)
		body.fill(0)
		const publicLine = `${ED25519} ${publicBlob.toString('base64')}${cleanComment ? ` ${cleanComment}` : ''}`
		return Object.freeze({ privateKey: encoded, publicKey: publicLine, fingerprint: sshPublicKeyFingerprint(publicLine)! })
	}
	finally {
		seed.fill(0)
	}
}

/** 匯入的私鑰在交給 `ssh-keygen` 之前的外觀檢查；回傳正規化的文字（統一換行、結尾一個換行）。 */
export function normalizeImportedPrivateKey(input: unknown): string | undefined {
	if (typeof input !== 'string' || input.length > PRIVATE_KEY_MAX_LENGTH) return undefined
	const text = input.replace(/\r\n?/gu, '\n').trim()
	if (!/^-----BEGIN (?:OPENSSH|RSA|EC|DSA)? ?PRIVATE KEY-----\n[\s\S]+\n-----END (?:OPENSSH|RSA|EC|DSA)? ?PRIVATE KEY-----$/u.test(text)) return undefined
	if (/Proc-Type: 4,ENCRYPTED/u.test(text)) return undefined
	return `${text}\n`
}
