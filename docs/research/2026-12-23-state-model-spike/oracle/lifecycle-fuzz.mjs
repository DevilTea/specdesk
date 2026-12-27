// 把 bedrock/lifecycle 當黑盒子跑，和 lifecycle.mjs 攤平的結果比：合不合法、走得到的快照、每一個快照可用的公開事件和去到哪裡、是不是 final。
// 只執行，不讀它的原始碼。用法：node --no-warnings --experimental-transform-types lifecycle-fuzz.mjs [幾份]
import { registerHooks } from 'node:module'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
registerHooks({ resolve(s, c, n) { if (s.startsWith('.') && c.parentURL) for (const e of ['.ts', '/index.ts']) { const u = new URL(s + e, c.parentURL); if (existsSync(fileURLToPath(u))) return n(u.href, c) } return n(s, c) } })
const B = await import(new URL('../../../../packages/bedrock/src/lifecycle/index.ts', import.meta.url).href)
const { flatten } = await import('./lifecycle.mjs')
let s0; const rnd = () => { s0 = (s0 * 1103515245 + 12345) % 2147483648; return s0 / 2147483648 }, ri = n => Math.floor(rnd() * n), P = p => rnd() < p, pick = a => a[ri(a.length)]
function fsm(id) {
  const n = 2 + ri(3), names = Array.from({ length: n }, (_, i) => `s${i}`), states = {}, last = P(0.6)
  names.forEach((s, i) => { const on = {}; for (const e of ['x', 'y', 'z']) if (P(0.55)) on[e] = pick(names); states[s] = last && i === n - 1 ? { type: 'final' } : { on } })
  const emits = {}
  const ts = Object.entries(states).flatMap(([s, q]) => Object.entries(q.on ?? {}).map(([event, target]) => ({ source: s, event, target })))
  for (const g of ['g', 'h']) if (P(0.6) && ts.length) { const t = pick(ts), f = {}; for (const k of ['target', 'event', 'source']) if (P(k === 'target' ? 0.6 : 0.3)) f[k] = t[k]; if (!Object.keys(f).length) f.target = t.target; emits[g] = f }
  return { kind: 'fsm', id, initial: 's0', states, emits }
}
const evs = c => c.kind === 'fsm' ? ['x', 'y', 'z'].filter(e => Object.values(c.states).some(q => q.on?.[e])) : Object.keys(c.events)
const fin = c => c.kind === 'fsm' ? Object.values(c.states).some(q => q.type === 'final') : !!c.finalMembers
function comp(id, depth) {
  const defs = {}, members = {}, k = 1 + ri(3)
  for (let i = 0; i < k; i++) { const d = depth && P(0.4) ? comp(`d${i}`, depth - 1) : fsm(`d${i}`); if (!evs(d).length) continue; defs[`d${i}`] = d; members[`m${i}`] = `d${i}` }
  if (P(0.2) && Object.keys(defs).length) members.mm = Object.keys(defs)[0]
  const ms = Object.keys(members), dest = () => { const m = pick(ms); return { member: m, event: pick(evs(defs[members[m]])) } }
  if (!ms.length) return comp(id, depth)
  const events = {}, routes = [], emits = {}, sig = () => { const m = pick(ms), g = Object.keys(defs[members[m]].emits ?? {}); return g.length ? { member: m, signal: pick(g) } : null }
  for (const e of ['x', 'y', 'z']) if (P(0.7)) { const a = [dest()]; if (P(0.4)) { const b = dest(); if (b.member !== a[0].member || P(0.2)) a.push(b) } events[e] = a }
  if (!Object.keys(events).length) events.x = [dest()]
  for (let i = ri(3); i-- > 0;) { const from = sig(); if (from) routes.push({ from, to: Array.from({ length: P(0.2) ? 2 : 1 }, () => ({ ...dest(), ...(P(0.75) ? { optional: true } : {}) })) }) }
  if (P(0.5)) { const g = sig(); if (g) emits.g = g }
  const fs = ms.filter(m => fin(defs[members[m]])), finalMembers = fs.length && P(0.6) ? fs.filter((_, i) => i === 0 || P(0.6)) : undefined
  if (finalMembers && P(0.7)) emits.h = { final: true }
  return { kind: 'composition', id, defs, members, events, routes, emits, ...(finalMembers ? { finalMembers } : {}) }
}
const make = seed => { s0 = seed * 7919 + 17; for (let i = 0; i < 4; i++) rnd(); return comp('root', 1) }
let bad = 0; const tally = {}
const put = k => tally[k] = (tally[k] ?? 0) + 1
const paths = (s, p = '', o = {}) => { for (const [k, v] of Object.entries(s)) typeof v === 'string' ? o[p + k] = v : paths(v, p + k + '.', o); return o }
const nm = s => Object.entries(paths(s)).sort().map(([k, v]) => `${k}=${v}`).join(' ')
for (let seed = 1; seed <= Number(process.argv[2] ?? 2000); seed++) {
  const c = make(seed), z = flatten({ key: 'c', ...c }), d = B.defineLifecycle(c), errs = d.diagnostics.filter(x => x.severity !== 'warning')
  if (d.valid !== !z.bad) { put('合不合法不同'); if (bad++ < 5) console.log(seed, z.bad, errs.map(e => [e.code, e.message])); continue }
  if (!d.valid) { put('不合法 ' + errs[0].code); continue }
  const norm = s => Object.entries(z.at[s]).sort().map(([k, v]) => `${k}=${v}`).join(' ')
  const mine = new Set(Object.entries(z.states).flatMap(([s, q]) => [`${norm(s)}|${q.type ?? ''}`, ...Object.entries(q.on).map(([e, t]) => `${norm(s)}|${e}|${norm(t)}`)]))
  const his = new Set([...B.getReachableStates(d)].map(s => `${nm(s)}|${B.isFinalState(d, s) ? 'final' : ''}`)), snaps = new Map([...B.getReachableStates(d)].map(s => [nm(s), s]))
  for (const [n, s] of snaps) for (const e of B.getEnabledEvents(d, s)) his.add(`${n}|${e}|${nm(B.transition(d, s, e).transition.target)}`)
  const diff = [...mine].filter(x => !his.has(x)).concat([...his].filter(x => !mine.has(x)).map(x => '他有 ' + x))
  put(diff.length ? '不同' : Object.values(z.states).some(q => q.type) ? '相同，有 final' : '相同')
  if (diff.length && bad++ < 5) console.log(seed, diff.slice(0, 4))
}
console.log(tally)
