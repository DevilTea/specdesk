// 給 fuzz 用的另一份答案：照 17 章的文字把小規格的每一步直接列出來，不用驗算的任何程式（合成的 Lifecycle 也自己走）。
// 只做 fuzz 的 gen、genHap、genIds、genComp、genBorn、genLims、genTwice 產生得出來、而且小的寫法；做不到的回 { skip }。
//
// 比不了的（一律 skip，所以這些地方對不對，這裡看不出來）：
// - 文字的 pattern、maxLength：哪些值合型別這裡不看。GEN=text 另外有一份照文字算的答案，可是只有約 3% 的份數說得出結論。
// - 決策表，和 choices 的限制（choice 錨點）；操作有好幾個成功結果時也不做。
// - 寫死的日期（instant 的固定值）；日期只走相對的先後，一格一小時。
// - 兩份以上的 Lifecycle、用名詞指出來的主體、不相關的期限、期限的 each 和 outcome。
// - 一個整份換掉、另一個逐筆改同一份清單，或同一筆一個移除、一個改（好幾個 effect）。
// 別的主體會改到共用的資料、清單放不下、數超出 lim 時記 cut，只說得出一邊的結論。
//
// 回 { fails, holds }：fails 是只走確定做得到的步驟就有反例（reachability 是全部看完也走不到），holds 是連可能做得到的都看完、沒有反例。
// 兩個都不是 true 就是這裡也說不出來。清單的筆數照呼叫的人給的，放不下的那一步不走，記 cut，之後不說 holds（reachability、recoverability 不說 fails）。
//
// 名字：規格寫出來的，加上夠用的幾個別的。用不完的編號挑過就不能再挑，可是已經不在資料裡、主張也分不出來的，再拿來當新的沒有差別，只記分得出來的。
// 沒有寫上下限的整數，加減到正負 lim 之外的那一步也不走，記 cut。
// 只看主張說的那一個主體。別的主體會改到共用的資料時記 cut。

const U = Symbol('不知道'), TOP = 'TOP', MOST = 3000
const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k)
class Skip extends Error {}

// ── 合成的 Lifecycle：照 bedrock/lifecycle README 的「Composition」──
function starts(c, scope = []) { return c.members ? Object.fromEntries(Object.entries(c.members).map(([k, d]) => { const [x, s] = find(c, scope, d); return [k, starts(x, s)] })) : c.initial }
function find(c, scope, name) { const all = [...scope, c.defs ?? {}]; for (let i = all.length - 1; i >= 0; i--) if (has(all[i], name)) return [all[i][name], all.slice(0, i + 1)]; throw new Skip('member') }
function ended(c, s, scope = []) { if (!c.members) return c.states[s].type === 'final'; return !!c.finalMembers && c.finalMembers.every(k => { const [x, z] = find(c, scope, c.members[k]); return ended(x, s[k], z) }) }
// 送一個事件：不可用是 null，不然是 [新的快照, 送出的 signal]
function send(c, s, ev, scope = []) {
  if (!c.members) {
    const to = c.states[s].on?.[ev]
    return to === undefined ? null : [to, Object.entries(c.emits ?? {}).filter(([, e]) => (e.source ?? s) === s && (e.event ?? ev) === ev && (e.target ?? to) === to).map(e => e[0])]
  }
  if (!c.events[ev] || ended(c, s, scope)) return null
  const one = (now, d) => { const [x, z] = find(c, scope, c.members[d.member]); return send(x, now[d.member], d.event, z) }
  if (c.events[ev].some(d => !one(s, d))) return null
  let todo = c.events[ev], now = s; const out = []
  for (let n = 0; todo.length; n++) {
    if (n > 50) throw new Skip('停不下來')
    const before = now, next = [], got = new Set()
    now = { ...now }
    for (const d of todo) {
      const r = one(before, d)
      if (!r) { if (d.optional) continue; throw new Skip('必要的送不到') }
      if (got.has(d.member)) throw new Skip('同一批兩個事件')
      got.add(d.member); now[d.member] = r[0]
      for (const g of r[1]) { for (const w of c.routes ?? []) if (w.from.member === d.member && w.from.signal === g) next.push(...w.to); for (const [k, e] of Object.entries(c.emits ?? {})) if (e.member === d.member && e.signal === g) out.push(k) }
    }
    todo = next
  }
  if (ended(c, now, scope)) for (const [k, e] of Object.entries(c.emits ?? {})) if (e.final) out.push(k)
  return [now, out]
}

export function plain(batch, { size, most = MOST, lim = Infinity }) {
  try { return run(batch, size, most, lim) } catch (e) { if (e instanceof Skip) return { skip: e.message }; throw e }
}
function run(batch, size, most, lim) {
  const of = k => batch.filter(b => b.kind === k).map(b => b.data), nouns = Object.fromEntries(of('noun').map(n => [n.key, n])), ops = of('operation'), lcs = of('lifecycle'), rules = of('rule'), lc = lcs[0]
  if (lcs.length > 1) throw new Skip('兩份 Lifecycle')
  const preds = Object.assign({}, ...rules.map(r => r.expression?.predicates ?? {})), claim = rules.map(r => r.expression?.claims?.c).find(Boolean), anchors = rules.flatMap(r => (r.anchors ?? []).map(a => ({ ...a, rule: r })))
  if ([...Object.values(nouns), ...lcs].some(d => d.per?.noun)) throw new Skip('主體用名詞指出來')
  if (rules.some(r => r.decisionTable) || anchors.some(a => a.kind === 'choice' || (a.operationId && ['condition', 'permission'].includes(a.kind) && !a.outcome))) throw new Skip('決策表、挑的值的限制')
  if (/"(pattern|maxLength)":/.test(JSON.stringify(Object.values(nouns).map(n => n.type)))) throw new Skip('文字的樣式') // 哪些值合型別，這裡不看
  // 沒有寫上下限、數得完幾個才試的整數（參數、挑的值、設定），只有拿來當名字才看得完；和數字比、加減的不做
  const wide = k => nouns[k]?.type.type === 'integer' && (nouns[k].type.min === undefined || nouns[k].type.max === undefined) && (!changed0.has(k) || !has(nouns[k], 'initial') || nouns[k].outside), changed0 = new Set(ops.flatMap(o => o.outcomes.flatMap(x => x.changes)))
  { const see = x => { if (Array.isArray(x)) return x.forEach(see); if (x === null || typeof x !== 'object') return; if (['lt', 'lte', 'gt', 'gte', 'add', 'sub'].includes(x.op) && x.args.some(a => wide(a?.noun))) throw new Skip('沒有上下限的數字'); if (['eq', 'neq'].includes(x.op) && x.args.some(a => wide(a?.noun)) && x.args.some(a => a?.literal)) throw new Skip('沒有上下限的數字'); Object.values(x).forEach(see) }; see(batch.map(b => b.data)) }
  const hour = 2, dur = s => s === 'PT0S' ? 0 : Number(/^PT(\d)H$/.exec(s)?.[1] ?? NaN) * hour, clock = Object.values(nouns).find(n => n.outside === 'increasing')?.key, dues = anchors.filter(a => a.within), timed = !!clock || dues.length > 0
  const writes = o => new Set(o.outcomes.flatMap(x => x.changes)), changed = new Set(ops.flatMap(o => [...writes(o)])), kept = Object.keys(nouns).filter(k => k !== clock && (changed.has(k) || has(nouns[k], 'initial') || nouns[k].outside))
  if (JSON.stringify(batch).includes('"instant","value"')) throw new Skip('寫死的日期')
  if (kept.some(k => changed.has(k) && nouns[k].per === undefined)) throw new Skip('沒有寫屬於誰')
  const listOf = k => nouns[k].type.type === 'list', cap = Object.fromEntries(kept.filter(listOf).map(k => [k, Math.max(typeof size === 'number' ? size : size[k] ?? Math.min(...Object.values(size)), (nouns[k].initial?.length ?? 0) + 1)]))

  // ── 主體：只有 l 這一種 ──
  const subject = lc && lc.per !== 'system', mine = k => subject && nouns[k]?.per?.lifecycleId !== undefined, made = ops.some(o => o.outcomes.some(x => x.creates))
  const walk = (x, f) => { if (Array.isArray(x)) x.forEach(y => walk(y, f)); else if (x && typeof x === 'object') { f(x); if (typeof x.predicate === 'string') walk(preds[x.predicate].predicate, f); Object.values(x).forEach(y => typeof y === 'object' && walk(y, f)) } }
  const reads = (x, params = []) => { const out = { nouns: new Set(), state: false, ops: new Set() }; walk(x, y => { if (typeof y.noun === 'string' && !params.includes(y.noun)) out.nouns.add(y.noun); if (typeof y.list === 'string' && y.op) out.nouns.add(y.list); if (y.state) out.state = true; if (y.happens) out.ops.add(y.happens.operationId) }); return out }
  const info = Object.fromEntries(ops.map(o => {
    const as = anchors.filter(a => a.operationId === o.key), effs = as.filter(a => a.kind === 'effect').flatMap(a => a.rule.expression.effects.filter(e => e.outcome === a.outcome)), picks = o.outcomes.flatMap(x => (x.choices ?? []).map(c => c.noun))
    const seen = [...as.filter(a => a.predicate).map(a => reads({ predicate: a.predicate }, o.params)), ...effs.map(e => reads(e.set, [...o.params, ...(o.outcomes.find(x => x.key === e.outcome).choices ?? []).map(c => c.noun)]))]
    const refs = [...o.params, ...picks].filter(p => nouns[p].type.type === 'ref').map(p => nouns[p].type.list), all = new Set([...seen.flatMap(s => [...s.nouns]), ...writes(o), ...refs]), creates = o.outcomes.some(x => x.creates)
    const touches = subject && ([...all].some(mine) || seen.some(s => s.state) || creates || o.outcomes.some(x => x.events?.length))
    // 碰到主體，又用參數去共用的清單找一筆：不知道是哪一對（§1.3）。這裡從寬當成可能，少說確定
    return [o.key, { conds: as.filter(a => a.kind === 'condition' || a.kind === 'permission'), effs, musts: as.filter(a => a.kind === 'mustRun'), touches, creates, loose: touches && !creates && [...o.params, ...picks].length > 0 && [...all].some(k => nouns[k]?.type.type === 'list' && !mine(k)) }]
  }))
  const about = (() => { if (!subject) return false; const r = reads(claim); if (r.state || [...r.nouns].some(mine)) return true; return [...r.nouns].some(k => k !== clock && kept.includes(k)) ? [...r.ops].some(k => info[k].touches) : [...r.ops].some(k => info[k].touches) })()
  if (dues.length) { // 不相關的期限會擋住時間，可是照 §6 不放。看不出一定相關的不比
    const r = reads(claim), on = new Set(r.ops), near = k => on.has(k)
    for (let n = -1; n !== on.size + r.nouns.size;) { n = on.size + r.nouns.size; for (const o of ops) if (on.has(o.key) || [...writes(o)].some(k => r.nouns.has(k))) { on.add(o.key); for (const a of info[o.key].conds) if (a.predicate) for (const k of reads({ predicate: a.predicate }, o.params).nouns) r.nouns.add(k); for (const e of info[o.key].effs) for (const [k, y] of Object.entries(e.set)) if (r.nouns.has(k)) for (const q of reads(y, o.params).nouns) r.nouns.add(q) } }
    if (dues.some(a => !near(a.operationId))) throw new Skip('可能不相關的期限')
  }
  let cut = subject && !made && ops.some(o => info[o.key].touches && [...writes(o)].some(k => !mine(k)))
  const others = subject, apart = ops.every(o => !info[o.key].touches || [...writes(o)].every(mine))

  // ── 值 ──
  const words = new Set(), base = t => t.type === 'ref' ? nouns[t.list].type.fields[nouns[t.list].type.identity] : t
  walk(batch.map(b => b.data), x => { if (x.literal?.type === 'text') words.add(x.literal.value) }); for (const k of kept) for (const r of listOf(k) ? nouns[k].initial ?? [] : []) if (typeof r.id === 'string' && r.id !== '' && base(nouns[k].type.fields.id).type === 'text') words.add(r.id)
  const room = Object.values(cap).reduce((a, b) => a + b, 0) + kept.filter(k => !listOf(k)).length + 3
  const texts = [...words, ...Array.from({ length: room }, (_, i) => `新${i}`)], isId = t => t.type === 'text' || (t.type === 'integer' && (t.min === undefined || t.max === undefined))
  const range = (t, d) => { // 一個型別的每一個值
    const vs = t.type === 'ref' ? (d === TOP ? [] : d.v[t.list].map(r => r[nouns[t.list].type.identity])) : t.type === 'boolean' ? [false, true] : t.type === 'enum' ? t.values : t.type === 'text' ? texts
      : t.type === 'integer' ? t.min !== undefined && t.max !== undefined ? Array.from({ length: t.max - t.min + 1 }, (_, i) => Number(t.min) + i) : Array.from({ length: room + 3 }, (_, i) => Number(t.min ?? 0) + i) : null
    if (!vs) throw new Skip(`型別 ${t.type}`)
    return t.optional ? [...vs, null] : vs
  }
  const put = (v, t) => v === null || v === undefined ? null : t.type === 'list' ? v.map(r => Object.fromEntries(Object.entries(t.fields).map(([f, ft]) => [f, put(r[f], ft)]))) : base(t).type === 'integer' ? Number(v) : v
  const sort = (k, rows) => nouns[k].type.ordered ? rows : [...rows].sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
  const eq = (a, b) => a === U || b === U || a === null || b === null ? U : a === b
  // 會建立主體的操作，這一次沒有建立：沒有參數指出是哪一個，所以對每一個都是不知道
  const nobody = a => subject && info[a.op].creates && !ops.find(o => o.key === a.op).outcomes.find(x => x.key === a.outcome).creates
  // 一段條件裡有沒有說不出碰到哪一個的 happens
  const blur = (x, e) => { let r = false; walk(x, y => { if (y.happens && val(y, e) === U) r = true }); return r }
  // e：{ d 資料, over 參數和挑的值, act 剛做的事, row, p }
  const val = (x, e) => {
    if (e.d === TOP && !x.literal) return U
    if (x.absent) return null
    if (x.literal) { const { type, value } = x.literal; return type === 'integer' ? Number(value) : type === 'duration' ? dur(value) : value }
    if (x.predicate !== undefined) return val(preds[x.predicate].predicate, e)
    if (x.noun !== undefined) { if (e.over && has(e.over, x.noun)) return e.over[x.noun]; if (x.noun === clock) return 0; if (e.p && has(e.p, x.noun)) return e.p[x.noun]; if (!kept.includes(x.noun)) return U; return mine(x.noun) && !e.d.live ? U : e.d.v[x.noun] }
    if (x.field !== undefined) return e.row[x.field]
    if (x.state) { let s = e.d.live || !subject ? e.d.s : null; if (s === null) return U; for (const k of [x.state.member ?? []].flat().flatMap(k => k.split('.'))) s = s[k]; return x.in.includes(s) }
    if (x.happens) {
      const h = x.happens, a = e.act
      if (!a || a.op !== h.operationId || (h.outcome && h.outcome !== a.outcome)) return false
      let r = true
      for (const [k, w] of Object.entries(h.with ?? {})) { if (!has(a.args, k)) return false; const q = eq(a.args[k], val(w, e)); if (q === false) return false; if (q === U) r = U }
      return about && nobody(a) ? U : r // 說不出碰到的是哪一個（D570 (6)）
    }
    const go = y => val(y, e), truth = v => v === true || v === false ? v : U
    if (x.op === 'if') { const c = truth(go(x.condition)); return c === U ? U : go(c ? x.then : x.else) }
    if (x.list) {
      let n = 0, any = false
      for (const row of val({ noun: x.list }, e) === U ? [U] : val({ noun: x.list }, e)) { if (row === U) return U; const z = { ...e, row }; if (x.where) { const w = truth(val(x.where, z)); if (w === U) return U; if (!w) continue } n++; if (x.op === 'exists') { const h = x.holds ? truth(val(x.holds, z)) : true; if (h === U) return U; any ||= h } }
      if (!['exists', 'count'].includes(x.op)) throw new Skip(x.op)
      return x.op === 'count' ? n : any
    }
    if (x.op === 'all' || x.op === 'any') { for (const y of x.args) { const v = truth(go(y)); if (v === U) return U; if (v === (x.op === 'any')) return v } return x.op === 'all' }
    const [a, b] = x.args.map(go)
    if (x.op === 'isPresent') return a === U ? U : a !== null
    if (x.op === 'not') return truth(a) === U ? U : !a
    if ([a, b].some(v => v === U || v === null)) return U
    switch (x.op) { case 'eq': return a === b; case 'neq': return a !== b; case 'lt': return a < b; case 'lte': return a <= b; case 'gt': return a > b; case 'gte': return a >= b; case 'add': return a + b; case 'sub': return a - b; default: throw new Skip(x.op) }
  }

  // ── 一次呼叫：選到哪些結果（§1.4 第 1、2 點、§1.5）。[{ o 結果（null 是不知道會變成什麼）, sure }] ──
  const product = lists => lists.reduce((as, vs) => as.flatMap(a => vs.map(v => [...a, v])), [[]])
  const ready = (d, o) => d !== TOP && (!info[o.key].touches || info[o.key].creates || d.live)
  const chosen = (d, o, over) => {
    const m = info[o.key], at = k => o.outcomes.findIndex(x => x.key === k), look = m.creates && subject ? { ...d, live: true, s: starts(lc), v: { ...d.v, ...Object.fromEntries(kept.filter(mine).map(k => [k, first(k)])) } } : d
    const vs = m.conds.map(a => [at(a.outcome), a.predicate === undefined ? U : val({ predicate: a.predicate }, { d: look, over })]).map(([i, v]) => [i, v === true || v === false ? v : U])
    const bad = Math.min(Infinity, ...vs.filter(v => v[1] === false).map(v => v[0])), maybe = [...new Set(vs.filter(v => v[1] === U && v[0] <= bad).map(v => v[0]))], wins = o.outcomes.filter(x => x.kind === 'success' && x.source !== 'environment')
    if (wins.length !== 1) throw new Skip('好幾個成功')
    const list = [...new Set([...maybe.map(i => o.outcomes[i]), bad < Infinity ? o.outcomes[bad] : wins[0]])]
    return list.map(x => ({ o: swap(look, o, x, 0), sure: !maybe.length }))
  }
  const swap = (d, o, x, n) => { // 事件不可用就換掉
    if (n > 5) return null
    let s = x.creates && subject ? starts(lc) : d.s
    for (const e of x.events ?? []) { const r = send(lc, s, e.event); if (!r) return e.whenUnavailable === undefined ? null : swap(d, o, o.outcomes.find(y => y.key === e.whenUnavailable), n + 1); s = r[0] }
    return x
  }
  const first = k => has(nouns[k], 'initial') ? put(nouns[k].initial, nouns[k].type) : listOf(k) ? [] : U
  const idsIn = (d, seen = new Set()) => { for (const k of kept) { const v = d.v[k], t = nouns[k].type; if (t.type === 'list') { if (t.identity) for (const r of v) seen.add(r[t.identity]) } else if (v !== null && v !== U && isId(base(t))) seen.add(v) } return seen }
  // 做完：[{ d, over, sure }]，放不下的不回
  const finish = (d, o, x, params) => {
    if (!x) return [{ d: TOP, args: params, sure: false }]
    const cs = x.choices ?? [], out = []
    let picks = [{ over: params, sure: true }]
    for (const c of cs) {
      const t = nouns[c.noun].type, vs = range(t, d), big = isId(base(t))
      picks = picks.flatMap(p => {
        if (!c.fresh) return vs.length ? vs.map(v => ({ over: { ...p.over, [c.noun]: v }, sure: p.sure })) : [null]
        // 一定不能挑的：清單現在的識別值、以前挑過的；用不完的另外有一開始的識別值、這次的參數。說不準有沒有關係的只當成可能
        const no = new Set(d.gone), hm = new Set(big ? words : [])
        for (const k of kept.filter(listOf)) if (nouns[k].type.identity) for (const r of d.v[k]) no.add(r[nouns[k].type.identity])
        for (const v of idsIn(d)) hm.add(v)
        for (const q of o.params) if (p.over[q] !== null && base(nouns[q].type).type === base(t).type) (big ? no : hm).add(p.over[q])
        const good = vs.filter(v => !no.has(v)).map(v => ({ over: { ...p.over, [c.noun]: v }, sure: p.sure && !hm.has(v) })), names = good.filter(g => g.sure)
        if (!big) return [...good, ...(names.length ? [] : [null])]
        if (!names.length) throw new Skip('名字不夠')
        return good
      })
    }
    for (const p of picks) {
      if (!p) { out.push({ d: TOP, args: params, sure: false }); continue }
      const v = { ...d.v }, born = x.creates && subject
      if (born) for (const k of kept.filter(mine)) v[k] = first(k)
      const e = { d: born ? { ...d, live: true, v: { ...v }, s: starts(lc) } : d, over: p.over }
      let full = false, clash = false, vague = false // clash：好幾個 effect 算出不同的值；vague：算出來不知道，又看不出一定合型別（D570 (1)、(2)）
      const bool = (y, t) => t.type === 'boolean' && y.op !== undefined && y.op !== 'if' // 比較的結果一定是 boolean，不知道也合型別
      // 好幾個 effect 改同一個地方：每一個都用操作之前的值，算出來相同才用
      const one = (ys, e, t) => { const vs = ys.map(y => val(y, e)); if (vs.length > 1 && vs.some(w => w === U || w !== vs[0])) { clash = true; if (ys.some(y => !bool(y, t))) vague = true; return U } if (vs[0] === U && !bool(ys[0], t)) vague = true; return vs[0] }
      for (const k of x.changes) {
        const sets = info[o.key].effs.filter(f => f.outcome === x.key && has(f.set, k)).map(f => f.set[k])
        if (!sets.length) throw new Skip('沒有寫 effect')
        if (sets.some(q => q.edit) && sets.some(q => !q.edit)) throw new Skip('整份和逐筆一起改')
        if (!sets[0].edit) { if (listOf(k) && sets.length > 1) throw new Skip('整份換掉兩次'); v[k] = one(sets, e, nouns[k].type); if (typeof v[k] === 'number' && Math.abs(v[k]) > lim) full = true; continue }
        const old = val({ noun: k }, e), fs = nouns[k].type.fields, hit = (z, r) => { const w = z.where ? val(z.where, { ...e, row: r }) : true; if (w === U) throw new Skip('不知道改到哪幾筆'); return w }
        if (sets.filter(q => q.edit.add).length > 1 && nouns[k].type.ordered) throw new Skip('兩個都往有順序的清單新增')
        let rows = []
        for (const r of old) {
          const gone = sets.some(q => q.edit.remove && hit(q.edit.remove, r)), turns = sets.filter(q => q.edit.change && hit(q.edit.change, r)).map(q => q.edit)
          if (gone && turns.some(q => sets.find(z => z.edit === q).edit.remove === undefined)) throw new Skip('同一筆又移除又改')
          if (gone) continue
          const by = {}; for (const q of turns) for (const [f, y] of Object.entries(q.change.set)) (by[f] ??= []).push(y)
          rows.push({ ...r, ...Object.fromEntries(Object.entries(by).map(([f, ys]) => [f, one(ys, { ...e, row: r }, fs[f])])) })
        }
        for (const q of sets) for (const r of q.edit.add ?? []) rows.push(Object.fromEntries(Object.entries(r.record).map(([f, y]) => [f, one([y], e, fs[f])])))
        if (rows.length > cap[k]) full = true
        v[k] = sort(k, rows)
      }
      if (full) { cut = true; continue }
      let s = born ? starts(lc) : d.s
      for (const y of x.events ?? []) s = send(lc, s, y.event)[0]
      const gone = [...new Set([...d.gone, ...cs.filter(c => c.fresh).map(c => p.over[c.noun]).filter(q => !isId(base(nouns[cs.find(c => c.fresh).noun].type)) || told.has(q))])].sort()
      const next = { v, s, live: d.live || !!born, gone, due: d.due }, ok = fits(next)
      const only = Object.fromEntries(Object.entries(p.over).filter(([k]) => o.params.includes(k) || cs.some(c => c.noun === k)))
      if (born && d.live) { // 又建立一個別的：主張說的那一個和共用的資料都不變時，和沒有人做事一樣
        if (about && apart && !cs.length) out.push({ d: { ...d }, args: null, sure: p.sure && ok }); else cut = true
        continue
      }
      out.push(ok ? { d: next, args: only, sure: p.sure && !clash && !vague } : { d: TOP, args: only, sure: false })
      if (ok && vague) out.push({ d: TOP, args: only, sure: false })
    }
    return out
  }
  const fits = d => kept.every(k => {
    if (mine(k) && !d.live) return true
    const one = (v, t) => v === U ? true : v === null ? !!t.optional : t.type === 'integer' ? v >= (t.min ?? -Infinity) && v <= (t.max ?? Infinity) : t.type === 'ref' ? d.v[t.list].some(r => r[nouns[t.list].type.identity] === v) : true
    const t = nouns[k].type
    return t.type === 'list' ? d.v[k].every(r => Object.entries(t.fields).every(([f, ft]) => one(r[f], ft))) && (!t.identity || new Set(d.v[k].map(r => r[t.identity])).size === d.v[k].length) : one(d.v[k], t)
  })

  // ── 保證 ──
  const calls = new Map() // 每一個資料狀態的每一次呼叫
  const callsAt = d => {
    const key = id(d); let z = calls.get(key)
    if (!z) { z = []; for (const o of ops) if (ready(d, o)) for (const vs of product(o.params.map(p => p === clock ? [0] : range(nouns[p].type, d)))) { const args = Object.fromEntries(o.params.map((p, i) => [p, vs[i]])); z.push({ o, args, list: chosen(d, o, args) }) } calls.set(key, z) }
    return z
  }
  const does = x => x && (x.kind === 'success' || x.changes.length || x.events?.length || x.creates)
  const things = ops.flatMap(o => info[o.key].musts.map((a, i) => ({ o, a, i, key: `${o.key} ${i}`, each: (a.each ?? []).filter(e => typeof e === 'string'), who: (a.each ?? []).some(e => typeof e !== 'string') })))
  const same = (t, call, on) => call.o === t.o && t.each.every((p, i) => call.args[p] === on[i])
  // 這一件事現在做得到（有 outcome 時是有機會）嗎：true、false、U
  const able = (d, t, on) => { let r = false; for (const c of callsAt(d)) if (same(t, c, on)) for (const z of c.list) if (t.a.outcome ? z.o?.key === t.a.outcome : does(z.o)) { if (z.sure && !info[t.o.key].loose) return true; r = U } else if (!z.o) r = U; return r }
  const wins = (d, t, on) => callsAt(d).some(c => same(t, c, on) && c.list.some(z => z.o?.kind === 'success'))
  // 這一次呼叫（選到 z）算不算做了（有 outcome 時是有機會時試了）
  const counts = (d, t, on, c, z) => same(t, c, on) && !!z.o && (t.a.outcome ? z.o.key === t.a.outcome : z.o.kind === 'success' || (does(z.o) && !wins(d, t, on)))

  // ── 走 ──
  const forKeys = claim.for ?? [], told = new Set([...words]); walk(batch.map(b => b.data), x => { if (x.literal?.type === 'integer') told.add(Number(x.literal.value)) })
  const id = d => d === TOP ? TOP : JSON.stringify([kept.map(k => d.v[k] === U ? '?' : d.v[k]), d.s, d.live, d.gone, d.due])
  const free = kept.filter(k => !has(nouns[k], 'initial') && !listOf(k)), t0 = Object.fromEntries(kept.map(k => [k, first(k)]))
  for (const k of kept) if (listOf(k) && nouns[k].type.identity) for (const r of t0[k]) told.add(r[nouns[k].type.identity])
  // 規格裡沒寫出來的名字、編號都一樣，for 各留一個就夠
  const ps = product(forKeys.map(k => { const t = nouns[k].type, vs = range(t, null); if (!isId(base(t))) return vs; const rest = vs.filter(v => v !== null && !told.has(v)); return [...vs.filter(v => v === null || told.has(v)), ...rest.slice(0, forKeys.length)] }))
  for (const p of ps) p.forEach(v => told.add(v))
  const startIds = kept.filter(k => listOf(k) && nouns[k].type.identity).flatMap(k => t0[k].map(r => r[nouns[k].type.identity])).filter(v => isId(base(nouns[kept.find(k => listOf(k) && nouns[k].type.identity)].type.fields.id)))
  const begin = product(free.map(k => range(nouns[k].type, { v: t0 }))).map(vs => ({ v: { ...t0, ...Object.fromEntries(free.map((k, i) => [k, vs[i]])) }, s: lc ? starts(lc) : null, live: subject ? !made : true, gone: [...new Set(startIds)].sort(), due: dues.map(() => 0) })).filter(fits)
  const nodes = new Map(), age = 2 * hour * 3
  const node = (d, act, z = null) => { const k = JSON.stringify([id(d), act]); if (!nodes.has(k)) { if (nodes.size >= most) throw new Skip('太多'); nodes.set(k, { d, act, k, z, out: null }) } return nodes.get(k) }
  const clean = act => act && { op: act.op, outcome: act.outcome, args: act.args }
  const dueT = dues.map(a => things.find(t => t.a.rule === a.rule && t.a.operationId === a.operationId && t.a.within === a.within && t.a.kind === a.kind))
  if (dueT.some(t => t.each.length || t.a.outcome)) throw new Skip('期限的 each、outcome')
  // 期限的計時：做得到的時候一直加，做了、做不到都從 0 開始
  const tick = (d, before, done, step) => { if (d === TOP || !dues.length) return d; const due = dueT.map((t, i) => able(d, t, []) !== true ? 0 : done[i] ? 0 : before === null ? 0 : able(before, t, []) === true ? Math.min(d.due[i] + step, dur(t.a.within)) : 0); return { ...d, due } }
  const expand = n => {
    if (n.out) return n.out
    const out = [], { d } = n, go = (to, act, sure, x = {}) => out.push({ from: n, to: node(to, clean(act)), sure, did: x.did ?? [], time: !!x.time })
    n.out = out
    if (d === TOP) { go(TOP, null, false); return out }
    go(d, null, true) // 沒有人做事，時間沒有往前
    if (timed && !dueT.some((t, i) => able(d, t, []) === true && d.due[i] >= dur(t.a.within))) {
      const v = { ...d.v }; for (const k of kept) if (nouns[k].type.type === 'instant' && v[k] !== null) v[k] = Math.max(-age, v[k] - 1)
      go(tick({ ...d, v }, d, dueT.map(() => false), 1), null, true, { time: true })
    }
    for (const k of kept) if (nouns[k].outside === 'free') for (const w of range(nouns[k].type, d)) if (w !== d.v[k]) go(tick({ ...d, v: { ...d.v, [k]: w } }, d, dueT.map(() => false), 0), null, true)
    if (lc && (d.live || !subject)) {
      const evs = lc.members ? Object.keys(lc.events) : [...new Set(Object.values(lc.states).flatMap(s => Object.keys(s.on ?? {})))], used = new Set(ops.flatMap(o => o.outcomes.flatMap(x => (x.events ?? []).map(e => e.event))))
      for (const e of evs) if (!used.has(e)) { const r = send(lc, d.s, e); if (!r) continue; const vs = anchors.filter(a => a.lifecycleId && a.event === e).map(a => a.predicate === undefined ? U : val({ predicate: a.predicate }, { d })); if (!vs.includes(false)) go({ ...d, s: r[0] }, null, vs.every(v => v === true)) }
    }
    for (const c of callsAt(d)) for (const z of c.list) {
      const sure = z.sure && !info[c.o.key].loose, did = things.filter(t => true).map(t => { const on = t.each.map(p => c.args[p]); return { t, on: JSON.stringify(on), yes: counts(d, t, on, c, z) } }).filter(x => x.t.o === c.o)
      const ends = [[z.o, sure], ...c.o.outcomes.filter(x => x.source === 'environment').map(x => [swap(d, c.o, x, 0), sure && z.o?.kind === 'success'])]
      for (const [x, ok] of ends) for (const r of finish(d, c.o, x, c.args)) go(tick(r.d, d, dueT.map(t => counts(d, t, [], c, z)), 0), x && r.args && { op: c.o.key, outcome: x.key, args: r.args }, ok && r.sure, { did: did.map(y => ({ ...y, got: x?.key === y.t.a.outcome })) })
    }
    return out
  }
  const reach = (from, sureOnly) => { const seen = new Set(from), todo = [...from]; while (todo.length) for (const e of expand(todo.pop())) if ((!sureOnly || e.sure) && !seen.has(e.to)) { seen.add(e.to); todo.push(e.to) } return seen }

  const answers = ps.map(vs => {
    const p = Object.fromEntries(forKeys.map((k, i) => [k, vs[i]])), at = (n, x, quiet = false, part = '') => { if (about && n.d !== TOP && !n.d.live) return n.act && !quiet && (part === 'when' || part === 'after' || part === 'assert' && ['invariant', 'reachability'].includes(claim.kind)) && blur(x, { d: n.d, act: n.act, p }) ? U : null; const v = val(x, { d: n.d, act: quiet || n.d === TOP ? null : n.act, p }); return v === true || v === false ? v : U } // null：還沒有那一個主體
    const from = begin.filter(d => !claim.assume || val(claim.assume, { d, p }) === true).map(d => node(tick(d, null, dueT.map(() => false), 0), null))
    if (!from.length) return { none: true }
    const sure = reach(from, true), all = reach(from, false), as = (n, k) => k === 'when' && !claim.when ? (about && n.d !== TOP && !n.d.live ? null : true) : at(n, claim[k], false, k)
    if (claim.kind === 'invariant') return { fails: [...sure].some(n => as(n, 'assert') === false), holds: !cut && [...all].every(n => [true, null].includes(as(n, 'assert'))) }
    if (claim.kind === 'reachability') return { holds: [...sure].some(n => as(n, 'assert') === true), fails: !cut && !timed && [...all].every(n => [false, null].includes(as(n, 'assert'))) }
    if (claim.kind === 'recoverability') {
      const back = (ns, edge, good) => { const ok = new Set(ns.filter(good)); for (let n = -1; n !== ok.size;) { n = ok.size; for (const x of ns) if (!ok.has(x) && x.out.some(e => edge(e) && ok.has(e.to))) ok.add(x) } return ok }, ns = [...all]
      const can = back(ns, () => true, n => as(n, 'assert') !== false && as(n, 'assert') !== null), must = back(ns, e => e.sure, n => as(n, 'assert') === true)
      return { fails: !cut && !timed && [...sure].some(n => as(n, 'when') === true && !can.has(n)), holds: !cut && ns.every(n => [false, null].includes(as(n, 'when')) || must.has(n)) }
    }
    if (claim.kind === 'absence') {
      const look = strict => { // strict：只算確定的反例；不然是可能的
        const yes = v => strict ? v === true : v === true || v === U, seen = new Set(), todo = []
        const push = (n, on) => { if (on && !seen.has(n)) { seen.add(n); todo.push(n) } }
        for (const n of strict ? sure : all) if (yes(as(n, 'after'))) { if (!strict && as(n, 'after') === U) return true; if (yes(at(n, claim.never, true))) return true; push(n, true) }
        while (todo.length) for (const e of expand(todo.pop())) if (e.sure || !strict) { const u = claim.until ? as(e.to, 'until') : false; if (!strict && u === U) return true; if (strict ? u !== false : u === true) continue; if (yes(as(e.to, 'never'))) return true; push(e.to, true) }
        return false
      }
      return { fails: look(true), holds: !cut && !look(false) }
    }
    // eventually：找一圈公平的。strict：每一步確定、每一件有保證的事在圈裡做了或有一刻確定做不到
    const fair = strict => {
      const bad = n => { const v = as(n, 'assert'); return strict ? v === false : v !== true }, good = new Set()
      const split = (ns, es) => { // 強連通
        const idx = new Map(), low = new Map(), st = [], on = new Set(), out = [], next = new Map([...ns].map(n => [n, []])); for (const e of es) next.get(e.from).push(e)
        let c = 0
        for (const r of ns) if (!idx.has(r)) { const work = [[r, 0]]; idx.set(r, c); low.set(r, c++); st.push(r); on.add(r)
          while (work.length) { const w = work.at(-1), [n] = w, e = next.get(n)[w[1]++]; if (e) { const m = e.to; if (!idx.has(m)) { idx.set(m, c); low.set(m, c++); st.push(m); on.add(m); work.push([m, 0]) } else if (on.has(m)) low.set(n, Math.min(low.get(n), idx.get(m))) } else { work.pop(); if (work.length) low.set(work.at(-1)[0], Math.min(low.get(work.at(-1)[0]), low.get(n))); if (low.get(n) === idx.get(n)) { const s = new Set(); let m; do { m = st.pop(); on.delete(m); s.add(m) } while (m !== n); out.push(s) } } } }
        return out
      }
      const visit = (ns, es) => { for (const s of split(ns, es)) {
        const mineE = es.filter(e => s.has(e.from) && s.has(e.to))
        if (!mineE.length || (timed && !mineE.some(e => e.time))) continue
        let ok = true, drop = null
        for (const t of things) {
          const ons = t.each.length ? product(t.each.map(q => [...new Set([...s].flatMap(n => n.d === TOP ? [] : range(nouns[q].type, n.d)))])) : [[]]
          for (const on of ons) {
            const k = JSON.stringify(on), tried = mineE.filter(e => e.did.some(x => x.t === t && x.on === k && x.yes))
            if (!strict && others && info[t.o.key].touches && !t.who) continue // 別的主體做也算
            if (t.a.outcome) { if (tried.length && !mineE.some(e => e.did.some(x => x.t === t && x.on === k && x.got))) { ok = false; drop = new Set(tried) } continue }
            if (tried.length) continue
            if (strict && others && info[t.o.key].touches && !t.who) { ok = false; continue } // 還沒動過的別的主體也做得到
            if ([...s].some(n => { const v = n.d === TOP ? U : able(n.d, t, on); return strict ? v === false : v !== true })) continue
            ok = false
          }
        }
        if (ok) for (const n of s) good.add(n)
        else if (drop) visit(s, mineE.filter(e => !drop.has(e)))
      } }
      const ns = new Set([...(strict ? sure : all)].filter(bad)), es = [...ns].flatMap(n => n.out.filter(e => (e.sure || !strict) && ns.has(e.to)))
      visit(ns, es)
      for (let n = -1; n !== good.size;) { n = good.size; for (const e of es) if (good.has(e.to)) good.add(e.from) }
      return [...good].some(n => { const w = as(n, 'when'); return strict ? w === true : w === true || w === U })
    }
    return { fails: fair(true), holds: !cut && !fair(false) }
  }).filter(a => !a.none)
  if (!answers.length) return { skip: '沒有起點符合 assume' }
  const and = claim.kind === 'reachability' // 每一組 for 都要走得到
  return { fails: answers.some(a => a.fails), holds: answers.every(a => a.holds), states: nodes.size, and, cut }
}
