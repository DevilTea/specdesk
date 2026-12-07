import { configDefaults, defineConfig } from 'vitest/config'
import { BaseSequencer, type TestSpecification } from 'vitest/node'

import { estimate, readTimings, serverTestFiles, shardFiles, suiteFiles } from './scripts/test-plan.mjs'

// 不設定 maxWorkers：`vitest run` 預設用「CPU 數減一」個 worker 平行跑測試檔。repo 公開前 CI 的 runner 是 2 vCPU，
// 等於一次只跑一個檔案；公開後 ubuntu-latest 是 4 vCPU，預設 3 個。測試檔可以平行：每個伺服器有自己的 SPECDESK_HOME
// 和 port（tests/support/workbench-server.ts），PostgreSQL 的測試各自建立 schema（tests/support/database.ts）。
// CI 把測試分成多個 job（scripts/test-plan.mjs），每個 job 一樣是一台 4 vCPU 的 runner、3 個 worker，單一 runner 的負載
// 和分片前相同（issue #108）。
//
// 以下環境變數由 scripts/test-run.mjs 設定（`pnpm test:shard`、`pnpm test:postgres`、`pnpm test:changed`）：
// - SPECDESK_TEST_SUITE：測試組（`all` 或 `postgres`），預設 `all`。
// - SPECDESK_TEST_SHARD：`<i>/<n>`，只跑這個測試組依耗時分配的第 i 片。
// - SPECDESK_TEST_SKIP_SERVER=1：不跑需要建置產物（`.output`）的測試檔。
const suite = process.env.SPECDESK_TEST_SUITE ?? 'all'
const shard = process.env.SPECDESK_TEST_SHARD
const timings = readTimings()

/** 耗時長的測試檔先跑（依 tests/support/test-timings.json），讓同一片裡各 worker 的結束時間接近。 */
class TimingSequencer extends BaseSequencer {
	override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
		const duration = (specification: TestSpecification) => estimate(timings, suite, specification.moduleId.slice(import.meta.dirname.length + 1).replaceAll('\\', '/'))
		return [...files].sort((a, b) => duration(b) - duration(a) || a.moduleId.localeCompare(b.moduleId))
	}
}

export default defineConfig({
	test: {
		environment: 'node',
		include: shard ? shardFiles(suite, shard) : suite === 'all' ? ['tests/**/*.test.ts'] : suiteFiles(suite),
		exclude: process.env.SPECDESK_TEST_SKIP_SERVER === '1' ? [...configDefaults.exclude, ...serverTestFiles()] : configDefaults.exclude,
		globalSetup: ['tests/support/global-setup.ts'],
		setupFiles: ['tests/support/specdesk-home-guard.ts'],
		sequence: { sequencer: TimingSequencer },
	},
})
