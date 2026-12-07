import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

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

	it('runs everything when the scope rules or the test infrastructure changed', () => {
		for (const path of ['scripts/ci-scope.mjs', 'scripts/ci-gate.mjs', 'scripts/test-plan.mjs', 'scripts/test-run.mjs', 'scripts/build.mjs', '.github/workflows/ci.yml', 'vitest.config.ts', 'tests/support/test-timings.json', 'tests/support/global-setup.ts', 'package.json', 'packages/bedrock/package.json', 'pnpm-lock.yaml', 'packages/pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', 'docs/tools/package.json']) {
			expect(isSkippable(path), path).toBe(false)
			expect(classify(['docs/rfc/decisions.md', path]), path).toMatchObject({ heavy: true })
		}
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

	it('recognizes the ways code names a docs/ directory', () => {
		expect(docsReferences(`join(import.meta.dirname, '..', 'docs', 'research', 'x')`)).toEqual(['docs/research'])
		expect(docsReferences(`join(ROOT, "docs", "plan")`)).toEqual(['docs/plan'])
		expect(docsReferences(`new URL('../docs/rfc/decisions.md', import.meta.url)`)).toEqual(['docs/rfc'])
		expect(docsReferences('readFileSync(`${ROOT}/docs/packages/README.md`)')).toEqual(['docs/packages'])
		expect(docsReferences(`const path = 'docs/README.md'`)).toEqual(['docs/README.md'])
		// 註解不算；docs 不是獨立的路徑段時也不算。
		expect(docsReferences(`// 見 'docs/plan/phase-1.md'\n * 'docs/rfc/x'\nconst a = 'mydocs/x', b = 'docsx/y'`)).toEqual([])
	})

	it('lists every docs/ path that code names, so changing it runs everything', () => {
		// 掃描 tests、src、server、app、bin、scripts 裡（註解以外）的字串：`'docs', '<目錄>'` 的路徑段，以及字串裡的
		// `docs/<目錄>`（含 `../docs/…`、樣板字串）。抓到的路徑都要列在 DOCS_READ_BY_CODE；抓不到的寫法（例如把 'do' 和
		// 'cs' 拆開組合、從設定檔讀路徑）見 README 的 Checks。專案 clone 裡的 docs/spec 這類路徑也會被抓到，保守地一起列入。
		const sources = (directory: string): string[] => readdirSync(join(ROOT, directory), { withFileTypes: true }).flatMap((entry) => {
			const path = join(directory, entry.name)
			if (entry.isDirectory()) return ['node_modules', 'fixtures'].includes(entry.name) ? [] : sources(path)
			return /\.(?:[cm]?[jt]s|vue)$/u.test(entry.name) ? [path] : []
		})
		const referenced: string[] = []
		for (const file of ['tests', 'src', 'server', 'app', 'bin', 'scripts'].flatMap(sources).filter(file => file !== join('tests', 'ci-scope.test.ts'))) {
			for (const path of docsReferences(readFileSync(join(ROOT, file), 'utf8'))) referenced.push(`${file.replaceAll('\\', '/')}: ${path}`)
		}
		expect(referenced).toContain('tests/derived-paths.test.ts: docs/research')
		// 檢查過、不是 repository 的 docs/ 的路徑：專案 Workspace 的路徑（docs/spec）、測試在暫時 repo 裡建立的檔案。
		// 新出現的引用要嘛加進 DOCS_READ_BY_CODE，要嘛確認不是讀 repository 的 docs/ 之後加在這裡。
		const notRepositoryDocs = new Set([
			'src/platform/repositories/store.ts: docs/spec',
			'tests/assets.test.ts: docs/spec',
			'tests/build-stamp.test.ts: docs/rfc',
			'tests/g0-git.test.ts: docs/spec',
			'tests/platform-projects-g0.test.ts: docs/spec',
			'tests/workbench-branches-browser.test.ts: docs/a.md',
			'tests/workbench-branches-browser.test.ts: docs/b.md',
		])
		const uncovered = referenced.filter((entry) => {
			const path = entry.slice(entry.indexOf(': ') + 2)
			return !notRepositoryDocs.has(entry) && isSkippable(path) && isSkippable(`${path}/x`)
		})
		expect(uncovered, 'Add these paths to DOCS_READ_BY_CODE in scripts/ci-scope.mjs, or list them in notRepositoryDocs once you checked they are not the repository\'s docs/').toEqual([])
		expect([...notRepositoryDocs].filter(entry => !referenced.includes(entry)), 'Remove these stale entries from notRepositoryDocs').toEqual([])
		expect(DOCS_READ_BY_CODE.every(prefix => prefix.startsWith('docs/'))).toBe(true)
	})
})

/** 原始碼裡（註解以外）指到 docs/ 的路徑，取到 docs/ 底下的第一段（`docs/<目錄或檔案>`）。 */
function docsReferences(source: string): string[] {
	const code = source.split('\n').filter(line => !/^\s*(?:\/\/|\/?\*)/u.test(line)).join('\n')
	const found = new Set<string>()
	for (const match of code.matchAll(/['"`]docs['"`]\s*,\s*['"`]([^'"`/]+)['"`]/gu)) found.add(`docs/${match[1]}`)
	for (const literal of code.matchAll(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/gu)) {
		for (const match of literal[0].matchAll(/(?:^|[^\w.-])docs\/([\w.-]*\w)/gu)) found.add(`docs/${match[1]}`)
	}
	return [...found].sort()
}

/** ci.yml 裡某個 step 的 `run: |` 內容（照 GitHub 的預設 shell 執行，測試的就是 workflow 實際跑的程式）。 */
function workflowStep(name: string): string {
	const lines = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8').split('\n')
	const start = lines.findIndex(line => line.trim() === `- name: ${name}`)
	if (start === -1) throw new Error(`no step ${name}`)
	const stepIndent = lines[start]!.indexOf('-')
	let index = start + 1
	while (!/^\s*run: \|$/u.test(lines[index]!)) {
		if (lines[index]!.trim() !== '' && lines[index]!.search(/\S/u) <= stepIndent) throw new Error(`step ${name} has no run block`)
		index++
	}
	const runIndent = lines[index]!.search(/\S/u)
	const body: string[] = []
	for (index++; index < lines.length; index++) {
		if (lines[index]!.trim() !== '' && lines[index]!.search(/\S/u) <= runIndent) break
		body.push(lines[index]!.slice(runIndent + 2))
	}
	return body.join('\n')
}

function runStep(script: string, cwd: string, env: Record<string, string>) {
	const runnerTemp = mkdtempSync(join(process.env.TMPDIR!, 'runner-temp-'))
	const output = join(runnerTemp, 'github-output')
	writeFileSync(output, '')
	try {
		const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], { cwd, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: runnerTemp, GITHUB_OUTPUT: output, ...env } })
		const outputs = Object.fromEntries(readFileSync(output, 'utf8').split('\n').filter(line => line.includes('=')).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]))
		return { status: result.status, log: `${result.stdout}${result.stderr}`, outputs }
	}
	finally {
		rmSync(runnerTemp, { recursive: true, force: true })
	}
}

describe('CI scope and gate steps in the workflow', () => {
	const repositories: string[] = []
	afterAll(() => {
		for (const repository of repositories) rmSync(repository, { recursive: true, force: true })
	})

	function repository() {
		const path = mkdtempSync(join(process.env.TMPDIR!, 'ci-steps-'))
		repositories.push(path)
		const git = (...args: string[]) => execFileSync('git', ['-C', path, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' })
		const write = (file: string, content: string) => {
			mkdirSync(join(path, file, '..'), { recursive: true })
			writeFileSync(join(path, file), content)
		}
		const copyScript = (name: string, edit: (source: string) => string = source => source) => write(`scripts/${name}`, edit(readFileSync(join(ROOT, 'scripts', name), 'utf8')))
		git('init', '-q', '-b', 'main')
		return { path, git, write, copyScript }
	}

	/** 一個 PR 的 merge commit：base 有（或沒有）範圍判斷的規則，PR 做 `change`，checkout 在 merge commit 上。 */
	function pullRequest(options: Readonly<{ baseRules: boolean, change: (repo: ReturnType<typeof repository>) => void }>) {
		const repo = repository()
		repo.write('README.md', '# x\n')
		repo.write('src/a.ts', 'export const a = 1\n')
		repo.write('docs/plan/a.md', '# plan\n')
		if (options.baseRules) {
			repo.copyScript('ci-scope.mjs')
			repo.copyScript('test-plan.mjs')
		}
		repo.git('add', '-A')
		repo.git('commit', '-q', '-m', 'base')
		repo.git('checkout', '-q', '-b', 'pr')
		options.change(repo)
		repo.git('add', '-A')
		repo.git('commit', '-q', '-m', 'change')
		repo.git('checkout', '-q', 'main')
		repo.git('merge', '-q', '--no-ff', '-m', 'merge', 'pr')
		return repo
	}

	const breakRules = (source: string) => source.replace('export function isSkippable(path) {', 'export function isSkippable(path) {\n\treturn true')

	it('skips the heavy jobs for a documentation-only pull request when both rule sets agree', () => {
		const repo = pullRequest({ baseRules: true, change: repo => repo.write('docs/plan/a.md', '# changed\n') })
		const { status, log, outputs } = runStep(workflowStep('Decide the scope'), repo.path, { EVENT: 'pull_request', SCOPE_BASE: '' })
		expect(status, log).toBe(0)
		expect(outputs.heavy, log).toBe('false')
	})

	it('runs everything when a pull request breaks the scope rules and changes code, judged by the base rules', () => {
		const repo = pullRequest({ baseRules: true, change: (repo) => {
			repo.copyScript('ci-scope.mjs', breakRules)
			repo.write('src/a.ts', 'export const a = 2\n')
		} })
		// 這個 PR 自己的規則會判成只改文件。
		expect(execFileSync(process.execPath, ['scripts/ci-scope.mjs', '--event', 'pull_request', '--base', 'HEAD^1', '--head', 'HEAD'], { cwd: repo.path, encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: '' } })).toContain('heavy=false')
		const { status, log, outputs } = runStep(workflowStep('Decide the scope'), repo.path, { EVENT: 'pull_request', SCOPE_BASE: '' })
		expect(status, log).toBe(0)
		expect(outputs.heavy, log).toBe('true')
		expect(outputs.reason).toContain('comparison base')
	})

	it('runs everything when the base has no scope rules to judge with', () => {
		const repo = pullRequest({ baseRules: false, change: (repo) => {
			repo.copyScript('ci-scope.mjs')
			repo.copyScript('test-plan.mjs')
			repo.write('docs/plan/a.md', '# changed\n')
		} })
		const { status, log, outputs } = runStep(workflowStep('Decide the scope'), repo.path, { EVENT: 'pull_request', SCOPE_BASE: '' })
		expect(status, log).toBe(0)
		expect(outputs.heavy, log).toBe('true')
	})

	it('fails the gate by the first parent\'s rules when a change breaks the gate rules', () => {
		const repo = repository()
		repo.copyScript('ci-gate.mjs')
		repo.git('add', '-A')
		repo.git('commit', '-q', '-m', 'base')
		repo.copyScript('ci-gate.mjs', source => source.replace('export function evaluate(needs, always) {', 'export function evaluate(needs, always) {\n\treturn []'))
		repo.git('commit', '-q', '-am', 'break the gate')
		const needs = (test: string) => JSON.stringify({ scope: { result: 'success', outputs: { heavy: 'true' } }, static: { result: 'success', outputs: {} }, test: { result: test, outputs: {} } })
		const failed = runStep(workflowStep('Check the job results'), repo.path, { NEEDS: needs('failure') })
		expect(failed.status, failed.log).not.toBe(0)
		expect(failed.log).toContain('test: failure')
		const passed = runStep(workflowStep('Check the job results'), repo.path, { NEEDS: needs('success') })
		expect(passed.status, passed.log).toBe(0)
	})

	it('applies only this commit\'s gate rules when the first parent has none', () => {
		const repo = repository()
		repo.write('README.md', '# x\n')
		repo.git('add', '-A')
		repo.git('commit', '-q', '-m', 'base')
		repo.copyScript('ci-gate.mjs')
		repo.git('add', '-A')
		repo.git('commit', '-q', '-m', 'add the gate')
		const needs = JSON.stringify({ scope: { result: 'success', outputs: { heavy: 'false' } }, static: { result: 'success', outputs: {} }, test: { result: 'skipped', outputs: {} } })
		const result = runStep(workflowStep('Check the job results'), repo.path, { NEEDS: needs })
		expect(result.status, result.log).toBe(0)
		expect(result.log).toContain('has no scripts/ci-gate.mjs')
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
