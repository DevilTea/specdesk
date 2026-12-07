// 用法：node lib/anchors.mjs <lifecycle.resource.json> <rules.json>
// 整合層的錨點檢查：Rule 的錨點解析得到；條件事件至少連到一條 condition Rule；列出沒有任何 Rule 的事件和狀態。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
const [resFile, rulesFile] = process.argv.slice(2)
const res = JSON.parse(readFileSync(resFile, 'utf8'))
const config = JSON.parse(readFileSync(join(dirname(resFile), res.model), 'utf8'))
const rules = JSON.parse(readFileSync(rulesFile, 'utf8')).rules
const events = new Set(config.kind === 'fsm' ? Object.values(config.states).flatMap(s => Object.keys(s.on ?? {})) : Object.keys(config.events))
const states = new Set(config.kind === 'fsm' ? Object.keys(config.states) : Object.entries(config.members).flatMap(([m, d]) => Object.keys(config.defs[d].states).map(s => `${m}=${s}`)))
let problems = 0
const anchorsOf = r => [r.anchor.event ?? r.anchor.state, ...(r.also ?? [])]
for (const r of rules) for (const a of anchorsOf(r)) if (!events.has(a) && !states.has(a)) { problems++; console.log(`DANGLING  ${r.id} → ${a}`) }
const cover = new Map(); for (const r of rules) for (const a of anchorsOf(r)) cover.set(a, [...(cover.get(a) ?? []), r])
for (const e of events) {
	const meta = res.events?.[e]
	if (!meta) { problems++; console.log(`NO-META   事件 ${e} 沒有標題和發動者`) }
	if (meta?.condition && !(cover.get(e) ?? []).some(r => r.kind === 'condition')) { problems++; console.log(`NO-COND   條件事件 ${e} 沒有連到 condition Rule`) }
}
for (const s of states) if (res.states && !res.states[s]) { problems++; console.log(`NO-META   狀態 ${s} 沒有敘述`) }
const bare = [...events].filter(e => !cover.has(e))
console.log(`events=${events.size} states=${states.size} rules=${rules.length} anchors=${rules.reduce((n, r) => n + anchorsOf(r).length, 0)} problems=${problems}`)
console.log(`沒有任何 Rule 的事件（${bare.length}）：${bare.join(', ')}`)
console.log(`沒有任何 Rule 的狀態：${[...states].filter(s => !cover.has(s)).length}／${states.size}`)
