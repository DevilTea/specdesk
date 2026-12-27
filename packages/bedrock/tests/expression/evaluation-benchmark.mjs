// 求值的速度：同一份定義、同一批輸入，逐次呼叫 `evaluateExpression`（或 `evaluateExpressionProperty`）和編譯一次之後重複呼叫，各要多少 CPU 時間。
// 執行：pnpm --filter bedrock run benchmark:evaluation（先 build）。`--only <字>` 只跑名稱含這段字的，`--rounds <次>` 每一項量幾次（印中位數和最小、最大）。
// 量的是 `process.cpuUsage()`，不是經過的時間，機器忙的時候才比得起來；兩種輪流量，結果先確認相同。每次呼叫都給新的輸入物件，和走狀態時一樣。
import process from 'node:process'
import { parseArgs } from 'node:util'
import { compileExpressionEvaluation, compileExpressionProperty, defineExpression, evaluateExpression, evaluateExpressionProperty } from 'bedrock/expression'

/** 印一列。 */
function print(cells) {
	process.stdout.write(`${cells.join('\t')}\n`)
}

const { values: options } = parseArgs({ options: { only: { type: 'string' }, rounds: { type: 'string', default: '5' } } })

const noun = name => ({ noun: name })
const field = name => ({ field: name })
const integer = value => ({ literal: { type: 'integer', value: String(value) } })
const status = value => ({ literal: { type: 'enum', value } })
const op = (name, ...args) => ({ op: name, args })

const ORDERS = {
	type: { type: 'list', identity: 'id', fields: { id: { type: 'text' }, quantity: { type: 'integer', min: '1', max: '4' }, status: { type: 'enum', values: ['RESERVED', 'SHIPPED', 'RELEASED'] }, expiresAt: { type: 'instant' } } },
}
function order(seed) {
	return { id: `o${seed % 5}`, quantity: String(seed % 4 + 1), status: ['RESERVED', 'SHIPPED', 'RELEASED'][seed % 3], expiresAt: new Date(Date.UTC(2026, 0, 1, seed % 9))
		.toISOString()
		.replace('.000Z', 'Z') }
}
const orders = (seed, count) => Array.from({ length: count }, (_, index) => ({ ...order(seed * 7 + index * 3), id: `o${index}` }))
function now(seed) {
	return new Date(Date.UTC(2026, 0, 1, seed % 12))
		.toISOString()
		.replace('.000Z', 'Z')
}
const stock = { nouns: { stock: { type: { type: 'integer', min: '0' } }, now: { type: { type: 'instant' } }, orders: ORDERS } }
const money = { type: 'money', currency: 'TWD', scale: 2 }
const address = { type: 'record', fields: { city: { type: 'text' }, zip: { type: 'text', optional: true } } }

const CASES = [
	{
		name: '純量：可以試（兩個條件）',
		definition: { nouns: { attempts: { type: { type: 'integer', min: '0' } }, limit: { type: { type: 'integer', min: '0' } }, open: { type: { type: 'boolean' } } }, predicates: { ask: { predicate: op('all', op('lt', noun('attempts'), noun('limit')), op('eq', noun('open'), { literal: { type: 'boolean', value: true } })) } } },
		input: seed => ({ attempts: String(seed % 7), limit: '5', open: seed % 2 === 0 }),
	},
	...[3, 30].map(count => ({
		name: `清單 ${count} 筆：保留量不超過庫存`,
		definition: { ...stock, predicates: { ask: { predicate: op('lte', { op: 'sum', list: 'orders', where: op('eq', field('status'), status('RESERVED')), of: field('quantity') }, noun('stock')) } } },
		input: seed => ({ stock: String(seed % 9), orders: orders(seed, count) }),
	})),
	{
		name: '清單 3 筆、時間：到期的都已經釋放',
		definition: { ...stock, predicates: { ask: { predicate: { op: 'forall', list: 'orders', holds: op('any', op('neq', field('status'), status('RESERVED')), op('gte', op('add', field('expiresAt'), { literal: { type: 'duration', value: 'PT15M' } }), noun('now'))) } } } },
		input: seed => ({ now: now(seed), orders: orders(seed, 3) }),
	},
	{
		name: '金額：含稅的總價（乘、捨入）',
		definition: { nouns: { price: { type: { ...money, min: '0' } }, rate: { type: { type: 'decimal', scale: 4 } }, count: { type: { type: 'integer', min: '0' } } }, formulas: { subtotal: { type: money, expression: op('mul', noun('price'), noun('count')) }, total: { type: money, expression: { op: 'round', arg: op('mul', { formula: 'subtotal' }, op('add', { literal: { type: 'decimal', value: '1' } }, noun('rate'))), scale: 2, rounding: 'half-up' } } } },
		formulas: ['total'],
		input: seed => ({ price: `${seed % 900}.${String(seed % 100)
			.padStart(2, '0')}`, rate: `0.0${seed % 9}5`, count: String(seed % 20) }),
	},
	{
		name: '求不出值：每一筆都可能除以零',
		definition: { ...stock, formulas: { ask: { type: { type: 'integer' }, expression: { op: 'sum', list: 'orders', of: { op: 'div', args: [field('quantity'), noun('stock')], scale: 0, rounding: 'down' } } } } },
		input: seed => ({ stock: String(seed % 2), orders: orders(seed, 3) }),
	},
	{
		name: 'record：選到的那一筆的地址',
		definition: { nouns: { people: { type: { type: 'list', identity: 'id', fields: { id: { type: 'text' }, age: { type: 'integer' }, home: { ...address, optional: true } } } } }, formulas: { ask: { type: { ...address, optional: true }, expression: { op: 'collect', list: 'people', first: true, where: op('gt', field('age'), integer(20)), orderBy: [{ by: field('age') }, { by: field('id') }], of: field('home') } } } },
		input: seed => ({ people: Array.from({ length: 3 }, (_, index) => ({ id: `p${index}`, age: String(15 + (seed + index * 5) % 20), ...(index % 2 ? {} : { home: { city: `c${seed % 4}` } }) })) }),
	},
	{
		name: '效果：純量加一',
		definition: { nouns: { attempts: { type: { type: 'integer', min: '0' } } }, properties: { ask: { followUp: { attempts: op('add', noun('attempts'), integer(1)) }, holds: op('eq', integer(1), integer(1)) } } },
		property: true,
		input: seed => ({ attempts: String(seed % 50) }),
	},
	{
		name: '效果：清單 3 筆，改一筆的狀態',
		definition: { nouns: { ...stock.nouns, target: { type: { type: 'text' } } }, properties: { ask: { followUp: { orders: { op: 'map', set: { status: { op: 'if', condition: op('eq', field('id'), noun('target')), then: status('SHIPPED'), else: field('status') } } } }, holds: op('eq', integer(1), integer(1)) } } },
		property: true,
		input: seed => ({ target: `o${seed % 3}`, orders: orders(seed, 3) }),
	},
	{
		name: '效果：清單 3 筆，移除再新增（edit）',
		definition: { nouns: { ...stock.nouns, target: { type: { type: 'text' } } }, properties: { ask: { followUp: { orders: { edit: { remove: { where: op('eq', field('id'), noun('target')) }, add: [{ record: { id: { literal: { type: 'text', value: 'new' } }, quantity: integer(1), status: status('RESERVED'), expiresAt: noun('now') } }] } } }, holds: op('eq', integer(1), integer(1)) } } },
		property: true,
		input: seed => ({ target: `o${seed % 3}`, now: now(seed), orders: orders(seed, 3) }),
	},
]

function cpu(run) {
	const from = process.cpuUsage()
	run()
	const { user, system } = process.cpuUsage(from)
	return user + system
}
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
function shown(values) {
	return `${median(values)
		.toFixed(2)}（${Math.min(...values)
		.toFixed(2)}–${Math.max(...values)
		.toFixed(2)}）`
}

print(['', '逐次（µs）', '編譯過（µs）', '倍', '編譯一次（µs）'])
for (const { name, definition, formulas, property, input } of CASES.filter(({ name }) => name.includes(options.only ?? ''))) {
	const defined = defineExpression(definition)
	if (!defined.valid)
		throw new Error(`${name} ${JSON.stringify(defined.diagnostics)}`)
	const request = formulas ? { formulas, predicates: [] } : {}
	const make = () => property ? compileExpressionProperty(defined.data, 'ask') : compileExpressionEvaluation(defined.data, request)
	const before = property ? inputs => evaluateExpressionProperty(defined.data, 'ask', inputs) : inputs => evaluateExpression(defined.data, inputs, request)
	const after = make()
	const texts = Array.from({ length: 500 }, (_, seed) => JSON.stringify(input(seed)))
	for (const text of texts) {
		if (JSON.stringify(before(JSON.parse(text))) !== JSON.stringify(after(JSON.parse(text))))
			throw new Error(`${name}：結果不同 ${text}`)
	}
	const measure = (run, calls) => {
		const inputs = Array.from({ length: calls }, (_, index) => JSON.parse(texts[index % texts.length]))
		return cpu(() => inputs.forEach(run)) / calls
	}
	const calls = 20_000
	measure(before, calls)
	measure(after, calls)
	const times = { before: [], after: [], compile: [] }
	for (let round = 0; round < Number(options.rounds); round++) {
		times.before.push(measure(before, calls))
		times.after.push(measure(after, calls))
		times.compile.push(cpu(() => {
			for (let index = 0; index < 200; index++)
				make()
		}) / 200)
	}
	print([name, shown(times.before), shown(times.after), (median(times.before) / median(times.after)).toFixed(1), shown(times.compile)])
}
