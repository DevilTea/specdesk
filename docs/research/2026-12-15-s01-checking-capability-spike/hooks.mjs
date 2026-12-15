// 不安裝相依、直接載入 packages/bedrock/src 的 TypeScript：把 `bedrock/<模組>` 指到原始碼，
// 並替沒有副檔名的相對匯入補上 .ts。
import { existsSync, statSync } from 'node:fs'
import { dirname, resolve as presolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = process.env.SPECDESK_ROOT ?? presolve(dirname(fileURLToPath(import.meta.url)), '../../..')
export async function resolve(specifier, context, next) {
	const sub = /^bedrock\/(lifecycle|decision|expression)$/u.exec(specifier)
	if (sub && root) return { url: pathToFileURL(presolve(root, 'packages/bedrock/src', sub[1], 'index.ts')).href, shortCircuit: true }
	if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:')) {
		const base = presolve(dirname(fileURLToPath(context.parentURL)), specifier)
		for (const candidate of [`${base}.ts`, `${base}/index.ts`]) {
			if (existsSync(candidate) && statSync(candidate).isFile()) return { url: pathToFileURL(candidate).href, shortCircuit: true }
		}
	}
	return next(specifier, context)
}
