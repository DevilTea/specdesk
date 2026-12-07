#!/usr/bin/env node
// CI 的 gate job：彙整所有 job 的結果，當作唯一要看的狀態（.github/workflows/ci.yml）。
//
//   NEEDS='${{ toJSON(needs) }}' node scripts/ci-gate.mjs --always scope,static
//
// 規則：
// - `--always` 列出的 job（範圍判斷本身、lint）每次都要成功。
// - 其他 job 是重的 job：scope 判斷要跑（heavy=true）時一定要成功，被略過也算失敗（例如 `if:` 寫錯）；判斷不跑時要是
//   skipped（被範圍判斷略過算通過）。
// - 任何 job 失敗或取消都算失敗。

import { fileURLToPath } from 'node:url'

/** 回傳不符合規則的 job（空陣列代表通過）。`needs` 是 GitHub 的 needs context。 */
export function evaluate(needs, always) {
	const problems = []
	const heavy = needs.scope?.outputs?.heavy === 'true'
	for (const name of always) if (!needs[name]) problems.push(`${name}: missing from needs`)
	for (const [name, job] of Object.entries(needs)) {
		const result = job?.result
		if (always.includes(name) || heavy) {
			if (result !== 'success') problems.push(`${name}: ${result} (expected success${always.includes(name) ? '' : ' because the scope runs every job'})`)
		}
		else if (result !== 'skipped' && result !== 'success') {
			problems.push(`${name}: ${result}`)
		}
	}
	return problems
}

function main(argv) {
	const index = argv.indexOf('--always')
	const always = index === -1 ? [] : argv[index + 1].split(',').filter(Boolean)
	const needs = JSON.parse(process.env.NEEDS ?? '{}')
	for (const [name, job] of Object.entries(needs)) console.log(`${name}: ${job?.result}`)
	console.log(`scope: heavy=${needs.scope?.outputs?.heavy}`)
	const problems = evaluate(needs, always)
	if (problems.length) {
		for (const problem of problems) console.error(`::error::${problem}`)
		process.exit(1)
	}
	console.log('All jobs passed or were skipped by the scope.')
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2))
