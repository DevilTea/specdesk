import { configDefaults, defineConfig } from 'vitest/config'

// transitions 的 mutation testing：mutate 和測試都只有 transitions（stryker.transitions.config.json），它不用 core。
export default defineConfig({
	test: {
		// 套件裡的 mutation sandbox 有複製並插樁過的測試，不要跑到。
		exclude: [...configDefaults.exclude, '**/.stryker-tmp/**'],
		include: ['src/transitions/**/*.unit.test.ts'],
		coverage: {
			enabled: true,
			provider: 'v8',
			include: ['src/transitions/**/*.ts'],
			exclude: [
				'**/*.unit.test.ts',
				'**/.stryker-tmp/**',
				'**/dist/**',
			],
			excludeAfterRemap: true,
			reporter: [
				['text', { skipFull: false }],
				'html',
				'clover',
				'json',
			],
			thresholds: {
				branches: 90,
				functions: 90,
				lines: 90,
				statements: 90,
			},
		},
		typecheck: {
			enabled: true,
		},
	},
})
