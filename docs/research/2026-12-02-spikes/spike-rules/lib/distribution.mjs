// 分布統計、borderline 比例、Wilson 95% 區間、第二輪盲測的一致率和 Cohen's kappa
import { readFileSync, writeFileSync } from 'node:fs'
const D = new URL('..', import.meta.url).pathname
const sample = JSON.parse(readFileSync(D + 'out/sample.json', 'utf8')).items
const cls = JSON.parse(readFileSync(D + 'classification.json', 'utf8')).items
const classes = ['shape', 'table', 'invariant', 'computation', 'nfr', 'lifecycle', 'behavior', 'ui', 'other']
const wilson = (k, n) => { const z = 1.96, p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)); return [(c - m) / d, (c + m) / d] }
const pct = x => (100 * x).toFixed(0)
const strata = { uiuxRule: o => o.src === 'uiux' && o.kind === 'rule', uiuxClause: o => o.src === 'uiux' && o.kind === 'clause', rfc: o => o.src === 'rfc', all: () => true }
const lines = []; const result = {}
lines.push('class        ' + Object.keys(strata).map(s => s.padStart(16)).join('') + '   lenient(all, 主或副)')
for (const c of classes) {
  let row = c.padEnd(13); result[c] = {}
  for (const [s, f] of Object.entries(strata)) {
    const items = sample.filter(f); const k = items.filter(o => cls[o.n][0] === c).length
    const [lo, hi] = wilson(k, items.length); result[c][s] = { k, n: items.length, lo, hi }
    row += `${k}/${items.length} ${pct(k / items.length)}%[${pct(lo)}-${pct(hi)}]`.padStart(16)
  }
  const len = sample.filter(o => cls[o.n][0] === c || cls[o.n][1] === c).length
  row += `   ${len} (${pct(len / sample.length)}%)`; lines.push(row)
}
const border = sample.filter(o => cls[o.n][1]).length
lines.push(`borderline（有 alt）：${border}/${sample.length} = ${pct(border / sample.length)}%`)
const anchors = {}; for (const o of sample) { const a = cls[o.n][2]; if (a) anchors[a] = (anchors[a] ?? 0) + 1 }
lines.push(`非 lifecycle 主分類、但有 Lifecycle 時會錨定的：${JSON.stringify(anchors)}`)
const lcAny = sample.filter(o => cls[o.n][0] === 'lifecycle' || cls[o.n][1] === 'lifecycle' || cls[o.n][2]).length
lines.push(`和生命週期有關（主、副或 lcAnchor）：${lcAny}/${sample.length} = ${pct(lcAny / sample.length)}%`)
// 可計算形式的合計：shape + table + invariant + computation
const comp = ['shape', 'table', 'invariant', 'computation']
for (const [s, f] of Object.entries(strata)) { const it = sample.filter(f); const k = it.filter(o => comp.includes(cls[o.n][0])).length; const [lo, hi] = wilson(k, it.length); lines.push(`可計算四類合計 ${s}: ${k}/${it.length} = ${pct(k / it.length)}% [${pct(lo)}-${pct(hi)}]`) }
// 盲測
const second = JSON.parse(readFileSync(D + 'blind/second-pass.json', 'utf8'))
let agree = 0, lenient = 0; const conf = []; const pa = {}, pb = {}
for (const s of second) {
  const f = cls[s.n]; if (f[0] === s.class) agree++
  if (f[0] === s.class || f[1] === s.class || f[0] === s.alt || (f[1] && f[1] === s.alt)) lenient++
  pa[f[0]] = (pa[f[0]] ?? 0) + 1; pb[s.class] = (pb[s.class] ?? 0) + 1
  conf.push({ n: s.n, first: f[0], firstAlt: f[1], second: s.class, secondAlt: s.alt, match: f[0] === s.class, note: s.note })
}
const N = second.length, po = agree / N, pe = classes.reduce((t, c) => t + (pa[c] ?? 0) * (pb[c] ?? 0), 0) / (N * N)
const kappa = (po - pe) / (1 - pe)
lines.push(`盲測 ${N} 項：主分類一致 ${agree}/${N} = ${pct(po)}%，Cohen's kappa = ${kappa.toFixed(2)}；寬鬆一致（任一方的主或副相同）${lenient}/${N} = ${pct(lenient / N)}%`)
for (const c of conf.filter(c => !c.match)) lines.push(`  不一致 #${c.n}: 第一輪 ${c.first}${c.firstAlt ? '/' + c.firstAlt : ''} vs 第二輪 ${c.second}${c.secondAlt ? '/' + c.secondAlt : ''} — ${c.note}`)
writeFileSync(D + 'out/distribution.txt', lines.join('\n') + '\n')
writeFileSync(D + 'out/agreement.json', JSON.stringify({ n: N, agree, po, pe, kappa, lenient, items: conf }, null, 1))
console.log(lines.join('\n'))
