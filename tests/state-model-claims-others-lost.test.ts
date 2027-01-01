import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SemanticOperation } from '../src/platform/semantic/batch'
import { claimSpace, FALSE, flag, n, plus, SYSTEM, TRUE } from './support/state-claim'
import { cmp, effect, failure, int, type Json, lamp, lifecycle, lit, noun, operation, outcome, predicated, TEXT, yes } from './support/state-model'

// 別的主體走得到「不知道會變成什麼」的一步（17 §5.1「要放幾個主體」、§5.6）：那一步之後主張說的那一個也不知道了，「走不到」「回不去」不是確定的。答案照 17 章手推。

vi.setConfig({ testTimeout: 60_000 })
const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

const CAR = { per: { lifecycleId: 'tmp:car' } }
const car = lifecycle('car', { kind: 'fsm', id: 'car', initial: 'idle', states: { idle: { on: { drive: 'idle', park: 'off' } }, off: {} } })
const on = (event: string) => ({ events: [{ lifecycleId: 'tmp:car', event, whenUnavailable: 'refused' }] })
const km = (type: Json) => noun('km', type, { initial: '0', ...CAR })
const LIMITED = { type: 'integer', min: '0', max: '2' }
const ENDLESS = { type: 'integer', min: '0' }
const cars = (type: Json, more: readonly SemanticOperation[] = []): readonly SemanticOperation[] => [
	car, km(type), operation('drive', [failure('refused'), outcome('done', { changes: ['km'], ...on('drive') })]), effect('tmp:driveEffect', 'drive', 'done', { km: plus('km', 1) }),
	operation('park', [failure('refused'), outcome('done', on('park'))]), ...more,
]
const at = (...states: readonly string[]): Json => ({ state: { lifecycleId: 'tmp:car' }, in: states })
const BACK: Json = { kind: 'recoverability', when: at('off'), assert: at('idle') }
const ask = async (spec: readonly SemanticOperation[], claim: Json) => (await claimSpace(cleanup, spec, { c: claim })).ask()

describe('回不去', () => {
	it('別的那一台開第三次會超出：沒有查完，標明是別的主體', async () => {
		expect(await ask(cars(LIMITED), BACK)).toBe('undecided value_out_of_type(drive done km other_subject)')
	})

	it('沒有上限、或條件先擋掉時是確定的', async () => {
		expect(await ask(cars(ENDLESS), BACK)).toBe('fails park:done')
		const guarded = [...cars(LIMITED), predicated('condition', 'tmp:driveCheck', 'drive', 'refused', cmp('lt', n('km'), int(2)))]
		expect(await ask(guarded, BACK)).toBe('fails park:done')
	})

	it('用名詞指出來的主體也一樣', async () => {
		const OWN = { per: { nounId: 'tmp:acc' } }
		const spec = (type: Json) => [
			noun('acc', TEXT), flag('closed', false, OWN), noun('tries', type, { initial: '0', ...OWN }),
			operation('close', [outcome('done', { changes: ['closed'] })], ['acc']), effect('tmp:closeEffect', 'close', 'done', { closed: TRUE }),
			operation('try', [failure('refused'), outcome('done', { changes: ['tries', 'closed'] })], ['acc']), effect('tmp:tryEffect', 'try', 'done', { tries: plus('tries', 1), closed: FALSE }),
			predicated('condition', 'tmp:tryCheck', 'try', 'refused', { op: 'not', args: [yes(n('closed'))] }),
		]
		const claim: Json = { kind: 'recoverability', when: yes(n('closed')), assert: { op: 'not', args: [yes(n('closed'))] } }
		expect(await ask(spec(LIMITED), claim)).toBe('undecided value_out_of_type(try done tries other_subject)')
		expect(await ask(spec(ENDLESS), claim)).toMatch(/^fails close\(acc=\S+\):done$/u)
	})

	it('走得到的路照樣算成立', async () => {
		const spec = [lamp('lamp', SYSTEM), ...cars(LIMITED), operation('press', [failure('stuck'), outcome('done', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOff', whenUnavailable: 'stuck' }] })]), operation('light', [failure('stuck'), outcome('done', { events: [{ lifecycleId: 'tmp:lamp', event: 'turnOn', whenUnavailable: 'stuck' }] })])]
		expect(await ask(spec, { kind: 'recoverability', assert: { state: { lifecycleId: 'tmp:lamp' }, in: ['off'] } })).toMatch(/^holds/u)
	})
})

it('走不到：只有叫某個名字的那一個會超出時，也不是確定的', async () => {
	const OWN = { per: { nounId: 'tmp:acc' } }
	const admin = cmp('eq', n('acc'), lit('text', 'admin'))
	const spec = (type: Json, when: Json = admin) => [
		noun('acc', TEXT), flag('open', false, OWN), noun('tries', type, { initial: '0', ...OWN }),
		operation('try', [failure('refused'), outcome('done', { changes: ['tries'] })], ['acc']), effect('tmp:tryEffect', 'try', 'done', { tries: plus('tries', 1) }),
		predicated('condition', 'tmp:tryCheck', 'try', 'refused', when),
		operation('unlock', [failure('refused'), outcome('done', { changes: ['open'] })], ['acc']), effect('tmp:unlockEffect', 'unlock', 'done', { open: TRUE }),
		predicated('condition', 'tmp:unlockCheck', 'unlock', 'refused', cmp('eq', n('acc'), lit('text', 'admin'))),
	]
	const claim: Json = { kind: 'reachability', assert: { op: 'all', args: [yes(n('open')), cmp('gte', n('tries'), int(0))] } }
	expect(await ask(spec(LIMITED), claim)).toBe('undecided value_out_of_type(try done tries other_subject)')
	expect(await ask(spec(LIMITED, { op: 'all', args: [admin, cmp('lt', n('tries'), int(2))] }), claim)).toMatch(/^fails/u)
	// 叫 admin 的那一個沒有走完，也不說確定。
	expect(await ask(spec(ENDLESS), claim)).toMatch(/^undecided not_found_in_range\(try done/u)
})
