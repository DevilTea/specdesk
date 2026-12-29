#!/usr/bin/env node
// 測試檔的分組和分片（CI 的平行測試 job、`pnpm test:shard`、`pnpm test:postgres`、`pnpm test:changed` 共用）。
//
// - 測試組（suite）：`all` 是所有測試檔（和 vitest.config.ts 的 include 相同），`postgres` 是 CI 的 PostgreSQL job 跑的檔案
//   （POSTGRES_TEST_FILES；tests/database-test-coverage.test.ts 檢查兩個方向）。
// - 分片：依 tests/support/test-timings.json 記錄的各檔耗時，用「最長處理時間優先」的貪婪法分配（LPT），沒有紀錄的新檔案
//   用 defaultMs。同樣的檔案清單和耗時表一定得到同樣的分片；所有分片的聯集剛好是整個測試組、沒有重複
//   （tests/test-plan.test.ts 檢查）。
//
//   node scripts/test-plan.mjs files <suite> <i>/<n>            列出第 i 片的測試檔
//   node scripts/test-plan.mjs summary <suite> [n]              每一片的檔案數和估計耗時
//   node scripts/test-plan.mjs verify <suite> <report.json...>  確認 CI 各片 JSON report 的聯集剛好是整個測試組、沒有失敗
//   node scripts/test-plan.mjs update <suite> <report.json...>  用 Vitest 的 JSON report 更新耗時表

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const TIMINGS_PATH = join('tests', 'support', 'test-timings.json')

/** CI 每個測試組的分片數（scripts/ci-scope.mjs 輸出成 .github/workflows/ci.yml 的矩陣）。 */
export const CI_SHARDS = Object.freeze({ all: 5, postgres: 2 })

/**
 * CI 的 PostgreSQL job 跑的測試檔（P0-04、D120）：可能用到 PostgreSQL 的測試檔都要列在這裡，用不到的不列
 * （tests/database-test-coverage.test.ts 檢查兩個方向）。
 */
export const POSTGRES_TEST_FILES = Object.freeze([
	'tests/instance-guard-lease.test.ts',
	'tests/instance-guard-runtime.test.ts',
	'tests/instance-guard-server.test.ts',
	'tests/platform-accounts-http.test.ts',
	'tests/platform-accounts.test.ts',
	'tests/platform-database-migrations.test.ts',
	'tests/platform-database-queries.test.ts',
	'tests/platform-database.test.ts',
	'tests/platform-first-admin.test.ts',
	'tests/platform-projects-acceptance.test.ts',
	'tests/platform-projects-approvals.test.ts',
	'tests/platform-projects-assets-http.test.ts',
	'tests/platform-projects-assets.test.ts',
	'tests/platform-projects-branch-merges-basics.test.ts',
	'tests/platform-projects-branch-merges-branches.test.ts',
	'tests/platform-projects-branch-merges-checks.test.ts',
	'tests/platform-projects-branch-merges-claims.test.ts',
	'tests/platform-projects-branch-merges-records.test.ts',
	'tests/platform-projects-branch-merges-signatures.test.ts',
	'tests/platform-projects-change-sets-backup-recovery.test.ts',
	'tests/platform-projects-change-sets-basics.test.ts',
	'tests/platform-projects-change-sets-divergence.test.ts',
	'tests/platform-projects-change-sets-rebuild.test.ts',
	'tests/platform-projects-change-sets-settled-conflicts.test.ts',
	'tests/platform-projects-change-sets-signed-backups.test.ts',
	'tests/platform-projects-change-sets-write-recovery.test.ts',
	'tests/platform-projects-checks-pending.test.ts',
	'tests/platform-projects-fixtures.test.ts',
	'tests/platform-projects-g0.test.ts',
	'tests/platform-projects-handoff.test.ts',
	'tests/platform-projects-handoff-checks.test.ts',
	'tests/platform-projects-impact.test.ts',
	'tests/platform-projects-impact-threads.test.ts',
	'tests/platform-projects-inbox.test.ts',
	'tests/platform-projects-last-valid-settings.test.ts',
	'tests/platform-projects-lifecycle.test.ts',
	'tests/platform-projects-mcp.test.ts',
	'tests/platform-projects-mcp-read-at.test.ts',
	'tests/platform-projects-merge-basics.test.ts',
	'tests/platform-projects-merge-content-restrictions.test.ts',
	'tests/platform-projects-merge-crash-and-queue.test.ts',
	'tests/platform-projects-merge-settlement.test.ts',
	'tests/platform-projects-merge-unknown-results.test.ts',
	'tests/platform-projects-merge-waits.test.ts',
	'tests/platform-projects-operation-log-concurrency.test.ts',
	'tests/platform-projects-operation-log-http.test.ts',
	'tests/platform-projects-operation-log.test.ts',
	'tests/platform-projects-phase1-acceptance.test.ts',
	'tests/platform-projects-review-archive.test.ts',
	'tests/platform-projects-reviews.test.ts',
	'tests/platform-projects-semantic-views.test.ts',
	'tests/platform-projects-semantic.test.ts',
	'tests/platform-projects-tokens-http.test.ts',
	'tests/platform-projects-tokens.test.ts',
	'tests/platform-projects-topics-fixtures-http.test.ts',
	'tests/platform-projects-topics.test.ts',
	'tests/platform-projects-uncertain-results.test.ts',
	'tests/platform-projects-workspace-config.test.ts',
	'tests/platform-projects.test.ts',
	'tests/rejection-counts.test.ts',
])

export const SUITES = Object.freeze(['all', 'postgres'])

/**
 * tests/ 底下所有的測試檔（`tests/**\/*.test.ts`，和 vitest.config.ts 的 include 相同），用 `/` 分隔、排序。
 * @returns {string[]}
 */
export function listTestFiles(root = ROOT) {
	/** @type {(directory: string) => string[]} */
	const walk = directory => readdirSync(join(root, directory), { withFileTypes: true }).flatMap((entry) => {
		const path = `${directory}/${entry.name}`
		// Vitest 的 glob 會跟著符號連結走，這裡不會；兩邊的檔案清單會不一致，分片可能漏掉測試，所以直接拒絕。
		if (entry.isSymbolicLink()) throw new Error(`${path} is a symbolic link; tests/ must not contain symbolic links (CI shards would not see what Vitest runs).`)
		if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(path)
		return entry.name.endsWith('.test.ts') ? [path] : []
	})
	return walk('tests').sort()
}

/**
 * 測試組的檔案。
 * @param {string} suite
 * @returns {string[]}
 */
export function suiteFiles(suite, root = ROOT) {
	if (suite === 'all') return listTestFiles(root)
	if (suite === 'postgres') return [...POSTGRES_TEST_FILES].sort()
	throw new Error(`Unknown test suite ${JSON.stringify(suite)}; expected one of ${SUITES.join(', ')}.`)
}

/** @typedef {{ defaultMs: number, suites: Record<string, Record<string, number> | undefined> }} Timings */

/** @returns {Timings} */
export function readTimings(root = ROOT) {
	const path = join(root, TIMINGS_PATH)
	if (!existsSync(path)) return { defaultMs: 15_000, suites: {} }
	return JSON.parse(readFileSync(path, 'utf8'))
}

/**
 * 一個檔案在某個測試組的估計耗時（毫秒）。
 * @param {Timings} timings
 * @param {string} suite
 * @param {string} file
 * @returns {number}
 */
export function estimate(timings, suite, file) {
	const recorded = timings.suites?.[suite]?.[file]
	return typeof recorded === 'number' && recorded >= 0 ? recorded : timings.defaultMs
}

/**
 * 解析 `i/n`（1 起算）。
 * @param {unknown} value
 * @returns {{ index: number, count: number }}
 */
export function parseShard(value) {
	const match = /^(\d+)\/(\d+)$/u.exec(String(value ?? ''))
	const index = Number(match?.[1])
	const count = Number(match?.[2])
	if (!match || !Number.isInteger(count) || count < 1 || index < 1 || index > count)
		throw new Error(`Invalid shard ${JSON.stringify(value)}; expected <index>/<count> with 1 <= index <= count, for example 1/4.`)
	return { index, count }
}

/**
 * 把檔案分成 `count` 片：耗時長的先放，每次放進目前總耗時最少的一片（同分取編號小的）。回傳每一片的檔案（排序過）和估計耗時。
 * @param {readonly string[]} files
 * @param {(file: string) => number} durationOf
 * @param {number} count
 * @returns {Array<{ files: string[], estimatedMs: number }>}
 */
export function planShards(files, durationOf, count) {
	if (!Number.isInteger(count) || count < 1) throw new Error(`Invalid shard count ${count}.`)
	/** @type {Array<{ files: string[], estimatedMs: number }>} */
	const shards = Array.from({ length: count }, () => ({ files: [], estimatedMs: 0 }))
	const ordered = [...new Set(files)].sort((a, b) => durationOf(b) - durationOf(a) || (a < b ? -1 : a > b ? 1 : 0))
	for (const file of ordered) {
		const target = shards.reduce((best, shard) => shard.estimatedMs < best.estimatedMs ? shard : best, shards[0])
		target.files.push(file)
		target.estimatedMs += durationOf(file)
	}
	for (const shard of shards) shard.files.sort()
	return shards
}

/**
 * 某個測試組第 `index`/`count` 片的檔案。
 * @param {string} suite
 * @param {string | { index: number, count: number }} shard
 * @returns {string[]}
 */
export function shardFiles(suite, shard, root = ROOT) {
	const { index, count } = typeof shard === 'string' ? parseShard(shard) : shard
	const timings = readTimings(root)
	return planShards(suiteFiles(suite, root), file => estimate(timings, suite, file), count)[index - 1].files
}

/**
 * 需要建置產物（`.output`）的測試檔：瀏覽器測試、直接啟動 `.output/server/index.mjs` 的測試，以及透過
 * tests/support/workbench-server.ts、acceptance-server.ts 啟動伺服器的測試（含經過其他 support 檔間接引用的）。
 * `pnpm test:changed` 不跑這些檔案；這是本機快速迴圈的近似判斷，不是 CI 的門檻（CI 一律跑全部）。
 * @returns {string[]}
 */
export function serverTestFiles(root = ROOT) {
	const cache = new Map()
	const startsServer = (file, seen = new Set()) => {
		if (cache.has(file)) return cache.get(file)
		if (seen.has(file) || !existsSync(join(root, file))) return false
		seen.add(file)
		const source = readFileSync(join(root, file), 'utf8')
		let result = /-browser\.test\.ts$/u.test(file) || /['"]\.output['"/]/u.test(source) || /\/(?:workbench|acceptance)-server(?:\.ts)?['"]/u.test(source)
		if (!result) {
			for (const [, specifier] of source.matchAll(/\bfrom\s+['"](\.{1,2}\/[^'"]+)['"]/gu)) {
				const target = relative(root, resolve(root, dirname(file), specifier)).replaceAll('\\', '/')
				const candidates = [target, `${target}.ts`, `${target}.mjs`]
				if (candidates.some(candidate => candidate.startsWith('tests/') && startsServer(candidate, seen))) {
					result = true
					break
				}
			}
		}
		cache.set(file, result)
		return result
	}
	return listTestFiles(root).filter(file => startsServer(file))
}

/**
 * report 裡的絕對路徑換成相對於 root 的路徑。report 來自別的機器（例如在本機用 CI 的 report 更新耗時表）時，
 * 路徑不在 root 底下，改取最後一個 `/tests/` 之後的部分。
 * @param {string} name
 * @param {string} root
 */
function reportFile(name, root) {
	const local = relative(root, name).replaceAll('\\', '/')
	if (!local.startsWith('../')) return local
	const normalized = name.replaceAll('\\', '/')
	const index = normalized.lastIndexOf('/tests/')
	return index === -1 ? local : normalized.slice(index + 1)
}

/** 從 Vitest 的 JSON report（`--reporter=json`）讀出每個測試檔的耗時、測試數和結果，路徑換成相對於 root。 */
export function readReport(path, root = ROOT) {
	const report = JSON.parse(readFileSync(path, 'utf8'))
	return (report.testResults ?? []).map((result) => {
		const assertions = result.assertionResults ?? []
		return {
			file: reportFile(result.name, root),
			durationMs: Math.max(0, Math.round((result.endTime ?? 0) - (result.startTime ?? 0))),
			status: result.status,
			passed: assertions.filter(test => test.status === 'passed').length,
			skipped: assertions.filter(test => test.status === 'pending' || test.status === 'skipped' || test.status === 'todo').length,
			failed: assertions.filter(test => test.status === 'failed').length,
		}
	})
}

/**
 * 確認各片的 report 合起來剛好是整個測試組：每個檔案出現一次、沒有多出來的檔案、沒有失敗。回傳錯誤訊息（空陣列代表通過）和總數。
 * report 的路徑以 `root` 為準：CI 的每個 job 都 checkout 在同一個路徑。
 * @param {string} suite
 * @param {readonly string[]} reportPaths
 * @returns {{ errors: string[], totals: { files: number, passed: number, skipped: number, failed: number } }}
 */
export function verifyReports(suite, reportPaths, root = ROOT) {
	const expected = suiteFiles(suite, root)
	/** @type {Map<string, number>} */
	const seen = new Map()
	/** @type {string[]} */
	const errors = []
	const totals = { files: 0, passed: 0, skipped: 0, failed: 0 }
	for (const path of reportPaths) {
		for (const entry of readReport(path, root)) {
			seen.set(entry.file, (seen.get(entry.file) ?? 0) + 1)
			totals.files += 1
			totals.passed += entry.passed
			totals.skipped += entry.skipped
			totals.failed += entry.failed
			if (entry.status === 'failed' || entry.failed > 0) errors.push(`${entry.file} failed in ${relative(root, path)}`)
		}
	}
	for (const file of expected) {
		const count = seen.get(file) ?? 0
		if (count === 0) errors.push(`${file} did not run in any shard`)
		if (count > 1) errors.push(`${file} ran in ${count} shards`)
	}
	for (const file of seen.keys()) if (!expected.includes(file)) errors.push(`${file} ran but is not in the ${suite} suite`)
	return { errors, totals }
}

/** 用 report 更新某個測試組的耗時表：有量到的檔案換成新值，已經不存在的檔案移除，其餘保留。 */
export function updateTimings(suite, reportPaths, root = ROOT) {
	const timings = readTimings(root)
	const files = new Set(suiteFiles(suite, root))
	const previous = timings.suites?.[suite] ?? {}
	const next = {}
	for (const file of [...files].sort()) if (typeof previous[file] === 'number') next[file] = previous[file]
	for (const path of reportPaths) for (const { file, durationMs } of readReport(path, root)) if (files.has(file)) next[file] = durationMs
	const sorted = Object.fromEntries(Object.entries(next).sort(([a], [b]) => (a < b ? -1 : 1)))
	const updated = { ...timings, suites: { ...timings.suites, [suite]: sorted } }
	writeFileSync(join(root, TIMINGS_PATH), `${JSON.stringify(updated, null, '\t')}\n`)
	return sorted
}

function formatSeconds(ms) {
	return `${(ms / 1000).toFixed(1)}s`
}

function main([command, suite, ...rest]) {
	if (command === 'files') {
		for (const file of shardFiles(suite, rest[0])) console.log(file)
		return
	}
	if (command === 'summary') {
		const count = rest[0] === undefined ? CI_SHARDS[suite] : Number(rest[0])
		const timings = readTimings()
		const shards = planShards(suiteFiles(suite), file => estimate(timings, suite, file), count)
		shards.forEach((shard, index) => {
			const longest = Math.max(0, ...shard.files.map(file => estimate(timings, suite, file)))
			console.log(`${suite} ${index + 1}/${count}: ${shard.files.length} files, estimated ${formatSeconds(shard.estimatedMs)} in total, longest file ${formatSeconds(longest)}`)
		})
		return
	}
	if (command === 'verify') {
		const { errors, totals } = verifyReports(suite, rest)
		console.log(`${suite}: ${totals.files} test files, ${totals.passed} passed, ${totals.skipped} skipped, ${totals.failed} failed across ${rest.length} reports.`)
		if (errors.length) {
			for (const error of errors) console.error(`- ${error}`)
			process.exit(1)
		}
		return
	}
	if (command === 'update') {
		const updated = updateTimings(suite, rest)
		console.log(`Updated ${Object.keys(updated).length} ${suite} timings in ${TIMINGS_PATH}.`)
		return
	}
	console.error('Usage: node scripts/test-plan.mjs files|summary|verify|update <suite> ...')
	process.exit(2)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2))
