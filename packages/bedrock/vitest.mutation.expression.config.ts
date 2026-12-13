import { configDefaults, defineConfig } from 'vitest/config'

// expression 的 mutation testing（D325）：只跑 expression 和 core 的測試。mutate 的範圍是 expression 加上 core 裡
// expression 用到、由 core 自己的測試覆蓋的格點、純量型別、單位、有理數和線性整數算術
// （stryker.expression.config.json）；core 的十進位（decimal.ts）照舊在 decision 的範圍。
export default defineConfig({
	test: {
		// 套件裡的 mutation sandbox 有複製並插樁過的測試，不要跑到。
		exclude: [...configDefaults.exclude, '**/.stryker-tmp/**'],
		include: ['src/expression/**/*.unit.test.ts', 'src/core/**/*.unit.test.ts'],
		coverage: {
			enabled: true,
			provider: 'v8',
			include: ['src/core/lattice.ts', 'src/core/linear-integer.ts', 'src/core/rational.ts', 'src/core/scalar.ts', 'src/core/unit.ts', 'src/expression/**/*.ts'],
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
