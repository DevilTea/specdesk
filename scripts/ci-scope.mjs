#!/usr/bin/env node
// CI 的變動範圍判斷（.github/workflows/ci.yml 的 scope job）：決定這次執行要不要跑重的 job（build、測試、smoke、
// PostgreSQL、映像、packages）。保守的白名單：只有確定不影響任何測試和建置的路徑（SKIPPABLE）才能略過，其他任何路徑、
// 判斷不了的情況（push 到 main、手動執行沒有指定比較範圍、沒有變更、git 失敗）一律全跑。lint 和 RFC 檢查每次都跑。
//
//   node scripts/ci-scope.mjs --event <事件> [--base <rev> --head <rev>]
//
// 輸出（寫進 $GITHUB_OUTPUT，並印在 log）：
//   heavy=true|false        要不要跑重的 job
//   reason=<說明>
//   test-shards=[1,2,...]   測試分片的矩陣（scripts/test-plan.mjs 的 CI_SHARDS）
//   postgres-shards=[1,...]

import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { CI_SHARDS } from './test-plan.mjs'

/**
 * 被測試或程式讀取的 docs/ 子目錄：改到它們要全跑。目前是 tests/ 讀取的試作輸出（docs/research/2026-12-02-spikes，
 * tests/derived-paths、lifecycle-lint、decision-tables）。tests/ci-scope.test.ts 掃描程式碼裡 `'docs', '<目錄>'` 形式的
 * 路徑，確認都列在這裡。
 */
export const DOCS_READ_BY_CODE = Object.freeze(['docs/research/'])

/** 這個路徑是否確定和測試、建置無關：根目錄的 Markdown，以及 docs/ 底下（DOCS_READ_BY_CODE 除外）。 */
export function isSkippable(path) {
	if (/^[^/]+\.md$/u.test(path)) return true
	return path.startsWith('docs/') && !DOCS_READ_BY_CODE.some(prefix => path.startsWith(prefix))
}

/** 依變更的路徑決定範圍。沒有任何變更時也全跑（判斷不了就不略過）。 */
export function classify(paths) {
	if (paths.length === 0) return { heavy: true, reason: 'no changed paths were found, so everything runs' }
	const others = paths.filter(path => !isSkippable(path))
	if (others.length === 0) return { heavy: false, reason: `only documentation changed (${paths.length} paths)` }
	return { heavy: true, reason: `${others.length} of ${paths.length} changed paths are not documentation-only (first: ${JSON.stringify(others[0])})` }
}

/**
 * 決定範圍。`event` 是 GitHub 的事件名稱；`base`、`head` 是比較範圍（pull_request 用 merge commit 和它的第一個 parent，
 * 手動執行可以指定 base 來模擬）。`changedPaths` 讓測試替換 git。
 */
export function decide({ event, base, head }, changedPaths = gitChangedPaths) {
	if (event === 'push') return { heavy: true, reason: 'push events (main) always run everything' }
	if (!base || !head) return { heavy: true, reason: `${event || 'this'} event has no comparison range, so everything runs` }
	if (event !== 'pull_request' && event !== 'workflow_dispatch') return { heavy: true, reason: `unknown event ${event}, so everything runs` }
	let paths
	try {
		paths = changedPaths(base, head)
	}
	catch (error) {
		return { heavy: true, reason: `could not list the changed paths (${error instanceof Error ? error.message.split('\n')[0] : error}), so everything runs` }
	}
	return classify(paths)
}

/**
 * 兩個 commit 之間變更的路徑。`--no-renames`：改名要同時列出舊路徑和新路徑，否則從 src/ 搬到 docs/ 的檔案只會看到
 * docs/ 那一端。
 */
export function gitChangedPaths(base, head, cwd = process.cwd()) {
	const output = execFileSync('git', ['diff', '--no-renames', '--name-only', '-z', base, head], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
	return output.split('\0').filter(Boolean)
}

function option(argv, name) {
	const index = argv.indexOf(name)
	return index === -1 ? undefined : argv[index + 1]
}

function main(argv) {
	const result = decide({ event: option(argv, '--event'), base: option(argv, '--base') || undefined, head: option(argv, '--head') || undefined })
	const shards = suite => JSON.stringify(Array.from({ length: CI_SHARDS[suite] }, (_, index) => index + 1))
	const lines = [`heavy=${result.heavy}`, `reason=${result.reason}`, `test-shards=${shards('all')}`, `postgres-shards=${shards('postgres')}`]
	for (const line of lines) console.log(line)
	if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2))
