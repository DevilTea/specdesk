// 正式對照補的兩組：原來的產生器抽不到寫死的集合（`contains`、`in`），D566 那類比較也太少。種類照編號除以 4 的餘數，和其他的一樣。
import { rng } from '../compare/gen.mjs'
const n = noun => ({ noun }), op = (o, ...args) => ({ op: o, args }), not = x => op('not', x), sys = { per: 'system' }, B = { type: 'boolean' }, yes = x => op('eq', x, { literal: { type: 'boolean', value: true } }), T = { literal: { type: 'boolean', value: true } }
export const KINDS = ['invariant', 'reachability', 'recoverability', 'absence']

function builder(r) {
	const b = [], P = {}, F = {}
	let count = 0
	return {
		b,
		N: (key, type, x = {}) => b.push({ kind: 'noun', data: { key, type, ...x } }),
		predicate: x => { const k = `p${count++}`; P[k] = { predicate: x }; return k },
		formula: (type, expression) => { const k = `f${count++}`; F[k] = { expression }; return { formula: k } },
		/** cond 不成立給 no；pick：[名詞, fresh, 限制]。 */
		O(key, params, { cond, set = {}, pick } = {}) {
			b.push({ kind: 'operation', data: { key, params, outcomes: [...(cond ? [{ key: 'no', kind: 'failure', changes: [] }] : []), { key: 'ok', kind: 'success', changes: Object.keys(set), ...(pick ? { choices: [{ noun: pick[0], ...(pick[1] ? { fresh: true } : {}) }] } : {}) }] } })
			const anchors = [...(cond ? [{ operationId: key, kind: 'condition', outcome: 'no', predicate: this.predicate(cond) }] : []), ...(pick?.[2] ? [{ operationId: key, kind: 'choice', outcome: 'ok', predicate: this.predicate(pick[2]) }] : []), ...(Object.keys(set).length ? [{ operationId: key, kind: 'effect', outcome: 'ok' }] : [])]
			if (anchors.length) b.push({ kind: 'rule', data: { anchors, ...(Object.keys(set).length ? { expression: { effects: [{ outcome: 'ok', set }] } } : {}) } })
		},
		done(claim) { return [...b, { kind: 'rule', data: { expression: { predicates: P, formulas: F, claims: { c: claim } } } }] },
	}
}
/** bad：不該發生的事；start：一開始就成立、之後可能回不來的。 */
function claimOf(kind, r, bad, start, q) {
	const extra = q ? { for: q } : {}
	return kind === 'invariant' ? { kind, ...extra, assert: not(bad) } : kind === 'reachability' ? { kind, ...extra, assert: bad } : kind === 'recoverability' ? { kind, ...extra, ...(r(100) < 50 ? { when: not(start) } : {}), assert: r(100) < 50 ? start : bad } : { kind, ...extra, after: r(100) < 50 ? not(start) : start, never: bad }
}

/** 寫死的集合：條件、主張、`for`、挑值的限制、公式；文字、整數（有沒有上下限）、enum。 */
export function makeSets(seed) {
	const kind = KINDS[seed % 4], r = rng(seed * 13 + 7), one = a => a[r(a.length)], p = x => r(100) < x, w = builder(r), tags = ['寫死的集合']
	const sort = one(['text', 'text', 'integer', 'integer', 'enum']), wide = p(50)
	const type = sort === 'text' ? { type: 'text', ...(wide ? { pattern: '[0-9]{4}' } : {}) } : sort === 'integer' ? { type: 'integer', ...(wide ? { min: '0', max: '9999' } : {}) } : { type: 'enum', values: ['a', 'b', 'c', 'd'] }
	const pool = sort === 'enum' ? type.values : sort === 'integer' ? ['0', '7', '8', '4321', '9999', '12'] : ['0000', '4321', '1234', '9999', '0001', '7777'], lit = v => ({ literal: { type: sort, value: v } })
	const some = () => { const all = [...pool], out = []; for (let k = 1 + r(3); k--;) out.push(all.splice(r(all.length), 1)[0]); return out }
	const among = x => { const vals = some(); tags.push(sort); if (sort !== 'text' && p(50)) { tags.push('in'); return op('in', x, vals.map(lit)) } tags.push('contains'); return op('contains', { literal: { type: 'set', ...(sort === 'enum' ? {} : { of: sort }), values: vals } }, x) }
	const start = pool[0], first = op('eq', n('last'), lit(start))
	/* 產品的 enum 各自宣告就不能互相比，所以 enum 的參數就是 `last` 自己（參數蓋過同名的名詞，17 章 §1.1） */
	const v = sort === 'enum' ? 'last' : 'v'
	if (sort !== 'enum') w.N('v', type)
	w.N('last', type, { initial: start, ...sys })
	if (p(40)) { w.N('hit', B, { initial: false, ...sys }); w.O('mark', [v], { cond: p(50) ? op('all', among(n(v)), among(n('last'))) : among(n(v)), set: { hit: T } }) }
	const hit = w.b.some(x => x.data.key === 'hit'), choose = sort === 'integer' && p(30)
	w.O('put', choose ? [] : [v], { ...(choose ? { pick: [v, false, among(n(v))] } : p(60) ? { cond: p(50) ? among(n(v)) : op('any', not(among(n(v))), among(n('last'))) } : {}), set: { last: n(v) } })
	if (p(40)) w.O('back', [], { ...(p(60) ? { cond: among(n('last')) } : {}), set: { last: lit(start) } })
	const q = sort !== 'enum' && p(20); if (q) w.N('q', type)
	const bad = hit && p(50) ? yes(n('hit')) : q ? op('all', among(n('q')), op('eq', n('last'), n('q'))) : p(70) ? among(n('last')) : op('all', not(first), among(n('last')))
	return { batch: w.done(claimOf(kind, r, bad, first, q ? ['q'] : undefined)), tags }
}

/** D566：只試幾個值容易漏的比較。 */
export function makeCompares(seed) {
	const kind = KINDS[seed % 4], r = rng(seed * 17 + 11), one = a => a[r(a.length)], p = x => r(100) < x, w = builder(r), tags = ['D566 的比較']
	const range = one([{}, {}, { min: '0' }, { min: '0', max: '1000000' }, { min: '-500000', max: '500000' }]), I = { type: 'integer', ...range }, int = v => ({ literal: { type: 'integer', value: String(v) } }), less = () => one(['lt', 'lte', 'gt', 'gte', 'eq', 'neq'])
	const big = () => one([3, 12, 40, 999, 4096, 500, 77777]), some = () => { if (p(45)) { tags.push('算出來的常數'); return p(40) ? w.formula({ type: 'integer' }, op('add', int(big()), int(big()))) : op(one(['add', 'sub']), int(big()), int(big())) } return int(big()) }
	w.N('a', I); w.N('x', I, { initial: '0', ...sys }); w.N('flag', B, { initial: false, ...sys })
	const how = one(['單純', '好幾個互比', 'fixed', 'for', 'with', 'fresh', '存進清單', '兩個一起', '較窄的型別', '時間點']); tags.push(how)
	let cond = op(less(), n('a'), some()), params = ['a'], q, bad, set = { flag: T }, pick
	if (how === '好幾個互比') { w.N('b', I); w.N('d', I); params = ['a', 'b', 'd']; cond = op('all', op(less(), n('b'), p(50) ? op('add', n('a'), some()) : n('a')), op(less(), n('d'), p(50) ? op('add', n('b'), int(big())) : n('b'))) }
	if (how === 'fixed') { w.N('cap', I, { outside: 'fixed', ...sys }); cond = op('all', op(less(), n('cap'), some()), op(less(), n('a'), n('cap'))); if (p(50)) { params = []; cond = op(less(), n('cap'), some()) } }
	if (how === 'for') { w.N('q', I); q = ['q']; set = { x: n('a') }; bad = op('all', op(less(), n('q'), some()), op(less(), n('x'), n('q'))) }
	if (how === 'with') bad = { happens: { operationId: 'go', outcome: 'ok', with: { a: p(50) ? int(big()) : n('x') } } }
	if (how === 'fresh') { params = []; pick = ['a', true]; cond = undefined; set = { x: n('a') }; bad = op(less(), n('x'), some()) }
	if (how === '存進清單') { w.N('rows', { type: 'list', identity: 'id', fields: { id: { type: 'text' }, v: I } }, { initial: [], ...sys }); w.N('rid', { type: 'text' }); params = ['a']; pick = ['rid', true]; set = { rows: { edit: { add: [{ record: { id: n('rid'), v: n('a') } }] } } }; if (p(50)) cond = op(less(), n('a'), int(big())); else cond = undefined; bad = { op: 'exists', list: 'rows', as: 'i', holds: op(less(), { field: 'v', of: 'i' }, some()) } }
	if (how === '兩個一起') cond = op('all', op(one(['gt', 'gte']), n('a'), some()), op(one(['lt', 'lte']), n('a'), some()), ...(p(40) ? [op('neq', n('a'), some())] : []))
	if (how === '較窄的型別') { w.N('small', { type: 'integer', min: '0', max: String(one([10, 500, 5000])) }, { initial: '0', ...sys }); set = { small: p(50) ? n('a') : op('add', n('a'), int(big())) }; cond = op('all', op(one(['lt', 'lte']), n('a'), some()), op('gte', n('a'), int(one([0, 5])))); bad = op(less(), n('small'), some()) }
	if (how === '時間點') { const at = h => ({ literal: { type: 'instant', value: new Date(h * 36e5).toISOString().replace('.000', '') } }), D = { type: 'instant' }, dur = h => ({ literal: { type: 'duration', value: `PT${h}H` } }), k = 2 + r(2), ts = Array.from({ length: k }, (_, i) => `t${i}`); for (const t of ts) w.N(t, D); if (p(40)) w.N('open', D, { initial: new Date((1 + r(5)) * 36e5).toISOString().replace('.000', ''), ...sys }); const base = w.b.some(x => x.data.key === 'open') ? n('open') : at(1 + r(5)); params = ts; cond = op('all', ...ts.map((t, i) => op(one(['gt', 'gt', 'gte', 'lt', 'eq']), n(t), (z => p(50) ? op('add', z, dur(1 + r(3))) : z)(i ? n(ts[i - 1]) : base)))) }
	if (how !== 'for' && !['fresh', '存進清單', '較窄的型別', '時間點'].includes(how) && p(40)) { set = { ...set, x: n('a') }; if (!params.includes('a') && !pick) delete set.x }
	w.O('go', params, { ...(cond ? { cond } : {}), set, ...(pick ? { pick } : {}) })
	if (p(35)) w.O('back', [], { set: { flag: { literal: { type: 'boolean', value: false } }, ...(p(50) ? { x: int(0) } : {}) } })
	bad ??= set.x && p(60) ? op(less(), n('x'), some()) : yes(n('flag'))
	return { batch: w.done(claimOf(kind, r, bad, not(yes(n('flag'))), q)), tags }
}

/** 第 1 輪引擎答錯的三類，每一類一個骨架，數字、型別、寫法和主張隨機。三類照編號除以 4 之後輪流，四種主張都有。 */
export const WRONG = ['參數連著差一個數', '挑的值存進比較窄的型別', '別的主體會走到不知道']
export function makeWrong(seed) {
	const family = Math.floor(seed / 8) % 3, r = rng(seed * 19 + 3), one = a => a[r(a.length)], p = x => r(100) < x, w = builder(r), tags = ['第 1 輪答錯的', WRONG[family]], int = v => ({ literal: { type: 'integer', value: String(v) } }), on = yes(n('flag')), less = () => one(['lt', 'lte', 'gt', 'gte', 'eq', 'neq'])
	/* 第三類只有走不到、回不去才會答錯；第二類要說成立才會 */
	const kind = family === 2 ? ['reachability', 'recoverability'][seed % 2] : KINDS[seed % 4]
	w.N('flag', B, { initial: false, ...sys })
	if (family === 0) {
		const range = one([{}, {}, { min: '0' }, { min: '0', max: '1000000' }]), I = { type: 'integer', ...range }, names = ['a', 'b', 'd'].slice(0, 2 + r(2)), k = () => one([0, 7, 40, 500, 4096, 77777]), put = one(names), gate = one([12, 300, 4099, 50000])
		for (const x of names) w.N(x, I)
		w.N('x', I, { initial: '0', ...sys })
		const links = names.slice(1).map((x, i) => op(i || p(60) ? one(['eq', 'gte', 'gt', 'lte']) : 'eq', n(x), op(p(75) ? 'add' : 'sub', n(names[i]), int(k()))))
		w.O('go', names, { cond: op('all', ...links), set: { flag: T, x: n(put) } })
		if (p(30)) w.O('back', [], { set: { x: int(0) } })
		const bad = op(one(['gte', 'gt', 'eq', 'gte']), n('x'), p(30) ? w.formula({ type: 'integer' }, op('add', int(gate - 5), int(5))) : int(gate))
		return { kind, batch: w.done(claimOf(kind, r, bad, op('lt', n('x'), int(gate)))), tags }
	}
	if (family === 1) {
		const whole = one(['整數', '整數', '文字']), low = 1 + r(6), pick = whole === '整數' ? { type: 'integer', ...(p(80) ? { min: '0' } : {}) } : { type: 'text' }, kept = whole === '整數' ? { type: 'integer', ...one([{ min: String(low) }, { min: '0', max: String(low + 3) }, { min: '0' }]) } : { type: 'text', ...one([{ maxLength: 1 + r(2) }, { pattern: '[a-c]{2}' }, {}]) }, start = whole === '整數' ? String(kept.max ? 1 : low) : kept.pattern ? 'ab' : 'a'
		w.N('v', pick); w.N('last', kept, { initial: start, ...sys })
		const limit = p(25) && whole === '整數' ? op('gte', n('v'), int(r(3))) : undefined
		w.O('save', [], { pick: ['v', true, limit], ...(p(40) ? { cond: not(on) } : {}), set: { last: n('v'), ...(p(50) ? { flag: T } : {}) } })
		if (p(40)) w.O('mark', [], { set: { flag: { literal: { type: 'boolean', value: p(50) } } } })
		const has = op('isPresent', n('last')), bad = one([not(has), op('all', on, not(has)), op('all', on, not(on))])
		return { kind, batch: w.done(claimOf(kind, r, kind === 'invariant' || kind === 'absence' ? bad : has, has)), tags }
	}
	/* 主體：狀態圖或帳號；每一個有自己的 km，做幾次就超出型別。主張說的那一個停了就回不來。 */
	const by = one(['car', 'car', 'acc']), top = r(4), life = { key: 'car', initial: 'idle', states: { idle: { on: { drive: 'idle', park: 'off', ...(p(30) ? { rest: 'nap' } : {}) } }, nap: { on: { drive: 'nap', park: 'off' } }, off: { on: {} } } }
	const each = by === 'car' ? { per: { lifecycleId: 'car' } } : { per: { noun: 'acc' } }, ps = by === 'acc' ? ['acc'] : []
	if (by === 'acc') w.N('acc', one([{ type: 'text' }, { type: 'enum', values: ['A', 'B', 'C'] }]))
	w.b.push({ kind: 'lifecycle', data: { ...life, ...(by === 'acc' ? { per: { noun: 'acc' } } : {}) } })
	w.N('km', { type: 'integer', min: '0', ...(p(80) ? { max: String(top) } : {}) }, { initial: '0', ...each })
	const shared = p(30)
	if (shared) w.N('tot', { type: 'integer', min: '0' }, { initial: '0', ...sys })
	const fire = (key, event, set = {}, cond) => { w.O(key, ps, { cond: cond ?? undefined, set }); const o = w.b.findLast(x => x.data.key === key).data; if (!o.outcomes.some(q => q.key === 'no')) o.outcomes.unshift({ key: 'no', kind: 'failure', changes: [] }); o.outcomes.at(-1).events = [{ lifecycleId: 'car', event, whenUnavailable: 'no' }] }
	const plus = k => op('add', n(k), int(1))
	fire('drive', 'drive', { km: plus('km'), ...(shared ? { tot: plus('tot') } : {}) }, p(20) ? op('lt', n('km'), int(top)) : undefined)
	fire('park', 'park')
	if (p(25)) w.O('reset', ps, { set: { km: int(0) } })
	const off = { state: { lifecycleId: 'car' }, in: ['off'] }, idle = { state: { lifecycleId: 'car' }, in: ['idle'] }
	const claim = kind === 'reachability' ? { kind, assert: one([op('all', off, op('gt', n('km'), int(top + 1))), op('gte', n('km'), int(top + 2)), op('all', idle, off)]) } : { kind, ...(p(60) ? { when: off } : {}), assert: one([idle, idle, op('gte', n('km'), int(top + 1))]) }
	return { kind, batch: w.done(claim), tags }
}

/**
 * 放回去的錯（mutants.mjs）原來的題目抓不到的，補的骨架：重複建立、同一份依序兩個事件、建立時就觸發事件、剛做的事是別人做的、外面決定的值、環境事件的條件。
 * 除了最後一種（做錯時會把沒有查完說成成立，只看得到「只有引擎有結論」），都推得出確定的答案，做錯時結論會相反。數字、名稱、多餘的操作和主張的寫法隨機。
 */
export const MISSED = ['重複建立', '依序兩個事件', '建立時觸發事件', '別人做的事', '外面決定的值', '環境事件的條件', '值會用完']
export function makeMissed(seed) {
	const family = Math.floor(seed / 8) % MISSED.length, r = rng(seed * 23 + 5), one = a => a[r(a.length)], p = x => r(100) < x, w = builder(r), tags = ['補的骨架', MISSED[family]]
	const int = v => ({ literal: { type: 'integer', value: String(v) } }), F0 = { literal: { type: 'boolean', value: false } }, at = (l, ...s) => ({ state: { lifecycleId: l }, in: s }), did = (operationId, outcome) => ({ happens: { operationId, ...(outcome ? { outcome } : {}) } }), on = yes(n('on')), acc = { per: { noun: 'acc' } }
	const fail = (key, name = 'no') => { const o = w.b.findLast(y => y.data.key === key && y.kind === 'operation').data; if (!o.outcomes.some(q => q.key === name)) o.outcomes.unshift({ key: name, kind: 'failure', changes: [] }); return o.outcomes.at(-1) }
	const life = (key, states, x = {}) => w.b.push({ kind: 'lifecycle', data: { key, initial: 's0', states: Object.fromEntries(Object.entries(states).map(([k, v]) => [k, { on: v }])), ...x } })
	const N = () => w.N('acc', one([{ type: 'text' }, { type: 'enum', values: ['A', 'B', 'C'].slice(0, 2 + r(2)) }]))
	/* never：不會發生；ever：做得到 */
	const say = (never, ever, back = ever) => { const kind = KINDS[seed % 4]; return { kind, batch: w.done(kind === 'invariant' ? { kind, assert: not(never) } : kind === 'reachability' ? { kind, assert: p(50) ? ever : never } : kind === 'recoverability' ? { kind, assert: p(75) ? back : never } : { kind, after: one([ever, not(never)]), never }), tags } }
	w.N('cnt', { type: 'integer', min: '0', max: '3' }, { initial: '0', ...sys })
	if (p(40)) w.O('tick', [], { cond: op('lt', n('cnt'), int(1 + r(2))), set: { cnt: op('add', n('cnt'), int(1)) } })
	if (family === 0) {
		N(); life('account', { s0: { close: 's1' }, s1: p(30) ? { close: 's1' } : {} }, acc); w.N('on', B, { initial: false, ...acc })
		w.O('register', ['acc'], { set: { on: F0 } }); Object.assign(fail('register', 'had'), { creates: 'account', whenExists: 'had' })
		w.O('turn', ['acc'], { cond: at('account', 's0'), set: { on: T } })
		w.O('close', ['acc']); fail('close').events = [{ lifecycleId: 'account', event: 'close', whenUnavailable: 'no' }]
		if (KINDS[seed % 4] === 'absence') return { kind: 'absence', batch: w.done({ kind: 'absence', after: p(50) ? on : at('account', 's1'), never: p(50) ? not(on) : at('account', 's0') }), tags }
		return say(op('all', on, did('register', 'ok')), one([on, op('all', on, at('account', 's1'))]), at('account', 's1'))
	}
	if (family === 1 || family === 2) {
		const made = family === 2, own = made && p(60) ? (N(), acc) : {}, ps = own.per ? ['acc'] : []
		life('car', { s0: { go: 's1', stop: 's0' }, s1: { go: 's2', stop: 's0' }, s2: p(40) ? { stop: 's2' } : {} }, own)
		if (made) { w.O('make', ps); const q = own.per ? fail('make', 'had') : w.b.at(-1).data.outcomes?.at(-1) ?? w.b.findLast(y => y.kind === 'operation').data.outcomes.at(-1); Object.assign(q, { creates: 'car', ...(own.per ? { whenExists: 'had' } : {}), events: [{ lifecycleId: 'car', event: 'go' }, ...(p(40) ? [{ lifecycleId: 'car', event: 'go' }] : [])] }) }
		else { w.O('run', []); fail('run').events = one([['go', 'go'], ['stop', 'go'], ['go', 'stop'], ['go', 'go', 'stop']]).map(event => ({ lifecycleId: 'car', event, whenUnavailable: 'no' })) }
		if (p(40)) { w.O('more', ps); fail('more').events = [{ lifecycleId: 'car', event: 'stop', whenUnavailable: 'no' }] }
		return say(at('car', one(made ? ['s0', 's2'] : ['s1', 's2'])), at('car', one(['s1', 's2'])))
	}
	if (family === 3) {
		const top = 1 + r(3)
		N(); w.N('on', B, { initial: false, ...acc })
		w.O('turn', ['acc'], { ...(p(50) ? { cond: not(on) } : {}), set: { on: T } })
		w.O('go', ['acc'], { cond: p(50) ? not(on) : op('all', not(on), op('lt', n('cnt'), int(3))), set: { cnt: int(top) } })
		return say(op('all', on, did('go', 'ok'), ...(p(70) ? [op('gte', n('cnt'), int(top))] : [])), did('go', 'ok'), did('go', p(50) ? 'no' : 'ok'))
	}
	if (family === 4) {
		w.N('door', one([B, { type: 'integer', min: '0', max: '4' }]), { outside: 'free', ...(p(70) ? {} : {}), ...sys })
		const d = w.b.findLast(y => y.data.key === 'door').data, num = d.type.type === 'integer', isOpen = num ? op('gte', n('door'), int(3)) : yes(n('door'))
		d.initial = num ? '0' : false
		w.N('on', B, { initial: false, ...sys }); w.O('enter', [], { cond: isOpen, set: { on: T } })
		if (p(40)) w.O('leave', [], { cond: not(isOpen), set: { on: F0 } })
		return say(op('all', on, op('eq', n('cnt'), int(3))), one([on, op('all', on, not(isOpen))]))
	}
	if (family === 6) {
		/* 房間比兩筆多：要放到房間都用過，才看得到挑不到 */
		const rooms = ['R1', 'R2', 'R3', 'R4', 'R5'].slice(0, 2 + r(4)), R = { type: 'enum', values: rooms }
		w.N('room', R); w.N('on', B, { initial: false, ...sys }); w.N('rows', { type: 'list', identity: 'id', fields: { id: { noun: 'room' } } }, { initial: [], ...sys })
		w.O('take', [], { ...(p(40) ? { cond: op('lt', { op: 'count', list: 'rows', as: 'c' }, int(rooms.length - r(2))) } : {}), pick: ['room', true], set: { rows: { edit: { add: [{ record: { id: n('room') } }] } }, ...(p(50) ? { on: T } : {}) } })
		if (p(40)) w.O('off', [], { set: { on: F0 } })
		return say(op('all', on, not(on)), one([not(on), op('any', on, not(on))]))
	}
	life('car', { s0: { fire: 's1' }, s1: p(50) ? { fire: 's1' } : {} }); w.N('on', B, { initial: false, ...sys })
	const top = 1 + r(3), ready = one([on, op('gte', n('cnt'), int(top))])
	w.b.push({ kind: 'rule', data: { anchors: [{ lifecycleId: 'car', event: 'fire', kind: 'condition', predicate: w.predicate(ready) }] } })
	w.O('arm', [], { set: { on: T, cnt: int(top) } })
	return say(op('all', at('car', 's1'), not(ready)), at('car', 's1'))
}
