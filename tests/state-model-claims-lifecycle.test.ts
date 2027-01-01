import { readdirSync, readFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import { defineLifecycle, verifyLifecycleAssertions } from 'bedrock/lifecycle'
import fc from 'fast-check'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { lifecycleKeyView } from '../src/platform/semantic/lifecycle-key-view'
import { lifecycleModelOf } from '../src/platform/semantic/lifecycle-model'
import { legacyLifecycleArbitrary } from './support/lifecycle-arbitrary'
import { claimSpace, not, SYSTEM } from './support/state-claim'
import { type Json, lifecycle } from './support/state-model'

// 不讀資料的主張，答案要和 `bedrock/lifecycle` 的 assertion 完全相同（docs/plan/state-model.md §3.3）：每一個狀態的「走得到」和「不會是」，每兩個狀態的「從這裡回得去那裡」。
// 模型是兩份真實的 Lifecycle、退款的例子、40 份隨機的單一狀態圖（和 prototype 的 `no-data.mjs 40` 同一批，共 1,218 條），另外加隨機的合成 Lifecycle。

vi.setConfig({ testTimeout: 180_000 })

/** 設成 1 時每一份都跑；真實的三份一律跑。 */
const STEP = Number(process.env.SPECDESK_TEST_STEP ?? 6)

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

type Fsm = Readonly<{ kind: 'fsm'; id: string; states: Readonly<Record<string, unknown>> }>
type Composition = Readonly<{ kind: 'composition'; id: string; members: Readonly<Record<string, string>>; defs: Readonly<Record<string, Fsm | Composition>> }>
type Config = Fsm | Composition
/** `label`：編譯後的名稱 → 主張裡寫的名稱（編譯的 Lifecycle 用 ID 當名稱）。 */
type Model = Readonly<{ name: string; config: Config; operation: SemanticOperation; label?: (name: string) => string }>
type Atom = Readonly<{ claim: Json; predicate: Json }>

const fsm = (name: string, initial: string, states: Readonly<Record<string, Readonly<Record<string, string>>>>): Model => {
	const config = { kind: 'fsm' as const, id: name, initial, states: Object.fromEntries(Object.entries(states).map(([state, on]) => [state, Object.keys(on).length > 0 ? { on } : { type: 'final' }])) }
	return { name, config, operation: lifecycle('life', config, SYSTEM) }
}

/** 照 `no-data.mjs` 的亂數：同一個起點、同一個順序。 */
function randomFsms(count: number): readonly Model[] {
	let seed = 12345
	const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647
	return Array.from({ length: count }, (_, index) => {
		const size = 3 + Math.floor(next() * 4)
		const names = Array.from({ length: size }, (_item, at) => `s${at}`)
		const states: Record<string, Record<string, string>> = Object.fromEntries(names.map(state => [state, Object.fromEntries(['a', 'b', 'c'].filter(() => next() < 0.45).map(event => [event, names[Math.floor(next() * size)]!]))]))
		states.s0!.a ??= 's1'
		return fsm(`m${index}`, 's0', states)
	})
}

const withoutIds = (value: unknown): unknown => Array.isArray(value) ? value.map(withoutIds) : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'id').map(([key, item]) => [key, withoutIds(item)])) : value
/** 每個元素的 ID（編譯後的寫法）→ `key`。 */
const keysOf = (value: unknown): readonly (readonly [string, string])[] => value === null || typeof value !== 'object' ? [] : Object.entries(value).flatMap(([id, item]) => [...typeof (item as Json | null)?.key === 'string' ? [[`x${id.replaceAll('-', '')}`, (item as Json).key as string] as const] : [], ...keysOf(item)])
const FOLDER = join(import.meta.dirname, '../docs/research/2026-12-23-state-model-spike/product/lifecycles')
const REAL: readonly Model[] = [
	...readdirSync(FOLDER).sort().map((file) => {
		const data = Object.fromEntries(Object.entries(JSON.parse(readFileSync(join(FOLDER, file), 'utf8')) as Json).filter(([key]) => key !== 'id'))
		const view = withoutIds(lifecycleKeyView(data as never)) as Json
		const keys = new Map(keysOf(data))
		return { name: file, label: (name: string) => keys.get(name)!, config: lifecycleModelOf(data)!.compiled.config as unknown as Config, operation: { op: 'create', kind: 'lifecycle', alias: 'tmp:life', data: { ...view, ...SYSTEM } } as unknown as SemanticOperation }
	}),
	fsm('payment', 'unpaid', { unpaid: { pay: 'paid' }, paid: { ship: 'shipped', shipFail: 'refundOwed' }, shipped: {}, refundOwed: { refund: 'refunded', escalate: 'manualReview' }, manualReview: { resolve: 'refunded' }, refunded: {} }),
]

/** 單一狀態圖的每個狀態；合成的是直接的 member 裡單一狀態圖的每個狀態（`bedrock/lifecycle` 的 assertion 只看得到直接的 member）。 */
function atoms(config: Config, label = (name: string) => name): readonly Atom[] {
	const of = (states: Readonly<Record<string, unknown>>, member?: string) => Object.keys(states).map(state => ({
		claim: { state: { lifecycleId: 'tmp:life', ...(member === undefined ? {} : { member: [label(member)] }) }, in: [label(state)] },
		predicate: { kind: 'state', is: state, ...(member === undefined ? {} : { member }) },
	}))
	return config.kind === 'fsm' ? of(config.states) : Object.entries(config.members).flatMap(([member, name]) => {
		const own = config.defs[name]!
		return own.kind === 'fsm' ? of(own.states, member) : []
	})
}

/** 每一條都比，回傳比了幾條。 */
async function compare({ name, config, operation, label }: Model): Promise<number> {
	const claims: Record<string, Json> = {}
	const assertions: Record<string, Json> = {}
	const add = (kind: string, assert: Atom, when?: Atom) => {
		const key = `c${Object.keys(claims).length}`
		claims[key] = { kind, ...(when ? { when: when.claim } : {}), assert: assert.claim }
		assertions[key] = { kind, ...(when ? { when: when.predicate } : {}), assert: assert.predicate }
	}
	const all = atoms(config, label)
	for (const atom of all) {
		add('reachability', atom)
		add('invariant', { claim: not(atom.claim), predicate: { kind: 'not', of: atom.predicate } })
		for (const other of all) if (other !== atom) add('recoverability', other, atom)
	}
	const definition = defineLifecycle({ ...config, assertions } as never)
	if (!definition.valid) throw new Error(`${name}: ${JSON.stringify(definition.diagnostics.slice(0, 2))}`)
	const expected = Object.fromEntries((verifyLifecycleAssertions(definition as never).results as readonly { path: readonly unknown[]; status: string }[]).map(({ path, status }) => [String(path.at(-1)), status === 'pass' ? 'holds' : status === 'fail' ? 'fails' : status]))
	const space = await claimSpace(cleanup, [operation], claims)
	expect([name, Object.fromEntries(Object.keys(claims).map(key => [key, space.ask(key).split(' ')[0]]))]).toEqual([name, Object.fromEntries(Object.keys(claims).map(key => [key, expected[key]]))])
	return Object.keys(claims).length
}

describe('不讀資料的主張和 `bedrock/lifecycle` 相同', () => {
	it('真實的兩份、退款的例子和 40 份隨機的單一狀態圖', async () => {
		let count = 0
		for (const model of [...REAL, ...randomFsms(40).filter((_, index) => index % STEP === 0)]) count += await compare(model)
		if (STEP === 1) expect(count).toBe(1218)
		else expect(count).toBeGreaterThan(200)
	})

	it('隨機的合成 Lifecycle', async () => {
		const found = fc.sample(legacyLifecycleArbitrary, { numRuns: 1000, seed: 20270101 }).flatMap(({ model }, index) => {
			const strip = (item: Json): Json => Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'assertions' && key !== 'observables').map(([key, value]) => [key, key === 'defs' ? Object.fromEntries(Object.entries(value as Json).map(([name, own]) => [name, strip(own as Json)])) : value]))
			const config = strip(model as unknown as Json) as unknown as Config
			if (config.kind !== 'composition' || !defineLifecycle(config as never).valid || atoms(config).length < 2 || atoms(config).length > 12) return []
			return [{ name: `隨機 ${index}`, config, operation: lifecycle('life', config as unknown as Json, SYSTEM) }]
		}).slice(0, 120)
		// 抽到的要夠多，也要有 `routes` 和 `finalMembers`。
		expect(found.length).toBe(120)
		for (const field of ['routes', 'finalMembers']) expect(found.filter(({ config }) => field in config).length).toBeGreaterThan(5)
		for (const model of found.filter((_, index) => index % STEP === 0)) await compare(model)
	})
})
