// 放回一個一個的錯（mutants.mjs），看這批題目抓不抓得到：run.sh mutate.mjs <記錄檔 json> <驗算答案的 jsonl…>。
// 只重問引擎，驗算用之前的答案。沒有改的引擎和驗算有不同的先去掉，所以抓到的都是放回去的那個錯。每一個抓到 WANT 份（預設 10）就不再問它；停了再跑會接著。
// 抓到是指對照會標出來：結論相反，或只有引擎標證明。另外數引擎本來沒有查完、驗算也沒有結論，放回之後引擎卻有結論的（side）：對照只會列進「只有引擎有結論」，要逐份看才看得到。引擎本來就要 SLOW 毫秒以上的不問。ONLY 是只跑哪幾個；SHARD=0/2 是分兩份跑的第一份，記錄檔各用各的。
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { make } from '../compare/gen-subjects.mjs'
import { level } from './both.mjs'
import { KINDS, makeCompares, makeMissed, makeSets, makeWrong } from './gen-formal.mjs'
import { MUTANTS } from './mutants.mjs'
import { ask, world } from './product.mjs'
import { to4a } from './spec.mjs'
const LIMIT = { rows: 'size', subjects: 'subjects', number: 'max', values: 'values', setting: 'setting', start: 'start', treated_as_endless: 'assumes', names_apart: 'ids' }
/* 規格裡沒有這個寫法時，放回去的錯不會有差別，不用問 */
const NEED = { 0: /"source":"environment"/u, 1: /"whenExists"/u, 3: /"choices"/u, 4: /"events":\[\{[^\]]*\},\{/u, 5: /"creates"/u, 9: /"fresh":true/u, 18: /"happens"/u, 19: /"outside":"free"/u, 20: /"event":[^{}]*"kind":"condition"|"kind":"condition"[^{}]*"event"/u, 21: /"external":true|"event":/u, 22: /"fresh":true/u }, SLOW = +(process.env.SLOW ?? 200)
const [file, ...files] = process.argv.slice(2), want = +(process.env.WANT ?? 10), until = Date.now() + +(process.env.FOR_MS ?? 100000), definite = v => v === 'holds' || v === 'fails', only = process.env.ONLY?.split(',').map(Number)
const all = files.flatMap(f => readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l))).filter(r => r.oracle && (definite(r.oracle.verdict) || r.class === '都沒有查完') && r.product.ms <= SLOW && !r.class.startsWith('相反') && !r.level?.startsWith('只有引擎標證明'))
const order = r => (Number(r.id.slice(1)) * 7919 + r.id.charCodeAt(0)) % 10007, [part, parts] = (process.env.SHARD ?? '0/1').split('/').map(Number), rows = all.sort((a, b) => order(a) - order(b) || (a.id < b.id ? -1 : 1)).filter((_, i) => i % parts === part)
const log = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { next: 0, found: MUTANTS.map(() => ({ ran: 0, caught: [], lost: 0, side: [] })) }
const engines = new Map()
for (; log.next < rows.length && Date.now() < until; log.next++) {
	const open = MUTANTS.map((_, i) => i).filter(i => (!only || only.includes(i)) && log.found[i].caught.length < want)
	if (!open.length) break
	const r = rows[log.next], s = +r.id.slice(1), kind = KINDS[s % 4]
	const { batch } = r.id[0] === 'g' ? make(s, kind) : ({ s: makeSets, d: makeCompares, x: makeWrong, m: makeMissed })[r.id[0]](s), spec = to4a(batch), text = JSON.stringify(spec), asked = open.filter(i => NEED[i]?.test(text) ?? true)
	if (!asked.length) continue
	const space = await world(spec)
	for (const i of asked) {
		if (!engines.has(i)) engines.set(i, (await import(`../../../../src/platform/semantic/state-model/check-claim.ts?mutant=${i}`)).checkClaim)
		const item = log.found[i]
		item.ran++
		let p
		try { p = ask(space, 'c', { maxTime: 2000, engine: engines.get(i) }) } catch (e) { item.caught.push(`${r.id} 丟出：${e.message.slice(0, 60)}`); continue }
		const a = { verdict: p.verdict, limits: [...new Set((p.limits ?? []).map(l => LIMIT[l.kind] ?? l.kind))] }, lv = level(a, r.oracle, r.kind)
		if (!definite(r.oracle.verdict)) { if (definite(a.verdict)) item.side.push(`${r.id} ${a.verdict}`) }
		else if (definite(a.verdict) && a.verdict !== r.oracle.verdict) item.caught.push(`${r.id} 相反`)
		else if (lv?.startsWith('只有引擎標證明') && !lv.includes('有原因')) item.caught.push(`${r.id} 只有引擎標證明`)
		else if (!definite(a.verdict) && definite(r.product.verdict)) item.lost++
	}
	if (log.next % 20 === 0) writeFileSync(file, JSON.stringify(log))
}
writeFileSync(file, JSON.stringify(log))
console.log(`看到第 ${log.next}／${rows.length} 份`)
for (const [i, { ran, caught, lost, side }] of log.found.entries()) if (!only || only.includes(i)) console.log(`  ${String(i).padStart(2)} ${MUTANTS[i][0]} ${MUTANTS[i][1]}：問 ${ran} 份，抓到 ${caught.length}（${caught.slice(0, 4).join('；')}），只有引擎有結論的多 ${side.length}（${side.slice(0, 3).join('；')}），變成沒有結論 ${lost}`)
process.exit(log.next >= rows.length || log.found.every(x => x.caught.length >= want) ? 0 : 3)
