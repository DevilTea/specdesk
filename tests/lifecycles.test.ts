import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

import { defineLifecycle } from 'bedrock/lifecycle'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { FileNativePersistence } from '../src/persistence'
import { categoryOfResource } from '../src/platform/change-sets/categories'
import { applySemanticBatch, MAX_SEMANTIC_BATCH_LIFECYCLES, SemanticBatchError, type SemanticBatchInput } from '../src/platform/semantic/batch'
import { LIFECYCLE_COLLECTION, lifecycleValidator } from '../src/platform/semantic/collections'
import { readDecisionTableReport } from '../src/platform/semantic/decision-table-check'
import {
	lifecycleDigest,
	lifecycleNames,
	MERIFOLD_CONFIG_KEYS,
	MERIFOLD_STATE_KEYS,
	validateLifecycleData,
} from '../src/platform/semantic/lifecycle'
import { checkLifecycle, LIFECYCLE_DEFINE_LIMITS, lifecycleDomainResolver, lifecycleModelRefusals } from '../src/platform/semantic/lifecycle-check'
import { readSemanticNodeById, searchSemanticNodes, semanticOutline } from '../src/platform/semantic/reads'
import { SemanticValidationError } from '../src/platform/semantic/schema'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { outlineQuerySchema, searchQuerySchema, semanticBatchSchema } from '../src/server/semantic-http'
import { makeStorageProject } from './support/storage-project'

// 驗收依據（P1-17，docs/plan/phase-1.md）：「`defineLifecycle()` 無效的模型寫不進去；warning 和 assertion 結果出現在診斷裡；名稱不是英文
// 識別名稱、或 `model` 裡帶說明欄位時拒絕；只改外殼的說明時 digest 不變；超過預算時寫入成功並出現『檢查沒有完成』」。其他行為照 RFC：
// - 11 §7.2：外殼（subject、events、states、fold、notes）和 merifold Config（model）；文字只放外殼；名稱是小寫開頭的 camelCase，
//   不重複的範圍分 member、同一個 member 的狀態、公開事件三種，不同範圍可以同名；檢查的預算。
// - 11 §2〔推得〕：外殼和模型在同一個資源裡，外殼引用模型裡沒有的名稱是寫入時拒絕的錯誤。
// - 11 §7.4、D241：`defineLifecycle()` 的 error 擋寫入；warning、assertion FAIL 是診斷。18 §2.1：digest 是 model 的 canonical JSON 雜湊。
// - 24 §1：批次寫入的操作加上 Lifecycle 的建立、修改、軟刪除，同一批用暫時代號引用（決策表條件的 `lifecycleId`）；讀取工具支援 Lifecycle。
// - 11 §8、21 §2、D110：決策表條件引用 Lifecycle 的 member，domain 是那個 member 的全部狀態；不存在、已軟刪除照 D110。
// - D243：Lifecycle 屬於 `semantic` 分類。
// fixture 是試作（docs/research/2026-12-02-spikes/spike-lifecycle/）轉成 11 §7.2 格式的資料（結束條件 3），轉換方式寫在每個檔案的 `$comment`。
// 變更集、權限、兩種資料庫的部分在 platform-projects-semantic.test.ts。

// 數 `defineLifecycle()` 被呼叫幾次（行為不變，只是包一層）：確認同一批寫入不會對同一份模型跑兩次。
vi.mock('bedrock/lifecycle', async (importOriginal) => {
	const actual = await importOriginal<typeof import('bedrock/lifecycle')>()
	return { ...actual, defineLifecycle: vi.fn(actual.defineLifecycle) }
})

const FIXTURES = join(import.meta.dirname, 'fixtures', 'lifecycles')
type Fixture = { $comment: string; data: Record<string, unknown> & { model: Record<string, unknown> } }
const fixture = (name: string): Fixture['data'] => structuredClone((JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8')) as Fixture).data)

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

async function openEngine(): Promise<FileNativePersistence> {
	const project = await makeStorageProject(cleanup)
	return project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
}

async function refusal<T extends Error>(promise: Promise<unknown>, type: new (...args: never[]) => T): Promise<T> {
	try {
		await promise
	}
	catch (error) {
		if (error instanceof type) return error
		throw error
	}
	throw new Error('expected a refusal')
}

const codes = (diagnostics: readonly { code: string; path: string }[]) => diagnostics.map(item => [item.code, item.path])

// slice A 的三份 fixture 共有的整合層診斷（P1-19）：崩潰標成中斷（D300）之後 fetching、committing 只有一種結果；只用使用者無條件事件
// 到不了 final 的狀態只是資訊（D296）。細節在 lifecycle-lint.test.ts。
const SLICE_A_LINTS = [['lifecycle.single_outcome_step', '/model/defs/mergeAttempt/states/fetching'], ['lifecycle.single_outcome_step', '/model/defs/mergeAttempt/states/committing'], ['lifecycle.user_cannot_finish', '/model']]

/** 一個小的單一 FSM。 */
function door(): Record<string, unknown> & { model: Record<string, unknown> } {
	return {
		subject: { title: '門', summary: '開和關' },
		model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened' } }, opened: { on: { close: 'closed' } } } },
		// 外殼寫齊用語，整合層檢查（P1-19）沒有診斷。
		events: { open: { title: '使用者開門', initiator: 'user' }, close: { title: '使用者關門', initiator: 'user' } },
		states: { closed: { narrative: '門是關的' }, opened: { narrative: '門是開的' } },
	}
}

/** 合成：member、狀態、事件同名（`merge`），三個範圍分開算（11 §7.2）。 */
function sameNames(): Record<string, unknown> & { model: Record<string, unknown> } {
	return {
		subject: { title: '同名', summary: '三個範圍可以同名' },
		model: {
			kind: 'composition',
			id: 'sameNames',
			defs: {
				attempt: { kind: 'fsm', id: 'attempt', initial: 'idle', states: { idle: { on: { merge: 'merge' } }, merge: { on: { finish: 'idle' } } } },
				flag: { kind: 'fsm', id: 'flag', initial: 'idle', states: { idle: { on: { merge: 'idle' } } } },
			},
			members: { merge: 'attempt', other: 'flag' },
			events: { merge: [{ member: 'merge', event: 'merge' }, { member: 'other', event: 'merge' }], finish: [{ member: 'merge', event: 'finish' }] },
		},
		events: { merge: { title: '開始 merge', initiator: 'user' } },
		// 兩個 member 都有 `idle`：key 帶 member，不會重複。
		states: { 'merge=idle': { narrative: '沒有 merge' }, 'merge=merge': { narrative: '正在 merge', transient: true }, 'other=idle': { narrative: '旗標' } },
		fold: { member: 'merge', merge: { merge: 'idle' } },
	}
}

/**
 * 兩層巢狀的合成（D256）：最上層的 member `top`、`outer`；`outer` 是合成 mid，裡面有 `flag`（mid 自己的 `toggle`，遮住最上層的
 * 同名宣告）和 `inner`（合成 leafComp，宣告在 mid 的 `defs`）；`inner` 的 member `gate` 指向最上層的 `gateFsm`（往外層找）。
 */
function nested(): Record<string, unknown> & { model: Record<string, unknown> } {
	return {
		subject: { title: '巢狀', summary: '兩層合成' },
		model: {
			kind: 'composition',
			id: 'nested',
			defs: {
				toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } },
				gateFsm: { kind: 'fsm', id: 'gate', initial: 'shut', states: { shut: { on: { knock: 'open' } }, open: { on: { knock: 'shut' } } } },
				mid: {
					kind: 'composition',
					id: 'mid',
					defs: {
						toggle: { kind: 'fsm', id: 'midToggle', initial: 'x', states: { x: { on: { flip: 'y' } }, y: { on: { flip: 'x' } } } },
						leafComp: { kind: 'composition', id: 'leaf', members: { gate: 'gateFsm' }, events: { knock: [{ member: 'gate', event: 'knock' }] } },
					},
					members: { flag: 'toggle', inner: 'leafComp' },
					events: { pulse: [{ member: 'flag', event: 'flip' }], knock: [{ member: 'inner', event: 'knock' }] },
				},
			},
			members: { top: 'toggle', outer: 'mid' },
			events: { flip: [{ member: 'top', event: 'flip' }], pulse: [{ member: 'outer', event: 'pulse' }], knock: [{ member: 'outer', event: 'knock' }] },
		},
		events: { knock: { title: '敲門', initiator: 'user' } },
		states: { 'top=on': { narrative: '開著' }, 'outer.flag=x': { narrative: '旗標是 x' }, 'outer.inner.gate=open': { narrative: '門開了' } },
		fold: { member: 'outer.inner.gate', merge: { open: 'shut' } },
	}
}

/** 12 個兩態 member 排成一圈，每個公開事件同時切換相鄰兩個（彼此耦合，merifold 不能分解），可達狀態 2^11 = 2048 個以上。 */
function ring(size: number): Record<string, unknown> & { model: Record<string, unknown> } {
	const members: Record<string, string> = {}
	const events: Record<string, unknown> = {}
	for (let index = 0; index < size; index++) members[`m${index}`] = 'toggle'
	for (let index = 0; index < size; index++) events[`e${index}`] = [{ member: `m${index}`, event: 'flip' }, { member: `m${(index + 1) % size}`, event: 'flip' }]
	return {
		subject: { title: '環', summary: '耦合的切換' },
		model: { kind: 'composition', id: 'ring', defs: { toggle: { kind: 'fsm', id: 'toggle', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off' } } } } }, members, events },
		// 外殼寫齊用語，整合層檢查（P1-19）沒有缺用語的診斷。
		events: Object.fromEntries(Object.keys(events).map(event => [event, { title: `切換 ${event}`, initiator: 'user' }])),
		states: Object.fromEntries(Object.keys(members).flatMap(member => [[`${member}=off`, { narrative: `${member} 關` }], [`${member}=on`, { narrative: `${member} 開` }]])),
	}
}

describe('the Lifecycle format and write-time refusals (11 §7.2, §2)', () => {
	it('accepts the converted spike models and a model whose member, state and event share a name (11 §7.2)', () => {
		for (const name of ['slice-a-final', 'slice-a-pre-d218', 'slice-a-pre-d219', 'slice-c-forced-empty']) {
			const data = fixture(name)
			expect(validateLifecycleData(data), name).toEqual([])
			expect(lifecycleModelRefusals(data.model), name).toEqual([])
		}
		expect(validateLifecycleData(sameNames())).toEqual([])
		expect(lifecycleModelRefusals(sameNames().model)).toEqual([])
		expect(validateLifecycleData(door())).toEqual([])
	})

	it('refuses a model that merifold define() rejects, at the model path (11 §7.4)', () => {
		const data = door()
		;(data.model.states as Record<string, { on: Record<string, string> }>).opened!.on.close = 'nowhere'
		expect(validateLifecycleData(data)).toEqual([])
		expect(codes(lifecycleModelRefusals(data.model))).toEqual([['lifecycle.model_invalid', '/model/states/opened/on/close']])
		expect(lifecycleModelRefusals(data.model)[0]!.message).toContain('UNKNOWN_TRANSITION_TARGET')
		expect(codes(lifecycleModelRefusals({ kind: 'fsm', id: 'x', initial: 'a', states: {} }))).toEqual([['lifecycle.model_invalid', '/model/states']])
	})

	it('refuses names that are not camelCase starting with a lowercase letter, for members, states and events at every declaration (11 §7.2, 20 §3)', () => {
		const state = door()
		state.model.states = { Closed: { on: { open: 'opened' } }, opened: { on: { close: 'Closed' } } }
		state.model.initial = 'Closed'
		state.states = {}
		expect(codes(validateLifecycleData(state))).toEqual([['lifecycle.invalid_name', '/model/states/Closed']])
		const event = door()
		;(event.model.states as Record<string, { on: Record<string, string> }>).opened!.on = { allow_close: 'closed' }
		event.events = { open: { title: '使用者開門' } }
		expect(codes(validateLifecycleData(event))).toEqual([['lifecycle.invalid_name', '/model/states/opened/on/allow_close']])
		const composite = sameNames()
		const model = composite.model as { members: Record<string, string>; events: Record<string, unknown>; defs: Record<string, { states: Record<string, unknown> }> }
		model.members = { 'Merge': 'attempt', 'other': 'flag' }
		model.events = { 'merge': [{ member: 'Merge', event: 'merge' }], 'finish-now': [{ member: 'Merge', event: 'finish' }] }
		model.defs.flag!.states = { idle: { on: { merge: 'idle' } }, 'after-idle': {} }
		composite.states = {}
		delete composite.fold
		delete composite.events
		expect(codes(validateLifecycleData(composite))).toEqual([
			['lifecycle.invalid_name', '/model/members/Merge'],
			['lifecycle.invalid_name', '/model/events/finish-now'],
			['lifecycle.invalid_name', '/model/defs/flag/states/after-idle'],
		])
		// 數字可以出現在第一個字母之後。
		const digits = door()
		digits.model.states = { step2: { on: { go3: 'step2' } } }
		digits.model.initial = 'step2'
		digits.states = {}
		digits.events = {}
		expect(validateLifecycleData(digits)).toEqual([])
	})

	it('refuses every other identifier in model that is not camelCase: declaration ids, defs names, signals, observables and assertions (11 §7.2)', () => {
		const data = fixture('slice-a-final')
		const model = data.model as Record<string, unknown> & { defs: Record<string, Record<string, unknown>>; members: Record<string, string>; observables: Record<string, unknown>; assertions: Record<string, unknown> }
		model.id = '變更集'
		model.defs.lifecycle!.id = 'Life Cycle'
		model.defs['合併'] = model.defs.mergeAttempt!
		delete model.defs.mergeAttempt
		model.members.merge = '合併'
		model.observables['開啟中'] = model.observables.open
		model.assertions['不能在草稿時合併'] = model.assertions.draftCannotMerge
		model.defs.claim!.emits = { '已標記': { target: 'claimed' } }
		expect(codes(validateLifecycleData(data))).toEqual([
			['lifecycle.invalid_name', '/model/id'],
			['lifecycle.invalid_name', '/model/observables/開啟中'],
			['lifecycle.invalid_name', '/model/assertions/不能在草稿時合併'],
			['lifecycle.invalid_name', '/model/defs/lifecycle/id'],
			['lifecycle.invalid_name', '/model/defs/claim/emits/已標記'],
			['lifecycle.invalid_name', '/model/defs/合併'],
		])
		// merifold 本身接受這些名稱，所以要由 specdesk 拒絕。
		expect(lifecycleModelRefusals(data.model)).toEqual([])
	})

	it('refuses description fields inside model wherever merifold keeps metadata: the declaration and its states (11 §7.2)', () => {
		const data = fixture('slice-a-final')
		const model = data.model as { defs: Record<string, { states: Record<string, Record<string, unknown>> } & Record<string, unknown>> } & Record<string, unknown>
		model.title = '變更集'
		model.defs.lifecycle!.description = '開啟到結束'
		model.defs.mergeAttempt!.states.fetching!.transient = true
		model.defs.lifecycle!.states.open!.title = '開啟'
		expect(codes(validateLifecycleData(data))).toEqual([
			['lifecycle.model_extra_field', '/model/title'],
			['lifecycle.model_extra_field', '/model/defs/lifecycle/description'],
			['lifecycle.model_extra_field', '/model/defs/lifecycle/states/open/title'],
			['lifecycle.model_extra_field', '/model/defs/mergeAttempt/states/fetching/transient'],
		])
		// merifold 自己保留這些欄位（README：Config/state metadata is preserved），所以要由 specdesk 拒絕。
		expect(lifecycleModelRefusals(data.model)).toEqual([])
	})

	it('uses exactly the Config and state fields of merifold 0.2.0\'s schema.json as the allowed model fields', () => {
		const schemaPath = createRequire(import.meta.url).resolve('bedrock/lifecycle/schema.json')
		const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as { definitions: Record<string, { properties: Record<string, unknown> }> }
		const configKeys = new Set([...Object.keys(schema.definitions.fsm!.properties), ...Object.keys(schema.definitions.composition!.properties)])
		expect([...MERIFOLD_CONFIG_KEYS].sort()).toEqual([...configKeys].sort())
		expect([...MERIFOLD_STATE_KEYS].sort()).toEqual(Object.keys(schema.definitions.state!.properties).sort())
		// 其他位置的物件都不接受多出來的欄位（merifold 自己拒絕），所以只有 Config 和狀態要由 specdesk 檢查；merifold 之後在別的位置
		// 開放中繼資料時，這裡會失敗。
		const open: string[] = []
		const walk = (value: unknown, path: string) => {
			if (Array.isArray(value)) value.forEach((item, index) => walk(item, `${path}/${index}`))
			if (typeof value !== 'object' || value === null || Array.isArray(value)) return
			const node = value as Record<string, unknown>
			const metadataAllowed = ['/definitions/fsm', '/definitions/composition', '/definitions/state'].includes(path) || path.startsWith('/definitions/state/') // state 的 if/then 是同一個物件的條件
			if (node.properties !== undefined && node.additionalProperties !== false && !metadataAllowed) open.push(path)
			for (const [key, child] of Object.entries(node)) walk(child, `${path}/${key}`)
		}
		walk(schema, '')
		expect(open).toEqual([])
		expect(schema.definitions.fsm).not.toHaveProperty('additionalProperties', false)
		expect(schema.definitions.state).not.toHaveProperty('additionalProperties', false)
		// merifold 併進 private 的 bedrock（D310，版本 0.0.0），版本號不再代表 Config 的格式，所以改成釘住 schema 的內容：和
		// npm 上 @deviltea/merifold@0.2.0 的 schema.json 逐 byte 相同。schema 改變等於 Workspace 的 schema 改變（D250），這裡會
		// 失敗，要照 D250 處理之後才能改這個值。
		expect(createHash('sha256').update(readFileSync(schemaPath)).digest('hex')).toBe('3abcec2c3cacd23cef6b0147a620fcd71f474af4922fd6189e655163c806070d')
		// specdesk 透過 workspace:* 使用 packages/bedrock（docs/packages/README.md）。
		const declared = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { devDependencies: Record<string, string> }
		expect(declared.devDependencies.bedrock).toBe('workspace:*')
	})

	it('refuses envelope entries that name events, members or states the model does not have (11 §2: the same resource)', () => {
		const data = sameNames()
		data.events = { merge: { title: 'ok' }, finish: {}, flip: { title: 'member 的事件' } }
		data.states = { 'merge=idle': {}, 'ghost=idle': {}, 'merge=gone': {}, 'idle': {} }
		data.fold = { member: 'merge', merge: { gone: 'idle', merge: 'nowhere' } }
		expect(codes(validateLifecycleData(data))).toEqual([
			['lifecycle.unknown_event', '/events/flip'],
			['lifecycle.unknown_member', '/states/ghost=idle'],
			['lifecycle.unknown_state', '/states/merge=gone'],
			['lifecycle.unknown_member', '/states/idle'],
			['lifecycle.unknown_state', '/fold/merge/gone'],
			['lifecycle.unknown_state', '/fold/merge/merge'],
		])
		const single = door()
		single.states = { 'door=closed': {} }
		single.events = { finish: {} }
		single.fold = { member: 'door', merge: { closed: 'closed' } }
		expect(codes(validateLifecycleData(single))).toEqual([
			['lifecycle.unknown_event', '/events/finish'],
			['lifecycle.unknown_state', '/states/door=closed'],
			['semantic.invalid_value', '/fold/member'],
			['semantic.invalid_value', '/fold/merge/closed'],
		])
		const noMember = sameNames()
		noMember.fold = { merge: {} }
		expect(codes(validateLifecycleData(noMember))).toEqual([['semantic.required', '/fold/member']])
	})

	it('addresses the members of nested compositions by member path, with merifold\'s lexical lookup (D256)', () => {
		const data = nested()
		expect(lifecycleModelRefusals(data.model)).toEqual([])
		// `outer.flag` 用的是 mid 自己的 `toggle`（遮住最上層的同名宣告）；`outer.inner.gate` 的宣告在最上層，往外層找到。
		const names = lifecycleNames(data.model)
		const paths = ['top', 'outer', 'outer.flag', 'outer.inner', 'outer.inner.gate', 'flag', 'inner.gate', 'top.x', 'outer.inner.gate.x', 'outer.']
		expect(Object.fromEntries(paths.map(path => [path, names.member(path) && [...names.member(path)!]]))).toEqual({
			'top': ['off', 'on'],
			'outer': null,
			'outer.flag': ['x', 'y'],
			'outer.inner': null,
			'outer.inner.gate': ['shut', 'open'],
			'flag': undefined,
			'inner.gate': undefined,
			'top.x': undefined,
			'outer.inner.gate.x': undefined,
			'outer.': undefined,
		})
		expect(validateLifecycleData(data)).toEqual([])
		data.states = { 'outer.inner=open': {}, 'outer.flag=off': {}, 'outer.ghost=x': {}, 'outer=x': {}, 'outer..flag=x': {} }
		data.fold = { member: 'outer.inner' }
		expect(codes(validateLifecycleData(data))).toEqual([
			['lifecycle.unknown_member', '/states/outer.inner=open'],
			['lifecycle.unknown_state', '/states/outer.flag=off'],
			['lifecycle.unknown_member', '/states/outer.ghost=x'],
			['lifecycle.unknown_member', '/states/outer=x'],
			['lifecycle.unknown_member', '/states/outer..flag=x'],
			['lifecycle.unknown_member', '/fold/member'],
		])
	})

	it('resolves deep member paths without enumerating every path: 8 levels of 4 members each (65,536 paths) (P1-17 review)', async () => {
		// 每一層的合成都有 4 個 member，全部引用下一層的同一個宣告；最底層是 FSM。
		const defs: Record<string, unknown> = { leaf: { kind: 'fsm', id: 'leaf', initial: 'a', states: { a: { on: { go: 'b' } }, b: { on: { go: 'a' } } } } }
		let below = 'leaf'
		for (let level = 0; level < 8; level++) {
			const name = `level${level}`
			defs[name] = { kind: 'composition', id: name, members: { a: below, b: below, c: below, d: below }, events: { go: [{ member: 'd', event: 'go' }] } }
			below = name
		}
		const data = {
			subject: { title: '很深', summary: '8 層，每層 4 個 member' },
			model: { kind: 'composition', id: 'deep', defs, members: { top: below }, events: { go: [{ member: 'top', event: 'go' }] } },
			states: { 'top.d.d.d.d.d.d.d.d=a': { narrative: '最底層的 a' }, 'top.a.b.c.d.a.b.c.d=b': { narrative: '另一條路徑' } },
			fold: { member: 'top.d.d.d.d.d.d.d.d', merge: { b: 'a' } },
		}
		expect(JSON.stringify(data.model).length).toBeLessThan(2_000)
		expect(validateLifecycleData(data)).toEqual([])
		expect(codes(validateLifecycleData({ ...data, states: { 'top.d.d.d.d.d.d.d=a': {}, 'top.d.d.d.d.d.d.d.d.d=a': {} } }))).toEqual([
			['lifecycle.unknown_member', '/states/top.d.d.d.d.d.d.d=a'],
			['lifecycle.unknown_member', '/states/top.d.d.d.d.d.d.d.d.d=a'],
		])
		const engine = await openEngine()
		const written = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:deep', data }] })
		expect(await lifecycleDomainResolver(engine)({ lifecycleId: written.aliases['tmp:deep']!, member: 'top.d.d.d.d.d.d.d.d' })).toEqual({ status: 'found', deleted: false, states: ['a', 'b'] })
	})

	it('checks the envelope fields: subject is required, wording is single-line text, initiator is one of three, flags are stored only as true', () => {
		const missing = door()
		delete missing.subject
		expect(codes(validateLifecycleData(missing))).toEqual([['semantic.required', '/subject']])
		const data = door()
		data.subject = { title: '門\n第二行', summary: '' }
		data.events = { open: { title: '開\u2028門', initiator: 'robot', condition: false, phrase: '舊欄位' } }
		data.states = { closed: { narrative: 3, transient: false } }
		data.notes = 5
		data.extra = true
		expect(codes(validateLifecycleData(data))).toEqual([
			['semantic.unknown_field', '/extra'],
			['semantic.invalid_value', '/subject/title'],
			['semantic.required', '/subject/summary'],
			['semantic.invalid_value', '/notes'],
			['semantic.unknown_field', '/events/open/phrase'],
			['semantic.invalid_value', '/events/open/title'],
			['semantic.invalid_value', '/events/open/initiator'],
			['semantic.invalid_value', '/events/open/condition'],
			['semantic.invalid_value', '/states/closed/narrative'],
			['semantic.invalid_value', '/states/closed/transient'],
		])
		expect(codes(validateLifecycleData({ subject: { title: 't', summary: 's' } }))).toEqual([['semantic.required', '/model']])
		expect(codes(validateLifecycleData({ subject: { title: 't', summary: 's' }, model: [] }))).toEqual([['semantic.invalid_value', '/model']])
	})

	it('registers the collection at semantic/lifecycles in the semantic category (20 §2, D243)', () => {
		expect(LIFECYCLE_COLLECTION).toMatchObject({ kind: 'lifecycle', directory: 'semantic/lifecycles' })
		expect(PRODUCT_RESOURCE_COLLECTIONS).toContain(LIFECYCLE_COLLECTION)
		expect(categoryOfResource('lifecycle')).toBe('semantic')
	})
})

describe('the model digest (18 §2.1, 11 §7.2)', () => {
	it('stays the same when only the envelope changes, and changes with the model; key order does not count', () => {
		const data = fixture('slice-a-final')
		const before = lifecycleDigest(data.model)
		expect(before).toMatch(/^sha256:[0-9a-f]{64}$/u)
		const reworded = fixture('slice-a-final')
		reworded.subject = { title: '另一個標題', summary: '另一段摘要' }
		;(reworded.events as Record<string, { title: string }>).write!.title = '改過的用語'
		;(reworded.states as Record<string, { narrative: string }>)['lifecycle=open']!.narrative = '改過的敘述'
		reworded.notes = '備註'
		expect(checkLifecycle(reworded).digest).toBe(before)
		const reordered = { ...Object.fromEntries(Object.entries(data.model).reverse()) }
		expect(lifecycleDigest(reordered)).toBe(before)
		const changed = fixture('slice-a-final')
		;(changed.model as { finalMembers: string[] }).finalMembers = []
		expect(lifecycleDigest(changed.model)).not.toBe(before)
	})
})

describe('merifold checks as advisory diagnostics (11 §7.4, D241)', () => {
	it('passes the final slice A model with every assertion verified; the only findings are the integration-layer lints shared by slice A', () => {
		const check = checkLifecycle(fixture('slice-a-final'))
		expect(check).toMatchObject({ status: 'complete', assertions: { status: 'pass' } })
		// 只用使用者無條件事件到不了 final 的狀態（試作紀錄 out/a-08-escape.txt），只是資訊（D296）；細節在 lifecycle-lint.test.ts。
		expect(codes(check.findings)).toEqual(SLICE_A_LINTS)
		expect(check.assertions!.results).toHaveLength(13)
	})

	it('reports the dead end of the pre-D218 variant as a define() warning, with the failed assertion of the spike record (exit condition 3)', () => {
		const check = checkLifecycle(fixture('slice-a-pre-d218'))
		expect(check.status).toBe('complete')
		// 試作紀錄 out/a-variant-pre-D218.check.json：DEAD_END_STATE 一個、claimCanBeLifted FAIL。
		expect(codes(check.findings)).toEqual([['lifecycle.define_warning', expect.stringMatching(/^\/model/u)], ['lifecycle.assertion_failed', '/model/assertions/claimCanBeLifted'], ...SLICE_A_LINTS])
		// dead end 是未完成（D276）；探索性 assertion 的 FAIL 是資訊，以限定路徑識別〔推得：D265、D277〕。
		expect(check.findings[0]).toMatchObject({ level: 'advisory', kind: 'unfinished', message: expect.stringContaining('DEAD_END_STATE') })
		expect(check.findings[1]).toMatchObject({ kind: 'information', assertion: 'claimCanBeLifted', message: expect.stringContaining('assertion claimCanBeLifted fails') })
	})

	it('reports the failed escapeHatch assertion of the pre-D219 variant with its witness; the final model passes it (exit condition 3)', () => {
		const check = checkLifecycle(fixture('slice-a-pre-d219'))
		expect(codes(check.findings)).toEqual([['lifecycle.assertion_failed', '/model/assertions/escapeHatch'], ...SLICE_A_LINTS])
		expect(check.findings[0]!.message).toContain('pushOutcomeUnknown')
		expect(check.assertions!.results.find(result => result.path.join('/') === 'assertions/escapeHatch')).toMatchObject({ status: 'fail' })
		expect(checkLifecycle(fixture('slice-a-final')).assertions!.results.find(result => result.path.join('/') === 'assertions/escapeHatch')).toMatchObject({ status: 'pass' })
	})

	it('reports the empty state machine\'s dead end from define(), followed by the integration-layer lints (P1-19)', () => {
		expect(checkLifecycle(fixture('slice-c-forced-empty')).findings.map(item => item.code)).toEqual(['lifecycle.define_warning', 'lifecycle.state_wording_missing', 'lifecycle.empty_state_machine'])
	})

	it('reports a model over the define() budget as check incomplete, without refusing it (11 §7.2)', () => {
		const data = ring(12)
		expect(lifecycleModelRefusals(data.model)).toEqual([])
		const check = checkLifecycle(data)
		expect(check.status).toBe('incomplete')
		expect(codes(check.findings)).toEqual([['lifecycle.check_incomplete', '/model']])
		expect(check.assertions).toBeUndefined()
		// 同一份模型在預算內完成時沒有這個診斷（上限是真的在起作用）。
		expect(checkLifecycle(data, { define: { ...LIFECYCLE_DEFINE_LIMITS, maxWork: 10_000_000, maxSnapshots: 50_000, maxTransitions: 250_000 } }).status).toBe('complete')
		expect(checkLifecycle(ring(8)).status).toBe('complete')
	})

	it('reports assertions over their budget as check incomplete', () => {
		const check = checkLifecycle(fixture('slice-a-final'), { assertions: { maxWork: 1_000 } })
		expect(check.status).toBe('incomplete')
		expect(codes(check.findings)).toEqual([['lifecycle.check_incomplete', '/model/assertions'], ...SLICE_A_LINTS])
		expect(check.findings[0]).toMatchObject({ kind: 'checkIncomplete', message: expect.stringContaining('13 assertion(s) not verified') })
	})
})

describe('storing Lifecycles through the storage engine and the batch write (24 §1)', () => {
	it('refuses a define()-invalid, misnamed or self-inconsistent Lifecycle on any write path and keeps nothing', async () => {
		const engine = await openEngine()
		const invalid = door()
		;(invalid.model.states as Record<string, { on: Record<string, string> }>).opened!.on.close = 'nowhere'
		const direct = await refusal(engine.collection('lifecycle').create(invalid as never), SemanticValidationError)
		expect(direct).toMatchObject({ resource: { kind: 'lifecycle' } })
		expect(codes(direct.diagnostics)).toEqual([['lifecycle.model_invalid', '/model/states/opened/on/close']])
		const batch = await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', data: invalid }] }), SemanticBatchError)
		expect(batch).toMatchObject({ code: 'semantic.invalid_node' })
		expect(codes(batch.diagnostics)).toEqual([['lifecycle.model_invalid', '/operations/0/data/model/states/opened/on/close']])
		const misnamed = door()
		misnamed.events = { Open: {} }
		const local = await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'feature', data: { title: 'F', summary: 'S' } }, { op: 'create', kind: 'lifecycle', data: misnamed }] }), SemanticBatchError)
		expect(codes(local.diagnostics)).toEqual([['lifecycle.unknown_event', '/operations/1/data/events/Open']])
		// 儲存引擎本身也檢查（不經過批次寫入的寫入路徑）。
		const titled = door()
		titled.model.title = '門'
		const stored = await refusal(engine.collection('lifecycle').create(titled as never), SemanticValidationError)
		expect(codes(stored.diagnostics)).toEqual([['lifecycle.model_extra_field', '/model/title']])
		expect(await engine.collection('lifecycle').ids()).toEqual([])
		expect(await engine.collection('feature').ids()).toEqual([])
		// 批次寫入在比對 revision 之前就檢查內容：內容錯誤先回報。
		const created = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:d', data: door() }] })
		const early = await refusal(applySemanticBatch(engine, { operations: [{ op: 'update', id: created.aliases['tmp:d']!, data: misnamed }] }), SemanticBatchError)
		expect(early).toMatchObject({ code: 'semantic.invalid_node' })
		expect(codes(early.diagnostics)).toEqual([['lifecycle.unknown_event', '/operations/0/data/events/Open']])
	})

	it('creates a Lifecycle with an alias that a decision table in the same batch names, returns its advisory diagnostics, and resolves the member\'s states (24 §1, 11 §8)', async () => {
		const engine = await openEngine()
		const table = {
			conditions: [{ name: 'phase', lifecycleId: 'tmp:cs', member: 'lifecycle' }],
			outputs: [{ name: 'allowed', domain: ['yes', 'no'] }],
			hitPolicy: 'first',
			rules: [{ id: 'open', when: { phase: 'open' }, then: { allowed: 'yes' } }, { id: 'rest', then: { allowed: 'no' } }],
		}
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '變更集', summary: '寫入' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '開啟時才能寫', decisionTable: table } },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:cs', data: fixture('slice-a-pre-d218') },
		] })
		const id = written.aliases['tmp:cs']!
		expect(written.operations[2]).toMatchObject({ op: 'create', kind: 'lifecycle', id })
		expect(written.resources.map(item => [item.kind, item.action])).toEqual([['feature', 'create'], ['rule', 'create'], ['lifecycle', 'create']])
		expect(written.diagnostics.map(item => [item.code, item.level, item.resource.id])).toEqual([['lifecycle.define_warning', 'advisory', id], ['lifecycle.assertion_failed', 'advisory', id], ['lifecycle.single_outcome_step', 'advisory', id], ['lifecycle.single_outcome_step', 'advisory', id], ['lifecycle.user_cannot_finish', 'advisory', id]])
		const rule = (await engine.collection('rule').read(written.aliases['tmp:r']!))!
		expect((rule.data.decisionTable as typeof table).conditions[0]!.lifecycleId).toBe(id)
		// 預設的解析器讀真的 Lifecycle：member 的狀態就是 domain，沒有目標不存在的診斷。
		const report = (await readDecisionTableReport(engine, rule.id))!
		expect(report.findings.filter(item => item.level !== 'advisory')).toEqual([])
		expect(report.analysis).toBeDefined()
	})

	it('updates with the expected revision, refuses an update without it, and soft-deletes and restores a Lifecycle (D58)', async () => {
		const engine = await openEngine()
		const created = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:d', data: door() }] })
		const id = created.aliases['tmp:d']!
		const revision = created.resources[0]!.revision
		expect(created.diagnostics).toEqual([])
		const reworded = { ...door(), subject: { title: '大門', summary: '開和關' } }
		const missing = await refusal(applySemanticBatch(engine, { operations: [{ op: 'update', id, data: reworded }] }), SemanticBatchError)
		expect(missing).toMatchObject({ code: 'semantic.revision_conflict', diagnostics: [expect.objectContaining({ code: 'semantic.expected_revision_required' })] })
		const updated = await applySemanticBatch(engine, { operations: [{ op: 'update', id, data: reworded }], expectedRevisions: { [id]: revision } })
		expect(updated.resources).toEqual([expect.objectContaining({ kind: 'lifecycle', id, action: 'update' })])
		// 和原本相同的內容不產生寫入，檢查結果照樣附上（這裡沒有）。
		const same = await applySemanticBatch(engine, { operations: [{ op: 'update', id, data: reworded }], expectedRevisions: { [id]: updated.resources[0]!.revision } })
		expect(same).toMatchObject({ resources: [], diagnostics: [] })
		const deleted = await applySemanticBatch(engine, { operations: [{ op: 'delete', id }], expectedRevisions: { [id]: updated.resources[0]!.revision } })
		expect(deleted.resources).toEqual([expect.objectContaining({ kind: 'lifecycle', action: 'delete' })])
		expect((await engine.collection('lifecycle').read(id))!.deleted).toBe(true)
		const restored = await applySemanticBatch(engine, { operations: [{ op: 'restore', id }], expectedRevisions: { [id]: deleted.resources[0]!.revision } })
		expect(restored.resources).toEqual([expect.objectContaining({ kind: 'lifecycle', action: 'restore' })])
		for (const operation of [{ op: 'move', id, to: id }, { op: 'relate', id, relation: 'motivates', add: [id] }] as const) {
			const refused = await refusal(applySemanticBatch(engine, { operations: [operation] } as SemanticBatchInput), SemanticBatchError)
			expect(refused.code, operation.op).toBe('semantic.invalid_batch')
		}
		// 關係不能指向 Lifecycle（種類不在允許範圍內，11 §2）。
		const related = await refusal(applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'story', data: { title: 'S', actor: 'a', goal: 'g', value: 'v', motivates: [id] } }] }), SemanticBatchError)
		expect(codes(related.diagnostics)).toEqual([['semantic.relation_target_kind', '/operations/0/data/motivates/0']])
	})

	it('refuses a batch that changes more Lifecycles than the cap before checking any of them, and accepts one at the cap', async () => {
		const engine = await openEngine()
		const creates = (count: number) => Array.from({ length: count }, (_, index) => ({ op: 'create' as const, kind: 'lifecycle' as const, alias: `tmp:l${index}`, data: door() }))
		const refused = await refusal(applySemanticBatch(engine, { operations: creates(MAX_SEMANTIC_BATCH_LIFECYCLES + 1) }), SemanticBatchError)
		expect(refused).toMatchObject({ code: 'semantic.invalid_batch' })
		expect(codes(refused.diagnostics)).toEqual([['semantic.batch_too_many_lifecycles', '/operations']])
		expect(await engine.collection('lifecycle').ids()).toEqual([])
		const written = await applySemanticBatch(engine, { operations: creates(MAX_SEMANTIC_BATCH_LIFECYCLES) })
		expect(written.resources).toHaveLength(MAX_SEMANTIC_BATCH_LIFECYCLES)
		// 軟刪除也算；同一份 Lifecycle 改兩次只算一次。
		const ids = Object.values(written.aliases)
		const revisions = Object.fromEntries(written.resources.map(item => [item.id, item.revision]))
		const created = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:x', data: door() }, { op: 'update', id: 'tmp:x', data: door() }] })
		const deletes = await refusal(applySemanticBatch(engine, { operations: [...ids, created.aliases['tmp:x']!].map(id => ({ op: 'delete' as const, id })), expectedRevisions: { ...revisions, [created.aliases['tmp:x']!]: created.resources[0]!.revision } }), SemanticBatchError)
		expect(codes(deletes.diagnostics)).toEqual([['semantic.batch_too_many_lifecycles', '/operations']])
	})

	it('writes a model over the check budget and reports check incomplete in the response (11 §7.2)', async () => {
		const engine = await openEngine()
		const written = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:r', data: ring(12) }] })
		expect(written.resources).toHaveLength(1)
		expect(written.diagnostics.map(item => [item.code, item.path, item.resource.id])).toEqual([['lifecycle.check_incomplete', '/model', written.aliases['tmp:r']]])
	})

	it('refuses a model whose budget runs out before it compiles, keeps one that runs out while exploring, and refuses a real error (11 §7.2)', async () => {
		const workspace = { kinds: [], read: async () => undefined, ids: async () => [], stored: async () => undefined, isAsset: async () => false }
		const validate = (data: unknown, limits?: Parameters<typeof lifecycleValidator>[0]) => (async () => lifecycleValidator(limits)({ id: 'x', data: data as never, workspace }))()
		// 上限在編譯之前就用完（工作量 10 連 Config 的 snapshot 都做不完）：有效性沒有檢查過，拒絕。
		const early = await refusal(validate(fixture('slice-a-final'), { define: { maxWork: 10 } }), SemanticValidationError)
		expect(codes(early.diagnostics)).toEqual([['lifecycle.model_unverified', '/model']])
		// 編譯完成、探索可達狀態時才超過上限：寫入成功（check_incomplete 在回應裡）。
		await validate(ring(12))
		const invalid = door()
		invalid.model.initial = 'missing'
		expect(codes((await refusal(validate(invalid), SemanticValidationError)).diagnostics)).toEqual([['lifecycle.model_invalid', '/model/initial']])
	})

	it('refuses models that hit merifold\'s depth or size limits before compiling, even though they would have an error (11 §7.2)', () => {
		// 一個轉換的目標不存在，加上 140 層的 not：深度上限在編譯之前用完，error 根本沒有被找到。
		let predicate: Record<string, unknown> = { kind: 'state', is: 'closed' }
		for (let index = 0; index < 140; index++) predicate = { kind: 'not', of: predicate }
		const deepAssertion = door()
		;(deepAssertion.model.states as Record<string, { on: Record<string, string> }>).opened!.on.close = 'nowhere'
		deepAssertion.model.assertions = { deep: { kind: 'invariant', assert: predicate } }
		expect(validateLifecycleData(deepAssertion)).toEqual([])
		expect(codes(lifecycleModelRefusals(deepAssertion.model))).toEqual([['lifecycle.model_unverified', '/model']])
		expect(checkLifecycle(deepAssertion)).toMatchObject({ status: 'invalid', findings: [expect.objectContaining({ code: 'lifecycle.model_unverified', level: 'invalid' })] })
		// 70 層的巢狀合成。
		let config: Record<string, unknown> = { kind: 'fsm', id: 'leaf', initial: 'a', states: { a: { on: { go: 'a' } } } }
		for (let index = 0; index < 70; index++) config = { kind: 'composition', id: `level${index}`, defs: { child: config }, members: { child: 'child' }, events: { go: [{ member: 'child', event: 'go' }] } }
		expect(codes(lifecycleModelRefusals(config))).toEqual([['lifecycle.model_unverified', '/model']])
		// 節點太多（merifold 的 maxDataNodes 預設 10 萬）。
		const states: Record<string, unknown> = {}
		for (let index = 0; index < 40_000; index++) states[`s${index}`] = { on: { go: `s${(index + 1) % 40_000}` } }
		expect(codes(lifecycleModelRefusals({ kind: 'fsm', id: 'wide', initial: 's0', states }))).toEqual([['lifecycle.model_unverified', '/model']])
		// 10 層的巢狀合成在上限內，照樣檢查。
		let shallow: Record<string, unknown> = { kind: 'fsm', id: 'leaf', initial: 'a', states: { a: { on: { go: 'a' } } } }
		for (let index = 0; index < 10; index++) shallow = { kind: 'composition', id: `level${index}`, defs: { child: shallow }, members: { child: 'child' }, events: { go: [{ member: 'child', event: 'go' }] } }
		expect(lifecycleModelRefusals(shallow)).toEqual([])
	})

	it('reuses the write-time define() of the same model object in the batch response, beyond the digest cache (P1-17 review)', async () => {
		const engine = await openEngine()
		const doors = Array.from({ length: MAX_SEMANTIC_BATCH_LIFECYCLES }, (_, index) => {
			const data = door()
			data.model.id = `door${index}x${Date.now()}`
			return data
		})
		const calls = vi.mocked(defineLifecycle).mock.calls.length
		await applySemanticBatch(engine, { operations: doors.map((data, index) => ({ op: 'create' as const, kind: 'lifecycle' as const, alias: `tmp:d${index}`, data })) })
		// 每一份新的模型只跑一次 defineLifecycle()：寫入時的內容檢查跑一次，回應的檢查沿用。
		expect(vi.mocked(defineLifecycle).mock.calls.length - calls).toBe(MAX_SEMANTIC_BATCH_LIFECYCLES)
		// 同一個物件在 digest 快取被擠掉之後仍然沿用。
		const kept = door()
		kept.model.id = `kept${Date.now()}`
		lifecycleModelRefusals(kept.model)
		for (let index = 0; index < 80; index++) lifecycleModelRefusals({ ...door().model, id: `flood${index}x${Date.now()}` })
		const before = vi.mocked(defineLifecycle).mock.calls.length
		checkLifecycle(kept)
		expect(vi.mocked(defineLifecycle).mock.calls.length).toBe(before)
		// 檢查之後就地改了同一個物件：不能沿用舊的結果。
		expect(lifecycleModelRefusals(kept.model)).toEqual([])
		;(kept.model.states as Record<string, { on: Record<string, string> }>).opened!.on.close = 'nowhere'
		expect(codes(lifecycleModelRefusals(kept.model))).toEqual([['lifecycle.model_invalid', '/model/states/opened/on/close']])
	})

	it('accepts Lifecycle operations and kinds in the MCP and HTTP input schemas', () => {
		expect(semanticBatchSchema.safeParse({ operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:l', data: door() }] }).success).toBe(true)
		expect(outlineQuerySchema.safeParse({ kinds: ['lifecycle', 'feature'] }).success).toBe(true)
		expect(searchQuerySchema.safeParse({ query: '門', kinds: ['lifecycle'] }).success).toBe(true)
	})
})

describe('reading Lifecycles (24 §1, D58)', () => {
	it('reads a Lifecycle by ID with its digest and checks, lists it in the outline after the other kinds, and searches its wording', async () => {
		const engine = await openEngine()
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門的規則', summary: 's' } },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:a', data: fixture('slice-a-pre-d219') },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:d', data: door() },
		] })
		const id = written.aliases['tmp:a']!
		const view = (await readSemanticNodeById(engine, id)).view!
		expect(view).toMatchObject({ node: { kind: 'lifecycle', id, deleted: false }, resource: { kind: 'lifecycle', id, title: '變更集' }, diagnostics: [] })
		expect(view.lifecycle).toMatchObject({ digest: lifecycleDigest(fixture('slice-a-pre-d219').model), findings: [expect.objectContaining({ code: 'lifecycle.assertion_failed' }), expect.objectContaining({ code: 'lifecycle.single_outcome_step' }), expect.objectContaining({ code: 'lifecycle.single_outcome_step' }), expect.objectContaining({ code: 'lifecycle.user_cannot_finish', kind: 'information' })] })
		const outline = await semanticOutline(engine)
		expect(outline.entries.map(entry => entry.kind)).toEqual(['feature', 'lifecycle', 'lifecycle'])
		expect(outline.entries.find(entry => entry.id === id)).toMatchObject({ title: '變更集', revision: expect.any(String) })
		const page = await semanticOutline(engine, { kinds: ['lifecycle'], limit: 1 })
		expect(page.entries).toHaveLength(1)
		const rest = await semanticOutline(engine, { kinds: ['lifecycle'], cursor: page.nextCursor })
		expect(rest.entries).toHaveLength(1)
		expect(rest.entries[0]!.id).not.toBe(page.entries[0]!.id)
		const search = await searchSemanticNodes(engine, { query: '門' })
		expect(search.matches.map(match => [match.kind, match.label])).toEqual([['feature', '門的規則'], ['lifecycle', '門']])
		const doorId = written.aliases['tmp:d']!
		expect(search.matches[1]!.fields).toEqual(['/subject/title', '/events/close/title', '/events/open/title', '/states/closed/narrative', '/states/opened/narrative'])
		expect((await searchSemanticNodes(engine, { query: 'merge 正在 push', kinds: ['lifecycle'] })).matches).toEqual([expect.objectContaining({ id, fields: ['/states/merge=pushing/narrative'] })])
		// 已軟刪除的 Lifecycle 不出現在大綱和搜尋，用 ID 讀得到（D58）。
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: doorId }], expectedRevisions: { [doorId]: written.resources[2]!.revision } })
		expect((await semanticOutline(engine, { kinds: ['lifecycle'] })).entries.map(entry => entry.id)).toEqual([id])
		expect((await semanticOutline(engine, { kinds: ['lifecycle'], includeDeleted: true })).entries).toHaveLength(2)
		expect((await searchSemanticNodes(engine, { query: '門', kinds: ['lifecycle'] })).matches).toEqual([])
		expect((await readSemanticNodeById(engine, doorId)).view).toMatchObject({ node: { kind: 'lifecycle', deleted: true } })
	})

	it('reports a Lifecycle edited around the service as invalid when read, and skips an unreadable file in listings', async () => {
		const project = await makeStorageProject(cleanup)
		const engine = project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
		const written = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:d', data: door() }, { op: 'create', kind: 'lifecycle', alias: 'tmp:e', data: door() }] })
		const path = (alias: string) => join(project.repo, '.specdesk', 'semantic', 'lifecycles', `${written.aliases[alias]}.json`)
		await writeFile(path('tmp:d'), `${JSON.stringify({ id: written.aliases['tmp:d'], ...door(), model: { kind: 'fsm', id: 'door', initial: 'gone', states: { closed: { title: '關' } } } })}\n`)
		const view = (await readSemanticNodeById(engine, written.aliases['tmp:d']!)).view!
		expect(codes(view.diagnostics)).toEqual([['lifecycle.model_extra_field', '/model/states/closed/title'], ['lifecycle.unknown_event', '/events/open'], ['lifecycle.unknown_event', '/events/close'], ['lifecycle.unknown_state', '/states/opened']])
		expect(view.lifecycle).toMatchObject({ status: 'invalid' })
		await writeFile(path('tmp:e'), '{ not json')
		const outline = await semanticOutline(engine, { kinds: ['lifecycle'] })
		expect(outline.entries.map(entry => entry.id)).toEqual([written.aliases['tmp:d']])
		expect(outline.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.unreadable_resource', path: `semantic/lifecycles/${written.aliases['tmp:e']}.json` })])
	})
})

describe('the Lifecycle domain resolver for decision tables (11 §8, 21 §2, D110)', () => {
	it('resolves a member\'s declared states, a single FSM\'s states, and reports missing Lifecycles and members', async () => {
		const engine = await openEngine()
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:cs', data: fixture('slice-a-final') },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:d', data: door() },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:n', data: nested() },
		] })
		const resolve = lifecycleDomainResolver(engine)
		const cs = written.aliases['tmp:cs']!
		const doorId = written.aliases['tmp:d']!
		// 儲存引擎把 key 依字典序寫出，domain 的順序跟著檔案。
		expect(await resolve({ lifecycleId: cs, member: 'lifecycle' })).toEqual({ status: 'found', deleted: false, states: ['abandoned', 'abandonedPendingOutcome', 'merged', 'open'] })
		expect(await resolve({ lifecycleId: cs, member: 'merge' })).toMatchObject({ status: 'found', states: expect.arrayContaining(['idle', 'unknown', 'done']) })
		expect(await resolve({ lifecycleId: cs, member: 'mergeAttempt' })).toEqual({ status: 'member_missing', deleted: false })
		expect(await resolve({ lifecycleId: cs })).toEqual({ status: 'member_missing', deleted: false })
		expect(await resolve({ lifecycleId: doorId })).toEqual({ status: 'found', deleted: false, states: ['closed', 'opened'] })
		expect(await resolve({ lifecycleId: doorId, member: 'door' })).toEqual({ status: 'member_missing', deleted: false })
		// 巢狀合成用 member 路徑（D256）；停在合成上、或只寫最後一層的名稱都不是 domain。
		const nestedId = written.aliases['tmp:n']!
		expect(await resolve({ lifecycleId: nestedId, member: 'outer.inner.gate' })).toEqual({ status: 'found', deleted: false, states: ['open', 'shut'] })
		expect(await resolve({ lifecycleId: nestedId, member: 'outer.flag' })).toEqual({ status: 'found', deleted: false, states: ['x', 'y'] })
		for (const member of ['outer', 'outer.inner', 'gate', 'inner.gate']) expect(await resolve({ lifecycleId: nestedId, member }), member).toEqual({ status: 'member_missing', deleted: false })
		expect(await resolve({ lifecycleId: '019ae000-0000-7000-8000-00000000ffff' })).toEqual({ status: 'lifecycle_missing' })
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: doorId }], expectedRevisions: { [doorId]: written.resources[1]!.revision } })
		expect(await lifecycleDomainResolver(engine)({ lifecycleId: doorId })).toEqual({ status: 'found', deleted: true, states: ['closed', 'opened'] })
	})

	it('turns a state the decision table names but the Lifecycle lacks into a missing target, and a deleted Lifecycle into a deleted target (D110)', async () => {
		const engine = await openEngine()
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:d', data: door() },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 's' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '只有關著的門能開', decisionTable: {
				conditions: [{ name: 'door', lifecycleId: 'tmp:d' }],
				outputs: [{ name: 'allowed', domain: ['yes', 'no'] }],
				hitPolicy: 'unique',
				rules: [{ id: 'closed', when: { door: 'closed' }, then: { allowed: 'yes' } }, { id: 'ajar', when: { door: 'ajar' }, then: { allowed: 'no' } }],
			} } },
		] })
		const ruleId = written.aliases['tmp:r']!
		const doorId = written.aliases['tmp:d']!
		const findings = (await readDecisionTableReport(engine, ruleId))!.findings
		expect(findings.filter(item => item.level === 'missing_target').map(item => [item.code, item.path])).toEqual([['decision_table.state_missing', '/decisionTable/rules/1/when/door']])
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: doorId }], expectedRevisions: { [doorId]: written.resources.find(item => item.id === doorId)!.revision } })
		const after = (await readDecisionTableReport(engine, ruleId))!.findings
		// Lifecycle 已軟刪除時，不存在的狀態也只算「已軟刪除」（11 §7.4〔推得：D110〕）。
		expect(after.map(item => [item.level, item.code])).toEqual(expect.arrayContaining([['deleted_target', 'decision_table.lifecycle_deleted'], ['deleted_target', 'decision_table.state_missing']]))
		expect(after.filter(item => item.level === 'missing_target')).toEqual([])
	})

	it('treats a member missing from a soft-deleted Lifecycle as deleted, not missing (11 §7.4, D110)', async () => {
		const engine = await openEngine()
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:n', data: nested() },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'F', summary: 's' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '旗標', decisionTable: {
				conditions: [{ name: 'flag', lifecycleId: 'tmp:n', member: 'outer.gone' }],
				outputs: [{ name: 'allowed', domain: ['yes', 'no'] }],
				hitPolicy: 'first',
				rules: [{ id: 'all', then: { allowed: 'yes' } }],
			} } },
		] })
		const nestedId = written.aliases['tmp:n']!
		const ruleId = written.aliases['tmp:r']!
		const findings = async () => (await readDecisionTableReport(engine, ruleId))!.findings.map(item => [item.level, item.code])
		expect(await findings()).toEqual([['missing_target', 'decision_table.member_missing']])
		expect(await lifecycleDomainResolver(engine)({ lifecycleId: nestedId, member: 'outer.gone' })).toEqual({ status: 'member_missing', deleted: false })
		await applySemanticBatch(engine, { operations: [{ op: 'delete', id: nestedId }], expectedRevisions: { [nestedId]: written.resources.find(item => item.id === nestedId)!.revision } })
		expect(await lifecycleDomainResolver(engine)({ lifecycleId: nestedId, member: 'outer.gone' })).toEqual({ status: 'member_missing', deleted: true })
		expect(await findings()).toEqual([['deleted_target', 'decision_table.lifecycle_deleted']])
	})
})
