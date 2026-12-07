#!/usr/bin/env node
// 建置 specdesk（workspace 相依套件和 Nuxt），並記錄這次建置的輸入 hash（build stamp），讓同一份原始碼不必重複建置。
//
//   node scripts/build.mjs                    一律重新建置（相依套件和 Nuxt），成功後寫入 stamp
//   node scripts/build.mjs --if-stale         stamp 和目前的原始碼一致就沿用，否則重新建置
//   node scripts/build.mjs --verify           stamp 和目前的原始碼不一致就失敗（不建置）
//   加上 --packages-only                      只處理 workspace 相依套件（typecheck、dev 只需要它們的 dist）
//
// 設定 SPECDESK_REQUIRE_PREBUILT=1 時（CI 下載 build job 的產物之後），--if-stale 等同 --verify：產物和原始碼不一致時
// 直接失敗，不在測試 job 裡悄悄重建、測到和 build job 不同的東西。
//
// 輸入 hash 涵蓋 Git 追蹤和未追蹤（不含 .gitignore 忽略）的檔案內容，扣掉確定不影響建置產物的路徑（BUILD_IGNORED）。
// 沒有 Git（例如容器映像的 build context）時不寫 stamp，--if-stale 一律重建、--verify 一律失敗。
//
// 不在 hash 裡的輸入：環境變數，以及 .gitignore 忽略的檔案（例如 .env）。目前 nuxt.config.ts 和建置流程都不讀它們，
// 所以建置產物只由原始碼決定。之後建置如果開始讀環境變數或被忽略的檔案，要把它們加進 inputHashes，否則會沿用舊的產物。

import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const STAMP_PATH = join('node_modules', '.cache', 'specdesk-build', 'stamp.json')

/**
 * 不影響 `.output` 和套件 dist 的路徑。只列確定無關的：測試、文件、CI 設定、Agent 設定、根目錄的 Markdown。
 * Nuxt UI 的 Tailwind 掃描範圍不包含這些目錄（實測在 docs/、tests/、根目錄的 Markdown 加上 utility class，建置出來的 CSS 不變）。
 */
export const BUILD_IGNORED = [/^tests\//u, /^docs\//u, /^\.github\//u, /^\.claude\//u, /^[^/]+\.md$/u]

/** 套件 dist 的輸入：packages/ 底下的一切，加上影響套件安裝和 catalog 版本的 workspace 設定。 */
const PACKAGE_INPUTS = [/^packages\//u, /^pnpm-workspace\.yaml$/u, /^pnpm-lock\.yaml$/u, /^\.npmrc$/u]

/** Git 追蹤和未追蹤（不含忽略）的檔案；不在 Git work tree 裡時回傳 undefined。 */
export function listSourceFiles(root = ROOT) {
	try {
		const output = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
		return [...new Set(output.split('\0').filter(Boolean))].sort()
	}
	catch {
		return undefined
	}
}

/** 一組檔案的內容 hash。刪除但還在索引裡的檔案記成「不存在」，符號連結記錄它指向的路徑。 */
export function hashFiles(root, files) {
	const hash = createHash('sha256')
	for (const file of files) {
		const path = join(root, file)
		let digest
		try {
			const stat = lstatSync(path)
			if (stat.isSymbolicLink()) digest = `link:${readlinkSync(path)}`
			else if (stat.isFile()) digest = createHash('sha256').update(readFileSync(path)).digest('hex')
			else continue
		}
		catch {
			digest = 'missing'
		}
		hash.update(`${file}\0${digest}\n`)
	}
	return hash.digest('hex')
}

/** 目前原始碼的輸入 hash：`app` 是整個建置（含套件），`packages` 只有 workspace 相依套件。 */
export function inputHashes(root = ROOT, files = listSourceFiles(root)) {
	if (!files) return undefined
	const app = files.filter(file => !BUILD_IGNORED.some(pattern => pattern.test(file)))
	const packages = files.filter(file => PACKAGE_INPUTS.some(pattern => pattern.test(file)))
	return { app: hashFiles(root, app), packages: hashFiles(root, packages) }
}

/** specdesk 依賴的 workspace 套件（`workspace:` 協定，遞迴），回傳各自的目錄和 package.json。 */
export function workspaceDependencies(root = ROOT) {
	const manifests = new Map()
	for (const file of listSourceFiles(root) ?? []) {
		if (!/^packages\/(?:[^/]+\/)?package\.json$/u.test(file) || !existsSync(join(root, file))) continue
		const manifest = JSON.parse(readFileSync(join(root, file), 'utf8'))
		if (manifest.name) manifests.set(manifest.name, { directory: dirname(file), manifest })
	}
	const found = new Map()
	const visit = (manifest) => {
		for (const [name, range] of Object.entries({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies })) {
			if (typeof range !== 'string' || !range.startsWith('workspace:') || found.has(name) || !manifests.has(name)) continue
			found.set(name, manifests.get(name))
			visit(manifests.get(name).manifest)
		}
	}
	visit(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')))
	return [...found.values()]
}

/**
 * 套件 package.json 宣告的進入點檔案：`main`、`module`、`types`，以及 `exports` 每個條目（含巢狀的條件）指向的檔案。
 * 含 `*` 的 subpath pattern 沒有固定的檔案，略過。
 */
export function manifestEntryFiles(manifest) {
	const files = new Set([manifest.main, manifest.module, manifest.types, manifest.typings].filter(entry => typeof entry === 'string'))
	const visit = (value) => {
		if (typeof value === 'string') {
			if (!value.includes('*')) files.add(value)
		}
		else if (Array.isArray(value)) {
			value.forEach(visit)
		}
		else if (value && typeof value === 'object') {
			Object.values(value).forEach(visit)
		}
	}
	visit(manifest.exports)
	return [...files].sort()
}

/**
 * 建置產物是否還在：Nitro 伺服器的進入點、Nuxt 產生的 .nuxt/tsconfig.json（測試的 tsconfig 延伸它，Vitest 轉譯測試時要讀），
 * 和每個相依套件 package.json 宣告的進入點檔案（manifestEntryFiles）。
 */
function outputsPresent(root, target) {
	const packagesPresent = workspaceDependencies(root).every(({ directory, manifest }) => manifestEntryFiles(manifest).every(entry => existsSync(join(root, directory, entry))))
	if (target === 'packages') return packagesPresent
	return packagesPresent && existsSync(join(root, '.output', 'server', 'index.mjs')) && existsSync(join(root, '.nuxt', 'tsconfig.json'))
}

function readStamp(root) {
	try {
		return JSON.parse(readFileSync(join(root, STAMP_PATH), 'utf8'))
	}
	catch {
		return {}
	}
}

function writeStamp(root, stamp) {
	mkdirSync(dirname(join(root, STAMP_PATH)), { recursive: true })
	writeFileSync(join(root, STAMP_PATH), `${JSON.stringify(stamp, null, '\t')}\n`)
}

/**
 * 建置產物和目前的原始碼是否一致。回傳 `{ fresh, reason }`；`target` 是 `app`（整個建置）或 `packages`。
 */
export function buildStatus(root = ROOT, target = 'app') {
	const hashes = inputHashes(root)
	if (!hashes) return { fresh: false, reason: 'not a Git work tree, so the build inputs cannot be hashed' }
	const stamp = readStamp(root)
	if (!stamp[target]) return { fresh: false, reason: `no ${target} build stamp (${STAMP_PATH})` }
	if (stamp[target] !== hashes[target]) return { fresh: false, reason: `the ${target} build is older than the sources (stamp ${stamp[target].slice(0, 12)}, sources ${hashes[target].slice(0, 12)})` }
	if (!outputsPresent(root, target)) return { fresh: false, reason: `the ${target} build stamp matches but its outputs are missing` }
	return { fresh: true, reason: `the ${target} build matches the sources (${hashes[target].slice(0, 12)})` }
}

function run(command, args) {
	console.log(`[build] ${command} ${args.join(' ')}`)
	const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit' })
	if (result.status !== 0) process.exit(result.status ?? 1)
}

function build(target) {
	// 先算 hash 再建置：建置期間原始碼若被改動，下一次檢查會因為 hash 不同而重建。
	const hashes = inputHashes(ROOT)
	const stamp = readStamp(ROOT)
	// 建置途中失敗時不能留下舊的 stamp。只建置套件時也清掉 app 的 stamp：.output 打包了套件的程式碼。
	delete stamp.app
	delete stamp.packages
	writeStamp(ROOT, stamp)
	// 名稱不寫死：specdesk 依賴的 workspace 套件（`specdesk^...`）都在這裡建置，套件改名或合併時不用改這行。
	run('pnpm', ['--filter', 'specdesk^...', 'run', 'build'])
	if (hashes) stamp.packages = hashes.packages
	if (target === 'app') {
		writeStamp(ROOT, stamp)
		run('pnpm', ['exec', 'nuxt', 'build'])
		if (hashes) stamp.app = hashes.app
	}
	if (hashes) writeStamp(ROOT, stamp)
	else console.warn('[build] Not a Git work tree: no build stamp written, so the next --if-stale rebuilds.')
}

function main(argv) {
	const target = argv.includes('--packages-only') ? 'packages' : 'app'
	const verify = argv.includes('--verify') || (argv.includes('--if-stale') && process.env.SPECDESK_REQUIRE_PREBUILT === '1')
	const ifStale = argv.includes('--if-stale')
	if (verify || ifStale) {
		const status = buildStatus(ROOT, target)
		if (status.fresh) {
			console.log(`[build] Reusing the existing build: ${status.reason}.`)
			return
		}
		if (verify) {
			console.error(`[build] The build does not match the sources: ${status.reason}.${process.env.SPECDESK_REQUIRE_PREBUILT === '1' ? ' SPECDESK_REQUIRE_PREBUILT=1 forbids rebuilding here.' : ''}`)
			process.exit(1)
		}
		console.log(`[build] Rebuilding: ${status.reason}.`)
	}
	build(target)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2))
