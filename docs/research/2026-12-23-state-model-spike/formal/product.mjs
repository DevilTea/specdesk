// 產品的引擎回答一份規格：照產品的寫法寫進一個暫時的 Workspace（和使用者寫的走同一條路，包括寫入時的檢查），再問 `checkClaim`。
// 沒有對照過的寫法（17 章 §7）在這裡全部當成對照過，拿到引擎真正的答案。
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = '../../../../', S = `${ROOT}src/platform/`
const { checkClaim } = await import(`${S}semantic/state-model/check-claim.ts`), { constructsUsed } = await import(`${S}semantic/state-model/constructs.ts`), { relevantTo } = await import(`${S}semantic/state-model/relevant.ts`)
const { applySemanticBatch } = await import(`${S}semantic/batch.ts`), { ruleClaims } = await import(`${S}semantic/claim-format.ts`), { specErrors } = await import(`${S}semantic/claim-errors.ts`)
const { indexWorld, semanticIndexContributors, SEMANTIC_INDEX_CONTRIBUTORS } = await import(`${S}semantic/index-contributors.ts`), { SEMANTIC_COLLECTIONS, semanticCollections } = await import(`${S}semantic/collections.ts`)
const { buildDerivedIndex } = await import(`${S}derived-index/index.ts`), { engineSnapshot } = await import(`${S}derived-index/snapshot.ts`), { validateDerivedIndex } = await import(`${S}derived-index/validate.ts`)
const { PRODUCT_RESOURCE_COLLECTIONS } = await import(`${ROOT}src/product/workspace-collections.ts`), { PRODUCT_WORKSPACE_INDEX } = await import(`${ROOT}src/product/workspace-index.ts`)
const { makeStorageProject } = await import(`${ROOT}tests/support/storage-project.ts`), { keyViewOf } = await import(`${ROOT}tests/support/lifecycle-elements.ts`)

const INDEX = { ...PRODUCT_WORKSPACE_INDEX, contributors: [...semanticIndexContributors({ claims: true }), ...PRODUCT_WORKSPACE_INDEX.contributors.filter(x => !SEMANTIC_INDEX_CONTRIBUTORS.includes(x))] }
const COLLECTIONS = [...semanticCollections({ claims: true }), ...PRODUCT_RESOURCE_COLLECTIONS.filter(x => !SEMANTIC_COLLECTIONS.includes(x))]
const obj = x => x !== null && typeof x === 'object' && !Array.isArray(x), tmp = k => `tmp:${k}`

/** 同一份規格，產品的批次寫入。只換寫法：欄位和 enum 的值寫成陣列、指到資源的地方寫別名、狀態和結果的名稱照產品的規矩。 */
export function operationsOf(batch) {
	const items = k => batch.filter(x => x.kind === k).map(x => x.data), lives = new Set(items('lifecycle').map(d => d.key)), out = [], make = (kind, key, data) => out.push({ op: 'create', kind, alias: tmp(key), data })
	const type = t => t.noun ? t : t.type === 'list' ? { ...t, fields: Object.entries(t.fields).map(([key, own]) => ({ key, type: type(own) })) } : t.type === 'enum' ? { ...t, values: t.values.map(value => ({ value })) } : t
	const per = p => p === undefined || p === 'system' ? p : p.noun ? { nounId: tmp(p.noun) } : { lifecycleId: tmp(p.lifecycleId) }
	const expr = x => Array.isArray(x) ? x.map(expr) : !obj(x) ? x : Object.fromEntries(Object.entries(x).map(([k, v]) => [k, k === 'lifecycleId' && lives.has(v) ? tmp(v) : k === 'member' && typeof v === 'string' ? v.split('.') : expr(v)]))
	/* 有條件的事件要在 Lifecycle 上標出來 */
	const gated = items('rule').flatMap(d => (d.anchors ?? []).filter(a => a.event && a.kind === 'condition')), marked = key => { const view = structuredClone(keyViewOf(key)), gate = gated.filter(a => a.lifecycleId === key.model.id); for (const a of gate) view.machines[view.root].events[a.event] = { ...view.machines[view.root].events[a.event], condition: true }; return view }
	make('feature', 'f', { title: 'F', summary: 'S' })
	for (const d of items('noun')) make('noun', d.key, { key: d.key, title: `${d.key} 的名稱`, definition: `${d.key} 的定義。`, type: type(d.type), ...('initial' in d ? { initial: d.initial } : {}), ...(d.outside ? { outside: d.outside } : {}), ...(d.definedBy ? { definedBy: d.definedBy } : {}), ...(d.per ? { per: per(d.per) } : {}) })
	for (const { key, per: own, initial, states, product, ...rest } of items('lifecycle')) make('lifecycle', key, { ...(product ?? marked({ subject: { title: key, summary: `${key} 的狀態` }, model: rest.kind === 'composition' ? { ...bare(rest), id: key, defs: Object.fromEntries(Object.entries(rest.defs).map(([k, d]) => [k, { ...bare(d), id: k }])) } : { kind: 'fsm', id: key, initial, states } })), ...(own ? { per: per(own) } : {}) })
	for (const d of items('operation')) make('operation', d.key, { key: d.key, title: d.key, ...(d.params?.length ? { params: d.params } : {}), outcomes: d.outcomes.map(q => ({ ...expr(q), ...(q.events?.length ? {} : { events: undefined }), title: q.key, code: q.key.replace(/[A-Z]/gu, c => `_${c}`).toUpperCase(), ...(q.creates ? { creates: tmp(q.creates) } : {}) })) })
	let n = 0
	const rule = (data, key = `rule${n++}`) => make('rule', key, { parent: 'tmp:f', statement: `規則 ${key}。`, ...expr(data) })
	let claims
	for (const { anchors, expression: whole, decisionTable } of items('rule')) {
		const { claims: own, ...expression } = whole ?? {}
		if (own) claims = own
		for (const k of ['predicates', 'formulas', 'effects']) if (expression[k] && Object.keys(expression[k]).length === 0) delete expression[k]
		/* 公式的型別產品一定要寫，驗算的格式沒有；產生器寫的公式都是整數，不是的話產品會說型別不合 */
		if (expression.formulas) expression.formulas = Object.fromEntries(Object.entries(expression.formulas).map(([k, v]) => [k, { type: { type: 'integer' }, ...v }]))
		/* 環境事件的條件：產品不能在錨點上寫 Predicate，寫成一張表，Predicate 是 true 才產生事件（17 章 §8.1） */
		const gates = anchors?.filter(a => a.event && a.predicate) ?? [], others = anchors?.filter(a => !gates.includes(a))
		if (gates.length) for (const a of gates) { const key = `gate${n}`; rule({ anchors: [{ lifecycleId: a.lifecycleId, event: a.event, kind: 'condition' }], decisionTable: { key, inputs: [a.predicate], outputs: [{ key: 'pass', type: { type: 'boolean' } }], hitPolicy: 'unique', rules: [{ key: 'on', when: { [a.predicate]: true }, then: { pass: true } }, { key: 'off', when: { [a.predicate]: false }, then: { pass: false } }], guards: [{ event: a.event, output: 'pass', values: [true] }] } }) }
		if (Object.keys(expression).length || decisionTable || others?.length) rule({ ...(others?.length ? { anchors: others } : {}), ...(Object.keys(expression).length ? { expression } : {}), ...(decisionTable ? { decisionTable: { outputs: [{ key: 'result', type: { outcome: true } }], hitPolicy: 'unique', ...decisionTable, rules: decisionTable.rules.map((r, i) => ({ key: `r${i}`, ...r })) } } : {}) })
	}
	rule({ expression: { claims } }, 'claims')
	return JSON.parse(JSON.stringify(out))
}

const cleanup = []
let project
export const close = () => { for (const p of cleanup.splice(0)) rmSync(p, { recursive: true, force: true }) }
process.on('exit', close)

/** 合成的 Lifecycle 帶著產品給的編號，寫入時重新給。 */
function bare(x) { return Array.isArray(x) ? x.map(bare) : obj(x) ? Object.fromEntries(Object.entries(x).filter(([k, v]) => !(k === 'id' && /^[0-9a-f]{8}-/u.test(v))).map(([k, v]) => [k, bare(v)])) : x }

/** `{ refused }` 是寫不進去。 */
export async function world(batch) {
	project ??= await makeStorageProject(cleanup)
	for (const d of ['nouns', 'rules', 'features', 'lifecycles', 'operations']) rmSync(join(project.repo, '.specdesk/semantic', d), { recursive: true, force: true })
	const engine = project.open(project.repo, { collections: COLLECTIONS })
	let ids
	try { ids = (await applySemanticBatch(engine, { operations: operationsOf(batch), expectedRevisions: {} }, { claims: true })).aliases } catch (e) { return { refused: [...new Set((e.diagnostics ?? e.details?.diagnostics ?? []).map(d => `${d.code} ${d.message}`))].join('；') || e.stack } }
	const index = await engine.withReadLock(async () => buildDerivedIndex(engineSnapshot(engine), INDEX)), w = indexWorld(index), rule = ids['tmp:claims'], stored = ruleClaims(w.rules().find(x => x.id === rule).data.expression)
	const diagnostics = await validateDerivedIndex(index), errors = specErrors(index, diagnostics), names = new Map(Object.entries(ids).map(([a, id]) => [id, a.slice(4)]))
	for (const o of w.operations()) for (const q of o.outcomes) names.set(q.id, q.key)
	return { world: w, ids, names, rule, claims: new Map(stored.map(c => [c.key, c])), errors, diagnostics }
}

const plain = (names, x) => x instanceof Map ? Object.fromEntries([...x].map(([k, v]) => [names.get(k) ?? k, plain(names, v)])) : x instanceof Set ? [...x].map(v => plain(names, v)) : Array.isArray(x) ? x.map(v => plain(names, v)) : typeof x === 'bigint' ? String(x) : typeof x === 'symbol' ? '?' : obj(x) ? Object.fromEntries(Object.entries(x).map(([k, v]) => [names.get(k) ?? k, plain(names, v)])) : typeof x === 'string' ? x.split('/').map(p => names.get(p) ?? p).join('/') : x

/** 一條主張：`verdict` 是 `holds`、`fails`、`undecided`；`constructs` 是牽連到的寫法。 */
export function ask(space, key = 'c', options = {}) {
	const claim = space.claims.get(key), relevant = relevantTo(space.world, claim), constructs = [...constructsUsed(space.world, relevant, claim, space.rule).keys()], t = process.cpuUsage()
	const { engine = checkClaim, ...rest0 } = options, a = engine(space.world, claim, space.rule, { compared: new Set(constructs), invalid: new Set(space.errors.ids(space.rule, claim.id)), ...rest0 }), u = process.cpuUsage(t)
	const { status, ...rest } = a
	return { verdict: status, ...plain(space.names, rest), constructs, ms: Math.round((u.user + u.system) / 1000) }
}
