// 在原本的載入規則上加 `bedrock/transitions`（產品的引擎用的）
import { resolve as base } from '../hooks.mjs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
const root = join(import.meta.dirname, '../../../..')
export const resolve = (specifier, context, next) => specifier === 'bedrock/transitions' ? { url: pathToFileURL(join(root, 'packages/bedrock/src/transitions/index.ts')).href, shortCircuit: true } : base(specifier, context, next)
