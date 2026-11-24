import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/**
 * CLI 的初始化和存取管理指令沿用 `src/` 裡的 TypeScript 模組：用套件附帶的 esbuild 臨時打包成一個私有的
 * 模組再載入，所以 CLI 套用的規則和伺服器完全相同。從 `bin/specdesk.mjs` 搬出來，測試才能用同一份設定
 * 打包（`tests/platform-database.test.ts`）。
 *
 * 輸出是 ESM，但打包進去的 CommonJS 套件（例如平台資料庫的 `pg`）會在執行時 `require` Node.js 的
 * 內建模組；ESM 裡沒有 `require`，esbuild 的替代函式會丟出「Dynamic require of "events" is not
 * supported」，所以開頭用 `createRequire` 補上一個（P0-04）。
 */
export async function withBundled(entry, use) {
	const { default: esbuild } = await import('esbuild')
	const packageRoot = fileURLToPath(new URL('..', import.meta.url))
	const build = await esbuild.build({
		entryPoints: [resolve(packageRoot, entry)],
		bundle: true,
		platform: 'node',
		format: 'esm',
		target: 'node24',
		write: false,
		logLevel: 'silent',
		banner: { js: 'import { createRequire as __specdeskCreateRequire } from \'node:module\'; const require = __specdeskCreateRequire(import.meta.url);' },
	})
	const directory = await mkdtemp(join(tmpdir(), 'specdesk-cli-'))
	try {
		const modulePath = join(directory, 'command.mjs')
		await writeFile(modulePath, build.outputFiles[0].contents)
		return await use(await import(pathToFileURL(modulePath).href))
	}
	finally {
		await rm(directory, { recursive: true, force: true })
	}
}
