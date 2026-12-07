// 第 6 題：「名詞和資料」只靠 record 的 list 加上 Predicate 夠不夠？用訂單、明細、付款、退款實際試。
// 也試著從名詞產生 JSON Schema（OpenAPI 的 schema 和範例資料 schema 都是 JSON Schema 的方言），看哪些語意會掉。
import { defineExpression, evaluateExpression } from 'bedrock/expression'

const twd = { type: 'money', currency: 'TWD', scale: 0, min: '0' }
const money = value => ({ literal: { type: 'money', currency: 'TWD', value } })

/** A. 單一張訂單（aggregate 就是一張訂單）：明細、付款、退款都是這張訂單底下的 list。 */
export const singleOrder = {
	nouns: {
		items: { type: { type: 'list', item: { unitPrice: twd, quantity: { type: 'integer', min: '1' } } } },
		payments: { type: { type: 'list', item: { amount: twd, status: { type: 'enum', values: ['captured', 'voided'] } } } },
		refunds: { type: { type: 'list', item: { amount: twd } } },
	},
	formulas: {
		subtotal: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'sum', list: 'items', of: { op: 'mul', args: [{ field: 'unitPrice' }, { field: 'quantity' }] } } },
		paid: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'sum', list: 'payments', of: { field: 'amount' }, where: { op: 'eq', args: [{ field: 'status' }, { literal: { type: 'enum', value: 'captured' } }] } } },
		refunded: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'sum', list: 'refunds', of: { field: 'amount' } } },
	},
	predicates: {
		// 跨「實體」的 invariant：退款總額 ≤ 已付款。在同一個 aggregate 裡，sum 加 Predicate 就寫得出來。
		refundWithinPaid: { predicate: { op: 'lte', args: [{ formula: 'refunded' }, { formula: 'paid' }] } },
	},
}

/** B. 多張訂單放在同一份資料：退款用 orderId 指向訂單。想寫「每一張訂單的退款總額 ≤ 那張訂單的已付款」。 */
export const manyOrders = {
	nouns: {
		orders: { type: { type: 'list', item: { orderId: { type: 'integer' }, paid: twd } } },
		refunds: { type: { type: 'list', item: { orderId: { type: 'integer' }, amount: twd } } },
	},
	formulas: {
		// 嘗試：在 orders 的 sum 裡再對 refunds 加總，並用外層的 orderId 篩選。現在的 Expression 沒有辦法引用外層那一筆，
		// sum 也不能巢狀，所以只能寫成「全部退款 ≤ 全部已付款」，這和要表達的 invariant 不等價。
		allRefunded: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'sum', list: 'refunds', of: { field: 'amount' } } },
		allPaid: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'sum', list: 'orders', of: { field: 'paid' } } },
	},
	predicates: {
		refundWithinPaidOverall: { predicate: { op: 'lte', args: [{ formula: 'allRefunded' }, { formula: 'allPaid' }] } },
	},
}

/** 把巢狀的、引用外層的寫法交給 defineExpression，記錄它拒絕的原因。 */
export const correlatedAttempt = {
	nouns: manyOrders.nouns,
	formulas: {
		worstOrder: {
			type: { type: 'money', currency: 'TWD', scale: 0 },
			expression: { op: 'sum', list: 'orders', of: { op: 'sub', args: [
				{ op: 'sum', list: 'refunds', of: { field: 'amount' }, where: { op: 'eq', args: [{ field: 'orderId' }, { field: 'orderId' }] } },
				{ field: 'paid' },
			] } },
		},
	},
}

export function runEntityExperiments() {
	const report = {}
	const single = defineExpression(singleOrder)
	report.singleOrderValid = single.valid
	if (single.valid) {
		const ok = evaluateExpression(single.data, { items: [{ unitPrice: '500', quantity: '2' }], payments: [{ amount: '1000', status: 'captured' }, { amount: '1000', status: 'voided' }], refunds: [{ amount: '300' }, { amount: '700' }] })
		const over = evaluateExpression(single.data, { items: [{ unitPrice: '500', quantity: '2' }], payments: [{ amount: '1000', status: 'captured' }], refunds: [{ amount: '600' }, { amount: '500' }] })
		report.singleOrder = {
			refundWithinPaidExactlyPaid: ok.success && ok.predicates.refundWithinPaid,
			refundWithinPaidOverPaid: over.success && over.predicates.refundWithinPaid,
		}
	}
	const many = defineExpression(manyOrders)
	report.manyOrdersValid = many.valid
	if (many.valid) {
		// 訂單 1 付 1000、退 1200（違反），訂單 2 付 1000、退 0：整體 1200 ≤ 2000 卻通過，抓不到違反的那一張。
		const result = evaluateExpression(many.data, { orders: [{ orderId: '1', paid: '1000' }, { orderId: '2', paid: '1000' }], refunds: [{ orderId: '1', amount: '1200' }] })
		report.manyOrders = { overallPredicate: result.success && result.predicates.refundWithinPaidOverall, perOrderTruth: { order1: '1200 > 1000 (violated)', order2: '0 <= 1000' } }
		// 組合層的替代：在 specdesk 這邊逐張訂單切出 aggregate，各自用單一訂單的定義求值。
		const perOrder = [{ orderId: '1', paid: '1000' }, { orderId: '2', paid: '1000' }].map((order) => {
			const definition = defineExpression({ nouns: { paid: { type: twd }, refunds: { type: { type: 'list', item: { amount: twd } } } }, formulas: { refunded: { type: { type: 'money', currency: 'TWD', scale: 0 }, expression: { op: 'sum', list: 'refunds', of: { field: 'amount' } } } }, predicates: { refundWithinPaid: { predicate: { op: 'lte', args: [{ formula: 'refunded' }, { noun: 'paid' }] } } } })
			const refunds = [{ orderId: '1', amount: '1200' }].filter(refund => refund.orderId === order.orderId).map(({ amount }) => ({ amount }))
			const result = evaluateExpression(definition.data, { paid: order.paid, refunds })
			return [order.orderId, result.success && result.predicates.refundWithinPaid]
		})
		report.perOrderInComposition = Object.fromEntries(perOrder)
	}
	const correlated = defineExpression(correlatedAttempt)
	report.correlatedAttempt = correlated.valid ? 'accepted' : correlated.diagnostics.map(d => `${d.code} at ${d.path.join('/')}`)
	report.jsonSchema = nounsToJsonSchema(singleOrder.nouns)
	return report
}

/**
 * 從名詞產生 JSON Schema（OpenAPI 3.1 的 schema 物件就是 JSON Schema 2020-12）。數值用十進位字串，幣別和 scale 放進
 * pattern 和 `x-` 擴充欄位；反過來從 OpenAPI 推回名詞時，這些語意只能靠擴充欄位保留。
 */
export function nounsToJsonSchema(nouns) {
	const scalar = (type) => {
		switch (type.type) {
			case 'boolean':
				return { type: 'boolean' }
			case 'enum':
				return { type: 'string', enum: type.values }
			case 'integer':
				return { 'type': 'string', 'pattern': '^-?(0|[1-9][0-9]*)$', 'x-bedrock-type': 'integer', ...bounds(type) }
			default: {
				const fraction = type.scale ? `(\\.[0-9]{1,${type.scale}})?` : ''
				return { 'type': 'string', 'pattern': `^-?(0|[1-9][0-9]*)${fraction}$`, 'x-bedrock-type': type.type, 'x-bedrock-scale': type.scale, ...(type.currency ? { 'x-bedrock-currency': type.currency } : {}), ...bounds(type) }
			}
		}
	}
	const bounds = type => ({ ...(type.min ? { 'x-bedrock-min': type.min } : {}), ...(type.max ? { 'x-bedrock-max': type.max } : {}) })
	const properties = {}
	for (const [name, noun] of Object.entries(nouns)) {
		properties[name] = noun.type.type === 'list'
			? { type: 'array', ...(noun.type.maxItems === undefined ? {} : { maxItems: noun.type.maxItems }), items: { type: 'object', additionalProperties: false, required: Object.keys(noun.type.item), properties: Object.fromEntries(Object.entries(noun.type.item).map(([field, type]) => [field, scalar(type)])) } }
			: scalar(noun.type)
	}
	return { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', additionalProperties: false, required: Object.keys(nouns), properties }
}

export { money }
