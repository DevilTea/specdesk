import { defineConfig } from 'tsdown'

// lifecycle（原 merifold）、decision（原 verdifold）、expression 和 transitions 各自一份建置：輸出目錄分開，型別宣告各用自己的
// tsconfig，所以搬移和改名不會改變 lifecycle、decision 的 dist 程式碼。src/core 目前只有型別和純函式（精確十進位、
// 純量型別、格點和區間、單位），decision 和 expression 的 bundle 各帶一份用到的函式，沒有 class、WeakMap 或 symbol，
// 不會有身分分裂的問題。之後 core
// 放進有身分的執行時程式（例如 class 或 registry）時，要改成同一份建置，讓各個 subpath 共用同一份 chunk。
export default defineConfig([
	{
		entry: { index: 'src/lifecycle/index.ts', vue: 'src/lifecycle/vue/index.ts' },
		outDir: 'dist/lifecycle',
		tsconfig: './tsconfig.json',
		format: 'esm',
		target: 'es2022',
		dts: {
			tsconfig: './tsconfig.lifecycle.json',
		},
		clean: true,
		publint: true,
		deps: {
			neverBundle: ['vue'],
		},
	},
	{
		entry: { index: 'src/decision/index.ts' },
		outDir: 'dist/decision',
		tsconfig: './tsconfig.decision.json',
		format: 'esm',
		target: 'es2022',
		dts: {
			tsconfig: './tsconfig.decision.json',
		},
		clean: true,
	},
	{
		entry: { index: 'src/expression/index.ts' },
		outDir: 'dist/expression',
		tsconfig: './tsconfig.expression.json',
		format: 'esm',
		target: 'es2022',
		dts: {
			tsconfig: './tsconfig.expression.json',
		},
		clean: true,
	},
	{
		entry: { index: 'src/transitions/index.ts' },
		outDir: 'dist/transitions',
		tsconfig: './tsconfig.transitions.json',
		format: 'esm',
		target: 'es2022',
		dts: {
			tsconfig: './tsconfig.transitions.json',
		},
		clean: true,
	},
])
