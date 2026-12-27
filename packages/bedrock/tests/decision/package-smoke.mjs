import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { build } from 'vite'

const directory = fileURLToPath(new URL('../..', import.meta.url))
const fixtures = join(directory, 'tests/decision/consumer')
const temporary = mkdtempSync(join(tmpdir(), 'bedrock-decision-consumer-'))
const consumer = join(temporary, 'consumer')
function print(...args) {
	process.stdout.write(`${args.join(' ')}\n`)
}
function run(command, args, cwd = directory) {
	return execFileSync(command, args, { cwd, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] })
}
function bundleSize(directory) {
	const assets = readdirSync(join(directory, 'assets'))
		.filter(file => file.endsWith('.js'))
	const code = assets.map(file => readFileSync(join(directory, 'assets', file), 'utf8'))
		.join('\n')
	return { code, bytes: Buffer.byteLength(code), gzip: gzipSync(code).length }
}
function pack() {
	run('pnpm', ['pack', '--pack-destination', temporary])
	const tarballs = readdirSync(temporary)
		.filter(file => file.endsWith('.tgz'))
	assert.equal(tarballs.length, 1)
	return join(temporary, tarballs[0])
}
async function main() {
	try {
		const provided = process.env.BEDROCK_SMOKE_TARBALL
		const tarball = provided ? resolve(provided) : pack()
		const installed = join(consumer, 'node_modules/bedrock')
		mkdirSync(installed, { recursive: true })
		run('tar', ['-xzf', tarball, '-C', installed, '--strip-components=1'])
		const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'))
		assert.equal(manifest.name, 'bedrock')
		assert.equal(readFileSync(join(installed, 'LICENSE'), 'utf8'), readFileSync(join(directory, 'LICENSE'), 'utf8'))
		assert.equal(manifest.sideEffects, false)
		assert.deepEqual(Object.keys(manifest.exports), ['./lifecycle', './lifecycle/vue', './lifecycle/schema.json', './decision', './expression', './transitions'])
		assert.equal(Object.keys(manifest.dependencies ?? {}).length, 0)
		copyFileSync(join(fixtures, 'runtime.mjs'), join(consumer, 'runtime.mjs'))
		copyFileSync(join(fixtures, 'types.mts'), join(consumer, 'types.mts'))
		writeFileSync(join(consumer, 'package.json'), JSON.stringify({ type: 'module', private: true }))
		for (const executable of [process.execPath, ...(process.env.BEDROCK_NODE22 ? [process.env.BEDROCK_NODE22] : [])]) {
			assert.match(run(executable, ['runtime.mjs'], consumer), /VERDIFOLD_CONSUMER_PASS/)
			print('Packed Node consumer:', run(executable, ['--version'])
				.trim())
		}
		run('pnpm', ['exec', 'tsc', '--ignoreConfig', '--strict', '--noEmit', '--target', 'ES2022', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', join(consumer, 'types.mts')])
		print('Packed TypeScript consumer: positive and negative contracts passed')
		run('pnpm', ['exec', 'publint', installed])
		writeFileSync(join(consumer, 'index.html'), '<!doctype html><body><script type="module" src="./runtime.mjs"></script></body>')
		await build({ root: consumer, configFile: false, base: './', build: { target: 'es2022', outDir: 'full' }, logLevel: 'error' })
		writeFileSync(join(consumer, 'schema.mjs'), 'import { decisionSchema } from \'bedrock/decision\'; document.body.textContent = JSON.stringify(decisionSchema)')
		writeFileSync(join(consumer, 'index.html'), '<!doctype html><body><script type="module" src="./schema.mjs"></script></body>')
		await build({ root: consumer, configFile: false, base: './', build: { target: 'es2022', outDir: 'schema' }, logLevel: 'error' })
		const full = bundleSize(join(consumer, 'full'))
		const schema = bundleSize(join(consumer, 'schema'))
		assert(full.code.includes('VERIFICATION_LIMIT'))
		assert(!schema.code.includes('VERIFICATION_LIMIT'))
		assert(!schema.code.includes('ANALYSIS_INCOMPLETE'))
		assert(schema.bytes < full.bytes)
		// decision 的使用端不會載入 lifecycle 的程式。
		assert(!full.code.includes('UNREACHABLE_SNAPSHOT'))
		print('Browser bundles:', JSON.stringify({ full: { bytes: full.bytes, gzip: full.gzip }, schema: { bytes: schema.bytes, gzip: schema.gzip } }))
		const chromium = process.env.BEDROCK_CHROMIUM
		if (chromium) {
			const dom = run(chromium, ['--headless', '--no-sandbox', '--disable-gpu', '--allow-file-access-from-files', '--disable-dev-shm-usage', '--dump-dom', pathToFileURL(join(consumer, 'full/index.html')).href])
			assert.match(dom, /<body>VERDIFOLD_CONSUMER_PASS<\/body>/)
			print('Packed Chromium consumer:', run(chromium, ['--version'])
				.trim())
		}
		else {
			print('Chromium not run (set BEDROCK_CHROMIUM to the executable)')
		}
	}
	finally {
		rmSync(temporary, { recursive: true, force: true })
	}
}
main()
	.catch((error) => {
		console.error(error)
		process.exitCode = 1
	})
