import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { buildStatus, inputHashes, manifestEntryFiles, STAMP_PATH, workspaceDependencies } from '../scripts/build.mjs'

// 建置一次就重用（測試執行最佳化）：scripts/build.mjs 記錄建置時的輸入 hash（build stamp）。pnpm check 只建置一次，
// test、smoke:package、smoke:server 用 --if-stale 重用；CI 的測試和 smoke job 下載 build job 的產物，用
// SPECDESK_REQUIRE_PREBUILT=1 確認產物和原始碼一致。這裡驗證：原始碼一改，stamp 就過期；只有確定不影響建置的路徑例外。

let root: string

function write(path: string, content: string) {
	mkdirSync(dirname(join(root, path)), { recursive: true })
	writeFileSync(join(root, path), content)
}

function writeStamp(stamp: Record<string, string>) {
	write(STAMP_PATH, JSON.stringify(stamp))
}

/** 兩個套件 package.json 宣告的建置產物。 */
function writeLibraryOutputs() {
	for (const file of ['lifecycle/index.mjs', 'lifecycle/index.d.mts', 'decision/index.mjs', 'decision/index.d.mts']) write(`packages/lib/dist/${file}`, 'built\n')
	write('packages/inner/dist/inner.mjs', 'built\n')
}

beforeEach(() => {
	root = mkdtempSync(join(process.env.TMPDIR!, 'build-stamp-'))
	execFileSync('git', ['init', '-q', root])
	write('.gitignore', 'node_modules/\n.output/\n.nuxt/\ndist\n')
	// lib 的形狀照 packages/bedrock：只有 exports（subpath、巢狀的 types/import 條件、指向原始檔的 JSON），是 devDependency。
	write('package.json', JSON.stringify({ name: 'app', dependencies: { other: '1.0.0' }, devDependencies: { lib: 'workspace:*' } }))
	write('packages/lib/package.json', JSON.stringify({
		name: 'lib',
		exports: {
			'./lifecycle': { types: './dist/lifecycle/index.d.mts', import: './dist/lifecycle/index.mjs' },
			'./lifecycle/schema.json': './schemas/lifecycle.json',
			'./decision': { types: './dist/decision/index.d.mts', import: './dist/decision/index.mjs' },
			'./features/*': './dist/features/*.mjs',
		},
		dependencies: { inner: 'workspace:^' },
	}))
	write('packages/lib/schemas/lifecycle.json', '{}\n')
	write('packages/inner/package.json', JSON.stringify({ name: 'inner', module: 'dist/inner.mjs' }))
	write('packages/unused/package.json', JSON.stringify({ name: 'unused', main: 'dist/unused.mjs' }))
	write('packages/lib/src/index.ts', 'export const lib = 1\n')
	write('app/app.vue', '<template />\n')
	write('src/index.ts', 'export const a = 1\n')
	write('tests/a.test.ts', 'test\n')
	write('docs/rfc/a.md', '# RFC\n')
	write('README.md', '# App\n')
	write('pnpm-workspace.yaml', 'packages: [packages/*]\n')
})

afterEach(() => {
	rmSync(root, { recursive: true, force: true })
})

describe('build stamp', () => {
	it('changes the app hash when any build input changes, including untracked and deleted files', () => {
		const before = inputHashes(root)!
		write('src/index.ts', 'export const a = 2\n')
		expect(inputHashes(root)!.app).not.toBe(before.app)
		write('src/index.ts', 'export const a = 1\n')
		expect(inputHashes(root)!.app).toBe(before.app)
		write('server/new-route.ts', 'export default 1\n')
		expect(inputHashes(root)!.app).not.toBe(before.app)
		rmSync(join(root, 'server'), { recursive: true })
		execFileSync('git', ['-C', root, 'add', '-A'])
		const tracked = inputHashes(root)!.app
		rmSync(join(root, 'app', 'app.vue'))
		expect(inputHashes(root)!.app).not.toBe(tracked)
	})

	it('ignores tests, documentation and root Markdown, which never reach the build output', () => {
		const before = inputHashes(root)!
		write('tests/a.test.ts', 'changed\n')
		write('tests/new.test.ts', 'new\n')
		write('docs/rfc/a.md', '# Changed\n')
		write('README.md', '# Changed\n')
		write('.github/workflows/ci.yml', 'name: CI\n')
		expect(inputHashes(root)).toEqual(before)
		write('app/README.md', 'not at the root\n')
		expect(inputHashes(root)!.app).not.toBe(before.app)
	})

	it('ignores files Git ignores, such as the build output itself', () => {
		const before = inputHashes(root)!
		write('.output/server/index.mjs', 'built\n')
		write('packages/lib/dist/lifecycle/index.mjs', 'built\n')
		write('node_modules/x/index.js', 'dependency\n')
		expect(inputHashes(root)).toEqual(before)
	})

	it('tracks the workspace packages separately from the app', () => {
		const before = inputHashes(root)!
		write('src/index.ts', 'export const a = 3\n')
		expect(inputHashes(root)!.packages).toBe(before.packages)
		write('packages/lib/src/index.ts', 'export const lib = 2\n')
		const after = inputHashes(root)!
		expect(after.packages).not.toBe(before.packages)
		expect(after.app).not.toBe(before.app)
	})

	it('finds the workspace packages the app depends on, transitively, without naming them', () => {
		expect(workspaceDependencies(root).map(({ directory }) => directory).sort()).toEqual(['packages/inner', 'packages/lib'])
	})

	it('reuses a build only when the stamp matches the sources and the outputs exist', () => {
		expect(buildStatus(root, 'app')).toMatchObject({ fresh: false, reason: expect.stringContaining('no app build stamp') })
		const hashes = inputHashes(root)!
		writeStamp(hashes)
		expect(buildStatus(root, 'app')).toMatchObject({ fresh: false, reason: expect.stringContaining('outputs are missing') })
		writeLibraryOutputs()
		expect(buildStatus(root, 'packages')).toMatchObject({ fresh: true })
		expect(buildStatus(root, 'app')).toMatchObject({ fresh: false })
		write('.output/server/index.mjs', 'built\n')
		expect(buildStatus(root, 'app')).toMatchObject({ fresh: false, reason: expect.stringContaining('outputs are missing') })
		write('.nuxt/tsconfig.json', '{}\n')
		expect(buildStatus(root, 'app')).toMatchObject({ fresh: true })
		write('src/index.ts', 'export const a = 4\n')
		expect(buildStatus(root, 'app')).toMatchObject({ fresh: false, reason: expect.stringContaining('older than the sources') })
		expect(buildStatus(root, 'packages')).toMatchObject({ fresh: true })
	})

	it('treats the build as stale when a workspace package lost its dist, even with a matching stamp', () => {
		writeStamp(inputHashes(root)!)
		writeLibraryOutputs()
		write('.output/server/index.mjs', 'built\n')
		write('.nuxt/tsconfig.json', '{}\n')
		expect(buildStatus(root, 'packages')).toMatchObject({ fresh: true })
		expect(buildStatus(root, 'app')).toMatchObject({ fresh: true })
		rmSync(join(root, 'packages', 'lib', 'dist'), { recursive: true })
		expect(buildStatus(root, 'packages')).toMatchObject({ fresh: false, reason: expect.stringContaining('outputs are missing') })
		expect(buildStatus(root, 'app')).toMatchObject({ fresh: false, reason: expect.stringContaining('outputs are missing') })
		writeLibraryOutputs()
		rmSync(join(root, 'packages', 'lib', 'dist', 'decision', 'index.d.mts'))
		expect(buildStatus(root, 'packages')).toMatchObject({ fresh: false })
	})

	it('lists the entry files of main, module, types and every exports condition', () => {
		expect(manifestEntryFiles({ main: 'dist/index.cjs', module: 'dist/index.mjs', types: 'dist/index.d.ts' })).toEqual(['dist/index.cjs', 'dist/index.d.ts', 'dist/index.mjs'])
		expect(manifestEntryFiles({ exports: './dist/index.mjs' })).toEqual(['./dist/index.mjs'])
		expect(manifestEntryFiles({ exports: { '.': { import: { types: './a.d.mts', default: './a.mjs' }, require: ['./a.cjs'] }, './x/*': './dist/x/*.mjs', './package.json': './package.json' } })).toEqual(['./a.cjs', './a.d.mts', './a.mjs', './package.json'])
	})

	it('cannot hash the sources outside a Git work tree', () => {
		const outside = mkdtempSync(join(process.env.SPECDESK_TEST_OUTSIDE_GIT_TMPDIR!, 'build-stamp-'))
		try {
			expect(inputHashes(outside)).toBeUndefined()
			expect(buildStatus(outside, 'app')).toMatchObject({ fresh: false, reason: expect.stringContaining('not a Git work tree') })
		}
		finally {
			rmSync(outside, { recursive: true, force: true })
		}
	})
})
