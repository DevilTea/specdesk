import type { SemanticOperation } from '../../src/platform/semantic/batch'
import type { Rng } from './random-spec'
import { does, flag, n, SYSTEM, TRUE } from './state-claim'
import { type Json, noun, TEXT, yes } from './state-model'

/**
 * 隨機的小規格：挑的（或傳進來的）值存進一個名詞，再一個一個往下存，每一個的型別寬窄不同（17 §1.5）。`lossy` 是照型別算，走得到放不下的那一次，之後什麼都不知道，主張不能成立。
 * 和引擎的程式沒有共用。
 */
type Range = Readonly<{ min: number; max: number }>
export type RangeSpec = Readonly<{ operations: readonly SemanticOperation[]; claims: readonly Readonly<{ json: Json; lossy: boolean }>[] }>

const within = (value: number, { min, max }: Range): boolean => value >= min && value <= max

export function randomRanges({ pick, n: roll, chance }: Rng): RangeSpec {
	const text = chance(0.3)
	/** 整數是上下限；文字是最少一個字、最多 `max` 個字，值是字數。 */
	const range = (): Range => text ? { min: 1, max: pick([3, 6, 30, 40]) } : { min: pick([-Infinity, 0, 0, 1, 3, 4]), max: pick([Infinity, Infinity, Infinity, 9, 30, 5_000_000]) }
	const typeOf = ({ min, max }: Range): Json => text ? { ...TEXT, maxLength: max } : { type: 'integer', ...Number.isFinite(min) ? { min: String(min) } : {}, ...Number.isFinite(max) ? { max: String(max) } : {} }
	const start = text ? 'ab' : '5'
	const from = range()
	const length = 1 + roll(3)
	const places = Array.from({ length }, (_, at) => ({ key: `k${at}`, range: range(), gate: pick(['none', 'none', 'none', 'open', 'shut'] as const) }))
	const way = pick(['fresh', 'fresh', 'fresh', 'picked', 'given'] as const)
	const gate = (kind: 'none' | 'open' | 'shut'): Json => kind === 'none' ? {} : { when: yes(n(kind)) }
	const operations: SemanticOperation[] = [
		noun('a', typeOf(from)), flag('open'), flag('shut'), flag('never'), ...does('unlock', { open: TRUE }), ...does('shutter', { shut: TRUE }, { when: yes(n('never')) }), ...does('nothing', { never: n('never') }),
		...places.map(({ key, range: own }) => noun(key, typeOf(own), { initial: start, ...SYSTEM })),
	]
	for (const [at, { key, gate: kind }] of places.entries()) operations.push(...does(`to${key}`, {
		[key]: at === 0 ? n('a') : n(`k${at - 1}`),
	}, { ...gate(kind), ...at > 0 ? {} : way === 'given' ? { params: ['a'] } : { extra: { choices: [{ noun: 'tmp:a', ...way === 'fresh' ? { fresh: true } : {} }] } } }))

	// ---- 照型別算 ----
	const CANDIDATES = text ? Array.from({ length: 41 }, (_, at) => at) : [...Array.from({ length: 45 }, (_, at) => at - 5), 4_999_999, 5_000_000, 5_000_001, 9_000_000]
	let values = CANDIDATES.filter(value => within(value, from))
	let lossy = false
	const claims = places.map(({ key, range: own, gate: kind }) => {
		if (kind === 'shut') values = []
		lossy ||= values.some(value => !within(value, own))
		values = [...values.filter(value => within(value, own)), text ? 2 : 5]
		const present: Json = { op: 'isPresent', args: [n(key)] }
		return { lossy, json: pick([{ kind: 'invariant', assert: present }, { kind: 'absence', after: yes(TRUE), never: { op: 'not', args: [present] } }]) as Json }
	})
	return { operations, claims }
}
