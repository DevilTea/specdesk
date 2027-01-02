// 隨機規格換成 4a 寫得出來、產品收的寫法。兩邊問的都是換完的這一份，所以這裡換了意思也不會讓兩邊不同，只會少比到一些寫法。
// - 保證（mustRun）拿掉；`outside: increasing`（現在）改成 `fixed`：4b 才有（D570 (10)）。
// - 布林的值當條件用時寫成「等於 true」、布林的 effect 寫成 if、整份移除寫出永遠成立的 where：產品只收這種寫法。
const obj = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const BOOL = v => ({ literal: { type: 'boolean', value: v } }), TRUE = BOOL(true), yes = x => ({ op: 'eq', args: [x, TRUE] }), ALWAYS = yes(TRUE)
const CONDITION = new Set(['holds', 'where', 'condition', 'predicate', 'assert', 'when', 'after', 'never', 'until', 'assume'])
/** 條件的位置。 */
function conditions(x, here = false) {
	if (Array.isArray(x)) return x.map(y => conditions(y, here))
	if (!obj(x)) return x
	if (here && ('noun' in x || 'field' in x || 'literal' in x || 'formula' in x)) return yes(x)
	return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, conditions(v, CONDITION.has(k) || k === 'args' && ['all', 'any', 'not'].includes(x.op))]))
}
const TRUTHS = new Set(['all', 'any', 'not', 'eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'isPresent', 'exists', 'forall', 'contains', 'in'])
/** 值的位置放了條件。 */
const value = x => obj(x) && (TRUTHS.has(x.op) || x.state || x.happens || x.predicate) ? { op: 'if', condition: x, then: TRUE, else: BOOL(false) } : x
const entry = x => {
	if (!obj(x) || !x.edit) return value(x)
	const { remove, change, add } = x.edit
	return { edit: { ...(remove ? { remove: { ...remove, where: remove.where ?? ALWAYS } } : {}), ...(change ? { change: { ...change, where: change.where ?? ALWAYS, set: Object.fromEntries(Object.entries(change.set).map(([k, v]) => [k, value(v)])) } } : {}), ...(add ? { add: add.map(row => row.record ? { record: Object.fromEntries(Object.entries(row.record).map(([k, v]) => [k, value(v)])) } : row) } : {}) } }
}
/** 沿 Predicate、公式和 `definedBy` 讀到的每一個節點。 */
function reads(batch, root) {
	const defs = {}, nouns = {}, seen = new Set(), out = []
	for (const { kind, data } of batch) { if (kind === 'noun') nouns[data.key] = data; for (const k of ['predicates', 'formulas']) for (const [key, v] of Object.entries(data.expression?.[k] ?? {})) defs[key] = v }
	const go = x => { if (Array.isArray(x)) return x.forEach(go); if (!obj(x)) return; out.push(x); for (const key of [x.predicate, x.formula, nouns[x.noun]?.definedBy?.predicate, nouns[x.noun]?.definedBy?.formula]) if (typeof key === 'string' && defs[key] && !seen.has(key)) { seen.add(key); go(defs[key]) } Object.values(x).forEach(go) }
	go(root)
	return out
}
/**
 * 產品的 enum 各自宣告就是不同的型別，不能互相比。值相同的幾個名詞（參數、挑的值、`for`，沒有存下來的）併成一個，清單的欄位沿用它的型別；
 * 一個操作或 `for` 同時用到兩個的併不了，照原樣（產品會說型別不合）。
 */
function oneEnum(batch) {
	const items = k => batch.filter(x => x.kind === k).map(x => x.data), stored = new Set(items('operation').flatMap(o => o.outcomes.flatMap(q => q.changes ?? []))), groups = new Map()
	const ids = new Set(items('noun').flatMap(d => d.per?.noun ?? []).concat(items('lifecycle').flatMap(d => d.per?.noun ?? [])))
	for (const d of items('noun')) if (d.type.type === 'enum' && d.initial === undefined && !d.outside && !d.definedBy && !stored.has(d.key) && !ids.has(d.key)) { const k = JSON.stringify(d.type); groups.set(k, [...groups.get(k) ?? [], d.key]) }
	const to = new Map(), sets = [...items('operation').flatMap(o => o.outcomes.map(q => [...o.params ?? [], ...(q.choices ?? []).map(c => c.noun)])), ...items('rule').flatMap(d => Object.values(d.expression?.claims ?? {}).map(c => c.for ?? []))]
	for (const g of groups.values()) if (g.length > 1 && !sets.some(s => g.filter(k => s.includes(k)).length > 1)) for (const k of g.slice(1)) to.set(k, g[0])
	const swap = (x, k0) => Array.isArray(x) ? x.map(y => typeof y === 'string' && ['params', 'inputs', 'for'].includes(k0) ? to.get(y) ?? y : swap(y)) : !obj(x) ? x : Object.fromEntries(Object.entries(x).map(([k, v]) => [['with', 'when'].includes(k0) ? to.get(k) ?? k : k, k === 'noun' && typeof v === 'string' ? to.get(v) ?? v : swap(v, k)]))
	const out = swap(batch.filter(x => !(x.kind === 'noun' && to.has(x.data.key))))
	const first = new Map(out.filter(x => x.kind === 'noun' && x.data.type.type === 'enum' && !x.data.type.optional).reverse().map(x => [x.data.type.values.join(), x.data.key]))
	for (const { kind, data: d } of out) if (kind === 'noun' && d.type.type === 'list') for (const [k, y] of Object.entries(d.type.fields)) if (y.type === 'enum' && first.has(y.values.join())) d.type.fields[k] = { noun: first.get(y.values.join()), ...(y.optional ? { optional: true } : {}) }
	return out
}
/** 產品寫入時擋掉、換掉之後意思不變或兩邊一樣的。 */
function legal(batch) {
	const items = k => batch.filter(x => x.kind === k).map(x => x.data), fired = {}, enums = new Map(), nouns = Object.fromEntries(items('noun').map(d => [d.key, d]))
	/* 同一個事件在一個結果裡列兩次 */
	for (const o of items('operation')) for (const q of o.outcomes) if (q.events) q.events = q.events.filter((e, i) => q.events.findIndex(z => z.lifecycleId === e.lifecycleId && z.event === e.event) === i)
	for (const o of items('operation')) for (const q of o.outcomes) for (const e of q.events ?? []) { (fired[e.lifecycleId + '.' + e.event] ??= new Set()).add(o.key); (fired[o.key] ??= new Set()).add(e.lifecycleId) }
	/* 名詞的型別是 ref：寫成識別欄位的型別（少掉「在那份清單裡」） */
	for (const d of items('noun')) if (d.type.type === 'ref') { const l = nouns[d.type.list].type; d.type = { ...l.fields[l.identity], ...(d.type.optional ? { optional: true } : {}) } }
	batch = oneEnum(batch)
	/* 沒有操作會改的名詞不寫屬於誰 */
	const changing = new Set(batch.filter(x => x.kind === 'operation').flatMap(x => x.data.outcomes.flatMap(q => q.changes ?? [])))
	for (const { kind, data: d } of batch) if (kind === 'noun' && d.per && !d.outside && !changing.has(d.key)) delete d.per
	for (const { data: d } of batch.filter(x => x.kind === 'rule')) if (d.anchors) d.anchors = d.anchors.filter(a => a.event ? /* 操作觸發的事件不看環境的條件（17 章 §1.3） */ !fired[a.lifecycleId + '.' + a.event] : /* 條件讀到這個操作會改的狀態，產品擋掉：不要這個條件 */ !(a.predicate && ['condition', 'permission'].includes(a.kind) && reads(batch, { predicate: a.predicate }).some(x => fired[a.operationId]?.has(x.state?.lifecycleId))))
	return batch
}
/** `as: 'written'` 不換產品會擋的寫法，只拿掉 4b 的；真實的規格用，產品的測試也不看那些錯。 */
export function to4a(batch, as) {
	return (as === 'written' ? structuredClone(batch) : legal(structuredClone(batch))).flatMap(({ kind, data }) => {
		if (kind === 'noun') return [{ kind, data: data.outside === 'increasing' ? { ...data, outside: 'fixed' } : data }]
		if (kind !== 'rule') return [{ kind, data }]
		const anchors = data.anchors?.filter(a => a.kind !== 'mustRun'), { effects, ...rest } = data.expression ?? {}
		if (data.anchors && anchors.length === 0 && !data.expression?.predicates && !data.expression?.formulas && !data.decisionTable) return []
		const expression = data.expression && { ...conditions(rest), ...(effects ? { effects: conditions(effects).map(({ outcome, set }) => ({ outcome, set: Object.fromEntries(Object.entries(set).map(([k, v]) => [k, entry(v)])) })) } : {}) }
		return [{ kind, data: { ...data, ...(anchors ? { anchors } : {}), ...(expression ? { expression } : {}) } }]
	})
}
