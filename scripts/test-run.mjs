#!/usr/bin/env node
// 執行一個測試組或其中一片（scripts/test-plan.mjs），必要時先建置。
//
//   node scripts/test-run.mjs all <i>/<n> [vitest 參數]       `pnpm test:shard 1/4`：重現 CI 的某一片
//   node scripts/test-run.mjs postgres [<i>/<n>] [vitest 參數]  `pnpm test:postgres`：CI 的 PostgreSQL job（全部或其中一片）
//   node scripts/test-run.mjs changed [vitest 參數]             `pnpm test:changed`：只跑和未 commit 的變更相關、不需要 `.output` 的測試
//
// 建置用 scripts/build.mjs --if-stale：產物和原始碼一致就沿用。CI 設定 SPECDESK_REQUIRE_PREBUILT=1，產物不一致時直接失敗。

import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { estimate, parseShard, readTimings, ROOT, serverTestFiles, shardFiles } from './test-plan.mjs'

function run(command, args, env = {}) {
	const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit', env: { ...process.env, ...env } })
	if (result.error) throw result.error
	return result.status ?? 1
}

function vitest(args, env) {
	return run('pnpm', ['exec', 'vitest', 'run', ...args], env)
}

function main([suite, ...rest]) {
	if (suite === 'changed') {
		// 測試會 import workspace 相依套件（例如 @deviltea/merifold）的 dist，只需要建置套件，不需要 Nuxt。
		const built = run(process.execPath, ['scripts/build.mjs', '--packages-only', '--if-stale'])
		if (built !== 0) return built
		const skipped = serverTestFiles()
		const notice = `[test:changed] ${skipped.length} test files that start the built server (.output) or a browser did NOT run; run pnpm test (or pnpm check) before pushing.`
		console.log(notice)
		// --changed 預設比較未 commit 的變更；可以再給 vitest 參數，例如 `pnpm test:changed --changed=origin/main`。
		const args = rest.some(arg => arg.startsWith('--changed')) ? rest : ['--changed', ...rest]
		const status = vitest(['--passWithNoTests', ...args], { SPECDESK_TEST_SKIP_SERVER: '1' })
		console.log(notice)
		return status
	}
	if (suite !== 'all' && suite !== 'postgres') {
		console.error('Usage: node scripts/test-run.mjs all <i>/<n> | postgres [<i>/<n>] | changed [vitest arguments]')
		return 2
	}
	const shard = rest[0] !== undefined && /^\d+\/\d+$/u.test(rest[0]) ? rest.shift() : undefined
	if (suite === 'all' && !shard) {
		console.error('pnpm test:shard needs <index>/<count>, for example pnpm test:shard 1/4; pnpm test runs every test file.')
		return 2
	}
	const env = { SPECDESK_TEST_SUITE: suite }
	if (shard) {
		parseShard(shard)
		const timings = readTimings()
		const files = shardFiles(suite, shard)
		const total = files.reduce((sum, file) => sum + estimate(timings, suite, file), 0)
		console.log(`[test] ${suite} shard ${shard}: ${files.length} test files, estimated ${(total / 1000).toFixed(1)}s of test time in total:\n${files.map(file => `  ${file}`).join('\n')}`)
		env.SPECDESK_TEST_SHARD = shard
	}
	const built = run(process.execPath, ['scripts/build.mjs', '--if-stale'])
	if (built !== 0) return built
	return vitest(rest, env)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main(process.argv.slice(2)))
