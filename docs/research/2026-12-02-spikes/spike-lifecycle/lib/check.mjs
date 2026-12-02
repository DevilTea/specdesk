// 用法：node lib/check.mjs <model.json> [報告輸出.json]
// 對一份 merifold config 跑 define()、可達狀態、enabled-event 表、dead end、verifyAssertions()。
import { readFileSync, writeFileSync } from 'node:fs'
import {
	define, getDeadEndStates, getEnabledEvents, getFinalStates, getReachableStateCount,
	getReachableStates, getReachableTransitions, verifyAssertions,
} from '@deviltea/merifold'

const [file, out] = process.argv.slice(2)
const config = JSON.parse(readFileSync(file, 'utf8'))
const def = define(config)
const flat = s => typeof s === 'string' ? s : Object.entries(s).map(([k, v]) => typeof v === 'string' ? (Object.keys(s).length === 1 ? v : `${k}=${v}`) : `${k}(${flat(v)})`).join(' ')
const publicEvents = c => c.kind === 'fsm'
	? [...new Set(Object.values(c.states).flatMap(s => Object.keys(s.on ?? {})))].sort()
	: Object.keys(c.events ?? {}).sort()

const report = { file, valid: def.valid, diagnostics: def.diagnostics.map(d => ({ severity: d.severity, code: d.code, path: d.path?.join('/'), message: d.message })) }
console.log(`# ${file}`)
console.log(`valid=${def.valid}  diagnostics=${def.diagnostics.length}`)
for (const d of report.diagnostics) console.log(`  [${d.severity}] ${d.code} @ ${d.path}: ${d.message}`)
if (def.valid) {
	const events = publicEvents(config)
	const states = [...getReachableStates(def)]
	const transitions = [...getReachableTransitions(def)].map(r => r.transition)
	report.reachableStates = String(getReachableStateCount(def))
	report.reachableTransitions = transitions.length
	report.finalStates = [...getFinalStates(def)].map(flat)
	report.deadEnds = [...getDeadEndStates(def)].map(flat)
	report.table = states.map(s => ({ state: flat(s), enabled: [...getEnabledEvents(def, s)].sort() }))
	const cells = states.length * events.length
	const enabledCells = report.table.reduce((n, r) => n + r.enabled.length, 0)
	report.cells = { total: cells, enabled: enabledCells, disabled: cells - enabledCells }
	console.log(`reachable states=${report.reachableStates} transitions=${transitions.length} final=${report.finalStates.length} deadEnds=${report.deadEnds.length}`)
	console.log(`state×event cells: ${cells} (enabled ${enabledCells}, disabled ${cells - enabledCells})`)
	if (states.length <= 40) {
		console.log('\n| 狀態 | 可用事件 | 不可用事件 |\n| --- | --- | --- |')
		for (const r of report.table) console.log(`| ${r.state} | ${r.enabled.join(', ') || '—'} | ${events.filter(e => !r.enabled.includes(e)).join(', ') || '—'} |`)
	}
	if (report.deadEnds.length) console.log('\ndead ends:', report.deadEnds.join(' ; '))
	const va = verifyAssertions(def)
	report.assertions = va
	console.log(`\nassertions: ${va.status} (${va.results.length})`)
	for (const r of va.results) {
		const w = r.witness ?? r.counterexample ?? null
		console.log(`  ${r.status.toUpperCase()} ${r.path.join('/')} [${r.kind}]` + (r.status === 'fail' ? '  ' + JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => !['path', 'kind', 'status'].includes(k)))).slice(0, 600) : (r.applicability ? ` applicability=${r.applicability}` : '') + (r.maximumSteps !== undefined ? ` maxSteps=${r.maximumSteps}` : '')))
	}
}
if (out) writeFileSync(out, JSON.stringify(report, null, '\t'))
