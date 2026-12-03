import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { PersistenceError } from '../../persistence/errors'
import type { FileNativePersistence } from '../../persistence/file-native'
import type { GitSession } from '../git/isolated-git'

/**
 * 衍生索引讀的 Workspace（P1-04）：一個時間點的 Workspace 檔案，來源可以是變更集的 worktree（儲存引擎，{@link engineSnapshot}），
 * 也可以是某個 commit 的 Git 物件（{@link gitTreeSnapshot}，merge 前的驗證讀 merge 結果和目標分支）。兩種來源交給索引的是同樣的
 * 項目和位元組，所以同樣的內容建出同樣的索引（測試比對）：
 *
 * - 一般檔案帶大小，索引照大小決定讀不讀（超過上限的不讀，21 §4〔推得：D250、22 §3〕）。
 * - 不是一般檔案的項目（符號連結、Git 的 gitlink）照樣列出，`regular: false`。worktree 裡的空資料夾不列：Git 不記空資料夾（例如
 *   建立 Asset 失敗留下的 `assets/<id>/`），列出來會讓 worktree 上的驗證永遠擋住；gitlink 在 worktree 裡也是空資料夾，由 merge 時
 *   讀 Git 物件的驗證抓到。
 * - `stamp` 是內容的戳記：Git 是 blob OID，worktree 是大小、修改時間、變更時間（ctime）和 inode。戳記相同就是同一份內容，可以重用解析的結果
 *   （`focused.ts`）。
 * - 要列的資料夾本身不是資料夾（例如 `semantic` 是一個檔案）時，列出它自己。
 *
 * 路徑一律是 Workspace 裡的相對路徑（`semantic/features/<id>.json`、`assets/<id>/content`）。
 */
export type SnapshotEntry = Readonly<{
	path: string
	regular: boolean
	/** 一般檔案的位元組數。 */
	size?: number
	/** 一般檔案內容的戳記（見上方說明）。 */
	stamp?: string
}>

export type AssetDigest = Readonly<{ size: number; digest: string }>

export type WorkspaceSnapshot = Readonly<{
	/** `directory` 底下（包括子資料夾）的所有項目，依路徑的 code unit 排序；資料夾不存在時是空的。 */
	list(directory: string): Promise<readonly SnapshotEntry[]>
	/** 一組一般檔案的位元組；讀不到的（不存在、路徑不安全）不在結果裡。Git 讀不到物件時丟出 {@link SnapshotReadError}。 */
	read(paths: readonly string[]): Promise<ReadonlyMap<string, Uint8Array>>
	/**
	 * 一組一般檔案的大小和 `sha256:<hex>`（Asset 的內容，20 §8）；讀不到的不在結果裡。不一次把所有內容留在記憶體裡；大於 `maxBytes`
	 * 的檔案不讀，回傳它的大小和空的 digest（一定比對不上）。
	 */
	digests(paths: readonly string[], maxBytes: number): Promise<ReadonlyMap<string, AssetDigest>>
	/**
	 * 內容的識別：同一個識別一定是同樣的內容（Git 的 Workspace tree OID），索引可以照它快取；worktree 會變，沒有識別。
	 */
	identity?: string
}>

/** Git 讀不到這個 commit、它的 tree 或物件（例如 commit 不存在、git 逾時）：呼叫端 fail closed。 */
export class SnapshotReadError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'SnapshotReadError'
	}
}

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

export function sha256Digest(bytes: Uint8Array): string {
	return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

function errorCode(error: unknown): string | undefined {
	return typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : undefined
}

/**
 * 儲存引擎（變更集的 worktree）上的 Workspace。**呼叫端持有引擎的鎖**（例如 `withReadLock` 裡），所有讀取都用 `*Unlocked`：
 * 一次建索引的讀取在同一把鎖裡，不會看到寫到一半的批次。符號連結照引擎的規則讀不到（`assertSafePath`）。
 */
export function engineSnapshot(engine: FileNativePersistence): WorkspaceSnapshot {
	/** 回傳這一層有沒有列出任何東西。 */
	async function walk(directory: string, into: SnapshotEntry[]): Promise<boolean> {
		let entries: Awaited<ReturnType<FileNativePersistence['listDirectoryUnlocked']>>
		try { entries = await engine.listDirectoryUnlocked(directory) }
		catch (error) {
			// 資料夾本身是符號連結（引擎不讀它底下的東西），或根本不是資料夾（ENOTDIR）：列出它自己。
			if (error instanceof PersistenceError || errorCode(error) === 'ENOTDIR') {
				into.push({ path: directory, regular: false })
				return true
			}
			throw error
		}
		if (entries === undefined) return false
		for (const entry of entries) {
			const path = `${directory}/${entry.name}`
			if (entry.isDirectory()) {
				// 空資料夾不列（Git 不記空資料夾）。
				await walk(path, into)
			}
			else if (entry.isFile()) {
				const stat = await lstat(join(engine.root, path), { bigint: true })
				// ctime 每次寫入都會變，而且不能用 utimes 設回去：同樣大小、修改時間被設回原值的改寫也換戳記（P1-04 review）。
				into.push({ path, regular: true, size: Number(stat.size), stamp: `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}` })
			}
			else into.push({ path, regular: false })
		}
		return entries.length > 0
	}
	async function readOne(path: string): Promise<Buffer | undefined> {
		try { return await engine.readOptionalBytesUnlocked(path) }
		catch (error) {
			if (error instanceof PersistenceError || errorCode(error) === 'ENOTDIR' || errorCode(error) === 'EISDIR') return undefined
			throw error
		}
	}
	return Object.freeze({
		async list(directory: string) {
			const found: SnapshotEntry[] = []
			await walk(directory, found)
			return found.sort((a, b) => compareCodeUnits(a.path, b.path))
		},
		async read(paths: readonly string[]) {
			const result = new Map<string, Uint8Array>()
			for (const path of paths) {
				const bytes = await readOne(path)
				if (bytes) result.set(path, bytes)
			}
			return result
		},
		async digests(paths: readonly string[], maxBytes: number) {
			const result = new Map<string, AssetDigest>()
			for (const path of paths) {
				const size = await regularFileSize(join(engine.root, path))
				if (size === undefined) continue
				if (size > maxBytes) {
					result.set(path, { size, digest: '' })
					continue
				}
				const bytes = await readOne(path)
				if (bytes) result.set(path, { size: bytes.length, digest: sha256Digest(bytes) })
			}
			return result
		},
	})
}

/**
 * 不拿引擎的鎖，直接讀 worktree 裡的檔案算 digest（worktree 上的讀取路徑把 Asset 內容的雜湊移到鎖外面，`change-sets.ts` 的
 * `derivedIndex`）。只讀一般檔案（`lstat`，不跟隨符號連結）；讀不到的不在結果裡。呼叫端對比對不上的再在鎖裡確認一次（期間可能
 * 有寫入替換了 Asset）。
 */
export async function hashWorktreeFiles(root: string, paths: readonly string[], maxBytes: number): Promise<ReadonlyMap<string, AssetDigest>> {
	const result = new Map<string, AssetDigest>()
	for (const path of paths) {
		const absolute = join(root, path)
		try {
			const size = await regularFileSize(absolute)
			if (size === undefined) continue
			if (size > maxBytes) {
				result.set(path, { size, digest: '' })
				continue
			}
			const bytes = await readFile(absolute)
			result.set(path, { size: bytes.length, digest: sha256Digest(bytes) })
		}
		catch (error) {
			if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') continue
			throw error
		}
	}
	return result
}

/** 一般檔案的大小（`lstat`，不跟隨符號連結）；不存在或不是一般檔案時是 `undefined`。 */
async function regularFileSize(absolute: string): Promise<number | undefined> {
	try {
		const stat = await lstat(absolute)
		return stat.isFile() ? stat.size : undefined
	}
	catch (error) {
		if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return undefined
		throw error
	}
}

/** 一次 `cat-file --batch` 最多讀幾個位元組（session 的輸出上限是 64 MiB）。 */
const GIT_BATCH_BYTES = 32 * 1024 * 1024
/** 單一物件超過這個大小時不讀：索引對 JSON 另外有小得多的上限，Asset 的上限也遠小於它（D249）。 */
const GIT_MAX_OBJECT_BYTES = 32 * 1024 * 1024

/**
 * Asset 內容的 digest，依 blob OID 快取（同一個 OID 一定是同樣的位元組，所以永遠有效）：merge 前的驗證每次都要檢查所有 Asset
 * 的內容（20 §8），只有新的內容才要讀和算。只放在記憶體；數量上限足以放下一個大型 Workspace 的全部 Asset，所以反覆驗證時
 * 不會互相擠掉（每筆約一百多個位元組）。
 */
const digestCache = new Map<string, AssetDigest>()
const DIGEST_CACHE_LIMIT = 65_536

function rememberDigest(oid: string, value: AssetDigest): void {
	digestCache.delete(oid)
	digestCache.set(oid, value)
	while (digestCache.size > DIGEST_CACHE_LIMIT) digestCache.delete(digestCache.keys().next().value!)
}

/** 測試用：清掉 Asset digest 的快取（重建的結果要和快取的相同）。 */
export function clearSnapshotDigestCache(): void {
	digestCache.clear()
}

type TreeEntry = Readonly<{ mode: string; type: string; oid: string; size: number }>

/**
 * 某個 commit 的 Workspace（`workspacePath` 底下），從 Git 物件讀，不碰任何 worktree。建立時列出整個 Workspace 的 tree
 * （`ls-tree -r`），讀內容時用 `cat-file --batch` 一次讀一批。`identity` 是 Workspace 資料夾的 tree OID（沒有任何檔案時是
 * `empty`）。`session` 和 `cwd` 選 repo（呼叫端持有 repo 的鎖）。git 的任何失敗都丟出 {@link SnapshotReadError}。
 */
export async function gitTreeSnapshot(session: GitSession, cwd: string, input: Readonly<{ commit: string; workspacePath: string }>): Promise<WorkspaceSnapshot> {
	const prefix = input.workspacePath === '' ? '' : `${input.workspacePath}/`
	const listed = await session.run(['ls-tree', '-r', '-z', '-l', '--full-tree', input.commit, ...(input.workspacePath === '' ? [] : ['--', input.workspacePath])], { cwd })
	if (!listed.ok) throw new SnapshotReadError(`The tree of ${input.commit} could not be read.`)
	const tree = new Map<string, TreeEntry>()
	for (const item of listed.stdout.split('\0')) {
		const tab = item.indexOf('\t')
		if (tab < 0) continue
		const [mode, type, oid, size] = item.slice(0, tab).trim().split(/\s+/u)
		const full = item.slice(tab + 1)
		if (!full.startsWith(prefix) || !mode || !type || !oid) continue
		tree.set(full.slice(prefix.length), { mode, type, oid, size: Number(size) })
	}
	// 沒有任何項目時（沒有 Workspace，或 Workspace 是空的），索引一定是空的。其他情況一定要拿到 tree OID：拿不到（例如逾時）就是
	// 讀不到，不能當成空的（快取會把壞掉的結果當成通過）。
	let identity = 'empty'
	if (tree.size > 0) {
		const resolved = await session.run(['rev-parse', '--verify', '--quiet', `${input.commit}:${input.workspacePath}`], { cwd })
		const oid = resolved.ok ? resolved.stdout.trim() : ''
		if (!/^[0-9a-f]{40,64}$/u.test(oid)) throw new SnapshotReadError(`The Workspace tree of ${input.commit} could not be resolved.`)
		identity = oid
	}
	const isRegular = (entry: TreeEntry) => (entry.mode === '100644' || entry.mode === '100755') && entry.type === 'blob'
	const sorted = [...tree.keys()].sort(compareCodeUnits)

	/** 讀一組 blob，每讀完一批就交給 `each`（不把全部留在記憶體）；每批的大小不超過 {@link GIT_BATCH_BYTES}。 */
	async function readBlobs(oids: readonly Readonly<{ oid: string; size: number }>[], each: (oid: string, bytes: Buffer) => void): Promise<void> {
		const unique = [...new Map(oids.filter(item => item.size <= GIT_MAX_OBJECT_BYTES).map(item => [item.oid, item])).values()]
		let batch: string[] = []
		let bytes = 0
		const flush = async () => {
			if (batch.length === 0) return
			const run = await session.run(['cat-file', '--batch'], { cwd, input: `${batch.join('\n')}\n`, binary: true })
			if (!run.ok || !run.stdoutBytes) throw new SnapshotReadError(`The objects of ${input.commit} could not be read.`)
			parseBatch(run.stdoutBytes, each)
			batch = []
			bytes = 0
		}
		for (const item of unique) {
			if (bytes + item.size > GIT_BATCH_BYTES) await flush()
			batch.push(item.oid)
			bytes += item.size + 64
		}
		await flush()
	}

	const regularEntries = (paths: readonly string[]) => paths.flatMap((path) => {
		const entry = tree.get(path)
		return entry && isRegular(entry) ? [{ path, oid: entry.oid, size: entry.size }] : []
	})

	return Object.freeze({
		identity,
		async list(directory: string) {
			const within = `${directory}/`
			return sorted.filter(path => path === directory || path.startsWith(within)).map((path) => {
				const entry = tree.get(path)!
				return isRegular(entry) ? { path, regular: true, size: entry.size, stamp: entry.oid } : { path, regular: false }
			})
		},
		async read(paths: readonly string[]) {
			const wanted = regularEntries(paths)
			const blobs = new Map<string, Buffer>()
			await readBlobs(wanted, (oid, bytes) => blobs.set(oid, bytes))
			const result = new Map<string, Uint8Array>()
			for (const item of wanted) {
				const blob = blobs.get(item.oid)
				if (blob) result.set(item.path, blob)
			}
			return result
		},
		async digests(paths: readonly string[], maxBytes: number) {
			const result = new Map<string, AssetDigest>()
			for (const item of regularEntries(paths)) if (item.size > maxBytes) result.set(item.path, { size: item.size, digest: '' })
			const wanted = regularEntries(paths).filter(item => item.size <= maxBytes)
			// 這一次要用的先記在這裡：快取滿了也不會在同一次驗證裡被擠掉、重算。
			const found = new Map<string, AssetDigest>()
			for (const item of wanted) {
				const cached = digestCache.get(item.oid)
				if (cached) found.set(item.oid, cached)
			}
			await readBlobs(wanted.filter(item => !found.has(item.oid)), (oid, bytes) => {
				const value = Object.freeze({ size: bytes.length, digest: sha256Digest(bytes) })
				found.set(oid, value)
				rememberDigest(oid, value)
			})
			for (const item of wanted) {
				const value = found.get(item.oid)
				if (value) result.set(item.path, value)
			}
			return result
		},
	})
}

/**
 * `cat-file --batch` 的輸出：每個物件是 `<oid> <type> <size>\n<內容>\n`。物件不存在（`<oid> missing`）或輸出被截斷時丟出
 * {@link SnapshotReadError}：那是 repo 壞掉或讀到一半失敗，不能當成某個檔案讀不懂。
 */
function parseBatch(output: Buffer, each: (oid: string, bytes: Buffer) => void): void {
	let offset = 0
	while (offset < output.length) {
		const newline = output.indexOf(0x0A, offset)
		if (newline < 0) throw new SnapshotReadError('The object listing from git is cut short.')
		const header = output.subarray(offset, newline).toString('utf8').split(' ')
		offset = newline + 1
		if (header.length !== 3) throw new SnapshotReadError(`git could not read the object ${header[0] ?? ''} (${header.slice(1).join(' ')}).`)
		const size = Number(header[2])
		if (!Number.isSafeInteger(size) || offset + size > output.length) throw new SnapshotReadError('The object listing from git is cut short.')
		each(header[0]!, Buffer.from(output.subarray(offset, offset + size)))
		offset += size + 1
	}
}
