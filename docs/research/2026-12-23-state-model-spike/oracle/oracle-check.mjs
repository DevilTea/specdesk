// 每一題的答案都是照 semantics.md 用手推的，理由寫在題目旁邊。
// 所有 fails（和 reachability 的 holds）附的 cex 都再用 replay 檢查一次。
// 用法：node oracle-check.mjs [題名裡的字] [--part 第幾段/共幾段]。題目照題名分到各段；不屬於哪一題的檢查每一段都跑，所以各段通過的數目加起來會比整套多。
import { readFileSync } from 'node:fs'
import { fits, howMany, sigOf, words } from './text.mjs'
import { truth, replay, describe, internals } from './oracle.mjs'

let pass = 0, fail = 0, coarse = 0, slow = []
const all_ = []
const args = process.argv.slice(2), partAt = args.indexOf('--part'), [part, parts] = partAt < 0 ? [1, 1] : args.splice(partAt, 2)[1].split('/').map(Number), only = args[0]
if (!(part >= 1 && part <= parts)) throw new Error('--part 要寫成 2/3 這樣')
// 這一題這次不跑：題名裡沒有要的字，或分到別段
const skip = name => (only && !name.includes(only)) || [...name].reduce((h, c) => (h * 31 + c.codePointAt(0)) >>> 0, 7) % parts !== part - 1
const check = (name, cond, info) => { if (cond) pass++; else { fail++; console.log(`✗ ${name}`, info === undefined ? '' : JSON.stringify(info)) } }

// ── 建規格的小工具 ──
const int = (min, max, x = {}) => ({ type: 'integer', ...(min === undefined ? {} : { min: String(min) }), ...(max === undefined ? {} : { max: String(max) }), ...x })
const B = { type: 'boolean' }, T = { type: 'text' }, I = { type: 'instant' }
const E = (...values) => ({ type: 'enum', values })
const opt = t => ({ ...t, optional: true })
const noun = (key, type, x = {}) => ({ kind: 'noun', data: { key, type, ...x } })
const ok = (changes = [], x = {}) => ({ key: 'ok', kind: 'success', changes, ...x })
const no = (x = {}) => ({ key: 'no', kind: 'failure', changes: [], ...x })
const op = (key, params, ...outcomes) => ({ kind: 'operation', data: { key, params, outcomes } })
const lc = (key, initial, states) => ({ kind: 'lifecycle', data: { key, initial, states: Object.fromEntries(Object.entries(states).map(([k, on]) => [k, { on }])) } })
const rule = d => ({ kind: 'rule', data: d })
let seq = 0
const cond = (operationId, predicate, outcome = 'no', kind = 'condition') => { const k = `p${++seq}`; return rule({ anchors: [{ operationId, kind, outcome, predicate: k }], expression: { predicates: { [k]: { predicate } } } }) }
const choice = (operationId, predicate, outcome = 'ok') => { const k = `p${++seq}`; return rule({ anchors: [{ operationId, kind: 'choice', outcome, predicate: k }], expression: { predicates: { [k]: { predicate } } } }) }
const evCond = (lifecycleId, event, predicate) => { const k = `p${++seq}`; return rule({ anchors: [{ lifecycleId, event, kind: 'condition', predicate: k }], expression: { predicates: { [k]: { predicate } } } }) }
const eff = (operationId, set, outcome = 'ok') => rule({ anchors: [{ operationId, kind: 'effect', outcome }], expression: { effects: [{ outcome, set }] } })
const must = (operationId, x = {}) => rule({ anchors: [{ operationId, kind: 'mustRun', ...x }] })
const claim = c => rule({ expression: { claims: { c } } })
const N = n => ({ noun: n }), F = (field, of = 'r') => ({ field, of })
const L = v => typeof v === 'number' ? { literal: { type: 'integer', value: String(v) } } : typeof v === 'boolean' ? { literal: { type: 'boolean', value: v } } : { literal: { type: 'text', value: v } }
const D = v => ({ literal: { type: 'duration', value: v } })
const o = (name, ...args) => ({ op: name, args })
const eq = (a, b) => o('eq', a, b), not = a => o('not', a), all = (...a) => o('all', ...a), any = (...a) => o('any', ...a)
const has = (list, field, v) => ({ op: 'exists', list, as: 'r', holds: eq(F(field), v) })
const some = (list, holds) => ({ op: 'exists', list, as: 'r', ...(holds ? { holds } : {}) })
const count = (list, where) => ({ op: 'count', list, as: 'r', ...(where ? { where } : {}) })
const add = (...rs) => ({ edit: { add: rs.map(r => ({ record: r })) } })
const remove = where => ({ edit: { remove: { as: 'r', ...(where ? { where } : {}) } } })
const change = (set, where) => ({ edit: { change: { as: 'r', set, ...(where ? { where } : {}) } } })
const hap = (operationId, outcome, w) => ({ happens: { operationId, ...(outcome ? { outcome } : {}), ...(w ? { with: w } : {}) } })
const If0 = c => ({ op: 'if', condition: c, then: L(true), else: L(false) })
const st = (lifecycleId, ...states) => ({ state: { lifecycleId }, in: states })
const list = (identity, fields, x = {}) => ({ type: 'list', identity, fields, ...x })

// 題目多半是看整份規格的（only: 'all'）；tn 另外用不寫 only 的（只放有關的，§6）問一次
const range = { size: 2, subjects: 1, wide: [0, 3], maxStates: 20000, only: 'all' }
// 期望：{ v, vacuous?, len?（cex 步數） }
// 第三版以前的題目寫的都是「整個系統只有一份」：照新文字要寫明 per: "system"，這裡自動補上。
// 考主體的新題目用 tn、rn，不補。
const old = batch => {
  const changed = new Set(batch.filter(b => b.kind === 'operation').flatMap(b => b.data.outcomes.flatMap(o => o.changes ?? [])))
  return batch.map(b => (b.kind === 'lifecycle' || (b.kind === 'noun' && changed.has(b.data.key))) && b.data.per === undefined ? { ...b, data: { ...b.data, per: 'system' } } : b)
}
const t = (name, batch, want, r) => tn(name, old(batch), want, r)
function tn(name, batch, want, r = {}) {
  if (skip(name)) return null
  const rg = { ...range, ...r }
  const t0 = performance.now()
  let a
  try {
    a = truth(batch, 'c', {}, rg)
    // 給的一格比 §5.2 算的粗：不能說成立。改成不給、讓驗算自己決定，答案要和手推的一樣
    if (/^時間一格給得太長/.test(a.reason) && (want.v ?? want) === 'holds') { coarse++; delete rg.tickSeconds; a = truth(batch, 'c', {}, rg) }
  } catch (e) { check(name, false, e.stack); return null }
  const ms = performance.now() - t0
  slow.push([ms, name, a.states])
  all_.push({ name, batch, r: rg, v: a })
  if (typeof want === 'string') want = { v: want }
  check(name, a.verdict === want.v, { want: want.v, got: a.verdict, reason: a.reason, cex: a.cex })
  if (want.vacuous !== undefined) check(`${name}：vacuous`, a.vacuous === want.vacuous, a)
  if (want.len !== undefined) check(`${name}：步數`, a.cex?.steps.length === want.len, a.cex)
  check(`${name}：verdictIfGiven`, a.verdictIfGiven === (want.given ?? (a.guessedStart ? a.verdictIfGiven : want.v)), a)
  if (want.complete !== undefined) check(`${name}：complete`, a.complete === want.complete, a)
  const kind = batch.flatMap(b => Object.values(b.data.expression?.claims ?? {}))[0].kind
  const g = a.verdictIfGiven
  // 只放有關的：不能有相反的結論。期限是 PT0S 的不相關保證卡住時間，是文字寫明的例外（§6）
  if (rg.only === 'all' && !name.startsWith('例外：PT0S')) {
    const z = truth(batch, 'c', {}, { ...rg, only: undefined })
    check(`${name}：只放有關的不相反`, z.verdict === a.verdict || [z.verdict, a.verdict].includes('unfinished') , { got: z.verdict, reason: z.reason, cex: z.cex })
    if (z.cex && (z.verdictIfGiven === 'fails') === (kind !== 'reachability')) { const p = replay(batch, 'c', {}, z.cex, { tickSeconds: rg.tickSeconds }); check(`${name}：只放有關的重放`, p.ok, { p, cex: z.cex }) }
  }
  if (g === 'fails' || (g === 'holds' && kind === 'reachability')) {
    if (kind !== 'reachability' || g === 'holds') {
      const p = a.cex && replay(batch, 'c', {}, a.cex, { tickSeconds: rg.tickSeconds })
      if (rg.only === 'all') check(`${name}：重放`, p?.ok && !!p.guessedStart === !!a.guessedStart, { p, cex: a.cex })
    }
  }
  return a
}
const sk = skip
const rp = (name, batch, cex, want, tickSeconds) => rn(name, old(batch), cex, want, tickSeconds)
const rn = (name, batch, cex, want, tickSeconds) => { if (sk(name)) return; const p = replay(batch, 'c', {}, cex, { tickSeconds }); check(name, p.ok === want, p) }

// ═══ §1.1 存下來的、參數、definedBy ═══
{
  // setLevel(level) 的 effect 寫 level := level，把傳來的值存下來 → 一步就能變成 2
  const s = [noun('level', int(0, 2), { initial: '0' }), op('setLevel', ['level'], ok(['level'])), eff('setLevel', { level: N('level') })]
  t('1.1 參數同時是存下來的：能存成 2', [...s, claim({ kind: 'reachability', assert: eq(N('level'), L(2)) })], { v: 'holds', len: 1 })
  // 條件讀到的是參數：只收 1，所以存下來的不會是 2（全部試完、沒有限定）→ 確定走不到
  t('1.1 條件讀到的是參數', [...s, op('noop', [], ok()), cond('setLevel', eq(N('level'), L(1))), claim({ kind: 'reachability', assert: eq(N('level'), L(2)) })].map(b => b.data.key === 'setLevel' ? op('setLevel', ['level'], ok(['level']), no()) : b), 'fails') // 「只看一份」拿掉了：寫明是整個系統一份、沒有別的限定，走不到就是確定的
  // 名詞不是這個操作的參數、也沒有存下來 → 不知道；所以「一定不通過」說不出來，也不能說通過
  const u = [noun('x', B, { initial: false }), noun('p', B), op('a', ['p'], ok()), op('b', [], ok(['x']), no()), cond('b', N('p')), eff('b', { x: L(true) })]
  t('1.1 讀到別的操作的參數：不知道', [...u, claim({ kind: 'invariant', assert: not(N('x')) })], 'unfinished')
  // definedBy：同一刻的值算出來。double = level + level = 2 ⇔ level = 1
  const d = [...s, noun('double', int(), { definedBy: { formula: 'f' } }), rule({ expression: { formulas: { f: { expression: o('add', N('level'), N('level')) } } } })]
  t('1.1 definedBy', [...d, claim({ kind: 'invariant', assert: o('neq', N('double'), L(3)) })], 'holds')
  t('1.1 definedBy 2', [...d, claim({ kind: 'invariant', assert: o('neq', N('double'), L(2)) })], { v: 'fails', len: 1 })
}

// ═══ §1.1 fresh ═══
{
  const items = noun('items', list('id', { id: T }), { initial: [{ id: 'a' }] })
  const s = [items, noun('newId', T), op('add', [], ok(['items'], { choices: [{ noun: 'newId', fresh: true }] })), eff('add', { items: add({ id: N('newId') }) })]
  // fresh 不會是規格寫出來的 a；清單滿了超出範圍 → 編號一直不重複，不會不合型別
  t('1.1 fresh 不撞現在有的', [...s, claim({ kind: 'invariant', assert: o('lte', count('items', eq(F('id'), L('a'))), L(1)) })], 'holds')
  const drop = [noun('who', { type: 'ref', list: 'items' }), op('drop', ['who'], ok(['items'])), eff('drop', { items: remove(eq(F('id'), N('who'))) })]
  // 挑過、刪掉的名字不會再挑到：挑到 p 之後刪掉 p，之後不會再有 add 挑到 p
  t('1.1 fresh 不撞以前挑過的（for 的名字）', [...s, ...drop, noun('p', T), claim({ kind: 'absence', for: ['p'], after: hap('add', 'ok', { newId: N('p') }), never: hap('add', 'ok', { newId: N('p') }) })], 'holds', { only: undefined })
  // 可是 for 的值可以是「還沒挑過的名字」，所以挑到 p 是走得到的（p 是起始值 a 時走不到 → 整條不成立）
  t('1.1 fresh 挑不到規格寫的名字', [...s, ...drop, noun('p', T), claim({ kind: 'reachability', for: ['p'], assert: hap('add', 'ok', { newId: N('p') }) })], 'unfinished')
  t('1.1 fresh 挑得到沒用過的 p', [...s, ...drop, noun('p', T), claim({ kind: 'reachability', for: ['p'], assert: any(eq(N('p'), L('a')), hap('add', 'ok', { newId: N('p') })) })], 'holds')
  // 資料裡的 p 不是「挑過」的（呼叫的人給的）：刪掉之後 fresh 可以挑到它
  const reg = [noun('who2', T), op('reg', ['who2'], ok(['items']), no()), cond('reg', not(has('items', 'id', N('who2')))), eff('reg', { items: add({ id: N('who2') }) })]
  t('1.1 出現過但不是挑的名字可以再挑', [...s, ...drop, ...reg, noun('p', T), claim({ kind: 'absence', for: ['p'], after: hap('reg', 'ok', { who2: N('p') }), never: hap('add', 'ok', { newId: N('p') }) })], { v: 'fails', len: 3 })
  // 和這次呼叫的參數不同：add2(who2) 挑的 newId ≠ who2
  const two = [noun('last', opt(T), { initial: null }), noun('last2', opt(T), { initial: null }), op('two', ['who2'], ok(['last', 'last2'], { choices: [{ noun: 'newId', fresh: true }] })), eff('two', { last: N('who2'), last2: N('newId') })]
  t('1.1 fresh 不撞參數', [items, noun('newId', T), noun('who2', T), ...two, claim({ kind: 'invariant', assert: any(not(o('isPresent', N('last'))), o('neq', N('last'), N('last2'))) })], 'holds')
}

// ═══ §1.2 起點 ═══
{
  // fixed 沒寫 initial：每一個值都可能是起點
  t('1.2 fixed 任何值', [noun('a', B, { outside: 'fixed' }), claim({ kind: 'invariant', assert: N('a') })], { v: 'fails', len: 0 })
  t('1.2 fixed 不會變', [noun('a', B, { outside: 'fixed' }), noun('b', B), claim({ kind: 'absence', after: N('a'), never: not(N('a')) })], 'holds')
  // 選填的 fixed 包括沒有
  t('1.2 選填的 fixed 包括沒有', [noun('a', opt(B), { outside: 'fixed' }), claim({ kind: 'invariant', assert: o('isPresent', N('a')) })], { v: 'fails', len: 0 })
  // 沒寫 initial 的存下來的清單從空的開始；沒有操作新增 → 一直是空的
  const s = [noun('items', list('id', { id: T })), op('clear', [], ok(['items'])), eff('clear', { items: remove() })]
  t('1.2 清單從空的開始', [...s, claim({ kind: 'invariant', assert: eq(count('items'), L(0)) })], 'holds')
  // 起點沒有試完（只試空的）：走不到不是確定的
  t('1.2 猜的起點走不到', [...s, claim({ kind: 'reachability', assert: eq(count('items'), L(1)) })], 'unfinished')
  // 其他猜的從任何一個值開始
  t('1.2 純量從任何值開始', [noun('n', int(0, 2)), op('z', [], ok(['n'])), eff('z', { n: L(0) }), claim({ kind: 'invariant', assert: o('lte', N('n'), L(1)) })], { v: 'unfinished', given: 'fails' })
}

// ═══ §1.3 環境事件、外面改的 ═══
{
  const s = [lc('pay', 'new', { new: { settle: 'done' }, done: {} }), noun('net', B, { outside: 'free', initial: false })]
  // 沒有操作觸發的事件自己會發生；條件要成立。net 先變 true 才能 settle → 2 步
  t('1.3 環境事件的條件', [...s, evCond('pay', 'settle', N('net')), claim({ kind: 'reachability', assert: st('pay', 'done') })], { v: 'holds', len: 2 })
  // 沒寫誰保證：環境事件可以永遠不發生
  t('1.3 環境事件不保證發生', [...s, claim({ kind: 'eventually', when: L(true), assert: st('pay', 'done') })], { v: 'fails', len: 0 })
  // 有操作觸發的事件不是環境事件：go 永遠不成功時，走不到 done
  t('1.3 有操作觸發的不是環境事件', [lc('pay', 'new', { new: { settle: 'done' }, done: {} }), op('go', [], ok([], { events: [{ lifecycleId: 'pay', event: 'settle' }] }), no()), cond('go', L(false)), claim({ kind: 'reachability', assert: st('pay', 'done') })], 'fails') // 「只看一份」拿掉了：寫明是整個系統一份、沒有別的限定，走不到就是確定的
}

// ═══ §1.4 結果的順序、決策表 ═══
{
  const n = noun('n', int(0, 3), { initial: '0' })
  // 兩個條件都不通過，取 outcomes 順序最前面的 f1（即使規則是 f2 先寫）
  const s = [n, op('a', [], { key: 'f1', kind: 'failure', changes: ['n'] }, { key: 'f2', kind: 'failure', changes: ['n'] }, ok(['n'])), cond('a', L(false), 'f2'), cond('a', L(false), 'f1', 'permission'), eff('a', { n: L(1) }, 'f1'), eff('a', { n: L(2) }, 'f2'), eff('a', { n: L(3) })]
  t('1.4 失敗取最前面的', [...s, claim({ kind: 'invariant', assert: o('lte', N('n'), L(1)) })], 'holds')
  t('1.4 失敗也會改', [...s, claim({ kind: 'invariant', assert: eq(N('n'), L(0)) })], { v: 'fails', len: 1 })
  // 決策表：n<2 → ok（加一），[2,3] → no
  const dt = rule({ anchors: [{ operationId: 'inc', kind: 'condition' }], decisionTable: { key: 'd', inputs: ['n'], rules: [{ when: { n: { lt: '2' } }, then: { result: 'ok' } }, { when: { n: ['2', { gt: '2' }] }, then: { result: 'no' } }] } })
  const inc = [n, op('inc', [], ok(['n']), no()), eff('inc', { n: o('add', N('n'), L(1)) }), dt]
  t('1.4 決策表擋在 2', [...inc, claim({ kind: 'invariant', assert: o('lte', N('n'), L(2)) })], 'holds')
  t('1.4 決策表走得到 2', [...inc, claim({ kind: 'invariant', assert: o('lte', N('n'), L(1)) })], { v: 'fails', len: 2 })
  // 決策表選成功結果：vip → big，否則 ok
  const pick = [n, noun('vip', B), op('g', ['vip'], ok(['n']), { key: 'big', kind: 'success', changes: ['n'] }), eff('g', { n: L(1) }), eff('g', { n: L(2) }, 'big'), rule({ anchors: [{ operationId: 'g', kind: 'condition' }], decisionTable: { key: 'd', inputs: ['vip'], rules: [{ when: { vip: true }, then: { result: 'big' } }, { when: { vip: false }, then: { result: 'ok' } }] } })]
  t('1.4 決策表選成功結果', [...pick, claim({ kind: 'invariant', assert: any(not(hap('g', 'ok')), eq(N('n'), L(1))) })], 'holds')
  t('1.4 決策表選成功結果 2', [...pick, claim({ kind: 'reachability', assert: eq(N('n'), L(2)) })], { v: 'holds', len: 1 })
  // 好幾個成功、沒有表：每一個都可能 → 不成立只靠可能的一步
  t('1.5 好幾個成功沒有表', [n, op('g', [], ok(['n']), { key: 'big', kind: 'success', changes: [] }), eff('g', { n: L(1) }), claim({ kind: 'invariant', assert: eq(N('n'), L(0)) })], 'unfinished')
}

// ═══ §1.4 (2) 事件 ═══
{
  const ord = lc('ord', 'new', { new: { pay: 'paid' }, paid: { ship: 'sent' }, sent: {} })
  // 同一份兩個事件依序：new --pay--> paid --ship--> sent，都可用 → 一步到 sent
  const both = op('both', [], ok([], { events: [{ lifecycleId: 'ord', event: 'pay', whenUnavailable: 'no' }, { lifecycleId: 'ord', event: 'ship', whenUnavailable: 'no' }] }), no())
  t('1.4 同一份兩個事件依序', [ord, both, claim({ kind: 'reachability', assert: st('ord', 'sent') })], { v: 'holds', len: 1 })
  // 順序反過來：ship 在 new 不可用 → 換成 no，什麼事件都不發生 → 永遠是 new（沒有限定、全部看完）
  const rev = op('both', [], ok([], { events: [{ lifecycleId: 'ord', event: 'ship', whenUnavailable: 'no' }, { lifecycleId: 'ord', event: 'pay', whenUnavailable: 'no' }] }), no())
  t('1.4 事件不可用整個換掉', [ord, rev, claim({ kind: 'invariant', assert: st('ord', 'new') })], 'holds')
  t('1.4 換掉之後是 no', [ord, rev, claim({ kind: 'invariant', assert: not(hap('both', 'ok')) })], 'holds')
  // 不同份各自判斷：B 不可用 → x 比 y 前面
  const a = lc('A', 's', { s: {} }), b = lc('B', 's', { s: {}, z: { e: 's' } }), c = lc('C', 's', { s: { go: 'z' }, z: { e: 's' } })
  const m = op('m', [], ok([], { events: [{ lifecycleId: 'B', event: 'e', whenUnavailable: 'y' }, { lifecycleId: 'C', event: 'e', whenUnavailable: 'x' }] }), { key: 'x', kind: 'failure', changes: [] }, { key: 'y', kind: 'failure', changes: [] })
  t('1.4 不同份都不可用取最前面的', [a, b, c, m, claim({ kind: 'invariant', assert: not(hap('m', 'y')) })], 'fails')
  t('1.4 兩份都不可用時是 x', [a, b, c, m, claim({ kind: 'invariant', assert: any(not(all(hap('m', 'y'), st('C', 's'))), L(false)) })], 'holds')
  // 換成的結果也有事件，再判斷一次：ok → alt（pay）；new 時 ship 不可用 → alt 可用 → paid
  const chain = op('chain', [], ok([], { events: [{ lifecycleId: 'ord', event: 'ship', whenUnavailable: 'alt' }] }), { key: 'alt', kind: 'failure', changes: [], events: [{ lifecycleId: 'ord', event: 'pay', whenUnavailable: 'ok' }] })
  t('1.4 換成的結果再照一次', [ord, chain, claim({ kind: 'reachability', assert: st('ord', 'sent') })], { v: 'holds', len: 2 })
  // sent 之後 ok↔alt 換來換去 → 不知道
  t('1.5 換來換去繞圈是不知道', [ord, chain, claim({ kind: 'invariant', assert: st('ord', 'new', 'paid', 'sent') })], 'unfinished')
  // 沒有 whenUnavailable → 不知道會變成什麼，連別的名詞也不知道
  const nw = [ord, noun('x', B, { initial: false }), op('ship', [], ok([], { events: [{ lifecycleId: 'ord', event: 'ship' }] }))]
  t('1.5 沒有 whenUnavailable', [...nw, claim({ kind: 'invariant', assert: not(N('x')) })], 'unfinished')
}

// ═══ §1.4 (4) 外部決定的結果 ═══
{
  const n = noun('n', int(0, 3), { initial: '0' })
  const env = { key: 'down', kind: 'failure', source: 'environment', changes: ['n'] }
  const s = [n, noun('on', B, { initial: false }), op('go', [], ok(), no(), env), eff('go', { n: L(3) }, 'down')]
  // 條件通過時，外部失敗確定做得到
  t('1.4 外部失敗（條件通過）是確定的', [...s, claim({ kind: 'invariant', assert: eq(N('n'), L(0)) })], { v: 'fails', len: 1 })
  // 條件永遠不通過：外部失敗只是可能 → 不能當確定的反例，也不能忽略
  t('1.4 外部失敗（條件不通過）只是可能', [...s, cond('go', N('on')), claim({ kind: 'invariant', assert: eq(N('n'), L(0)) })], 'unfinished')
  rp('1.4 重放不收條件不通過的外部失敗', [...s, cond('go', N('on')), claim({ kind: 'invariant', assert: eq(N('n'), L(0)) })], { start: { nouns: { n: 0, on: false }, for: {} }, steps: [{ kind: 'call', operation: 'go', params: {}, choices: {}, outcome: 'down' }] }, false)
  // 選到的結果是「有改東西的失敗」也算失敗
  t('1.4 選到有改東西的失敗，外部結果也只是可能', [n, noun('on', B, { initial: false }), op('go', [], ok(), no({ changes: ['on'] }), env), eff('go', { n: L(3) }, 'down'), eff('go', { on: L(false) }, 'no'), cond('go', N('on')), claim({ kind: 'invariant', assert: eq(N('n'), L(0)) })], 'unfinished')
}

// ═══ §1.4 (5) effect 讀操作之前的值、一次寫入 ═══
{
  const s = [noun('a', int(0, 2), { initial: '1' }), noun('b', int(0, 2), { initial: '2' }), op('swap', [], ok(['a', 'b'])), eff('swap', { a: N('b'), b: N('a') })]
  t('1.4 對調', [...s, claim({ kind: 'invariant', assert: eq(o('add', N('a'), N('b')), L(3)) })], 'holds')
  // 改清單：先移除、再改、再新增，都讀操作之前的值。[{k:1},{k:2}] 移除 k=1、其他 k+1、新增 k=操作前的筆數 2 → k = 3 和 2
  const items = noun('items', list('id', { id: E('x', 'y', 'z'), k: int(0, 9) }), { initial: [{ id: 'x', k: '1' }, { id: 'y', k: '2' }] })
  const ed = { edit: { remove: { as: 'r', where: eq(F('k'), L(1)) }, change: { as: 'r', set: { k: o('add', F('k'), L(1)) } }, add: [{ record: { id: { literal: { type: 'enum', value: 'x' } }, k: count('items') } }] } }
  const once = [items, noun('done', B, { initial: false }), op('e', [], ok(['items', 'done']), no()), cond('e', not(N('done'))), eff('e', { items: ed, done: L(true) })]
  t('1.4 改清單的順序', [...once, claim({ kind: 'invariant', assert: any(not(N('done')), all(eq(count('items'), L(2)), some('items', eq(F('k'), L(3))), some('items', all(eq(F('k'), L(2)), eq(F('id'), { literal: { type: 'enum', value: 'x' } }))))) })], 'holds')
  t('1.4 sum', [...once, claim({ kind: 'invariant', assert: eq({ op: 'sum', list: 'items', as: 'r', of: F('k') }, L(3)) })], { v: 'fails', len: 1 })
}

// ═══ §1.5 不知道 ═══
{
  const n = noun('n', int(0, 1), { initial: '0' })
  // 數字超出範圍 → 不知道會變成什麼
  t('1.5 不合型別：超出範圍', [n, op('i', [], ok(['n'])), eff('i', { n: o('add', N('n'), L(1)) }), claim({ kind: 'invariant', assert: o('lte', N('n'), L(1)) })], 'unfinished')
  // 識別值重複
  const items = noun('items', list('id', { id: T }), { initial: [{ id: 'a' }] })
  t('1.5 不合型別：識別值重複', [items, op('d', [], ok(['items'])), eff('d', { items: add({ id: L('a') }) }), claim({ kind: 'invariant', assert: eq(count('items'), L(1)) })], 'unfinished')
  // maxItems
  t('1.5 不合型別：超過 maxItems', [noun('items', list(undefined, { id: T }, { maxItems: 1 }), { initial: [{ id: 'a' }] }), op('d', [], ok(['items'])), eff('d', { items: add({ id: L('b') }) }), claim({ kind: 'invariant', assert: eq(count('items'), L(1)) })], 'unfinished')
  // ref 指到不存在的：刪掉 a，cur 還指著 a
  const r = [items, noun('cur', opt({ type: 'ref', list: 'items' }), { initial: 'a' }), op('del', [], ok(['items'])), eff('del', { items: remove() })]
  t('1.5 ref 指不到', [...r, claim({ kind: 'invariant', assert: o('isPresent', N('cur')) })], 'unfinished')
  // 一起清掉就沒事
  t('1.5 ref 一起清掉', [items, noun('cur', opt({ type: 'ref', list: 'items' }), { initial: 'a' }), op('del', [], ok(['items', 'cur'])), eff('del', { items: remove(), cur: { absent: true } }), claim({ kind: 'invariant', assert: any(not(o('isPresent', N('cur'))), eq(count('items'), L(1))) })], 'holds')
  // ref 參數只能是清單有的：空清單時沒有辦法呼叫
  t('1.1 ref 參數只能是現在有的', [noun('items', list('id', { id: T }), { initial: [] }), noun('who', { type: 'ref', list: 'items' }), op('use', ['who'], ok()), claim({ kind: 'reachability', assert: hap('use') })], 'fails')
  // choices 挑不到
  t('1.5 choices 挑不到', [n, noun('c', int(0, 1)), op('g', [], ok([], { choices: [{ noun: 'c' }] })), choice('g', o('gt', N('c'), L(5))), claim({ kind: 'invariant', assert: eq(N('n'), L(0)) })], 'unfinished')
  // choices 符合限制的任何一個值：c>=1 → 存進 n 只會是 1
  const ch = [n, noun('c', int(0, 1)), op('g', [], ok(['n'], { choices: [{ noun: 'c' }] })), choice('g', o('gte', N('c'), L(1))), eff('g', { n: N('c') })]
  t('1.1 choices 的限制', [...ch, claim({ kind: 'invariant', assert: any(not(hap('g')), eq(N('n'), L(1))) })], 'holds')
  // 沒有值拿去比較 → 不知道；isPresent 可以問；all 從左往右，前面 false 就決定了
  const z = noun('z', opt(int(0, 1)), { initial: null })
  t('1.5 沒有值拿去比較', [z, claim({ kind: 'invariant', assert: o('neq', N('z'), L(5)) })], 'unfinished')
  t('1.5 any 前面已經決定', [z, claim({ kind: 'invariant', assert: any(not(o('isPresent', N('z'))), eq(N('z'), L(0))) })], 'holds')
  t('1.5 any 先遇到不知道', [z, claim({ kind: 'invariant', assert: any(eq(N('z'), L(0)), not(o('isPresent', N('z')))) })], 'unfinished')
  // 量詞任何一筆不知道，整個不知道：第二筆的 k 沒有值，第一筆已經符合也一樣
  const q = noun('q', list(undefined, { k: opt(int(0, 1)) }), { initial: [{ k: '1' }, { k: null }] })
  t('1.5 量詞一筆不知道', [q, claim({ kind: 'invariant', assert: some('q', eq(F('k'), L(1))) })], 'unfinished')
  t('1.5 where 先篩掉就沒事', [q, claim({ kind: 'invariant', assert: { op: 'exists', list: 'q', as: 'r', where: o('isPresent', F('k')), holds: eq(F('k'), L(1)) } })], 'holds')
}

// ═══ §2 主張 ═══
{
  const n = noun('n', int(0, 2), { initial: '0' })
  const set = [noun('v', int(0, 2)), op('set', ['v'], ok(['n'])), eff('set', { n: N('v') })]
  t('2 recoverability 成立', [n, ...set, claim({ kind: 'recoverability', when: eq(N('n'), L(2)), assert: eq(N('n'), L(0)) })], { v: 'holds', vacuous: false })
  // 只能往上：到 2 之後回不去；全部看完、沒有限定
  const up = [n, op('up', [], ok(['n']), no()), cond('up', o('lt', N('n'), L(2))), eff('up', { n: o('add', N('n'), L(1)) })]
  t('2 recoverability 不成立', [...up, claim({ kind: 'recoverability', when: eq(N('n'), L(1)), assert: eq(N('n'), L(0)) })], { v: 'fails', len: 1 }) // 「只看一份」拿掉了：寫明是整個系統一份、沒有別的限定，走不到就是確定的
  t('2 recoverability 那個時刻本身也算', [...up, claim({ kind: 'recoverability', when: eq(N('n'), L(2)), assert: eq(N('n'), L(2)) })], 'holds')
  t('2 reachability 不成立', [...up, claim({ kind: 'reachability', assert: all(eq(N('n'), L(0)), hap('up')) })], 'fails') // 「只看一份」拿掉了：寫明是整個系統一份、沒有別的限定，走不到就是確定的
  // 前提碰不到
  t('2 前提碰不到', [...up, claim({ kind: 'recoverability', when: eq(N('n'), L(5)), assert: L(false) })], { v: 'holds', vacuous: true })
  t('2 前提碰不到 eventually', [...up, claim({ kind: 'eventually', when: o('gt', N('n'), L(2)), assert: L(false) })], { v: 'holds', vacuous: true })
  t('2 前提碰不到 absence', [...up, claim({ kind: 'absence', after: o('gt', N('n'), L(2)), never: L(true) })], { v: 'holds', vacuous: true })
  // eventually：沒有人保證 → 停在那裡
  t('2 eventually 停住', [...up, claim({ kind: 'eventually', when: L(true), assert: eq(N('n'), L(2)) })], 'fails')
  t('2 eventually 有保證', [...up, must('up'), claim({ kind: 'eventually', when: L(true), assert: eq(N('n'), L(2)) })], { v: 'holds', vacuous: false })
  // when 的那個時刻本身 assert 成立就算
  t('2 eventually 含當下', [...up, claim({ kind: 'eventually', when: eq(N('n'), L(1)), assert: hap('up') })], 'fails') // 起點 0→1 是 up 做的；1 之後 idle 停住，但那個時刻本身 assert 成立…之後的 idle 時刻 when 又成立、assert 不成立
  t('2 eventually 含當下 2', [...up, claim({ kind: 'eventually', when: hap('up'), assert: o('gte', N('n'), L(1)) })], 'holds')

  // absence：after/until/never
  const f = [noun('locked', B, { initial: false }), op('lock', [], ok(['locked'])), eff('lock', { locked: L(true) }), op('unlock', [], ok(['locked'])), eff('unlock', { locked: L(false) }), op('use', [], ok())]
  t('2 absence 沒有 until', [...f, claim({ kind: 'absence', after: hap('lock'), never: hap('use') })], { v: 'fails', len: 2 })
  t('2 absence until 之後不算', [...f, cond('use', not(N('locked'))), claim({ kind: 'absence', after: hap('lock'), until: hap('unlock'), never: hap('use', 'ok') })].map(b => b.data.key === 'use' ? op('use', [], ok(), no()) : b), { v: 'holds', vacuous: false })
  // until 那一步 never 也成立：不算
  t('2 absence until 那一步不算', [...f, claim({ kind: 'absence', after: hap('lock'), until: hap('unlock'), never: hap('unlock') })], 'holds')
  // 同一步又符合 after：重新開始算。after、until 都是 lock；lock 之後 use → 不成立
  t('2 absence 同一步重新開始', [...f, claim({ kind: 'absence', after: hap('lock'), until: hap('lock'), never: hap('use') })], { v: 'fails', len: 2 })
  // 那個時刻的狀態就成立 never → 不成立（刪帳號當下還有 session）
  t('2 absence 當下的狀態', [...f, claim({ kind: 'absence', after: hap('lock'), until: not(N('locked')), never: N('locked') })], { v: 'fails', len: 1 })
  // 當下判斷 never 時剛做的事是「沒有」：lock 本身不算 never=happens(lock)
  t('2 absence 當下不看剛做的事', [...f, claim({ kind: 'absence', after: hap('lock'), until: hap('lock'), never: hap('lock') })], 'holds')
  t('2 absence 之後再 lock 算', [...f, claim({ kind: 'absence', after: hap('lock'), never: hap('lock') })], { v: 'fails', len: 2 })
}

// ═══ §2 for、assume、happens.with ═══
{
  const users = noun('users', list('id', { id: T, on: B }), { initial: [{ id: 'a', on: true }] })
  const s = [users, noun('who', T), op('off', ['who'], ok(['users']), no()), cond('off', has('users', 'id', N('who'))), eff('off', { users: change({ on: L(false) }, eq(F('id'), N('who'))) }), noun('p', T), noun('q', T)]
  // for 的值可以等於起始值裡的 a：off(a) 之後 a 是關的
  t('2 for 的值等於起始值', [...s, claim({ kind: 'invariant', for: ['p'], assert: any(not(hap('off', 'ok', { who: N('p') })), o('neq', N('p'), L('a'))) })], { v: 'fails', len: 1 })
  // reachability 每一組 for 都要走得到：a 走得到，其他人不在清單裡 → 走不到（沒有限定）→ 不成立
  t('2 reachability 好幾個 for 的值', [...s, claim({ kind: 'reachability', for: ['p'], assert: hap('off', 'ok', { who: N('p') }) })], 'fails')
  t('2 reachability 每一個 enum', [noun('e', E('x', 'y')), noun('f', E('x', 'y')), op('g', ['f'], ok()), claim({ kind: 'reachability', for: ['e'], assert: hap('g', 'ok', { f: N('e') }) })], 'holds')
  // 其中一個走不到
  t('2 reachability 一個走不到', [noun('e', E('x', 'y')), noun('f', E('x', 'y')), op('g', ['f'], ok(), no()), cond('g', eq(N('f'), { literal: { type: 'enum', value: 'x' } })), claim({ kind: 'reachability', for: ['e'], assert: hap('g', 'ok', { f: N('e') }) })], 'fails')
  // for 兩個：相同和不同都要問。p≠q 說不成立（相同的時候）
  t('2 for 兩個相同的也問', [...s, claim({ kind: 'invariant', for: ['p', 'q'], assert: o('neq', N('p'), N('q')) })], 'fails')
  t('2 for 兩個不同的也問', [...s, claim({ kind: 'invariant', for: ['p', 'q'], assert: eq(N('p'), N('q')) })], 'fails')
  // 某個人和這個人：off(別人) 之後 p 還開著
  t('2 happens 沒寫 with', [...s, claim({ kind: 'invariant', for: ['p'], assert: any(not(hap('off', 'no')), o('neq', N('p'), L('a'))) })], 'fails')
  // assume：只看成立的起點。min ≤ max 時，x=min 不會超過 max
  const mm = [noun('min', int(0, 2), { outside: 'fixed' }), noun('max', int(0, 2), { outside: 'fixed' })]
  t('2 assume', [...mm, claim({ kind: 'invariant', assume: o('lte', N('min'), N('max')), assert: o('lte', N('min'), N('max')) })], 'holds')
  t('2 沒有 assume', [...mm, claim({ kind: 'invariant', assert: o('lte', N('min'), N('max')) })], { v: 'fails', len: 0 })
  t('2 assume 沒有起點符合', [...mm, claim({ kind: 'invariant', assume: o('gt', N('min'), L(2)), assert: L(true) })], { v: 'unfinished', vacuous: false })
  t('2 assume 篩 for 的值', [...s, claim({ kind: 'reachability', for: ['p'], assume: eq(N('p'), L('a')), assert: hap('off', 'ok', { who: N('p') }) })], 'holds')
}

// ═══ §3.1 each ═══
{
  // 兩張固定的訂單，出貨一直做得到（沒有條件）。沒寫 each：一直出 a 就算做了，b 可以永遠輪不到
  const ids = E('a', 'b'), lit = v => ({ literal: { type: 'enum', value: v } })
  const s = [noun('id', ids), noun('p', ids), op('ship', ['id'], ok())]
  const c = claim({ kind: 'eventually', for: ['p'], when: L(true), assert: hap('ship', 'ok', { id: N('p') }) })
  t('3.1 沒寫 each', [...s, must('ship'), c], 'fails')
  t('3.1 寫了 each', [...s, must('ship', { each: ['id'] }), c], 'holds')
  t('3.1 沒寫 each 保證有做', [...s, must('ship'), claim({ kind: 'eventually', when: L(true), assert: hap('ship') })], 'holds')
  // 整數的識別欄位、ref 參數：清單裡 1、2 兩張各自保證
  const orders = noun('orders', list('no', { no: int(1, 2), sent: B }), { initial: [{ no: '1', sent: false }, { no: '2', sent: false }] })
  const w = [orders, noun('o', { type: 'ref', list: 'orders' }), noun('m', int(1, 2)), op('send', ['o'], ok(['orders'])), eff('send', { orders: change({ sent: L(true) }, eq(F('no'), N('o'))) })]
  const c2 = claim({ kind: 'eventually', for: ['m'], when: L(true), assert: some('orders', all(eq(F('no'), N('m')), F('sent'))) })
  t('3.1 整數識別欄位的 each', [...w, must('send', { each: ['o'] }), c2], 'holds')
  t('3.1 整數識別欄位沒寫 each', [...w, must('send'), c2], 'fails')
  // enum 的識別欄位，參數是 enum（不是 ref）
  const en = [noun('orders', list('no', { no: ids, sent: B }), { initial: [{ no: 'a', sent: false }, { no: 'b', sent: false }] }), noun('id', ids), noun('p', ids), op('send', ['id'], ok(['orders'])), eff('send', { orders: change({ sent: L(true) }, eq(F('no'), N('id'))) })]
  const c3 = claim({ kind: 'eventually', for: ['p'], when: L(true), assert: some('orders', all(eq(F('no'), N('p')), F('sent'))) })
  t('3.1 enum 識別欄位的 each', [...en, must('send', { each: ['id'] }), c3], 'holds')
  t('3.1 enum 識別欄位沒寫 each', [...en, must('send'), c3], 'fails')
  // 不是識別欄位的文字參數：assign(who) 沒寫 each，只保證有人被指派
  const as = [noun('cur', opt(T), { initial: null }), noun('who', T), noun('p', T), op('assign', ['who'], ok(['cur'])), eff('assign', { cur: N('who') })]
  t('3.1 文字參數保證有人', [...as, must('assign'), claim({ kind: 'eventually', when: L(true), assert: o('isPresent', N('cur')) })], 'holds')
  t('3.1 文字參數不保證每個人', [...as, must('assign'), claim({ kind: 'eventually', for: ['p'], when: L(true), assert: hap('assign', 'ok', { who: N('p') }) })], 'fails')
  // 寫 each: who：每一個可能的人最後都會被指派
  t('3.1 文字參數寫 each', [...as, must('assign', { each: ['who'] }), claim({ kind: 'eventually', for: ['p'], when: L(true), assert: hap('assign', 'ok', { who: N('p') }) })], 'holds')
  // 可是「有一天不再指派 a 以外的人」的反例要繞圈做完無限多個名字，寫不成一圈 → 不能算確定
  t('3.1 每一個可能的名字都要做', [...as, must('assign', { each: ['who'] }), claim({ kind: 'eventually', when: L(true), assert: L(false) })], 'unfinished')
  // 資料裡沒有的訂單本來就做不到，不受影響：注意 a 送過就做不到 → 之後可以停住
  const tx = [noun('orders', list('no', { no: T, sent: B }), { initial: [{ no: 'a', sent: false }] }), noun('id', T), op('send', ['id'], ok(['orders']), no()), cond('send', some('orders', all(eq(F('no'), N('id')), not(F('sent'))))), eff('send', { orders: change({ sent: L(true) }, eq(F('no'), N('id'))) }), must('send', { each: ['id'] })]
  t('3.1 資料裡沒有的做不到', [...tx, claim({ kind: 'eventually', when: L(true), assert: L(false) })], 'fails')
  t('3.1 資料裡有的會做', [...tx, claim({ kind: 'eventually', when: L(true), assert: { op: 'forall', list: 'orders', as: 'r', holds: F('sent') } })], 'holds')
}

// ═══ §3.2 做得到、做了、有機會；§3.4 公平 ═══
{
  // 斷斷續續：net 隨時會斷，一直不是「一直做得到」→ 不保證
  const net = noun('net', B, { outside: 'free', initial: true })
  const s = [net, noun('d', B, { initial: false }), op('go', [], ok(['d']), no()), cond('go', N('net')), eff('go', { d: L(true) })]
  t('3.4 斷斷續續', [...s, must('go'), claim({ kind: 'eventually', when: L(true), assert: N('d') })], 'fails')
  t('3.4 網路不會斷', [...s.map(b => b.data.key === 'net' ? noun('net', B, { initial: true }) : b), must('go'), claim({ kind: 'eventually', when: L(true), assert: N('d') })], 'holds')
  // 做得到包括「有改東西的失敗」：只有 no 而 no 有 changes → 也保證會做
  t('3.2 有改東西的失敗算做得到', [noun('d', B, { initial: false }), op('go', [], ok(), no({ changes: ['d'] })), cond('go', L(false)), eff('go', { d: L(true) }, 'no'), must('go'), claim({ kind: 'eventually', when: L(true), assert: N('d') })], 'holds')
  t('3.2 沒改東西的失敗不算', [noun('d', B, { initial: false }), op('go', [], ok(), no()), cond('go', L(false)), must('go'), claim({ kind: 'eventually', when: L(true), assert: hap('go') })], 'fails')

  // 有機會：try 可能成功（ok）或外部失敗（down）。只保證會試 → 可以一直失敗
  const env = { key: 'down', kind: 'failure', source: 'environment', changes: [] }
  const tr = [noun('d', B, { initial: false }), op('try', [], ok(['d']), no(), env), cond('try', not(N('d'))), eff('try', { d: L(true) })]
  const c = claim({ kind: 'eventually', when: L(true), assert: N('d') })
  t('3.4 只保證會試', [...tr, must('try'), c], 'fails')
  t('3.4 只保證有機會時會成功', [...tr, must('try', { outcome: 'ok' }), c], 'fails') // 沒有人保證會去試：停住
  t('3.4 兩條都有', [...tr, must('try'), must('try', { outcome: 'ok' }), c], 'holds')
  // assert 一直是不知道（沒有值拿去比較）；一直成功的走法是公平的 → 不能說成立
  t('3.4 一直成功也公平，assert 不知道', [noun('z', opt(int(0, 1)), { initial: null }), op('try', [], ok(), env), must('try'), must('try', { outcome: 'ok' }), claim({ kind: 'eventually', when: L(true), assert: eq(N('z'), L(0)) })], 'unfinished')
  // 次數用完之後選到別的結果，就沒有機會：tries 3 次後 → give
  const lim = [noun('d', B, { initial: false }), noun('k', int(0, 2), { initial: '0' }), op('try', [], ok(['d']), { key: 'give', kind: 'failure', changes: [] }, { ...env, changes: ['k'] }), cond('try', o('lt', N('k'), L(2)), 'give'), eff('try', { d: L(true) }), eff('try', { k: o('add', N('k'), L(1)) }, 'down')]
  t('3.2 次數用完就沒有機會', [...lim, must('try'), must('try', { outcome: 'ok' }), c], 'fails') // k=2 之後選到 give：沒改東西的失敗，做不到，也沒有機會 → 停住是公平的
}

// ═══ §3.3、§4、§5.2 時間 ═══
{
  const now = noun('now', I, { outside: 'increasing' }), since = noun('since', opt(I), { initial: null })
  const age = o('sub', N('now'), N('since')), on = o('isPresent', N('since'))
  const le = d => claim({ kind: 'invariant', assert: any(not(on), o('lte', age, D(d))) })
  const enq = [now, since, op('enq', [], ok(['since']), no()), cond('enq', not(on)), eff('enq', { since: N('now') })]
  const run = [op('run', [], ok(['since']), no()), cond('run', on), eff('run', { since: { absent: true } })]
  const h = { tickSeconds: 1800 }
  t('4 時間會往前走', [...enq, ...run, le('PT1H')], { v: 'fails', len: 2 }, h)
  t('3.3 within 擋住時間', [...enq, ...run, must('run', { within: 'PT1H' }), le('PT1H')], 'holds', h)
  // 剛好滿 1 小時走得到
  t('3.3 剛好滿期限走得到', [...enq, ...run, must('run', { within: 'PT1H' }), claim({ kind: 'invariant', assert: any(not(on), o('lt', age, D('PT1H'))) })], { v: 'fails', len: 2 }, h)
  // 沒寫 within 的保證不擋時間
  t('3.3 沒寫 within 不擋', [...enq, ...run, must('run'), le('PT1H')], 'fails', h)
  t('3.4 沒寫 within 最後會做', [...enq, ...run, must('run'), claim({ kind: 'eventually', when: on, assert: not(on) })], 'holds', h)
  t('3.4 沒人保證，時間一直走', [...enq, ...run, claim({ kind: 'eventually', when: on, assert: not(on) })], 'fails', h)
  // 主張要和時間有關：since 永遠不會晚於現在，走不到，但不能靠格子說。
  t('5.2 有時間時走不到是沒有查完', [...enq, claim({ kind: 'reachability', assert: all(on, o('gt', N('since'), N('now'))) })], 'unfinished', h)
  // 答案改了（原本是沒有查完）：主張什麼都沒讀，有關的名詞裡沒有「現在」，所以和時間無關，走不到就是確定的（§5.3 reachability 那一列、§6）
  t('5.2 主張和時間無關時走不到是確定的', [...enq, claim({ kind: 'reachability', assert: L(false) })], 'fails', h)
  t('5.2 有時間時沒有路是沒有查完', [...enq, claim({ kind: 'recoverability', when: on, assert: not(on) })], 'unfinished', h)
  // 現在列在參數裡也永遠是目前的時間：存下來的不會是別的時間
  t('1.1 現在當參數', [now, since, op('enq', ['now'], ok(['since'])), eff('enq', { since: N('now') }), claim({ kind: 'invariant', assert: any(not(hap('enq')), eq(N('since'), N('now'))) })], 'holds', h)

  // 只寫 within 是「試過」：外部失敗也算試過，所以時間可以一直走。加 outcome 是「成功」
  const run2 = [op('run', [], ok(['since']), no(), { key: 'down', kind: 'failure', source: 'environment', changes: [] }), cond('run', on), eff('run', { since: { absent: true } })]
  t('3.3 只寫 within 是試過', [...enq, ...run2, must('run', { within: 'PT1H' }), le('PT1H')], 'fails', h)
  t('3.3 within 加 outcome 是成功', [...enq, ...run2, must('run', { within: 'PT1H', outcome: 'ok' }), le('PT1H')], 'holds', h)
  t('3.3 只寫 within 最後不一定成功', [...enq, ...run2, must('run', { within: 'PT1H' }), claim({ kind: 'eventually', when: on, assert: not(on) })], 'fails', h)
  t('3.3 within 加 outcome 最後會成功', [...enq, ...run2, must('run', { within: 'PT1H', outcome: 'ok' }), claim({ kind: 'eventually', when: on, assert: not(on) })], 'holds', h)
  // 只寫 within 時，至少會試：連續 1 小時沒有任何一次 run 是走不到的（用 last 記上次試的時間）
  // 斷斷續續：中間做不到就重新計時（同一刻斷線再連回來）
  const net = noun('net', B, { outside: 'free', initial: true })
  const run3 = [net, op('run', [], ok(['since']), no()), cond('run', all(on, N('net'))), eff('run', { since: { absent: true } })]
  t('3.3 中間做不到重新計時', [...enq, ...run3, must('run', { within: 'PT1H' }), le('PT1H')], 'fails', h)

  // 文字的例子：最多試 3 次、每次 15 分鐘內，再加轉人工 15 分鐘 → 60 分鐘夠，45 分鐘不夠
  const k = lc('k', 'k0', { k0: { f: 'k1' }, k1: { f: 'k2' }, k2: { f: 'k3' }, k3: {} })
  const left = st('k', 'k0', 'k1', 'k2')
  const three = [...enq.slice(0, 2), noun('done', B, { initial: false }), k,
    op('enq', [], ok(['since']), no()), cond('enq', not(on)), eff('enq', { since: N('now') }),
    op('try', [], ok(['done']), no(), { key: 'down', kind: 'failure', source: 'environment', changes: [], events: [{ lifecycleId: 'k', event: 'f', whenUnavailable: 'no' }] }),
    cond('try', all(on, not(N('done')), left)), eff('try', { done: L(true) }),
    op('esc', [], ok(['done']), no()), cond('esc', all(on, not(N('done')), st('k', 'k3'))), eff('esc', { done: L(true) }),
    must('try', { within: 'PT15M' }), must('esc', { within: 'PT15M' })]
  const by = d => claim({ kind: 'invariant', assert: any(not(on), N('done'), o('lte', age, D(d))) })
  t('3.3 三次加轉人工要 60 分鐘', [...three, by('PT60M')], 'holds', { tickSeconds: 900 })
  t('3.3 45 分鐘不夠', [...three, by('PT45M')], 'fails', { tickSeconds: 900 })
  t('3.3 60 分鐘，細一點的格子', [...three, by('PT60M')], 'holds', { tickSeconds: 450 })

  // §5.2 的例子：每次要晚於上一次、開始後 1 小時內，最多 3 次？20 分鐘一格成立，10 分鐘一格不成立
  const last = noun('last', opt(I), { initial: null }), n = noun('n', int(0, 9), { initial: '0' })
  const retry = [...enq.slice(0, 2), last, n, op('enq', [], ok(['since', 'last']), no()), cond('enq', not(on)), eff('enq', { since: N('now'), last: N('now') }),
    op('retry', [], ok(['last', 'n']), no()), cond('retry', all(on, o('gt', N('now'), N('last')), o('lte', age, D('PT1H')))), eff('retry', { last: N('now'), n: o('add', N('n'), L(1)) }),
    claim({ kind: 'invariant', assert: o('lte', N('n'), L(3)) })]
  t('5.2 20 分鐘一格沒有反例，細一倍的有', retry, { v: 'fails', len: 9 }, { tickSeconds: 1200 })
  t('5.2 10 分鐘一格不成立', retry, { v: 'fails', len: 9 }, { tickSeconds: 600 })
  // 兩個存下來的時間點互相比較：last 不會早於 since（先 enq 再 retry），過很久也一樣
  t('4 兩個時間點互相比', [...retry.slice(0, -1), claim({ kind: 'invariant', assert: any(not(on), o('gte', N('last'), N('since'))) })], 'holds', { tickSeconds: 1200 })
  // 每一件事各自計時：清單兩筆，handle 各自 1 小時內。刪掉再用同一個編號建立，重新計時
  const first = noun('first', opt(I), { initial: null }), items = noun('items', list('id', { id: T }), { initial: [] }), ref = noun('it', { type: 'ref', list: 'items' })
  const mk = [now, first, items, ref, noun('done', B, { initial: false }),
    op('mk', [], ok(['items', 'first']), no()), cond('mk', all(eq(count('items'), L(0)), not(o('isPresent', N('first'))))), eff('mk', { items: add({ id: L('a') }), first: N('now') }),
    op('fix', ['it'], ok(['done'])), eff('fix', { done: L(true) }), must('fix', { within: 'PT1H', each: ['it'] }),
    claim({ kind: 'invariant', assert: any(N('done'), not(o('isPresent', N('first'))), o('lte', o('sub', N('now'), N('first')), D('PT1H'))) })]
  t('3.1 每一筆各自計時', mk, 'holds', h)
  t('3.1 刪掉再建立重新計時', [...mk, op('rm', ['it'], ok(['items'])), eff('rm', { items: remove(eq(F('id'), N('it'))) }), op('re', [], ok(['items']), no()), cond('re', all(eq(count('items'), L(0)), o('isPresent', N('first')))), eff('re', { items: add({ id: L('a') }) })], 'fails', h)
  // each 的期限：兩筆固定的，一直 fix 別的那一筆不會讓這一筆重新計時
  const two = [now, noun('t0', opt(I), { initial: null }), noun('items', list('id', { id: T, ok: B }), { initial: [{ id: 'a', ok: false }, { id: 'b', ok: false }] }), ref,
    op('start', [], ok(['t0']), no()), cond('start', not(o('isPresent', N('t0')))), eff('start', { t0: N('now') }),
    op('fix', ['it'], ok(['items']), no()), cond('fix', o('isPresent', N('t0'))), eff('fix', { items: change({ ok: L(true) }, eq(F('id'), N('it'))) })]
  const c2 = claim({ kind: 'invariant', assert: any(not(o('isPresent', N('t0'))), o('lte', o('sub', N('now'), N('t0')), D('PT1H')), some('items', all(eq(F('id'), L('b')), F('ok')))) })
  t('3.3 within 加 each', [...two, must('fix', { within: 'PT1H', each: ['it'] }), c2], 'holds', h)
  t('3.3 within 沒寫 each', [...two, must('fix', { within: 'PT1H' }), c2], 'fails', h)

  // 重放：時間越過期限、loop 不能是空的、停住沒有這一步
  const g = [...enq, ...run, must('run', { within: 'PT1H' }), claim({ kind: 'eventually', when: on, assert: not(on) })]
  const start = { nouns: { now: 0, since: null }, for: {} }, E0 = { kind: 'call', operation: 'enq', params: {}, choices: {}, outcome: 'ok' }
  rp('重放：時間越過期限', g, { start, steps: [E0], loop: [{ kind: 'time', ticks: 3 }] }, false, 1800)
  rp('重放：一格一格也擋', g, { start, steps: [E0], loop: [{ kind: 'time', ticks: 1 }] }, false, 1800)
  const g2 = [...enq, ...run, claim({ kind: 'eventually', when: on, assert: not(on) })]
  rp('重放：沒有期限就可以', g2, { start, steps: [E0], loop: [{ kind: 'time', ticks: 1 }] }, true, 1800)
  rp('重放：有時間的規格 loop 不能空', g2, { start, steps: [E0], loop: [] }, false, 1800)
  rp('重放：有時間的規格沒有 idle', g2, { start, steps: [E0, { kind: 'idle' }], loop: [{ kind: 'time', ticks: 1 }] }, false, 1800)
  rp('重放：不公平（沒寫 within 的保證）', [...enq, ...run, must('run'), claim({ kind: 'eventually', when: on, assert: not(on) })], { start, steps: [E0], loop: [{ kind: 'time', ticks: 1 }] }, false, 1800)
}

// ═══ §5.1 超出 N 筆 ═══
{
  // 文字的例子：退款一直會去試，失敗在紀錄新增一筆，沒有上限。不能說成立
  const log = noun('log', list(undefined, { n: int(0, 0) }), { initial: [] }), done = noun('done', B, { initial: false })
  const ref = [log, done, op('refund', [], ok(['done']), no(), { key: 'down', kind: 'failure', source: 'environment', changes: ['log'] }), cond('refund', not(N('done'))), eff('refund', { done: L(true) }), eff('refund', { log: add({ n: L(0) }) }, 'down'), must('refund')]
  const c = claim({ kind: 'eventually', when: L(true), assert: N('done') })
  t('5.1 保證的事會超出 N 筆', [...ref, c], 'unfinished')
  t('5.1 保證成功就成立', [...ref, must('refund', { outcome: 'ok' }), c], 'unfinished') // 「公平的兩種保證都不再要求它」，所以照字面也說不出成立
  // 有上限就查得完：失敗滿 1 次之後不再新增（用清單筆數擋），外部失敗在條件不通過時只是可能，所以加在 ok 之前
  // 期限：每小時一定要新增一筆，N=2 時不能說「時間走不過 3 小時」
  const now = noun('now', I, { outside: 'increasing' }), t0 = noun('t0', opt(I), { initial: null }), on = o('isPresent', N('t0'))
  const beat = [now, t0, log, op('start', [], ok(['t0']), no()), cond('start', not(on)), eff('start', { t0: N('now') }), op('beat', [], ok(['log'])), eff('beat', { log: add({ n: L(0) }) }), must('beat', { within: 'PT1H' })]
  t('5.1 期限不擋超出 N 筆的', [...beat, claim({ kind: 'invariant', assert: any(not(on), o('lte', o('sub', N('now'), N('t0')), D('PT3H'))) })], 'unfinished', { tickSeconds: 3600 })
  // 沒有保證時，清單到 N 為止照樣成立（只是限定）
  t('5.1 N 筆以內成立', [log, op('a', [], ok(['log'])), eff('a', { log: add({ n: L(0) }) }), claim({ kind: 'invariant', assert: o('lte', count('log'), L(2)) })], 'unfinished') // 第四版：2 = 2 的時候清單已經滿了，放不下錯的那一筆（原本是 holds）
  t('5.1 N=3 就不成立', [log, op('a', [], ok(['log'])), eff('a', { log: add({ n: L(0) }) }), claim({ kind: 'invariant', assert: o('lte', count('log'), L(2)) })], { v: 'fails', len: 3 }, { size: 3 })
  t('5.1 被 N 切掉時走不到不是確定的', [log, op('a', [], ok(['log'])), eff('a', { log: add({ n: L(0) }) }), claim({ kind: 'reachability', assert: eq(count('log'), L(3)) })], 'unfinished')
  t('起始值超過 N 筆，N 用起始筆數', [noun('log', list(undefined, { n: int(0, 0) }), { initial: [{ n: '0' }, { n: '0' }, { n: '0' }] }), claim({ kind: 'invariant', assert: L(true) })], 'holds')
}

// ═══ §3.1、§3.4 名字會換的時候 ═══
{
  // 每次開一張新的（fresh），處理它：成功 → done，外部失敗 → 刪掉。每一張只有一次機會，所以每一件事都公平，done 可以永遠不成立
  const items = noun('items', list('id', { id: T }), { initial: [] }), done = noun('done', B, { initial: false }), it = noun('it', { type: 'ref', list: 'items' })
  const work = [items, done, it, op('work', ['it'], ok(['done']), { key: 'drop', kind: 'failure', source: 'environment', changes: ['items'] }), eff('work', { done: L(true) }), eff('work', { items: remove(eq(F('id'), N('it'))) }, 'drop'), must('work', { each: ['it'] }), must('work', { each: ['it'], outcome: 'ok' }), must('open'), claim({ kind: 'eventually', when: L(true), assert: N('done') })]
  const fresh = [noun('nid', T), op('open', [], ok(['items'], { choices: [{ noun: 'nid', fresh: true }] }), no()), cond('open', eq(count('items'), L(0))), eff('open', { items: add({ id: N('nid') }) })]
  t('3.4 每張新的只有一次機會', [...work, ...fresh], 'fails', { size: 1 })
  // 一直是同一個編號 a：「值相同就是同一件事」，有機會無限多次 → 一定會成功
  const fixed = [op('open', [], ok(['items']), no()), cond('open', eq(count('items'), L(0))), eff('open', { items: add({ id: L('a') }) })]
  t('3.4 同一個編號重新建立還是同一件事', [...work, ...fixed], 'holds', { size: 1 })
  // 沒寫 each 的 outcome：整個操作一件事，機會無限多次 → 會成功
  t('3.4 outcome 沒寫 each 是整個操作', [...work.filter(b => !(b.data.anchors?.[0].each && b.data.anchors[0].outcome)), must('work', { outcome: 'ok' }), ...fresh], 'holds', { size: 1 })
  // 重放：反例裡每圈都寫同一個 nid，重放自己換成沒用過的
  const batch = [...work, ...fresh], start = { nouns: { items: [], done: false }, for: {} }
  const open = x => ({ kind: 'call', operation: 'open', params: {}, choices: { nid: x }, outcome: 'ok' }), drop = x => ({ kind: 'call', operation: 'work', params: { it: x }, choices: {}, outcome: 'drop' })
  rp('重放：圈裡重複的 fresh 名字自己換', batch, { start, steps: [], loop: [open('zz'), drop('zz')] }, true)
  // 圈的頭尾名字不同（換個名字才一樣）
  rp('重放：換個名字才一樣的圈', batch, { start, steps: [open('u')], loop: [drop('u'), open('w')] }, true)
  rp('重放：同一個編號就不公平', [...work, ...fixed], { start, steps: [], loop: [{ kind: 'call', operation: 'open', params: {}, choices: {}, outcome: 'ok' }, { kind: 'call', operation: 'work', params: { it: 'a' }, choices: {}, outcome: 'drop' }] }, false)
  rp('重放：停住不公平（open 做得到）', batch, { start, steps: [], loop: [] }, false)
  rp('重放：起始清單要是 initial', batch, { start: { nouns: { items: [{ id: 'q' }], done: false }, for: {} }, steps: [], loop: [] }, false)
  rp('重放：ref 參數不在清單裡', batch, { start, steps: [drop('q')], loop: [] }, false)
}

// ═══ 限定：數字、預算、名字的先後 ═══
{
  const amt = noun('amt', int('0')), d = noun('d', B, { initial: false })
  const pay = [amt, d, op('pay', ['amt'], ok(['d']), no()), cond('pay', o('gte', N('amt'), L(1000))), eff('pay', { d: L(true) }), must('pay')]
  // 只試 0–3 都做不到，但 1000 做得到 → 停住不是確定的反例
  t('5.1 做不到要真的做不到', [...pay, claim({ kind: 'eventually', when: L(true), assert: N('d') })], 'unfinished')
  t('5.1 試得到 1000 就成立', [...pay, claim({ kind: 'eventually', when: L(true), assert: N('d') })], 'holds', { numbers: { amt: [999, 1000, 1001] } })
  t('5.1 數字沒試完走不到', [...pay, claim({ kind: 'reachability', assert: N('d') })], 'unfinished')
  t('5.1 numbers', [...pay, claim({ kind: 'reachability', assert: N('d') })], { v: 'holds', len: 1 }, { numbers: { amt: [1000] } })
  const cnt = [noun('n', int('0'), { initial: '0' }), op('i', [], ok(['n'])), eff('i', { n: o('add', N('n'), L(1)) })]
  t('預算用完', [...cnt, claim({ kind: 'invariant', assert: o('gte', N('n'), L(0)) })], { v: 'unfinished', complete: false }, { maxStates: 50, noCounterCap: true })
  t('次數封頂就看得完', [...cnt, claim({ kind: 'invariant', assert: o('gte', N('n'), L(0)) })], { v: 'holds', complete: true }, { maxStates: 50 })
  t('預算用完但找到反例', [...cnt, claim({ kind: 'invariant', assert: o('lt', N('n'), L(5)) })], { v: 'fails', len: 5 }, { maxStates: 50 })
  // 名字拿來比先後：限定，走不到不是確定的
  t('5.1 名字比先後是限定', [noun('w', T), op('s', ['w'], ok(), no()), cond('s', o('gt', N('w'), L('zzzz'))), claim({ kind: 'reachability', assert: hap('s', 'ok') })], 'unfinished')
  // each 列了沒有試完的整數：還有別的數字一直做得到，不能算確定的反例
  t('3.1 each 是沒試完的整數', [amt, op('p', ['amt'], ok()), must('p', { each: ['amt'] }), claim({ kind: 'eventually', when: L(true), assert: L(false) })], 'unfinished')
}

// ═══ 重放的反面例子 ═══
{
  const n = noun('n', int(0, 2), { initial: '0' }), free = noun('fr', B, { outside: 'free', initial: false }), fx = noun('fx', int(0, 5), { outside: 'fixed' })
  const L1 = lc('l', 's', { s: { e: 't' }, t: {} })
  const s = [n, free, fx, L1, noun('v', int(0, 2)), op('set', ['v'], ok(['n']), no()), cond('set', o('gt', N('v'), N('n'))), eff('set', { n: N('v') })]
  const inv = [...s, claim({ kind: 'invariant', assert: eq(N('n'), L(0)) })], start = { nouns: { n: 0, fr: false, fx: 3 }, for: {} }
  const set = (v, outcome = 'ok') => ({ kind: 'call', operation: 'set', params: { v }, choices: {}, outcome })
  rp('重放：對的', inv, { start, steps: [set(2)] }, true)
  rp('重放：結果不對', inv, { start, steps: [set(0)] }, false)
  rp('重放：主張其實成立', inv, { start, steps: [set(0, 'no')] }, false)
  rp('重放：參數不合型別', inv, { start, steps: [set(9)] }, false)
  rp('重放：起點不合型別', inv, { start: { nouns: { n: 0, fr: false, fx: 7 }, for: {} }, steps: [set(2)] }, false)
  rp('重放：起點不是 initial', inv, { start: { nouns: { n: 1, fr: false, fx: 3 }, for: {} }, steps: [] }, false)
  rp('重放：改 fixed', inv, { start, steps: [{ kind: 'change', noun: 'fx', value: 1 }, set(1)] }, false)
  rp('重放：free 要變成另一個值', inv, { start, steps: [{ kind: 'change', noun: 'fr', value: false }, set(1)] }, false)
  rp('重放：事件和 free', inv, { start, steps: [{ kind: 'event', lifecycleId: 'l', event: 'e' }, { kind: 'change', noun: 'fr', value: true }, set(1)] }, true)
  rp('重放：事件不可用', inv, { start, steps: [{ kind: 'event', lifecycleId: 'l', event: 'e' }, { kind: 'event', lifecycleId: 'l', event: 'e' }, set(1)] }, false)
  const rec = [...s, claim({ kind: 'recoverability', when: eq(N('n'), L(1)), assert: eq(N('n'), L(2)) })]
  rp('重放：recoverability 其實到得了', rec, { start, steps: [set(1)] }, false)
  rp('重放：recoverability 到不了', [...s, claim({ kind: 'recoverability', when: eq(N('n'), L(1)), assert: eq(N('n'), L(0)) })], { start, steps: [set(1)] }, true)
  const ev = [...s, claim({ kind: 'eventually', when: eq(N('n'), L(1)), assert: eq(N('n'), L(2)) })]
  rp('重放：eventually 停住', ev, { start, steps: [set(1)], loop: [] }, true)
  rp('重放：eventually 沒有 loop', ev, { start, steps: [set(1)] }, false)
  rp('重放：when 沒有成立過', ev, { start, steps: [], loop: [] }, false)
  rp('重放：圈裡回不到原來', ev, { start, steps: [], loop: [set(1)] }, false)
  rp('重放：圈裡 assert 成立', ev, { start, steps: [set(1)], loop: [set(2)] }, false)
  const items = noun('items', list('id', { id: T }), { initial: [{ id: 'a' }] })
  const mk = [items, noun('x', T), op('mk', [], ok(['items'], { choices: [{ noun: 'x', fresh: true }] })), eff('mk', { items: add({ id: N('x') }) }), claim({ kind: 'invariant', assert: o('lt', count('items'), L(3)) })]
  const m = x => ({ kind: 'call', operation: 'mk', params: {}, choices: { x }, outcome: 'ok' }), st0 = { nouns: { items: [{ id: 'a' }] }, for: {} }
  rp('重放：fresh', mk, { start: st0, steps: [m('b'), m('c')] }, true)
  rp('重放：fresh 重複時自己換', mk, { start: st0, steps: [m('b'), m('b')] }, true)
  rp('重放：fresh 不能是規格寫的名字', mk, { start: st0, steps: [m('a'), m('c')] }, false)
}

// ═══ 定案後改的規則 ═══
{
  const now = noun('now', I, { outside: 'increasing' }), t0 = noun('t0', opt(I), { initial: null }), on = o('isPresent', N('t0')), age = o('sub', N('now'), N('t0'))
  const go = [now, t0, op('go', [], ok(['t0']), no()), cond('go', not(on)), eff('go', { t0: N('now') })]
  const h = { tickSeconds: 3600 }, H = n => D(`PT${n}H`)
  const between = (lo, hi) => all(on, o('gt', age, H(lo)), o('lt', age, H(hi)))
  // §1.3：經過的每一刻都是時刻，1–2 小時之間一定會經過
  t('1.3 時間不會跳過窗口', [...go, claim({ kind: 'eventually', when: hap('go', 'ok'), assert: all(on, o('gte', age, H(1)), o('lt', age, H(2))) })], 'holds', h)
  // §5.2：窗口剛好夾在兩格中間（開區間），格子上看不到，要看中間一點
  const gap = [...go, claim({ kind: 'eventually', when: hap('go', 'ok'), assert: between(1, 2) })]
  t('5.2 只在兩格中間成立', gap, 'holds', h)
  t('5.2 只在兩格中間不成立', [...go, claim({ kind: 'invariant', assert: not(between(1, 2)) })], { v: 'fails', len: 2 }, h)
  const G = { kind: 'call', operation: 'go', params: {}, choices: {}, outcome: 'ok' }, start = { nouns: { now: 0, t0: null }, for: {} }
  rp('重放：跳過中間的窗口不算反例', gap, { start, steps: [G, { kind: 'time', ticks: 2 }], loop: [{ kind: 'time', ticks: 1 }] }, false, 3600)
  // 窗口之後才開始看就可以：when 是 age ≥ 2h
  rp('重放：窗口之後的 when', [...go, claim({ kind: 'eventually', when: all(on, o('gte', age, H(2))), assert: between(1, 2) })], { start, steps: [G, { kind: 'time', ticks: 2 }], loop: [{ kind: 'time', ticks: 1 }] }, true, 3600)
  // until 只在中間成立
  const ab = u => claim({ kind: 'absence', after: hap('go', 'ok'), ...(u ? { until: between(1, 2) } : {}), never: all(on, o('gte', age, H(2))) })
  t('5.2 until 只在中間成立', [...go, ab(true)], { v: 'holds', vacuous: false }, h)
  t('5.2 沒有 until', [...go, ab(false)], { v: 'fails', len: 2 }, h)
  rp('重放：until 只在中間成立', [...go, ab(true)], { start, steps: [G, { kind: 'time', ticks: 2 }] }, false, 3600)

  // 期限從做得到的那一刻起算：1 小時之後（不含）才做得到，一小時內要做 → 2 小時那一刻擋住
  const run = w => [...go, op('run', [], ok(['t0']), no()), cond('run', all(on, w)), eff('run', { t0: { absent: true } }), must('run', { within: 'PT1H' })]
  const le = n => claim({ kind: 'invariant', assert: any(not(on), o('lte', age, H(n))) })
  t('3.3 開區間起算', [...run(o('gt', age, H(1))), le(2)], 'holds', h)
  t('3.3 開區間起算，剛好走得到 2 小時', [...run(o('gt', age, H(1))), claim({ kind: 'invariant', assert: any(not(on), o('lt', age, H(2))) })], 'fails', h)
  // 只有剛好 1 小時那一刻做不到：重新計時，所以走得到 2 小時、走不過 2 小時（期限 1 小時：[0,1) 還沒滿，(1,2] 滿）
  t('3.3 中間有一刻做不到', [...run(o('neq', age, H(1))), le(1)], 'fails', h)
  t('3.3 中間有一刻做不到，之後照算', [...run(o('neq', age, H(1))), le(2)], 'holds', h)

  // §5.3 主張和時間無關：只有期限、沒有東西讀現在的時間 → 走不到可以是確定的
  const d = noun('d', B, { initial: false })
  t('5.3 主張和時間無關', [d, op('a', [], ok(['d'])), eff('a', { d: L(false) }), must('a', { within: 'PT1H' }), claim({ kind: 'reachability', assert: N('d') })], 'fails', h) // 「只看一份」拿掉了：寫明是整個系統一份、沒有別的限定，走不到就是確定的
  t('5.3 有 now 但是沒有人讀', [now, d, op('a', [], ok(['d'])), eff('a', { d: L(false) }), claim({ kind: 'recoverability', when: not(N('d')), assert: N('d') })], 'fails', h) // 「只看一份」拿掉了：寫明是整個系統一份、沒有別的限定，走不到就是確定的
  // 只有清單、只有期限、沒有人讀現在 → 走不到是確定的；有人讀現在就不是
  const its = noun('its', list('id', { id: T, k: B }), { initial: [{ id: 'a', k: false }] }), poke = [its, op('a', [], ok(['its'])), eff('a', { its: change({ k: L(false) }) }), must('a', { within: 'PT1H' })]
  t('5.3 只有清單、和時間無關', [...poke, claim({ kind: 'reachability', assert: some('its', F('k')) })], 'fails', h)
  t('5.3 只有清單、有人讀現在', [now, ...poke, claim({ kind: 'reachability', assert: all(some('its', F('k')), eq(N('now'), N('now'))) })], 'unfinished', h)
  // 期間當參數：一律不知道
  t('5.1 期間參數是不知道', [noun('len', { type: 'duration' }), noun('kept', opt({ type: 'duration' }), { initial: null }), op('s', ['len'], ok(['kept'])), eff('s', { kept: N('len') }), claim({ kind: 'invariant', assert: any(not(o('isPresent', N('kept'))), o('lte', N('kept'), H(1))) })], 'unfinished')
}
{
  const n = noun('n', int(0, 1), { initial: '1' })
  // §1.4 (2)：兩份都不可用，只有一份寫了 whenUnavailable → 不知道
  const A = lc('A', 's', { s: {}, z: { e: 's' } }), C = lc('C', 's', { s: {}, z: { e: 's' } })
  const two = w => [A, C, op('m', [], ok([], { events: [{ lifecycleId: 'A', event: 'e', whenUnavailable: 'no' }, { lifecycleId: 'C', event: 'e', ...w }] }), no()), claim({ kind: 'invariant', assert: st('A', 's') })]
  t('1.4 有一個沒寫 whenUnavailable', two({}), 'unfinished')
  t('1.4 都寫了', two({ whenUnavailable: 'no' }), 'holds')
  // 同一份裡第一個停住，後面的不看：後面的沒寫 whenUnavailable 也沒關係
  t('1.4 停住之後的不看', [A, op('m', [], ok([], { events: [{ lifecycleId: 'A', event: 'e', whenUnavailable: 'no' }, { lifecycleId: 'A', event: 'e' }] }), no()), claim({ kind: 'invariant', assert: st('A', 's') })], 'holds')
  // §1.5：不合型別的那一步只是可能，剛做的事也不知道
  const bad = [n, op('a', [], ok(['n'])), eff('a', { n: o('add', N('n'), L(1)) })]
  t('1.5 不合型別的那一步只是可能', [...bad, claim({ kind: 'invariant', assert: not(hap('a', 'ok')) })], 'unfinished')
  t('1.5 之後剛做的事也不知道', [...bad, op('b', [], ok(), no()), cond('b', L(false)), claim({ kind: 'invariant', assert: not(hap('b', 'ok')) })], 'unfinished')
  rp('重放：不合型別的步驟不確定', [...bad, claim({ kind: 'invariant', assert: not(hap('a', 'ok')) })], { start: { nouns: { n: 1 }, for: {} }, steps: [{ kind: 'call', operation: 'a', params: {}, choices: {}, outcome: 'ok' }] }, false)
  // §5.1：超出 N 筆先算超出範圍，不看重複。N=1 時第二次加同一個編號只是出了範圍；N=2 時是識別值重複
  const items = noun('items', list('id', { id: E('x', 'y') }), { initial: [] }), dup = [items, op('a', [], ok(['items'])), eff('a', { items: add({ id: { literal: { type: 'enum', value: 'x' } } }) }), claim({ kind: 'invariant', assert: o('lte', count('items'), L(1)) })]
  t('5.1 先算超出範圍，門檻放不下一筆', dup, 'unfinished', { size: 1 }) // 第四版：1 = 1 時清單滿了（原本是 holds）
  const all1 = [...dup.slice(0, -1), claim({ kind: 'invariant', assert: { op: 'forall', list: 'items', as: 'r', holds: eq(F('id'), { literal: { type: 'enum', value: 'x' } }) } })]
  t('5.1 先算超出範圍', all1, 'unfinished', { size: 1 }) // 被擋的那一步做完是重複的編號，不合型別、不知道會變成什麼，所以不能說成立（D587 (10)）
  t('5.1 先算超出範圍，N 夠大就是重複', all1, 'unfinished', { size: 2 })
  t('5.1 N 夠大就是重複', dup, 'unfinished', { size: 2 })
  // N 從起始清單的筆數開始：起始 3 筆、給 N=2 → 用 3
  const log = noun('log', list(undefined, { n: int(0, 0) }), { initial: [{ n: '0' }, { n: '0' }, { n: '0' }] })
  t('5.1 N 從起始筆數開始', [log, op('a', [], ok(['log'])), eff('a', { log: add({ n: L(0) }) }), claim({ kind: 'invariant', assert: eq(count('log'), L(3)) })], { v: 'fails', len: 1 }) // 第四版：至少比起始多一筆，用 4 筆，新增一次就看得到（原本用 3 筆、是 holds）
}
{
  // §1.2、§5.3 起點是猜的：沒有確定的反例，也沒有確定的走得到
  const g = [noun('n', int(0, 1)), op('z', [], ok(['n'])), eff('z', { n: N('n') })]
  t('1.2 猜的起點：invariant', [...g, claim({ kind: 'invariant', assert: o('lt', N('n'), L(1)) })], { v: 'unfinished', given: 'fails' })
  t('1.2 猜的起點：eventually', [...g, claim({ kind: 'eventually', when: L(true), assert: o('lt', N('n'), L(1)) })], { v: 'unfinished', given: 'fails' })
  t('1.2 猜的起點：recoverability', [...g, claim({ kind: 'recoverability', when: L(true), assert: o('lt', N('n'), L(1)) })], { v: 'unfinished', given: 'fails' }) // 「只看一份」拿掉了：寫明是整個系統一份、沒有別的限定，走不到就是確定的
  t('1.2 猜的起點：absence', [...g, claim({ kind: 'absence', after: hap('z'), never: eq(N('n'), L(1)) })], { v: 'unfinished', given: 'fails' })
  t('1.2 猜的起點：reachability 走得到', [...g, claim({ kind: 'reachability', assert: eq(N('n'), L(1)) })], { v: 'unfinished', given: 'holds' })
  t('1.2 猜的起點：reachability 走不到', [...g, claim({ kind: 'reachability', assert: all(eq(N('n'), L(0)), eq(N('n'), L(1))) })], { v: 'unfinished', given: 'fails' }) // 「只看一份」拿掉了：寫明是整個系統一份、沒有別的限定，走不到就是確定的
  // 答案改了（原本是沒有查完）：主張沒有讀到 n，n := n 也不會不合型別，所以 n 和主張無關，沒寫 initial 也不影響（§1.2 最後一點）
  t('1.2 猜的起點和主張無關', [...g, claim({ kind: 'reachability', assert: hap('z', 'x') })], 'fails')
  // 成立不受影響
  t('1.2 猜的起點：成立', [...g, claim({ kind: 'invariant', assert: o('lte', N('n'), L(1)) })], { v: 'holds', given: 'holds' })
}
{
  // §3.1、§5.3 each 有無限多個值：說成立可以靠試過的那幾件事
  const as = [noun('w', T), noun('c', opt(T), { initial: null }), op('as', ['w'], ok(['c'])), eff('as', { c: N('w') })]
  t('5.3 靠試過的幾件事說成立', [...as, must('as', { each: ['w'] }), claim({ kind: 'eventually', when: L(true), assert: o('isPresent', N('c')) })], 'holds')
  t('5.3 靠試過的幾件事說成立（剛做的事）', [...as, must('as', { each: ['w'] }), claim({ kind: 'eventually', when: L(true), assert: hap('as') })], 'holds')
  t('5.3 加期限也一樣', [...as, must('as', { each: ['w'], within: 'PT1H' }), claim({ kind: 'eventually', when: L(true), assert: hap('as') })], 'holds', { tickSeconds: 3600 })
  // 確定的反例裡沒試到的值要確定做不到：這裡一直做得到 → 沒有查完
  t('5.3 沒試到的值一直做得到', [...as, must('as', { each: ['w'] }), claim({ kind: 'eventually', when: L(true), assert: eq(N('c'), L('zz')) })], 'holds')
  t('5.3 沒試到的值一直做得到 2', [...as, must('as', { each: ['w'] }), noun('q', B, { initial: false }), claim({ kind: 'eventually', when: L(true), assert: N('q') })], 'unfinished')
}
{
  // §1.5 記次數的名詞：型別寫 0–3，條件不通過時的外部失敗讓它變 4 → 什麼都不知道；寫 0 以上就沒事
  const env = { key: 'down', kind: 'failure', source: 'environment', changes: ['k'] }
  const cnt = (max, ...c) => [noun('d', B, { initial: false }), noun('k', int(0, max), { initial: '0' }), op('try', [], ok(['d']), no(), env), cond('try', all(not(N('d')), o('lt', N('k'), L(3)))), eff('try', { d: L(true) }), eff('try', { k: o('add', N('k'), L(1)) }, 'down'), ...c]
  const c1 = claim({ kind: 'invariant', assert: any(not(hap('try', 'ok')), o('lt', N('k'), L(3))) })
  t('1.5 次數型別有上限', cnt(3, c1), 'unfinished')
  t('1.5 次數型別沒有上限', cnt(undefined, c1), { v: 'holds', complete: true })
  t('1.5 次數不超過 3 本身是沒有查完', cnt(undefined, claim({ kind: 'invariant', assert: o('lte', N('k'), L(3)) })), 'unfinished')
  t('1.5 封頂關掉就查不完', cnt(undefined, c1), { v: 'unfinished', complete: false }, { noCounterCap: true, maxStates: 200 })
  // 次數和別的名詞比，不封頂 → 用完預算，但確定的反例照樣找得到
  t('1.5 不能封頂', [noun('k', int(0), { initial: '0' }), noun('m', int(0), { initial: '0' }), op('i', [], ok(['k'])), eff('i', { k: o('add', N('k'), L(1)) }), op('j', [], ok(['m'])), eff('j', { m: o('add', N('m'), L(1)) }), claim({ kind: 'invariant', assert: o('lte', N('k'), o('add', N('m'), L(5))) })], { v: 'fails', len: 6 }, { maxStates: 500 })
}
{
  // range.only：其他操作和存下來的名詞當成不存在
  const d = noun('d', B, { initial: false }), n = noun('n', int(0, 1), { initial: '1' }), gs = noun('g', int(0, 1))
  const s = [d, n, gs, op('on', [], ok(['d'])), eff('on', { d: L(true) }), op('bad', [], ok(['n'])), eff('bad', { n: o('add', N('n'), L(1)) }), op('touch', [], ok(['g', 'd'])), eff('touch', { g: L(0), d: L(true) })]
  const c = claim({ kind: 'invariant', assert: any(N('d'), not(N('d'))) }), f = claim({ kind: 'invariant', assert: not(N('d')) })
  t('only：全部', [...s, c], 'unfinished')
  t('only：拿掉會壞的操作', [...s, c], 'holds', { only: { operations: ['on'], nouns: ['d'] } })
  // 答案改了（原本是沒有查完）：主張沒有讀到 g，g 只會寫成 0，和主張無關，沒寫 initial 也不影響（§1.2 最後一點、§6 第 5 點）
  t('only：猜的起點在留下來的裡面，但和主張無關', [...s, f], 'fails', { only: { operations: ['on', 'touch'], nouns: ['d', 'g'] } })
  t('only：猜的起點在留下來的裡面，而且有關', [...s, claim({ kind: 'invariant', assert: any(not(N('d')), eq(N('g'), L(5))) })], { v: 'unfinished', given: 'fails' }, { only: { operations: ['on', 'touch'], nouns: ['d', 'g'] } })
  t('only：猜的起點被拿掉', [...s, f], 'fails', { only: { operations: ['on', 'touch'], nouns: ['d'] } })
  // 被拿掉的操作觸發的事件，不會變成環境事件
  t('only：事件不會變成環境事件', [lc('pay', 'new', { new: { settle: 'done' }, done: {} }), op('go', [], ok([], { events: [{ lifecycleId: 'pay', event: 'settle' }] })), claim({ kind: 'reachability', assert: st('pay', 'done') })], 'fails', { only: { operations: [], nouns: [] } }) // 「只看一份」拿掉了：寫明是整個系統一份、沒有別的限定，走不到就是確定的
}

{
  // each 裡的 enum 不是名字（對答案時找到的錯，原本是 case-5188）：
  // f(a, e) 的條件是 a > 傳進來的 c。（a=1, e=X, c=0）和狀態無關，一直做得到 → 公平的走法一定會一直做 f
  const e = E('X', 'Y'), nouns = [noun('c', int(0, 3), { initial: '1' }), noun('a', int(0)), noun('e', e)]
  const f = [...nouns, op('f', ['a', 'e', 'c'], no(), ok(['c'])), cond('f', o('gt', N('a'), N('c'))), eff('f', { c: L(1) })]
  const c = claim({ kind: 'eventually', when: L(true), assert: hap('f') })
  t('3.1 each 裡有 enum', [...f, must('f', { each: ['a', 'e', 'c'] }), c], { v: 'holds', vacuous: false }, { size: 1, numbers: { a: [0, 1, 2] } })
  // 只試 a=0 時，試過的每一件都做不到，不能說成立；沒試到的 a 還可能做得到，也不能說不成立
  t('3.1 each 裡有 enum，試過的都做不到', [...f, must('f', { each: ['a', 'e', 'c'] }), c], 'unfinished', { size: 1, numbers: { a: [0] } })
  // 重放：停住時 g(X)、g(Y) 一直做得到卻沒有做 → 不公平；只做 g(X) 也不公平；兩個都做就公平
  const g = [noun('d', B, { initial: false }), noun('e', e), op('g', ['e'], ok()), must('g', { each: ['e'] }), claim({ kind: 'eventually', when: L(true), assert: N('d') })]
  const start = { nouns: { d: false }, for: {} }, G = v => ({ kind: 'call', operation: 'g', params: { e: v }, choices: {}, outcome: 'ok' })
  t('3.1 each 是 enum，每個都做過才公平', g, 'fails')
  rp('重放：each 是 enum，停住不公平', g, { start, steps: [], loop: [] }, false)
  rp('重放：each 是 enum，只做一個不公平', g, { start, steps: [], loop: [G('X')] }, false)
  rp('重放：each 是 enum，都做就公平', g, { start, steps: [], loop: [G('X'), G('Y')] }, true)
}

// ═══ §5.3 沒有任何限定時，走不到、回不去是確定的 ═══
const lim = (name, a, x, yes) => { if (a) check(`${name}：limits ${yes ? '有' : '沒有'}${x}`, a.limits.includes(x) === yes, a.limits) }
{
  // 只有清單：a 標了之後沒有辦法取消 → 回不去，沒有任何限定
  const items = noun('items', list('id', { id: T, on: B }), { initial: [{ id: 'a', on: false }] }), it = noun('it', { type: 'ref', list: 'items' })
  const mark = [items, it, op('mark', ['it'], ok(['items'])), eff('mark', { items: change({ on: L(true) }, eq(F('id'), N('it'))) })]
  const back = claim({ kind: 'recoverability', when: some('items', F('on')), assert: not(some('items', F('on'))) })
  t('5.3 只有清單，回不去是確定的', [...mark, back], { v: 'fails', len: 1 })
  t('5.3 只有清單，走不到是確定的', [...mark, claim({ kind: 'reachability', assert: eq(count('items'), L(0)) })], 'fails')
  // fixed、free 都不影響：標了就回不去，沒有限定
  const g = x => [...mark.slice(0, 2), noun('g', B, x), op('mark', ['it'], ok(['items']), no()), cond('mark', N('g')), mark[3]]
  t('5.3 fixed 不算限定', [...g({ outside: 'fixed' }), back], { v: 'fails', len: 1 })
  t('5.3 free 也不算限定', [...g({ outside: 'free' }), back], 'fails')
}

// ═══ §1.1、§1.4 主體的 Lifecycle、creates ═══
{
  const cs = lc('cs', 'open', { open: { merge: 'merged' }, merged: {} })
  const evs = { events: [{ lifecycleId: 'cs', event: 'merge', whenUnavailable: 'no' }] }
  const once = claim({ kind: 'absence', after: hap('merge', 'ok'), never: hap('merge', 'ok') })
  const m = (params, ...more) => [cs, op('merge', params, ok([], evs), no()), ...more, once]
  const id = noun('id', T), items = x => noun('items', list('id', { id: T }), { initial: [{ id: 'a' }], ...x }), it = noun('it', { type: 'ref', list: 'items' })
  // 以前有沒有帶編號會影響結論（猜是不是有很多個）；現在 Lifecycle 就是自己那種主體，同一個最多 merge 一次
  tn('1.1 同一個最多 merge 一次', m([]), { v: 'holds', vacuous: false })
  tn('1.1 帶了別的編號不影響', m(['id'], id), 'holds')
  tn('1.1 帶了 ref 也不影響', m(['it'], items({}), it), 'holds')
  tn('1.1 由操作建立的也一樣', m([], op('open', [], ok([], { creates: 'cs' }))), 'holds')
  tn('1.1 creates，沒讀到狀態的主張', [cs, noun('d', B, { initial: false, per: 'system' }), op('open', [], ok(['d'], { creates: 'cs' })), eff('open', { d: L(false) }), op('merge', [], ok([], evs), no()), claim({ kind: 'invariant', assert: not(N('d')) })], 'unfinished')
  tn('1.1 creates，沒讀到狀態的主張（放兩個）', [cs, noun('d', B, { initial: false, per: 'system' }), op('open', [], ok(['d'], { creates: 'cs' })), eff('open', { d: L(false) }), op('merge', [], ok([], evs), no()), claim({ kind: 'invariant', assert: not(N('d')) })], 'holds', { subjects: 2 })
  // §1.4 (2)：建立它的那個結果，事件從新主體的初始狀態開始判斷，照順序接著走
  const doc = lc('doc', 'draft', { draft: { submit: 'sent' }, sent: { approve: 'done' }, done: {} }), d = noun('d', B, { initial: false, per: 'system' })
  const ev = (event, x = {}) => ({ lifecycleId: 'doc', event, ...x }), open = (...events) => [doc, d, op('open', [], ok(['d'], { creates: 'doc', events }), no()), eff('open', { d: L(true) })], dOff = claim({ kind: 'invariant', assert: not(N('d')) })
  tn('1.4 新主體的事件從初始狀態可用', [...open(ev('submit')), dOff], { v: 'fails', len: 1 })
  tn('1.4 新主體的兩個事件接著走', [...open(ev('submit'), ev('approve')), claim({ kind: 'invariant', assert: st('doc', 'done') })], 'holds')
  tn('1.4 新主體的事件從初始狀態不可用：換掉', [...open(ev('approve', { whenUnavailable: 'no' })), dOff], 'holds')
  tn('1.4 新主體的第二個事件不可用：也換掉', [...open(ev('submit'), ev('submit', { whenUnavailable: 'no' })), dOff], 'holds')
  tn('1.4 新主體的事件不可用、沒寫換成什麼', [...open(ev('approve')), dOff], 'unfinished')
  // 狀態知道了（以前是不知道）：做完就是 sent，之後別的操作可以接著走
  tn('1.4 做完之後的狀態', [...open(ev('submit')), claim({ kind: 'reachability', assert: st('doc', 'sent') })], { v: 'holds', len: 1 })
  tn('1.4 別的操作接著走', [...open(ev('submit')), op('ap', [], ok([], { events: [ev('approve', { whenUnavailable: 'no' })] }), no()), claim({ kind: 'reachability', assert: st('doc', 'done') })], { v: 'holds', len: 2 })
  // 有 creates 的失敗算做得到（§3.2）：選不到成功時，這個失敗就算做了
  const no2 = [op('open', [], ok(), no({ creates: 'cs', changes: ['d'] })), cond('open', L(false)), eff('open', { d: L(true) }, 'no'), must('open'), claim({ kind: 'eventually', when: L(true), assert: N('d') })]
  tn('3.2 有 creates 的失敗算做得到', [cs, noun('d', B, { initial: false, per: 'system' }), ...no2], 'unfinished')
  tn('3.2 有 creates 的失敗算做得到（放兩個）', [cs, noun('d', B, { initial: false, per: 'system' }), ...no2], 'holds', { subjects: 2 })
}

// ═══ §3.2 做了：選得到成功時，只有選到成功的算 ═══
{
  const d = noun('d', B, { initial: false }), r = noun('r', B, { initial: false }), who = noun('who', T)
  const rev = p => [d, r, who, op('review', ['who'], { key: 'rejected', kind: 'failure', changes: ['r'] }, ok(['d'])), cond('review', p, 'rejected', 'permission'), eff('review', { d: L(true) }), eff('review', { r: L(true) }, 'rejected')]
  const boss = eq(N('who'), L('boss')), c = claim({ kind: 'eventually', when: L(true), assert: N('d') })
  t('3.2 一直被拒絕不算有審核', [...rev(boss), must('review'), c], 'holds')
  t('3.2 沒有人審得過時，被拒絕就算做了', [...rev(L(false)), must('review'), c], 'fails')
  t('3.2 沒有人審得過時，最後一定會被拒絕', [...rev(L(false)), must('review'), claim({ kind: 'eventually', when: L(true), assert: N('r') })], 'holds')
  // each: who → 對 x 來說選不到成功，被拒絕就算做了；boss 那一件選得到成功
  t('3.2 each 各自看選不選得到成功', [...rev(boss), noun('p', T), must('review', { each: ['who'] }), claim({ kind: 'eventually', for: ['p'], when: L(true), assert: hap('review', undefined, { who: N('p') }) })], 'holds')
  const start = { nouns: { d: false, r: false }, for: {} }, R = (w, outcome) => ({ kind: 'call', operation: 'review', params: { who: w }, choices: {}, outcome })
  rp('重放：一直被拒絕不公平', [...rev(boss), must('review'), c], { start, steps: [], loop: [R('x', 'rejected')] }, false)
  rp('重放：審不過時被拒絕是公平的', [...rev(L(false)), must('review'), c], { start, steps: [R('x', 'rejected')], loop: [R('x', 'rejected')] }, true)
  // 期限也一樣：被拒絕不會重新計時
  const now = noun('now', I, { outside: 'increasing' }), t0 = noun('t0', opt(I), { initial: null }), on = o('isPresent', N('t0'))
  const tm = p => [now, t0, r, who, op('go', [], ok(['t0']), no()), cond('go', not(on)), eff('go', { t0: N('now') }), op('review', ['who'], { key: 'rejected', kind: 'failure', changes: ['r'] }, no(), ok(['t0'])), cond('review', p, 'rejected', 'permission'), cond('review', on), eff('review', { t0: { absent: true } }), eff('review', { r: L(true) }, 'rejected'), must('review', { within: 'PT1H' }), claim({ kind: 'invariant', assert: any(not(on), o('lte', o('sub', N('now'), N('t0')), D('PT1H'))) })]
  t('3.3 被拒絕不會重新計時', tm(boss), 'holds', { tickSeconds: 3600 })
  t('3.3 選不到成功時，被拒絕會重新計時', tm(L(false)), 'fails', { tickSeconds: 3600 })
}

// ═══ §5.3 重放只放和主張有關的 ═══
{
  const d = noun('d', B, { initial: false }), e = noun('e', B, { initial: false })
  const s = [d, e, op('go', [], ok(['d'])), eff('go', { d: L(true) }), op('news', [], ok(['e'])), eff('news', { e: L(true) }), must('news'), claim({ kind: 'eventually', when: L(true), assert: N('d') })]
  const cex = { start: { nouns: { d: false, e: false }, for: {} }, steps: [], loop: [] }
  rp('重放：整份放，無關的保證說不公平', s, cex, false)
  const ro = (name, only, want) => { if (sk(name)) return; const p = replay(s, 'c', {}, cex, { only }); check(name, p.ok === want, p) }
  ro('重放：只放有關的', { operations: ['go'], nouns: ['d'] }, true)
  ro('重放：留下 news 就不公平', { operations: ['go', 'news'], nouns: ['d', 'e'] }, false)
}

// ═══ §5.1 當成識別值的整數照名字處理 ═══
{
  const items = (idt, init = []) => noun('items', list('no', { no: idt, k: B }), { initial: init }), Z = { type: 'integer' }, no0 = noun('no', Z)
  const mk = idt => [items(idt), noun('no', idt), op('mk', ['no'], ok(['items']), no()), cond('mk', not(has('items', 'no', N('no')))), eff('mk', { items: add({ no: N('no'), k: L(false) }) })]
  const uniq1 = claim({ kind: 'invariant', for: ['p'], assert: o('lte', count('items', eq(F('no'), N('p'))), L(1)) })
  const a = t('5.1 整數編號照名字：沒有數字的限定', [...mk(Z), noun('p', Z), uniq1], 'holds')
  lim('5.1 整數編號', a, 'numbers', false); lim('5.1 整數編號', a, 'numbers/start', false)
  // 只有清單、沒有新增、整數編號是名字：走不到是確定的（沒有一筆的 k 會變 true）
  const use = [items(Z, [{ no: '5', k: false }]), no0, op('use', ['no'], ok(), no()), cond('use', some('items', all(eq(F('no'), N('no')), F('k'))))]
  t('5.1 整數編號照名字：走不到是確定的', [...use, claim({ kind: 'reachability', assert: hap('use', 'ok') })], 'fails', { size: 1 })
  // 同一組裡有一個拿來比大小 → 整組照數字，數字沒有試完 → 沒有查完
  t('5.1 拿來比大小就照數字', [...use, op('big', ['no'], ok(), no()), cond('big', o('gt', N('no'), L(0))), claim({ kind: 'reachability', assert: hap('use', 'ok') })], 'unfinished', { size: 1 })
  // 照數字時真的會比大小：no = 1 就大於 0
  t('5.1 照數字的識別值比得出大小', [items(Z, [{ no: '5', k: false }]), no0, op('hit', ['no'], ok(), no()), cond('hit', has('items', 'no', N('no'))), op('big', ['no'], ok(), no()), cond('big', o('gt', N('no'), L(0))), claim({ kind: 'invariant', assert: not(hap('big', 'ok')) })], { v: 'fails', len: 1 })
  // 上下限都有寫 → 照數字，全部試完，走不到也是確定的（清單裝得下全部）
  t('5.1 上下限都有寫照數字', [...mk(int(1, 2)).slice(0, 2), op('mk', ['no'], ok(['items']), no()), cond('mk', not(has('items', 'no', N('no')))), eff('mk', { items: add({ no: N('no'), k: L(false) }) }), op('use', ['no'], ok(), no()), cond('use', some('items', all(eq(F('no'), N('no')), F('k')))), claim({ kind: 'reachability', assert: hap('use', 'ok') })], 'fails')
  // 反例裡是數字，重放也收任何整數
  const two = [...mk(Z), claim({ kind: 'invariant', assert: o('lt', count('items'), L(2)) })]
  const b = t('5.1 整數編號的反例', two, { v: 'fails', len: 2 })
  if (b) check('5.1 整數編號的反例是數字', b.cex.steps.every(x => Number.isInteger(x.params.no)), b.cex)
  const M = n => ({ kind: 'call', operation: 'mk', params: { no: n }, choices: {}, outcome: 'ok' }), start = { nouns: { items: [] }, for: {} }
  rp('重放：整數編號用哪個數都可以', two, { start, steps: [M(987), M(-4)] }, true)
  rp('重放：同一個整數編號第二次不行', two, { start, steps: [M(987), M(987)] }, false)

  // fresh 的整數永遠不重複：一次一筆，做完刪掉再開
  const fr = (idt, init = []) => [items(idt, init), noun('no', idt), op('mk', [], ok(['items'], { choices: [{ noun: 'no', fresh: true }] }), no()), cond('mk', eq(count('items'), L(0))), eff('mk', { items: add({ no: N('no'), k: L(false) }) }), op('rm', [], ok(['items'])), eff('rm', { items: remove() })]
  t('1.1 fresh 的整數不重複', [...fr(Z), noun('p', Z), claim({ kind: 'absence', for: ['p'], after: hap('mk', 'ok', { no: N('p') }), never: hap('mk', 'ok', { no: N('p') }) })], { v: 'holds', vacuous: false }, { size: 1 })
  // 一開始的資料裡的識別值算以前挑過的：rm 之後也挑不到
  t('1.1 fresh 的整數不撞起始值', [...fr(Z, [{ no: '5', k: false }]), claim({ kind: 'invariant', assert: not(hap('mk', 'ok', { no: L(5) })) })], 'holds', { size: 1 })
  // 沒有上限的不會用完；上下限都有寫的（1、2）開第三次就用完 → 挑不到，之後都不知道
  const c1 = claim({ kind: 'invariant', assert: o('lte', count('items'), L(1)) })
  t('1.1 自動遞增的編號不會用完', [...fr(int(1)), c1], 'holds', { size: 1 })
  t('1.1 上下限都有寫的會用完', [...fr(int(1, 2)), c1], 'unfinished', { size: 1 })
  t('1.1 enum 會用完', [...fr(E('x', 'y')), c1], 'unfinished', { size: 1 })
}

// ═══ §5.1 消失過的名字可以代表新的 ═══
{
  // 結帳台：一次一張單，單號由客人給；刷卡失敗就作廢。每張單各失敗一次，可以永遠失敗下去
  const desk = (idt, p) => [noun('q', list('no', { no: idt }), { initial: [] }), noun('done', B, { initial: false }), noun('no', idt), noun('it', { type: 'ref', list: 'q' }),
    op('open', ['no'], ok(['q']), no()), cond('open', p ? all(eq(count('q'), L(0)), p) : eq(count('q'), L(0))), eff('open', { q: add({ no: N('no') }) }), must('open'),
    op('pay', ['it'], ok(['done']), { key: 'declined', kind: 'failure', source: 'environment', changes: ['q'] }), eff('pay', { done: L(true) }), eff('pay', { q: remove(eq(F('no'), N('it'))) }, 'declined'), must('pay', { each: ['it'] }), must('pay', { each: ['it'], outcome: 'ok' }),
    claim({ kind: 'eventually', when: L(true), assert: N('done') })]
  t('5.1 單號由客人給，可以永遠失敗', desk(T), 'fails', { size: 1 })
  t('5.1 整數單號也一樣', desk({ type: 'integer' }), 'fails', { size: 1 })
  // 只收規格寫的那一個單號：一直是同一個，試無限多次就會成功
  t('5.1 規格寫的單號不能換', desk(T, eq(N('no'), L('a'))), 'holds', { size: 1 })
  const O = n => ({ kind: 'call', operation: 'open', params: { no: n }, choices: {}, outcome: 'ok' }), X = n => ({ kind: 'call', operation: 'pay', params: { it: n }, choices: {}, outcome: 'declined' }), start = { nouns: { q: [], done: false }, for: {} }
  rp('重放：消失過的名字每圈可以換', desk(T), { start, steps: [], loop: [O('x'), X('x')] }, true)
  rp('重放：規格寫的名字不能換', desk(T, eq(N('no'), L('a'))), { start, steps: [], loop: [O('a'), X('a')] }, false)
  // 一直留在資料裡的名字不能換：失敗不作廢，同一張一直試 → 一定會成功
  const keep = desk(T).map(b => b.data.key === 'pay' ? op('pay', ['it'], ok(['done']), { key: 'declined', kind: 'failure', source: 'environment', changes: [] }) : b)
  t('5.1 一直留著的名字不能換', keep, 'holds', { size: 1 })
}

// ═══ §5.1 每份清單各自的筆數 ═══
{
  // 發票 1 張，要提醒 2 次，提醒存成另一份清單
  const s = [noun('inv', list('id', { id: T }), { initial: [{ id: 'a' }] }), noun('rem', list(undefined, { of: { type: 'ref', list: 'inv' } }), { initial: [] }), noun('it', { type: 'ref', list: 'inv' }),
    op('remind', ['it'], ok(['rem']), no()), cond('remind', o('lt', count('rem', eq(F('of'), N('it'))), L(2))), eff('remind', { rem: add({ of: N('it') }) }), must('remind', { each: ['it'] }), claim({ kind: 'eventually', when: L(true), assert: eq(count('rem'), L(2)) })]
  t('5.1 發票 1 筆、提醒 2 筆', s, 'holds', { size: { inv: 1, rem: 2 } })
  const a = t('5.1 提醒只有 1 筆放不下', s, 'unfinished', { size: { inv: 1, rem: 1 } })
  if (a) check('5.1 說出是哪一份清單放不下', JSON.stringify(a.overLists) === '["rem"]', a.overLists)
  t('5.1 沒列到的用最小的', s, 'unfinished', { size: { inv: 1 } })
}

// ═══ §5.1 碰得到門檻才算數 ═══
{
  const ver = noun('ver', list(undefined, { k: int(1, 1) }), { initial: [] }), save = [op('save', [], ok(['ver']), no()), eff('save', { ver: add({ k: L(1) }) })]
  const le = n => claim({ kind: 'invariant', assert: o('lte', count('ver'), L(n)) }), sz = n => ({ size: n })
  const a = t('5.1 碰不到 500 的門檻', [ver, ...save, le(500)], 'unfinished', sz(3))
  if (a) check('5.1 reason 寫明碰不到門檻', a.reason.includes('門檻'), a.reason)
  // 忘了檢查的反例：4 筆就看得到
  t('5.1 門檻 3、4 筆看得到反例', [ver, ...save, le(3)], { v: 'fails', len: 4 }, sz(4))
  // 沒有被擋下來過：操作自己停在 2 筆，碰不到 500 是真的碰不到
  t('5.1 沒有被擋下來就不看門檻', [ver, ...save, cond('save', o('lt', count('ver'), L(2))), le(500)], 'holds', sz(3))
  t('5.1 有檢查、碰得到門檻', [ver, ...save, cond('save', o('lt', count('ver'), L(2))), le(2)], 'holds', sz(2))
  t('5.1 absence 的 never 也看', [ver, ...save, claim({ kind: 'absence', after: hap('save'), never: o('gt', count('ver'), L(500)) })], 'unfinished', sz(2))
  t('5.1 sum 也看', [ver, ...save, claim({ kind: 'invariant', assert: o('lt', { op: 'sum', list: 'ver', as: 'r', of: F('k') }, L(100)) })], 'unfinished', sz(2))
  // 只有相等不夠：N=3 時 3 = 3，可是清單滿了，第 4 筆被擋掉 → 沒有查完
  t('5.1 剛好相等、放不下一筆不算碰到', [ver, ...save, le(3)], 'unfinished', sz(3))
  // 相等時還放得下一筆就算：每個人最多一筆有檢查，別人的可以一直加（所以清單有被擋下來）
  const own = [noun('w', list(undefined, { of: T }), { initial: [] }), noun('who', T), noun('p', T), op('add', ['who'], ok(['w']), no()), cond('add', eq(count('w', eq(F('of'), N('who'))), L(0))), eff('add', { w: add({ of: N('who') }) }), claim({ kind: 'invariant', for: ['p'], assert: o('lte', count('w', eq(F('of'), N('p'))), L(1)) })]
  t('5.1 相等時還放得下一筆', own, 'holds', sz(2))
  t('5.1 相等時放不下一筆', own, 'unfinished', sz(1))
  // 一次會加兩筆：先 1 筆，之後每次 2 筆，沒有檢查「不超過 3 筆」。3 = 3 時 4 筆的範圍放不下兩筆 → 沒有查完；5 筆就看得到
  const two = [ver, op('one', [], ok(['ver']), no()), cond('one', eq(count('ver'), L(0))), eff('one', { ver: add({ k: L(1) }) }), op('two', [], ok(['ver']), no()), cond('two', o('gt', count('ver'), L(0))), eff('two', { ver: add({ k: L(1) }, { k: L(1) }) }), le(3)]
  t('5.1 要放得下一次加的兩筆', two, 'unfinished', sz(4))
  t('5.1 放得下兩筆就看得到反例', two, { v: 'fails', len: 3 }, sz(5))
  // eventually、recoverability 的 assert 也看：一直加、沒有人刪
  const grow = kind => [ver, ...save, claim({ kind, when: L(true), assert: o('lte', count('ver'), L(3)) })]
  t('5.1 eventually 也看門檻', grow('eventually'), 'unfinished', sz(2))
  t('5.1 eventually 筆數夠就有反例', grow('eventually'), { v: 'fails' }, sz(4))
  t('5.1 recoverability 也看門檻', grow('recoverability'), 'unfinished', sz(2))
  // 有人清得掉、門檻碰得到、還放得下 → 成立（隨時可以清成 0 筆）
  t('5.1 recoverability 碰得到門檻就成立', [ver, ...save, op('clear', [], ok(['ver'])), eff('clear', { ver: remove() }), claim({ kind: 'recoverability', when: L(true), assert: o('lte', count('ver'), L(1)) })], 'holds', sz(2))
  // reachability 不看：走得到就附上走法
  t('5.1 reachability 不看門檻', [ver, ...save, claim({ kind: 'reachability', assert: o('lt', count('ver'), L(500)) })], 'holds', sz(2))
  // 量詞裡的式子：每一個人最多 5 筆，2 筆碰不到
  t('5.1 量詞裡的 count', [noun('u', list('id', { id: T }), { initial: [{ id: 'a' }] }), noun('w', list(undefined, { of: T }), { initial: [] }), op('add', [], ok(['w'])), eff('add', { w: add({ of: L('a') }) }), claim({ kind: 'invariant', assert: { op: 'forall', list: 'u', as: 'x', holds: o('lte', { op: 'count', list: 'w', as: 'r', where: eq(F('of'), F('id', 'x')) }, L(5)) } })], 'unfinished', sz(2))
}

// ═══ §5.1 筆數至少比起始清單多一筆 ═══
{
  const items = noun('items', list('id', { id: T }), { initial: [{ id: 'a' }] }), s = [items, noun('x', T), op('add', [], ok(['items'], { choices: [{ noun: 'x', fresh: true }] })), eff('add', { items: add({ id: N('x') }) })]
  t('5.1 給的筆數太小時自動提高', [...s, claim({ kind: 'invariant', assert: not(hap('add', 'ok')) })], { v: 'fails', len: 1 }, { size: 1 })
  t('5.1 各自提高', [...s, noun('log', list(undefined, { k: B }), { initial: [] }), op('w', [], ok(['log'])), eff('w', { log: add({ k: L(true) }) }), claim({ kind: 'reachability', assert: all(eq(count('items'), L(2)), eq(count('log'), L(2))) })], 'unfinished', { size: { items: 1, log: 1 } }) // items 提高到 2，log 還是 1
}

// ═══ §5.1 時間點的候選值、§5.2 寫死的日期 ═══
{
  const now = noun('now', I, { outside: 'increasing' }), at = noun('at', I), kept = noun('kept', opt(I), { initial: null }), h = { tickSeconds: 1800 }
  const book = [now, at, kept, op('book', ['at'], ok(['kept']), no()), cond('book', o('gte', N('at'), o('add', N('now'), D('PT1H')))), eff('book', { kept: N('at') })]
  const when = f => claim({ kind: 'invariant', assert: any(not(hap('book', 'ok')), f) })
  t('5.1 預約至少提早 1 小時', [...book, when(o('gte', N('kept'), o('add', N('now'), D('PT1H'))))], 'holds', h)
  // 剛好 1 小時收得到，所以「超過 1 小時」不成立
  const a = t('5.1 剛好提早 1 小時', [...book, when(o('gt', N('kept'), o('add', N('now'), D('PT1H'))))], { v: 'fails', len: 1 }, h)
  if (a) check('5.1 時間點是秒數', a.cex.steps[0].params.at === a.cex.start.now + 3600, a.cex)
  // 剛預約好時 kept 至少是 1 小時後，不會早於現在：走不到，但時間點只試了幾個值
  lim('5.1 時間點', t('5.1 時間點只試了幾個值', [...book, claim({ kind: 'reachability', assert: all(hap('book', 'ok'), o('lt', N('kept'), N('now'))) })], 'unfinished', h), 'numbers/start', true)
  // 答案改了（原本是沒有查完、有「只試了幾個值」）：主張什麼都沒讀，book 和它無關，時間點的候選值和時間都不影響（§5.3、§6）
  lim('5.1 無關的時間點', t('5.1 無關的操作的時間點', [...book, claim({ kind: 'reachability', assert: L(false) })], 'fails', h), 'numbers/start', false)

  // 要「超過 1 小時」才收：1 小時的後一格是候選值，所以收得到
  t('5.1 時間點候選值有後一格', [...book.slice(0, 3), op('book', ['at'], ok(['kept']), no()), cond('book', o('gt', N('at'), o('add', N('now'), D('PT1H')))), eff('book', { kept: N('at') }), claim({ kind: 'reachability', assert: hap('book', 'ok') })], { v: 'holds', len: 1 }, h)

  // 同一個比較式裡的期間要合起來試：at 隨便收，主張「不晚於現在 ＋ 1 小時 ＋ 1 小時」，2 小時又一格就不成立
  const any1 = [...book.slice(0, 3), op('book', ['at'], ok(['kept'])), eff('book', { kept: N('at') })], plus = (...ds) => ds.reduce((a, d) => o('add', a, D(d)), N('now'))
  t('5.1 比較式裡的期間合起來試', [...any1, when(o('lte', N('kept'), plus('PT1H', 'PT1H')))], { v: 'fails', len: 1 }, h)
  // 用公式寫的一半也算同一個比較式：1.5 小時整收得到
  t('5.1 期間在公式裡也合起來', [...any1.slice(0, 3), op('book', ['at'], ok(['kept']), no()), rule({ expression: { formulas: { lead: { expression: plus('PT1H', 'PT30M') } } } }), cond('book', o('eq', N('at'), { formula: 'lead' })), any1[4], claim({ kind: 'reachability', assert: hap('book', 'ok') })], { v: 'holds', len: 1 }, h)
  t('5.1 期間相減也試', [...any1.slice(0, 3), op('book', ['at'], ok(['kept']), no()), cond('book', o('eq', N('at'), o('sub', plus('PT5H'), D('PT2H')))), any1[4], claim({ kind: 'reachability', assert: hap('book', 'ok') })], { v: 'holds', len: 1 }, h)

  // 截止日之前才能交
  const Dl = '2026-12-31T00:00:00Z', secs = Date.parse(Dl) / 1000, dl = { literal: { type: 'instant', value: Dl } }
  const sub = [now, noun('s', B, { initial: false }), op('sub', [], ok(['s']), no()), cond('sub', o('lt', N('now'), dl)), eff('sub', { s: L(true) })]
  t('5.2 截止之後交不出去', [...sub, claim({ kind: 'invariant', assert: any(not(hap('sub', 'ok')), o('lt', N('now'), dl)) })], 'holds', h)
  t('5.2 截止之前交得出去', [...sub, claim({ kind: 'reachability', assert: hap('sub', 'ok') })], { v: 'holds', len: 1 }, h)
  // 從截止那一刻開始也是真的可能的起點：什麼都不用等，現在就 ≥ 截止日 → 起點就不成立
  t('5.2 從截止那一刻開始', [...sub, claim({ kind: 'invariant', assert: o('neq', N('now'), dl) })], { v: 'fails', len: 0 }, h)
  t('5.2 時間一定會過截止日', [...sub, claim({ kind: 'eventually', when: L(true), assert: o('gt', N('now'), dl) })], 'holds', h)
  // 兩個日期之間才能做；起始值是日期
  const win = [now, noun('from', I, { initial: '2026-12-01T00:00:00Z' }), noun('n', B, { initial: false }), op('go', [], ok(['n']), no()), cond('go', all(o('gte', N('now'), N('from')), o('lt', N('now'), dl))), eff('go', { n: L(true) })]
  const day = { tickSeconds: 86400 * 10 }
  t('5.2 兩個日期之間', [...win, claim({ kind: 'invariant', assert: any(not(hap('go', 'ok')), all(o('gte', N('now'), N('from')), o('lt', N('now'), dl))) })], 'holds', day)
  t('5.2 兩個日期之間做得到', [...win, claim({ kind: 'reachability', assert: hap('go', 'ok') })], 'holds', day)
  t('5.2 期限之後就做不到了', [...win, claim({ kind: 'absence', after: o('gte', N('now'), dl), never: hap('go', 'ok') })], 'holds', day)
  // 重放：一開始的現在由反例給
  const S = { kind: 'call', operation: 'sub', params: {}, choices: {}, outcome: 'ok' }, late = [...sub, claim({ kind: 'invariant', assert: any(not(N('s')), o('lt', N('now'), dl)) })]
  const st0 = n => ({ nouns: { s: false }, for: {}, now: n })
  t('5.2 交了之後時間會過截止日', late, { v: 'fails' }, h)
  rp('重放：從截止前 1 小時開始', late, { start: st0(secs - 3600), steps: [S, { kind: 'time', ticks: 2 }] }, true, 1800)
  rp('重放：從截止那一刻開始交不出去', late, { start: st0(secs), steps: [S] }, false, 1800)
  rp('重放：還沒過截止日', late, { start: st0(secs - 7200), steps: [S, { kind: 'time', ticks: 1 }] }, false, 1800)
}

// ═══ §1.5 可能到期的保證；§5.3 成立只能靠確定的 ═══
{
  const now = noun('now', I, { outside: 'increasing' }), t0 = noun('t0', opt(I), { initial: null }), on = o('isPresent', N('t0')), age = o('sub', N('now'), N('t0')), sees = noun('sees', B)
  // run 的條件讀到沒有人給的 sees → 做不做得到是不知道的
  const s = [now, t0, sees, op('go', [], ok(['t0']), no()), cond('go', not(on)), eff('go', { t0: N('now') }), op('run', [], ok(['t0']), no()), cond('run', all(on, N('sees'))), eff('run', { t0: { absent: true } }), must('run', { within: 'PT1H' })]
  const le = d => claim({ kind: 'invariant', assert: any(not(on), o('lte', age, D(d))) }), h = { tickSeconds: 1800 }
  t('1.5 還沒到期，時間往前走是確定的', [...s, le('PT30M')], 'fails', h)
  t('1.5 到期之後往前走只算可能', [...s, le('PT1H')], 'unfinished', h)
  const d = noun('d', B, { initial: false }), ap = p => [d, sees, op('ap', [], ok(['d']), no()), cond('ap', p), eff('ap', { d: L(true) })]
  const ev = claim({ kind: 'eventually', when: L(true), assert: N('d') }), rc = claim({ kind: 'recoverability', when: not(N('d')), assert: N('d') })
  t('5.3 eventually 不能靠可能做得到的保證', [...ap(N('sees')), must('ap'), ev], 'unfinished')
  t('5.3 eventually 靠確定做得到的保證', [...ap(not(N('d'))), must('ap'), ev], 'holds')
  t('5.3 recoverability 只有可能的路不算', [...ap(N('sees')), rc], 'unfinished')
  t('5.3 recoverability 有確定的路', [...ap(not(N('d'))), rc], 'holds')
}

// ═══ §1.5 記次數的三種寫法（條件不通過時外部失敗什麼都不改）═══
{
  const env = c => ({ key: 'down', kind: 'failure', source: 'environment', changes: c }), If = (condition, then, other) => ({ op: 'if', condition, then, else: other })
  const d = noun('d', B, { initial: false }), k = noun('k', int(0), { initial: '0' }), can = all(not(N('d')), o('lt', N('k'), L(3)))
  const s = e => [d, k, op('try', [], ok(['d']), no(), env(['k'])), cond('try', can), eff('try', { d: L(true) }), eff('try', { k: e }, 'down'), claim({ kind: 'invariant', assert: o('lte', N('k'), L(3)) })]
  t('1.5 純量用 if', s(If(can, o('add', N('k'), L(1)), N('k'))), 'holds')
  t('1.5 純量沒有用 if', s(o('add', N('k'), L(1))), 'unfinished')
  const items = noun('items', list('id', { id: T, k: int(0) }), { initial: [{ id: 'a', k: '0' }] }), it = noun('it', { type: 'ref', list: 'items' })
  const l = w => [items, it, op('try', ['it'], ok(), no(), env(['items'])), cond('try', some('items', all(eq(F('id'), N('it')), o('lt', F('k'), L(2))))), eff('try', { items: change({ k: o('add', F('k'), L(1)) }, w) }, 'down'), claim({ kind: 'invariant', assert: { op: 'forall', list: 'items', as: 'r', holds: o('lte', F('k'), L(2)) } })]
  t('1.5 清單的 where 加條件', l(all(eq(F('id'), N('it')), o('lt', F('k'), L(2)))), 'holds')
  t('1.5 清單的 where 沒加條件', l(eq(F('id'), N('it'))), 'unfinished', { maxStates: 300 })
}

// ═══════════ 第三版：主體（per）═══════════
const ev = (lifecycleId, event, x = {}) => ({ events: [{ lifecycleId, event, whenUnavailable: 'no', ...x }] })
const per = k => ({ per: { lifecycleId: k } }), perN = n => ({ per: { noun: n } }), sys = { per: 'system' }
const cs = lc('cs', 'open', { open: { merge: 'merged' }, merged: {} }), open = (changes = [], x = {}) => op('open', [], ok(changes, { creates: 'cs', ...x }))
const plus1 = k => o('add', N(k), L(1)), minus1 = k => o('sub', N(k), L(1)), isM = st('cs', 'merged')
const S = subjects => ({ subjects })
{
  // §1.1 每一個變更集各有一份核准數；兩位核准才能 merge。別的變更集的核准不算在這一個
  const n = x => noun('n', int(0), { initial: '0', ...x }), approve = [op('approve', [], ok(['n'])), eff('approve', { n: plus1('n') })]
  const merge = k => [op('merge', [], ok([], ev('cs', 'merge')), no()), cond('merge', o('gte', N('n'), L(k)))]
  const need2 = claim({ kind: 'invariant', assert: any(not(isM), o('gte', N('n'), L(2))) })
  const a = tn('主體 每一個各一份：兩位核准才 merge', [cs, open(), n(per('cs')), ...approve, ...merge(2), need2], 'holds')
  lim('主體 只牽連到自己', a, 'subjects', false)
  tn('主體 放兩個也一樣', [cs, open(), n(per('cs')), ...approve, ...merge(2), need2], 'holds', S(2))
  const b = tn('主體 一位就能 merge', [cs, open(), n(per('cs')), ...approve, ...merge(1), need2], { v: 'fails', len: 3 })
  if (b) check('主體 反例寫出是哪一個', b.cex.steps.every(x => x.who.cs === 1), b.cex)
  // 整個系統共用一份、開新的時候歸零：別的變更集開啟會弄壞這一個。放一個看不到，放兩個就看到
  const shared = [cs, open(['n']), eff('open', { n: L(0) }), n(sys), ...approve, ...merge(2), need2]
  // 只放一個時看不到，但還可以再建立，不能說成立（§5.1），也要列出限定
  lim('主體 共用', tn('主體 別的主體改共用的資料：放一個看不到', shared, 'unfinished', S(1)), 'subjects', true)
  tn('主體 別的主體改共用的資料：放兩個看得到', shared, { v: 'fails', len: 5 }, S(2))
  // 該寫沒寫
  const u = tn('主體 該寫沒寫', [cs, open(), n({}), ...approve, ...merge(2), need2], 'undeclared')
  if (u) check('主體 說出少寫哪一個', JSON.stringify(u.missing) === '["n"]', u)
  // happens 的操作看不出有沒有碰到主張說的主體時，它改到的也要寫；看得出來時不用
  const poke = x => [cs, noun('z', B, { initial: false, ...x }), op('poke', [], ok(['z'])), eff('poke', { z: L(true) })], mg = op('merge', [], ok([], ev('cs', 'merge')), no()), quiet = claim({ kind: 'absence', after: isM, never: hap('poke') })
  tn('主體 happens 的操作看不出碰到誰', [...poke({}), mg, quiet], 'undeclared')
  tn('主體 happens 的操作碰到同一種：只算這一個', [...poke(per('cs')), mg, quiet], { v: 'fails', len: 2 })
  tn('主體 happens 的操作是整個系統的：每一次都算', [...poke(sys), mg, quiet], { v: 'fails', len: 2 })
  tn('主體 happens 的操作看得出碰到誰就不用寫', [cs, noun('z', B, { initial: false }), op('merge', [], ok(['z'], ev('cs', 'merge')), no()), eff('merge', { z: L(true) }), claim({ kind: 'absence', after: hap('merge', 'ok'), never: hap('merge', 'ok') })], 'holds')
  // 沒有牽連到的不用寫；沒有操作會改的（設定、fixed）不用寫
  tn('主體 沒牽連到的不用寫', [cs, open(), n({}), ...approve, op('merge', [], ok([], ev('cs', 'merge')), no()), claim({ kind: 'invariant', assert: st('cs', 'open', 'merged') })], 'holds')
  tn('主體 設定不用寫', [cs, open(), noun('on', B, { outside: 'fixed' }), op('merge', [], ok([], ev('cs', 'merge')), no()), cond('merge', N('on')), claim({ kind: 'invariant', assert: any(not(isM), N('on')) })], 'holds')
}
{
  // { noun }：每一個帳號各記連錯幾次，連錯 3 次就鎖
  const bad = noun('bad', int(0), { initial: '0', ...perN('acct') }), acct = noun('acct', T)
  const s = [bad, acct, op('wrong', ['acct'], ok(['bad']), no()), cond('wrong', o('lt', N('bad'), L(3))), eff('wrong', { bad: plus1('bad') }), op('right', ['acct'], ok(['bad'])), eff('right', { bad: L(0) })]
  tn('主體 每個帳號最多 3 次', [...s, claim({ kind: 'invariant', assert: o('lte', N('bad'), L(3)) })], 'holds')
  tn('主體 每個帳號最多 3 次，放兩個', [...s, claim({ kind: 'invariant', assert: o('lte', N('bad'), L(3)) })], 'holds', S(2))
  const a = tn('主體 用名詞指出來的反例', [...s, claim({ kind: 'invariant', assert: o('lte', N('bad'), L(2)) })], { v: 'fails', len: 3 }, S(2))
  if (a) { const v = a.cex.steps[0].params.acct; check('主體 同一個帳號', a.cex.steps.every(x => x.params.acct === v && x.who === undefined) && a.cex.start.for.acct === v && a.cex.start.nouns[`bad#=${v}`] === 0, a.cex) }
  // for 列了指出主體的名詞：就是那一個帳號；別的帳號登入成功不會讓這一個歸零
  tn('主體 for 就是那一個帳號', [...s, claim({ kind: 'absence', for: ['acct'], after: eq(N('bad'), L(3)), until: hap('right'), never: eq(N('bad'), L(0)) })], { v: 'holds', vacuous: false }, S(2))
  const W = x => ({ kind: 'call', operation: 'wrong', params: { acct: x }, choices: {}, outcome: 'ok' }), inv = [...s, claim({ kind: 'invariant', assert: o('lte', N('bad'), L(1)) })], st0 = { nouns: { 'bad#=a': 0, 'bad#=b': 0 }, for: { acct: 'a' } }
  rn('重放：同一個帳號錯兩次', inv, { start: st0, steps: [W('a'), W('a')] }, true)
  rn('重放：兩個帳號各錯一次', inv, { start: st0, steps: [W('a'), W('b')] }, false)
}
{
  // §1.2 creates 之後的值：effect、initial 四種組合
  const q = x => noun('q', int(0, 9), { ...per('cs'), ...x }), is = v => claim({ kind: 'invariant', assert: eq(N('q'), L(v)) })
  const w = v => [open(['q']), eff('open', { q: v })]
  tn('主體 有 effect、有 initial：用 effect', [cs, q({ initial: '1' }), ...w(L(5)), is(5)], 'holds')
  tn('主體 有 effect、沒有 initial', [cs, q({}), ...w(L(5)), is(5)], 'holds')
  tn('主體 沒有 effect、有 initial', [cs, q({ initial: '1' }), open(), op('set', [], ok(['q']), no()), cond('set', L(false)), eff('set', { q: L(2) }), is(1)], 'holds')
  const a = tn('主體 都沒有：不知道', [cs, q({}), open(), op('set', [], ok(['q']), no()), cond('set', L(false)), eff('set', { q: L(2) }), is(1)], 'unfinished')
  if (a) check('主體 都沒有不算猜的起點', a.guessedStart === false, a)
  // 建立的操作讀到新主體的名詞：讀到 initial，沒有就是不知道
  tn('主體 建立時讀到 initial', [cs, q({ initial: '1' }), ...w(plus1('q')), is(2)], 'holds')
  tn('主體 建立時沒有 initial 可以讀', [cs, q({}), ...w(plus1('q')), is(2)], 'unfinished')
  // 選填的也一樣：沒有人寫是什麼，不能當成「沒有」
  tn('主體 選填的沒有人寫：不知道', [cs, noun('q', opt(int(0, 9)), per('cs')), open(), op('set', [], ok(['q']), no()), cond('set', L(false)), eff('set', { q: L(2) }), claim({ kind: 'invariant', assert: not(o('isPresent', N('q'))) })], 'unfinished')
  // 還沒建立時不判斷，建立之後才問；已經有的不變
  tn('主體 建立之後的值不對', [cs, q({ initial: '1' }), ...w(L(5)), is(1)], { v: 'fails', len: 1 })
  tn('主體 建立別的，已經有的不變', [cs, q({ initial: '1' }), open(), op('set', [], ok(['q'])), eff('set', { q: L(2) }), claim({ kind: 'absence', after: hap('set'), never: eq(N('q'), L(1)) })], { v: 'holds', vacuous: false }, S(2))
}
{
  // 用名詞指出來、由操作建立的主體：新的就是參數或挑的值指的那一個，已經有了就不知道
  const ord = { ...lc('ord', 'new', { new: { pay: 'paid' }, paid: {} }) }; ord.data = { ...ord.data, ...perN('oid') }
  const oid = noun('oid', T), pay = op('pay', ['oid'], ok([], ev('ord', 'pay')), no()), inState = claim({ kind: 'invariant', assert: st('ord', 'new', 'paid') })
  tn('主體 參數給的編號可能已經有了', [ord, oid, op('place', ['oid'], ok([], { creates: 'ord' })), pay, inState], 'unfinished')
  tn('主體 fresh 挑的編號一定是新的', [ord, oid, op('place', [], ok([], { creates: 'ord', choices: [{ noun: 'oid', fresh: true }] })), pay, inState], 'holds', S(2))
  // 碰到的主體要已經存在：還沒下單不能付款，所以要兩步
  tn('主體 還沒建立的不能碰', [ord, oid, op('place', ['oid'], ok([], { creates: 'ord' })), pay, claim({ kind: 'reachability', assert: st('ord', 'paid') })], { v: 'holds', len: 2 })
}
{
  // §1.3 一次呼叫碰到兩種主體
  const O = lc('ord', 'new', { new: { ship: 'sent' }, sent: {} }), load = x => noun('load', int(0, 5), { initial: '0', ...x }), van = lc('van', 'idle', { idle: { x: 'busy' }, busy: {} })
  const goal = claim({ kind: 'reachability', assert: st('ord', 'sent') })
  const ship = ps => [op('ship', ps, ok(['load'], ev('ord', 'ship')), no()), eff('ship', { load: plus1('load') })]
  tn('主體 兩種、沒有參數指出來：不知道是哪一對', [O, van, load(per('van')), ...ship([]), goal], 'unfinished')
  const withN = (l, n) => ({ ...l, data: { ...l.data, ...perN(n) } }), oid = noun('oid', T), vid = noun('vid', T)
  tn('主體 兩種、都有參數指出來', [withN(O, 'oid'), oid, vid, load(perN('vid')), ...ship(['oid', 'vid']), goal], { v: 'holds', len: 1 })
  tn('主體 兩種、只有一種指出來', [withN(O, 'oid'), oid, van, load(per('van')), ...ship(['oid']), goal], 'unfinished')
  // 其中一種是這次建立的：可以任意配對
  const box = lc('box', 'made', { made: {} })
  tn('主體 兩種、其中一種是這次建立的', [O, box, op('ship', [], ok([], { ...ev('ord', 'ship'), creates: 'box' }), no()), goal], { v: 'holds', len: 1 })
  // 又用參數去找 "system" 清單裡的一筆
  const items = x => noun('items', list('id', { id: T }), { initial: [{ id: 'a' }], ...x }), it = noun('it', { type: 'ref', list: 'items' }), use = (...more) => [op('ship', ['it'], ok([], ev('ord', 'ship')), no()), ...more, goal]
  tn('主體 參數找 system 清單的一筆：不知道怎麼對應', [O, items(sys), it, ...use()], 'unfinished')
  tn('主體 只有 permission 讀到的是做的人', [O, items(sys), it, ...use(cond('ship', eq(N('it'), L('a')), 'no', 'permission'))], { v: 'holds', len: 1 })
  tn('主體 寫了是哪一個名詞指出來的', [withN(O, 'oid'), oid, items(sys), it, op('ship', ['oid', 'it'], ok([], ev('ord', 'ship')), no()), goal], { v: 'holds', len: 1 })
  rn('重放：不知道是哪一對的步驟不收', [O, van, load(per('van')), ...ship([]), goal], { start: { nouns: { load: 0 }, for: {}, subjects: { ord: 1, van: 1 } }, steps: [{ kind: 'call', operation: 'ship', params: {}, choices: {}, outcome: 'ok', who: { ord: 1, van: 1 } }] }, false)
}
{
  // 兩份 Lifecycle 說同一個主體：一張訂單剛好一筆付款
  const O = lc('ord', 'new', { new: { ship: 'sent' }, sent: {} }), P = x => ({ ...lc('pay', 'due', { due: { settle: 'done' }, done: {} }), data: { ...lc('pay', 'due', { due: { settle: 'done' }, done: {} }).data, ...x } })
  const both = op('both', [], ok([], { events: [{ lifecycleId: 'ord', event: 'ship', whenUnavailable: 'no' }, { lifecycleId: 'pay', event: 'settle', whenUnavailable: 'no' }] }), no())
  const same = claim({ kind: 'invariant', assert: any(all(st('ord', 'new'), st('pay', 'due')), all(st('ord', 'sent'), st('pay', 'done'))) })
  tn('主體 兩份 Lifecycle 同一個主體', [O, P(per('ord')), both, same], 'holds', S(2))
  // 沒寫的話是兩種主體，每一對各問一次：不知道是哪一對，可能配到別的
  tn('主體 兩份 Lifecycle 不同主體', [O, P({}), both, same], 'unfinished', S(2))
  // 跟著主體一起開始
  tn('主體 跟著一起建立', [O, P(per('ord')), op('place', [], ok([], { creates: 'ord' })), both, claim({ kind: 'reachability', assert: st('pay', 'done') })], { v: 'holds', len: 2 })
}
{
  // §2 happens 只算主張說的那一個主體；§1.3 環境事件、外面改的也各自發生
  const merge = op('merge', [], ok([], ev('cs', 'merge')), no()), once = claim({ kind: 'absence', after: hap('merge', 'ok'), never: hap('merge', 'ok') })
  tn('主體 merge 之後不會再 merge 一次', [cs, merge, once], { v: 'holds', vacuous: false }, S(2))
  const M = (n, outcome = 'ok') => ({ kind: 'call', operation: 'merge', params: {}, choices: {}, outcome, who: { cs: n } })
  rn('重放：別的變更集被 merge 不算', [cs, merge, once], { start: { nouns: {}, for: {}, subjects: { cs: 2 } }, steps: [M(1), M(2)] }, false)
  rn('重放：沒有第二個就不能碰', [cs, merge, claim({ kind: 'invariant', assert: not(hap('merge')) })], { start: { nouns: {}, for: {} }, steps: [M(2)] }, false)
  // 操作沒有碰到那種主體時，每一次都算
  tn('主體 沒碰到主體的操作每次都算', [cs, merge, op('ping', [], ok()), claim({ kind: 'absence', after: hap('merge', 'ok'), never: hap('ping') })], { v: 'fails', len: 2 })
  // 讀到的都是 system 的主張，靠 happens 看是哪一種
  const auto = lc('job', 'wait', { wait: { tick: 'done' }, done: {} })
  tn('主體 環境事件發生在每一個主體上', [auto, claim({ kind: 'reachability', assert: st('job', 'done') })], { v: 'holds', len: 1 }, S(2))
  // 條件讀到別種主體的資料：不知道是哪一對；讀到整個系統的就沒關係
  const g = x => noun('g', B, { outside: 'fixed', ...x }), done = claim({ kind: 'reachability', assert: st('job', 'done') })
  tn('主體 環境事件讀到別種主體', [auto, cs, g(per('cs')), evCond('job', 'tick', N('g')), done], 'unfinished')
  tn('主體 環境事件讀到整個系統的', [auto, cs, g(sys), evCond('job', 'tick', N('g')), done], { v: 'holds', len: 1 })
  const f = noun('f', B, { outside: 'free', ...per('job') })
  tn('主體 每一個各自變', [auto, f, claim({ kind: 'absence', after: st('job', 'done'), never: N('f') })], { v: 'fails' }, S(2))
}
{
  // §3.1 each 列主體
  const pay = lc('pay', 'due', { due: {} }), paid = noun('paid', B, { initial: false, ...per('pay') }), s = [pay, paid, op('settle', [], ok(['paid'])), eff('settle', { paid: L(true) })]
  const c = claim({ kind: 'eventually', when: L(true), assert: N('paid') })
  tn('主體 each 列了主體', [...s, must('settle', { each: [{ lifecycleId: 'pay' }] }), c], 'holds')
  tn('主體 each 列了主體，放兩個', [...s, must('settle', { each: [{ lifecycleId: 'pay' }] }), c], 'holds', S(2))
  // 沒列：只保證有某一筆付款做了，不能拿來說成立；放兩個時，一直做另一筆是公平的
  tn('主體 each 沒列主體，不能說成立', [...s, must('settle'), c], 'unfinished', S(1))
  tn('主體 each 沒列主體，一直做另一筆', [...s, must('settle'), c], 'fails', S(2))
  const X = n => ({ kind: 'call', operation: 'settle', params: {}, choices: {}, outcome: 'ok', who: { pay: n } }), cex = { start: { nouns: { paid: false, 'paid#2': false }, for: {}, subjects: { pay: 2 } }, steps: [X(2)], loop: [X(2)] }
  rn('重放：沒列主體，一直做另一筆是公平的', [...s, must('settle'), c], cex, true)
  rn('重放：列了主體就不公平', [...s, must('settle', { each: [{ lifecycleId: 'pay' }] }), c], cex, false)
  // 只看和主張有關的：open 會建立變更集，可是主張只看開過幾個，和哪一個無關 → 可以靠
  const cnt = noun('cnt', int(0, 9), { initial: '0', ...sys }), opened = [cs, cnt, open(['cnt']), eff('open', { cnt: L(1) }), must('open'), claim({ kind: 'eventually', when: L(true), assert: o('gte', N('cnt'), L(1)) })]
  tn('主體 保證和主張說的主體無關：可以靠', opened, 'holds', S(2))
  // 碰到的主體只是順便記一筆、和主張無關：一樣可以靠；做不做得到要看主體時就不行
  const mark = c => [cs, cnt, noun('z', B, { initial: false, ...per('cs') }), op('go', [], ok(['cnt', 'z']), no()), ...c, eff('go', { cnt: L(1), z: L(true) }), must('go'), claim({ kind: 'eventually', when: L(true), assert: o('gte', N('cnt'), L(1)) })]
  tn('主體 順便改到無關的名詞：可以靠', mark([]), 'holds')
  tn('主體 做不做得到要看主體：不能靠', mark([cond('go', not(N('z')))]), 'unfinished')
  // 用名詞指出來的主體：列那個參數就算列了
  const bill = [noun('bid', T), noun('paid', B, { initial: false, ...perN('bid') }), op('settle', ['bid'], ok(['paid'])), eff('settle', { paid: L(true) })]
  tn('主體 each 列指出主體的參數', [...bill, must('settle', { each: ['bid'] }), c], 'holds', S(2))
  tn('主體 each 沒列指出主體的參數', [...bill, must('settle'), c], 'fails', S(2))
  // 期限也一樣
  const h = { tickSeconds: 3600 }, now = noun('now', I, { outside: 'increasing' }), t0 = noun('t0', opt(I), { initial: null, ...per('pay') }), on = o('isPresent', N('t0'))
  const tm = x => [pay, now, t0, op('due', [], ok(['t0']), no()), cond('due', not(on)), eff('due', { t0: N('now') }), op('send', [], ok(['t0']), no()), cond('send', on), eff('send', { t0: { absent: true } }), must('send', { within: 'PT1H', ...x }), claim({ kind: 'invariant', assert: any(not(on), o('lte', o('sub', N('now'), N('t0')), D('PT1H'))) })]
  tn('主體 期限列了主體', tm({ each: [{ lifecycleId: 'pay' }] }), 'holds', h)
  tn('主體 期限沒列主體，不能說成立', tm({}), 'unfinished', h)
}
{
  // §5.1 要放幾個主體：開著的變更集數（整個系統一份）
  const cnt = noun('cnt', int(), { initial: '0', ...sys }), up = [open(['cnt']), eff('open', { cnt: plus1('cnt') })], shut = lc('cs', 'open', { open: { close: 'closed' }, closed: {} })
  const close = e => [op('close', [], ok(['cnt'], e), no()), eff('close', { cnt: minus1('cnt') })]
  const ge0 = claim({ kind: 'invariant', assert: o('gte', N('cnt'), L(0)) }), le = n => claim({ kind: 'invariant', assert: o('lte', N('cnt'), L(n)) }), r = (n, max = 5) => ({ subjects: n, max: { cnt: max }, min: { cnt: -3 } })
  tn('主體 開著的個數不會小於 0', [shut, cnt, ...up, ...close(ev('cs', 'close')), ge0], 'holds', r(2))
  // 關掉時沒看是不是還開著（只碰到，不看狀態）：同一個關兩次就變 −1
  const seen = noun('seen', B, { initial: false, ...per('cs') }), blind = [op('close', [], ok(['cnt', 'seen'])), eff('close', { cnt: minus1('cnt'), seen: L(true) })]
  tn('主體 沒看是不是還開著', [shut, cnt, seen, ...up, ...blind, ge0], { v: 'fails', len: 3 }, r(1))
  tn('主體 最多開 1 個：放兩個看得到', [shut, cnt, ...up, ...close(ev('cs', 'close')), le(1)], { v: 'fails', len: 2 }, r(2))
  lim('主體 最多開', tn('主體 最多開 2 個：放兩個看不到', [shut, cnt, ...up, ...close(ev('cs', 'close')), le(2)], 'unfinished', r(2)), 'subjects', true) // 放一個時沒有剛好 2 過：碰不到門檻（§5.1）
  tn('主體 最多開 2 個：放三個看得到', [shut, cnt, ...up, ...close(ev('cs', 'close')), le(2)], { v: 'fails', len: 3 }, r(3))
  // 有檢查：最多 1 個
  const guard = [op('open', [], ok(['cnt'], { creates: 'cs' }), no()), cond('open', o('lt', N('cnt'), L(1))), eff('open', { cnt: plus1('cnt') })]
  tn('主體 有檢查：最多開 1 個', [shut, cnt, ...guard, ...close(ev('cs', 'close')), le(1)], 'holds', r(2))
}
{
  // §5.1 會加也會減的整數：和清單的筆數同一套規則
  const c = noun('c', int(), { initial: '0', ...sys }), s = [c, op('up', [], ok(['c'])), eff('up', { c: plus1('c') }), op('dn', [], ok(['c'])), eff('dn', { c: minus1('c') })], le = n => claim({ kind: 'invariant', assert: o('lte', N('c'), L(n)) })
  lim('整數上限', tn('整數上限 只看上限以內，碰不到 5', [...s, le(5)], 'unfinished', { max: { c: 3 }, min: { c: -1 } }), 'max', true) // 上限由呼叫的人選
  // 會變的整數也要碰得到門檻（D555 (10)）
  {
    const a = noun('a', int(), { initial: '0', ...sys }), b = n => noun('b', int(), { initial: String(n), ...sys }), inv = assert => claim({ kind: 'invariant', assert })
    const both = (da, db, nb = 0) => [a, b(nb), op('go', [], ok(['a', 'b'])), eff('go', { a: o('add', N('a'), L(da)), b: o('add', N('b'), L(db)) })], top = (x, y = x) => ({ max: { a: x, b: y } }), gap = o('lte', N('a'), o('add', N('b'), L(5)))
    tn('整數門檻 a 加二、b 加一，a 只看到 4', [...both(2, 1), inv(gap)], 'unfinished', top(4)) // 差距最多 2
    tn('整數門檻 a 加二、b 加一，看得夠大', [...both(2, 1), inv(gap)], { v: 'fails', len: 6 }, top(14)) // 第 6 步 12 > 11
    tn('整數門檻 從 0 和 1 一起加一，a < b', [...both(1, 1, 1), inv(o('lt', N('a'), N('b')))], 'unfinished', top(7)) // 差距一直是 1
    lim('整數門檻', tn('整數門檻 從 0 和 0 一起加一，a ≤ b', [...both(1, 1), inv(o('lte', N('a'), N('b')))], 'holds', top(7)), 'max', true) // 一開始就相等，而且還放得下
    // 只有一個數：1 次加 1，剛好相等而且還放得下下一次，才看得到錯
    const one = (step, start = 0) => [noun('a', int(), { initial: String(start), ...sys }), op('go', [], ok(['a'])), eff('go', { a: o('add', N('a'), L(step)) })]
    tn('整數門檻 相等的那一刻放不下了', [...one(1, 3), inv(o('lte', N('a'), L(3)))], 'unfinished', { max: { a: 3 } }) // 下一步 4 才錯，被擋掉
    tn('整數門檻 相等的那一刻還放得下', [...one(1, 3), inv(o('lte', N('a'), L(3)))], { v: 'fails', len: 1 }, { max: { a: 4 } })
    // 一次加二跳過 5：真假都看過就夠。這個主張不管 a 是多少都對
    const cross = inv(any(o('lte', N('a'), L(5)), o('gt', N('a'), L(5))))
    tn('整數門檻 跳過相等，看過真假', [...one(2), cross], 'holds', { max: { a: 9 } }) // 5 ＋ 2 × 2
    tn('整數門檻 跳過相等，看過真假，上限給得比 §5.1 緊', [...one(2), cross], 'unfinished', { max: { a: 6 } })
    tn('整數門檻 跳過相等，還沒看過假的', [...one(2), cross], 'unfinished', { max: { a: 4 } })
    // 設定、上限寫在公式裡、減的方向
    tn('整數門檻 和設定比', [...one(1), noun('top', int(), { initial: '5' }), inv(o('lte', N('a'), N('top')))], 'unfinished', { max: { a: 3 } })
    tn('整數門檻 經過公式', [...one(1), noun('dbl', int(), { definedBy: { formula: 'fd' } }), rule({ expression: { formulas: { fd: { expression: o('add', N('a'), N('a')) } } } }), inv(o('lte', N('dbl'), L(8)))], 'unfinished', { max: { a: 3 } })
    tn('整數門檻 往負的方向', [...one(-1), inv(o('gte', N('a'), L(-5)))], 'unfinished', { min: { a: -2 } })
    tn('整數門檻 往負的方向，看得夠大', [...one(-1), inv(o('gte', N('a'), L(-5)))], { v: 'fails', len: 6 }, { min: { a: -6 } })
    tn('整數門檻 往負的方向，相等的那一刻放不下了', [...one(-1), inv(o('gte', N('a'), L(-3)))], 'unfinished', { min: { a: -3 } }) // 下一步 -4 才錯，被擋掉
    // 直接設成 4 不算「加 4」：一次最多加 1，a 是 4 時還放得下 5。往下減到超出 -2 被擋過，所以要看這一條
    tn('整數門檻 設成固定的數不算加', [a, op('inc', [], ok(['a']), no()), cond('inc', o('lt', N('a'), L(4))), eff('inc', { a: plus1('a') }), op('dec', [], ok(['a'])), eff('dec', { a: minus1('a') }), op('s4', [], ok(['a'])), eff('s4', { a: L(4) }), inv(o('lte', N('a'), L(4)))], 'holds', { max: { a: 6 }, min: { a: -2 } })
    // 設的值被擋掉過就一律當成放不下（D564 (1)）：只有 a 到 5 才設得成 9，a 是 3 時差得遠，也一樣
    tn('整數門檻 設的值被擋掉過，一律放不下', [noun('a', int(), { initial: '3', ...sys }), op('inc', [], ok(['a']), no()), cond('inc', o('lt', N('a'), L(6))), eff('inc', { a: plus1('a') }), op('s9', [], ok(['a']), no()), cond('s9', o('gte', N('a'), L(5))), eff('s9', { a: L(9) }), inv(o('gte', N('a'), L(3)))], 'unfinished', { max: { a: 8 } })
    // never、eventually、recoverability 也看；reachability 不用；沒有拿它來比的不用；沒有被擋下來過的不用
    tn('整數門檻 never', [...one(1), claim({ kind: 'absence', after: L(true), never: eq(N('a'), L(5)) })], 'unfinished', { max: { a: 3 } })
    tn('整數門檻 recoverability', [...one(1), claim({ kind: 'recoverability', assert: o('lte', N('a'), L(5)) })], 'unfinished', { max: { a: 3 } })
    tn('整數門檻 reachability', [...one(1), claim({ kind: 'reachability', assert: o('lte', N('a'), L(5)) })], 'holds', { max: { a: 3 } })
    tn('整數門檻 沒有被擋下來過', [a, op('go', [], ok(['a']), no()), eff('go', { a: plus1('a') }), cond('go', o('lt', N('a'), L(2))), inv(o('lte', N('a'), L(5)))], 'holds', { max: { a: 3 } })
    // 直接設成一個很大的數：被擋掉了，不能說 3 是最大的
    tn('整數門檻 設成 9 被擋掉', [...one(3).filter(x => x.kind === 'noun'), op('s3', [], ok(['a'])), eff('s3', { a: L(3) }), op('s9', [], ok(['a'])), eff('s9', { a: L(9) }), inv(o('lte', N('a'), L(3)))], 'unfinished', { max: { a: 3 } })
  }
  tn('整數上限 夠大就看得到', [...s, le(5)], { v: 'fails', len: 6 }, { max: { c: 7 }, min: { c: -1 } })
  tn('整數上限 沒給就用完預算', [...s, claim({ kind: 'invariant', assert: L(true) })], { v: 'unfinished', complete: false }, { maxStates: 50 })
  tn('整數上限 給了就看得完', [...s, claim({ kind: 'invariant', assert: L(true) })], { v: 'unfinished', complete: true }, { maxStates: 50, max: { c: 3 }, min: { c: -3 } }) // c 和主張無關，超出上限會擋住別的操作：整份都放時不能說成立
  tn('整數上限 無關的不放', [...s, claim({ kind: 'invariant', assert: L(true) })], { v: 'holds', complete: true }, { only: undefined })
  // 保證的事會超出上限：不能說「走不出去」
  const d = noun('d', B, { initial: false, ...sys })
  tn('整數上限 保證的事會超出', [c, d, op('up', [], ok(['c', 'd']), no(), { key: 'down', kind: 'failure', source: 'environment', changes: ['c'] }), cond('up', not(N('d'))), eff('up', { c: N('c'), d: L(true) }), eff('up', { c: plus1('c') }, 'down'), must('up'), claim({ kind: 'eventually', when: L(true), assert: N('d') })], 'unfinished', { max: { c: 3 } })
  // 有檢查、沒有被擋下來過
  tn('整數上限 沒有被擋下來', [c, op('up', [], ok(['c']), no()), cond('up', o('lt', N('c'), L(2))), eff('up', { c: plus1('c') }), op('dn', [], ok(['c']), no()), cond('dn', o('gt', N('c'), L(0))), eff('dn', { c: minus1('c') }), le(9)], 'holds', { max: { c: 4 }, min: { c: -2 } })
}
{
  // §5.3 都寫明時，走不到、沒有路是確定的
  const merge = [op('merge', [], ok([], ev('cs', 'merge')), no())]
  const a = tn('主體 merge 之後回不去', [cs, ...merge, claim({ kind: 'recoverability', when: isM, assert: st('cs', 'open') })], { v: 'fails', len: 1 })
  if (a) check('主體 沒有限定', a.limits.length === 0, a.limits)
  tn('主體 由操作建立的也一樣', [cs, open(), ...merge, claim({ kind: 'recoverability', when: isM, assert: st('cs', 'open') })], { v: 'fails', len: 2 })
  tn('主體 走不到', [cs, open(), ...merge, cond('merge', L(false)), claim({ kind: 'reachability', assert: isM })], 'fails')
  // 靠別的主體改的共用資料：要放好幾個去查，是限定
  const k = noun('k', int(0, 9), { initial: '0', ...sys }), z = noun('z', B, { initial: false, ...per('cs') })
  tn('主體 靠共用的資料就不是確定的', [cs, k, z, op('bump', [], ok(['k', 'z']), no()), cond('bump', not(N('z'))), eff('bump', { k: plus1('k'), z: L(true) }), ...merge, cond('merge', o('gte', N('k'), L(3))), claim({ kind: 'reachability', assert: isM })], 'unfinished', S(2))
  tn('主體 放三個就走得到', [cs, k, z, op('bump', [], ok(['k', 'z']), no()), cond('bump', not(N('z'))), eff('bump', { k: plus1('k'), z: L(true) }), ...merge, cond('merge', o('gte', N('k'), L(3))), claim({ kind: 'reachability', assert: isM })], { v: 'holds', len: 4 }, S(3)) // 要多少個就有多少個，不拿「也許只有一個」當反例（§1.2）
}
{
  // §1.1 fixed 沒有寫 per：別的主體讀到的是不知道；寫了就各有一份，或整個系統一份
  const k = noun('k', int(0, 9), { initial: '0', ...sys }), s = x => [cs, k, noun('flag', B, { outside: 'fixed', ...x }), noun('z', B, { initial: false, ...per('cs') }), op('mark', [], ok(['k', 'z']), no()), cond('mark', all(not(N('z')), N('flag'))), eff('mark', { k: plus1('k'), z: L(true) }), claim({ kind: 'invariant', assert: any(N('flag'), eq(N('k'), L(0))) })]
  tn('主體 fixed 沒寫 per，只放一個', s({}), 'unfinished', S(1)) // 別的主體有關係，放一個不能說成立（§5.1）
  tn('主體 fixed 沒寫 per，別的主體讀到不知道', s({}), 'unfinished', S(2))
  tn('主體 fixed 整個系統一份', s(sys), 'holds', S(2))
  tn('主體 fixed 每一個各一份', s(per('cs')), { v: 'fails', len: 1 }, S(2))
}

// ═══════════ 第五版：文字更新之後補的 ═══════════
const Lc = (key, initial, states, x = {}) => { const l = lc(key, initial, states); return { ...l, data: { ...l.data, ...x } } }
const textCond = (operationId, outcome = 'no', kind = 'condition') => rule({ anchors: [{ operationId, kind, outcome }] })
const textEv = (lifecycleId, event) => rule({ anchors: [{ lifecycleId, event, kind: 'condition' }] })
const inv = assert => claim({ kind: 'invariant', assert }), reachC = assert => claim({ kind: 'reachability', assert }), soon = assert => claim({ kind: 'eventually', when: L(true), assert })
const If = (condition, then, other) => ({ op: 'if', condition, then, else: other })
{
  // §5.1「沒有地方讀的參數」：試哪個值都一樣，不算限定。關掉之後回不去，而且沒有任何限定 → 確定的反例（§5.3）
  const c = lc('c', 'open', { open: { close: 'closed' }, closed: {} }), amount = noun('amount', int(0)), back = claim({ kind: 'recoverability', when: st('c', 'closed'), assert: st('c', 'open') })
  const cancel = (ps, ...more) => [c, amount, op('cancel', ps, ok([], ev('c', 'close')), no()), ...more]
  lim('沒讀的參數 整數', tn('沒讀的參數 整數', [...cancel(['amount']), back], { v: 'fails', len: 1 }), 'numbers/start', false)
  tn('沒讀的參數 走不到也是確定的', [...cancel(['amount'], cond('cancel', L(false))), reachC(st('c', 'closed'))], 'fails')
  // 時間點也一樣。規格有「現在」，可是主張和相關的操作都沒有讀它 → 主張和時間無關（§5.3）
  const now = noun('now', I, { outside: 'increasing' }), at = noun('at', I), h = { tickSeconds: 3600 }
  lim('沒讀的參數 時間點', tn('沒讀的參數 時間點', [...cancel(['at'], at, now), back], { v: 'fails', len: 1 }, h), 'numbers/start', false)
  tn('讀到現在就和時間有關', [...cancel(['at'], at, now, cond('cancel', o('lte', N('at'), N('now')))), back], 'unfinished', h)
  // 反方向：條件、permission、決策表、effect、with、each 任何一個讀到，就是限定
  const L1 = (name, batch, want, r) => lim(name, tn(name, batch, want, r), 'numbers/start', true)
  L1('讀到的參數 條件', [...cancel(['amount'], cond('cancel', o('gte', N('amount'), L(3)))), back], 'unfinished')
  L1('讀到的參數 permission', [...cancel(['amount'], cond('cancel', o('gte', N('amount'), L(3)), 'no', 'permission')), back], 'unfinished')
  L1('讀到的參數 決策表', [...cancel(['amount'], rule({ anchors: [{ operationId: 'cancel', kind: 'condition' }], decisionTable: { key: 'dt', inputs: ['amount'], rules: [{ when: { amount: { gte: '3' } }, then: { result: 'ok' } }, { when: { amount: { lt: '3' } }, then: { result: 'no' } }] } })), back], 'unfinished')
  const total = noun('total', int(0), { initial: '0', ...per('c') }), totalOp = [c, amount, total, op('cancel', ['amount'], ok(['total'], ev('c', 'close')), no()), eff('cancel', { total: N('amount') })]
  // total 是 0 以上，永遠不會是 −1：走不到，但 amount 只試了幾個值
  L1('讀到的參數 effect', [...totalOp, claim({ kind: 'recoverability', when: st('c', 'closed'), assert: any(st('c', 'open'), eq(N('total'), L(-1))) })], 'unfinished')
  L1('讀到的參數 with', [...cancel(['amount']), inv(not(hap('cancel', 'ok', { amount: L(-1) })))], 'holds')
  L1('讀到的參數 each', [...cancel(['amount']), must('cancel', { each: ['amount'] }), inv(st('c', 'open', 'closed'))], 'holds')
  // 指出主體的名詞：哪一個主體不一樣，不是「沒有人讀」
  L1('讀到的參數 指出主體', [noun('acct', int(0)), noun('on', B, { initial: false, ...perN('acct') }), op('go', ['acct'], ok(['on'])), eff('go', { on: L(true) }), inv(any(N('on'), not(N('on'))))], 'holds')
  // 參數會擋住 fresh（§1.1「和這次呼叫的參數不同」）：e 是 2 才挑得到 1，e 是 1 才挑得到 2，兩個值都要試
  const x = noun('x', int(1, 2)), p = noun('p', int(1, 2)), e = noun('e', int(1, 2)), items = noun('items', list('id', { id: int(1, 2) }), { initial: [], ...sys })
  tn('沒讀的參數 擋得住 fresh', [x, e, p, items, op('mk', ['e'], ok(['items'], { choices: [{ noun: 'x', fresh: true }] })), eff('mk', { items: add({ id: N('x') }) }), op('look', ['e'], ok(), no()), cond('look', has('items', 'id', N('e'))), claim({ kind: 'reachability', for: ['p'], assert: has('items', 'id', N('p')) })], { v: 'holds', len: 1 })
}
{
  // 限定、猜的起點、和時間有沒有關係，都只看和主張有關的（§1.2 最後一點、§5.3、§6）
  const c = lc('c', 'open', { open: { close: 'closed' }, closed: {} }), cancel = op('cancel', [], ok([], ev('c', 'close')), no()), back = claim({ kind: 'recoverability', when: st('c', 'closed'), assert: st('c', 'open') })
  const g = tn('無關的名詞沒寫 initial 不影響', [c, cancel, noun('memo', B, sys), op('jot', [], ok(['memo'])), eff('jot', { memo: L(true) }), back], { v: 'fails', len: 1 })
  if (g) check('無關的名詞沒寫 initial 不算猜的起點', g.guessedStart === false, g)
  const g2 = tn('有關的名詞沒寫 initial', [c, op('cancel', [], ok([], ev('c', 'close')), no()), cond('cancel', N('memo')), noun('memo', B, sys), op('jot', [], ok(['memo'])), eff('jot', { memo: L(true) }), back], { v: 'unfinished', given: 'fails' })
  if (g2) check('有關的名詞沒寫 initial 是猜的起點', g2.guessedStart === true, g2)
  tn('無關的操作的參數不算限定', [c, cancel, noun('amount', int(0)), noun('memo', int(0), { initial: '0', ...sys }), op('jot', ['amount'], ok(['memo'])), eff('jot', { memo: If(o('gt', N('amount'), L(3)), L(1), L(0)) }), back], { v: 'fails', len: 1 })
  // 無關的 free、fixed 的數字沒有試完，也不算限定
  for (const outside of ['free', 'fixed']) tn(`無關的 ${outside} 的數字不算限定`, [c, cancel, noun('temp', int(0), { outside, ...sys }), noun('memo', B, { initial: false, ...sys }), op('jot', [], ok(['memo']), no()), cond('jot', o('gt', N('temp'), L(3))), eff('jot', { memo: L(true) }), back], { v: 'fails', len: 1 })
  const tempCond = outside => [c, cancel, cond('cancel', o('gt', N('temp'), L(3))), noun('temp', int(0), { outside, ...sys })]
  tn('有關的 free 的數字是限定', [...tempCond('free'), back], 'unfinished', { wide: null })
  // fixed 的值沒有試完是起點的事：從走到的那個時刻往後走，中間沒有限定，反例照樣確定（§5.3）；說走不到才受影響
  tn('有關的 fixed 的數字：從那裡走不回去', [...tempCond('fixed'), back], { v: 'fails', len: 1 }, { wide: null })
  tn('有關的 fixed 的數字：說走不到是限定', [...tempCond('fixed'), reachC(eq(N('temp'), L(-1)))], 'unfinished', { wide: null })
  tn('無關的 fixed 的數字：說走不到不是限定', [...tempCond('fixed'), cond('cancel', L(false)), noun('other', B, { initial: false, ...sys }), reachC(N('other'))], 'fails', { wide: null })
  // §5.1 數字的候選值：規格裡寫 7，就要試到 8；沒有給 wide 時照這條規則
  tn('數字的候選值 出現的數和前後一格', [c, cancel, cond('cancel', o('gt', N('q'), L(7))), noun('q', int(0), { outside: 'fixed', ...sys }), reachC(st('c', 'closed'))], { v: 'holds', len: 1 }, { wide: null })
  tn('無關的操作讀到現在，主張還是和時間無關', [c, cancel, noun('now', I, { outside: 'increasing' }), noun('memo', opt(I), { initial: null, ...sys }), op('jot', [], ok(['memo'])), eff('jot', { memo: N('now') }), back], { v: 'fails', len: 1 }, { tickSeconds: 3600, maxStates: 2000 })
}
{
  // §1.1、§6 第 5 點：相關的操作會改、做完可能不合型別的名詞也要寫 per
  const und = (name, batch, missing, r) => { const a = tn(name, batch, missing ? 'undeclared' : 'holds', r); if (a && missing) check(`${name}：少寫的`, JSON.stringify([...a.missing].sort()) === JSON.stringify([...missing].sort()), a.missing) }
  const c = lc('c', 'open', { open: { merge: 'merged' }, merged: {} }), fine = inv(st('c', 'open', 'merged')), merge = (changes, set, ...more) => [c, op('merge', [], ok(changes, ev('c', 'merge')), no()), ...(set ? [eff('merge', set)] : []), ...more, fine]
  const k = (type, x = {}) => noun('k', type, { initial: '0', ...x })
  und('可能不合型別 有上限的加一', merge(['k'], { k: plus1('k') }, k(int(0, 5))), ['k'])
  und('可能不合型別 條件先擋掉也算', merge(['k'], { k: plus1('k') }, k(int(0, 5)), cond('merge', o('lt', N('k'), L(5)))), ['k'])
  und('可能不合型別 沒有上限的加一不用', merge(['k'], { k: plus1('k') }, k(int(0))), null)
  und('可能不合型別 沒有下限的減一不用', merge(['k'], { k: minus1('k') }, k(int(undefined, 5))), null)
  und('可能不合型別 effect 自己擋住就不用', merge(['k'], { k: If(o('lt', N('k'), L(5)), plus1('k'), N('k')) }, k(int(0, 5))), null)
  und('可能不合型別 effect 擋錯數字', merge(['k'], { k: If(o('lt', N('k'), L(6)), plus1('k'), N('k')) }, k(int(0, 5))), ['k'])
  und('可能不合型別 沒有寫 effect 不用', merge(['k'], null, k(int(0, 5))), null)
  und('可能不合型別 固定的值合型別', merge(['k'], { k: L(3) }, k(int(0, 5))), null)
  und('可能不合型別 固定的值超出', merge(['k'], { k: L(6) }, k(int(0, 5))), ['k'])
  und('可能不合型別 必填的存進選填的', merge(['b'], { b: N('maybe') }, noun('b', B, { initial: false }), noun('maybe', opt(B), { initial: true })), ['b'])
  und('可能不合型別 選填的存進選填的不用', merge(['b'], { b: N('maybe') }, noun('b', opt(B), { initial: false }), noun('maybe', opt(B), { initial: true })), null)
  // 不相關的操作改的不算。整份看時 tick 會走到不合型別，所以只放相關的（§6「不相關的操作會走到『不知道會變成什麼』」）
  und('可能不合型別 不相關的操作改的不用', [...merge([], null), k(int(0, 5)), op('tick', [], ok(['k'])), eff('tick', { k: plus1('k') })], null, { only: { operations: ['merge'], nouns: [] } })
  // 寫了 per 就不缺
  und('可能不合型別 寫了就好', merge(['k'], { k: If(o('lt', N('k'), L(5)), plus1('k'), N('k')) }, k(int(0, 5), sys)), null)
  // 清單：maxItems、識別值重複；fresh 挑的不會重複
  const log = (type, x = {}) => noun('log', type, { initial: [], ...x }), id = noun('id', T)
  const mk = (type, params, choices, set, ...more) => [c, log(type), id, op('merge', params, ok(['log'], { ...ev('c', 'merge'), ...choices }), no()), eff('merge', { log: set }), ...more, fine]
  const plain = { type: 'list', fields: { k: B } }, ids = list('id', { id: T }), byFresh = { choices: [{ noun: 'id', fresh: true }] }
  und('可能不合型別 清單新增、沒有上限不用', mk(plain, [], {}, add({ k: L(true) })), null)
  und('可能不合型別 清單有 maxItems', mk({ ...plain, maxItems: 9 }, [], {}, add({ k: L(true) })), ['log'])
  und('可能不合型別 識別值由參數給', mk(ids, ['id'], {}, add({ id: N('id') })), ['log'])
  und('可能不合型別 識別值由 fresh 挑不用', mk(ids, [], byFresh, add({ id: N('id') })), null)
  // 看合不合型別時，fresh 挑的是它的型別裡的任何一個值
  const num = noun('num', int(1, 9)), byNum = { choices: [{ noun: 'num', fresh: true }] }
  und('可能不合型別 fresh 挑的整數存進比較小的', [c, k(int(0, 5)), num, op('merge', [], ok(['k'], { ...ev('c', 'merge'), ...byNum }), no()), eff('merge', { k: N('num') }), fine], ['k'])
  // 存得下，不會因為第 5 點相關。可是 num 用得完，k 存著它，是同一組（§1.1）：k 佔著的值不能再挑，所以照 §6 第 8 點相關，也要寫 per
  und('可能不合型別 fresh 挑的整數存得下', [c, k(int(0, 9)), num, op('merge', [], ok(['k'], { ...ev('c', 'merge'), ...byNum }), no()), eff('merge', { k: N('num') }), fine], ['k'])
  und('可能不合型別 挑的整數存得下，不是 fresh', [c, k(int(0, 9)), num, op('merge', [], ok(['k'], { ...ev('c', 'merge'), choices: [{ noun: 'num' }] }), no()), eff('merge', { k: N('num') }), fine], null)
  und('可能不合型別 fresh 又有 maxItems', mk({ ...ids, maxItems: 9 }, [], byFresh, add({ id: N('id') })), ['log'])
  // 先移掉同一個識別值的那一筆再新增，不會重複；全部移掉再加，不會超過
  und('可能不合型別 先移掉同一筆再新增不用', mk(ids, ['id'], {}, { edit: { remove: { as: 'r', where: eq(F('id'), N('id')) }, add: [{ record: { id: N('id') } }] } }), null)
  und('可能不合型別 全部移掉再新增不用', mk({ ...ids, maxItems: 1 }, ['id'], {}, { edit: { remove: { as: 'r' }, add: [{ record: { id: N('id') } }] } }), null)
  const rows = list('id', { id: T, n: int(0, 2) })
  und('可能不合型別 改清單的欄位', mk(rows, [], {}, change({ n: o('add', F('n'), L(1)) })), ['log'])
  und('可能不合型別 where 先擋住就不用', mk(rows, [], {}, change({ n: o('add', F('n'), L(1)) }, o('lt', F('n'), L(2)))), null)
  // §6 第 6 點：相關的操作會移除一筆、又有 ref 指到的清單，和那些 ref
  const it = noun('it', { type: 'ref', list: 'log' }), cur = noun('cur', opt({ type: 'ref', list: 'log' }), { initial: null }), pickIt = [op('pick', ['it'], ok(['cur'])), eff('pick', { cur: N('it') })]
  und('移除 沒有 ref 指到就不用', mk(ids, [], {}, remove(eq(F('id'), L('a')))), null)
  und('只有新增、有 ref 指到也不用', [...mk(ids, [], byFresh, add({ id: N('id') })), it, cur, ...pickIt], null)
  und('移除 有 ref 指到', [...mk(ids, [], {}, remove(eq(F('id'), L('a')))), it, cur, ...pickIt], ['log', 'cur'])
  und('ref 沒有人移除就不用', [...mk(plain, [], {}, add({ k: L(true) })), noun('doc', ids, { initial: [{ id: 'a' }] }), noun('it', { type: 'ref', list: 'doc' }), noun('cur', opt({ type: 'ref', list: 'doc' }), { initial: null }), ...pickIt], null)
  // §6 第 7 點：相關的 Lifecycle 的環境事件，條件讀到的名詞也相關
  const job = lc('job', 'wait', { wait: { tick: 'done' }, done: {} }), bump = [op('bump', [], ok(['k'])), eff('bump', { k: plus1('k') })]
  und('環境事件的條件讀到的也要寫', [job, k(int(0)), ...bump, evCond('job', 'tick', o('lt', N('k'), L(3))), inv(st('job', 'wait', 'done'))], ['k'])
  und('環境事件的條件沒有讀到就不用', [job, k(int(0)), ...bump, evCond('job', 'tick', st('job', 'wait')), inv(st('job', 'wait', 'done'))], null)
  // §6 第 2 點：相關的操作透過無關的名詞碰到車，建立車的操作也相關，它的條件讀到的也算
  const car = lc('car', 'idle', { idle: {} }), trips = noun('trips', int(0), { initial: '0', ...per('car') }), quota = noun('quota', B, { initial: false }), allow = [op('allow', [], ok(['quota'])), eff('allow', { quota: L(true) })]
  const addCar = [op('addCar', [], ok([], { creates: 'car' }), no()), cond('addCar', N('quota'))]
  und('碰到的主體，建立它的操作也相關', [...merge(['trips'], { trips: plus1('trips') }, car, trips, quota), ...allow, ...addCar], ['quota'])
  und('沒有碰到的主體，建立它的操作不相關', [...merge([], null, car, trips, quota), ...allow, ...addCar], null)
  // 一路推下去：建立車的操作又碰到另一種主體（車庫），建立車庫的也相關
  const depot = lc('depot', 'on', { on: {} }), cap = noun('cap', int(0), { initial: '0', ...per('depot') })
  und('建立的操作碰到的主體也往下推', [...merge(['trips'], { trips: plus1('trips') }, car, trips, quota, depot, cap), ...allow, op('addCar', [], ok(['cap'], { creates: 'car' })), eff('addCar', { cap: plus1('cap') }), op('build', [], ok([], { creates: 'depot' }), no()), cond('build', N('quota'))], ['quota'])
}
{
  // §1.3 第 1 種：讀到或改到一個有操作會改、無關、沒寫 per 的名詞，這一步只算可能做得到
  const c = lc('c', 'open', { open: { merge: 'merged' }, merged: {} }), k = x => noun('k', int(0), { initial: '0', ...x }), goal = reachC(st('c', 'merged'))
  const merge = [op('merge', [], ok(['k'], ev('c', 'merge')), no()), eff('merge', { k: plus1('k') })]
  tn('無關、沒寫 per：不知道有沒有碰到別種主體', [c, k({}), ...merge, goal], 'unfinished')
  tn('無關、寫了整個系統一份', [c, k(sys), ...merge, goal], { v: 'holds', len: 1 })
  tn('無關、寫了同一種主體', [c, k(per('c')), ...merge, goal], { v: 'holds', len: 1 })
  // 只是讀到也算：k 由別的操作改，merge 的無關的 effect 讀它
  const other = [op('tick', [], ok(['k'])), eff('tick', { k: plus1('k') })], note = noun('note', int(0), { initial: '0', ...sys })
  tn('無關、沒寫 per，只是讀到', [c, k({}), note, ...other, op('merge', [], ok(['note'], ev('c', 'merge')), no()), eff('merge', { note: N('k') }), goal], 'unfinished')
  // 沒有操作會改的（設定）不算
  tn('讀到沒有操作會改的不算', [c, k({}), op('merge', [], ok([], ev('c', 'merge')), no()), cond('merge', eq(N('k'), L(0))), goal], { v: 'holds', len: 1 })
  // 只算可能做得到的操作，它的保證不能拿來說成立（§5.3）
  const each = { each: [{ lifecycleId: 'c' }] }, done = soon(st('c', 'merged'))
  tn('可能做得到的保證不能靠', [c, k({}), ...merge, must('merge', each), done], 'unfinished')
  tn('確定做得到的保證可以靠', [c, k(sys), ...merge, must('merge', each), done], 'holds')
}
{
  // §1.3 第 2 種、§1.5：環境事件的條件只有文字，可能成立也可能不成立
  const job = lc('job', 'wait', { wait: { tick: 'done' }, done: {} }), done = reachC(st('job', 'done')), stay = inv(st('job', 'wait'))
  tn('環境事件只有文字：不能說走得到', [job, textEv('job', 'tick'), done], 'unfinished')
  tn('環境事件只有文字：也不能說不會發生', [job, textEv('job', 'tick'), stay], 'unfinished')
  tn('環境事件沒有條件：走得到', [job, done], { v: 'holds', len: 1 })
  // 都要成立：另一個條件確定不成立，就不會發生；另一個成立，還是不知道
  tn('環境事件只有文字，另一個不成立', [job, textEv('job', 'tick'), evCond('job', 'tick', L(false)), stay], 'holds')
  tn('環境事件只有文字，另一個成立', [job, textEv('job', 'tick'), evCond('job', 'tick', L(true)), stay], 'unfinished')
  // 有操作觸發的不是環境事件，不看這裡的條件
  tn('有操作觸發的事件不看文字條件', [job, textEv('job', 'tick'), op('go', [], ok([], ev('job', 'tick')), no()), done], { v: 'holds', len: 1 })
  // 操作的條件只有文字也一樣（§1.5）
  const go = op('go', [], ok([], ev('job', 'tick')), no())
  for (const kind of ['condition', 'permission']) {
    tn(`操作的 ${kind} 只有文字：不能說走得到`, [job, go, textCond('go', 'no', kind), done], 'unfinished')
    tn(`操作的 ${kind} 只有文字：也不能說不會發生`, [job, go, textCond('go', 'no', kind), stay], 'unfinished')
    tn(`操作的 ${kind} 只有文字：可能不通過`, [job, go, textCond('go', 'no', kind), inv(not(hap('go', 'no')))], 'unfinished')
  }
}
{
  // §1.3：條件只讀到狀態，也算碰到那種主體
  const pay = lc('pay', 'due', { due: { settle: 'done' }, done: {} }), cnt = noun('cnt', int(0, 9), { initial: '0', ...sys }), mkPay = op('mkPay', [], ok([], { creates: 'pay' }))
  const note = (...more) => [op('note', [], ok(['cnt']), no()), eff('note', { cnt: L(1) }), ...more], got = reachC(eq(N('cnt'), L(1)))
  tn('只讀狀態也要先有那個主體', [pay, cnt, mkPay, ...note(cond('note', st('pay', 'due'))), got], { v: 'holds', len: 2 })
  tn('沒讀狀態就不用', [pay, cnt, mkPay, ...note(), got], { v: 'holds', len: 1 })
  tn('effect 讀到狀態也算', [pay, cnt, mkPay, op('note', [], ok(['cnt'])), eff('note', { cnt: If(st('pay', 'due'), L(1), L(2)) }), got], { v: 'holds', len: 2 })
  // 兩種主體：一種只讀到狀態 → 不知道是哪一對
  const ord = lc('ord', 'new', { new: { ship: 'sent' }, sent: {} }), van = lc('van', 'idle', { idle: { go: 'busy' }, busy: {} }), ship = (...more) => [op('ship', [], ok([], ev('ord', 'ship')), no()), ...more], sent = reachC(st('ord', 'sent'))
  tn('只讀到另一種主體的狀態：不知道是哪一對', [ord, van, ...ship(cond('ship', st('van', 'idle'))), sent], 'unfinished')
  tn('只碰到一種', [ord, van, ...ship(cond('ship', st('ord', 'new'))), sent], { v: 'holds', len: 1 })
  // 讀到整個系統一份的 Lifecycle 不算碰到主體
  tn('讀到整個系統的狀態不算', [ord, Lc('mode', 'on', { on: {} }, sys), ...ship(cond('ship', st('mode', 'on'))), sent], { v: 'holds', len: 1 })
  // 環境事件的條件讀到別種主體的狀態，配對的規則相同
  tn('環境事件讀到別種主體的狀態', [ord, van, evCond('ord', 'ship', st('van', 'idle')), sent], 'unfinished')
  tn('環境事件讀到自己的狀態', [ord, van, evCond('ord', 'ship', st('ord', 'new')), sent], { v: 'holds', len: 1 })
  // §2：讀到的都是整個系統的，看 happens 的操作碰到哪幾種主體——只讀狀態也算。同一筆付款只結一次
  const settle = op('settle', [], ok([], ev('pay', 'settle')), no()), peek = [op('peek', [], ok(), no()), cond('peek', st('pay', 'due'))]
  tn('happens 的操作只讀狀態，也是問同一個', [pay, settle, ...peek, claim({ kind: 'absence', after: hap('settle', 'ok'), never: hap('peek', 'ok') })], { v: 'holds', vacuous: false }, S(2))
  // §3.1：做不做得到要看狀態，each 沒有列那種主體，不能說成立
  const due = x => [lc('pay', 'due', { due: {} }), cnt, ...note(cond('note', st('pay', 'due'))), must('note', x), soon(eq(N('cnt'), L(1)))]
  tn('做不做得到要看狀態：沒列主體不能靠', due({}), 'unfinished')
  tn('做不做得到要看狀態：列了就可以', due({ each: [{ lifecycleId: 'pay' }] }), 'unfinished') // 只放一個
  tn('做不做得到要看狀態：列了就可以（放兩個）', due({ each: [{ lifecycleId: 'pay' }] }), 'holds', S(2))
}
{
  // §6 的例子：ship 順便把車的趟數加一，車由 addCar 建立。沒有人保證 addCar → 訂單不一定會送出
  const ord = Lc('ord', 'new', { new: { ship: 'sent' }, sent: {} }, perN('oid')), car = Lc('car', 'idle', { idle: {} }, perN('vid')), oid = noun('oid', T), vid = noun('vid', T)
  const trips = x => noun('trips', int(0), { initial: '0', ...perN('vid'), ...x }), done = soon(st('ord', 'sent'))
  const taken = { key: 'taken', kind: 'failure', changes: [] }, addCar = op('addCar', ['vid'], ok([], { creates: 'car', whenExists: 'taken' }), taken)
  const s = (changes, ps, ...more) => [ord, car, oid, vid, trips({}), op('ship', ps, ok(changes, ev('ord', 'ship')), no()), ...(changes.length ? [eff('ship', { trips: plus1('trips') })] : []), addCar, must('ship', { each: ['oid'] }), ...more, done]
  tn('碰到車：沒有人保證有車', s(['trips'], ['oid', 'vid']), 'fails')
  tn('碰到車：保證有車就成立', s(['trips'], ['oid', 'vid'], must('addCar')), 'holds')
  tn('沒有碰到車：不用車', s([], ['oid']), 'holds')
  // 只放和主張有關的（range.only）：趟數的值不放，碰到車照算（format.md）
  const only = { only: { operations: ['ship', 'addCar'], nouns: [] } }
  tn('只放有關的，碰到車照算', s(['trips'], ['oid', 'vid']), 'fails', only)
  tn('只放有關的，保證有車就成立', s(['trips'], ['oid', 'vid'], must('addCar')), 'holds', only)
  // 看不出是哪一輛（沒有 vid）：只算可能做得到
  tn('只放有關的，看不出是哪一對', [ord, Lc('car', 'idle', { idle: {} }), oid, noun('trips', int(0), { initial: '0', ...per('car') }), op('ship', ['oid'], ok(['trips'], ev('ord', 'ship')), no()), eff('ship', { trips: plus1('trips') }), reachC(st('ord', 'sent'))], 'unfinished', { only: { operations: ['ship'], nouns: [] } })
  // 沒寫 per 的無關的名詞，值不放，照樣只算可能
  const c = lc('c', 'open', { open: { merge: 'merged' }, merged: {} })
  tn('只放有關的，沒寫 per 的照樣不知道', [c, noun('k', int(0), { initial: '0' }), op('merge', [], ok(['k'], ev('c', 'merge')), no()), eff('merge', { k: plus1('k') }), reachC(st('c', 'merged'))], 'unfinished', { only: { operations: ['merge'], nouns: [] } })
  // 該寫的照整份規格看，和放了什麼無關
  tn('只放有關的，該寫的照樣要寫', [c, noun('k', int(0, 5), { initial: '0' }), op('merge', [], ok(['k'], ev('c', 'merge')), no()), eff('merge', { k: plus1('k') }), reachC(st('c', 'merged'))], 'undeclared', { only: { operations: ['merge'], nouns: [] } })
}
{
  // §1.4 第 3 點 whenExists。signup 還開著才可以註冊；用掉事件之後狀態不變
  const acct = noun('acct', T), account = Lc('account', 'fresh', { fresh: { lock: 'locked' }, locked: {} }, perN('acct')), signup = Lc('signup', 'on', { on: { use: 'on', stop: 'off' }, off: {} }, sys)
  const f = key => ({ key, kind: 'failure', changes: [] }), good = x => ({ key: 'registered', kind: 'success', changes: [], creates: 'account', events: [{ lifecycleId: 'signup', event: 'use', whenUnavailable: 'closed' }], ...x })
  const reg = x => op('register', ['acct'], f('blocked'), f('closed'), f('taken'), good({ whenExists: 'taken', ...x })), shut = op('shut', [], ok([], ev('signup', 'stop')), no()), lock = op('lock', ['acct'], ok([], ev('account', 'lock')), no())
  const s = [acct, account, signup, reg(), shut, lock]
  tn('whenExists 已經有了就換掉', [...s, reachC(hap('register', 'taken'))], { v: 'holds', len: 2 })
  tn('whenExists 換掉之後什麼都知道', [...s, inv(st('account', 'fresh', 'locked'))], 'unfinished')
  tn('whenExists 換掉之後什麼都知道（放兩個）', [...s, inv(st('account', 'fresh', 'locked'))], 'holds', { subjects: 2 })
  tn('沒寫 whenExists 就不知道', [acct, account, signup, reg({ whenExists: undefined }), shut, lock, inv(st('account', 'fresh', 'locked'))], 'unfinished')
  // 換掉之後不建立、不改資料：鎖住的不會變回新的
  tn('whenExists 不會重新建立', [...s, claim({ kind: 'absence', after: st('account', 'locked'), never: st('account', 'fresh') })], 'unfinished')
  tn('whenExists 不會重新建立（放兩個）', [...s, claim({ kind: 'absence', after: st('account', 'locked'), never: st('account', 'fresh') })], { v: 'holds', vacuous: false }, { subjects: 2 })
  // 還沒有的那一個不會換掉：剛建立的那一步不是 taken，所以第一步走不到 taken
  tn('whenExists 還沒有就照常建立', [...s, reachC(hap('register', 'registered'))], { v: 'holds', len: 1 })
  // 註冊關了：不管帳號有沒有都是 closed（第 2 點先做）
  tn('whenUnavailable 先於 whenExists', [...s, claim({ kind: 'absence', after: st('signup', 'off'), never: hap('register', 'taken') })], 'unfinished')
  tn('whenUnavailable 先於 whenExists（放兩個）', [...s, claim({ kind: 'absence', after: st('signup', 'off'), never: hap('register', 'taken') })], { v: 'holds', vacuous: false }, { subjects: 2 })
  tn('註冊關了、帳號已經有了是 closed', [...s, reachC(hap('register', 'closed'))], { v: 'holds', len: 3 })
  // happens 也算對已經有的那一個做的；別的帳號註冊不算
  const twice = [...s, claim({ kind: 'absence', after: hap('register', 'registered'), never: hap('register', 'taken') })]
  tn('whenExists 算對已經有的那一個做的', twice, { v: 'fails', len: 2 }, S(2))
  const R = (v, outcome) => ({ kind: 'call', operation: 'register', params: { acct: v }, choices: {}, outcome }), start = { nouns: {}, for: { acct: 'a' } }
  rn('重放：同一個帳號再註冊一次', twice, { start, steps: [R('a', 'registered'), R('a', 'taken')] }, true)
  rn('重放：別的帳號註冊兩次不算', twice, { start, steps: [R('a', 'registered'), R('b', 'registered'), R('b', 'taken')] }, false)
  rn('重放：已經有了不會再建立', twice, { start, steps: [R('a', 'registered'), R('a', 'registered')] }, false)
  rn('重放：還沒有不會換掉', twice, { start, steps: [R('a', 'taken')] }, false)
  // 自己建立的主體，事件從初始狀態開始判斷（第 2 點），已經有的那一個鎖住了也一樣：用得了，所以輪到第 3 點，是 taken 不是 closed
  const regLock = [acct, account, op('register', ['acct'], f('closed'), f('taken'), good({ whenExists: 'taken', events: [{ lifecycleId: 'account', event: 'lock', whenUnavailable: 'closed' }] }))]
  tn('自己建立的主體的事件從初始狀態判斷', [...regLock, inv(not(hap('register', 'closed')))], 'holds')
  tn('自己建立的主體的事件從初始狀態判斷：換成 taken', [...regLock, reachC(hap('register', 'taken'))], { v: 'holds', len: 2 })
  // 由參數指出來：條件讀到的是它現在的值（§1.2）。鎖住的帳號再註冊，是 blocked
  tn('條件讀到已經有的那一個', [...s, cond('register', not(st('account', 'locked')), 'blocked'), reachC(hap('register', 'blocked'))], { v: 'holds', len: 3 })
  tn('條件讀到已經有的那一個：沒鎖就不會', [...s, cond('register', not(st('account', 'locked')), 'blocked'), claim({ kind: 'absence', after: hap('register', 'registered'), until: hap('lock'), never: hap('register', 'blocked') })], 'unfinished')
  tn('條件讀到已經有的那一個：沒鎖就不會（放兩個）', [...s, cond('register', not(st('account', 'locked')), 'blocked'), claim({ kind: 'absence', after: hap('register', 'registered'), until: hap('lock'), never: hap('register', 'blocked') })], 'holds', { subjects: 2 })

  // 系統挑的（不是 fresh）：先挑，再看有沒有；條件和限制讀到的照新的主體算
  const id = noun('id', E('A', 'B')), box = Lc('box', 'fresh', { fresh: { lock: 'locked' }, locked: {} }, perN('id')), lockBox = op('lockBox', ['id'], ok([], ev('box', 'lock')), no())
  const plain = Lc('box', 'fresh', { fresh: {} }, perN('id')), pick = (x = {}) => op('pick', [], f('taken'), ok([], { creates: 'box', whenExists: 'taken', choices: [{ noun: 'id' }], ...x }))
  tn('挑到已經有的就換掉', [id, box, pick(), reachC(hap('pick', 'taken'))], { v: 'holds', len: 2 })
  tn('挑的限制讀到的是新的主體', [id, box, pick(), lockBox, choice('pick', st('box', 'fresh')), claim({ kind: 'absence', after: st('box', 'locked'), never: hap('pick', 'taken') })], { v: 'fails', len: 3 })
  tn('挑到已經有的，沒寫 whenExists 就不知道', [id, plain, pick({ whenExists: undefined }), inv(st('box', 'fresh'))], 'unfinished')
  tn('挑到已經有的，寫了就都知道', [id, plain, pick(), inv(st('box', 'fresh'))], 'holds')
  const P = (outcome, choices, x = {}) => ({ kind: 'call', operation: 'pick', params: {}, choices, outcome, ...x }), took = [id, box, pick(), claim({ kind: 'absence', after: hap('pick', 'ok'), never: hap('pick', 'taken') })]
  rn('重放：挑到已經有的', took, { start: { nouns: {}, for: { id: 'A' } }, steps: [P('ok', { id: 'A' }), P('taken', {})] }, true)

  // §3.2：whenExists 指的失敗什麼都不列，不算做得到，也不算做了
  const only1 = Lc('box', 'fresh', { fresh: {} }, perN('one')), one = noun('one', E('A')), pick1 = op('pick', [], f('taken'), ok([], { creates: 'box', whenExists: 'taken', choices: [{ noun: 'one' }] }))
  tn('只挑得到已經有的：做不到，沒有人保證', [one, only1, pick1, must('pick'), soon(hap('pick', 'ok'))], 'fails')
  // 有一組挑的值選得到就算做得到；用選得到的那一組才算做了：一直挑到 A 不算，最後一定會建立 B
  const flag = noun('flag', B, { initial: false, ...sys }), both = x => [id, box, flag, op('pick', [], f('taken'), ok(['flag'], { creates: 'box', whenExists: 'taken', choices: [{ noun: 'id' }] })), eff('pick', { flag: any(N('flag'), eq(N('id'), L('B'))) }), ...x, soon(N('flag'))]
  tn('挑到已經有的不算做了', both([must('pick')]), 'holds', S(2))
  tn('沒有保證就不會', both([]), 'fails', S(2))
  // 由參數給時也一樣
  const byParam = x => [id, box, flag, op('pick', ['id'], f('taken'), ok(['flag'], { creates: 'box', whenExists: 'taken' })), eff('pick', { flag: any(N('flag'), eq(N('id'), L('B'))) }), ...x, soon(N('flag'))]
  tn('參數指到已經有的不算做了', byParam([must('pick')]), 'holds', S(2))
  // §1.4 第 5 點：外部決定的結果也照第 3 點換
  const auto = op('auto', ['id'], f('taken'), no(), ok(), { key: 'late', kind: 'success', source: 'environment', changes: [], creates: 'box', whenExists: 'taken' })
  tn('外部決定的結果也換掉', [id, box, auto, reachC(hap('auto', 'taken'))], { v: 'holds', len: 2 })
  tn('外部決定的結果換掉之後都知道', [id, plain, auto, inv(st('box', 'fresh'))], 'holds')
}
{
  // format.md 的 invalid：每一種 problem，和不該報的
  const f = (key, x = {}) => ({ key, kind: 'failure', changes: [], ...x }), acct = noun('acct', T), box = Lc('box', 'n', { n: {} }, perN('acct')), plainBox = lc('pb', 'n', { n: {} }), z = noun('z', B, { initial: false, ...sys })
  const v = (name, batch, problems) => {
    const a = tn(name, [acct, box, plainBox, z, ...batch, inv(L(true))], problems ? 'invalid' : 'holds')
    if (a && problems) check(`${name}：problems`, JSON.stringify(a.problems) === JSON.stringify(problems.map(([operation, outcome, problem]) => ({ operation, outcome, problem }))), a.problems)
  }
  const mk = (ps, x, ...outs) => op('mk', ps, ok([], { creates: 'box', ...x }), ...outs)
  v('invalid 沒有指出是哪一個', [mk([], {})], [['mk', 'ok', 'creates_unnamed']])
  v('invalid 別的結果挑的不算', [op('mk', [], ok([], { creates: 'box' }), f('no', { choices: [{ noun: 'acct' }] }))], [['mk', 'ok', 'creates_unnamed']])
  v('invalid 參數指出來就可以', [mk(['acct'], {})], null)
  v('invalid 挑的值指出來就可以', [mk([], { choices: [{ noun: 'acct', fresh: true }] })], null)
  v('invalid 用編號的主體不用指出來', [op('mk', [], ok([], { creates: 'pb' }))], null)
  v('invalid whenExists 指到不存在的', [mk(['acct'], { whenExists: 'zz' })], [['mk', 'ok', 'when_exists_target']])
  v('invalid whenExists 指到成功的', [mk(['acct'], { whenExists: 'yes' }, { key: 'yes', kind: 'success', changes: [], source: 'environment' })], [['mk', 'ok', 'when_exists_target']])
  v('invalid whenExists 指到失敗的可以', [mk(['acct'], { whenExists: 'no' }, no())], null)
  for (const [w, x] of [['changes', { changes: ['z'] }], ['events', { events: [{ lifecycleId: 'pb', event: 'q' }] }], ['creates', { creates: 'pb' }], ['choices', { choices: [{ noun: 'z' }] }]]) v(`invalid whenExists 指的列了 ${w}`, [mk(['acct'], { whenExists: 'no' }, f('no', x))], [['mk', 'ok', 'when_exists_effects']])
  v('invalid 空的陣列不算列了', [mk(['acct'], { whenExists: 'no' }, f('no', { events: [], choices: [] }))], null)
  v('invalid whenExists 不是用名詞指出來的', [op('mk', [], ok([], { creates: 'pb', whenExists: 'no' }), no())], [['mk', 'ok', 'when_exists_not_named']])
  v('invalid whenExists 沒有 creates', [op('mk', ['acct'], ok([], { whenExists: 'no' }), no())], [['mk', 'ok', 'when_exists_unused']])
  v('invalid whenExists 的是 fresh 挑的', [mk([], { choices: [{ noun: 'acct', fresh: true }], whenExists: 'no' }, no())], [['mk', 'ok', 'when_exists_unused']])
  v('invalid whenExists 的是挑的、不是 fresh 可以', [mk([], { choices: [{ noun: 'acct' }], whenExists: 'no' }, no())], null)
  v('invalid 好幾種全部列出來', [op('mk', [], ok([], { creates: 'box', whenExists: 'ok' })), op('mk2', ['acct'], ok([], { creates: 'box' }), { key: 'b', kind: 'success', source: 'environment', changes: [], creates: 'box', whenExists: 'zz' })], [['mk', 'ok', 'creates_unnamed'], ['mk', 'ok', 'when_exists_target'], ['mk2', 'b', 'when_exists_target']])
  // 同時也該寫 per 而沒寫時，回 invalid
  tn('invalid 先於 undeclared', [acct, box, noun('y', B, { initial: false }), op('go', [], ok(['y'])), eff('go', { y: L(true) }), op('mk', [], ok([], { creates: 'box' })), inv(not(N('y')))], 'invalid')
  tn('invalid 拿掉就是 undeclared', [acct, box, noun('y', B, { initial: false }), op('go', [], ok(['y'])), eff('go', { y: L(true) }), op('mk', ['acct'], ok([], { creates: 'box' })), inv(not(N('y')))], 'undeclared')
}
{
  // §1.5 決策表：格子要比的值不知道時，凡是可能選到的結果都可能；選到哪個結果用到了「不知道」就只是可能
  const d = noun('d', B, { initial: false, ...sys }), sees = noun('sees', B, { definedBy: { external: true } }), y = v => noun('y', B, { initial: v })
  const tb = (inputs, rows, ...outs) => [d, sees, op('go', [], ok(['d']), ...outs), eff('go', { d: L(true) }), rule({ anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'dt', inputs, rules: rows.map(([when, result]) => ({ when, then: { result } })) } })]
  const bad = { key: 'bad', kind: 'failure', changes: [] }
  // sees 是 true 才是 ok；是 false 時沒有一列符合（缺口），也可能是 no
  const gap = [...tb(['sees', 'y'], [[{ sees: true }, 'ok'], [{ y: true }, 'no']], no()), y(false)]
  tn('決策表 可能是缺口：不能說走得到', [...gap, reachC(N('d'))], 'unfinished')
  tn('決策表 可能是缺口：別的列也可能', [...gap, inv(not(hap('go', 'no')))], 'unfinished')
  // true、false 都有列，不會是缺口；可是讀到不知道的格子就是沒有答案，已經對不上的 y 那一列也算可能（D570 (3)）
  const full = [...tb(['sees', 'y'], [[{ sees: true }, 'ok'], [{ sees: false }, 'no'], [{ y: true }, 'bad']], no(), bad), y(false)]
  tn('決策表 讀到不知道的：已經對不上的列也可能', [...full, inv(not(hap('go', 'bad')))], 'unfinished')
  tn('決策表 不知道是哪一列', [...full, reachC(N('d'))], 'unfinished')
  // 不知道的值是 0 到 5，格子比的是 100：不管是哪一個值都是小於 100 那一列，但還是讀到不知道的，每一列都可能（D570 (3)）
  const far = [d, noun('level', int(0, 5), { definedBy: { external: true } }), ...tb(['level'], [[{ level: { gte: '100' } }, 'ok'], [{ level: { lt: '100' } }, 'no']], no()).slice(2)]
  tn('決策表 格子的數超出型別的範圍', [...far, inv(not(N('d')))], 'unfinished')
}
{
  // §1.3 第 3 種：屬於主體的 free，每一個各自變，還沒碰到的主體也一樣。先開啟再 mark，k 就是 1
  const acct = noun('acct', T), k = noun('k', int(0, 2), { initial: '0', ...sys }), f = x => noun('f', B, { initial: false, ...perN('acct'), ...x }), mark = [op('mark', ['acct'], ok(['k']), no()), cond('mark', eq(N('k'), L(0))), eff('mark', { k: If(N('f'), L(1), L(2)) })]
  tn('還沒碰到的主體也會變', [acct, k, f({ outside: 'free' }), ...mark, inv(o('neq', N('k'), L(1)))], { v: 'fails', len: 2 })
  tn('不會變的就不會', [acct, k, f({}), ...mark, inv(o('neq', N('k'), L(1)))], 'unfinished') // 只放一個
  // 不拿數字比，才看得出放兩個就說得出成立（用 neq 比時，兩邊剛好相等就是反例，永遠碰不到門檻）
  const z = noun('z', B, { initial: false, ...sys }), copy = x => [acct, z, f(x), op('mark', ['acct'], ok(['z'])), eff('mark', { z: N('f') }), inv(not(N('z')))]
  tn('還沒碰到的主體也會變（放兩個）', copy({ outside: 'free' }), { v: 'fails', len: 2 }, S(2))
  tn('不會變的就不會（放兩個）', copy({ outside: 'fixed' }), 'holds', S(2))
}
{
  // §1.2：一個操作的不同結果建立不同種的主體，每一種都不用先存在
  const cs = lc('cs', 'open', { open: {} }), ord = lc('ord', 'new', { new: {} }), kind = noun('kind', B), make = [op('make', ['kind'], ok([], { creates: 'cs' }), { key: 'other', kind: 'failure', changes: [], creates: 'ord' }), cond('make', N('kind'), 'other')]
  tn('不同結果建立不同種的主體 1', [cs, ord, kind, ...make, reachC(st('cs', 'open'))], { v: 'holds', len: 1 })
  tn('不同結果建立不同種的主體 2', [cs, ord, kind, ...make, reachC(st('ord', 'new'))], { v: 'holds', len: 1 })
  // 挑的值指出碰到的是哪一個（§1.3），同時建立另一種主體也一樣：寫進去的一定是它自己的編號
  const vid = noun('vid', E('A', 'B')), own = noun('own', opt(E('A', 'B')), { initial: null, ...perN('vid') })
  tn('挑的值指出來的就是碰到的那一個', [vid, own, lc('box', 'n', { n: {} }), op('go', [], ok(['own'], { creates: 'box', choices: [{ noun: 'vid' }] })), eff('go', { own: N('vid') }), claim({ kind: 'invariant', for: ['vid'], assert: any(not(o('isPresent', N('own'))), eq(N('own'), N('vid'))) })], 'holds', S(2))
}
{
  // 時間、狀態數、記憶體用完：回報沒有走完，不當掉，也不當成結論
  const many = Array.from({ length: 5 }, (_, i) => `a${i}`), nouns = many.map(k => noun(k, T)), rows = noun('rows', list(undefined, Object.fromEntries(many.map(k => [k, T]))), { initial: [], ...sys })
  const wide = [...nouns, rows, op('put', many, ok(['rows'])), eff('put', { rows: add(Object.fromEntries(many.map(k => [k, N(k)]))) })]
  const free = Array.from({ length: 8 }, (_, i) => noun(`x${i}`, int(0, 40), { outside: 'fixed' })), starts = [...free, inv(o('gte', free.map(n => N(n.data.key)).reduce((a, b) => o('add', a, b)), L(0)))]
  const cut = (name, batch, r) => {
    if (sk(name)) return
    const t0 = performance.now(), a = truth(batch, 'c', {}, { ...range, ...r }), ms = performance.now() - t0
    check(name, a.verdict === 'unfinished' && a.complete === false && a.cex === undefined, a)
    check(`${name}：真的停下來`, ms < 3000, ms)
    for (const why of ['時間用完', '記憶體用完']) if (name.startsWith(why)) check(`${name}：寫明是哪一種用完`, a.reason.includes(why), a.reason) // 別的上限也會讓它停下來
  }
  cut('時間用完：每一步的參數太多', [...wide, inv(any(some('rows'), not(some('rows'))))], { size: 3, maxStates: 1e9, maxMs: 300 })
  cut('時間用完：起點太多', starts, { maxStates: 1e9, maxMs: 300 })
  cut('狀態數用完：起點太多', starts, { maxStates: 1000 })
  cut('記憶體用完：每一步的參數太多', [...wide, inv(any(some('rows'), not(some('rows'))))], { size: 3, maxStates: 1e9, maxBytes: 2e7 })
  // 沒有走完時「走不到」不是結論；走完了才是。已經找到的確定反例照樣是結論
  const c = noun('n', int(0), { initial: '0', ...sys }), up = [c, op('up', [], ok(['n'])), eff('up', { n: plus1('n') }), op('same', [], ok(['n'])), eff('same', { n: o('sub', N('n'), L(0)) })]
  cut('狀態數用完：走不到不是結論', [...up, reachC(eq(N('n'), L(5000)))], { maxStates: 100 })
  { const a = tn('狀態數用完：已經找到的反例照算', [...up, inv(o('lte', N('n'), L(5)))], { v: 'fails', len: 6 }, { maxStates: 100, noCounterCap: true }); if (a) check('狀態數用完：有反例也寫明沒有走完', a.complete === false, a) }
  // §6 第 5 點要試的組合太多：說沒有走完，不是一直試下去
  { const ps = Array.from({ length: 10 }, (_, i) => `q${i}`), a = truth([lc('c', 'open', { open: { close: 'closed' }, closed: {} }), ...ps.map(p => noun(p, int(0))), noun('sum', int(0), { initial: '0', ...sys }), op('go', ps, ok(['sum'], ev('c', 'close')), no()), eff('go', { sum: o('add', ...ps.map(N)) }), inv(st('c', 'open', 'closed'))], 'c', {}, range)
    check('組合太多', a.verdict === 'unfinished' && a.complete === false && a.reason.includes('組合太多'), a) }
  // 狀態數在兩格中間用完，而那裡就是反例：不當掉，反例照算
  { const on = o('isPresent', N('since')), b = [noun('now', I, { outside: 'increasing' }), noun('since', opt(I), { initial: null, ...sys }), op('enq', [], ok(['since'])), eff('enq', { since: N('now') }), inv(any(not(on), eq(N('since'), N('now'))))]
    let some = 0
    for (let maxStates = 1; maxStates <= 12; maxStates++) { let a; try { a = truth(b, 'c', {}, { ...range, tickSeconds: 3600, maxStates }) } catch (e) { a = { verdict: String(e) } } check(`在兩格中間用完 ${maxStates}`, ['fails', 'unfinished'].includes(a.verdict), a); if (a.verdict === 'fails' && !a.complete) some++ }
    check('在兩格中間用完：有遇到還沒走完就找到反例的', some > 0) }
  // globalThis.DEADLINE（performance.now() 的時刻）照舊有用
  globalThis.DEADLINE = performance.now() + 200
  cut('時間用完：DEADLINE', [...wide, inv(any(some('rows'), not(some('rows'))))], { size: 3, maxStates: 1e9 })
  delete globalThis.DEADLINE
}

{
  // §1.1：fixed、free 沒寫 per 時，「要放好幾個主體去查的主張，別的主體讀到的當成不知道」。看的是主張，不是實際放了幾個
  const box = lc('box', 'on', { on: {} }), acct = noun('acct', T), lk = Lc('lk', 's', { s: { go: 't' }, t: {} }, perN('acct')), rule1 = x => noun('rule1', B, { outside: 'fixed', ...x }), cnt = noun('cnt', int(0, 2), { initial: '0', ...sys })
  const go = [op('go', ['acct'], ok(['cnt'], ev('lk', 'go')), no()), cond('go', N('rule1')), eff('go', { cnt: L(1) })]
  // cnt 是整個系統的，別的帳號做 go 也改得到：b 做的那一次讀到的 rule1 不知道
  const mine = [acct, lk, rule1({}), cnt, ...go, claim({ kind: 'invariant', for: ['acct'], assert: any(st('lk', 't'), eq(N('cnt'), L(0))) })]
  const G = v => ({ kind: 'call', operation: 'go', params: { acct: v }, choices: {}, outcome: 'ok' }), start = { nouns: { rule1: true }, for: { acct: 'a' } }
  rn('重放：別的主體讀到的是不知道', mine, { start, steps: [G('b')] }, false)
  rn('重放：整個系統一份的就知道', [acct, lk, rule1(sys), cnt, ...go, mine.at(-1)], { start, steps: [G('b')] }, true)
  tn('別的主體讀到的是不知道', mine, 'unfinished', S(2))
  tn('整個系統一份的就知道', [acct, lk, rule1(sys), cnt, ...go, mine.at(-1)], { v: 'fails', len: 1 }, S(2))
  // 牽連到的資料都屬於主張說的那一種主體：不是「要放好幾個主體去查的主張」，別的主體讀到的照樣知道
  const own = [acct, lk, rule1({}), op('go', ['acct'], ok([], ev('lk', 'go')), no()), cond('go', N('rule1')), claim({ kind: 'invariant', for: ['acct'], assert: st('lk', 's') })]
  rn('重放：不用放好幾個主體的主張，別的主體讀到的也知道', own, { start, steps: [G('b'), G('a')] }, true)
  // 主張沒有說是哪一個，反例裡只有一個：沒有「別的」
  rn('重放：只有一個主體，沒有別的', [acct, lk, rule1({}), cnt, ...go, inv(eq(N('cnt'), L(0)))], { start: { nouns: { rule1: true }, for: {} }, steps: [G('b')] }, true)
  // 只放有關的，「現在」沒放：時間點的參數還是要有值可以試
  const now = noun('now', I, { outside: 'increasing' }), at = noun('at', I), kept = noun('kept', opt(I), { initial: null, ...sys })
  tn('沒有放現在，時間點照樣有值', [now, at, kept, op('book', ['at'], ok(['kept'])), eff('book', { kept: N('at') }), reachC(o('isPresent', N('kept')))], { v: 'holds', len: 1 }, { tickSeconds: 3600, only: { operations: ['book'], nouns: ['kept', 'at'] } })
}

// ═══════════ 第六版：各種讀法定案之後補的 ═══════════
{
  // §1.3：同名的參數蓋過存著的值，條件讀到的是傳進來的，不算碰到存著的那一份
  const c = lc('c', 'open', { open: { merge: 'merged' }, merged: {} }), car = lc('car', 'idle', { idle: {} }), lv = x => noun('lv', int(0, 3), { initial: '0', ...x }), merge = (...more) => [c, op('merge', ['lv'], ok([], ev('c', 'merge')), no()), cond('merge', o('gte', N('lv'), L(1))), ...more], goal = reachC(st('c', 'merged'))
  const setLv = [op('setLv', ['lv'], ok(['lv'])), eff('setLv', { lv: N('lv') })]
  tn('同名的參數：只讀到傳進來的，不算碰到', merge(car, lv(per('car')), ...setLv, goal), { v: 'holds', len: 1 })
  tn('不是參數就算碰到', [c, car, lv(per('car')), ...setLv, op('merge', [], ok([], ev('c', 'merge')), no()), cond('merge', o('gte', N('lv'), L(1))), goal], 'unfinished')
  tn('同名的參數：改到存著的就算碰到', [c, car, lv(per('car')), op('merge', ['lv'], ok(['lv'], ev('c', 'merge')), no()), eff('merge', { lv: N('lv') }), goal], 'unfinished')
  // 也不會讓存著的那一份變成相關：沒寫 per 不影響，這一步也還是確定
  tn('同名的參數：存著的不用寫 per', merge(lv({}), ...setLv, goal), { v: 'holds', len: 1 })
  tn('不是參數就要寫 per', [c, lv({}), ...setLv, op('merge', [], ok([], ev('c', 'merge')), no()), cond('merge', o('gte', N('lv'), L(1))), goal], 'undeclared')
  // 挑的值蓋過的是 choices 的限制和這個結果的 effect；條件在挑之前，讀到的是存著的
  const pk = [op('merge', [], ok([], { ...ev('c', 'merge'), choices: [{ noun: 'lv' }] }), no())]
  tn('同名的挑的值：限制讀到的不算碰到', [c, car, lv(per('car')), ...setLv, ...pk, choice('merge', o('gte', N('lv'), L(1))), goal], { v: 'holds', len: 1 })
  tn('同名的挑的值：條件讀到的是存著的', [c, car, lv(per('car')), ...setLv, ...pk, cond('merge', o('gte', N('lv'), L(1))), goal], 'unfinished')
  tn('同名的挑的值：條件讀到的要寫 per', [c, lv({}), ...setLv, ...pk, cond('merge', o('gte', N('lv'), L(1))), goal], 'undeclared')
  tn('同名的挑的值：只有限制讀到，不用寫 per', [c, lv({}), ...setLv, ...pk, choice('merge', o('gte', N('lv'), L(1))), goal], { v: 'holds', len: 1 })
  // happens 的操作看不出碰到誰時，它讀到的要寫 per（§1.1）；讀到同名的參數不算
  const go = ps => [lv({}), noun('cnt', B, { initial: false, ...sys }), ...setLv, op('go', ps, ok(['cnt']), no()), cond('go', o('gte', N('lv'), L(1))), eff('go', { cnt: L(true) }), reachC(hap('go', 'ok'))]
  tn('happens 的操作只讀到同名的參數', go(['lv']), { v: 'holds', len: 1 })
  tn('happens 的操作讀到存著的', go([]), 'undeclared')
  // 現在是例外：列在參數也是目前的時間，條件讀到就是讀到現在，算相關、和時間有關
  const now = noun('now', I, { outside: 'increasing' })
  tn('現在列在參數還是現在', [c, now, op('merge', ['now'], ok([], ev('c', 'merge')), no()), cond('merge', o('lt', N('now'), N('now'))), goal], 'unfinished', { tickSeconds: 3600 })
  tn('沒有讀到現在就和時間無關', [c, now, op('merge', ['now'], ok([], ev('c', 'merge')), no()), cond('merge', L(false)), goal], 'fails', { tickSeconds: 3600 })
}
{
  // §1.3、§6 第 3 點：ref 指的清單算讀到，參數和挑的值（不是 fresh）都一樣
  const c = lc('c', 'open', { open: { merge: 'merged' }, merged: {} }), goal = reachC(st('c', 'merged')), rows = x => noun('rows', list('id', { id: T }), { initial: [{ id: 'a' }], ...x }), it = noun('it', { type: 'ref', list: 'rows' }), id = noun('id', T)
  const grow = [op('grow', [], ok(['rows'], { choices: [{ noun: 'id', fresh: true }] })), eff('grow', { rows: add({ id: N('id') }) })]
  const byParam = op('merge', ['it'], ok([], ev('c', 'merge')), no()), byPick = op('merge', [], ok([], { ...ev('c', 'merge'), choices: [{ noun: 'it' }] }), no())
  for (const [n, m] of [['參數', byParam], ['挑的值', byPick]]) {
    tn(`ref ${n}指的清單要寫 per`, [c, rows({}), it, id, ...grow, m, goal], 'undeclared')
    tn(`ref ${n}指的清單寫了整個系統`, [c, rows(sys), it, id, ...grow, m, goal], 'unfinished') // 挑的值和參數一樣（D572 (3)）
    tn(`ref ${n}指的清單是別種主體的`, [c, lc('car', 'idle', { idle: {} }), rows(per('car')), it, id, ...grow, m, goal], 'unfinished')
  }
}
{
  // §5.1「要放幾個主體」：只透過無關的名詞碰到的，只看有沒有，不算限定。cnt 是整個系統的，go 順便記車的趟數
  const car = lc('car', 'idle', { idle: {} }), trips = noun('trips', int(0), { initial: '0', ...per('car') }), cnt = noun('cnt', int(0, 5), { initial: '0', ...sys })
  const go = [op('go', [], ok(['cnt', 'trips']), no()), cond('go', eq(N('cnt'), L(0))), eff('go', { cnt: L(1), trips: plus1('trips') })]
  const two = reachC(eq(N('cnt'), L(2)))
  tn('只透過無關的名詞碰到：不用放好幾個', [car, trips, cnt, ...go, two], 'fails')
  tn('只透過無關的名詞碰到：放兩個也一樣', [car, trips, cnt, ...go, two], 'fails', S(2))
  // 反方向：條件讀到趟數，趟數就有關
  tn('透過有關的名詞碰到：是限定', [car, trips, cnt, ...go, cond('go', eq(N('trips'), L(0))), two], 'unfinished')
  // 建立它的操作例外：每做一次多一個，放一個就只做得了一次
  const mk = [op('mkCar', [], ok(['cnt'], { creates: 'car' }), no()), cond('mkCar', o('lt', N('cnt'), L(3))), eff('mkCar', { cnt: plus1('cnt') })]
  tn('建立的操作：放一個不夠', [car, cnt, ...mk, two], 'unfinished')
  tn('建立的操作：放兩個就走得到', [car, cnt, ...mk, two], { v: 'holds', len: 2 }, S(2))
  // 個數放滿之後還是可以再建立：不能當成做不到，就說成立（§5.1）
  const made = noun('made', int(0), { initial: '0', ...sys }), addCar = [op('addCar', [], ok(['made'], { creates: 'car' })), eff('addCar', { made: plus1('made') })], most = n => inv(o('lte', N('made'), L(n)))
  tn('還可以再建立：放一個不能說成立', [car, made, ...addCar, most(1)], 'unfinished')
  tn('還可以再建立：放兩個有反例', [car, made, ...addCar, most(1)], { v: 'fails', len: 2 }, S(2))
  tn('還可以再建立：放兩個碰不到門檻', [car, made, ...addCar, most(2)], 'unfinished', S(2))
  tn('還可以再建立：放三個有反例', [car, made, ...addCar, most(2)], { v: 'fails', len: 3 }, S(3))
  tn('還可以再建立：放兩個碰得到門檻', [car, made, ...addCar, inv(o('gte', N('made'), L(0)))], 'holds', S(2))
  // 沒有拿數字去比的也一樣
  const a1 = noun('a1', B, { initial: false, ...sys }), a2 = noun('a2', B, { initial: false, ...sys }), chain = [op('addCar', [], ok(['a1', 'a2'], { creates: 'car' })), eff('addCar', { a1: L(true), a2: N('a1') })]
  tn('還可以再建立：沒有比數字，放一個不能說成立', [car, a1, a2, ...chain, inv(not(N('a2')))], 'unfinished')
  tn('還可以再建立：沒有比數字，放兩個有反例', [car, a1, a2, ...chain, inv(not(N('a2')))], { v: 'fails', len: 2 }, S(2))
  // 建立時只是多一個、沒有改到有關的：有沒有才要緊，放一個就夠
  const run = [op('run', [], ok(['cnt', 'trips']), no()), eff('run', { cnt: L(1), trips: plus1('trips') }), op('addCar', [], ok([], { creates: 'car' }))]
  lim('建立時沒有改到有關的', tn('建立時沒有改到有關的', [car, trips, cnt, ...run, inv(o('lte', N('cnt'), L(1)))], 'holds'), 'subjects', false)
  // 主張的 happens 問的就是那種主體時例外：對別的車做的不算（§2）。只做得了一次，做在別的車上，這一輛就永遠沒有
  const done = x => [car, trips, cnt, ...go, must('go', x), claim({ kind: 'eventually', when: eq(N('cnt'), L(0)), assert: hap('go', 'ok') })]
  tn('happens 問的主體：保證沒有列它不能靠', done({}), 'unfinished')
  tn('happens 問的主體：放兩個有反例', done({}), 'fails', S(2))
  // 沒有 happens：做在哪一輛都一樣
  tn('沒有 happens：保證不用列', [car, trips, cnt, ...go, must('go'), soon(eq(N('cnt'), L(1)))], 'holds')
}
{
  // §2：「兩個都存在才判斷」只看主張讀到的。done 只看訂單，不等車存在
  const ord = lc('ord', 'new', { new: {} }), car = lc('car', 'idle', { idle: {} }), mkO = op('mkO', [], ok([], { creates: 'ord' })), mkC = op('mkC', [], ok([], { creates: 'car' }))
  tn('只讀到訂單，不用等車', [ord, car, mkO, mkC, inv(not(st('ord', 'new')))], { v: 'fails', len: 1 })
  tn('讀到兩種，兩個都要有', [ord, car, mkO, mkC, inv(not(all(st('ord', 'new'), st('car', 'idle'))))], { v: 'fails', len: 2 })
}
{
  // §6 第 6 點：改識別欄位也算移除，指到舊值的 ref 會指不到
  const und = (name, batch, missing) => { const a = tn(name, batch, missing ? 'undeclared' : 'holds'); if (a && missing) check(`${name}：少寫的`, JSON.stringify([...a.missing].sort()) === JSON.stringify([...missing].sort()), a.missing) }
  const c = lc('c', 'open', { open: { merge: 'merged' }, merged: {} }), docs = noun('docs', list('id', { id: T, k: B }), { initial: [{ id: 'a', k: false }] }), it = noun('it', { type: 'ref', list: 'docs' }), nid = noun('nid', T), cur = noun('cur', opt({ type: 'ref', list: 'docs' }), { initial: null }), pickIt = [op('pick', ['it'], ok(['cur'])), eff('pick', { cur: N('it') })]
  const merge = set => [c, docs, nid, op('merge', [], ok(['docs'], { ...ev('c', 'merge'), choices: [{ noun: 'nid', fresh: true }] }), no()), eff('merge', { docs: change(set, eq(F('id'), L('a'))) })], fine = inv(st('c', 'open', 'merged'))
  und('改識別欄位、有 ref 指到', [...merge({ id: N('nid') }), it, cur, ...pickIt, fine], ['docs', 'cur'])
  und('改識別欄位、沒有 ref 指到', [...merge({ id: N('nid') }), fine], null)
  und('改別的欄位、有 ref 指到', [...merge({ k: L(true) }), it, cur, ...pickIt, fine], null)
  // 列了 changes 沒有 effect：整份換掉
  und('沒有 effect、有 ref 指到', [c, docs, op('merge', [], ok(['docs'], ev('c', 'merge')), no()), it, cur, ...pickIt, fine], ['docs', 'cur'])
}
{
  // §6 第 5 點：同一個名詞讀兩次是同一個值。k − k 一定是 0
  const c = lc('c', 'open', { open: { merge: 'merged' }, merged: {} }), k = noun('k', int(0, 5), { initial: '0' }), j = noun('j', int(0, 5), { initial: '3', ...sys }), fine = inv(st('c', 'open', 'merged'))
  tn('同一個名詞讀兩次是同一個值', [c, k, j, op('merge', [], ok(['k'], ev('c', 'merge')), no()), eff('merge', { k: o('sub', N('j'), N('j')) }), fine], 'holds')
  tn('不同的名詞可以不一樣', [c, k, j, noun('i', int(0, 5), { initial: '3', ...sys }), op('merge', [], ok(['k'], ev('c', 'merge')), no()), eff('merge', { k: o('sub', N('j'), N('i')) }), fine], 'undeclared')
}
{
  // §1.2：指出主體的選填參數沒有值，之後不知道
  const box = Lc('box', 'n', { n: {} }, perN('acct')), f = { key: 'taken', kind: 'failure', changes: [] }, mk = op('mk', ['acct'], ok([], { creates: 'box', whenExists: 'taken' }), f)
  tn('指出主體的參數可以沒有值', [noun('acct', opt(T)), box, mk, inv(st('box', 'n'))], 'unfinished')
  tn('指出主體的參數一定有值', [noun('acct', T), box, mk, inv(st('box', 'n'))], 'holds')
}
{
  // §1.5：用到不知道的值就是不知道，就算代哪一個值進去結果都相同；前面已經決定、沒有讀到它的照舊確定
  const d = noun('d', B, { initial: false, ...sys }), sees = noun('sees', B, { definedBy: { external: true } }), two = { key: 'two', kind: 'failure', changes: [] }, go = (...more) => [d, sees, op('go', [], ok(['d']), no(), two), eff('go', { d: L(true) }), ...more, reachC(hap('go', 'no'))]
  tn('不知道的條件和確定不通過的給同一個結果', go(cond('go', N('sees')), cond('go', L(false))), 'unfinished')
  tn('不知道的條件給後面的結果', go(cond('go', N('sees'), 'two'), cond('go', L(false))), { v: 'holds', len: 1 }) // no 在 two 前面，已經決定了
  tn('不知道的條件給前面的結果', [...go(cond('go', N('sees')), cond('go', L(false), 'two')).slice(0, -1), reachC(hap('go', 'two'))], 'unfinished')
  for (const kind of ['condition', 'permission']) {
    tn(`只有文字的 ${kind} 也一樣`, go(textCond('go', 'no', kind), cond('go', L(false))), 'unfinished')
    tn(`只有文字的 ${kind} 給後面的結果`, go(textCond('go', 'two', kind), cond('go', L(false))), { v: 'holds', len: 1 })
  }
  tn('all 前面已經決定', go(cond('go', all(L(false), N('sees')))), { v: 'holds', len: 1 })
  tn('all 先遇到不知道', go(cond('go', all(N('sees'), L(false)))), 'unfinished')
  const dt = (...rows) => rule({ anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'dt', inputs: ['sees'], rules: rows.map(([sees, result]) => ({ when: { sees }, then: { result } })) } })
  tn('決策表每一列都是同一個結果', go(dt([true, 'no'], [false, 'no'])), 'unfinished')
  // 落在缺口裡：可能的只有列寫過的那些，但不算確定，就算只寫了一種（作者補的那一列可能給別的）
  const gap = (row, ...more) => [d, op('go', [], ok(['d']), no(), two), eff('go', { d: L(true) }), rule({ anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'dt', inputs: ['d'], rules: [{ when: { d: row }, then: { result: 'no' } }] } }), ...more]
  tn('決策表的缺口只有一種結果：不算確定', gap(true, reachC(hap('go', 'no'))), 'unfinished')
  tn('決策表的缺口只有一種結果：別的不會發生', gap(true, inv(not(any(hap('go', 'ok'), hap('go', 'two'))))), 'holds')
  tn('決策表沒有落在缺口裡', gap(false, reachC(hap('go', 'no'))), { v: 'holds', len: 1 })
  // 別的條件已經確定不通過也一樣：補的那一列可能給更前面的結果
  tn('決策表的缺口，別的條件確定不通過', gap(true, cond('go', L(false), 'two'), reachC(hap('go', 'no'))), 'unfinished')
  tn('決策表的缺口，前面的條件確定不通過', JSON.parse(JSON.stringify(gap(true)).replace('"result":"no"', '"result":"two"')).concat(cond('go', L(false)), reachC(hap('go', 'no'))), 'unfinished') // 缺口一律不算確定
  // 同一個失敗結果，一個確定不通過、一個不知道：可能的只有它
  for (const [n, q] of [['條件', cond('go', N('sees'))], ['只有文字的條件', textCond('go')]]) for (const other of ['ok', 'two']) tn(`${n}給同一個失敗：不會是 ${other}`, [...go(q, cond('go', L(false)), cond('go', L(false), 'two')).slice(0, -1), inv(not(hap('go', other)))], 'holds')
  // 一列從左往右看：前面的格子已經對不上，後面的不看
  const two2 = (...inputs) => rule({ anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'dt', inputs, rules: [{ when: { d: true, sees: true }, then: { result: 'two' } }, { when: { d: false }, then: { result: 'no' } }] } })
  tn('決策表前面的格子已經對不上', go(two2('d', 'sees')), { v: 'holds', len: 1 })
  tn('決策表先看到不知道的格子', go(two2('sees', 'd')), 'unfinished')
  // 一定做得到的保證：選到什麼靠不知道的，不能靠它說成立
  const sure = (...more) => [...go(...more).slice(0, -1), must('go'), soon(N('d'))]
  tn('保證靠不知道的條件', sure(dt([true, 'ok'], [false, 'ok'])), 'unfinished')
  tn('保證不靠不知道的條件', sure(), 'holds')
  // 外部決定的結果：選到的成功靠不知道的，它也不確定
  const ext = { key: 'ext', kind: 'failure', source: 'environment', changes: [] }, goE = more => [d, sees, op('go', [], ok(['d']), ext), eff('go', { d: L(true) }), ...more, reachC(hap('go', 'ext'))]
  tn('外部決定的結果：選到的靠不知道的', goE([dt([true, 'ok'], [false, 'ok'])]), 'unfinished')
  tn('外部決定的結果：選到的確定', goE([]), { v: 'holds', len: 1 })
  rn('重放：選到的靠不知道的，不收', go(dt([true, 'no'], [false, 'no'])), { start: { nouns: {}, for: {} }, steps: [{ kind: 'call', operation: 'go', params: {}, choices: {}, outcome: 'no' }] }, false)
  rn('重放：外部決定的結果，選到的靠不知道的，不收', goE([dt([true, 'ok'], [false, 'ok'])]), { start: { nouns: {}, for: {} }, steps: [{ kind: 'call', operation: 'go', params: {}, choices: {}, outcome: 'ext' }] }, false)
  // 有機會靠不知道的：一直用 w = b 試、每次都外部失敗，不能說不公平
  const w = noun('w', { type: 'enum', values: ['a', 'b'] }), rows = (...rs) => rule({ anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'dt', inputs: ['w', 'sees'], rules: rs.map(when => ({ when, then: { result: 'ok' } })) } })
  const tries = r => [d, sees, w, op('go', ['w'], ok(['d']), ext), eff('go', { d: L(true) }), r, must('go'), must('go', { outcome: 'ok' }), soon(N('d'))]
  tn('有機會靠不知道的', tries(rows({ w: 'a' }, { w: 'b', sees: true }, { w: 'b', sees: false })), 'unfinished')
  tn('有機會都知道', tries(rows({ w: 'a' }, { w: 'b' })), 'holds')
  // 主張也一樣：超出型別之後 cnt 不知道，不能代型別裡的每個值去看就說成立
  const cnt = noun('cnt', int(0, 3), { initial: '0', ...sys }), up = [op('go', [], ok(['cnt']), no()), eff('go', { cnt: plus1('cnt') })], le3 = inv(o('lte', N('cnt'), L(3)))
  tn('超出型別之後不知道', [cnt, ...up, le3], 'unfinished')
  tn('先檢查就不會超出', [cnt, ...up, cond('go', o('lt', N('cnt'), L(3))), le3], 'holds')
  tn('主張讀到 external，每個值都成立', [noun('k', int(0, 3), { definedBy: { external: true } }), inv(o('lte', N('k'), L(3)))], 'unfinished')
  tn('決策表的結果不同', go(dt([true, 'no'], [false, 'two'])), 'unfinished')
}
{
  // §5.1：別條主張的 with 讀到的參數，不算這一條讀到
  const c = lc('c', 'open', { open: { close: 'closed' }, closed: {} }), amount = noun('amount', int(0)), cancel = op('cancel', ['amount'], ok([], ev('c', 'close')), no()), back = { kind: 'recoverability', when: st('c', 'closed'), assert: st('c', 'open') }, w = hap('cancel', 'ok', { amount: L(3) })
  lim('別條主張的 with 不算讀到', tn('別條主張的 with 不算讀到', [c, amount, cancel, rule({ expression: { claims: { c: back, other: { kind: 'invariant', assert: not(w) } } } })], { v: 'fails', len: 1 }), 'numbers/start', false)
  lim('自己的 with 算讀到', tn('自己的 with 算讀到', [c, amount, cancel, claim({ ...back, when: all(st('c', 'closed'), any(w, not(w))) })], 'unfinished'), 'numbers/start', true)
}
{
  // §2 assume：fixed 的值從頭到尾一樣，主體還沒建立時就是它之後的那個值
  const box = lc('box', 'n', { n: {} }), mk = op('mk', [], ok([], { creates: 'box' })), vip = noun('vip', B, { outside: 'fixed', ...per('box') }), as = (assume, x) => claim({ assume, ...x })
  const vipOnly = { kind: 'invariant', assert: N('vip') }
  tn('assume 還沒建立的主體的 fixed', [box, mk, vip, as(N('vip'), vipOnly)], 'holds', { subjects: 2 })
  tn('沒有 assume 就有反例', [box, mk, vip, claim(vipOnly)], { v: 'fails', len: 1 })
  tn('assume 反過來', [box, mk, vip, as(not(N('vip')), vipOnly)], { v: 'fails', len: 1 })
  tn('assume 永遠不成立', [box, mk, vip, as(all(N('vip'), not(N('vip'))), vipOnly)], { v: 'unfinished', vacuous: false })
  // fixed 又寫了 initial：就是那個值
  const set = v => ({ ...vip, data: { ...vip.data, initial: v } })
  tn('assume 讀到寫了 initial 的 fixed，符合', [box, mk, set(true), as(N('vip'), vipOnly)], 'holds', { subjects: 2 })
  tn('assume 讀到寫了 initial 的 fixed，不符合', [box, mk, set(false), as(N('vip'), vipOnly)], 'unfinished')
  // 和整個系統的 fixed 一起看：vip 才可以是 fast
  const fast = noun('fast', B, { outside: 'fixed', ...sys })
  tn('assume 兩個 fixed 的關係', [box, mk, vip, fast, as(any(not(N('fast')), N('vip')), { kind: 'invariant', assert: any(not(N('fast')), N('vip')) })], 'holds', { subjects: 2 })
  tn('assume 符合的起點還在', [box, mk, vip, fast, as(any(not(N('fast')), N('vip')), { kind: 'reachability', assert: all(N('fast'), N('vip')) })], { v: 'holds', len: 1 })
  // 只有主張說的那一個要符合，別的不管
  const cnt = noun('cnt', B, { initial: false, ...sys }), mark = [op('mark', [], ok(['cnt']), no()), cond('mark', not(N('vip'))), eff('mark', { cnt: L(true) })]
  tn('assume 只管主張說的那一個', [box, mk, vip, cnt, ...mark, as(N('vip'), { kind: 'reachability', assert: all(N('cnt'), st('box', 'n')) })], { v: 'holds', len: 3 }, S(2))
  const A = [box, mk, vip, as(not(N('vip')), vipOnly)], step = [{ kind: 'call', operation: 'mk', params: {}, choices: {}, outcome: 'ok', who: { box: 1 } }]
  // 反例沒有建立它、也沒有寫它的值：有一種值符合就收，由後面的理由拒絕
  const why = (name, assume, re) => { if (sk(name)) return; const p = replay([box, mk, vip, as(assume, vipOnly)], 'c', {}, { start: { nouns: {}, for: {} }, steps: [{ kind: 'idle' }] }, {}); check(name, !p.ok && re.test(p.why), p) }
  why('重放：還沒建立、沒寫值，起點照樣收', N('vip'), /assert 確定不成立/)
  why('重放：還沒建立、沒有一種值符合', all(N('vip'), not(N('vip'))), /起點不符合 assume/)
  rn('重放：assume 用之後建立的值，符合', A, { start: { nouns: { vip: false }, for: {} }, steps: step }, true)
  rn('重放：assume 用之後建立的值，不符合', [box, mk, vip, as(N('vip'), vipOnly)], { start: { nouns: { vip: false }, for: {} }, steps: step }, false)
}

// ═══════════ 第七版：不相關的步驟和 happens（§1.3 第 4 種步驟、§6） ═══════════
{
  // 整份和只放相關的（照 cone 算出來的）都要是同一個答案。part 是只放相關的答案，省略就和整份一樣
  const both = (name, batch, want, r = {}, part = want) => {
    if (sk(name)) return
    const c = new internals.Shape(batch).cone(batch.at(-1).data.expression.claims.c), only = { operations: [...c.ops], nouns: [...c.nouns] }
    tn(`${name}：整份`, batch, want, r); tn(`${name}：只放相關的`, batch, part, { ...r, only })
    return only
  }
  const out = (name, only, op) => { if (only) check(`${name}：${op} 不相關`, !only.operations.includes(op), only) }, into = (name, only, op) => { if (only) check(`${name}：${op} 相關`, only.operations.includes(op), only) }
  const h = { tickSeconds: 1200 }, now = noun('now', I, { outside: 'increasing' }), since = noun('since', opt(I), { initial: null, ...sys }), x = noun('x', B, { initial: false, ...sys }), ha = hap('a'), quiet = all(N('x'), not(ha))
  // 期限到的那一刻才做得到 a；時間被擋住時，沒有人做事也可以是 0 秒
  const b = op('b', [], ok([])), late = [now, since, x, op('a', [], ok(['x']), no()), cond('a', all(o('isPresent', N('since')), o('gte', N('now'), o('add', N('since'), D('PT1H'))))), eff('a', { x: L(true) }), op('reset', [], ok(['x', 'since'])), eff('reset', { x: L(false), since: N('now') }), must('reset', { within: 'PT1H' })]
  const six = (tag, more) => {
    const go = (name, c, want, r) => { const n = `期限擋住時間${tag}：${name}`; const only = both(n, [...late, ...more, claim(c)], want, h); if (more.length) out(n, only, 'b') }
    go('invariant', { kind: 'invariant', assert: any(ha, not(N('x'))) }, 'fails')
    go('reachability', { kind: 'reachability', assert: quiet }, 'holds')
    go('absence', { kind: 'absence', after: hap('reset'), never: quiet }, 'fails')
    go('eventually 的 when', { kind: 'eventually', when: quiet, assert: L(false) }, 'fails')
    go('recoverability', { kind: 'recoverability', when: N('x'), assert: quiet }, 'holds')
  }
  six('', [b]); six('、沒有別的操作', []) // 沒有 b 也一樣：靠的是 0 秒那一步
  // PT0S：做完 a 的那一刻時間就被擋住
  const zero = [x, op('a', [], ok(['x'])), eff('a', { x: L(true) }), op('reset', [], ok(['x']), no()), cond('reset', N('x')), eff('reset', { x: L(false) }), must('reset', { within: 'PT0S' })]
  both('PT0S', [...zero, b, inv(any(ha, not(N('x'))))], 'fails', h)
  both('PT0S、沒有別的操作', [...zero, inv(any(ha, not(N('x'))))], 'fails', h)
  // 0 秒不能停住時間：期限內一定會做，還是靠得住
  both('0 秒停不住時間', [...zero, b, claim({ kind: 'eventually', when: N('x'), assert: not(N('x')) })], 'holds', h)
  // 重放：0 秒寫成 ticks: 0；可以站在期限上，不能當成圈裡的時間
  const A = { kind: 'call', operation: 'a', params: {}, choices: {}, outcome: 'ok' }, wait = ticks => ({ kind: 'time', ticks })
  const Z = [...zero, b, inv(any(ha, not(N('x'))))], start = { nouns: { x: false }, for: {} }
  rn('重放：期限擋住時可以走 0 秒', Z, { start, steps: [A, wait(0)] }, true, 1200)
  rn('重放：期限擋住時不能走一格', Z, { start, steps: [A, wait(1)] }, false, 1200)
  rn('重放：少了 0 秒就不是反例', Z, { start, steps: [A] }, false, 1200)
  const stuck = [x, op('a', [], ok(['x'])), eff('a', { x: L(true) }), op('b', [], ok([])), must('b', { within: 'PT1H' }), claim({ kind: 'eventually', when: N('x'), assert: not(N('x')) })]
  rn('重放：圈裡只有 0 秒', stuck, { start, steps: [A], loop: [wait(0)] }, false, 1200)
  const loose = [now, x, op('a', [], ok(['x'])), eff('a', { x: L(true) }), claim({ kind: 'eventually', when: N('x'), assert: not(N('x')) })], s0 = { nouns: { x: false, now: 0 }, for: {} }
  rn('重放：沒有保證，圈裡只有 0 秒', loose, { start: s0, steps: [A], loop: [wait(0)] }, false, 1200)
  rn('重放：沒有保證，圈裡有時間', loose, { start: s0, steps: [A], loop: [wait(0), wait(1)] }, true, 1200)
  rn('重放：圈裡有 0 秒也有時間', stuck, { start, steps: [A], loop: [wait(0), wait(1), { kind: 'call', operation: 'b', params: {}, choices: {}, outcome: 'ok' }] }, true, 1200)

  // 甲：eventually 的 assert 裡，happens 在非正面的位置：現在和每一條 mustRun 也算相關
  const a1 = op('a', [], ok([])), always = [a1, must('a'), b, must('b')], ev1 = assert => claim({ kind: 'eventually', when: L(true), assert })
  into('非正面的 happens', both('非正面的 happens：別的保證讓它變成沒有', [...always, ev1(not(ha))], 'holds'), 'b')
  out('非正面的 happens：沒有保證的', both('非正面的 happens：沒有別的保證', [a1, must('a'), b, ev1(not(ha))], 'fails'), 'b')
  { const only = both('非正面的 happens：現在一直往前', [now, a1, must('a'), ev1(not(ha))], 'holds', h); if (only) check('非正面的 happens：現在相關', only.nouns.includes('now'), only) }
  // 它們照 §6 一路推下去：b 的條件讀到的也算
  const y = noun('y', B, { initial: true, ...sys }), offY = [op('off', [], ok(['y'])), eff('off', { y: L(false) })], onY = [op('b', [], ok([]), no()), cond('b', N('y')), must('b')]
  { const only = both('非正面的 happens：保證的條件讀到的', [a1, must('a'), y, ...offY, ...onY, ev1(not(ha))], 'fails'); into('非正面的 happens：保證的條件', only, 'off'); if (only) check('非正面的 happens：保證的條件讀到的名詞相關', only.nouns.includes('y'), only) }
  // 哪些位置算非正面
  const f = noun('f', B, { initial: false }), sets = new Map([
    ['not', not(ha), true], ['not not', not(not(ha)), false], ['all、any', all(any(ha, N('f')), N('f')), false], ['if 的前提', { op: 'if', condition: ha, then: N('f'), else: N('f') }, true], ['if 的結果', { op: 'if', condition: N('f'), then: ha, else: N('f') }, false],
    ['比真假', eq(ha, N('f')), true], ['單獨', ha, false], ['沒有 happens', not(N('f')), false],
  ].map(([k, e, yes]) => [k, [e, yes]]))
  for (const [k, [e, yes]] of sets) for (const [how, batch] of [['', [f, a1, b, must('b'), ev1(e)]], ['（寫成 Predicate）', [f, a1, b, must('b'), rule({ expression: { predicates: { pq: { predicate: e } } } }), ev1({ predicate: 'pq' })]], ['（when）', [f, a1, b, must('b'), claim({ kind: 'eventually', when: e, assert: L(false) })]]]) {
    const n = `位置 ${k}${how}`; if (sk(n)) continue
    const c = new internals.Shape(batch).cone(batch.at(-1).data.expression.claims.c); check(n, c.ops.has('b') === (yes && how !== '（when）'), [...c.ops])
  }
  for (const kind of ['invariant', 'reachability']) { const n = `位置 ${kind} 不加`; if (!sk(n)) { const q = [f, a1, b, must('b'), claim({ kind, assert: not(ha) })]; check(n, !new internals.Shape(q).cone(q.at(-1).data.expression.claims.c).ops.has('b')) } }

  // 兩個例外：整份沒有查完，只放相關的有結論（§6）
  const who = noun('who', T), ext = noun('ext', B, { definedBy: { external: true } })
  both('例外：不相關的保證做不完', [who, x, op('a', [], ok(['x'])), eff('a', { x: L(true) }), op('mail', ['who'], ok([])), must('mail', { within: 'PT1H', each: ['who'] }), ev1(N('x'))], 'unfinished', h, 'fails')
  // 不相關的 b 期限是 0、做完馬上又做得到：整份看時間走不下去，過了 1 小時才做得到的 r 永遠做不到；篩掉之後照用
  const r1 = [now, since, x, op('a', [], ok(['since']), no()), cond('a', not(o('isPresent', N('since')))), eff('a', { since: N('now') }), op('r', [], ok(['x']), no()), cond('r', all(o('isPresent', N('since')), o('gte', N('now'), o('add', N('since'), D('PT1H'))))), eff('r', { x: L(true) }), b], froze = [...r1, must('b', { within: 'PT0S' })]
  both('例外：PT0S 卡住時間，invariant', [...froze, inv(not(N('x')))], 'holds', h, 'fails')
  both('例外：PT0S 卡住時間，eventually', [...froze, ev1(N('x'))], 'holds', h, 'fails')
  both('例外：PT0S 卡住時間，reachability', [...froze, reachC(N('x'))], 'unfinished', h, 'holds')
  both('期限大於 0 就沒有例外', [...r1, must('b', { within: 'PT1H' }), inv(not(N('x')))], 'fails', h)
  // 相關的 PT0S 照放：b 改到主張讀的 y，時間一樣卡住，兩邊都成立
  both('相關的 PT0S 不是例外', [...r1.slice(0, -1), noun('y', B, { initial: false, ...sys }), op('b', [], ok(['y'])), eff('b', { y: L(true) }), must('b', { within: 'PT0S' }), inv(any(not(N('x')), not(N('y'))))], 'holds', h)
  both('例外：正面的 happens 讀到不知道', [ext, ...always.filter(z => z !== always[1]), ev1(all(any(ha, N('ext')), L(false)))], 'unfinished', {}, 'fails')
  // 證據要列的「可能永遠做不完的保證」只看寫法：不相關、有 within、each 列了有無限多個值的參數
  const ends = (name, type, x, want, rel = false) => {
    if (sk(name)) return
    const a = truth([noun('q', type), ...(type.type === 'ref' ? [noun('rows', list('id', { id: T }), { initial: [{ id: 'a' }] })] : []), noun('x', B, { initial: false, ...sys }), op('a', [], ok(['x'])), eff('a', { x: L(true) }), op('mail', ['q'], ok(rel ? ['x'] : [])), ...(rel ? [eff('mail', { x: L(true) })] : []), must('mail', x), inv(any(N('x'), not(N('x'))))], 'c', {}, { ...range, ...h })
    check(name, JSON.stringify(a.endless) === JSON.stringify(want), a)
  }
  const each = { within: 'PT1H', each: ['q'] }, mail = [{ operation: 'mail', each: ['q'] }]
  ends('做不完的保證：text', T, each, mail); ends('做不完的保證：沒有上限的整數', int(0), each, mail)
  ends('做不完的保證：上下限都有', int(0, 3), each, []); ends('做不完的保證：布林', B, each, []); ends('做不完的保證：ref 只有現在有的', { type: 'ref', list: 'rows' }, each, [])
  // 期限是 0：不管 each 寫什麼都列；相關的不列
  ends('做不完的保證：PT0S', B, { within: 'PT0S' }, [{ operation: 'mail', each: [] }]); ends('做不完的保證：寫成 PT0M', B, { within: 'PT0M', each: ['q'] }, mail)
  ends('做不完的保證：相關的 PT0S 不列', B, { within: 'PT0S' }, [], true)
  // each 列了沒有操作建立、又有無限多個的主體
  for (const [w, b, kind, made, want] of [['沒有名字', [Lc('van', 'on', { on: {} })], 'van', false, true], ['名字是 text', [noun('q', T), Lc('van', 'on', { on: {} }, perN('q'))], 'van', false, true], ['名字是布林', [noun('q', B), Lc('van', 'on', { on: {} }, perN('q'))], 'van', false, false], ['由操作建立', [Lc('van', 'on', { on: {} })], 'van', true, false]]) {
    const e = [{ lifecycleId: kind }], name = `做不完的保證：主體，${w}`
    if (sk(name)) continue
    const a = truth([...b, noun('f', B, { initial: false, ...per('van') }), noun('x', B, { initial: false, ...sys }), op('a', [], ok(['x'])), eff('a', { x: L(true) }), ...(made ? [op('mk', [], ok([], { creates: 'van' }))] : []), op('mail', [], ok(['f'])), eff('mail', { f: L(true) }), must('mail', { within: 'PT1H', each: e }), inv(any(N('x'), not(N('x'))))], 'c', {}, { ...range, ...h })
    check(name, JSON.stringify(a.endless) === JSON.stringify(want ? [{ operation: 'mail', each: e }] : []), a)
  }
  ends('做不完的保證：沒有 within', T, { each: ['q'] }, []); ends('做不完的保證：沒有 each', T, { within: 'PT1H' }, []); ends('做不完的保證：相關的不列', T, each, [], true)
  both('都知道就沒有例外', [ext, ...always.filter(z => z !== always[1]), ev1(all(ha, L(false)))], 'fails')
}
{
  // §5.1「少放一個主體時兩邊要剛好相等過」，不分主體是不是由操作建立。cs 一開始就要多少有多少
  const cs = lc('cs', 'closed', { closed: { open: 'opened' }, opened: {} }), cnt = noun('cnt', int(0), { initial: '0', ...sys }), up = [op('open', [], ok(['cnt'], ev('cs', 'open')), no()), eff('open', { cnt: plus1('cnt') })], most = n => inv(o('lte', N('cnt'), L(n)))
  tn('一開始就有的：放一個不能說成立', [cs, cnt, ...up, most(1)], 'unfinished')
  tn('一開始就有的：最多 1 個，放兩個有反例', [cs, cnt, ...up, most(1)], { v: 'fails', len: 2 }, S(2))
  tn('一開始就有的：最多 2 個，放兩個碰不到門檻', [cs, cnt, ...up, most(2)], 'unfinished', S(2))
  tn('一開始就有的：最多 2 個，放三個有反例', [cs, cnt, ...up, most(2)], { v: 'fails', len: 3 }, S(3))
  tn('一開始就有的：放兩個碰得到門檻', [cs, cnt, ...up, cond('open', o('lt', N('cnt'), L(1))), most(1)], 'holds', S(2))
  tn('一開始就有的：有檢查，放一個也不能說成立', [cs, cnt, ...up, cond('open', o('lt', N('cnt'), L(1))), most(1)], 'unfinished')
  // 別的主體沒有關係時不看
  const own = noun('own', int(0), { initial: '0', ...per('cs') })
  tn('一開始就有的：只改到自己的，放一個就夠', [cs, own, op('open', [], ok(['own'], ev('cs', 'open')), no()), eff('open', { own: plus1('own') }), inv(o('lte', N('own'), L(1)))], 'holds')
}

// ═══ 第四輪：指出主體的參數沒有值、沒有操作建立的主體一直都在、fresh、數字的候選值、主體的個數 ═══
{
  // §1.5：指出主體的選填參數沒有值 → 不知道會變成什麼。不只是建立主體的操作，碰到主體的也一樣
  const box = Lc('account', 'active', { active: { close: 'closed' }, closed: { reopen: 'active' } }, perN('acc')), flag = noun('flag', B, { initial: true, ...sys })
  const close = t => [noun('acc', t), box, flag, op('close', ['acc'], no(), ok(['flag'], ev('account', 'close'))), eff('close', { flag: L(true) }), inv(N('flag'))]
  for (const n of [1, 2, 3]) tn(`碰到的主體，參數可以沒有值（${n} 個）`, close(opt(T)), 'unfinished', S(n))
  for (const n of [2, 3]) tn(`碰到的主體，參數一定有值（${n} 個）`, close(T), 'holds', S(n))
  // 只透過無關的名詞碰到的也一樣：這次碰到的是哪一個，仍然不知道
  const cnt = noun('cnt', int(0), perN('acc')), via = t => [noun('acc', t), cnt, flag, op('go', ['acc'], ok(['flag', 'cnt'])), eff('go', { flag: L(true), cnt: L(0) }), inv(N('flag'))]
  tn('只透過無關的名詞碰到，參數可以沒有值', via(opt(T)), 'unfinished')
  tn('只透過無關的名詞碰到，參數一定有值', via(T), 'holds')
  // 主張說的主體：「沒有」不是一個主體，不用問
  const shut = (t, ...more) => [noun('acc', t), box, op('close', ['acc'], no(), ok([], ev('account', 'close'))), ...more]
  tn('主張說的主體，名詞是選填的', [noun('acc', opt(T)), box, reachC(st('account', 'active'))], { v: 'holds', len: 0 })
  tn('主張說的主體，名詞是選填的，寫在 for', [noun('acc', opt(T)), box, claim({ kind: 'reachability', for: ['acc'], assert: st('account', 'active') })], { v: 'holds', len: 0 })
  tn('主張說的主體，參數可以沒有值，走得到', shut(opt(T), claim({ kind: 'reachability', assert: st('account', 'closed') })), { v: 'holds', len: 1 })
  tn('主張說的主體，參數可以沒有值，不能說成立', shut(opt(T), inv(st('account', 'active', 'closed'))), 'unfinished')
  tn('主張說的主體，參數一定有值', shut(T, inv(st('account', 'active', 'closed'))), 'holds')
  // 參數沒有指出主體，選填的沒有值沒關係
  tn('沒有指出主體的選填參數', [noun('memo', opt(T)), flag, op('go', ['memo'], ok(['flag'])), eff('go', { flag: L(true) }), inv(N('flag'))], 'holds')
  // 沒有值的那一次只是可能，不能拿來說確定；有值的照舊確定
  tn('參數有值的那一次照舊確定', [noun('acc', opt(T)), box, noun('d', B, { initial: false, ...sys }), op('close', ['acc'], no(), ok(['d'], ev('account', 'close'))), eff('close', { d: L(true) }), reachC(N('d'))], { v: 'holds', len: 1 })
  // 挑的值指出碰到的是哪一個、又可以挑「沒有」的，也一樣
  const pick = t => [noun('acc', t), cnt, flag, op('go', [], ok(['flag', 'cnt'], { choices: [{ noun: 'acc' }] })), eff('go', { flag: L(true), cnt: L(0) }), inv(N('flag'))]
  tn('挑的值指出主體，可以是沒有', pick(opt(T)), 'unfinished')
  tn('挑的值指出主體，一定有', pick(T), 'holds')
}
{
  // §1.2：沒有操作建立的主體一開始就全部都在，所以保證碰到它們的操作一直做得到，還沒決定是哪一個也一樣
  const acc = noun('acc', T), pa = perN('acc'), mark = noun('mark', opt(int()), sys), cnt = noun('cnt', int(0), pa)
  const zero = (x = {}, ...more) => [acc, cnt, mark, op('close', [], ok(['mark', 'cnt'])), eff('close', { mark: { absent: true }, cnt: L(0) }), ...(x ? [must('close', x)] : []), ...more, soon(not(o('isPresent', N('mark'))))]
  for (const n of [1, 2, 3]) tn(`只透過無關的名詞碰到、沒有寫 each（${n} 個）`, zero(), 'holds', S(n))
  tn('只透過無關的名詞碰到，主張沒有寫 when', [...zero().slice(0, -1), claim({ kind: 'eventually', assert: not(o('isPresent', N('mark'))) })], 'holds')
  tn('沒有保證就不是', zero(null), 'unfinished')
  const box = Lc('box', 'n', { n: {} })
  tn('用 Lifecycle 的主體也一樣', [box, noun('cnt', int(0), per('box')), ...zero().slice(2)], 'holds')
  // 每一個主體各自保證：不管是哪幾個，總有一個，做了就好
  const flag = noun('flag', B, { initial: false, ...sys }), seen = noun('seen', B, { initial: false, ...pa }), go = (m, ...more) => [acc, flag, seen, op('go', ['acc'], ok(['flag', 'seen']), no()), eff('go', { flag: L(true), seen: L(true) }), must('go', m), ...more]
  for (const n of [1, 2]) tn(`每一個主體各自保證（${n} 個）`, go({ each: ['acc'] }, soon(N('flag'))), 'holds', S(n))
  tn('每一個主體各自保證，做過的不能再做，只放一個', go({ each: ['acc'] }, cond('go', not(N('seen'))), soon(N('flag'))), 'unfinished', S(1)) // 別的主體有關係（§5.1）
  tn('每一個主體各自保證，做過的不能再做', go({ each: ['acc'] }, cond('go', not(N('seen'))), soon(N('flag'))), 'holds', S(2))
  tn('沒有寫 each，碰到的又是哪一個有差別', go({}, cond('go', not(N('seen'))), soon(N('flag'))), 'unfinished', S(2)) // §3.1
  // 有期限：一直做得到，時間就被擋住
  const timed = (...more) => [acc, cnt, flag, noun('now', I, { outside: 'increasing' }), noun('at', opt(I), { initial: null, ...sys }), op('start', [], ok(['at']), no()), cond('start', not(o('isPresent', N('at')))), eff('start', { at: N('now') }),
    op('go', [], ok(['flag', 'cnt'])), eff('go', { flag: L(true), cnt: L(0) }), ...more, inv(any(N('flag'), not(o('isPresent', N('at'))), o('lte', N('now'), o('add', N('at'), D('PT1H')))))]
  tn('碰到還沒決定是哪一個的主體，期限擋得住時間', timed(must('go', { within: 'PT1H' })), 'holds', { tickSeconds: 1800 })
  tn('碰到還沒決定是哪一個的主體，期限太長', timed(must('go', { within: 'PT2H' })), 'fails', { tickSeconds: 1800 })
  // 選得到成功，選到失敗的那一次不算做了，不會重新計時（§3.2、§3.3）
  const lose = b => [...b.slice(0, 8), noun('b', B), noun('w', B, { initial: false, ...sys }), op('go', ['b'], ok(['flag', 'cnt']), no({ changes: ['w', 'cnt'] })), cond('go', N('b')), eff('go', { flag: L(true), cnt: L(0) }), eff('go', { w: L(true), cnt: L(0) }, 'no'), ...b.slice(10)]
  tn('還沒決定是哪一個，選到失敗的不重新計時', lose(timed(must('go', { within: 'PT1H' }))), 'holds', { tickSeconds: 1800 })
  const own = b => [...b.slice(0, 8), seen, op('go', ['acc'], ok(['flag', 'seen'])), eff('go', { flag: L(true), seen: L(true) }), ...b.slice(10)]
  // 手推是成立。照 §5.2 要 20 分鐘和 10 分鐘各一次，10 分鐘的超過 33 萬個狀態，走不完；30 分鐘一格的除了格子太粗以外沒有別的原因
  { const a = tn('每一個主體各自有期限，期限擋得住時間', own(timed(must('go', { within: 'PT1H', each: ['acc'] }))), 'unfinished', { ...S(2), tickSeconds: 1800 }); if (a) check('每一個主體各自有期限：只差格子', /^時間一格給得太長/.test(a.reason), a) }
  // 有的主體一開始就做不到（沒寫 initial，任何一個值都可能）：不能說一直做得到
  const r = noun('r', B, { outside: 'fixed', ...pa })
  const two = b => b.map(x => x === acc ? noun('acc', E('a', 'b')) : x)
  tn('主體一開始的值決定做不做得到，只有兩個', two(go({ each: ['acc'] }, r, cond('go', N('r')), soon(N('flag')))), 'fails', S(2)) // 兩個一開始都做不到
  tn('主體一開始的值決定做不做得到', go({ each: ['acc'] }, r, cond('go', N('r')), soon(N('flag'))), 'unfinished', S(2)) // 沒有放進來的那些，一開始是哪個值沒有寫，不能說確定做不到（§5.3）
  const sees = noun('sees', B, { definedBy: { external: true } }), maybe = claim({ kind: 'eventually', when: N('sees'), assert: N('flag') }) // when 不知道：不會有確定的反例，只看說不說得出成立
  tn('主體一開始的值決定做不做得到，不能說成立', go({ each: ['acc'] }, sees, r, cond('go', N('r')), maybe), 'unfinished', S(2))
  { const a = tn('主體一開始是什麼都做得到，只差 when', go({ each: ['acc'] }, sees, r, cond('go', any(N('r'), not(N('r')))), maybe), 'unfinished', S(2)); if (a) check('主體一開始是什麼都做得到：只差 when 沒有確定成立過（D586 (3)）', /^碰不到門檻：when、after 一次都沒有確定成立/.test(a.reason), a) }
  // 選得到成功時，選到失敗的呼叫不算做了（§3.2）；還沒決定是哪一個主體時也一樣
  const b = noun('b', B), w = noun('w', B, { initial: false, ...sys })
  tn('還沒決定是哪一個，選到失敗的不算做了', [acc, cnt, flag, b, w, op('go', ['b'], ok(['flag', 'cnt']), no({ changes: ['w', 'cnt'] })), cond('go', N('b')), eff('go', { flag: L(true), cnt: L(0) }), eff('go', { w: L(true), cnt: L(0) }, 'no'), must('go'), soon(N('flag'))], 'holds')
}
{
  // §1.1 fresh：由操作建立的主體，名字算在「現在資料裡的識別值」；沒有操作建立的不算
  const acct = noun('acct', T), nid = noun('nid', T), last = noun('last', opt(T), { initial: null, ...sys }), same1 = noun('own', opt(T), { initial: null, ...perN('acct') })
  const box = Lc('box', 'n', { n: { mark: 'm' }, m: {} }, perN('acct')), taken = { key: 'taken', kind: 'failure', changes: [] }
  const mk = op('mk', ['acct'], ok([], { creates: 'box', whenExists: 'taken' }), taken)
  const pick = (params = []) => op('pick', params, ok(['last'], { choices: [{ noun: 'nid', fresh: true }] })), set = eff('pick', { last: N('nid') })
  const never = (w = { nid: N('acct') }) => claim({ kind: 'absence', for: ['acct'], after: st('box', 'n', 'm'), never: hap('pick', 'ok', w) })
  // nid 和 acct 都是 text，同一組
  tn('fresh 不會是由操作建立的主體的名字', [acct, nid, last, box, mk, pick(), set, never()], 'holds')
  tn('fresh 可以是沒有操作建立的主體的名字', [acct, nid, last, box, pick(), set, never()], 'fails')
  tn('fresh 主體是這次呼叫的參數指出來的，仍然要不同', [acct, nid, last, box, same1, op('pick', ['acct'], ok(['last', 'own'], { choices: [{ noun: 'nid', fresh: true }] })), eff('pick', { last: N('nid'), own: N('nid') }), never({ acct: N('acct'), nid: N('acct') })], 'holds')
  // 上下限都有寫的整數：沒有操作建立的主體把編號用光，照樣挑得到
  const k = int(1, 2), n = noun('n', int(0), { initial: '0', ...sys }), two = made => [noun('acct', k), noun('nid', k), n, noun('last', opt(k), { initial: null, ...sys }), box, ...(made ? [mk] : []),
    op('touch', ['acct'], ok(['last'], ev('box', 'mark')), no()), eff('touch', { last: If(L(true), N('last'), N('acct')) }), op('pick', [], ok(['n', 'last'], { choices: [{ noun: 'nid', fresh: true }] }), no()), eff('pick', { n: plus1('n'), last: N('nid') }), cond('pick', o('lt', N('n'), L(2)))]
  tn('fresh 編號：沒有操作建立的主體不會用光', [...two(false), inv(o('lte', N('n'), L(2)))], 'holds', S(2))
  tn('fresh 編號：由操作建立的主體會用光', [...two(true), inv(o('lte', N('n'), L(2)))], 'unfinished', S(2))
  // 挑到沒有操作建立的主體的名字之後，不會再挑到同一個
  const done = noun('done', B, { initial: false, ...perN('acct') })
  tn('fresh 挑過的主體名字不會再挑到', [acct, done, op('take', [], ok(['done'], { choices: [{ noun: 'acct', fresh: true }] })), eff('take', { done: L(true) }), claim({ kind: 'absence', for: ['acct'], after: N('done'), never: hap('take', 'ok', { acct: N('acct') }) })], 'holds')
  tn('fresh 挑得到沒有操作建立的主體', [acct, done, op('take', [], ok(['done'], { choices: [{ noun: 'acct', fresh: true }] })), eff('take', { done: L(true) }), claim({ kind: 'reachability', for: ['acct'], assert: N('done') })], { v: 'holds', len: 1 })
  // 沒有列在 for：挑到的那一個以前挑過的話，dup 會變成 true
  const dup = noun('dup', B, { initial: false, ...sys }), take = op('take', [], ok(['done', 'dup'], { choices: [{ noun: 'acct', fresh: true }] })), sees = eff('take', { done: L(true), dup: any(N('dup'), N('done')) })
  tn('fresh 挑過的主體名字不會再挑到，主張沒有說是哪一個', [acct, done, dup, take, sees, inv(not(N('dup')))], 'holds', S(2))
  tn('fresh 可以挑到別的操作碰過的主體', [acct, done, dup, take, sees, op('mark', ['acct'], ok(['done'])), eff('mark', { done: L(true) }), inv(not(N('dup')))], { v: 'fails', len: 2 }, S(2))
  // 對這一個主體挑不到，不等於挑不到值；真的每一個都不行才是
  const pick1 = p => [acct, done, op('take', [], ok(['done'], { choices: [{ noun: 'acct' }] })), choice('take', p), eff('take', { done: L(true) }), claim({ kind: 'invariant', for: ['acct'], assert: any(N('done'), not(N('done'))) })]
  tn('挑的值指出主體，挑得到別的', pick1(not(N('done'))), 'holds')
  tn('挑的值指出主體，每一個都不行', pick1(L(false)), 'unfinished')
}
{
  // §5.1 數字的候選值：只拿來直接和不會變的數比的參數，不算限定
  const p = noun('p', int()), d = noun('d', B, { initial: false, ...sys }), lvl = noun('lvl', int(), { initial: '3', ...sys }), last = noun('last', int(), { initial: '0', ...sys }), wide = { wide: null }
  const go = (pred, ...more) => [p, d, op('go', ['p'], ok(['d']), no()), ...(pred ? [cond('go', pred)] : []), eff('go', { d: L(true) }), ...more]
  const has2 = (name, batch, yes, r = {}, want = 'holds') => lim(name, tn(name, batch, want, { ...wide, ...r }), 'numbers/start', yes), any01 = inv(any(N('d'), not(N('d'))))
  for (const c of ['lt', 'lte', 'gt', 'gte', 'eq', 'neq']) has2(`參數 ${c} 寫死的數`, [...go(o(c, N('p'), L(5))), any01], false)
  has2('寫死的數 lt 參數', [...go(o('lt', L(5), N('p'))), any01], false)
  has2('參數和設定比', [...go(o('lt', N('p'), N('lvl')), lvl), any01], false)
  has2('參數和 fixed 有 initial 的比', [...go(o('lt', N('p'), N('lvl')), noun('lvl', int(), { initial: '3', outside: 'fixed', ...sys })), any01], false)
  has2('參數和會變的比', [...go(o('lt', N('p'), N('lvl')), lvl, op('up', [], ok(['lvl'])), eff('up', { lvl: If(o('lt', N('lvl'), L(5)), plus1('lvl'), N('lvl')) })), any01], true)
  has2('參數和外面會改的比', [...go(o('lt', N('p'), N('lvl')), noun('lvl', int(0, 3), { initial: '3', outside: 'free', ...sys })), any01], true)
  has2('參數拿去算', [...go(o('lt', o('add', N('p'), L(1)), L(5))), any01], true)
  has2('參數和別的參數比', [p, noun('q', int()), d, op('go', ['p', 'q'], ok(['d']), no()), cond('go', o('lt', N('p'), N('q'))), eff('go', { d: L(true) }), any01], true)
  has2('參數存下來', [p, last, op('go', ['p'], ok(['last']), no()), cond('go', o('lt', N('p'), L(5))), cond('go', o('gt', N('p'), L(0))), eff('go', { last: N('p') }), inv(o('lt', N('last'), L(5)))], true)
  has2('參數存進無關的名詞', [...go(o('lt', N('p'), L(5))), last, op('keep', ['p'], ok(['last'])), eff('keep', { last: N('p') }), any01], false)
  has2('effect 裡直接和寫死的數比', [p, d, op('go', ['p'], ok(['d'])), eff('go', { d: o('lt', N('p'), L(5)) }), any01], false)
  has2('happens 的 with 讀到', [...go(o('lt', N('p'), L(5))), inv(any(not(hap('go', 'ok', { p: L(3) })), N('d')))], true)
  has2('each 讀到', [...go(o('lt', N('p'), L(5))), must('go', { each: ['p'] }), any01], true)
  has2('時間點不適用', [noun('at', I), d, op('go', ['at'], ok(['d']), no()), cond('go', o('lt', N('at'), { literal: { type: 'instant', value: '2026-01-01T00:00:00Z' } })), eff('go', { d: L(true) }), any01], true)
  has2('挑的值不適用', [p, d, op('go', [], ok(['d'], { choices: [{ noun: 'p' }] })), choice('go', o('lt', N('p'), L(5))), eff('go', { d: L(true) }), any01], true)
  const boxP = [noun('cnt', B, { initial: false, ...perN('p') })]
  has2('用來指出主體不適用', [...boxP, p, d, op('go', ['p'], ok(['d', 'cnt']), no()), cond('go', o('lt', N('p'), L(5))), eff('go', { d: L(true), cnt: L(true) }), any01], true, S(2))
  has2('會擋住 fresh 的不適用', [...go(o('lt', N('p'), L(5))).slice(0, 2), noun('x', int()), last, op('keep', ['p'], ok(['last'])), eff('keep', { last: N('p') }), op('keep2', ['x'], ok(['last'])), eff('keep2', { last: N('x') }), op('go', ['p'], ok(['d'], { choices: [{ noun: 'x', fresh: true }] }), no()), cond('go', o('lt', N('p'), L(5))), eff('go', { d: L(true) }), any01], true, {}, 'unfinished') // 照數字試的 x 會用完（D587 (5)）
  // fresh 的那一個自己有上下限，不算限定；算的是會擋住它的參數
  has2('會擋住 fresh 的不適用，fresh 有上下限', [p, d, noun('x', int(1, 9)), last, op('keep', ['p'], ok(['last'])), eff('keep', { last: N('p') }), op('keep2', ['x'], ok(['last'])), eff('keep2', { last: N('x') }), op('go', ['p'], ok(['d'], { choices: [{ noun: 'x', fresh: true }] }), no()), cond('go', o('lt', N('p'), L(5))), cond('go', not(N('d'))), eff('go', { d: L(true) }), any01], true)
  has2('同一個操作存進無關的名詞', [p, d, last, op('go', ['p'], ok(['d', 'last']), no()), cond('go', o('lt', N('p'), L(5))), eff('go', { d: L(true), last: N('p') }), any01], false)
  // 決策表的格子和區間
  const dt = (...rows) => rule({ anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'dt', inputs: ['p'], rules: rows.map(([p, result]) => ({ when: { p }, then: { result } })) } })
  has2('決策表的區間', [...go(null, dt([{ gte: '3' }, 'ok'], [{ lt: '3' }, 'no'])), any01], false)
  // 選填的：「沒有值」也試過
  const q = [noun('p', opt(int())), ...go(o('lt', N('p'), L(5))).slice(1)]
  has2('選填的參數', [...q, any01], false)
  has2('選填的參數用 isPresent 問有沒有值', [noun('p', opt(int())), d, op('go', ['p'], ok(['d']), no()), cond('go', all(o('isPresent', N('p')), o('lt', N('p'), L(5)))), eff('go', { d: L(true) }), any01], false)
  has2('選填的參數只用 isPresent 問', [noun('p', opt(int())), d, op('go', ['p'], ok(['d']), no()), cond('go', o('isPresent', N('p'))), eff('go', { d: L(true) }), any01], false)
  has2('選填的參數用 isPresent 問，又拿去算', [noun('p', opt(int())), d, op('go', ['p'], ok(['d']), no()), cond('go', all(o('isPresent', N('p')), o('lt', o('add', N('p'), L(1)), L(5)))), eff('go', { d: L(true) }), any01], true)
  has2('參數和設定加 1 比', [...go(o('lt', N('p'), plus1('lvl')), lvl), any01], true)
  has2('選填的參數和設定加 1 比，也問有沒有值', [noun('p', opt(int())), lvl, d, op('go', ['p'], ok(['d']), no()), cond('go', all(o('isPresent', N('p')), o('lt', N('p'), plus1('lvl')))), eff('go', { d: L(true) }), any01], true)
  has2('選填的參數和設定比，也問有沒有值', [noun('p', opt(int())), lvl, d, op('go', ['p'], ok(['d']), no()), cond('go', all(o('isPresent', N('p')), o('lt', N('p'), N('lvl')))), eff('go', { d: L(true) }), any01], false)
  has2('選填的時間點用 isPresent 問', [noun('at', opt(I)), d, op('go', ['at'], ok(['d']), no()), cond('go', o('isPresent', N('at'))), eff('go', { d: L(true) }), any01], true)
  const none = [noun('p', opt(int())), d, op('go', ['p'], ok(['d']), no()), cond('go', all(o('isPresent', N('p')), not(o('isPresent', N('p'))))), eff('go', { d: L(true) }), reachC(N('d'))]
  tn('有值和沒有值都試過，走不到是確定的', none, 'fails', wide)
  tn('選填的參數，沒有值也試', [...q, inv(not(hap('go', 'ok', { p: { absent: true } })))], 'unfinished', wide)
  // 不算限定，所以走不到就是真的走不到
  tn('試完了，走不到是確定的', [...go(all(o('lt', N('p'), L(5)), o('gt', N('p'), L(7)))), reachC(N('d'))], 'fails', wide)
  tn('沒有試完，走不到不確定', [...go(o('lt', o('add', N('p'), L(1)), N('p'))), reachC(N('d'))], 'unfinished', wide)
  // 呼叫的人指定要試的值，少了一段就算只試了幾個值，比較的兩邊又沒有都看過（D566）
  tn('指定的值少了一段', [...go(o('lt', N('p'), L(5))), any01], 'unfinished', { ...wide, numbers: { p: [0, 1] } })
  has2('指定的值每一段都有', [...go(o('lt', N('p'), L(5))), any01], false, { numbers: { p: [0, 5, 9] } })
  tn('eq 指定的值少了等於的那一個', [...go(eq(N('p'), L(5))), any01], 'unfinished', { ...wide, numbers: { p: [0, 9] } })
}
{
  // §5.1 超出：保證的事會超出筆數、上限或主體個數時，只是不再要求它；超出的那一步不看，之後不會變成不知道。成立時另外列出來（unseen）
  const un = (name, a, want) => { if (a) check(`${name}：unseen`, JSON.stringify(a.unseen) === JSON.stringify(want.map(([operationId, ...over]) => ({ operationId, over }))), a.unseen) }, tu = (name, batch, want, r = {}) => un(name, tn(name, batch, 'holds', r), want)
  const d = noun('d', B, { initial: true, ...sys }), mk = open(['d']), put = eff('open', { d: L(true) }), fine = inv(N('d'))
  tu('保證的事會超出主體個數', [cs, d, mk, put, must('open'), fine], [['open', '主體 L:cs']], S(2))
  tu('保證成功的事會超出主體個數', [cs, d, mk, put, must('open', { outcome: 'ok' }), fine], [['open', '主體 L:cs']], S(2))
  // 沒有操作建立的：沒放進來的那些也在，它們的事做了之後的走法一樣沒有看
  const who = t => [noun('acc', t), noun('seen', B, { initial: false, ...perN('acc') }), d, op('go', ['acc'], ok(['d', 'seen']), no()), cond('go', not(N('seen'))), eff('go', { d: L(true), seen: L(true) }), must('go', { each: ['acc'] }), fine]
  tu('沒有放進來的主體，保證的事沒有看', who(T), [['go', '主體 N:acc']], S(2))
  tu('主體全部放進來，保證的事都看了', who(E('a', 'b')), [], S(2))
  tu('沒有保證的事超出主體個數', [cs, d, mk, put, fine], [], S(2))
  const n = noun('n', int(0), { initial: '0', ...sys }), cap = [cs, d, n, op('open', [], ok(['d', 'n'], { creates: 'cs' }), no()), eff('open', { d: L(true), n: plus1('n') }), cond('open', o('lt', N('n'), L(2)))]
  tu('保證的事不會超出主體個數', [...cap, must('open'), fine], [], S(2))
  // 超出的那件事不再要求：靠「放滿了，只剩別的事做得到」說不出成立；不會超出的照舊可以靠
  const e = noun('e', B, { initial: false, ...sys }), sw = noun('sw', B)
  const either = (...more) => [cs, d, e, n, sw, op('open', ['sw'], ok(['n'], { creates: 'cs' }), { key: 'two', kind: 'failure', changes: ['e'] }), cond('open', N('sw'), 'two'), eff('open', { n: plus1('n') }), eff('open', { e: L(true) }, 'two'), must('open'), ...more, soon(N('e'))]
  tn('一直做會超出的那一種，不能說另一種一定會做', either(), 'unfinished', { ...S(2), max: { n: 9 } })
  // 清單、數字上限照同一套
  const log = noun('log', list(undefined, { k: B }), { initial: [], ...sys }), wr = (...more) => [log, d, op('w', [], ok(['log', 'd']), no()), eff('w', { log: add({ k: L(true) }), d: o('gte', count('log'), L(0)) }), ...more, fine]
  tu('保證的事會超出筆數', wr(must('w')), [['w', 'log']])
  tu('沒有保證的事超出筆數', wr(), [])
  tu('保證的事不會超出筆數', wr(must('w'), cond('w', o('lt', count('log'), L(1)))), [])
  // 靠「只剩這一件做得到」：log 滿了以後 w 超出，不能說它一定會讓 q 變成 true
  const q = noun('q', B, { initial: false, ...sys }), hit = { key: 'hit', kind: 'success', changes: ['q'] }, bad = { key: 'bad', kind: 'failure', source: 'environment', changes: ['log'] }
  const tryIt = (...more) => [log, q, op('w', [], hit, bad), eff('w', { q: L(true) }, 'hit'), eff('w', { log: add({ k: L(true) }) }, 'bad'), must('w'), ...more, soon(N('q'))]
  tn('每次失敗都多一筆，滿了不能說一定成功', tryIt(), 'unfinished')
  // 數字上限照同一套
  const num1 = (...more) => [n, d, op('w', [], ok(['n', 'd']), no()), eff('w', { n: plus1('n'), d: o('gte', N('n'), L(0)) }), ...more, inv(any(N('d'), o('gt', N('n'), N('n'))))]
  tu('保證的事會超出數字上限', num1(must('w')), [['w', 'n']], { max: { n: 3 } })
  tu('沒有保證的事超出數字上限', num1(), [], { max: { n: 3 } })
  // 期限也不再擋住時間：不然清單滿了以後時間會停住，得到假的「不會超過 3 小時」
  const clock = (...more) => [log, d, noun('now', I, { outside: 'increasing' }), noun('at', opt(I), { initial: null, ...sys }), op('w', [], ok(['log', 'at'])), eff('w', { log: add({ k: L(true) }), at: If(o('isPresent', N('at')), N('at'), N('now')) }), ...more, inv(any(not(o('isPresent', N('at'))), o('lte', N('now'), o('add', N('at'), D('PT3H')))))]
  tn('保證的事超出筆數，期限不再擋住時間', clock(must('w', { within: 'PT1H' })), 'unfinished', { size: 1, tickSeconds: 1800 })
  tn('沒有保證，時間照走', clock(), 'fails', { size: 1, tickSeconds: 1800 })
  // 做不到的事（條件一直不通過，只有外部決定的結果）超出，不是它的做法
  const ext = { key: 'ext', kind: 'failure', source: 'environment', changes: ['log'] }
  tu('做不到的事，外部決定的結果超出筆數', [log, d, op('w', [], ok(['log', 'd']), no(), ext), eff('w', { log: add({ k: L(true) }), d: o('gte', count('log'), L(0)) }), eff('w', { log: add({ k: L(true) }) }, 'ext'), cond('w', L(false)), must('w'), fine], [])
  tu('做得到的事，外部決定的結果超出筆數', [log, d, op('w', [], ok(['d']), ext), eff('w', { d: o('gte', count('log'), L(0)) }), eff('w', { log: add({ k: L(true) }) }, 'ext'), must('w'), fine], [['w', 'log']])
  // 不相關的操作的保證不放（§6）
  tu('不相關的保證超出筆數', [log, d, op('w', [], ok(['log'])), eff('w', { log: add({ k: L(true) }) }), must('w'), op('x', [], ok(['d'])), eff('x', { d: L(true) }), fine], [], { only: undefined })
  // 照數字處理的 fresh，試的值用完了，是沒有查完的原因（D587 (5)）
  const free9 = {}
  const num = (...more) => [noun('x', int(1)), noun('top', int(0), { initial: '0', ...sys }), d, op('w', [], ok(['top', 'd'], { choices: [{ noun: 'x', fresh: true }] })), eff('w', { top: N('x'), d: o('gte', N('top'), L(0)) }), ...more, fine]
  for (const [how, ...more] of [['保證的事', must('w')], ['沒有保證的事']]) { const a = tn(`${how}把試的編號用完`, num(...more), 'unfinished', free9); if (a) check(`${how}把試的編號用完：原因`, /^x 試的值用完了/.test(a.reason), a.reason) }
}
{
  // §5.1 主體的個數：名詞只有有限個值，而且每一個值都放進來，不算限定
  const cur = noun('n', int(0), { initial: '0', ...sys }), mark = noun('m', B, { initial: false, ...perN('acct') }), le = v => inv(o('lte', N('n'), L(v)))
  const once = t => [noun('acct', t), cur, mark, op('go', ['acct'], ok(['n', 'm']), no()), cond('go', not(N('m'))), eff('go', { n: plus1('n'), m: L(true) })]
  const kinds = [['enum', E('a', 'b')], ['boolean', B], ['整數', int(1, 2)]]
  for (const [w, t] of kinds) {
    lim(`有限個主體 ${w}`, tn(`有限個主體 ${w} 全部放進來`, [...once(t), le(5)], 'holds', S(2)), 'subjects', false)
    tn(`有限個主體 ${w} 沒有全部放進來`, [...once(t), le(5)], 'unfinished', S(1))
    tn(`有限個主體 ${w} 走不到是確定的`, [...once(t), reachC(o('gt', N('n'), L(2)))], 'fails', S(2))
  }
  lim('有限個主體 3 個值只放 2 個', tn('有限個主體 3 個值只放 2 個', [...once(E('a', 'b', 'c')), le(5)], 'unfinished', S(2)), 'subjects', true)
  tn('有限個主體 3 個值放 3 個', [...once(E('a', 'b', 'c')), le(5)], 'holds', S(3))
  for (const [w, t] of [['text', T], ['只寫下限的整數', int(1)]]) lim(`無限個主體 ${w}`, tn(`無限個主體 ${w}`, [...once(t), le(5)], 'unfinished', S(2)), 'subjects', true)
  // 由操作建立的也一樣
  const box = Lc('box', 'n', { n: {} }, perN('acct')), reg = t => [noun('acct', t), cur, box, op('reg', ['acct'], ok(['n'], { creates: 'box', whenExists: 'taken' }), { key: 'taken', kind: 'failure', changes: [] }), eff('reg', { n: plus1('n') })]
  lim('有限個主體，由操作建立', tn('有限個主體，由操作建立', [...reg(E('a', 'b')), le(5)], 'holds', S(2)), 'subjects', false)
  lim('有限個主體，由操作建立，沒有全部放進來', tn('有限個主體，由操作建立，沒有全部放進來', [...reg(E('a', 'b', 'c')), le(5)], 'unfinished', S(2)), 'subjects', true)
  // 都登記過之後 n 不會再變，回不到 0
  tn('有限個主體，由操作建立、有保證，回不去是確定的', [...reg(E('a', 'b')), must('reg'), claim({ kind: 'recoverability', when: L(true), assert: eq(N('n'), L(0)) })], { v: 'fails', len: 1 }, S(2))
  // 別種主體照舊各自算
  lim('有限個主體和別種主體', tn('有限個主體和別種主體', [...once(E('a', 'b')), cs, op('open', [], ok(['n'], { creates: 'cs' })), eff('open', { n: N('n') }), le(5)], 'unfinished', S(2)), 'subjects', true)
}

{
  // §3.1：保證的操作會建立主體。新建立的那一個不是由參數、也不是由非 fresh 的值指出來的，each 不用列，也不能列
  const d = noun('d', B, { initial: false, ...sys }), own = noun('own', B, { initial: false, ...per('cs') }), done = soon(N('d'))
  const mk = (changes, x) => [cs, d, own, op('open', [], ok(['d', ...changes], { creates: 'cs' })), eff('open', { d: L(true), ...(changes.length ? { own: L(true) } : {}) }), must('open', x)]
  const inval = (name, batch, problem) => { const a = tn(name, batch, 'invalid', S(2)); if (a) { check(`${name}：problem`, JSON.stringify(a.problems) === JSON.stringify([{ operation: 'open', outcome: null, problem }]), a.problems); check(`${name}：重放`, replay(batch, 'c', {}, { start: {}, steps: [] }, {}).ok === false) } }
  tn('保證的操作建立主體：不用列', [...mk([]), done], 'holds', S(2))
  // 相關的資料屬於新建立的那一個，一樣不用列：主張問「有沒有一個 own」要靠 d
  tn('保證的操作建立主體，也寫它的資料：不用列', [...mk(['own']), op('see', [], ok(['d']), no()), cond('see', N('own')), eff('see', { d: L(true) }), done], 'holds', S(2))
  inval('保證的操作建立主體：不能列', [...mk([], { each: [{ lifecycleId: 'cs' }] }), done], 'each_created')
  inval('保證的操作建立主體，和主張無關也不能列', [...mk([], { each: [{ lifecycleId: 'cs' }] }), noun('z', B, { initial: true, ...sys }), inv(N('z'))], 'each_created')
  // fresh 挑的名字指出來的，也一樣
  const acct = noun('acct', T), box = Lc('box', 'n', { n: { go: 'm' }, m: {} }, perN('acct')), byF = x => [acct, box, d, op('open', [], ok(['d'], { creates: 'box', choices: [{ noun: 'acct', fresh: true }] })), eff('open', { d: L(true) }), must('open', x)]
  tn('fresh 挑的名字指出新主體：不用列', [...byF(), done], 'holds', S(2))
  inval('fresh 挑的名字指出新主體：不能列', [...byF({ each: [{ lifecycleId: 'box' }] }), done], 'each_created')
  // 由參數、或不是 fresh 的值指出來的：照原本的規則，沒列就不能靠
  const taken = { key: 'taken', kind: 'failure', changes: [] }, mark = noun('mark', B, { initial: false, ...perN('acct') })
  const byP = (x, ps = ['acct'], choices = undefined) => [acct, box, d, mark, op('open', ps, ok(['d', 'mark'], { creates: 'box', whenExists: 'taken', ...(choices ? { choices } : {}) }), taken), eff('open', { d: N('mark'), mark: L(true) }), op('fix', [], ok(['d'])), eff('fix', { d: L(true) }), must('open', x), must('fix'), done]
  const loose = (name, batch, want) => { const s = new internals.Shape(batch), c = batch.map(x => x.data.expression?.claims?.c).find(Boolean), a = s.info.get('open').musts[0]; check(name, s.looseMust(c, a) === want, s.looseMust(c, a)) }
  loose('參數指出新主體：沒列就不能靠', byP(), true)
  loose('參數指出新主體：列了參數', byP({ each: ['acct'] }), false)
  loose('非 fresh 的值指出新主體：沒列就不能靠', byP(undefined, [], [{ noun: 'acct' }]), true)
  loose('fresh 挑的指出新主體：不用列', byP(undefined, [], [{ noun: 'acct', fresh: true }]).map(x => x.data.key === 'open' ? { ...x, data: { ...x.data, outcomes: x.data.outcomes.map(({ whenExists, ...y }) => y) } } : x), false)
  tn('參數指出新主體：可以列主體', byP({ each: [{ lifecycleId: 'box' }] }), 'holds', S(2))
  // 同一個結果改新的那一個的資料、觸發它的事件，碰到的都還是只有新的那一個：不用列，也不能列
  inval('保證的操作建立主體，也寫它的資料：不能列', [...mk(['own'], { each: [{ lifecycleId: 'cs' }] }), done], 'each_created')
  const evt = x => [cs, d, op('open', [], ok(['d'], { creates: 'cs', events: [{ lifecycleId: 'cs', event: 'merge', whenUnavailable: 'no' }] }), no()), eff('open', { d: L(true) }), must('open', x), done]
  tn('保證的操作建立主體，也觸發它的事件：不用列', evt(), 'holds', S(2))
  inval('保證的操作建立主體，也觸發它的事件：不能列', evt({ each: [{ lifecycleId: 'cs' }] }), 'each_created')
}
{
  // §2：eventually、recoverability 的 when 可以省略，省略就是一直成立
  const d = noun('d', B, { initial: false, ...sys }), set = v => [op('set' + v, [], ok(['d'])), eff('set' + v, { d: L(v) })], ev0 = assert => claim({ kind: 'eventually', assert }), rec = assert => claim({ kind: 'recoverability', assert })
  tn('eventually 沒寫 when，成立', [d, ...set(true), must('settrue'), ev0(N('d'))], { v: 'holds', vacuous: false })
  tn('eventually 沒寫 when，不成立', [d, ...set(true), ev0(N('d'))], 'fails')
  tn('eventually 寫了 when，前提碰不到', [d, claim({ kind: 'eventually', when: N('d'), assert: L(false) })], { v: 'holds', vacuous: true })
  tn('recoverability 沒寫 when，成立', [d, ...set(true), ...set(false), rec(N('d'))], { v: 'holds', vacuous: false })
  tn('recoverability 沒寫 when，不成立', [d, ...set(true), rec(not(N('d')))], 'fails')
  tn('recoverability 寫了 when，回不去的時刻不用看', [d, ...set(true), claim({ kind: 'recoverability', when: not(N('d')), assert: not(N('d')) })], 'holds')
  // 主張說的是哪個主體：從它存在的時刻開始。沒有人建立它，前提就碰不到
  const own = noun('own', B, { initial: false, ...per('cs') }), fix = [op('fix', [], ok(['own'])), eff('fix', { own: L(true) })], mustFix = must('fix', { each: [{ lifecycleId: 'cs' }] })
  tn('沒寫 when，主體建立之後才開始', [cs, own, open(), ...fix, mustFix, ev0(N('own'))], { v: 'holds', vacuous: false }, S(2))
  tn('沒寫 when，主體建立之後一直沒做', [cs, own, open(), ...fix, ev0(N('own'))], 'fails')
  tn('沒寫 when，沒有人保證建立，還沒有主體不算反例', [cs, own, open(), ...fix, mustFix, ev0(N('own'))], 'holds')
  // 其他欄位沒有因此可以省略
  tn('invariant 不看 when', [d, claim({ kind: 'invariant', assert: not(N('d')) })], 'holds')
}

{
  // §1.2：用名詞指出來、沒有操作建立的主體，每一個合型別的值各有一個，一開始就全部都在。不拿「那一個也許不存在」當反例
  const acc = noun('acc', T), pa = perN('acc'), flag = noun('flag', B, { initial: false, ...sys }), seen = noun('seen', B, { initial: false, ...pa }), each = { each: ['acc'] }
  const go = (name, ...more) => [name, flag, seen, op('go', ['acc'], ok(['flag', 'seen']), no()), must('go', each), ...more]
  const isVip = cond('go', eq(N('acc'), L('vip'))), both = eff('go', { flag: L(true), seen: L(true) })
  for (const n of [1, 2, 3]) tn(`一定有 vip 這個主體（${n} 個）`, go(acc, isVip, both, soon(N('flag'))), n < 2 ? 'unfinished' : 'holds', S(n)) // 條件讀到 acc 的名字，是哪一個就有差別，放一個不夠（D585 (4)）
  tn('一定有 vip 這個主體，名詞是選填的', go(noun('acc', opt(T)), cond('go', all(o('isPresent', N('acc')), eq(N('acc'), L('vip')))), both, soon(N('flag'))), 'holds', { subjects: 2 })
  // 有操作建立的不適用：可以一直沒有人建立 vip
  const box = Lc('box', 'n', { n: {} }, pa), taken = { key: 'taken', kind: 'failure', changes: [] }, reg = op('reg', ['acc'], ok([], { creates: 'box', whenExists: 'taken' }), taken)
  tn('有操作建立的主體，vip 可以一直不存在', go(acc, isVip, both, box, reg, soon(N('flag'))), 'fails')
  tn('保證會建立的，vip 最後會有', go(noun('acc', E('vip', 'b')), isVip, both, box, reg, must('reg', each), soon(N('flag'))), 'holds', S(2))
  // 用不到相關的資料也一樣：開得起來的只有一種主體，隨時都有
  const off = [op('off', [], ok(['flag'])), eff('off', { flag: L(false) })], back = claim({ kind: 'recoverability', when: L(true), assert: N('flag') })
  tn('隨時有主體可以用，回得去', [acc, flag, seen, op('go', ['acc'], ok(['flag', 'seen'])), both, ...off, back], 'holds')
  // 每一個各做一次：沒放進來的也各做一次就好，一個一個輪流，flag 寫回同一個值，沒有改到別的資料，所以反例確定（§5.3）
  const once = (name, ...more) => go(name, cond('go', not(N('seen'))), eff('go', { flag: N('flag'), seen: L(true) }), ...more, soon(N('flag')))
  for (const n of [1, 2, 3]) tn(`每一個主體各做一次（${n} 個）`, once(acc), 'fails', S(n))
  tn('每一個主體各做一次，名詞是整數', once(noun('acc', int())), 'fails', S(2))
  tn('每一個主體各做一次，只有兩個', once(noun('acc', E('a', 'b'))), 'fails', S(2))
  tn('每一個主體各做一次，只有兩個、放一個', once(noun('acc', E('a', 'b'))), 'fails', S(1))
  tn('每一個主體各做一次，沒有保證', once(acc).filter(x => !x.data.anchors?.some(a => a.kind === 'mustRun')), 'fails', S(2))
  // 沒有參數指出來的，each 列 Lifecycle：一樣
  const freeOnce = name => [name, flag, seen, box, op('go', [], ok(['flag', 'seen']), no()), cond('go', not(N('seen'))), eff('go', { flag: N('flag'), seen: L(true) }), must('go', { each: [{ lifecycleId: 'box' }] }), soon(N('flag'))]
  tn('每一個主體各做一次，沒有參數', freeOnce(acc), 'fails', S(2))
  tn('每一個主體各做一次，沒有參數，只有兩個', freeOnce(noun('acc', E('a', 'b'))), 'fails', S(2))
  // 做了什麼都沒變的主體，和沒有碰過相同，不會把位置佔滿
  tn('別的主體試過、什麼都沒變，vip 還是在', go(acc, isVip, cond('go', not(N('stop'))), noun('stop', B, { initial: false, ...pa }), both, soon(N('flag'))), 'holds', S(2))
  // 和主張無關的資料每一圈都不同，不影響圈會不會重複
  const tick = noun('tick', int(0), { initial: '0', ...pa }), ring = [acc, flag, tick, op('go', ['acc'], ok(['tick'])), eff('go', { tick: plus1('tick') }), op('set', [], ok(['flag'])), eff('set', { flag: L(true) })]
  rn('重放：無關的主體資料一直變', [...ring, claim({ kind: 'eventually', when: L(true), assert: all(N('flag'), not(hap('set'))) })], { start: { nouns: { flag: false }, for: {} }, steps: [], loop: [{ kind: 'call', operation: 'go', params: { acc: 'x' }, choices: {}, outcome: 'ok' }] }, true)
  // 和主張無關、可是別的操作讀得到的，照樣要記：做過一次就不能再做
  const once2 = [acc, flag, seen, op('go', ['acc'], ok(['seen']), no()), cond('go', not(N('seen'))), eff('go', { seen: L(true) }), must('go', each), op('set', [], ok(['flag'])), eff('set', { flag: L(true) })]
  tn('無關的操作讀得到的資料照樣記', [...once2, claim({ kind: 'eventually', when: hap('go', 'ok'), assert: N('flag') })], 'fails', S(2)) // 主張說的是 go 碰到的那一個，別的主體做不做沒有關係
  tn('無關的操作的保證，沒放進來的不用看', [...once2, soon(N('flag'))], 'fails', S(2)) // 不相關的操作的保證不放（§6）
  // 重放也要當成還有別的主體，它們也做得下去才算；有限個時每一個都要看
  const did = v => ({ kind: 'call', operation: 'go', params: { acc: v }, choices: {}, outcome: 'ok' }), lap = (...ids) => ({ start: { nouns: { flag: false }, for: {} }, steps: ids.map(did), loop: [] })
  rn('重放：做過的那一個以外還有別的主體', once(acc), lap('x', 'y'), true)
  rn('重放：只有兩個，都做過了', once(noun('acc', E('a', 'b'))), lap('a', 'b'), true)
  rn('重放：只有兩個，還有一個沒做', once(noun('acc', E('a', 'b'))), lap('a'), true)
  rn('重放：vip 一直做得到', go(acc, isVip, both, soon(N('flag'))), lap(), false)
  // 不用名詞指出來的，要多少個就有多少個
  const own = noun('own', B, { initial: false, ...per('cs') }), forL = (...more) => [cs, flag, own, op('go', [], ok(['flag', 'own']), no()), cond('go', not(N('own'))), must('go', { each: [{ lifecycleId: 'cs' }] }), ...more, soon(N('flag'))]
  for (const n of [1, 2, 3]) tn(`Lifecycle 的主體各做一次（${n} 個）`, forL(eff('go', { flag: N('flag'), own: L(true) })), 'fails', S(n))
  tn('Lifecycle 的主體，有一個做了就好', forL(eff('go', { flag: L(true), own: L(true) })), 'holds', S(2))
  // 只和主張說的那一個有關時，別的主體做不做不影響
  const fixed = noun('fixed', B, { initial: false, ...pa }), stuck = noun('stuck', B, { initial: true, ...pa }), fix = (v, ...more) => [acc, fixed, { ...stuck, data: { ...stuck.data, initial: v } }, op('fix', ['acc'], ok(['fixed']), no()), eff('fix', { fixed: L(true) }), cond('fix', not(N('stuck'))), must('fix', each), soon(N('fixed'))]
  for (const n of [1, 2]) { tn(`只和自己有關，卡住了（${n} 個）`, fix(true), 'fails', S(n)); tn(`只和自己有關，沒有卡住（${n} 個）`, fix(false), 'holds', S(n)) }
  // 期限：不管還沒碰過的是哪一個，只要有一個到期，時間就被擋住
  const timed = (...more) => [acc, flag, seen, noun('now', I, { outside: 'increasing' }), noun('at', opt(I), { initial: null, ...sys }), op('start', [], ok(['at']), no()), cond('start', not(o('isPresent', N('at')))), eff('start', { at: N('now') }), op('go', ['acc'], ok(['flag', 'seen']), no()), both, isVip, must('go', { within: 'PT1H', ...each }), ...more, inv(any(N('flag'), not(o('isPresent', N('at'))), o('lte', N('now'), o('add', N('at'), D('PT1H')))))]
  tn('vip 到期擋得住時間', timed(), 'holds', { tickSeconds: 1800, subjects: 2 })
  tn('vip 不一定有人建立，擋不住時間', timed(box, reg), 'fails', { tickSeconds: 1800 })
  // 有一個主體選得到成功（vip），選到失敗的就不算做了（§3.2）
  const w = noun('w', B, { initial: false, ...sys }), lose = (...more) => [acc, flag, seen, w, op('go', ['acc'], ok(['flag', 'seen']), no({ changes: ['w', 'seen'] })), isVip, both, eff('go', { w: L(true), seen: L(true) }, 'no'), must('go'), ...more, soon(N('flag'))]
  tn('有一個主體選得到成功，別的失敗不算做了', lose(), 'holds', { subjects: 2 })
  tn('那一個不一定有人建立，別的失敗就算做了', lose(box, reg), 'fails')
  // 每次都換一個主體試：每一個各自保證成功，不等於總有一次成功；每一個都各自保證會試，才是
  const lost = { key: 'lost', kind: 'failure', source: 'environment', changes: [] }, pay = (...more) => [acc, flag, seen, op('go', ['acc'], ok(['flag', 'seen']), lost), both, must('go', { outcome: 'ok', ...each }), ...more, soon(N('flag'))]
  tn('每一個主體各自保證成功，也各自保證會試', pay(must('go', each)), 'holds')
  // 挑的值指出主體，這一個挑不到、別的挑得到：對這一個就是做不到
  const pick = (...more) => [acc, seen, op('go', [], ok(['seen'], { choices: [{ noun: 'acc' }] })), eff('go', { seen: L(true) }), must('go', { each: [{ lifecycleId: 'box' }] }), box, ...more, soon(N('seen'))]
  tn('挑的值指出主體，挑不到自己', pick(choice('go', eq(N('acc'), L('vip')))), 'fails')
  tn('挑的值指出主體，挑得到自己', pick(), 'holds')
}
{
  // §1.5：指出主體的參數、挑的值沒有值，這次呼叫就沒有那一種主體。最後的結果沒有用到它時照舊確定
  const acc = noun('acc', opt(T)), pa = perN('acc'), flag = noun('flag', B, { initial: true, ...sys }), d = noun('d', B, { initial: false, ...sys }), seen = noun('seen', B, { initial: false, ...pa }), fine = inv(N('flag')), given = o('isPresent', N('acc'))
  const box = Lc('account', 'active', { active: { close: 'closed' }, closed: { reopen: 'active' } }, pa), none = { key: 'none', kind: 'failure', changes: ['d'] }, act = eff('go', { flag: L(true), seen: L(true) })
  const go = (...more) => [acc, flag, d, seen, op('go', ['acc'], none, no(), ok(['flag', 'seen'])), act, eff('go', { d: L(true) }, 'none'), ...more], need = cond('go', given, 'none')
  tn('先檢查有沒有給，之後都知道', go(need, fine), 'holds', { subjects: 2 })
  tn('沒有檢查有沒有給', go(fine), 'unfinished')
  tn('沒有給時回一個失敗，是確定的', go(need, reachC(N('d'))), { v: 'holds', len: 1 })
  // 讀到它的資料是不知道：前面的失敗已經決定了，後面的不用看；反過來就不確定
  const later = cond('go', not(N('seen')), 'no'), order = x => x.map(y => y.data.key !== 'go' ? y : { ...y, data: { ...y.data, outcomes: [y.data.outcomes[1], y.data.outcomes[0], y.data.outcomes[2]] } })
  tn('前面的失敗已經決定了，後面的條件讀到它', go(need, later, reachC(N('d'))), { v: 'holds', len: 1 })
  tn('前面的條件讀到它，後面的失敗不確定', order(go(need, later, reachC(N('d')))), 'unfinished')
  tn('前面的條件讀到它，兩種結果都不影響主張', order(go(need, later, fine)), 'holds', S(2))
  tn('條件讀到它之前已經決定了', go(cond('go', any(not(given), N('seen'), not(N('seen'))), 'none'), cond('go', given, 'no'), inv(not(N('d')))), 'holds', S(2))
  tn('條件先讀到它', go(cond('go', any(N('seen'), not(N('seen')), not(given)), 'none'), cond('go', given, 'no'), inv(not(N('d')))), 'unfinished', S(2))
  // 狀態也是資料：就算每一種狀態都換成同一個結果，仍然不知道
  const shut = (event, ...more) => [acc, flag, d, box, op('go', ['acc'], { key: 'none', kind: 'failure', changes: ['d'] }, ok([], { events: [{ lifecycleId: 'account', event, whenUnavailable: 'none' }] })), eff('go', { d: L(true) }, 'none'), op('re', ['acc'], no(), ok([], { events: [{ lifecycleId: 'account', event: 'reopen', whenUnavailable: 'no' }] })), ...more]
  tn('觸發它的事件', shut('close', cond('go', not(given), 'none'), cond('re', given), reachC(N('d'))), { v: 'holds', len: 1 })
  tn('觸發它的事件，沒有先檢查', shut('close', cond('re', given), fine), 'unfinished')
  // 給了就回 no，所以 none 只可能是沒有給的那一次
  const blindEv = event => [acc, d, box, op('go', ['acc'], no(), { key: 'none', kind: 'failure', changes: ['d'] }, ok([], { events: [{ lifecycleId: 'account', event, whenUnavailable: 'none' }] })), eff('go', { d: L(true) }, 'none'), cond('go', not(given)), op('re', ['acc'], no(), ok([], { events: ['close', 'reopen'].map(event => ({ lifecycleId: 'account', event, whenUnavailable: 'no' })) })), cond('re', given), reachC(N('d'))]
  tn('沒有給時，事件在一開始的狀態不可用，也不確定', blindEv('reopen'), 'unfinished', S(2))
  tn('沒有給時，事件在每一種狀態都不可用，也不確定', blindEv('burn'), 'unfinished', S(2))
  // effect 讀到它：不知道；用不到它的資料就是確定的
  const copy = v => [acc, d, seen, op('go', ['acc'], ok(['d'])), eff('go', { d: v }), op('mark', ['acc'], no(), ok(['seen'])), cond('mark', given), eff('mark', { seen: L(true) })]
  tn('effect 讀到它的資料', [...copy(N('seen')), inv(any(N('d'), not(N('d'))))], 'unfinished', S(2))
  tn('effect 讀到它的資料，先看有沒有給', [...copy(If(given, N('seen'), L(false))), inv(any(N('d'), not(N('d'))))], 'holds', S(2))
  // 建立它：沒有給就不知道建立的是誰；先檢查就沒事。還沒有任何主體時，沒有給的那一次照樣可以呼叫
  const mk = (...more) => [acc, flag, d, box, op('go', ['acc'], none, { key: 'taken', kind: 'failure', changes: [] }, ok(['flag'], { creates: 'account', whenExists: 'taken' })), eff('go', { flag: L(true) }), eff('go', { d: L(true) }, 'none'), ...more]
  tn('建立它，沒有檢查有沒有給', mk(fine), 'unfinished')
  tn('建立它，先檢查有沒有給', mk(need, fine), 'holds', S(2))
  const still = b => b.map(x => x === box ? Lc('account', 'active', { active: {} }, pa) : x), isNew = [cond('go', st('account', 'active'), 'none'), inv(not(N('d')))]
  tn('建立它，讀到新主體的狀態也是不知道', still(mk(...isNew)), 'unfinished', S(2))
  tn('建立它，一定有給，讀到的就是新主體的狀態', still(mk(...isNew)).map(x => x === acc ? noun('acc', T) : x), 'holds', S(2))
  // 建立的操作沒有給時，條件讀到的不是新主體的初始狀態
  const blindMk = [acc, d, box, op('go', ['acc'], no(), { key: 'none', kind: 'failure', changes: ['d'] }, { key: 'taken', kind: 'failure', changes: [] }, ok([], { creates: 'account', whenExists: 'taken' })), eff('go', { d: L(true) }, 'none'), cond('go', not(given)), cond('go', not(st('account', 'active')), 'none'), reachC(N('d'))]
  tn('建立它，沒有給時讀到狀態的條件不確定', blindMk, 'unfinished', S(2))
  rn('重放：建立它，沒有給時讀到狀態的條件不確定', blindMk, { start: { nouns: { d: false }, for: {} }, steps: [{ kind: 'call', operation: 'go', params: { acc: null }, choices: {}, outcome: 'none' }] }, false)
  rn('重放：建立它，沒有給時不是「已經有了」', mk(reachC(N('flag'))), { start: { nouns: { flag: true, d: false }, for: {} }, steps: [{ kind: 'call', operation: 'go', params: { acc: null }, choices: {}, outcome: 'taken' }] }, false)
  rn('重放：沒有給、沒有檢查，結果用到它', go(reachC(N('flag'))), { start: { nouns: { flag: true, d: false }, for: {} }, steps: [{ kind: 'call', operation: 'go', params: { acc: null }, choices: {}, outcome: 'ok' }] }, false)
  tn('還沒有主體，沒有給的那一次照樣可以呼叫', [acc, d, seen, box, op('go', ['acc'], none, ok(['seen'])), eff('go', { seen: L(true) }), eff('go', { d: L(true) }, 'none'), need, op('mk', ['acc'], no(), ok([], { creates: 'account', whenExists: 'no' })), cond('mk', L(false)), reachC(N('d'))], { v: 'holds', len: 1 })
  // 挑的值沒有值，也一樣
  const pick = (changes, ...more) => [acc, flag, seen, op('go', [], ok(changes, { choices: [{ noun: 'acc' }] }), { key: 'alt', kind: 'failure', source: 'environment', changes: ['seen'], choices: [{ noun: 'acc' }] }), eff('go', { flag: L(true), ...(changes.includes('seen') ? { seen: L(true) } : {}) }), eff('go', { seen: L(true) }, 'alt'), choice('go', given, 'alt'), ...more, fine]
  tn('挑的值沒有值，結果沒有用到它', pick(['flag']), 'holds', { subjects: 2 })
  tn('挑的值沒有值，結果用到它', pick(['flag', 'seen']), 'unfinished')
  tn('挑的值限制一定要有', pick(['flag', 'seen'], choice('go', given)), 'holds', { subjects: 2 })
  // 選到的結果不挑這個值：碰到的是其中一個主體，不是沒有主體
  tn('選到的結果不挑，碰到的還是其中一個', [acc, flag, seen, op('go', [], no({ changes: ['seen', 'flag'] }), ok([], { choices: [{ noun: 'acc' }] })), cond('go', L(false)), eff('go', { seen: L(true), flag: L(true) }, 'no'), fine], 'holds')
  // 沒有給是哪一個的那一次，happens 對每一個都不知道（D570 (6)）；for 不問「沒有」那一組
  const only = [acc, d, seen, op('go', ['acc'], no(), ok(['d']), { key: 'use', kind: 'failure', changes: ['seen'] }), cond('go', not(given)), eff('go', { d: L(true) }), eff('go', { seen: L(true) }, 'use')]
  const never = x => claim({ kind: 'absence', after: L(true), never: hap('go', 'ok'), ...x })
  tn('沒有給的那一次，不知道對誰做的', [...only, never({})], 'unfinished')
  tn('沒有給的那一次，不知道對誰做的，寫了 for', [...only, never({ for: ['acc'] })], 'unfinished')
  tn('有給的那一次，算對那個主體做的', [...only.map(x => x.data.anchors?.[0].kind === 'condition' ? cond('go', given) : x), never({ for: ['acc'] })], 'fails')
  // 保證：沒有主體的那一次不算任何一個主體的事
  const bx = { each: [{ lifecycleId: 'account' }] }, each = x => [acc, d, seen, box, op('go', ['acc'], no(), ok(['seen'])), eff('go', { seen: L(true) }), cond('go', given), must('go', x), soon(N('seen'))]
  tn('保證列了主體，沒有給的那一次不算', each(bx), 'holds')
  // none 只有沒有給時才會發生：列主體時不是任何一個主體的事；列參數時「沒有」是參數的一個值，自己是一件事（§3.1）
  const lone = x => [acc, d, seen, box, op('go', ['acc'], none, ok(['seen'])), eff('go', { d: L(true) }, 'none'), eff('go', { seen: L(true) }), need, must('go', x), soon(N('d'))]
  const two = b => b.map(x => x === acc ? noun('acc', { ...E('a', 'b'), optional: true }) : x)
  tn('保證列了主體，只有沒有給時才會做的，沒有人保證', two(lone(bx)), 'fails')
  tn('保證列了主體，只有沒有給時才會做的，主體有無限多個', lone(bx), 'fails') // 每一個都做得下去，一個一個輪流，d 一直是 false（§5.3）
  tn('保證列了參數，沒有給也是一件事', lone({ each: ['acc'] }), 'holds', { subjects: 2 })
}

// ═══ §1.1「fresh 要和哪些值不同」、§6 第 8 點 ═══
{
  const V = v => ({ literal: { type: 'enum', value: v } }), AB = E('A', 'B'), pre = n => o('isPresent', N(n))
  const fr = (...ns) => ({ choices: ns.map(n => ({ noun: n, fresh: true })) }), nul = { initial: null }
  const reach = assert => claim({ kind: 'reachability', assert }), never = L(false)

  // 桌號和樓層都是 1 到 9，沒有值流過去：兩組。主張拿來比也不連 → 挑桌 v、挑樓層 v，兩步就是反例
  const nine = int(1, 9), differ = inv(any(not(pre('desk')), not(pre('floor')), o('neq', N('desk'), N('floor'))))
  const place = [noun('desk', opt(nine), nul), noun('floor', opt(nine), nul), op('seat', [], ok(['desk'], fr('desk'))), eff('seat', { desk: N('desk') }), op('lift', [], ok(['floor'], fr('floor'))), eff('lift', { floor: N('floor') })]
  t('fresh 分組 桌號和樓層問永遠不同', [...place, differ], { v: 'fails', len: 2 }, { maxStates: 1500 })
  // 樓層存進桌號之後是同一組：後挑的那一個一定避開資料裡的另一個。把 9 個值挑完會不知道，所以各只挑一次
  const once = [cond('seat', not(pre('desk'))), cond('lift', not(pre('floor')))], fail = b => b.map(x => ['seat', 'lift'].includes(x.data.key) ? { ...x, data: { ...x.data, outcomes: [...x.data.outcomes, no()] } } : x)
  t('fresh 分組 桌號和樓層同一組', [...fail(place), ...once, op('move', ['floor'], ok(['desk']), no()), eff('move', { desk: N('floor') }), cond('move', never), differ], 'holds', { maxStates: 1500 })

  // 下面每一題都是：setA(p) 把 a 改成 p；pick 只做一次，用 fresh 挑 x。問「剛挑到的 x 和 a 現在的值相同」走不走得到。
  // a 和 x 不同組：setA(A)、pick 挑 A，兩步走得到。同一組：x 一定避開 a，全部試完也走不到，沒有限定 → 確定不成立。
  // 連起來靠一個永遠做不到的操作：看的是整份規格的寫法，做不做得到、和主張有沒有關係都算。
  const base = (T2 = AB) => [noun('p', T2), noun('x', T2), noun('a', opt(T2), nul), noun('done', B, { initial: false }), op('setA', ['p'], ok(['a'])), eff('setA', { a: N('p') }), op('pick', [], ok(['done'], fr('x')), no()), cond('pick', not(N('done'))), eff('pick', { done: L(true) })]
  const hit = reach(all(pre('a'), hap('pick', 'ok', { x: N('a') })))
  const dead = (key, params, set, ...more) => [op(key, params, ok(Object.keys(set)), no()), cond(key, never), eff(key, set), ...more]
  const rows = noun('rows', list('id', { id: AB, k: AB }), { initial: [] }), rows2 = noun('rows2', list('id', { id: AB, k: AB }), { initial: [] }), formula = rule({ expression: { formulas: { fx: { expression: N('x') } } } })
  const joins = {
    '直接存': dead('j', ['x'], { a: N('x') }),
    '公式': [formula, ...dead('j', ['x'], { a: { formula: 'fx' } })],
    'definedBy': [formula, noun('dx', AB, { definedBy: { formula: 'fx' } }), ...dead('j', ['x'], { a: N('dx') })],
    'if 的 then': dead('j', ['x'], { a: If(eq(N('x'), V('A')), N('x'), V('B')) }),
    'if 的 else，前提一直成立': dead('j', ['x'], { a: If(L(true), V('B'), N('x')) }),
    '清單的欄位再經過 ref': [rows, noun('w', { type: 'ref', list: 'rows' }), ...dead('j1', ['x'], { rows: add({ id: N('x'), k: V('A') }) }), ...dead('j2', ['w'], { a: N('w') })],
    '改清單的欄位': [rows, ...dead('j1', ['x'], { rows: change({ id: N('x') }) }), ...dead('j2', ['p'], { rows: add({ id: N('p'), k: V('A') }) })],
    '同一份清單的兩個欄位': [rows, ...dead('j1', ['x'], { rows: add({ id: N('x'), k: V('A') }) }), ...dead('j2', ['p'], { rows: add({ id: V('A'), k: N('p') }) }), ...dead('j3', [], { rows: change({ k: F('id') }) })],
    '新增的一筆寫在 if 裡': [rows, ...dead('j1', ['x', 'p'], { rows: { edit: { add: [If(L(true), { record: { id: V('A'), k: N('p') } }, { record: { id: V('B'), k: N('x') } })] } } })],
    '整份清單存進另一份': [rows, rows2, ...dead('j1', ['x'], { rows: add({ id: N('x'), k: V('A') }) }), ...dead('j2', ['p'], { rows2: add({ id: N('p'), k: V('A') }) }), ...dead('j3', [], { rows2: N('rows') })],
    '兩個 ref 指到同一份清單': [rows, noun('w', { type: 'ref', list: 'rows' }), noun('u', { type: 'ref', list: 'rows' }), noun('m', opt(AB), nul), ...dead('j1', ['w'], { a: N('w') }), ...dead('j2', ['u'], { m: N('u') }), ...dead('j3', ['x'], { m: N('x') })],
  }
  for (const [w, j] of Object.entries(joins)) t(`fresh 同一組 ${w}`, [...base(), ...j, hit], 'fails')
  const apart = {
    '沒有關係': [],
    '條件比 eq': [...dead('j', ['x'], {}), cond('j', eq(N('x'), N('a')))],
    '條件比 neq': [...dead('j', ['x'], {}), cond('j', o('neq', N('x'), N('a')))],
    'if 的前提比過，沒有存': dead('j', ['x'], { a: If(eq(N('x'), N('a')), N('a'), N('a')) }),
    '決策表的格子': [rule({ anchors: [{ operationId: 'j', kind: 'condition' }], decisionTable: { key: 'tb', inputs: ['x', 'a'], rules: [{ when: { x: 'A', a: 'A' }, then: { result: 'ok' } }, { when: {}, then: { result: 'no' } }] } }), op('j', ['x'], ok(), no())],
    '主張比過': [rule({ expression: { claims: { other: { kind: 'invariant', assert: o('neq', N('a'), N('a')) } } } })],
    '整份清單存，欄位名稱不同': [rows, rows2, ...dead('j1', ['x'], { rows: add({ id: N('x'), k: V('A') }) }), ...dead('j2', ['p'], { rows2: add({ id: V('A'), k: N('p') }) }), ...dead('j3', [], { rows2: N('rows') })],
    '只有型別寫成和它相同': [noun('b', { noun: 'x' }), ...dead('j', ['b'], { a: N('b') })],
  }
  for (const [w, j] of Object.entries(apart)) t(`fresh 不同組 ${w}`, [...base(), ...j, hit], { v: 'holds', len: 2 })
  // 主張放在最後一條規則，truth 找的是 c；算出來的值不是原封不動
  const n12 = int(1, 2)
  t('fresh 不同組 算出來的', [...base(n12), ...dead('j', ['x'], { a: If(o('lt', N('x'), L(2)), o('add', N('x'), L(1)), L(1)) }), hit], { v: 'holds', len: 2 })
  t('fresh 同一組 整數', [...base(n12), ...joins['直接存'], hit], 'fails')

  // 參數：同一組才擋。p 存進 a、x 沒有 → p 是 A 時照樣挑得到 A；x 也存進 a → 擋住
  // a 佔一個、p 佔一個，所以同一組時要有三個值才一定還有得挑；只有兩個值時，先 setA(B) 再 pick(A) 就挑不到，不知道會變成什麼
  const both3 = T2 => [noun('p', T2), noun('x', T2), noun('a', opt(T2), nul), noun('done', B, { initial: false }), op('setA', ['p'], ok(['a'])), eff('setA', { a: N('p') }), op('pick', ['p'], ok(['done'], fr('x')), no()), cond('pick', not(N('done'))), eff('pick', { done: L(true) })], both = both3(AB), abc = both3(E('A', 'B', 'C')), sameP = reach(hap('pick', 'ok', { x: V('A'), p: V('A') }))
  t('fresh 參數不同組，不擋', [...both, sameP], { v: 'holds', len: 1 })
  t('fresh 參數同一組，擋住', [...abc, ...joins['直接存'], sameP], 'fails')
  t('fresh 參數同一組，擋到一個都不剩', [...both, ...joins['直接存'], sameP], 'unfinished')
  t('fresh 參數同一組，別的值照樣挑得到', [...both, ...joins['直接存'], reach(hap('pick', 'ok', { x: V('A'), p: V('B') }))], { v: 'holds', len: 1 })

  // 用完：兩個值挑兩次都有，第三次挑不到，不知道會變成什麼
  const cnt = noun('n', int(0), { initial: '0' }), le = v => inv(o('lte', N('n'), L(v))), desk = noun('desk', AB)
  const open = (most, ...more) => [desk, cnt, op('open', [], ok(['n'], fr('desk')), no()), cond('open', o('lt', N('n'), L(most))), eff('open', { n: plus1('n') }), ...more]
  t('fresh enum 挑兩次還有', [...open(2), le(2)], 'holds')
  t('fresh enum 挑得到第二次', [...open(2), le(1)], { v: 'fails', len: 2 })
  t('fresh enum 用完', [...open(3), le(3)], 'unfinished')
  t('fresh 整數用完', [...open(3), le(3)].map(b => b === desk ? noun('desk', int(4, 5)) : b), 'unfinished')
  t('fresh 只寫下限的不會用完', [...open(3), le(3)].map(b => b === desk ? noun('desk', int(4)) : b), 'holds', { wide: [4, 12] })
  // 挑過又刪掉的不能再挑：清單空了才開，開三次一定要第三個值
  const tables = noun('tables', list('id', { id: AB }), { initial: [] }), clear = [op('clear', [], ok(['tables'])), eff('clear', { tables: remove() })]
  const seats = most => [desk, cnt, tables, op('open', [], ok(['n', 'tables'], fr('desk')), no()), cond('open', all(o('lt', N('n'), L(most)), eq(count('tables'), L(0)))), eff('open', { n: plus1('n'), tables: add({ id: N('desk') }) }), ...clear]
  t('fresh 刪掉的不能再挑，挑兩次', [...seats(2), le(2)], 'holds')
  t('fresh 刪掉的不能再挑，第三次沒有了', [...seats(3), le(3)], 'unfinished')
  // 不是 fresh 給的，刪掉之後不算用過；規格裡寫出來的 A 挑得到
  const gone = noun('gone', B, { initial: false }), put = [op('put', [], ok(['tables']), no()), cond('put', eq(count('tables'), L(0))), eff('put', { tables: add({ id: V('A') }) })], clear2 = [op('clear', [], ok(['tables', 'gone'])), eff('clear', { tables: remove(), gone: any(N('gone'), some('tables')) })]
  const one = [desk, tables, gone, cnt, ...put, ...clear2, op('open', [], ok(['n', 'tables'], fr('desk')), no()), cond('open', eq(N('n'), L(0))), eff('open', { n: L(1), tables: add({ id: N('desk') }) })]
  t('fresh 不是挑來的，刪掉之後可以挑', [...one, reach(all(N('gone'), hap('open', 'ok', { desk: V('A') })))], { v: 'holds', len: 3 })
  t('fresh 還在清單裡的不能挑', [...one, inv(not(all(eq(count('tables'), L(2)), not(has('tables', 'id', V('B'))))))], 'holds', { size: 3 })
  // 起始值還留著就算用過：一開始 a 是 A，第一次只能挑 B；a 變成 B 之後，A 不在資料裡，第二次挑得到
  const cur = [noun('x', E('A', 'B', 'C')), noun('a', E('A', 'B', 'C'), { initial: 'A' }), op('pick', [], ok(['a'], fr('x'))), eff('pick', { a: N('x') })]
  t('fresh 起始值還留著的不能挑', [...cur, reach(hap('pick', 'ok', { x: V('A') }))], { v: 'holds', len: 2 })

  // 同一個結果挑兩個
  const two = (cs, T2 = AB, ...more) => [noun('x', T2), noun('y', T2), noun('a', opt(T2), nul), noun('b', opt(T2), nul), op('two', [], ok(['a', 'b'], { choices: cs }), no()), cond('two', not(pre('a'))), eff('two', { a: N('x'), b: N('y') }), ...more, inv(any(not(pre('a')), o('neq', N('a'), N('b'))))]
  const fx = { noun: 'x', fresh: true }, fy = { noun: 'y', fresh: true }, link = dead('j', ['y'], { a: N('y') })
  t('fresh 同一個結果挑兩個，不同組', two([fx, fy]), { v: 'fails', len: 1 })
  t('fresh 同一個結果挑兩個，同一組', two([fx, fy], AB, ...link), 'holds')
  t('fresh 同一個結果挑兩個，只有一個值', two([fx, fy], E('A'), ...link), 'unfinished')
  t('fresh 和後面不是 fresh 的也不同', two([fx, { noun: 'y' }], AB, ...link), 'holds')
  t('fresh 和前面不是 fresh 的也不同', two([{ noun: 'y' }, fx], AB, ...link), 'holds')

  // 兩個操作挑同一組，其中一個和主張無關（§6 第 8 點的例子）：open 只做一次，桌子被 reserve 挑完時就不知道
  const reserve = (n = 'desk', x = { fresh: true }) => op('reserve', [], ok([], { choices: [{ noun: n, ...x }] })), room = noun('room', AB), k = noun('k', opt(AB), nul)
  // 不相關的操作自己把值挑完，整份看時也會不知道，照 §6 要篩掉再看：這幾題只放相關的
  const cut = (name, b, want) => { b = old(b); const sh = new internals.Shape(b), c = sh.cone(sh.claims.get('c')); return tn(name, b, want, { only: { operations: [...c.ops], nouns: [...c.nouns] } }) }
  cut('fresh 只有 open 自己挑', [...open(1), le(1)], 'holds')
  cut('fresh 無關的操作也挑同一個名詞', [...open(1), reserve(), le(1)], 'unfinished')
  cut('fresh 無關的操作挑不同組的', [...open(1), room, reserve('room'), le(1)], 'holds')
  t('fresh 無關的操作挑不同組的，整份一起看', [...open(1), room, reserve('room'), le(1)], 'unfinished')
  cut('fresh 無關的操作挑同一組的別的名詞', [...open(1), room, k, reserve('room'), ...dead('j1', ['room'], { k: N('room') }), ...dead('j2', ['desk'], { k: N('desk') }), le(1)], 'unfinished')
  cut('fresh 無關的操作挑了但不是 fresh', [...open(1), reserve('desk', {}), le(1)], 'holds')
  // 哪些操作相關，直接看
  const ops = (name, batch, want) => { if (!sk(name)) { const b = old(batch), sh = new internals.Shape(b), got = [...sh.cone(sh.claims.get('c')).ops].sort(); check(name, JSON.stringify(got) === JSON.stringify([...want].sort()), got) } }
  ops('相關 同一組的 fresh', [...open(1), reserve(), le(1)], ['open', 'reserve'])
  ops('相關 不是 fresh 的、只當參數的不算', [...open(1), reserve('desk', {}), op('look', ['desk'], ok()), le(1)], ['open'])
  ops('相關 有欄位在那一組的清單，刪掉一筆的也算', [...open(1), tables, ...clear, ...dead('fill', ['desk'], { tables: add({ id: N('desk') }) }), le(1)], ['open', 'clear', 'fill'])
  ops('相關 用不完的不看', [...open(1), reserve(), le(1)].map(b => b === desk ? noun('desk', T) : b), ['open'])
  ops('相關 加進來的操作挑別的 fresh，再往下推', [...open(1), room, op('reserve', [], ok([], fr('desk', 'room'))), op('clean', [], ok([], fr('room'))), le(1)], ['open', 'reserve', 'clean'])
  ops('相關 建立用那一組的名詞指出來的主體', [...open(1), Lc('table', 'new', { new: {} }, perN('desk')), op('build', ['desk'], ok([], { creates: 'table', whenExists: 'no' }), no()), le(1)], ['open', 'build'])
  ops('相關 失敗結果挑的也算', [...open(1), op('reserve', [], ok(), no(fr('desk'))), le(1)], ['open', 'reserve'])

  // 主體：建立過的名字算用過；沒有操作建立的不算
  const table = Lc('table', 'new', { new: {} }, perN('desk')), three = E('A', 'B', 'C'), again = claim({ kind: 'absence', for: ['desk'], after: st('table', 'new'), never: hap('open', 'ok', { desk: N('desk') }) })
  const d3 = noun('desk', three), openOnce = [d3, noun('n', int(0), { initial: '0', ...sys }), op('open', [], ok(['n'], fr('desk')), no()), cond('open', eq(N('n'), L(0))), eff('open', { n: L(1) })], built = noun('built', B, { initial: false, ...sys })
  tn('fresh 建立過的主體的名字算用過', [...openOnce, table, built, op('build', ['desk'], ok(['built'], { creates: 'table', whenExists: 'no' }), no()), cond('build', not(N('built'))), eff('build', { built: L(true) }), again], 'holds', S(3))
  tn('fresh 沒有操作建立的主體的名字不算', [...openOnce, table, again], { v: 'fails', len: 1 })
  // 每一個主體的都算：兩個人各坐一張（呼叫的人給的），兩張桌子就沒有了；三張還有
  const acct = noun('acct', E('a', 'b')), at = T2 => noun('at', opt(T2), { initial: null, ...perN('acct') }), sit = T2 => [acct, noun('desk', T2), at(T2), noun('n', int(0), { initial: '0', ...sys }), op('sit', ['acct', 'desk'], ok(['at'])), eff('sit', { at: N('desk') }), op('open', [], ok(['n'], fr('desk')), no()), cond('open', eq(N('n'), L(0))), eff('open', { n: L(1) }), le(1)]
  tn('fresh 每一個主體存著的都算', sit(AB), 'unfinished', S(2))
  tn('fresh 每一個主體存著的都算，還有剩', sit(three), 'holds', S(2))
  // 每個人自己挑一張：主張只說一個人，可是桌子大家共用，只放一個人看不出會不會用完
  const own = T2 => [acct, noun('desk', T2), at(T2), op('take', ['acct'], ok(['at'], fr('desk')), no()), cond('take', not(pre('at'))), eff('take', { at: N('desk') }), inv(any(pre('at'), not(pre('at'))))]
  tn('fresh 每個人挑一張，夠用', own(AB), 'holds', S(2))
  tn('fresh 每個人挑一張，不夠', own(E('A')), 'unfinished', S(2))
  tn('fresh 每個人挑一張，只放一個人不能說成立', own(E('A')), 'unfinished', S(1))
  // 沒放進來的主體也在起始值上：人有無限多個，一開始都坐 A，A 永遠有人用
  const full = who => [noun('acct', who), noun('desk', AB), noun('at', AB, { initial: 'A', ...perN('acct') }), op('sit', ['acct', 'desk'], ok(['at'])), eff('sit', { at: N('desk') }), op('open', [], ok([], fr('desk'))), reach(hap('open', 'ok', { desk: V('A') }))]
  tn('fresh 沒放進來的主體的起始值也算', full(T), 'unfinished', S(2))
  tn('fresh 每一個主體都換掉之後就不算', full(E('a', 'b')), { v: 'holds', len: 3 }, S(2))

  // 不知道的值：可能就是要挑的那一個。兩個值、一個不知道，一定還有一個可以挑；只有一個值時可能挑不到
  const blur = (T2, ...more) => [noun('desk', T2), noun('a', opt(T2), nul), cnt, op('blur', [], ok(['a'])), op('open', [], ok(['n'], fr('desk')), no()), cond('open', eq(N('n'), L(0))), eff('open', { n: L(1) }), ...more, le(1)], tie = dead('j', ['desk'], { a: N('desk') })
  t('fresh 有不知道的值，還有別的可以挑', blur(AB, ...tie), 'holds')
  t('fresh 有不知道的值，可能挑不到', blur(E('A'), ...tie), 'unfinished')
  t('fresh 不知道的值在別組，沒有影響', blur(E('A')), 'holds')

  // 用不完的照舊：不管是哪一個名詞，和這次的參數都不同
  const mix = (q, x) => [noun('q', q), noun('x', x), noun('a', opt(x), nul), noun('b', opt(q), nul), op('go', ['q'], ok(['a', 'b'], fr('x')), no()), cond('go', not(pre('a'))), eff('go', { a: N('x'), b: N('q') }), inv(any(not(pre('a')), o('lt', N('a'), N('b')), o('gt', N('a'), N('b'))))]
  t('fresh 用不完的整數，和別的名詞的參數也不同', mix(int(), int(1)), 'holds')
  t('fresh 用得完的整數，和不同組的參數可以相同', mix(nine, nine), { v: 'fails', len: 1 }, { maxStates: 500 })
  const upTo = x => [noun('x', x), noun('a', opt(x), nul), op('go', [], ok(['a'], fr('x')), no()), cond('go', not(pre('a'))), choice('go', o('lte', N('x'), L(3))), eff('go', { a: N('x') }), reach(o('gte', N('a'), L(3)))].map(b => b.data.key === 'a' ? noun('a', x, { initial: '1' }) : b).filter(b => b.data.anchors?.[0].kind !== 'condition')
  t('fresh 用得完的挑得到規格裡寫的 3', upTo(nine), 'holds', { maxStates: 1000 })
  t('fresh 用不完的整數也挑得到規格裡寫的 3', upTo(int(1)), 'holds')

  // ── 七處定案的規則（2026-12-27）──
  // 用不用得完：boolean 算用得完；ref 看它指的識別欄位
  const bool3 = most => [...open(most), le(most)].map(b => b === desk ? noun('desk', B) : b)
  t('fresh boolean 挑兩次還有', bool3(2), 'holds')
  t('fresh boolean 第三次沒有了', bool3(3), 'unfinished')
  const flagP = [noun('p', B), noun('x', B), noun('a', opt(B), nul), noun('done', B, { initial: false }), op('setA', ['p'], ok(['a'])), eff('setA', { a: N('p') }), op('pick', [], ok(['done'], fr('x')), no()), cond('pick', not(N('done'))), eff('pick', { done: L(true) })]
  t('fresh boolean 不同組', [...flagP, hit], { v: 'holds', len: 2 })
  t('fresh boolean 同一組', [...flagP, ...joins['直接存'], hit], 'fails')
  t('fresh boolean 同一組，經過 Predicate', [...flagP, rule({ expression: { predicates: { px: { predicate: N('x') } } } }), ...dead('j', ['x'], { a: { predicate: 'px' } }), hit], 'fails')
  t('fresh boolean 不同組，比出來的不是原封不動', [...flagP, ...dead('j', ['x'], { a: eq(N('x'), L(true)) }), hit], { v: 'holds', len: 2 })
  const byRef = (idT, most) => [noun('tables', list('id', { id: idT }), { initial: [] }), noun('r', { type: 'ref', list: 'tables' }), cnt, op('open', [], ok(['n', 'tables'], fr('r')), no()), cond('open', all(o('lt', N('n'), L(most)), eq(count('tables'), L(0)))), eff('open', { n: plus1('n'), tables: add({ id: N('r') }) }), ...clear, le(most)]
  t('fresh ref 指到 enum，挑兩次還有', byRef(AB, 2), 'holds')
  t('fresh ref 指到 enum，第三次沒有了', byRef(AB, 3), 'unfinished')
  t('fresh ref 指到 boolean，第三次沒有了', byRef(B, 3), 'unfinished')
  t('fresh ref 指到有上下限的整數，第三次沒有了', byRef(n12, 3), 'unfinished')
  t('fresh ref 指到 text，不會用完', byRef(T, 3), 'holds')
  // 用得完的不避開規格裡寫出來的值：r 和 "A" 比過，A 照樣挑得到；指到 text 的就挑不到
  const lit = (q, v) => [...byRef(q, 2).slice(0, -1), op('j', ['r'], ok(), no()), cond('j', eq(N('r'), v)), reach({ op: 'exists', list: 'tables', as: 'r', holds: eq({ field: 'id', of: 'r' }, v) })]
  t('fresh ref 指到 enum，和比過的一樣也挑得到', lit(AB, { literal: { type: 'enum', value: 'A' } }), { v: 'holds', len: 1 })
  t('fresh ref 指到 text，和比過的一樣就挑不到', lit(T, L('A')), 'fails')

  // 用不完的整數不避開規格裡寫死的，不管怎麼用到它；起始值還在資料裡時照「現在資料裡的」算。a + 1 = 2 就是 a 是 1
  const pick1 = (...more) => [noun('x', int(1)), noun('a', opt(int(1)), nul), noun('n', int(0), { initial: '0' }), noun('m', int(0), { initial: '0' }), op('go', [], ok(['a', 'n'], fr('x')), no()), cond('go', not(pre('a'))), eff('go', { a: N('x'), n: plus1('n') }), ...more, reach(all(pre('a'), eq(o('add', N('a'), L(1)), L(2))))]
  t('fresh 用不完的，只拿來計算的 1 挑得到', pick1(), { v: 'holds', len: 1 })
  t('fresh 用不完的，存進別的名詞的 1 挑得到', pick1(...dead('j', [], { m: L(1) })), { v: 'holds', len: 1 })
  t('fresh 用不完的，存進同一組的 1 挑得到', pick1(...dead('j', [], { a: L(1) })), { v: 'holds', len: 1 })
  t('fresh 用不完的，和同一組比過的 1 挑得到', pick1(op('j', ['x'], ok(), no()), cond('j', eq(N('x'), L(1)))), { v: 'holds', len: 1 })
  t('fresh 用不完的，with 傳進同一組的 1 挑得到', pick1(rule({ expression: { claims: { other: { kind: 'invariant', assert: not(hap('go', 'ok', { x: L(1) })) } } } })), { v: 'holds', len: 1 })
  t('fresh 用不完的，同一組的起始值挑不到', pick1(noun('s', int(1), { initial: '1' }), op('j', ['x'], ok(), no()), cond('j', eq(N('x'), N('s')))), 'unfinished')

  // 寫死的整數挑得到，可是其他要避開的照樣避開。只比相等的照名字處理（named），另外比過大小的照數字處理
  const oid = noun('orderId', int(1)), abs = (after, never) => claim({ kind: 'absence', after, never }), one1 = { orderId: L(1) }
  for (const [w, big] of [['照名字', []], ['照數字', dead('j', ['orderId'], {}).concat(cond('j', o('lt', N('orderId'), L(2))))]]) {
    const ord = (type, init = []) => [noun('orderId', type), noun('orders', list('id', { id: type }), { initial: init }), noun('k', int(0), { initial: '0' }), op('add', [], ok(['orders', 'k'], fr('orderId')), no()), cond('add', o('lt', N('k'), L(2))), eff('add', { orders: add({ id: N('orderId') }), k: plus1('k') }), ...big], sz = { size: 3 }
    const wipe = [op('wipe', [], ok(['orders'])), eff('wipe', { orders: remove() })], no1 = inv(not(some('orders', eq(F('id'), L(1)))))
    t(`編號永遠不是 1，${w}`, [...ord(int(1)), no1], { v: 'fails', len: 1 }, sz)
    t(`編號永遠不是 1，型別從 2 開始，${w}`, [...ord(int(2)), no1], 'holds', sz)
    t(`挑過 1，刪掉之後也不能再挑，${w}`, [...ord(int(1)), ...wipe, abs(hap('add', 'ok', one1), hap('add', 'ok', one1))], 'holds', sz)
    tn(`挑過 1，刪掉之後也不能再挑，另外有用名字指出來的主體，${w}`, [...ord(int(1)).map(b => ['orders', 'k'].includes(b.data.key) ? { ...b, data: { ...b.data, ...sys } } : b), ...wipe, noun('who', T), noun('seen', B, { initial: false, ...perN('who') }), op('see', ['who'], ok(['seen'])), eff('see', { seen: L(true) }), abs(hap('add', 'ok', one1), hap('add', 'ok', one1))], 'holds', sz)
    t(`起始值 1 還在資料裡，挑不到，${w}`, [...ord(int(1), [{ id: '1' }]), inv(not(hap('add', 'ok', one1)))], 'holds', sz)
    // 一開始的資料裡的識別值算以前挑過的，刪掉也不能再挑，不管是哪一個名詞；別的寫死的 1 不擋
    const never1 = inv(not(hap('add', 'ok', one1))), yes1 = { v: 'fails', len: 1 }, st1 = (more, want, b = ord(int(1)), c = never1) => [...b, ...more, c]
    const list2 = init => [noun('n2', int(1)), noun('olds', list('id', { id: int(1) }), { initial: init }), op('wipe2', [], ok(['olds'])), eff('wipe2', { olds: remove() })]
    const twice = [...ord(int(1), [{ id: '1' }]), ...wipe]
    t(`起始值 1 刪掉之後不會再出現，${w}`, st1([], 0, twice), 'holds', sz)
    t(`起始值 1 刪掉之後走不到，${w}`, [...twice, reach(hap('add', 'ok', one1))], w === '照名字' ? 'fails' : 'unfinished', sz)
    t(`起始值 1 刪掉之後，2 照樣挑得到，${w}`, [...twice, inv(not(hap('add', 'ok', { orderId: L(2) })))], yes1, sz)
    t(`起始清單是空的，1 挑得到，${w}`, st1(wipe), yes1, sz)
    t(`別的清單一開始有 1，刪掉也不能再挑，${w}`, st1(list2([{ id: '1' }])), 'holds', sz)
    t(`別的清單一開始有 2，1 挑得到，${w}`, st1(list2([{ id: '2' }])), yes1, sz)
    t(`起始的數量是 1，不擋，${w}`, st1([noun('qty', int(0), { initial: '1' })]), yes1, sz)
    t(`起始那一筆的數量是 1、編號是 5，不擋，${w}`, st1([noun('olds', list('id', { id: int(1), qty: int(0) }), { initial: [{ id: '5', qty: '1' }] })]), yes1, sz)
    t(`起始那一筆的數量是 1、編號是 5，5 刪掉也不能再挑，${w}`, [...ord(int(1)), noun('olds', list('id', { id: int(1), qty: int(0) }), { initial: [{ id: '5', qty: '1' }] }), op('wipe2', [], ok(['olds'])), eff('wipe2', { olds: remove() }), inv(not(hap('add', 'ok', { orderId: L(5) })))], 'holds', { ...sz, numbers: { orderId: [1, 2, 5] } }) // 5 要在試的值裡，才看過相等的那一邊（D566）
    // 存下來的一個值，和編號同一組：一開始是 1，還存著時挑不到，換掉之後就挑得到（D590）
    const last = i => [noun('last', opt(int(1)), { initial: i }), op('keep', [], ok(['last'], fr('orderId'))), eff('keep', { last: N('orderId') })]
    t(`存下來的編號一開始是 1，換掉之後挑得到，${w}`, st1(last('1')), { v: 'fails', len: 2 }, sz); t(`存下來的編號一開始是 1，還存著時挑不到，${w}`, st1(last('1'), 0, ord(int(1)), inv(not(all(pre('last'), eq(N('last'), L(1)), hap('add', 'ok', one1))))), big.length ? 'unfinished' : 'holds', sz); t(`存下來的編號一開始沒有，1 挑得到，${w}`, st1(last(null)), yes1, sz)
    // 起始值沒有寫的：和主張無關的沒寫不影響（§1.2）；有關的不能說確定（§5.3）。一開始真的是 1 的那一種，換掉之後挑得到 1，可是起點是猜的
    const loose = [noun('last', opt(int(1)), {}), op('keep', [], ok(['last'], fr('orderId'))), eff('keep', { last: N('orderId') })]
    t(`存下來的編號一開始沒有寫，${w}`, st1(loose), 'unfinished', sz) // 主張指定了 1，和 last 有關，所以 last 也相關，和下面主張讀得到的一樣（D587 (13)）
    t(`存下來的編號一開始沒有寫，主張讀得到，${w}`, st1(loose, 0, ord(int(1)), inv(not(all(pre('last'), hap('add', 'ok', one1))))), 'unfinished', sz)
    t(`存下來的編號一開始沒有寫，是 1 時換掉再挑 1，${w}`, st1(loose, 0, ord(int(1)), abs(all(pre('last'), eq(N('last'), L(1))), hap('add', 'ok', one1))), 'unfinished', sz)
    // 屬於主體的：一開始就全部都在的算（沒放進來的也算）；由操作建立的，一開始還沒有
    const sysOrd = ord(int(1)).map(b => ['orders', 'k'].includes(b.data.key) ? { ...b, data: { ...b.data, ...sys } } : b), who2 = made => [noun('who', T), noun('card', opt(int(1)), { initial: '1', ...perN('who') }), op('swap', ['who'], ok(['card'], fr('orderId')), no()), cond('swap', pre('card')), eff('swap', { card: N('orderId') }), ...(made ? [Lc('box', 'n', { n: {} }, perN('who')), op('reg', ['who'], ok([], { creates: 'box', whenExists: 'taken' }), { key: 'taken', kind: 'failure', changes: [] })] : [])]
    tn(`每個人的卡號一開始都是 1，總有人還沒換，${w}`, st1(who2(false), 0, JSON.parse(JSON.stringify(sysOrd).replace('"value":"2"', '"value":"1"'))), big.length ? 'unfinished' : 'holds', { size: 1, subjects: undefined }) // 別人的卡號也要避開，所以只放一個不能說成立
    tn(`有人建立才有的卡號，一開始還沒有，${w}`, st1(who2(true), 0, sysOrd), yes1, sz)
    // 別的名詞的參數、同一個結果挑的、以前挑過的 1，也都要避開
    const q = noun('q', int(1)), two = (ps, r) => [oid, q, noun('k', int(0), { initial: '0' }), op('two', ps, ok(['k'], r), no()), cond('two', o('lt', N('k'), L(2))), eff('two', { k: plus1('k') }), ...big], both1 = { q: L(1), ...one1 }
    t(`這次呼叫的別的參數是 1，挑不到 1，${w}`, [...two(['q'], fr('orderId')), inv(not(hap('two', 'ok', both1)))], 'holds')
    t(`這次呼叫的別的參數是 2，挑得到 1，${w}`, [...two(['q'], fr('orderId')), inv(not(hap('two', 'ok', { ...both1, q: L(2) })))], { v: 'fails', len: 1 })
    t(`同一個結果別的 fresh 是 1，${w}`, [...two([], fr('orderId', 'q')), inv(not(hap('two', 'ok', both1)))], 'holds')
    t(`同一個結果別的不是 fresh 的是 1，${w}`, [...two([], { choices: [{ noun: 'orderId', fresh: true }, { noun: 'q' }] }), inv(not(hap('two', 'ok', both1)))], 'holds')
    const then = [op('pq', [], ok(['k'], fr('q')), no()), cond('pq', o('lt', N('k'), L(2))), eff('pq', { k: plus1('k') })]
    t(`別的名詞以前挑過 1，${w}`, [...two([], fr('orderId')), ...then, abs(hap('pq', 'ok', { q: L(1) }), hap('two', 'ok', one1))], 'holds')
    t(`別的名詞以前挑過 2，${w}`, [...two([], fr('orderId')), ...then, abs(hap('pq', 'ok', { q: L(2) }), hap('two', 'ok', one1))], { v: 'fails', len: 2 })
    // 重放
    const R = (type, ...more) => [noun('orderId', type), noun('orders', list('id', { id: type }), { initial: [], ...sys }), op('add', [], ok(['orders'], fr('orderId'))), eff('add', { orders: add({ id: N('orderId') }) }), ...big, ...more], go = v => ({ kind: 'call', operation: 'add', params: {}, choices: { orderId: v }, outcome: 'ok' }), wp = { kind: 'call', operation: 'wipe', params: {}, choices: {}, outcome: 'ok' }, s1 = { start: { nouns: {}, for: {} } }
    rn(`重放 挑到寫死的 1，${w}`, R(int(1), no1), { ...s1, steps: [go(1)] }, true)
    rn(`重放 型別從 2 開始，挑到 1，${w}`, R(int(2), no1), { ...s1, steps: [go(1)] }, false)
    rn(`重放 1 還在資料裡又挑 1，${w}`, R(int(1), inv(not(all(o('gte', count('orders'), L(2)), some('orders', eq(F('id'), L(1))))))), { ...s1, steps: [go(1), go(1)] }, false)
    rn(`重放 1 還在資料裡，挑 2，${w}`, R(int(1), inv(not(all(o('gte', count('orders'), L(2)), some('orders', eq(F('id'), L(1))))))), { ...s1, steps: [go(1), go(2)] }, true)
    rn(`重放 挑過 1 刪掉再挑 1，${w}`, R(int(1), ...wipe, abs(hap('wipe', 'ok'), some('orders', eq(F('id'), L(1))))), { ...s1, steps: [go(1), wp, go(1)] }, false)
    const R1 = (init, ...more) => R(int(1), ...more).map(b => b.data.key === 'orders' ? { ...b, data: { ...b.data, initial: init } } : b), back1 = abs(hap('wipe', 'ok'), some('orders', eq(F('id'), L(1))))
    rn(`重放 起始值 1 刪掉再挑 1，${w}`, R1([{ id: '1' }], ...wipe, back1), { ...s1, steps: [wp, go(1)] }, false)
    rn(`重放 起始值 2 刪掉再挑 1，${w}`, R1([{ id: '2' }], ...wipe, back1), { ...s1, steps: [wp, go(1)] }, true)
    rn(`重放 起始的數量是 1，挑 1，${w}`, R1([], ...wipe, noun('qty', int(0), { initial: '1', ...sys }), back1), { ...s1, steps: [wp, go(1)] }, true)
    rn(`重放 別的清單一開始有 1，挑 1，${w}`, R1([], ...wipe, ...list2([{ id: '1' }]).map(b => b.data.key === 'olds' ? { ...b, data: { ...b.data, ...sys } } : b), back1), { ...s1, steps: [{ ...wp, operation: 'wipe2' }, wp, go(1)] }, false)
    rn(`重放 刪掉別的再挑 1，${w}`, R(int(1), ...wipe, abs(hap('wipe', 'ok'), some('orders', eq(F('id'), L(1))))), { ...s1, steps: [go(5), wp, go(1)] }, true)
  }
  {
    const wipe = [op('wipe', [], ok(['orders'])), eff('wipe', { orders: remove() })], never = v => inv(not(hap('add', 'ok', { x: L(v) }))), box1 = (type, init, k = 2) => [noun('x', type), noun('orders', list('id', { id: type.type === 'ref' ? int(1) : type }), { initial: init }), op('add', [], ok(['orders'], fr('x')), no()), cond('add', o('lt', count('orders'), L(k))), eff('add', { orders: add({ id: N('x') }) }), ...wipe]
    t('一開始的識別值刪掉之後，文字', [...box1(T, [{ id: 'a' }]), never('a')], 'holds')
    t('一開始的識別值刪掉之後，指到整數的 ref', [...box1({ type: 'ref', list: 'orders' }, [{ id: '1' }]), never(1)], 'holds')
    t('一開始是空的，指到整數的 ref', [...box1({ type: 'ref', list: 'orders' }, []), never(1)], { v: 'fails', len: 1 })
    t('一開始的識別值刪掉之後，用得完的可以再用', [...box1(int(1, 9), [{ id: '1' }]), never(1)], { v: 'fails', len: 2 })
    t('一開始的識別值還在，用得完的挑不到', [...box1(int(1, 9), [{ id: '1' }]).slice(0, -2), never(1)], 'holds')
    t('一開始的識別值刪掉之後，enum 可以再用', [...box1(E('a', 'b'), [{ id: 'a' }]), inv(not(hap('add', 'ok', { x: { literal: { type: 'enum', value: 'a' } } })))], { v: 'fails', len: 2 })
    // 別組的文字：規格寫的可以挑，一開始資料裡的識別值不行
    const other = [noun('olds', list('id', { id: T }), { initial: [{ id: 'z' }], ...sys }), op('wipe2', [], ok(['olds'])), eff('wipe2', { olds: remove() })], base = b => b.map(x => x.data.key === 'orders' ? { ...x, data: { ...x.data, ...sys } } : x)
    const st2 = v => ({ start: { nouns: {}, for: {} }, steps: [{ kind: 'call', operation: 'wipe2', params: {}, choices: {}, outcome: 'ok' }, { kind: 'call', operation: 'add', params: {}, choices: { x: v }, outcome: 'ok' }] })
    rn('重放 文字，別的清單一開始的編號刪掉再挑', [...base(box1(T, [])), ...other, inv(not(hap('add', 'ok')))], st2('z'), false)
    rn('重放 文字，別的清單一開始沒有這個', [...base(box1(T, [])), ...other, inv(not(hap('add', 'ok')))], st2('y'), true)
  }
  t('n <= 3 而且 n >= 3，fresh 挑得到 3', [noun('x', int(1)), noun('a', opt(int(1)), nul), op('go', [], ok(['a'], fr('x')), no()), cond('go', not(pre('a'))), eff('go', { a: N('x') }), reach(all(pre('a'), o('lte', N('a'), L(3)), o('gte', N('a'), L(3))))], { v: 'holds', len: 1 })
  // 不管值從哪裡來，都要合那個名詞自己的型別（§1.1「任何一個合型別的值」）。型別從 2 開始：0 不可能，剛好 2 可以；到 5 為止：6 不可能，剛好 5 可以
  {
    const mkFresh = [op('mk', [], ok(['z'], fr('x')), no()), eff('mk', { z: N('x') }), cond('mk', never)], keep = q => noun('a', opt(q), nul), sees = v => inv(any(not(pre('a')), not(eq(N('a'), L(v))))), z = q => noun('z', opt(q), nul)
    const put = (ps, r, v = N('x')) => [op('put', ps, ok(['a'], r)), eff('put', { a: v })], anyX = { choices: [{ noun: 'x' }] }, W = int()
    // 每一種來源：[名稱, 規格（q 是那個名詞的型別）, 主張, 走到剛好那個數要幾步]
    const from = [
      ['不是 fresh 挑的', q => [noun('x', q), z(q), keep(q), ...mkFresh, ...put([], anyX)], sees, 1],
      ['fresh 挑的', q => [noun('x', q), keep(q), ...put([], fr('x'))], sees, 1],
      ['參數', q => [noun('x', q), z(q), keep(q), ...mkFresh, ...put(['x'])], sees, 1],
      ['存入再存入', q => [noun('x', q), z(q), noun('b', opt(q), nul), keep(q), ...mkFresh, op('one', ['x'], ok(['b'])), eff('one', { b: N('x') }), ...put([], {}, N('b'))], sees, 2],
      ['ref 指到的識別欄位', q => [noun('x', q), keep(q), noun('orders', list('id', { id: q }), { initial: [] }), noun('r', { type: 'ref', list: 'orders' }), op('add', [], ok(['orders'], anyX), no()), cond('add', eq(count('orders'), L(0))), eff('add', { orders: add({ id: N('x') }) }), ...put(['r'], {}, N('r'))], sees, 2],
      ['fresh 挑的 ref', q => [keep(q), noun('orders', list('id', { id: q }), { initial: [] }), noun('r', { type: 'ref', list: 'orders' }), ...put([], fr('r'), N('r'))], sees, 1],
      ['存進比較寬的名詞', q => [noun('x', q), z(W), keep(W), ...mkFresh, ...put([], anyX)], sees, 1],
      ['參數存進比較寬的名詞', q => [noun('x', q), z(W), keep(W), ...mkFresh, ...put(['x'])], sees, 1],
      ['for', q => [noun('x', q), z(q), ...mkFresh], v => claim({ kind: 'invariant', for: ['x'], assert: not(eq(N('x'), L(v))) }), 0],
      ['for 是 ref', q => [noun('orders', list('id', { id: q }), { initial: [] }), noun('r', { type: 'ref', list: 'orders' }), op('add', [], ok(['orders'], fr('r')), no()), cond('add', eq(count('orders'), L(0))), eff('add', { orders: add({ id: N('r') }) })], v => claim({ kind: 'invariant', for: ['r'], assert: not(eq(N('r'), L(v))) }), 0],
      ['挑的值指出主體的', q => [noun('x', q), z(q), noun('seen', B, { initial: false, ...perN('x') }), keep(q), ...mkFresh, op('put', [], ok(['a', 'seen'], anyX)), eff('put', { a: N('x'), seen: L(true) })], sees, 1],
      ['隨時會變的', q => [noun('x', q), z(q), noun('f', q, { outside: 'free', ...sys }), ...mkFresh, op('tie', ['x'], ok(), no()), cond('tie', eq(N('x'), N('f')))], v => inv(not(eq(N('f'), L(v)))), 0],
      ['執行中不變的', q => [noun('x', q), z(q), noun('f', q, { outside: 'fixed', ...sys }), ...mkFresh, op('tie', ['x'], ok(), no()), cond('tie', eq(N('x'), N('f')))], v => inv(not(eq(N('f'), L(v)))), 0],
      ['with 問的參數', q => [noun('x', q), z(q), ...mkFresh, op('ping', ['x'], ok())], v => inv(not(hap('ping', 'ok', { x: L(v) }))), 1],
      ['指出主體的', q => [noun('x', q), z(q), noun('seen', B, { initial: false, ...perN('x') }), keep(q), ...mkFresh, op('put', ['x'], ok(['a', 'seen'])), eff('put', { a: N('x'), seen: L(true) })], sees, 1],
    ]
    const both0 = (b, c) => [...b.map(x => x.kind === 'noun' && ['a', 'b', 'z', 'orders'].includes(x.data.key) ? { ...x, data: { ...x.data, ...sys } } : x), c]
    for (const [w, spec, ask, len] of from) for (const [q, out, edge, n] of [[int(2), 0, 2, '從 2 開始'], [int(undefined, 5), 6, 5, '到 5 為止']]) {
      const cfg = ['指出主體的', '挑的值指出主體的'].includes(w) ? S(2) : {} // 名字有地方讀到，是哪一個就有差別
      tn(`整數候選看型別，${w}，${n}：${out} 不可能`, both0(spec(q), ask(out)), 'holds', cfg)
      tn(`整數候選看型別，${w}，${n}：剛好 ${edge} 可以`, both0(spec(q), ask(edge)), { v: 'fails', len }, cfg)
    }
    // each：只有 x 是 v 時做得到。v 合型別就保證會做，不合型別就永遠做不到
    const each1 = (q, v) => [noun('x', q), z(q), noun('w', B, { initial: false }), ...mkFresh, op('ping', ['x'], ok(['w']), no()), cond('ping', eq(N('x'), L(v))), eff('ping', { w: L(true) }), must('ping', { each: ['x'] }), claim({ kind: 'eventually', when: L(true), assert: N('w') })]
    t('整數候選看型別，each，0 不可能', each1(int(2), 0), 'fails'); t('整數候選看型別，each，剛好 2 可以', each1(int(2), 2), 'holds')
    t('整數候選看型別，each，6 不可能', each1(int(undefined, 5), 6), 'fails'); t('整數候選看型別，each，剛好 5 可以', each1(int(undefined, 5), 5), 'holds')
    // 傳進來的比存的寬：不合型別，之後不知道。規格沒有寫到那個數也一樣
    const wide = (q, k, ...more) => [noun('x', q), z(q), keep(k), ...mkFresh, op('put', ['x'], ok(['a']), no()), eff('put', { a: N('x') }), ...more, inv(any(pre('a'), not(pre('a'))))]
    t('參數比存的寬，會不合型別', wide(W, int(2)), 'unfinished')
    t('參數從 1 開始、存的從 2 開始', wide(int(1), int(2)), 'unfinished')
    t('參數從 1 開始、存的從 2 開始，1 先擋掉', wide(int(1), int(2), cond('put', not(eq(N('x'), L(1))))), 'holds')
    t('參數到 6 為止、存的到 5 為止', wide(int(undefined, 6), int(undefined, 5)), 'unfinished')
    t('參數到 6 為止、存的到 5 為止，6 先擋掉', wide(int(undefined, 6), int(undefined, 5), cond('put', not(eq(N('x'), L(6))))), 'holds')
    t('參數和存的上下限相同', wide(int(2), int(2)), 'holds')
    t('參數比存的窄', wide(int(3), int(2)), 'holds')
    t('參數從 -100 開始、存的從 2 開始', wide(int(-100), int(2)), 'unfinished')
    t('存的裝不下的只有 0 和 1，都先擋掉', wide(int(0), int(2), cond('put', all(not(eq(N('x'), L(0))), not(eq(N('x'), L(1)))))), 'holds')
    t('存的裝不下的有 0 和 1，只擋掉 1', wide(int(0), int(2), cond('put', not(eq(N('x'), L(1))))), 'unfinished')
    // 系統挑的也一樣。b 裝得下，a 裝不下；先挑一個存進 b，再挑一個存進 a
    const two2 = (q, k, only, r = fr('x')) => [noun('x', q), noun('b', opt(q), nul), keep(k), op('one', [], ok(['b'], fr('x')), no()), cond('one', not(pre('b'))), eff('one', { b: N('x') }), op('put', [], ok(['a'], r), no()), cond('put', all(pre('b'), only)), eff('put', { a: N('x') }), inv(any(pre('a'), not(pre('a'))))]
    t('fresh 挑的比存的寬', two2(W, int(2), L(true)), 'unfinished')
    t('不是 fresh 挑的比存的寬', two2(W, int(2), L(true), anyX), 'unfinished')
    t('fresh 挑的比存的寬，1 用過了還有 0', two2(W, int(2), eq(N('b'), L(1))), 'unfinished')
    t('fresh 挑的比存的寬，0 用過了還有 1', two2(W, int(2), eq(N('b'), L(0))), 'unfinished')
    t('fresh 從 1 開始、存的從 2 開始，1 用過了就只剩合型別的', two2(int(1), int(2), eq(N('b'), L(1))), 'holds')
    t('不是 fresh，1 用過了還可以再挑', two2(int(1), int(2), eq(N('b'), L(1)), anyX), 'unfinished')
    t('fresh 挑的和存的上下限相同', two2(int(2), int(2), L(true)), 'holds')
    // 存進清單的欄位也一樣
    const field = (q, k) => [noun('x', q), noun('orders', list('id', { id: k }), { initial: [] }), op('add', [], ok(['orders'], fr('x')), no()), cond('add', eq(count('orders'), L(0))), eff('add', { orders: add({ id: N('x') }) }), inv(any(eq(count('orders'), L(0)), eq(count('orders'), L(1))))]
    t('fresh 挑的比識別欄位寬', field(W, int(2)), 'unfinished'); t('fresh 挑的比識別欄位窄', field(int(2), W), 'holds')
    // 寬窄不同時，確定的結論照樣：寬的 b 每次都換成新的，反例重放得過
    t('寬窄不同，可以一直換新的', [noun('x', W), noun('b', opt(W), nul), keep(int(2)), op('one', [], ok(['b'], fr('x'))), eff('one', { b: N('x') }), op('put', ['x'], ok(['a']), no()), eff('put', { a: N('x') }), cond('put', eq(N('x'), L(3))), op('zip', [], ok()), must('one'), claim({ kind: 'eventually', when: L(true), assert: eq(N('b'), L(3)) })], 'fails')
  }
  // 指到這種整數識別欄位的 ref 也一樣
  for (const [min, want] of [[1, { v: 'fails', len: 1 }], [2, 'holds']]) {
    t(`fresh ref 指到用不完的整數，從 ${min} 開始`, [noun('orders', list('id', { id: int(min) }), { initial: [] }), noun('r', { type: 'ref', list: 'orders' }), op('add', [], ok(['orders'], fr('r')), no()), cond('add', eq(count('orders'), L(0))), eff('add', { orders: add({ id: N('r') }) }), inv(not(some('orders', eq(F('id'), L(1)))))], want)
  }
  // 編號不會是 0 要寫 min: 1
  for (const [min, want] of [[undefined, { v: 'fails', len: 1 }], [1, 'holds']]) t(`編號不是 0，min ${min ?? '沒寫'}`, [noun('x', int(min)), noun('a', opt(int(min)), nul), op('go', [], ok(['a'], fr('x')), no()), cond('go', not(pre('a'))), eff('go', { a: N('x') }), inv(any(not(pre('a')), not(eq(N('a'), L(0)))))], want)
  // 整數以外的用不完型別照舊避開有關的：時間點
  { const day = { literal: { type: 'instant', value: '2026-01-02T00:00:00Z' } }, at2 = (...more) => [noun('now', I, { outside: 'increasing' }), noun('x', I), noun('a', opt(I), nul), op('go', [], ok(['a'], fr('x')), no()), cond('go', not(pre('a'))), eff('go', { a: N('x') }), ...more]
    t('fresh 時間點避開有關的日期', at2(inv(any(not(pre('a')), not(eq(N('a'), day))))), 'holds', { tickSeconds: 3600 })
    t('不是 fresh 的時間點不避開', at2(inv(any(not(pre('a')), not(eq(N('a'), day))))).map(b => b.data.key === 'go' ? op('go', [], ok(['a'], { choices: [{ noun: 'x' }] }), no()) : b), 'fails', { tickSeconds: 3600 }) }
  // 文字照舊：寫出來的 "vip" 不會被挑到
  t('fresh 文字照舊避開寫出來的', [noun('x', T), noun('a', opt(T), nul), op('go', [], ok(['a'], fr('x')), no()), cond('go', not(pre('a'))), eff('go', { a: N('x') }), inv(any(not(pre('a')), not(eq(N('a'), L('vip')))))], 'holds')

  // 名字也一樣：別組寫出來的 "vip" 挑得到，同一組寫出來的挑不到
  const nameP = (...more) => [noun('x', T), noun('a', opt(T), { initial: null, ...sys }), noun('c', T, { initial: 'other', ...sys }), op('go', [], ok(['a'], fr('x')), no()), cond('go', not(pre('a'))), eff('go', { a: N('x') }), ...more, reach(pre('a'))], took = { start: { nouns: {}, for: {} }, steps: [{ kind: 'call', operation: 'go', params: {}, choices: { x: 'vip' }, outcome: 'ok' }] }
  rn('重放 fresh 挑到別組寫出來的名字', nameP(...dead('j', [], { c: L('vip') })), took, true)
  rn('重放 fresh 挑到同一組寫出來的名字', nameP(...dead('j', [], { a: L('vip') })), took, false)
  // 同一個結果挑的，不看先後，也不看另一個是不是 fresh。大小比不會連成一組
  const pair = (q, cs) => [noun('x', q), noun('y', q), noun('a', opt(q), nul), noun('b', opt(q), nul), op('two', [], ok(['a', 'b'], { choices: cs }), no()), cond('two', not(pre('a'))), eff('two', { a: N('x'), b: N('y') }), inv(any(not(pre('a')), o('lt', N('a'), N('b')), o('gt', N('a'), N('b'))))]
  for (const [w, cs] of [['fresh 在前', [fx, { noun: 'y' }]], ['fresh 在後', [{ noun: 'y' }, fx]], ['兩個都是', [fx, fy]]]) {
    t(`fresh 用不完的和同一個結果挑的都不同，${w}`, pair(int(1), cs), 'holds')
    t(`fresh 用得完的、不同組，可以相同，${w}`, pair(n12, cs), { v: 'fails', len: 1 })
  }

  // 主體要多到能把大家共用的值用完：少放一個時，就有一個時刻全部用過了
  const share = (who, T2, ...more) => [noun('acct', who), noun('desk', T2), at(T2), op('take', ['acct'], ok(['at'], fr('desk')), no()), cond('take', not(pre('at'))), eff('take', { at: N('desk') }), ...more, inv(any(pre('at'), not(pre('at'))))]
  const five = E('A', 'B', 'C', 'D', 'E')
  tn('共用的值 5 個，放 2 個人', share(T, five), 'unfinished', S(2))
  tn('共用的值 5 個，放 3 個人', share(T, five), 'unfinished', S(3))
  tn('共用的值 3 個，放 2 個人', share(T, three), 'unfinished', S(2))
  // 人只有兩個、全部放進來：不會再有別人，5 個值永遠用不完，不用再多
  tn('共用的值 5 個，只有 2 個人', share(E('a', 'b'), five), 'holds', S(2))
  // 坐滿了就不坐，所以不會挑不到。2 個值：放 2 個人時別人最多占一個，放 3 個才夠
  const anyway = inv(any(pre('at'), not(pre('at')))), fullUp = (n, q) => [noun('acct', T), noun('desk', q), at(q), noun('sat', int(0), { initial: '0', ...sys }), op('take', ['acct'], ok(['at', 'sat'], fr('desk')), no()), cond('take', all(not(pre('at')), o('lt', N('sat'), L(n)))), eff('take', { at: N('desk'), sat: plus1('sat') }), anyway]
  tn('共用的值 2 個，坐滿就不坐，放 2 個人', fullUp(2, AB), 'unfinished', S(2))
  tn('共用的值 2 個，坐滿就不坐，放 3 個人', fullUp(2, AB), 'holds', S(3))
  tn('共用的值 3 個，坐滿就不坐，放 3 個人', fullUp(3, three), 'unfinished', S(3))
  // 會用掉的操作不碰主體：放幾個人都一樣，不用看
  const markAny = [noun('f', B, { initial: false, ...perN('acct') }), noun('some', B, { initial: false, ...sys }), op('mark', ['acct'], ok(['f', 'some']), no()), cond('mark', not(pre('kept'))), eff('mark', { f: L(true), some: L(true) })]
  tn('共用的值 3 個，用掉的操作不碰主體', [noun('acct', T), noun('desk', three), noun('kept', opt(three), { initial: null, ...sys }), op('hold', [], ok(['kept'], fr('desk')), no()), cond('hold', not(pre('kept'))), eff('hold', { kept: N('desk') }), ...markAny, inv(any(N('f'), not(N('f')), N('some')))], 'holds', S(2))
  // 主體由操作建立，而且沒有因為放滿被擋下來：最多就 2 個人，3 個值本來就用不完
  const regs = n => [noun('acct', T), Lc('who', 'on', { on: {} }, perN('acct')), noun('desk', three), at(three), noun('made', int(0), { initial: '0', ...sys }), op('reg', [], ok(['made'], { creates: 'who', choices: [{ noun: 'acct', fresh: true }] }), no()), cond('reg', o('lt', N('made'), L(n))), eff('reg', { made: plus1('made') }), op('take', ['acct'], ok(['at'], fr('desk')), no()), cond('take', not(pre('at'))), eff('take', { at: N('desk') }), anyway]
  tn('共用的值 3 個，最多建立 2 個人', regs(2), 'holds', S(2))
  tn('共用的值 3 個，建立的人放滿了', regs(3), 'unfinished', S(2))
  // 清單的筆數擋下來過，值又從來沒有用完過。訂滿就不訂，所以不會挑不到
  const size = n => ({ size: n }), book = (q, c, x = {}, more = {}, ...rest) => [noun('desk', q), noun('bks', list('d', { d: q }, x), { initial: [] }), noun('w', B, { initial: false }), op('book', [], ok(['bks', 'w', ...Object.keys(more)], fr('desk')), no()), cond('book', c), eff('book', { bks: add({ d: N('desk') }), w: L(true), ...more }), ...rest, inv(any(N('w'), not(N('w'))))], vac = n => o('lt', count('bks'), L(n))
  t('清單最多 2 筆，3 個值用不完', book(three, vac(3)), 'unfinished', size(2))
  t('清單最多 3 筆，3 個值用得完', book(three, vac(3)), 'holds', size(3))
  t('清單最多 2 筆，2 個值用得完', book(AB, vac(2)), 'holds', size(2))
  t('清單沒有被擋下來，用不完就是真的用不完', book(three, vac(2)), 'holds', size(2))
  t('用不完的型別不看', book(T, vac(3)), 'holds', size(2))
  // 刪掉的也算用過：訂 2 個、清掉、再訂 1 個，3 個值就用完了
  t('清單最多 2 筆，刪掉的也算用過', book(three, all(vac(3), o('lt', N('k'), L(3))), {}, { k: plus1('k') }, noun('k', int(0), { initial: '0' }), op('clear', [], ok(['bks'])), eff('clear', { bks: { edit: { remove: { as: 'r' } } } })), 'holds', size(2))
  // 被擋下來的是別的操作，不是會用掉那一組的：不看
  t('擋下來的是不會用掉值的操作', book(three, vac(2), {}, {}, noun('log', list(undefined, { n: int(0, 1) }), { initial: [] }), op('note', [], ok(['log', 'w'])), eff('note', { log: add({ n: L(0) }), w: L(true) }), cond('note', o('lt', count('log'), L(9)))), 'holds', size(2))
  // maxItems 是規格寫的：超出是不合型別，之後不知道，跟檢查時放幾筆沒有關係；到不了就不看
  for (const n of [2, 3]) t(`超出 maxItems，檢查時放 ${n} 筆`, book(three, vac(3), { maxItems: 2 }), 'unfinished', size(n))
  for (const n of [2, 3]) t(`超出 maxItems，沒有 fresh，檢查時放 ${n} 筆`, [noun('log', list(undefined, { k: int(0, 1) }, { maxItems: 2 }), { initial: [] }), noun('w', B, { initial: false }), op('note', [], ok(['log', 'w'])), eff('note', { log: add({ k: L(0) }), w: L(true) }), inv(any(N('w'), eq(count('log'), L(0))))], 'unfinished', size(n))
  t('到不了 maxItems，值用不完', book(three, vac(2), { maxItems: 2 }), 'holds', size(2))
  // 檢查時的數字上限也一樣：第 3 次會讓 n 超出 2，看不到值用完
  const limN = (most, q = three) => [noun('desk', q), noun('n', int(0), { initial: '0' }), noun('w', B, { initial: false }), op('go', [], ok(['n', 'w'], fr('desk')), no()), cond('go', o('lt', N('n'), L(most))), eff('go', { n: plus1('n'), w: L(true) }), op('back', [], ok(['n']), no()), cond('back', never), eff('back', { n: o('sub', N('n'), L(1)) }), inv(any(N('w'), not(N('w'))))], capN = n => ({ max: { n } })
  t('數字最多 2，3 個值用不完', limN(3), 'unfinished', capN(2))
  t('數字最多 3，3 個值用得完', limN(3), 'holds', capN(3))
  t('數字最多 2，沒有擋下來', limN(2), 'holds', capN(2))
  t('數字最多 2，用不完的型別不看', limN(3, T), 'holds', capN(5))
  // 每個人占兩個：放 2 個人，少一個時占 2 個
  const twoSeats = T2 => [noun('acct', T), noun('desk', T2), noun('bag', T2), at(T2), noun('at2', opt(T2), { initial: null, ...perN('acct') }), op('take', ['acct'], ok(['at', 'at2'], fr('desk', 'bag')), no()), cond('take', not(pre('at'))), eff('take', { at: N('desk'), at2: N('bag') }), op('tie', ['bag'], ok(['at']), no()), cond('tie', L(false)), eff('tie', { at: N('bag') }), inv(any(pre('at'), not(pre('at'))))]
  tn('共用的值 5 個，每個人占 2 個，放 2 個人', twoSeats(five), 'unfinished', S(2))
  // 另外有一個操作自己占 2 個，只算一次，不是每個人都占：放 2 個人，少一個時一共 3 個
  const hold = [noun('kept', opt(five), { initial: null, ...sys }), noun('h', int(0), { initial: '0', ...sys }), op('hold', [], ok(['kept', 'h'], fr('desk')), no()), cond('hold', o('lt', N('h'), L(2))), eff('hold', { kept: N('desk'), h: plus1('h') })]
  tn('共用的值 5 個，別的操作占 2 個，放 2 個人', share(T, five, ...hold), 'unfinished', S(2))
  // 全系統最多只坐 2 個：放再多人也用不完。文字只看有沒有用完過，所以放幾個都不能說成立
  const sat2 = [noun('sat', int(0), { initial: '0', ...sys })], capped = [noun('acct', T), noun('desk', three), at(three), ...sat2, op('take', ['acct'], ok(['at', 'sat'], fr('desk')), no()), cond('take', all(not(pre('at')), o('lt', N('sat'), L(2)))), eff('take', { at: N('desk'), sat: plus1('sat') }), inv(any(pre('at'), not(pre('at'))))]
  tn('共用的值 3 個，全系統最多坐 2 個，放 2 個人', capped, 'unfinished', S(2))
  tn('共用的值 3 個，全系統最多坐 2 個，放 3 個人', capped, 'unfinished', S(3))

  // §5.1 的兩句：參數會不會擋住 fresh，用得完的只看同一組，用不完的不管是哪一個名詞。會擋住的，「沒有地方讀」和「只和不會變的數比」都不適用，要列成限定
  const guard = (x, pred, ...more) => [noun('p', int()), noun('x', x), noun('done', B, { initial: false }), op('go', ['p'], ok(['done'], fr('x')), no()), cond('go', not(N('done'))), ...(pred ? [cond('go', o('lt', N('p'), L(5)))] : []), eff('go', { done: L(true) }), ...more, inv(any(N('done'), not(N('done'))))], w0 = { wide: null }
  for (const [w, pred] of [['只和寫死的數比', true], ['沒有地方讀', false]]) {
    lim(`fresh 參數${w}，用得完、不同組`, t(`fresh 參數${w}，用得完、不同組`, guard(nine, pred), 'holds', w0), 'numbers/start', false)
    lim(`fresh 參數${w}，用不完`, t(`fresh 參數${w}，用不完`, guard(int(), pred), 'holds', w0), 'numbers/start', true)
  }

  // 重放照同一套規則
  const s0 = { nouns: { desk: null, floor: null }, for: {} }, c = (operation, choices, params = {}) => ({ kind: 'call', operation, params, choices, outcome: 'ok' })
  rp('重放 fresh 不同組挑一樣的', [...place, differ], { start: s0, steps: [c('seat', { desk: 3 }), c('lift', { floor: 3 })] }, true)
  rp('重放 fresh 同一組不能挑一樣的', [...place, ...dead('move', ['floor'], { desk: N('floor') }), differ], { start: s0, steps: [c('seat', { desk: 3 }), c('lift', { floor: 3 })] }, false)
  rp('重放 fresh 參數不同組', [...both, sameP], { start: { nouns: { a: null, done: false }, for: {} }, steps: [c('pick', { x: 'A' }, { p: 'A' })] }, true)
  rp('重放 fresh 參數同一組', [...both, ...joins['直接存'], sameP], { start: { nouns: { a: null, done: false }, for: {} }, steps: [c('pick', { x: 'A' }, { p: 'A' })] }, false)
  const s2 = { nouns: { a: null, b: null }, for: {} }
  rp('重放 fresh 同一個結果，不同組挑一樣的', two([fx, fy]), { start: s2, steps: [c('two', { x: 'A', y: 'A' })] }, true)
  rp('重放 fresh 同一個結果，同一組挑一樣的', two([fx, fy], AB, ...link), { start: s2, steps: [c('two', { x: 'A', y: 'A' })] }, false)
  const broken = b => [...b.slice(0, -1), inv(not(pre('a')))]
  rp('重放 fresh 同一個結果，同一組挑不同的', broken(two([fx, fy], AB, ...link)), { start: s2, steps: [c('two', { x: 'A', y: 'B' })] }, true)
  const s1 = { nouns: { n: 0, tables: [] }, for: {} }, seen2 = inv(o('lte', N('n'), L(1)))
  rp('重放 fresh 刪掉的換一個', [...seats(2), seen2], { start: s1, steps: [c('open', { desk: 'A' }), c('clear', {}), c('open', { desk: 'B' })] }, true)
  rp('重放 fresh 刪掉的不能再挑', [...seats(2), seen2], { start: s1, steps: [c('open', { desk: 'A' }), c('clear', {}), c('open', { desk: 'A' })] }, false)
}

// ═══ §5.1：別的主體會走到「不知道會變成什麼」，不能當成沒有人做 ═══
{
  const file = n => JSON.parse(readFileSync(new URL(`../compare/cases/car-over-${n}.json`, import.meta.url))), K = 'car'
  // 車 1 停了就永遠是 off。別的車的 drive 有保證，可是每一輛都可以在超出之前停掉，停掉就做不到：有公平又確定的走法 → 不成立
  tn('car-over eventually', file('eventually'), { v: 'fails', len: 1 })
  // km 一開始就是 2，任何一輛一開就不合型別。沒寫 each，整個操作一件事：永遠還有沒停的車，所以一直做得到，一定要做，做了就不知道
  tn('car-over any-one', file('any-one'), 'unfinished')
  // 車 1 停了自己回不來；別的車開三次就超出，之後車 1 在哪裡也不知道，assert 可能成立 → 不是確定的反例
  tn('car-over recoverability', file('recoverability'), 'unfinished')

  // 改掉一個地方，答案就要不同
  const edit = (n, f) => file(n).map(b => { const d = structuredClone(b); f(d.data, d.kind); return d }), km = f => (d, kind) => { if (kind === 'noun' && d.key === 'km') f(d) }
  tn('car-over any-one，每一輛還開得了', edit('any-one', km(d => { d.initial = '0' })), 'fails') // 每次換一輛沒開過的，永遠不會超出
  tn('car-over any-one，km 沒有上限', edit('any-one', km(d => { delete d.type.max })), 'fails')
  tn('car-over recoverability，km 沒有上限', edit('recoverability', km(d => { delete d.type.max })), 'fails')
  tn('car-over recoverability，全系統只有一輛', edit('recoverability', d => { if (d.key === K || d.key === 'km') d.per = 'system' }), 'fails')
  tn('car-over any-one，全系統只有一輛', edit('any-one', d => { if (d.key === K || d.key === 'km') d.per = 'system' }), 'fails')
  const step = (operation, n = 1) => ({ kind: 'call', operation, params: {}, choices: {}, outcome: 'ok', who: { car: n } }), start = { nouns: {}, for: {} }
  rn('重放 car-over eventually', file('eventually'), { start, steps: [step('park')], loop: [] }, true)
  rn('重放 car-over any-one', file('any-one'), { start, steps: [step('park')], loop: [] }, false)
  rn('重放 car-over recoverability', file('recoverability'), { start, steps: [step('park')] }, false)

  // 車有無限多輛，各自 1 小時內要開（或停掉）。不管做了幾輛，永遠還有沒做的，所以時間最多走到 1 小時整
  const hr = { tickSeconds: 1800 }, H = (f = () => {}, after = 'PT3H') => edit('hourly', (d, kind) => { if (d.expression?.predicates?.old) d.expression.predicates.old.predicate.args[1].args[1].args[1].literal.value = after; f(d, kind) })
  const mustOf = (d, f) => { const a = d.anchors?.find(x => x.kind === 'mustRun'); if (a) f(a) }
  tn('car-over hourly', H(), 'unfinished', hr)
  tn('car-over hourly，剛好 1 小時', H(undefined, 'PT1H'), 'holds', hr)
  tn('car-over hourly，1 小時半', H(undefined, 'PT1H30M'), 'unfinished', hr)
  tn('car-over hourly，km 沒有上限也一樣', H(km(d => { delete d.type.max })), 'unfinished', hr)
  tn('car-over hourly，沒有期限', H(d => mustOf(d, a => { delete a.within })), 'holds', hr)
  tn('car-over hourly，全系統只有一輛', H(d => { if ([K, 'km', 'since', 'late'].includes(d.key)) d.per = 'system'; mustOf(d, a => { delete a.each }) }), 'holds', hr)
  // 一開始做不到的不計時：別的車一直沒有上路就好
  tn('car-over hourly，還沒上路的不計時', [...H(d => { if (d.key === K) { d.initial = 'new'; d.states.new = { on: { start: 'idle' } } } }), op('start', [], no(), ok([], ev(K, 'start')))], 'holds', hr)
  // 沒寫 each：整個操作一件事，每小時換一輛沒開過的就好；每一輛一開就超出時，就沒有確定的做法
  tn('car-over hourly，沒寫 each', H(d => mustOf(d, a => { delete a.each })), 'holds', hr)
  tn('car-over hourly，沒寫 each，一開就超出', H((d, kind) => { mustOf(d, a => { delete a.each }); km(x => { x.initial = '1' })(d, kind) }), 'unfinished', hr)
  tn('car-over eventually，加期限', edit('eventually', d => mustOf(d, a => { a.within = 'PT1H' })), 'unfinished', hr)
  const w3 = [{ kind: 'call', operation: 'park', params: {}, choices: {}, outcome: 'ok', who: { car: 1 } }, { kind: 'call', operation: 'begin', params: {}, choices: {}, outcome: 'ok', who: { car: 1 } }], end = { kind: 'call', operation: 'mark', params: {}, choices: {}, outcome: 'ok', who: { car: 1 } }
  rn('重放 car-over hourly', H(), { start, steps: [...w3, { kind: 'time', ticks: 6 }, end] }, false, 1800)
  rn('重放 car-over hourly，剛好 1 小時', H(undefined, 'PT1H'), { start, steps: [...w3, { kind: 'time', ticks: 2 }, end] }, true, 1800)

  // 用名詞指出來的主體，只問 a：a 停得掉，b 停不掉，b 的保證做三次一定超出 → 每一種公平的走法都走到不知道
  const acct = noun('acct', E('a', 'b')), V = v => ({ literal: { type: 'enum', value: v } }), car = Lc(K, 'idle', { idle: { drive: 'idle', park: 'off' }, off: {} }, perN('acct')), kmN = noun('km', int(0, 2), { initial: '0', ...perN('acct') })
  const drive = [op('drive', ['acct'], no(), ok(['km'], ev(K, 'drive'))), eff('drive', { km: plus1('km') }), must('drive', { each: ['acct'] })], parkA = [op('park', ['acct'], no(), ok([], ev(K, 'park')))]
  const stay = claim({ kind: 'eventually', for: ['acct'], assume: eq(N('acct'), V('a')), when: st(K, 'off'), assert: st(K, 'idle') })
  tn('別的主體停不掉，保證一定做到超出', [acct, car, kmN, ...drive, ...parkA, cond('park', eq(N('acct'), V('a'))), stay], 'unfinished')
  tn('別的主體停得掉', [acct, car, kmN, ...drive, ...parkA, stay], 'fails')
  tn('沒有別的主體', [noun('acct', E('a')), car, kmN, ...drive, ...parkA, stay], 'fails')
  // 主體只有兩個：b 停得掉就一直等得下去。b 停不掉時，1 小時開一次、2 小時整要開第二次就超出，所以最多確定走到 2 小時整
  const now = noun('now', I, { outside: 'increasing' }), clock = [now, noun('t0', opt(I), { initial: null, ...sys }), op('begin', ['now'], ok(['t0']), no()), cond('begin', not(o('isPresent', N('t0')))), eff('begin', { t0: N('now') })]
  const km1 = noun('km', int(0, 1), { initial: '0', ...perN('acct') }), hourly = [op('drive', ['acct'], no(), ok(['km'], ev(K, 'drive'))), eff('drive', { km: plus1('km') }), must('drive', { each: ['acct'], within: 'PT1H' })], onlyA = cond('park', eq(N('acct'), V('a')))
  const wait = d => claim({ kind: 'reachability', for: ['acct'], assume: eq(N('acct'), V('a')), assert: all(st(K, 'off'), o('isPresent', N('t0')), o('gte', N('now'), o('add', N('t0'), D(d)))) }), h2 = { tickSeconds: 1800 }
  tn('兩個主體各自有期限，都停得掉', [acct, car, km1, ...clock, ...hourly, ...parkA, wait('PT3H')], 'holds', { ...h2, ...S(2) })
  tn('兩個主體各自有期限，b 停不掉，2 小時', [acct, car, km1, ...clock, ...hourly, ...parkA, onlyA, wait('PT2H')], 'holds', { ...h2, ...S(2) })
  tn('兩個主體各自有期限，b 停不掉，3 小時', [acct, car, km1, ...clock, ...hourly, ...parkA, onlyA, wait('PT3H')], 'unfinished', h2)
  const at0 = (operation, params) => ({ kind: 'call', operation, params, choices: {}, outcome: 'ok' }), wt = ticks => [at0('park', { acct: 'a' }), at0('begin', {}), { kind: 'time', ticks }], sA = { nouns: {}, for: { acct: 'a' } }
  rn('重放 b 停不掉，2 小時', [acct, car, km1, ...clock, ...hourly, ...parkA, onlyA, wait('PT2H')], { start: sA, steps: [...wt(2), at0('drive', { acct: 'b' }), wt(2)[2]] }, true, 1800) // 有 assume，別的主體有關係（D585 (4)）：b 在 1 小時整開那一次要寫出來
  rn('重放 b 停不掉，3 小時', [acct, car, km1, ...clock, ...hourly, ...parkA, onlyA, wait('PT3H')], { start: sA, steps: wt(6) }, false, 1800)
  // 期限之前的反例照樣確定；之後的只算可能；可能的走法全部看完也沒有反例，仍然成立
  const many = [noun('acct', T), car, km1, ...clock, ...hourly, ...parkA], past = d => all(o('isPresent', N('t0')), o('gte', N('now'), o('add', N('t0'), D(d)))), never2 = d => claim({ kind: 'invariant', for: ['acct'], assert: not(all(st(K, 'off'), past(d))) })
  tn('無限多個主體各自有期限，1 小時的反例', [...many, never2('PT1H')], 'fails', h2)
  tn('無限多個主體各自有期限，2 小時的反例', [...many, never2('PT2H')], 'unfinished', h2)
  tn('無限多個主體各自有期限，之後也沒有反例', [...many.map(b => b.data.key === 'km' ? { ...b, data: { ...b.data, type: int(0) } } : b), claim({ kind: 'invariant', for: ['acct'], assert: any(st(K, 'off'), st(K, 'idle')) })], 'holds', h2)

  // §5.3 沒有放進來的主體也要做得下去。x 是整個系統的，set 要看那一輛車，所以別的車有關係；沒有人保證會 set
  const x = noun('x', B, { initial: false, ...sys }), ownT = [noun('acct', T), car], ownL = [Lc(K, 'idle', { idle: { drive: 'idle', park: 'off' }, off: {} })], soonX = claim({ kind: 'eventually', when: L(true), assert: N('x') })
  for (const [w, who, ps, per1, one1] of [['有名字的', ownT, ['acct'], perN('acct'), ['acct']], ['沒有名字的', ownL, [], per(K), [{ lifecycleId: K }]]]) {
    const set = [x, op('set', ps, no(), ok(['x'], ev(K, 'drive'))), eff('set', { x: L(true) })], km2 = (max, initial = '0') => noun('km', int(0, max), { initial, ...per1 })
    const dr = (each, more = {}, a = {}) => [op('drive', ps, no(), ok(['km', ...Object.keys(more)], ev(K, 'drive'))), eff('drive', { km: plus1('km'), ...more }), must('drive', { ...a, ...(each ? { each: one1 } : {}) })], stop = op('park', ps, no(), ok([], ev(K, 'park'))), stuck = [stop, cond('park', L(false))] // 沒有操作觸發的事件是環境事件，隨時可能發生
    const kmOk = cond('set', o('gte', N('km'), L(0))), go1 = (...a) => [...who, ...set, kmOk, ...a, soonX] // set 讀 km，所以 km 有關
    for (const n of [1, 2]) {
      tn(`沒放進來的車停得掉，${w}，放 ${n}`, go1(km2(2), ...dr(true), stop), 'fails', S(n))
      tn(`沒放進來的車停不掉，${w}，放 ${n}`, go1(km2(2), ...dr(true), ...stuck), 'unfinished', S(n))
      tn(`沒放進來的車一直開得下去，${w}，放 ${n}`, go1(km2(undefined), ...dr(true), ...stuck), 'fails', S(n))
      tn(`保證沒有列是哪一輛，每一輛開得了一次，${w}，放 ${n}`, go1(km2(2), ...dr(false), ...stuck), 'fails', S(n))
      tn(`保證沒有列是哪一輛，一開就超出，${w}，放 ${n}`, go1(km2(2, '2'), ...dr(false), ...stuck), 'unfinished', S(n))
    }
    // 做了會改到共用的資料：k 每次加一，set 讀得到
    const shared = [noun('k', int(0), { initial: '0', ...sys }), cond('set', o('lt', N('k'), L(5)))], up = { k: plus1('k') }
    tn(`沒放進來的車做了會改到共用的資料，${w}`, [...who, ...set, ...shared, km2(undefined), ...dr(true, { k: If(o('lt', N('k'), L(3)), plus1('k'), L(0)) }), ...stuck, soonX], 'unfinished', S(1))
    tn(`沒放進來的車做了會改到共用的資料，停得掉，${w}`, [...who, ...set, ...shared, km2(undefined), ...dr(true, up), stop, soonX], 'fails', S(1))
    // 一開始的值沒有寫：不知道是停得掉的還是停不掉的
    tn(`沒放進來的車停不停得掉沒有寫，${w}`, go1(km2(2), ...dr(true), stop, noun('can', B, { ...per1, outside: 'fixed' }), cond('park', N('can'))), 'unfinished', S(1))
    // 每一輛每小時都要開：要在一小時內停好無限多輛，做不到。沒有列是哪一輛的只是一件事，換一輛開就好
    tn(`沒放進來的車停得掉，可是有期限，${w}`, go1(km2(2), ...dr(true, {}, { within: 'PT1H' }), stop, now, cond('set', o('gte', N('now'), N('now')))), 'unfinished', { ...S(1), ...h2 })
  }
  // 指出主體的名詞是文字、整數、指到識別欄位的 ref 都一樣（規則不分型別）：close 只做得了一次，只會把 flag 寫成 false，一個一個輪流關
  {
    const flag = noun('flag', B, { initial: false, ...sys }), A = 'account', acc2 = t => [noun('acc', t), Lc(A, 'open', { open: { close: 'closed' }, closed: {} }, perN('acc'))]
    const close = (a = {}, more = {}, ps = ['acc']) => [flag, op('close', ps, no(), ok(['flag', ...Object.keys(more)], ev(A, 'close'))), eff('close', { flag: L(false), ...more }), must('close', { each: ps, ...a })], big = (initial, max) => noun('km', int(0, max), { initial, ...perN('acc') })
    // 整數照名字處理的：另外有一個操作用 fresh 挑它
    const mk = [noun('z', opt(int(0)), { initial: null, ...sys }), op('mk', [], ok(['z'], { choices: [{ noun: 'acc', fresh: true }] }), no()), eff('mk', { z: N('acc') }), cond('mk', L(false))]
    const clock2 = [now, op('peek', ['now'], ok(['flag']), no()), cond('peek', o('lt', N('now'), N('now'))), eff('peek', { flag: L(true) })]
    const p1 = v => ({ kind: 'call', operation: 'close', params: { acc: v }, choices: {}, outcome: 'ok' }), F2 = soon(N('flag'))
    for (const [w, type, v, more] of [['文字', T, 'u', []], ['整數', int(0), 7, []], ['整數沒有上下限', int(), -7, []], ['整數只有上限', int(undefined, 9), 7, []], ['照名字處理的整數', int(0), 7, mk]]) {
      const base = [...acc2(type), ...more]
      for (const n of [1, 2]) {
        tn(`輪流關，${w}，放 ${n}`, [...base, ...close(), F2], 'fails', S(n))
        tn(`輪流關，有期限，${w}，放 ${n}`, [...base, ...clock2, ...close({ within: 'PT1H' }), F2], 'unfinished', { ...S(n), ...h2 })
        // 主張的寫法、範圍怎麼給都一樣
        const noNo = close().map(b => b.data.key === 'close' ? op('close', ['acc'], ok(['flag'], ev(A, 'close'))) : b), wideR = { ...S(n), wide: undefined }, few = type === T ? S(n) : { ...S(n), numbers: { acc: [String(v), '8'] } }
        for (const [q, bs, c, r] of [['for 是帳號', close(), { for: ['acc'], when: L(true) }], ['when 看帳號開著', close(), { for: ['acc'], when: st(A, 'open') }], ['when 看帳號關了', close(), { for: ['acc'], when: st(A, 'closed') }], ['沒有寫失敗的結果', noNo, { when: L(true) }], ['沒有寫失敗的結果，for 是帳號', noNo, { for: ['acc'], when: L(true) }], ['不限定範圍', close(), { when: L(true) }, wideR], ['不限定範圍，for 是帳號', close(), { for: ['acc'], when: L(true) }, wideR], ['只試兩個值', close(), { when: L(true) }, few]])
          tn(`輪流關，${q}，${w}，放 ${n}`, [...base, ...bs, claim({ kind: 'eventually', ...c, assert: N('flag') })], bs === noNo ? 'unfinished' : 'fails', r ?? S(n)) // 事件不可用、沒有寫換成什麼，就是不知道（§1.5）
        tn(`輪流關，有期限，for 是帳號，${w}，放 ${n}`, [...base, ...clock2, ...close({ within: 'PT1H' }), claim({ kind: 'eventually', for: ['acc'], when: L(true), assert: N('flag') })], 'unfinished', { ...S(n), ...h2 })
        tn(`輪流關，關了會超出型別，${w}，放 ${n}`, [...base, big('2', 2), ...close({}, { km: plus1('km') }), F2], 'unfinished', S(n))
        tn(`輪流關，關了不會超出型別，${w}，放 ${n}`, [...base, big('1', 2), ...close({}, { km: plus1('km') }), F2], 'fails', S(n))
        tn(`輪流關，關了 flag 會變 true，${w}，放 ${n}`, [...base, ...close({}, { flag: L(true) }), F2], n === 1 ? 'unfinished' : 'holds', S(n)) // 只放一個不能說成立（§5.1）
      }
      // 參數不是用來指出主體的：沒試到的值一直做得到，圈裡沒有做
      const ping = [flag, noun('n', type), op('ping', ['n'], ok(['flag'])), eff('ping', { flag: L(false) }), must('ping', { each: ['n'] }), F2]
      tn(`each 的參數不指出主體，${w}`, ping, 'unfinished', S(1))
      const s2 = { start: { nouns: {}, for: {} }, steps: [], loop: [] }
      rn(`重放 輪流關，${w}`, [...base, ...close(), F2], { ...s2, steps: [p1(v)] }, true)
      rn(`重放 輪流關，一個都沒有放進來，${w}`, [...base, ...close(), F2], s2, true)
      rn(`重放 輪流關，關了會超出型別，${w}`, [...base, big('2', 2), ...close({}, { km: plus1('km') }), F2], s2, false)
      rn(`重放 each 的參數不指出主體，${w}`, ping, s2, false)
      rn(`重放 輪流關，有期限，${w}`, [...base, ...clock2, ...close({ within: 'PT1H' }), F2], { ...s2, loop: [{ kind: 'time', ticks: 1 }] }, false, 1800)
    }
    // 有一個帳號和別的不一樣，而且不在試過的範圍（0–3）裡：整數也要看到它
    for (const [w, type, x] of [['文字', T, 'vip'], ['整數', int(0), 10], ['整數沒有上下限', int(), -10], ['整數只有上限', int(undefined, 9), -10]]) {
      const X = L(x), isX = eq(N('acc'), X), base = acc2(type), out = n => w === '文字' && n > 1 ? 'holds' : 'unfinished' // 只放一個不能說成立（§5.1）；整數限定只試 0–3，10 沒試到，也不能
      for (const n of [1, 2]) {
        tn(`只有 ${x} 關得掉、關了 flag 會變 true，${w}，放 ${n}`, [...base, ...close({}, { flag: L(true) }), cond('close', isX), F2], out(n), S(n))
        tn(`只有 ${x} 關得掉、關了 flag 不變，${w}，放 ${n}`, [...base, ...close(), cond('close', isX), F2], 'fails', S(n))
        tn(`只有 ${x} 關了會超出型別，${w}，放 ${n}`, [...base, big('1', 2), ...close({}, { km: If(isX, o('add', N('km'), L(5)), L(2)) }), F2], 'unfinished', S(n))
        tn(`只有 ${x} 關不掉，${w}，放 ${n}`, [...base, ...close(), cond('close', not(isX)), F2], 'fails', S(n))
      }
      rn(`重放 只有 ${x} 關得掉、關了 flag 會變 true，${w}`, [...base, ...close({}, { flag: L(true) }), cond('close', isX), F2], { start: { nouns: {}, for: {} }, steps: [], loop: [] }, false)
      rn(`重放 只有 ${x} 關了會超出型別，${w}`, [...base, big('1', 2), ...close({}, { km: If(isX, o('add', N('km'), L(5)), L(2)) }), F2], { start: { nouns: {}, for: {} }, steps: [], loop: [] }, false)
    }
    // 整數才有的：比大小。每一段都要有代表；和會變的、算出來的數比，沒辦法用幾個代表全部
    const over5 = x => [...acc2(int(0)), big('1', 2), ...close({}, { km: If(x, o('add', N('km'), L(5)), L(2)) }), F2], s3 = { start: { nouns: {}, for: {} }, steps: [], loop: [] }
    for (const [w, x, v] of [['大於 100 的', o('gt', N('acc'), L(100)), 'unfinished'], ['小於 0 的，沒有這種帳號', o('lt', N('acc'), L(0)), 'fails'], ['50 到 60 的', all(o('gte', N('acc'), L(50)), o('lte', N('acc'), L(60))), 'unfinished'], ['50 和 60 之間的', all(o('gt', N('acc'), L(50)), o('lt', N('acc'), L(60))), 'unfinished'], ['加 1 大於 100 的', o('gt', o('add', N('acc'), L(1)), L(100)), 'unfinished']]) {
      tn(`關了會超出型別的只有${w}`, over5(x), v, S(1)); rn(`重放 關了會超出型別的只有${w}`, over5(x), s3, v === 'fails')
    }
    // 主張說的就是帳號：別的帳號沒有關係，沒試到的也一樣（文字原本就這樣）
    for (const [w, type, v] of [['文字', T, 'u'], ['整數', int(0), 7], ['照名字處理的整數', int(0), 7, mk]]) for (const n of [1, 2]) {
      const base = [...acc2(type), ...(w === '照名字處理的整數' ? mk : [])], mine = noun('mine', B, { initial: false, ...perN('acc') }), own1 = [...base, mine, op('close', ['acc'], no(), ok(['mine'], ev(A, 'close'))), eff('close', { mine: L(false) }), must('close', { each: ['acc'] })]
      const F3 = claim({ kind: 'eventually', for: ['acc'], when: L(true), assert: N('mine') })
      tn(`只和自己有關，關掉就不再關，${w}，放 ${n}`, [...own1, F3], 'fails', S(n))
      tn(`只和自己有關，關了會超出型別，${w}，放 ${n}`, [...own1.slice(0, -2), big('2', 2), eff('close', { mine: L(false), km: plus1('km') }), must('close', { each: ['acc'] }), F3].map(b => b.data.key === 'close' ? op('close', ['acc'], no(), ok(['mine', 'km'], ev(A, 'close'))) : b), 'unfinished', S(n))
      // 別的帳號會走到不知道：主張說的那一個沒事，也不能說確定（§5.1）
      const odd = x => [...base, mine, big('1', 2), op('close', ['acc'], no(), ok(['mine', 'km'], ev(A, 'close'))), eff('close', { mine: L(false), km: If(x, o('add', N('km'), L(5)), L(2)) }), must('close', { each: ['acc'] })]
      const X = type === T ? 'vip' : 10, F4 = claim({ kind: 'eventually', for: ['acc'], assume: not(eq(N('acc'), L(X))), when: L(true), assert: N('mine') })
      tn(`只和自己有關，只有 ${X} 關了會超出型別，${w}，放 ${n}`, [...odd(eq(N('acc'), L(X))), F4], 'unfinished', S(n))
      if (w === '整數') tn(`只和自己有關，加 1 大於 100 的關了會超出型別，放 ${n}`, [...odd(o('gt', o('add', N('acc'), L(1)), L(100))), F3], 'unfinished', S(n))
      // 一開始就卡住的：沒試到的也是一開始的樣子
      const jam = noun('jam', B, { initial: true, ...perN('acc') })
      tn(`只和自己有關，一開始就卡住，${w}，放 ${n}`, [...own1, jam, cond('close', not(N('jam'))), F3], 'fails', S(n))
      // 挑的值指出主體，只挑得到 X：對別的就是做不到
      const only1 = [...base, mine, op('close', [], ok(['mine'], { choices: [{ noun: 'acc' }] })), eff('close', { mine: L(true) }), must('close', { each: [{ lifecycleId: A }] }), choice('close', eq(N('acc'), L(X))), claim({ kind: 'eventually', for: ['acc'], when: L(true), assert: N('mine') })]
      if (n === 1) rn(`重放 挑的值指出主體，只挑得到 ${X}，${w}`, only1, { start: { nouns: {}, for: { acc: v } }, steps: [], loop: [] }, true)
      if (n === 1) rn(`重放 只和自己有關，關掉就不再關，${w}`, [...own1, F3], { start: { nouns: {}, for: { acc: v } }, steps: [p1(v)], loop: [] }, true)
    }
    // 只有清單裡有的那幾筆關得掉，關完就沒有了
    for (const [w, type, v] of [['文字', T, 'u'], ['整數', int(0), 7]]) {
      const rows = [noun('orders', list('id', { id: type }), { initial: [{ id: String(v) }], ...sys }), noun('acc', { type: 'ref', list: 'orders' }), Lc(A, 'open', { open: { close: 'closed' }, closed: {} }, perN('acc'))]
      tn(`輪流關，指到識別欄位的 ref，${w}`, [...rows, ...close(), F2], 'fails', S(1))
      tn(`輪流關，指到識別欄位的 ref，關了會超出型別，${w}`, [...rows, big('2', 2), ...close({}, { km: plus1('km') }), F2], 'unfinished', S(1))
      rn(`重放 輪流關，指到識別欄位的 ref，${w}`, [...rows, ...close(), F2], { start: { nouns: {}, for: {} }, steps: [p1(v)], loop: [] }, true)
    }
  }
  // §5.2 recoverability 和時間無關時不用另外看兩格中間；和時間有關的照舊要看
  {
    const pre = n => o('isPresent', N(n)), off = noun('parked', B, { initial: true, ...sys }), go2 = [op('stop', [], ok(['parked'])), eff('stop', { parked: L(true) }), op('go', [], ok(['parked'])), eff('go', { parked: L(false) }), must('go', { within: 'PT1H' })]
    const t0 = noun('t0', opt(I), { initial: null, ...sys }), beg = [t0, op('beg', ['now'], ok(['t0']), no()), cond('beg', not(pre('t0'))), eff('beg', { t0: N('now') })]
    const back = (when, x) => claim({ kind: 'recoverability', when, assert: x }), at = d => o('add', N('t0'), D(d))
    for (const tickSeconds of [3600, 1800, 1200]) {
      tn(`隨時停得了車，另外保證一小時內開車，一格 ${tickSeconds} 秒`, [now, off, ...go2, ...beg, back(L(true), N('parked'))], 'holds', { tickSeconds })
      tn(`停不了車，另外保證一小時內開車，一格 ${tickSeconds} 秒`, [now, off, ...go2, cond('stop', L(false)), ...beg, back(L(true), N('parked'))].map(b => b.data.key === 'stop' ? op('stop', [], ok(['parked']), no()) : b), 'fails', { tickSeconds })
    }
    // 每一輛車各自保證一小時內開車，車有無限多輛：滿一小時之後時間只算可能往前，可是停車一直做得到
    for (const [w, who, ps, per1, one1] of [['有名字的', ownT, ['acct'], perN('acct'), ['acct']], ['沒有名字的', ownL, [], per(K), [{ lifecycleId: K }]]]) for (const n of [1, 2]) {
      const each = [now, ...who, off, op('stop', [], ok(['parked'])), eff('stop', { parked: L(true) }), op('drive', ps, no(), ok(['parked'], ev(K, 'drive'))), eff('drive', { parked: L(false) }), must('drive', { within: 'PT1H', each: one1 }), op('park', ps, no(), ok([], ev(K, 'park')))]
      tn(`隨時停得了車，每一輛另外保證一小時內開車，${w}，放 ${n}`, [...each, back(L(true), N('parked'))], n === 1 ? 'unfinished' : 'holds', { ...S(n), ...h2 }) // 只放一個不能說成立（§5.1）
      // 主張讀得到現在：照舊看中間，不能說成立
      tn(`隨時停得了車，主張和時間有關，${w}，放 ${n}`, [...each, back(L(true), all(N('parked'), o('gte', N('now'), N('now'))))], 'unfinished', { ...S(n), ...h2 })
    }
    const fixT = [now, ...beg, noun('good', B, { initial: false, ...sys }), op('fix', [], ok(['good']), no()), cond('fix', all(pre('t0'), o('lte', N('now'), at('PT1H')))), eff('fix', { good: L(true) })]
    tn('修得好的期限剛過、只在兩格中間看得到', [...fixT, back(all(pre('t0'), o('gt', N('now'), at('PT1H')), o('lt', N('now'), at('PT2H'))), N('good'))], 'unfinished', { tickSeconds: 3600 })
    tn('修得好的期限還沒過', [...fixT, back(all(pre('t0'), o('lt', N('now'), at('PT1H'))), N('good'))], 'holds', { tickSeconds: 3600 })
  }
  // 別的車沒有關係時也一樣：停不停得掉沒有寫，不能說確定
  tn('別的車沒有關係，停不停得掉沒有寫', [noun('acct', T), car, kmN, ...drive, ...parkA, noun('can', B, { outside: 'fixed', ...perN('acct') }), cond('park', N('can')), claim({ kind: 'eventually', for: ['acct'], assume: N('can'), when: st(K, 'off'), assert: st(K, 'idle') })], 'unfinished')
  const at1 = (operation, acct) => ({ kind: 'call', operation, params: { acct }, choices: {}, outcome: 'ok' }), setT = [...ownT, x, op('set', ['acct'], no(), ok(['x'], ev(K, 'drive'))), eff('set', { x: L(true) }), cond('set', o('gte', N('km'), L(0))), kmN, soonX], stuckT = [...parkA, cond('park', L(false))], loose = drive.map(b => b.data.anchors?.some(a => a.kind === 'mustRun') ? must('drive') : b), s0 = { start: { nouns: {}, for: {} } }
  rn('重放 沒放進來的車停得掉', [...setT, ...drive, ...parkA], { ...s0, steps: [at1('park', 'u')], loop: [] }, true)
  rn('重放 沒放進來的車停不掉', [...setT, ...drive, ...stuckT], { ...s0, steps: [], loop: [] }, false)
  rn('重放 保證沒有列是哪一輛，每一輛開得了一次', [...setT, ...loose, ...stuckT], { ...s0, steps: [], loop: [] }, true)
  rn('重放 保證沒有列是哪一輛，一開就超出', [...setT.map(b => b.data.key === 'km' ? { ...b, data: { ...b.data, initial: '2' } } : b), ...loose, ...stuckT], { ...s0, steps: [], loop: [] }, false)
  // 起點：x 的反例裡，寫了停得掉的那一輛還沒停時不公平
  rn('重放 放進來的車沒有停', [...setT, ...drive, ...parkA], { ...s0, start: { nouns: { 'km#=u': '0' }, for: {} }, steps: [], loop: [] }, false)
  // assume 只篩主張說的那一個：bad 的那些會超出，之後這一個也不知道
  const bad = noun('bad', B, { outside: 'fixed', ...perN('acct') }), go = [op('go', ['acct'], ok(['km']), no()), cond('go', N('bad')), eff('go', { km: plus1('km') })], zero = claim({ kind: 'invariant', for: ['acct'], assume: not(N('bad')), assert: eq(N('km'), L(0)) })
  tn('assume 篩掉的別的主體會走到不知道', [acct, bad, kmN, ...go, zero], 'unfinished')
  tn('assume 篩掉的別的主體不會走到不知道', [acct, bad, noun('km', int(0), { initial: '0', ...perN('acct') }), ...go, zero], 'holds', { subjects: 2 })
}

// ═══ 17 章 §5.3 不同的編號之間當成不會重複（D559）═══
{
  const sys = { per: 'system' }, opi = opt(int(1)), pk = (noun, fresh = true) => ({ noun, ...(fresh ? { fresh } : {}) }), inv = assert => claim({ kind: 'invariant', assert }), reach = assert => claim({ kind: 'reachability', assert })
  const on = n => o('isPresent', N(n)), is = (n, v) => all(on(n), eq(N(n), v)), same2 = all(on('a'), on('b'), eq(N('a'), N('b')))
  const put = (key, to, from, x = {}) => [op(key, [], ok([to], { choices: [pk(from)] }), no()), eff(key, { [to]: N(from) }), noun(to, opt(x.t ?? int(1)), { initial: null, ...sys }), noun(from, x.t ?? int(1))]
  const two = (P, Q = P) => [...put('mkA', 'a', 'oa', { t: P }), ...put('mkB', 'b', 'ob', { t: Q })]
  const ids = (name, batch, want, yes, r) => lim(name, tn(name, batch, want, r), 'ids', yes)
  // a. 只寫 min 也算；沒有寫上下限的一樣。工具走不到相同，可是實際上兩邊都會有 1：不是確定的
  for (const [w, P, Q] of [['都寫 min 1', int(1), int(1)], ['都沒有寫', int(), int()], ['一邊寫一邊沒有', int(1), int()], ['只寫上限', int(undefined, 9), int(undefined, 9)]]) {
    ids(`兩種編號永遠不同，${w}`, [...two(P, Q), inv(not(same2))], 'holds', true)
    ids(`走得到兩種編號相同，${w}`, [...two(P, Q), reach(same2)], 'unfinished', true)
    ids(`還有路到得了兩種編號相同，${w}`, [...two(P, Q), claim({ kind: 'recoverability', assert: same2 })], 'unfinished', true)
  }
  // 確定的反例照舊：兩個都有了、不相同，走得到
  ids('兩種編號永遠相同', [...two(int(1)), inv(any(not(on('a')), not(on('b')), eq(N('a'), N('b'))))], 'fails', true)
  ids('走得到兩種編號不同', [...two(int(1)), reach(all(on('a'), on('b'), o('neq', N('a'), N('b'))))], 'holds', true)
  // 對照：文字真的不會重複；用得完的（1 到 3）不互相避開，看得到相同
  ids('兩種文字編號永遠不同', [...two(T), inv(not(same2))], 'holds', false)
  ids('走得到兩種文字編號相同', [...two(T), reach(same2)], 'fails', false)
  ids('用得完的兩種編號', [...two(int(1, 3)), inv(not(same2))], 'fails', false)
  // 對照：值從一個流到另一個的是同一種，本來就不會重複
  const old1 = [noun('prev', opi, { initial: null, ...sys }), ...put('mkA', 'a', 'oa').map(b => b.kind === 'operation' ? op('mkA', [], ok(['a', 'prev'], { choices: [pk('oa')] }), no()) : b), eff('mkA', { prev: N('a') })]
  ids('這一次和上一次的編號永遠不同', [...old1, inv(not(all(on('a'), on('prev'), eq(N('a'), N('prev')))))], 'holds', false)
  ids('走得到這一次和上一次的編號相同', [...old1, reach(all(on('a'), on('prev'), eq(N('a'), N('prev'))))], 'fails', false)
  // 沒有拿來比就不算：別條主張比了、不相關的操作比了
  const other = rule({ expression: { claims: { z: { kind: 'invariant', assert: not(same2) } } } })
  ids('別條主張拿兩種編號來比', [...two(int(1)), inv(any(not(on('a')), on('a'))), other], 'holds', false)
  const idle = [noun('flag', B, { initial: false, ...sys }), op('mark', [], ok(['flag']), no()), eff('mark', { flag: L(true) }), cond('mark', same2)]
  ids('不相關的操作拿兩種編號來比', [...two(int(1)), ...idle, reach(all(on('a'), not(on('a'))))], 'fails', false)
  // 相關的操作的條件比了，就算
  ids('相關的操作拿兩種編號來比', [...two(int(1)), ...idle, reach(N('flag'))], 'unfinished', true)
  ids('相關的操作拿兩種編號來比，永遠不會', [...two(int(1)), ...idle, inv(not(N('flag')))], 'holds', true)
  // b. 同一次呼叫的數量：fresh 會避開它，實際上第 3 號訂單可以買 3 件
  const buy = [noun('id', int(1)), noun('qty', int(1)), noun('lastId', opi, { initial: null, ...sys }), noun('lastQty', opi, { initial: null, ...sys }), op('buy', ['qty'], ok(['lastId', 'lastQty'], { choices: [pk('id')] })), eff('buy', { lastId: N('id'), lastQty: N('qty') })], bq = all(on('lastId'), eq(N('lastId'), N('lastQty')))
  ids('編號永遠不等於同一次的數量', [...buy, inv(not(bq))], 'holds', true)
  ids('走得到編號等於同一次的數量', [...buy, reach(bq)], 'unfinished', true)
  // 參數沒有存下來、只在 with 裡和編號比到同一個 p：也算（fresh 避開的就是它）
  ids('走得到這次挑的編號等於這次的數量，用 with 問', [...buy, noun('p', int(1)), claim({ kind: 'reachability', for: ['p'], assert: hap('buy', 'ok', { id: N('p'), qty: N('p') }) })], 'unfinished', true)
  // c. 透過 for 比：p 自己不算來源，只有一種編號和它比時不算
  const viaP = all(is('a', N('p')), is('b', N('p'))), forP = (kind, assert) => claim({ kind, for: ['p'], assert }), p = noun('p', int(1))
  ids('透過 for 比兩種編號', [...two(int(1)), p, forP('invariant', not(viaP))], 'holds', true)
  ids('透過 for 比，走得到', [...two(int(1)), p, forP('reachability', viaP)], 'unfinished', true)
  ids('一種編號和 for 比', [...two(int(1)), p, forP('invariant', not(all(is('a', N('p')), not(on('a')))))], 'holds', false)
  // 透過 with 比
  ids('用 with 比兩種編號', [...two(int(1)), reach(all(on('a'), hap('mkB', 'ok', { ob: N('a') })))], 'unfinished', true)
  ids('用 with 比同一種編號', [...two(int(1)), inv(any(not(hap('mkA', 'ok')), hap('mkA', 'ok', { oa: N('a') })))], 'holds', false)
  // d. 和寫死的數比，那個數是別的清單一開始的識別值：工具不會挑 1，實際上會
  const ts = init => noun('ts', list('id', { id: int(1) }), { initial: init, ...sys }), one = is('a', L(1)), mkA = put('mkA', 'a', 'oa')
  ids('別的清單一開始有 1，編號永遠不是 1', [...mkA, ts([{ id: '1' }]), inv(not(one))], 'holds', true)
  ids('別的清單一開始有 1，走得到 1', [...mkA, ts([{ id: '1' }]), reach(one)], 'unfinished', true)
  ids('別的清單一開始是空的，編號永遠不是 1', [...mkA, ts([]), inv(not(one))], 'fails', false)
  ids('別的清單一開始有 2，走得到 1', [...mkA, ts([{ id: '2' }]), reach(one)], 'holds', false)
  ids('別的清單一開始有 1，透過 for 和 1 比', [...mkA, ts([{ id: '1' }]), p, claim({ kind: 'invariant', for: ['p'], assert: not(all(is('a', N('p')), eq(N('p'), L(1)))) })], 'holds', true)
  // 自己那一組一開始就有 1：編號真的不會再是 1
  const os = noun('os', list('id', { id: int(1) }), { initial: [{ id: '1' }], ...sys }), own = [os, noun('oa', int(1)), noun('a', opi, { initial: null, ...sys }), op('mkA', [], ok(['os', 'a'], { choices: [pk('oa')] })), eff('mkA', { os: add({ id: N('oa') }), a: N('oa') })]
  ids('自己的清單一開始有 1，編號永遠不是 1', [...own, inv(not(one))], 'holds', false, { only: undefined })
  ids('自己的清單一開始有 1，走得到 1', [...own, reach(one)], 'unfinished', false) // 清單放不下更多筆，本來就說不出確定
  // 決策表的格子也是比
  const look = [op('look', [], ok(), no()), rule({ anchors: [{ operationId: 'look', kind: 'condition' }], decisionTable: { key: 'tb', inputs: ['has', 'a'], rules: [{ when: { has: true, a: '1' }, then: { result: 'ok' } }, { when: { has: false }, then: { result: 'no' } }] }, expression: { predicates: { has: { predicate: on('a') } } } })]
  ids('決策表的格子和寫死的數比', [...mkA, ts([{ id: '1' }]), ...look, reach(hap('look', 'ok'))], 'unfinished', true)
}

// ═══ eq、neq 比 boolean ═══
{
  const sys = { per: 'system' }, inv = assert => claim({ kind: 'invariant', assert }), reach = assert => claim({ kind: 'reachability', assert }), neq = (a, b) => o('neq', a, b)
  // on 一開始是 false，go 把它變成 true；seen 一直是 false
  const base = [noun('on', B, { initial: false, ...sys }), noun('seen', B, { initial: false }), op('go', [], ok(['on'])), eff('go', { on: L(true) })]
  tn('boolean 等於 false：做一次就不是', [...base, inv(eq(N('on'), L(false)))], { v: 'fails', len: 1 })
  tn('boolean 不等於 true：做一次就不是', [...base, inv(neq(N('on'), L(true)))], { v: 'fails', len: 1 })
  tn('boolean 等於 false：沒有人改', [...base, inv(eq(N('seen'), L(false)))], 'holds')
  tn('boolean 走得到等於 true', [...base, reach(eq(N('on'), L(true)))], { v: 'holds', len: 1 })
  tn('boolean 走不到等於 true', [...base, reach(eq(N('seen'), L(true)))], 'fails')
  tn('boolean 兩個名詞相等：做一次就不同', [...base, inv(eq(N('on'), N('seen')))], { v: 'fails', len: 1 })
  tn('boolean 兩個名詞走得到不等', [...base, reach(neq(N('on'), N('seen')))], { v: 'holds', len: 1 })
  // 比的一邊是條件：on 就是「on 等於 true」
  tn('boolean 和條件比', [...base, inv(eq(N('on'), eq(N('on'), L(true))))], 'holds')
  tn('boolean 寫死的值自己比', [...base, inv(eq(L(true), L(true)))], 'holds')
  // 操作的條件：on 不是 true 時才做得到，所以 twice 不會有
  const guard = [noun('on', B, { initial: false, ...sys }), noun('twice', B, { initial: false, ...sys }), op('go', [], ok(['on', 'twice']), no()), cond('go', eq(N('on'), L(false))), eff('go', { on: L(true), twice: N('on') })]
  tn('boolean 條件 等於 false 才能做', [...guard, inv(eq(N('twice'), L(false)))], 'holds')
  tn('boolean 條件 不擋的話第二次就有', [...guard.map(x => x.data.expression?.predicates ? cond('go', neq(L(true), L(false))) : x), inv(eq(N('twice'), L(false)))], { v: 'fails', len: 2 })
  // 沒有值拿去比是求不出：先問有沒有值就知道。選填而且沒寫 initial 的 fixed：沒有值也是一種起點
  const may = noun('may', opt(B), { outside: 'fixed' }), set = noun('set', opt(B), { initial: null })
  tn('boolean 沒有值拿去比', [...base, set, inv(any(eq(N('set'), L(true)), L(true)))], 'unfinished')
  tn('boolean 沒有值先問有沒有', [...base, set, inv(any(not(o('isPresent', N('set'))), eq(N('set'), L(true))))], 'holds')
  tn('boolean 選填，三種起點都看', [...base, may, inv(any(not(o('isPresent', N('may'))), eq(N('may'), L(true)), eq(N('may'), L(false))))], 'holds')
  tn('boolean 選填，false 是一種起點', [...base, may, inv(any(not(o('isPresent', N('may'))), eq(N('may'), L(true))))], { v: 'fails', len: 0 })
  // 清單的欄位：mk 加一筆 k: false，mark 改成 true
  const li = noun('xs', { type: 'list', identity: 'id', fields: { id: T, k: B } }, { initial: [], ...sys }), rows = [li, noun('x', T), op('mk', [], ok(['xs'], { choices: [{ noun: 'x', fresh: true }] })), eff('mk', { xs: add({ id: N('x'), k: L(false) }) })], mark = [op('mark', [], ok(['xs'])), eff('mark', { xs: change({ k: L(true) }, eq(F('k'), L(false))) })]
  tn('boolean 欄位等於 true：沒有人改', [...rows, inv(not(some('xs', eq(F('k'), L(true)))))], 'holds')
  tn('boolean 欄位等於 true：改過就有', [...rows, ...mark, inv(not(some('xs', eq(F('k'), L(true)))))], { v: 'fails', len: 2 })
  tn('boolean 欄位和名詞比', [...rows, noun('want', B, { initial: true }), reach(some('xs', eq(F('k'), N('want'))))], 'unfinished') // 清單放不下更多筆，說不出確定走不到
  // 一直可以做、保證會做，最後會等於 true；沒有保證就不一定
  tn('boolean 最後等於 true，有保證', [...base, must('go'), claim({ kind: 'eventually', assert: eq(N('on'), L(true)) })], 'holds')
  tn('boolean 最後等於 true，沒有保證', [...base, claim({ kind: 'eventually', assert: eq(N('on'), L(true)) })], 'fails')
}

// per 的名詞寫成 nounId（17 章 §9.1 的寫法）和寫成 noun 相同
{
  const id = noun('who', E('A', 'B')), bad = noun('bad', B, { initial: false, per: { nounId: 'who' } })
  tn('per 寫成 nounId', [id, bad, op('fail', ['who'], ok(['bad'])), eff('fail', { bad: L(true) }), claim({ kind: 'invariant', assert: not(N('bad')) })], { v: 'fails', len: 1 })
}

// ═══ 只試一部分值的時候，「成立」要帶限定或回沒有查完（17 章 §5.1、§5.3、§7）═══
// 每一題都是「多試一個值，結論就會變」：試的值裡沒有那一組，實際上有。可以找到反例更好，找不到就要列限定
{
  const sys = { per: 'system' }, inv = assert => claim({ kind: 'invariant', assert }), on = noun('on', B, { initial: false, ...sys }), never = inv(not(N('on'))), X = (type, value) => ({ literal: { type, value } })
  const fire = (ps, g) => [on, op('go', ps, ok(['on']), no()), eff('go', { on: L(true) }), cond('go', g)]
  // honest：反例，或帶那一項限定的成立，或沒有查完；不能是沒有限定的成立
  const honest = (name, b, x, r = {}) => { if (skip(name)) return; const a = truth(old(b), 'c', {}, { ...range, subjects: 1, ...r }); check(name, a.verdict === 'fails' || a.verdict === 'unfinished' || (a.verdict === 'holds' && a.limits.includes(x)), a) }
  const sum = (p, q) => all(eq(o('add', p, q), L(1000)), o('gt', p, L(400)), o('gt', q, L(400)), o('neq', p, L(401)), o('neq', q, L(401))) // 要 402 加 598 這種
  for (const [k, ty] of [['沒有上下限', int()], ['0 到 1000', int(0, 1000)], ['只有下限', int(0)]]) {
    const two = x => [noun('p', ty, x), noun('q', ty, x)], bad = sum(N('p'), N('q'))
    honest(`只試一部分 整數參數 ${k}`, [...two(), ...fire(['p', 'q'], bad), never], 'numbers/start')
    honest(`只試一部分 整數 fixed ${k}`, [...two({ outside: 'fixed' }), inv(not(bad))], 'numbers/start')
    honest(`只試一部分 整數 free ${k}`, [...two({ outside: 'free', ...sys }), inv(not(bad))], 'numbers/start')
    honest(`只試一部分 整數 沒寫 initial ${k}`, [...two(), inv(not(bad))], 'guessed')
    honest(`只試一部分 整數 for ${k}`, [...two(), claim({ kind: 'invariant', for: ['p', 'q'], assert: not(bad) })], 'numbers')
    honest(`只試一部分 整數 choices ${k}`, [...two(), on, op('go', [], ok(['on'], { choices: [{ noun: 'p' }, { noun: 'q' }] })), eff('go', { on: { op: 'if', condition: bad, then: L(true), else: N('on') } }), never], 'numbers/start')
  }
  const I = { type: 'instant' }, Du = { type: 'duration' }, now = noun('now', I, { outside: 'increasing' }), ts = Array.from({ length: 12 }, (_, i) => `t${i}`), chain = all(...ts.map((x, i) => o('gt', N(x), i ? N(ts[i - 1]) : o('add', N('now'), D('PT1H')))))
  honest('只試一部分 時間點參數', [now, ...ts.slice(0, 3).map(k => noun(k, I)), ...fire(ts.slice(0, 3), all(...chain.args.slice(0, 3))), never], 'numbers/start', { tickSeconds: 3600 })
  honest('只試一部分 時間點 fixed', [now, ...ts.slice(0, 3).map(k => noun(k, I, { outside: 'fixed' })), inv(not(all(...chain.args.slice(0, 3))))], 'numbers/start', { tickSeconds: 3600 })
  tn('只試一部分 期間參數', [noun('d', Du), ...fire(['d'], o('gt', N('d'), D('PT100H'))), never], 'unfinished')
  tn('只試一部分 期間 fixed', [noun('d', Du, { outside: 'fixed' }), inv(o('lte', N('d'), D('PT100H')))], 'unfinished')
  honest('只試一部分 期間參數，呼叫的人只給一個', [noun('d', Du), ...fire(['d'], o('gt', N('d'), D('PT100H'))), never], 'numbers/start', { numbers: { d: [3600] } })
  // 沒有做的型別、沒有依據的先後、JavaScript 分不出來的整數：放著會照字串或失真的數比，說出錯的成立（9.00 > 10.50）
  for (const ty of ['decimal', 'money']) { // 小數做了比較和存進去：照數比，9.00 < 10.50、9.0 和 9.00 相等
    const bad = ty === 'money' ? 'unfinished' : { v: 'fails', len: 0 }
    tn(`只試一部分 ${ty} 比大小`, [noun('m', { type: ty, scale: 2 }, { initial: '9.00' }), inv(o('gt', N('m'), X(ty, '10.50')))], bad)
    tn(`只試一部分 ${ty} 比相等`, [noun('m', { type: ty, scale: 2 }, { initial: '9.0' }), inv(o('neq', N('m'), X(ty, '9.00')))], bad)
    tn(`只試一部分 ${ty} 清單的欄位`, [noun('ls', list('id', { id: T, m: { type: ty, scale: 2 } }), { initial: [{ id: 'a', m: '9.00' }] }), inv(some('ls', o('gt', F('m'), X(ty, '10.50'))))], bad)
    tn(`只試一部分 ${ty} 和主張無關`, [noun('m', { type: ty, scale: 2 }, { initial: '9.00' }), noun('k', B, { initial: true }), inv(N('k'))], 'holds')
  }
  tn('只試一部分 enum 比先後', [noun('e', E('low', 'high'), { initial: 'low' }), inv(o('gt', N('e'), X('enum', 'high')))], 'unfinished')
  tn('只試一部分 boolean 比先後', [noun('e', B, { initial: true }), inv(o('gt', N('e'), L(false)))], 'unfinished')
  tn('只試一部分 超過 2^53 的整數', [noun('n', int(), { initial: '9007199254740993' }), inv(eq(N('n'), X('integer', '9007199254740992')))], 'unfinished')
  tn('只試一部分 沒有超過 2^53', [noun('n', int(), { initial: '9007199254740991' }), inv(eq(N('n'), X('integer', '9007199254740990')))], { v: 'fails', len: 0 })
  // 清單的筆數：不用 count 寫的看不出門檻，要列筆數
  const y = [noun('xs', list('id', { id: T }), { initial: [], ...sys }), noun('y', T), op('mk', [], ok(['xs'], { choices: [{ noun: 'y', fresh: true }] })), eff('mk', { xs: add({ id: N('y') }) })]
  const dif = (n, k = 0, g = []) => k === n ? all(...g) : { op: 'exists', list: 'xs', as: 'r' + k, holds: dif(n, k + 1, [...g, ...Array.from({ length: k }, (_, i) => o('neq', F('id', 'r' + i), F('id', 'r' + k)))]) }
  honest('只試一部分 清單的筆數', [...y, inv(not(dif(3)))], 'size', { size: 2 })
  tn('只試一部分 清單的筆數，多放一筆', [...y, inv(not(dif(3)))], { v: 'fails', len: 3 }, { size: 3 })
  // 名字準備得夠，不用限定：五個參數都不同找得到
  const five = ['a', 'b', 'd', 'e', 'f'], pairs = five.flatMap((x, i) => five.slice(i + 1).map(z => o('neq', N(x), N(z))))
  tn('只試一部分 名字準備得夠，參數', [...five.map(k => noun(k, T)), ...fire(five, all(...pairs)), never], { v: 'fails', len: 1 })
  tn('只試一部分 名字準備得夠，fixed', [...five.map(k => noun(k, T, { outside: 'fixed' })), inv(not(all(...pairs)))], { v: 'fails', len: 0 })
  // 決策表格子裡寫的文字也是規格寫出來的：值很多的文字一定要試到它
  tn('只試一部分 決策表格子裡的文字', [noun('code', { type: 'text', pattern: '[A-Z]{3}' }), on, op('go', ['code'], ok(['on']), no()), eff('go', { on: L(true) }), rule({ anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'd', inputs: ['code'], rules: [{ when: { code: 'XYZ' }, then: { result: 'ok' } }, { when: { code: 'ABC' }, then: { result: 'no' } }] } }), never], { v: 'fails', len: 1 })
}

// ═══ 文字的 pattern、maxLength，和 unit（17 章 §1.1、§1.5、§5.1、§5.3；D564 (4)(5)）═══
{
  const P = (pattern, x = {}) => ({ type: 'text', pattern, ...x }), sys = { per: 'system' }, inv = assert => claim({ kind: 'invariant', assert }), reach = assert => claim({ kind: 'reachability', assert })
  const assumes = (name, a, want) => { if (a) check(`${name}：假設`, JSON.stringify(a.assumes ?? []) === JSON.stringify(want), a.assumes) }
  const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
  // mk 開一筆，編號用 fresh 挑；rm 拿掉一筆
  const li = t => [noun('xs', list('id', { id: t }), { initial: [], ...sys }), noun('x', t), op('mk', [], ok(['xs'], { choices: [{ noun: 'x', fresh: true }] })), eff('mk', { xs: add({ id: N('x') }) })]
  const rm = t => [noun('w', { type: 'ref', list: 'xs' }), op('rm', ['w'], ok(['xs'])), eff('rm', { xs: remove(eq(F('id'), N('w'))) })]
  // 能一直開下去：拿掉之後還有沒有路回到「有一筆」。值用不完時一定有；用得完、用過的不能再用時，用完就挑不到，之後不知道會變成什麼（§1.5）
  const can = claim({ kind: 'recoverability', assert: some('xs') })
  // 用得完的只和同一組裡「用過的」不同（§1.1），以前挑過、刪掉的也算：[AB] 開兩次之後就挑不到。清單放 2 筆，不會先被筆數擋下來
  for (const [what, t, want] of [['沒寫樣式', T, 'holds'], ['用不完的樣式', P('[a-z]+'), 'holds'], ['只有兩個', P('[AB]'), 'unfinished'], ['只有兩個，用 maxLength 擋', P('a+', { maxLength: 2 }), 'unfinished'], ['列舉', E('A', 'B'), 'unfinished'], ['UUID', P(UUID), 'holds'], ['只寫 maxLength: 36', { type: 'text', maxLength: 36 }, 'holds']]) {
    const a = tn(`文字 一直開得下去 ${what}`, [...li(t), ...rm(t), can], want, { size: 2 })
    assumes(`文字 一直開得下去 ${what}`, a, ['UUID', '只寫 maxLength: 36'].includes(what) ? ['x'] : [])
  }
  tn('文字 看不懂的樣式', [...li(P('^a')), can], 'unfinished', { size: 1 })
  tn('文字 看不懂的樣式，主張讀到存下來的', [noun('s', P('^a'), { initial: 'a', ...sys }), noun('on', B, { initial: false, ...sys }), op('go', [], ok(['on'])), eff('go', { on: L(true) }), inv(eq(N('s'), L('a')))], 'unfinished')
  // 算不出有幾個值（§1.1）：兩個同型別的參數要不相等，實際可能只有一個值，那條走法不存在，所以「走得到」和反例都不說。沒有地方讀的參數不算用到
  const odd = P('^a'), onOff = noun('on', B, { initial: false, ...sys }), two = [onOff, noun('r1', odd), noun('r2', odd)]
  const cancel = g => [...two, op('cancel', ['r1', 'r2'], ok(['on']), no()), ...(g ? [cond('cancel', g)] : []), eff('cancel', { on: L(true) })]
  tn('文字 看不懂的樣式，兩個參數要不相等，走得到', [...cancel(o('neq', N('r1'), N('r2'))), reach(N('on'))], 'unfinished')
  tn('文字 看不懂的樣式，兩個參數要不相等，反例', [...cancel(o('neq', N('r1'), N('r2'))), inv(not(N('on')))], 'unfinished')
  tn('文字 看不懂的樣式，參數沒有地方讀，走得到', [...cancel(null), reach(N('on'))], { v: 'holds', len: 1 })
  tn('文字 看不懂的樣式，參數沒有地方讀，反例', [...cancel(null), inv(not(N('on')))], { v: 'fails', len: 1 })
  tn('文字 看不懂的樣式，別的操作讀才算', [...cancel(null), op('look', ['r1'], ok(['on']), no()), cond('look', eq(N('r1'), L('ab'))), eff('look', { on: L(false) }), inv(not(N('on')))], 'unfinished')
  tn('文字 看不懂的樣式，happens 的 with 讀', [...cancel(null), inv(not(hap('cancel', 'ok', { r1: L('ab') })))], 'unfinished')
  tn('文字 看不懂的樣式，會擋住 fresh', [onOff, noun('r1', odd), noun('m', T, { initial: '', ...sys }), noun('x', T), op('mk', ['r1'], ok(['m'], { choices: [{ noun: 'x', fresh: true }] })), eff('mk', { m: N('x') }), inv(eq(N('m'), L('')))], 'unfinished')
  tn('文字 看不懂的樣式，清單的欄位', [noun('ls', list('id', { id: int(1, 2), s: odd }), { initial: [], ...sys }), inv(eq(count('ls'), L(0)))], 'unfinished')
  tn('文字 看不懂的樣式，for', [onOff, noun('r1', odd), claim({ kind: 'invariant', for: ['r1'], assert: not(N('on')) })], 'unfinished')
  tn('文字 看不懂的樣式，和主張無關', [...cancel(o('neq', N('r1'), N('r2'))), noun('q', B, { initial: false, ...sys }), inv(not(N('q')))], 'holds')
  // 文字比先後還沒有對照過（§5.1、§7）：一律沒有查完，有沒有樣式都一樣。例如 w > "zzzz" 傳 "zzzzz" 就會成立，準備的名字試不出來
  for (const [k, ty] of [['沒有樣式', T], ['用不完', P('[a-z]+')], ['用得完', P('[a-c]')], ['看不懂', odd]]) {
    const m = [noun('w', ty), noun('m', ty, { initial: 'b', ...sys }), op('s', ['w'], ok(['m'])), eff('s', { m: N('w') })]
    tn(`文字 比先後，不變條件，${k}`, [...m, inv(o('gte', N('m'), L('b')))], 'unfinished')
    tn(`文字 比先後，走得到，${k}`, [...m, reach(o('lt', N('m'), L('b')))], 'unfinished')
    tn(`文字 比先後，在條件裡，${k}`, [noun('w', ty), op('s', ['w'], ok(), no()), cond('s', o('gt', N('w'), L('zzzz'))), inv(not(hap('s', 'ok')))], 'unfinished')
  }
  tn('文字 比先後，和主張無關', [noun('w', T), op('s', ['w'], ok(), no()), cond('s', o('gt', N('w'), L('zzzz'))), onOff, inv(not(N('on')))], 'holds')
  tn('文字 比先後，清單的欄位', [noun('ls', list('id', { id: T }), { initial: [{ id: 'b' }], ...sys }), inv(some('ls', o('gte', F('id'), L('a'))))], 'unfinished')
  // 三個以上的值：清單放 2 筆，用不完 9 個值，不能說一直做得到；放得下的時候就看得到用完
  tn('文字 9 個值，清單放不下', [...li(P('[A-C][1-3]')), inv(not(has('xs', 'id', L('Z9'))))], 'unfinished', { size: 2 }) // Z9 不合樣式，永遠不會有；可是 9 個值沒有用完過
  tn('文字 用不完的，同一題', [...li(P('[A-C][1-3]+')), inv(not(has('xs', 'id', L('Z9'))))], 'holds', { size: 2 })
  const full = [...li(P('[AB]')).slice(0, 2), op('mk', [], ok(['xs'], { choices: [{ noun: 'x', fresh: true }] }), no()), eff('mk', { xs: add({ id: N('x') }) }), cond('mk', o('lt', count('xs'), L(2)))]
  tn('文字 兩個值，剛好用完，沒有再挑', [...full, inv(not(has('xs', 'id', L('C'))))], 'holds', { size: 3 })
  tn('文字 兩個值，兩個都挑得到', [...full, reach(all(has('xs', 'id', L('A')), has('xs', 'id', L('B'))))], { v: 'holds', len: 2 }, { size: 3 })
  tn('文字 三個值，放得下看得到第三筆', [...li(P('[ABC]')), inv(o('lte', count('xs'), L(2)))], { v: 'fails', len: 3 }, { size: 3 })
  // 不合型別：寬的存進窄的。傳進來的文字有的合、有的不合
  const code = noun('code', P('[A-Z]{3}'), { initial: 'AAA', ...sys }), raw = noun('raw', T), set = [code, raw, op('set', ['raw'], ok(['code'])), eff('set', { code: N('raw') })]
  tn('文字 寬的存進窄的：可能不合', [...set, inv(any(eq(N('code'), L('AAA')), not(eq(N('code'), L('AAA')))))], 'unfinished')
  tn('文字 寬的存進窄的：合的照樣走得到', [...set, reach(not(eq(N('code'), L('AAA'))))], { v: 'holds', len: 1 })
  tn('文字 寬的存進窄的：指定的值', [...set, reach(eq(N('code'), L('XYZ')))], { v: 'holds', len: 1 })
  tn('文字 寬的存進窄的：不合樣式的走不到', [...set, reach(eq(N('code'), L('abc')))], 'unfinished') // 走到不合型別之後什麼都不知道
  tn('文字 maxLength 也一樣', [noun('memo', { type: 'text', maxLength: 5 }, { initial: '', ...sys }), raw, op('set', ['raw'], ok(['memo'])), eff('set', { memo: N('raw') }), inv(any(eq(N('memo'), L('')), not(eq(N('memo'), L('')))))], 'unfinished')
  tn('文字 寫死的值不合', [code, op('set', [], ok(['code'])), eff('set', { code: L('AAAA') }), inv(any(eq(N('code'), L('AAA')), not(eq(N('code'), L('AAA')))))], 'unfinished')
  tn('文字 寫死的值剛好合', [code, op('set', [], ok(['code'])), eff('set', { code: L('BBB') }), inv(any(eq(N('code'), L('AAA')), eq(N('code'), L('BBB'))))], 'holds')
  const same = [code, noun('c2', P('[A-Z]{3}')), op('set', ['c2'], ok(['code'])), eff('set', { code: N('c2') })]
  tn('文字 寫法相同的存進去一定合', [...same, inv(any(eq(N('code'), L('AAA')), not(eq(N('code'), L('AAA')))))], 'holds')
  // 窄的存進寬的一定合；存兩次的寬的、窄的互相搬
  tn('文字 窄的存進寬的一定合', [noun('memo', T, { initial: '', ...sys }), noun('c2', P('[A-Z]{3}')), op('set', ['c2'], ok(['memo'])), eff('set', { memo: N('c2') }), inv(any(eq(N('memo'), L('')), not(eq(N('memo'), L('')))))], 'holds')
  tn('文字 長度剛好的合', [noun('memo', { type: 'text', maxLength: 2 }, { initial: 'ab', ...sys }), op('set', [], ok(['memo'])), eff('set', { memo: L('𠮷字') }), reach(eq(N('memo'), L('𠮷字')))], { v: 'holds', len: 1 }) // 長度算碼位：𠮷 是一個
  // 寫法不同的兩個比相等是不知道；相同的照一般名字；和寫死的值比照樣比得出來
  const memo = noun('memo', T, { initial: 'x', ...sys }), put = [noun('v', T), op('put', ['v'], ok(['memo'])), eff('put', { memo: N('v') })]
  tn('文字 寫法不同的比相等', [code, memo, ...put, inv(not(eq(N('code'), N('memo'))))], 'unfinished')
  tn('文字 寫法不同的比不相等', [code, memo, ...put, inv(o('neq', N('code'), N('memo')))], 'unfinished')
  tn('文字 寫法不同，走得到也不說', [code, memo, ...put, reach(eq(N('code'), N('memo')))], 'unfinished')
  tn('文字 maxLength 不同也是寫法不同', [noun('m5', { type: 'text', maxLength: 5 }, { initial: 'x' }), memo, inv(eq(N('m5'), N('memo')))], 'unfinished')
  tn('文字 寫法相同就比得出來', [code, noun('c3', P('[A-Z]{3}'), { initial: 'AAA' }), noun('c2', P('[A-Z]{3}')), op('set', ['c2'], ok(['code'])), eff('set', { code: N('c2') }), inv(eq(N('code'), N('c3')))], { v: 'fails', len: 1 })
  tn('文字 寫法不同、結論不靠它', [code, memo, ...put, inv(any(L(true), eq(N('code'), N('memo'))))], 'holds')
  tn('文字 條件裡寫法不同', [code, memo, noun('hit', B, { initial: false, ...sys }), op('go', [], ok(['hit']), no()), cond('go', eq(N('code'), N('memo'))), eff('go', { hit: L(true) }), inv(not(N('hit')))], 'unfinished')
  // 指出主體的名詞：值有限而且全部放進來，沒有個數的限定。帳號只有 a、b
  const acct = t => [noun('acct', t), noun('bad', B, { initial: false, per: { noun: 'acct' } }), noun('any', B, { initial: false, ...sys }), op('miss', ['acct'], ok(['bad', 'any']), no()), cond('miss', not(N('any'))), eff('miss', { bad: L(true), any: L(true) }), claim({ kind: 'invariant', for: ['acct'], assert: any(not(N('bad')), N('any')) })]
  lim('文字 帳號只有兩個', tn('文字 帳號只有兩個', acct(P('[ab]')), 'holds', { subjects: 2 }), 'subjects', false)
  lim('文字 帳號放不完', tn('文字 帳號 9 個放 2 個', acct(P('[a-c][1-3]')), 'holds', { subjects: 2 }), 'subjects', true)
  lim('文字 帳號 17,576 個放 4 個', tn('文字 帳號 17,576 個放 4 個', acct(P('[A-Z]{3}')), 'holds', { subjects: 4 }), 'subjects', true)
  // 用不完的 fresh 避開資料裡所有的識別值，用得完的那份清單也算（§1.1）：ws 先放一個 a 或 b，y 再挑，最後把 ws 的那個搬進 xs，不會重複
  const ws = list('id', { id: P('[ab]') })
  tn('文字 用不完的 fresh 避開別份清單裡用得完的', [noun('ws', ws, { initial: [], ...sys }), noun('xs', list('id', { id: T }), { initial: [], ...sys }), noun('p', P('[ab]')), noun('y', T), noun('w', { type: 'ref', list: 'ws' }),
    op('one', ['p'], ok(['ws']), no()), cond('one', eq(count('ws'), L(0))), eff('one', { ws: add({ id: N('p') }) }),
    op('two', [], ok(['xs'], { choices: [{ noun: 'y', fresh: true }] }), no()), cond('two', all(eq(count('ws'), L(1)), eq(count('xs'), L(0)))), eff('two', { xs: add({ id: N('y') }) }),
    op('three', ['w'], ok(['xs']), no()), cond('three', eq(count('xs'), L(1))), eff('three', { xs: add({ id: N('w') }) }), inv(o('lte', count('xs'), L(2)))], 'holds', { size: 2 })
  // 篩掉的保證可能永遠做不完（§6）：只有 each 的值無限多（或當成用不完）的才列
  for (const [what, t, want] of [['無限', P('[a-z]+'), true], ['兩個', P('[ab]'), false], ['17,576 個', P('[A-Z]{3}'), false], ['UUID', P(UUID), true]]) {
    const a = tn(`文字 不相關的保證，each 是${what}`, [noun('now', { type: 'instant' }, { outside: 'increasing' }), noun('on', B, { initial: false, ...sys }), noun('sent', B, { initial: false, ...sys }), noun('who', t), op('mail', ['who'], ok(['sent'])), eff('mail', { sent: L(true) }), must('mail', { each: ['who'], within: 'PT1H' }), inv(not(N('on')))], 'holds', { tickSeconds: 3600 })
    if (a) check(`文字 不相關的保證，each 是${what}：可能做不完`, (a.endless ?? []).some(z => z.operation === 'mail') === want, a.endless)
  }
  // 保證的 each：值有限的每一個最後都做到；全部做完之後 done 有兩筆
  {
    const who = t => noun('who', t), seen = t => noun('seen', list('id', { id: t }), { initial: [], ...sys }), job = t => [who(t), seen(t), op('do', ['who'], ok(['seen']), no()), cond('do', not(has('seen', 'id', N('who')))), eff('do', { seen: add({ id: N('who') }) }), must('do', { each: ['who'] })]
    tn('文字 each 只有兩個值：都會做到', [...job(P('[ab]')), claim({ kind: 'eventually', assert: o('gte', count('seen'), L(2)) })], 'holds', { size: 2 })
    tn('文字 each 列舉，同一題', [...job(E('a', 'b')), claim({ kind: 'eventually', assert: o('gte', count('seen'), L(2)) })], 'holds', { size: 2 })
  }
  // 值有限但是列不完的（17,576 個）：只試了幾個值，和上下限都有寫的整數一樣標成限定。用不完的、列得完的不用
  const keep = t => [noun('m', t, { initial: 'AAA', ...sys }), noun('v', t), noun('w', B, { initial: false, ...sys }), op('set', ['v'], ok(['m'])), eff('set', { m: N('v') }), inv(any(eq(N('m'), L('AAA')), not(eq(N('m'), L('AAA')))))]
  lim('文字 列不完的參數', tn('文字 列不完的參數', keep(P('[A-Z]{3}')), 'holds'), 'numbers/start', true)
  lim('文字 用不完的參數', tn('文字 用不完的參數', keep(P('[A-Z]+')), 'holds'), 'numbers/start', false)
  lim('文字 列得完的參數', tn('文字 列得完的參數', keep(P('AAA|B')), 'holds'), 'numbers/start', false)
  // 列不完的，規格寫出來的一定試到：m2 一開始是 "1"，參數（用不完）可以傳 "1" 存進 m1，兩個就相等
  tn('文字 列不完的會試到規格寫出來的', [noun('m1', { type: 'text', maxLength: 2 }, { initial: '-', ...sys }), noun('m2', { type: 'text', maxLength: 2 }, { initial: '1', ...sys }), noun('q', P('[ab0-9]*')), op('set', ['q'], ok(['m1'])), eff('set', { m1: N('q') }), inv(o('neq', N('m2'), N('m1')))], { v: 'fails', len: 1 })
  // 證明用的「一定合」也看樣式：只在沒有做過的時候才存不合的，條件不算（§6 第 5 點），所以 d 仍然相關
  tn('文字 可能不合的名詞算相關', [noun('d', P('[0-9]{2}'), { initial: '00', ...sys }), noun('hit', B, { initial: false, ...sys }), raw, op('go', ['raw'], ok(['hit', 'd'])), eff('go', { hit: L(true), d: N('raw') }), inv(any(N('hit'), not(N('hit'))))], 'unfinished')
  // 同一份清單裡，參數是用得完的 [ab]，fresh 挑的是用不完的 y：y 要避開已經有的 a、b，識別值不會重複。one 只在清單是空的時候做（用識別值擋的話，是兩種寫法比相等，不知道）
  const both = y => [noun('xs', list('id', { id: T }), { initial: [], ...sys }), noun('p', P('[ab]')), noun('y', y), op('one', ['p'], ok(['xs']), no()), cond('one', o('lt', count('xs'), L(1))), eff('one', { xs: add({ id: N('p') }) }), op('two', [], ok(['xs'], { choices: [{ noun: 'y', fresh: true }] })), eff('two', { xs: add({ id: N('y') }) })]
  tn('文字 用不完的 fresh 避開用得完的', [...both(T), inv(o('gte', count('xs'), L(0)))], 'holds', { size: 2 })
  tn('文字 用不完的 fresh 挑得到新的', [...both(P('[a-z]+')), reach(o('gte', count('xs'), L(2)))], { v: 'holds', len: 2 }, { size: 2 })
  // 寫死的 'a' 不合 [0-9]{2}，兩個文字型別各自和它比都比得出來
  tn('文字 寫死的值不合樣式，一定不相等', [noun('d', P('[0-9]{2}'), { initial: '00', ...sys }), noun('e', P('[0-9]{2}')), op('set', ['e'], ok(['d'])), eff('set', { d: N('e') }), inv(o('neq', N('d'), L('a')))], 'holds')
  // if 兩支寫法不同，和其中一支相同的比：只要有一對不同就不知道
  tn('文字 if 的一支寫法不同', [code, memo, noun('pick', B, { initial: true, ...sys }), inv(eq({ op: 'if', condition: N('pick'), then: N('code'), else: N('memo') }, N('code')))], 'unfinished')
  // 選填的文字：沒有值時比相等是不知道，有值時照型別
  tn('文字 選填，沒有值', [noun('s', P('[ab]', { optional: true }), { initial: null, ...sys }), noun('r', P('[ab]')), op('set', ['r'], ok(['s'])), eff('set', { s: N('r') }), inv(any(not(o('isPresent', N('s'))), eq(N('s'), L('a')), eq(N('s'), L('b'))))], 'holds')
  // 樣式的計算：有幾個值手推；合不合、列出來的字和 JavaScript 的 RegExp 比（隨機的樣式，4 個字以內全部看）
  const many = (pattern, maxLength) => howMany([sigOf({ pattern, maxLength })], '1')
  for (const [p, m, want] of [['[A-C][1-3]', undefined, 9n], ['(ab|a)(b?)', undefined, 3n], ['a*', 5, 6n], ['x|', undefined, 2n], ['[A-Z]{3}', undefined, 17576n], ['(?<year>\\d{4})-\\d\\d', undefined, 1000000n], ['[a-z]+', undefined, Infinity], ['a^', undefined, null], ['\\bA', undefined, null], ['(?=a)a', undefined, null], ['(a)\\1', undefined, null], [undefined, 1, 1n + 0x110000n - 2048n - 4n]]) check(`文字 樣式 ${p} ${m ?? ''} 有幾個`, many(p, m) === want, String(many(p, m)))
  check('文字 樣式 UUID 至少有 2 的 63 次方個', many(UUID) >= 1n << 63n)
  check('文字 樣式 只寫 maxLength: 4 至少有 2 的 63 次方個，3 沒有', many(undefined, 4) >= 1n << 63n && many(undefined, 3) < 1n << 63n)
  let z = 7, wrong = null
  const rnd = () => (z = (z * 1103515245 + 12345) % 2147483648) / 2147483648, pick = a => a[Math.floor(rnd() * a.length)]
  const re = d => { const r = rnd(); if (d > 3 || r < 0.35) return pick(['a', 'b', 'c', '[ab]', '[^a]', '\\d', '.', '\\w', '[b-c]', '\\S']); if (r < 0.6) return re(d + 1) + re(d + 1); if (r < 0.75) return `(?:${re(d + 1)}|${re(d + 1)})`; return `(?:${re(d + 1)})${pick(['*', '+', '?', '{2}', '{1,2}', '{0,3}', '{2,}', '*?'])}` }
  const short = ['']; for (let i = 0; i < short.length; i++) if (short[i].length < 4) for (const c of 'abc1') short.push(short[i] + c)
  for (let i = 0; i < 400 && !wrong; i++) {
    const p = re(0), m = pick([undefined, 2, 3]), R = new RegExp(`^(?:${p})$`, 'u'), s = sigOf({ pattern: p, maxLength: m }), ok = w => R.test(w) && (m === undefined || [...w].length <= m), n = howMany([s], '1'), got = []
    for (const w of words([s], '1')) { got.push(w); if (got.length >= 200) break }
    if (short.some(w => fits(s, w) !== ok(w)) || got.some(w => !ok(w)) || new Set(got).size !== got.length || got.length !== (n < 200n ? Number(n) : 200)) wrong = { p, m, n: String(n), got: got.length }
  }
  check('文字 樣式 和 RegExp 相同', !wrong, wrong)
  // unit 只影響型別檢查，值照舊
  const kg = { unit: { kg: 1 } }, W = v => ({ literal: { type: 'integer', value: String(v), ...kg } }), wt = [noun('w', int(0, 5, kg), { initial: '0', ...sys }), op('load', [], ok(['w']), no()), cond('load', o('lt', N('w'), W(3))), eff('load', { w: o('add', N('w'), W(1)) })]
  tn('unit 不影響結論', [...wt, inv(o('lte', N('w'), W(3)))], 'holds')
  tn('unit 不影響反例', [...wt, inv(o('lte', N('w'), W(2)))], { v: 'fails', len: 3 })
}

// ═══ 合成的 Lifecycle（17 章 §2、§6、§8.1；D503 (3)、D564 (3)；packages/bedrock/docs/lifecycle/README.md「Composition」）═══
{
  const fsm = (initial, states, emits = {}) => ({ kind: 'fsm', id: 'm', initial, states: Object.fromEntries(Object.entries(states).map(([k, on]) => [k, on === 'final' ? { type: 'final' } : { on }])), emits })
  const comp = (key, members, x = {}) => ({ kind: 'lifecycle', data: { key, kind: 'composition', id: key, defs: Object.fromEntries(Object.entries(members).map(([k, m]) => [`D${k}`, m])), members: Object.fromEntries(Object.keys(members).map(k => [k, `D${k}`])), ...x } })
  const m = (member, ...states) => ({ state: { lifecycleId: 'c', member }, in: states }), to = (member, event, x = {}) => ({ member, event, ...x }), sub = (key, members, x) => { const { key: _, ...d } = comp(key, members, x).data; return d }
  const fire = (key, event, x = {}) => op(key, [], ok([], { events: [{ lifecycleId: 'c', event, whenUnavailable: 'no' }], ...x }), no())
  const inv = assert => claim({ kind: 'invariant', assert }), reach = assert => claim({ kind: 'reachability', assert }), never = (after, x) => claim({ kind: 'absence', after, never: x })
  // 變更集：進度 draft → review → merged，同步 clean ⇄ conflicted（外面發生）
  const progress = fsm('draft', { draft: { submit: 'review' }, review: { merge: 'merged' }, merged: 'final' }), sync = fsm('clean', { clean: { drift: 'conflicted' }, conflicted: { resolve: 'clean' } })
  const cs = comp('c', { progress, sync }, { events: { submit: [to('progress', 'submit')], merge: [to('progress', 'merge')], drift: [to('sync', 'drift')], resolve: [to('sync', 'resolve')] } })
  const flow = [cs, fire('submit', 'submit'), fire('merge', 'merge')], bad = never(L(true), all(hap('merge', 'ok'), m('sync', 'conflicted')))
  tn('合成 有衝突時不能 merge，條件讀別的 member', [...flow, cond('merge', m('sync', 'clean')), bad], 'holds')
  tn('合成 有衝突時不能 merge，忘了寫條件', [...flow, bad], { v: 'fails', len: 3 }) // submit、drift、merge
  tn('合成 merge 之後同步還會變', [...flow, cond('merge', m('sync', 'clean')), reach(all(m('progress', 'merged'), m('sync', 'conflicted')))], { v: 'holds', len: 3 })
  tn('合成 沒動到的 member 不變', [cs, fire('submit', 'submit'), fire('merge', 'merge'), op('drift', [], ok([], { events: [{ lifecycleId: 'c', event: 'drift' }, { lifecycleId: 'c', event: 'resolve' }] })), reach(m('sync', 'conflicted'))], 'fails') // 同一個結果先 drift 再 resolve，中間那一刻看不到
  tn('合成 member 寫成陣列', [...flow, claim({ kind: 'reachability', assert: { state: { lifecycleId: 'c', member: ['progress'] }, in: ['merged'] } })], { v: 'holds', len: 2 })
  // 相關先照整份算：主張只讀同步，只推進進度的操作也算
  {
    const c = new internals.Shape([...flow, inv(m('sync', 'clean', 'conflicted'))]).cone(claim({ kind: 'invariant', assert: m('sync', 'clean') }).data.expression.claims.c)
    check('合成 相關照整份 Lifecycle 算', c.ops.has('submit') && c.ops.has('merge') && c.lcs.has('c'), [...c.ops])
  }
  // 一個公開事件送到兩個 member：兩個都可用才可用，一起變
  const two = fsm('off', { off: { on: 'on' }, on: {} }), both = { both: [to('a', 'on'), to('b', 'on')], b: [to('b', 'on')] }, pair = comp('c', { a: two, b: two }, { events: { both: both.both } }), pair2 = comp('c', { a: two, b: two }, { events: both })
  const same = any(all(m('a', 'on'), m('b', 'on')), all(m('a', 'off'), m('b', 'off')))
  tn('合成 一個事件送兩個：一起變', [pair, fire('go', 'both'), inv(same)], 'holds')
  tn('合成 一個事件送兩個：環境事件也一起變', [pair, inv(same)], 'holds')
  tn('合成 一個事件送兩個：真的走得到', [pair, reach(all(m('a', 'on'), m('b', 'on')))], { v: 'holds', len: 1 })
  tn('合成 另外可以只動一個', [pair2, fire('go', 'both'), inv(same)], { v: 'fails', len: 1 })
  tn('合成 有一個不可用就整個不可用', [pair2, fire('go', 'both'), fire('one', 'b'), never(all(m('b', 'on'), m('a', 'off')), m('a', 'on'))], 'holds')
  tn('合成 不可用時換成 whenUnavailable', [pair2, fire('go', 'both'), fire('one', 'b'), claim({ kind: 'absence', after: all(m('b', 'on'), m('a', 'off')), never: hap('go', 'ok') })], 'holds')
  tn('合成 不可用時真的給出 whenUnavailable', [pair2, fire('go', 'both'), fire('one', 'b'), reach(all(hap('go', 'no'), m('a', 'off')))], { v: 'holds', len: 2 })
  // signal 經 routes 送到另一個 member
  const src = fsm('off', { off: { on: 'on' }, on: { off: 'off' } }, { lit: { target: 'on' } }), cnt = fsm('n0', { n0: { inc: 'n1' }, n1: { inc: 'n2' }, n2: {} })
  const wire = (x, routes = [{ from: { member: 'a', signal: 'lit' }, to: [to('n', 'inc', x)] }], more = {}) => comp('c', { a: src, n: cnt }, { events: { on: [to('a', 'on')], off: [to('a', 'off')], ...more }, routes })
  tn('合成 routes 送到：開一次加一次', [wire({ optional: true }), fire('on', 'on'), fire('off', 'off'), inv(any(m('a', 'off'), m('n', 'n1', 'n2')))], 'holds')
  tn('合成 routes 送到：開兩次是 2', [wire({ optional: true }), fire('on', 'on'), fire('off', 'off'), reach(m('n', 'n2'))], { v: 'holds', len: 3 })
  tn('合成 routes 送到：只有打開才送', [wire({ optional: true }), fire('on', 'on'), fire('off', 'off'), inv(any(m('a', 'on'), m('n', 'n0', 'n1')))], { v: 'fails', len: 4 }) // on、off、on 之後 n 是 2，再 off
  tn('合成 routes 選填的不可用就略過', [wire({ optional: true }), fire('on', 'on'), fire('off', 'off'), claim({ kind: 'recoverability', when: m('n', 'n2'), assert: m('a', 'on') })], 'holds') // 加滿之後照樣開得起來
  tn('合成 routes 必要的不可用：不合法', [wire({}), fire('on', 'on'), fire('off', 'off'), inv(L(true))], 'invalid') // 第三次打開時送不到
  // 兩個 routes 送給同一個 member：不去除重複，不合法
  tn('合成 routes 重複送：不合法', [wire({}, [{ from: { member: 'a', signal: 'lit' }, to: [to('n', 'inc', { optional: true })] }, { from: { member: 'a', signal: 'lit' }, to: [to('n', 'inc', { optional: true })] }]), fire('on', 'on'), inv(L(true))], 'invalid')
  tn('合成 公開事件送同一個 member 兩次：不合法', [comp('c', { a: src }, { events: { on: [to('a', 'on'), to('a', 'on')] } }), inv(L(true))], 'invalid')
  // a 打開時叫 b 打開、b 打開時叫 a 關掉、a 關掉時叫 b 關掉、b 關掉時叫 a 打開：停不下來
  const flip = fsm('off', { off: { on: 'on' }, on: { off: 'off' } }, { up: { target: 'on' }, down: { target: 'off' } }), r = (a, s, b, e) => ({ from: { member: a, signal: s }, to: [to(b, e, { optional: true })] })
  tn('合成 停不下來：不合法', [comp('c', { a: flip, b: flip }, { events: { go: [to('a', 'on')] }, routes: [r('a', 'up', 'b', 'on'), r('b', 'up', 'a', 'off'), r('a', 'down', 'b', 'off'), r('b', 'down', 'a', 'on')] }), inv(L(true))], 'invalid')
  tn('合成 繞一圈會停', [comp('c', { a: flip, b: flip }, { events: { go: [to('a', 'on')] }, routes: [r('a', 'up', 'b', 'on'), r('b', 'up', 'a', 'off')] }), fire('go', 'go'), claim({ kind: 'reachability', assert: all(m('a', 'on'), m('b', 'off')) })], 'fails') // a 開、b 開、a 關，中間那一刻看不到
  tn('合成 繞一圈會停，第二次停在一半', [comp('c', { a: flip, b: flip }, { events: { go: [to('a', 'on')] }, routes: [r('a', 'up', 'b', 'on'), r('b', 'up', 'a', 'off')] }), fire('go', 'go'), inv(m('a', 'off'))], { v: 'fails', len: 2 }) // 第二次 b 已經開了，選填的略過，沒有人叫 a 關掉
  tn('合成 繞一圈會停，b 留在開', [comp('c', { a: flip, b: flip }, { events: { go: [to('a', 'on')] }, routes: [r('a', 'up', 'b', 'on'), r('b', 'up', 'a', 'off')] }), fire('go', 'go'), reach(m('b', 'on'))], { v: 'holds', len: 1 })
  // 同一批都看這批開始前的快照：a、b 一起打開，第二批互相叫對方關掉，兩個都關
  tn('合成 同一批看同一份快照', [comp('c', { a: flip, b: flip }, { events: { go: [to('a', 'on'), to('b', 'on')] }, routes: [r('a', 'up', 'b', 'off'), r('b', 'up', 'a', 'off')] }), fire('go', 'go'), inv(all(m('a', 'off'), m('b', 'off')))], 'holds')
  // final 閘門：finalMembers 都結束之後，沒列的 member 也不能再動
  const job = fsm('run', { run: { end: 'done' }, done: 'final' }), gate = x => comp('c', { a: job, b: two }, { events: { end: [to('a', 'end')], b: [to('b', 'on')] }, ...x }), late = never(all(m('a', 'done'), m('b', 'off')), m('b', 'on'))
  tn('合成 結束之後不收公開事件', [gate({ finalMembers: ['a'] }), fire('end', 'end'), fire('b', 'b'), late], 'holds')
  tn('合成 結束之後環境事件也沒有', [gate({ finalMembers: ['a'] }), late], 'holds')
  tn('合成 沒寫 finalMembers 就不會結束', [gate({}), fire('end', 'end'), fire('b', 'b'), late], { v: 'fails', len: 2 })
  tn('合成 結束之前照樣能動', [gate({ finalMembers: ['a'] }), fire('end', 'end'), fire('b', 'b'), reach(all(m('a', 'done'), m('b', 'on')))], { v: 'holds', len: 2 })
  tn('合成 列兩個，都結束才算', [comp('c', { a: job, b: job, d: two }, { finalMembers: ['a', 'b'], events: { a: [to('a', 'end')], b: [to('b', 'end')], d: [to('d', 'on')] } }), never(m('a', 'done'), m('d', 'on'))], { v: 'fails', len: 2 })
  // 同一次裡已經都結束了，routes 還是先跑完：a 結束時叫 b 打開
  const jobS = fsm('run', { run: { end: 'done' }, done: 'final' }, { over: { target: 'done' } })
  tn('合成 結束的那一次 routes 照樣跑完', [comp('c', { a: jobS, b: two }, { finalMembers: ['a'], events: { end: [to('a', 'end')] }, routes: [{ from: { member: 'a', signal: 'over' }, to: [to('b', 'on')] }] }), fire('end', 'end'), inv(any(m('a', 'run'), m('b', 'on')))], 'holds')
  // 包一層：裡面兩件都做完才送完成 signal，外面的 ship 才從 wait 變 sent。先做的那一件不會觸發
  const box = sub('box', { x: job, y: job }, { finalMembers: ['x', 'y'], events: { x: [to('x', 'end')], y: [to('y', 'end')] }, emits: { packed: { final: true } } }), ship = fsm('wait', { wait: { send: 'sent' }, sent: {} })
  const parcel = comp('c', { box, ship }, { events: { x: [to('box', 'x')], y: [to('box', 'y')] }, routes: [{ from: { member: 'box', signal: 'packed' }, to: [to('ship', 'send')] }] }), px = [parcel, fire('x', 'x'), fire('y', 'y')]
  tn('合成 完成 signal：都做完才送', [...px, inv(any(all(m('box.x', 'done'), m('box.y', 'done'), m('ship', 'sent')), all(m('ship', 'wait'), not(all(m('box.x', 'done'), m('box.y', 'done'))))))], 'holds')
  tn('合成 完成 signal：走得到', [...px, reach(m('ship', 'sent'))], { v: 'holds', len: 2 })
  tn('合成 完成 signal：路徑寫成陣列', [...px, reach({ state: { lifecycleId: 'c', member: ['box', 'y'] }, in: ['done'] })], { v: 'holds', len: 1 })
  // 同一個宣告給兩個 member：各有各的狀態；裡面的同名宣告遮住外面的
  tn('合成 同一個宣告兩個 member 各自一份', [{ kind: 'lifecycle', data: { key: 'c', kind: 'composition', id: 'c', defs: { T: two }, members: { a: 'T', b: 'T' }, events: { a: [to('a', 'on')], b: [to('b', 'on')] } } }, fire('go', 'a'), inv(m('b', 'off'))], { v: 'fails', len: 1 }) // b 是環境事件
  tn('合成 裡面的宣告遮住外面同名的', [{ kind: 'lifecycle', data: { key: 'c', kind: 'composition', id: 'c', defs: { T: two, I: { kind: 'composition', id: 'i', defs: { T: job }, members: { t: 'T' }, events: { end: [to('t', 'end')] } } }, members: { a: 'T', i: 'I' }, events: { end: [to('i', 'end')] } } }, reach(m('i.t', 'done'))], { v: 'holds', len: 1 })
  // 沒有用到的宣告寫錯也是不合法
  tn('合成 沒用到的宣告也檢查', [{ kind: 'lifecycle', data: { key: 'c', kind: 'composition', id: 'c', defs: { T: two, U: { kind: 'composition', id: 'u', defs: { T: two }, members: { a: 'T' }, events: { go: [to('a', 'on'), to('a', 'on')] } } }, members: { a: 'T' }, events: { a: [to('a', 'on')] } } }, inv(L(true))], 'invalid')
  // 條件能讀哪些 member（D503 (3)）：送得到的不能，沿選填的 routes 送得到的也不能，creates 的整份不能；effect 可以，讀到的是之前的
  const reads = (c, x) => [c, fire('on', 'on'), cond('on', x), inv(L(true))]
  tn('合成 條件讀自己會改的 member', reads(wire({ optional: true }), m('a', 'off')), 'invalid')
  tn('合成 條件讀沿 routes 送得到的 member', reads(wire({ optional: true }), m('n', 'n0')), 'invalid')
  tn('合成 條件讀送不到的 member', [wire({ optional: true }), fire('off', 'off'), cond('off', m('n', 'n0')), inv(L(true))], 'holds') // 關掉不送 signal
  tn('合成 條件讀 creates 建立的那一份', [pair, op('mk', [], ok([], { creates: 'c' }), no()), cond('mk', m('a', 'off')), inv(L(true))], 'invalid')
  tn('合成 effect 讀到的是之前的狀態', [pair, noun('was', B, { initial: false, per: { lifecycleId: 'c' } }), op('go', [], ok(['was'], { events: [{ lifecycleId: 'c', event: 'both', whenUnavailable: 'no' }] }), no()), eff('go', { was: If0(m('a', 'on')) }), inv(not(N('was')))], 'holds')
  // creates：每一個 member 都從起始狀態開始；另一份已經動過也一樣
  const made = [pair, op('mk', [], ok([], { creates: 'c' })), fire('go', 'both')]
  tn('合成 creates 之後從起始狀態開始', [...made, claim({ kind: 'reachability', assert: all(m('a', 'on'), m('b', 'on')) })], { v: 'holds', len: 2 })
  tn('合成 creates 每一份各自走，不會只動一個', [...made, inv(same)], 'holds') // 別的主體和這一個沒有關係，放一個就夠
  // 保證：一直可以做、保證會做，最後兩個都打開
  tn('合成 保證會做：最後都打開', [pair, fire('go', 'both'), must('go', { each: [{ lifecycleId: 'c' }] }), claim({ kind: 'eventually', assert: m('b', 'on') })], 'holds')
  tn('合成 沒有保證：不一定', [pair, fire('go', 'both'), claim({ kind: 'eventually', assert: m('b', 'on') })], 'fails')
  // 回不去的：merged 之後同步還能變，進度不能
  tn('合成 進度回不去', [...flow, claim({ kind: 'recoverability', when: m('progress', 'merged'), assert: m('progress', 'draft') })], { v: 'fails', len: 2 })
  tn('合成 同步回得去', [...flow, claim({ kind: 'recoverability', when: m('sync', 'conflicted'), assert: m('sync', 'clean') })], 'holds')
}

// ═══ 引用另一個 Predicate（17 章 §1.1、§5.1、§6）：和直接寫在那裡的意思完全一樣 ═══
{
  const P = (...ps) => rule({ expression: { predicates: Object.fromEntries(ps.map(([k, predicate]) => [k, { predicate }])) } }), R = predicate => ({ predicate }), sys = { per: 'system' }
  const f = noun('f', B, { initial: false, ...sys }), g = noun('g', B, { initial: false, ...sys }), set = (key, x) => [op(key, [], ok(Object.keys(x)), no()), eff(key, x)], by = (key, name) => rule({ anchors: [{ operationId: key, kind: 'condition', outcome: 'no', predicate: name }] })
  const on = set('on', { f: L(true) }), off = set('off', { f: L(false) }), gon = set('gon', { g: L(true) })
  // 主張整個就是一個引用；引用的引用；包在 not、any 裡
  tn('引用 整個 assert', [f, ...on, P(['no', not(N('f'))]), claim({ kind: 'invariant', assert: R('no') })], { v: 'fails', len: 1 })
  tn('引用 整個 never', [f, ...on, P(['yes', N('f')]), claim({ kind: 'absence', after: L(true), never: R('yes') })], { v: 'fails', len: 1 })
  tn('引用 三層', [f, g, ...on, ...gon, P(['a', N('f')], ['b', all(R('a'), N('g'))], ['c', not(R('b'))]), claim({ kind: 'invariant', assert: R('c') })], { v: 'fails', len: 2 })
  tn('引用 先寫用的、後寫被引用的', [f, g, ...on, ...gon, claim({ kind: 'invariant', assert: R('c') }), P(['c', not(R('b'))]), P(['b', all(N('f'), N('g'))])], { v: 'fails', len: 2 })
  tn('引用 同一個用兩次', [f, ...on, P(['a', N('f')]), claim({ kind: 'invariant', assert: any(R('a'), not(R('a'))) })], 'holds')
  // 條件整個是引用；引用讀到的也相關，會改它的操作要一起放（§6 第 3 點）
  tn('引用 條件擋住', [f, g, ...gon, ...on, P(['open', N('g')], ['need', R('open')]), by('on', 'need'), claim({ kind: 'absence', after: N('f'), never: not(N('g')) })], 'holds')
  tn('引用 條件讀到的名詞有別的操作會改', [f, g, ...gon, ...on, P(['open', N('g')], ['need', R('open')]), by('on', 'need'), claim({ kind: 'reachability', assert: N('f') })], { v: 'holds', len: 2 })
  tn('引用 條件讀到的沒有人會改', [f, g, ...on, P(['open', N('g')], ['need', R('open')]), by('on', 'need'), claim({ kind: 'reachability', assert: N('f') })], 'fails')
  // 兩個操作共用一個，參數蓋過存下來的值：同一個 Predicate 在 setG(g) 裡讀到的是傳進來的，在 on 裡讀到的是存著的（§1.1）
  const shared = [f, g, ...on, op('setG', ['g'], ok(['g']), no()), eff('setG', { g: N('g') }), P(['open', N('g')]), by('on', 'open')]
  tn('引用 參數蓋過存下來的：讀傳進來的', [...shared, by('setG', 'open'), claim({ kind: 'absence', after: N('g'), never: not(N('g')) })], 'holds') // 傳 true 才進得去，所以改不回 false
  tn('引用 沒有蓋過的照舊讀存下來的', [...shared, by('setG', 'open'), claim({ kind: 'reachability', assert: all(N('f'), N('g')) })], { v: 'holds', len: 2 })
  tn('引用 沒有蓋過的照舊讀存下來的：沒開過', [...shared, by('setG', 'open'), claim({ kind: 'invariant', assert: any(not(N('f')), N('g')) })], 'holds')
  // for 的名詞在引用裡讀到的是主張的那一個值
  const ids = noun('xs', list('id', { id: E('A', 'B'), k: B }), { initial: [], ...sys }), who = noun('who', E('A', 'B')), put = [op('put', ['who'], ok(['xs']), no()), eff('put', { xs: add({ id: N('who'), k: L(true) }) }), P(['in', has('xs', 'id', N('who'))], ['new', not(R('in'))]), by('put', 'new')]
  tn('引用 裡面讀 for 的值', [ids, who, ...put, claim({ kind: 'reachability', for: ['who'], assert: R('in') })], { v: 'holds', len: 1 }, { size: 2 })
  tn('引用 裡面讀 for 的值，兩個都要問', [ids, who, ...put, cond('put', eq(N('who'), { literal: { type: 'enum', value: 'A' } })), claim({ kind: 'reachability', for: ['who'], assert: R('in') })], 'fails', { size: 2 })
  // 量詞裡引用只讀整個系統的；裡面的量詞用同一個代號也不會搞混（D556）
  tn('引用 寫在量詞裡，裡面用同一個代號', [ids, who, ...put, P(['any', some('xs', eq(F('id'), { literal: { type: 'enum', value: 'A' } }))]), claim({ kind: 'invariant', assert: not(some('xs', all(R('any'), eq(F('id'), { literal: { type: 'enum', value: 'B' } })))) })], { v: 'fails', len: 2 }, { size: 2 })
  // 沒有值：前面已經決定的照樣是確定，沒有決定的是不知道（§1.5），隔著引用也一樣
  const cv = noun('cv', opt(E('x', 'y')), { initial: null, ...sys }), dv = noun('dv', E('x', 'y'), { initial: 'x', ...sys })
  tn('引用 裡面先問有沒有值', [cv, dv, P(['same', all(o('isPresent', N('cv')), eq(N('cv'), N('dv')))]), claim({ kind: 'invariant', assert: not(R('same')) })], 'holds')
  tn('引用 裡面沒有先問', [cv, dv, P(['same', eq(N('cv'), N('dv'))]), claim({ kind: 'invariant', assert: not(R('same')) })], 'unfinished')
  tn('引用 外面先決定了', [cv, dv, P(['same', eq(N('cv'), N('dv'))]), claim({ kind: 'invariant', assert: any(not(o('isPresent', N('cv'))), R('same')) })], 'holds')
  // 門檻藏在引用裡（§5.1「碰得到門檻才算數」）
  const log = noun('log', list(undefined, { k: B }), { initial: [], ...sys }), wr = [op('wr', [], ok(['log'])), eff('wr', { log: add({ k: L(true) }) })]
  tn('引用 裡面的門檻碰不到', [log, ...wr, P(['few', o('lte', count('log'), L(5))]), claim({ kind: 'invariant', assert: R('few') })], 'unfinished', { size: 2 })
  tn('引用 裡面的門檻碰得到', [log, ...wr, P(['few', o('lte', count('log'), L(5))]), claim({ kind: 'invariant', assert: R('few') })], { v: 'fails', len: 6 }, { size: 6 })
  // 主體個數的門檻也一樣：開過幾個，放 2 個時數不到 3
  const many = [lc('c', 's0', { s0: { open: 's1' }, s1: {} }), noun('n', int(0), { initial: '0', ...sys }), op('open', [], ok(['n'], { events: [{ lifecycleId: 'c', event: 'open', whenUnavailable: 'no' }] }), no()), eff('open', { n: o('add', N('n'), L(1)) }), P(['few', o('lte', N('n'), L(3))])]
  tn('引用 裡面的門檻，主體不夠多', [...many, claim({ kind: 'invariant', assert: R('few') })], 'unfinished', { subjects: 2 })
  tn('引用 裡面的門檻，主體夠多', [...many, claim({ kind: 'invariant', assert: R('few') })], { v: 'fails', len: 4 }, { subjects: 4 })
  // 決策表的輸入是 Predicate，那個 Predicate 又引用別的
  const table = [f, g, ...gon, op('go', [], ok(['f']), no()), eff('go', { f: L(true) }), P(['open', N('g')], ['pass', R('open')]), rule({ anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'd', inputs: ['pass'], rules: [{ when: { pass: true }, then: { result: 'ok' } }, { when: { pass: false }, then: { result: 'no' } }] } })]
  tn('引用 決策表的輸入', [...table, claim({ kind: 'invariant', assert: any(not(N('f')), N('g')) })], 'holds')
  tn('引用 決策表的輸入，走得到', [...table, claim({ kind: 'reachability', assert: N('f') })], { v: 'holds', len: 2 })
  // after、until、when 裡
  tn('引用 until', [f, g, ...on, ...off, ...gon, P(['stop', N('g')], ['start', N('f')]), claim({ kind: 'absence', after: R('start'), until: R('stop'), never: not(R('start')) })], { v: 'fails', len: 2 })
  tn('引用 until 先停了', [f, g, ...on, ...off, ...gon, P(['stop', N('g')], ['start', N('f')]), by('off', 'stop'), claim({ kind: 'absence', after: R('start'), until: R('stop'), never: not(R('start')) })], 'holds')
  tn('引用 recoverability', [f, ...on, ...off, P(['up', N('f')]), claim({ kind: 'recoverability', when: R('up'), assert: not(R('up')) })], 'holds')
  tn('引用 recoverability 關不掉', [f, ...on, P(['up', N('f')]), claim({ kind: 'recoverability', when: R('up'), assert: not(R('up')) })], 'fails')
}

// ═══ 清單的欄位是 boolean（17 章 §7）═══
{
  const sys = { per: 'system' }, V = value => ({ literal: { type: 'enum', value } }), id = E('A', 'B'), w = noun('w', id), v = noun('v', B)
  const L0 = (rows, x = {}) => noun('ls', list('id', { id, k: B, ...x }), { initial: rows, ...sys }), at = eq(F('id'), N('w')), k = F('k')
  const inv = assert => claim({ kind: 'invariant', assert }), reach = assert => claim({ kind: 'reachability', assert }), r2 = { size: 2 }
  const put = [w, v, op('put', ['w', 'v'], ok(['ls']), no()), eff('put', { ls: add({ id: N('w'), k: N('v') }) }), cond('put', not(has('ls', 'id', N('w'))))], mark = [op('mark', ['w', 'v'], ok(['ls'])), eff('mark', { ls: change({ k: N('v') }, at) })]
  // 欄位直接當條件、eq、neq、和名詞比，都是同一件事
  for (const [n, yes] of [['直接讀', k], ['eq true', eq(k, L(true))], ['neq false', o('neq', k, L(false))], ['not eq false', not(eq(k, L(false)))]]) {
    tn(`欄位 boolean ${n}：傳進來的值`, [L0([]), ...put, inv(not(some('ls', yes)))], { v: 'fails', len: 1 }, r2)
    tn(`欄位 boolean ${n}：起始值`, [L0([{ id: 'A', k: false }]), w, inv(not(some('ls', yes)))], 'holds')
    tn(`欄位 boolean ${n}：改成 true`, [L0([{ id: 'A', k: false }]), w, v, ...mark, reach(some('ls', yes))], { v: 'holds', len: 1 }, r2)
    tn(`欄位 boolean ${n}：count`, [L0([{ id: 'A', k: true }, { id: 'B', k: false }]), w, inv(eq(count('ls', yes), L(1)))], 'holds', r2)
    tn(`欄位 boolean ${n}：remove`, [L0([{ id: 'A', k: true }, { id: 'B', k: false }]), w, op('rm', [], ok(['ls'])), eff('rm', { ls: remove(yes) }), inv(has('ls', 'id', V('B')))], 'holds', r2)
    tn(`欄位 boolean ${n}：remove 掉的`, [L0([{ id: 'A', k: true }, { id: 'B', k: false }]), w, op('rm', [], ok(['ls'])), eff('rm', { ls: remove(yes) }), inv(has('ls', 'id', V('A')))], { v: 'fails', len: 1 }, r2)
  }
  // 只改 where 選到的那一筆，另一筆不變；同一個操作裡讀的是改之前的
  const two = L0([{ id: 'A', k: false }, { id: 'B', k: false }]), flip = [op('flip', ['w'], ok(['ls'])), eff('flip', { ls: change({ k: { op: 'if', condition: k, then: L(false), else: L(true) } }, at) })]
  tn('欄位 boolean 一次只改一筆', [two, w, ...flip, reach({ op: 'forall', list: 'ls', as: 'r', holds: k })], { v: 'holds', len: 2 }, r2)
  tn('欄位 boolean 翻兩次回來', [two, w, ...flip, claim({ kind: 'recoverability', assert: not(some('ls', k)) })], 'holds', r2)
  tn('欄位 boolean 沒有 where 全部一起改', [two, w, op('all', [], ok(['ls'])), eff('all', { ls: change({ k: L(true) }) }), inv(any({ op: 'forall', list: 'ls', as: 'r', holds: k }, { op: 'forall', list: 'ls', as: 'r', holds: not(k) }))], 'holds', r2)
  // 兩個 boolean 欄位各自獨立，和名詞比
  const g = noun('g', B, { initial: true, ...sys })
  tn('欄位 boolean 兩個欄位不混', [L0([{ id: 'A', k: true, q: false }], { q: B }), w, inv(all(some('ls', k), not(some('ls', F('q')))))], 'holds')
  tn('欄位 boolean 和名詞比', [g, L0([{ id: 'A', k: false }]), w, op('off', [], ok(['g'])), eff('off', { g: L(false) }), inv(some('ls', o('neq', k, N('g'))))], { v: 'fails', len: 1 })
  // 選填的 boolean 欄位：沒有值拿去比是不知道，isPresent 才問得出來（§1.5）
  const some1 = x => [L0([{ id: 'A', k: null }], { k: opt(B) }), w, inv(x)]
  tn('欄位 boolean 沒有值：比是不知道', some1(not(some('ls', eq(k, L(true))))), 'unfinished')
  tn('欄位 boolean 沒有值：先問有沒有', some1(not(some('ls', all(o('isPresent', k), eq(k, L(true)))))), 'holds')
  tn('欄位 boolean false 不是沒有值', [L0([{ id: 'A', k: false }], { k: opt(B) }), w, inv(some('ls', o('isPresent', k)))], 'holds')
  // boolean 當識別欄位：最多兩筆，第三次一定重複
  const bid = [noun('bs', list('id', { id: B }), { initial: [], ...sys }), v, op('put', ['v'], ok(['bs']), no()), eff('put', { bs: add({ id: N('v') }) }), cond('put', not(has('bs', 'id', N('v'))))]
  tn('欄位 boolean 當識別欄位', [...bid, inv(o('lte', count('bs'), L(2)))], 'holds', { size: 3 })
  tn('欄位 boolean 當識別欄位，兩個都在', [...bid, reach(eq(count('bs'), L(2)))], { v: 'holds', len: 2 }, { size: 3 })
}

// ═══ 沒有識別欄位的清單（17 章 §7）═══
{
  const sys = { per: 'system' }, V = value => ({ literal: { type: 'enum', value } }), why = E('X', 'Y'), y = noun('y', why), log = (rows = [], x = {}, more = {}) => noun('log', { ...list(undefined, { why, k: B }), ...x }, { initial: rows, ...sys, ...more })
  const inv = assert => claim({ kind: 'invariant', assert }), reach = assert => claim({ kind: 'reachability', assert }), is = v => eq(F('why'), V(v)), wr = [y, op('wr', ['y'], ok(['log']), no()), eff('wr', { log: add({ why: N('y'), k: L(false) }) })]
  // 沒有識別欄位就沒有「識別值重複」：兩筆完全一樣也是兩筆，不會不合型別（§1.5）
  tn('沒有識別欄位 兩筆一樣還是兩筆', [log(), ...wr, reach(eq(count('log', is('X')), L(2)))], { v: 'holds', len: 2 }, { size: 3 })
  tn('沒有識別欄位 起始就有兩筆一樣', [log([{ why: 'X', k: false }, { why: 'X', k: false }]), inv(eq(count('log'), L(2)))], 'holds', { size: 2 })
  tn('沒有識別欄位 一樣的之後照常確定', [log(), ...wr, inv(o('lte', count('log', is('X')), L(1)))], { v: 'fails', len: 2 }, { size: 3 })
  tn('有識別欄位才會重複', [noun('log', list('why', { why, k: B }), { initial: [], ...sys }), ...wr, inv(o('lte', count('log', is('X')), L(1)))], 'unfinished', { size: 3 })
  // 改和刪都是 where 選到的每一筆
  const twin = [{ why: 'X', k: false }, { why: 'X', k: false }, { why: 'Y', k: false }]
  tn('沒有識別欄位 change 一樣的一起改', [log(twin), op('ch', [], ok(['log'])), eff('ch', { log: change({ k: L(true) }, is('X')) }), inv(o('neq', count('log', F('k')), L(1)))], 'holds', { size: 3 })
  tn('沒有識別欄位 change 改到兩筆', [log(twin), op('ch', [], ok(['log'])), eff('ch', { log: change({ k: L(true) }, is('X')) }), reach(eq(count('log', F('k')), L(2)))], { v: 'holds', len: 1 }, { size: 3 })
  tn('沒有識別欄位 remove 一樣的一起刪', [log(twin), op('rm', [], ok(['log'])), eff('rm', { log: remove(is('X')) }), inv(any(eq(count('log'), L(3)), eq(count('log'), L(1))))], 'holds', { size: 3 })
  tn('沒有識別欄位 改成一樣的不會合起來', [log(twin), op('ch', [], ok(['log'])), eff('ch', { log: change({ why: V('Y') }) }), inv(eq(count('log'), L(3)))], 'holds', { size: 3 })
  // 只會長的紀錄：不寫 sum、count 也看得到先後
  tn('沒有識別欄位 寫進去的不會不見', [log(), ...wr, claim({ kind: 'absence', after: some('log', is('X')), never: not(some('log', is('X'))) })], { v: 'holds', limits: ['size'] }, { size: 2 })
  tn('沒有識別欄位 門檻碰不到', [log(), ...wr, inv(o('lte', count('log'), L(4)))], 'unfinished', { size: 2 })
  tn('沒有識別欄位 門檻，剛好到又加得下才算', [log(), ...wr, cond('wr', o('lt', count('log'), L(2))), inv(o('lte', count('log'), L(2)))], 'holds', { size: 3 })
  // 型別自己寫的 maxItems 超出是不合型別（§1.5）；檢查的筆數擋下來的不是
  tn('沒有識別欄位 maxItems 超出是不知道', [log([], { maxItems: 1 }), ...wr, inv(o('lte', count('log'), L(1)))], 'unfinished', { size: 3 })
  // 整個系統一份、每一個主體一份
  const own = { per: { lifecycleId: 'c' } }, c = lc('c', 's0', { s0: { stop: 's1' }, s1: {} }), stop = op('stop', [], ok(['log'], { events: [{ lifecycleId: 'c', event: 'stop', whenUnavailable: 'no' }] }), no()), only1 = [c, log([], {}, own), stop, eff('stop', { log: add({ why: V('X'), k: L(true) }) })]
  tn('沒有識別欄位 每個主體一份：停一次一筆', [...only1, inv(eq(some('log'), st('c', 's1')))], 'holds', { size: 2 })
  tn('沒有識別欄位 每個主體一份：不會有兩筆', [...only1, inv(o('lte', count('log'), L(1)))], 'holds', { size: 2 })
  // ordered 沒有寫的，順序不同是同一個狀態；寫了 ordered，內容照樣問得到
  tn('沒有識別欄位 ordered', [log([], { ordered: true }), ...wr, reach(all(some('log', is('X')), some('log', is('Y'))))], { v: 'holds', len: 2 }, { size: 2 })
  // 欄位可以沒有值
  tn('沒有識別欄位 欄位沒有值', [noun('log', list(undefined, { why: opt(why) }), { initial: [{ why: null }], ...sys }), inv(not(some('log', o('isPresent', F('why')))))], 'holds')
  tn('沒有識別欄位 欄位沒有值，直接比', [noun('log', list(undefined, { why: opt(why) }), { initial: [{ why: null }], ...sys }), inv(not(some('log', is('X'))))], 'unfinished')
}

// ═══ 主張的 until 讀狀態、讀 member（17 章 §2、§7）═══
{
  const fsm = (initial, states) => ({ kind: 'fsm', id: 'm', initial, states: Object.fromEntries(Object.entries(states).map(([k, on]) => [k, { on }])) }), own = { per: { lifecycleId: 'c' } }
  // 訂單：開著 ⇄ 暫停，另外記錄有沒有被改過。單一的和合成的各問一次，意思要相同
  const flat = lc('c', 'open', { open: { pause: 'held' }, held: { resume: 'open' } }), whole = { kind: 'lifecycle', data: { key: 'c', kind: 'composition', id: 'c', defs: { P: fsm('open', { open: { pause: 'held' }, held: { resume: 'open' } }), Q: fsm('q0', { q0: { tick: 'q1' }, q1: {} }) }, members: { p: 'P', q: 'Q' }, events: { pause: [{ member: 'p', event: 'pause' }], resume: [{ member: 'p', event: 'resume' }], tick: [{ member: 'q', event: 'tick' }] } } }
  const fire = key => op(key, [], ok([], { events: [{ lifecycleId: 'c', event: key, whenUnavailable: 'no' }] }), no()), e = noun('e', B, { initial: false, ...own }), edit = [e, op('edit', [], ok(['e']), no()), eff('edit', { e: L(true) })], ab = (after, until, never) => claim({ kind: 'absence', after, until, never })
  for (const [n, life, s] of [['單一', flat, (...x) => st('c', ...x)], ['member', whole, (...x) => ({ state: { lifecycleId: 'c', member: 'p' }, in: x })], ['member 寫成陣列', whole, (...x) => ({ state: { lifecycleId: 'c', member: ['p'] }, in: x })]]) {
    const b = [life, fire('pause'), fire('resume'), ...edit], held = s('held'), open = s('open')
    tn(`until 讀狀態 ${n}：停了就不看`, [...b, cond('edit', held), ab(hap('resume', 'ok'), held, all(hap('edit', 'ok'), open))], 'holds') // 開著時改不了；一暫停就不看
    tn(`until 讀狀態 ${n}：沒有條件就會違反`, [...b, ab(hap('resume', 'ok'), held, hap('edit', 'ok'))], { v: 'fails', len: 3 }) // pause、resume、edit
    tn(`until 讀狀態 ${n}：成立的那一步已經不算`, [...b, ab(open, held, hap('pause', 'ok'))], 'holds') // pause 的那一刻就已經 held
    tn(`until 讀狀態 ${n}：不寫 until 就算`, [...b, claim({ kind: 'absence', after: open, never: hap('pause', 'ok') })], { v: 'fails', len: 1 })
    tn(`until 讀狀態 ${n}：after 的當下不看 until`, [...b, ab(open, open, N('e'))], { v: 'fails', len: 1 }) // edit 之後 open：那一刻 until 成立，不算；但同一刻 after 又成立、e 是 true
    tn(`until 讀狀態 ${n}：停了之後再符合 after 重新看`, [...b, ab(hap('resume', 'ok'), held, hap('resume', 'no'))], { v: 'fails', len: 3 }) // pause、resume、resume 不通過
    tn(`until 讀狀態 ${n}：一直沒有停`, [life, fire('pause'), ...edit, ab(held, open, N('e'))], { v: 'fails', len: 2 })
    tn(`until 讀狀態 ${n}：not、any 裡`, [...b, cond('edit', held), ab(hap('resume', 'ok'), any(not(open), hap('pause')), hap('edit', 'ok'))], 'holds')
  }
  // 別的 member 動了，不算停；兩個 member 一起問
  const q = (...x) => ({ state: { lifecycleId: 'c', member: 'q' }, in: x }), p = (...x) => ({ state: { lifecycleId: 'c', member: 'p' }, in: x }), b = [whole, fire('pause'), fire('resume'), fire('tick'), ...edit]
  tn('until 讀 member：別的 member 動了不算停', [...b, ab(hap('pause', 'ok'), p('open'), q('q1'))], { v: 'fails', len: 2 })
  tn('until 讀 member：讀的就是停的那一個', [...b, ab(hap('pause', 'ok'), q('q1'), hap('tick', 'ok'))], 'holds')
  tn('until 讀 member：停了之後不看', [...b, ab(hap('tick', 'ok'), any(p('held')), p('held'))], { v: 'fails', len: 2 }) // pause、tick：tick 的那一刻就已經 held，當下就看 never
  // 環境事件也會讓它停
  tn('until 讀狀態：環境事件停下來', [lc('c', 'open', { open: { close: 'shut' }, shut: {} }), ...edit, cond('edit', st('c', 'shut')), ab(L(true), st('c', 'shut'), N('e'))], { v: 'fails', len: 2 }) // close 之後 after 又成立，edit 之後 until 成立不算，但 after 同時成立、e 是 true
  tn('until 讀狀態：環境事件停下來，after 只有一開始', [lc('c', 'open', { open: { close: 'shut' }, shut: {} }), ...edit, cond('edit', st('c', 'shut')), ab(st('c', 'open'), st('c', 'shut'), N('e'))], 'holds')
  // until 不知道：可能還沒停，不能說成立；也不能拿來當確定的反例（§5.3）
  const z = noun('z', opt(B), { initial: null, ...own }), dk = eq(N('z'), L(true))
  tn('until 不知道：確定的反例不算', [flat, z, fire('pause'), fire('resume'), ...edit, ab(st('c', 'open'), any(st('c', 'held'), dk), hap('edit', 'ok'))], 'unfinished')
  // pause 的那一刻 until 確定成立；可是還在 open 時 until 不知道，看到了就不說成立（D570 (5)）
  tn('until 不知道：never 碰不到也不說成立', [flat, z, fire('pause'), fire('resume'), ab(st('c', 'open'), any(st('c', 'held'), dk), hap('pause', 'ok'))], 'unfinished')
  // 只有 until 的 with 讀到的參數也要每一個值都試（§5.1）：傳 B 的那一次沒有停
  tn('until 讀 with：參數每一個值都試', [noun('w', E('A', 'B')), noun('f', B, { initial: false, per: 'system' }), op('go', [], ok(['f'])), eff('go', { f: L(true) }), op('stop', ['w'], ok()), ab(N('f'), hap('stop', undefined, { w: { literal: { type: 'enum', value: 'A' } } }), hap('stop'))], { v: 'fails', len: 2 })
  // 只算主張說的那一個主體的狀態
  tn('until 讀狀態：兩個主體各看各的', [flat, fire('pause'), fire('resume'), ...edit, cond('edit', st('c', 'held')), ab(hap('resume', 'ok'), st('c', 'held'), hap('edit', 'ok'))], 'holds', { subjects: 2 })
}

// ═══ 候選值：算得出來的門檻、一個接一個比的（17 章 §5.1，D566）═══
// 不給 wide、numbers，試的值由驗算自己挑。答案都是直接找得到反例
{
  const sys = { per: 'system' }, inv = assert => claim({ kind: 'invariant', assert }), on = noun('on', B, { initial: false, ...sys }), never = inv(not(N('on'))), free = { wide: undefined }, hour = { wide: undefined, tickSeconds: 3600 }
  const fire = (ps, g) => [on, op('go', ps, ok(['on']), no()), eff('go', { on: L(true) }), cond('go', g)], plus = (a, b) => o('add', a, b), gt = (a, b) => o('gt', a, b), lt = (a, b) => o('lt', a, b), P = (ks, t = int(0)) => ks.map(k => noun(k, t))
  const f = (name, batch, len = 1, r = free) => tn(`候選值 ${name}`, batch, { v: 'fails', len }, r), c70 = plus(L(30), L(40)), now = noun('now', I, { outside: 'increasing' })
  f('q = 30 + 40', [...P(['q']), ...fire(['q'], eq(N('q'), c70)), never])
  f('q = 100 - 30 - 1', [...P(['q']), ...fire(['q'], eq(N('q'), o('sub', L(100), L(30), L(1)))), never])
  f('q > 設定 + 10，又小於設定 + 12', [...P(['q']), noun('k', int(0), { initial: '50', ...sys }), ...fire(['q'], all(gt(N('q'), plus(N('k'), L(10))), lt(N('q'), plus(N('k'), L(12))))), never])
  f('q = 公式', [...P(['q']), rule({ expression: { formulas: { f: { expression: c70 } } } }), ...fire(['q'], eq(N('q'), { formula: 'f' })), never])
  f('a - b > 17，b 至少 10', [...P(['a']), noun('b', int(10)), ...fire(['a', 'b'], gt(o('sub', N('a'), N('b')), L(17))), never])
  f('0 到 500 裡的 70', [...P(['q'], int(0, 500)), ...fire(['q'], eq(N('q'), c70)), never])
  // 存進清單之後才比
  const row = [noun('xs', list('id', { id: T, a: int(0), b: int(0) }), { initial: [], ...sys }), noun('y', T), ...P(['a', 'b']), op('put', ['a', 'b'], ok(['xs'], { choices: [{ noun: 'y', fresh: true }] })), eff('put', { xs: add({ id: N('y'), a: N('a'), b: N('b') }) })]
  f('清單的欄位 = 30 + 40', [...row, inv(not(some('xs', eq(F('a'), c70))))], 1, { ...free, size: 1 })
  f('清單的兩個欄位差 17 以上', [...row.map(b => b.data.key === 'b' ? noun('b', int(10, 14)) : b), inv(not(some('xs', gt(o('sub', F('a'), F('b')), L(17)))))], 1, { ...free, size: 1 })
  f('存進去的時候加過 5', [...P(['q']), noun('v', int(0), { initial: '0', ...sys }), op('set', ['q'], ok(['v'])), eff('set', { v: plus(N('q'), L(5)) }), inv(o('neq', N('v'), c70))])
  // with、for、fixed、fresh
  f('with q = 30 + 40', [...P(['q']), op('go', ['q'], ok()), inv(not(hap('go', 'ok', { q: c70 })))])
  f('for 的 q', [...P(['q']), claim({ kind: 'invariant', for: ['q'], assert: o('neq', N('q'), c70) })], 0)
  f('fixed k = 30 + 40', [noun('k', int(0), { outside: 'fixed', ...sys }), inv(o('neq', N('k'), c70))], 0)
  f('free k = 30 + 40', [noun('k', int(0), { outside: 'free', ...sys }), inv(o('neq', N('k'), c70))], 0)
  f('fresh 的整數 > 30 + 40', [noun('n', int(1)), noun('ns', list('id', { id: int(1) }), { initial: [], ...sys }), op('mk', [], ok(['ns'], { choices: [{ noun: 'n', fresh: true }] })), eff('mk', { ns: add({ id: N('n') }) }), inv(not(some('ns', gt(F('id'), c70))))], 1, { ...free, size: 1 })
  f('挑的值 > 30 + 40', [noun('n', int(1)), noun('v', int(0), { initial: '0', ...sys }), op('mk', [], ok(['v'], { choices: [{ noun: 'n' }] })), eff('mk', { v: N('n') }), inv(o('lte', N('v'), c70))])
  // 一個接一個比：往上、往下、隔一個
  f('a > 2、b > a、c > b', [...P(['a', 'b', 'e']), ...fire(['a', 'b', 'e'], all(gt(N('a'), L(2)), gt(N('b'), N('a')), gt(N('e'), N('b')))), never])
  const line = ['a', 'b', 'e', 'g'], up4 = all(gt(N('a'), L(2)), ...line.slice(1).map((x, i) => gt(N(x), N(line[i])))), down4 = all(lt(N('a'), L(2)), ...line.slice(1).map((x, i) => lt(N(x), N(line[i]))))
  f('四個一個接一個，組合太多', [...P(line), ...fire(line, up4), never])
  f('四個一個接一個往下，組合太多', [...P(line, int()), ...fire(line, down4), never])
  f('3、5、7', [...P(['a', 'b', 'e']), ...fire(['a', 'b', 'e'], all(gt(N('a'), L(2)), gt(N('b'), plus(N('a'), L(1))), gt(N('e'), plus(N('b'), L(1))))), never])
  f('往下 c < 2、b < c、a < b', [...P(['a', 'b', 'e'], int()), ...fire(['a', 'b', 'e'], all(lt(N('e'), L(2)), lt(N('b'), N('e')), lt(N('a'), N('b')))), never])
  f('for 的三個值差很多，組合太多', [...P(['x', 'y', 'z'], int()), claim({ kind: 'invariant', for: ['x', 'y', 'z'], assert: not(all(gt(N('x'), L(19)), gt(o('sub', N('y'), N('x')), L(3)), o('gte', N('z'), N('y')))) })], 0)
  f('兩筆的同一個欄位差 30 以上', [...row.filter(b => !['b'].includes(b.data.key)).map(b => b.data.key === 'xs' ? noun('xs', list('id', { id: T, a: int(0) }), { initial: [], ...sys }) : b.data.key === 'put' ? op('put', ['a'], ok(['xs'], { choices: [{ noun: 'y', fresh: true }] })) : b.data.expression ? eff('put', { xs: add({ id: N('y'), a: N('a') }) }) : b), inv(not({ op: 'exists', list: 'xs', as: 'r', holds: { op: 'exists', list: 'xs', as: 's', holds: gt(o('sub', F('a', 'r'), F('a', 's')), plus(L(10), L(20))) } }))], 2, { ...free, size: 2 })
  f('甲1 a > 50、b > a + 10', [...P(['a', 'b']), ...fire(['a', 'b'], all(gt(N('a'), L(50)), gt(N('b'), plus(N('a'), L(10))))), never])
  const k = noun('k', int(0), { initial: '0', ...sys }), shut = noun('closed', B, { initial: false, ...sys })
  f('甲2 關帳之後 q > k + 10', [...P(['q']), k, shut, op('close', [], ok(['closed', 'k'])), eff('close', { closed: L(true), k: L(100) }), ...fire(['q'], N('closed')), cond('go', gt(N('q'), plus(N('k'), L(10)))), never], 2)
  // 時間點：t0 > 現在 + 1 小時、t1 > t0、t2 > t1；往回也一樣；沒有現在的
  const ts = ['t0', 't1', 't2'], chain = (cmp, first) => all(cmp(N('t0'), first), cmp(N('t1'), N('t0')), cmp(N('t2'), N('t1')))
  f('時間點 一個接一個', [now, ...P(ts, I), ...fire(ts, chain(gt, plus(N('now'), D('PT1H')))), never], 1, hour)
  f('時間點 往回', [now, ...P(ts, I), ...fire(ts, chain(lt, o('sub', N('now'), D('PT1H')))), never], 1, hour)
  f('時間點 fixed', [now, ...ts.map(x => noun(x, I, { outside: 'fixed', ...sys })), inv(not(chain(gt, plus(N('now'), D('PT1H')))))], 0, hour)
  f('時間點 差兩個期間', [now, ...P(ts.slice(0, 2), I), ...fire(ts.slice(0, 2), all(gt(N('t0'), plus(N('now'), D('PT5H'))), gt(N('t1'), plus(N('t0'), D('PT3H'))))), never], 1, hour)
}

// ═══ 只試了幾個值的，比較的兩邊都要看過，每一種結果都要選到過（17 章 §5.1，D566）═══
// 用 numbers 限定試的值，看的是結論的規則。看過是自由搭配：試過的每一個值（被條件擋掉的也算）去比走過的時刻的值
{
  const sys = { per: 'system' }, inv = assert => claim({ kind: 'invariant', assert }), reach = assert => claim({ kind: 'reachability', assert }), on = noun('on', B, { initial: false, ...sys }), never = inv(not(N('on'))), free = { wide: undefined }
  const fire = (ps, ...gs) => [on, op('go', ps, ok(['on']), no()), eff('go', { on: L(true) }), ...gs.map(g => cond('go', g))], plus = (a, b) => o('add', a, b), gt = (a, b) => o('gt', a, b), lt = (a, b) => o('lt', a, b), lte = (a, b) => o('lte', a, b), P = (ks, t = int(0)) => ks.map(k => noun(k, t))
  const u = (name, batch, want, numbers, r = {}) => { const a = tn(`兩邊都看過 ${name}`, batch, want, { ...free, ...(numbers ? { numbers } : {}), ...r }); if (a && want === 'unfinished') check(`兩邊都看過 ${name}：原因`, /碰不到門檻/.test(a.reason), a.reason); return a }
  const why = (a, re) => a && check(`兩邊都看過 原因寫的是哪一種：${re}`, re.test(a.reason), a.reason), SIDE = /只看過/, NEVER = /一次都沒有選到/
  // 甲1：a > 50 有 51，b > a + 10 有 0 和 11：各自都看過，合起來要 51 和 62，go 的 ok 一次都沒選到
  const base = [0, 1, 2, 9, 10, 11, 49, 50, 51, 52, 53], a1 = [...P(['a', 'b']), ...fire(['a', 'b'], all(gt(N('a'), L(50)), gt(N('b'), plus(N('a'), L(10))))), never]
  why(u('甲1 少了 62', a1, 'unfinished', { a: base, b: base }), NEVER)
  u('甲1 有 62', a1, { v: 'fails', len: 1 }, { a: base, b: [...base, 62] })
  // 甲2：k 是 0 時 q = 102 看過成立，可是那時還沒關帳
  const a2 = [...P(['q']), noun('k', int(0), { initial: '0', ...sys }), noun('closed', B, { initial: false, ...sys }), op('close', [], ok(['closed', 'k'])), eff('close', { closed: L(true), k: L(100) }), ...fire(['q'], N('closed'), gt(N('q'), plus(N('k'), L(10)))), never], q2 = [0, 1, 2, 9, 10, 11, 99, 100, 101, 102]
  why(u('甲2 少了 111', a2, 'unfinished', { q: q2 }), NEVER)
  u('甲2 有 111', a2, { v: 'fails', len: 2 }, { q: [...q2, 111] })
  // 乙1：101 被條件擋掉，存不進 qty；試過就算看過不成立
  const b1 = g => [...P(['q']), noun('qty', int(0), { initial: '0', ...sys }), op('set', ['q'], ok(['qty']), no()), eff('set', { qty: N('q') }), ...(g ? [cond('set', lte(N('q'), L(100)))] : []), inv(lte(N('qty'), L(100)))]
  u('乙1 條件擋得對', b1(true), 'holds')
  u('乙1 忘了寫條件', b1(false), { v: 'fails', len: 1 })
  why(u('乙1 忘了寫條件，沒試到 101', b1(false), 'unfinished', { q: [0, 50, 100] }), SIDE)
  u('乙1 條件擋得對，沒試到 101', b1(true), 'unfinished', { q: [0, 50, 100] })
  // 乙2：quota 是 0 時 used 只有 0；used = 4 是別的 quota 走到的，自由搭配就看過 4 ≤ 0 不成立
  const b2 = [noun('quota', int(0), { outside: 'fixed', ...sys }), noun('used', int(0), { initial: '0', ...sys }), op('take', [], ok(['used']), no()), eff('take', { used: plus(N('used'), L(1)) }), cond('take', lt(N('used'), N('quota'))), inv(lte(N('used'), N('quota')))]
  u('乙2 fixed 的上限擋得對', b2, 'holds', undefined, { max: { used: 4 } })
  // 會變的整數和只試了幾個值的比，照這一條：quota 只試 2，剛好相等過不算
  u('乙2 只試一個上限，相等過不算', b2, 'unfinished', { quota: [2] }, { max: { used: 4 } })
  // 會變的整數和只試了幾個值的比，兩條都要符合：這裡的，和 D564 (1) 的
  // used < quota + 1：quota 是 2 時 used 只到 2，是 10 時被上限擋在 4，兩邊從來沒有相等，也沒有不成立；自由搭配看過 4 < 2 + 1 不成立，可是 D564 的不符合
  u('兩條都要：只有這一條符合', [...b2.slice(0, -1), inv(lt(N('used'), plus(N('quota'), L(1))))], 'unfinished', { quota: [2, 10] }, { max: { used: 4 } })
  // 忘了寫條件：used 到 11 就錯，被上限 10 擋掉。11 是存進去之前試過的值，只看這一條會說成立。上限要從試過的最大的值算（10 + 2）
  for (const [w, set] of [['加 q', plus(N('used'), N('q'))], ['設成 q', N('q')]]) {
    const cap = [noun('quota', int(10), { outside: 'fixed', ...sys }), noun('used', int(0), { initial: '0', ...sys }), ...P(['q']), op('put', ['q'], ok(['used'])), eff('put', { used: set }), inv(lte(N('used'), N('quota')))], n = { quota: [10], q: [1, 2, 11] }
    u(`上限擋掉的不算看過，${w}`, cap, 'unfinished', n, { max: { used: 10 } })
    u(`上限夠大，${w}`, cap, { v: 'fails' }, n, { max: { used: 12 } })
  }
  // 丙：0 以上的值 c = 1、b = 0，a 沒有；三個比較各自看過
  const low = [0, 1, 2, 3, 4, 5], c1 = [...P(['a', 'b', 'e'], int()), ...fire(['a', 'b', 'e'], all(lt(N('e'), L(2)), lt(N('b'), N('e')), lt(N('a'), N('b')))), never]
  why(u('丙 少了 -1', c1, 'unfinished', { a: low, b: low, e: low }), NEVER)
  u('丙 有 -1', c1, { v: 'fails', len: 1 }, { a: [-1, ...low], b: low, e: low })
  // 3、5、7：只試到 6 時各自都看過
  const c3 = [...P(['a', 'b', 'e']), ...fire(['a', 'b', 'e'], all(gt(N('a'), L(2)), gt(N('b'), plus(N('a'), L(1))), gt(N('e'), plus(N('b'), L(1))))), never], six = [0, 1, 2, 3, 4, 5, 6]
  why(u('3、5、7 只試到 6', c3, 'unfinished', { a: six, b: six, e: six }), NEVER)
  u('3、5、7 試到 7', c3, { v: 'fails', len: 1 }, { a: six, b: six, e: [...six, 7] })
  // 前面的條件本來就永遠不成立：把 q > 5 當成不知道也選不到 ok，不受影響。q > 5 自己還是要兩邊都看過
  const off = noun('off', B, { initial: false, ...sys }), dead = [...P(['q']), off, ...fire(['q'], N('off'), gt(N('q'), L(5))), never]
  u('前面的條件永遠不成立', dead, 'holds', { q: [0, 9] })
  u('前面的條件寫在後面', [...P(['q']), off, ...fire(['q'], gt(N('q'), L(5)), N('off')), never], 'holds', { q: [0, 9] })
  why(u('前面的條件永遠不成立，後面的只看過一邊', dead, 'unfinished', { q: [0, 1] }), SIDE)
  // 寫在同一個 all 裡：從左往右看，前面的 off 已經決定了；寫在 q > 5 後面時，遇到不知道就是不知道（§1.5），可能選到
  u('同一個 all，永遠不成立的在前面', [...P(['q']), off, ...fire(['q'], all(N('off'), gt(N('q'), L(5)))), never], 'holds', { q: [0, 9] })
  why(u('同一個 all，永遠不成立的在後面', [...P(['q']), off, ...fire(['q'], all(gt(N('q'), L(5)), N('off'))), never], 'unfinished', { q: [0, 9] }), NEVER)
  // 只要有一個比較是別的東西決定的，選不到就是真的選不到：q > 5 而且 q ≤ 5
  why(u('兩個條件互相矛盾', [...P(['q']), ...fire(['q'], gt(N('q'), L(5)), lte(N('q'), L(5))), never], 'unfinished', { q: [0, 9] }), NEVER) // 都當成不知道時可能選到；規則看不出矛盾，寧可沒有查完
  // 只看成功的和有改東西的結果：第二個失敗被第一個擋掉，沒改東西時不用選到
  const two = x => [...P(['q']), on, noun('log', B, { initial: false, ...sys }), op('go', ['q'], ok(['on']), no(), { key: 'low', kind: 'failure', changes: x ? ['log'] : [] }), eff('go', { on: L(false) }), ...(x ? [eff('go', { log: L(true) }, 'low')] : []), cond('go', lte(N('q'), L(5))), cond('go', lte(N('q'), L(5)), 'low'), inv(not(any(N('on'), N('log'))))]
  u('沒改東西的失敗沒選到', two(false), 'holds', { q: [0, 9] })
  why(u('有改東西的失敗沒選到', two(true), 'unfinished', { q: [0, 9] }), NEVER)
  // 型別已經決定真假：每個名詞在型別範圍裡任取都只有一種結果
  const ty = (g, t = int(3)) => [...P(['a', 'b'], t), ...fire(['a', 'b'], g), never]
  u('型別決定：a 至少 3，a < 2', ty(lt(N('a'), L(2))), 'holds', { a: [3, 4], b: [3] })
  u('型別決定：a + b ≥ 0', [...P(['a', 'b']), off, ...fire(['a', 'b'], all(o('gte', plus(N('a'), N('b')), L(0)), N('off'))), never], 'holds', { a: [0, 1], b: [0, 1] })
  u('型別決定：a + b < 0，選不到是真的', ty(lt(plus(N('a'), N('b')), L(0))), 'holds', { a: [3, 4], b: [3] })
  u('型別沒有決定：a < 4', ty(lt(N('a'), L(4)), int(3)), 'unfinished', { a: [5], b: [3] })
  u('型別沒有決定：a - b ≥ 0', [...P(['a', 'b']), off, ...fire(['a', 'b'], all(o('gte', o('sub', N('a'), N('b')), L(0)), N('off'))), never], 'unfinished', { a: [1], b: [0] })
  // 存下來的看來源的型別：a 至少 2、old 至少 1、起始值 5，所以 old = 1 一定不成立
  const src = (x, init, want, more = [], set = N('a'), t = int(1)) => u(`來源的型別 ${x}`, [...P(['a'], int(2)), noun('old', t, { initial: init, ...sys }), op('keep', ['a'], ok(['old'])), eff('keep', { old: set }), ...more, inv(o('neq', N('old'), L(1)))], want, { a: [2, 3], z: [1, 4], k: [0, 1] })
  src('參數', '5', 'holds')
  src('起始值不是同一種', '1', { v: 'fails', len: 0 })
  src('存進去的是 a - 1', '5', { v: 'fails', len: 1 }, [], o('sub', N('a'), L(1)))
  src('存進去的是 a + 1', '5', 'holds', [], plus(N('a'), L(1)))
  src('if 的兩支', '5', 'holds', [on], { op: 'if', condition: N('on'), then: N('a'), else: L(7) })
  src('只看一層：來源讀到的 x 至少 0', '5', 'unfinished', [noun('x', int(0), { initial: '3', ...sys }), op('mv', ['a'], ok(['x'])), eff('mv', { x: N('a') }), op('cp', [], ok(['old'])), eff('cp', { old: N('x') })])
  src('只看一層：來源讀到的 x 至少 2', '5', 'holds', [noun('x', int(2), { initial: '3', ...sys }), op('mv', ['a'], ok(['x'])), eff('mv', { x: N('a') }), op('cp', [], ok(['old'])), eff('cp', { old: N('x') })])
  src('自己加減出來的照自己的', '5', 'unfinished', [op('inc', [], ok(['old']), no()), eff('inc', { old: plus(N('old'), L(3)) }), cond('inc', lt(N('old'), L(9)))]) // old 至少 1，1 沒有決定
  // 兩個來源要是同一種：0 或至少 10 都不等於 5，是同一種；大於 5 就不是
  const mix = x => [...P(['a'], int(10)), noun('v', int(0), { initial: '0', ...sys }), op('keep', ['a'], ok(['v'])), eff('keep', { v: N('a') }), inv(x)]
  u('來源的型別 兩邊都不等於 5', mix(o('neq', N('v'), L(5))), 'holds', { a: [10, 11] })
  u('來源的型別 一個大於 5 一個不是', mix(any(gt(N('v'), L(5)), lte(N('v'), L(5)))), 'holds', { a: [10, 11] }) // 兩邊都看過
  // 從同一個 q 存進兩個名詞，不是同一刻存的：來源不能互相抵消（due - born 不一定是 10）
  const apart = [...P(['q']), noun('born', int(0), { initial: '0', ...sys }), noun('due', int(0), { initial: '10', ...sys }), op('b', ['q'], ok(['born'])), eff('b', { born: N('q') }), op('d', ['q'], ok(['due'])), eff('d', { due: plus(N('q'), L(10)) }), inv(gt(N('due'), N('born')))]
  u('來源的型別 兩個名詞的來源各自任取', apart, 'unfinished', { q: [0, 1] })
  u('來源的型別 兩個名詞的來源各自任取，有試到', apart, { v: 'fails', len: 1 }, { q: [0, 10] })
  // free、fixed、沒寫起始值的，照自己的型別看：不是只有操作會改
  u('free 有起始值，沒有操作改', [noun('k', int(0), { outside: 'free', initial: '0', ...sys }), inv(lte(N('k'), L(5)))], 'unfinished', { k: [0, 1] })
  u('fixed 沒有來源', [noun('k', int(0), { outside: 'fixed', ...sys }), inv(lte(N('k'), L(5)))], 'unfinished', { k: [0, 1] })
  // 文字也看來源：old 是任何文字，存進去的只有兩碼數字，起始值是 00，不會是 a
  const code = { type: 'text', pattern: '[0-9]{2}' }, txt = (t, x) => [noun('w', t), noun('old', T, { initial: '00', ...sys }), op('keep', ['w'], ok(['old'])), eff('keep', { old: N('w') }), inv(o('neq', N('old'), L(x)))]
  u('來源的型別 文字', txt(code, 'a'), 'holds')
  u('來源的型別 文字，任何文字', txt(T, 'a'), { v: 'fails', len: 1 })
  u('來源的型別 清單的欄位', [...P(['a'], int(2)), noun('xs', list('id', { id: E('A', 'B'), qty: int(0) }), { initial: [{ id: 'A', qty: '5' }], ...sys }), op('put', ['a'], ok(['xs'])), eff('put', { xs: change({ qty: N('a') }) }), inv(not(some('xs', eq(F('qty'), L(1)))))], 'holds', { a: [2, 3] })
  // 兩筆的同一個欄位是兩個值，不能互相抵消；同一筆的才是同一個值
  const rows = [...P(['q']), noun('xs', list('id', { id: E('A', 'B'), qty: int(0) }), { initial: [], ...sys }), noun('w', E('A', 'B')), op('put', ['w', 'q'], ok(['xs']), no()), eff('put', { xs: add({ id: N('w'), qty: N('q') }) }), cond('put', not(has('xs', 'id', N('w'))))], both = x => inv(not({ op: 'exists', list: 'xs', as: 'r', holds: { op: 'exists', list: 'xs', as: 's', holds: x } }))
  u('兩筆的同一個欄位', [...rows, both(gt(o('sub', F('qty', 'r'), F('qty', 's')), L(9)))], 'unfinished', { q: [0, 5] }, { size: 2 })
  u('兩筆的同一個欄位，有試到', [...rows, both(gt(o('sub', F('qty', 'r'), F('qty', 's')), L(9)))], { v: 'fails', len: 2 }, { q: [0, 10] }, { size: 2 })
  u('同一筆的同一個欄位', [...rows, both(gt(o('sub', F('qty', 'r'), F('qty', 'r')), L(9)))], 'holds', { q: [0, 5] }, { size: 2 })
  // 量詞裡的清單一直是空的：沒有東西可以比；放得進東西就要看
  const xs = noun('xs', list('id', { id: E('A', 'B'), qty: int(0) }), { initial: [], ...sys }), w = noun('w', E('A', 'B')), ask = claim({ kind: 'invariant', for: ['q'], assert: not(some('xs', eq(F('qty'), N('q')))) })
  u('清單一直是空的', [...P(['q']), xs, ask], 'holds', { q: [0, 9] })
  u('清單放得進東西', [...P(['q']), xs, w, op('put', ['w'], ok(['xs']), no()), eff('put', { xs: add({ id: N('w'), qty: L(5) }) }), cond('put', not(some('xs'))), ask], 'unfinished', { q: [0, 9] })
  // 不符合 assume 的起點也算看過
  const k = noun('k', int(0), { outside: 'fixed', ...sys }), five = o('gte', N('k'), L(5))
  u('assume 擋掉的起點', [k, claim({ kind: 'invariant', assume: five, assert: five })], 'holds', { k: [0, 9] })
  u('assume 擋掉的起點，沒試過', [k, claim({ kind: 'invariant', assume: five, assert: five })], 'unfinished', { k: [6, 9] })
  // 看整個結果：不符合 assume 的起點，和只有從它們才走得到的時刻都不算。go 要 k > 100，只有不符合的起點選得到
  const far = [k, on, op('go', [], ok(['on']), no()), eff('go', { on: L(true) }), cond('go', gt(N('k'), L(100)))]
  why(u('assume 擋掉的起點選到了結果', [...far, claim({ kind: 'invariant', assume: lte(N('k'), L(100)), assert: not(N('on')) })], 'unfinished', { k: [0, 101] }), NEVER)
  // 走了一步之後才選到的也不算：k 是 101 時先 open 再 go
  why(u('assume 擋掉的起點，走一步才選到', [...far, noun('ready', B, { initial: false, ...sys }), op('open', [], ok(['ready'])), eff('open', { ready: L(true) }), cond('go', N('ready')), claim({ kind: 'invariant', assume: lte(N('k'), L(100)), assert: not(N('on')) })], 'unfinished', { k: [0, 101] }), NEVER)
  u('assume 沒有擋掉的起點選到了', [...far, claim({ kind: 'invariant', assume: lte(N('k'), L(101)), assert: any(not(N('on')), N('on')) })], 'holds', { k: [0, 101, 102] })
  // for 的一個值沒有任何起點符合 assume 時，那個值也算看過
  const q5 = o('gte', N('q'), L(5)), forQ = [...P(['q']), claim({ kind: 'invariant', for: ['q'], assume: q5, assert: q5 })]
  u('for 的值被 assume 擋掉也算看過', forQ, 'holds', { q: [0, 9] })
  u('for 的值都符合 assume', forQ, 'unfinished', { q: [6, 9] })
  // effect 只看改到相關名詞的
  const set = (x, c) => [...P(['q']), noun('m', B, { initial: false, ...sys }), noun('d', B, { initial: false, ...sys }), op('go', ['q'], ok(['m', 'd'])), eff('go', { m: { op: 'if', condition: gt(N('q'), L(5)), then: L(true), else: L(false) }, d: N('d') }), inv(not(N(x)))]
  u('effect 改到無關的', set('d'), 'holds', { q: [0, 1] })
  u('effect 改到有關的', set('m'), 'unfinished', { q: [0, 1] })
  u('effect 改到有關的，有試到', set('m'), { v: 'fails', len: 1 }, { q: [0, 9] })
  // 兩個存下來的也自由搭配：到期 = 建立 + 10，試過兩個建立時間就看過「建立 20、到期 10」
  const pair = [...P(['q']), noun('born', int(0), { initial: '0', ...sys }), noun('due', int(0), { initial: '10', ...sys }), op('mk', ['q'], ok(['born', 'due'])), eff('mk', { born: N('q'), due: plus(N('q'), L(10)) }), inv(gt(N('due'), N('born')))]
  u('兩個存下來的', pair, 'holds')
  u('兩個存下來的，只差一點點', pair, 'unfinished', { q: [0, 1] })
  // with、挑的值的限制、決策表的格子、環境事件的條件也看
  const w5 = [...P(['q']), op('go', ['q'], ok()), inv(not(hap('go', 'ok', { q: L(5) })))]
  u('with 沒試到 5', w5, 'unfinished', { q: [0, 1] })
  u('with 有 5', w5, { v: 'fails', len: 1 }, { q: [0, 5] })
  const pick = [noun('n', int(0)), noun('v', int(0), { initial: '9', ...sys }), op('mk', [], ok(['v'], { choices: [{ noun: 'n' }] })), eff('mk', { v: N('n') }), choice('mk', gt(N('n'), L(5))), inv(gt(N('v'), L(5)))]
  u('挑的值的限制', pick, 'holds', { n: [0, 9] })
  u('挑的值的限制，只看過一邊', pick, 'unfinished', { n: [8, 9] })
  const tb = [...P(['q']), on, op('go', ['q'], ok(['on']), no()), eff('go', { on: L(true) }), rule({ anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'd', inputs: ['q'], rules: [{ when: { q: { gt: '5' } }, then: { result: 'ok' } }, { when: { q: { lte: '5' } }, then: { result: 'no' } }] } }), never]
  u('決策表的格子', tb, 'unfinished', { q: [0, 1] })
  u('決策表的格子，有試到', tb, { v: 'fails', len: 1 }, { q: [0, 9] })
  const ev = [noun('k', int(0), { outside: 'free', ...sys }), { ...lc('job', 'wait', { wait: { tick: 'done' }, done: {} }) }, evCond('job', 'tick', gt(N('k'), L(5))), inv(st('job', 'wait'))].map(b => b.kind === 'lifecycle' ? { ...b, data: { ...b.data, ...sys } } : b)
  u('環境事件的條件', ev, 'unfinished', { k: [0, 1] })
  u('環境事件的條件，有試到', ev, { v: 'fails', len: 1 }, { k: [0, 9] })
  // 環境事件也看整個結果：a > 50 而且 b > a + 10，各自都看過，事件一次都沒有發生
  const evs = more => [...['a', 'b'].map(x => noun(x, int(0), { outside: 'free', ...sys })), noun('open', B, { initial: false, ...sys }), { ...lc('job', 'wait', { wait: { tick: 'done' }, done: {} }) }, evCond('job', 'tick', all(...more, gt(N('a'), L(50)), gt(N('b'), plus(N('a'), L(10))))), inv(st('job', 'wait'))].map(b => b.kind === 'lifecycle' ? { ...b, data: { ...b.data, ...sys } } : b), few = [0, 1, 11, 51, 52]
  why(u('環境事件一次都沒有發生', evs([]), 'unfinished', { a: few, b: few }), /一次都沒有發生/)
  u('環境事件發生過', evs([]), { v: 'fails', len: 1 }, { a: few, b: [...few, 62] })
  u('環境事件本來就不可能發生', evs([N('open')]), 'holds', { a: few, b: few })
  // 只觸發事件、只建立主體的失敗結果也要選到過
  const life = { ...lc('job', 'wait', { wait: { stop: 'done' }, done: {} }) }, trig = [...P(['q']), { ...life, data: { ...life.data, ...sys } }, op('go', ['q'], ok(), no(), { key: 'low', kind: 'failure', changes: [], events: [{ lifecycleId: 'job', event: 'stop', whenUnavailable: 'no' }] }), cond('go', lte(N('q'), L(5))), cond('go', lte(N('q'), L(5)), 'low'), inv(st('job', 'wait'))]
  why(u('只觸發事件的失敗沒選到', trig, 'unfinished', { q: [0, 9] }), NEVER)
  // fresh 因為重複而不能挑的候選值算試過：5 一開始就在清單裡
  const dup = xs => [noun('n', int(1)), noun('ns', list('id', { id: int(1) }), { initial: xs, ...sys }), op('mk', [], ok(['ns'], { choices: [{ noun: 'n', fresh: true }] }), no()), cond('mk', lt(count('ns'), L(2))), eff('mk', { ns: add({ id: N('n') }) }), op('t', ['n'], ok(), no()), cond('t', lt(N('n'), L(2))), inv(not(hap('mk', 'ok', { n: L(5) })))] // 只挑得到一次，試的值不會用完。t 比大小，編號就照數字處理，不照名字
  u('fresh 重複而不能挑的算試過', dup([{ id: '5' }]), 'holds', { n: [1, 2, 5] }, { size: 2, only: undefined })
  u('fresh 沒試過 5', dup([{ id: '5' }]), 'unfinished', { n: [1, 2] }, { size: 2, only: undefined })
  // reachability 不用：走得到就附走法
  u('reachability 走得到', [...P(['q']), ...fire(['q'], gt(N('q'), L(5))), reach(N('on'))], { v: 'holds', len: 1 }, { q: [9] })
  // free 有寫起始值，之後還是隨時會變
  const fr = [noun('k', int(0), { outside: 'free', initial: '0', ...sys }), inv(lte(N('k'), L(5)))]
  u('free 有起始值', fr, 'unfinished', { k: [0, 1] })
  u('free 有起始值，有試到', fr, { v: 'fails', len: 1 }, { k: [0, 9] })
  // 只和寫死的數比、每一段都有代表的參數不算只試了幾個值：q < 5 而且 q > 7 真的沒有
  u('每一段都有代表，選不到是真的', [...P(['q']), ...fire(['q'], lt(N('q'), L(5)), gt(N('q'), L(7))), never], 'holds')
  // 沒有只試了幾個值的東西：照舊
  u('全部試完', [noun('q', int(0, 9)), ...fire(['q'], gt(N('q'), L(9))), never], 'holds')
}

// ═══ 別的主體因為筆數被擋下來過時，不能說它不會走到不知道（17 章 §5.1、§5.3）═══
{
  const own = { per: { lifecycleId: 'c' } }, c = lc('c', 's0', { s0: { ep: 's0' } }), id = E('A', 'B'), ls = noun('ls', list('id', { id }), { initial: [], ...own }), w = noun('w', id), done = noun('done', B, { initial: false, ...own }), back = noun('back', B, { initial: false, ...own })
  const s = [c, ls, w, done, back, op('put', ['w'], ok(['ls']), no()), eff('put', { ls: add({ id: N('w') }) }), cond('put', not(N('done'))), op('close', [], ok(['done', 'ls'])), eff('close', { done: L(true), ls: remove() }), claim({ kind: 'recoverability', when: N('done'), assert: any(N('back'), some('ls')) })]
  tn('別的主體 筆數擋住了，後面沒有看', s, 'unfinished', { size: 1 }) // 第二次加同一個編號會不合型別，1 筆時看不到
  tn('別的主體 看得到會走到不知道', s, 'unfinished', { size: 2 })
  tn('別的主體 不會走到不知道', [...s.slice(0, -1), cond('put', not(has('ls', 'id', N('w')))), s.at(-1)], 'fails', { size: 2 })
}

// ═══ 不認得的寫法一律沒有查完，不能忽略（17 章 §7；known.mjs）═══
{
  const sys = { per: 'system' }, x = v => noun('x', v), inst = v => ({ literal: { type: 'instant', value: v } }), bad = noun('bad', B, { initial: false, ...sys }), inv = assert => claim({ kind: 'invariant', assert })
  const free = { only: undefined, wide: undefined }
  const odd = (name, batch, re) => { const a = tn(`不認得 ${name}`, batch, 'unfinished', free); if (a) check(`不認得 ${name}：原因`, re.test(a.reason), a.reason) }
  const old0 = '1970-01-01T00:00:00Z', y20 = '2020-01-01T00:00:00Z', y21 = '2021-01-01T00:00:00Z', y22 = '2022-01-01T00:00:00Z'
  // x 最早是 2021，go 要 x < 2020：做不到，bad 一直是 false。min 沒有做，不能說不成立，也不能說走得到
  const go = [x({ ...I, min: y21 }), bad, op('go', ['x'], ok(['bad']), no()), cond('go', o('lt', N('x'), inst(y20))), eff('go', { bad: L(true) })]
  odd('時間點的 min，invariant', [...go, inv(eq(N('bad'), L(false)))], /型別 instant 的 min/)
  odd('時間點的 min，reachability', [...go, claim({ kind: 'reachability', assert: N('bad') })], /型別 instant 的 min/)
  { const cex = { start: { nouns: { bad: false }, for: {}, now: 0 }, steps: [{ kind: 'call', operation: 'go', params: { x: Date.parse('2019-01-01T00:00:00Z') / 1000 }, choices: {}, outcome: 'ok' }] }, plain = go.map(b => b.data.key === 'x' ? x(I) : b)
    rn('不認得 時間點的 min，重放也不收', [...go, inv(eq(N('bad'), L(false)))], cex, false); rn('不認得 沒有 min 時重放得過', [...plain, inv(eq(N('bad'), L(false)))], cex, true) }
  // 存進超出 max 的值，之後不知道會變成什麼：不能說成立
  odd('時間點的 max', [noun('x', { ...I, max: y20 }, { initial: old0, ...sys }), op('go', [], ok(['x'])), eff('go', { x: inst(y21) }), inv(o('lt', N('x'), inst(y22)))], /型別 instant 的 max/)
  odd('期間的 max', [noun('x', { type: 'duration', max: 'PT1H' }, { initial: 'PT0S', ...sys }), op('go', [], ok(['x'])), eff('go', { x: D('PT2H') }), inv(o('lte', N('x'), D('PT3H')))], /型別 duration 的 max/)
  // k 是 B 時不能有 v：新增 k=B、v=1 之後不知道
  odd('欄位的 onlyIf', [noun('ls', { type: 'list', fields: { k: E('A', 'B'), v: { ...int(), optional: true, onlyIf: { k: ['A'] } } } }, { initial: [], ...sys }), op('go', [], ok(['ls'])), eff('go', { ls: add({ k: { literal: { type: 'enum', value: 'B' } }, v: L(1) }) }), inv(not(has('ls', 'v', L(1))))], /onlyIf/)
  odd('record 名詞', [noun('x', { type: 'record', fields: { a: int(0, 1) } }, { initial: { a: '0' }, ...sys }), op('go', [], ok(['x'])), eff('go', { x: { record: { a: L(2) } } }), inv(not({ op: 'isPresent', args: [N('x')] }))], /x 是 record/)
  odd('清單裡的清單', [noun('ls', { type: 'list', fields: { k: B, in: { type: 'list', fields: { k: B } } } }, { initial: [], ...sys }), op('go', [], ok(['ls'])), eff('go', { ls: add({ k: L(true), in: { absent: true } }) }), inv(not(some('ls')))], /清單裡的清單/)
  for (const [n, t] of [['money', { type: 'money' }], ['decimal 的單位', { type: 'decimal', scale: 2, unit: 'kg' }], ['整數的 step', { ...int(), step: '2' }], ['文字的 format', { ...T, format: 'email' }]]) odd(n, [x(t), bad, op('go', ['x'], ok(['bad']), no()), cond('go', o('isPresent', N('x'))), eff('go', { bad: L(true) }), inv(not(N('bad')))], /沒有做的(型別|設定)/)

  // 一份對的規格，每個地方各加一個不認得的欄位
  const pay = { kind: 'lifecycle', data: { key: 'pay', initial: 'new', states: { new: { on: { go: 'done' } }, done: { on: {} } }, per: 'system' } }
  const base = () => JSON.parse(JSON.stringify([pay, bad, x(int(0)), op('go', ['x'], ok(['bad'], { events: [{ lifecycleId: 'pay', event: 'go', whenUnavailable: 'no' }] }), no()), cond('go', o('gt', N('x'), L(5))), eff('go', { bad: L(true) }), must('go'), inv(any(not(N('bad')), st('pay', 'done')))]))
  tn('不認得 原本的規格成立', base(), 'holds', free) // go 一次把 bad 變成 true，同時走到 done
  const put = (name, f, re) => { const b = base(); f(b); odd(name, b, re) }
  put('操作', b => { b[3].data.retries = 2 }, /go 的 retries/)
  put('結果', b => { b[3].data.outcomes[0].guard = 'g' }, /go\.ok 的 guard/)
  put('結果的事件', b => { b[3].data.outcomes[0].events[0].delay = 'PT1H' }, /delay/)
  put('錨點', b => { b[4].data.anchors[0].unless = 'z' }, /unless/)
  put('錨點的種類', b => { b[4].data.anchors.push({ operationId: 'go', kind: 'invariant', predicate: 'z' }) }, /沒有做的錨點：invariant/)
  put('保證', b => { b[6].data.anchors[0].atLeast = 3 }, /atLeast/)
  put('主張', b => { b[7].data.expression.claims.c.within = 'PT1H' }, /主張 invariant 的 within/)
  put('主張的種類', b => { b[7].data.expression.claims.c.kind = 'leadsTo' }, /沒有做的主張：leadsTo/)
  put('Lifecycle', b => { b[0].data.timeout = 'PT1H' }, /pay 的 timeout/)
  put('Lifecycle 的狀態', b => { b[0].data.states.new.entry = 'z' }, /entry/)
  put('名詞', b => { b[1].data.resetEvery = 'P1D' }, /bad 的 resetEvery/)
  put('運算式的節點', b => { b[7].data.expression.claims.c.assert.weak = true }, /運算 any 的 weak/)
  put('資源的種類', b => { b.push({ kind: 'policy', data: { key: 'z' } }) }, /沒有做的資源：policy/)
  { const b = base(); b[3].data.title = '送出'; b[1].data.description = '壞了'; tn('不認得 標題和說明不影響', b, 'holds', free) }
  // 沒有做的運算：以前丟例外
  const cs = e => [x(int(0)), bad, op('go', ['x'], ok(['bad']), no()), cond('go', e), eff('go', { bad: L(true) }), inv(not(N('bad')))]
  odd('運算 mul', cs(o('gt', o('mul', N('x'), L(2)), L(5))), /沒有做的運算：mul/)
  odd('運算 matches', cs(o('matches', N('x'), L('a'))), /沒有做的運算：matches/)
  odd('主張裡的 mul', [bad, op('go', [], ok(['bad'])), eff('go', { bad: L(true) }), inv(o('lte', o('mul', L(2), L(3)), L(6)))], /沒有做的運算：mul/)
  // 和主張無關的地方看不懂，不影響
  tn('不認得 無關的運算不影響', [...cs(o('gt', o('mul', N('x'), L(2)), L(5))).slice(0, -1), noun('z', B, { initial: false, ...sys }), inv(not(N('z')))], 'holds', free)
  tn('不認得 無關的型別不影響', [x({ type: 'money' }), noun('z', B, { initial: false, ...sys }), inv(not(N('z')))], 'holds', free)
  // 決策表
  const tab = more => rule({ anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 'd', inputs: ['big'], outputs: [{ key: 'result', type: { outcome: 'go' } }], rules: [{ when: { big: true }, then: { result: 'ok' } }, { when: { big: false }, then: { result: 'no' } }], ...more } })
  const withTab = more => [x(int(0)), bad, rule({ expression: { predicates: { big: { predicate: o('gt', N('x'), L(5)) } } } }), op('go', ['x'], ok(['bad']), no()), tab(more), eff('go', { bad: L(true) }), inv(not(N('bad')))]
  tn('不認得 決策表 unique', withTab({ hitPolicy: 'unique' }), 'fails', free)
  odd('決策表 hitPolicy first', withTab({ hitPolicy: 'first' }), /hitPolicy 是 first/)
  odd('決策表 guards', withTab({ guards: ['big'] }), /決策表 d 的 guards/)
}

// ═══ for 的編號也要問到起始資料裡的識別值（17 章 §1.1、§5.1、§5.3）═══
{
  // 清單一開始有 1，fresh 不會挑到 1：「每一個 p 都挑得到」在 p 是 1 時挑不到，不能說走得到。
  // 那份清單是別組的：挑不到只是因為工具當成不會重複，也不能說確定走不到。自己的清單就是真的挑過了
  const sys = { per: 'system' }, id = int(1), ts = init => noun('ts', list('id', { id }), { initial: init, ...sys }), a = noun('a', opt(id), { initial: null, ...sys })
  const mk = (init, own) => [noun('oa', id), noun('p', id), a, ts(init), op('mk', [], ok(own ? ['a', 'ts'] : ['a'], { choices: [{ noun: 'oa', fresh: true }] })), eff('mk', { a: N('oa'), ...(own ? { ts: add({ id: N('oa') }) } : {}) }), claim({ kind: 'reachability', for: ['p'], assert: all(o('isPresent', N('a')), eq(N('a'), N('p'))) })]
  tn('for 的編號 沒有起始資料', mk([]), 'holds'); tn('for 的編號 別組的清單有 1', mk([{ id: '1' }]), 'unfinished'); tn('for 的編號 自己的清單有 1', mk([{ id: '1' }], true), 'unfinished', { size: 2 }) // 整份都放時清單會放滿，有筆數的限定
  // a 和 b 是兩種編號，主張寫 b 是 2：p 也是 2 時，只因為當成不會重複才走不到
  const ab = [noun('oa', id), noun('ob', id), noun('p', id), a, noun('b', opt(id), { initial: null, ...sys }), ...['a', 'b'].flatMap(k => [op(`mk${k}`, [], ok([k], { choices: [{ noun: `o${k}`, fresh: true }] })), eff(`mk${k}`, { [k]: N(`o${k}`) })])], is = (k, v) => all(o('isPresent', N(k)), eq(N(k), v))
  tn('for 的編號 另一種編號比過 2', [...ab, claim({ kind: 'reachability', for: ['p'], assert: all(is('a', N('p')), is('b', L(2))) })], 'unfinished')
  tn('for 的編號 沒有比別的數', [...ab, claim({ kind: 'reachability', for: ['p'], assert: all(is('a', N('p')), o('isPresent', N('b'))) })], 'holds')
  tn('for 的編號 自己的清單有 1，只放有關的', mk([{ id: '1' }], true), 'fails', { only: undefined })
}

// ═══ 範圍給得太緊不能說成立；沒有給的自己決定（17 章 §5.1、§5.2、§6）═══
{
  const sys = { per: 'system' }, inv = assert => claim({ kind: 'invariant', assert }), bad = noun('bad', B, { initial: false, ...sys }), flag = g => [bad, op('go', [], ok(['bad']), no()), cond('go', g), eff('go', { bad: L(true) }), inv(not(N('bad')))]
  const none = { size: undefined, subjects: undefined, wide: undefined, only: undefined }
  const step = (n, d, key = d > 0 ? 'inc' : 'dec', g) => [op(key, [], ok([n]), no()), eff(key, { [n]: d > 0 ? o('add', N(n), L(d)) : o('sub', N(n), L(-d)) }), ...(g ? [cond(key, g)] : [])]
  const tooTight = (name, batch, r, need) => { const a = tn(`範圍 ${name}`, batch, 'unfinished', { ...none, ...r }); if (a) check(`範圍 ${name}：寫出至少要多少`, a.reason.includes(`至少要 ${need}（`), a.reason) }
  // 不給，和給得剛好：結論相同
  const same = (name, batch, want, exact) => { tn(`範圍 ${name}：不給`, batch, want, none); tn(`範圍 ${name}：剛好`, batch, want, { ...none, ...exact }) }

  // quota 超過 50 時不看 used，used 會超過 quota：不成立。quota 試過的最大是 52（條件的 50 前後各一格，比較的那一邊再多一格），52 ＋ 2 ＝ 54
  const quota = [noun('used', int(0), { initial: '0', ...sys }), noun('quota', int(0), { outside: 'fixed', ...sys }), ...step('used', 1, 'put', any(o('lt', N('used'), N('quota')), o('gt', N('quota'), L(50)))), inv(o('lte', N('used'), N('quota')))]
  same('上限 quota', quota, 'fails', { max: { used: 54 } })
  for (const m of [2, 5, 10, 50]) tooTight(`上限 quota 給 ${m}`, quota, { max: { used: m } }, 54)
  tn('範圍 上限 quota 給 52，找得到反例', quota, 'fails', { ...none, max: { used: 52 } }) // quota 是 51，used 走到 52
  // 門檻只在操作的條件：used 到 7 才壞，7 ＋ 2 ＝ 9
  const seven = [noun('used', int(0), { initial: '0', ...sys }), ...step('used', 1), ...step('used', -1, 'dec', o('gt', N('used'), L(0))), ...flag(o('gte', N('used'), L(7)))]
  same('上限 條件要 7', seven, 'fails', { max: { used: 9 } })
  for (const m of [3, 6]) tooTight(`上限 條件要 7 給 ${m}`, seven, { max: { used: m } }, 9)
  tn('範圍 上限 條件要 7 給 7，找得到反例', seven, 'fails', { ...none, max: { used: 7 } })
  // 往負的方向：-4 ＋ -2 ＝ -6
  const down = [noun('v', int(), { initial: '0', ...sys }), ...step('v', -1), ...flag(o('lte', N('v'), L(-4)))]
  same('下限 -4', down, 'fails', { min: { v: -6 } }); tooTight('下限 -4 給 -2', down, { min: { v: -2 } }, -6)
  // 對的規格：最多 7，不會被擋下來；最少 -4 也一樣
  same('上限 對的', [noun('used', int(0), { initial: '0', ...sys }), ...step('used', 1, 'inc', o('lt', N('used'), L(7))), ...step('used', -1, 'dec', o('gt', N('used'), L(0))), inv(o('lte', N('used'), L(7)))], 'holds', { max: { used: 9 } })
  same('下限 對的', [noun('v', int(), { initial: '0', ...sys }), ...step('v', -1, 'dec', o('gt', N('v'), L(-4))), ...step('v', 1, 'inc', o('lt', N('v'), L(0))), inv(o('gte', N('v'), L(-4)))], 'holds', { min: { v: -6 } })
  // 一次加 3：2 換成 6，5 ＋ 6 ＝ 11
  const three = [noun('a', int(0), { initial: '0', ...sys }), ...step('a', 3), ...step('a', -1, 'dec', o('gt', N('a'), L(0))), ...flag(o('gte', N('a'), L(5)))]
  same('上限 一次加 3', three, 'fails', { max: { a: 11 } }); tooTight('上限 一次加 3 給 4', three, { max: { a: 4 } }, 11)
  // 起始值 20 比門檻大：從 20 算
  const high = [noun('a', int(0), { initial: '20', ...sys }), ...step('a', 1), ...step('a', -1, 'dec', o('gt', N('a'), L(0))), inv(o('gte', N('a'), L(0)))]
  same('上限 起始值比較大', high, 'holds', { max: { a: 22 } })
  tooTight('上限 起始值比較大給 21', high, { max: { a: 21 } }, 22)

  // a 只會設成 5，和 -2 比：給 2 時 put 整個被擋下來，b 也看不到
  const set5 = [noun('a', int(), { initial: '0', ...sys }), noun('b', int(0), { initial: '0', ...sys }), op('put', [], ok(['a', 'b']), no()), cond('put', o('neq', N('a'), L(-2))), eff('put', { a: L(5), b: o('add', N('b'), L(1)) }), inv(o('lte', N('b'), L(1)))]
  same('上限 只會設成某個數', set5, 'fails', { max: { a: 5 } }); tooTight('上限 只會設成某個數給 2', set5, { max: { a: 2 } }, 5)

  // 操作會直接設成的數也要放得下（D571 (4)）：加減的數只和 0 比，上限只有 2 的話 refill 一次都做不成，g 有沒有變看不到
  const g0 = noun('g', B, { initial: false, ...sys }), fill = (n, to, extra = []) => [g0, ...extra, op('fill', [], ok([n, 'g']), no()), cond('fill', o('eq', N(n), L(0))), eff('fill', { [n]: to, g: L(true) }), inv(not(N('g')))]
  const sell = [noun('n', int(0), { initial: '0', ...sys }), ...step('n', -1, 'dec', o('gt', N('n'), L(0)))], rise = [noun('n', int(), { initial: '0', ...sys }), ...step('n', 1, 'inc', o('lt', N('n'), L(0)))]
  same('上限 加減又直接設成 10', [...sell, ...fill('n', L(10))], 'fails', { max: { n: 10 } }); tooTight('上限 加減又直接設成 10 給 9', [...sell, ...fill('n', L(10))], { max: { n: 9 } }, 10)
  same('下限 加減又直接設成 -10', [...rise, ...fill('n', L(-10))], 'fails', { min: { n: -10 } }); tooTight('下限 加減又直接設成 -10 給 -9', [...rise, ...fill('n', L(-10))], { min: { n: -9 } }, -10)
  // 設成 10 之後，超過 5 才能加一、壞掉：和 5 比的只要 7，從 10 再加一次要到 11
  const over5 = [noun('n', int(0), { initial: '0', ...sys }), bad, op('set', [], ok(['n']), no()), cond('set', o('eq', N('n'), L(0))), eff('set', { n: L(10) }), op('inc', [], ok(['n', 'bad']), no()), cond('inc', o('gt', N('n'), L(5))), eff('inc', { n: o('add', N('n'), L(1)), bad: L(true) }), inv(not(N('bad')))]
  same('上限 設成 10 再加一', over5, 'fails', { max: { n: 11 } }); tooTight('上限 設成 10 再加一，給 10', over5, { max: { n: 10 } }, 11)
  // 設成 m ＋ 8：m 最多看到 2 ＋ 2 ＝ 4，n 要到 12
  const m8 = [...sell, ...fill('n', o('add', N('m'), L(8)), [noun('m', int(0), { initial: '0', ...sys }), ...step('m', 1, 'incm', o('lt', N('m'), L(2)))])]
  same('上限 加減又設成 m ＋ 8', m8, 'fails', { max: { n: 12, m: 4 } }); tooTight('上限 加減又設成 m ＋ 8 給 7', m8, { max: { n: 7, m: 4 } }, 12)
  // 對的規格：設成 10、只會往下減，最多 10；和主張的 10 比，10 ＋ 2 ＝ 12
  same('上限 加減又直接設成 10，對的', [...sell, op('fill', [], ok(['n']), no()), cond('fill', o('eq', N('n'), L(0))), eff('fill', { n: L(10) }), inv(o('lte', N('n'), L(10)))], 'holds', { max: { n: 12 } })

  // 清單：最多 3 筆是對的，4 筆才看得完（剛好 3 筆，又還放得下 1 筆）。不寫條件時第 4 筆就錯
  const ls = noun('ls', { type: 'list', fields: { k: B } }, { initial: [], ...sys }), put = g => [ls, op('put', [], ok(['ls']), no()), eff('put', { ls: add({ k: L(true) }) }), ...(g ? [cond('put', g)] : [])]
  same('筆數 最多 3', [...put(o('lt', count('ls'), L(3))), inv(o('lte', count('ls'), L(3)))], 'holds', { size: 4 })
  same('筆數 最多 3，沒有檢查', [...put(), inv(o('lte', count('ls'), L(3)))], 'fails', { size: 4 })
  tn('範圍 筆數 最多 3，只給 2', [...put(), inv(o('lte', count('ls'), L(3)))], 'unfinished', { ...none, size: 2 })
  // 走不到時從每份 1 筆開始，一次加一份：a 要 3 筆、b 要 1 筆
  { const a = noun('a', { type: 'list', fields: { k: B } }, { initial: [], ...sys }), b = { ...a, data: { ...a.data, key: 'b' } }, w = k => [op(`p${k}`, [], ok([k])), eff(`p${k}`, { [k]: add({ k: L(true) }) })]
    same('筆數 兩份各自加', [a, b, ...w('a'), ...w('b'), claim({ kind: 'reachability', assert: all(o('gte', count('a'), L(3)), o('gte', count('b'), L(1))) })], 'holds', { size: { a: 3, b: 1 } }) }
  // 操作條件裡的筆數門檻：差一筆時多放一筆再問；差很多時結論照舊，寫出碰不到
  const rows = k => [...put(), ...flag(o('gte', count('ls'), L(k)))]
  for (const size of [2, 3]) tn(`範圍 條件要 3 筆，給 ${size} 筆`, rows(3), 'fails', { ...none, size })
  tn('範圍 條件要 3 筆，不給', rows(3), 'fails', none)
  for (const [k, size] of [[3, 1], [9, 1], [9, 3]]) { const a = tn(`範圍 條件要 ${k} 筆，給 ${size} 筆`, rows(k), 'holds', { ...none, size }); if (a) check(`範圍 條件要 ${k} 筆，給 ${size} 筆：寫出碰不到哪個`, a.unmet?.length === 1 && a.unmet[0].list === 'ls' && a.unmet[0].size < k && a.unmet[0].need > k && a.limits.includes('size'), a.unmet) }

  // 一次加 3 筆：至少比起始多 3 筆，不然 imp 一次都做不成（D571 (4)）。給得更少時自動提高到那裡
  const imp = (from, g, x = { g: L(true) }) => [noun('ls', { type: 'list', fields: { k: B } }, { initial: Array.from({ length: from }, () => ({ k: true })), ...sys }), op('imp', [], ok(['ls', ...Object.keys(x)]), no()), ...(g ? [cond('imp', g)] : []), eff('imp', { ls: add({ k: L(true) }, { k: L(true) }, { k: L(false) }), ...x })]
  for (const from of [0, 1]) {
    const b = [g0, ...imp(from, o('eq', count('ls'), L(from))), inv(not(N('g')))]
    same(`筆數 一次加 3 筆，起始 ${from} 筆`, b, 'fails', { size: from + 3 })
    for (const size of [1, 2, { ls: from + 2 }]) tn(`範圍 筆數 一次加 3 筆，起始 ${from} 筆，給 ${JSON.stringify(size)}`, b, 'fails', { ...none, size })
  }
  tn('範圍 筆數 一次加 3 筆，沒有條件', [g0, ...imp(0), inv(not(N('g')))], 'fails', none)
  tn('範圍 筆數 一次加 3 筆，整份都放', [g0, ...imp(0), inv(not(N('g')))], 'fails', { ...none, only: 'all', size: 1 })
  same('筆數 一次加 3 筆，走得到', [g0, ...imp(0, o('eq', count('ls'), L(0))), claim({ kind: 'reachability', assert: N('g') })], 'holds', { size: 3 })
  // 空的才能加：最多 3 筆。剛好 3 筆、又還放得下一次（3 筆）要 6 筆；不寫條件時第二次就是 6 筆
  same('筆數 一次加 3 筆，最多 3 筆', [...imp(0, o('eq', count('ls'), L(0)), {}), inv(o('lte', count('ls'), L(3)))], 'holds', { size: 6 })
  same('筆數 一次加 3 筆，最多 3 筆，沒有檢查', [...imp(0, null, {}), inv(o('lte', count('ls'), L(3)))], 'fails', { size: 6 })

  // 主體：關掉別的變更集時，要知道它是不是還開著，放 2 個才查得出來（17 章 §5.1）
  const cs = { kind: 'lifecycle', data: { key: 'c', initial: 'open', states: { open: { on: { close: 'closed' } }, closed: { on: {} } } } }
  const opened = [cs, noun('n', int(), { initial: '0', ...sys }), op('make', [], ok(['n'], { creates: 'c' })), eff('make', { n: o('add', N('n'), L(1)) }), op('close', [], ok(['n'], { events: [{ lifecycleId: 'c', event: 'close', whenUnavailable: 'no' }] }), no()), eff('close', { n: o('sub', N('n'), L(1)) })]
  same('主體 開著的個數不小於 0', [...opened, inv(o('gte', N('n'), L(0)))], 'holds', { subjects: 2 })
  tn('範圍 主體 開著的個數不小於 0，只放 1 個', [...opened, inv(o('gte', N('n'), L(0)))], 'unfinished', { ...none, subjects: 1 })
  // 操作的條件要 9 筆，碰不到：放 1 個、2 個主體時都要寫出來
  { const b = [...opened, ...rows(9).slice(0, -1), inv(all(o('gte', N('n'), L(0)), not(N('bad'))))]
    for (const [k, r] of [['不給', none], ['放 2 個', { ...none, subjects: 2, size: 1 }]]) { const a = tn(`範圍 主體 條件要 9 筆，${k}`, b, 'holds', r); if (a) check(`範圍 主體 條件要 9 筆，${k}：寫出碰不到哪個`, a.unmet?.length === 1 && a.unmet[0].list === 'ls' && a.unmet[0].need > 9, a.unmet) } }
  // 每一輛車加一，加到 5 才壞；主體只放 2 個，走不到 5：不改結論，寫出 n 只到 2（§5.1）。清單也一樣：每一輛多一筆，是主體先放滿，不是清單
  { const five = (name, x, g, want) => { const b = [cs, ...x, op('make', [], ok([x[0].data.key], { creates: 'c' })), ...g]; for (const [k, r] of [['不給', none], ['放 2 個', { ...none, subjects: 2 }]]) { const a = tn(`範圍 主體 ${name}，${k}`, b, 'holds', r); if (a) check(`範圍 主體 ${name}，${k}：寫出碰不到`, a.limits.includes('subjects') && JSON.stringify(a.unmet) === JSON.stringify([want]), a.unmet) } }
    const n = noun('n', int(0), { initial: '0', ...sys })
    five('加到 5 才壞', [n], [eff('make', { n: o('add', N('n'), L(1)) }), ...flag(o('gte', N('n'), L(5)))], { operation: 'go', noun: 'n', seen: 2, need: 5 })
    five('滿 5 筆才壞', [ls], [eff('make', { ls: add({ k: L(true) }) }), ...flag(o('gte', count('ls'), L(5)))], { operation: 'go', list: 'ls', seen: 2, need: 5 })
    // 沒有操作建立的主體：每輛車只能 ride 一次，n 走不到 5，擋住它的只有放了幾輛
    { const ride = [cs, n, op('ride', [], ok(['n'], { events: [{ lifecycleId: 'c', event: 'close', whenUnavailable: 'no' }] }), no()), eff('ride', { n: o('add', N('n'), L(1)) }), ...flag(o('gte', N('n'), L(5)))], a = tn('範圍 限定 一開始就有的主體', ride, 'holds', none)
      if (a) check('範圍 限定 一開始就有的主體：寫出碰不到', a.limits.includes('subjects') && a.unmet?.length === 1 && a.unmet[0].operation === 'go' && a.unmet[0].noun === 'n' && a.unmet[0].need === 5 && JSON.stringify(a.never) === '["go"]', a) }
    // 好幾個門檻各一項；做成過的操作的條件不寫（w：n － 2 ≥ 0，n 從 3 開始只會加）
    { const m3 = noun('n', int(0), { initial: '3', ...sys }), z = noun('z', B, { initial: false, ...sys })
      const c2 = [cs, m3, z, op('make', [], ok(['n'], { creates: 'c' })), eff('make', { n: o('add', N('n'), L(1)) }), op('w', [], ok(['z']), no()), cond('w', o('gte', o('sub', N('n'), L(2)), L(0))), eff('w', { z: L(true) }), ...flag(all(N('z'), any(o('gte', N('n'), L(9)), o('gte', N('n'), L(12)))))], d = tn('範圍 限定 好幾個門檻', c2, 'holds', none)
      if (d) check('範圍 限定 好幾個門檻：各一項，不寫 w 的', JSON.stringify((d.unmet ?? []).map(u => [u.operation, u.noun, u.need])) === '[["go","n",9],["go","n",12]]', d.unmet) }
    const near = [cs, n, op('make', [], ok(['n'], { creates: 'c' })), eff('make', { n: o('add', N('n'), L(1)) }), ...flag(o('gte', N('n'), L(2)))]
    tn('範圍 主體 加到 2 就壞', near, 'fails', { ...none, subjects: 2 }) }
  // 沒有檢查開著沒有就減：關第二次就小於 0
  same('主體 關兩次', [...opened.slice(0, 4), op('close', [], ok(['n'], { events: [{ lifecycleId: 'c', event: 'close', whenUnavailable: 'ok2' }] }), { key: 'ok2', kind: 'failure', changes: ['n'] }), eff('close', { n: o('sub', N('n'), L(1)) }), eff('close', { n: o('sub', N('n'), L(1)) }, 'ok2'), inv(o('gte', N('n'), L(0)))], 'fails', { subjects: 1 })

  // 時間：開始滿 1 小時才能結束，能結束之後 1 小時內一定會結束，所以最晚 2 小時
  const now = noun('now', I, { outside: 'increasing' }), at = noun('at', opt(I), { initial: null, ...sys }), since = o('sub', N('now'), N('at')), on = o('isPresent', N('at'))
  const run = c => [now, at, op('start', [], ok(['at']), no()), cond('start', not(on)), eff('start', { at: N('now') }), op('end', [], ok(['at']), no()), cond('end', all(on, o('gte', since, D('PT1H')))), eff('end', { at: { absent: true } }), must('end', { within: 'PT1H' }), inv(any(not(on), o('lte', since, D(c))))]
  for (const [c, want] of [['PT2H', 'holds'], ['PT1H30M', 'fails']]) {
    const a = tn(`範圍 時間 ${c}：不給`, run(c), want, none)
    if (!a) continue
    const tick = [a.tickSeconds].flat()[0]
    check(`範圍 時間 ${c}：寫出一格多長`, tick > 0 && 1800 % tick === 0 || c === 'PT2H' && 3600 % tick === 0, a.tickSeconds)
    tn(`範圍 時間 ${c}：給剛好的`, run(c), want, { ...none, tickSeconds: tick })
  }
  { const a = skip('範圍 時間 一小時一格') ? null : truth(run('PT2H'), 'c', {}, { tickSeconds: 3600 }); if (a) check('範圍 時間 一小時一格', a.verdict === 'unfinished' && /^時間一格給得太長：3600 秒/.test(a.reason), a) }
  tn('範圍 時間 除不盡的一格', run('PT2H'), 'unfinished', { ...none, tickSeconds: 5000 })

  // 無關的不放（§6）：紀錄放滿、無關的計數超出上限，都不能擋住 n
  const both = (k, noun_, set) => [noun('n', int(0), { initial: '0', ...sys }), noun_, op('put', [], ok(['n', k])), eff('put', { n: o('add', N('n'), L(1)), [k]: set }), inv(o('lte', N('n'), L(5)))]
  const withLog = both('ls', ls, add({ k: L(true) })), withM = both('m', noun('m', int(0), { initial: '0', ...sys }), o('add', N('m'), L(1)))
  same('無關 清單放滿', withLog, 'fails', { size: 1 }); same('無關 數超出上限', withM, 'fails', { max: { m: 3 } })
  tn('範圍 無關 清單放滿，整份都放', withLog, 'unfinished', { ...none, only: 'all', size: 2 }); tn('範圍 無關 數超出上限，整份都放', withM, 'unfinished', { ...none, only: 'all', max: { m: 3 } })
}

// ═══ D570：不知道的值、好幾個 effect、好幾張表、判斷的先後、說不出碰到誰的那一次（17 章 §1.4、§1.5、§2、§5.1、§5.3）═══
{
  const sys = { per: 'system' }, inv = assert => claim({ kind: 'invariant', assert }), reach = assert => claim({ kind: 'reachability', assert }), ext = noun('ext', B, { definedBy: { external: true } })
  const n = (t = int()) => noun('n', t, { initial: '0', ...sys }), on = noun('on', B, { initial: true, ...sys }), bad = noun('bad', B, { initial: false, ...sys }), q = noun('q', int()), inc = o('add', N('n'), L(1)), f = key => ({ key, kind: 'failure', changes: [] })
  // go 一定做得到（或照條件），改 n，另外把 on 設成 true、bad 設成 true
  const go = (t, sets, g) => [n(t), on, bad, q, op('go', [], ok(['n', 'on', 'bad']), no()), ...(g ? [cond('go', g)] : []), ...sets.map(x => eff('go', { n: x })), eff('go', { on: L(true), bad: L(true) })]
  const both = (name, b, onWant, badWant) => { tn(`D570 ${name}：on 一直是 true`, [...b, inv(N('on'))], onWant); tn(`D570 ${name}：bad 一直是 false`, [...b, inv(not(N('bad')))], badWant) }
  // (1) q 不知道。n 是 0 到 3：補上 q 可能超出，兩步都只算可能。沒有上下限：只有 n 不知道，這一步照樣確定
  both('不知道 可能超出', go(int(0, 3), [o('add', N('n'), N('q'))]), 'unfinished', 'unfinished')
  both('不知道 沒有上下限', go(int(), [o('add', N('n'), N('q'))]), 'holds', 'fails')
  // 讀到的型別本來就放得下
  both('不知道 型別放得下', go(int(0, 3), [N('q')]).map(x => x.data.key === 'q' ? noun('q', int(0, 3)) : x), 'holds', 'fails')
  // 沒有寫 effect：型別裡的任何一個值
  both('不知道 沒有寫 effect', go(int(0, 3), []), 'holds', 'fails')

  // (2) 好幾個 effect。n 是 0 時 n ＋ 1 和 1 相同；是 1 時不同
  tn('D570 兩個 effect 相同', [...go(int(), [inc, L(1)], eq(N('n'), L(0))), inv(eq(N('n'), L(0)))], { v: 'fails', len: 1 })
  tn('D570 兩個 effect 有時不同', [...go(int(), [inc, L(1)]), inv(o('lte', N('n'), L(1)))], 'unfinished')
  both('兩個 effect 一個不知道', go(int(), [L(1), N('q')]), 'holds', 'unfinished')
  // 算出來相同，看不出一定合型別：照那個值看，不多算一步
  both('兩個 effect 相同，看不出合型別', go(int(0, 3), [inc, inc], o('lt', N('n'), L(3))), 'holds', 'fails')
  // 不同，而且其中一個看不出一定合型別：多算一步。一開始 n 是 1，兩個不同
  const from1 = (t, xs, g) => go(t, xs, g).map(x => x.data.key === 'n' ? noun('n', t, { initial: '1', ...sys }) : x)
  both('兩個 effect 不同，看不出合型別', from1(int(0, 3), [inc, L(1)], o('lt', N('n'), L(3))), 'unfinished', 'unfinished')
  both('兩個 effect 不同，都合型別', from1(int(0, 3), [L(2), L(1)]), 'holds', 'unfinished')
  {
    const items = noun('items', list('id', { id: E('A', 'B'), a: B, b: B }), { initial: [{ id: 'A', a: false, b: false }], ...sys }), it = (...xs) => [items, bad, op('go', [], ok(['items', 'bad'])), ...xs.map(x => eff('go', { items: x })), eff('go', { bad: L(true) })], idA = { literal: { type: 'enum', value: 'A' } }, idB = { literal: { type: 'enum', value: 'B' } }, isA = eq(F('id'), idA)
    const fields = it(change({ a: L(true) }), change({ b: L(true) }))
    tn('D570 兩個 effect 改不同的欄位', [...fields, reach(some('items', all(F('a'), F('b'))))], { v: 'holds', len: 1 })
    tn('D570 兩個 effect 改不同的欄位，一起改', [...fields, inv({ op: 'forall', list: 'items', as: 'r', holds: eq(F('a'), F('b')) })], 'holds')
    const differ = it(change({ a: L(true) }), change({ a: L(false), b: L(true) }))
    tn('D570 兩個 effect 改同一個欄位，不同', [...differ, inv(not(some('items', F('a'))))], 'unfinished')
    tn('D570 兩個 effect 改同一個欄位，不同：這一步不確定', [...differ, inv(not(N('bad')))], 'unfinished')
    tn('D570 兩個 effect 改同一個欄位，別的欄位照算', [...differ, inv(any(not(N('bad')), some('items', F('b'))))], 'holds')
    tn('D570 兩個 effect 改同一個欄位，相同', [...it(change({ a: L(true) }), change({ a: L(true) })), inv(not(some('items', F('a'))))], { v: 'fails', len: 1 })
    tn('D570 兩個 effect 移除取聯集', [...it(remove(isA), remove(eq(F('id'), idB))).map(x => x.data.key === 'items' ? noun('items', items.data.type, { initial: [{ id: 'A', a: false, b: false }, { id: 'B', a: false, b: false }], ...sys }) : x), reach(eq(count('items'), L(0)))], { v: 'holds', len: 1 })
    // 同一筆被移除又被改到：整份不知道；改的寫明排除就沒事
    tn('D570 移除又改到同一筆', [...it(remove(isA), change({ a: L(true) })), inv(o('lte', count('items'), L(1)))], 'unfinished')
    tn('D570 移除，改的排除掉', [...it(remove(isA), change({ a: L(true) }, not(isA))), inv(not(N('bad')))], { v: 'fails', len: 1 })
    // 新增的都加進去：一次兩筆
    const log = x => noun('log', { type: 'list', fields: { k: B }, ...x }, { initial: [], ...sys }), logs = (x, ...sets) => [log(x), op('go', [], ok(['log'])), ...sets.map(s => eff('go', { log: s }))]
    tn('D570 兩個 effect 都新增', [...logs({}, add({ k: L(true) }), add({ k: L(true) })), inv(o('lte', count('log'), L(1)))], { v: 'fails', len: 1 })
    tn('D570 兩個 effect 都新增，什麼都不給', [...logs({}, add({ k: L(true) }, { k: L(true) }), add({ k: L(true) }, { k: L(false) })), inv(o('lt', count('log'), L(4)))], { v: 'fails', len: 1 }, { size: undefined, subjects: undefined, wide: undefined, only: undefined })
    tn('D570 兩個 effect 都往有順序的新增', [...logs({ ordered: true }, add({ k: L(true) }), add({ k: L(true) })), inv(o('lte', count('log'), L(1)))], 'invalid')
    tn('D570 一個整份換掉、一個逐筆改', [log({}), noun('log2', { type: 'list', fields: { k: B } }, { initial: [], ...sys }), op('go', [], ok(['log'])), eff('go', { log: N('log2') }), eff('go', { log: add({ k: L(true) }) }), inv(o('lte', count('log'), L(1)))], 'invalid')
  }

  // (3) 好幾張決策表。a、b 一開始是 false，沒有人改
  {
    const w = (k, v = false) => noun(k, B, { initial: v }), tb = (key, inputs, ...rows) => rule({ anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key, inputs, rules: rows.map(([when, result]) => ({ when, then: { result } })) } })
    const s = (...x) => [w('a'), w('b'), ext, op('go', [], f('shut'), f('denied'), ok(), { key: 'large', kind: 'success', changes: [] }, f('late')), ...x], A = tb('A', ['a'], [{ a: false }, 'ok'], [{ a: true }, 'ok'])
    const g = (name, x, may, never) => { for (const k of may) { tn(`D570 表 ${name}：${k} 可能`, [...s(...x), inv(not(hap('go', k)))], 'unfinished'); tn(`D570 表 ${name}：${k} 不確定`, [...s(...x), reach(hap('go', k))], 'unfinished') } for (const k of never) tn(`D570 表 ${name}：不會 ${k}`, [...s(...x), inv(not(hap('go', k)))], 'holds') }
    g('給不同的成功', [A, tb('B', ['b'], [{ b: false }, 'large'], [{ b: true }, 'denied'])], ['ok', 'large'], ['denied', 'shut', 'late'])
    const gap = tb('B', ['b', 'a'], [{ b: true, a: true }, 'ok'], [{ b: true, a: false }, 'large'], [{ b: true }, 'denied'])
    g('一張落在缺口', [A, gap], ['ok', 'large', 'denied'], ['shut', 'late'])
    g('一張矛盾', [A, tb('B', ['b'], [{ b: false }, 'ok'], [{ b: false }, 'large'], [{ b: true }, 'denied'])], ['ok', 'large', 'denied'], ['shut', 'late'])
    g('一張讀到不知道的', [A, tb('B', ['b', 'ext'], [{ b: true }, 'denied'], [{ ext: true }, 'large'], [{ ext: false }, 'ok'])], ['ok', 'large', 'denied'], ['shut', 'late'])
    g('只有一張，讀到不知道的', [tb('B', ['b', 'ext'], [{ b: true }, 'denied'], [{ ext: true }, 'large'], [{ ext: false }, 'ok'])], ['ok', 'large', 'denied'], ['shut', 'late'])
    // 兩張表給不同的成功，事件都不可用，換成同一個失敗：可能的只剩一個，這一步還是不算確定
    { const z = lc('z', 'x', { x: {}, y: { e: 'x' } }), ev = key => ({ key, kind: 'success', changes: [], events: [{ lifecycleId: 'z', event: 'e', whenUnavailable: 'denied' }] }), t = (k, r) => tb(k, ['b'], [{ b: false }, r], [{ b: true }, 'shut']), x = (p, ...ts) => [{ ...z, data: { ...z.data, per: 'system' } }, w('b'), op('go', [], f('shut'), ev('ok'), ev('large'), f('denied')), ...ts, p]
      tn('D570 表 不同的成功換成同一個失敗：不確定', x(reach(hap('go', 'denied')), t('A', 'ok'), t('B', 'large')), 'unfinished')
      tn('D570 表 不同的成功換成同一個失敗：不會別的', x(inv(not(hap('go', 'shut'))), t('A', 'ok'), t('B', 'large')), 'holds')
      tn('D570 表 相同的成功換成失敗：確定', x(reach(hap('go', 'denied')), t('A', 'ok'), t('B', 'ok')), { v: 'holds', len: 1 }) }
    // 排在前面的失敗已經確定：不是缺口時照樣確定；排在後面的不行
    const shut = k => cond('go', N('a'), k), clash = tb('B', ['b'], [{ b: false }, 'ok'], [{ b: false }, 'denied'])
    tn('D570 表 前面的失敗已經確定，另一張矛盾', [...s(A, clash, shut('shut')), reach(hap('go', 'shut'))], { v: 'holds', len: 1 })
    tn('D570 表 前面的失敗已經確定，不會別的', [...s(A, clash, shut('shut')), inv(not(hap('go', 'denied')))], 'holds')
    tn('D570 表 前面的失敗已經確定，另一張是缺口', [...s(A, gap, shut('shut')), reach(hap('go', 'shut'))], 'unfinished')
    tn('D570 表 後面的失敗確定，另一張矛盾', [...s(A, clash, shut('late')), inv(not(hap('go', 'denied')))], 'unfinished')
    tn('D570 表 後面的失敗確定，另一張矛盾：不確定', [...s(A, clash, shut('late')), reach(hap('go', 'late'))], 'unfinished')
  }

  // (4) recoverability 的 when 不知道
  {
    const s = (...x) => [noun('n', int(0, 2), { initial: '0', ...sys }), ext, op('inc', [], ok(['n']), no()), cond('inc', o('lt', N('n'), L(2))), eff('inc', { n: inc }), ...x], reset = (g, k) => [op('reset', [], ok(['n']), no()), ...(g ? [cond('reset', g)] : []), eff('reset', { n: L(0) })], back = (when, assert = eq(N('n'), L(0))) => claim({ kind: 'recoverability', when, assert })
    tn('D570 when 不知道，每一刻都有路', [...s(...reset()), back(N('ext'))], { v: 'holds', vacuous: true })
    tn('D570 when 不知道，有一刻沒有路', [...s(...reset(o('lt', N('n'), L(2)))), back(N('ext'))], 'unfinished')
    tn('D570 when 不知道，路不確定', [...s(...reset(N('ext'))), back(N('ext'))], 'unfinished')
    tn('D570 when 確定，有一刻沒有路', [...s(...reset(o('lt', N('n'), L(2)))), back(L(true))], 'fails')
    // assert 有些時刻不知道：mess 之後 on 不知道，reset2 之後是 true
    const mess = [on, op('mess', [], ok(['on'])), op('fix', [], ok(['on'])), eff('fix', { on: L(true) })]
    tn('D570 assert 有些時刻不知道', [...mess, back(L(true), N('on'))], { v: 'holds', vacuous: false })
    // 前提只在可能走得到的時刻成立：核准要一個只有文字的條件
    const text = (operationId, outcome = 'no') => rule({ anchors: [{ operationId, kind: 'condition', outcome }] }), okd = [bad, op('approve', [], ok(['bad']), no()), text('approve'), eff('approve', { bad: L(true) }), op('undo', [], ok(['bad'])), eff('undo', { bad: L(false) })]
    tn('D570 when 只有可能走得到', [...okd, back(N('bad'), not(N('bad')))], { v: 'holds', vacuous: true })
    tn('D570 after 只有可能走得到', [...okd, noun('z', B, { initial: false, ...sys }), claim({ kind: 'absence', after: N('bad'), never: N('z') })], { v: 'holds', vacuous: true })
  }

  // (5) absence 的先後
  {
    const two = [noun('u', B, { initial: false, ...sys }), noun('v', B, { initial: false, ...sys }), noun('z', B, { initial: false, ...sys }), ext, op('start', [], ok(['z'])), eff('start', { z: L(true) })], ab = (after, never, until) => claim({ kind: 'absence', after, never, ...(until ? { until } : {}) }), end = (g = {}) => [op('end', [], ok(['u', 'v'])), eff('end', { u: L(true), v: L(true), ...g })]
    tn('D570 after 不知道，never 一直不成立', [...two, ab(N('ext'), N('v'))], 'unfinished')
    tn('D570 after 不知道，never 會成立', [...two, ...end(), ab(N('ext'), N('v'))], 'unfinished')
    // after 是剛做 start；之後 end 讓 until 和 never 一起成立：先看 until，停了
    tn('D570 until 和 never 同一步', [...two, ...end(), ab(all(hap('start'), not(N('u'))), all(N('v'), hap('end')), hap('end'))], 'holds')
    tn('D570 until 成立，never 不知道', [...two, ...end(), ab(all(hap('start'), not(N('u'))), all(hap('end'), N('ext')), hap('end'))], 'holds')
    tn('D570 until 不知道，never 成立', [...two, ...end(), ab(all(hap('start'), not(N('u'))), N('v'), N('ext'))], 'unfinished')
    tn('D570 沒有 until，never 成立', [...two, ...end(), ab(all(hap('start'), not(N('u'))), N('v'))], 'fails')
    // 還沒開始看：never 不知道也沒有關係
    tn('D570 after 不成立，never 不知道', [...two, ab(N('u'), N('ext'))], { v: 'holds', vacuous: true })
  }

  // (6) 說不出碰到的是哪一個主體的那一次
  {
    const car = lc('car', 'parked', { parked: { drive: 'moving' }, moving: { park: 'done' }, done: {} }), open = noun('open', B, { initial: false, ...sys }), opens = [op('openUp', [], ok(['open'])), eff('openUp', { open: L(true) })]
    const make = x => op('make', [], ok([], { creates: 'car', ...x }), f('closed')), closed = [car, open, make(), cond('make', N('open'), 'closed')], ev = (e, x = {}) => ({ events: [{ lifecycleId: 'car', event: e, whenUnavailable: 'no' }], ...x }), drive = [op('drive', [], ok([], ev('drive')), no())], isClosed = hap('make', 'closed')
    const two = (name, b, k) => { tn(`D570 ${name}：走得到`, [...b, reach(k)], 'unfinished'); tn(`D570 ${name}：不會`, [...b, inv(not(k))], 'unfinished') }
    two('(A) 開門之前', [...closed, ...opens], isClosed)
    two('(F) 永遠不開門', closed, isClosed)
    for (const subjects of [2]) tn('D570 (A) 開門之前：不會，放 2 個', [...closed, ...opens, inv(not(isClosed))], 'unfinished', { subjects })
    // 那個結果真的不會發生
    tn('D570 真的不會發生', [car, make(), inv(not(isClosed))], 'holds'); tn('D570 真的不會發生：走不到', [car, make(), reach(isClosed)], 'fails')
    // 滿了：第二輛建立不了。寫在 after 也是
    const made = noun('made', int(0), { initial: '0', ...sys }), one = [car, made, op('make', [], ok(['made'], { creates: 'car' }), f('full')), cond('make', o('lt', N('made'), L(1)), 'full'), eff('make', { made: o('add', N('made'), L(1)) })]
    two('一輛就滿', one, hap('make', 'full'))
    tn('D570 滿了，寫在 after', [...one, claim({ kind: 'absence', after: hap('make', 'full'), never: hap('make', 'ok') })], 'unfinished')
    // (B) register(id)：已經有的回得到 ok（換成 taken），還沒有的額滿回 full
    const id = noun('id', T), acct = { kind: 'lifecycle', data: { key: 'acct', per: { noun: 'id' }, initial: 'fresh', states: { fresh: { on: { lock: 'locked' } }, locked: { on: {} } } } }, names = noun('names', list('id', { id: T }), { initial: [], ...sys })
    const reg = [id, acct, names, op('register', ['id'], f('full'), f('taken'), ok(['names'], { creates: 'acct', whenExists: 'taken' })), cond('register', any(has('names', 'id', N('id')), o('lt', count('names'), L(1))), 'full'), eff('register', { names: add({ id: N('id') }) })]
    two('(B) 額滿的都是還沒有的', reg, hap('register', 'full'))
    tn('D570 taken 是對已經有的那一個', [...reg, reach(hap('register', 'taken'))], { v: 'holds', len: 2 })
    // (H) for 列一個不指出主體的名詞
    tn('D570 (H) for 和 with', [...reg, noun('who', T), claim({ kind: 'invariant', for: ['who'], assert: not(hap('register', 'full', { id: N('who') })) })], 'unfinished')
    // 編號由 choices 挑：已經有了換成 taken，是對挑到的那一個做的
    const kid = noun('kid', E('A', 'B')), acc2 = { kind: 'lifecycle', data: { key: 'acc2', per: { noun: 'kid' }, initial: 'fresh', states: { fresh: { on: { lock: 'locked' } }, locked: { on: {} } } } }
    tn('D570 taken，挑出來的', [kid, acc2, op('reg', [], f('taken'), ok([], { creates: 'acc2', whenExists: 'taken', choices: [{ noun: 'kid' }] })), reach(hap('reg', 'taken'))], { v: 'holds', len: 2 })
    // (C) 沒給是哪一個帳號
    const acc = noun('acc', opt(T)), st2 = { kind: 'lifecycle', data: { key: 'st2', per: { noun: 'acc' }, initial: 'fresh', states: { fresh: { on: { use: 'used' } }, used: { on: {} } } } }
    two('(C) 沒有給 acc', [acc, st2, op('use', ['acc'], f('noAcc'), ok([], { events: [{ lifecycleId: 'st2', event: 'use', whenUnavailable: 'no' }] }), no()), cond('use', o('isPresent', N('acc')), 'noAcc')], hap('use', 'noAcc'))
    // (D) 只有 full 之後車會動；close 做不到
    const moving = st('car', 'moving'), stuck = noun('stuck', B, { initial: false, ...sys }), full = [car, made, stuck, op('make', [], ok(['made'], { creates: 'car' }), { key: 'full', kind: 'failure', changes: ['stuck'] }), cond('make', o('lt', N('made'), L(1)), 'full'), eff('make', { made: o('add', N('made'), L(1)) }), eff('make', { stuck: L(true) }, 'full'), ...drive, cond('drive', N('stuck'))]
    tn('D570 (D) full 之後車會動', [...full, op('close', [], ok(), no()), cond('close', L(false)), claim({ kind: 'absence', after: any(hap('make', 'full'), hap('close', 'ok')), never: moving })], 'unfinished')
    // (E) 關門之後再 make 回 closed，之後永遠沒有車；那一刻沒有路
    const shutE = [car, noun('open', B, { initial: true, ...sys }), noun('ever', B, { initial: false, ...sys }), op('shut', [], ok(['open']), no()), cond('shut', not(N('ever'))), eff('shut', { open: L(false) }), op('make', [], ok(['ever'], { creates: 'car' }), f('closed')), cond('make', N('open'), 'closed'), eff('make', { ever: L(true) })]
    tn('D570 (E) when 是剛做的不是 closed', [...shutE, claim({ kind: 'recoverability', when: not(isClosed), assert: st('car', 'parked') })], 'unfinished')
    // (G) 回 closed 時還沒有車；車只開一次，停了就不再動
    tn('D570 (G) 回 closed 之後車會動', [...closed, ...opens, ...drive, op('park', [], ok([], ev('park')), no()), claim({ kind: 'absence', after: any(isClosed, hap('park', 'ok')), never: moving })], 'unfinished')
    tn('D570 (G) 只看 park', [...closed, ...opens, ...drive, op('park', [], ok([], ev('park')), no()), claim({ kind: 'absence', after: hap('park', 'ok'), never: moving })], 'holds')
    // (I) 還沒有車時，條件整個當成不知道
    tn('D570 (I) invariant', [...closed, ...opens, inv(all(N('open'), not(isClosed)))], 'unfinished')
    tn('D570 (I) reachability', [...closed, ...opens, reach(any(not(N('open')), isClosed))], 'unfinished')
    // park(lotId) 建立 car、滿了回 full；主張說的是停車場，算對 lotId 指的那一個做的
    const lotId = noun('lotId', E('X', 'Y')), lot = { kind: 'lifecycle', data: { key: 'lot', per: { noun: 'lotId' }, initial: 'fine', states: { fine: { on: { spoil: 'bad' } }, bad: { on: {} } } } }, used = noun('used', int(0), { initial: '0', per: { noun: 'lotId' } })
    tn('D570 停車場滿了之後會壞', [car, lotId, lot, used, op('enter', ['lotId'], ok(['used'], { creates: 'car' }), f('full')), cond('enter', o('lt', N('used'), L(1)), 'full'), eff('enter', { used: o('add', N('used'), L(1)) }), op('spoil', ['lotId'], ok([], { events: [{ lifecycleId: 'lot', event: 'spoil', whenUnavailable: 'no' }] }), no()), claim({ kind: 'absence', after: hap('enter', 'full'), never: st('lot', 'bad') })], 'fails')
  }

  // (8) 主張說的主體從來沒有建立
  {
    const car = lc('car', 'parked', { parked: { drive: 'moving' }, moving: {} }), addCar = (params = [], ...x) => [car, op('addCar', params, ok([], { creates: 'car' }), no()), op('drive', [], ok([], { events: [{ lifecycleId: 'car', event: 'drive', whenUnavailable: 'no' }] }), no()), ...x], never = inv(st('car', 'parked'))
    const open = noun('open', B, { initial: false, ...sys })
    tn('D570 永遠建立不了', [...addCar([], open, cond('addCar', N('open'))), never], { v: 'holds', vacuous: true })
    tn('D570 永遠建立不了：走不到', [...addCar([], open, cond('addCar', N('open'))), reach(st('car', 'moving'))], 'fails')
    tn('D570 建立得了', [...addCar(), never], 'fails')
    tn('D570 建立得了，前提碰得到', [...addCar(), inv(st('car', 'parked', 'moving'))], { v: 'holds', vacuous: false })
    tn('D570 要 q 等於 70 才建立，沒試到', [...addCar(['q'], q, cond('addCar', eq(N('q'), o('add', L(30), L(40))))), never], 'unfinished', { numbers: { q: ['0', '1', '2'].map(Number) } })
    tn('D570 要 q 等於 70 才建立', [...addCar(['q'], q, cond('addCar', eq(N('q'), o('add', L(30), L(40))))), never], 'fails', { wide: undefined })
    const log = noun('log', { type: 'list', fields: { k: B } }, { initial: [], ...sys }), write = [log, op('write', [], ok(['log'])), eff('write', { log: add({ k: L(true) }) })]
    tn('D570 要 5 筆紀錄才建立，只放 3 筆', [...addCar([], ...write, cond('addCar', o('gte', count('log'), L(5)))), never], 'unfinished', { size: 3 })
    tn('D570 建立時筆數放不下', [car, log, op('addCar', [], ok(['log'], { creates: 'car' })), eff('addCar', { log: add(...Array.from({ length: 1 }, () => ({ k: L(true) }))) }), op('fill', [], ok(['log']), no()), cond('fill', L(false)), eff('fill', { log: add({ k: L(true) }) }), inv(st('car', 'parked', 'moving'))], 'holds')
    // for 有一組不知道、另一組有確定的反例
    const id = noun('id', E('A', 'B')), acct = { kind: 'lifecycle', data: { key: 'acct', per: { noun: 'id' }, initial: 'fresh', states: { fresh: { on: { lock: 'locked' } }, locked: { on: {} } } } }, en = v => ({ literal: { type: 'enum', value: v } })
    const reg = [id, acct, q, op('register', ['id', 'q'], ok([], { creates: 'acct', whenExists: 'taken' }), f('taken'), no()), cond('register', any(eq(N('id'), en('A')), eq(N('q'), L(70)))), op('lock', ['id'], ok([], { events: [{ lifecycleId: 'acct', event: 'lock', whenUnavailable: 'no' }] }), no())]
    tn('D570 for 一組不知道、一組有反例', [...reg, claim({ kind: 'invariant', for: ['id'], assert: st('acct', 'fresh') })], 'fails', { numbers: { q: [0, 1] } })
    tn('D570 for 一組不知道、一組成立', [...reg, claim({ kind: 'invariant', for: ['id'], assert: st('acct', 'fresh', 'locked') })], 'unfinished', { numbers: { q: [0, 1] } })
  }

  // (9) choices 挑不到
  {
    const table = noun('table', E('A', 'B')), used = noun('used', { type: 'list', fields: { t: E('A', 'B') } }, { initial: [], ...sys }), en = v => ({ literal: { type: 'enum', value: v } }), pick = x => [table, used, on, bad, op('take', [], ok(['used', 'on', 'bad'], { choices: [{ noun: 'table', ...x }] })), eff('take', { used: add({ t: N('table') }), on: L(true), bad: L(true) })]
    tn('D570 挑到用完', [...pick({ fresh: true }), inv(N('on'))], 'unfinished', { size: 4 })
    // 限制讀到不知道的值：挑得到和挑不到都要走
    const maybe = [...pick({}), ext, choice('take', N('ext'))]
    tn('D570 限制不知道：挑不到', [...maybe, inv(N('on'))], 'unfinished'); tn('D570 限制不知道：挑得到', [...maybe, inv(not(N('bad')))], 'unfinished')
    // 有一個確定符合：這一步是確定的，不會挑不到
    const half = choice('take', any(eq(N('table'), en('A')), N('ext'))), oneSure = [...pick({}), ext, half], plain_ = [table, on, bad, op('take', [], ok(['on', 'bad'], { choices: [{ noun: 'table' }] })), eff('take', { on: L(true), bad: L(true) }), ext, half]
    tn('D570 限制 A 一定可以：不會挑不到', [...plain_, inv(N('on'))], 'holds'); tn('D570 限制 A 一定可以：確定', [...plain_, inv(not(N('bad')))], 'fails')
    tn('D570 限制 A 一定可以：B 只算可能', [...oneSure, reach(some('used', eq(F('t'), en('B'))))], 'unfinished')
  }
}

// ═══ D570 (7)、D571 (1)–(3)：每一組值各自碰到門檻、被別的限定擋下來、往上算、差一步就翻面（17 章 §5.1）═══
{
  const sys = { per: 'system' }, inv = assert => claim({ kind: 'invariant', assert }), none = { size: undefined, subjects: undefined, wide: undefined, only: undefined }
  const n0 = (k, i = 0, t = int(0)) => noun(k, t, { initial: String(i), ...sys }), inc = (k, v = L(1)) => o('add', N(k), v), le = (a, b) => o('lte', a, b), lt = (a, b) => o('lt', a, b), k3 = o('add', N('b'), N('k'), N('k'), N('k'))
  const cap = { max: { a: 4, b: 4 }, numbers: { k: [0, 1, 2], q: [0, 1, 2] } }
  // inc 做 a ＋k、b ＋1，都從 0 開始：k 是 2 時第 7 次是 14 比 13，不成立，上限 4 看不到
  const ab = [n0('a'), n0('b')], step = (...c) => [op('inc', [], ok(['a', 'b']), no()), ...c.map(x => cond('inc', x)), eff('inc', { a: inc('a', N('k')), b: inc('b') })], grow = inv(le(N('a'), k3)), q = noun('q', int(0))
  tn('D570 每一組 k 是 fixed', [...ab, noun('k', int(0), { outside: 'fixed', ...sys }), ...step(), grow], 'unfinished', cap)
  // free 的 k 可以是 2 時做一次、再變成 0：2 比 1，是確定的反例。只比 a、b 和 k 時才要靠每一組（下面）
  tn('D570 每一組 k 是 free，會變回 0', [...ab, noun('k', int(0), { outside: 'free', ...sys }), ...step(), grow], 'fails', cap)
  tn('D570 每一組 k 沒寫起始值', [...ab, noun('k', int(0), sys), op('zero', [], ok(['k']), no()), cond('zero', L(false)), eff('zero', { k: L(0) }), ...step(), grow], 'unfinished', cap)
  const done = noun('done', B, { initial: false, ...sys }), setup = (ps, v) => [n0('k'), q, done, op('setup', ps, ok(['k', 'done']), no()), cond('setup', not(N('done'))), eff('setup', { k: v, done: L(true) })]
  for (const [name, ps, v] of [['k := q', ['q'], N('q')], ['k := q ＋ 1', ['q'], inc('q')], ['k := 2', [], L(2)]]) {
    const b = [...ab, ...setup(ps, v), ...step(N('done')), grow]
    tn(`D570 每一組 ${name}`, b, 'unfinished', { ...cap, max: { a: 4, b: 4, k: 4 } })
    tn(`D570 每一組 ${name}：放得夠大`, b, 'fails', { ...cap, max: { a: 18, b: 18, k: 4 } })
  }
  // k 的每一個值都試得完（0 到 2），上限也夠大、離翻面還很遠：只靠「每一組自己碰到」才看得出沒有查完。
  // a ＋k、b ＋1，主張 a ≤ b ＋ 8 個 k：k 是 0 時一開始就相等；k 是 2 時每次差 1，第 17 次是 34 比 33
  { const small = int(0, 2), far = inv(le(N('a'), o('add', N('b'), ...Array(8).fill(N('k')))))
    const kinds = { fixed: [noun('k', small, { outside: 'fixed', ...sys }), ...step()], 沒寫起始值: [noun('k', small, sys), op('zero', [], ok(['k']), no()), cond('zero', L(false)), eff('zero', { k: L(0) }), ...step()], 存進去的: [n0('k', 0, small), noun('q', small), done, op('setup', ['q'], ok(['k', 'done']), no()), cond('setup', not(N('done'))), eff('setup', { k: N('q'), done: L(true) }), ...step(N('done'))] }
    for (const [name, x] of Object.entries(kinds)) { tn(`D570 每一組 ${name}，k 全部試過`, [...ab, ...x, far], 'unfinished', none); if (name !== '沒寫起始值') tn(`D570 每一組 ${name}，k 全部試過：放得夠大`, [...ab, ...x, far], 'fails', { ...none, max: { a: 40, b: 40 } }) }
    tn('D570 每一組 free，k 全部試過', [n0('a'), n0('b'), op('both', [], ok(['a', 'b'])), eff('both', { a: inc('a'), b: inc('b') }), noun('k', small, { outside: 'free', ...sys }), inv(le(N('a'), inc('b', N('k'))))], 'unfinished', none) }
  // k 只會是 0：每一組都碰得到
  tn('D570 每一組 k 只有 0', [...ab, noun('k', int(0, 0), { outside: 'fixed', ...sys }), ...step(), grow], 'holds', { max: { a: 4, b: 4 } })
  // a 自己會加減，不分組。每一步之後 a 都不超過 b
  tn('D570 自己會加減的不分組', [...ab, q, op('set', ['q'], ok(['a']), no()), cond('set', le(N('q'), N('b'))), eff('set', { a: N('q') }), op('inc', [], ok(['a', 'b'])), eff('inc', { a: inc('a'), b: inc('b') }), inv(le(N('a'), N('b')))], 'holds', { ...cap, max: { a: 8, b: 8 } })
  // 兩邊都是直接存的，不分組
  tn('D570 直接存的不分組', [n0('qty'), n0('top', 100), q, op('set', ['q'], ok(['qty']), no()), cond('set', le(N('q'), L(100))), eff('set', { qty: N('q') }), op('keep', [], ok(['top'])), eff('keep', { top: L(100) }), inv(le(N('qty'), N('top')))], 'holds', none)
  // k 是 1 時 a 最多 3，一開始 b 是 0，碰得到；b 加不上去時不會翻面。k 是 0 時誰都不動，沒有被擋下來
  const two = noun('k', int(0, 1), { outside: 'fixed', ...sys }), a3 = [...ab, two, op('up', [], ok(['a']), no()), eff('up', { a: inc('a') }), op('more', [], ok(['b']), no()), eff('more', { b: inc('b') })], in3 = inv(le(N('a'), inc('b', L(3))))
  tn('D570 沒有被擋下來的那一組不算', [...a3, cond('up', all(eq(N('k'), L(1)), lt(N('a'), L(3)))), cond('more', eq(N('k'), L(1))), in3], 'holds', cap)
  const other = [...a3, cond('up', all(eq(N('k'), L(1)), lt(N('a'), L(3)))), in3] // k 是 0 時 b 照樣加，被擋下來，a 一直是 0
  tn('D570 被擋下來的那一組碰不到', other, 'unfinished', cap)
  tn('D570 不符合 assume 的組不看', other.map(x => x.data.expression?.claims ? claim({ ...x.data.expression.claims.c, assume: eq(N('k'), L(1)) }) : x), 'holds', cap)
  // 清單的筆數和 k 比：count 和 b 一起加，k 是 1、2 時碰不到
  const log = noun('log', { type: 'list', fields: { x: B } }, { initial: [], ...sys }), row = add({ x: L(true) })
  tn('D570 清單的筆數，每一組', [log, n0('b'), noun('k', int(0), { outside: 'fixed', ...sys }), op('put', [], ok(['log', 'b'])), eff('put', { log: row, b: inc('b') }), inv(le(count('log'), inc('b', N('k'))))], 'unfinished', { ...cap, size: 4 })
  const both = [...ab, op('inc', [], ok(['a', 'b'])), eff('inc', { a: inc('a'), b: inc('b') })]
  tn('D570 每一組 k 是 free', [...both, noun('k', int(0), { outside: 'free', ...sys }), inv(le(N('a'), inc('b', N('k'))))], 'unfinished', cap)
  tn('D570 for 的每一組', [...both, noun('k', int(0)), claim({ kind: 'invariant', for: ['k'], assert: le(N('a'), inc('b', N('k'))) })], 'unfinished', cap)
  // 每一組都碰得到：a 不到 b ＋k 才加
  const upto = [...ab, op('up', [], ok(['a']), no()), cond('up', lt(N('a'), inc('b', N('k')))), eff('up', { a: inc('a') }), op('more', [], ok(['b'])), eff('more', { b: inc('b') })], bound = le(N('a'), inc('b', N('k')))
  tn('D570 每一組都碰得到', [...upto, noun('k', int(0), { outside: 'fixed', ...sys }), inv(bound)], 'holds', { ...cap, max: { a: 8, b: 8 } })

  // D571 (1)
  const n = n0('n'), put = (c, ...more) => [n, log, op('put', [], ok(['n', 'log']), no()), ...(c ? [cond('put', c)] : []), eff('put', { n: inc('n'), log: row }), ...more], upTo = k => inv(le(N('n'), L(k))), far = [...put(o('neq', count('log'), L(1000))), upTo(5)]
  tn('D571 log 擋住 n', far, 'unfinished', { size: 2 }); tn('D571 log 擋住 n，放得夠多', far, 'fails', { size: 6 }); tn('D571 log 擋住 n，自己加筆數', far, 'fails', none)
  const m = noun('m', int(), { initial: '0', ...sys })
  tn('D571 m 擋住 n', [n, m, op('put', [], ok(['n', 'm']), no()), cond('put', o('neq', N('m'), L(-100))), eff('put', { n: inc('n'), m: o('sub', N('m'), L(1)) }), upTo(5)], 'unfinished', { min: { m: -3 } })
  const three = [...put(lt(N('n'), L(3))), upTo(3)]
  tn('D571 log 放不下最後一次', three, 'unfinished', { size: 2 }); tn('D571 log 放得下', three, 'holds', { size: 3 }); tn('D571 log 放得下，自己加筆數', three, 'holds', none)
  // (2) 一路往上算
  const copied = [n0('a'), n, log, op('inc', [], ok(['a', 'log']), no()), cond('inc', o('neq', count('log'), L(1000))), eff('inc', { a: inc('a'), log: row }), op('copy', [], ok(['n'])), eff('copy', { n: N('a') }), upTo(4)]
  tn('D571 往上算：先存到 a', copied, 'unfinished', { size: 2 }); tn('D571 往上算：先存到 a，放得夠多', copied, 'fails', { size: 5 })
  // 碰到相等的那一刻，會改到它的 inc 正好被 log 擋下來；做了也不會馬上翻面（還要 copy），所以只靠「那一刻不能有被擋下來的」才看得出來
  tn('D571 相等的那一刻有人被擋下來', [...copied.slice(0, -1), upTo(2)], 'unfinished', { size: 2 }); tn('D571 相等的那一刻有人被擋下來，放得夠多', [...copied.slice(0, -1), upTo(2)], 'fails', { size: 3 })
  const flagged = [n, noun('g', B, { initial: false, ...sys }), log, op('fill', [], ok(['log'])), eff('fill', { log: row }), op('open', [], ok(['g', 'log']), no()), cond('open', eq(count('log'), L(2))), eff('open', { g: L(true), log: row }), op('inc', [], ok(['n']), no()), cond('inc', N('g')), eff('inc', { n: inc('n') }), upTo(2)]
  tn('D571 往上算：條件讀到的', flagged, 'unfinished', { size: 2 }); tn('D571 往上算：條件讀到的，放得夠多', flagged, 'fails', { size: 3, max: { n: 5 } })
  const gate = lc('gate', 'shut', { shut: { open: 'open' }, open: {} }), staged = flagged.filter(x => x.data.key !== 'g' && x.data.key !== 'open' && !x.data.anchors?.some(a => ['open', 'inc'].includes(a.operationId))).concat({ ...gate, data: { ...gate.data, ...sys } }, op('open', [], ok(['log'], { events: [{ lifecycleId: 'gate', event: 'open', whenUnavailable: 'no' }] }), no()), cond('open', eq(count('log'), L(2))), eff('open', { log: row }), cond('inc', st('gate', 'open')), eff('inc', { n: inc('n') }))
  tn('D571 往上算：條件讀到的狀態', staged, 'unfinished', { size: 2 }); tn('D571 往上算：條件讀到的狀態，放得夠多', staged, 'fails', { size: 3, max: { n: 5 } })
  // (3) 差一步就翻面
  const id = E('1', '2', '3'), en = v => ({ literal: { type: 'enum', value: v } }), ids = noun('ids', list('id', { id }), { initial: [], ...sys }), here = v => has('ids', 'id', en(v)), join = v => [op(`add${v}`, [], ok(['ids']), no()), cond(`add${v}`, not(here(v))), eff(`add${v}`, { ids: add({ id: en(v) }) })]
  const edge = (sets, ...more) => [n0('a', 5), ids, ...join('1'), ...join('2'), op('inc', [], ok(['a', 'ids']), no()), cond('inc', all(here('1'), here('2'), not(here('3')))), eff('inc', { ids: add({ id: en('3') }), ...sets }), ...more, inv(le(N('a'), L(5)))]
  tn('D571 差一步就翻面', edge({ a: inc('a') }), 'unfinished', { size: 2 }); tn('D571 差一步就翻面，放得夠多', edge({ a: inc('a') }), 'fails', { size: 3 }); tn('D571 差一步就翻面，自己加筆數', edge({ a: inc('a') }), 'fails', none)
  tn('D571 被擋的那一步不會翻面', edge({ a: o('sub', N('a'), L(1)) }), 'holds', { size: 2 })
  // 被擋下來的那一步做完會不合型別（識別值重複）：什麼都不知道，和它有沒有改到比較的東西無關。put 只改 l，放夠了一樣是沒有查完
  { const l = noun('l', list('id', { id: E('A', 'B') }), { initial: [], ...sys }), b = [n, l, noun('id', E('A', 'B')), op('put', ['id'], ok(['l'])), eff('put', { l: add({ id: N('id') }) }), op('see', [], ok(['n']), no()), cond('see', o('neq', count('l'), L(1000))), eff('see', { n: L(0) }), inv(o('lte', count('m'), L(0))), noun('m', list(null, { k: B }), { initial: [], ...sys }), op('keep', [], ok(['m']), no()), cond('keep', eq(N('n'), L(0))), eff('keep', { m: change({ k: L(true) }) })]
    for (const size of [1, 2, 3]) tn(`D571 被擋的那一步會不合型別，放 ${size} 筆`, b, 'unfinished', { size }) }
  tn('D571 看不出會不會翻面', edge({ a: N('e') }, noun('e', int(0), { definedBy: { external: true } })), 'unfinished', { size: 2 })
  // 照文字仍然抓不到的（strictness 第 55 列）：被擋的 open 做完 a 還是 5
  const later = [n0('a', 5), ids, noun('g', B, { initial: false, ...sys }), ...join('1'), ...join('2'), op('open', [], ok(['g', 'ids']), no()), cond('open', all(here('1'), here('2'), not(here('3')))), eff('open', { g: L(true), ids: add({ id: en('3') }) }), op('inc', [], ok(['a']), no()), cond('inc', N('g')), eff('inc', { a: inc('a') }), inv(le(N('a'), L(5)))]
  tn('D571 要再走幾步才翻面：照文字抓不到', later, 'holds', { size: 2 }); tn('D571 要再走幾步才翻面：放得夠多', later, 'fails', { size: 3 })
  // 每一組自己看：k 是 0 時差一步就翻面，k 是 1 時 inc 做不到
  tn('D571 差一步就翻面：只有一組', [...edge({ a: inc('a') }), noun('k', int(0, 1), { outside: 'fixed', ...sys }), cond('inc', eq(N('k'), L(0)))], 'unfinished', { size: 2 })
  // 主體的個數擋下來：每建立一輛車 n 加一
  const car = lc('car', 'on', { on: {} }), cars = [car, n, op('make', [], ok(['n'], { creates: 'car' })), eff('make', { n: inc('n') }), upTo(5)]
  tn('D571 主體個數擋住 n', cars, 'unfinished', { subjects: 2 }); tn('D571 主體個數擋住 n，放得夠多', cars, 'fails', { subjects: 6 })
}

// ═══ D572：用參數去找整個系統一份的清單，主體卻看不出是哪一個（17 章 §1.3）═══
{
  const sys = { per: 'system' }, c = lc('c', 'on', { on: {} }), flag = noun('flag', B, { initial: false, per: { lifecycleId: 'c' } }), id = noun('id', T), reach = claim({ kind: 'reachability', assert: N('flag') })
  const items = noun('items', list('id', { id: T, ok: B }), { initial: [{ id: 'A', ok: true }], ...sys }), keep = [op('keep', [], ok(['items'])), eff('keep', { items: change({ ok: L(true) }) })]
  const go = (p, params, x = {}, its = [items, ...keep]) => [c, flag, id, ...its, op('go', params, ok(['flag'], x), no()), ...(p ? [cond('go', p)] : []), eff('go', { flag: L(true) }), reach]
  const find = holds => ({ op: 'exists', list: 'items', as: 'r', holds })
  tn('D572 沒有去找', go(null, ['id']), 'holds')
  tn('D572 eq', go(find(eq(F('id'), N('id'))), ['id']), 'unfinished'); tn('D572 neq', go(find(o('neq', F('id'), N('id'))), ['id']), 'unfinished')
  tn('D572 不是識別欄位', go(find(eq(F('ok'), L(true))), ['id']), 'holds')
  tn('D572 經過 if', go(find(eq({ op: 'if', condition: F('ok'), then: F('id'), else: L('x') }, N('id'))), ['id']), 'unfinished')
  tn('D572 經過公式', [...go(find(eq(F('id'), { formula: 'same_' })), ['id']), rule({ expression: { formulas: { same_: { expression: N('id') } } } })], 'unfinished')
  tn('D572 經過 record', go(find(eq({ record: { a: F('id') } }, { record: { a: N('id') } })), ['id']), 'unfinished')
  tn('D572 ref 參數', [...go(null, ['it']), noun('it', { type: 'ref', list: 'items' })], 'unfinished')
  const has1 = eq(F('id'), N('id'))
  tn('D572 挑的值', [...go(null, [], { choices: [{ noun: 'id' }] }), choice('go', any(find(has1), L(true)))], 'unfinished')
  tn('D572 fresh 挑的值', [...go(null, [], { choices: [{ noun: 'id', fresh: true }] }), choice('go', not(find(has1)))], 'holds')
  // 用得完的 fresh 只避開同一組的值，算不出有幾個值的也一樣算去找；比大小也算
  { const k = noun('id', int(1, 9)), its = [noun('items', list('id', { id: int(1), ok: B }), { initial: [{ id: '1', ok: true }], ...sys }), ...keep], num = (t, p, x = {}, ps = []) => go(null, ps, x, its).map(z => z.data.key === 'id' ? noun('id', t) : z).concat(p)
    const fresh = { choices: [{ noun: 'id', fresh: true }] }, meets = (op = 'eq') => find(o(op, F('id'), N('id')))
    tn('D572 用不完的整數 fresh', num(int(1), choice('go', not(meets())), fresh), 'holds')
    tn('D572 用得完的整數 fresh', num(int(1, 9), choice('go', any(meets(), L(true))), fresh), 'unfinished')
    tn('D572 用得完的整數 fresh，沒有拿來比', num(int(1, 9), choice('go', o('gt', N('id'), L(0))), fresh), 'holds')
    for (const q of ['lt', 'lte', 'gt', 'gte']) tn(`D572 比大小 ${q}`, num(int(1, 9), cond('go', any(meets(q), L(true))), {}, ['id']), 'unfinished')
    tn('D572 比大小，不是識別欄位', num(int(1, 9), cond('go', any(find(all(F('ok'), o('gt', N('id'), L(0)))), L(true))), {}, ['id']), 'holds') }
  for (const [n, t, v] of [['值有限', { type: 'text', pattern: '[ABC]' }, 'unfinished'], ['當成用不完', { type: 'text', pattern: '[A-Z]{36}' }, 'holds']]) tn(`D572 文字 fresh ${n}`, [...go(null, [], { choices: [{ noun: 'id', fresh: true }] }, [noun('items', list('id', { id: t, ok: B }), { initial: [{ id: n === '值有限' ? 'A' : 'A'.repeat(36), ok: true }], ...sys }), ...keep]).filter(z => z !== id), noun('id', t), choice('go', o('neq', N('id'), L('zz'))), choice('go', any(find(eq(F('id'), N('id'))), L(true)))], v)
  tn('D572 只有 permission 讀到', go(null, ['id']).concat(cond('go', find(has1), 'no', 'permission')), 'holds')
  // 沒有操作會改的清單，不用寫 per
  const fixed = [noun('items', items.data.type, { initial: items.data.initial })]
  tn('D572 沒有人改的清單', go(find(has1), ['id'], {}, fixed), 'unfinished')
  tn('D572 不是參數', go(find(eq(F('id'), L('A'))), ['id'], {}, fixed), 'holds')
  // (2) 主體寫了是哪一個名詞：有給那個參數才知道
  const own = noun('flag', B, { initial: false, per: { noun: 'acc' } }), named = (params, p, t = T) => [noun('acc', t), own, id, ...fixed, op('go', params, ok(['flag']), no()), ...(p ? [cond('go', p)] : []), eff('go', { flag: L(true) }), reach]
  tn('D572 寫了名詞、有給參數', named(['acc', 'id'], find(has1)), 'holds'); tn('D572 寫了名詞、沒有給參數', named(['id'], find(has1)), 'unfinished'); tn('D572 寫了名詞、沒有給參數，也沒有去找', named(['id']), 'holds')
}

// ═══ 限定旁邊寫的：被擋下來的操作 held、從來沒做成的操作 never（給人看，不改結論；strictness 第 55 列）═══
{
  // refill 把 n 設成 10；a1、a2 接著各加一，之後才壞。自己決定的上限是 11（設成的數再加一次）：a2 被擋下來
  const sys = { per: 'system' }, s = (k, t, i) => noun(k, t, { initial: i, ...sys }), one = (k, ch, c, e) => [op(k, [], ok(ch), no()), cond(k, c), eff(k, e)], up = o('add', N('n'), L(1))
  const relay = [s('n', int(0), '0'), s('r', B, false), s('x', B, false), s('g', B, false), ...one('sell', ['n'], all(not(N('r')), o('gt', N('n'), L(0))), { n: o('sub', N('n'), L(1)) }), ...one('refill', ['n', 'r'], eq(N('n'), L(0)), { n: L(10), r: L(true) }), ...one('a1', ['n', 'x'], all(N('r'), not(N('x'))), { n: up, x: L(true) }), ...one('a2', ['n', 'g'], N('x'), { n: up, g: L(true) }), claim({ kind: 'invariant', assert: not(N('g')) })]
  const free = { size: undefined, subjects: undefined, wide: undefined, only: undefined }
  tn('限定 接力加兩次，被擋的那一步做完就不成立', relay, 'fails', free) // a2 做完 g 就是 true：放大一次看得到（D584 (1)）
  // 再多一步：a2 之後還要 a3 才壞，被擋的 a2 做完還成立，照舊看不出來（strictness 第 55 列）
  const longer = [...relay.slice(0, 4), s('y', B, false), ...relay.slice(4, -4), ...one('a2', ['n', 'y'], N('x'), { n: up, y: L(true) }), ...one('a3', ['n', 'g'], N('y'), { n: up, g: L(true) }), relay.at(-1)]
  const a = tn('限定 接力加三次', longer, 'holds', free)
  if (a) { check('限定 接力加三次：被擋下來的', JSON.stringify(a.held) === '[{"operation":"a2","by":["n"]}]', a.held); check('限定 接力加三次：從來沒做成的', JSON.stringify(a.never) === '["sell","a2","a3"]', a.never) }
  tn('限定 接力加兩次，放得夠大', relay, 'fails', { max: { n: 13 } })
}

// ═══ D573：清單少了一筆，存下來的 ref 可能指不到（17 章 §1.5）═══
{
  const lit = (type, value) => ({ literal: { type, value } }), sys = { per: 'system' }, inv = assert => claim({ kind: 'invariant', assert }), reach = assert => claim({ kind: 'reachability', assert }), Id = E('A', 'B', 'C'), R = opt({ type: 'ref', list: 'people' })
  const people = noun('people', list('id', { id: Id, k: B }), { initial: [{ id: 'A', k: false }, { id: 'B', k: false }], ...sys }), done = noun('done', B, { initial: false, ...sys }), on = noun('on', B, { initial: true, ...sys }), chosen = (v, t = R) => noun('chosen', t, { initial: v, ...sys })
  const isB = eq(F('id'), lit('enum', 'B')), drop = { edit: { remove: { as: 'r', where: isB } } }, go = (set, ps = []) => [op('go', ps, ok(['people', 'done', 'on'])), eff('go', { ...(set ? { people: set } : {}), done: L(true), on: L(true) })]
  const both = (name, b, sure, x = {}, always = sure) => { const r = { size: 3, ...x }; tn(`D573 ${name}：確定做得到`, [...b, reach(N('done'))], sure ? { v: 'holds', len: 1 } : 'unfinished', r); tn(`D573 ${name}：on 一直是 true`, [...b, inv(N('on'))], always ? 'holds' : 'unfinished', r) }
  // (1) 沒有寫 effect
  both('沒寫 effect，存著一筆', [people, done, on, chosen('A'), ...go()], false)
  both('沒寫 effect，是空的', [people, done, on, chosen(null), ...go()], true)
  both('沒寫 effect，沒有人存', [people, done, on, ...go()], true, { only: undefined })
  // 寫了就看得出來
  both('移除別的', [people, done, on, chosen('A'), ...go(drop)], true); both('移除指到的那一筆', [people, done, on, chosen('B'), ...go(drop)], false)
  both('只改別的欄位', [people, done, on, chosen('B'), ...go(change({ k: L(true) }))], true)
  both('只有新增', [people, done, on, chosen('B'), ...go(add({ id: lit('enum', 'C'), k: L(true) }))], true, {}, false) // 再做一次會放進兩筆 C，不知道會變成什麼：被筆數擋下來，也不能說成立（D587 (10)）
  // 同一步把 ref 清空：做完是空的
  both('沒寫 effect，同一步清空', [people, done, on, chosen('A'), op('go', [], ok(['people', 'done', 'on', 'chosen'])), eff('go', { done: L(true), on: L(true), chosen: { absent: true } })], true)
  // 存的是哪一筆不知道（mess 沒寫 effect）：移除一筆也看不出來
  const mess = [noun('m', B, { initial: false, ...sys }), op('mess', [], ok(['chosen', 'm'])), eff('mess', { m: L(true) })]
  tn('D573 不知道存的是哪一筆，移除', [people, done, on, chosen(null), ...mess, op('go', [], ok(['people', 'done']), no()), cond('go', N('m')), eff('go', { people: drop, done: L(true) }), reach(N('done'))], 'unfinished', { size: 3 })
  tn('D573 不知道存的是哪一筆，只有新增', [people, done, on, chosen(null), ...mess, op('go', [], ok(['people', 'done']), no()), cond('go', N('m')), eff('go', { people: add({ id: lit('enum', 'C'), k: L(true) }), done: L(true) }), reach(N('done'))], { v: 'holds', len: 2 }, { size: 3 })
  // 這一次一筆都沒有移除（沒有 C）：看不出存的是哪一筆也沒關係
  tn('D573 不知道存的是哪一筆，這次沒有移除', [people, done, on, chosen(null), ...mess, op('go', [], ok(['people', 'done']), no()), cond('go', N('m')), eff('go', { people: remove(eq(F('id'), lit('enum', 'C'))), done: L(true) }), reach(N('done'))], { v: 'holds', len: 2 }, { size: 3 })
  // 清單的欄位存的 ref
  const seats = v => noun('seats', list(null, { who: { type: 'ref', list: 'people' } }), { initial: v, ...sys })
  both('沒寫 effect，清單的欄位存著', [people, done, on, seats([{ who: 'A' }]), ...go()], false); both('沒寫 effect，清單是空的', [people, done, on, seats([]), ...go()], true)
  // (2) ref 屬於某一種主體：沒有全部放進來時，別的可能有存
  const car = lc('car', 'x', { x: {} }), lead = noun('lead', R, { initial: null, per: { lifecycleId: 'car' } }), p = noun('p', { type: 'ref', list: 'people' })
  // 有操作會寫，別的主體才可能存著；從來沒有操作會寫、一開始又是空的，直接略過
  const wr = (...by) => [p, op('set', [...by, 'p'], ok(['lead'])), eff('set', { lead: N('p') })]
  both('主體存的，沒有人會寫，移除一筆', [people, done, on, car, lead, ...go(drop)], true, { subjects: 1 }); both('主體存的，沒有人會寫，沒寫 effect', [people, done, on, car, lead, ...go()], true, { subjects: 1 })
  both('主體存的，移除一筆', [people, done, on, car, lead, ...wr(), ...go(drop)], false, { subjects: 1 }); both('主體存的，沒寫 effect', [people, done, on, car, lead, ...wr(), ...go()], false, { subjects: 1 }); both('主體存的，只有新增', [people, done, on, car, lead, ...go(add({ id: lit('enum', 'C'), k: L(true) }))], true, { subjects: 1 }, false)
  const acc = noun('acc', E('X', 'Y')), mine = noun('lead', R, { initial: null, per: { noun: 'acc' } })
  both('名詞指出來的，全部放進來', [people, done, on, acc, mine, ...go(drop)], true, { subjects: 2 }); both('名詞指出來的，只放一個', [people, done, on, acc, mine, ...wr('acc'), ...go(drop)], false, { subjects: 1 })
  // 全部放進來，其中一個不知道存的是哪一筆
  tn('D573 名詞指出來的，全部放進來，有一個不知道', [people, done, on, acc, mine, mess[0], op('mess', ['acc'], ok(['lead', 'm'])), eff('mess', { m: L(true) }), op('go', [], ok(['people', 'done']), no()), cond('go', N('m')), eff('go', { people: drop, done: L(true) }), reach(N('done'))], 'unfinished', { size: 3, subjects: 2 })
  // 全部放進來，其中一個存著 B：移除 B 之後不合型別
  tn('D573 名詞指出來的，全部放進來，有人存著', [people, done, on, acc, mine, p, op('set', ['acc', 'p'], ok(['lead'])), eff('set', { lead: N('p') }), ...go(drop), inv(N('on'))], 'unfinished', { size: 3, subjects: 2 })
}

// ═══ D570 (2)：和主張無關的名詞，好幾個 effect 算出不同（17 章 §1.4）═══
{
  const sys = { per: 'system' }, reach = claim({ kind: 'reachability', assert: N('done') }), done = noun('done', B, { initial: false, ...sys })
  const two = (z, a, b) => [done, z, op('go', [], ok(['done', 'z'])), eff('go', { done: L(true), z: a }), eff('go', { z: b }), reach]
  // 一定合型別：不影響這一步確不確定
  tn('D570 無關的名詞兩個 effect 不同，一定合型別', two(noun('z', B, { initial: false, ...sys }), L(true), L(false)), { v: 'holds', len: 1 }, { only: undefined })
  // 其中一個看不出一定合型別（有上限的整數加一）：另外多算一步「不知道會變成什麼」
  tn('D570 無關的名詞兩個 effect 不同，可能不合型別', two(noun('z', { type: 'integer', min: '0', max: '5' }, { initial: 0, ...sys }), o('add', N('z'), L(1)), L(0)), 'unfinished', { only: undefined })
}

// ═══ D574：可能落在缺口的表、不知道有哪幾筆的清單；D573 (3) 清單也屬於主體（17 章 §1.5）═══
{
  const sys = { per: 'system' }, lit = (type, value) => ({ literal: { type, value } }), inv = assert => claim({ kind: 'invariant', assert }), reach = assert => claim({ kind: 'reachability', assert }), bool = (k, v = false) => noun(k, B, { initial: v, ...sys })
  // (1) mess 之後 m 不知道、d 是 true：late 的條件確定不通過。表補成某些值會落在缺口時，作者可能補更前面的 early
  const late = claim({ kind: 'absence', after: L(true), never: hap('go', 'late') }), fail = k => ({ key: k, kind: 'failure', changes: [] })
  const tab = (m, rules) => [m, bool('d'), op('mess', [], ok(['m', 'd'])), eff('mess', { d: L(true) }), op('go', [], fail('early'), fail('late'), fail('deny'), ok()), cond('go', not(N('d')), 'late'), rule({ anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 't', inputs: ['m'], rules: rules.map(([m, result]) => ({ when: { m }, then: { result } })) } }), late]
  const mb = bool('m', true), mi = noun('m', int(0, 5), { initial: 1, ...sys }), me = noun('m', E('x', 'y', 'z'), { initial: 'x', ...sys })
  tn('D574 表 少一列', tab(mb, [[true, 'ok']]), 'unfinished'); tn('D574 表 寫滿', tab(mb, [[true, 'ok'], [false, 'deny']]), { v: 'fails', len: 2 }); tn('D574 表 寫滿，有更前面的', tab(mb, [[true, 'ok'], [false, 'early']]), 'unfinished')
  tn('D574 表 整數有一段沒寫', tab(mi, [[{ gte: '1' }, 'ok']]), 'unfinished'); tn('D574 表 整數寫滿', tab(mi, [[{ gte: '1' }, 'ok'], ['0', 'deny']]), { v: 'fails', len: 2 })
  tn('D574 表 enum 少一個', tab(me, [[['x', 'y'], 'ok']]), 'unfinished'); tn('D574 表 enum 寫滿', tab(me, [[['x', 'y'], 'ok'], ['z', 'deny']]), { v: 'fails', len: 2 })
  // 另一張表寫滿、這一張少一列：一樣
  tn('D574 表 兩張，一張少一列', [...tab(mb, [[true, 'ok']]).slice(0, -1), bool('q'), rule({ anchors: [{ operationId: 'go', kind: 'condition' }], decisionTable: { key: 't2', inputs: ['q'], rules: [{ when: { q: true }, then: { result: 'deny' } }, { when: { q: false }, then: { result: 'ok' } }] } }), late], 'unfinished')

  // (2) clear 沒寫 effect，之後 ls 可能是空的：go 沒有東西可以給
  const Id = E('A', 'B', 'C'), ls = noun('ls', list('id', { id: Id }), { initial: [{ id: 'A' }], ...sys }), xs = { x: noun('x', { type: 'ref', list: 'ls' }), o: noun('x', opt({ type: 'ref', list: 'ls' })) }
  const no3 = { size: 3 }, give = (x, clr, how) => [ls, x, bool('g'), bool('c'), op('clear', [], ok(['ls', 'c'])), eff('clear', { c: L(true), ...clr }), how === 'choice' ? op('go', [], ok(['g'], { choices: [{ noun: 'x' }] }), no()) : op('go', ['x'], ok(['g']), no()), cond('go', N('c')), eff('go', { g: L(true) }), inv(not(N('g')))]
  tn('D574 ref 參數，清單不知道', give(xs.x, {}), 'unfinished', no3); tn('D574 ref 參數，清單看得出來', give(xs.x, { ls: add({ id: lit('enum', 'B') }) }), { v: 'fails', len: 2 }, no3); tn('D574 ref 參數，可以不給', give(xs.o, {}), { v: 'fails', len: 2 }, no3)
  tn('D574 挑的 ref，清單不知道', give(xs.x, {}, 'choice'), 'unfinished', no3); tn('D574 挑的 ref，清單看得出來', give(xs.x, { ls: add({ id: lit('enum', 'B') }) }, 'choice'), { v: 'fails', len: 2 }, no3); tn('D574 挑的 ref，可以沒有', give(xs.o, {}, 'choice'), { v: 'fails', len: 2 }, no3)
  // 有保證也不能靠它：最後一定會 g，只在 go 一直做得到時才成立
  tn('D574 ref 參數，保證做不到', [...give(xs.x, {}).slice(0, -1), must('go'), claim({ kind: 'eventually', when: N('c'), assert: N('g') })], 'unfinished', no3)
  tn('D574 ref 參數，可以不給，保證做得到', [...give(xs.o, {}).slice(0, -1), must('go'), claim({ kind: 'eventually', when: N('c'), assert: N('g') })], 'holds', no3)

  // D573 (3)：每個帳號各有一份 seats，整個系統存著 pick。pick 是 A，這次碰到的那一份還有 A 才確定
  const acc = noun('acc', E('X', 'Y')), own = { per: { noun: 'acc' } }, R = opt({ type: 'ref', list: 'seats' }), seats = noun('seats', list('id', { id: Id }), { initial: [{ id: 'A' }, { id: 'B' }], ...own }), pick = noun('pick', R, { initial: 'A', ...sys }), isA = eq(F('id'), lit('enum', 'A'))
  const drop = (set, ...x) => [acc, seats, ...x, bool('done'), op('go', ['acc'], ok(['seats', 'done'])), eff('go', { ...(set ? { seats: set } : {}), done: L(true) }), reach(N('done'))], two = { size: 3, subjects: 2 }
  tn('D573 清單屬於主體，整個系統存的還在', drop(remove(not(isA)), pick), { v: 'holds', len: 1 }, two); tn('D573 清單屬於主體，整個系統存的不在這一份', drop(remove(isA), pick), 'unfinished', two); tn('D573 清單屬於主體，沒寫 effect', drop(null, pick), 'unfinished', two); tn('D573 清單屬於主體，只有新增', drop(add({ id: lit('enum', 'C') }), pick), { v: 'holds', len: 1 }, two)
  tn('D573 清單屬於主體，整個系統存的是空的', drop(remove(isA), { ...pick, data: { ...pick.data, initial: null } }), { v: 'holds', len: 1 }, two)
  // 同一個帳號存的：指自己那一份，移除別的不影響；別的帳號存著 A，看不出來
  const mine = v => noun('mine', R, { initial: v, ...own })
  tn('D573 清單屬於主體，同一種存的，都是空的', drop(remove(isA), mine(null)), { v: 'holds', len: 1 }, two); tn('D573 清單屬於主體，同一種存的，移除別的', drop(remove(not(isA)), mine('A')), { v: 'holds', len: 1 }, two); tn('D573 清單屬於主體，同一種存的，移除那一筆', drop(remove(isA), mine('A')), 'unfinished', two)
  // 這一步才存進去的，不是這次碰到的那一份有的
  const put = v => [acc, seats, { ...pick, data: { ...pick.data, initial: null } }, bool('done'), op('go', ['acc'], ok(['pick', 'done', 'seats'])), eff('go', { pick: lit('enum', v), done: L(true), seats: change({ id: F('id') }) }), reach(N('done'))]
  tn('D573 清單屬於主體，存進去的在這一份', put('A'), { v: 'holds', len: 1 }, two); tn('D573 清單屬於主體，存進去的不在這一份', put('C'), 'unfinished', two)

  // D575 (1)：存進去的從別處來。pins 整個系統一份、存著 A；seats、lead1、lead2 每個帳號各一份
  const pins = noun('pins', R, { initial: 'A', ...sys }), l1 = noun('lead1', R, { initial: null, ...own }), l2 = noun('lead2', R, { initial: null, ...own }), x = noun('x', { type: 'ref', list: 'seats' })
  const store = (from, more = {}, ps = [], ...b) => [acc, seats, pins, l1, l2, x, bool('done'), bool('m'), ...b, op('go', ['acc', ...ps], ok(['lead2', 'done', ...Object.keys(more)]), no()), ...(b.length ? [cond('go', N('m'))] : []), eff('go', { lead2: from, done: L(true), ...more })]
  const mess = (k, ...ps) => [op('mess', ps, ok([k, 'm'])), eff('mess', { m: L(true) })], can = reach(N('done')), never = inv(any(not(N('done')), N('done')))
  tn('D575 從整個系統存進來，找得到', [...store(N('pins')), can], { v: 'holds', len: 1 }, two); tn('D575 從整個系統存進來，同一步移除了', [...store(N('pins'), { seats: remove(isA) }), can], 'unfinished', two)
  tn('D575 從整個系統存進來，不知道是哪一筆', [...store(N('pins'), {}, [], ...mess('pins')), can], 'unfinished', two); tn('D575 從自己這一種存進來，不知道是哪一筆', [...store(N('lead1'), {}, [], ...mess('lead1', 'acc')), can], { v: 'holds', len: 2 }, two)
  // 參數：給這一份有的就確定；呼叫的人也可能給別份的
  tn('D575 從參數存進來，做得到', [...store(N('x'), {}, ['x']), can], { v: 'holds', len: 1 }, two); tn('D575 從參數存進來，可能是別份的', [...store(N('x'), {}, ['x']), never], 'unfinished', two); tn('D575 參數沒有存進去', [...store({ absent: true }, {}, ['x']), never], 'holds', two)
  // 存 ref 的名詞和主張無關時也不能先篩掉：直接看預設篩選的結論（tn 比整份和篩過的時候，有一邊是沒有查完就算過）
  {
    const cur = noun('cur', R, { initial: null, ...sys }), mine = noun('mine', R, { initial: null, ...own }), e = bool('e'), sift = { size: 3, subjects: 2, only: undefined }, mk = (k, ...ps) => [op('mess', ps, ok([k, 'e'])), eff('mess', { e: L(true) })]
    const keep = (to, from, ps, ...b) => [acc, seats, cur, mine, l1, x, e, bool('done'), ...b, op('go', ['acc', ...ps], ok([to, 'done']), no()), ...(b.length ? [cond('go', N('e'))] : []), eff('go', { [to]: from, done: L(true) })]
    tn('D575 預設篩選，從整個系統存進來', [...keep('mine', N('cur'), [], ...mk('cur')), can], 'unfinished', sift)
    tn('D575 預設篩選，從參數存進來', [...keep('mine', N('x'), ['x']), never], 'unfinished', sift)
    tn('D575 預設篩選，存到整個系統', [...keep('cur', N('lead1'), [], ...mk('lead1', 'acc')), never], 'unfinished', sift)
    tn('D575 預設篩選，從自己這一種存進來', [...keep('mine', N('lead1'), [], ...mk('lead1', 'acc')), can], { v: 'holds', len: 2 }, sift)
    // 整份清單換掉，裡面的欄位存著 ref
    const rows = (k, per, v) => noun(k, list('id', { id: Id, to: R }), { initial: v, ...per })
    tn('D575 預設篩選，整份清單從整個系統存進來', [acc, seats, rows('from', sys, []), rows('into', own, []), e, bool('done'), ...mk('from'), op('go', ['acc'], ok(['into', 'done']), no()), cond('go', N('e')), eff('go', { into: N('from'), done: L(true) }), can], 'unfinished', sift)
  }
  // 只看這一步新增或改到的：原本那一筆和這一步無關
  const pl = noun('pl', list('id', { id: Id, to: R }), { initial: [{ id: 'A', to: 'A' }], ...sys }), row = (set, ...ps) => [acc, seats, pl, x, bool('done'), op('go', ps, ok(['pl', 'done'])), eff('go', { pl: set, done: L(true) }), can]
  tn('D573 只看改到的，新增一筆空的', row(add({ id: lit('enum', 'B') })), { v: 'holds', len: 1 }, two); tn('D573 只看改到的，新增一筆有存的', row(add({ id: lit('enum', 'B'), to: lit('enum', 'A') })), 'unfinished', two); tn('D573 只看改到的，移除', row(remove()), { v: 'holds', len: 1 }, two)

  // 存著 ref 的主體有限又不多：沒有給個數時自己全部放進來；做不到就寫出來
  const people = noun('people', list('id', { id: Id }), { initial: [{ id: 'A' }, { id: 'B' }], ...sys }), lead = t => [noun('acc', t), noun('lead', opt({ type: 'ref', list: 'people' }), { initial: null, ...own }), people, bool('done'), noun('p', { type: 'ref', list: 'people' }), op('set', ['acc', 'p'], ok(['lead'])), eff('set', { lead: N('p') }), op('go', [], ok(['people', 'done'])), eff('go', { people: remove(isA), done: L(true) }), reach(N('done'))], free = { subjects: undefined, size: 3, only: undefined }
  tn('D573 自己放全部的主體，3 個', lead(E('X', 'Y', 'Z')), { v: 'holds', len: 1 }, free)
  // 一開始就存著 A：沒有碰過的、碰到但沒有改到的，都不在走過的資料裡，也要看
  const held = (t, first, gone, touch) => [noun('acc', t), noun('lead', opt({ type: 'ref', list: 'people' }), { initial: first, ...own }), people, bool('done'), op('go', touch ? ['acc'] : [], ok(['people', 'done']), no()), ...(touch ? [cond('go', { op: 'isPresent', args: [N('lead')] })] : []), eff('go', { people: remove(gone), done: L(true) }), reach(N('done'))]
  for (const [how, r] of [['自己放', free], ['放 2 個', { ...free, subjects: 2 }]]) for (const touch of [false, true]) {
    const s = `D573 一開始就存著，${how}，${touch ? '碰到但沒有改到' : '沒有碰過'}`
    tn(`${s}，移除那一筆`, held(E('P', 'Q'), 'A', isA, touch), 'unfinished', r); tn(`${s}，移除別的`, held(E('P', 'Q'), 'A', not(isA), touch), { v: 'holds', len: 1 }, r)
  }
  tn('D573 一開始就存著，只有一個主體，碰到但沒有改到', held(E('P'), 'A', isA, true), 'unfinished', free)
  for (const [n, t] of [['5 個', E('V', 'W', 'X', 'Y', 'Z')], ['無限個', { type: 'text' }]]) { const a = tn(`D573 自己放全部的主體，${n}`, lead(t), 'unfinished', free); if (a) check(`D573 自己放全部的主體，${n}：寫出原因`, /沒有全部放進來/.test(a.reason) && a.limits.includes('subjects'), a) }
}

// ═══ D576：when 沒有成立過的「成立」不採用（17 章 §5.1）。D586 (1) 取代了它：recoverability 只往上加，題目照舊要過 ═══
{
  const sys = { per: 'system' }, Id = E('A', 'B', 'C'), l = noun('l', list('id', { id: Id, last: B }), { initial: [], ...sys }), x = noun('x', Id), stuck = noun('stuck', B, { initial: false, ...sys })
  const free = { size: undefined, only: undefined, subjects: undefined }, others = count('l'), isIn = has('l', 'id', N('x'))
  // 新增一筆，已經有 most 筆時 last 是 true。when：有一筆 last；assert：stuck 是 true，沒有操作會設，所以 when 成立之後一定回不去
  const fill = most => [l, x, stuck, op('put', ['x'], ok(['l'])), eff('put', { l: add({ id: N('x'), last: { op: 'if', condition: o('gte', others, L(most)), then: L(true), else: L(false) } }) }), claim({ kind: 'recoverability', when: some('l', eq(F('last'), L(true))), assert: N('stuck') })]
  // 同一個 x 放兩次會不合型別，之後什麼都不知道，所以會重複的一直說不出確定的反例；先放 2 筆沒有查完，才改從 1 筆開始
  const guard = most => [...fill(most).slice(0, 3), op('put', ['x'], ok(['l']), no()), cond('put', not(isIn)), ...fill(most).slice(4)]
  for (const [how, b] of [['會重複', fill(2)], ['不會重複', guard(2)]]) { const a = tn(`D576 滿 2 筆才標記，${how}`, b, how === '會重複' ? 'unfinished' : 'fails', free); if (a) check(`D576 滿 2 筆才標記，${how}：不是只看 1 筆`, !(a.verdict === 'holds' && a.vacuous), a) }
  tn('D576 滿 2 筆才標記，放 3 筆', guard(2), { v: 'fails', len: 3 }, { ...free, size: 3 })
  // 種子 320429 照抄：已經有 2 筆別的時 k 才是 true。別的 c 可以重複新增、走到不知道，所以不是確定的反例，可是也不能說成立
  { const mine = { per: { lifecycleId: 'c' } }, id = noun('id', E('i1', 'i2', 'i3')), P = { kind: 'fsm', id: 'p', initial: 's0', states: { s0: { on: { x: 's1' } }, s1: { on: { x: 's2' } }, s2: { on: { x: 's1' } } } }, Q = { kind: 'fsm', id: 'q', initial: 's0', states: { s0: { on: { x: 's0' } }, s1: { on: { x: 's0' } } } }, at = (...ms) => ms.map(member => ({ member, event: 'x' }))
    const b = [noun('b0', B, { initial: true, ...mine }), noun('b1', B, { initial: true, ...mine }), noun('o', opt(E('X', 'Y')), { initial: null, ...mine }), noun('v', B), id, noun('L', list('id', { id: E('i1', 'i2', 'i3'), k: B }), { initial: [], ...mine }), { kind: 'lifecycle', data: { key: 'c', kind: 'composition', id: 'c', defs: { P, Q }, members: { p: 'P', q: 'Q' }, events: { ep: at('p'), eq: at('q'), both: at('p', 'q') } } },
      op('op0', ['v'], ok([], { events: [{ lifecycleId: 'c', event: 'both', whenUnavailable: 'no' }] }), no()), op('op1', ['id'], ok(['L']), no()), cond('op1', { state: { lifecycleId: 'c', member: 'p' }, in: ['s0'] }), eff('op1', { L: add({ id: N('id'), k: { op: 'if', condition: o('lt', count('L', not(eq(F('id'), N('id')))), L(2)), then: L(false), else: L(true) } }) }),
      op('op2', [], ok(['o']), no()), cond('op2', eq(N('b1'), L(false))), eff('op2', { o: { absent: true } }), claim({ kind: 'recoverability', assert: o('isPresent', N('o')), when: some('L', eq(F('k'), N('b0'))) })]
    tn('D576 種子 320429', b, 'unfinished', free) }
  // 前提成立過的照舊採用：要 3 筆才有路
  const two = [noun('a', list('id', { id: Id }), { initial: [], ...sys }), x, noun('go', B, { initial: false, ...sys }), op('put', ['x'], ok(['a']), no()), cond('put', not(has('a', 'id', N('x')))), eff('put', { a: add({ id: N('x') }) }), op('fin', [], ok(['go']), no()), cond('fin', o('gte', count('a'), L(3))), eff('fin', { go: L(true) }), claim({ kind: 'recoverability', assert: N('go') })]
  { const a = tn('D576 沒有寫 when，要 3 筆才有路', two, 'holds', free); if (a) check('D576 沒有寫 when：不是空的', a.vacuous === false && a.chosen.size.a === 3, a) }
}

// ═══ D584：限定擋下來的一步，放大一次再看；型別自己的上下限走到底（17 章 §5.1）═══
const free = { size: undefined, only: undefined, subjects: undefined, wide: undefined }
{
  const sys = { per: 'system' }, fr = n => ({ choices: [{ noun: n, fresh: true }] }), inv = assert => claim({ kind: 'invariant', assert }), up = n => o('add', N(n), L(1)), V = v => ({ literal: { type: 'enum', value: v } })
  const a = noun('a', int(), { initial: '0', ...sys }), safe = noun('safe', B, { initial: true, ...sys }), z = noun('z', T), rows = noun('rows', list('id', { id: T }), { initial: [], ...sys })
  const put = (k, c, set, changes) => [op(k, [], ok(['rows', ...changes], fr('z')), no()), ...(c ? [cond(k, c)] : []), eff(k, { rows: add({ id: N('z') }), ...set })], more = put('more', null, {}, []), off = [op('off', [], ok(['safe']), no()), cond('off', not(some('rows'))), eff('off', { safe: L(false) })]
  // 17 章的例子（m 換成清單的筆數；一筆都沒有時才關得掉 safe，所以 inc 過就關不掉）：安全的那一支一開始就看得到翻面；不安全的那一支要 3 筆才做得到，做完是第 4 筆。放大到 3 筆又被擋下來，做完主張就不成立：沒有查完。放得下 4 筆就是不成立
  const two = [a, safe, z, rows, ...more, ...off, ...put('inc', any(all(N('safe'), o('lte', N('a'), L(0))), all(not(N('safe')), eq(count('rows'), L(3)))), { a: up('a') }, ['a']), inv(any(N('safe'), o('lte', N('a'), L(0))))]
  tn('D584 兩支寫在同一個操作', two, 'unfinished', { ...free, size: 2 })
  tn('D584 兩支寫在同一個操作，放 4 筆', two, 'fails', { ...free, size: 4 })
  // 翻面往同一個方向、沒被擋時看過，放大一次也沒有反例：成立。k 是 3 的時候要 3 筆，2 筆時有一步做完會翻面
  const k = noun('k', int(0, 3), { initial: '1', ...sys }), q = noun('q', int(0, 3)), merged = noun('merged', B, { initial: false, ...sys })
  const enough = [k, q, merged, z, rows, ...more, op('setK', ['q'], ok(['k']), no()), cond('setK', not(N('merged'))), eff('setK', { k: N('q') }), op('merge', [], ok(['merged']), no()), cond('merge', o('gte', count('rows'), N('k'))), eff('merge', { merged: L(true) }), inv(any(not(N('merged')), o('gte', count('rows'), N('k'))))]
  tn('D584 筆數夠了才合併，放 2 筆', enough, 'holds', { ...free, size: 2 })
  tn('D584 忘了檢查筆數', enough.filter(b => b.data.anchors?.[0].operationId !== 'merge' || b.data.anchors[0].kind !== 'condition'), 'fails', { ...free, size: 2 })
  // 放大之後，late 才做得到、做完又超出：它讓比較翻面只在被擋的一步看得到，不能靠別的操作看過就算。給 2 筆是沒有查完；自己決定筆數時再加一筆，late 沒有被擋，成立
  const late = [a, safe, z, rows, ...more, ...put('inc', all(N('safe'), o('lte', N('a'), L(0))), { a: up('a') }, ['a']), ...put('late', all(N('safe'), o('lte', N('a'), L(0)), eq(count('rows'), L(3))), { a: up('a') }, ['a']), inv(any(N('safe'), o('lte', N('a'), L(0))))]
  tn('D584 放大之後才做得到的又被擋', late, 'unfinished', { ...free, size: 2 })
  tn('D584 放大之後才做得到的，自己加筆數', late, 'holds', free)

  // 被擋的一步做完，主張就不成立。主張裡沒有數字、條件裡也沒有筆數：有 A、B 才做得到，做完多一筆 C
  const Id = E('A', 'B', 'C'), x = noun('x', Id), g = noun('g', B, { initial: false, ...sys }), ls = k => noun(k, list('id', { id: Id }), { initial: [], ...sys }), isIn = (l, v) => has(l, 'id', v), ab = l => all(isIn(l, V('A')), isIn(l, V('B')), not(isIn(l, V('C'))))
  const fill = l => [ls(l), op(`put_${l}`, ['x'], ok([l]), no()), cond(`put_${l}`, all(not(isIn(l, N('x'))), not(eq(N('x'), V('C'))))), eff(`put_${l}`, { [l]: add({ id: N('x') }) })], c = { id: V('C') }
  const bad = (...ms) => [op('bad', [], ok(['g', ...ms]), no()), cond('bad', all(...ms.map(ab))), eff('bad', { g: L(true), ...Object.fromEntries(ms.map(m => [m, add(c)])) })]
  tn('D584 被擋的一步做完就不成立', [x, g, ...fill('l'), ...bad('l'), inv(not(N('g')))], { v: 'fails', len: 3 }, free)
  tn('D584 同一步被兩份清單擋住，一起放大', [x, g, ...fill('l'), ...fill('m'), ...bad('l', 'm'), inv(not(N('g')))], { v: 'fails', len: 5 }, free)
  tn('D584 被擋的一步做完還是成立', [x, g, ...fill('l'), ...bad('l'), inv(any(not(N('g')), isIn('l', V('C'))))], 'holds', free)
  // 只是可能做得到的也算：找不到確定的反例，沒有查完
  const sees = noun('sees', B, { definedBy: { external: true } })
  tn('D584 被擋的一步只是可能做得到', [x, g, sees, ...fill('l'), ...bad('l'), cond('bad', N('sees')), inv(not(N('g')))], 'unfinished', free)
  // absence：做之前 after 成立過才算；until 之後就不看了
  const open = [noun('on', B, { initial: false, ...sys }), op('open', [], ok(['on']), no()), eff('open', { on: L(true) })], abs = (after, until) => claim({ kind: 'absence', after, ...(until ? { until } : {}), never: hap('bad', 'ok') })
  tn('D584 absence 被擋的一步就是 never', [x, g, ...open, ...fill('l'), ...bad('l'), abs(hap('open'))], { v: 'fails', len: 4 }, free)
  tn('D584 absence 要先 open 才做得到，open 之後就不看', [x, g, ...open, ...fill('l'), ...bad('l'), cond('bad', N('on')), abs(not(N('on')), N('on'))], 'holds', free)
  // 做完那一刻 after 才成立，never 當下也成立
  tn('D584 absence 那一刻 after 才成立', [x, g, ...fill('l'), ...bad('l'), claim({ kind: 'absence', after: N('g'), never: isIn('l', V('C')) })], { v: 'fails', len: 3 }, free)

  // (2) 型別自己的上下限不是限定，走得完就走到底
  const n = hi => noun('n', int(0, hi), { initial: '0', ...sys }), inc = c => [op('inc', [], ok(['n']), no()), ...(c ? [cond('inc', c)] : []), eff('inc', { n: up('n') })], low = inv(o('gte', N('n'), L(0)))
  tn('D584 n 是 0 到 3，加到第 4 次', [n(3), ...inc(), low], 'unfinished', free)
  tn('D584 n 是 0 到 60，加到底', [n(60), ...inc(), low], 'unfinished', free)
  tn('D584 n 是 0 到 60，到 60 就不加', [n(60), ...inc(o('lt', N('n'), L(60))), low], 'holds', free)
  { const r = tn('D584 n 是 0 到 1000000，走不完', [n(1000000), ...inc(), low], 'unfinished', { ...free, maxStates: 2000 }); if (r) check('D584 n 是 0 到 1000000：位置是 n', /^碰不到門檻：n /.test(r.reason), r) }
  tn('D584 n 是 0 到 1000000，走不完也找得到反例', [n(1000000), ...inc(), inv(o('lte', N('n'), L(5)))], { v: 'fails', len: 6 }, { ...free, maxStates: 2000 })
  { const r = tn('D584 n 是 0 到 1000000，沒有被擋', [n(1000000), ...inc(o('lt', N('n'), L(3))), low], 'holds', { ...free, maxStates: 2000 }); if (r) check('D584 n 是 0 到 1000000，沒有被擋：不是限定', !r.limits.includes('max'), r) }
  // (3) 要存進去的名詞的型別上下限也要試，剛好超出的那一個不合型別
  const save = t => [noun('n', int(0, 100), { initial: '0', ...sys }), noun('p', t), op('save', ['p'], ok(['n'])), eff('save', { n: N('p') }), low]
  tn('D584 存進 0 到 100，參數可以是 101', save(int(0)), 'unfinished', free)
  tn('D584 存進 0 到 100，參數可以是 −1', save(int(undefined, 100)), 'unfinished', free)
  tn('D584 存進 0 到 100，參數也是 0 到 100', save(int(0, 100)), 'holds', free)
  // (4) 小的 maxItems：起始要試 2 筆，再加一次就到 3，直接放到 3，第 4 筆不合型別看得到；9 太大，照舊只列限定
  const d = noun('d', B, { initial: false, ...sys }), lim = max => [d, z, noun('rows', list('id', { id: T }, { maxItems: max }), { initial: [], ...sys }), ...put('add1', null, { d: L(false) }, ['d']), inv(not(N('d')))]
  { const r = tn('D584 最多 3 筆', lim(3), 'unfinished', free); if (r) check('D584 最多 3 筆：放到 3', r.chosen.size.rows === 3, r.chosen) }
  tn('D584 最多 4 筆，差太多', lim(4), 'holds', free)
  { const r = tn('D584 最多 9 筆', lim(9), 'holds', free); if (r) check('D584 最多 9 筆：列限定', r.limits.includes('size'), r.limits) }
}

// ═══ D585：好幾個主體、fresh 的值先被用掉（17 章 §1.1、§5.1、§5.3、§6）═══
{
  const sys = { per: 'system' }, van = noun('van', T), pv = { per: { noun: 'van' } }, fr = n => ({ choices: [{ noun: n, fresh: true }] }), inv = assert => claim({ kind: 'invariant', assert }), up = n => o('add', N(n), L(1)), one = (k, ps, ch, c, e, x) => [op(k, ps, ok(ch, x), no()), ...(c ? [cond(k, c)] : []), eff(k, e)]
  const limit = (name, a, what, want) => { if (a) check(`${name}：限定`, a.limits.includes(what) === want, a.limits) }
  // (1) pass 要別的兩輛車都投過票：2 輛時從來沒做過，3 輛才看得到
  const votes = noun('votes', list('id', { id: T }), { initial: [], ...sys }), voted = noun('voted', B, { initial: false, ...pv }), passed = noun('passed', B, { initial: false, ...pv })
  const vote = need => [van, votes, voted, passed, ...one('vote', ['van'], ['votes', 'voted'], not(N('voted')), { votes: add({ id: N('van') }), voted: L(true) }), ...one('pass', ['van'], ['passed'], o('gte', count('votes', not(eq(F('id'), N('van')))), L(need)), { passed: L(true) }), inv(not(hap('pass', 'ok')))]
  tn('D585 別的兩輛都投過票', vote(2), { v: 'fails', len: 3 }, free)
  { const a = tn('D585 別的三輛都投過票，看不到', vote(3), 'holds', free); limit('D585 別的三輛都投過票', a, 'subjects', true) } // strictness 第 55 列
  // (2) 只有 a 這輛車做得到：放 2 輛就沒有一步要動到放不下的那一輛，碰不到 5 就是真的碰不到
  const n = noun('n', int(0), { initial: '0', ...sys }), done = noun('done', B, { initial: false, ...pv }), go = c => [van, n, done, ...one('go', ['van'], ['n', 'done'], all(not(N('done')), ...c), { n: up('n'), done: L(true) })], max = v => inv(o('lte', N('n'), L(v)))
  { const a = tn('D585 只有 a 做得到，不看門檻', [...go([eq(N('van'), L('a'))]), max(5)], 'holds', free); limit('D585 只有 a 做得到', a, 'subjects', true) }
  tn('D585 每一輛都做得到，碰不到 5', [...go([]), max(5)], 'unfinished', free)
  tn('D585 每一輛都做得到，不超過 1', [...go([]), max(1)], { v: 'fails', len: 2 }, free)
  // free 的名詞隨時會變，不算動過
  tn('D585 只有 a 做得到，車另外有隨時會變的', [...go([eq(N('van'), L('a')), not(N('rain'))]), noun('rain', B, { initial: false, outside: 'free', ...pv }), max(5)], 'holds', { ...free, subjects: 2 })
  // (3) recoverability 放大一次：bad 做完就回不去，剛好被 2 筆擋住
  const V = v => ({ literal: { type: 'enum', value: v } }), Id = E('A', 'B', 'C'), x = noun('x', Id), g = noun('g', B, { initial: false, ...sys }), isIn = (l, v) => has(l, 'id', v), ls = k => noun(k, list('id', { id: Id }), { initial: [], ...sys })
  const fill = (l, most) => [ls(l), ...one(`put_${l}`, ['x'], [l], all(not(isIn(l, N('x'))), ...(most ? [not(eq(N('x'), V('C')))] : [])), { [l]: add({ id: N('x') }) })], back = claim({ kind: 'recoverability', assert: not(N('g')) })
  const bad = (...c) => one('bad', [], ['g', 'l'], all(isIn('l', V('A')), isIn('l', V('B')), not(isIn('l', V('C'))), ...c), { g: L(true), l: add({ id: V('C') }) })
  tn('D585 回不去的那一步剛好被擋', [x, g, ...fill('l', true), ...bad(), back], { v: 'fails', len: 3 }, free)
  // 另一步被另一份清單擋住：兩組，不重走，照原本的答案（D586 (4)）
  { const a = tn('D586 兩步各被不同的清單擋住', [x, g, ...fill('l', true), ...fill('m'), ...bad(some('m')), back], 'holds', free); limit('D586 兩步各被不同的清單擋住', a, 'size', true) }
  // (4) 建立了別種主體，之後的事是它做的：別的帳號也做得到
  const acc = noun('acc', T), pa = { per: { noun: 'acc' } }, f0 = noun('f0', B, { initial: false, ...sys }), allowed = noun('allowed', B, { initial: false, ...pa }), car = { kind: 'lifecycle', data: { key: 'car', initial: 'p', states: { p: { on: {} } }, ...pv } }
  tn('D585 別的帳號建立的車', [acc, van, f0, allowed, car, ...one('allow', ['acc'], ['allowed'], null, { allowed: L(true) }), op('spawn', ['acc', 'van'], ok([], { creates: 'car', whenExists: 'no' }), no()), cond('spawn', N('allowed')), noun('ran', B, { initial: false, ...pv }), ...one('drive', ['van'], ['f0', 'ran'], { state: { lifecycleId: 'car' }, in: ['p'] }, { f0: L(true), ran: L(true) }), claim({ kind: 'invariant', for: ['acc'], assert: any(not(N('f0')), N('allowed')) })], 'fails', free)
  // 環境事件的條件讀到車，改的是整個系統的門
  const gate = { kind: 'lifecycle', data: { key: 'gate', initial: 'shut', states: { shut: { on: { open: 'wide' } }, wide: { on: {} } }, ...sys } }
  tn('D585 環境事件看的是別的車', [van, voted, gate, ...one('vote', ['van'], ['voted'], null, { voted: L(true) }), evCond('gate', 'open', N('voted')), claim({ kind: 'invariant', for: ['van'], assert: any({ state: { lifecycleId: 'gate' }, in: ['shut'] }, N('voted')) })], { v: 'fails', len: 2 }, free)
  // 別的帳號先挑走 q，這一個就挑不到了
  const z = noun('z', T), q = noun('q', T), name = noun('name', opt(T), { initial: null, ...pa }), pre = v => o('isPresent', N(v)), pickA = [acc, z, q, name, ...one('pick', ['acc'], ['name'], not(pre('name')), { name: N('z') }, fr('z'))]
  const got = claim({ kind: 'recoverability', for: ['acc', 'q'], when: all(not(pre('name')), not(eq(N('q'), L('a'))), not(eq(N('q'), L('b')))), assert: all(pre('name'), eq(N('name'), N('q'))) }), ab = pickA.map(b => b === acc ? noun('acc', E('a', 'b')) : b)
  tn('D585 別的帳號先挑走 q', [...ab, got], { v: 'fails', len: 1 }, free) // 帳號只有 a、b，全部放進來，沒有限定。q 是帳號的名字時本來就挑不到（D587 (1)），所以排除
  tn('D585 只有一個帳號，沒有人會先挑走', [...pickA.map(b => b === acc ? noun('acc', E('a')) : b), got], 'holds', free)
  tn('D585 別的帳號先挑走 q，帳號有無限多個', [...pickA, got], 'unfinished', { ...free, subjects: 2 }) // 「沒有路」的反例有個數的限定，不確定
  tn('D585 挑到什麼都好，別的帳號沒有差別', [...pickA, claim({ kind: 'recoverability', for: ['acc'], when: not(pre('name')), assert: pre('name') })], 'holds', free)
  // (5) burn 先挑走 5，last 就回不到 5：burn 改的資料和主張無關，也要放
  const w = noun('w', int(1)), lastI = noun('last', opt(int(1)), { initial: null, ...sys }), otherI = noun('other', opt(int(1)), { initial: null, ...sys }), take = (k, to, y, c) => one(k, [], [to], c, { [to]: N(y) }, fr(y))
  tn('D585 別的操作先挑走 5', [w, lastI, otherI, ...take('pick', 'last', 'w'), ...take('burn', 'other', 'w', not(pre('other'))), claim({ kind: 'recoverability', when: eq(N('last'), L(77)), assert: eq(N('last'), L(5)) })], 'fails', free)
  // (6) 和主張無關、另一組的 burn 也會用掉文字的編號，這裡看不到：成立，列成限定
  const last = noun('last', opt(T), { initial: null, ...sys }), other = noun('other', opt(T), { initial: null, ...sys }), z2 = noun('z2', T), rec = claim({ kind: 'recoverability', for: ['q'], when: not(pre('last')), assert: eq(N('last'), N('q')) }), once = [z, q, last, ...take('pick', 'last', 'z', not(pre('last')))]
  limit('D585 沒有別的操作用掉', tn('D585 沒有別的操作用掉', [...once, rec], 'holds', free), 'ids', false)
  limit('D585 看不到的操作用掉文字', tn('D585 看不到的操作用掉文字', [...once, other, z2, ...take('burn', 'other', 'z2'), rec], 'holds', free), 'ids', true)
  // 只移除的不算；一開始有哪些不知道的清單要算
  const log = i => noun('log', list('id', { id: T, k: B }), { ...i, ...sys }), wipe = [op('wipe', [], ok(['log'])), eff('wipe', { log: remove() })]
  limit('D585 看不到的操作只移除', tn('D585 看不到的操作只移除', [...once, log({ initial: [] }), ...wipe, rec], 'holds', free), 'ids', false)
  limit('D585 看不到的清單沒有寫起始值', tn('D585 看不到的清單沒有寫起始值', [...once, log({}), ...wipe, rec], 'holds', free), 'ids', true)
  // (7) fresh 一定挑不到的名字，for 也要問到
  const every = claim({ kind: 'reachability', for: ['q'], assert: all(pre('last'), eq(N('last'), N('q'))) }) // 還沒有值時拿來比是不知道，所以先問有沒有
  tn('D585 每一個 q 都挑得到', [...once, every], 'holds', free)
  tn('D585 起始資料裡的挑不到', [...once, log({ initial: [{ id: 'ab', k: false }] }), ...wipe, every], 'fails', free)
  tn('D585 同一組的起始值挑不到，操作和主張無關', [...once, noun('other', T, { initial: 'yy', ...sys }), ...take('keep', 'other', 'z'), every], 'fails', free)
  tn('D585 沒有關係的固定值挑得到', [...once, noun('note', T), op('say', ['note'], ok(), no()), cond('say', eq(N('note'), L('zz'))), every], 'holds', free)
  tn('D585 這個帳號自己的名字挑不到', [...pickA, claim({ kind: 'reachability', for: ['acc', 'q'], assert: all(pre('name'), eq(N('name'), N('q'))) })], 'fails', free)
}

// ═══ D586：recoverability 不從最少的筆數開始；when、after、until 也看門檻（17 章 §5.1）═══
{
  const sys = { per: 'system' }, Id = E('A', 'B', 'C'), x = noun('x', Id), isIn = v => has('l', 'id', v), V = v => ({ literal: { type: 'enum', value: v } }), one = (k, ps, ch, c, e, y) => [op(k, ps, ok(ch, y), no()), ...(c ? [cond(k, c)] : []), eff(k, e)]
  // strictness 第 56 列：k 是「新增前 l 已經有東西」。1 筆時回得到，2 筆以上就回不去；3 筆放得下全部，是不成立
  const marks = [x, noun('l', list('id', { id: Id, k: B }), { initial: [], ...sys }), ...one('put', ['x'], ['l'], not(isIn(N('x'))), { l: add({ id: N('x'), k: { op: 'if', condition: some('l'), then: L(true), else: L(false) } }) }), claim({ kind: 'recoverability', assert: not(some('l', eq(F('k'), L(true)))) })]
  tn('D586 不退回較少的筆數', marks, 'fails', free)
  // when 要 3 筆：只放 2 筆時一次都沒有成立，有操作被擋，不能說成立；自己決定時加到 3 筆，看得到回不去
  const l = noun('l', list('id', { id: Id }), { initial: [], ...sys }), put = one('put', ['x'], ['l'], not(isIn(N('x'))), { l: add({ id: N('x') }) }), g = noun('g', B, { initial: false, ...sys }), full = o('gte', count('l'), L(3))
  const rec = (when, assert) => claim({ kind: 'recoverability', when, assert }), abs = (after, never, until) => claim({ kind: 'absence', after, never, ...(until ? { until } : {}) })
  tn('D586 when 要 3 筆，放 2 筆', [x, l, ...put, g, rec(full, N('g'))], 'unfinished', { ...free, size: 2 })
  tn('D586 when 要 3 筆，自己決定', [x, l, ...put, g, rec(full, N('g'))], { v: 'fails', len: 3 }, free)
  tn('D586 when 成立過，可是比的筆數沒有碰到', [x, l, ...put, g, rec(any(full, eq(count('l'), L(1))), some('l'))], 'unfinished', { ...free, size: 1 })
  tn('D586 after 要 3 筆，放 2 筆', [x, l, ...put, g, abs(full, N('g'))], 'unfinished', { ...free, size: 2 })
  tn('D586 after 要 3 筆，自己決定', [x, l, ...put, g, abs(full, N('g'))], { v: 'holds', vacuous: false }, free)
  // 條件裡沒有拿數字比較的也算。有 A、B 才做得到 flip，做完是第 3 筆
  const flip = one('flip', [], ['g', 'l'], all(isIn(V('A')), isIn(V('B')), not(isIn(V('C')))), { g: L(true), l: add({ id: V('C') }) }), end = noun('end', B, { initial: false, ...sys })
  { const a = tn('D586 when 沒有數字，也沒有成立過', [x, l, ...put, g, end, ...flip, rec(any(N('g'), N('end')), not(N('end')))], 'unfinished', { ...free, size: 2 }); if (a) check('D586 when 沒有數字：原因', /一次都沒有確定成立/.test(a.reason), a) }
  tn('D586 when 沒有數字，自己決定', [x, l, ...put, g, end, ...flip, rec(N('g'), N('end'))], 'fails', free)
  // 只有不知道的，也算沒有確定成立
  tn('D586 when 只有不知道', [x, l, ...put, noun('ext', B, { definedBy: { external: true } }), rec(all(N('ext'), any(some('l'), not(some('l')))), any(some('l'), not(some('l'))))], 'unfinished', { ...free, size: 2 })
  // 每一組 for 各自看：x 是 A、B 時碰得到，是 C 時要做 flip，放 2 筆被擋
  const putAB = one('put', ['x'], ['l'], all(not(isIn(N('x'))), not(eq(N('x'), V('C')))), { l: add({ id: N('x') }) }), y = noun('y', Id)
  tn('D586 每一組 for 各自看', [x, y, l, ...putAB, g, ...flip, claim({ kind: 'recoverability', for: ['y'], when: isIn(N('y')), assert: some('l') })], 'unfinished', { ...free, size: 2 })
  // 沒有操作被擋下來過：成立，附上前提碰不到
  tn('D586 沒有被擋過', [x, l, ...put, g, rec(N('g'), some('l'))], { v: 'holds', vacuous: true }, { ...free, size: 3 })
  // until：範圍裡一次都不可能成立過才不看門檻。log 加一筆沒有條件；「不超過 10 筆」在 2 筆以內一直成立，每次都馬上停止看，第 11 筆之後才有的錯會漏掉
  const z = noun('z', T), log = noun('log', list('id', { id: T }), { initial: [], ...sys }), a = noun('a', B, { initial: false, ...sys }), b = noun('b', B, { initial: false, ...sys })
  const day = [z, log, a, b, ...one('add', [], ['log'], null, { log: add({ id: N('z') }) }, { choices: [{ noun: 'z', fresh: true }] }), ...one('seta', [], ['a'], null, { a: L(true) }), ...one('setb', [], ['a'], N('a'), { a: L(false) })], few = o('lte', count('log'), L(10)), many = o('gte', count('log'), L(100))
  tn('D586 until 不超過 10 筆，放 2 筆', [...day, abs(hap('seta'), hap('setb'), few)], 'unfinished', { ...free, size: 2 })
  tn('D586 until 不超過 1 筆，放 3 筆就看得到', [...day, abs(hap('seta'), hap('setb'), o('lte', count('log'), L(1)))], 'fails', { ...free, size: 3 })
  // 100 筆以上：沒有成立過，一直在看。seta 之後做得了 setb，是不成立；never 換成不會發生的（沒有操作改 b）才是成立
  tn('D586 until 100 筆以上，never 做得到', [...day, abs(hap('seta', 'ok'), hap('setb', 'ok'), many)], { v: 'fails', len: 2 }, { ...free, size: 2 })
  tn('D586 until 100 筆以上，never 不會發生', [...day, abs(hap('seta', 'ok'), N('b'), many)], 'holds', { ...free, size: 2 })
}

// ═══ D579 (11)：至少有 2 的 63 次方個就當成用不完 ═══
{
  const t = p => howMany([sigOf({ type: 'text', pattern: p })], '1')
  check('D579 2 的 62 次方個用得完', t('[01]{62}') === 1n << 62n); check('D579 剛好 2 的 63 次方個', t('[01]{63}') >= 1n << 63n)
  const spec = p => [noun('z', { type: 'text', pattern: p }), noun('last', opt({ type: 'text', pattern: p }), { initial: null, per: 'system' }), op('pick', [], ok(['last'], { choices: [{ noun: 'z', fresh: true }] })), eff('pick', { last: N('z') }), claim({ kind: 'reachability', assert: o('isPresent', N('last')) })]
  for (const [p, huge] of [['[01]{62}', false], ['[01]{63}', true], ['[0-9]{19}', true], ['[0-9]{18}', false]]) { const a = tn(`D579 ${p}`, spec(p), 'holds', free); if (a) check(`D579 ${p}：當成用不完的假設`, !!a.assumes?.length === huge, a.assumes) }
}

// ═══ 固定的值寫在哪裡都算寫出來的；整份清單拿來比時逐欄試（17 章 §5.1「名字」、strictness 第 70、71 列）═══
{
  const sys = { per: 'system' }, one = (k, ps, ch, c, e) => [op(k, ps, ok(ch), no()), ...(c ? [cond(k, c)] : []), eff(k, e)], isIn = (l, v) => has(l, 'id', v)
  const rows = noun('rows', list('id', { id: int() }), { initial: [], ...sys }), p = noun('p', int()), bad = noun('bad', B, { initial: false, ...sys }), put = one('put', ['p'], ['rows'], not(isIn('rows', N('p'))), { rows: add({ id: N('p') }) }), inv = claim({ kind: 'invariant', assert: not(N('bad')) }), can = claim({ kind: 'reachability', assert: N('bad') })
  const sum = o('add', L(2000), L(3000)), hit = v => [rows, p, bad, ...put, ...one('hit', [], ['bad'], isIn('rows', v), { bad: L(true) })]
  // 編號是 5000 的那一筆，要放進去過才 hit 得到
  tn('D586 編號和 5000 比', [...hit(L(5000)), inv], { v: 'fails', len: 2 }, free)
  tn('D586 編號和 2000 + 3000 比', [...hit(sum), inv], { v: 'fails', len: 2 }, free)
  tn('D586 編號和 2000 + 3000 比，走得到', [...hit(sum), can], { v: 'holds', len: 2 }, free)
  tn('D586 編號和 2000 − (−3000) 比', [...hit(o('sub', L(2000), L(-3000))), inv], { v: 'fails', len: 2 }, free)
  const five = noun('five', int(), { definedBy: { formula: 'fx' } }), fx = { kind: 'rule', data: { expression: { formulas: { fx: { expression: sum } } } } }
  tn('D586 固定的數寫在 definedBy 裡', [five, fx, ...hit(N('five')), inv], { v: 'fails', len: 2 }, free)
  // 不同的兩個固定數不會是同一個編號
  tn('D586 5000 和 2000 + 3000 是同一個', [rows, p, bad, ...put, ...one('hit', [], ['bad'], all(isIn('rows', L(5000)), not(isIn('rows', sum))), { bad: L(true) }), inv], 'holds', free)

  // 兩份清單整份拿來比：a 是固定的一筆 { id: 'zz', k: 7 }，b 由參數放。放進一樣的那一筆才相等
  const row = { id: T, k: int() }, a = noun('a', list('id', row), { initial: [{ id: 'zz', k: '7' }], outside: 'fixed', ...sys }), b = noun('b', list('id', row), { initial: [], ...sys }), z = noun('z', T), n = noun('n', int())
  const same = w => [a, b, z, n, bad, ...one('save', ['z', 'n'], ['b'], not(isIn('b', N('z'))), { b: add({ id: N('z'), k: N('n') }) }), ...one('hit', [], ['bad'], w, { bad: L(true) })]
  tn('D586 整份清單比，一直不相等', [...same(eq(N('a'), N('b'))), inv], { v: 'fails', len: 2 }, free)
  tn('D586 整份清單比，走得到相等', [...same(eq(N('a'), N('b'))), can], { v: 'holds', len: 2 }, free)
  tn('D586 整份清單比，寫在 if 裡', [...same(eq({ op: 'if', condition: N('bad'), then: N('b'), else: N('a') }, N('b'))), can], { v: 'holds', len: 2 }, free)
}

// ═══ D587：照文件重做時文字有兩種讀法或漏寫的地方（17 章 §1.1、§5.1）═══
{
  const sys = { per: 'system' }, fr = n => ({ choices: [{ noun: n, fresh: true }] }), inv = assert => claim({ kind: 'invariant', assert }), V = v => ({ literal: { type: 'enum', value: v } }), pre = n => o('isPresent', N(n))
  const one = (k, ps, ch, c, e, x) => [op(k, ps, ok(ch, x), no()), ...(c ? [cond(k, c)] : []), eff(k, e)], limit = (name, a, what, want) => { if (a) check(`${name}：限定`, a.limits.includes(what) === want, a.limits) }
  const isIn = (l, v) => has(l, 'id', v), ls = (k, Id) => noun(k, list('id', { id: Id }), { initial: [], ...sys })

  // (11) n 最多 100：存進去的值是從哪裡來的都要試到 101。q 可以是 101，存進去就不合型別
  const n = noun('n', int(0, 100), { initial: '0', ...sys }), m = x => noun('m', int(0), { ...sys, ...x }), low = inv(o('gte', N('n'), L(0))), copy = one('b', [], ['n'], null, { n: N('m') }), q = t => noun('q', t), z = noun('z', T)
  for (const [how, x] of [['fixed', { outside: 'fixed' }], ['free', { outside: 'free' }], ['沒寫起始值', {}]]) tn(`D587 存進 n 的是 ${how} 的 m`, [n, m(x), ...copy, low], 'unfinished', free)
  const setM = [m({ initial: '0' }), ...one('a', ['q'], ['m'], null, { m: N('q') })]
  tn('D587 q 先存進 m 再存進 n', [n, q(int(0)), ...setM, ...copy, low], 'unfinished', free)
  tn('D587 q 最多 100，先存進 m 再存進 n', [n, q(int(0, 100)), ...setM, ...copy, low], 'holds', free)
  const plus1 = one('b', [], ['n'], null, { n: o('add', N('m'), L(1)) })
  tn('D587 存進 n 的是 m + 1', [n, q(int(0, 100)), ...setM, ...plus1, low], 'unfinished', free)
  tn('D587 存進 n 的是 m + 1，q 沒有上限', [n, q(int(0)), ...setM, ...plus1, low], 'unfinished', free)
  tn('D587 存進 n 的是 m + 1，q 最多 99', [n, q(int(0, 99)), ...setM, ...plus1, low], 'holds', free)
  const k3 = [noun('k', int(0), { initial: '0', ...sys }), ...one('c', [], ['k'], null, { k: N('m') }), ...one('b', [], ['n'], null, { n: N('k') })]
  tn('D587 q 經過 m、k 存進 n', [n, q(int(0)), ...setM, ...k3, low], 'unfinished', free)
  const nums = noun('nums', list('id', { id: T, v: int(0) }), { initial: [], ...sys }), put = one('put', ['q'], ['nums'], null, { nums: add({ id: N('z'), v: N('q') }) }, fr('z')), total = one('b', [], ['n'], null, { n: { op: 'sum', list: 'nums', as: 'r', of: F('v') } })
  tn('D587 q 先存進清單再加總', [n, z, q(int(0)), nums, ...put, ...total, low], 'unfinished', free)
  tn('D587 下限也一樣', [n, noun('q', int(undefined, 100)), noun('m', int(undefined, 100), { initial: '0', ...sys }), ...one('a', ['q'], ['m'], null, { m: N('q') }), ...copy, low], 'unfinished', free)

  // §1.1：文字的 fresh 只避開清單的識別欄位，和跟它有關的名詞、欄位。title 沒有人碰，和 last 沒有關係，每一個 w 都挑得到
  const w = noun('w', T), last = noun('last', T, { initial: 'cd', ...sys }), pick = one('pick', [], ['last'], null, { last: N('z') }, fr('z')), every = claim({ kind: 'reachability', for: ['w'], assert: eq(N('last'), N('w')) })
  tn('D587 沒有關係的起始值挑得到', [z, w, last, noun('title', T, { initial: 'mm', ...sys }), ...pick, every], 'holds', free)
  tn('D587 title 也由 z 存進去，起始值就挑不到', [z, w, last, noun('title', T, { initial: 'mm', ...sys }), ...pick, ...one('ren', [], ['title'], null, { title: N('z') }, fr('z')), every], 'fails', free)
  tn('D587 清單裡不是識別欄位的起始值挑得到', [z, w, last, noun('notes', list('id', { id: T, t: T }), { initial: [{ id: 'aa', t: 'mm' }], ...sys }), ...pick, claim({ kind: 'reachability', for: ['w'], assert: any(eq(N('w'), L('aa')), eq(N('last'), N('w'))) })], 'holds', free)
  // 現在的值也一樣：set 把 p 存進 title，p 剛好是 w 時，pick 還是挑得到 w
  const lastO = noun('last', opt(T), { initial: null, ...sys }), once = one('pick', [], ['last'], not(pre('last')), { last: N('z') }, fr('z')), titleO = noun('title', opt(T), { initial: null, ...sys })
  tn('D587 沒有關係的名詞現在的值挑得到', [z, w, noun('p', T), lastO, titleO, ...once, ...one('set', ['p'], ['title'], not(pre('title')), { title: N('p') }), claim({ kind: 'recoverability', for: ['w'], when: all(pre('title'), not(pre('last'))), assert: all(pre('last'), eq(N('last'), N('w'))) })], 'holds', free)

  // (1) 照字面比：帳號 a 用 fresh 挑名字，不會挑到 a，不管帳號是哪一種型別
  const acc = t => [noun('acc', t), noun('q', T), z, noun('name', opt(T), { initial: null, per: { noun: 'acc' } }), ...one('pick', ['acc'], ['name'], not(pre('name')), { name: N('z') }, fr('z'))], got = claim({ kind: 'reachability', for: ['acc', 'q'], assert: all(pre('name'), eq(N('name'), N('q'))) })
  tn('D587 帳號是 enum，名字挑不到自己', [...acc(E('a', 'b')), got], 'fails', free)
  tn('D587 帳號是 [ab]，名字挑不到自己', [...acc({ type: 'text', pattern: '[ab]' }), got], 'fails', free)
  tn('D587 帳號是 [a-z]+，名字挑不到自己', [...acc({ type: 'text', pattern: '[a-z]+' }), got], 'fails', free)
  tn('D587 清單的識別欄位是 enum，起始值挑不到', [z, w, lastO, noun('codes', list('id', { id: E('a', 'b') }), { initial: [{ id: 'a' }], ...sys }), ...once, claim({ kind: 'reachability', for: ['w'], assert: all(pre('last'), eq(N('last'), N('w'))) })], 'fails', free)
  // 每次呼叫都可以換一個 p，其實走得到；p 有 17,576 種，試不完，是沒有查完
  const code = [z, w, noun('p', { type: 'text', pattern: '[a-z]{3}' }), lastO, ...one('pick', ['p'], ['last'], all(not(pre('last')), not(eq(N('p'), L('abc')))), { last: N('z') }, fr('z')), claim({ kind: 'reachability', for: ['w'], assert: all(pre('last'), eq(N('last'), N('w'))) })]
  tn('D587 值有限卻試不完', code, 'unfinished', free)

  // (2) 主體的個數也看 when：每輛車讓 cnt 加一。放 3 輛時最多到 3，少放一輛時沒有剛好到過 3
  const van = noun('van', T), cnt = noun('cnt', int(0), { initial: '0', ...sys }), done = noun('done', B, { initial: false, per: { noun: 'van' } }), bad = noun('bad', B, { initial: false, ...sys }), go = one('go', ['van'], ['cnt', 'done'], not(N('done')), { cnt: o('add', N('cnt'), L(1)), done: L(true) })
  tn('D587 主體個數的門檻也看 when', [van, cnt, done, bad, ...go, claim({ kind: 'recoverability', when: any(o('gte', N('cnt'), L(3)), eq(N('cnt'), L(1))), assert: not(N('bad')) })], 'unfinished', { ...free, subjects: 3 })
  tn('D587 主體個數的門檻也看 after', [van, cnt, done, bad, ...go, claim({ kind: 'absence', after: any(o('gte', N('cnt'), L(3)), eq(N('cnt'), L(1))), never: N('bad') })], 'unfinished', { ...free, subjects: 3 })

  // (4) 一步被 l 擋、另一步被 l 和 m 擋：併成一組，一起放大就做得到 stick，做完回不去
  const Id = E('A', 'B', 'C'), x = noun('x', Id), g = noun('g', B, { initial: false, ...sys }), ab = l => all(isIn(l, V('A')), isIn(l, V('B')), not(isIn(l, V('C')))), c = { id: V('C') }
  const fill = (l, most) => [ls(l, Id), ...one(`put_${l}`, ['x'], [l], all(not(isIn(l, N('x'))), ...(most ? [not(eq(N('x'), V('C')))] : [])), { [l]: add({ id: N('x') }) })], stick = (...ks) => one('stick', [], ['g', ...ks], all(...ks.map(ab)), { g: L(true), ...Object.fromEntries(ks.map(k => [k, add(c)])) })
  tn('D587 包含在另一組裡的限定併成一組', [x, g, ...fill('l'), ...fill('m', true), ...stick('l', 'm'), claim({ kind: 'recoverability', assert: not(N('g')) })], { v: 'fails', len: 5 }, free)

  // (5) 拿來比過大小的 fresh 整數照數字試，試的值用完是沒有查完的原因，不是操作被限定擋下來
  const f = noun('f', int(0)), num = noun('num', int(0), { initial: '0', ...sys })
  { const a = tn('D587 fresh 試的值用完', [f, num, ...one('next', [], ['num'], null, { num: N('f') }, fr('f')), inv(o('gte', N('num'), L(0)))], 'unfinished', free); if (a) { check('D587 fresh 試的值用完：原因', /fresh_not_exhausted/.test(a.reason), a.reason); check('D587 fresh 試的值用完：沒有擋下操作', !a.held, a.held) } }

  // (7) 整數的編號：看不到的 burn 先占住 5000，pick 就挑不到
  const i = noun('i', int(1)), lastI = noun('last', opt(int(1)), { initial: null, ...sys }), pickI = one('pick', [], ['last'], not(pre('last')), { last: N('i') }, fr('i')), to = claim({ kind: 'recoverability', when: not(pre('last')), assert: all(pre('last'), eq(N('last'), L(5000))) }), p = noun('p', int(1)), far = init => noun('far', list('id', { id: int(1) }), { ...init, ...sys })
  limit('D587 沒有別的操作占住整數', tn('D587 沒有別的操作占住整數', [i, lastI, ...pickI, to], 'holds', free), 'ids', false)
  limit('D587 看不到的操作占住整數', tn('D587 看不到的操作占住整數', [i, p, lastI, ...pickI, far({ initial: [] }), ...one('burn', ['p'], ['far'], not(isIn('far', N('p'))), { far: add({ id: N('p') }) }), to], 'holds', free), 'ids', true)
  // 整數的 fresh 避開哪些單一名詞，和文字同一個標準。other 只和別份清單 far 的編號比過，和 last 無關，它是 5000 不擋 pick。keep 把 fresh 挑的存進 other，就有關；只有比過（tie）也有關，但是 5000 成了別組的起始識別值，走不到不是確定的（§5.3）
  const reach5 = more => claim({ kind: 'reachability', assert: all(pre('last'), eq(N('last'), L(5000)), ...more) }), other = x => noun('other', int(1), { ...x, ...sys }), seeFar = [far({ initial: [] }), noun('hit', B, { initial: false, ...sys }), ...one('see', [], ['hit'], isIn('far', N('other')), { hit: L(true) })], tie = [noun('tied', B, { initial: false, ...sys }), ...one('tie', [], ['tied'], eq(N('last'), N('other')), { tied: L(true) })], keep = one('keep', [], ['other'], pre('last'), { other: N('i') }, fr('i'))
  for (const [how, x] of [['起始值', { initial: '5000' }], ['設定', { initial: '5000', outside: 'fixed' }]]) {
    tn(`D587 無關的單一整數${how}不擋 fresh`, [i, lastI, ...pickI, other(x), ...seeFar, reach5([])], 'holds', free)
    if (!x.outside) tn(`D587 有關的單一整數${how}照樣擋 fresh`, [i, lastI, ...pickI, other(x), ...seeFar, ...keep, reach5([])], 'fails', free)
    limit(`D587 只有比過的單一整數${how}照樣擋 fresh`, tn(`D587 只有比過的單一整數${how}照樣擋 fresh`, [i, lastI, ...pickI, other(x), ...seeFar, ...tie, reach5([])], 'unfinished', free), 'ids', true)
  }
  // 沒有寫起始值：other 是 5000 的時候也一樣
  tn('D587 無關的單一整數沒寫起始值，不擋 fresh', [i, lastI, ...pickI, other({ outside: 'fixed' }), ...seeFar, claim({ kind: 'recoverability', when: all(not(pre('last')), eq(N('hit'), L(false)), o('gte', N('other'), L(1))), assert: all(pre('last'), eq(N('last'), L(5000))) })], 'holds', { ...free, only: undefined })
  // 現在的值：set 把 p 存進 other，p 是 5000 之後，還是挑得到 5000
  const setP = one('set', ['p'], ['other', 'hit'], not(N('hit')), { other: N('p'), hit: L(true) }), later = claim({ kind: 'recoverability', when: all(N('hit'), eq(N('other'), L(5000)), not(pre('last'))), assert: all(pre('last'), eq(N('last'), L(5000))) }), seen = [far({ initial: [] }), noun('eye', B, { initial: false, ...sys }), ...one('see', [], ['eye'], isIn('far', N('other')), { eye: L(true) })]
  const now = [i, p, lastI, ...pickI, other({ initial: '1' }), noun('hit', B, { initial: false, ...sys }), ...setP, ...seen]
  tn('D587 無關的單一整數現在的值不擋 fresh', [...now, later], 'holds', free)
  tn('D587 有關的單一整數現在的值照樣擋 fresh', [...now, ...keep, later], 'fails', free)
  // (13) 有關的名詞現在存著什麼也要看，主張有沒有讀到它答案都一樣。tie 和主張無關，只讓 other 和挑的編號有關
  //   set 把 p 存進 other，p 是 q 時 pick 挑不到 q，last 只能挑一次，回不去。整數靠「不同的編號之間不會重複」，所以是沒有查完（§5.3）
  for (const [w, ty, want] of [['文字', T, 'fails'], ['整數', int(1), 'unfinished']]) for (const seen of [true, false]) {
    const b = [noun('i', ty), noun('p', ty), noun('q', ty), noun('last', opt(ty), { initial: null, ...sys }), ...pickI, noun('other', opt(ty), { initial: null, ...sys }), noun('hit', B, { initial: false, ...sys }), ...setP, ...tie]
    const nm = `D587 ${w}，${seen ? '主張讀到' : '主張沒讀到'}有關的名詞`
    limit(nm, tn(nm, [...b, claim({ kind: 'recoverability', for: ['q'], when: all(N('hit'), ...(seen ? [pre('other'), eq(N('other'), N('q'))] : []), not(pre('last'))), assert: all(pre('last'), eq(N('last'), N('q'))) })], want, free), 'ids', w === '整數')
  }
  // 挑的值沒有地方讀到：不算被用掉，other 不用放，也不列限定（D585 (4)）
  for (const [w, ty] of [['文字', T], ['整數', int(1)]]) {
    const nm = `D587 ${w}，挑的值沒有拿去比`, r = tn(nm, [noun('i', ty), noun('p', ty), noun('last', opt(ty), { initial: null, ...sys }), noun('other', opt(ty), { initial: null, ...sys }), noun('hit', B, { initial: false, ...sys }), noun('did', B, { initial: false, ...sys }), ...setP, ...tie, ...one('pick', [], ['last', 'did'], not(N('did')), { last: N('i'), did: L(true) }, fr('i')), claim({ kind: 'recoverability', when: N('hit'), assert: N('did') })], 'holds', free)
    limit(nm, r, 'ids', false)
    if (r) check(`${nm}，不放 other`, !r.chosen.only.nouns.includes('other'), r.chosen)
  }
  // (13) burn 用 fresh 挑另一個名詞存進有關的 other：先挑走 q 就回不去；問走不走得到時，不去做 burn 就好
  for (const [w, ty, want] of [['文字', T, 'fails'], ['整數', int(1), 'unfinished']]) {
    const b = [noun('i', ty), noun('z2', ty), noun('q', ty), noun('last', opt(ty), { initial: null, ...sys }), ...pickI, noun('other', opt(ty), { initial: null, ...sys }), ...one('burn', [], ['other'], null, { other: N('z2') }, fr('z2')), ...tie], hit5 = all(pre('last'), eq(N('last'), N('q')))
    tn(`D587 ${w}，別的操作挑走，存進有關的名詞`, [...b, claim({ kind: 'recoverability', for: ['q'], when: not(pre('last')), assert: hit5 })], want, free)
    tn(`D587 ${w}，別的操作挑走，問走得到`, [...b, claim({ kind: 'reachability', for: ['q'], assert: hit5 })], 'holds', free)
  }
  // (13) reachability：pick 之前一定要先做 lay，它把 5000 存進 other，之後挑不到 5000。寫死的整數不避開，要看 other 現在的值
  const lay = v => [...one('lay', [], ['other', 'hit'], not(N('hit')), { other: L(v), hit: L(true) }), ...one('pick', [], ['last'], all(N('hit'), not(pre('last'))), { last: N('i') }, fr('i'))]
  for (const [v, a, b] of [[5000, 'fails', 'unfinished'], [4999, 'holds', 'holds']]) {
    const base = [i, lastI, noun('other', opt(int(1)), { initial: null, ...sys }), noun('hit', B, { initial: false, ...sys }), ...lay(v), reach5([])]
    tn(`D587 走到之前一定先存 ${v}，互相存入`, [...base, ...keep], a, free)
    tn(`D587 走到之前一定先存 ${v}，只有比過`, [...base, ...tie], b, free)
    tn(`D587 走到之前一定先存 ${v}，無關`, base, 'holds', free)
  }
  // 走到 pick 之前一定先用掉一個值：建立主體、挑值有限的、放進清單。每一種都只有 A 這個值，之後 z 挑不到 A
  //   文字：w 是 A 時走不到，不成立。整數：挑不到靠的是「不同的編號之間不會重複」，要列 ids，直接問 5000 是沒有查完
  for (const [w, ty, A, CD, kinds] of [['文字', T, 'ab', 'cd', [['enum', { type: 'enum', values: ['ab'] }], ['樣式', { type: 'text', pattern: 'ab' }]]], ['整數', int(1), 5000, 7, [['上下限', int(5000, 5000)]]]]) for (const [how, Y] of kinds) {
    const base = [noun('z', ty), noun('w', ty), noun('last', ty, { initial: String(CD), ...sys }), noun('hit', B, { initial: false, ...sys }), noun('y', Y), ...one('pick', [], ['last'], N('hit'), { last: N('z') }, fr('z'))], hit = { hit: L(true) }, key = [Lc('kk', 'i', { i: {} }, perN('y'))]
    const every = claim({ kind: 'reachability', for: ['w'], assert: any(eq(N('last'), N('w')), eq(N('w'), L(CD))) }), back = claim({ kind: 'recoverability', for: ['w'], when: all(N('hit'), eq(N('last'), L(CD))), assert: any(eq(N('last'), N('w')), eq(N('w'), L(CD))) }), just = claim({ kind: 'reachability', assert: eq(N('last'), L(A)) })
    const ways = {
      主體: [...key, op('open', ['y'], ok(['hit'], { creates: 'kk', whenExists: 'no' }), no()), eff('open', hit)],
      挑: one('lay', [], ['hit'], not(N('hit')), hit, fr('y')),
      清單: [noun('codes', list('id', { id: Y }), { initial: [], ...sys }), ...one('lay', ['y'], ['codes', 'hit'], not(N('hit')), { codes: add({ id: N('y') }), ...hit })],
    }
    for (const [by, more] of Object.entries(ways)) {
      const nm = `D587 先用掉（${w}，${by}，${how}）`, say = (q, c, want) => limit(`${nm}，${q}`, tn(`${nm}，${q}`, [...base, ...more, c], want, free), 'ids', w === '整數')
      say('每一個 w', every, w === '文字' ? 'fails' : 'holds'); say('直接問', just, w === '文字' ? 'fails' : 'unfinished')
      if (w === '文字') { say('回得去', back, 'fails'); tn(`${nm}，主張說的主體`, [Lc('who', 'i', { i: {} }, perN('w')), ...base, ...more, claim({ kind: 'reachability', assert: any(eq(N('last'), N('w')), eq(N('w'), L(CD)), not(st('who', 'i'))) })], 'fails', free) }
    }
  }
  { // 兩個值：只用掉一個時，要哪一個都可以先用另一個；兩個都要先用掉就不行
    const Y = { type: 'enum', values: ['ab', 'ij'] }, base = [noun('z', T), noun('w', T), noun('last', T, { initial: 'cd', ...sys }), noun('h1', B, { initial: false, ...sys }), noun('hit', B, { initial: false, ...sys }), noun('y', Y), Lc('kk', 'i', { i: {} }, perN('y')), ...one('pick', [], ['last'], N('hit'), { last: N('z') }, fr('z')), claim({ kind: 'reachability', for: ['w'], assert: any(eq(N('last'), N('w')), eq(N('w'), L('cd'))) })]
    const open = (k, set, when) => [op(k, ['y'], ok([set], { creates: 'kk', whenExists: 'no' }), no()), ...(when ? [cond(k, when)] : []), eff(k, { [set]: L(true) })]
    tn('D587 先用掉兩個值裡的一個', [...base, ...open('o1', 'hit')], 'holds', free)
    tn('D587 兩個值都先用掉', [...base, ...open('o1', 'h1'), ...open('o2', 'hit', N('h1'))], 'fails', free)
  }
  // 主張說的主體由 make 用 fresh 挑的編號建立，之前一定先用掉 A：主體是 A 時永遠建立不了，不算主張說的主體（D588）
  for (const [w, ty, Y, want] of [['文字', T, { type: 'enum', values: ['ab'] }, 'holds'], ['整數', int(1), int(5000, 5000), 'holds']]) {
    const nm = `D587 先用掉（${w}），再建立主張說的主體`
    limit(nm, tn(nm, [noun('car', ty), noun('y', Y), noun('hit', B, { initial: false, ...sys }), Lc('kk', 'i', { i: {} }, perN('car')), ...one('lay', [], ['hit'], not(N('hit')), { hit: L(true) }, fr('y')), op('make', [], ok([], { creates: 'kk', ...fr('car') }), no()), cond('make', N('hit')), claim({ kind: 'reachability', assert: st('kk', 'i') })], want, free), 'ids', w === '整數')
  }
  // 整數：先放進和 last 無關的清單，也靠「不同的編號之間不會重複」
  limit('D587 先放進無關的清單', tn('D587 先放進無關的清單', [i, lastI, far({ initial: [] }), noun('hit', B, { initial: false, ...sys }), ...one('lay', [], ['far', 'hit'], not(N('hit')), { far: add({ id: L(5000) }), hit: L(true) }), ...one('pick', [], ['last'], all(N('hit'), not(pre('last'))), { last: N('i') }, fr('i')), reach5([])], 'unfinished', free), 'ids', true)
  // (11) n 最多 100，值從別的地方流進來：m 沒有寫起始值，另一個操作把它設成 3；清單裡改既有的那一筆，再加總存進 n。101 裝不下，之後不知道
  {
    const n = noun('n', int(0, 100), { initial: '0', ...sys }), ge = inv(o('gte', N('n'), L(0)))
    tn('D587 m 沒寫起始值，別的操作設成 3', [n, noun('m', int(0), sys), op('b', [], ok(['n'])), eff('b', { n: N('m') }), op('a', [], ok(['m'])), eff('a', { m: L(3) }), ge], 'unfinished', free)
    tn('D587 改既有的那一筆，再加總', [n, noun('q', int(0)), noun('l', list('id', { id: { type: 'enum', values: ['A'] }, k: int(0) }), { initial: [{ id: 'A', k: '0' }], ...sys }), op('a', ['q'], ok(['l'])), eff('a', { l: { edit: { change: { as: 'r', set: { k: N('q') } } } } }), op('b', [], ok(['n'])), eff('b', { n: { op: 'sum', list: 'l', as: 'r', of: F('k') } }), ge], 'unfinished', free)
  }
  // (13) 主張指定了某個值，而且和挑的值連成一組：反例裡的值不能換成全新的，有關的名詞也要放。主張多讀一個 other，答案不能前後矛盾
  const both = (nm, base, c, wants, x = {}) => { for (const more of [false, true]) { const v = truth([...base, c(more)], 'c', {}, { maxMs: 20000, ...x }); check(`${nm}${more ? '，多讀 other' : ''}`, wants(v), { got: v.verdict, limits: v.limits, reason: v.reason, cex: v.cex }) } }
  { // 整數：other 一直是 5，和 last 比過，所以挑不到 5；靠的是「不同的編號之間不會重複」
    const base = [i, noun('last', int(1), { initial: '77', ...sys }), noun('other', int(1), { initial: '5', ...sys }), ...one('pick', [], ['last'], null, { last: N('i') }, fr('i')), ...tie], also = [o('gte', N('other'), L(1))]
    const unsure = v => ['holds', 'unfinished'].includes(v.verdict) && v.limits.includes('ids')
    both('D587 (13) 整數 invariant 永遠不是 5', base, m => inv(all(o('neq', N('last'), L(5)), ...(m ? also : []))), unsure)
    both('D587 (13) 整數 absence 永遠不會是 5', base, m => claim({ kind: 'absence', after: eq(N('last'), L(77)), never: all(eq(N('last'), L(5)), ...(m ? also : [])) }), unsure)
    both('D587 (13) 整數走得到 5', base, m => claim({ kind: 'reachability', assert: all(eq(N('last'), L(5)), ...(m ? also : [])) }), v => v.verdict === 'unfinished' && v.limits.includes('ids'))
  }
  { // 文字：lay(p) 做完 other 就一直是 p，之後 pick 挑不到它
    const base = [noun('z', T), noun('p', T), noun('q', T), noun('last', T, { initial: 'cd', ...sys }), noun('other', T, { initial: 'cd', ...sys }), noun('hit', B, { initial: false, ...sys }), ...one('lay', ['p'], ['other', 'hit'], not(N('hit')), { other: N('p'), hit: L(true) }), ...one('pick', [], ['last'], N('hit'), { last: N('z') }, fr('z')), ...tie]
    both('D587 (13) 文字 absence 之後不會再挑到', base, m => claim({ kind: 'absence', for: ['q'], after: hap('lay', 'ok', { p: N('q') }), never: all(eq(N('last'), N('q')), o('neq', N('q'), L('cd')), ...(m ? [eq(N('other'), N('q'))] : [])) }), v => v.verdict === 'holds')
    // 沒有指定值的照舊不放
    const free1 = tn('D587 (13) 沒有指定值', [...base, inv(any(not(N('hit')), pre('last')))], 'holds', free)
    if (free1) check('D587 (13) 沒有指定值，不放 other', !free1.chosen.only.nouns.includes('other'), free1.chosen)
  }
  // (9) 用不完、只拿來比相等的 fixed 文字也各自看：k 是 "ab" 時前提成立過，不能代表別的 k
  {
    const base = [noun('k', T, { outside: 'fixed', ...sys }), noun('other', B, { initial: false, ...sys }), noun('log', { type: 'list', fields: { v: B } }, { initial: [], ...sys }), noun('late', B, { initial: false, ...sys }), noun('lost', B, { initial: false, ...sys }), op('add', [], ok(['log'])), eff('add', { log: add({ v: L(true) }) }), ...one('sf', [], ['late', 'lost'], o('gte', count('log'), L(4)), { late: L(true), lost: L(true) })]
    both('D587 (9) fixed 的文字各自看', base, m => claim({ kind: 'absence', after: any(eq(N('k'), L('ab')), N('late')), never: all(N('lost'), o('neq', N('k'), L('ab')), ...(m ? [not(N('other'))] : [])) }), v => v.verdict !== 'holds', { size: 2 })
  }
  // (1) 挑的是一般文字，拿去比的另一邊只有 ab：先挑 ab，再把 ab 存到別處，兩邊就一樣。永遠不會一樣是不成立，走得到一樣是成立
  for (const [how, Y] of [['enum', { type: 'enum', values: ['ab'] }], ['樣式', { type: 'text', pattern: 'ab' }]]) {
    const start = eq(N('last'), L('cd')), oth = noun('oth', opt(T), { initial: null, ...sys }), rows = noun('rows', list('id', { id: Y }), { initial: [], ...sys }), done = noun('done', B, { initial: false, ...sys }), base = [noun('z', T), noun('p', Y), noun('q', T), noun('last', T, { initial: 'cd', ...sys })], pick = one('pick', [], ['last'], start, { last: N('z') }, fr('z'))
    const keep = one('lay', ['p'], ['oth'], null, { oth: N('p') }), fill = one('lay', ['p'], ['rows'], not(isIn('rows', N('p'))), { rows: add({ id: N('p') }) }), isQ = all(eq(N('last'), N('q')), o('neq', N('q'), L('cd'))), same = all(pre('oth'), eq(N('last'), N('oth')))
    const hard = how === 'enum' ? 'fails' : 'unfinished' // 樣式和一般文字直接比，比不出相等（§5.1、D564 (5)）
    const say = (nm, more, c, want) => tn(`D587 (1) ${how}，${nm}`, [...base, ...more, c], want, free)
    say('先挑再存進名詞', [oth, ...pick, ...keep], inv(not(same)), 'fails'); say('先挑再存進名詞，走得到', [oth, ...pick, ...keep], claim({ kind: 'reachability', assert: same }), 'holds')
    say('先挑再放進清單', [rows, ...pick, ...fill], inv(not(isIn('rows', N('last')))), hard)
    say('先挑再做 lay(q)', [done, ...pick, ...one('lay', ['p'], ['done'], null, { done: L(true) })], claim({ kind: 'absence', for: ['q'], after: isQ, never: hap('lay', 'ok', { p: N('q') }) }), 'fails')
    say('參數和 last 相等才做得到', [done, ...pick, ...one('go', ['p'], ['done'], eq(N('p'), N('last')), { done: L(true) })], inv(not(N('done'))), hard)
    say('建立的主體', [Lc('kk', 'i', { i: {} }, perN('p')), ...pick, op('mk', ['p'], ok([], { creates: 'kk', whenExists: 'no' }), no())], inv(not(all(st('kk', 'i'), eq(N('last'), N('p'))))), hard)
    say('放進清單、清空、再挑', [rows, done, ...one('lay', ['p'], ['rows'], all(not(N('done')), not(isIn('rows', N('p')))), { rows: add({ id: N('p') }) }), ...one('del', [], ['rows', 'done'], some('rows'), { rows: remove(), done: L(true) }), ...one('pick', [], ['last'], all(start, N('done')), { last: N('z') }, fr('z'))], claim({ kind: 'absence', for: ['q'], after: hap('lay', 'ok', { p: N('q') }), never: isQ }), 'fails')
  }
  // (1) 沒有 fresh 也一樣：參數、挑的、for、fixed、主體名字是一般文字，和只有 ab 的那一邊比過或用 with 接起來，就要試 ab
  // enum 和文字直接比的寫法產品不收（TYPE_MISMATCH），只當通則的檢查；產品裡碰得到的是樣式
  for (const [how, Y] of [['enum', { type: 'enum', values: ['ab'] }], ['樣式', { type: 'text', pattern: 'ab' }]]) {
    const hard = how === 'enum' ? 'fails' : 'unfinished', done = noun('done', B, { initial: false, ...sys }), last = noun('last', T, { initial: 'cd', ...sys }), oth = noun('oth', opt(T), { initial: null, ...sys }), rows = noun('rows', list('id', { id: Y }), { initial: [], ...sys }), t = noun('t', T), p = noun('p', Y), q = noun('q', T)
    const sl = one('sl', ['t'], ['last'], null, { last: N('t') }), put = one('put', ['p'], ['oth'], null, { oth: N('p') }), same = all(pre('oth'), eq(N('last'), N('oth'))), go = (ps, c) => one('go', ps, ['done'], c, { done: L(true) }), never = inv(not(N('done')))
    const say = (nm, b, want) => tn(`D587 (1) 沒有 fresh，${how}，${nm}`, b, want, free)
    say('q1 參數各存一處', [t, p, last, oth, ...sl, ...put, inv(not(same))], 'fails'); say('q1 走得到相同', [t, p, last, oth, ...sl, ...put, claim({ kind: 'reachability', assert: same })], 'holds')
    say('q1 t 是挑的，不是 fresh', [t, p, last, oth, ...one('sl', [], ['last'], null, { last: N('t') }, { choices: [{ noun: 't' }] }), ...put, inv(not(same))], 'fails')
    say('q2 同一次呼叫的兩個參數相等', [t, p, done, ...go(['t', 'p'], eq(N('t'), N('p'))), never], hard)
    say('q3 last 在清單裡', [t, p, last, rows, ...sl, ...one('put', ['p'], ['rows'], not(isIn('rows', N('p'))), { rows: add({ id: N('p') }) }), inv(not(isIn('rows', N('last'))))], hard)
    say('q4 last=q 之後做 put(q)', [t, p, q, last, done, ...sl, ...one('put', ['p'], ['done'], null, { done: L(true) }), claim({ kind: 'absence', for: ['q'], after: eq(N('last'), N('q')), never: hap('put', 'ok', { p: N('q') }) })], 'fails')
    say('q5 for q，oth=q', [p, q, oth, ...put, claim({ kind: 'invariant', for: ['q'], assert: not(all(pre('oth'), eq(N('oth'), N('q')))) })], 'fails')
    say('q6 fixed 的 f = p', [noun('f', T, { ...sys, outside: 'fixed' }), p, done, ...go(['p'], eq(N('f'), N('p'))), never], hard)
    say('q7 主體名字 = p', [noun('acc', T), Lc('ak', 'i', { i: {} }, perN('acc')), p, done, ...go(['acc', 'p'], all(st('ak', 'i'), eq(N('acc'), N('p')))), never], hard)
  }
  { // 沒有 fresh，值太多試不完：不能說成立；走得到的例子照樣算數
    const Y = { type: 'text', maxLength: 2 }, base = [noun('t', T), noun('p', Y), noun('last', T, { initial: 'cdcd', ...sys }), ...one('sl', ['t'], ['last'], null, { last: N('t') })]
    tn('D587 (1) 沒有 fresh，試不完', [...base, noun('q', T), noun('no', B, { initial: false, ...sys }), noun('done', B, { initial: false, ...sys }), ...one('put', ['p'], ['done'], N('no'), { done: L(true) }), claim({ kind: 'absence', for: ['q'], after: eq(N('last'), N('q')), never: hap('put', 'ok', { p: N('q') }) })], 'unfinished', free)
    tn('D587 (1) 沒有 fresh，試不完，走得到', [...base, noun('oth', opt(T), { initial: null, ...sys }), ...one('put', ['p'], ['oth'], null, { oth: N('p') }), claim({ kind: 'reachability', assert: all(pre('oth'), eq(N('last'), N('oth'))) })], 'holds', free)
  }
  { // 值太多試不完：不能說成立
    const Y = { type: 'text', maxLength: 2 }
    tn('D587 (1) 另一邊有限卻試不完', [noun('z', T), noun('p', Y), noun('last', T, { initial: 'cdcd', ...sys }), noun('done', B, { initial: false, ...sys }), ...one('pick', [], ['last'], eq(N('last'), L('cdcd')), { last: N('z') }, fr('z')), ...one('go', ['p'], ['done'], eq(N('p'), N('last')), { done: L(true) }), inv(not(N('done')))], 'unfinished', free)
  }
  // (6) 寫進單一名詞不算用掉
  limit('D587 存進單一名詞不算占住', tn('D587 存進單一名詞不算占住', [i, p, lastI, ...pickI, noun('memo', int(1), { initial: '1', ...sys }), ...one('note', ['p'], ['memo'], null, { memo: N('p') }), to], 'holds', free), 'ids', false)

  // (8) 放大一次不夠，擋住的清單繼續一次加一筆：放 4 筆才看得到（17 章 §5.1 的例子，m 換成筆數）
  const a = noun('a', int(), { initial: '0', ...sys }), safe = noun('safe', B, { initial: true, ...sys }), rows = noun('rows', list('id', { id: T }), { initial: [], ...sys }), row = add({ id: N('z') })
  tn('D587 放大一次不夠，繼續加', [a, safe, z, rows, ...one('more', [], ['rows'], null, { rows: row }, fr('z')), ...one('off', [], ['safe'], not(some('rows')), { safe: L(false) }), ...one('inc', [], ['rows', 'a'], any(all(N('safe'), o('lte', N('a'), L(0))), all(not(N('safe')), eq(count('rows'), L(3)))), { rows: row, a: o('add', N('a'), L(1)) }, fr('z')), inv(any(N('safe'), o('lte', N('a'), L(0))))], 'fails', free)

  // (9) k 是 false 時前提成立過，不能代表 k 是 true 時也看過：那時要做 stick，放 2 筆被擋
  const good = noun('good', B, { initial: true, ...sys })
  for (const [how, y] of [['fixed', { outside: 'fixed' }], ['沒寫起始值', {}]]) {
    const b = [x, g, good, noun('k', B, { ...y, ...sys }), ...fill('l', true), ...stick('l')]
    tn(`D587 ${how} 的 k 各自看，when`, [...b, claim({ kind: 'recoverability', when: any(not(N('k')), N('g')), assert: N('good') })], 'unfinished', { ...free, size: 2 })
    tn(`D587 ${how} 的 k 各自看，after`, [...b, claim({ kind: 'absence', after: any(not(N('k')), N('g')), never: not(N('good')) })], 'unfinished', { ...free, size: 2 })
    tn(`D587 ${how} 的 k 各自看，放得下`, [...b, claim({ kind: 'recoverability', when: any(not(N('k')), N('g')), assert: N('good') })], 'holds', { ...free, size: 3 })
  }

  // (10) 被擋的一步做完，主張變成不知道
  const ext = noun('ext', B, { definedBy: { external: true } })
  tn('D587 被擋的一步做完，主張不知道', [x, g, ext, ...fill('l', true), ...stick('l'), inv(any(not(N('g')), N('ext')))], 'unfinished', free)
  tn('D587 被擋的一步做完，never 不知道', [x, g, ext, ...fill('l', true), ...stick('l'), claim({ kind: 'absence', after: some('l'), never: all(N('g'), N('ext')) })], 'unfinished', free)

  // (3) 放大之後只有可能的反例：沒有查完
  tn('D587 放大之後只有可能的反例', [x, g, ext, ...fill('l', true), ...stick('l'), cond('stick', N('ext')), inv(not(N('g')))], 'unfinished', free)

  // D586 (2)：被擋的一步做完 until 就成立，也算可能成立過。放 2 筆時「滿 3 筆」沒有剛好碰到；「滿 100 筆」連被擋的一步也不會成立，不用看
  const till = v => [x, g, ...fill('l'), claim({ kind: 'absence', after: some('l'), never: N('g'), until: o('gte', count('l'), L(v)) })]
  tn('D586 被擋的一步做完 until 就成立', till(3), 'unfinished', { ...free, size: 2 })
  tn('D586 until 滿 100 筆，被擋的一步也不會成立', till(100), 'holds', { ...free, size: 2 })
}

// ═══ 補上正式對照要用的寫法（17 章 §7）═══
{
  const sys = { per: 'system' }, boo = { type: 'boolean' }, text = { type: 'text' }, free = { size: 1, wide: undefined }, lim = (type, value) => ({ literal: { type, value } }), inv = assert => claim({ kind: 'invariant', assert }), reach = (assert, x = {}) => claim({ kind: 'reachability', assert, ...x })
  // 重放：for 的名字和沒有用 fresh 挑的 ref 有關，圈裡又挑到它時，第二圈要認得是同一個狀態（gen 種子 2799）
  tn('補寫法 圈裡挑到 for 的那個名字，重放得過', [noun('p', text), noun('w', text), noun('it', { type: 'ref', list: 'items' }), noun('items', list('id', { id: text, k: boo }), { initial: [], ...sys }),
    op('touch', [], ok(['items'], { choices: [{ noun: 'it' }] }), no(), no({ key: 'env', source: 'environment' })), eff('touch', { items: change({ k: L(false) }, eq(F('id'), N('it'))) }), must('touch'),
    op('drop', ['it'], ok(['items'])), eff('drop', { items: remove(eq(F('id'), N('it'))) }), op('put', ['w'], ok(['items']), no()), eff('put', { items: add({ id: N('w'), k: L(false) }) }), cond('put', not(has('items', 'id', N('w')))),
    claim({ kind: 'eventually', for: ['p'], when: not(has('items', 'id', N('p'))), assert: hap('touch', 'env') })], 'fails', { size: 1 })

  // 兩份清單互相指：移除時有沒有先看有沒有人指到它
  const A = list('id', { id: { type: 'enum', values: ['a1'] }, b: { type: 'ref', list: 'bs', optional: true } }), Bs = list('id', { id: { type: 'enum', values: ['b1'] }, a: { type: 'ref', list: 'as', optional: true } })
  const two = [noun('as', A, { initial: [], ...sys }), noun('bs', Bs, { initial: [], ...sys }), noun('ia', A.fields.id), noun('ib', Bs.fields.id), noun('ra', { type: 'ref', list: 'as' }), noun('rb', { type: 'ref', list: 'bs' }),
    op('newA', ['ia'], ok(['as']), no()), cond('newA', not(has('as', 'id', N('ia')))), eff('newA', { as: add({ id: N('ia'), b: { absent: true } }) }),
    op('newB', ['ib'], ok(['bs']), no()), cond('newB', not(has('bs', 'id', N('ib')))), eff('newB', { bs: add({ id: N('ib'), a: { absent: true } }) }),
    op('tieA', ['ra', 'rb'], ok(['as'])), eff('tieA', { as: change({ b: N('rb') }, eq(F('id'), N('ra'))) }), op('tieB', ['ra', 'rb'], ok(['bs'])), eff('tieB', { bs: change({ a: N('ra') }, eq(F('id'), N('rb'))) })]
  const isSet = (f, a) => o('isPresent', F(f, a)), pair = { op: 'exists', list: 'as', as: 'r', holds: all(isSet('b', 'r'), { op: 'exists', list: 'bs', as: 'q', holds: all(eq(F('id', 'q'), F('b')), isSet('a', 'q'), eq(F('a', 'q'), F('id'))) }) }
  const loose = { op: 'exists', list: 'as', as: 'r', holds: all(isSet('b', 'r'), not({ op: 'exists', list: 'bs', as: 'q', holds: eq(F('id', 'q'), F('b')) })) }
  const cut = guard => [op('cut', ['rb'], ok(['bs']), no()), eff('cut', { bs: remove(eq(F('id'), N('rb'))) }), ...(guard ? [cond('cut', not({ op: 'exists', list: 'as', as: 'r', holds: all(isSet('b', 'r'), eq(F('b'), N('rb'))) }))] : [])]
  tn('補寫法 兩份清單互相指，走得到', [...two, reach(pair)], { v: 'holds', len: 4 })
  tn('補寫法 互相指，移除前先看有沒有人指到', [...two, ...cut(true), inv(not(loose))], 'holds')
  tn('補寫法 互相指，移除前沒有看', [...two, ...cut(false), inv(not(loose))], 'unfinished') // 指不到：之後不知道會變成什麼
  // 一份接一份：c 指到 b，b 指到 a
  const C3 = list('id', { id: { type: 'enum', values: ['c1'] }, b: { type: 'ref', list: 'bs' } })
  const chain = [noun('as', list('id', { id: A.fields.id }), { initial: [{ id: 'a1' }], ...sys }), noun('bs', list('id', { id: Bs.fields.id, a: { type: 'ref', list: 'as' } }), { initial: [], ...sys }), noun('cs', C3, { initial: [], ...sys }), noun('ib', Bs.fields.id), noun('ic', C3.fields.id), noun('ra', { type: 'ref', list: 'as' }), noun('rb', { type: 'ref', list: 'bs' }),
    op('newB', ['ib', 'ra'], ok(['bs']), no()), cond('newB', not(has('bs', 'id', N('ib')))), eff('newB', { bs: add({ id: N('ib'), a: N('ra') }) }), op('newC', ['ic', 'rb'], ok(['cs']), no()), cond('newC', not(has('cs', 'id', N('ic')))), eff('newC', { cs: add({ id: N('ic'), b: N('rb') }) })]
  const far = { op: 'exists', list: 'cs', as: 'r', holds: { op: 'exists', list: 'bs', as: 'q', holds: all(eq(F('id', 'q'), F('b')), { op: 'exists', list: 'as', as: 'z', holds: eq(F('id', 'z'), F('a', 'q')) }) } }
  tn('補寫法 一份接一份指，走得到', [...chain, reach(far)], { v: 'holds', len: 2 })
  tn('補寫法 一份接一份指，不會指空', [...chain, inv(any(not(some('cs')), far))], 'holds')

  // 編號是 UUID（帶 pattern 的文字）：fresh 挑的、for、主體、識別欄位
  const UUID = { type: 'text', pattern: '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', maxLength: 36 }, u1 = '00000000-0000-4000-8000-000000000001'
  const pick = [noun('id', UUID), noun('w', UUID), noun('last', opt(UUID), { initial: null, ...sys }), op('pick', [], ok(['last'], { choices: [{ noun: 'id', fresh: true }] })), eff('pick', { last: N('id') })], isLast = x => all(o('isPresent', N('last')), eq(N('last'), x))
  tn('補寫法 UUID 每一個都挑得到', [...pick, reach(isLast(N('w')), { for: ['w'] })], 'holds')
  tn('補寫法 UUID 寫死的要避開', [...pick, inv(not(isLast(L(u1))))], 'holds')
  tn('補寫法 UUID 不合樣式的走不到', [...pick, inv(not(isLast(L('abc'))))], 'holds')
  const acct = [noun('id', UUID), { kind: 'lifecycle', data: { key: 'acct', per: { nounId: 'id' }, initial: 'open', states: { open: { on: { close: 'closed' } }, closed: { on: {} } } } }, op('make', [], ok([], { creates: 'acct', choices: [{ noun: 'id', fresh: true }] })), op('close', ['id'], ok([], { events: [{ lifecycleId: 'acct', event: 'close', whenUnavailable: 'no' }] }), no())]
  tn('補寫法 UUID 指出主體，關了就不再打開', [...acct, claim({ kind: 'absence', after: st('acct', 'closed'), never: st('acct', 'open') })], 'holds')
  tn('補寫法 UUID 指出主體，關得掉', [...acct, reach(st('acct', 'closed'))], 'holds')
  const book = guard => [noun('id', UUID), noun('rows', list('id', { id: UUID, k: boo }), { initial: [{ id: u1, k: true }], ...sys }), op('put', ['id'], ok(['rows']), no()), eff('put', { rows: add({ id: N('id'), k: L(false) }) }), ...(guard ? [cond('put', not(has('rows', 'id', N('id'))))] : [])]
  tn('補寫法 UUID 當識別欄位，一開始那一筆不會變', [...book(true), inv(some('rows', all(eq(F('id'), L(u1)), F('k'))))], 'holds')
  tn('補寫法 UUID 當識別欄位，沒有擋重複', [...book(false), inv(some('rows', all(eq(F('id'), L(u1)), F('k'))))], 'unfinished') // 重複就不合型別

  // 小數和整數比：5 和 5.0 是同一個值（D587）
  const dec = (min, max, scale = 1) => ({ type: 'decimal', scale, min, max }), ten = { type: 'integer', min: '0', max: '9' }, set = [noun('v', ten), noun('n', ten, { initial: '0', ...sys }), op('set', ['v'], ok(['n'])), eff('set', { n: N('v') })]
  tn('補寫法 整數等於 5.0', [...set, reach(eq(N('n'), lim('decimal', '5.0')))], { v: 'holds', len: 1 })
  tn('補寫法 整數不會等於 4.5', [...set, inv(not(eq(N('n'), lim('decimal', '4.5'))))], 'holds')
  tn('補寫法 整數在 4.5 的哪一邊', [...set, inv(o('lt', N('n'), lim('decimal', '4.5')))], { v: 'fails', len: 1 })
  const once = ['h', 'g'].map(k => noun(k, boo, { initial: false, ...sys })), meet = all(o('isPresent', N('last')), o('isPresent', N('lim')), eq(N('last'), N('lim')))
  const deci = (max, before) => [...once, noun('d', dec('4.5', max)), noun('lim', opt(dec('4.5', max)), { initial: null, ...sys }), op('limit', ['d'], ok(['lim', 'h']), no()), cond('limit', not(N('h'))), eff('limit', { lim: N('d'), h: L(true) }),
    noun('id', { type: 'integer', min: '1' }), noun('last', { type: 'integer', min: '1', optional: true }, { initial: null, ...sys }), op('take', [], ok(['last', 'g'], { choices: [{ noun: 'id', fresh: true }] }), no()), cond('take', all(not(N('g')), ...(before ? [N('h')] : []))), eff('take', { last: N('id'), g: L(true) })]
  tn('補寫法 編號和後來存的小數相等', [...deci('5.5'), reach(meet)], { v: 'holds', len: 2 }, free)
  tn('補寫法 小數先存了 5.0，編號要避開 5', [...deci('5.5', true), reach(meet)], 'unfinished', free) // 靠編號不會重複，不能說確定走不到
  tn('補寫法 4.5 到 4.9 沒有整數', [...deci('4.9'), inv(not(meet))], 'unfinished', free) // 真的不會，可是編號只試了幾個，相等又一次都沒有看過，不說成立（§5.1）
  tn('補寫法 小數的格點', [noun('d', dec('4.5', '5.5')), noun('lim', dec('4.5', '5.5'), { initial: '5.0', ...sys }), op('limit', ['d'], ok(['lim'])), eff('limit', { lim: N('d') }), inv(not(eq(N('lim'), lim('decimal', '4.75'))))], 'holds')
  tn('補寫法 小數不做加減', [noun('lim', dec('0', '9'), { initial: '1.0', ...sys }), inv(o('lt', o('add', N('lim'), lim('decimal', '0.1')), lim('decimal', '2.0')))], 'unfinished')
  tn('補寫法 整數沒有 scale', [noun('n', { type: 'integer', scale: 1 }, { initial: '0', ...sys }), inv(eq(N('n'), L(0)))], 'unfinished')
}

// ═══ 主張說的主體，在每一種走法上都不可能存在的不問（D588、D592）═══
{
  const sys = { per: 'system' }, boo = { type: 'boolean' }, text = { type: 'text' }, st = (...s) => ({ state: { lifecycleId: 'car' }, in: s }), no1 = no(), en = v => ({ literal: { type: 'enum', value: v } })
  const reach = { kind: 'reachability', assert: st('marked') }, gone = { kind: 'absence', after: st('marked'), never: st('new') }
  const car = { kind: 'lifecycle', data: { key: 'car', per: { nounId: 'id' }, initial: 'new', states: { new: { on: { mark: 'marked' } }, marked: { on: {} } } } }
  // store 先把 v 存進有關的 other；addCar 建立車；mark 要 store 做過，而且車的編號不是 other。
  // first：一定先存才建立，v 永遠挑不到。不是 first 時可以先建立 v 再存，那一台就永遠走不到 mark
  // by：車的編號由 fresh 挑，或由參數給（條件擋掉 v，D592：一樣不問）；free：之後可以把 other 清掉，要 log 滿幾筆
  const kinds = {
    文字: { type: text, put: [noun('p', E('ab'))], params: ['p'], value: N('p'), tie: [] },
    整數: { type: int(1), put: [], params: [], value: L(5), tie: [] },
    // 值有限的只避開互相存入的那一組（§1.1），所以另外有兩個把 id、q 存進 other 的操作，條件永遠不通過；車只建立一台，才不會把值用完（§1.5）
    有限: { once: true, type: E('ab', 'ij', 'xy'), put: [noun('q', E('ab', 'ij', 'xy'))], params: [], value: en('ab'), tie: [op('keep', ['q'], ok(['other']), no1), cond('keep', all(N('h'), not(N('h')))), eff('keep', { other: N('q') }), op('same', ['id'], ok(['other']), no1), cond('same', all(N('h'), not(N('h')))), eff('same', { other: N('id') })] },
  }
  const spec = ({ type, put, params, value, tie, once }, { first = true, by = 'fresh', free = 0, never = false } = {}) => [noun('id', type), ...put, noun('other', opt(type), { initial: null, ...sys }), noun('h', boo, { initial: false, ...sys }), car, ...tie,
    op('store', params, ok(['other', 'h']), no1), cond('store', not(N('h'))), eff('store', { other: value, h: L(true) }),
    ...(once ? [noun('g', boo, { initial: false, ...sys }), cond('addCar', not(N('g'))), eff('addCar', { g: L(true) })] : []),
    op('addCar', by === 'fresh' ? [] : ['id'], ok(once ? ['g'] : [], { creates: 'car', ...(by === 'fresh' ? { choices: [{ noun: 'id', fresh: true }] } : { whenExists: 'no' }) }), no1), ...(first || by !== 'fresh' ? [cond('addCar', all(...(first ? [N('h')] : []), ...(by === 'fresh' ? [] : [o('isPresent', N('other')), o('neq', N('id'), N('other'))])))] : []),
    op('mark', ['id'], ok([], { events: [{ lifecycleId: 'car', event: 'mark', whenUnavailable: 'no' }] }), no1), cond('mark', never ? L(false) : all(N('h'), any(not(o('isPresent', N('other'))), o('neq', N('id'), N('other'))))),
    ...(free ? [noun('log', list(undefined, { k: boo }), { initial: [], ...sys }), op('write', [], ok(['log'])), eff('write', { log: add({ k: L(true) }) }), op('clear', [], ok(['other']), no1), cond('clear', o('gte', count('log'), L(free))), eff('clear', { other: { absent: true } })] : [])]
  const wide = { size: undefined, only: undefined, subjects: undefined, wide: undefined }
  for (const [name, z] of Object.entries(kinds)) {
    tn(`D588 ${name} 名字挑不到的車不算，其他的都走得到`, [...spec(z), claim(reach)], 'holds', wide)
    tn(`D588 ${name} 可以先建立再存：那一台走不到`, [...spec(z, { first: false }), claim(reach)], name === '整數' ? 'unfinished' : 'fails', wide) // 整數拿來和別組的比，走不到一律列編號的限定（§5.3）
    tn(`D588 ${name} 其他的車也走不到`, [...spec(z, { never: true }), claim(reach)], 'fails', wide)
    tn(`D592 ${name} 由參數建立、條件擋掉：不問`, [...spec(z, { by: 'param' }), claim(reach)], 'holds', wide)
    tn(`D592 ${name} 由參數建立、條件擋掉，其他的車也走不到`, [...spec(z, { by: 'param', never: true }), claim(reach)], name === '整數' ? 'unfinished' : 'fails', wide) // 參數的整數只試得到幾個候選值（§5.3）
    tn(`D588 ${name} 要 log 滿 50 筆才清得掉：不知道挑不挑得到`, [...spec(z, { free: 50 }), claim(reach)], 'unfinished', { ...wide, size: 2 })
  }
  // 無關的清單一開始就有 ab：車的編號是文字時挑不到 ab
  const first0 = [noun('id', text), noun('tags', list('id', { id: text }), { initial: [{ id: 'ab' }], ...sys }), car, op('addCar', [], ok([], { creates: 'car', choices: [{ noun: 'id', fresh: true }] })), op('mark', ['id'], ok([], { events: [{ lifecycleId: 'car', event: 'mark', whenUnavailable: 'no' }] }), no1)]
  tn('D588 無關的清單一開始就有 ab', [...first0, claim(reach)], 'holds', wide)
  tn('D588 無關的清單一開始就有 ab，for 的值照舊', [...first0, noun('w', text), noun('last', opt(text), { initial: null, ...sys }), op('pick', [], ok(['last'], { choices: [{ noun: 'id', fresh: true }] })), eff('pick', { last: N('id') }), claim({ kind: 'reachability', for: ['w'], assert: all(o('isPresent', N('last')), eq(N('last'), N('w'))) })], 'fails', wide)
  // 一個名字都建立不了：照 D570 (8)。走得到是不成立，其他的成立而且前提碰不到
  const only1 = { ...kinds.有限, type: E('ab'), put: [noun('q', E('ab'))] }
  tn('D588 唯一的名字也挑不到：一台都沒有，走不到', [...spec(only1), claim(reach)], 'unfinished', wide)
  tn('D588 條件永遠不通過：一台都沒有', [...spec(kinds.文字), cond('addCar', L(false)), claim(reach)], 'fails', wide)
  tn('D588 條件永遠不通過：沒有前提', [...spec(kinds.文字), cond('addCar', L(false)), claim(gone)], { v: 'holds', vacuous: true }, wide)
  // 存的 5（ab）之後清得掉：寫死的文字照樣避開（§1.1），整數清掉之後就挑得到，那一台走不到
  for (const [name, type, v] of [['文字', text, L('ab')], ['整數', int(1), L(5)]]) {
    const base = [noun('id', type), noun('h', boo, { initial: false, ...sys }), car, op('addCar', [], ok([], { creates: 'car', choices: [{ noun: 'id', fresh: true }] }), no1), op('mark', ['id'], ok([], { events: [{ lifecycleId: 'car', event: 'mark', whenUnavailable: 'no' }] }), no1), cond('mark', all(o('neq', N('id'), v), any(not(o('isPresent', N('other'))), o('neq', N('id'), N('other')))))], other = x => noun('other', opt(type), { initial: null, ...sys, ...x })
    tn(`D588 ${name} 存了之後清得掉`, [...base, other(), cond('addCar', N('h')), op('store', [], ok(['other', 'h']), no1), cond('store', not(N('h'))), eff('store', { other: v, h: L(true) }), op('clear', [], ok(['other']), no1), cond('clear', N('h')), eff('clear', { other: { absent: true } }), claim(reach)], name === '文字' ? 'holds' : 'unfinished', wide)
    tn(`D588 ${name} 要 q - r > 17 才清得掉`, [...base, other({ initial: v.literal.value }), noun('q', int()), noun('r', int()), op('clear', ['q', 'r'], ok(['other']), no1), cond('clear', o('gt', o('sub', N('q'), N('r')), L(17))), eff('clear', { other: { absent: true } }), claim(reach)], name === '文字' ? 'holds' : 'unfinished', wide)
    tn(`D588 ${name} 放在 for 照舊要走得到`, [...base.slice(0, 2), other({ initial: v.literal.value }), noun('w', type), noun('last', opt(type), { initial: null, ...sys }), op('pick', [], ok(['last'], { choices: [{ noun: 'id', fresh: true }] })), eff('pick', { last: N('id') }), claim({ kind: 'reachability', for: ['w'], assert: all(o('isPresent', N('last')), eq(N('last'), N('w')), any(not(o('isPresent', N('other'))), o('neq', N('last'), N('other')))) })], name === '文字' ? 'fails' : 'unfinished', wide)
  }
  // 不分為什麼建立不了：choices 的限制擋掉的也不問。另外有一個操作由參數建立得了那個名字的，照舊問
  const abc = E('ab', 'ij', 'xy'), fireMark = op('mark', ['id'], ok([], { events: [{ lifecycleId: 'car', event: 'mark', whenUnavailable: 'no' }] }), no1)
  const once = (key, k, of, type) => [noun(k, boo, { initial: false, ...sys }), cond(key, not(N(k))), eff(key, { [k]: L(true) }), op(key, [], ok([k], { creates: type, choices: [{ noun: of, fresh: true }] }), no1)]
  tn('D592 choices 的限制擋掉 ab：不問', [noun('id', abc), car, ...once('addCar', 'g', 'id', 'car'), choice('addCar', o('neq', N('id'), en('ab'))), fireMark, claim(reach)], 'holds', wide)
  tn('D588 沒有限制：每一個都走得到', [noun('id', abc), car, ...once('addCar', 'g', 'id', 'car'), fireMark, claim(reach)], 'holds', wide)
  for (const [w, blocked] of [['也擋掉那個名字：不問', true], ['建立得了那個名字：照舊問', false]]) tn(`D592 另外有一個操作由參數建立，${w}`, [...spec(kinds.文字), op('import', ['id'], ok([], { creates: 'car', whenExists: 'no' }), no1), cond('import', all(o('isPresent', N('other')), ...(blocked ? [o('neq', N('id'), N('other'))] : []))), claim(reach)], blocked ? 'holds' : 'fails', wide)
  // 限制和 §1.1 各擋住一部分：other 還存著 v 時 fresh 避開它，清掉之後換限制擋掉它。拿掉限制，v 就建立得了而且走不到
  for (const [w, type, v, tie, lost] of [['整數', int(1), L(5), [], 'unfinished'], ['有限', abc, en('ab'), [op('same', ['id'], ok(['other']), no1), cond('same', all(N('h'), not(N('h')))), eff('same', { other: N('id') })], 'fails']]) for (const both of [true, false])
    tn(`D592 ${w} ${both ? '限制和 §1.1 各擋一部分：不問' : '沒有限制，清掉之後建立得了'}`, [noun('id', type), noun('other', opt(type), { initial: v.literal.value, ...sys }), noun('h', boo, { initial: false, ...sys }), car, ...tie, ...once('addCar', 'g', 'id', 'car'), op('clear', [], ok(['other', 'h'])), eff('clear', { other: { absent: true }, h: L(true) }), ...(both ? [choice('addCar', any(not(N('h')), o('neq', N('id'), v)))] : []), fireMark, cond('mark', all(o('neq', N('id'), v), any(not(o('isPresent', N('other'))), o('neq', N('id'), N('other'))))), claim(reach)], both ? 'holds' : lost, wide)
  // 每個人一份，全部的人都清掉之後才建立得了 v，v 走不到。人沒有全部放進來時看不出來：往上加，放得完的找得到，放不完的沒有查完
  for (const [w, type, v, tie, want] of [['整數', int(1), L(5), [], 'unfinished'], ['有限', abc, en('ab'), [op('same', ['id', 'u'], ok(['mine']), no1), cond('same', L(false)), eff('same', { mine: N('id') })], 'fails'], ['文字', text, L('ab'), [], 'holds']])
    for (const [who, ut] of [['兩個人', E('ua', 'ub')], ['人用不完', text]]) tn(`D592 ${w} 每個人一份都清掉才建立得了，${who}`, [noun('id', type), noun('u', ut), { kind: 'lifecycle', data: { key: 'usr', per: { nounId: 'u' }, initial: 'i', states: { i: { on: {} } } } }, noun('mine', opt(type), { initial: v.literal.value, per: { nounId: 'u' } }), car, ...tie, ...once('addCar', 'g', 'id', 'car'), op('give', ['u'], ok(['mine'])), eff('give', { mine: { absent: true } }),
      op('mark', ['id', 'u'], ok([], { events: [{ lifecycleId: 'car', event: 'mark', whenUnavailable: 'no' }] }), no1), cond('mark', all(o('neq', N('id'), v), any(not(o('isPresent', N('mine'))), o('neq', N('id'), N('mine'))))), claim(reach)], who === '人用不完' ? 'unfinished' : want, { ...wide, ...(who === '人用不完' ? { maxMs: 10000 } : {}) })
  // 一開始就全部都在的人，兩個都做過才清得掉 other：只放一個人時看起來清不掉
  for (const [who, ut, want] of [['兩個人', E('ua', 'ub'), 'fails'], ['人用不完', text, 'unfinished']]) tn(`D592 要兩個人都做過才清得掉，${who}`, [noun('id', abc), noun('u', ut), { kind: 'lifecycle', data: { key: 'usr', per: { nounId: 'u' }, initial: 'i', states: { i: { on: {} } } } }, noun('did', boo, { initial: false, per: { nounId: 'u' } }), noun('s1', boo, { initial: false, ...sys }), noun('s2', boo, { initial: false, ...sys }), noun('other', opt(abc), { initial: 'ab', ...sys }), car,
    op('one', ['u'], ok(['did', 's1']), no1), cond('one', all(not(N('did')), not(N('s1')))), eff('one', { did: L(true), s1: L(true) }), op('two', ['u'], ok(['did', 's2']), no1), cond('two', all(not(N('did')), N('s1'))), eff('two', { did: L(true), s2: L(true) }), op('clear', [], ok(['other']), no1), cond('clear', N('s2')), eff('clear', { other: { absent: true } }),
    op('same', ['id'], ok(['other']), no1), cond('same', all(N('s1'), not(N('s1')))), eff('same', { other: N('id') }), ...once('addCar', 'g', 'id', 'car'), fireMark, cond('mark', o('neq', N('id'), en('ab'))), claim(reach)], want, wide)
  // fixed 的每一種都要看：Y 時挑得到 ab，可是 Y 時不能 mark
  tn('D588 有一種設定挑得到就照樣問', [noun('mode', E('X', 'Y'), { outside: 'fixed', ...sys }), noun('id', text), noun('p', E('ab')), noun('other', opt(text), { initial: null, ...sys }), noun('h', boo, { initial: false, ...sys }), car,
    op('store', ['p'], ok(['other', 'h']), no1), cond('store', not(N('h'))), eff('store', { other: N('p'), h: L(true) }), op('addCar', [], ok([], { creates: 'car', choices: [{ noun: 'id', fresh: true }] }), no1), cond('addCar', any(N('h'), eq(N('mode'), en('Y')))), fireMark, cond('mark', all(eq(N('mode'), en('X')), any(not(o('isPresent', N('other'))), o('neq', N('id'), N('other'))))), claim(reach)], 'fails', wide)
  // 兩種主體都用 fresh 建立，車和停車場同名時 join 不通過。同名的那一對會不會同時存在，看值用不用得完、是不是同一組
  const lot = { kind: 'lifecycle', data: { key: 'lot', per: { nounId: 'lid' }, initial: 'new', states: { new: { on: { mark: 'marked' } }, marked: { on: {} } } } }
  const pair = (a, b, x = []) => [noun('id', a), noun('lid', b), car, lot, ...once('addCar', 'ga', 'id', 'car'), ...once('addLot', 'gb', 'lid', 'lot'), ...x,
    op('join', ['id', 'lid'], ok([], { events: [{ lifecycleId: 'car', event: 'mark', whenUnavailable: 'no' }, { lifecycleId: 'lot', event: 'mark', whenUnavailable: 'no' }] }), no1), cond('join', o('neq', N('id'), N('lid'))),
    claim({ kind: 'reachability', assert: all(st('marked'), { state: { lifecycleId: 'lot' }, in: ['marked'] }) })]
  const sameGroup = t => [noun('z', opt(t), { initial: null, ...sys }), noun('never', boo, { initial: false, ...sys }), op('za', ['id'], ok(['z']), no1), cond('za', N('never')), eff('za', { z: N('id') }), op('zb', ['lid'], ok(['z']), no1), cond('zb', N('never')), eff('zb', { z: N('lid') })]
  tn('D588 兩種主體 文字：同名的那一對不問', pair(text, text), 'holds', wide)
  tn('D588 兩種主體 整數：同名的那一對不問', pair(int(1), int(1)), 'holds', wide)
  tn('D588 兩種主體 都是 1 到 3，不在同一組：同名可以同時存在', pair(int(1, 3), int(1, 3)), 'fails', wide)
  tn('D588 兩種主體 都是 1 到 3，同一組：同名的不問', pair(int(1, 3), int(1, 3), sameGroup(int(1, 3))), 'holds', wide)
  tn('D588 兩種主體 一種用得完、一種用不完：照樣問', pair(int(1), int(1, 3)), 'unfinished', wide) // 整數拿來和別組的比，走不到要列編號的限定
  tn('D588 兩種主體 文字和 enum：照樣問', pair(text, E('ab', 'ij')), 'fails', wide)
  // 整數的名字：只被條件或限制擋掉的，不靠「不同的編號之間不會重複」，不列 ids；因為 fresh 要避開還存著的 5 才沒有的要列（§5.3）
  for (const [w, x, ids] of [
    ['參數，條件擋掉', [op('addCar', ['id'], ok([], { creates: 'car', whenExists: 'no' }), no1), cond('addCar', o('neq', N('id'), L(5)))], false],
    ['fresh，限制擋掉', [...once('addCar', 'g', 'id', 'car'), choice('addCar', o('neq', N('id'), L(5)))], false],
    ['fresh，還存著 5，限制也擋掉', [noun('other', opt(int(1)), { initial: '5', ...sys }), ...once('addCar', 'g', 'id', 'car'), choice('addCar', o('neq', N('id'), L(5)))], false],
    ['fresh，還存著 5', [noun('other', opt(int(1)), { initial: '5', ...sys }), ...once('addCar', 'g', 'id', 'car'), cond('mark', any(not(o('isPresent', N('other'))), o('neq', N('id'), N('other'))))], true]]) {
    const nm = `D592 整數的 ids，${w}`, a = tn(nm, [noun('id', int(1)), car, ...x, fireMark, ...(ids ? [] : [cond('mark', o('neq', N('id'), L(5)))]), claim(reach)], 'holds', wide)
    if (a) check(`${nm}：限定`, a.limits.includes('ids') === ids, a.limits)
  }
  // 主張說的車從來沒有建立過，有關的步驟又因為放不下才做不到：四種主張都不能說成立（D570 (8)）。放得下就建立得了，所以不能說成立
  {
    const act = [op('addCar', ['id'], ok([], { creates: 'car', whenExists: 'no' }), no1), fireMark], five = E('u1', 'u2', 'u3', 'u4', 'u5')
    const users = ut => [noun('u', ut), { kind: 'lifecycle', data: { key: 'usr', per: { nounId: 'u' }, initial: 'i', states: { i: { on: {} } } } }, noun('did', boo, { initial: false, per: { nounId: 'u' } }), noun('n', int(0, 5), { initial: '0', ...sys }), op('one', ['u'], ok(['did', 'n']), no1), cond('one', all(not(N('did')), o('lt', N('n'), L(5)))), eff('one', { did: L(true), n: o('add', N('n'), L(1)) })]
    const log = [noun('log', list(undefined, { k: boo }), { initial: [], ...sys }), op('write', [], ok(['log'])), eff('write', { log: add({ k: L(true) }) })], num = [noun('n', int(0), { initial: '0', ...sys }), op('inc', [], ok(['n'])), eff('inc', { n: o('add', N('n'), L(1)) })]
    const ways = [
      ['5 個使用者', [...users(five), cond('addCar', o('gte', N('n'), L(5)))], wide, { ...wide, subjects: 5 }],
      ['使用者用不完', [...users(text), cond('addCar', o('gte', N('n'), L(5)))], wide, null],
      ['清單的筆數', [...log, cond('addCar', o('gte', count('log'), L(5)))], { ...wide, size: 2 }, { ...wide, size: 5 }],
      ['數字的上限', [...num, cond('addCar', o('gte', N('n'), L(5)))], { ...wide, max: { n: 2 } }, { ...wide, max: { n: 5 } }]]
    const asks = { invariant: { kind: 'invariant', assert: not(st('marked')) }, absence: { kind: 'absence', after: st('new'), never: st('marked') }, recoverability: { kind: 'recoverability', when: st('marked'), assert: st('new') }, eventually: { kind: 'eventually', when: st('marked'), assert: st('new') } }
    for (const [w, x, small, big] of ways) for (const [k, c] of Object.entries(asks)) {
      const b = [noun('id', E('ab', 'ij')), car, ...act, ...x, claim(c)]
      tn(`D570 (8) 沒有建立過，${w}，${k}`, b, 'unfinished', small)
      if (big) tn(`D570 (8) 放得下就建立得了，${w}，${k}`, b, k === 'recoverability' && w !== '5 個使用者' ? 'unfinished' : 'fails', big) // 清單和數還會再變多，「之後怎麼走都到不了」說不準
      // 和主體無關的主張照限定的規則；條件永遠不通過、別的都放得下時，照定義是成立
      if (k === 'invariant' && w === '5 個使用者') {
        tn('D570 (8) 主張沒有說到主體：照限定的規則', [...b.slice(0, -1), noun('bad', boo, { initial: false, ...sys }), op('set', [], ok(['bad']), no1), cond('set', o('gte', N('n'), L(5))), eff('set', { bad: L(true) }), claim({ kind: 'invariant', assert: not(N('bad')) })], 'holds', wide)
      }
      if (w === '5 個使用者') tn(`D570 (8) 條件永遠不通過，${k}`, [noun('id', E('ab', 'ij')), car, ...act, ...users(E('ua', 'ub')), cond('addCar', all(L(false), o('gte', N('n'), L(1)))), claim(c)], { v: 'holds', vacuous: true }, wide)
    }
  }
  // 車用 fresh、停車場由參數建立：一定先有停車場時，同名的那一對不可能同時存在；沒有先後時車可以先建立
  for (const first of [true, false]) tn(`D592 車 fresh、停車場由參數建立，${first ? '一定先有停車場：同名的不問' : '沒有先後：照舊問'}`, pair(text, text).flatMap(x => x.data.key === 'addLot' ? [op('addLot', ['lid'], ok(['gb'], { creates: 'lot', whenExists: 'no' }), no1)] : [x]).concat(first ? [cond('addCar', N('gb'))] : []), first ? 'holds' : 'fails', wide)
  { // 列出來的是哪幾個；for 的值照舊每一個都算，就算它就是主體
    const a = truth([...spec(kinds.有限, { by: 'param' }), claim(reach)], 'c', {}, { maxMs: 20000 })
    check('D592 證據列出排除了誰', JSON.stringify(a.unborn) === '[{"id":"ab"}]', a.unborn)
    tn('D592 主體就是 for 的名詞：照舊每一個都算', [...spec(kinds.有限, { by: 'param' }), claim({ ...reach, for: ['id'] })], 'fails', wide)
  }
  tn('D588 挑不到的不算，別的車碰得到前提', [...spec(kinds.文字), claim(gone)], { v: 'holds', vacuous: false }, wide)
}

// ═══ 值有限、列不完的文字，要試規格裡任何地方寫得出來、又放得進去的值（§1.5、§5.1）═══
// t 是 [a-z]{2}（676 個，列不完），最前面幾個是 aa、ab、ac、ad。另一邊的值只有型別寫得出來（qq），不在起始值、也不在固定的值裡
{
  const sys = { per: 'system' }, two = { type: 'text', pattern: '[a-z]{2}' }, boo = { type: 'boolean' }, wide = { size: undefined, only: undefined, subjects: undefined, wide: undefined }, no1 = { key: 'no', kind: 'failure', changes: [] }
  const P = (k, ps, set, c) => [op(k, ps, ok(Object.keys(set)), ...(c ? [no1] : [])), ...(c ? [cond(k, c)] : []), eff(k, set)], inv = assert => claim({ kind: 'invariant', assert }), pr = n => o('isPresent', N(n))
  const last = noun('last', two, { initial: 'cd', ...sys }), oth = noun('oth', opt(two), { initial: null, ...sys }), h = noun('h', boo, { initial: false, ...sys }), t = noun('t', two), sl = P('sl', ['t'], { last: N('t') })
  // free：兩種寫法不同的文字比，結果不知道（§1.5），所以直接比的幾題說不出來；先存進 oth 就是同一種
  for (const [w, Y, same] of [['enum', E('qq'), true], ['enum 兩個', E('qq', 'ij'), true], ['只有一個值的樣式', { type: 'text', pattern: 'qq' }, false], ['小樣式', { type: 'text', pattern: 'q[pq]' }, false], ['列不完的樣式', { type: 'text', pattern: 'q[a-z]|[0-9]{2}' }, false]]) {
    const p = noun('p', Y), rows = noun('rows', list('id', { id: Y }), { initial: [], ...sys }), put = P('put', ['p'], { oth: N('p') }), direct = same ? 'fails' : 'unfinished'
    tn(`補字 ${w}：兩個參數各存一處`, [t, p, last, oth, ...sl, ...put, inv(not(all(pr('oth'), eq(N('last'), N('oth')))))], 'fails', wide)
    tn(`補字 ${w}：同一次呼叫的兩個參數`, [t, p, h, ...P('go', ['t', 'p'], { h: L(true) }, eq(N('t'), N('p'))), inv(not(N('h')))], direct, wide)
    tn(`補字 ${w}：存進清單`, [t, p, last, rows, ...sl, ...P('put', ['p'], { rows: add({ id: N('p') }) }, not(has('rows', 'id', N('p')))), inv(not(has('rows', 'id', N('last'))))], direct, wide)
    tn(`補字 ${w}：for`, [p, noun('q', two), oth, ...put, claim({ kind: 'invariant', for: ['q'], assert: not(all(pr('oth'), eq(N('oth'), N('q')))) })], 'fails', wide)
    tn(`補字 ${w}：fixed`, [noun('f', two, { outside: 'fixed', ...sys }), p, h, ...P('go', ['p'], { h: L(true) }, eq(N('f'), N('p'))), inv(not(N('h')))], direct, wide)
    tn(`補字 ${w}：主體的名字`, [noun('acc', two), { kind: 'lifecycle', data: { key: 'ak', per: { nounId: 'acc' }, initial: 'i', states: { i: { on: { go: 'j' } }, j: { on: {} } } } }, p, h, ...P('go', ['acc', 'p'], { h: L(true) }, all({ state: { lifecycleId: 'ak' }, in: ['i'] }, eq(N('acc'), N('p')))), inv(not(N('h')))], direct, wide)
  }
  const lit = v => ({ literal: { type: 'text', value: v } }), four = ['aa', 'ab', 'ac', 'ad'], in4 = n => any(...four.map(v => eq(N(n), lit(v)))), at = noun('last', two, { initial: 'aa', ...sys })
  tn('補字 最前面四個剛好都寫出來了，還有別的', [t, at, ...sl, inv(in4('last'))], 'fails', wide)
  tn('補字 最前面四個都是另一個 enum 的值，還有別的', [t, at, noun('e', E(...four), { initial: 'aa', ...sys }), ...sl, inv(in4('last'))], 'fails', wide)
  // 主體的名字是 enum，別處沒有寫：t 存起來之後是不是那一個的名字
  tn('補字 主體的名字是 enum', [t, last, h, noun('acc', E('qq', 'ij')), { kind: 'lifecycle', data: { key: 'ak', per: { nounId: 'acc' }, initial: 'i', states: { i: { on: {} } } } }, ...sl, ...P('go', ['acc'], { h: L(true) }, all({ state: { lifecycleId: 'ak' }, in: ['i'] }, eq(N('acc'), N('last')))), inv(not(N('h')))], 'fails', wide)
  // 公式、definedBy、決策表的格子、清單的起始值寫的字
  const form = expression => rule({ expression: { formulas: { fx: { expression } } } })
  tn('補字 公式裡的固定值', [t, last, form(lit('qq')), ...sl, inv(o('neq', N('last'), { formula: 'fx' }))], 'fails', wide)
  tn('補字 definedBy 的公式', [t, last, form(lit('qq')), noun('d', two, { definedBy: { formula: 'fx' } }), ...sl, inv(o('neq', N('last'), N('d')))], 'fails', wide)
  tn('補字 清單一開始的內容', [t, last, noun('rows', list('id', { id: two }), { initial: [{ id: 'qq' }], ...sys }), ...sl, inv(not(has('rows', 'id', N('last'))))], 'fails', wide)
}

// ═══ D590：有關的單一名詞和欄位的起始值不算以前挑過的 ═══
{
  // other 一開始是 v，和 last 比過（tie），所以有關。pick 用 fresh 挑 i 存進 last，只挑一次。clear 把 other 拿掉。
  // 整數：other 還是 5 時挑不到 5，拿掉之後挑得到；文字：寫出來的有關的值拿掉之後也避開（§1.1）
  const wide = { size: undefined, only: undefined, subjects: undefined, wide: undefined }, sys = { per: 'system' }, fr = { choices: [{ noun: 'i', fresh: true }] }, no = () => ({ key: 'no', kind: 'failure', changes: [] })
  const none = k => not(o('isPresent', N(k))), has5 = (k, v) => all(o('isPresent', N(k)), eq(N(k), v))
  const limit = (name, a, want) => { if (a) check(`${name}：限定 ids`, a.limits.includes('ids') === want, a.limits) }
  for (const [w, type, v] of [['整數', int(1), L(5)], ['文字', { type: 'text' }, { literal: { type: 'text', value: 'ab' } }]]) {
    const num = w === '整數', pick = [op('pick', [], ok(['last'], fr), no()), cond('pick', none('last')), eff('pick', { last: N('i') })]
    const base = [noun('i', type), noun('last', opt(type), { initial: null, ...sys }), ...pick], tie = x => [op('tie', [], ok(['hit']), no()), cond('tie', x), eff('tie', { hit: L(true) }), noun('hit', { type: 'boolean' }, { initial: false, ...sys })]
    const other = [noun('other', opt(type), { initial: v.literal.value, ...sys }), ...tie(all(o('isPresent', N('other')), o('isPresent', N('last')), eq(N('other'), N('last'))))], clear = [op('clear', [], ok(['other'])), eff('clear', { other: { absent: true } })]
    const claims = {
      永遠不是: [claim({ kind: 'invariant', assert: not(has5('last', v)) }), 'holds', num ? { v: 'fails', len: 2 } : 'holds'],
      走得到: [claim({ kind: 'reachability', assert: has5('last', v) }), num ? 'unfinished' : 'fails', num ? { v: 'holds', len: 2 } : 'fails'],
      一開始之後永遠不是: [claim({ kind: 'absence', after: has5('other', v), never: has5('last', v) }), 'holds', num ? { v: 'fails', len: 2 } : 'holds'],
      回得到: [claim({ kind: 'recoverability', when: none('last'), assert: has5('last', v) }), num ? 'unfinished' : 'fails', num ? 'holds' : 'fails'],
    }
    for (const [q, [c, kept, gone]] of Object.entries(claims)) {
      limit(`D590 ${w} ${q}，一直存著`, tn(`D590 ${w} ${q}，一直存著`, [...base, ...other, c], kept, wide), num)
      tn(`D590 ${w} ${q}，拿得掉`, [...base, ...other, ...clear, c], gone, wide)
    }
    // 搬到另一個有關的名詞：還是有人存著
    const move = [noun('m', opt(type), { initial: null, ...sys }), op('move', [], ok(['m', 'other']), no()), cond('move', o('isPresent', N('other'))), eff('move', { m: N('other'), other: { absent: true } })]
    tn(`D590 ${w} 搬到另一個名詞，還存著`, [...base, ...other, ...move, claims.永遠不是[0]], 'holds', wide)
    // 清單裡不是識別值的欄位，也是還存著才避開；識別欄位刪掉也不能再挑
    const box = id => [noun('box', list(id ? 'k' : undefined, { k: type }), { initial: [{ k: v.literal.value }], ...sys }), ...tie(all(o('isPresent', N('last')), some('box', eq(F('k'), N('last')))))], drop = [op('drop', [], ok(['box'])), eff('drop', { box: remove() })]
    tn(`D590 ${w} 清單的欄位，一直在`, [...base, ...box(false), claims.永遠不是[0]], 'holds', wide)
    tn(`D590 ${w} 清單的欄位，刪得掉`, [...base, ...box(false), ...drop, claims.永遠不是[0]], num ? { v: 'fails', len: 2 } : 'holds', wide)
    tn(`D590 ${w} 清單的識別欄位，刪掉也不能再挑`, [...base, ...box(true), ...drop, claims.永遠不是[0]], 'holds', wide)
    // 每一個帳號各存一張卡號，一開始都是 v：全部的帳號都拿掉才挑得到
    const card = [noun('acc', { type: 'enum', values: ['A', 'B'] }), noun('card', opt(type), { initial: v.literal.value, per: { nounId: 'acc' } }), op('tie', ['acc'], ok(['hit']), no()), cond('tie', all(o('isPresent', N('card')), o('isPresent', N('last')), eq(N('card'), N('last')))), eff('tie', { hit: L(true) }), noun('hit', { type: 'boolean' }, { initial: false, ...sys })], give = [op('give', ['acc'], ok(['card'])), eff('give', { card: { absent: true } })]
    tn(`D590 ${w} 每個帳號一張，拿不掉`, [...base, ...card, claims.永遠不是[0]], 'holds', wide)
    tn(`D590 ${w} 每個帳號一張，都拿得掉`, [...base, ...card, ...give, claims.永遠不是[0]], num ? { v: 'fails', len: 3 } : 'holds', wide)
  }
}

// ═══ 寫死的集合裡的值要試到 ═══
// 集合 {1000, 2000, 9000}；last 一開始是 1000，use(code) 存進去。要試到 2000 或 9000 才知道 last 會變。整數另外看一直加一、要加到 40 才碰到 {12, 40} 的。
// 同一個意思寫成一個一個比（any 加 eq）、contains、in、決策表格子的陣列，答案都一樣。in 不收文字（11 章 D484），是沒有查完；不是寫死的集合也是
{
  const sys = { per: 'system' }, free = { size: undefined, only: undefined, subjects: undefined, wide: undefined }, no1 = { key: 'no', kind: 'failure', changes: [] }, boo = { type: 'boolean' }, own = (k, t, initial) => noun(k, t, { initial, ...sys })
  const P = (k, ps, set, c) => [op(k, ps, ok(Object.keys(set)), ...(c ? [no1] : [])), ...(c ? [cond(k, c)] : []), eff(k, set)], V = ['1000', '2000', '9000'], inv = (assert, x = {}) => claim({ kind: 'invariant', ...x, assert })
  const If = (condition, a, b) => ({ op: 'if', condition, then: a, else: b }), form = expression => rule({ expression: { formulas: { fx: { expression } } } })
  const table = (key, input, cells) => [rule({ anchors: [{ operationId: key, kind: 'condition' }], decisionTable: { key: 'tb', inputs: [input], rules: [{ when: { [input]: cells }, then: { result: 'ok' } }] } })] // 別的值沒有列會中，做了什麼不知道；集合裡的值是確定的
  for (const [w, type, t] of [['文字', { type: 'text', pattern: '[0-9]{4}' }, 'text'], ['整數', int(0, 9999), 'integer'], ['enum', E('0001', ...V), 'enum']]) {
    const lv = v => ({ literal: { type: t, value: v } }), last = N('last'), code = N('code'), was = eq(last, lv('1000')), base = [noun('code', type), own('last', type, '1000')], set = { literal: { type: 'set', ...(t === 'enum' ? {} : { of: t }), values: V } }, none1 = t === 'enum' ? 'fails' : 'unfinished'
    for (const [how, isIn] of [['一個一個比', x => any(...V.map(v => eq(x, lv(v))))], ['contains', x => o('contains', set, x)], ['in', x => ({ op: 'in', args: [x, V.map(lv)] })]]) {
      const use = P('use', ['code'], { last: code }), asks = {
        條件: [...P('use', ['code'], { last: code }, isIn(code)), inv(was)],
        invariant: [...use, inv(not(all(isIn(last), not(was))))],
        absence: [...use, claim({ kind: 'absence', after: was, never: all(isIn(last), not(was)) })],
        公式: [form(If(isIn(code), L(1), L(0))), ...P('use', ['code'], { last: code }, eq({ formula: 'fx' }, L(1))), inv(was)],
        for: [...use, noun('w', type), inv(not(all(isIn(N('w')), eq(last, N('w')), not(was))), { for: ['w'] })],
        effect: [...P('use', ['code'], { last: If(isIn(code), code, lv('1000')) }), inv(was)],
        ...(how === '一個一個比' ? { 決策表: [...P('use', ['code'], { last: code }).map(x => x.kind === 'operation' ? op('use', ['code'], ok(['last']), no1) : x), ...table('use', 'code', V), inv(was)] } : {}),
        決策表讀Predicate: [...P('use', ['code'], { last: code }).map(x => x.kind === 'operation' ? op('use', ['code'], ok(['last']), no1) : x), rule({ expression: { predicates: { pp: { predicate: isIn(code) } } }, anchors: [{ operationId: 'use', kind: 'condition' }], decisionTable: { key: 'tb', inputs: ['pp'], rules: [{ when: { pp: true }, then: { result: 'ok' } }, { when: { pp: false }, then: { result: 'no' } }] } }), inv(was)],
      }
      const bad = how === 'in' && t === 'text', ask = (k, x, want) => { const nm = `寫死的集合 ${w}，${how}，${k}`, a = tn(nm, x, bad ? 'unfinished' : want, free); if (a && bad) check(`${nm}：原因`, a.reason.includes('沒有做的運算：in 的值不是'), a.reason) }
      for (const [k, x] of Object.entries(asks)) ask(k, [...base, ...x], 'fails')
      // 不在集合裡的：只收 0001，它不在集合裡。code 會存下來，不算「只和不會變的數比」，文字和整數走不到的只能說沒有查完
      const only = P('use', ['code'], { last: code }, eq(code, lv('0001')))
      ask('碰不到集合裡的', [noun('code', type), own('last', type, '0001'), ...only, inv(not(isIn(last)))], 'holds')
      ask('碰不到集合裡的，走得到', [noun('code', type), own('last', type, '0001'), ...only, claim({ kind: 'reachability', assert: isIn(last) })], none1)
      ask('只收集合裡的', [...base, ...P('use', ['code'], { last: code }, isIn(code)), inv(isIn(last))], 'holds')
      // 沒有值（11 章 D498 (1)）：直接拿來問是求不出值，不是「不在裡面」；先用 isPresent 問過就求得出。z 一直沒有值，p 是選填的參數
      const z = N('z'), pr = x => o('isPresent', x), none = [own('z', opt(type), null), own('hit', boo, false)], hit = (c) => P('use', ['p'], { hit: L(true) }, c)
      ask('沒有值，不在裡面', [...none, inv(not(isIn(z)))], 'unfinished')
      ask('沒有值，走得到', [...none, claim({ kind: 'reachability', assert: isIn(z) })], 'unfinished')
      ask('沒有值，不會反過來', [...none, inv(isIn(z))], 'unfinished')
      ask('沒有值，先問有沒有', [...none, inv(not(all(pr(z), isIn(z))))], 'holds')
      ask('沒有值，先問有沒有，或', [...none, inv(any(not(pr(z)), isIn(z)))], 'holds')
      ask('選填的參數，給了集合裡的', [...none, noun('p', opt(type)), ...hit(isIn(N('p'))), inv(not(N('hit')))], 'fails')
      ask('選填的參數，沒給的時候', [...none, noun('p', opt(type)), ...hit(all(not(pr(N('p'))), isIn(N('p')))), inv(not(N('hit')))], 'unfinished')
      ask('選填的參數，沒給的時候，先問有沒有', [...none, noun('p', opt(type)), ...hit(all(not(pr(N('p'))), pr(N('p')), isIn(N('p')))), inv(not(N('hit')))], 'holds')
    }
    // 空的集合：有值就不在裡面；沒有值照舊求不出
    {
      const isIn = x => o('contains', { literal: { ...set.literal, values: [] } }, x), use = P('use', ['code'], { last: code })
      tn(`空的集合 ${w}，有值`, [...base, ...use, inv(not(isIn(last)))], 'holds', free)
      tn(`空的集合 ${w}，走得到`, [...base, ...use, claim({ kind: 'reachability', assert: isIn(last) })], none1, free)
      tn(`空的集合 ${w}，沒有值`, [own('z', opt(type), null), inv(not(isIn(N('z'))))], 'unfinished', free)
      tn(`空的集合 ${w}，先問有沒有`, [own('z', opt(type), null), inv(not(all(o('isPresent', N('z')), isIn(N('z')))))], 'holds', free)
    }
    // 不是寫死的集合照舊沒有查完；和主張無關的不影響
    const st = { type: 'set', of: type.type === 'enum' ? E(...V) : { type: t } }, half = vs => ({ literal: { ...set.literal, values: vs } })
    for (const [k, xs, e] of [
      ['存下來的', [own('ok3', st, V)], o('contains', N('ok3'), last)],
      ['聯集', [], o('contains', o('union', half(V.slice(0, 1)), half(V.slice(1))), last)],
      ['交集', [], o('contains', o('intersect', set, half(V.slice(1))), last)],
      ['in 的選項有名詞', [own('v', type, '2000')], { op: 'in', args: [last, [lv('1000'), N('v')]] }],
      ['in 沒有選項', [], { op: 'in', args: [last, []] }],
    ]) {
      const nm = `不是寫死的集合 ${w}，${k}`, a = tn(nm, [...base, ...xs, ...P('use', ['code'], { last: code }), inv(not(all(e, not(was))))], 'unfinished', free)
      if (a) check(`${nm}：原因`, /沒有做的(運算：(contains|in) |型別：ok3)/.test(a.reason), a.reason)
      tn(`${nm}：和主張無關`, [...base, ...xs, own('hit', boo, false), own('far', boo, false), ...P('other', [], { far: L(true) }, e), inv(not(N('hit')))], 'holds', free)
    }
  }
  { // 集合的值和比的那一邊型別不合：是型別錯誤的規格，不算答案（wire-format：文字對文字、整數對同單位的整數）
    const S = (of, ...values) => ({ literal: { type: 'set', ...(of === 'enum' ? {} : { of }), values } }), has = (s, x) => o('contains', s, x), isOne = (x, ...vs) => ({ op: 'in', args: [x, vs] }), T = { type: 'text' }, D = { type: 'decimal', scale: 1 }, ev = v => ({ literal: { type: 'enum', value: v } }), yen = { ...int(0), unit: 'yen' }, kg = v => ({ literal: { type: 'integer', value: v, unit: 'kg' } })
    const hit = own('hit', boo, false), far = own('far', boo, false), x = N('x'), rows = own('rows', list(undefined, { k: T }), [{ k: 'ab' }])
    for (const [k, t, start, e, more = []] of [
      ['文字配整數', T, '12', has(S('integer', '12', '40'), x)], ['文字配 enum', T, 'ab', has(S('enum', 'ab'), x)], ['文字配 enum，in', T, 'ab', isOne(x, ev('ab'))], ['整數配文字', int(0), '12', has(S('text', '12'), x)], ['整數配 enum，in', int(0), '12', isOne(x, ev('12'))],
      ['enum 配文字', E('ab', 'ij'), 'ab', has(S('text', 'ab'), x)], ['enum 配整數，in', E('1', '2'), '1', isOne(x, L(1))], ['小數配整數', D, '1.0', has(S('integer', '1'), x)], ['小數配整數，in', D, '1.0', isOne(x, L(1))], ['有單位的整數', yen, '12', has(S('integer', '12'), x)], ['單位不同，in', yen, '12', isOne(x, kg('12'))],
      ['文字配空的、沒寫 of', T, 'ab', has(S('enum'), x)], ['公式', T, '12', has(S('integer', '12'), { formula: 'fx' }), [form(x)]], ['if 的一支', T, '12', has(S('integer', '12'), If(N('far'), L(12), x))], ['清單的欄位', T, 'ab', { op: 'exists', list: 'rows', as: 'r', holds: has(S('enum', 'ab'), { field: 'k', of: 'r' }) }, [rows]],
      ['筆數', T, 'ab', has(S('text', '1'), count('rows')), [rows]], ['加起來', int(0), '1', has(S('text', '2'), o('add', x, L(1)))],
    ]) {
      const base = [own('x', t, start), hit, far, ...more], nm = `集合的型別不合，${k}`
      for (const [w, q] of [['主張', [inv(not(e))]], ['條件', [...P('use', [], { hit: L(true) }, e), inv(not(N('hit')))]]]) { const a = tn(`${nm}，${w}`, [...base, ...q], 'unfinished', free); if (a) check(`${nm}，${w}：原因`, a.reason.includes('的集合比'), a.reason) }
      tn(`${nm}，和主張無關`, [...base, ...P('other', [], { far: L(true) }, e), inv(not(N('hit')))], 'holds', free)
    }
    tn('集合的型別合，單位相同，in', [own('x', yen, '12'), claim({ kind: 'reachability', assert: isOne(x, { literal: { type: 'integer', value: '12', unit: 'yen' } }) })], 'holds', free)
    tn('集合的型別合，ref 指到的是 enum', [own('tags', list('id', { id: E('ab', 'ij') }), [{ id: 'ab' }, { id: 'ij' }]), own('x', { type: 'ref', list: 'tags' }, 'ab'), claim({ kind: 'reachability', assert: has(S('enum', 'ab'), x) })], 'holds', free)
    tn('集合的型別合，筆數', [rows, claim({ kind: 'reachability', assert: has(S('integer', '1'), count('rows')) })], 'holds', free)
  }
  { // n 從 0 一直加一。最前面碰到的是 12；要走到 40 才不成立
    for (const [how, isIn] of [['一個一個比', x => any(eq(x, L(12)), eq(x, L(40)))], ['contains', x => o('contains', { literal: { type: 'set', of: 'integer', values: ['12', '40'] } }, x)], ['in', x => ({ op: 'in', args: [x, [L(12), L(40)]] })]]) {
    const n = N('n'), late = x => all(isIn(x), o('gt', x, L(12))), base = [own('n', int(0), '0'), ...P('inc', [], { n: o('add', n, L(1)) })], hit = own('hit', boo, false), last = own('last', int(0), '0'), low = inv(o('lte', N('last'), L(12)))
    for (const [k, x] of Object.entries({
      條件: [hit, ...P('use', [], { hit: L(true) }, late(n)), inv(not(N('hit')))],
      invariant: [inv(not(late(n)))],
      absence: [claim({ kind: 'absence', after: eq(n, L(0)), never: late(n) })],
      公式: [hit, form(If(isIn(n), n, L(0))), ...P('use', [], { hit: L(true) }, o('gt', { formula: 'fx' }, L(12))), inv(not(N('hit')))],
      for: [noun('w', int(0)), inv(not(all(isIn(N('w')), eq(n, N('w')), o('gt', n, L(12)))), { for: ['w'] })],
      effect: [last, ...P('use', [], { last: If(isIn(n), n, L(0)) }), low],
      ...(how === '一個一個比' ? { 決策表: [last, op('use', [], ok(['last']), no1), eff('use', { last: n }), ...table('use', 'n', ['12', '40']), low] } : {}),
    })) tn(`寫死的集合 加到 40，${how}，${k}`, [...base, ...x], 'fails', { ...free, maxMs: 20000 })
  } }
}

// ═══ 拿去算、比大小，或和小數、算出來的數比的整數，也是要剛好某一個數（§6 第 8 點，D587 (13)）═══
// pick 用 fresh 挑 i 存進 last，只挑一次。e 只有 last 是 1 才會對。other 一直是 1（只有 tie 比過它）：1 被占住，挑不到，不能給反例；other 是 7 就挑得到
{
  const sys = { per: 'system' }, one = int(1), none = { size: undefined, only: undefined, subjects: undefined, wide: undefined, maxMs: 8000 }, no1 = { key: 'no', kind: 'failure', changes: [] }, boo = { type: 'boolean' }, last = N('last'), pr = o('isPresent', last)
  const P = (k, ps, set, c, x = {}) => [op(k, ps, ok(Object.keys(set), x), ...(c ? [no1] : [])), ...(c ? [cond(k, c)] : []), eff(k, set)], own = (k, t, initial) => noun(k, t, { initial, ...sys })
  const m2 = [own('m', one, '2'), ...P('sm', [], { m: L(2) })]
  const ways = {
    等於清單筆數: [[own('rows', list(undefined, { k: boo }), []), ...P('put', [], { rows: add({ k: L(true) }) }, o('lt', count('rows'), L(1)))], eq(last, count('rows'))],
    每筆都算它的加總: [[own('rows', list(undefined, { k: boo }), [{ k: true }])], eq({ op: 'sum', list: 'rows', as: 'r', of: last }, L(1))],
    存進清單再加總: [[own('rows', list(undefined, { k: one }), []), ...P('put', [], { rows: add({ k: last }) }, all(pr, o('lt', count('rows'), L(1))))], eq({ op: 'sum', list: 'rows', as: 'r', of: { field: 'k', of: 'r' } }, L(1))],
    加一等於2: [[], eq(o('add', last, L(1)), L(2))],
    減一等於0: [[], eq(o('sub', last, L(1)), L(0))],
    自己加自己: [[], eq(o('add', last, last), L(2))],
    加起來等於存著的: [m2, eq(o('add', last, L(1)), N('m'))],
    公式: [[rule({ expression: { formulas: { fx: { expression: o('add', last, L(1)) } } } })], eq({ formula: 'fx' }, L(2))],
    小於2: [[], o('lt', last, L(2))],
    反過來大於: [[], o('gt', L(2), last)],
    小於存著的: [m2, o('lt', last, N('m'))],
    小於存著的小數: [[own('d', { type: 'decimal', scale: 1 }, '1.5'), ...P('sd', [], { d: { literal: { type: 'decimal', value: '1.5' } } })], o('lt', last, N('d'))],
    選出來的: [[own('b', boo, false), ...P('fb', [], { b: L(true) })], eq(last, { op: 'if', condition: N('b'), then: L(1), else: L(0) })],
  }
  for (const [w, [x, e]] of Object.entries(ways)) for (const [k, ask] of Object.entries({
    invariant: [claim({ kind: 'invariant', assert: not(all(pr, e)) })],
    absence: [claim({ kind: 'absence', after: not(pr), never: all(pr, e) })],
    條件裡: [own('hit', boo, false), ...P('fire', [], { hit: L(true) }, all(pr, e)), claim({ kind: 'invariant', assert: not(N('hit')) })],
  })) {
    const b = v => [noun('i', one), own('last', opt(one), null), own('other', one, v), own('tt', boo, false), ...P('tie', [], { tt: L(true) }, all(pr, eq(last, N('other')))), ...P('pick', [], { last: N('i') }, not(pr), { choices: [{ noun: 'i', fresh: true }] }), ...x, ...ask]
    const nm = `D587 (13) 剛好某一個數，${w}，${k}`
    if (!skip(nm)) { const a = truth(b('1'), 'c', {}, { ...range, ...none }); check(`${nm}：1 被占住`, ['holds', 'unfinished'].includes(a.verdict), { got: a.verdict, reason: a.reason, cex: a.cex }) }
    tn(`${nm}：沒有占住`, b('7'), 'fails', none)
  }
}

// ═══ 名字多準備 2 個有沒有差（和多準備 0、1 個比）═══
if (!only) {
  let diff = 0
  for (const { name, batch, r, v } of all_) for (const extraNames of [0, 1]) {
    const a = truth(batch, 'c', {}, { ...range, ...r, extraNames })
    if (a.verdict !== v.verdict || a.vacuous !== v.vacuous) { diff++; console.log(`名字個數有差：${name} 多 ${extraNames} 個是 ${a.verdict}，多 2 個是 ${v.verdict}`) }
  }
  check('名字多準備幾個結論都一樣', diff === 0)
}

// ═══ 結果 ═══
{
  console.log(`${parts > 1 ? `第 ${part}／${parts} 段：` : ''}通過 ${pass}，失敗 ${fail}；給的一格太粗、改成自己決定的 ${coarse} 題`)
  slow.sort((a, b) => b[0] - a[0])
  console.log('最慢：', slow.slice(0, 5).map(([ms, n, s]) => `${n} ${ms.toFixed(0)}ms/${s}`).join('； '))
}
