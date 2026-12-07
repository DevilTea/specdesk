// 訂單付款 spike 的組合層（D307：把引用接起來、求值、一致性檢查都在 specdesk 這一邊，不放進 bedrock）。
// 這是研究用的原型，不是 specdesk 的實作；只用 bedrock 的公開 API。
import { readFileSync } from 'node:fs'
import { analyzeDecision, defineDecision, evaluateDecision } from 'bedrock/decision'
import { defineExpression, evaluateExpression, getExpressionDependencies, proveExpression } from 'bedrock/expression'
import { defineLifecycle, getEnabledEvents, getInitialState, transition, verifyLifecycleAssertions } from 'bedrock/lifecycle'

const here = new URL('.', import.meta.url)
export function readModel(name) {
	const { $comment: _comment, ...data } = JSON.parse(readFileSync(new URL(`model/${name}`, here), 'utf8'))
	return data
}

/** 三個模型都要通過各自的結構檢查（第 1 層證據）。 */
export function defineAll(expressionData = readModel('order.expression.json')) {
	const expression = defineExpression(expressionData)
	const decision = defineDecision(readModel('order.decision.json'))
	const lifecycle = defineLifecycle(readModel('order.lifecycle.json'))
	return { expression, decision, lifecycle }
}

const FORMULAS = ['subtotal', 'discounted', 'shipping', 'total']
const PREDICATES = ['amountMatchesTotal', 'couponWithinSubtotal']

/**
 * 一個例子跑過三層：expression 算公式和 Predicate → decision 用算出來的值選結果 → lifecycle 依結果發動條件事件。
 * 回傳每一層的值，以及和例子的預期不一致的地方。
 */
export function runExample(models, row) {
	const inputs = {
		items: row.items.map(([unitPrice, quantity]) => ({ unitPrice, quantity })),
		coupon: row.coupon,
		paymentAmount: row.paymentAmount,
		paymentMethod: row.paymentMethod,
	}
	const findings = []
	const actual = {}
	const evaluated = evaluateExpression(models.expression.data, inputs, { formulas: FORMULAS, predicates: PREDICATES })
	if (!evaluated.success)
		return { id: row.id, actual, findings: [{ kind: 'incomplete', layer: 'expression', detail: evaluated.diagnostics.map(d => `${d.code} ${d.path.join('/')}`).join('; ') }] }
	for (const [name, item] of Object.entries({ ...evaluated.formulas, ...evaluated.predicates })) {
		if (item.status === 'failed') {
			// 公式求不出值是「未完成」（D306）。
			findings.push({ kind: 'incomplete', layer: 'expression', detail: `${name}: ${item.diagnostic.code}` })
			continue
		}
		actual[name] = typeof item.value === 'boolean' ? item.value : item.value.value
	}
	// decision 的輸入來自 expression：Predicate 的結果和公式的值，不重寫規則。
	if (actual.amountMatchesTotal !== undefined && actual.total !== undefined) {
		const decided = evaluateDecision(models.decision.data, {
			amountMatches: { type: 'boolean', value: actual.amountMatchesTotal },
			method: { type: 'enum', value: row.paymentMethod },
			total: { type: 'number', value: actual.total },
		})
		if (decided.success) {
			actual.allowed = decided.output.fields.allowed.value
			actual.reason = decided.output.fields.reason.value
		}
		else {
			findings.push({ kind: 'incomplete', layer: 'decision', detail: decided.diagnostics.map(d => d.code).join('; ') })
		}
	}
	// lifecycle 只管付款之後的轉換：決策允許就發動 paymentAccepted，否則 paymentRejected。
	if (actual.allowed !== undefined) {
		const definition = models.lifecycle
		let snapshot = getInitialState(definition)
		snapshot = transition(definition, snapshot, 'submit').transition.target
		const step = transition(definition, snapshot, actual.allowed ? 'paymentAccepted' : 'paymentRejected')
		snapshot = step.transition.target
		actual.state = snapshot.orderPayment
		// 已付款之後不能再付款：模型裡 paid 沒有可以發動的事件，不需要在 decision 寫一條規則。
		if (actual.state === 'paid' && (transition(definition, snapshot, 'paymentAccepted') !== undefined || getEnabledEvents(definition, snapshot).length !== 0))
			findings.push({ kind: 'knownContradiction', layer: 'lifecycle', detail: 'paid still accepts a payment event' })
	}
	// 例子的預期和算出來的值比對：不一致是已知矛盾（D306 的「結論不同是已知矛盾」，仍以既有決定為準）。
	for (const [name, expected] of Object.entries(row.expect)) {
		if (!(name in actual))
			continue
		if (actual[name] !== expected)
			findings.push({ kind: 'knownContradiction', layer: layerOf(name), detail: `${name}: example says ${JSON.stringify(expected)}, model gives ${JSON.stringify(actual[name])}` })
	}
	// 跨層的缺口：合規 Predicate 不成立，決策卻允許。案例沒有說這時要怎麼辦（見報告）。
	if (actual.couponWithinSubtotal === false && actual.allowed === true)
		findings.push({ kind: 'gap', layer: 'composition', detail: 'couponWithinSubtotal is false but the decision allows the payment; the case does not say what should happen' })
	return { id: row.id, actual, findings }
}

function layerOf(name) {
	if (FORMULAS.includes(name) || PREDICATES.includes(name))
		return 'expression'
	return name === 'state' ? 'lifecycle' : 'decision'
}

/** 決定性的偽亂數（mulberry32），抽樣可以重現。 */
export function random(seed) {
	let a = seed >>> 0
	return () => {
		a = (a + 0x6D2B79F5) >>> 0
		let t = a
		t = Math.imul(t ^ (t >>> 15), t | 1)
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296
	}
}

/** 第 3 層：抽樣檢查性質。只能標成「抽樣通過」，不是證明。 */
export function sampleProperties(models, count, seed) {
	const next = random(seed)
	const pick = max => Math.floor(next() * (max + 1))
	const failures = []
	for (let i = 0; i < count; i++) {
		const items = Array.from({ length: pick(4) }, () => [String(pick(3000)), String(1 + pick(5))])
		const coupon = String(pick(2000))
		const paymentMethod = next() < 0.5 ? 'card' : 'cashOnDelivery'
		const probe = evaluateExpression(models.expression.data, { items: items.map(([unitPrice, quantity]) => ({ unitPrice, quantity })), coupon, paymentAmount: '0', paymentMethod }, { formulas: ['total'], predicates: [] })
		const total = probe.success && probe.formulas.total.status === 'value' ? probe.formulas.total.value.value : undefined
		const row = { id: `s${i}`, items, coupon, paymentAmount: total ?? '0', paymentMethod, expect: {} }
		const { actual, findings } = runExample(models, row)
		const discounted = BigInt(actual.discounted)
		const checks = {
			'total = discounted + shipping': BigInt(actual.total) === discounted + BigInt(actual.shipping),
			'shipping is 0 exactly when discounted >= 1000': (actual.shipping === '0') === (discounted >= 1000n),
			'discounted is never negative': discounted >= 0n,
			'paying the total is allowed unless cash on delivery over 20000': actual.allowed === !(paymentMethod === 'cashOnDelivery' && BigInt(actual.total) > 20000n),
			'an allowed payment ends in paid': !actual.allowed || actual.state === 'paid',
		}
		for (const [name, ok] of Object.entries(checks)) {
			if (!ok)
				failures.push({ sample: row, property: name, actual })
		}
		if (findings.some(f => f.kind === 'incomplete'))
			failures.push({ sample: row, property: 'evaluation completes', findings })
	}
	return { count, seed, failures }
}

/** 第 4 層：每一層能證明的部分。expression 沒有 solver，一律回報檢查沒有完成。 */
export function prove(models) {
	const decision = analyzeDecision(models.decision.data, { kind: 'assertion', targets: Object.keys(readModel('order.decision.json').assertions).map(name => ({ path: ['assertions', name], invocationPath: [] })) })
	const lifecycle = verifyLifecycleAssertions(models.lifecycle)
	const expression = Object.fromEntries(['amountMatchesTotal', 'couponWithinSubtotal'].map(name => [name, proveExpression(models.expression.data, name)]))
	return { decision, lifecycle, expression }
}

export function dependencies(models) {
	return getExpressionDependencies(models.expression.data)
}
