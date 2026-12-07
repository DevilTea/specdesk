// 用法：node lib/gherkin.mjs <lifecycle.resource.json> <rules.json> <輸出資料夾>
// 從模型路徑產生 Gherkin（原則 5）。兩種覆蓋：
//   global   ：merifold generateTestPlan 的預設（合成後每一條可達邊一個案例）
//   declared ：整合層自己算——每個「公開事件 × 它實際造成的成員層轉換」一個案例（宣告層的轉換覆蓋）
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { assertValidDefinition, define, generateTestPlan, getInitialState, getReachableTransitions } from '@deviltea/merifold'

const [resFile, rulesFile, outDir] = process.argv.slice(2)
const res = JSON.parse(readFileSync(resFile, 'utf8'))
const config = JSON.parse(readFileSync(join(dirname(resFile), res.model), 'utf8'))
const rules = JSON.parse(readFileSync(rulesFile, 'utf8'))
const def = define(config)
assertValidDefinition(def)
mkdirSync(outDir, { recursive: true })

const key = s => JSON.stringify(Object.entries(s).sort())
const rulesOfEvent = e => rules.rules.filter(r => r.anchor.event === e || (r.also ?? []).includes(e))
const rulesOfState = k => rules.rules.filter(r => r.anchor.state === k || (r.also ?? []).includes(k))
const statePhrases = s => Object.entries(s).map(([m, v]) => res.states[`${m}=${v}`] ?? `${m}=${v}`)
const diffPhrases = (a, b) => Object.keys(b).filter(m => a[m] !== b[m]).map(m => res.states[`${m}=${b[m]}`] ?? `${m}=${b[m]}`)
const phrase = e => res.events[e]?.phrase ?? e

function scenario(title, steps, tags) {
	const out = []
	if (tags.length) out.push('  ' + tags.map(t => '@' + t).join(' '))
	out.push(`  Scenario: ${title}`)
	out.push(`    Given 一個剛開的變更集`)
	steps.forEach((st, i) => {
		const last = i === steps.length - 1
		out.push(`    ${last ? 'When' : (i === 0 ? 'And' : 'And')} ${phrase(st.event)}`)
		if (last) {
			if (st.accepted === false) out.push('    Then 這個操作被拒絕，狀態不變')
			else {
				const d = diffPhrases(st.source, st.snapshot)
				;(d.length ? d : ['狀態不變']).forEach((p, j) => out.push(`    ${j === 0 ? 'Then' : 'And'} ${p}`))
			}
		}
	})
	return out.join('\n')
}

// --- global：merifold 的測試計畫 ---
const plan = generateTestPlan(def, { compact: true })
writeFileSync(join(outDir, 'test-plan.global.json'), JSON.stringify(plan))
const globalCases = plan.scopes[0].cases.filter(c => c.steps.length)
const globalFeature = [`Feature: ${res.subject.title}（global：合成後每條可達邊）`, '', ...globalCases.map((c, i) =>
	scenario(`#${i + 1} ${c.events.join(' → ')}`, c.steps, [...new Set(c.events.flatMap(e => rulesOfEvent(e).map(r => r.id)))]))].join('\n\n')
writeFileSync(join(outDir, 'generated.global.feature'), globalFeature)

// --- declared：每個（事件 × 成員層效果）一個案例 ---
const transitions = [...getReachableTransitions(def)].map(r => r.transition)
const init = getInitialState(def)
const adj = new Map()
for (const t of transitions) { const k = key(t.source); if (!adj.has(k)) adj.set(k, []); adj.get(k).push(t) }
const pathTo = new Map([[key(init), []]])
const queue = [init]
while (queue.length) {
	const s = queue.shift()
	for (const t of (adj.get(key(s)) ?? []).sort((a, b) => a.event < b.event ? -1 : 1)) {
		if (!pathTo.has(key(t.target))) { pathTo.set(key(t.target), [...pathTo.get(key(s)), { event: t.event, source: t.source, snapshot: t.target, accepted: true }]); queue.push(t.target) }
	}
}
const dests = e => (config.events?.[e] ?? [{ member: null }]).map(d => d.member)
const sig = t => t.event + '|' + (config.kind === 'fsm' ? `${Object.values(t.source)[0]}>${Object.values(t.target)[0]}` : dests(t.event).map(m => `${m}:${t.source[m]}>${t.target[m]}`).join(','))
const chosen = new Map()
for (const t of transitions) {
	const steps = [...pathTo.get(key(t.source)), { event: t.event, source: t.source, snapshot: t.target, accepted: true }]
	const k = sig(t)
	if (!chosen.has(k) || chosen.get(k).length > steps.length) chosen.set(k, steps)
}
const declaredCases = [...chosen.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1)
const byEvent = new Map()
for (const [k, steps] of declaredCases) { const e = k.split('|')[0]; if (!byEvent.has(e)) byEvent.set(e, []); byEvent.get(e).push(steps) }
const blocks = [`Feature: ${res.subject.title}（declared：每個事件 × 成員層效果）`]
for (const [e, list] of byEvent) {
	const rs = rulesOfEvent(e)
	blocks.push(`  # ── 轉換：${e}（${phrase(e)}）` + (rs.length ? '\n' + rs.map(r => `  #    ${r.id}［${r.kind}］${r.statement}`).join('\n') : '\n  #    （沒有錨定的 Rule）'))
	list.forEach((steps, i) => blocks.push(scenario(`${phrase(e)}${list.length > 1 ? `（${i + 1}／${list.length}）` : ''}`, steps, rs.map(r => r.id))))
}
writeFileSync(join(outDir, 'generated.declared.feature'), blocks.join('\n\n'))

const distinctSteps = f => new Set(f.split('\n').filter(l => /^\s+(Given|When|Then|And) /.test(l)).map(l => l.trim().replace(/^(Given|When|Then|And) /, ''))).size
const stats = {
	model: { reachableStates: plan.denominators.states, reachableTransitions: plan.denominators.transitions, publicEvents: Object.keys(config.events ?? {}).length },
	global: { scenarios: globalCases.length, featureBytes: globalFeature.length, planBytes: JSON.stringify(plan).length, distinctStepSentences: distinctSteps(globalFeature) },
	declared: { scenarios: declaredCases.length, featureBytes: blocks.join('\n\n').length, distinctStepSentences: distinctSteps(blocks.join('\n\n')), longestPath: Math.max(...declaredCases.map(c => c[1].length)) },
	phrases: { events: Object.keys(res.events).length, states: Object.keys(res.states).length },
}
writeFileSync(join(outDir, 'gherkin.stats.json'), JSON.stringify(stats, null, '\t'))
console.log(JSON.stringify(stats, null, 1))
