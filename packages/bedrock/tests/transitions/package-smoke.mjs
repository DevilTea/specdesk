import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'vite'

// bedrock/transitions 打包後的使用端檢查：在 workspace 外解開 tarball，檢查 export、型別契約、Node 執行（含 BEDROCK_NODE22），
// 瀏覽器 bundle 不帶其他模組的程式（BEDROCK_CHROMIUM 時另外在 Chromium 執行）。
const directory = fileURLToPath(new URL('../..', import.meta.url))
const fixtures = join(directory, 'tests/transitions/consumer')
const temporary = mkdtempSync(join(tmpdir(), 'bedrock-transitions-consumer-'))
const consumer = join(temporary, 'consumer')
function print(...args) {
	process.stdout.write(`${args.join(' ')}\n`)
}
function run(command, args, cwd = directory) {
	return execFileSync(command, args, { cwd, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'] })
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
		assert.deepEqual(manifest.exports['./transitions'], { types: './dist/transitions/index.d.mts', import: './dist/transitions/index.mjs' })
		copyFileSync(join(fixtures, 'runtime.mjs'), join(consumer, 'runtime.mjs'))
		copyFileSync(join(fixtures, 'types.mts'), join(consumer, 'types.mts'))
		writeFileSync(join(consumer, 'package.json'), JSON.stringify({ type: 'module', private: true }))
		for (const executable of [process.execPath, ...(process.env.BEDROCK_NODE22 ? [process.env.BEDROCK_NODE22] : [])]) {
			assert.match(run(executable, ['runtime.mjs'], consumer), /BEDROCK_TRANSITIONS_CONSUMER_PASS/)
			print('Packed transitions Node consumer:', run(executable, ['--version'])
				.trim())
		}
		run('pnpm', ['exec', 'tsc', '--ignoreConfig', '--strict', '--noEmit', '--target', 'ES2022', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', join(consumer, 'types.mts')])
		print('Packed transitions TypeScript consumer: positive and negative contracts passed')
		writeFileSync(join(consumer, 'index.html'), '<!doctype html><body><script type="module" src="./runtime.mjs"></script></body>')
		await build({ root: consumer, configFile: false, base: './', build: { target: 'es2022', outDir: 'full' }, logLevel: 'error' })
		const assets = join(consumer, 'full/assets')
		const code = readdirSync(assets)
			.filter(file => file.endsWith('.js'))
			.map(file => readFileSync(join(assets, file), 'utf8'))
			.join('\n')
		assert(code.includes('A transition system needs at least one start'))
		// transitions 的使用端不會載入其他模組的程式。
		assert(!code.includes('UNREACHABLE_SNAPSHOT'))
		assert(!code.includes('VERIFICATION_LIMIT'))
		assert(!code.includes('PROOF_UNSUPPORTED'))
		const chromium = process.env.BEDROCK_CHROMIUM
		if (chromium) {
			const dom = run(chromium, ['--headless', '--no-sandbox', '--disable-gpu', '--allow-file-access-from-files', '--disable-dev-shm-usage', '--dump-dom', pathToFileURL(join(consumer, 'full/index.html')).href])
			assert.match(dom, /<body>BEDROCK_TRANSITIONS_CONSUMER_PASS<\/body>/)
			print('Packed transitions Chromium consumer:', run(chromium, ['--version'])
				.trim())
		}
		else {
			print('Chromium not run for transitions (set BEDROCK_CHROMIUM to the executable)')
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
