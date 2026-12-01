import type { BackupSigner } from '../secret-key'
import { ARCHIVE_KIND, MERGE_CHANGE_SET_KIND, MERGE_KIND, specdeskKindOf, specdeskTrailerLines } from './trailers'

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
	// 和 `parseBackupMessage` 用同一個函式分行、認 trailer：簽到的就是解析得到的。
	const lines = specdeskTrailerLines(message)
	const signatures = lines.filter(line => line.key === SIGNATURE_TRAILER)
	const last = lines.at(-1)
	const signature = signatures.length === 1 && last?.key === SIGNATURE_TRAILER ? last.value : undefined
	return { trailers: lines.filter(line => line.key !== SIGNATURE_TRAILER).map(line => line.line), signature }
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

/**
 * 變更集 merge 的 squash commit 的簽章（D216，22 §4.1）：和備份同一種寫法（tree、照順序的 parents、簽章以外的 `Specdesk-*`
 * trailer），最後一行是 `Specdesk-Signature`；金鑰是另一把子金鑰（`SecretKeyring.changeSetMerges`），備份的簽章拿來當 merge 的
 * 簽章一定驗不過。只有驗得過的 `Specdesk-Kind: change-set` commit 才把變更集標成已 merge。
 */
export function signMergeMessage(signer: BackupSigner, message: string, tree: string, parents: readonly string[]): string {
	return signBackupMessage(signer, message, tree, parents)
}

/** squash commit 的簽章是不是目前或舊的金鑰簽的（D216）。 */
export function verifyMergeMessage(signer: BackupSigner, message: string, tree: string, parents: readonly string[]): boolean {
	return verifyBackupMessage(signer, message, tree, parents)
}

/**
 * 分支合併時判斷一個 commit 是不是 specdesk 產生的（23 §5.1〔推得：D180、D216〕）：`Specdesk-Kind` 是 `change-set`、
 * `merge-change-set` 或 `archive`，而且 merge 的簽章（`SecretKeyring.changeSetMerges`）驗得過。trailer 可以偽造，只有 trailer、
 * 簽章驗不過的都算外部 commit；備份（`change-set-backup`）用另一把子金鑰簽，內容還沒核准，也算外部 commit。
 */
export function isSignedSpecdeskCommit(signer: BackupSigner, message: string, tree: string, parents: readonly string[]): boolean {
	const kind = specdeskKindOf(message)
	if (kind !== MERGE_KIND && kind !== MERGE_CHANGE_SET_KIND && kind !== ARCHIVE_KIND) return false
	return verifyMergeMessage(signer, message, tree, parents)
}
