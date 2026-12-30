import { randomBytes } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * 變更集重建（`change-sets.ts` 的 `rebuildOne`，23 §6）換上結果時，進行中的紀錄：`projects/<專案>/rebuilding/<變更集>.json`。換上要搬目錄、建 worktree、
 * 寫資料庫和改 ref，程序可能死在任何兩步之間；下次重建照這份紀錄分辨原位的 worktree 是留下來的，還是自己建的。做完就刪掉。
 * 同一個目錄也放要丟掉的 worktree（`<變更集>.discard-…`，和重建的 head 完全相同的才丟），刪到一半中斷時下次接著刪。
 */

/** 一個 ref 的條件更新：`expected` 是 null 時必須還不存在，`commit` 是 null 時刪掉。 */
export type RefUpdate = Readonly<{ ref: string; commit: string | null; expected: string | null }>

export type RebuildJournal = Readonly<{
	/** 這次重建的代號，也記進操作紀錄：有就是資料庫已經記好。 */
	rebuildId: string
	/** 重建的 head。 */
	head: string
	/** 舊的 worktree 要搬去（或已經搬到）的位置（專案資料目錄裡的相對路徑）；沒有舊的時是 null。 */
	salvage: string | null
	/** 舊的 worktree 已經搬到 `salvage`：之後原位的是重建自己建的。0.2.3 和更早的版本寫的紀錄沒有這一項，分不出搬了沒有。 */
	moved?: boolean
	/** 最後要做的 ref 更新。 */
	updates: readonly RefUpdate[]
	/** 之前中斷時留下過分不出來的東西：重建完要標丟失（D208）。 */
	unsure: boolean
}>

const DIRECTORY = 'rebuilding'
const pathOf = (root: string, id: string): string => join(root, DIRECTORY, `${id}.json`)

const missing = <T>(fallback: T) => (error: NodeJS.ErrnoException): T => {
	if (error.code === 'ENOENT') return fallback
	throw error
}

/** 先寫到旁邊、落到磁碟，再換上去：不會留下寫到一半的紀錄。 */
export async function writeRebuildJournal(root: string, id: string, journal: RebuildJournal): Promise<void> {
	await mkdir(join(root, DIRECTORY), { recursive: true })
	const temporary = join(root, DIRECTORY, `${id}.discard-${randomBytes(6).toString('hex')}`)
	const file = await open(temporary, 'wx')
	try {
		await file.writeFile(`${JSON.stringify(journal, null, '\t')}\n`)
		await file.sync()
	}
	finally {
		await file.close()
	}
	await rename(temporary, pathOf(root, id))
}

function isJournal(value: unknown): value is RebuildJournal {
	const journal = value as Partial<RebuildJournal> | null
	const text = (item: unknown, nullable: boolean) => typeof item === 'string' || (nullable && item === null)
	return typeof journal === 'object' && journal !== null && text(journal.rebuildId, false) && text(journal.head, false) && typeof journal.unsure === 'boolean'
		&& (journal.moved === undefined || typeof journal.moved === 'boolean')
		&& (journal.salvage === null || (typeof journal.salvage === 'string' && /^salvage\/(?!\.{1,2}$)[^/\\]+$/u.test(journal.salvage)))
		&& Array.isArray(journal.updates) && journal.updates.every(update => text(update?.ref, false) && text(update.commit, true) && text(update.expected, true))
}

/** 沒有進行中的重建時是 undefined；紀錄在、內容卻讀不懂時是 `unreadable`。 */
export async function readRebuildJournal(root: string, id: string): Promise<RebuildJournal | 'unreadable' | undefined> {
	const text = await readFile(pathOf(root, id), 'utf8').catch(missing(undefined))
	if (text === undefined) return undefined
	try {
		const value: unknown = JSON.parse(text)
		return isJournal(value) ? value : 'unreadable'
	}
	catch {
		return 'unreadable'
	}
}

export async function clearRebuildJournal(root: string, id: string): Promise<void> {
	await rm(pathOf(root, id), { force: true })
}

/** 有進行中紀錄的變更集。 */
export async function rebuildsInProgress(root: string): Promise<ReadonlySet<string>> {
	const names = await readdir(join(root, DIRECTORY)).catch(missing<string[]>([]))
	return new Set(names.filter(name => name.endsWith('.json')).map(name => name.slice(0, -'.json'.length)))
}

/** 要丟掉的 worktree 先搬去的位置。 */
export async function discardPath(root: string, id: string): Promise<string> {
	await mkdir(join(root, DIRECTORY), { recursive: true })
	return join(root, DIRECTORY, `${id}.discard-${randomBytes(6).toString('hex')}`)
}

/** 刪掉這個變更集要丟掉的東西，包括上次刪到一半的。 */
export async function clearDiscarded(root: string, id: string): Promise<void> {
	const names = await readdir(join(root, DIRECTORY)).catch(missing<string[]>([]))
	for (const name of names) if (name.startsWith(`${id}.discard-`)) await rm(join(root, DIRECTORY, name), { recursive: true, force: true, maxRetries: 3 })
}
