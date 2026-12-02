// 用法：node lib/trivial.mjs <model.json>...
// 整合層的示範 lint：擋掉「空的狀態機」——沒有任何會改變狀態的轉換的模型（原則 4）。merifold 的 define() 不擋。
import { readFileSync } from 'node:fs'
import { define, getReachableStateCount, getReachableTransitions } from '@deviltea/merifold'
for (const f of process.argv.slice(2)) {
	const def = define(JSON.parse(readFileSync(f, 'utf8')))
	if (!def.valid) { console.log(`${f}: invalid`); continue }
	const changing = [...getReachableTransitions(def)].filter(({ transition: t }) => JSON.stringify(t.source) !== JSON.stringify(t.target)).length
	const n = getReachableStateCount(def)
	console.log(`${f}: 可達狀態 ${n}，會改變狀態的轉換 ${changing}，define 診斷 ${def.diagnostics.map(d => d.code).join(',') || '無'} → ${changing === 0 ? 'TRIVIAL：不該是 Lifecycle，改寫成 Contract／Clause' : 'ok'}`)
}
