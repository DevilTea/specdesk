import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const root = fileURLToPath(new URL('..', import.meta.url))
// pnpm workspace 的 root（packageManager、pnpm-workspace.yaml、.npmrc）是 repo 的 root。
const repository = fileURLToPath(new URL('../..', import.meta.url))
const pkg = resolve(root, 'bedrock')
const work = mkdtempSync(join(tmpdir(), 'bedrock-lifecycle-consumer-'))

function json(path) {
	return JSON.parse(readFileSync(path, 'utf8'))
}

function run(command, args, cwd) {
	execFileSync(command, args, {
		cwd,
		stdio: 'inherit',
		timeout: 120_000,
	})
}

function installConsumer(name, dependencies) {
	const consumer = join(work, name)
	mkdirSync(consumer)
	writeFileSync(join(consumer, 'package.json'), JSON.stringify({
		name,
		version: '0.0.0',
		private: true,
		type: 'module',
		packageManager: json(join(repository, 'package.json')).packageManager,
		dependencies,
	}, null, 2))
	writeFileSync(join(consumer, 'pnpm-workspace.yaml'), readFileSync(join(repository, 'pnpm-workspace.yaml')))
	writeFileSync(join(consumer, '.npmrc'), readFileSync(join(repository, '.npmrc')))
	const store = dirname(execFileSync('pnpm', ['store', 'path'], { cwd: root, encoding: 'utf8' })
		.trim())
	run('pnpm', ['install', '--prefer-offline', '--store-dir', store, '--ignore-scripts', '--strict-peer-dependencies'], consumer)
	const installed = join(consumer, 'node_modules/bedrock')
	const manifest = json(join(installed, 'package.json'))
	assert.deepEqual(manifest.exports, json(join(pkg, 'package.json')).exports)
	assert.equal(manifest.type, 'module')
	assert.equal(manifest.version, json(join(pkg, 'package.json')).version)
	assert.equal(existsSync(join(installed, 'src')), false)
	assert.deepEqual(manifest.dependencies ?? {}, {})
	assert.deepEqual(manifest.peerDependencies, { vue: '^3.5.0' })
	assert.deepEqual(manifest.peerDependenciesMeta, { vue: { optional: true } })
	for (const file of ['index.mjs', 'index.d.mts', 'vue.mjs', 'vue.d.mts'])
		assert.equal(existsSync(join(installed, 'dist/lifecycle', file)), true, file)
	const schemaPath = manifest.exports['./lifecycle/schema.json']
	assert.deepEqual(json(join(installed, schemaPath)), json(join(pkg, schemaPath)))
	writeFileSync(join(consumer, 'tsconfig.json'), JSON.stringify({
		compilerOptions: {
			module: 'NodeNext',
			target: 'ES2022',
			lib: ['ES2022', 'DOM'],
			strict: true,
			noUncheckedIndexedAccess: true,
			exactOptionalPropertyTypes: true,
			noEmit: true,
			types: [],
		},
		include: ['types.mts'],
	}, null, 2))
	return consumer
}

function verifyConsumer(consumer, types, runtime) {
	writeFileSync(join(consumer, 'types.mts'), readFileSync(join(root, 'scripts/fixtures', types)))
	writeFileSync(join(consumer, 'runtime.mjs'), readFileSync(join(root, 'scripts/fixtures', runtime)))
	run('pnpm', ['exec', 'tsc', '--project', join(consumer, 'tsconfig.json')], root)
	run(process.execPath, [join(consumer, 'runtime.mjs')], consumer)
}

try {
	const destination = join(work, 'pack')
	mkdirSync(destination)
	const supplied = process.env.BEDROCK_SMOKE_TARBALL
	if (supplied)
		copyFileSync(resolve(supplied), join(destination, 'bedrock.tgz'))
	else
		run('pnpm', ['pack', '--pack-destination', destination], pkg)
	const files = readdirSync(destination)
		.filter(name => name.endsWith('.tgz'))
	assert.equal(files.length, 1)
	const dependency = { bedrock: `file:../pack/${files[0]}` }

	const core = installConsumer('bedrock-lifecycle-consumer', dependency)
	verifyConsumer(core, 'merifold-core-types.mts', 'merifold-core-runtime.mjs')

	// Bundle a browser consumer without Vue. Check the actual included module
	// graph rather than guessing from a minified string or bundle size.
	writeFileSync(join(core, 'browser.mjs'), 'export { defineLifecycle, createLifecycleRuntime } from \'bedrock/lifecycle\'\n')
	await build({
		root: core,
		configFile: false,
		logLevel: 'silent',
		build: {
			write: false,
			lib: { entry: join(core, 'browser.mjs'), formats: ['es'], fileName: 'browser' },
		},
		plugins: [{
			name: 'assert-core-isolation',
			generateBundle(_options, bundle) {
				const modules = Object.values(bundle)
					.flatMap(chunk => chunk.type === 'chunk' ? Object.keys(chunk.modules) : [])
				assert(modules.some(id => id.replaceAll('\\', '/')
					.includes('/bedrock/dist/lifecycle/')))
				// lifecycle 的使用端不會載入 decision 和 expression 的程式。
				assert(!modules.some(id => /\/bedrock\/dist\/(?:decision|expression)\//.test(id.replaceAll('\\', '/'))), modules.join('\n'))
				assert(!modules.some(id => /\/vue\/|\/@vue\/|\/vue\.mjs$/.test(id.replaceAll('\\', '/'))), modules.join('\n'))
			},
		}],
	})

	const consumer = installConsumer('bedrock-lifecycle-vue-consumer', {
		...dependency,
		vue: json(join(pkg, 'node_modules/vue/package.json')).version,
		ajv: json(join(pkg, 'node_modules/ajv/package.json')).version,
	})
	verifyConsumer(consumer, 'fsm-consumer-types.mts', 'fsm-consumer-runtime.mjs')
	console.log('Packed bedrock/lifecycle root, Vue subpath, shared identity, schema, types, optional peer and browser isolation passed.')
}
finally {
	rmSync(work, { recursive: true, force: true })
}
