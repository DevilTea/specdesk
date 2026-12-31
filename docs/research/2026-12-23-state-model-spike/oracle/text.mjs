// 文字的 pattern、maxLength（17 章 §1.1、§1.5、§5.1、§5.3；D564 (4)(5)）：一個值合不合、一共有幾個值、照順序列出合的值。
// 樣式的寫法照 packages/bedrock/docs/expression/wire-format.md「文字的樣式」。看不懂的寫法是 null（算不出來）。
//
// 做法：樣式展開成 NFA，好幾種型別一起走（每一種各有一組可能的位置，再加上長度），就是一台決定性的自動機。
// 「符合這幾種、不符合那幾種」的字各是一類；有幾個字用每一種長度各有幾條路去數。

const TOP = 0x10ffff, BREAKS = [[10, 10], [13, 13], [0x2028, 0x2029]] // 文字是一行，沒有換行字元；代理字元不是字元
// 至少有 2 的 63 次方個就當成用不完（§1.1、D579 (11)）：HUGE 是還算用得完的最大個數
export const HUGE = (1n << 63n) - 1n
const MOST = 20000 // 自動機最多幾個狀態；超過就是算不出來

// 字元的範圍：排好、不重疊的 [從, 到]
const norm = rs => { const out = []; for (const [a, b] of rs.filter(([a, b]) => a <= b).sort((x, y) => x[0] - y[0])) { const l = out.at(-1); if (l && a <= l[1] + 1) l[1] = Math.max(l[1], b); else out.push([a, b]) } return out }
const inv = rs => { const out = []; let at = 0; for (const [a, b] of norm(rs)) { if (a > at) out.push([at, a - 1]); at = b + 1 } if (at <= TOP) out.push([at, TOP]); return out }
const minus = (rs, xs) => { const no = inv(xs), out = []; for (const [a, b] of rs) for (const [c, d] of no) { const x = Math.max(a, c), y = Math.min(b, d); if (x <= y) out.push([x, y]) } return norm(out) }
const NEVER = [...BREAKS, [0xd800, 0xdfff]], ANY = minus([[0, TOP]], NEVER)
const code = c => c.codePointAt(0), DIGIT = [[48, 57]], WORD = [[48, 57], [65, 90], [95, 95], [97, 122]]
const SPACE = [[9, 13], [32, 32], [0xa0, 0xa0], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff]]
const CLASS = { d: DIGIT, w: WORD, s: SPACE, D: inv(DIGIT), W: inv(WORD), S: inv(SPACE) }

class Odd extends Error {}
// 樣式 → 樹：{ set } | { seq } | { alt } | { rep, min, max }
function parse(src) {
  const cs = [...src]; let i = 0
  const odd = why => { throw new Odd(why) }
  if (!cs.length) odd('空的樣式')
  const escape = inSet => {
    const c = cs[++i]; i++
    if (c === undefined) odd('最後是反斜線')
    if (CLASS[c]) return minus(CLASS[c], NEVER)
    if (c === 't') return [[9, 9]]
    if ('^$\\.*+?()[]{}|/'.includes(c) || (inSet && c === '-')) return [[code(c), code(c)]]
    return odd(`不收 \\${c}`)
  }
  const set = () => {
    i++
    const no = cs[i] === '^'; if (no) i++
    const out = []; let first = true
    while (cs[i] !== ']') {
      if (cs[i] === undefined) odd('[ 沒有收尾')
      if (cs[i] === '[') odd('[ 要寫 \\[')
      const one = cs[i] === '\\' ? escape(true) : [[code(cs[i]), code(cs[i++])]]
      if (cs[i] === '-' && cs[i + 1] !== ']' && cs[i + 1] !== undefined) {
        if (one.length !== 1 || one[0][0] !== one[0][1]) odd('範圍的一端不是字元')
        i++
        const to = cs[i] === '\\' ? escape(true) : [[code(cs[i]), code(cs[i++])]]
        if (to.length !== 1 || to[0][0] !== to[0][1] || to[0][0] < one[0][0]) odd('範圍寫反了')
        out.push([one[0][0], to[0][0]])
      } else { if (cs[i - 1] === '-' && cs[i - 2] !== '\\' && !first && cs[i] !== ']') odd('- 的位置'); out.push(...one) }
      first = false
    }
    i++
    return { set: minus(no ? inv(out) : norm(out), NEVER) }
  }
  const alt = d => {
    if (d > 50) odd('括號太多層')
    const alts = [seq(d)]
    while (cs[i] === '|') { i++; alts.push(seq(d)) }
    return alts.length > 1 ? { alt: alts } : alts[0]
  }
  const seq = d => {
    const out = []
    while (i < cs.length && cs[i] !== '|' && cs[i] !== ')') {
      let x
      const c = cs[i]
      if (c === '(') {
        i++
        if (cs[i] === '?') {
          if (cs[i + 1] === ':') i += 2
          else if (cs[i + 1] === '<' && /[a-z]/.test(cs[i + 2] ?? '')) { i += 2; while (/[A-Za-z0-9]/.test(cs[i] ?? '')) i++; if (cs[i++] !== '>') odd('命名的一段') } else odd('不收的括號')
        }
        x = alt(d + 1)
        if (cs[i++] !== ')') odd('括號沒有收尾')
      } else if (c === '[') x = set()
      else if (c === '\\') x = { set: escape(false) }
      else if (c === '.') { i++; x = { set: ANY } }
      else if ('^$*+?{}]'.includes(c) || code(c) === 10 || code(c) === 13) odd(`不收 ${c}`)
      else { i++; x = { set: [[code(c), code(c)]] } }
      const q = cs[i]
      if (q === '*' || q === '+' || q === '?' || q === '{') {
        let min = q === '+' ? 1 : 0, max = q === '?' ? 1 : Infinity
        if (q === '{') {
          const m = /^\{(\d+)(,(\d*))?\}/.exec(cs.slice(i, i + 12).join(''))
          if (!m) odd('重複的次數')
          min = Number(m[1]); max = m[2] === undefined ? min : m[3] === '' ? Infinity : Number(m[3])
          if (min > 100 || (max !== Infinity && max > 100) || max < min) odd('重複的次數')
          i += m[0].length
        } else i++
        if (cs[i] === '?') i++ // 整段比對時，貪不貪心結果相同
        if ('*+?{'.includes(cs[i] ?? '!')) odd('連續的重複')
        x = { rep: x, min, max }
      }
      out.push(x)
    }
    return { seq: out }
  }
  const t = alt(0)
  if (i < cs.length) odd('多的 )')
  return t
}
// 樹 → NFA：steps[i] = { eps: [...], set?, to? }
function build(tree) {
  const steps = [], mk = () => { if (steps.length > 20000) throw new Odd('太長'); steps.push({ eps: [] }); return steps.length - 1 }
  const go = (x, from) => {
    if (x.set) { const to = mk(); const s = mk(); steps[from].eps.push(s); steps[s].set = x.set; steps[s].to = to; return to }
    if (x.seq) return x.seq.reduce((at, y) => go(y, at), from)
    if (x.alt) { const to = mk(); for (const y of x.alt) { const s = mk(); steps[from].eps.push(s); steps[go(y, s)].eps.push(to) } return to }
    let at = from
    for (let i = 0; i < x.min; i++) at = go(x.rep, at)
    const to = mk()
    steps[at].eps.push(to)
    if (x.max === Infinity) { const s = mk(); steps[at].eps.push(s); const e = go(x.rep, s); steps[e].eps.push(s, to) } else for (let i = x.min; i < x.max; i++) { at = go(x.rep, at); steps[at].eps.push(to) }
    return to
  }
  const start = mk(), end = go(tree, start)
  return { steps, start, end }
}
const close = (nfa, from) => { const on = new Set(from), todo = [...from]; while (todo.length) for (const e of nfa.steps[todo.pop()].eps) if (!on.has(e)) { on.add(e); todo.push(e) } return on }

export const sigOf = t => t.pattern === undefined && t.maxLength === undefined ? '' : JSON.stringify([t.pattern ?? null, t.maxLength === undefined ? null : Number(t.maxLength)])

const known = new Map()
// 一種型別：{ sig, odd, most, start, step(狀態, 字元), ok(狀態) }。odd：看不懂的樣式
export function textType(sig) {
  if (known.has(sig)) return known.get(sig)
  const [pattern, most] = sig === '' ? [null, null] : JSON.parse(sig), t = { sig, most: most ?? Infinity, odd: null }
  known.set(sig, t)
  if (pattern === null) { t.sets = []; t.start = ''; t.step = () => ''; t.ok = () => true; return t }
  try {
    const nfa = build(parse(pattern)), ids = new Map()
    t.sets = nfa.steps.filter(s => s.set).map(s => s.set)
    const save = on => { const key = [...on].filter(i => nfa.steps[i].set || i === nfa.end).sort((a, b) => a - b).join(); if (!ids.has(key)) ids.set(key, on); return key }
    t.start = save(close(nfa, [nfa.start]))
    const memo = new Map()
    t.step = (s, c) => {
      const k = `${s}|${c}`
      if (!memo.has(k)) memo.set(k, save(close(nfa, [...ids.get(s)].filter(i => nfa.steps[i].set?.some(([a, b]) => c >= a && c <= b)).map(i => nfa.steps[i].to))))
      return memo.get(k)
    }
    t.ok = s => ids.get(s).has(nfa.end)
  } catch (e) { if (!(e instanceof Odd)) throw e; t.odd = e.message; t.sets = [] }
  return t
}
// 合不合：true、false，看不懂是 null
export function fits(sig, v) {
  const t = textType(sig), cs = [...v].map(code)
  if (cs.length > t.most || cs.some(c => NEVER.some(([a, b]) => c >= a && c <= b))) return false
  if (t.odd) return null
  let s = t.start
  for (const c of cs) s = t.step(s, c)
  return t.ok(s)
}

const plans = new Map()
// 好幾種型別一起走的自動機
function plan(sigs) {
  const key = JSON.stringify(sigs)
  if (plans.has(key)) return plans.get(key)
  const ts = sigs.map(textType)
  let p = null
  if (!ts.some(t => t.odd)) {
    // 分得開的每一段字元；先試小寫、數字、大寫，再試其他看得見的
    const cuts = new Set([0, TOP + 1, 97, 123, 48, 58, 65, 91, 33, 127])
    for (const rs of [NEVER, ...ts.flatMap(t => t.sets)]) for (const [a, b] of rs) { cuts.add(a); cuts.add(b + 1) }
    const ends = [...cuts].sort((a, b) => a - b), rank = a => a >= 97 && a <= 122 ? 0 : a >= 48 && a <= 57 ? 1 : a >= 65 && a <= 90 ? 2 : a > 32 && a < 127 ? 3 : 4
    const parts = ends.slice(1).map((b, i) => [ends[i], b - 1]).filter(([a]) => !NEVER.some(([x, y]) => a >= x && a <= y)).sort((x, y) => rank(x[0]) - rank(y[0]) || x[0] - y[0])
    const cap = Math.max(0, ...ts.map(t => t.most).filter(Number.isFinite)) + 1 // 長度數到 cap 就夠：再長每一種有 maxLength 的都不合
    const nodes = new Map(), all = []
    const put = (ss, len) => { const k = JSON.stringify([ss, len]); if (!nodes.has(k)) { const n = { ss, len, out: [], sig: ts.map((t, i) => len <= t.most && t.ok(ss[i]) ? 1 : 0).join('') }; nodes.set(k, n); all.push(n) } return nodes.get(k) }
    const start = put(ts.map(t => t.start), 0)
    let big = false
    for (const n of all) {
      if (all.length > MOST) { big = true; break }
      const len = Math.min(n.len + 1, cap)
      for (const part of parts) n.out.push([part, put(n.ss.map((s, i) => ts[i].step(s, part[0])), len)])
    }
    if (!big) p = { start, all }
  }
  plans.set(key, p)
  return p
}
// 走得到、又到得了這一類的那些狀態
function alive(p, want) {
  p.live ??= new Map()
  if (p.live.has(want)) return p.live.get(want)
  const back = new Map(p.all.map(n => [n, []]))
  for (const n of p.all) for (const [, to] of n.out) back.get(to).push(n)
  const on = new Set(p.all.filter(n => n.sig === want)), todo = [...on]
  while (todo.length) for (const b of back.get(todo.pop())) if (!on.has(b)) { on.add(b); todo.push(b) }
  p.live.set(want, on)
  return on
}
// 剛好符合 want（'101' 這種，照 sigs 的順序）的字有幾個：BigInt（超過 HUGE 就停在 HUGE + 1n）、Infinity，算不出來是 null
export function howMany(sigs, want) {
  const p = plan(sigs)
  if (!p) return null
  const on = alive(p, want)
  if (!on.has(p.start)) return 0n
  const state = new Map(), sum = new Map(), stack = [[p.start, 0]] // 有圈就是無限多；沒有圈就從後面加回來
  while (stack.length) {
    const top = stack.at(-1), [n, i] = top
    if (i === 0) { if (state.get(n) === 2) { stack.pop(); continue } state.set(n, 1) }
    const next = n.out.filter(([, to]) => on.has(to))
    if (i < next.length) { top[1]++; const to = next[i][1]; if (state.get(to) === 1) return Infinity; if (!state.has(to)) stack.push([to, 0]); continue }
    let s = n.sig === want ? 1n : 0n
    for (const [[a, b], to] of next) s += BigInt(b - a + 1) * sum.get(to)
    sum.set(n, s > HUGE ? HUGE + 1n : s); state.set(n, 2); stack.pop()
  }
  return sum.get(p.start)
}
// 剛好符合 want 的字，短的在前
export function * words(sigs, want) {
  const p = plan(sigs)
  if (!p) return
  const on = alive(p, want)
  if (!on.has(p.start)) return
  const reach = [new Set(p.all.filter(n => n.sig === want))] // reach[k]：再走剛好 k 個字就到
  const walk = function * (n, left, word) {
    if (left === 0) { yield word; return }
    for (const [[a, b], to] of n.out) if (reach[left - 1].has(to)) for (let c = a; c <= b; c++) yield * walk(to, left - 1, word + String.fromCodePoint(c))
  }
  for (let len = 0, idle = 0; idle <= p.all.length; len++) {
    if (len) reach.push(new Set(p.all.filter(n => n.out.some(([, to]) => reach[len - 1].has(to)))))
    if (reach[len].has(p.start)) { idle = 0; yield * walk(p.start, len, '') } else idle++
  }
}
// 每一類：[{ want, size }]，只列有字的；有看不懂的樣式時是 null
export function classes(sigs) {
  const p = plan(sigs)
  if (!p) return null
  return [...new Set(p.all.map(n => n.sig))].map(want => ({ want, size: howMany(sigs, want) })).filter(c => c.size !== 0n)
}
