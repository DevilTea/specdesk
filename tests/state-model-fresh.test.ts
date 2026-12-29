import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it } from 'vitest'

import { clearFocusedCache } from '../src/platform/derived-index/focused'
import { clearDerivedIndexCache } from '../src/platform/derived-index/index'
import type { SemanticOperation } from '../src/platform/semantic/batch'
import { checkChoice, choiceSubjects } from '../src/platform/semantic/choice-checks'
import { clearClaimWorlds } from '../src/platform/semantic/claim-job'
import { computeCoverage, OPERATION_INVARIANT_ENDLESS_PICKS_ASSUMPTION, OPERATION_INVARIANT_REUSED_PICKS_ASSUMPTION, OPERATION_INVARIANT_UNCOUNTED_PICKS_ASSUMPTION } from '../src/platform/semantic/coverage'
import { indexLifecycleResolver, indexWorld } from '../src/platform/semantic/index-contributors'
import { clearNameCache } from '../src/platform/semantic/names'
import { indexOf } from './support/expressions'
import { cmp, effect, failure, FEATURE, field, findings, int, listed, noun, operation, outcome, predicated, stateWorkspace, type Json, type StateSpace } from './support/state-model'

// 驗收依據：D556 (2)、(7)，17 章 §1.1「`fresh` 要和哪些值不同」；計畫 docs/plan/state-model.md §3.1。避開的值照 D524 (2)，沒有變。

const cleanup: string[] = []
afterEach(async () => {
	await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true })))
	clearDerivedIndexCache()
	clearFocusedCache()
	clearNameCache()
	clearClaimWorlds()
})

const LETTERS = { type: 'enum', values: ['A', 'B', 'C'] }
/** 加一筆，識別值是系統挑的 `seat`；清單的識別欄位沿用 `seat` 的型別。 */
const seated = (type: Json, room: number, extra: readonly SemanticOperation[] = []) => stateWorkspace(cleanup, [
	noun('seat', type),
	noun('seats', { type: 'list', identity: 'id', maxItems: 3, fields: [field('id', { noun: 'seat' }), field('size', { type: 'integer', min: '0', max: '9' })] }),
	FEATURE,
	operation('go', [failure('full'), outcome('done', { changes: ['seats'], choices: [{ noun: 'seat', fresh: true }] })]),
	predicated('condition', 'tmp:room', 'go', 'full', cmp('lt', { op: 'count', list: 'seats' }, int(room))),
	effect('tmp:e', 'go', 'done', { seats: { edit: { add: [{ record: { id: { noun: 'seat' }, size: int(0) } }] } } }),
	...extra,
])
const checked = async ({ engine, ids }: StateSpace) => {
	const index = await indexOf(engine)
	const world = indexWorld(index)
	return (await checkChoice(world, choiceSubjects(world, ids['tmp:go']!)[0]!, indexLifecycleResolver(index))).verdict.status
}
const shown = async (space: StateSpace) => listed(await findings(space, { whole: true }), 'operation.', 'effect.', 'anchor.', 'noun.', 'expression.', 'semantic.')

describe('值會用完的型別也可以是 fresh', () => {
	it.each<[string, Json]>([['enum', LETTERS], ['上下限都有寫的整數', { type: 'integer', min: '1', max: '3' }]])('%s：還有沒用掉的就挑得到，全部用掉就挑不到', async (_, type) => {
		const enough = await seated(type, 3)
		expect(await shown(enough)).toEqual([])
		expect(await checked(enough)).toBe('proved')
		const used = await stateWorkspace(cleanup, [
			noun('seat', type),
			noun('seats', { type: 'list', identity: 'id', maxItems: 4, fields: [field('id', { noun: 'seat' })] }),
			operation('go', [outcome('done', { changes: ['seats'], choices: [{ noun: 'seat', fresh: true }] })]),
			FEATURE,
			effect('tmp:e', 'go', 'done', { seats: { edit: { add: [{ record: { id: { noun: 'seat' } } }] } } }),
		])
		expect(await shown(used)).toContainEqual(['advisory', 'operation.choice_impossible', '/outcomes/0/choices'])
	})

	it('boolean 寫得進去；清單的識別欄位不會是 boolean，所以照舊提醒沒有東西可以比', async () => {
		const space = await stateWorkspace(cleanup, [noun('flag', { type: 'boolean' }), operation('go', [outcome('done', { choices: [{ noun: 'flag', fresh: true }] })])])
		expect(await shown(space)).toEqual([['advisory', 'operation.fresh_not_compared', '/outcomes/0/choices/0/fresh']])
	})

	it('不同的 enum 比不了，提醒而不是當成不同', async () => {
		const space = await stateWorkspace(cleanup, [
			noun('seat', LETTERS),
			noun('seats', { type: 'list', identity: 'id', maxItems: 3, fields: [field('id', LETTERS)] }),
			FEATURE,
			operation('go', [outcome('done', { changes: ['seats'], choices: [{ noun: 'seat', fresh: true }] })]),
			effect('tmp:e', 'go', 'done', { seats: { edit: { add: [{ record: { id: { noun: 'seat' } } }] } } }),
		])
		expect((await shown(space)).map(item => item[1])).toContain('operation.fresh_not_compared')
	})

	it('可能沒有值的照舊是 B 級，訊息說要改哪裡', async () => {
		const space = await stateWorkspace(cleanup, [noun('seat', { ...LETTERS, optional: true }), operation('go', [outcome('done', { choices: [{ noun: 'seat', fresh: true }] })])])
		const [item] = (await findings(space)).filter(found => found.level === 'error')
		expect(item).toMatchObject({ code: 'operation.fresh_type', path: '/outcomes/0/choices/0/fresh' })
		expect(item!.message).toContain('Remove optional from its type')
	})
})

describe('靠「挑得到」的 invariant 的假設', () => {
	const evidence = async (type: Json) => {
		const there = predicated('invariant', 'tmp:there', 'go', 'done', { op: 'exists', list: 'seats', as: 's', holds: cmp('eq', { field: 'id', of: 's' }, { noun: 'seat' }) })
		const scenario = { op: 'create', kind: 'scenario', alias: 'tmp:s', data: { title: 'S', given: [], when: ['做 {{ref:go}}'], then: ['完成'], demonstrates: ['tmp:there'], examples: { inputs: ['seats', 'seat'], expects: [{ outcome: true }], rows: [{ source: 'requirement', values: { seats: [], seat: type.type === 'enum' ? 'A' : '1' }, expect: { outcome: 'done' } }] } } } as unknown as SemanticOperation
		const space = await seated(type, 3, [there, scenario])
		expect((await shown(space)).filter(item => item[1]!.startsWith('anchor.'))).toEqual([])
		return (await computeCoverage(await indexOf(space.engine))).rows.find(row => row.nodeId === space.ids['tmp:there'])!.evidence.find(item => item.kind === 'invariant_anchor') as Readonly<{ level: string; assumptions: readonly string[] }>
	}
	it.each<[string, Json]>([['enum', LETTERS], ['上下限都有寫的整數', { type: 'integer', min: '1', max: '3' }]])('%s：多一句沒有看以前挑過的值，層級照舊是已證明', async (_, type) => {
		const { level, assumptions } = await evidence(type)
		expect(level).toBe('proved')
		expect(assumptions).toContain(OPERATION_INVARIANT_REUSED_PICKS_ASSUMPTION)
	})
	// D564 (4)：文字看同時符合 `pattern` 和 `maxLength` 的有幾個。沒有樣式時，3 個字元以內不到 2 的 63 次方個。
	const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}'
	/** 要記住最近 30 個字元才知道符不符合，算有幾個時走不完。 */
	const COMPLEX = '[0-9]*1[0-9]{30}|1'
	it.each<[string, Json, readonly string[]]>([
		['3 個字元以內的文字', { type: 'text', maxLength: 3 }, [OPERATION_INVARIANT_REUSED_PICKS_ASSUMPTION]],
		['3 個字元以內、另外有樣式的文字', { type: 'text', maxLength: 3, pattern: '[0-9]+' }, [OPERATION_INVARIANT_REUSED_PICKS_ASSUMPTION]],
		['4 個字元以內的文字', { type: 'text', maxLength: 4 }, [OPERATION_INVARIANT_ENDLESS_PICKS_ASSUMPTION]],
		['沒有限制的文字', { type: 'text' }, []],
		['樣式可以一直加長、沒有 maxLength', { type: 'text', pattern: '[0-9]+' }, []],
		['樣式只有 9 個值', { type: 'text', pattern: '[1-9]' }, [OPERATION_INVARIANT_REUSED_PICKS_ASSUMPTION]],
		['樣式讓很長的 maxLength 也只有幾個值', { type: 'text', maxLength: 36, pattern: '[1-9][0-9]?' }, [OPERATION_INVARIANT_REUSED_PICKS_ASSUMPTION]],
		['一直加長的樣式被 maxLength 截斷，值夠少', { type: 'text', maxLength: 10, pattern: '[0-9]+' }, [OPERATION_INVARIANT_REUSED_PICKS_ASSUMPTION]],
		['一直加長的樣式被 maxLength 截斷，值超過 2 的 63 次方個', { type: 'text', maxLength: 36, pattern: '[0-9]+' }, [OPERATION_INVARIANT_ENDLESS_PICKS_ASSUMPTION]],
		// 界線（D579 (11)）：2 + 4 + … + 2 的 62 次方是 2 的 63 次方減 2，再加另外寫的一個或兩個。
		['比 2 的 63 次方少一個', { type: 'text', pattern: '[01]{1,62}|a' }, [OPERATION_INVARIANT_REUSED_PICKS_ASSUMPTION]],
		['剛好 2 的 63 次方個', { type: 'text', pattern: '[01]{1,62}|a|b' }, [OPERATION_INVARIANT_ENDLESS_PICKS_ASSUMPTION]],
		['UUID 的樣式', { type: 'text', pattern: `${UUID}|1` }, [OPERATION_INVARIANT_ENDLESS_PICKS_ASSUMPTION]],
		['UUID 的樣式，另外有 maxLength', { type: 'text', maxLength: 36, pattern: `${UUID}|1` }, [OPERATION_INVARIANT_ENDLESS_PICKS_ASSUMPTION]],
		['樣式太複雜，算不出來', { type: 'text', maxLength: 10_000, pattern: COMPLEX }, [OPERATION_INVARIANT_UNCOUNTED_PICKS_ASSUMPTION]],
	])('%s', async (_, type, expected) => {
		const { level, assumptions } = await evidence(type)
		expect(level).toBe('proved')
		expect(assumptions.filter(item => [OPERATION_INVARIANT_REUSED_PICKS_ASSUMPTION, OPERATION_INVARIANT_ENDLESS_PICKS_ASSUMPTION, OPERATION_INVARIANT_UNCOUNTED_PICKS_ASSUMPTION].includes(item))).toEqual(expected)
	})
	it('用不完的整數沒有這一句', async () => {
		const { level, assumptions } = await evidence({ type: 'integer', min: '1' })
		expect(level).toBe('proved')
		expect(assumptions).not.toContain(OPERATION_INVARIANT_REUSED_PICKS_ASSUMPTION)
	})
})
