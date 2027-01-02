// 第 4 步：每一種寫法（產品的 constructsUsed，只含和主張有關的）在幾份裡兩邊都有結論：counts.mjs <不重複的編號檔> <jsonl…>。滿 10 份的條件見 17 章 §7（D555 (10)、D558）。
// 只有兩邊結論相同的才算。相反的一份都不算，也另外印出來。
import { readFileSync } from 'node:fs'
const keep = new Set(readFileSync(process.argv[2], 'utf8').trim().split('\n')), rows = process.argv.slice(3).flatMap(f => readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l))).filter(r => keep.has(r.id)), m = new Map()
for (const r of rows) for (const c of r.product?.constructs ?? []) {
	const n = m.get(c) ?? { own: 0, given: 0, holds: 0, fails: 0, seen: 0, kinds: new Set() }
	n.seen++
	if (r.class.startsWith('相同')) { n[r.give ? 'given' : 'own']++; n[r.product.verdict]++; n.kinds.add(r.kind) }
	m.set(c, n)
}
const all = [...m].map(([c, n]) => ({ c, ...n, both: n.own + n.given })).sort((a, b) => a.c < b.c ? -1 : 1), line = x => `${String(x.both).padStart(5)} ｜${String(x.own).padStart(5)} ｜${String(x.holds).padStart(5)} ｜${String(x.fails).padStart(5)} ｜${String(x.kinds.size).padStart(3)} ｜${String(x.seen).padStart(5)}  ${x.c}`, head = '兩邊都有結論｜其中不交範圍｜成立｜不成立｜出現在幾種主張｜用到的份數  寫法'
const enough = all.filter(x => x.both >= 10), few = enough.filter(x => x.both <= 40)
console.log(`${rows.length} 份，兩邊結論相同 ${rows.filter(r => r.class.startsWith('相同')).length}，結論相反 ${rows.filter(r => r.class.startsWith('相反')).length}\n\n滿 10 份的 ${enough.length} 種（其中 10 到 40 份的 ${few.length} 種）\n${head}`)
for (const x of enough) console.log(line(x) + (x.both <= 40 ? '（少）' : ''))
console.log(`\n不夠 10 份的 ${all.length - enough.length} 種\n${head}`)
for (const x of all) if (x.both < 10) console.log(line(x))
