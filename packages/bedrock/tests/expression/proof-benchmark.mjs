// 證明成本的基準（issue #297）：每種主張幾個規模，記下結果、節點、工作量、限制的大小，以及編碼、求解和核對各花多少時間。
// 執行：pnpm --filter bedrock run benchmark:proof。選項：
// - `--source <目錄>`：量另一份 packages/bedrock 的原始碼（要有 src/core/proof-probe.ts），用來比改前改後。
// - `--only <字>`：只跑名稱含這段字的；`--json <檔案>`：另外寫一份 JSON。
// 直接從原始碼打包到暫存目錄（用 dist 的同一個打包工具），才讀得到不公開的量測點。表裡的時間是兩次裡較短的那次，超過 0.3 秒的只跑一次。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'tsdown'
import { proofCases } from './proof-cases.mjs'

const { values: options } = parseArgs({ options: { source: { type: 'string' }, only: { type: 'string' }, json: { type: 'string' } } })
const source = resolve(options.source ?? fileURLToPath(new URL('../..', import.meta.url)))

async function load() {
	const outDir = mkdtempSync(join(tmpdir(), 'bedrock-proof-'))
	try {
		await build({ config: false, cwd: source, entry: { expression: 'src/expression/index.ts', probe: 'src/core/proof-probe.ts' }, outDir, tsconfig: 'tsconfig.expression.json', format: 'esm', target: 'es2022', dts: false, clean: false, logLevel: 'silent' })
		const [expression, probe] = await Promise.all(['expression', 'probe'].map(name => import(pathToFileURL(join(outDir, `${name}.mjs`)).href)))
		return { ...expression, ...probe }
	}
	finally {
		rmSync(outDir, { recursive: true, force: true })
	}
}

/** bedrock 的預設，和 specdesk validate 用的（D421）。 */
const BUDGETS = { default: {}, specdesk: { maxCases: 4_096, maxWork: 8_000_000, maxNodes: 40_000 } }

/** 用完的是變數或大小的上限時沒有搜尋，看說明的文字。 */
function exhaustedBy(diagnostics) {
	const text = JSON.stringify(diagnostics ?? [])
	return /more than \d+ variables/.test(text) ? 'variables' : /more than \d+ nodes/.test(text) ? 'size' : undefined
}

function run(bedrock, { definition, claim }, limits) {
	// 每次都重新驗證定義：同一份定義的值域分析和核對用的輸入會留著。
	const defined = bedrock.defineExpression(structuredClone(definition))
	if (!defined.valid)
		throw new Error(JSON.stringify(defined.diagnostics))
	const time = { ranges: 0, encode: 0, solve: 0, relax: 0, audit: 0 }
	const total = { searches: 0, checked: 0, nodes: 0, work: 0, simplex: 0, splits: 0, branches: 0, pivots: 0, variables: 0, rows: 0, largest: 0n }
	const exhausted = new Set()
	/** 核對的搜尋另外算，不混進主張自己的。 */
	let auditing = false
	bedrock.proofProbe.current = {
		start: (phase) => {
			const from = performance.now()
			if (phase === 'audit')
				auditing = true
			return () => {
				if (phase !== 'relax' || !auditing)
					time[phase] += performance.now() - from
				if (phase === 'audit')
					auditing = false
			}
		},
		searched: (stats) => {
			if (auditing) {
				total.checked += stats.work
				return
			}
			total.searches++
			for (const key of ['nodes', 'work', 'simplex', 'splits', 'branches', 'pivots'])
				total[key] += stats[key]
			for (const key of ['variables', 'rows', 'largest'])
				total[key] = stats[key] > total[key] ? stats[key] : total[key]
			if (stats.exhausted)
				exhausted.add(stats.exhausted)
		},
	}
	const from = performance.now()
	let outcome
	if (claim === 'branches') {
		// 只抽一個樣本，其餘的分支都問證明層。
		const { branches } = bedrock.analyzeExpressionBranches(defined.data, { limits, samples: 1 })
		const counted = Map.groupBy(branches, branch => branch.status)
		outcome = [...counted].map(([status, items]) => `${items.length} ${status}`)
			.sort()
			.join(', ')
		branches.forEach(branch => branch.status === 'unknown' && exhaustedBy(branch.diagnostics) && exhausted.add(exhaustedBy(branch.diagnostics)))
	}
	else {
		const result = bedrock.proveExpression(defined.data, claim, { limits })
		outcome = result.status === 'incomplete' ? result.reason : result.status
		if (exhaustedBy(result.diagnostics))
			exhausted.add(exhaustedBy(result.diagnostics))
	}
	const ms = performance.now() - from
	bedrock.proofProbe.current = undefined
	const { largest, ...counts } = total
	return { outcome, ...(exhausted.size > 0 ? { exhausted: [...exhausted].join('+') } : {}), ms, ...counts, digits: String(largest).length, time }
}

async function main() {
	const bedrock = await load()
	const rows = []
	const started = performance.now()
	const show = cells => process.stdout.write(`${cells.join(' | ')}\n`)
	show(['主張', 'n', '預算', '結果', '用完', 'ms', '編碼 ms', '求解 ms', '（simplex ms）', '核對 ms', '核對 work', '搜尋', '節點', 'work', '（simplex work）', 'pivot', '變數', '列', 'or 拆分', '整數分支', '位數'])
	for (const item of proofCases()) {
		if (options.only && !`${item.group} ${item.name}`.includes(options.only))
			continue
		for (const [budget, limits] of Object.entries(BUDGETS)) {
			let best = run(bedrock, item, limits)
			if (best.ms < 300) {
				const again = run(bedrock, item, limits)
				best = again.ms < best.ms ? again : best
			}
			const row = { group: item.group, name: item.name, n: item.n, budget, ...best }
			rows.push(row)
			const ms = value => value.toFixed(1)
			show([`${row.group} ${row.name}`, row.n, budget, row.outcome, row.exhausted ?? '', ms(row.ms), ms(row.time.encode), ms(row.time.solve), ms(row.time.relax), ms(row.time.audit), row.checked, row.searches, row.nodes, row.work, row.simplex, row.pivots, row.variables, row.rows, row.splits, row.branches, row.digits])
			// 預設的預算沒有用完時，放大的結果一定相同。
			if (!best.exhausted)
				break
		}
	}

	const sum = pick => rows.reduce((all, row) => all + pick(row), 0)
	const share = (part, whole) => whole === 0 ? '0%' : `${(part / whole * 100).toFixed(1)}%`
	for (const [label, chosen] of [['全部', rows], ['用完預算的', rows.filter(row => row.exhausted)], ['沒有用完的', rows.filter(row => !row.exhausted)]]) {
		const all = key => chosen.reduce((value, row) => value + key(row), 0)
		const ms = all(row => row.ms)
		process.stdout.write(`${label} ${chosen.length} 個：${ms.toFixed(0)} ms；編碼 ${share(all(row => row.time.encode), ms)}、求解 ${share(all(row => row.time.solve), ms)}（simplex ${share(all(row => row.time.relax), ms)}）、核對 ${share(all(row => row.time.audit), ms)}、值域 ${share(all(row => row.time.ranges), ms)}；work ${all(row => row.work)}，其中 simplex ${share(all(row => row.simplex), all(row => row.work))}\n`)
	}
	process.stdout.write(`合計 ${sum(row => row.nodes)} 個節點，整份 ${((performance.now() - started) / 1000).toFixed(1)} 秒\n`)
	if (options.json)
		writeFileSync(options.json, `${JSON.stringify(rows, undefined, '\t')}\n`)
}

void main()
