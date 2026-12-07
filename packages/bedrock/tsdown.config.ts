import { defineConfig } from 'tsdown'

// lifecycle（原 merifold）和 decision（原 verdifold）各自一份建置，設定照搬移前的樣子：輸出目錄分開，
// 型別宣告各用原本的 tsconfig，所以搬移不會改變兩邊的 dist 內容。之後抽出共用的 core 時，要改成同一份建置，
// 讓兩個 subpath 共用同一份 chunk。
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
])
