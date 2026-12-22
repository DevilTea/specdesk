import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'

// 把執行主張的 worker（src/server/checks/claim-worker.ts，D499）打包成一段 CommonJS。Nitro 把它當成虛擬模組 `#claim-worker` 放進伺服器（nuxt.config.ts），
// 測試也用同一份設定打包。用一段程式、不用一個檔案：Nitro 會把伺服器的程式切成好幾個 chunk，開發模式和建置產物的位置也不同，worker 檔案的路徑不固定。
export async function bundleClaimWorker() {
	const result = await build({
		entryPoints: [fileURLToPath(new URL('./claim-worker.ts', import.meta.url))],
		bundle: true,
		platform: 'node',
		format: 'cjs',
		target: 'node24',
		minify: true,
		keepNames: true,
		write: false,
		// 不讀 tsconfig（它繼承 `.nuxt/` 產生的檔案，還沒有 `nuxt prepare` 時不存在）。
		tsconfigRaw: {},
		logLevel: 'warning',
	})
	return result.outputFiles[0].text
}
