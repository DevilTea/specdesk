// 跑一段：segment.mjs <輸出的 jsonl> <組:從:到,…>。組是 g（compare/ 的產生器，編號照舊）、s（寫死的集合）、d（D566 的比較）、x（第 1 輪引擎答錯的三類）、m（放回去的錯抓不到、另外補的）。
// 編號除以 8 餘 4–7 的那一半把產品算的清單筆數和主體個數交給驗算，餘 0–3 的什麼都不交。已經在輸出檔裡的跳過，所以停了可以接著跑。
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { make } from '../compare/gen-subjects.mjs'
import { both } from './both.mjs'
import { KINDS, makeCompares, makeMissed, makeSets, makeWrong } from './gen-formal.mjs'
import { to4a } from './spec.mjs'
import { split } from './split.mjs'
/* `@<檔案> <第幾份> <共幾份>`：清單從檔案的最後一行讀，照 split.mjs 分。命令列參數太長（約 4,000 個字元以上）時，這台機器會直接把程序砍掉。 */
const [file, given, index, count] = process.argv.slice(2), wanted = given.startsWith('@') ? split(readFileSync(given.slice(1), 'utf8').trim().split('\n').at(-1), +count)[+index] : given
const had = new Set(existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l).id) : []), until = Date.now() + +(process.env.FOR_MS ?? 1e9)
let left = 0
/* 記憶體用完時整個程序會停，來不及寫：上次停在哪一份，記成記憶體用完，不再跑它 */
const doing = `${file}.doing`
if (existsSync(doing)) { const id = readFileSync(doing, 'utf8'); if (!had.has(id)) { had.add(id); appendFileSync(file, JSON.stringify({ id, kind: KINDS[+id.slice(1) % 4], give: Math.floor(+id.slice(1) / 4) % 2 === 1, class: '程序停掉：記憶體用完' }) + '\n') } rmSync(doing) }
for (const part of wanted.split(',')) {
	const [set, a, z] = part.split(':')
	for (let s = +a; s <= +z; s++) {
		const id = set + s
		if (had.has(id)) continue
		if (Date.now() > until) { left++; continue }
		const kind = KINDS[s % 4]
		writeFileSync(doing, id)
		let r
		try {
			const { batch, tags, kind: own } = set === 'g' ? make(s, kind) : set === 's' ? makeSets(s) : set === 'x' ? makeWrong(s) : set === 'm' ? makeMissed(s) : makeCompares(s)
			/* 種類和交不交的奇偶錯開，四種主張各有一半 */
			r = { ...(own ? { kind: own } : {}), give: Math.floor(s / 4) % 2 === 1, tags: [...tags], ...await both(to4a(batch), { give: Math.floor(s / 4) % 2 === 1 }) }
		} catch (e) { r = { class: '工具丟出', why: e.stack.split('\n').slice(0, 3).join(' | ') } }
		appendFileSync(file, JSON.stringify({ id, kind, ...r }) + '\n')
		rmSync(doing)
	}
}
console.log(left ? `時間到，還有 ${left} 份` : '跑完')
process.exit(0)
