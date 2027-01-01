// 狀態模型的獨立窮舉驗算（只依 semantics.md §1–§6 和 format.md 寫成）。
//
// 結構：
//   Shape    只看規格寫了什麼：碰到哪些主體、和主張相關的有哪些（§6）、該寫 per 而沒寫的、建立主體寫錯的。不走狀態。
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
//   種類 'N:<名詞>' 的主體用那個名詞的值認。不由操作建立的一開始就全部都在，圖裡最多放 counts 個，碰到時才放進來；沒放進來的看 farKind。
//
// 三值邏輯：true / false / UNK。UNK 也是「不知道」的值。

import { flatten, memberPath, reached, statesIn } from './lifecycle.mjs'
import { SET_OF, isOdd, kindOf, oddClaim, oddInitial, oddNoun, oddSpec, oddType, readable } from './known.mjs'
import { HUGE, classes, fits, howMany as countWords, sigOf, textType, words } from './text.mjs'

export const UNK = Object.freeze({ unknown: true })
const NOONE = '\u0000noone' // each 列了主體，這次呼叫卻沒有那一種主體：不是任何一件事
const OTHER = '\u0000other' // 「從來沒有出現過的名字」的代表，見 things()
const TICK_DEFAULT = 1
const SMALL_RANGE = 64
const ISO = /^\d{4}-\d\d-\d\dT/
// 當成識別值的整數照名字處理（§5.1）：內部寫成 "\u0001<組>:<數>"，和文字的名字走同一套程式；輸出、讀進反例時換回整數
const INT = /^\u0001([^:]*):(-?\d+)$/
const decInt = v => { const m = typeof v === 'string' ? INT.exec(v) : null; return m ? Number(m[2]) : null }

// 小數讀進來時換成帶 scale 的 integer（known.mjs 的 readable），值是 JavaScript 的數，所以 5.0 和 5 就是同一個（D587）。一格是 10^-scale
const inGrid = (v, t) => t?.scale ? Number.isFinite(v) && Number(v.toFixed(t.scale)) === v : Number.isInteger(v)
const howManyIn = (lo, hi, t) => t?.scale ? Math.round((hi - lo) * 10 ** t.scale) + 1 : hi - lo + 1
const gridFrom = (lo, hi, t) => Array.from({ length: howManyIn(lo, hi, t) }, (_, i) => t?.scale ? Number((lo + i / 10 ** t.scale).toFixed(t.scale)) : lo + i)
// 一個數旁邊要試的：整數的上下各一；寫的是小數時，兩邊最近的整數；型別是小數時再加上下一格
const around = (v, t) => t?.scale ? [v - 1, v - 10 ** -t.scale, v, v + 10 ** -t.scale, v + 1].map(x => Number(x.toFixed(t.scale))) : Number.isInteger(v) ? [v - 1, v, v + 1] : [Math.floor(v), Math.ceil(v)]
const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k)
const isUnk = v => v === UNK || (v !== null && typeof v === 'object' && v.unknown === true)
const same = (a, b) => a === b || (typeof a === 'object' && typeof b === 'object' && JSON.stringify(a) === JSON.stringify(b))
const uniq = xs => [...new Set(xs)]
const sum = xs => xs.reduce((a, b) => a + b, 0)
// 一格的長度可以是 3600 ÷ 7 秒這種除不盡的：差一點點的當成整數，差得多的是 NaN
const whole = v => { const n = Math.round(v); return Math.abs(v - n) <= 1e-6 * Math.max(1, Math.abs(v) / 1e4) ? n : NaN }
class BadRange extends Error {} // 呼叫的人給的範圍不能用

export function parseDuration(s) {
  if (typeof s === 'number') return s
  const m = /^(-)?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(s)
  if (!m) throw new Error(`看不懂的期間：${s}`)
  const n = i => Number(m[i] ?? 0)
  return (m[1] ? -1 : 1) * (n(2) * 604800 + n(3) * 86400 + n(4) * 3600 + n(5) * 60 + n(6))
}

// ───────────────────────────── 預算 ─────────────────────────────
// 時間和記憶體的上限。用完時丟 Exhausted，truth 接住之後回報沒有走完（complete: false），不當掉，也不當成有結論。
// 記憶體用估的位元組算（字串長度加固定的大小），同一份規格每次都停在同一個地方。
class Exhausted extends Error {}
const MAX_BYTES = 6e8
let BUD = null
const newBudget = r => ({ hard: Math.min(globalThis.DEADLINE ?? Infinity, r?.maxMs != null ? performance.now() + r.maxMs : Infinity), bytes: 0, max: r?.maxBytes ?? MAX_BYTES, n: 0, end: Infinity })
function spend(bytes = 0) {
  const b = BUD
  if (!b) return
  b.bytes += bytes
  if (b.bytes > b.max) throw new Exhausted('記憶體用完')
  if ((++b.n & 63) === 0 && performance.now() > b.end) throw new Exhausted('時間用完')
}
// 展開圖用剩下時間的 7 成，留下來的給判斷：展開到一半的圖也可能已經有確定的反例
function phase(name) { if (BUD) { const now = performance.now(); BUD.end = name === 'graph' && Number.isFinite(BUD.hard) ? now + Math.max(0, BUD.hard - now) * 0.7 : BUD.hard } }

function* product(lists, i = 0, acc = []) {
  if (i === lists.length) { spend(); yield acc.slice(); return }
  for (const v of lists[i]) { acc.push(v); yield* product(lists, i + 1, acc); acc.pop() }
}

// ───────────────────────────── Shape：只看規格寫了什麼，不走狀態 ─────────────────────────────
// 一律看整份規格，和 range.only 放了什麼無關（format.md「操作碰到哪幾種主體…照整份規格看」）。
// info：每一個操作讀到、改到什麼；cone：和主張相關的（§6）；undeclared：該寫 per 而沒寫的（§1.1）；problems：建立主體寫錯的（format.md）。

const CLAIM_PARTS = ['assume', 'when', 'assert', 'after', 'until', 'never']

const slotNoun = s => s[0] === 'n' ? s.slice(2) : s.slice(2, s.lastIndexOf('/')) // 位置屬於哪一個名詞、哪一份清單
class Shape {
  constructor(batch) {
    this.batch = batch
    this.nouns = new Map(); this.ops = new Map(); this.lcs = new Map(); this.lcRaw = new Map(); this.rules = []
    this.preds = new Map(); this.forms = new Map(); this.claims = new Map()
    const per = d => d.per?.nounId === undefined ? d : { ...d, per: { noun: d.per.nounId } } // 17 章的寫法是 nounId，這裡一直用 noun
    for (const { kind, data } of batch) {
      if (kind === 'noun') this.nouns.set(data.key, per(data))
      else if (kind === 'operation') this.ops.set(data.key, data)
      else if (kind === 'lifecycle') { this.lcs.set(data.key, per(flatten(data))); this.lcRaw.set(data.key, data) } // 合成的先攤平成一張狀態圖
      else if (kind === 'rule') {
        this.rules.push(data)
        const x = data.expression ?? {}
        for (const [k, p] of Object.entries(x.predicates ?? {})) this.preds.set(k, p.predicate)
        for (const [k, f] of Object.entries(x.formulas ?? {})) this.forms.set(k, f.expression)
        for (const [k, c] of Object.entries(x.claims ?? {})) this.claims.set(k, c)
      }
    }
    this.nowKey = [...this.nouns.values()].find(n => n.outside === 'increasing')?.key ?? null
    this.lcKeys = [...this.lcs.keys()]
    this.allOps = [...this.ops.values()]
    this.changed = new Set(this.allOps.flatMap(op => op.outcomes).flatMap(o => o.changes ?? []))
    // 存下來的名詞（§1.1）：在某個結果的 changes 裡，或寫了 initial、outside。
    this.storedAll = new Set([...this.nouns.values()].filter(n => n.outside !== 'increasing' && (this.changed.has(n.key) || has(n, 'initial') || n.outside)).map(n => n.key))
    // 哪些事件由操作觸發：只留一部分操作時，被拿掉的操作觸發的事件不會變成環境事件
    this.triggered = new Set(this.allOps.flatMap(o => o.outcomes).flatMap(o => o.events ?? []).map(e => `${e.lifecycleId}\u0000${e.event}`))
    this.compileKinds()
    this.compileInfo()
    this.compileFlow()
  }

  // ── fresh 的分組（§1.1「怎麼算同一組」）──
  // 位置：純量名詞 'n:<key>'、清單欄位 'f:<清單>/<欄位>'。只有值原封不動流過去的才連：effect 存進去的，和 ref 與它指的識別欄位。
  // 比較、決策表的格子、with、主張都不看。一律看整份規格，和主張相不相關、range.only 放了什麼無關。
  compileFlow() {
    const up = new Map()
    const find = x => { while (up.get(x) !== x) x = up.get(x); return x }
    const union = (a, b) => { if (up.has(a) && up.has(b)) up.set(find(a), find(b)) }
    const types = new Map(), add = (slot, t) => { up.set(slot, slot); types.set(slot, this.type(t)) }
    for (const n of this.nouns.values()) {
      const t = this.nounType(n.key)
      if (t?.type !== 'list') add(`n:${n.key}`, t); else for (const [f, ft] of Object.entries(t.fields)) add(`f:${n.key}/${f}`, ft)
    }
    for (const [slot, t] of types) if (t?.type === 'ref') union(slot, `f:${t.list}/${this.nounType(t.list).identity}`)
    // 一個運算式的值可能原封不動來自哪裡：slots 位置、lists 整份清單、records 一筆一筆寫出來的。算出來的、固定的值都沒有來源。
    // hide：這次呼叫的參數和挑的值，讀到的是傳進來的，不沿它的 definedBy 看
    const from = (x, al, hide, z = { slots: [], lists: [], records: [] }, depth = 0) => {
      if (depth > 50 || x === null || x === undefined || typeof x !== 'object') return z
      const go = y => from(y, al, hide, z, depth + 1)
      if (x.op === 'if') { go(x.then); go(x.else) } else if (['min', 'max', 'coalesce'].includes(x.op)) (x.args ?? []).forEach(go) // 結果就是其中一個值（D572 (1)）
      else if (x.op || x.literal || x.absent) return z
      else if (x.formula !== undefined) go(this.forms.get(x.formula))
      else if (x.predicate !== undefined) go(this.preds.get(x.predicate))
      else if (x.record) z.records.push(x.record)
      else if (x.field !== undefined) z.slots.push(`f:${al[x.of]}/${x.field}`)
      else if (x.noun !== undefined) {
        if (this.nounType(x.noun)?.type === 'list') z.lists.push(x.noun); else z.slots.push(`n:${x.noun}`)
        const d = this.nouns.get(x.noun)?.definedBy
        if (d && !hide.has(x.noun)) go(d.formula !== undefined ? this.forms.get(d.formula) : this.preds.get(d.predicate))
      }
      return z
    }
    for (const m of this.info.values()) for (const { outcome, noun, x } of m.sets) {
      const hide = new Set([...m.params, ...(m.outcomes.find(o => o.key === outcome)?.choices ?? []).map(c => c.noun)])
      const put = (slot, y, al) => { for (const q of from(y, al, hide).slots) union(slot, q) }
      if (!x.edit) {
        put(`n:${noun}`, x, {})
        for (const l of from(x, {}, hide).lists) for (const f of Object.keys(this.nounType(noun)?.fields ?? {})) union(`f:${noun}/${f}`, `f:${l}/${f}`) // 整份存的，同名的欄位各自連
        continue
      }
      for (const [f, y] of Object.entries(x.edit.change?.set ?? {})) put(`f:${noun}/${f}`, y, { [x.edit.change.as]: noun })
      for (const y of x.edit.add ?? []) for (const r of from(y, {}, hide).records) for (const [f, w] of Object.entries(r)) put(`f:${noun}/${f}`, w, {})
    }
    this.flow = new Map([...up.keys()].map(k => [k, find(k)]))
    this.flowSlots = new Map()
    for (const [k, r] of this.flow) { if (!this.flowSlots.has(r)) this.flowSlots.set(r, []); this.flowSlots.get(r).push(k) }
    // 有用得完的 fresh 挑的那幾組：要記「以前挑過的」，用掉它的值的事都要看
    this.finiteFlows = new Set(this.allOps.flatMap(o => o.outcomes).flatMap(o => o.choices ?? []).filter(c => c.fresh && this.runsOut(c.noun)).map(c => this.flowN(c.noun)))
  }
  flowN(n) { return this.flow.get(`n:${n}`) }
  // 型別的值用不用得完（§1.1）：enum、boolean，和 min、max 都有寫的整數；ref 看它指的識別欄位。其他都當成用不完
  runsOut(n) { return this.howMany(n) < Infinity }
  howMany(n) { // 一共有幾個值
    const t = this.base(this.nounType(n))
    return t?.type === 'enum' ? t.more ?? uniq(t.values).length : t?.type === 'boolean' ? 2 : t?.type === 'integer' && t.min != null && t.max != null ? howManyIn(Number(t.min), Number(t.max), t) : Infinity
  }
  // §6 第 8 點：操作 m 用 fresh 挑、會用完的那幾組
  finitePicks(m) { return new Set(m.outcomes.flatMap(o => o.choices ?? []).filter(c => c.fresh && this.runsOut(c.noun)).map(c => this.flowN(c.noun))) }
  // 那一組裡的東西：存下來的名詞（整份清單也算）、名詞指出來的主體種類
  flowParts(g) {
    const slots = this.flowSlots.get(g) ?? [], names = slots.filter(x => x[0] === 'n').map(x => x.slice(2))
    return { nouns: uniq(slots.map(x => x[0] === 'n' ? x.slice(2) : x.slice(2, x.lastIndexOf('/')))).filter(n => this.storedAll.has(n)), kinds: names.map(n => `N:${n}`).filter(k => this.kinds.has(k)) }
  }
  // 會把那一組的值用掉（或存進去、建立時用掉）的操作（§6 第 8 點）
  drainsIn(m, g) { const p = this.flowParts(g); return this.picksIn(m, g) || m.outcomes.some(o => (o.changes ?? []).some(n => p.nouns.includes(n)) || (o.creates && p.kinds.includes(this.kindOfLc(o.creates)))) }
  // 用不完的 fresh，被別的操作先挑走會有差別的那幾個挑值（§5.1、§6 第 8 點，D585 (4)(5)）：主張是 recoverability，或挑的值有 choices 的限制
  // reach：reachability 也算（§5.1「fresh 挑不到的名字也要試」的「什麼時候試」）
  openPicks(claim, m, reach = false) { return m.outcomes.flatMap(o => (o.choices ?? []).filter(c => c.fresh && !this.runsOut(c.noun) && (claim.kind === 'recoverability' || (reach && claim.kind === 'reachability') || m.exprs.some(e => e.at === o.key))).map(c => c.noun)) }
  // 用不完的值照哪一類避開：文字和 enum 一類（照字面比，不看型別，D587 (1)），其他照型別
  freshKind(t) { t = this.base(t); return t?.sig !== undefined || t?.type === 'enum' ? 'text' : t?.type }
  // 操作 m 會不會用掉一個 kind 類的值：用 fresh 挑、放進清單的識別欄位（lists 是要看哪幾份）、當成建立的主體的名字
  usesUp(m, kind, lists) {
    return m.outcomes.some(o => (o.choices ?? []).some(c => c.fresh && this.freshKind(this.nounType(c.noun)) === kind) || (o.creates && (k => k?.[0] === 'N' && this.freshKind(this.nounType(k.slice(2))) === kind)(this.kindOfLc(o.creates)))) ||
      m.sets.some(s => lists(s.noun) && this.putsId(s, kind).length > 0)
  }
  // 一個 effect 放進清單識別欄位的式子；整份換掉的是 null。只移除、或改別的欄位的不算
  putsId(s, kind) {
    const t = this.nounType(s.noun)
    if (t?.type !== 'list' || !t.identity || this.freshKind(t.fields[t.identity]) !== kind) return []
    if (!s.x.edit) return [null]
    return [...(s.x.edit.add ?? []).map(r => r.record?.[t.identity] ?? null), ...(has(s.x.edit.change?.set, t.identity) ? [s.x.edit.change.set[t.identity]] : [])]
  }
  // fresh 挑的名詞 x 有沒有地方拿去比（§5.1「有沒有比」）：從它開始追到存進去的每一個名詞和欄位，只有原封不動存過去的不算，其他地方讀到都算。只看和主張有關的
  compared(claim, x) {
    this.seenCmp ??= new Map()
    if (!this.seenCmp.has(claim)) this.seenCmp.set(claim, new Map())
    const old = this.seenCmp.get(claim)
    if (old.has(x)) return old.get(x)
    const c = this.cone(claim), ops = [...this.info.values()].filter(m => c.ops.has(m.key)), at = new Set([`挑 ${x}`]) // 挑 x：操作裡挑的那一個；n:、f: 是存下來的
    let hit = false
    const picks = (m, out) => new Set(m.outcomes.filter(o => out === undefined || o.key === out).flatMap(o => (o.choices ?? []).filter(q => q.fresh).map(q => q.noun)))
    const slot = (y, al, hide, mine) => y.field !== undefined ? `f:${al[y.of]}/${y.field}` : hide?.has(y.noun) ? (mine?.has(y.noun) ? `挑 ${y.noun}` : null) : `n:${y.noun}`
    const whole = n => this.nounType(n)?.type === 'list' ? Object.keys(this.nounType(n).fields).map(f => `f:${n}/${f}`) : [`n:${n}`]
    const read = (e, al, hide, mine) => { if (e) this.visit(e, al, (y, a) => {
      if (y.field !== undefined && at.has(slot(y, a, hide, mine))) hit = true
      if (y.noun !== undefined && (hide?.has(y.noun) ? at.has(slot(y, a, hide, mine)) : whole(y.noun).some(s => at.has(s)))) hit = true
      if (y.happens) for (const k of Object.keys(y.happens.with ?? {})) if (at.has(`挑 ${k}`)) hit = true // with 比的是挑的那一個
    }) }
    // 存進 to 的式子：原封不動的把 to 加進去，其他的算比
    const store = (to, e, al, hide, mine, d = 0) => {
      if (d > 50 || e === null || e === undefined || typeof e !== 'object' || e.literal || e.absent) return
      const go = y => store(to, y, al, hide, mine, d + 1)
      if (e.op === 'if') { read(e.condition, al, hide, mine); go(e.then); go(e.else) } else if (e.op === 'coalesce') e.args.forEach(go)
      else if (e.record) for (const y of Object.values(e.record)) go(y)
      else if (e.field !== undefined || (e.noun !== undefined && (hide?.has(e.noun) || !this.nouns.get(e.noun)?.definedBy))) {
        if (e.noun !== undefined && !hide?.has(e.noun) && this.nounType(e.noun)?.type === 'list') { for (const s of whole(e.noun)) if (at.has(s)) at.add(`f:${to}/${s.slice(s.lastIndexOf('/') + 1)}`) } else if (at.has(slot(e, al, hide, mine))) at.add(to)
      } else read(e, al, hide, mine)
    }
    for (let n = -1; !hit && n !== at.size;) {
      n = at.size
      for (const m of ops) for (const s of m.sets) if (c.nouns.has(s.noun)) {
        const hide = new Set([...m.params, ...(m.outcomes.find(o => o.key === s.outcome)?.choices ?? []).map(q => q.noun)]), mine = picks(m, s.outcome), t = this.nounType(s.noun)
        if (!s.x.edit) { store(t.type === 'list' ? s.noun : `n:${s.noun}`, s.x, {}, hide, mine); continue }
        const { remove, change, add } = s.x.edit
        if (remove?.where) read(remove.where, { [remove.as]: s.noun }, hide, mine)
        if (change) { if (change.where) read(change.where, { [change.as]: s.noun }, hide, mine); for (const [f, y] of Object.entries(change.set)) store(`f:${s.noun}/${f}`, y, { [change.as]: s.noun }, hide, mine) }
        for (const r of add ?? []) if (r.record) for (const [f, y] of Object.entries(r.record)) store(`f:${s.noun}/${f}`, y, {}, hide, mine); else read(r, {}, hide, mine)
        // 識別欄位會存進別的來源的值時算：可能和挑過的重複
        if (t.identity && at.has(`f:${s.noun}/${t.identity}`) && this.putsId(s, this.freshKind(t.fields[t.identity])).some(y => !(y?.noun !== undefined && mine.has(y.noun)))) hit = true
      }
    }
    for (const m of ops) for (const e of m.exprs) if (e.set === undefined) read(e.x, e.al, e.hide, e.at === undefined ? null : picks(m, e.at))
    for (const e of this.envs) if (c.lcs.has(e.lc)) for (const y of e.exprs) read(y, {}, null, null)
    for (const k of CLAIM_PARTS) if (claim[k]) read(claim[k], {}, null, null)
    // 用它指出主體、有 ref 指到它
    if (this.kinds.has(`N:${x}`) && ops.some(m => m.touch.includes(`N:${x}`))) hit = true
    const refs = [...[...c.nouns].flatMap(n => this.refLists(n)), ...ops.flatMap(m => m.refLists)]
    if (refs.some(l => at.has(`f:${l}/${this.nounType(l).identity}`))) hit = true
    old.set(x, hit)
    return hit
  }
  // §5.3「編號被看不到的地方用掉時」（D585 (6)(7)、整數 D587 (7)）：fresh 避開的不分哪一組，相關的操作卻只放同一組的
  hiddenIds(claim) { return ['text', 'integer'].some(kind => this.hiddenKind(claim, kind)) }
  hiddenKind(claim, kind) {
    const c = this.cone(claim), ops = [...this.info.values()].filter(m => c.ops.has(m.key)), isText = n => this.freshKind(this.nounType(n)) === kind
    const idText = n => { const t = this.nounType(n); return t?.type === 'list' && !!t.identity && this.freshKind(t.fields[t.identity]) === kind }
    if (ops.some(m => this.openPicks(claim, m).some(x => isText(x) && this.compared(claim, x)))) {
      // 和主張無關的操作；相關的操作放進無關的清單的，值不是這次用 fresh 挑的也看不到
      for (const m of this.info.values()) if (c.ops.has(m.key) ? m.sets.some(s => !c.nouns.has(s.noun) && this.putsId(s, kind).some(y => !(y?.noun !== undefined && m.outcomes.some(o => o.key === s.outcome && (o.choices ?? []).some(q => q.fresh && q.noun === y.noun))))) : this.usesUp(m, kind, () => true)) return true
    } else if (claim.kind !== 'reachability') return false
    // 一開始有哪些編號不知道：沒有寫起始值、free 的，和相關的操作改了、沒有寫改成什麼的清單
    if (!ops.some(m => m.outcomes.some(o => (o.choices ?? []).some(q => q.fresh && isText(q.noun) && !this.runsOut(q.noun) && this.compared(claim, q.noun))))) return false
    return [...this.nouns.values()].some(n => idText(n.key) && !n.definedBy && this.storedAll.has(n.key) && !c.nouns.has(n.key) && (!has(n, 'initial') || n.outside === 'free' || ops.some(m => m.outcomes.some(o => (o.changes ?? []).includes(n.key) && !m.sets.some(s => s.outcome === o.key && s.noun === n.key)))))
  }
  picksNoun(m, x) { return m.outcomes.some(o => (o.choices ?? []).some(c => c.fresh && c.noun === x)) }
  picksIn(m, g) { return m.outcomes.some(o => (o.choices ?? []).some(c => c.fresh && this.flowN(c.noun) === g)) }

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
      if (id === null || !this.storedAll.has(n.key)) continue
      this.nounKind.set(n.key, id); get(id).nouns.push(n.key)
    }
    for (const op of this.allOps) for (const o of op.outcomes) if (o.creates) { const id = this.kindOfLc(o.creates); if (id) get(id).made = true }
  }

  // ── 每一個操作讀到、改到什麼 ──
  compileInfo() {
    this.info = new Map(); this.envs = []
    for (const op of this.allOps) {
      this.info.set(op.key, {
        key: op.key, params: (op.params ?? []).filter(p => p !== this.nowKey), hasNow: (op.params ?? []).includes(this.nowKey), outcomes: op.outcomes,
        exprs: [], sets: [], musts: [], // exprs：{ x, al, perm, hide, set?, outcome? }，hide 是被參數、挑的值蓋過的名詞（§1.1）；sets：{ outcome, noun, x }；musts：mustRun 的錨點
      })
    }
    const evs = new Map()
    for (const r of this.rules) for (const a of r.anchors ?? []) {
      if (a.lifecycleId !== undefined && a.kind === 'condition') {
        const k = `${a.lifecycleId}\u0000${a.event}`
        if (!evs.has(k)) evs.set(k, [])
        evs.get(k).push(a.predicate === undefined ? null : { predicate: a.predicate }) // null：只有文字
        continue
      }
      const m = this.info.get(a.operationId)
      if (!m) continue
      // 讀到同名的參數，讀的是傳進來的值，和存著的那一份無關。條件在挑之前算，所以挑的值只蓋過 choices 的限制和那個結果的 effect。
      // 「現在」是例外：列在參數也永遠是目前的時間（m.params 裡沒有它）
      const hide = new Set(m.params), picked = new Set([...m.params, ...(m.outcomes.find(o => o.key === a.outcome)?.choices ?? []).map(c => c.noun)])
      if (a.kind === 'condition' || a.kind === 'permission') {
        if (a.predicate !== undefined) m.exprs.push({ x: { predicate: a.predicate }, al: {}, perm: a.kind === 'permission', hide, cond: true })
        else if (a.outcome === undefined && r.decisionTable) for (const i of r.decisionTable.inputs ?? []) m.exprs.push({ x: this.inputExpr(i), al: {}, perm: false, hide, cond: true, cells: r.decisionTable.rules.map(q => q.when?.[i]).filter(c => c !== undefined) })
      } else if (a.kind === 'choice') m.exprs.push({ x: { predicate: a.predicate }, al: {}, perm: false, hide: picked, at: a.outcome })
      else if (a.kind === 'mustRun') m.musts.push(a)
      else if (a.kind === 'effect') for (const e of r.expression?.effects ?? []) if (e.outcome === a.outcome) for (const [n, v] of Object.entries(e.set)) {
        m.sets.push({ outcome: e.outcome, noun: n, x: v })
        for (const y of this.setExprs(n, v)) m.exprs.push({ ...y, perm: false, hide: picked, set: n, outcome: e.outcome })
      }
    }
    for (const l of this.lcs.values()) for (const event of uniq(Object.values(l.states).flatMap(s => Object.keys(s.on ?? {})))) {
      const k = `${l.key}\u0000${event}`
      if (this.triggered.has(k)) continue
      const e = { lc: l.key, event, conds: evs.get(k) ?? [] }
      e.exprs = e.conds.filter(Boolean)
      const t = this.touchOf(e.exprs.map(x => ({ x, al: {} })))
      const own = this.kindOfLc(l.key)
      if (own) t.kinds.add(own)
      // 兩種以上沒有參數可以指出來，或讀到不知道屬於誰的名詞：只算可能做得到（§1.3）
      e.touch = [...t.kinds]; e.sure = e.touch.length <= 1 && !t.vague
      this.envs.push(e)
    }
    for (const m of this.info.values()) this.compileTouch(m)
  }
  // 一些運算式讀到的主體；vague = 讀到有操作會改、又沒寫屬於誰的名詞
  touchOf(exprs) {
    const kinds = new Set(); let vague = false
    const noun = k => { if (this.nounKind.has(k)) kinds.add(this.nounKind.get(k)); else if (this.changed.has(k) && this.nouns.get(k)?.per === undefined) vague = true }
    for (const { x, al, hide } of exprs) this.visit(x, al, y => {
      if (y.noun !== undefined) noun(y.noun)
      if (y.op && y.list !== undefined) noun(y.list)
      if (y.state) { const q = this.kindOfLc(y.state.lifecycleId); if (q) kinds.add(q) } // 只讀到狀態也算（§1.3）
    }, hide)
    return { kinds, vague, noun, get isVague() { return vague } }
  }
  // 一次呼叫會碰到的主體（§1.3）：touch 種類；mades 這個操作建立的種類；idBy 哪個參數或挑的值指出來；sure 知不知道是哪一對、有沒有碰到別種
  compileTouch(m) {
    const t = this.touchOf(m.exprs), ks = t.kinds
    m.mades = new Set()
    for (const o of m.outcomes) {
      for (const n of o.changes ?? []) t.noun(n)
      for (const e of o.events ?? []) { const k = this.kindOfLc(e.lifecycleId); if (k) ks.add(k) }
      if (o.creates) { const k = this.kindOfLc(o.creates); if (k) { ks.add(k); m.mades.add(k) } }
    }
    m.refLists = [...m.params, ...m.outcomes.flatMap(o => o.choices ?? []).filter(c => !c.fresh).map(c => c.noun)].map(p => this.nounType(p)).filter(q => q?.type === 'ref').map(q => q.list)
    for (const l of m.refLists) t.noun(l) // ref 參數和不是 fresh 的 ref 挑值，要看那份清單現在有哪幾筆
    m.touch = [...ks]
    m.idBy = {}
    for (const k of m.touch) if (k[0] === 'N') {
      const n = k.slice(2)
      if (m.params.includes(n)) m.idBy[k] = { param: n }
      else if (m.outcomes.some(o => (o.choices ?? []).some(c => c.noun === n))) m.idBy[k] = { choice: n }
    }
    const rest = m.touch.filter(k => !m.mades.has(k)), loose = rest.filter(k => !m.idBy[k])
    m.sure = (rest.length <= 1 || loose.length === 0) && !t.isVague
    // 碰到一種（不是這次建立的）主體，又用參數去找整個系統一份的清單裡的一筆，這種主體卻看不出是哪一個：沒有寫是哪一個名詞，或寫了、這個操作沒有給（§1.3，D572 (2)）。
    // 寫了、有給，只是這一次的值是「沒有」：m.seeks，那一次才不知道
    if (rest.length) {
      const picks = m.outcomes.flatMap(o => (o.choices ?? []).map(c => ({ ...c, out: o.key }))), blind = rest.some(k => !m.idBy[k])
      // 整個系統一份：寫了 "system"，或沒有操作會改、所以不用寫 per（D572 (4)）。參數自己是清單的不算
      const system = l => this.nouns.has(l) && !m.params.includes(l) && !picks.some(c => c.noun === l) && (this.nouns.get(l).per === 'system' || (this.nouns.get(l).per === undefined && !this.changed.has(l)))
      m.seeks = false
      const anew = c => c.fresh && !this.runsOut(c.noun) && !this.base(this.nounType(c.noun))?.odd // 一定和用過的都不同；用得完的只避開同一組，算不出有幾個值的也照算
      for (const p of uniq([...m.params, ...picks.filter(c => !anew(c)).map(c => c.noun)])) { // 挑的值和參數一樣，用不完的 fresh 除外（D572 (3)）
        const uses = perm => m.exprs.some(e => { let h = false; if (e.perm === perm) this.visit(e.x, e.al, y => { if (y.noun === p) h = true }); return h })
        if (!uses(false) && uses(true)) continue // 只有 permission 讀到：那是做的人
        const t2 = this.nounType(p)
        let hit = t2.type === 'ref' && system(t2.list)
        // 一個比較的一邊讀到參數（清單參數是它那一筆的欄位），另一邊讀到清單的識別欄位或 ref 欄位；相等、比大小都算，中間經過 if、公式、record 也算（in、contains、集合運算、決策表的輸出這裡都沒有做，和主張有關時一律沒有查完）
        const reads = (x, al, hide, test) => { let h = false; this.visit(x, al, (y, a) => { if (test(y, a)) h = true }, hide); return h }
        for (const e of m.exprs) if (!e.perm && (m.params.includes(p) || (e.hide?.has(p) && picks.some(c => c.noun === p && !anew(c) && (e.at ?? e.outcome) === c.out)))) this.visit(e.x, e.al, (y, a) => {
          if (!['eq', 'neq', 'lt', 'lte', 'gt', 'gte'].includes(y.op)) return
          const mine = z => reads(z, a, null, (w, al) => w.noun === p || (w.op && w.list === p) || (w.field !== undefined && al[w.of] === p))
          const row = z => reads(z, a, null, (w, al) => w.field !== undefined && system(al[w.of]) && (this.nounType(al[w.of])?.identity === w.field || this.type(this.nounType(al[w.of])?.fields?.[w.field])?.type === 'ref'))
          for (const [l, r] of [y.args, [y.args[1], y.args[0]]]) if (mine(l) && row(r)) hit = true
        })
        if (hit) { m.seeks = true; if (blind) m.sure = false }
      }
    }
  }

  // ── 主張 ──
  // 主張直接讀到的名詞、Lifecycle，和 happens 的操作（沿定義讀到也算）
  reads(claim) {
    const nouns = new Set(), lcs = new Set(), ops = new Set()
    for (const k of CLAIM_PARTS) if (claim[k]) this.visit(claim[k], {}, y => {
      if (y.noun !== undefined) nouns.add(y.noun)
      if (y.op && y.list !== undefined) nouns.add(y.list)
      if (y.state) lcs.add(y.state.lifecycleId)
      if (y.happens) ops.add(y.happens.operationId)
    })
    return { nouns, lcs, ops }
  }
  // 主張讀到的主體；for 列了指出主體的名詞，就是那一種
  directKinds(claim) {
    const { nouns, lcs } = this.reads(claim), ks = new Set()
    for (const n of nouns) if (this.nounKind.has(n)) ks.add(this.nounKind.get(n))
    for (const l of lcs) { const q = this.kindOfLc(l); if (q) ks.add(q) }
    for (const n of claim.for ?? []) if (this.kinds.has(`N:${n}`)) ks.add(`N:${n}`)
    return ks
  }
  // 主張說的是哪幾種主體（§2）：讀到的；讀到的都是整個系統的，看 happens 的操作碰到誰
  about(claim) {
    const ks = this.directKinds(claim)
    if (!ks.size) for (const o of this.reads(claim).ops) for (const k of this.info.get(o)?.touch ?? []) ks.add(k)
    return [...ks]
  }
  // 篩掉的保證裡，可能永遠做不完的（§6）：只看寫法，期限是 0，或有 within 而且 each 列了有無限多個值的參數，或沒有操作建立、又有無限多個的主體。ref 只能是現在有的一筆，不算
  endless(claim) {
    const c = this.cone(claim), many = p => { const t = this.nounType(p); return ['text', 'instant', 'duration', 'list'].includes(t?.type) || (t?.type === 'integer' && (t.min == null || t.max == null)) }
    return [...this.info.values()].filter(m => !c.ops.has(m.key)).flatMap(m => m.musts.filter(a => a.within && (parseDuration(a.within) === 0 || (a.each ?? []).some(e => { if (typeof e === 'string') return many(e); const k = this.kindOfLc(e.lifecycleId); return k !== null && !this.kinds.get(k).made && this.kindSize(k) === Infinity }))).map(a => ({ operation: m.key, each: a.each ?? [] })))
  }
  // 有沒有 happens 出現在非正面的位置：它從成立變成不成立時，整個式子可能從不成立變成成立。判不出來的當成非正面
  negHappens(x, pos = true, seen = new Set()) {
    if (x === null || x === undefined || typeof x !== 'object') return false
    const inside = y => { let h = false; if (y) this.visit(y, {}, z => { if (z.happens) h = true }); return h }, go = (y, q = pos) => this.negHappens(y, q, seen)
    const follow = (map, k) => !seen.has(k) && this.negHappens(map.get(k), pos, new Set([...seen, k]))
    if (x.happens) return !pos
    if (x.op === 'all' || x.op === 'any') return x.args.some(y => go(y))
    if (x.op === 'not') return go(x.args[0], !pos)
    if (x.op === 'if') return inside(x.condition) || go(x.then) || go(x.else)
    if (x.op === 'exists') return go(x.where) || go(x.holds)
    if (x.op === 'forall') return go(x.where, !pos) || go(x.holds)
    if (x.op) return inside(x)
    if (x.predicate !== undefined) return follow(this.preds, x.predicate)
    if (x.formula !== undefined) return follow(this.forms, x.formula)
    const d = x.noun !== undefined ? this.nouns.get(x.noun)?.definedBy : null
    return d?.predicate !== undefined ? follow(this.preds, d.predicate) : d?.formula !== undefined ? follow(this.forms, d.formula) : inside(x)
  }
  // ── 名字的分組（§5.1）──
  // 位置（slot）= 純量名詞 'n:<key>' 或清單欄位 'f:<清單>/<欄位>'。互相比相等、互相存入、用 with 對上、ref 指到的，算同一組。
  // 文字全部是一組。整數的組要當成名字：裡面有清單的識別欄位或 fresh 挑的名詞、只拿來比 eq／neq 和存入、沒有任何一個同時寫上下限。
  // 只看現在問的這一條主張（D585 (7)）；沒有給就看全部
  links(claim) {
    const up = new Map(), types = new Map(), badS = new Set(), gapS = new Set(), firm = new Set(), lits = [], seeds = new Set() // gapS：和算出來的、會變的數比過，沒辦法用幾個數代表全部；firm：和不是互相存入的另一個位置比過，而且比得出來（用 with，或寫法相同）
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
    for (const [s, r] of this.flow) union(s, r) // 互相存入的，包括整份清單存的
    for (const op of this.allOps) for (const o of op.outcomes) for (const c of o.choices ?? []) if (c.fresh) seeds.add(`n:${c.noun}`)
    // 一個運算式的值可能直接來自哪些位置、哪些固定的值；bad = 算出來的
    const atoms = (x, al, depth = 0) => {
      const z = { slots: [], lits: [], bad: false }
      if (depth > 50 || x === null || typeof x !== 'object' || x.absent) return z
      const join = y => { z.slots.push(...y.slots); z.lits.push(...y.lits); z.bad ||= y.bad }
      if (x.literal) { const { type, value } = x.literal; if (value !== undefined && value !== null) z.lits.push(type === 'integer' ? Number(value) : value) }
      else if (x.op === 'if') { join(atoms(x.then, al, depth + 1)); join(atoms(x.else ?? null, al, depth + 1)) }
      else if (x.op === 'add' || x.op === 'sub') { // 全部是固定的數就算得出來，當成寫出來的（§5.1「2000 + 3000」）；可能的數太多就當成算出來的（strictness 第 71 列）
        const zs = x.args.map(y => atoms(y, al, depth + 1))
        let vs = [null]
        for (const y of zs) if (vs) vs = y.bad || y.slots.length || !y.lits.length || y.lits.some(v => typeof v !== 'number') ? null : uniq(vs.flatMap(a => y.lits.map(b => a === null ? b : x.op === 'add' ? a + b : a - b))).slice(0, 1001)
        if (vs && vs.length <= 1000) z.lits.push(...vs); else z.bad = true
      }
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
      if (a.bad || b.bad) for (const s of all) { badS.add(s); gapS.add(s) }
    }
    const slot = s => ({ slots: [s], lits: [], bad: false }), sigOf = s => this.base(types.get(s))?.sig ?? ''
    const meet = (a, b, any = false) => { for (const p of a.slots) for (const q of b.slots) if (this.flow.get(p) !== this.flow.get(q) && (any || sigOf(p) === sigOf(q))) { firm.add(p); firm.add(q) } } // 寫法不同的比相等一律不知道（D564 (5)），多試幾個值也一樣
    // 整份清單拿來比：可能是哪幾份，裡面每一個欄位各算一個比較（§5.1）
    const wholes = (x, d = 0) => {
      if (d > 50 || x === null || typeof x !== 'object') return []
      if (x.op === 'if') return [...wholes(x.then, d + 1), ...wholes(x.else ?? null, d + 1)]
      if (x.formula !== undefined) return wholes(this.forms.get(x.formula), d + 1)
      if (x.noun === undefined) return []
      const f = this.nouns.get(x.noun)?.definedBy?.formula
      return f !== undefined ? wholes(this.forms.get(f), d + 1) : this.nounType(x.noun)?.type === 'list' ? [x.noun] : []
    }
    const see = (x, al) => this.visit(x, al, (y, a) => {
      if (y.op === 'eq' || y.op === 'neq') {
        link(atoms(y.args[0], a), atoms(y.args[1], a)); meet(atoms(y.args[0], a), atoms(y.args[1], a))
        const ls = y.args.flatMap(z => wholes(z))
        for (const l of ls.slice(1)) for (const f of Object.keys(this.nounType(l).fields)) if (up.has(`f:${ls[0]}/${f}`)) { link(slot(`f:${ls[0]}/${f}`), slot(`f:${l}/${f}`)); meet(slot(`f:${ls[0]}/${f}`), slot(`f:${l}/${f}`)) }
      }
      else if (['lt', 'lte', 'gt', 'gte', 'add', 'sub'].includes(y.op)) {
        const zs = y.args.map(z => atoms(z, a))
        for (const z of zs) for (const s of z.slots) { badS.add(s); if (['add', 'sub'].includes(y.op) || zs.some(q => q !== z && (q.bad || q.slots.length))) gapS.add(s) }
        // 比大小也是比過，寫死的那個數和它有關（§1.1）；比大小不會連成一組。只拿來加減的數不算
        if (!['add', 'sub'].includes(y.op)) for (const [p, q] of [zs, [zs[1], zs[0]]]) for (const s of p.slots) for (const v of q.lits) lits.push([s, v])
      }
      else if (y.op === 'sum') for (const s of atoms(y.of, { ...a, [y.as]: y.list }).slots) { badS.add(s); gapS.add(s) }
      else if (y.happens) for (const [k, e] of Object.entries(y.happens.with ?? {})) { link(slot(`n:${k}`), atoms(e, a)); meet(slot(`n:${k}`), atoms(e, a), true) }
    })
    for (const x of [...this.preds.values(), ...this.forms.values()]) see(x, {})
    for (const c of claim ? [claim] : this.claims.values()) for (const k of ['assume', 'when', 'assert', 'after', 'until', 'never']) if (c[k]) see(c[k], {}) // 只算現在問的這一條（D585 (7)）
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
          if (y !== null && typeof y === 'object') for (const s of a.slots) { badS.add(s); for (const v of Object.values(y)) if (/^-?\d+$/.test(v)) lits.push([s, Number(v)]) }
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
    return { roots, types, badS, gapS, firm, lits, seeds }
  }
  // §6「哪些算相關」：反覆加，直到不再變多。
  // kinds 是主張說的和相關的名詞、Lifecycle 所屬的主體；hosts 另外加上相關的操作碰到的（不管透過哪一個名詞），建立它們的操作也相關
  cone(claim) {
    this.coneCache ??= new Map()
    if (this.coneCache.has(claim)) return this.coneCache.get(claim)
    // 用不完的 fresh「有沒有比」只看和主張有關的，有比的又會讓更多東西相關（第 8 點，D587 (13)），所以反覆算到不再變多
    for (const want = new Set(); ;) {
      const c = this.coneFrom(claim, want), n = want.size
      this.coneCache.set(claim, c)
      this.seenCmp?.delete(claim)
      for (const k of c.ops) if (this.info.has(k)) for (const x of this.askedPicks(claim, this.info.get(k), c)) if (!want.has(x) && this.compared(claim, x)) want.add(x)
      if (want.size === n) return c
    }
  }
  // 用不完的 fresh，有關的名詞現在存著什麼會影響答案的（§6 第 8 點，D587 (13)）：recoverability、reachability、挑的值有 choices 的限制，
  // 和其他 kind 指定了某個值、又和挑的值連成一組的：反例裡的值不能換成全新的
  askedPicks(claim, m, c) {
    const open = this.openPicks(claim, m, true)
    return [...open, ...m.outcomes.flatMap(o => (o.choices ?? []).filter(q => q.fresh && !this.runsOut(q.noun) && !open.includes(q.noun)).map(q => q.noun)).filter(x => this.pinned(claim, x, c))]
  }
  // 和 x 同一組的有沒有某一個特定的值：for、主張說的主體、不會變的名詞（fixed，或沒有操作改它、沒寫起始值的），和拿來比的寫死的整數。
  // 文字寫死的本來就避開（§1.1），不用看。相關的操作和環境事件比的整數也算：主張可能是透過它問的
  pinned(claim, x, c) {
    const ms = this.group(claim, x), ks = [...(claim.for ?? []), ...this.about(claim).filter(k => k[0] === 'N').map(k => k.slice(2))]
    if (ms.some(s => s[0] === 'n' && (ks.includes(s.slice(2)) || (this.storedAll.has(s.slice(2)) && !this.changed.has(s.slice(2)) && (this.nouns.get(s.slice(2)).outside || !has(this.nouns.get(s.slice(2)), 'initial')))))) return true
    if (this.base(this.nounType(x))?.type !== 'integer') return false
    let hit = false
    const at = (y, al, d = 0) => d > 20 || !y || typeof y !== 'object' ? false : y.field !== undefined ? ms.includes(`f:${al[y.of]}/${y.field}`) : y.noun !== undefined ? ms.includes(`n:${y.noun}`) || at(this.forms.get(this.nouns.get(y.noun)?.definedBy?.formula), al, d + 1) : y.formula !== undefined ? at(this.forms.get(y.formula), al, d + 1) : y.op === 'if' && (at(y.then, al, d + 1) || at(y.else, al, d + 1))
    const see = (e, al, hide) => this.visit(e, al, (y, a) => {
      if (['eq', 'neq'].includes(y.op) && y.args.some(z => at(z, a)) && y.args.some(z => !at(z, a))) hit = true
      // 拿去算、比大小：要的也是剛好某一個數（例如 last + 1 = 2），兩邊都是同一組的也算
      if (['add', 'sub', 'lt', 'lte', 'gt', 'gte'].includes(y.op) && y.args.some(z => at(z, a))) hit = true
      if (y.op === 'sum' && at(y.of, { ...a, [y.as]: y.list })) hit = true
      if (y.happens) for (const [k, z] of Object.entries(y.happens.with ?? {})) if (ms.includes(`n:${k}`) && !at(z, a)) hit = true
    }, hide)
    for (const k of CLAIM_PARTS) if (claim[k]) see(claim[k], {})
    for (const m of this.info.values()) if (c.ops.has(m.key)) for (const e of m.exprs) if (e.set === undefined || c.nouns.has(e.set)) { see(e.x, e.al, e.hide); if (e.cells && at(e.x, e.al)) hit = true }
    for (const e of this.envs) if (c.lcs.has(e.lc)) for (const y of e.exprs) see(y, {})
    return hit
  }
  // 和 fresh 挑的名詞 x 有關（同一組：比過、互相存入、with）的存下來的名詞和清單的欄位（§1.1）
  kin(claim, x) { return this.group(claim, x).filter(s => this.storedAll.has(slotNoun(s))) }
  group(claim, x) {
    this.kinCache ??= new Map()
    if (!this.kinCache.has(claim)) this.kinCache.set(claim, [...this.links(claim).roots.values()])
    return this.kinCache.get(claim).find(ms => ms.includes(`n:${x}`))
  }
  // 這個位置除了起始值，只會存進同一步用 fresh 挑的值：它存著的本來就都算以前挑過的
  onlyPicked(slot) {
    const n = slotNoun(slot), f = slot[0] === 'f' ? slot.slice(slot.lastIndexOf('/') + 1) : null, d = this.nouns.get(n)
    if (!has(d, 'initial') || d.outside === 'free') return false
    // 整數的起始值只有還存著時才避開，不另外記（D590），所以寫了起始值的要放；清單的識別欄位另外記著
    const t = this.nounType(n)
    if (this.base(f === null ? t : this.type(t.fields[f]))?.type === 'integer' && (f === null || f !== t.identity) && (f === null ? d.initial !== null : (d.initial ?? []).some(r => r[f] != null))) return false
    for (const m of this.info.values()) for (const o of m.outcomes) if ((o.changes ?? []).includes(n)) {
      const mine = new Set((o.choices ?? []).filter(c => c.fresh).map(c => c.noun)), sets = m.sets.filter(s => s.outcome === o.key && s.noun === n)
      const ok = x => x === undefined || x === null || !!x.absent || (x.op === 'if' ? ok(x.then) && ok(x.else) : x.literal ? x.literal.value === null : x.noun !== undefined && mine.has(x.noun))
      if (!sets.length || !sets.every(({ x }) => f === null ? !x.edit && ok(x) : x.edit && (x.edit.add ?? []).every(r => r.record && ok(r.record[f])) && ok(x.edit.change?.set?.[f]))) return false
    }
    return true
  }
  // want：有地方拿去比的、用不完的 fresh 挑的名詞
  coneFrom(claim, want) {
    const { nouns, lcs, ops } = this.reads(claim), kinds = new Set(this.about(claim)), hosts = new Set(kinds)
    // happens 在 eventually 的 assert 的非正面位置：時間往前走、做了有保證的事，都會讓它變成「沒有」，assert 可能因此成立
    if (claim.kind === 'eventually' && this.negHappens(claim.assert)) {
      for (const n of this.nouns.values()) if (n.outside === 'increasing') nouns.add(n.key)
      for (const m of this.info.values()) if (m.musts.length) ops.add(m.key)
    }
    const see = (x, al, hide) => this.visit(x, al, y => {
      if (y.noun !== undefined) nouns.add(y.noun)
      if (y.op && y.list !== undefined) nouns.add(y.list)
      if (y.state) lcs.add(y.state.lifecycleId)
    }, hide)
    const size = () => nouns.size + lcs.size + ops.size + kinds.size + hosts.size
    for (let before = -1; before !== size();) {
      before = size()
      for (const k of [...nouns]) if (this.nounKind.has(k)) kinds.add(this.nounKind.get(k))
      for (const k of [...lcs]) { const q = this.kindOfLc(k); if (q) kinds.add(q) }
      for (const k of kinds) hosts.add(k)
      for (const m of this.info.values()) {
        // 第 1、2 點
        if (m.outcomes.some(o => (o.changes ?? []).some(n => nouns.has(n)) || (o.events ?? []).some(e => lcs.has(e.lifecycleId)) || (o.creates && hosts.has(this.kindOfLc(o.creates))))) ops.add(m.key)
        if (!ops.has(m.key)) continue
        for (const k of m.touch) hosts.add(k)
        // 第 3、4 點
        for (const o of m.outcomes) for (const e of o.events ?? []) lcs.add(e.lifecycleId)
        for (const l of m.refLists) nouns.add(l)
        for (const e of m.exprs) if (e.set === undefined || nouns.has(e.set)) see(e.x, e.al, e.hide)
        // 第 5 點
        for (const o of m.outcomes) for (const n of o.changes ?? []) if (!nouns.has(n) && this.mayBreak(m, o, n)) nouns.add(n)
        // 第 6 點的後半：相關的操作會移除一筆（或整份換掉）、又有 ref 指到的清單，和那些 ref
        for (const o of m.outcomes) for (const n of o.changes ?? []) if (this.nounType(n)?.type === 'list' && this.mayDrop(m, o.key, n)) {
          const from = this.refsTo(n)
          if (from.length) for (const k of [n, ...from]) nouns.add(k)
        }
      }
      // 第 8 點：相關的操作用 fresh 挑一個用得完的型別 → 會把那一組的值用掉的也相關
      for (const g of new Set([...ops].flatMap(k => this.info.has(k) ? [...this.finitePicks(this.info.get(k))] : []))) {
        const parts = this.flowParts(g)
        for (const n of parts.nouns) nouns.add(n)
        for (const m of this.info.values()) if (this.picksIn(m, g) || m.outcomes.some(o => o.creates && parts.kinds.includes(this.kindOfLc(o.creates)))) ops.add(m.key)
      }
      // 用不完的，recoverability 或挑的值有 choices 的限制時也看（D585 (5)）：識別欄位在那一組的清單，不管有沒有地方拿去比都放
      for (const g of new Set([...ops].flatMap(k => this.info.has(k) ? this.openPicks(claim, this.info.get(k)).map(x => this.flowN(x)) : []))) {
        const parts = this.flowParts(g)
        for (const n of parts.nouns) if (this.nounType(n)?.type === 'list' && this.flow.get(`f:${n}/${this.nounType(n).identity}`) === g) nouns.add(n)
        for (const m of this.info.values()) if (this.picksIn(m, g) || m.outcomes.some(o => o.creates && parts.kinds.includes(this.kindOfLc(o.creates)))) ops.add(m.key)
      }
      // 有地方拿去比的，和它有關的名詞現在的值也要避開（§1.1），所以一起放；reachability 也是，走到目標之前可能一定要先占住那個值（D587 (13)）。
      // 只會存進挑來的值的，只問有沒有一種走法時不用放：挑過的本來就另外記著，文字的起始值是寫出來的、也一直避開，整數寫了起始值的照樣放（onlyPicked）；別的操作先挑走則可以不去做
      for (const k of [...ops]) if (this.info.has(k)) for (const x of want) if (this.picksNoun(this.info.get(k), x)) for (const s of this.kin(claim, x)) if (this.openPicks(claim, this.info.get(k)).includes(x) || !this.onlyPicked(s)) nouns.add(slotNoun(s))
      // 第 6 點的前半：相關的名詞存著的 ref 指的清單
      for (const n of [...nouns]) if (this.storedAll.has(n)) for (const l of this.refLists(n)) nouns.add(l)
      // 第 7 點
      for (const e of this.envs) if (lcs.has(e.lc)) for (const x of e.exprs) see(x, {})
    }
    const c = { nouns, lcs, ops, kinds, hosts }
    return c
  }
  refLists(n) { // 這個名詞存著的 ref 指到哪些清單
    const t = this.nounType(n)
    return (t?.type === 'list' ? Object.values(t.fields).map(f => this.type(f)) : [t]).filter(f => f?.type === 'ref').map(f => f.list)
  }
  refsTo(list) { return [...this.storedAll].filter(n => this.refLists(n).includes(list)) }
  // 這個結果會不會讓一個識別值消失：移除、改識別欄位、整份換掉（沒有寫 effect 是任何一個值，也算整份換掉）
  mayDrop(m, outcome, list) {
    const es = m.sets.filter(s => s.outcome === outcome && s.noun === list)
    return !es.length || es.some(s => !s.x.edit || s.x.edit.remove || has(s.x.edit.change?.set, this.nounType(list).identity))
  }
  // 牽連到、有操作會改、卻沒有寫 per 的名詞
  undeclared(claim) {
    const need = new Set(this.cone(claim).nouns), direct = this.directKinds(claim)
    // happens 的操作看不出有沒有碰到主張說的主體時，它讀到、改到的也要寫：
    // 主張已經讀到某種主體，而看得出來的部分沒有碰到它；或主張沒有讀到任何主體，操作也看不出碰到誰
    for (const o of this.reads(claim).ops) {
      const m = this.info.get(o)
      if (!m || (direct.size ? [...direct].every(k => m.touch.includes(k)) : m.touch.length)) continue
      for (const x of m.outcomes) for (const n of x.changes ?? []) need.add(n)
      for (const e of m.exprs) this.visit(e.x, e.al, y => { if (y.noun !== undefined) need.add(y.noun); if (y.op && y.list !== undefined) need.add(y.list) }, e.hide)
    }
    return [...this.storedAll].filter(k => need.has(k) && this.changed.has(k) && this.nouns.get(k).per === undefined)
  }
  // 這個操作碰到的主體裡，是哪一個有差別的那幾種。只透過和主張無關的名詞碰到的沒有差別，只要有一個存在；
  // 例外：主張的 happens 問這個操作，而那種主體是主張說的（§2：對別的主體做的不算）
  whichMatters(claim, m) {
    const c = this.cone(claim), ks = new Set(), add = n => { if (this.nounKind.has(n)) ks.add(this.nounKind.get(n)) }
    for (const o of m.outcomes) {
      for (const n of o.changes ?? []) if (c.nouns.has(n)) add(n)
      for (const e of o.events ?? []) if (c.lcs.has(e.lifecycleId)) { const k = this.kindOfLc(e.lifecycleId); if (k) ks.add(k) }
      if (o.creates && c.kinds.has(this.kindOfLc(o.creates))) ks.add(this.kindOfLc(o.creates))
    }
    for (const l of m.refLists) add(l)
    for (const e of m.exprs) if (e.set === undefined || c.nouns.has(e.set)) this.visit(e.x, e.al, y => {
      if (y.noun !== undefined) add(y.noun)
      if (y.op && y.list !== undefined) add(y.list)
      if (y.state) { const k = this.kindOfLc(y.state.lifecycleId); if (k) ks.add(k) }
    }, e.hide)
    if (this.reads(claim).ops.has(m.key)) for (const k of this.about(claim)) if (m.touch.includes(k)) ks.add(k)
    return ks
  }
  // 這個操作碰到的 k，是不是只有這次新建立的那一個，而且不是由參數、也不是由非 fresh 的值指出來的（§3.1）。
  // 建立它的操作碰到的就是新的那一個（§1.3）；別的結果改到同一種的是 B 級（§5.4），不用管
  onlyNew(m, k) {
    if (!m.mades.has(k)) return false
    const n = k.slice(2), makes = o => o.creates && this.kindOfLc(o.creates) === k
    return !(m.idBy[k] && m.outcomes.some(o => makes(o) && !(o.choices ?? []).some(c => c.noun === n && c.fresh)))
  }
  // §3.1：操作做不做得到、做了會怎樣，和某種主體有關（只透過和主張無關的名詞碰到的不算），each 卻沒有列它、也沒有列指出它的參數
  // → 只保證有某一個主體做了，不能拿來說「成立」
  looseMust(claim, a) {
    const m = this.info.get(a.operationId), ks = this.whichMatters(claim, m)
    const each = a.each ?? []
    return [...ks].some(k => !this.onlyNew(m, k) && !each.some(e => typeof e === 'string' ? e === m.idBy[k]?.param : this.kindOfLc(e.lifecycleId) === k))
  }
  // 別的主體做的事有沒有關係（§5.1「要放幾個主體」）：牽連到主張說的主體以外的資料，而且有碰到主體的操作會改它
  othersMatter(claim) { return this.crowdKinds(claim).size > 0 }
  // 指出主體的名詞只有有限個值（enum、boolean、上下限都有寫的整數）時一共幾個；不是就是 Infinity。「沒有」不是一個主體
  kindSize(kid) {
    if (kid[0] !== 'N') return Infinity
    const t = this.nounType(kid.slice(2))
    return t.type === 'boolean' ? 2 : t.type === 'enum' ? t.more ?? uniq(t.values).length : t.type === 'integer' && t.min != null && t.max != null ? Number(t.max) - Number(t.min) + 1 : Infinity
  }
  // 放 top 個還不夠看完的那幾種：每一個值都放進來的，不會再有別的主體（§5.1）
  crowdLeft(claim, top) { return [...this.crowdKinds(claim)].filter(k => this.kindSize(k) > top) }
  // 是哪幾種主體：要放好幾個才看得完的
  crowdKinds(claim) {
    this.crowds ??= new Map()
    if (!this.crowds.has(claim)) this.crowds.set(claim, this.findCrowd(claim))
    return this.crowds.get(claim)
  }
  findCrowd(claim) {
    const mine = new Set(this.about(claim)), c = this.cone(claim), out = new Set()
    const foreign = k => !mine.has(k ?? '')
    // 用得完的 fresh：每一個主體用掉的都算（§1.1），別的主體做到挑不到時，之後什麼都不知道（§5.1「會走到『不知道會變成什麼』的除外」）。
    // 所以會用掉（或放回）那一組的值的操作，碰到的主體都有關係
    const pools = [...new Set([...c.ops].flatMap(k => this.info.has(k) ? [...this.finitePicks(this.info.get(k))] : []))]
    // 用不完的，被挑走會有差別、又有地方拿去比的（D585 (4)）
    const open = new Set([...c.ops].flatMap(k => this.info.has(k) ? this.openPicks(claim, this.info.get(k)).filter(x => this.compared(claim, x)).map(x => this.freshKind(this.nounType(x))) : []))
    const drains = m => pools.some(g => this.drainsIn(m, g)) || [...open].some(t => this.usesUp(m, t, n => c.nouns.has(n)))
    const named = (m, k) => { // 那種主體的名字有地方讀到：條件、choices 的限制、相關的 effect、主張的 with
      const n = k.slice(2); let hit = false
      if (k[0] !== 'N') return false
      for (const e of m.exprs) if (e.set === undefined || c.nouns.has(e.set)) this.visit(e.x, e.al, y => { if (y.noun === n) hit = true })
      for (const p of CLAIM_PARTS) if (claim[p]) this.visit(claim[p], {}, y => { if (y.happens?.operationId === m.key && has(y.happens.with ?? {}, n)) hit = true })
      return hit
    }
    for (const m of this.info.values()) if (c.ops.has(m.key)) {
      const ks = this.whichMatters(claim, m)
      for (const k of m.mades) ks.add(k) // 建立的操作每做一次就多一個，放一個只做得了一次
      for (const k of m.touch) if (named(m, k)) ks.add(k)
      // 證得出沒有關係才不放（D585 (4)）：碰得到主張說的那種主體，又建立別種主體，或主張有 assume
      const does = m.touch.some(k => mine.has(k)) && (!!claim.assume || [...m.mades].some(foreign))
      if (!ks.size) continue
      // 後面那一項文字沒有寫到：主張同時說兩種主體，而有一個操作一次碰兩種 → 這一種的別的主體也改得到另一種的這一個
      if (m.outcomes.some(o => (o.changes ?? []).some(n => c.nouns.has(n) && foreign(this.nounKind.get(n))) || (o.events ?? []).some(e => foreign(this.kindOfLc(e.lifecycleId)))) || [...ks].filter(k => mine.has(k)).length > 1 || drains(m) || does) for (const k of ks) out.add(k)
    }
    // 環境事件的條件讀到一種主體，改的 Lifecycle 卻屬於整個系統或別種
    for (const e of this.envs) if (c.lcs.has(e.lc)) for (const k of e.touch) if (k !== this.kindOfLc(e.lc)) out.add(k)
    return out
  }
  // §5.1「沒有地方讀的參數」：條件、決策表、choices 的限制、effect、happens 的 with 和 each 都沒有讀到，也不是指出主體的名詞、不是 ref。
  // keep(名詞)：哪些名詞的 effect 要看。會擋住 fresh 的參數另外看（blocksFresh）。
  readParams(m, claim, keep) {
    const s = new Set()
    for (const p of m.params) if (this.nounType(p)?.type === 'ref' || this.kinds.has(`N:${p}`)) s.add(p)
    for (const e of m.exprs) if (e.set === undefined || keep(e.set)) this.visit(e.x, e.al, y => { if (y.noun !== undefined) s.add(y.noun); if (y.op && y.list !== undefined) s.add(y.list) })
    for (const a of m.musts) for (const e of a.each ?? []) if (typeof e === 'string') s.add(e)
    for (const c of claim ? [claim] : this.claims.values()) for (const k of CLAIM_PARTS) if (c[k]) this.visit(c[k], {}, y => { if (y.happens?.operationId === m.key) for (const n of Object.keys(y.happens.with ?? {})) s.add(n) })
    return s
  }

  // 參數 p 會不會擋住這個操作 fresh 挑的值（§1.1）：用得完的只看同一組；用不完的不管是哪一個名詞，值要是同一種才可能相同
  blocksFresh(m, p) {
    const kind = n => this.freshKind(this.nounType(n))
    return m.outcomes.some(o => (o.choices ?? []).some(c => c.fresh && (this.runsOut(c.noun) ? this.flowN(c.noun) === this.flowN(p) : kind(c.noun) === kind(p))))
  }
  // §5.1：整數的參數 p 只拿來直接和不會變的數比（寫死的數、決策表的格子和區間、設定的值）時，是哪些數；有別的用法是 null
  fixedCuts(m, p, claim, keep) {
    if (this.nounType(p)?.type !== 'integer' || this.kinds.has(`N:${p}`) || this.blocksFresh(m, p)) return null
    for (const a of m.musts) if ((a.each ?? []).includes(p)) return null
    for (const c of claim ? [claim] : this.claims.values()) for (const k of CLAIM_PARTS) { let w = false; if (c[k]) this.visit(c[k], {}, y => { if (y.happens?.operationId === m.key && has(y.happens.with ?? {}, p)) w = true }); if (w) return null }
    const mine = new Set([...m.params, ...m.outcomes.flatMap(o => (o.choices ?? []).map(c => c.noun))]), cuts = new Set()
    const fixed = x => { // 不會變的數；不是就是 null
      if (x?.literal) return x.literal.type === 'integer' && x.literal.value != null ? Number(x.literal.value) : null
      const n = x?.noun !== undefined && !mine.has(x.noun) ? this.nouns.get(x.noun) : null
      return n && !n.definedBy && has(n, 'initial') && n.initial !== null && !this.changed.has(x.noun) && n.outside !== 'free' && this.nounType(x.noun).type === 'integer' ? Number(n.initial) : null
    }
    let all = 0, good = 0
    for (const e of m.exprs) if (e.set === undefined || keep(e.set)) {
      if (e.cells && e.x.noun === p) { good++; for (const c of e.cells.flat()) for (const v of c !== null && typeof c === 'object' ? Object.values(c) : [c]) cuts.add(Number(v)) }
      this.visit(e.x, e.al, y => {
        if (y.noun === p) all++
        if (y.op === 'isPresent' && y.args[0]?.noun === p) good++ // 問有沒有值：「沒有值」也試過
        if (!['eq', 'neq', 'lt', 'lte', 'gt', 'gte'].includes(y.op)) return
        for (const [a, b] of [y.args, [y.args[1], y.args[0]]]) if (a?.noun === p) { const v = fixed(b); if (v !== null) { good++; cuts.add(v) } }
      })
    }
    return all && all === good ? [...cuts].sort((a, b) => a - b) : null
  }

  // ── 建立主體的寫法（format.md 的 invalid）──
  problems() {
    const out = []
    for (const l of this.lcs.values()) if (l.bad) out.push({ operation: null, outcome: null, lifecycle: l.key, problem: 'lifecycle_invalid', reason: l.bad })
    // 條件不能讀會被這個操作改到的 member（17 章 §8.1，D503 (3)）；creates 建立的那一份整份不能讀
    for (const m of this.info.values()) {
      const hit = new Set(), all = new Set(m.outcomes.map(o => o.creates).filter(Boolean))
      for (const o of m.outcomes) for (const e of o.events ?? []) if (this.lcs.get(e.lifecycleId)?.at && !this.lcs.get(e.lifecycleId).bad) for (const p of reached(this.lcRaw.get(e.lifecycleId), e.event)) hit.add(`${e.lifecycleId}\u0000${p}`)
      for (const x of m.exprs) if (x.cond) this.visit(x.x, x.al, y => {
        if (y.state && this.lcs.get(y.state.lifecycleId)?.at && (all.has(y.state.lifecycleId) || hit.has(`${y.state.lifecycleId}\u0000${memberPath(y.state.member)}`))) out.push({ operation: m.key, outcome: null, problem: 'condition_reads_changed' })
      }, x.hide)
    }
    for (const m of this.info.values()) for (const a of m.musts) for (const e of a.each ?? []) { // 還沒建立的列不出來（§3.1）
      if (typeof e !== 'string' && this.onlyNew(m, this.kindOfLc(e.lifecycleId))) out.push({ operation: m.key, outcome: null, problem: 'each_created' })
    }
    // 同一個結果的好幾個 effect：一個整份換掉、另一個逐筆改，或兩個都往有順序的清單新增（§1.4 第 6 點，D570 (2)）
    for (const m of this.info.values()) for (const o of m.outcomes) for (const n of uniq(m.sets.filter(s => s.outcome === o.key).map(s => s.noun))) {
      const xs = m.sets.filter(s => s.outcome === o.key && s.noun === n).map(s => s.x), t = this.nounType(n)
      if (xs.length > 1 && t?.type === 'list' && ((xs.some(x => x?.edit) && xs.some(x => !x?.edit)) || (t.ordered && xs.filter(x => x?.edit?.add?.length).length > 1))) out.push({ operation: m.key, outcome: o.key, problem: 'effects_clash' })
    }
    for (const op of this.allOps) for (const o of op.outcomes) {
      const say = problem => out.push({ operation: op.key, outcome: o.key, problem })
      const none = v => v === undefined || v === null
      const by = none(o.creates) ? undefined : this.lcs.get(o.creates)?.per?.noun // 用哪一個名詞指出來
      const choice = (o.choices ?? []).find(c => c.noun === by)
      if (by !== undefined && !(op.params ?? []).includes(by) && !choice) say('creates_unnamed')
      if (none(o.whenExists)) continue
      const target = op.outcomes.find(x => x.key === o.whenExists)
      if (target?.kind !== 'failure') say('when_exists_target')
      else if (target.changes?.length || target.events?.length || !none(target.creates) || target.choices?.length) say('when_exists_effects')
      if (none(o.creates)) say('when_exists_unused')
      else if (by === undefined) say('when_exists_not_named')
      else if (choice?.fresh) say('when_exists_unused')
    }
    return out
  }

  // ── 型別 ──
  type(t) {
    if (t && t.noun !== undefined && t.type === undefined) {
      const base = this.type(this.nouns.get(t.noun)?.type)
      return t.optional && !base.optional ? { ...base, optional: true } : base
    }
    return t?.type === 'text' && (t.pattern !== undefined || t.maxLength !== undefined) ? this.textOf(t) : t
  }
  // 有寫 pattern、maxLength 的文字（§1.1、D564 (4)）。值有限的換成 enum：不超過 64 個時每一個都列；更多的只列規格寫出來的和幾個別的，more 是一共幾個。
  // 用不完的照舊是 text，多一個 sig（哪一種寫法）；huge：有限，但是至少有 2 的 63 次方個；odd：算不出來
  textOf(t) {
    this.texts ??= new Map()
    const sig = sigOf(t)
    if (!this.texts.has(sig)) {
      const n = countWords([sig], '1'), take = k => { const s = new Set(this.specWords().filter(v => fits(sig, v))); let i = 0; for (const w of words([sig], '1')) { if (i >= k) break; if (!s.has(w)) { s.add(w); i++ } } return [...s] } // 幾個別的：寫出來的剛好是最前面幾個時，要再往後找
      this.texts.set(sig, n === null ? { type: 'text', sig, odd: true } : n === Infinity || n > HUGE ? { type: 'text', sig, huge: n !== Infinity }
        : n <= SMALL_RANGE ? { type: 'enum', sig, values: [...words([sig], '1')] } : { type: 'enum', sig, values: take(4), more: Number(n) })
    }
    const b = this.texts.get(sig)
    return t.optional ? { ...b, optional: true } : b
  }
  // 規格裡任何地方寫得出來的每一個字串：列不完的型別只試這些和幾個別的，漏了一個來源就會說錯成立
  specWords() {
    if (this._words) return this._words
    const s = new Set(), walk = x => { if (typeof x === 'string') s.add(x); else if (Array.isArray(x)) x.forEach(walk); else if (x !== null && typeof x === 'object') Object.values(x).forEach(walk) }
    const lits = x => { if (Array.isArray(x)) x.forEach(lits); else if (x !== null && typeof x === 'object') { if (x.literal) walk(x.literal.value); else Object.values(x).forEach(lits) } }
    // 型別寫出來的也算：enum 的值（參數、欄位、主體的名字都在裡面）、只有幾個值的樣式。
    // 列不完的樣式，兩種或三種都裝得下的、只有其中幾種裝得下的，也各試幾個：不然各試各的，碰不到一起，或存不進去的那一種沒有試到
    const many = new Map(), types = t => { if (t === null || typeof t !== 'object') return
      if (t.type === 'enum') walk(t.values)
      if (t.type === 'text' && (t.pattern !== undefined || t.maxLength !== undefined)) { const sig = sigOf(t), n = countWords([sig], '1'); if (n !== null && n <= SMALL_RANGE) walk([...words([sig], '1')]); else if (n !== null) many.set(sig, n !== Infinity && n <= HUGE) }
      if (t.fields) Object.values(t.fields).forEach(types) }
    for (const n of this.nouns.values()) { walk(n.initial); types(n.type) }
    const big = [...many.keys()].sort(), sets = big.flatMap((a, i) => big.slice(i + 1).flatMap((b, j) => [[a, b], ...big.slice(i + j + 2).map(c => [a, b, c])])).filter(g => g.some(x => many.get(x)))
    for (const g of sets) for (const c of classes(g) ?? []) if (c.want.includes('1')) { let k = c.want.includes('0') ? 1 : 3; for (const w of words(g, c.want)) { if (k-- <= 0) break; s.add(w) } }
    for (const r of this.rules) { lits(r.expression); for (const row of r.decisionTable?.rules ?? []) walk(row) }
    return this._words = [...s]
  }
  // 一個字是不是合這個文字型別：true、false，算不出來是 null
  fitsText(v, t) { return t.sig === undefined || v[0] === '\u0000' ? true : fits(t.sig, v) } // \u0000 開頭的是內部的代表（OTHER）
  // 寫法不同的兩個文字比 eq、neq，結果是不知道（§5.1、D564 (5)）。固定的值沒有型別，照另一邊的
  unlike() {
    if (this._unlike) return this._unlike
    const out = this._unlike = new Set()
    const sigs = (x, al, d = 0) => {
      if (d > 50 || x === null || x === undefined || typeof x !== 'object') return []
      const one = t => { t = this.base(t); return t?.sig !== undefined ? [t.sig] : t?.type === 'text' ? [''] : [] }
      if (x.op === 'if') return [...sigs(x.then, al, d + 1), ...sigs(x.else, al, d + 1)]
      if (x.formula !== undefined) return sigs(this.forms.get(x.formula), al, d + 1)
      if (x.noun !== undefined) return one(this.nounType(x.noun))
      if (x.field !== undefined) return al[x.of] === undefined ? [] : one(this.nounType(al[x.of])?.fields?.[x.field])
      return []
    }
    const see = (x, al) => this.visit(x, al, (y, a) => { if ((y.op === 'eq' || y.op === 'neq') && sigs(y.args[0], a).some(p => sigs(y.args[1], a).some(q => p !== q))) out.add(y) })
    for (const x of [...this.preds.values(), ...this.forms.values()]) see(x, {})
    for (const c of this.claims.values()) for (const k of CLAIM_PARTS) if (c[k]) see(c[k], {})
    for (const m of this.info.values()) for (const e of m.exprs) see(e.x, e.al)
    return out
  }
  // 和主張有關、結論會看「值用不用得完」的文字：fresh 挑的、保證的 each 列的參數、指出主體的名詞
  countedTexts(claim) {
    const c = this.cone(claim), ns = new Set([...c.kinds].filter(k => k[0] === 'N').map(k => k.slice(2)))
    for (const k of c.ops) { const m = this.info.get(k); if (!m) continue; for (const o of m.outcomes) for (const z of o.choices ?? []) if (z.fresh) ns.add(z.noun); for (const a of m.musts) for (const e of a.each ?? []) if (typeof e === 'string') ns.add(e) }
    const huge = [...ns].filter(n => this.base(this.nounType(n))?.huge)
    // 算不出來的，和主張有關的地方用到就算（§1.1、D564 (4)(d)）：存下來的、清單的欄位、挑的值、for，和有地方讀的參數
    const odd = [...this.usedNouns(claim)].flatMap(n => { const t = this.nounType(n); return t?.type === 'list' ? Object.entries(t.fields).filter(([, f]) => this.base(this.type(f))?.odd).map(([f]) => `${n}.${f}`) : this.base(t)?.odd ? [n] : [] })
    return { huge, odd }
  }
  // 和主張有關的地方有沒有這個驗算看不懂、算不對的寫法；有就回原因，一律沒有查完（§7）。放著不管會說出錯的結論：
  // - 不在允許清單上的型別和它的設定、運算、決策表、主張的欄位（known.mjs）
  // - 比先後的不是整數、時間點、期間：文字試不出所有的先後，enum、boolean 沒有先後
  // - 大到 JavaScript 分不出來的整數
  // 會決定誰和主張有關的（操作、結果、錨點、Lifecycle 的欄位）整份都看，在 oddSpec。
  unable(claim) {
    const c = this.cone(claim), ORDER = ['lt', 'lte', 'gt', 'gte'], NAME = { text: '文字', enum: 'enum ', boolean: 'boolean ' }
    let why = oddClaim(claim)
    const type = (x, al, d = 0) => { // 一個運算式的值是哪一種；看不出來是 null
      if (d > 50 || x === null || typeof x !== 'object') return null
      const one = t => { t = this.base(t); return t?.sig !== undefined ? 'text' : t?.type ?? null }
      if (x.literal) return x.literal.type
      if (x.op === 'if') return type(x.then, al, d + 1) ?? type(x.else, al, d + 1)
      if (x.op) return ['all', 'any', 'not', 'eq', 'neq', 'isPresent', 'exists', 'forall', ...ORDER].includes(x.op) ? 'boolean' : null
      if (x.predicate !== undefined || x.state || x.happens) return 'boolean'
      if (x.formula !== undefined) return type(this.forms.get(x.formula), al, d + 1)
      if (x.noun !== undefined) return one(this.nounType(x.noun))
      if (x.field !== undefined) return al[x.of] === undefined ? null : one(this.nounType(al[x.of])?.fields?.[x.field])
      return null
    }
    // 和寫死的集合比的那一邊可能是哪幾種：if 的兩支、公式、加減都往裡面看。沒有值和哪一種都合
    const kinds = (x, al, d = 0) => {
      if (d > 50 || x === null || typeof x !== 'object' || x.absent) return []
      const one = t => { t = this.base(t); return t === undefined ? [] : [t.sig !== undefined ? 'text' : kindOf(t)] }
      if (x.literal) return [kindOf(x.literal)]
      if (x.op === 'if') return [x.then, x.else].flatMap(y => kinds(y, al, d + 1))
      if (x.op === 'add' || x.op === 'sub') return x.args.flatMap(y => kinds(y, al, d + 1))
      if (x.op === 'count') return ['integer']
      if (x.op === 'sum') return kinds(x.of, { ...al, [x.as]: x.list }, d + 1)
      if (x.formula !== undefined) return kinds(this.forms.get(x.formula), {}, d + 1)
      if (x.noun !== undefined) return one(this.nounType(x.noun))
      if (x.field !== undefined) return al[x.of] === undefined ? [] : one(this.nounType(al[x.of])?.fields?.[x.field])
      return x.op || x.predicate !== undefined || x.state || x.happens ? ['boolean'] : []
    }
    const fits = (y, al) => { const k = kinds(y.args[0].args[0], al).find(k => y[SET_OF].some(s => s !== k)); if (k !== undefined) why ??= `沒有做的運算：${k} 和 ${y[SET_OF].join('、')} 的集合比` }
    const order = t => { if (NAME[t]) why ??= `${NAME[t]}拿來比先後，還沒有對照過` }
    const see = (x, al, hide) => this.visit(x, al, (y, a) => { if (isOdd(y)) why ??= y.why; else if (y[SET_OF]) fits(y, a); else if (ORDER.includes(y.op)) y.args.forEach(z => order(type(z, a))) }, hide)
    for (const k of CLAIM_PARTS) if (claim[k]) see(claim[k], {})
    for (const k of c.ops) for (const e of this.info.get(k)?.exprs ?? []) if (e.set === undefined || c.nouns.has(e.set)) {
      see(e.x, e.al, e.hide)
      if (e.cells?.flat().some(z => z !== null && typeof z === 'object')) order(type(e.x, {}))
    }
    for (const e of this.envs) if (c.lcs.has(e.lc)) for (const x of e.exprs) see(x, {})
    const usedAll = this.usedNouns(claim)
    for (const n of this.nouns.values()) {
      const used = usedAll.has(n.key), z = (used ? oddNoun(n) ?? this.oddTypeOf(n.key) : null) ?? (this.oddTypeOf(n.key) ? null : oddInitial(n, this.nounType(n.key), t => this.base(t)))
      if (z && (used || !z.startsWith('整數太大'))) why ??= z // 寫錯的起始值不管有沒有關係；太大的整數只看有關的
    }
    return why
  }
  // 這個名詞的型別（沿 { noun }、ref 指到的也看）有沒有看不懂的地方
  oddTypeOf(key, d = 0) {
    this._oddType ??= new Map()
    if (d > 20 || !this.nouns.has(key)) return null
    if (this._oddType.has(key)) return this._oddType.get(key)
    const raw = this.nouns.get(key).type
    let why = oddType(key, raw)
    for (const t of why ? [] : [raw, ...Object.values(raw.fields ?? {})]) {
      if (t.noun !== undefined && t.type === undefined) why ??= this.oddTypeOf(t.noun, d + 1)
      if (t.type === 'ref' && t.list !== key) why ??= this.oddTypeOf(t.list, d + 1)
    }
    this._oddType.set(key, why)
    return why
  }
  // 和主張有關的地方用到的名詞：存下來的、for、挑的值、指出主體的，和有地方讀的參數（§5.1、D564 (4)(d)）
  usedNouns(claim) {
    const c = this.cone(claim), ns = new Set([...c.nouns, ...claim.for ?? [], ...[...c.kinds].filter(k => k[0] === 'N').map(k => k.slice(2))])
    for (const k of c.ops) { const m = this.info.get(k); if (!m) continue; const read = this.readParams(m, claim, n => c.nouns.has(n)); for (const p of m.params) if (read.has(p) || this.blocksFresh(m, p)) ns.add(p); for (const o of m.outcomes) for (const z of o.choices ?? []) ns.add(z.noun) }
    return ns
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
  inputExpr(i) { return this.nouns.has(i) ? { noun: i } : this.forms.has(i) ? { formula: i } : { predicate: i } }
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
  // hide：不看的名詞（被參數蓋過的，它的 definedBy 也不看）
  visit(x, al, cb, hide = null, seen = new Set()) {
    if (Array.isArray(x)) return x.forEach(y => this.visit(y, al, cb, hide, seen))
    if (x === null || typeof x !== 'object' || x.literal) return
    if (hide?.has(x.noun)) return
    if (x.op && hide?.has(x.list)) { const full = cb; cb = (y, a) => { if (y !== x) full(y, a) } }
    cb(x, al)
    const follow = (map, k) => { if (!seen.has(k) && map.get(k)) this.visit(map.get(k), al, cb, hide, new Set([...seen, k])) }
    if (x.op) {
      const inner = x.list !== undefined ? { ...al, [x.as]: x.list } : al
      for (const k of ['args', 'where', 'holds', 'of', 'condition', 'then', 'else']) if (x[k] && typeof x[k] === 'object') this.visit(x[k], inner, cb, hide, seen)
    } else if (x.formula !== undefined) follow(this.forms, x.formula)
    else if (x.predicate !== undefined) follow(this.preds, x.predicate)
    else if (x.record) Object.values(x.record).forEach(y => this.visit(y, al, cb, hide, seen))
    else if (x.happens) Object.values(x.happens.with ?? {}).forEach(y => this.visit(y, al, cb, hide, seen))
    else if (x.noun !== undefined) {
      const d = this.nouns.get(x.noun)?.definedBy
      if (d?.formula !== undefined) follow(this.forms, d.formula)
      if (d?.predicate !== undefined) follow(this.preds, d.predicate)
    }
  }

  // ── §6 第 5 點：做完可能不合型別 ──
  // 「effect 讀到的每一個值都當成它的型別裡的任何一個，不管操作的條件有沒有先擋掉；這樣算出來仍然一定合型別，才不用放。」
  // 做法就是照字面試：讀到的每一個名詞、每一筆的欄位各給一個合型別的值（同一個名詞讀兩次是同一個值），算出來看合不合型別。
  // 種類少的型別全部試；沒有上下限的整數試上下限、規格裡每一個數、它們的前後，和很大很小的數。清單的 maxItems 另外看（滿的時候再加）。
  // 名字、編號的值是字串；量詞（exists、count…）和狀態當成任何一個可能的結果。
  mayBreak(m, o, noun) {
    this.breaks ??= new Map()
    const key = JSON.stringify([m.key, o.key, noun])
    if (!this.breaks.has(key)) this.breaks.set(key, this.tryBreak(m, o, noun))
    return this.breaks.get(key)
  }
  tryBreak(m, o, noun) {
    const effs = m.sets.filter(s => s.outcome === o.key && s.noun === noun).map(s => s.x), t = this.nounType(noun)
    if (!effs.length || !t) return false // 沒有寫 effect 的是型別裡的任何一個值，不用放
    if (this.oddTypeOf(noun) || effs.some(v => this.setExprs(noun, v).some(({ x, al }) => { let h = false; this.visit(x, al, y => { if (isOdd(y)) h = true }); return h }))) return true // 看不懂的型別、運算：不知道會不會不合型別
    const fresh = new Set((o.choices ?? []).filter(c => c.fresh).map(c => c.noun))
    const vars = new Map() // 變數 → 它可以是哪些值
    let unused = false // 看識別值重不重複時，fresh 挑的是一個和誰都不同的值；看合不合型別時是型別裡的任何一個
    const inCall = new Set([...m.params, ...(o.choices ?? []).map(c => c.noun)])
    const scan = (x, scope) => { // scope：代號 → 第幾筆；量詞裡面不用看，整個當成一個值
      if (Array.isArray(x)) return x.forEach(y => scan(y, scope))
      if (x === null || typeof x !== 'object' || x.literal || x.absent) return
      if (x.state || x.happens) { vars.set(JSON.stringify(x), [true, false]); return }
      if (x.op === 'exists' || x.op === 'forall') { vars.set(JSON.stringify([x, scope]), [true, false]); return }
      if (x.op === 'count' || x.op === 'sum') {
        const max = this.nounType(x.list)?.maxItems
        const vs = this.sampleInts({}).filter(v => x.op === 'sum' || (v >= 0 && (max == null || v <= Number(max))))
        vars.set(JSON.stringify([x, scope]), vs); return
      }
      if (x.op) { for (const k of ['args', 'condition', 'then', 'else']) if (x[k]) scan(x[k], scope); return }
      if (x.formula !== undefined) return scan(this.forms.get(x.formula), scope)
      if (x.predicate !== undefined) return scan(this.preds.get(x.predicate), scope)
      if (x.record) return scan(Object.values(x.record), scope)
      if (x.field !== undefined) { const l = scope[x.of]; if (l) vars.set(`f ${l} ${x.field}`, this.samples(this.nounType(l.split(' ')[1]).fields[x.field])); return }
      if (x.noun !== undefined) {
        const d = this.nouns.get(x.noun)?.definedBy
        if (d && !inCall.has(x.noun)) { if (d.formula !== undefined) scan(this.forms.get(d.formula), scope); if (d.predicate !== undefined) scan(this.preds.get(d.predicate), scope); return }
        vars.set(`n ${x.noun}`, unused && fresh.has(x.noun) ? [`\u0002fresh ${x.noun}`] : this.samples(this.nounType(x.noun)))
      }
    }
    const val = (x, scope, env) => {
      const go = y => val(y, scope, env), bad = v => v === null || v === undefined || isUnk(v), bool = v => v === true || v === false ? v : UNK
      if (x === null || x === undefined || x.absent) return null
      if (x.literal) { const { type, value } = x.literal; return value === undefined || value === null ? null : type === 'integer' ? Number(value) : type === 'duration' ? parseDuration(value) : type === 'instant' ? Date.parse(value) / 1000 : value }
      if (x.state || x.happens) return env.get(JSON.stringify(x))
      if (['exists', 'forall', 'count', 'sum'].includes(x.op)) return env.get(JSON.stringify([x, scope]))
      if (x.formula !== undefined) return go(this.forms.get(x.formula))
      if (x.predicate !== undefined) return go(this.preds.get(x.predicate))
      if (x.record) return Object.fromEntries(Object.entries(x.record).map(([k, y]) => [k, go(y)]))
      if (x.field !== undefined) return scope[x.of] ? env.get(`f ${scope[x.of]} ${x.field}`) : UNK
      if (x.noun !== undefined) {
        const d = this.nouns.get(x.noun)?.definedBy
        if (d && !inCall.has(x.noun)) return d.formula !== undefined ? go(this.forms.get(d.formula)) : d.predicate !== undefined ? go(this.preds.get(d.predicate)) : UNK
        return env.get(`n ${x.noun}`)
      }
      if (x.op === 'if') { const q = bool(go(x.condition)); return q === UNK ? UNK : go(q ? x.then : x.else) }
      const a = x.args
      switch (x.op) {
        case 'all': for (const y of a) { const v = bool(go(y)); if (v !== true) return v } return true
        case 'any': for (const y of a) { const v = bool(go(y)); if (v !== false) return v } return false
        case 'not': { const v = bool(go(a[0])); return v === UNK ? UNK : !v }
        case 'isPresent': { const v = go(a[0]); return isUnk(v) ? UNK : v !== null }
      }
      const vs = a.map(go)
      if (vs.some(bad) || this.unlike().has(x)) return UNK
      switch (x.op) {
        case 'add': return vs.reduce((p, q) => p + q)
        case 'sub': return vs.reduce((p, q) => p - q)
        case 'eq': return same(vs[0], vs[1])
        case 'neq': return !same(vs[0], vs[1])
        case 'lt': return vs[0] < vs[1]
        case 'lte': return vs[0] <= vs[1]
        case 'gt': return vs[0] > vs[1]
        case 'gte': return vs[0] >= vs[1]
      }
      return UNK
    }
    // 清單 l 屬於某一種主體時，來源（這次呼叫給的是 null）和存進去的名詞都要屬於同一種，才看得出指的是同一份（D573 (3)、D575 (1)）
    const alike = (l, from) => { const k = this.nounKind.get(l) ?? null; return k === null || (from === k && this.nounKind.get(noun) === k) }
    const ownerOf = n => inCall.has(n) ? null : this.nounKind.get(n) ?? null
    // 存下來的 ref 做完之後指的那一筆還在不在：值是從指到同一份清單的 ref 讀來的，而且這個結果不會移掉任何一筆；或就是這次新增的那一筆
    const refOk = (v, l, env) => {
      const lt = this.nounType(l), edits = m.sets.filter(s => s.outcome === o.key && s.noun === l)
      if (edits.some(s => (s.x.edit?.add ?? []).some(r => same(val(r, {}, env)?.[lt.identity], v)))) return true
      if (o.changes?.includes(l) && (this.mayDrop(m, o.key, l) || edits.some(s => has(s.x.edit?.change?.set, lt.identity)))) return false
      return [...env].some(([k, x]) => same(x, v) && k.length && this.varRef(k) === l && alike(l, ownerOf(k.split(' ')[k[0] === 'n' ? 1 : 2])))
    }
    const bad = (v, ft, env) => { // 這個值確定不合型別
      ft = this.type(ft)
      if (v === null || v === undefined) return !ft.optional
      if (isUnk(v)) return false
      if (ft.type === 'ref') return !refOk(v, ft.list, env)
      if (ft.type === 'integer' && typeof v === 'number') return !inGrid(v, ft) || (ft.min != null && v < Number(ft.min)) || (ft.max != null && v > Number(ft.max))
      if (ft.sig !== undefined && typeof v === 'string') return !this.fitsText(v, ft)
      if (ft.type === 'enum') return !ft.values.includes(v)
      if (ft.type === 'boolean') return typeof v !== 'boolean'
      return false
    }
    const some = (exprs, scope, test, extra = []) => { // 有沒有一組值讓 test 成立
      vars.clear()
      for (const x of exprs) scan(x, scope)
      for (const [k, vs] of extra) vars.set(k, vs)
      // refOk 要看同一個結果在別的清單新增了什麼：裡面讀到的也要給值
      for (const s of m.sets) if (s.outcome === o.key && s.x.edit?.add && (t.type === 'ref' || t.type === 'list')) for (const r of s.x.edit.add) scan(r, {})
      const ks = [...vars.keys()]
      if ([...vars.values()].reduce((n, vs) => n * vs.length, 1) > 5e6) throw new Exhausted(`${m.key}.${o.key} 對 ${noun} 要試的組合太多`)
      for (const c of product([...vars.values()])) if (test(new Map(ks.map((k, i) => [k, c[i]])))) return true
      return false
    }
    // 好幾個逐筆改的合起來（§1.4 第 6 點）：新增的加在一起放不下、互相重複，或有人改識別值時和別的 effect 新增、改的撞在一起
    const edits = effs.filter(v => v?.edit)
    if (edits.length > 1 && t.type === 'list') {
      const adds = edits.map(v => v.edit.add ?? [])
      if (t.maxItems != null && adds.flat().length > Number(t.maxItems)) return true
      if (t.identity) {
        if (edits.some((v, i) => has(v.edit.change?.set, t.identity) && edits.some((w, j) => j !== i && (w.edit.add?.length || has(w.edit.change?.set, t.identity))))) return true
        unused = true
        for (let i = 0; i < adds.length; i++) for (let j = 0; j < i; j++) for (const x of adds[i]) for (const y of adds[j]) if (some([x, y], {}, env => { const a = val(x, {}, env)?.[t.identity], b = val(y, {}, env)?.[t.identity]; return a != null && !isUnk(a) && same(a, b) })) return true
      }
    }
    for (const v of effs) {
      unused = false
      if (t.type !== 'list' || !v.edit) {
        if (t.type !== 'list') { if (some([v], {}, env => bad(val(v, {}, env), t, env))) return true; continue }
        // 整份換掉：讀到的是同一種型別的清單就合型別；沒有值看是不是選填
        const srcs = [], walk = x => { if (x?.op === 'if') { walk(x.then); walk(x.else ?? null) } else srcs.push(x) }
        walk(v)
        const shape = q => JSON.stringify({ ...this.type(q), optional: undefined })
        for (const x of srcs) {
          const st = x?.noun !== undefined ? this.nounType(x.noun) : null
          if (st ? shape(st) !== shape(t) || (st.optional && !t.optional) || this.refLists(noun).some(l => !alike(l, ownerOf(x.noun))) : !t.optional) return true
        }
        continue
      }
      const e = v.edit, adds = e.add ?? [], R = { [e.remove?.as]: `1 ${noun}` }, C = { [e.change?.as]: `1 ${noun}` }
      const gone = env => e.remove ? (e.remove.where ? val(e.remove.where, R, env) : true) : false // 這一筆會不會被移掉
      const hit = env => e.change ? (e.change.where ? val(e.change.where, C, env) : true) : false
      const wh = [e.remove?.where, e.change?.where].filter(Boolean)
      const scope = { ...R, ...C }
      // 滿的時候再加：有一筆不會被移掉（或確定會全部移掉時，加的比上限多）
      if (t.maxItems != null && adds.length) {
        const stays = !e.remove || (e.remove.where && some([e.remove.where], R, env => gone(env) === false))
        if (adds.length > Number(t.maxItems) || (stays && Number(t.maxItems) > 0)) return true
      }
      // 改過的那一筆
      if (e.change && Object.entries(e.change.set).some(([f, x]) => t.fields[f] && some([...wh, x], scope, env => gone(env) === false && hit(env) === true && bad(val(x, C, env), t.fields[f], env)))) return true
      // 新增的那一筆
      for (const r of adds) for (const [f, ft] of Object.entries(t.fields)) if (some([r], {}, env => { const w = val(r, {}, env); return w !== null && !isUnk(w) && bad(w[f] ?? null, ft, env) })) return true
      if (!t.identity) continue
      unused = true
      const id = t.identity, own = `f 1 ${noun} ${id}`, ids = this.samples(t.fields[id])
      const idOf = env => { const h = hit(env), x = e.change?.set[id]; return x !== undefined && h === true ? val(x, C, env) : env.get(own) } // 留下來的那一筆做完之後的識別值
      // 和留下來的一筆重複
      for (const r of adds) if (some([...wh, ...(e.change?.set[id] ? [e.change.set[id]] : []), r], scope, env => { const n = val(r, {}, env)?.[id]; return gone(env) === false && hit(env) !== UNK && n != null && !isUnk(n) && same(n, idOf(env)) }, [[own, ids]])) return true
      // 新增的兩筆自己重複
      for (let i = 0; i < adds.length; i++) for (let j = 0; j < i; j++) if (some([adds[i], adds[j]], {}, env => { const a = val(adds[i], {}, env)?.[id], b = val(adds[j], {}, env)?.[id]; return a != null && !isUnk(a) && same(a, b) })) return true
      // 改了識別值：可能和另一筆（第 2 筆）重複。另一筆沒有被改、沒有被移掉，或也被改成一樣的
      if (e.change?.set[id] && !(t.maxItems != null && Number(t.maxItems) < 2)) {
        const x = e.change.set[id], two = z => z === undefined ? undefined : { [z]: `2 ${noun}` }
        const R2 = two(e.remove?.as) ?? {}, C2 = two(e.change.as) ?? {}
        vars.clear()
        if (some([...wh, x], scope, () => false)) return true
        const first = new Map(vars); vars.clear()
        const second = [...first].filter(([k]) => k.startsWith('f 1 ')).map(([k, vs]) => [`f 2 ${k.slice(4)}`, vs])
        const g2 = env => e.remove ? (e.remove.where ? val(e.remove.where, R2, env) : true) : false
        const h2 = env => e.change.where ? val(e.change.where, C2, env) : true
        if (some([...wh, x], scope, env => {
          if (env.get(own) === env.get(`f 2 ${noun} ${id}`) || gone(env) !== false || hit(env) !== true || g2(env) !== false || h2(env) === UNK) return false
          const a = val(x, C, env), b = h2(env) === true ? val(x, C2, env) : env.get(`f 2 ${noun} ${id}`)
          return a != null && !isUnk(a) && same(a, b)
        }, [[own, ids], ...second, [`f 2 ${noun} ${id}`, ids]])) return true
      }
    }
    return false
  }
  varRef(k) { // 變數是指到哪一份清單的 ref；不是 ref 是 undefined
    const p = k.split(' ')
    const t = p[0] === 'n' ? this.nounType(p[1]) : p[0] === 'f' ? this.type(this.nounType(p[2]).fields[p[3]]) : null
    return t?.type === 'ref' ? t.list : undefined
  }
  sampleInts(t) {
    const min = t.min != null ? Number(t.min) : -Infinity, max = t.max != null ? Number(t.max) : Infinity
    if (howManyIn(min, max, t) <= 41) return gridFrom(min, max, t)
    if (!this.specInts) {
      const s = new Set([0, 1, 2]), walk = x => { if (Array.isArray(x)) return x.forEach(walk); if (x === null || typeof x !== 'object') return; if (x.literal) { if (x.literal.type === 'integer' && x.literal.value != null) s.add(Number(x.literal.value)); return } Object.values(x).forEach(walk) }
      for (const r of this.rules) { walk(r.expression?.predicates); walk(r.expression?.formulas); walk(r.expression?.effects) }
      this.specInts = [...s]
    }
    return uniq([...[min, max].filter(Number.isFinite), ...this.specInts].flatMap(v => around(v, t)).concat(-1000003, 1000003)).filter(v => v >= min && v <= max && inGrid(v, t))
  }
  // 規格用到的每一種文字的寫法
  textKinds() {
    if (this._kinds) return this._kinds
    const s = new Set(), see = t => { t = this.type(t); if (t?.type === 'list') Object.values(t.fields).forEach(see); else if (t?.sig !== undefined) s.add(t.sig); else if (t?.type === 'text') s.add('') }
    for (const n of this.nouns.values()) see(n.type)
    return this._kinds = s
  }
  // 合這一種的字，每一類（合其他哪幾種）各兩個；有算不出來的就只看自己這一種
  textSamples(sig) {
    const two = (sigs, want) => { const o = []; for (const w of words(sigs, want)) { o.push(w); if (o.length > 1) break } return o }, all = [...this.textKinds()].filter(s => !textType(s).odd), i = all.indexOf(sig)
    if (i < 0) return [UNK]
    const cs = classes(all)
    return cs ? cs.filter(c => c.want[i] === '1').flatMap(c => two(all, c.want)) : [...two([sig], '1'), UNK]
  }
  samples(t0) {
    const t = this.base(t0)
    let vs
    switch (t?.type) {
      case 'boolean': vs = [true, false]; break
      case 'enum': vs = t.sig === undefined ? t.values : uniq([...t.values, ...this.textSamples(t.sig)]); break
      case 'integer': vs = this.sampleInts(t); break
      case 'text': {
        if (!this.specTexts) { const s = new Set(), walk = x => { if (Array.isArray(x)) return x.forEach(walk); if (x === null || typeof x !== 'object') return; if (x.literal) { if (typeof x.literal.value === 'string') s.add(x.literal.value); return } Object.values(x).forEach(walk) }; for (const r of this.rules) walk(r.expression?.effects); this.specTexts = [...s] }
        vs = this.textKinds().size > 1 || t.sig !== undefined ? uniq([...this.specTexts.filter(v => this.fitsText(v, t)), ...this.textSamples(t.sig ?? '')]) : [...this.specTexts, '\u0002a', '\u0002b']; break
      }
      case 'duration': case 'instant': {
        if (!this.specTimes) { const ds = new Set([0]), ps = new Set([0]), walk = x => { if (Array.isArray(x)) return x.forEach(walk); if (x === null || typeof x !== 'object') return; if (x.literal) { if (x.literal.type === 'duration') ds.add(parseDuration(x.literal.value)); if (x.literal.type === 'instant') ps.add(Date.parse(x.literal.value) / 1000); return } Object.values(x).forEach(walk) }; for (const r of this.rules) { walk(r.expression?.effects); walk(r.expression?.predicates); walk(r.expression?.formulas) }; this.specTimes = { ds: [...ds], ps: [...ps] } }
        const { ds, ps } = this.specTimes
        vs = t.type === 'duration' ? uniq(ds.flatMap(d => [d, d + 1])) : uniq(ps.flatMap(p => ds.flatMap(d => [p - d, p + d, p + d + 1])))
        break
      }
      default: vs = [UNK]
    }
    return t?.optional || this.type(t0)?.optional ? [null, ...vs] : vs
  }
}

// ───────────────────────────── Model ─────────────────────────────

class Model extends Shape {
  // cfg: { size: 數字 | { 清單: 筆數 }, tick, numbers, wide, extraNames, forNouns: 名詞[], tracked: 名字[], replay?, replayNames?, replayInts?,
  //        subjects: 每一種主體最多幾個, counts: { 種類: 個數 }（不由操作建立的）, ids: { 'N:…': 主張說的那一個 }, max, min, claim }
  constructor(batch, _options, cfg) { // options 只為了介面相容，文字只有一種寫法
    super(batch)
    this.cfg = cfg
    if (cfg.shape) { this.breaks = cfg.shape.breaks ??= new Map(); this.coneCache = cfg.shape.coneCache ??= new Map(); this.crowds = cfg.shape.crowds ??= new Map(); this.seenCmp = cfg.shape.seenCmp ??= new Map(); this.kinCache = cfg.shape.kinCache ??= new Map() } // 同一份規格算過的
    // 和主張相關的（§6）：限定、猜的起點、和時間有沒有關係，都只看這些
    this.rel = cfg.claim ? this.cone(cfg.claim) : null
    this.inc = this.nowKey !== null && (!cfg.only?.nouns || cfg.only.nouns.includes(this.nowKey)) ? this.nowKey : null
    const anchors = this.rules.flatMap(r => (r.anchors ?? []).map(a => ({ a, r })))
    this.timed = this.inc !== null || anchors.some(({ a }) => a.kind === 'mustRun' && a.within != null && (!cfg.only?.operations || cfg.only.operations.includes(a.operationId)))
    this.fnCache = new Map()
    this.flags = { nameOrder: false }
    this.steps = new Map() // 會加減的整數 → [一次最多加多少, 一次最多減多少]

    // 只放一部分時：值只放列出來的名詞；操作碰到誰照整份規格看（Shape）
    const only = cfg.only ?? {}
    this.stored = [...this.storedAll].filter(k => !only.nouns || only.nouns.includes(k))
    this.storedSet = new Set(this.stored)
    if (only.operations) for (const k of [...this.ops.keys()]) if (!only.operations.includes(k)) this.ops.delete(k)
    for (const q of this.kinds.values()) q.nouns = q.nouns.filter(k => this.storedSet.has(k))
    this.sys = this.stored.filter(k => !this.nounKind.has(k))

    this.setTick(this.collectLiterals())
    this.compileGroups()
    this.compileOps(anchors)
    this.compileTime()
    this.compileCounters()
    this.compilePool()
    this.compileBounds()
    this.dataByKey = new Map()
    this.TOP = this.intern({ vals: Object.fromEntries(this.sys.map(k => [k, UNK])), lc: Object.fromEntries(this.sysLcs.map(k => [k, UNK])), subs: {}, picked: [], dates: [], top: true })
  }
  relevant(k) { return this.rel === null || this.rel.nouns.has(k) }
  // 每份清單自己的筆數（§5.1）；沒列到的用物件裡最小的值
  sizeOf(list) {
    const z = this.cfg.size
    if (typeof z === 'number') return z
    return z[list] ?? Math.min(...Object.values(z))
  }
  // 一次操作最多會在這份清單加幾筆（§5.1）：留下來的操作裡，一個結果改這份清單的 add 加起來最多幾筆（好幾個 effect 的都會加進去，D570 (2)）；沒有新增的算 1
  maxAdd(list) {
    let n = 1
    for (const m of this.opm.values()) for (const eff of m.effects.values()) n = Math.max(n, sum((eff.get(list) ?? []).map(({ x }) => x.edit?.add?.length ?? 0)))
    return n
  }
  // effect 的值是不是加減出來的（沿 if 的分支和公式看）
  adds(x, d = 0) {
    if (d > 50 || x === null || typeof x !== 'object') return false
    if (x.op === 'if') return this.adds(x.then, d + 1) || this.adds(x.else ?? null, d + 1)
    if (x.formula !== undefined) return this.adds(this.forms.get(x.formula) ?? null, d + 1)
    return x.op === 'add' || x.op === 'sub'
  }
  // 會改到這幾個名詞的操作，一路往上算（§5.1，D571 (2)）：存進它的式子、和那個操作的條件讀到的名詞、清單，會改到那些的也算。
  // 條件讀到的狀態、觸發的事件，和碰到的主體由誰建立也算：少做一次一樣會讓它做不到
  upstream(nouns) {
    const key = [...nouns].sort().join('\u0000')
    this.ups ??= new Map()
    if (this.ups.has(key)) return this.ups.get(key)
    const want = new Set(nouns), lcs = new Set(), kinds = new Set(), ops = new Set()
    const see = e => this.visit(e.x, e.al, y => { if (y.noun !== undefined) want.add(y.noun); if (y.op && y.list !== undefined) want.add(y.list); if (y.state) lcs.add(y.state.lifecycleId) }, e.hide)
    for (let was = -1, size = () => want.size + lcs.size + kinds.size + ops.size; was !== size();) {
      was = size()
      for (const m of this.opm.values()) {
        if (m.outcomes.some(o => (o.changes ?? []).some(n => want.has(n)) || (o.events ?? []).some(e => lcs.has(e.lifecycleId)) || (o.creates && kinds.has(this.kindOfLc(o.creates))))) ops.add(m.key)
        if (!ops.has(m.key)) continue
        for (const e of m.exprs) if (e.set === undefined || want.has(e.set)) see(e)
        for (const o of m.outcomes) for (const e of o.events ?? []) lcs.add(e.lifecycleId)
        for (const k of m.touch) kinds.add(k)
      }
      for (const e of this.envs) if (lcs.has(e.lc)) for (const x of e.exprs) see({ x, al: {} })
    }
    this.ups.set(key, ops)
    return ops
  }
  // 看過這些時刻之後，還可能有沒放進來的主體的那幾種：由操作建立的，建立要因為放滿被擋下來過；沒有操作建立的一定還有（§5.1）
  crowdMore(nodes) { return !nodes ? this.crowdLeft(this.cfg.claim, 1) : this.crowdLeft(this.cfg.claim, this.cfg.subjects ?? 1).filter(k => !this.kinds.get(k)?.made || nodes.some(n => n.full.has(`主體 ${k}`))) }
  // 這個時刻因為檢查的限定被擋下來的呼叫：{ op, by：哪幾份清單、哪幾個數、哪幾種主體, would：真的做了會變成什麼（null、'lost' 是看不出來） }。
  // 只多了一個沒有關係的主體（§5.1「別的主體有沒有關係」）的不算
  // ends：一步一項 { would, act：做了什麼, outcome, by, need：做完要放得下多少（筆數、數字）；看不出來是 null }
  stoppedAt(data) {
    if (data.top) return []
    const mine = x => !x.startsWith('主體 ') || this.crowdKinds(this.cfg.claim).has(x.slice(3))
    return data.stops ??= [...this.calls(data).filter(c => c.lost).map(c => ({ op: c.op, by: [...c.past].filter(mine), ends: c.lost.map(e => ({ ...e, by: e.by.filter(mine) })).filter(e => e.by.length) })).filter(c => c.by.length), ...this.pressed(data)]
  }
  // 沒有操作建立的主體一開始就全部都在，圖裡只放 limit 個：要動到放不下的那一個，也是被個數擋下來的一步（§5.1，D585 (2)）。
  // 多放一個算一次，留下動到它的那幾步。free 的名詞隨時可以是任何值，只有它不同不算動過；沒有寫起始值的，只讀過也算。只放一個時另外處理（crowd），這裡不看
  pressed(data) {
    const top = this.cfg.subjects ?? 1, out = []
    if (top < 2 || this.cfg.replay || !this.cfg.claim) return out
    const kids = [...this.crowdKinds(this.cfg.claim)].filter(k => this.kinds.has(k) && !this.kinds.get(k).made && this.kindSize(k) > this.limit(k) && (data.subs[k] ?? []).filter(Boolean).length >= this.limit(k))
    for (const k of kids) {
      const by = `主體 ${k}`, was = data.subs[k] ?? [], same1 = i => was.some(j => j && same(j.id, i.id))
      const keep = i => this.kinds.get(k).nouns.filter(n => this.nouns.get(n).outside !== 'free'), form = i => JSON.stringify([keep(i).map(n => i.v[n] ?? null), i.s])
      const touched = i => { const born = uniq(this.born(k, i.id, data.dates, data.vals).map(form)); return born.length !== 1 || born[0] !== form(i) }, moved = d => { const i = (d.subs[k] ?? []).find(i => i && !same1(i)); return !!i && touched(i) }
      if (was.filter(i => i && touched(i)).length < this.limit(k)) continue // 位置只是被 free 變過的佔掉
      this.bump = k
      try {
        const d = { ...data, calls: undefined, things: undefined, stops: undefined, poolCache: undefined }
        for (const c of this.calls(d)) if (c.insts[k]?.lazy && !same1(c.insts[k])) {
          const ends = [...c.ends.filter(e => e.to === this.TOP || moved(e.to)).map(e => ({ would: e.to === this.TOP ? 'lost' : e.to, act: { op: c.op, params: c.params, choices: e.choices, outcome: e.outcome, who: e.who }, outcome: e.outcome, by: [by], need: {} })),
            ...(c.lost ?? []).filter(e => e.would === null || e.would === 'lost' || moved(e.would)).map(e => ({ ...e, by: uniq([by, ...e.by]) }))]
          if (ends.length) out.push({ op: c.op, by: uniq(ends.flatMap(e => e.by)), ends })
        }
        for (const x of this.eventMoves(d)) if (moved(x.to)) out.push({ op: `${x.step.lifecycleId} ${x.step.event}`, by: [by], ends: [{ would: x.to, act: null, outcome: null, by: [by], need: {} }] })
      } finally { this.bump = null }
    }
    return out
  }
  // 這一種主體最多幾個
  limit(kid) { return this.cfg.replay ? Infinity : (this.kinds.get(kid).made ? this.cfg.subjects ?? 1 : this.cfg.counts?.[kid] ?? 1) + (this.bump === kid ? 1 : 0) }
  // 沒有操作建立的主體，圖裡只放 limit 個，可是其他的一開始就在（§1.2）。除了別的主體沒有關係（§5.1）的、主張說的那一種，
  // 看一件事做不做得到時要把沒放進來的也算進去（this.far = true）：它們的事只算可能做得到，能不能當成確定另外看（leftOut，§5.3）。例外的那一種不用：別的主體的事照做也影響不到這一個
  farKind(kid) {
    this.crowd ??= this.cfg.claim ? this.crowdKinds(this.cfg.claim) : new Set(this.kinds.keys())
    this.mine ??= new Set(this.cfg.claim ? this.about(this.cfg.claim) : [])
    return !this.kinds.get(kid).made && (this.crowd.has(kid) || !this.mine.has(kid) || this.far === 'time')
  }
  // 主張說的那一種、別的主體沒有關係、又有無限多個時：別的主體做的事改不到這一個，可是它們的期限一樣擋時間（§3.3、§5.1）。
  // 不管做了幾個，永遠還有在起點、從頭等到現在的，所以起點就做得到的，滿期限之後時間不能再往前走。
  // 沒寫 each 的整個操作是一件事：換一個還在起點的去做就好，做得確定（不會走到不知道）時不擋。
  waiters(data, u) {
    if (u.within === null || this.far || data.top || (this.rel && !this.rel.ops.has(u.op))) return []
    const m = this.opm.get(u.op)
    return m.touch.filter(k => {
      if (this.kinds.get(k).made || this.farKind(k) || this.kindSize(k) !== Infinity) return false
      if (u.each.some(e => (e.p !== undefined ? this.idByParam(m, k) === e.p : e.k === k))) return true
      return !this.easyDone(data, m, k)
    })
  }
  idByParam(m, k) { return m.idBy[k]?.param }
  // 一個還在起點的 k，做一次 m 就確定算做了
  easyDone(data, m, k) {
    this.easy ??= new Map()
    const key = `${data.id} ${m.key} ${k}`
    if (!this.easy.has(key)) {
      const id = k[0] === 'L' ? 1 : this.standIns(k, [data])?.at(-1), is = id === undefined ? [] : [this.untouched(k, id, data)]
      this.easy.set(key, is.some(i => {
        const cs = this.calls(this.mk(data, { subs: { ...data.subs, [k]: k[0] === 'L' ? (data.subs[k] ?? [null]).map((_, j) => ({ ...i, id: j + 1 })) : [i] } })).filter(c => c.op === m.key), succ = cs.some(c => c.succAny)
        return cs.some(c => (c.succAll || (!succ && c.effAll)) && !c.unk && c.ends.some(e => e.def && !e.to.top))
      }))
    }
    return this.easy.get(key)
  }
  farName(kid) { return kid[0] === 'L' || this.nameN(kid.slice(2)) ? OTHER : UNK }
  // 還有沒有沒放進來的
  farLeft(data, kid) { return this.farKind(kid) && (data.subs[kid] ?? []).filter(Boolean).length < this.kindSize(kid) }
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
  // assume 看的主體（§2）：已經有的照它的值；主張說的那一個還沒建立時，寫了 initial 的是那個值，fixed 是它之後的那個值。
  // fixed(名詞, 種類, 編號) 給那個值的候選。一次給一種可能的 who
  * assumeWho(data, about, fixed) {
    const have = {}, lack = []
    for (const k of Object.keys(about)) {
      const i = k[0] === 'L' ? data.subs[k]?.[about[k] - 1] : (data.subs[k] ?? []).find(i => same(i.id, about[k]))
      if (i) have[k] = i; else lack.push(k)
    }
    const open = lack.flatMap(k => this.kinds.get(k).nouns.filter(n => this.assumed.has(n) && !has(this.nouns.get(n), 'initial') && this.nouns.get(n).outside === 'fixed').map(n => [k, n]))
    for (const vs of product(open.map(([k, n]) => fixed(n, k, about[k])))) {
      const who = { ...have }
      for (const k of lack) who[k] = { id: about[k], s: this.initStates(this.kinds.get(k)), v: Object.fromEntries(this.kinds.get(k).nouns.map(n => [n, this.initialOf(n, data.dates)])) }
      open.forEach(([k, n], j) => { who[k].v[n] = vs[j] })
      yield who
    }
  }
  get assumed() { // assume 讀到的名詞
    if (!this._as) { this._as = new Set(); if (this.cfg.claim?.assume) this.visit(this.cfg.claim.assume, {}, y => { if (y.noun !== undefined) this._as.add(y.noun); if (y.op && y.list !== undefined) this._as.add(y.list) }) }
    return this._as
  }
  aboutIds(claim, f) { return Object.fromEntries(this.about(claim).map(k => [k, k[0] === 'L' ? 1 : f[k.slice(2)]])) }

  compileGroups() {
    const { roots, types, badS, gapS, lits, seeds } = this.links(this.cfg.claim)
    this.groups = new Map(); this.groupById = new Map()
    this.near = new Map() // 每個位置：規格裡寫出來、跟它有關的值（同一組的，§1.1）。text 的名字全部放在一池，所以另外記
    for (const ms of roots.values()) { const g = new Set(); for (const x of ms) this.near.set(x, g) }
    for (const [x, v] of lits) this.near.get(x)?.add(v)
    const text = { id: 'T', named: true, text: true, lits: this.litSet }
    this.groupById.set('T', text)
    let gid = 0
    for (const ms of roots.values()) {
      const bases = ms.map(s => this.base(types.get(s)))
      const g = { id: `${++gid}`, named: false, id1: ms.some(s => seeds.has(s)), txt: bases.some(b => b?.sig !== undefined), gap: ms.some(s => gapS.has(s)), lits: new Set() } // id1：是識別值（§5.1）
      if (bases.every(b => b?.type === 'integer') && ms.some(s => seeds.has(s)) && !ms.some(s => badS.has(s)) && !bases.some(b => b.scale || (b.min != null && b.max != null))) { // 有小數的照數字處理，不當成名字（D587）
        g.min = Math.max(...bases.map(b => b.min != null ? Number(b.min) : -Infinity)); g.max = Math.min(...bases.map(b => b.max != null ? Number(b.max) : Infinity))
        g.named = !(Number.isFinite(g.min) && Number.isFinite(g.max))
        // 組裡的上下限不一樣：有的名詞裝得下、有的裝不下的數，分成幾段 [從, 到]，離大家都裝得下的那一段近的在前
        const cuts = (k, far) => uniq(bases.map(b => b[k] != null ? Number(b[k]) : far)).sort((x, y) => x - y)
        const lo = cuts('min', -Infinity), hi = cuts('max', Infinity)
        g.outer = [...lo.slice(1).map((x, i) => [lo[i], x - 1]).reverse(), ...hi.slice(1).map((x, i) => [hi[i] + 1, x])]
      }
      this.groupById.set(g.id, g)
      ms.forEach((s, i) => this.groups.set(s, bases[i]?.type === 'text' ? text : g))
    }
    for (const [s, v] of lits) { const g = this.groups.get(s); if (g && !g.text) g.lits.add(g.named && typeof v === 'number' ? `\u0001${g.id}:${v}` : v) }
    // for 的編號也要問到別組的編號裡寫出來的數（§5.1「規格裡寫出來的每一個」）：清單一開始有 1，「挑得到 p」在 p 是 1 時挑不到；「a 是 p 而且 b 是 2」在 p 是 2 時也一樣（§1.1）
    this.numIn = new Map() // 寫出來的數 → 哪幾組照名字處理的編號
    for (const g of this.groupById.values()) if (g.id1 && !g.text) for (const v of g.lits) { const n = typeof v === 'number' ? v : typeof v === 'string' && v[0] === '\u0001' ? Number(v.slice(v.indexOf(':') + 1)) : NaN; if (Number.isFinite(n)) { if (!this.numIn.has(n)) this.numIn.set(n, new Set()); this.numIn.get(n).add(g) } }
    for (const k of this.cfg.claim?.for ?? []) {
      const g = this.groups.get(`n:${k}`)
      if (g?.named && !g.text) for (const n of this.numIn.keys()) if (n >= g.min && n <= g.max) g.lits.add(`\u0001${g.id}:${n}`)
    }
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
  dur(s) {
    const n = whole(parseDuration(s) / this.tick)
    if (!Number.isInteger(n) || (this.timed && n % 2)) throw new BadRange(`期間 ${s} 不是一格 ${this.cfg.tick} 秒的整數倍`)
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
    this.bounded = new Set() // 合得了的只有有限個的那一類名字：不能換成沒用過的（compileTexts）
    // 寫死的日期：每一個都當成一個時間點放在狀態裡（data.dates，和現在的差），規格讀到日期就讀它
    const secs = v => { const n = Date.parse(v) / 1000; if (!Number.isFinite(n)) throw new Error(`看不懂的時間點：${v}`); return n }
    this.dateSecs = uniq([...dates].map(secs)).sort((a, b) => a - b)
    this.dateIdx = new Map([...dates].map(v => [v, this.dateSecs.indexOf(secs(v))]))
    return durs
  }
  // §5.2 時間一格多長：所有期間（寫死的日期兩兩的差也算）的最大公因數 ÷（同時存在的時間點 ＋ 期限計時的個數 ＋ 1）。
  // 沒給 tickSeconds 就用它（cfg.fine 是細一倍的）；一個期間都沒有時只有先後要緊，隨便取一分鐘，grid 是 null。
  // 時間點和計時只數和主張有關的、範圍裡最多同時有幾個。每一種主體、每一筆各算一個；保證的 each 列了值用不完的參數時，做不做得到要看資料裡有沒有它，照清單的筆數算
  setTick(durs) {
    const gcd = (a, b) => b ? gcd(b, a % b) : a, ms = [...durs.map(d => Math.abs(parseDuration(d))), ...this.dateSecs.slice(1).map((d, i) => d - this.dateSecs[i])].map(v => Math.round(v * 1000)).filter(v => v > 0)
    this.grid = null
    if (this.timed && !this.cfg.replay) {
      const many = k => k === undefined || k === null ? 1 : Math.max(1, this.limit(k)), rows = Math.max(1, this.stored.filter(k => this.relevant(k) && this.nounType(k).type === 'list').reduce((n, k) => n + this.sizeOf(k), 0))
      let n = 1
      for (const k of this.stored) if (this.relevant(k)) {
        const t = this.nounType(k)
        n += many(this.nounKind.get(k)) * (t.type === 'instant' ? 1 : t.type === 'list' ? Object.values(t.fields).filter(f => this.base(f)?.type === 'instant').length * this.sizeOf(k) : 0)
      }
      for (const m of this.info.values()) if (this.ops.has(m.key) && (this.rel === null || this.rel.ops.has(m.key))) for (const a of m.musts) if (a.within != null) n += (a.each ?? []).reduce((p, e) => p * (typeof e !== 'string' ? many(this.kindOfLc(e.lifecycleId)) : this.nounType(e)?.type === 'ref' ? Math.max(1, this.sizeOf(this.nounType(e).list)) : this.howMany(e) < Infinity ? this.howMany(e) : rows), 1)
      this.clocks = n - 1
      if (ms.length) this.grid = ms.reduce(gcd) / 1000 / n
    }
    if (this.timed && !(this.cfg.tick > 0)) {
      if (this.cfg.replay) throw new BadRange('有時間的規格，重放要給 tickSeconds')
      this.cfg = { ...this.cfg, tick: (this.grid ?? 60) / (this.cfg.fine ? 2 : 1) }
    }
    this.tick = this.timed ? this.cfg.tick / 2 : TICK_DEFAULT // 內部單位：半格
    this.litDurs = durs.map(d => this.dur(d))
    this.durSum = this.litDurs.reduce((a, b) => a + Math.abs(b), 0)
  }
  // 主張和時間有沒有關係：有關的名詞裡有「現在」，或有關的保證有期限（recoverability 不受期限影響，§5.2）
  get clocked() { return this.timed && this.rel !== null && ((this.inc !== null && this.relevant(this.inc)) || this.cfg.claim.kind !== 'recoverability' && [...this.rel.ops].some(k => this.info.get(k)?.musts.some(a => a.within != null))) }

  // 一開始的現在是 now0（從 1970 起算的秒）時，每一個日期離現在多遠
  datesAt(now0) {
    return this.dateSecs.map(d => {
      const n = whole((d - now0) / this.tick)
      if (!Number.isInteger(n) || (this.timed && n % 2)) throw new BadRange(`寫死的日期彼此的間隔不是一格 ${this.cfg.tick} 秒的整數倍`)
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
    const ok = v => (min === null || v >= min) && (max === null || v <= max) && inGrid(v, t)
    const listed = this.cfg.numbers?.[key]
    if (min !== null && max !== null && howManyIn(min, max, t) <= SMALL_RANGE && !listed) {
      return { values: gridFrom(min, max, t), limited: false }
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
      if (this.cfg.withLits) vs = uniq([...vs, ...this.litInts]).filter(ok)
    } else { // §5.1：規格裡出現的每一個數和前後一格、0、1、2、型別的上下限。重放時加上反例裡出現的。呼叫的人給了 numbers、wide 就照給的
      const s = [...this.litInts, ...(this.cfg.replayInts ?? [])].flatMap(v => around(v, t))
      vs = uniq([...s, 0, 1, 2, ...(min !== null ? [min] : []), ...(max !== null ? [max] : [])]).filter(ok)
      if (!this._solving) vs = uniq([...vs, ...(this.solved(null).get(`n:${key}`) ?? [])]).filter(ok)
    }
    const full = min !== null && max !== null && vs.length === howManyIn(min, max, t)
    return { values: vs, limited: !full }
  }
  // 只列規格寫出來的數不夠：和算出來的數比（30 + 40）、幾個值互相比（b > a、c > b）時，要試的是把那個比較解出來的值。
  // 每一個比較和 effect 寫成一次式（名詞、清單的欄位當未知數），一個未知數的值 = 其他的各代候選值算出來的，比較的再加前後一格；
  // 解出來的又可以代進別的比較，一輪一輪做。輪數越多值越多，取一次呼叫（和 for、起點）要試的組合還放得下的最多輪。
  // 這只讓反例好找，不是試完了：照樣列限定。dates 是 null 時算整數，不然算時間點（和現在的差）
  solved(dates) {
    const key = dates === null ? '' : JSON.stringify(dates)
    this._solved ??= new Map()
    if (!this._solved.has(key)) { this._solving = true; try { this._solved.set(key, this.solve(dates)) } finally { this._solving = false } }
    return this._solved.get(key)
  }
  // 一個運算式可能是哪些一次式（if 的兩支、公式都展開）；不是數字的、看不懂的是空的。
  // o：time 算時間點和期間，不然算整數；over(名詞) 讀到的是不是傳進來的；slot(名詞, 是不是傳進來的) 未知數叫什麼；
  // date(第幾個日期)、count(式子)、sum(式子, 代號)；sum 是 null 時當成只有一筆
  linear(x, al, o, d = 0) {
    if (d > 30 || x === null || x === undefined || typeof x !== 'object') return []
    const go = y => this.linear(y, al, o, d + 1), num = t => { t = this.base(t); return t && (o.time ? t.type === 'instant' || t.type === 'duration' : t.type === 'integer') ? t : null }
    if (x.literal) { const { type, value } = x.literal; if (value == null) return []; if (o.time) { if (type === 'duration') return [one1(null, this.dur(value))]; const z = type === 'instant' ? o.date(this.dateIdx.get(value)) : null; return z ? [z] : [] } return type === 'integer' ? [one1(null, Number(value))] : [] }
    if (x.op === 'add' || x.op === 'sub') return x.args.slice(1).reduce((as, y) => { const bs = go(y); return as.flatMap(a => bs.map(b => plus(a, b, x.op === 'add' ? 1 : -1))).slice(0, 16) }, go(x.args[0]))
    if (x.op === 'if') return [...go(x.then), ...go(x.else)].slice(0, 16)
    if (x.op === 'count') return o.time ? [] : [one1(o.count(x))]
    if (x.op === 'sum') { const inner = { ...al, [x.as]: x.list }; return o.sum ? o.sum(x, inner) : this.linear(x.of, inner, o, d + 1) }
    if (x.formula !== undefined) return go(this.forms.get(x.formula))
    if (x.field !== undefined) return num(this.nounType(al[x.of])?.fields?.[x.field]) && (o.time || !this.groupF(al[x.of], x.field)?.named) ? [one1(`f:${al[x.of]}/${x.field}@${x.of}`)] : [] // 兩筆的同一個欄位是兩個值
    if (x.noun === undefined) return []
    if (x.noun === this.inc) return o.time ? [one1(null, 0)] : []
    const n = this.nouns.get(x.noun), over = o.over(x.noun)
    if (!over && n?.definedBy) return n.definedBy.formula !== undefined ? go(this.forms.get(n.definedBy.formula)) : []
    const t = num(this.nounType(x.noun))
    if (!t || (!o.time && this.nameN(x.noun))) return []
    if (!over && has(n, 'initial') && n.initial !== null && !this.changed.has(x.noun) && n.outside !== 'free' && t.type !== 'instant') return [one1(null, t.type === 'duration' ? this.dur(n.initial) : Number(n.initial))] // 不會變的設定
    return [one1(o.slot(x.noun, over))]
  }
  // §5.1 的候選值（D566）：把比較和存入寫成一次式，一輪一輪解出「其他的是試過的值時，這一個要是多少」，解出來的和前後各一格都試。
  // 第一輪只有一個未知數，就是算得出來的常數；之後每一輪代上一輪的值，一個接一個比的一輪推一個。組合太多時停下來，改給最大的門檻之後、最小的門檻之前連續的幾個
  solve(dates) {
    const claim = this.cfg.claim, time = dates !== null, one = !time ? 1 : this.timed ? 2 : 1, CMP = ['eq', 'neq', 'lt', 'lte', 'gt', 'gte'], none = new Map()
    if (!claim || (!time && (this.cfg.wide || this.cfg.replay))) return none
    const asked = new Set(claim.for ?? []), num = t => { t = this.base(t); return t && (time ? t.type === 'instant' || t.type === 'duration' : t.type === 'integer') ? t : null }
    const lin = (x, al, hide) => this.linear(x, al, { time, over: n => hide?.has(n) || asked.has(n), slot: n => `n:${n}`, date: k => dates.length ? one1(null, dates[k]) : null, count: () => '筆數', sum: null })
    const eqs = [], add = (as, bs, near, how) => { for (const a of as) for (const b of bs) { const e = pair(plus(a, b, -1)); if (e.v.size) eqs.push({ ...e, near, how }) } }
    // 同一個欄位的第二筆另外算一個未知數，試的值和第一筆相同
    const twins = new Set(), pair = e => { const v = new Map(), seen = new Map(); for (const [k, c] of e.v) { const s = slotOf(k), n = (seen.get(s) ?? 0) + 1; seen.set(s, n); const w = n > 1 ? `${s}@${n}` : s; if (n > 1) twins.add(w); v.set(w, c) } return { c: e.c, v } }
    const see = (x, al, hide) => this.visit(x, al, (y, a) => {
      if (CMP.includes(y.op)) add(lin(y.args[0], a, hide), lin(y.args[1], a, hide), true, y.op)
      if (y.happens) for (const [k, w] of Object.entries(y.happens.with ?? {})) add(lin({ noun: k }, {}, new Set([k])), lin(w, a, hide), true)
    }, hide)
    for (const k of CLAIM_PARTS) if (claim[k]) see(claim[k], {})
    const ops = [...this.info.values()].filter(m => this.rel.ops.has(m.key))
    for (const m of ops) {
      for (const e of m.exprs) if (e.set === undefined || this.relevant(e.set)) {
        see(e.x, e.al, e.hide)
        for (const c of e.cells?.flat() ?? []) for (const z of c !== null && typeof c === 'object' ? Object.values(c) : [c]) if (typeof z === 'string') { const v = time ? ISO.test(z) && dates.length ? dates[this.dateIdx.get(z)] : /^-?P/.test(z) ? this.dur(z) : null : /^-?\d+$/.test(z) ? Number(z) : null; if (v !== null && v !== undefined) add(lin(e.x, e.al, e.hide), [one1(null, v)], true) }
      }
      // 存進去的：要讓存下來的是某個值，傳進來的就要是解出來的；反過來，存下來的可能是傳進來的
      for (const s of m.sets) if (this.relevant(s.noun)) {
        const hide = new Set([...m.params, ...(m.outcomes.find(o => o.key === s.outcome)?.choices ?? []).map(c => c.noun)]), into = (slot, y, al) => { const as = lin(y, al, hide); if (!as.length) return
          // 型別的上下限：剛好超出的那一個也要試（D584 (3)）。讀到的不管是什麼名詞、欄位都列，下面一輪一輪代就會沿著「存進去」往回傳（D587 (11)）
          const t = this.base(slot[0] === 'n' ? this.nounType(s.noun) : this.nounType(s.noun).fields[slot.split('/')[1]])
          if (!time) for (const [v, how] of [[t?.min, 'lt'], [t?.max, 'gt']]) if (v != null) add(as, [one1(null, Number(v))], true, how)
          if (!as.some(a => [...a.v.keys()].some(k => slotOf(k) === slot))) add([one1(slot)], as, false) }
        if (!s.x.edit) { if (num(this.nounType(s.noun)) && this.nounType(s.noun).type !== 'list') into(`n:${s.noun}`, s.x, {}) } else {
          for (const [f, y] of Object.entries(s.x.edit.change?.set ?? {})) into(`f:${s.noun}/${f}`, y, { [s.x.edit.change.as]: s.noun })
          for (const y of s.x.edit.add ?? []) for (const [f, w] of Object.entries(y.record ?? {})) into(`f:${s.noun}/${f}`, w, {})
        }
      }
    }
    for (const e of this.envs) if (this.rel.lcs.has(e.lc)) for (const x of e.exprs) see(x, {})
    if (!eqs.length) return none
    for (const w of twins) eqs.push({ c: 0, v: new Map([[slotOf(w), 1], [w, -1]]), near: false })
    const typeOf = s => { s = slotOf(s); if (s === '筆數') return { type: 'integer', min: 0, max: 3 }; if (s[0] === 'n') return this.base(this.nounType(s.slice(2))); const [l, f] = s.slice(2).split('/'); return this.base(this.nounType(l).fields[f]) }
    const vars = uniq(eqs.flatMap(e => [...e.v.keys()])), at = new Map(vars.map(s => {
      const t = typeOf(s)
      if (s === '筆數') return [s, [0, 1, 2, 3]]
      if (t.type === 'duration') return [s, []]
      return [s, (time ? (s[0] === 'n' ? this.cands(s.slice(2), { vals: {}, dates }).values : [0, one]) : this.intCands(s[0] === 'n' ? s.slice(2) : '', t).values).filter(v => typeof v === 'number')]
    }))
    const fits = (t, v) => (t.scale ? inGrid(v, t) : Number.isSafeInteger(v)) && (time ? !this.timed || v % 2 === 0 : (t.min == null || v >= Number(t.min)) && (t.max == null || v <= Number(t.max)))
    // 一輪之後一次要試幾組：每一個相關操作的參數和挑的值、for、一開始不知道是哪一個的
    const cost = m => { const size = ks => ks.reduce((n, k) => n * Math.max(1, m.get(`n:${k}`)?.length ?? 1), 1), open = [...this.stored].filter(k => this.relevant(k) && !has(this.nouns.get(k), 'initial'))
      return Math.max(...ops.map(q => size(uniq([...q.params, ...q.outcomes.flatMap(o => (o.choices ?? []).map(c => c.noun))]))), size([...asked]) * 10, size(open) * 5, ...[...m.values()].map(v => v.length * 20)) }
    // 連在一起互相比的最多有幾個：一串 n 個，先算只有一個未知數的，再代 n − 1 輪就到得了最後一個
    const up = new Map(vars.map(s => [s, s])), root = s => { while (up.get(s) !== s) s = up.get(s); return s }
    for (const e of eqs) { const [h, ...t] = e.v.keys(); for (const s of t) up.set(root(s), root(h)) }
    const size = s => vars.filter(r => root(r) === root(s)).length, chain = Math.max(...vars.map(size))
    // 走一輪：vals 是代進去的值；single 只看一個未知數的；回傳每個未知數解出來的
    const round = (vals, single) => {
      const got = new Map()
      for (const e of eqs) if (!single || e.v.size === 1) for (const [s, k] of e.v) {
        const rest = [...e.v].filter(z => z[0] !== s), t = typeOf(s); if (s === '筆數' || t.type === 'duration') continue
        let sums = [e.c]
        for (const [r, c] of rest) sums = uniq(sums.flatMap(a => vals(r).map(v => a + c * v))).slice(0, 400)
        for (const a of sums) { const v = -a / k; for (const w of e.near ? [Math.floor(v), Math.ceil(v)].flatMap(z => [z, z - one, z + one]) : [v]) if (fits(t, w)) { if (!got.has(s)) got.set(s, new Set()); got.get(s).add(w) } }
      }
      return got
    }
    const join = (a, b) => new Map([...a].map(([s, v]) => [s, uniq([...v, ...(b.get(s) ?? [])])])), most = this.cfg.maxCombos ?? 4000, turns = Math.min(6, chain), count = m => [...m.values()].reduce((n, v) => n + v.length, 0)
    const first = round(() => [], true), base = join(at, first)
    let now = base
    for (let i = 1; i < turns; i++) {
      const to = join(now, round(r => now.get(r)))
      if (count(to) === count(now)) return now
      if (cost(to) > most) break
      if (i === turns - 1) return to
      now = to
    }
    if (turns < 2) return base
    // 組合太多：只從門檻往下推，不是每一個值都代。一群互相比的，每一輪只代上一輪從門檻推出來的
    let key = new Map([...first].map(([s, v]) => [s, [...v]]))
    for (let i = 1; i < turns; i++) { const got = round(r => key.get(r) ?? (r === '筆數' ? at.get(r) : [])); key = new Map(vars.map(s => [s, uniq([...(key.get(s) ?? []), ...(got.get(s) ?? [])])]).filter(([, v]) => v.length)) }
    const tight = join(base, key)
    if (cost(tight) <= most * 8) return tight
    // 還是太多：每一個比較只取剛好成立的那一個值，一輪一輪代；加上最大的門檻之後、最小的門檻之前連續的幾個。型別的上下限不是門檻
    const just = new Map()
    for (let i = 0; i < turns; i++) for (const e of eqs) if (e.how !== 'neq') for (const [s, k] of e.v) {
      const rest = [...e.v].filter(z => z[0] !== s), t = typeOf(s); if (s === '筆數' || t.type === 'duration' || rest.some(z => !just.has(z[0]))) continue
      let sums = [e.c]; for (const [r, c] of rest) sums = uniq(sums.flatMap(a => [...just.get(r)].map(v => a + c * v))).slice(0, 12)
      const more = (e.how?.startsWith('gt') ?? false) === k > 0 // 要這麼大以上，不然是以下
      for (const a of sums) {
        const v = -a / k, w = !e.how || e.how === 'eq' ? v : e.how.endsWith('e') ? (more ? Math.ceil(v / one) : Math.floor(v / one)) * one : (more ? Math.floor(v / one) + 1 : Math.ceil(v / one) - 1) * one
        if (fits(t, w)) { if (!just.has(s)) just.set(s, new Set()); if (just.get(s).size < 6) just.get(s).add(w) }
      }
    }
    const marks = new Map(), res = join(base, just)
    for (const [s, v] of base) if (s !== '筆數') { const t = typeOf(s), k = root(s); marks.set(k, [...(marks.get(k) ?? []), ...v.filter(w => w !== Number(t.min) && w !== Number(t.max))]) }
    for (const [s, v] of res) if (s !== '筆數') {
      const t = typeOf(s), mid = marks.get(root(s)), hi = Math.max(...mid), lo = Math.min(...mid)
      if (mid.length) for (let i = 1; i < size(s); i++) for (const w of [hi + i * one, lo - i * one]) if (fits(t, w) && !v.includes(w)) v.push(w)
    }
    return res
  }
  // 候選值在每一段都有代表：每一個數本身，和它們隔開的每一段（型別裝得下的）
  everySegment(p, cuts) {
    if (!cuts) return false
    const t = this.nounType(p); if (t.scale) return false // 整數之間還有別的值
    const lo = t.min != null ? Number(t.min) : -Infinity, hi = t.max != null ? Number(t.max) : Infinity, vs = this.intCands(p, t).values
    const ends = [-Infinity, ...cuts, Infinity]
    return cuts.every(c => c < lo || c > hi || vs.includes(c)) && ends.slice(1).every((b, i) => {
      const from = Math.max(lo, ends[i] + 1), to = Math.min(hi, b - 1)
      return from > to || vs.some(v => v >= from && v <= to)
    })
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
      case 'enum': r = { values: t.values, limited: t.more !== undefined }; break
      case 'integer': r = this.nameN(key) ? { values: this.pool(data, this.groupN(key), t), limited: false } : this.intCands(key, t)
        if (r.limited && data.subs?.[`N:${key}`]?.length) r = { ...r, values: uniq([...r.values, ...data.subs[`N:${key}`].filter(i => i && typeof i.id === 'number').map(i => i.id)]) } // 已經在資料裡的主體一定指得到
        break
      case 'duration': {
        const l = this.cfg.numbers?.[key]
        r = l ? { values: l.map(v => Number(v) * (this.timed ? 2 : 1)), limited: true } : { values: [UNK], limited: false } // §5.1：期間一律不知道
        break
      }
      case 'text': r = { values: this.pool(data, this.groupById.get('T'), t), limited: !!this.partial?.has(t.sig ?? '') }; break
      case 'instant': { // §5.1：現在、每一個寫死的日期，各自加減每一個期間，再加上前後各一格
        const one = this.timed ? 2 : 1, base = [...(this.inc !== null ? [0] : []), ...(data.dates ?? [])]
        if (!base.length) base.push(0) // 「現在」和主張無關、沒有放（range.only），規格也沒有寫死的日期：哪一刻都一樣，還是要有值可以試
        const off = uniq([0, ...this.litDurs.flatMap(d => [d, -d]), ...this.durSums()])
        r = { values: uniq(base.flatMap(b => off.flatMap(d => [b + d - one, b + d, b + d + one]))), limited: true }
        if (!this._solving && !this.cfg.replay) r.values = uniq([...r.values, ...(this.solved(data.dates ?? []).get(`n:${key}`) ?? [])])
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
    this.meets = this.freshMeets()
    for (const v of this.meets.values) this.litSet.add(v)
    this.litNames = [...this.litSet]
    this.tracked = new Set((this.cfg.tracked ?? []).filter(x => !this.fixedName(x)))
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
      if (g.text && [...this.textKinds()].some(s => s !== '')) { this.pools.set(g.id, this.textPool(g, n, own, taken)); continue }
      for (const v of this.moreNames(g, taken)) { if (spares.length >= n) break; spares.push(v) }
      // 有的名詞裝不下的那幾段各準備一個：存進裝不下的名詞會不合型別（§1.5）。一個就夠：規格沒有寫到的數，除了這一步都一樣，
      // 那時候資料裡的、挑過的都可以換成大家都裝得下的數
      const outer = (g.outer ?? []).flatMap(o => { for (const v of this.within(g, o)) if (!taken.has(v)) return [v]; return [] })
      this.pools.set(g.id, { spares, all: uniq([...[...g.lits].filter(v => this.groupOf(v) === g), ...own, ...spares, ...outer]) })
    }
  }
  // fresh 挑的文字要避開的值，寫法不同也照字面比（§5.1「這次用掉的」，D587 (1)）。有差別的時候：挑的值有地方拿去比，而且主張是 recoverability、reachability，或有 choices 的限制。
  // 走到挑之前一定先用掉的也算：別的相關操作建立的主體、用 fresh 挑的，和存進有關的名詞的。
  // values：enum 那一邊的值，要試進文字裡；sigs：要一起分類的文字寫法，才準備得到兩邊都裝得下的名字。short：有限卻多到列不完，wide：不是 fresh 要避開的，所以走得到的例子照樣算數
  freshMeets() {
    const out = { values: new Set(), sigs: [], short: false, wide: false }, claim = this.cfg.claim
    if (!claim || this.cfg.replay) return out
    const see = (t, sigs, far = false) => { t = this.base(t); if (t?.type === 'enum') { for (const v of t.values) out.values.add(v); if (t.more !== undefined && !(far && claim.kind === 'reachability')) out.short = true } // far：先用掉的，超過 64 個值時總有別的可以先用，reachability 不會因此走不到
      else if (this.freshKind(t) === 'text') sigs.add(t.sig ?? '') }
    // 不分哪一種主張、也不管有沒有 fresh：用不完的文字（參數、挑的、for、fixed、主體名字、存下來的）和同一組裡（比過、互相存入、with）值有限的位置，那些值都要試得到（D587 (1)）
    const ops = [...this.info.values()].filter(m => this.rel?.ops.has(m.key)), live = new Set([...claim.for ?? [], ...ops.flatMap(m => [...m.params, ...m.outcomes.flatMap(o => (o.choices ?? []).map(c => c.noun))]), ...[...this.rel?.hosts ?? []].filter(k => k[0] === 'N').map(k => k.slice(2)), ...this.rel?.nouns ?? []])
    const { roots, firm } = this.links(claim)
    for (const all of roots.values()) {
      const sigs = new Set(), group = all.filter(s => live.has(slotNoun(s)))
      if (!group.some(s => this.base(this.slotType(s))?.type === 'text')) continue
      const old = out.short; out.short = false
      for (const s of group) see(this.slotType(s), sigs)
      out.wide ||= out.short && group.some(s => firm.has(s)); out.short = old // 只是互相存入的，照來源的型別和 textPool 的分類就看得出來
      if (sigs.size > 1) out.sigs.push(sigs)
    }
    for (const m of this.info.values()) if (this.rel?.ops.has(m.key)) for (const x of this.openPicks(claim, m, true)) if (this.freshKind(this.nounType(x)) === 'text' && this.compared(claim, x)) {
      const sigs = new Set(), tight = m.outcomes.some(o => (o.choices ?? []).some(c => c.noun === x) && m.exprs.some(e => e.at === o.key)), read = this.readParams(m, claim, n => this.storedSet.has(n))
      see(this.nounType(x), sigs)
      for (const p of m.params) if (tight || read.has(p) || this.kinds.has(`N:${p}`) || this.howMany(p) === 1) see(this.nounType(p), sigs) // 只有一個值的，沒有地方讀也換不了別的
      for (const o of m.outcomes) if ((o.choices ?? []).some(c => c.noun === x)) for (const c of o.choices) see(this.nounType(c.noun), sigs)
      for (const k of this.stored) { const t = this.nounType(k); if (t.type === 'list' && t.identity && this.relevant(k)) see(t.fields[t.identity], sigs) }
      for (const q of this.kinds.values()) if (q.type === 'N' && q.made && (this.rel.kinds.has(q.id) || this.rel.hosts.has(q.id))) see(this.nounType(q.key), sigs, !this.rel.kinds.has(q.id))
      for (const k of this.rel.ops) for (const o of this.info.get(k)?.outcomes ?? []) for (const c of o.choices ?? []) if (c.fresh && c.noun !== x && this.freshKind(this.nounType(c.noun)) === 'text') see(this.nounType(c.noun), sigs, true)
      for (const s of this.kin(claim, x)) if (this.rel.nouns.has(slotNoun(s))) for (const from of this.flowSlots.get(this.flow.get(s)) ?? []) see(this.slotType(from), sigs, true)
      for (const n of this.nouns.values()) if (Array.isArray(n.initial)) { const t = this.type(n.type); if (t.identity && this.base(t.fields[t.identity])?.type === 'enum') for (const r of n.initial) out.values.add(r[t.identity]) }
      if (sigs.size > 1) out.sigs.push(sigs)
    }
    return out
  }
  slotType(s) { return s[0] === 'n' ? this.nounType(s.slice(2)) : this.type(this.nounType(slotNoun(s))?.fields?.[s.slice(s.lastIndexOf('/') + 1)]) }
  fixedName(v) { return this.litSet.has(v) || this.bounded.has(v) }
  // 文字有好幾種寫法時（D564 (4)(5)）：值會從一個流到另一個的（§1.1 的三種關係）放在一起分類，看合其中哪幾種。
  // 每一種都合的那一類用不完時，準備 n 個，其他類各一個：存進裝不下的名詞會不合型別，除了那一步都一樣。那一類有限時，用不完的每一類都準備 n 個。
  // 有限的類，值不能換成別的（bounded）；太多列不完的只試幾個（partial：標成沒有試完）
  textPool(g, n, own, taken) {
    const groups = new Map(), sets = [], all = new Set([...[...g.lits].filter(v => this.groupOf(v) === g), ...own])
    for (const [slot, r] of this.flow) { const [kind, key] = [slot[0], slot.slice(2)], t = this.base(kind === 'n' ? this.nounType(key) : this.nounType(key.split('/')[0]).fields[key.split('/')[1]]); const s = t?.sig ?? (t?.type === 'text' ? '' : null); if (s !== null) { if (!groups.has(r)) groups.set(r, new Set()); groups.get(r).add(s) } }
    this.madeFor = new Map(); this.partial = new Set()
    const done = new Set()
    for (const set of [...groups.values(), ...this.meets.sigs]) {
      const sigs = [...set].sort(), id = JSON.stringify(sigs)
      if (done.has(id)) continue
      done.add(id)
      const open = sigs.filter(s => { const t = this.typeOfSig(s); return t.type === 'text' })
      if (!open.length) continue // 都用得完：值直接列在型別裡
      const put = (v, on) => { all.add(v); if (!this.madeFor.has(v)) this.madeFor.set(v, new Set()); for (const s of on) this.madeFor.get(v).add(s) }
      const cs = sigs.some(s => textType(s).odd) ? null : classes(sigs)
      if (!cs) { const b = []; for (let i = 1; b.length < n; i++) if (!taken.has(`n${i}`)) b.push(`n${i}`); b.forEach(v => put(v, open)); sets.push(b); continue } // 算不出來：當成都合，結論另外擋（countedTexts、check）
      const rich = c => c.size === Infinity || c.size > HUGE, core = cs.find(c => !c.want.includes('0')), enough = core && rich(core)
      for (const c of cs) {
        const on = sigs.filter((s, i) => c.want[i] === '1' && open.includes(s))
        if (!on.length) continue
        if (rich(c)) {
          const b = [], k = !enough || c === core ? n : 1
          const some = sigs.length === 1 && sigs[0] === '' ? this.moreNames(g, taken) : words(sigs, c.want)
          for (const v of some) { if (b.length >= k) break; if (v !== '' && !taken.has(v)) b.push(v) }
          b.forEach(v => put(v, on)); sets.push(b)
        } else {
          let i = 0
          const most = c.size <= SMALL_RANGE ? SMALL_RANGE : 4
          const said = c.size <= SMALL_RANGE ? [] : this.specWords().filter(v => sigs.every((s, j) => fits(s, v) === (c.want[j] === '1'))) // 列不完的，規格寫出來的都要試
          for (const v of function * () { yield * said; yield * words(sigs, c.want) }()) { if (i++ >= most + said.length) break; put(v, on); if (!this.litSet.has(v)) this.bounded.add(v) }
          if (c.size > SMALL_RANGE) { on.forEach(s => this.partial.add(s)); if (this.meets.sigs.includes(set)) this.meets.short = true }
        }
      }
    }
    return { spares: sets.flat(), sets, all: [...all] }
  }
  typeOfSig(s) { return s === '' ? { type: 'text' } : this.texts.get(s) }
  groupOf(v) { const m = INT.exec(v); return this.groupById.get(m ? m[1] : 'T') } // 內部的名字是哪一組的
  * within(g, [a, b]) { // 一段裡的每一個數，從離大家都裝得下的那一段近的開始
    if (b < g.min) for (let v = b; v >= a; v--) yield this.enc(g, v)
    else for (let v = a; v <= b; v++) yield this.enc(g, v)
  }
  * moreNames(g, taken, prefix = 'n', like = null) {
    if (g.text && like !== null && [...this.textKinds()].some(s => s !== '')) { // 和 like 合同樣那幾種的
      const sigs = [...this.textKinds()].filter(s => !textType(s).odd)
      for (const w of words(sigs, sigs.map(s => fits(s, like) ? '1' : '0').join(''))) if (!taken.has(w)) yield w
      return
    } // 沒用過的名字；整數照組裡的上下限，每一個名詞都裝得下
    for (let i = 0; ; i++) {
      const v = g.text ? `${prefix}${i + 1}` : `\u0001${g.id}:${Number.isFinite(g.max) && !Number.isFinite(g.min) ? g.max - i : Math.max(1, Number.isFinite(g.min) ? g.min : 1) + i}`
      if (!taken.has(v)) yield v
    }
  }
  // t：這個名詞的型別。值不管從哪裡來都要合型別（§1.1），上下限剛好的那個數也算
  pool(data, g, t) {
    const vs = this.poolAll(data, g)
    if (g.text && this.madeFor) return vs.filter(v => { const to = this.madeFor.get(v); return (!to || to.has(t.sig ?? '')) && this.fitsText(v, t) !== false })
    if (g.text || (t.min == null && t.max == null)) return vs
    return vs.filter(v => { const n = decInt(v); return (t.min == null || n >= Number(t.min)) && (t.max == null || n <= Number(t.max)) })
  }
  poolAll(data, g) {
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
      const id = x.state.lifecycleId, set = new Set(statesIn(this.lcs.get(id), x))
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
        // 只算對主張說的那一個主體做的；操作沒有碰到那種主體時，每一次都算。說不出是哪一個時不知道（D570 (6)）
        let unk = false
        for (const k of Object.keys(c.about ?? {})) { const v = this.doneTo(a, k, c.about[k]); if (v === false) return false; if (v === UNK) unk = true }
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
  // 這一次是不是對種類 k 的 id 那一個做的（§2）：是、不是、說不出來。沒有碰到那種主體時每一次都算
  doneTo(a, k, id) {
    const m = this.opm.get(a.op)
    if (!m?.touch.includes(k)) return true
    const w = a.who[k]
    if (w !== null && w !== undefined) return isUnk(w) ? UNK : same(w, id)
    // 沒有那一個主體，或指的那一個還不存在、這次也沒有建立：參數指出是哪一個的，只對那一個不知道
    const n = k[0] === 'N' ? k.slice(2) : null, p = n !== null && m.params.includes(n) ? a.params[n] : n !== null && has(a.choices ?? {}, n) ? a.choices[n] : null
    return p === null || p === undefined || isUnk(p) || same(p, id) ? UNK : false
  }
  compileOp(x) {
    if (isOdd(x)) return () => UNK // 看不懂的運算，只會在和主張無關的地方（unable）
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
      if (this.blurOn?.has(x)) return UNK
      const l = a[0](c), r = a[1](c)
      if (l === null || r === null || isUnk(l) || isUnk(r)) return UNK
      if (typeof l === 'string') this.flags.nameOrder = true
      return f(l, r)
    }
    switch (x.op) {
      case 'all': return c => { for (const f of a) { const v = bool(f(c)); if (v !== true) return v } return true }
      case 'any': return c => { for (const f of a) { const v = bool(f(c)); if (v !== false) return v } return false }
      case 'not': return c => { const v = bool(a[0](c)); return v === UNK ? UNK : !v }
      case 'eq': if (this.unlike().has(x)) return () => UNK; return c => this.blurOn?.has(x) ? UNK : eq(a[0](c), a[1](c))
      case 'neq': if (this.unlike().has(x)) return () => UNK; return c => { if (this.blurOn?.has(x)) return UNK; const v = eq(a[0](c), a[1](c)); return v === UNK ? UNK : !v }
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
  // 有沒有碰到「別的主體」（§1.1）：只看要放好幾個主體去查的主張，除了主張說的那一個（編號 1）都是。
  // 主張沒有說是哪一個、又是用名詞指出來的：文字說「第一個以外的都算別的」，哪一個是第一個沒有寫，所以真的有好幾個時全部都算別的。
  // 重放時沒有個數的上限，看反例裡出現過幾個（cfg.seen）
  others(who) {
    this.several ??= this.cfg.claim ? this.othersMatter(this.cfg.claim) : true
    if (!this.several) return false
    for (const k of Object.keys(who)) {
      const id = who[k].id
      if (k[0] === 'L' ? id !== 1 : has(this.cfg.ids ?? {}, k) ? id !== this.cfg.ids[k] : (this.cfg.seen ? this.cfg.seen.get(k)?.size ?? 0 : this.limit(k)) > 1) return true
    }
    return false
  }

  // ── 操作 ──
  compileOps(anchors) {
    this.opm = new Map()
    for (const op of this.ops.values()) {
      const m = {
        ...this.info.get(op.key), idx: new Map(op.outcomes.map((o, i) => [o.key, i])), out: new Map(op.outcomes.map(o => [o.key, o])),
        conds: [], tables: [], choicePreds: new Map(), effects: new Map(op.outcomes.map(o => [o.key, new Map()])),
      }
      m.env = op.outcomes.filter(o => o.source === 'environment').map(o => o.key)
      m.successes = op.outcomes.filter(o => o.kind === 'success' && o.source !== 'environment').map(o => o.key)
      // 沒有寫的規則：所有成功結果都是外部決定的時候，選到的是那些
      if (!m.successes.length) m.successes = op.outcomes.filter(o => o.kind === 'success').map(o => o.key)
      // 沒有地方讀的參數試一個就夠（§5.1）。挑 fresh 時參數會擋住同一組的值，那時照樣每一個都試
      const read = this.readParams(m, this.cfg.claim, n => this.storedSet.has(n))
      for (const p of m.params) if (this.blocksFresh(m, p)) read.add(p)
      m.idle = new Set(m.params.filter(p => !read.has(p)))
      m.whole = new Set(m.params.filter(p => this.everySegment(p, this.fixedCuts(m, p, this.cfg.claim, n => this.relevant(n) && this.storedSet.has(n)))))
      this.opm.set(op.key, m)
    }
    this.must = []
    for (const { a, r } of anchors) {
      const m = this.opm.get(a.operationId)
      if (!m) continue
      if (a.kind === 'condition' || a.kind === 'permission') {
        if (a.predicate !== undefined) m.conds.push({ outcome: a.outcome, f: this.lazy(this.preds.get(a.predicate)) })
        else if (a.outcome !== undefined) m.conds.push({ outcome: a.outcome, f: () => UNK }) // 只有文字：可能通過也可能不通過（§1.5）
        else if (r.decisionTable) m.tables.push(this.compileTable(r.decisionTable))
      } else if (a.kind === 'choice') {
        if (!m.choicePreds.has(a.outcome)) m.choicePreds.set(a.outcome, [])
        m.choicePreds.get(a.outcome).push(this.lazy(this.preds.get(a.predicate)))
      } else if (a.kind === 'mustRun') this.must.push({ a, op: a.operationId })
    }
    for (const m of this.opm.values()) for (const { outcome, noun, x } of m.sets) {
      const map = m.effects.get(outcome)
      if (!map.has(noun)) map.set(noun, [])
      map.get(noun).push({ x, ...this.compileSet(noun, x) })
    }
    for (const u of this.must) {
      const { a } = u
      const m = this.opm.get(u.op)
      u.outcome = a.outcome ?? null
      u.within = a.within != null ? this.dur(a.within) : null
      // 沒寫就是整個操作一件事（§3.1）。每一項是參數 { p } 或主體 { k: 種類 }
      u.each = (a.each ?? []).map(e => typeof e === 'string' ? { p: e } : { k: this.kindOfLc(e.lifecycleId) }).filter(e => e.p !== undefined ? m.params.includes(e.p) : m.touch.includes(e.k))
      u.named = u.each.map(e => this.nameN(e.p ?? (e.k[0] === 'N' ? e.k.slice(2) : ''))) // 哪幾個是名字；enum 也是字串，但不是名字
      u.loose = this.cfg.claim ? this.looseMust(this.cfg.claim, a) : false
    }
    // 環境事件的條件；只有文字的是不知道（§1.3、§1.5）
    this.envEvents = this.envs.map(e => ({ ...e, fs: e.conds.map(x => x === null ? () => UNK : this.lazy(this.preds.get(x.predicate))) }))
    this.startGroups = new Set([...this.kinds.values()].filter(q => q.type === 'N' && !q.made && this.nameN(q.key)).map(q => this.groupN(q.key))) // 一開始就有的主體的名字是哪幾組
    // 有沒有用不完、又照數字處理的 fresh 整數：要記全部挑過的整數
    this.openInts = [...this.opm.values()].flatMap(m => m.outcomes).flatMap(o => o.choices ?? []).some(c => c.fresh && this.base(this.nounType(c.noun))?.type === 'integer' && !this.runsOut(c.noun))
    this.freshGroups = new Set([...this.opm.values()].flatMap(m => m.outcomes).flatMap(o => o.choices ?? []).filter(c => c.fresh && this.nameN(c.noun)).map(c => this.groupN(c.noun)))
  }
  next(lcKey, state, event) { return this.lcs.get(lcKey).states[state]?.on?.[event] }

  // 決策表（§1.5）。凡是可能選到的結果，每一個都可能：
  //  輸入不知道時，把它換成每一種可能的值（種類多的取格子的端點前後和一個別的值）各看一次，選到的全部算；
  //  輸入是「沒有」時，和它比的每一格都可能符合也可能不符合；沒有一列符合（缺口）時，它的列寫出來的每一個結果都可能。
  compileTable(dt) {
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
    const order = k => (dt.inputs ?? []).indexOf(k) // 一列從左往右看：照 inputs 的順序
    const rows = dt.rules.map(r => ({ result: r.then.result, when: Object.entries(r.when ?? {}).sort((a, b) => order(a[0]) - order(b[0])) }))
    const inputs = uniq(rows.flatMap(r => r.when.map(w => w[0]))), fns = new Map(inputs.map(i => [i, this.fn(this.inputExpr(i))]))
    const guesses = (i, d) => { // 不知道的輸入可能是哪些值
      const x = this.inputExpr(i), t = x.noun !== undefined ? this.nounType(i) : null, b = t && this.base(t)
      const cells = rows.flatMap(r => r.when.filter(w => w[0] === i).flatMap(w => Array.isArray(w[1]) ? w[1] : [w[1]]))
      const flat = cells.flatMap(c => c !== null && typeof c === 'object' ? Object.values(c) : [c])
      let vs
      if (x.predicate !== undefined || b?.type === 'boolean' || flat.every(c => typeof c === 'boolean')) vs = [true, false]
      else if (b?.type === 'enum') vs = b.values
      else if (b ? ['integer', 'instant', 'duration'].includes(b.type) && !this.nameN(i) : flat.every(c => /^-?\d+$/.test(c) || ISO.test(c) || /^-?P/.test(c))) {
        vs = uniq(flat.flatMap(c => { const n = lit(c, 0, d); return [n - 1, n, n + 1] })).filter(v => b?.type !== 'integer' || ((b.min == null || v >= Number(b.min)) && (b.max == null || v <= Number(b.max))))
        if (!vs.length) vs = this.sampleInts(b ?? {}) // 列的數都超出型別的上下限：哪一列都對不上，還是要有值可以試
      } else { const g = this.groupN(i), num = g?.named && !g.text; vs = [...flat.map(c => num ? this.enc(g, Number(c)) : c), OTHER] }
      return t?.optional ? [null, ...vs] : vs
    }
    const all = rows.map(r => r.result)
    return ctx => { // 可能選到的結果
      const d = ctx.d, vals = inputs.map(i => this.blurOn?.has(`格 ${i}`) ? UNK : fns.get(i)(ctx)), out = new Set(), real = new Map(inputs.map((i, j) => [i, vals[j]]))
      // 用到不知道的：有一列在對不上之前先看到不知道的格子（§1.5）
      out.unk = rows.some(r => { for (const [i, cell] of r.when) { const m = match(cell, real.get(i), d); if (m === false) return false; if (m === UNK) return true } return false })
      for (const c of product(vals.map((v, j) => isUnk(v) ? guesses(inputs[j], d) : [v]))) {
        const at = new Map(inputs.map((i, j) => [i, c[j]]))
        let sure = false, may = false
        const hit = new Set() // 確定對上的列給的結果
        for (const r of rows) {
          let s = true
          for (const [i, cell] of r.when) { const m = match(cell, at.get(i), d); if (m === false) { s = false; break } if (m === UNK) s = UNK }
          if (s !== false) { out.add(r.result); may = true }
          if (s === true) { sure = true; hit.add(r.result) }
        }
        if (hit.size > 1) out.split = true // 矛盾：對上的列給的不同
        if (!sure && !(out.unk && may)) out.gap = true // 缺口：作者補的那一列可能給別的，不算確定（§1.5）。不知道的輸入補成這組值會落在缺口也算（D574 (1)）
      }
      // 沒有答案（缺口、矛盾、讀到不知道的格子）：這張表的列寫出來的每一個結果都可能，已經對不上的列也算（§1.5，D570 (3)）
      if (out.gap || out.split || out.unk) { for (const k of all) out.add(k); out.open = true }
      return out
    }
  }
  // effect 的右邊：運算式或改清單
  compileSet(noun, v) {
    if (!v.edit) { const f = this.fn(v), g = this.groupN(noun); return { f: c => this.enc(g, f(c)) } }
    const e = v.edit
    const rm = e.remove && { as: e.remove.as, where: e.remove.where ? this.fn(e.remove.where) : null }
    const ch = e.change && { as: e.change.as, where: e.change.where ? this.fn(e.change.where) : null, set: Object.entries(e.change.set).map(([k, x]) => [k, this.fn(x)]) }
    return { rm, ch, add: (e.add ?? []).map(x => this.fn(x)) }
  }
  // 同一個結果對同一個名詞的每一個 effect，都用操作之前的值算，再合併（§1.4 第 6 點，D570 (2)）。
  // 回傳 { v, unk：有算出不知道的, clash：兩個 effect 對同一個地方算出不同的，或比不出來 }。一個整份換掉、另一個逐筆改的，前面就擋掉了（problems）
  applySets(noun, es, c) {
    if (es[0].f) {
      const vs = es.map(e => e.f(c) ?? null), dim = v => isUnk(v) || (Array.isArray(v) && v.some(r => Object.values(r).some(isUnk))), unk = vs.some(dim)
      const clash = vs.length > 1 && (unk || vs.some(v => !same(v, vs[0])))
      return { v: clash ? UNK : vs[0], unk, clash }
    }
    const t = this.nounType(noun), kind = this.nounKind.get(noun)
    const rows = kind ? c.who?.[kind]?.v[noun] ?? UNK : c.d.vals[noun] // changes 改的是存下來的那個
    const test = (w, as, r) => { if (!w) return true; c.al[as] = r; const b = w(c); c.al[as] = undefined; return b === true || b === false ? b : UNK }
    const shared = (a, b) => (a.rm && b.ch) || (a.ch && b.rm) || (a.ch && b.ch && a.ch.set.some(([k]) => b.ch.set.some(([q]) => q === k)))
    if (isUnk(rows) || rows === null) return { v: UNK, unk: true, clash: es.some((a, i) => es.some((b, j) => j < i && shared(a, b))) } // 看不出有哪幾筆：會不會改到同一個地方也看不出來
    let whole = false, unk = false, clash = false
    const out = []
    for (const r of rows) {
      const gone = es.map(e => e.rm ? test(e.rm.where, e.rm.as, r) : false)
      const hit = es.map((e, i) => e.ch && gone[i] !== true ? test(e.ch.where, e.ch.as, r) : false) // 同一個 effect 先移除再改
      if (gone.includes(UNK) || hit.includes(UNK)) whole = true // 看不出有哪幾筆、改了哪幾筆
      if (hit.some((h, i) => h !== false && gone.some((g, j) => j !== i && g !== false))) whole = clash = true
      if (gone.includes(true)) continue
      const n = { ...r }, by = new Map()
      es.forEach((e, i) => { if (hit[i] === false) return; c.al[e.ch.as] = r; for (const [k, f] of e.ch.set) { if (!by.has(k)) by.set(k, []); by.get(k).push(hit[i] === UNK ? UNK : f(c) ?? null) } c.al[e.ch.as] = undefined })
      for (const [k, vs] of by) {
        const dim = vs.some(isUnk), apart = vs.length > 1 && (dim || vs.some(v => !same(v, vs[0])))
        if (dim) unk = true
        if (apart) clash = true
        n[k] = apart ? UNK : vs[0]
      }
      out.push(by.size ? this.encRow(noun, n) : r)
    }
    for (const e of es) for (const f of e.add) {
      const r = f(c)
      if (r === null || isUnk(r)) { whole = true; continue }
      const n = Object.fromEntries(Object.keys(t.fields).map(k => [k, r[k] ?? null]))
      if (Object.values(n).some(isUnk)) unk = true
      out.push(this.encRow(noun, n))
    }
    return { v: whole ? UNK : this.normList(out, t), unk: unk || whole, clash }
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
  // §5.1「會加也會減的整數」要看到多少、清單要放幾筆才碰得到門檻，照文字自己算：
  // - 和它比的最大的數 ＋ 2；一次不只加一時，2 換成一次最多會加的數的兩倍；起始值更大時從起始值算；往負的方向也一樣。
  // - 和它比的是 fixed、free、參數、挑的值時，那個數是試過的最大的；是另一個會變的數時，是那個數存得進去的最大的，也自己加減的照它自己的上限。
  // - 主張、條件、決策表的格子、effect 裡的比較都算。它先存進別的名詞或欄位再拿去比的，沿存進去的式子換回它再算。
  // 上限用呼叫的人給的，沒給用這裡算的；給得比較緊、又真的擋下來過，不能說成立（tight）。封頂的（compileCounters）和型別自己有上下限的那一邊不用。
  compileBounds() {
    this.bounds = new Map() // 名詞 → { up, down }：照文字至少要看到多少
    this.cap = { max: { ...this.cfg.max }, min: { ...this.cfg.min } }
    this.pastBy = new Set() // 真的被擋下來過的：「名詞↑」「名詞↓」
    this.typed = new Set() // 型別有寫上下限，可是離太遠、先照沒有寫的看的（cfg.typed 是 'cap' 時，D584 (2)）：「名詞↑」「名詞↓」
    this.rows = new Map() // 清單 → 主張以外的條件要幾筆才碰得到
    this.points = [] // 主張以外的條件，剛好相等時清單有幾筆、會變的整數是多少：{ n, lo, hi, by：哪個操作或環境事件的 }
    const claim = this.cfg.claim
    if (!claim || this.cfg.replay || this.cfg.noCounterCap) return
    const bare = k => k[0] === 'n' ? k : k.replace(/@[^@]*$/, ''), CMP = ['eq', 'neq', 'lt', 'lte', 'gt', 'gte'], asked = new Set(claim.for ?? []), sums = []
    const lin = (x, al, hide) => this.linear(x, al, { time: false, over: n => hide?.has(n) || asked.has(n), slot: (n, over) => `${over ? 'p' : 'n'}:${n}`, count: y => `c:${y.list}`, sum: (y, inner) => [...lin(y.of, inner, hide), one1(`s:${sums.push({ list: y.list, forms: lin(y.of, inner, hide) }) - 1}`)] })
    let by = null // 現在看的是哪個操作、哪個環境事件的條件
    const cmps = [], put = (as, bs, mine) => { for (const a of as) for (const b of bs) { const e = plus(a, b, -1); if (e.v.size) cmps.push({ e, mine, by }) } }
    const see = (x, al, hide, mine = false) => this.visit(x, al, (y, a) => {
      if (CMP.includes(y.op)) put(lin(y.args[0], a, hide), lin(y.args[1], a, hide), mine)
      if (y.happens) for (const [k, w] of Object.entries(y.happens.with ?? {})) put(lin({ noun: k }, {}, new Set([k])), lin(w, a, hide), mine)
    }, hide)
    for (const k of CLAIM_PARTS) if (claim[k]) see(claim[k], {}, null, k !== 'assume')
    const from = new Map(), src = (slot, y, al, hide) => { if (!from.has(slot)) from.set(slot, []); from.get(slot).push(...lin(y, al, hide)) }
    for (const m of this.info.values()) if (this.rel.ops.has(m.key)) {
      by = { operation: m.key }
      for (const e of m.exprs) if (e.set === undefined || this.relevant(e.set)) {
        see(e.x, e.al, e.hide)
        for (const c of e.cells?.flat() ?? []) for (const z of c !== null && typeof c === 'object' ? Object.values(c) : [c]) if (typeof z === 'string' && /^-?\d+$/.test(z)) put(lin(e.x, e.al, e.hide), [one1(null, Number(z))], false)
      }
      for (const s of m.sets) if (this.relevant(s.noun)) {
        const hide = new Set([...m.params, ...(m.outcomes.find(o => o.key === s.outcome)?.choices ?? []).map(c => c.noun)])
        if (!s.x.edit) src(`n:${s.noun}`, s.x, {}, hide)
        for (const [f, y] of Object.entries(s.x.edit?.change?.set ?? {})) src(`f:${s.noun}/${f}`, y, { [s.x.edit.change.as]: s.noun }, hide)
        for (const y of s.x.edit?.add ?? []) for (const [f, w] of Object.entries(y.record ?? {})) src(`f:${s.noun}/${f}`, w, {}, hide)
      }
    }
    for (const e of this.envs) if (this.rel.lcs.has(e.lc)) { by = { lifecycle: e.lc, event: e.event }; for (const x of e.exprs) see(x, {}, null) }
    const ends = vs => vs.length ? [Math.min(...vs), Math.max(...vs)] : [0, 0], join = rs => ends(rs.flat()), of = t => { t = this.base(t); return [t?.min != null ? Number(t.min) : -Infinity, t?.max != null ? Number(t.max) : Infinity] }
    const starts = slot => { // 一開始存著的
      const k = slot.slice(2).split('/')[0], n = this.nouns.get(k)
      if (slot[0] === 'f') return (n.initial ?? []).map(r => Number(r[slot.split('/')[1]])).filter(Number.isFinite)
      return has(n, 'initial') && n.initial !== null ? [Number(n.initial)] : has(n, 'initial') ? [] : this.tried(k)
    }
    const self = (e, slot) => [...e.v.keys()].some(k => bare(k) === slot)
    const within = ([a, b], [lo, hi]) => a > b ? [a, b] : [Math.min(Math.max(a, lo), hi), Math.max(Math.min(b, hi), lo)]
    const range = (k, busy) => { // 一個未知數最小、最大可能是多少
      const slot = bare(k), key = slot.slice(2)
      if (slot[0] === 'c') return [0, this.sizeOf(key)]
      if (slot[0] === 's') { const s = sums[Number(key)], [a, b] = join(s.forms.map(e => total(e, busy))), n = this.sizeOf(s.list); return [Math.min(0, a * n), Math.max(0, b * n)] }
      if (slot[0] === 'p') return ends(this.tried(key))
      const t = of(slot[0] === 'f' ? this.nounType(key.split('/')[0]).fields[key.split('/')[1]] : this.nounType(key))
      if (t.every(Number.isFinite) && !(this.cfg.typed === 'cap' && slot[0] === 'n' && this.changed.has(key) && t[1] - t[0] > 16)) return t // 範圍很大的先照沒有寫的看（D584 (2)）
      if (busy.includes(slot)) return within(ends(starts(slot)), t)
      if (slot[0] === 'n' && !this.changed.has(key)) return ends([...starts(slot), ...this.tried(key)])
      const list = from.get(slot) ?? [], r = join([starts(slot), ...list.filter(e => !self(e, slot)).map(e => total(e, [...busy, slot]))])
      if (slot[0] === 'n' && laps(slot).length) { const b = need(key, busy); return within([Math.min(r[0] - b.less, b.down), Math.max(r[1] + b.more, b.up)], t) } // 從設成的數再加、再減一次也要放得下
      return within(r, t)
    }
    const total = (e, busy) => [...e.v].reduce(([a, b], [k, c]) => { const [lo, hi] = range(k, busy); return c > 0 ? [a + c * lo, b + c * hi] : [a + c * hi, b + c * lo] }, [e.c, e.c])
    // 比較裡的名詞、欄位換成存進去的式子；別的操作的參數和這裡同名的不是同一個，名稱加上記號
    let turn = 0
    const swap = e => [...e.v].filter(([k]) => 'nf'.includes(k[0])).flatMap(([k, c]) => (from.get(bare(k)) ?? []).filter(s => !self(s, bare(k))).map(s => { const t = `@${++turn}`, v = new Map(e.v); v.delete(k); return plus({ c: e.c, v }, { c: s.c, v: new Map([...s.v].map(([q, w]) => [q[0] === 'n' ? q : `${bare(q)}${t}`, w])) }, c) }))
    const all = [...cmps]
    for (let i = 0, last = cmps, seen = new Set(); i < 4 && all.length < 400; i++) { last = last.flatMap(({ e, mine, by }) => swap(e).map(e => ({ e, mine, by }))).filter(({ e }) => { const k = JSON.stringify([e.c, [...e.v].map(([k, c]) => [bare(k), c])]); return e.v.size && !seen.has(k) && seen.add(k) }).slice(0, 200); all.push(...last) }
    // 存進去的式子繞一圈又讀到自己（a := a + 1，或 a := b、b := a + 1）：繞一圈加多少。沒有的就是只會設成某個數，值只有試過的那些，不用上限
    const loops = new Map(), laps = slot => {
      if (!loops.has(slot)) {
        const out = [], seen = new Set()
        for (let i = 0, now = from.get(slot) ?? []; i < 5 && now.length; i++) {
          out.push(...now.filter(e => self(e, slot)).map(e => plus(e, one1(slot), -1)))
          now = now.filter(e => !self(e, slot)).flatMap(swap).filter(e => { const k = JSON.stringify([e.c, [...e.v].map(([k, c]) => [bare(k), c])]); return !seen.has(k) && seen.add(k) }).slice(0, 100)
        }
        loops.set(slot, out)
      }
      return loops.get(slot)
    }
    const meets = (e, slot, busy) => { // 這個比較剛好相等時，slot 是多少
      const c = [...e.v].filter(([k]) => bare(k) === slot).reduce((n, [, c]) => n + c, 0)
      if (!c) return []
      const [a, b] = total({ c: e.c, v: new Map([...e.v].filter(([k]) => bare(k) !== slot)) }, busy)
      return [Math.ceil(Math.max(-a / c, -b / c)), Math.floor(Math.min(-a / c, -b / c))]
    }
    const need = (n, busy = []) => {
      const slot = `n:${n}`, now = [...busy, slot], base = [...starts(slot), ...all.flatMap(({ e }) => meets(e, slot, now))], [lo, hi] = ends(base)
      const step = join(laps(slot).map(e => total(e, now)))
      const room = d => d > 1 ? 2 * d : 2
      return { up: hi + room(step[1]), down: lo - room(-step[0]), more: Math.max(0, step[1]), less: Math.max(0, -step[0]) }
    }
    for (const n of this.stored) if (this.relevant(n) && this.changed.has(n) && this.base(this.nounType(n))?.type === 'integer' && !this.nameN(n)) {
      const b = need(n), [lo, hi] = of(this.nounType(n)), r = range(`n:${n}`, [])
      b.up = Math.max(b.up, r[1]); b.down = Math.min(b.down, r[0]) // 操作會直接設成的數都要放得下（D571 (4)），不然那個操作一次都做不成，它改的別的東西也看不到
      this.bounds.set(n, { up: Math.min(b.up, hi), down: Math.max(b.down, lo) })
      if (this.counterCap.has(n) || !laps(`n:${n}`).length) continue
      const far = this.cfg.typed === 'cap' ? 8 : Infinity
      if (hi === Infinity || hi - b.up > far) { if (hi !== Infinity && this.cap.max[n] === undefined) this.typed.add(`${n}↑`); this.cap.max[n] ??= b.up }
      if (lo === -Infinity || b.down - lo > far) { if (lo !== -Infinity && this.cap.min[n] === undefined) this.typed.add(`${n}↓`); this.cap.min[n] ??= b.down }
    }
    for (const { e, mine, by } of all) if (!mine) for (const k of e.v.keys()) if (k[0] === 'c' || (k[0] === 'n' && this.bounds.has(k.slice(2)))) { const v = meets(e, k, []); if (v.length) this.points.push({ n: k.slice(2), lo: Math.min(...v), hi: Math.max(...v), by }) }
    for (const { e, mine } of all) if (!mine) for (const k of e.v.keys()) if (k[0] === 'c') { const l = k.slice(2), v = meets(e, k, []); if (v.length) this.rows.set(l, Math.max(this.rows.get(l) ?? 0, v[0] + this.maxAdd(l))) }
  }
  // 一個整數的參數、挑的值、設定試過的值
  tried(k) { return this.cands(k, { vals: {}, dates: this.datesAt(this.startNows()[0]) }).values.filter(v => typeof v === 'number') }
  // 這些時刻裡，一份清單有過幾筆、一個整數有過多少：[最小, 最大]
  span(n, ds, [lo, hi] = [Infinity, -Infinity]) {
    const kind = this.nounKind.get(n), see = v => { const x = Array.isArray(v) ? v.length : v; if (typeof x === 'number') { lo = Math.min(lo, x); hi = Math.max(hi, x) } }
    for (const d of ds) if (!d.top) if (kind) for (const i of d.subs[kind] ?? []) i && see(i.v[n]); else see(d.vals[n])
    return [lo, hi]
  }
  // 呼叫的人給的上限比照文字算的緊，而且真的擋下來過
  tight() {
    const out = []
    for (const [n, b] of this.bounds) {
      if (this.pastBy.has(`${n}↑`) && this.cap.max[n] < b.up) out.push(`${n} 最多只看到 ${this.cap.max[n]}，至少要 ${b.up}`)
      if (this.pastBy.has(`${n}↓`) && this.cap.min[n] > b.down) out.push(`${n} 最少只看到 ${this.cap.min[n]}，至少要 ${b.down}`)
    }
    return out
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
    spend(600 + key.length * 2)
    d.key = key; d.id = this.dataByKey.size
    this.dataByKey.set(key, d)
    return d
  }
  // 走過資料裡每一個純量的值：cb(組, 值, 是不是一開始就有的主體的名字, 哪一個位置, 是不是由操作建立的主體的名字)
  eachValue(d, cb) {
    const one = (k, v) => {
      const t = this.nounType(k)
      if (v === null || v === undefined || isUnk(v)) return
      if (t.type !== 'list') { cb(this.groupN(k), v, false, `n:${k}`); return }
      for (const f of Object.keys(t.fields)) { const g = this.groupF(k, f); for (const r of v) if (r[f] !== null && r[f] !== undefined && !isUnk(r[f])) cb(g, r[f], false, `f:${k}/${f}`) }
    }
    for (const k of this.sys) one(k, d.vals[k])
    for (const q of this.kinds.values()) for (const i of d.subs?.[q.id] ?? []) if (i) {
      if (q.type === 'N' && !isUnk(i.id)) cb(this.groupN(q.key), i.id, !q.made, `n:${q.key}`, q.made) // 主體的名字也在資料裡
      for (const k of q.nouns) one(k, i.v[k])
    }
  }
  namesIn(d) { // 現在資料裡的名字
    if (d.names) return d.names
    const s = new Set()
    this.eachValue(d, (g, v) => { if (g?.named && typeof v === 'string') s.add(v) })
    return d.names = s
  }
  // 一開始就有的主體（沒有操作建立）現在放進來的名字。它們一直都在，可是 fresh 不用避開（§1.1）
  startNames(d) {
    if (d.top) return new Set()
    if (!d.startNames) { const s = new Set(); this.eachValue(d, (g, v, start) => { if (start && typeof v === 'string' && g?.named) s.add(v) }); d.startNames = s }
    return d.startNames
  }
  hasUnk(d) { return d.unk ??= d.top || JSON.stringify([d.vals, d.subs]).includes('"unknown"') }
  // 值合不合型別：'ok' | 'bad' | 'unk'。寫進去的「不知道」當成合型別（§1.5 最後「補成合型別的」）
  // 看不懂的樣式：流得過來的都是同一種寫法時一定合，不然不知道
  oddOk(t) {
    this._oddOk ??= new Map()
    if (!this._oddOk.has(t.sig)) {
      const by = new Map(), sig = s => { const [key, f] = s.slice(2).split('/'), b = this.base(s[0] === 'n' ? this.nounType(key) : this.nounType(key).fields[f]); return b?.sig ?? (b?.type === 'text' ? '' : null) }
      for (const [s, r] of this.flow) { const z = sig(s); if (z !== null) { if (!by.has(r)) by.set(r, new Set()); by.get(r).add(z) } }
      this._oddOk.set(t.sig, [...by.values()].some(s => s.has(t.sig) && s.size > 1) ? 'unk' : 'ok')
    }
    return this._oddOk.get(t.sig)
  }
  check(v, t, look) {
    t = this.type(t)
    if (v === null || v === undefined) return t.optional ? 'ok' : 'bad'
    if (isUnk(v)) return 'ok'
    switch (t.type) {
      case 'integer': if (typeof v === 'string') v = decInt(v); return inGrid(v, t) && (t.min == null || v >= Number(t.min)) && (t.max == null || v <= Number(t.max)) ? 'ok' : 'bad'
      case 'boolean': return typeof v === 'boolean' ? 'ok' : 'bad'
      case 'enum': return (t.sig === undefined ? t.values.includes(v) : this.fitsText(v, t)) ? 'ok' : 'bad'
      case 'text': { const f = typeof v === 'string' && this.fitsText(v, t); return f === null ? this.oddOk(t) : f ? 'ok' : 'bad' }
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
  * fill(keys, dates, sys, guessing = true) {
    const base = {}, sets = [], refs = []
    for (const k of keys) {
      const n = this.nouns.get(k), t = this.nounType(k)
      if (has(n, 'initial')) { base[k] = this.initialOf(k, dates); continue }
      const guess = n.outside !== 'fixed' && n.outside !== 'free'
      if (guess && guessing && this.relevant(k)) this.guessed = true // 和主張無關的沒寫也不影響（§1.2）
      if (guess && t.type === 'list') { base[k] = []; continue }
      if (t.type === 'ref') { refs.push(k); continue }
      const c = this.cands(k, { vals: sys, dates })
      if (c.limited && !guess && this.relevant(k)) this.startLimited = true
      sets.push([k, c.values])
    }
    for (const combo of product(sets.map(s => s[1]))) {
      const vals = { ...base }
      sets.forEach(([k], i) => { vals[k] = combo[i] })
      const look = l => vals[l] ?? sys[l]
      for (const rc of product(refs.map(k => this.cands(k, { vals: sys, dates }, look).values))) {
        const v2 = { ...vals }
        refs.forEach((k, i) => { v2[k] = rc[i] })
        spend(100 + keys.length * 16)
        yield Object.fromEntries(keys.map(k => [k, v2[k]]))
      }
    }
  }
  initStates(q) { return Object.fromEntries(q.lcs.map(k => [k, this.lcs.get(k).initial])) }
  // 一開始就有的主體，可以是哪些樣子
  born(kid, id, dates, sys) {
    const q = this.kinds.get(kid)
    return [...this.fill(q.nouns, dates, sys)].map(v => ({ id, v, s: this.initStates(q) }))
  }
  // 一個沒有動過的主體。一開始的值沒有寫的當成不知道：不能拿來說「確定」（§5.3）
  untouched(kid, id, data) {
    const all = this.born(kid, id, data.dates, data.vals)
    return { id, s: this.initStates(this.kinds.get(kid)), v: Object.fromEntries(this.kinds.get(kid).nouns.map(n => [n, all.length && all.every(i => same(i.v[n], all[0].v[n])) ? all[0].v[n] : UNK])) }
  }
  // 和一開始一模一樣，而且一開始只有這一種樣子：和沒有碰過相同，不用佔一個位置
  asBorn(i, kid, data) { const b = this.born(kid, i.id, data.dates, data.vals); return b.length === 1 && JSON.stringify([b[0].v, b[0].s]) === JSON.stringify([i.v, i.s]) }
  // 正要建立的那一個：建立的操作讀到的是 initial，沒有就是不知道
  fresh(kid, id, dates) {
    const q = this.kinds.get(kid)
    return { id, v: Object.fromEntries(q.nouns.map(k => [k, this.initialOf(k, dates)])), s: this.initStates(q), isNew: true }
  }
  // 起點太多、時間或記憶體用完時停在那裡：startsCut，之後不能當成範圍全部看完
  starts(max = Infinity) {
    this.startLimited = false; this.guessed = false; this.startsCut = false
    const out = new Set()
    try { for (const d of this.eachStart()) { if (out.size >= max && !out.has(d)) { this.startsCut = true; break } out.add(d) } } catch (e) { if (!(e instanceof Exhausted)) throw e; this.startsCut = true }
    return [...out]
  }
  * eachStart() {
    const lc = Object.fromEntries(this.sysLcs.map(k => [k, this.lcs.get(k).initial]))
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
          yield this.intern({ vals, lc, subs, picked: this.firstPicked(vals, subs), dates, top: false })
        }
      }
    }
  }

  // ── 呼叫（§1.4）──
  // 換掉不可用的事件之後可能是哪些結果；null = 不知道會變成什麼
  // lc(id, o) = 結果 o 的事件開始判斷時，那份 Lifecycle 的狀態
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
      const st = lc(id, o)
      return st === undefined || isUnk(st) ? uniq(Object.keys(this.lcs.get(id).states).map(stop)) : [stop(st)]
    })
    const out = new Set()
    // 狀態不知道，就算每一種狀態都得到同一個結果，也不確定（§1.5）
    out.unk = uniq(evs.map(e => e.lifecycleId)).some(id => { const st = lc(id, o); return st === undefined || isUnk(st) })
    for (const c of product(stops)) { const bad = c.filter(e => e !== null), r = bad.length ? repl(bad) : [key]; if (r.unk) out.unk = true; for (const k of r) out.add(k) }
    return out
  }
  // 結果 key 有沒有用到種類 k 的主體：改它的資料（和主張無關的也算）、觸發它的事件，或建立它
  uses(m, key, k) {
    const o = m.out.get(key)
    return (o.changes ?? []).some(n => this.nounKind.get(n) === k) || (o.events ?? []).some(e => this.kindOfLc(e.lifecycleId) === k) || (o.creates ? this.kindOfLc(o.creates) === k : false)
  }
  // 這次呼叫沒有那一種主體（指出它的參數或挑的值沒有值，§1.5）：讀到它的資料、狀態都是不知道
  nobody(k) { const q = this.kinds.get(k); return { id: null, v: Object.fromEntries(q.nouns.map(n => [n, UNK])), s: Object.fromEntries(q.lcs.map(n => [n, UNK])), nobody: true } }
  // 種類 k 是由挑的值指出來的，而那個值可以沒有
  mayPickNone(m, k) { return m.idBy[k]?.param === undefined && m.idBy[k]?.choice !== undefined && !!(this.nounType(k.slice(2)).optional || this.base(this.nounType(k.slice(2))).optional) }
  // 這個結果自己建立的主體，事件從初始狀態開始判斷（§1.4 第 2 點），不管指的那一個是不是已經有了
  lcOf(data, who) {
    return (id, o) => {
      const k = this.kindOfLc(id)
      return !k ? data.lc[id] : o?.creates && this.kindOfLc(o.creates) === k ? this.lcs.get(id).initial : who?.[k]?.s[id]
    }
  }
  // §1.4 第 1、2 點：換掉不可用的事件之後，可能是哪些結果
  select(data, m, params, who) {
    const c = this.ctx(data, params, null, null, who), lc = this.lcOf(data, who)
    let sureFail = Infinity, known = Infinity // known：不靠不知道的就確定的失敗裡最前面的
    const fails = new Set(), guess = [] // guess：靠不知道的，可能給出的失敗；null = 可能通過也算
    for (const q of m.conds) {
      const v = q.f(c)
      if (v === true) continue
      const i = m.idx.get(q.outcome)
      fails.add(i)
      if (v === false) { sureFail = Math.min(sureFail, i); known = Math.min(known, i) } else guess.push(i)
    }
    let canPass = true
    const succ = new Set(), told = new Set() // told：有答案的表給的成功結果
    for (const t of m.tables) {
      const rs = t(c), isFail = k => m.out.get(k)?.kind === 'failure'
      const f = [...rs].filter(isFail), s = [...rs].filter(k => !isFail(k))
      for (const k of f) fails.add(m.idx.get(k))
      if (!s.length) { canPass = false; sureFail = Math.min(sureFail, Math.max(...f.map(k => m.idx.get(k)))) }
      if (rs.gap) guess.push(-1)
      if (rs.open) guess.push(f.length ? Math.min(...f.map(k => m.idx.get(k))) : Infinity)
      else if (!s.length) known = Math.min(known, Math.max(...f.map(k => m.idx.get(k))))
      else for (const k of s) told.add(k)
      for (const k of s) succ.add(k)
    }
    if (told.size > 1) guess.push(Infinity) // 每一張都有答案、給的成功不同：每一個都可能，不算確定（D570 (3)）
    const raw = new Set([...fails].filter(i => i <= sureFail).map(i => m.outcomes[i].key))
    if (sureFail === Infinity && canPass) for (const k of succ.size ? succ : m.successes) raw.add(k)
    const sel = new Set()
    let blind = false
    for (const k of raw) { const r = this.swap(m, k, lc); if (r.unk) blind = true; for (const x of r) sel.add(x) }
    if (!sel.size) sel.add(null)
    // §1.5：用到不知道的就不確定，就算選到的只有一種。已經有更前面的失敗決定了，後面的才不用看
    const res = [...sel]
    res.unk = blind || guess.some(i => i <= known)
    return res
  }
  // 結果 key 建立的主體由名詞指出來時：那個名詞，和由參數還是挑的值給
  named(m, key) {
    const o = m.out.get(key), k = o?.creates ? this.kindOfLc(o.creates) : null
    if (k?.[0] !== 'N') return null
    const n = k.slice(2)
    return { kid: k, n, by: m.params.includes(n) ? 'param' : 'choice', fresh: (o.choices ?? []).some(c => c.noun === n && c.fresh) }
  }
  inst(data, kid, id) { return (data.subs[kid] ?? []).find(i => i && same(i.id, id)) }
  // §1.4 第 3、6 點：第 2 點之後的結果 key，挑完值、看過要建立的主體是不是已經有了，會是哪些。每一項：
  //  sel  選到的結果（換掉之後的，null = 不知道會變成什麼）；out 做完的是哪一個結果（null = 不知道會變成什麼）
  //  at   換成 whenExists 時，已經有的那一個；vague 不知道那一個有沒有；more 還有沒試到的新值
  settle(data, m, key, params, who) {
    if (key === null) return [{ sel: null, out: null, choices: {}, fresh: [], def: false }]
    const o = m.out.get(key), w = this.named(m, key)
    const taken = (at, def, vague = false) => o.whenExists != null
      ? { sel: o.whenExists, out: o.whenExists, choices: {}, fresh: [], def: def && !vague, at, kid: w.kid, vague }
      : { sel: null, out: null, choices: {}, fresh: [], def: false, at, kid: w.kid, vague }
    const lost = { sel: key, out: null, choices: {}, fresh: [], def: false, vague: true } // 不知道指的是哪一個：建立出來的是誰也不知道
    if (w?.by === 'param') {
      const id = params[w.n]
      if (id === null || id === undefined) return [{ ...lost, sel: null }]
      if (isUnk(id)) return [taken(null, false, true), lost]
      const at = this.inst(data, w.kid, id)
      if (at) return [taken(at, true)]
    }
    // 挑的值沒有值才沒有主體：不挑它的結果，看碰到別的主體的那幾次就好；一個主體都還沒有時，不知道做不做得到
    const dry = Object.keys(who).some(k => who[k].nobody && m.idBy[k]?.param === undefined && !(o.choices ?? []).some(c => c.noun === k.slice(2)))
    if (dry && Object.keys(who).every(k => !who[k].nobody || this.existing(data, k).length)) return []
    const ps = this.picks(data, m, key, params, who)
    if (ps.none === 'more') return [{ sel: key, out: key, choices: {}, fresh: [], def: false, more: true }] // 還有新的編號可以挑，只是沒有試
    if (ps.none) return [{ sel: key, out: null, choices: {}, fresh: [], def: false }]
    return [...(ps.dry || !ps.sure ? [{ sel: key, out: null, choices: {}, fresh: [], def: false }] : []), ...ps.list.flatMap(p => {
      const one = { sel: key, out: key, choices: p.choices, fresh: p.fresh, def: p.def && !dry }
      if (w?.by !== 'choice') return [one]
      const id = p.choices[w.n]
      if (isUnk(id) || id === null || id === undefined) return [taken(null, false, true), lost]
      const at = this.inst(data, w.kid, id)
      return at ? [taken(at, p.def)] : [one]
    })]
  }
  stats(m, sel) {
    const eff = k => { const o = m.out.get(k); return o.kind === 'success' || (o.changes?.length ?? 0) > 0 || (o.events?.length ?? 0) > 0 || (o.creates !== undefined && o.creates !== null) }
    const isSucc = k => k !== null && m.out.get(k).kind === 'success'
    return { sel, effAll: sel.every(k => k !== null && eff(k)), effAny: sel.some(k => k === null || eff(k)), succAll: sel.every(isSucc), succAny: sel.some(k => k === null || isSucc(k)) }
  }
  // 一組參數（和碰到的主體）的呼叫。選到的結果會因為挑的值不同時（挑到的主體已經有了），每一種各算一種呼叫：
  // §3.2「上面說的『參數』包括挑的值」。soft = 這一種的挑的值都不確定符不符合限制，只算可能選得到；unk = 選到的結果靠不知道的（§1.5），一樣只算可能。
  // 回傳 [{ sel、effAll…, soft, items }]
  branches(data, m, params, who) {
    const S = this.select(data, m, params, who)
    if (m.seeks && Object.keys(who).some(k => who[k]?.nobody && !m.mades.has(k))) S.unk = true // 這一次沒有給是哪一個，又用參數去找清單：不知道怎麼對應（D572 (2)）
    if (m.params.some(p => isUnk(params[p]) && this.givenAfar(m).has(p))) S.unk = true // 別的主體那一份不一定有東西可以給
    if (m.params.some(p => params[p] !== null && this.blindRef(data, p, who))) S.unk = true // 清單可能是空的，沒有東西可以給（D574 (2)）
    const items = S.flatMap(k => this.settle(data, m, k, params, who))
    if (!items.length) return [] // 挑的值指不到這一個主體：不是對它的呼叫
    const w = S.length === 1 && S[0] !== null ? this.named(m, S[0]) : null
    const split = w?.by === 'choice' && !w.fresh && !items.some(i => i.vague)
    const sels = uniq(items.map(i => i.sel))
    if (!split || sels.length < 2) return [{ ...this.stats(m, sels), selDef: !S.unk && S.length === 1 && sels.length === 1, soft: false, unk: S.unk, items }]
    return sels.map(s => { const mine = items.filter(i => i.sel === s); return { ...this.stats(m, [s]), selDef: !S.unk, soft: !mine.some(i => i.def), unk: S.unk, items: mine } })
  }
  // §1.4 第 5 點：外部決定的結果，每一個照第 2、3 點換過之後也可能發生。選到的結果是成功時確定做得到，是失敗時只是可能
  envItems(data, m, params, who, succAll) {
    const lc = this.lcOf(data, who)
    return m.env.flatMap(e => { const all = this.swap(m, e, lc); return [...all].flatMap(k => this.settle(data, m, k, params, who).map(i => ({ ...i, def: i.def && succAll && all.size === 1 && !all.unk }))) })
  }
  // 規格寫的、一開始的資料裡的識別值，和主張有沒有關係都算：整數，和文字的名字。
  // 由操作建立的主體一開始還沒有，它的名詞不算
  get firstIds() {
    if (this._first) return this._first
    const out = this._first = { ints: [], names: new Set(), at: [] }, ids = this.idSlots // ints：清單的識別欄位一開始的整數，以後都避開；單一名詞和別的欄位的起始值不算以前挑過的，只有還存著時才避開（D590）。at：[哪一組（§1.1 的三種關係）, 哪一個整數]，給編號的限定看（§5.3），有關的單一名詞也在裡面，還存著時避開它靠的也是這個前提；和哪一個 fresh 都無關的不算。文字只算清單的識別欄位；單一名詞的起始值要和 fresh 挑的有關才避開（near）
    const see = (slot, t0, v) => { const t = this.base(t0)?.type; if (v === null || v === undefined) return; if (this.freshKind(t0) === 'text') { if (ids.has(slot)) out.names.add(v) } else if (t === 'integer' && this.groups.get(slot)?.id1) { const g = this.groups.get(slot); if (ids.has(slot)) out.ints.push(Number(v)); if (ids.has(slot) || picks.has(g)) out.at.push([this.flow.get(slot), Number(v)]) } }
    const picks = new Set(this.allOps.flatMap(o => o.outcomes).flatMap(o => o.choices ?? []).filter(c => c.fresh).map(c => this.groupN(c.noun)))
    for (const n of this.nouns.values()) if (has(n, 'initial') && n.initial !== null && !n.definedBy && !this.kinds.get(this.nounKind.get(n.key))?.made) {
      const t = this.type(n.type)
      if (t.type !== 'list') see(`n:${n.key}`, t, n.initial); else for (const row of n.initial) for (const [f, ft] of Object.entries(t.fields)) see(`f:${n.key}/${f}`, ft, row[f])
    }
    return out
  }
  // 清單的識別欄位
  get idSlots() { return this._ids ??= new Set([...this.nouns.values()].filter(n => this.type(n.type)?.type === 'list' && this.type(n.type).identity).map(n => `f:${n.key}/${this.type(n.type).identity}`)) }
  // for 的這一組值是別組的編號裡寫出來的數，有關的操作又用 fresh 挑用不完的整數：挑不到它，只是因為工具當成不會重複（§5.3），不能當成確定走不到
  forFirst(f) {
    const open = new Set([...this.info.values()].filter(m => this.rel.ops.has(m.key)).flatMap(m => m.outcomes).flatMap(o => o.choices ?? []).filter(h => h.fresh && this.base(this.nounType(h.noun))?.type === 'integer' && !this.runsOut(h.noun)).map(h => this.flowN(h.noun)))
    return open.size > 0 && Object.entries(f ?? {}).some(([k, v]) => { const n = this.trueInt(v); return n !== null && this.nameN(k) && [...this.numIn.get(n) ?? []].some(g => g !== this.groupN(k)) && !this.firstIds.at.some(([g, x]) => x === n && open.has(g)) })
  }
  // §5.3「編號之間當成不會重複」：和主張有關的比較拿不同的編號來比，或拿編號和「別組的起始識別值」比，這個前提就是一項限定。有比就算。
  // 把 eq、neq、with、決策表的格子（區間不是比相等，不算）兩邊的值連成一串；來源是名詞、清單的欄位和參數，for 只負責連，自己不算來源。
  get mixedIds() {
    if (this._mix !== undefined) return this._mix
    const claim = this.cfg.claim, c = this.rel, asked = new Set(claim?.for ?? []), up = new Map(), nums = new Map()
    if (!claim) return this._mix = false
    // 用不完的整數 fresh 挑的那幾組（§1.1 的三種關係連成的組）
    const open = new Set([...this.info.values()].filter(m => c.ops.has(m.key)).flatMap(m => m.outcomes).flatMap(o => o.choices ?? []).filter(h => h.fresh && this.base(this.nounType(h.noun))?.type === 'integer' && !this.runsOut(h.noun)).map(h => this.flowN(h.noun)))
    if (!open.size) return this._mix = false
    // 挑的編號要避開、值卻不會從一個流到另一個的數：別的 fresh 挑的、建立的主體的名字、這次的參數、清單的識別欄位、有關的名詞現在的值（D587 (13)）。
    // 挑的編號的值有地方拿去比時，避開它們靠的就是這個前提。不會變、又寫了起始值的，照下面的寫死的數看
    const leans = new Set(), asks = new Set(), ops = [...this.info.values()].filter(m => c.ops.has(m.key)), whole = s => this.base(this.slotType(s))?.type === 'integer'
    const varies = s => c.nouns.has(slotNoun(s)) && (this.changed.has(slotNoun(s)) || !has(this.nouns.get(slotNoun(s)), 'initial'))
    const used = new Set([...ops.flatMap(m => m.outcomes).flatMap(o => [...(o.choices ?? []).filter(q => q.fresh).map(q => `n:${q.noun}`), ...(k => k?.[0] === 'N' ? [`n:${k.slice(2)}`] : [])(o.creates && this.kindOfLc(o.creates))]), ...[...this.idSlots].filter(varies)].filter(whole).map(s => this.flow.get(s)))
    for (const m of ops) for (const o of m.outcomes) for (const { noun: x, fresh } of o.choices ?? []) {
      const g = this.flowN(x)
      if (!fresh || !open.has(g)) continue
      if (this.about(claim).includes(`N:${x}`)) asks.add(g) // 主張說的主體就是用它指出來的：問的是某一個
      const read = this.readParams(m, claim, n => c.nouns.has(n)), near = [...m.params.filter(p => read.has(p) || this.howMany(p) === 1), ...o.choices.map(q => q.noun)].map(n => `n:${n}`)
      if ([...used].some(r => r !== g) || [...near, ...this.kin(claim, x).filter(varies)].some(s => whole(s) && this.flow.get(s) !== g)) leans.add(g)
    }
    const find = x => { while (up.get(x) !== x) x = up.get(x); return x }
    // 一個運算式的值可能直接來自哪些位置、哪些固定的數；算出來的沒有來源
    const ends = (x, al, hide, inClaim, d = 0) => {
      if (d > 50 || x === null || x === undefined || typeof x !== 'object') return []
      const go = y => ends(y, al, hide, inClaim, d + 1)
      if (x.literal) return x.literal.type === 'integer' && x.literal.value != null ? [Number(x.literal.value)] : []
      if (x.op === 'if') return [...go(x.then), ...go(x.else)]
      if (x.formula !== undefined) return go(this.forms.get(x.formula))
      if (x.field !== undefined) return [`f:${al[x.of]}/${x.field}`]
      if (x.noun === undefined) return []
      if (inClaim && asked.has(x.noun)) return [`for:${x.noun}`]
      const by = hide?.has(x.noun) ? undefined : this.nouns.get(x.noun)?.definedBy
      return by?.formula !== undefined ? go(this.forms.get(by.formula)) : by ? [] : [`n:${x.noun}`]
    }
    const link = es => {
      const at = es.filter(e => typeof e === 'string')
      for (const e of at) { if (!up.has(e)) { up.set(e, e); nums.set(e, new Set()) } up.set(find(e), find(at[0])) }
      if (at.length) for (const e of es) if (typeof e === 'number') nums.get(at[0]).add(e)
    }
    const see = (x, al, hide, inClaim) => this.visit(x, al, (y, a) => {
      if (y.op === 'eq' || y.op === 'neq') link(y.args.flatMap(z => ends(z, a, hide, inClaim)))
      if (y.op && !['all', 'any', 'not', 'if', 'isPresent', 'exists', 'forall', 'count', 'coalesce'].includes(y.op)) for (const e of [...y.args ?? [], ...(y.of && typeof y.of === 'object' ? [y.of] : [])].flatMap(z => ends(z, y.as === undefined ? a : { ...a, [y.as]: y.list }, hide, inClaim))) if (typeof e === 'string' && !e.startsWith('for:')) asks.add(this.flow.get(e)) // 問的是值，不只是有沒有
      if (y.happens) for (const [k, z] of Object.entries(y.happens.with ?? {})) link([`n:${k}`, ...ends(z, a, hide, inClaim)])
    }, hide)
    for (const k of CLAIM_PARTS) if (claim[k]) see(claim[k], {}, null, true)
    for (const m of this.info.values()) if (c.ops.has(m.key)) for (const e of m.exprs) if (e.set === undefined || c.nouns.has(e.set)) {
      see(e.x, e.al, e.hide, false)
      const from = e.cells ? ends(e.x, e.al, e.hide, false) : []
      for (const s of from) if (typeof s === 'string' && e.cells.flat().some(v => v !== null && v !== '-')) asks.add(this.flow.get(s))
      if (from.length) link([...from, ...e.cells.flat().filter(v => typeof v === 'string' && /^-?\d+$/.test(v)).map(Number)])
    }
    for (const e of this.envs) if (c.lcs.has(e.lc)) for (const x of e.exprs) see(x, {}, null, false)
    if ([...asks].some(g => leans.has(g))) return this._mix = true
    const chains = new Map()
    for (const e of up.keys()) { const r = find(e); if (!chains.has(r)) chains.set(r, []); chains.get(r).push(e) }
    const isInt = e => { const i = e.lastIndexOf('/'), t = e[0] === 'n' ? this.nounType(e.slice(2)) : this.type(this.nounType(e.slice(2, i))?.fields?.[e.slice(i + 1)]); return this.base(t)?.type === 'integer' }
    return this._mix = [...chains.values()].some(es => {
      const flows = new Set(es.filter(e => !e.startsWith('for:') && isInt(e)).map(e => this.flow.get(e))), picked = [...flows].filter(g => open.has(g))
      if (!picked.length) return false
      const lits = new Set(es.flatMap(e => [...nums.get(e)]))
      return flows.size > 1 || picked.some(g => leans.has(g)) || this.firstIds.at.some(([g, v]) => lits.has(v) && picked.some(p => p !== g))
    })
  }
  // 起始值沒有寫的：看這個起點是什麼，清單的識別欄位記成以前挑過的整數（單一名詞的不算，D590）
  firstPicked(vals, subs) {
    if (![...this.opm.values()].some(m => m.outcomes.some(o => (o.choices ?? []).some(c => c.fresh && this.base(this.nounType(c.noun))?.type === 'integer' && !this.runsOut(c.noun))))) return []
    const open = (ks, v) => Object.fromEntries(ks.filter(k => !has(this.nouns.get(k), 'initial')).map(k => [k, v[k]])), s = new Map()
    const see = v => { for (const [k, x] of Object.entries(v)) { const f = this.nounType(k).identity; if (f === undefined || !Array.isArray(x)) continue; for (const row of x) { const n = this.groupF(k, f)?.id1 ? this.trueInt(row[f]) : null; if (n !== null) s.set(n, { g: 'Z', v: n }) } } }
    see(open(this.sys, vals))
    for (const q of this.kinds.values()) if (!q.made) for (const i of subs[q.id] ?? []) if (i) see(open(q.nouns, i.v))
    return [...s.values()].sort((a, b) => a.v - b.v)
  }
  // fresh 不能用的值（§1.1「fresh 要和哪些值不同」）。回傳的 Set 多一個 unk：用過的值裡有幾個不知道是什麼，可能就是要挑的那一個
  freshBan(data, m, params, key) {
    const s = new Set(); s.unk = 0
    if (this.runsOut(key)) return this.usedInFlow(data, m, params, this.flowN(key), s)
    const g = this.groupN(key), t = this.base(this.nounType(key)).type
    // 整數：照真的數比，不避開規格裡寫死的。照名字處理的那幾組，寫死的數才是真的那個數，其他的可以是任何沒用過的數
    const num = t !== 'integer' ? () => {} : v => {
      const n = this.trueInt(v), x = n === null ? null : this.enc(g, n)
      if (x !== null && (typeof x === 'number' || this.litSet.has(x))) s.add(x)
    }
    for (const n of this.firstIds.ints) num(n) // 一開始的資料裡的識別值算以前挑過的，刪掉了也一樣
    if (g.text) { for (const v of this.near.get(`n:${key}`)) s.add(v); for (const v of this.firstIds.names) s.add(v) } // 有關的才避開（§1.1、D585 (7)），一開始的資料裡的都避開
    else if (t !== 'integer') for (const v of g.lits) s.add(t === 'instant' && this.dateIdx.has(v) ? data.dates[this.dateIdx.get(v)] : v) // 規格裡寫出來、跟它有關的
    // 現在的值：文字和整數只避開清單的識別欄位、由操作建立的主體的名字，和有關的名詞、欄位的；其他型別看同一組
    const kin = this.near.get(`n:${key}`)
    this.eachValue(data, (h, v, start, slot, made) => { if (start) return; if (t === 'text' ? typeof v === 'string' && (made || this.idSlots.has(slot) || this.near.get(slot) === kin) : h === g && !this.openInt(key)) s.add(v); if (made || this.idSlots.has(slot) || h === g) num(v) })
    // 一開始就全部都在的主體，還沒放進來的那些存著的是起始值（D590：還存著就避開）
    if (t === 'integer') for (const q of this.kinds.values()) if (!q.made && (data.subs?.[q.id] ?? []).filter(Boolean).length < this.kindSize(q.id)) for (const n of q.nouns) if (has(this.nouns.get(n), 'initial')) {
      const v = this.initialOf(n, data.dates)
      if (Array.isArray(v)) { for (const r of v) for (const f of Object.keys(r)) if (this.groupF(n, f) === g) num(r[f]) } else if (this.groupN(n) === g) num(v)
    }
    for (const p of m.params) {
      const b = this.base(this.nounType(p))?.type
      if (this.groupN(p) === g || (t === 'instant' && b === t) || (t === 'text' && this.freshKind(this.nounType(p)) === 'text')) s.add(params[p])
      if (b === 'integer') num(params[p])
    }
    for (const x of data.picked) if (typeof x === 'string') { s.add(x); num(x) } else if (x.g === 'Z') num(x.v); else if (x.g === g.id || (t === 'text' && x.g[0] === 'F' && typeof x.v === 'string')) s.add(x.v)
    if (this.hasUnk(data)) s.unk = Infinity
    return s
  }
  // 用得完的：只看同一組裡用過的
  usedInFlow(data, m, params, g, s) {
    const see = v => { if (isUnk(v)) s.unk++; else if (v !== null && v !== undefined) s.add(v) }
    const one = (n, v) => { // 一個存下來的名詞現在的值
      const t = this.nounType(n)
      if (t.type !== 'list') { if (this.flowN(n) === g) see(v); return }
      const fs = Object.keys(t.fields).filter(f => this.flow.get(`f:${n}/${f}`) === g)
      if (!fs.length || v === null || v === undefined) return
      if (isUnk(v)) s.unk = Infinity; else for (const r of v) for (const f of fs) see(r[f])
    }
    for (const n of this.sys) one(n, data.vals[n])
    for (const q of this.kinds.values()) {
      const now = (data.subs[q.id] ?? []).filter(Boolean)
      for (const i of now) { if (q.type === 'N' && q.made && this.flowN(q.key) === g) see(i.id); for (const n of q.nouns) one(n, i.v[n]) }
      // 每一個主體的都算：沒有操作建立的一開始就全部都在，還沒放進來的在起始值；沒寫 initial 的是任何一個值，不知道是哪些
      if (!q.made && now.length < this.kindSize(q.id)) for (const n of q.nouns) {
        const d = this.nouns.get(n)
        if (has(d, 'initial')) one(n, this.initialOf(n, data.dates)); else if (this.nounType(n).type !== 'list' && this.flowN(n) === g) s.unk = Infinity
      }
    }
    for (const x of data.picked) if (x.g === `F ${g}`) s.add(x.v)
    for (const p of m.params) if (this.flowN(p) === g) see(params[p])
    return s
  }
  // 同一個結果挑的值能不能放在一起，不看先後、不看另一個是不是 fresh：用得完的 fresh 和同一組的都不同，用不完的和全部都不同
  clash(cs, raw) {
    const vals = raw.map(v => this.trueInt(v) ?? v)
    return cs.some((c, i) => c.fresh && cs.some((d, j) => j !== i && same(vals[i], vals[j]) && (!this.runsOut(c.noun) || this.flowN(c.noun) === this.flowN(d.noun))))
  }
  // 用過的值裡有不知道的時，會不會剛好把每一種挑法都擋住。combos：[挑法裡每一組用掉的值]；left：每一組還有幾個不知道的
  mayBlock(combos, left) {
    const next = combos.find(c => !c.hit)
    if (!next) return true
    for (const [g, v] of next.uses) if ((left.get(g) ?? 0) > 0) {
      const rest = combos.map(c => c.hit || c.uses.some(([h, w]) => h === g && same(v, w)) ? { ...c, hit: true } : c)
      spend()
      if (this.mayBlock(rest, new Map([...left, [g, left.get(g) - 1]]))) return true
    }
    return false
  }
  // ref 型別的名詞 n 指的清單，不知道有哪幾筆（§1.5，D574 (2)）
  blindRef(data, n, who) {
    const t = this.nounType(n)
    if (t?.type !== 'ref') return false
    const rows = this.look(data, who)(t.list)
    return rows === undefined || isUnk(rows)
  }
  // 可以挑的值：[{ choices, def }]；none 'yes' = 確定挑不到、'maybe' = 試過的都不行但沒有試完
  // 由挑的值指出來的新主體，挑之前還不知道是哪一個，限制讀到的照新的主體算（§1.2）：who 裡就是新的那一個
  picks(data, m, key, params, who) {
    const o = m.out.get(key), cs = o.choices ?? []
    if (!cs.length) return { list: [{ choices: {}, def: true, fresh: [] }], none: false, sure: true }
    const preds = m.choicePreds.get(key) ?? []
    let limited = false, more = false
    const bans = new Map() // 每一個 fresh 的名詞 → 不能用的值
    const shut = [] // 要建立的主體，整數的名字因為 fresh 要避開才不能用的
    const cand = cs.map(c => {
      const bt = this.base(this.nounType(c.noun))
      // fresh 的 ref：不可能是清單裡已經有的，照識別欄位的底層型別挑（文字沒有寫）
      const r = c.fresh && this.nounType(c.noun).type === 'ref' ? (this.nameN(c.noun) ? { values: this.pool(data, this.groupN(c.noun), bt) } : bt.type === 'integer' ? this.intCands(c.noun, bt) : { values: bt.type === 'boolean' ? [false, true] : bt.values ?? [UNK], limited: bt.more !== undefined }) : this.cands(c.noun, data, this.look(data, who))
      if (r.limited) limited = true
      const me = !m.mades.has(`N:${c.noun}`) && m.idBy[`N:${c.noun}`]?.param === undefined ? who[`N:${c.noun}`] : null
      if (me?.far && (me.id === OTHER || isUnk(me.id))) return [me.id] // 沒放進來的隨便一個：挑的就是它
      if (!c.fresh) return r.values
      const ban = this.freshBan(data, m, params, c.noun)
      bans.set(c.noun, ban)
      if (bt.type === 'integer' && m.mades.has(`N:${c.noun}`)) for (const v of r.values) if (v !== null && ban.has(v)) shut.push([c.noun, v])
      const left = r.values.filter(v => v !== null && !ban.has(v))
      if (!left.length && bt.type === 'integer' && (bt.min == null || bt.max == null)) more = true // 沒有上下限的不會用完，只是試的值用完了
      return left
    })
    // 其中限制也不讓它過的不算：不靠「不同的編號之間不會重複」（D592、§5.3）
    for (const [n, v] of shut) { const tag = `N:${n} ${v}`; if (this.shunned?.has(tag)) continue
      for (const combo of product(cand.map((vs, i) => cs[i].noun === n ? [v] : vs))) if (this.testChoices(data, preds, params, Object.fromEntries(cs.map((c, i) => [c.noun, combo[i]])), who) !== false) { (this.shunned ??= new Set()).add(tag); break } }
    if (more) return { list: [], none: 'more' }
    const list = [], passed = []
    for (const combo of product(cand)) {
      if (this.clash(cs, combo)) continue
      const choices = Object.fromEntries(cs.map((c, i) => [c.noun, combo[i]]))
      const points = cs.filter(c => { const k = `N:${c.noun}`; return !m.mades.has(k) && m.idBy[k]?.choice === c.noun && who[k] })
      if (points.some(c => !same(who[`N:${c.noun}`].id, choices[c.noun]))) { passed.push([choices, points]); continue } // 挑的值指出碰到的是哪一個；挑到「沒有」就是沒有主體
      // 要建立的主體，挑到「沒有」也是沒有主體
      const lack = Object.fromEntries(cs.map(c => `N:${c.noun}`).filter(k => m.mades.has(k) && m.idBy[k]?.param === undefined && choices[k.slice(2)] === null).map(k => [k, this.nobody(k)]))
      let st = this.testChoices(data, preds, params, choices, { ...who, ...lack })
      if (st === false) continue
      if (cs.some((c, i) => !c.fresh && combo[i] !== null && this.blindRef(data, c.noun, who))) st = UNK // 清單可能是空的，挑不到（D574 (2)）
      const fresh = cs.map((c, i) => c.fresh && (this.nameN(c.noun) || typeof combo[i] === 'number') ? combo[i] : null).filter(v => v !== null)
      list.push({ choices, sure: st === true, def: st === true && !cs.some(c => bans.get(c.noun)?.unk), fresh })
    }
    // 對這一個主體挑不到，可是挑得到別的主體：不是挑不到值，只是碰到的不是這一個（別的那一個不一定放得進來）
    const elsewhere = () => passed.some(([choices, points]) => {
      const each = points.map(c => { const k = `N:${c.noun}`, v = choices[c.noun], at = v === null ? null : this.inst(data, k, v); return at ? [at] : v === null ? [this.nobody(k)] : this.kinds.get(k).made ? [] : this.born(k, v, data.dates, data.vals) })
      const all = [...product(each)]
      return all.length && all.every(is => this.testChoices(data, preds, params, choices, { ...who, ...Object.fromEntries(points.map((c, i) => [`N:${c.noun}`, is[i]])) }) === true)
    })
    const sure = list.some(p => p.sure) || elsewhere() // 有沒有一個值確定符合：沒有的話，挑不挑得到也不知道（D570 (9)）
    if (!list.length && sure) return { list, none: false, sure }
    // 用得完的，用過的值裡有不知道的：可能剛好把剩下的都用掉了，挑不到
    const tight = cs.filter(c => c.fresh && this.runsOut(c.noun) && bans.get(c.noun)?.unk)
    const dry = list.length > 0 && tight.length > 0 && this.mayBlock(list.filter(p => p.sure).map(p => ({ uses: tight.map(c => [this.flowN(c.noun), p.choices[c.noun]]) })), new Map(tight.map(c => [this.flowN(c.noun), bans.get(c.noun).unk])))
    return { list, none: list.length === 0 ? (limited ? 'maybe' : 'yes') : false, dry, sure }
  }
  testChoices(data, preds, params, choices, who) {
    const c = this.ctx(data, { ...params, ...choices }, null, null, who)
    let st = true
    for (const f of preds) { const v = f(c); if (v === false) return false; if (v !== true) st = UNK }
    return st
  }
  // 換掉（或加上）一個主體
  // 一開始就全部都在、和主張又無關的那幾種：是哪一個、資料是什麼都沒有差別（§5.1），不記，也不佔位置
  unkept(kid) { return !this.cfg.replay && this.aside(kid) }
  aside(kid) {
    if (!this.rel || this.kinds.get(kid).made || this.rel.kinds.has(kid)) return false
    this.mine ??= new Set(this.about(this.cfg.claim))
    if (!this.seenKinds) { // 圖裡有哪個操作或環境事件讀得到它的資料、狀態（算自己那一種的資料時讀到的不算）
      const s = this.seenKinds = new Set(), see = (x, al, hide, own) => this.visit(x, al, y => { for (const k of [y.noun !== undefined ? this.nounKind.get(y.noun) : y.op && y.list !== undefined ? this.nounKind.get(y.list) : undefined, y.state ? this.kindOfLc(y.state.lifecycleId) : undefined]) if (k && k !== own) s.add(k) }, hide)
      for (const m of this.opm.values()) { for (const e of m.exprs) see(e.x, e.al, e.hide, e.set === undefined ? null : this.nounKind.get(e.set)); for (const o of m.outcomes) for (const e of o.events ?? []) s.add(this.kindOfLc(e.lifecycleId)) }
      for (const e of this.envs) for (const x of e.exprs) see(x, {}, undefined, null)
    }
    return !this.mine.has(kid) && !this.seenKinds.has(kid)
  }
  putInst(subs, i, kid) {
    if (this.unkept(kid)) return subs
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
  // h 存的值 w 裡，有沒有指到清單 n、可是看不出還在不在的。now：那份清單現在的樣子。
  // sure：h 指的就是這一份。這時找不到就是不合型別，照值看（valid），這裡只管看不出來的；不是同一份時，找不到也只是看不出來（D573 (3)）
  unsureRef(h, w, n, now, sure) {
    if (w === null || w === undefined) return false // 確定是空的
    if (isUnk(w)) return true
    const id = this.nounType(n).identity, lost = v => v != null && (isUnk(v) || !Array.isArray(now) || (!sure && !now.some(r => same(r[id], v))))
    if (!Array.isArray(w)) return lost(w)
    return w.some(r => Object.entries(this.nounType(h).fields).some(([f, t]) => this.type(t)?.type === 'ref' && this.type(t).list === n && lost(r[f])))
  }
  // 做完之後，指到清單 n 的 ref 會不會指不到、又看不出來（§1.5，D573）。
  // es：改 n 的 effect，沒有寫是 undefined。vals、insts：做完之後的值；who：做之前碰到的主體
  maybeDangling(data, n, es, vals, insts, who) {
    this.holders ??= new Map()
    if (!this.holders.has(n)) this.holders.set(n, [...this.storedSet].filter(h => this.refLists(h).includes(n) && !this.neverRef(h)))
    const hs = this.holders.get(n), id = this.nounType(n).identity, kind = this.nounKind.get(n)
    if (!hs.length || !this.storedSet.has(n) || insts[kind]?.isNew) return false // 剛建立的那一個，還沒有人指到它的清單
    const was = kind ? who[kind]?.v[n] : data.vals[n], now = kind ? insts[kind]?.v[n] : vals[n]
    if (es?.every(e => e.x.edit && !e.x.edit.remove && !has(e.x.edit.change?.set, id))) return false // 只有新增、改別的欄位：不會少
    if (Array.isArray(was) && Array.isArray(now) && was.every(r => !isUnk(r[id]) && now.some(s => same(s[id], r[id])))) return false // 這一次一筆都沒有少
    for (const h of hs) {
      const k = this.nounKind.get(h)
      if (!k) { if (this.unsureRef(h, vals[h], n, now, !kind)) return true; continue }
      const at = i => insts[k] && same(insts[k].id, i.id) ? insts[k] : i, put = (data.subs[k] ?? []).filter(Boolean)
      const all = [...put, ...(insts[k] && !put.some(i => same(i.id, insts[k].id)) ? [insts[k]] : [])].map(at)
      // 還沒放進資料裡的（這一步才碰到、可能又沒有改到），valid 看不到它：確定找不到的也要在這裡算
      const kept = i => put.some(p => same(p.id, i.id))
      if (all.some(i => this.unsureRef(h, i.v[h], n, now, kept(i) && (!kind || (k === kind && i === insts[k]))))) return true
      if (this.kinds.get(k).made) continue // 有操作建立的，只有建立過的才在
      const size = this.kindSize(k)
      if (size === Infinity || size > this.limit(k)) { (this.notAll ??= new Set()).add(k); return true } // 沒有全部放進來：別的可能存著它，一律多算一步
      // 全部放進來了：還沒碰過的照一開始的值看。valid 也看不到它們
      if (this.idValues(k, data).some(v => !all.some(i => same(i.id, v)) && this.born(k, v, data.dates, data.vals).some(i => this.unsureRef(h, i.v[h], n, now, false)))) return true
    }
    return false
  }
  // h 存的 ref 從來沒有操作會寫、外面也不會改，一開始又確定是空的：永遠指不到哪一筆
  neverRef(h) {
    const d = this.nouns.get(h)
    if (this.changed.has(h) || d.outside === 'free' || !has(d, 'initial')) return false
    if (d.initial === null) return true
    return Array.isArray(d.initial) && d.initial.every(r => Object.entries(this.nounType(h).fields).every(([f, t]) => this.type(t)?.type !== 'ref' || r[f] == null))
  }
  // 這一步的結果 key 把別種主體、整個系統的名詞或參數裡的 ref 存進 h（清單 n 和 h 屬於同一種主體）：也看不出指哪一份（D575 (1)）
  fromAfar(m, key, h, n) {
    const memo = this.afar ??= new Map(), id = `${m.key} ${key} ${h} ${n}`
    if (!memo.has(id)) {
      const own = this.nounKind.get(n), given = new Set([...m.params, ...(m.out.get(key).choices ?? []).map(c => c.noun)]), far = l => given.has(l) || this.nounKind.get(l) !== own
      let hit = false
      for (const e of m.exprs) if (e.set === h && (e.outcome ?? key) === key) this.visit(e.x, e.al, (y, al) => {
        if (y.noun !== undefined && this.refLists(y.noun).includes(n) && far(y.noun)) hit = true
        if (y.field !== undefined) { const l = al[y.of], t = this.type(this.nounType(l)?.fields?.[y.field]); if (t?.type === 'ref' && t.list === n && far(l)) hit = true }
      })
      memo.set(id, hit)
    }
    return memo.get(id)
  }
  // 會存進 ref 的參數，指的清單屬於某一種主體：呼叫的人給的可能是別的主體那一份的（D575 (1)）
  givenAfar(m) {
    const memo = this.givens ??= new Map()
    if (!memo.has(m.key)) memo.set(m.key, new Set(m.params.filter(p => {
      const t = this.nounType(p), k = t?.type === 'ref' ? this.nounKind.get(t.list) : null
      if (!k || this.kindSize(k) < 2) return false
      let hit = false
      for (const e of m.exprs) if (e.set !== undefined && this.storedSet.has(e.set) && this.refLists(e.set).includes(t.list)) this.visit(e.x, e.al, y => { if (y.noun === p) hit = true })
      return hit
    })))
    return memo.get(m.key)
  }
  // 這一步寫了 h，它存的 ref 看不出指哪一份：清單屬於別種主體（或 h 是整個系統的，D573 (3)），或值是從別處來的（D575 (1)）。
  // 在這次碰到的那一份找不到、或值不知道，就不確定。只看這一步新增或改到的。es：改 h 的 effect；沒有寫的一定合型別，不看
  strayRef(m, key, h, data, vals, insts, who) {
    const k = this.nounKind.get(h), w = k ? insts[k]?.v[h] : vals[h], old = k ? who[k]?.v[h] : data.vals[h], es = m.effects.get(key).get(h)
    if (!es || !this.storedSet.has(h)) return false
    return this.refLists(h).some(n => {
      const q = this.nounKind.get(n), now = insts[q]?.v[n]
      if (!q || (q === k && !this.fromAfar(m, key, h, n))) return false
      if (!Array.isArray(w) || !Array.isArray(old)) return !(w !== null && !isUnk(w) && same(w, old)) && this.unsureRef(h, w, n, now, false)
      const t = this.nounType(h), fs = Object.keys(t.fields).filter(f => this.type(t.fields[f])?.type === 'ref' && this.type(t.fields[f]).list === n)
      return fs.some(f => {
        // 原本就有的那幾筆，值沒有變的不看。值不知道的，要看得出這一步沒有改到它
        const kept = es.every(e => e.x.edit && !has(e.x.edit.change?.set, f) && !(e.x.edit.remove && e.x.edit.add?.length)), sig = r => isUnk(r[f]) && !kept ? null : JSON.stringify([t.identity ? (isUnk(r[t.identity]) ? '?' : r[t.identity]) : 0, isUnk(r[f]) ? ['?'] : r[f]]), bag = new Map()
        for (const r of old) { const s = sig(r); if (s !== null) bag.set(s, (bag.get(s) ?? 0) + 1) }
        return w.some(r => { const s = sig(r), c = s === null ? 0 : bag.get(s) ?? 0; if (c) { bag.set(s, c - 1); return false } return r[f] != null && (isUnk(r[f]) || !Array.isArray(now) || !now.some(z => same(z[this.nounType(n).identity], r[f]))) })
      })
    })
  }
  // 做完（§1.4 第 6 點）。要建立的主體已經有了的，到不了這裡（settle）。回傳 [{ to: 資料 | null, def, over, full }]：over = 超出筆數、數字上限或主體個數，to=null
  finish(data, m, key, params, choices, picked, who) {
    if (data.top) return [{ to: this.TOP, def: false }]
    if (Object.keys(who).some(k => who[k]?.nobody && this.uses(m, key, k))) return [{ to: this.TOP, def: false }] // 沒有那一種主體，結果卻用到它（§1.5）
    const o = m.out.get(key), c = this.ctx(data, { ...params, ...choices }, null, null, who)
    const made = o.creates ? this.kindOfLc(o.creates) : null
    const vals = { ...data.vals }, insts = {}
    for (const k of m.touch) if (who[k] && !who[k].nobody && (!m.mades.has(k) || k === made)) insts[k] = { ...who[k], v: { ...who[k].v }, s: { ...who[k].s } }
    let blur = false, big = false
    let hazy = false, astray = false // hazy：這一步只算可能（好幾個 effect 比不出來）；astray：另外多算一步「不知道會變成什麼」（D570 (1)、(2)）
    const full = [], need = {} // 超出的是哪幾份清單、哪幾個數字；做完是幾筆、多少
    for (const n of o.changes ?? []) {
      if (!this.storedSet.has(n)) continue // 被 only 拿掉的
      const kind = this.nounKind.get(n), at = kind ? insts[kind]?.v : vals
      if (!at) continue
      const es = m.effects.get(key).get(n)
      let v = UNK // 沒有寫 effect：型別裡的任何一個值，一定合型別
      if (es) {
        const r = this.applySets(n, es, c)
        v = r.v
        if (r.clash) hazy = true
        if ((r.unk || r.clash) && this.mayBreak(m, o, n)) astray = true
      }
      if (this.counterCap.has(n) && typeof v === 'number') v = Math.min(v, this.counterCap.get(n))
      const t = this.nounType(n), up = typeof v === 'number' && v > (this.cap.max[n] ?? Infinity) && !(t.max != null && v > Number(t.max)), low = typeof v === 'number' && v < (this.cap.min[n] ?? -Infinity) && !(t.min != null && v < Number(t.min)), past = up || low // 超出型別自己的上下限是不合型別，不是被擋下來
      if (past) { big = true; full.push(n); need[n] = v; this.pastBy.add(`${n}${up ? '↑' : '↓'}`) }
      // 一次操作最多加多少、減多少（§5.1，D564 (1)）。直接設成一個數的不算；設的值超出上限被擋掉過時，一律當成放不下
      const moves = es?.some(e => this.adds(e.x))
      if (past && !moves) this.steps.set(n, [Infinity, Infinity])
      else if (typeof v === 'number' && typeof at[n] === 'number' && moves) {
        const d = v - at[n], g = this.steps.get(n) ?? [0, 0]
        this.steps.set(n, [Math.max(g[0], d), Math.max(g[1], -d)])
      }
      at[n] = v
      if (t.type === 'list') { if (isUnk(v)) { blur = true; full.push(n) } else if (v !== null) { at[n] = this.normList(v, t); if (v.length > this.sizeOf(n) && !(t.maxItems != null && v.length > Number(t.maxItems))) { big = true; full.push(n); need[n] = v.length } } } // 超出 maxItems 是不合型別，不是檢查的限定（§5.1）
    }
    // 清單少了一筆，存著的 ref 可能指不到（D573）
    if (!astray && (o.changes ?? []).some(n => this.nounType(n)?.type === 'list' && this.maybeDangling(data, n, m.effects.get(key).get(n), vals, insts, who))) astray = true
    if (!astray && (o.changes ?? []).some(n => this.strayRef(m, key, n, data, vals, insts, who))) astray = true
    if (made && insts[made]) {
      const i = insts[made]
      if (made[0] === 'N') {
        const n = made.slice(2)
        i.id = has(params, n) ? params[n] : has(choices, n) ? choices[n] : UNK
        if ((data.subs[made] ?? []).length >= this.limit(made)) { big = true; full.push(`主體 ${made}`) }
      } else if (i.id === 0) { big = true; full.push(`主體 ${made}`) }
    }
    let lc = data.lc
    if (o.events?.length) {
      lc = { ...lc }
      for (const e of o.events) { const k = this.kindOfLc(e.lifecycleId), at = k ? insts[k]?.s : lc; if (at) at[e.lifecycleId] = isUnk(at[e.lifecycleId]) ? UNK : this.next(e.lifecycleId, at[e.lifecycleId], e.event) }
    }
    // §5.1：超出範圍的先算，不再看合不合型別。would：真的做了會變成怎樣，看比較會不會翻面用（D571 (3)）；null 是有名詞看不出來，'lost' 是會走到（或可能走到）「不知道會變成什麼」
    if (big) {
      let subs = data.subs
      for (const k of Object.keys(insts)) subs = this.putInst(subs, k === made && made[0] === 'L' && !insts[k].id ? { ...insts[k], id: (subs[k] ?? []).length + 1 } : insts[k], k)
      const would = { ...data, vals, lc, subs, id: undefined, key: undefined, calls: undefined, things: undefined }
      return [{ to: null, over: true, def: true, full, need, would: astray || this.valid(would) !== 'ok' ? 'lost' : hazy || blur ? null : would }]
    }
    let hist = data.picked
    // 一開始就有的主體的名字不會消失，挑過了要記著，不然會再挑到同一個（§1.1「永遠不會重複」）
    const add = picked.filter(v => typeof v === 'string' ? this.tracked.has(v) || this.bounded.has(v) || this.litSet.has(v) || this.startGroups.has(this.groupOf(v)) : true).filter(v => !hist.some(h => same(h, v)))
    if (add.length) hist = [...hist, ...add].sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
    // 新主體裡 effect 沒寫、也沒寫 initial 的 fixed、free：任何一個值都可能（文字沒寫清楚，見回報）
    let variants = [insts]
    if (made && insts[made]) {
      const open = this.openNew(o, made)
      if (open.length) variants = [...this.fill(open, data.dates, vals, false)].map(v => ({ ...insts, [made]: { ...insts[made], v: { ...insts[made].v, ...v } } }))
    }
    const out = []
    for (const is of variants) {
      let subs = data.subs
      for (const k of Object.keys(is)) if (!(who[k]?.lazy && !this.cfg.replay && this.asBorn(is[k], k, data))) subs = this.putInst(subs, is[k], k)
      const now = this.startGroups.size ? this.namesIn({ vals, subs }) : null, past = now ? hist.filter(v => typeof v !== 'string' || this.tracked.has(v) || this.bounded.has(v) || this.litSet.has(v) || now.has(v)) : hist // 消失的名字可以代表另一個
      const ok = this.valid({ vals, subs }), ids = Object.fromEntries(Object.entries(is).map(([k, i]) => [k, i.id]))
      if (ok === 'bad') { out.push({ to: this.TOP, def: false, ids }); continue } // 不合型別：不知道會變成什麼，只算可能做得到
      out.push({ to: this.mk(data, { vals, lc, subs, picked: past }), def: ok === 'ok' && !hazy && !astray, blur, full, ids })
      if (ok === 'unk' || astray) out.push({ to: this.TOP, def: false, ids })
    }
    return out
  }
  // 一種主體現在有的每一個；known = 不把還沒決定是誰的算進來
  existing(data, kid) {
    const q = this.kinds.get(kid), now = (data.subs[kid] ?? []).filter(Boolean)
    const far = this.far && this.farKind(kid)
    if (this.bump === kid && q.type === 'L') return [...now, ...this.born(kid, now.length + 1, data.dates, data.vals).map(i => ({ ...i, lazy: true }))]
    if (!far && (q.type === 'L' || q.made || now.length >= this.limit(kid) || this.cfg.replay)) return now
    const left = q.type === 'L' ? [] : this.idValues(kid, data).filter(v => !now.some(i => same(i.id, v)))
    return [...now, ...left.flatMap(v => this.born(kid, v, data.dates, data.vals).map(i => ({ ...i, lazy: true, far }))), ...(far && now.length + left.length < this.kindSize(kid) ? [this.blank(kid, this.farName(kid), data)] : [])]
  }
  // 不知道是哪一個的主體。OTHER：還沒碰過的隨便一個，在初始狀態，寫了 initial 的是那個值
  blank(kid, id, data) {
    const q = this.kinds.get(kid), start = id === OTHER || this.far || this.untried(kid)
    return { id, v: Object.fromEntries(q.nouns.map(k => [k, start && has(this.nouns.get(k), 'initial') ? this.initialOf(k, data.dates) : UNK])), s: start ? this.initStates(q) : Object.fromEntries(q.lcs.map(k => [k, UNK])), lazy: true, far: !!this.far }
  }
  // 這種主體的「不知道」只會是沒試到的整數（ref 的可能是清單不知道）
  untried(kid) { return kid[0] === 'N' && (this.nounType(kid.slice(2)).type === 'integer' || this.nounType(kid.slice(2)).more !== undefined) }
  // 沒有放進來的主體是誰：規格裡寫出來的每一個，加上沒出現過的（最後一個是要多少個就有多少個的那種）。沒辦法用幾個代表全部時是 null。
  // ds：哪幾個時刻；skip：不要的（主張說的那一個、for 的值）
  standIns(kid, ds, skip = []) {
    const n = kid.slice(2), t = this.base(this.nounType(n)), g = this.groupN(n), here = v => skip.some(x => same(x, v)) || ds.some(d => (d.subs[kid] ?? []).some(i => i && same(i.id, v)))
    if (t.more !== undefined || (this.nameN(n) && this.partial?.has(t.sig ?? ''))) return null // 文字的值太多，列不完
    if (t.type !== 'integer' || this.nameN(n) || !this.intCands(n, t).limited) { // 名字，或每一個值都試了
      const ids = this.idValues(kid, ds[0]).filter(v => v !== null && !here(v))
      if (!this.nameN(n)) return ids
      const names = new Set(ds.flatMap(d => [...this.namesIn(d)])), one = ids.find(v => !this.fixedName(v) && !names.has(v))
      return one === undefined ? null : [...ids.filter(v => this.fixedName(v)), one]
    }
    // 整數不管試了哪幾個值，都要看規格寫出來的每一個數，和它們隔開的每一段各一個沒出現過的
    if (g.gap) return null
    const lo = t.min != null ? Number(t.min) : -Infinity, hi = t.max != null ? Number(t.max) : Infinity
    const cuts = [...g.lits].filter(v => typeof v === 'number' && v >= lo && v <= hi).sort((a, b) => a - b), used = new Set(cuts), segs = []
    for (const d of ds) this.eachValue(d, (h, v) => { if (h === g && typeof v === 'number') used.add(v) })
    const ends = [lo - 1, ...cuts, hi + 1]
    for (let i = 1; i < ends.length; i++) if (ends[i] - ends[i - 1] > 1) segs.push([ends[i - 1] + 1, ends[i] - 1])
    segs.sort((a, b) => (a[1] - a[0]) - (b[1] - b[0]) || 0)
    const out = cuts.filter(v => !here(v))
    for (const [a, b] of segs) {
      const from = a !== -Infinity ? a : b !== Infinity ? b : 0, step = a !== -Infinity ? 1 : -1
      for (let v = from; v >= a && v <= b; v += step) if (!used.has(v) && !here(v)) { out.push(v); break }
    }
    return out
  }
  idValues(kid, data) { // 用名詞指出來的主體，那個名詞可以是哪些值（ref 照它指到的識別欄位的型別）
    const n = kid.slice(2), t = this.nounType(n), b = this.base(t)
    if (this.nameN(n)) return this.pool(data, this.groupN(n), b)
    return b.type === 'integer' ? this.intCands(n, b).values : b.type === 'enum' ? b.values : b.type === 'boolean' ? [false, true] : []
  }
  resolve(data, kid, v) { // 參數的值指到哪一個主體；沒有就是空的，不能呼叫
    const q = this.kinds.get(kid), far = this.far && this.farKind(kid)
    if (v === null) return [this.nobody(kid)] // 選填的參數沒有值：這次呼叫沒有那一種主體（§1.5）
    const now = data.subs[kid] ?? [], hit = now.find(i => i && same(i.id, v))
    if (hit) return [hit]
    if (isUnk(v) && !this.untried(kid)) return [this.blank(kid, v, data)] // 不知道是哪一個，可能是動過的
    if (q.made || (!far && (this.cfg.replay || now.length >= this.limit(kid)))) return []
    if (isUnk(v)) return [this.blank(kid, v, data)] // 沒試到的整數：和沒出現過的名字一樣，是還沒碰過的隨便一個
    return v === OTHER ? [this.blank(kid, OTHER, data)] : this.born(kid, v, data.dates, data.vals).map(i => ({ ...i, lazy: true, far }))
  }
  // 沒有地方讀的參數：試一個就夠（§5.1）
  one(p, data, who) { const vs = this.cands(p, data, this.look(data, who)).values; return [vs.find(v => v !== null) ?? vs[0] ?? UNK] }
  // 每一種呼叫：參數，加上碰到哪幾個主體。values(p, 候選) 可以換掉參數要試的值
  * eachCall(data, m, values = (p, c) => c.values) {
    const rest = m.touch.filter(k => !m.mades.has(k)), free = rest.filter(k => m.idBy[k]?.param === undefined)
    const lists = free.map(k => [...this.existing(data, k), ...(this.mayPickNone(m, k) ? [this.nobody(k)] : [])])
    const byName = [...m.mades].filter(k => k[0] === 'N')
    for (const k of m.mades) if (k[0] === 'L') { // 新的那一個用哪一個編號
      const slots = (data.subs[k] ?? []).map((i, j) => i ? 0 : j + 1).filter(Boolean)
      lists.push((slots.length ? slots : [0]).map(id => this.fresh(k, id, data.dates))); free.push(k)
    }
    const ident = new Map(rest.filter(k => m.idBy[k]?.param !== undefined).map(k => [m.idBy[k].param, k]))
    const order = [...m.params].sort((a, b) => (ident.has(b) ? 1 : 0) - (ident.has(a) ? 1 : 0))
    const self = this
    const go = function * (i, params, who) {
      if (i === order.length) {
        let w = who
        // 參數指的那一個已經有了：碰到的就是它，條件讀到的是它現在的值（§1.2）；不然是新的
        for (const k of byName) { const id = params[k.slice(2)] ?? null; w = { ...w, [k]: id === null && m.params.includes(k.slice(2)) ? self.nobody(k) : (id !== null && !isUnk(id) && self.inst(data, k, id)) || self.fresh(k, id, data.dates) } }
        yield { params: Object.fromEntries(m.params.map(p => [p, params[p]])), who: w }
        return
      }
      const p = order[i], k = ident.get(p)
      const cs = () => { const c = self.cands(p, data, self.look(data, who)); return self.givenAfar(m).has(p) && !c.values.some(isUnk) ? { ...c, values: [...c.values, UNK] } : c } // 別的主體那一份的：不知道是哪一筆
      for (const v of m.idle.has(p) ? self.one(p, data, who) : values(p, cs())) {
        if (!k) { yield * go(i + 1, { ...params, [p]: v }, who); continue }
        for (const inst of self.resolve(data, k, v)) yield * go(i + 1, { ...params, [p]: v }, { ...who, [k]: inst })
      }
    }
    for (const c of product(lists)) yield * go(0, {}, Object.fromEntries(free.map((k, i) => [k, c[i]])))
  }
  idsOf(who) { return Object.fromEntries(Object.entries(who).map(([k, i]) => [k, i.isNew ? null : i.nobody ? undefined : i.id])) }
  // 在這個資料狀態下，每一種呼叫和它的每一種結果
  calls(data) {
    if (data.top) return [] // 之後不管做什麼都還是不知道：圖裡只留一條「可能」的自己到自己
    if (data.calls) return data.calls
    const out = []
    for (const m of this.opm.values()) for (const { params, who } of this.eachCall(data, m)) {
      const lazy = Object.entries(who).filter(([, i]) => i.lazy)
      const born = lazy.map(([k, i]) => ({ kid: k, id: i.id, v: i.v })) // 到這裡才決定是誰的主體：反例要寫它一開始的值
      const ids = this.idsOf(who)
      for (const g of this.branches(data, m, params, who)) {
        const { items, ...ev } = g
        const call = { op: m.key, params, who: ids, insts: who, lazy: lazy.length > 0, ...ev, over: false, past: new Set(), full: new Set(), ends: [] }
        spend(400)
        const end = (i, f, def) => { spend(200); call.ends.push({ outcome: i.out, choices: i.choices, fresh: i.fresh, to: f.to, def: def && m.sure, who: f.ids ? { ...ids, ...f.ids } : ids, born }) }
        const run = (i, def) => {
          if (i.more) { call.over = true; for (const c of m.out.get(i.out).choices) if (c.fresh) { call.past.add(c.noun); (call.dry ??= new Set()).add(c.noun) } return } // 試的值用完：不能說它做不到，也不算被限定擋下來（D587 (5)）
          if (i.out === null) { end(i, { to: this.TOP }, false); return }
          for (const f of this.finish(data, m, i.out, params, i.choices, this.pickedOf(m, i.out, i.choices), i.at ? { ...who, [i.kid]: i.at } : who)) {
            if (f.over) { for (const x of f.full) call.past.add(x); (call.lost ??= []).push({ would: f.would, act: { op: m.key, params, choices: i.choices, outcome: i.out, who: ids }, outcome: i.out, by: uniq(f.full), need: f.need }) }
            if (f.over || f.blur) { call.over = true; for (const x of f.full) call.full.add(x) }
            if (f.to) end(i, i.at ? { ...f, ids: { ...f.ids, [i.kid]: i.at.id } } : f, def && f.def)
          }
        }
        for (const i of items) run(i, ev.selDef && i.def)
        for (const i of this.envItems(data, m, params, who, ev.succAll && !ev.unk)) run(i, i.def)
        out.push(call)
      }
    }
    return data.calls = out
  }
  // 要記進「以前挑過的」：名字不管是不是 fresh 都記；其他型別只記 fresh 的
  // 其他型別分開記：用得完的看流過去的那一組（F），用不完的整數全部記在一起（Z），剩下的照比較的組
  pickedOf(m, k, choices) {
    return (m.out.get(k).choices ?? []).filter(c => (c.fresh || this.nameN(c.noun)) && choices[c.noun] !== null && !isUnk(choices[c.noun])).flatMap(c => {
      const v = choices[c.noun], g = this.flowN(c.noun), out = []
      if (this.nameN(c.noun)) return this.trueInt(v) !== null && !c.fresh ? [] : [v]
      if (this.finiteFlows.has(g)) out.push({ g: `F ${g}`, v })
      if (this.openInts && typeof v === 'number' && this.base(this.nounType(c.noun))?.type === 'integer') out.push({ g: 'Z', v })
      else if (!this.runsOut(c.noun)) out.push({ g: this.groupN(c.noun).id, v })
      return out
    })
  }
  // 這個值真的是哪一個整數；照名字處理、又不是規格寫死的是 null
  trueInt(v) { return typeof v === 'number' ? v : typeof v === 'string' && this.litSet.has(v) ? decInt(v) : null }
  openInt(n) { return this.base(this.nounType(n))?.type === 'integer' && !this.runsOut(n) && !this.nameN(n) }

  // ── 有保證的事（§3）──
  // 每一條 mustRun 在這個資料狀態下的每一件事：st 2 = 確定做得到、1 = 可能；沒列出來的是確定做不到。
  // 寫了 outcome 的那種，st 是「有沒有一種呼叫，選到的結果正是它」。
  // rest = 沒有試到的值（數字沒有試完，或從來沒出現過的名字 OTHER）。名字有無限多個，每一個值各是一件事，
  // 準備的名字輪流用過一圈時看不出「還有別的名字一直做得到」，所以另外放一個永遠不會被用到的 OTHER。
  // rest 的事只用來擋掉「確定」的反例，不用來說「成立」。
  // 還沒決定是誰的主體（lazy）：沒有操作建立的主體一開始就有（§1.2），這時一定還有別的，只是不知道是哪幾個、一開始的值是什麼。
  // 所以不管是哪一個、不管一開始是什麼值都做得到的，才是確定做得到：ids 是可能的那幾個，sure 是「是它的話，這件事確定做得到」。
  stOf(u, ev) {
    if (u.outcome === null) return ev.effAll ? 2 : ev.effAny ? 1 : 0
    return ev.sel.length === 1 && ev.sel[0] === u.outcome ? 2 : ev.sel.includes(u.outcome) || ev.sel.includes(null) ? 1 : 0
  }
  // 不知道碰到的是哪一對主體的操作、不確定挑不挑得到的，只算可能做得到（§1.3、§1.5），保證不能拿來說成立（§5.3）
  capOf(m, ev) { return m.sure && !ev.soft && !ev.unk ? 2 : 1 }
  valsOf(u, params, who) { return u.each.map(e => e.p !== undefined ? params[e.p] : has(who, e.k) && who[e.k] === undefined ? NOONE : who[e.k] ?? null) }
  things(data) {
    if (data.things) return data.things
    const calls = this.calls(data)
    return data.things = this.must.map(u => {
      const m = this.opm.get(u.op), map = new Map()
      map.blur = data.top
      map.past = new Set() // 這件事有一種做法會超出哪幾份清單、哪幾個數字、哪幾種主體（§5.1）
      if (data.top) return map // 什麼都不知道：每一件事都可能做得到
      // succ：有沒有一組參數選得到成功（2 確定有、1 可能、0 沒有），決定哪些呼叫算「做了」（§3.2）
      const lazies = new Map() // 哪一個 → 一開始的值 → 哪一件事 → { st, succ }
      const put = (vals, st, over, rest, succ, who = null) => {
        const key = JSON.stringify(vals), lz = who && !rest ? Object.entries(who).filter(([, i]) => i.lazy) : []
        let into = null
        if (lz.length) {
          const id = JSON.stringify(lz.map(([k, i]) => [k, i.id])), v = JSON.stringify(lz.map(([, i]) => i.v))
          if (!lazies.has(id)) lazies.set(id, new Map())
          if (!lazies.get(id).has(v)) lazies.get(id).set(v, new Map())
          into = lazies.get(id).get(v)
        }
        if (!st) return
        if (into) { const x = into.get(key); into.set(key, { st: Math.max(x?.st ?? 0, st), succ: Math.max(x?.succ ?? 0, succ) }); st = 1; succ = Math.min(1, succ) }
        const t = map.get(key)
        if (!t) map.set(key, { key, vals, st, over, rest, succ, sure: new Set() }); else { t.st = Math.max(t.st, st); t.over ||= over; t.succ = Math.max(t.succ, succ) }
      }
      const succOf = ev => ev.succAll ? 2 : ev.succAny ? 1 : 0
      for (const c of calls) {
        if (c.op !== u.op) continue
        const vals = this.valsOf(u, c.params, c.who)
        if (vals.includes(NOONE)) continue
        const rest = vals.some(isUnk), st = Math.min(this.capOf(m, c), this.stOf(u, c)), succ = Math.min(this.capOf(m, c), succOf(c))
        if (rest) map.blur = true
        put(vals, rest ? Math.min(st, 1) : st, c.over && st > 0, rest, rest ? Math.min(1, succ) : succ, c.insts)
        if (st > 0) for (const x of c.past) map.past.add(x)
      }
      const isEach = p => u.each.some(e => e.p === p)
      const text = p => this.nameN(p) && this.nounType(p).type !== 'ref'
      const lim = m.params.filter(p => !m.idle.has(p)).map(p => ({ p, limited: !m.whole.has(p) && this.cands(p, data).limited }))
      const more = (p, c) => isEach(p) ? [...c.values, ...(text(p) ? [OTHER] : []), ...(c.limited ? [UNK] : [])] : c.values
      const run = (values, onlyRest, cap, seen = null) => {
        for (const { params, who } of this.eachCall(data, m, values)) {
          const vals = this.valsOf(u, params, this.idsOf(who)), rest = vals.some(v => v === OTHER || isUnk(v))
          if ((onlyRest && !rest) || vals.includes(NOONE)) continue
          for (const ev of this.branches(data, m, params, who)) { const c = Math.min(cap, this.capOf(m, ev)); put(vals, Math.min(c, this.stOf(u, ev)), false, rest, Math.min(c, succOf(ev)), who); if (seen && this.stOf(u, ev) > 0) for (const k of m.touch) if (who[k]?.far && !this.unkept(k) && (data.subs[k] ?? []).filter(Boolean).length >= this.limit(k)) seen(k) }
        }
      }
      if (lim.some(i => isEach(i.p) && (text(i.p) || i.limited))) run(more, true, 2)
      // 「做不到」要真的做不到：沒有試完的參數當成不知道再判斷一次
      if (lim.some(i => !isEach(i.p) && i.limited)) run((p, c) => isEach(p) ? more(p, c) : c.limited && !m.whole.has(p) ? [UNK] : c.values, false, 1)
      // 沒放進來的主體也在（§1.2）：它們的事這裡只算可能做得到；反例能不能說確定，看它們自己做不做得下去（strangersFair、supply，§5.3）
      const over = m.touch.filter(k => !m.mades.has(k) && this.farLeft(data, k))
      if (over.length && (!this.rel || this.rel.ops.has(u.op))) { // 不相關的保證不用（§6）
        const ident = p => over.some(k => m.idBy[k]?.param === p) && this.kindSize(`N:${p}`) === Infinity
        this.far = true
        try { run((p, c) => ident(p) ? [...c.values, this.farName(`N:${p}`)] : isEach(p) ? more(p, c) : c.limited && !m.whole.has(p) ? [UNK] : c.values, false, 1, x => { if (!this.cfg.replay) { map.past.add(`主體 ${x}`); map.beyond = true } }) } finally { this.far = false }
      }
      const wait = this.waiters(data, u)
      if (wait.length) {
        const ident = p => wait.some(k => m.idBy[k]?.param === p)
        this.far = 'time'
        try { run((p, c) => ident(p) ? [this.farName(`N:${p}`)] : isEach(p) ? more(p, c) : c.limited && !m.whole.has(p) ? [UNK] : c.values, true, 1) } finally { this.far = false }
        if (!u.each.length) for (const [key, t] of [...this.farDone(data, u, m, wait)]) map.set(key, { ...t, st: Math.max(1, map.get(key)?.st ?? 0), succ: Math.max(1, map.get(key)?.succ ?? 0) })
      }
      map.ids = [...lazies.keys()]
      for (const t of map.values()) {
        const least = (id, what) => Math.min(...[...lazies.get(id).values()].map(x => x.get(t.key)?.[what] ?? 0))
        for (const id of map.ids) if (least(id, 'st') === 2) t.sure.add(id)
        if (map.ids.some(id => least(id, 'succ') === 2)) t.succ = 2 // 每一個都在，有一個選得到就是選得到
      }
      return map
    })
  }

  // 沒寫 each、別的主體也做得到的那一件事：沒放進來的只算可能
  farDone(data, u, m, wait) {
    const out = new Map()
    this.far = 'time'
    try {
      for (const { params, who } of this.eachCall(data, m)) if (wait.some(k => who[k]?.far)) for (const ev of this.branches(data, m, params, who)) if (this.stOf(u, ev) > 0) { const vals = this.valsOf(u, params, this.idsOf(who)); out.set(JSON.stringify(vals), { key: JSON.stringify(vals), vals, st: 1, over: false, rest: true, succ: 1, sure: new Set() }) }
    } finally { this.far = false }
    return out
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
        if (t.st === 2 || t.sure.size) lo = Math.min(Math.max(lo, 0), u.within); else lo = -1
        if (t.over) lo = Math.min(lo, 0) // 不再要求它，不擋時間（§5.1）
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
    if (call.succAll && !call.unk) return 2
    if (!call.effAny) return 0
    const mp = this.things(data)[i], vals = this.valsOf(u, call.params, call.who), t = mp.get(JSON.stringify(vals))
    const succ = vals.some(isUnk) ? 1 : t ? t.succ : mp.blur ? 1 : 0
    if (call.effAll && succ === 0 && !call.unk) return 2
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
      const i = Number(k.slice(0, k.indexOf(' '))), w = this.must[i].within
      if (lo >= w) {
        const mp = this.things(data)[i], t = mp.get(k.slice(k.indexOf(' ') + 1))
        if (t.st === 2 || t.sure.size) return null // 還沒碰過的主體一開始就都在，有一個到期就擋住（§1.2）
      }
      if (hi >= w) def = false // 可能到期的保證擋著，往前走只算可能（§1.5）
      prev.set(k, [lo, hi])
    }
    return { ...this.arrive(this.shift(data, 1), prev, null, true, !node.mid), def }
  }
  eventMoves(data, one = null) { // 環境事件發生在任何一個存在的主體上；one 是只看哪一個
    const out = []
    if (data.top) return out
    for (const e of one ? [one] : this.envEvents) {
      // 條件讀到別種主體的資料時，每一種配對都可能；兩種以上沒有參數可以指出來，只算可能做得到（§1.3）
      const kid = this.kindOfLc(e.lc), all = e.touch
      for (const c of product(all.map(k => this.existing(data, k)))) {
        const who = Object.fromEntries(all.map((k, j) => [k, c[j]])), i = kid ? who[kid] : null
        const s = i ? i.s[e.lc] : data.lc[e.lc]
        const nx = this.next(e.lc, s, e.event)
        if (nx === undefined) continue
        let def = e.sure, ok = true
        for (const f of e.fs) { const v = f(this.ctx(data, null, null, null, who)); if (v === false) { ok = false; break } if (v !== true) def = false }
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
      // 還沒決定是誰的主體（existing 的 lazy）：沒寫 initial 的，等碰到時照任何一個值開始就好；寫了 initial 的從這裡開始變
      for (const i of !kid ? [null] : has(this.nouns.get(k), 'initial') ? this.existing(data, kid) : (data.subs[kid] ?? []).filter(Boolean)) {
        const old = i ? i.v[k] : data.vals[k]
        for (const v of this.cands(k, data, this.look(data, i ? { [kid]: i } : null)).values) if (!same(v, old)) {
          const to = this.setNoun(data, k, v, i)
          out.push({ step: { kind: 'change', noun: k, value: v, ...(i ? { subject: i.id } : {}) }, kid, to, def: to !== this.TOP, born: i?.lazy ? [{ kid, id: i.id, v: i.v }] : [] })
        }
      }
    }
    return out
  }
  // 這個名詞只試得了幾個值嗎（名字不算）
  onlySome(k) { const t = this.base(this.nounType(k)); return t.more !== undefined || (t.type === 'text' && !!this.partial?.has(t.sig ?? '')) || (t.type === 'duration' && !!this.cfg.numbers?.[k]) || t.type === 'instant' || (t.type === 'integer' && !this.nameN(k) && this.intCands(k, t).limited)
  }
  // 步驟裡的數字有沒有試完（起點以外）
  get stepLimited() {
    if (this._sl !== undefined) return this._sl
    const lim = k => this.onlySome(k)
    let r = false
    // 只看和主張有關的操作和名詞；沒有地方讀的參數不算（§5.1）
    for (const m of this.opm.values()) {
      if (this.rel && !this.rel.ops.has(m.key)) continue
      const read = this.readParams(m, this.cfg.claim, n => this.relevant(n))
      if (m.params.some(p => (read.has(p) || this.blocksFresh(m, p)) && !m.whole.has(p) && lim(p))) r = true
      for (const o of m.outcomes) if ((o.choices ?? []).some(c => lim(c.noun))) r = true
    }
    for (const k of this.stored) if (this.nouns.get(k).outside === 'free' && this.relevant(k) && lim(k)) r = true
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

// 一次式：c 是常數，v 是未知數 → 係數
const one1 = (x, c = 0) => ({ c, v: x === null ? new Map() : new Map([[x, 1]]) })
const slotOf = k => k[0] === 'f' ? k.replace(/@[^@]*$/, '') : k // 拿掉是哪一筆
const plus = (a, b, k) => { const v = new Map(a.v); for (const [x, c] of b.v) { const n = (v.get(x) ?? 0) + k * c; if (n) v.set(x, n); else v.delete(x) } return { c: a.c + k * b.c, v } }

const ORDER = { lt: v => v < 0, lte: v => v <= 0, gt: v => v > 0, gte: v => v >= 0 }

// ───────────────────────────── Tried ─────────────────────────────
// §5.1「只試了幾個值的，比較的兩邊都要看過」（D566）。說成立之前看兩件事：
// 1. 每一個讀到只試了幾個值的比較，成立和不成立都看過。看過是自由搭配：傳進來的、挑的、for 代試過的每一個值；存下來的代走過的時刻的值，
//    和存進去之前試過的值（被條件擋掉的也算）；不管條件有沒有過。每個名詞在型別範圍裡任取（存下來的換成來源）都只有一種結果的不用看；沒有東西可以比的也不用看。
// 2. 相關操作的成功結果、有改東西的結果，和相關的環境事件：把那些比較當成不知道時可能選到，實際試過的值卻一次都沒有選到，就是沒有查完。
// 名詞在這裡叫：n:名詞（存下來的）、f:清單/欄位、p:操作:名詞（參數和挑的值）、q:名詞（for）、c:、s:（count、sum）、d:（寫死的日期）
class Tried {
  constructor(m, claim) {
    this.m = m; this.claim = claim; this.walked = new Map(); this.lens = new Map(); this.parts = []; this.partIds = new Map()
    this.got = new Set(); this.may = new Set(); this.dates = new Map()
    const asked = new Set(claim.for ?? []); this.asked = asked
    this.ops = [...m.info.values()].filter(q => m.rel.ops.has(q.key)).map(q => m.opm.get(q.key)).filter(Boolean) // only 可能拿掉了操作
    this.flows = new Map() // 位置 → 存進去的運算式
    for (const q of this.ops) for (const e of q.sets) if (m.relevant(e.noun)) {
      const picked = new Set([...q.params, ...(q.out.get(e.outcome)?.choices ?? []).map(c => c.noun)]), o = this.view(q.key, picked), into = (slot, y, al) => { if (!this.flows.has(slot)) this.flows.set(slot, []); this.flows.get(slot).push({ y, al, o }) }
      if (!e.x.edit) into(`n:${e.noun}`, e.x, {}); else {
        for (const [f, y] of Object.entries(e.x.edit.change?.set ?? {})) into(`f:${e.noun}/${f}`, y, { [e.x.edit.change.as]: e.noun })
        for (const y of e.x.edit.add ?? []) for (const [f, w] of Object.entries(y.record ?? {})) into(`f:${e.noun}/${f}`, w, {})
      }
    }
    this.some = new Set() // 從只試了幾個值的東西來的位置
    for (const k of m.stored) { const n = m.nouns.get(k); if (m.relevant(k) && m.nounType(k).type !== 'list' && m.onlySome(k) && (n.outside === 'free' || !has(n, 'initial'))) this.some.add(`n:${k}`) }
    for (let n = -1; n !== this.some.size;) { n = this.some.size; for (const [slot, fs] of this.flows) if (!this.some.has(slot) && fs.some(({ y, al, o }) => this.forms(y, al, o).some(z => [...z.v.keys()].some(k => this.isSome(k))))) this.some.add(slot) }
    this.list = this.compares()
    this.blur = new Map([...this.ops.map(q => [q.key, new Set()]), ...m.envs.map(e => [`事件 ${e.lc} ${e.event}`, new Set()])])
    for (const c of this.list) if (c.some && c.ps.some(p => this.decided(p, c.how === 'neq' ? 'eq' : c.how) === null)) if (c.op) this.blur.get(c.op).add(c.node ?? `格 ${c.input}`)
    this.want = this.ops.flatMap(q => q.outcomes.filter(z => z.kind === 'success' || z.changes?.length || z.events?.length || z.creates).map(z => `${q.key}\u0000${z.key}`)).filter(k => this.blur.get(k.split('\u0000')[0]).size)
    this.evs = m.envEvents.filter(e => m.rel.lcs.has(e.lc)).map(e => `事件 ${e.lc} ${e.event}`).filter(k => this.blur.get(k).size)
  }
  view(op, hide) { // op 是 null 時是主張（和環境事件）
    const { m } = this
    const part = (x, make) => { const k = JSON.stringify([op, x]); if (!this.partIds.has(k)) { this.partIds.set(k, this.parts.length); this.parts.push(make()) } return this.partIds.get(k) }
    const o = { op, hide, over: n => hide ? hide.has(n) : this.asked.has(n), slot: (n, over) => !over ? `n:${n}` : op === null ? `q:${n}` : `p:${op}:${n}`, date: k => one1(`d:${k}`), count: x => `c:${part(x, () => ({ list: x.list, where: !!x.where }))}` }
    o.sum = (x, al) => [one1(`s:${part(x, () => ({ list: x.list, forms: m.linear(x.of, al, { ...o, time: true }).length ? m.linear(x.of, al, { ...o, time: true }) : m.linear(x.of, al, { ...o, time: false }) }))}`)]
    return o
  }
  // 數字的一次式；文字和列不完的 enum 只有「原封不動」的
  forms(x, al, o) {
    const a = this.m.linear(x, al, { ...o, time: false })
    if (a.length) return a
    const b = this.m.linear(x, al, { ...o, time: true })
    return b.length ? b : this.words(x, al, o)
  }
  words(x, al, o, d = 0) {
    const { m } = this, texty = t => { t = m.base(t); return t && (t.type === 'text' || t.type === 'enum') }
    if (d > 30 || x === null || x === undefined || typeof x !== 'object') return []
    if (x.literal) return typeof x.literal.value === 'string' && ['text', 'enum'].includes(x.literal.type) ? [{ c: 0, v: new Map(), w: x.literal.value }] : []
    if (x.op === 'if') return [...this.words(x.then, al, o, d + 1), ...this.words(x.else, al, o, d + 1)]
    if (x.formula !== undefined) return this.words(m.forms.get(x.formula), al, o, d + 1)
    if (x.field !== undefined) return texty(m.nounType(al[x.of])?.fields?.[x.field]) ? [{ ...one1(`f:${al[x.of]}/${x.field}@${x.of}`), w: true }] : []
    if (x.noun === undefined || !texty(m.nounType(x.noun))) return []
    const over = o.over(x.noun), n = m.nouns.get(x.noun)
    if (!over && n?.definedBy) return n.definedBy.formula !== undefined ? this.words(m.forms.get(n.definedBy.formula), al, o, d + 1) : []
    return [{ ...one1(o.slot(x.noun, over)), w: true }]
  }
  isSome(k) {
    k = slotOf(k)
    const { m } = this, [h, a, b] = k.split(':')
    if (h === 'n' || h === 'f') return this.some.has(k)
    if (h === 'q') return m.onlySome(a)
    if (h === 'p') return m.onlySome(b) && !m.opm.get(a).whole.has(b)
    return h === 's' && this.parts[a].forms.some(z => [...z.v.keys()].some(y => this.isSome(y)))
  }
  compares() {
    const { m, claim } = this, out = [], CMP = ['eq', 'neq', 'lt', 'lte', 'gt', 'gte']
    const add = (op, as, bs, c) => { const ps = as.flatMap(a => bs.filter(b => (a.w === undefined) === (b.w === undefined)).map(b => ({ ...plus(a, b, -1), a, b, w: a.w !== undefined }))); if (ps.length) out.push({ ...c, op, ps, some: ps.some(p => [...p.a.v.keys(), ...p.b.v.keys()].some(k => this.isSome(k))) }) }
    const see = (x, al, o, place) => m.visit(x, al, (y, a) => {
      if (CMP.includes(y.op) && !m.unlike().has(y)) add(o.op, this.forms(y.args[0], a, o), this.forms(y.args[1], a, o), { how: y.op, node: y, place })
      if (y.happens) for (const [k, w] of Object.entries(y.happens.with ?? {})) { const q = m.opm.get(y.happens.operationId); if (q) add(null, this.forms({ noun: k }, {}, this.view(q.key, new Set([k]))), this.forms(w, a, o), { how: 'eq', place: `${place}的 with ${k}` }) }
    }, o.hide)
    const base = this.view(null, null)
    for (const k of CLAIM_PARTS) if (claim[k]) see(claim[k], {}, base, `主張的 ${k}`)
    for (const q of this.ops) for (const e of q.exprs) if (e.set === undefined || m.relevant(e.set)) {
      const o = this.view(q.key, e.hide ?? new Set()), place = e.set === undefined ? `${q.key} 的條件` : `${q.key} 的 effect`
      see(e.x, e.al, o, place)
      for (const c of e.cells?.flat() ?? []) for (const [how, z] of c !== null && typeof c === 'object' ? Object.entries(c) : [['eq', c]]) {
        if (typeof z !== 'string') continue
        const type = ISO.test(z) ? 'instant' : /^-?P/.test(z) ? 'duration' : /^-?\d+$/.test(z) ? 'integer' : 'text', fs = this.forms(e.x, e.al, o), text = fs.some(q => q.w !== undefined)
        add(q.key, fs, this.forms({ literal: { type: text ? 'text' : type, value: z } }, {}, o), { how, input: e.x.noun ?? e.x.formula, place: `${q.key} 的決策表` })
      }
    }
    for (const e of m.envs) if (m.rel.lcs.has(e.lc)) for (const x of e.exprs) see(x, {}, this.view(`事件 ${e.lc} ${e.event}`, new Set()), `事件 ${e.event} 的條件`)
    return out
  }
  // 一張走完的圖：記走過的值，和選到、可能選到哪些結果
  // judge 是 null 時只記值：沒有一個起點符合 assume
  take(g, f, judge) {
    const { m } = g, put = (k, v) => { if (v === null || v === undefined || isUnk(v)) return; let s = this.walked.get(k); if (!s) this.walked.set(k, s = new Set()); s.add(v) }
    for (const [k, v] of Object.entries(f)) put(`q:${k}`, v)
    const one = (k, v) => { if (!Array.isArray(v)) return put(`n:${k}`, v); if (!this.lens.has(k)) this.lens.set(k, new Set()); this.lens.get(k).add(v.length); for (const r of v) for (const [x, w] of Object.entries(r)) put(`f:${k}/${x}`, w) }
    for (const n of g.nodes) {
      spend()
      const d = n.data; if (d.top) continue
      for (const k of m.sys) one(k, d.vals[k])
      for (const q of m.kinds.values()) for (const i of d.subs?.[q.id] ?? []) if (i) for (const k of q.nouns) one(k, i.v[k])
      ;(d.dates ?? []).forEach((v, i) => put(`d:${i}`, v)); const k = JSON.stringify(d.dates ?? []); if (this.dates.size < 40 && !this.dates.has(k)) this.dates.set(k, d.dates ?? [])
    }
    // 看整個結果只看符合 assume 的起點走得到的時刻
    judge?.trimmed(() => this.chosen(m, judge.reach(judge.allStarts, false).order))
  }
  chosen(m, nodes) {
    for (const n of nodes) for (const e of n.edges ?? []) if (e.call && e.end?.outcome) this.got.add(`${e.call.op}\u0000${e.end.outcome}`); else if (e.step?.kind === 'event') this.got.add(`事件 ${e.step.lifecycleId} ${e.step.event}`)
    for (const key of this.evs) for (const n of nodes) {
      if (this.got.has(key) || this.may.has(key)) break
      if (n.data.top) continue
      spend(200)
      m.blurOn = this.blur.get(key)
      try { if (m.eventMoves(n.data, m.envEvents.find(e => key === `事件 ${e.lc} ${e.event}`)).length) this.may.add(key) } finally { m.blurOn = null }
    }
    for (const key of this.want) { // 沒有選到的，再看一次可不可能選到
      if (this.got.has(key)) continue
      const [op, out] = key.split('\u0000'), q = m.opm.get(op), env = q.out.get(out).source === 'environment'
      scan: for (const n of nodes) if (!n.data.top) for (const { params, who } of m.eachCall(n.data, q)) {
        spend(200)
        if (env || m.select(n.data, q, params, who).includes(out)) { this.got.add(key); break scan } // 選到了，只是做完放不下
        if (this.may.has(key)) continue
        m.blurOn = this.blur.get(op)
        try { if (m.select(n.data, q, params, who).includes(out)) this.may.add(key) } finally { m.blurOn = null }
      }
    }
  }
  sums(z, vals) { // 一次式代進去的每一種值（太多就只留一部分，少算只會變成沒有查完）
    let out = [z.c]
    for (const [k, c] of z.v) { const vs = vals(k); out = uniq(out.flatMap(a => vs.map(v => a + c * v))); if (out.length > 3000) { out.sort((a, b) => a - b); out = [...out.slice(0, 1500), ...out.slice(-1500)] } }
    return out
  }
  values(k, busy = new Set()) {
    this.memo ??= new Map(); k = slotOf(k)
    if (this.memo.has(k)) return this.memo.get(k)
    const { m } = this, [h, a, b] = k.split(':'), num = v => typeof v === 'number' || typeof v === 'string'
    let r
    if (h === 'p') r = uniq([...this.dates.values()].flatMap(dates => m.cands(b, { vals: {}, dates }, () => undefined).values)).filter(num)
    else if (h === 'c') { const n = [...(this.lens.get(this.parts[a].list) ?? [])]; r = this.parts[a].where ? Array.from({ length: Math.max(-1, ...n) + 1 }, (_, i) => i) : n }
    else if (h === 's') { const p = this.parts[a], each = uniq(p.forms.flatMap(z => this.sums(z, y => this.values(y, busy)))), most = Math.max(-1, ...(this.lens.get(p.list) ?? [])); let at = [0]; r = most < 0 ? [] : [0]; for (let i = 0; i < most; i++) { at = uniq(at.flatMap(v => each.map(w => v + w))).slice(0, 3000); r = uniq([...r, ...at]) } }
    else {
      r = [...(this.walked.get(k) ?? [])]
      if (h === 'n' && m.nouns.get(a)?.outside === 'free' && m.onlySome(a)) r.push(...[...this.dates.values()].flatMap(dates => m.cands(a, { vals: {}, dates }).values))
      if (this.some.has(k) && !busy.has(k)) { const in2 = new Set([...busy, k]); for (const { y, al, o } of this.flows.get(k) ?? []) for (const z of this.forms(y, al, o)) r.push(...(typeof z.w === 'string' ? [z.w] : z.w ? this.values([...z.v.keys()][0], in2) : this.sums(z, q => this.values(q, in2)))) }
      r = uniq(r).filter(num)
      if (busy.size) return r // 繞回自己的那一輪不完整，不記
    }
    this.memo.set(k, r)
    return r
  }
  typeOf(k) { k = slotOf(k.replace(/^.*§/, '')); const { m } = this, [h, a, b] = k.split(':'); if (h === 'f') { const [l, f] = a.split('/'); return m.base(m.nounType(l).fields[f]) } return h === 'n' || h === 'q' ? m.base(m.nounType(a)) : h === 'p' ? m.base(m.nounType(b)) : null }
  range(k) {
    k = slotOf(k.replace(/^.*§/, '')) // § 前面是換掉的那個存下來的名詞（alts）
    const t = this.typeOf(k)
    if (k[0] === 'c') return [0, Infinity]
    if (k[0] === 's') { const ls = this.parts[k.slice(2)].forms.map(z => this.span(z)); return [ls.every(r => r[0] >= 0) ? 0 : -Infinity, ls.every(r => r[1] <= 0) ? 0 : Infinity] }
    return t?.type === 'integer' ? [t.min != null ? Number(t.min) : -Infinity, t.max != null ? Number(t.max) : Infinity] : [-Infinity, Infinity]
  }
  span(z) { let lo = z.c, hi = z.c; for (const [k, c] of z.v) { const [a, b] = this.range(k); lo += c * (c > 0 ? a : b); hi += c * (c > 0 ? b : a) } return [lo, hi] }
  // 型別已經決定這一對的真假：每個名詞在自己的範圍裡任取，結果都一樣。沒有決定是 null。不等於的照等於算
  decided(p, how) {
    const all = this.alts(p).map(z => this.fixedPair(z, how))
    return all.every(v => v === all[0]) ? all[0] : null
  }
  // 存下來的值從哪裡來：起始值，和每一個存進去的式子；式子讀到的名詞看宣告的型別，不再往上追。null 是照自己的型別看：
  // 不只操作會改（free、fixed、沒寫起始值）、從自己算出來的、算不出是哪一種式子的。時間點的「現在」一直在走，也照自己的
  origins(k) {
    k = slotOf(k)
    this.from ??= new Map()
    if (this.from.has(k)) return this.from.get(k)
    const { m } = this, [h, a] = k.split(':'), t = this.typeOf(k), [key, f] = h === 'f' ? a.split('/') : [a], n = m.nouns.get(key), word = t?.type === 'text' || t?.more !== undefined
    const get = () => {
      if (!['n', 'f'].includes(h) || !(word || t?.type === 'integer') || !n || n.outside !== undefined || !has(n, 'initial')) return null
      const lit = v => v === null || v === undefined ? [] : [word ? { c: 0, v: new Map(), w: v } : one1(null, Number(v))], out = h === 'n' ? lit(n.initial) : (n.initial ?? []).flatMap(r => lit(r[f]))
      for (const q of m.info.values()) for (const o of q.outcomes) if (o.changes?.includes(key)) { const e = q.sets.filter(e => e.outcome === o.key && e.noun === key); if (!m.opm.has(q.key) || !e.length || (h === 'f' && e.some(e => !e.x.edit))) return null }
      for (const { y, al, o } of this.flows.get(k) ?? []) { const zs = this.forms(y, al, o); if (!zs.length || zs.some(z => [...z.v.keys()].some(x => slotOf(x) === k))) return null; out.push(...zs) }
      return out.length ? out : null
    }
    const r = get(); this.from.set(k, r)
    return r
  }
  // 把存下來的換成它的來源，每一種組合一個
  alts(p) {
    if (p.w) { const one = z => typeof z.w === 'string' ? [z] : this.origins([...z.v.keys()][0]) ?? [z]; return one(p.a).flatMap(a => one(p.b).map(b => ({ a, b, w: true }))) }
    let out = [{ c: p.c, v: p.v }]
    for (const [k, c] of p.v) {
      const from = this.origins(k); if (!from) continue
      out = out.flatMap(z => from.map(s => { const v = new Map(z.v); v.delete(k); for (const [x, d] of s.v) v.set(`${k}§${x}`, c * d); return { c: z.c + c * s.c, v } }))
      if (out.length > 200) return [p]
    }
    return out
  }
  fixedPair(p, how) {
    if (p.w) {
      const [x, y] = [p.a, p.b], lit = z => typeof z.w === 'string'
      if (lit(x) && lit(y)) return x.w === y.w
      return !lit(x) && !lit(y) ? null : this.m.fitsText((lit(x) ? x : y).w, this.typeOf([...(lit(x) ? y : x).v.keys()][0])) === false ? false : null
    }
    const [lo, hi] = this.span(p), is = ORDER[how], step = [...p.v.values()].reduce((a, b) => { a = Math.abs(a); b = Math.abs(b); while (b) [a, b] = [b, a % b]; return a }, 0)
    if (is) return is(lo) === is(hi) ? is(lo) : null
    return lo > 0 || hi < 0 || (step > 1 && p.c % step !== 0) ? false : lo === hi ? true : null
  }
  // 一個比較看過哪幾邊；沒有東西可以比、型別已經決定的是 null
  sides(c) {
    const seen = new Set(); let open = false
    for (const p of c.ps) {
      const yes = c.how === 'neq' ? 'eq' : c.how
      const say = v => seen.add(c.how === 'neq' ? !v : v), sure = this.decided(p, yes)
      if (sure !== null) { say(sure); continue }
      if (p.w) {
        const vs = [p.a, p.b].map(z => typeof z.w === 'string' ? [z.w] : this.values([...z.v.keys()][0]))
        if (!vs[0].length || !vs[1].length) continue
        open = true
        if (vs[0].some(v => vs[1].includes(v))) say(true)
        if (vs[0].length > 1 || vs[1].length > 1 || vs[0][0] !== vs[1][0]) say(false)
        continue
      }
      const is = ORDER[yes]
      const ks = [...p.v].map(([k, n]) => [n, this.values(k)])
      if (ks.some(([, v]) => !v.length)) continue
      open = true
      const ends = t => ks.reduce((q, [n, v]) => q + t(...v.reduce(([a, b], w) => [Math.min(a, n * w), Math.max(b, n * w)], [Infinity, -Infinity])), p.c), min = ends((a, b) => a), max = ends((a, b) => b)
      if (yes !== 'eq') { say(is(min)); say(is(max)); continue }
      if (min !== 0 || max !== 0) say(false)
      const last = ks.at(-1), pool = new Set(last[1].map(v => -last[0] * v)), rest = { c: p.c, v: new Map([...p.v].slice(0, -1)) }
      if (this.sums(rest, k => this.values(k)).some(v => pool.has(v))) say(true)
    }
    return open ? seen : null
  }
  // 還沒看過的第一件事；都看過了是 null
  // ops：只看操作和環境事件的，不看主張裡的比較
  gap(ops = false) {
    for (const c of this.list) if (c.some && !(ops && !c.op)) {
      const s = this.sides(c)
      if (s && s.size < 2) return `${c.place}：${c.how} 只看過${s.has(true) ? '成立' : '不成立'}的那一邊，讀到的 ${uniq(c.ps.flatMap(p => [...p.a.v.keys(), ...p.b.v.keys()])).filter(k => this.isSome(k)).map(k => slotOf(k).split(':').at(-1)).join('、')} 只試了幾個值`
    }
    const ev = this.evs.find(k => this.may.has(k) && !this.got.has(k))
    if (ev) return `${ev} 一次都沒有發生，可是條件讀到的值只試了幾個`
    const k = this.want.find(k => this.may.has(k) && !this.got.has(k))
    if (k) { const [op, out] = k.split('\u0000'); return `${op} 的結果 ${out} 一次都沒有選到，可是條件讀到的值只試了幾個` }
    return null
  }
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
    for (const [k] of [...this.detail]) for (const q of model.opm.get(k)?.mades ?? []) if (q[0] === 'N') need(k, q.slice(2)) // 說不出碰到哪一個的那一次，要看參數指的是誰（D570 (6)）
    for (const u of model.must) { need(u.op); for (const e of u.each) if (e.p !== undefined) need(u.op, e.p) }
    // 狀態數、時間或記憶體用完就停：沒展開的節點 edges 是 null，判斷時知道沒有看完
    this.starts = []
    this.startsDone = !model.startsCut
    let i = 0
    try {
      for (const d of startData) { this.starts.push(this.node(model.arrive(d, null, null))) }
      for (; i < this.nodes.length && this.nodes.length <= maxStates; i++) this.expand(this.nodes[i])
    } catch (e) {
      if (!(e instanceof Exhausted)) throw e
      this.why = e.message
      if (this.starts.length < startData.length) this.startsDone = false
    }
    this.complete = this.startsDone && i === this.nodes.length
  }
  node(n) {
    const key = `${n.data.id}${n.mid && !n.data.top ? 'm' : ''}${n.timers.length ? `|${JSON.stringify(n.timers)}` : ''}`
    let x = this.byKey.get(key)
    if (!x) { x = { id: this.nodes.length, data: n.data, timers: n.timers, mid: n.mid && !n.data.top, edges: null, cut: false, full: new Set() }; this.byKey.set(key, x); this.nodes.push(x); spend(500 + key.length * 2) }
    return x
  }
  sig(call, end) {
    const d = this.detail.get(call.op)
    if (!d) return ''
    const v = [...d].map(n => has(call.params, n) ? call.params[n] : has(end.choices, n) ? end.choices[n] : 0)
    return JSON.stringify([call.op, end.outcome, v, call.sel, call.unk, end.who, call.lazy])
  }
  expand(n) {
    const { m } = this
    const edges = [], seen = new Set()
    const put = (to, def, step, call, end, sig, born = [], kid = null) => {
      const k = `${to.id}|${def ? 1 : 0}|${sig}|${m.must.length && end?.fresh.length ? JSON.stringify(end.fresh) : ''}`
      if (seen.has(k)) return
      seen.add(k)
      spend(300)
      edges.push({ from: n, to, def, step, call, end, sig, born, kid, act: call ? { op: call.op, params: call.params, choices: end.choices, outcome: end.outcome, who: end.who } : null })
    }
    const prev = m.timerMap(n)
    if (!m.timed) put(n, !n.data.top, { kind: 'idle' }, null, null, '')
    else if (n.data.top) put(n, false, { kind: 'time' }, null, null, 'time')
    else { const t = m.tickOne(n); if (t) put(this.node(t), t.def, { kind: 'time' }, null, null, 'time') }
    if (n.mid || n.data.top) { n.edges = edges; return } // 事情只發生在格子上
    // 沒有人做事也可以是 0 秒：期限擋住時間時還是做得到，剛做的事變成「沒有」（§1.3 第 4 種）。它不算時間往前走，圈裡不能只靠它（§3.4）
    if (m.timed) put(n, true, { kind: 'zero' }, null, null, 'zero')
    for (const c of m.calls(n.data)) {
      if (c.over) n.cut = true
      for (const x of c.full) n.full.add(x)
      for (const e of c.ends) {
        put(this.node(m.arrive(e.to, prev, { did: m.didBy(c, e, n.data), fresh: e.fresh.filter(v => !m.startNames(n.data).has(v) && !m.fixedName(v)) })), e.def, null, c, e, this.sig(c, e), e.born)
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
    this.others = this.m.crowdMore(graph.nodes).length > 0
  }
  // 主張的一個條件在一個時刻的值。act = 剛做的事
  // none = 明確當成剛做的事是「沒有」（absence 判斷當下的 never）
  val(name, node, e, none = false) {
    spend()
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
    // 主張說的主體還沒建立：不判斷（§2）。例外：happens 說不出碰到哪一個的那一次，整個條件不知道（D570 (6)）
    if (who === null) {
      const first = ['invariant', 'reachability'].includes(this.claim.kind) ? name === 'assert' : name === 'when' || name === 'after'
      if (first && this.unclear(name, node, e)) return UNK
      return name === 'assert' && this.claim.kind === 'invariant'
    }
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
  // 剛做的這一次，是不是條件裡的 happens 說的（操作、結果符合，with 不是確定不符合），又說不出碰到的是哪一個（D570 (6)）
  unclear(name, node, e) {
    const { m } = this, a = e?.act
    if (!a) return false
    this.asks ??= new Map()
    if (!this.asks.has(name)) {
      const out = []
      m.visit(this.claim[name], {}, y => {
        if (!y.happens) return
        const { with: w, ...rest } = y.happens, field = z => { let h = false; m.visit(z, {}, q => { if (q.field !== undefined) h = true }); return h } // 讀到量詞裡那一筆的：看不出來
        const x = { happens: { ...rest, with: Object.fromEntries(Object.entries(w ?? {}).filter(([, z]) => !field(z))) } }
        out.push({ op: rest.operationId, f: m.fn(x) })
      })
      this.asks.set(name, out)
    }
    return this.asks.get(name).some(h => h.op === a.op && Object.keys(this.ids).some(k => m.doneTo(a, k, this.ids[k]) === UNK) && h.f(m.ctx(node.data, null, a, this.f, {}, this.ids)) !== false)
  }
  // 前提（when、after）有沒有在一個確定走得到的時刻確定成立；沒有的話成立時報 claim.vacuous（§2，D570 (4)）
  met(name) {
    if (this.defStarts.some(s => this.val(name, s, null) === true)) return true
    for (const n of this.reach(this.defStarts, true).order) for (const e of n.edges ?? []) if (e.def && this.val(name, e.to, e) === true) return true
    return false
  }
  // 每一組 fixed、沒有寫的起始值各自看（D587 (9)）：前提一次都沒有確定成立的那幾組，擋下過操作的限定。主張說的主體還沒建立時被擋下來的，每一組都算
  idleBy(name) {
    const { m } = this, out = new Set(), sure = new Set(this.defStarts)
    for (const starts of this.startWorlds()) {
      const by = new Map(), early = new Set(), at = data => { const who = data.top ? null : m.claimed(data, this.ids); if (who === null) return null; const k = this.groupAt(who, data).fixed; if (!by.has(k)) by.set(k, { met: false, by: new Set() }); return by.get(k) }
      for (const n of this.reach(starts, false).order) { const g = at(n.data); for (const s of this.stopsOf(n)) for (const x of s.by) (g ? g.by : early).add(x) }
      const mine = starts.filter(s => sure.has(s))
      for (const s of mine) if (this.val(name, s, null) === true) { const g = at(s.data); if (g) g.met = true }
      for (const n of this.reach(mine, true).order) for (const e of n.edges ?? []) if (e.def && this.val(name, e.to, e) === true) { const g = at(e.to.data); if (g) g.met = true }
      if (!by.size) for (const x of early) out.add(x)
      for (const g of by.values()) if (!g.met) for (const x of [...g.by, ...early]) out.add(x)
    }
    return [...out]
  }
  // 主張說的主體從來沒有建立過（§2，D570 (8)）：成立時前提碰不到；有任何一步被限定擋下來過，就不知道做不做得到
  neverMade(r) {
    const { m } = this
    if (r.verdict !== 'holds' || r.edges || !Object.keys(this.ids).some(k => m.kinds.get(k).made)) return r
    const { order } = this.reach(this.allStarts, false)
    if (order.some(n => m.claimed(n.data, this.ids) !== null)) return r
    // 一開始就全部都在的主體沒有全部放進來時，要動到放不下的那一個也是被個數擋下來的一步（stopsOf）；只放一個時分不出是哪一步，有關就算
    const crowd = (m.cfg.subjects ?? 1) < 2 ? m.crowdMore(this.g.nodes).map(k => `主體 ${k}`) : []
    const full = uniq([...order.flatMap(n => [...n.full, ...this.stopsOf(n).flatMap(s => s.by)]), ...crowd]), cut = order.some(n => n.cut)
    return { ...r, touched: false, thr: [...r.thr ?? [], ...(cut || full.length ? [{ id: '沒有建立過', rows: full.filter(l => m.nounType(l)?.type === 'list'), met: false, stopped: true, why: `${Object.keys(this.ids).filter(k => m.kinds.get(k).made).join('、')} 從來沒有建立過，有步驟被擋下來，不知道做不做得到：${full.join('、')}` }] : [])] }
  }
  // §2「永遠不會存在的那一個」（D588、D592）：問的這一組主體會不會在每一種走法上都不可能都存在。不分怎麼建立、為什麼建立不了，只看有沒有出現過。
  // 'yes' 不會有，不拿來問；'unsure' 沒有出現過、可是看不出來；null 照樣問。
  unborn() {
    const { m } = this, ks = Object.keys(this.ids).filter(k => k[0] === 'N' && m.kinds.get(k).made)
    if (!ks.length) return null
    const a = this.reach(this.allStarts, false), has1 = (d, k) => (d.subs[k] ?? []).some(i => i && (isUnk(i.id) || same(i.id, this.ids[k])))
    if (a.order.some(n => !n.data.top && ks.every(k => has1(n.data, k)))) return null
    // 看不看得出來：和「建立它的操作做不到」相同（D570 (8)）；有關的主體沒有全部放進來、有「現在」時也當成看不出來
    if (!a.all || this.timely() || m.startLimited || m.flags.nameOrder || m.crowdMore(this.g.nodes).length || a.order.some(n => n.data.top || this.stopsOf(n).length)) return 'unsure'
    const t = new Tried(m, this.claim)
    t.take(this.g, this.f, this)
    return t.gap(true) ? 'unsure' : 'yes'
  }
  startsOK() { // [節點, 確不確定]
    const out = []
    for (const s of this.g.starts) {
      const v = this.claim.assume ? this.assumeAt(s.data) : true
      if (v !== false) out.push([s, v === true])
    }
    return out
  }
  // assume 成不成立。主張說的主體還沒建立時，只要它的 fixed 有一種值會成立就可以，建立時再篩掉不成立的那幾種（trimmed）
  assumeAt(data) {
    const { m } = this, f = m.fn(this.claim.assume)
    let v = false
    for (const who of m.assumeWho(data, this.ids, n => m.cands(n, data, m.look(data, null)).values)) {
      const r = f(m.ctx(data, null, null, this.f, who, this.ids))
      if (r === true) return true
      if (r !== false) v = UNK
    }
    return v
  }
  // 建立主張說的那一個主體的步驟，它的 fixed 不符合 assume 時不算：那種走法不是這條主張要看的
  trimmed(run) {
    const { m } = this, made = Object.keys(this.ids).filter(k => m.kinds.get(k).made && m.kinds.get(k).nouns.some(n => m.assumed.has(n))), old = new Map()
    if (!this.claim.assume || !made.length) return run()
    const has1 = (d, k) => !d.top && (k[0] === 'L' ? !!d.subs[k]?.[this.ids[k] - 1] : (d.subs[k] ?? []).some(i => same(i.id, this.ids[k])))
    try {
      for (const n of this.g.nodes) if (n.edges && made.some(k => !has1(n.data, k))) {
        old.set(n, n.edges)
        n.edges = n.edges.flatMap(e => {
          if (e.to.data.top || !made.some(k => !has1(n.data, k) && has1(e.to.data, k))) return [e]
          const v = this.assumeAt(e.to.data)
          return v === false ? [] : v === true || !e.def ? [e] : [{ ...e, def: false }]
        })
      }
      return run()
    } finally { for (const [n, es] of old) n.edges = es }
  }
  // 廣度優先；defOnly 只走確定的邊。回傳 { order, parent, expandedAll }
  // 沒有把起點全部放進來時，也不算全部看完
  reach(starts, defOnly, edgeOk = () => true) {
    const parent = new Map(), order = []
    for (const s of starts) if (!parent.has(s)) { parent.set(s, null); order.push(s) }
    let all = starts !== this.allStarts || this.g.startsDone
    for (let i = 0; i < order.length; i++) {
      spend(40)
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
    const r = this.trimmed(() => {
      const r = this[this.claim.kind](), pre = { eventually: 'when', recoverability: 'when', absence: 'after' }[this.claim.kind]
      if (r.verdict !== 'holds' || this.claim.kind === 'reachability') return r
      const none = pre && !this.met(pre), idle = pre ? this.idleBy(pre) : [], stops = this.claim.kind === 'recoverability' ? this.reach(this.allStarts, false).order.flatMap(n => this.stopsOf(n)) : []
      // idle：前提一次都沒有確定成立的那幾組，擋下過操作的限定（D586 (3)、D587 (9)）；halts：recoverability 每一步被擋的（D585 (3)）
      return this.neverMade({ ...r, ...(none ? { touched: false } : {}), idle, ...(this.claim.kind === 'recoverability' ? { halts: stops.flatMap(s => s.ends) } : {}) })
    })
    if (r.edges && !this.keepUp(r.start.data, r.edges.filter(e => e.step?.kind === 'time').length)) return { verdict: 'unfinished', reason: '等這麼久的時候，別的主體有期限的保證已經沒有確定的做法', touched: true }
    // assume 只管主張說的那一個，不管別的主體：不符合 assume 的那些走得到不知道時，也不能說成立（§5.1）
    if (r.verdict === 'holds' && this.claim.assume && this.claim.kind !== 'reachability' && this.allStarts.some(s => this.outsiders(s.data).some(([, , xs]) => xs.some(x => { const g = this.outside(x); return !g.complete || g.nodes.some(n => n.data.top) })))) {
      return { verdict: 'unfinished', reason: '別的主體可能走到不知道會變成什麼', touched: r.touched }
    }
    return r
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
    return this.close(bad, a.all, true, () => this.threshold(['assert'], a.order), () => a.order.flatMap(n => this.stopsOf(n)).flatMap(s => s.ends).filter(e => ![true, null].includes(this.after('assert', e))))
  }
  // 一個時刻被限定擋下來的每一步
  stopsOf(n) { return n.data.top || n.mid || !n.edges ? [] : this.m.stoppedAt(n.data) }
  // 被擋的那一步真的做了，主張的條件是多少；算不出來是不知道，主張說的主體還沒建立是 null。none：剛做的事當成「沒有」
  after(name, end, none = false) {
    spend()
    const { would: w } = end, x = this.claim[name]
    if (!x || w === null || w === 'lost' || w.top) return UNK
    const who = this.m.claimed(w, this.ids)
    if (who === null) return null
    if (!none && ['assert', 'never'].includes(name) && this.unclear(name, { data: w }, end)) return UNK
    this.afters ??= new Map()
    if (!this.afters.has(name)) this.afters.set(name, this.m.fn(x))
    const v = this.afters.get(name)(this.m.ctx(w, null, none ? null : end.act, this.f, who, this.ids))
    return v === true || v === false ? v : UNK
  }
  close(bad, all, touched, thr, broken = () => []) {
    if (bad) return { verdict: 'unfinished', reason: bad, touched }
    if (!all) return { verdict: 'unfinished', reason: '用完預算', touched: true, budget: true }
    return { verdict: 'holds', reason: '範圍全部看完，沒有反例', touched, thr: thr(), broken: broken() } // broken：做完主張就不成立、或變成不知道的、被擋下來的步驟（D584 (1)、D587 (10)）
  }

  // §5.1「碰得到門檻才算數」：拿清單的 count、sum 去比的式子，要有一個走過的時刻兩邊剛好相等，而且那份清單還放得下
  // 一次操作最多會加的筆數。reachability 以外的主張都看。
  // 主體的個數另外看（crowd）。
  // 會變的整數和別的值比也一樣（D555 (10)）：有一個因為超出上限被擋下來過時，要有一個走過的時刻兩邊剛好相等、而且都還放得下一次操作最多會加減的數，
  // 或這個式子成立和不成立都看過（一次加二會跳過相等）。
  // 沒有的話，而且那份清單因為筆數被擋下來過 → 沒有查完。一個式子用到好幾份清單時，每一份各自看；式子在量詞裡時，外面的每一筆都看。
  // names：assert、never、when、after，和可能成立過的 until（D586 (2)）。主體的個數看同樣的位置（D587 (2)）
  threshold(names, nodes) { return [...this.crowd(names, nodes), ...names.flatMap(k => this.claim[k] ? this.rowsMet(k, nodes) : []), ...this.poolsMet(nodes)] }
  // §5.1「`fresh` 的值要用得完才算數」：會用掉那一組值的操作，因為檢查的限定做得不夠多時，要有一個走過的時刻，那一組的值全部用過了。
  // 主體：放 2 個以上時，在少放一個主體時就要用完過。清單的筆數、數字的上限：那種操作被擋下來過時才看。
  poolsMet(nodes) {
    const { m } = this, top = m.cfg.subjects ?? 1, ops = [...m.info.values()].filter(o => m.rel.ops.has(o.key)), out = []
    const used = (n, x, all) => {
      spend()
      if (n.data.top) return false
      const s = new Set(); s.unk = 0
      m.usedInFlow(n.data, { params: [] }, {}, m.flowN(x), s)
      return s.size >= all.length && all.every(v => s.has(v))
    }
    for (const x of uniq(ops.flatMap(o => o.outcomes).flatMap(o => o.choices ?? []).filter(c => c.fresh && m.runsOut(c.noun)).map(c => c.noun))) {
      const drain = new Set(ops.filter(o => m.drainsIn(o, m.flowN(x))).map(o => o.key)), touch = new Set([...drain].flatMap(k => m.info.get(k).touch)), t = m.base(m.nounType(x)), size = m.howMany(x)
      const all = t.more !== undefined ? null : t.type === 'enum' ? uniq(t.values) : t.type === 'boolean' ? [false, true] : size > 100000 ? null : Array.from({ length: size }, (_, i) => Number(t.min) + i)
      const kids = top < 2 ? [] : m.crowdLeft(this.claim, top).filter(k => touch.has(k) && (!m.kinds.get(k).made || nodes.some(n => n.full.has(`主體 ${k}`))))
      if (kids.length) {
        const few = nodes.filter(n => !n.data.top && kids.every(k => (n.data.subs[k] ?? []).filter(Boolean).length < top))
        out.push({ id: `主體 值 ${x}`, met: all !== null && few.some(n => used(n, x, all)), stopped: true, why: `${top} 個主體用不完 ${size} 個 ${x}` })
      }
      const hit = new Set()
      for (const n of nodes) if (n.cut) for (const c of m.calls(n.data)) if (c.over && drain.has(c.op)) for (const l of c.past) if (c.full.has(l) && m.storedSet.has(l)) hit.add(l)
      if (hit.size) out.push({ id: `值 ${x}`, rows: [...hit].filter(l => m.nounType(l).type === 'list'), met: all !== null && nodes.some(n => used(n, x, all)), stopped: true, why: `${[...hit].map(l => m.nounType(l).type === 'list' ? `${l} ${m.sizeOf(l)} 筆` : `${l} 的上限`).join('、')}，用不完 ${size} 個 ${x}` })
    }
    return out
  }
  // §5.1：別的主體有關係，而且個數不夠：一開始就有任意多個的一定不夠；由操作建立的，看有沒有因為放滿被擋下來過。不能說成立：
  // 只放一個時沒有查完；放好幾個時，拿會變的整數、count、sum 去比的式子，在少放一個時兩邊就要剛好相等過。
  crowd(names, nodes) {
    const { m } = this, top = m.cfg.subjects ?? 1
    // 由操作建立的，建立要因為放滿被擋下來過；沒有操作建立的，放好幾個時要有一步因為要動到放不下的那一個被擋下來過（D585 (2)）
    const kids = m.crowdLeft(this.claim, top).filter(k => m.kinds.has(k) && (m.kinds.get(k).made ? nodes.some(n => n.full.has(`主體 ${k}`)) : top < 2 || nodes.some(n => this.stopsOf(n).some(s => s.by.includes(`主體 ${k}`)))))
    if (!kids.length) return []
    if (top < 2) return [{ id: '主體', met: false, stopped: true, why: `只放了一個主體，不能說成立：${kids.join('、')}` }]
    const found = [], num = (x, d = 0) => { // 直接用到會變的整數、count、sum
      if (d > 50 || x === null || typeof x !== 'object') return false
      if (x.op === 'count' || x.op === 'sum') return true
      if (['add', 'sub'].includes(x.op)) return x.args.some(y => num(y, d + 1))
      if (x.op === 'if') return [x.then, x.else ?? null].some(y => num(y, d + 1))
      if (x.formula !== undefined) return num(m.forms.get(x.formula), d + 1)
      const f = x.noun !== undefined ? m.nouns.get(x.noun)?.definedBy?.formula : undefined
      return f !== undefined ? num(m.forms.get(f), d + 1) : x.noun !== undefined && m.storedSet.has(x.noun) && m.changed.has(x.noun) && m.base(m.nounType(x.noun)).type === 'integer' && !m.nameN(x.noun)
    }
    const from = []
    for (const name of names) this.compares(name, x => { if (x.args.some(y => num(y))) { found.push(x); from.push(name) } })
    // 每一組 fixed、free、沒寫的起始值各自要碰到（D570 (7)）
    const worlds = found.length ? this.worlds(nodes) : []
    return found.map((x, i) => {
      const a = m.fn(x.args[0]), b = m.fn(x.args[1])
      const met = worlds.every(ns => {
        const by = new Map()
        for (const n of ns) {
          spend()
          const who = n.data.top ? null : m.claimed(n.data, this.ids)
          if (who === null) continue
          const g = this.groupAt(who, n.data), k = `${g.fixed} ${g.free}`
          if (by.get(k)) continue
          const c = m.ctx(n.data, null, null, this.f, who, this.ids)
          by.set(k, kids.every(k => (n.data.subs[k] ?? []).filter(Boolean).length < top) && eq(a(c), b(c)) === true)
        }
        return by.size > 0 && [...by.values()].every(Boolean)
      })
      return { id: `主體 ${i}`, met, stopped: true, why: `碰不到門檻：每一種主體最多 ${top} 個，少放一個時比的兩邊沒有剛好相等過${ofPre([from[i]])}` }
    })
  }
  // 主張這一段裡，不在量詞裡的每一個比較式（沿定義看）
  compares(name, cb) {
    const { m } = this, walk = (x, d = 0) => {
      if (Array.isArray(x)) return x.forEach(y => walk(y, d))
      if (d > 50 || x === null || typeof x !== 'object' || x.literal) return
      if (['eq', 'neq', 'lt', 'lte', 'gt', 'gte'].includes(x.op)) cb(x)
      if (x.op) for (const k of ['args', 'condition', 'then', 'else']) walk(x[k] ?? null, d + 1)
      if (x.formula !== undefined) walk(m.forms.get(x.formula), d + 1)
      if (x.predicate !== undefined) walk(m.preds.get(x.predicate), d + 1)
      const def = x.noun !== undefined ? m.nouns.get(x.noun)?.definedBy : null
      if (def) walk(def.formula !== undefined ? m.forms.get(def.formula) : m.preds.get(def.predicate) ?? null, d + 1)
    }
    walk(this.claim[name])
  }
  // 起點分成幾組：沒有寫 initial 的 fixed 和一般名詞，每一組值從頭到尾都是同一組（§5.1，D570 (7)）。回傳 [走得到的節點]
  worlds(nodes) { const ws = this.startWorlds(); return ws.length < 2 ? [nodes] : ws.map(ss => this.reach(ss, false).order) }
  startWorlds() {
    const { m } = this, open = ks => ks.filter(k => { const n = m.nouns.get(k); return !has(n, 'initial') && n.outside !== 'free' && m.relevant(k) })
    const key = d => JSON.stringify([open(m.sys).map(k => d.vals[k] ?? null), [...m.kinds.values()].filter(q => !q.made).map(q => (d.subs[q.id] ?? []).map(i => i && [i.id, open(q.nouns).map(k => i.v[k] ?? null)]))])
    const by = new Map()
    for (const s of this.allStarts) { const k = key(s.data); if (!by.has(k)) by.set(k, []); by.get(k).push(s) }
    return [...by.values()]
  }
  // 一個時刻屬於哪一組：fixed 的值（主張說的那一個主體建立之後才有）自己一組；free 的值看那一刻的
  groupAt(who, data) {
    const { m } = this, pick = where => [...m.sys.filter(k => m.nouns.get(k).outside === where && m.relevant(k)).map(k => data.vals[k] ?? null), ...Object.keys(who ?? {}).flatMap(q => m.kinds.get(q).nouns.filter(k => m.nouns.get(k).outside === where && m.relevant(k)).map(k => who[q].v[k] ?? null))]
    return { fixed: JSON.stringify(pick('fixed')), free: JSON.stringify(pick('free')) }
  }
  // 名詞、清單的欄位會不會從自己的值加減：會的照會變的整數看，不會的「存下來而不是自己加減出來」
  selfMoved(n, f = null) {
    const { m } = this
    this.selfs ??= new Map()
    const key = f === null ? n : `${n}/${f}`
    if (!this.selfs.has(key)) {
      const own = (x, al) => { let h = false; m.visit(x, al, y => { if (f === null ? y.noun === n : y.field === f && al[y.of] === n) h = true }); return h }
      this.selfs.set(key, [...m.opm.values()].some(q => q.sets.some(s => s.noun === n && (f === null ? !s.x?.edit && m.adds(s.x) && own(s.x, {}) : has(s.x?.edit?.change?.set, f) && m.adds(s.x.edit.change.set[f]) && own(s.x.edit.change.set[f], { [s.x.edit.change.as]: n })))))
    }
    return this.selfs.get(key)
  }
  rowsMet(name, nodes) {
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
    const ints = (x, d = 0) => { // 這個式子直接用到哪些會變的整數（照數字處理的）
      if (d > 50 || x === null || typeof x !== 'object') return []
      if (['add', 'sub'].includes(x.op)) return x.args.flatMap(y => ints(y, d + 1))
      if (x.op === 'if') return [x.then, x.else ?? null].flatMap(y => ints(y, d + 1))
      if (x.formula !== undefined) return ints(m.forms.get(x.formula), d + 1)
      if (x.noun === undefined) return []
      const f = m.nouns.get(x.noun)?.definedBy?.formula
      return f !== undefined ? ints(m.forms.get(f), d + 1) : m.storedSet.has(x.noun) && m.changed.has(x.noun) && m.base(m.nounType(x.noun)).type === 'integer' && !m.nameN(x.noun) ? [x.noun] : []
    }
    // 這個比較讀到的、存下來而不是自己加減出來的名詞，和外面量詞那一筆的欄位；當成名字處理的不分
    const kept = (x, al, qs) => {
      const out = [], put = (id, f) => { if (!out.some(z => z.id === id)) out.push({ id, f }) }
      m.visit(x, al, y => {
        if (y.noun !== undefined && m.storedSet.has(y.noun) && m.changed.has(y.noun) && m.nounType(y.noun)?.type !== 'list' && !m.nameN(y.noun) && !this.selfMoved(y.noun)) put(y.noun, m.fn({ noun: y.noun }))
        if (y.field !== undefined && qs.some(q => q.as === y.of) && m.changed.has(al[y.of]) && !m.nameF(al[y.of], y.field) && !this.selfMoved(al[y.of], y.field)) put(`${y.of}.${y.field}`, m.fn({ field: y.field, of: y.of }))
      })
      return out.map(z => z.f)
    }
    const walk = (x, qs, d = 0) => {
      if (Array.isArray(x)) return x.forEach(y => walk(y, qs, d))
      if (d > 50 || x === null || typeof x !== 'object' || x.literal) return
      if (['eq', 'neq', 'lt', 'lte', 'gt', 'gte'].includes(x.op)) {
        const ls = uniq(x.args.flatMap(y => lists(y))), ns = uniq(x.args.flatMap(y => ints(y))), al = Object.fromEntries(qs.map(q => [q.as, q.key]))
        if (ls.length || ns.length) {
          const reads = new Set(), of = new Set() // of：讀到哪幾個量詞的那一筆；沒有讀到的量詞不用看，清單是空的時候一樣比得出來
          m.visit(x, al, y => { if (y.noun !== undefined) reads.add(y.noun); if (y.op && y.list !== undefined) reads.add(y.list); if (y.field !== undefined) { reads.add(al[y.of]); of.add(y.of) } })
          found.push({ a: m.fn(x.args[0]), b: m.fn(x.args[1]), it: m.fn(x), qs: qs.filter(q => of.has(q.as)), lists: ls, nums: ns, reads, kept: ns.some(n => this.selfMoved(n)) ? kept(x, al, qs) : [] })
        }
      }
      const inner = x.op && x.list !== undefined ? [...qs, { list: m.readNoun(x.list), as: x.as, key: x.list }] : qs
      if (x.op) for (const k of ['args', 'where', 'holds', 'of', 'condition', 'then', 'else']) walk(x[k] ?? null, ['where', 'holds', 'of'].includes(k) ? inner : qs, d + 1)
      if (x.formula !== undefined) walk(m.forms.get(x.formula), qs, d + 1)
      if (x.predicate !== undefined) walk(m.preds.get(x.predicate), qs, d + 1)
      const def = x.noun !== undefined ? m.nouns.get(x.noun)?.definedBy : null
      if (def) walk(def.formula !== undefined ? m.forms.get(def.formula) : m.preds.get(def.predicate) ?? null, qs, d + 1)
    }
    walk(this.claim[name], [])
    if (!found.length) return []
    // 每一個比較、每一份清單各自看；會變的整數一起看。ops：會改到它的操作（D571 (1)、(2)）
    const items = found.flatMap((c, i) => [
      ...c.lists.map(l => ({ ...c, l, id: `${name} ${i} ${l}`, ops: m.upstream([l]), own: [l] })),
      ...(c.nums.length ? [{ ...c, id: `${name} 數字 ${i}`, ops: m.upstream(c.nums), own: c.nums }] : []),
    ])
    const seen = this.worlds(nodes).flatMap(ns => this.lookOver(items, ns))
    return items.map((c, i) => {
      const gs = seen.filter(g => g.i === i), bad = gs.filter(g => g.stopped && !g.met), by = uniq((bad.length ? bad : gs).flatMap(g => [...g.by]))
      const who = by.filter(x => m.nounType(x)?.type === 'list').map(l => `${l} 最多 ${m.sizeOf(l)} 筆`).concat(by.filter(x => m.nounType(x) && m.nounType(x).type !== 'list').map(n => `${n} 只看到 ${[m.cap.min[n], m.cap.max[n]].filter(v => v !== undefined).join(' 到 ')}`), by.filter(x => x.startsWith('主體 ')).map(k => `${k.slice(3)} 最多 ${m.limit(k.slice(3))} 個`))
      const why = bad.some(g => g.flip) ? '有一步被擋下來，做完會讓比較翻面' : `沒有一個時刻比的兩邊剛好相等、又還放得下${c.l ? `一次操作會加的 ${m.maxAdd(c.l)} 筆` : '一次會加的數，也沒有看過真假改變'}`
      return { id: c.id, rows: by.filter(x => m.nounType(x)?.type === 'list'), met: !bad.length, stopped: gs.some(g => g.stopped), bars: gs.flatMap(g => g.bars), lone: gs.flatMap(g => g.lone), why: `碰不到門檻：${who.join('、')}，${why}${ofPre([name])}` }
    })
  }
  // 一組起點走得到的時刻：每一個比較、每一組 fixed 有沒有被擋下來過、碰到過。free 和存下來的值每一種各自要碰到，擋下來的合起來看
  lookOver(items, nodes) {
    const { m } = this, out = new Map(), done = new Set(), early = items.map(() => []) // early：主張說的主體還沒建立時被擋下來的，每一組都算
    const at = (i, k) => { const id = `${i} ${k}`; if (!out.has(id)) out.set(id, { i, stopped: false, flip: false, by: new Set(), subs: new Map(), turns: [], nodes: [], bars: [], lone: [] }); return out.get(id) }
    // 一個比較在一個時刻的每一筆（量詞裡的）：cb(ctx)
    const each = (c, ctx, cb, j = 0) => {
      if (j === c.qs.length) return cb()
      const rows = c.qs[j].list(ctx)
      if (Array.isArray(rows)) for (const r of rows) { ctx.al[c.qs[j].as] = r; each(c, ctx, cb, j + 1) }
    }
    const truths = (c, data) => {
      const who = m.claimed(data, this.ids), s = new Set()
      if (who === null) return null
      const ctx = m.ctx(data, null, null, this.f, who, this.ids)
      each(c, ctx, () => { const v = c.it(ctx); s.add(v === true || v === false ? v : UNK) })
      if (c.qs.some(q => !Array.isArray(q.list(ctx))) && c.qs.length === 1) s.add(UNK)
      return s
    }
    // 一步做完，這個比較往哪幾個方向翻面（D571 (3)）：變成 true、變成 false；UNK 是看不出來，當成會
    const memo = new Map(), told = (c, d) => { if (d.id === undefined) return truths(c, d); const k = `${c.id} ${d.id}`; if (!memo.has(k)) memo.set(k, truths(c, d)); return memo.get(k) }
    const turns = (c, data, op, w) => {
      const sets = !m.opm.has(op) || m.opm.get(op).outcomes.some(o => (o.changes ?? []).some(n => c.reads.has(n)) || o.events?.length > 0 && [...c.reads].some(n => m.nouns.get(n)?.definedBy))
      if (w === 'lost') return [UNK] // 每一個名詞都不知道，沒有改到它也一樣
      if (w === null) return sets ? [UNK] : []
      const a = told(c, data), b = told(c, w)
      if (a === null || b === null) return [] // 主張說的主體還沒建立
      if (!sets && (a.has(UNK) || b.has(UNK))) return [] // 沒有改到它讀的
      return b.has(UNK) || a.has(UNK) ? [UNK] : [...b].filter(v => !a.has(v))
    }
    for (const n of nodes) {
      spend()
      if (n.data.top || n.mid || done.has(n.data) || !n.edges) continue
      done.add(n.data)
      const who = m.claimed(n.data, this.ids), stops = this.stopsOf(n)
      if (who === null) { for (const s of stops) items.forEach((c, i) => { if (c.ops.has(s.op)) early[i].push(...s.by) }); continue }
      const { fixed, free } = this.groupAt(who, n.data), ctx = m.ctx(n.data, null, null, this.f, who, this.ids)
      items.forEach((c, i) => {
        const g = at(i, fixed), mine = stops.filter(s => c.ops.has(s.op))
        for (const s of mine) { g.stopped = true; for (const x of s.by) g.by.add(x) }
        for (const x of n.full) if (c.own.includes(x)) { g.stopped = true; g.by.add(x) } // 清單變成不知道的也算
        g.nodes.push(n)
        for (const s of stops) for (const e of s.ends) for (const to of turns(c, n.data, s.op, e.would)) g.turns.push({ at: `${s.op} ${e.outcome} ${isUnk(to) ? '?' : to}`, to, e })
        const room = c.l === undefined ? null : (() => { const v = m.readNoun(c.l)(ctx); return Array.isArray(v) && v.length + m.maxAdd(c.l) <= m.sizeOf(c.l) })()
        const fits = () => c.nums.every(k => { const v = m.readNoun(k)(ctx), [up, down] = m.steps.get(k) ?? [0, 0]; return typeof v === 'number' && v + up <= (m.cap.max[k] ?? Infinity) && v - down >= (m.cap.min[k] ?? -Infinity) })
        each(c, ctx, () => {
          const key = `${free} ${JSON.stringify(c.kept.map(f => f(ctx) ?? null))}`
          let t = g.subs.get(key)
          if (!t) g.subs.set(key, t = { met: false, truths: new Set() })
          if (t.met) return
          const level = eq(c.a(ctx), c.b(ctx)) === true && !mine.length
          if (c.l !== undefined) { if (room && level) t.met = true; return }
          const v = c.it(ctx)
          if (typeof v === 'boolean') t.truths.add(v)
          if (t.truths.size > 1 || (level && fits())) t.met = true
        })
      })
    }
    // 差一步就翻面的例外（D584 (1)）：同一個方向在沒被擋、確定做得到的一步看過，先記成 bars，放大那一步的限定重走一次才知道算不算（decide）。
    // lone：這個操作的這個結果往這個方向翻面，只在被擋的一步看得到
    for (const g of out.values()) if (g.turns.length) {
      const c = items[g.i], ways = new Set(), seen = new Set()
      for (const n of g.nodes) {
        for (const q of m.calls(n.data)) for (const e of q.ends) if (e.def && e.to !== m.TOP) for (const to of turns(c, n.data, q.op, e.to)) if (!isUnk(to)) { ways.add(to); seen.add(`${q.op} ${e.outcome} ${to}`) }
        for (const e of n.edges) if (!e.call && e.def && !e.to.data.top) for (const to of turns(c, n.data, '', e.to.data)) if (!isUnk(to)) { ways.add(to); if (e.step?.kind === 'event') seen.add(`${e.step.lifecycleId} ${e.step.event} null ${to}`) }
      }
      for (const { at, to, e } of g.turns) {
        if (!seen.has(at)) g.lone.push({ id: c.id, by: e.by })
        if (!isUnk(to) && ways.has(to) && e.need) g.bars.push({ id: c.id, by: e.by, need: e.need }); else { g.stopped = g.flip = true; for (const x of e.by) g.by.add(x) }
      }
    }
    return [...out.values()].map(g => { if (early[g.i].length) { g.stopped = true; for (const x of early[g.i]) g.by.add(x) } return { ...g, met: !g.flip && g.subs.size > 0 && [...g.subs.values()].every(t => t.met) } })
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
  timely() { return this.m.inc !== null && this.m.relevant(this.m.inc) } // 有關的名詞裡有「現在」（§6）
  limited(nodes, withStart) {
    // 有關的名詞裡沒有「現在」才和時間無關（§5.3）。只有期限時也算無關：期限只擋時間，不擋別的步驟，也沒有任何條件看得到時間
    if (this.timely()) return '時間'
    if (this.others) return '每一種主體最多幾個'
    if (nodes.some(n => [...n.full].some(x => !x.startsWith('主體 ')))) return '清單筆數或數字上限'
    if (this.m.stepLimited) return '數字的候選值'
    if (this.m.flags.nameOrder) return '名字拿來比先後'
    if (this.m.mixedIds || this.m.forFirst(this.f)) return '不同的編號之間當成不會重複'
    if (withStart && this.m.startLimited) return '起點沒有試完'
    return null
  }

  recoverability() {
    // 從 n 用確定的步驟到得了 assert 確定成立的節點
    const a = this.reach(this.allStarts, false)
    const good = this.backward(a.order, e => e.def, e => this.val('assert', e.to, e) === true)
    let bad = null, touched = false
    const mids = this.timely()
    const test = (node, e) => {
      if (node.mid && !mids) return // 和時間無關時，兩格中間和前一格一樣（§5.2）
      const w = this.val('when', node, e)
      if (w === false) return
      touched = true
      if (this.val('assert', node, e) === true || good.has(node)) return
      bad ??= w === true ? '試過的走法到不了 assert' : 'when 不知道成不成立'
    }
    for (const s of this.allStarts) test(s, null)
    for (const n of a.order) for (const e of n.edges ?? []) test(e.to, e)
    if (!bad) return this.close(null, a.all, touched, () => this.threshold(['assert', 'when'], a.order))
    // 確定的反例
    const d = this.reach(this.defStarts, true)
    const maybe = this.backward(a.order, () => true, e => this.val('assert', e.to, e) !== false)
    const dead = new Map()
    const stuck = node => { // 從這裡用可能的步驟全部看完也到不了，沒有限定
      if (maybe.has(node)) return false
      // 別的主體走到不知道之後，這一個也可能回得來（§5.1、§5.3「到不了 assert 可能成立的時刻」）
      if (!dead.has(node)) { const r = this.reach([node], false); dead.set(node, r.all && !this.limited(r.order, false) && !this.othersBreak(node.data, true)) }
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
      const seen = new Map(), order = [] // order：走得到的 { 時刻, after 是不是成立過、還在看 }
      let touched = false, all = this.g.startsDone
      // 回傳 [之後有沒有效, 違反]
      const at = (active, node, e) => {
        let v = false
        const nev = this.val('never', node, e), unt = this.claim.until ? this.val('until', node, e) : false
        if (active) {
          if (!strict && unt !== true && unt !== false) v = true // 看到的條件有不知道的，就不說成立（D570 (5)）
          if (strict ? unt !== false : unt === true) active = false // strict：until 可能成立就不能當成還有效
          else if (strict ? nev === true : nev !== false) v = true
        }
        const aft = this.val('after', node, e)
        if (strict ? aft === true : aft !== false) {
          touched = true; active = true
          if (!strict && aft !== true) v = true
          const n0 = this.val('never', node, null, true) // 剛做的事當成「沒有」
          if (strict ? n0 === true : n0 !== false) v = true
        }
        return [active, v]
      }
      const push = (node, active, par) => {
        const k = `${node.id}|${active ? 1 : 0}`
        if (seen.has(k)) return
        spend(150)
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
      return { v: null, touched, all, live: order }
    }
    const d = scan(true)
    if (d.v) return { verdict: 'fails', reason: 'after 之後發生了 never', ...d.v, touched: true }
    const a = scan(false)
    let bad = a.v ? '只靠推不出來的一步或不知道的條件才發生' : null
    // 被擋的一步做完 never 成立：after 成立過、還在看（同一刻 until 成立就不看了），或那一刻 after 才成立
    const broken = () => a.live.flatMap(s => this.stopsOf(s.node).flatMap(x => x.ends).filter(e => { const may = v => v !== false && v !== null; return (s.active && may(this.after('never', e)) && (!this.claim.until || this.after('until', e) !== true)) || (may(this.after('after', e)) && may(this.after('never', e, true))) }))
    return this.close(bad, a.all, a.touched, () => {
      // until 可能成立過才看（D586 (2)）：成立了就停止看，錯可能在它不再成立的範圍外面；一次都不可能成立過的，沒有成立只會看得更久
      const { order } = this.reach(this.allStarts, false), ended = this.claim.until && (this.allStarts.some(s => this.val('until', s, null) !== false) || order.some(n => (n.edges ?? []).some(e => this.val('until', e.to, e) !== false) || this.stopsOf(n).some(s => s.ends.some(e => ![false, null].includes(this.after('until', e))))))
      return this.threshold(['never', 'after', ...(ended ? ['until'] : [])], order)
    }, broken)
  }

  // ── 沒放進來的同一種主體（§5.1「別的主體做的事…和沒有人做事一樣；會走到『不知道會變成什麼』的除外」）──
  // 別的主體沒有關係（crowdKinds 沒有它）時只放主張說的那一個。它們的資料和這一個互不影響，所以另外開一張圖，
  // 把主張說的那一個換成一個還在起點的別的主體，看它自己會走到哪裡。整個系統的資料照 data。
  // 回傳 [[種類, 編號], 起點的每一種樣子][]；沒有別的主體就是空的
  outsiders(data) {
    const { m } = this, out = []
    if (data.top) return out
    for (const k of Object.keys(this.ids)) {
      const q = m.kinds.get(k)
      if (m.crowdKinds(this.claim).has(k) || m.kindSize(k) < 2) continue
      const at = is => m.mk(data, { subs: { ...data.subs, [k]: is } }), born = id => [m.untouched(k, id, data)]
      if (q.made) out.push([k, null, [at(k[0] === 'L' ? data.subs[k].map(() => null) : [])]]) // 還可以再建立
      else if (k[0] === 'L') out.push([k, 2, born(1).map(i => at(data.subs[k].map((_, j) => j ? { ...i, id: j + 1 } : i)))])
      else for (const v of m.nameN(k.slice(2)) ? m.idValues(k, data) : m.standIns(k, [data], [this.ids[k]]) ?? m.idValues(k, data)) if (!same(v, this.ids[k])) out.push([k, v, born(v).map(i => at([i]))])
    }
    return out
  }
  outside(start) { // 從那個起點展開的圖；同一個起點只算一次
    this.far ??= new Map()
    if (!this.far.has(start)) this.far.set(start, new Graph(this.m, this.m.cfg.maxStates ?? 20000, [start]))
    return this.far.get(start)
  }
  // 別的主體有沒有可能走到「不知道會變成什麼」。那一步之後主張說的那一個也不知道了。
  // 一開始的值沒寫是哪一個時（fixed、free），當成不知道。strict：別的主體因為筆數或上限被擋下來過，後面會不會走到不知道沒有看，也算可能
  othersBreak(data, strict = false) {
    return this.outsiders(data).some(([, , starts]) => starts.every(s => {
      const g = this.outside(s)
      return !g.complete || g.nodes.some(n => n.data.top || (strict && [...n.full].some(x => !x.startsWith('主體 '))))
    }))
  }
  // 別的主體各自照著期限做，能不能確定走到 ticks 個半格之後、還沒有走到不知道。走不到的話，這麼長的走法就不確定
  keepUp(data, ticks) {
    const { m } = this
    if (!m.timed || !ticks || !m.must.some(u => u.within !== null)) return true
    return this.outsiders(data).every(([, , starts]) => starts.some(s => {
      const g = this.outside(s), ok = e => e.def && !e.to.data.top, order = this.reach(g.starts, true, ok).order, isTime = e => e.step?.kind === 'time' && ok(e)
      if (this.scc(order, ok).some(c => c.edges.some(isTime))) return true // 有一圈時間會往前：要多久都可以
      const far = new Map(g.starts.map(n => [n, 0])), todo = [...g.starts]
      while (todo.length) { // 時間的邊不在圈裡，所以一定會停
        spend()
        const n = todo.pop(), t = far.get(n)
        if (t >= ticks) return true
        for (const e of n.edges ?? []) if (ok(e) && (far.get(e.to) ?? -1) < t + (isTime(e) ? 1 : 0)) { far.set(e.to, t + (isTime(e) ? 1 : 0)); todo.push(e.to) }
      }
      return false
    }))
  }
  // 別的主體有保證的事，能不能都照做（或變成做不到），而且一直都確定、不會走到不知道。不能的話，圈裡不能當成沒有人做。
  // 由操作建立的：沒有人保證會建立時，不建立就好；有人保證的，放滿時原本就不算確定。
  othersFair(data) {
    const { m } = this, ok = e => e.def && !e.to.data.top
    // 沒試到的整數沒辦法用幾個代表全部：它們的保證做不做得下去說不準（§5.3）
    if (Object.keys(this.ids).some(k => k[0] === 'N' && !m.kinds.get(k).made && !m.standIns(k, [data], [this.ids[k]]) && m.must.some(u => u.outcome === null && m.rel.ops.has(u.op) && m.opm.get(u.op).touch.includes(k)))) return false
    return this.outsiders(data).every(([k, , starts]) => m.kinds.get(k).made || starts.some(s => {
      const g = this.outside(s), from = g.starts, inner = this.reach(from, true, ok)
      // 沒列主體的保證說的是整個操作一件事：主體有無限多個時，永遠還有在起點的，起點做得到就是一直做得到，要有人真的去做，而且做得確定
      const lone = m.must.every((u, i) => {
        if (!u.loose || u.outcome !== null || !m.rel.ops.has(u.op) || !m.opm.get(u.op).touch.includes(k) || m.kindSize(k) !== Infinity) return true
        if (!from.some(n => [...m.things(n.data)[i].values()].some(t => t.st > 0))) return true
        return inner.order.some(n => (n.edges ?? []).some(e => ok(e) && e.call?.op === u.op && m.doneBy(i, e.call, e.from.data) === 2))
      })
      return lone && !!this.fairSCC(inner.order, ok, true, u => u.loose && m.kindSize(k) === Infinity)
    }))
  }

  // ── 別的主體有關係時，沒有放進來的那些（§5.3）──
  // 保證的這一件事說的是沒有放進來的主體：圈裡看不到它做，另外看它做不做得下去。回傳種類，不是就是 null
  leftOut(nodes, u, t) {
    const { m } = this, op = m.opm.get(u.op)
    for (const [j, e] of u.each.entries()) {
      const k = e.p === undefined ? e.k : op.touch.find(q => m.idByParam(op, q) === e.p), v = t.vals[j]
      if (!k || m.kinds.get(k).made || !m.farKind(k) || v === null || v === NOONE) continue
      if (v === OTHER || isUnk(v) || !nodes.some(n => !n.data.top && (n.data.subs[k] ?? []).some(i => i && same(i.id, v)))) return k
    }
    return null
  }
  // 沒有動過的一個主體，在圈裡的這些時刻，用確定做得到、又不會改到別的資料的步驟，可以變成哪些樣子。
  // 別人沒有動它，它隨時可以停著等圈走到哪一個時刻，所以在任何一個時刻做得到的都算
  roam(nodes, k, id) {
    const { m } = this, seen = new Map(), order = [], moments = [...new Map(nodes.filter(n => !n.data.top).map(n => [n.data, n])).values()]
    const pools = uniq([...m.info.values()].filter(o => m.rel.ops.has(o.key)).flatMap(o => [...m.finitePicks(o)])), drains = o => pools.some(g => m.drainsIn(m.info.get(o), g))
    const timeIn = i => m.timed && m.kinds.get(k).nouns.some(n => { const t = m.nounType(n), v = i.v[n]; return v !== null && (m.base(t).type === 'instant' || (t.type === 'list' && Object.values(t.fields).some(f => m.base(f).type === 'instant'))) }) // 存著時間點的，圈裡時間一走就變了，看不準：當成沒有這種做法
    const add = i => {
      const key = JSON.stringify([i.v, i.s])
      if (!seen.has(key)) { const x = { i, at: moments.map(n => ({ n, d: m.mk(n.data, { subs: this.putIn(n.data.subs, k, i) }) })), edges: [] }; seen.set(key, x); order.push(x) }
      return seen.get(key)
    }
    const first = m.untouched(k, id, moments[0].data)
    if (timeIn(first)) return null
    add(first)
    for (let q = 0; q < order.length; q++) {
      const x = order[q]
      if (order.length > 3000) return null
      const go = (n, d, to, more) => {
        if (to.top) return
        const list = to.subs[k] ?? [], i = list.find(y => y && same(y.id, id))
        if (!i || timeIn(i) || m.mk(to, { subs: { ...to.subs, [k]: list.filter(y => y !== i) } }) !== n.data) return // 改到別的資料了
        x.edges.push({ to: add({ id, v: i.v, s: i.s }), n, d, ...more })
      }
      for (const { n, d } of x.at) {
        if (n.mid) continue
        for (const c of m.calls(d)) if (same(c.who[k], id) && !drains(c.op)) for (const e of c.ends) if (e.def) go(n, d, e.to, { call: c, end: e })
        for (const e of [...m.eventMoves(d), ...m.changeMoves(d)]) if (e.def && e.kid === k && same(e.step.subject, id)) go(n, d, e.to, {})
      }
    }
    return order
  }
  putIn(subs, k, i) {
    const list = [...(subs[k] ?? []), { id: i.id, v: i.v, s: i.s }]
    return { ...subs, [k]: k[0] === 'L' ? list : list.sort((a, b) => JSON.stringify(a.id) < JSON.stringify(b.id) ? -1 : 1) }
  }
  // 沒有放進來的主體是誰：沒有名字的是下一個；有名字的，規格裡寫出來的每一個，加上一個沒出現過的
  strangers(nodes, k) {
    const { m } = this, ds = nodes.filter(n => !n.data.top).map(n => n.data)
    if (k[0] === 'L') return { all: [Math.max(...ds.map(d => (d.subs[k] ?? []).length)) + 1], any: 0 }
    const all = m.standIns(k, ds, m.nameN(k.slice(2)) ? [this.ids[k], ...Object.values(this.f)].filter(v => v !== undefined && !m.fixedName(v) || same(v, this.ids[k])) : [this.ids[k]])
    return all && { all, any: all.length - 1 }
  }
  // 一個樣子的集合裡一直待著，守不守得住這種主體的保證。不行是 null，行是圈裡要經過的時刻
  keeps(k, xs, edges) {
    const { m } = this, need = []
    for (const [i, u] of m.must.entries()) {
      if (!m.rel.ops.has(u.op)) continue
      const op = m.opm.get(u.op), pos = u.each.findIndex(e => e.p === undefined ? e.k === k : m.idByParam(op, k) === e.p)
      if (u.outcome !== null) { // 有機會時試了，卻一直沒有得到那個結果
        const L = edges.filter(e => e.call?.op === u.op && (e.call.sel.includes(u.outcome) || e.call.sel.includes(null)))
        for (const e of L) { const v = JSON.stringify(m.valsOf(u, e.call.params, e.call.who)); if (!edges.some(z => z.call?.op === u.op && z.end.outcome === u.outcome && JSON.stringify(m.valsOf(u, z.call.params, z.call.who)) === v)) return { drop: new Set(L.filter(z => z.end.outcome !== u.outcome)) } }
        continue
      }
      if (pos < 0) continue
      const id = xs[0].i.id, ms = xs.flatMap(x => x.at), keys = new Set(ms.flatMap(({ d }) => [...m.things(d)[i].values()].filter(t => same(t.vals[pos], id)).map(t => t.key)))
      for (const key of keys) {
        const off = ms.find(({ d }) => { const mp = m.things(d)[i]; return !mp.has(key) && !mp.blur }), did = edges.find(e => e.call?.op === u.op && JSON.stringify(m.valsOf(u, e.call.params, e.call.who)) === key && m.doneBy(i, e.call, e.d) === 2)
        if (!off && !did) return null
        need.push((off ?? did).n)
      }
      if (ms.some(({ d }) => m.things(d)[i].blur) && !keys.size) return null
    }
    return { need }
  }
  // 哪些樣子可以一直待下去：[{ xs, need }]
  settled(k, order) {
    const ok = [], comps = (xs, edges) => { // 強連通分量：互相走得到的
      const from = new Map(xs.map(x => [x, edges.filter(e => e.from === x)])), reach = x => { const s = new Set([x]); for (const y of s) { spend(); for (const e of from.get(y) ?? []) s.add(e.to) } return s }
      const rs = new Map(xs.map(x => [x, reach(x)])), left = new Set(xs), out = []
      for (const x of xs) if (left.has(x)) { const c = [...rs.get(x)].filter(y => left.has(y) && rs.get(y).has(x)); for (const y of c) left.delete(y); out.push(c) }
      return out
    }
    for (const x of order) { const r = this.keeps(k, [x], []); if (r?.need) ok.push({ xs: [x], need: r.need }) } // 停在那裡
    const work = [order.flatMap(x => x.edges.map(e => ({ from: x, ...e })))]
    while (work.length) {
      const es = work.pop()
      for (const c of comps(order, es)) {
        const inner = es.filter(e => c.includes(e.from) && c.includes(e.to))
        if (!inner.length) continue
        const r = this.keeps(k, c, inner)
        if (r?.need) ok.push({ xs: c, need: r.need }); else if (r?.drop) work.push(inner.filter(e => !r.drop.has(e)))
      }
    }
    return ok
  }
  // 從哪幾個樣子走得到可以一直待下去的
  reaches(order, xs) { const s = new Set(xs); for (let more = true; more;) { more = false; for (const x of order) if (!s.has(x) && x.edges.some(e => s.has(e.to))) { s.add(x); more = true } } return s }
  // 沒有放進來的每一個都有一種確定的做法，一直守得住保證。行就回傳圈裡要經過的時刻
  strangersFair(nodes, k) {
    const who = this.strangers(nodes, k), need = []
    if (!who) return null
    for (const id of who.all) {
      const order = this.roam(nodes, k, id), good = order && this.settled(k, order).find(c => this.reaches(order, c.xs).has(order[0]))
      if (!good) return null
      need.push(...good.need)
    }
    return need
  }
  // 保證沒有列是哪一個主體（整個操作一件事）：沒有放進來的有無限多個時，一直換一個沒動過的去做就好，要做得確定，做完也守得住別的保證
  supply(nodes, i, key) {
    const { m } = this, u = m.must[i], op = m.opm.get(u.op)
    if (!u.loose || u.within !== null) return null
    for (const k of op.touch) {
      if (m.kinds.get(k).made || !m.farKind(k) || m.kindSize(k) !== Infinity) continue
      const who = this.strangers(nodes, k), order = who && this.roam(nodes, k, who.all[who.any])
      if (!order) continue
      const good = this.reaches(order, this.settled(k, order).flatMap(c => c.xs))
      for (const x of order) for (const e of x.edges) if (e.call?.op === u.op && good.has(e.to) && JSON.stringify(m.valsOf(u, e.call.params, e.call.who)) === key && m.doneBy(i, e.call, e.d) === 2) return [e.n]
    }
    return null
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
    let cex = this.fairSearch(d, true), others = null
    if (cex && !this.othersFair(cex.loop[0].from.data)) { cex = null; others = '別的主體有保證的事，做了會走到不知道會變成什麼，不能當成沒有人做' }
    if (cex) return { verdict: 'fails', reason: '有一種公平的走法，when 成立之後 assert 一直不成立', ...cex, touched: true }
    const a = this.reach(this.allStarts, false)
    let touched = this.allStarts.some(s => this.val('when', s, null) !== false)
    for (const n of a.order) { if (touched) break; for (const e of n.edges ?? []) if (this.val('when', e.to, e) !== false) { touched = true; break } }
    const p = this.fairSearch(a, false)
    return this.close(others ?? (p ? '只靠推不出來的一步、不知道的條件，或不能靠的保證（超出範圍，或沒列主體），才有反例' : null), a.all, touched, () => this.threshold(['assert'], a.order))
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
        spend()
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
  // skip(保證)：不看的那幾條
  fairSCC(nodes, edgeOk, strict, skip = () => false) {
    const { m } = this
    // 說「成立」時靠試過的那幾件事的保證（§5.3）。多準備的名字會輪流代表不同的真名字，不在資料裡時不能直接用；
    // 可是名字夠多，總可以留一個從頭到尾只代表同一個真名字，它的保證照算：reserved。
    const reserved = new Set([...m.pools.values()].flatMap(p => p.sets ?? [p.spares]).map(b => [...b].reverse().find(v => !Object.values(this.f).includes(v))))
    const work = this.scc(nodes, edgeOk)
    // 節點少的先看，反例比較短
    work.sort((a, b) => a.nodes.length - b.nodes.length)
    while (work.length) {
      spend()
      const s = work.shift()
      const need = [] // 圈裡一定要經過的：{ node } 或 { edge } 的候選
      if (m.timed) {
        const t = s.edges.filter(e => e.step?.kind === 'time')
        if (!t.length) continue
        need.push({ edges: new Set(t) })
      }
      let ok = true
      const drop = new Set(), left = new Set()
      for (let i = 0; i < m.must.length && ok; i++) {
        const u = m.must[i]
        if (skip(u)) continue
        if (u.loose && !strict) continue // 沒列主體的保證不能拿來說「成立」（§3.1）
        const all = new Map()
        for (const n of s.nodes) for (const t of m.things(n.data)[i].values()) if (!all.has(t.key)) all.set(t.key, t)
        const byKey = new Map() // 這條規則的呼叫，按哪一件事分
        for (const e of s.edges) if (e.call?.op === u.op) {
          const vals = m.valsOf(u, e.call.params, e.call.who), k = JSON.stringify(vals)
          if (vals.includes(NOONE)) continue
          if (!all.has(k)) { if (u.outcome === null) continue; all.set(k, { key: k, vals, st: 1, rest: vals.some(isUnk) }) }
          if (!byKey.has(k)) byKey.set(k, [])
          byKey.get(k).push(e)
        }
        for (const t of all.values()) {
          spend()
          if (strict && u.outcome === null) { const k = this.leftOut(s.nodes, u, t); if (k) { left.add(k); continue } }
          const spare = t.vals.filter((v, j) => u.named[j] && typeof v === 'string' && m.spareNow(v, this.f))
          const at = n => { const mp = m.things(n.data)[i], x = mp.get(t.key); return x ?? (mp.blur ? { st: 1 } : { st: 0 }) }
          const mine = byKey.get(t.key) ?? []
          const picks = spare.length ? s.edges.filter(e => e.end?.fresh.some(v => spare.includes(v))) : []
          if (u.outcome === null) {
            if (strict) {
              const ns = s.nodes.filter(n => at(n).st === 0), es = mine.filter(e => m.doneBy(i, e.call, e.from.data) === 2)
              if (!ns.length && !es.length && !picks.length) {
                const other = this.supply(s.nodes, i, t.key)
                if (!other) { ok = false; break }
                need.push({ nodes: new Set(other), edges: new Set() }); continue
              }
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
            const L = mine.filter(e => !e.call.unk && e.call.sel.length === 1 && e.call.sel[0] === u.outcome)
            if (!L.length) continue
            const free = mine.some(e => e.end.outcome === u.outcome || e.end.outcome === null) || s.nodes.some(n => at(n).over) || spare.some(v => !reserved.has(v) && s.nodes.some(n => !m.namesIn(n.data).has(v)))
            if (!free) for (const e of L) drop.add(e)
          }
        }
      }
      // 還沒決定是誰的主體：每一個都在（§1.2），只要有一個，圈裡有一件它的事一直確定做得到、沒有做 → 不公平
      if (ok && !strict) m.must.forEach((u, i) => {
        if (u.loose || u.outcome !== null) return
        const at = s.nodes.map(n => m.things(n.data)[i]), ids = at[0].ids ?? []
        const left = id => [...at[0].values()].some(t => {
          const own = new Set(JSON.parse(id).map(x => x[1]))
          if (t.rest || t.vals.some((v, j) => u.named[j] && typeof v === 'string' && !own.has(v) && m.spareNow(v, this.f) && !reserved.has(v))) return false
          return at.every(mp => mp.get(t.key)?.sure.has(id) && !mp.get(t.key).over) && !s.edges.some(e => e.call?.op === u.op && JSON.stringify(m.valsOf(u, e.call.params, e.call.who)) === t.key && m.doneBy(i, e.call, e.from.data) > 0)
        })
        if (ids.some(left)) ok = false
      })
      for (const k of left) {
        const at = ok && this.strangersFair(s.nodes, k)
        if (at) for (const n of at) need.push({ nodes: new Set([n]), edges: new Set() }); else ok = false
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
  if (v === OTHER || this.fixedName(v)) return false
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
      const n = typeof x === 'number' ? whole((x - now0) / this.tick) : NaN
      if (!Number.isInteger(n) || (this.timed && n % 2)) throw new Error(`${key} 的時間點 ${x} 不在格子上`)
      return n - at
    }
    if (t.type === 'duration') return this.timed ? x * 2 : x
    return this.enc(g, x)
  })
}
// 這一步碰到的主體，從參數或挑的值就看得出來
Model.prototype.idShown = function (op, k, end) {
  if (op.idBy[k]?.param !== undefined) return true
  return k[0] === 'N' && has(end.choices, k.slice(2)) // 挑到已經有的、換成 whenExists 時，挑的值不留下，要另外寫是哪一個
}
Model.prototype.now0Of = function (d) { return this.inc !== null && d.dates.length ? this.dateSecs[0] - d.dates[0] * this.tick : 0 }
// 連續的半格合成一步
function mergeTime(steps) {
  const out = []
  for (const s of steps) {
    if (s.kind === 'zero') { out.push({ kind: 'time', ticks: 0 }); continue } // 自己是一個時刻，不和前後合起來
    if (s.kind !== 'time') { out.push(s); continue }
    const p = out[out.length - 1]
    if (p?.kind === 'time' && p.ticks) p.ticks += 0.5; else out.push({ kind: 'time', ticks: 0.5 })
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
  const mu = new Map(), used = new Set([...m.namesIn(r.start.data), ...Object.values(f).filter(v => typeof v === 'string'), ...m.litNames, ...m.bounded])
  const sub = v => mu.get(v) ?? v
  let at = 0
  const born = (kid, i) => { for (const n of m.kinds.get(kid).nouns) cex.start.nouns[nameOf(n, kid, i.id)] = m.toExt(n, i.v[n], 0, now0, sub) }
  for (const q of m.kinds.values()) {
    if (q.type === 'L' && !q.made) (cex.start.subjects ??= {})[q.key] = r.start.data.subs[q.id].length
    for (const i of r.start.data.subs[q.id] ?? []) if (i) born(q.id, i)
  }
  const stepOf = e => {
    const come = () => { for (const b of e.born ?? []) { if (typeof b.id === 'string') used.add(sub(b.id)); born(b.kid, b) } }
    const T = o => Object.fromEntries(Object.entries(o).map(([n, v]) => [n, m.toExt(n, v, at, now0, sub)]))
    if (e.call) {
      const params = T(e.call.params) // 這一步的參數還是舊的名字
      for (const v of r.loop?.includes(e) ? [] : e.end.fresh) if (typeof v === 'string' && m.spareNow(v, f) && !m.startNames(e.from.data).has(v) && used.has(sub(v))) {
        const g = m.groupOf(v), taken = new Set([...used, ...m.pools.get(g.id).all])
        mu.set(v, m.moreNames(g, taken, 'm', v).next().value)
      }
      come() // 挑的值指出來的主體，要用換過的名字
      const st = { kind: 'call', operation: e.call.op, params, choices: T(e.end.choices), outcome: e.end.outcome }
      const op = m.opm.get(e.call.op), who = {}
      for (const k of op.touch) if (e.end.who[k] !== null && e.end.who[k] !== undefined && !m.idShown(op, k, e.end)) who[k.slice(2)] = idOut(k, e.end.who[k])
      if (Object.keys(who).length) st.who = who
      const o = op.out.get(e.end.outcome), made = o?.creates ? m.kindOfLc(o.creates) : null
      if (made && !e.to.data.top) { // 新主體裡沒有人寫是什麼的 fixed、free：把試的值寫出來
        const i = e.to.data.subs[made].find(i => i && same(i.id, e.end.who[made]))
        for (const n of m.openNew(o, made)) cex.start.nouns[nameOf(n, made, i.id)] = m.toExt(n, i.v[n], at, now0, sub)
      }
      for (const v of [...Object.values(e.call.params), ...Object.values(e.end.choices)]) if (typeof v === 'string') used.add(sub(v))
      return st
    }
    come()
    if (e.step.kind === 'time') at++
    const st = { ...e.step }
    if (st.subject !== undefined) { st.subject = idOut(e.kid, st.subject); if (st.subject === 1 && e.kid[0] === 'L') delete st.subject }
    if (e.step.kind !== 'change') return st
    if (typeof e.step.value === 'string') used.add(sub(e.step.value))
    return { ...st, value: m.toExt(e.step.noun, e.step.value, at, now0, sub) }
  }
  const edges = r.edges.slice(), end = edges[edges.length - 1]?.to
  if (end?.mid && !r.loop && end.edges) edges.push(end.edges[0]) // 停在兩格中間：走完這一格
  cex.steps = mergeTime(edges.map(stepOf))
  if (r.loop) {
    cex.loop = mergeTime(r.loop.map(stepOf))
    if (!m.timed && cex.loop.every(s => s.kind === 'idle')) cex.loop = []
  }
  return cex
}

// ───────────────────────────── truth ─────────────────────────────

// eventually、recoverability 的 when 省略就是一直成立（§2）
const whens = new WeakMap() // 補上 when 的那一份：同一條主張一直是同一個物件，算過的才用得到
const claimOf = (batch, key) => {
  const c = batch.filter(x => x.kind === 'rule').map(x => x.data.expression?.claims?.[key]).find(x => x)
  if (!c || c.when || !['eventually', 'recoverability'].includes(c.kind)) return c
  if (!whens.has(c)) whens.set(c, { ...c, when: { literal: { type: 'boolean', value: true } } })
  return whens.get(c)
}
// 只留一份規格的圖，而且加起來不超過記憶體上限的一半：每張圖都很大，留太多會用完記憶體
const cache = { batch: null, slots: new Map(), bytes: 0 }
function dropGraphs() { cache.slots.clear(); cache.bytes = 0; if (BUD) BUD.bytes = 0 }
// 一份清單至少要放幾筆：比起始清單多出一次操作最多會加的筆數（§5.1，D571 (4)），不然那個操作一次都做不成。只看放進來的操作
function leastRows(shape, range, n) { return (Array.isArray(n.initial) ? n.initial.length : 0) + mostAdd(shape, range, n) }
// 起始要試的筆數：再做一次就到得了型別的 maxItems 時，直接放到 maxItems（D584 (4)）
function firstRows(shape, range, n) {
  const k = Math.max(ROWS, leastRows(shape, range, n)), max = n.type.maxItems
  return max != null && k < Number(max) && k + mostAdd(shape, range, n) >= Number(max) ? Number(max) : k
}
function mostAdd(shape, range, n) {
  let most = 1
  for (const m of shape.info.values()) if (!range.only?.operations || range.only.operations.includes(m.key)) for (const o of m.outcomes) most = Math.max(most, sum(m.sets.filter(s => s.outcome === o.key && s.noun === n.key).map(s => s.x.edit?.add?.length ?? 0)))
  return most
}
// 每份清單各自的筆數，至少 leastRows，給的比較小時自動提高
function graphFor(batch, options, range, claimKey, forNouns, tracked, world = {}, shape = new Shape(batch)) {
  if (cache.batch !== batch) { dropGraphs(); cache.batch = batch }
  const c = cache.slots
  const key = JSON.stringify([{ ...range, runs: undefined, maxMs: undefined, maxBytes: undefined }, claimKey, forNouns, tracked, world])
  if (!c.has(key)) {
    if (c.size > 8 || (BUD && cache.bytes > BUD.max / 2)) dropGraphs()
    const lists = batch.filter(x => x.kind === 'noun' && x.data.type.type === 'list').map(x => x.data)
    const z = range.size ?? ROWS, low = typeof z === 'number' ? z : Math.min(...Object.values(z))
    const size = lists.length ? Object.fromEntries(lists.map(n => [n.key, range.size === undefined ? firstRows(shape, range, n) : Math.max((typeof z === 'number' ? z : z[n.key]) ?? low, leastRows(shape, range, n))])) : low
    const m = new Model(batch, options, { size, tick: range.tickSeconds, fine: range.fine, numbers: range.numbers, wide: range.wide ?? null, extraNames: range.extraNames ?? 2, forNouns, tracked, only: range.only, noCounterCap: range.noCounterCap, subjects: range.subjects ?? 1, max: range.max, min: range.min, typed: range.typed, claim: claimOf(batch, claimKey), shape, ...world })
    c.set(key, { m, g: null })
  }
  return c.get(key)
}

// for 的每一組值
function forCombos(m, ks) {
  let limited = false
  const dates = m.datesAt(m.startNows()[0])
  const lists = ks.map(k => { const c = m.nounType(k).type === 'ref' ? { values: m.idValues(`N:${k}`, { vals: {}, dates }), limited: false } : m.cands(k, { vals: {}, dates }); if (c.limited) limited = true; return m.kinds.has(`N:${k}`) ? c.values.filter(v => v !== null) : c.values }) // 「沒有」不是一個主體
  return { limited, combos: Array.from(product(lists), vs => { spend(200); return Object.fromEntries(ks.map((k, i) => [k, vs[i]])) }) }
}

// 時間、記憶體的上限：range.maxMs（這一次最多幾毫秒）、globalThis.DEADLINE（performance.now() 的哪一刻）、range.maxBytes（估的位元組）；
// 狀態數的上限是 range.maxStates（每一張圖）。任何一個用完而且還沒有結論：unfinished、complete: false。
export function truth(batch, claimKey, options, range = {}) {
  const outer = BUD
  BUD = newBudget(range); phase('judge')
  for (const [k, s] of cache.slots) if (s.g?.why) cache.slots.delete(k) // 上一次時間不夠、停在一半的圖不能重用
  const odd = oddSpec(batch)
  batch = readable(batch)
  try { if (odd) return { verdict: 'unfinished', verdictIfGiven: 'unfinished', reason: odd, vacuous: false, complete: true, states: 0, limits: [], guessedStart: false, endless: [] }; const shape = new Shape(batch), { more, clocked, grid, grow, bars, halts, lone, adds, steps, unsure, typed, typedHit, ...r } = decide(batch, claimKey, options, scoped(range, shape, claimOf(batch, claimKey)), shape); return r.verdict === 'invalid' ? r : { ...r, endless: shape.endless(claimOf(batch, claimKey)) } } catch (e) {
    if (e instanceof BadRange) return { verdict: 'unfinished', verdictIfGiven: 'unfinished', reason: `給的範圍不能用：${e.message}`, vacuous: false, complete: true, states: 0, limits: [], overLists: [], guessedStart: false, endless: [] }
    if (!(e instanceof Exhausted)) throw e
    dropGraphs()
    return { verdict: 'unfinished', verdictIfGiven: 'unfinished', reason: `用完預算（${e.message}）`, vacuous: false, complete: false, states: 0, limits: [], overLists: [], guessedStart: false }
  } finally { BUD = outer }
}
// 沒有給 only 時只放和主張有關的（§6）：無關的清單放滿、無關的數超出上限，不能擋住有關的操作。only: 'all' 是整份都放，這時被無關的擋下來過就不能說成立
function scoped(range, shape, claim) {
  if (range.only === 'all') return { ...range, only: undefined, whole: true }
  if (range.only || !claim || shape.problems().length) return range
  const c = shape.cone(claim)
  return { ...range, only: { operations: [...c.ops], nouns: [...c.nouns] }, scoped: true }
}
// ── 範圍沒給的，照 §5.1、§5.2 自己決定 ──
// 清單：每份先 ROWS 筆（文字只寫「先都試 N 筆」，沒有寫幾筆，這裡取 2），至少 leastRows；三種情況一次只把一份清單加一筆再問，直到有結論、加了 MORE 次或用完預算。
// 主體：先放 1 個，沒有查完而且別的主體有關係時放 2 個，再放 3 個。
// 時間：一格照 setTick；成立時另外用細一倍的再問一次，兩種都成立才算。
// 有給的照給的，可是一格比照文字算的粗時不能說成立（truthIn），剛好或細不到一倍時照樣要再問細一倍的。
const ROWS = 2, MORE = 5
// 碰不到的門檻全部在前提裡時，原因寫出來
function ofPre(names) { const s = uniq(names); return s.length && s.every(n => ['when', 'after', 'until'].includes(n)) ? `（${s.join('、')} 的比較）` : '' }
function decide(batch, claimKey, options, range, shape) {
  const { look, ask } = asker(batch, claimKey, options, shape), claim = claimOf(batch, claimKey), open = r => r.verdict === 'unfinished' && r.complete
  const lists = batch.filter(x => x.kind === 'noun' && x.data.type.type === 'list').map(x => x.data), quick = r => ({ ...r, runs: undefined, maxStates: range.maxStates ?? 20000 })
  // 後面放得更多的那幾次用完預算時，前面問到的還算數，只是沒有查完
  const tryMore = (r, f) => { try { return f() } catch (e) { if (!(e instanceof Exhausted)) throw e; dropGraphs(); return { ...r, verdict: 'unfinished', verdictIfGiven: 'unfinished', complete: false, reason: r.verdict === 'unfinished' ? `${r.reason}；放得更多時用完預算（${e.message}）` : `細一倍的格子沒有查完：用完預算（${e.message}）` } } }
  let used = range
  // 一種主體個數之下：清單要幾筆
  const bySize = rg => {
    let r = ask(rg); used = rg
    if (rg.size !== undefined || !lists.length || !open(r)) return r
    const all = f => Object.fromEntries(lists.map(n => [n.key, f(shape, rg, n)]))
    // 範圍裡走不到：reachability 從每份最少的筆數開始，一次只加其中一份。recoverability 只從原本的筆數往上加（D586 (1)）：筆數少的時候看不到的回不去，筆數多的時候可能已經看到
    if (['reachability', 'recoverability'].includes(claim.kind) && (r.overLists ?? []).some(k => lists.some(n => n.key === k))) {
      const back = claim.kind === 'recoverability', seen = new Set(), todo = back ? r.overLists.filter(k => lists.some(n => n.key === k)).map(k => { const z = all(firstRows); return { ...z, [k]: z[k] + 1 } }) : [all(leastRows)]
      for (let i = 0; i < 4 * MORE && todo.length; i++) {
        const size = todo.shift(), a = tryMore(r, () => ask(quick({ ...rg, size })))
        if (a.verdict === 'holds' || a.verdict === 'fails') { used = { ...rg, size }; return a }
        if (!open(a)) { if (back) return { ...r, complete: false }; break }
        for (const k of a.overLists.filter(k => k in size)) { const z = { ...size, [k]: size[k] + 1 }, id = JSON.stringify(z); if (!seen.has(id)) { seen.add(id); todo.push(z) } }
      }
      return r
    }
    let size = all(firstRows), last = r // 保證的事會超出，或還差幾筆就碰得到門檻、用得完 fresh 的值
    for (let i = 0; i < MORE && last.more?.length; i++) {
      size = { ...size, [last.more[i % last.more.length]]: size[last.more[i % last.more.length]] + 1 }
      last = tryMore(r, () => ask(quick({ ...rg, size })))
      if (last.verdict !== 'unfinished') { used = { ...rg, size }; return last }
      if (!last.complete) break
    }
    return r
  }
  let r = bySize({ ...range, subjects: range.subjects ?? 1 })
  if (range.subjects === undefined) for (const n of [2, 3]) {
    // 存著 ref 的那種主體個數有限又不多（3 個以內）時，也往上加到全部放進來（D573 (2)）
    if (!open(r) || !(shape.crowdLeft(claim, n - 1).length || r.strays?.some(k => shape.kindSize(k) >= n && shape.kindSize(k) <= 3))) break
    const before = used, a = tryMore(r, () => bySize(quick({ ...range, subjects: n })))
    if (a.verdict !== 'unfinished' || !a.complete) { if (a.verdict === 'unfinished') { used = before; r = a.reason.startsWith(r.reason) ? a : { ...r, complete: false, reason: `${r.reason}；放 ${n} 個時用完預算` }; break } r = a; break }
    r = a
  }
  // 說成立、「每一種主體最多幾個」還是限定、還沒放到 3 個：再多放一個找一次反例（D585 (1)）。仍然成立或用完預算照原本的
  if (r.verdict === 'holds' && claim.kind !== 'reachability' && range.subjects === undefined && r.limits.includes('subjects') && r.chosen.subjects < 3) {
    const before = used, a = tryMore(r, () => bySize(quick({ ...used, subjects: r.chosen.subjects + 1 })))
    used = before
    if (a.verdict === 'holds') r = { ...r, states: r.states + a.states, limits: uniq([...r.limits, ...a.limits]) }
    else if (a.verdict === 'fails' || a.complete) r = a
  }
  // 細一倍的格子
  if (r.verdict === 'holds' && claim.kind !== 'reachability' && r.clocked && r.grid !== null && (range.tickSeconds ?? r.grid) > r.grid / 2 * (1 + 1e-9)) {
    const finer = range.tickSeconds === undefined ? { ...used, fine: true } : { ...used, tickSeconds: range.tickSeconds / 2 }, a = tryMore(r, () => look({ ...finer, runs: undefined }))
    if (a.verdict === 'holds') r = { ...r, states: r.states + a.states, limits: uniq([...r.limits, ...a.limits]), tickSeconds: [r.tickSeconds, a.tickSeconds] }
    else r = a.verdict === 'fails' || a.reason.startsWith('細一倍的格子') ? a : { ...a, reason: `細一倍的格子（${a.tickSeconds} 秒）沒有查完：${a.reason}` }
  }
  if (r.cex && r.tickSeconds !== undefined && r.tickSeconds !== range.tickSeconds) r = { ...r, cex: { ...r.cex, tickSeconds: r.tickSeconds } }
  if (r.cex && range.scoped) r = { ...r, cex: { ...r.cex, only: range.only } }
  if (range.scoped && r.chosen) r = { ...r, chosen: { ...r.chosen, only: range.only } }
  return r
}

// 問一個範圍：look 是照 D584、D585 (3) 放大重走之後的結論；ask 另外看操作條件要的筆數（oneMore）
function asker(batch, claimKey, options, shape) {
  const go = r => truthIn(batch, claimKey, options, r, shape), kind = claimOf(batch, claimKey).kind
  const attempt = f => { try { return f() } catch (e) { if (!(e instanceof Exhausted)) throw e; dropGraphs(); return null } }
  const few = (r, n) => ({ ...r, runs: undefined, maxStates: Math.min(r.maxStates ?? n, n) })
  // 型別有上下限的整數（D584 (2)）：離要看的很遠時先照沒有寫的看；真的擋下來過，才走到型別的上下限，走不完就照先前的，不能說成立
  const full = rg => {
    const r = go({ ...rg, typed: 'cap' })
    return r.typedHit?.length && r.verdictIfGiven !== 'fails' && !(kind === 'reachability' && r.verdictIfGiven === 'holds') ? [attempt(() => go(few(rg, 20000)))].filter(z => z?.complete)[0] ?? r : r
  }
  // 把一組限定再放大一次操作最多會加的量，而且放得下那一步做完的樣子；看不出要多少是 null
  const enlarge = (rg, r, b) => {
    if (!b.need) return null
    const { size, subjects } = r.chosen, out = { ...rg, typed: r.typed, max: { ...rg.max }, min: { ...rg.min }, size: typeof size === 'object' ? { ...size } : size, subjects }
    for (const x of b.by) {
      const v = b.need[x]
      if (x.startsWith('主體 ')) out.subjects = subjects + 1
      else if (has(r.adds, x)) out.size[x] = Math.max(size[x] + r.adds[x], ...(v ?? [0]))
      else {
        if (!v?.length) return null
        const [up, down] = (r.steps.get(x) ?? [0, 0]).map(d => Number.isFinite(d) ? d : 0), hi = r.chosen.max?.[x], lo = r.chosen.min?.[x]
        if (hi !== undefined && v.some(n => n > hi)) out.max[x] = Math.max(hi + up, ...v); else if (hi !== undefined) out.max[x] = hi
        if (lo !== undefined && v.some(n => n < lo)) out.min[x] = Math.min(lo - down, ...v); else if (lo !== undefined) out.min[x] = lo
      }
    }
    return out
  }
  const say = b => b.by.map(x => x.replace(/^主體 /, '') + (x.startsWith('主體 ') ? ' 的個數' : '')).join('、')
  const look = rg => {
    const r = full(rg)
    if (r.verdict !== 'holds' || kind === 'reachability') return r
    let left = null
    const rows = new Set() // 沒有解決的那幾組裡的清單：還差幾筆就碰得到門檻時，再加一筆試（§5.1「筆數怎麼選」）
    for (const b of r.bars) {
      const was = left; left = null
      const more = enlarge(rg, r, b), a = more && attempt(() => go(few(more, 20000)))
      if (a?.verdictIfGiven === 'fails') return a
      if (b.broken) left ??= `碰不到門檻：${say(b)} 擋下來的一步做完，主張就不成立或不知道`
      else if (!a || !a.complete || a.unsure) left ??= `碰不到門檻：有一步被 ${say(b)} 擋下來，做完會讓比較翻面，放大一次重走${more ? '沒有查完' : '也不知道要放多大'}`
      else if (a.bars.some(x => x.broken)) left ??= `碰不到門檻：${say(b)} 放大一次之後，被擋下來的一步做完，主張就不成立或不知道`
      else if (a.lone.some(z => b.ids.has(z.id) && z.by.some(x => b.by.includes(x)))) left ??= `碰不到門檻：${say(b)} 放大一次之後，還有操作讓比較翻面，卻只在被擋的一步看得到`
      if (left && !b.broken) left += ofPre([...b.ids].map(x => x.split(' ')[0]))
      if (left) for (const x of b.by) if (has(r.adds, x)) rows.add(x)
      left = was ?? left
    }
    if (left) return { ...r, verdict: 'unfinished', verdictIfGiven: 'unfinished', reason: left, more: uniq([...r.more, ...rows]) }
    // recoverability 沒有「做完當下就不成立」可看：有一步被擋下來時放大一次，只有找到確定的反例才改（D585 (3)）。被兩組以上的限定擋住時不重走；最多多走 5,000 個狀態（D586 (4)）
    // 完全包含在另一組裡的併成大的那一組（D587 (4)）
    const big = r.halts.filter(b => !r.halts.some(x => x !== b && x.by.length > b.by.length && b.by.every(y => x.by.includes(y))))
    if (big.length === 1 && r.halts.every(b => b.need)) {
      const need = {}
      for (const b of r.halts) for (const [n, v] of Object.entries(b.need)) need[n] = [Math.min(v[0], need[n]?.[0] ?? v[0]), Math.max(v[1], need[n]?.[1] ?? v[1])]
      const more = enlarge(rg, r, { by: big[0].by, need }), a = more && attempt(() => go(few(more, 5000)))
      if (a?.verdictIfGiven === 'fails') return a
    }
    return r
  }
  return { look, ask: rg => oneMore(batch, rg, look(rg), look) }
}
// 說成立，可是和主張有關的條件要的筆數（「紀錄滿 3 筆時」）還放不下：那幾份清單各多放一筆再問一次（§5.1「筆數怎麼選」）。
// 找得到反例就回反例；不然結論照舊（§5.1：操作條件裡的門檻不改結論），unmet 寫從來沒做成的操作碰不到哪個門檻
function oneMore(batch, range, r, look) {
  if (r.verdict !== 'holds' || !r.grow?.size || r.cex) return r
  const z = range.size ?? ROWS, low = typeof z === 'number' ? z : Math.min(...Object.values(z)), lists = batch.filter(x => x.kind === 'noun' && x.data.type.type === 'list').map(x => x.data.key)
  const size = Object.fromEntries(lists.map(k => [k, (r.grow.get(k) ?? ((typeof z === 'number' ? z : z[k]) ?? low) - 1) + 1]))
  try {
    const more = look({ ...range, size, runs: undefined })
    return more.verdict === 'fails' || more.verdict === 'holds' ? more : r
  } catch (e) { if (!(e instanceof Exhausted)) throw e; return r }
}
function truthIn(batch, claimKey, options, range, shape, all = new Set()) { // all：for 是這幾種值時，不會存在的主體也照舊問（一組都不可能時，D570 (8)）
  const claim = claimOf(batch, claimKey)
  const none = { vacuous: false, complete: true, states: 0, limits: [], guessedStart: false }
  const problems = shape.problems()
  if (problems.length) return { verdict: 'invalid', verdictIfGiven: 'invalid', problems, reason: `規格不合法：${problems.map(p => p.lifecycle ? `${p.lifecycle} ${p.reason}` : `${p.operation}${p.outcome === null ? '' : `.${p.outcome}`} ${p.problem}`).join('、')}`, ...none }
  const huge = [...shape.lcs.values()].find(l => l.huge)
  if (huge) return { verdict: 'unfinished', verdictIfGiven: 'unfinished', reason: `${huge.key} ${huge.huge}`, ...none, complete: false }
  const missing = shape.undeclared(claim)
  if (missing.length) return { verdict: 'undeclared', verdictIfGiven: 'undeclared', missing, reason: `沒有寫屬於誰：${missing.join('、')}`, ...none }
  const counted = shape.countedTexts(claim), assumes = counted.huge.length ? { assumes: counted.huge } : {}
  if (counted.odd.length) return { verdict: 'unfinished', verdictIfGiven: 'unfinished', reason: `算不出有幾個值：${counted.odd.join('、')}`, ...none }
  const unable = shape.unable(claim)
  if (unable) return { verdict: 'unfinished', verdictIfGiven: 'unfinished', reason: unable, ...none }
  const about = shape.about(claim)
  // 用名詞指出來的主體，每一個各問一次：和 for 一樣，那個名詞的每一個值各問一次
  const forNouns = uniq([...(claim.for ?? []), ...about.filter(k => k[0] === 'N').map(k => k.slice(2))])
  const m0 = graphFor(batch, options, range, claimKey, forNouns, [], {}, shape).m
  const { combos, limited: forLimited } = forCombos(m0, forNouns)
  let states = 0, complete = true, touched = false, unfinished = null, witness = null
  const witnesses = [], limits = new Set(), overLists = new Set(), unseen = new Map(), judged = new Set()
  if (forLimited) limits.add('numbers')
  if (m0.mixedIds || shape.hiddenIds(claim)) limits.add('ids')
  const own = { more: [], clocked: m0.clocked, grid: m0.grid, ...(m0.timed ? { tickSeconds: m0.cfg.tick } : {}), chosen: { size: m0.cfg.size, subjects: range.subjects ?? 1, ...(Object.keys(m0.cap.max).length ? { max: m0.cap.max } : {}), ...(Object.keys(m0.cap.min).length ? { min: m0.cap.min } : {}) } }
  // 不由操作建立的主體，一開始就全部都在（§1.2）：圖裡放 subjects 個，沒放進來的看 farKind
  const counts = Object.fromEntries([...m0.kinds.values()].filter(q => !q.made).map(q => [q.id, range.subjects ?? 1]))
  const thr = new Map() // 門檻：每一組 for 各自看，有一個時刻碰到就算
  const tried = claim.kind === 'reachability' ? null : new Tried(m0, claim) // §5.1、D566
  const strays = new Set() // 存著 ref、沒有全部放進來的主體
  const spans = new Map() // 操作條件裡比的清單、整數走到過多少
  const tight = new Set(), grow = new Map() // 給得太小的上限；操作條件要的筆數放不下的清單 → 這次放幾筆
  // bars：擋住、放大重走才知道的那幾組限定（D584 (1)）；halts：recoverability 每一組擋下過步驟的限定（D585 (3)）；idle：有一組 for 的前提一次都沒有確定成立時，擋下過操作的限定（D586 (3)）
  const bars = new Map(), halts = new Map(), idle = new Set(), lone = [], typedHit = new Set(), adds = {}, steps = new Map()
  const bar = (at, { by, need, id }, broken = false) => {
    const k = [...by].sort().join('、')
    if (!at.has(k)) at.set(k, { by: [...by], need: {}, ids: new Set(), broken: false })
    const b = at.get(k); b.broken ||= broken; if (id !== undefined) b.ids.add(id)
    if (need === null) b.need = null; else if (b.need) for (const [n, v] of Object.entries(need)) b.need[n] = [Math.min(v, b.need[n]?.[0] ?? v), Math.max(v, b.need[n]?.[1] ?? v)]
  }
  const unborn = [], forKey = f => JSON.stringify((claim.for ?? []).filter(n => about.includes(`N:${n}`)).map(n => f[n])), alive = new Set() // 不會存在的那幾組（D592）；for 自己就是主體時，每一個值都要問（D585 (7)）
  const dry = new Set() // 照數字處理的 fresh，試的值用完了（D587 (5)）
  let short1 = false // 和文字比、或 fresh 要避開的值有限，卻多到試不完（D587 (1)）
  const did = new Set(), held = new Map(), nameOf = b => b.operation ?? `${b.lifecycle} ${b.event}` // 做成過的操作（和發生過的環境事件）；被擋下來過的操作 → 擋下它的
  const spent = (why, f) => { complete = false; unfinished ??= { reason: `用完預算（${why}）`, f } }
  scan: for (const [fi, f] of combos.entries()) {
    if (performance.now() > BUD.hard) { spent('時間用完', f); break scan }
    // 「以前挑過的」只有 for 的名字分得出來，要記；其他名字消失之後再挑到，換個名字就是新的
    const tracked = uniq(Object.entries(f).filter(([k, v]) => typeof v === 'string' && m0.freshGroups.has(m0.groupN(k)) && !m0.fixedName(v)).map(x => x[1])).sort()
    const world = few => graphFor(batch, options, range, claimKey, forNouns, tracked, { counts: few ?? counts, ids: Object.fromEntries(about.filter(k => k[0] === 'N').map(k => [k, f[k.slice(2)]])) }, shape)
    const slot = world(null)
    const { m } = slot
    BUD.bytes = cache.bytes // 判斷用掉的已經放掉了，只算留著的圖
    if (!slot.g) {
      phase('graph')
      const max = range.maxStates ?? 100000, st = m.starts(max)
      slot.g = !st.length && !m.startsCut ? { bad: '沒有合法的起點' } : new Graph(m, max, st)
      phase('judge')
      cache.bytes = BUD.bytes
    }
    const { g } = slot
    if (g.bad) return { verdict: 'unfinished', verdictIfGiven: 'unfinished', reason: g.bad, ...none }
    if (!slot.seen || slot.seen !== thr) {
      slot.seen = thr; states += g.nodes.length
      for (const n of g.nodes) for (const x of n.full) overLists.add(x)
      // 保證的事超出範圍之後的走法沒有看：成立時要寫出來（§5.1）。不相關的操作的保證不放（§6）
      for (const n of g.nodes) m.must.forEach((u, i) => { if (m.rel.ops.has(u.op) && (n.cut || (n.edges && m.things(n.data)[i].beyond))) for (const x of m.things(n.data)[i].past) { if (!unseen.has(u.op)) unseen.set(u.op, new Set()); unseen.get(u.op).add(x) } })
      if ([...overLists].some(x => m.nounType(x)?.type === 'list')) limits.add('size')
      if ([...overLists].some(x => m.nounType(x)?.type === 'integer')) limits.add('max')
      for (const n of g.nodes) if (n.cut && !n.data.top) for (const c of m.calls(n.data)) for (const x of c.dry ?? []) dry.add(x)
      if ((m.meets.short || (m.meets.wide && (claim.kind !== 'reachability' || claim.for?.length))) && !m.cfg.replay) short1 = true
      for (const k of m.notAll ?? []) strays.add(k)
      if (m.crowdMore(g.nodes).length) limits.add('subjects')
      for (const x of m.typed) if (m.pastBy.has(x)) typedHit.add(x.slice(0, -1))
      for (const l of m.stored) if (m.nounType(l).type === 'list') adds[l] = m.maxAdd(l)
      for (const [n, d] of m.steps) { const s = steps.get(n) ?? [0, 0]; steps.set(n, [Math.max(s[0], d[0]), Math.max(s[1], d[1])]) }
      if (m.stepLimited || m.startLimited) limits.add('numbers/start')
      if (m.guessed) limits.add('guessed')
      if (claim.kind !== 'reachability') for (const x of m.tight()) tight.add(x)
      for (const [l, z] of m.rows) if (overLists.has(l) && z > m.sizeOf(l)) grow.set(l, m.sizeOf(l))
      for (const n of g.nodes) if (n.edges && !n.mid && !n.data.top) {
        for (const c of m.calls(n.data)) if (!did.has(c.op) && c.ends.some(e => m.opm.get(c.op).successes.length ? m.opm.get(c.op).out.get(e.outcome)?.kind === 'success' : e.outcome !== null)) did.add(c.op)
        for (const e of n.edges) if (e.step?.kind === 'event') did.add(`${e.step.lifecycleId} ${e.step.event}`)
        if (n.cut) for (const s of m.stoppedAt(n.data)) { if (!held.has(s.op)) held.set(s.op, new Set()); for (const x of s.by) held.get(s.op).add(x) }
      }
      for (const { n } of new Map(m.points.map(p => [p.n, p])).values()) spans.set(n, m.span(n, g.nodes.map(x => x.data), spans.get(n)))
      if (m.timed) limits.add('time')
    }
    if (g.nodes.length < 300) range.runs?.push({ m, g, f }) // 只給 fuzz 用
    let r, cex
    const judge = new Judge(g, claim, f)
    try {
      r = judge.run()
      if (r.edges) cex = toCex(m, f, r)
    } catch (e) {
      if (!(e instanceof Exhausted)) throw e
      judged.add(fi); spent(e.message, f); continue
    }
    if (r.skipped) { try { tried?.take(g, f, null) } catch (e) { if (!(e instanceof Exhausted)) throw e; spent(e.message, f) } if (!g.startsDone) spent(g.why ?? '起點太多', f); continue }
    if (!all.has(forKey(f))) try {
      const gone = judge.unborn()
      if (gone === 'yes') { unborn.push(f); if (Object.entries(judge.ids).some(([k, id]) => m.shunned?.has(`${k} ${id}`))) limits.add('ids'); continue } // 整數的名字因為 fresh 要避開才沒有的，靠編號不會重複；只被條件或限制擋掉的不靠
      if (gone === 'unsure' && claim.kind === 'reachability' && r.verdict === 'fails') r = { verdict: 'unfinished', reason: '沒有建立過這一個，可是看不出是不是永遠建立不了', touched: true }
    } catch (e) { if (!(e instanceof Exhausted)) throw e; judged.add(fi); spent(e.message, f); continue }
    judged.add(fi); alive.add(forKey(f))
    if (tried && r.verdict === 'holds') try { tried.take(g, f, judge) } catch (e) { if (!(e instanceof Exhausted)) throw e; spent(e.message, f) }
    if (r.touched) touched = true
    if (r.budget || (r.verdict === 'unfinished' && !g.complete)) complete = false
    const common = { ...own, vacuous: false, complete, states, limits: [...limits], overLists: [...overLists], guessedStart: m.guessed }
    if (r.verdict === 'fails') return guess({ verdict: 'fails', reason: r.reason, ...common, complete: g.complete, cex })
    if (r.verdict === 'unfinished') unfinished ??= { reason: g.why && r.budget ? `${r.reason}（${g.why}）` : r.reason, f }
    else if (cex) { witness ??= cex; witnesses.push(cex) }
    for (const e of r.broken ?? []) bar(bars, e, true)
    for (const e of r.halts ?? []) bar(halts, e)
    for (const x of r.idle ?? []) idle.add(x)
    for (const t of r.thr ?? []) {
      for (const b of t.bars ?? []) bar(bars, b)
      lone.push(...t.lone ?? [])
      const k = `${fi} ${t.id}`, old = thr.get(k)
      if (!old) thr.set(k, { ...t, f }); else { old.met ||= t.met; old.stopped ||= t.stopped; old.why = t.why }
    }
    // §5.1「少放一個主體時就剛好相等過」：用編號認的主體一開始就全部放進來，看不出少放一個時走不走得到，另外少放一個查一次。只看相等過沒有，不看結論
    const mine = [...thr].filter(([k, t]) => k.startsWith(`${fi} 主體`) && t.stopped && !t.met)
    if (mine.length && (range.subjects ?? 1) > 1 && Object.keys(counts).some(k => k[0] === 'L')) try {
      const less = world(Object.fromEntries(Object.entries(counts).map(([k, n]) => [k, k[0] === 'L' ? n - 1 : n])))
      if (!less.g) { const max = range.maxStates ?? 100000; less.g = new Graph(less.m, max, less.m.starts(max)); cache.bytes = BUD.bytes }
      const met = new Judge(less.g, claim, f).run().thr ?? []
      for (const [k, t] of mine) if (met.some(x => `${fi} ${x.id}` === k && x.met)) t.met = true
    } catch (e) { if (!(e instanceof Exhausted)) throw e; spent(e.message, f) }
  }
  const lost = unborn.map(forKey).filter(k => !alive.has(k))
  if (lost.length) return truthIn(batch, claimKey, options, range, shape, new Set([...all, ...lost]))
  if (unborn.length) own.unborn = unborn.map(f => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, decInt(v) ?? v])))
  const short = [...thr.values()].find(t => t.stopped && !t.met), low = tight.size ? `上限給得太小：${[...tight].join('、')}（17 章 §5.1）` : null
  const unsure = unfinished !== null // 沒有查完不是因為碰不到門檻
  if (!unfinished && dry.size && claim.kind !== 'reachability') unfinished = { reason: `${[...dry].join('、')} 試的值用完了，還有沒試到的新值（fresh_not_exhausted）`, f: {} }
  if (!unfinished && short1) unfinished = { reason: '值有限的參數、編號或欄位多到試不完，不知道拿來比的文字會不會剛好和它相同', f: {} }
  if (!unfinished && idle.size) unfinished = { reason: `碰不到門檻：when、after 一次都沒有確定成立，而 ${[...idle].join('、')} 擋下過操作`, f: {} }
  if (!unfinished && typedHit.size && claim.kind !== 'reachability') unfinished = { reason: `碰不到門檻：${[...typedHit].join('、')} 還沒走到型別的上限或下限就被擋下來`, f: {} }
  if (!unfinished && (short || low)) unfinished = { reason: [short?.why, low].filter(Boolean).join('；'), f: short?.f ?? {} }
  if (!unfinished && claim.kind !== 'reachability' && range.tickSeconds !== undefined && m0.clocked && m0.grid !== null && range.tickSeconds > m0.grid * (1 + 1e-9)) unfinished = { reason: `時間一格給得太長：${range.tickSeconds} 秒，照 17 章 §5.2 最多 ${m0.grid} 秒`, f: {} }
  if (range.whole && claim.kind !== 'reachability') { const near = shape.cone(claim).nouns, far = [...overLists].filter(x => m0.nounType(x) && !near.has(x)); if (!unfinished && far.length) unfinished = { reason: `和主張無關的 ${far.join('、')} 放不下，擋住了別的操作；不要整份都放（17 章 §6）`, f: {} } }
  if (tried && !unfinished && judged.size) { const why = tried.gap(); if (why) unfinished = { reason: `碰不到門檻：${why}`, f: {} } }
  own.more = uniq([...[...thr.values()].filter(t => t.stopped && !t.met).flatMap(t => t.rows ?? []), ...[...unseen.values()].flatMap(s => [...s]), ...idle]).filter(k => m0.nounType(k)?.type === 'list')
  // 存著 ref 的主體沒有全部放進來，移除一筆之後看不出別的指不指得到（D573 (2)）：不由這一層改結論，只寫出來
  if (strays.size) {
    own.strays = [...strays]
    if (unfinished || claim.kind === 'reachability' && !witness) { limits.add('subjects'); if (unfinished) unfinished = { ...unfinished, reason: `${unfinished.reason}；${[...strays].join('、')} 沒有全部放進來，清單少一筆時看不出別的主體存的 ref 還在不在` } }
  }
  // 有步驟被限定擋下來過，或別的主體有關係而只放了幾個：從來沒做成的操作，和它的條件碰不到的門檻，一個門檻一項。不改結論
  const missed = new Map(), few = overLists.size > 0 || limits.has('subjects')
  const never = few ? [...m0.opm.keys()].filter(k => m0.rel.ops.has(k) && !did.has(k)) : []
  if (few) for (const { n, lo, hi, by } of m0.points) if (by && !did.has(nameOf(by))) {
    const [a, b] = spans.get(n) ?? [], isList = m0.nounType(n).type === 'list', need = lo > b ? lo : hi < a ? hi : null, size = m0.sizeOf(n)
    const x = isList && overLists.has(n) && lo + m0.maxAdd(n) > size ? { list: n, size, need: lo + m0.maxAdd(n) } : need === null ? null : { [isList ? 'list' : 'noun']: n, seen: b === -Infinity ? null : lo > b ? b : a, need }
    if (x) missed.set(JSON.stringify([by, x]), { ...by, ...x })
  }
  Object.assign(own, { bars: [...bars.values()], halts: [...halts.values()], lone, adds, steps, unsure, typed: range.typed, typedHit: [...typedHit] })
  const extra = { ...own, grow, ...(missed.size ? { unmet: [...missed.values()] } : {}), ...(held.size ? { held: [...held].map(([operation, s]) => ({ operation, by: [...s] })) } : {}), ...(never.length ? { never } : {}), states, limits: [...limits], overLists: [...overLists], guessedStart: limits.has('guessed') }
  if (unfinished) return guess({ verdict: 'unfinished', reason: Object.keys(unfinished.f).length ? `${unfinished.reason}（for ${JSON.stringify(Object.fromEntries(Object.entries(unfinished.f).map(([k, v]) => [k, decInt(v) ?? v])))}）` : unfinished.reason, vacuous: false, complete, ...extra })
  if (!judged.size) return guess({ verdict: 'unfinished', reason: '沒有任何起點符合 assume', vacuous: false, complete, ...extra })
  const out = { verdict: 'holds', reason: '範圍全部看完，沒有反例', vacuous: !touched, complete, ...extra, unseen: [...unseen].map(([operationId, over]) => ({ operationId, over: [...over] })) }
  if (claim.kind === 'reachability' && witness) { out.reason = '每一組 for 都走得到'; out.cex = witness; out.witnesses = witnesses }
  return guess(out)

  // 起點是猜的，就沒有確定走得到的狀態（§1.2、§1.5、§5.3）：沒有確定的反例，也沒有確定的「走得到」。
  // verdictIfGiven 是不管起點是不是猜的的結論（試過的起點當成作者寫的）。
  function guess(a) {
    const sure = a.verdict === 'fails' || (a.verdict === 'holds' && claim.kind === 'reachability')
    const res = { ...a, ...assumes, verdictIfGiven: a.verdict }
    if (a.guessedStart && sure) { res.verdict = 'unfinished'; res.reason = `起點是猜的，不算確定走得到（${a.reason}）` }
    return res
  }
}

// ───────────────────────────── replay ─────────────────────────────

// 時間和記憶體也有上限（maxMs 預設 20 秒）：用完時 ok: false、budget: true，不是說反例不對
export function replay(batch, claimKey, options, cex, opts = {}) {
  const outer = BUD
  BUD = { ...newBudget({ maxMs: 20000, ...opts }), hard: performance.now() + (opts.maxMs ?? 20000) }; phase('judge')
  const odd = oddSpec(batch)
  if (odd) { BUD = outer; return { ok: false, why: odd } }
  try { return replayIn(readable(batch), claimKey, options, cex, opts) } catch (e) {
    if (e instanceof Exhausted) return { ok: false, budget: true, why: `用完預算（${e.message}）` }
    throw e
  } finally { BUD = outer }
}
function replayIn(batch, claimKey, options, cex, { tickSeconds, only } = {}) {
  tickSeconds = cex.tickSeconds ?? tickSeconds // 驗算自己決定一格多長時寫在反例裡
  only = only === 'all' ? undefined : only ?? cex.only // 沒有給 only 時只放有關的，反例寫著放了哪些
  const no = why => ({ ok: false, why })
  try {
    const steps = cex.steps ?? [], loop = cex.loop
    const forIn = cex.start?.for ?? {}, now0 = cex.start?.now ?? 0
    const claim = claimOf(batch, claimKey)
    if (!claim) return no(`沒有這條主張：${claimKey}`)
    const shape = new Shape(batch), wrong = shape.problems()
    if (wrong.length) return no(`建立主體的寫法不對：${wrong.map(p => `${p.operation}${p.outcome === null ? '' : `.${p.outcome}`} ${p.problem}`).join('、')}`)
    const unable = shape.unable(claim)
    if (unable) return no(unable)
    const m = new Model(batch, options, { size: Infinity, tick: tickSeconds, replay: true, only, claim })
    const unk = v => isUnk(v) ? UNK : v === undefined ? null : v
    // 名詞的寫法：x 是整個系統的或第 1 個主體的，x#2 是第 2 個的，x#=<值> 是用名詞指出來的那一個的
    const split = k => { const i = k.indexOf('#'); return i < 0 ? [k, null] : [k.slice(0, i), k.slice(i + 1)] }
    const start0 = Object.fromEntries(Object.entries(cex.start?.nouns ?? {}).filter(([k]) => { const [n] = split(k); return !(only && m.nouns.has(n) && !m.storedSet.has(n) && n !== m.inc) }))
    const about = m.about(claim)
    // 用名詞指出來的主體：反例裡出現過的那些值，一開始就都在
    const known = new Map([...m.kinds.values()].filter(q => q.type === 'N' && !q.made).map(q => [q.id, new Set()]))
    const know = (kid, v) => { if (v !== undefined && v !== null) known.get(kid)?.add(m.enc(m.groupN(kid.slice(2)), v)) }
    for (const k of Object.keys(start0)) { const [n, id] = split(k), kid = m.nounKind.get(n); if (id?.startsWith('=') && known.has(kid)) { const t = m.base(m.nounType(kid.slice(2))).type; know(kid, t === 'integer' ? Number(id.slice(1)) : t === 'boolean' ? id === '=true' : id.slice(1)) } }
    for (const kid of known.keys()) {
      const n = kid.slice(2)
      know(kid, forIn[n])
      for (const s of [...steps, ...(loop ?? [])]) {
        if (s.kind === 'call' && m.opm.get(s.operation)?.idBy[kid]) know(kid, m.opm.get(s.operation).idBy[kid].param ? s.params?.[n] : s.choices?.[n])
        know(kid, s.who?.[n])
        if (s.subject !== undefined && (s.kind === 'event' ? m.kindOfLc(s.lifecycleId) : m.nounKind.get(s.noun)) === kid) know(kid, s.subject)
      }
    }
    // 用名詞指出來的主體，反例裡一共出現過幾個（由操作建立的也算）
    m.cfg.seen = new Map([...m.kinds.values()].filter(q => q.type === 'N').map(q => [q.id, new Set([...(known.get(q.id) ?? [])].map(String))]))
    for (const [kid, s] of m.cfg.seen) for (const x of [...steps, ...(loop ?? [])]) for (const v of [x.kind === 'call' && m.opm.get(x.operation)?.touch.includes(kid) ? x.params?.[kid.slice(2)] ?? x.choices?.[kid.slice(2)] : null, x.who?.[kid.slice(2)], x.subject !== undefined && (x.kind === 'event' ? m.kindOfLc(x.lifecycleId) : m.nounKind.get(x.noun)) === kid ? x.subject : null]) if (v !== null && v !== undefined) s.add(String(m.enc(m.groupN(kid.slice(2)), v)))
    // 反例裡出現的名字和數，拿來當「做不做得到」的候選
    const strs = new Set(), ints = new Set()
    const grab = x => { if (typeof x === 'string') strs.add(x); else if (typeof x === 'number') ints.add(x); else if (x && typeof x === 'object') Object.values(x).forEach(grab) }
    const grabAll = o => { for (const [k, v] of Object.entries(o ?? {})) if (m.nouns.has(k)) grab(m.conv(k, v, (t, x, g) => t.type === 'instant' || t.type === 'duration' ? null : m.enc(g, x))) }
    for (const s of [...steps, ...(loop ?? [])]) { grabAll(s.params); grabAll(s.choices); if (s.kind === 'change') grabAll({ [s.noun]: s.value }) }
    for (const [k, v] of Object.entries(start0)) grabAll({ [split(k)[0]]: v })
    grabAll(forIn)
    for (const vs of known.values()) for (const v of vs) grab(v)
    m.cfg.replayNames = [...strs]; m.cfg.replayInts = [...ints]
    m.cfg.tracked = Object.entries(forIn).filter(([k]) => m.nameN(k) && m.freshGroups.has(m.groupN(k))).map(([k, v]) => m.enc(m.groupN(k), v)).filter(v => typeof v === 'string')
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
    const data = m.intern({ vals, lc: Object.fromEntries(m.sysLcs.map(k => [k, m.lcs.get(k).initial])), subs, picked: m.firstPicked(vals, subs), dates, top: false })
    const evalAt = (name, node, act) => {
      const x = claim[name]
      if (!x) return UNK
      const who = m.claimed(node.data, ids)
      if (who === null) return name === 'assert' && claim.kind !== 'reachability' // 還沒建立，不判斷
      const v = m.fn(x)(m.ctx(node.data, null, act, f, who ?? {}, ids))
      return v === true || v === false ? v : UNK
    }
    let node = m.arrive(data, null, null), now = 0
    // 主張說的主體還沒建立時，它的 fixed 是反例寫的那個值（建立的那一步會照它挑）；沒有寫時，有一種值符合就可以
    if (claim.assume) {
      const some = [...m.assumeWho(data, ids, (n, k, id) => { const x = nameAt(n, k, id); return has(given, x) ? [unk(given[x])] : m.cands(n, data).values })]
      if (!some.some(who => m.fn(claim.assume)(m.ctx(data, null, null, f, who, ids)) === true)) return no('起點不符合 assume')
    }

    const pickedEver = new Set(), everNames = new Set([...m.namesIn(data), ...strs, ...m.litNames])
    const newName = v => { const s = m.moreNames(m.groupOf(v), everNames, 'r', v).next().value; everNames.add(s); return s }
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
        if (!Number.isInteger(s.ticks) || s.ticks < 0) bad('ticks 要是 0 以上的整數')
        if (s.ticks === 0) return { node, from: d, act: null }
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
        if (op.mades.has(k)) {
          if (k[0] === 'N') { const id = params[key] ?? null; who[k] = id === null && op.params.includes(key) ? m.nobody(k) : (id !== null && !isUnk(id) && m.inst(d, k, id)) || m.fresh(k, id, d.dates); continue } // 參數指的那一個已經有了就是它（§1.2）
          let id = s.who?.[key]
          if (id === undefined) { id = all.findIndex(i => !i) + 1; if (!id) id = all.length + 1 }
          const c = op.out.get(s.outcome)?.creates
          if (c && m.kindOfLc(c) === k && all[id - 1]) bad(`${key} 的第 ${id} 個已經有了`)
          who[k] = m.fresh(k, id, d.dates); continue
        }
        const by = op.idBy[k]?.param
        if (by !== undefined ? params[by] === null : m.mayPickNone(op, k) && has(s.choices ?? {}, key) && s.choices[key] === null) { who[k] = m.nobody(k); continue } // 沒有那一種主體（§1.5）
        const id = by !== undefined ? params[by] : k[0] === 'L' ? s.who?.[key] ?? 1 : pickN(k, s.who?.[key] ?? s.choices?.[key], mu)
        who[k] = all.find(i => i && same(i.id, id))
        if (!who[k] && !d.top) bad(`${op.key} 碰到的 ${key} 不存在：${decInt(id) ?? id}`)
      }
      for (const p of op.params) {
        if (m.check(params[p], m.nouns.get(p).type, m.look(d, who)) !== 'ok') bad(`參數 ${p} 不合型別`)
        if (typeof params[p] === 'string') everNames.add(params[p])
      }
      if (!op.sure) bad(`${op.key} 碰到的是哪一對主體，或有沒有碰到別種主體，規格沒有寫明`)
      // 第 1、2 點之後可能的結果；外部決定的結果，選到的結果可以是成功時才確定做得到
      const S = m.select(d, op, params, who), gs = m.branches(d, op, params, who), lc = m.lcOf(d, who)
      const opts = [...S.map(k => ({ k, def: !S.unk && S.length === 1 && k !== null })), ...op.env.flatMap(e => { const all = m.swap(op, e, lc), sw = [...all]; return sw.map(k => ({ k, env: true, def: sw.length === 1 && !all.unk && k !== null && !S.unk && gs.some(g => g.succAll) })) })]
      const plain = [], taken = [] // 照原來的做完；要建立的主體已經有了，換成 whenExists（§1.4 第 3 點）
      for (const x of opts) {
        if (x.k === null) continue
        const w = m.named(op, x.k), old = w?.by === 'param' ? who[w.kid] : null
        if (old?.nobody) continue // 沒有指出要建立的是哪一個：不知道會變成什麼（§1.5）
        if (x.k === s.outcome && !(old && !old.isNew)) plain.push(x)
        if (!w || op.out.get(x.k).whenExists !== s.outcome) continue
        if (w.by === 'param') { if (!old.isNew) taken.push({ ...x, w, at: old }); continue }
        if (x.k === s.outcome || !(d.subs?.[w.kid] ?? []).length) continue
        const id = pickN(w.kid, s.choices?.[w.n] ?? s.who?.[w.n], mu), at = m.inst(d, w.kid, id)
        const items = at ? m.settle(d, op, x.k, params, who).filter(i => i.at === at) : []
        if (items.length) taken.push({ ...x, w, at, def: x.def && items.some(i => i.def) })
      }
      const way = [...plain, ...taken].sort((a, b) => Number(b.def) - Number(a.def))[0]
      if (!way) bad(`${op.key} 的結果不會是 ${s.outcome}，會是 ${uniq([...gs.flatMap(g => g.sel), ...opts.filter(x => x.env).map(x => x.k)]).join('、')}`)
      if (!way.def) bad(`${op.key} 的結果 ${s.outcome} 不確定做得到`)
      const o = op.out.get(s.outcome), choices = {}, fresh = []
      const cs = o.choices ?? []
      for (const k of Object.keys(s.choices ?? {})) if (!cs.some(c => c.noun === k) && k !== way.w?.n) bad(`${s.outcome} 不挑 ${k}`)
      const paramNames = new Set(Object.values(params).filter(v => typeof v === 'string'))
      if (way.at) { /* 換掉之後，挑的值不留下 */ } else if (!d.top) for (const c of cs) {
        if (!has(s.choices ?? {}, c.noun)) bad(`少了挑的值 ${c.noun}`)
        const t = m.nounType(c.noun), name = m.nameN(c.noun), ban = m.freshBan(d, op, params, c.noun)
        let v = tr(c.noun, s.choices[c.noun])
        if (c.fresh) {
          if (v === null || isUnk(v)) bad(`${c.noun} 要挑一個新的值`)
          if (m.check(v, m.base(t), m.look(d, who)) !== 'ok') bad(`${c.noun} 不合型別`)
          if (name) {
            const raw = m.enc(m.groupN(c.noun), s.choices[c.noun])
            const real = m.trueInt(v) !== null
            if (real && ban.has(v)) bad(`${c.noun} 不是新的值`)
            if (!real && m.base(t).type !== 'integer' && m.near.get(`n:${c.noun}`).has(decInt(raw) ?? raw)) bad(`${c.noun} 挑到規格裡寫出來、跟它有關的名字 ${s.choices[c.noun]}`)
            if (m.base(t).type === 'text' && m.firstIds.names.has(raw)) bad(`${c.noun} 挑到一開始的資料裡就有的名字 ${s.choices[c.noun]}`)
            if (!real && (paramNames.has(v) || fresh.includes(v))) { if (!pickedEver.has(v) && !m.namesIn(d).has(v)) bad(`${c.noun} 挑到這次呼叫用過的名字 ${s.choices[c.noun]}`) }
            if (!real && (ban.has(v) || pickedEver.has(v) || fresh.includes(v))) { v = newName(v); mu.set(raw, v) } // 重複使用：換成沒用過的，之後一致地替換
          } else if (ban.has(v)) bad(`${c.noun} 不是新的值`)
          if (ban.unk) bad(`資料裡有不知道的值，不能確定 ${c.noun} 是新的`)
          if (name || typeof v === 'number') fresh.push(v)
        } else if (m.check(v, t, m.look(d, who)) !== 'ok') bad(`${c.noun} 不合型別`)
        choices[c.noun] = v
      }
      if (!way.at && !d.top && m.clash(cs, cs.map(c => choices[c.noun]))) bad('同一個結果挑的值重複')
      for (const k of op.touch) if (!op.mades.has(k) && op.idBy[k]?.choice && has(choices, k.slice(2)) && !same(choices[k.slice(2)], who[k].id)) bad(`挑的 ${k.slice(2)} 不是碰到的那一個`)
      if (!d.top && m.testChoices(d, op.choicePreds.get(s.outcome) ?? [], params, choices, who) !== true) bad(`挑的值不符合限制`)
      const nw = m.named(op, s.outcome)
      if (!way.at && nw?.by === 'choice' && m.inst(d, nw.kid, choices[nw.n])) bad(`挑到的 ${nw.n} 已經有了`)
      const picked = d.top || way.at ? [] : m.pickedOf(op, s.outcome, choices)
      for (const v of picked) if (typeof v === 'string') { pickedEver.add(v); everNames.add(v) }
      if (way.at) who[way.w.kid] = way.at // 操作碰到的就是已經有的那一個（§1.2）
      let end = m.finish(d, op, s.outcome, params, choices, picked, who)
      const made = o.creates ? m.kindOfLc(o.creates) : null
      if (made && end.length > 1) { // 新主體裡沒有人寫是什麼的 fixed、free：看反例寫的是哪一種
        const open = m.openNew(o, made)
        end = end.filter(x => x.to.top || open.every(n => { const i = x.to.subs[made].find(i => i && same(i.id, x.ids[made])), k = nameAt(n, made, x.ids[made]); return !has(given, k) || same(i.v[n], given[k]) }))
      }
      if (end.length !== 1 || !end[0].def) bad(`${op.key} 做完會變成什麼不確定`)
      const g = way.env ? gs.find(g => g.succAll) : gs.find(g => g.sel.includes(s.outcome))
      const call = { op: op.key, params, who: m.idsOf(who), ...(g ?? m.stats(op, [s.outcome])) }, e = { outcome: s.outcome, choices, fresh, who: { ...m.idsOf(who), ...end[0].ids } }
      return { node: m.arrive(end[0].to, prev, { did: m.didBy(call, e, d), fresh }), from: d, act: { op: op.key, params, choices, outcome: s.outcome, who: e.who }, call, end: e }
    }

    // 起點是猜的時照樣檢查，另外標出來：照 §1.5 它不算確定的反例
    const guessed = m.stored.filter(k => m.relevant(k)).some(k => { const n = m.nouns.get(k), q = m.nounKind.get(k); return !has(n, 'initial') && !n.outside && !(q && m.kinds.get(q).made) })
    const yes = (r = { ok: true }) => r.ok && guessed ? { ...r, guessedStart: true } : r
    const moments = [{ node, act: null }]
    const mu = new Map()
    const go = (s, where) => {
      let r
      try { r = doStep(s, mu) } catch (e) { if (e instanceof Exhausted) throw e; throw new Error(`${where}：${e.message}`) }
      for (const x of Array.isArray(r) ? r : [r]) { node = x.node; moments.push(x) }
    }
    steps.forEach((s, i) => go(s, `第 ${i + 1} 步`))
    if (now > 0) {
      const m2 = wider(batch, options, tickSeconds, claim, f, data, m, only)
      if (!new Judge({ m: m2 }, claim, f).keepUp(m2.mk(data, {}), now)) return no('等這麼久的時候，別的主體有期限的保證已經沒有確定的做法')
    }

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
    const entry = last.node.data, res = checkLoop(m, claim, f, loop, moments, mu, go, at, lap, seg => {
      const w = wider(batch, options, tickSeconds, claim, f, entry, m, only), j = new Judge({ m: w }, claim, f)
      return { j, nodes: seg.map(x => ({ data: x.node.data.top ? w.TOP : w.mk(x.node.data, {}), mid: x.node.mid })) }
    })
    if (!res.ok || entry.top) return res.ok ? yes(res) : res
    const m2 = wider(batch, options, tickSeconds, claim, f, entry, m, only), j = new Judge({ m: m2 }, claim, f)
    return j.othersFair(m2.mk(entry, {})) ? yes(res) : no('別的主體有保證的事，做了會走到不知道會變成什麼，不能當成沒有人做')
  } catch (e) { if (e instanceof Exhausted) throw e; return no(e.message) }
}

// 從重放到的資料往外展開用的模型
function wider(batch, options, tick, claim, f, data, m0, only) {
  let len = 1
  for (const c of [data.vals, ...Object.values(data.subs).flat().filter(Boolean).map(i => i.v)]) for (const v of Object.values(c)) if (Array.isArray(v)) len = Math.max(len, v.length)
  const names = uniq([...m0.namesIn(data), ...Object.values(f).filter(v => typeof v === 'string')])
  const counts = Object.fromEntries(Object.entries(data.subs).map(([k, v]) => [k, Math.max(1, v.length)]))
  // 存著 ref 的主體個數有限又不多時全部放進來，不然移除一筆都會看不出別的指不指得到（D573 (2)）
  for (const q of m0.kinds.values()) if (!q.made && m0.kindSize(q.id) <= 8 && q.nouns.some(n => m0.refLists(n).length)) counts[q.id] = Math.max(counts[q.id] ?? 1, m0.kindSize(q.id))
  return new Model(batch, options, { size: len + 1, tick, wide: [0, 3], withLits: true, extraNames: names.length + 2, replayNames: names, tracked: names, only, subjects: Math.max(1, ...Object.values(counts)), counts, ids: m0.cfg.ids, claim })
}
// recoverability：從那裡往外找，看會不會到得了 assert
function confirmStuck(batch, options, tick, claim, f, data, m0, only) {
  const m = wider(batch, options, tick, claim, f, data, m0, only)
  const g = new Graph(m, 5000, [data.top ? m.TOP : m.mk(data, {})])
  const j = new Judge(g, claim, f), r = j.reach(g.starts, false)
  for (const n of r.order) for (const e of n.edges ?? []) {
    if (j.val('assert', e.to, e) !== false) return { ok: false, why: `從那裡還可能到得了 assert：${[...j.path(r.parent, n), e].map(x => x.call ? `${x.call.op}→${x.end.outcome}` : x.step.kind).join('、')}` }
  }
  if (j.othersBreak(m.mk(data, {}))) return { ok: false, why: '別的主體可能走到不知道會變成什麼，之後 assert 可能成立' }
  const lim = !r.all ? '用完預算' : j.limited(r.order, false)
  return lim ? { ok: true, partial: true, why: `試過的都到不了，但沒有全部看完：${lim}` } : { ok: true }
}

// eventually 的圈：真的一圈一圈走，直到狀態（換名字之後）一樣，再在一段完整的週期裡檢查公平性。
// 往前一步的函式對換名字是等變的，所以狀態換個名字之後一樣，之後就會照同一個換法一直重複。
function checkLoop(m, claim, f, loop, moments, mu, go, at, lapClock, wide) {
  const no = why => ({ ok: false, why })
  if (!Array.isArray(loop)) return no('eventually 的反例要有 loop')
  if (!loop.length) { if (m.timed) return no('有時間的規格，loop 不能是空的'); loop = [{ kind: 'idle' }] }
  if (m.timed && !loop.some(s => s.kind === 'time' && s.ticks > 0)) return no('loop 裡時間沒有往前走')
  const fixed = new Set([...m.litNames, ...m.bounded, ...Object.values(f).filter(v => typeof v === 'string')])
  // 把資料寫成字串，名字用 r 換過；bare = 不看時間點和計時
  const show = (n, r, bare) => {
    if (n.data.top) return 'TOP'
    const nm = (g, t, v) => typeof v === 'string' && g?.named ? r(v) : bare && typeof v === 'number' && m.type(t).type === 'instant' ? 0 : v
    const one = (k, v) => {
      const t = m.nounType(k)
      if (v === undefined) return null
      return t.type === 'list' && Array.isArray(v) ? m.normList(v.map(x => Object.fromEntries(Object.entries(t.fields).map(([q, ft]) => [q, nm(m.groupF(k, q), ft, x[q])]))), t) : nm(m.groupN(k), t, v)
    }
    // 和主張無關的那幾種主體不比：圖裡也沒有記
    const vals = [m.sys.map(k => one(k, n.data.vals[k])), [...m.kinds.values()].filter(q => !m.aside(q.id)).map(q => {
      const all = (n.data.subs[q.id] ?? []).map(i => i && [q.type === 'N' ? nm(m.groupN(q.key), {}, i.id) : i.id, q.nouns.map(k => one(k, i.v[k])), q.lcs.map(k => i.s[k])])
      return q.type === 'N' ? all.map(x => JSON.stringify(x)).sort() : all
    })]
    const timers = bare ? [] : n.timers.map(([k, lo, hi]) => { const i = k.indexOf(' '); const u = m.must[Number(k.slice(0, i))]; return k.endsWith(' ?') ? [k, [], lo, hi] : [k.slice(0, i), JSON.parse(k.slice(i + 1)).map((v, j) => u.named[j] && typeof v === 'string' ? r(v) : v), lo, hi] })
      // 不在資料裡的名字各自的計時，用內容比就好
      .map(x => JSON.stringify(x)).sort()
    return JSON.stringify([vals, m.sysLcs.map(k => n.data.lc[k]), n.data.picked.map(v => JSON.stringify(typeof v === 'string' ? r(v) : v)).sort(), bare ? [] : n.data.dates, uniq(timers)])
  }
  const findMap = (a, b, hint) => { // 找一個換名字的方法，使 a 換過之後（不看時間）等於 b
    const names = d => [...m.namesIn({ vals: d.vals, subs: Object.fromEntries(Object.entries(d.subs).filter(([k]) => !m.aside(k))) })].filter(x => !fixed.has(x))
    const an = names(a.data), bn = names(b.data)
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
    return checkFair(m, moments.slice(A.at + 1), stay, fixed, constant, wide)
  }
  return no(stable < 0 ? '繞了很多圈狀態還在變，不能確認可以一直重複' : '名字的位置一直沒有回到原樣')
}

function checkFair(m, seg, stay, fixed, constant, wide) {
  let w = null // 沒有放進來的主體另外看（§5.3）
  const far = () => w ??= wide(seg), left = new Set()
  // 留著的名字、規格寫的、for 的、步驟裡每圈都用同一個的，才會一直是同一件事；其他名字只在有限多圈裡出現，之後等同 OTHER。
  const keepName = v => v === OTHER || typeof v !== 'string' || stay.has(v) || fixed.has(v) || constant.has(v)
  for (let i = 0; i < m.must.length; i++) {
    const u = m.must[i], all = new Map()
    for (const x of seg) for (const t of m.things(x.node.data)[i].values()) all.set(t.key, t)
    const mine = new Map()
    for (const x of seg) if (x.call?.op === u.op) {
      const vals = m.valsOf(u, x.call.params, x.call.who), k = JSON.stringify(vals)
      if (vals.includes(NOONE)) continue
      if (!all.has(k) && u.outcome !== null) all.set(k, { key: k, vals })
      if (!mine.has(k)) mine.set(k, [])
      mine.get(k).push(x)
    }
    const label = t => `${u.op}${u.each.length ? `(${t.vals.map(v => v === OTHER ? '任何沒出現過的名字' : isUnk(v) ? '沒試到的值' : decInt(v) ?? JSON.stringify(v)).join(', ')})` : ''}`
    for (const t of all.values()) {
      if (u.outcome === null && u.each.length) { const { j, nodes } = far(), k = j.leftOut(nodes, j.m.must[i], t); if (k) { left.add(k); continue } }
      // 寫了 outcome 的：用到「有一個時刻不在資料裡的名字」時，每一圈都可以換成新的，不能拿來說不公平（§5.1）
      if (u.outcome !== null && t.vals.some((v, j) => u.named[j] && typeof v === 'string' && !fixed.has(v) && seg.some(x => !m.namesIn(x.node.data).has(v)))) continue
      if (!t.vals.every((v, j) => !u.named[j] || keepName(v))) continue
      const es = mine.get(t.key) ?? []
      if (u.outcome === null) {
        const off = seg.some(x => { const mp = m.things(x.node.data)[i]; return !mp.has(t.key) && !mp.blur })
        if (!off && !es.some(x => m.doneBy(i, x.call, x.from) === 2) && !(u.loose && far().j.supply(far().nodes, i, t.key))) return { ok: false, why: `不公平：${label(t)} 一直（可能）做得到，圈裡沒有做` }
      } else {
        const chance = es.some(x => x.call.sel.includes(u.outcome) || x.call.sel.includes(null))
        if (chance && !es.some(x => x.end.outcome === u.outcome)) return { ok: false, why: `不公平：${label(t)} 一直有機會是 ${u.outcome}，卻沒有發生過` }
      }
    }
  }
  for (const k of left) if (!far().j.strangersFair(far().nodes, k)) return { ok: false, why: `不公平：沒有放進來的 ${k.slice(2)}，沒有確定的做法守得住保證` }
  return { ok: true }
}

// 給測試和對答案用：把 mustRun 判斷出來的「指出哪一筆」和名字的個數拿出來看
export function describe(batch, options, range) {
  const { m } = graphFor(readable(batch), options, range, 'c', [], [])
  return { each: m.must.map(u => u.each), touch: Object.fromEntries([...m.opm.values()].map(x => [x.key, { touch: x.touch, sure: x.sure }])), loose: m.must.map(u => u.loose), names: [...m.pools.values()].flatMap(p => p.all).map(v => decInt(v) ?? v), timed: m.timed, compress: m.compress, G: m.G, stored: m.stored, startNows: m.startNows(), named: [...m.groups].filter(([, g]) => g.named && !g.text).map(([s]) => s) }
}

// 只給 fuzz 和測試用
export const internals = { Graph, Judge, Model, Shape, graphFor, forCombos, toCex }
