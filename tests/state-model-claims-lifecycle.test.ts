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

/** 一份模型的每一條主張，和 `bedrock/lifecycle` 的答案；模型不合法時沒有。 */
function expectedOf({ config, label }: Pick<Model, 'config' | 'label'>): Readonly<{ claims: Readonly<Record<string, Json>>; expected: Readonly<Record<string, string>> }> | undefined {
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
	if (!definition.valid) return undefined
	const expected = Object.fromEntries((verifyLifecycleAssertions(definition as never).results as readonly { path: readonly unknown[]; status: string }[]).map(({ path, status }) => [String(path.at(-1)), status === 'pass' ? 'holds' : status === 'fail' ? 'fails' : status]))
	return { claims, expected }
}

/** 每一條都比，回傳比了幾條。 */
async function compare(model: Model): Promise<number> {
	const { name, operation } = model
	const question = expectedOf(model)
	if (!question) throw new Error(`${name}：模型不合法`)
	const { claims, expected } = question
	const space = await claimSpace(cleanup, [operation], claims)
	expect([name, Object.fromEntries(Object.keys(claims).map(key => [key, space.ask(key).split(' ')[0]]))]).toEqual([name, Object.fromEntries(Object.keys(claims).map(key => [key, expected[key]]))])
	return Object.keys(claims).length
}

/** 手寫的合成：`routes` 必要、選填、一個送到兩個，和 `finalMembers`。 */
const WRITTEN: readonly Model[] = (() => {
	const task = { kind: 'fsm', id: 'task', initial: 'idle', states: { idle: { on: { run: 'busy' } }, busy: { on: { finish: 'done' } }, done: { type: 'final' } }, emits: { completed: { target: 'done' } } }
	const toggle = { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } }
	const to = (member: string, event: string) => ({ member, event })
	const route = (...targets: readonly Json[]) => [{ from: { member: 'first', signal: 'completed' }, to: targets }]
	const steps = { start: [to('first', 'run')], end: [to('first', 'finish')], close: [to('second', 'finish')] }
	const composed = (name: string, config: Json): Model => {
		const whole = { kind: 'composition', id: 'job', defs: { task, toggle }, ...config } as unknown as Composition
		return { name, config: whole, operation: lifecycle('life', whole as unknown as Json, SYSTEM) }
	}
	return [
		composed('必要的 route', { members: { first: 'task', second: 'task' }, events: steps, routes: route(to('second', 'run')) }),
		composed('選填的 route', { members: { first: 'task', second: 'task' }, events: { ...steps, early: [to('second', 'run')] }, routes: route({ ...to('second', 'run'), optional: true }) }),
		composed('一個 signal 送到兩個', { members: { first: 'task', second: 'task', light: 'toggle' }, events: steps, routes: route(to('second', 'run'), to('light', 'flip')) }),
		composed('都結束之後不再動', { members: { first: 'task', light: 'toggle' }, events: { start: [to('first', 'run')], end: [to('first', 'finish')], flip: [to('light', 'flip')] }, finalMembers: ['first'] }),
	]
})()

describe('不讀資料的主張和 `bedrock/lifecycle` 相同', () => {
	it('真實的兩份、退款的例子和 40 份隨機的單一狀態圖', async () => {
		let count = 0
		for (const model of [...REAL, ...randomFsms(40).filter((_, index) => index % STEP === 0)]) count += await compare(model)
		if (STEP === 1) expect(count).toBe(1218)
		else expect(count).toBeGreaterThan(200)
	})

	/** 拿掉根的 `routes` 或 `finalMembers`（連同靠它的完成 signal）之後，有一條的答案會變。產品漏看它時，這一份一定會紅。 */
	function dependsOn({ config, label }: Model, field: 'routes' | 'finalMembers'): boolean {
		if (!(field in config)) return false
		const emits = Object.fromEntries(Object.entries((config as unknown as { emits?: Json }).emits ?? {}).filter(([, item]) => field !== 'finalMembers' || !(item as Json).final))
		const rest = Object.fromEntries(Object.entries(config).filter(([key]) => key !== field && key !== 'emits'))
		const before = expectedOf({ config, label })!
		const after = expectedOf({ config: { ...rest, ...Object.keys(emits).length > 0 ? { emits } : {} } as unknown as Config, label })
		return after !== undefined && Object.entries(before.expected).some(([key, answer]) => after.expected[key] !== answer)
	}

	it('隨機的合成 Lifecycle', async () => {
		const strip = (item: Json): Json => Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'assertions' && key !== 'observables').map(([key, value]) => [key, key === 'defs' ? Object.fromEntries(Object.entries(value as Json).map(([name, own]) => [name, strip(own as Json)])) : value]))
		const found = fc.sample(legacyLifecycleArbitrary, { numRuns: 2000, seed: 20270101 }).flatMap(({ model }, index): readonly Model[] => {
			const config = strip(model as unknown as Json) as unknown as Config
			if (config.kind !== 'composition' || !defineLifecycle(config as never).valid || atoms(config).length < 2 || atoms(config).length > 12) return []
			return [{ name: `隨機 ${index}`, config, operation: lifecycle('life', config as unknown as Json, SYSTEM) }]
		})
		const routed = found.filter(model => dependsOn(model, 'routes'))
		const gated = found.filter(model => dependsOn(model, 'finalMembers'))
		// 抽樣時也一定跑到夠多份答案真的靠 `routes`、`finalMembers` 的；抽不夠的用手寫的補。
		const first = new Set(STEP === 1 ? [...routed, ...gated] : [...routed.slice(0, 4), ...gated.slice(0, 5)])
		const others = found.filter(model => !routed.includes(model) && !gated.includes(model)).slice(0, 60)
		const run = [...WRITTEN, ...first, ...others.filter((_, index) => index % STEP === 0)]
		expect(run.filter(model => dependsOn(model, 'routes')).length).toBeGreaterThanOrEqual(5)
		expect(run.filter(model => dependsOn(model, 'finalMembers')).length).toBeGreaterThanOrEqual(5)
		for (const model of run) await compare(model)
	})
})
