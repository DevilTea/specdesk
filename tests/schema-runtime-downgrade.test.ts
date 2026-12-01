import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { currentManifest, openTestPersistence, writeCurrentWorkspace, writeManifest } from './support/workspace-layout'

/**
 * Discussion #231 (Part 17), Change 1.2: a Workspace whose manifest changes to an older
 * `schemaVersion` while the server runs is `unsupported` (Rule 01a1144e-4fcf-7b8a-8978-73b1a0cc31f4),
 * so a write is refused with `workspace.schema_unsupported` and nothing is written. 原本以 Review
 * 回覆和正式擷取驗證；它們隨後續階段的程式碼移出版控（D188），之後改用 Access presets 寫入；Access presets 檔案也拿掉了
 * （D122），現在用第 0 階段唯一的資源 manifest，直接對儲存引擎寫入（變更集的寫入都經過它）。
 */

const roots: string[] = []
afterEach(async () => {
	await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/** Every file under `root` with its content, to show that nothing was written. */
async function tree(root: string): Promise<Readonly<Record<string, string>>> {
	const files: Record<string, string> = {}
	for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile()) continue
		const path = join(entry.parentPath, entry.name)
		files[path.slice(root.length)] = await readFile(path, 'base64')
	}
	return files
}

/** A running session over a current Workspace, then a manifest downgraded to 5. */
async function downgradedWhileRunning() {
	const root = await mkdtemp(join(tmpdir(), 'specdesk-schema-downgrade-'))
	roots.push(root)
	await writeCurrentWorkspace(root)
	const persistence = openTestPersistence(root)
	const read = await persistence.workspace.read('workspace')
	if (!read) throw new Error('fixture')
	await writeManifest(root, { schemaVersion: 5, i18n: { defaultLocale: 'en-US' }, viewports: { desktop: { dimensions: { width: 1280, height: 800 } } }, themes: { light: {} } })
	return { root, persistence, revision: read.revision }
}

describe('a manifest downgraded while the server runs (Discussion #231, Change 1.2)', () => {
	it('refuses a Workspace write with workspace.schema_unsupported and writes nothing', async () => {
		const { root, persistence, revision } = await downgradedWhileRunning()
		const before = await tree(root)
		const refused = persistence.workspace.compareAndSwap({ key: 'workspace', expectedRevision: revision, resource: currentManifest() as never })
		await expect(refused).rejects.toMatchObject({ code: 'workspace.schema_unsupported' })
		await expect(refused).rejects.not.toMatchObject({ message: expect.stringContaining('migrat') })
		expect(await tree(root)).toEqual(before)
	})
})
