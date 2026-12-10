import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { defineDecisionTable } from 'bedrock/decision'
import { afterEach, describe, expect, it } from 'vitest'

import { createUuidV7Generator } from '../src/domain/uuid-v7'
import { buildDerivedIndex, clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { engineSnapshot } from '../src/platform/derived-index/snapshot'
import { blocksMerge, validateDerivedIndex } from '../src/platform/derived-index/validate'
import { decisionTableSize, type StoredDecisionTable, type ValueType } from '../src/platform/semantic/decision-table'
import { compileForCheck, soloContext, uncompiledReason, type LifecycleDomainResolver } from '../src/platform/semantic/decision-table-check'
import { compileDecisionTable, type TypedElement } from '../src/platform/semantic/decision-table-compile'
import { createSemanticNode } from '../src/platform/semantic/nodes'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { expressionWorkspace } from './support/expressions'

// 驗收依據（W-03e review；11 §8〔推得：D250、D343〕「通過 SpecDesk 檢查的表編譯之後一定 define 得過」、「型別超過預留的最壞情形時 define 可能用完工作量；
// 用完時是檢查沒有完成」）：
// - 寫入時的大小計法（`decisionTableSize`）和 `bedrock/decision` 實際花的工作量、快照的值的個數逐單位相同，只有兩處刻意多算：`deny.output` 算成
//   一個 ID 衍生的名稱（34），沒有 `when` 的規則多算一個欄位（1）。用 bedrock 的 `compileTable` 二分找出實際的臨界工作量比對。
// - 型別比預留的最壞情形還大時（Lifecycle 欄的狀態非常多），validate 報建議性的「檢查沒有完成」，不是編譯器的錯誤，不擋 merge。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
})

const newId = createUuidV7Generator()

/** bedrock 檢查決策表的工作量計法的實作（測試用的 oracle：`maxWork` 只給測試調整，公開的 define 固定 10,000,000）。 */
type CompileTable = (value: unknown, maxWork?: number) => Readonly<{ table: unknown } | { diagnostics: readonly unknown[] } | { limit: string }>
async function bedrockCompileTable(): Promise<CompileTable> {
	const path = join(import.meta.dirname, '..', 'packages', 'bedrock', 'src', 'decision', 'table-define.ts')
	return ((await import(/* @vite-ignore */ path)) as { compileTable: CompileTable }).compileTable
}

/** bedrock 實際花的工作量：最小的 `maxWork`，讓檢查不會用完工作量（二分）。 */
function criticalWork(compileTable: CompileTable, table: unknown): number {
	let low = 0
	let high = 1
	while ('limit' in compileTable(table, high)) high *= 2
	while (low < high) {
		const middle = Math.floor((low + high) / 2)
		if ('limit' in compileTable(table, middle)) low = middle + 1
		else high = middle
	}
	return low
}

/** JSON 值的個數（bedrock 的快照每個值算一個，物件的 key 不算）。 */
function jsonValues(value: unknown): number {
	if (Array.isArray(value)) return 1 + value.reduce<number>((total, item) => total + jsonValues(item), 0)
	if (value !== null && typeof value === 'object') return 1 + Object.values(value).reduce<number>((total, item) => total + jsonValues(item), 0)
	return 1
}

/** bedrock 檢查一個型別的工作量：欄位的個數加一；數值型別另外算 `min`、`max`（沒寫時各一）；enum 另外算值的陣列（一加上每個值的長度加一）。 */
function typeWork(type: Readonly<Record<string, unknown>>): number {
	const keys = Object.keys(type).length + 1
	const cost = (value: unknown) => typeof value === 'string' ? value.length + 1 : 1
	if (type.type === 'boolean') return keys
	if (type.type === 'enum') return keys + 1 + (type.values as string[]).reduce((total, value) => total + value.length + 1, 0)
	return keys + cost(type.min) + cost(type.max)
}

describe('the write-time size of a decision table matches bedrock\'s work exactly (11 §8〔推得：D250、D343〕)', () => {
	it('equals the critical work and the snapshot values of the compiled table on random tables, but for the two deliberate overcounts', async () => {
		const compileTable = await bedrockCompileTable()
		let seed = 20_261_210
		const random = (limit: number) => {
			seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0
			return (seed >>> 8) % limit
		}
		const pick = <T>(items: readonly T[]): T => items[random(items.length)]!
		const decimal = (scale: number) => {
			const whole = `${random(2) === 0 ? '-' : ''}${random(100_000)}`
			const digits = random(scale + 1)
			return digits === 0 ? whole : `${whole}.${String(random(10 ** digits)).padStart(digits, '0')}`
		}
		const scaleOf = (type: ValueType) => type.type === 'integer' ? 0 : (type as { scale?: number }).scale ?? 0
		const randomType = (columns: boolean): ValueType => {
			const kind = pick(columns ? ['enum', 'boolean', 'integer', 'decimal', 'money', 'states'] as const : ['enum', 'boolean', 'integer', 'decimal'] as const)
			const range = (scale: number) => columns ? { ...(random(2) === 0 ? { min: decimal(scale) } : {}), ...(random(3) === 0 ? { max: `${100_000 + random(1_000)}` } : {}) } : {}
			if (kind === 'enum') return { type: 'enum', values: Array.from({ length: 1 + random(4) }, (_, index) => ({ id: newId(), value: `v${index}` })) }
			if (kind === 'states') return { type: 'states', states: Array.from({ length: 1 + random(3) }, () => newId()) }
			if (kind === 'boolean') return { type: 'boolean' }
			if (kind === 'integer') return { type: 'integer', ...range(0) }
			const scale = random(4)
			return kind === 'decimal' ? { type: 'decimal', scale, ...range(scale) } : { type: 'money', currency: 'TWD', scale, ...range(scale) }
		}
		const atom = (type: ValueType): unknown => {
			if (type.type === 'enum') return pick(type.values).id
			if (type.type === 'states') return pick(type.states)
			if (type.type === 'boolean') return random(2) === 0
			if (random(2) === 0) return decimal(scaleOf(type))
			const low = random(1_000)
			const lower = random(3) === 0 ? {} : random(2) === 0 ? { gt: String(low) } : { gte: String(low) }
			const upper = Object.keys(lower).length > 0 && random(2) === 0 ? {} : random(2) === 0 ? { lt: String(low + random(1_000)) } : { lte: String(low + random(1_000)) }
			return { ...lower, ...upper }
		}
		const cell = (type: ValueType): unknown => random(3) === 0 ? Array.from({ length: 1 + random(3) }, () => atom(type)) : atom(type)
		const value = (type: ValueType): unknown => type.type === 'enum' ? pick(type.values).id : type.type === 'boolean' ? random(2) === 0 : String(random(1_000))
		let denyTables = 0
		let bareRules = 0
		for (let round = 0; round < 300; round++) {
			const columns: TypedElement[] = Array.from({ length: 1 + random(4) }, () => ({ id: newId(), type: randomType(true) }))
			const outputs: TypedElement[] = Array.from({ length: 1 + random(3) }, () => ({ id: newId(), type: randomType(false) }))
			const when = () => Object.fromEntries(columns.filter(() => random(2) === 0).map(column => [column.id, cell(column.type)]))
			const hitPolicy = pick(['unique', 'first', 'deny-overrides'] as const)
			const denyOutput = pick(outputs)
			const table = {
				id: newId(),
				key: 'random',
				inputs: columns.map(column => ({ id: column.id, source: { noun: newId() } })),
				outputs: outputs.map((output, index) => ({ id: output.id, key: `o${index}`, type: { noun: newId() } })),
				hitPolicy,
				...(hitPolicy === 'deny-overrides' ? { deny: { output: denyOutput.id, values: Array.from({ length: random(3) }, () => value(denyOutput.type)) } } : {}),
				rules: Array.from({ length: random(6) }, (_, index) => ({ id: newId(), key: `r${index}`, ...(random(4) === 0 ? {} : { when: when() }), then: Object.fromEntries(outputs.map(output => [output.id, value(output.type)])) })),
				...(random(2) === 0 ? { infeasible: Array.from({ length: 1 + random(2) }, () => ({ id: newId(), when: when(), why: [{ text: '測試' }] })) } : {}),
			} as unknown as StoredDecisionTable
			const bedrock = compileDecisionTable(table, columns, outputs) as unknown as Record<string, unknown> & { rules: Record<string, unknown>[]; infeasible?: unknown[]; deny?: unknown }
			expect(defineDecisionTable(bedrock)).toMatchObject({ valid: true })
			const size = decisionTableSize(table as unknown as Record<string, unknown>)
			const types = [...Object.values(bedrock.inputs as Record<string, Record<string, unknown>>), ...Object.values(bedrock.outputs as Record<string, Record<string, unknown>>)].reduce((total, type) => total + typeWork(type), 0)
			// 刻意多算的兩處：`deny.output` 算成 ID 衍生的名稱（bedrock 不算它的長度），沒有 `when` 的規則照三個欄位加一算（bedrock 只有兩個欄位）。
			const denyOvercount = bedrock.deny ? 34 : 0
			const bareOvercount = bedrock.rules.filter(rule => !Object.hasOwn(rule, 'when')).length
			denyTables += bedrock.deny ? 1 : 0
			bareRules += bareOvercount
			expect(size.work - denyOvercount - bareOvercount + types + Object.keys(bedrock).length + 1, `round ${round}`).toBe(criticalWork(compileTable, bedrock))
			// 快照的值：規則、不可能的組合、`deny` 的部分逐個相同（陣列本身、型別另外算）。
			expect(size.nodes, `round ${round}`).toBe(bedrock.rules.reduce((total, rule) => total + jsonValues(rule), 0) + (bedrock.infeasible ?? []).reduce<number>((total, item) => total + jsonValues(item), 0) + (bedrock.deny ? jsonValues(bedrock.deny) : 0))
		}
		// 樣本真的涵蓋兩種刻意多算的情形。
		expect(denyTables).toBeGreaterThan(20)
		expect(bareRules).toBeGreaterThan(20)
	}, 120_000)
})

describe('a table whose types exceed the reserve is a check not done, not a compiler error (11 §7.4, §8〔推得：D250、D343〕)', () => {
	/** 一個 Lifecycle 欄、300,000 個狀態（比預留的最壞型別還大）：bedrock 的檢查用完工作量。 */
	const STATES = Array.from({ length: 300_000 }, () => newId())
	const LIFECYCLE = newId()
	const huge: LifecycleDomainResolver = ref => ref.lifecycleId === LIFECYCLE ? { status: 'found', deleted: false, states: STATES, display: 'phase' } : { status: 'lifecycle_missing' }
	const [COLUMN, OUTPUT, RULE] = [newId(), newId(), newId()]
	const table = { id: newId(), key: 'manyStates', inputs: [{ id: COLUMN, source: { lifecycleId: LIFECYCLE } }], outputs: [{ id: OUTPUT, key: 'ok', type: { type: 'boolean' } }], hitPolicy: 'first', rules: [{ id: RULE, key: 'any', then: { [OUTPUT]: true } }] }

	it('reports only an advisory check_incomplete through validate, and does not block the merge', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const feature = await createSemanticNode(engine, 'feature', { title: 'F', summary: 'S' })
		const rule = await createSemanticNode(engine, 'rule', { parent: feature.id, statement: [{ text: '很多狀態' }], decisionTable: table } as never)
		const index = await engine.withReadLock(async () => buildDerivedIndex(engineSnapshot(engine), { ...PRODUCT_WORKSPACE_INDEX, context: { lifecycles: () => huge } }))
		const found = (await validateDerivedIndex(index)).filter(item => item.code.startsWith('decision_table.'))
		expect(found.map(item => [item.level, item.code, item.node, item.path])).toEqual([['advisory', 'decision_table.check_incomplete', rule.id, '/decisionTable']])
		expect(blocksMerge(found)).toEqual([])
	}, 60_000)

	it('says the check was not done, not that the table does not compile, to evaluation and behavior differences', async () => {
		const check = await compileForCheck(table as unknown as StoredDecisionTable, { ...soloContext(RULE, {}), lifecycles: huge }, '/decisionTable')
		expect(check.compiled).toBeUndefined()
		expect(check.findings.map(item => [item.level, item.code])).toEqual([['advisory', 'decision_table.check_incomplete']])
		expect(uncompiledReason(check.findings)).toMatchObject({ code: 'decision_table.check_incomplete', message: expect.stringContaining('too large for the checker') })
		// 真的編譯不出來的（引用不存在）照舊是那個 error。
		const missing = await compileForCheck(table as unknown as StoredDecisionTable, soloContext(RULE, {}), '/decisionTable')
		expect(uncompiledReason(missing.findings)).toMatchObject({ code: 'decision_table.lifecycle_missing' })
	}, 60_000)
})
