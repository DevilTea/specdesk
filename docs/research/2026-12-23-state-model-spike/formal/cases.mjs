// 第 1 步：用答案已經知道的規格確認轉換沒有改變意思。`compare/cases/` 的規格和 31 條真實的主張。
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { both } from './both.mjs'
import { world } from './product.mjs'
import { to4a } from './spec.mjs'
const line = (n, r) => console.log(n.padEnd(30), r.class, '｜', r.why ?? '', r.product?.verdict ?? '', JSON.stringify(r.product?.reasons?.map(x => x.code) ?? r.product?.limits ?? ''), '｜', r.oracle?.verdict ?? '', JSON.stringify(r.oracle?.limits ?? ''), r.oracle?.verdict === 'unfinished' ? r.oracle.reason.slice(0, 100) : '', r.level ?? '', r.oracle ? `驗算 ${r.oracle.ms} ms、${r.oracle.states ?? '?'} 個狀態` : '')
/** 主張的名稱改成產品收的寫法（小寫開頭）。 */
const named = batch => batch.map(x => x.data.expression?.claims ? { ...x, data: { ...x.data, expression: { ...x.data.expression, claims: Object.fromEntries(Object.entries(x.data.expression.claims).map(([k, v]) => [k.toLowerCase(), v])) } } } : x)
/** `eventually` 的主張拿掉。 */
const only4a = batch => batch.map(x => x.data.expression?.claims ? { ...x, data: { ...x.data, expression: { ...x.data.expression, claims: Object.fromEntries(Object.entries(x.data.expression.claims).filter(([, v]) => v.kind !== 'eventually')) } } } : x)
const camel = s => s.replace(/_(\w)/gu, (_, c) => c.toUpperCase())
/** Predicate、公式的名稱也是。 */
const names = x => Array.isArray(x) ? x.map(names) : x !== null && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, v]) => [camel(k), ['predicate', 'formula'].includes(k) && typeof v === 'string' ? camel(v) : k === 'inputs' && Array.isArray(v) ? v.map(camel) : names(v)])) : x
const dir = join(import.meta.dirname, '../compare/cases'), only = process.argv[2]
if (only !== 'real') for (const f of readdirSync(dir)) {
	const b = JSON.parse(readFileSync(join(dir, f), 'utf8')), c = b.findLast(x => x.data.expression?.claims).data.expression.claims, key = Object.keys(c)[0]
	if (c[key].kind === 'eventually') { console.log(f.padEnd(30), '4b 才有：eventually'); continue }
	line(f, await both(to4a(b), { key }))
}
if (only !== 'cases' && existsSync(process.argv[3] ?? '')) for (const l of readFileSync(process.argv[3], 'utf8').trim().split('\n')) {
	const { name, batch, claim } = JSON.parse(l)
	/* 第三個參數：只跑這幾條，例如 B2,C4 */
	if (process.argv[4] && !process.argv[4].split(',').includes(claim)) continue
	const own = batch.findLast(x => x.data.expression?.claims).data.expression.claims[claim]
	if (own.kind === 'eventually' || name.includes(' G')) { console.log(name.padEnd(30), '4b 才有'); continue }
	const b = to4a(names(only4a(named(batch))), 'written'), space = await world(b)
	line(name, await both(b, { key: claim.toLowerCase(), space, written: true }))
}
process.exit(0)
