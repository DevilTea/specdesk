// 用法：node lib/fold.mjs <model.json> <member> [hide=a:b,c:d] [--abstract <abstract.model.json>] [--out <folded.json>]
// 折疊視圖（原則 2）：把合成模型的可達轉換投影到一個成員上，hide 把細狀態併進粗狀態；
// 輸出折疊後的邊（粗狀態 --公開事件--> 粗狀態）和 mermaid 圖；有 --abstract 時比對另一份手寫的抽象模型。
// merifold 沒有這個功能（compareBehavior 只比相等，不能隱藏事件，也沒有模擬關係）。
import { readFileSync, writeFileSync } from 'node:fs'
import { compareBehavior, define, getReachableTransitions } from '@deviltea/merifold'
const args = process.argv.slice(2)
const [file, member] = args
const hide = Object.fromEntries((args.find(a => a.startsWith('hide='))?.slice(5) ?? '').split(',').filter(Boolean).map(p => p.split(':')))
const opt = n => args.includes(n) ? args[args.indexOf(n) + 1] : null
const config = JSON.parse(readFileSync(file, 'utf8'))
const def = define(config)
const f = s => hide[s] ?? s
const edges = new Map()
for (const { transition: t } of getReachableTransitions(def)) {
	const a = f(t.source[member]), b = f(t.target[member])
	if (a === b) continue
	const k = `${a} --> ${b}`
	edges.set(k, new Set([...(edges.get(k) ?? []), t.event]))
}
console.log(`# 折疊：${file} 投影到成員 ${member}` + (Object.keys(hide).length ? `，併入 ${JSON.stringify(hide)}` : ''))
console.log('```mermaid\nstateDiagram-v2')
for (const [k, ev] of edges) console.log(`  ${k}: ${[...ev].join(' / ')}`)
console.log('```')
// 非決定性：同一個粗狀態、同一個事件，折疊後到不同的粗狀態
const byKey = new Map()
for (const [k, ev] of edges) for (const e of ev) { const [a, b] = k.split(' --> '); const kk = `${a}|${e}`; byKey.set(kk, new Set([...(byKey.get(kk) ?? []), b])) }
for (const [kk, tg] of byKey) if (tg.size > 1) console.log(`NONDETERMINISTIC  ${kk} → ${[...tg].join(', ')}（折疊後看不出差別，需要成為抽象層的狀態或事件）`)
const abs = opt('--abstract')
if (abs) {
	const a = JSON.parse(readFileSync(abs, 'utf8'))
	const aEdges = new Set(Object.entries(a.states).flatMap(([s, d]) => Object.values(d.on ?? {}).filter(t => t !== s).map(t => `${s} --> ${t}`)))
	const fEdges = new Set(edges.keys())
	const aStates = new Set(Object.keys(a.states)), fStates = new Set([...edges.keys()].flatMap(k => k.split(' --> ')))
	console.log(`\n對照 ${abs}：`)
	console.log(`  抽象有、折疊沒有的狀態：${[...aStates].filter(s => !fStates.has(s)).join(', ') || '—'}`)
	console.log(`  折疊有、抽象沒有的狀態：${[...fStates].filter(s => !aStates.has(s)).join(', ') || '—'}`)
	console.log(`  抽象有、細化後不可能的邊：${[...aEdges].filter(e => !fEdges.has(e)).join(' ; ') || '—'}`)
	console.log(`  細化後出現、抽象沒有的邊：${[...fEdges].filter(e => !aEdges.has(e)).join(' ; ') || '—'}`)
	const r = compareBehavior(define(a), def)
	console.log(`  merifold compareBehavior(abstract, refined) → status=${r.status}` + (r.reason ? ` reason=${r.reason}` : ''))
}
if (opt('--out')) writeFileSync(opt('--out'), JSON.stringify({ member, hide, edges: [...edges].map(([k, ev]) => ({ edge: k, events: [...ev] })) }, null, '\t'))
