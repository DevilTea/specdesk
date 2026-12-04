import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import type { Diagnostic } from '../../domain/validation'
import { ChangeSetGitError, WRITE_CONFIG } from '../git/change-sets'
import type { GitResult, GitSession } from '../git/isolated-git'
import type { CommitIdentity } from '../git/merge'
import { failureOf } from '../git/operations'
import { ARCHIVE_DIRECTORY, validateArchiveFile, type ArchiveFile } from './archive-format'

/**
 * 歸檔用到的 git 操作（P1-11；27 §4 第 5 點，22 §3「系統歸檔」那一欄，D74），在隔離的 git session 裡執行（`isolated-git.ts`）。這裡只
 * 組指令和解析輸出；流程、鎖和資料庫在 `src/server/projects/review-archive.ts`。
 *
 * commit 不寫進本機的分支：在暫時的 index 裡組出 tree（parent 的 tree 加上新的檔案），`commit-tree` 做出 commit 物件，由呼叫端一次
 * push 整串（和 P0-13 的 squash commit 一樣，沒有 push 成功的 commit 不會留在任何 ref 上）。
 */

function check(step: string, result: GitResult): string {
	if (!result.ok) throw new ChangeSetGitError(step, failureOf(result))
	return result.stdout
}

const temporaryName = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`

/**
 * 檔案寫成 blob（`hash-object -w`，不套用任何 filter），回傳照順序的 blob ID。`write: false` 時只算 ID、不寫進物件庫（還不確定要不要寫的
 * 內容，例如等著清掉的訊息，D297）。
 */
export async function writeArchiveBlobs(session: GitSession, cwd: string, files: readonly ArchiveFile[], options: Readonly<{ write?: boolean }> = {}): Promise<readonly string[]> {
	if (files.length === 0) return []
	const directory = join(session.directory, temporaryName('archive-blobs'))
	await mkdir(directory, { recursive: true, mode: 0o700 })
	const paths: string[] = []
	for (const [index, file] of files.entries()) {
		const path = join(directory, String(index))
		await writeFile(path, file.bytes)
		paths.push(path)
	}
	const ids = check('write the archive files', await session.run(['hash-object', ...(options.write === false ? [] : ['-w']), '--no-filters', '--stdin-paths'], { cwd, input: `${paths.join('\n')}\n` })).split('\n').map(line => line.trim()).filter(line => line !== '')
	if (ids.length !== files.length) throw new ChangeSetGitError('write the archive files', { ok: false, failure: 'other', detail: `hash-object returned ${ids.length} IDs for ${files.length} files` })
	return ids
}

export type TreeEntry = Readonly<{ mode: string; type: string; oid: string }>

/** `commit` 裡 `paths`（repo 裡的相對路徑，資料夾也可以）底下的檔案：路徑 → mode、種類、物件 ID。 */
export async function listTreeEntries(session: GitSession, cwd: string, commit: string, paths: readonly string[]): Promise<ReadonlyMap<string, TreeEntry>> {
	const found = new Map<string, TreeEntry>()
	for (let start = 0; start < paths.length; start += 200) {
		const listed = check('list the archive', await session.run(['ls-tree', '-r', '-z', '--full-tree', commit, '--', ...paths.slice(start, start + 200)], { cwd }))
		for (const entry of listed.split('\0')) {
			const tab = entry.indexOf('\t')
			if (tab < 0) continue
			const [mode, type, oid] = entry.slice(0, tab).split(' ')
			if (mode && type && oid) found.set(entry.slice(tab + 1), { mode, type, oid })
		}
	}
	return found
}

/**
 * 遠端歷史（`--remotes=origin` 走得到的每個 commit，包括合併）裡曾經出現在這些路徑上的 blob（D297）。判斷內容有沒有落地要看歷史，不只看
 * 分支最新的 commit：落地之後檔案可能又被改掉，舊的 blob 仍然被歷史引用。路徑是 repo 裡的相對路徑。
 */
export async function remoteHistoryBlobs(session: GitSession, cwd: string, paths: readonly string[]): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
	const found = new Map<string, Set<string>>()
	for (let start = 0; start < paths.length; start += 200) {
		const listed = check('read the archive history', await session.run(['log', '--remotes=origin', '--full-history', '-m', '--no-renames', '--format=', '--raw', '--no-abbrev', '-z', '--', ...paths.slice(start, start + 200)], { cwd }))
		const tokens = listed.split('\0')
		for (let index = 0; index < tokens.length; index++) {
			const meta = tokens[index]!.replace(/^\n+/u, '')
			if (!meta.startsWith(':')) continue
			const path = tokens[++index]
			if (!path) continue
			const [, , before, after] = meta.slice(1).split(' ')
			for (const oid of [before, after]) {
				if (!oid || /^0+$/u.test(oid)) continue
				const set = found.get(path) ?? new Set<string>()
				set.add(oid)
				found.set(path, set)
			}
		}
	}
	return found
}

/**
 * 一個歸檔 commit：tree 是 `parent` 的 tree 加上 `entries`（repo 裡的相對路徑和 blob ID，一般檔案），唯一的 parent 是 `parent`，author
 * 和 committer 是 `identity`。`message` 拿到 tree 和 parents，回傳完整的訊息（加上簽章，D216）。不移動任何 ref。
 */
export async function createArchiveCommit(session: GitSession, cwd: string, input: Readonly<{ parent: string; entries: readonly Readonly<{ path: string; oid: string }>[]; message: (tree: string, parents: readonly string[]) => string; identity: CommitIdentity }>): Promise<string> {
	const indexFile = join(session.directory, `${temporaryName('archive')}.index`)
	check('read the archive branch tree', await session.run(['read-tree', input.parent], { cwd, indexFile }))
	if (input.entries.length > 0)
		check('add the archive files', await session.run(['update-index', '--add', '--index-info'], { cwd, indexFile, input: input.entries.map(entry => `100644 ${entry.oid}\t${entry.path}`).join('\n').concat('\n') }))
	const tree = check('write the archive tree', await session.run(['write-tree'], { cwd, indexFile })).trim()
	const identity = ['-c', `user.name=${input.identity.name}`, '-c', `user.email=${input.identity.email}`]
	return check('create the archive commit', await session.run([...WRITE_CONFIG, ...identity, 'commit-tree', tree, '-p', input.parent, '-m', input.message(tree, [input.parent])], { cwd })).trim()
}

/**
 * 從 clone 的物件庫刪掉這些 loose 物件（D297：歸檔寫進去、之後內容被清掉的 blob）。只刪指名的物件，不做整個 clone 的 prune：別的流程只存在
 * 資料庫裡、還沒 push 的 commit（merge、分支合併、歸檔本身）不受影響。這些 blob 只出現在歸檔分支的 `reviews/` 底下，不會被其他東西引用；
 * 指向它們的、沒有落地的歸檔 tree 和 commit 留著也無害（重試一律從資料庫重新產生）。回傳每個物件的結果：`removed` 刪掉了、`missing` 本來
 * 就不在、`packed` 被打包了（刪不掉，呼叫端記 log、留著紀錄）。
 */
export async function removeLooseObjects(session: GitSession, cwd: string, oids: readonly string[]): Promise<ReadonlyMap<string, 'removed' | 'missing' | 'packed'>> {
	const result = new Map<string, 'removed' | 'missing' | 'packed'>()
	if (oids.length === 0) return result
	const objects = resolve(cwd, check('find the object store', await session.run(['rev-parse', '--git-path', 'objects'], { cwd })).trim())
	for (const oid of oids) {
		if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid)) continue
		try {
			await unlink(join(objects, oid.slice(0, 2), oid.slice(2)))
			result.set(oid, 'removed')
		}
		catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
			result.set(oid, (await session.run(['cat-file', '-e', oid], { cwd })).ok ? 'packed' : 'missing')
		}
	}
	return result
}

/** 好幾個 blob 的內容（`cat-file --batch`，照位元組讀）。讀不到的不在結果裡。 */
export async function readBlobs(session: GitSession, cwd: string, oids: readonly string[]): Promise<ReadonlyMap<string, Buffer>> {
	const found = new Map<string, Buffer>()
	for (let start = 0; start < oids.length; start += 500) {
		const chunk = oids.slice(start, start + 500)
		const result = await session.run(['cat-file', '--batch'], { cwd, input: `${chunk.join('\n')}\n`, binary: true })
		check('read the archive files', result)
		const bytes = result.ok ? result.stdoutBytes ?? Buffer.from(result.stdout, 'utf8') : Buffer.alloc(0)
		let position = 0
		for (const oid of chunk) {
			const newline = bytes.indexOf(0x0A, position)
			if (newline < 0) break
			const header = bytes.subarray(position, newline).toString('utf8')
			const match = /^([0-9a-f]+) blob (\d+)$/u.exec(header)
			if (!match) {
				// `<oid> missing` 或不是 blob：只有一行。
				position = newline + 1
				continue
			}
			const size = Number(match[2])
			if (match[1] === oid) found.set(oid, bytes.subarray(newline + 1, newline + 1 + size))
			position = newline + 1 + size + 1
		}
	}
	return found
}

/**
 * 歸檔 merge 前的強制檢查（27 §4 第 5 點、22 §3「系統歸檔」那一欄，D74），照 commit 實際的內容判斷（不照產生它的資料）：
 * - 唯一的 parent 是 `parent`；
 * - 只新增檔案（`A`），不修改、不刪除、不改 mode；新增的都是一般檔案（`100644`），都在 `<Workspace>/reviews/` 底下；
 * - 每個新增的檔案通過歸檔的 schema 驗證（`validateArchiveFile`）。
 * 任何一項不符合時回傳診斷（`review_archive.*`），呼叫端整串都不 merge，退回一般流程。
 */
export async function archiveCommitViolations(session: GitSession, cwd: string, input: Readonly<{ parent: string; commit: string; workspacePath: string }>): Promise<readonly Diagnostic[]> {
	const found: Diagnostic[] = []
	const parents = check('read the archive commit', await session.run(['rev-list', '--parents', '-n', '1', input.commit], { cwd })).trim().split(' ').slice(1)
	if (parents.length !== 1 || parents[0] !== input.parent) found.push({ code: 'review_archive.not_on_branch', path: '/', message: `The archive commit ${input.commit} does not sit directly on ${input.parent}.` })
	const raw = check('compare the archive commit', await session.run(['diff-tree', '-r', '-z', '--no-renames', '--no-commit-id', '--raw', input.parent, input.commit], { cwd }))
	const fields = raw.split('\0')
	const prefix = `${input.workspacePath}/${ARCHIVE_DIRECTORY}/`
	const added: { path: string; oid: string }[] = []
	for (let index = 0; index + 1 < fields.length; index += 2) {
		const meta = fields[index]!
		const path = fields[index + 1]!
		if (!meta.startsWith(':')) break
		const [, newMode, , newOid, status] = meta.slice(1).split(' ')
		if (status !== 'A') {
			found.push({ code: 'review_archive.modifies_existing', path: `/${path}`, message: `The archive changes an existing file (${status}): ${path}. An archive only adds files (D74).` })
			continue
		}
		if (!path.startsWith(prefix)) {
			found.push({ code: 'review_archive.outside_archive', path: `/${path}`, message: `The archive adds a file outside ${prefix}: ${path} (D74).` })
			continue
		}
		if (newMode !== '100644') {
			found.push({ code: 'review_archive.invalid_schema', path: `/${path}`, message: `The archive adds ${path} as mode ${newMode}, not a regular file.` })
			continue
		}
		added.push({ path, oid: newOid! })
	}
	const blobs = await readBlobs(session, cwd, added.map(item => item.oid))
	for (const item of added) {
		const bytes = blobs.get(item.oid)
		if (!bytes) {
			found.push({ code: 'review_archive.invalid_schema', path: `/${item.path}`, message: `The archive file ${item.path} cannot be read.` })
			continue
		}
		const checked = validateArchiveFile(item.path.slice(input.workspacePath.length + 1), bytes)
		if (!checked.ok) found.push(...checked.diagnostics)
	}
	return found
}

/**
 * 歸檔分支上 `<Workspace>/reviews` 的 tree ID（P1-11，27 §4 第 8 點）；沒有這個資料夾（或不是資料夾）時是 null。只跑一個 `ls-tree`，讀取時拿它
 * 當作快取的 key，歸檔分支沒變就不用再列一次。
 */
export async function archiveTreeOf(session: GitSession, cwd: string, input: Readonly<{ commit: string; workspacePath: string }>): Promise<string | null> {
	const path = `${input.workspacePath}/${ARCHIVE_DIRECTORY}`
	const listed = check('find the archive folder', await session.run(['ls-tree', '-z', '--full-tree', input.commit, '--', path], { cwd }))
	const entry = listed.split('\0').find(item => item.endsWith(`\t${path}`))
	const [, type, oid] = (entry?.split('\t')[0] ?? '').split(' ')
	return type === 'tree' && oid ? oid : null
}

/** `reviews` 的 tree 底下全部的一般檔案：相對於 `reviews/` 的路徑 → blob ID。 */
export async function listArchiveTree(session: GitSession, cwd: string, tree: string): Promise<ReadonlyMap<string, string>> {
	const files = new Map<string, string>()
	const listed = check('list the archive', await session.run(['ls-tree', '-r', '-z', tree], { cwd }))
	for (const entry of listed.split('\0')) {
		const tab = entry.indexOf('\t')
		if (tab < 0) continue
		const [mode, kind, oid] = entry.slice(0, tab).split(' ')
		if ((mode === '100644' || mode === '100755') && kind === 'blob' && oid) files.set(entry.slice(tab + 1), oid)
	}
	return files
}
