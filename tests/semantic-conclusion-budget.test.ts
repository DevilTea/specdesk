import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { clearNameCache } from '../src/platform/semantic/names'
import { expressionWorkspace, indexOf, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據（PR #299 第一輪 review 第 3 項；11 §6「照 `effect` 的證明」〔推得：D491 (1)〕、D368）：錨在操作上的 invariant 的依據來自範圍裡的例子列，證明是補上去的，
// 所以覆蓋的抽樣預算用完、沒有證明時層級照例子一致（不是沒有檢查完）；證明排在 Lifecycle 錨點的抽樣之後，不擠掉它。預算調成 1：先跑的一筆用掉全部。
vi.mock('../src/platform/semantic/expression-sampling', async importOriginal => ({ ...await importOriginal<typeof import('../src/platform/semantic/expression-sampling')>(), SAMPLING_VALIDATE_BUDGET: 1 }))

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearNameCache()
	clearCoverageCaches()
})

const noun = (key: string, type: unknown) => ({ key, title: `${key} 的名稱`, definition: `${key} 的定義。`, type })
const int = (value: string) => ({ literal: { type: 'integer', value } })
const LAMP = keyViewOf({ subject: { title: '燈', summary: '開關燈' }, model: { kind: 'fsm', id: 'lamp', initial: 'off', states: { off: { on: { turnOn: 'on' } }, on: { on: { turnOff: 'off' } } } } } as never)

const OPERATIONS: readonly SemanticOperation[] = [
	{ op: 'create', kind: 'noun', alias: 'tmp:count', data: noun('tokenCount', { type: 'integer', min: '0', max: '9' }) },
	{ op: 'create', kind: 'feature', alias: 'tmp:f', data: { title: 'token', summary: '建立 token。' } },
	{ op: 'create', kind: 'lifecycle', alias: 'tmp:lamp', data: LAMP },
	// 燈開著時最多 9 個：Lifecycle 上的 invariant 錨點，一列在 on。
	{ op: 'create', kind: 'rule', alias: 'tmp:lit', data: { parent: 'tmp:f', statement: '燈開著時 token 不超過上限。', anchors: [{ lifecycleId: 'tmp:lamp', state: 'on', kind: 'invariant', predicate: 'withinLimit' }], expression: { predicates: { withinLimit: { predicate: { op: 'lte', args: [{ noun: 'tokenCount' }, int('9')] } } } } } },
	{ op: 'create', kind: 'scenario', alias: 'tmp:on', data: { title: '燈開著', when: ['看燈'], then: ['看到 token'], demonstrates: ['tmp:lit'], examples: { inputs: ['tokenCount', { lifecycleId: 'tmp:lamp' }], expects: [], rows: [{ source: 'requirement', values: { tokenCount: '1', lamp: 'on' }, expect: {} }] } } },
	// 操作上的 invariant：建立之後最多 5 個（條件是少於 5 個，加一），一列測這個操作。
	{ op: 'create', kind: 'operation', alias: 'tmp:op', data: { key: 'createToken', title: '建立 token', outcomes: [{ key: 'created', code: 'CREATED', title: '建立了', kind: 'success', changes: ['tokenCount'] }, { key: 'full', code: 'FULL', title: '滿了', kind: 'failure' }] } },
	{ op: 'create', kind: 'rule', alias: 'tmp:room', data: { parent: 'tmp:f', statement: '最多 5 個 token。', anchors: [{ operationId: 'createToken', kind: 'condition', outcome: 'full', predicate: 'hasRoom' }], expression: { predicates: { hasRoom: { predicate: { op: 'lt', args: [{ noun: 'tokenCount' }, int('5')] } } } } } },
	{ op: 'create', kind: 'rule', alias: 'tmp:a', data: { parent: 'tmp:f', statement: '建立之後加一。', anchors: [{ operationId: 'createToken', kind: 'effect', outcome: 'created' }], expression: { effects: [{ outcome: 'created', set: { tokenCount: { op: 'add', args: [{ noun: 'tokenCount' }, int('1')] } } }] } } },
	{ op: 'create', kind: 'rule', alias: 'tmp:inv', data: { parent: 'tmp:f', statement: '建立之後最多 5 個。', anchors: [{ operationId: 'createToken', kind: 'invariant', outcome: 'created', predicate: 'atMostFive' }], expression: { predicates: { atMostFive: { predicate: { op: 'lte', args: [{ noun: 'tokenCount' }, int('5')] } } } } } },
	{ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: '建立 token', given: ['已經有 {{ref:tokenCount}} 個 token'], when: ['呼叫 {{ref:createToken}}'], then: ['結果是 {{value:outcome}}'], demonstrates: ['tmp:room'], examples: { inputs: ['tokenCount'], expects: [{ outcome: true }], rows: [{ title: '從 0 個', source: 'requirement', values: { tokenCount: '0' }, expect: { outcome: 'created' } }] } } },
]

describe('the coverage sampling budget and invariants anchored on an operation (D491 (1))', () => {
	it('keeps the examples level when the budget runs out, after the Lifecycle anchors are sampled', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const ids = (await write(engine, OPERATIONS)).aliases
		const report = await computeCoverage(await indexOf(engine))
		const levels = (alias: string) => report.rows.find(row => row.nodeId === ids[alias])!.evidence.filter(item => item.kind === 'invariant_anchor').map(item => item.level)
		// Lifecycle 錨點先抽樣，用掉預算；操作上的 invariant 沒有證明，層級是例子一致。
		expect(levels('tmp:lit')).toEqual(['examples'])
		expect(levels('tmp:inv')).toEqual(['examples'])
	})
})
