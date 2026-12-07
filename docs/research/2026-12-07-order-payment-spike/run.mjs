// 訂單付款 spike：從 repo root 執行 `pnpm run build:packages && node docs/research/2026-12-07-order-payment-spike/run.mjs`。
// 輸出是決定性的（抽樣用固定的 seed），存一份在 output.txt。
import process from 'node:process'
import { defineAll, dependencies, prove, readModel, runExample, sampleProperties } from './compose.mjs'
import { runEntityExperiments } from './entity.mjs'

const out = []
const line = (...parts) => out.push(parts.join(' '))
const section = title => out.push('', `## ${title}`, '')

// 1. 結構（第 1 層）
const models = defineAll()
section('1. 結構檢查（第 1 層）')
line('expression:', models.expression.valid ? 'valid' : JSON.stringify(models.expression.diagnostics))
line('decision:', models.decision.valid ? 'valid' : JSON.stringify(models.decision.diagnostics))
line('lifecycle:', models.lifecycle.valid ? 'valid' : JSON.stringify(models.lifecycle.diagnostics), `(${models.lifecycle.diagnostics.length} diagnostics)`)
if (!models.expression.valid || !models.decision.valid || !models.lifecycle.valid) {
	process.stdout.write(`${out.join('\n')}\n`)
	process.exit(1)
}
const ready = { expression: models.expression, decision: models.decision.data, lifecycle: models.lifecycle }
const normalized = { ...ready, decision: { data: ready.decision } }

// 2. 依賴圖
section('2. 依賴圖（給 Impact 用）')
const graph = dependencies(normalized)
for (const [name, entry] of Object.entries(graph.formulas))
	line(`formula ${name}: nouns [${entry.transitiveNouns.join(', ')}], formulas [${entry.transitiveFormulas.join(', ')}]`)
for (const [name, entry] of Object.entries(graph.predicates))
	line(`predicate ${name}: nouns [${entry.transitiveNouns.join(', ')}], formulas [${entry.transitiveFormulas.join(', ')}]`)
line(`改名詞 coupon 會影響：${graph.dependents.coupon.join(', ')}`)

// 3. 例子（第 2 層）
section('3. 例子表和手寫例子（第 2 層：例子求值一致）')
const examples = readModel('examples.json').rows
const results = examples.map(row => ({ row, ...runExample(normalized, row) }))
for (const { row, actual, findings } of results) {
	const status = findings.length === 0 ? '一致' : [...new Set(findings.map(f => f.kind))].join('+')
	line(`${row.id.padEnd(3)} [${status}] ${row.note}`)
	line(`    total=${actual.total} shipping=${actual.shipping} amountMatches=${actual.amountMatchesTotal} couponOk=${actual.couponWithinSubtotal} → allowed=${actual.allowed} reason=${actual.reason} state=${actual.state}`)
	for (const finding of findings)
		line(`    - ${finding.kind} (${finding.layer}): ${finding.detail}`)
}
const contradictions = results.filter(r => r.findings.some(f => f.kind === 'knownContradiction')).map(r => r.row.id)
const gaps = results.filter(r => r.findings.some(f => f.kind === 'gap')).map(r => r.row.id)
const incomplete = results.filter(r => r.findings.some(f => f.kind === 'incomplete')).map(r => r.row.id)
line('')
line(`已知矛盾：${contradictions.join(', ') || '無'}；缺口：${gaps.join(', ') || '無'}；未完成：${incomplete.join(', ') || '無'}`)

// 4. 抽樣（第 3 層）
section('4. 抽樣性質（第 3 層：只能標成「抽樣通過」）')
const sampled = sampleProperties(normalized, 500, 20261208)
line(`seed ${sampled.seed}，${sampled.count} 筆隨機購物車：${sampled.failures.length === 0 ? '抽樣通過' : `${sampled.failures.length} 筆不通過`}`)
for (const failure of sampled.failures.slice(0, 5))
	line(`    - ${failure.property}: ${JSON.stringify(failure.sample)}`)

// 5. 證明（第 4 層）
section('5. 證明（第 4 層：只限 solver 或有限窮舉處理得了的片段）')
const proofs = prove(normalized)
line(`decision（solver）：status ${proofs.decision.status}`)
for (const result of proofs.decision.results)
	line(`    ${result.target.path.join('/')}: ${result.verdict}${result.vacuous === true ? '（空真）' : ''}`)
line(`lifecycle（有限狀態窮舉）：status ${proofs.lifecycle.status}`)
for (const result of proofs.lifecycle.results)
	line(`    ${result.path.join('/')} (${result.kind}): ${result.status}`)
for (const [name, result] of Object.entries(proofs.expression))
	line(`expression ${name}: ${result.status}（${result.diagnostics.map(d => d.code).join(', ')}）`)

// 6. 撰寫成本：免運門檻從 1000 改成 1500
section('6. 撰寫成本：免運門檻改成 1500')
const changed = JSON.parse(JSON.stringify(readModel('order.expression.json')).replace('"value":"1000"', '"value":"1500"'))
const literalCount = (JSON.stringify(readModel('order.expression.json')).match(/"value":"1000"/g) ?? []).length
const again = defineAll(changed)
const rerun = examples.map(row => ({ row, ...runExample({ ...normalized, expression: again.expression }, row) }))
const stale = rerun.filter(r => r.findings.some(f => f.kind === 'knownContradiction')).map(r => r.row.id)
line(`公式裡要改的地方：${literalCount} 個字面值（shipping 的條件）`)
const healed = contradictions.filter(id => !stale.includes(id))
line(`改了公式之後，一致性檢查標出和新公式矛盾的例子：${stale.join(', ')}`)
line(`原本矛盾、改了之後變成一致的例子：${healed.join(', ') || '無'}（門檻 1500 時，h1 的「1000 也收運費」剛好成立）`)
line('依賴圖列出受影響的公式和 Predicate：', graph.dependents.shipping.join(', '))

// 7. 第 6 題：實體、關係和 aggregate 邊界
section('7. 實體、關係和 aggregate 邊界（第 6 題）')
const entity = runEntityExperiments()
line('A. 單一訂單（明細、付款、退款都是這張訂單底下的 list）：definition', entity.singleOrderValid ? 'valid' : 'invalid')
line(`   退款剛好等於已付款 → refundWithinPaid = ${JSON.stringify(entity.singleOrder.refundWithinPaidExactlyPaid)}`)
line(`   退款超過已付款     → refundWithinPaid = ${JSON.stringify(entity.singleOrder.refundWithinPaidOverPaid)}`)
line('B. 多張訂單放在同一份資料，退款用 orderId 指向訂單：definition', entity.manyOrdersValid ? 'valid' : 'invalid')
line(`   整體寫法（全部退款 ≤ 全部已付款）→ ${JSON.stringify(entity.manyOrders.overallPredicate)}；實際上訂單 1 已經違反（${entity.manyOrders.perOrderTruth.order1}）`)
line(`   組合層逐張切成 aggregate 再求值 → ${JSON.stringify(entity.perOrderInComposition)}`)
line(`C. 用外層 orderId 篩選內層退款的寫法：${JSON.stringify(entity.correlatedAttempt)}`)
line('D. 從名詞產生的 JSON Schema（items 的 unitPrice）：', JSON.stringify(entity.jsonSchema.properties.items.items.properties.unitPrice))

process.stdout.write(`${out.join('\n').trimStart()}\n`)
