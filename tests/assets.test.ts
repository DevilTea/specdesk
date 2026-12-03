import { execFileSync } from 'node:child_process'
import { chmod, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { assetDigest, base64DecodedLength, decodeStrictBase64, detectSignatureMediaType, normalizeAssetName, normalizeMediaType } from '../src/domain/assets'
import { MCP_TOOLS, toolListed, type McpCallContext } from '../src/mcp/tools'
import { classifyAssetPath, resourceUnitOfPath } from '../src/persistence/assets'
import { FileNativePersistence, type PersistenceFaultPoint } from '../src/persistence'
import { ASSET_MAX_BYTES_CEILING, loadPlatformConfig, PlatformConfigError } from '../src/platform/config'
import { expandConflictsToResources, withWholeAssets } from '../src/platform/git/branch-merge'
import { MCP_BODY_MAX_BYTES } from '../src/server/mcp-http'
import { ChangeSetGitError, ensureVerbatimAttributes } from '../src/platform/git/change-sets'
import { withGitSession } from '../src/platform/git/isolated-git'
import { attributePattern, verbatimAttributes } from '../src/platform/git/operations'
import { PRODUCT_WORKSPACE_SCHEMA_POLICY } from '../src/product/workspace-schema'
import { crashImage, listFiles, makeStorageProject } from './support/storage-project'

// 驗收依據（P1-07，docs/plan/phase-1.md）：Asset 的上傳、替換、軟刪除；替換後同一個 ID 的內容更新；單檔大小上限是平台設定（D249）。
// 不變量：20 §2、§8（`assets/<id>/`，二進位檔，不用 Git LFS）、20 §7（跨檔寫入走交易日誌）、D57、D134（ID 由引擎配發）、D58（軟刪除保留
// 資料、可以復原）、D176（以資源為單位判斷衝突）、D154（有任何一個內容分類的撰寫權限就能寫）、24 §1（Asset 的寫入工具）。
// 這一檔不碰資料庫；變更集、核准和 merge 在 tests/platform-projects-assets.test.ts。

const cleanup: string[] = []

afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

const PNG = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
const ID = '01936b3e-7d2a-7c4e-8f00-0000000000a1'

describe('the Asset content model', () => {
	it('normalizes the name and the media type, and refuses what cannot be one line or a type/subtype', () => {
		expect(normalizeAssetName('  logo.png  ')).toBe('logo.png')
		expect(normalizeAssetName('')).toBeUndefined()
		expect(normalizeAssetName('a\nb')).toBeUndefined()
		expect(normalizeAssetName('x'.repeat(201))).toBeUndefined()
		// 落單的 surrogate（不是合法的 Unicode，`encodeURIComponent` 會丟錯）和雙向文字的覆寫、隔離控制字元都不接受；成對的 surrogate 可以。
		for (const name of ['a\uD800b', 'logo\uDC00.png', 'x\u202Egnp.exe', 'a\u202Ab', 'a\u2066b', 'a\u2069b'])
			expect(normalizeAssetName(name), JSON.stringify(name)).toBeUndefined()
		expect(normalizeAssetName('笑😀.png')).toBe('笑😀.png')
		expect(normalizeMediaType('Image/PNG')).toBe('image/png')
		expect(normalizeMediaType('image/png; charset=binary')).toBeUndefined()
		expect(normalizeMediaType('png')).toBeUndefined()
	})

	it('decodes only strict standard base64 and tells the decoded size before decoding', () => {
		expect(base64DecodedLength('AAAA')).toBe(3)
		expect(base64DecodedLength('AA==')).toBe(1)
		expect(base64DecodedLength('AAA')).toBeUndefined()
		expect(decodeStrictBase64(PNG.toString('base64'))).toEqual(PNG)
		// 合法的嚴格 base64 從長度算出的位元組數就是解碼的結果（服務只用它判斷大小上限）。
		for (const size of [1, 2, 3, 4, 5, 1023, 1024, 1025]) expect(base64DecodedLength(Buffer.alloc(size, 7).toString('base64')), String(size)).toBe(size)
		// 空白、URL-safe 字元、多餘的位元都拒絕：同一份內容只有一種寫法。
		expect(decodeStrictBase64('AA AA')).toBeUndefined()
		expect(decodeStrictBase64('-_-_')).toBeUndefined()
		expect(decodeStrictBase64('AB==')).toBeUndefined()
		expect(decodeStrictBase64('AA=A')).toBeUndefined()
		// 最大的 Asset（上限的上限）和更大的字串都不會讓檢查本身失敗（回溯的正規表示式在 4.47M 字元左右丟 RangeError）。
		const largest = Buffer.alloc(ASSET_MAX_BYTES_CEILING, 0xAB)
		expect(decodeStrictBase64(largest.toString('base64'))?.length).toBe(ASSET_MAX_BYTES_CEILING)
		expect(decodeStrictBase64(Buffer.alloc(4_000_000, 1).toString('base64'))?.length).toBe(4_000_000)
		expect(decodeStrictBase64(`${'A'.repeat(6_000_000)}A A`)).toBeUndefined()
	})

	it('recognizes common signatures so a declared type cannot hide the real one, and nothing else', () => {
		expect(detectSignatureMediaType(PNG)).toBe('image/png')
		expect(detectSignatureMediaType(Buffer.from('%PDF-1.7'))).toBe('application/pdf')
		expect(detectSignatureMediaType(Buffer.from('\uFEFF<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>'))).toBe('image/svg+xml')
		expect(detectSignatureMediaType(Buffer.from('<html><script>alert(1)</script></html>'))).toBeUndefined()
		expect(detectSignatureMediaType(Buffer.from([0x50, 0x4B, 0x03, 0x04]))).toBeUndefined()
	})
})

describe('the Asset layout (20 §2, §8)', () => {
	it('maps exactly assets/<UUIDv7>/asset.json and assets/<UUIDv7>/content to one asset resource', () => {
		expect(classifyAssetPath(`assets/${ID}/asset.json`)).toEqual({ kind: 'asset', key: ID })
		expect(classifyAssetPath(`assets/${ID}/content`)).toEqual({ kind: 'asset', key: ID })
		// 其他名稱、其他層級、不是 UUIDv7 的資料夾都不是 Asset：變更集改到它們時照樣對不到分類（fail closed）。
		for (const path of [`assets/${ID}/evil.html`, `assets/${ID}`, `assets/${ID}/x/content`, 'assets/not-a-uuid/content', `assets/${ID.toUpperCase()}/content`, `other/${ID}/content`, `assets/${ID}/content/..`])
			expect(classifyAssetPath(path), path).toBeUndefined()
		expect(resourceUnitOfPath(`assets/${ID}/content`)).toBe(resourceUnitOfPath(`assets/${ID}/asset.json`))
		expect(resourceUnitOfPath('workspace.json')).not.toBe(resourceUnitOfPath(`assets/${ID}/asset.json`))
	})

	it('treats a conflict on one file of an Asset as a conflict on the whole Asset (D176), and changes nothing for one-file resources', () => {
		const meta = `.specdesk/assets/${ID}/asset.json`
		const content = `.specdesk/assets/${ID}/content`
		const other = '.specdesk/notes/01936b3e-7d2a-7c4e-8f00-0000000000b2.json'
		expect(expandConflictsToResources({ workspacePath: '.specdesk', conflicted: [meta], apply: [content, other] })).toEqual({ conflicted: [meta, content], apply: [other] })
		expect(expandConflictsToResources({ workspacePath: '.specdesk', conflicted: ['.specdesk/workspace.json'], apply: [content, other] })).toEqual({ conflicted: ['.specdesk/workspace.json'], apply: [content, other] })
		// 巢狀的 Workspace 路徑也一樣；Workspace 以外剛好叫 `assets/<id>/` 的檔案不是 Asset，不跟著擴大。
		expect(expandConflictsToResources({ workspacePath: 'docs/spec', conflicted: [`docs/spec/assets/${ID}/content`], apply: [`docs/spec/assets/${ID}/asset.json`, `assets/${ID}/asset.json`] })).toEqual({ conflicted: [`docs/spec/assets/${ID}/content`, `docs/spec/assets/${ID}/asset.json`], apply: [`assets/${ID}/asset.json`] })
		expect(expandConflictsToResources({ workspacePath: 'docs/spec', conflicted: [`assets/${ID}/content`], apply: [`assets/${ID}/asset.json`] })).toEqual({ conflicted: [`assets/${ID}/content`], apply: [`assets/${ID}/asset.json`] })
		expect(withWholeAssets({ workspacePath: 'docs/spec', apply: [`docs/spec/assets/${ID}/content`, `assets/${ID}/content`] })).toEqual([`docs/spec/assets/${ID}/content`, `assets/${ID}/content`, `docs/spec/assets/${ID}/asset.json`])
	})

	it('keeps collections out of the Asset directory and the asset kind', async () => {
		const project = await makeStorageProject(cleanup)
		expect(() => project.open(project.repo, { collections: [{ kind: 'asset', directory: 'pictures' }] })).toThrow(TypeError)
		expect(() => project.open(project.repo, { collections: [{ kind: 'picture', directory: 'assets' }] })).toThrow(TypeError)
		expect(() => project.open(project.repo, { collections: [{ kind: 'picture', directory: 'assets/pictures' }] })).toThrow(TypeError)
	})
})

describe('the Asset store in the storage engine', () => {
	it('creates an Asset as two files with an engine-assigned ID, the size and digest it computed, and the metadata revision', async () => {
		const project = await makeStorageProject(cleanup)
		const engine = project.open(project.repo)
		const created = await engine.assets.create({ name: 'logo.png', mediaType: 'image/png', content: PNG })
		const directory = join(project.repo, '.specdesk', 'assets', created.id)
		expect(await listFiles(directory)).toEqual(['asset.json', 'content'])
		expect(await readFile(join(directory, 'content'))).toEqual(PNG)
		// asset.json：pretty-printed、key 排序（D59），帶引擎管理的 id。
		expect(await readFile(join(directory, 'asset.json'), 'utf8')).toBe(`${JSON.stringify({ digest: assetDigest(PNG), id: created.id, mediaType: 'image/png', name: 'logo.png', size: PNG.length }, null, 2)}\n`)
		expect(engine.classifyResourcePath(`assets/${created.id}/content`)).toEqual({ kind: 'asset', key: created.id })
		const read = await engine.assets.read(created.id)
		expect(read).toEqual({ id: created.id, deleted: false, metadata: { name: 'logo.png', mediaType: 'image/png', size: PNG.length, digest: assetDigest(PNG) }, revision: created.revision })
		expect((await engine.assets.readContent(created.id))?.content).toEqual(PNG)
		expect(await engine.assets.list()).toEqual([read])
	})

	it('replaces the content under the same ID with a new revision, refuses a stale revision, and reports one commit per Asset', async () => {
		const project = await makeStorageProject(cleanup)
		const engine = project.open(project.repo)
		const created = await engine.assets.create({ name: 'logo.png', mediaType: 'image/png', content: PNG })
		const commits: unknown[] = []
		engine.onCanonicalCommit(changes => commits.push(changes))
		const next = Buffer.from('%PDF-1.7 new content')
		const replaced = await engine.assets.replace({ id: created.id, expectedRevision: created.revision, mediaType: 'application/pdf', content: next, name: 'logo.pdf' })
		expect(replaced.ok).toBe(true)
		const revision = (replaced as { revision: string }).revision
		expect(revision).not.toBe(created.revision)
		expect((await engine.assets.readContent(created.id))).toMatchObject({ content: next, asset: { metadata: { name: 'logo.pdf', mediaType: 'application/pdf', size: next.length, digest: assetDigest(next) }, revision } })
		// 一次提交只報一次這個 Asset，revision 是 asset.json 的（P1-13 的 Impact 照它判斷被改到）。
		expect(commits).toEqual([[{ kind: 'asset', key: created.id, revision }]])
		expect(await engine.assets.replace({ id: created.id, expectedRevision: created.revision, mediaType: 'image/png', content: PNG })).toEqual({ ok: false, conflict: { code: 'revision_conflict', currentRevision: revision } })
		// 名稱沒給時保留。
		const renamedKept = await engine.assets.replace({ id: created.id, expectedRevision: revision as never, mediaType: 'image/png', content: PNG })
		expect((await engine.assets.read(created.id))?.metadata.name).toBe('logo.pdf')
		expect(renamedKept.ok).toBe(true)
	})

	it('soft-deletes by marking asset.json only, keeps the content, hides it from the list and restores it (D58)', async () => {
		const project = await makeStorageProject(cleanup)
		const engine = project.open(project.repo)
		const created = await engine.assets.create({ name: 'logo.png', mediaType: 'image/png', content: PNG })
		const removed = await engine.assets.delete({ id: created.id, expectedRevision: created.revision })
		expect(removed.ok).toBe(true)
		const deletedRevision = (removed as { revision: string }).revision as never
		expect(await engine.assets.list()).toEqual([])
		expect(await engine.assets.list({ includeDeleted: true })).toMatchObject([{ id: created.id, deleted: true }])
		expect(await readFile(join(project.repo, '.specdesk', 'assets', created.id, 'content'))).toEqual(PNG)
		await expect(engine.assets.replace({ id: created.id, expectedRevision: deletedRevision, mediaType: 'image/png', content: PNG })).rejects.toMatchObject({ code: 'persistence.resource_deleted' })
		await expect(engine.assets.delete({ id: created.id, expectedRevision: deletedRevision })).rejects.toMatchObject({ code: 'persistence.resource_deleted' })
		const restored = await engine.assets.restore({ id: created.id, expectedRevision: deletedRevision })
		expect(restored.ok).toBe(true)
		expect(await engine.assets.read(created.id)).toMatchObject({ deleted: false, revision: created.revision })
		await expect(engine.assets.restore({ id: created.id, expectedRevision: created.revision })).rejects.toMatchObject({ code: 'persistence.resource_not_deleted' })
	})

	it('refuses to hand out content that does not match the recorded size and digest', async () => {
		const project = await makeStorageProject(cleanup)
		const engine = project.open(project.repo)
		const created = await engine.assets.create({ name: 'logo.png', mediaType: 'image/png', content: PNG })
		await writeFile(join(project.repo, '.specdesk', 'assets', created.id, 'content'), Buffer.from('tampered'))
		await expect(engine.assets.readContent(created.id)).rejects.toMatchObject({ code: 'persistence.invalid_resource', diagnostics: [{ code: 'asset.content_mismatch' }] })
		// 中繼資料照樣讀得到（列表不讀內容）。
		expect(await engine.assets.read(created.id)).toMatchObject({ id: created.id })
	})

	it('rolls back both files when a replacement crashes between them (20 §7)', async () => {
		const project = await makeStorageProject(cleanup)
		const engine = project.open(project.repo)
		const created = await engine.assets.create({ name: 'logo.png', mediaType: 'image/png', content: PNG })
		const image = crashImage(project.base, 'asset')
		const crashing: FileNativePersistence = project.open(project.repo, {
			async fault(point: PersistenceFaultPoint, details) {
				// 第一個檔案（排序後是 asset.json）已經套用、內容還沒寫：崩潰。
				if (point !== 'transaction.after_apply' || details.index !== 0 || image.captured) return
				await image.capture(join(project.repo, '.specdesk'), crashing.stateDirectory)
				throw new Error('simulated crash')
			},
		})
		await crashing.assets.replace({ id: created.id, expectedRevision: created.revision, mediaType: 'application/pdf', content: Buffer.from('%PDF-1.7') }).catch(() => undefined)
		await image.restore()
		const reopened = project.open(project.repo)
		expect(await reopened.recover()).toMatchObject({ rolledBack: 1 })
		expect(await reopened.assets.readContent(created.id)).toMatchObject({ content: PNG, asset: { revision: created.revision } })
	})

	it('assigns IDs itself and never lets a caller name a path', async () => {
		const project = await makeStorageProject(cleanup)
		const engine = new FileNativePersistence({ worktreeRoot: project.repo, dataDirectory: project.dataDirectory, schemaPolicy: PRODUCT_WORKSPACE_SCHEMA_POLICY, generateId: () => ID })
		expect((await engine.assets.create({ name: '../../etc/passwd', mediaType: 'text/plain', content: Buffer.from('x') })).id).toBe(ID)
		expect(await listFiles(join(project.repo, '.specdesk', 'assets'))).toEqual([`${ID}/asset.json`, `${ID}/content`])
		await expect(engine.assets.create({ name: 'again', mediaType: 'text/plain', content: Buffer.from('y') })).rejects.toMatchObject({ code: 'persistence.resource_exists' })
		await expect(engine.assets.read('../workspace')).rejects.toMatchObject({ code: 'persistence.invalid_identity' })
	})
})

describe('the Asset size limit is a platform setting (D249)', () => {
	const key = Buffer.from('0123456789abcdefABCDEF0123456789').toString('base64')
	it('defaults to 2 MiB and accepts a value up to what one MCP request can carry as base64', () => {
		expect(loadPlatformConfig({ SPECDESK_SECRET_KEY: key }).policy.assetMaxBytes).toBe(2 * 1024 * 1024)
		expect(loadPlatformConfig({ SPECDESK_SECRET_KEY: key, SPECDESK_ASSET_MAX_BYTES: String(ASSET_MAX_BYTES_CEILING) }).policy.assetMaxBytes).toBe(ASSET_MAX_BYTES_CEILING)
		expect(() => loadPlatformConfig({ SPECDESK_SECRET_KEY: key, SPECDESK_ASSET_MAX_BYTES: String(ASSET_MAX_BYTES_CEILING + 1) })).toThrow(PlatformConfigError)
		expect(() => loadPlatformConfig({ SPECDESK_SECRET_KEY: key, SPECDESK_ASSET_MAX_BYTES: '100' })).toThrow(PlatformConfigError)
		// 上限的上限放得進一個 MCP 請求：base64 加上 64 KiB 的 JSON-RPC 外殼不超過 body 的上限。
		expect(Math.ceil(ASSET_MAX_BYTES_CEILING / 3) * 4 + 64 * 1024).toBeLessThanOrEqual(MCP_BODY_MAX_BYTES)
	})
})

describe('the Asset MCP tools (24 §1)', () => {
	function context(permissions: readonly string[]): McpCallContext {
		const keys = permissions as McpCallContext['identity']['permissions']
		return {
			projectId: 'project-1',
			slug: 'demo',
			actor: { kind: 'account', accountId: 'account-1', via: { tokenId: 'token-1', projectId: 'project-1', permissions: keys } },
			identity: { tokenId: 'token-1', type: 'agent', name: 'Agent', projectId: 'project-1', account: { id: 'account-1', username: 'mei', displayName: 'Mei' }, roleIds: null, memberRoleIds: [], permissions: keys, expiresAt: Date.now() + 60_000 },
			state: { phase: 'ready', archived: false, credentialsFailed: false, deleted: false },
			modules: [],
		}
	}
	const byName = (name: string) => MCP_TOOLS.find(item => item.name === name)!

	it('lists the write tools to a token with any write permission, including only topic.write (D154), and the reads to everyone', () => {
		for (const name of ['upload_asset', 'replace_asset', 'rename_asset', 'delete_asset', 'restore_asset']) {
			expect(toolListed(byName(name), context(['topic.write'])), name).toBe(true)
			expect(toolListed(byName(name), context([])), name).toBe(false)
		}
		for (const name of ['list_assets', 'get_asset']) expect(toolListed(byName(name), context([])), name).toBe(true)
	})

	it('takes the change set and keeps the payload to the documented fields', () => {
		const upload = byName('upload_asset').input
		expect(upload.safeParse({ changeSetId: 'c', name: 'a', mediaType: 'image/png', contentBase64: 'AAAA' }).success).toBe(true)
		expect(upload.safeParse({ name: 'a', mediaType: 'image/png', contentBase64: 'AAAA' }).success).toBe(false)
		expect(upload.safeParse({ changeSetId: 'c', name: 'a', mediaType: 'image/png', contentBase64: 'AAAA', path: '../x' }).success).toBe(false)
		expect((byName('replace_asset').input.shape as Record<string, z.ZodType>).expectedRevision).toBeDefined()
	})
})

describe('the verbatim attributes cover exactly the Workspace (20 §8)', () => {

	it('back-fills only the attributes file from a worktree, idempotently, and classifies a permission failure as local configuration (D215)', async () => {
		const project = await makeStorageProject(cleanup)
		const worktree = await project.worktree('backfill')
		const info = join(project.repo, '.git', 'info')
		const attributes = join(info, 'attributes')
		await rm(attributes, { force: true })
		const manifest = await readFile(join(worktree, '.specdesk', 'workspace.json'))
		await withGitSession({ kind: 'none' }, async (session) => {
			// worktree 的 `.git` 是指回 clone 的檔案：補寫的是 clone 共用的 info/attributes，worktree 的檔案不動。
			await ensureVerbatimAttributes(session, worktree, '.specdesk')
			expect(await readFile(attributes, 'utf8')).toBe(verbatimAttributes('.specdesk'))
			expect(await readFile(join(worktree, '.specdesk', 'workspace.json'))).toEqual(manifest)
			await ensureVerbatimAttributes(session, worktree, '.specdesk')
			expect(await readFile(attributes, 'utf8')).toBe(verbatimAttributes('.specdesk'))
			// 寫不進去（本機的權限）：和其他 git 操作一樣是 localConfiguration，不是一般的錯誤（25 §2〔推得：D215〕）。
			await rm(attributes)
			await chmod(info, 0o500)
			try {
				const failure = await ensureVerbatimAttributes(session, worktree, '.specdesk').then(() => undefined, (error: unknown) => error)
				expect(failure).toBeInstanceOf(ChangeSetGitError)
				expect((failure as ChangeSetGitError).localConfiguration).toBe(true)
			}
			finally {
				await chmod(info, 0o700)
			}
		})
	})
	it('unsets the content conversions for every file in the Workspace and nothing outside it, whatever characters the path has', async () => {
		const project = await makeStorageProject(cleanup)
		const repo = project.repo
		await writeFile(join(repo, '.gitattributes'), '* text eol=crlf filter=evil\n')
		for (const workspacePath of ['.specdesk', 'docs/spec', 'my spec', 'a*b', 'x[1]', 'q"t', 'h#ash', 'w?']) {
			await writeFile(join(repo, '.git', 'info', 'attributes'), verbatimAttributes(workspacePath))
			const attributes = (path: string) => execFileSync('git', ['check-attr', 'text', 'eol', 'filter', '--', path], { cwd: repo, encoding: 'utf8' })
			const inside = attributes(`${workspacePath}/assets/${ID}/content`)
			// check-attr 會把特殊字元的路徑加上引號，所以只看每一行的屬性。
			expect(inside.trim().split('\n').map(line => line.replace(/^.*: (\w+): (\w+)$/u, '$1=$2')), workspacePath).toEqual(['text=unset', 'eol=unset', 'filter=unset'])
			// Workspace 以外（包括名稱只差一點的資料夾和 glob 會誤配的名稱）照 repo 的設定。
			for (const outside of ['README.md', `${workspacePath}x/file`, 'aXb/file', 'x1/file', 'wz/file', `nested/${workspacePath}/file`])
				expect(attributes(outside).split('\n')[0], `${workspacePath} vs ${outside}`).toMatch(/: text: set$/u)
		}
		expect(attributePattern('.specdesk')).toBe('/.specdesk/**')
	})
})
