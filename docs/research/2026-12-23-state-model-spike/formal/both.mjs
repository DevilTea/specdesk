// 兩邊各問一次，答案寫成同一種格式，再分類。
import { truth } from '../oracle/oracle.mjs'
import { ask, world } from './product.mjs'

/** 狀態數預設不給，用驗算自己的：給太大時它先把記憶體用完，反而沒有結論（B2）。 */
export const LIMITS = { maxTime: +(process.env.PRODUCT_MS ?? 5000), maxMs: +(process.env.ORACLE_MS ?? 5000), maxStates: process.env.ORACLE_STATES ? +process.env.ORACLE_STATES : undefined }
/** 產品的限定，換成驗算的說法。 */
const KIND = { rows: 'size', subjects: 'subjects', number: 'max', values: 'values', setting: 'setting', start: 'start', treated_as_endless: 'assumes', names_apart: 'ids' }

/** `give`：把產品的引擎每份清單放幾筆、主體放幾個交給驗算（它的答案裡只有這兩種；上下限和試過的數字沒有，交不了）。 */
export async function both(batch, { give = false, key = 'c', space, written = false } = {}) {
	const s = space ?? await world(batch)
	if (s.refused) return { class: '寫不進去', why: s.refused.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, '…').slice(0, 300) }
	let p
	try { p = ask(s, key, { maxTime: LIMITS.maxTime, ...(written ? { invalid: new Set() } : {}) }) } catch (e) { p = { verdict: '丟出', why: e.stack.split('\n').slice(0, 4).join(' | ') } }
	const invalid = p.reasons?.some(r => r.code === 'spec_invalid')
	if (invalid) return { class: '規格有錯', product: brief(p), why: [...new Set([...s.errors.of(s.rule, s.claims.get(key).id).values()].flat().map(d => d.code))].join() }
	const rows = Object.entries(p.rows ?? {}), lists = new Map(batch.filter(x => x.kind === 'noun' && x.data.type.type === 'list').map(x => [x.data.key, 1])), size = Object.fromEntries(rows.filter(([k]) => lists.has(k))), many = Math.max(0, ...rows.filter(([k]) => !lists.has(k)).map(([, n]) => n))
	const range = give ? { ...(Object.keys(size).length ? { size } : {}), ...(many ? { subjects: many } : {}) } : {}
	const t = process.cpuUsage()
	let o
	try { globalThis.DEADLINE = undefined; o = truth(structuredClone(batch), key, {}, { maxMs: LIMITS.maxMs, ...(LIMITS.maxStates ? { maxStates: LIMITS.maxStates } : {}), ...range }) } catch (e) { o = { verdict: '丟出', reason: e.stack.split('\n').slice(0, 4).join(' | ') } }
	const u = process.cpuUsage(t), a = brief(p)
	const b = { verdict: o.verdict, reason: o.reason?.slice(0, 300), limits: o.limits, assumes: o.assumes, vacuous: o.vacuous, unborn: o.unborn?.length, complete: o.complete, chosen: o.chosen, states: o.states, cex: o.verdict === 'fails' ? o.cex : undefined, ms: Math.round((u.user + u.system) / 1000) }
	return { class: classify(a, b), level: level(a, b, batch.findLast(x => x.data.expression?.claims).data.expression.claims[key].kind), given: Object.keys(range), product: a, oracle: b }
}
const brief = p => ({ verdict: p.verdict, ...(p.why ? { why: p.why } : {}), ...(p.reasons ? { reasons: p.reasons } : {}), ...(p.limits ? { limits: [...new Set(p.limits.map(l => KIND[l.kind] ?? l.kind))], named: p.limits } : {}), vacuous: p.vacuous, excluded: p.excluded?.length, rows: p.rows, states: p.states, ms: p.ms, trace: p.verdict === 'fails' ? p.trace : undefined, asked: p.asked, constructs: p.constructs })

function classify({ verdict: a, reasons }, { verdict: b, complete }) {
	if (a === '丟出' || b === '丟出') return '丟出'
	const definite = v => v === 'holds' || v === 'fails'
	if (definite(a) && definite(b)) return a === b ? (a === 'holds' ? '相同：成立' : '相同：不成立') : `相反：引擎 ${a}，驗算 ${b}`
	if (definite(a)) return b === 'unfinished' ? (complete === false ? '驗算沒有確認：用完預算' : '驗算沒有確認：走完了，沒有結論') : `驗算說規格不對：${b}`
	if (definite(b)) return reasons.every(r => r.code === 'budget') ? '漏報：引擎用完預算' : '漏報'
	return b === 'unfinished' ? '都沒有查完' : reasons.some(r => r.code === 'owner_missing') && b === 'undeclared' ? '都說沒有寫屬於誰' : `引擎沒有查完，驗算說規格不對：${b}`
}
/**
 * 一邊標證明、另一邊列了限定。看得出原因、不算不同的三種另外標：引擎的「設定的值」（驗算沒有這一項，兩邊都只看寫出來的那個值）、
 * 驗算只列主體個數（計畫 §3.3）、走得到（附了走法，範圍多大都成立）。
 */
export function level(a, b, kind) {
	if (a.verdict !== 'holds' || b.verdict !== 'holds') return undefined
	const p = a.limits.filter(x => x !== 'setting'), o = [...b.limits ?? [], ...(b.assumes ?? []).length ? ['assumes'] : []]
	if ((p.length === 0) === (o.length === 0)) return undefined
	const why = kind === 'reachability' ? '走得到，有走法' : p.length === 0 && o.every(x => x === 'subjects') ? '驗算只列主體個數' : undefined
	return `${p.length === 0 ? '只有引擎標證明' : '只有驗算標證明'}${why ? `（有原因：${why}）` : ''}`
}
