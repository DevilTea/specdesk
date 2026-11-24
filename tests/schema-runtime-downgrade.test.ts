import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createWorkspaceApplicationSession } from '../src/application/services/workspace-session'
import { FileNativePersistence } from '../src/persistence'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../src/product/workspace-schema'
import { updateAccessPresetsForHttp } from '../src/server/access-presets-http'
import { scoped, testMember } from './support/access'
import { createCurrentWorkspace, writeManifest } from './support/workspace-layout'

/**
 * Discussion #231 (Part 17), Change 1.2: a Workspace whose manifest changes to an older
 * `schemaVersion` while the server runs is `unsupported` (Rule 01a1144e-4fcf-7b8a-8978-73b1a0cc31f4),
 * so a write is refused with `workspace.schema_unsupported` and nothing is written. 原本以 Review
 * 回覆和正式擷取驗證；它們隨後續階段的程式碼移出版控（D188），改用留下的 Access presets 寫入。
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
	const persistence = new FileNativePersistence({ root, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY })
	await createCurrentWorkspace(persistence, { i18n: { defaultLocale: 'en-US' }, viewports: { desktop: { dimensions: { width: 1280, height: 800 } } }, themes: { light: {} } })
	const app = createWorkspaceApplicationSession(persistence)
	const presets = await app.readAccessPresets()
	if (!presets.revision) throw new Error('fixture')
	await writeManifest(root, { schemaVersion: 5, i18n: { defaultLocale: 'en-US' }, viewports: { desktop: { dimensions: { width: 1280, height: 800 } } }, themes: { light: {} } })
	return { root, app, presetsRevision: presets.revision, presets: presets.resource?.presets ?? [] }
}

describe('a manifest downgraded while the server runs (Discussion #231, Change 1.2)', () => {
	it('refuses an Access presets write with workspace.schema_unsupported over HTTP (422) and writes nothing', async () => {
		const { root, app, presetsRevision, presets } = await downgradedWhileRunning()
		const before = await tree(root)
		const owner = scoped(app, testMember({ nickname: 'mei', kind: 'human', preset: 'owner', credential: 'session' }))
		const write = await updateAccessPresetsForHttp(owner, { expectedRevision: presetsRevision, presets })
		expect(write.status).toBe(422)
		expect(JSON.stringify(write.body)).toContain('workspace.schema_unsupported')
		expect(JSON.stringify(write.body)).not.toContain('migrat')
		expect(await tree(root)).toEqual(before)
	})
})
