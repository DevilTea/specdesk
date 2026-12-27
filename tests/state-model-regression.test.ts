import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearClaimWorlds } from '../src/platform/semantic/claim-job'
import { clearNameCache } from '../src/platform/semantic/names'
import { cmp, effect, failure, FEATURE, field, findings, int, lamp, noun, operation, outcome, predicated, rule, stateWorkspace, TEXT } from './support/state-model'

// 狀態模型（17 章）不能讓既有的規格多出錯誤或提醒〔共識：D560 (5)、D556 (7)〕；計畫 docs/plan/state-model.md §3.1 列的那幾份。這裡只用狀態模型之前就有的欄位，
// 期望的診斷是在加上狀態模型之前的版本（1d7879024）上跑出來的。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearClaimWorlds()
})
/** 整個 Workspace 的診斷，只有等級和代碼；狀態、事件沒有說明文字的提醒和這裡無關，不列。 */
const all = async (...operations: readonly SemanticOperation[]) => (await findings(await stateWorkspace(cleanup, operations), { whole: true })).filter(item => !/wording_missing$/u.test(item.code)).map(item => `${item.level} ${item.code} ${item.path.replace(/[0-9a-f-]{36}/gu, 'ID')}`).sort()

const ROWS = (max: string | undefined, maxItems: number, type: object = {}) => noun('rows', { type: 'list', identity: 'id', maxItems, fields: [field('id', { type: 'integer', min: '1', ...(max === undefined ? {} : { max }), ...type }), field('size', { type: 'integer', min: '0', max: '9' })] })
const NEW = (type: object) => noun('newId', { type: 'integer', min: '1', ...type })
const added = (...keys: readonly string[]) => ({ edit: { add: keys.map(key => ({ record: { id: { noun: key }, size: int(0) } })) } })
const save = (choices: readonly object[], extra: object = {}) => operation('go', [failure('full'), outcome('done', { changes: ['rows'], choices, ...extra })])
const room = (count: number) => predicated('condition', 'tmp:room', 'go', 'full', cmp('lt', { op: 'count', list: 'rows' }, int(count)))

describe('建立和事件', () => {
	it('一個結果建立 lamp，另一個結果觸發它的事件', async () => {
		expect(await all(lamp('lamp'), operation('go', [failure('relit', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn' }] }), outcome('made', { creates: 'tmp:lamp' })]))).toMatchInlineSnapshot(`
			[
			  "advisory lifecycle.state_unreachable_under_guards /machines/ID/states/ID",
			  "advisory operation.event_unavailable_unhandled /outcomes/0/events/0",
			  "advisory operation.outcome_not_given /outcomes/0",
			]
		`)
	})
})

describe('fresh', () => {
	it('只避開加進去的那一份清單：別的名詞存著同一種編號，不說挑不到', async () => {
		expect(await all(ROWS('3', 2), noun('lastSeat', { type: 'integer', min: '1', max: '3' }), NEW({ max: '3' }), FEATURE, save([{ noun: 'newId', fresh: true }], { changes: ['rows', 'lastSeat'] }), room(2), effect('tmp:e', 'go', 'done', { rows: added('newId'), lastSeat: { noun: 'newId' } }))).toMatchInlineSnapshot(`[]`)
	})

	it('文字、沒有同時寫上下限的整數，和同一個結果挑兩個', async () => {
		const names = noun('names', { type: 'list', identity: 'id', maxItems: 3, fields: [field('id', TEXT)] })
		expect(await all(names, noun('newName', TEXT), FEATURE, operation('go', [failure('full'), outcome('done', { changes: ['names'], choices: [{ noun: 'newName', fresh: true }] })]), predicated('condition', 'tmp:room', 'go', 'full', cmp('lt', { op: 'count', list: 'names' }, int(3))), effect('tmp:e', 'go', 'done', { names: { edit: { add: [{ record: { id: { noun: 'newName' } } }] } } }))).toMatchInlineSnapshot(`[]`)
		expect(await all(ROWS(undefined, 4), NEW({}), noun('second', { type: 'integer', min: '1' }), FEATURE, save([{ noun: 'newId', fresh: true }, { noun: 'second', fresh: true }]), room(3), effect('tmp:e', 'go', 'done', { rows: added('newId', 'second') }))).toMatchInlineSnapshot(`[]`)
	})

	it('例子列不用列出無關的清單', async () => {
		const other = noun('others', { type: 'list', identity: 'id', maxItems: 3, fields: [field('id', { type: 'integer', min: '1' })] })
		const scenario = { op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 'S', given: [], when: ['做 {{ref:go}}'], then: ['完成'], demonstrates: ['tmp:f'], examples: { inputs: ['rows', 'newId'], expects: [{ outcome: true }], rows: [{ source: 'requirement', values: { rows: [{ id: '1', size: '0' }], newId: '2' }, expect: { outcome: 'done' } }] } } } as unknown as SemanticOperation
		expect(await all(ROWS(undefined, 4), other, NEW({}), FEATURE, save([{ noun: 'newId', fresh: true }]), room(4), effect('tmp:e', 'go', 'done', { rows: added('newId') }), scenario)).toMatchInlineSnapshot(`[]`)
	})
})

describe('{ state } 寫在條件、choice 和 effect', () => {
	it('照舊寫得進去，不是 A 級', async () => {
		const on = { state: { lifecycleId: 'tmp:fan' }, in: ['on'] }
		expect(await all(lamp('fan'), noun('n', { type: 'integer', min: '0', max: '9' }), noun('total', { type: 'integer', min: '0', max: '9' }), FEATURE, operation('go', [failure('no'), outcome('done', { changes: ['total'], choices: [{ noun: 'n' }] })]),
			predicated('condition', 'tmp:running', 'go', 'no', on),
			rule('tmp:pick', { anchors: [{ operationId: 'go', kind: 'choice', outcome: 'done', predicate: 'pick' }], expression: { predicates: { pick: { predicate: { op: 'all', args: [on, cmp('gt', { noun: 'n' }, int(3))] } } } } }),
			effect('tmp:e', 'go', 'done', { total: { op: 'if', condition: on, then: { noun: 'n' }, else: int(0) } }))).toMatchInlineSnapshot(`[]`)
	})
})
