// 換了 commit 之後抽樣重跑，答案有沒有變：same.mjs <舊的 jsonl…> -- <新的 jsonl…>。比兩邊的結論、限定和沒有查完的原因；用完預算的另外算，時間不同本來就可能不一樣。
import { readFileSync } from 'node:fs'
const cut = process.argv.indexOf('--'), load = fs => new Map(fs.flatMap(f => readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l))).map(r => [r.id, r]))
const old = load(process.argv.slice(2, cut)), now = load(process.argv.slice(cut + 1)), key = r => JSON.stringify([r.class, r.product?.verdict, [...new Set(r.product?.reasons?.map(x => x.code))], r.product?.limits, r.oracle?.verdict, r.oracle?.limits])
const budget = r => r.class.includes('預算') || r.product?.reasons?.some(x => x.code === 'budget') || r.oracle?.complete === false
let same = 0, both = 0; const odd = []
for (const [id, r] of now) { const o = old.get(id); if (!o) continue; if (o.class.startsWith('相同')) both++; key(o) === key(r) ? same++ : odd.push(`${id} ${budget(o) || budget(r) ? '（和預算有關）' : ''} ${key(o)} → ${key(r)}`) }
console.log(`重跑 ${now.size} 份（其中兩邊都有結論 ${both}），答案相同 ${same}，不同 ${odd.length}`)
for (const x of odd) console.log('  ' + x)
