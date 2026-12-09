import { configDefaults, defineConfig } from 'vitest/config'

// decision（原 verdifold）的 mutation testing 原本直接用套件的 vitest.config.ts。合併成一份之後，那份設定也會跑
// lifecycle 的測試，所以這裡照原本 verdifold 的設定，只把範圍限定在 decision。
export default defineConfig({
	test: {
		// 套件裡的 mutation sandbox 有複製並插樁過的測試，不要跑到。
		// *.slow.unit.test.ts 插樁後太慢（見檔案開頭的說明），不放進 mutation，一般的測試照常跑。
		exclude: [...configDefaults.exclude, '**/.stryker-tmp/**', '**/*.slow.unit.test.ts'],
		include: ['src/decision/**/*.unit.test.ts'],
		coverage: {
			enabled: true,
			provider: 'v8',
			include: ['src/core/decimal.ts', 'src/decision/**/*.ts'],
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
