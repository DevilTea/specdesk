// 「拿掉就變」：把一份規格裡的某一種寫法拿掉，再問一次（fuzz.mjs 的計數用）。結論從成立變成不成立，或反過來，才算這一份真的有比到那種寫法。
// 怎麼拿掉：
// - 可以單獨拿掉的（when、until、where、routes、finalMembers、檢查的規則、逐筆改的一種）：直接刪掉。
// - 值（比較、讀狀態、happens、讀名詞或欄位、固定的值）：換成寫死的值，boolean 兩種都試，其他的換成另一個值。
// - 只是換一種寫法、拿掉意思不會變的（引用另一個 Predicate、型別、per: "system"、主張的種類）：沒有東西可以刪，改成把它帶進來的值換成寫死的，看答案會不會變。
// 帶樣式的文字：樣式裝得下全部用到的字、又用不完時（fuzz.mjs 的 swapText），拿掉意思本來就不變，答案不會變，那些只算在「有結論」；
// 「拿掉就變」要靠只裝得下幾個字的樣式（genAsk 的 style），拿掉之後多出別的字。
// 引用的 Predicate 先展開，才分得出是在哪裡讀的。
const J = x => structuredClone(x), isObj = x => x !== null && typeof x === 'object'
const CMP = ['eq', 'neq', 'lt', 'lte', 'gt', 'gte'], PARTS = ['assume', 'when', 'assert', 'after', 'until', 'never']
const lit = (type, value) => ({ literal: { type, value } }), TF = [lit('boolean', true), lit('boolean', false)]

// 每一個 Predicate 的引用都展開；每個錨點各用自己的 Predicate
function inline(batch, claimKey) {
  const b = J(batch), rules = b.filter(x => x.kind === 'rule').map(x => x.data), preds = Object.assign({}, ...rules.map(r => r.expression?.predicates ?? {}))
  const go = (x, d = 0) => Array.isArray(x) ? x.map(y => go(y, d)) : !isObj(x) || x.literal ? x : typeof x.predicate === 'string' && preds[x.predicate] && d < 40 ? go(preds[x.predicate].predicate, d + 1) : Object.fromEntries(Object.entries(x).map(([k, v]) => [k, go(v, d)]))
  for (const r of rules) { const e = r.expression; if (!e) continue
    for (const k of Object.keys(e.predicates ?? {})) e.predicates[k] = { ...e.predicates[k], predicate: go(e.predicates[k].predicate) }
    if (e.claims?.[claimKey]) for (const p of PARTS) if (e.claims[claimKey][p]) e.claims[claimKey][p] = go(e.claims[claimKey][p])
    for (const s of e.effects ?? []) s.set = go(s.set)
    for (const k of Object.keys(e.formulas ?? {})) e.formulas[k] = { ...e.formulas[k], expression: go(e.formulas[k].expression) } }
  return b
}

export function drops(batch, claimKey, feature) {
  const out = []
  const make = f => { const b = inline(batch, claimKey), s = scan(b, claimKey), at = JSON.stringify(b); if (f(b, s) !== false && JSON.stringify(b) !== at) out.push(b) }
  for (const [re, f] of RULES) { const m = re.exec(feature); if (m) { f(make, m); break } }
  return out
}
export const canDrop = feature => RULES.some(([re]) => re.test(feature))

function scan(b, claimKey) {
  const of = kind => b.filter(x => x.kind === kind).map(x => x.data), nouns = new Map(of('noun').map(n => [n.key, n])), rules = of('rule'), ops = of('operation'), lcs = of('lifecycle')
  const claim = rules.map(r => r.expression?.claims?.[claimKey]).find(Boolean)
  const open = t => { let d = 0; while (t?.noun !== undefined && d++ < 20) t = nouns.get(t.noun)?.type; return t }
  const base = t => { let d = 0; t = open(t); while (t?.type === 'ref' && d++ < 20) { const l = open(nouns.get(t.list)?.type); t = open(l?.fields?.[l.identity]) } return t }
  const full = t => { t = open(t); return t?.type === 'integer' ? `integer${t.min != null ? ' min' : ''}${t.max != null ? ' max' : ''}` : t?.type }
  const forms = Object.assign({}, ...rules.map(r => r.expression?.formulas ?? {}))
  const typeOf = (x, al, d = 0) => {
    if (d > 40 || !isObj(x) || x.absent) return undefined
    if (x.literal) return x.literal.type
    if (x.field !== undefined) return base(open(nouns.get(al[x.of])?.type)?.fields?.[x.field])?.type
    if (x.formula !== undefined) return typeOf(forms[x.formula]?.expression, {}, d + 1)
    if (x.state || x.happens || x.predicate !== undefined) return 'boolean'
    if (x.noun !== undefined) return base(nouns.get(x.noun)?.type)?.type
    if (x.op === 'if') return typeOf(x.then, al, d + 1) ?? typeOf(x.else, al, d + 1)
    if (x.op === 'count' || x.op === 'sum') return 'integer'
    if (x.op === 'add' || x.op === 'sub') return x.args.map(y => typeOf(y, al, d + 1)).find(Boolean)
    return x.op ? 'boolean' : undefined
  }
  // f(節點, 在哪裡, 別名對到的清單) 回新的節點；undefined 是照舊往裡面走
  const walk = f => {
    const go = (x, where, al) => {
      if (Array.isArray(x)) return x.map(y => go(y, where, al))
      if (!isObj(x)) return x
      const r = f(x, where, al)
      if (r !== undefined) return r
      if (x.literal) return x
      const inner = x.list !== undefined && x.as ? { ...al, [x.as]: x.list } : al
      return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, isObj(v) ? go(v, where, inner) : v]))
    }
    for (const p of PARTS) if (claim[p]) claim[p] = go(claim[p], `主張 ${p}`, {})
    for (const r of rules) {
      const e = r.expression
      if (!e) continue
      const where = (r.anchors ?? []).some(a => a.kind === 'choice') ? 'choices 的限制' : '條件'
      for (const k of Object.keys(e.predicates ?? {})) e.predicates[k].predicate = go(e.predicates[k].predicate, where, {})
      for (const k of Object.keys(e.formulas ?? {})) e.formulas[k].expression = go(e.formulas[k].expression, '公式', {})
      for (const s of e.effects ?? []) for (const n of Object.keys(s.set)) {
        const v = s.set[n]
        if (!v?.edit) { s.set[n] = go(v, 'effect', {}); continue }
        for (const y of v.edit.add ?? []) y.record = go(y.record, 'effect', {})
        for (const k of ['remove', 'change']) if (v.edit[k]) { const al = { [v.edit[k].as]: n }; if (v.edit[k].where) v.edit[k].where = go(v.edit[k].where, 'effect', al); if (v.edit[k].set) v.edit[k].set = go(v.edit[k].set, 'effect', al) }
      }
    }
  }
  return { nouns, rules, ops, lcs, claim, open, base, full, typeOf, walk, drop: f => { for (let i = b.length - 1; i >= 0; i--) if (f(b[i])) b.splice(i, 1) } }
}

// 這個型別的幾個寫死的值
const some = t => t?.type === 'boolean' ? TF : t?.type === 'integer' ? [...new Set([t.min ?? '0', t.max ?? '1', String(Number(t.min ?? 0) + 1)])].map(v => lit('integer', v)) : t?.type === 'enum' ? [t.values[0], t.values.at(-1)].map(v => lit('enum', v)) : t?.type === 'text' ? ['a', 'zz'].map(v => lit('text', v)) : []
// 值換成寫死的：which 選哪些節點，每一種寫死的值各做一份
const fix = (make, which, n = 2) => { for (let i = 0; i < n; i++) make((b, s) => s.walk((x, where, al) => { const vs = which(x, where, al, s); return vs?.length ? J(vs[Math.min(i, vs.length - 1)]) : undefined })) }
const readNoun = (make, want) => fix(make, (x, w, al, s) => {
  if (x.noun !== undefined && Object.keys(x).length === 1 && s.nouns.has(x.noun) && want(s.nouns.get(x.noun), s)) return some(s.base(s.nouns.get(x.noun).type))
  if (x.list !== undefined && x.op && s.nouns.has(x.list) && want(s.nouns.get(x.list), s)) return x.op === 'count' || x.op === 'sum' ? [lit('integer', '0'), lit('integer', '2')] : TF
}, 3)
const readField = (make, type) => { for (const only of [true, false]) fix(make, (x, w, al, s) => { if (x.field === undefined || (only && !w.startsWith('主張'))) return; const t = s.open(s.open(s.nouns.get(al[x.of])?.type)?.fields?.[x.field]); return t?.type === type ? some(s.base(t)) : undefined }, 3) }
const initial = (make, want, vals) => { for (let i = 0; i < 3; i++) make((b, s) => { for (const n of s.nouns.values()) if (Object.hasOwn(n, 'initial') && want(n, s)) { const vs = vals(n, s).filter(v => JSON.stringify(v) !== JSON.stringify(n.initial)); if (vs.length) n.initial = vs[Math.min(i, vs.length - 1)] } }) }
const values = (n, s) => { const t = s.open(n.type); return t?.type === 'list' ? [[]] : some(s.base(t)).map(v => v.literal.value) }
const noAnchor = (make, want) => make((b, s) => { for (const r of s.rules) if (r.anchors) { const had = r.anchors.length; r.anchors = r.anchors.filter(a => !want(a, r)); if (had && !r.anchors.length && !r.expression?.claims) r.gone = true } s.drop(x => x.kind === 'rule' && x.data.gone) })
const layers = l => l?.members ? [l, ...Object.values(l.defs ?? {}).flatMap(layers)] : []
const eachLayer = (make, f) => make((b, s) => { for (const l of s.lcs) for (const c of layers(l)) f(c) })
const noRoutes = (c, want) => { if (!c.routes) return; c.routes = c.routes.map(r => ({ ...r, to: r.to.filter(t => !want(r, t, c)) })).filter(r => r.to.length); if (!c.routes.length) delete c.routes }
// 同一種寫法的一起拿掉：只拿掉其中一個，兩邊的型別不同，就比不出來了（D564 (5)）
const plainText = (make, want) => make((b, s) => {
  const sig = t => JSON.stringify([t.pattern, t.maxLength]), hit = new Set()
  for (const n of s.nouns.values()) { const t = s.base(n.type), u = t?.type === 'list' ? t.fields[t.identity] : t; if (u?.type === 'text' && want(n, s, t)) hit.add(sig(u)) }
  for (const n of s.nouns.values()) { const t = s.open(n.type); for (const u of [t, ...Object.values(t?.fields ?? {})]) if (u?.type === 'text' && hit.has(sig(u))) { delete u.pattern; delete u.maxLength } }
})
const args = (make, op) => { for (const i of [0, 1]) make((b, s) => s.walk(x => x.op === op ? J(x.args[Math.min(i, x.args.length - 1)]) : undefined)) }
const outs = (make, f) => make((b, s) => { for (const q of s.ops) for (const u of q.outcomes) f(u, q, s) })

const RULES = [
  [/^主張 (when|assume|until)$/, (make, [, p]) => make((b, s) => { delete s.claim[p] })],
  [/^主張 (assert|after|never)$/, (make, [, p]) => { for (const v of TF) make((b, s) => { s.claim[p] = J(v) }) }],
  [/^主張 for/, make => { for (let i = 0; i < 3; i++) make((b, s) => { const f = new Set(s.claim.for); s.walk((x, w) => w.startsWith('主張') && f.has(x.noun) && Object.keys(x).length === 1 ? J(some(s.base(s.nouns.get(x.noun).type))[i] ?? x) : undefined); delete s.claim.for }) }],
  [/^主張 (invariant|reachability|absence|eventually|recoverability)$/, make => { for (const v of TF) make((b, s) => { s.claim[s.claim.kind === 'absence' ? 'never' : 'assert'] = J(v) }) }],
  [/^讀狀態（(.+)）$/, (make, [, w]) => fix(make, (x, at) => x.state && at === w ? TF : undefined)],
  [/^讀 member 的狀態（(.+)）$/, (make, [, w]) => fix(make, (x, at) => x.state?.member !== undefined && at === w ? TF : undefined)],
  [/^happens（(.+)）$/, (make, [, w]) => fix(make, (x, at) => x.happens && at === w ? TF : undefined)],
  [/^happens (outcome|with)$/, (make, [, k]) => make((b, s) => s.walk(x => { if (!x.happens?.[k]) return; const h = { ...x.happens }; delete h[k]; return { happens: h } }))],
  [/^運算 (count|exists|forall|sum) 有 (where|holds)$/, (make, [, op, k]) => { make((b, s) => s.walk(x => { if (x.op !== op || !x[k]) return; const y = J(x); delete y[k]; return y })); if (op === 'forall' && k === 'holds') fix(make, x => x.op === op ? TF : undefined) }],
  [/^運算 (all|any|add|sub|not)$/, (make, [, op]) => args(make, op)],
  [/^運算 if$/, make => { for (const k of ['then', 'else']) make((b, s) => s.walk(x => x.op === 'if' ? J(x[k]) : undefined)) }],
  [/^運算 (count|sum)$/, (make, [, op]) => fix(make, x => x.op === op ? [lit('integer', '0'), lit('integer', '2')] : undefined)],
  [/^運算 (\w+)$/, (make, [, op]) => fix(make, x => x.op === op ? TF : undefined)],
  [/^add、sub 算 (\w+)$/, make => { for (const op of ['add', 'sub']) args(make, op) }],
  [/^(eq、neq|lt、lte、gt、gte) 比 (\w+)$/, (make, [, k, type]) => fix(make, (x, w, al, s) => CMP.includes(x.op) && ['eq', 'neq'].includes(x.op) === (k === 'eq、neq') && x.args.map(y => s.typeOf(y, al)).find(Boolean) === type ? TF : undefined)],
  [/^固定的值 (boolean|integer|enum|text|decimal)$/, (make, [, type]) => { // 換成同一種的別的值
    for (const up of [1, -1]) make((b, s) => { const all = [...new Set([...s.nouns.values()].flatMap(n => { const t = s.open(n.type); return [t, ...Object.values(t?.fields ?? {})].filter(q => q?.type === 'enum').flatMap(q => q.values) }))]
      s.walk(x => { if (x.literal?.type !== type) return; const v = x.literal.value; return lit(type, type === 'boolean' ? !(v === true || v === 'true') : type === 'integer' || type === 'decimal' ? String(Number(v) + up) : type === 'enum' ? all[(all.indexOf(v) + all.length + up) % all.length] : `${v}z`) }) }) }],
  [/^固定的值 set$/, make => { // 一次只動一個集合：拿掉頭或尾的一個值，或加一個規格裡別的地方有、這個集合沒寫到的
    for (let i = 0; i < 4; i++) for (const how of ['頭', '尾', '加']) make((b, s) => {
      let n = 0
      const pool = t => { const out = []; if (t === 'enum') for (const q of s.nouns.values()) { const u = s.open(q.type); for (const f of [u, ...Object.values(u?.fields ?? {})]) if (f?.type === 'enum') out.push(...f.values) } s.walk(x => { const l = x.literal; if (l?.type === t) out.push(l.value); else if (l?.type === 'set' && (l.of ?? 'enum') === t) out.push(...l.values) }); return out }
      s.walk(x => { const l = x.literal; if (l?.type !== 'set' || n++ !== i) return
        const t = l.of ?? 'enum', more = pool(t).find(v => !l.values.includes(v)) ?? (t === 'text' ? 'zzz' : t === 'integer' ? '77777' : undefined)
        return { literal: { ...l, values: how === '頭' ? l.values.slice(1) : how === '尾' ? l.values.slice(0, -1) : more === undefined ? l.values : [...l.values, more] } } }) }) }],
  [/^(引用另一個 Predicate|公式)$/, make => { for (const v of TF) make((b, s) => { for (const r of s.rules) for (const k of Object.keys(r.expression?.predicates ?? {})) r.expression.predicates[k].predicate = J(v) }); for (const p of PARTS) for (const v of TF) make((b, s) => { if (s.claim[p]) s.claim[p] = J(v) }) }],
  [/^(condition|permission)$/, (make, [, k]) => noAnchor(make, a => a.kind === k && a.predicate !== undefined)],
  [/^choices 的限制$/, make => noAnchor(make, a => a.kind === 'choice')],
  [/^決策表格子/, make => make((b, s) => { for (const r of s.rules) for (const w of r.decisionTable?.rules ?? []) for (const k of Object.keys(w.when ?? {})) if (typeof w.when[k] === 'boolean') w.when[k] = !w.when[k]; else delete w.when[k] })],
  [/^決策表輸入/, make => { for (const v of TF) make((b, s) => { for (const r of s.rules) for (const i of r.decisionTable?.inputs ?? []) for (const q of s.rules) if (q.expression?.predicates?.[i]) q.expression.predicates[i].predicate = J(v) }) }],
  // 整張拿掉；或每一列都給同一個結果，等於沒有在選
  [/^決策表$/, make => { for (const at of [0, -1]) make((b, s) => { for (const r of s.rules) if (r.decisionTable) for (const z of r.decisionTable.rules) z.then = J(r.decisionTable.rules.at(at).then) }); noAnchor(make, (a, r) => r.decisionTable && ['condition', 'permission'].includes(a.kind)) }],
  [/^mustRun/, make => noAnchor(make, a => a.kind === 'mustRun')],
  [/^環境事件$/, make => make((b, s) => { const used = new Set(s.ops.flatMap(q => q.outcomes.flatMap(u => (u.events ?? []).map(e => `${e.lifecycleId} ${e.event}`)))); for (const l of s.lcs) for (const q of Object.values(l.states ?? {})) for (const e of Object.keys(q.on ?? {})) if (!used.has(`${l.key} ${e}`)) delete q.on[e] })],
  [/^環境事件的條件/, make => noAnchor(make, a => a.lifecycleId !== undefined && a.operationId === undefined)],
  [/^改清單 (add|remove|change)$/, (make, [, k]) => make((b, s) => { for (const r of s.rules) for (const e of r.expression?.effects ?? []) for (const [n, v] of Object.entries(e.set)) if (v?.edit?.[k]) { delete v.edit[k]; if (!Object.keys(v.edit).length) e.set[n] = { noun: n } } })],
  [/^改清單 一次好幾種$/, make => { for (const at of [0, -1]) make((b, s) => { for (const r of s.rules) for (const e of r.expression?.effects ?? []) for (const v of Object.values(e.set)) if (v?.edit) { const ks = Object.keys(v.edit); if (ks.length > 1) v.edit = { [ks.at(at)]: v.edit[ks.at(at)] } } }) }],
  [/^改清單 add 一次好幾筆$/, make => make((b, s) => { for (const r of s.rules) for (const e of r.expression?.effects ?? []) for (const v of Object.values(e.set)) if (v?.edit?.add?.length > 1) v.edit.add.length = 1 })],
  [/^漏寫 effect$/, make => make((b, s) => { const has = (q, u, n) => s.rules.some(r => r.anchors?.some(a => a.kind === 'effect' && a.operationId === q.key && a.outcome === u.key) && r.expression?.effects?.some(e => e.outcome === u.key && Object.hasOwn(e.set, n))); for (const q of s.ops) for (const u of q.outcomes) u.changes = (u.changes ?? []).filter(n => has(q, u, n)) })],
  [/^好幾個成功結果$/, make => { for (const last of [false, true]) make((b, s) => { const gone = new Set(); for (const q of s.ops) { const ok = q.outcomes.filter(u => u.kind === 'success'); if (ok.length > 1) { const keep = last ? ok.at(-1) : ok[0]; for (const u of ok) if (u !== keep) gone.add(`${q.key} ${u.key}`); q.outcomes = q.outcomes.filter(u => !gone.has(`${q.key} ${u.key}`)); for (const r of s.rules) if (r.anchors?.some(a => a.operationId === q.key)) for (const z of r.decisionTable?.rules ?? []) if (gone.has(`${q.key} ${z.then?.result}`)) z.then.result = keep.key } } for (const r of s.rules) if (r.anchors) { const n = r.anchors.length; r.anchors = r.anchors.filter(a => !gone.has(`${a.operationId} ${a.outcome}`)); if (n && !r.anchors.length && !r.expression?.claims) r.gone = true } s.drop(x => x.kind === 'rule' && x.data.gone) }) }],
  [/^source environment$/, make => outs(make, u => { delete u.source })],
  [/^creates$/, make => outs(make, u => { delete u.creates; delete u.whenExists })],
  [/^whenExists$/, make => outs(make, u => { delete u.whenExists })],
  [/^events$/, make => outs(make, u => { delete u.events })],
  [/^whenUnavailable$/, make => { outs(make, u => { for (const e of u.events ?? []) delete e.whenUnavailable }); outs(make, u => { if (u.events) u.events = u.events.filter(e => e.whenUnavailable === undefined) }) }],
  [/^一個結果好幾個事件/, make => { for (const at of [0, -1]) outs(make, u => { if (u.events?.length > 1) u.events = [u.events.at(at)] }) }],
  [/^choices fresh/, make => outs(make, u => { for (const c of u.choices ?? []) delete c.fresh })],
  [/^choices /, make => readNoun(make, (n, s) => s.ops.some(q => q.outcomes.some(u => (u.choices ?? []).some(c => c.noun === n.key))))],
  [/^params$/, make => readNoun(make, (n, s) => s.ops.some(q => (q.params ?? []).includes(n.key)))],
  [/^Lifecycle per (沒寫|system|名詞|另一份)$/, make => { make((b, s) => { for (const l of s.lcs) l.per = l.per === 'system' ? undefined : 'system' }); fix(make, x => x.state ? TF : undefined) }],
  [/^合成的 Lifecycle$/, make => fix(make, (x, w, al, s) => x.state?.member !== undefined ? TF : undefined)],
  [/^合成 巢狀$/, make => eachLayer(make, c => { for (const e of Object.keys(c.events ?? {})) { c.events[e] = c.events[e].filter(t => !c.defs?.[c.members[t.member]]?.members) } })],
  [/^合成 公開事件送到好幾個 member$/, make => { for (const at of [0, -1]) eachLayer(make, c => { for (const e of Object.keys(c.events ?? {})) if (c.events[e].length > 1) c.events[e] = [c.events[e].at(at)] }) }],
  [/^合成 routes 選填$/, make => eachLayer(make, c => noRoutes(c, (r, t) => t.optional))],
  [/^合成 routes 必要$/, make => eachLayer(make, c => noRoutes(c, (r, t) => !t.optional))],
  [/^合成 finalMembers$/, make => make((b, s) => { for (const l of s.lcs) { const ls = layers(l), end = ls.filter(c => c.finalMembers); for (const c of end) { delete c.finalMembers; for (const k of Object.keys(c.emits ?? {})) if (c.emits[k].final) delete c.emits[k] } if (end.length) for (const c of ls) noRoutes(c, r => { const d = c.defs?.[c.members[r.from.member]]; return d?.members && !d.emits?.[r.from.signal] }) } })],
  [/^合成 做完的 signal$/, make => make((b, s) => { for (const l of s.lcs) for (const c of layers(l)) noRoutes(c, r => c.defs?.[c.members[r.from.member]]?.emits?.[r.from.signal]?.final) })],
  [/^合成 條件讀操作送不到的 member$/, make => fix(make, (x, at) => x.state?.member !== undefined && at === '條件' ? TF : undefined)],
  [/^好幾份 Lifecycle$/, make => { for (const at of [0, 1]) fix(make, (x, w, al, s) => x.state?.lifecycleId === s.lcs[at]?.key ? TF : undefined) }],
  [/^帶樣式的文字 參數$/, make => plainText(make, (n, s) => s.ops.some(q => (q.params ?? []).includes(n.key)))],
  [/^帶樣式的文字 挑的/, make => plainText(make, (n, s) => s.ops.some(q => q.outcomes.some(u => (u.choices ?? []).some(c => c.noun === n.key))))],
  [/^帶樣式的文字 for$/, make => plainText(make, (n, s) => s.claim.for.includes(n.key))],
  [/^帶樣式的文字 指出主體$/, make => plainText(make, (n, s) => s.lcs.some(l => (l.per?.noun ?? l.per?.nounId) === n.key))],
  [/^帶樣式的文字 識別欄位$/, make => plainText(make, (n, s, t) => t?.type === 'list')],
  [/^型別 沿用別的名詞$/, make => readNoun(make, n => n.type?.noun !== undefined)],
  [/^型別的 (pattern|maxLength|unit)$/, (make, [, k]) => make((b, s) => { for (const n of s.nouns.values()) delete s.open(n.type)[k] })],
  [/^欄位的 (pattern|maxLength|unit)$/, (make, [, k]) => make((b, s) => { for (const n of s.nouns.values()) for (const f of Object.values(s.open(n.type).fields ?? {})) delete f[k] })],
  [/^型別 (.+)$/, (make, [, t]) => readNoun(make, (n, s) => s.full(n.type) === t)],
  [/^可以沒有值 (\w+)$/, (make, [, t]) => { initial(make, (n, s) => (s.open(n.type)?.optional || n.type?.optional) && s.open(n.type).type === t && n.initial === null, values); readNoun(make, (n, s) => (s.open(n.type)?.optional || n.type?.optional) && s.open(n.type).type === t); fix(make, (x, w, al, s) => x.op === 'isPresent' && s.typeOf(x.args[0], al) === t ? TF : undefined) }],
  [/^initial 沒有值$/, make => initial(make, n => n.initial === null, values)],
  [/^initial (\w+)$/, (make, [, t]) => initial(make, (n, s) => n.initial !== null && s.open(n.type)?.type === t, values)],
  [/^outside (\w+)/, (make, [, k]) => { for (let i = 0; i < 3; i++) make((b, s) => { for (const n of s.nouns.values()) if (n.outside === k) { delete n.outside; n.per ??= 'system'; const vs = values(n, s); n.initial = vs[Math.min(i, vs.length - 1)] } }) }],
  [/^definedBy/, make => readNoun(make, n => n.definedBy)],
  [/^名詞 per (system|名詞|Lifecycle)$/, (make, [, k]) => { const kind = n => n.per === undefined ? null : n.per === 'system' ? 'system' : (n.per.noun ?? n.per.nounId) !== undefined ? '名詞' : 'Lifecycle'; if (k !== 'system') make((b, s) => { for (const n of s.nouns.values()) if (kind(n) === k) n.per = 'system' }); readNoun(make, n => kind(n) === k) }],
  [/^清單 有識別欄位$/, make => { make((b, s) => { for (const n of s.nouns.values()) { const t = s.open(n.type); if (t?.type === 'list') delete t.identity } }); readNoun(make, (n, s) => s.open(n.type)?.identity !== undefined) }],
  [/^清單 沒有識別欄位$/, make => readNoun(make, (n, s) => { const t = s.open(n.type); return t?.type === 'list' && t.identity === undefined })],
  [/^清單 ordered$/, make => make((b, s) => { for (const n of s.nouns.values()) delete s.open(n.type)?.ordered })],
  [/^清單 maxItems$/, make => make((b, s) => { for (const n of s.nouns.values()) delete s.open(n.type)?.maxItems })],
  [/^清單 (指到自己|互相指|指到另一份)$/, make => readField(make, 'ref')],
  [/^欄位 可以沒有值$/, make => fix(make, x => x.op === 'isPresent' && x.args[0]?.field !== undefined ? TF : undefined)],
  [/^欄位 (\w+)$/, (make, [, t]) => readField(make, t)],
]
