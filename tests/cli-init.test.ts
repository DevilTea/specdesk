import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

import { runInitCommand } from '../src/cli/init'
import { builtInAccessPresetsFile } from '../src/domain/access-presets/schema'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { checkWorkspaceSelection } from '../src/persistence/workspace-selection'
import { WORKSPACE_LAYOUT } from '../src/persistence/paths'
import { CURRENT_WORKSPACE_SCHEMA_VERSION, PRODUCT_WORKSPACE_SCHEMA_POLICY, WORKSPACE_GITIGNORE_RULES } from '../src/product/workspace-schema'
import { insideGitWorkTree } from './support/git'
import { HEAVY_SERVER_SUITE_TIMEOUT_MS } from './support/timeouts'
import { openTestPersistence } from './support/workspace-layout'

/**
 * `specdesk init` (Clauses 01a1144e-55a3-74c4-8bf8-3205e968e275 and 01a1144e-55be-785d-b494-7f7da834572a):
 * the default location inside and outside a Git repository, the files written, and the refusals.
 */
const CLI = join(fileURLToPath(new URL('..', import.meta.url)), 'bin', 'specdesk.mjs')
const roots: string[] = []

afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function makeDirectory(): Promise<string> {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'specdesk-init-')))
	roots.push(root)
	return root
}

function capture() {
	const stdout: string[] = []
	const stderr: string[] = []
	return { stdout, stderr, options: { stdout: (line: string) => stdout.push(line), stderr: (line: string) => stderr.push(line) } }
}

async function expectInitialized(root: string): Promise<void> {
	const manifest = { schemaVersion: 1, i18n: { defaultLocale: 'en-US' }, viewports: {}, themes: {} }
	expect(JSON.parse(await readFile(join(root, 'workspace.json'), 'utf8'))).toEqual(manifest)
	expect(JSON.parse(await readFile(join(root, 'access-presets.json'), 'utf8'))).toEqual(builtInAccessPresetsFile())
	// 和儲存引擎寫的位元組相同：pretty-printed、key 排序（D59）。
	expect(await readFile(join(root, 'workspace.json'))).toEqual(resourceJsonBytes(manifest))
	expect(await readFile(join(root, 'access-presets.json'))).toEqual(resourceJsonBytes(builtInAccessPresetsFile()))
	// Product Kit 檔案和預設 Locale 檔案隨後續階段的程式碼移出版控（D188），init 不再建立。
	expect((await readdir(root)).sort()).toEqual(['.gitignore', 'access-presets.json', 'workspace.json'])
	expect((await readFile(join(root, '.gitignore'), 'utf8')).split('\n').filter(Boolean)).toEqual([...WORKSPACE_GITIGNORE_RULES])
	expect(checkWorkspaceSelection(root, PRODUCT_WORKSPACE_SCHEMA_POLICY)).toEqual({ ok: true, layout: WORKSPACE_LAYOUT })
	const persistence = openTestPersistence(root)
	expect((await persistence.inspectWorkspace()).inspection).toMatchObject({ state: 'current', version: CURRENT_WORKSPACE_SCHEMA_VERSION })
}

describe('specdesk init', () => {
	it('creates a current-schema Workspace in <git toplevel>/.specdesk/ from anywhere in a Git repository', async () => {
		const repository = await makeDirectory()
		execFileSync('git', ['init', '-q', repository])
		const nested = join(repository, 'packages', 'app')
		await mkdir(nested, { recursive: true })
		const result = spawnSync(process.execPath, [CLI, 'init'], { cwd: nested, encoding: 'utf8' })
		expect(result.status, result.stderr).toBe(0)
		expect(result.stdout).toContain(`Initialized specdesk Workspace at ${join(repository, '.specdesk')}`)
		await expectInitialized(join(repository, '.specdesk'))
		expect(await readdir(nested)).toEqual([])
	}, HEAVY_SERVER_SUITE_TIMEOUT_MS)

	it('creates the Workspace in <git toplevel>/.specdesk/ and prints how to start it', async () => {
		const cwd = await makeDirectory()
		const run = capture()
		expect(await runInitCommand({ cwd, git: insideGitWorkTree(cwd), ...run.options })).toBe(0)
		await expectInitialized(join(cwd, '.specdesk'))
		expect(run.stdout.join('\n')).toContain('specdesk dev')
	})

	it('creates the Workspace in a custom --workspace directory, which holds the manifest directly', async () => {
		const cwd = await makeDirectory()
		const run = capture()
		expect(await runInitCommand({ cwd, workspace: 'nested/ws', git: insideGitWorkTree(cwd), ...run.options })).toBe(0)
		await expectInitialized(join(cwd, 'nested', 'ws'))
		expect(run.stdout.join('\n')).toContain(`specdesk dev --workspace ${join(cwd, 'nested', 'ws')}`)
	})

	it('refuses an initialized Workspace, of either layout, and changes nothing', async () => {
		const cwd = await makeDirectory()
		expect(await runInitCommand({ cwd, workspace: 'ws', ...capture().options })).toBe(0)
		const before = await readFile(join(cwd, 'ws', 'workspace.json'), 'utf8')
		const again = capture()
		expect(await runInitCommand({ cwd, workspace: 'ws', ...again.options })).toBe(2)
		expect(again.stderr.join('\n')).toContain('already initialized')
		expect(await readFile(join(cwd, 'ws', 'workspace.json'), 'utf8')).toBe(before)

		// An old-layout root keeps its manifest in .specdesk/: init never writes a second manifest beside it.
		const old = join(cwd, 'old')
		await mkdir(join(old, '.specdesk'), { recursive: true })
		await writeFile(join(old, '.specdesk', 'workspace.json'), '{"schemaVersion":4}\n')
		const legacy = capture()
		expect(await runInitCommand({ cwd, workspace: 'old', ...legacy.options })).toBe(2)
		expect(legacy.stderr.join('\n')).toContain('already initialized')
		expect(await readdir(old)).toEqual(['.specdesk'])

		// Nor the default location when it is an old-layout metadata directory.
		const repository = join(cwd, 'repo')
		await mkdir(join(repository, '.specdesk'), { recursive: true })
		await writeFile(join(repository, '.specdesk', 'workspace.json'), '{"schemaVersion":4}\n')
		expect(await runInitCommand({ cwd: repository, git: insideGitWorkTree(repository), ...capture().options })).toBe(2)
		expect(await readdir(join(repository, '.specdesk'))).toEqual(['workspace.json'])
	})

	it('keeps an existing .gitignore and appends only the missing rules', async () => {
		const cwd = await makeDirectory()
		const root = join(cwd, 'ws')
		await mkdir(root)
		await writeFile(join(root, '.gitignore'), `# mine\n${WORKSPACE_GITIGNORE_RULES[0]}`)
		expect(await runInitCommand({ cwd, workspace: 'ws', ...capture().options })).toBe(0)
		expect(await readFile(join(root, '.gitignore'), 'utf8')).toBe(`# mine\n${WORKSPACE_GITIGNORE_RULES.join('\n')}\n`)
	})

	it('refuses a .gitignore that is not a regular file before writing anything', async () => {
		const cwd = await makeDirectory()
		const root = join(cwd, 'ws')
		await mkdir(join(root, '.gitignore'), { recursive: true })
		const run = capture()
		expect(await runInitCommand({ cwd, workspace: 'ws', ...run.options })).toBe(2)
		expect(run.stderr.join('\n')).toContain('.gitignore is not a regular file')
		expect(await readdir(root)).toEqual(['.gitignore'])
	})

	// Owner ruling 2 of https://github.com/DevilTea/uiux/discussions/139#discussioncomment-18870730
	// (Clause 01a1144e-5649-7ba2-bb90-ad49658f0400).
	it('refuses a directory that is SPECDESK_HOME, lies inside it or contains it, and creates nothing', async () => {
		const cwd = await makeDirectory()
		const home = join(cwd, 'host', 'specdesk-home')
		await mkdir(home, { recursive: true })
		for (const [workspace, created] of [[home, home], [join(home, 'ws'), join(home, 'ws')], [join(cwd, 'host'), join(cwd, 'host')]] as const) {
			const run = capture()
			expect(await runInitCommand({ cwd, workspace, env: { SPECDESK_HOME: home }, ...run.options })).toBe(2)
			expect(run.stderr.join('\n')).toContain(`overlaps SPECDESK_HOME (${home})`)
			expect(run.stderr.join('\n')).toContain('--workspace <dir>, or set SPECDESK_HOME')
			expect(await readdir(created).catch(() => 'absent')).toEqual(created === join(home, 'ws') ? 'absent' : created === home ? [] : ['specdesk-home'])
		}

		// The default location: `specdesk init` in the home directory would create ~/.specdesk, the default SPECDESK_HOME.
		const user = join(cwd, 'user')
		await mkdir(user)
		const run = capture()
		expect(await runInitCommand({ cwd: user, git: insideGitWorkTree(user), env: { SPECDESK_HOME: join(user, '.specdesk') }, ...run.options })).toBe(2)
		expect(await readdir(user)).toEqual([])

		// A sibling of SPECDESK_HOME is fine.
		expect(await runInitCommand({ cwd, workspace: join(cwd, 'host', 'ws'), env: { SPECDESK_HOME: home }, ...capture().options })).toBe(0)
	})

	it('refuses a --workspace that is a dangling symbolic link, or lies below one, without a stack trace', async () => {
		const cwd = await makeDirectory()
		const home = join(cwd, 'specdesk-home')
		await mkdir(home)
		await symlink(join(home, 'missing'), join(cwd, 'link'))
		const run = capture()
		expect(await runInitCommand({ cwd, workspace: 'link', env: { SPECDESK_HOME: home }, ...run.options })).toBe(2)
		expect(run.stderr.join('\n')).toContain(`symbolic link whose target does not exist: ${join(cwd, 'link')}`)
		const below = capture()
		expect(await runInitCommand({ cwd, workspace: 'link/ws', env: { SPECDESK_HOME: home }, ...below.options })).toBe(2)
		expect(below.stderr.join('\n')).toContain(`cannot create the Workspace directory ${join(cwd, 'link', 'ws')}`)
		expect(await readdir(home)).toEqual([])
	})

	it('refuses a --workspace that is a file', async () => {
		const cwd = await makeDirectory()
		await writeFile(join(cwd, 'file'), '')
		const run = capture()
		expect(await runInitCommand({ cwd, workspace: 'file', ...run.options })).toBe(2)
		expect(run.stderr.join('\n')).toContain('not a directory')
	})
})
