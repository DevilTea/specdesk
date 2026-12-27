import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

// 用法：node packages/scripts/verify-tarball.mjs <bedrock 的 tarball>
// bedrock 不發布（private，D310），但打包後要能在 workspace 外安裝、匯入和執行：檢查 manifest 和 exports、publint，
// 再對同一個 tarball 執行 lifecycle 和 decision 原本的 consumer contract，以及 expression 和 transitions 的使用端檢查。
const [path, ...extra] = process.argv.slice(2)
assert(path && extra.length === 0, 'Expected the exact bedrock tarball path.')
const tarball = resolve(path)
const toolingRoot = fileURLToPath(new URL('..', import.meta.url))
const directory = join(toolingRoot, 'bedrock')
// 套件的工具（publint、tsc、consumer contract 用的 vite）在 packages/ 的工具專案。pnpm 只把套件自己和 repo root
// 的 node_modules/.bin 放進 PATH，所以這裡明確把工具的 bin 加進 consumer contract 的 PATH。
const toolingPath = [join(toolingRoot, 'node_modules', '.bin'), process.env.PATH].filter(Boolean)
	.join(delimiter)

function json(path) {
	return JSON.parse(readFileSync(path, 'utf8'))
}

function run(command, args, cwd, env = {}) {
	execFileSync(command, args, {
		cwd,
		env: { ...process.env, PATH: toolingPath, ...env },
		stdio: 'inherit',
		timeout: 240_000,
	})
}

const manifest = json(join(directory, 'package.json'))
const packed = JSON.parse(execFileSync('tar', ['-xOf', tarball, 'package/package.json'], { encoding: 'utf8' }))
assert.equal(packed.name, 'bedrock')
assert.equal(packed.name, manifest.name)
assert.equal(packed.version, manifest.version)
assert.equal(packed.private, true)
assert.deepEqual(packed.exports, manifest.exports)
run('pnpm', ['exec', 'publint', 'run', tarball], toolingRoot)

// 既有的使用端契約直接使用同一個 tarball。
run(process.execPath, ['scripts/test-fsm-package.mjs'], toolingRoot, { BEDROCK_SMOKE_TARBALL: tarball })
run(process.execPath, ['tests/decision/package-smoke.mjs'], directory, { BEDROCK_SMOKE_TARBALL: tarball })
run(process.execPath, ['tests/expression/package-smoke.mjs'], directory, { BEDROCK_SMOKE_TARBALL: tarball })
run(process.execPath, ['tests/transitions/package-smoke.mjs'], directory, { BEDROCK_SMOKE_TARBALL: tarball })
console.log(`Verified the packed ${packed.name}@${packed.version} tarball.`)
