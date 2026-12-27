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
 * Specdesk-Conflict: <我方版本的 commit> <Workspace 裡的路徑>（每個還沒解的衝突一行，23 §3 第 7 點〔推得：D87、D176〕）
 * Specdesk-Sequence: <備份當時的寫入序號>（D182；簽在簽章裡，擋住重新推回去的舊備份，23 §3 第 7 點〔推得：D87、D182、D210〕）
 * Specdesk-Signature: v1.<key id>.<HMAC>（最後一行，服務的簽章，D210，見 `signature.ts`）
 * ```
 *
 * 不另外寫中繼資料檔（D70）。trailer 只由 specdesk 寫入；名稱裡的換行和 `<`、`>` 清掉（22 §4.1）。
 */

export const TRAILER_FORMAT = '1'
export const BACKUP_KIND = 'change-set-backup'

/** 透過哪個管道（D129）：`''` 是 Workbench 登入操作，否則是 `agent-token:<id>` 或 `personal-token:<id>`。 */
export type Via = '' | `agent-token:${string}` | `personal-token:${string}`

export type TrailerIdentity = Readonly<{ displayName: string; accountId: string; via: Via }>

/**
 * 一行文字裡不能有的字元：控制字元（包括 `\n`、`\r`、U+0085）和 Unicode 的行、段落分隔字元（U+2028、U+2029）。
 * JavaScript 的 `.` 和 `$` 把後兩者當成換行，留著會讓 trailer 解析不出來。
 */
export const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/u

/** 名稱裡的換行、控制字元和 `<`、`>` 清掉（22 §4.1）。 */
export function sanitizeName(name: string): string {
	const cleaned = name.replace(/[\p{Cc}\p{Zl}\p{Zp}<>]/gu, ' ').replace(/\s+/gu, ' ').trim()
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

/**
 * merge commit 的 `Specdesk-Approved-By` 的值（22 §4.1、D177）：「身分 `as` 核准當時勾選的職責名稱 `for` 這份核准有資格算進的
 * 分類」，例如 `林小美 <account:…> as 前端 for api,ui`。`for` 一律寫出，一個分類都沒有時寫 `for -`，所以職責名稱裡有 ` for ` 也
 * 解析得回來〔推得：D129〕。給 P0-13 用（`approvals.ts` 的 `approvedBy`）。
 */
export function formatApprovedBy(entry: Readonly<{ identity: TrailerIdentity; roleName: string; categories: readonly string[] }>): string {
	return `${formatIdentity(entry.identity)} as ${sanitizeName(entry.roleName)} for ${entry.categories.length === 0 ? NO_CATEGORIES : entry.categories.join(',')}`
}

/** `for` 後面沒有分類時寫的值〔推得：D129〕。 */
const NO_CATEGORIES = '-'

/** 分類 ID 的寫法（D130）：小寫英文字母和 `-`，第一個字是字母（所以和 {@link NO_CATEGORIES} 分得開）。 */
const CATEGORY_LIST_PATTERN = /^[a-z][a-z-]*(?:,[a-z][a-z-]*)*$/u

/**
 * 讀回 {@link formatApprovedBy} 寫的值。身分到 `>`（或 ` via <token>`）為止；`as` 後面到**最後一個** ` for ` 是職責名稱，職責名稱
 * 裡可能有 ` for ` 或 ` as `；最後一段是分類 ID 的清單（分類是固定的 ID，D130），`-` 是沒有分類。格式不對時回傳 undefined。
 */
export function parseApprovedBy(text: string): Readonly<{ identity: TrailerIdentity; roleName: string; categories: readonly string[] }> | undefined {
	const match = /^(.+? <account:[^<>\s]+>(?: via \S+)?) as (.+)$/u.exec(text.trim())
	if (!match) return undefined
	const identity = parseIdentity(match[1]!)
	if (!identity) return undefined
	const rest = match[2]!
	const cut = rest.lastIndexOf(' for ')
	if (cut < 0) return undefined
	const roleName = rest.slice(0, cut)
	const categories = rest.slice(cut + ' for '.length)
	if (categories === NO_CATEGORIES) return { identity, roleName, categories: [] }
	return CATEGORY_LIST_PATTERN.test(categories) ? { identity, roleName, categories: categories.split(',') } : undefined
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
	/** 還沒解的衝突：資源的路徑（Workspace 裡的相對路徑）和同步前的 head（我方的版本，備份 commit 的另一個 parent）。 */
	conflicts: readonly Readonly<{ path: string; oursCommit: string }>[]
	/** 備份當時的寫入序號（D182）；人手寫或舊格式的備份可能沒有。 */
	sequence?: number
	/**
	 * 合併變更集的來源分支和固定的來源 commit（`Specdesk-Source`、`Specdesk-Source-Commit`，22 §4.1〔推得：D128、D184〕）；
	 * 來源 commit 也是備份 commit 的 parent 之一。一般的變更集沒有。
	 */
	source?: Readonly<{ branch: string; commit: string }>
}>

/** 一行文字（標題）：換行、控制字元和行、段落分隔字元換成空白。 */
function oneLine(text: string): string {
	return text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').trim()
}

export type TrailerLine = Readonly<{ key: string; value: string; line: string }>

/**
 * 訊息最後一段裡的 `Specdesk-*` trailer 行，照順序（解析和簽章共用，D210）：只用 `\n` 分行，段落之間是只有空白或 tab
 * 的空行；值去掉前後的空白和 tab。
 */
export function specdeskTrailerLines(message: string): readonly TrailerLine[] {
	const paragraphs = message.replace(/\r\n/gu, '\n').replace(/^\n+|\n+$/gu, '').split(/\n[ \t]*\n/u)
	const lines: TrailerLine[] = []
	for (const line of (paragraphs.at(-1) ?? '').split('\n')) {
		const match = /^(Specdesk-[A-Za-z-]+):[ \t]?([^\n]*)$/u.exec(line)
		if (match) lines.push({ key: match[1]!, value: match[2]!.replace(/^[ \t]+|[ \t]+$/gu, ''), line })
	}
	return lines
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
		...(metadata.source ? [`Specdesk-Source: ${metadata.source.branch}`, `Specdesk-Source-Commit: ${metadata.source.commit}`] : []),
		`Specdesk-Created-By: ${formatIdentity(metadata.createdBy)}`,
		`Specdesk-Title: ${oneLine(metadata.title)}`,
		...authors.map(author => `Specdesk-Author: ${author}`),
		...metadata.conflicts.map(conflict => `Specdesk-Conflict: ${conflict.oursCommit} ${conflict.path}`),
		...(metadata.sequence !== undefined ? [`Specdesk-Sequence: ${metadata.sequence}`] : []),
		'',
	].join('\n')
}

/**
 * 解析備份 commit 的訊息：取最後一段的 `Specdesk-*` trailer。不是備份（`Kind` 不同、格式版本不認得）或欄位不完整時
 * 回傳 undefined。欄位的值在這裡只檢查格式；ID、分支名稱和 commit 由呼叫端再檢查。
 */
export function parseBackupMessage(message: string): BackupMetadata | undefined {
	const fields = new Map<string, string[]>()
	for (const { key, value } of specdeskTrailerLines(message)) {
		const values = fields.get(key) ?? []
		values.push(value)
		fields.set(key, values)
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
	if (!changeSetId || !targetBranch || !baseCommit || title === undefined || title === '' || LINE_BREAKING.test(title) || !createdBy) return undefined
	const authors: TrailerIdentity[] = []
	for (const raw of fields.get('Specdesk-Author') ?? []) {
		const author = parseIdentity(raw)
		if (!author) return undefined
		authors.push(author)
	}
	const conflicts: { path: string; oursCommit: string }[] = []
	for (const raw of fields.get('Specdesk-Conflict') ?? []) {
		const match = /^([0-9a-f]{40}(?:[0-9a-f]{24})?) (\S.*)$/u.exec(raw)
		if (!match || !isSafeWorkspacePath(match[2]!)) return undefined
		conflicts.push({ oursCommit: match[1]!, path: match[2]! })
	}
	const rawSequence = fields.get('Specdesk-Sequence')
	if (rawSequence !== undefined && (rawSequence.length !== 1 || !/^(?:0|[1-9]\d{0,15})$/u.test(rawSequence[0]!))) return undefined
	// 合併變更集的備份：來源分支和來源 commit 一起出現，各一行。
	const sourceBranch = fields.get('Specdesk-Source')
	const sourceCommit = fields.get('Specdesk-Source-Commit')
	if ((sourceBranch === undefined) !== (sourceCommit === undefined)) return undefined
	if (sourceBranch !== undefined && (sourceBranch.length !== 1 || sourceCommit!.length !== 1 || sourceBranch[0] === '' || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(sourceCommit![0]!))) return undefined
	return { changeSetId, targetBranch, baseCommit, createdBy, title, authors, conflicts, ...(rawSequence ? { sequence: Number(rawSequence[0]) } : {}), ...(sourceBranch ? { source: { branch: sourceBranch[0]!, commit: sourceCommit![0]! } } : {}) }
}

/** 變更集在服務的 clone 裡的內部 commit（寫入，以及把內容重做成一個 commit 的同步、還原等；D543）。不會進目標分支。 */
export const WRITE_KIND = 'change-set-write'

/** 一位寫入者寫過的一個分類；`*` 是不知道寫過哪些分類（D178、D184）。 */
export type WriteAuthor = Readonly<{ accountId: string; via: Via; category: string }>

/**
 * 內部 commit 的訊息（22 §4.1、D543）：資料庫比 Git 舊時照它補寫入者。只寫帳號 ID 和管道，不寫顯示名稱；分類寫在 `for` 後面。
 * 沒有寫入者時（例如還沒寫過就同步）沒有 `Author` 那幾行。
 *
 * ```text
 * <subject>
 *
 * Specdesk-Format: 1
 * Specdesk-Kind: change-set-write
 * Specdesk-Change-Set: <ID>
 * Specdesk-Author: <account:ID>[ via agent-token:ID | via personal-token:ID] for <分類，用逗號分開>
 * ```
 */
export function formatWriteMessage(subject: string, changeSetId: string, authors: readonly WriteAuthor[]): string {
	const categories = new Map<string, Set<string>>()
	for (const author of authors) {
		const identity = `<account:${author.accountId}>${author.via === '' ? '' : ` via ${author.via}`}`
		categories.set(identity, (categories.get(identity) ?? new Set()).add(author.category))
	}
	return [
		oneLine(subject),
		'',
		`Specdesk-Format: ${TRAILER_FORMAT}`,
		`Specdesk-Kind: ${WRITE_KIND}`,
		`Specdesk-Change-Set: ${changeSetId}`,
		...[...categories].map(([identity, written]) => `Specdesk-Author: ${identity} for ${[...written].join(',')}`),
		'',
	].join('\n')
}

/** 讀回 {@link formatWriteMessage} 寫的寫入者。不是這個變更集的內部 commit（包括以前的版本寫的）或格式不對時回傳 undefined。 */
export function parseWriteAuthors(message: string, changeSetId: string): readonly WriteAuthor[] | undefined {
	const lines = specdeskTrailerLines(message)
	const isOnly = (key: string, value: string) => {
		const found = lines.filter(line => line.key === key)
		return found.length === 1 && found[0]!.value === value
	}
	if (!isOnly('Specdesk-Format', TRAILER_FORMAT) || !isOnly('Specdesk-Kind', WRITE_KIND) || !isOnly('Specdesk-Change-Set', changeSetId)) return undefined
	const authors: WriteAuthor[] = []
	for (const { key, value } of lines) {
		if (key !== 'Specdesk-Author') continue
		const match = /^<account:([^<>\s]+)>(?: via (\S+))? for (\S+)$/u.exec(value)
		const via = match?.[2] ?? ''
		if (!match || !ACCOUNT_ID_PATTERN.test(match[1]!) || !isVia(via)) return undefined
		for (const category of match[3]!.split(',')) {
			if (!/^(?:\*|[a-z][a-z-]*)$/u.test(category)) return undefined
			authors.push({ accountId: match[1]!, via, category })
		}
	}
	return authors
}

/** 變更集 merge 後的 squash commit 的 `Specdesk-Kind`（22 §4.1、D128）。 */
export const MERGE_KIND = 'change-set'
/** 合併變更集 merge 後的 merge commit（22 §4.1、D128；23 §5.1）。 */
export const MERGE_CHANGE_SET_KIND = 'merge-change-set'
/** 沒有衝突、沒有外部 commit 的分支合併的 merge commit（22 §4.1、D128）：不帶簽章，不關閉任何東西。 */
export const BRANCH_MERGE_KIND = 'branch-merge'
/** 系統歸檔（D74，第 1 階段）：帶簽章，分支合併時才認得出是服務產生的（23 §5.1〔推得：D180、D216〕）。 */
export const ARCHIVE_KIND = 'archive'

/** 訊息裡的 `Specdesk-Kind`：`Specdesk-Format: 1`、`Specdesk-Kind` 都剛好一行時才有，否則是 undefined。 */
export function specdeskKindOf(message: string): string | undefined {
	const lines = specdeskTrailerLines(message)
	const formats = lines.filter(line => line.key === 'Specdesk-Format')
	const kinds = lines.filter(line => line.key === 'Specdesk-Kind')
	return formats.length === 1 && formats[0]!.value === TRAILER_FORMAT && kinds.length === 1 ? kinds[0]!.value : undefined
}

export type MergeMessage = Readonly<{
	title: string
	changeSetId: string
	targetBranch: string
	/** 所有寫入過的人（`Specdesk-Author`，同一個人透過同一種管道只列一次）。 */
	authors: readonly TrailerIdentity[]
	/** merge 當下還有效的核准（`Specdesk-Approved-By … as … for …`，D129）。 */
	approvedBy: readonly Readonly<{ identity: TrailerIdentity; roleName: string; categories: readonly string[] }>[]
	mergedBy: TrailerIdentity
	/**
	 * 合併變更集（23 §5.1）的來源分支：有的話 Kind 是 `merge-change-set`，另外帶 `Specdesk-Source`（22 §4.1：分支合併的欄位，
	 * 加上 `Change-Set` 和 `Approved-By`）；寫入的人是解衝突時重新撰寫的人（〔推得：D128〕）。
	 */
	source?: string
}>

/**
 * 變更集 merge 後的 squash commit 的訊息（22 §4.1、D86、D128、D129）：標題是變更集的標題（說明可以省略，變更集還沒有說明
 * 欄位），最後一段是 trailer。
 *
 * ```text
 * <標題>
 *
 * Specdesk-Format: 1
 * Specdesk-Kind: change-set
 * Specdesk-Change-Set: <ID>
 * Specdesk-Target: <目標分支>
 * Specdesk-Author: …（每位寫入者一行）
 * Specdesk-Approved-By: …（每份核准、每個勾選的職責一行）
 * Specdesk-Merged-By: …
 * ```
 *
 * 名稱裡的換行和 `<`、`>` 清掉（`formatIdentity`）；標題只是第一段，寫不進最後一段的 trailer。
 */
export function formatMergeMessage(input: MergeMessage): string {
	const authors = [...new Map(input.authors.map(author => [formatIdentity(author), author])).keys()]
	return [
		oneLine(input.title),
		'',
		`Specdesk-Format: ${TRAILER_FORMAT}`,
		`Specdesk-Kind: ${input.source === undefined ? MERGE_KIND : MERGE_CHANGE_SET_KIND}`,
		`Specdesk-Change-Set: ${input.changeSetId}`,
		...(input.source === undefined ? [] : [`Specdesk-Source: ${input.source}`]),
		`Specdesk-Target: ${input.targetBranch}`,
		...authors.map(author => `Specdesk-Author: ${author}`),
		...input.approvedBy.map(entry => `Specdesk-Approved-By: ${formatApprovedBy(entry)}`),
		`Specdesk-Merged-By: ${formatIdentity(input.mergedBy)}`,
		'',
	].join('\n')
}

/**
 * 讀回 squash commit 的 trailer（崩潰復原時確認目標分支上的 commit 是哪個變更集的 merge，23 §5 第 5 點）：只認
 * `Specdesk-Format: 1`、`Specdesk-Kind: change-set`，`Change-Set` 和 `Target` 各一行。備份 commit 也帶 `Specdesk-Change-Set`，
 * 但 Kind 是 `change-set-backup`，不算（P0-11 的交接）。不是 merge 或欄位不完整時回傳 undefined。
 */
export function parseMergeMessage(message: string): Readonly<{ changeSetId: string; targetBranch: string; kind: typeof MERGE_KIND | typeof MERGE_CHANGE_SET_KIND }> | undefined {
	const fields = new Map<string, string[]>()
	for (const { key, value } of specdeskTrailerLines(message)) fields.set(key, [...fields.get(key) ?? [], value])
	const one = (key: string) => {
		const values = fields.get(key)
		return values?.length === 1 ? values[0] : undefined
	}
	const kind = one('Specdesk-Kind')
	if (one('Specdesk-Format') !== TRAILER_FORMAT || (kind !== MERGE_KIND && kind !== MERGE_CHANGE_SET_KIND)) return undefined
	const changeSetId = one('Specdesk-Change-Set')
	const targetBranch = one('Specdesk-Target')
	if (!changeSetId || !targetBranch) return undefined
	return { changeSetId, targetBranch, kind }
}

/**
 * 分支合併的 merge commit 的訊息（22 §4.1、D128；23 §5.1）：
 *
 * ```text
 * Merge branch '<來源>' into <目的>
 *
 * Specdesk-Format: 1
 * Specdesk-Kind: branch-merge
 * Specdesk-Source: <來源>
 * Specdesk-Target: <目的>
 * Specdesk-Merged-By: …
 * ```
 *
 * 分支合併沒有作者，也不套用核准規則（22 §2），所以沒有 `Author`、`Approved-By`；不帶簽章（它不關閉任何東西，分支合併找外部
 * commit 時，它和每一個 parent 都不同的路徑照外部 commit 處理，〔推得：D180〕）。
 */
export function formatBranchMergeMessage(input: Readonly<{ source: string; target: string; mergedBy: TrailerIdentity }>): string {
	return [
		`Merge branch '${input.source}' into ${input.target}`,
		'',
		`Specdesk-Format: ${TRAILER_FORMAT}`,
		`Specdesk-Kind: ${BRANCH_MERGE_KIND}`,
		`Specdesk-Source: ${input.source}`,
		`Specdesk-Target: ${input.target}`,
		`Specdesk-Merged-By: ${formatIdentity(input.mergedBy)}`,
		'',
	].join('\n')
}

/**
 * 系統歸檔的 commit 訊息（22 §4.1、D74、D128：`Specdesk-Kind: archive`，沒有人的欄位）。同一次歸檔拆成好幾個 commit 時（D99）標題帶
 * 第幾個。呼叫端再加上簽章（`signMergeMessage`，最後一行，〔推得：D180、D216〕）。
 */
export function formatArchiveMessage(input: Readonly<{ target: string; part: number; parts: number }>): string {
	return [
		input.parts > 1 ? `Archive review threads (${input.part}/${input.parts})` : 'Archive review threads',
		'',
		`Specdesk-Format: ${TRAILER_FORMAT}`,
		`Specdesk-Kind: ${ARCHIVE_KIND}`,
		`Specdesk-Target: ${input.target}`,
		'',
	].join('\n')
}

/** Workspace 裡的相對路徑：`/` 分隔，沒有空的、`.`、`..` 的部分，沒有控制字元和反斜線。 */
export function isSafeWorkspacePath(path: string): boolean {
	if (path === '' || path.length > 1000 || path.startsWith('/') || /[\\\p{Cc}]/u.test(path)) return false
	return path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..')
}
