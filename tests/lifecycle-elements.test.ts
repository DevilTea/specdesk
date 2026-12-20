import { defineLifecycle } from 'bedrock/lifecycle'
import { describe, expect, it } from 'vitest'

import { compileLifecycle } from '../src/platform/semantic/lifecycle-compile'
import { lifecycleCompiledName, lifecycleElementIdOfName, lifecycleElementsDigest, lifecycleUnusedEvents, validateLifecycleElements, type LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { importLegacyLifecycle } from '../src/platform/semantic/lifecycle-import'
import { SemanticValidationError } from '../src/platform/semantic/schema'
import { fixedIds, importFixture, readLegacyFixture } from './support/lifecycle-elements'

// 驗收依據（F-04a，docs/plan/phase-1.md）：
// - (1) 元素格式的 schema 和同一個資源內的檢查（11 §7.2〔推得：D323〕，欄位照 F-00 設計提案 §4.1、§4.2、§4.7）：`necessary` 必填
//   （D323）；`key` 的寫法和範圍（11 §7.2「`key` 的範圍」）；說明和旗標只在根的公開事件；內部引用解析得到；member 的機器不形成
//   循環；根是 FSM 時只有它自己；fold 的鏈和循環不擋（D301）。
// - (5) digest（D323、D339）：只改 `key` 和說明（title、敘述、主體、notes、derivedFrom）不變；改旗標（發動者、條件事件、中斷、
//   過渡步驟、必要標示）、`fold`、結構、ID 會變。
// 例子是 F-00 設計提案 §4.13 的訂單付款（根是 FSM）和兩段工作（合成、重用 def）。

const id = (n: number) => `0193f1a0-0000-7000-8000-000000000${String(n).padStart(3, '0')}`

function orderPayment(): LifecycleElements {
	return structuredClone({
		subject: { title: '訂單付款', summary: '訂單從結帳到付款完成。' },
		root: id(410),
		machines: {
			[id(410)]: {
				key: 'orderPayment',
				kind: 'fsm',
				initial: id(411),
				states: {
					[id(411)]: { key: 'draft', narrative: '訂單還在購物車', on: { [id(421)]: id(412) } },
					[id(412)]: { key: 'awaitingPayment', narrative: '訂單等待付款', on: { [id(422)]: id(413), [id(423)]: id(412) } },
					[id(413)]: { key: 'paid', narrative: '訂單已付款', final: true },
				},
				events: {
					[id(421)]: { key: 'submit', title: '顧客結帳', initiator: 'user' },
					[id(422)]: { key: 'paymentAccepted', title: '付款被接受', initiator: 'service', condition: true },
					[id(423)]: { key: 'paymentRejected', title: '付款被拒絕', initiator: 'service', condition: true },
				},
				assertions: {
					[id(431)]: {
						key: 'paidAcceptsNoPayment',
						title: '已付款不能再付款',
						necessary: true,
						kind: 'invariant',
						when: { kind: 'state', is: id(413) },
						assert: { kind: 'not', of: { kind: 'any', of: [{ kind: 'enabled', event: id(422) }, { kind: 'enabled', event: id(423) }] } },
					},
					[id(432)]: { key: 'paidIsReachable', necessary: false, kind: 'reachability', assert: { kind: 'state', is: id(413) } },
				},
			},
		},
	} as LifecycleElements)
}

function pipeline(): LifecycleElements {
	return structuredClone({
		subject: { title: '兩段工作', summary: '第一段完成後自動開始第二段。' },
		root: id(610),
		machines: {
			[id(610)]: {
				key: 'pipeline',
				kind: 'composition',
				members: {
					[id(612)]: { key: 'first', machine: id(611), title: '第一段' },
					[id(613)]: { key: 'second', machine: id(611), title: '第二段' },
				},
				events: {
					[id(618)]: { key: 'run', title: '開始第一段', initiator: 'user', dispatch: [{ member: id(612), event: id(616) }] },
				},
				routes: [{ from: { member: id(612), signal: id(617) }, to: [{ member: id(613), event: id(616) }] }],
				signals: { [id(619)]: { key: 'completed', forward: { final: true } } },
				finalMembers: [id(612), id(613)],
				assertions: { [id(620)]: { key: 'canFinish', title: '兩段都做得完', necessary: true, kind: 'reachability', assert: { kind: 'final' } } },
			},
			[id(611)]: {
				key: 'task',
				kind: 'fsm',
				initial: id(614),
				states: {
					[id(614)]: { key: 'idle', narrative: '還沒開始', on: { [id(616)]: id(615) } },
					[id(615)]: { key: 'done', narrative: '已完成', final: true },
				},
				events: { [id(616)]: { key: 'run' } },
				signals: { [id(617)]: { key: 'completed', select: { target: id(615) } } },
			},
		},
	} as LifecycleElements)
}

// 測試裡就地改例子的各層欄位。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Mutable = Record<string, any>
/** 改一份例子再檢查，回傳 `[code, path]`。 */
function issues(base: () => LifecycleElements, change: (doc: Mutable) => void): string[][] {
	const doc = base() as unknown as Mutable
	change(doc)
	return validateLifecycleElements(doc).map(item => [item.code, item.path])
}

/** 改過的文件裡沒有用到的 FSM 事件（D349；D472 之後是 D 級，不擋寫入）：`[code, path]`，形狀和 {@link issues} 相同，寫入的檢查要先通過。 */
function unused(base: () => LifecycleElements, change: (doc: Mutable) => void): string[][] {
	const doc = base() as unknown as Mutable
	change(doc)
	expect(validateLifecycleElements(doc)).toEqual([])
	return lifecycleUnusedEvents(doc).map(item => ['lifecycle.unused_event', item.path])
}

describe('元素格式的檢查（F-04a (1)）', () => {
	it('設計提案 §4.13 的兩個例子通過檢查，編譯之後 define() 有效', () => {
		for (const doc of [orderPayment(), pipeline()]) {
			expect(validateLifecycleElements(doc)).toEqual([])
			const definition = defineLifecycle(compileLifecycle(doc).config)
			expect(definition.diagnostics.filter(item => item.severity === 'error')).toEqual([])
			expect(definition.valid).toBe(true)
		}
	})

	it('key 名稱模式編譯出設計提案寫的 Config（訂單付款就是 spike 的 order.lifecycle.json）', () => {
		expect(compileLifecycle(orderPayment(), 'key').config).toEqual({
			kind: 'fsm',
			id: 'orderPayment',
			initial: 'draft',
			states: {
				awaitingPayment: { on: { paymentAccepted: 'paid', paymentRejected: 'awaitingPayment' } },
				draft: { on: { submit: 'awaitingPayment' } },
				paid: { type: 'final' },
			},
			assertions: {
				paidAcceptsNoPayment: { kind: 'invariant', when: { kind: 'state', is: 'paid' }, assert: { kind: 'not', of: { kind: 'any', of: [{ kind: 'enabled', event: 'paymentAccepted' }, { kind: 'enabled', event: 'paymentRejected' }] } } },
				paidIsReachable: { kind: 'reachability', assert: { kind: 'state', is: 'paid' } },
			},
		})
		// ID 名稱模式：設計提案 §4.13 的開頭。
		const byId = compileLifecycle(orderPayment(), 'id').config as unknown as Mutable
		expect(byId.id).toBe('x0193f1a0000070008000000000000410')
		expect(byId.states.x0193f1a0000070008000000000000411).toEqual({ on: { x0193f1a0000070008000000000000421: 'x0193f1a0000070008000000000000412' } })
	})

	it('合成重用 def：兩個 member 用同一台 FSM，編譯後的 defs 只有一份，member 指向同一個宣告', () => {
		const config = compileLifecycle(pipeline(), 'key').config as unknown as Mutable
		expect(config.members).toEqual({ first: 'task', second: 'task' })
		expect(Object.keys(config.defs)).toEqual(['task'])
		expect(config.routes).toEqual([{ from: { member: 'first', signal: 'completed' }, to: [{ member: 'second', event: 'run' }] }])
		expect(config.emits).toEqual({ completed: { final: true } })
	})

	it('assertion 的 necessary 必填，沒有預設值（D323）', () => {
		expect(issues(orderPayment, (doc) => { delete doc.machines[id(410)].assertions[id(432)].necessary })).toEqual([['semantic.required', `/machines/${id(410)}/assertions/${id(432)}/necessary`]])
		expect(issues(orderPayment, (doc) => { doc.machines[id(410)].assertions[id(432)].necessary = 'no' })).toEqual([['semantic.invalid_value', `/machines/${id(410)}/assertions/${id(432)}/necessary`]])
	})

	it('key 是小寫開頭的 camelCase，範圍內不重複；不同種類、不同機器可以同名（11 §7.2）', () => {
		expect(issues(orderPayment, (doc) => { doc.machines[id(410)].states[id(411)].key = 'Draft' })).toEqual([['lifecycle.invalid_name', `/machines/${id(410)}/states/${id(411)}/key`]])
		expect(issues(orderPayment, (doc) => { delete doc.machines[id(410)].events[id(421)].key })).toEqual([['semantic.required', `/machines/${id(410)}/events/${id(421)}/key`]])
		expect(issues(orderPayment, (doc) => { doc.machines[id(410)].states[id(412)].key = 'draft' })).toEqual([['lifecycle.duplicate_key', `/machines/${id(410)}/states/${id(412)}/key`]])
		expect(issues(orderPayment, (doc) => { doc.machines[id(410)].events[id(422)].key = 'submit' })).toEqual([['lifecycle.duplicate_key', `/machines/${id(410)}/events/${id(422)}/key`]])
		// 狀態、事件、assertion、機器同名：不同種類，允許。
		expect(issues(orderPayment, (doc) => {
			doc.machines[id(410)].states[id(411)].key = 'submit'
			doc.machines[id(410)].assertions[id(431)].key = 'submit'
			doc.machines[id(410)].key = 'submit'
		})).toEqual([])
		// 兩段工作：合成的事件 run 和 FSM 的事件 run、合成的 signal completed 和 FSM 的 signal completed 同名（不同機器）。
		expect(issues(pipeline, () => {})).toEqual([])
		// 機器的 key 在整份 Lifecycle 裡不重複；member 在同一個合成裡不重複。
		expect(issues(pipeline, (doc) => { doc.machines[id(611)].key = 'pipeline' })).toEqual([['lifecycle.duplicate_key', `/machines/${id(611)}/key`]])
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].members[id(613)].key = 'first' })).toEqual([['lifecycle.duplicate_key', `/machines/${id(610)}/members/${id(613)}/key`]])
	})

	it('元素 ID 是小寫的 UUIDv7，整份不重複', () => {
		expect(issues(orderPayment, (doc) => {
			const state = doc.machines[id(410)].states[id(413)]
			delete doc.machines[id(410)].states[id(413)]
			doc.machines[id(410)].states['not-a-uuid'] = state
		})).toContainEqual(['lifecycle.invalid_id', `/machines/${id(410)}/states/not-a-uuid`])
		// 狀態的 ID 和事件的 ID 相同：兩種元素也不能共用 ID。
		expect(issues(orderPayment, (doc) => {
			doc.machines[id(410)].events[id(413)] = { key: 'cancel' }
			doc.machines[id(410)].states[id(411)].on[id(413)] = id(411)
		})).toEqual([['lifecycle.duplicate_id', `/machines/${id(410)}/events/${id(413)}`]])
	})

	it('說明和旗標只寫在根的公開事件（11 §7.2〔推得：D323〕）', () => {
		for (const field of ['title', 'initiator', 'condition', 'interrupt']) {
			const value = field === 'title' ? '執行' : field === 'initiator' ? 'user' : true
			expect(issues(pipeline, (doc) => { doc.machines[id(611)].events[id(616)][field] = value })).toEqual([['lifecycle.wording_not_public', `/machines/${id(611)}/events/${id(616)}/${field}`]])
		}
		// 根是 FSM 時，它的事件就是公開事件。
		expect(issues(orderPayment, () => {})).toEqual([])
	})

	it('旗標只存 true；發動者是三種之一；敘述和 title 只能一行', () => {
		expect(issues(orderPayment, (doc) => { doc.machines[id(410)].events[id(422)].condition = false })).toEqual([['semantic.invalid_value', `/machines/${id(410)}/events/${id(422)}/condition`]])
		expect(issues(orderPayment, (doc) => { doc.machines[id(410)].events[id(421)].initiator = 'robot' })).toEqual([['semantic.invalid_value', `/machines/${id(410)}/events/${id(421)}/initiator`]])
		expect(issues(orderPayment, (doc) => { doc.machines[id(410)].states[id(411)].transient = 1 })).toEqual([['semantic.invalid_value', `/machines/${id(410)}/states/${id(411)}/transient`]])
		expect(issues(orderPayment, (doc) => { doc.machines[id(410)].states[id(411)].narrative = '第一行\n第二行' })).toEqual([['semantic.invalid_value', `/machines/${id(410)}/states/${id(411)}/narrative`]])
		expect(issues(orderPayment, (doc) => { doc.machines[id(410)].states[id(411)].description = '?' })).toEqual([['semantic.unknown_field', `/machines/${id(410)}/states/${id(411)}/description`]])
		// 狀態的 title 選填、只能一行（11 §7.2〔共識：D437〕）。
		expect(issues(orderPayment, (doc) => { doc.machines[id(410)].states[id(411)].title = '草稿' })).toEqual([])
		expect(issues(orderPayment, (doc) => { doc.machines[id(410)].states[id(411)].title = '第一行\n第二行' })).toEqual([['semantic.invalid_value', `/machines/${id(410)}/states/${id(411)}/title`]])
		expect(issues(orderPayment, (doc) => { doc.machines[id(410)].assertions[id(431)].within = 3 })).toEqual([['semantic.unknown_field', `/machines/${id(410)}/assertions/${id(431)}/within`]])
	})

	it('FSM 的事件要出現在某個狀態的 on 或某個 signal filter 的 event，否則是未完成（D349；D472：D 級，寫入不擋）', () => {
		expect(unused(orderPayment, (doc) => { doc.machines[id(410)].events[id(424)] = { key: 'cancel' } })).toEqual([['lifecycle.unused_event', `/machines/${id(410)}/events/${id(424)}`]])
		// 拿掉唯一用到它的轉換，事件就沒用到。
		expect(unused(orderPayment, (doc) => { delete doc.machines[id(410)].states[id(412)].on[id(423)] })).toEqual([['lifecycle.unused_event', `/machines/${id(410)}/events/${id(423)}`]])
		// 只被 signal filter 用到也算用到（`define()` 另外會回報 filter 對不到轉換）。
		expect(unused(orderPayment, (doc) => {
			doc.machines[id(410)].events[id(424)] = { key: 'cancel' }
			doc.machines[id(410)].signals = { [id(425)]: { key: 'cancelled', select: { event: id(424) } } }
		})).toEqual([])
		// 合成的事件不需要（它們是 dispatch 的來源，本身就是公開事件）。
		expect(unused(pipeline, (doc) => { doc.machines[id(610)].events[id(630)] = { key: 'again', dispatch: [{ member: id(613), event: id(616) }] } })).toEqual([])
	})

	it('FSM 內部的引用：initial、on 的事件和目標屬於同一台 FSM', () => {
		expect(issues(orderPayment, (doc) => { doc.machines[id(410)].initial = id(999) })).toEqual([['lifecycle.unknown_state', `/machines/${id(410)}/initial`]])
		expect(issues(orderPayment, (doc) => { doc.machines[id(410)].states[id(411)].on = { [id(999)]: id(412) } })).toEqual([['lifecycle.unknown_event', `/machines/${id(410)}/states/${id(411)}/on/${id(999)}`]])
		expect(issues(orderPayment, (doc) => { doc.machines[id(410)].states[id(411)].on[id(421)] = id(999) })).toEqual([['lifecycle.unknown_state', `/machines/${id(410)}/states/${id(411)}/on/${id(421)}`]])
	})

	it('合成的引用：member 的機器、dispatch、routes、signal 的 forward、finalMembers', () => {
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].members[id(612)].machine = id(999) })).toEqual([['lifecycle.unknown_machine', `/machines/${id(610)}/members/${id(612)}/machine`]])
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].events[id(618)].dispatch[0].member = id(611) })).toEqual([['lifecycle.unknown_member', `/machines/${id(610)}/events/${id(618)}/dispatch/0/member`]])
		// dispatch 的事件要是那個 member 的機器的事件：合成自己的公開事件不算。
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].events[id(618)].dispatch[0].event = id(618) })).toEqual([['lifecycle.unknown_event', `/machines/${id(610)}/events/${id(618)}/dispatch/0/event`]])
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].routes[0].from.signal = id(619) })).toEqual([['lifecycle.unknown_signal', `/machines/${id(610)}/routes/0/from/signal`]])
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].routes[0].to[0].optional = 'yes' })).toEqual([['semantic.invalid_value', `/machines/${id(610)}/routes/0/to/0/optional`]])
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].routes[0].to[0].optional = false })).toEqual([])
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].signals[id(619)].forward = { member: id(613), signal: id(616) } })).toEqual([['lifecycle.unknown_signal', `/machines/${id(610)}/signals/${id(619)}/forward/signal`]])
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].finalMembers = [id(611)] })).toEqual([['lifecycle.unknown_member', `/machines/${id(610)}/finalMembers/0`]])
		expect(issues(pipeline, (doc) => { delete doc.machines[id(610)].events[id(618)].dispatch })).toEqual([['semantic.required', `/machines/${id(610)}/events/${id(618)}/dispatch`]])
		expect(issues(pipeline, (doc) => { doc.machines[id(611)].signals[id(617)].select = {} })).toEqual([['semantic.required', `/machines/${id(611)}/signals/${id(617)}/select`]])
	})

	it('predicate 的引用：member 是直接 member，state 選到 FSM，事件、observable、signal 在範圍內；transition 專用的種類只在 transition 的 assert', () => {
		const assertion = `/machines/${id(610)}/assertions/${id(620)}`
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].assertions[id(620)].assert = { kind: 'state', member: id(612), is: id(614) } })).toEqual([])
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].assertions[id(620)].assert = { kind: 'state', is: id(614) } })).toEqual([['lifecycle.unknown_state', `${assertion}/assert/is`]])
		// state 選到合成（合成本身，或 member 的機器是合成）：訊息說明要選 FSM，不是「沒有這個狀態」。
		const nested = (doc: Mutable) => {
			doc.machines[id(640)] = { key: 'box', kind: 'composition', members: { [id(641)]: { key: 'inner', machine: id(611) } }, events: {} }
			doc.machines[id(610)].members[id(642)] = { key: 'boxed', machine: id(640) }
		}
		for (const assert of [{ kind: 'state', is: id(614) }, { kind: 'state', member: id(642), is: id(614) }]) {
			const doc = pipeline() as unknown as Mutable
			nested(doc)
			doc.machines[id(610)].assertions[id(620)].assert = assert
			expect(validateLifecycleElements(doc).map(item => [item.code, item.path, item.message])).toEqual([['lifecycle.unknown_state', `${assertion}/assert/is`, 'A state predicate selects an FSM: name a member whose machine is an FSM, or use it in an FSM.']])
		}
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].assertions[id(620)].assert = { kind: 'state', member: id(611), is: id(614) } })).toEqual([['lifecycle.unknown_member', `${assertion}/assert/member`]])
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].assertions[id(620)].assert = { kind: 'enabled', member: id(612), event: id(618) } })).toEqual([['lifecycle.unknown_event', `${assertion}/assert/event`]])
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].assertions[id(620)].assert = { kind: 'observable', member: id(612), name: id(999) } })).toEqual([['lifecycle.unknown_observable', `${assertion}/assert/name`]])
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].assertions[id(620)].assert = { kind: 'not', of: { kind: 'all', of: [] } } })).toEqual([['semantic.invalid_value', `${assertion}/assert/of/of`]])
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].assertions[id(620)] = { key: 'x', necessary: false, kind: 'invariant', assert: { kind: 'signal', signal: id(619) } } })).toEqual([['semantic.invalid_value', `${assertion}/assert/kind`]])
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].assertions[id(620)] = { key: 'x', necessary: false, kind: 'transition', event: id(618), assert: { kind: 'signal', signal: id(619) } } })).toEqual([])
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].assertions[id(620)] = { key: 'x', necessary: false, kind: 'transition', event: id(616), assert: { kind: 'unchanged' } } })).toEqual([['lifecycle.unknown_event', `${assertion}/event`]])
		// FSM 沒有 member。
		expect(issues(orderPayment, (doc) => { doc.machines[id(410)].assertions[id(432)].assert = { kind: 'state', member: id(413), is: id(413) } })).toEqual([['lifecycle.unknown_member', `/machines/${id(410)}/assertions/${id(432)}/assert/member`]])
	})

	it('member 的機器不能形成循環；根是 FSM 時 machines 只有它自己；根不能是 member', () => {
		const cyclic = issues(pipeline, (doc) => {
			doc.machines[id(611)] = { key: 'loop', kind: 'composition', members: { [id(700)]: { key: 'back', machine: id(701) } }, events: {} }
			doc.machines[id(701)] = { key: 'loopBack', kind: 'composition', members: { [id(702)]: { key: 'again', machine: id(611) } }, events: {} }
			doc.machines[id(610)].events = {}
			delete doc.machines[id(610)].routes
			delete doc.machines[id(610)].signals
			delete doc.machines[id(610)].finalMembers
			doc.machines[id(610)].assertions[id(620)].assert = { kind: 'deadEnd' }
		})
		expect(cyclic.map(([code]) => code)).toEqual(['lifecycle.machine_cycle'])
		expect(issues(orderPayment, (doc) => { doc.machines[id(500)] = { key: 'other', kind: 'fsm', initial: id(501), states: { [id(501)]: { key: 'only' } }, events: {} } })).toEqual([['lifecycle.root_fsm_extra_machine', `/machines/${id(500)}`]])
		// 根當 member 也形成循環，兩個診斷都有；根是 member 用專用的碼。
		expect(issues(pipeline, (doc) => { doc.machines[id(610)].members[id(613)].machine = id(610) })).toEqual(expect.arrayContaining([['lifecycle.root_is_member', `/machines/${id(610)}/members/${id(613)}/machine`]]))
	})

	it('fold：member 路徑指到 FSM、merge 的狀態屬於那台 FSM；鏈和循環不擋（D301）', () => {
		expect(issues(pipeline, (doc) => { doc.fold = { member: [id(613)], merge: { [id(614)]: id(615) } } })).toEqual([])
		expect(issues(pipeline, (doc) => { doc.fold = { merge: {} } })).toEqual([['semantic.required', '/fold/member']])
		expect(issues(pipeline, (doc) => { doc.fold = { member: [id(611)], merge: {} } })).toEqual([['lifecycle.unknown_member', '/fold/member/0']])
		expect(issues(pipeline, (doc) => { doc.fold = { member: [id(613)], merge: { [id(614)]: id(999) } } })).toEqual([['lifecycle.unknown_state', `/fold/merge/${id(614)}`]])
		expect(issues(pipeline, (doc) => { doc.fold = { member: [id(613)], merge: { [id(614)]: id(614) } } })).toEqual([['semantic.invalid_value', `/fold/merge/${id(614)}`]])
		expect(issues(orderPayment, (doc) => { doc.fold = { member: [], merge: {} } })).toEqual([['semantic.invalid_value', '/fold/member']])
		// 鏈（draft → awaitingPayment → paid）和循環都不擋。
		expect(issues(orderPayment, (doc) => { doc.fold = { merge: { [id(411)]: id(412), [id(412)]: id(413) } } })).toEqual([])
		expect(issues(orderPayment, (doc) => { doc.fold = { merge: { [id(411)]: id(412), [id(412)]: id(411) } } })).toEqual([])
	})

	it('編譯前先檢查：不合法的內容不編譯', () => {
		const doc = orderPayment() as unknown as Mutable
		delete doc.machines[id(410)].assertions[id(431)].necessary
		expect(() => compileLifecycle(doc)).toThrow(SemanticValidationError)
	})
})

describe('匯入器（F-04a）', () => {
	it('舊格式沒有必要標示的 assertion 匯入成探索性，外殼標成必要的匯入成必要（D277、D323）', () => {
		const legacy = readLegacyFixture('slice-a-final')
		const plain = importFixture('slice-a-final')
		expect(Object.values(plain.machines[plain.root]!.assertions!).every(item => item.necessary === false)).toBe(true)
		const marked = importLegacyLifecycle({ ...legacy, assertions: { escapeHatch: { necessary: true } } }, { newId: fixedIds() })
		expect(marked.ok).toBe(true)
		if (!marked.ok) return
		const assertions = Object.values(marked.value.machines[marked.value.root]!.assertions!)
		expect(assertions.filter(item => item.necessary).map(item => item.key)).toEqual(['escapeHatch'])
	})

	it('外殼的事件旗標和狀態的敘述寫到元素上', () => {
		const elements = importFixture('slice-a-final')
		const root = elements.machines[elements.root]!
		const crashed = Object.values(root.events).find(event => event.key === 'serviceCrashed')!
		expect(crashed.interrupt).toBe(true)
		const transient = Object.values(elements.machines).flatMap(machine => machine.kind === 'fsm' ? Object.values(machine.states) : []).filter(state => state.transient)
		expect(transient.length).toBeGreaterThan(0)
	})

	it('同一台 FSM 被兩個 member 使用、外殼寫了不同的敘述時無法對應（元素格式每個狀態只寫一次）', () => {
		const legacy = {
			subject: { title: '兩段', summary: '重用。' },
			model: { kind: 'composition', id: 'pipeline', defs: { task: { kind: 'fsm', id: 'task', initial: 'idle', states: { idle: { on: { run: 'done' } }, done: { type: 'final' } } } }, members: { first: 'task', second: 'task' }, events: { run: [{ member: 'first', event: 'run' }] } },
			states: { 'first=done': { narrative: '第一段完成' }, 'second=done': { narrative: '第二段完成' } },
		}
		const result = importLegacyLifecycle(legacy, { newId: fixedIds() })
		expect(result.ok).toBe(false)
		if (!result.ok) expect(result.diagnostics.map(item => [item.code, item.path])).toEqual([['lifecycle.import_conflict', '/states/first=done']])
		const same = importLegacyLifecycle({ ...legacy, states: { 'first=done': { narrative: '完成' }, 'second=done': { narrative: '完成' } } }, { newId: fixedIds() })
		expect(same.ok).toBe(true)
	})

	it('共用的 FSM 只在部分 member 路徑寫了外殼：有寫和沒寫也算不同，匯入拒絕，不自動拆開 FSM（D350）', () => {
		// review 的重現案例：first、second 共用 task，只寫了 first=mid 的敘述和 transient。
		const legacy = {
			subject: { title: '兩段', summary: '重用。' },
			model: {
				kind: 'composition',
				id: 'pipeline',
				defs: { task: { kind: 'fsm', id: 'task', initial: 'idle', states: { idle: { on: { start: 'mid' } }, mid: { on: { finish: 'done', fail: 'idle' } }, done: { type: 'final' } } } },
				members: { first: 'task', second: 'task' },
				events: { start: [{ member: 'first', event: 'start' }], finish: [{ member: 'first', event: 'finish' }], fail: [{ member: 'first', event: 'fail' }] },
			},
			states: { 'first=mid': { narrative: '處理中', transient: true } },
		}
		const result = importLegacyLifecycle(legacy, { newId: fixedIds() })
		expect(result.ok).toBe(false)
		if (!result.ok) {
			expect(result.diagnostics.map(item => [item.code, item.path])).toEqual([['lifecycle.import_conflict', '/states/first=mid']])
			expect(result.diagnostics[0]!.message).toContain('second, which has no entry')
		}
		// 兩條路徑都寫一樣的條目就能匯入，兩條都沒寫也可以。
		expect(importLegacyLifecycle({ ...legacy, states: { 'first=mid': { narrative: '處理中', transient: true }, 'second=mid': { narrative: '處理中', transient: true } } }, { newId: fixedIds() }).ok).toBe(true)
		expect(importLegacyLifecycle({ ...legacy, states: {} }, { newId: fixedIds() }).ok).toBe(true)
	})

	it('巢狀 defs 照詞法查找攤平；defs 的 key 和宣告的 id 不同時無法對應', () => {
		const nested = {
			subject: { title: '巢狀', summary: '巢狀的 defs。' },
			model: {
				kind: 'composition',
				id: 'outer',
				defs: { inner: { kind: 'composition', id: 'inner', defs: { leaf: { kind: 'fsm', id: 'leaf', initial: 'a', states: { a: { on: { go: 'b' } }, b: {} } } }, members: { one: 'leaf' }, events: { go: [{ member: 'one', event: 'go' }] } } },
				members: { box: 'inner' },
				events: { go: [{ member: 'box', event: 'go' }] },
			},
			states: { 'box.one=a': { narrative: '開始' } },
		}
		const result = importLegacyLifecycle(nested, { newId: fixedIds() })
		expect(result.ok).toBe(true)
		if (!result.ok) return
		expect(Object.values(result.value.machines).map(machine => machine.key).sort()).toEqual(['inner', 'leaf', 'outer'])
		// 攤平之後編譯：leaf 搬到根的 defs，行為相同（可達狀態一樣）。
		const compiled = compileLifecycle(result.value, 'key').config as unknown as Mutable
		expect(Object.keys(compiled.defs).sort()).toEqual(['inner', 'leaf'])
		expect(defineLifecycle(compiled).valid).toBe(true)
		const renamed = structuredClone(nested) as Mutable
		renamed.model.defs.inner.id = 'other'
		const refused = importLegacyLifecycle(renamed as typeof nested, { newId: fixedIds() })
		expect(!refused.ok && refused.diagnostics.map(item => item.code)).toEqual(['lifecycle.import_unsupported'])
	})
})

describe('digest（F-04a (5)、D323、D339）', () => {
	const digestAfter = (base: () => LifecycleElements, change: (doc: Mutable) => void) => {
		const doc = base() as unknown as Mutable
		change(doc)
		expect(validateLifecycleElements(doc)).toEqual([])
		return lifecycleElementsDigest(doc)
	}

	it('狀態加上或改 title 時不變（D437）', () => {
		const before = lifecycleElementsDigest(orderPayment())
		expect(digestAfter(orderPayment, (doc) => { doc.machines[id(410)].states[id(411)].title = '草稿' })).toBe(before)
	})

	it('寫成 sha256:<hex>', () => {
		expect(lifecycleElementsDigest(orderPayment())).toMatch(/^sha256:[0-9a-f]{64}$/u)
	})

	it('只改 key 和說明時不變（title、敘述、主體、notes、derivedFrom）', () => {
		for (const base of [orderPayment, pipeline]) {
			const before = lifecycleElementsDigest(base())
			expect(digestAfter(base, (doc) => {
				doc.subject = { title: '別的主體', summary: '別的摘要' }
				doc.notes = '備註'
				doc.derivedFrom = [id(900)]
				for (const machine of Object.values(doc.machines) as Mutable[]) {
					machine.key = `${machine.key}Renamed`
					machine.title = '機器說明'
					for (const field of ['states', 'members', 'events', 'signals', 'observables', 'assertions']) {
						for (const element of Object.values(machine[field] ?? {}) as Mutable[]) {
							element.key = `${element.key}Renamed`
							if (element.narrative !== undefined) element.narrative = '別的敘述'
							if (element.title !== undefined) element.title = '別的說明'
						}
					}
				}
			})).toBe(before)
		}
	})

	it('改旗標會變：發動者、條件事件、中斷、過渡步驟、必要標示（D339）', () => {
		const before = lifecycleElementsDigest(orderPayment())
		const changes: ((doc: Mutable) => void)[] = [
			(doc) => { doc.machines[id(410)].events[id(421)].initiator = 'service' },
			(doc) => { delete doc.machines[id(410)].events[id(422)].condition },
			(doc) => { doc.machines[id(410)].events[id(423)].interrupt = true },
			(doc) => { doc.machines[id(410)].states[id(412)].transient = true },
			(doc) => { doc.machines[id(410)].assertions[id(431)].necessary = false },
		]
		const digests = changes.map(change => digestAfter(orderPayment, change))
		for (const digest of digests) expect(digest).not.toBe(before)
		expect(new Set(digests).size).toBe(digests.length)
	})

	it('行為相同的寫法 digest 相同，編譯出的 ID 名稱 Config 也相同（D339：digest 只隨行為改變）', () => {
		const configOf = (doc: Mutable) => JSON.stringify(compileLifecycle(doc, 'id').config)
		// [名稱, 例子, 參考的寫法（沒寫那個欄位）, 變體]
		const variants: [string, () => LifecycleElements, (doc: Mutable) => void, (doc: Mutable) => void][] = [
			['空的 signals', orderPayment, () => {}, (doc) => { doc.machines[id(410)].signals = {} }],
			['空的 observables', orderPayment, () => {}, (doc) => { doc.machines[id(410)].observables = {} }],
			['空的 assertions', pipeline, () => {}, (doc) => { doc.machines[id(611)].assertions = {} }],
			// 拿掉 routes 會改變行為（second 不再被 first 的 signal 推動），所以參考的寫法也拿掉 routes。
			['空的 routes', pipeline, (doc) => { delete doc.machines[id(610)].routes }, (doc) => { doc.machines[id(610)].routes = [] }],
			['route 的 optional: false', pipeline, () => {}, (doc) => { doc.machines[id(610)].routes[0].to[0].optional = false }],
			['finalMembers 換順序', pipeline, () => {}, (doc) => { doc.machines[id(610)].finalMembers = [id(613), id(612)] }],
		]
		for (const [name, base, reference, change] of variants) {
			const expected = base() as unknown as Mutable
			reference(expected)
			const doc = base() as unknown as Mutable
			reference(doc)
			change(doc)
			expect(validateLifecycleElements(doc), name).toEqual([])
			expect(lifecycleElementsDigest(doc), name).toBe(lifecycleElementsDigest(expected))
			expect(configOf(doc), name).toBe(configOf(expected))
		}
		// optional: true 是不同的行為。
		expect(digestAfter(pipeline, (doc) => { doc.machines[id(610)].routes[0].to[0].optional = true })).not.toBe(lifecycleElementsDigest(pipeline()))
	})

	it('不合併的寫法：on: {} 和沒寫 on（Config 不同），空的 finalMembers 和沒寫（bedrock 拒絕空的）', () => {
		const configOf = (doc: Mutable) => JSON.stringify(compileLifecycle(doc, 'id').config)
		// `on: {}` 照寫進 Config（D218 之前的變體有，fixture 要逐字相同），Config 不同，digest 也跟著不同，維持「digest 相同 ⇔ ID 名稱
		// 的 Config 相同」。
		const withEmptyOn = orderPayment() as unknown as Mutable
		withEmptyOn.machines[id(410)].states[id(413)].on = {}
		expect(configOf(withEmptyOn)).not.toBe(configOf(orderPayment() as unknown as Mutable))
		expect(lifecycleElementsDigest(withEmptyOn)).not.toBe(lifecycleElementsDigest(orderPayment()))
		const emptyFinal = pipeline() as unknown as Mutable
		emptyFinal.machines[id(610)].finalMembers = []
		const noFinal = pipeline() as unknown as Mutable
		delete noFinal.machines[id(610)].finalMembers
		expect(lifecycleElementsDigest(emptyFinal)).not.toBe(lifecycleElementsDigest(noFinal))
		expect(defineLifecycle(compileLifecycle(emptyFinal).config).diagnostics.some(item => item.severity === 'error')).toBe(true)
	})

	it('改 fold、結構、ID 會變', () => {
		const before = lifecycleElementsDigest(orderPayment())
		const withFold = digestAfter(orderPayment, (doc) => { doc.fold = { merge: { [id(411)]: id(412) } } })
		expect(withFold).not.toBe(before)
		expect(digestAfter(orderPayment, (doc) => { doc.fold = { merge: { [id(411)]: id(413) } } })).not.toBe(withFold)
		// 結構：轉換的目標。
		expect(digestAfter(orderPayment, (doc) => { doc.machines[id(410)].states[id(412)].on[id(423)] = id(411) })).not.toBe(before)
		// ID：同一個狀態換成新的 ID（引用一起改），key 和說明都一樣。
		expect(digestAfter(orderPayment, (doc) => {
			const fsm = doc.machines[id(410)]
			fsm.states[id(414)] = fsm.states[id(413)]
			delete fsm.states[id(413)]
			fsm.states[id(412)].on[id(422)] = id(414)
			fsm.assertions[id(431)].when.is = id(414)
			fsm.assertions[id(432)].assert.is = id(414)
		})).not.toBe(before)
	})

	it('ID 衍生的名稱和元素 ID 互換（D337）', () => {
		expect(lifecycleCompiledName(id(410))).toBe('x0193f1a0000070008000000000000410')
		expect(lifecycleElementIdOfName('x0193f1a0000070008000000000000410')).toBe(id(410))
		expect(lifecycleElementIdOfName('orderPayment')).toBeUndefined()
	})
})

describe('define() 診斷對回元素', () => {
	it('結構和行為的 error、warning 的位置是元素格式的 pointer，訊息裡的名稱換成 key', () => {
		// 兩段工作改成：signal 的 filter 指向沒有轉換的狀態組合（UNMATCHED_SIGNAL_FILTER）。
		const doc = pipeline() as unknown as Mutable
		doc.machines[id(611)].signals[id(617)].select = { source: id(615) }
		const compiled = compileLifecycle(doc, 'id')
		const definition = defineLifecycle(compiled.config)
		const unmatched = definition.diagnostics.find(item => item.code === 'UNMATCHED_SIGNAL_FILTER')!
		expect(compiled.locateConfigPath(unmatched.path)).toEqual({ pointer: `/machines/${id(611)}/signals/${id(617)}`, element: id(617), machine: id(611) })

		// 同一批事件送到同一個 member 兩次（INPUT_CONFLICT，行為的 error）：位置是公開事件。
		const conflict = pipeline() as unknown as Mutable
		conflict.machines[id(610)].events[id(618)].dispatch.push({ member: id(612), event: id(616) })
		const compiledConflict = compileLifecycle(conflict, 'id')
		const behavioral = defineLifecycle(compiledConflict.config).diagnostics.find(item => item.severity === 'error')!
		expect(behavioral.code).toBe('INPUT_CONFLICT')
		expect(compiledConflict.locateConfigPath(behavioral.path).pointer).toBe(`/machines/${id(610)}/events/${id(618)}`)

		// 到不了的狀態（UNREACHABLE_STATE）和不會發生的事件（NEVER_ENABLED_EVENT，訊息帶事件名稱：換成 key）。
		const never = orderPayment() as unknown as Mutable
		never.machines[id(410)].states[id(414)] = { key: 'cancelled', on: { [id(424)]: id(413) } }
		never.machines[id(410)].events[id(424)] = { key: 'cancel' }
		const compiledNever = compileLifecycle(never, 'id')
		const diagnostics = defineLifecycle(compiledNever.config).diagnostics
		const unreachable = diagnostics.find(item => item.code === 'UNREACHABLE_STATE')!
		expect(compiledNever.locateConfigPath(unreachable.path)).toEqual({ pointer: `/machines/${id(410)}/states/${id(414)}`, element: id(414), machine: id(410) })
		const warning = diagnostics.find(item => item.code === 'NEVER_ENABLED_EVENT')!
		expect(warning.message).toContain(lifecycleCompiledName(id(424)))
		expect(compiledNever.message(warning.message)).toBe('Event "cancel" is never enabled.')
	})

	it('NEVER_ENABLED_EVENT：合成的事件對到事件元素；FSM 的只對到機器（bedrock 的 path 只到 states，事件名稱只在訊息裡）', () => {
		// task 加上到不了的狀態 stuck 和只在那裡發生的 retry；合成的公開事件 retry 送到 first 的 retry，也不會發生。
		const doc = pipeline() as unknown as Mutable
		doc.machines[id(611)].states[id(650)] = { key: 'stuck', on: { [id(651)]: id(614) } }
		doc.machines[id(611)].events[id(651)] = { key: 'retry' }
		doc.machines[id(610)].events[id(652)] = { key: 'retry', dispatch: [{ member: id(612), event: id(651) }] }
		for (const naming of ['id', 'key'] as const) {
			const compiled = compileLifecycle(doc, naming)
			const never = defineLifecycle(compiled.config).diagnostics.filter(item => item.code === 'NEVER_ENABLED_EVENT')
			const located = never.map(item => compiled.locateDiagnostic(item)).sort((left, right) => left.pointer < right.pointer ? -1 : 1)
			expect(located).toEqual([
				{ pointer: `/machines/${id(610)}/events/${id(652)}`, element: id(652), machine: id(610) },
				{ pointer: `/machines/${id(611)}`, element: id(611), machine: id(611) },
			])
			// 其他碼照 Config 路徑對回。
			const unreachable = defineLifecycle(compiled.config).diagnostics.find(item => item.code === 'UNREACHABLE_STATE')!
			expect(compiled.locateDiagnostic(unreachable)).toEqual({ pointer: `/machines/${id(611)}/states/${id(650)}`, element: id(650), machine: id(611) })
		}
	})

	it('signal 的位置：FSM 的 filter 對到 select，合成的對到 forward', () => {
		const compiled = compileLifecycle(pipeline(), 'id')
		const name = compiled.nameOf
		expect(compiled.locateConfigPath(['defs', name(id(611)), 'emits', name(id(617)), 'target'])).toEqual({ pointer: `/machines/${id(611)}/signals/${id(617)}/select/target`, element: id(617), machine: id(611) })
		expect(compiled.locateConfigPath(['emits', name(id(619)), 'final'])).toEqual({ pointer: `/machines/${id(610)}/signals/${id(619)}/forward/final`, element: id(619), machine: id(610) })
		// 真的 define() 診斷：合成的 final signal 沒有 finalMembers（INVALID_FINAL_CONTRACT）對到 signal 元素。
		const doc = pipeline() as unknown as Mutable
		delete doc.machines[id(610)].finalMembers
		doc.machines[id(610)].assertions[id(620)].assert = { kind: 'deadEnd' }
		const invalid = compileLifecycle(doc, 'id')
		const error = defineLifecycle(invalid.config).diagnostics.find(item => item.code === 'INVALID_FINAL_CONTRACT')!
		expect(invalid.locateDiagnostic(error)).toEqual({ pointer: `/machines/${id(610)}/signals/${id(619)}`, element: id(619), machine: id(610) })
	})
})

describe('member 路徑超過上限', () => {
	/** 每層 `width` 個 member、`depth` 層合成，最底下是同一台 FSM：FSM 的 member 路徑有 width^depth 條。 */
	function wide(width: number, depth: number): LifecycleElements {
		let next = 100
		const fresh = () => id(next++)
		const fsm = fresh()
		const machines: Mutable = { [fsm]: { key: 'leaf', kind: 'fsm', initial: id(99), states: { [id(99)]: { key: 'only', narrative: '唯一的狀態' } }, events: {} } }
		let inner = fsm
		for (let level = 0; level < depth; level++) {
			const composition = fresh()
			machines[composition] = { key: `level${level}`, kind: 'composition', members: Object.fromEntries(Array.from({ length: width }, (_, index) => [fresh(), { key: `m${index}`, machine: inner }])), events: {} }
			inner = composition
		}
		return { subject: { title: '很寬的合成', summary: '測試 member 路徑的上限。' }, root: inner, machines } as unknown as LifecycleElements
	}

	it('沒超過時每條路徑都寫出敘述；超過 1000 條時整個 states 不寫，回報 statesTruncated（兩種名稱相同）', () => {
		for (const naming of ['id', 'key'] as const) {
			const within = compileLifecycle(wide(5, 4), naming)
			expect(within.statesTruncated).toBe(false)
			expect(Object.keys(within.data.states ?? {})).toHaveLength(625)
			const beyond = compileLifecycle(wide(6, 4), naming)
			expect(beyond.statesTruncated).toBe(true)
			expect(beyond.data.states).toBeUndefined()
		}
	})
})
