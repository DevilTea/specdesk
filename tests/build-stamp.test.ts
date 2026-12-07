import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { buildStatus, inputHashes, STAMP_PATH, workspaceDependencies } from '../scripts/build.mjs'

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

beforeEach(() => {
	root = mkdtempSync(join(process.env.TMPDIR!, 'build-stamp-'))
	execFileSync('git', ['init', '-q', root])
	write('.gitignore', 'node_modules/\n.output/\n.nuxt/\ndist\n')
	write('package.json', JSON.stringify({ name: 'app', dependencies: { lib: 'workspace:*', other: '1.0.0' } }))
	write('packages/lib/package.json', JSON.stringify({ name: 'lib', main: 'dist/index.mjs', dependencies: { inner: 'workspace:^' } }))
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
		write('packages/lib/dist/index.mjs', 'built\n')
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
		write('packages/lib/dist/index.mjs', 'built\n')
		write('packages/inner/dist/inner.mjs', 'built\n')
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
