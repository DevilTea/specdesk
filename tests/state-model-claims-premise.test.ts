import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { all, any, claimSpace, does, flag, n, not, SYSTEM, TRUE } from './support/state-claim'
import { cmp, effect, failure, field, int, lit, noun, operation, outcome, rule, TEXT, yes } from './support/state-model'

// 只放一個主體就查出成立、只剩前提不確定時，真的放好幾個只是要看前提（17 §5.1「要放幾個主體」）：結論和限定都照只放一個的，也不再多放一個找反例。

/** 走了幾次。 */
const walks = vi.hoisted(() => ({ count: 0 }))
vi.mock('bedrock/transitions', async (original) => {
	const own = await original<typeof import('bedrock/transitions')>()
	return { ...own, createTransitionGraph: (...args: Parameters<typeof own.createTransitionGraph>) => {
		walks.count++
		return own.createTransitionGraph(...args)
	} }
})

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

describe('只剩前提不確定', () => {
	const OWN = { per: { nounId: 'tmp:acc' } }
	const [ok, used, open] = ['ok', 'used', 'open'].map(key => yes(n(key)))
	/** 允許過的帳號才打得開；主張說的那一個自己沒有被允許，所以前提要別的帳號才碰得到。 */
	const spec = [
		noun('acc', TEXT), flag('ok', false, OWN), flag('used', false, OWN), flag('open'), ...does('allow', { ok: TRUE }, { params: ['acc'] }),
		...does('unlock', { open: TRUE }, { params: ['acc'], when: ok! }), ...does('use', { used: TRUE }, { params: ['acc'] }),
	]
	const claim = { kind: 'recoverability', when: all(open, not(ok)), assert: used }

	it('成立，沒有個數的限定，也確定前提碰得到；只多走一次', async () => {
		const space = await claimSpace(cleanup, spec, { c: claim })
		walks.count = 0
		const found = space.answer()
		expect(found).toMatchObject({ status: 'holds', limits: [] })
		expect(found).toHaveProperty('vacuous', undefined)
		expect(walks.count).toBe(2)
	})

	it('前提真的碰不到：結論一樣，另外說明', async () => {
		const space = await claimSpace(cleanup, spec, { c: { ...claim, when: all(open, not(ok), not(open)) } })
		expect(space.answer()).toMatchObject({ status: 'holds', limits: [] })
		expect(space.ask()).toMatch(/^holds \((?:premise|unsure)\)$/u)
	})

	describe('範圍擋下過操作（D586 (3)）', () => {
		const LOG = noun('log', { type: 'list', fields: [field('x', { type: 'integer' })] }, { initial: [], ...SYSTEM })
		/** `mark` 有一條文字條件，做不做得到不知道：`x` 放幾個主體都不會確定成立。 */
		const maybe = [flag('x'), operation('mark', [failure('refused'), outcome('done', { changes: ['x'] })]), rule('tmp:words', { anchors: [{ operationId: 'mark', kind: 'condition', outcome: 'refused' }] }), effect('tmp:markDone', 'mark', 'done', { x: TRUE })]
		const logged = [...spec, ...maybe, LOG, ...does('add', { log: { edit: { add: [{ record: { x: int(1) } }] } } })]
		const any0 = cmp('gte', { op: 'count', list: 'log', as: 'r' }, int(0))
		const never = all(open, not(ok), yes(n('x')), any0)

		it('真的放好幾個時確定成立過：成立，限定照只放一個的', async () => {
			const space = await claimSpace(cleanup, logged, { c: { ...claim, when: all(open, not(ok), any0) } })
			expect(space.ask()).toBe('holds')
			expect(space.limits()).toEqual(['log<=2'])
		})

		it('還是沒有確定成立過：沒有查完', async () => {
			const space = await claimSpace(cleanup, logged, { c: { ...claim, when: never } })
			expect(space.ask('c', { maxStates: 2_000 })).toMatch(/^undecided /u)
		})

		it('別組 `for` 確定成立過，也不蓋掉這一組', async () => {
			const q = noun('q', { type: 'enum', values: ['yes', 'no'] })
			const space = await claimSpace(cleanup, [...logged, q], { c: { ...claim, for: ['q'], when: any(all(cmp('eq', n('q'), lit('enum', 'yes')), not(used)), never) } })
			expect(space.ask('c', { maxStates: 2_000 })).toMatch(/^undecided /u)
		})
	})
})
