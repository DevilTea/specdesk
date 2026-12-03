import { createHash } from 'node:crypto'

import { PersistenceError } from '../../persistence/errors'
import type { FileNativePersistence } from '../../persistence/file-native'
import type { GitSession } from '../git/isolated-git'

/**
 * 衍生索引讀的 Workspace（P1-04）：一個時間點的 Workspace 檔案，來源可以是變更集的 worktree（儲存引擎，{@link engineSnapshot}），
 * 也可以是某個 commit 的 Git 物件（{@link gitTreeSnapshot}，merge 前的驗證讀 merge 結果和目標分支）。兩種來源交給索引的是同樣的
 * 位元組，所以同樣的內容建出同樣的索引（測試比對）。
 *
 * 路徑一律是 Workspace 裡的相對路徑（`semantic/features/<id>.json`、`assets/<id>/content`）。
 */
export type SnapshotEntry = Readonly<{
	path: string
	/** 一般檔案。符號連結、submodule 這類不是一般檔案的項目照樣列出，讀不到內容，索引把它們標成讀不懂。 */
	regular: boolean
}>

export type WorkspaceSnapshot = Readonly<{
	/** `directory` 底下（包括子資料夾）的所有項目，依路徑的 code unit 排序；資料夾不存在時是空的。 */
	list(directory: string): Promise<readonly SnapshotEntry[]>
	/** 一組一般檔案的位元組；讀不到的（不存在、太大、路徑不安全）不在結果裡。 */
	read(paths: readonly string[]): Promise<ReadonlyMap<string, Uint8Array>>
	/** 一個一般檔案的大小和 `sha256:<hex>`（Asset 的內容，20 §8）；讀不到時是 `undefined`。 */
	digest(path: string): Promise<Readonly<{ size: number; digest: string }> | undefined>
	/**
	 * 內容的識別：同一個識別一定是同樣的內容（Git 的 Workspace tree OID），索引可以照它快取；worktree 會變，沒有識別。
	 */
	identity?: string
}>

function compareCodeUnits(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0
}

function sha256(bytes: Uint8Array): string {
	return `sha256:${createHash('sha256').update(bytes).digest('hex')}`
}

/**
 * 儲存引擎（變更集的 worktree）上的 Workspace。**呼叫端持有引擎的鎖**（例如 `withReadLock` 裡），所有讀取都用 `*Unlocked`：
 * 一次建索引的讀取在同一把鎖裡，不會看到寫到一半的批次。符號連結照引擎的規則讀不到（`assertSafePath`）。
 */
export function engineSnapshot(engine: FileNativePersistence): WorkspaceSnapshot {
	async function walk(directory: string, into: SnapshotEntry[]): Promise<void> {
		let entries: Awaited<ReturnType<FileNativePersistence['listDirectoryUnlocked']>>
		try { entries = await engine.listDirectoryUnlocked(directory) }
		catch (error) {
			// 資料夾本身是符號連結：引擎不讀它底下的東西，當成一個讀不到的項目。
			if (error instanceof PersistenceError) {
				into.push({ path: directory, regular: false })
				return
			}
			throw error
		}
		for (const entry of entries ?? []) {
			const path = `${directory}/${entry.name}`
			if (entry.isDirectory()) await walk(path, into)
			else into.push({ path, regular: entry.isFile() })
		}
	}
	async function readOne(path: string): Promise<Buffer | undefined> {
		try { return await engine.readOptionalBytesUnlocked(path) }
		catch (error) {
			if (error instanceof PersistenceError) return undefined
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
		async digest(path: string) {
			const bytes = await readOne(path)
			return bytes && { size: bytes.length, digest: sha256(bytes) }
		},
	})
}

/** 一次 `cat-file --batch` 最多讀幾個位元組（session 的輸出上限是 64 MiB）。 */
const GIT_BATCH_BYTES = 32 * 1024 * 1024
/** 單一檔案超過這個大小時不讀（當成讀不到）：一個語意節點或 Asset 不會這麼大（Asset 的上限遠小於它，D249）。 */
const GIT_MAX_OBJECT_BYTES = 48 * 1024 * 1024

/**
 * Asset 內容的 digest，依 blob OID 快取（同一個 OID 一定是同樣的位元組，所以永遠有效）：merge 前的驗證每次都要檢查所有 Asset
 * 的內容（20 §8），只有新的內容才要讀和算。只放在記憶體，數量有上限（最舊的先丟掉）。
 */
const digestCache = new Map<string, Readonly<{ size: number; digest: string }>>()
const DIGEST_CACHE_LIMIT = 4096

function rememberDigest(oid: string, value: Readonly<{ size: number; digest: string }>): void {
	digestCache.delete(oid)
	digestCache.set(oid, value)
	while (digestCache.size > DIGEST_CACHE_LIMIT) digestCache.delete(digestCache.keys().next().value!)
}

/** 測試用：清掉 Asset digest 的快取（重建的結果要和快取的相同）。 */
export function clearSnapshotDigestCache(): void {
	digestCache.clear()
}

type TreeEntry = Readonly<{ mode: string; type: string; oid: string; size: number }>

/** Git 讀不到這個 commit 或它的 tree（例如 commit 不存在）。 */
export class SnapshotReadError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'SnapshotReadError'
	}
}

/**
 * 某個 commit 的 Workspace（`workspacePath` 底下），從 Git 物件讀，不碰任何 worktree。建立時列出整個 Workspace 的 tree
 * （`ls-tree -r`），讀內容時用 `cat-file --batch` 一次讀一批。`identity` 是 Workspace 資料夾的 tree OID（沒有 Workspace 時是
 * 空的 tree）。`session` 和 `cwd` 選 repo（呼叫端持有 repo 的鎖）。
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
	const resolved = await session.run(['rev-parse', '--verify', '--quiet', `${input.commit}:${input.workspacePath}`], { cwd })
	const identity = resolved.ok ? resolved.stdout.trim() : 'empty'
	const isRegular = (entry: TreeEntry) => (entry.mode === '100644' || entry.mode === '100755') && entry.type === 'blob'
	const sorted = [...tree.keys()].sort(compareCodeUnits)

	/** 讀一組 blob（OID → 位元組）；分批，每批的大小不超過 {@link GIT_BATCH_BYTES}。 */
	async function readBlobs(oids: readonly Readonly<{ oid: string; size: number }>[]): Promise<Map<string, Buffer>> {
		const result = new Map<string, Buffer>()
		const unique = [...new Map(oids.filter(item => item.size <= GIT_MAX_OBJECT_BYTES).map(item => [item.oid, item])).values()]
		let batch: string[] = []
		let bytes = 0
		const flush = async () => {
			if (batch.length === 0) return
			const run = await session.run(['cat-file', '--batch'], { cwd, input: `${batch.join('\n')}\n`, binary: true })
			if (!run.ok || !run.stdoutBytes) throw new SnapshotReadError(`The objects of ${input.commit} could not be read.`)
			parseBatch(run.stdoutBytes, result)
			batch = []
			bytes = 0
		}
		for (const item of unique) {
			if (bytes + item.size > GIT_BATCH_BYTES) await flush()
			batch.push(item.oid)
			bytes += item.size + 64
		}
		await flush()
		return result
	}

	return Object.freeze({
		identity,
		async list(directory: string) {
			const within = `${directory}/`
			return sorted.filter(path => path.startsWith(within)).map(path => ({ path, regular: isRegular(tree.get(path)!) }))
		},
		async read(paths: readonly string[]) {
			const wanted = paths.flatMap((path) => {
				const entry = tree.get(path)
				return entry && isRegular(entry) ? [{ path, oid: entry.oid, size: entry.size }] : []
			})
			const blobs = await readBlobs(wanted)
			const result = new Map<string, Uint8Array>()
			for (const item of wanted) {
				const blob = blobs.get(item.oid)
				if (blob) result.set(item.path, blob)
			}
			return result
		},
		async digest(path: string) {
			const entry = tree.get(path)
			if (!entry || !isRegular(entry)) return undefined
			const cached = digestCache.get(entry.oid)
			if (cached) return cached
			const blob = (await readBlobs([{ oid: entry.oid, size: entry.size }])).get(entry.oid)
			if (!blob) return undefined
			const value = Object.freeze({ size: blob.length, digest: sha256(blob) })
			rememberDigest(entry.oid, value)
			return value
		},
	})
}

/** `cat-file --batch` 的輸出：每個物件是 `<oid> <type> <size>\n<內容>\n`；不存在的是 `<oid> missing\n`。 */
function parseBatch(output: Buffer, into: Map<string, Buffer>): void {
	let offset = 0
	while (offset < output.length) {
		const newline = output.indexOf(0x0A, offset)
		if (newline < 0) break
		const header = output.subarray(offset, newline).toString('utf8').split(' ')
		offset = newline + 1
		if (header.length !== 3) continue
		const size = Number(header[2])
		if (!Number.isSafeInteger(size) || offset + size > output.length) throw new SnapshotReadError('The object listing from git is cut short.')
		into.set(header[0]!, Buffer.from(output.subarray(offset, offset + size)))
		offset += size + 1
	}
}
