import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { FileNativePersistence, ResourceCollectionDefinition } from '../../src/persistence/file-native'
import { resourceJsonBytes } from '../../src/persistence/file-native'
import type { ContentCategory } from '../../src/platform/projects/permissions'

/**
 * 測試用的第二種 Workspace 資源：`notes/<id>.json`，種類 `note`，算在 Workspace 配置（`config`）。
 *
 * 第 0 階段的產品只有 manifest（`workspace.json`）一個資源（D122 拿掉 Access presets 檔案之後），而衝突以檔案為單位（D176）。
 * 測試需要「兩個彼此不衝突的資源」時（例如兩個變更集排隊 merge、只改到一邊的同步、一個衝突另一個照常寫），用這個集合當第二個資源。
 * 產品不認得它：測試要自己
 *
 * - 讓專案的儲存引擎登記它：`createProjectRuntimeRegistry({ …, engine: { collections: [TEST_NOTES] } })`；
 * - 讓變更集的分類對得到它（產品對不到分類的資源一律拒絕寫入）：在測試檔最上層
 *   `vi.mock('../src/platform/change-sets/categories', async importOriginal => (await import('./support/test-resource')).withTestNoteCategory(await importOriginal()))`。
 */
export const TEST_NOTES: ResourceCollectionDefinition = Object.freeze({ kind: 'note', directory: 'notes' })

/** fixture 裡那一筆 note 的 ID（固定，位元組比對才穩定）。 */
export const TEST_NOTE_ID = '01936b3e-7d2a-7c4e-8f00-0000000000a1'

/** note 在 repo 裡的路徑（相對於 Workspace 根目錄）。 */
export const TEST_NOTE_PATH = `${TEST_NOTES.directory}/${TEST_NOTE_ID}.json`

/** 在 Workspace 根目錄放一筆 note（引擎寫出的格式），給 fixture 和繞過服務的 push 用。 */
export async function writeTestNote(workspaceRoot: string, title = 'Original'): Promise<void> {
	await mkdir(join(workspaceRoot, TEST_NOTES.directory), { recursive: true })
	await writeFile(join(workspaceRoot, ...TEST_NOTE_PATH.split('/')), resourceJsonBytes({ id: TEST_NOTE_ID, title }))
}

/** 透過引擎改 note 的標題（變更集的寫入）。 */
export async function renameTestNote(engine: FileNativePersistence, title: string): Promise<void> {
	const notes = engine.collection(TEST_NOTES.kind)
	const current = await notes.read(TEST_NOTE_ID)
	if (!current) throw new Error('the test note is missing')
	const result = await notes.update({ id: TEST_NOTE_ID, expectedRevision: current.revision, data: { title } })
	if (!result.ok) throw new Error('revision conflict')
}

/** note 檔案內容的標題（`git show` 讀到的 JSON）。 */
export function testNoteTitle(content: string): unknown {
	return (JSON.parse(content) as { title?: unknown }).title
}

/** `vi.mock` 用：在產品的分類之外，把 `note` 算成 Workspace 配置。 */
export function withTestNoteCategory<Module extends { categoryOfResource: (kind: string) => ContentCategory | undefined }>(original: Module): Module {
	return { ...original, categoryOfResource: (kind: string) => kind === TEST_NOTES.kind ? 'config' : original.categoryOfResource(kind) }
}
