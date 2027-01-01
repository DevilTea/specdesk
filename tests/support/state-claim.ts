import { UNKNOWN_VALUE } from 'bedrock/expression'

import type { SemanticOperation } from '../../src/platform/semantic/batch'
import { checkClaim, type ClaimAnswer, type ClaimCheckOptions, type Limit, type Trace } from '../../src/platform/semantic/state-model/check-claim'
import { constructsUsed } from '../../src/platform/semantic/state-model/constructs'
import type { Reason } from '../../src/platform/semantic/state-model/reasons'
import { cmp, effect, failure, int, type Json, lit, noun, operation, outcome, predicated } from './state-model'
import { relevanceSpace, type RelevanceSpace } from './state-relevance'
import { shown } from './state-step'

// 「走狀態」（17 §2、§5）的測試共用的：建一份規格，一條主張的答案寫成一段文字。

export type ClaimSpace = RelevanceSpace & Readonly<{
	answer: (claim?: string, options?: ClaimCheckOptions) => ClaimAnswer
	/**
	 * 成立：`holds`，前提碰不到時加 `(premise)`；不成立：`fails`，附走法 `fails add(q=1) add`；沒有查完：`undecided` 和原因，`代碼(位置)`。
	 * 走得到（`reachability`）也附走法。
	 */
	ask: (claim?: string, options?: ClaimCheckOptions) => string
	limits: (claim?: string, options?: ClaimCheckOptions) => readonly string[]
}>

export async function claimSpace(cleanup: string[], operations: readonly SemanticOperation[], claims: Json): Promise<ClaimSpace> {
	const space = await relevanceSpace(cleanup, operations, claims)
	const { world, id, claim, names } = space
	const name = (item: string) => names([item])[0]!
	const outcomes = new Map(world.operations().flatMap(item => item.outcomes.map(own => [own.id, own.key])))
	const events = new Map(world.resources.filter(item => item.kind === 'lifecycle').flatMap(item => [...world.lifecycle(item.id)!.model!.publicEvents].map(([event, own]) => [event, (own as { key?: string }).key ?? event])))
	const answer: ClaimSpace['answer'] = (key, options = {}) => {
		const own = claim(key)
		// 沒有對照過的寫法另外測；這裡全部當成對照過。
		return checkClaim(world, own, id('claims'), { compared: new Set(constructsUsed(world, space.relevant(key), own, id('claims')).keys()), maxTime: 60_000, ...options })
	}
	const place = (item: string) => item.split('/').map(part => world.fieldOf(part)?.key ?? name(part)).join('.')
	const because = (reasons: readonly Reason[]) => [...new Set(reasons.map(({ code, operation: by, outcome: result, noun: about, nouns = [], lifecycle, lifecycles = [], event, detail, comparison }) => {
		const at = [by && name(by), result && outcomes.get(result), lifecycle && name(lifecycle), event && events.get(event), ...new Set([...about === undefined ? [] : [about], ...nouns, ...lifecycles].map(place)), detail, comparison].filter(item => item !== undefined)
		return `${code}${at.length > 0 ? `(${at.join(' ')})` : ''}`
	}))].sort().join(', ')
	const values = (map: ReadonlyMap<string, unknown>) => [...map].map(([own, value]) => `${name(own)}=${value === UNKNOWN_VALUE ? '?' : shown(world.noun(own)!.type!, value)}`)
	const path = ({ steps }: Trace) => steps.map(({ label }) => {
		switch (label.kind) {
			case 'call': {
				const given = values(label.params)
				const picked = values(label.picked)
				return `${name(label.operation)}${given.length + picked.length > 0 ? `(${[...given, ...picked].join(' ')})` : ''}:${outcomes.get(label.outcome!)}`
			}
			case 'event': return events.get(label.event)!
			case 'free': return values(new Map([[label.noun, label.value]])).join('')
			default: return '.'
		}
	}).join(' ')
	const limit = (item: Limit) => item.kind === 'rows' ? `${name(item.noun)}<=${item.most}` : item.kind === 'subjects' ? `${name(item.subject)}<=${item.most}` : item.kind === 'number' ? `${place(item.place)} capped` : item.kind === 'names_apart' ? `names_apart ${item.nouns.map(place).sort().join(' ')}` : `${item.kind} ${'operation' in item && item.operation ? `${name(item.operation)}.` : ''}${name(item.noun)}`
	return {
		...space,
		answer,
		ask: (key, options) => {
			const found = answer(key, options)
			if (found.status === 'undecided') return `undecided ${because(found.reasons)}`
			return [found.status, found.vacuous && `(${found.vacuous})`, found.trace && path(found.trace)].filter(item => item !== undefined && item !== '').join(' ')
		},
		limits: (key, options) => {
			const found = answer(key, options)
			if (found.status !== 'holds') throw new Error(`Not holding: ${found.status}`)
			return found.limits.map(limit).sort()
		},
	}
}

// ---- 短的寫法 ----
export const NUMBER = { type: 'integer' }
export const NATURAL = { type: 'integer', min: '0' }
export const BOOL = { type: 'boolean' }
export const SYSTEM = { per: 'system' }
export const n = (key: string): Json => ({ noun: key })
export const number = (key: string, initial: number, extra: Json = SYSTEM) => noun(key, NUMBER, { initial: String(initial), ...extra })
export const flag = (key: string, initial = false, extra: Json = SYSTEM) => noun(key, BOOL, { initial, ...extra })
export const TRUE = lit('boolean', true)
export const FALSE = lit('boolean', false)
export const all = (...args: readonly unknown[]): Json => ({ op: 'all', args })
export const any = (...args: readonly unknown[]): Json => ({ op: 'any', args })
export const not = (arg: unknown): Json => ({ op: 'not', args: [arg] })
export const plus = (left: unknown, right: unknown): Json => cmp('add', typeof left === 'string' ? n(left) : left, typeof right === 'number' ? int(right) : typeof right === 'string' ? n(right) : right)
export const happens = (operationId: string, result?: string, by?: Json): Json => ({ happens: { operationId, ...(result === undefined ? {} : { outcome: result }), ...(by ? { with: by } : {}) } })

/** 一個成功結果 `done` 的操作：改列出的名詞；`when` 是條件，不成立時回 `refused`。 */
export const does = (key: string, set: Json, { params = [], when, extra = {} }: Readonly<{ params?: readonly string[]; when?: Json; extra?: Json }> = {}): readonly SemanticOperation[] => [
	operation(key, [...(when ? [failure('refused')] : []), outcome('done', { changes: Object.keys(set), ...extra })], params),
	...(Object.keys(set).length === 0 ? [] : [effect(`tmp:${key}Effect`, key, 'done', set)]),
	...(when ? [predicated('condition', `tmp:${key}Check`, key, 'refused', when)] : []),
]
