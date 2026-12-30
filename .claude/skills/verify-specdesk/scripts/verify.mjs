#!/usr/bin/env node
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

import { build } from 'esbuild'

import { buildStatus, inputHashes } from '../../../../scripts/build.mjs'

const SKILL = resolve(fileURLToPath(new URL('..', import.meta.url)))
const ROOT = resolve(SKILL, '../../..')
const RUNS = join(ROOT, 'node_modules', '.cache', 'verify-specdesk')
const EVIDENCE = join(ROOT, 'test-results', 'verify-specdesk')
const READY_TIMEOUT_MS = 60_000
const STOP_TIMEOUT_MS = 30_000

const wait = ms => new Promise(done => setTimeout(done, ms))
const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
const shown = path => relative(ROOT, path)

async function bundle(contents, outfile) {
	await build({
		stdin: { contents, resolveDir: SKILL, loader: 'ts' },
		outfile,
		bundle: true,
		packages: 'external',
		platform: 'node',
		format: 'esm',
		target: 'node24',
		logLevel: 'error',
		define: { 'import.meta.dirname': JSON.stringify(join(ROOT, 'tests', 'support')) },
	})
}

function processes() {
	return execFileSync('ps', ['-axo', 'pid=,pgid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
		.split('\n')
		.map(line => /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line))
		.filter(match => match !== null)
		.map(([, pid, pgid, command]) => ({ pid: Number(pid), pgid: Number(pgid), command }))
}

function ownProcesses(run) {
	const group = processes().filter(item => item.pgid === run.pid)
	const markers = [run.id, run.scratch, join(ROOT, '.output', 'server', 'index.mjs')]
	return group.some(item => markers.some(marker => item.command.includes(marker))) ? group : []
}

function selectRun(id) {
	const ids = existsSync(RUNS) ? readdirSync(RUNS) : []
	if (id ? !ids.includes(id) : ids.length !== 1)
		throw new Error(id ? `No run ${id}. Known runs: ${ids.join(', ') || 'none'}` : `Expected exactly one run, found ${ids.length}${ids.length ? `; pass --run <id>: ${ids.join(', ')}` : '; launch first'}.`)
	const directory = join(RUNS, id ?? ids[0])
	const instance = join(directory, 'instance.json')
	return { directory, ...readJson(join(directory, 'run.json')), ...(existsSync(instance) ? readJson(instance) : {}) }
}

async function launch() {
	const built = spawnSync(process.execPath, [join(ROOT, 'scripts', 'build.mjs'), '--if-stale'], { cwd: ROOT, stdio: 'inherit' })
	if (built.status !== 0) throw new Error('The build failed.')
	const id = `${new Date().toISOString().replace(/\D/gu, '').slice(0, 14)}-${randomBytes(3).toString('hex')}`
	const directory = join(RUNS, id)
	const evidence = join(EVIDENCE, id)
	const scratch = mkdtempSync(join(tmpdir(), 'specdesk-verify-'))
	mkdirSync(directory, { recursive: true })
	mkdirSync(evidence, { recursive: true })
	const script = join(directory, 'instance.mjs')
	await bundle(`import './scripts/instance.ts'`, script)
	const log = openSync(join(evidence, 'launch.log'), 'a')
	const holder = spawn(process.execPath, [script, directory, evidence], { cwd: ROOT, detached: true, stdio: ['ignore', log, log], env: { ...process.env, TMPDIR: scratch } })
	holder.unref()
	writeFileSync(join(directory, 'run.json'), JSON.stringify({ id, pid: holder.pid, scratch, evidence, build: inputHashes(ROOT)?.app }, null, '\t'))
	const deadline = Date.now() + READY_TIMEOUT_MS
	while (!existsSync(join(directory, 'instance.json')) && holder.exitCode === null && Date.now() < deadline) await wait(200)
	if (!existsSync(join(directory, 'instance.json'))) {
		await cleanup(id)
		throw new Error(`The instance did not become ready; see ${shown(join(evidence, 'launch.log'))}.`)
	}
	const run = selectRun(id)
	console.log(`ready     ${run.origin}\nrun       ${id}\nevidence  ${shown(evidence)}`)
}

async function doctor(id) {
	const run = selectRun(id)
	const own = ownProcesses(run)
	const port = run.origin && new URL(run.origin).port
	const listeners = port ? spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number) : []
	const status = async path => run.origin ? fetch(`${run.origin}${path}`).then(response => response.status, error => error.message) : 'no origin'
	const health = await status('/api/health')
	const anonymous = await status('/api/session')
	const current = buildStatus(ROOT)
	const checks = [
		['instance process is running', own.some(item => item.pid === run.pid), `pid ${run.pid}`],
		['port belongs to this run', listeners.length > 0 && listeners.every(pid => own.some(item => item.pid === pid)), `port ${port}, pid ${listeners.join(', ') || 'none'}`],
		['health answers 200', health === 200, String(health)],
		['a signed-out session is refused', anonymous === 401, String(anonymous)],
		['build matches the sources', current.fresh, current.reason],
		['instance runs this build', inputHashes(ROOT)?.app === run.build, 'sources unchanged since launch'],
		['data directory is private to the run', run.dataDirectory?.startsWith(run.scratch) === true && run.dataDirectory !== join(homedir(), '.specdesk'), run.dataDirectory],
	]
	for (const [name, ok, detail] of checks) console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name} (${detail})`)
	if (checks.some(([, ok]) => !ok)) process.exitCode = 1
}

async function drive(id, journey) {
	const run = selectRun(id)
	if (!run.origin) throw new Error('The instance is not ready.')
	const file = journey && [join(SKILL, 'journeys', `${journey}.ts`), resolve(journey)].find(path => existsSync(path))
	if (!file) throw new Error(`Usage: drive <journey name or path to a .ts file>. Journeys: ${readdirSync(join(SKILL, 'journeys')).map(name => basename(name, '.ts')).join(', ')}`)
	const name = basename(file, '.ts')
	process.env.TMPDIR = run.scratch
	process.env.SPECDESK_HOME = join(run.scratch, 'unused-home')
	const script = join(run.directory, `journey-${randomBytes(3).toString('hex')}.mjs`)
	await bundle(`export { default as journey } from ${JSON.stringify(file)}\nexport { runJourney } from './scripts/journey.ts'`, script)
	const module = await import(pathToFileURL(script).href)
	const outcome = await module.runJourney(name, run, run.evidence, module.journey)
	console.log(`${outcome.passed ? 'PASS' : 'FAIL'}  ${name}\nevidence  ${shown(outcome.evidence)}`)
	if (!outcome.passed) {
		console.error(outcome.error)
		process.exitCode = 1
	}
}

async function cleanup(id) {
	const run = selectRun(id)
	const signal = (target, name) => { try { process.kill(target, name) } catch (error) { if (error.code !== 'ESRCH') throw error } }
	if (ownProcesses(run).some(item => item.pid === run.pid)) signal(run.pid, 'SIGTERM')
	const deadline = Date.now() + STOP_TIMEOUT_MS
	while (ownProcesses(run).some(item => item.pid === run.pid) && Date.now() < deadline) await wait(200)
	if (ownProcesses(run).length > 0) {
		console.error('Processes of this run outlived SIGTERM; sending SIGKILL to its process group.')
		signal(-run.pid, 'SIGKILL')
		await wait(500)
	}
	const left = ownProcesses(run)
	if (left.length > 0) throw new Error(`Still running: ${left.map(item => item.pid).join(', ')}. Nothing was deleted.`)
	rmSync(run.scratch, { recursive: true, force: true })
	rmSync(run.directory, { recursive: true, force: true })
	if (!existsSync(run.evidence)) throw new Error(`The evidence is gone: ${run.evidence}`)
	console.log(`stopped   run ${run.id}\nremoved   ${run.scratch}\nevidence  ${shown(run.evidence)} (${readdirSync(run.evidence, { recursive: true }).length} entries kept)`)
}

const { values, positionals: [command, argument] } = parseArgs({ allowPositionals: true, options: { run: { type: 'string' } } })
const commands = { launch, doctor: () => doctor(values.run), drive: () => drive(values.run, argument), cleanup: () => cleanup(values.run) }
try {
	if (!Object.hasOwn(commands, command ?? '')) throw new Error('Usage: verify.mjs launch | doctor | drive <journey> | cleanup  [--run <id>]')
	await commands[command]()
}
catch (error) {
	console.error(error.message)
	process.exitCode = 1
}
