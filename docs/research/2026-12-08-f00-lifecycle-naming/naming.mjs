// F-00 §4 的證據：Lifecycle 編譯成 bedrock/lifecycle 的 Config 時，名稱用元素的 key 或用 ID 衍生的名稱，分析結果差在哪裡；
// 只改一個 key 時（D323 的改名）衍生路徑會不會變。
//
// 用法（repo 根目錄，先 pnpm install 和 pnpm run build:packages）：
//   node docs/research/2026-12-08-f00-lifecycle-naming/naming.mjs tests/fixtures/lifecycles/slice-a-final.json
// 輸入是 tests/fixtures/lifecycles/ 的 fixture（11 §7.2 的舊格式，model 是 Config）。改名照模型的結構逐一替換，所以只差名稱。
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = process.env.SPECDESK_ROOT ?? process.cwd()
const L = await import(pathToFileURL(join(root, 'packages/bedrock/dist/lifecycle/index.mjs')).href)
const { defineLifecycle, generateTestPlan, verifyLifecycleAssertions, getReachableStateCount } = L

const file = process.argv[2]
const fixture = JSON.parse(readFileSync(file, 'utf8'))
const model = fixture.data.model

function renamer(kind, f) {
	const m = new Map()
	return { m, get: (n) => { if (!m.has(n)) m.set(n, f(kind, n)); return m.get(n) } }
}

function renameConfig(config, f) {
	const maps = {}
	const r = kind => (maps[kind] ??= renamer(kind, f))
	function decl(c) {
		const out = { kind: c.kind, id: r('decl').get(c.id) }
		if (c.kind === 'fsm') {
			out.initial = r('state:' + c.id).get(c.initial)
			out.states = {}
			for (const [s, st] of Object.entries(c.states)) {
				const ns = {}
				if (st.type) ns.type = st.type
				if (st.on) {
					ns.on = {}
					for (const [e, t] of Object.entries(st.on)) ns.on[r('ev:' + c.id).get(e)] = r('state:' + c.id).get(t)
				}
				out.states[r('state:' + c.id).get(s)] = ns
			}
			if (c.assertions) out.assertions = c.assertions
		}
		return out
	}
	if (config.kind === 'fsm') return { cfg: decl(config), maps }
	const out = { kind: 'composition', id: r('decl').get(config.id), defs: {}, members: {} }
	const memberDef = {}
	for (const [k, d] of Object.entries(config.defs)) out.defs[r('decl').get(k)] = decl(d)
	for (const [m, d] of Object.entries(config.members)) {
		out.members[r('member').get(m)] = r('decl').get(d)
		memberDef[m] = config.defs[d].id
	}
	out.events = {}
	for (const [e, ts] of Object.entries(config.events ?? {}))
		out.events[r('pub').get(e)] = ts.map(t => ({ member: r('member').get(t.member), event: r('ev:' + memberDef[t.member]).get(t.event) }))
	if (config.finalMembers) out.finalMembers = config.finalMembers.map(m => r('member').get(m))
	const pred = (p) => {
		if (!p || typeof p !== 'object') return p
		const q = { kind: p.kind }
		if (p.member !== undefined) q.member = r('member').get(p.member)
		if (p.is !== undefined) q.is = r('state:' + memberDef[p.member]).get(p.is)
		if (p.event !== undefined) q.event = r('pub').get(p.event)
		if (p.name !== undefined) q.name = r('obs').get(p.name)
		if (p.of !== undefined) q.of = Array.isArray(p.of) ? p.of.map(pred) : pred(p.of)
		if (p.if !== undefined) { q.if = pred(p.if); q.then = pred(p.then) }
		return q
	}
	if (config.observables) {
		out.observables = {}
		for (const [o, p] of Object.entries(config.observables)) out.observables[r('obs').get(o)] = pred(p)
	}
	if (config.assertions) {
		out.assertions = {}
		for (const [a, as] of Object.entries(config.assertions)) {
			const q = { kind: as.kind }
			if (as.event) q.event = r('pub').get(as.event)
			if (as.when) q.when = pred(as.when)
			q.assert = pred(as.assert)
			if (as.within !== undefined) q.within = as.within
			out.assertions[r('asr').get(a)] = q
		}
	}
	if (config.routes) out.routes = config.routes
	if (config.emits) out.emits = config.emits
	return { cfg: out, maps }
}

const idName = (kind, n) => 'x' + createHash('sha256').update(kind + '\0' + n).digest('hex').slice(0, 32)
const identity = (kind, n) => n

function analyze(cfg) {
	const def = defineLifecycle(cfg)
	if (!def.valid) throw new Error(JSON.stringify(def.diagnostics.slice(0, 3)))
	const plan = generateTestPlan(def, { coverage: { kind: 'effects' } })
	const asr = verifyLifecycleAssertions(def)
	return { def, plan, asr, count: getReachableStateCount(def) }
}

const allCases = plan => plan.scopes.flatMap(scope => scope.cases).filter(c => c.events.length > 0 && c.disabled === undefined)
const paths = (plan, back) => allCases(plan).map(c => c.events.map(e => back ? back.get(e) : e).join(' '))

const base = analyze(renameConfig(model, identity).cfg)
const { cfg: idCfg, maps } = renameConfig(model, idName)
const ided = analyze(idCfg)
const pubBack = new Map([...(maps.pub?.m ?? new Map())].map(([k, v]) => [v, k]))
const p0 = paths(base.plan)
const p1 = paths(ided.plan, pubBack.size ? pubBack : undefined)
const set0 = new Set(p0)
const set1 = new Set(p1)
console.log('model', file.split('/').pop())
console.log('reachable', String(base.count), String(ided.count))
console.log('cases', allCases(base.plan).length, allCases(ided.plan).length)
const asrBack = new Map([...(maps.asr?.m ?? new Map())].map(([k, v]) => [v, k]))
const byName = (asr, back) => JSON.stringify(Object.fromEntries(asr.results.map(r => [back ? back.get(r.path.at(-1)) : r.path.at(-1), r.status]).sort()))
console.log('assertion verdicts', byName(base.asr), '| id names same (by assertion):', byName(base.asr) === byName(ided.asr, asrBack))
console.log('dead ends / warnings', base.def.diagnostics.filter(d => d.severity === 'warning').map(d => d.code).join(','), '|', ided.def.diagnostics.filter(d => d.severity === 'warning').map(d => d.code).join(','))
console.log('paths only with key names:', p0.filter(p => !set1.has(p)).length, 'paths only with id names:', p1.filter(p => !set0.has(p)).length, 'same order:', JSON.stringify(p0) === JSON.stringify(p1))
for (const p of p0.filter(p => !set1.has(p)).slice(0, 3)) console.log('  key :', p)
for (const p of p1.filter(p => !set0.has(p)).slice(0, 3)) console.log('  id  :', p)

function single(pick, back) {
	const result = analyze(renameConfig(model, pick).cfg)
	const p = paths(result.plan).map(x => x.split(' ').map(back).join(' '))
	const s = new Set(p)
	return { cases: allCases(result.plan).length, changed: p0.filter(x => !s.has(x)).length, sameOrder: JSON.stringify(p0) === JSON.stringify(p) }
}
if (model.kind === 'composition') {
	console.log('rename event write→zzWrite', JSON.stringify(single((k, n) => (k === 'pub' && n === 'write') ? 'zzWrite' : n, e => e === 'zzWrite' ? 'write' : e)))
	console.log('rename event abandon→aaAbandon', JSON.stringify(single((k, n) => (k === 'pub' && n === 'abandon') ? 'aaAbandon' : n, e => e === 'aaAbandon' ? 'abandon' : e)))
	console.log('rename event merge→aMerge', JSON.stringify(single((k, n) => (k === 'pub' && n === 'merge') ? 'aMerge' : n, e => e === 'aMerge' ? 'merge' : e)))
	console.log('rename state unsatisfied→aUnsat', JSON.stringify(single((k, n) => (k.startsWith('state:') && n === 'unsatisfied') ? 'aUnsat' : n, e => e)))
	console.log('rename member sync→zSync', JSON.stringify(single((k, n) => (k === 'member' && n === 'sync') ? 'zSync' : n, e => e)))
	console.log('rename event targetAdvancedConflict→aTargetAdvancedConflict', JSON.stringify(single((k, n) => (k === 'pub' && n === 'targetAdvancedConflict') ? 'aTargetAdvancedConflict' : n, e => e === 'aTargetAdvancedConflict' ? 'targetAdvancedConflict' : e)))
	console.log('rename event changeTargetConflict→zChangeTargetConflict', JSON.stringify(single((k, n) => (k === 'pub' && n === 'changeTargetConflict') ? 'zChangeTargetConflict' : n, e => e === 'zChangeTargetConflict' ? 'changeTargetConflict' : e)))
}
