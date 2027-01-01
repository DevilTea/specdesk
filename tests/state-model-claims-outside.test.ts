import { rm } from 'node:fs/promises'

import { afterEach, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { all, claimSpace, does, flag, n, not, plus, SYSTEM, TRUE } from './support/state-claim'
import { cmp, effect, failure, int, type Json, noun, operation, outcome, predicated, TEXT, yes } from './support/state-model'

// 確定走得到的不合型別（17 §5.4「確定走得到的不合型別」、§9.2 的 `claim.out_of_range_reached`；不算哪些照 D570 (9)）。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

/** 庫存最少 0 個。 */
const STOCK: Json = { type: 'integer', min: '0' }
const stock = (initial: string | undefined) => noun('stock', STOCK, { ...SYSTEM, ...initial === undefined ? {} : { initial } })
const sell = (when?: Json) => does('sell', { stock: plus('stock', -1) }, when === undefined ? {} : { when })
const LOW: Json = { kind: 'invariant', assert: cmp('lte', n('stock'), int(50)) }

/** 列了哪些，和每一種的走法。 */
async function reached(operations: readonly SemanticOperation[], claim: Json = LOW): Promise<string[]> {
	const space = await claimSpace(cleanup, operations, { c: claim })
	const answer = space.answer()
	// 讀到它的主張照舊沒有查完，除非已經找到別的確定的答案。
	return (answer.outOfRange ?? []).map(({ operation: id, outcome: result, noun: target, trace }) => {
		const { world } = space
		const steps = trace.steps.map(({ label, state }, at) => {
			// 最後一步之後不知道是什麼，所以沒有狀態。
			expect(state === undefined).toBe(at === trace.steps.length - 1)
			return label.kind === 'call' ? `${String(world.operation(label.operation)?.data.key)}${[...label.params.values()].map(value => `(${String(value)})`).join('')}` : label.kind
		})
		return `${String(world.operation(id)?.data.key)}:${world.outcome(result)?.outcome.key} ${world.keyOf(target)}: ${steps.join(' ')}`
	})
}

it('賣出時沒有檢查：走到庫存變 −1 的那一步，附整串操作', async () => {
	expect(await reached([stock('1'), ...sell()])).toEqual(['sell:done stock: sell sell'])
	expect(await reached([stock('0'), ...sell()])).toEqual(['sell:done stock: sell'])
})

it('有檢查就沒有', async () => {
	expect(await reached([stock('1'), ...sell(cmp('gt', n('stock'), int(0)))])).toEqual([])
})

it('主張因為別的地方不成立時也列', async () => {
	const both = await claimSpace(cleanup, [stock('0'), flag('bad'), ...sell(), flag('set'), ...does('mark', { set: TRUE }), ...does('spoil', { bad: TRUE }, { when: all(yes(n('set')), cmp('eq', n('stock'), int(0))) })], { c: { kind: 'invariant', assert: not(yes(n('bad'))) } })
	const answer = both.answer()
	expect([answer.status, answer.outOfRange?.length]).toEqual(['fails', 1])
})

it('同一個結果讓兩個名詞都超出：各列一筆', async () => {
	const other = noun('held', STOCK, { ...SYSTEM, initial: '0' })
	expect((await reached([stock('0'), other, ...does('sell', { stock: plus('stock', -1), held: plus('held', -1) })], { kind: 'invariant', assert: cmp('lte', cmp('add', n('stock'), n('held')), int(50)) })).sort()).toEqual(['sell:done held: sell', 'sell:done stock: sell'])
})

it('起點是猜的不算：沒有寫起始值', async () => {
	expect(await reached([stock(undefined), ...sell()])).toEqual([])
})

it('途中有不知道的值不算', async () => {
	const count = operation('count', [outcome('done', { changes: ['stock', 'seen'] })])
	// `count` 之後庫存是多少不知道，做完才賣得了。
	expect(await reached([stock('1'), flag('seen'), count, effect('tmp:counted', 'count', 'done', { seen: TRUE }), ...sell(yes(n('seen')))])).toEqual([])
})

it('只靠條件不通過時的外部失敗才走得到的不算', async () => {
	const ship = (more: readonly SemanticOperation[]) => [stock('0'), flag('open'), operation('ship', [failure('closed'), outcome('done', {}), failure('lost', { source: 'environment', changes: ['stock'] })]), effect('tmp:lostEffect', 'ship', 'lost', { stock: plus('stock', -1) }), predicated('condition', 'tmp:shipCheck', 'ship', 'closed', yes(n('open'))), ...more]
	expect(await reached(ship([]))).toEqual([])
	// 開了之後條件會通過，外部失敗就是確定的。
	expect(await reached(ship(does('start', { open: TRUE })))).toEqual(['ship:lost stock: start ship'])
})

it('挑不到值、沒有給出是哪一個主體的不算（D570 (9)）', async () => {
	const one = { type: 'integer', min: '1', max: '1' }
	expect(await reached([stock('1'), noun('room', one), noun('now', one, { ...SYSTEM, initial: '1' }), ...does('book', { now: n('room'), stock: plus('stock', 1) }, { extra: { choices: [{ noun: 'room', fresh: true }] } })])).toEqual([])
	const mine = noun('mine', STOCK, { per: { nounId: 'tmp:acc' }, initial: '1' })
	expect(await reached([noun('acc', { ...TEXT, optional: true }), mine, ...does('grow', { mine: plus('mine', 1) }, { params: ['acc'] })], { kind: 'invariant', assert: cmp('gte', n('mine'), int(0)) })).toEqual([])
})

it('每個主體一份的名詞：走法裡是同一個主體，做到超出為止', async () => {
	const mine = noun('mine', STOCK, { per: { nounId: 'tmp:acc' }, initial: '1' })
	const [found, ...rest] = await reached([noun('acc', TEXT), mine, ...does('use', { mine: plus('mine', -1) }, { params: ['acc'] })], { kind: 'invariant', assert: cmp('lte', n('mine'), int(50)) })
	expect(rest).toEqual([])
	expect(found).toMatch(/^use:done mine: use(\(.+\)) use\1$/u)
})
