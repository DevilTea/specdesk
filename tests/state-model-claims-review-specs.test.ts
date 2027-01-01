import { rm } from 'node:fs/promises'

import { afterAll, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { converted } from './support/real-claims'
import { claimSpace, SYSTEM } from './support/state-claim'
import { type Json, lifecycle, rule, TEXT, yes } from './support/state-model'

// 第三次複查另外寫的小規格（docs/research/2026-12-23-state-model-spike/checks/rd/，docs/plan/state-model.md §3.3）。只用那裡的規格和主張，不跑 prototype 的引擎：`h.mjs` 換成只記下題目的。
// 答案照 17 章寫在這裡，和檔案裡的預期不同的寫明原因。`eventually`、`mustRun` 和時間（`outside: increasing`）到 4b 才有，那些題目不在這裡。

vi.setConfig({ testTimeout: 180_000 })

type Item = Readonly<{ kind: string; data: Json }>
const asked = vi.hoisted(() => new Map<string, unknown>())
vi.mock('../docs/research/2026-12-23-state-model-spike/checks/rd/h.mjs', async () => {
	const tools = await import('../docs/research/2026-12-23-state-model-spike/engine/b.mjs' as string) as Record<string, unknown>
	return {
		...tools,
		lc: (key: string, initial: string, states: unknown) => ({ kind: 'lifecycle', data: { key, initial, states } }),
		env: (key: string, changes: unknown = [], more: object = {}) => ({ key, kind: 'failure', source: 'environment', changes, ...more }),
		txt: (value: string) => ({ literal: { type: 'text', value } }),
		absent: { absent: true },
		is: (item: unknown) => ({ op: 'isPresent', args: [item] }),
		ex: (list: string, as: string, holds?: unknown) => ({ op: 'exists', list, as, ...(holds ? { holds } : {}) }),
		ask: (title: string, _want: string, batch: unknown) => void asked.set(title, batch),
	}
})

const cleanup: string[] = []
afterAll(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

/** 一份檔案裡的題目（一份只會執行一次）；`s1` 看是不是直接執行它。 */
const loaded = new Map<string, ReadonlyMap<string, readonly Item[]>>()
async function questions(file: string): Promise<ReadonlyMap<string, readonly Item[]>> {
	const known = loaded.get(file)
	if (known) return known
	const { argv } = process
	process.argv = [argv[0]!, `${file}.mjs`]
	asked.clear()
	try { await import(`../docs/research/2026-12-23-state-model-spike/checks/rd/${file}.mjs`) }
	finally { process.argv = argv }
	const found = new Map(asked as Map<string, readonly Item[]>)
	loaded.set(file, found)
	return found
}

const isJson = (value: unknown): value is Json => value !== null && typeof value === 'object' && !Array.isArray(value)
const CONDITIONS: ReadonlySet<string> = new Set(['holds', 'where', 'condition', 'predicate', 'assert', 'when', 'after', 'never', 'until'])
/** 布林的值當條件用時，產品要寫成比較。 */
function asConditions(value: unknown, condition = false): unknown {
	if (Array.isArray(value)) return value.map(item => asConditions(item, condition))
	if (!isJson(value)) return value
	if (condition && ('noun' in value || 'field' in value || 'literal' in value)) return yes(value)
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, asConditions(item, CONDITIONS.has(key) || (key === 'args' && ['all', 'any', 'not'].includes(String(value.op))))]))
}
/**
 * prototype 收、產品沒有的寫法：清單的 `effect` 寫成原本的清單（改成不寫、也不列進 `changes`，意思一樣）；名詞的型別是 `ref`（改成文字，`choices` 的限制加上「在那份清單裡」）。
 */
function productForm(items: readonly Item[]): readonly Item[] {
	const refs = new Map(items.flatMap(({ kind, data }) => kind === 'noun' && (data.type as Json).type === 'ref' ? [[String(data.key), String((data.type as Json).list)] as const] : []))
	const same = new Set(items.flatMap(({ data }) => ((data.expression as Json | undefined)?.effects as readonly Json[] | undefined ?? []).flatMap(({ outcome, set }) => Object.entries(set as Json).flatMap(([key, item]) => isJson(item) && item.noun === key ? [`${String(outcome)} ${key}`] : []))))
	return items.flatMap(({ kind, data }): readonly Item[] => {
		if (kind === 'noun' && refs.has(String(data.key))) return [{ kind, data: { ...data, type: TEXT } }]
		if (kind === 'operation') return [{ kind, data: { ...data, outcomes: (data.outcomes as readonly Json[]).map(own => ({ ...own, changes: (own.changes as readonly string[]).filter(key => !same.has(`${String(own.key)} ${key}`)) })) } }]
		const expression = data.expression as Json | undefined
		const effects = (expression?.effects as readonly Json[] | undefined)?.map(({ outcome, set }) => ({ outcome, set: Object.fromEntries(Object.entries(set as Json).filter(([key]) => !same.has(`${String(outcome)} ${key}`))) }))
		if (effects?.every(({ set }) => Object.keys(set).length === 0)) return []
		if (effects) return [{ kind, data: { ...data, expression: { ...expression, effects } } }]
		if (!(data.anchors as readonly Json[] | undefined)?.some(anchor => anchor.kind === 'choice')) return [{ kind, data }]
		const inside = [...refs].map(([noun, list]) => ({ op: 'exists', list, as: 'own', holds: { op: 'eq', args: [{ field: 'id', of: 'own' }, { noun }] } }))
		return [{ kind, data: { ...data, expression: { ...expression, predicates: Object.fromEntries(Object.entries(expression!.predicates as Json).map(([key, item]) => [key, { predicate: { op: 'all', args: [...inside, (item as Json).predicate] } }])) } } }]
	})
}

/** `many`：有好幾份的 Lifecycle；其他的和每一個會變的名詞都屬於整個系統（prototype 沒有寫的都當成這樣）。 */
function operationsOf(given: readonly Item[], many: readonly string[]): Readonly<{ operations: readonly SemanticOperation[]; claims: Json }> {
	const items = productForm(given)
	const lifecycles = new Set(items.filter(item => item.kind === 'lifecycle').map(item => String(item.data.key)))
	const kept = new Set(items.filter(item => item.kind === 'operation').flatMap(item => (item.data.outcomes as readonly Json[]).flatMap(own => own.changes as readonly string[])))
	let claims: Json = {}
	const operations = items.flatMap((item, index): readonly SemanticOperation[] => {
		const key = String(item.data.key)
		if (item.kind === 'lifecycle') return [lifecycle(key, { kind: 'fsm', id: key, initial: item.data.initial, states: item.data.states }, many.includes(key) ? {} : SYSTEM)]
		const data = asConditions(converted(item.data, lifecycles)) as Json
		const create = (more: Json) => [{ op: 'create', kind: item.kind, alias: `tmp:${key}`, data: { ...data, ...more } } as unknown as SemanticOperation]
		if (item.kind === 'noun') return create({ title: `${key} 的名稱`, definition: `${key} 的定義。`, ...(kept.has(key) || 'initial' in data || 'outside' in data ? SYSTEM : {}) })
		if (item.kind === 'operation') return create({ title: key, params: (data.params as readonly unknown[]).length > 0 ? data.params : undefined, outcomes: (data.outcomes as readonly Json[]).map(own => ({ ...own, title: own.key, code: String(own.key).replace(/[A-Z]/gu, letter => `_${letter}`).toUpperCase() })) })
		const expression = data.expression as Json | undefined
		if (expression?.claims) {
			claims = expression.claims as Json
			return []
		}
		const anchors = (data.anchors as readonly Json[]).filter(anchor => anchor.kind !== 'mustRun')
		return anchors.length === 0 ? [] : [rule(`tmp:rule${index}`, { ...data, anchors })]
	})
	// 建立的順序：被用到的先。
	const order = ['noun', 'lifecycle', 'operation', 'rule']
	const sorted = [...operations].sort((left, right) => order.indexOf((left as { kind: string }).kind) - order.indexOf((right as { kind: string }).kind))
	return { operations: JSON.parse(JSON.stringify(sorted)) as readonly SemanticOperation[], claims }
}

/** 題目的開頭 → 答案；`many` 是有好幾份的 Lifecycle。 */
type File = Readonly<{ many?: readonly string[]; answers: Readonly<Record<string, string>> }>
/** 條件不通過時，外部失敗仍然可能發生（§1.4 第 5 點）。 */
const DECLINED = 'undecided external_after_failed_condition(charge declined)'
const FILES: Readonly<Record<string, File>> = {
	s1: { answers: { 'a2 ': DECLINED, 'a3 ': 'holds', 'a4 ': DECLINED, 'a5 ': 'holds' } },
	s3: { answers: { 'p1 ': 'holds', 'p2 ': 'holds', 'p3 ': 'holds', 'p4 ': 'fails', 'k1 ': 'holds', 'k2 ': 'holds', 'k3 ': 'fails' } },
	d1: { answers: { 'T1 ': 'undecided outcome_undecided(fixIt)', 'T2 ': 'undecided external_after_failed_condition(fixIt weird)', 'T3 ': 'undecided value_out_of_type(sell sold stock)', 'T3b ': 'fails' } },
	d3: { answers: { 'i3 ': 'holds', 'i4 ': 'holds', 'i5 ': 'holds' } },
	d5: { answers: { 版本數: 'undecided threshold_not_reached(versions assert#0)', 重試次數: 'undecided external_after_failed_condition(send failed)', 同上: 'holds' } },
	// 檔案裡把變更集當成只有一個；照 §1.3，操作觸發的是呼叫者給的那一個，答案是實際的。
	d6: { many: ['changeSet'], answers: { 最多只會: 'fails', 走得到: 'holds' } },
	// 檔案裡 c1、c3 是沒有查完（那時候分不出是哪一張訂單）；每一張訂單有自己的狀態之後，答案是實際的。
	d7: { many: ['order'], answers: { 'c1 ': 'holds', 'c2 ': 'fails', 'c3 ': 'holds' } },
	d8: { answers: { 兩筆付款: 'fails' } },
	d10: { answers: { 發布時: 'fails' } },
}

describe.each(Object.entries(FILES))('%s', (file, { many = [], answers }) => {
	it.each(Object.entries(answers))('%s→ %s', async (start, answer) => {
		const [title, items] = [...await questions(file)].find(([name]) => name.startsWith(start))!
		const { operations, claims } = operationsOf(items, many)
		const space = await claimSpace(cleanup, operations, claims)
		const got = space.ask('c')
		expect([title, got.startsWith('undecided') ? got : got.split(' ')[0]]).toEqual([title, answer])
	})
})
