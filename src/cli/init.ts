import { lstat, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'

import { builtInAccessPresetsFile } from '../domain/access-presets/schema'
import { checkGitWorkTree, gitRequiredMessage, type GitWorkTreeCheck } from '../persistence/git'
import { resourceJsonBytes } from '../persistence/file-native'
import { DEFAULT_WORKSPACE_DIRECTORY, WORKSPACE_LAYOUT } from '../persistence/paths'
import { CURRENT_WORKSPACE_SCHEMA_VERSION, WORKSPACE_GITIGNORE_RULES } from '../product/workspace-schema'
import { isSameOrInside, realFuturePath, resolveSpecdeskHome } from '../server/access/store'
import { writeStderrLine, writeStdoutLine } from './output'

export type InitCommandOptions = Readonly<{
	/** `--workspace <dir>` as given; omitted, the default location is used. */
	workspace?: string
	cwd?: string
	stdout?: (line: string) => void
	stderr?: (line: string) => void
	/** Test seam: whether a directory is inside a Git work tree (`checkGitWorkTree`, which runs `git`). */
	git?: (path: string) => GitWorkTreeCheck
	/** The environment that names `SPECDESK_HOME`; `process.env` by default. */
	env?: Readonly<Record<string, string | undefined>>
}>

/**
 * `specdesk init [--workspace <dir>]` (Clauses 01a1144e-55a3-74c4-8bf8-3205e968e275 and
 * 01a1144e-55be-785d-b494-7f7da834572a): creates a minimal current-schema Workspace in `<dir>`, by
 * default `<git toplevel>/.specdesk/`. Git is required (Clause 01a1ece9-97ec-736f-99a3-80b76efc800b): a
 * directory outside a Git work tree, `git` that cannot be run to tell, and a default location with no
 * work tree to take the top level of, are refused with `workspace.git_required` and status 2 before
 * anything is written, so no `<cwd>/.specdesk/` is created. A directory that does not exist yet is checked in
 * its nearest existing ancestor. `<dir>`
 * holds the manifest directly. It writes `workspace.json` (a `defaultLocale`, empty viewport and
 * theme registries), an `access-presets.json` holding the built-in Access presets (Clause
 * 01a11c09-a930-7e31-bb0a-9e2bee79490c) and a `.gitignore` listing the runtime files; an existing
 * `.gitignore` keeps its lines and gains only the missing rules. Product Kit 檔案和預設 Locale 檔案
 * 隨後續階段的程式碼移出版控（D188），不再建立。JSON 檔案和儲存引擎寫的一樣是 pretty-printed、key 排序
 * （D59）；交易日誌和鎖不在 Workspace 裡（D115），`.gitignore` 只列 server hold。 The manifest is written last, so an interrupted run never
 * leaves a directory that looks initialized.
 *
 * It refuses, changing nothing, a directory whose manifest already exists, including the parent of a
 * Workspace root whose manifest is in `.specdesk/`, and a directory that is `SPECDESK_HOME`, lies inside it
 * or contains it, by real path (Clause 01a1144e-5649-7ba2-bb90-ad49658f0400, owner ruling 2 of
 * https://github.com/DevilTea/uiux/discussions/139#discussioncomment-18870730). Every check runs
 * before the first write. Returns 0 on success, 2 when refused.
 */
export async function runInitCommand(options: InitCommandOptions = {}): Promise<number> {
	const out = options.stdout ?? writeStdoutLine
	const err = options.stderr ?? writeStderrLine
	const cwd = resolve(options.cwd ?? process.cwd())
	const probe = options.git ?? checkGitWorkTree
	let root: string
	if (options.workspace === undefined) {
		const found = probe(cwd)
		if (!found.ok) {
			err(`specdesk: ${gitRequiredMessage(found.message)}`)
			return 2
		}
		root = join(found.toplevel, DEFAULT_WORKSPACE_DIRECTORY)
	}
	else {
		root = resolve(cwd, options.workspace)
		const found = probe(root)
		if (!found.ok) {
			err(`specdesk: ${gitRequiredMessage(found.message)}`)
			return 2
		}
	}

	const home = resolveSpecdeskHome(options.env ?? process.env)
	const realRoot = realFuturePath(root)
	const realHome = realFuturePath(home)
	if (isSameOrInside(realHome, realRoot) || isSameOrInside(realRoot, realHome)) {
		err(`specdesk: the Workspace directory ${root} overlaps SPECDESK_HOME (${home}), which holds host-local rosters and history. Choose another directory with --workspace <dir>, or set SPECDESK_HOME to a directory outside it.`)
		return 2
	}

	let rootExists: boolean
	try {
		if (!(await stat(root)).isDirectory()) {
			err(`specdesk: Workspace root is not a directory: ${root}`)
			return 2
		}
		rootExists = true
	}
	catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code
		if (code === 'ENOTDIR') {
			err(`specdesk: Workspace root is not a directory: ${root}`)
			return 2
		}
		if (code !== 'ENOENT') throw error
		rootExists = false
	}

	const accessPresetsPath = join(root, WORKSPACE_LAYOUT.accessPresetsPath)
	const gitignorePath = join(root, '.gitignore')
	const defaultLocale = 'en-US'
	if (rootExists) {
		for (const manifest of [WORKSPACE_LAYOUT.manifestPath, `${DEFAULT_WORKSPACE_DIRECTORY}/${WORKSPACE_LAYOUT.manifestPath}`]) {
			const path = join(root, ...manifest.split('/'))
			if (await exists(path)) {
				err(`specdesk: Workspace is already initialized: ${path}`)
				return 2
			}
		}
		if (await exists(accessPresetsPath)) {
			err(`specdesk: ${root} already holds ${WORKSPACE_LAYOUT.accessPresetsPath}; remove it or choose another directory.`)
			return 2
		}
		if (await exists(gitignorePath) && !(await lstat(gitignorePath)).isFile()) {
			err(`specdesk: ${gitignorePath} is not a regular file; remove it or choose another directory.`)
			return 2
		}
	}
	else {
		// A symbolic link whose target is missing: its target is not checked against SPECDESK_HOME above,
		// and mkdir cannot create through it.
		if ((await lstat(root).catch(() => undefined))?.isSymbolicLink()) {
			err(`specdesk: Workspace root is a symbolic link whose target does not exist: ${root}. Pass --workspace <dir> naming a real directory.`)
			return 2
		}
		try { await mkdir(root, { recursive: true }) }
		catch (error) {
			err(`specdesk: cannot create the Workspace directory ${root}: ${error instanceof Error ? error.message : String(error)}`)
			return 2
		}
	}

	const manifest = {
		schemaVersion: CURRENT_WORKSPACE_SCHEMA_VERSION,
		i18n: { defaultLocale },
		viewports: {},
		themes: {},
	}
	await writeFile(accessPresetsPath, json(builtInAccessPresetsFile()), { flag: 'wx' })
	await writeGitignore(gitignorePath)
	try {
		await writeFile(join(root, WORKSPACE_LAYOUT.manifestPath), json(manifest), { flag: 'wx' })
	}
	catch (error) {
		if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') throw error
		err(`specdesk: Workspace is already initialized: ${join(root, WORKSPACE_LAYOUT.manifestPath)}`)
		return 2
	}

	out(`Initialized specdesk Workspace at ${root}`)
	out(basename(root) === DEFAULT_WORKSPACE_DIRECTORY
		? `  Start it with: specdesk dev (from ${resolve(root, '..')} or below), or specdesk dev --workspace ${root}`
		: `  Start it with: specdesk dev --workspace ${root}`)
	return 0
}

/** Writes the rules into a new `.gitignore`, or appends the missing ones to an existing file. */
async function writeGitignore(path: string): Promise<void> {
	let existing: string | undefined
	try {
		const entry = await lstat(path)
		if (!entry.isFile()) throw new Error(`${path} is not a regular file.`)
		existing = await readFile(path, 'utf8')
	}
	catch (error) {
		if ((error as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') throw error
	}
	if (existing === undefined) {
		await writeFile(path, `${WORKSPACE_GITIGNORE_RULES.join('\n')}\n`, { encoding: 'utf8', flag: 'wx' })
		return
	}
	const present = new Set(existing.split(/\r?\n/u).map(line => line.trim()))
	const missing = WORKSPACE_GITIGNORE_RULES.filter(rule => !present.has(rule))
	if (missing.length === 0) return
	const separator = existing === '' || existing.endsWith('\n') ? '' : '\n'
	await writeFile(path, `${existing}${separator}${missing.join('\n')}\n`, 'utf8')
}

async function exists(path: string): Promise<boolean> {
	try {
		await lstat(path)
		return true
	}
	catch (error) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code
		if (code === 'ENOENT' || code === 'ENOTDIR') return false
		throw error
	}
}

/** 和儲存引擎寫入的位元組相同：pretty-printed、key 排序（D59）。 */
function json(value: unknown): Buffer {
	return resourceJsonBytes(value)
}
