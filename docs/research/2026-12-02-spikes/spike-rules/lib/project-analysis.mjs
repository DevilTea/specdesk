// 對「專案狀態 × 操作」決策表做進一步分析：
// 1. slice-b 的 18 個「?」格子，在條件組合（笛卡兒積）上分別變成什麼：真正沒有答案，或被「正常：全部」這類寬的規則默默回答
// 2. 矛盾的重疊依「哪兩個維度互相打架」分組
// 3. 決策表的條件 domain 和不可能組合，和 Lifecycle 模型算出的可達組合狀態是否一致（同步檢查）
import { readFileSync } from 'node:fs'
import { check, loadTable } from './dt-check.mjs'
const [tablePath, cellsPath, modelPath] = process.argv.slice(2)
const t = loadTable(tablePath); const cells = JSON.parse(readFileSync(cellsPath, 'utf8'))
const r = check(t, 'deny-overrides')
const qs = []
for (const [op, row] of Object.entries(cells.operations)) for (const [cell, v] of Object.entries(row)) if (v[1] === '?') qs.push({ op, cell })
console.log(`slice-b 最終文字仍是「?」的格子：${qs.length}`)
let silent = 0, open = 0
for (const q of qs) {
  const [m, s] = q.cell.split('=')
  const ds = r.decided.filter(d => d.combo.op === q.op && d.combo[m] === s)
  const gs = r.gaps.filter(g => g.op === q.op && g[m] === s)
  const desc = ds.map(d => `${d.combo.setup}/${d.combo.cred}/${d.combo.arch}→${d.then.allowed}(${d.by.join('+')})`)
  if (ds.length) silent++; if (gs.length) open++
  console.log(`  ${q.op} @ ${q.cell}: 組合 ${ds.length + gs.length}，被其他維度的規則回答 ${ds.length}，仍無答案 ${gs.length}${desc.length ? '；' + desc.join('；') : ''}`)
}
console.log(`  → ${silent} 格至少有一個組合被別的維度的規則「默默回答」，${open} 格至少有一個組合完全沒有答案`)
// 寬的 yes 規則默默決定的組合：只有 yes 規則命中，而且命中的規則全部來自 setup=normal／uninitialized
const silentYes = r.decided.filter(d => d.then.allowed === 'yes' && qs.some(q => q.op === d.combo.op && d.combo[q.cell.split('=')[0]] === q.cell.split('=')[1]))
console.log(`deny-overrides 下，因為「?」格子沒有 no 規則而被判成 yes 的組合：${silentYes.length}`)
for (const d of silentYes) console.log(`  ${d.combo.op} ${d.combo.setup}/${d.combo.cred}/${d.combo.arch} ← ${d.by.join('+')}`)
const ru = check(t, 'unique'); const pairs = {}
for (const c of ru.conflicts) { const dims = [...new Set(c.rules.map(x => x.split('@')[1].split('→')[0]))].sort().join(' × '); pairs[dims] = (pairs[dims] ?? 0) + 1 }
console.log('矛盾的重疊依維度分組：', pairs)
// 明確寫在文字裡、卻被 deny-overrides 推翻的 yes：yes 規則的 source 帶 D 編號，但組合結果是 no
const overridden = r.decided.filter(d => d.then.allowed === 'no').flatMap(d => t.rules.filter(x => x.then.allowed === 'yes' && Object.entries(x.when).every(([k, v]) => d.combo[k] === v)).map(x => `${x.id} 在 ${d.combo.setup}/${d.combo.cred}/${d.combo.arch} 被 ${d.by.join('+')} 推翻`))
console.log(`yes 規則被 deny 推翻的組合：${overridden.length}`); overridden.forEach(x => console.log('  ' + x))
// 3. 和 Lifecycle 同步：用 slice-b 的轉換（moves、requires）做 BFS，求可達的組合狀態
const members = cells.members; const names = ['setup', 'cred', 'arch']
const start = Object.fromEntries(names.map(n => [n, members[n].initial])); const seen = new Set([JSON.stringify(start)]); const queue = [start]
while (queue.length) {
  const s = queue.shift()
  for (const tr of Object.values(cells.transitions)) {
    if (Object.entries(tr.requires ?? {}).some(([m, ok]) => !ok.includes(s[m]))) continue
    const [[m, [from, to]]] = Object.entries(tr.moves); if (s[m] !== from) continue
    const n = { ...s, [m]: to }; const k = JSON.stringify(n); if (!seen.has(k)) { seen.add(k); queue.push(n) }
  }
}
const reach = [...seen].map(x => JSON.parse(x)).filter(s => s.arch !== 'deleted')
const tableStates = []; for (const setup of t.conditions[1].domain) for (const cred of t.conditions[2].domain) for (const arch of t.conditions[3].domain) { const s = { setup, cred, arch }; if (!(t.infeasible ?? []).some(x => Object.entries(x.when).every(([k, v]) => s[k] === v))) tableStates.push(s) }
const K = s => `${s.setup}/${s.cred}/${s.arch}`
const a = new Set(reach.map(K)), b = new Set(tableStates.map(K))
console.log(`Lifecycle 可達的組合狀態（不含 deleted）：${a.size}；決策表視為可能的：${b.size}`)
console.log('  Lifecycle 可達、決策表當成不可能：', [...a].filter(x => !b.has(x)))
console.log('  決策表當成可能、Lifecycle 到不了：', [...b].filter(x => !a.has(x)))
