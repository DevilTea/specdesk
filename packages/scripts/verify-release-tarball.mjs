import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import process from 'node:process'
import { packageEntry, packageVersion, workspaceRoot } from './release-package.ts'

const [id, path, ...extra] = process.argv.slice(2)
assert(id && path && extra.length === 0, 'Expected package ID and exact tarball path.')
const tarball = resolve(path)
const entry = packageEntry(id)
const directory = join(workspaceRoot, entry.directory)
// Package tooling (publint, tsc, the Merifold consumer contract) lives in the packages/ tooling workspace.
// The deviltea-labs root put these binaries on PATH for every package script; pnpm only adds the package's own
// and the repository root's node_modules/.bin, so the consumer contracts get the tooling binaries explicitly.
const toolingRoot = join(workspaceRoot, 'packages')
const toolingPath = [join(toolingRoot, 'node_modules', '.bin'), process.env.PATH].filter(Boolean)
	.join(delimiter)

function json(path) {
	return JSON.parse(readFileSync(path, 'utf8'))
}

function run(command, args, cwd = workspaceRoot, env = {}) {
	execFileSync(command, args, {
		cwd,
		env: { ...process.env, PATH: toolingPath, ...env },
		stdio: 'inherit',
		timeout: 240_000,
	})
}

const packed = JSON.parse(execFileSync('tar', ['-xOf', tarball, 'package/package.json'], { encoding: 'utf8' }))
assert.equal(packed.name, entry.name)
assert.equal(packed.version, packageVersion(id))
assert.deepEqual(packed.exports, json(join(directory, 'package.json')).exports)
run('pnpm', ['exec', 'publint', 'run', tarball], toolingRoot)

// Existing consumer contracts can consume the exact artifact that will be published.
switch (id) {
	case 'merifold':
		run(process.execPath, ['scripts/test-fsm-package.mjs'], toolingRoot, { MERIFOLD_SMOKE_TARBALL: tarball })
		break
	case 'verdifold':
		run(process.execPath, ['tests/package-smoke.mjs'], directory, { VERDIFOLD_SMOKE_TARBALL: tarball })
		break
	default:
		throw new Error(`No packed consumer validation for ${id}.`)
}
console.log(`Verified exact release tarball for ${packed.name}@${packed.version}.`)
