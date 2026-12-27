import { configDefaults, defineConfig } from 'vitest/config'

const thresholds = {
	branches: 90,
	functions: 90,
	lines: 90,
	statements: 90,
}

// coverage 和型別測試的設定從 deviltea-labs root 的 vitest.config.ts（DevilTea/deviltea-labs@1cf5f8c）搬來，
// 範圍縮小到這個套件發布出去的執行時原始碼。lifecycle（原 merifold）和 decision（原 verdifold）合併前各自量
// coverage；合併後除了整體的門檻，每個模組也各自要達到同樣的門檻，一個模組的高覆蓋率不會掩蓋另一個。
export default defineConfig({
	test: {
		// 套件裡的 mutation sandbox 有複製並插樁過的測試，不要跑到。
		exclude: [...configDefaults.exclude, '**/.stryker-tmp/**'],
		include: ['src/**/*.unit.test.ts'],
		coverage: {
			enabled: true,
			provider: 'v8',
			include: ['src/**/*.ts'],
			exclude: [
				'**/*.unit.test.ts',
				'**/.stryker-tmp/**',
				'**/dist/**',
			],
			excludeAfterRemap: true,
			// CI 和 agent 環境的 text reporter 預設會略過 100% 的檔案；保留它們，報告才看得到每個檔案，不只是總結。
			reporter: [
				['text', { skipFull: false }],
				'html',
				'clover',
				'json',
			],
			thresholds: {
				...thresholds,
				'src/lifecycle/**/*.ts': thresholds,
				'src/decision/**/*.ts': thresholds,
				'src/expression/**/*.ts': thresholds,
				'src/transitions/**/*.ts': thresholds,
				'src/core/**/*.ts': thresholds,
			},
		},
		typecheck: {
			enabled: true,
		},
	},
})
