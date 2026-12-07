import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { evaluate } from '../scripts/ci-gate.mjs'
import { classify, decide, DOCS_READ_BY_CODE, gitChangedPaths, isSkippable } from '../scripts/ci-scope.mjs'

// CI 的變動範圍判斷（scripts/ci-scope.mjs）和 gate（scripts/ci-gate.mjs）。規則：保守的白名單，只有確定和測試、建置無關
// 的路徑（根目錄的 Markdown、docs/ 底下但不是被程式讀取的目錄）能略過重的 job；packages/ 和其他任何路徑、判斷不了的
// 情況一律全跑；push 到 main 和手動執行永遠全跑。

const ROOT = join(import.meta.dirname, '..')

describe('CI scope', () => {
	it('skips the heavy jobs when only documentation changed', () => {
		expect(classify(['docs/rfc/decisions.md', 'docs/plan/phase-1.md', 'README.md', 'AGENTS.md'])).toMatchObject({ heavy: false })
		expect(classify(['docs/rfc/tools/check.mjs'])).toMatchObject({ heavy: false })
	})

	it('runs everything when packages/ changed, alone or with documentation', () => {
		expect(classify(['packages/bedrock/src/lifecycle/index.ts'])).toMatchObject({ heavy: true })
		expect(classify(['packages/bedrock/README.md'])).toMatchObject({ heavy: true })
		expect(classify(['packages/docs/release-cutover.md', 'docs/packages/README.md'])).toMatchObject({ heavy: true })
	})

	it('runs everything when documentation changed together with anything else', () => {
		expect(classify(['docs/rfc/decisions.md', 'src/platform/config.ts'])).toMatchObject({ heavy: true })
		expect(classify(['README.md', '.github/workflows/ci.yml'])).toMatchObject({ heavy: true })
		expect(classify(['README.md', 'tests/ci-scope.test.ts'])).toMatchObject({ heavy: true })
	})

	it('runs everything for unknown and unusual paths', () => {
		for (const path of ['app/pages/index.vue', 'server/api/health.get.ts', 'scripts/ci-scope.mjs', 'package.json', 'pnpm-lock.yaml', 'Dockerfile', '.dockerignore', 'deploy/compose.yaml', '.claude/skills/x/SKILL.md', 'new-top-level/file.txt', 'docs', 'README.MD', 'notes.markdown', 'app/README.md', 'tests/README.md', 'docsx/a.md'])
			expect(isSkippable(path), path).toBe(false)
		expect(classify(['something/new.txt'])).toMatchObject({ heavy: true })
	})

	it('runs everything when a documentation directory that code reads changed', () => {
		expect(isSkippable('docs/research/2026-12-02-spikes/spike-lifecycle/out/report.json')).toBe(false)
		expect(classify(['docs/research/2026-12-02-spikes/spike-rules/out/x.json'])).toMatchObject({ heavy: true })
	})

	it('runs everything when there are no changed paths', () => {
		expect(classify([])).toMatchObject({ heavy: true })
	})

	it('always runs everything on push and on a manual run without a comparison base', () => {
		const docsOnly = () => ['docs/rfc/decisions.md']
		expect(decide({ event: 'push', base: 'a', head: 'b' }, docsOnly)).toMatchObject({ heavy: true })
		expect(decide({ event: 'workflow_dispatch', base: undefined, head: 'HEAD' }, docsOnly)).toMatchObject({ heavy: true })
		expect(decide({ event: 'pull_request', base: undefined, head: 'HEAD' }, docsOnly)).toMatchObject({ heavy: true })
		expect(decide({ event: 'merge_group', base: 'a', head: 'b' }, docsOnly)).toMatchObject({ heavy: true })
		expect(decide({ event: 'pull_request', base: 'a', head: 'b' }, docsOnly)).toMatchObject({ heavy: false })
		expect(decide({ event: 'workflow_dispatch', base: 'a', head: 'b' }, docsOnly)).toMatchObject({ heavy: false })
	})

	it('runs everything when the changed paths cannot be listed', () => {
		expect(decide({ event: 'pull_request', base: 'a', head: 'b' }, () => { throw new Error('bad revision') })).toMatchObject({ heavy: true })
	})

	it('lists both sides of a rename, so moving code into docs/ still runs everything', () => {
		const repository = mkdtempSync(join(process.env.TMPDIR!, 'ci-scope-'))
		const git = (...args: string[]) => execFileSync('git', ['-C', repository, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' })
		try {
			git('init', '-q', '-b', 'main')
			mkdirSync(join(repository, 'src'))
			writeFileSync(join(repository, 'src', 'module.ts'), 'export const value = 1\n'.repeat(20))
			git('add', '-A')
			git('commit', '-q', '-m', 'base')
			mkdirSync(join(repository, 'docs'))
			git('mv', 'src/module.ts', 'docs/module.ts')
			git('commit', '-q', '-m', 'move')
			// git 自己會把這次的變更認成改名（git diff -M 只列出 docs/module.ts）。
			expect(git('diff', '-M', '--name-only', 'HEAD^1', 'HEAD').trim()).toBe('docs/module.ts')
			const paths = gitChangedPaths('HEAD^1', 'HEAD', repository)
			expect(paths).toEqual(['docs/module.ts', 'src/module.ts'])
			expect(classify(paths)).toMatchObject({ heavy: true })
		}
		finally {
			rmSync(repository, { recursive: true, force: true })
		}
	})

	it('reads the changed paths of this repository with git', () => {
		expect(gitChangedPaths('HEAD', 'HEAD')).toEqual([])
	})

	it('lists every docs/ directory that code reads, so changing it runs everything', () => {
		// 程式碼從 repository 的根目錄讀取 docs/ 的寫法是 join(import.meta.dirname, '..', 'docs', '<目錄>', ...) 或
		// join(ROOT, 'docs', '<目錄>')。這種寫法引用的目錄都要列在 DOCS_READ_BY_CODE。專案 clone 裡的 docs/spec 這類路徑
		// （join(clone, 'docs', 'spec')）不是 repository 的 docs/，不算。
		const sources = (directory: string): string[] => readdirSync(join(ROOT, directory), { withFileTypes: true }).flatMap((entry) => {
			const path = join(directory, entry.name)
			if (entry.isDirectory()) return ['node_modules', 'fixtures'].includes(entry.name) ? [] : sources(path)
			return /\.(?:[cm]?[jt]s|vue)$/u.test(entry.name) ? [path] : []
		})
		const referenced = new Set<string>()
		const fromRoot = /(?:['"]\.\.['"]|\b\w*(?:ROOT|Root|root|dirname))\s*,\s*['"]docs['"]\s*,\s*['"]([^'"/]+)['"]/gu
		for (const file of ['tests', 'src', 'server', 'app', 'bin', 'scripts'].flatMap(sources).filter(file => file !== join('tests', 'ci-scope.test.ts'))) {
			for (const match of readFileSync(join(ROOT, file), 'utf8').matchAll(fromRoot)) referenced.add(`docs/${match[1]}/`)
		}
		expect([...referenced]).toEqual(expect.arrayContaining(['docs/research/']))
		const uncovered = [...referenced].filter(prefix => isSkippable(`${prefix}x`))
		expect(uncovered, 'Add these directories to DOCS_READ_BY_CODE in scripts/ci-scope.mjs').toEqual([])
		expect(DOCS_READ_BY_CODE.every(prefix => prefix.startsWith('docs/') && prefix.endsWith('/'))).toBe(true)
	})
})

describe('CI gate', () => {
	const job = (result: string, outputs: Record<string, string> = {}) => ({ result, outputs })
	const heavyJobs = ['build', 'test', 'smoke', 'postgres', 'packages', 'packages-tooling', 'image']

	it('passes a full run where every job succeeded', () => {
		const needs = { scope: job('success', { heavy: 'true' }), static: job('success'), ...Object.fromEntries(heavyJobs.map(name => [name, job('success')])) }
		expect(evaluate(needs, ['scope', 'static'])).toEqual([])
	})

	it('passes a documentation-only run whose heavy jobs the scope skipped', () => {
		const needs = { scope: job('success', { heavy: 'false' }), static: job('success'), ...Object.fromEntries(heavyJobs.map(name => [name, job('skipped')])) }
		expect(evaluate(needs, ['scope', 'static'])).toEqual([])
	})

	it('fails when any job failed or was cancelled', () => {
		for (const result of ['failure', 'cancelled']) {
			const needs = { scope: job('success', { heavy: 'true' }), static: job('success'), ...Object.fromEntries(heavyJobs.map(name => [name, job(name === 'test' ? result : 'success')])) }
			expect(evaluate(needs, ['scope', 'static'])).toEqual([expect.stringContaining(`test: ${result}`)])
		}
		const lint = { scope: job('success', { heavy: 'false' }), static: job('failure'), ...Object.fromEntries(heavyJobs.map(name => [name, job('skipped')])) }
		expect(evaluate(lint, ['scope', 'static'])).toEqual([expect.stringContaining('static: failure')])
	})

	it('fails when a heavy job was skipped although the scope runs everything', () => {
		const needs = { scope: job('success', { heavy: 'true' }), static: job('success'), ...Object.fromEntries(heavyJobs.map(name => [name, job(name === 'image' ? 'skipped' : 'success')])) }
		expect(evaluate(needs, ['scope', 'static'])).toEqual([expect.stringContaining('image: skipped')])
	})

	it('fails when the scope itself failed, even though everything else was skipped', () => {
		const needs = { scope: job('failure'), static: job('skipped'), ...Object.fromEntries(heavyJobs.map(name => [name, job('skipped')])) }
		expect(evaluate(needs, ['scope', 'static'])).toEqual(expect.arrayContaining([expect.stringContaining('scope: failure'), expect.stringContaining('static: skipped')]))
	})

	it('waits for every job of the workflow and skips only on the scope', () => {
		const workflow = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')
		const body = workflow.slice(workflow.indexOf('\njobs:\n'))
		const jobs = [...body.matchAll(/^ {2}([\w-]+):\n/gmu)].map(match => match[1]!)
		expect(jobs).toEqual(expect.arrayContaining(['scope', 'static', 'build', 'test', 'smoke', 'postgres', 'image', 'gate']))
		const block = (name: string) => {
			const start = body.indexOf(`\n  ${name}:\n`)
			const next = body.slice(start + 1).search(/\n {2}[\w-]+:\n/u)
			return next === -1 ? body.slice(start) : body.slice(start, start + 1 + next)
		}
		const gateNeeds = /needs: \[([^\]]+)\]/u.exec(block('gate'))?.[1]?.split(',').map(name => name.trim())
		expect([...gateNeeds!].sort()).toEqual(jobs.filter(name => name !== 'gate').sort())
		expect(block('gate')).toContain('if: always()')
		expect(block('gate')).toContain('node scripts/ci-gate.mjs --always scope,static')
		for (const name of jobs.filter(name => !['scope', 'static', 'gate'].includes(name)))
			expect(block(name), name).toContain('if: needs.scope.outputs.heavy == \'true\'')
		// 分片的矩陣來自 scope 的輸出（scripts/test-plan.mjs 的 CI_SHARDS），每片用 strategy.job-total 當總片數。
		expect(block('test')).toContain('fromJSON(needs.scope.outputs.test-shards)')
		expect(block('test')).toContain('node scripts/test-run.mjs all ${{ matrix.shard }}/${{ strategy.job-total }}')
		expect(block('postgres')).toContain('fromJSON(needs.scope.outputs.postgres-shards)')
		expect(block('postgres')).toContain('node scripts/test-run.mjs postgres ${{ matrix.shard }}/${{ strategy.job-total }}')
	})
})
