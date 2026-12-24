// 證明成本的基準用的主張（proof-benchmark.mjs）：每一種幾個規模，有證得完的、找得到反例的和用完預算的。`claim` 是 proveExpression 的主張，或 `branches`（分支分析）。
const int = value => ({ literal: { type: 'integer', value: String(value) } })
const word = value => ({ literal: { type: 'enum', value } })
const noun = name => ({ noun: name })
const formula = (name, run) => ({ formula: name, ...(run ? { run } : {}) })
const field = (name, of, ...follow) => ({ field: name, ...(of ? { of } : {}), ...(follow.length > 0 ? { follow } : {}) })
const is = (op, ...args) => ({ op, args })
const all = (...args) => ({ op: 'all', args })
const not = arg => ({ op: 'not', args: [arg] })
const implies = (a, b) => ({ op: 'any', args: [not(a), b] })
const each = (op, list, as, holds) => ({ op, list, as, holds })
const count = (list, where) => ({ op: 'count', list, ...(where ? { where } : {}) })
const sum = (list, of, where) => ({ op: 'sum', list, of, ...(where ? { where } : {}) })
const collect = (list, more = {}) => ({ op: 'collect', list, ...more })

const integer = { type: 'integer' }
const text = { type: 'text' }
const between = (min, max) => ({ type: 'integer', min: String(min), max: String(max) })
const status = { type: 'enum', values: ['draft', 'open', 'closed'] }
const list = (maxItems, fields, more = {}) => ({ type: { type: 'list', maxItems, fields, ...more } })
const claims = (nouns, predicate, formulas = {}) => ({ definition: { nouns, formulas, predicates: { p: { predicate } } }, claim: 'p' })

/** 級距折扣和捨入：純量，每多一級多一層 `if`。 */
function tiers(n, wrong = false) {
	const amount = noun('amount')
	const discount = Array.from({ length: n }, (_, at) => at + 1)
		.reduce((rest, at) => ({ op: 'if', condition: is('gte', amount, int(at * 100)), then: { op: 'round', arg: { op: 'mul', args: [amount, { literal: { type: 'decimal', value: `0.0${at}` } }] }, scale: 0, rounding: 'half-up' }, else: rest }), int(0))
	return claims(
		{ amount: { type: between(0, 100000) }, fee: { type: between(0, 50) } },
		is(wrong ? 'gt' : 'gte', { op: 'add', args: [amount, noun('fee')] }, formula('discount')),
		{ discount: { type: integer, expression: discount } },
	)
}
/** 可以重排的加總：純量，or 多。 */
function largest(n) {
	const names = Array.from({ length: n }, (_, at) => `x${at}`)
	const args = names.map(noun)
	return claims(
		Object.fromEntries(names.map(name => [name, { type: between(-1000, 1000) }])),
		is('gte', { op: 'mul', args: [int(n), { op: 'max', args }] }, args.reduce((a, b) => ({ op: 'add', args: [a, b] }))),
	)
}

const lines = n => ({ lines: list(n, { amount: between(0, 1000), status, note: text, extra: integer }) })
const open = is('eq', field('status'), word('open'))

/** 沿 ref 讀：`items` 指到 `boxes`，三份時 `boxes` 再指到 `sites`；每一份都有主張讀不到的欄位。 */
function followed(n, depth, wrong = false) {
	const unused = { name: text, size: between(0, 9), note: integer }
	const nouns = {
		items: list(n, { id: integer, box: { type: 'ref', list: 'boxes' }, live: { type: 'boolean' }, ...unused }, { identity: 'id' }),
		boxes: list(n, { id: integer, state: status, ...(depth > 2 ? { site: { type: 'ref', list: 'sites' } } : {}), ...unused }, { identity: 'id' }),
		...(depth > 2 ? { sites: list(n, { id: integer, state: status, ...unused }, { identity: 'id' }) } : {}),
	}
	const target = depth > 2 ? ['site', 'state'] : ['state']
	const state = { field: 'box', follow: target }
	return claims(nouns, implies(
		{ op: 'forall', list: 'items', holds: is('eq', state, word('open')) },
		{ op: 'forall', list: 'items', holds: wrong ? is('eq', state, word('closed')) : is('neq', state, word('closed')) },
	))
}
/** 清單有好幾個 ref 欄位，主張只沿其中一個讀。 */
function wide(n) {
	const small = { fields: { id: integer, name: text }, identity: 'id' }
	return claims({
		tasks: list(n, { id: integer, owner: { type: 'ref', list: 'people' }, reviewer: { type: 'ref', list: 'people' }, backup: { type: 'ref', list: 'people' }, done: { type: 'boolean' } }, { identity: 'id' }),
		people: list(n, { ...small.fields, active: { type: 'boolean' } }, { identity: 'id' }),
	}, implies(
		{ op: 'forall', list: 'tasks', holds: is('eq', { field: 'owner', follow: ['active'] }, { literal: { type: 'boolean', value: true } }) },
		is('eq', count('tasks', is('eq', { field: 'owner', follow: ['active'] }, { literal: { type: 'boolean', value: false } })), int(0)),
	))
}

/** 前提和主張是同一個條件：操作沒有改到不變量讀的名詞時就是這樣。 */
function same(l, predicate) {
	return { definition: { nouns: { l }, properties: { kept: { assume: predicate, holds: predicate } } }, claim: { kind: 'property', property: 'kept' } }
}

/** 每個檔案都有一位已核准的 owner，推出每個檔案都有 owner：三層。 */
function reviewed(n, wrong = false) {
	const owned = each('exists', 'owners', 'o', is('eq', field('path', 'o'), field('path', 'f')))
	const approved = each('exists', 'owners', 'o', all(is('eq', field('path', 'o'), field('path', 'f')), each('exists', 'approvals', 'a', is('eq', field('person', 'a'), field('person', 'o')))))
	const [from, to] = wrong ? [owned, approved] : [approved, owned]
	return claims(
		{ files: list(n, { path: text }), owners: list(n, { path: text, person: text }), approvals: list(n, { person: text }) },
		implies(each('forall', 'files', 'f', from), each('forall', 'files', 'f', to)),
	)
}

const bids = n => ({ bids: list(n, { id: integer, amount: integer, note: text, live: { type: 'boolean' } }, { identity: 'id' }), limit: { type: between(0, 100) } })
const best = { top: { type: { type: 'list', identity: 'id', fields: { id: integer, amount: integer } }, expression: collect('bids', { orderBy: [{ by: field('amount'), direction: 'desc' }, { by: field('id') }], limit: noun('limit'), of: { record: { id: field('id'), amount: field('amount') } } }) } }
const top = { formula: 'top' }
const taken = (n, predicate) => claims(bids(n), predicate, best)

/** 移除這一批取代的，再加上這一批裡有寫鍵的。 */
function merged(n) {
	const row = { id: text, amount: integer }
	return {
		definition: {
			nouns: { old: list(n, row, { identity: 'id' }), batch: list(n, { ...row, keep: { type: 'boolean' } }, { identity: 'id' }) },
			formulas: { next: { type: { type: 'list', identity: 'id', fields: row }, expression: { op: 'concat', args: [
				collect('old', { as: 'o', where: not(each('exists', 'batch', 'b', is('eq', field('id', 'b'), field('id', 'o')))), of: { record: { id: field('id', 'o'), amount: field('amount', 'o') } } }),
				collect('batch', { where: is('eq', field('keep'), { literal: { type: 'boolean', value: true } }), of: { record: { id: field('id'), amount: field('amount') } } }),
			] } } },
		},
		claim: { kind: 'defined', formula: 'next' },
	}
}

const KINDS = { text, integer, ref: { type: 'ref', list: 'users' } }
function sets(kind, n, ...names) {
	return {
		...Object.fromEntries(names.map(name => [name, { type: { type: 'set', of: KINDS[kind], maxItems: n } }])),
		...(kind === 'ref' ? { users: list(n, { id: text, name: text }, { identity: 'id' }) } : {}),
	}
}
const transitive = (kind, n) => claims(sets(kind, n, 'a', 'b', 'c'), implies(all(is('subset', noun('a'), noun('b')), is('subset', noun('b'), noun('c'))), is('subset', noun('a'), noun('c'))))
const joined = (kind, n) => claims(sets(kind, n, 'a', 'b'), is('subset', noun('a'), is('union', noun('a'), noun('b'))))
const counted = (kind, n, wrong = false) => claims(sets(kind, n, 'a', 'b'), is(wrong ? 'eq' : 'lte', { op: 'count', arg: is('union', noun('a'), noun('b')) }, { op: 'add', args: [{ op: 'count', arg: noun('a') }, { op: 'count', arg: noun('b') }] }))

/** record 一層套一層的公式：每一層改一個欄位。 */
function records(n) {
	const type = { type: 'record', fields: { total: integer, paid: { ...integer, optional: true }, state: status } }
	const read = (source, key) => ({ ...source, follow: [key] })
	const formulas = {}
	for (let at = 0; at < n; at++) {
		const from = at === 0 ? noun('order') : formula(`s${at - 1}`)
		formulas[`s${at}`] = { type, expression: { record: { total: { op: 'add', args: [read(from, 'total'), int(1)] }, paid: read(from, 'paid'), state: { op: 'if', condition: { op: 'isPresent', args: [read(from, 'paid')] }, then: word('closed'), else: read(from, 'state') } } } }
	}
	const last = formula(`s${n - 1}`)
	return claims({ order: { type } }, all(is('gt', read(last, 'total'), read(noun('order'), 'total')), implies({ op: 'isPresent', args: [read(noun('order'), 'paid')] }, is('eq', read(last, 'state'), word('closed')))), formulas)
}

/** 很多個 `if` 的公式，最後一半的條件走不到。 */
function branching(n) {
	const conditions = Array.from({ length: n }, (_, at) => all(is('gte', noun('score'), int(at * 10)), is('lt', noun('score'), int(at * 10 + (at % 2 === 0 ? 10 : 0))), is('lte', noun('bonus'), sum('lines', field('amount')))))
	const expression = conditions.reduceRight((rest, condition, at) => ({ op: 'if', condition, then: int(at), else: rest }), int(-1))
	return { definition: { nouns: { score: { type: between(0, 100) }, bonus: { type: between(0, 100) }, ...lines(4) }, formulas: { level: { type: integer, expression } } }, claim: 'branches' }
}

/** 每一項是一種主張：群組、名稱、每個規模和怎麼產生。 */
const FAMILIES = [
	['純量', '級距和捨入', [2, 6], n => tiers(n)],
	['純量', '級距和捨入（錯的）', [6], n => tiers(n, true)],
	['純量', '最大值', [4, 12], largest],
	['加總', '部分不超過全部', [3, 10, 20], n => claims(lines(n), is('lte', sum('lines', field('amount'), open), sum('lines', field('amount'))))],
	['加總', '篩選過的加總是 0', [5, 15], n => claims(lines(n), implies(is('eq', count('lines', open), int(0)), is('eq', sum('lines', field('amount'), open), int(0))))],
	['加總', '加總不到上限（錯的）', [10], n => claims(lines(n), is('lt', sum('lines', field('amount'), open), int(n * 1000)))],
	['量詞', 'forall 推出 forall', [6, 10, 15], n => claims(lines(n), implies({ op: 'forall', list: 'lines', holds: is('gte', field('amount'), int(10)) }, { op: 'forall', list: 'lines', holds: is('gte', field('amount'), int(5)) }))],
	['量詞', 'exists 推出 count', [6, 9, 15], n => claims(lines(n), implies({ op: 'exists', list: 'lines', holds: open }, is('gte', count('lines', open), int(1))))],
	['量詞', '前提和主張相同（清單）', [7, 8, 20], n => same({ type: { type: 'list', identity: 'x', maxItems: n, fields: { x: between(1, n) } } }, { op: 'exists', list: 'l', holds: is('eq', field('x'), int(2)) })],
	['量詞', '條件推出自己', [8, 20], n => claims({ l: { type: { type: 'list', identity: 'x', maxItems: n, fields: { x: between(1, n) } } } }, implies({ op: 'exists', list: 'l', holds: is('eq', field('x'), int(2)) }, { op: 'exists', list: 'l', holds: is('eq', field('x'), int(2)) }))],
	['集合', '前提和主張相同（集合）', [7, 8, 20], n => same({ type: { type: 'set', of: between(1, n) } }, is('contains', noun('l'), int(2)))],
	['巢狀', '核准（三份）', [4, 8, 12], n => reviewed(n)],
	['巢狀', '核准（錯的）', [4], n => reviewed(n, true)],
	['ref', '兩份', [3, 6, 10], n => followed(n, 2)],
	['ref', '兩份（錯的）', [5], n => followed(n, 2, true)],
	['ref', '三份', [3, 6, 10], n => followed(n, 3)],
	['ref', '三個 ref 只讀一個', [3, 6, 9], wide],
	['清單公式', '筆數不超過 N', [10, 30], n => taken(n, is('lte', count(top), noun('limit')))],
	['清單公式', '每一筆都在來源裡', [4, 8, 12], n => taken(n, each('forall', top, 't', each('exists', 'bids', 'b', all(is('eq', field('id', 'b'), field('id', 't')), is('eq', field('amount', 'b'), field('amount', 't'))))))],
	['清單公式', '剛好 N 筆（錯的）', [6], n => taken(n, is('eq', count(top), noun('limit')))],
	['清單公式', 'concat 的識別值不重複', [3, 5, 7], merged],
	...['text', 'integer', 'ref'].flatMap(kind => [
		['集合', `${kind} 遞移`, [2, 3, 4], n => transitive(kind, n)],
		['集合', `${kind} 在聯集裡`, [10, 20], n => joined(kind, n)],
		['集合', `${kind} 聯集的個數`, [10, 25], n => counted(kind, n)],
	]),
	['集合', 'text 聯集的個數（錯的）', [5], n => counted('text', n, true)],
	['record', '一層套一層', [3, 8], records],
	['分支', '很多個 if', [4, 10], branching],
]

/** 每一種主張的每一個規模。 */
export function proofCases() {
	return FAMILIES.flatMap(([group, name, sizes, build]) => sizes.map(n => ({ group, name, n, ...build(n) })))
}
