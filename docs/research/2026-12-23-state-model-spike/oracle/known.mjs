// 這個驗算看得懂哪些寫法（17 章 §7：沒有對照過的寫法，結論是沒有查完）。
// 一律是允許清單：只列真的有處理的，和文字說不影響結論的（標題、說明、代碼）。不在清單上的回一句「是哪一種、在哪裡」，看得懂的回 null。
// 忽略不認得的欄位會說錯：時間點的 max 不看，超出的值就照樣存進去，「成立」和「不成立」都可能是錯的。

const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k)
const isMap = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const NOTE = ['id', 'key', 'title', 'description'] // 不影響結論
const first = (xs, f) => { for (const x of xs) { const r = f(x); if (r) return r } return null }
// 一個物件有沒有不認得的欄位；值是 undefined 的當成沒有寫
function extra(where, o, keys) {
  if (!isMap(o)) return `看不懂的寫法：${where}`
  const k = Object.keys(o).find(k => o[k] !== undefined && !keys.includes(k))
  return k === undefined ? null : `沒有做的設定：${where} 的 ${k}`
}

// ── 值 ──
const INTEGER = /^-?\d+$/, INSTANT = /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)$/, DURATION = /^-?P(?=\d|T\d)(\d+W)?(\d+D)?(T(?=\d)(\d+H)?(\d+M)?(\d+(\.\d+)?S)?)?$/
export const isDuration = v => typeof v === 'string' && DURATION.test(v)
const isInstant = v => typeof v === 'string' && INSTANT.test(v) && Number.isFinite(Date.parse(v))
const big = v => (typeof v === 'number' || (typeof v === 'string' && INTEGER.test(v))) && !Number.isSafeInteger(Number(v)) // 大到 JavaScript 分不出來
function oddValue(where, type, v) {
  if (v === null || v === undefined) return null
  if (type === 'integer') return big(v) ? `整數太大：${where} ${v}` : Number.isInteger(v) || (typeof v === 'string' && INTEGER.test(v)) ? null : `看不懂的整數：${where} ${JSON.stringify(v)}`
  if (type === 'boolean') return typeof v === 'boolean' ? null : `看不懂的布林：${where} ${JSON.stringify(v)}`
  if (type === 'duration') return isDuration(v) ? null : `看不懂的期間：${where} ${JSON.stringify(v)}`
  if (type === 'instant') return isInstant(v) ? null : `看不懂的時間點：${where} ${JSON.stringify(v)}`
  if (type === 'enum' || type === 'text') return typeof v === 'string' ? null : `看不懂的文字：${where} ${JSON.stringify(v)}`
  return null // ref：照它指的欄位，見 oddInitial
}

// ── 型別 ──
const TYPE = { boolean: [], integer: ['min', 'max', 'unit', 'scale'], // scale 是 readable 把小數換成的，整數自己寫的在 oddDecimal 擋掉
  enum: ['values'], text: ['pattern', 'maxLength'], duration: [], instant: [], ref: ['list'], list: ['identity', 'ordered', 'maxItems', 'fields'] }
// where：哪個名詞、哪個欄位。inside：清單的欄位
export function oddType(where, t, inside = false) {
  if (!isMap(t)) return `看不懂的型別：${where}`
  if (t.type === undefined && t.noun !== undefined) return extra(`${where} 的型別`, t, ['noun', 'optional'])
  if (!has(TYPE, t.type)) return `沒有做的型別：${where} 是 ${t.type}`
  if (inside && t.type === 'list') return `沒有做的型別：${where} 是清單裡的清單`
  const x = extra(`${where} 的型別 ${t.type}`, t, ['type', 'optional', ...TYPE[t.type]])
  if (x) return x
  if (t.scale) return null // 小數：oddDecimal 看過了
  if (t.type === 'integer') return oddValue(`${where} 的 min`, 'integer', t.min) ?? oddValue(`${where} 的 max`, 'integer', t.max)
  if (t.type === 'enum') return Array.isArray(t.values) && t.values.every(v => typeof v === 'string') ? null : `看不懂的寫法：${where} 的 values`
  if (t.type === 'list') return isMap(t.fields) ? first(Object.entries(t.fields), ([k, f]) => oddType(`${where}.${k}`, f, true)) : `看不懂的寫法：${where} 的 fields`
  return null
}
// 名詞自己的欄位（型別、起始值另外看）
export function oddNoun(n) {
  return extra(n.key, n, [...NOTE, 'type', 'initial', 'outside', 'definedBy', 'per'])
    ?? (n.outside === undefined || ['fixed', 'free', 'increasing'].includes(n.outside) ? null : `沒有做的設定：${n.key} 的 outside 是 ${JSON.stringify(n.outside)}`)
    ?? (n.definedBy === undefined ? null : extra(`${n.key} 的 definedBy`, n.definedBy, ['formula', 'predicate', 'external']))
}
// 起始值。base(型別) 是拿掉 ref、{ noun } 之後的型別
export function oddInitial(n, t, base) {
  if (!has(n, 'initial') || n.initial === null) return null
  if (t.type !== 'list') return base(t).scale ? null : oddValue(`${n.key} 的 initial`, base(t).type, n.initial)
  if (!Array.isArray(n.initial) || !n.initial.every(isMap)) return `看不懂的寫法：${n.key} 的 initial`
  return first(n.initial, r => first(Object.entries(t.fields), ([k, f]) => base(f).scale ? null : oddValue(`${n.key}.${k} 的 initial`, base(f).type, r[k])))
}

// ── 運算式的一個節點。沒有值、固定的值也算節點；子節點只看是不是物件，自己的內容輪到它時再看 ──
const CMP = ['eq', 'neq', 'lt', 'lte', 'gt', 'gte'], EACH = { exists: ['where', 'holds'], forall: ['where', 'holds'], count: ['where'], sum: ['where', 'of'] }
const args = { all: [0, Infinity], any: [0, Infinity], not: [1, 1], isPresent: [1, 1], add: [2, Infinity], sub: [2, Infinity], ...Object.fromEntries(CMP.map(k => [k, [2, 2]])) }
const isText = v => typeof v === 'string'
export function oddNode(x) {
  if (!isMap(x)) return `看不懂的運算式：${JSON.stringify(x)}`
  const show = () => { const s = JSON.stringify(x); return s.length > 80 ? `${s.slice(0, 80)}…` : s }
  if (x.op !== undefined) {
    if (has(args, x.op)) {
      const n = Array.isArray(x.args) ? x.args.length : -1, [lo, hi] = args[x.op]
      return extra(`運算 ${x.op}`, x, ['op', 'args']) ?? (n >= lo && n <= hi && x.args.every(isMap) ? null : `看不懂的運算式：${show()}`)
        ?? (['eq', 'neq'].includes(x.op) && x.args.some(y => y.record) ? `沒有做的運算：拿一整筆 record 來比` : null)
    }
    if (x.op === 'if') return extra('運算 if', x, ['op', 'condition', 'then', 'else']) ?? (['condition', 'then', 'else'].every(k => isMap(x[k])) ? null : `看不懂的運算式：${show()}`)
    if (has(EACH, x.op)) {
      const ks = EACH[x.op], used = ks.filter(k => x[k] !== undefined)
      return extra(`運算 ${x.op}`, x, ['op', 'list', 'as', ...ks]) ?? (isText(x.list) && used.every(k => isMap(x[k])) && (isText(x.as) || !used.length) && (x.op !== 'sum' || x.of) && (x.op !== 'forall' || x.holds) ? null : `看不懂的運算式：${show()}`)
    }
    return `沒有做的運算：${x.op}`
  }
  if (x.literal !== undefined) return extra('固定的值', x, ['literal']) ?? extra('固定的值', x.literal, ['type', 'value', 'absent', ...(x.literal.type === 'integer' ? ['unit', 'scale'] : [])])
    ?? (x.literal.scale ? null : ['boolean', 'integer', 'enum', 'text', 'duration', 'instant'].includes(x.literal.type) ? oddValue('固定的值', x.literal.type, x.literal.value) : `沒有做的型別：固定的值是 ${x.literal.type}`)
  if (x.absent !== undefined) return extra('沒有值', x, ['absent'])
  for (const k of ['noun', 'formula', 'predicate']) if (x[k] !== undefined) return extra(`運算式 ${k}`, x, [k]) ?? (isText(x[k]) ? null : `看不懂的運算式：${show()}`)
  if (x.field !== undefined) return extra('運算式 field', x, ['field', 'of']) ?? (isText(x.field) && isText(x.of) ? null : `看不懂的運算式：${show()}`)
  if (x.record !== undefined) return extra('運算式 record', x, ['record']) ?? (isMap(x.record) && Object.values(x.record).every(isMap) ? null : `看不懂的運算式：${show()}`)
  if (x.state !== undefined) return extra('運算式 state', x, ['state', 'in']) ?? extra('運算式 state', x.state, ['lifecycleId', 'member']) ?? (Array.isArray(x.in) && x.in.every(isText) ? null : `看不懂的運算式：${show()}`)
  if (x.happens !== undefined) return extra('運算式 happens', x, ['happens']) ?? extra('運算式 happens', x.happens, ['operationId', 'outcome', 'with']) ?? (x.happens.with === undefined || (isMap(x.happens.with) && Object.values(x.happens.with).every(isMap)) ? null : `看不懂的運算式：${show()}`)
  return `看不懂的運算式：${show()}`
}
// 一個運算式和它裡面的每一層；不跟著公式、Predicate 的名稱走
export function oddDeep(x) {
  const r = oddNode(x)
  if (r) return r
  return first([...x.args ?? [], ...['where', 'holds', 'of', 'condition', 'then', 'else'].filter(k => isMap(x[k])).map(k => x[k]), ...Object.values(x.record ?? {}), ...Object.values(x.happens?.with ?? {})], oddDeep)
}
// effect 存進去的：運算式，或改清單
export function oddSet(where, v) {
  if (!isMap(v)) return `看不懂的寫法：${where}`
  if (v.edit === undefined) return null
  const e = v.edit
  return extra(where, v, ['edit']) ?? extra(`${where} 的 edit`, e, ['remove', 'change', 'add'])
    ?? (e.remove === undefined ? null : extra(`${where} 的 remove`, e.remove, ['as', 'where']))
    ?? (e.change === undefined ? null : extra(`${where} 的 change`, e.change, ['as', 'where', 'set']) ?? (isMap(e.change.set) ? null : `看不懂的寫法：${where} 的 change`))
    ?? (e.add === undefined || Array.isArray(e.add) ? null : `看不懂的寫法：${where} 的 add`)
}

// ── 決策表 ──
const oddCell = (where, c, inner = false) => typeof c === 'boolean' || typeof c === 'string' ? (typeof c === 'string' && big(c) ? `整數太大：${where} ${c}` : null)
  : Array.isArray(c) && !inner ? first(c, y => oddCell(where, y, true))
    : isMap(c) ? extra(where, c, ['gt', 'gte', 'lt', 'lte']) ?? (Object.values(c).every(isText) ? first(Object.values(c), v => oddCell(where, v, true)) : `看不懂的格子：${where}`) : `看不懂的格子：${where}`
export function oddTable(t) {
  const name = `決策表 ${t?.key ?? ''}`
  return extra(name, t, [...NOTE, 'inputs', 'hitPolicy', 'outputs', 'rules'])
    ?? (t.hitPolicy === undefined || t.hitPolicy === 'unique' ? null : `沒有做的設定：${name} 的 hitPolicy 是 ${t.hitPolicy}`)
    ?? ((t.inputs ?? []).every(isText) ? null : `沒有做的設定：${name} 的 inputs 有名詞、公式、Predicate 以外的`)
    ?? (t.outputs === undefined || (t.outputs.length === 1 && t.outputs[0].key === 'result') ? null : `沒有做的設定：${name} 的 outputs`)
    ?? first(t.outputs ?? [], q => extra(`${name} 的 outputs`, q, [...NOTE, 'type']) ?? extra(`${name} 的 outputs`, q.type, ['outcome']))
    ?? (Array.isArray(t.rules) ? null : `看不懂的寫法：${name} 的 rules`)
    ?? first(t.rules, r => extra(`${name} 的一列`, r, [...NOTE, 'when', 'then']) ?? extra(`${name} 的 then`, r.then, ['result'])
      ?? first(Object.entries(r.when ?? {}), ([k, c]) => (t.inputs ?? []).includes(k) ? oddCell(`${name} 的 ${k}`, c) : `看不懂的寫法：${name} 的 when 有 inputs 沒有列的 ${k}`))
}

// ── Lifecycle ──
function oddLc(where, l, root = true) {
  if (!isMap(l)) return `看不懂的寫法：${where}`
  const both = [...NOTE, 'kind', 'emits', ...(root ? ['per'] : [])]
  if (l.members === undefined && l.kind !== 'composition') return extra(where, l, [...both, 'initial', 'states']) ?? (l.kind === undefined || l.kind === 'fsm' ? null : `沒有做的設定：${where} 的 kind 是 ${l.kind}`)
    ?? first(Object.entries(l.states ?? {}), ([s, q]) => extra(`${where} 的 ${s}`, q, [...NOTE, 'on', 'type']) ?? (q.type === undefined || q.type === 'final' ? null : `沒有做的設定：${where} 的 ${s} 的 type 是 ${q.type}`)
      ?? (Object.values(q.on ?? {}).every(isText) ? null : `沒有做的設定：${where} 的 ${s} 的 on`))
    ?? first(Object.values(l.emits ?? {}), e => extra(`${where} 的 emits`, e, ['source', 'event', 'target']))
  const to = (what, d) => extra(`${where} 的 ${what}`, d, ['member', 'event', 'optional'])
  return extra(where, l, [...both, 'defs', 'members', 'events', 'routes', 'finalMembers'])
    ?? first(Object.entries(l.defs ?? {}), ([k, d]) => oddLc(`${where}.${k}`, d, false))
    ?? (isMap(l.members) && Object.values(l.members).every(isText) ? null : `沒有做的設定：${where} 的 members`)
    ?? first(Object.values(l.events ?? {}), ds => Array.isArray(ds) ? first(ds, d => to('events', d)) : `看不懂的寫法：${where} 的 events`)
    ?? first(l.routes ?? [], r => extra(`${where} 的 routes`, r, ['from', 'to']) ?? extra(`${where} 的 routes`, r.from, ['member', 'signal']) ?? first(r.to, d => to('routes', d)))
    ?? first(Object.values(l.emits ?? {}), e => extra(`${where} 的 emits`, e, ['member', 'signal', 'final']))
}

// ── 小數：只做比較、存進去、參數、挑的（不是 fresh）、起始值和清單的欄位 ──
// 加減、加總、當編號、fresh 挑、決策表的輸入、帶單位的都不做：規格裡有小數又用到這些，就不換，和主張有關的小數照「沒有做的型別」沒有查完
const DECIMAL = /^-?\d+(\.\d+)?$/
const isMoreThan = (v, s) => Number(Number(v).toFixed(s)) !== Number(v)
function types(batch, f) { for (const { kind, data } of batch) if (kind === 'noun' && isMap(data.type)) { f(data.type, data.key, data); if (isMap(data.type.fields)) for (const [k, t] of Object.entries(data.type.fields)) if (isMap(t)) f(t, `${data.key}.${k}`, data) } }
const everyNode = (x, f) => { if (Array.isArray(x)) x.forEach(y => everyNode(y, f)); else if (isMap(x)) { f(x); Object.values(x).forEach(y => everyNode(y, f)) } }
function oddDecimal(batch) {
  let why = null, any = false
  const dec = new Set(), no = s => { why ??= s }
  types(batch, (t, at) => {
    if (t.type !== 'decimal') return
    any = true; dec.add(at)
    const x = extra(`${at} 的型別 decimal`, t, ['type', 'optional', 'scale', 'min', 'max'])
    if (x) return no(x)
    if (!Number.isInteger(t.scale) || t.scale < 0 || t.scale > 6) return no(`看不懂的小數：${at} 的 scale`)
    for (const k of ['min', 'max']) if (t[k] !== undefined && t[k] !== null && (!DECIMAL.test(String(t[k])) || isMoreThan(t[k], t.scale))) no(`看不懂的小數：${at} 的 ${k} ${t[k]}`)
  })
  everyNode(batch.map(b => b.data), x => { if (!isMap(x.literal)) return
    if (x.literal.type !== 'decimal') return
    any = true
    const y = extra('固定的值', x.literal, ['type', 'value', 'absent']); if (y) no(y); else if (x.literal.value != null && !DECIMAL.test(String(x.literal.value))) no(`看不懂的小數：${x.literal.value}`) })
  if (!any || why) return why
  const nouns = new Map(batch.filter(b => b.kind === 'noun').map(b => [b.data.key, b.data]))
  for (const n of nouns.values()) { // 起始值要在格點上，不合就當成看不懂
    const t = n.type, bad = (v, q) => q?.type === 'decimal' && v !== null && v !== undefined && (!DECIMAL.test(String(v)) || isMoreThan(v, q.scale))
    if (isMap(t) && t.type !== 'list' ? bad(n.initial, t) : Array.isArray(n.initial) && n.initial.some(r => isMap(r) && Object.entries(t.fields ?? {}).some(([f, q]) => bad(r[f], q)))) no(`看不懂的小數：${n.key} 的 initial`)
    if (t?.type === 'list' && t.fields?.[t.identity]?.type === 'decimal') no(`沒有做的型別：${n.key} 的識別欄位是 decimal`)
  }
  everyNode(batch.map(b => b.data), x => { if (['add', 'sub', 'sum'].includes(x.op)) no(`沒有做的運算：規格裡有小數，又用 ${x.op}`); if (x.fresh && dec.has(x.noun)) no(`沒有做的運算：用 fresh 挑小數 ${x.noun}`)
    if (Array.isArray(x.inputs)) for (const i of x.inputs) if (dec.has(i) || !nouns.has(i)) no(`沒有做的設定：規格裡有小數，決策表的輸入是 ${isText(i) ? i : '別的寫法'}`) })
  for (const b of batch) if (b.kind === 'lifecycle' && dec.has(b.data.per?.nounId ?? b.data.per?.noun)) no(`沒有做的型別：${b.data.key} 用小數指出主體`)
  return why
}
// 換成帶 scale 的 integer，值換成 JavaScript 的數。scale 是 0 的就是整數
function noDecimal(batch) {
  const decimals = !oddDecimal(batch)
  let any = false
  const own = o => { const { scale, ...r } = o; any = true; return { ...r, '自己寫的 scale': scale } } // 整數沒有 scale：換個名字，後面才認得出是看不懂的欄位
  const t1 = t => { if (t?.type === 'integer' && t.scale !== undefined) return own(t); if (t?.type !== 'decimal' || !decimals) return t; any = true; const { scale, ...r } = t; return { ...r, type: 'integer', ...(scale ? { scale } : {}), ...(t.min != null ? { min: Number(t.min) } : {}), ...(t.max != null ? { max: Number(t.max) } : {}) } }
  const v1 = (v, t) => decimals && t?.type === 'decimal' && v !== null && v !== undefined ? Number(v) : v
  const expr = x => { if (Array.isArray(x)) return x.map(expr); if (!isMap(x)) return x; if (x.literal?.type === 'integer' && x.literal.scale !== undefined) return { literal: own(x.literal) }; if (decimals && x.literal?.type === 'decimal') { any = true; return { literal: { ...x.literal, type: 'integer', value: v1(x.literal.value, x.literal), scale: 6 } } } return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, expr(v)])) }
  const out = batch.map(b => {
    if (b.kind === 'rule') return { ...b, data: expr(b.data) }
    const t = b.data.type
    if (b.kind !== 'noun' || !isMap(t)) return b
    if (t.type !== 'list') return { ...b, data: { ...b.data, type: t1(t), ...(has(b.data, 'initial') ? { initial: v1(b.data.initial, t) } : {}) } }
    return { ...b, data: { ...b.data, type: { ...t, fields: Object.fromEntries(Object.entries(t.fields ?? {}).map(([k, f]) => [k, t1(f)])) }, ...(Array.isArray(b.data.initial) ? { initial: b.data.initial.map(r => isMap(r) ? Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v1(v, t.fields?.[k])])) : r) } : {}) } }
  })
  return any ? out : batch
}

// ── 整份規格的骨架：操作、結果、錨點、Lifecycle ──
// 這幾種決定誰和主張有關，所以不看有沒有關係，一個不認得的欄位就整份沒有查完（17 章 §7：看不出來就當成有關）。
// 型別、運算式、決策表、主張只看和主張有關的，見 Shape.unable。
const per = (where, d) => d.per === undefined || d.per === 'system' ? null : extra(`${where} 的 per`, d.per, ['lifecycleId', 'noun', 'nounId'])
const subject = e => isText(e) ? null : extra('mustRun 的 each', e, ['lifecycleId'])
function oddOutcome(op, o) {
  const w = `${op}.${o?.key}`
  return extra(w, o, [...NOTE, 'kind', 'source', 'changes', 'events', 'creates', 'whenExists', 'choices'])
    ?? (['success', 'failure'].includes(o.kind) ? null : `沒有做的設定：${w} 的 kind 是 ${o.kind}`)
    ?? (o.source === undefined || o.source === 'environment' ? null : `沒有做的設定：${w} 的 source 是 ${JSON.stringify(o.source)}`)
    ?? ((o.changes ?? []).every(isText) ? null : `看不懂的寫法：${w} 的 changes`)
    ?? (o.creates === undefined || isText(o.creates) ? null : `看不懂的寫法：${w} 的 creates`)
    ?? first(o.events ?? [], e => extra(`${w} 的 events`, e, ['lifecycleId', 'event', 'whenUnavailable']))
    ?? first(o.choices ?? [], c => extra(`${w} 的 choices`, c, ['noun', 'fresh']))
}
const ANCHOR = { condition: ['outcome', 'predicate'], permission: ['outcome', 'predicate'], effect: ['outcome'], choice: ['outcome', 'predicate'], mustRun: ['within', 'outcome', 'each'] }
function oddAnchor(a, r) {
  const w = `錨點 ${a?.kind ?? ''} ${a?.operationId ?? a?.lifecycleId ?? ''}`
  if (!isMap(a) || !has(ANCHOR, a.kind)) return `沒有做的錨點：${a?.kind}`
  if (a.lifecycleId !== undefined) return a.kind !== 'condition' ? `沒有做的錨點：環境事件的 ${a.kind}`
    : extra(w, a, [...NOTE, 'kind', 'lifecycleId', 'event', 'predicate']) ?? (r.decisionTable && a.predicate === undefined ? '沒有做的設定：環境事件的條件用決策表' : null)
  return extra(w, a, [...NOTE, 'kind', 'operationId', ...ANCHOR[a.kind]])
    ?? (a.within === undefined || a.within === null || isDuration(a.within) ? null : `看不懂的期間：${w} 的 within ${JSON.stringify(a.within)}`)
    ?? first(a.each ?? [], subject)
    ?? (a.kind === 'condition' && a.outcome === undefined && (a.predicate !== undefined || !r.decisionTable) ? `看不懂的寫法：${w} 沒有 outcome` : null)
}
export function oddSpec(batch) {
  return first(batch, ({ kind, data: d }) => {
    if (kind === 'noun') return per(d.key, d)
    if (kind === 'operation') return extra(d.key, d, [...NOTE, 'params', 'outcomes']) ?? ((d.params ?? []).every(isText) ? null : `看不懂的寫法：${d.key} 的 params`) ?? first(d.outcomes, o => oddOutcome(d.key, o))
    if (kind === 'lifecycle') return oddLc(d.key, d) ?? per(d.key, d)
    if (kind !== 'rule') return `沒有做的資源：${kind}`
    const x = d.expression ?? {}
    return extra('Rule', d, [...NOTE, 'anchors', 'expression', 'decisionTable']) ?? extra('Rule 的 expression', x, ['predicates', 'formulas', 'effects', 'claims'])
      ?? first(d.anchors ?? [], a => oddAnchor(a, d))
      ?? first(Object.entries(x.predicates ?? {}), ([k, p]) => extra(k, p, [...NOTE, 'predicate']))
      ?? first(Object.entries(x.formulas ?? {}), ([k, p]) => extra(k, p, [...NOTE, 'expression']))
      ?? first(x.effects ?? [], e => extra('effect', e, [...NOTE, 'outcome', 'set']) ?? first(Object.entries(e.set ?? {}), ([k, v]) => oddSet(`${k} 的 effect`, v)))
  })
}

// ── 主張 ──
const CLAIM = { invariant: ['assert'], reachability: ['assert'], recoverability: ['when', 'assert'], eventually: ['when', 'assert'], absence: ['after', 'until', 'never'] }
export function oddClaim(c) {
  if (!has(CLAIM, c.kind)) return `沒有做的主張：${c.kind}`
  return extra(`主張 ${c.kind}`, c, [...NOTE, 'kind', 'for', 'assume', ...CLAIM[c.kind]]) ?? ((c.for ?? []).every(isText) ? null : '看不懂的寫法：主張的 for')
}

// ── 把看不懂的運算式、決策表換成記號 ──
// 換成 { op: 'odd', args: [讀到的名詞、狀態…], why }：值是不知道，讀到什麼還看得出來，相關的地方碰到它就沒有查完（Shape.unable）。
// 和主張無關的地方可以留著它，後面的程式不用認得別的寫法。沒有看不懂的就回原來那一份。
export const isOdd = x => x?.op === 'odd'
function leaves(x, out = []) {
  if (Array.isArray(x)) x.forEach(y => leaves(y, out))
  else if (isMap(x) && !x.literal) {
    const k = ['noun', 'formula', 'predicate', 'state', 'happens'].find(k => x[k] !== undefined)
    if (k !== undefined && !oddNode({ [k]: x[k], ...(k === 'state' ? { in: x.in } : {}) })) out.push(k === 'state' ? { state: x.state, in: x.in } : { [k]: k === 'happens' ? { ...x.happens, with: undefined } : x[k] })
    if (isText(x.list) && x.op !== undefined) out.push({ noun: x.list })
    Object.values(x).forEach(y => leaves(y, out))
  }
  return out
}
// ── 寫死的集合 ──
// contains、in 的集合每個值都寫死時，換成一個一個比（any 加 eq），後面只看得到比較。別的集合（存下來的、清單的集合欄位、聯集、交集）不做，是看不懂的運算。
// 沒有值拿來比是求不出值（11 章 D498 (1)）：any 照順序短路，第一個 eq 就求不出，和一個一個比相同；空的集合沒有東西可以比，先拿自己比一次，再當成不在裡面。
// in 不收文字（11 章 D467 (1)、D484）：那是型別錯誤的規格，不算答案
// 換好的節點帶著集合的值是哪一種（SET_OF），和比的那一邊不合時是型別錯誤的規格，也是沒有做（Shape.unable）
export const SET_OF = Symbol('集合的值是哪一種'), kindOf = t => [t.scale ? 'decimal' : t.type, t.unit].filter(Boolean).join(' ')
const SET = { contains: ['enum', 'text', 'integer'], in: ['enum', 'integer'] }
function fromSet(x) {
  const no = s => `沒有做的運算：${x.op} ${s}`, two = Array.isArray(x.args) && x.args.length === 2
  if (!two || extra('集合', x, ['op', 'args'])) return no('的寫法看不懂')
  const [v, s] = x.op === 'in' ? x.args : [x.args[1], x.args[0]]
  let vs
  if (x.op === 'in') {
    if (!Array.isArray(s) || !s.length || !s.every(y => isMap(y?.literal))) return no('的選項不是寫死的值')
    vs = s.map(y => y.literal)
  } else {
    if (s?.literal?.type !== 'set' || extra('集合', s, ['literal']) || extra('集合', s.literal, ['type', 'of', 'values']) || !Array.isArray(s.literal.values)) return no('的集合不是寫死的')
    vs = s.literal.values.map(value => ({ type: s.literal.of ?? 'enum', value }))
  }
  if (!isMap(v)) return no('的寫法看不懂')
  if (vs.some(l => !SET[x.op].includes(l.type) || l.type !== vs[0].type || l.scale !== undefined || l.value == null)) return no(`的值不是${x.op === 'in' ? '' : '文字、'}整數、enum`)
  const of = vs.length ? [...new Set(vs.map(kindOf))] : [s.literal.of ?? 'enum']
  return vs.length ? { [SET_OF]: of, op: 'any', args: vs.map(literal => ({ op: 'eq', args: [v, { literal }] })) } : { [SET_OF]: of, op: 'all', args: [{ op: 'eq', args: [v, v] }, { literal: { type: 'boolean', value: false } }] }
}
function cleanExpr(x) {
  const flat = isMap(x) && has(SET, x.op) ? fromSet(x) : null
  if (isMap(flat)) return cleanExpr(flat)
  const why = flat ?? oddNode(x)
  if (why) return { op: 'odd', args: leaves(x), why }
  const out = { ...x }
  let changed = false
  const put = (k, v, old) => { if (v !== old) { out[k] = v; changed = true } }
  if (x.args) { const a = x.args.map(cleanExpr); if (a.some((y, i) => y !== x.args[i])) put('args', a) }
  for (const k of ['where', 'holds', 'of', 'condition', 'then', 'else']) if (isMap(x[k])) put(k, cleanExpr(x[k]), x[k])
  if (x.record) put('record', cleanMap(x.record), x.record)
  if (x.happens?.with) { const w = cleanMap(x.happens.with); if (w !== x.happens.with) put('happens', { ...x.happens, with: w }) }
  return changed ? out : x
}
function cleanMap(o, f = cleanExpr) {
  let changed = false
  const out = Object.fromEntries(Object.entries(o).map(([k, v]) => { const w = v === undefined ? v : f(v); if (w !== v) changed = true; return [k, w] }))
  return changed ? out : o
}
const at = (k, f = cleanExpr) => o => { if (!isMap(o) || o[k] === undefined) return o; const w = f(o[k]); return w === o[k] ? o : { ...o, [k]: w } }
const cleanList = f => xs => { const w = xs.map(f); return w.some((y, i) => y !== xs[i]) ? w : xs }
const cleanSet = v => v.edit === undefined ? cleanExpr(v) : at('edit', e => [at('remove', at('where')), at('change', at('where')), at('change', at('set', s => cleanMap(s))), at('add', cleanList(cleanExpr))].reduce((o, f) => f(o), e))(v)
const cleanClaim = c => ['assume', 'when', 'assert', 'after', 'until', 'never'].reduce((o, k) => at(k)(o), c)
const cache = new WeakMap()
export function readable(batch) {
  if (cache.has(batch)) return cache.get(batch)
  let n = 0
  const out = cleanList(b => {
    if (b.kind !== 'rule') return b
    let d = at('expression', x => [at('predicates', o => cleanMap(o, at('predicate'))), at('formulas', o => cleanMap(o, at('expression'))), at('effects', cleanList(at('set', o => cleanMap(o, cleanSet)))), at('claims', o => cleanMap(o, cleanClaim))].reduce((o, f) => f(o), x))(b.data)
    const why = d.decisionTable && oddTable(d.decisionTable)
    if (why) { // 每一列都可能選到；讀到的東西和原因放在一個看不懂的 Predicate 裡
      const k = `\u0000odd${n++}`, t = d.decisionTable
      d = { ...d, expression: { ...d.expression, predicates: { ...d.expression?.predicates, [k]: { predicate: { op: 'odd', args: leaves(t), why } } } }, decisionTable: { key: t.key, inputs: [k], rules: (Array.isArray(t.rules) ? t.rules : []).filter(r => isText(r?.then?.result)).map(r => ({ when: {}, then: { result: r.then.result } })) } }
    }
    return d === b.data ? b : { ...b, data: d }
  })(noDecimal(batch))
  cache.set(batch, out); cache.set(out, out)
  return out
}
