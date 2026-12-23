// 直接載入 TypeScript 原始碼：`bedrock/<模組>` 指到 packages/bedrock/src，沒有副檔名的相對匯入補上 .ts
import { existsSync, statSync } from 'node:fs'
import { dirname, resolve as join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '../../..')
export async function resolve(specifier, context, next) {
	const sub = /^bedrock\/(lifecycle|decision|expression)$/u.exec(specifier)
	if (sub) return { url: pathToFileURL(join(root, 'packages/bedrock/src', sub[1], 'index.ts')).href, shortCircuit: true }
	if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
		const base = join(dirname(fileURLToPath(context.parentURL)), specifier)
		for (const file of [`${base}.ts`, `${base}/index.ts`]) if (existsSync(file) && statSync(file).isFile()) return { url: pathToFileURL(file).href, shortCircuit: true }
	}
	return next(specifier, context)
}
