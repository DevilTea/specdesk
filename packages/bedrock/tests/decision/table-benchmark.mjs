// 決策表分析的 benchmark（W-03c2 驗收第 8 點）：兩張來自實際規格的表（fixtures/decision/tables）和合成的大表，記下
// 方塊數、狀態和時間。用 build 出來的 bedrock/decision 執行：pnpm --filter bedrock run build && pnpm --filter bedrock run benchmark:decision-table
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { analyzeDecisionTable, assessDecisionTableMutants, compareDecisionTables, defineDecisionTable } from 'bedrock/decision'

const fixture = name => JSON.parse(readFileSync(new URL(`../../fixtures/decision/tables/${name}.json`, import.meta.url), 'utf8'))

function define(table) {
	const result = defineDecisionTable(table)
	if (!result.valid)
		throw new Error(JSON.stringify(result.diagnostics))
	return result.data
}

let seed = 20261209
function random(max) {
	seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
	return Math.floor(seed / 2 ** 32 * max)
}

/** 數值欄的隨機區間：端點在 0 到 span 之間。 */
function interval(span) {
	const a = random(span)
	const b = a + random(Math.max(1, Math.floor(span / 4)))
	return random(3) === 0 ? { gte: String(a) } : random(2) ? { gte: String(a), lt: String(b + 1) } : { gt: String(a), lte: String(b) }
}

/** 合成的表：numeric 個 integer 欄（沒有界）、enums 個 enum 欄，每條規則隨機限制其中幾欄。 */
function synthetic({ rules, numeric, enums, values, policy, density = 0.5, span = 1000 }) {
	const inputs = {}
	for (let index = 0; index < numeric; index++)
		inputs[`n${index}`] = { type: 'integer' }
	for (let index = 0; index < enums; index++)
		inputs[`e${index}`] = { type: 'enum', values: Array.from({ length: values }, (_, value) => `v${value}`) }
	const names = Object.keys(inputs)
	return {
		inputs,
		outputs: { result: { type: 'enum', values: ['a', 'b', 'c', 'd'] } },
		hitPolicy: policy,
		...(policy === 'deny-overrides' ? { deny: { output: 'result', values: ['d'] } } : {}),
		rules: Array.from({ length: rules }, (_, index) => {
			const when = {}
			for (const name of names) {
				if (random(1000) >= density * 1000)
					continue
				when[name] = inputs[name].type === 'integer' ? interval(span) : `v${random(values)}`
			}
			return { id: `r${index}`, when, then: { result: ['a', 'b', 'c', 'd'][random(4)] } }
		}),
	}
}

/** 權限矩陣：三個 enum 欄，每條規則指定一組值（和狀態 × 操作表的寫法相同），沒有重疊。 */
function matrix(sizes, rules) {
	const inputs = Object.fromEntries(sizes.map((size, index) => [`s${index}`, { type: 'enum', values: Array.from({ length: size }, (_, value) => `v${value}`) }]))
	const seen = new Set()
	const list = []
	while (list.length < rules) {
		const when = Object.fromEntries(sizes.map((size, index) => [`s${index}`, `v${random(size)}`]))
		const key = JSON.stringify(when)
		if (seen.has(key))
			continue
		seen.add(key)
		list.push({ id: `r${list.length}`, when, then: { allowed: random(2) ? 'yes' : 'no' } })
	}
	return { inputs, outputs: { allowed: { type: 'enum', values: ['yes', 'no'] } }, hitPolicy: 'unique', rules: list }
}

/** 級距表：一個 decimal 欄分成 rules 段相鄰的區間，加上一個 enum 欄。 */
function tiers(rules) {
	return {
		inputs: { amount: { type: 'decimal', scale: 2, min: '0' }, region: { type: 'enum', values: ['north', 'south', 'east', 'west'] } },
		outputs: { rate: { type: 'decimal', scale: 2 } },
		hitPolicy: 'unique',
		rules: Array.from({ length: rules }, (_, index) => ({
			id: `t${index}`,
			when: { amount: index === rules - 1 ? { gte: String(index * 100) } : { gte: String(index * 100), lt: String((index + 1) * 100) }, ...(index % 7 === 0 ? { region: ['north', 'south'] } : {}) },
			then: { rate: `${index % 10}.5` },
		})),
	}
}

function measure(label, table, options) {
	const data = define(table)
	analyzeDecisionTable(data, options)
	const times = []
	let result
	for (let round = 0; round < 3; round++) {
		const start = performance.now()
		result = analyzeDecisionTable(data, options)
		times.push(performance.now() - start)
	}
	times.sort((a, b) => a - b)
	const row = {
		label,
		rules: table.rules.length,
		status: result.status,
		boxes: result.boxes,
		ms: Number(times[1].toFixed(1)),
		gaps: result.gaps?.length,
		contradictions: result.contradictions?.length,
		gap: result.gap.exists,
		contradiction: result.contradiction.exists,
	}
	process.stdout.write(`${JSON.stringify(row)}\n`)
	return result
}

const project = fixture('project-state-operations')
const git = fixture('git-failure')
measure('project-state-operations unique', project)
measure('project-state-operations deny-overrides', { ...project, hitPolicy: 'deny-overrides', deny: { output: 'allowed', values: ['no'] } })
measure('git-failure', git)
measure('git-failure without the later rules', { ...git, rules: git.rules.filter(rule => !['R1b-stale-lease', 'R1c-ref-locked'].includes(rule.id)) })
{
	const start = performance.now()
	const result = compareDecisionTables(define(project), define({ ...project, hitPolicy: 'deny-overrides', deny: { output: 'allowed', values: ['no'] } }))
	process.stdout.write(`${JSON.stringify({ label: 'compare project unique → deny-overrides', status: result.status, boxes: result.boxes, differences: result.differences.length, ms: Number((performance.now() - start).toFixed(1)) })}\n`)
}
measure('tiers 1000', tiers(1000))
measure('matrix 50×20×10, 1000 rules', matrix([50, 20, 10], 1000))
for (const policy of ['first', 'unique', 'deny-overrides']) {
	measure(`synthetic 1000 rules, 3 integer + 2 enum, ${policy}`, synthetic({ rules: 1000, numeric: 3, enums: 2, values: 10, policy }))
	measure(`synthetic 200 rules, 3 integer + 2 enum, ${policy}`, synthetic({ rules: 200, numeric: 3, enums: 2, values: 10, policy }))
	measure(`synthetic 100 rules, 2 integer + 1 enum, ${policy}`, synthetic({ rules: 100, numeric: 2, enums: 1, values: 10, policy }))
}

/** 比較（和自己）和 mutant 的判斷（沒有向量、預設 200 個）的時間。 */
function others(label, table) {
	const data = define(table)
	const run = (fn) => {
		fn()
		const start = performance.now()
		const result = fn()
		return { result, ms: Number((performance.now() - start).toFixed(1)) }
	}
	const comparison = run(() => compareDecisionTables(data, data))
	const assessment = run(() => assessDecisionTableMutants(data, []))
	const verdicts = {}
	for (const item of assessment.result.results)
		verdicts[item.verdict] = (verdicts[item.verdict] ?? 0) + 1
	process.stdout.write(`${JSON.stringify({ label, compare: { status: comparison.result.status, boxes: comparison.result.boxes, ms: comparison.ms }, mutants: { status: assessment.result.status, count: assessment.result.results.length, verdicts, ms: assessment.ms } })}\n`)
}
others('tiers 1000', tiers(1000))
others('matrix 50×20×10, 1000 rules', matrix([50, 20, 10], 1000))
others('synthetic 100 rules, 2 integer + 1 enum, unique', synthetic({ rules: 100, numeric: 2, enums: 1, values: 10, policy: 'unique' }))

// review 的情境（W-03c2）：很多段的聯集、很大的 enum、比較很多方塊的表。
const points = {
	inputs: { n: { type: 'integer' } },
	outputs: { o: { type: 'boolean' } },
	hitPolicy: 'unique',
	rules: Array.from({ length: 300 }, (_, rule) => ({ id: `r${rule}`, when: { n: Array.from({ length: 300 }, (_, point) => String(point * 300 + rule)) }, then: { o: true } })),
}
measure('300 rules, each a union of 300 points', points)
others('300 rules, each a union of 300 points', points)
const values = Array.from({ length: 300_000 }, (_, index) => `v${index}`)
for (const size of [20, 30]) {
	measure(`enum with 300,000 values, ${size} + ${size} rules`, {
		inputs: { e: { type: 'enum', values }, n: { type: 'integer' } },
		outputs: { o: { type: 'integer' } },
		hitPolicy: 'unique',
		rules: [
			...Array.from({ length: size }, (_, index) => ({ id: `n${index}`, when: { n: String(index) }, then: { o: '1' } })),
			...Array.from({ length: size }, (_, index) => ({ id: `e${index}`, when: { e: `v${299_999 - index}` }, then: { o: '2' } })),
		],
	})
}
const v44 = Array.from({ length: 44 }, (_, index) => `v${index}`)
const cube = {
	inputs: { a: { type: 'enum', values: v44 }, b: { type: 'enum', values: v44 }, c: { type: 'enum', values: v44 } },
	outputs: { o: { type: 'boolean' } },
	hitPolicy: 'unique',
	rules: ['a', 'b', 'c'].flatMap(column => v44.map(value => ({ id: `${column}${value}`, when: { [column]: value }, then: { o: true } }))),
}
measure('3 enum columns of 44 values, 132 rules', cube)
others('3 enum columns of 44 values, 132 rules', cube)
