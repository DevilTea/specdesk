import { defineConfig } from 'vitest/config'

// scripts/ 裡發布工具的 unit test（deviltea-labs root 的 vitest.config.ts 把 scripts/**/*.unit.test.ts 和套件的
// 測試放在一起跑）。
export default defineConfig({
	test: {
		include: ['scripts/**/*.unit.test.ts'],
	},
})
