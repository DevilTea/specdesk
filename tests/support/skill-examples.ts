import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { SemanticOperation } from '../../src/platform/semantic/batch'

// 語意規格的 skill（`skills/specdesk-semantic-spec`）給測試讀的內容。撰寫方法的每一份檔案有一個完整的例子：檔案裡每個 ```json batch 區塊是一段
// `operations`，照順序接起來就是一次 `write_semantic_nodes`。例子拆成幾段是為了穿插說明，暫時代號可以跨區塊用。

const ROOT = join(resolve(dirname(fileURLToPath(import.meta.url)), '../..'), 'skills', 'specdesk-semantic-spec')

function markdownFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((entry) => {
		const path = join(dir, entry)
		if (statSync(path).isDirectory()) return markdownFiles(path)
		return path.endsWith('.md') ? [path] : []
	})
}

/** 每一份文件的內容；key 是從 skill 的資料夾算起的路徑。 */
export function skillDocuments(): ReadonlyMap<string, string> {
	return new Map(markdownFiles(ROOT).map(path => [relative(ROOT, path).replaceAll('\\', '/'), readFileSync(path, 'utf8')] as const).sort(([a], [b]) => a < b ? -1 : 1))
}

/** 有完整例子的文件和它的 `operations`。 */
export function skillExamples(): ReadonlyMap<string, readonly SemanticOperation[]> {
	return new Map([...skillDocuments()].flatMap(([name, markdown]) => {
		const operations = [...markdown.matchAll(/^```json batch\n([\s\S]*?)^```[ \t]*$/gm)].flatMap(match => JSON.parse(match[1]!) as SemanticOperation[])
		return operations.length > 0 ? [[name, operations] as const] : []
	}))
}
