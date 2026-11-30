import { randomUUID } from 'node:crypto'
import { closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { describeError } from '../database/connection'
import { InstanceGuardError } from './errors'
import { describeInstanceHolder, INSTANCE_HOLDER_FILE, parseInstanceHolder, readInstanceHolder, type InstanceHolder } from './holder'
import { describeForeignOwnedPaths, findForeignOwnedPaths } from './ownership'

/**
 * 實例守衛的資料目錄部分（D191）：服務啟動時獨占 `SPECDESK_HOME`，同一個資料目錄已經有實例在執行就拒絕
 * 啟動，程序結束時釋放。
 *
 * 做法：在資料目錄裡開一個 SQLite 檔案 `instance.lock`，用 `locking_mode = EXCLUSIVE` 取得獨占鎖，程序活著的
 * 期間一直持有。SQLite 的鎖是作業系統的檔案鎖（POSIX `fcntl`、Windows `LockFileEx`），由核心管理：
 *
 * - 程序以任何方式結束（正常結束、崩潰、`SIGKILL`、OOM、容器被刪掉），核心都會放掉鎖，所以**不需要判斷
 *   殘留**：沒有「鎖檔還在、持有者卻已經不在」的情況，也就不必比對 pid、hostname 或開機時間。pid 被重複
 *   使用、容器裡每次都是 pid 1、容器重建後 hostname 改變，這些都不影響判斷。
 * - 同一台主機上的多個容器掛載同一個 volume 時，鎖對應同一個 inode，一樣互斥。
 * - 同一個程序裡第二次取得也會被拒絕（SQLite 在程序內自己追蹤同一個檔案的鎖）。
 * - Node 沒有 `flock` 的 API；`node:sqlite` 是內建模組，不需要原生套件。
 *
 * 失敗的方式一律是拒絕啟動並說明原因，不會搶走執行中實例的鎖：
 *
 * - 鎖被持有：`instance.data_directory_held`，訊息引用 `instance.json` 記錄的持有者。
 * - 檔案系統不支援鎖、權限不足、`instance.lock` 是符號連結：`instance.data_directory_unavailable`。
 * - 資料目錄或專案的 clone、worktree 屬於其他使用者：`instance.data_directory_owner`（D215，`ownership.ts`）。在建立
 *   `instance.lock` 之前檢查，拒絕時不寫入任何東西。
 *
 * 限制：檔案系統默默忽略鎖（例如以 `nolock` 掛載的 NFS）時，這一層擋不住第二個實例；資料目錄本來就必須在
 * 本機磁碟上（`connection.ts` 的 SQLite WAL、clone 和 worktree 都一樣）。資料庫租約（`database-lease.ts`，
 * D194）以心跳時間判斷，是另一道防線。有人在執行期間刪掉 `instance.lock` 也是一樣的情況。
 *
 * `instance.json` 只是說明（持有者的 pid、主機、啟動時間、內部 origin、開機識別），取得鎖之後才寫入，正常結束時
 * 在放掉鎖之前刪除；崩潰後留下的舊檔案由下一個取得鎖的實例覆寫。
 *
 * **注意 POSIX `fcntl` 鎖的語意**：鎖屬於程序，不屬於檔案描述子。持有的程序只要用任何方式開啟再關閉
 * `instance.lock`（例如備份、複製、`readFileSync`、另一個不經過 SQLite 的連線），關閉的那一刻就會放掉整個程序對
 * 這個檔案的鎖，第二個實例就能進來。SQLite 自己會避開這個問題（同一個程序裡的連線共用鎖、延後關閉描述子），
 * 所以伺服器程序裡除了這個模組的 SQLite 連線，**任何程式都不能開啟 `instance.lock`**；備份資料目錄要在伺服器
 * 程序外面做。這個模組自己只在檔案還不存在時以 `O_EXCL` 建立它（那時還沒有鎖），存在時只用 `lstat`。
 */
export const INSTANCE_LOCK_FILE = 'instance.lock'

/** 取得之後才補進 `instance.json` 的內容。 */
export type InstanceDetails = Readonly<{ origin?: string; bootId?: string }>

export type DataDirectoryGuard = Readonly<{
	dataDirectory: string
	readonly holder: InstanceHolder
	/** 是否仍然持有。 */
	readonly held: boolean
	/** 補上伺服器內部的 origin（網路設定決定之後才知道）和開機識別，重新寫入 `instance.json`。 */
	annotate(details: InstanceDetails): void
	/** 刪除 `instance.json`（只在它仍是自己的時候），然後放掉鎖。重複呼叫沒有作用。 */
	release(): void
}>

/**
 * 取得資料目錄的獨占權（同步，伺服器的 plugin 在 listen 之前完成）。資料目錄不存在時以 0700 建立。
 * 拒絕時丟出 {@link InstanceGuardError}。
 */
export function acquireDataDirectoryGuard(input: Readonly<{
	dataDirectory: string
	holder: InstanceHolder
	/** 擁有者檢查用的使用者 ID（D215）；預設是 `process.getuid()`，`null` 不檢查（沒有使用者 ID 的平台）。測試可以替換。 */
	uid?: number | null
}>): DataDirectoryGuard {
	const { dataDirectory, holder } = input
	const uid = input.uid === undefined ? (process.getuid?.() ?? null) : input.uid
	const lockPath = join(dataDirectory, INSTANCE_LOCK_FILE)
	let database: DatabaseSync
	try {
		mkdirSync(dataDirectory, { recursive: true, mode: 0o700 })
	}
	catch (error) {
		throw unavailable(dataDirectory, dataDirectory, error)
	}
	if (uid !== null) {
		let foreign
		try { foreign = findForeignOwnedPaths(dataDirectory, uid) }
		catch (error) { throw unavailable(dataDirectory, dataDirectory, error) }
		if (foreign.length > 0) throw new InstanceGuardError('instance.data_directory_owner', describeForeignOwnedPaths(dataDirectory, uid, process.getgid?.(), foreign))
	}
	try {
		createPrivateRegularFile(lockPath)
		// 沒有 busy timeout：鎖被持有時立刻失敗，不等待。
		database = new DatabaseSync(lockPath, { timeout: 0 })
	}
	catch (error) {
		throw unavailable(dataDirectory, lockPath, error)
	}
	try {
		database.exec('PRAGMA locking_mode = EXCLUSIVE')
		database.exec('BEGIN EXCLUSIVE')
		database.exec('CREATE TABLE IF NOT EXISTS holder (id INTEGER PRIMARY KEY CHECK (id = 1), instance_id TEXT NOT NULL, description TEXT NOT NULL)')
		database.prepare('INSERT OR REPLACE INTO holder (id, instance_id, description) VALUES (1, ?, ?)').run(holder.instanceId, JSON.stringify(holder))
		// EXCLUSIVE 模式下 commit 之後鎖仍然保留，直到連線關閉。
		database.exec('COMMIT')
	}
	catch (error) {
		closeQuietly(database)
		if (isSqliteBusy(error)) {
			throw new InstanceGuardError(
				'instance.data_directory_held',
				`The data directory ${dataDirectory} is in use by another specdesk instance: ${describeInstanceHolder(readInstanceHolder(dataDirectory))}. Only one instance may run on a data directory (D191). Stop that instance before starting a new one; when updating, stop the old instance first instead of overlapping them.`,
			)
		}
		throw unavailable(dataDirectory, lockPath, error)
	}
	try {
		writeHolderFile(dataDirectory, holder)
	}
	catch (error) {
		closeQuietly(database)
		throw unavailable(dataDirectory, join(dataDirectory, INSTANCE_HOLDER_FILE), error)
	}
	let held = true
	let current = holder
	return Object.freeze({
		dataDirectory,
		get holder() { return current },
		get held() { return held },
		annotate(details: InstanceDetails) {
			if (!held) return
			current = Object.freeze({ ...current, ...(details.origin === undefined ? {} : { origin: details.origin }), ...(details.bootId === undefined ? {} : { bootId: details.bootId }) })
			writeHolderFile(dataDirectory, current)
		},
		release() {
			if (!held) return
			held = false
			removeHolderFileIfOwned(dataDirectory, holder.instanceId)
			closeQuietly(database)
		},
	})
}

/** `path` 不存在時以 0600 建立；存在時必須是一般檔案（不能是符號連結）。 */
function createPrivateRegularFile(path: string): void {
	try {
		closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600))
		return
	}
	catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
	}
	const stat = lstatSync(path)
	if (stat.isSymbolicLink() || !stat.isFile()) throw new Error(`${path} is a symbolic link or not a regular file`)
}

function writeHolderFile(dataDirectory: string, holder: InstanceHolder): void {
	const target = join(dataDirectory, INSTANCE_HOLDER_FILE)
	const temporary = join(dataDirectory, `.${INSTANCE_HOLDER_FILE}.${randomUUID()}.tmp`)
	writeFileSync(temporary, `${JSON.stringify(holder, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
	try {
		renameSync(temporary, target)
	}
	catch (error) {
		rmSync(temporary, { force: true })
		throw error
	}
}

function removeHolderFileIfOwned(dataDirectory: string, instanceId: string): void {
	const target = join(dataDirectory, INSTANCE_HOLDER_FILE)
	try {
		if (parseInstanceHolder(JSON.parse(readFileSync(target, 'utf8')) as unknown)?.instanceId === instanceId) rmSync(target, { force: true })
	}
	catch { /* 讀不到或已經不在：只是說明檔，不影響釋放鎖 */ }
}

function closeQuietly(database: DatabaseSync): void {
	try {
		if (database.isOpen) database.close()
	}
	catch { /* 關閉失敗時程序結束也會放掉鎖 */ }
}

/** SQLite 的 SQLITE_BUSY、SQLITE_LOCKED（含延伸代碼）。 */
function isSqliteBusy(error: unknown): boolean {
	const code = (error as { errcode?: unknown } | undefined)?.errcode
	return typeof code === 'number' && [5, 6].includes(code & 0xff)
}

function unavailable(dataDirectory: string, path: string, error: unknown): InstanceGuardError {
	return new InstanceGuardError(
		'instance.data_directory_unavailable',
		`Could not take exclusive ownership of the data directory ${dataDirectory} (${path}): ${describeError(error)}. The data directory must be a writable directory on a local disk whose file system supports file locks.`,
	)
}
