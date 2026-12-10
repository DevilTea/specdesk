import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { FileNativePersistence } from '../src/persistence'
import { resourceJsonBytes } from '../src/persistence/file-native'
import { buildDerivedIndex, clearDerivedIndexCache, type DerivedIndex } from '../src/platform/derived-index/index'
import { clearSnapshotDigestCache, engineSnapshot } from '../src/platform/derived-index/snapshot'
import { blocksMerge, validateDerivedIndex } from '../src/platform/derived-index/validate'
import { pinDigestOf } from '../src/platform/impact/semantic-diff'
import { applySemanticBatch, SemanticBatchError } from '../src/platform/semantic/batch'
import { readDerivedScenarios, replayLifecycleEvents } from '../src/platform/semantic/derived-scenarios'
import { GherkinExportError } from '../src/platform/semantic/gherkin'
import { lifecycleElementsDigest, type LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { lifecycleFromKeyView, lifecycleKeyView } from '../src/platform/semantic/lifecycle-key-view'
import { readSemanticNodeById, searchSemanticNodes } from '../src/platform/semantic/reads'
import { SemanticValidationError } from '../src/platform/semantic/schema'
import { PRODUCT_RESOURCE_COLLECTIONS } from '../src/product/workspace-collections'
import { PRODUCT_IMPACT_POLICY } from '../src/product/workspace-impact'
import { PRODUCT_WORKSPACE_INDEX } from '../src/product/workspace-index'
import { withoutLifecycleChecks } from './support/lifecycle-checks'
import { elementsOf, fixedIds, keyViewOf, lifecycleIds } from './support/lifecycle-elements'
import { makeStorageProject } from './support/storage-project'

// 驗收依據（F-04b，docs/plan/phase-1.md）和 RFC：
// - 11 §7.2「MCP 的 key 檢視」（D323、D342）：MCP 輸入接受 `key`、輸出帶 `{ id, key }`；整份取代時元素帶 `id` 就照 `id` 對應，否則照同一個
//   範圍裡同 `key` 的既有元素，找不到的 `key` 是新元素。不是既有元素的 `id` 拒絕、改名又同時新增舊 `key` 拒絕〔推得：D342、D134、D57〕。
// - D323、D337、D338：改 `key` 只寫一個檔案；引用存元素 ID，衍生路徑和 `@spec:path:` 不變（D348）；pin 綁行為投影，只改 `key` 不變（D339）。
// - 11 §8（D323）：D274 的同名 guard 拒絕拿掉；寫 `key` 而分不出是哪一份 Lifecycle 時，寫入時拒絕，請改寫 ID〔推得：D342〕。
// - D112、D162：沒有舊格式的相容；存放的檔案是舊格式時，內容檢查報不合法。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearSnapshotDigestCache()
})

async function setup() {
	const project = await makeStorageProject(cleanup)
	const engine = project.open(project.repo, { collections: PRODUCT_RESOURCE_COLLECTIONS })
	return { engine, root: join(project.repo, '.specdesk') }
}

function indexOf(engine: FileNativePersistence): Promise<DerivedIndex> {
	return engine.withReadLock(() => buildDerivedIndex(engineSnapshot(engine), PRODUCT_WORKSPACE_INDEX))
}

async function refusal<T extends Error>(run: () => unknown, type: new (...args: never[]) => T): Promise<T> {
	try {
		await run()
	}
	catch (error) {
		expect(error).toBeInstanceOf(type)
		return error as T
	}
	throw new Error('expected a refusal')
}

const codes = (error: { diagnostics: readonly { code: string; path: string }[] }) => error.diagnostics.map(item => [item.code, item.path])

/** 門：closed ⇄ opened，另有敲門；open 是條件事件。 */
const DOOR = {
	subject: { title: '門', summary: '開、關、敲門' },
	model: { kind: 'fsm', id: 'door', initial: 'closed', states: { closed: { on: { open: 'opened', knock: 'closed' } }, opened: { on: { close: 'closed' } } } },
	events: { open: { title: '開門', condition: true }, close: { title: '關門' }, knock: { title: '敲門' } },
	states: { closed: { narrative: '門是關的' }, opened: { narrative: '門是開的' } },
} as const

type View = { root: string; machines: Record<string, Record<string, unknown> & { id?: string; events: Record<string, Record<string, unknown>>; states: Record<string, Record<string, unknown>> }> }
const viewOf = (doc: LifecycleElements) => structuredClone(lifecycleKeyView(doc)) as unknown as View

describe('the key view and whole replacement (11 §7.2, D323, D342)', () => {
	const doc = elementsOf(DOOR as never)
	const ids = lifecycleIds(doc)
	const issued = () => {
		const next = fixedIds(9)
		const list: string[] = []
		return { list, newId: () => { const id = next(); list.push(id); return id } }
	}

	it('reads every element with its id and round-trips to the same stored content', () => {
		const view = viewOf(doc)
		expect(view.root).toBe('door')
		expect(view.machines.door!.id).toBe(doc.root)
		expect(view.machines.door!.events.open).toMatchObject({ id: ids.event('open'), title: '開門', condition: true })
		expect(view.machines.door!.states.closed).toMatchObject({ id: ids.state('closed').state, on: { open: 'opened', knock: 'closed' } })
		const { newId, list } = issued()
		expect(lifecycleFromKeyView(view, doc, newId).data).toEqual(doc)
		expect(list).toEqual([])
	})

	it('maps an element without id to the existing element with the same key in the same scope, and a new key to a new ID', () => {
		const view = viewOf(doc)
		for (const machine of Object.values(view.machines)) {
			delete machine.id
			for (const field of ['events', 'states'] as const) for (const element of Object.values(machine[field])) delete element.id
		}
		view.machines.door!.events.slam = { title: '甩門' }
		view.machines.door!.states.opened!.on = { close: 'closed', slam: 'closed' }
		const { newId, list } = issued()
		const { data } = lifecycleFromKeyView(view, doc, newId)
		const after = lifecycleIds(data)
		expect([after.machine('door'), after.event('open'), after.event('close'), after.state('opened').state]).toEqual([doc.root, ids.event('open'), ids.event('close'), ids.state('opened').state])
		expect(list).toEqual([after.event('slam')])
	})

	it('renames by id: changing only the key keeps the ID, every reference inside follows, and the behavior digest does not change (D323, D339)', () => {
		const view = viewOf(doc)
		const machine = view.machines.door!
		machine.events = Object.fromEntries(Object.entries(machine.events).map(([key, event]) => [key === 'open' ? 'unlock' : key, event]))
		machine.states.closed!.on = { unlock: 'opened', knock: 'closed' }
		const { data } = lifecycleFromKeyView(view, doc, issued().newId)
		expect(lifecycleIds(data).event('unlock')).toBe(ids.event('open'))
		expect(lifecycleElementsDigest(data)).toBe(lifecycleElementsDigest(doc))
	})

	it('takes an unknown lowercase UUIDv7 id as the element\'s ID (D352), and refuses an id another element uses, a malformed id, and a rename together with a new element under the old key (D342, D57)', () => {
		// 這份 Lifecycle 找不到的 ID：格式正確、沒有別的元素使用，就是這個元素的 ID；元素裡引用它的地方跟著。
		const unknown = viewOf(doc)
		const chosen = '019a0000-0000-7000-8000-0000000000ff'
		unknown.machines.door!.events.close!.id = chosen
		const { newId, list } = issued()
		const taken = lifecycleFromKeyView(unknown, doc, newId).data
		expect(lifecycleIds(taken).event('close')).toBe(chosen)
		expect((taken.machines[doc.root] as unknown as { states: Record<string, { on?: Record<string, string> }> }).states[ids.state('opened').state]!.on).toEqual({ [chosen]: ids.state('closed').state })
		expect(list).toEqual([])
		// 新的 Lifecycle 也一樣：寫了 id 的元素用它。
		expect(lifecycleIds(lifecycleFromKeyView(viewOf(doc), undefined, issued().newId).data).event('close')).toBe(ids.event('close'))
		// 別種元素正在使用的 ID（狀態 closed 的 ID 寫在事件上）：撞 ID，拒絕。
		const wrongKind = viewOf(doc)
		wrongKind.machines.door!.events.close!.id = ids.state('closed').state
		expect(codes(refusalSync(() => lifecycleFromKeyView(wrongKind, doc, issued().newId)))).toEqual([['lifecycle.duplicate_id', '/machines/door/events/close/id']])
		// 格式不對（不是小寫 UUIDv7）。
		for (const id of [chosen.toUpperCase(), '3b241101-e2bb-4255-8caf-4136c566a962', 'close', 7]) {
			const malformed = viewOf(doc)
			malformed.machines.door!.events.close!.id = id as string
			expect(codes(refusalSync(() => lifecycleFromKeyView(malformed, doc, issued().newId))), String(id)).toEqual([['lifecycle.invalid_id', '/machines/door/events/close/id']])
		}
		// open 用 id 改名成 unlock，又新增一個沒有 id 的 open：兩個元素會是同一個 ID。
		const reused = viewOf(doc)
		const open = reused.machines.door!.events.open!
		reused.machines.door!.events = { ...reused.machines.door!.events, unlock: open, open: { title: '另一個開門' } }
		reused.machines.door!.states.opened!.on = { close: 'closed', open: 'opened' }
		reused.machines.door!.states.closed!.on = { unlock: 'opened', knock: 'closed' }
		expect(codes(refusalSync(() => lifecycleFromKeyView(reused, doc, issued().newId)))).toEqual([['lifecycle.duplicate_id', '/machines/door/events/open']])
		// key 就是屬性名稱，元素裡不寫 key。
		const keyed = viewOf(doc)
		keyed.machines.door!.events.close!.key = 'close'
		expect(codes(refusalSync(() => lifecycleFromKeyView(keyed, doc, issued().newId)))).toEqual([['semantic.unknown_field', '/machines/door/events/close/key']])
	})

	it('scopes the key match: an event key of another machine does not take that machine\'s ID', () => {
		const cross = elementsOf({
			subject: { title: '兩扇門', summary: 's' },
			model: { kind: 'composition', id: 'pair', members: { left: 'leaf', right: 'other' }, events: { push: [{ member: 'left', event: 'push' }, { member: 'right', event: 'push' }] }, defs: {
				leaf: { kind: 'fsm', id: 'leaf', initial: 'off', states: { off: { on: { push: 'on' } }, on: {} } },
				other: { kind: 'fsm', id: 'other', initial: 'off', states: { off: { on: { push: 'on' } }, on: {} } },
			} },
		} as never)
		const view = structuredClone(lifecycleKeyView(cross)) as unknown as View
		for (const machine of Object.values(view.machines)) for (const event of Object.values(machine.events)) delete event.id
		const { data } = lifecycleFromKeyView(view, cross, issued().newId)
		const pushes = Object.values(data.machines).flatMap(machine => Object.entries(machine.events).filter(([, event]) => event.key === 'push').map(([id]) => id))
		const before = Object.values(cross.machines).flatMap(machine => Object.entries(machine.events).filter(([, event]) => event.key === 'push').map(([id]) => id))
		expect(new Set(pushes).size).toBe(3)
		expect(pushes.sort()).toEqual(before.sort())
		expect(data).toEqual(cross)
	})

	// review（F-04b）：同一個 `id` 明確寫在兩個元素上時，以前後蓋前、元素靜默消失。第二個元素拒絕（元素 ID 不重複，11 §7.2；D342）。
	it('refuses the same explicit id on two elements, pointing at the one that is not the existing element (the later one when both are new), instead of silently dropping one (11 §7.2, D342)', () => {
		const pair = elementsOf({
			subject: { title: '兩扇門', summary: 's' },
			model: { kind: 'composition', id: 'pair', members: { left: 'leaf', right: 'other' }, events: { push: [{ member: 'left', event: 'push' }, { member: 'right', event: 'push' }] }, defs: {
				leaf: { kind: 'fsm', id: 'leaf', initial: 'off', states: { off: { on: { push: 'on' } }, on: {} } },
				other: { kind: 'fsm', id: 'other', initial: 'off', states: { off: { on: { push: 'on' } }, on: {} } },
			} },
		} as never)
		/** 照轉換走訪的順序（機器，再依欄位走元素），兩個位置裡後面的那個。 */
		const order = (view: View): string[] => Object.entries(view.machines).flatMap(([machineKey, machine]) => [`/machines/${machineKey}`, ...['states', 'members', 'events'].flatMap(field => Object.keys((machine as Record<string, Record<string, unknown> | undefined>)[field] ?? {}).map(key => `/machines/${machineKey}/${field}/${key}`))])
		const second = (view: View, a: string, b: string) => order(view).indexOf(a) < order(view).indexOf(b) ? b : a
		const duplicates = (view: View, base: LifecycleElements) => codes(refusalSync(() => lifecycleFromKeyView(view, base, issued().newId))).filter(([code]) => code === 'lifecycle.duplicate_id')
		const cases: [string, LifecycleElements, (view: View) => [string, string]][] = [
			['two events of one FSM', doc, (view) => {
				view.machines.door!.events.knock!.id = view.machines.door!.events.close!.id
				return ['/machines/door/events/knock', '/machines/door/events/close']
			}],
			['two states of one FSM', doc, (view) => {
				view.machines.door!.states.opened!.id = view.machines.door!.states.closed!.id
				return ['/machines/door/states/opened', '/machines/door/states/closed']
			}],
			['states of two machines', pair, (view) => {
				view.machines.other!.states.on!.id = view.machines.leaf!.states.off!.id
				return ['/machines/other/states/on', '/machines/leaf/states/off']
			}],
			['two members of one composition', pair, (view) => {
				const members = (view.machines.pair as unknown as { members: Record<string, { id: string }> }).members
				members.right!.id = members.left!.id
				return ['/machines/pair/members/right', '/machines/pair/members/left']
			}],
			['two machines', pair, (view) => {
				view.machines.other!.id = view.machines.leaf!.id
				return ['/machines/other', '/machines/leaf']
			}],
		]
		// 每個案例都是把一個既有元素的 id 抄到另一個元素上：拒絕的是抄來的那個（a），不是原本的那個（b），不論誰先出現。
		for (const [name, base, mutate] of cases) {
			const view = structuredClone(lifecycleKeyView(base)) as unknown as View
			const [a] = mutate(view)
			expect(duplicates(view, base), name).toEqual([['lifecycle.duplicate_id', a]])
		}
		// 抄來的元素排在原本的前面：照樣指向抄來的 knock，不是 close。
		const reordered = viewOf(doc)
		const events = reordered.machines.door!.events
		reordered.machines.door!.events = { open: events.open!, knock: { ...events.knock!, id: events.close!.id }, close: events.close! }
		expect(order(reordered).indexOf('/machines/door/events/knock')).toBeLessThan(order(reordered).indexOf('/machines/door/events/close'))
		expect(duplicates(reordered, doc)).toEqual([['lifecycle.duplicate_id', '/machines/door/events/knock']])
		// 兩個都是新的元素（同一個新 ID）：照出現的順序，第二個拒絕。
		const fresh = viewOf(doc)
		const shared = '019a0000-0000-7000-8000-0000000000fe'
		fresh.machines.door!.events = { ...fresh.machines.door!.events, slam: { title: '甩門', id: shared }, bang: { title: '撞門', id: shared } }
		fresh.machines.door!.states.opened!.on = { close: 'closed', slam: 'closed', bang: 'closed' }
		expect(duplicates(fresh, doc)).toEqual([['lifecycle.duplicate_id', second(fresh, '/machines/door/events/slam', '/machines/door/events/bang')]])
		expect(second(fresh, '/machines/door/events/slam', '/machines/door/events/bang')).toBe('/machines/door/events/bang')
	})
})

function refusalSync(run: () => unknown): SemanticValidationError {
	try {
		run()
	}
	catch (error) {
		expect(error).toBeInstanceOf(SemanticValidationError)
		return error as SemanticValidationError
	}
	throw new Error('expected a refusal')
}

describe('renaming a key through the batch (D323, D337, D338, D348)', () => {
	it('writes only the Lifecycle file, leaves the referring Rule and Scenario files untouched, and keeps derived paths, tags and the pin', async () => {
		const { engine, root } = await setup()
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(DOOR as never) },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門', summary: 's' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '有卡才開', anchors: [{ lifecycleId: 'tmp:door', event: 'open', kind: 'condition' }, { lifecycleId: 'tmp:door', state: 'opened', kind: 'invariant' }] } },
			{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '開了再關', when: [{ text: [{ text: '開門' }] }], then: [{ text: [{ text: '門是開的' }] }], demonstrates: ['tmp:r'], eventPath: { lifecycleId: 'tmp:door', events: ['open', 'close'] } } },
		] })
		const [doorId, ruleId, scenarioId] = [written.aliases['tmp:door']!, written.aliases['tmp:r']!, written.aliases['tmp:s']!]
		const stored = (await engine.collection('lifecycle').read(doorId))!
		const ids = lifecycleIds(stored.data as unknown as LifecycleElements)
		// 引用存元素 ID；讀取時帶 `{ id, key }`。
		const ruleBytes = await readFile(join(root, `semantic/rules/${ruleId}.json`), 'utf8')
		const scenarioBytes = await readFile(join(root, `semantic/scenarios/${scenarioId}.json`), 'utf8')
		expect(JSON.parse(ruleBytes).anchors).toEqual([{ lifecycleId: doorId, event: ids.event('open'), kind: 'condition' }, { lifecycleId: doorId, state: ids.state('opened').state, kind: 'invariant' }])
		expect(JSON.parse(scenarioBytes).eventPath).toEqual({ lifecycleId: doorId, events: [ids.event('open'), ids.event('close')] })
		const derivedBefore = await readDerivedScenarios(engine, { lifecycleId: doorId, includeFile: false })
		const pinBefore = pinDigestOf(await indexOf(engine), PRODUCT_IMPACT_POLICY, doorId)

		// 讀回 key 檢視，把 open 改名成 unlock、opened 改名成 ajar（帶 id），整份寫回。
		const view = (await readSemanticNodeById(engine, doorId)).view!.node.data as unknown as View
		const machine = view.machines.door!
		const rename = <T>(map: Record<string, T>, from: string, to: string) => Object.fromEntries(Object.entries(map).map(([key, value]) => [key === from ? to : key, value]))
		machine.events = rename(machine.events, 'open', 'unlock')
		machine.states = rename(machine.states, 'opened', 'ajar')
		machine.states.closed!.on = { unlock: 'ajar', knock: 'closed' }
		const renamed = await applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: view as never }], expectedRevisions: { [doorId]: stored.revision } })
		expect(renamed.resources.map(item => [item.kind, item.id])).toEqual([['lifecycle', doorId]])
		expect(await readFile(join(root, `semantic/rules/${ruleId}.json`), 'utf8')).toBe(ruleBytes)
		expect(await readFile(join(root, `semantic/scenarios/${scenarioId}.json`), 'utf8')).toBe(scenarioBytes)

		const derivedAfter = await readDerivedScenarios(engine, { lifecycleId: doorId, includeFile: false })
		expect(derivedAfter.scenarios.map(item => [item.id, item.tags, item.events.map(event => event.id)])).toEqual(derivedBefore.scenarios.map(item => [item.id, item.tags, item.events.map(event => event.id)]))
		expect(derivedAfter.scenarios.flatMap(item => item.events.map(event => event.key))).toContain('unlock')
		expect(pinDigestOf(await indexOf(engine), PRODUCT_IMPACT_POLICY, doorId)).toBe(pinBefore)
		// 引用方讀到新的 key。
		const rule = (await readSemanticNodeById(engine, ruleId)).view!.node.data
		expect(rule.anchors).toMatchObject([{ event: { id: ids.event('open'), key: 'unlock' }, display: 'unlock' }, { state: { id: ids.state('opened').state, key: 'ajar' }, display: 'ajar' }])
		expect(withoutLifecycleChecks(await validateDerivedIndex(await indexOf(engine)))).toEqual([])
	})
})

describe('key references across Lifecycles in a batch (11 §8, D274 removed by D323)', () => {
	const gate = (title: string) => keyViewOf({ subject: { title, summary: 's' }, model: { kind: 'fsm', id: 'gate', initial: 'shut', states: { shut: { on: { granted: 'open', denied: 'shut' } }, open: {} } }, events: { granted: { condition: true }, denied: { condition: true } } } as never)
	// W-03e 的 key 檢視：欄讀同一條 Rule 的 Predicate（每條 Rule 的名稱不同，名稱空間）。
	let rules = 0
	const ruleData = (event: string, extra: Record<string, unknown> = {}) => {
		rules += 1
		return {
			expression: { predicates: { [`cardValid${rules}`]: { predicate: { op: 'eq', args: [{ literal: { type: 'integer', value: '1' } }, { literal: { type: 'integer', value: '1' } }] } } } },
			decisionTable: { key: `gate${rules}`, inputs: [`cardValid${rules}`], outputs: [{ key: 'result', type: { type: 'enum', values: ['granted', 'denied'] } }], hitPolicy: 'first', rules: [{ key: 'ok', when: { [`cardValid${rules}`]: true }, then: { result: 'granted' } }, { key: 'no', then: { result: 'denied' } }], guards: [{ event, output: 'result', values: ['granted'] }], ...extra },
		}
	}

	it('accepts the same guard event name on two Lifecycles written as IDs, and refuses the key only when it cannot tell which Lifecycle is meant', async () => {
		const { engine } = await setup()
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:a', data: gate('前門') },
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:b', data: gate('後門') },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門禁', summary: 's' } },
		] })
		const [a, b, f] = [written.aliases['tmp:a']!, written.aliases['tmp:b']!, written.aliases['tmp:f']!]
		const grantedOf = async (id: string) => lifecycleIds((await engine.collection('lifecycle').read(id))!.data as unknown as LifecycleElements).event('granted')
		const anchors = [{ lifecycleId: a, event: 'granted', kind: 'condition' }, { lifecycleId: b, event: 'granted', kind: 'condition' }]
		// 只錨定一份 Lifecycle：key 分得出來。
		const one = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: f, statement: '前門', anchors: [anchors[0]], ...ruleData('granted') } }] })
		expect((await engine.collection('rule').read(one.aliases['tmp:r']!))!.data.decisionTable).toMatchObject({ guards: [{ event: await grantedOf(a) }] })
		// 讀取的 key 檢視：guard 的事件寫 `key`（只錨定一份，寫回解析回同一個 ID，W-03e）。
		expect((await readSemanticNodeById(engine, one.aliases['tmp:r']!)).view!.node.data.decisionTable).toMatchObject({ guards: [{ event: 'granted' }] })
		// 兩份都有 granted：寫 key 分不出來，拒絕；寫 ID 就收（D274 的拒絕拿掉）。
		const ambiguous = await refusal(() => applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'rule', data: { parent: f, statement: '兩扇門', anchors, ...ruleData('granted') } }] }), SemanticBatchError)
		expect(codes(ambiguous)).toEqual([['semantic.decision_table_ref_ambiguous', '/operations/0/data/decisionTable/guards/0/event']])
		const both = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'rule', alias: 'tmp:both', data: { parent: f, statement: '兩扇門', anchors, ...ruleData(await grantedOf(b), { guards: [{ event: await grantedOf(a), output: 'result', values: ['granted'] }, { event: await grantedOf(b), output: 'result', values: ['denied'] }] }) } }] })
		expect(both.aliases['tmp:both']).toBeDefined()
	})

	it('refuses a key that resolves in no Lifecycle of the batch, pointing at the reference (F-04b)', async () => {
		const { engine } = await setup()
		const error = await refusal(() => applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:a', data: gate('前門') },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門禁', summary: 's' } },
			{ op: 'create', kind: 'rule', data: { parent: 'tmp:f', statement: '前門', anchors: [{ lifecycleId: 'tmp:a', event: 'slam', kind: 'condition' }] } },
		] }), SemanticBatchError)
		expect(codes(error)).toEqual([['semantic.lifecycle_ref_unresolved', '/operations/2/data/anchors/0/event']])
	})
})

describe('content in another format (D112, D162)', () => {
	it('reports a Lifecycle file still in the Config-plus-envelope format as invalid content, with no compatibility path', async () => {
		const { engine, root } = await setup()
		const id = '019a0000-0000-7000-8000-00000000c0de'
		await mkdir(join(root, 'semantic/lifecycles'), { recursive: true })
		await writeFile(join(root, `semantic/lifecycles/${id}.json`), resourceJsonBytes({ id, ...DOOR }))
		const found = (await validateDerivedIndex(await indexOf(engine))).filter(item => item.file === `semantic/lifecycles/${id}.json`)
		// 舊格式的欄位是不認得的欄位，元素格式的欄位缺少：error，擋 merge（D110 之外的內容錯誤，21 §4）。
		expect(found.map(item => [item.level, item.code, item.path])).toEqual(expect.arrayContaining([
			['error', 'semantic.unknown_field', '/model'],
			['error', 'semantic.unknown_field', '/events'],
			['error', 'semantic.unknown_field', '/states'],
			['error', 'semantic.required', '/machines'],
		]))
		expect(blocksMerge(found).length).toBeGreaterThan(0)
	})
})

/** 兩台不同的 FSM 有同名的狀態：member 路徑解析錯了，狀態也會換到另一台機器的 ID。 */
const PAIR = {
	subject: { title: '兩扇門', summary: 's' },
	model: { kind: 'composition', id: 'pair', members: { left: 'leaf', right: 'other' }, events: { push: [{ member: 'left', event: 'push' }, { member: 'right', event: 'push' }] }, defs: {
		leaf: { kind: 'fsm', id: 'leaf', initial: 'off', states: { off: { on: { push: 'on' } }, on: {} } },
		other: { kind: 'fsm', id: 'other', initial: 'off', states: { off: { on: { push: 'on' } }, on: {} } },
	} },
} as const

const stripIds = (value: unknown): unknown => Array.isArray(value)
	? value.map(stripIds)
	: value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([field]) => field !== 'id').map(([field, item]) => [field, stripIds(item)])) : value

describe('resolving key references found in review (F-04b)', () => {
	async function withPair() {
		const { engine } = await setup()
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:pair', data: keyViewOf(PAIR as never) },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門', summary: 's' } },
		] })
		const pairId = written.aliases['tmp:pair']!
		const stored = (await engine.collection('lifecycle').read(pairId))!.data as unknown as LifecycleElements
		return { engine, pairId, featureId: written.aliases['tmp:f']!, ids: lifecycleIds(stored) }
	}

	it('resolves each member key of a path to that member, not to the first one', async () => {
		const { engine, pairId, featureId, ids } = await withPair()
		const right = ids.state('on', ['right'])
		expect(right.state).not.toBe(ids.state('on', ['left']).state)
		const written = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: featureId, statement: '右邊開著', anchors: [{ lifecycleId: pairId, member: ['right'], state: 'on', kind: 'invariant' }] } }] })
		expect((await engine.collection('rule').read(written.aliases['tmp:r']!))!.data.anchors).toEqual([{ lifecycleId: pairId, state: right.state, member: right.member, kind: 'invariant' }])
	})

	it('names the member key it could not resolve when the Lifecycle cannot be read, and reports a UUID that is not a lowercase UUIDv7 as an invalid ID', async () => {
		const { engine, featureId, ids } = await withPair()
		const missing = '019a0000-0000-7000-8000-00000000dead'
		const unresolved = await refusal(() => applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'rule', data: { parent: featureId, statement: 'r', anchors: [{ lifecycleId: missing, member: ['right'], state: ids.state('on', ['right']).state, kind: 'invariant' }] } }] }), SemanticBatchError)
		expect(unresolved.diagnostics).toEqual([expect.objectContaining({ code: 'semantic.lifecycle_ref_unresolved', path: '/operations/0/data/anchors/0/member', message: expect.stringMatching(/^"right" does not resolve/u) })])
		// 大寫的 UUIDv7、UUIDv4：不是 key，也不是元素 ID。
		for (const event of [ids.event('push').toUpperCase(), '3b241101-e2bb-4255-8caf-4136c566a962']) {
			const error = await refusal(() => applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'rule', data: { parent: featureId, statement: 'r', anchors: [{ lifecycleId: missing, event, kind: 'data' }] } }] }), SemanticBatchError)
			expect(codes(error), event).toEqual([['semantic.invalid_id', '/operations/0/data/anchors/0/event']])
		}
	})

	it('maps the second whole replacement of one Lifecycle in a batch against the first one, not the stored version (D342)', async () => {
		const { engine } = await setup()
		const written = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(DOOR as never) }] })
		const doorId = written.aliases['tmp:door']!
		const stored = (await engine.collection('lifecycle').read(doorId))!
		const open = lifecycleIds(stored.data as unknown as LifecycleElements).event('open')
		const view = (await readSemanticNodeById(engine, doorId)).view!.node.data as unknown as View
		const machine = view.machines.door!
		machine.events = Object.fromEntries(Object.entries(machine.events).map(([key, event]) => [key === 'open' ? 'unlock' : key, event]))
		machine.states.closed!.on = { unlock: 'opened', knock: 'closed' }
		// 第二次寫的是不帶 id 的 key 檢視：unlock 要對到第一次改名之後的同一個事件。
		const second = { ...stripIds(view) as object, subject: { title: '大門', summary: '開、關、敲門' } }
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: view as never }, { op: 'update', id: doorId, data: second as never }], expectedRevisions: { [doorId]: stored.revision } })
		const after = (await engine.collection('lifecycle').read(doorId))!.data as unknown as LifecycleElements
		expect(after.subject.title).toBe('大門')
		expect(lifecycleIds(after).event('unlock')).toBe(open)
	})
})

describe('replay output order (D337, D351)', () => {
	/** 兩個 member 共用一台切換；resetA 只在 a 開著時能發生。 */
	const DUO = {
		subject: { title: '兩個開關', summary: 's' },
		model: { kind: 'composition', id: 'duo', members: { a: 'sw', b: 'sw' }, events: { flipA: [{ member: 'a', event: 'flip' }], flipB: [{ member: 'b', event: 'flip' }], resetA: [{ member: 'a', event: 'reset' }] }, defs: {
			sw: { kind: 'fsm', id: 'sw', initial: 'off', states: { off: { on: { flip: 'on' } }, on: { on: { flip: 'off', reset: 'off' } } } },
		} },
	} as const

	it('orders reached states, blocked states and enabled events by element ID, so renaming keys does not reorder them', async () => {
		const { engine } = await setup()
		const duoId = (await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:duo', data: keyViewOf(DUO as never) }] })).aliases['tmp:duo']!
		const replay = (events: string[]) => replayLifecycleEvents(engine, { lifecycleId: duoId, events })
		const stored = (await engine.collection('lifecycle').read(duoId))!
		const ids = lifecycleIds(stored.data as unknown as LifecycleElements)
		const before = { walked: await replay(['flipA']), blocked: await replay(['resetA']) }
		expect(before.walked.reached).toHaveLength(2)
		expect(before.blocked.blocked!.enabled).toHaveLength(2)
		// 改名讓 key 的順序和 ID 的順序相反：ID 排在前面的叫 zz…，後面的叫 aa…。
		const members = [{ key: 'a', id: ids.member(['a'])[0]! }, { key: 'b', id: ids.member(['b'])[0]! }].sort((left, right) => left.id < right.id ? -1 : 1)
		const memberName = new Map([[members[0]!.key, 'zzMember'], [members[1]!.key, 'aaMember']])
		const enabled = before.blocked.blocked!.enabled
		const eventName = new Map([[enabled[0]!.key!, 'zzEvent'], [enabled[1]!.key!, 'aaEvent']])
		const view = (await readSemanticNodeById(engine, duoId)).view!.node.data as unknown as { machines: { duo: { members: Record<string, unknown>; events: Record<string, { dispatch: { member: string; event: string }[] }> } } }
		const duo = view.machines.duo
		duo.members = Object.fromEntries(Object.entries(duo.members).map(([key, member]) => [memberName.get(key) ?? key, member]))
		duo.events = Object.fromEntries(Object.entries(duo.events).map(([key, event]) => [eventName.get(key) ?? key, { ...event, dispatch: event.dispatch.map(item => ({ ...item, member: memberName.get(item.member) ?? item.member })) }]))
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: duoId, data: view as never }], expectedRevisions: { [duoId]: stored.revision } })
		const renamed = (text: string) => text.replace(/^[a-z]+(?==)/u, member => memberName.get(member) ?? member)
		const after = { walked: await replay([eventName.get('flipA') ?? 'flipA']), blocked: await replay([eventName.get('resetA') ?? 'resetA']) }
		expect(after.walked.reached).toEqual(before.walked.reached!.map(renamed))
		expect(after.blocked.blocked!.at).toEqual(before.blocked.blocked!.at.map(renamed))
		expect(after.blocked.blocked!.enabled.map(event => event.id)).toEqual(enabled.map(event => event.id))
	})
})

describe('adding an element back with its old id (D352)', () => {
	it('restores the references when an element removed in a change set comes back with its original id', async () => {
		const { engine } = await setup()
		const written = await applySemanticBatch(engine, { operations: [
			{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(DOOR as never) },
			{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: '門', summary: 's' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:r', data: { parent: 'tmp:f', statement: '敲門不開', anchors: [{ lifecycleId: 'tmp:door', event: 'knock', kind: 'invariant' }] } },
		] })
		const doorId = written.aliases['tmp:door']!
		const revision = async () => (await engine.collection('lifecycle').read(doorId))!.revision
		const original = (await readSemanticNodeById(engine, doorId)).view!.node.data as unknown as View
		const knock = original.machines.door!.events.knock!
		// 拿掉 knock：寫入成功，錨定它的 Rule 變成目標不存在（D110）。
		const without = structuredClone(original)
		delete without.machines.door!.events.knock
		without.machines.door!.states.closed!.on = { open: 'opened' }
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: without as never }], expectedRevisions: { [doorId]: await revision() } })
		const pick = async () => (await validateDerivedIndex(await indexOf(engine))).filter(item => item.code.startsWith('anchor.')).map(item => [item.code, item.path])
		expect(await pick()).toEqual([['anchor.event_missing', '/anchors/0/event']])
		// 帶原本的 id 加回來：同一個 ID，引用恢復。
		await applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: original as never }], expectedRevisions: { [doorId]: await revision() } })
		const after = (await engine.collection('lifecycle').read(doorId))!.data as unknown as LifecycleElements
		expect(lifecycleIds(after).event('knock')).toBe(knock.id)
		expect(await pick()).toEqual([])
	})
})

describe('diagnostic paths in responses name keys (D353)', () => {
	/** 公開事件 knock 沒有發動者、狀態 opened 沒有敘述：兩筆建議性診斷。 */
	const WORDING = { ...DOOR, events: { open: { title: '開門', initiator: 'user', condition: true }, close: { title: '關門', initiator: 'user' }, knock: { title: '敲門' } }, states: { closed: { narrative: '門是關的' } } }
	const wording = (list: readonly { code: string; path: string }[]) => list.filter(item => item.code === 'lifecycle.event_wording_missing' || item.code === 'lifecycle.state_wording_missing').map(item => [item.code, item.path]).sort()

	it('writes key-view paths in write responses, reads and search, follows a renamed key, and keeps element-ID paths in validate', async () => {
		const { engine } = await setup()
		const written = await applySemanticBatch(engine, { operations: [{ op: 'create', kind: 'lifecycle', alias: 'tmp:door', data: keyViewOf(WORDING as never) }] })
		const doorId = written.aliases['tmp:door']!
		const stored = (await engine.collection('lifecycle').read(doorId))!
		const doc = stored.data as unknown as LifecycleElements
		const ids = lifecycleIds(doc)
		// 寫入回應的建議性診斷：key 檢視的名稱位置。
		expect(wording(written.diagnostics)).toEqual([['lifecycle.event_wording_missing', '/machines/door/events/knock'], ['lifecycle.state_wording_missing', '/machines/door/states/opened']])
		// 同一份內容寫得不合法時的拒絕也是名稱位置。
		const broken = keyViewOf(WORDING as never) as unknown as View
		broken.machines.door!.states.opened!.on = { close: 'closed', slam: 'closed' }
		const refused = await refusal(() => applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: broken as never }], expectedRevisions: { [doorId]: stored.revision } }), SemanticBatchError)
		expect(codes(refused).map(([, path]) => path)).toEqual(['/operations/0/data/machines/door/states/opened/on/slam'])
		// 用 ID 讀：檢查結果是名稱位置。
		const read = (await readSemanticNodeById(engine, doorId)).view!
		expect(wording(read.lifecycle!.findings)).toEqual(wording(written.diagnostics))
		// 搜尋的 fields：名稱位置。
		const found = await searchSemanticNodes(engine, { query: '敲門', kinds: ['lifecycle'] })
		expect(found.matches.find(match => match.id === doorId)!.fields).toEqual(['/subject/summary', '/machines/door/events/knock/title'])
		// validate 看檔案：維持元素 ID 的位置。
		const validated = (await validateDerivedIndex(await indexOf(engine))).filter(item => item.file === `semantic/lifecycles/${doorId}.json`)
		expect(wording(validated)).toEqual([['lifecycle.event_wording_missing', `/machines/${doc.root}/events/${ids.event('knock')}`], ['lifecycle.state_wording_missing', `/machines/${doc.root}/states/${ids.state('opened').state}`]].sort())

		// 改 key：位置跟著新名稱。
		const view = read.node.data as unknown as View
		view.machines.door!.events = Object.fromEntries(Object.entries(view.machines.door!.events).map(([key, event]) => [key === 'knock' ? 'rap' : key, event]))
		view.machines.door!.states.closed!.on = { open: 'opened', rap: 'closed' }
		const renamed = await applySemanticBatch(engine, { operations: [{ op: 'update', id: doorId, data: view as never }], expectedRevisions: { [doorId]: stored.revision } })
		expect(wording(renamed.diagnostics)).toEqual([['lifecycle.event_wording_missing', '/machines/door/events/rap'], ['lifecycle.state_wording_missing', '/machines/door/states/opened']])
		expect(wording((await readSemanticNodeById(engine, doorId)).view!.lifecycle!.findings)).toEqual(wording(renamed.diagnostics))
	})
})

describe('fallback diagnostic paths of a stored Lifecycle the model check rejects (D353)', () => {
	it('names keys in the derived-Scenarios refusal and in a relate refusal, for a file changed outside specdesk', async () => {
		const { engine, root } = await setup()
		const doc = elementsOf(PAIR as never)
		// 空的 finalMembers 格式上合法、bedrock 拒絕：只會出現在繞過服務的檔案。
		const bad = structuredClone(doc) as unknown as { machines: Record<string, Record<string, unknown>> }
		bad.machines[doc.root]!.finalMembers = []
		const id = '019a0000-0000-7000-8000-00000000c0de'
		await mkdir(join(root, 'semantic/lifecycles'), { recursive: true })
		await writeFile(join(root, `semantic/lifecycles/${id}.json`), resourceJsonBytes({ id, ...bad }))
		const derived = await refusal(() => readDerivedScenarios(engine, { lifecycleId: id }), GherkinExportError)
		expect(derived.code).toBe('gherkin.invalid_source')
		expect(derived.diagnostics.map(item => [item.code, item.path])).toEqual([['lifecycle.model_invalid', '/machines/pair']])
		// relate 不是整份取代：位置指向那個操作，訊息裡的資源位置寫成名稱位置。
		const topic = await engine.collection('topic').create({ title: '想法', status: 'active' })
		const stored = (await engine.collection('lifecycle').read(id))!
		const related = await refusal(() => applySemanticBatch(engine, { operations: [{ op: 'relate', id, relation: 'derivedFrom', add: [topic.id] }], expectedRevisions: { [id]: stored.revision } }), SemanticBatchError)
		expect(related.diagnostics).toEqual([expect.objectContaining({ code: 'lifecycle.model_invalid', path: '/operations/0', message: expect.stringContaining(`(lifecycle ${id} at /machines/pair/finalMembers)`) })])
		expect(related.message).toContain('/machines/pair/finalMembers')
		expect(related.message).not.toContain(doc.root)
	})
})
