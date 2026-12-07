// 用法：node lib/sync-cost.mjs
// 三個變更的同步成本：模型優先版要手改幾處、衍生物有多少跟著變；對照「同樣覆蓋率、全部手寫」的文字版要改幾處。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { analyzeTestPlanImpact, compareBehavior, define, generateTestPlan } from '@deviltea/merifold'

const clone = o => JSON.parse(JSON.stringify(o))
const read = f => JSON.parse(readFileSync(f, 'utf8'))
const finalModel = read('slice-a/07-final.model.json')
const finalRes = read('slice-a/08-lifecycle.resource.json')
const finalRules = read('slice-a/08-rules.json')

// JSON 葉節點層級的差異數（新增、刪除、修改各算一處）
const leaves = (o, p = '', out = new Map()) => { if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) leaves(v, `${p}/${k}`, out); else out.set(p, o); return out }
const jsonDiff = (a, b) => { const A = leaves(a), B = leaves(b); let n = 0; for (const [k, v] of A) if (!B.has(k) || B.get(k) !== v) n++; for (const k of B.keys()) if (!A.has(k)) n++; return n }
// 以「手改的單位」計：狀態、轉換、公開事件、assertion、observable、事件用語、狀態用語、Rule
const units = (m, r, ru) => {
	const u = new Set()
	for (const [d, f] of Object.entries(m.defs)) for (const [s, st] of Object.entries(f.states)) { u.add(`state:${d}/${s}`); for (const [e, t] of Object.entries(st.on ?? {})) u.add(`trans:${d}/${s}/${e}>${t}`) }
	for (const [e, ds] of Object.entries(m.events)) u.add(`event:${e}=${JSON.stringify(ds)}`)
	for (const [k, v] of Object.entries(m.assertions ?? {})) u.add(`assert:${k}=${JSON.stringify(v)}`)
	for (const [k, v] of Object.entries(m.observables ?? {})) u.add(`obs:${k}=${JSON.stringify(v)}`)
	for (const [k, v] of Object.entries(m.members)) u.add(`member:${k}=${v}`)
	for (const [k, v] of Object.entries(r.events)) u.add(`evmeta:${k}=${JSON.stringify(v)}`)
	for (const [k, v] of Object.entries(r.states)) u.add(`stmeta:${k}=${v}`)
	for (const x of ru.rules) { const y = { ...x }; if (!y.also?.length) delete y.also; u.add(`rule:${JSON.stringify(y)}`) }
	return u
}
// 每一類取「刪掉的」和「加上的」較大者：改一處算一處，不算兩處
const unitDiff = (a, b) => { const rem = {}, add = {}; for (const x of a) if (!b.has(x)) { const k = x.split(':')[0]; rem[k] = (rem[k] ?? 0) + 1 } for (const x of b) if (!a.has(x)) { const k = x.split(':')[0]; add[k] = (add[k] ?? 0) + 1 } const kind = {}; for (const k of new Set([...Object.keys(rem), ...Object.keys(add)])) kind[k] = Math.max(rem[k] ?? 0, add[k] ?? 0); return kind }
const scenarios = f => { const m = new Map(); for (const blk of f.split(/\n\n+/)) { const t = blk.match(/Scenario: (.*)/); if (t) m.set(blk.replace(/^\s*@.*\n/m, ''), true) } return m }
const pruneSidecar = (m, r, ru) => {
	const events = new Set(Object.keys(m.events)); const states = new Set(Object.entries(m.members).flatMap(([k, d]) => Object.keys(m.defs[d].states).map(s => `${k}=${s}`)))
	r = clone(r); ru = clone(ru)
	for (const k of Object.keys(r.events)) if (!events.has(k)) delete r.events[k]
	for (const k of Object.keys(r.states)) if (!states.has(k)) delete r.states[k]
	const ok = a => events.has(a) || states.has(a)
	ru.rules = ru.rules.filter(x => ok(x.anchor.event ?? x.anchor.state)).map(x => ({ ...x, also: (x.also ?? []).filter(ok) }))
	return [r, ru]
}

function measure(name, before, after, note) {
	const dir = `sync-cost/${name}`
	mkdirSync(dir, { recursive: true })
	const out = { change: name, note }
	const feat = {}
	for (const [tag, [m, r, ru]] of Object.entries({ before, after })) {
		writeFileSync(`${dir}/${tag}.model.json`, JSON.stringify(m, null, '\t'))
		writeFileSync(`${dir}/${tag}.resource.json`, JSON.stringify({ ...r, model: `${tag}.model.json` }, null, '\t'))
		writeFileSync(`${dir}/${tag}.rules.json`, JSON.stringify(ru, null, '\t'))
		execFileSync('node', ['lib/gherkin.mjs', `${dir}/${tag}.resource.json`, `${dir}/${tag}.rules.json`, `${dir}/${tag}`], { stdio: 'pipe' })
		feat[tag] = readFileSync(`${dir}/${tag}/generated.declared.feature`, 'utf8')
	}
	out.handEdits = unitDiff(units(...before), units(...after))
	out.handEditsTotal = Object.values(out.handEdits).reduce((a, b) => a + b, 0)
	out.jsonLeafDiff = { model: jsonDiff(before[0], after[0]), sidecar: jsonDiff(before[1], after[1]), rules: jsonDiff(before[2], after[2]) }
	const A = define(before[0]), B = define(after[0])
	const cb = compareBehavior(A, B)
	out.compareBehavior = { status: cb.status, reason: cb.reason, witnessPath: cb.difference?.events ?? cb.path ?? cb.witness?.events ?? null, keys: Object.keys(cb), interfaces: cb.interfaces }
	const plan = generateTestPlan(A, { compact: true })
	const imp = analyzeTestPlanImpact(A, B, plan)
	out.testPlanImpact = { status: imp.status, reason: imp.reason, cases: plan.planned.cases, unchanged: imp.unchanged?.length ?? imp.unchanged, changed: imp.changed?.length, notAnalyzed: imp.notAnalyzed?.length ?? imp.notAnalyzed }
	const sa = scenarios(feat.before), sb = scenarios(feat.after)
	out.derivedScenarios = { before: sa.size, after: sb.size, removedOrChanged: [...sa.keys()].filter(k => !sb.has(k)).length, addedOrChanged: [...sb.keys()].filter(k => !sa.has(k)).length }
	const lines = f => f.split('\n')
	const la = new Set(lines(feat.before)), lb = lines(feat.after)
	out.derivedFeatureLinesChanged = lb.filter(l => !la.has(l)).length
	console.log(JSON.stringify(out, null, 1))
	return out
}

const results = []
// C1：加上「結果不明 → 放棄」（D219）
{
	const m = read('slice-a/variants/pre-D219.model.json'); delete m.title
	const fm = clone(finalModel); delete fm.title
	results.push(measure('C1-add-abandon-while-unknown', [m, ...pruneSidecar(m, finalRes, finalRules)], [fm, finalRes, finalRules], 'D219'))
}
// C2：改名——mergeAttempt 的狀態 unknown 改成 outcomePending，中文用語「結果不明」改成「落地未定」
{
	const fm = clone(finalModel); delete fm.title
	const ren = s => s.replaceAll('"unknown"', '"outcomePending"').replaceAll('merge=unknown', 'merge=outcomePending').replaceAll('結果不明', '落地未定').replaceAll('"unknown":', '"outcomePending":')
	const m2 = JSON.parse(ren(JSON.stringify(fm))), r2 = JSON.parse(ren(JSON.stringify(finalRes))), ru2 = JSON.parse(ren(JSON.stringify(finalRules)))
	const o = measure('C2-rename-state', [fm, finalRes, finalRules], [m2, r2, ru2], '狀態改名（識別名稱和中文用語一起改）')
	const count = (s, w) => s.split(w).length - 1
	o.occurrences = {
		identifierInModel: count(JSON.stringify(fm), '"unknown"'),
		identifierInSidecarAndRules: count(JSON.stringify(finalRes) + JSON.stringify(finalRules), 'merge=unknown'),
		phraseInSidecar: count(JSON.stringify(finalRes), '結果不明'),
		phraseInRuleStatements: count(JSON.stringify(finalRules), '結果不明'),
		phraseInGeneratedFeatureBefore: count(readFileSync('sync-cost/C2-rename-state/before/generated.declared.feature', 'utf8'), '結果不明'),
	}
	console.log(JSON.stringify(o.occurrences))
	results.push(o)
}
// C3：加上一個影響順序的條件——「自稱已 merge」標記擋 merge（D216、D218）
{
	const fm = clone(finalModel); delete fm.title
	const m = clone(fm)
	delete m.defs.claim; delete m.members.claim
	delete m.events.unverifiedMergeTrailerSeen; delete m.events.claimCleared
	m.events.merge = m.events.merge.filter(d => d.member !== 'claim')
	delete m.assertions.claimedCannotMerge; delete m.assertions.claimCanBeLifted
	results.push(measure('C3-add-ordering-condition', [m, ...pruneSidecar(m, finalRes, finalRules)], [fm, finalRes, finalRules], 'D216、D218：新增一個會擋 merge 的旗標'))
}
// C4：加上一個純資料條件——寫入衝突中的資源要帶 expectedRevision（D230）
{
	const fm = clone(finalModel); delete fm.title
	const ru = clone(finalRules); ru.rules = ru.rules.filter(r => r.id !== 'R-conflict-write')
	results.push(measure('C4-add-data-condition', [fm, finalRes, ru], [fm, finalRes, finalRules], 'D230：只多一條 Rule'))
}
writeFileSync('sync-cost/results.json', JSON.stringify(results, null, '\t'))
