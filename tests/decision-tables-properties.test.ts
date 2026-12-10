import { rm } from 'node:fs/promises'

import fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'

import { canonicalJsonStringify } from '../src/domain/canonical-json'
import type { JsonObject } from '../src/domain/validation'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { normalizeDecisionTable, type StoredDecisionTable } from '../src/platform/semantic/decision-table'
import { checkDecisionTable, type LifecycleDomainResolver } from '../src/platform/semantic/decision-table-check'
import { convertDecisionTables, decisionTableKeyView } from '../src/platform/semantic/decision-table-key-view'
import { ExpressionWorld, type WorldResource } from '../src/platform/semantic/expression-world'
import { lifecycleColumnDisplay } from '../src/platform/semantic/lifecycle-check'
import { lifecycleModelOf, type LifecycleModel } from '../src/platform/semantic/lifecycle-model'
import { clearNameCache } from '../src/platform/semantic/names'
import { readSemanticNodeById } from '../src/platform/semantic/reads'
import { brief, expressionWorkspace, indexOf, revisionOf, validate, write } from './support/expressions'
import { writeExitTables } from './support/decision-tables'

// 驗收依據（W-03e 驗收第 2 點；11 §8「編譯名稱照 D337 用 ID 衍生的名稱」〔推得：D337、D343〕、11 §2「讀取的 key 檢視只在名稱原樣寫回會解析回同一個
// ID 時寫名稱」〔推得：D324、D341〕）：
// - 任意改 `key`（名詞、公式、Predicate、決策表、輸出、規則、Lifecycle 的機器、member、狀態、事件的 `key`，和 enum 的 `value`）不改變編譯結果和
//   任何分析結果（分析的區域、guard、診斷的代碼、等級和位置；訊息顯示名稱，不在比較範圍）。
// - 讀到的 key 檢視原樣寫回，存放的內容逐字相同，不論哪些定義已刪除、哪些名稱重複。
// 樣本是結束條件 3 的兩張表，加上一張用公式、Predicate、直接寫的 enum、`{ noun }` 輸出、數值區間、不可能的組合和 guard 的表。

const RUNS = Number(process.env.SPECDESK_PROPERTY_RUNS ?? 60)
const TIMEOUT = Math.max(60_000, RUNS * 400)

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearNameCache()
})

const noun = (key: string, type: unknown) => ({ key, title: key, definition: `${key}。`, type })

/** 樣本 Workspace：兩張結束條件 3 的表，加上一張什麼都用到的表。回傳衍生索引裡的資源。 */
async function corpus() {
	const { engine } = await expressionWorkspace(cleanup)
	const ids = await writeExitTables(engine)
	const feature = (await write(engine, [{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '運費', summary: 'S' } }])).aliases['tmp:f']!
	const result = await write(engine, [
		{ op: 'create', kind: 'noun', data: noun('parcelWeight', { type: 'decimal', scale: 1, min: '0', unit: 'kg' }) },
		{ op: 'create', kind: 'noun', data: noun('region', { type: 'enum', values: ['north', 'south', 'island'] }) },
		{ op: 'create', kind: 'noun', data: noun('rejectReason', { type: 'enum', values: ['none', 'tooHeavy', 'island'] }) },
		{ op: 'create', kind: 'rule', alias: 'tmp:fee', data: {
			parent: feature,
			statement: '運費依重量和地區決定。',
			anchors: [{ lifecycleId: ids.lifecycle, event: 'credentialsFailed', kind: 'condition' }],
			expression: {
				formulas: { volumetric: { type: { type: 'decimal', scale: 1 }, expression: { op: 'mul', args: [{ noun: 'parcelWeight' }, { literal: { type: 'decimal', value: '2', unit: '1/kg' } }] } } },
				predicates: { remote: { predicate: { op: 'eq', args: [{ noun: 'region' }, { literal: { type: 'enum', value: 'island' } }] } } },
			},
			decisionTable: {
				key: 'shippingFee',
				inputs: ['parcelWeight', 'region', 'volumetric', 'remote', { lifecycleId: ids.lifecycle, member: ['cred'] }],
				outputs: [{ key: 'fee', type: { type: 'integer', min: '0' } }, { key: 'reason', type: { noun: 'rejectReason' } }, { key: 'band', type: { type: 'enum', values: ['small', 'large'] } }],
				hitPolicy: 'deny-overrides',
				deny: { output: 'reason', values: ['tooHeavy', 'island'] },
				infeasible: [{ when: { region: 'island', parcelWeight: { gt: '100' } }, why: '離島不收 100 公斤以上的包裹' }],
				rules: [
					{ key: 'light', when: { parcelWeight: { lte: '5' }, remote: false }, then: { fee: '60', reason: 'none', band: 'small' }, why: '5 公斤以下 60 元' },
					{ key: 'heavy', when: { parcelWeight: [{ gt: '5', lt: '20' }, '20'], cred: 'valid' }, then: { fee: '120', reason: 'none', band: 'large' } },
					{ key: 'tooHeavy', when: { volumetric: { gt: '60' } }, then: { fee: '0', reason: 'tooHeavy', band: 'large' } },
					{ key: 'island', when: { remote: true }, then: { fee: '0', reason: 'island', band: 'small' } },
				],
				guards: [{ event: 'credentialsFailed', output: 'band', values: ['large'] }],
			},
		} },
	])
	const index = await indexOf(engine)
	const resources = index.resources.filter(resource => ['noun', 'rule', 'feature', 'lifecycle'].includes(resource.kind)).map(resource => ({ kind: resource.kind, id: resource.id, deleted: resource.deleted, data: resource.data })) as WorldResource[]
	return { engine, resources, rules: [ids.projectRule, ids.gitRule, result.aliases['tmp:fee']!] }
}

/** 資源裡的 Lifecycle 模型和決策表要的解析（和 `lifecycleDomainResolver` 相同的結果）。 */
function lifecyclesOf(resources: readonly WorldResource[]): Readonly<{ lookup: (id: string) => LifecycleModel | undefined; resolver: LifecycleDomainResolver }> {
	const models = new Map(resources.filter(resource => resource.kind === 'lifecycle').map(resource => [resource.id, { deleted: resource.deleted, model: lifecycleModelOf(resource.data)! }]))
	return {
		lookup: id => models.get(id)?.model,
		resolver: (ref) => {
			const found = models.get(ref.lifecycleId)
			if (!found) return { status: 'lifecycle_missing' }
			const machine = found.model.memberMachine(ref.member)
			if (!machine.ok) return { status: 'member_missing', deleted: found.deleted }
			return { status: 'found', deleted: found.deleted, states: found.model.statesOf(machine.machine), label: state => found.model.keyOf(state) ?? state, display: lifecycleColumnDisplay(found.model, ref.member) }
		},
	}
}

/** 每張表的編譯結果和分析（以 ID 寫）、診斷的代碼、等級和位置。 */
async function analysis(resources: readonly WorldResource[], rules: readonly string[]): Promise<string> {
	const world = new ExpressionWorld(resources)
	const { resolver } = lifecyclesOf(resources)
	const out: unknown[] = []
	for (const rule of rules) {
		const table = world.rule(rule)!.data.decisionTable as unknown as StoredDecisionTable
		const check = await checkDecisionTable(table, { world, lifecycles: resolver }, '/decisionTable')
		out.push({ bedrock: check.compiled?.bedrock, analysis: check.analysis, findings: check.findings.map(item => [item.level, item.code, item.path]) })
	}
	return canonicalJsonStringify(out as never)
}

// 測試裡改寫存放內容的任意欄位：型別不是比較的對象。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Mutable = Record<string, any>

/** 改掉每一個 `key` 和 enum 的 `value`（ID 不動）。 */
function renamed(resources: readonly WorldResource[], key: (old: string) => string, value: (old: string) => string): WorldResource[] {
	return resources.map((resource) => {
		const data = structuredClone(resource.data) as Mutable
		const enumValues = (type: Mutable | undefined) => {
			if (type?.type === 'enum') for (const item of type.values) item.value = value(item.value)
		}
		if (resource.kind === 'noun') {
			data.key = key(data.key)
			enumValues(data.type)
		}
		if (resource.kind === 'rule') {
			for (const section of ['formulas', 'predicates']) for (const element of Object.values(data.expression?.[section] ?? {}) as Mutable[]) element.key = key(element.key)
			if (data.decisionTable) {
				data.decisionTable.key = key(data.decisionTable.key)
				for (const output of data.decisionTable.outputs) {
					output.key = key(output.key)
					enumValues(output.type)
				}
				for (const rule of data.decisionTable.rules) rule.key = key(rule.key)
			}
		}
		if (resource.kind === 'lifecycle') {
			for (const machine of Object.values(data.machines) as Mutable[]) {
				machine.key = key(machine.key)
				for (const field of ['states', 'members', 'events']) for (const element of Object.values(machine[field] ?? {}) as Mutable[]) element.key = key(element.key)
			}
		}
		return { ...resource, data: data as JsonObject }
	})
}

function allKeys(resources: readonly WorldResource[]): Readonly<{ keys: readonly string[]; values: readonly string[] }> {
	const keys = new Set<string>()
	const values = new Set<string>()
	renamed(resources, (old) => {
		keys.add(old)
		return old
	}, (old) => {
		values.add(old)
		return old
	})
	return { keys: [...keys], values: [...values] }
}

describe('decision table properties (W-03e acceptance 2; 11 §2, §8, D337, D343)', () => {
	it('compiles and analyses the same way under any renaming of keys and enum values', { timeout: TIMEOUT }, async () => {
		const { resources, rules } = await corpus()
		const before = await analysis(resources, rules)
		// 樣本裡真的有缺口、矛盾和 guard 的結果（否則性質是空的）。
		expect(before).toContain('decision_table.gap')
		expect(before).toContain('decision_table.contradiction')
		expect(before).toContain('"guards"')
		const { keys, values } = allKeys(resources)
		const name = fc.stringMatching(/^[a-z][A-Za-z0-9]{0,12}$/u)
		const transport = fc.stringMatching(/^[A-Za-z_][\w ]{0,10}\w$/u)
		await fc.assert(fc.asyncProperty(fc.uniqueArray(name, { minLength: keys.length, maxLength: keys.length, selector: item => item.toLowerCase() }), fc.uniqueArray(transport, { minLength: values.length, maxLength: values.length }), async (names, newValues) => {
			const keyMap = new Map(keys.map((key, index) => [key, names[index]!]))
			const valueMap = new Map(values.map((value, index) => [value, newValues[index]!]))
			expect(await analysis(renamed(resources, key => keyMap.get(key)!, value => valueMap.get(value)!), rules)).toBe(before)
		}), { numRuns: RUNS })
	})

	it('reads any stored table as a key view that writes back to the same stored content, whatever is deleted or shares a name', { timeout: TIMEOUT }, async () => {
		const { resources, rules } = await corpus()
		const pool = ['projectOperation', 'gitOperation', 'gitSignal', 'parcelWeight', 'region', 'remote', 'volumetric', 'setup', 'cred']
		const nouns = resources.filter(resource => resource.kind === 'noun').map(resource => resource.id)
		const deletable = resources.filter(resource => resource.kind !== 'rule' || !rules.includes(resource.id)).map(resource => resource.id)
		const state = fc.record({
			deleted: fc.subarray(deletable),
			// 名詞可以改成同一個名稱、和 Lifecycle member 的 key 撞名（同步帶進來的重複；顯示名稱撞在一起）。
			nounKeys: fc.array(fc.constantFrom(...pool), { minLength: nouns.length, maxLength: nouns.length }),
			tableKeys: fc.array(fc.constantFrom(...pool), { minLength: rules.length, maxLength: rules.length }),
			// enum 的傳輸值改成像 ID 的字串（寫回時會被當成 ID）、或從名詞拿掉（儲存格指向不存在的 enum 值）：讀取要寫 ID。
			idLikeValue: fc.boolean(),
			droppedValue: fc.boolean(),
		})
		const unexpected = (): string => {
			throw new Error('writing back the read key view must not issue a new ID')
		}
		await fc.assert(fc.asyncProperty(state, async ({ deleted, nounKeys, tableKeys, idLikeValue, droppedValue }) => {
			const mutated: WorldResource[] = resources.map((resource) => {
				const data = structuredClone(resource.data) as Mutable
				if (resource.kind === 'noun') data.key = nounKeys[nouns.indexOf(resource.id)]
				if (resource.kind === 'noun' && data.type?.type === 'enum') {
					if (idLikeValue) data.type.values[0].value = '019ae000-0000-7000-8000-00000000beef'
					if (droppedValue && data.type.values.length > 1) data.type.values = data.type.values.slice(1)
				}
				if (resource.kind === 'rule' && rules.includes(resource.id)) data.decisionTable.key = tableKeys[rules.indexOf(resource.id)]
				return { ...resource, deleted: deleted.includes(resource.id), data: data as JsonObject }
			})
			const world = new ExpressionWorld(mutated)
			const { lookup } = lifecyclesOf(mutated)
			for (const rule of rules) {
				const data = world.rule(rule)!.data
				const view = decisionTableKeyView(data.decisionTable, world, lookup, rule, data.anchors)
				const stripped = new ExpressionWorld(mutated.map(resource => resource.id === rule ? { ...resource, data: Object.fromEntries(Object.entries(resource.data).filter(([field]) => field !== 'decisionTable')) as JsonObject } : resource))
				const [converted] = convertDecisionTables([{ rule, input: structuredClone(view), existing: data.decisionTable, path: '/decisionTable', anchors: data.anchors }], stripped, lookup, unexpected)
				expect(converted!.issues, JSON.stringify(view)).toEqual([])
				expect(canonicalJsonStringify(normalizeDecisionTable(converted!.table as unknown as StoredDecisionTable))).toBe(canonicalJsonStringify(data.decisionTable))
			}
		}), { numRuns: RUNS })
	})

	it('validate reports the same decision table diagnostics after renaming nouns and enum values through the batch write', async () => {
		const { engine, resources } = await corpus()
		const tableFindings = async () => (await validate(engine)).filter(item => item.code.startsWith('decision_table.')).map(item => [item.level, item.code, item.file, item.path])
		const before = await tableFindings()
		expect(before.length).toBeGreaterThan(0)
		expect(brief(await validate(engine), ['validation.name'])).toEqual([])
		for (const resource of resources.filter(item => item.kind === 'noun')) {
			const data = (await readSemanticNodeById(engine, resource.id)).view!.node.data as { key: string; type: { values?: { value: string }[] } }
			const type = data.type.values ? { ...data.type, values: data.type.values.map(item => ({ ...item, value: `${item.value}X` })) } : data.type
			await write(engine, [{ op: 'update', id: resource.id, data: { ...data, type, key: `${data.key}Renamed` } }], { [resource.id]: await revisionOf(engine, 'noun', resource.id) })
		}
		expect(await tableFindings()).toEqual(before)
	})
})
