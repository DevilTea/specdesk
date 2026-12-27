import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { JsonObject } from '../src/domain/validation'
import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import { clearClaimWorlds } from '../src/platform/semantic/claim-job'
import { operationValue } from '../src/platform/semantic/expression-impact'
import { clearNameCache } from '../src/platform/semantic/names'
import { computeCoverage } from '../src/platform/semantic/coverage'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { indexOf, stored } from './support/expressions'
import { failure, FEATURE, findings, int, lamp, listed, noun, operation, outcome, predicated, read, refusedState, stateWorkspace, TEXT, update, cmp, type Json, type StateSpace } from './support/state-model'

// 驗收依據：17 章 §1.2（建立的是哪一個）、§1.4 第 3 點（`whenExists`）、§5.4、§8.5（例子列）、§9.2；計畫 docs/plan/state-model.md §3.1〔共識：D557、D560 (5)、D563〕。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearClaimWorlds()
})
const space = (...operations: readonly SemanticOperation[]) => stateWorkspace(cleanup, operations)
const refused = async (...operations: readonly SemanticOperation[]) => (await refusedState(cleanup, operations)).map(item => [item.code, item.path])

const ID = noun('accountId', TEXT)
const NAMED = { per: { nounId: 'accountId' } }
const make = (extra: Json = {}, outcomes: readonly Json[] = [failure('taken')], params: readonly string[] = ['accountId']) => operation('register', [...outcomes, outcome('registered', { creates: 'tmp:account', ...extra })], params)
const CODES = ['operation.creates', 'operation.when_exists'] as const
/** `[代碼, 位置]` 和訊息。 */
const reported = async (at: StateSpace, options?: { whole: true }) => (await findings(at, options)).filter(item => CODES.some(code => item.code.startsWith(code)))
const brief = async (...operations: readonly SemanticOperation[]) => listed(await reported(await space(...operations)), 'operation.')

describe('whenExists 的格式', () => {
	it('存結果的 ID，寫和讀都用 key；改了結果的 key 跟著走', async () => {
		const at = await space(ID, lamp('account', NAMED), make({ whenExists: 'Taken' }))
		const id = at.ids['tmp:register']!
		const data = await stored(at.engine, 'operation', id) as { outcomes: JsonObject[] } & JsonObject
		expect(data.outcomes[1]!.whenExists).toBe(data.outcomes[0]!.id)
		const view = await read(at, id) as { outcomes: JsonObject[] } & JsonObject
		expect(view.outcomes[1]!.whenExists).toBe('taken')
		await update(at, 'operation', id, view)
		expect(await stored(at.engine, 'operation', id)).toEqual(data)
		await update(at, 'operation', id, { ...view, outcomes: [{ ...view.outcomes[0], key: 'used' }, { ...view.outcomes[1], whenExists: 'used' }] })
		expect((await stored(at.engine, 'operation', id) as typeof data).outcomes[1]!.whenExists).toBe(data.outcomes[0]!.id)
		expect(await reported(at)).toEqual([])
	})

	it('指到不存在的、不是失敗的結果是 semantic.operation_when_exists；key 對不到時拒絕', async () => {
		expect(await refused(ID, lamp('account', NAMED), make({ whenExists: '0199b0c0-0000-7000-8000-000000000001' }))).toEqual([['semantic.operation_when_exists', '/operations/2/data/outcomes/1/whenExists']])
		expect(await refused(ID, lamp('account', NAMED), make({ whenExists: 'registered' }))).toEqual([['semantic.operation_when_exists', '/operations/2/data/outcomes/1/whenExists']])
		expect(await refused(ID, lamp('account', NAMED), make({ whenExists: 'nobody' }))).toEqual([['semantic.operation_ref_unresolved', '/operations/2/data/outcomes/1/whenExists']])
	})

	it('只拿掉被指到的結果時拒絕；一起改就可以', async () => {
		const at = await space(ID, lamp('account', NAMED), make({ whenExists: 'taken' }))
		const id = at.ids['tmp:register']!
		const [taken, registered] = (await stored(at.engine, 'operation', id) as { outcomes: JsonObject[] }).outcomes
		const view = await read(at, id)
		const { whenExists: _, ...without } = registered!
		void _
		await expect(update(at, 'operation', id, { ...view, outcomes: [registered] })).rejects.toThrow()
		await update(at, 'operation', id, { ...view, outcomes: [without] })
		expect((await stored(at.engine, 'operation', id) as { outcomes: JsonObject[] }).outcomes.map(item => item.id)).not.toContain(taken!.id)
	})

	it('Git 裡的 whenExists 不是字串時，validate 報 A 級，其他檢查照樣做完', async () => {
		const at = await space(ID, lamp('account', NAMED), make())
		const file = join(at.root, 'semantic/operations', `${at.ids['tmp:register']}.json`)
		const data = JSON.parse(await readFile(file, 'utf8')) as { outcomes: Json[] }
		await writeFile(file, JSON.stringify({ ...data, outcomes: [data.outcomes[0], { ...data.outcomes[1], whenExists: 3 }] }))
		clearDerivedIndexCache()
		expect(listed(await findings(at), 'semantic.')).toEqual([['error', 'semantic.invalid_id', '/outcomes/1/whenExists']])
	})

	it('改 whenExists 算操作的值改了；沒有寫時和以前相同', async () => {
		const at = await space(ID, lamp('account', NAMED), make())
		const id = at.ids['tmp:register']!
		const before = operationValue(await indexOf(at.engine), id)
		const view = await read(at, id) as { outcomes: JsonObject[] } & JsonObject
		expect(view.outcomes[1]).not.toHaveProperty('whenExists')
		await update(at, 'operation', id, { ...view, outcomes: [view.outcomes[0], { ...view.outcomes[1], whenExists: 'taken' }] })
		expect(operationValue(await indexOf(at.engine), id)).not.toBe(before)
	})
})

describe('建立的是哪一個主體', () => {
	it('參數或這個結果挑的值指出來的不報', async () => {
		expect(await brief(ID, lamp('account', NAMED), make())).toEqual([])
		expect(await brief(ID, lamp('account', NAMED), make({ choices: [{ noun: 'accountId' }] }, [], []))).toEqual([])
	})

	it('沒有指出來是 operation.creates_unnamed，訊息寫在哪裡補什麼', async () => {
		const [item, ...rest] = await reported(await space(ID, lamp('account', NAMED), make({}, [], [])))
		expect(rest).toEqual([])
		expect([item!.level, item!.code, item!.path]).toEqual(['error', 'operation.creates_unnamed', '/outcomes/0/creates'])
		expect(item!.message).toMatch(/registered of register creates a subject of the Lifecycle "account" .*add accountId to params; .*add it to the choices of this outcome, with fresh: true/u)
	})

	it('別的結果挑的不算', async () => {
		const [item] = await reported(await space(ID, lamp('account', NAMED), make({}, [failure('other', { choices: [{ noun: 'accountId' }] })], [])))
		expect(item!.code).toBe('operation.creates_unnamed')
	})

	it.each<[string, readonly SemanticOperation[]]>([
		['另一份 Lifecycle', [lamp('order'), lamp('account', { per: { lifecycleId: 'tmp:order' } })]],
		['整個系統', [lamp('account', { per: 'system' })]],
	])('建立跟著%s的主體是 operation.creates_shared_subject', async (_, lifecycles) => {
		expect(await brief(ID, ...lifecycles, make())).toEqual([['error', 'operation.creates_shared_subject', '/outcomes/1/creates']])
	})

	it('沒有寫 per 的不報：每次都是新的一個，既有的規格不多出錯誤', async () => {
		expect(await brief(ID, lamp('account'), make())).toEqual([])
		// 結果 made 建立 lamp，另一個結果 relit 觸發它的事件：現在就合法，也不多出提醒（17 §5.4）。
		const at = await space(lamp('lamp'), operation('go', [failure('relit', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn' }] }), outcome('made', { creates: 'tmp:lamp' })]))
		expect((await findings(at, { whole: true })).filter(item => item.level === 'error')).toEqual([])
		expect((await findings(at, { whole: true })).map(item => item.code).filter(code => /creates|subject|exists/u.test(code))).toEqual([])
	})
})

describe('whenExists 寫在哪裡', () => {
	it.each<[string, Json]>([
		['changes', { changes: ['count'] }],
		['events', { events: [{ lifecycleId: 'tmp:other', event: 'turnOn' }] }],
		['creates', { creates: 'tmp:other' }],
		['choices', { choices: [{ noun: 'count' }] }],
	])('指的失敗結果列了 %s 是 operation.when_exists_effects', async (field, extra) => {
		const found = await reported(await space(ID, noun('count', { type: 'integer', min: '0', max: '9' }), lamp('other'), lamp('account', NAMED), make({ whenExists: 'taken' }, [failure('taken', extra)])), { whole: true })
		expect(listed(found, 'operation.')).toEqual([['error', 'operation.when_exists_effects', '/outcomes/1/whenExists']])
		expect(found[0]!.message).toMatch(new RegExp(`taken lists ${field} .*Remove it from taken`, 'u'))
	})

	it('沒有 creates、或那個名詞是 fresh 挑的，是 operation.when_exists_unused；不是 fresh 的不報', async () => {
		expect(await brief(operation('go', [failure('taken'), outcome('done', { whenExists: 'taken' })]))).toEqual([['error', 'operation.when_exists_unused', '/outcomes/1/whenExists']])
		const picked = (fresh: Json) => brief(ID, lamp('account', NAMED), make({ whenExists: 'taken', choices: [{ noun: 'accountId', ...fresh }] }, [failure('taken')], []))
		expect(await picked({ fresh: true })).toEqual([['error', 'operation.when_exists_unused', '/outcomes/1/whenExists']])
		expect(await picked({})).toEqual([])
	})

	it('主體不是用名詞指出來的是 operation.when_exists_not_named', async () => {
		expect(await brief(ID, lamp('account'), make({ whenExists: 'taken' }))).toEqual([['error', 'operation.when_exists_not_named', '/outcomes/1/whenExists']])
	})
})

// 17 §1.4 的 `register`。
const OPEN = lamp('signup')
const SIGNUP = operation('register', [failure('closed'), failure('taken'), outcome('registered', { creates: 'tmp:account', whenExists: 'taken', events: [{ lifecycleId: 'tmp:signup', event: 'turnOn', whenUnavailable: 'closed' }] })], ['accountId'])
const withoutWhenExists = (item: SemanticOperation): SemanticOperation => JSON.parse(JSON.stringify(item, (key, value: unknown) => key === 'whenExists' ? undefined : value)) as SemanticOperation
const NEVER = ['operation.outcome_never_selected', 'operation.outcome_not_given', 'operation.selection_check_incomplete'] as const

describe('選不選得到（D531、D557 (4)）', () => {
	it('17 §1.4 的 register 不報；拿掉 whenExists 就報 taken', async () => {
		expect(listed(await findings(await space(ID, lamp('account', NAMED), OPEN, SIGNUP)), ...NEVER)).toEqual([])
		expect(listed(await findings(await space(ID, lamp('account', NAMED), OPEN, withoutWhenExists(SIGNUP))), ...NEVER).map(item => item[2])).toEqual(['/outcomes/1'])
	})

	const NUMBER = noun('n', { type: 'integer', min: '0', max: '9' })
	it('whenExists 寫在自己也選不到的結果上，兩個都報', async () => {
		const at = await space(ID, NUMBER, FEATURE, lamp('account', NAMED), make({ whenExists: 'taken' }, [failure('low'), failure('high'), failure('taken')], ['accountId', 'n']), predicated('condition', 'tmp:big', 'register', 'low', cmp('gt', { noun: 'n' }, int(5))), predicated('condition', 'tmp:small', 'register', 'high', cmp('lt', { noun: 'n' }, int(3))))
		const found = (await findings(at)).filter(item => item.code === 'operation.outcome_never_selected')
		expect(found.map(item => item.message).join('\n')).toMatch(/taken/u)
		expect(found.map(item => item.message).join('\n')).toMatch(/registered/u)
		expect(listed(await findings(at), ...NEVER).every(item => item[1] === 'operation.outcome_never_selected')).toBe(true)
	})

	it('錨在 taken 上的 invariant 看得到選到 registered 的輸入：不會當成前提永遠不成立而說成立', async () => {
		const at = async (limit: number) => {
			const found = await findings(await space(ID, NUMBER, FEATURE, lamp('account', NAMED), make({ whenExists: 'taken' }, [failure('low'), failure('taken')], ['accountId', 'n']), predicated('condition', 'tmp:big', 'register', 'low', cmp('gt', { noun: 'n' }, int(5))), predicated('invariant', 'tmp:kept', 'register', 'taken', cmp('gt', { noun: 'n' }, int(limit)))))
			return listed(found, 'anchor.')
		}
		expect(await at(5)).toEqual([])
		expect((await at(6)).map(item => item[1])).toEqual(['anchor.effect_breaks_invariant'])
	})
})

describe('例子列（17 §8.5）', () => {
	const scenario = (rows: readonly Json[], expects: readonly unknown[] = [{ outcome: true }]): SemanticOperation => ({ op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 'S', given: [], when: ['做 {{ref:register}}'], then: ['完成'], demonstrates: ['tmp:f'], examples: { inputs: ['accountId', { lifecycleId: 'tmp:signup' }], expects, rows } } } as unknown as SemanticOperation)
	const at = (rows: readonly Json[], expects?: readonly unknown[]) => space(ID, FEATURE, lamp('account', NAMED), OPEN, SIGNUP, scenario(rows, expects))
	const results = async (workspace: StateSpace) => {
		const { rows } = await targets(workspace)
		return Object.fromEntries(rows.map(item => [item.key, item.result]))
	}
	const targets = async (workspace: StateSpace) => {
		const coverage = await computeCoverage(await indexOf(workspace.engine))
		return { rows: coverage.operations.find(item => item.nodeId === workspace.ids['tmp:register'])!.outcomes }
	}
	const row = (state: string, expected?: string): Json => ({ source: 'requirement', values: { accountId: 'a', signup: state }, expect: expected === undefined ? {} : { outcome: expected } })

	it('期望值寫 taken：不算不符，是已表達、模型不可驗，算 taken 的一列', async () => {
		const workspace = await at([row('off', 'taken')])
		expect(listed(await findings(workspace), 'example.')).toEqual([['advisory', 'example.model_unverifiable', expect.stringContaining('/examples/rows/0/expect/')]])
		expect(await results(workspace)).toEqual({ closed: 'not_hit', taken: 'not_evaluable', registered: 'not_hit' })
	})

	it('沒有寫期望值的列照「還沒有」算，不算 taken 的', async () => {
		expect(await results(await at([row('off')]))).toEqual({ closed: 'not_hit', taken: 'not_hit', registered: 'no_expected' })
	})

	it('主體由系統挑時，taken 那一列寫挑到的值或 null 都可以', async () => {
		const picking = operation('register', [failure('taken'), outcome('registered', { creates: 'tmp:account', whenExists: 'taken', choices: [{ noun: 'accountId' }] })])
		const picked = (value: string | null) => space(ID, FEATURE, lamp('account', NAMED), picking, predicated('choice', 'tmp:any', 'register', 'registered', { op: 'neq', args: [{ noun: 'accountId' }, { literal: { type: 'text', value: '' } }] }), { op: 'create', kind: 'scenario', data: { title: 'S', given: [], when: ['做 {{ref:register}}'], then: ['完成'], demonstrates: ['tmp:f'], examples: { inputs: ['accountId'], expects: [{ outcome: true }], rows: [{ source: 'requirement', values: { accountId: value }, expect: { outcome: 'taken' } }] } } } as unknown as SemanticOperation)
		for (const value of ['a', null]) expect(listed(await findings(await picked(value)), 'example.').map(item => item[1])).toEqual(['example.model_unverifiable'])
	})

	it('期望值寫 registered 是通過；期望值寫錯照樣是不符；註冊關了是 closed', async () => {
		expect(await results(await at([row('off', 'registered'), row('on', 'closed')]))).toEqual({ closed: 'passed', taken: 'not_hit', registered: 'passed' })
		expect(listed(await findings(await at([row('on', 'taken')])), 'example.mismatch')).toHaveLength(1)
	})
})
