// 用法：node lib/escape.mjs <lifecycle.resource.json> [--goal=final]
// 整合層的示範檢查（merifold 沒有）：只靠「使用者能無條件發動」的事件（actor=user 而且不是條件事件），
// 每個可達的非 final 狀態能不能走到 final？merifold 的 recoverability 把環境事件和條件事件也算成可走的路。
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { define, getReachableStates, getReachableTransitions, isFinalState } from '@deviltea/merifold'
const resFile = process.argv[2]
const res = JSON.parse(readFileSync(resFile, 'utf8'))
const config = JSON.parse(readFileSync(join(dirname(resFile), res.model), 'utf8'))
const def = define(config)
const key = s => JSON.stringify(Object.entries(s).sort())
const free = e => res.events[e]?.actor === 'user' && !res.events[e]?.condition && !res.events[e]?.operation
const states = [...getReachableStates(def)]
const rev = new Map()
for (const { transition: t } of getReachableTransitions(def)) if (free(t.event) && key(t.source) !== key(t.target)) { const k = key(t.target); rev.set(k, [...(rev.get(k) ?? []), key(t.source)]) }
const ok = new Set(states.filter(s => isFinalState(def, s)).map(key))
const q = [...ok]
while (q.length) for (const p of rev.get(q.shift()) ?? []) if (!ok.has(p)) { ok.add(p); q.push(p) }
const transientOf = s => config.kind === 'composition' && Object.entries(s).some(([m, v]) => config.defs[config.members[m]].states[v]?.transient)
const stuck = states.filter(s => !ok.has(key(s)))
const stable = stuck.filter(s => !transientOf(s))
console.log(`可達狀態 ${states.length}；只靠使用者的無條件事件到不了 final 的：${stuck.length}（其中不是過渡步驟的：${stable.length}）`)
const fmt = s => Object.entries(s).map(([k, v]) => `${k}=${v}`).join(' ')
for (const s of stable.slice(0, 12)) console.log('  STUCK ' + fmt(s))
if (stable.length > 12) console.log(`  …另外 ${stable.length - 12} 個`)
