import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { validateDerivedIndex } from '../src/platform/derived-index/validate'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { setCheckLimits } from '../src/platform/semantic/check-limits'
import { claimsIn } from '../src/platform/semantic/claim-plan'
import { clearCoverageCaches, computeCoverage } from '../src/platform/semantic/coverage'
import { indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { expressionWorkspace, indexOf, write } from './support/expressions'
import { keyViewOf } from './support/lifecycle-elements'

// 驗收依據（D499 組 0a-2a；PR #299 第一輪 review 第 3 項；11 §6「照 `effect` 的證明」〔推得：D491 (1)〕、D368）：覆蓋和 validate 用同一個上限（主張的數量），validate 檢查過的，
// 覆蓋和交接的證據不會說沒檢查；超過上限的在兩邊都是沒有檢查。錨在操作上的 invariant 的依據來自範圍裡的例子列，證明是補上去的，所以沒有證明時層級照例子一致（不是沒有檢查完）。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearNameCache()
	clearCoverageCaches()
	setCheckLimits(undefined)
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

describe('coverage under the limit on the number of claims (D499, D491 (1))', () => {
	it('knows what validate knows, and leaves out exactly what validate left out', async () => {
		const { engine } = await expressionWorkspace(cleanup)
		const ids = (await write(engine, OPERATIONS)).aliases
		const world = indexWorld(await indexOf(engine))
		const claims = claimsIn(world)
		/** 只檢查前 `count` 個主張時，兩條 Rule 的錨點依據的層級，和 validate 說沒有檢查的節點。 */
		const under = async (count: number) => {
			setCheckLimits({ lifecycleWork: 4_000_000, proofCases: 4096, claims: count })
			clearDerivedIndexCache()
			clearCoverageCaches()
			const index = await indexOf(engine)
			const report = await computeCoverage(index)
			const levels = (alias: string) => report.rows.find(row => row.nodeId === ids[alias])!.evidence.filter(item => item.kind === 'invariant_anchor').map(item => item.level)
			const skipped = (await validateDerivedIndex(index)).filter(item => item.sampling?.budgetExhausted).map(item => item.node)
			return { lit: levels('tmp:lit'), inv: levels('tmp:inv'), skipped }
		}
		expect(await under(claims.length)).toEqual({ lit: ['examples'], inv: ['proved'], skipped: [] })
		// 最先少掉的是有沒有輸入選得到結果（D531），再來是操作後的值合不合型別（D519），都不影響層級。
		expect(claims.slice(-3).map(item => item.subject.kind)).toEqual(['effectResult', 'outcomeSelection', 'outcomeSelection'])
		expect(await under(claims.length - 1)).toEqual({ lit: ['examples'], inv: ['proved'], skipped: [] })
		expect(await under(claims.length - 3)).toEqual({ lit: ['examples'], inv: ['proved'], skipped: [ids['tmp:op']] })
		// 再少了操作上的 invariant 的證明：層級照例子一致。
		const proof = claims.findIndex(item => item.subject.kind === 'invariant')
		expect(proof).toBe(claims.length - 4)
		const without = await under(proof)
		expect({ ...without, skipped: [...without.skipped].sort() }).toEqual({ lit: ['examples'], inv: ['examples'], skipped: [ids['tmp:inv'], ids['tmp:op']].sort() })
		// 錨點連到的 Predicate 沒有檢查：「沒有已知矛盾」沒有查完，不算依據。
		const predicate = claims.findIndex(item => item.holder === ids['tmp:lit'])
		expect(await under(predicate)).toMatchObject({ lit: [], skipped: expect.arrayContaining([ids['tmp:lit']]) })
	})
})
