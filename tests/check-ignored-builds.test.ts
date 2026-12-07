import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { evaluate, findBuildPackages, parseIgnoredBuilds, readList } from '../scripts/check-ignored-builds.mjs'

// 相依套件 install script 的審查清單檢查（scripts/check-ignored-builds.mjs，D319）。sharedWorkspaceLockfile: false 下
// pnpm 不理會 strictDepBuilds，所以由這個檢查擋下：有 script 卻不在 pnpm-workspace.yaml 的 ignoredBuiltDependencies
// 裡的套件、清單裡已經沒有專案用到的項目，都要讓檢查失敗；pnpm 版本和 packageManager 不同時也失敗。

const ROOT = join(import.meta.dirname, '..')
const SCRIPT = join(ROOT, 'scripts', 'check-ignored-builds.mjs')
const temporary: string[] = []

afterAll(() => {
	for (const directory of temporary) rmSync(directory, { recursive: true, force: true })
})

function run(...args: string[]) {
	return spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8' })
}

const PNPM_OUTPUT = `Automatically ignored builds during installation:
  esbuild
  vue-demi
hint: To allow the execution of build scripts for a package, add its name to "pnpm.onlyBuiltDependencies" in your "package.json", then run "pnpm rebuild".
hint: If you don't want to build a package, add it to the "pnpm.ignoredBuiltDependencies" list.
`

const base = { pnpmVersion: '10.34.4', expectedPnpmVersion: '10.34.4' }

describe('parseIgnoredBuilds', () => {
	it('reads the package names that pnpm reports', () => {
		expect(parseIgnoredBuilds(PNPM_OUTPUT)).toEqual(['esbuild', 'vue-demi'])
	})

	it('reads "None" as no packages', () => {
		expect(parseIgnoredBuilds('Automatically ignored builds during installation:\n  None\n')).toEqual([])
	})

	it('rejects output it does not recognize instead of treating it as empty', () => {
		expect(() => parseIgnoredBuilds('')).toThrow(/unrecognized/u)
		expect(() => parseIgnoredBuilds('Ignored builds:\n  esbuild\n')).toThrow(/unrecognized/u)
	})
})

describe('evaluate', () => {
	it('passes when every package with install scripts is listed and every listed package is still needed', () => {
		const result = evaluate({ ...base, list: ['esbuild', 'vue-demi'], projects: [
			{ directory: '.', ignored: [], buildPackages: new Set(['esbuild', 'vue-demi']) },
			{ directory: 'packages', ignored: [], buildPackages: new Set(['esbuild']) },
			{ directory: 'packages/bedrock', ignored: [], buildPackages: new Set() },
		] })
		expect(result).toEqual({ ok: true, errors: [] })
	})

	it('fails when pnpm reports a package that is not in the list', () => {
		const result = evaluate({ ...base, list: ['esbuild'], projects: [
			{ directory: 'packages', ignored: ['new-native'], buildPackages: new Set(['esbuild']) },
		] })
		expect(result.ok).toBe(false)
		expect(result.errors).toEqual([expect.stringMatching(/^packages: new-native has install scripts but is not in ignoredBuiltDependencies; review/u)])
	})

	it('fails when the scan finds a package with install scripts that is not in the list, even if pnpm reports nothing', () => {
		const result = evaluate({ ...base, list: ['esbuild'], projects: [
			{ directory: '.', ignored: [], buildPackages: new Set(['esbuild', 'vue-demi']) },
		] })
		expect(result.errors).toEqual([expect.stringContaining('vue-demi has install scripts but is not in ignoredBuiltDependencies')])
	})

	it('fails when the list has an entry that no project needs any more', () => {
		const result = evaluate({ ...base, list: ['esbuild', 'left-pad'], projects: [
			{ directory: '.', ignored: [], buildPackages: new Set(['esbuild']) },
		] })
		expect(result.errors).toEqual([expect.stringContaining('lists left-pad, but no workspace project installs it')])
	})

	it('fails when another pnpm version runs the check', () => {
		const result = evaluate({ list: [], projects: [], pnpmVersion: '11.25.0', expectedPnpmVersion: '10.34.4' })
		expect(result.errors).toEqual([expect.stringContaining('pnpm 11.25.0 is running, but package.json pins pnpm@10.34.4')])
	})
})

describe('findBuildPackages', () => {
	it('finds packages with lifecycle scripts or binding.gyp, including scoped ones, and skips symlinks', () => {
		const project = mkdtempSync(join(tmpdir(), 'specdesk-ignored-builds-'))
		temporary.push(project)
		const add = (id: string, name: string, manifest: object, files: Record<string, string> = {}) => {
			const directory = join(project, 'node_modules', '.pnpm', id, 'node_modules', name)
			mkdirSync(directory, { recursive: true })
			writeFileSync(join(directory, 'package.json'), JSON.stringify({ name, ...manifest }))
			for (const [file, content] of Object.entries(files)) writeFileSync(join(directory, file), content)
			return directory
		}
		add('post@1.0.0', 'post', { scripts: { postinstall: 'node x.js' } })
		add('pre@1.0.0', 'pre', { scripts: { preinstall: 'node x.js' } })
		add('@scope+inst@1.0.0', '@scope/inst', { scripts: { install: 'node x.js' } })
		add('gyp@1.0.0', 'gyp', {}, { 'binding.gyp': '{}' })
		add('plain@1.0.0', 'plain', { scripts: { build: 'tsc', test: 'vitest' } })
		const target = add('linked@1.0.0', 'linked', { scripts: { postinstall: 'node x.js' } })
		// .pnpm/<id>/node_modules 裡指向其他套件的 symlink 不算這個 id 的套件；被指向的套件在自己的 id 底下會被找到。
		symlinkSync(target, join(project, 'node_modules', '.pnpm', 'plain@1.0.0', 'node_modules', 'alias'))
		expect([...findBuildPackages(project)].sort()).toEqual(['@scope/inst', 'gyp', 'linked', 'post', 'pre'])
	})

	it('returns nothing for a project without node_modules', () => {
		const project = mkdtempSync(join(tmpdir(), 'specdesk-ignored-builds-'))
		temporary.push(project)
		expect(findBuildPackages(project).size).toBe(0)
	})
})

// 每次執行會呼叫 pnpm 好幾次（config、ls、每個專案的 ignored-builds、--version），整套測試平行跑時一次要好幾秒。
const CLI_TIMEOUT = 60_000

describe('check-ignored-builds on this repository', () => {
	it('passes with the reviewed list in pnpm-workspace.yaml', () => {
		expect(readList()).toEqual(['esbuild', 'vue-demi'])
		const result = run()
		expect(result.stderr).toBe('')
		expect(result.status).toBe(0)
		expect(result.stdout).toContain('Every dependency with install scripts is reviewed')
	}, CLI_TIMEOUT)

	it('blocks an installed package with install scripts that the list leaves out, and an entry nobody needs', () => {
		const result = run('--ignored', 'esbuild,left-pad')
		expect(result.status).toBe(1)
		expect(result.stderr).toContain('.: vue-demi has install scripts but is not in ignoredBuiltDependencies')
		expect(result.stderr).toContain('lists left-pad, but no workspace project installs it')
	}, CLI_TIMEOUT)
})
