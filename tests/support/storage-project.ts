import { cp, mkdir, readdir, rm } from 'node:fs/promises'
import { join, relative } from 'node:path'

import { FileNativePersistence, type FileNativePersistenceOptions, type ResourceCollectionDefinition } from '../../src/persistence'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../../src/product/workspace-schema'
import { commitAll, git, initGit, makeDirectoryOutsideGit } from './git'
import { createCurrentWorkspace } from './workspace-layout'

/** 儲存引擎測試共用的集合。 */
export const NOTES: ResourceCollectionDefinition = { kind: 'note', directory: 'notes' }

export type StorageProject = Readonly<{
	base: string
	/** P0-08 會傳給引擎的專案資料目錄；clone 和 worktree 都在它底下（25 §1）。 */
	dataDirectory: string
	repo: string
	worktree(name: string): Promise<string>
	open(worktreeRoot: string, options?: Partial<FileNativePersistenceOptions>): FileNativePersistence
}>

/**
 * 一個專案：資料目錄底下有一份 clone（含初始化好的 Workspace，已 commit），可以再加 worktree。
 * 全部放在任何 Git work tree 外面的暫存目錄；`cleanup` 收集要在測試後刪掉的路徑。
 */
export async function makeStorageProject(cleanup: string[]): Promise<StorageProject> {
	const base = await makeDirectoryOutsideGit('specdesk-engine-')
	cleanup.push(base)
	const dataDirectory = join(base, 'data', 'projects', 'p1')
	const repo = join(dataDirectory, 'repo')
	await mkdir(repo, { recursive: true })
	initGit(repo)
	const open = (worktreeRoot: string, options: Partial<FileNativePersistenceOptions> = {}): FileNativePersistence => new FileNativePersistence({
		worktreeRoot,
		dataDirectory,
		schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY,
		collections: [NOTES],
		...options,
	})
	await createCurrentWorkspace(open(repo))
	commitAll(repo, 'init')
	return {
		base,
		dataDirectory,
		repo,
		async worktree(name) {
			const path = join(dataDirectory, 'worktrees', name)
			git(repo, 'worktree', 'add', '-q', '-b', `cs-${name}`, path)
			return path
		},
		open,
	}
}

export function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void
	const promise = new Promise<void>(done => resolve = done)
	return { promise, resolve }
}

/** 目錄底下所有檔案的相對路徑（排序），符號連結不跟隨。 */
export async function listFiles(directory: string): Promise<string[]> {
	const entries = await readdir(directory, { recursive: true, withFileTypes: true }).catch(() => [])
	return entries
		.filter(entry => !entry.isDirectory())
		.map(entry => relative(directory, join(entry.parentPath, entry.name)))
		.sort()
}

/**
 * 模擬崩潰的磁碟映像：`capture` 在中斷點把目錄複製一份（崩潰當下磁碟上的樣子），`restore` 把複本放回
 * 原位，之後用新的實例開啟就等於崩潰後重新啟動。
 */
export function crashImage(base: string, name: string) {
	const root = join(base, `crash-${name}`)
	const copies = new Map<string, string>()
	return {
		async capture(...directories: string[]): Promise<void> {
			for (const directory of directories) {
				const copy = join(root, String(copies.size))
				await cp(directory, copy, { recursive: true, verbatimSymlinks: true })
				copies.set(directory, copy)
			}
		},
		get captured(): boolean {
			return copies.size > 0
		},
		async restore(): Promise<void> {
			for (const [directory, copy] of copies) {
				await rm(directory, { recursive: true, force: true })
				await cp(copy, directory, { recursive: true, verbatimSymlinks: true })
			}
		},
	}
}
