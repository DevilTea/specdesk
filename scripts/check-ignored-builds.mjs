#!/usr/bin/env node
// 相依套件 install script 的審查清單檢查（D319，RFC 26 §10）。
//
// specdesk 的 workspace 是 sharedWorkspaceLockfile: false，pnpm 10.34.4 在這個模式下不執行任何相依套件的
// install／postinstall／preinstall script，也不理會 strictDepBuilds 和 onlyBuiltDependencies，新的相依套件帶進
// script 時安裝不會失敗。這個檢查補上這一點：pnpm-workspace.yaml 的 ignoredBuiltDependencies 是審過的清單（唯一的
// 來源），安裝之後對 workspace 的每個專案比對：
//
// - 清單外的套件（失敗）：`pnpm ignored-builds` 回報的套件（pnpm 會把清單裡的套件濾掉，所以回報的都是清單外的），
//   以及掃描 node_modules/.pnpm 時發現有 script 或 binding.gyp、卻不在清單裡的套件。要先審查 script 是否需要，確定
//   不需要才加進清單並寫上理由。
// - 多餘的項目（失敗）：清單裡有、但沒有任何專案裝了「有 script 的這個套件」。清單要和實際的相依一致，移除相依套件時
//   一起刪掉，避免清單裡留著沒有人審過的名字，日後同名的套件重新出現時直接被放行。
// - pnpm 的版本和 package.json 的 packageManager 不同（失敗）：其他版本的 ignored-builds 輸出和設定格式可能不同
//   （pnpm 11 改用 allowBuilds），結果不可靠。
//
// 掃描只看 node_modules，所以要在完整安裝（`pnpm install --frozen-lockfile`，不加 --prod）之後執行。
//
//   node scripts/check-ignored-builds.mjs [--ignored <名稱,名稱>]
//
// --ignored 取代 pnpm-workspace.yaml 的清單，只給測試用。

import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(import.meta.dirname, '..')
const HEADER = 'Automatically ignored builds during installation:'
const LIFECYCLE_SCRIPTS = Object.freeze(['preinstall', 'install', 'postinstall'])

/**
 * 解析 `pnpm ignored-builds`（pnpm 10）的輸出，回傳套件名稱。認不得的格式丟出錯誤，不當成「沒有」。
 */
export function parseIgnoredBuilds(output) {
	const lines = output.split(/\r?\n/u)
	const start = lines.findIndex(line => line.trim() === HEADER)
	if (start === -1) throw new Error(`unrecognized \`pnpm ignored-builds\` output (no "${HEADER}" line):\n${output}`)
	const names = []
	for (const line of lines.slice(start + 1)) {
		if (!/^\s+\S/u.test(line)) break
		names.push(line.trim())
	}
	if (names.length === 1 && names[0] === 'None') return []
	return names
}

/**
 * 掃描一個專案的 node_modules/.pnpm，回傳有 install／postinstall／preinstall script 或 binding.gyp 的套件名稱
 * （和 pnpm 判斷套件需要 build 的條件相同）。只看實際的目錄，不看 .pnpm 裡指向其他套件的 symlink。
 */
export function findBuildPackages(projectDirectory) {
	const store = join(projectDirectory, 'node_modules', '.pnpm')
	const names = new Set()
	if (!existsSync(store)) return names
	const inspect = (directory) => {
		if (!lstatSync(directory).isDirectory()) return
		const manifestPath = join(directory, 'package.json')
		if (!existsSync(manifestPath)) return
		const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
		const scripts = manifest.scripts ?? {}
		if (LIFECYCLE_SCRIPTS.some(name => scripts[name]) || existsSync(join(directory, 'binding.gyp')))
			names.add(manifest.name)
	}
	for (const entry of readdirSync(store)) {
		const modules = join(store, entry, 'node_modules')
		if (entry === 'node_modules' || !existsSync(modules)) continue
		for (const name of readdirSync(modules)) {
			const path = join(modules, name)
			if (!name.startsWith('@')) {
				inspect(path)
				continue
			}
			if (!lstatSync(path).isDirectory()) continue
			for (const scoped of readdirSync(path)) inspect(join(path, scoped))
		}
	}
	return names
}

/**
 * 比對審過的清單和各專案的實際狀況。`projects` 是 `{ directory, ignored, buildPackages }`：`ignored` 是
 * `pnpm ignored-builds` 回報的名稱，`buildPackages` 是掃描到有 script 的名稱。
 */
export function evaluate({ list, projects, pnpmVersion, expectedPnpmVersion }) {
	const errors = []
	if (pnpmVersion !== expectedPnpmVersion)
		errors.push(`pnpm ${pnpmVersion} is running, but package.json pins pnpm@${expectedPnpmVersion}; run this check with the pinned version (for example through corepack or pnpm's manage-package-manager-versions)`)
	const listed = new Set(list)
	const needed = new Set()
	for (const project of projects) {
		const unlisted = new Set([...project.ignored, ...[...project.buildPackages].filter(name => !listed.has(name))])
		for (const name of project.buildPackages) needed.add(name)
		for (const name of project.ignored) needed.add(name)
		for (const name of [...unlisted].sort())
			errors.push(`${project.directory}: ${name} has install scripts but is not in ignoredBuiltDependencies; review whether its scripts are needed, then add it to pnpm-workspace.yaml with the reason (D319)`)
	}
	for (const name of [...listed].sort()) {
		if (!needed.has(name))
			errors.push(`ignoredBuiltDependencies lists ${name}, but no workspace project installs it with install scripts any more; remove it from pnpm-workspace.yaml (D319)`)
	}
	return { ok: errors.length === 0, errors }
}

function pnpm(args, cwd) {
	return execFileSync('pnpm', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

/** pnpm-workspace.yaml 的 ignoredBuiltDependencies，由 pnpm 自己讀取。 */
export function readList(cwd = ROOT) {
	const output = pnpm(['config', 'get', 'ignoredBuiltDependencies', '--json'], cwd).trim()
	if (output === '' || output === 'undefined') return []
	const value = JSON.parse(output)
	if (!Array.isArray(value)) throw new Error(`ignoredBuiltDependencies is not a list: ${output}`)
	return value
}

/** workspace 的所有專案（每個專案各有自己的 node_modules 和 lockfile）。 */
export function listProjects(cwd = ROOT) {
	return pnpm(['ls', '--recursive', '--depth', '-1', '--parseable'], cwd).split('\n').map(line => line.trim()).filter(Boolean)
}

function option(argv, name) {
	const index = argv.indexOf(name)
	return index === -1 ? undefined : argv[index + 1]
}

function main(argv) {
	const override = option(argv, '--ignored')
	const list = override === undefined ? readList() : override.split(',').map(name => name.trim()).filter(Boolean)
	const projects = listProjects().map(directory => ({
		directory: directory === ROOT ? '.' : directory.slice(ROOT.length + 1),
		ignored: parseIgnoredBuilds(pnpm(['ignored-builds'], directory)),
		buildPackages: findBuildPackages(directory),
	}))
	const expectedPnpmVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).packageManager.replace(/^pnpm@/u, '')
	const result = evaluate({ list, projects, pnpmVersion: pnpm(['--version'], ROOT).trim(), expectedPnpmVersion })
	for (const project of projects)
		console.log(`${project.directory}: packages with install scripts: ${[...project.buildPackages].sort().join(', ') || '(none)'}`)
	console.log(`ignoredBuiltDependencies: ${list.join(', ') || '(empty)'}`)
	if (result.ok) {
		console.log('Every dependency with install scripts is reviewed in ignoredBuiltDependencies.')
		return
	}
	for (const error of result.errors) console.error(`error: ${error}`)
	process.exitCode = 1
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2))
