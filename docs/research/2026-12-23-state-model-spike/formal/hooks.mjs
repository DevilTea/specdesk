// 在原本的載入規則上加 `bedrock/transitions`（產品的引擎用的），和放回去的錯（mutants.mjs）：
// 網址帶 `?mutant=<第幾個>` 載入 state-model 的檔案時，那個資料夾整份另外載入一次，換掉那一段；產品的檔案不動，沒有帶的照舊。
import { resolve as base } from '../hooks.mjs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { mutate } from './mutants.mjs'
const root = join(import.meta.dirname, '../../../..')
export async function resolve(specifier, context, next) {
	if (specifier === 'bedrock/transitions') return { url: pathToFileURL(join(root, 'packages/bedrock/src/transitions/index.ts')).href, shortCircuit: true }
	const asked = /\?mutant=\d+$/u, query = asked.exec(specifier)?.[0] ?? asked.exec(context.parentURL ?? '')?.[0]
	if (!query) return base(specifier, context, next)
	const found = await base(specifier.replace(asked, ''), { ...context, parentURL: context.parentURL?.replace(asked, '') }, next)
	return found.url.includes('/state-model/') ? { ...found, url: found.url + query } : found
}
export async function load(url, context, next) {
	const at = /\/state-model\/.*\?mutant=(\d+)$/u.exec(url)?.[1]
	if (at === undefined) return next(url, context)
	const r = await next(url, context)
	return { ...r, source: mutate(+at, url.replace(/\?.*$/u, ''), String(r.source)) }
}
