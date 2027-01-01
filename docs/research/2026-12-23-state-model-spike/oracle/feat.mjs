// 數規格用到哪些寫法（RFC 17 §7 的清單用）。每一種寫法數三個數：規格裡有、和主張有關、有關而且結論是成立或不成立。
// 給了 ask（再問一次的方法）時多一個數：把那種寫法拿掉（drop.mjs），結論從成立變不成立或反過來。有結論不代表真的比到那種寫法，這個數才是。
// 有沒有關照驗算的 §6（Shape.cone）；相關的操作的參數、挑的值和 for 也算有關。
// node feat.mjs --blocked <檔案>：verdict 可以不寫；數每一條主張被哪幾種不在 17 章 §7 清單上的寫法擋住（BLOCK 說明怎麼算）。
// 當成模組：const t = new Tally(); t.add(batch, '<主張的 key>', 結論); t.print()
// 當成程式：node feat.mjs <檔案>，一行一份 JSON：{ "batch": [...], "claim": "<主張的 key>", "verdict": "holds" }
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { internals } from './oracle.mjs'
import { drops } from './drop.mjs'

const PARTS = ['assume', 'when', 'assert', 'after', 'until', 'never'], CMP = ['eq', 'neq', 'lt', 'lte', 'gt', 'gte']
const has = (o, k) => o !== undefined && o !== null && Object.hasOwn(o, k)

export function features(batch, claimKey) {
  const all = new Set(), rel = new Set(), put = (name, r) => { all.add(name); if (r) rel.add(name) }
  const of = kind => batch.filter(x => x.kind === kind).map(x => x.data)
  const nouns = new Map(of('noun').map(n => [n.key, n])), ops = of('operation'), lcs = of('lifecycle'), rules = of('rule')
  const merge = name => Object.assign({}, ...rules.map(r => r.expression?.[name] ?? {}))
  const inside = (o, k) => Object.fromEntries(Object.entries(o).map(([n, v]) => [n, v[k]])) // 存的是 { predicate: 運算式 }、{ expression: 運算式 }
  const preds = inside(merge('predicates'), 'predicate'), forms = inside(merge('formulas'), 'expression'), claim = merge('claims')[claimKey]
  if (!claim) throw new Error(`沒有這條主張：${claimKey}`)
  const cone = new internals.Shape(batch).cone(claim)
  const opOK = k => cone.ops.has(k), lcOK = k => cone.lcs.has(k), nounOK = new Set(cone.nouns)
  for (const q of ops) if (opOK(q.key)) for (const n of [...q.params ?? [], ...q.outcomes.flatMap(u => (u.choices ?? []).map(c => c.noun))]) nounOK.add(n)
  for (const f of claim.for ?? []) nounOK.add(f)

  // ── 型別 ──
  const open = t => { let d = 0; while (t?.noun !== undefined && d++ < 20) t = nouns.get(t.noun)?.type; return t }
  const base = t => { let d = 0; t = open(t); while (t?.type === 'ref' && d++ < 20) { const l = open(nouns.get(t.list)?.type); t = open(l?.fields?.[l.identity]) } return t?.type }
  const full = t => { t = open(t); return t?.type === 'integer' ? `integer${t.min != null ? ' min' : ''}${t.max != null ? ' max' : ''}` : t?.type }
  // 一個運算式的值是哪一種型別；看不出來是 undefined
  const typeOf = (x, al, d = 0) => {
    if (d > 50 || x === null || typeof x !== 'object' || x.absent) return undefined
    if (x.literal) return x.literal.type
    if (x.field !== undefined) return base(open(nouns.get(al[x.of])?.type)?.fields?.[x.field])
    if (x.formula !== undefined) return typeOf(forms[x.formula], {}, d + 1)
    if (x.predicate !== undefined || x.state || x.happens) return 'boolean'
    if (x.noun !== undefined) return base(nouns.get(x.noun)?.type)
    if (x.op === 'if') return typeOf(x.then, al, d + 1) ?? typeOf(x.else, al, d + 1)
    if (x.op === 'count' || x.op === 'sum') return 'integer'
    if (x.op === 'add' || x.op === 'sub') { const ts = x.args.map(y => typeOf(y, al, d + 1)); return ts.includes('instant') ? (x.op === 'sub' && ts[1] === 'instant' ? 'duration' : 'instant') : ts.find(Boolean) }
    return x.op ? 'boolean' : undefined
  }

  // ── 運算式 ──
  const seen = new Set()
  const expr = (x, r, where, al = {}, d = 0) => {
    if (d > 60 || x === null || typeof x !== 'object') return
    if (Array.isArray(x)) { for (const y of x) expr(y, r, where, al, d + 1); return }
    if (x.literal) { put(`固定的值 ${x.literal.type}`, r); return }
    if (x.absent) { put('固定的值 沒有值', r); return }
    if (x.state) { put(`讀狀態（${where}）`, r); if (x.state.member !== undefined) put(`讀 member 的狀態（${where}）`, r); return }
    const once = (name, y, note) => { if (note) put(note, r); const k = `${name} ${r} ${where}`; if (!seen.has(k)) { seen.add(k); expr(y, r, where, {}, d + 1) } }
    if (typeof x.predicate === 'string') { once(`p ${x.predicate}`, preds[x.predicate], d > 0 ? '引用另一個 Predicate' : null); return }
    if (x.formula !== undefined) { once(`f ${x.formula}`, forms[x.formula], '公式'); return }
    if (x.noun !== undefined) {
      const by = nouns.get(x.noun)?.definedBy
      if (by && r) nounOK.add(x.noun)
      if (by?.predicate !== undefined) once(`p ${by.predicate}`, preds[by.predicate])
      if (by?.formula !== undefined) once(`f ${by.formula}`, forms[by.formula])
      return
    }
    if (x.happens) {
      put(`happens（${where}）`, r)
      if (x.happens.outcome !== undefined) put('happens outcome', r)
      if (x.happens.with) { put('happens with', r); for (const y of Object.values(x.happens.with)) expr(y, r, where, al, d + 1) }
      return
    }
    if (x.op) {
      put(`運算 ${x.op}`, r)
      if (CMP.includes(x.op)) { const ts = new Set(x.args.map(y => typeOf(y, al))); if (ts.has('integer') && ts.has('decimal')) put('整數和小數比', r) }
      if (CMP.includes(x.op)) put(`${['eq', 'neq'].includes(x.op) ? 'eq、neq' : 'lt、lte、gt、gte'} 比 ${x.args.map(y => typeOf(y, al)).find(Boolean)}`, r)
      if (x.op === 'add' || x.op === 'sub') put(`add、sub 算 ${[...new Set(x.args.map(y => typeOf(y, al)))].sort().join(' 和 ')}`, r)
      for (const k of ['where', 'holds']) if (x.list !== undefined && x[k]) put(`運算 ${x.op} 有 ${k}`, r)
    }
    const inner = x.list !== undefined ? { ...al, [x.as]: x.list } : al
    for (const k of ['args', 'where', 'holds', 'of', 'condition', 'then', 'else', 'record']) if (x[k] !== undefined && typeof x[k] !== 'string') for (const y of k === 'record' ? Object.values(x[k]) : [x[k]]) expr(y, r, where, inner, d + 1)
  }

  // 運算式（沿 Predicate）讀不讀這一份 Lifecycle 的 member
  const reaches = (x, key, d = 0) => x !== null && typeof x === 'object' && d < 60 && ((x.state?.lifecycleId === key && x.state.member !== undefined) || (typeof x.predicate === 'string' && reaches(preds[x.predicate], key, d + 1)) || Object.values(x).some(y => reaches(y, key, d + 1)))

  // ── 主張 ──
  put(`主張 ${claim.kind}`, true)
  for (const k of PARTS) if (claim[k]) { put(`主張 ${k}`, true); if (typeof claim[k].predicate === 'string') put('引用另一個 Predicate', true); /* 整個部分就是引用，也是運算式裡的引用；錨點寫的 predicate 才不算 */ expr(claim[k], true, `主張 ${k}`) }
  if (claim.for) {
    put('主張 for', true)
    if (claim.for.length > 1) put('主張 for 兩個以上', true)
    if (claim.for.some(f => [...lcs, ...nouns.values()].some(z => (z.per?.noun ?? z.per?.nounId) === f))) put('主張 for 指出主體', true)
  }

  // ── Rule ──
  const triggered = new Set(ops.flatMap(q => q.outcomes.flatMap(u => (u.events ?? []).map(e => `${e.lifecycleId} ${e.event}`))))
  const effectOf = new Set()
  for (const R of rules) for (const a of R.anchors ?? []) {
    if (a.lifecycleId !== undefined) {
      const r = lcOK(a.lifecycleId)
      if (triggered.has(`${a.lifecycleId} ${a.event}`)) continue
      if (R.decisionTable) { put('環境事件的條件 決策表的 guards', r); continue }
      put(a.predicate === undefined ? '環境事件的條件 只有文字' : '環境事件的條件 Predicate', r)
      if (a.predicate !== undefined) expr({ predicate: a.predicate }, r, '條件')
      continue
    }
    const r = opOK(a.operationId)
    if (a.kind === 'effect') for (const e of R.expression?.effects ?? []) if (e.outcome === a.outcome) for (const [n, v] of Object.entries(e.set)) {
      const q = r && nounOK.has(n), al = {}
      effectOf.add(`${a.operationId} ${a.outcome} ${n}`)
      if (!v?.edit) { expr(v, q, 'effect'); continue }
      for (const k of ['remove', 'change', 'add']) if (v.edit[k]) put(`改清單 ${k}`, q)
      if (Object.keys(v.edit).length > 1) put('改清單 一次好幾種', q)
      if (v.edit.add?.length > 1) put('改清單 add 一次好幾筆', q)
      for (const y of v.edit.add ?? []) expr(y, q, 'effect', al)
      for (const k of ['remove', 'change']) if (v.edit[k]) { const m = { [v.edit[k].as]: n }; for (const y of [v.edit[k].where, ...Object.values(v.edit[k].set ?? {})]) if (y) expr(y, q, 'effect', m) }
    }
    if (a.kind === 'choice') { put('choices 的限制', r); expr({ predicate: a.predicate }, r, 'choices 的限制') }
    if (a.kind === 'condition' || a.kind === 'permission') {
      if (a.predicate !== undefined) { put(a.kind, r); expr({ predicate: a.predicate }, r, '條件') }
      else if (a.outcome !== undefined) put(`${a.kind} 只有文字`, r)
      else if (R.decisionTable) {
        put('決策表', r)
        if (R.decisionTable.hitPolicy !== undefined && R.decisionTable.hitPolicy !== 'unique') put(`決策表 hitPolicy ${R.decisionTable.hitPolicy}`, r)
        for (const i of R.decisionTable.inputs) {
          put(nouns.has(i) ? `決策表輸入 ${base(nouns.get(i).type)}` : has(preds, i) ? '決策表輸入 Predicate' : '決策表輸入 公式', r)
          if (r && nouns.has(i)) nounOK.add(i)
          expr(nouns.has(i) ? { noun: i } : has(preds, i) ? { predicate: i } : { formula: i }, r, '條件')
        }
        for (const row of R.decisionTable.rules) for (const c of Object.values(row.when ?? {})) put(`決策表格子 ${Array.isArray(c) ? '陣列' : c !== null && typeof c === 'object' ? '區間' : '固定的值'}`, r)
      }
    }
    if (a.kind === 'mustRun') {
      put(`mustRun ${['within', 'outcome'].filter(k => a[k] !== undefined).join(' 加 ') || '什麼都不加'}`, r)
      for (const e of a.each ?? []) put(`mustRun each ${typeof e === 'string' ? '參數' : '主體'}`, r)
    }
  }

  // ── 操作 ──
  for (const q of ops) {
    const r = opOK(q.key)
    if (q.params?.length) put('params', r)
    if (q.outcomes.filter(u => u.kind === 'success').length > 1) put('好幾個成功結果', r)
    for (const u of q.outcomes) {
      if (u.source === 'environment') put('source environment', r)
      if (u.creates !== undefined) put('creates', r)
      if (u.whenExists !== undefined) put('whenExists', r)
      for (const n of u.changes ?? []) if (!effectOf.has(`${q.key} ${u.key} ${n}`)) put('漏寫 effect', r && nounOK.has(n))
      for (const c of u.choices ?? []) put(`choices ${c.fresh ? 'fresh ' : ''}${full(nouns.get(c.noun).type)}`, r)
      const ks = (u.events ?? []).map(e => e.lifecycleId)
      if (ks.length) put('events', r)
      if ((u.events ?? []).some(e => e.whenUnavailable !== undefined)) put('whenUnavailable', r)
      if (new Set(ks).size < ks.length) put('一個結果好幾個事件 同一份', r)
      if (new Set(ks).size > 1) put('一個結果好幾個事件 不同份', r)
    }
  }

  // ── 合成的 Lifecycle：裡面的每一層都看 ──
  const layers = l => l.kind === 'composition' || l.members ? [l, ...Object.values(l.defs ?? {}).flatMap(layers)] : []
  for (const l of lcs) {
    const r = lcOK(l.key), ls = layers(l)
    if (ls.length > 1) put('合成 巢狀', r)
    for (const c of ls) {
      if (Object.values(c.events ?? {}).some(to => to.length > 1)) put('合成 公開事件送到好幾個 member', r)
      for (const w of c.routes ?? []) for (const to of w.to) put(`合成 routes ${to.optional ? '選填' : '必要'}`, r)
      if (c.finalMembers) put('合成 finalMembers', r)
      if (Object.values(c.emits ?? {}).some(e => e.final)) put('合成 做完的 signal', r)
    }
    // 操作觸發這一份的事件，條件又讀它的 member：讀的一定是這個操作送不到的（§8.1）
    if (ls.length) for (const q of ops) if (q.outcomes.some(u => (u.events ?? []).some(e => e.lifecycleId === l.key)) && rules.some(R => (R.anchors ?? []).some(a => a.operationId === q.key && ['condition', 'permission'].includes(a.kind) && reaches(a.predicate === undefined ? R.decisionTable?.inputs?.map(i => has(preds, i) ? { predicate: i } : {}) : { predicate: a.predicate }, l.key)))) put('合成 條件讀操作送不到的 member', r && opOK(q.key))
  }

  // ── 帶樣式的文字、小數當編號 ──
  const styled = k => { let t = open(nouns.get(k)?.type), d = 0; while (t?.type === 'ref' && d++ < 20) { const l = open(nouns.get(t.list)?.type); t = open(l?.fields?.[l.identity]) } return t?.type === 'text' && (t.pattern !== undefined || t.maxLength !== undefined) }
  for (const q of ops) { for (const p of q.params ?? []) if (styled(p)) put('帶樣式的文字 參數', opOK(q.key)); for (const u of q.outcomes) for (const c of u.choices ?? []) if (styled(c.noun)) put(`帶樣式的文字 挑的${c.fresh ? '（fresh）' : ''}`, opOK(q.key)) }
  for (const k of claim.for ?? []) if (styled(k)) put('帶樣式的文字 for', true)
  for (const l of lcs) { const k = l.per?.noun ?? l.per?.nounId; if (k !== undefined && styled(k)) put('帶樣式的文字 指出主體', lcOK(l.key)) }
  for (const [k, n] of nouns) { const t = open(n.type), f = t?.type === 'list' ? open(t.fields?.[t.identity]) : null; if (f?.type === 'text' && (f.pattern !== undefined || f.maxLength !== undefined)) put('帶樣式的文字 識別欄位', nounOK.has(k)) }
  // 清單之間的 ref：to 是每一份清單的欄位指到哪幾份
  const to = new Map([...nouns].filter(([, n]) => open(n.type)?.type === 'list').map(([k, n]) => [k, Object.values(open(n.type).fields).map(open).filter(t => t?.type === 'ref').map(t => t.list)]))
  for (const [k, ls] of to) for (const l of ls) put(l === k ? '清單 指到自己' : to.get(l)?.includes(k) ? '清單 互相指' : '清單 指到另一份', nounOK.has(k) && nounOK.has(l))

  // ── Lifecycle ──
  for (const l of lcs) {
    const r = lcOK(l.key)
    put(`Lifecycle per ${l.per === undefined ? '沒寫' : l.per === 'system' ? 'system' : (l.per.noun ?? l.per.nounId) !== undefined ? '名詞' : '另一份'}`, r)
    if (l.members || l.kind === 'composition') put('合成的 Lifecycle', r)
    if (Object.values(l.states ?? {}).some(s => Object.keys(s.on ?? {}).some(e => !triggered.has(`${l.key} ${e}`)))) put('環境事件', r)
  }
  if (lcs.length > 1) put('好幾份 Lifecycle', lcs.filter(l => lcOK(l.key)).length > 1)

  // ── 名詞 ──
  for (const [k, n] of nouns) {
    const r = nounOK.has(k), t = open(n.type)
    if (n.type?.noun !== undefined) put('型別 沿用別的名詞', r)
    put(`型別 ${full(t)}`, r)
    if (t?.optional || n.type?.optional) put(`可以沒有值 ${t?.type}`, r)
    for (const s of ['pattern', 'maxLength', 'unit']) if (t?.[s] !== undefined) put(`型別的 ${s}`, r)
    if (has(n, 'initial')) put(`initial ${n.initial === null ? '沒有值' : t?.type}`, r)
    if (n.outside) put(`outside ${n.outside}${n.outside === 'increasing' ? '' : ` ${t?.type}`}`, r)
    if (n.definedBy) put(`definedBy ${Object.keys(n.definedBy)[0]}`, r)
    if (n.per !== undefined) put(`名詞 per ${n.per === 'system' ? 'system' : (n.per.noun ?? n.per.nounId) !== undefined ? '名詞' : 'Lifecycle'}`, r)
    if (t?.type !== 'list') continue
    put(t.identity !== undefined ? '清單 有識別欄位' : '清單 沒有識別欄位', r)
    if (t.ordered) put('清單 ordered', r)
    if (t.maxItems != null) put('清單 maxItems', r)
    for (const f of Object.values(t.fields)) {
      const ft = open(f)
      put(`欄位 ${ft?.type}`, r)
      if (f.optional || ft?.optional) put('欄位 可以沒有值', r)
      for (const s of ['pattern', 'maxLength', 'unit']) if (ft?.[s] !== undefined) put(`欄位的 ${s}`, r)
    }
  }
  return { all, rel }
}

// 17 章 §7 的表（對照過的寫法），用上面 put 的名字寫。沒有列到的一律是沒有對照過：新的寫法忘記加，只會多算成擋住
const T7 = [...['boolean', 'integer', 'integer min', 'integer max', 'integer min max', 'enum', 'text', 'instant', 'duration', 'list'].map(t => `型別 ${t}`),
  ...['boolean', 'enum', 'integer', 'text', 'instant'].map(t => `可以沒有值 ${t}`), 'definedBy predicate',
  ...['boolean', 'integer', 'enum', 'text', 'duration', 'list', '沒有值'].map(t => `initial ${t}`),
  'outside increasing', 'outside fixed boolean', 'outside fixed enum', 'outside fixed integer', 'outside free boolean', 'outside free enum',
  '清單 有識別欄位', '清單 ordered', '清單 maxItems', '欄位 integer', '欄位 enum', '欄位 text', '欄位 instant', '欄位 ref', '欄位 可以沒有值',
  ...['all', 'any', 'not', 'if', 'isPresent', 'eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'add', 'sub', 'exists', 'forall', 'count'].map(t => `運算 ${t}`), ...['exists', 'forall', 'count'].flatMap(t => [`運算 ${t} 有 where`, `運算 ${t} 有 holds`]),
  'eq、neq 比 enum', 'eq、neq 比 integer', 'eq、neq 比 text', 'lt、lte、gt、gte 比 integer', 'lt、lte、gt、gte 比 instant', 'add、sub 算 integer', 'add、sub 算 duration 和 instant',
  ...['boolean', 'integer', 'enum', 'text', 'duration', '沒有值'].map(t => `固定的值 ${t}`), '改清單 remove', '改清單 change', '改清單 add',
  ...['沒寫', '名詞', 'system', '另一份'].map(t => `Lifecycle per ${t}`), '好幾份 Lifecycle', '環境事件', '環境事件的條件 只有文字', '名詞 per system', '名詞 per 名詞', '名詞 per Lifecycle',
  'params', 'events', '一個結果好幾個事件 同一份', '一個結果好幾個事件 不同份', 'whenUnavailable', 'creates', 'whenExists', 'source environment', '好幾個成功結果', '漏寫 effect',
  'condition', 'permission', 'condition 只有文字', 'permission 只有文字', '讀狀態（條件）', '決策表', '決策表輸入 integer', '決策表輸入 enum', '決策表輸入 Predicate', '決策表格子 固定的值', '決策表格子 區間', '決策表格子 陣列',
  ...['integer', 'integer min', 'integer max', 'integer min max', 'enum', 'text'].flatMap(t => [`choices ${t}`, `choices fresh ${t}`]), 'choices fresh boolean', 'choices 的限制',
  ...['invariant', 'reachability', 'absence', 'eventually', 'recoverability', ...PARTS, 'for', 'for 兩個以上', 'for 指出主體'].map(t => `主張 ${t}`), ...['when', 'assert', 'after', 'never'].map(t => `讀狀態（主張 ${t}）`), ...['when', 'assert', 'after', 'never', 'until'].map(t => `happens（主張 ${t}）`), 'happens outcome', 'happens with',
  ...['什麼都不加', 'within', 'outcome', 'within 加 outcome'].map(t => `mustRun ${t}`), 'mustRun each 參數', 'mustRun each 主體']
// 驗算這邊補好、還沒和引擎比過的（第 1–5 項）
const NEW = ['eq、neq 比 boolean', '引用另一個 Predicate', '欄位 boolean', '清單 沒有識別欄位', '讀狀態（主張 until）', '讀 member 的狀態（主張 until）', '合成的 Lifecycle', ...['條件', '主張 when', '主張 assert', '主張 after', '主張 never'].map(t => `讀 member 的狀態（${t}）`), ...['pattern', 'maxLength', 'unit'].flatMap(t => [`型別的 ${t}`, `欄位的 ${t}`]),
  ...['巢狀', '公開事件送到好幾個 member', 'routes 選填', 'routes 必要', 'finalMembers', '做完的 signal', '條件讀操作送不到的 member'].map(t => `合成 ${t}`), ...['參數', '挑的', '挑的（fresh）', 'for', '指出主體', '識別欄位'].map(t => `帶樣式的文字 ${t}`), ...['指到另一份', '指到自己', '互相指'].map(t => `清單 ${t}`),
  ...['型別', '可以沒有值', 'initial', 'choices', 'outside fixed', '固定的值', '欄位', 'eq、neq 比', 'lt、lte、gt、gte 比'].map(t => `${t} decimal`), '整數和小數比', '運算 contains', '運算 in', '固定的值 set']
const BLOCK = { '照 §7 的表': new Set(T7), '加上第 1–5 項': new Set([...T7, ...NEW]) }
// 每一條主張被哪幾種寫法擋住；only：只被這一種擋住
export function blocked(rows) {
  for (const [name, ok] of Object.entries(BLOCK)) {
    const per = rows.map(r => { try { return [r, [...features(r.batch, r.claim).rel].filter(f => !ok.has(f)).sort()] } catch (e) { return [r, [`數不出來：${e.message}`]] } }), by = new Map()
    for (const [, fs] of per) for (const f of fs) { const c = by.get(f) ?? [0, 0]; c[0]++; if (fs.length === 1) c[1]++; by.set(f, c) }
    console.log(`\n${name}：${rows.length} 條裡 ${per.filter(p => p[1].length).length} 條被擋住\n寫法\t擋住幾條／只被它擋住幾條`)
    for (const [f, c] of [...by].sort((a, b) => b[1][0] - a[1][0] || b[1][1] - a[1][1])) console.log(`${f}\t${c.join('/')}`)
    if (ok === Object.values(BLOCK).at(-1)) for (const [r, fs] of per) console.log(`${r.name ?? r.claim}\t${fs.join('、') || '沒有擋住'}`)
  }
}

export class Tally {
  constructor() { this.counts = new Map(); this.total = 0; this.verdicts = {}; this.asked = new Map() }
  // group：同一份規格換幾種問法時給一樣的，只算一份（每一種寫法取最好的那一次）
  add(batch, claimKey, verdict, { group, ask } = {}) {
    if (group === undefined || group !== this.group) { this.group = group; this.done = new Map() }
    const { all, rel } = features(batch, claimKey), sure = verdict === 'holds' || verdict === 'fails'
    this.total++; this.verdicts[verdict] = (this.verdicts[verdict] ?? 0) + 1
    for (const f of all) {
      const c = this.counts.get(f) ?? [0, 0, 0, 0], had = this.done.get(f) ?? 0
      let level = !rel.has(f) ? 1 : !sure ? 2 : 3
      // 夠多了，或試了很多份都不變，就不再試（每一份都要多問好幾次）
      if (ask && level === 3 && had < 4 && c[3] < 15 && (this.asked.get(f) ?? 0) < 400) {
        this.asked.set(f, (this.asked.get(f) ?? 0) + 1)
        if (drops(batch, claimKey, f).some(b => { const v = ask(b); return (v === 'holds' || v === 'fails') && v !== verdict })) level = 4
      }
      for (let i = had; i < level; i++) c[i]++
      this.done.set(f, Math.max(had, level)); this.counts.set(f, c)
    }
  }
  print() {
    console.log(`共 ${this.total} 份 ${JSON.stringify(this.verdicts)}；規格裡有／和主張有關／有關而且有結論／拿掉就變（最多數到 15）`)
    for (const [f, c] of [...this.counts].sort((a, b) => a[0] < b[0] ? -1 : 1)) console.log(`${f}\t${c.join('/')}`)
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--blocked' && process.argv[3]) { blocked(readFileSync(process.argv[3], 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l))); process.exit(0) }
  if (!process.argv[2]) { console.log('用法：node feat.mjs <檔案>'); process.exit(1) }
  const t = new Tally()
  for (const line of readFileSync(process.argv[2], 'utf8').split('\n')) if (line.trim()) { const { batch, claim, verdict } = JSON.parse(line); t.add(batch, claim, verdict) }
  t.print()
}
