import type { BackupSigner } from '../secret-key'

/**
 * 變更集遠端備份的簽章（D210；格式見 22 §4.1）：備份 commit 的最後一個 trailer 是
 * `Specdesk-Signature: v1.<key id>.<base64url HMAC>`，用 `SPECDESK_SECRET_KEY` 導出的子金鑰（`secret-key.ts`）簽
 * 下面這段標準化的內容：
 *
 * ```text
 * tree <tree>
 * parent <第一個 parent>
 * parent <…照 commit 裡的順序>
 * <簽章以外的每一行 Specdesk-* trailer，照訊息裡的順序>
 * ```
 *
 * 光是「服務備份鏈的後代」證明不了來源：有 push 權限的人可以接一個改過內容、抄了 trailer 的 commit。簽章只決定能不能
 * 自動採用；人照樣可以選擇還原驗不過的備份（例如新的平台金鑰不同，D184）。
 */

export const SIGNATURE_TRAILER = 'Specdesk-Signature'

/** 訊息最後一段裡的 `Specdesk-*` trailer（不含簽章）和簽章；簽章不是唯一一個、不是最後一行時沒有 `signature`。 */
function splitTrailers(message: string): Readonly<{ trailers: readonly string[]; signature: string | undefined }> {
	const paragraphs = message.replace(/\r\n/gu, '\n').trim().split(/\n\s*\n/u)
	const lines = (paragraphs.at(-1) ?? '').split('\n').filter(line => /^Specdesk-[A-Za-z-]+:/u.test(line))
	const signatures = lines.filter(line => line.startsWith(`${SIGNATURE_TRAILER}:`))
	const last = lines.at(-1)
	const signature = signatures.length === 1 && last !== undefined && last.startsWith(`${SIGNATURE_TRAILER}:`) ? last.slice(SIGNATURE_TRAILER.length + 1).trim() : undefined
	return { trailers: lines.filter(line => !line.startsWith(`${SIGNATURE_TRAILER}:`)), signature }
}

function payload(tree: string, parents: readonly string[], trailers: readonly string[]): string {
	return [`tree ${tree}`, ...parents.map(parent => `parent ${parent}`), ...trailers].join('\n')
}

/** 在備份訊息（`formatBackupMessage` 的結果，最後是 trailer）後面加上簽章，成為最後一個 trailer。 */
export function signBackupMessage(signer: BackupSigner, message: string, tree: string, parents: readonly string[]): string {
	const { trailers } = splitTrailers(message)
	const body = message.endsWith('\n') ? message : `${message}\n`
	return `${body}${SIGNATURE_TRAILER}: ${signer.sign(payload(tree, parents, trailers))}\n`
}

/** 備份 commit（它的 tree、照順序的 parents 和訊息）的簽章是不是目前或舊的金鑰簽的。 */
export function verifyBackupMessage(signer: BackupSigner, message: string, tree: string, parents: readonly string[]): boolean {
	const { trailers, signature } = splitTrailers(message)
	return signature !== undefined && signer.verify(payload(tree, parents, trailers), signature)
}
