#!/usr/bin/env node
// 由 Unicode 的 CaseFolding.txt 產生 `packages/bedrock/src/expression/case-folding-data.ts`（`foldCase` 的 `letters: "unicode"`，D497、D500）。
// 只取完整的 case folding（狀態 C 和 F），不取簡單的（S）和土耳其文的（T）。升級 Unicode 版本時重跑，並檢查差異：
//   curl -O https://www.unicode.org/Public/<版本>/ucd/CaseFolding.txt
//   node packages/scripts/generate-case-folding.mjs CaseFolding.txt
import { readFileSync, writeFileSync } from 'node:fs'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const [source] = process.argv.slice(2)
if (!source) {
	console.error('Usage: node packages/scripts/generate-case-folding.mjs <CaseFolding.txt>')
	process.exit(1)
}
const text = readFileSync(source, 'utf8')
const version = /^# CaseFolding-(\d+\.\d+\.\d+)\.txt/.exec(text)?.[1]
if (!version)
	throw new Error('Not a CaseFolding.txt: the first line has no version')

/** 對到一個碼位的：`[從, 到]`；對到好幾個碼位的：`[從, 文字]`。 */
const single = []
const expanded = []
for (const line of text.split('\n')) {
	const match = /^([0-9A-F]+); [CF]; ([0-9A-F ]+);/.exec(line)
	if (!match)
		continue
	const from = Number.parseInt(match[1], 16)
	const to = match[2].split(' ')
		.map(code => Number.parseInt(code, 16))
	if (to.length === 1)
		single.push([from, to[0]])
	else
		expanded.push([from, to])
}

/** 位移相同、間隔相同（1 或 2）的一串合成一段：`[第一個, 個數, 間隔, 位移]`。 */
const runs = []
for (const [from, to] of single) {
	const last = runs.at(-1)
	if (last && last[3] === to - from) {
		const step = from - (last[0] + last[2] * (last[1] - 1))
		if ((last[1] === 1 && (step === 1 || step === 2)) || step === last[2]) {
			last[2] = step
			last[1]++
			continue
		}
	}
	runs.push([from, 1, 1, to - from])
}

const hex = value => value.toString(16)
function lines(items, size) {
	return Array.from({ length: Math.ceil(items.length / size) }, (_, index) => `\t'${items.slice(index * size, (index + 1) * size)
		.join(' ')}',`)
}
const output = `// 由 packages/scripts/generate-case-folding.mjs 從 Unicode ${version} 的 CaseFolding.txt 產生，不要手改。
// 資料來源：https://www.unicode.org/Public/${version}/ucd/CaseFolding.txt（© Unicode, Inc.，授權見 https://www.unicode.org/terms_of_use.html）。

/** 這份資料的 Unicode 版本。 */
export const UNICODE_VERSION = '${version}'

/** 對到一個碼位的：每一段是 \`第一個碼位,個數,間隔,位移\`，都是十六進位。 */
export const FOLD_RUNS: readonly string[] = [
${lines(runs.map(run => run.map(hex)
	.join(',')), 8)
	.join('\n')}
]

/** 對到好幾個碼位的：每一個是 \`碼位=碼位,碼位…\`，都是十六進位。 */
export const FOLD_EXPANSIONS: readonly string[] = [
${lines(expanded.map(([from, to]) => `${hex(from)}=${to.map(hex)
	.join(',')}`), 8)
	.join('\n')}
]
`
const target = fileURLToPath(new URL('../bedrock/src/expression/case-folding-data.ts', import.meta.url))
writeFileSync(target, output)
console.log(`${target}: Unicode ${version}, ${single.length} single, ${expanded.length} expanded, ${runs.length} runs`)
