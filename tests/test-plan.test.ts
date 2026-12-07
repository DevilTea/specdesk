import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { CI_SHARDS, estimate, listTestFiles, parseShard, planShards, readTimings, serverTestFiles, shardFiles, suiteFiles, SUITES, verifyReports } from '../scripts/test-plan.mjs'

// 防漏（測試執行最佳化）：CI 把測試分成多片平行跑（scripts/test-plan.mjs），每一片只跑分配給它的檔案。分片的聯集要剛好是
// 整個測試組、沒有重複，否則有測試默默不跑，或同一個檔案跑兩次。gate job 再用各片實際的 Vitest report 確認一次
// （verifyReports）。

const ROOT = join(import.meta.dirname, '..')

describe('test sharding', () => {
	it('lists exactly the test files Vitest itself finds', () => {
		const files = listTestFiles()
		expect(files.length).toBeGreaterThan(100)
		expect(files.every(file => /^tests\/.+\.test\.ts$/u.test(file))).toBe(true)
		// Vitest 用 vitest.config.ts 的 include 找到的檔案（不分片、不排除伺服器測試）。
		const env = { ...process.env }
		for (const name of ['SPECDESK_TEST_SUITE', 'SPECDESK_TEST_SHARD', 'SPECDESK_TEST_SKIP_SERVER']) delete env[name]
		const listed = spawnSync('pnpm', ['exec', 'vitest', 'list', '--filesOnly'], { cwd: ROOT, encoding: 'utf8', env, timeout: 120_000 })
		expect(listed.status, listed.stderr).toBe(0)
		const vitestFiles = listed.stdout.split('\n').map(line => line.trim()).filter(line => line.endsWith('.test.ts')).sort()
		expect(vitestFiles).toEqual(files)
	}, 150_000)

	it('refuses symbolic links under tests/, which Vitest would follow and the shards would miss', () => {
		const root = mkdtempSync(join(process.env.TMPDIR!, 'test-plan-links-'))
		try {
			mkdirSync(join(root, 'tests', 'real'), { recursive: true })
			writeFileSync(join(root, 'tests', 'real', 'a.test.ts'), '')
			expect(listTestFiles(root)).toEqual(['tests/real/a.test.ts'])
			symlinkSync(join(root, 'tests', 'real'), join(root, 'tests', 'linked'))
			expect(() => listTestFiles(root)).toThrow('tests/linked is a symbolic link')
		}
		finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it.each(SUITES.flatMap(suite => [1, 2, 3, 4, 5, 6, 8].map(count => [suite, count] as const)))('splits the %s suite into %i shards that together run every file exactly once', (suite, count) => {
		const files = suiteFiles(suite)
		const shards = Array.from({ length: count }, (_, index) => shardFiles(suite, { index: index + 1, count }))
		const all = shards.flat()
		expect(new Set(all).size).toBe(all.length)
		expect([...all].sort()).toEqual([...files].sort())
	})

	it('gives every CI shard at least one file', () => {
		for (const suite of SUITES) {
			const count = CI_SHARDS[suite as keyof typeof CI_SHARDS]
			expect(count).toBeGreaterThan(0)
			for (let index = 1; index <= count; index++) expect(shardFiles(suite, { index, count }).length).toBeGreaterThan(0)
		}
	})

	it('balances the recorded durations with longest-first assignment', () => {
		const durations: Record<string, number> = { a: 10, b: 9, c: 8, d: 2, e: 1 }
		const shards = planShards(Object.keys(durations), file => durations[file]!, 2)
		expect(shards).toEqual([{ files: ['a', 'd', 'e'], estimatedMs: 13 }, { files: ['b', 'c'], estimatedMs: 17 }])
		// 同樣的輸入一定得到同樣的分片（各 job 各自計算，不能不一致）；輸入順序和重複不影響結果。
		expect(planShards(['e', 'd', 'c', 'b', 'a', 'a'], file => durations[file]!, 2)).toEqual(shards)
	})

	it('assigns a default duration to files without a recorded timing', () => {
		const timings = { defaultMs: 15_000, suites: { all: { 'tests/known.test.ts': 2_000 } } }
		expect(estimate(timings, 'all', 'tests/known.test.ts')).toBe(2_000)
		expect(estimate(timings, 'all', 'tests/new.test.ts')).toBe(15_000)
		expect(estimate(timings, 'postgres', 'tests/known.test.ts')).toBe(15_000)
	})

	it('records timings only for existing test files', () => {
		const timings = readTimings()
		expect(timings.defaultMs).toBeGreaterThan(0)
		for (const suite of SUITES) {
			const files = new Set(suiteFiles(suite))
			const stale = Object.keys(timings.suites[suite] ?? {}).filter(file => !files.has(file))
			expect(stale, `Remove these entries from tests/support/test-timings.json (or run node scripts/test-plan.mjs update ${suite} <report.json...>)`).toEqual([])
		}
	})

	it('parses <index>/<count> and refuses anything else', () => {
		expect(parseShard('2/4')).toEqual({ index: 2, count: 4 })
		for (const value of ['0/4', '5/4', '1/0', '4', 'a/b', '', '1/4/2'])
			expect(() => parseShard(value), value).toThrow('Invalid shard')
	})

	it('refuses an unknown suite', () => {
		expect(() => suiteFiles('nope')).toThrow('Unknown test suite')
	})

	it('finds the test files that need the built server for pnpm test:changed', () => {
		const server = serverTestFiles()
		// 瀏覽器測試、直接啟動 .output 的測試、經過 workbench-server／acceptance-server 啟動伺服器的測試。
		expect(server).toEqual(expect.arrayContaining(['tests/workbench-browser.test.ts', 'tests/instance-guard-server.test.ts', 'tests/workbench-theme-static.test.ts', 'tests/platform-projects-acceptance.test.ts']))
		expect(server).not.toContain('tests/test-plan.test.ts')
		expect(server).not.toContain('tests/domain-primitives.test.ts')
		for (const file of listTestFiles().filter(file => file.endsWith('-browser.test.ts'))) expect(server).toContain(file)
		for (const file of listTestFiles()) {
			const source = readFileSync(join(ROOT, file), 'utf8')
			if (/support\/(?:workbench|acceptance)-server['"]/u.test(source)) expect(server, file).toContain(file)
		}
	})
})

describe('shard report verification', () => {
	const directory = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'test-plan-'))
	const report = (name: string, results: Array<{ file: string, status?: string, tests?: string[] }>) => {
		const path = join(directory, name)
		writeFileSync(path, JSON.stringify({
			testResults: results.map(({ file, status = 'passed', tests = ['passed'] }) => ({ name: join(ROOT, file), status, startTime: 0, endTime: 5, assertionResults: tests.map(state => ({ status: state })) })),
		}))
		return path
	}

	it('passes when the shards together ran every file of the suite once', () => {
		const files = suiteFiles('postgres')
		const half = Math.ceil(files.length / 2)
		const paths = [report('a.json', files.slice(0, half).map(file => ({ file, tests: ['passed', 'pending'] }))), report('b.json', files.slice(half).map(file => ({ file })))]
		const { errors, totals } = verifyReports('postgres', paths)
		expect(errors).toEqual([])
		expect(totals).toEqual({ files: files.length, passed: files.length, skipped: half, failed: 0 })
	})

	it('reads reports written on another machine, such as a CI runner', () => {
		const files = suiteFiles('postgres')
		const path = join(directory, 'ci.json')
		writeFileSync(path, JSON.stringify({ testResults: files.map(file => ({ name: `/home/runner/work/specdesk/specdesk/${file}`, status: 'passed', startTime: 0, endTime: 1, assertionResults: [] })) }))
		expect(verifyReports('postgres', [path]).errors).toEqual([])
	})

	it('reports missing, duplicated, unknown and failed files', () => {
		const files = suiteFiles('postgres')
		const paths = [
			report('c.json', [...files.slice(1).map(file => ({ file })), { file: files[1]! }, { file: 'tests/not-in-suite.test.ts' }]),
			report('d.json', [{ file: files[2]!, status: 'failed', tests: ['failed'] }]),
		]
		const { errors } = verifyReports('postgres', paths)
		expect(errors).toEqual(expect.arrayContaining([
			`${files[0]} did not run in any shard`,
			`${files[1]} ran in 2 shards`,
			`${files[2]} ran in 2 shards`,
			`tests/not-in-suite.test.ts ran but is not in the postgres suite`,
			expect.stringContaining(`${files[2]} failed`),
		]))
		rmSync(directory, { recursive: true, force: true })
	})
})
