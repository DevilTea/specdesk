import type { SemanticOperation } from '../../src/platform/semantic/batch'
import { isRecord } from '../../src/domain/validation'
import { lifecycleKeyView } from '../../src/platform/semantic/lifecycle-key-view'
import { type Json, rule } from './state-model'

// 真實規格的七章改寫成操作和主張（docs/research/2026-12-23-state-model-spike/product 的 `owners.mjs`、`specs.mjs`、`specs2.mjs`），換成產品的批次寫入。`mustRun` 和 `eventually` 到 4b 才有，拿掉。

type Item = Readonly<{ kind: string; data: Json }>
export type Chapter = Readonly<{ name: string; make: () => readonly Item[]; per: Json; text: Readonly<Record<string, string>> }>

/** 元素的 ID 由寫入重新產生。 */
const withoutIds = (value: unknown): unknown => Array.isArray(value) ? value.map(withoutIds) : isRecord(value) ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'id').map(([key, item]) => [key, withoutIds(item)])) : value
const camel = (name: string) => name.replace(/_(\w)/gu, (_, letter: string) => letter.toUpperCase())

const BOTH = [true, false].map(value => ({ literal: { type: 'boolean', value } }))
const ALWAYS = { op: 'eq', args: [BOTH[0], BOTH[0]] }
const LIFECYCLES: ReadonlySet<string> = new Set(['changeSet', 'token'])

/** prototype 的寫法換成產品的批次寫入。`lifecycles` 是規格裡的 Lifecycle。 */
export function converted(value: unknown, lifecycles = LIFECYCLES): unknown {
	const inner = (item: unknown) => converted(item, lifecycles)
	if (Array.isArray(value)) return value.map(inner)
	if (!isRecord(value)) return value
	const { type } = value
	// 產品的寫法：整份清掉也要寫條件，布林的 `effect` 要是一個值。
	if (isRecord(value.remove) && value.remove.where === undefined) return { ...value, remove: { ...value.remove, where: ALWAYS } }
	if (isRecord(value.set) && typeof value.outcome === 'string') return { ...value, set: Object.fromEntries(Object.entries(value.set).map(([key, item]) => [key, isRecord(item) && (item.op === 'any' || item.op === 'all') ? { op: 'if', condition: inner(item), then: BOTH[0], else: BOTH[1] } : inner(item)])) }
	if (type === 'list' && isRecord(value.fields)) return { ...value, fields: Object.entries(value.fields).map(([key, own]) => ({ key, type: inner(own) })) }
	if (type === 'enum' && Array.isArray(value.values)) return { ...value, values: value.values.map((item: unknown) => ({ value: item })) }
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [camel(key), key === 'member' && typeof item === 'string' ? [item] : key === 'predicate' && typeof item === 'string' ? camel(item) : (key === 'lifecycleId' || key === 'creates') && lifecycles.has(String(item)) ? `tmp:${String(item)}` : inner(item)]))
}

/** 一章的規格（主張另外給）。 */
export function chapterOperations(chapter: Chapter, build: (chapter: Chapter) => readonly Item[]): Readonly<{ operations: readonly SemanticOperation[]; claims: Json }> {
	const operations: SemanticOperation[] = []
	const claims: Record<string, unknown> = {}
	const create = (kind: string, alias: string, data: Json) => void operations.push({ op: 'create', kind, alias, data } as unknown as SemanticOperation)
	const items = build(chapter).map(item => ({ kind: item.kind, data: item.kind === 'lifecycle' ? item.data : converted(item.data) as Json }))
	let rules = 0
	const sorted = [...items].sort((left, right) => ORDER.indexOf(left.kind) - ORDER.indexOf(right.kind))
	for (const { kind, data } of sorted) {
		const key = String(data.key)
		if (kind === 'lifecycle') create(kind, `tmp:${key}`, withoutIds(lifecycleKeyView(data.product as never)) as Json)
		else if (kind === 'noun') {
			const { per } = data
			create(kind, `tmp:${key}`, { ...data, title: `${key} 的名稱`, definition: `${key} 的定義。`, ...(isRecord(per) && per.noun !== undefined ? { per: { nounId: `tmp:${String(per.noun)}` } } : {}) })
		}
		else if (kind === 'operation') create(kind, `tmp:${key}`, { ...data, title: key, params: (data.params as readonly unknown[]).length > 0 ? data.params : undefined, outcomes: (data.outcomes as readonly Json[]).map(item => ({ ...item, title: item.key, code: String(item.key).replace(/[A-Z]/gu, letter => `_${letter}`).toUpperCase() })) })
		else {
			const { expression, anchors } = data as { expression?: Json; anchors?: readonly Json[] }
			if (isRecord(expression?.claims)) {
				for (const [name, claim] of Object.entries(expression.claims)) if (isRecord(claim) && claim.kind !== 'eventually') claims[name.toLowerCase()] = claim
				continue
			}
			const own = anchors?.filter(anchor => anchor.kind !== 'mustRun')
			if (own?.length === 0) continue
			operations.push(rule(`tmp:rule${rules++}`, { ...data, ...(own ? { anchors: own } : {}) }))
		}
	}
	return { operations: JSON.parse(JSON.stringify(operations)) as readonly SemanticOperation[], claims }
}
const ORDER = ['noun', 'lifecycle', 'operation', 'rule']
