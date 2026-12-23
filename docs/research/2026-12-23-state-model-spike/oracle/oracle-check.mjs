// 每一題的答案都是照 semantics.md 用手推的，理由寫在題目旁邊。
// 所有 fails（和 reachability 的 holds）附的 cex 都再用 replay 檢查一次。
import { truth, replay, describe } from './oracle.mjs'

let pass = 0, fail = 0, slow = []
const all_ = []
const only = process.argv[2]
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
const st = (lifecycleId, ...states) => ({ state: { lifecycleId }, in: states })
const list = (identity, fields, x = {}) => ({ type: 'list', identity, fields, ...x })

const range = { size: 2, wide: [0, 3], maxStates: 20000 }
// 期望：{ v, vacuous?, len?（cex 步數） }
// 第三版以前的題目寫的都是「整個系統只有一份」：照新文字要寫明 per: "system"，這裡自動補上。
// 考主體的新題目用 tn、rn，不補。
const old = batch => {
  const changed = new Set(batch.filter(b => b.kind === 'operation').flatMap(b => b.data.outcomes.flatMap(o => o.changes ?? [])))
  return batch.map(b => (b.kind === 'lifecycle' || (b.kind === 'noun' && changed.has(b.data.key))) && b.data.per === undefined ? { ...b, data: { ...b.data, per: 'system' } } : b)
}
const t = (name, batch, want, r) => tn(name, old(batch), want, r)
function tn(name, batch, want, r = {}) {
  if (only && !name.includes(only)) return null
  const rg = { ...range, ...r }
  const t0 = performance.now()
  let a
  try { a = truth(batch, 'c', {}, rg) } catch (e) { check(name, false, e.stack); return null }
  const ms = performance.now() - t0
  slow.push([ms, name, a.states])
  all_.push({ name, batch, r, v: a })
  if (typeof want === 'string') want = { v: want }
  check(name, a.verdict === want.v, { want: want.v, got: a.verdict, reason: a.reason, cex: a.cex })
  if (want.vacuous !== undefined) check(`${name}：vacuous`, a.vacuous === want.vacuous, a)
  if (want.len !== undefined) check(`${name}：步數`, a.cex?.steps.length === want.len, a.cex)
  check(`${name}：verdictIfGiven`, a.verdictIfGiven === (want.given ?? (a.guessedStart ? a.verdictIfGiven : want.v)), a)
  if (want.complete !== undefined) check(`${name}：complete`, a.complete === want.complete, a)
  const kind = batch.flatMap(b => Object.values(b.data.expression?.claims ?? {}))[0].kind
  const g = a.verdictIfGiven
  if (g === 'fails' || (g === 'holds' && kind === 'reachability')) {
    if (kind !== 'reachability' || g === 'holds') {
      const p = a.cex && replay(batch, 'c', {}, a.cex, { tickSeconds: rg.tickSeconds })
      if (!rg.only) check(`${name}：重放`, p?.ok && !!p.guessedStart === !!a.guessedStart, { p, cex: a.cex })
    }
  }
  return a
}
const sk = name => only && !name.includes(only)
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
  t('1.1 fresh 不撞以前挑過的（for 的名字）', [...s, ...drop, noun('p', T), claim({ kind: 'absence', for: ['p'], after: hap('add', 'ok', { newId: N('p') }), never: hap('add', 'ok', { newId: N('p') }) })], 'holds')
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
  t('5.2 有時間時走不到是沒有查完', [...enq, claim({ kind: 'reachability', assert: L(false) })], 'unfinished', h)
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
  t('5.2 20 分鐘一格成立', retry, 'holds', { tickSeconds: 1200 })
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
  t('5.1 先算超出範圍', all1, 'holds', { size: 1 })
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
  t('1.2 猜的起點：reachability 走不到', [...g, claim({ kind: 'reachability', assert: hap('z', 'x') })], { v: 'unfinished', given: 'fails' }) // 「只看一份」拿掉了：寫明是整個系統一份、沒有別的限定，走不到就是確定的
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
  t('only：猜的起點在留下來的裡面', [...s, f], { v: 'unfinished', given: 'fails' }, { only: { operations: ['on', 'touch'], nouns: ['d', 'g'] } })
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
  tn('1.1 creates，沒讀到狀態的主張', [cs, noun('d', B, { initial: false, per: 'system' }), op('open', [], ok(['d'], { creates: 'cs' })), eff('open', { d: L(false) }), op('merge', [], ok([], evs), no()), claim({ kind: 'invariant', assert: not(N('d')) })], 'holds')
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
  tn('3.2 有 creates 的失敗算做得到', [cs, noun('d', B, { initial: false, per: 'system' }), ...no2], 'holds')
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
  lim('5.1 時間點', t('5.1 時間點只試了幾個值', [...book, claim({ kind: 'reachability', assert: L(false) })], 'unfinished', h), 'numbers/start', true)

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
  // 只放一個時看不到，範圍裡是成立，但要列出限定
  lim('主體 共用', tn('主體 別的主體改共用的資料：放一個看不到', shared, 'holds', S(1)), 'subjects', true)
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
  lim('主體 最多開', tn('主體 最多開 2 個：放兩個看不到', [shut, cnt, ...up, ...close(ev('cs', 'close')), le(2)], 'holds', r(2)), 'subjects', true) // 要放幾個由呼叫的人選
  tn('主體 最多開 2 個：放三個看得到', [shut, cnt, ...up, ...close(ev('cs', 'close')), le(2)], { v: 'fails', len: 3 }, r(3))
  // 有檢查：最多 1 個
  const guard = [op('open', [], ok(['cnt'], { creates: 'cs' }), no()), cond('open', o('lt', N('cnt'), L(1))), eff('open', { cnt: plus1('cnt') })]
  tn('主體 有檢查：最多開 1 個', [shut, cnt, ...guard, ...close(ev('cs', 'close')), le(1)], 'holds', r(2))
}
{
  // §5.1 會加也會減的整數：和清單的筆數同一套規則
  const c = noun('c', int(), { initial: '0', ...sys }), s = [c, op('up', [], ok(['c'])), eff('up', { c: plus1('c') }), op('dn', [], ok(['c'])), eff('dn', { c: minus1('c') })], le = n => claim({ kind: 'invariant', assert: o('lte', N('c'), L(n)) })
  lim('整數上限', tn('整數上限 只看上限以內', [...s, le(5)], 'holds', { max: { c: 3 }, min: { c: -1 } }), 'max', true) // 上限由呼叫的人選
  tn('整數上限 夠大就看得到', [...s, le(5)], { v: 'fails', len: 6 }, { max: { c: 7 }, min: { c: -1 } })
  tn('整數上限 沒給就用完預算', [...s, claim({ kind: 'invariant', assert: L(true) })], { v: 'unfinished', complete: false }, { maxStates: 50 })
  tn('整數上限 給了就看得完', [...s, claim({ kind: 'invariant', assert: L(true) })], { v: 'holds', complete: true }, { maxStates: 50, max: { c: 3 }, min: { c: -3 } })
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
  tn('主體 放三個就走得到', [cs, k, z, op('bump', [], ok(['k', 'z']), no()), cond('bump', not(N('z'))), eff('bump', { k: plus1('k'), z: L(true) }), ...merge, cond('merge', o('gte', N('k'), L(3))), claim({ kind: 'reachability', assert: isM })], 'unfinished', S(3)) // 有三個時走得到，只有一個時走不到：一開始有幾個都是真的可能
}
{
  // §1.1 fixed 沒有寫 per：別的主體讀到的是不知道；寫了就各有一份，或整個系統一份
  const k = noun('k', int(0, 9), { initial: '0', ...sys }), s = x => [cs, k, noun('flag', B, { outside: 'fixed', ...x }), noun('z', B, { initial: false, ...per('cs') }), op('mark', [], ok(['k', 'z']), no()), cond('mark', all(not(N('z')), N('flag'))), eff('mark', { k: plus1('k'), z: L(true) }), claim({ kind: 'invariant', assert: any(N('flag'), eq(N('k'), L(0))) })]
  tn('主體 fixed 沒寫 per，只放一個', s({}), 'holds', S(1))
  tn('主體 fixed 沒寫 per，別的主體讀到不知道', s({}), 'unfinished', S(2))
  tn('主體 fixed 整個系統一份', s(sys), 'holds', S(2))
  tn('主體 fixed 每一個各一份', s(per('cs')), { v: 'fails', len: 1 }, S(2))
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
  console.log(`通過 ${pass}，失敗 ${fail}`)
  slow.sort((a, b) => b[0] - a[0])
  console.log('最慢：', slow.slice(0, 5).map(([ms, n, s]) => `${n} ${ms.toFixed(0)}ms/${s}`).join('； '))
}
