import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

assert(process.argv.length === 2, 'Usage: ci-packages.mjs')
const toolingRoot = fileURLToPath(new URL('..', import.meta.url))
const work = mkdtempSync(join(tmpdir(), 'ci-packages-'))

function run(command, args, cwd) {
	execFileSync(command, args, { cwd, stdio: 'inherit', timeout: 240_000 })
}

// 呼叫端已經 build 好 bedrock。只打包一次，lifecycle 和 decision 的使用端都用同一個 tarball。
try {
	run('pnpm', ['pack', '--pack-destination', work], join(toolingRoot, 'bedrock'))
	const files = readdirSync(work)
		.filter(file => file.endsWith('.tgz'))
	assert.equal(files.length, 1, 'Expected exactly one bedrock tarball')
	run(process.execPath, [join(toolingRoot, 'scripts/verify-tarball.mjs'), join(work, files[0])], toolingRoot)
}
finally {
	rmSync(work, { recursive: true, force: true })
}
