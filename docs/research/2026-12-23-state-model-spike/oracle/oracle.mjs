// 狀態模型的獨立窮舉驗算（只依 semantics.md §1–§5 和 format.md 寫成）。
//
// 結構：
//   Model    一份規格 + 選項 + 範圍 → 「資料狀態」和往前一步（§1、§3、§4）。值都是具體的，參數和名字全部展開。
//   Graph    從所有起點廣度優先展開。節點 = 資料狀態 + 期限計時；邊 = 一步，標「確定」或「可能」（§1.5）。
//            時間經過的每一刻都是時刻（§1.3），所以一格拆成兩個半格：中間那一點也是節點，只是不能在那裡做事。
//            事情都發生在格子上、期間都是一格的整數倍，所以兩格之間條件的真假不會變，看中間一點就夠（§5.2）。
//            內部的時間單位是半格，輸出和讀進反例時換算。
//   judge*   五種主張（§2、§5.3）。確定的反例只用確定的邊；「成立」要連可能的邊都走過。
//   replay   用同一個 Model 的單步函式，但不靠範圍（清單沒有上限、名字和數字照反例給的），逐步檢查。
//
// 主體（§1.1）：data.vals、data.lc 是整個系統一份的；data.subs[<種類>] 是那一種主體的每一個 { id, v: 名詞的值, s: Lifecycle 的狀態 }。
//   種類 'L:<Lifecycle>' 的主體用編號（1 是主張說的那一個），陣列的第 id-1 格，還沒建立是 null；
//   種類 'N:<名詞>' 的主體用那個名詞的值認。不由操作建立的，一開始就有 counts 個，是哪幾個值到碰到時才決定（先沒碰到的不影響任何事）。
//
// 三值邏輯：true / false / UNK。UNK 也是「不知道」的值。

export const UNK = Object.freeze({ unknown: true })
const OTHER = '\u0000other' // 「從來沒有出現過的名字」的代表，見 things()
const TICK_DEFAULT = 1
const SMALL_RANGE = 64
const ISO = /^\d{4}-\d\d-\d\dT/
// 當成識別值的整數照名字處理（§5.1）：內部寫成 "\u0001<組>:<數>"，和文字的名字走同一套程式；輸出、讀進反例時換回整數
const INT = /^\u0001([^:]*):(-?\d+)$/
const decInt = v => { const m = typeof v === 'string' ? INT.exec(v) : null; return m ? Number(m[2]) : null }

const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k)
const isUnk = v => v === UNK || (v !== null && typeof v === 'object' && v.unknown === true)
const same = (a, b) => a === b || (typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b))
const uniq = xs => [...new Set(xs)]

export function parseDuration(s) {
  if (typeof s === 'number') return s
  const m = /^(-)?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(s)
  if (!m) throw new Error(`看不懂的期間：${s}`)
  const n = i => Number(m[i] ?? 0)
  return (m[1] ? -1 : 1) * (n(2) * 604800 + n(3) * 86400 + n(4) * 3600 + n(5) * 60 + n(6))
}

function* product(lists, i = 0, acc = []) {
  if (i === lists.length) { yield acc.slice(); return }
  for (const v of lists[i]) { acc.push(v); yield* product(lists, i + 1, acc); acc.pop() }
}

// ───────────────────────────── Model ─────────────────────────────

class Model {
  // cfg: { size: 數字 | { 清單: 筆數 }, tick, numbers, wide, extraNames, forNouns: 名詞[], tracked: 名字[], replay?, replayNames?, replayInts?,
  //        subjects: 每一種主體最多幾個, counts: { 種類: 個數 }（不由操作建立的）, ids: { 'N:…': 主張說的那一個 }, max, min }
  constructor(batch, _options, cfg) { // options 只為了介面相容，文字只有一種寫法
    this.batch = batch
    this.cfg = cfg
    this.nouns = new Map(); this.ops = new Map(); this.lcs = new Map(); this.rules = []
    this.preds = new Map(); this.forms = new Map(); this.claims = new Map()
    for (const { kind, data } of batch) {
      if (kind === 'noun') this.nouns.set(data.key, data)
      else if (kind === 'operation') this.ops.set(data.key, data)
      else if (kind === 'lifecycle') this.lcs.set(data.key, data)
      else if (kind === 'rule') {
        this.rules.push(data)
        const x = data.expression ?? {}
        for (const [k, p] of Object.entries(x.predicates ?? {})) this.preds.set(k, p.predicate)
        for (const [k, f] of Object.entries(x.formulas ?? {})) this.forms.set(k, f.expression)
        for (const [k, c] of Object.entries(x.claims ?? {})) this.claims.set(k, c)
      }
    }
    this.inc = [...this.nouns.values()].find(n => n.outside === 'increasing' && (!cfg.only?.nouns || cfg.only.nouns.includes(n.key)))?.key ?? null
    const anchors = this.rules.flatMap(r => (r.anchors ?? []).map(a => ({ a, r })))
    this.timed = this.inc !== null || anchors.some(({ a }) => a.kind === 'mustRun' && a.within != null && (!cfg.only?.operations || cfg.only.operations.includes(a.operationId)))
    if (this.timed && !(cfg.tick > 0)) throw new Error('有時間的規格要給 tickSeconds')
    this.tick = this.timed ? cfg.tick / 2 : TICK_DEFAULT // 內部單位：半格
    this.fnCache = new Map()
    this.flags = { nameOrder: false }

    // 存下來的名詞（§1.1）：在某個結果的 changes 裡，或寫了 initial、outside。
    const only = cfg.only ?? {}
    const changed = new Set()
    for (const op of this.ops.values()) for (const o of op.outcomes) for (const n of o.changes ?? []) changed.add(n)
    this.changed = changed
    this.stored = [...this.nouns.values()]
      .filter(n => n.outside !== 'increasing' && (changed.has(n.key) || has(n, 'initial') || n.outside))
      .filter(n => !only.nouns || only.nouns.includes(n.key))
      .map(n => n.key)
    // 哪些事件由操作觸發，看整份規格：只留一部分操作時，被拿掉的操作觸發的事件不會變成環境事件
    this.triggered = new Set([...this.ops.values()].flatMap(o => o.outcomes).flatMap(o => o.events ?? []).map(e => `${e.lifecycleId}\u0000${e.event}`))
    this.lcKeys = [...this.lcs.keys()]
    this.allOps = [...this.ops.values()]
    if (only.operations) for (const k of [...this.ops.keys()]) if (!only.operations.includes(k)) this.ops.delete(k)
    this.storedSet = new Set(this.stored)
    this.compileKinds()

    this.collectLiterals()
    this.compileGroups()
    this.compileOps(anchors)
    this.compileTime()
    this.compileCounters()
    this.compilePool()
    if (cfg.claim) this.compileLoose(cfg.claim)
    this.dataByKey = new Map()
    this.TOP = this.intern({ vals: Object.fromEntries(this.sys.map(k => [k, UNK])), lc: Object.fromEntries(this.sysLcs.map(k => [k, UNK])), subs: {}, picked: [], dates: [], top: true })
  }
  // 每份清單自己的筆數（§5.1）；沒列到的用物件裡最小的值
  sizeOf(list) {
    const z = this.cfg.size
    if (typeof z === 'number') return z
    return z[list] ?? Math.min(...Object.values(z))
  }
  // 一次操作最多會在這份清單加幾筆（§5.1）：留下來的操作裡，改這份清單的一個 edit 的 add 最多幾筆；沒有新增的算 1
  maxAdd(list) {
    let n = 1
    for (const m of this.opm.values()) for (const eff of m.effects.values()) for (const { x } of eff.get(list) ?? []) n = Math.max(n, x.edit?.add?.length ?? 0)
    return n
  }
  // ── 主體（§1.1）──
  kindOfLc(k, d = 0) {
    const l = this.lcs.get(k)
    if (!l || d > 5 || l.per === 'system') return null
    return l.per === undefined ? `L:${k}` : l.per.noun !== undefined ? `N:${l.per.noun}` : this.kindOfLc(l.per.lifecycleId, d + 1)
  }
  compileKinds() {
    this.kinds = new Map(); this.nounKind = new Map()
    const get = id => {
      if (!this.kinds.has(id)) this.kinds.set(id, { id, type: id[0], key: id.slice(2), nouns: [], lcs: [], made: false })
      return this.kinds.get(id)
    }
    this.sysLcs = []
    for (const k of this.lcKeys) { const id = this.kindOfLc(k); if (id) get(id).lcs.push(k); else this.sysLcs.push(k) }
    for (const n of this.nouns.values()) {
      const p = n.per
      const id = p === undefined || p === 'system' ? null : p.noun !== undefined ? `N:${p.noun}` : this.kindOfLc(p.lifecycleId)
      if (id === null || !this.storedSet.has(n.key)) continue
      this.nounKind.set(n.key, id); get(id).nouns.push(n.key)
    }
    this.sys = this.stored.filter(k => !this.nounKind.has(k))
    for (const op of this.allOps) for (const o of op.outcomes) if (o.creates) { const id = this.kindOfLc(o.creates); if (id) get(id).made = true }
  }
  // 這一種主體最多幾個
  limit(kid) { return this.cfg.replay ? Infinity : this.kinds.get(kid).made ? this.cfg.subjects ?? 1 : this.cfg.counts?.[kid] ?? 1 }
  // 一次呼叫會碰到的主體（§1.3）：m.touch 種類；m.made 這個操作建立的種類；m.idBy 哪個參數或挑的值指出來；m.sure 知不知道是哪一對
  compileTouch(m) {
    const ks = new Set(), add = k => { if (this.nounKind.has(k)) ks.add(this.nounKind.get(k)) }
    m.made = null
    for (const o of m.outcomes) {
      for (const n of o.changes ?? []) add(n)
      for (const e of o.events ?? []) { const k = this.kindOfLc(e.lifecycleId); if (k) ks.add(k) }
      if (o.creates) { const k = this.kindOfLc(o.creates); if (k) { ks.add(k); m.made = k } }
    }
    for (const { x, al } of m.exprs) this.visit(x, al, y => { if (y.noun !== undefined) add(y.noun); if (y.op && y.list !== undefined) add(y.list) })
    for (const p of m.params) { const t = this.nounType(p); if (t.type === 'ref') add(t.list) } // ref 參數要看那份清單現在有哪幾筆
    m.touch = [...ks]
    m.idBy = {}
    for (const k of m.touch) if (k[0] === 'N') {
      const n = k.slice(2)
      if (m.params.includes(n)) m.idBy[k] = { param: n }
      else if (m.outcomes.some(o => (o.choices ?? []).some(c => c.noun === n))) m.idBy[k] = { choice: n }
    }
    const rest = m.touch.filter(k => k !== m.made), loose = rest.filter(k => !m.idBy[k])
    m.sure = rest.length <= 1 || loose.length === 0
    // 碰到一種（不是這次建立的）主體，又用參數去找 "system" 清單裡的一筆，這種主體卻不是用名詞指出來的
    if (rest.some(k => k[0] === 'L')) {
      const system = l => this.nouns.get(l)?.per === 'system'
      for (const p of m.params) {
        const uses = perm => m.exprs.some(e => { let h = false; if (e.perm === perm) this.visit(e.x, e.al, y => { if (y.noun === p) h = true }); return h })
        if (!uses(false) && uses(true)) continue // 只有 permission 讀到：那是做的人
        const t = this.nounType(p)
        let hit = t.type === 'ref' && system(t.list)
        for (const e of m.exprs) if (!e.perm) this.visit(e.x, e.al, (y, a) => {
          if (y.op !== 'eq') return
          for (const [l, r] of [y.args, [y.args[1], y.args[0]]]) if (l.noun === p && r.field !== undefined && system(a[r.of]) && this.nounType(a[r.of])?.identity === r.field) hit = true
        })
        if (hit) m.sure = false
      }
    }
  }
  // 主張說的那幾個主體，在這個資料狀態裡是誰；還沒建立是 null
  claimed(data, about) {
    if (data.top) return {}
    const who = {}
    for (const k of Object.keys(about)) {
      const i = k[0] === 'L' ? data.subs[k]?.[about[k] - 1] : (data.subs[k] ?? []).find(i => same(i.id, about[k]))
      if (!i) return null
      who[k] = i
    }
    return who
  }
  aboutIds(claim, f) { return Object.fromEntries(this.about(claim).map(k => [k, k[0] === 'L' ? 1 : f[k.slice(2)]])) }
  // 主張說的是哪幾種主體（§2）
  about(claim) {
    const ks = new Set(), ops = new Set()
    for (const k of ['assume', 'when', 'assert', 'after', 'until', 'never']) if (claim[k]) this.visit(claim[k], {}, y => {
      if (y.noun !== undefined && this.nounKind.has(y.noun)) ks.add(this.nounKind.get(y.noun))
      if (y.op && y.list !== undefined && this.nounKind.has(y.list)) ks.add(this.nounKind.get(y.list))
      if (y.state) { const q = this.kindOfLc(y.state.lifecycleId); if (q) ks.add(q) }
      if (y.happens) ops.add(y.happens.operationId)
    })
    for (const n of claim.for ?? []) if (this.kinds.has(`N:${n}`)) ks.add(`N:${n}`)
    if (!ks.size) for (const o of ops) for (const k of this.opm.get(o)?.touch ?? []) ks.add(k)
    return [...ks]
  }
  // 主張牽連到的名詞、Lifecycle、操作：從主張讀到的開始，會改到它們的操作讀到的也算，一直往回找
  cone(claim) {
    const nouns = new Set(), lcs = new Set(), ops = new Set(), kinds = new Set(this.about(claim))
    const see = (x, al) => this.visit(x, al, y => {
      if (y.noun !== undefined) nouns.add(y.noun)
      if (y.op && y.list !== undefined) nouns.add(y.list)
      if (y.state) lcs.add(y.state.lifecycleId)
      if (y.happens) ops.add(y.happens.operationId)
    })
    for (const k of ['assume', 'when', 'assert', 'after', 'until', 'never']) if (claim[k]) see(claim[k], {})
    for (let before = -1; before !== nouns.size + lcs.size + ops.size + kinds.size;) {
      before = nouns.size + lcs.size + ops.size + kinds.size
      for (const k of [...nouns]) if (this.nounKind.has(k)) kinds.add(this.nounKind.get(k))
      for (const k of [...lcs]) { const q = this.kindOfLc(k); if (q) kinds.add(q) }
      for (const m of this.opm.values()) {
        const hit = m.outcomes.some(o => (o.changes ?? []).some(n => nouns.has(n)) || (o.events ?? []).some(e => lcs.has(e.lifecycleId)) || (o.creates && kinds.has(this.kindOfLc(o.creates))))
        if (hit) ops.add(m.key)
        if (!ops.has(m.key)) continue
        for (const o of m.outcomes) for (const e of o.events ?? []) lcs.add(e.lifecycleId)
        for (const p of m.params) { const t = this.nounType(p); if (t.type === 'ref') nouns.add(t.list) }
        for (const e of m.exprs) if (e.set === undefined || nouns.has(e.set)) see(e.x, e.al)
      }
      for (const e of this.envEvents) if (lcs.has(e.lc)) for (const x of e.exprs) see(x, {})
    }
    return { nouns, lcs, ops, kinds }
  }
  // 牽連到、有操作會改、卻沒有寫 per 的名詞
  undeclared(claim) {
    const { nouns } = this.cone(claim), need = new Set(nouns), direct = new Set(), ops = new Set()
    for (const k of ['assume', 'when', 'assert', 'after', 'until', 'never']) if (claim[k]) this.visit(claim[k], {}, y => {
      for (const n of [y.noun, y.op ? y.list : undefined]) if (this.nounKind.has(n)) direct.add(this.nounKind.get(n))
      if (y.state) { const q = this.kindOfLc(y.state.lifecycleId); if (q) direct.add(q) }
      if (y.happens) ops.add(y.happens.operationId)
    })
    for (const n of claim.for ?? []) if (this.kinds.has(`N:${n}`)) direct.add(`N:${n}`)
    // happens 的操作看不出有沒有碰到主張說的主體時，它讀到、改到的也要寫：
    // 主張已經讀到某種主體，而看得出來的部分沒有碰到它；或主張沒有讀到任何主體，操作也看不出碰到誰
    for (const o of ops) {
      const m = this.opm.get(o)
      if (!m || (direct.size ? [...direct].every(k => m.touch.includes(k)) : m.touch.length)) continue
      for (const x of m.outcomes) for (const n of x.changes ?? []) need.add(n)
      for (const e of m.exprs) this.visit(e.x, e.al, y => { if (y.noun !== undefined) need.add(y.noun); if (y.op && y.list !== undefined) need.add(y.list) })
    }
    return this.stored.filter(k => need.has(k) && this.changed.has(k) && this.nouns.get(k).per === undefined)
  }
  // §3.1：操作做不做得到、做了會怎樣，和某種主體有關（和主張無關的名詞不算），each 卻沒有列它、也沒有列指出它的參數
  // → 只保證有某一個主體做了，不能拿來說「成立」
  compileLoose(claim) {
    const c = this.cone(claim)
    for (const u of this.must) {
      const m = this.opm.get(u.op), ks = new Set(), add = n => { if (this.nounKind.has(n)) ks.add(this.nounKind.get(n)) }
      for (const o of m.outcomes) {
        for (const n of o.changes ?? []) if (c.nouns.has(n)) add(n)
        for (const e of o.events ?? []) if (c.lcs.has(e.lifecycleId)) { const k = this.kindOfLc(e.lifecycleId); if (k) ks.add(k) }
        if (o.creates && c.kinds.has(this.kindOfLc(o.creates))) ks.add(this.kindOfLc(o.creates))
      }
      for (const e of m.exprs) if (e.set === undefined || c.nouns.has(e.set)) this.visit(e.x, e.al, y => { if (y.noun !== undefined) add(y.noun); if (y.op && y.list !== undefined) add(y.list) })
      u.loose = [...ks].some(k => !u.each.some(e => e.k === k || (e.p !== undefined && e.p === m.idBy[k]?.param)))
    }
  }
  // 別的主體做的事有沒有關係（§5.1「要放幾個主體」）：牽連到主張說的主體以外的資料，而且有碰到主體的操作會改它
  othersMatter(claim) {
    const mine = new Set(this.about(claim)), c = this.cone(claim)
    const foreign = k => !mine.has(k ?? '')
    for (const m of this.opm.values()) if (m.touch.length && c.ops.has(m.key)) {
      for (const o of m.outcomes) {
        if ((o.changes ?? []).some(n => c.nouns.has(n) && this.storedSet.has(n) && foreign(this.nounKind.get(n)))) return true
        if ((o.events ?? []).some(e => foreign(this.kindOfLc(e.lifecycleId)))) return true
      }
      // 文字沒有寫到：主張同時說兩種主體，而有一個操作一次碰兩種 → 這一種的別的主體也改得到另一種的這一個
      if (m.touch.filter(k => mine.has(k)).length > 1) return true
    }
    return false
  }

  // ── 名字的分組（§5.1）──
  // 位置（slot）= 純量名詞 'n:<key>' 或清單欄位 'f:<清單>/<欄位>'。互相比相等、互相存入、用 with 對上、ref 指到的，算同一組。
  // 文字全部是一組。整數的組要當成名字：裡面有清單的識別欄位或 fresh 挑的名詞、只拿來比 eq／neq 和存入、沒有任何一個同時寫上下限。
  compileGroups() {
    const up = new Map(), types = new Map(), badS = new Set(), lits = [], seeds = new Set()
    const find = x => { while (up.get(x) !== x) x = up.get(x); return x }
    const union = (a, b) => { if (up.has(a) && up.has(b)) up.set(find(a), find(b)) }
    const add = (slot, t) => { up.set(slot, slot); types.set(slot, this.type(t)) }
    for (const n of this.nouns.values()) {
      const t = this.type(n.type)
      if (t.type !== 'list') { add(`n:${n.key}`, t); continue }
      for (const [f, ft] of Object.entries(t.fields)) add(`f:${n.key}/${f}`, ft)
      if (t.identity) seeds.add(`f:${n.key}/${t.identity}`)
    }
    for (const [s, t] of types) if (t.type === 'ref') union(s, `f:${t.list}/${this.nounType(t.list).identity}`)
    for (const op of this.allOps) for (const o of op.outcomes) for (const c of o.choices ?? []) if (c.fresh) seeds.add(`n:${c.noun}`)
    // 一個運算式的值可能直接來自哪些位置、哪些固定的值；bad = 算出來的
    const atoms = (x, al, depth = 0) => {
      const z = { slots: [], lits: [], bad: false }
      if (depth > 50 || x === null || typeof x !== 'object' || x.absent) return z
      const join = y => { z.slots.push(...y.slots); z.lits.push(...y.lits); z.bad ||= y.bad }
      if (x.literal) { const { type, value } = x.literal; if (value !== undefined && value !== null) z.lits.push(type === 'integer' ? Number(value) : value) }
      else if (x.op === 'if') { join(atoms(x.then, al, depth + 1)); join(atoms(x.else ?? null, al, depth + 1)) }
      else if (x.op) z.bad = true
      else if (x.formula !== undefined) join(atoms(this.forms.get(x.formula), al, depth + 1))
      else if (x.field !== undefined) z.slots.push(`f:${al[x.of]}/${x.field}`)
      else if (x.noun !== undefined) {
        const d = this.nouns.get(x.noun)?.definedBy
        if (d?.formula !== undefined) join(atoms(this.forms.get(d.formula), al, depth + 1)); else if (d) z.bad = true; else z.slots.push(`n:${x.noun}`)
      }
      return z
    }
    const link = (a, b) => {
      const all = [...a.slots, ...b.slots]
      for (const s of all.slice(1)) union(all[0], s)
      if (all.length) for (const v of [...a.lits, ...b.lits]) lits.push([all[0], v])
      if (a.bad || b.bad) for (const s of all) badS.add(s)
    }
    const slot = s => ({ slots: [s], lits: [], bad: false })
    const see = (x, al) => this.visit(x, al, (y, a) => {
      if (y.op === 'eq' || y.op === 'neq') link(atoms(y.args[0], a), atoms(y.args[1], a))
      else if (['lt', 'lte', 'gt', 'gte', 'add', 'sub'].includes(y.op)) for (const z of y.args) for (const s of atoms(z, a).slots) badS.add(s)
      else if (y.op === 'sum') for (const s of atoms(y.of, { ...a, [y.as]: y.list }).slots) badS.add(s)
      else if (y.happens) for (const [k, e] of Object.entries(y.happens.with ?? {})) link(slot(`n:${k}`), atoms(e, a))
    })
    for (const x of [...this.preds.values(), ...this.forms.values()]) see(x, {})
    for (const c of this.claims.values()) for (const k of ['assume', 'when', 'assert', 'after', 'until', 'never']) if (c[k]) see(c[k], {})
    for (const r of this.rules) {
      for (const e of r.expression?.effects ?? []) for (const [n, v] of Object.entries(e.set)) {
        for (const y of this.setExprs(n, v)) see(y.x, y.al)
        if (!v.edit) { if (up.has(`n:${n}`)) link(slot(`n:${n}`), atoms(v, {})); continue }
        for (const [f, y] of Object.entries(v.edit.change?.set ?? {})) link(slot(`f:${n}/${f}`), atoms(y, { [v.edit.change.as]: n }))
        for (const y of v.edit.add ?? []) for (const [f, z] of Object.entries(y.record ?? {})) link(slot(`f:${n}/${f}`), atoms(z, {}))
      }
      for (const row of r.decisionTable?.rules ?? []) for (const [i, c] of Object.entries(row.when ?? {})) {
        const a = atoms(this.inputExpr(i), {})
        for (const y of Array.isArray(c) ? c : [c]) {
          if (y !== null && typeof y === 'object') for (const s of a.slots) badS.add(s)
          else link(a, { slots: [], lits: [/^-?\d+$/.test(y) && this.base(types.get(a.slots[0]))?.type === 'integer' ? Number(y) : y], bad: false })
        }
      }
    }
    for (const n of this.nouns.values()) if (has(n, 'initial') && n.initial !== null) {
      const t = this.type(n.type), num = (v, ft) => this.base(ft)?.type === 'integer' ? Number(v) : v
      if (t.type !== 'list') lits.push([`n:${n.key}`, num(n.initial, t)])
      else for (const row of n.initial) for (const [f, ft] of Object.entries(t.fields)) if (row[f] !== null && row[f] !== undefined) lits.push([`f:${n.key}/${f}`, num(row[f], ft)])
    }
    const roots = new Map()
    for (const s of up.keys()) { const r = find(s); if (!roots.has(r)) roots.set(r, []); roots.get(r).push(s) }
    this.groups = new Map(); this.groupById = new Map()
    const text = { id: 'T', named: true, text: true, lits: this.litSet }
    this.groupById.set('T', text)
    let gid = 0
    for (const ms of roots.values()) {
      const bases = ms.map(s => this.base(types.get(s)))
      const g = { id: `${++gid}`, named: false, lits: new Set() }
      if (bases.every(b => b?.type === 'integer') && ms.some(s => seeds.has(s)) && !ms.some(s => badS.has(s)) && !bases.some(b => b.min != null && b.max != null)) {
        g.min = Math.max(...bases.map(b => b.min != null ? Number(b.min) : -Infinity)); g.max = Math.min(...bases.map(b => b.max != null ? Number(b.max) : Infinity))
        g.named = !(Number.isFinite(g.min) && Number.isFinite(g.max))
      }
      this.groupById.set(g.id, g)
      ms.forEach((s, i) => this.groups.set(s, bases[i]?.type === 'text' ? text : g))
    }
    for (const [s, v] of lits) { const g = this.groups.get(s); if (g && !g.text) g.lits.add(g.named && typeof v === 'number' ? `\u0001${g.id}:${v}` : v) }
    for (const g of this.groupById.values()) if (g.named && !g.text) for (const v of g.lits) this.litSet.add(v)
    this.litNames = [...this.litSet]
  }
  groupN(key) { return this.groups.get(`n:${key}`) }
  groupF(list, field) { return this.groups.get(`f:${list}/${field}`) }
  nameN(key) { return this.groupN(key)?.named === true }
  nameF(list, field) { return this.groupF(list, field)?.named === true }
  // 寫進一個位置之前：照名字處理的整數換成內部寫法
  enc(g, v) { return g?.named && typeof v === 'number' ? `\u0001${g.id}:${v}` : v }
  encRow(list, r) { const o = { ...r }; for (const f of Object.keys(o)) o[f] = this.enc(this.groupF(list, f), o[f]); return o }

  // ── 型別 ──
  type(t) {
    if (t && t.noun !== undefined && t.type === undefined) {
      const base = this.type(this.nouns.get(t.noun)?.type)
      return t.optional && !base.optional ? { ...base, optional: true } : base
    }
    return t
  }
  nounType(key) { return this.type(this.nouns.get(key)?.type) }
  // ref 的底層型別是它指到的清單的識別欄位的型別
  base(t) {
    t = this.type(t)
    if (t?.type !== 'ref') return t
    const l = this.nounType(t.list)
    const b = this.base(l.fields[l.identity])
    return t.optional ? { ...b, optional: true } : { ...b, optional: undefined }
  }
  dur(s) {
    const n = parseDuration(s) / this.tick
    if (!Number.isInteger(n) || (this.timed && n % 2)) throw new Error(`期間 ${s} 不是一格 ${this.cfg.tick} 秒的整數倍`)
    return n
  }
  // 名詞的 initial → 內部的值。時間點換成「和現在的差」，dates 是起點的那一組
  initialOf(key, dates) {
    const conv = (v, t, g) => {
      t = this.base(t)
      if (v === null || v === undefined) return null
      if (t.type === 'integer') return this.enc(g, Number(v))
      if (t.type === 'duration') return this.dur(v)
      if (t.type === 'instant') return dates[this.dateIdx.get(v)]
      return v
    }
    const n = this.nouns.get(key), t = this.nounType(key)
    if (n.initial === undefined) return UNK
    if (t.type !== 'list' || n.initial === null) return conv(n.initial, t, this.groupN(key))
    return this.normList(n.initial.map(r => Object.fromEntries(Object.entries(t.fields).map(([f, ft]) => [f, conv(r[f], ft, this.groupF(key, f))]))), t)
  }
  // 沒有寫 ordered 的清單沒有順序：排成固定的樣子，同樣內容才會是同一個狀態
  normList(rows, t) {
    if (t.ordered || rows.length < 2) return rows
    return rows.map(r => [JSON.stringify(r), r]).sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0).map(x => x[1])
  }

  // ── 規格裡寫出來的名字和數（§5.1）──
  collectLiterals() {
    const names = new Set(), ints = new Set(), durs = [], dates = new Set()
    const fromVal = (v, t) => {
      t = this.base(t)
      if (v === null || v === undefined || !t) return
      if (t.type === 'text') names.add(v)
      else if (t.type === 'integer') ints.add(Number(v))
      else if (t.type === 'duration') durs.push(v)
      else if (t.type === 'instant') dates.add(v)
      else if (t.type === 'list') for (const r of v) for (const [f, ft] of Object.entries(t.fields)) fromVal(r[f], ft)
    }
    for (const n of this.nouns.values()) {
      if (has(n, 'initial')) fromVal(n.initial, n.type)
    }
    const walk = x => {
      if (Array.isArray(x)) return x.forEach(walk)
      if (x === null || typeof x !== 'object') return
      if (x.literal) {
        const { type, value } = x.literal
        if (value === undefined || value === null) return
        if (type === 'integer') ints.add(Number(value))
        else if (type === 'duration') durs.push(value)
        else if (type === 'instant') dates.add(value)
        else if (type !== 'boolean' && type !== 'enum' && typeof value === 'string') names.add(value)
        return
      }
      if (typeof x.within === 'string') durs.push(x.within)
      Object.values(x).forEach(walk)
    }
    for (const r of this.rules) {
      walk(r.expression); walk(r.anchors)
      const dt = r.decisionTable
      if (!dt) continue
      const cell = (c, input) => {
        if (Array.isArray(c)) return c.forEach(y => cell(y, input))
        if (c && typeof c === 'object') return Object.values(c).forEach(y => cell(y, input))
        const t = this.nouns.has(input) ? this.base(this.nounType(input)) : null
        if (typeof c !== 'string') return
        if (t?.type === 'text') names.add(c)
        else if (ISO.test(c)) dates.add(c)
        else if (/^-?\d+$/.test(c) && t?.type !== 'enum') ints.add(Number(c))
        else if (/^-?P/.test(c) && t?.type !== 'enum') durs.push(c)
      }
      for (const row of dt.rules) for (const [k, c] of Object.entries(row.when ?? {})) cell(c, k)
    }
    this.litNames = [...names]; this.litSet = names; this.litInts = [...ints]
    // 寫死的日期：每一個都當成一個時間點放在狀態裡（data.dates，和現在的差），規格讀到日期就讀它
    const secs = v => { const n = Date.parse(v) / 1000; if (!Number.isFinite(n)) throw new Error(`看不懂的時間點：${v}`); return n }
    this.dateSecs = uniq([...dates].map(secs)).sort((a, b) => a - b)
    this.dateIdx = new Map([...dates].map(v => [v, this.dateSecs.indexOf(secs(v))]))
    this.litDurs = durs.map(d => this.dur(d))
    this.durSum = this.litDurs.reduce((a, b) => a + Math.abs(b), 0)
  }

  // 一開始的現在是 now0（從 1970 起算的秒）時，每一個日期離現在多遠
  datesAt(now0) {
    return this.dateSecs.map(d => {
      const n = (d - now0) / this.tick
      if (!Number.isInteger(n) || (this.timed && n % 2)) throw new Error(`寫死的日期彼此的間隔不是一格 ${this.cfg.tick} 秒的整數倍`)
      return n
    })
  }
  // §5.2 從哪一刻開始：每一個日期之前「全部期間加起來再多一格」、那一刻、後一格；沒有日期時一個就好
  startNows() {
    if (this.inc === null || !this.dateSecs.length) return [0]
    const one = this.cfg.tick, all = uniq(this.litDurs.map(Math.abs)).reduce((a, b) => a + b, 0) * this.tick
    return uniq(this.dateSecs.flatMap(d => [d - all - one, d, d + one]))
  }

  // 同一個比較式裡有好幾個期間（直接寫的，或不會變的設定）時，每一個取 ＋、−、不用，合起來的全部
  durSums() {
    if (this._ds) return this._ds
    const out = new Set()
    const durs = (x, al, d = 0) => {
      if (d > 50 || x === null || x === undefined || typeof x !== 'object') return []
      if (x.literal) return x.literal.type === 'duration' && x.literal.value != null ? [this.dur(x.literal.value)] : []
      if (['add', 'sub', 'eq', 'neq', 'lt', 'lte', 'gt', 'gte'].includes(x.op)) return x.args.flatMap(y => durs(y, al, d + 1))
      if (x.op === 'if') return [...durs(x.then, al, d + 1), ...durs(x.else, al, d + 1)]
      if (x.formula !== undefined) return durs(this.forms.get(x.formula), al, d + 1)
      if (x.noun === undefined) return []
      const n = this.nouns.get(x.noun)
      if (n?.definedBy?.formula !== undefined) return durs(this.forms.get(n.definedBy.formula), al, d + 1)
      return this.nounType(x.noun)?.type === 'duration' && has(n, 'initial') && n.initial !== null && !this.changed.has(x.noun) ? [this.dur(n.initial)] : []
    }
    const see = (x, al) => this.visit(x, al, (y, a) => {
      if (!['eq', 'neq', 'lt', 'lte', 'gt', 'gte'].includes(y.op)) return
      let sums = [0]
      for (const d of durs(y, a)) sums = uniq(sums.flatMap(v => [v, v + d, v - d]))
      for (const v of sums) out.add(v)
    })
    for (const x of [...this.preds.values(), ...this.forms.values()]) see(x, {})
    for (const c of this.claims.values()) for (const k of ['assume', 'when', 'assert', 'after', 'until', 'never']) if (c[k]) see(c[k], {})
    for (const r of this.rules) for (const e of r.expression?.effects ?? []) for (const [n, v] of Object.entries(e.set)) for (const y of this.setExprs(n, v)) see(y.x, y.al)
    return this._ds = [...out]
  }

  // ── 候選值 ──
  intCands(key, t) {
    const min = t.min != null ? Number(t.min) : null, max = t.max != null ? Number(t.max) : null
    const ok = v => (min === null || v >= min) && (max === null || v <= max)
    const listed = this.cfg.numbers?.[key]
    if (min !== null && max !== null && max - min < SMALL_RANGE && !listed) {
      return { values: Array.from({ length: max - min + 1 }, (_, i) => min + i), limited: false }
    }
    let vs
    if (listed) vs = uniq(listed.map(Number)).filter(ok)
    else if (this.cfg.wide) {
      let [lo, hi] = this.cfg.wide
      if (min !== null) lo = min
      if (max !== null) hi = max
      if (min !== null && max === null && hi < lo) hi = lo + 2
      if (max !== null && min === null && lo > hi) lo = hi - 2
      if (hi - lo >= SMALL_RANGE) { // 型別範圍很大：只試兩端和 wide 裡的
        const [a, b] = this.cfg.wide; vs = [lo, hi]
        for (let v = a; v <= b; v++) vs.push(v)
        vs = uniq(vs).filter(ok)
      } else vs = Array.from({ length: hi - lo + 1 }, (_, i) => lo + i)
    } else { // replay：規格和反例裡出現的數和前後一格
      const s = [...this.litInts, ...(this.cfg.replayInts ?? [])].flatMap(v => [v - 1, v, v + 1])
      vs = uniq([...s, 0, 1, 2, ...(min !== null ? [min] : []), ...(max !== null ? [max] : [])]).filter(ok)
    }
    const full = min !== null && max !== null && vs.length === max - min + 1
    return { values: vs, limited: !full }
  }
  // 名詞在某個資料狀態下可以是哪些值；limited = 沒有試完
  look(data, who) { // 讀一份清單：屬於主體的，讀這次碰到的那一個的；讀不到是 undefined
    return l => { const k = this.nounKind.get(l); return k ? who?.[k]?.v[l] : data.vals[l] }
  }
  cands(key, data, look = this.look(data, null)) {
    const t = this.nounType(key)
    let r
    switch (t.type) {
      case 'boolean': r = { values: [false, true], limited: false }; break
      case 'enum': r = { values: t.values, limited: false }; break
      case 'integer': r = this.nameN(key) ? { values: this.pool(data, this.groupN(key)), limited: false } : this.intCands(key, t); break
      case 'duration': {
        const l = this.cfg.numbers?.[key]
        r = l ? { values: l.map(v => Number(v) * (this.timed ? 2 : 1)), limited: true } : { values: [UNK], limited: false } // §5.1：期間一律不知道
        break
      }
      case 'text': r = { values: this.pool(data, this.groupById.get('T')), limited: false }; break
      case 'instant': { // §5.1：現在、每一個寫死的日期，各自加減每一個期間，再加上前後各一格
        const one = this.timed ? 2 : 1, base = [...(this.inc !== null ? [0] : []), ...(data.dates ?? [])]
        const off = uniq([0, ...this.litDurs.flatMap(d => [d, -d]), ...this.durSums()])
        r = { values: uniq(base.flatMap(b => off.flatMap(d => [b + d - one, b + d, b + d + one]))), limited: true }
        if (!r.values.length) r = { values: [UNK], limited: false }
        break
      }
      case 'ref': { // 只能是那份清單現在有的一筆
        const rows = look(t.list), id = this.nounType(t.list).identity
        r = { values: isUnk(rows) || rows === undefined ? [UNK] : rows === null ? [] : uniq(rows.map(x => x[id])), limited: false }
        break
      }
      default: r = { values: [UNK], limited: false } // 清單、record（§5.1）
    }
    return t.optional ? { values: [null, ...r.values], limited: r.limited } : r
  }
  compilePool() {
    // §5.1 的公式，每一組各算各的（不同組的名字不會互相比）：每份清單放名字的欄位 × 它的筆數 ＋ 存下來的純量名字
    // ＋ 一次呼叫最多用到的 ＋ for 的名字 ＋ 1，再多準備 extraNames 個
    this.pools = new Map()
    this.tracked = new Set((this.cfg.tracked ?? []).filter(x => !this.litSet.has(x)))
    const given = this.cfg.replayNames ?? []
    for (const g of this.groupById.values()) {
      if (!g.named) continue
      let n = 0, perCall = 0
      const times = k => { const q = this.nounKind.get(k); return q ? this.cfg.subjects ?? 1 : 1 } // 屬於主體的，每一個主體各一份
      if (!this.cfg.replay) for (const q of this.kinds.values()) if (q.type === 'N' && this.groupN(q.key) === g) n += this.cfg.subjects ?? 1
      for (const k of this.stored) {
        const t = this.nounType(k)
        if (t.type === 'list') { const c = Object.keys(t.fields).filter(f => this.groupF(k, f) === g).length; if (c) n += c * times(k) * (this.cfg.replay ? 0 : this.sizeOf(k)) } else if (this.groupN(k) === g && !this.cfg.replay) n += times(k)
      }
      for (const op of this.ops.values()) {
        const p = (op.params ?? []).filter(k => this.groupN(k) === g).length
        for (const o of op.outcomes) perCall = Math.max(perCall, p + (o.choices ?? []).filter(c => this.groupN(c.noun) === g).length)
      }
      n += perCall + 1
      if (!this.cfg.replay) n += (this.cfg.forNouns ?? []).filter(k => this.groupN(k) === g).length + (this.cfg.extraNames ?? 2)
      const own = given.filter(v => this.groupOf(v) === g), taken = new Set([...this.litSet, ...own]), spares = []
      for (const v of this.moreNames(g, taken)) { if (spares.length >= n) break; spares.push(v) }
      this.pools.set(g.id, { spares, all: uniq([...[...g.lits].filter(v => this.groupOf(v) === g), ...own, ...spares]) })
    }
  }
  groupOf(v) { const m = INT.exec(v); return this.groupById.get(m ? m[1] : 'T') } // 內部的名字是哪一組的
  * moreNames(g, taken, prefix = 'n') { // 沒用過的名字；整數照組裡的上下限
    for (let i = 0; ; i++) {
      const v = g.text ? `${prefix}${i + 1}` : `\u0001${g.id}:${Number.isFinite(g.max) && !Number.isFinite(g.min) ? g.max - i : Math.max(1, Number.isFinite(g.min) ? g.min : 1) + i}`
      if (!taken.has(v)) yield v
    }
  }
  pool(data, g) {
    const p = this.pools.get(g.id)
    if (!this.cfg.replay) return p.all
    data.poolCache ??= new Map() // replay：加上現在資料裡的
    if (!data.poolCache.has(g.id)) data.poolCache.set(g.id, uniq([...p.all, ...(data.vals && this.namesIn(data)) ].filter(v => this.groupOf(v) === g)))
    return data.poolCache.get(g.id)
  }

  // ── 運算式 → 函式。ctx = { d, over, al, act, f } ──
  fn(x) {
    let f = this.fnCache.get(x)
    if (!f) { f = this.compile(x); this.fnCache.set(x, f) }
    return f
  }
  lazy(x) { let f; return c => (f ??= this.fn(x))(c) }
  readNoun(key) {
    if (key === this.inc) return () => 0 // 時間點都存成「和現在的差」，現在就是 0
    const n = this.nouns.get(key)
    if (!n) return () => UNK
    const def = !n.definedBy ? null
      : n.definedBy.formula !== undefined ? this.lazy(this.forms.get(n.definedBy.formula))
        : n.definedBy.predicate !== undefined ? this.lazy(this.preds.get(n.definedBy.predicate)) : () => UNK
    const stored = this.storedSet.has(key), kind = this.nounKind.get(key)
    // fixed、free 沒有寫 per 時，別的主體讀到的是不知道（§1.1）
    const own = !kind && (n.outside === 'fixed' || n.outside === 'free') && n.per === undefined
    return c => {
      if (c.over !== null && has(c.over, key)) return c.over[key] // 參數和挑的值蓋過存下來的
      if (def) return def(c)
      if (stored && kind) { const i = c.who?.[kind]; return i ? i.v[key] === undefined ? UNK : i.v[key] : UNK }
      if (stored) return own && c.other ? UNK : c.d.vals[key]
      if (c.f !== null && has(c.f, key)) return c.f[key]
      return UNK
    }
  }
  compile(x) {
    if (x.absent) return () => null
    if (x.literal) {
      const { type, value, absent } = x.literal
      if (absent || value === null || value === undefined) return () => null
      if (type === 'instant') { const i = this.dateIdx.get(value); return c => c.d.top ? UNK : c.d.dates[i] }
      const v = type === 'integer' ? Number(value) : type === 'duration' ? this.dur(value) : value
      return () => v
    }
    if (x.op) return this.compileOp(x)
    if (x.field !== undefined) return c => { const r = c.al[x.of]; return r === undefined || isUnk(r) ? UNK : r[x.field] ?? null }
    if (x.noun !== undefined) return this.readNoun(x.noun)
    if (x.formula !== undefined) return this.lazy(this.forms.get(x.formula))
    if (x.predicate !== undefined) return this.lazy(this.preds.get(x.predicate))
    if (x.record) {
      const fs = Object.entries(x.record).map(([k, e]) => [k, this.fn(e)])
      return c => Object.fromEntries(fs.map(([k, f]) => [k, f(c)]))
    }
    if (x.state) {
      const id = x.state.lifecycleId, set = new Set(x.in)
      const kind = this.kindOfLc(id)
      return c => { const s = kind ? c.who?.[kind]?.s[id] : c.d.lc[id]; return s === undefined || isUnk(s) ? UNK : set.has(s) }
    }
    if (x.happens) {
      const { operationId, outcome } = x.happens
      const w = Object.entries(x.happens.with ?? {}).map(([k, e]) => [k, this.fn(e)])
      return c => {
        const a = c.act
        if (a === UNK) return UNK
        if (!a || a.op !== operationId) return false
        // 只算對主張說的那一個主體做的；操作沒有碰到那種主體時，每一次都算
        const touch = this.opm.get(operationId)?.touch ?? []
        for (const k of Object.keys(c.about ?? {})) if (touch.includes(k) && a.who[k] !== c.about[k]) return false
        let unk = false
        if (outcome !== undefined) { if (a.outcome === null) unk = true; else if (a.outcome !== outcome) return false }
        for (const [k, e] of w) {
          const v = has(a.params, k) ? a.params[k] : k === this.inc ? 0 : has(a.choices, k) ? a.choices[k] : a.outcome === null ? UNK : undefined
          if (v === undefined) return false // 這個結果沒有挑這個值
          const r = eq(v, e(c))
          if (r === false) return false
          if (r === UNK) unk = true
        }
        return unk ? UNK : true
      }
    }
    throw new Error(`看不懂的運算式：${JSON.stringify(x)}`)
  }
  compileOp(x) {
    const bool = v => v === true || v === false ? v : UNK
    if (['exists', 'forall', 'count', 'sum'].includes(x.op)) {
      const list = this.readNoun(x.list), where = x.where ? this.fn(x.where) : null
      const body = x.op === 'sum' ? this.fn(x.of) : x.holds ? this.fn(x.holds) : null
      const as = x.as
      return c => {
        const rows = list(c)
        if (isUnk(rows) || rows === null) return UNK
        const saved = c.al[as]
        let unk = false, any = false, all = true, n = 0
        for (const r of rows) {
          c.al[as] = r
          if (where) { const w = bool(where(c)); if (w === UNK) { unk = true; break } if (!w) continue }
          if (x.op === 'count') { n++; continue }
          if (x.op === 'sum') { const v = body(c); if (v === null || isUnk(v)) { unk = true; break } n += v; continue }
          const h = body ? bool(body(c)) : true
          if (h === UNK) { unk = true; break } // 量詞任何一筆不知道，整個就不知道
          if (h) any = true; else all = false
        }
        c.al[as] = saved
        if (unk) return UNK
        return x.op === 'exists' ? any : x.op === 'forall' ? all : n
      }
    }
    if (x.op === 'if') {
      const q = this.fn(x.condition), yes = this.fn(x.then), no = x.else === undefined ? () => null : this.fn(x.else)
      return c => { const v = bool(q(c)); return v === UNK ? UNK : v ? yes(c) : no(c) }
    }
    const a = x.args.map(e => this.fn(e))
    const num = f => c => {
      let acc = a[0](c); if (acc === null || isUnk(acc)) return UNK
      for (let i = 1; i < a.length; i++) { const v = a[i](c); if (v === null || isUnk(v)) return UNK; acc = f(acc, v) }
      return acc
    }
    const cmp = f => c => {
      const l = a[0](c), r = a[1](c)
      if (l === null || r === null || isUnk(l) || isUnk(r)) return UNK
      if (typeof l === 'string') this.flags.nameOrder = true
      return f(l, r)
    }
    switch (x.op) {
      case 'all': return c => { for (const f of a) { const v = bool(f(c)); if (v !== true) return v } return true }
      case 'any': return c => { for (const f of a) { const v = bool(f(c)); if (v !== false) return v } return false }
      case 'not': return c => { const v = bool(a[0](c)); return v === UNK ? UNK : !v }
      case 'eq': return c => eq(a[0](c), a[1](c))
      case 'neq': return c => { const v = eq(a[0](c), a[1](c)); return v === UNK ? UNK : !v }
      case 'lt': return cmp((l, r) => l < r)
      case 'lte': return cmp((l, r) => l <= r)
      case 'gt': return cmp((l, r) => l > r)
      case 'gte': return cmp((l, r) => l >= r)
      case 'add': return num((l, r) => l + r)
      case 'sub': return num((l, r) => l - r)
      case 'isPresent': return c => { const v = a[0](c); return isUnk(v) ? UNK : v !== null }
      default: throw new Error(`看不懂的運算：${x.op}`)
    }
  }
  // who：這次碰到的（或主張說的）主體 { 種類: { id, v, s } }；about：主張說的主體 { 種類: id }
  ctx(d, over = null, act = null, f = null, who = null, about = null) { return { d, over, al: {}, act, f, who, about, other: !about && who !== null && this.others(who) } }
  // 有沒有碰到「別的主體」：真的放了好幾個時，除了主張說的那一個（編號 1）都是
  others(who) {
    for (const k of Object.keys(who)) {
      if (this.limit(k) < 2) continue
      const id = who[k].id
      if (k[0] === 'L' ? id !== 1 : has(this.cfg.ids ?? {}, k) ? id !== this.cfg.ids[k] : true) return true
    }
    return false
  }

  // ── 操作 ──
  compileOps(anchors) {
    this.opm = new Map()
    const triggered = this.triggered
    for (const op of this.ops.values()) {
      const m = {
        key: op.key, params: (op.params ?? []).filter(p => p !== this.inc), hasNow: (op.params ?? []).includes(this.inc),
        outcomes: op.outcomes, idx: new Map(op.outcomes.map((o, i) => [o.key, i])), out: new Map(op.outcomes.map(o => [o.key, o])),
        conds: [], tables: [], choicePreds: new Map(), effects: new Map(), exprs: [],
      }
      m.env = op.outcomes.filter(o => o.source === 'environment').map(o => o.key)
      m.successes = op.outcomes.filter(o => o.kind === 'success' && o.source !== 'environment').map(o => o.key)
      // 沒有寫的規則：所有成功結果都是外部決定的時候，選到的是那些
      if (!m.successes.length) m.successes = op.outcomes.filter(o => o.kind === 'success').map(o => o.key)
      for (const o of op.outcomes) {
        m.effects.set(o.key, new Map())
      }
      this.opm.set(op.key, m)
    }
    this.evConds = new Map()
    this.usedPreds = []
    this.evExprs = new Map()
    this.must = []
    for (const { a, r } of anchors) {
      if (a.lifecycleId !== undefined && a.kind === 'condition') {
        const k = `${a.lifecycleId}\u0000${a.event}`
        if (!this.evConds.has(k)) { this.evConds.set(k, []); this.evExprs.set(k, []) }
        this.evExprs.get(k).push({ predicate: a.predicate })
        this.usedPreds.push({ predicate: a.predicate })
        this.evConds.get(k).push(this.lazy(this.preds.get(a.predicate)))
        continue
      }
      const m = this.opm.get(a.operationId)
      if (!m) continue
      if (a.kind === 'condition' || a.kind === 'permission') {
        if (a.predicate !== undefined) {
          this.usedPreds.push({ predicate: a.predicate })
          m.exprs.push({ x: { predicate: a.predicate }, al: {}, perm: a.kind === 'permission' })
          m.conds.push({ outcome: a.outcome, f: this.lazy(this.preds.get(a.predicate)) })
        } else if (r.decisionTable) {
          m.tables.push(this.compileTable(r.decisionTable))
          this.usedPreds.push(...(r.decisionTable.inputs ?? []).map(i => this.inputExpr(i)))
          for (const i of r.decisionTable.inputs ?? []) m.exprs.push({ x: this.inputExpr(i), al: {}, perm: false })
        }
      } else if (a.kind === 'choice') {
        const k = a.outcome
        if (!m.choicePreds.has(k)) m.choicePreds.set(k, [])
        m.exprs.push({ x: { predicate: a.predicate }, al: {}, perm: false })
        this.usedPreds.push({ predicate: a.predicate })
        m.choicePreds.get(k).push(this.lazy(this.preds.get(a.predicate)))
      } else if (a.kind === 'effect') {
        for (const e of r.expression?.effects ?? []) {
          if (e.outcome !== a.outcome) continue
          for (const [n, v] of Object.entries(e.set)) {
            const map = m.effects.get(e.outcome)
            if (!map.has(n)) map.set(n, [])
            map.get(n).push({ x: v, f: this.compileSet(n, v) })
            for (const y of this.setExprs(n, v)) m.exprs.push({ ...y, perm: false, set: n })
          }
        }
      } else if (a.kind === 'mustRun') this.must.push({ a, op: a.operationId })
    }
    for (const m of this.opm.values()) this.compileTouch(m)
    for (const u of this.must) {
      const { a } = u
      const m = this.opm.get(u.op)
      u.outcome = a.outcome ?? null
      u.within = a.within != null ? this.dur(a.within) : null
      // 沒寫就是整個操作一件事（§3.1）。每一項是參數 { p } 或主體 { k: 種類 }
      u.each = (a.each ?? []).map(e => typeof e === 'string' ? { p: e } : { k: this.kindOfLc(e.lifecycleId) }).filter(e => e.p !== undefined ? m.params.includes(e.p) : m.touch.includes(e.k))
      u.named = u.each.map(e => this.nameN(e.p ?? (e.k[0] === 'N' ? e.k.slice(2) : ''))) // 哪幾個是名字；enum 也是字串，但不是名字
      u.loose = false // 見 compileLoose
    }
    this.envEvents = []
    for (const l of this.lcs.values()) {
      for (const e of uniq(Object.values(l.states).flatMap(s => Object.keys(s.on ?? {})))) {
        if (!triggered.has(`${l.key}\u0000${e}`)) this.envEvents.push({ lc: l.key, event: e, conds: this.evConds.get(`${l.key}\u0000${e}`) ?? [], exprs: this.evExprs.get(`${l.key}\u0000${e}`) ?? [] })
      }
    }
    this.freshGroups = new Set([...this.opm.values()].flatMap(m => m.outcomes).flatMap(o => o.choices ?? []).filter(c => c.fresh && this.nameN(c.noun)).map(c => this.groupN(c.noun)))
  }
  inputExpr(i) { return this.nouns.has(i) ? { noun: i } : this.forms.has(i) ? { formula: i } : { predicate: i } }
  next(lcKey, state, event) { return this.lcs.get(lcKey).states[state]?.on?.[event] }

  compileTable(dt) {
    const ins = new Map((dt.inputs ?? []).map(i => [i, this.fn(this.inputExpr(i))]))
    const lit = (c, v, d) => typeof c !== 'string' ? c : typeof v === 'number' ? (ISO.test(c) ? d.dates[this.dateIdx.get(c)] : /^-?P/.test(c) ? this.dur(c) : Number(c)) : INT.test(v) ? v.replace(/:-?\d+$/, `:${c}`) : c
    const match = (c, v, d) => {
      if (Array.isArray(c)) { let u = false; for (const y of c) { const r = match(y, v, d); if (r === true) return true; if (r === UNK) u = true } return u ? UNK : false }
      if (v === null || isUnk(v)) return UNK // 沒有值拿去比較是求不出值
      if (c !== null && typeof c === 'object') {
        for (const [k, e] of Object.entries(c)) {
          const b = lit(e, v, d)
          if (!(k === 'gt' ? v > b : k === 'gte' ? v >= b : k === 'lt' ? v < b : v <= b)) return false
        }
        return true
      }
      return v === lit(c, v, d)
    }
    const rows = dt.rules.map(r => ({ result: r.then.result, when: Object.entries(r.when ?? {}) }))
    return ctx => { // 可能選到的結果
      const cache = new Map()
      const get = i => { if (!cache.has(i)) cache.set(i, (ins.get(i) ?? this.fn(this.inputExpr(i)))(ctx)); return cache.get(i) }
      const sure = new Set(), maybe = new Set()
      for (const r of rows) {
        let s = true
        for (const [i, c] of r.when) { const m = match(c, get(i), ctx.d); if (m === false) { s = false; break } if (m === UNK) s = UNK }
        if (s === true) sure.add(r.result); else if (s === UNK) maybe.add(r.result)
      }
      if (!sure.size && !maybe.size) return new Set(rows.map(r => r.result)) // 缺口：每一個都可能
      return new Set([...sure, ...maybe])
    }
  }
  // effect 的右邊：運算式或改清單
  compileSet(noun, v) {
    if (!v.edit) { const f = this.fn(v), g = this.groupN(noun); return c => this.enc(g, f(c)) }
    const e = v.edit
    const t = this.nounType(noun)
    const rm = e.remove && { as: e.remove.as, where: e.remove.where ? this.fn(e.remove.where) : null }
    const ch = e.change && { as: e.change.as, where: e.change.where ? this.fn(e.change.where) : null, set: Object.entries(e.change.set).map(([k, x]) => [k, this.fn(x)]) }
    const add = (e.add ?? []).map(x => this.fn(x))
    return c => {
      const kind = this.nounKind.get(noun)
      const rows = kind ? c.who?.[kind]?.v[noun] ?? UNK : c.d.vals[noun] // changes 改的是存下來的那個
      if (isUnk(rows) || rows === null) return UNK
      const test = (w, as, r) => { if (!w) return true; c.al[as] = r; const b = w(c); c.al[as] = undefined; return b === true || b === false ? b : UNK }
      const out = []
      for (const r of rows) {
        if (rm) { const b = test(rm.where, rm.as, r); if (b === UNK) return UNK; if (b) continue }
        if (ch) {
          const b = test(ch.where, ch.as, r)
          if (b === UNK) return UNK
          if (b) { c.al[ch.as] = r; const n = { ...r }; for (const [k, f] of ch.set) n[k] = f(c); c.al[ch.as] = undefined; out.push(this.encRow(noun, n)); continue }
        }
        out.push(r)
      }
      for (const f of add) {
        const r = f(c)
        if (r === null || isUnk(r)) return UNK
        out.push(this.encRow(noun, Object.fromEntries(Object.keys(t.fields).map(k => [k, r[k] ?? null]))))
      }
      return this.normList(out, t)
    }
  }
  setExprs(noun, v) {
    if (!v.edit) return [{ x: v, al: {} }]
    const e = v.edit, out = []
    if (e.remove?.where) out.push({ x: e.remove.where, al: { [e.remove.as]: noun } })
    if (e.change) {
      if (e.change.where) out.push({ x: e.change.where, al: { [e.change.as]: noun } })
      for (const x of Object.values(e.change.set)) out.push({ x, al: { [e.change.as]: noun } })
    }
    for (const x of e.add ?? []) out.push({ x, al: {} })
    return out
  }
  // 走過一個運算式和它引用的公式、Predicate；cb(節點, 代號→清單)
  visit(x, al, cb, seen = new Set()) {
    if (Array.isArray(x)) return x.forEach(y => this.visit(y, al, cb, seen))
    if (x === null || typeof x !== 'object' || x.literal) return
    cb(x, al)
    const follow = (map, k) => { if (!seen.has(k) && map.get(k)) this.visit(map.get(k), al, cb, new Set([...seen, k])) }
    if (x.op) {
      const inner = x.list !== undefined ? { ...al, [x.as]: x.list } : al
      for (const k of ['args', 'where', 'holds', 'of', 'condition', 'then', 'else']) if (x[k] && typeof x[k] === 'object') this.visit(x[k], inner, cb, seen)
    } else if (x.formula !== undefined) follow(this.forms, x.formula)
    else if (x.predicate !== undefined) follow(this.preds, x.predicate)
    else if (x.record) Object.values(x.record).forEach(y => this.visit(y, al, cb, seen))
    else if (x.happens) Object.values(x.happens.with ?? {}).forEach(y => this.visit(y, al, cb, seen))
    else if (x.noun !== undefined) {
      const d = this.nouns.get(x.noun)?.definedBy
      if (d?.formula !== undefined) follow(this.forms, d.formula)
      if (d?.predicate !== undefined) follow(this.preds, d.predicate)
    }
  }

  // ── 時間（§4、§5.2）──
  // 時間點存成「和現在的差」。過去的時間點離得夠遠就壓縮：把排好的時間點（含現在）之間大於 G 的間隔縮成 G。
  // 為什麼對：允許壓縮的條件（下面檢查）是每一個比較都可以寫成「兩個時間點的差（其中一個可以是現在）和一個固定期間比」，
  // 而且沒有把算出來的差存下來、也沒有從存下來的時間點往前推再存。過去兩點的差不會再變，過去和現在的差只會變大，
  // 所以差已經大於所有期間總和的兩倍時，之後每一個比較的結果都和差剛好是 G 時相同。未來的時間點不壓縮。
  // 兩個時間點互相比較也對，因為保留的是相鄰間隔，不是各自封頂。條件不符時完全不壓縮（通常會用完預算）。
  compileTime() {
    this.instFields = []
    for (const k of this.stored) {
      const t = this.nounType(k)
      if (t.type === 'instant') this.instFields.push([k, null])
      else if (t.type === 'list') for (const [f, ft] of Object.entries(t.fields)) if (this.type(ft).type === 'instant') this.instFields.push([k, f])
    }
    let ok = true, bound = 0
    const maxDur = Math.max(0, ...this.litDurs) + 1
    const lin = (x, al, depth = 0) => {
      // loose：不是存下來的時間點（寫死的日期、參數、挑的值），從它往前後推再存一次是可以的，不會一直累加
      const z = { now: 0, refs: [], dur: 0, mut: false, loose: 0 }
      if (depth > 50 || x === null || typeof x !== 'object' || x.absent) return z
      if (x.literal) { if (x.literal.type === 'duration' && x.literal.value != null) z.dur = Math.abs(this.dur(x.literal.value)); if (x.literal.type === 'instant' && x.literal.value != null) { z.refs.push(1); z.loose = 1 } return z }
      if (x.op === 'add' || x.op === 'sub') {
        x.args.forEach((y, i) => {
          const s = x.op === 'sub' && i > 0 ? -1 : 1, l = lin(y, al, depth + 1)
          z.now += s * l.now; z.refs.push(...l.refs.map(r => r * s)); z.dur += l.dur; z.mut ||= l.mut; z.loose += l.loose
        })
        return z
      }
      if (x.op === 'if') { // 比較的一邊是 if，而且碰到時間：不壓縮
        const ls = [x.then, x.else ?? null].map(y => lin(y, al, depth + 1))
        if (ls.some(l => l.now || l.refs.length)) z.refs = [1, 1, 1]
        z.dur = Math.max(0, ...ls.map(l => l.dur)); z.mut = ls.some(l => l.mut)
        return z
      }
      if (x.op === 'sum') { const l = lin(x.of, { ...al, [x.as]: x.list }, depth + 1); z.mut = l.mut || l.refs.length > 0 || l.dur > 0; if (l.refs.length) z.refs = [1, 1, 1]; return z }
      if (x.op) return z
      if (x.formula !== undefined) return lin(this.forms.get(x.formula), al, depth + 1)
      if (x.field !== undefined) {
        const ft = this.type(this.nounType(al[x.of])?.fields?.[x.field])
        if (ft?.type === 'instant') z.refs.push(1)
        if (ft?.type === 'duration') z.mut = true
        return z
      }
      if (x.noun !== undefined) {
        if (x.noun === this.inc) { z.now = 1; return z }
        const n = this.nouns.get(x.noun), t = this.nounType(x.noun)
        if (n?.definedBy?.formula !== undefined) return lin(this.forms.get(n.definedBy.formula), al, depth + 1)
        if (t?.type === 'instant') { z.refs.push(1); if (!this.storedSet.has(x.noun)) z.loose = 1 }
        if (t?.type === 'duration') { if (this.changed.has(x.noun)) z.mut = true; z.dur = maxDur }
      }
      return z
    }
    const check = (x, al) => this.visit(x, al, (y, a) => {
      if (!['eq', 'neq', 'lt', 'lte', 'gt', 'gte'].includes(y.op)) return
      const l = lin(y.args[0], a), r = lin(y.args[1], a)
      const refs = [...l.refs, ...r.refs.map(s => -s)], now = l.now - r.now
      if (!refs.length && now === 0) return
      bound = Math.max(bound, l.dur + r.dur)
      const good = !l.mut && !r.mut && (refs.length === 1 ? refs[0] === -now : refs.length === 2 && refs[0] === -refs[1] && now === 0)
      if (!good) ok = false
    })
    for (const x of [...this.preds.values(), ...this.forms.values()]) check(x, {})
    for (const c of this.claims.values()) for (const k of ['assume', 'when', 'assert', 'after', 'until', 'never']) if (c[k]) check(c[k], {})
    for (const m of this.opm.values()) for (const [, eff] of m.effects) for (const [n, list] of eff) {
      const write = (x, al, t) => {
        t = this.type(t)
        if (t.type !== 'instant' && t.type !== 'duration') return
        if (x?.op === 'if') { for (const y of [x.then, x.else ?? null]) write(y, al, t); return }
        const l = lin(x, al)
        if (t.type === 'duration') { if (l.refs.length || l.now) ok = false; return }
        bound = Math.max(bound, l.dur)
        if (!(l.refs.length === 0 && !l.mut) && !(l.refs.length === 1 && l.now === 0 && (l.dur === 0 || l.loose === 1) && !l.mut)) ok = false
      }
      const t = this.nounType(n)
      for (const { x } of list) {
        for (const e of this.setExprs(n, x)) check(e.x, e.al)
        if (!x.edit) { write(x, {}, t); continue }
        if (x.edit.change) for (const [f, y] of Object.entries(x.edit.change.set)) write(y, { [x.edit.change.as]: n }, t.fields[f])
        for (const y of x.edit.add ?? []) if (y.record) for (const [f, z] of Object.entries(y.record)) if (t.fields[f]) write(z, {}, t.fields[f])
      }
    }
    const span = this.dateSecs.length ? (this.dateSecs[this.dateSecs.length - 1] - this.dateSecs[0]) / this.tick : 0 // 日期兩兩的差也算期間
    this.G = 2 * (this.durSum + bound + maxDur + span) + 4
    this.compress = ok
    // 「主張和時間無關」：留下來的操作、環境事件的條件和主張都沒有讀現在的時間。只有期限時也算無關，
    // 因為期限只擋時間，不擋別的步驟，也沒有任何條件看得到時間。
    this.reads = (k, extra = []) => {
      let hit = false
      const cb = y => { if (y.noun === k || y.list === k) hit = true }
      for (const m of this.opm.values()) for (const [, eff] of m.effects) for (const [n, list] of eff) if (this.storedSet.has(n)) for (const { x } of list) for (const e of this.setExprs(n, x)) this.visit(e.x, e.al, cb)
      for (const x of [...this.usedPreds, ...extra]) this.visit(x, {}, cb)
      return hit
    }
  }
  // 記次數的名詞（§1.5 說型別不要寫上限）：條件不通過時的外部失敗會讓它一直加，狀態有無限多個。
  // 只在下面全部符合時封頂：沒有上限；不是參數、挑的值；寫進去的只有固定的數，或自己加一個不是負的固定的數；
  // 讀它的地方只有直接和固定的數（或不會變的設定）比，或當決策表的輸入。
  // 為什麼對：C 比規格裡每一個數都大，值 ≥ C 時每一個比較的結果都和 C 相同，再加也還是 ≥ C，寫成固定的數就一起回來。
  compileCounters() {
    this.counterCap = new Map()
    if (this.cfg.noCounterCap) return
    const C = Math.max(0, ...this.litInts) + 2
    const fixedInt = x => x?.literal?.type === 'integer' ? Number(x.literal.value) : x?.noun !== undefined && this.storedSet.has(x.noun) && !this.changed.has(x.noun) && has(this.nouns.get(x.noun), 'initial') && this.nouns.get(x.noun).outside !== 'free' && this.nounType(x.noun).type === 'integer' && this.nouns.get(x.noun).initial !== null ? Number(this.nouns.get(x.noun).initial) : null
    const inCall = new Set([...this.opm.values()].flatMap(m => [...m.params, ...m.outcomes.flatMap(o => (o.choices ?? []).map(c => c.noun))]))
    for (const k of this.stored) {
      const t = this.nounType(k), n = this.nouns.get(k)
      if (t.type !== 'integer' || t.max != null || this.cfg.max?.[k] !== undefined || this.cfg.min?.[k] !== undefined || this.nameN(k) || inCall.has(k) || !this.changed.has(k) || n.outside || !has(n, 'initial')) continue
      let ok = true
      const scan = x => { // 直接走 JSON：碰到 { noun: k } 時，上一層要是比較
        if (Array.isArray(x)) return x.forEach(scan)
        if (x === null || typeof x !== 'object') return
        if (x.noun === k && x.op === undefined) { ok = false; return }
        if (['eq', 'neq', 'lt', 'lte', 'gt', 'gte'].includes(x.op) && x.args.length === 2) {
          const [a, b] = x.args
          if ((a.noun === k && fixedInt(b) !== null) || (b.noun === k && fixedInt(a) !== null)) return
        }
        Object.values(x).forEach(scan)
      }
      for (const r of this.rules) {
        scan(r.expression?.predicates); scan(r.expression?.formulas); scan(r.expression?.claims)
        for (const e of r.expression?.effects ?? []) for (const [m, v] of Object.entries(e.set)) {
          if (m !== k) { scan(v); continue }
          const fine = v => {
            if (fixedInt(v) !== null || v?.noun === k) return true
            if (v?.op === 'if' && v.else !== undefined) { scan(v.condition); return fine(v.then) && fine(v.else) }
            if (v?.op !== 'add' || v.args.length !== 2) return false
            const [a, b] = v.args, d = a.noun === k ? fixedInt(b) : b.noun === k ? fixedInt(a) : null
            return d !== null && d >= 0
          }
          if (!fine(v)) ok = false
        }
      }
      if (ok) this.counterCap.set(k, C)
    }
  }
  mapInstants(vals, f) {
    const out = { ...vals }
    const g = v => v === null || v === undefined || isUnk(v) ? v : f(v)
    for (const [k, fld] of this.instFields) {
      if (!has(vals, k)) continue
      if (fld === null) out[k] = g(out[k])
      else if (Array.isArray(out[k])) out[k] = this.normList(out[k].map(r => ({ ...r, [fld]: g(r[fld]) })), this.nounType(k))
    }
    return out
  }
  shift(data, ticks) {
    if (this.inc === null || (!this.instFields.length && !data.dates.length) || data.top) return data // 沒有「現在」時，時間點和時間無關
    const each = (x, f) => ({ vals: this.mapInstants(x.vals, f), subs: Object.fromEntries(Object.entries(x.subs).map(([k, is]) => [k, is.map(i => i && { ...i, v: this.mapInstants(i.v, f) })])) })
    let now = each(data, v => v - ticks), dates = data.dates.map(v => v - ticks)
    if (this.compress) {
      const past = new Set(dates.filter(v => v < 0))
      each(now, v => { if (v < 0) past.add(v); return v })
      const m = new Map(); let prev = 0, np = 0
      for (const v of [...past].sort((a, b) => b - a)) { np -= Math.min(this.G, prev - v); prev = v; m.set(v, np) }
      const f = v => v < 0 ? m.get(v) : v
      now = each(now, f); dates = dates.map(f)
    }
    return this.mk(data, { ...now, dates })
  }

  // ── 資料狀態 ──
  mk(d, x) { return this.intern({ vals: d.vals, lc: d.lc, subs: d.subs, picked: d.picked, dates: d.dates, top: false, ...x }) }
  intern(d) {
    const key = d.top ? 'TOP' : JSON.stringify([this.sys.map(k => d.vals[k] === undefined ? null : d.vals[k]), this.sysLcs.map(k => d.lc[k]),
      [...this.kinds.values()].map(q => (d.subs[q.id] ?? []).map(i => i && [i.id, q.nouns.map(k => i.v[k] ?? null), q.lcs.map(k => i.s[k])])), d.picked, d.dates])
    const old = this.dataByKey.get(key)
    if (old) return old
    d.key = key; d.id = this.dataByKey.size
    this.dataByKey.set(key, d)
    return d
  }
  // 走過資料裡每一個純量的值：cb(組, 值)
  eachValue(d, cb) {
    const one = (k, v) => {
      const t = this.nounType(k)
      if (v === null || v === undefined || isUnk(v)) return
      if (t.type !== 'list') { cb(this.groupN(k), v); return }
      for (const f of Object.keys(t.fields)) { const g = this.groupF(k, f); for (const r of v) if (r[f] !== null && r[f] !== undefined && !isUnk(r[f])) cb(g, r[f]) }
    }
    for (const k of this.sys) one(k, d.vals[k])
    for (const q of this.kinds.values()) for (const i of d.subs?.[q.id] ?? []) if (i) {
      if (q.type === 'N' && !isUnk(i.id)) cb(this.groupN(q.key), i.id) // 主體的名字也在資料裡
      for (const k of q.nouns) one(k, i.v[k])
    }
  }
  namesIn(d) { // 現在資料裡的名字
    if (d.names) return d.names
    const s = new Set()
    this.eachValue(d, (g, v) => { if (g?.named && typeof v === 'string') s.add(v) })
    return d.names = s
  }
  hasUnk(d) { return d.unk ??= d.top || JSON.stringify([d.vals, d.subs]).includes('"unknown"') }
  // 值合不合型別：'ok' | 'bad' | 'unk'。寫進去的「不知道」當成合型別（§1.5 最後「補成合型別的」）
  check(v, t, look) {
    t = this.type(t)
    if (v === null || v === undefined) return t.optional ? 'ok' : 'bad'
    if (isUnk(v)) return 'ok'
    switch (t.type) {
      case 'integer': if (typeof v === 'string') v = decInt(v); return Number.isInteger(v) && (t.min == null || v >= Number(t.min)) && (t.max == null || v <= Number(t.max)) ? 'ok' : 'bad'
      case 'boolean': return typeof v === 'boolean' ? 'ok' : 'bad'
      case 'enum': return t.values.includes(v) ? 'ok' : 'bad'
      case 'text': return typeof v === 'string' ? 'ok' : 'bad'
      case 'duration': case 'instant': return typeof v === 'number' ? 'ok' : 'bad'
      case 'ref': {
        const rows = look(t.list)
        if (rows === undefined) return 'ok' // 那份清單被 only 拿掉，或屬於別種主體，看不到
        if (isUnk(rows)) return 'unk'
        const l = this.nounType(t.list)
        if ((rows ?? []).some(r => same(r[l.identity], v))) return 'ok'
        return (rows ?? []).some(r => isUnk(r[l.identity])) ? 'unk' : 'bad'
      }
      case 'list': {
        if (!Array.isArray(v)) return 'bad'
        if (t.maxItems != null && v.length > Number(t.maxItems)) return 'bad'
        let res = 'ok'
        for (const r of v) for (const [f, ft] of Object.entries(t.fields)) {
          const c = this.check(r[f], ft, look)
          if (c === 'bad') return 'bad'
          if (c === 'unk') res = 'unk'
        }
        if (t.identity) {
          const ids = v.map(r => r[t.identity]), known = ids.filter(x => !isUnk(x))
          if (new Set(known.map(x => JSON.stringify(x))).size < known.length) return 'bad'
          if (known.length < ids.length && ids.length > 1) res = 'unk'
        }
        return res
      }
      default: return 'ok'
    }
  }
  valid(d) { // d = { vals, subs }
    let res = 'ok'
    const see = (k, v, look) => { const c = this.check(v, this.nouns.get(k).type, look); if (c === 'bad') res = 'bad'; else if (c === 'unk' && res === 'ok') res = 'unk' }
    const sys = this.look(d, null)
    for (const k of this.sys) see(k, d.vals[k], sys)
    for (const q of this.kinds.values()) for (const i of d.subs?.[q.id] ?? []) if (i) { const look = this.look(d, { [q.id]: i }); for (const k of q.nouns) see(k, i.v[k], look) }
    return res
  }

  // ── 起點（§1.2）──
  // 一組名詞一開始可以是哪些值。sys 是整個系統的值（ref 要看的清單）。guess：沒寫 initial 也沒寫 outside 的算不算「猜的」
  fill(keys, dates, sys, guessing = true) {
    const base = {}, sets = [], refs = [], out = []
    for (const k of keys) {
      const n = this.nouns.get(k), t = this.nounType(k)
      if (has(n, 'initial')) { base[k] = this.initialOf(k, dates); continue }
      const guess = n.outside !== 'fixed' && n.outside !== 'free'
      if (guess && guessing) this.guessed = true
      if (guess && t.type === 'list') { base[k] = []; continue }
      if (t.type === 'ref') { refs.push(k); continue }
      const c = this.cands(k, { vals: sys, dates })
      if (c.limited && !guess) this.startLimited = true
      sets.push([k, c.values])
    }
    for (const combo of product(sets.map(s => s[1]))) {
      const vals = { ...base }
      sets.forEach(([k], i) => { vals[k] = combo[i] })
      const look = l => vals[l] ?? sys[l]
      for (const rc of product(refs.map(k => this.cands(k, { vals: sys, dates }, look).values))) {
        const v2 = { ...vals }
        refs.forEach((k, i) => { v2[k] = rc[i] })
        out.push(Object.fromEntries(keys.map(k => [k, v2[k]])))
      }
    }
    return out
  }
  initStates(q) { return Object.fromEntries(q.lcs.map(k => [k, this.lcs.get(k).initial])) }
  // 一開始就有的主體，可以是哪些樣子
  born(kid, id, dates, sys) {
    const q = this.kinds.get(kid)
    return this.fill(q.nouns, dates, sys).map(v => ({ id, v, s: this.initStates(q) }))
  }
  // 正要建立的那一個：建立的操作讀到的是 initial，沒有就是不知道
  fresh(kid, id, dates) {
    const q = this.kinds.get(kid)
    return { id, v: Object.fromEntries(q.nouns.map(k => [k, this.initialOf(k, dates)])), s: this.initStates(q), isNew: true }
  }
  starts() {
    this.startLimited = false; this.guessed = false
    const lc = Object.fromEntries(this.sysLcs.map(k => [k, this.lcs.get(k).initial])), out = []
    const kinds = [...this.kinds.values()]
    for (const now0 of this.startNows()) {
      const dates = this.datesAt(now0)
      for (const vals of this.fill(this.sys, dates, {})) {
        const per = kinds.map(q => {
          if (q.type === 'L') return q.made ? [Array(this.limit(q.id)).fill(null)] : [...product(Array.from({ length: this.limit(q.id) }, (_, i) => this.born(q.id, i + 1, dates, vals)))]
          return !q.made && has(this.cfg.ids ?? {}, q.id) ? this.born(q.id, this.cfg.ids[q.id], dates, vals).map(i => [i]) : [[]]
        })
        for (const c of product(per)) {
          const subs = Object.fromEntries(kinds.map((q, i) => [q.id, c[i]]))
          if (this.valid({ vals, subs }) === 'bad') continue
          out.push(this.intern({ vals, lc, subs, picked: [], dates, top: false }))
        }
      }
    }
    return uniq(out)
  }

  // ── 呼叫（§1.4）──
  // 換掉不可用的事件之後可能是哪些結果；null = 不知道會變成什麼
  // lc(id) = 那份 Lifecycle（這次碰到的那一個主體的）現在的狀態；正要建立的主體是初始狀態
  swap(m, key, lc, seen = new Set()) {
    if (seen.has(key)) return new Set([null])
    const o = m.out.get(key)
    if (!o) return new Set([null])
    const evs = o.events ?? []
    if (!evs.length) return new Set([key])
    const s2 = new Set([...seen, key])
    const repl = list => {
      const ks = list.map(e => e.whenUnavailable)
      if (ks.some(k => k === undefined || k === null)) return new Set([null])
      ks.sort((a, b) => m.idx.get(a) - m.idx.get(b))
      return this.swap(m, ks[0], lc, s2)
    }
    // 每一份 Lifecycle 停在哪一個不可用的事件（走到就停，後面的不看）；null = 都走完。狀態不知道時，每一種狀態都可能
    const stops = uniq(evs.map(e => e.lifecycleId)).map(id => {
      const mine = evs.filter(e => e.lifecycleId === id)
      const stop = st => { for (const e of mine) { const nx = this.next(id, st, e.event); if (nx === undefined) return e; st = nx } return null }
      const st = lc(id)
      return st === undefined || isUnk(st) ? uniq(Object.keys(this.lcs.get(id).states).map(stop)) : [stop(st)]
    })
    const out = new Set()
    for (const c of product(stops)) { const bad = c.filter(e => e !== null); for (const k of bad.length ? repl(bad) : [key]) out.add(k) }
    return out
  }
  // 選到的結果（換掉之後）和每一個可能發生的結果
  lcOf(data, who) { return id => { const k = this.kindOfLc(id); return k ? who?.[k]?.s[id] : data.lc[id] } }
  evalCall(data, m, params, who) {
    const c = this.ctx(data, params, null, null, who), lc = this.lcOf(data, who)
    let sureFail = Infinity
    const fails = new Set()
    for (const q of m.conds) {
      const v = q.f(c)
      if (v === true) continue
      const i = m.idx.get(q.outcome)
      fails.add(i)
      if (v === false) sureFail = Math.min(sureFail, i)
    }
    let canPass = true
    const succ = new Set()
    for (const t of m.tables) {
      const rs = t(c), isFail = k => m.out.get(k)?.kind === 'failure'
      const f = [...rs].filter(isFail), s = [...rs].filter(k => !isFail(k))
      for (const k of f) fails.add(m.idx.get(k))
      if (!s.length) { canPass = false; sureFail = Math.min(sureFail, Math.max(...f.map(k => m.idx.get(k)))) }
      for (const k of s) succ.add(k)
    }
    const raw = new Set([...fails].filter(i => i <= sureFail).map(i => m.outcomes[i].key))
    if (sureFail === Infinity && canPass) for (const k of succ.size ? succ : m.successes) raw.add(k)
    const sel = new Set()
    for (const k of raw) for (const r of this.swap(m, k, lc)) sel.add(r)
    if (!sel.size) sel.add(null)
    const selDef = sel.size === 1 && !sel.has(null)
    const eff = k => { const o = m.out.get(k); return o.kind === 'success' || (o.changes?.length ?? 0) > 0 || (o.events?.length ?? 0) > 0 || (o.creates !== undefined && o.creates !== null) }
    const isSucc = k => k !== null && m.out.get(k).kind === 'success'
    const list = [...sel]
    const res = new Map() // 結果 → 確不確定
    const put = (k, d) => res.set(k, (res.get(k) ?? false) || (d && k !== null))
    for (const k of sel) put(k, selDef)
    const allSucc = list.every(isSucc)
    for (const e of m.env) { // §1.4 第 4 點：選到的結果是成功時確定做得到，是失敗時只是可能
      const def = allSucc
      const sw = this.swap(m, e, lc)
      for (const k of sw) put(k, def && sw.size === 1)
    }
    return { sel: list, selDef, effAll: list.every(k => k !== null && eff(k)), effAny: list.some(k => k === null || eff(k)), succAll: allSucc, succAny: list.some(k => k === null || isSucc(k)), res }
  }
  // fresh 不能用的值：同一組在資料裡的、以前挑過的、規格裡寫出來的、這次呼叫的參數
  freshBan(data, m, params, key) {
    const g = this.groupN(key), s = new Set(g.lits)
    if (g.named) for (const v of this.namesIn(data)) s.add(v); else this.eachValue(data, (h, v) => { if (h === g) s.add(v) })
    for (const p of m.params) if (this.groupN(p) === g) s.add(params[p])
    for (const x of data.picked) if (typeof x === 'string') s.add(x); else if (x.g === g.id) s.add(x.v)
    return s
  }
  // 可以挑的值：[{ choices, def }]；none 'yes' = 確定挑不到、'maybe' = 試過的都不行但沒有試完
  picks(data, m, key, params, who) {
    const o = m.out.get(key), cs = o.choices ?? []
    if (!cs.length) return { list: [{ choices: {}, def: true, fresh: [] }], none: false }
    const preds = m.choicePreds.get(key) ?? []
    let limited = false, more = false
    const cand = cs.map(c => {
      const bt = this.base(this.nounType(c.noun))
      // fresh 的 ref：不可能是清單裡已經有的，照識別欄位的底層型別挑（文字沒有寫）
      const r = c.fresh && this.nounType(c.noun).type === 'ref' ? (this.nameN(c.noun) ? { values: this.pool(data, this.groupN(c.noun)) } : bt.type === 'integer' ? this.intCands(c.noun, bt) : { values: bt.values ?? [UNK] }) : this.cands(c.noun, data, this.look(data, who))
      if (r.limited) limited = true
      if (!c.fresh) return r.values
      const ban = this.freshBan(data, m, params, c.noun), left = r.values.filter(v => v !== null && !ban.has(v))
      if (!left.length && bt.type === 'integer' && (bt.min == null || bt.max == null)) more = true // 沒有上下限的不會用完，只是試的值用完了
      return left
    })
    if (more) return { list: [], none: 'more' }
    const list = []
    for (const combo of product(cand)) {
      if (cs.some((c, i) => c.fresh && combo.some((v, j) => j < i && same(v, combo[i])))) continue
      const choices = Object.fromEntries(cs.map((c, i) => [c.noun, combo[i]]))
      if (cs.some(c => { const k = `N:${c.noun}`; return m.touch.includes(k) && m.idBy[k]?.choice === c.noun && o.creates === undefined && who[k] && who[k].id !== choices[c.noun] })) continue // 挑的值指出碰到的是哪一個
      const st = this.testChoices(data, preds, params, choices, who)
      if (st === false) continue
      const fresh = cs.map((c, i) => c.fresh ? combo[i] : null).filter(v => v !== null)
      list.push({ choices, def: st === true && !(fresh.length && this.hasUnk(data)), fresh })
    }
    return { list, none: list.length === 0 ? (limited ? 'maybe' : 'yes') : false }
  }
  testChoices(data, preds, params, choices, who) {
    const c = this.ctx(data, { ...params, ...choices }, null, null, who)
    let st = true
    for (const f of preds) { const v = f(c); if (v === false) return false; if (v !== true) st = UNK }
    return st
  }
  // 換掉（或加上）一個主體
  putInst(subs, i, kid) {
    const list = subs[kid] ?? [], j = list.findIndex(x => x && same(x.id, i.id)), one = { id: i.id, v: i.v, s: i.s }
    const next = list.slice()
    if (kid[0] === 'L') next[i.id - 1] = one
    else if (j >= 0) next[j] = one
    else { next.push(one); next.sort((a, b) => JSON.stringify(a.id) < JSON.stringify(b.id) ? -1 : 1) }
    return { ...subs, [kid]: next }
  }
  // 新主體裡 effect 沒寫、也沒寫 initial 的 fixed、free
  openNew(o, made) {
    return this.kinds.get(made).nouns.filter(n => !(o.changes ?? []).includes(n) && !has(this.nouns.get(n), 'initial') && ['fixed', 'free'].includes(this.nouns.get(n).outside))
  }
  // 做完（§1.4 第 5 點）。回傳 [{ to: 資料 | null, def, over, full }]：over = 超出筆數、數字上限或主體個數，to=null
  finish(data, m, key, params, choices, picked, who) {
    if (data.top) return [{ to: this.TOP, def: false }]
    const o = m.out.get(key), c = this.ctx(data, { ...params, ...choices }, null, null, who)
    const made = o.creates ? this.kindOfLc(o.creates) : null
    const vals = { ...data.vals }, insts = {}
    for (const k of m.touch) if (who[k] && (k !== m.made || k === made)) insts[k] = { ...who[k], v: { ...who[k].v }, s: { ...who[k].s } }
    let blur = false, big = false
    const full = [] // 超出的是哪幾份清單、哪幾個數字
    for (const n of o.changes ?? []) {
      if (!this.storedSet.has(n)) continue // 被 only 拿掉的
      const kind = this.nounKind.get(n), at = kind ? insts[kind]?.v : vals
      if (!at) continue
      const es = m.effects.get(key).get(n)
      let v = UNK
      if (es) { v = es[0].f(c) ?? null; for (const e of es.slice(1)) if (!same(e.f(c) ?? null, v)) v = UNK }
      if (this.counterCap.has(n) && typeof v === 'number') v = Math.min(v, this.counterCap.get(n))
      if (typeof v === 'number' && (v > (this.cfg.max?.[n] ?? Infinity) || v < (this.cfg.min?.[n] ?? -Infinity))) { big = true; full.push(n) }
      at[n] = v
      const t = this.nounType(n)
      if (t.type === 'list') { if (isUnk(v)) { blur = true; full.push(n) } else if (v !== null) { at[n] = this.normList(v, t); if (v.length > this.sizeOf(n)) { big = true; full.push(n) } } }
    }
    let exists = false
    if (made && insts[made]) {
      const i = insts[made]
      if (made[0] === 'N') {
        const n = made.slice(2)
        i.id = has(params, n) ? params[n] : has(choices, n) ? choices[n] : UNK
        exists = isUnk(i.id) || i.id === null || (data.subs[made] ?? []).some(x => same(x.id, i.id)) // 那一個已經有了
        if (!exists && (data.subs[made] ?? []).length >= this.limit(made)) { big = true; full.push(`主體 ${made}`) }
      } else if (i.id === 0) { big = true; full.push(`主體 ${made}`) }
    }
    // §5.1：超出範圍的先算，不再看合不合型別
    if (big) return [{ to: null, over: true, def: true, full }]
    if (exists) return [{ to: this.TOP, def: false }]
    let lc = data.lc
    if (o.events?.length) {
      lc = { ...lc }
      for (const e of o.events) { const k = this.kindOfLc(e.lifecycleId), at = k ? insts[k]?.s : lc; if (at) at[e.lifecycleId] = isUnk(at[e.lifecycleId]) ? UNK : this.next(e.lifecycleId, at[e.lifecycleId], e.event) }
    }
    let hist = data.picked
    const add = picked.filter(v => typeof v === 'string' ? this.tracked.has(v) : true).filter(v => !hist.some(h => same(h, v)))
    if (add.length) hist = [...hist, ...add].sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
    // 新主體裡 effect 沒寫、也沒寫 initial 的 fixed、free：任何一個值都可能（文字沒寫清楚，見回報）
    let variants = [insts]
    if (made && insts[made]) {
      const open = this.openNew(o, made)
      if (open.length) variants = this.fill(open, data.dates, vals, false).map(v => ({ ...insts, [made]: { ...insts[made], v: { ...insts[made].v, ...v } } }))
    }
    const out = []
    for (const is of variants) {
      let subs = data.subs
      for (const k of Object.keys(is)) subs = this.putInst(subs, is[k], k)
      const ok = this.valid({ vals, subs }), ids = Object.fromEntries(Object.entries(is).map(([k, i]) => [k, i.id]))
      if (ok === 'bad') { out.push({ to: this.TOP, def: false, ids }); continue } // 不合型別：不知道會變成什麼，只算可能做得到
      out.push({ to: this.mk(data, { vals, lc, subs, picked: hist }), def: ok === 'ok', blur, full, ids })
      if (ok === 'unk') out.push({ to: this.TOP, def: false, ids })
    }
    return out
  }
  // 一種主體現在有的每一個；known = 不把還沒決定是誰的算進來
  existing(data, kid) {
    const q = this.kinds.get(kid), now = (data.subs[kid] ?? []).filter(Boolean)
    if (q.type === 'L' || q.made || now.length >= this.limit(kid) || this.cfg.replay) return now
    return [...now, ...this.idValues(kid, data).filter(v => !now.some(i => same(i.id, v))).flatMap(v => this.born(kid, v, data.dates, data.vals).map(i => ({ ...i, lazy: true })))]
  }
  idValues(kid, data) { // 用名詞指出來的主體，那個名詞可以是哪些值（ref 照它指到的識別欄位的型別）
    const n = kid.slice(2), t = this.nounType(n), b = this.base(t)
    if (this.nameN(n)) return this.pool(data, this.groupN(n))
    return b.type === 'integer' ? this.intCands(n, b).values : b.type === 'enum' ? b.values : b.type === 'boolean' ? [false, true] : []
  }
  resolve(data, kid, v) { // 參數的值指到哪一個主體；沒有就是空的，不能呼叫
    const q = this.kinds.get(kid), blank = id => ({ id, v: Object.fromEntries(q.nouns.map(k => [k, id === OTHER && has(this.nouns.get(k), 'initial') ? this.initialOf(k, data.dates) : UNK])), s: id === OTHER ? this.initStates(q) : Object.fromEntries(q.lcs.map(k => [k, UNK])), lazy: true })
    const now = data.subs[kid] ?? [], hit = now.find(i => i && same(i.id, v))
    if (hit) return [hit]
    if (v === null) return []
    if (isUnk(v)) return [blank(v)]
    if (q.made || this.cfg.replay || now.length >= this.limit(kid)) return []
    return v === OTHER ? [blank(OTHER)] : this.born(kid, v, data.dates, data.vals).map(i => ({ ...i, lazy: true }))
  }
  // 每一種呼叫：參數，加上碰到哪幾個主體。values(p, 候選) 可以換掉參數要試的值
  * eachCall(data, m, values = (p, c) => c.values) {
    const rest = m.touch.filter(k => k !== m.made), free = rest.filter(k => m.idBy[k]?.param === undefined)
    const lists = free.map(k => this.existing(data, k))
    if (m.made?.[0] === 'L') { // 新的那一個用哪一個編號
      const slots = (data.subs[m.made] ?? []).map((i, j) => i ? 0 : j + 1).filter(Boolean)
      lists.push((slots.length ? slots : [0]).map(id => this.fresh(m.made, id, data.dates))); free.push(m.made)
    }
    const ident = new Map(rest.filter(k => m.idBy[k]?.param !== undefined).map(k => [m.idBy[k].param, k]))
    const order = [...m.params].sort((a, b) => (ident.has(b) ? 1 : 0) - (ident.has(a) ? 1 : 0))
    const self = this
    const go = function * (i, params, who) {
      if (i === order.length) {
        let w = who
        if (m.made?.[0] === 'N') w = { ...who, [m.made]: self.fresh(m.made, params[m.made.slice(2)] ?? null, data.dates) }
        yield { params: Object.fromEntries(m.params.map(p => [p, params[p]])), who: w }
        return
      }
      const p = order[i], k = ident.get(p)
      for (const v of values(p, self.cands(p, data, self.look(data, who)))) {
        if (!k) { yield * go(i + 1, { ...params, [p]: v }, who); continue }
        for (const inst of self.resolve(data, k, v)) yield * go(i + 1, { ...params, [p]: v }, { ...who, [k]: inst })
      }
    }
    for (const c of product(lists)) yield * go(0, {}, Object.fromEntries(free.map((k, i) => [k, c[i]])))
  }
  idsOf(who) { return Object.fromEntries(Object.entries(who).map(([k, i]) => [k, i.isNew ? null : i.id])) }
  // 在這個資料狀態下，每一種呼叫和它的每一種結果
  calls(data) {
    if (data.top) return [] // 之後不管做什麼都還是不知道：圖裡只留一條「可能」的自己到自己
    if (data.calls) return data.calls
    const out = []
    for (const m of this.opm.values()) for (const { params, who } of this.eachCall(data, m)) {
      const ev = this.evalCall(data, m, params, who)
      const lazy = Object.entries(who).filter(([, i]) => i.lazy)
      const call = { op: m.key, params, who: this.idsOf(who), lazy: lazy.length > 0, ...ev, over: false, full: new Set(), ends: [] }
      const born = lazy.map(([k, i]) => ({ kid: k, id: i.id, v: i.v })) // 到這裡才決定是誰的主體：反例要寫它一開始的值
      const end = (outcome, choices, fresh, f, def) => call.ends.push({ outcome, choices, fresh, to: f.to, def: def && m.sure, who: f.ids ? { ...call.who, ...f.ids } : call.who, born })
      for (const [k, def] of ev.res) {
        if (k === null) { end(null, {}, [], { to: this.TOP }, false); continue }
        const ps = this.picks(data, m, k, params, who)
        if (ps.none === 'more') { call.over = true; continue } // 還有新的編號可以挑，只是沒有試：和超出筆數一樣，不能說它做不到
        if (ps.none) { end(null, {}, [], { to: this.TOP }, false); continue }
        for (const p of ps.list) for (const f of this.finish(data, m, k, params, p.choices, this.pickedOf(m, k, p.choices), who)) {
          if (f.over || f.blur) { call.over = true; for (const x of f.full) call.full.add(x) }
          if (f.to) end(k, p.choices, p.fresh, f, def && p.def && f.def)
        }
      }
      out.push(call)
    }
    return data.calls = out
  }
  // 要記進「以前挑過的」：名字不管是不是 fresh 都記；其他型別只記 fresh 的
  pickedOf(m, k, choices) {
    return (m.out.get(k).choices ?? []).filter(c => (c.fresh || this.nameN(c.noun)) && choices[c.noun] !== null && !isUnk(choices[c.noun]))
      .map(c => this.nameN(c.noun) ? choices[c.noun] : { g: this.groupN(c.noun).id, v: choices[c.noun] })
  }

  // ── 有保證的事（§3）──
  // 每一條 mustRun 在這個資料狀態下的每一件事：st 2 = 確定做得到、1 = 可能；沒列出來的是確定做不到。
  // 寫了 outcome 的那種，st 是「有沒有一種呼叫，選到的結果正是它」。
  // rest = 沒有試到的值（數字沒有試完，或從來沒出現過的名字 OTHER）。名字有無限多個，每一個值各是一件事，
  // 準備的名字輪流用過一圈時看不出「還有別的名字一直做得到」，所以另外放一個永遠不會被用到的 OTHER。
  // rest 的事只用來擋掉「確定」的反例，不用來說「成立」。
  stOf(u, ev) {
    if (u.outcome === null) return ev.effAll ? 2 : ev.effAny ? 1 : 0
    return ev.sel.length === 1 && ev.sel[0] === u.outcome ? 2 : ev.sel.includes(u.outcome) || ev.sel.includes(null) ? 1 : 0
  }
  valsOf(u, params, who) { return u.each.map(e => e.p !== undefined ? params[e.p] : who[e.k] ?? null) }
  things(data) {
    if (data.things) return data.things
    const calls = this.calls(data)
    return data.things = this.must.map(u => {
      const m = this.opm.get(u.op), map = new Map()
      map.blur = data.top
      if (data.top) return map // 什麼都不知道：每一件事都可能做得到
      // succ：有沒有一組參數選得到成功（2 確定有、1 可能、0 沒有），決定哪些呼叫算「做了」（§3.2）
      const put = (vals, st, over, rest, succ) => {
        if (!st) return
        const key = JSON.stringify(vals), t = map.get(key)
        if (!t) map.set(key, { key, vals, st, over, rest, succ }); else { t.st = Math.max(t.st, st); t.over ||= over; t.succ = Math.max(t.succ, succ) }
      }
      const succOf = ev => ev.succAll ? 2 : ev.succAny ? 1 : 0
      for (const c of calls) {
        if (c.op !== u.op) continue
        // 還沒決定是誰的主體（lazy）：也許沒有這一個，它的保證只拿來擋「確定」
        const vals = this.valsOf(u, c.params, c.who), unk = vals.some(isUnk), rest = unk || c.lazy, st = this.stOf(u, c)
        if (unk) map.blur = true
        put(vals, rest ? Math.min(st, 1) : st, c.over && st > 0, rest, rest ? Math.min(1, succOf(c)) : succOf(c))
      }
      const isEach = p => u.each.some(e => e.p === p)
      const text = p => this.nameN(p) && this.nounType(p).type !== 'ref'
      const lim = m.params.map(p => ({ p, limited: this.cands(p, data).limited }))
      const more = (p, c) => isEach(p) ? [...c.values, ...(text(p) ? [OTHER] : []), ...(c.limited ? [UNK] : [])] : c.values
      const run = (values, onlyRest, cap) => {
        for (const { params, who } of this.eachCall(data, m, values)) {
          const vals = this.valsOf(u, params, this.idsOf(who)), rest = vals.some(v => v === OTHER || isUnk(v)) || Object.values(who).some(i => i.lazy)
          if (onlyRest && !vals.some(v => v === OTHER || isUnk(v))) continue
          const ev = this.evalCall(data, m, params, who)
          put(vals, Math.min(cap, this.stOf(u, ev)), false, rest, Math.min(cap, succOf(ev)))
        }
      }
      if (lim.some(i => isEach(i.p) && (text(i.p) || i.limited))) run(more, true, 2)
      // 「做不到」要真的做不到：沒有試完的參數當成不知道再判斷一次
      if (lim.some(i => !isEach(i.p) && i.limited)) run((p, c) => isEach(p) ? more(p, c) : c.limited ? [UNK] : c.values, false, 1)
      return map
    })
  }

  // ── 節點 = 資料 + 期限計時。計時是 [lo, hi]：hi 是最多可能已經等了多久（擋住「確定」的時間），
  // lo 是最少（擋住「可能」的時間；-1 = 不擋）。沒有「不知道」、沒有超出 N 筆時兩個相同。──
  // half = 剛走了半格。prev 是走之前的計時（還沒加）。中間那一點做得到，表示整段開區間都做得到，
  // 所以就算前一個格子上做不到，也已經等了半格；走到中間做不到、下一格又做得到的，從 0 開始。
  arrive(data, prev, touch, half = false, mid = false) {
    const timers = []
    if (!data.top) this.must.forEach((u, i) => {
      if (u.within === null) return
      for (const t of this.things(data)[i].values()) {
        let p = prev?.get(`${i} ${t.key}`)
        if (touch?.fresh?.length && t.vals.some((v, j) => u.named[j] && touch.fresh.includes(v) && !this.tracked.has(v))) {
          // 新挑的名字是「沒用過的」，等的時間和 OTHER 一樣
          const q = prev?.get(`${i} ${JSON.stringify(t.vals.map((v, j) => u.named[j] && touch.fresh.includes(v) ? OTHER : v))}`)
          p = q && [-1, q[1]]
        }
        let [lo, hi] = p ?? [0, 0]
        if (half && mid) { lo = Math.max(lo, 0) + 1; hi++ } else if (half && p) { lo = lo < 0 ? -1 : lo + 1; hi++ }
        const d = p && touch ? touch.did(i, t.key) : 0
        if (d === 2) lo = hi = 0; else if (d === 1) lo = Math.min(lo, 0)
        if (t.st === 2) lo = Math.max(lo, 0); else lo = -1
        if (t.over) lo = Math.min(lo, 0) // 「可能做了」（§5.1）
        if (t.rest || u.loose) lo = -1 // 沒列主體的保證不能拿來說「成立」（§3.1）
        timers.push([`${i} ${t.key}`, lo, Math.min(hi, u.within)])
      }
      if (this.things(data)[i].blur) { // 不知道有哪幾件事：可能有一件從頭等到現在
        let hi = Math.max(0, ...[...(prev ?? [])].filter(([k]) => k.startsWith(`${i} `)).map(([, v]) => v[1]))
        if (half) hi++
        timers.push([`${i} ?`, -1, Math.min(hi, u.within)])
      }
    })
    return { data, timers, mid }
  }
  timerMap(node) { return new Map(node.timers.map(([k, lo, hi]) => [k, [lo, hi]])) }
  // 這次呼叫算不算做了第 i 條的那一件事（§3.2）：2 確定、1 可能、0 沒有。
  // 這個時刻有任何一組參數選得到成功時，只有選到成功的才算；都選不到時，選到有改東西的失敗就算。
  doneBy(i, call, data) {
    const u = this.must[i]
    if (call.succAll) return 2
    if (!call.effAny) return 0
    const mp = this.things(data)[i], vals = this.valsOf(u, call.params, call.who), t = mp.get(JSON.stringify(vals))
    const succ = vals.some(isUnk) ? 1 : t ? t.succ : mp.blur ? 1 : 0
    if (call.effAll && succ === 0) return 2
    return call.succAny || succ < 2 ? 1 : 0
  }
  didBy(call, end, data) { // 這次呼叫（在 data 這個時刻）做了哪一件事：2 確定、1 可能、0 沒有
    return (i, key) => {
      const u = this.must[i]
      if (u.op !== call.op) return 0
      const vals = this.valsOf(u, call.params, call.who)
      if (vals.some(isUnk)) return 1
      if (JSON.stringify(vals) !== key) return 0
      if (u.outcome !== null) return end.outcome === u.outcome ? 2 : end.outcome === null ? 1 : 0 // 保證成功：那個結果真的發生才算
      return this.doneBy(i, call, data)
    }
  }
  // 時間往前半格；null = 期限擋住。只有在格子上才可能等滿（期限是整數格，中間那一點差半格）。
  tickOne(node) {
    const { data } = node
    let def = true
    const prev = new Map()
    for (const [k, lo, hi] of node.timers) {
      const w = this.must[Number(k.slice(0, k.indexOf(' ')))].within
      if (lo >= w) return null
      if (hi >= w) def = false // 可能到期的保證擋著，往前走只算可能（§1.5）
      prev.set(k, [lo, hi])
    }
    return { ...this.arrive(this.shift(data, 1), prev, null, true, !node.mid), def }
  }
  eventMoves(data) { // 環境事件發生在任何一個存在的主體上
    const out = []
    if (data.top) return out
    for (const e of this.envEvents) {
      // 條件讀到別種主體的資料時，每一種配對都可能；兩種以上沒有參數可以指出來，只算可能做得到（§1.3）
      const kid = this.kindOfLc(e.lc), ks = new Set(kid ? [kid] : [])
      for (const x of e.exprs) this.visit(x, {}, y => { for (const n of [y.noun, y.op ? y.list : undefined]) if (this.nounKind.has(n)) ks.add(this.nounKind.get(n)) })
      const all = [...ks]
      for (const c of product(all.map(k => this.existing(data, k)))) {
        const who = Object.fromEntries(all.map((k, j) => [k, c[j]])), i = kid ? who[kid] : null
        const s = i ? i.s[e.lc] : data.lc[e.lc]
        const nx = this.next(e.lc, s, e.event)
        if (nx === undefined) continue
        let def = all.length <= 1, ok = true
        for (const f of e.conds) { const v = f(this.ctx(data, null, null, null, who)); if (v === false) { ok = false; break } if (v !== true) def = false }
        if (!ok) continue
        const to = this.mk(data, i ? { subs: this.putInst(data.subs, { ...i, s: { ...i.s, [e.lc]: nx } }, kid) } : { lc: { ...data.lc, [e.lc]: nx } })
        out.push({ step: { kind: 'event', lifecycleId: e.lc, event: e.event, ...(i ? { subject: i.id } : {}) }, kid, to, def, born: Object.entries(who).filter(([, x]) => x.lazy).map(([k, x]) => ({ kid: k, id: x.id, v: x.v })) })
      }
    }
    return out
  }
  // 外面改了之後別的值不合型別（例如識別值），也是不知道會變成什麼
  setNoun(data, noun, value, i = null) {
    const kid = this.nounKind.get(noun)
    const x = kid ? { subs: this.putInst(data.subs, { ...i, v: { ...i.v, [noun]: value } }, kid) } : { vals: { ...data.vals, [noun]: value } }
    return this.valid({ vals: data.vals, subs: data.subs, ...x }) === 'bad' ? this.TOP : this.mk(data, x)
  }
  changeMoves(data) { // 屬於主體的，每一個各自變
    const out = []
    if (data.top) return out
    for (const k of this.stored) {
      if (this.nouns.get(k).outside !== 'free') continue
      const kid = this.nounKind.get(k)
      for (const i of kid ? (data.subs[kid] ?? []).filter(Boolean) : [null]) {
        const old = i ? i.v[k] : data.vals[k]
        for (const v of this.cands(k, data, this.look(data, i ? { [kid]: i } : null)).values) if (!same(v, old)) {
          const to = this.setNoun(data, k, v, i)
          out.push({ step: { kind: 'change', noun: k, value: v, ...(i ? { subject: i.id } : {}) }, kid, to, def: to !== this.TOP, born: [] })
        }
      }
    }
    return out
  }
  // 步驟裡的數字有沒有試完（起點以外）
  get stepLimited() {
    if (this._sl !== undefined) return this._sl
    const lim = k => { const t = this.base(this.nounType(k)); return (t.type === 'duration' && !!this.cfg.numbers?.[k]) || t.type === 'instant' || (t.type === 'integer' && !this.nameN(k) && this.intCands(k, t).limited) }
    let r = false
    for (const m of this.opm.values()) {
      if (m.params.some(lim)) r = true
      for (const o of m.outcomes) if ((o.choices ?? []).some(c => lim(c.noun))) r = true
    }
    for (const k of this.stored) if (this.nouns.get(k).outside === 'free' && lim(k)) r = true
    return this._sl = r
  }
}

function eq(a, b) {
  if (a === null || b === null || a === undefined || b === undefined || isUnk(a) || isUnk(b)) return UNK
  if (typeof a === 'object' || typeof b === 'object') { const x = JSON.stringify(a), y = JSON.stringify(b); return x.includes('"unknown"') || y.includes('"unknown"') ? UNK : x === y }
  if (typeof a === 'string' && typeof b === 'number') { const n = decInt(a); return n !== null && n === b }
  if (typeof b === 'string' && typeof a === 'number') { const n = decInt(b); return n !== null && n === a }
  return a === b
}

// ───────────────────────────── Graph ─────────────────────────────

class Graph {
  constructor(model, maxStates, startData) {
    this.m = model
    this.nodes = []; this.byKey = new Map()
    // 哪些操作的細節會影響主張或公平性：happens 提到的、mustRun 的。其他操作的邊只看走到哪裡，同樣的只留一條（不影響結論）
    this.detail = new Map()
    const need = (op, n) => { if (!this.detail.has(op)) this.detail.set(op, new Set()); if (n) this.detail.get(op).add(n) }
    for (const c of model.claims.values()) for (const k of ['when', 'assert', 'after', 'until', 'never']) if (c[k]) {
      model.visit(c[k], {}, y => { if (y.happens) { need(y.happens.operationId); for (const n of Object.keys(y.happens.with ?? {})) need(y.happens.operationId, n) } })
    }
    for (const u of model.must) { need(u.op); for (const e of u.each) if (e.p !== undefined) need(u.op, e.p) }
    this.starts = startData.map(d => this.node(model.arrive(d, null, null)))
    let i = 0
    for (; i < this.nodes.length && this.nodes.length <= maxStates && performance.now() < (globalThis.DEADLINE ?? Infinity); i++) this.expand(this.nodes[i])
    this.complete = i === this.nodes.length
  }
  node(n) {
    const key = `${n.data.id}${n.mid && !n.data.top ? 'm' : ''}${n.timers.length ? `|${JSON.stringify(n.timers)}` : ''}`
    let x = this.byKey.get(key)
    if (!x) { x = { id: this.nodes.length, data: n.data, timers: n.timers, mid: n.mid && !n.data.top, edges: null, cut: false, full: new Set() }; this.byKey.set(key, x); this.nodes.push(x) }
    return x
  }
  sig(call, end) {
    const d = this.detail.get(call.op)
    if (!d) return ''
    const v = [...d].map(n => has(call.params, n) ? call.params[n] : has(end.choices, n) ? end.choices[n] : 0)
    return JSON.stringify([call.op, end.outcome, v, call.sel, end.who, call.lazy])
  }
  expand(n) {
    const { m } = this
    const edges = [], seen = new Set()
    const put = (to, def, step, call, end, sig, born = [], kid = null) => {
      const k = `${to.id}|${def ? 1 : 0}|${sig}|${m.must.length && end?.fresh.length ? JSON.stringify(end.fresh) : ''}`
      if (seen.has(k)) return
      seen.add(k)
      edges.push({ from: n, to, def, step, call, end, sig, born, kid, act: call ? { op: call.op, params: call.params, choices: end.choices, outcome: end.outcome, who: end.who } : null })
    }
    const prev = m.timerMap(n)
    if (!m.timed) put(n, !n.data.top, { kind: 'idle' }, null, null, '')
    else if (n.data.top) put(n, false, { kind: 'time' }, null, null, 'time')
    else { const t = m.tickOne(n); if (t) put(this.node(t), t.def, { kind: 'time' }, null, null, 'time') }
    if (n.mid || n.data.top) { n.edges = edges; return } // 事情只發生在格子上
    for (const c of m.calls(n.data)) {
      if (c.over) n.cut = true
      for (const x of c.full) n.full.add(x)
      for (const e of c.ends) {
        put(this.node(m.arrive(e.to, prev, { did: m.didBy(c, e, n.data), fresh: e.fresh })), e.def, null, c, e, this.sig(c, e), e.born)
      }
    }
    const still = { did: () => 0, fresh: [] }
    for (const x of [...m.eventMoves(n.data), ...m.changeMoves(n.data)]) put(this.node(m.arrive(x.to, prev, still)), x.def, x.step, null, null, '', x.born, x.kid)
    n.edges = edges
  }
}

// ───────────────────────────── 判斷 ─────────────────────────────

class Judge {
  constructor(graph, claim, forVals) {
    this.g = graph; this.m = graph.m; this.claim = claim; this.f = forVals
    this.memo = new Map()
    this.ids = this.m.aboutIds(claim, forVals)
    this.others = this.m.othersMatter(claim)
  }
  // 主張的一個條件在一個時刻的值。act = 剛做的事
  // none = 明確當成剛做的事是「沒有」（absence 判斷當下的 never）
  val(name, node, e, none = false) {
    const x = this.claim[name]
    if (!x) return UNK
    let c = this.memo.get(name)
    if (!c) {
      let hap = false
      this.m.visit(x, {}, y => { if (y.happens) hap = true })
      c = { hap, fn: this.m.fn(x), map: new Map() }
      this.memo.set(name, c)
    }
    const who = this.m.claimed(node.data, this.ids)
    // 主張說的主體還沒建立：不判斷（§2）
    if (who === null && name !== 'assume') return name === 'assert' && this.claim.kind !== 'reachability'
    const lost = node.data.top && !none // 不知道會變成什麼之後，剛做的事也不知道
    const k = c.hap && lost ? 'lost' : c.hap && e?.call ? `${node.data.id}|${e.sig}` : node.data.id
    let v = c.map.get(k)
    if (v === undefined) {
      v = c.fn(this.m.ctx(node.data, null, lost ? UNK : e?.act ?? null, this.f, who ?? {}, this.ids))
      if (v !== true && v !== false) v = UNK
      c.map.set(k, v)
    }
    return v
  }
  startsOK() { // [節點, 確不確定]
    const out = []
    for (const s of this.g.starts) {
      const v = this.claim.assume ? this.val('assume', s, null) : true
      if (v !== false) out.push([s, v === true])
    }
    return out
  }
  // 廣度優先；defOnly 只走確定的邊。回傳 { order, parent, expandedAll }
  reach(starts, defOnly, edgeOk = () => true) {
    const parent = new Map(), order = []
    for (const s of starts) if (!parent.has(s)) { parent.set(s, null); order.push(s) }
    let all = true
    for (let i = 0; i < order.length; i++) {
      const n = order[i]
      if (!n.edges) { all = false; continue }
      for (const e of n.edges) if ((!defOnly || e.def) && !parent.has(e.to) && edgeOk(e)) { parent.set(e.to, e); order.push(e.to) }
    }
    return { parent, order, all }
  }
  path(parent, n) { const es = []; for (let e = parent.get(n); e; e = parent.get(e.from)) es.push(e); return es.reverse() }

  run() {
    const st = this.startsOK()
    if (!st.length) return { skipped: true }
    this.defStarts = st.filter(x => x[1]).map(x => x[0]); this.allStarts = st.map(x => x[0])
    return this[this.claim.kind]()
  }

  invariant() {
    const d = this.reach(this.defStarts, true)
    for (const s of this.defStarts) if (this.val('assert', s, null) === false) return { verdict: 'fails', reason: '起點就不成立', edges: [], start: s, touched: true }
    for (const n of d.order) for (const e of n.edges ?? []) if (e.def && this.val('assert', e.to, e) === false) {
      const p = this.path(d.parent, n)
      return { verdict: 'fails', reason: '走得到不成立的時刻', edges: [...p, e], start: p[0]?.from ?? n, touched: true }
    }
    const a = this.reach(this.allStarts, false)
    let bad = this.allStarts.some(s => this.val('assert', s, null) !== true) ? '起點的 assert 不確定' : null
    for (const n of a.order) { if (bad) break; for (const e of n.edges ?? []) if (this.val('assert', e.to, e) !== true) { bad = 'assert 有不知道的時刻，或只靠推不出來的一步不成立'; break } }
    return this.close(bad, a.all, true, () => this.threshold('assert', a.order))
  }
  close(bad, all, touched, thr) {
    if (bad) return { verdict: 'unfinished', reason: bad, touched }
    if (!all) return { verdict: 'unfinished', reason: '用完預算', touched: true, budget: true }
    return { verdict: 'holds', reason: '範圍全部看完，沒有反例', touched, thr: thr() }
  }

  // §5.1「碰得到門檻才算數」：拿清單的 count、sum 去比的式子，要有一個走過的時刻兩邊剛好相等，而且那份清單還放得下
  // 一次操作最多會加的筆數。reachability 以外的主張都看。
  // 「少放一個主體時兩邊就剛好相等過」是選範圍的做法，不在這裡判斷：這裡照 range 給的主體個數、數字上限算。
  // 沒有的話，而且那份清單因為筆數被擋下來過 → 沒有查完。一個式子用到好幾份清單時，每一份各自看；式子在量詞裡時，外面的每一筆都看。
  threshold(name, nodes) {
    const { m } = this, found = []
    const lists = (x, d = 0) => { // 這個式子直接用到哪些清單的 count、sum
      if (d > 50 || x === null || typeof x !== 'object') return []
      if (x.op === 'count' || x.op === 'sum') return [x.list]
      if (['add', 'sub'].includes(x.op)) return x.args.flatMap(y => lists(y, d + 1))
      if (x.op === 'if') return [x.then, x.else ?? null].flatMap(y => lists(y, d + 1))
      if (x.formula !== undefined) return lists(m.forms.get(x.formula), d + 1)
      const f = x.noun !== undefined ? m.nouns.get(x.noun)?.definedBy?.formula : undefined
      return f !== undefined ? lists(m.forms.get(f), d + 1) : []
    }
    const walk = (x, qs, d = 0) => {
      if (Array.isArray(x)) return x.forEach(y => walk(y, qs, d))
      if (d > 50 || x === null || typeof x !== 'object' || x.literal) return
      if (['eq', 'neq', 'lt', 'lte', 'gt', 'gte'].includes(x.op)) {
        const ls = uniq(x.args.flatMap(y => lists(y)))
        if (ls.length) found.push({ a: m.fn(x.args[0]), b: m.fn(x.args[1]), qs, lists: ls })
      }
      const inner = x.op && x.list !== undefined ? [...qs, { list: m.readNoun(x.list), as: x.as }] : qs
      if (x.op) for (const k of ['args', 'where', 'holds', 'of', 'condition', 'then', 'else']) walk(x[k] ?? null, ['where', 'holds', 'of'].includes(k) ? inner : qs, d + 1)
      if (x.formula !== undefined) walk(m.forms.get(x.formula), qs, d + 1)
      if (x.predicate !== undefined) walk(m.preds.get(x.predicate), qs, d + 1)
      const def = x.noun !== undefined ? m.nouns.get(x.noun)?.definedBy : null
      if (def) walk(def.formula !== undefined ? m.forms.get(def.formula) : m.preds.get(def.predicate) ?? null, qs, d + 1)
    }
    walk(this.claim[name], [])
    if (!found.length) return []
    const full = new Set(nodes.flatMap(n => [...n.full]))
    const miss = found.flatMap((c, i) => c.lists.map(l => ({ ...c, l, id: `${i} ${l}`, stopped: full.has(l), met: false, why: `${l} 最多 ${m.sizeOf(l)} 筆，沒有一個時刻比的兩邊剛好相等、又還放得下一次操作會加的 ${m.maxAdd(l)} 筆` })))
    const seen = new Set()
    for (const n of nodes) {
      if (seen.has(n.data)) continue
      seen.add(n.data)
      const who = m.claimed(n.data, this.ids)
      if (who === null) continue
      const ctx = m.ctx(n.data, null, null, this.f, who, this.ids)
      const room = c => { const v = m.readNoun(c.l)(ctx); return Array.isArray(v) && v.length + m.maxAdd(c.l) <= m.sizeOf(c.l) }
      const go = (c, i) => {
        if (c.met) return
        if (i === c.qs.length) { if (eq(c.a(ctx), c.b(ctx)) === true) c.met = true; return }
        const rows = c.qs[i].list(ctx)
        if (Array.isArray(rows)) for (const r of rows) { ctx.al[c.qs[i].as] = r; go(c, i + 1) }
      }
      for (const c of miss) if (!c.met && room(c)) go(c, 0)
    }
    return miss.map(c => ({ id: c.id, met: c.met, stopped: c.stopped, why: `碰不到門檻：${c.why}` }))
  }

  reachability() {
    const d = this.reach(this.defStarts, true)
    for (const s of this.defStarts) if (this.val('assert', s, null) === true) return { verdict: 'holds', reason: '起點就成立', edges: [], start: s, touched: true }
    for (const n of d.order) for (const e of n.edges ?? []) if (e.def && this.val('assert', e.to, e) === true) {
      const p = this.path(d.parent, n)
      return { verdict: 'holds', reason: '走得到', edges: [...p, e], start: p[0]?.from ?? n, touched: true }
    }
    const a = this.reach(this.allStarts, false)
    let bad = null
    if (this.allStarts.some(s => this.val('assert', s, null) !== false)) bad = '只靠推不出來的部分才走得到'
    for (const n of a.order) { if (bad) break; for (const e of n.edges ?? []) if (this.val('assert', e.to, e) !== false) { bad = '只靠推不出來的一步才走得到'; break } }
    if (bad) return { verdict: 'unfinished', reason: bad, touched: true }
    if (!a.all) return { verdict: 'unfinished', reason: '用完預算', touched: true, budget: true }
    const lim = this.limited(a.order, true)
    if (lim) return { verdict: 'unfinished', reason: `範圍裡走不到，但有限定：${lim}`, touched: true }
    return { verdict: 'fails', reason: '全部看完也走不到', edges: [], start: this.allStarts[0], touched: true }
  }
  limited(nodes, withStart) {
    if (this.m.inc !== null && this.m.reads(this.m.inc, ['when', 'assert', 'assume'].filter(k => this.claim[k]).map(k => this.claim[k]))) return '時間'
    if (this.others) return '每一種主體最多幾個'
    if (nodes.some(n => [...n.full].some(x => !x.startsWith('主體 ')))) return '清單筆數或數字上限'
    if (this.m.stepLimited) return '數字的候選值'
    if (this.m.flags.nameOrder) return '名字拿來比先後'
    if (withStart && this.m.startLimited) return '起點沒有試完'
    return null
  }

  recoverability() {
    // 從 n 用確定的步驟到得了 assert 確定成立的節點
    const a = this.reach(this.allStarts, false)
    const good = this.backward(a.order, e => e.def, e => this.val('assert', e.to, e) === true)
    let bad = null, touched = false
    const test = (node, e) => {
      const w = this.val('when', node, e)
      if (w === false) return
      touched = true
      if (this.val('assert', node, e) === true || good.has(node)) return
      bad ??= w === true ? '試過的走法到不了 assert' : 'when 不知道成不成立'
    }
    for (const s of this.allStarts) test(s, null)
    for (const n of a.order) for (const e of n.edges ?? []) test(e.to, e)
    if (!bad) return this.close(null, a.all, touched, () => this.threshold('assert', a.order))
    // 確定的反例
    const d = this.reach(this.defStarts, true)
    const maybe = this.backward(a.order, () => true, e => this.val('assert', e.to, e) !== false)
    const dead = new Map()
    const stuck = node => { // 從這裡用可能的步驟全部看完也到不了，沒有限定
      if (maybe.has(node)) return false
      if (!dead.has(node)) { const r = this.reach([node], false); dead.set(node, r.all && !this.limited(r.order, false)) }
      return dead.get(node)
    }
    const hit = (node, e) => this.val('when', node, e) === true && this.val('assert', node, e) === false && stuck(node)
    const reason = '走得到、when 成立，之後怎麼走都到不了 assert'
    for (const s of this.defStarts) if (hit(s, null)) return { verdict: 'fails', reason, edges: [], start: s, touched: true }
    for (const n of d.order) for (const e of n.edges ?? []) if (e.def && hit(e.to, e)) {
      const p = this.path(d.parent, n)
      return { verdict: 'fails', reason, edges: [...p, e], start: p[0]?.from ?? n, touched: true }
    }
    return { verdict: 'unfinished', reason: bad, touched, budget: !a.all }
  }
  // 從哪些節點可以沿著 edgeOk 的邊，走到一條 goal 的邊（goal 的邊也要 edgeOk）
  backward(nodes, edgeOk, goal) {
    const rev = new Map(), set = new Set(), q = []
    for (const n of nodes) for (const e of n.edges ?? []) {
      if (!edgeOk(e)) continue
      if (goal(e)) { if (!set.has(n)) { set.add(n); q.push(n) } } else { if (!rev.has(e.to)) rev.set(e.to, []); rev.get(e.to).push(n) }
    }
    while (q.length) for (const p of rev.get(q.pop()) ?? []) if (!set.has(p)) { set.add(p); q.push(p) }
    return set
  }

  absence() {
    // 監看的狀態：有沒有一個還有效的 after。strict = 只算確定的
    const scan = strict => {
      const seen = new Map(), order = []
      let touched = false, all = true
      // 回傳 [之後有沒有效, 違反]
      const at = (active, node, e) => {
        let v = false
        const nev = this.val('never', node, e), unt = this.claim.until ? this.val('until', node, e) : false
        if (active) {
          if (strict ? unt !== false : unt === true) active = false // strict：until 可能成立就不能當成還有效
          else if (strict ? nev === true : nev !== false) v = true
        }
        const aft = this.val('after', node, e)
        if (strict ? aft === true : aft !== false) {
          touched = true; active = true
          const n0 = this.val('never', node, null, true) // 剛做的事當成「沒有」
          if (strict ? n0 === true : n0 !== false) v = true
        }
        return [active, v]
      }
      const push = (node, active, par) => {
        const k = `${node.id}|${active ? 1 : 0}`
        if (seen.has(k)) return
        const s = { node, active, par }
        seen.set(k, s); order.push(s)
      }
      const trace = s => { const es = []; for (; s.par; s = s.par.s) es.push(s.par.e); return { edges: es.reverse(), start: s.node } }
      for (const s of strict ? this.defStarts : this.allStarts) {
        const [a, v] = at(false, s, null)
        if (v) return { v: { edges: [], start: s }, touched, all }
        push(s, a, null)
      }
      for (let i = 0; i < order.length; i++) {
        const s = order[i]
        if (!s.node.edges) { all = false; continue }
        for (const e of s.node.edges) {
          if (strict && !e.def) continue
          const [a, v] = at(s.active, e.to, e)
          if (v) { const t = trace(s); return { v: { edges: [...t.edges, e], start: t.start }, touched, all } }
          push(e.to, a, { s, e })
        }
      }
      return { v: null, touched, all }
    }
    const d = scan(true)
    if (d.v) return { verdict: 'fails', reason: 'after 之後發生了 never', ...d.v, touched: true }
    const a = scan(false)
    let bad = a.v ? '只靠推不出來的一步或不知道的條件才發生' : null
    return this.close(bad, a.all, a.touched, () => this.threshold('never', this.reach(this.allStarts, false).order))
  }

  // ── eventually（§3.4、§5.3）──
  // 反例 = 走到 when 成立、assert 不成立的時刻，之後沿著 assert 一直不成立的邊，走進一個公平的圈。
  //
  // 找公平的圈：把圖限制成「到達的時刻 assert 不成立」的邊，拆成強連通分量（SCC）。無限走法最後會停在一個 SCC 裡，
  // 並且無限多次經過的節點和邊本身也強連通，所以只要看 SCC：
  //  (1) 沒寫 outcome 的 mustRun（弱公平）＝「無限多次：做不到、或做了」。它是『無限多次碰到某個集合』，SCC 越大越容易滿足，
  //      所以只要整個 SCC 碰得到每一個集合，就有一個繞遍它們的圈；碰不到，裡面任何更小的圈也碰不到。
  //  (2) 寫了 outcome 的（強公平）＝「有機會無限多次 → 發生無限多次」。SCC 裡有機會的邊、卻沒有發生的邊時，
  //      公平的走法最後不能再用那些有機會的邊，所以刪掉它們，重新拆 SCC，遞迴下去（Streett 條件的標準做法）。
  //  (3) 有時間的規格：SCC 裡要有時間的邊。每一步至少一格，所以時間真的會一直往前。
  // 名字會重複使用（名字從資料裡消失之後再挑到，代表一個新的名字）：
  //  fresh 挑到 n 的那條邊在圈裡，表示每繞一圈就換一個真的名字，含 n 的每一件真的事只有有限多次機會，之後它就和
  //  OTHER 一樣；OTHER 自己另外檢查。所以確定的反例裡，含 n 的事算滿足。名字由參數給時也一樣（§5.1）：
  //  它有一個時刻不在資料裡，那之後每一圈都可以換成新的，寫了 outcome 的保證就管不到它。
  //  「可能」那一邊更寬：n 在圈裡某個時刻不在資料裡就算滿足（參數也可以每圈換一個新名字），這樣不會誤說成立。
  eventually() {
    const d = this.reach(this.defStarts, true)
    const cex = this.fairSearch(d, true)
    if (cex) return { verdict: 'fails', reason: '有一種公平的走法，when 成立之後 assert 一直不成立', ...cex, touched: true }
    const a = this.reach(this.allStarts, false)
    let touched = this.allStarts.some(s => this.val('when', s, null) !== false)
    for (const n of a.order) { if (touched) break; for (const e of n.edges ?? []) if (this.val('when', e.to, e) !== false) { touched = true; break } }
    const p = this.fairSearch(a, false)
    return this.close(p ? '只靠推不出來的一步、不知道的條件，或不能靠的保證（超出範圍，或沒列主體），才有反例' : null, a.all, touched, () => this.threshold('assert', a.order))
  }
  fairSearch(r, strict) {
    const no = v => strict ? v === false : v !== true
    const yes = v => strict ? v === true : v !== false
    const edgeOk = e => (!strict || e.def) && no(this.val('assert', e.to, e))
    // 從 when 成立、assert 不成立的時刻出發，沿 edgeOk 走得到的節點
    const from = [], how = new Map()
    const add = (n, e) => { if (!how.has(n)) { how.set(n, e); from.push(n) } }
    for (const s of r.order) {
      if (r.parent.get(s) === null && yes(this.val('when', s, null)) && no(this.val('assert', s, null))) add(s, null)
      for (const e of s.edges ?? []) if ((!strict || e.def) && yes(this.val('when', e.to, e)) && no(this.val('assert', e.to, e))) add(e.to, e)
    }
    if (!from.length) return null
    const inner = this.reach(from, strict, edgeOk)
    const loop = this.fairSCC(inner.order, edgeOk, strict)
    if (!loop) return null
    if (!strict) return {}
    // 從離起點最近的 when 時刻走到圈裡
    const target = new Set(loop.nodes)
    let entry = inner.order.find(n => target.has(n))
    const mid = this.path(inner.parent, entry)
    const m0 = mid[0]?.from ?? entry
    if (entry.mid) { const e = loop.edges.find(x => x.from === entry); mid.push(e); entry = e.to } // 圈從格子上開始
    const m = m0
    const last = how.get(m)
    const pre = last ? [...this.path(r.parent, last.from), last] : []
    const start = pre[0]?.from ?? m
    return { edges: [...pre, ...mid], start, loop: this.buildLoop(loop, entry) }
  }
  scc(nodes, edgeOk) { // Tarjan（不用遞迴）。回傳 [{ nodes, edges }]，只留有邊的
    const idx = new Map(), low = new Map(), on = new Set(), stack = [], comp = new Map(), out = []
    const inside = new Set(nodes)
    const adj = n => (n.edges ?? []).filter(e => inside.has(e.to) && edgeOk(e))
    let c = 0
    for (const root of nodes) {
      if (idx.has(root)) continue
      const work = [{ n: root, es: adj(root), i: 0 }]
      idx.set(root, c); low.set(root, c++); stack.push(root); on.add(root)
      while (work.length) {
        const w = work[work.length - 1]
        if (w.i < w.es.length) {
          const t = w.es[w.i++].to
          if (!idx.has(t)) { idx.set(t, c); low.set(t, c++); stack.push(t); on.add(t); work.push({ n: t, es: adj(t), i: 0 }) }
          else if (on.has(t)) low.set(w.n, Math.min(low.get(w.n), idx.get(t)))
        } else {
          work.pop()
          if (work.length) { const p = work[work.length - 1].n; low.set(p, Math.min(low.get(p), low.get(w.n))) }
          if (low.get(w.n) === idx.get(w.n)) {
            const s = { nodes: [], edges: [] }
            let x
            do { x = stack.pop(); on.delete(x); comp.set(x, s); s.nodes.push(x) } while (x !== w.n)
            out.push(s)
          }
        }
      }
    }
    for (const n of nodes) for (const e of adj(n)) if (comp.get(e.to) === comp.get(n)) comp.get(n).edges.push(e)
    return out.filter(s => s.edges.length)
  }
  fairSCC(nodes, edgeOk, strict) {
    const { m } = this
    // 說「成立」時靠試過的那幾件事的保證（§5.3）。多準備的名字會輪流代表不同的真名字，不在資料裡時不能直接用；
    // 可是名字夠多，總可以留一個從頭到尾只代表同一個真名字，它的保證照算：reserved。
    const reserved = new Set([...m.pools.values()].map(p => [...p.spares].reverse().find(v => !Object.values(this.f).includes(v))))
    const work = this.scc(nodes, edgeOk)
    // 節點少的先看，反例比較短
    work.sort((a, b) => a.nodes.length - b.nodes.length)
    while (work.length) {
      const s = work.shift()
      const need = [] // 圈裡一定要經過的：{ node } 或 { edge } 的候選
      if (m.timed) {
        const t = s.edges.filter(e => e.step?.kind === 'time')
        if (!t.length) continue
        need.push({ edges: new Set(t) })
      }
      let ok = true
      const drop = new Set()
      for (let i = 0; i < m.must.length && ok; i++) {
        const u = m.must[i]
        if (u.loose && !strict) continue // 沒列主體的保證不能拿來說「成立」（§3.1）
        const all = new Map()
        for (const n of s.nodes) for (const t of m.things(n.data)[i].values()) if (!all.has(t.key)) all.set(t.key, t)
        const byKey = new Map() // 這條規則的呼叫，按哪一件事分
        for (const e of s.edges) if (e.call?.op === u.op) {
          const vals = m.valsOf(u, e.call.params, e.call.who), k = JSON.stringify(vals)
          if (!all.has(k)) { if (u.outcome === null) continue; all.set(k, { key: k, vals, st: 1, rest: vals.some(isUnk) }) }
          if (!byKey.has(k)) byKey.set(k, [])
          byKey.get(k).push(e)
        }
        for (const t of all.values()) {
          const spare = t.vals.filter((v, j) => u.named[j] && typeof v === 'string' && m.spareNow(v, this.f))
          const at = n => { const mp = m.things(n.data)[i], x = mp.get(t.key); return x ?? (mp.blur ? { st: 1 } : { st: 0 }) }
          const mine = byKey.get(t.key) ?? []
          const picks = spare.length ? s.edges.filter(e => e.end?.fresh.some(v => spare.includes(v))) : []
          if (u.outcome === null) {
            if (strict) {
              const ns = s.nodes.filter(n => at(n).st === 0), es = mine.filter(e => m.doneBy(i, e.call, e.from.data) === 2)
              if (!ns.length && !es.length && !picks.length) { ok = false; break }
              need.push({ nodes: new Set(ns), edges: new Set([...es, ...picks]) })
            } else {
              if (t.rest) continue
              const free = s.nodes.some(n => at(n).st < 2 || at(n).over) || mine.some(e => m.doneBy(i, e.call, e.from.data) > 0) || spare.some(v => !reserved.has(v) && s.nodes.some(n => !m.namesIn(n.data).has(v)))
              if (!free) { ok = false; break }
            }
          } else if (strict) {
            const L = mine.filter(e => e.call.sel.includes(u.outcome) || e.call.sel.includes(null))
            if (!L.length) continue
            const es = mine.filter(e => e.end.outcome === u.outcome)
            // 有一個時刻不在資料裡的名字，每一圈都可以換成新的，不能拿來說這個圈不公平（§5.1）；圈要經過那個時刻
            const gone = spare.length ? s.nodes.filter(n => spare.some(v => !m.namesIn(n.data).has(v))) : []
            if (!es.length && !picks.length && !gone.length) { for (const e of L) drop.add(e); continue }
            need.push({ nodes: new Set(gone), edges: new Set([...es, ...picks]) })
          } else {
            if (t.rest) continue
            const L = mine.filter(e => e.call.sel.length === 1 && e.call.sel[0] === u.outcome)
            if (!L.length) continue
            const free = mine.some(e => e.end.outcome === u.outcome || e.end.outcome === null) || s.nodes.some(n => at(n).over) || spare.some(v => !reserved.has(v) && s.nodes.some(n => !m.namesIn(n.data).has(v)))
            if (!free) for (const e of L) drop.add(e)
          }
        }
      }
      if (!ok) continue
      if (!drop.size) return { nodes: s.nodes, edges: s.edges, need }
      const keep = new Set(s.edges.filter(e => !drop.has(e)))
      work.push(...this.scc(s.nodes, e => keep.has(e)))
    }
    return null
  }
  buildLoop(loop, entry) {
    const E = new Set(loop.edges), byFrom = new Map()
    for (const e of loop.edges) { if (!byFrom.has(e.from)) byFrom.set(e.from, []); byFrom.get(e.from).push(e) }
    const out = []
    let cur = entry
    const visited = new Set([entry])
    const go = (isNode, isEdge) => { // 走到最近一個符合的節點或邊
      const par = new Map([[cur, null]]), q = [cur]
      const back = n => { const es = []; for (let e = par.get(n); e; e = par.get(e.from)) es.push(e); return es.reverse() }
      for (let i = 0; i < q.length; i++) {
        const n = q[i]
        if (isNode(n)) return back(n)
        for (const e of byFrom.get(n) ?? []) {
          if (isEdge(e)) return [...back(n), e]
          if (!par.has(e.to)) { par.set(e.to, e); q.push(e.to) }
        }
      }
      throw new Error('圈不連通')
    }
    const walk = es => { for (const e of es) { if (!E.has(e)) throw new Error('走出圈'); out.push(e); visited.add(e.to); cur = e.to } }
    for (const w of loop.need) {
      if ([...(w.nodes ?? [])].some(n => visited.has(n)) || out.some(e => w.edges.has(e))) continue
      walk(go(n => w.nodes?.has(n) ?? false, e => w.edges.has(e)))
    }
    if (cur !== entry) walk(go(n => n === entry, () => false))
    if (!out.length) {
      const idle = (byFrom.get(entry) ?? []).find(e => e.to === entry && !e.call)
      if (idle) out.push(idle)
      else { walk([byFrom.get(entry)[0]]); if (cur !== entry) walk(go(n => n === entry, () => false)) }
    }
    return out
  }
}
// 這個名字是不是「多準備的」、會重複使用的（不是規格寫的、也不是 for 的值）
Model.prototype.spareNow = function (v, f) {
  if (v === OTHER || this.litSet.has(v)) return false
  return !Object.values(f ?? {}).includes(v)
}

// ───────────────────────────── 輸出反例 ─────────────────────────────

// 內部的值 ↔ 反例裡的值。時間點：從 1970 起算的秒數（now0 是一開始的現在，at 是走到這裡經過的內部單位）；
// 期間：格數；照名字處理的整數：數字。sub 是換名字。
Model.prototype.conv = function (key, v, one) {
  const t = this.nounType(key)
  if (v === null || v === undefined || isUnk(v)) return v
  if (t?.type === 'list' && Array.isArray(v)) return v.map(r => Object.fromEntries(Object.entries(r).map(([f, x]) => [f, x === null || isUnk(x) || !t.fields[f] ? x : one(this.type(t.fields[f]), x, this.groupF(key, f))])))
  return t ? one(t, v, this.groupN(key)) : v
}
Model.prototype.toExt = function (key, v, at, now0, sub = x => x) {
  return this.conv(key, v, (t, x, g) => {
    if (t.type === 'instant') return now0 + (x + at) * this.tick
    if (t.type === 'duration') return this.timed ? x / 2 : x
    if (!g?.named || typeof x !== 'string') return x
    x = sub(x)
    return g.text ? x : decInt(x)
  })
}
Model.prototype.fromExt = function (key, v, at, now0) {
  return this.conv(key, v, (t, x, g) => {
    if (t.type === 'instant') {
      const n = typeof x === 'number' ? (x - now0) / this.tick : NaN
      if (!Number.isInteger(n) || (this.timed && n % 2)) throw new Error(`${key} 的時間點 ${x} 不在格子上`)
      return n - at
    }
    if (t.type === 'duration') return this.timed ? x * 2 : x
    return this.enc(g, x)
  })
}
// 這一步碰到的主體，從參數或挑的值就看得出來
Model.prototype.idBy = function (op, k) { return op.idBy[k] !== undefined || (op.made === k && k[0] === 'N') }
Model.prototype.now0Of = function (d) { return this.inc !== null && d.dates.length ? this.dateSecs[0] - d.dates[0] * this.tick : 0 }
// 連續的半格合成一步
function mergeTime(steps) {
  const out = []
  for (const s of steps) {
    if (s.kind !== 'time') { out.push(s); continue }
    const p = out[out.length - 1]
    if (p?.kind === 'time') p.ticks += 0.5; else out.push({ kind: 'time', ticks: 0.5 })
  }
  return out
}
function toCex(m, f, r) {
  const now0 = m.now0Of(r.start.data)
  const cex = { start: { nouns: {}, for: Object.fromEntries(Object.entries(f).map(([k, v]) => [k, m.toExt(k, v, 0, now0)])) }, steps: [] }
  const idOut = (kid, id) => kid[0] === 'L' ? id : m.toExt(kid.slice(2), id, 0, now0, sub)
  const nameOf = (n, kid, id) => kid[0] === 'L' ? (id === 1 ? n : `${n}#${id}`) : `${n}#=${idOut(kid, id)}`
  for (const k of m.sys) cex.start.nouns[k] = m.toExt(k, r.start.data.vals[k], 0, now0)
  if (m.inc !== null) cex.start.now = cex.start.nouns[m.inc] = now0
  // 名字重複使用時換成沒用過的：圖裡同一個名字消失之後再挑到，代表的是新的名字
  const mu = new Map(), used = new Set([...m.namesIn(r.start.data), ...Object.values(f).filter(v => typeof v === 'string'), ...m.litNames])
  const sub = v => mu.get(v) ?? v
  let at = 0
  const born = (kid, i) => { for (const n of m.kinds.get(kid).nouns) cex.start.nouns[nameOf(n, kid, i.id)] = m.toExt(n, i.v[n], 0, now0, sub) }
  for (const q of m.kinds.values()) {
    if (q.type === 'L' && !q.made) (cex.start.subjects ??= {})[q.key] = r.start.data.subs[q.id].length
    for (const i of r.start.data.subs[q.id] ?? []) if (i) born(q.id, i)
  }
  const stepOf = e => {
    for (const b of e.born ?? []) { if (typeof b.id === 'string') used.add(sub(b.id)); born(b.kid, b) }
    const T = o => Object.fromEntries(Object.entries(o).map(([n, v]) => [n, m.toExt(n, v, at, now0, sub)]))
    if (e.call) {
      const params = T(e.call.params) // 這一步的參數還是舊的名字
      for (const v of r.loop?.includes(e) ? [] : e.end.fresh) if (typeof v === 'string' && m.spareNow(v, f) && used.has(sub(v))) {
        const g = m.groupOf(v), taken = new Set([...used, ...m.pools.get(g.id).all])
        mu.set(v, m.moreNames(g, taken, 'm').next().value)
      }
      const st = { kind: 'call', operation: e.call.op, params, choices: T(e.end.choices), outcome: e.end.outcome }
      const op = m.opm.get(e.call.op), who = {}
      for (const k of op.touch) if (e.end.who[k] !== null && e.end.who[k] !== undefined && !m.idBy(op, k)) who[k.slice(2)] = idOut(k, e.end.who[k])
      if (Object.keys(who).length) st.who = who
      const o = op.out.get(e.end.outcome), made = o?.creates ? m.kindOfLc(o.creates) : null
      if (made && !e.to.data.top) { // 新主體裡沒有人寫是什麼的 fixed、free：把試的值寫出來
        const i = e.to.data.subs[made].find(i => i && same(i.id, e.end.who[made]))
        for (const n of m.openNew(o, made)) cex.start.nouns[nameOf(n, made, i.id)] = m.toExt(n, i.v[n], at, now0, sub)
      }
      for (const v of [...Object.values(e.call.params), ...Object.values(e.end.choices)]) if (typeof v === 'string') used.add(sub(v))
      return st
    }
    if (e.step.kind === 'time') at++
    const st = { ...e.step }
    if (st.subject !== undefined) { st.subject = idOut(e.kid, st.subject); if (st.subject === 1 && e.kid[0] === 'L') delete st.subject }
    if (e.step.kind !== 'change') return st
    if (typeof e.step.value === 'string') used.add(sub(e.step.value))
    return { ...st, value: m.toExt(e.step.noun, e.step.value, at, now0, sub) }
  }
  const edges = r.edges.slice(), end = edges[edges.length - 1]?.to
  if (end?.mid && !r.loop) edges.push(end.edges[0]) // 停在兩格中間：走完這一格
  cex.steps = mergeTime(edges.map(stepOf))
  if (r.loop) {
    cex.loop = mergeTime(r.loop.map(stepOf))
    if (!m.timed && cex.loop.every(s => s.kind === 'idle')) cex.loop = []
  }
  return cex
}

// ───────────────────────────── truth ─────────────────────────────

const modelCache = new WeakMap()
// 每份清單各自的筆數，至少比自己的起始清單多一筆（§5.1），給的比較小時自動提高
function graphFor(batch, options, range, claimKey, forNouns, tracked, world = {}) {
  let c = modelCache.get(batch)
  if (!c) modelCache.set(batch, c = new Map())
  const key = JSON.stringify([{ ...range, runs: undefined }, claimKey, forNouns, tracked, world])
  if (!c.has(key)) {
    if (c.size > 8) c.clear() // 每張圖都很大，留太多會用完記憶體
    const lists = batch.filter(x => x.kind === 'noun' && x.data.type.type === 'list').map(x => x.data)
    const z = range.size, low = typeof z === 'number' ? z : Math.min(...Object.values(z))
    const size = lists.length ? Object.fromEntries(lists.map(n => [n.key, Math.max((typeof z === 'number' ? z : z[n.key]) ?? low, (Array.isArray(n.initial) ? n.initial.length : 0) + 1)])) : low
    const m = new Model(batch, options, { size, tick: range.tickSeconds, numbers: range.numbers, wide: range.wide ?? [0, 3], extraNames: range.extraNames ?? 2, forNouns, tracked, only: range.only, noCounterCap: range.noCounterCap, subjects: range.subjects ?? 1, max: range.max, min: range.min, claim: batch.filter(x => x.kind === 'rule').map(x => x.data.expression?.claims?.[claimKey]).find(x => x), ...world })
    c.set(key, { m, g: null })
  }
  return c.get(key)
}

// for 的每一組值
function forCombos(m, ks) {
  let limited = false
  const dates = m.datesAt(m.startNows()[0])
  const lists = ks.map(k => { const c = m.nounType(k).type === 'ref' ? { values: m.idValues(`N:${k}`, { vals: {}, dates }), limited: false } : m.cands(k, { vals: {}, dates }); if (c.limited) limited = true; return c.values })
  return { limited, combos: [...product(lists)].map(vs => Object.fromEntries(ks.map((k, i) => [k, vs[i]]))) }
}

export function truth(batch, claimKey, options, range) {
  const claim = batch.filter(x => x.kind === 'rule').map(x => x.data.expression?.claims?.[claimKey]).find(x => x)
  if (!claim) throw new Error(`沒有這條主張：${claimKey}`)
  const probe = graphFor(batch, options, range, claimKey, claim.for ?? [], []).m
  const missing = probe.undeclared(claim)
  if (missing.length) return { verdict: 'undeclared', verdictIfGiven: 'undeclared', missing, reason: `沒有寫屬於誰：${missing.join('、')}`, vacuous: false, complete: true, states: 0, limits: [], guessedStart: false }
  const about = probe.about(claim)
  // 用名詞指出來的主體，每一個各問一次：和 for 一樣，那個名詞的每一個值各問一次
  const forNouns = uniq([...(claim.for ?? []), ...about.filter(k => k[0] === 'N').map(k => k.slice(2))])
  const m0 = graphFor(batch, options, range, claimKey, forNouns, []).m
  const { combos, limited: forLimited } = forCombos(m0, forNouns)
  let states = 0, complete = true, touched = false, unfinished = null, witness = null
  const witnesses = [], graphs = new Set(), limits = new Set(), overLists = new Set(), judged = new Set()
  if (forLimited) limits.add('numbers')
  if (m0.othersMatter(claim)) limits.add('subjects')
  // 不由操作建立的主體，一開始有幾個都是真的可能：1 個到 subjects 個各查一次，全部成立才成立（和主張、留下來的操作都無關的不用試）
  const used = new Set([...about, ...[...m0.opm.values()].flatMap(m => m.touch), ...m0.envEvents.map(e => m0.kindOfLc(e.lc)).filter(Boolean)])
  const many = [...used].filter(k => !m0.kinds.get(k).made)
  const worlds = [...product(many.map(() => Array.from({ length: range.subjects ?? 1 }, (_, i) => i + 1)))].map(c => Object.fromEntries(many.map((k, i) => [k, c[i]])))
  const thr = new Map() // 門檻：每一組 for 各自看；一開始有幾個都算進來，有一個時刻碰到就算
  for (const counts of worlds) for (const [fi, f] of combos.entries()) {
    // 「以前挑過的」只有 for 的名字分得出來，要記；其他名字消失之後再挑到，換個名字就是新的
    const tracked = uniq(Object.entries(f).filter(([k, v]) => typeof v === 'string' && m0.freshGroups.has(m0.groupN(k)) && !m0.litSet.has(v)).map(x => x[1])).sort()
    const slot = graphFor(batch, options, range, claimKey, forNouns, tracked, { counts, ids: Object.fromEntries(about.filter(k => k[0] === 'N').map(k => [k, f[k.slice(2)]])) })
    const { m } = slot
    if (!slot.g) {
      const st = m.starts()
      slot.g = !st.length ? { bad: '沒有合法的起點' } : new Graph(m, range.maxStates ?? 100000, st)
    }
    const { g } = slot
    if (g.bad) return { verdict: 'unfinished', verdictIfGiven: 'unfinished', reason: g.bad, vacuous: false, complete: true, states: 0, limits: [] }
    if (!graphs.has(g)) {
      graphs.add(g); states += g.nodes.length
      for (const n of g.nodes) for (const x of n.full) overLists.add(x)
      if ([...overLists].some(x => m.nounType(x)?.type === 'list')) limits.add('size')
      if ([...overLists].some(x => m.nounType(x)?.type === 'integer')) limits.add('max')
      if (m.stepLimited || m.startLimited) limits.add('numbers/start')
      if (m.guessed) limits.add('guessed')
      if (m.timed) limits.add('time')
    }
    if (g.nodes.length < 300) range.runs?.push({ m, g, f }) // 只給 fuzz 用
    const r = new Judge(g, claim, f).run()
    if (r.skipped) continue
    judged.add(fi)
    if (r.touched) touched = true
    if (r.budget) complete = false
    const cex = r.edges ? toCex(m, f, r) : undefined
    const common = { vacuous: false, complete, states, limits: [...limits], overLists: [...overLists], guessedStart: m.guessed }
    if (r.verdict === 'fails') return guess({ verdict: 'fails', reason: r.reason, ...common, complete: g.complete, cex })
    if (r.verdict === 'unfinished') unfinished ??= { reason: r.reason, f }
    else if (cex) { witness ??= cex; witnesses.push(cex) }
    for (const t of r.thr ?? []) {
      const k = `${fi} ${t.id}`, old = thr.get(k)
      if (!old) thr.set(k, { ...t, f }); else { old.met ||= t.met; old.stopped ||= t.stopped; old.why = t.why }
    }
  }
  const short = [...thr.values()].find(t => t.stopped && !t.met)
  if (short && !unfinished) unfinished = { reason: short.why, f: short.f }
  const extra = { states, limits: [...limits], overLists: [...overLists], guessedStart: limits.has('guessed') }
  if (unfinished) return guess({ verdict: 'unfinished', reason: Object.keys(unfinished.f).length ? `${unfinished.reason}（for ${JSON.stringify(Object.fromEntries(Object.entries(unfinished.f).map(([k, v]) => [k, decInt(v) ?? v])))}）` : unfinished.reason, vacuous: false, complete, ...extra })
  if (!judged.size) return guess({ verdict: 'unfinished', reason: '沒有任何起點符合 assume', vacuous: false, complete, ...extra })
  const out = { verdict: 'holds', reason: '範圍全部看完，沒有反例', vacuous: !touched, complete, ...extra }
  if (claim.kind === 'reachability' && witness) { out.reason = '每一組 for 都走得到'; out.cex = witness; out.witnesses = witnesses }
  return guess(out)

  // 起點是猜的，就沒有確定走得到的狀態（§1.2、§1.5、§5.3）：沒有確定的反例，也沒有確定的「走得到」。
  // verdictIfGiven 是不管起點是不是猜的的結論（試過的起點當成作者寫的）。
  function guess(a) {
    const sure = a.verdict === 'fails' || (a.verdict === 'holds' && claim.kind === 'reachability')
    const res = { ...a, verdictIfGiven: a.verdict }
    if (a.guessedStart && sure) { res.verdict = 'unfinished'; res.reason = `起點是猜的，不算確定走得到（${a.reason}）` }
    return res
  }
}

// ───────────────────────────── replay ─────────────────────────────

export function replay(batch, claimKey, options, cex, { tickSeconds, only } = {}) {
  const no = why => ({ ok: false, why })
  try {
    const steps = cex.steps ?? [], loop = cex.loop
    const forIn = cex.start?.for ?? {}, now0 = cex.start?.now ?? 0
    const m = new Model(batch, options, { size: Infinity, tick: tickSeconds, replay: true, only })
    const claim = m.claims.get(claimKey)
    if (!claim) return no(`沒有這條主張：${claimKey}`)
    const unk = v => isUnk(v) ? UNK : v === undefined ? null : v
    // 名詞的寫法：x 是整個系統的或第 1 個主體的，x#2 是第 2 個的，x#=<值> 是用名詞指出來的那一個的
    const split = k => { const i = k.indexOf('#'); return i < 0 ? [k, null] : [k.slice(0, i), k.slice(i + 1)] }
    const start0 = Object.fromEntries(Object.entries(cex.start?.nouns ?? {}).filter(([k]) => { const [n] = split(k); return !(only && m.nouns.has(n) && !m.storedSet.has(n) && n !== m.inc) }))
    const about = m.about(claim)
    m.compileLoose(claim)
    // 用名詞指出來的主體：反例裡出現過的那些值，一開始就都在
    const known = new Map([...m.kinds.values()].filter(q => q.type === 'N' && !q.made).map(q => [q.id, new Set()]))
    const know = (kid, v) => { if (v !== undefined && v !== null) known.get(kid)?.add(m.enc(m.groupN(kid.slice(2)), v)) }
    for (const k of Object.keys(start0)) { const [n, id] = split(k), kid = m.nounKind.get(n); if (id?.startsWith('=') && known.has(kid)) { const t = m.base(m.nounType(kid.slice(2))).type; know(kid, t === 'integer' ? Number(id.slice(1)) : t === 'boolean' ? id === '=true' : id.slice(1)) } }
    for (const kid of known.keys()) {
      const n = kid.slice(2)
      know(kid, forIn[n])
      for (const s of [...steps, ...(loop ?? [])]) {
        if (s.kind === 'call' && m.opm.get(s.operation)?.idBy[kid]?.param) know(kid, s.params?.[n])
        know(kid, s.who?.[n])
        if (s.subject !== undefined && (s.kind === 'event' ? m.kindOfLc(s.lifecycleId) : m.nounKind.get(s.noun)) === kid) know(kid, s.subject)
      }
    }
    // 反例裡出現的名字和數，拿來當「做不做得到」的候選
    const strs = new Set(), ints = new Set()
    const grab = x => { if (typeof x === 'string') strs.add(x); else if (typeof x === 'number') ints.add(x); else if (x && typeof x === 'object') Object.values(x).forEach(grab) }
    const grabAll = o => { for (const [k, v] of Object.entries(o ?? {})) if (m.nouns.has(k)) grab(m.conv(k, v, (t, x, g) => t.type === 'instant' || t.type === 'duration' ? null : m.enc(g, x))) }
    for (const s of [...steps, ...(loop ?? [])]) { grabAll(s.params); grabAll(s.choices); if (s.kind === 'change') grabAll({ [s.noun]: s.value }) }
    for (const [k, v] of Object.entries(start0)) grabAll({ [split(k)[0]]: v })
    grabAll(forIn)
    for (const vs of known.values()) for (const v of vs) grab(v)
    m.cfg.replayNames = [...strs]; m.cfg.replayInts = [...ints]
    m.cfg.tracked = Object.entries(forIn).filter(([k]) => m.nameN(k)).map(([k, v]) => m.enc(m.groupN(k), v)).filter(v => typeof v === 'string')
    m.compilePool()

    // 起點
    const f = {}
    for (const k of claim.for ?? []) {
      if (!has(forIn, k)) return no(`for 少了 ${k}`)
      f[k] = unk(m.fromExt(k, forIn[k], 0, now0))
      if (m.check(f[k], m.nounType(k), () => undefined) !== 'ok') return no(`for 的 ${k} 不合型別`)
    }
    // 主張說的是用名詞指出來的主體、又沒有列在 for：寫在 start.for 裡；沒寫而只有一個時就是它
    for (const kid of about) if (kid[0] === 'N' && !has(f, kid.slice(2))) {
      const n = kid.slice(2), vs = [...(known.get(kid) ?? [])]
      if (has(forIn, n)) f[n] = m.fromExt(n, forIn[n], 0, now0)
      else if (vs.length === 1) f[n] = vs[0]
      else return no(`看不出主張說的是哪一個 ${n}，寫在 start.for`)
    }
    const ids = m.aboutIds(claim, f)
    m.cfg.ids = Object.fromEntries(Object.entries(ids).filter(([k]) => k[0] === 'N'))
    const raw = start0, dates = m.datesAt(now0), given = {}
    for (const k of Object.keys(raw)) {
      const [n, id] = split(k), kid = m.nounKind.get(n)
      if (n !== m.inc && !m.storedSet.has(n)) return no(`${n} 不是存下來的名詞`)
      if (id !== null && !kid) return no(`${n} 不屬於任何主體`)
      if (kid?.[0] === 'N' && id === null) return no(`${n} 要寫是哪一個：${n}#=<值>`)
      given[k] = m.fromExt(n, raw[k], 0, now0)
    }
    if (m.inc && has(raw, m.inc) && raw[m.inc] !== now0) return no('一開始的現在和 start.now 不同')
    const startOf = (k, name, dates) => { // 一個名詞一開始的值；不對就丟錯誤
      const n = m.nouns.get(k), t = m.nounType(k)
      if (has(n, 'initial')) {
        const v = m.initialOf(k, dates)
        if (has(given, name)) { const g = Array.isArray(given[name]) ? m.normList(given[name].map(r => Object.fromEntries(Object.keys(t.fields).map(x => [x, r[x] ?? null]))), t) : given[name]; if (!same(g, v)) throw new Error(`${name} 的起點不是 initial`) }
        return v
      }
      let v = has(given, name) ? unk(given[name]) : UNK // 沒寫的當成不知道
      if (Array.isArray(v)) v = m.normList(v.map(r => Object.fromEntries(Object.keys(t.fields).map(x => [x, unk(r[x])]))), t)
      if (t.type === 'list' && n.outside !== 'fixed' && n.outside !== 'free') {
        if (has(given, name) && !(Array.isArray(v) && !v.length)) throw new Error(`${name} 沒寫 initial，要從空的開始`)
        v = []
      }
      return v
    }
    const nameAt = (n, kid, id) => kid[0] === 'L' ? (id === 1 ? n : `${n}#${id}`) : `${n}#=${decInt(id) ?? id}`
    const vals = Object.fromEntries(m.sys.map(k => [k, startOf(k, k, dates)])), subs = {}
    for (const q of m.kinds.values()) {
      const one = id => ({ id, v: Object.fromEntries(q.nouns.map(n => [n, startOf(n, nameAt(n, q.id, id), dates)])), s: m.initStates(q) })
      if (q.type === 'N') subs[q.id] = q.made ? [] : [...known.get(q.id)].map(one).sort((a, b) => JSON.stringify(a.id) < JSON.stringify(b.id) ? -1 : 1)
      else {
        const count = cex.start?.subjects?.[q.key] ?? 1
        // 由操作建立的：留的格數 = 反例裡用到的最大編號
        const most = Math.max(1, ...[...steps, ...(loop ?? [])].flatMap(s => [s.who?.[q.key], (s.kind === 'event' ? m.kindOfLc(s.lifecycleId) : m.nounKind.get(s.noun)) === q.id ? s.subject : 1]).filter(Number.isInteger))
        subs[q.id] = q.made ? Array(most).fill(null) : Array.from({ length: count }, (_, i) => one(i + 1))
      }
    }
    if (m.valid({ vals, subs }) === 'bad') return no('起點不合型別')
    const data = m.intern({ vals, lc: Object.fromEntries(m.sysLcs.map(k => [k, m.lcs.get(k).initial])), subs, picked: [], dates, top: false })
    const evalAt = (name, node, act) => {
      const x = claim[name]
      if (!x) return UNK
      const who = m.claimed(node.data, ids)
      if (who === null && name !== 'assume') return name === 'assert' && claim.kind !== 'reachability' // 還沒建立，不判斷
      const v = m.fn(x)(m.ctx(node.data, null, act, f, who ?? {}, ids))
      return v === true || v === false ? v : UNK
    }
    let node = m.arrive(data, null, null), now = 0
    if (claim.assume && evalAt('assume', node, null) !== true) return no('起點不符合 assume')

    const pickedEver = new Set(), everNames = new Set([...m.namesIn(data), ...strs, ...m.litNames])
    const newName = v => { const s = m.moreNames(m.groupOf(v), everNames, 'r').next().value; everNames.add(s); return s }
    // 圈裡的時間點參數寫的是第一圈的；之後每一圈跟著往後移同樣的時間
    const lap = { from: 0, shift: 0 }
    lap.start = () => { lap.from = now }; lap.next = () => { lap.shift = now - lap.from }

    // 用名詞指出來、而步驟的參數看不出來的主體：步驟寫值；沒寫而只有一個時就是它
    const pickN = (kid, v, mu) => {
      if (v !== undefined) { const x = m.enc(m.groupN(kid.slice(2)), v); return typeof x === 'string' ? mu.get(x) ?? x : x }
      const all = node.data.subs?.[kid] ?? []
      if (all.length !== 1) throw new Error(`看不出碰到的是哪一個 ${kid.slice(2)}`)
      return all[0].id
    }
    // 走一步。mu：反例裡的名字 → 真的名字（重複使用時換掉）。丟出 Error = 不行
    const doStep = (s, mu) => {
      const bad = w => { throw new Error(w) }
      const tr = (n, v) => { v = unk(m.fromExt(n, unk(v), now - lap.shift, now0)); return typeof v === 'string' && m.nameN(n) ? mu.get(v) ?? v : v }
      const d = node.data, prev = m.timerMap(node)
      const still = { did: () => 0, fresh: [] }
      if (s.kind === 'idle') { if (m.timed) bad('有時間的規格沒有「停在那裡」這一步'); return { node, from: d, act: null } }
      if (s.kind === 'time') {
        if (!m.timed) bad('沒有時間的規格不會有時間的步驟')
        if (!Number.isInteger(s.ticks) || s.ticks <= 0) bad('ticks 要是正整數')
        // 經過的每一刻都是時刻：每一格看中間一點和格子上
        const list = []
        let n = node
        for (let i = 0; i < 2 * s.ticks; i++) {
          const t = m.tickOne(n)
          if (!t || !t.def) bad(`時間越過期限（第 ${(i >> 1) + 1} 格）`)
          n = { data: t.data, timers: t.timers, mid: t.mid }
          list.push({ node: n, act: null })
        }
        now += 2 * s.ticks
        return list
      }
      if (s.kind === 'event') {
        const kid = m.kindOfLc(s.lifecycleId), sub = kid ? kid[0] === 'L' ? s.subject ?? 1 : pickN(kid, s.subject, mu) : undefined
        const e = m.eventMoves(d).filter(x => x.step.lifecycleId === s.lifecycleId && x.step.event === s.event && same(x.step.subject, sub)).sort((a, b) => Number(b.def) - Number(a.def))[0]
        if (!e) bad(`事件 ${s.lifecycleId}.${s.event} 不可用、條件不成立，或不是環境事件`)
        if (!e.def) bad(`事件 ${s.event} 不確定能不能發生`)
        return { node: m.arrive(e.to, prev, still), act: null }
      }
      if (s.kind === 'change') {
        const n = m.nouns.get(s.noun)
        if (n?.outside !== 'free') bad(`${s.noun} 不是 outside: free`)
        let v = tr(s.noun, s.value)
        const t = m.nounType(s.noun), kid = m.nounKind.get(s.noun)
        const inst = kid ? (d.subs?.[kid] ?? []).find(i => i && same(i.id, kid[0] === 'L' ? s.subject ?? 1 : pickN(kid, s.subject, mu))) : null
        if (kid && !inst) bad(`沒有這一個主體：${s.subject ?? 1}`)
        if (Array.isArray(v)) v = m.normList(v, t)
        if (m.check(v, t, m.look(d, kid ? { [kid]: inst } : null)) !== 'ok') bad(`${s.noun} 的新值不合型別`)
        if (same(v, inst ? inst.v[s.noun] : d.vals[s.noun])) bad(`${s.noun} 沒有變成另一個值`)
        return { node: m.arrive(m.setNoun(d, s.noun, v, inst), prev, still), act: null }
      }
      if (s.kind !== 'call') bad(`看不懂的步驟 ${s.kind}`)
      const op = m.opm.get(s.operation)
      if (!op) bad(`沒有操作 ${s.operation}`)
      const params = {}
      for (const k of Object.keys(s.params ?? {})) if (!op.params.includes(k) && !(op.hasNow && k === m.inc)) bad(`${k} 不是 ${op.key} 的參數`)
      for (const p of op.params) params[p] = tr(p, s.params?.[p])
      // 碰到的主體
      const who = {}
      for (const k of op.touch) {
        const key = k.slice(2), all = d.subs?.[k] ?? []
        if (k === op.made) {
          if (k[0] === 'N') { who[k] = m.fresh(k, params[key] ?? null, d.dates); continue }
          let id = s.who?.[key]
          if (id === undefined) { id = all.findIndex(i => !i) + 1; if (!id) id = all.length + 1 }
          if (op.out.get(s.outcome)?.creates && all[id - 1]) bad(`${key} 的第 ${id} 個已經有了`)
          who[k] = m.fresh(k, id, d.dates); continue
        }
        const by = op.idBy[k]?.param
        const id = by !== undefined ? params[by] : k[0] === 'L' ? s.who?.[key] ?? 1 : pickN(k, s.who?.[key] ?? s.choices?.[key], mu)
        who[k] = all.find(i => i && same(i.id, id))
        if (!who[k] && !d.top) bad(`${op.key} 碰到的 ${key} 不存在：${decInt(id) ?? id}`)
      }
      for (const p of op.params) {
        if (m.check(params[p], m.nouns.get(p).type, m.look(d, who)) !== 'ok') bad(`參數 ${p} 不合型別`)
        if (typeof params[p] === 'string') everNames.add(params[p])
      }
      if (!op.sure) bad(`${op.key} 碰到的是哪一對主體，規格沒有寫明`)
      const ev = m.evalCall(d, op, params, who)
      if (!ev.res.has(s.outcome)) bad(`${op.key} 的結果不會是 ${s.outcome}，會是 ${[...ev.res.keys()].join('、')}`)
      if (!ev.res.get(s.outcome)) bad(`${op.key} 的結果 ${s.outcome} 不確定做得到`)
      const o = op.out.get(s.outcome), choices = {}, fresh = []
      const cs = o.choices ?? []
      for (const k of Object.keys(s.choices ?? {})) if (!cs.some(c => c.noun === k)) bad(`${s.outcome} 不挑 ${k}`)
      const paramNames = new Set(Object.values(params).filter(v => typeof v === 'string'))
      if (!d.top) for (const c of cs) {
        if (!has(s.choices ?? {}, c.noun)) bad(`少了挑的值 ${c.noun}`)
        const t = m.nounType(c.noun), name = m.nameN(c.noun), ban = m.freshBan(d, op, params, c.noun)
        let v = tr(c.noun, s.choices[c.noun])
        if (c.fresh) {
          if (v === null || isUnk(v)) bad(`${c.noun} 要挑一個新的值`)
          if (m.check(v, m.base(t), m.look(d, who)) !== 'ok') bad(`${c.noun} 不合型別`)
          if (name) {
            const raw = m.enc(m.groupN(c.noun), s.choices[c.noun])
            if (m.litSet.has(raw)) bad(`${c.noun} 挑到規格裡寫出來的名字 ${s.choices[c.noun]}`)
            if (paramNames.has(v) || fresh.includes(v)) { if (!pickedEver.has(v) && !m.namesIn(d).has(v)) bad(`${c.noun} 挑到這次呼叫用過的名字 ${s.choices[c.noun]}`) }
            if (ban.has(v) || pickedEver.has(v) || fresh.includes(v)) { v = newName(v); mu.set(raw, v) } // 重複使用：換成沒用過的，之後一致地替換
          } else if (ban.has(v) || fresh.some(x => same(x, v))) bad(`${c.noun} 不是新的值`)
          if (m.hasUnk(d)) bad(`資料裡有不知道的值，不能確定 ${c.noun} 是新的`)
          fresh.push(v)
        } else if (m.check(v, t, m.look(d, who)) !== 'ok') bad(`${c.noun} 不合型別`)
        choices[c.noun] = v
      }
      for (const k of op.touch) if (k !== op.made && op.idBy[k]?.choice && has(choices, k.slice(2)) && !same(choices[k.slice(2)], who[k].id)) bad(`挑的 ${k.slice(2)} 不是碰到的那一個`)
      if (!d.top && m.testChoices(d, op.choicePreds.get(s.outcome) ?? [], params, choices, who) !== true) bad(`挑的值不符合限制`)
      const picked = d.top ? [] : m.pickedOf(op, s.outcome, choices)
      for (const v of picked) if (typeof v === 'string') { pickedEver.add(v); everNames.add(v) }
      let end = m.finish(d, op, s.outcome, params, choices, picked, who)
      const made = o.creates ? m.kindOfLc(o.creates) : null
      if (made && end.length > 1) { // 新主體裡沒有人寫是什麼的 fixed、free：看反例寫的是哪一種
        const open = m.openNew(o, made)
        end = end.filter(x => x.to.top || open.every(n => { const i = x.to.subs[made].find(i => i && same(i.id, x.ids[made])), k = nameAt(n, made, x.ids[made]); return !has(given, k) || same(i.v[n], given[k]) }))
      }
      if (end.length !== 1 || !end[0].def) bad(`${op.key} 做完會變成什麼不確定`)
      const call = { op: op.key, params, who: m.idsOf(who), ...ev }, e = { outcome: s.outcome, choices, fresh, who: { ...m.idsOf(who), ...end[0].ids } }
      return { node: m.arrive(end[0].to, prev, { did: m.didBy(call, e, d), fresh }), from: d, act: { op: op.key, params, choices, outcome: s.outcome, who: e.who }, call, end: e }
    }

    // 起點是猜的時照樣檢查，另外標出來：照 §1.5 它不算確定的反例
    const guessed = m.stored.some(k => { const n = m.nouns.get(k), q = m.nounKind.get(k); return !has(n, 'initial') && !n.outside && !(q && m.kinds.get(q).made) })
    const yes = (r = { ok: true }) => r.ok && guessed ? { ...r, guessedStart: true } : r
    const moments = [{ node, act: null }]
    const mu = new Map()
    const go = (s, where) => {
      let r
      try { r = doStep(s, mu) } catch (e) { throw new Error(`${where}：${e.message}`) }
      for (const x of Array.isArray(r) ? r : [r]) { node = x.node; moments.push(x) }
    }
    steps.forEach((s, i) => go(s, `第 ${i + 1} 步`))

    const at = (name, x) => evalAt(name, x.node, x.act)
    const last = moments[moments.length - 1]
    if (claim.kind === 'invariant') return moments.some(x => at('assert', x) === false) ? yes() : no('沒有一個時刻的 assert 確定不成立')
    if (claim.kind === 'reachability') return moments.some(x => at('assert', x) === true) ? yes() : no('沒有一個時刻的 assert 確定成立')
    if (claim.kind === 'absence') {
      let active = false
      for (const x of moments) {
        if (active) { if (claim.until && at('until', x) !== false) active = false; else if (at('never', x) === true) return yes() }
        if (at('after', x) === true) { active = true; if (at('never', { node: x.node, act: null }) === true) return yes() }
      }
      return no('after 之後沒有確定發生 never')
    }
    if (claim.kind === 'recoverability') {
      if (at('when', last) !== true) return no('最後的時刻 when 不確定成立')
      if (at('assert', last) !== false) return no('最後的時刻 assert 不是確定不成立')
      return yes(confirmStuck(batch, options, tickSeconds, claim, f, last.node.data, m, only))
    }
    return yes(checkLoop(m, claim, f, loop, moments, mu, go, at, lap))
  } catch (e) { return no(e.message) }
}

// recoverability：從那裡往外找，看會不會到得了 assert
function confirmStuck(batch, options, tick, claim, f, data, m0, only) {
  let len = 1
  for (const c of [data.vals, ...Object.values(data.subs).flat().filter(Boolean).map(i => i.v)]) for (const v of Object.values(c)) if (Array.isArray(v)) len = Math.max(len, v.length)
  const names = uniq([...m0.namesIn(data), ...Object.values(f).filter(v => typeof v === 'string')])
  const counts = Object.fromEntries(Object.entries(data.subs).map(([k, v]) => [k, Math.max(1, v.length)]))
  const m = new Model(batch, options, { size: len + 1, tick, wide: [0, 3], extraNames: names.length + 2, replayNames: names, tracked: names, only, subjects: Math.max(1, ...Object.values(counts)), counts, ids: m0.cfg.ids })
  const g = new Graph(m, 5000, [data.top ? m.TOP : m.mk(data, {})])
  const j = new Judge(g, claim, f), r = j.reach(g.starts, false)
  for (const n of r.order) for (const e of n.edges ?? []) {
    if (j.val('assert', e.to, e) !== false) return { ok: false, why: `從那裡還可能到得了 assert：${[...j.path(r.parent, n), e].map(x => x.call ? `${x.call.op}→${x.end.outcome}` : x.step.kind).join('、')}` }
  }
  const lim = !r.all ? '用完預算' : j.limited(r.order, false)
  return lim ? { ok: true, partial: true, why: `試過的都到不了，但沒有全部看完：${lim}` } : { ok: true }
}

// eventually 的圈：真的一圈一圈走，直到狀態（換名字之後）一樣，再在一段完整的週期裡檢查公平性。
// 往前一步的函式對換名字是等變的，所以狀態換個名字之後一樣，之後就會照同一個換法一直重複。
function checkLoop(m, claim, f, loop, moments, mu, go, at, lapClock) {
  const no = why => ({ ok: false, why })
  if (!Array.isArray(loop)) return no('eventually 的反例要有 loop')
  if (!loop.length) { if (m.timed) return no('有時間的規格，loop 不能是空的'); loop = [{ kind: 'idle' }] }
  if (m.timed && !loop.some(s => s.kind === 'time')) return no('loop 裡時間沒有往前走')
  const fixed = new Set([...m.litNames, ...Object.values(f).filter(v => typeof v === 'string')])
  // 把資料寫成字串，名字用 r 換過；bare = 不看時間點和計時
  const show = (n, r, bare) => {
    if (n.data.top) return 'TOP'
    const nm = (g, t, v) => typeof v === 'string' && g?.named ? r(v) : bare && typeof v === 'number' && m.type(t).type === 'instant' ? 0 : v
    const one = (k, v) => {
      const t = m.nounType(k)
      if (v === undefined) return null
      return t.type === 'list' && Array.isArray(v) ? m.normList(v.map(x => Object.fromEntries(Object.entries(t.fields).map(([q, ft]) => [q, nm(m.groupF(k, q), ft, x[q])]))), t) : nm(m.groupN(k), t, v)
    }
    const vals = [m.sys.map(k => one(k, n.data.vals[k])), [...m.kinds.values()].map(q => {
      const all = (n.data.subs[q.id] ?? []).map(i => i && [q.type === 'N' ? nm(m.groupN(q.key), {}, i.id) : i.id, q.nouns.map(k => one(k, i.v[k])), q.lcs.map(k => i.s[k])])
      return q.type === 'N' ? all.map(x => JSON.stringify(x)).sort() : all
    })]
    const timers = bare ? [] : n.timers.map(([k, lo, hi]) => { const i = k.indexOf(' '); const u = m.must[Number(k.slice(0, i))]; return k.endsWith(' ?') ? [k, [], lo, hi] : [k.slice(0, i), JSON.parse(k.slice(i + 1)).map((v, j) => u.named[j] && typeof v === 'string' ? r(v) : v), lo, hi] })
      // 不在資料裡的名字各自的計時，用內容比就好
      .map(x => JSON.stringify(x)).sort()
    return JSON.stringify([vals, m.sysLcs.map(k => n.data.lc[k]), n.data.picked, bare ? [] : n.data.dates, uniq(timers)])
  }
  const findMap = (a, b, hint) => { // 找一個換名字的方法，使 a 換過之後（不看時間）等於 b
    const an = [...m.namesIn(a.data)].filter(x => !fixed.has(x)), bn = [...m.namesIn(b.data)].filter(x => !fixed.has(x))
    if (an.length !== bn.length) return null
    const goal = show(b, x => x, true)
    const test = r => show(a, x => r.get(x) ?? x, true) === goal
    const tryMap = g => { const r = new Map(an.map(x => [x, g(x)])); return new Set(r.values()).size === an.length && test(r) ? r : null }
    const h = tryMap(x => hint.get(x) ?? x) ?? tryMap(x => x)
    if (h) return h
    let budget = 50000
    const rec = (i, r, left) => {
      if (budget-- <= 0) return null
      if (i === an.length) return test(r) ? new Map(r) : null
      for (const y of left) { r.set(an[i], y); const z = rec(i + 1, r, left.filter(q => q !== y)); if (z) return z }
      r.delete(an[i]); return null
    }
    return rec(0, new Map(), bn)
  }
  const cexNames = [...mu.keys()]
  const laps = [{ node: moments[moments.length - 1].node, at: moments.length - 1, role: new Map([...m.namesIn(moments[moments.length - 1].node.data)].map(x => [x, x])) }]
  const maxLaps = 2 * m.G + 60
  let stable = -1
  // 每圈都用同一個的參數名字：不是圈裡重新挑的，也不在圈的起點的資料裡（在資料裡的看 stay）
  const constant = new Set(), picked = new Set(), entry = m.namesIn(moments[moments.length - 1].node.data)
  const internal = o => Object.entries(o ?? {}).filter(([k]) => m.nameN(k)).map(([k, v]) => m.enc(m.groupN(k), v)).filter(v => typeof v === 'string')
  for (const s of loop) for (const v of internal(s.choices)) picked.add(v)
  for (const s of loop) for (const v of internal(s.params)) {
    if (picked.has(v)) continue
    const real = mu.get(v) ?? v
    if (!entry.has(real)) constant.add(real)
  }
  lapClock.start()
  for (let lap = 0; lap < maxLaps; lap++) {
    lapClock.next()
    const cur = laps[laps.length - 1]
    const before = new Map(mu)
    const get = (mp, x) => mp.get(x) ?? x
    loop.forEach((s, i) => go(s, `第 ${lap + 1} 圈第 ${i + 1} 步`))
    const end = moments[moments.length - 1].node
    const all = uniq([...cexNames, ...mu.keys(), ...constant, ...m.namesIn(cur.node.data)])
    const inv = new Map(all.map(x => [get(before, x), get(mu, x)]))
    const rho = findMap(cur.node, end, inv)
    if (!rho) return no(`第 ${lap + 1} 圈之後不是同樣的狀態，不能一直重複`)
    // 下一圈的步驟用換過的名字
    for (const x of all) { const real = get(before, x); if (rho.has(real)) mu.set(x, rho.get(real)); else if (!fixed.has(real)) { if (before.has(x)) mu.set(x, before.get(x)); else mu.delete(x) } }
    const role = new Map([...cur.role].map(([r, x]) => [r, rho.get(x) ?? x]))
    laps.push({ node: end, at: moments.length - 1, role })
    if (stable < 0) {
      const a = show(cur.node, x => rho.get(x) ?? x, false), b = show(end, x => x, false)
      if (a === b) stable = laps.length - 2
    }
    if (stable < 0) continue
    // 找一段：每一個留著的名字回到同樣的位置
    const A = laps[stable], B = laps[laps.length - 1]
    const inB = new Map([...B.role].map(([r, x]) => [x, r]))
    const stay = new Set()
    let ok = true
    for (const [r, x] of A.role) if (inB.has(x)) { if (inB.get(x) !== r) ok = false; else stay.add(x) }
    if (!ok) continue
    // 從某個 when 成立的時刻起 assert 一直確定不成立
    let from = moments.length
    while (from > 0 && at('assert', moments[from - 1]) === false) from--
    if (from > A.at) return no('圈裡有 assert 不是確定不成立的時刻')
    let w = false
    for (let i = from; i < moments.length; i++) if (at('when', moments[i]) === true) { w = true; break }
    if (!w) return no('assert 開始一直不成立之後，沒有 when 確定成立的時刻')
    return checkFair(m, moments.slice(A.at + 1), stay, fixed, constant)
  }
  return no(stable < 0 ? '繞了很多圈狀態還在變，不能確認可以一直重複' : '名字的位置一直沒有回到原樣')
}

function checkFair(m, seg, stay, fixed, constant) {
  // 留著的名字、規格寫的、for 的、步驟裡每圈都用同一個的，才會一直是同一件事；其他名字只在有限多圈裡出現，之後等同 OTHER。
  const keepName = v => v === OTHER || typeof v !== 'string' || stay.has(v) || fixed.has(v) || constant.has(v)
  for (let i = 0; i < m.must.length; i++) {
    const u = m.must[i], all = new Map()
    for (const x of seg) for (const t of m.things(x.node.data)[i].values()) all.set(t.key, t)
    const mine = new Map()
    for (const x of seg) if (x.call?.op === u.op) {
      const vals = m.valsOf(u, x.call.params, x.call.who), k = JSON.stringify(vals)
      if (!all.has(k) && u.outcome !== null) all.set(k, { key: k, vals })
      if (!mine.has(k)) mine.set(k, [])
      mine.get(k).push(x)
    }
    const label = t => `${u.op}${u.each.length ? `(${t.vals.map(v => v === OTHER ? '任何沒出現過的名字' : isUnk(v) ? '沒試到的值' : decInt(v) ?? JSON.stringify(v)).join(', ')})` : ''}`
    for (const t of all.values()) {
      // 寫了 outcome 的：用到「有一個時刻不在資料裡的名字」時，每一圈都可以換成新的，不能拿來說不公平（§5.1）
      if (u.outcome !== null && t.vals.some((v, j) => u.named[j] && typeof v === 'string' && !fixed.has(v) && seg.some(x => !m.namesIn(x.node.data).has(v)))) continue
      if (!t.vals.every((v, j) => !u.named[j] || keepName(v))) continue
      const es = mine.get(t.key) ?? []
      if (u.outcome === null) {
        const off = seg.some(x => { const mp = m.things(x.node.data)[i]; return !mp.has(t.key) && !mp.blur })
        if (!off && !es.some(x => m.doneBy(i, x.call, x.from) === 2)) return { ok: false, why: `不公平：${label(t)} 一直（可能）做得到，圈裡沒有做` }
      } else {
        const chance = es.some(x => x.call.sel.includes(u.outcome) || x.call.sel.includes(null))
        if (chance && !es.some(x => x.end.outcome === u.outcome)) return { ok: false, why: `不公平：${label(t)} 一直有機會是 ${u.outcome}，卻沒有發生過` }
      }
    }
  }
  return { ok: true }
}

// 給測試和對答案用：把 mustRun 判斷出來的「指出哪一筆」和名字的個數拿出來看
export function describe(batch, options, range) {
  const { m } = graphFor(batch, options, range, 'c', [], [])
  return { each: m.must.map(u => u.each), touch: Object.fromEntries([...m.opm.values()].map(x => [x.key, { touch: x.touch, sure: x.sure }])), loose: m.must.map(u => u.loose), names: [...m.pools.values()].flatMap(p => p.all).map(v => decInt(v) ?? v), timed: m.timed, compress: m.compress, G: m.G, stored: m.stored, startNows: m.startNows(), named: [...m.groups].filter(([, g]) => g.named && !g.text).map(([s]) => s) }
}

// 只給 fuzz 和測試用
export const internals = { Graph, Judge, graphFor, forCombos, toCex }
