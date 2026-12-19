import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import * as fs from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

import type { ResourceRevision, RevisionedResourceRead, RevisionConflict } from '../application/dto/revisions'
import type { MutableResourceRepository } from '../application/ports/resources'
import { generateUuidV7, isUuidV7 } from '../domain/uuid-v7'
import { isFullUuid, isJsonObject, isJsonValue, isRecord, jsonNestingExceeds, jsonValueNestingExceeds, MAX_JSON_DEPTH, type Diagnostic, type JsonObject } from '../domain/validation'
import { validateWorkspaceManifest, type WorkspaceManifest } from '../domain/workspace/schema'
import { ASSET_DIRECTORY, ASSET_METADATA_FILENAME, ASSET_RESOURCE_KIND, AssetStore, classifyAssetPath, isAssetContentPath } from './assets'
import { PersistenceError } from './errors'
import { DEFAULT_WORKSPACE_DIRECTORY, resolveWorkspacePath, WORKSPACE_LAYOUT, type VersionedResourceIdentity, type WorkspaceLayout } from './paths'
import {
	defineWorkspaceSchemaPolicy,
	inspectWorkspaceManifest,
	isMalformedManifest,
	workspaceRefusalMessage,
	type WorkspaceInspection,
	type WorkspaceSchemaPolicy,
} from './schema-policy'
import { assertWorkspacePath, resolveStorageStatePlacement, STATE_OWNER_FILENAME, TRANSACTIONS_DIRECTORY } from './state-directory'
import { diagnostics } from '../logging/diagnostics'

/**
 * 測試用的中斷點。單檔寫入：`file.*`。跨資源交易依序經過：
 * `transaction.before_journal`（備份已寫、日誌未寫）→ `transaction.journal_temporary_written`（日誌的
 * 暫存檔已寫、還沒改名）→ 每個檔案的 `transaction.before_apply`／`transaction.after_apply` →
 * `transaction.before_commit`（全部套用、還沒有 COMMITTED）→ `transaction.after_commit`（COMMITTED 已寫、
 * 還沒清理）。崩潰復原時，每還原一個檔案經過一次 `recovery.after_restore`。
 */
export type PersistenceFaultPoint =
	| 'file.before_rename'
	| 'file.after_rename'
	| 'transaction.before_journal'
	| 'transaction.journal_temporary_written'
	| 'transaction.before_apply'
	| 'transaction.after_apply'
	| 'transaction.before_commit'
	| 'transaction.after_commit'
	| 'recovery.after_restore'

/** 多檔交易的名稱，只用在錯誤訊息和 fault hook。 */
export type TransactionOperation = string

export type PersistenceFaultHook = (point: PersistenceFaultPoint, details: Readonly<{ path?: string; index?: number; operation?: TransactionOperation }>) => void | Promise<void>

/**
 * 一種以 ID 定址的資源：每個資源一個檔案 `<directory>/<id>.json`，ID 是工具配發的 UUIDv7（D57）。
 * 產品登記的集合在 `src/product/workspace-collections.ts`（第 1 階段起是語意節點，20 §2）；測試可以另外登記自己的集合。
 */
export type ResourceCollectionDefinition = Readonly<{
	/** 資源種類，小寫英數字和 `-`。 */
	kind: string
	/** 相對於 Workspace 根目錄的目錄，例如 `semantic/stories`。 */
	directory: string
	/**
	 * 寫入前檢查內容（建立和改寫；軟刪除和復原不改內容，不檢查）。在獨占鎖裡、revision 比對之後執行，丟出錯誤時這次寫入
	 * （批次寫入時整批）都不算，錯誤原樣傳給呼叫端。批次寫入時，整批的 revision 都比對過才開始檢查，每個操作看到的是整批
	 * 寫入之後的狀態（見 {@link FileNativePersistence.writeBatch}）。
	 */
	validate?: ResourceValidator
	/**
	 * 復原前的檢查（選用）：內容沒有改變，但復原會讓資源重新算數，可能和其他資源衝突（例如名詞的名稱，11 §2〔共識：D341〕）。執行時機和
	 * 錯誤的處理和 {@link validate} 相同；`data` 是要復原的內容，沒有 `previous`。
	 */
	validateRestore?: ResourceValidator
}>

/**
 * 集合的內容檢查。`workspace` 讀同一個 Workspace 的其他集合資源（包括已軟刪除的），批次寫入時看到的是整批寫入之後的版本
 * （同一批的其他操作，不論前後）；其他資源是磁碟上的版本，正在寫的這個資源本身以 `data` 為準。`previous` 是改寫前存著的內容
 * （建立時沒有），讓檢查分得出這次寫入新加的內容和原本就在的內容（例如語意節點只拒絕這次新加的、種類不對的關係，11 §2）。
 */
export type ResourceValidator = (input: Readonly<{ id: string; data: JsonObject; previous?: JsonObject; workspace: ResourceLookup }>) => Promise<void> | void

/** 檢查時用的唯讀查詢（呼叫端持有獨占鎖）。 */
export type ResourceLookup = Readonly<{
	/** 登記過的集合種類。 */
	kinds: readonly string[]
	/** 讀一個資源，包括已軟刪除的；不存在時是 `undefined`。沒有登記的種類拋出 `TypeError`。 */
	read(kind: string, id: string): Promise<StoredResource | undefined>
	/** 一個集合裡所有資源的 ID（依 ID 排序，包括已軟刪除的）；只看檔名，不讀內容。 */
	ids(kind: string): Promise<readonly string[]>
	/**
	 * 這個 ID 是不是 Asset（`assets/<id>/asset.json` 存在，包括已軟刪除的和同一批前面算好的）。給關係目標的種類檢查用：指向 Asset 的
	 * 關係也要能判斷種類不對（11 §2）。
	 */

	isAsset(id: string): Promise<boolean>
	/**
	 * 一個集合裡每個資源檔的內容戳記（選用）：同一批裡算好的內容是它的 revision，磁碟上的檔案是 device、inode、大小、修改時間和 ctime。
	 * 戳記相同就是同一份內容，檢查可以依戳記快取解析的結果，不必每次讀全部檔案（例如名稱空間，`src/platform/semantic/names.ts`）。
	 */
	stamps?(kind: string): Promise<ReadonlyMap<string, string>>
}>

/**
 * 單檔的文件資源：Workspace 裡固定路徑的一個 JSON 物件，沒有 ID 和刪除標記（例如語意規格的章清單 `semantic/chapters.json`，
 * 11 §6「章」〔共識：D460〕）。和集合一樣由建立引擎的呼叫端登記；revision 一樣是位元組的雜湊，寫入一樣經過批次寫入的交易和 CAS
 * （{@link BatchOperation} 的 `put`）。檔案不存在時讀到 `undefined`。
 */
export type ResourceDocumentDefinition = Readonly<{
	/** 資源種類，小寫英數字和 `-`；也是它的 key。 */
	kind: string
	/** 相對於 Workspace 根目錄的路徑，以 `.json` 結尾。 */
	path: string
	/** 寫入前檢查內容；丟出錯誤時整批不寫入，錯誤原樣傳給呼叫端。 */
	validate?: (data: JsonObject) => void
}>

/** 讀到的文件資源。 */
export type StoredDocument = Readonly<{ data: JsonObject; revision: ResourceRevision }>

export type FileNativePersistenceOptions = Readonly<{
	/** worktree 根目錄（20 §7：每個變更集一個 worktree，每個 worktree 一個引擎實例，D134）。 */
	worktreeRoot: string
	/** Workspace 相對於 worktree 根目錄的路徑（G0 指定，D70）；預設 `.specdesk`，`''` 是 worktree 根目錄本身。 */
	workspacePath?: string
	/**
	 * 服務的資料目錄（D115）：交易日誌放在它底下的 `storage/<key>/`。目前單一 Workspace 的 server 傳
	 * `SPECDESK_HOME`；P0-08 傳專案的子目錄。必須在 worktree 外面，也不能在 `.git` 底下。
	 */
	dataDirectory: string
	schemaPolicy: WorkspaceSchemaPolicy
	collections?: readonly ResourceCollectionDefinition[]
	/** 單檔的文件資源（{@link ResourceDocumentDefinition}）。 */
	documents?: readonly ResourceDocumentDefinition[]
	fault?: PersistenceFaultHook
	lockWaitMilliseconds?: number
	/** 配發新資源 ID；預設 {@link generateUuidV7}。只給測試替換。 */
	generateId?: () => string
}>

/**
 * 一次已提交的寫入改到的一個資源（變更事件用）：種類、key，以及提交後的 revision。不帶內容；
 * 軟刪除和復原都是內容寫入，revision 一定有值。
 */
export type CommittedResourceChange = Readonly<{ kind: string; key: string; revision: ResourceRevision | null }>

/**
 * 每次提交後呼叫一次，所有傳輸方式都一樣。它在獨占鎖還沒放開時同步執行，所以只能把變更轉交出去，
 * 不能透過這個實例讀取；拋出例外只記 log，不讓寫入失敗。
 */
export type CanonicalCommitListener = (changes: readonly CommittedResourceChange[]) => void

export type WorkspaceReadInspection = Readonly<{
	resource?: WorkspaceManifest
	revision?: ResourceRevision
	inspection: WorkspaceInspection
	diagnostics: readonly Diagnostic[]
}>

/**
 * 讀到的一個集合資源。`deleted` 是軟刪除標記（D58）：已刪除的資源保留 ID 和資料，預設不出現在列表裡，
 * 但可以明確讀取和復原。`data` 是資源內容，不含引擎管理的 `id`、`deleted`。
 */
export type StoredResource<Data extends JsonObject = JsonObject> = Readonly<{
	id: string
	deleted: boolean
	data: Data
	revision: ResourceRevision
}>

/**
 * {@link FileNativePersistence.recover} 的結果：還原了幾筆未完成的交易、清理了幾筆已提交的交易、丟掉了
 * 幾筆還沒開始套用的交易、刪掉幾個暫存檔。數字是這個程序裡、這個 worktree 從上一次 `recover()` 之後
 * 累積的，包括讀寫時自動做的復原。`changed` 表示 Workspace 或狀態目錄有沒有被動過。
 */
export type RecoveryReport = Readonly<{
	rolledBack: number
	committed: number
	discarded: number
	temporaryFilesRemoved: number
	changed: boolean
}>

export type ResourceWriteResult =
	| Readonly<{ ok: true; id: string; revision: ResourceRevision }>
	| Readonly<{ ok: false; conflict: RevisionConflict }>

/**
 * 跨資源原子寫入的一個操作（20 §7：跨資源寫入走交易日誌）。建立時的 `id` 只給服務內部用：呼叫端先用
 * {@link FileNativePersistence.generateId} 配發（D134：ID 一律由工具配發），同一批的其他內容才能引用它（批次寫入的暫時代號，
 * 24 §1、D250）；沒有給時由引擎配發。同一批裡一個資源只能出現一次。
 */
export type BatchOperation =
	| Readonly<{ action: 'create'; kind: string; data: JsonObject; id?: string }>
	| Readonly<{ action: 'update'; kind: string; id: string; expectedRevision: ResourceRevision; data: JsonObject }>
	| Readonly<{ action: 'delete' | 'restore'; kind: string; id: string; expectedRevision: ResourceRevision }>
	/** 整份取代一份文件資源（{@link ResourceDocumentDefinition}）；`expectedRevision` 是 `null` 時檔案要還不存在。結果的 `id` 是種類。 */
	| Readonly<{ action: 'put'; kind: string; data: JsonObject; expectedRevision: ResourceRevision | null }>

export type BatchResult =
	| Readonly<{ ok: true; results: readonly Readonly<{ kind: string; id: string; revision: ResourceRevision }>[] }>
	| Readonly<{ ok: false; conflicts: readonly Readonly<{ index: number; id: string; conflict: RevisionConflict }>[] }>

/** 一個 Workspace 檔案的變更：新的位元組，或 `bytes` 省略時刪除。 */
export type WorkspaceFileChange = Readonly<{ path: string; bytes?: Uint8Array }>
type FileChange = WorkspaceFileChange
type JournalEntry = Readonly<{ path: string; existed: boolean }>
type TransactionJournal = Readonly<{ changes: readonly JournalEntry[] }>

/** `journal.json` 的格式標記；其他格式的日誌在復原時拒絕並保留。 */
const JOURNAL_FORMAT = 'specdesk-storage-journal/1'
const JOURNAL_FILENAME = 'journal.json'
/** 交易開始動 Workspace 之前建立的標記；見 `applyFileTransaction` 的復原規則。 */
const APPLYING_FILENAME = 'APPLYING'
/** 引擎管理、資源內容不能使用的欄位。 */
const RESERVED_RESOURCE_FIELDS = Object.freeze(['id', 'deleted'])
const COLLECTION_KIND_PATTERN = /^[a-z][a-z0-9-]*$/u
const COLLECTION_SEGMENT_PATTERN = /^[a-z0-9][a-z0-9-]*$/u
/** 原子寫入在目標旁邊留下的暫存檔：`.<檔名>.specdesk-<uuid>.tmp`。 */
const TEMPORARY_FILE_PATTERN = /^\..+\.specdesk-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.tmp$/u

const MAX_LOCK_WAIT_MS = 15_000
/**
 * 一批共用的讀取最多持續收新讀者的時間；超過之後新讀者排隊，讓等待中的寫入有機會進去。
 */
const MAX_SHARED_BATCH_MS = 1_000

/**
 * 檔案式儲存引擎（D4，沿用 uiux 的引擎）：每個 worktree 一個實例（D134）。
 *
 * - 每個資源一個 revision，由檔案內容推導（不寫進檔案），寫入時做 CAS；
 * - 資源以 pretty-printed、key 排序的 JSON 儲存（D59）；
 * - 鎖是程序內的應用層讀寫鎖（D120、D134），以狀態目錄區分：同一個 worktree 的所有實例共用一把，
 *   不同 worktree 互不影響；沒有鎖檔，也不防其他程序（服務是單一實例，D120）；
 * - 跨資源寫入走交易日誌，日誌放在資料目錄（D115）；每次取得鎖之前先依日誌復原，讀取看不到寫到一半的交易。
 */
export class FileNativePersistence {
	/** Workspace 根目錄。 */
	readonly root: string
	readonly worktreeRoot: string
	/** Workspace 相對於 worktree 根目錄的路徑。 */
	readonly workspacePath: string
	/** 這個 worktree 在資料目錄裡的狀態目錄（交易日誌在這裡）。 */
	readonly stateDirectory: string
	readonly layout: WorkspaceLayout
	readonly schemaPolicy: WorkspaceSchemaPolicy
	readonly workspace: WorkspaceFileRepository
	/** Asset（20 §8）：`assets/<id>/` 是固定版面的一部分，不必登記（`assets.ts`）。 */
	readonly assets: AssetStore
	private readonly collections = new Map<string, ResourceCollection>()
	private readonly documents = new Map<string, ResourceDocumentDefinition>()
	private readonly fault?: PersistenceFaultHook
	private readonly lockWaitMilliseconds: number
	/** `close()` 開始之後為 true：新的讀寫一律拒絕。 */
	private closed = false
	readonly generateId: () => string

	constructor(options: FileNativePersistenceOptions) {
		const placement = resolveStorageStatePlacement({
			worktreeRoot: options.worktreeRoot,
			workspacePath: options.workspacePath ?? DEFAULT_WORKSPACE_DIRECTORY,
			dataDirectory: options.dataDirectory,
		})
		this.worktreeRoot = placement.worktreeRoot
		this.workspacePath = placement.workspacePath
		this.root = placement.workspaceRoot
		this.stateDirectory = placement.stateDirectory
		this.schemaPolicy = defineWorkspaceSchemaPolicy(options.schemaPolicy)
		this.layout = WORKSPACE_LAYOUT
		this.fault = options.fault
		this.lockWaitMilliseconds = options.lockWaitMilliseconds ?? MAX_LOCK_WAIT_MS
		this.generateId = options.generateId ?? generateUuidV7
		this.workspace = new WorkspaceFileRepository(this)
		this.assets = new AssetStore(this)
		const directories = new Set<string>()
		for (const definition of options.collections ?? []) {
			assertCollectionDefinition(definition, this.layout)
			if (this.collections.has(definition.kind))
				throw new TypeError(`Resource collection kind ${definition.kind} is registered twice.`)
			if (directories.has(definition.directory))
				throw new TypeError(`Resource collection directory ${definition.directory} is registered twice.`)
			directories.add(definition.directory)
			this.collections.set(definition.kind, new ResourceCollection(this, definition))
		}
		for (const definition of options.documents ?? []) {
			if (!COLLECTION_KIND_PATTERN.test(definition.kind) || this.collections.has(definition.kind) || this.documents.has(definition.kind) || definition.kind === ASSET_RESOURCE_KIND || this.layout.classifySingletonPath(definition.path) !== undefined)
				throw new TypeError(`Resource document kind ${definition.kind} is not a lowercase identifier free for documents.`)
			const segments = definition.path.split('/')
			if (!definition.path.endsWith('.json') || segments.some(segment => !COLLECTION_SEGMENT_PATTERN.test(segment.replace(/\.json$/u, ''))) || directories.has(segments.slice(0, -1).join('/')) || definition.path.startsWith(`${ASSET_DIRECTORY}/`))
				throw new TypeError(`Resource document path ${definition.path} must be a lowercase .json path outside the collection and Asset directories.`)
			this.documents.set(definition.kind, definition)
		}
		commitListeners.set(this, new Set())
	}

	/** 登記過的文件資源有沒有這個種類。 */
	hasDocument(kind: string): boolean {
		return this.documents.has(kind)
	}

	/** 讀一份文件資源（檔案不存在時是 `undefined`）；沒有登記的種類拋出 `TypeError`。 */
	async readDocument(kind: string): Promise<StoredDocument | undefined> {
		return this.withReadLock(async () => this.readDocumentUnlocked(kind))
	}

	/** {@link readDocument}，呼叫端持有鎖；`pending` 是同一批前面已經算好、還沒寫入的內容。 */
	async readDocumentUnlocked(kind: string, pending: ReadonlyMap<string, Buffer> = new Map()): Promise<StoredDocument | undefined> {
		const definition = this.documentDefinition(kind)
		const bytes = pending.get(definition.path) ?? await this.readOptionalBytesUnlocked(definition.path)
		return bytes === undefined ? undefined : decodeStoredDocument(bytes, definition.path)
	}

	private documentDefinition(kind: string): ResourceDocumentDefinition {
		const definition = this.documents.get(kind)
		if (!definition) throw new TypeError(`Resource document ${kind} is not registered.`)
		return definition
	}

	/** 登記過的集合；沒有登記的種類拋出 `TypeError`。 */
	collection<Data extends JsonObject = JsonObject>(kind: string): ResourceCollection<Data> {
		const collection = this.collections.get(kind)
		if (!collection) throw new TypeError(`Resource collection ${kind} is not registered.`)
		return collection as unknown as ResourceCollection<Data>
	}

	/** 加上提交後的監聽；回傳移除它的函式。 */
	onCanonicalCommit(listener: CanonicalCommitListener): () => void {
		const listeners = commitListenersOf(this)
		listeners.add(listener)
		return () => { listeners.delete(listener) }
	}

	/** 回報 schema 狀態，不改動 Workspace。 */
	async inspectWorkspace(): Promise<WorkspaceReadInspection> {
		return this.withReadLock(async () => this.inspectWorkspaceUnlocked())
	}

	/**
	 * 獨占存取，給寫入用：同一個 worktree 的 CAS 在這裡序列化。等超過等待上限拋出
	 * `persistence.lock_busy`（傳輸層回 `persistence.busy`）。進入後先依交易日誌復原。
	 */
	async withLock<Result>(operation: () => Promise<Result>): Promise<Result> {
		return this.exclusive(Date.now() + this.lockWaitMilliseconds, operation)
	}

	/**
	 * 共用存取，給唯讀操作用：同一個 worktree 的讀取可以同時進行；有寫入在等時新讀者排在它後面。
	 * 有未完成的交易（或這個程序還沒清過暫存檔）時，先升級成獨占存取復原，再回來讀。操作不能寫入。
	 */
	async withReadLock<Result>(operation: () => Promise<Result>): Promise<Result> {
		const deadline = Date.now() + this.lockWaitMilliseconds
		for (;;) {
			this.assertOpen()
			const leave = await gateFor(this.stateDirectory).enter('shared', deadline)
			let needsRecovery: boolean
			try {
				this.assertOpen()
				await assertWorkspacePath(this.worktreeRoot, this.workspacePath)
				needsRecovery = !sweptStateDirectories.has(this.stateDirectory) || await this.hasPendingTransactions()
			}
			catch (error) {
				leave()
				throw error
			}
			if (!needsRecovery) {
				try { return await operation() }
				finally { leave() }
			}
			leave()
			await this.exclusive(deadline, async () => undefined)
		}
	}

	/**
	 * 明確執行崩潰復原：依交易日誌還原或清理未完成的交易，並清掉 Workspace 裡的原子寫入暫存檔，回報做了
	 * 什麼。一般的讀寫在取得鎖時也會自動復原；這個方法給需要「先復原、再做別的事」的呼叫端：
	 *
	 * - **對 worktree 做任何 Git 操作之前必須先呼叫**（P0-11 的同步、merge、還原等）。否則一筆還沒復原的
	 *   交易會在之後第一次取得鎖時才還原，可能把 Git 帶進來的內容蓋回交易前的備份。
	 * - 23 §5.5「交易日誌復原之後補一次 commit」：`changed` 為 true 時，呼叫端在 commit 前先呼叫它。
	 *
	 * 回報的是這個程序裡、這個 worktree 從上一次 `recover()` 之後累積的結果，包括先前讀寫在取得鎖時自動
	 * 做的復原（同一個 worktree 的所有實例共用），所以呼叫端不會漏掉別的請求先觸發的還原。累積只存在記憶體裡：
	 * **P0-11 在程序剛啟動時，必須先對每個 worktree 呼叫一次 `recover()`，才做其他事**；這樣崩潰留下的
	 * 交易一定由這一次呼叫還原並回報，不會被先到的讀寫默默還原。
	 */
	async recover(): Promise<RecoveryReport> {
		this.assertOpen()
		const leave = await gateFor(this.stateDirectory).enter('exclusive', Date.now() + this.lockWaitMilliseconds)
		try {
			this.assertOpen()
			await this.recoverUnlocked(true)
			const counts = pendingRecoveryReports.get(this.stateDirectory) ?? emptyRecoveryCounts()
			pendingRecoveryReports.delete(this.stateDirectory)
			return { ...counts, changed: counts.rolledBack + counts.committed + counts.discarded + counts.temporaryFilesRemoved > 0 }
		}
		finally { leave() }
	}

	private async exclusive<Result>(deadline: number, operation: () => Promise<Result>): Promise<Result> {
		this.assertOpen()
		const leave = await gateFor(this.stateDirectory).enter('exclusive', deadline)
		try {
			this.assertOpen()
			await this.recoverUnlocked(false)
			return await operation()
		}
		finally {
			leave()
		}
	}

	/**
	 * 關閉這個實例（專案封存或刪除前的屏障，P0-06）：馬上拒絕新的讀寫（`persistence.closed`），再等這個
	 * worktree 進行中的讀寫全部結束（取得一次獨占存取）才 resolve。之後這個實例的讀寫、`recover()` 一律拒絕；
	 * 同一個 worktree 的其他實例不受影響。重複呼叫等同一次。
	 */
	close(): Promise<void> {
		this.closed = true
		this.closing ??= (async () => {
			for (;;) {
				try {
					const leave = await gateFor(this.stateDirectory).enter('exclusive', Date.now() + this.lockWaitMilliseconds)
					leave()
					return
				}
				catch (error) {
					// 進行中的寫入比等待上限還久：繼續等，關閉一定要等它結束。
					if (!(error instanceof PersistenceError && error.code === 'persistence.lock_busy')) throw error
				}
			}
		})()
		return this.closing
	}

	private closing: Promise<void> | undefined

	private assertOpen(): void {
		if (this.closed) throw new PersistenceError('persistence.closed', `The storage of ${this.root} is closed: its project was unloaded (archived or deleted).`)
	}

	/** 復原和清理；做了什麼累積到這個狀態目錄的 {@link pendingRecoveryReports}，由 {@link recover} 取走。 */
	private async recoverUnlocked(forceSweep: boolean): Promise<void> {
		await assertWorkspacePath(this.worktreeRoot, this.workspacePath)
		await this.recoverPendingTransactionsUnlocked()
		if (forceSweep || !sweptStateDirectories.has(this.stateDirectory)) {
			// 先復原（復原會檢查狀態目錄屬於這個 worktree），再建立狀態目錄和 `worktree.json`。
			await this.ensureStateDirectoryUnlocked()
			const removed = await this.sweepTemporaryFilesUnlocked()
			if (removed > 0) recordRecovery(this.stateDirectory, 'temporaryFilesRemoved', removed)
			sweptStateDirectories.add(this.stateDirectory)
		}
	}

	/**
	 * 目前的 schema 才能讀寫集合資源和寫入單檔資源（D62：只讀寫目前格式）。manifest 本身的檢視
	 * （`inspectWorkspace`）不受限，照樣回報它宣告的版本。
	 */
	async assertWritableUnlocked(): Promise<void> {
		const inspection = (await this.inspectWorkspaceUnlocked()).inspection
		if (inspection.state === 'current')
			return
		if (inspection.state === 'missing_manifest')
			throw new PersistenceError('workspace.manifest_missing', 'Create a current-policy Workspace manifest before reading or writing Workspace resources.', { diagnostics: inspection.diagnostics })
		// 格式錯誤的 manifest（不是 JSON、不是 object、schemaVersion 不見或不是整數）：不是別的版本，訊息不說「不支援的 schema」。
		if (isMalformedManifest(inspection))
			throw new PersistenceError('workspace.schema_unsupported', 'The Workspace manifest is malformed (not a JSON object with an integer schemaVersion), so Workspace resources are not read or written until the manifest is fixed.', { diagnostics: inspection.diagnostics })
		throw new PersistenceError('workspace.schema_unsupported', workspaceRefusalMessage(inspection, 'Workspace resources are not read or written in an unsupported Workspace schema.'), { diagnostics: inspection.diagnostics })
	}

	async inspectWorkspaceUnlocked(): Promise<WorkspaceReadInspection> {
		const relativePath = this.layout.manifestPath
		let bytes: Buffer
		try {
			bytes = await this.readBytesUnlocked(relativePath)
		}
		catch (error) {
			if (isNotFound(error)) {
				const inspection: WorkspaceInspection = {
					state: 'missing_manifest',
					targetVersion: this.schemaPolicy.currentVersion,
					diagnostics: [{ code: 'workspace.manifest_missing', path: `/${relativePath}`, message: `Workspace manifest ${relativePath} does not exist.` }],
				}
				return { inspection, diagnostics: inspection.diagnostics }
			}
			throw error
		}
		let resource: unknown
		try {
			resource = parseJsonBytes(bytes, relativePath)
		}
		catch (error) {
			// 不是 JSON 的 manifest：格式錯誤（沒有可以讀的 schemaVersion），和缺 schemaVersion 一樣當成 unsupported、沒有版本，帶這些位元組的
			// revision，所以 manifest 本身可以整份換掉（`WorkspaceFileRepository.compareAndSwap`，23 §2〔推得：D62、D225〕）。
			if (!(error instanceof PersistenceError) || error.code !== 'persistence.invalid_json') throw error
			const inspection: WorkspaceInspection = { state: 'unsupported', targetVersion: this.schemaPolicy.currentVersion, diagnostics: error.diagnostics.length > 0 ? error.diagnostics : [{ code: 'persistence.invalid_json', path: `/${relativePath}`, message: error.message }] }
			return { revision: revisionForBytes(bytes), inspection, diagnostics: inspection.diagnostics }
		}
		const inspection = inspectWorkspaceManifest(resource, this.schemaPolicy)
		const validationDiagnostics = validateWorkspaceManifest(resource).diagnostics
		const extraDiagnostics = inspection.state === 'unsupported'
			? inspection.diagnostics.filter(item => !validationDiagnostics.some(existing => existing.code === item.code && existing.path === item.path))
			: []
		const diagnostics = [...validationDiagnostics, ...extraDiagnostics]
		return { resource: resource as WorkspaceManifest, revision: revisionForBytes(bytes), inspection, diagnostics }
	}

	async readBytesUnlocked(relativePath: string): Promise<Buffer> {
		const absolutePath = resolveWorkspacePath(this.root, relativePath)
		await assertSafePath(this.root, relativePath, false)
		return await fs.readFile(absolutePath)
	}

	async readOptionalBytesUnlocked(relativePath: string): Promise<Buffer | undefined> {
		try {
			return await this.readBytesUnlocked(relativePath)
		}
		catch (error) {
			if (isNotFound(error))
				return undefined
			throw error
		}
	}

	/** Workspace 目錄裡的項目，目錄不存在時是 `undefined`；目錄和每一層祖先都不能是符號連結。 */
	async listDirectoryUnlocked(relativeDirectory: string): Promise<import('node:fs').Dirent[] | undefined> {
		const absolute = resolveWorkspacePath(this.root, relativeDirectory)
		await assertSafePath(this.root, `${relativeDirectory}/.placeholder`, true)
		try {
			return await fs.readdir(absolute, { withFileTypes: true })
		}
		catch (error) {
			if (isNotFound(error)) return undefined
			throw error
		}
	}

	serializeJson(resource: unknown, relativePath: string): Buffer {
		return resourceJsonBytes(resource, relativePath)
	}

	async atomicWriteUnlocked(relativePath: string, bytes: Uint8Array, oldBytes?: Uint8Array): Promise<void> {
		const absolutePath = resolveWorkspacePath(this.root, relativePath)
		await ensureSafeDirectory(this.root, parentOf(relativePath))
		const temporaryPath = temporaryPathFor(this.root, relativePath)
		let renamed = false
		try {
			await writeSyncedFile(temporaryPath, bytes, true)
			await this.hitFault('file.before_rename', { path: relativePath })
			await fs.rename(temporaryPath, absolutePath)
			renamed = true
			await this.hitFault('file.after_rename', { path: relativePath })
			await syncDirectory(dirname(absolutePath))
		}
		catch (cause) {
			await fs.rm(temporaryPath, { force: true }).catch(() => undefined)
			if (renamed) {
				try {
					if (oldBytes)
						await atomicWriteWithoutFault(this.root, relativePath, oldBytes)
					else
						await fs.rm(absolutePath, { force: true })
				}
				catch (rollbackCause) {
					throw new PersistenceError('persistence.recovery_failed', `Failed to restore ${relativePath} after an interrupted atomic write.`, { cause: new AggregateError([cause, rollbackCause]) })
				}
			}
			throw new PersistenceError('persistence.write_failed', `Atomic write failed for ${relativePath}; prior canonical bytes were restored.`, { cause })
		}
	}

	/** 寫好暫存檔、fsync，再用 `link` 放到位置：目標已經存在時不覆寫，回傳 `false`。 */
	async atomicCreateUnlocked(relativePath: string, bytes: Uint8Array): Promise<boolean> {
		const absolutePath = resolveWorkspacePath(this.root, relativePath)
		await ensureSafeDirectory(this.root, parentOf(relativePath))
		if (await fileExists(absolutePath)) return false
		const temporaryPath = temporaryPathFor(this.root, relativePath)
		let linked = false
		try {
			await writeSyncedFile(temporaryPath, bytes, true)
			await this.hitFault('file.before_rename', { path: relativePath })
			try { await fs.link(temporaryPath, absolutePath) }
			catch (error) {
				if (isAlreadyExists(error)) return false
				throw error
			}
			linked = true
			await this.hitFault('file.after_rename', { path: relativePath })
			await syncDirectory(dirname(absolutePath))
			return true
		}
		catch (cause) {
			if (linked) {
				try {
					await fs.rm(absolutePath, { force: true })
					await syncDirectory(dirname(absolutePath))
				}
				catch (rollbackCause) {
					throw new PersistenceError('persistence.recovery_failed', `Failed to remove ${relativePath} after an interrupted atomic create.`, { cause: new AggregateError([cause, rollbackCause]) })
				}
			}
			throw new PersistenceError('persistence.write_failed', `Atomic create failed for ${relativePath}; no partial canonical file was retained.`, { cause })
		}
		finally {
			await fs.rm(temporaryPath, { force: true }).catch(() => undefined)
		}
	}

	/**
	 * 原子地套用多個檔案的變更（呼叫端持有獨占鎖）。日誌放在狀態目錄：
	 *
	 * 1. 每個檔案的原內容備份到 `backup/`；
	 * 2. 原子地寫 `journal.json`（暫存檔、fsync、rename、fsync 目錄），列出每個路徑原本存不存在；
	 * 3. 建立 `APPLYING` 標記，之後才開始動 Workspace；
	 * 4. 依序套用；
	 * 5. 寫 `COMMITTED`，再清掉交易目錄。
	 *
	 * 崩潰後的復原規則（{@link recoverPendingTransactionsUnlocked}）：
	 * - 沒有 `journal.json`（包括只留下日誌暫存檔）、沒有 `APPLYING`：還沒動到 Workspace，丟掉；
	 * - 沒有 `journal.json`、有 `APPLYING`：保留並擋下讀寫（`persistence.recovery_failed`）；
	 * - 有 `COMMITTED`：保留結果，清掉目錄；
	 * - 日誌讀得懂：依備份還原（還沒套用的檔案還原後內容不變）；
	 * - 日誌讀不懂（空的、截斷、不是 JSON）、沒有 `APPLYING`：一定還沒開始套用，丟掉；
	 * - 日誌讀不懂、有 `APPLYING`：無法判斷哪些檔案被改過，保留並擋下讀寫（`persistence.recovery_failed`）。
	 */
	async applyFileTransaction(changes: readonly FileChange[], operation: TransactionOperation): Promise<void> {
		const ordered = [...changes].sort((left, right) => compareCodeUnits(left.path, right.path))
		if (new Set(ordered.map(change => change.path)).size !== ordered.length)
			throw new PersistenceError('persistence.path_rejected', 'A file transaction contains duplicate paths.')
		for (const change of ordered)
			this.assertTransactionalPath(change.path)
		const transactionsDirectory = await this.ensureStateDirectoryUnlocked()
		const transactionDirectory = join(transactionsDirectory, randomUUID())
		await fs.mkdir(transactionDirectory, { mode: 0o700 })
		await syncDirectory(transactionsDirectory)
		const records: JournalEntry[] = []
		let journalWritten = false
		let applied = false
		try {
			for (const change of ordered) {
				const prior = await this.readOptionalBytesUnlocked(change.path)
				records.push({ path: change.path, existed: prior !== undefined })
				if (prior !== undefined)
					await writeSyncedFile(join(transactionDirectory, 'backup', ...change.path.split('/')), prior, true)
			}
			await this.hitFault('transaction.before_journal', { operation })
			await writeFileAtomically(join(transactionDirectory, JOURNAL_FILENAME), encodeTransactionJournal(this.layout, this.workspacePath, records), () => this.hitFault('transaction.journal_temporary_written', { operation }))
			journalWritten = true
			await writeSyncedFile(join(transactionDirectory, APPLYING_FILENAME), new Uint8Array(), false)
			for (let index = 0; index < ordered.length; index++) {
				const change = ordered[index]!
				await this.hitFault('transaction.before_apply', { path: change.path, index, operation })
				const target = resolveWorkspacePath(this.root, change.path)
				if (change.bytes === undefined) {
					await assertSafePath(this.root, change.path, true)
					await fs.rm(target, { force: true })
					await syncDirectory(dirname(target)).catch(error => { if (!isNotFound(error)) throw error })
				}
				else {
					await atomicWriteWithoutFault(this.root, change.path, change.bytes)
				}
				applied = true
				await this.hitFault('transaction.after_apply', { path: change.path, index, operation })
			}
			await this.hitFault('transaction.before_commit', { operation })
			await writeSyncedFile(join(transactionDirectory, 'COMMITTED'), Buffer.from('committed', 'utf8'), false)
			await this.hitFault('transaction.after_commit', { operation })
		}
		catch (cause) {
			if (journalWritten) {
				try {
					if (await fileExists(join(transactionDirectory, 'COMMITTED'))) {
						await cleanupTransaction(transactionDirectory)
						return
					}
					await this.rollbackTransaction(transactionDirectory, { changes: records }, false)
					await cleanupTransaction(transactionDirectory)
				}
				catch (rollbackCause) {
					throw new PersistenceError('persistence.recovery_failed', 'A canonical multi-file write failed and rollback remains pending for recovery.', { cause: new AggregateError([cause, rollbackCause]) })
				}
			}
			else {
				await fs.rm(transactionDirectory, { recursive: true, force: true }).catch(() => undefined)
			}
			if (cause instanceof PersistenceError)
				throw cause
			const label = applied ? 'failed during apply and the original canonical files were restored' : 'failed before canonical apply began'
			throw new PersistenceError('persistence.write_failed', `Atomic ${operation} transaction ${label}.`, { cause })
		}
		await cleanupTransaction(transactionDirectory).catch(() => undefined)
	}

	/**
	 * 跨資源的原子寫入：所有操作在同一把獨占鎖下檢查 revision，任何一個衝突就什麼都不寫，回傳全部衝突；
	 * 否則照集合登記的 `validate` 檢查每個建立和改寫，再透過交易日誌一次套用（20 §7）。新資源的 ID 由引擎配發
	 * （或呼叫端先用 {@link generateId} 配發）。
	 *
	 * 內容檢查在整批都算好之後才做，每個操作看到的是整批寫入之後的狀態，不論操作的先後：例如把內嵌節點從一個檔案搬到另一個
	 * 檔案（P1-03），不論哪一個檔案排在前面，都不會被當成同一個 ID 出現在兩個檔案；兩個檔案互換節點也一樣。
	 */
	async writeBatch(operations: readonly BatchOperation[]): Promise<BatchResult> {
		return this.withLock(async () => {
			await this.assertWritableUnlocked()
			const changes: FileChange[] = []
			const results: { kind: string; id: string; revision: ResourceRevision }[] = []
			const conflicts: { index: number; id: string; conflict: RevisionConflict }[] = []
			const checks: ((lookup: ResourceLookup) => Promise<void>)[] = []
			// 整批算好的內容：內容檢查讀得到同一批的其他操作（例如同一批新建的資源）。
			const pending = new Map<string, Buffer>()
			for (const [index, operation] of operations.entries()) {
				if (operation.action === 'put') {
					const definition = this.documentDefinition(operation.kind)
					const current = pending.get(definition.path) ?? await this.readOptionalBytesUnlocked(definition.path)
					if (pending.has(definition.path))
						throw new PersistenceError('persistence.path_rejected', `A batch writes ${definition.path} more than once.`)
					const currentRevision = current === undefined ? null : revisionForBytes(current)
					if (currentRevision !== operation.expectedRevision) {
						// 檔案還不存在時沒有 revision：衝突回報空字串。
						conflicts.push({ index, id: operation.kind, conflict: { code: 'revision_conflict', currentRevision: currentRevision ?? ('' as ResourceRevision) } })
						continue
					}
					assertNesting(operation.data, definition.path)
					if (!isJsonObject(operation.data))
						throw new PersistenceError('persistence.invalid_resource', `Resource data for ${definition.path} must be a JSON object.`)
					const bytes = resourceJsonBytes(operation.data, definition.path)
					pending.set(definition.path, bytes)
					changes.push({ path: definition.path, bytes })
					results.push({ kind: operation.kind, id: operation.kind, revision: revisionForBytes(bytes) })
					if (definition.validate) {
						const validate = definition.validate
						checks.push(async () => validate(operation.data))
					}
					continue
				}
				const collection = this.collection(operation.kind)
				const planned = await collection.planUnlocked(operation, pending, false)
				if (!planned.ok) {
					conflicts.push({ index, id: planned.id, conflict: planned.conflict })
					continue
				}
				if (pending.has(planned.path))
					throw new PersistenceError('persistence.path_rejected', `A batch writes ${planned.path} more than once.`)
				pending.set(planned.path, planned.bytes)
				changes.push({ path: planned.path, bytes: planned.bytes })
				results.push({ kind: operation.kind, id: planned.id, revision: revisionForBytes(planned.bytes) })
				if (operation.action === 'create' || operation.action === 'update')
					checks.push(lookup => collection.validateUnlocked(planned.id, operation.data, pending, lookup, planned.previousData))
				else if (operation.action === 'restore' && planned.previousData)
					checks.push(lookup => collection.validateRestoreUnlocked(planned.id, planned.previousData!, pending, lookup))
			}
			if (conflicts.length > 0) return { ok: false, conflicts }
			const lookup = this.cachedLookupUnlocked(pending)
			for (const check of checks) await check(lookup)
			if (changes.length === 0) return { ok: true, results }
			await commitCanonicalWrite(this, changes, () => this.applyFileTransaction(changes, 'batch'))
			return { ok: true, results }
		})
	}

	/**
	 * 給引擎裡的其他資源儲存（Asset，`assets.ts`）提交一次寫入：呼叫端持有獨占鎖，已經檢查過 CAS；透過交易日誌原子地套用
	 * （20 §7），再通知提交監聽。路徑都要對得到資源。
	 */
	async commitFileChangesUnlocked(changes: readonly WorkspaceFileChange[], operation: TransactionOperation): Promise<void> {
		await commitCanonicalWrite(this, changes, () => this.applyFileTransaction(changes, operation))
	}

	async hitFault(point: PersistenceFaultPoint, details: Readonly<{ path?: string; index?: number; operation?: TransactionOperation }>): Promise<void> {
		await this.fault?.(point, details)
	}

	/** 內容檢查用的查詢（呼叫端持有獨占鎖）；`pending` 是同一批前面已經算好、還沒寫入的內容。 */
	lookupUnlocked(pending: ReadonlyMap<string, Buffer> = new Map()): ResourceLookup {
		return Object.freeze({
			kinds: Object.freeze([...this.collections.keys()]),
			read: (kind: string, id: string) => this.collection(kind).readUnlocked(id, pending),
			ids: (kind: string) => this.collection(kind).idsUnlocked(pending),
			stamps: (kind: string) => this.collection(kind).stampsUnlocked(pending),
			isAsset: async (id: string) => {
				if (!isUuidV7(id)) return false
				const path = `${ASSET_DIRECTORY}/${id}/${ASSET_METADATA_FILENAME}`
				if (pending.has(path)) return true
				// 讀不到（例如 `assets/` 被換成符號連結）時當成不是 Asset：目標的問題由 validate 報（D110），不擋這次寫入。
				try { return await this.readOptionalBytesUnlocked(path) !== undefined }
				catch (error) {
					if (error instanceof PersistenceError) return false
					throw error
				}
			},
		})
	}

	/** 這個 ID 是不是已經是任何一個登記過的集合裡的資源（包括已軟刪除的，以及同一批前面算好的；呼叫端持有鎖）。 */
	async resourceIdTakenUnlocked(id: string, pending: ReadonlyMap<string, Buffer>): Promise<boolean> {
		for (const collection of this.collections.values()) {
			const path = `${collection.directory}/${id}.json`
			if (pending.has(path) || await this.readOptionalBytesUnlocked(path)) return true
		}
		return false
	}

	/**
	 * 批次寫入的內容檢查共用的查詢：整批算好之後內容不再改變，每個資源和每個集合的 ID 一批只讀一次。沒有這一層時，每個操作的
	 * 檢查都要重新讀過其他資源（例如關係目標的種類要列出每個集合的 ID，`collections.ts`），一批 100 個操作在幾百個
	 * 檔案上要好幾秒（P1-03 量過）。讀到的內容是共用的，檢查只能讀、不能改。
	 */
	private cachedLookupUnlocked(pending: ReadonlyMap<string, Buffer>): ResourceLookup {
		const inner = this.lookupUnlocked(pending)
		const reads = new Map<string, Promise<StoredResource | undefined>>()
		const ids = new Map<string, Promise<readonly string[]>>()
		const assets = new Map<string, Promise<boolean>>()
		const stamps = new Map<string, Promise<ReadonlyMap<string, string>>>()
		const memo = <T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> => {
			let found = cache.get(key)
			if (!found) cache.set(key, found = load())
			return found
		}
		return Object.freeze({
			kinds: inner.kinds,
			read: (kind: string, id: string) => memo(reads, `${kind}\0${id}`, () => inner.read(kind, id)),
			ids: (kind: string) => memo(ids, kind, () => inner.ids(kind)),
			stamps: (kind: string) => memo(stamps, kind, () => inner.stamps!(kind)),
			isAsset: (id: string) => memo(assets, id, () => inner.isAsset(id)),
		})
	}

	/**
	 * 一個 Workspace 相對路徑對應的資源：單檔資源、Asset 的兩個檔案（`assets/<id>/asset.json`、`assets/<id>/content`），或登記過的
	 * 集合裡的 `<id>.json`。
	 */
	classifyResourcePath(path: string): VersionedResourceIdentity | undefined {
		const singleton = this.layout.classifySingletonPath(path)
		if (singleton) return singleton
		for (const definition of this.documents.values()) {
			if (definition.path === path) return { kind: definition.kind, key: definition.kind }
		}
		const asset = classifyAssetPath(path)
		if (asset) return asset
		const slash = path.lastIndexOf('/')
		if (slash < 0) return undefined
		const directory = path.slice(0, slash)
		const filename = path.slice(slash + 1)
		if (!filename.endsWith('.json')) return undefined
		const id = filename.slice(0, -'.json'.length)
		if (!isUuidV7(id)) return undefined
		for (const collection of this.collections.values()) {
			if (collection.directory === directory) return { kind: collection.kind, key: id }
		}
		return undefined
	}

	private assertTransactionalPath(relativePath: string): void {
		resolveWorkspacePath('/', relativePath)
		if (this.classifyResourcePath(relativePath)) return
		throw new PersistenceError('persistence.path_rejected', `Path ${relativePath} is outside the allowed canonical Workspace layout.`)
	}

	/**
	 * 建立（或檢查）狀態目錄和它的 `worktree.json`，回傳交易目錄。`worktree.json` 記錄這個目錄屬於哪個
	 * worktree 和 Workspace 路徑；記錄不符時拒絕，不讓別的 worktree 的日誌被套用到這裡。
	 * `storage/`、狀態目錄和 `transactions/` 都不能是符號連結。
	 */
	private async ensureStateDirectoryUnlocked(): Promise<string> {
		await makeDirectorySynced(this.stateDirectory, 0o700)
		await assertRealDirectory(dirname(this.stateDirectory))
		await assertRealDirectory(this.stateDirectory)
		await this.assertStateOwnerUnlocked(true)
		const transactions = join(this.stateDirectory, TRANSACTIONS_DIRECTORY)
		await makeDirectorySynced(transactions, 0o700)
		await assertRealDirectory(transactions)
		return transactions
	}

	/**
	 * 檢查 `worktree.json`。不存在時（`create`）原子地寫入。內容讀不懂（空的或截斷，例如舊版在寫到一半時
	 * 崩潰）時：沒有未完成的交易就原子地重寫，因為沒有東西依賴它；有未完成的交易就拒絕，因為無法確認
	 * 那些日誌屬於這個 worktree。讀得懂但記錄的是別的 worktree 時一律拒絕。
	 */
	private async assertStateOwnerUnlocked(create: boolean): Promise<void> {
		const ownerPath = join(this.stateDirectory, STATE_OWNER_FILENAME)
		const expected = { worktreeRoot: this.worktreeRoot, workspacePath: this.workspacePath }
		const write = () => writeFileAtomically(ownerPath, Buffer.from(`${JSON.stringify(expected, null, 2)}\n`, 'utf8'))
		let text: string
		try {
			const stat = await fs.lstat(ownerPath)
			if (!stat.isFile()) throw stateRejected(`${ownerPath} is not a regular file.`)
			text = await fs.readFile(ownerPath, 'utf8')
		}
		catch (error) {
			if (!isNotFound(error)) {
				if (error instanceof PersistenceError) throw error
				throw stateRejected(`${ownerPath} is unreadable.`, error)
			}
			if (!create) throw stateRejected(`The storage state directory ${this.stateDirectory} has no ${STATE_OWNER_FILENAME}; pending transactions there are not this worktree's.`)
			await write()
			return
		}
		let recorded: unknown
		try { recorded = JSON.parse(text) as unknown }
		catch (cause) {
			if (create && !await this.hasPendingTransactions()) {
				await write()
				return
			}
			throw stateRejected(`${ownerPath} is not readable JSON and pending transactions cannot be attributed to this worktree.`, cause)
		}
		if (!isRecord(recorded) || recorded.worktreeRoot !== expected.worktreeRoot || recorded.workspacePath !== expected.workspacePath)
			throw stateRejected(`The storage state directory ${this.stateDirectory} belongs to another worktree or Workspace path.`)
	}

	/** 有沒有未完成的交易；刪到一半的 `.cleanup-*` 目錄無害，不算。 */
	private async hasPendingTransactions(): Promise<boolean> {
		try {
			return (await fs.readdir(join(this.stateDirectory, TRANSACTIONS_DIRECTORY))).some(name => !isCleanupEntry(name))
		}
		catch (error) {
			// 讀不到交易目錄時交給復原處理（復原會明確失敗），不在共用鎖下猜測。
			return !isNotFound(error)
		}
	}

	/**
	 * 依 {@link applyFileTransaction} 寫明的規則處理每一筆未完成的交易；處理了什麼逐筆累積到
	 * {@link pendingRecoveryReports}（中途失敗時，已經完成的部分照樣算數）。刪到一半的 `.cleanup-*` 目錄
	 * 只是清掉，不算未完成的交易，也不需要確認 `worktree.json`。
	 */
	private async recoverPendingTransactionsUnlocked(): Promise<void> {
		const transactionsPath = join(this.stateDirectory, TRANSACTIONS_DIRECTORY)
		let entries: import('node:fs').Dirent[]
		try {
			entries = await fs.readdir(transactionsPath, { withFileTypes: true })
		}
		catch (error) {
			if (isNotFound(error)) return
			throw new PersistenceError('persistence.recovery_failed', 'The storage transaction directory cannot be read.', { cause: error })
		}
		const pending: import('node:fs').Dirent[] = []
		for (const entry of entries) {
			if (!isCleanupEntry(entry.name)) {
				pending.push(entry)
				continue
			}
			try { await fs.rm(join(transactionsPath, entry.name), { recursive: true, force: true }) }
			catch (cause) { throw new PersistenceError('persistence.recovery_failed', `Could not remove the leftover ${entry.name}.`, { cause }) }
		}
		if (pending.length === 0) return
		try {
			await assertRealDirectory(dirname(this.stateDirectory))
			await assertRealDirectory(this.stateDirectory)
			await assertRealDirectory(transactionsPath)
			await this.assertStateOwnerUnlocked(false)
		}
		catch (cause) {
			throw new PersistenceError('persistence.recovery_failed', `Pending transactions in ${transactionsPath} cannot be recovered safely; canonical reads and writes are blocked.`, { cause })
		}
		for (const entry of pending) {
			const transactionDirectory = join(transactionsPath, entry.name)
			if (!entry.isDirectory() || !isFullUuid(entry.name))
				throw new PersistenceError('persistence.recovery_failed', `Unrecognized storage transaction entry ${entry.name}.`)
			const journalPath = join(transactionDirectory, JOURNAL_FILENAME)
			try {
				const applying = await fileExists(join(transactionDirectory, APPLYING_FILENAME))
				if (!await fileExists(journalPath)) {
					// 有 APPLYING 卻沒有日誌：可能已經改過 Workspace，卻不知道改了哪些檔案。
					if (applying) throw new Error('The transaction started applying, but its journal is missing.')
					// 沒有日誌（包括只剩日誌的暫存檔）、沒有 APPLYING：還沒動到 Workspace。
					await fs.rm(transactionDirectory, { recursive: true, force: true })
					recordRecovery(this.stateDirectory, 'discarded', 1)
					continue
				}
				if (await fileExists(join(transactionDirectory, 'COMMITTED'))) {
					await cleanupTransaction(transactionDirectory)
					recordRecovery(this.stateDirectory, 'committed', 1)
					continue
				}
				let parsed: unknown
				try { parsed = JSON.parse(await fs.readFile(journalPath, 'utf8')) as unknown }
				catch (cause) {
					if (!(cause instanceof SyntaxError) || applying) throw cause
					// 讀不懂的日誌、沒有 APPLYING：一定還沒開始套用，Workspace 沒有被動過。
					diagnostics.warn(`specdesk: discarded storage transaction ${entry.name}: its journal is unreadable and it never started applying.`)
					await fs.rm(transactionDirectory, { recursive: true, force: true })
					recordRecovery(this.stateDirectory, 'discarded', 1)
					continue
				}
				const journal = this.validateTransactionJournal(parsed)
				await this.rollbackTransaction(transactionDirectory, journal, true)
				await cleanupTransaction(transactionDirectory)
				recordRecovery(this.stateDirectory, 'rolledBack', 1)
			}
			catch (cause) {
				throw new PersistenceError('persistence.recovery_failed', `Could not safely recover pending transaction ${entry.name}; it was kept, and canonical reads and writes are blocked.`, { cause })
			}
		}
	}

	/**
	 * 日誌的檢查不依賴這個實例登記了哪些集合（寫下日誌的可能是登記了別的集合的實例）：路徑只要在結構上
	 * 安全就接受，也就是 Workspace 根目錄底下的相對路徑、沒有空的或 `.`、`..`、`.git` 段落；符號連結在
	 * 還原時由 `assertSafePath` 拒絕。
	 */
	private validateTransactionJournal(value: unknown): TransactionJournal {
		if (!isRecord(value) || value.format !== JOURNAL_FORMAT)
			throw new TypeError('Storage transaction journal has an unknown format.')
		if (value.layout !== this.layout.id || value.workspacePath !== this.workspacePath)
			throw new TypeError(`Storage transaction journal was not written for the ${this.layout.id} layout of this Workspace path.`)
		const recorded = value.entries
		if (!Array.isArray(recorded))
			throw new TypeError('Storage transaction journal has an invalid shape.')
		const changes: JournalEntry[] = []
		for (const change of recorded) {
			if (!isRecord(change) || typeof change.path !== 'string' || typeof change.existed !== 'boolean')
				throw new TypeError('Storage transaction journal contains an invalid entry.')
			resolveWorkspacePath(this.root, change.path)
			if (change.path.split('/').includes('.git'))
				throw new TypeError(`Storage transaction journal names a path under .git: ${change.path}.`)
			changes.push({ path: change.path, existed: change.existed })
		}
		if (new Set(changes.map(change => change.path)).size !== changes.length)
			throw new TypeError('Storage transaction journal repeats a path.')
		return { changes }
	}

	private async rollbackTransaction(transactionDirectory: string, journal: TransactionJournal, fromRecovery: boolean): Promise<void> {
		for (const [index, change] of [...journal.changes].reverse().entries()) {
			const target = resolveWorkspacePath(this.root, change.path)
			if (!change.existed) {
				await assertSafePath(this.root, change.path, true)
				await fs.rm(target, { force: true })
				await syncDirectory(dirname(target)).catch(error => { if (!isNotFound(error)) throw error })
			}
			else {
				let backupBytes: Buffer
				try {
					backupBytes = await fs.readFile(join(transactionDirectory, 'backup', ...change.path.split('/')))
				}
				catch (cause) {
					throw new Error(`Transaction backup for ${change.path} is missing or unreadable.`, { cause })
				}
				await assertSafePath(this.root, change.path, true)
				await atomicWriteWithoutFault(this.root, change.path, backupBytes)
			}
			if (fromRecovery) await this.hitFault('recovery.after_restore', { path: change.path, index })
		}
	}

	/**
	 * 清掉崩潰時留在 Workspace 裡的原子寫入暫存檔（只認 `.<檔名>.specdesk-<uuid>.tmp`），讓 worktree
	 * 不留下不屬於任何資源的檔案。走訪整個 Workspace（不跟隨符號連結），不依賴這個實例登記了哪些集合。
	 * 每個程序對每個狀態目錄做一次（{@link recover} 每次都做），在獨占鎖下執行。回傳刪掉的檔案數。
	 *
	 * - 不進入 `.git`（Workspace 是 worktree 根目錄本身時，`.git` 就在 Workspace 裡）；
	 * - 不進入含有 `.git` 項目（檔案或目錄）的子目錄：那是另一個 repo 或 worktree，可能有別的引擎實例正在
	 *   寫入，不能刪掉它的暫存檔；
	 * - 清理只是整理，永遠不擋下讀寫：讀不到的目錄、刪不掉的檔案記一筆警告後略過。
	 */
	private async sweepTemporaryFilesUnlocked(): Promise<number> {
		let removed = 0
		const warn = (path: string, error: unknown): void => {
			diagnostics.warn(`specdesk: skipped ${path} while removing leftover temporary files: ${error instanceof Error ? error.message : String(error)}`)
		}
		const walk = async (directory: string, isRoot: boolean): Promise<void> => {
			let entries: import('node:fs').Dirent[]
			try { entries = await fs.readdir(directory, { withFileTypes: true }) }
			catch (error) {
				const code = (error as NodeJS.ErrnoException).code
				if (code !== 'ENOENT' && code !== 'ENOTDIR') warn(directory, error)
				return
			}
			if (!isRoot && entries.some(entry => entry.name === '.git')) return
			for (const entry of entries) {
				const path = join(directory, entry.name)
				if (entry.isDirectory()) {
					if (entry.name !== '.git') await walk(path, false)
				}
				else if (entry.isFile() && TEMPORARY_FILE_PATTERN.test(entry.name)) {
					try {
						await fs.rm(path, { force: true })
						removed += 1
					}
					catch (error) { warn(path, error) }
				}
			}
		}
		await walk(this.root, true)
		return removed
	}
}

/** 把交易目錄改名成 `.cleanup-<uuid>` 再刪除，讓刪到一半的目錄不會被當成未完成的交易。 */
async function cleanupTransaction(transactionDirectory: string): Promise<void> {
	const transactionId = basename(transactionDirectory)
	if (!isFullUuid(transactionId))
		throw new PersistenceError('persistence.path_rejected', 'Cannot clean a transaction without its internal UUID identity.')
	const tombstone = join(dirname(transactionDirectory), `.cleanup-${transactionId}`)
	try { await fs.rename(transactionDirectory, tombstone) }
	catch (error) {
		if (!isNotFound(error)) throw error
		return
	}
	await syncDirectory(dirname(transactionDirectory))
	await fs.rm(tombstone, { recursive: true, force: true })
}

function encodeTransactionJournal(layout: WorkspaceLayout, workspacePath: string, entries: readonly JournalEntry[]): Buffer {
	return Buffer.from(`${JSON.stringify({ format: JOURNAL_FORMAT, layout: layout.id, workspacePath, entries }, null, 2)}\n`, 'utf8')
}

type GateWaiter = { mode: 'shared' | 'exclusive'; grant: () => void }

/**
 * 程序內的讀寫鎖，先到先服務：同時可以有任意多個共用持有者，或一個獨占持有者。共用請求排在等待中的
 * 獨占請求後面（寫入不會餓死），共用批次超過 MAX_SHARED_BATCH_MS 後新讀者也要排隊。
 */
class ProcessLockGate {
	private shared = 0
	private exclusive = false
	private batchStartedAt = 0
	private readonly queue: GateWaiter[] = []

	constructor(private readonly onIdle: () => void) {}

	async enter(mode: 'shared' | 'exclusive', deadline: number): Promise<() => void> {
		if (this.queue.length === 0 && this.admits(mode)) {
			this.admit(mode)
			return this.leaver(mode)
		}
		await new Promise<void>((resolve, reject) => {
			const waiter: GateWaiter = { mode, grant: () => { clearTimeout(timer); resolve() } }
			const timer = setTimeout(() => {
				const index = this.queue.indexOf(waiter)
				if (index < 0) return
				this.queue.splice(index, 1)
				reject(lockBusyError())
				this.drain()
			}, Math.max(0, deadline - Date.now()))
			this.queue.push(waiter)
		})
		return this.leaver(mode)
	}

	private admits(mode: 'shared' | 'exclusive'): boolean {
		if (this.exclusive) return false
		if (mode === 'exclusive') return this.shared === 0
		return this.shared === 0 || Date.now() - this.batchStartedAt < MAX_SHARED_BATCH_MS
	}

	private admit(mode: 'shared' | 'exclusive'): void {
		if (mode === 'exclusive') {
			this.exclusive = true
			return
		}
		if (this.shared === 0) this.batchStartedAt = Date.now()
		this.shared += 1
	}

	private leaver(mode: 'shared' | 'exclusive'): () => void {
		let left = false
		return () => {
			if (left) return
			left = true
			if (mode === 'exclusive') this.exclusive = false
			else this.shared -= 1
			this.drain()
		}
	}

	private drain(): void {
		while (this.queue.length > 0) {
			const head = this.queue[0]!
			if (!this.admits(head.mode)) return
			this.queue.shift()
			this.admit(head.mode)
			head.grant()
		}
		if (!this.exclusive && this.shared === 0) this.onIdle()
	}
}

/**
 * 每個狀態目錄（也就是每個 worktree）一把鎖，整個程序共用：同一個 worktree 開了兩個實例也會互相排隊。
 * 閒置的鎖從表裡移除，下一次操作再建立。
 */
const lockGates = new Map<string, ProcessLockGate>()

function gateFor(stateDirectory: string): ProcessLockGate {
	let gate = lockGates.get(stateDirectory)
	if (!gate) {
		const created: ProcessLockGate = new ProcessLockGate(() => {
			if (lockGates.get(stateDirectory) === created) lockGates.delete(stateDirectory)
		})
		lockGates.set(stateDirectory, created)
		gate = created
	}
	return gate
}

/** 這個程序已經清過 Workspace 暫存檔的狀態目錄。 */
const sweptStateDirectories = new Set<string>()

type RecoveryCounts = { rolledBack: number; committed: number; discarded: number; temporaryFilesRemoved: number }

/**
 * 每個狀態目錄從上一次 `recover()` 之後，在這個程序裡做過的復原（包括取得鎖時自動做的），由
 * `recover()` 取走並清空。只有真的做了什麼才會有項目。
 */
const pendingRecoveryReports = new Map<string, RecoveryCounts>()

function emptyRecoveryCounts(): RecoveryCounts {
	return { rolledBack: 0, committed: 0, discarded: 0, temporaryFilesRemoved: 0 }
}

function recordRecovery(stateDirectory: string, field: keyof RecoveryCounts, count: number): void {
	let counts = pendingRecoveryReports.get(stateDirectory)
	if (!counts) {
		counts = emptyRecoveryCounts()
		pendingRecoveryReports.set(stateDirectory, counts)
	}
	counts[field] += count
}

/** 刪到一半的交易目錄（`cleanupTransaction` 留下的 `.cleanup-<uuid>`）。 */
function isCleanupEntry(name: string): boolean {
	return name.startsWith('.cleanup-') && isFullUuid(name.slice('.cleanup-'.length))
}

function lockBusyError(): PersistenceError {
	return new PersistenceError('persistence.lock_busy', 'Timed out waiting for another specdesk persistence operation to finish.')
}

type PlannedWrite =
	| Readonly<{ ok: true; id: string; path: string; bytes: Buffer; previous?: Buffer; previousData?: JsonObject }>
	| Readonly<{ ok: false; id: string; conflict: RevisionConflict }>

/**
 * 一種以 UUIDv7 定址的資源（D57）。檔案內容是資源資料加上引擎管理的 `id` 和軟刪除標記 `deleted`
 * （只在已刪除時出現，值是 `true`，D58），pretty-printed、key 排序（D59）。
 */
export class ResourceCollection<Data extends JsonObject = JsonObject> {
	readonly kind: string
	readonly directory: string
	private readonly validate?: ResourceValidator
	private readonly validateRestore?: ResourceValidator

	constructor(private readonly persistence: FileNativePersistence, definition: ResourceCollectionDefinition) {
		this.kind = definition.kind
		this.directory = definition.directory
		this.validate = definition.validate
		this.validateRestore = definition.validateRestore
	}

	/** 建立新資源，ID 由引擎配發（呼叫端不能指定，D134）。 */
	async create(data: Data): Promise<Readonly<{ id: string; revision: ResourceRevision }>> {
		return this.persistence.withLock(async () => {
			await this.persistence.assertWritableUnlocked()
			const planned = await this.planUnlocked({ action: 'create', kind: this.kind, data })
			if (!planned.ok) throw new TypeError('A create cannot conflict.')
			if (!await commitCanonicalWrite(this.persistence, [{ path: planned.path, bytes: planned.bytes }], () => this.persistence.atomicCreateUnlocked(planned.path, planned.bytes)))
				throw new PersistenceError('persistence.resource_exists', `Resource ${planned.path} already exists.`)
			return { id: planned.id, revision: revisionForBytes(planned.bytes) }
		})
	}

	/** 讀取一個資源，包括已刪除的；不存在時是 `undefined`。 */
	async read(id: string): Promise<StoredResource<Data> | undefined> {
		return this.persistence.withReadLock(async () => {
			// D62：只讀目前格式；manifest 宣告別的版本時不把集合當成目前格式解讀。
			await this.persistence.assertWritableUnlocked()
			return this.readUnlocked(id)
		})
	}

	/** 依 ID（也就是建立順序）列出資源；已刪除的預設不列出（D58）。 */
	async list(options: Readonly<{ includeDeleted?: boolean }> = {}): Promise<readonly StoredResource<Data>[]> {
		return this.persistence.withReadLock(async () => {
			await this.persistence.assertWritableUnlocked()
			return this.listUnlocked(options)
		})
	}

	/**
	 * 集合裡的資源 ID，依 ID 排序，不讀內容（包括已刪除的）。給要逐一讀取、讀不懂的檔案只略過那一個的呼叫端（{@link list}
	 * 遇到讀不懂的檔案整個失敗）。
	 */
	async ids(): Promise<readonly string[]> {
		return this.persistence.withReadLock(async () => {
			await this.persistence.assertWritableUnlocked()
			return this.idsUnlocked()
		})
	}

	/** 每個資源檔的內容戳記（{@link ResourceLookup.stamps}），不讀內容。 */
	async stamps(): Promise<ReadonlyMap<string, string>> {
		return this.persistence.withReadLock(async () => {
			await this.persistence.assertWritableUnlocked()
			return this.stampsUnlocked()
		})
	}

	/**
	 * {@link stamps} 的本體（呼叫端持有鎖）：`pending` 裡的路徑用內容的 revision（`pending:<revision>`），磁碟上的一般檔案用 device、
	 * inode、大小、修改時間和 ctime（ctime 每次寫入都會變，不能用 utimes 設回去）。資料夾和祖先不能是符號連結（`listDirectoryUnlocked`），
	 * 只看一般檔案；拿不到戳記的檔案不列，呼叫端照常讀它。
	 */
	async stampsUnlocked(pending: ReadonlyMap<string, Buffer> = new Map()): Promise<ReadonlyMap<string, string>> {
		const result = new Map<string, string>()
		const prefix = `${this.directory}/`
		for (const [path, bytes] of pending) {
			const name = path.startsWith(prefix) ? path.slice(prefix.length) : ''
			if (name.includes('/') || !name.endsWith('.json')) continue
			const id = name.slice(0, -'.json'.length)
			if (isUuidV7(id)) result.set(id, `pending:${revisionForBytes(bytes)}`)
		}
		const entries = await this.persistence.listDirectoryUnlocked(this.directory) ?? []
		const directory = resolveWorkspacePath(this.persistence.root, this.directory)
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith('.json')) continue
			const id = entry.name.slice(0, -'.json'.length)
			if (!isUuidV7(id) || result.has(id)) continue
			try {
				const stat = await fs.lstat(join(directory, entry.name), { bigint: true })
				if (stat.isFile()) result.set(id, `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`)
			}
			catch (error) {
				if (!isNotFound(error)) throw error
			}
		}
		return result
	}

	/** {@link read} 的本體（呼叫端持有鎖）；`pending` 裡有的路徑以它為準（批次寫入裡還沒寫入的內容）。 */
	async readUnlocked(id: string, pending: ReadonlyMap<string, Buffer> = new Map()): Promise<StoredResource<Data> | undefined> {
		const path = this.pathFor(id)
		const bytes = pending.get(path) ?? await this.persistence.readOptionalBytesUnlocked(path)
		return bytes && this.decode(id, bytes, path)
	}

	/** {@link list} 的本體（呼叫端持有鎖）。 */
	async listUnlocked(options: Readonly<{ includeDeleted?: boolean }> = {}): Promise<readonly StoredResource<Data>[]> {
		const resources: StoredResource<Data>[] = []
		for (const id of await this.idsUnlocked()) {
			const resource = await this.readUnlocked(id)
			if (resource && (options.includeDeleted === true || !resource.deleted)) resources.push(resource)
		}
		return resources
	}

	/** 集合裡的資源 ID，依 ID 排序（呼叫端持有鎖）；`pending` 裡這個集合的路徑也算進來。 */
	async idsUnlocked(pending: ReadonlyMap<string, Buffer> = new Map()): Promise<readonly string[]> {
		const entries = await this.persistence.listDirectoryUnlocked(this.directory) ?? []
		const prefix = `${this.directory}/`
		const names = [
			...entries.filter(entry => entry.isFile()).map(entry => entry.name),
			...[...pending.keys()].filter(path => path.startsWith(prefix) && !path.slice(prefix.length).includes('/')).map(path => path.slice(prefix.length)),
		]
		return [...new Set(names
			.filter(name => name.endsWith('.json'))
			.map(name => name.slice(0, -'.json'.length))
			.filter(isUuidV7))]
			.sort(compareCodeUnits)
	}

	/** 以 revision CAS 改寫資源內容；已刪除的資源要先復原才能改。 */
	async update(input: Readonly<{ id: string; expectedRevision: ResourceRevision; data: Data }>): Promise<ResourceWriteResult> {
		return this.writeOne({ action: 'update', kind: this.kind, ...input })
	}

	/** 軟刪除（D58）：保留 ID 和資料，加上已刪除的標記。 */
	async delete(input: Readonly<{ id: string; expectedRevision: ResourceRevision }>): Promise<ResourceWriteResult> {
		return this.writeOne({ action: 'delete', kind: this.kind, ...input })
	}

	/** 復原已軟刪除的資源（D58）。 */
	async restore(input: Readonly<{ id: string; expectedRevision: ResourceRevision }>): Promise<ResourceWriteResult> {
		return this.writeOne({ action: 'restore', kind: this.kind, ...input })
	}

	private async writeOne(operation: Exclude<BatchOperation, { action: 'create' | 'put' }>): Promise<ResourceWriteResult> {
		return this.persistence.withLock(async () => {
			await this.persistence.assertWritableUnlocked()
			const planned = await this.planUnlocked(operation)
			if (!planned.ok) return { ok: false, conflict: planned.conflict }
			await commitCanonicalWrite(this.persistence, [{ path: planned.path, bytes: planned.bytes }], () => this.persistence.atomicWriteUnlocked(planned.path, planned.bytes, planned.previous))
			return { ok: true, id: planned.id, revision: revisionForBytes(planned.bytes) }
		})
	}

	/**
	 * 算出一個操作要寫的內容（呼叫端持有獨占鎖）；revision 不符時回傳衝突，不寫入。`validate` 時建立和改寫照集合登記的
	 * `validate` 檢查內容，`pending` 是同一批已經算好的內容；批次寫入傳 `false`，整批算好之後才檢查
	 * （見 {@link FileNativePersistence.writeBatch}）。
	 */
	async planUnlocked(operation: Exclude<BatchOperation, { action: 'put' }>, pending: ReadonlyMap<string, Buffer> = new Map(), validate = true): Promise<PlannedWrite> {
		if (operation.action === 'create') {
			const id = operation.id ?? this.persistence.generateId()
			if (!isUuidV7(id)) throw new TypeError(operation.id === undefined ? 'The ID generator must return a UUIDv7.' : 'A pre-assigned resource ID must be a lowercase UUIDv7.')
			const path = this.pathFor(id)
			if (pending.has(path) || await this.persistence.readOptionalBytesUnlocked(path))
				throw new PersistenceError('persistence.resource_exists', `Resource ${path} already exists.`)
			// 預先配發的 ID 不能是任何集合裡已經有的資源（包括已軟刪除的）；內嵌節點的 ID 由集合的 `validate` 檢查（語意節點）。
			if (operation.id !== undefined && await this.persistence.resourceIdTakenUnlocked(id, pending))
				throw new PersistenceError('persistence.resource_exists', `The pre-assigned ID ${id} is already the ID of another resource.`)
			const bytes = this.encode(id, operation.data, false, path)
			if (validate) await this.validateUnlocked(id, operation.data, pending)
			return { ok: true, id, path, bytes }
		}
		const path = this.pathFor(operation.id)
		const currentBytes = await this.persistence.readOptionalBytesUnlocked(path)
		if (!currentBytes)
			throw new PersistenceError('persistence.resource_not_found', `Resource ${path} does not exist.`)
		const currentRevision = revisionForBytes(currentBytes)
		if (operation.expectedRevision !== currentRevision)
			return { ok: false, id: operation.id, conflict: { code: 'revision_conflict', currentRevision } }
		const current = this.decode(operation.id, currentBytes, path)
		const write = (data: unknown, deleted: boolean): PlannedWrite => ({ ok: true, id: operation.id, path, bytes: this.encode(operation.id, data, deleted, path), previous: currentBytes, previousData: current.data })
		switch (operation.action) {
			case 'update': {
				if (current.deleted) throw resourceDeleted(path)
				const planned = write(operation.data, false)
				if (validate) await this.validateUnlocked(operation.id, operation.data, pending, undefined, current.data)
				return planned
			}
			case 'delete':
				if (current.deleted) throw resourceDeleted(path)
				return write(current.data, true)
			case 'restore': {
				if (!current.deleted)
					throw new PersistenceError('persistence.resource_not_deleted', `Resource ${path} is not deleted.`)
				const planned = write(current.data, false)
				if (validate) await this.validateRestoreUnlocked(operation.id, current.data, pending)
				return planned
			}
		}
	}

	/** 照登記的 `validateRestore` 檢查要復原的資源（呼叫端持有獨占鎖）。 */
	async validateRestoreUnlocked(id: string, data: JsonObject, pending: ReadonlyMap<string, Buffer>, lookup?: ResourceLookup): Promise<void> {
		if (!this.validateRestore) return
		await this.validateRestore({ id, data, workspace: lookup ?? this.persistence.lookupUnlocked(pending) })
	}

	/** 照登記的 `validate` 檢查內容（呼叫端持有獨占鎖）；呼叫前 `encode` 已經確認 `data` 是 JSON object。 */
	async validateUnlocked(id: string, data: unknown, pending: ReadonlyMap<string, Buffer>, lookup?: ResourceLookup, previous?: JsonObject): Promise<void> {
		if (!this.validate) return
		await this.validate({ id, data: data as JsonObject, ...(previous ? { previous } : {}), workspace: lookup ?? this.persistence.lookupUnlocked(pending) })
	}

	private pathFor(id: string): string {
		if (!isUuidV7(id))
			throw new PersistenceError('persistence.invalid_identity', `Resource ID ${String(id)} is not a lowercase UUIDv7.`)
		return `${this.directory}/${id}.json`
	}

	private encode(id: string, data: unknown, deleted: boolean, path: string): Buffer {
		// 先擋巢狀太深的內容（`isJsonObject` 是遞迴的）。
		assertNesting(data, path)
		if (!isJsonObject(data))
			throw new PersistenceError('persistence.invalid_resource', `Resource data for ${path} must be a JSON object.`)
		for (const field of RESERVED_RESOURCE_FIELDS) {
			if (Object.hasOwn(data, field))
				throw new PersistenceError('persistence.invalid_resource', `Resource data for ${path} must not set the engine-managed field ${field}.`)
		}
		return resourceJsonBytes({ ...data, id, ...(deleted ? { deleted: true } : {}) }, path)
	}

	private decode(id: string, bytes: Buffer, path: string): StoredResource<Data> {
		return decodeStoredResource<Data>(id, bytes, path)
	}
}

/** 一份文件資源（{@link ResourceDocumentDefinition}）的位元組：JSON 物件，revision 是位元組的雜湊。從 Git 物件讀的唯讀檢視共用。 */
export function decodeStoredDocument(bytes: Uint8Array, path: string): StoredDocument {
	const value = parseJsonBytes(bytes, path)
	if (!isJsonObject(value))
		throw new PersistenceError('persistence.invalid_resource', `Resource ${path} is not a JSON object.`)
	return { data: value, revision: revisionForBytes(bytes) }
}

/**
 * 一個集合資源檔的位元組解讀成 {@link StoredResource}：JSON 物件、`id` 和檔名相同、刪除標記只能是 `true`，revision 是位元組的雜湊。
 * 儲存引擎和從 Git 物件讀的唯讀檢視（`src/server/projects/branch-reader.ts`）共用，兩邊讀到的內容和 revision 相同。
 */
export function decodeStoredResource<Data extends JsonObject = JsonObject>(id: string, bytes: Uint8Array, path: string): StoredResource<Data> {
	const value = parseJsonBytes(bytes, path)
	if (!isJsonObject(value))
		throw new PersistenceError('persistence.invalid_resource', `Resource ${path} is not a JSON object.`)
	if (value.id !== id) {
		throw new PersistenceError('persistence.identity_mismatch', `Resource ${path} must keep id exactly equal to its filename identity.`, {
			diagnostics: [{ code: 'identity.filename_id_mismatch', path: '/id', message: `Resource identity must exactly match ${basename(path)}.` }],
		})
	}
	if (Object.hasOwn(value, 'deleted') && value.deleted !== true)
		throw new PersistenceError('persistence.invalid_resource', `Resource ${path} has a deleted marker that is not true.`)
	const { id: _id, deleted: _deleted, ...data } = value
	void _id
	void _deleted
	return { id, deleted: value.deleted === true, data: data as Data, revision: revisionForBytes(bytes) }
}

export class WorkspaceFileRepository implements MutableResourceRepository<'workspace', WorkspaceManifest> {
	constructor(private readonly persistence: FileNativePersistence) {}

	async read(_key: 'workspace'): Promise<RevisionedResourceRead<WorkspaceManifest> | undefined> {
		void _key
		const result = await this.persistence.inspectWorkspace()
		if (!result.resource || !result.revision) return undefined
		return { resource: result.resource, revision: result.revision }
	}

	async readInspected(): Promise<WorkspaceReadInspection> {
		return this.persistence.inspectWorkspace()
	}

	async create(resource: WorkspaceManifest): Promise<ResourceRevision> {
		return this.persistence.withLock(async () => {
			if (resource.schemaVersion !== this.persistence.schemaPolicy.currentVersion)
				throw new PersistenceError('workspace.schema_unsupported', 'A new Workspace must use the injected policy currentVersion.')
			const path = this.persistence.layout.manifestPath
			if (await this.persistence.readOptionalBytesUnlocked(path))
				throw new PersistenceError('persistence.resource_exists', 'Workspace manifest already exists.')
			const bytes = this.persistence.serializeJson(resource, path)
			if (!await commitCanonicalWrite(this.persistence, [{ path, bytes }], () => this.persistence.atomicCreateUnlocked(path, bytes)))
				throw new PersistenceError('persistence.resource_exists', 'Workspace manifest already exists.')
			return revisionForBytes(bytes)
		})
	}

	async compareAndSwap(input: Readonly<{ key: 'workspace'; expectedRevision: ResourceRevision; resource: WorkspaceManifest }>): Promise<Readonly<{ ok: true; revision: ResourceRevision } | { ok: false; conflict: RevisionConflict }>> {
		return this.persistence.withLock(async () => {
			// 格式錯誤的 manifest（不是 JSON object、沒有 schemaVersion 或不是整數）可以整份換掉，修好它（23 §2〔推得：D62、D225〕）；
			// 別的版本照 D62 拒絕。
			const current = (await this.persistence.inspectWorkspaceUnlocked()).inspection
			if (!isMalformedManifest(current)) await this.persistence.assertWritableUnlocked()
			if (input.resource.schemaVersion !== this.persistence.schemaPolicy.currentVersion)
				throw new PersistenceError('workspace.schema_unsupported', 'Normal Workspace writes must keep the schemaVersion at the injected policy currentVersion.')
			const path = this.persistence.layout.manifestPath
			const currentBytes = await this.persistence.readOptionalBytesUnlocked(path)
			if (!currentBytes)
				throw new PersistenceError('workspace.manifest_missing', 'Workspace manifest does not exist.')
			const currentRevision = revisionForBytes(currentBytes)
			if (input.expectedRevision !== currentRevision)
				return { ok: false, conflict: { code: 'revision_conflict', currentRevision } }
			const bytes = this.persistence.serializeJson(input.resource, path)
			await commitCanonicalWrite(this.persistence, [{ path, bytes }], () => this.persistence.atomicWriteUnlocked(path, bytes, currentBytes))
			return { ok: true, revision: revisionForBytes(bytes) }
		})
	}
}

/** 每個實例的提交監聽，只有 `commitCanonicalWrite` 會呼叫。 */
const commitListeners = new WeakMap<FileNativePersistence, Set<CanonicalCommitListener>>()

function commitListenersOf(persistence: FileNativePersistence): Set<CanonicalCommitListener> {
	const listeners = commitListeners.get(persistence)
	if (!listeners) throw new TypeError('FileNativePersistence commit listeners are missing.')
	return listeners
}

/**
 * 所有寫入都從這裡提交。`write` 回傳 `false` 表示最後決定不寫（輸掉建立的競爭）；寫入之後通知監聽者
 * 改到哪些資源。呼叫端持有獨占鎖。
 */
async function commitCanonicalWrite<Written extends boolean | void>(
	persistence: FileNativePersistence,
	changes: readonly FileChange[],
	write: () => Promise<Written>,
): Promise<Written> {
	const written = await write()
	if (written !== false) notifyCommitListeners(persistence, changes)
	return written
}

function notifyCommitListeners(persistence: FileNativePersistence, changes: readonly FileChange[]): void {
	const listeners = commitListenersOf(persistence)
	if (listeners.size === 0) return
	const committed: CommittedResourceChange[] = []
	try {
		const seen = new Set<string>()
		// Asset 的 revision 是 `asset.json` 的雜湊：同一個 Asset 的內容檔案排在後面，不拿它的位元組當 revision。
		const ordered = [...changes].sort((left, right) => Number(isAssetContentPath(left.path)) - Number(isAssetContentPath(right.path)))
		for (const change of ordered) {
			const resource = persistence.classifyResourcePath(change.path)
			if (!resource) continue
			const identity = `${resource.kind}\0${resource.key}`
			if (seen.has(identity)) continue
			seen.add(identity)
			committed.push({ kind: resource.kind, key: resource.key, revision: change.bytes === undefined ? null : revisionForBytes(change.bytes) })
		}
	}
	catch (error) {
		diagnostics.error(`specdesk: could not describe a committed write for the change events: ${error instanceof Error ? error.message : String(error)}`)
		return
	}
	if (committed.length === 0) return
	for (const listener of listeners) {
		try { listener(committed) }
		catch (error) { diagnostics.error(`specdesk: a commit listener failed: ${error instanceof Error ? error.message : String(error)}`) }
	}
}

function compareCodeUnits(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0
}

function assertCollectionDefinition(definition: ResourceCollectionDefinition, layout: WorkspaceLayout): void {
	const singletonKinds = layout.singletonFiles.map(path => layout.classifySingletonPath(path)?.kind)
	if (!COLLECTION_KIND_PATTERN.test(definition.kind) || singletonKinds.includes(definition.kind) || definition.kind === ASSET_RESOURCE_KIND)
		throw new TypeError(`Resource collection kind ${definition.kind} is not a lowercase identifier free for collections.`)
	if (definition.directory === ASSET_DIRECTORY || definition.directory.startsWith(`${ASSET_DIRECTORY}/`))
		throw new TypeError(`Resource collection directory ${definition.directory} is inside the Asset directory ${ASSET_DIRECTORY}/.`)
	const segments = definition.directory.split('/')
	if (segments.length === 0 || segments.some(segment => !COLLECTION_SEGMENT_PATTERN.test(segment)))
		throw new TypeError(`Resource collection directory ${definition.directory} must be lowercase relative path segments.`)
}

/** 一個資源的 revision：檔案位元組的 sha256，不寫進檔案；內容相同的位元組 revision 相同。 */
export function revisionForBytes(bytes: Uint8Array): ResourceRevision {
	return `r_${createHash('sha256').update('specdesk-resource-revision\0').update(bytes).digest('base64url')}` as ResourceRevision
}

/**
 * 資源檔案的位元組（D59）：pretty-printed JSON，縮排兩個空白，物件成員依 key 的 UTF-16 code unit
 * 排序，最後一個換行。陣列保留順序。
 */
/**
 * 寫得出來就要讀得回去：讀取時拒絕巢狀超過 `MAX_JSON_DEPTH` 的檔案（P1-04），寫入時先擋下（`persistence.json_too_deep`），也避免
 * 之後的遞迴檢查用完堆疊。
 */
function assertNesting(value: unknown, label: string): void {
	if (jsonValueNestingExceeds(value))
		throw new PersistenceError('persistence.invalid_resource', `The ${label} nests deeper than ${MAX_JSON_DEPTH} levels.`, {
			diagnostics: [{ code: 'persistence.json_too_deep', path: '/', message: `JSON nests deeper than ${MAX_JSON_DEPTH} levels.` }],
		})
}

export function resourceJsonBytes(value: unknown, label = 'value'): Buffer {
	assertNesting(value, label)
	if (!isJsonValue(value))
		throw new PersistenceError('persistence.invalid_resource', `The ${label} is not a JSON-compatible value.`)
	return Buffer.from(`${prettyStableStringify(value, '')}\n`, 'utf8')
}

function prettyStableStringify(value: unknown, indent: string): string {
	const inner = `${indent}  `
	if (Array.isArray(value)) {
		if (value.length === 0) return '[]'
		return `[\n${value.map(item => `${inner}${prettyStableStringify(item, inner)}`).join(',\n')}\n${indent}]`
	}
	if (isRecord(value)) {
		const keys = Object.keys(value).sort(compareCodeUnits)
		if (keys.length === 0) return '{}'
		return `{\n${keys.map(key => `${inner}${JSON.stringify(key)}: ${prettyStableStringify(value[key], inner)}`).join(',\n')}\n${indent}}`
	}
	return JSON.stringify(value)
}

/**
 * {@link resourceJsonBytes} 寫出的位元組數，不產生字串（縮排會讓巢狀很深的小內容變成很大的檔案）。超過 `limit` 就停下，回傳
 * `limit + 1`。呼叫端先確認 `value` 是 JSON 值、巢狀不超過上限。和 {@link prettyStableStringify} 的格式一起改（測試比對兩者）。
 */
export function resourceJsonByteLength(value: unknown, limit = Number.MAX_SAFE_INTEGER): number {
	let total = 1 // 最後的換行
	/** 加上 `bytes`；超過上限時回傳 true。 */
	const add = (bytes: number): boolean => (total += bytes) > limit
	/** 超過上限時回傳 true。 */
	const walk = (item: unknown, indent: number): boolean => {
		const inner = indent + 2
		if (Array.isArray(item)) {
			if (item.length === 0) return add(2)
			// `[\n`、`\n<indent>]`、項目之間的 `,\n`。
			if (add(2 + indent + 2 + (item.length - 1) * 2)) return true
			return item.some(child => add(inner) || walk(child, inner))
		}
		if (isRecord(item)) {
			const keys = Object.keys(item)
			if (keys.length === 0) return add(2)
			if (add(2 + indent + 2 + (keys.length - 1) * 2)) return true
			return keys.some(key => add(inner + Buffer.byteLength(JSON.stringify(key), 'utf8') + 2) || walk(item[key], inner))
		}
		return add(Buffer.byteLength(JSON.stringify(item), 'utf8'))
	}
	return walk(value, 0) ? limit + 1 : total
}

/** 資源檔案的 JSON（必須是合法的 UTF-8）；不合法時丟出 `persistence.invalid_json`，不猜測、不修補。 */
export function parseResourceJsonBytes(bytes: Uint8Array, relativePath: string): unknown {
	return parseJsonBytes(bytes, relativePath)
}

function parseJsonBytes(bytes: Uint8Array, relativePath: string): unknown {
	let text: string
	try {
		text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
	}
	catch (cause) {
		throw new PersistenceError('persistence.invalid_json', `Canonical JSON file ${relativePath} is not valid UTF-8.`, {
			diagnostics: [{ code: 'persistence.invalid_utf8', path: `/${relativePath}`, message: 'Canonical JSON must be encoded as valid UTF-8.' }],
			cause,
		})
	}
	// 巢狀太深的檔案（繞過服務的修改）在解析之前擋下：之後的遞迴檢查會用完堆疊（P1-04，21 §4）。
	if (jsonNestingExceeds(text))
		throw new PersistenceError('persistence.invalid_json', `Canonical file ${relativePath} nests deeper than ${MAX_JSON_DEPTH} levels.`, {
			diagnostics: [{ code: 'persistence.json_too_deep', path: `/${relativePath}`, message: `JSON nests deeper than ${MAX_JSON_DEPTH} levels.` }],
		})
	try {
		return JSON.parse(text) as unknown
	}
	catch (cause) {
		throw new PersistenceError('persistence.invalid_json', `Canonical file ${relativePath} contains syntactically invalid JSON.`, {
			diagnostics: [{ code: 'persistence.invalid_json', path: `/${relativePath}`, message: 'JSON syntax is invalid; persistence did not guess or repair the authored value.' }],
			cause,
		})
	}
}

function parentOf(relativePath: string): string {
	const parent = dirname(relativePath).split('\\').join('/')
	return parent === '.' ? '' : parent
}

function temporaryPathFor(root: string, relativePath: string): string {
	const parent = parentOf(relativePath)
	return resolveWorkspacePath(root, `${parent === '' ? '' : `${parent}/`}.${basename(relativePath)}.specdesk-${randomUUID()}.tmp`)
}

async function ensureSafeDirectory(root: string, relativeDirectory: string): Promise<void> {
	if (relativeDirectory === '.' || relativeDirectory.length === 0) {
		await makeDirectorySynced(resolve(root))
		return
	}
	const absolute = resolveWorkspacePath(root, relativeDirectory)
	await assertSafePath(root, `${relativeDirectory}/.placeholder`, true)
	await makeDirectorySynced(absolute)
	await assertSafePath(root, `${relativeDirectory}/.placeholder`, true)
}

async function assertSafePath(root: string, relativePath: string, allowMissingFinal: boolean): Promise<void> {
	const segments = relativePath.split('/')
	for (let index = 0; index < segments.length; index++) {
		const partial = segments.slice(0, index + 1).join('/')
		const absolute = resolveWorkspacePath(root, partial)
		let stat: import('node:fs').Stats
		try { stat = await fs.lstat(absolute) }
		catch (error) {
			if (isNotFound(error)) return
			throw error
		}
		if (stat.isSymbolicLink())
			throw pathRejected(`Workspace path ${partial} crosses a symbolic link.`)
		if (index < segments.length - 1 && !stat.isDirectory())
			throw pathRejected(`Workspace path ancestor ${partial} is not a directory.`)
		if (index === segments.length - 1 && !allowMissingFinal && !stat.isFile())
			throw pathRejected(`Canonical resource path ${partial} is not a regular file.`)
	}
}

/** 狀態目錄的一層必須是真的目錄，不能是符號連結。 */
async function assertRealDirectory(absolute: string): Promise<void> {
	const stat = await fs.lstat(absolute)
	if (stat.isSymbolicLink() || !stat.isDirectory())
		throw stateRejected(`${absolute} must be a real directory, not a symbolic link.`)
}

/**
 * 建立 `absoluteDirectory` 和缺少的祖先，再 fsync 每個新建目錄的上一層，崩潰時不會遺失一個裡面已經有
 * fsync 過檔案的目錄項目。
 */
async function makeDirectorySynced(absoluteDirectory: string, mode?: number): Promise<void> {
	const first = await fs.mkdir(absoluteDirectory, { recursive: true, ...(mode === undefined ? {} : { mode }) })
	if (first === undefined) return
	const top = dirname(resolve(first))
	for (let directory = resolve(absoluteDirectory); ; directory = dirname(directory)) {
		const parent = dirname(directory)
		await syncDirectory(parent)
		if (parent === top || parent === directory) break
	}
}

async function writeSyncedFile(absolutePath: string, bytes: Uint8Array, createParents: boolean): Promise<void> {
	if (createParents) await makeDirectorySynced(dirname(absolutePath))
	const handle = await fs.open(absolutePath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600)
	try {
		await handle.writeFile(bytes)
		await handle.sync()
	}
	finally {
		await handle.close()
	}
	await syncDirectory(dirname(absolutePath))
}

/**
 * 狀態目錄裡的檔案（日誌、`worktree.json`）的原子寫入：同一個目錄裡的暫存檔、fsync、rename、fsync
 * 目錄。崩潰後檔案不是不存在就是完整的；留下的暫存檔不影響復原。`beforeRename` 只給測試的中斷點用。
 */
async function writeFileAtomically(absolutePath: string, bytes: Uint8Array, beforeRename?: () => Promise<void>): Promise<void> {
	const temporary = join(dirname(absolutePath), `.${basename(absolutePath)}.specdesk-${randomUUID()}.tmp`)
	try {
		await writeSyncedFile(temporary, bytes, false)
		await beforeRename?.()
		await fs.rename(temporary, absolutePath)
		await syncDirectory(dirname(absolutePath))
	}
	finally {
		await fs.rm(temporary, { force: true }).catch(() => undefined)
	}
}

async function atomicWriteWithoutFault(root: string, relativePath: string, bytes: Uint8Array): Promise<void> {
	const target = resolveWorkspacePath(root, relativePath)
	await ensureSafeDirectory(root, parentOf(relativePath))
	const temporary = temporaryPathFor(root, relativePath)
	try {
		await writeSyncedFile(temporary, bytes, true)
		await fs.rename(temporary, target)
		await syncDirectory(dirname(target))
	}
	finally {
		await fs.rm(temporary, { force: true }).catch(() => undefined)
	}
}

async function syncDirectory(absoluteDirectory: string): Promise<void> {
	const handle = await fs.open(absoluteDirectory, 'r')
	try { await handle.sync() }
	finally { await handle.close() }
}

async function fileExists(absolutePath: string): Promise<boolean> {
	try {
		const stat = await fs.lstat(absolutePath)
		if (stat.isSymbolicLink() || !stat.isFile())
			throw pathRejected(`Expected regular file at ${absolutePath}.`)
		return true
	}
	catch (error) {
		if (isNotFound(error)) return false
		throw error
	}
}

function isNotFound(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

function isAlreadyExists(error: unknown): boolean {
	return (error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST'
}

function pathRejected(message: string): PersistenceError {
	return new PersistenceError('persistence.path_rejected', message)
}

function stateRejected(message: string, cause?: unknown): PersistenceError {
	return new PersistenceError('persistence.state_directory_rejected', message, cause === undefined ? {} : { cause })
}

function resourceDeleted(path: string): PersistenceError {
	return new PersistenceError('persistence.resource_deleted', `Resource ${path} is deleted; restore it first.`)
}
