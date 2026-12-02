import { defineConfig } from 'vitest/config'

// 不設定 maxWorkers：`vitest run` 預設用「CPU 數減一」個 worker 平行跑測試檔。repo 公開前 CI 的 runner 是 2 vCPU，
// 等於一次只跑一個檔案；公開後 ubuntu-latest 是 4 vCPU，預設 3 個。測試檔可以平行：每個伺服器有自己的 SPECDESK_HOME
// 和 port（tests/support/workbench-server.ts），PostgreSQL 的測試各自建立 schema（tests/support/database.ts）。
export default defineConfig({
	test: {
		environment: 'node',
		include: ['tests/**/*.test.ts'],
		globalSetup: ['tests/support/global-setup.ts'],
		setupFiles: ['tests/support/specdesk-home-guard.ts'],
	},
})
