import { isUuidV7 } from '../../domain/uuid-v7'
import { isRecord, isSha256Digest, type Diagnostic } from '../../domain/validation'
import { resourceJsonBytes } from '../../persistence/file-native'
import { isVia } from '../change-sets/trailers'
import { bindUnit, decisionBindingJson, parseDecisionBinding, type DecisionBinding } from './decision-binding'
import { impactThreadJson, parseImpactThreadData, type ImpactThreadData } from './impact-threads'
import { REVIEW_MENTION_STORED_MAX, type MentionRecord } from './mentions'
import { IMPACT_THREAD_KIND, REVIEW_ANCHOR_KINDS, REVIEW_MESSAGE_MAX_LENGTH, REVIEW_THREAD_STATES, type ReviewAnchorKind, type ReviewMessageKind, type ReviewThreadState, type SeenAnchor } from './threads'

/**
 * Review 歸檔檔案的格式（P1-11；27 §4 第 3、4、6 點，20 §2；D73–D76、D265）。定案（resolve、dismiss）的留言串、它的訊息和 Decision，
 * 以及歸檔之後的刪除標記，寫成 Workspace 裡 `reviews/` 底下的檔案，只新增、不修改（20 §2、D74）。檔名和內部格式是實作的細節
 * （20 §2，D153）。
 *
 * ```text
 * reviews/<留言串 ID>/thread.json                 留言串：錨點、最後的狀態、阻擋性、訊息數、Decision，影響確認串另外帶 `impact`
 * reviews/<留言串 ID>/messages/<位置>.json         一則訊息一個檔案（位置從 0 開始，十進位）
 * reviews/<留言串 ID>/tombstones/<標記 ID>.json    歸檔之後的刪除標記（D75）：只能用新的紀錄標記刪除
 * ```
 *
 * - **一則訊息一個檔案**：每次歸檔有大小上限（D74、D99），一個留言串的訊息可能比上限大；拆成一則一個檔案，留言串可以跨好幾個
 *   commit。同一個留言串裡 `thread.json` 一定排在它的訊息後面（同一個或比較後面的 commit），所以任何一個歸檔 commit 上，有
 *   `thread.json` 的留言串訊息都齊全；讀取時只認有 `thread.json` 的留言串。
 * - **內容只由資料庫的狀態決定**（不含歸檔的時間）：歸檔中途失敗或結果不明時，下一次照遠端的檔案判斷已經歸檔的部分（內容一樣就是
 *   已經歸檔），不會重複或寫出不同的版本。
 * - **格式**：`resourceJsonBytes`（key 排序、兩格縮排、最後一個換行），讀取和驗證時要求位元組完全一樣，同一份內容只有一種寫法。
 * - **撤回的訊息**（D75）：歸檔前撤回的訊息只留位置、作者和時間，不留內容（`withdrawn: true`），也沒有 mention。
 * - **歸檔前標記刪除的訊息**（D297）：只留位置、作者和時間，不留內容（`redacted: true`），也沒有 mention；誰、什麼時候刪的在刪除標記的檔案。Decision 也一樣
 *   （D298）：只拿掉說明（`redacted: true`），記錄的人、版本和 digest 照舊。歸檔之後才標記刪除的照舊只在讀取時不顯示（D292）。
 * - **mention**（P1-12、27 §5）：訊息內容的一部分，寫成 `mentions: [{ accountId, name } | { roleId, name }]`（送出當時的名稱，依
 *   mention 的順序）；沒有 mention 時不寫這個欄位（同一份內容只有一種寫法）。撤回和歸檔前標記刪除的訊息不寫（D297：只留已刪除、誰刪的
 *   和時間）。收件匣的通知不歸檔，是每個人自己的狀態。
 * - **Decision**（D76、D265）：resolve 時記錄，帶記錄當下看到的版本和錨點的 digest（和交接的 pin 相同，D247），之後的豁免照 digest
 *   判斷是否還有效。有種類的 Decision（W-03h2；11 §7.4，D278、D329）另外帶 `kind`、`binds`（綁定的節點或例子列和 digest）和選填的
 *   `finding`（豁免的那一個矛盾），欄位照 11 §7.4；一般的 Decision 不寫這三個欄位。只有錨定在節點或例子列上的留言串可以有，`binds`
 *   一定包含留言串的錨點，`finding` 的節點就是錨點的節點。說明被標記刪除（`redacted: true`）時這三個欄位照舊（D298：效力不變）。
 * - **刪除標記**（D75）：指向一則訊息（`{ message: <位置> }`）或 Decision（`{ decision: true }`）；讀取時那則訊息或 Decision 標成已刪除、
 *   不顯示內容。Git 歷史裡的內容照舊在。
 *
 * {@link validateArchiveFile} 是歸檔 merge 前的 schema 驗證（27 §4 第 5 點、22 §3「只驗證歸檔檔案的 schema」），也用在讀取。
 */

export const ARCHIVE_FORMAT = 1
/** Workspace 裡歸檔的資料夾（20 §2）。 */
export const ARCHIVE_DIRECTORY = 'reviews'

/**
 * 一個歸檔的留言串最多幾則訊息（schema 的上限）。RFC 沒有規定一個留言串的訊息數（D74 把大小上限留給實作）；這裡防止繞過服務的 `thread.json` 寫了不合理的
 * 數字。100,000 則一般長度的訊息大約 50 MB，遠超過實際的留言串。超過的留言串驗不過 schema，不自動歸檔（退回一般流程）。訊息檔名的位置也照
 * 這個上限（最多 5 位數）。
 */
export const ARCHIVE_THREAD_MAX_MESSAGES = 100_000

export type ArchivedAuthor = Readonly<{ accountId: string; displayName: string; via: string; tokenName: string | null; agent: boolean }>

export type ArchivedSeen = Readonly<{
	changeSetId: string | null
	branch: string | null
	commit: string
	writeSequence: number | null
	anchor: SeenAnchor | null
	digest: string | null
}>

export type ArchivedDecision = Readonly<{
	/** 歸檔前標記刪除的 Decision 沒有說明（D298）。 */
	body: string | null
	author: ArchivedAuthor
	seen: ArchivedSeen | null
	recordedAt: string
	editedAt: string | null
	redactedAt: string | null
	/** 種類和綁定（W-03h2，11 §7.4）；一般的 Decision 沒有。 */
	binding?: DecisionBinding
}>

export type ArchivedThread = Readonly<{
	format: typeof ARCHIVE_FORMAT
	id: string
	kind: string
	anchorKind: ReviewAnchorKind
	anchorId: string
	/** 錨定在例子表的列上時的列 ID（W-03f，27 §3、D357：`anchor` 寫 `{ node, row }`）；其他留言串沒有這個欄位。 */
	anchorRow?: string
	anchorNodeKind: string
	state: ReviewThreadState
	blocking: boolean
	changeSetId: string | null
	openedBranch: string | null
	openedBy: Readonly<{ accountId: string; via: string; agent: boolean }>
	messageCount: number
	createdAt: string
	updatedAt: string
	closedAt: string
	closedBy: string
	decision: ArchivedDecision | null
	/** 影響確認串的資料（P1-14，`impact-threads.ts`）：種類是 `impact` 的留言串一定有，其他的沒有。 */
	impact?: ImpactThreadData
}>

export type ArchivedMessage = Readonly<{
	format: typeof ARCHIVE_FORMAT
	thread: string
	position: number
	id: string
	kind: ReviewMessageKind
	/** 撤回的訊息沒有內容。 */
	body: string | null
	state: ReviewThreadState | null
	blocking: boolean | null
	author: ArchivedAuthor
	seen: ArchivedSeen | null
	createdAt: string
	editedAt: string | null
	withdrawnAt: string | null
	/** 歸檔前標記刪除、內容清掉的時間（D297）。 */
	redactedAt: string | null
	/** mention 的對象和送出當時的名稱（P1-12）；撤回和歸檔前標記刪除的訊息是空的。 */
	mentions: readonly MentionRecord[]
}>

export type TombstoneTarget = Readonly<{ message: number }> | Readonly<{ decision: true }>

export type ArchivedTombstone = Readonly<{
	format: typeof ARCHIVE_FORMAT
	id: string
	thread: string
	target: TombstoneTarget
	author: ArchivedAuthor
	createdAt: string
}>

export type ArchiveFile = Readonly<{ path: string; bytes: Buffer }>

/** Workspace 裡的相對路徑（`reviews/…`）。 */
export function threadFilePath(threadId: string): string {
	return `${ARCHIVE_DIRECTORY}/${threadId}/thread.json`
}

export function messageFilePath(threadId: string, position: number): string {
	return `${ARCHIVE_DIRECTORY}/${threadId}/messages/${position}.json`
}

export function tombstoneFilePath(threadId: string, tombstoneId: string): string {
	return `${ARCHIVE_DIRECTORY}/${threadId}/tombstones/${tombstoneId}.json`
}

const MESSAGE_KINDS: readonly ReviewMessageKind[] = ['comment', 'state', 'blocking']
const SEEN_ANCHORS: readonly SeenAnchor[] = ['present', 'deleted', 'missing']
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u
const POSITION = /^(?:0|[1-9]\d{0,4})$/u
const SHORT_TEXT_MAX = 255
/** mention 的名稱最多幾個 code point：和帳號的顯示名稱相同（`DISPLAY_NAME_MAX_LENGTH`；職責名稱更短）。 */
const MENTION_NAME_MAX_CODE_POINTS = 100

/** 檔案的內容（{@link validateArchiveFile} 要求一模一樣的位元組）。 */
export function archiveBytes(value: unknown): Buffer {
	return resourceJsonBytes(value, 'review archive file')
}

function anchorField(kind: ReviewAnchorKind): string {
	return kind === 'node' ? 'node' : kind === 'topic' ? 'topicId' : kind === 'change_set' ? 'changeSetId' : 'resourceId'
}

function anchorKindOfField(field: string): ReviewAnchorKind | undefined {
	return field === 'node' ? 'node' : field === 'topicId' ? 'topic' : field === 'changeSetId' ? 'change_set' : field === 'resourceId' ? 'resource' : undefined
}

function authorJson(author: ArchivedAuthor) {
	return { accountId: author.accountId, agent: author.agent, displayName: author.displayName, tokenName: author.tokenName, via: author.via }
}

function seenJson(seen: ArchivedSeen | null) {
	return seen === null ? null : { anchor: seen.anchor, branch: seen.branch, changeSetId: seen.changeSetId, commit: seen.commit, digest: seen.digest, writeSequence: seen.writeSequence }
}

export function threadFile(thread: ArchivedThread): ArchiveFile {
	return {
		path: threadFilePath(thread.id),
		bytes: archiveBytes({
			format: ARCHIVE_FORMAT,
			id: thread.id,
			kind: thread.kind,
			anchor: { [anchorField(thread.anchorKind)]: thread.anchorId, ...(thread.anchorRow === undefined ? {} : { row: thread.anchorRow }) },
			anchorKind: thread.anchorNodeKind,
			state: thread.state,
			blocking: thread.blocking,
			changeSetId: thread.changeSetId,
			openedOn: thread.openedBranch !== null ? { branch: thread.openedBranch } : { changeSetId: thread.changeSetId },
			openedBy: { accountId: thread.openedBy.accountId, agent: thread.openedBy.agent, via: thread.openedBy.via },
			messageCount: thread.messageCount,
			createdAt: thread.createdAt,
			updatedAt: thread.updatedAt,
			closedAt: thread.closedAt,
			closedBy: thread.closedBy,
			decision: thread.decision === null
				? null
				: {
						author: authorJson(thread.decision.author),
						...(thread.decision.redactedAt !== null ? { redacted: true, redactedAt: thread.decision.redactedAt } : { body: thread.decision.body ?? '' }),
						editedAt: thread.decision.editedAt,
						recordedAt: thread.decision.recordedAt,
						seen: seenJson(thread.decision.seen),
						...(thread.decision.binding ? decisionBindingJson(thread.decision.binding) : {}),
					},
			...(thread.impact ? { impact: impactThreadJson(thread.impact) } : {}),
		}),
	}
}

export function messageFile(message: ArchivedMessage): ArchiveFile {
	const withdrawn = message.withdrawnAt !== null
	const redacted = !withdrawn && message.redactedAt !== null
	const content = withdrawn ? { withdrawn: true, withdrawnAt: message.withdrawnAt } : redacted ? { redacted: true, redactedAt: message.redactedAt } : { body: message.body ?? '' }
	return {
		path: messageFilePath(message.thread, message.position),
		bytes: archiveBytes({
			format: ARCHIVE_FORMAT,
			thread: message.thread,
			position: message.position,
			id: message.id,
			kind: message.kind,
			...content,
			...(message.state !== null ? { state: message.state } : {}),
			...(message.blocking !== null ? { blocking: message.blocking } : {}),
			author: authorJson(message.author),
			seen: seenJson(message.seen),
			createdAt: message.createdAt,
			...(message.editedAt !== null && !withdrawn && !redacted ? { editedAt: message.editedAt } : {}),
			...(message.mentions.length > 0 && !withdrawn && !redacted ? { mentions: message.mentions.map(mention => mention.kind === 'account' ? { accountId: mention.id, name: mention.name } : { name: mention.name, roleId: mention.id }) } : {}),
		}),
	}
}

export function tombstoneFile(tombstone: ArchivedTombstone): ArchiveFile {
	return {
		path: tombstoneFilePath(tombstone.thread, tombstone.id),
		bytes: archiveBytes({
			format: ARCHIVE_FORMAT,
			id: tombstone.id,
			thread: tombstone.thread,
			target: 'message' in tombstone.target ? { message: tombstone.target.message } : { decision: true },
			author: authorJson(tombstone.author),
			createdAt: tombstone.createdAt,
		}),
	}
}

// ---- 驗證和讀取 ----

export type ParsedArchiveFile =
	| Readonly<{ kind: 'thread'; thread: ArchivedThread }>
	| Readonly<{ kind: 'message'; message: ArchivedMessage }>
	| Readonly<{ kind: 'tombstone'; tombstone: ArchivedTombstone }>

export type ArchiveFileCheck = Readonly<{ ok: true; file: ParsedArchiveFile }> | Readonly<{ ok: false; diagnostics: readonly Diagnostic[] }>

/** 路徑（相對於 Workspace）是哪一種歸檔檔案；不是歸檔檔案的路徑時是 undefined。 */
export function classifyArchivePath(path: string): Readonly<{ kind: 'thread'; thread: string }> | Readonly<{ kind: 'message'; thread: string; position: number }> | Readonly<{ kind: 'tombstone'; thread: string; id: string }> | undefined {
	const segments = path.split('/')
	if (segments[0] !== ARCHIVE_DIRECTORY || !isUuidV7(segments[1])) return undefined
	const thread = segments[1]
	if (segments.length === 3 && segments[2] === 'thread.json') return { kind: 'thread', thread }
	if (segments.length !== 4 || !segments[3]!.endsWith('.json')) return undefined
	const name = segments[3]!.slice(0, -'.json'.length)
	if (segments[2] === 'messages' && POSITION.test(name)) return { kind: 'message', thread, position: Number(name) }
	if (segments[2] === 'tombstones' && isUuidV7(name)) return { kind: 'tombstone', thread, id: name }
	return undefined
}

class Checker {
	readonly found: Diagnostic[] = []

	issue(path: string, message: string): void {
		this.found.push({ code: 'review_archive.invalid_schema', path, message })
	}

	keys(value: unknown, path: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> | undefined {
		if (!isRecord(value)) {
			this.issue(path, 'must be an object.')
			return undefined
		}
		for (const key of required) if (!Object.hasOwn(value, key)) this.issue(`${path}/${key}`, 'is required.')
		for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) this.issue(`${path}/${key}`, 'is not a known field.')
		return value
	}

	text(value: unknown, path: string, max = SHORT_TEXT_MAX, allowEmpty = false): string | undefined {
		if (typeof value !== 'string' || value.length > max || (!allowEmpty && value === '') || value.includes('\u0000')) {
			this.issue(path, `must be ${allowEmpty ? 'a' : 'a non-empty'} string of at most ${max} characters without NUL.`)
			return undefined
		}
		return value
	}

	nullableText(value: unknown, path: string): string | null | undefined {
		return value === null ? null : this.text(value, path)
	}

	uuid(value: unknown, path: string): string | undefined {
		if (!isUuidV7(value)) {
			this.issue(path, 'must be a UUIDv7.')
			return undefined
		}
		return value
	}

	instant(value: unknown, path: string): string | undefined {
		if (typeof value !== 'string' || !ISO_INSTANT.test(value) || Number.isNaN(Date.parse(value)) || new Date(value).toISOString() !== value) {
			this.issue(path, 'must be an ISO 8601 instant such as 2026-12-04T03:00:00.000Z.')
			return undefined
		}
		return value
	}

	nullableInstant(value: unknown, path: string): string | null | undefined {
		return value === null ? null : this.instant(value, path)
	}

	boolean(value: unknown, path: string): boolean | undefined {
		if (typeof value !== 'boolean') {
			this.issue(path, 'must be true or false.')
			return undefined
		}
		return value
	}

	count(value: unknown, path: string, min = 0, max = Number.MAX_SAFE_INTEGER): number | undefined {
		if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
			this.issue(path, `must be an integer from ${min} to ${max}.`)
			return undefined
		}
		return value
	}

	author(value: unknown, path: string): ArchivedAuthor | undefined {
		const record = this.keys(value, path, ['accountId', 'agent', 'displayName', 'tokenName', 'via'])
		if (!record) return undefined
		const accountId = this.text(record.accountId, `${path}/accountId`, 100)
		const agent = this.boolean(record.agent, `${path}/agent`)
		const displayName = this.text(record.displayName, `${path}/displayName`)
		const tokenName = this.nullableText(record.tokenName, `${path}/tokenName`)
		if (!isVia(record.via)) this.issue(`${path}/via`, 'must be "", agent-token:<id> or personal-token:<id>.')
		if (accountId === undefined || agent === undefined || displayName === undefined || tokenName === undefined || !isVia(record.via)) return undefined
		return { accountId, agent, displayName, tokenName, via: record.via }
	}

	seen(value: unknown, path: string): ArchivedSeen | null | undefined {
		if (value === null) return null
		const record = this.keys(value, path, ['anchor', 'branch', 'changeSetId', 'commit', 'digest', 'writeSequence'])
		if (!record) return undefined
		const changeSetId = record.changeSetId === null ? null : this.uuid(record.changeSetId, `${path}/changeSetId`)
		const branch = this.nullableText(record.branch, `${path}/branch`)
		if ((changeSetId === null) === (branch === null)) this.issue(path, 'names exactly one of changeSetId and branch.')
		if (typeof record.commit !== 'string' || !COMMIT_ID.test(record.commit)) this.issue(`${path}/commit`, 'must be a full commit ID.')
		const writeSequence = record.writeSequence === null ? null : this.count(record.writeSequence, `${path}/writeSequence`)
		const anchor = record.anchor === null ? null : SEEN_ANCHORS.includes(record.anchor as SeenAnchor) ? record.anchor as SeenAnchor : undefined
		if (anchor === undefined) this.issue(`${path}/anchor`, 'must be present, deleted, missing or null.')
		const digest = record.digest === null ? null : isSha256Digest(record.digest) ? record.digest : undefined
		if (digest === undefined) this.issue(`${path}/digest`, 'must be a sha256:<hex> digest or null.')
		if (changeSetId === undefined || branch === undefined || typeof record.commit !== 'string' || !COMMIT_ID.test(record.commit) || writeSequence === undefined || anchor === undefined || digest === undefined) return undefined
		return { changeSetId, branch, commit: record.commit, writeSequence, anchor, digest }
	}

	/** mention 的名稱：1 到 {@link MENTION_NAME_MAX_CODE_POINTS} 個 code point，沒有控制字元。 */
	mentionName(value: unknown, path: string): string | undefined {
		if (typeof value !== 'string' || value === '' || [...value].length > MENTION_NAME_MAX_CODE_POINTS || /\p{Cc}/u.test(value)) {
			this.issue(path, `must be a name of 1 to ${MENTION_NAME_MAX_CODE_POINTS} characters without control characters.`)
			return undefined
		}
		return value
	}

	/** mention（P1-12）：寫了就不能是空的、最多 {@link REVIEW_MENTION_STORED_MAX} 個；每一項是 `{ accountId, name }` 或 `{ roleId, name }`，不重複。 */
	mentions(value: unknown, path: string): MentionRecord[] | undefined {
		if (!Array.isArray(value) || value.length === 0 || value.length > REVIEW_MENTION_STORED_MAX) {
			this.issue(path, `must be a list of 1 to ${REVIEW_MENTION_STORED_MAX} mentions when present.`)
			return undefined
		}
		const found: MentionRecord[] = []
		const seen = new Set<string>()
		for (const [index, item] of (value as unknown[]).entries()) {
			const at = `${path}/${index}`
			const account = isRecord(item) && Object.hasOwn(item, 'accountId')
			const record = this.keys(item, at, [account ? 'accountId' : 'roleId', 'name'])
			if (!record) continue
			const id = this.text(account ? record.accountId : record.roleId, `${at}/${account ? 'accountId' : 'roleId'}`, 100)
			// 和來源一樣照 code point 算：顯示名稱最多 100 個、職責名稱最多 50 個，都沒有控制字元（`DISPLAY_NAME_MAX_LENGTH`、
			// `ROLE_NAME_MAX_LENGTH`）。照 UTF-16 算的話，emoji 多的名稱會讓整個留言串永遠無法歸檔（名稱是送出當時的快照，之後改不了）。
			const name = this.mentionName(record.name, `${at}/name`)
			if (id === undefined || name === undefined) continue
			const kind = account ? 'account' as const : 'role' as const
			if (seen.has(`${kind}:${id}`)) this.issue(at, 'repeats a mention.')
			seen.add(`${kind}:${id}`)
			found.push({ kind, id, name })
		}
		return found.length === value.length ? found : undefined
	}

	body(value: unknown, path: string, allowEmpty: boolean): string | undefined {
		return this.text(value, path, REVIEW_MESSAGE_MAX_LENGTH, allowEmpty)
	}
}

function parseThread(value: unknown, expectedId: string, check: Checker): ArchivedThread | undefined {
	const record = check.keys(value, '', ['format', 'id', 'kind', 'anchor', 'anchorKind', 'state', 'blocking', 'changeSetId', 'openedOn', 'openedBy', 'messageCount', 'createdAt', 'updatedAt', 'closedAt', 'closedBy', 'decision'], ['impact'])
	if (!record) return undefined
	if (record.format !== ARCHIVE_FORMAT) check.issue('/format', `must be ${ARCHIVE_FORMAT}.`)
	if (record.id !== expectedId) check.issue('/id', 'must be the thread ID in the path.')
	const kind = check.text(record.kind, '/kind', 64)
	let anchorKind: ReviewAnchorKind | undefined
	let anchorId: string | undefined
	let anchorRow: string | undefined
	const anchor = check.keys(record.anchor, '/anchor', [], ['node', 'topicId', 'changeSetId', 'resourceId', 'row'])
	if (anchor) {
		// 例子表的列（W-03f，27 §3、D357）：`{ node, row }`。
		if (Object.hasOwn(anchor, 'row')) {
			if (!Object.hasOwn(anchor, 'node')) check.issue('/anchor/row', 'goes only with node (a row of a Scenario\'s examples table).')
			else anchorRow = check.uuid(anchor.row, '/anchor/row')
		}
		const entries = Object.entries(anchor).filter(([field]) => field !== 'row')
		if (entries.length !== 1) check.issue('/anchor', 'has exactly one of node, topicId, changeSetId or resourceId.')
		else {
			anchorKind = anchorKindOfField(entries[0]![0])
			anchorId = check.text(entries[0]![1], `/anchor/${entries[0]![0]}`, 100)
		}
	}
	const anchorNodeKind = check.text(record.anchorKind, '/anchorKind', 64)
	const state = record.state === 'resolved' || record.state === 'dismissed' ? record.state : undefined
	if (state === undefined) check.issue('/state', 'must be resolved or dismissed: only finalized threads are archived (27 §4).')
	const blocking = check.boolean(record.blocking, '/blocking')
	const changeSetId = record.changeSetId === null ? null : check.uuid(record.changeSetId, '/changeSetId')
	let openedBranch: string | null | undefined
	const openedOn = check.keys(record.openedOn, '/openedOn', [], ['branch', 'changeSetId'])
	if (openedOn) {
		if (Object.keys(openedOn).length !== 1) check.issue('/openedOn', 'has exactly one of branch or changeSetId.')
		else if (Object.hasOwn(openedOn, 'branch')) openedBranch = check.text(openedOn.branch, '/openedOn/branch')
		else {
			openedBranch = null
			if (openedOn.changeSetId !== changeSetId) check.issue('/openedOn/changeSetId', 'must be the changeSetId of the thread.')
		}
	}
	const openedByRecord = check.keys(record.openedBy, '/openedBy', ['accountId', 'agent', 'via'])
	const openedBy = openedByRecord
		? { accountId: check.text(openedByRecord.accountId, '/openedBy/accountId', 100), agent: check.boolean(openedByRecord.agent, '/openedBy/agent'), via: isVia(openedByRecord.via) ? openedByRecord.via : undefined }
		: undefined
	if (openedByRecord && !isVia(openedByRecord.via)) check.issue('/openedBy/via', 'must be "", agent-token:<id> or personal-token:<id>.')
	const messageCount = check.count(record.messageCount, '/messageCount', 1, ARCHIVE_THREAD_MAX_MESSAGES)
	const createdAt = check.instant(record.createdAt, '/createdAt')
	const updatedAt = check.instant(record.updatedAt, '/updatedAt')
	const closedAt = check.instant(record.closedAt, '/closedAt')
	const closedBy = check.text(record.closedBy, '/closedBy', 100)
	let decision: ArchivedDecision | null | undefined = null
	if (record.decision !== null) {
		const redacted = isRecord(record.decision) && Object.hasOwn(record.decision, 'redacted')
		// 有種類的 Decision（W-03h2）：`kind` 和 `binds` 一起出現，`finding` 只跟著它們。
		const kinded = isRecord(record.decision) && (Object.hasOwn(record.decision, 'kind') || Object.hasOwn(record.decision, 'binds') || Object.hasOwn(record.decision, 'finding'))
		const raw = check.keys(record.decision, '/decision', ['author', 'editedAt', 'recordedAt', 'seen', ...(redacted ? ['redacted', 'redactedAt'] : ['body']), ...(kinded ? ['kind', 'binds'] : [])], kinded ? ['finding'] : [])
		decision = undefined
		if (raw) {
			if (state !== undefined && state !== 'resolved') check.issue('/decision', 'is recorded only when a thread is resolved (D76).')
			if (redacted && raw.redacted !== true) check.issue('/decision/redacted', 'must be true when present.')
			const author = check.author(raw.author, '/decision/author')
			const body = redacted ? null : check.body(raw.body, '/decision/body', false)
			const redactedAt = redacted ? check.instant(raw.redactedAt, '/decision/redactedAt') : null
			const editedAt = check.nullableInstant(raw.editedAt, '/decision/editedAt')
			const recordedAt = check.instant(raw.recordedAt, '/decision/recordedAt')
			const seen = check.seen(raw.seen, '/decision/seen')
			let binding: DecisionBinding | undefined
			if (kinded) {
				binding = parseDecisionBinding(raw, '/decision', (path, message) => check.issue(path, message))
				if (anchorKind !== undefined && anchorKind !== 'node') check.issue('/decision/kind', 'goes only with a thread anchored on a node or on a row of an examples table (11 §7.4).')
				else if (binding && anchorId !== undefined) {
					const anchored = anchorRow ?? anchorId
					if (!binding.binds.some(bind => bind.node === anchorId && bindUnit(bind) === anchored)) check.issue('/decision/binds', 'must bind the anchor of the thread.')
					if (binding.finding && binding.finding.node !== anchorId) check.issue('/decision/finding/node', 'must be the node the thread is anchored on.')
					// 和記錄時相同的兩條（`handoff/waivers.ts` 的 `bindDecision`）：列上的留言串豁免的是那一列的矛盾；接受為驗證依據記在 Rule 上。
					if (binding.finding && anchorRow !== undefined && binding.finding.path !== `/examples/rows/${anchorRow}` && !binding.finding.path.startsWith(`/examples/rows/${anchorRow}/`)) check.issue('/decision/finding/path', 'must be on the row the thread is anchored on.')
					if (binding.kind === 'accept_as_evidence' && (anchorRow !== undefined || (anchorNodeKind !== undefined && anchorNodeKind !== 'rule'))) check.issue('/decision/kind', 'accept_as_evidence goes only with a thread anchored on a Rule (11 §6).')
				}
			}
			if (author && body !== undefined && redactedAt !== undefined && editedAt !== undefined && recordedAt && seen !== undefined && (!kinded || binding)) decision = { author, body, editedAt, recordedAt, seen, redactedAt, ...(binding ? { binding } : {}) }
		}
	}
	// 影響確認串的資料（P1-14）：種類是 `impact` 時必填，其他種類不能有。
	let impact: ImpactThreadData | undefined
	if (record.impact !== undefined) {
		if (kind !== IMPACT_THREAD_KIND) check.issue('/impact', 'is only on impact confirmation threads.')
		else impact = parseImpactThreadData(record.impact, '/impact', (path, message) => check.issue(path, message))
	}
	else if (kind === IMPACT_THREAD_KIND) check.issue('/impact', 'is required on an impact confirmation thread.')
	if (check.found.length > 0 || kind === undefined || anchorKind === undefined || anchorId === undefined || anchorNodeKind === undefined || state === undefined || blocking === undefined || changeSetId === undefined || openedBranch === undefined || !openedBy || openedBy.accountId === undefined || openedBy.agent === undefined || openedBy.via === undefined || messageCount === undefined || !createdAt || !updatedAt || !closedAt || closedBy === undefined || decision === undefined)
		return undefined
	if (!(REVIEW_ANCHOR_KINDS as readonly string[]).includes(anchorKind)) return undefined
	return { format: ARCHIVE_FORMAT, id: expectedId, kind, anchorKind, anchorId, ...(anchorRow === undefined ? {} : { anchorRow }), anchorNodeKind, state, blocking, changeSetId, openedBranch, openedBy: { accountId: openedBy.accountId, agent: openedBy.agent, via: openedBy.via }, messageCount, createdAt, updatedAt, closedAt, closedBy, decision, ...(impact ? { impact } : {}) }
}

function parseMessage(value: unknown, thread: string, position: number, check: Checker): ArchivedMessage | undefined {
	const withdrawn = isRecord(value) && Object.hasOwn(value, 'withdrawn')
	const redacted = !withdrawn && isRecord(value) && Object.hasOwn(value, 'redacted')
	const record = check.keys(value, '', ['format', 'thread', 'position', 'id', 'kind', 'author', 'seen', 'createdAt', ...(withdrawn ? ['withdrawn', 'withdrawnAt'] : redacted ? ['redacted', 'redactedAt'] : ['body'])], ['state', 'blocking', ...(withdrawn || redacted ? [] : ['editedAt', 'mentions'])])
	if (!record) return undefined
	if (record.format !== ARCHIVE_FORMAT) check.issue('/format', `must be ${ARCHIVE_FORMAT}.`)
	if (record.thread !== thread) check.issue('/thread', 'must be the thread ID in the path.')
	if (record.position !== position) check.issue('/position', 'must be the position in the path.')
	const id = check.uuid(record.id, '/id')
	const kind = MESSAGE_KINDS.includes(record.kind as ReviewMessageKind) ? record.kind as ReviewMessageKind : undefined
	if (kind === undefined) check.issue('/kind', 'must be comment, state or blocking.')
	if (withdrawn && record.withdrawn !== true) check.issue('/withdrawn', 'must be true when present.')
	if (redacted && record.redacted !== true) check.issue('/redacted', 'must be true when present.')
	const body = withdrawn || redacted ? null : check.body(record.body, '/body', kind !== 'comment')
	const withdrawnAt = withdrawn ? check.instant(record.withdrawnAt, '/withdrawnAt') : null
	const redactedAt = redacted ? check.instant(record.redactedAt, '/redactedAt') : null
	const state = record.state === undefined ? null : (REVIEW_THREAD_STATES as readonly unknown[]).includes(record.state) ? record.state as ReviewThreadState : undefined
	if (state === undefined) check.issue('/state', 'must be a thread state.')
	if ((kind === 'state') !== (state !== null)) check.issue('/state', 'is present exactly on state messages.')
	const blocking = record.blocking === undefined ? null : check.boolean(record.blocking, '/blocking')
	if ((kind === 'blocking') !== (blocking !== null && blocking !== undefined)) check.issue('/blocking', 'is present exactly on blocking messages.')
	const author = check.author(record.author, '/author')
	const seen = check.seen(record.seen, '/seen')
	const createdAt = check.instant(record.createdAt, '/createdAt')
	const editedAt = record.editedAt === undefined ? null : check.instant(record.editedAt, '/editedAt')
	const mentions = record.mentions === undefined ? [] : check.mentions(record.mentions, '/mentions')
	if (check.found.length > 0 || !id || !kind || body === undefined || withdrawnAt === undefined || redactedAt === undefined || state === undefined || blocking === undefined || !author || seen === undefined || !createdAt || editedAt === undefined || mentions === undefined) return undefined
	return { format: ARCHIVE_FORMAT, thread, position, id, kind, body, state, blocking, author, seen, createdAt, editedAt, withdrawnAt, redactedAt, mentions }
}

function parseTombstone(value: unknown, thread: string, id: string, check: Checker): ArchivedTombstone | undefined {
	const record = check.keys(value, '', ['format', 'id', 'thread', 'target', 'author', 'createdAt'])
	if (!record) return undefined
	if (record.format !== ARCHIVE_FORMAT) check.issue('/format', `must be ${ARCHIVE_FORMAT}.`)
	if (record.id !== id) check.issue('/id', 'must be the ID in the path.')
	if (record.thread !== thread) check.issue('/thread', 'must be the thread ID in the path.')
	let target: TombstoneTarget | undefined
	const raw = check.keys(record.target, '/target', [], ['message', 'decision'])
	if (raw) {
		if (Object.keys(raw).length !== 1) check.issue('/target', 'has exactly one of message or decision.')
		else if (Object.hasOwn(raw, 'message')) {
			const position = check.count(raw.message, '/target/message', 0, ARCHIVE_THREAD_MAX_MESSAGES - 1)
			if (position !== undefined) target = { message: position }
		}
		else if (raw.decision === true) target = { decision: true }
		else check.issue('/target/decision', 'must be true.')
	}
	const author = check.author(record.author, '/author')
	const createdAt = check.instant(record.createdAt, '/createdAt')
	if (check.found.length > 0 || !target || !author || !createdAt) return undefined
	return { format: ARCHIVE_FORMAT, id, thread, target, author, createdAt }
}

/**
 * 一個歸檔檔案（Workspace 裡的相對路徑和位元組）的 schema 驗證：路徑是三種之一、內容是那一種的格式、ID 和位置和路徑一致，而且位元組
 * 就是 {@link archiveBytes} 的寫法（同一份內容只有一種寫法）。
 */
export function validateArchiveFile(path: string, bytes: Uint8Array): ArchiveFileCheck {
	const fail = (message: string): ArchiveFileCheck => ({ ok: false, diagnostics: [{ code: 'review_archive.invalid_schema', path: `/${path}`, message }] })
	const where = classifyArchivePath(path)
	if (!where) return fail(`${path} is not a review archive file (reviews/<thread>/thread.json, messages/<position>.json or tombstones/<id>.json).`)
	let value: unknown
	try {
		value = JSON.parse(Buffer.from(bytes).toString('utf8'))
	}
	catch {
		return fail(`${path} is not JSON.`)
	}
	const check = new Checker()
	const parsed: ParsedArchiveFile | undefined = where.kind === 'thread'
		? (thread => thread && { kind: 'thread' as const, thread })(parseThread(value, where.thread, check))
		: where.kind === 'message'
			? (message => message && { kind: 'message' as const, message })(parseMessage(value, where.thread, where.position, check))
			: (tombstone => tombstone && { kind: 'tombstone' as const, tombstone })(parseTombstone(value, where.thread, where.id, check))
	if (!parsed || check.found.length > 0) return { ok: false, diagnostics: check.found.length > 0 ? check.found.map(item => ({ ...item, path: `/${path}${item.path}` })) : [{ code: 'review_archive.invalid_schema', path: `/${path}`, message: `${path} is not a valid review archive file.` }] }
	if (!archiveBytes(value).equals(Buffer.from(bytes))) return fail(`${path} is not in the canonical form (sorted keys, two-space indentation, one trailing newline).`)
	return { ok: true, file: parsed }
}
