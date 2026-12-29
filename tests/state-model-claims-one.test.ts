import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { all, any, claimSpace, does, FALSE, flag, happens, n, not, number, plus, TRUE } from './support/state-claim'
import { cmp, int, type Json, yes } from './support/state-model'

// 每一種主體放一個，走過每一個狀態（17 §2、§5〔共識：D501、D555〕）。答案照 17 章手推。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const at = (operations: Parameters<typeof claimSpace>[1], claims: Json) => claimSpace(cleanup, operations, claims)

describe('四種主張', () => {
	it('整個系統一份的資料：成立、不成立和走法', async () => {
		const space = await at([
			flag('open'), flag('shut'),
			...does('unlock', { open: TRUE }), ...does('lock', { open: FALSE, shut: TRUE }, { when: yes(n('open')) }),
		], {
			never: { kind: 'invariant', assert: not(all(yes(n('open')), yes(n('shut')))) },
			fine: { kind: 'invariant', assert: any(not(yes(n('open'))), any(yes(n('open')))) },
			reach: { kind: 'reachability', assert: yes(n('shut')) },
			both: { kind: 'reachability', assert: all(yes(n('open')), yes(n('shut'))) },
			back: { kind: 'recoverability', when: yes(n('shut')), assert: not(yes(n('shut'))) },
			again: { kind: 'recoverability', assert: yes(n('open')) },
			twice: { kind: 'absence', after: happens('lock', 'done'), never: happens('lock', 'done') },
			until: { kind: 'absence', after: happens('lock', 'done'), until: happens('unlock'), never: happens('lock', 'done') },
		})
		expect(space.ask('never')).toBe('fails unlock:done lock:done unlock:done')
		expect(space.ask('fine')).toBe('holds')
		expect(space.limits('fine')).toEqual([])
		expect(space.ask('reach')).toBe('holds unlock:done lock:done')
		expect(space.ask('both')).toBe('holds unlock:done lock:done unlock:done')
		expect(space.ask('back')).toBe('fails unlock:done lock:done')
		expect(space.ask('again')).toBe('holds')
		expect(space.ask('twice')).toBe('fails unlock:done lock:done unlock:done lock:done')
		expect(space.ask('until')).toBe('holds')
	})

	it('會變的整數', async () => {
		const space = await at([number('a', 0), number('b', 1), ...does('add', { a: plus('a', 1), b: plus('b', 1) }), number('c', 0), ...does('inc', { c: plus('c', 1) }), ...does('some', { c: plus('c', 1) }, { when: cmp('lt', n('c'), int(3)) }), number('d', 0), ...does('few', { d: plus('d', 1) }, { when: cmp('lt', n('d'), int(3)) })], {
			less: { kind: 'invariant', assert: cmp('lt', n('a'), n('b')) },
			five: { kind: 'invariant', assert: cmp('lte', n('c'), int(5)) },
			three: { kind: 'invariant', assert: cmp('lte', n('d'), int(3)) },
		})
		expect([space.ask('less'), space.ask('five'), space.ask('three')]).toEqual([
			'undecided threshold_not_reached(a b assert#0)',
			`fails ${Array.from({ length: 6 }, () => 'inc:done').join(' ')}`,
			'holds',
		])
	})
})
