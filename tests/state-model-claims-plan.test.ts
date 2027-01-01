import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { type Item, operationsOf } from './support/prototype-specs'
import { type Chapter, chapterOperations } from './support/real-claims'
import { all, BOOL, claimSpace, does, FALSE, flag, n, NATURAL, NUMBER, not, number, plus, SYSTEM, TRUE } from './support/state-claim'
import { cmp, field, int, type Json, noun, yes } from './support/state-model'

// docs/plan/state-model.md §3.3 列出、別的檔沒有的題目。

vi.setConfig({ testTimeout: 180_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const invariant = (assert: Json): Json => ({ kind: 'invariant', assert })
const param = (key: string) => noun(key, NUMBER)
const PROTOTYPE = '../docs/research/2026-12-23-state-model-spike'

describe('真實規格的主張，都沒有寫 `per`', () => {
	it('31 條裡只有 B3 有結論：看得出碰到哪一個 token，沒寫的名詞又和它無關', async () => {
		const { chapters, build } = await import(`${PROTOTYPE}/product/owners.mjs` as string) as { chapters: readonly Chapter[]; build: (chapter: Chapter) => readonly Item[] }
		const answers: string[] = []
		for (const chapter of chapters.slice(0, 6)) {
			const { operations, claims } = chapterOperations(chapter, build)
			const bare = operations.map(item => 'data' in item ? { ...item, data: Object.fromEntries(Object.entries(item.data as Json).filter(([key]) => key !== 'per')) } as unknown as SemanticOperation : item)
			const space = await claimSpace(cleanup, bare, claims)
			for (const key of Object.keys(claims)) answers.push(`${key} ${space.ask(key)}`)
		}
		expect(answers.length).toBe(31)
		// 其他操作碰到哪一個 token 看不出來，所以前提碰不碰得到也不確定。
		expect(answers.filter(answer => !answer.includes(' undecided '))).toEqual(['b3 holds (unsure)'])
	})
})

describe('只試了幾個值，同一個結果在別的狀態選到過（strictness 第 46 列）', () => {
	// 真的做得到，引擎看不到：可以說成立，但是一定要列出只試了幾個值，不能標證明。
	const check = async (spec: readonly SemanticOperation[], assert: Json, nouns: readonly string[]) => {
		const space = await claimSpace(cleanup, spec, { c: invariant(assert) })
		const answer = space.ask()
		if (answer === 'holds') expect(space.limits()).toEqual(expect.arrayContaining(nouns.map(key => `values go.${key}`)))
		else expect(answer).toMatch(/^fails|^undecided threshold_not_reached/u)
	}
	const [far, near] = [cmp('gt', n('a'), int(50)), cmp('gt', n('b'), plus('a', 10))]

	it('關閉之前選到過', () => check([flag('on'), flag('closed'), number('k', 0), param('q'), ...does('close', { k: int(100), closed: TRUE }), ...does('go', { on: { op: 'if', condition: yes(n('closed')), then: TRUE, else: n('on') } }, { params: ['q'], when: { op: 'any', args: [not(yes(n('closed'))), cmp('gt', n('q'), plus('k', 10))] } })], not(yes(n('on'))), ['q']))
	it('要的那一組在主張裡', () => check([number('x', 0), number('y', 0), param('a'), param('b'), ...does('go', { x: n('a'), y: n('b') }, { params: ['a', 'b'] })], not(all(cmp('gt', n('x'), int(50)), cmp('gt', n('y'), plus('x', 10)))), ['a', 'b']))
	it('寫在 `effect` 的 `if` 裡', () => check([flag('on'), param('a'), param('b'), ...does('go', { on: { op: 'if', condition: all(far, near), then: TRUE, else: n('on') } }, { params: ['a', 'b'] })], not(yes(n('on'))), ['a', 'b']))
})

describe('每一組各自要碰到門檻（D570 (7)）', () => {
	const NEVER = /^fails|^undecided .*threshold_not_reached/u
	const ask = async (spec: readonly SemanticOperation[], assert: Json) => (await claimSpace(cleanup, spec, { c: invariant(assert) })).ask()

	it('存進去之前先加過', async () => {
		const spec = [number('a', 0), number('b', 0), noun('k', NATURAL, { initial: '0', ...SYSTEM }), flag('set'), param('q'), ...does('setup', { k: plus('q', 1), set: TRUE }, { params: ['q'], when: all(not(yes(n('set'))), cmp('gte', n('q'), int(0))) }), ...does('inc', { a: plus('a', 'k'), b: plus('b', 1) })]
		expect(await ask(spec, cmp('lte', n('a'), plus(plus('b', 'k'), plus('k', 'k'))))).toMatch(NEVER)
	})

	it('清單的筆數和 `fixed` 比', async () => {
		const log = noun('log', { type: 'list', fields: [field('x', BOOL)] }, { initial: [], ...SYSTEM })
		const spec = [log, noun('k', NATURAL, { outside: 'fixed', ...SYSTEM }), ...does('put', { log: { edit: { add: [{ record: { x: FALSE } }] } } })]
		expect(await ask(spec, cmp('lte', { op: 'count', list: 'log', as: 'r' }, n('k')))).toMatch(/^fails/u)
		expect(await ask(spec, cmp('lte', { op: 'count', list: 'log', as: 'r' }, plus('k', 30)))).toMatch(NEVER)
	})

	it('一組被擋下來、另一組碰不到門檻也沒被擋：沒被擋的那一組不算', async () => {
		// `k` 是 0 時最多加到 2，碰不到 `k + 5`，也沒有被限定擋過；`k` 是 1 以上時一直加。
		const spec = (most: number) => [number('a', 0), noun('k', { type: 'integer', min: '0', max: '1' }, { outside: 'fixed', ...SYSTEM }), ...does('inc', { a: plus('a', 1) }, { when: { op: 'any', args: [all(cmp('eq', n('k'), int(0)), cmp('lt', n('a'), int(2))), all(cmp('eq', n('k'), int(1)), cmp('lt', n('a'), int(most)))] } })]
		expect(await ask(spec(6), cmp('lte', n('a'), plus('k', 5)))).toBe('holds')
		expect(await ask(spec(7), cmp('lte', n('a'), plus('k', 5)))).toMatch(/^fails/u)
	})
})

describe('調整清單的順序，原因和位置不變（17 §5.6）', () => {
	it('操作、結果、Rule 和參數反過來', async () => {
		const spec = [number('a', 0), number('b', 0), flag('on'), param('p'), param('q'), ...does('inc', { a: plus('a', 2), b: plus('b', 1) }), ...does('go', { on: TRUE }, { params: ['p', 'q'], when: all(cmp('gt', n('p'), int(50)), cmp('gt', n('q'), plus(cmp('mul', n('p'), n('p')), 10))) })]
		const claims = { c: invariant(cmp('lte', n('a'), plus('b', 5))), d: invariant(not(yes(n('on')))) }
		const reversed = spec.map(item => (item as { kind: string }).kind === 'operation' && (item as unknown as { data: Json }).data.params ? { ...item, data: { ...(item as unknown as { data: Json }).data, params: [...(item as unknown as { data: { params: unknown[] } }).data.params].reverse() } } as unknown as SemanticOperation : item)
		const order = ['noun', 'operation', 'rule']
		const back = [...reversed].reverse().sort((left, right) => order.indexOf((left as { kind: string }).kind) - order.indexOf((right as { kind: string }).kind))
		const [one, other] = [await claimSpace(cleanup, spec, claims), await claimSpace(cleanup, back, claims)]
		for (const key of Object.keys(claims)) {
			expect(one.ask(key)).toMatch(/^undecided threshold_not_reached/u)
			expect(other.ask(key)).toBe(one.ask(key))
		}
	})
})

describe('狀態數不多於 prototype（計畫 §3.3「時間和狀態數的上限」）', () => {
	it.each([['confirmedwithincapacity', 5, 300], ['confirmedwithincapacity', 9, 7136], ['cancelledstaysout', 8, 29297]] as const)('候補名單 %s，%d 人：最多 %d 個狀態', async (key, rows, most) => {
		const { waitlist } = await import(`${PROTOTYPE}/engine/examples.mjs` as string) as { waitlist: readonly Item[] }
		const { operations, claims } = operationsOf(waitlist, [])
		const kept = Object.fromEntries(Object.entries(claims).filter(([, claim]) => (claim as Json).kind !== 'eventually').map(([name, claim]) => [name.toLowerCase(), claim]))
		const space = await claimSpace(cleanup, operations, kept)
		const answer = space.answer(key, { rows, maxTime: rows === 5 ? 10_000 : 60_000 })
		expect(answer.status).toBe('holds')
		expect(Math.max(...answer.rows.values())).toBe(rows)
		expect(answer.states).toBeLessThanOrEqual(most)
	})
})
