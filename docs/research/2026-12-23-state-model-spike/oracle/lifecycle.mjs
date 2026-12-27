// 合成的 Lifecycle（17 章 §2、§8.1；語意照 packages/bedrock/docs/lifecycle/README.md「Composition」）。
// 把走得到的每一個快照各當成一個狀態，攤平成一張單一的狀態圖，後面的驗算就和單一狀態圖一樣走。
//
// - 公開事件：所有目的地都可用才可用。finalMembers 全部是 final 之後，不再接受任何公開事件。
// - 一次事件引起的全部行為分成一批一批：同一批都看這批開始前的快照；選填的目的地不可用時略過；
//   同一個 member 剩下不只一個事件、必要的目的地不可用、停不下來，都是規格不合法。
// - 子合成先跑完自己的一整串，它的公開 signal 才到這一層。signal 有幾次就送幾次，不去除重複。
// - 完成 signal（{ final: true }）：routes 都跑完，最後才看是不是 final。

const MOST = 20000 // 最多幾個快照；超過就不查

class Broken extends Error {} // 規格不合法：衝突、必要的投遞失敗、停不下來、寫錯的引用
class Huge extends Error {}

const own = (o, k) => o !== undefined && o !== null && Object.prototype.hasOwnProperty.call(o, k)
const isComposite = c => c.kind === 'composition' || c.members !== undefined

// 一台機器：start 起始快照、run(快照, 事件) → { to, signals } 或 undefined（不可用）、done(快照) 是不是 final。
// 單一狀態圖的快照是狀態的名稱，合成的是 { member: 快照 }
function machine(config, scope = [], depth = 0) {
  if (depth > 50) throw new Broken('宣告互相引用')
  if (!isComposite(config)) {
    if (!own(config.states, config.initial)) throw new Broken(`沒有起始狀態 ${config.initial}`)
    for (const [s, q] of Object.entries(config.states)) for (const to of Object.values(q.on ?? {})) if (!own(config.states, to)) throw new Broken(`${s} 指到不存在的狀態 ${to}`)
    return {
      config, start: config.initial,
      events: [...new Set(Object.values(config.states).flatMap(q => Object.keys(q.on ?? {})))],
      done: s => config.states[s].type === 'final',
      run(s, event) {
        const on = config.states[s].on
        if (!own(on, event)) return undefined
        const to = on[event]
        return { to, signals: Object.entries(config.emits ?? {}).filter(([, f]) => (f.source === undefined || f.source === s) && (f.event === undefined || f.event === event) && (f.target === undefined || f.target === to)).map(([k]) => k) }
      },
    }
  }
  // 宣告照詞法範圍找：從裡面往外，被引用的合成在它自己宣告的位置找自己的 member
  const inner = [...scope, config.defs ?? {}], members = {}
  for (const [k, name] of Object.entries(config.members)) {
    let at = inner.length - 1
    while (at >= 0 && !own(inner[at], name)) at--
    if (at < 0) throw new Broken(`member ${k} 指到不存在的 ${name}`)
    members[k] = machine(inner[at][name], inner.slice(0, at + 1), depth + 1)
  }
  const events = config.events ?? {}, routes = config.routes ?? [], names = Object.keys(members)
  for (const d of [...Object.values(events).flat(), ...routes.flatMap(r => [r.from, ...r.to]), ...Object.values(config.emits ?? {}).filter(e => e.member !== undefined)]) if (!own(members, d.member)) throw new Broken(`沒有 member ${d.member}`)
  const done = s => config.finalMembers !== undefined && config.finalMembers.every(k => members[k].done(s[k]))
  return {
    config, members, done, start: Object.fromEntries(names.map(k => [k, members[k].start])), events: Object.keys(events),
    run(s, event) {
      if (!own(events, event) || done(s)) return undefined
      let batch = events[event]
      if (batch.some(d => members[d.member].run(s[d.member], d.event) === undefined)) return undefined
      let now = s
      const signals = [], seen = new Set()
      while (batch.length) {
        const here = JSON.stringify([now, batch.map(d => [d.member, d.event, !!d.optional]).sort()])
        if (seen.has(here) || seen.size > 1000) throw new Broken(`事件 ${event} 停不下來`)
        seen.add(here)
        const moves = new Map(), next = []
        for (const d of batch) {
          const r = members[d.member].run(now[d.member], d.event)
          if (r === undefined) { if (d.optional) continue; throw new Broken(`事件 ${event} 必要的投遞 ${d.member}.${d.event} 不可用`) }
          if (moves.has(d.member)) throw new Broken(`事件 ${event} 同一批送給 ${d.member} 不只一個事件`)
          moves.set(d.member, r)
        }
        now = { ...now }
        for (const [k, r] of moves) {
          now[k] = r.to
          for (const g of r.signals) {
            for (const w of routes) if (w.from.member === k && w.from.signal === g) next.push(...w.to)
            for (const [name, e] of Object.entries(config.emits ?? {})) if (e.member === k && e.signal === g) signals.push(name)
          }
        }
        batch = next
      }
      if (done(now)) for (const [name, e] of Object.entries(config.emits ?? {})) if (e.final) signals.push(name)
      return { to: now, signals }
    },
  }
}

// 每一條 member 路徑（用 . 接起來）現在的狀態
function paths(s, prefix = '', out = {}) {
  for (const [k, v] of Object.entries(s)) if (typeof v === 'string') out[prefix + k] = v; else paths(v, `${prefix}${k}.`, out)
  return out
}
const nameOf = s => typeof s === 'string' ? s : Object.entries(paths(s)).map(([k, v]) => `${k}=${v}`).join(' ')

// 走得到的每一個快照
function explore(m) {
  const all = new Map([[nameOf(m.start), m.start]]), on = {}
  for (const [name, s] of all) {
    on[name] = {}
    for (const e of m.events) {
      const r = m.run(s, e)
      if (r === undefined) continue
      const to = nameOf(r.to)
      on[name][e] = to
      if (!all.has(to)) { if (all.size >= MOST) throw new Huge(`超過 ${MOST} 種狀態的組合`); all.set(to, r.to) }
    }
  }
  return { all, on }
}
// 每一個宣告都分開檢查，沒有用到的也算
function every(config, scope = []) {
  if (!isComposite(config)) return
  const inner = [...scope, config.defs ?? {}]
  for (const d of Object.values(config.defs ?? {})) { every(d, inner); explore(machine(d, inner)) }
}

const cache = new WeakMap()
// 一份 Lifecycle 攤平之後：{ key, per, initial, states: { <名字>: { on, type? } }, at: { <名字>: { <member 路徑>: 狀態 } } | null, bad?, huge? }
export function flatten(data) {
  let z = cache.get(data)
  if (z) return z
  if (!isComposite(data)) z = { ...data, at: null }
  else {
    z = { key: data.key, ...(data.per === undefined ? {} : { per: data.per }), initial: '', states: { '': {} }, at: { '': {} } }
    try {
      every(data)
      const m = machine(data), { all, on } = explore(m)
      z.initial = nameOf(m.start); z.states = {}; z.at = {}
      for (const [name, s] of all) { z.states[name] = { on: on[name], ...(m.done(s) ? { type: 'final' } : {}) }; z.at[name] = paths(s) }
    } catch (e) {
      if (e instanceof Broken) z.bad = e.message; else if (e instanceof Huge) z.huge = e.message; else throw e
    }
  }
  cache.set(data, z)
  return z
}
export const memberPath = m => Array.isArray(m) ? m.join('.') : m

// { state } 說的是攤平之後的哪幾個狀態
export function statesIn(flat, x) {
  if (!flat.at) { if (x.state.member !== undefined) throw new Error(`${flat.key} 不是合成的，不能寫 member`); return x.in }
  const p = memberPath(x.state.member)
  return Object.keys(flat.states).filter(s => {
    if (!own(flat.at[s], p) && !flat.bad && !flat.huge) throw new Error(`${flat.key} 沒有 member ${p}`)
    return x.in.includes(flat.at[s][p])
  })
}

// 一個公開事件送得到哪幾條 member 路徑（D503 (3)）：只看寫法，目的地加上沿 routes（含 optional）送得到的，不看當時的狀態。
// 單一狀態圖是 ''。signal 也只看寫法：那個 member 收到這個事件時，有沒有一個轉換送得出它
export function reached(data, event) {
  const out = new Set()
  const go = (config, scope, ev, prefix) => { // 回傳送得出哪些 signal
    if (!isComposite(config)) {
      out.add(prefix.slice(0, -1))
      const ts = Object.entries(config.states).filter(([, q]) => own(q.on, ev)).map(([s, q]) => [s, q.on[ev]])
      return new Set(Object.entries(config.emits ?? {}).filter(([, f]) => (f.event === undefined || f.event === ev) && ts.some(([s, t]) => (f.source === undefined || f.source === s) && (f.target === undefined || f.target === t))).map(([k]) => k))
    }
    const inner = [...scope, config.defs ?? {}], seen = new Set(), signals = new Set(), todo = [...(config.events?.[ev] ?? [])]
    while (todo.length) {
      const d = todo.pop(), id = JSON.stringify([d.member, d.event])
      if (seen.has(id)) continue
      seen.add(id)
      let at = inner.length - 1
      while (at >= 0 && !own(inner[at], config.members[d.member])) at--
      for (const g of go(inner[at][config.members[d.member]], inner.slice(0, at + 1), d.event, `${prefix}${d.member}.`)) {
        for (const r of config.routes ?? []) if (r.from.member === d.member && r.from.signal === g) todo.push(...r.to)
        for (const [k, e] of Object.entries(config.emits ?? {})) if (e.member === d.member && e.signal === g) signals.add(k)
      }
    }
    for (const [k, e] of Object.entries(config.emits ?? {})) if (e.final) signals.add(k)
    return signals
  }
  go(data, [], event, '')
  return out
}
