// 隨機產生規格，只看驗算自己會不會壞：丟例外、反例重放不過、換一個不該有差的設定答案卻不同、時間或記憶體收不住。
// 用法：node fuzz.mjs [第一個種子] [幾份] [總共幾毫秒]。環境變數 FEATS=1 另外印出每一種寫法出現幾份（feat.mjs），FEATS=2 再加上拿掉那種寫法答案就相反的有幾份（drop.mjs，慢很多）；GEN=ask、wire、never、start、gen、hap、ids、nums、comp、text、refs、tried、vals、lims、many、keep、born、style、dec、used、later、twice、clear、lead 只用那一種產生器；PLAIN=1 只和 plain.mjs 比、不換寫法再問，gen、ids 每份快很多
import { truth, replay, internals } from './oracle.mjs'
import { Tally } from './feat.mjs'
import { plain } from './plain.mjs'
import { drops } from './drop.mjs'
let S = Number(process.argv[2] ?? 1)
const count = Number(process.argv[3] ?? 300), t00 = Date.now(), budgetMs = Number(process.argv[4] ?? 240000)
let s0 = 0
const rnd = () => { s0 = (s0 * 1103515245 + 12345) & 0x7fffffff; return (s0 >>> 8) / 0x800000 }
const ri = n => Math.floor(rnd() * n), pick = a => a[ri(a.length)], P = p => rnd() < p
const lit = (type, value) => ({ literal: { type, value } })
const L = v => typeof v === 'number' ? lit('integer', String(v)) : typeof v === 'boolean' ? lit('boolean', v) : lit('text', v)
const o = (op, ...args) => ({ op, args }), N = noun => ({ noun }), F = field => ({ field, of: 'r' })
// 和 rnd 分開的亂數：後來才加的變化用它決定要不要，原本的種子不會跟著變
const hash = (seed, k) => { let x = Math.imul(seed ^ Math.imul(k, 0x9E3779B1), 0x85EBCA6B); x ^= x >>> 13; x = Math.imul(x, 0xC2B2AE35); x ^= x >>> 16; return (x >>> 0) / 2 ** 32 }, maybe = (seed, k, p) => hash(seed, k) < p
const ex = (holds) => ({ op: 'exists', list: 'items', as: 'r', ...(holds ? { holds } : {}) })
function gen(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const timed = P(0.35), b = [], preds = {}, anchors = []
  const noun = (key, type, x = {}) => b.push({ kind: 'noun', data: { key, type, ...x } })
  noun('n', { type: 'integer', min: '0', max: '2' }, P(0.7) ? { initial: '0' } : {})
  noun('f', { type: 'boolean' }, P(0.5) ? { initial: false } : { outside: P(0.5) ? 'free' : 'fixed' })
  noun('items', { type: 'list', identity: 'id', ...(P(0.2) ? { ordered: true } : {}), fields: { id: { type: 'text' }, k: { type: 'boolean' } } }, { initial: P(0.5) ? [{ id: 'a', k: false }] : [] })
  if (P(0.3)) noun('cur', { type: P(0.5) ? 'text' : 'ref', list: 'items', optional: true }, { initial: null })
  const cur = b.some(x => x.data.key === 'cur')
  // 編號有時是整數（照名字處理）、有時上下限都有寫（照數字）
  const idt = pick([{ type: 'text' }, { type: 'text' }, { type: 'integer' }, { type: 'integer', min: '1' }, { type: 'integer', min: '1', max: '2' }])
  { const it = b.find(z => z.data.key === 'items').data, cu = b.find(z => z.data.key === 'cur')?.data; it.type.fields.id = idt; if (idt.type === 'integer') for (const z of it.initial) z.id = '1'; if (cu?.type.type === 'text') cu.type = { ...idt, optional: true } }
  noun('log', { type: 'list', fields: { k: { type: 'boolean' } } }, { initial: [] })
  noun('w', idt); noun('it', { type: 'ref', list: 'items' }); noun('x', idt); noun('v', { type: 'integer', min: '0', max: '2' }); noun('p', idt); noun('en', { type: 'enum', values: ['X', 'Y'] }); noun('u', { type: 'text' }); noun('acct', seed % 2 ? { type: 'text' } : { type: 'enum', values: ['A', 'B'] })
  const dated = timed && P(0.3)
  if (timed) noun('when', { type: 'instant' })
  if (timed) { noun('now', { type: 'instant' }, { outside: 'increasing' }); noun('at', { type: 'instant', optional: true }, { initial: null }) }
  const lc = P(0.4)
  if (lc) b.push({ kind: 'lifecycle', data: { key: 'l', initial: 's', states: { s: { on: { go: 't', ...(P(0.4) ? { zap: 'u' } : {}) } }, t: { on: P(0.5) ? { back: 's' } : {} }, u: {} } } })
  noun('g', { type: 'boolean', ...(P(0.4) ? { optional: true } : {}) }, P(0.4) ? { outside: 'fixed' } : { initial: P(0.5) }) // 沒有操作會改的
  const atomS = () => pick([() => N('f'), () => o(pick(['eq', 'neq']), N(pick(['f', 'g'])), L(P(0.5))), () => o(pick(['eq', 'neq']), N('f'), N('g')), () => ex(o(pick(['eq', 'neq']), F('k'), P(0.5) ? L(P(0.5)) : N('g'))), () => o('eq', N('n'), L(ri(3))), () => o('lt', N('n'), L(1 + ri(2))), () => ex(), () => o(pick(['lte', 'lt', 'eq']), { op: 'count', list: pick(['log', 'items']), as: 'r' }, L(ri(3))), () => ex(o('not', F('k'))), () => ex(F('k')),
    ...(cur ? [() => o('isPresent', N('cur'))] : []), ...(dated ? [() => o(pick(['lt', 'gte']), N('now'), lit('instant', '2026-01-01T00:00:00Z'))] : []), ...(timed ? [() => o('isPresent', N('at')), () => o('all', o('isPresent', N('at')), o(pick(['lte', 'gt', 'lt']), o('sub', N('now'), N('at')), lit('duration', pick(['PT1H', 'PT2H']))))] : []),
    ...(lc && (claimMode || P(0.5)) ? [() => ({ state: { lifecycleId: 'l' }, in: [pick(['s', 't', 'u'])] })] : [])])()
  let claimMode = false
  const pred = (f) => { const x = f(), r = rnd(); return r < 0.25 ? o('not', x) : r < 0.4 ? o(pick(['all', 'any']), x, f()) : x }
  const nops = 2 + ri(2), ops = []
  let id = 0
  const addPred = e => { const k = `q${id++}`; preds[k] = { predicate: e }; return k }
  const effects = []
  for (let i = 0; i < nops; i++) {
    const key = `op${i}`, params = P(0.25) ? ['en'] : [], outs = []
    const kind = pick(['reg', 'mk', 'rm', 'mark', 'setn', 'flag', 'inc', 'log', 'ren', ...(timed ? ['book'] : [])])
    const setFor = () => {
      const st = {}, ch = []
      if (kind === 'reg') { if (!params.includes('w')) params.push('w'); st.items = { edit: { add: [{ record: { id: N('w'), k: L(false) } }] } } }
      if (kind === 'mk') { ch.push({ noun: 'x', fresh: true }); st.items = { edit: { add: [{ record: { id: N('x'), k: L(false) } }] } }; if (cur && P(0.4)) st.cur = N('x') }
      if (kind === 'rm') { if (!params.includes('it')) params.push('it'); st.items = { edit: { remove: { as: 'r', where: o('eq', F('id'), N('it')) } } }; if (cur) st.cur = { absent: true } }
      if (kind === 'ren') { params.push('it'); ch.push({ noun: 'x', fresh: true }); st.items = { edit: { change: { as: 'r', where: o('eq', F('id'), N('it')), set: { id: N('x') } } } } } // 改識別欄位
      if (kind === 'mark') { const q = pick(['w', 'it']); if (q === 'it' && P(0.4)) ch.push({ noun: 'it' }); else if (!params.includes(q)) params.push(q); // 挑的值也可以是 ref
        st.items = { edit: { change: { as: 'r', where: o('eq', F('id'), N(q)), set: { k: L(P(0.7)) } } } } }
      if (kind === 'setn') { const q = P(0.3) ? 'n' : 'v'; if (!params.includes(q)) params.push(q); st.n = N(q) } // 參數可以和存著的名詞同名
      if (kind === 'log') st.log = { edit: { add: [{ record: { k: L(false) } }] } }
      if (kind === 'book') { if (!params.includes('when')) params.push('when'); st.at = N('when') }
      if (kind === 'flag') st.f = L(P(0.7))
      if (kind === 'inc') st.n = P(0.3) ? { op: 'if', condition: o('lt', N('n'), L(2)), then: o('add', N('n'), L(1)), else: N('n') } : o('add', N('n'), L(1))
      if (timed && kind !== 'book' && P(0.4)) st.at = P(0.7) ? N('now') : { absent: true }
      return [st, ch]
    }
    const ev = () => lc && P(0.35) ? { events: [{ lifecycleId: 'l', event: pick(['go', 'back']), ...(P(0.8) ? { whenUnavailable: 'no' } : {}) }] } : {}
    const [st, ch] = setFor()
    outs.push({ key: 'ok', kind: 'success', changes: Object.keys(st), ...(ch.length ? { choices: ch } : {}), ...ev(), ...(lc && P(0.25) ? { creates: 'l' } : {}) })
    const noisy = P(0.25) // 有改東西的失敗：算不算「做了」要看選不選得到成功
    outs.push({ key: 'no', kind: 'failure', changes: noisy ? ['log'] : [], ...(lc && P(0.05) ? { creates: 'l' } : {}) })
    if (noisy) effects.push([key, 'no', { log: { edit: { add: [{ record: { k: L(true) } }] } } }])
    if (P(0.06)) params.push('u')
    if (Object.keys(st).length) effects.push([key, 'ok', st])
    if (P(0.4)) { const e = pick([{}, { n: L(ri(3)) }, { f: L(true) }].slice(0, 3)); if (e.f && b.find(z => z.data.key === 'f').data.outside === 'fixed') delete e.f; outs.push({ key: 'env', kind: 'failure', source: 'environment', changes: Object.keys(e) }); if (Object.keys(e).length) effects.push([key, 'env', e]) }
    if (kind === 'reg') anchors.push({ operationId: key, kind: 'condition', outcome: 'no', predicate: addPred(o('not', ex(o('eq', F('id'), N('w'))))) })
    if (kind === 'inc' && P(0.8)) anchors.push({ operationId: key, kind: 'condition', outcome: 'no', predicate: addPred(o('lt', N('n'), L(2))) })
    if (P(0.5)) anchors.push({ operationId: key, kind: 'condition', outcome: 'no', predicate: addPred(pred(atomS)) })
    if (P(0.06)) anchors.push({ operationId: key, kind: pick(['condition', 'permission']), outcome: 'no' }) // 只有文字的條件
    b.push({ kind: 'operation', data: { key, params, outcomes: outs } }); ops.push({ key, params, outs })
  }
  const fx = b.find(z => z.data.key === 'f').data
  if (fx.outside === 'fixed' && ops.some(q => q.outs.some(u => u.changes.includes('f')))) { delete fx.outside; fx.initial = false }
  for (const q of ops) if (P(0.55)) { const each = q.params.length && P(0.5) ? { each: P(0.5) ? [q.params[0]] : [...q.params] } : {}; anchors.push({ operationId: q.key, kind: 'mustRun', ...each, ...(timed && P(0.6) ? { within: pick(['PT1H', 'PT2H']) } : {}), ...(P(0.35) ? { outcome: 'ok' } : {}) }) }
  // 屬於誰：會變的名詞和 Lifecycle 隨機選整個系統一份、每一個 l 一份、每一個 acct 一份
  const lcPer = lc ? pick([undefined, undefined, 'system', { noun: 'acct' }]) : 'system', L_ = b.find(z => z.kind === 'lifecycle')
  if (L_ && lcPer) L_.data.per = lcPer
  if (L_ && P(0.3)) anchors.push({ lifecycleId: 'l', event: pick(['zap', 'go', 'back']), kind: 'condition', ...(P(0.6) ? {} : { predicate: addPred(atomS()) }) })
  // 建立用名詞指出來的主體：多半指出是哪一個（參數或挑的），多半寫 whenExists
  if (lcPer?.noun) for (const q of ops) for (const u of q.outs) if (u.creates && P(0.97)) {
    if (!q.params.includes('acct')) { if (P(0.7)) q.params.push('acct'); else (u.choices ??= []).push({ noun: 'acct', ...(P(0.4) && b.find(z => z.data.key === 'acct').data.type.type === 'text' ? { fresh: true } : {}) }) }
    if (P(0.7) && !u.choices?.some(c => c.noun === 'acct' && c.fresh)) { u.whenExists = 'dup'; if (!q.outs.some(z => z.key === 'dup')) q.outs.push({ key: 'dup', kind: 'failure', changes: [] }) }
  }
  const changed = new Set(ops.flatMap(q => q.outs.flatMap(u => u.changes)))
  for (const z of b) if (z.kind === 'noun' && (changed.has(z.data.key) || (z.data.outside && z.data.outside !== 'increasing' && P(0.5)))) {
    z.data.per = lc && lcPer !== 'system' && P(0.45) ? { lifecycleId: 'l' } : P(0.15) ? { noun: 'acct' } : 'system'
  }
  // 不產生 format.md「輸入要合法」說的那些：建立只有一份的 Lifecycle；同一個操作建立一種主體，又在別的結果改到同一種的
  { const kindOf = p => p === undefined || p === 'system' ? null : p.noun ? `N:${p.noun}` : lcPer?.noun ? `N:${lcPer.noun}` : lcPer === 'system' ? null : 'L:l', mine = lcPer?.noun ? `N:${lcPer.noun}` : 'L:l'
    const touches = u => u.events?.length || u.changes.some(c => kindOf(b.find(z => z.data.key === c).data.per) === mine)
    for (const q of ops) for (const u of q.outs) if (u.creates && (lcPer === 'system' || q.outs.some(z => z !== u && touches(z)))) { delete u.creates; delete u.whenExists } }
  if (P(0.2)) { const z = b.find(z => z.kind === 'noun' && changed.has(z.data.key)); if (z) delete z.data.per }
  // 用名詞指出來的主體：操作多半帶那個參數
  const byAcct = new Set(b.filter(z => z.kind === 'noun' && z.data.per?.noun).map(z => z.data.key)), sure = new Set()
  for (const q of ops) {
    if (timed && q.key === 'x') continue
    const uses = q.outs.some(u => u.changes.some(c => byAcct.has(c)) || ((u.events || u.creates) && lcPer?.noun))
    if (!q.params.includes('acct') && !q.outs.some(u => u.choices?.some(c => c.noun === 'acct')) && ((uses && P(0.85)) || P(0.05))) q.params.push('acct')
    if (lc && lcPer !== 'system' && q.outs.some(u => u.events)) sure.add(q.key)
  }
  for (const a of anchors) if (a.kind === 'mustRun' && sure.has(a.operationId) && P(0.7)) a.each = [...(a.each ?? []), { lifecycleId: 'l' }]
  b.push({ kind: 'rule', data: { anchors, expression: { predicates: preds } } })
  for (const [operationId, outcome, set] of effects) b.push({ kind: 'rule', data: { anchors: [{ operationId, kind: 'effect', outcome }], expression: { effects: [{ outcome, set }] } } })
  claimMode = true
  const fr = P(0.4) && !(seed % 2 && b.some(z => z.data.per?.noun)) // 兩個名字都各問一次會太慢
  const catom = () => { const q = pick(ops); const r = rnd()
    if (fr && r < 0.35) return ex(o('eq', F('id'), N('p')))
    if (r < 0.55) { const pn = q.params.find(z => z === 'w' || z === 'it'); return { happens: { operationId: q.key, ...(P(0.6) ? { outcome: pick(q.outs).key } : {}), ...(fr && pn && P(0.7) ? { with: { [pn]: N('p') } } : {}) } } }
    return atomS() }
  const cp = () => pred(catom)
  const kind = pick(['invariant', 'eventually', 'eventually', 'absence', 'recoverability', 'reachability'])
  const c = { kind, ...(fr ? { for: ['p'] } : {}) }
  if (kind === 'absence') { c.after = cp(); if (P(0.6)) c.until = cp(); c.never = cp() } else { if (kind !== 'invariant' && kind !== 'reachability') c.when = P(0.3) ? L(true) : cp(); c.assert = cp() }
  if (fx.outside === 'fixed' && P(0.4)) c.assume = P(0.5) ? N('f') : o('not', N('f'))
  b.push({ kind: 'rule', data: { expression: { claims: { c } } } })
  return { b, timed, kind }
}
// 專門給 §6 的比對：主張讀 happens，旁邊有不相關的操作和保證、會擋住時間的期限。規格小，才碰得到「期限剛好擋住」那一刻
function genHap(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const clock = P(0.5), b = [], anchors = [], preds = {}, sys = { per: 'system' }
  const noun = (key, type, x = {}) => b.push({ kind: 'noun', data: { key, type, ...x } }), when = (operationId, e) => { const k = `h${anchors.length}`; preds[k] = { predicate: e }; anchors.push({ operationId, kind: 'condition', outcome: 'no', predicate: k }) }
  if (clock) noun('now', { type: 'instant' }, { outside: 'increasing' })
  const ops = ['a', 'r', 'b'].slice(0, P(0.8) ? 3 : 2), used = new Set()
  let timed = clock
  for (const key of ops) {
    const set = {}
    if (key !== 'b' || P(0.2)) { if (P(0.7)) set.x = L(P(0.5)); if (P(0.3)) set.y = L(P(0.5)); if (clock && P(0.3)) set.at = N('now') }
    const changes = Object.keys(set); for (const c of changes) used.add(c)
    b.push({ kind: 'operation', data: { key, params: [], outcomes: [{ key: 'no', kind: 'failure', changes: [] }, { key: 'ok', kind: 'success', changes }] } })
    if (changes.length) b.push({ kind: 'rule', data: { anchors: [{ operationId: key, kind: 'effect', outcome: 'ok' }], expression: { effects: [{ outcome: 'ok', set }] } } })
    if (P(0.35)) { const v = N(pick(['x', 'y'])); when(key, P(0.5) ? v : o('not', v)) }
    if (clock && key !== 'b' && P(0.35)) when(key, o('all', o('isPresent', N('at')), o('gte', o('sub', N('now'), N('at')), lit('duration', 'PT1H'))))
    if (P(0.6)) { const within = P(0.6) ? pick(['PT0S', 'PT1H', 'PT1H']) : null; if (within) timed = true; anchors.push({ operationId: key, kind: 'mustRun', ...(within ? { within } : {}) }) }
  }
  noun('x', { type: 'boolean' }, { initial: P(0.3), ...(used.has('x') ? sys : {}) }); noun('y', { type: 'boolean' }, { initial: P(0.3), ...(used.has('y') ? sys : {}) })
  if (clock) noun('at', { type: 'instant', optional: true }, { initial: null, ...(used.has('at') ? sys : {}) })
  b.push({ kind: 'rule', data: { anchors, expression: { predicates: preds } } })
  const e = d => { const q = rnd(); if (d === 0 || q < 0.25) return P(0.65) ? { happens: { operationId: pick(['a', 'r']), ...(P(0.3) ? { outcome: 'ok' } : {}) } } : N(pick(['x', 'y'])); return q < 0.55 ? o('not', e(d - 1)) : q < 0.9 ? o(pick(['all', 'any']), e(d - 1), e(d - 1)) : P(0.5) ? o('eq', e(0), e(0)) : { op: 'if', condition: e(0), then: e(0), else: e(0) } }
  const kind = pick(['invariant', 'eventually', 'eventually', 'absence', 'recoverability', 'reachability']), c = { kind }
  if (kind === 'absence') { c.after = e(1); c.never = e(2) } else { if (kind !== 'invariant' && kind !== 'reachability') c.when = P(0.4) ? L(true) : e(2); c.assert = e(2) }
  b.push({ kind: 'rule', data: { expression: { claims: { c } } } })
  return { b, timed, kind }
}
// 專門給「不同的編號之間當成不會重複」（17 章 §5.3，D559）：兩種編號、同一次呼叫的數量、別的清單一開始的識別值，互相比、和寫死的數比、透過 for 比
function genIds(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const b = [], anchors = [], preds = {}, sys = { per: 'system' }, T = pick([{ type: 'integer' }, { type: 'integer', min: '1' }, { type: 'integer', min: '1' }]), opt = { ...T, optional: true }
  const noun = (key, type, x = {}) => b.push({ kind: 'noun', data: { key, type, ...x } })
  for (const k of ['oa', 'ob', 'qty', 'p']) noun(k, T)
  noun('ts', { type: 'list', identity: 'id', fields: { id: T } }, { initial: P(0.5) ? [{ id: String(1 + ri(2)) }] : [], ...sys })
  const cmp = names => { const x = pick(names), y = pick([...names.filter(z => z !== x), null, null]); return o('all', o('isPresent', N(x)), ...(y ? [o('isPresent', N(y))] : []), o(P(0.8) ? 'eq' : 'neq', N(x), y ? N(y) : L(1 + ri(2)))) }
  const ops = [], used = new Set()
  for (const key of ['mkA', 'mkB', 'mkT', 'keep'].filter(() => P(0.65)).concat('mkA').filter((x, i, a) => a.indexOf(x) === i)) {
    const set = {}, params = [], choices = []
    if (key === 'mkA') { choices.push({ noun: 'oa', fresh: true }); set.a = N('oa'); if (P(0.4)) { params.push('qty'); set.q = N('qty') } }
    if (key === 'mkB') { choices.push({ noun: 'ob', fresh: true }); set.b = N('ob') }
    if (key === 'mkT') { choices.push({ noun: P(0.7) ? 'ob' : 'oa', fresh: true }); set.ts = { edit: { add: [{ record: { id: N(choices[0].noun) } }] } } }
    if (key === 'keep') set.c = N(pick(['a', 'b']))
    for (const k of Object.keys(set)) used.add(k)
    ops.push(key)
    b.push({ kind: 'operation', data: { key, params, outcomes: [{ key: 'no', kind: 'failure', changes: [] }, { key: 'ok', kind: 'success', changes: Object.keys(set), ...(choices.length ? { choices } : {}) }] } })
    b.push({ kind: 'rule', data: { anchors: [{ operationId: key, kind: 'effect', outcome: 'ok' }], expression: { effects: [{ outcome: 'ok', set }] } } })
    if (P(0.35)) { preds[`i${key}`] = { predicate: P(0.5) ? cmp(['a', 'b', 'c', 'q']) : o('not', cmp(['a', 'b', 'c', 'q'])) }; anchors.push({ operationId: key, kind: 'condition', outcome: 'no', predicate: `i${key}` }) }
    if (P(0.4)) anchors.push({ operationId: key, kind: 'mustRun' })
  }
  for (const k of ['a', 'b', 'c', 'q']) noun(k, opt, { initial: null, ...(used.has(k) ? sys : {}) })
  b.push({ kind: 'rule', data: { anchors, expression: { predicates: preds } } })
  const fr = P(0.35), names = ['a', 'b', 'c', 'q'].filter(k => used.has(k))
  const atom = () => { const r = rnd(); if (fr && r < 0.5) { const x = pick(names); return P(0.5) ? o('all', o('isPresent', N(x)), o('eq', N(x), N('p'))) : { op: 'exists', list: 'ts', as: 'r', holds: o('eq', F('id'), N('p')) } }
    if (fr && r < 0.6 && used.has('q')) return { happens: { operationId: 'mkA', outcome: 'ok', with: { oa: N('p'), qty: N('p') } } }
    if (r < 0.15) return { happens: { operationId: 'mkA', outcome: 'ok', with: { oa: names.includes('c') ? N('c') : L(1) } } }
    if (r < 0.3) { const x = pick(names); return { op: 'exists', list: 'ts', as: 'r', holds: o('all', o('isPresent', N(x)), o('eq', F('id'), N(x))) } }
    return r < 0.4 ? o('isPresent', N(pick(names))) : cmp(names) }
  const e = () => { const x = atom(), r = rnd(); return r < 0.35 ? o('not', x) : r < 0.55 ? o(pick(['all', 'any']), x, atom()) : x }
  const kind = pick(['invariant', 'invariant', 'reachability', 'reachability', 'recoverability', 'eventually', 'absence']), c = { kind, ...(fr ? { for: ['p'] } : {}) }
  if (kind === 'absence') { c.after = e(); c.never = e() } else { if (kind === 'recoverability' || kind === 'eventually') c.when = P(0.4) ? L(true) : e(); c.assert = e() }
  b.push({ kind: 'rule', data: { expression: { claims: { c } } } })
  return { b, timed: false, kind, ids: true }
}
// 同一份規格，編號改成 1 到 6：用得完的只避開自己那一組，所以看得到兩種編號撞號
const small = b => b.map(x => { const f = t => t.type === 'integer' ? { ...t, min: '1', max: '6' } : t.type === 'list' ? { ...t, fields: { id: f(t.fields.id) } } : t; return x.kind === 'noun' ? { ...x, data: { ...x.data, type: f(x.data.type) } } : x })
// 專門給「會變的整數也要碰得到門檻」（17 章 §5.1，D555 (10)）：一兩個沒有上下限的整數，加減固定的數或設成固定的數。
// 規格簡單，直接列出走得到的每一組數，照文字另外算一次結論（want），不經過驗算的程式
function genNums(seed, more = 0) { // more：上下限多放一些再算一次（eased 用）
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const b = [], sys = { per: 'system' }, int = { type: 'integer' }, two = P(0.6), start = [ri(3), ri(3)], names = two ? ['a', 'b'] : ['a'], cap = [2 + ri(5), 2 + ri(5)]
  let low = P(0.3) ? -1 - ri(3) : null
  const CM = { lt: (x, y) => x < y, lte: (x, y) => x <= y, gt: (x, y) => x > y, gte: (x, y) => x >= y, eq: (x, y) => x === y, neq: (x, y) => x !== y }
  const compare = () => { const op = pick(Object.keys(CM)), i = two ? ri(2) : 0, k = ri(10) - 3, other = two && P(0.5), plus = other && P(0.5) ? ri(4) : 0, f = v => other ? v[1 - i] + plus : k
    return { x: o(op, N(names[i]), other ? (plus ? o('add', N(names[1 - i]), L(plus)) : N(names[1 - i])) : L(k)), k, on: other ? [0, 1] : [i], eq: v => v[i] === f(v), is: v => CM[op](v[i], f(v)) } }
  if (more) { cap[0] += more; cap[1] += more; if (low !== null) low -= more }
  names.forEach((k, i) => b.push({ kind: 'noun', data: { key: k, type: int, initial: String(start[i]), ...sys } }))
  const ops = []
  for (let i = 0; i < 1 + ri(3); i++) {
    const move = names.map(() => P(0.7) ? pick([{ d: 1 }, { d: 1 }, { d: 2 }, { d: -1 }, { to: ri(6) }]) : null), guard = P(0.4) ? compare() : null, set = {}
    if (move.every(m => !m)) move[0] = { d: 1 }
    move.forEach((m, j) => { if (m) set[names[j]] = m.to !== undefined ? L(m.to) : m.d < 0 ? o('sub', N(names[j]), L(-m.d)) : o('add', N(names[j]), L(m.d)) })
    ops.push({ move, guard })
    b.push({ kind: 'operation', data: { key: `op${i}`, params: [], outcomes: [{ key: 'no', kind: 'failure', changes: [] }, { key: 'ok', kind: 'success', changes: Object.keys(set) }] } })
    b.push({ kind: 'rule', data: { anchors: [{ operationId: `op${i}`, kind: 'effect', outcome: 'ok' }, ...(guard ? [{ operationId: `op${i}`, kind: 'condition', outcome: 'no', predicate: `n${i}` }] : [])], expression: { effects: [{ outcome: 'ok', set }], ...(guard ? { predicates: { [`n${i}`]: { predicate: guard.x } } } : {}) } } })
  }
  const cs = P(0.4) ? [compare(), compare()] : [compare()], how = pick(['all', 'any']), ok = v => how === 'all' ? cs.every(c => c.is(v)) : cs.some(c => c.is(v)), body = cs.length > 1 ? o(how, ...cs.map(c => c.x)) : cs[0].x, kind = P(0.7) ? 'invariant' : 'absence'
  b.push({ kind: 'rule', data: { expression: { claims: { c: kind === 'invariant' ? { kind, assert: body } : { kind, after: L(true), never: o('not', body) } } } } })
  // 只看主張讀得到的數（§6）：主張沒讀、條件和 effect 也沒讀的不放
  const used = new Set(cs.flatMap(c => c.on)); for (let n = -1; n !== used.size;) { n = used.size; for (const q of ops) if (q.move.some((m, j) => m && used.has(j))) for (const j of q.guard?.on ?? []) used.add(j) }
  const rel = ops.filter(q => q.move.some((m, j) => m && used.has(j))), past = (v, j) => v[j] > cap[j] || (low !== null && v[j] < low)
  // 不看上限、走到正負 60 為止有沒有反例：有的話，不管給什麼上限都不能說成立
  const far = new Map([[start.join(), start]]); let broken = !ok(start)
  for (const v of far.values()) for (const q of rel) if (!broken && far.size < 20000 && (!q.guard || q.guard.is(v))) { const w = v.map((x, j) => used.has(j) && q.move[j] ? q.move[j].to ?? x + q.move[j].d : x); if (!w.some(x => Math.abs(x) > 60) && !far.has(w.join())) { far.set(w.join(), w); broken = !ok(w) } }
  // 至少要看到多少（§5.1）：和它比的最大的數、起始值，再加 2（一次加二時加 4）；往負的方向一樣。直接設成的數也要放得下，再加、再減一次也是（D571 (4)）。和另一個會變的數比時沒有一個固定的數，不在這裡算
  const comps = [...cs, ...rel.map(q => q.guard).filter(Boolean)], plainOnly = comps.every(c => c.on.length === 1), least = [0, 1].map(j => { const ds = rel.map(q => q.move[j]?.d).filter(d => d !== undefined), ns = [start[j], ...comps.filter(c => c.on[0] === j).map(c => c.k), ...(ds.length ? [] : rel.map(q => q.move[j]?.to).filter(n => n !== undefined))], room = d => d > 1 ? 2 * d : 2; const tos = rel.map(q => q.move[j]?.to).filter(n => n !== undefined), inc = Math.max(0, ...ds), dec = Math.max(0, ...ds.map(d => -d)); return { up: Math.max(Math.max(...ns) + room(inc), ...tos.map(n => n + inc)), down: Math.min(Math.min(...ns) - room(dec), ...tos.map(n => n - dec)) } })
  const seen = new Map([[start.join(), start]]), hit = new Set(), up = [0, 0], down = [0, 0], shut = new Set(), stop = new Set(), blocks = [] // blocks：哪個操作在哪一刻被擋下來、做了會是多少（D571）
  for (const v of seen.values()) for (const q of rel) if (!q.guard || q.guard.is(v)) {
    const w = v.map((x, j) => used.has(j) && q.move[j] ? q.move[j].to ?? x + q.move[j].d : x), over = [0, 1].filter(j => used.has(j) && past(w, j))
    for (const j of [0, 1]) if (used.has(j) && q.move[j]?.to !== undefined && over.includes(j)) shut.add(j) // 設的值被擋掉過：當成放不下
    else if (used.has(j) && q.move[j]?.d !== undefined) { up[j] = Math.max(up[j], w[j] - v[j]); down[j] = Math.max(down[j], v[j] - w[j]) }
    if (over.length) blocks.push({ q, v, w })
    if (over.length) over.forEach(j => { hit.add(j); if (w[j] > cap[j] && cap[j] < least[j].up || low !== null && w[j] < low && low > least[j].down) stop.add(j) }); else if (seen.size < 2000 && !seen.has(w.join())) seen.set(w.join(), w)
  }
  const vs = [...seen.values()], moved = j => ops.some(q => q.move[j])
  // 會改到它的操作，一路往上算（條件讀到的數，由誰改的也算）：D571 (1)、(2)。差一步就翻面的當成沒有碰到：(3)
  const above = c => { const on = new Set(c.on); for (let n = -1; n !== on.size;) { n = on.size; for (const q of rel) if (q.move.some((m, j) => m && on.has(j))) for (const j of q.guard?.on ?? []) on.add(j) } return blocks.filter(x => x.q.move.some((m, j) => m && on.has(j))) }
  const met = c => { const bs = above(c); return !bs.length || (bs.every(x => c.is(x.v) === c.is(x.w)) && touched(c, bs)) }
  // 比較裡有加減出來的整數時，另一個只會直接設成某個數的，每一種值自己一組，各自要碰到（D570 (7)）
  const self = j => rel.some(q => q.move[j]?.d !== undefined), kept = c => c.on.some(self) ? c.on.filter(j => moved(j) && !self(j)) : []
  const touched = (c, bs) => [...Map.groupBy(vs, v => kept(c).map(j => v[j]).join()).values()].every(vs => (vs.some(c.is) && !vs.every(c.is)) || vs.some(v => c.eq(v) && !bs.some(x => x.v === v) && c.on.every(j => !moved(j) || !shut.has(j) && !past(v.map((x, i) => i === j ? x + up[j] : x), j) && !past(v.map((x, i) => i === j ? x - down[j] : x), j))))
  let want = seen.size >= 2000 ? null : vs.some(v => !ok(v)) ? 'fails' : cs.every(met) && !(plainOnly && stop.size) ? 'holds' : 'unfinished'
  // 被擋的一步做完會翻面，但是同一個方向在沒被擋的一步裡看過：放大重走之後可以說成立（D584 (1)）。驗算說什麼都收，主迴圈把上下限放大很多再算一次來比；做完主張就不成立的不算
  const free = vs.flatMap(v => rel.filter(q => !q.guard || q.guard.is(v)).map(q => ({ v, w: v.map((x, j) => used.has(j) && q.move[j] ? q.move[j].to ?? x + q.move[j].d : x) }))).filter(({ w }) => ![0, 1].some(j => used.has(j) && past(w, j)))
  const near = c => { const bs = above(c), turns = bs.filter(x => c.is(x.v) !== c.is(x.w)); return !bs.length || touched(c, bs) && turns.every(x => free.some(y => c.is(y.v) === c.is(x.v) && c.is(y.w) === c.is(x.w))) }
  const eased = want === 'unfinished' && cs.every(near) && !(plainOnly && stop.size) && blocks.every(x => ok(x.w)), bigger = eased && !more ? () => [2, 12].map(n => genNums(seed, n).want) : undefined
  if (bigger) want = null
  return { b, timed: false, kind, want, bigger, broken, two, loose: !plainOnly, r: { max: { a: cap[0], b: cap[1] }, min: low === null ? { a: -1000, b: -1000 } : { a: low, b: low } } }
}
// eq、neq 比 boolean 換成等值的寫法：eq(x, true) 就是 x，eq(x, y) 就是 if x 則 y、否則 not y。x 和 y 有一個不知道或沒有值時，兩種寫法都是不知道
const isBool = (b, x) => x?.literal?.type === 'boolean' || (x?.noun !== undefined && b.find(z => z.kind === 'noun' && z.data.key === x.noun)?.data.type.type === 'boolean') || x?.field === 'k' || x?.state !== undefined || x?.happens !== undefined || ['all', 'any', 'not', 'exists', 'eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'isPresent'].includes(x?.op)
function noBoolEq(b) {
  let n = 0
  const go = x => {
    if (Array.isArray(x)) return x.map(go)
    if (x === null || typeof x !== 'object') return x
    const y = Object.fromEntries(Object.entries(x).map(([k, v]) => [k, go(v)]))
    if (!['eq', 'neq'].includes(x.op) || !x.args.every(z => isBool(b, z))) return y
    n++
    let [p, q] = y.args
    if (p.literal) [p, q] = [q, p]
    if (p.literal) return y
    const same = q.literal ? (q.literal.value ? o('all', p, L(true)) : o('not', p)) : { op: 'if', condition: p, then: o('all', q, L(true)), else: o('not', q) }
    return x.op === 'eq' ? same : o('not', same)
  }
  return [go(b), n]
}
// 合成的 Lifecycle（17 章 §2、§8.1）：兩三台小狀態圖，一個公開事件送到一兩個 member，有時包一層、有 routes、有 finalMembers。
// 沒有 routes 和 finalMembers 時，拆成好幾份 per 指到同一個主體的 Lifecycle 說的是同一件事（split），兩種寫法不能有相反的結論
const aimed = {}
// 找一個主張，把 aim 那種寫法拿掉（drop.mjs）答案就相反。用另外一份列舉（plain.mjs）看，不問驗算；找不到是 null
function aimAt(b, aim, atoms, ops, seed) {
  const h = k => hash(seed, 60 + k), one = k => { const [member, s] = atoms[Math.floor(h(k) * atoms.length)]; return { state: { lifecycleId: 'c', member }, in: [s] } }, done = k => ({ happens: { operationId: ops[Math.floor(h(k) * ops.length)], outcome: 'ok' } })
  const see = q => { const p = plain(q, { size: 1 }); return p.skip || p.fails === p.holds ? null : p.holds }
  for (let i = 0; i < 60; i++) {
    const k = i * 5, r = aim.includes('until') ? 1 : h(k), cl = r < 0.3 ? { kind: 'invariant', assert: o('not', o('all', one(k + 1), one(k + 2))) } : r < 0.55 ? { kind: 'reachability', assert: o('all', one(k + 1), one(k + 2)) } : { kind: 'absence', after: h(k + 1) < 0.5 ? done(k + 2) : one(k + 2), ...(aim.includes('until') ? { until: one(k + 3) } : {}), never: h(k + 4) < 0.35 ? done(k + 3) : one(k + 4) }
    const z = [...b, { kind: 'rule', data: { expression: { claims: { c: cl } } } }], mine = see(z)
    if (mine !== null && drops(z, 'c', aim).some(q => see(q) === !mine)) { aimed[aim] = (aimed[aim] ?? 0) + 1; return cl }
  }
  aimed[`${aim} 找不到`] = (aimed[`${aim} 找不到`] ?? 0) + 1
  return null
}
// 合成裡 member 之間的連線：有些事件只有 routes 送得到，所以拿掉 routes、finalMembers、做完的 signal 就走到別的地方
function genWire(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const aim = ['合成 routes 必要', '合成 finalMembers', '合成 做完的 signal', '合成 routes 選填'][seed % 4], end = aim.includes('final') || aim.includes('做完')
  // 一條線走下去，有時繞回來；x 是 routes 送的，y 是操作送的
  const fsm = (id, last, more) => { const n = 2 + ri(2), on = i => ({ [more ? 'y' : i % 2 ? 'y' : 'x']: `s${i + 1}`, ...(more && P(0.6) ? { x: `s${P(0.5) ? i + 1 : 0}` } : {}) }), states = {}; for (let i = 0; i < n; i++) states[`s${i}`] = i < n - 1 ? { on: on(i) } : last ? { type: 'final' } : { on: P(0.5) ? { y: 's0' } : {} }; return { kind: 'fsm', id, initial: 's0', states, emits: { g: { target: `s${1 + ri(n - 1)}` } } } }
  const has = (d, e) => Object.values(d.states).some(q => q.on?.[e]), b = [], w = writer(), c = { key: 'c', kind: 'composition', id: 'c', defs: {}, members: { a: 'A', b: 'B' }, events: {}, routes: [] }, leaf = {}
  if (aim.includes('做完')) { // b 裡面的 p（有時還有 q）都做完，送一次 done 給 a
    const two = P(0.5); leaf.a = fsm('a', false, false); leaf['b.p'] = fsm('p', true, true); leaf['b.q'] = fsm('q', two, true); c.defs = { A: leaf.a, B: { kind: 'composition', id: 'b', defs: { P: leaf['b.p'], Q: leaf['b.q'] }, members: { p: 'P', q: 'Q' }, events: { y: [{ member: 'p', event: 'y' }], z: [{ member: 'q', event: 'y' }] }, finalMembers: two ? ['p', 'q'] : ['p'], emits: { done: { final: true } } } }
    c.events = { ep: [{ member: 'b', event: 'y' }], eq: [{ member: 'b', event: 'z' }], ...(has(leaf.a, 'y') ? { ea: [{ member: 'a', event: 'y' }] } : {}) }; c.routes = [{ from: { member: 'b', signal: 'done' }, to: [{ member: 'a', event: 'x', ...(P(0.7) ? { optional: true } : {}) }] }]
  } else {
    leaf.a = fsm('a', end, true); leaf.b = fsm('b', end && P(0.4), false); c.defs = { A: leaf.a, B: leaf.b }
    c.events = { ea: [{ member: 'a', event: 'y' }], ...(has(leaf.b, 'y') ? { eb: [{ member: 'b', event: 'y' }] } : {}) }
    if (!end || P(0.5)) c.routes = [{ from: { member: 'a', signal: 'g' }, to: [{ member: 'b', event: 'x', ...(aim.includes('必要') || (end && P(0.3)) ? {} : { optional: true }) }] }]; else { delete c.routes; c.events.eb = [{ member: 'b', event: 'x' }] }
    if (end) c.finalMembers = leaf.b.states.s1.type === 'final' || leaf.b.states.s2?.type === 'final' ? pick([['a'], ['a', 'b']]) : ['a']
  }
  b.push({ kind: 'lifecycle', data: c }); w.b.length = 0
  const ops = Object.keys(c.events).map(event => { const key = `go${event}`; w.op(key, [], {}, undefined, { events: [{ lifecycleId: 'c', event, whenUnavailable: 'no' }] }); return key })
  b.push(...w.b)
  const atoms = Object.keys(leaf).flatMap(p => Object.keys(leaf[p].states).map(s => [p, s])), cl = aimAt(b, aim, atoms, ops, seed) ?? { kind: 'reachability', assert: { state: { lifecycleId: 'c', member: pick(atoms)[0] }, in: ['s1'] } }
  return { b: [...b, { kind: 'rule', data: { expression: { claims: { c: cl } } } }], timed: false, kind: cl.kind }
}
function genComp(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const fsm = id => {
    const names = P(0.5) ? ['s0', 's1'] : ['s0', 's1', 's2'], states = {}, end = P(0.5)
    names.forEach((s, i) => { const on = {}; if (!(end && i === names.length - 1)) for (const e of ['x', 'y']) if (P(0.65)) on[e] = pick(names); states[s] = end && i === names.length - 1 ? { type: 'final' } : { on } })
    if (!Object.values(states).some(q => q.on?.x)) states.s0.on.x = 's1'
    return { kind: 'fsm', id, initial: 's0', states, emits: { g: { target: Object.values(states).flatMap(q => Object.values(q.on ?? {}))[0] } } }
  }
  const nest = P(0.3), wired = P(0.45), leaf = { a: fsm('a'), ...(nest ? { 'b.p': fsm('p'), 'b.q': fsm('q') } : { b: fsm('b') }) }, evOf = p => pick(['x', 'y'].filter(e => Object.values(leaf[p].states).some(q => q.on?.[e])))
  const inner = nest ? { x: [{ member: 'p', event: evOf('b.p') }], y: P(0.5) ? [{ member: 'p', event: evOf('b.p') }, { member: 'q', event: evOf('b.q') }] : [{ member: 'q', event: evOf('b.q') }] } : null
  const evB = () => nest ? pick(['x', 'y']) : evOf('b'), events = { ea: [{ member: 'a', event: evOf('a') }], eb: [{ member: 'b', event: evB() }], both: [{ member: 'a', event: evOf('a') }, { member: 'b', event: evB() }] }
  const c = { key: 'c', kind: 'composition', id: 'c', defs: { A: leaf.a, B: nest ? { kind: 'composition', id: 'b', defs: { P: leaf['b.p'], Q: leaf['b.q'] }, members: { p: 'P', q: 'Q' }, events: inner, emits: { g: { member: 'p', signal: 'g' } } } : leaf.b }, members: { a: 'A', b: 'B' }, events }
  if (wired) { if (P(0.7)) c.routes = [{ from: { member: 'a', signal: 'g' }, to: [{ member: 'b', event: evB(), ...(P(0.85) ? { optional: true } : {}) }] }]; const f = ['a', 'b'].filter(k => k === 'a' || !nest).filter(k => Object.values(leaf[k].states).some(q => q.type)); if (f.length && P(0.6)) c.finalMembers = f }
  // 裡面那一層全部做完時送一次 done（{ final: true }），經 routes 送到 a
  const ends = nest && maybe(seed, 40, 0.5) ? ['p', 'q'].filter(k => Object.values(leaf[`b.${k}`].states).some(q => q.type)) : []
  if (ends.length) { const B = c.defs.B; B.finalMembers = ends; B.emits.done = { final: true }; const on = ['x', 'y'].filter(e => Object.values(leaf.a.states).some(q => q.on?.[e])); c.routes = [...c.routes ?? [], { from: { member: 'b', signal: 'done' }, to: [{ member: 'a', event: on[Math.floor(hash(seed, 41) * on.length)], optional: true }] }] }
  const deep = d => d.member === 'b' && nest ? inner[d.event].map(z => [`b.${z.member}`, z.event]) : [[d.member, d.event]], hits = e => events[e].flatMap(deep)
  const paths = Object.keys(leaf), lcOf = p => p === 'a' ? 'a' : p.replace('.', '')
  const st = p => ({ state: { lifecycleId: 'c', member: P(0.5) ? p : p.split('.') }, in: [pick(Object.keys(leaf[p].states))] })
  const b = [{ kind: 'lifecycle', data: c }, { kind: 'noun', data: { key: 'f', type: { type: 'boolean' }, initial: P(0.5), per: { lifecycleId: 'c' } } }, { kind: 'noun', data: { key: 'n', type: { type: 'integer', min: '0', max: '2' }, initial: '0', per: { lifecycleId: 'c' } } }]
  const data = () => pick([() => N('f'), () => o(pick(['lt', 'gte', 'eq']), N('n'), L(1 + ri(2)))])(), rule = (anchor, expression) => b.push({ kind: 'rule', data: { anchors: [anchor], expression } })
  const nops = 2 + ri(2), born = P(0.4), used = new Set(), opn = [], toB = []
  for (let i = 0; i < nops; i++) {
    const key = `op${i}`, evs = P(0.8) ? [pick(Object.keys(events))] : [], set = {}
    if (evs.length && P(0.15)) evs.push(pick(Object.keys(events)))
    evs.forEach(e => used.add(e)); opn.push(key); if (evs.some(e => e !== 'ea')) toB.push(key)
    if (P(0.4)) set.f = P(0.4) ? { op: 'if', condition: st(pick(paths)), then: L(true), else: N('f') } : L(P(0.6))
    if (P(0.4) || (!evs.length && !set.f)) set.n = { op: 'if', condition: o('lt', N('n'), L(2)), then: o('add', N('n'), L(1)), else: pick([N('n'), L(0)]) }
    b.push({ kind: 'operation', data: { key, params: [], outcomes: [{ key: 'ok', kind: 'success', changes: Object.keys(set), events: evs.map(event => ({ lifecycleId: 'c', event, ...(P(0.85) ? { whenUnavailable: 'no' } : {}) })) }, { key: 'no', kind: 'failure', changes: [] }] } })
    if (Object.keys(set).length) rule({ operationId: key, kind: 'effect', outcome: 'ok' }, { effects: [{ outcome: 'ok', set }] })
    // 條件只讀這個操作送不到的 member。有 routes 時從 a 送得到 b
    const hit = new Set(evs.flatMap(hits).map(z => z[0])); if (c.routes && (hit.has('a') || (ends.length && hit.size))) for (const p of paths) hit.add(p)
    const free = paths.filter(p => !hit.has(p))
    if (P(0.6)) { const x = free.length && P(0.6) ? st(pick(free)) : data(); rule({ operationId: key, kind: maybe(seed, 45 + i, 0.3) ? 'permission' : 'condition', outcome: 'no', predicate: `c${i}` }, { predicates: { [`c${i}`]: { predicate: P(0.3) ? o('not', x) : x } } }) }
    if (P(0.35)) rule({ operationId: key, kind: 'mustRun', each: [{ lifecycleId: 'c' }], ...(P(0.3) ? { outcome: 'ok' } : {}) }, {})
  }
  if (born) b.push({ kind: 'operation', data: { key: 'make', params: [], outcomes: [{ key: 'ok', kind: 'success', changes: [], creates: 'c' }] } })
  for (const e of Object.keys(events)) if (!used.has(e) && P(0.3)) rule({ lifecycleId: 'c', event: e, kind: 'condition', predicate: `v${e}` }, { predicates: { [`v${e}`]: { predicate: data() } } })
  const atom = () => P(0.65) ? st(pick(paths)) : P(0.3) ? { happens: { operationId: pick(opn), ...(P(0.6) ? { outcome: 'ok' } : {}) } } : data(), body = () => { const x = atom(), r = rnd(); return r < 0.2 ? o('not', x) : r < 0.6 ? o(pick(['all', 'any']), x, atom()) : x }
  const late = (() => { if (!maybe(seed, 42, 0.5)) return {}; const p = paths[Math.floor(hash(seed, 43) * paths.length)], ss = Object.keys(leaf[p].states); return { until: { state: { lifecycleId: 'c', member: p }, in: [ss[Math.floor(hash(seed, 44) * ss.length)]] } } })() // until 讀 member 的狀態
  const kind = pick(['invariant', 'reachability', 'absence', 'eventually', 'recoverability']), cl = kind === 'absence' ? { kind, after: st(pick(paths)), ...late, never: body() } : { kind, assert: kind === 'invariant' ? o('any', o('not', st(pick(paths))), body()) : body(), ...(['eventually', 'recoverability'].includes(kind) && P(0.6) ? { when: st(pick(paths)) } : {}) }
  // a 停住之後整份就停住（finalMembers），隨機的主張很少碰得到，多問幾次
  const stop = c.finalMembers?.includes('a') && toB.length && P(0.7) ? { state: { lifecycleId: 'c', member: 'a' }, in: Object.entries(leaf.a.states).filter(q => q[1].type).map(q => q[0]) } : null, did = { happens: { operationId: pick(toB.length ? toB : opn), outcome: 'ok' } }
  let ask = !stop ? { kind, cl } : P(0.5) ? { kind: 'absence', cl: { kind: 'absence', after: stop, never: did } } : { kind: 'reachability', cl: { kind: 'reachability', assert: o('all', stop, did) } }
  // 隨機的主張多半和合成的寫法無關，有時換一個問法
  if (maybe(seed, 50, 0.5)) { const aims = ['讀 member 的狀態（主張 until）', ...(nest ? ['合成 巢狀'] : []), ...(b.some(x => x.data.expression?.effects && JSON.stringify(x).includes('"member"')) ? ['讀 member 的狀態（effect）', '讀 member 的狀態（effect）'] : []), ...((c.routes ?? []).some(r => r.to.some(t => t.optional)) ? ['合成 routes 選填'] : [])], cl = aimAt(b, aims[Math.floor(hash(seed, 51) * aims.length)], paths.flatMap(p => Object.keys(leaf[p].states).map(s => [p, s])), opn, seed); if (cl) ask = { kind: cl.kind, cl } }
  b.push({ kind: 'rule', data: { expression: { claims: { c: ask.cl } } } })
  // 拆開的寫法：沒有操作觸發的事件只送到一個 member 時才拆得開；routes、finalMembers 拆不開
  let split = null
  if (!c.routes && !c.finalMembers && Object.keys(events).every(e => used.has(e) || (hits(e).length === 1 && !Object.keys(events).some(z => z !== e && hits(z).some(h => h.join() === hits(e)[0].join()))))) {
    const main = lcOf('a'), go = x => {
      if (Array.isArray(x)) return x.map(go)
      if (x === null || typeof x !== 'object') return x
      if (x.state) return { state: { lifecycleId: lcOf([x.state.member].flat().join('.')) }, in: x.in }
      const y = Object.fromEntries(Object.entries(x).map(([k, v]) => [k, k === 'lifecycleId' ? main : k === 'creates' ? main : go(v)]))
      if (x.events) y.events = x.events.flatMap(e => hits(e.event).map(([p, event]) => ({ ...e, lifecycleId: lcOf(p), event })))
      if (x.lifecycleId && x.event && x.kind) { const [[p, event]] = hits(x.event); return { ...y, lifecycleId: lcOf(p), event } }
      return y
    }
    split = [...paths.map(p => ({ kind: 'lifecycle', data: { key: lcOf(p), initial: 's0', states: leaf[p].states, ...(p === 'a' ? {} : { per: { lifecycleId: main } }) } })), ...go(b.slice(1))]
    // 沒有操作觸發、member 自己的事件在合成裡沒有公開：拆開之後不能變成環境事件，拿掉
    const pub = new Set(Object.keys(events).flatMap(hits).map(([p, e]) => `${p} ${e}`))
    for (const p of paths) { const z = split.find(q => q.data.key === lcOf(p)).data; z.states = Object.fromEntries(Object.entries(z.states).map(([s, q]) => [s, { ...q, on: Object.fromEntries(Object.entries(q.on ?? {}).filter(([e]) => pub.has(`${p} ${e}`))) }])) }
  }
  return { b, timed: false, kind: ask.kind, split }
}
// 文字的 pattern、maxLength（17 章 §1.5、§5.1，D564 (4)(5)）：兩三個文字名詞，型別各自選一種寫法，用參數、別的名詞或寫死的值存進去。
// 短字全部列出來，用 JavaScript 的 RegExp 判斷合不合，照文字另外走一次（want），不經過驗算的程式
const TEXTS = [{}, { pattern: '[a-b][0-9]' }, { pattern: '[ab]+' }, { pattern: '[ab0-9]*' }, { maxLength: 2 }, { pattern: 'a|b1' }, { pattern: '[0-9a-f]{40}|b' }, { pattern: '(a|b)\\d?', maxLength: 1 }]
const SHORT = (() => { const all = ['']; for (let i = 0; i < all.length; i++) if (all[i].length < 3) for (const c of 'ab1-') all.push(all[i] + c); return [...all, 'a0', 'b0', 'a'.repeat(40), 'b1'.repeat(20), 'f'.repeat(40)] })() // a0、b0：兩個字的樣式不只 a1、b1；最後三個給 40 個字的樣式用
function genText(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const okT = (t, v) => (t.pattern === undefined || new RegExp(`^(?:${t.pattern})$`, 'u').test(v)) && (t.maxLength === undefined || v.length <= t.maxLength), same = (p, q) => p.pattern === q.pattern && p.maxLength === q.maxLength
  const kinds = [pick(TEXTS), pick(TEXTS)], b = [], words = t => SHORT.filter(v => okT(t, v)), some = ['a', 'b', 'a1', 'b1', 'ab', '-', 'abb'], sys = { per: 'system' }
  const cells = ['m0', 'm1', ...(P(0.4) ? ['m2'] : [])].map(key => { const t = pick(kinds); return { key, t, init: pick(words(t).slice(0, 5)) } }), args = ['p0', 'p1'].map(key => ({ key, t: pick(kinds) }))
  for (const c of cells) b.push({ kind: 'noun', data: { key: c.key, type: { type: 'text', ...c.t }, initial: c.init, ...sys } })
  for (const a of args) b.push({ kind: 'noun', data: { key: a.key, type: { type: 'text', ...a.t } } })
  const atom = from => { const x = pick(from), y = P(0.6) ? null : pick(from), v = pick(some), op = pick(['eq', 'neq']), bad = y && !same(x.t, y.t)
    return { x: o(op, N(x.key), y ? N(y.key) : L(v)), f: e => bad ? null : (e[x.key] === (y ? e[y.key] : v)) === (op === 'eq') } }
  const mix = from => { const p = atom(from); if (P(0.5)) return p; const q = atom(from), how = pick(['all', 'any']), stop = how === 'any'; return { x: o(how, p.x, q.x), f: e => { const v = p.f(e); return v === null || v === stop ? v : q.f(e) } } }
  const ops = []
  for (let i = 0; i < 1 + ri(3); i++) {
    const params = args.filter(() => P(0.6)), first = pick(cells), tos = [first, ...(P(0.35) ? [pick(cells.filter(c => c !== first))] : [])], guard = P(0.5) ? mix([...params, ...cells]) : null
    const sets = tos.map(to => { const from = pick([...params, ...cells.filter(c => c !== to), null]); return { to, from, v: pick(some) } })
    ops.push({ key: `op${i}`, params, sets, guard })
    b.push({ kind: 'operation', data: { key: `op${i}`, params: params.map(p => p.key), outcomes: [{ key: 'ok', kind: 'success', changes: tos.map(c => c.key) }, { key: 'no', kind: 'failure', changes: [] }] } })
    b.push({ kind: 'rule', data: { anchors: [{ operationId: `op${i}`, kind: 'effect', outcome: 'ok' }, ...(guard ? [{ operationId: `op${i}`, kind: 'condition', outcome: 'no', predicate: `g${i}` }] : [])], expression: { effects: [{ outcome: 'ok', set: Object.fromEntries(sets.map(z => [z.to.key, z.from ? N(z.from.key) : L(z.v)])) }], ...(guard ? { predicates: { [`g${i}`]: { predicate: guard.x } } } : {}) } } })
  }
  const body = mix(cells), start = Object.fromEntries(cells.map(c => [c.key, c.init])), key = e => JSON.stringify(cells.map(c => e[c.key]))
  b.push({ kind: 'rule', data: { expression: { claims: { c: { kind: 'invariant', assert: body.x } } } } })
  // 哪些相關（§6）：主張讀到的（第 1 點），改得到它的操作的條件（第 3 點）和相關名詞的 effect 讀到的（第 4 點），相關的操作可能弄成不合型別的名詞（第 5 點）
  const reads = x => cells.filter(c => JSON.stringify(x ?? null).includes(`"noun":"${c.key}"`)).map(c => c.key), used = new Set(reads(body.x))
  const mayBad = z => z.from ? !same(z.from.t, z.to.t) && words(z.from.t).some(v => !okT(z.to.t, v)) : !okT(z.to.t, z.v), on = q => q.sets.some(z => used.has(z.to.key))
  for (let n = -1; n !== used.size;) { n = used.size; for (const q of ops.filter(on)) { reads(q.guard?.x).forEach(k => used.add(k)); for (const z of q.sets) { if (mayBad(z)) used.add(z.to.key); if (used.has(z.to.key) && cells.includes(z.from)) used.add(z.from.key) } } }
  const live = ops.filter(on), pool = new Map(args.map(a => [a.key, words(a.t)]))
  let sureBad = false, doubt = false, n = 0
  const seen = new Map([[key(start), [start, true]]]), todo = [[start, true]]
  let work = 0 // 太大的不比（want 是 null）
  while (todo.length && work < 1e6) {
    const [e, sure] = todo.pop(), v = body.f(e); n++
    if (v === false && sure) sureBad = true; else if (v !== true) doubt = true
    for (const q of live) {
      const [A, B2] = q.params.filter(p => q.sets.some(z => z.from === p && used.has(z.to.key)) || JSON.stringify(q.guard?.x ?? null).includes(`"${p.key}"`)), one = A ? pool.get(A.key) : [''], two = B2 ? pool.get(B2.key) : ['']
      work += one.length * two.length
      for (const x of one) for (const y of two) {
        const c = { ...e, ...(A ? { [A.key]: x } : {}), ...(B2 ? { [B2.key]: y } : {}) }, g = q.guard ? q.guard.f(c) : true
        if (g === false) continue
        const to = { ...e }
        for (const z of q.sets) if (used.has(z.to.key)) to[z.to.key] = z.from ? c[z.from.key] : z.v
        if (q.sets.some(z => used.has(z.to.key) && !okT(z.to.t, to[z.to.key]))) { doubt = true; continue }
        const s = sure && g === true, k = key(to), old = seen.get(k)
        if (old && (old[1] || !s)) continue
        seen.set(k, [to, s]); todo.push([to, s])
      }
    }
  }
  return { b, timed: false, kind: 'invariant', want: todo.length ? null : sureBad ? 'fails' : doubt ? 'unfinished' : 'holds' }
}
// 同一份規格，文字全部換成同一種寫法，結論要相同：用不完的樣式、只有有限個但是用不完的
const swapText = (b, x) => JSON.parse(JSON.stringify(b), (k, v) => v !== null && typeof v === 'object' && v.type === 'text' && v.value === undefined && v.pattern === undefined && v.maxLength === undefined ? { ...v, ...x } : v)
// 列舉換成值剛好相同的樣式，結論要相同。換了之後兩邊寫法不同的比較會變成不知道，那種不比
const swapEnum = b => { let n = 0; const to = JSON.parse(JSON.stringify(b), (k, v) => { if (v === null || typeof v !== 'object' || v.type !== 'enum' || !Array.isArray(v.values) || !v.values.every(x => /^[A-Za-z0-9]+$/.test(x))) return v; n++; const { values, ...rest } = v; return { ...rest, type: 'text', pattern: values.join('|') } }); return n && !new internals.Shape(to).unlike().size ? to : null }
// 引用另一個 Predicate、boolean 的欄位、沒有識別欄位的清單、until 讀狀態和 member。照 17 章的文字另外走一次（want），不經過驗算的程式。
// 每一個運算式同時做出 JSON 和一個 JavaScript 的函式（true、false，不知道是 null）；引用只換 JSON，函式照舊，所以引用讀錯就會不一樣。
// 後來加的變化（maybe）：o 是文字；有一個 fixed 的 enum（mode，每一種值各算一次）；M 的每一筆有一個指到 L 的 ref
function genRefs(seed, more = 0) { // more：清單多放幾筆再算一次（eased 用）
  const all = (maybe(seed, 1, 0.35) ? ['X', 'Y'] : ['']).map(mode => refsOf(seed, more, mode)), { kind, b, r } = all[0], ws = all.map(z => z.want), sure = kind === 'reachability' ? 'holds' : 'fails'
  if (all[1] && JSON.stringify(b) !== JSON.stringify(all[1].b)) throw new Error('兩種設定的規格不同')
  let want = ws.includes(sure) ? sure : ws.includes(null) ? null : ws.includes('unfinished') ? 'unfinished' : ws[0] // 起始值每一種各走一次；reachability 有一種走得到就好
  const bigger = want === 'unfinished' && !more && all.every(z => z.want !== 'unfinished' || z.eased) ? () => [1, 2].map(n => genRefs(seed, n).want) : undefined
  if (bigger) want = null
  return { b, timed: false, kind, want, bigger, r, seenForms: true }
}
function refsOf(seed, more, mode) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const b = [], lc = P(0.55), comp = lc && P(0.6), sys = lc ? { per: { lifecycleId: 'c' } } : { per: 'system' }, useL = P(0.5), useM = P(0.6), cap = { L: 1 + ri(2), M: 1 + ri(3) }, IDS = ['i1', 'i2', 'i3'].slice(0, 2 + ri(2))
  const Bo = { type: 'boolean' }, IdT = { type: 'enum', values: IDS }, Kt = { type: 'enum', values: ['X', 'Y'] }, noun = (key, type, x = {}) => b.push({ kind: 'noun', data: { key, type, ...x } }), en = v => lit('enum', v)
  const e0 = { b0: P(0.5), b1: P(0.5), o: P(0.6) ? '' : pick(['X', 'Y']), L: useL && P(0.4) ? [{ id: 'i1', k: P(0.5) }] : [], M: useM && P(0.5) ? Array(1 + ri(2)).fill({ k: P(0.5), t: pick(['X', 'Y']) }) : [], p: 's0', q: 's0' }
  const textO = maybe(seed, 2, 0.4), link = useL && useM && maybe(seed, 3, 0.55), eo = v => textO ? lit('text', v) : en(v), Q = (field, of = 'q') => ({ field, of })
  if (link) e0.M = e0.L.length ? e0.M.map(r => ({ ...r, s: 'i1' })) : []
  for (const l of ['L', 'M']) cap[l] = Math.max(cap[l], e0[l].length + 1) + more // 筆數至少比起始清單多一筆（§5.1）
  if (mode) { e0.mode = mode; noun('mode', Kt, { outside: 'fixed', per: 'system' }) }
  if (link) noun('l', { type: 'ref', list: 'L' })
  for (const k of ['b0', 'b1']) noun(k, Bo, { initial: e0[k], ...sys })
  noun('o', { ...(textO ? { type: 'text' } : Kt), optional: true }, { initial: e0.o || null, ...sys }); noun('v', Bo); noun('id', IdT); noun('t', Kt)
  if (useL) noun('L', { type: 'list', identity: 'id', ...(P(0.2) ? { ordered: true } : {}), fields: { id: IdT, k: Bo } }, { initial: e0.L, ...sys })
  if (useM) noun('M', { type: 'list', ...(P(0.2) ? { ordered: true } : {}), fields: { k: Bo, t: Kt, ...(link ? { s: { type: 'ref', list: 'L' } } : {}) } }, { initial: e0.M, ...sys })
  // Lifecycle：兩份各自的狀態；不是合成的只有 p
  const fsm = () => { const names = ['s0', 's1', 's2'].slice(0, 2 + ri(2)), on = Object.fromEntries(names.map(s => [s, P(0.75) ? pick(names) : null])); if (!on.s0) on.s0 = 's1'; return { names, on } }
  const m = { p: fsm(), q: fsm() }, evs = !lc ? {} : comp ? { ep: ['p'], eq: ['q'], ...(P(0.5) ? { both: ['p', 'q'] } : {}) } : { ep: ['p'] }
  const states = k => Object.fromEntries(m[k].names.map(s => [s, { on: m[k].on[s] ? { x: m[k].on[s] } : {} }]))
  if (comp) b.push({ kind: 'lifecycle', data: { key: 'c', kind: 'composition', id: 'c', defs: { P: { kind: 'fsm', id: 'p', initial: 's0', states: states('p') }, Q: { kind: 'fsm', id: 'q', initial: 's0', states: states('q') } }, members: { p: 'P', q: 'Q' }, events: Object.fromEntries(Object.entries(evs).map(([k, to]) => [k, to.map(member => ({ member, event: 'x' }))])) } })
  else if (lc) b.push({ kind: 'lifecycle', data: { key: 'c', initial: 's0', states: Object.fromEntries(Object.entries(states('p')).map(([s, z]) => [s, { on: z.on.x ? { ep: z.on.x } : {} }])) } })
  const fire = (e, ev) => evs[ev].every(k => m[k].on[e[k]]) ? Object.fromEntries(evs[ev].map(k => [k, m[k].on[e[k]]])) : null
  // 運算式：x 是 JSON，f(e, 這一筆)，rd 讀到什麼，cnt 裡面拿筆數去比的
  const mk = (x, f, rd = [], cnt = []) => ({ x, f, rd, cnt }), join = zs => [zs.flatMap(z => z.rd), zs.flatMap(z => z.cnt)], preds = {}, closed = []
  const both = (how, a, c) => mk(o(how, a.x, c.x), (e, r) => { const v = a.f(e, r); return v === (how === 'any') || v === null ? v : c.f(e, r) }, ...join([a, c])), neg = a => mk(o('not', a.x), (e, r) => { const v = a.f(e, r); return v === null ? v : !v }, a.rd, a.cnt)
  const name = z => { const k = `r${Object.keys(preds).length}`; preds[k] = z.x; const y = mk({ predicate: k }, e => z.f(e), z.rd, z.cnt); closed.push(y); return y }
  // how：safe 不讀沒有值的；happens 主張才有；params 這個操作的參數
  const atom = h => pick([
    () => { const k = pick(['b0', 'b1', ...(h.params?.includes('v') ? ['v'] : [])]); return P(0.5) ? mk(N(k), e => e[k], [k]) : (() => { const v = P(0.5), op = pick(['eq', 'neq']); return mk(o(op, N(k), L(v)), e => (e[k] === v) === (op === 'eq'), [k]) })() },
    ...(h.safe ? [] : [() => mk(o('isPresent', N('o')), e => e.o !== '', ['o']), () => { const v = pick(['X', 'Y']), y = mk(o('eq', N('o'), eo(v)), e => e.o === '' ? null : e.o === v, ['o']); return P(0.7) ? both('all', mk(o('isPresent', N('o')), e => e.o !== '', ['o']), y) : y }]),
    ...(useL || useM ? [() => list(h), () => list(h), () => size(h)] : []),
    ...(mode ? [() => { const v = pick(['X', 'Y']), op = pick(['eq', 'neq']); return mk(o(op, N('mode'), en(v)), e => (e.mode === v) === (op === 'eq'), ['mode']) }] : []),
    ...(lc ? [() => { const k = comp ? pick(['p', 'q']) : 'p', s = pick(m[k].names); return mk({ state: { lifecycleId: 'c', ...(comp ? { member: P(0.5) ? k : [k] } : {}) }, in: [s] }, e => e[k] === s, ['c']) }] : []),
    ...(h.happens ? [() => { const k = pick(h.happens), out = P(0.7) ? pick(['ok', 'no']) : undefined; return mk({ happens: { operationId: k, ...(out ? { outcome: out } : {}) } }, e => !!e.act && e.act.op === k && (!out || e.act.out === out), [`op ${k}`]) }] : []),
  ])()
  const row = (l, h) => { const z = pick([() => mk(F('k'), (e, r) => r.k), () => { const v = P(0.5), op = pick(['eq', 'neq']); return mk(o(op, F('k'), L(v)), (e, r) => (r.k === v) === (op === 'eq')) }, () => { const k = pick(['b0', 'b1']), op = pick(['eq', 'neq']); return mk(o(op, F('k'), N(k)), (e, r) => (r.k === e[k]) === (op === 'eq'), [k]) },
    () => { const [f, v] = l === 'L' ? ['id', pick(IDS)] : ['t', pick(['X', 'Y'])]; return mk(o('eq', F(f), en(v)), (e, r) => r[f] === v) }, ...(l === 'L' && h.params?.includes('id') ? [() => mk(o('eq', F('id'), N('id')), (e, r) => r.id === e.id, ['id'])] : []),
      ...(link && l === 'M' ? [() => { const v = pick(IDS); return mk(o('eq', F('s'), en(v)), (e, r) => r.s === v) }, () => mk({ op: 'exists', list: 'L', as: 'q', holds: o('all', o('eq', Q('id'), F('s')), Q('k')) }, (e, r) => e.L.some(q => q.id === r.s && q.k), ['L']), ...(h.params?.includes('l') ? [() => mk(o('eq', F('s'), N('l')), (e, r) => r.s === e.l, ['l'])] : [])] : []),
      ...(link && l === 'L' ? [() => mk({ op: 'exists', list: 'M', as: 'q', holds: o('eq', Q('s'), F('id')) }, (e, r) => e.M.some(q => q.s === r.id), ['M'])] : []), ...(closed.length && !h.safe ? [() => pick(closed)] : [])])()
    return P(0.2) ? neg(z) : P(0.25) ? both(pick(['all', 'any']), z, row(l, h)) : z }
  const which = () => pick([...(useL ? ['L'] : []), ...(useM ? ['M'] : [])])
  const list = h => { const l = which(), z = P(0.15) ? null : row(l, h), op = z && P(0.4) ? 'forall' : 'exists'; return mk({ op, list: l, as: 'r', ...(z ? { holds: z.x } : {}) }, e => { const vs = e[l].map(r => z ? z.f(e, r) : true); return vs.includes(null) ? null : op === 'exists' ? vs.includes(true) : !vs.includes(false) }, [l, ...(z?.rd ?? [])], z?.cnt) }
  const size = h => { const l = which(), z = P(0.5) ? row(l, { ...h, safe: true }) : null, op = pick(['lt', 'lte', 'gt', 'gte', 'eq', 'neq']), k = ri(3), n = e => e[l].filter(r => !z || z.f(e, r)).length, CM = { lt: (x, y) => x < y, lte: (x, y) => x <= y, gt: (x, y) => x > y, gte: (x, y) => x >= y, eq: (x, y) => x === y, neq: (x, y) => x !== y }
    return mk(o(op, { op: 'count', list: l, as: 'r', ...(z ? { where: z.x } : {}) }, L(k)), e => CM[op](n(e), k), [l, ...(z?.rd ?? [])], [{ l, met: e => n(e) === k, is: e => CM[op](n(e), k) }]) }
  // 有一部分包成 Predicate 再引用；已經有的也拿來用（主張和別的操作共用同一個）
  const expr = (h, d = 2) => { if (closed.length && P(0.3) && !h.safe) return pick(closed); const r = rnd(), z = d === 0 || r < 0.4 ? atom(h) : r < 0.6 ? neg(expr(h, d - 1)) : both(pick(['all', 'any']), expr(h, d - 1), expr(h, d - 1)); const open = JSON.stringify(z.x); return P(0.35) && !h.safe && !/"happens"|"noun":"(v|id|t)"/.test(open) ? name(z) : z }
  const ops = [], nops = 2 + ri(2), KP = { v: [true, false], id: IDS, t: ['X', 'Y'], b1: [true, false] }
  for (let i = 0; i < nops; i++) {
    const params = [...(P(0.4) ? ['v'] : []), ...(P(0.12) ? ['b1'] : [])], sets = [], h = { params }, bool = () => { const z = pick([() => { const v = P(0.5); return mk(L(v), () => v) }, ...(params.includes('v') ? [() => mk(N('v'), e => e.v, ['v'])] : []), () => { const q = atom({ safe: true, params }), v = P(0.5); return mk({ op: 'if', condition: q.x, then: L(v), else: L(!v) }, e => q.f(e) === v, q.rd) }])(); return z }
    const kinds = ['b', 'o', ...(useL ? ['La', 'La', 'Lc', 'Lr'] : []), ...(useM ? ['Ma', 'Ma', 'Mc', 'Mr'] : []), ...(lc ? ['none'] : [])], kind = pick(kinds); let guard = null
    const set = (n, x, f, rd, adds) => sets.push({ n, x, f, rd, adds }), ed = (l, how) => { // 改清單：一次一種
      if (l === 'L' && how !== 'r' && !params.includes('id')) params.push('id'); if (l === 'L' && how === 'r' && P(0.6) && !params.includes('id')) params.push('id')
      if (l === 'M' && how === 'a' && P(0.5)) params.push('t')
      if (link && l === 'M' && how === 'a') params.push('l')
      const v = bool()
      if (how === 'a') { const t = params.includes('t') ? mk(N('t'), e => e.t, ['t']) : (() => { const q = pick(['X', 'Y']); return mk(en(q), () => q) })(); return set(l, { edit: { add: [{ record: l === 'L' ? { id: N('id'), k: v.x } : { k: v.x, t: t.x, ...(link ? { s: N('l') } : {}) } }] } }, e => [...e[l], l === 'L' ? { id: e.id, k: v.f(e) } : { k: v.f(e), t: t.f(e), ...(link ? { s: e.l } : {}) }], [l, ...v.rd, 'id', ...t.rd], 1) }
      const w = P(0.15) ? null : row(l, { safe: true, params })
      if (how === 'r') return set(l, { edit: { remove: { as: 'r', ...(w ? { where: w.x } : {}) } } }, e => e[l].filter(r => w && !w.f(e, r)), [l, ...(w?.rd ?? [])], 0)
      const flip = P(0.4); set(l, { edit: { change: { as: 'r', ...(w ? { where: w.x } : {}), set: { k: flip ? { op: 'if', condition: F('k'), then: L(false), else: L(true) } : v.x } } } }, e => e[l].map(r => w && !w.f(e, r) ? r : { ...r, k: flip ? !r.k : v.f(e) }), [l, ...(flip ? [] : v.rd), ...(w?.rd ?? [])], 0) }
    if (kind === 'b' || P(0.25)) { const k = pick(['b0', 'b1']), z = k === 'b1' && params.includes('b1') ? mk(N('b1'), e => e.b1, ['b1']) : bool(); set(k, z.x, z.f, z.rd, 0) }
    if (kind === 'o') { const q = pick(['', 'X', 'Y']); set('o', q ? eo(q) : { absent: true }, () => q, [], 0) }
    if (kind.length === 2) ed(kind[0], kind[1])
    if (kind === 'La' && P(0.75)) { const y = mk({ op: 'exists', list: 'L', as: 'r', holds: o('eq', F('id'), N('id')) }, e => e.L.some(r => r.id === e.id), ['L']); guard = neg(y) }
    else if (link && kind === 'Lr' && maybe(seed, 50 + i, 0.75)) guard = neg(mk({ op: 'exists', list: 'M', as: 'r' }, e => e.M.length > 0, ['M'])) // 還有人指到時不移除，不然會走到不合型別
    else if (P(0.55)) guard = expr({ params })
    const ev = lc && !guard?.rd.includes('c') && (kind === 'none' || P(0.35)) ? pick(Object.keys(evs)) : null, table = guard && P(0.25), key = `op${i}`
    let g = null
    if (guard) { g = guard.x.predicate; if (!g) { g = `g${i}`; preds[g] = guard.x } else if (P(0.5) && !table) { preds[`g${i}`] = { predicate: g }; g = `g${i}` } } // 有時整條條件就是一個引用
    ops.push({ key, params, sets, guard, ev })
    b.push({ kind: 'operation', data: { key, params, outcomes: [{ key: 'ok', kind: 'success', changes: sets.map(z => z.n), ...(ev ? { events: [{ lifecycleId: 'c', event: ev, whenUnavailable: 'no' }] } : {}) }, { key: 'no', kind: 'failure', changes: [] }] } })
    if (sets.length) b.push({ kind: 'rule', data: { anchors: [{ operationId: key, kind: 'effect', outcome: 'ok' }], expression: { effects: [{ outcome: 'ok', set: Object.fromEntries(sets.map(z => [z.n, z.x])) }] } } })
    if (guard) b.push({ kind: 'rule', data: table ? { anchors: [{ operationId: key, kind: 'condition' }], decisionTable: { key: `d${i}`, inputs: [g], rules: [{ when: { [g]: true }, then: { result: 'ok' } }, { when: { [g]: false }, then: { result: 'no' } }] } } : { anchors: [{ operationId: key, kind: maybe(seed, 20 + i, 0.35) ? 'permission' : 'condition', outcome: 'no', predicate: g }], expression: {} } })
  }
  const h = { happens: ops.map(q => q.key) }, kind = pick(['invariant', 'invariant', 'absence', 'absence', 'absence', 'reachability', 'recoverability', 'eventually']), part = {}
  if (kind === 'absence') { part.after = expr(h, 1); if (P(0.8)) part.until = P(0.2) ? both('any', expr(h, 0), mk(o('eq', N('o'), en('X')), e => e.o === '' ? null : e.o === 'X', ['o'])) : expr(h, 1); part.never = expr(h, 1) } else { part.assert = expr(h); if (['recoverability', 'eventually'].includes(kind) && P(0.7)) part.when = expr(h, 1) }
  b.push({ kind: 'rule', data: { expression: { predicates: Object.fromEntries(Object.entries(preds).map(([k, x]) => [k, { predicate: x }])) } } })
  b.push({ kind: 'rule', data: { expression: { claims: { c: { kind, ...Object.fromEntries(Object.entries(part).map(([k, z]) => [k, z.x])) } } } } })
  // 哪些相關（§6）
  const used = new Set(Object.values(part).flatMap(z => z.rd)), P0 = new Set(['v', 'id', 't', 'l']), rel = new Set()
  for (let n = -1; n !== used.size + rel.size;) { n = used.size + rel.size
    for (const q of ops) { if (!(used.has(`op ${q.key}`) || q.sets.some(z => used.has(z.n)) || (q.ev && used.has('c')))) continue
      rel.add(q); if (q.params.includes('l')) { used.add('L'); if (lc) used.add('M') } // 存進 M 的可能指不到（§6 第 5 點）
      if (link && q.sets.some(z => z.n === 'L' && z.x.edit.remove)) used.add('M') // ref 的參數要看現在有哪幾筆；移除一筆，指到它的就不合型別
      const see = k => { if (!P0.has(k) && !q.params.includes(k)) used.add(k) }; q.guard?.rd.forEach(see); if (q.ev) used.add('c'); for (const z of q.sets) if (used.has(z.n) || (z.n === 'L' && z.adds)) { used.add(z.n); z.rd.forEach(see) } }
    if (link && used.has('M')) used.add('L') }
  if ([...rel].some(q => q.params.includes('b1') && q.guard?.rd.includes('b1')) || ops.some(q => q.params.includes('b1') && q.sets.some(z => z.n !== 'b1' && z.rd.includes('b1')))) used.add('b1') // 同名的參數：有沒有放不影響，放著
  const env = Object.keys(evs).filter(ev => !ops.some(q => q.ev === ev)), blocked = new Set(), blocks = [], key = e => JSON.stringify([e.b0, e.b1, e.o, e.L, [...e.M].map(r => JSON.stringify(r)).sort(), e.p, e.q, e.act ?? null])
  const start = { ...e0, act: null }; for (const k of ['b0', 'b1']) if (!used.has(k)) start[k] = e0[k]
  // 清單屬於主體，呼叫的人給的 l 又存進 M：給的可能是別的主體那一份的。自己這一份找不到時，做完不知道會變成什麼（§1.5，D575 (1)）
  const afar = q => lc && link && used.has('M') && q.params.includes('l')
  const steps = e => { // [下一個, 確定嗎]；'broken' 是不知道會變成什麼
    const clean = { ...e, act: null }, out = [[clean, true]]
    if (used.has('c')) for (const ev of env) { const to = fire(e, ev); if (to) out.push([{ ...clean, ...to }, true]) }
    for (const q of rel) for (const vs of q.params.reduce((a, k) => a.flatMap(x => (k === 'l' ? afar(q) ? IDS : e.L.map(r => r.id) : KP[k]).map(v => ({ ...x, [k]: v }))), [{}])) {
      const c = { ...e, act: null, ...vs }, g = q.guard ? q.guard.f(c) : true, no = { ...e, act: { op: q.key, out: 'no' } }
      if (afar(q) && !e.L.some(r => r.id === vs.l)) { if (g !== false && (!q.ev || fire(e, q.ev))) out.push(['broken', false]); if (g !== true || (q.ev && !fire(e, q.ev))) out.push([no, false]); continue }
      if (g !== true) out.push([no, g === false])
      if (g === false) continue
      const to = q.ev ? fire(e, q.ev) : {}
      if (!to) { out.push([no, g === true]); continue }
      const n = { ...e, ...to, act: { op: q.key, out: 'ok' } }; let over = false, bad = false
      for (const z of q.sets) if (used.has(z.n)) { n[z.n] = z.f(c); if ('LM'.includes(z.n) && n[z.n].length > cap[z.n]) { over = true; blocked.add(z.n) } else if (z.n === 'L' && new Set(n.L.map(r => r.id)).size < n.L.length) bad = true }
      const loose = link && used.has('M') && n.M.some(r => !n.L.some(y => y.id === r.s)); bad ||= loose
      if (over) { blocks.push({ q, e, n, lost: loose || new Set(n.L.map(r => r.id)).size < n.L.length }); continue } // lost：做完識別值重複，看不出會不會翻面
      // L 少了一筆，別的主體的 M 可能指到它：多算一步，兩步都只算可能（§1.5，D573 (2)、(3)）
      const others = lc && link && used.has('M') && (e0.M.length || ops.some(q => q.sets.some(z => z.n === 'M'))) && e.L.some(r => !n.L.some(y => y.id === r.id))
      if (others && !bad) out.push(['broken', false])
      out.push(bad ? ['broken', false] : [n, g === true && !others])
    }
    return out
  }
  const nodes = new Map(), at = (e, sure) => { const k = key(e), z = nodes.get(k); if (!z) { const y = { e, sure, id: k }; nodes.set(k, y); return [y, true] } const up = sure && !z.sure; if (up) z.sure = true; return [z, up] }
  const todo = [at(start, true)[0]]; let broken = false
  while (todo.length && nodes.size < 3000) { const z = todo.pop(); z.to = []; for (const [n, s] of steps(z.e)) { if (n === 'broken') { broken = true; z.broken = true; continue } const [y, fresh] = at(n, z.sure && s); z.to.push([y, s]); if (fresh) todo.push(y) } }
  if (todo.length) return { b, timed: false, kind, want: null, r: { size: { L: cap.L, M: cap.M }, maxStates: 5000 } }
  const all = [...nodes.values()], val = (z, k) => part[k] ? part[k].f(z.e) : k === 'when', cnts = Object.entries(part).filter(([k]) => ['assert', 'never'].includes(k)).flatMap(([, z]) => z.cnt)
  // 會改到那份清單的操作，一路往上算（條件和存進去的讀到的，由誰改）：D571 (1)、(2)。差一步就翻面的當成沒有碰到：(3)
  const above = l => { const on = new Set([l]), mine = q => q.sets.some(y => on.has(y.n)) || (q.ev && on.has('c')); for (let n = -1; n !== on.size;) { n = on.size; for (const q of rel) if (mine(q)) for (const k of [...q.guard?.rd ?? [], ...q.sets.flatMap(y => on.has(y.n) ? y.rd : []), ...(q.ev ? ['c'] : [])]) if (!P0.has(k)) on.add(k) } return blocks.filter(x => mine(x.q)) }
  const stops = new Map(cnts.map(c => [c, above(c.l)])), flip = c => stops.get(c).some(x => x.lost || c.is(x.e) !== c.is(x.n))
  const lack = (c, turn) => (turn || stops.get(c).length) && (turn || !all.some(z => c.met(z.e) && !stops.get(c).some(x => key({ ...x.e, act: null }) === key({ ...z.e, act: null })) && z.e[c.l].length + (Math.max(0, ...[...rel].flatMap(q => q.sets.filter(y => y.n === c.l).map(y => y.adds)))) <= cap[c.l]))
  const short = cnts.some(c => lack(c, flip(c))), eased = short && !cnts.some(c => lack(c, false)) // eased：只因為差一步就翻面。放大重走之後可以說成立（D584 (1)），主迴圈多放幾筆再算一次來比
  const grow = (from, ok) => { const s = new Set(from), t = [...s]; while (t.length) for (const y of ok(t.pop())) if (!s.has(y)) { s.add(y); t.push(y) } return s }
  let want
  if (kind === 'invariant') want = all.some(z => z.sure && val(z, 'assert') === false) ? 'fails' : broken || short || all.some(z => val(z, 'assert') !== true) ? 'unfinished' : 'holds'
  if (kind === 'reachability') want = all.some(z => z.sure && val(z, 'assert') === true) ? 'holds' : broken || blocked.size || all.some(z => val(z, 'assert') !== false) ? 'unfinished' : 'fails'
  if (kind === 'absence') { // 走法加上「現在在看嗎」：2 確定在看、1 可能、0 沒有
    const seen = new Set(), t = []; let bad = false, doubt = broken; const push = (z, sure, sc) => { const k = `${z.id} ${sure} ${sc}`; if (!seen.has(k)) { seen.add(k); t.push([z, sure, sc]) } }, open = (z, sure, sc) => { // 這個時刻的 after：當下就看一次 never，剛做的事當成「沒有」
      const a = val(z, 'after'); if (a === null) doubt = true; if (a !== false) { // 看到的條件不知道，就不說成立（D570 (5)）
        const v = part.never.f({ ...z.e, act: null }); if (a === true && v === true && sure) bad = true; else if (v !== false) doubt = true }
      push(z, sure, a === true ? 2 : a === null ? Math.max(sc, 1) : sc) }
    open(all[0], true, 0)
    while (t.length) { const [z, sure, sc] = t.pop(); for (const [y, s] of z.to) { const u = part.until ? val(y, 'until') : false; if (sc && u === null) doubt = true
      const now = u === true ? 0 : u === null ? Math.min(sc, 1) : sc, sr = sure && s; if (now) { const v = val(y, 'never'); if (now === 2 && sr && v === true) bad = true; else if (v !== false) doubt = true } open(y, sr, now) } }
    want = bad ? 'fails' : doubt || short ? 'unfinished' : 'holds'
  }
  if (kind === 'recoverability') {
    const goal = new Set(all.filter(z => val(z, 'assert') === true)), maybe = new Set(all.filter(z => val(z, 'assert') !== false || z.broken)), back = (g, s) => { for (let n = -1; n !== g.size;) { n = g.size; for (const z of all) if (!g.has(z) && z.to.some(([y, k]) => (k || !s) && g.has(y))) g.add(z) } return g }
    back(goal, true); back(maybe, false)
    const lost = all.filter(z => z.sure && val(z, 'when') === true && !maybe.has(z)), okAll = all.every(z => val(z, 'when') === false || goal.has(z))
    want = lost.length ? lc && broken ? 'unfinished' : blocked.size ? null : 'fails' : // 屬於主體的：沒放進來的另一個主體可能走到不知道會變成什麼，之後這一個也可能回得去（§5.1）
      broken || short || !okAll ? 'unfinished' : 'holds'
    if (want === null && !lost.some(z => { const sub = grow([z], q => q.to.map(y => y[0])), was = new Set(blocked); blocked.clear(); for (const q of sub) steps(q.e); const hit = blocked.size > 0; was.forEach(k => blocked.add(k)); return !hit })) want = 'unfinished' // 每一個回不去的都是因為放不下
  }
  if (kind === 'eventually') { // 沒有任何保證：停著不做也行。確定不成立要一條一直確定不成立的圈
    const loop = (ok, step) => { const live = new Set(all.filter(ok)); for (let n = -1; n !== live.size;) { n = live.size; for (const z of [...live]) if (!z.to.some(([y, s]) => step(s) && live.has(y))) live.delete(z) } return live }
    const no = loop(z => val(z, 'assert') === false, s => s), may = loop(z => val(z, 'assert') !== true, () => true)
    want = all.some(z => z.sure && val(z, 'when') === true && no.has(z)) ? 'fails' : broken || short || all.some(z => val(z, 'when') !== false && may.has(z)) ? 'unfinished' : 'holds'
  }
  return { b, kind, want, eased, r: { size: { L: cap.L, M: cap.M }, maxStates: 5000 } }
}
// 走到之前一定先用掉幾個值，再用 fresh 挑 z 存進 last：建立主體、挑值有限的、放進清單、存進有關的名詞，或同一次呼叫的參數和別的挑值。
// 每一步可能用掉哪幾個值另外列出來，算哪些值挑不到；「每一個 w」和「直接問那個值」都要和它一致（17 章 §1.1、§5.1、§5.3）。
//   文字：挑不到就是不成立。整數：挑不到靠的是「不同的編號之間不會重複」，要列 ids，不能說確定不成立；每一個都挑得到時兩種都是成立
function genUsed(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const text = P(0.55), Z = text ? { type: 'text' } : { type: 'integer', min: '1' }, VS = text ? ['ab', 'ij', 'xy'] : [5000, 5001, 5002], CD = text ? 'cd' : 7, sys = { per: 'system' }, B = { type: 'boolean' }
  const b = [], noun = (key, type, x = {}) => b.push({ kind: 'noun', data: { key, type, ...x } }), eq = (x, y) => o('eq', x, y), opt = t => ({ ...t, optional: true })
  const op = (key, params, set, when, { fresh = [], creates, where, sure } = {}) => {
    b.push({ kind: 'operation', data: { key, params, outcomes: [{ key: 'ok', kind: 'success', changes: Object.keys(set), ...(fresh.length ? { choices: fresh.map(n => n[0] === '?' ? { noun: n.slice(1) } : { noun: n, fresh: true }) } : {}), ...(creates ? { creates, ...(sure ? {} : { whenExists: 'no' }) } : {}) }, { key: 'no', kind: 'failure', changes: [] }] } })
    b.push({ kind: 'rule', data: { anchors: [{ operationId: key, kind: 'condition', outcome: 'no', predicate: `g_${key}` }], expression: { predicates: { [`g_${key}`]: { predicate: when } } } } })
    b.push({ kind: 'rule', data: { anchors: [{ operationId: key, kind: 'effect', outcome: 'ok' }], expression: { effects: [{ outcome: 'ok', set }] } } })
    if (where) b.push({ kind: 'rule', data: { anchors: [{ operationId: key, kind: 'choice', outcome: 'ok', predicate: `c_${key}` }], expression: { predicates: { [`c_${key}`]: { predicate: where } } } } })
  }
  // 值有限的型別，和它有哪幾個值
  const few = n => { const vs = VS.slice(0, n); return [text ? P(0.6) ? { type: 'enum', values: vs } : { type: 'text', pattern: vs.join('|') } : { type: 'integer', min: String(vs[0]), max: String(vs.at(-1)) }, vs] }
  noun('z', Z); noun('w', Z); noun('last', Z, { initial: String(CD), ...sys })
  // 後來加的變化：alt 是另一條不用掉它的路；轉來轉去的主體狀態不影響名字用過沒有
  const k = 1 + ri(2), uses = [], how = [], shared = {}
  for (let i = 1; i <= k; i++) noun(`h${i}`, B, { initial: false, ...sys })
  let tie = false
  for (let i = 1; i <= k; i++) {
    const go = [o('not', N(`h${i}`)), ...(i > 1 ? [N(`h${i - 1}`)] : [])], flag = { [`h${i}`]: L(true) }, all = (...x) => o('all', ...x), m = pick(['made', 'made', 'pick', 'pick', 'list', 'near', 'other', 'none']); how.push(m)
    if (m === 'none') { op(`s${i}`, [], flag, all(...go)); continue }
    if (m === 'other') { const [t] = few(1); noun(`p${i}`, t); noun(`memo${i}`, opt(t), { initial: null, ...sys }); op(`s${i}`, [`p${i}`], { ...flag, [`memo${i}`]: N(`p${i}`) }, all(...go)); continue } // 存進無關的名詞，不算用掉
    // chain：清單和有關的名詞多一步。via：值先存進 mid，再從 mid 轉存過去；drop：存了又拿掉；swap：拿掉再放另一個值
    const chain = ['list', 'near'].includes(m) && P(0.5) ? pick(['via', 'drop', 'drop', 'swap']) : ''
    // 同一種用兩次時，第二次一定是另一個值：主體、清單的識別欄位和值有限的 fresh 都不會重複
    const again = chain ? undefined : shared[m], [t, vs] = again ?? few(chain === 'swap' ? 3 : k === 2 ? 2 + ri(2) : 1 + ri(2)), one = !again && P(0.4), key = again ? again[2] : i
    if (!again && !chain && ['made', 'pick', 'list'].includes(m)) shared[m] = [t, vs, i]
    const only = one ? [eq(N(`p${key}`), L(vs[0]))] : []
    // 值從哪裡來：參數、不是 fresh 的挑值，或直接寫死（只有一個值時）
    const src = m === 'pick' ? '' : pick(['param', 'param', 'chosen', ...(one && m !== 'made' ? ['said'] : []), ...(m === 'made' || chain ? ['fresh'] : [])]), ps = src === 'param' ? [`p${key}`] : [], val = src === 'said' ? L(vs[0]) : N(`p${key}`)
    const cs = src === 'chosen' ? { fresh: [`?p${key}`], where: only[0] } : src === 'fresh' ? { fresh: [`p${key}`], where: only[0] } : {}, guard = src === 'param' ? only : []
    if (src) how.push(src)
    if (chain) how.push(chain)
    // 不是 fresh 挑的，拿掉之後就不算用過（§1.1）。文字寫死的值（存進去的，或拿來和存進去的比的）和有關的名詞同一組，一直都要避開
    const kept = !['drop', 'swap'].includes(chain) || src === 'fresh' || (text && one && m === 'near')
    uses.push({ vs: one ? [vs[0]] : vs, by: chain || m === 'near' ? `${m}${i}` : m, kept })
    if (chain === 'swap') uses.push({ vs: [VS[2]], by: `swap${i}`, kept: true })
    const at = chain ? { [`m${i}`]: L(true) } : flag, turn = [N(`m${i}`), o('not', N(`h${i}`))], mid = `mid${i}`
    if (chain) noun(`m${i}`, B, { initial: false, ...sys })
    if (chain === 'via') noun(mid, opt(t), { initial: null, ...sys })
    if (chain) go[0] = o('not', N(`m${i}`))
    if (m === 'made') { if (!again) { noun(`p${key}`, t); b.push({ kind: 'lifecycle', data: { key: `k${key}`, per: { nounId: `p${key}` }, initial: 'i', states: maybe(seed, 60 + i, 0.5) ? { i: { on: { go: 'j' } }, j: { on: { back: 'i' } } } : { i: { on: {} } } } }) } op(`s${i}`, ps, flag, all(...go, ...guard), { creates: `k${key}`, ...cs, ...(src === 'fresh' ? { sure: true } : {}) }) }
    if (m === 'pick') { if (!again) { noun(`p${key}`, t); noun(`had${key}`, opt(t), { initial: null, ...sys }) } op(`s${i}`, [], P(0.5) ? { ...flag, [`had${key}`]: N(`p${key}`) } : flag, all(...go), { fresh: [`p${key}`], where: one ? only[0] : undefined }) }
    if (m === 'list') {
      if (!again) { noun(`p${key}`, t); noun(`l${key}`, { type: 'list', identity: 'id', fields: { id: t } }, { initial: [], ...sys }) }
      const free = o('not', { op: 'exists', list: `l${key}`, as: 'r', holds: eq(F('id'), val) }) // 挑的值要寫在 choices 的限制，條件讀不到
      const put = v => ({ [`l${key}`]: { edit: { add: [{ record: { id: v } }] } } })
      if (chain) {
        op(`s${i}`, ps, { ...at, ...(chain === 'via' ? { [mid]: val } : put(val)) }, all(...go, ...guard), cs)
        if (chain === 'via') op(`u${i}`, [], { ...flag, ...put(N(mid)), ...(P(0.5) ? { [mid]: { absent: true } } : {}) }, all(...turn, o('isPresent', N(mid))))
        else op(`u${i}`, [], { ...flag, [`l${key}`]: { edit: { remove: { as: 'r', where: eq(F('id'), F('id')) }, ...(chain === 'swap' ? { add: [{ record: { id: L(VS[2]) } }] } : {}) } } }, all(...turn))
      } else op(`s${i}`, ps, { ...flag, ...put(val) }, all(...go, ...guard, ...(src === 'chosen' ? [] : [free])), src === 'chosen' ? { ...cs, where: all(...only, free) } : {})
    }
    if (!chain && !(text && one && m === 'near') && maybe(seed, 70 + i, 0.3)) { uses.at(-1).skip = true; how.push('另一條路'); op(`alt${i}`, [], flag, all(...go)) }
    if (m === 'near') { tie = true; noun(`p${key}`, t); noun(`near${i}`, opt(Z), { initial: null, ...sys }); op(`s${i}`, ps, { ...at, [chain === 'via' ? mid : `near${i}`]: val }, all(...go, ...guard), cs); if (chain) op(`u${i}`, [], { ...flag, [`near${i}`]: chain === 'via' ? N(mid) : chain === 'swap' ? L(VS[2]) : { absent: true }, ...(chain === 'via' && P(0.5) ? { [mid]: { absent: true } } : {}) }, all(...turn)); noun(`t${i}`, B, { initial: false, ...sys }); op(`tie${i}`, [], { [`t${i}`]: L(true) }, all(o('isPresent', N(`near${i}`)), eq(N('last'), N(`near${i}`)))) }
  }
  // 挑 z 的那一步：有時有一個參數，或同時挑另一個，只有一個值時一定占住它
  const side = pick(['', '', '', 'param', 'pick']), [st, sv] = few(1 + ri(2)), pre = o('all', N(`h${k}`), eq(N('last'), L(CD)))
  if (side) noun('u', st)
  op('pick', side === 'param' ? ['u'] : [], { last: N('z') }, pre, { fresh: side === 'pick' ? ['z', 'u'] : ['z'] })
  how.push(side || '-')
  // 每一種用掉的方式
  let ways = [[]]
  for (const { vs, by, kept, skip } of uses) ways = ways.flatMap(w => [...vs.filter(v => !w.some(x => x[0] === by && x[1] === v)).map(v => [...w, [by, v, kept]]), ...(skip ? [w] : [])])
  const kind = P(0.55) ? 'reachability' : 'recoverability', hit = v => (side && sv.length === 1 && sv[0] === v) || (kind === 'reachability' ? ways.every(w => w.some(x => x[2] && x[1] === v)) : ways.some(w => w.some(x => x[2] && x[1] === v)))
  const ask = (assert, x = {}) => [...b, { kind: 'rule', data: { expression: { claims: { c: { kind, ...x, ...(kind === 'recoverability' ? { when: pre } : {}), assert } } } } }]
  const forced = seed => {
    if (!ways.length) return // 走不到挑的那一步
    const run = (name, spec, gone, soft) => { // soft：沒有查完也可以
      if (text && /一台車|一個主體/.test(name) && maybe(seed, 84, 0.5)) spec = swapText(spec, { pattern: '[-A-Za-z0-9]+' }) // 主體的名字帶樣式，用不完，答案一樣
      let a; try { a = truth(spec, 'c', {}, { maxStates: 20000, maxMs: 4000 }) } catch (e) { rep(seed, `例外 ${e.stack}`); return }
      const say = `${text ? '文字' : '整數'} ${kind} ${name} ${gone ? '用掉了' : '沒有'}:${a.verdict}${a.limits?.includes('ids') ? '+ids' : ''}`; forcedStats[say] = (forcedStats[say] ?? 0) + 1; countIt(spec, a.verdict, seed, { maxStates: 3000, maxMs: 500 })
      const ids = a.limits?.includes('ids'), wrong = soft && a.verdict === 'unfinished' ? false : !gone ? a.verdict === 'fails' || (text && a.verdict !== 'holds') : text ? a.verdict !== 'fails' : a.verdict === 'fails' || (a.verdict === 'holds' && (!name.startsWith('每一個') || !ids))
      if (wrong || !['holds', 'fails', 'unfinished'].includes(a.verdict)) rep(seed, `先用掉再挑（${how}，${kind}，${name}）：${gone ? '挑不到' : '都挑得到'}，驗算是 ${a.verdict}${ids ? '，有 ids' : ''}`, [a.reason, uses, sv])
      if (a.cex && a.verdict === (kind === 'reachability' ? 'holds' : 'fails')) { const p = replay(spec, 'c', {}, a.cex, {}); if (!p.ok) rep(seed, `先用掉再挑，重放不過（${name}）：${p.why}`, a.cex) }
    }
    run('每一個', ask(o('any', eq(N('last'), N('w')), eq(N('w'), L(CD))), { for: ['w'] }), VS.some(hit))
    // for 兩個：挑兩次，先挑到 v 再挑到 w。每一對都要走得到，有一個挑不到就不行。同時挑 u（只有兩個值）時，挑到其中一個，u 一定是另一個，之後就挑不到；先前用掉的是 v 或 w 其中一個也一樣
    if (k === 1 && maybe(seed, 80, 0.3)) { const z = [...b, { kind: 'noun', data: { key: 'v', type: Z } }, { kind: 'noun', data: { key: 'prev', type: Z, initial: String(CD), ...sys } }], keep = b.length; b.push(...z.slice(keep)); op('pick2', [], { prev: N('last'), last: N('z') }, o('all', o('not', eq(N('last'), L(CD))), eq(N('prev'), L(CD))), { fresh: ['z'] })
      run('每一個（兩個）', ask(o('any', eq(N('v'), N('w')), eq(N('w'), L(CD)), eq(N('v'), L(CD)), o('all', eq(N('last'), N('w')), eq(N('prev'), N('v')))), { for: ['w', 'v'] }), VS.some(hit) || side === 'pick' || VS.some(v => VS.some(w => v !== w && ways[kind === 'reachability' ? 'every' : 'some'](y => y.some(x => x[2] && [v, w].includes(x[1]))))), true); b.length = keep }
    // 每一個帳號各有一份：名字整個系統一起算。走得到只看這一個自己怎麼走；回得到時別的帳號隨時可以先挑走，每一個值都可能再也挑不到
    //   帳號的編號也是一般文字時，它是這次呼叫的參數，挑的一定和它不同（§1.1），所以每一個帳號都有一個 w 挑不到：它自己的編號
    if (k === 1 && maybe(seed, 81, 0.12)) { const same = text && maybe(seed, 82, 0.3), per = { nounId: 'acc' }, all = [{ kind: 'noun', data: { key: 'acc', type: same || !text ? { type: 'text' } : { type: 'integer' } } }, { kind: 'lifecycle', data: { key: 'me', per, initial: 'i', states: { i: { on: {} } } } }, ...ask(o('any', eq(N('last'), N('w')), eq(N('w'), L(CD))), { for: ['w'] }).map(x => x.kind === 'noun' && x.data.per === 'system' ? { ...x, data: { ...x.data, per } } : x.kind === 'operation' ? { ...x, data: { ...x.data, params: [...x.data.params, 'acc'] } } : x)]
      run('每一個（帳號各一份）', all, same || kind === 'recoverability' || VS.some(hit), true) }
    // 挑 z 的那一步改成建立一台車，每一台都標記得了。一定先被用掉的名字永遠不會有車，不算（D588），所以不管用掉哪些都是走得到
    if (kind === 'reachability' && maybe(seed, 83, 0.4)) run('每一台車', [...b.map(x => x.kind === 'operation' && x.data.key === 'pick' ? { ...x, data: { ...x.data, outcomes: x.data.outcomes.map(u => u.key === 'ok' ? { ...u, creates: 'zcar' } : u) } } : x),
      { kind: 'lifecycle', data: { key: 'zcar', per: { nounId: 'z' }, initial: 'i', states: { i: { on: { mark: 'j' } }, j: { on: {} } } } }, { kind: 'operation', data: { key: 'mark', params: ['z'], outcomes: [{ key: 'ok', kind: 'success', changes: [], events: [{ lifecycleId: 'zcar', event: 'mark', whenUnavailable: 'no' }] }, { key: 'no', kind: 'failure', changes: [] }] } },
      { kind: 'rule', data: { expression: { claims: { c: { kind, assert: { state: { lifecycleId: 'zcar' }, in: ['j'] } } } } } }], false, true)
    // w 換成主張說的那個主體：沒有操作建立它，名字不算用過
    if (P(0.4)) run('每一個主體', [{ kind: 'lifecycle', data: { key: 'who', per: { nounId: 'w' }, initial: 'i', states: { i: { on: {} } } } }, ...ask(o('any', eq(N('last'), N('w')), eq(N('w'), L(CD)), o('not', { state: { lifecycleId: 'who' }, in: ['i'] })), {})], VS.some(hit))
    // 反過來問「永遠不會是那個值」：挑得到就是不成立，反例裡挑的要真的挑得到；挑不到時文字是成立，整數不能說確定不成立
    if (kind === 'reachability') for (const v of [...VS.slice(0, 2), text ? 'zz' : 9999]) {
      const it = text ? N('one') : L(v), abs = P(0.5), spec = [{ kind: 'noun', data: { key: 'one', type: { type: 'enum', values: text ? [v] : ['-'] } } }, ...b, { kind: 'rule', data: { expression: { claims: { c: { ...(text ? { for: ['one'] } : {}), ...(abs ? { kind: 'absence', after: pre, never: eq(N('last'), it) } : { kind: 'invariant', assert: o('neq', N('last'), it) }) } } } } }]
      let a; try { a = truth(spec, 'c', {}, { maxStates: 20000, maxMs: 4000 }) } catch (e) { rep(seed, `例外 ${e.stack}`); continue }
      const gone = hit(v), ids = a.limits?.includes('ids'), say = `${text ? '文字' : '整數'} ${abs ? 'absence' : 'invariant'} ${gone ? '用掉了' : '沒有'}:${a.verdict}${ids ? '+ids' : ''}`; forcedStats[say] = (forcedStats[say] ?? 0) + 1; countIt(spec, a.verdict, seed, { maxStates: 3000, maxMs: 500 })
      if (gone ? text ? a.verdict !== 'holds' : a.verdict === 'fails' || !ids : text ? a.verdict !== 'fails' : a.verdict === 'holds') rep(seed, `先用掉再挑（${how}，${abs ? 'absence' : 'invariant'}，永遠不會是 ${v}）：${gone ? '挑不到' : '挑得到'}，驗算是 ${a.verdict}${ids ? '，有 ids' : ''}`, [a.reason, uses, sv, a.cex])
      if (a.cex && a.verdict === 'fails') { const p = replay(spec, 'c', {}, a.cex, {}); if (!p.ok) rep(seed, `先用掉再挑，重放不過（永遠不會是）：${p.why}`, a.cex) }
    }
    // 直接問：整數寫死。文字寫死的值本來就要避開（§1.1），一定挑不到，所以另外用只有那一個值的 enum 來問（照字面比，D587 (1)；寫法不同的兩個文字比不出相等，D564 (5)）
    for (const v of [...VS.slice(0, 2 + ri(2)), text ? 'zz' : 9999]) {
      if (!text || P(0.3)) run(text ? '寫死' : '直接問', ask(eq(N('last'), L(v))), text || hit(v))
      if (text) run('直接問', [{ kind: 'noun', data: { key: 'one', type: { type: 'enum', values: [v] } } }, ...ask(eq(N('last'), N('one')), { for: ['one'] })], hit(v))
    }
  }
  return { b, forced }
}
// 挑 z 存進 last，另外把值有限（或一般文字）的 p 存到別處：名詞、清單、建立的主體，有時隔著 mid 轉存。問兩邊會不會是同一個值。
// 先挑再存：可以存剛好一樣的，會。一定先存再挑：還存著就挑不到，不會；拿掉之後就挑得到，問「存過 q 之後 last 是不是 q」時會。
// 同一件事用 invariant、absence 和 reachability 問，答案要剛好相反。值有限的樣式和一般文字比不出相等（D564 (5)），可以是沒有查完
function genLater(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const text = P(0.65), Z = text ? { type: 'text' } : { type: 'integer', min: '1' }, VS = text ? ['ab', 'ij'] : [5000, 5001], CD = text ? 'cd' : 7, sys = { per: 'system' }, B = { type: 'boolean' }, all = (...x) => o('all', ...x), not = x => o('not', x), eq = (x, y) => o('eq', x, y), has1 = x => o('isPresent', x)
  const b = [], noun = (key, type, x = {}) => b.push({ kind: 'noun', data: { key, type, ...x } }), rule = data => b.push({ kind: 'rule', data })
  const op = (key, params, set, when, { fresh, chosen, creates } = {}) => {
    b.push({ kind: 'operation', data: { key, params, outcomes: [{ key: 'ok', kind: 'success', changes: Object.keys(set), ...(fresh ? { choices: [{ noun: fresh, fresh: true }] } : chosen ? { choices: [{ noun: chosen }] } : {}), ...(creates ? { creates, whenExists: 'no' } : {}) }, { key: 'no', kind: 'failure', changes: [] }] } })
    if (when) rule({ anchors: [{ operationId: key, kind: 'condition', outcome: 'no', predicate: `g_${key}` }], expression: { predicates: { [`g_${key}`]: { predicate: when } } } })
    if (Object.keys(set).length) rule({ anchors: [{ operationId: key, kind: 'effect', outcome: 'ok' }], expression: { effects: [{ outcome: 'ok', set }] } })
  }
  const vs = VS.slice(0, 1 + ri(2)), form = pick(text ? ['enum', 'enum', 'pattern', 'plain'] : ['few', 'few', 'plain']), Y = form === 'enum' ? { type: 'enum', values: vs } : form === 'pattern' ? { type: 'text', pattern: vs.join('|') } : form === 'few' ? { type: 'integer', min: String(vs[0]), max: String(vs.at(-1)) } : Z
  const way = pick(['near', 'near', 'list', 'list', 'made', 'read', 'said']), first = way !== 'read' && P(0.5), drop = first && ['near', 'list'].includes(way) && P(0.5), via = ['near', 'list'].includes(way) && P(0.3)
  noun('z', Z); noun('p', Y); noun('last', Z, { initial: String(CD), ...sys }); noun('h', B, { initial: false, ...sys }); noun('h2', B, { initial: false, ...sys })
  if (way === 'near') noun('oth', { ...Z, optional: true }, { initial: null, ...sys })
  if (way === 'list') noun('rows', { type: 'list', identity: 'id', fields: { id: Y } }, { initial: [], ...sys })
  if (way === 'made') b.push({ kind: 'lifecycle', data: { key: 'kk', per: { nounId: 'p' }, initial: 'i', states: { i: { on: {} } } } })
  if (via) noun('mid', { ...Y, optional: true }, { initial: null, ...sys })
  const lc0 = eq(N('last'), L(CD)), free = x => way === 'list' ? [not({ op: 'exists', list: 'rows', as: 'r', holds: eq(F('id'), x) })] : [], put = x => way === 'near' ? { oth: x } : way === 'list' ? { rows: { edit: { add: [{ record: { id: x } }] } } } : {}, flag = { h: L(true) }, once = first ? [not(N('h'))] : []
  if (via) { op('hold', ['p'], { mid: N('p') }, first ? all(...once) : undefined); op('lay', [], { ...put(N('mid')), ...flag }, all(...once, has1(N('mid')), ...free(N('mid')))) }
  else op('lay', ['p'], { ...put(N('p')), ...flag }, way === 'read' ? all(eq(N('p'), N('last')), not(lc0)) : once.length + free(0).length ? all(...once, ...free(N('p'))) : undefined, way === 'made' ? { creates: 'kk' } : {})
  if (drop) op('del', [], { ...(way === 'near' ? { oth: { absent: true } } : { rows: { edit: { remove: { as: 'r', where: eq(F('id'), F('id')) } } } }), ...(via ? { mid: { absent: true } } : {}), h2: L(true) }, N('h'))
  // free2：z 是呼叫的人給的，或挑的但不是 fresh，不用避開用過的：只要還存著就碰得到
  const free2 = maybe(seed, 90, 0.35) ? maybe(seed, 91, 0.5) ? 'param' : 'chosen' : ''
  op('pick', free2 === 'param' ? ['z'] : [], { last: N('z') }, all(lc0, ...(first ? [N(drop ? 'h2' : 'h')] : [])), free2 === 'param' ? {} : free2 ? { chosen: 'z' } : { fresh: 'z' })
  const there = x => way === 'near' ? all(has1(N('oth')), eq(N('oth'), x)) : way === 'list' ? { op: 'exists', list: 'rows', as: 'r', holds: eq(F('id'), x) } : way === 'made' ? all({ state: { lifecycleId: 'kk' }, in: ['i'] }, eq(N('p'), x)) : N('h')
  // [說法, 主張, 會不會發生]；q 是一般文字的 for，只要有一個就算會
  const asks = [], ne = not(lc0), nq = not(eq(N('q'), L(CD)))
  if (way !== 'said') {
    const hit = all(ne, there(N('last'))), yes = !first || (!!free2 && !drop)
    asks.push(['invariant', { kind: 'invariant', assert: not(hit) }, yes], ['reachability', { kind: 'reachability', assert: hit }, yes], ['absence', { kind: 'absence', after: P(0.5) ? L(true) : not(all(ne, not(ne))), never: hit }, yes])
    if (way !== 'read') asks.push(['invariant q', { kind: 'invariant', for: ['q'], assert: not(all(nq, eq(N('last'), N('q')), there(N('q')))) }, yes], ['存過 q', { kind: 'absence', for: ['q'], after: there(N('q')), never: all(nq, eq(N('last'), N('q'))) }, yes || drop])
  }
  // 建立主體的操作不問「做過」：主體還沒建立的時候不判斷（§2），看不到先挑的那一刻
  if (!via && way !== 'made') asks.push(['做過 q', { kind: 'absence', for: ['q'], after: all(nq, eq(N('last'), N('q'))), never: { happens: { operationId: 'lay', outcome: 'ok', with: { p: N('q') } } } }, !first])
  if (way === 'made' && form === 'plain') asks.length = 0 // 主體有無限多個，每一個各問
  const forced = seed => {
    for (const [name, c, yes] of asks) {
      const spec = [...(c.for ? [{ kind: 'noun', data: { key: 'q', type: Z } }] : []), ...b, { kind: 'rule', data: { expression: { claims: { c } } } }]
      let a; try { a = truth(spec, 'c', {}, { maxStates: 20000, maxMs: 4000 }) } catch (e) { rep(seed, `例外 ${e.stack}`); continue }
      countIt(spec, a.verdict, seed, { maxStates: 3000, maxMs: 500 })
      const ids = a.limits?.includes('ids'), good = (c.kind === 'reachability') === yes ? 'holds' : 'fails', say = `${text ? '文字' : '整數'} ${form} ${name} ${yes ? '會' : '不會'}:${a.verdict}${ids ? '+ids' : ''}`; forcedStats[say] = (forcedStats[say] ?? 0) + 1
      const open = a.verdict === 'unfinished' && (!text || form === 'pattern')
      const wrong = text || yes || free2 ? a.verdict !== good && !open : c.kind === 'reachability' ? a.verdict !== 'unfinished' || !ids : a.verdict === 'fails' || !ids // 整數不會相同，靠的是「不同的編號之間不會重複」
      if (wrong) rep(seed, `挑和存的先後（${way}${first ? '，先存' : '，先挑'}${drop ? '，拿掉' : ''}${via ? '，轉存' : ''}，${form}，${name}）：${yes ? '會' : '不會'}發生，驗算是 ${a.verdict}${ids ? '，有 ids' : ''}`, [a.reason, a.cex])
      if (a.cex && a.verdict === (c.kind === 'reachability' ? 'holds' : 'fails')) { const p = replay(spec, 'c', {}, a.cex, {}); if (!p.ok) rep(seed, `挑和存的先後，重放不過（${name}）：${p.why}`, a.cex) }
    }
  }
  return { b, forced }
}
// 同一件事換一種主張問，兩個確定的結論不能互相矛盾：
//   永遠 P ↔ 走得到 not P；某個時刻之後不會 N、永遠不會 N、走得到 N；W 之後回得到（或一定會到）A、走得到 W、走得到 A
// 有 for 或主張說的是某一種主體時，走得到要每一個都走得到，所以只有一個方向
const pairs = {}
function twin(b, a, r, seed) {
  const c = b.at(-1).data.expression.claims.c, ask = x => { const { when, after, until, never, assert, ...same } = c, z = truth([...b.slice(0, -1), { kind: 'rule', data: { expression: { claims: { c: { ...same, ...x } } } } }], 'c', {}, { ...r, runs: undefined }); return z }
  const one = !c.for?.length && !new internals.Shape(b).about(c).length, not = x => o('not', x), sure = z => ['holds', 'fails'].includes(z.verdict), say = (k, bad, z) => { pairs[k] = (pairs[k] ?? 0) + 1; if (bad) rep(seed, `兩種問法矛盾：${k}`, [a.reason, a.cex, a.chosen, z.reason, z.cex, z.chosen]) }
  if (!sure(a)) return
  if (c.kind === 'invariant' || c.kind === 'reachability') {
    const z = ask({ kind: c.kind === 'invariant' ? 'reachability' : 'invariant', assert: not(c.assert) }), [i, h] = c.kind === 'invariant' ? [a, z] : [z, a]
    if (sure(z)) say(`永遠 P 是 ${i.verdict}，走得到 not P 是 ${h.verdict}${one ? '' : '（每一個）'}`, i.verdict === 'holds' ? h.verdict === 'holds' : one && h.verdict === 'fails', z)
  } else if (c.kind === 'absence' && a.verdict === 'fails') {
    const i = ask({ kind: 'invariant', assert: not(c.never) }); if (sure(i)) say(`之後發生了 N，永遠沒有 N 是 ${i.verdict}`, i.verdict === 'holds', i)
    if (one) { const h = ask({ kind: 'reachability', assert: c.never }); if (sure(h)) say(`之後發生了 N，走得到 N 是 ${h.verdict}`, h.verdict === 'fails', h) }
  } else if (['recoverability', 'eventually'].includes(c.kind)) {
    const w = c.when ? ask({ kind: 'reachability', assert: c.when }) : { verdict: 'holds' }
    if (a.verdict === 'fails') { if (one && sure(w)) say(`W 之後到不了 A，走得到 W 是 ${w.verdict}`, w.verdict === 'fails', w) } else if (w.verdict === 'holds' && !a.vacuous) { const h = ask({ kind: 'reachability', assert: c.assert }); if (sure(h)) say(`W 之後到得了 A，走得到 W，走得到 A 是 ${h.verdict}`, h.verdict === 'fails', h) }
  }
}
// 換寫法：每一個布林的子運算式都搬成一個 Predicate 再引用；反過來把引用都展開。兩種結論和限定都要相同
const BOOL = ['all', 'any', 'not', 'eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'isPresent', 'exists', 'forall']
const inPreds = (b, f) => b.map(x => { const e = x.data.expression; if (!e) return x; const y = { ...e }; if (e.predicates) y.predicates = Object.fromEntries(Object.entries(e.predicates).map(([k, p]) => [k, { ...p, predicate: f(p.predicate, true) }])); for (const k of ['claims', 'effects', 'formulas']) if (e[k]) y[k] = f(e[k]); return { ...x, data: { ...x.data, expression: y } } })
const lift = b => { let n = 0; const preds = {}
  const go = (x, top) => { if (Array.isArray(x)) return x.map(y => go(y)); if (x === null || typeof x !== 'object' || x.literal) return x
    const y = Object.fromEntries(Object.entries(x).map(([k, v]) => [k, go(v)])), t = JSON.stringify(y); if (top || !(BOOL.includes(x.op) || x.state && x.in) || t.includes('"happens"') || t.includes('"field"') && !['exists', 'forall'].includes(x.op) || !shut(y)) return y
    preds[`lift${n}`] = { predicate: y }; return { predicate: `lift${n++}` } }
  const shut = x => { const bound = [], ok = y => { if (Array.isArray(y)) return y.every(ok); if (y === null || typeof y !== 'object') return true; if (y.field !== undefined) return bound.includes(y.of); if (y.as !== undefined) bound.push(y.as); const r = Object.values(y).every(ok); if (y.as !== undefined) bound.pop(); return r }; return ok(x) }
  const out = inPreds(b, go); return [[...out.slice(0, -1), { kind: 'rule', data: { expression: { predicates: preds } } }, out.at(-1)], n] }
const unref = b => { const P1 = Object.assign({}, ...b.map(x => x.data.expression?.predicates ?? {})); let n = 0; const go = x => { if (Array.isArray(x)) return x.map(y => go(y)); if (x === null || typeof x !== 'object') return x; if (typeof x.predicate === 'string' && x.kind === undefined) { n++; return go(P1[x.predicate].predicate) } return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, go(v)])) }; return [inPreds(b, x => go(x)), n] }
const CMPS = { lt: (x, y) => x < y, lte: (x, y) => x <= y, gt: (x, y) => x > y, gte: (x, y) => x >= y, eq: (x, y) => x === y, neq: (x, y) => x !== y }
// 只試了幾個值的（§5.1、D566）：試的值用 numbers 給定，另外算每個比較看過哪幾邊、每種結果選到過沒有。
// 名詞：q、r 是兩個操作的參數，k 是 fixed（有時有 assume），v 存參數加一個數、一個寫死的數或自己加一個數（有上限），s 是開關。
// 型別已經決定真假的，用 0 到 40 的格子全部代一次看；v 一個來源一個來源代
function genTried(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const b = [], sys = { per: 'system' }, int = { type: 'integer', min: '0' }, some = () => [...new Set(Array.from({ length: 1 + ri(4) }, () => ri(9)))], numbers = { q: some(), r: some(), k: some() }, v0 = ri(5)
  const hasK = P(0.5), term = ks => { const n = pick(ks); return { n, c: P(0.3) ? 1 + ri(4) : 0 } }, num = t => t.n === null ? L(t.c) : t.c ? o('add', N(t.n), L(t.c)) : N(t.n)
  const compare = ks => { const how = pick(Object.keys(CMPS)), x = term(ks), y = P(0.5) ? { n: null, c: ri(9) } : term([...ks, 'v', ...(hasK ? ['k'] : [])]); return { how, x, y, node: o(how, num(x), num(y)), reads: [x.n, y.n].filter(Boolean), is: e => CMPS[how](x.c + (x.n ? e[x.n] : 0), y.c + (y.n ? e[y.n] : 0)) } }
  b.push({ kind: 'noun', data: { key: 'q', type: int } }, { kind: 'noun', data: { key: 'r', type: int } }, { kind: 'noun', data: { key: 's', type: { type: 'boolean' }, initial: false, ...sys } }, { kind: 'noun', data: { key: 'v', type: int, initial: String(v0), ...sys } })
  if (hasK) b.push({ kind: 'noun', data: { key: 'k', type: int, outside: 'fixed', ...sys } })
  const ops = ['q', 'r'].slice(0, 1 + ri(2)).map(p => ({ p, to: P(0.2) ? { n: 'v', c: 1 + ri(3) } : { n: P(0.7) ? p : null, c: P(0.6) ? 0 : ri(7) }, guards: Array.from({ length: ri(3) }, () => compare([p, p, 'v'])), flag: P(0.25), at: ri(3), open: P(0.4) }))
  const anyOpen = ops.some(q => q.flag) && P(0.6)
  for (const q of ops) {
    const gs = q.guards.map(g => ({ g, node: g.node })); if (q.flag) gs.splice(Math.min(q.at, gs.length), 0, { g: null, node: N('s') }); q.gs = gs; q.open &&= anyOpen
    const set = { v: num(q.to), ...(q.open ? { s: L(true) } : {}) }, key = `set${q.p}`; q.key = key
    b.push({ kind: 'operation', data: { key, params: [q.p], outcomes: [{ key: 'no', kind: 'failure', changes: [] }, { key: 'ok', kind: 'success', changes: Object.keys(set) }] } })
    b.push({ kind: 'rule', data: { anchors: [{ operationId: key, kind: 'effect', outcome: 'ok' }, ...gs.map((_, i) => ({ operationId: key, kind: 'condition', outcome: 'no', predicate: `${key}g${i}` }))], expression: { effects: [{ outcome: 'ok', set }], ...(gs.length ? { predicates: Object.fromEntries(gs.map((g, i) => [`${key}g${i}`, { predicate: g.node }])) } : {}) } } })
  }
  const cs = Array.from({ length: 1 + ri(2) }, () => compare(hasK ? ['v', 'v', 'k'] : ['v'])), how = pick(['all', 'any']), kind = P(0.7) ? 'invariant' : 'absence', body = cs.length > 1 ? o(how, ...cs.map(c => c.node)) : cs[0].node, good = e => how === 'all' ? cs.every(c => c.is(e)) : cs.some(c => c.is(e)), cap = 8 + ri(8)
  const lim = () => { const how = pick(Object.keys(CMPS)), c = ri(9); return { how, x: { n: 'k', c: 0 }, y: { n: null, c }, node: o(how, N('k'), L(c)), reads: ['k'], is: e => CMPS[how](e.k, c) } }, maybe = hasK && P(0.4) ? lim() : null, assume = maybe && numbers.k.some(k => maybe.is({ k })) ? maybe : null
  b.push({ kind: 'rule', data: { expression: { claims: { c: { kind, ...(assume ? { assume: assume.node } : {}), ...(kind === 'invariant' ? { assert: body } : { after: L(true), never: o('not', body) }) } } } } })
  // 有關的：主張讀到 v 時才看得到操作
  const usesV = cs.some(c => c.reads.includes('v')), live = usesV ? ops : [], all = [...cs, ...(assume ? [assume] : []), ...live.flatMap(q => q.guards)], usesK = all.some(c => c.reads.includes('k')), flagged = live.some(q => q.flag)
  // 只和寫死的數比、每一段都有代表的參數，不算只試了幾個值
  const whole = q => { const mine = q.guards.filter(c => c.reads.includes(q.p)), cuts = []; if (q.to.n === q.p) return false; for (const c of mine) { const at = c.x.n === q.p ? c.y : c.x, me = c.x.n === q.p ? c.x : c.y; if (at.n !== null || me.c) return false; cuts.push(at.c) }
    const ns = [...new Set(cuts)].sort((x, y) => x - y), has = numbers[q.p], ends = [-1, ...ns]; return ns.every(c => has.includes(c)) && ends.every((c, i) => { const from = c + 1, to = i + 1 < ends.length ? ends[i + 1] - 1 : Infinity; return from > to || has.some(v => v >= from && v <= to) }) }
  const few = new Set([...live.filter(q => !whole(q)).map(q => q.p), ...(usesK ? ['k'] : [])]); if (live.some(q => few.has(q.to.n))) few.add('v')
  const box = Array.from({ length: 41 }, (_, i) => i), from = live.some(q => q.to.n === 'v') ? [box] : [[v0], ...live.map(q => q.to.n ? box.map(x => x + q.to.c) : [q.to.c])], sidesOf = (c, vals) => { const ks = [...new Set(c.reads)], out = new Set(); for (const x of vals(ks[0])) for (const y of ks[1] ? vals(ks[1]) : [0]) out.add(c.is({ [ks[0]]: x, ...(ks[1] ? { [ks[1]]: y } : {}) })); return out }
  const open = c => c.reads.some(k => few.has(k)) && new Set(from.flatMap(vs => [...sidesOf(c, k => k === 'v' ? vs : box)])).size > 1
  // 走一遍
  const start = (usesK ? numbers.k : [0]).map(k => ({ k, v: v0, s: false })), id = e => `${e.k},${e.v},${flagged ? e.s : ''}`, seen = new Map(start.map(e => [id(e), e])), first = start.filter(e => !assume || assume.is(e)), good2 = new Map(first.map(e => [id(e), e])), got = new Set(), may = new Set()
  let hit = false, shut = false, up = 0
  for (const [walk, real] of [[seen, false], [good2, true]]) for (const e of walk.values()) for (const q of live) for (const p of numbers[q.p]) {
    const w = { ...e, [q.p]: p }, pass = blur => q.gs.every(({ g }) => g ? (blur && open(g)) || g.is(w) : e.s)
    if (pass(false)) { if (real) got.add(q); const n = { k: e.k, v: q.to.c + (q.to.n === 'v' ? e.v : q.to.n ? p : 0), s: e.s || (flagged && q.open) }; if (q.to.n === 'v' && real) up = Math.max(up, q.to.c); if (n.v > cap) { if (real) { hit = true; if (q.to.n !== 'v') shut = true } } else if (!walk.has(id(n))) walk.set(id(n), n) } else if (real && pass(true)) may.add(q)
  }
  const at = [...seen.values()], real = [...good2.values()], tried = { ...numbers, v: [...new Set([...at.map(e => e.v), ...(few.has('v') ? live : []).flatMap(q => q.to.n === 'v' ? at.map(e => e.v + q.to.c) : q.to.n ? numbers[q.p].map(x => x + q.to.c) : [q.to.c])])] } // 存進去之前試過的值，被條件擋掉的也算
  // 會變的整數被上限擋下來過：還要符合 D564 (1)
  // fixed 的每一種值各自看（§5.1「有沒有被擋下來過」和「差一步就翻面」）
  const met = c => !c.reads.includes('v') || !hit || [...Map.groupBy(real, e => e.k).values()].every(real => new Set(real.map(c.is)).size > 1 || real.some(e => !shut && e.v + up <= cap && c.x.c + (c.x.n ? e[c.x.n] : 0) === c.y.c + (c.y.n ? e[c.y.n] : 0)))
  // v 至少要看到多少：和它比的數裡試過的最大的、起始值，再加 2（一次加不只一時加兩倍）；直接設成的數，再加一次也要放得下（D571 (4)）
  const others = all.flatMap(c => [[c.x, c.y], [c.y, c.x]].filter(([x, y]) => x.n === 'v' && y.n !== 'v').flatMap(([x, y]) => (y.n ? numbers[y.n] : [0]).map(n => n + y.c - x.c))), step = Math.max(0, ...live.filter(q => q.to.n === 'v').map(q => q.to.c)), puts = live.filter(q => q.to.n !== 'v').flatMap(q => (q.to.n ? numbers[q.p] : [0]).map(n => n + q.to.c)), short = hit && cap < Math.max(Math.max(v0, ...others) + (step > 1 ? 2 * step : 2), ...puts.map(n => n + step))
  const want = real.some(e => !good(e)) ? 'fails' : short || !cs.every(met) || all.some(c => open(c) && sidesOf(c, k => tried[k]).size < 2) || live.some(q => may.has(q) && !got.has(q) && q.guards.some(open)) ? 'unfinished' : 'holds'
  return { b, timed: false, kind, want, r: { numbers, wide: undefined, max: { v: cap } } }
}
// 候選值（§5.1、D566）：試的值由驗算自己挑，另外在 −30 到 90 的格子裡找實際的答案。
// 有答案時：說成立就是錯；沒有查完算沒找到，印出幾份。沒有答案時：說不成立就是錯
function genVals(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const b = [], sys = { per: 'system' }, how = pick(['param', 'param', 'fixed', 'for', 'field', 'stored', 'with', 'later']), n = how === 'with' ? 1 : 1 + ri(['field', 'stored'].includes(how) ? 2 : 3), ks = ['x', 'y', 'z'].slice(0, n), low = P(0.6) ? 0 : null, big = P(0.2), int = { type: 'integer', ...(low !== null ? { min: '0' } : {}), ...(big ? { min: '0', max: '80' } : {}) }
  const set = 5 + ri(10), noun = (key, type, x = {}) => b.push({ kind: 'noun', data: { key, type, ...x } }), later = how === 'later' ? 20 + ri(20) : 0
  noun('cfg', { type: 'integer', min: '0' }, { initial: String(set), ...sys })
  // 常數寫成加減出來的
  const con = () => { const c = [ri(20), ri(20)], r = rnd(); return r < 0.3 ? { x: o('add', L(c[0]), L(c[1])), v: c[0] + c[1] } : r < 0.5 ? { x: o('sub', L(c[0] + 10), L(c[1])), v: c[0] + 10 - c[1] } : r < 0.7 ? { x: o('add', N('cfg'), L(c[1])), v: set + c[1] } : { x: L(c[0]), v: c[0] } }
  const read = how === 'field' ? k => F(k) : how === 'stored' ? k => N(`s${k}`) : N, up = P(0.7), cs = []
  ks.forEach((k, i) => {
    const op = pick(up ? ['gt', 'gt', 'gte', 'eq'] : ['lt', 'lt', 'lte', 'eq']), gap = P(0.4) ? ri(4) : 0
    if (!i || P(0.15)) { const c = con(); cs.push({ x: o(op, read(k), c.x), is: e => CMPS[op](e[k], c.v) }) }
    else { const p = ks[i - 1], by = P(0.3) ? o('sub', read(k), read(p)) : null, sign = up ? 1 : -1; cs.push({ x: by && gap ? o(op, by, up ? L(gap) : L(-gap)) : o(op, read(k), gap ? o(up ? 'add' : 'sub', read(p), L(gap)) : read(p)), is: e => CMPS[op](e[k] - e[p], sign * gap) }) }
  })
  if (P(0.4)) { const c = con(), op = up ? 'lt' : 'gt', k = pick(ks); cs.push({ x: o(op, read(k), c.x), is: e => CMPS[op](e[k], c.v) }) } // 反方向的一條，讓一部分真的沒有
  if (later) { cs.push({ x: o('gt', read(ks[0]), o('add', N('lim'), L(3))), is: e => e[ks[0]] > later + 3 }); noun('lim', { type: 'integer', min: '0' }, { initial: '0', ...sys }); noun('shut', { type: 'boolean' }, { initial: false, ...sys }) }
  const body = o('all', ...cs.map(c => c.x)), F0 = big ? 0 : low ?? -30, T0 = big ? 80 : 90
  const claim = assert => b.push({ kind: 'rule', data: { expression: { claims: { c: { kind: 'invariant', ...(how === 'for' ? { for: ks } : {}), assert } } } } }), change = (key, params, set2, cond, x = {}) => { b.push({ kind: 'operation', data: { key, params, outcomes: [...(cond.length ? [{ key: 'no', kind: 'failure', changes: [] }] : []), { key: 'ok', kind: 'success', changes: Object.keys(set2), ...x }] } }); b.push({ kind: 'rule', data: { anchors: [...(Object.keys(set2).length ? [{ operationId: key, kind: 'effect', outcome: 'ok' }] : []), ...cond.map((_, i) => ({ operationId: key, kind: 'condition', outcome: 'no', predicate: `g${i}` }))], expression: { ...(Object.keys(set2).length ? { effects: [{ outcome: 'ok', set: set2 }] } : {}), ...(cond.length ? { predicates: Object.fromEntries(cond.map((c, i) => [`g${i}`, { predicate: c }])) } : {}) } } }) }
  for (const k of ks) noun(k, int, how === 'fixed' ? { outside: 'fixed', ...sys } : {})
  if (how === 'param' || how === 'later') { noun('on', { type: 'boolean' }, { initial: false, ...sys }); if (later) change('close', [], { lim: L(later), shut: L(true) }, []); change('go', ks, { on: L(true) }, [...(later ? [N('shut')] : []), ...(P(0.5) ? [body] : cs.map(c => c.x))]); claim(o('not', N('on'))) } else if (how === 'fixed' || how === 'for') claim(o('not', body))
  else if (how === 'stored') { for (const k of ks) noun(`s${k}`, int, { initial: F0 > 0 ? '1' : '0', ...sys }); change('put', ks, Object.fromEntries(ks.map(k => [`s${k}`, N(k)])), []); claim(o('not', body)) } else if (how === 'field') { noun('id', { type: 'enum', values: ['A'] }); noun('items', { type: 'list', identity: 'id', fields: { id: { type: 'enum', values: ['A'] }, ...Object.fromEntries(ks.map(k => [k, int])) } }, { initial: [], ...sys }); change('put', ks, { items: { edit: { add: [{ record: { id: { literal: { type: 'enum', value: 'A' } }, ...Object.fromEntries(ks.map(k => [k, N(k)])) } }] } } }, [o('not', { op: 'exists', list: 'items', as: 'r' })]); claim(o('not', { op: 'exists', list: 'items', as: 'r', holds: body })) } else { const c = con(); change('go', ks, {}, []); claim(o('not', { happens: { operationId: 'go', outcome: 'ok', with: { x: c.x } } })); cs.length = 0; cs.push({ is: e => e.x === c.v }) }
  let real = false
  const go = (i, e) => { if (real) return; if (i === n) { real = cs.every(c => c.is(e)); return } for (let v = F0; v <= T0; v++) go(i + 1, { ...e, [ks[i]]: v }) }
  if (n < 3) go(0, {}); else outer: for (let x = F0; x <= T0; x++) { if (n && !cs.filter((_, i) => i === 0).every(c => c.is({ x }))) continue; for (let y = F0; y <= T0; y++) { if (!cs[1].is({ x, y })) continue; for (let z = F0; z <= T0; z++) if (cs.every(c => c.is({ x, y, z }))) { real = true; break outer } } }
  if (how === 'stored' && cs.every(c => c.is(Object.fromEntries(ks.map(k => [k, F0 > 0 ? 1 : 0]))))) real = true
  return { b, timed: false, kind: 'invariant', real, how, r: { wide: undefined, size: 1, maxStates: 30000, maxMs: 8000, maxBytes: 4e8 } }
}
// 範圍自己決定時夠不夠大（17 章 §5.1，D571 (4)）：整數有加減也有直接設成的數、清單一次加好幾筆，另外改一個 boolean。和 plain 比，也比什麼範圍都不給的
function genLims(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const b = [], sys = { per: 'system' }, bool = { type: 'boolean' }, ints = P(0.4) ? ['n', 'm'] : ['n'], lists = P(0.6) ? ['ls'] : [], down = P(0.4)
  const noun = (key, type, initial) => b.push({ kind: 'noun', data: { key, type, initial, ...sys } })
  noun('g', bool, false)
  for (const k of ints) noun(k, down ? { type: 'integer' } : { type: 'integer', min: '0' }, String(ri(3)))
  for (const k of lists) noun(k, { type: 'list', fields: { k: bool } }, Array.from({ length: ri(3) }, () => ({ k: P(0.5) })))
  const size = { op: 'count', list: 'ls', as: 'r' }, num = () => lists.length && P(0.4) ? [size, L(ri(6))] : [N(pick(ints)), P(0.12) && ints[1] ? N('m') : L(ri(6) - (down ? 3 : 0))]
  const test = () => { const [x, k] = num(); return o(pick(['eq', 'neq', 'lt', 'lte', 'gt', 'gte']), x, k) }
  const move = k => pick([() => o('add', N(k), L(1)), () => o('add', N(k), L(1 + ri(3))), () => o('sub', N(k), L(1)), () => o('sub', N(k), L(1)), () => L(ri(12)), () => L(down ? -ri(12) : 4 + ri(8)), () => ints[1] ? o('add', N(ints[1 - ints.indexOf(k)]), L(ri(9))) : L(9)])()
  for (let i = 0; i < 2 + ri(3); i++) {
    const set = {}
    for (const k of ints) if (P(0.55)) set[k] = move(k)
    if (lists.length && P(0.5)) set.ls = { edit: { ...(P(0.25) ? { remove: { as: 'r', ...(P(0.5) ? { where: { field: 'k', of: 'r' } } : {}) } } : {}), add: Array.from({ length: 1 + ri(4) }, () => ({ record: { k: L(P(0.5)) } })) } }
    if (P(0.35) || !Object.keys(set).length) set.g = L(P(0.85))
    const guard = P(0.75) ? P(0.2) ? o('all', test(), test()) : test() : null
    b.push({ kind: 'operation', data: { key: `op${i}`, params: [], outcomes: [{ key: 'no', kind: 'failure', changes: [] }, { key: 'ok', kind: 'success', changes: Object.keys(set) }] } })
    b.push({ kind: 'rule', data: { anchors: [{ operationId: `op${i}`, kind: 'effect', outcome: 'ok' }, ...(guard ? [{ operationId: `op${i}`, kind: 'condition', outcome: 'no', predicate: `q${i}` }] : [])], expression: { effects: [{ outcome: 'ok', set }], ...(guard ? { predicates: { [`q${i}`]: { predicate: guard } } } : {}) } } })
  }
  const body = pick([() => o('not', N('g')), () => o('not', N('g')), test, () => o('any', o('not', N('g')), test())])(), kind = pick(['invariant', 'invariant', 'invariant', 'absence', 'reachability', 'recoverability'])
  b.push({ kind: 'rule', data: { expression: { claims: { c: kind === 'absence' ? { kind, after: L(true), never: o('not', body) } : kind === 'reachability' ? { kind, assert: o('not', body) } : { kind, assert: body } } } } })
  // 有放進來的操作（chosen.only）最多加幾筆，加上起始的，就是最少要放的筆數
  const leastRows = ops => lists.length ? b.find(x => x.data.key === 'ls').data.initial.length + Math.max(1, ...b.flatMap(x => x.data.expression?.effects ? [ops.includes(x.data.anchors[0].operationId) ? x.data.expression.effects[0].set.ls?.edit.add.length ?? 0 : 0] : [])) : 0
  return { b, timed: false, kind, lims: leastRows, r: { max: undefined, min: undefined, only: undefined, wide: undefined } }
}
// 好幾張決策表、好幾個 effect、看到不知道的（17 章 §1.4、§1.5，D570 (2)、(3)、(4)、(5)）：三個 boolean，照文字另外走一次（want），不經過驗算的程式。
// 不知道是 null。boolean 怎麼算都合型別，所以沒有「不知道會變成什麼」那一步；不知道從兩個 effect 算出不同的值來
function genMany(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const b = [], sys = { per: 'system' }, V = ['b0', 'b1', 'b2'], e0 = Object.fromEntries(V.map(k => [k, P(0.3)])), preds = {}, ops = []
  for (const k of V) b.push({ kind: 'noun', data: { key: k, type: { type: 'boolean' }, initial: e0[k], ...sys } })
  const mk = (x, f) => ({ x, f }), not = a => mk(o('not', a.x), e => { const v = a.f(e); return v === null ? null : !v })
  const both = (how, a, c) => mk(o(how, a.x, c.x), e => { const v = a.f(e); return v === null || v === (how === 'any') ? v : c.f(e) }) // 從左往右，看到不知道就是不知道
  const atom = h => h && P(0.35) ? (() => { const q = pick(ops), out = P(0.7) ? pick(q.outs) : undefined; return mk({ happens: { operationId: q.key, ...(out ? { outcome: out } : {}) } }, e => !!e.act && e.act[0] === q.key && (!out || e.act[1] === out)) })() : (() => { const k = pick(V); return mk(N(k), e => e[k]) })()
  const expr = (h, d) => d === 0 || P(0.45) ? atom(h) : P(0.4) ? not(expr(h, d - 1)) : both(pick(['all', 'any']), expr(h, d - 1), expr(h, d - 1))
  for (let i = 0, n = 2 + ri(2); i < n; i++) {
    const key = `op${i}`, outs = [...pick([[], ['f1'], ['f1', 'f2']]), ...pick([['s1'], ['s1'], ['s1', 's2']])].sort(() => rnd() - 0.5), fails = outs.filter(k => k[0] === 'f'), q = { key, outs, conds: [], tables: [], sets: {}, xs: [] }
    const rule = (anchor, x) => b.push({ kind: 'rule', data: { anchors: [{ operationId: key, ...anchor }], ...x } })
    if (fails.length) for (let j = ri(3); j > 0; j--) { const c = expr(false, 1), p = `p${Object.keys(preds).length}`, out = pick(fails); preds[p] = c.x; q.conds.push({ out: outs.indexOf(out), f: c.f, x: c.x }); rule({ kind: 'condition', outcome: out, predicate: p }) }
    for (let j = outs.includes('s2') ? 1 + ri(2) : ri(3); j > 0; j--) { // 有時整張寫滿，有時隨便幾列：會有缺口、矛盾
      const ins = P(0.5) ? [pick(V)] : V.slice(ri(2)).slice(0, 2), full = P(0.5), cell = () => P(0.75) ? P(0.5) : undefined
      const rows = (full ? ins.reduce((as, k) => as.flatMap(a => [{ ...a, [k]: true }, { ...a, [k]: false }]), [{}]) : Array.from({ length: 1 + ri(3) }, () => Object.fromEntries(ins.map(k => [k, cell()]).filter(z => z[1] !== undefined)))).map(when => ({ when, then: { result: pick(outs) } }))
      q.tables.push({ ins, rows }); rule({ kind: 'condition' }, { decisionTable: { key: `t${i}${j}`, inputs: ins, rules: rows } })
    }
    const effs = [] // 一個結果一到三條 effect，會改到同一個名詞
    for (const out of outs) if (out[0] === 's' || P(0.2)) { q.sets[out] = {}; for (let j = 1 + ri(3); j > 0; j--) { const set = {}; for (const k of V) if (P(0.4)) { const z = pick([() => { const v = P(0.5); return mk(L(v), () => v) }, () => atom(false), () => not(atom(false))])(); set[k] = z.x; q.xs.push([k, z.x]); (q.sets[out][k] ??= []).push(z.f) } if (Object.keys(set).length) effs.push([out, set]) } }
    b.push({ kind: 'operation', data: { key, params: [], outcomes: outs.map(k => ({ key: k, kind: k[0] === 'f' ? 'failure' : 'success', changes: Object.keys(q.sets[k] ?? {}) })) } })
    for (const [out, set] of effs) rule({ kind: 'effect', outcome: out }, { expression: { effects: [{ outcome: out, set }] } })
    ops.push(q)
  }
  const kind = pick(['invariant', 'invariant', 'absence', 'absence', 'reachability', 'recoverability', 'recoverability']), part = kind === 'absence' ? { after: expr(true, 1), ...(P(0.7) ? { until: expr(true, 1) } : {}), never: expr(true, 1) } : { assert: expr(true, 2), ...(kind === 'recoverability' && P(0.8) ? { when: expr(true, 1) } : {}) }
  b.push({ kind: 'rule', data: { expression: { predicates: Object.fromEntries(Object.entries(preds).map(([k, x]) => [k, { predicate: x }])) } } })
  b.push({ kind: 'rule', data: { expression: { claims: { c: { kind, ...Object.fromEntries(Object.entries(part).map(([k, z]) => [k, z.x])) } } } } })
  // 哪些相關（§6）：和主張無關的名詞，算它的 effect 也不算，不同也沒有關係
  const names = x => { const s = new Set(); JSON.stringify(x, (k, v) => { if (k === 'noun') s.add(v); if (k === 'operationId') s.add(v); return v }); return s }, used = names(Object.values(part).map(z => z.x))
  for (let n = -1; n !== used.size;) { n = used.size; for (const q of ops) if (used.has(q.key) || Object.values(q.sets).some(s => Object.keys(s).some(k => used.has(k)))) { used.add(q.key); for (const c of q.conds) for (const k of names(c.x)) used.add(k); for (const t of q.tables) for (const k of t.ins) used.add(k); for (const s of q.xs) if (used.has(s[0])) for (const k of names(s[1])) used.add(k) } }
  for (const q of ops) for (const s of Object.values(q.sets)) for (const k of Object.keys(s)) if (!used.has(k)) delete s[k]
  // 一次呼叫可能選到的結果：[哪幾個, 確定嗎]。每一個不知道的條件通過、不通過，每一張沒有答案的表給它的列寫過的每一個結果，全部搭配一次
  const chosen = (q, e) => {
    const isF = i => q.outs[i][0] === 'f', bad = [], maybe = [], open = [], told = []; let gap = false
    for (const c of q.conds) { const v = c.f(e); if (v === false) bad.push(c.out); if (v === null) maybe.push(c.out) }
    for (const t of q.tables) {
      const rs = t.rows.map(r => { for (const k of t.ins) if (r.when[k] !== undefined) { if (e[k] === null) return null; if (e[k] !== r.when[k]) return false } return true }), hit = new Set(t.rows.filter((r, i) => rs[i] === true).map(r => q.outs.indexOf(r.then.result)))
      if (!rs.includes(null) && hit.size === 1) { const [i] = hit; (isF(i) ? bad : told).push(i); continue }
      if (!rs.includes(null) && !hit.size) gap = true
      // 不知道的補成某些值，一列都對不上：可能落在缺口（D574 (1)）
      const ways = t.ins.reduce((as, k) => as.flatMap(a => e[k] === null ? [{ ...a, [k]: true }, { ...a, [k]: false }] : [{ ...a, [k]: e[k] }]), [{}])
      if (ways.some(w => !t.rows.some(r => t.ins.every(k => r.when[k] === undefined || r.when[k] === w[k])))) gap = true
      open.push([...new Set(t.rows.map(r => q.outs.indexOf(r.then.result)))])
    }
    let cs = [{ bad, told }]
    for (const i of maybe) cs = cs.flatMap(c => [c, { ...c, bad: [...c.bad, i] }])
    for (const rs of open) cs = cs.flatMap(c => rs.map(i => isF(i) ? { ...c, bad: [...c.bad, i] } : { ...c, told: [...c.told, i] }))
    const got = new Set(cs.flatMap(c => c.bad.length ? [Math.min(...c.bad)] : c.told.length ? c.told : q.outs.map((k, i) => i).filter(i => !isF(i)))), first = Math.min(...bad)
    const sure = !gap && (bad.length ? maybe.every(i => i > first) && open.every(rs => rs.filter(isF).every(i => i > first)) : !maybe.length && !open.length && got.size === 1)
    return [[...got].map(i => q.outs[i]), sure]
  }
  const steps = e => [[{ ...e, act: null }, true], ...ops.flatMap(q => { const [outs, sure] = chosen(q, e); return outs.map(k => { let ok = sure; const n = { ...e, act: [q.key, k] }; for (const [v, fs] of Object.entries(q.sets[k] ?? {})) { const vs = fs.map(f => f(e)); n[v] = vs.every(x => x === vs[0]) ? vs[0] : null; if (vs.length > 1 && (vs.includes(null) || n[v] === null)) ok = false } return [n, ok] }) })]
  const nodes = new Map(), at = (e, sure) => { const k = JSON.stringify([V.map(v => e[v]), e.act]); let z = nodes.get(k); if (!z) { nodes.set(k, z = { e, id: k, sure }); return [z, true] } const up = sure && !z.sure; if (up) z.sure = true; return [z, up] }, todo = [at({ ...e0, act: null }, true)[0]], first = todo[0]
  while (todo.length) { const z = todo.pop(); z.to = steps(z.e).map(([n, s]) => { const [y, fresh] = at(n, z.sure && s); if (fresh) todo.push(y); return [y, s] }) }
  const all = [...nodes.values()], val = (z, k) => part[k] ? part[k].f(z.e) : true
  let want
  if (kind === 'invariant') want = all.some(z => z.sure && val(z, 'assert') === false) ? 'fails' : all.every(z => val(z, 'assert') === true) ? 'holds' : 'unfinished'
  if (kind === 'reachability') want = all.some(z => z.sure && val(z, 'assert') === true) ? 'holds' : all.every(z => val(z, 'assert') === false) ? 'fails' : 'unfinished'
  if (kind === 'recoverability') {
    const back = (ok, only) => { const g = new Set(all.filter(ok)); for (let n = -1; n !== g.size;) { n = g.size; for (const z of all) if (!g.has(z) && z.to.some(([y, s]) => (s || !only) && g.has(y))) g.add(z) } return g }, can = back(z => val(z, 'assert') !== false, false), must = back(z => val(z, 'assert') === true, true)
    want = all.some(z => z.sure && val(z, 'when') === true && !can.has(z)) ? 'fails' : all.every(z => val(z, 'when') === false || must.has(z)) ? 'holds' : 'unfinished'
  }
  if (kind === 'absence') { // on：2 確定在看、1 可能在看、0 沒有。照 §2 的順序：先 until、再 never、再 after
    const seen = new Set(), t = []; let bad = false, doubt = false
    const go = (z, sure, on) => {
      const a = val(z, 'after')
      if (a !== false) { const v = part.never.f({ ...z.e, act: null }); if (a === null || v === null) doubt = true; if (v === true) { if (a === true && sure) bad = true; doubt = true } on = a === true ? 2 : Math.max(on, 1) }
      const k = `${z.id} ${sure} ${on}`; if (!seen.has(k)) { seen.add(k); t.push([z, sure, on]) }
    }
    go(first, true, 0)
    while (t.length) { const [z, sure, on] = t.pop(); for (const [y, s] of z.to) {
      const u = on && part.until ? val(y, 'until') : false, now = u === true ? 0 : u === null ? Math.min(on, 1) : on, sr = sure && s
      if (u === null) doubt = true
      if (now) { const v = val(y, 'never'); if (v !== false) doubt = true; if (v === true && now === 2 && sr) bad = true }
      go(y, sr, now)
    } }
    want = bad ? 'fails' : doubt ? 'unfinished' : 'holds'
  }
  return { b, timed: false, kind, want, r: { maxStates: 5000 } }
}
// 每一組值各自要碰到門檻（17 章 §5.1，D570 (7)、D571）：a、b 沒有上下限，k 是 0 到 2，分成 fixed、free、沒寫起始值、用參數存一次四種；有時另外有一份會放滿的清單、有時主張看的是抄過去的 n。
// 直接走到正負 60，有沒有反例（broken）；有的話不管上限多少都不能說成立
function genKeep(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const b = [], sys = { per: 'system' }, int = { type: 'integer' }, how = pick(['fixed', 'free', 'open', 'put']), log = P(0.4), copy = P(0.3), small = { type: 'integer', min: '0', max: '2' }, st = [ri(3), ri(3)]
  const nn = (key, type, x) => b.push({ kind: 'noun', data: { key, type, ...x } })
  nn('a', int, { initial: String(st[0]), ...sys }); nn('b', int, { initial: String(st[1]), ...sys })
  nn('k', small, { ...(how === 'fixed' || how === 'free' ? { outside: how } : {}), ...(how === 'put' ? { initial: '0' } : {}), ...sys })
  if (how === 'put') { nn('q', small, {}); nn('done', { type: 'boolean' }, { initial: false, ...sys }) }
  if (copy) nn('n', int, { initial: String(st[0]), ...sys })
  if (log) nn('log', { type: 'list', fields: { x: { type: 'boolean' } } }, { initial: [], ...sys })
  const plus = (x, k, c) => { let r = x; for (let i = 0; i < k; i++) r = o('add', r, N('k')); return c < 0 ? o('sub', r, L(-c)) : c > 0 ? o('add', r, L(c)) : r }, ops = []
  const add = (key, params, set, guard) => { b.push({ kind: 'operation', data: { key, params, outcomes: [{ key: 'no', kind: 'failure', changes: [] }, { key: 'ok', kind: 'success', changes: Object.keys(set) }] } }); b.push({ kind: 'rule', data: { anchors: [{ operationId: key, kind: 'effect', outcome: 'ok' }, ...(guard ? [{ operationId: key, kind: 'condition', outcome: 'no', predicate: `g_${key}` }] : [])], expression: { effects: [{ outcome: 'ok', set }], ...(guard ? { predicates: { [`g_${key}`]: { predicate: guard } } } : {}) } } }) }
  for (let i = 0, n = 1 + ri(2); i < n; i++) {
    const da = [ri(2), ri(3) - (P(0.3) ? 1 : 0)], db = [ri(2), ri(2)], mostly = log && P(0.6), wait = how === 'put' && P(0.7), few = P(0.25) ? 2 + ri(4) : null
    if (!da[0] && !da[1]) da[1] = 1
    const g = [...(wait ? [N('done')] : []), ...(few === null ? [] : [o('lt', N('b'), L(few))])]
    ops.push({ da, db, wait, few }); add(`op${i}`, [], { a: plus(N('a'), ...da), b: plus(N('b'), ...db), ...(mostly ? { log: { edit: { add: [{ record: { x: L(true) } }] } } } : {}) }, g.length > 1 ? o('all', ...g) : g[0])
  }
  if (how === 'put') add('put', ['q'], { k: N('q'), done: L(true) }, o('not', N('done')))
  if (copy) add('copy', [], { n: N('a') })
  const c = [pick([1, 2, 3, 6, 8]), P(0.5) ? 0 : ri(5) - 1], op = pick(['lte', 'lte', 'lt']), assert = o(op, N(copy ? 'n' : 'a'), plus(N('b'), ...c)), ok = s => { const l = copy ? s.n : s.a, r = s.b + c[0] * s.k + c[1]; return op === 'lt' ? l < r : l <= r }
  b.push({ kind: 'rule', data: { expression: { claims: { c: { kind: 'invariant', assert } } } } })
  const ks = how === 'put' ? [0] : [0, 1, 2], seen = new Map(), todo = []; let broken = false
  const see = s => { const id = JSON.stringify(s); if (Math.abs(s.a) > 60 || Math.abs(s.b) > 60 || seen.has(id) || seen.size > 40000) return; seen.set(id, s); if (!ok(s)) broken = true; todo.push(s) }
  for (const k of ks) see({ a: st[0], b: st[1], n: st[0], k, done: false })
  for (let i = 0; i < todo.length && !broken; i++) { const s = todo[i]; for (const q of ops) if ((!q.wait || s.done) && (q.few === null || s.b < q.few)) see({ ...s, a: s.a + q.da[0] * s.k + q.da[1], b: s.b + q.db[0] * s.k + q.db[1] }); if (copy) see({ ...s, n: s.a }); if (how === 'put' && !s.done) for (const k of [0, 1, 2]) see({ ...s, k, done: true }); if (how === 'free') for (const k of [0, 1, 2]) see({ ...s, k }) }
  const cap = 3 + ri(4)
  return { b, timed: false, kind: 'invariant', broken, r: { max: { a: cap, b: 3 + ri(4), n: cap }, min: { a: -4, b: -4, n: -4 }, size: 1 + ri(3), maxStates: 5000, wide: undefined } }
}
// 由操作建立的主體，沒有參數指出是哪一個：建立失敗的那一次說不出是對誰做的（17 章 §2，D570 (6)）。答案由 plain.mjs 列出來
function genBorn(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const b = [], sys = { per: 'system' }, own = { per: { lifecycleId: 'l' } }, B = { type: 'boolean' }, nn = (key, x) => b.push({ kind: 'noun', data: { key, type: B, ...x } })
  b.push({ kind: 'lifecycle', data: { key: 'l', initial: 'on', states: { on: { on: { stop: 'off' } }, off: { on: P(0.4) ? { stop: 'on' } : {} } } } })
  nn('open', { initial: P(0.5), ...sys }); nn('hot', { initial: false, ...own }); if (P(0.5)) nn('pin', { initial: P(0.5), ...sys })
  const pin = b.some(x => x.data.key === 'pin'), vars = ['open', ...(pin ? ['pin'] : [])], lit1 = k => P(0.5) ? N(k) : o('not', N(k))
  const add = (key, outs, guards, set, x = {}) => {
    b.push({ kind: 'operation', data: { key, params: [], outcomes: [...outs.map(k => ({ key: k, kind: 'failure', changes: [] })), { key: 'ok', kind: 'success', changes: Object.keys(set), ...x }] } })
    if (Object.keys(set).length) b.push({ kind: 'rule', data: { anchors: [{ operationId: key, kind: 'effect', outcome: 'ok' }], expression: { effects: [{ outcome: 'ok', set }] } } })
    guards.forEach((g, i) => b.push({ kind: 'rule', data: { anchors: [{ operationId: key, kind: 'condition', outcome: outs[i], predicate: `g_${key}${i}` }], expression: { predicates: { [`g_${key}${i}`]: { predicate: g } } } } }))
  }
  const mo = pick([[], ['closed'], ['closed'], ['closed', 'full']]); add('make', mo, mo.map(() => lit1(pick(vars))), {}, { creates: 'l' })
  if (P(0.7)) add('turn', [], [], { [pick(vars)]: pick([L(true), L(false), o('not', N('open'))]) })
  if (P(0.6)) add('hit', P(0.5) ? ['no'] : [], [], {})
  const useHit = b.some(x => x.kind === 'operation' && x.data.key === 'hit')
  if (P(0.6)) add('heat', ['cold'], [lit1(pick([...vars, 'hot']))], { hot: L(P(0.7)) }, P(0.4) ? { events: [{ lifecycleId: 'l', event: 'stop', whenUnavailable: 'cold' }] } : {})
  const heat = b.some(x => x.kind === 'operation' && x.data.key === 'heat')
  const atom = () => pick([() => { const k = pick(['make', 'make', 'make', ...(heat ? ['heat'] : []), ...(useHit ? ['hit'] : [])]), out = k === 'make' ? pick([undefined, 'ok', ...mo, ...mo]) : pick([undefined, 'ok']); return { happens: { operationId: k, ...(out ? { outcome: out } : {}) } } }, () => N('hot'), () => N(pick(vars)), () => ({ state: { lifecycleId: 'l' }, in: [pick(['on', 'off'])] })])()
  const expr = d => d === 0 || P(0.5) ? atom() : P(0.45) ? o('not', expr(d - 1)) : o(pick(['all', 'any']), expr(d - 1), expr(d - 1))
  const kind = pick(['invariant', 'invariant', 'reachability', 'reachability', 'absence', 'absence', 'recoverability', 'eventually'])
  b.push({ kind: 'rule', data: { expression: { claims: { c: { kind, ...(kind === 'absence' ? { after: expr(1), ...(P(0.5) ? { until: expr(1) } : {}), never: expr(1) } : { assert: expr(2), ...(['recoverability', 'eventually'].includes(kind) && P(0.7) ? { when: expr(1) } : {}) }) } } } } })
  return { b, timed: false, kind, r: { maxStates: 3000 } }
}
// genLims 的規格，有些結果多一條 effect 改同一個名詞（17 章 §1.4 第 6 點，D570 (2)）：整數設成別的值，清單多新增一筆。答案由 plain.mjs 列出來
function genTwice(seed) {
  const r = genLims(seed), extra = []
  for (const x of r.b) if (x.data.expression?.effects && P(0.6)) {
    const { outcome, set } = x.data.expression.effects[0], more = {}
    for (const [k, v] of Object.entries(set)) if (P(0.6)) more[k] = v.edit ? { edit: { add: [{ record: { k: L(P(0.5)) } }] } } : k === 'n' || k === 'm' ? pick([L(ri(3)), v, o('add', N(k), L(1)), o('add', L(1), N(k))]) : pick([v, L(P(0.5))])
    if (Object.keys(more).length) extra.push({ kind: 'rule', data: { anchors: [{ operationId: x.data.anchors[0].operationId, kind: 'effect', outcome }], expression: { effects: [{ outcome, set: more }] } } })
  }
  r.b.splice(-1, 0, ...extra)
  return { ...r, lims: () => 0 }
}
// 清單列了會改、沒寫 effect，又有 ref 指到它（D573 (1)、D574 (2)）。fills 是把沒寫的那一格換成清單的每一種內容：
// 作者補哪一種都可能，所以說得確定的結論，每一種補法都要一樣（用 plain.mjs 算，不用驗算的程式）
function genClear(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const b = [], sys = { per: 'system' }, idt = { type: 'enum', values: ['A', 'B'] }, mess = P(0.4), k = !mess && P(0.5), ref = { type: 'ref', list: 'L' }, id = v => lit('enum', v), T = lit('boolean', true)
  const noun = (key, type, x = {}) => b.push({ kind: 'noun', data: { key, type, ...x } }), rows = ids => ids.map(v => ({ id: v, ...(k ? { k: P(0.5) } : {}) })), some = pick([[], ['A'], ['B'], ['A', 'B']])
  noun('L', { type: 'list', identity: 'id', fields: { id: idt, ...(k ? { k: { type: 'boolean' } } : {}) } }, { initial: rows(some), ...sys })
  noun('h', { ...ref, optional: true }, { initial: some.length && P(0.6) ? pick(some) : null, ...sys })
  for (const v of ['g', 'c']) noun(v, { type: 'boolean' }, { initial: false, ...sys })
  noun('x', P(0.3) ? { ...ref, optional: true } : ref)
  const preds = {}, rule = data => b.push({ kind: 'rule', data }), has = v => ({ op: 'exists', list: 'L', as: 'r', ...(v ? { holds: o('eq', F('id'), v) } : {}) })
  const test = () => { const z = pick([() => N('c'), () => N('c'), () => N('g'), () => has(), () => has(id(pick(['A', 'B']))), () => o('isPresent', N('h')), () => o('eq', N('h'), id(pick(['A', 'B'])))])(); return P(0.3) ? o('not', z) : z }
  const oper = (key, params, sets, bare = [], guard = null) => {
    b.push({ kind: 'operation', data: { key, params, outcomes: [{ key: 'ok', kind: 'success', changes: [...Object.keys(sets), ...bare] }, { key: 'no', kind: 'failure', changes: [] }] } })
    if (guard) { const p = `p${Object.keys(preds).length}`; preds[p] = { predicate: guard }; rule({ anchors: [{ operationId: key, kind: 'condition', outcome: 'no', predicate: p }] }) }
    const e = { anchors: [{ operationId: key, kind: 'effect', outcome: 'ok' }], expression: { effects: [{ outcome: 'ok', set: sets }] } }
    if (Object.keys(sets).length || bare.length) rule(e)
    return e
  }
  const clr = oper('clr', [], { c: T, ...(P(0.2) ? { h: { absent: true } } : {}) }, ['L'], P(0.3) ? test() : null)
  const msh = mess ? oper('msh', [], { [pick(['c', 'g'])]: L(P(0.7)) }, ['h']) : null // h 也不知道是什麼
  for (let i = 0, n = 1 + ri(2); i < n; i++) {
    const x = P(0.6), who = x ? N('x') : id(pick(['A', 'B'])), set = {}
    if (P(0.6)) set.g = L(P(0.8))
    if (P(0.35)) set.h = x ? N('x') : P(0.5) ? { absent: true } : N('h')
    if (P(0.35)) set.L = { edit: { remove: { as: 'r', where: o('eq', F('id'), who) } } }
    if (!Object.keys(set).length) set.g = T
    oper(`op${i}`, x ? ['x'] : [], set, [], P(0.7) ? test() : null)
  }
  const kind = pick(['invariant', 'invariant', 'reachability', 'reachability', 'absence', 'recoverability'])
  rule({ expression: { predicates: preds } })
  rule({ expression: { claims: { c: { kind, ...(kind === 'absence' ? { after: test(), never: test() } : { assert: test() }), ...(kind === 'recoverability' ? { when: test() } : {}) } } } })
  const all = ['A', 'B'].reduce((as, v) => as.flatMap(a => [a, ...(k ? [true, false] : [undefined]).map(z => [...a, { id: v, ...(k ? { k: z } : {}) }])]), [[]])
  // h 的補法要一定合型別：那一筆還在才指它，不然是空的
  const into = v => ({ op: 'if', condition: has(id(v)), then: id(v), else: { absent: true } }), hs = msh ? [{ absent: true }, N('h'), into('A'), into('B')] : [null]
  const fills = all.flatMap(c => hs.map(h => { const set = clr.expression.effects[0].set; return b.map(x => x.data === msh && msh ? { ...x, data: { ...msh, expression: { effects: [{ outcome: 'ok', set: { ...msh.expression.effects[0].set, h } }] } } } : x.data !== clr ? x : { ...x, data: { ...clr, expression: { effects: [{ outcome: 'ok', set: { ...set, L: { edit: { remove: { as: 'r' }, ...(c.length ? { add: c.map(r => ({ record: { id: id(r.id), ...(k ? { k: L(r.k) } : {}) } })) } : {}) } } } }] } } }) }))
  return { b, timed: false, kind, fills, r: { size: 2, maxStates: 3000 } }
}
// 每一個 bb（兩個）各存一個指到 L 的 ref，一開始可能就有值；別的操作移除 L 的那一筆。每一步都直接算得出來，
// 只有存著的 ref 指不到、識別值重複時是「不知道會變成什麼」。沒有碰過的、碰到但沒有改到的主體也都照它們的值看（D573 (2)）
function genLead(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const b = [], sys = { per: 'system' }, own = { per: { noun: 'bb' } }, idt = { type: 'enum', values: ['A', 'B'] }, id = v => lit('enum', v), noun = (key, type, x = {}) => b.push({ kind: 'noun', data: { key, type, ...x } })
  const first = P(0.6) ? pick(['A', 'B']) : null, rows0 = P(0.6) ? ['A', 'B'] : first ? [first] : pick([[], ['A'], ['B']]), ref = { type: 'ref', list: 'L' }, half = P(0.3)
  noun('L', { type: 'list', identity: 'id', fields: { id: idt } }, { initial: rows0.map(v => ({ id: v })), ...sys })
  noun('bb', { type: 'enum', values: ['P', 'Q'] }); noun('lead', { ...ref, optional: true }, { initial: first, ...own }); noun('x', ref); for (const k of ['g', 'h']) noun(k, { type: 'boolean' }, { initial: false, ...sys })
  const preds = {}, rule = data => b.push({ kind: 'rule', data }), ops = [], names = x => { const s = []; JSON.stringify(x, (k, v) => { if (k === 'noun' || k === 'list') s.push(v); return v }); return s }
  const test = own => { // t：運算式，f(s, i)：i 是這次碰到的那一個
    const v = pick(['A', 'B']), z = pick([...(own ? [() => [o('isPresent', N('lead')), (s, i) => s.lead[i] !== null], () => [o('isPresent', N('lead')), (s, i) => s.lead[i] !== null]] : []), () => [N('g'), s => s.g], () => [N('h'), s => s.h], () => [{ op: 'exists', list: 'L', as: 'r', holds: o('eq', F('id'), id(v)) }, s => s.L.includes(v)]])()
    return P(0.35) ? [o('not', z[0]), (s, i) => !z[1](s, i)] : z
  }
  for (let i = 0, n = 2 + ri(2); i < n; i++) {
    const key = `op${i}`, mine = P(0.5), v = pick(['A', 'B']), x = P(0.35), set = {}, fs = [], params = [...(mine ? ['bb'] : []), ...(x ? ['x'] : [])]
    const flag = pick(['g', 'h']), to = P(0.8); set[flag] = L(to); fs.push(s => { s[flag] = to })
    const what = i === 0 ? 'cut' : pick(['cut', 'add', 'lead', 'none'])
    if (what === 'cut') { set.L = { edit: { remove: { as: 'r', where: o('eq', F('id'), x ? N('x') : id(v)) } } }; fs.push((s, j, y) => { s.L = s.L.filter(z => z !== (x ? y : v)) }) }
    if (what === 'add') { set.L = { edit: { add: [{ record: { id: id(v) } }] } }; fs.push(s => { s.L = [...s.L, v].sort() }) }
    if (what === 'lead' && mine) { set.lead = x ? N('x') : { absent: true }; fs.push((s, j, y) => { s.lead[j] = x ? y : null }) }
    b.push({ kind: 'operation', data: { key, params, outcomes: [{ key: 'ok', kind: 'success', changes: Object.keys(set) }, { key: 'no', kind: 'failure', changes: [] }] } })
    const c = P(0.7) || (mine && what !== 'lead') ? test(mine) : null
    if (c) { const p = `p${i}`; preds[p] = { predicate: c[0] }; rule({ anchors: [{ operationId: key, kind: 'condition', outcome: 'no', predicate: p }] }) }
    rule({ anchors: [{ operationId: key, kind: 'effect', outcome: 'ok' }], expression: { effects: [{ outcome: 'ok', set }] } })
    ops.push({ mine, x, c: c?.[1], fs, writes: Object.keys(set), reads: [...(c ? names(c[0]) : []), ...(x ? ['L'] : [])] })
  }
  const kind = pick(['invariant', 'invariant', 'reachability', 'reachability', 'recoverability']), as = test(false), when = kind === 'recoverability' && P(0.7) ? test(false) : null
  rule({ expression: { predicates: preds } })
  rule({ expression: { claims: { c: { kind, assert: as[0], ...(when ? { when: when[0] } : {}) } } } })
  // 有關的操作（§6）：會改到有關的名詞的；它讀的、會改的 L 和 lead（可能不合型別、指不到）也有關
  const used = new Set([...names(as[0]), ...(when ? names(when[0]) : [])]), on = new Set()
  for (let n = -1; n !== used.size + on.size;) { n = used.size + on.size; for (const q of ops) if (q.writes.some(k => used.has(k))) { on.add(q); for (const k of [...q.reads, ...q.writes.filter(k => k === 'L')]) used.add(k); if (q.writes.includes('L')) used.add('lead') } if (used.has('lead')) used.add('L') }
  const top = { top: true, to: [] }, nodes = new Map(), todo = [], at = s => { const k = JSON.stringify(s); if (!nodes.has(k)) { const z = { s, to: [] }; nodes.set(k, z); todo.push(z) } return nodes.get(k) }
  at({ L: [...rows0], lead: [first, first], g: false, h: false }); let lost = false
  while (todo.length) { const z = todo.pop(); for (const q of on) for (let j = 0; j < (q.mine ? 2 : 1); j++) for (const y of q.x ? z.s.L : [null]) if (!q.c || q.c(z.s, j)) {
    const s = structuredClone(z.s); for (const f of q.fs) f(s, j, y)
    if (new Set(s.L).size < s.L.length || s.lead.some(v => v !== null && !s.L.includes(v))) { lost = true; z.to.push(top) } else z.to.push(at(s))
  } }
  const all = [...nodes.values()], yes = z => as[1](z.s), back = from => { const g = new Set(from); for (let n = -1; n !== g.size;) { n = g.size; for (const z of all) if (!g.has(z) && z.to.some(y => g.has(y))) g.add(z) } return g }
  let want
  if (kind === 'invariant') want = all.some(z => !yes(z)) ? 'fails' : lost ? 'unfinished' : 'holds'
  if (kind === 'reachability') want = all.some(yes) ? 'holds' : lost ? 'unfinished' : 'fails'
  if (kind === 'recoverability') { const at = z => !when || when[1](z.s), can = back([...all.filter(yes), top]), must = back(all.filter(yes)); want = all.some(z => at(z) && !can.has(z)) ? 'fails' : !lost && all.every(z => !at(z) || must.has(z)) ? 'holds' : 'unfinished' }
  // 放一個主體、不給個數的也問：說得確定的不能和上面相反，也不能在這裡說不出來時說得出來
  return { b, timed: false, kind, want, leads: half ? { size: 3, maxStates: 5000 } : { size: 3, subjects: 1, maxStates: 5000 }, r: { size: 3, subjects: 2, maxStates: 5000 } }
}
// 整數（fresh 挑的編號，或參數）和小數比：5 和 5.0 是同一個值（D587）。小數是參數、挑的、fixed 或寫死的，只有十幾個值，全部列出來算。
// 存著的小數剛好是整數時，它和編號用 eq 比過就有關，之後 fresh 要避開它；比大小的不避開（§1.1、D587 (13)）
function genDec(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const scale = 1 + ri(2), u = scale === 1 ? 2 : 25, base = 2 + ri(5), lo = base * 10 ** scale - u * ri(3), hi = lo + u * (1 + ri(3)), dec = v => (v / 10 ** scale).toFixed(scale), B = { type: 'boolean' }, sys = { per: 'system' }
  const DT = { type: 'decimal', scale, min: dec(lo), max: dec(hi) }, ds = Array.from({ length: hi - lo + 1 }, (_, i) => lo + i), pickId = P(0.65), I = pickId ? { type: 'integer', min: '1' } : { type: 'integer', min: '0', max: '9' }, ns = Array.from({ length: pickId ? 30 : 10 }, (_, i) => i + (pickId ? 1 : 0))
  const way = pick(['param', 'param', 'chosen', 'fixed', 'said', 'row']), first = !['fixed', 'said'].includes(way) && P(0.5), how = pick(['eq', 'eq', 'neq', 'lt', 'gte']), b = [], noun = (key, type, x = {}) => b.push({ kind: 'noun', data: { key, type, ...x } })
  const op = (key, params, set, when, choices) => { b.push({ kind: 'operation', data: { key, params, outcomes: [{ key: 'ok', kind: 'success', changes: Object.keys(set), ...(choices ? { choices } : {}) }, { key: 'no', kind: 'failure', changes: [] }] } }); b.push({ kind: 'rule', data: { anchors: [{ operationId: key, kind: 'condition', outcome: 'no', predicate: `g_${key}` }], expression: { predicates: { [`g_${key}`]: { predicate: when } } } } }); b.push({ kind: 'rule', data: { anchors: [{ operationId: key, kind: 'effect', outcome: 'ok' }], expression: { effects: [{ outcome: 'ok', set }] } } }) }
  noun('n', I); noun('last', { ...I, optional: true }, { initial: null, ...sys }); noun('h', B, { initial: false, ...sys }); noun('g', B, { initial: false, ...sys })
  const said = dec(pick(ds)), all = (...x) => o('all', ...x)
  if (way === 'fixed') noun('lim', DT, { outside: 'fixed', ...sys })
  else if (way === 'row') { noun('d', DT); noun('rows', { type: 'list', fields: { v: DT } }, { initial: [], ...sys }); op('set', ['d'], { rows: { edit: { add: [{ record: { v: N('d') } }] } }, h: L(true) }, o('not', N('h'))) }
  else if (way !== 'said') { noun('d', DT); noun('lim', { ...DT, optional: true }, { initial: null, ...sys }); op('set', way === 'param' ? ['d'] : [], { lim: N('d'), h: L(true) }, o('not', N('h')), way === 'chosen' ? [{ noun: 'd' }] : undefined) }
  op('take', pickId ? [] : ['n'], { last: N('n'), g: L(true) }, all(o('not', N('g')), ...(first ? [N('h')] : [])), pickId ? [{ noun: 'n', fresh: true }] : undefined)
  const sides = x => P(0.5) || ['lt', 'gte'].includes(how) ? o(how, N('last'), x) : o(how, x, N('last')), hit = way === 'row' ? all(o('isPresent', N('last')), { op: 'exists', list: 'rows', as: 'r', holds: sides(F('v')) }) : all(o('isPresent', N('last')), ...(['fixed', 'said'].includes(way) ? [] : [o('isPresent', N('lim'))]), sides(way === 'said' ? lit('decimal', said) : N('lim')))
  const t10 = 10 ** scale, test = (n, d) => how === 'eq' ? n * t10 === d : how === 'neq' ? n * t10 !== d : how === 'lt' ? n * t10 < d : n * t10 >= d
  const shun = pickId && ['eq', 'neq'].includes(how) && (first || way === 'fixed'), lims = way === 'said' ? [Math.round(Number(said) * t10)] : ds
  const yes = lims.some(d => ns.some(n => test(n, d) && !(shun && n * t10 === d))), blind = !yes && lims.some(d => ns.some(n => test(n, d))) // blind：挑不到是因為編號不會重複，不能說確定
  const forced = seed => {
    for (const [name, c] of [['invariant', { kind: 'invariant', assert: o('not', hit) }], ['reachability', { kind: 'reachability', assert: hit }], ['absence', { kind: 'absence', after: L(true), never: hit }]]) {
      const spec = [...b, { kind: 'rule', data: { expression: { claims: { c } } } }]
      let a; try { a = truth(spec, 'c', {}, { maxStates: 20000, maxMs: 4000 }) } catch (e) { rep(seed, `例外 ${e.stack}`); continue }
      countIt(spec, a.verdict, seed, { maxStates: 3000, maxMs: 500 })
      const ids = a.limits?.includes('ids'), reach = c.kind === 'reachability', say = `${pickId ? '編號' : '參數'} ${how} ${reach ? '走得到' : '不會'} ${yes ? '有' : blind ? '挑不到' : '沒有'}:${a.verdict}${ids ? '+ids' : ''}`; forcedStats[say] = (forcedStats[say] ?? 0) + 1
      const ok = yes ? a.verdict === (reach ? 'holds' : 'fails') : blind ? a.verdict === 'unfinished' || (!reach && a.verdict === 'holds' && ids) : a.verdict === (reach ? 'fails' : 'holds') || (pickId && a.verdict === 'unfinished')
      if (!ok) rep(seed, `整數和小數比（${way}，${first ? '先存小數' : '先後都可以'}，${how}，${name}）：${yes ? '會' : '不會'}發生，驗算是 ${a.verdict}${ids ? '，有 ids' : ''}`, [a.reason, dec(lo), dec(hi), said, a.cex])
      if (a.cex && a.verdict === (reach ? 'holds' : 'fails')) { const p = replay(spec, 'c', {}, a.cex, {}); if (!p.ok) rep(seed, `整數和小數比，重放不過（${name}）：${p.why}`, a.cex) }
    }
  }
  return { b, forced }
}
// 一般的文字全部換成帶樣式或長度的（產品沒有 uuid 型別，編號會這樣寫）：當識別欄位、參數、fresh 挑的和 for；指出主體的在 genUsed。
// 原本就有的值都合樣式，又用不完，所以意思和原本相同：另外一步一步列出來的用原本那一份
function genStyle(seed) {
  const z = [genIds, genBorn, gen, genHap][seed % 4](seed)
  const x = [{ pattern: '[-A-Za-z0-9]*' }, { maxLength: 30 }, { pattern: '[-A-Za-z0-9]+', maxLength: 36 }][Math.floor(hash(seed, 1) * 3)]
  return { b: swapText(z.b, x), timed: z.timed, kind: z.kind, plainOf: z.b }
}
// ── 直接問受影響的值 ──
// 下面三個產生器都自己另外算一份答案：把狀態寫成一般的資料，next 列出每一步，全部走完再看主張（不經過驗算的程式）
function explore(inits, next) {
  const seen = new Map(), q = []
  const put = s => { const k = JSON.stringify(s); if (!seen.has(k)) { seen.set(k, { s, to: [] }); q.push(k) } return k }
  inits.forEach(put)
  for (let i = 0; i < q.length; i++) { const n = seen.get(q[i]); for (const s of next(structuredClone(n.s))) n.to.push(put(s)) }
  return [...seen.values()].map(n => ({ s: n.s, to: n.to.map(k => seen.get(k).s) }))
}
// 寫規格的小工具。op 的條件擋下來時是 no
function writer(kind0 = 'condition') {
  const b = [], sys = { per: 'system' }; let n = 0
  const rule = (anchor, x) => b.push({ kind: 'rule', data: { ...(anchor ? { anchors: [anchor] } : {}), ...x } })
  const noun = (key, type, x = {}) => b.push({ kind: 'noun', data: { key, type, ...x } }), own = (key, type, initial) => noun(key, type, { initial, ...sys })
  const pred = e => { const k = `a${n++}`; return [k, { expression: { predicates: { [k]: { predicate: e } } } }] }
  const cond = (operationId, e, kind = kind0, outcome = 'no') => { const [predicate, x] = pred(e); rule({ operationId, kind, outcome, predicate }, x) }
  const eff = (operationId, outcome, set) => rule({ operationId, kind: 'effect', outcome }, { expression: { effects: [{ outcome, set }] } })
  const op = (key, params, set, e, x = {}) => { b.push({ kind: 'operation', data: { key, params, outcomes: [{ key: 'ok', kind: 'success', changes: Object.keys(set), ...x }, { key: 'no', kind: 'failure', changes: [] }] } }); if (Object.keys(set).length) eff(key, 'ok', set); if (e) cond(key, e) }
  const spec = c => [...b, { kind: 'rule', data: { expression: { claims: { c } } } }]
  return { b, sys, rule, noun, own, pred, cond, eff, op, spec }
}
const all = (...x) => x.length === 1 ? x[0] : o('all', ...x), any = (...x) => x.length === 1 ? x[0] : o('any', ...x), not = x => o('not', x), eq = (x, y) => o('eq', x, y)
const ENUM = (...values) => ({ type: 'enum', values }), INT = (min, max) => ({ type: 'integer', min: String(min), ...(max === undefined ? {} : { max: String(max) }) }), BOO = { type: 'boolean' }
// 一份規格的幾個問法。want：holds、fails；loose：靠編號、數字的限定時可以是沒有查完
const askAll = (title, asks) => seed => {
  for (const [name, spec, want, loose] of asks) {
    let a; try { a = truth(spec, 'c', {}, { maxStates: 20000, maxMs: 4000 }) } catch (e) { rep(seed, `例外 ${e.stack}`); continue }
    const say = `${title} ${name} ${want}:${a.verdict}`; forcedStats[say] = (forcedStats[say] ?? 0) + 1; countIt(spec, a.verdict, seed, { maxStates: 3000, maxMs: 500 })
    if (a.verdict !== want && !(a.verdict === 'unfinished' && loose)) rep(seed, `${title}（${name}）：另外算是 ${want}，驗算是 ${a.verdict}`, [a.reason, a.limits, a.cex])
    const kind = spec.at(-1).data.expression.claims.c.kind
    if (a.cex && a.verdict === (kind === 'reachability' ? 'holds' : 'fails')) { const p = replay(spec, 'c', {}, a.cex, {}); if (!p.ok) rep(seed, `${title}（${name}），重放不過：${p.why}`, a.cex) }
  }
}
// 31 條真實主張用到、別的產生器裡拿掉多半不會改變答案的寫法：每一份挑一種，主張直接問它影響的那個值
function genAsk(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const w = writer(maybe(seed, 1, 0.3) ? 'permission' : 'condition'), { noun, own, op, spec } = w, asks = [], way = ['list', 'list', 'list', 'fixed', 'free', 'table', 'table', 'happens', 'each', 'style', 'style'][seed % 11]
  const ask2 = (nodes, e, test) => { asks.push(['永遠不會', spec({ kind: 'invariant', assert: not(e) }), nodes.some(n => test(n.s)) ? 'fails' : 'holds'], ['走得到', spec({ kind: 'reachability', assert: e }), nodes.some(n => test(n.s)) ? 'holds' : 'fails']) }, both = ask2
  if (way === 'list') { // 清單的一個欄位：逐筆改、刪、加，開頭的內容，和有條件的 count、exists、forall
    const kind = pick(['enum', 'integer', 'text', 'ref', 'boolean']), V = kind === 'boolean' ? [true, false] : kind === 'integer' ? ['0', '1', '2'] : kind === 'text' ? ['ab', 'ij', 'xy'] : ['X', 'Y', 'Z'], lv = v => lit(kind === 'ref' ? 'enum' : kind, v), ids = ['A', 'B', 'C'].slice(0, 2 + ri(2)), keyed = P(0.7)
    if (kind === 'ref') own('tags', { type: 'list', identity: 'id', fields: { id: ENUM(...V) } }, V.map(id => ({ id })))
    const ft = kind === 'enum' ? ENUM(...V) : kind === 'integer' ? INT(0, 2) : kind === 'text' ? { type: 'text' } : kind === 'boolean' ? BOO : { type: 'ref', list: 'tags' }, row = (id, v) => ({ id, f: v }), init = ids.filter(() => P(0.45)).slice(0, 2).map(id => row(id, pick(V)))
    noun('id', ENUM(...ids)); own('rows', { type: 'list', ...(keyed ? { identity: 'id' } : {}), fields: { id: ENUM(...ids), f: ft } }, init)
    // 值寫死；ref 沒有寫死的值，改用參數存進去，條件再限定是哪一個
    const steps = [], set = v => kind === 'ref' ? N('v') : lv(v), ps = kind === 'ref' ? (noun('v', { type: 'ref', list: 'tags' }), ['v']) : [], is = v => kind === 'ref' ? [eq(N('v'), lv(v))] : []
    const inRows = { op: 'exists', list: 'rows', as: 'r', holds: eq(F('id'), N('id')) }, size = { op: 'count', list: 'rows', as: 'r' }
    { const v = pick(V); op('put', ['id', ...ps], { rows: { edit: { add: [{ record: { id: N('id'), f: set(v) } }] } } }, all(not(inRows), o('lt', size, L(2)), ...is(v))); steps.push(rs => rs.length < 2 ? ids.filter(id => !rs.some(r => r.id === id)).map(id => [...rs, row(id, v)]) : []) }
    if (P(0.8)) { const [x, y] = [pick(V), pick(V)]; op('chg', ps, { rows: { edit: { change: { as: 'r', where: eq(F('f'), lv(x)), set: { f: set(y) } } } } }, is(y)[0]); steps.push(rs => [rs.map(r => r.f === x ? row(r.id, y) : r)]) }
    if (P(0.7)) { const x = pick(V); op('del', [], { rows: { edit: { remove: { as: 'r', where: eq(F('f'), lv(x)) } } } }); steps.push(rs => [rs.filter(r => r.f !== x)]) }
    const sort = rs => rs.sort((p, q) => p.id < q.id ? -1 : 1), run = on => explore([sort(structuredClone(init))], rs => steps.filter((_, i) => on(i)).flatMap(f => f(rs)).map(sort)), nodes = run(() => true)
    // 少一個操作，或一開始是空的，答案就不同的問題排前面：那個操作（或開頭的內容）才真的有關係
    const less = [...steps.map((_, i) => run(j => j !== i)), explore([[]], rs => steps.flatMap(f => f(rs)).map(sort))], qs = []
    const both = (ns, e, test) => qs.push({ e, test, same: less.map(z => z.some(n => test(n.s)) === ns.some(n => test(n.s))) })
    for (const v of V) for (let c = 0; c < 3; c++) {
      const cmp = pick(['gt', 'gte', 'lt', 'lte']), T2 = { gt: (x, y) => x > y, gte: (x, y) => x >= y, lt: (x, y) => x < y, lte: (x, y) => x <= y }[cmp], hit = eq(F('f'), lv(v)), n = s => s.filter(r => r.f === v).length
      both(nodes, o(cmp, { ...size, where: hit }, L(c)), s => T2(n(s), c)) // rows 沒有識別欄位時一樣：id 由條件擋住不重複
      both(nodes, all({ op: 'forall', list: 'rows', as: 'r', holds: hit }, o('gte', size, L(1))), s => s.length >= 1 && n(s) === s.length)
      both(nodes, { op: 'exists', list: 'rows', as: 'r', holds: hit }, s => n(s) > 0)
    }
    const aim = ri(less.length), take = [...qs.filter(q => !q.same[aim]), ...qs.filter(q => q.same[aim] && q.same.includes(false)), ...qs].slice(0, 3)
    for (const { e, test } of take) ask2(nodes, e, test)
  }
  if (way === 'fixed') { // 設定是 fixed 的整數，assume 限定它；加減之後比
    const lo = ri(2), m = 1 + ri(3), from = ri(2), sub = P(0.6), least = 1 + ri(2)
    const mode = P(0.5) ? ['X', 'Y'] : null, off = pick(['X', 'Y']), isOff = eq(N('mode'), lit('enum', off)) // 有時另外有一個 enum 的設定，是 off 時不能加
    if (mode) noun('mode', ENUM(...mode), { outside: 'fixed', ...w.sys })
    noun('cap', INT(lo, 3), { outside: 'fixed', ...w.sys }); own('n', INT(0, 4), String(from)); op('inc', [], { n: o('add', N('n'), L(1)) }, all(...(mode ? [not(isOff)] : []), sub ? o('gt', o('sub', N('cap'), N('n')), L(0)) : o('lt', N('n'), N('cap')))); op('dec', [], { n: o('sub', N('n'), L(1)) }, o('gt', N('n'), L(0)))
    for (const given of [false, true]) for (const [e, t] of [[o('gt', N('n'), L(m)), s => s.n > m], [not(o('lte', N('n'), N('cap'))), s => s.n > s.cap], [o('gte', o('sub', N('n'), N('cap')), L(1)), s => s.n - s.cap >= 1], [all(o('lte', N('cap'), L(m)), o('gte', N('n'), L(m))), s => s.cap <= m && s.n >= m], ...(mode ? [[all(isOff, o('gt', N('n'), L(0))), s => s.mode === off && s.n > 0], [all(not(isOff), o('gt', N('n'), L(0))), s => s.mode !== off && s.n > 0]] : [])]) {
      const caps = [0, 1, 2, 3].filter(c => c >= lo && (!given || c >= least)), nodes = explore(caps.flatMap(cap => (mode ?? ['-']).map(mode => ({ cap, mode, n: from }))), s => [...(s.n < s.cap && !(mode && s.mode === off) ? [{ ...s, n: s.n + 1 }] : []), ...(s.n > 0 ? [{ ...s, n: s.n - 1 }] : [])])
      asks.push([given ? 'fixed 有 assume' : 'fixed', spec({ kind: 'invariant', ...(given ? { assume: o('gte', N('cap'), L(least)) } : {}), assert: not(e) }), nodes.some(n => t(n.s)) ? 'fails' : 'holds'])
    }
  }
  if (way === 'free') { // 外面隨時會改的開關
    const on = P(0.5), on2 = P(0.5), on3 = P(0.5), is = v => v ? N('open') : not(N('open'))
    noun('open', BOO, { outside: 'free', ...w.sys }); own('done', BOO, false); own('shut', BOO, false); op('go', [], { done: L(true) }, is(on)); op('stop', [], { shut: L(true) }, all(N('done'), is(on2)))
    const flip = s => [s, { ...s, open: !s.open }], nodes = explore([true, false].map(open => ({ open, done: false, shut: false })), s => [...flip(s), ...(s.open === on ? flip({ ...s, done: true }) : []), ...(s.done && s.open === on2 ? flip({ ...s, shut: true }) : [])])
    both(nodes, N('done'), s => s.done); both(nodes, N('shut'), s => s.shut); both(nodes, all(N('shut'), is(on3)), s => s.shut && s.open === on3); both(nodes, all(N('shut'), not(N('done'))), s => s.shut && !s.done)
  }
  if (way === 'table') { // 決策表挑成功的結果，有時另外有外部決定的結果
    const stop = P(0.4), env = !stop && P(0.6), flip = P(0.5), by = pick(['param', 'state']), m = 1 + ri(2) // 選到失敗時，外部決定的結果只是可能（§1.5），所以不和 stop 一起
    noun('vip', BOO); own('n', INT(0, 3), '0'); own('k', INT(0, 2), '0'); op('inc', [], { k: o('add', N('k'), L(1)) }, o('lt', N('k'), L(2)))
    const [big, x] = w.pred(by === 'param' ? N('vip') : o('gte', N('k'), L(m))); w.b.push({ kind: 'rule', data: x })
    const out = (key, more = {}) => ({ key, kind: 'success', changes: ['n'], ...more })
    w.b.push({ kind: 'operation', data: { key: 'pay', params: by === 'param' ? ['vip'] : [], outcomes: [out('ok'), out('big'), ...(env ? [out('late', { source: 'environment' })] : []), { key: 'no', kind: 'failure', changes: [] }] } })
    for (const [k, v] of [['ok', 1], ['big', 2], ...(env ? [['late', 3]] : [])]) w.eff('pay', k, { n: L(v) })
    const yes = flip ? 'ok' : 'big', other = stop ? 'no' : flip ? 'big' : 'ok'
    w.rule({ operationId: 'pay', kind: 'condition' }, { decisionTable: { key: 'tb', inputs: [big], rules: [{ when: { [big]: true }, then: { result: yes } }, { when: { [big]: false }, then: { result: other } }] } })
    const V = { ok: 1, big: 2 }, nodes = explore([{ n: 0, k: 0 }], s => [...(s.k < 2 ? [{ ...s, k: s.k + 1 }] : []), ...(by === 'param' ? [true, false] : [s.k >= m]).flatMap(t => { const r = t ? yes : other; return r === 'no' ? [] : [{ ...s, n: V[r] }, ...(env ? [{ ...s, n: 3 }] : [])] })])
    for (const v of [1, 2, 3]) both(nodes, all(eq(N('n'), L(v)), o('lt', N('k'), L(m))), s => s.n === v && s.k < m)
  }
  if (way === 'happens') { // 做過（帶什麼參數）之後、另一件事之前
    const V = ['X', 'Y', 'Z'], ban = pick([null, ...V]), twice = P(0.5), reset = P(0.6), e = v => lit('enum', v)
    noun('p', ENUM(...V)); own('last', { ...ENUM(...V), optional: true }, null)
    op('pay', ['p'], { last: N('p') }, all(...(ban ? [o('neq', N('p'), e(ban))] : []), ...(twice ? [not(o('isPresent', N('last')))] : []), L(true))); op('back', [], { last: { absent: true } }, reset ? o('isPresent', N('last')) : L(false))
    const hap = (operationId, v) => ({ happens: { operationId, outcome: 'ok', ...(v ? { with: { p: e(v) } } : {}) } }), [x, y] = [pick(V), pick(V)]
    for (const until of [false, true]) if (x !== y || until) {
      // armed：after 發生過、until 還沒；同一刻的先後不會碰到：x 和 y 不同時不會同一步，x = y 時只問 until 擋在中間的（twice）
      if (x === y && !twice) continue
      const nodes = explore([{ last: null, armed: false, bad: false }], s => [...V.filter(v => v !== ban && !(twice && s.last)).map(v => ({ last: v, armed: s.armed || v === x, bad: s.bad || (s.armed && v === y) })), ...(reset && s.last ? [{ last: null, armed: s.armed && !until, bad: s.bad }] : [])])
      if (x !== y) asks.push([until ? '做過之後到 back 之前' : '做過之後', spec({ kind: 'absence', after: hap('pay', x), ...(until ? { until: hap('back') } : {}), never: hap('pay', y) }), nodes.some(n => n.s.bad) ? 'fails' : 'holds'])
    }
  }
  if (way === 'each') { // 每個帳號各一份，合起來算一個總數
    const accs = ['A', 'B', 'C'].slice(0, 2 + ri(2)), undo = P(0.4), c = ri(accs.length + 1), whole = P(0.5)
    noun('acc', ENUM(...accs)); noun('did', BOO, { initial: false, per: { nounId: 'acc' } }); own('n', INT(0, 4), '0')
    op('act', ['acc'], { did: L(true), n: o('add', N('n'), L(1)) }, all(not(N('did')), o('lt', N('n'), L(4)))); if (undo) op('und', ['acc'], { did: L(false), ...(whole ? { n: o('sub', N('n'), L(1)) } : {}) }, all(N('did'), o('gt', N('n'), L(0))))
    const nodes = explore([{ d: {}, n: 0 }], s => accs.flatMap(a => [...(!s.d[a] && s.n < 4 ? [{ d: sortKeys({ ...s.d, [a]: true }), n: s.n + 1 }] : []), ...(undo && s.d[a] && s.n > 0 ? [{ d: Object.fromEntries(Object.entries(s.d).filter(q => q[0] !== a)), n: whole ? s.n - 1 : s.n }] : [])]))
    both(nodes, o('gt', N('n'), L(c)), s => s.n > c); both(nodes, all(not(N('did')), o('gt', N('n'), L(c))), s => s.n > c && accs.some(a => !s.d[a]))
  }
  if (way === 'style') { // 樣式只裝得下幾個字：裝得下幾個就是幾個
    const [t, ws] = pick([[{ pattern: '[ab]' }, ['a', 'b']], [{ pattern: 'a|b1' }, ['a', 'b1']], [{ pattern: '[ab]+', maxLength: 1 }, ['a', 'b']], [{ pattern: 'x[yz]?' }, ['x', 'xy', 'xz']]]), Z = { type: 'text', ...t }, m = ws.length, c = m - 1 + ri(2), T = v => lit('text', v), ban = P(0.4) ? pick(ws) : null, left = ws.filter(v => v !== ban)
    const use = pick(['for', 'param', 'pick', 'fresh', 'born', 'key']); own('n', INT(0, 4), '0'); noun('z', use === 'for' ? ENUM(...ws) : Z) // for：存的人只會存這幾個，for 的樣式決定要問哪幾個
    const up = { n: o('add', N('n'), L(1)) }, more = o('lt', N('n'), L(4)), free = ban ? [o('neq', N('z'), use === 'for' ? lit('enum', ban) : T(ban))] : []
    if (['for', 'param', 'pick'].includes(use)) {
      own('last', { ...Z, optional: true }, null)
      if (use === 'pick') { op('set', [], { last: N('z') }, null, { choices: [{ noun: 'z' }] }); if (ban) w.cond('set', free[0], 'choice', 'ok') } else op('set', ['z'], { last: N('z') }, free[0])
      if (use === 'for') { noun('w', Z); asks.push(['樣式 每一個都存得到', spec({ kind: 'reachability', for: ['w'], assert: all(o('isPresent', N('last')), eq(N('last'), N('w'))) }), ban ? 'fails' : 'holds']) }
      const some = ws.slice(0, c); asks.push(['樣式 只會是這幾個', spec({ kind: 'invariant', assert: any(not(o('isPresent', N('last'))), ...some.map(v => eq(N('last'), T(v)))) }), left.every(v => some.includes(v)) ? 'holds' : 'fails'])
    } else {
      // 每個值只用得到一次：數得到幾次就是有幾個值
      const has = { op: 'exists', list: 'rows', as: 'r', holds: eq(F('id'), N('z')) }, rows = { rows: { edit: { add: [{ record: { id: N('z') } }] } } }
      if (use !== 'born') own('rows', { type: 'list', identity: 'id', fields: { id: Z } }, [])
      if (use === 'key') op('put', ['z'], { ...rows, ...up }, all(more, not(has), ...free))
      if (use === 'fresh') { op('put', [], { ...rows, ...up }, o('lt', N('n'), L(left.length)), { choices: [{ noun: 'z', fresh: true }] }); if (ban) w.cond('put', free[0], 'choice', 'ok') }
      if (use === 'born') { w.b.push({ kind: 'lifecycle', data: { key: 'car', per: { nounId: 'z' }, initial: 'i', states: { i: { on: {} } } } }); op('put', ['z'], up, all(more, ...free), { creates: 'car', whenExists: 'no' }) }
      // fresh 的值用完之後不知道（§1.5），所以只挑到剛好用完：那時每一個值都在
      if (use === 'fresh') asks.push(['樣式 挑完之後每一個都在', spec({ kind: 'invariant', assert: any(o('lt', N('n'), L(left.length)), { op: 'exists', list: 'rows', as: 'r', holds: eq(F('id'), T(pick(left))) }) }), 'holds'])
      else for (const k of [c, left.length - 1]) asks.push(['樣式 最多幾個', spec({ kind: 'invariant', assert: any(...(use === 'born' ? [not({ state: { lifecycleId: 'car' }, in: ['i'] })] : []), o('lte', N('n'), L(k))) }), left.length <= k ? 'holds' : 'fails'])
    }
  }
  return { b: w.b, forced: askAll(`直接問 ${way}`, asks) }
}
// 寫死的集合：contains（enum、整數、文字）和 in（enum、整數）。code 存進 last，條件、公式、存進去的值、四種主張、for 都問在不在集合裡，集合每次隨便挑幾個值。
// 另外算的答案把集合以外的文字、整數合成一個「別的」。last 一開始可能沒有值，直接問是求不出值，所以先用 isPresent 問
function genSets(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const w = writer(), { noun, own, op, spec } = w, asks = [], t = pick(['enum', 'integer', 'text']), V = t === 'integer' ? ['12', '40', '700', '9000'] : ['ab', 'ij', 'xy', 'zz'], type = t === 'enum' ? ENUM(...V) : t === 'integer' ? INT(0) : { type: 'text' }, e = v => lit(t, v), loose = t !== 'enum', A = loose ? [...V, null] : V
  const some = lo => { let s; do s = V.filter(() => P(0.45)); while (s.length < lo); return s }, isIn = (x, s) => t !== 'text' && s.length && P(0.5) ? { op: 'in', args: [x, s.map(e)] } : o('contains', { literal: { type: 'set', ...(t === 'enum' ? {} : { of: t }), values: s } }, x)
  const opt = P(0.4), from = opt ? 'none' : pick(V), last = N('last'), code = N('code'), pr = x => opt ? all(o('isPresent', last), x) : x
  const s1 = some(0), s4 = some(1), how = pick(['條件', '反過來', '公式', '存進去']), lock = P(0.6), back = pick(V), yes = v => how === '反過來' ? !s1.includes(v) : how === '存進去' ? true : s1.includes(v)
  noun('code', type); own('last', opt ? { ...type, optional: true } : type, opt ? null : from); own('locked', BOO, false)
  const inS1 = isIn(code, s1)
  if (how === '公式') w.rule(null, { expression: { formulas: { fx: { expression: { op: 'if', condition: inS1, then: L(1), else: L(0) } } } } })
  op('use', ['code'], { last: how === '存進去' ? { op: 'if', condition: inS1, then: code, else: e(back) } : code }, all(not(N('locked')), ...(how === '條件' ? [inS1] : how === '反過來' ? [not(inS1)] : how === '公式' ? [eq({ formula: 'fx' }, L(1))] : [])))
  if (lock) op('lock', [], { locked: L(true) }, pr(isIn(last, s4)))
  const next = s => [...(s.locked ? [] : A.filter(yes).map(v => ({ ...s, last: how === '存進去' && !s1.includes(v) ? back : v }))), ...(lock && s4.includes(s.last) ? [{ ...s, locked: true }] : [])], nodes = explore([{ last: from, locked: false }], next)
  const reach = s => explore([s], next).map(n => n.s), [s2, s3, s5] = [some(0), some(0), some(1)], on = (s, x) => s.includes(x.last), at = new Set(nodes.map(n => n.s.last)), ask = (name, c, ok) => asks.push([name, spec(c), ok ? 'holds' : 'fails', loose])
  ask('invariant', { kind: 'invariant', assert: not(pr(isIn(last, s2))) }, !nodes.some(n => on(s2, n.s)))
  ask('invariant 都在裡面', { kind: 'invariant', assert: opt ? any(not(o('isPresent', last)), isIn(last, s5)) : isIn(last, s5) }, nodes.every(n => n.s.last === 'none' || on(s5, n.s)))
  ask('reachability', { kind: 'reachability', assert: pr(isIn(last, s3)) }, nodes.some(n => on(s3, n.s)))
  // after 和 never 不會在同一刻
  const mid = s => !on(s2, s) && on(s3, s)
  ask('absence', { kind: 'absence', after: pr(isIn(last, s2)), never: pr(all(not(isIn(last, s2)), isIn(last, s3))) }, !nodes.some(n => on(s2, n.s) && reach(n.s).some(mid)))
  if (nodes.some(n => on(s2, n.s))) ask('recoverability', { kind: 'recoverability', when: pr(isIn(last, s2)), assert: pr(isIn(last, s3)) }, nodes.every(n => !on(s2, n.s) || reach(n.s).some(s => on(s3, s))))
  noun('w', type)
  ask('for', { kind: 'reachability', for: ['w'], assume: isIn(N('w'), s5), assert: pr(eq(last, N('w'))) }, s5.every(v => at.has(v)))
  ask('for invariant', { kind: 'invariant', for: ['w'], assert: not(pr(all(isIn(N('w'), s5), eq(last, N('w'))))) }, !s5.some(v => at.has(v)))
  return { b: w.b, forced: askAll(`寫死的集合 ${t} ${how}`, asks) }
}
const sortKeys = x => Object.fromEntries(Object.entries(x).sort((p, q) => p[0] < q[0] ? -1 : 1))
// 永遠不會存在的主體（17 章 §2，D592）：車的名字是 enum，由一兩個操作用 fresh 或參數建立，條件、choices 的限制和存著的 other 各擋掉幾個名字。
// 哪些名字建立過、哪些走得到 marked，全部走完就知道。建立過的每一個都走得到才是成立；一個都沒有建立過是走不到（D570 (8)）
// 有時另外有停車場，主張說的是一對：兩個同時存在過的那幾對才問
function genNever(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const V = ['ab', 'ij', 'xy'].slice(0, 2 + ri(2)), e = v => lit('enum', v), w = writer(), { noun, own, op, b } = w, two = maybe(seed, 1, 0.35), T = ENUM(...V), st = (k, s) => ({ state: { lifecycleId: k }, in: [s] })
  const life = (key, nounId) => b.push({ kind: 'lifecycle', data: { key, per: { nounId }, initial: 'new', states: { new: { on: { mark: 'marked' } }, marked: { on: {} } } } })
  noun('id', T); life('car', 'id'); own('h', BOO, false); own('other', { ...T, optional: true }, P(0.5) ? pick(V) : null)
  // same 讓 id 和 other 在同一組（§1.1：值有限的只避開互相存入的那一組），條件永遠不通過。停車場的 tie 也是，所以車和停車場的名字也互相避開
  op('same', ['id'], { other: N('id') }, L(false))
  const start = b.find(x => x.data.key === 'other').data.initial, kept = pick(V), steps = []
  if (P(0.6)) { op('store', [], { other: e(kept), h: L(true) }, not(N('h'))); steps.push(s => s.h ? [] : [{ ...s, other: kept, h: true }]) }
  if (P(0.5)) { const late = P(0.5); op('clear', [], { other: { absent: true } }, late ? N('h') : undefined); steps.push(s => late && !s.h ? [] : [{ ...s, other: null }]) }
  const mk = (key, kind, noun, lc) => {
    const g = `g${key}`, fresh = P(0.6), after = P(0.5), no1 = P(0.45) ? pick(V) : null, onlyH = P(0.4), viaChoice = fresh && P(0.6), shut = no1 && (onlyH ? any(not(N('h')), o('neq', N(noun), e(no1))) : o('neq', N(noun), e(no1))), once = P(0.7)
    if (once) own(g, BOO, false)
    // 挑的名字只有限制擋得住，條件讀不到（§1.1），所以 fresh 的一律用限制
    const conds = [...(once ? [not(N(g))] : []), ...(after ? [N('h')] : []), ...(!fresh && shut ? [shut] : [])]
    op(key, fresh ? [] : [noun], once ? { [g]: L(true) } : {}, conds.length ? all(...conds) : undefined, { creates: lc, ...(fresh ? { choices: [{ noun, fresh: true }] } : { whenExists: 'no' }) })
    if (fresh && shut) w.cond(key, shut, 'choice', 'ok')
    // 條件通過、可是沒有名字可以挑：不知道會變成什麼（§1.5），stuck
    const names = s => V.filter(v => !s[kind][v] && !(shut && v === no1 && (!onlyH || s.h)) && !(fresh && (s.other === v || s.car[v] || s.lot[v])))
    steps.push(s => (once && s[g]) || (after && !s.h) ? [] : fresh && !names(s).length ? [{ ...s, stuck: true }] : names(s).map(v => ({ ...s, ...(once ? { [g]: true } : {}), [kind]: sortKeys({ ...s[kind], [v]: 'new' }) })))
    return viaChoice
  }
  mk('mkA', 'car', 'id', 'car'); if (!two && P(0.4)) mk('mkB', 'car', 'id', 'car')
  if (two) { noun('lid', T); life('lot', 'lid'); mk('mkL', 'lot', 'lid', 'lot'); op('tie', ['lid'], { other: N('lid') }, L(false)) }
  const bad = P(0.7) ? pick(V) : null, free = P(0.5), ev = lifecycleId => ({ lifecycleId, event: 'mark', whenUnavailable: 'no' })
  const may = (s, v) => v !== bad || (free && s.h)
  if (!two) { op('mark', ['id'], {}, bad ? (free ? any(N('h'), o('neq', N('id'), e(bad))) : o('neq', N('id'), e(bad))) : undefined, { events: [ev('car')] }); steps.push(s => Object.keys(s.car).filter(v => s.car[v] === 'new' && may(s, v)).map(v => ({ ...s, car: sortKeys({ ...s.car, [v]: 'marked' }) }))) }
  else { op('mark', ['id', 'lid'], {}, o('neq', N('id'), N('lid')), { events: [ev('car'), ev('lot')] }); steps.push(s => Object.keys(s.car).flatMap(x => Object.keys(s.lot).filter(y => x !== y && s.car[x] === 'new' && s.lot[y] === 'new').map(y => ({ ...s, car: sortKeys({ ...s.car, [x]: 'marked' }), lot: sortKeys({ ...s.lot, [y]: 'marked' }) })))) }
  const g0 = Object.fromEntries(b.filter(x => x.kind === 'noun' && /^gmk/.test(x.data.key)).map(x => [x.data.key, false])), nodes = explore([{ h: false, other: start, ...g0, car: {}, lot: {} }], s => steps.flatMap(f => f(s))).map(n => n.s)
  const groups = two ? V.flatMap(x => V.map(y => [x, y])) : V.map(x => [x]), here = (s, [x, y], m) => [s.car[x], ...(two ? [s.lot[y]] : [])].every(q => m ? q === 'marked' : q), alive = groups.filter(g => nodes.some(s => here(s, g))), good = alive.length > 0 && alive.every(g => nodes.some(s => here(s, g, true)))
  const loose = nodes.some(s => s.stuck)
  const aim = two ? all(st('car', 'marked'), st('lot', 'marked')) : st('car', 'marked')
  return { b, forced: askAll(`不會存在的主體${two ? '（一對）' : ''}`, [['每一個都走得到', w.spec({ kind: 'reachability', assert: aim }), good ? 'holds' : 'fails', loose], ['永遠不會', w.spec({ kind: 'invariant', assert: not(aim) }), nodes.some(s => groups.some(g => here(s, g, true))) ? 'fails' : 'holds', loose]]) }
}
// 有關的單一名詞和欄位的起始值（D590）：整數還存著時才避開，都拿掉之後就挑得到；識別欄位的刪掉也不行。文字寫出來的有關的值一直避開
function genStart(seed) {
  s0 = seed * 7919 + 13; for (let i = 0; i < 5; i++) rnd()
  const text = P(0.3), T = text ? { type: 'text' } : INT(1), v = text ? 'ab' : '5', lv = text ? lit('text', 'ab') : L(5), O = { ...T, optional: true }, w = writer(), { noun, own, op, spec } = w, steps = [], s1 = { last: false, used: false }
  noun('i', T); own('last', O, null); own('hit', BOO, false); own('k', INT(0, 2), '0'); op('inc', [], { k: o('add', N('k'), L(1)) }, o('lt', N('k'), L(2)))
  const at = ri(3), ready = s => s.k >= at; s1.k = 0; steps.push(s => s.k < 2 ? [{ ...s, k: s.k + 1 }] : [])
  const near = [] // 都和 last 比過，才是有關的
  if (P(0.7)) { own('m', O, P(0.3) ? v : null); s1.m = w.b.at(-1).data.initial !== null; near.push(all(o('isPresent', N('m')), eq(N('m'), N('last')))) }
  if (P(0.75)) { own('a', O, v); s1.a = true; near.push(all(o('isPresent', N('a')), eq(N('a'), N('last')))); if (P(0.7)) { const move = 'm' in s1 && P(0.5); op('dropA', [], { ...(move ? { m: N('a') } : {}), a: { absent: true } }, all(o('gte', N('k'), L(at)), o('isPresent', N('a')))); steps.push(s => ready(s) && s.a ? [{ ...s, a: false, ...(move ? { m: true } : {}) }] : []) } }
  if ('m' in s1 && P(0.7)) { op('dropM', [], { m: { absent: true } }); steps.push(s => [{ ...s, m: false }]) }
  let key = false
  if (P(0.5)) { key = P(0.3); own('box', { type: 'list', ...(key ? { identity: 'x' } : {}), fields: { x: T, y: BOO } }, [{ x: v, y: P(0.5) }]); s1.box = true; near.push({ op: 'exists', list: 'box', as: 'r', holds: eq(F('x'), N('last')) }); if (P(0.75)) { op('dropB', [], { box: { edit: { remove: { as: 'r' } } } }); steps.push(s => [{ ...s, box: false }]) } }
  if (!near.length) { own('a', O, v); s1.a = true; near.push(all(o('isPresent', N('a')), eq(N('a'), N('last')))) }
  op('tie', [], { hit: L(true) }, all(o('isPresent', N('last')), any(...near)))
  op('pick', [], { last: N('i') }, not(o('isPresent', N('last'))), { choices: [{ noun: 'i', fresh: true }] })
  const ok5 = s => !text && !key && !s.m && !s.a && !s.box; steps.push(s => s.last ? [] : [{ ...s, last: ok5(s) ? 'v' : 'x' }])
  const hit = explore([s1], s => steps.flatMap(f => f(s))).some(n => n.s.last === 'v'), e = all(o('isPresent', N('last')), eq(N('last'), lv))
  return { b: w.b, forced: askAll(`起始值${text ? '（文字）' : ''}`, [['永遠不是', spec({ kind: 'invariant', assert: not(e) }), hit ? 'fails' : 'holds'], ['走得到', spec({ kind: 'reachability', assert: e }), hit ? 'holds' : 'fails', !text && !hit], ['一開始之後永遠不是', spec({ kind: 'absence', after: not(o('isPresent', N('last'))), never: e }), hit ? 'fails' : 'holds']]) }
}
let filled = 0, unfilled = 0
const GENS = { wire: genWire, ask: genAsk, sets: genSets, never: genNever, start: genStart, dec: genDec, style: genStyle, used: genUsed, later: genLater, lead: genLead, clear: genClear, twice: genTwice, born: genBorn, many: genMany, keep: genKeep, lims: genLims, tried: genTried, vals: genVals, refs: genRefs, text: genText, gen, hap: genHap, ids: genIds, nums: genNums, comp: genComp }
const tally = {}, times = [], feats = process.env.FEATS ? new Tally() : null
// FEATS=1 數寫法，FEATS=2 另外數「拿掉就變」（慢很多）。同一個種子的幾種問法是同一份規格，只算一份
const countIt = (spec, verdict, seed, r) => feats?.add(spec, 'c', verdict, { group: seed, ...(process.env.FEATS === '2' ? { ask: z => { try { return truth(z, 'c', {}, r).verdict } catch { return 'x' } } } : {}) })
const wants = {}, easier = {}, forcedStats = {}
let refs = 0, bad = 0, done = 0, boolEqs = 0, swaps = 0, counted = 0, enums = 0
const splits = {}, vals = {}, plains = {}
const owns = {}
let shut = 0 // 說成立、其實有反例，可是反例要用到從來沒做成的操作，unmet 也寫出了它的條件碰不到的門檻（17 章 §5.1：不改結論）
// 拿掉從來沒做成的操作，一步一步列出來還是有反例嗎：有的話，和那些操作無關，是真的說錯
const stillFails = (b, never) => { const c = b.filter(x => !(x.kind === 'operation' && never.includes(x.data.key)) && !(x.data.anchors ?? []).some(a => never.includes(a.operationId))); return [1, 6].some(size => plain(c, { size, most: 1500, lim: 25 }).fails) }
let grown = 0 // 照給的筆數沒有反例，多放一筆找到了（重放過）
let fewText = 0
let past = 0 // 被限定擋下來的一步做完，主張就不成立或不知道
let pre = 0 // 前提的門檻碰不到，或前提一次都沒有成立過，所以沒有查完
const idStats = { listed: [0, 0], not: [0, 0] }
const rep = (seed, msg, x) => { bad++; console.log(`種子 ${seed}：${msg}`, JSON.stringify(x)?.slice(0, 700)) }
for (let i = 0; i < count && Date.now() - t00 < budgetMs; i++) {
  const seed = S + i
  const { b, timed, kind, ids, want, split, real, how, broken, two, loose, lims, fills, leads, bigger, forced, plainOf, r: own } = (GENS[process.env.GEN] ?? (seed % 29 === 14 ? genWire : seed % 29 === 3 ? genAsk : seed % 29 === 9 ? genNever : seed % 29 === 17 ? genSets : seed % 29 === 21 ? genStart : seed % 23 === 5 ? genStyle : seed % 23 === 17 ? genDec : seed % 19 === 8 ? genUsed : seed % 19 === 14 ? genLater : seed % 17 === 7 ? genLead : seed % 17 === 4 ? genClear : seed % 13 === 6 ? genMany : seed % 13 === 9 ? genKeep : seed % 13 === 11 ? genBorn : seed % 13 === 3 ? genTwice : seed % 11 === 6 ? genLims : seed % 3 === 0 ? genHap : seed % 7 === 5 ? genIds : seed % 7 === 1 ? genNums : seed % 7 === 3 ? genComp : seed % 7 === 2 ? genText : seed % 7 === 4 ? genRefs : gen))(seed)
  const r1 = { only: 'all', subjects: 1 + (seed % 5 === 0 ? 1 : 0), max: { n: 2 }, min: { n: 0 }, size: seed % 4 === 0 ? { items: 1, log: 2 } : 1, wide: [0, 2], maxStates: 500, maxMs: 4000, maxBytes: 3e8, ...(timed && seed % 2 === 0 ? { tickSeconds: 3600 } : {}), ...own } // 沒有給一格多長的，驗算自己決定
  if (forced) { done++; forced(seed); continue }
  if (want || bigger) { const c = new internals.Shape(b).cone(b.at(-1).data.expression.claims.c); r1.only = { operations: [...c.ops], nouns: [...c.nouns] } } // 無關的數超出上限時不能擋住相關的（§6）
  if (process.env.PLAIN && plain(b, { size: 1 }).skip) continue
  const t = performance.now()
  let a
  r1.runs = []
  try { a = truth(b, 'c', {}, r1) } catch (e) { rep(seed, `例外 ${e.stack}`); continue }
  times.push([performance.now() - t, a.states, seed]); done++
  if (performance.now() - t > 6000) rep(seed, `時間收不住：${Math.round(performance.now() - t)}ms`)
  if (a.complete === false && !['unfinished', 'fails'].includes(a.verdict) && !(kind === 'reachability' && a.verdict === 'holds')) rep(seed, `沒有走完卻說 ${a.verdict}`)
  countIt(b, a.verdict, seed, { ...r1, runs: undefined, maxMs: 500 })
  tally[`${kind}:${a.verdict}`] = (tally[`${kind}:${a.verdict}`] ?? 0) + 1
  const sure = x => kind === 'reachability' ? x.verdictIfGiven === 'holds' : x.verdictIfGiven === 'fails'
  if (kind === 'reachability' ? a.verdictIfGiven === 'holds' : a.verdictIfGiven === 'fails') { const p = replay(b, 'c', {}, a.cex, { tickSeconds: a.cex.tickSeconds ?? r1.tickSeconds, only: r1.only }); if (!p.ok) rep(seed, `反例重放不過（${kind}）：${p.why}`, a.cex) }
  if (real !== undefined) { const k = `${how} ${real ? '有' : '沒有'}反例：${a.verdict}`; vals[k] = (vals[k] ?? 0) + 1; if (real ? a.verdict === 'holds' : a.verdict === 'fails') rep(seed, `實際上${real ? '有' : '沒有'}反例，驗算是 ${a.verdict}（${how}）`, [a.reason, a.cex]); else if (real && a.verdict !== 'fails' && process.env.MISS) console.log(`種子 ${seed}：沒找到（${how}）`, a.reason); continue }
  if (['invalid', 'undeclared'].includes(a.verdict)) continue
  if (!timed && b.at(-1).data.expression?.claims?.c && (seed % 2 === 0 || process.env.TWIN)) twin(b, a, r1, seed)
  if (leads) { const z = truth(b, 'c', {}, leads); if (z.verdict !== 'unfinished' && z.verdict !== want) rep(seed, `主體 ${leads.subjects ?? '自己放'}：另外算是 ${want}，驗算是 ${z.verdict}（${kind}）`, [z.reason, z.cex]) }
  if (fills) { // 沒寫的 effect 補成清單的每一種內容，說得確定的結論都要一樣
    const ps = fills.map(z => plain(z, { size: 2 })), sureOne = kind === 'reachability' ? 'holds' : 'fails', bads = ps.some(p => p.skip) ? null : a.verdict === sureOne ? ps.filter(p => !p[sureOne]) : a.verdict === 'unfinished' ? [] : ps.filter(p => p[sureOne])
    if (bads === null) unfilled++; else filled++
    if (bads?.length) rep(seed, `沒寫的 effect 補完之後不一樣：驗算是 ${a.verdict}（${kind}），${bads.length} 種補法不是`, [a.reason, a.cex])
    continue
  }
  // 小的規格另外一步一步列出來（plain.mjs，不用驗算的程式）
  if ([gen, genHap, genIds, genComp, genWire, genBorn, genStyle].some(g => g === GENS[process.env.GEN]) || (!process.env.GEN && want === undefined)) {
    const p = plain(plainOf ?? b, { size: 1 }), mine = p.skip ? '不比' : p.fails ? 'fails' : p.holds ? 'holds' : '說不出來', k = `${mine}:${a.verdict}`
    plains[k] = (plains[k] ?? 0) + 1
    if (p.fails && p.holds) rep(seed, '列舉的程式自己矛盾')
    if ((mine === 'fails' && a.verdict === 'holds') || (mine === 'holds' && a.verdict === 'fails')) rep(seed, `一步一步列出來是 ${mine}，驗算是 ${a.verdict}（${kind}）`, [a.reason, a.cex])
  }
  // 什麼範圍都不給，驗算自己決定的夠不夠大：一步一步列出來有反例的，不能說成立
  if (lims || !process.env.GEN || process.env.PLAIN) {
    const ps = [1, 6].map(size => plain(b, { size, most: 1500, lim: 25 })).filter(p => !p.skip), z = ps.length ? truth(b, 'c', {}, { maxStates: 3000, maxMs: 4000 }) : null
    if (z) {
      const mine = ps.some(p => p.fails) ? 'fails' : ps.some(p => p.holds) ? 'holds' : '說不出來', k = `${mine}:${z.verdict}`
      owns[k] = (owns[k] ?? 0) + 1
      if (lims && z.chosen?.only && z.chosen.size.ls < lims(z.chosen.only.operations)) rep(seed, `清單只放 ${z.chosen.size.ls} 筆，至少要 ${lims(z.chosen.only.operations)}`)
      if (ps.some(p => p.fails) && ps.some(p => p.holds)) rep(seed, '列舉的程式自己矛盾')
      if (mine === 'fails' && z.verdict === 'holds' && z.unmet && !stillFails(b, z.never)) { shut++; console.log(`種子 ${seed}：有反例卻說成立，可是反例要用到從來沒做成的操作（不改結論，§5.1）`, JSON.stringify([z.unmet, z.never])) }
      else if ((mine === 'fails' && z.verdict === 'holds') || (mine === 'holds' && z.verdict === 'fails')) rep(seed, `一步一步列出來是 ${mine}，什麼範圍都不給時驗算是 ${z.verdict}（${kind}）`, [z.reason, z.chosen, z.cex])
      if (z.cex && z.verdictIfGiven === (kind === 'reachability' ? 'holds' : 'fails')) { const p = replay(b, 'c', {}, z.cex, {}); if (!p.ok) rep(seed, `什麼範圍都不給，反例重放不過（${kind}）：${p.why}`, z.cex) }
    }
  }
  if (process.env.PLAIN || lims) continue
  if (broken !== undefined) { // 沒有給上限的再問一次；不管給不給，有反例就不能說成立，沒有就不能說不成立
    const z = truth(b, 'c', {}, { maxStates: 3000, maxMs: 4000 }), k = `${broken ? '有' : '沒有'}反例：${z.verdict}`
    vals[k] = (vals[k] ?? 0) + 1
    for (const [q, name] of [[a, '給的上限'], [z, '自己算的上限']]) if (broken ? q.verdict === 'holds' : q.verdict === 'fails') rep(seed, `走到正負 60 ${broken ? '有' : '沒有'}反例，${name}說 ${q.verdict}（${kind}）`, [q.reason, own])
  }
  // §6：只放相關的，結論不變。不能這樣比的：
  // - 整份看時多出來的「沒有查完」（無關的操作走到不合型別、無關的清單筆數）；整份看有清單超出筆數，成立只在範圍裡算。
  // - 不相關的保證期限是 PT0S：做完馬上又做得到時，時間永遠走不下去，整份看會有別的結論（§6 的例外），不比。
  //   不相關的保證做不完、正面的 happens 之後讀到不知道，也是整份沒有查完（§6 的例外），同一個條件就跳過了。
  { const sh = new internals.Shape(b), cl = b.at(-1).data.expression.claims.c, c = sh.cone(cl)
    const only = { operations: [...c.ops], nouns: [...c.nouns] }, stuck = b.flatMap(x => x.data.anchors ?? []).some(x => x.kind === 'mustRun' && x.within === 'PT0S' && !c.ops.has(x.operationId)), z = truth(b, 'c', {}, { ...r1, runs: undefined, only })
    if (!stuck && z.complete && a.complete && a.verdictIfGiven !== 'unfinished' && !(a.verdictIfGiven === 'holds' && a.overLists.length) && (z.verdict !== a.verdict || z.verdictIfGiven !== a.verdictIfGiven)) rep(seed, `整份看是 ${a.verdict}，只放相關的是 ${z.verdict}（${kind}）`, [a.reason, z.reason, only]) }
  for (const extraNames of [0, 4]) { const z = truth(b, 'c', {}, { ...r1, runs: undefined, extraNames }); if (z.complete && a.complete && ((z.verdict !== a.verdict || z.verdictIfGiven !== a.verdictIfGiven) || z.vacuous !== a.vacuous)) rep(seed, `名字多 ${extraNames} 個：${z.verdict}，多 2 個：${a.verdict}`, [z.reason, a.reason]) }
  { const [b2, n] = noBoolEq(b)
    if (n) { boolEqs++; const z = truth(b2, 'c', {}, { ...r1, runs: undefined }); if (z.complete && a.complete && z.verdict !== a.verdict) rep(seed, `eq 比 boolean 換成等值的寫法：${a.verdict} 變成 ${z.verdict}（${kind}）`, [a.reason, z.reason]) } }
  const styled = b.some(x => /"pattern"|"maxLength"/.test(JSON.stringify(x.data.type ?? null))), asEnum = !want && !styled && a.complete ? swapEnum(b) : null
  if (asEnum) {
    const z = truth(asEnum, 'c', {}, { ...r1, runs: undefined })
    enums++
    if (z.complete && (z.verdict !== a.verdict || z.verdictIfGiven !== a.verdictIfGiven || JSON.stringify([...z.limits].sort()) !== JSON.stringify([...a.limits].sort()))) rep(seed, `列舉換成樣式：${a.verdict} 變成 ${z.verdict}（${kind}）`, [a.reason, z.reason, a.limits, z.limits])
  }
  if (!want && !styled && b.some(x => JSON.stringify(x.data.type ?? null).includes('"text"')) && a.complete) for (const x of [{ pattern: '[-A-Za-z0-9]*' }, { maxLength: 30 }]) {
    const z = truth(swapText(b, x), 'c', {}, { ...r1, runs: undefined })
    swaps++
    if (z.complete && (z.verdict !== a.verdict || z.verdictIfGiven !== a.verdictIfGiven)) rep(seed, `文字換成 ${JSON.stringify(x)}：${a.verdict} 變成 ${z.verdict}（${kind}）`, [a.reason, z.reason])
    if (z.assumes) counted++
  }
  for (const [how, [b2, n]] of [['搬成 Predicate 再引用', lift(b)], ['引用都展開', unref(b)]]) if (n && a.complete) {
    const z = truth(b2, 'c', {}, { ...r1, runs: undefined }), sig = q => JSON.stringify([q.verdict, q.verdictIfGiven, q.vacuous, [...q.limits].sort()])
    refs++
    if (z.complete && sig(z) !== sig(a)) rep(seed, `${how}：${sig(a)} 變成 ${sig(z)}（${kind}）`, [a.reason, z.reason])
  }
  if (want !== undefined && [genRefs, genTried, genMany].includes(GENS[process.env.GEN])) wants[`${kind}:${want}`] = (wants[`${kind}:${want}`] ?? 0) + 1
  if (split) {
    const z = truth(split, 'c', {}, { ...r1, runs: undefined }), k = z.verdict === a.verdict ? '相同' : [z.verdict, a.verdict].includes('unfinished') ? '有一邊沒查完' : '相反'
    splits[k] = (splits[k] ?? 0) + 1
    if (k === '相反' || (k !== '相同' && process.env.SPLIT)) rep(seed, `合成的是 ${a.verdict}，拆開是 ${z.verdict}（${kind}）`, [a.reason, z.reason])
  }
  if (bigger) { // 差一步就翻面的：說確定的時候，多放一、兩筆另外算不能相反。反例上面重放過了
    const vs = bigger(), k = `${a.verdict}:${vs}`; easier[k] = (easier[k] ?? 0) + 1
    const anti = { holds: 'fails', fails: 'holds' }[a.verdict]
    if (anti && vs.includes(anti)) rep(seed, `差一步就翻面：驗算是 ${a.verdict}，多放幾筆另外算是 ${vs}（${kind}）`, [a.reason, own])
  }
  if (want === 'holds' && a.verdict === 'unfinished' && b.some(x => x.data.type?.type === 'text') && /只試了幾個|值有限的.*多到試不完/.test(a.reason)) { fewText++; continue } // 文字的 want 沒有算 D566、D587 (1)，對的規格也可能被擋（§5.1）
  if (['recoverability', 'absence', 'eventually'].includes(kind) && want === 'holds' && /^碰不到門檻：when、after 一次都沒有|（(when|after|until|、)+ 的比較）/.test(a.reason)) { pre++; continue } // want 沒有算 when、after、until 的門檻，和前提一次都沒有確定成立的（D586 (2)(3)）
  if (['invariant', 'absence'].includes(kind) && want === 'holds' && /擋下來的一步做完，主張就不成立或不知道/.test(a.reason)) { past++; continue } // want 沒有看被擋的那一步做完會怎樣（D584 (1)、D587 (10)）
  if (loose && want === 'holds' && /^上限給得太小/.test(a.reason)) continue // 和另一個會變的數比，這裡沒有算最低要多少
  if (want === 'holds' && a.verdict === 'fails' && own.size && Object.entries(a.chosen?.size ?? {}).some(([k, n]) => n > own.size[k])) { grown++; continue } // 操作的條件要的筆數放不下，多放一筆再問（§5.1）
  if (want && a.complete !== false && a.verdict !== want) rep(seed, `照文字另外算是 ${want}，驗算是 ${a.verdict}（${kind}）`, [a.reason, own])
  // D559：結論沒有列「不同的編號之間當成不會重複」時，換成看得到撞號的版本，不能有相反的確定結論
  if (ids && ['holds', 'fails'].includes(a.verdict)) {
    const z = truth(small(b), 'c', {}, { size: 2, maxStates: 3000, maxMs: 4000 }), against = { holds: 'fails', fails: 'holds' }[a.verdict] === z.verdict
    idStats[a.limits.includes('ids') ? 'listed' : 'not'][against ? 1 : 0]++
    if (against && !a.limits.includes('ids')) rep(seed, `沒有列編號的限定，${kind} 是 ${a.verdict}，看得到撞號時是 ${z.verdict}`, z.cex)
    if (a.limits.includes('ids') && a.verdict === 'fails' && ['reachability', 'recoverability'].includes(kind)) rep(seed, `靠編號不會重複說${kind}不成立`, a.reason)
  }
  // 放兩個主體時，一個就有的確定反例還在
  if (sure(a) && kind !== 'reachability' && r1.subjects === 1 && i % 2 === 0) { const z = truth(b, 'c', {}, { ...r1, runs: undefined, subjects: 2, maxStates: 500 }); if (z.verdictIfGiven !== 'fails' && z.complete) rep(seed, `一個主體是 ${a.verdictIfGiven}，兩個是 ${z.verdictIfGiven}（${kind}）`, a.cex) }
  if (sure(a)) {
    if (i % 3 === 0) { const z = truth(b, 'c', {}, { ...r1, runs: undefined, size: own?.size ? Object.fromEntries(Object.entries(own.size).map(([k, n]) => [k, n + 1])) : { items: 2, log: 2 }, maxStates: 500 }); if (z.verdictIfGiven === (kind === 'reachability' ? 'fails' : 'holds')) rep(seed, `N=1 是 ${a.verdict}，N=2 是 ${z.verdict}（${kind}）`, a.cex) }
    if (timed && i % 3 === 1) { const z = truth(b, 'c', {}, { ...r1, runs: undefined, tickSeconds: 1800 }); if (z.verdictIfGiven === (kind === 'reachability' ? 'fails' : 'holds')) rep(seed, `一小時一格 ${a.verdict}，半小時一格 ${z.verdict}（${kind}）`, a.cex) }
  }
  // 說成立時：隨便走，每次碰到以前走過的節點就當成圈，重放都要不過
  if (a.verdict === 'holds' && kind !== 'reachability' && kind !== 'recoverability') {
    for (let q = 0; q < 12; q++) {
      if (!r1.runs.length) break
      const slot = pick(r1.runs), { f } = slot
      // 不符合 assume 的起點不是這條主張要看的，重放本來就不收
      const good = new internals.Judge(slot.g, b.at(-1).data.expression.claims.c, f).startsOK().filter(x => x[1]).map(x => x[0])
      if (!good.length) continue
      const start = pick(good), es = []; let n = start
      const seen = new Map([[n, 0]])
      for (let k = 0; k < 14; k++) {
        // 無關又一開始就都在的主體不記是哪一個（§5.1），同一個可能走兩次同一個事件，重放當然不收，不走
        const c = n.edges.filter(e => e.def && !(e.step?.kind === 'event' && e.kid && slot.m.unkept(e.kid))); if (!c.length) break
        const e = pick(P(0.5) ? c : c.filter(e => e.call).length ? c.filter(e => e.call) : c); es.push(e); n = e.to
        const cut = seen.get(n)
        if (kind === 'eventually') { if (cut !== undefined && !n.mid) { const p = replay(b, 'c', {}, internals.toCex(slot.m, f, { start, edges: es.slice(0, cut), loop: es.slice(cut) }), { tickSeconds: slot.m.cfg.tick, only: r1.only }); if (p.ok) { rep(seed, '說成立，但隨便走出來的圈重放過了', internals.toCex(slot.m, f, { start, edges: es.slice(0, cut), loop: es.slice(cut) })); break } } }
        seen.set(n, es.length)
      }
      // 無關的主體圖裡不記，每次都像新的一個；同一個被操作動到第二次時，它自己的資料和重放的對不上，只走到那之前
      const met = new Set(), ns = [...slot.m.kinds.keys()].filter(k => k[0] === 'N' && slot.m.unkept(k)).map(k => k.slice(2))
      if (ns.length) { const at = internals.toCex(slot.m, f, { start, edges: es }).steps.findIndex(s => ns.some(k => { const v = s.params?.[k] ?? s.who?.[k], t = `${k} ${v}`; if (v == null) return false; if (met.has(t)) return true; met.add(t); return false })); if (at >= 0) es.length = at }
      if (kind !== 'eventually' && es.length) { const c = internals.toCex(slot.m, f, { start, edges: es }), p = replay(b, 'c', {}, c, { tickSeconds: slot.m.cfg.tick, only: r1.only }); if (p.ok) rep(seed, '說成立，但隨便走出來的反例重放過了', c); else if (!/assert 確定不成立|確定發生 never/.test(p.why)) rep(seed, `隨便走的步驟重放不收：${p.why}`, c) }
    }
  }
}
times.sort((a, b) => a[0] - b[0])
console.log(`跑了 ${done} 份，問題 ${bad}`, JSON.stringify(tally))
console.log('記憶體最高 MB', Math.round(process.resourceUsage().maxRSS / 1024))
console.log('N=1 每份 ms（中位／90%／最大）', times[times.length >> 1]?.[0].toFixed(0), times[Math.floor(times.length * 0.9)]?.[0].toFixed(0), times.at(-1)?.map(x => Math.round(x)))
console.log('eq、neq 比 boolean 換寫法比過', boolEqs, '份')
console.log('文字換寫法比過', swaps, '次，列出「當成用不完」的', counted, '；列舉換成樣式比過', enums)
console.log('引用 Predicate 換寫法比過', refs, '次', Object.keys(wants).length ? `；另外算的 ${JSON.stringify(wants)}` : '')
if (filled + unfilled) console.log('沒寫的 effect 每一種補法都比過', filled, '份，比不了', unfilled)
if (grown) console.log('照給的筆數沒有反例，多放一筆找到的', grown, '份')
if (past) console.log('被擋的一步做完就不成立或不知道、所以沒有查完的', past, '份')
if (pre) console.log('前提碰不到、所以沒有查完的', pre, '份')
if (fewText) console.log('文字：對的規格因為只試了幾個值而沒有查完', fewText, '份')
if (Object.keys(vals).length) console.log('驗算自己決定的值、上限', JSON.stringify(vals))
if (Object.keys(plains).length) console.log('另外一步一步列出來的:驗算的', JSON.stringify(plains))
if (Object.keys(owns).length) console.log('另外一步一步列出來的:什麼範圍都不給的', JSON.stringify(owns), shut ? `；有反例卻說成立，寫了操作條件的門檻碰不到的 ${shut}` : '')
if (Object.keys(splits).length) console.log('合成的和拆開的', JSON.stringify(splits))
if (Object.keys(easier).length) console.log('差一步就翻面的 [驗算的:多放一筆、兩筆另外算的]', JSON.stringify(easier))
if (Object.keys(forcedStats).length) console.log('先用掉再挑 [種類 問法 用掉了沒有:驗算的]', JSON.stringify(forcedStats, null, 1).replace(/\n */g, ' '))
if (Object.keys(pairs).length) console.log('同一件事兩種問法', JSON.stringify(pairs, null, 1).replace(/\n */g, ' '))
if (idStats.listed[0] + idStats.not[0]) console.log('編號：有列限定的 [一致或沒查完, 撞號時相反]', JSON.stringify(idStats.listed), '沒有列的', JSON.stringify(idStats.not))
if (Object.keys(aimed).length) console.log('合成的主張對準了哪一種', JSON.stringify(aimed))
feats?.print()
