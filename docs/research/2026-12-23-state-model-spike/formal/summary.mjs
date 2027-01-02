// 印一段的結果：summary.mjs <jsonl…>。每一類的份數（交、不交分開），和不能算相同的每一份。
import { readFileSync } from 'node:fs'
import { level } from './both.mjs'
const rows = process.argv.slice(2).filter(f => f.endsWith('.jsonl')).flatMap(f => readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l)))
for (const r of rows) if (r.product && r.oracle) r.level = level(r.product, r.oracle, r.kind)
const table = (title, key, of = rows) => { const m = new Map(); for (const r of of) for (const k of [key(r)].flat()) { if (k === undefined) continue; const c = m.get(k) ?? [0, 0]; c[r.give ? 1 : 0]++; m.set(k, c) } console.log(`\n${title}（沒有交範圍｜交了）`); for (const [k, [a, b]] of [...m].sort((x, y) => y[1][0] + y[1][1] - x[1][0] - x[1][1])) console.log(`  ${String(a).padStart(5)} ｜${String(b).padStart(5)}  ${k}`) }
console.log(`${rows.length} 份`)
table('分類', r => r.class)
table('種類', r => r.kind)
/* 固定要逐份看的一欄：這些裡面引擎答錯也不會算成結論相反。REVIEWED 是看過的清單（一行一份：編號、對或錯、原因） */
const reviewed = new Map(process.env.REVIEWED ? readFileSync(process.env.REVIEWED, 'utf8').split('\n').map(l => l.match(/^([gsdx]\d+)\t(\S+)\t(.*)$/u)).filter(Boolean).map(m => [m[1], m[2]]) : [])
const onesided = rows.filter(r => r.class.startsWith('驗算沒有確認'))
table('只有引擎有結論，每一份都要看引擎對不對', r => `${r.product.verdict === 'holds' ? '引擎說成立' : '引擎說不成立'}，${r.class.includes('預算') ? '驗算用完預算' : '驗算走完了'}：${reviewed.get(r.id) ?? '還沒有看'}`, onesided)
table('限定的層級不同', r => r.level)
table('產品沒有查完的原因', r => r.product?.reasons && [...new Set(r.product.reasons.map(x => x.code))].join('、'))
table('寫不進去、規格有錯', r => ['寫不進去', '規格有錯', '工具丟出', '丟出'].includes(r.class) ? `${r.class}：${(r.why ?? r.product?.why ?? r.oracle?.reason ?? '').slice(0, 130)}` : undefined)
const odd = rows.filter(r => /^相反|丟出|漏報$|規格不對|走完了/u.test(r.class) || r.level && !r.level.includes('有原因'))
console.log(`\n要一份一份看的 ${odd.length} 份`)
if (process.env.LIST !== '0') for (const r of odd) console.log(`  ${r.id} ${r.kind} ${r.give ? '交' : '不交'} ${r.class}${r.level ? `（${r.level}：引擎 ${r.product.limits}；驗算 ${r.oracle.limits}${r.oracle.assumes?.length ? ` 假設 ${JSON.stringify(r.oracle.assumes)}` : ''}）` : ''} ${r.product?.reasons ? [...new Set(r.product.reasons.map(x => x.code))].join() : ''} ${r.oracle?.verdict === 'unfinished' ? r.oracle.reason?.slice(0, 80) : ''}`)
