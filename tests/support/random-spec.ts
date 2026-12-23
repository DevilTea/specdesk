/* eslint-disable */
// 隨機的規格內容（只給對照用）：名詞（包括 `record`）、公式、Predicate、性質、決策表、Lifecycle、操作、例子表，互相引用，也有不合法和已刪除的。同一個種子得到同樣的內容。寫得很密、沒有型別，因為只
// 拿來產生資料；要看的是用它的測試。`generate` 產生一份，`mutate` 改一處。
export type R = { kind: string; id: string; deleted: boolean; data: any; file: string }
export function rng(seed: number) { let a = seed >>> 0; const next = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
	const n = (k: number) => Math.floor(next() * k); const chance = (p: number) => next() < p; const pick = <T>(xs: readonly T[]): T => xs[n(xs.length)]!; return { n, chance, pick } }
export type Rng = ReturnType<typeof rng>
const DIRS: Record<string, string> = { noun: 'nouns', rule: 'rules', feature: 'features', lifecycle: 'lifecycles', operation: 'operations', scenario: 'scenarios' }
export function generate(r: Rng): R[] {
	let counter = 0
	// 隨機的 ID：Rule 在檔名順序裡的位置和引用方向無關。
	const uid = () => { counter++; const hex = (k: number) => Array.from({ length: k }, () => r.n(16).toString(16)).join(''); return `0190${hex(4)}-${hex(4)}-7${hex(3)}-8${hex(3)}-${String(counter).padStart(12, '0')}` }
	const out: R[] = []
	const add = (kind: string, id: string, data: any) => { out.push({ kind, id, deleted: false, data, file: `semantic/${DIRS[kind]}/${id}.json` }); return id }
	const int = (v: number) => ({ literal: { type: 'integer', value: String(v) } })
	const bool = (v: boolean) => ({ literal: { type: 'boolean', value: v } })
	const text = (t: string) => [{ text: t }]
	const f1 = add('feature', uid(), { title: 'F', summary: 'S', rank: 'a0' }); const f2 = add('feature', uid(), { title: 'G', summary: 'S', rank: 'a1' })
	let nk = 0
	const noun = (key: string, type: any, extra: any = {}) => add('noun', uid(), { key: `${key}${nk++}`, title: `T ${key}`, definition: text('d'), type, ...extra })
	const ints: string[] = []; for (let i = 0; i < 2 + r.n(2); i++) ints.push(noun('n', { type: 'integer', min: '0', max: String(3 + r.n(8)) }))
	// 可以沒給的值（D498 (1)）：直接拿來算、先問有沒有、給預設值都有。
	const opts: string[] = r.chance(.7) ? [noun('o', { type: 'integer', min: '0', max: String(3 + r.n(5)), optional: true })] : []
	const bools: string[] = [noun('b', { type: 'boolean' })]
	type En = { id: string; values: string[] }
	const enums: En[] = []; for (let i = 0; i < 1 + r.n(2); i++) { const values = Array.from({ length: 2 + r.n(2) }, (_, k) => ({ id: uid(), value: `v${k}` })); enums.push({ id: noun('e', { type: 'enum', values }), values: values.map(v => v.id) }) }
	const sets = r.chance(.6) ? [{ of: enums[0]!, id: noun('s', { type: 'set', of: enums[0]!.id }) }] : []
	// `record`（D498 (3)）：裡面的一筆可以不給，欄位直接寫或沿用另一個名詞的型別；讀裡面、問有沒有、整筆比較、整筆算出來和整筆設成新的值都有。
	// 有時另外有裡面的清單（D508）：`inner` 是清單欄位，沿用的 list 名詞（`shared`）和自己寫的都有，可以不給。
	type Rec = { id: string; status: string; body: string; code: string; opt: string; inner?: { field: string; q: string; optional: boolean; shared?: string } }
	const recs: Rec[] = []
	const small = (max: number, extra: any = {}) => ({ type: 'integer', min: '0', max: String(max), ...extra })
	if (r.chance(.6)) {
		const [status, body, code, opt] = [uid(), uid(), uid(), uid()] as const
		const inner = { type: 'record', fields: [{ id: code, key: 'code', type: r.chance(.3) ? { noun: ints[0] } : small(4) }, { id: opt, key: 'opt', type: small(3, { optional: true }) }] }
		const shared = r.chance(.5) ? noun('rp', inner) : undefined
		const own = r.chance(.6) ? { field: uid(), q: uid(), optional: r.chance(.4) } : undefined
		const rows = own && { type: 'list', maxItems: 2, ...(r.chance(.4) ? { identity: own.q } : {}), fields: [{ id: own.q, key: 'q', type: small(3) }, { id: uid(), key: 'z', type: small(2, { optional: true }) }] }
		const lender = own && r.chance(.5) ? noun('li', rows) : undefined
		const innerField = own ? [{ id: own.field, key: 'rows', type: { ...(lender ? { noun: lender } : rows), ...(own.optional ? { optional: true } : {}) } }] : []
		recs.push({ id: noun('rc', { type: 'record', fields: [{ id: status, key: 'status', type: small(5) }, { id: body, key: 'body', type: shared ? { noun: shared, optional: true } : { ...inner, optional: true } }, ...innerField] }), status, body, code, opt, ...(own ? { inner: { ...own, ...(lender ? { shared: lender } : {}) } } : {}) })
	}
	const recForms: { id: string; of: Rec }[] = []
	type Li = { id: string; place?: string[]; ints: string[]; bools: string[]; ref?: { field: string; to: Li } }
	const lists: Li[] = []
	if (r.chance(.7)) {
		const code = uid(); const w = uid(); const on = uid()
		const at = r.chance(.4) ? [uid(), uid()] : undefined
		const base: Li = { ...(at ? { place: at } : {}), id: noun('l', { type: 'list', maxItems: 2, identity: code, fields: [{ id: code, key: 'code', type: { type: 'integer', min: '0', max: '5' } }, { id: w, key: 'w', type: { type: 'integer', min: '0', max: '5' } }, { id: on, key: 'on', type: { type: 'boolean' } }, ...(at ? [{ id: at[0], key: 'at', type: { type: 'record', fields: [{ id: at[1], key: 'x', type: small(3) }] } }] : []), ...(r.chance(.3) ? [{ id: uid(), key: 'parts', type: { type: 'list', maxItems: 2, optional: true, fields: [{ id: uid(), key: 'k', type: small(2) }] } }] : [])] }), ints: [w, code], bools: [on] }
		lists.push(base)
		if (r.chance(.6)) { const ref = uid(); const q = uid(); lists.push({ id: noun('m', { type: 'list', maxItems: 2, fields: [{ id: ref, key: 'app', type: { type: 'ref', list: base.id } }, { id: q, key: 'q', type: { type: 'integer', min: '0', max: '4' } }] }), ints: [q], bools: [], ref: { field: ref, to: base } }) }
	}
	// Lifecycle
	type Lc = { id: string; events: string[]; machines: { member?: string[]; states: string[] }[] }
	const lcs: Lc[] = []
	const fsm = (k: string) => { const sts = Array.from({ length: 2 + r.n(2) }, () => uid()); const evs = Array.from({ length: 2 }, () => uid()); const states: any = {}
		sts.forEach((s, i) => { const on: any = {}; for (const e of evs) if (r.chance(.6)) on[e] = r.pick(sts); states[s] = { key: `st${i}`, ...(Object.keys(on).length ? { on } : {}) } })
		return { machine: { key: k, kind: 'fsm', initial: sts[0], states, events: Object.fromEntries(evs.map((e, i) => [e, { key: `ev${i}`, ...(r.chance(.3) ? { condition: true } : {}) }])) }, sts, evs } }
	for (let i = 0; i < r.n(3); i++) {
		if (r.chance(.7)) { const m = uid(); const f = fsm('m'); lcs.push({ id: add('lifecycle', uid(), { subject: { title: 'L', summary: 's' }, root: m, machines: { [m]: f.machine } }), events: f.evs, machines: [{ states: f.sts }] }) }
		else { const root = uid(); const a = uid(); const b = uid(); const fa = fsm('ma'); const fb = fsm('mb'); const ma = uid(); const mb = uid()
			const evs = [uid(), uid(), uid()]
			const events = { [evs[0]!]: { key: 'both', dispatch: [{ member: ma, event: fa.evs[0]! }, { member: mb, event: fb.evs[0]! }] }, [evs[1]!]: { key: 'left', dispatch: [{ member: ma, event: fa.evs[1]! }] }, [evs[2]!]: { key: 'right', dispatch: [{ member: mb, event: fb.evs[1]! }] } }
			lcs.push({ id: add('lifecycle', uid(), { subject: { title: 'L', summary: 's' }, root, machines: { [root]: { key: 'root', kind: 'composition', events, members: { [ma]: { key: 'x', machine: a }, [mb]: { key: 'y', machine: b } } }, [a]: fa.machine, [b]: fb.machine } }), events: evs, machines: [{ member: [ma], states: fa.sts }, { member: [mb], states: fb.sts }] }) }
	}
	const forms: { id: string }[] = []; const preds: string[] = []
	const outInts: string[] = []; const outBools: string[] = []; const outEnums: { id: string; of: En }[] = []
	const compIdx: string[] = []; const compBool: string[] = []
	const recSource = (rec: Rec): any => { const own = recForms.filter(form => form.of === rec); return own.length && r.chance(.4) ? { formula: r.pick(own).id } : { noun: rec.id } }
	const recLeaf = (): any => { const rec = r.pick(recs); const from = recSource(rec); const o = r.n(4); return o < 2 ? { ...from, follow: [rec.status] } : o < 3 ? { op: 'if', condition: { op: 'isPresent', args: [{ ...from, follow: [rec.body] }] }, then: { ...from, follow: [rec.body, rec.code] }, else: int(r.n(3)) } : { ...from, follow: [rec.body, r.pick([rec.code, rec.opt])] } }
	const recEx = (d: number): any => { const rec = recs[0]!; if (r.chance(.25)) return recSource(rec); const body = { record: { [rec.code]: intEx(d - 1), ...(r.chance(.5) ? { [rec.opt]: intEx(0) } : {}) } }
		return { record: { [rec.status]: intEx(d - 1), ...(r.chance(.7) ? { [rec.body]: r.chance(.4) ? { op: 'if', condition: pred(0), then: body, else: { ...recSource(rec), follow: [rec.body] } } : body } : {}), ...(rec.inner && !(rec.inner.optional && r.chance(.3)) ? { [rec.inner.field]: r.chance(.1) && rec.inner.shared ? { noun: rec.inner.shared } : { noun: rec.id, follow: [rec.inner.field] } } : {}) } } }
	const innerList = (): any => { const rec = recs[0]!; return { list: { noun: rec.id, follow: [rec.inner!.field] }, holds: { op: r.pick(['lte', 'gt', 'eq']), args: [{ field: rec.inner!.q }, r.chance(.3) ? { noun: r.pick(ints) } : int(r.n(4))] }, q: { field: rec.inner!.q } } }
	const intLeaf = (): any => { if (recs.length && r.chance(.2)) return recLeaf(); const o = r.n(10); if (o < 2 && opts.length) return r.chance(.5) ? { noun: opts[0] } : { op: 'coalesce', args: [{ noun: opts[0] }, int(r.n(3))] }; if (o < 5) return { noun: r.pick([...ints, ...compIdx]) }; if (o < 7 && forms.length) return { formula: r.pick(forms).id }; if (o < 8 && outInts.length) return { output: r.pick(outInts) }; return int(r.n(5)) }
	const rowInt = (l: Li): any => l.place && r.chance(.3) ? { field: l.place[0], follow: [l.place[1]] } : l.ref && r.chance(.5) ? { field: l.ref.field, follow: [r.pick(l.ref.to.ints)] } : r.chance(.8) ? { field: r.pick(l.ints) } : int(r.n(4))
	const rowPred = (l: Li): any => l.bools.length && r.chance(.3) ? { op: 'eq', args: [{ field: r.pick(l.bools) }, bool(true)] } : { op: r.pick(['lte', 'gt', 'eq']), args: [rowInt(l), r.chance(.3) ? { noun: r.pick(ints) } : int(r.n(5))] }
	const intEx = (d: number): any => { if (d <= 0 || r.chance(.35)) return intLeaf(); const o = r.n(12)
		if (o < 6) return { op: r.pick(['add', 'sub', 'add', 'mul']), args: [intEx(d - 1), intEx(d - 1)] }
		if (recs[0]?.inner && r.chance(.3)) { const { list, holds, q } = innerList(); return r.chance(.5) ? { op: 'sum', list, of: q, ...(r.chance(.4) ? { where: holds } : {}) } : { op: 'count', list, ...(r.chance(.5) ? { where: holds } : {}) } }
		if (o < 7) return { op: 'div', args: [intEx(d - 1), intEx(d - 1)], scale: 0, rounding: 'half-up' }
		if (o < 9) return { op: 'if', condition: pred(d - 1), then: intEx(d - 1), else: intEx(d - 1) }
		if (lists.length && o < 11) { const l = r.pick(lists); return r.chance(.5) ? { op: 'sum', list: l.id, of: rowInt(l), ...(r.chance(.4) ? { where: rowPred(l) } : {}) } : { op: 'count', list: l.id, ...(r.chance(.5) ? { where: rowPred(l) } : {}) } }
		return intLeaf() }
	const enumLeaf = (): [any, En] => { if (outEnums.length && r.chance(.3)) { const o = r.pick(outEnums); return [{ output: o.id }, o.of] } const e = r.pick(enums); return [{ noun: e.id }, e] }
	const stateP = (): any => { const l = r.pick(lcs); const m = r.pick(l.machines); return { state: { lifecycleId: l.id, ...(m.member ? { member: m.member } : {}) }, in: r.chance(.6) ? [r.pick(m.states)] : [...new Set([r.pick(m.states), r.pick(m.states)])] } }
	const pred = (d: number): any => { if (recs[0]?.inner && r.chance(.12)) { const { list, holds } = innerList(); return r.chance(.3) ? { op: 'isPresent', args: [list] } : { op: r.pick(['forall', 'exists']), list, holds } }
		if (recs.length && r.chance(.12)) { const rec = recs[0]!; return r.chance(.5) ? { op: 'isPresent', args: [{ ...recSource(rec), follow: [rec.body] }] } : { op: r.pick(['eq', 'neq']), args: [{ noun: rec.id }, d > 0 ? recEx(d - 1) : recSource(rec)] } } const o = r.n(16)
		if (d > 0 && o < 4) return { op: r.pick(['all', 'any']), args: [pred(d - 1), pred(d - 1)] }
		if (d > 0 && o < 5) return { op: 'not', args: [pred(d - 1)] }
		if (o < 6 && opts.length && r.chance(.3)) return { op: 'isPresent', args: [{ noun: opts[0] }] }
		if (o < 6 && preds.length) return { predicate: r.pick(preds) }
		if (o < 7) { const [x, e] = enumLeaf(); return { op: r.pick(['eq', 'ne']), args: [x, { literal: { type: 'enum', value: r.pick(e.values) } }] } }
		if (o < 8) return { op: 'eq', args: [r.pick([{ noun: r.pick([...bools, ...compBool]) }, ...outBools.map(id => ({ output: id }))]), bool(r.chance(.5))] }
		if (o < 9 && lists.length) { const l = r.pick(lists); return { op: r.pick(['forall', 'exists']), list: l.id, holds: rowPred(l) } }
		if (o < 10 && sets.length) return { op: 'contains', args: [{ noun: sets[0]!.id }, { literal: { type: 'enum', value: r.pick(sets[0]!.of.values) } }] }
		if (o < 12 && lcs.length) return stateP()
		return { op: r.pick(['lt', 'lte', 'gt', 'gte', 'eq']), args: [intEx(d - 1), intEx(d - 1)] } }
	const rule = (data: any) => add('rule', uid(), { parent: r.chance(.85) ? f1 : f2, rank: 'a0', statement: text('說明'), ...data })
	const formula = () => { const id = uid(); const el = { [id]: { key: `f${nk++}`, type: r.chance(.2) ? { noun: r.pick(ints) } : { type: 'integer', ...(r.chance(.7) ? { min: '0', max: String(5 + r.n(20)) } : {}) }, expression: intEx(2) } }; return { id, el } }
	const predicate = () => { const id = uid(); return { id, el: { [id]: { key: `p${nk++}`, predicate: pred(2) } } } }
	type Op = { id: string; outcomes: string[]; changes: string[] }
	const ops: Op[] = []
	const cell = (src: any): any => {
		if (src.kind === 'int') return r.chance(.7) ? (r.chance(.5) ? { lt: String(src.cut) } : { gte: String(src.cut) }) : String(r.n(4))
		if (src.kind === 'bool') return r.chance(.5)
		return r.pick(src.values) }
	const sources = (withStates: boolean) => { const xs: any[] = [{ s: { noun: r.pick([...ints, ...compIdx]) }, kind: 'int', cut: 1 + r.n(4) }, { s: { noun: r.pick(bools) }, kind: 'bool' }, { s: { noun: enums[0]!.id }, kind: 'enum', values: enums[0]!.values }]
		if (forms.length) xs.push({ s: { formula: r.pick(forms).id }, kind: 'int', cut: 1 + r.n(4) }); if (preds.length) xs.push({ s: { predicate: r.pick(preds) }, kind: 'bool' })
		if (outBools.length) xs.push({ s: { output: r.pick(outBools) }, kind: 'bool' }); if (outEnums.length) { const o = r.pick(outEnums); xs.push({ s: { output: o.id }, kind: 'enum', values: o.of.values }) } if (outInts.length) xs.push({ s: { output: r.pick(outInts) }, kind: 'int', cut: 1 + r.n(3) })
		if (withStates && lcs.length) { const l = r.pick(lcs); const m = r.pick(l.machines); xs.push({ s: { lifecycleId: l.id, ...(m.member ? { member: m.member } : {}) }, kind: 'enum', values: m.states }) }
		const chosen: any[] = []; while (chosen.length < 1 + r.n(2)) { const x = r.pick(xs); if (!chosen.includes(x)) chosen.push(x) } return chosen }
	const tableRows = (cols: any[], then: (i: number) => any) => { const rules: any[] = []; const k = 1 + r.n(3)
		for (let i = 0; i < k; i++) rules.push({ id: uid(), key: `r${i}`, when: Object.fromEntries(cols.filter(() => r.chance(.8)).map(c => [c.id, cell(c)])), then: then(i), ...(r.chance(.2) ? { why: [{ text: 'x' }, { ref: r.pick(ints) }] } : {}) })
		if (r.chance(.7)) rules.push({ id: uid(), key: 'rest', then: then(k) }); return rules }
	const table = () => { const cols = sources(true).map(s => ({ ...s, id: uid() })); const out0 = uid(); const kind = r.n(3); const e = r.pick(enums)
		const type = kind === 0 ? { type: 'boolean' } : kind === 1 ? { noun: e.id } : r.chance(.5) ? { type: 'integer', min: '0', max: '9' } : { noun: ints[0] }
		const val = () => kind === 0 ? r.chance(.5) : kind === 1 ? r.pick(e.values) : String(r.n(4))
		rule({ decisionTable: { id: uid(), key: `t${nk++}`, inputs: cols.map(c => ({ id: c.id, source: c.s })), outputs: [{ id: out0, key: 'o', type }], hitPolicy: r.pick(['first', 'first', 'unique']), rules: tableRows(cols, () => ({ [out0]: val() })) } })
		if (kind === 0) { outBools.push(out0); if (r.chance(.4)) compBool.push(noun('cb', { type: 'boolean' }, { definedBy: { output: out0 } })) } else if (kind === 1) outEnums.push({ id: out0, of: e }); else outInts.push(out0) }
	if (recs.length) for (let i = 0; i < r.n(3); i++) { const id = uid(); rule({ expression: { formulas: { [id]: { key: `rf${nk++}`, type: { noun: recs[0]!.id }, expression: recEx(1) } } } }); recForms.push({ id, of: recs[0]! }) }
	for (let i = 0; i < 4 + r.n(5); i++) {
		const o = r.n(8)
		if (o < 3) { const f = formula(); const p = r.chance(.3) ? predicate() : undefined; rule({ expression: { formulas: f.el, ...(p ? { predicates: p.el } : {}) } }); forms.push({ id: f.id }); if (p) preds.push(p.id); if (r.chance(.25)) { const el: any = Object.values(f.el)[0]; if (el.type.type) compIdx.push(noun('ci', el.type, { definedBy: { formula: f.id } })) } }
		else if (o < 5) { const p = predicate(); rule({ expression: { predicates: p.el } }); preds.push(p.id); if (r.chance(.25)) compBool.push(noun('cp', { type: 'boolean' }, { definedBy: { predicate: p.id } })) }
		else if (o < 7) table()
		else { const id = uid(); const target = r.pick(ints); const l = lists[0]; rule({ expression: { properties: { [id]: { key: 'prop', ...(r.chance(.6) ? { assume: pred(1) } : {}), ...(r.chance(.5) ? { followUp: l && r.chance(.4) ? { [l.id]: { op: 'map', set: { [l.ints[0]!]: { op: 'add', args: [{ field: l.ints[0]! }, int(1)] } } } } : { [target]: intEx(1) }, holds: { op: 'lte', args: [{ noun: target }, { noun: target, run: 'followUp' }] } } : { holds: pred(1) }) } } } }) }
	}
	for (let i = 0; i < 1 + r.n(2); i++) {
		const outs = Array.from({ length: 2 + r.n(3) }, () => uid()); const changes = [r.pick(ints), ...(lists.length && r.chance(.5) ? [lists[0]!.id] : []), ...(r.chance(.3) ? [enums[0]!.id] : []), ...(recs.length && r.chance(.5) ? [recs[0]!.id] : [])]
		const oid = uid()
		const events = (self: number) => { if (!lcs.length || r.chance(.5)) return {}; const l = r.pick(lcs); return { events: Array.from({ length: 1 + r.n(2) }, () => { const w = outs[r.n(outs.length)]!; return { lifecycleId: l.id, event: r.pick(l.events), ...(r.chance(.7) && w !== outs[self] ? { whenUnavailable: w } : {}) } }), ...(r.chance(.15) ? { creates: l.id } : {}) } }
		const two = r.chance(.3)
		add('operation', oid, { key: `op${i}`, title: 'O', outcomes: outs.map((id, k) => ({ id, key: `out${k}`, code: `C${k}`, title: 't', kind: k === 0 || (k === 1 && two) ? 'success' : 'failure', changes: [...new Set(changes)], ...events(k) })) })
		const op: Op = { id: oid, outcomes: outs, changes: [...new Set(changes)] }; ops.push(op)
		for (let k = 1; k < outs.length; k++) if (r.chance(.75)) { const reuse = preds.length && r.chance(.3); const p = predicate(); rule({ anchors: [{ operationId: oid, kind: r.pick(['condition', 'permission']), outcome: outs[k], ...(r.chance(.9) ? { predicate: reuse ? r.pick(preds) : p.id } : {}) }], ...(reuse ? {} : { expression: { predicates: p.el } }) }); if (!reuse) preds.push(p.id) }
		if (r.chance(.45)) { const cols = sources(true).map(s => ({ ...s, id: uid() })); const oc = uid(); const outc = uid(); const extra = r.chance(.5) ? uid() : undefined; const withOp = ops.length > 1 && r.chance(.6); const targets = withOp ? ops : [op]
			const rules: any[] = []; for (const t of targets) for (const row of tableRows(cols, () => ({ [outc]: r.pick(t.outcomes), ...(extra ? { [extra]: r.chance(.5) } : {}) }))) rules.push({ ...row, key: `${row.key}x${rules.length}`, when: { ...(row.when ?? {}), ...(withOp ? { [oc]: t.id } : {}) } })
			rule({ anchors: targets.map(t => ({ operationId: t.id, kind: 'condition' })), decisionTable: { id: uid(), key: `ot${nk++}`, inputs: [...(withOp ? [{ id: oc, source: { operation: true } }] : []), ...cols.map(c => ({ id: c.id, source: c.s }))], outputs: [{ id: outc, key: 'res', type: { outcome: true } }, ...(extra ? [{ id: extra, key: 'ex', type: { type: 'boolean' } }] : [])], hitPolicy: 'first', rules } }); if (extra) { outBools.push(extra); if (r.chance(.5)) compBool.push(noun('cx', { type: 'boolean' }, { definedBy: { output: extra } })) } }
		for (let k = 0; k < 1 + r.n(3); k++) { const oc = r.chance(.8) ? outs[0]! : r.pick(outs); const n0 = op.changes[0]!; const set: any = { [n0]: intEx(1) }; if (op.changes.includes(lists[0]?.id ?? '-') && r.chance(.6)) set[lists[0]!.id] = { op: 'map', set: { [lists[0]!.ints[0]!]: r.chance(.5) ? { op: 'add', args: [{ field: lists[0]!.ints[0]! }, int(r.n(2))] } : intLeaf() } }; if (recs.length && op.changes.includes(recs[0]!.id) && r.chance(.8)) set[recs[0]!.id] = recEx(1); if (op.changes.includes(enums[0]!.id) && r.chance(.7)) set[enums[0]!.id] = { literal: { type: 'enum', value: r.pick(enums[0]!.values) } }
			rule({ anchors: [{ operationId: oid, kind: 'effect', outcome: oc }], expression: { effects: [{ outcome: oc, set }] } }) }
		for (let k = 0; k < 1 + r.n(2); k++) { const p = predicate(); rule({ anchors: [{ operationId: oid, kind: 'invariant', outcome: r.chance(.8) ? outs[0] : r.pick(outs), predicate: preds.length && r.chance(.3) ? r.pick(preds) : p.id }], expression: { predicates: p.el } }) }
	}
	for (let i = 0; i < 2; i++) { const p = predicate(); rule({ expression: { predicates: p.el } }); preds.push(p.id) }
	for (const l of lcs) if (preds.length) { const m = r.pick(l.machines); rule({ anchors: [{ lifecycleId: l.id, kind: 'invariant', state: r.pick(m.states), ...(m.member ? { member: m.member } : {}), predicate: r.pick(preds), assume: pred(1) }] }) }
	return sorted(out)
}
export const sorted = (xs: R[]) => [...xs].sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
type At = { holder: any; name: string | number; value: any }
function spots(v: any, into: At[]) { if (Array.isArray(v)) v.forEach((x, i) => { into.push({ holder: v, name: i, value: x }); spots(x, into) }); else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { into.push({ holder: v, name: k, value: x }); spots(x, into) } }
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/
/** 隨機改一處，包括刪除、ID 換成別的（重複或指錯）、整個資源拿掉、文字、欄位名稱是 ID 的換掉。 */
export function mutate(r: Rng, ws: R[]): { ws: R[]; what: string } {
	const out: R[] = structuredClone(ws); const t = r.pick(out); const o = r.n(20)
	if (o < 1) return { ws: out.filter(x => x !== t), what: `drop ${t.kind}` }
	if (o < 3) { t.deleted = !t.deleted; return { ws: out, what: `delete ${t.kind}` } }
	const all: At[] = []; spots(t.data, all); if (!all.length) return { ws: out, what: 'none' }
	const ids: string[] = []; { const every: At[] = []; for (const x of out) { ids.push(x.id); spots(x.data, every) } for (const e of every) { if (typeof e.value === 'string' && ID.test(e.value)) ids.push(e.value); if (typeof e.name === 'string' && ID.test(e.name)) ids.push(e.name) } }
	const at = r.pick(all); const path = `${t.kind}.${String(at.name).length > 30 ? '<id>' : at.name}`
	if (o < 5) { if (Array.isArray(at.holder)) at.holder.splice(at.name as number, 1); else delete at.holder[at.name]; return { ws: out, what: `remove ${path}` } }
	const idSpots = all.filter(x => (typeof x.value === 'string' && ID.test(x.value)) || (typeof x.name === 'string' && ID.test(x.name)))
	if (o < 11 && idSpots.length) { const s = r.pick(idSpots); const to = r.pick(ids); if (typeof s.value === 'string' && ID.test(s.value)) { s.holder[s.name] = to; return { ws: out, what: `id ${t.kind}.${String(s.name).slice(0, 12)}` } } const v = s.holder[s.name]; delete s.holder[s.name]; s.holder[to] = v; return { ws: out, what: `idkey ${t.kind}` } }
	const leaves = all.filter(x => x.value === null || typeof x.value !== 'object'); const s = r.pick(leaves.length ? leaves : all)
	const v = s.value; s.holder[s.name] = typeof v === 'boolean' ? !v : typeof v === 'number' ? v + 1 : typeof v === 'string' && /^\d+$/.test(v) ? String(r.n(12)) : typeof v === 'string' && ID.test(v) ? r.pick(ids) : typeof v === 'string' ? r.pick([`${v}z`, v.slice(1) || 'q', 'lte', 'gte', 'add', 'any', 'first', 'unique', 'condition', 'effect', 'invariant', 'success', 'failure']) : v
	return { ws: out, what: `value ${t.kind}.${String(s.name).slice(0, 12)}` }
}
