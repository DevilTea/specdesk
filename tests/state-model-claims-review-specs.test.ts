import { rm } from 'node:fs/promises'

import { afterAll, describe, expect, it, vi } from 'vitest'

import { type Item, operationsOf, productForm } from './support/prototype-specs'
import { claimSpace } from './support/state-claim'

// 第三次複查另外寫的小規格（docs/research/2026-12-23-state-model-spike/checks/rd/，docs/plan/state-model.md §3.3）。只用那裡的規格和主張，不跑 prototype 的引擎：`h.mjs` 換成只記下題目的。
// 答案照 17 章寫在這裡，和檔案裡的預期不同的寫明原因。`eventually`、`mustRun` 和時間（`outside: increasing`）到 4b 才有，那些題目不在這裡。

vi.setConfig({ testTimeout: 180_000 })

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

describe('換成產品的寫法（support/prototype-specs.ts）', () => {
	const noun = (key: string, type: unknown): Item => ({ kind: 'noun', data: { key, type } })
	const rows = noun('rows', { type: 'list', identity: 'code', fields: { code: { type: 'text' } } })
	const operation = (key: string, outcome: object, params: readonly string[] = []): Item => ({ kind: 'operation', data: { key, params, outcomes: [{ key: 'done', changes: ['rows'], ...outcome }] } })
	const effect = (operationId: string, value: unknown): Item => ({ kind: 'rule', data: { anchors: [{ operationId, kind: 'effect', outcome: 'done' }], expression: { effects: [{ outcome: 'done', set: { rows: value } }] } } })

	it('沒有改的清單只從那個操作拿掉：別的操作有同名的結果時照舊', () => {
		const clear = { edit: { remove: { as: 'r' } } }
		const found = productForm([rows, operation('keep', {}), operation('clear', {}), effect('keep', { noun: 'rows' }), effect('clear', clear)])
		expect(found.filter(item => item.kind === 'operation').map(({ data }) => (data.outcomes as readonly { changes: unknown }[])[0]!.changes)).toEqual([[], ['rows']])
		expect(found.filter(item => item.kind === 'rule')).toEqual([effect('clear', clear)])
	})

	it('`ref` 只換有寫限制的 `choices`，其他用法丟錯', () => {
		const picked = noun('picked', { type: 'ref', list: 'rows' })
		const limit: Item = { kind: 'rule', data: { anchors: [{ operationId: 'go', kind: 'choice', outcome: 'done', predicate: 'free' }], expression: { predicates: { free: { predicate: { op: 'isPresent', args: [{ noun: 'picked' }] } } } } } }
		const pick = operation('go', { choices: [{ noun: 'picked' }] })
		expect(JSON.stringify(productForm([rows, picked, pick, limit]).at(-1))).toContain('{"op":"exists","list":"rows","as":"own","holds":{"op":"eq","args":[{"field":"code","of":"own"},{"noun":"picked"}]}}')
		expect(() => productForm([rows, picked, pick])).toThrow('picked')
		expect(() => productForm([rows, picked, pick, limit, operation('other', {}, ['picked'])])).toThrow('picked')
		expect(() => productForm([rows, picked, pick, limit, { kind: 'rule', data: { expression: { claims: { c: { kind: 'invariant', for: ['picked'] } } } } }])).toThrow('picked')
	})
})
