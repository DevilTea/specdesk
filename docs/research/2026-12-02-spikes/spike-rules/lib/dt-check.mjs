// 決策表檢查器：條件的笛卡兒積上的完整性、重疊（一致或矛盾）、到不了或被遮蔽的規則。
// 用法：node dt-check.mjs <table.json> [--hit <policy>] [--json out.json]
// 表格式：conditions[{name, domain}]、outputs[{name}]、infeasible[{when, why}]、rules[{id, when, then, source}]
// when 的值：單一值、值的陣列，或省略（＝任何值，決策表的 "-"）。hitPolicy：unique | first | deny-overrides（collect：任一規則給 deny 值就取它）
import { readFileSync, writeFileSync } from 'node:fs'
export function loadTable(path) { return JSON.parse(readFileSync(path, 'utf8')) }
const matches = (when, combo) => Object.entries(when ?? {}).every(([k, v]) => v === '-' || (Array.isArray(v) ? v.includes(combo[k]) : v === combo[k]))
export function* product(conditions) {
  const rec = function* (i, acc) { if (i === conditions.length) { yield { ...acc }; return } for (const v of conditions[i].domain) { acc[conditions[i].name] = v; yield* rec(i + 1, acc) } }
  yield* rec(0, {})
}
export function check(table, hitPolicy = table.hitPolicy) {
  const conds = table.conditions
  // 規則引用的條件值必須在 domain 裡（打錯字、Lifecycle 狀態改名時會在這裡被抓到）
  const domainErrors = []
  for (const r of table.rules) for (const [k, v] of Object.entries(r.when ?? {})) {
    const c = conds.find(c => c.name === k); if (!c) { domainErrors.push(`${r.id}: 未知的條件 ${k}`); continue }
    for (const x of [v].flat()) if (x !== '-' && !c.domain.includes(x)) domainErrors.push(`${r.id}: ${k}=${x} 不在 domain 裡`)
  }
  const outNames = table.outputs.map(o => o.name)
  const key = combo => conds.map(c => `${c.name}=${combo[c.name]}`).join(' ')
  const same = (a, b) => outNames.every(o => a[o] === b[o])
  const gaps = [], overlaps = [], conflicts = [], decided = []
  const firstHits = new Map(table.rules.map(r => [r.id, 0])), anyHits = new Map(table.rules.map(r => [r.id, 0])), effective = new Map(table.rules.map(r => [r.id, 0]))
  let total = 0, infeasibleCount = 0
  for (const combo of product(conds)) {
    total++
    if ((table.infeasible ?? []).some(x => matches(x.when, combo))) { infeasibleCount++; continue }
    const hits = table.rules.filter(r => matches(r.when, combo))
    hits.forEach(r => anyHits.set(r.id, anyHits.get(r.id) + 1))
    if (hits.length === 0) { gaps.push(combo); continue }
    firstHits.set(hits[0].id, firstHits.get(hits[0].id) + 1)
    if (hits.length > 1) {
      const differ = hits.some(h => !same(h.then, hits[0].then))
      ;(differ ? conflicts : overlaps).push({ combo: key(combo), rules: hits.map(h => `${h.id}→${outNames.map(o => h.then[o]).join('/')}`) })
    }
    let chosen
    if (hitPolicy === 'first') chosen = [hits[0]]
    else if (hitPolicy === 'deny-overrides') { const deny = hits.filter(h => table.denyValues.includes(h.then[table.denyOutput])); chosen = deny.length ? deny : hits }
    else chosen = hits // unique：有多條就是違反
    chosen.forEach(h => effective.set(h.id, effective.get(h.id) + 1))
    decided.push({ combo, then: chosen[0].then, by: chosen.map(h => h.id) })
  }
  const unreachable = table.rules.filter(r => anyHits.get(r.id) === 0).map(r => r.id)
  const neverEffective = table.rules.filter(r => anyHits.get(r.id) > 0 && effective.get(r.id) === 0).map(r => r.id)
  return { hitPolicy, total, infeasible: infeasibleCount, feasible: total - infeasibleCount, domainErrors, gaps, overlaps, conflicts, unreachable, neverEffective, decided }
}
// 把缺口依某個條件分組，方便閱讀
export function groupBy(combos, field, conds) { const g = {}; for (const c of combos) (g[c[field]] ??= []).push(conds.filter(x => x.name !== field).map(x => `${x.name}=${c[x.name]}`).join(',')); return g }
if (import.meta.url === `file://${process.argv[1]}`) {
  const [, , path, ...rest] = process.argv
  const t = loadTable(path); const hit = rest.includes('--hit') ? rest[rest.indexOf('--hit') + 1] : t.hitPolicy
  const r = check(t, hit)
  console.log(`# ${t.title}\nhit policy=${r.hitPolicy}；組合 ${r.total}，不可能 ${r.infeasible}，可能 ${r.feasible}`)
  console.log(`domain 錯誤 ${r.domainErrors.length}`, r.domainErrors)
  console.log(`缺口（沒有規則回答）${r.gaps.length}`); const gf = t.groupGapsBy ?? t.conditions[0].name
  for (const [k, v] of Object.entries(groupBy(r.gaps, gf, t.conditions))) console.log(`  ${k}: ${v.join(' | ')}`)
  console.log(`一致的重疊 ${r.overlaps.length}；矛盾的重疊 ${r.conflicts.length}`); for (const c of r.conflicts.slice(0, 40)) console.log(`  ${c.combo}: ${c.rules.join(' vs ')}`); if (r.conflicts.length > 40) console.log(`  …另外 ${r.conflicts.length - 40} 個`)
  console.log(`到不了的規則 ${r.unreachable.length}`, r.unreachable)
  console.log(`在這個 hit policy 下從不生效的規則 ${r.neverEffective.length}`, r.neverEffective)
  if (rest.includes('--json')) writeFileSync(rest[rest.indexOf('--json') + 1], JSON.stringify(r, null, 1))
}
