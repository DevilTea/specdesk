import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { packageEntry, packageIds, workspaceRoot } from './release-package.ts'

assert(process.argv.length === 2, 'Usage: ci-packages.mjs')
const work = mkdtempSync(join(tmpdir(), 'ci-packages-'))

function run(command, args, cwd = workspaceRoot, env = {}) {
	execFileSync(command, args, { cwd, env: { ...process.env, ...env }, stdio: 'inherit', timeout: 240_000 })
}

// 呼叫端已經 build 好所有可發布的套件。每個套件只打包一次，
// 它所有獨立的使用端都用同一個 tarball。
try {
	for (const id of packageIds) {
		const directory = join(workspaceRoot, packageEntry(id).directory)
		const destination = join(work, id)
		mkdirSync(destination)
		run('pnpm', ['pack', '--pack-destination', destination], directory)
		const files = readdirSync(destination)
			.filter(file => file.endsWith('.tgz'))
		assert.equal(files.length, 1, `Expected exactly one tarball for ${id}`)
		const tarball = join(destination, files[0])
		run(process.execPath, ['packages/scripts/verify-release-tarball.mjs', id, tarball])
	}
}
finally {
	rmSync(work, { recursive: true, force: true })
}
