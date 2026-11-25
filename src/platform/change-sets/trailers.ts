/**
 * 變更集遠端備份 commit 的 trailer（D87、D128、D129、D184；格式見 22 §4.1）。備份 commit 的訊息：
 *
 * ```text
 * <標題>
 *
 * Specdesk-Format: 1
 * Specdesk-Kind: change-set-backup
 * Specdesk-Change-Set: <ID>
 * Specdesk-Target: <目標分支>
 * Specdesk-Base: <base commit>
 * Specdesk-Created-By: 顯示名稱 <account:ID>[ via agent-token:ID | via personal-token:ID]
 * Specdesk-Title: <標題>
 * Specdesk-Author: …（每位寫入者一行；同一個人透過同一種管道只列一次）
 * ```
 *
 * 不另外寫中繼資料檔（D70）。trailer 只由 specdesk 寫入；名稱裡的換行和 `<`、`>` 清掉（22 §4.1）。
 */

export const TRAILER_FORMAT = '1'
export const BACKUP_KIND = 'change-set-backup'

/** 透過哪個管道（D129）：`''` 是 Workbench 登入操作，否則是 `agent-token:<id>` 或 `personal-token:<id>`。 */
export type Via = '' | `agent-token:${string}` | `personal-token:${string}`

export type TrailerIdentity = Readonly<{ displayName: string; accountId: string; via: Via }>

/** 名稱裡的換行、控制字元和 `<`、`>` 清掉（22 §4.1）。 */
export function sanitizeName(name: string): string {
	const cleaned = name.replace(/[\p{Cc}<>]/gu, ' ').replace(/\s+/gu, ' ').trim()
	return cleaned === '' ? '?' : cleaned
}

const VIA_PATTERN = /^(?:agent-token|personal-token):[\w-]{1,64}$/u
const ACCOUNT_ID_PATTERN = /^[\w-]{1,64}$/u

export function isVia(value: unknown): value is Via {
	return value === '' || (typeof value === 'string' && VIA_PATTERN.test(value))
}

/** D129 的身分：「顯示名稱 `<account:ID>`」，透過 token 時加上 ` via …`。 */
export function formatIdentity(identity: TrailerIdentity): string {
	return `${sanitizeName(identity.displayName)} <account:${identity.accountId}>${identity.via === '' ? '' : ` via ${identity.via}`}`
}

export function parseIdentity(text: string): TrailerIdentity | undefined {
	const match = /^(.+?) <account:([^<>\s]+)>(?: via (\S+))?$/u.exec(text.trim())
	if (!match) return undefined
	const via = match[3] ?? ''
	if (!ACCOUNT_ID_PATTERN.test(match[2]!) || !isVia(via)) return undefined
	return { displayName: sanitizeName(match[1]!), accountId: match[2]!, via }
}

export type BackupMetadata = Readonly<{
	changeSetId: string
	targetBranch: string
	baseCommit: string
	createdBy: TrailerIdentity
	title: string
	authors: readonly TrailerIdentity[]
}>

/** 一行文字（標題）：換行和控制字元換成空白。 */
function oneLine(text: string): string {
	return text.replace(/\p{Cc}/gu, ' ').trim()
}

export function formatBackupMessage(metadata: BackupMetadata): string {
	const authors = [...new Map(metadata.authors.map(author => [formatIdentity(author), author])).keys()]
	return [
		oneLine(metadata.title),
		'',
		`Specdesk-Format: ${TRAILER_FORMAT}`,
		`Specdesk-Kind: ${BACKUP_KIND}`,
		`Specdesk-Change-Set: ${metadata.changeSetId}`,
		`Specdesk-Target: ${metadata.targetBranch}`,
		`Specdesk-Base: ${metadata.baseCommit}`,
		`Specdesk-Created-By: ${formatIdentity(metadata.createdBy)}`,
		`Specdesk-Title: ${oneLine(metadata.title)}`,
		...authors.map(author => `Specdesk-Author: ${author}`),
		'',
	].join('\n')
}

/**
 * 解析備份 commit 的訊息：取最後一段的 `Specdesk-*` trailer。不是備份（`Kind` 不同、格式版本不認得）或欄位不完整時
 * 回傳 undefined。欄位的值在這裡只檢查格式；ID、分支名稱和 commit 由呼叫端再檢查。
 */
export function parseBackupMessage(message: string): BackupMetadata | undefined {
	const paragraphs = message.replace(/\r\n/gu, '\n').trim().split(/\n\s*\n/u)
	const last = paragraphs.at(-1) ?? ''
	const fields = new Map<string, string[]>()
	for (const line of last.split('\n')) {
		const match = /^(Specdesk-[A-Za-z-]+):\s?(.*)$/u.exec(line)
		if (!match) continue
		const values = fields.get(match[1]!) ?? []
		values.push(match[2]!.trim())
		fields.set(match[1]!, values)
	}
	const one = (key: string) => {
		const values = fields.get(key)
		return values?.length === 1 ? values[0] : undefined
	}
	if (one('Specdesk-Format') !== TRAILER_FORMAT || one('Specdesk-Kind') !== BACKUP_KIND) return undefined
	const changeSetId = one('Specdesk-Change-Set')
	const targetBranch = one('Specdesk-Target')
	const baseCommit = one('Specdesk-Base')
	const title = one('Specdesk-Title')
	const createdBy = parseIdentity(one('Specdesk-Created-By') ?? '')
	if (!changeSetId || !targetBranch || !baseCommit || title === undefined || title === '' || !createdBy) return undefined
	const authors: TrailerIdentity[] = []
	for (const raw of fields.get('Specdesk-Author') ?? []) {
		const author = parseIdentity(raw)
		if (!author) return undefined
		authors.push(author)
	}
	return { changeSetId, targetBranch, baseCommit, createdBy, title, authors }
}
