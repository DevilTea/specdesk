import type { SemanticOperation } from '../../src/platform/semantic/batch'
import type { Rng } from './random-spec'
import { all, does, FALSE, flag, n, not, TRUE } from './state-claim'
import { cmp, int, type Json, lit, noun, TEXT, yes } from './state-model'

/**
 * 隨機的小規格：每個帳號只改自己的資料，別的帳號做的事看不到，除了走到「不知道會變成什麼」（17 §5.1「要放幾個主體」）。有的操作只有叫 `A` 的做得到。附一支窮舉，和引擎的程式沒有共用。
 */
type State = Readonly<{ p: number; f: boolean; k: number }>
type Test = Readonly<{ json: Json; holds: (state: State, name: string) => boolean }>
type Op = Readonly<{ key: string; when: readonly Test[]; p?: number; f?: boolean; k?: 'more' | 'zero' }>
/** `relevant` 是引擎算出來和這條主張有關的操作：無關的不看（17 §6）。 */
export type AloneVerdict = Readonly<{ wrong: boolean; lost: boolean }>
export type AloneSpec = Readonly<{ operations: readonly SemanticOperation[]; claims: readonly Readonly<{ kind: string; json: Json; verdict: (relevant: readonly string[]) => AloneVerdict }>[] }>

/** `k` 沒有上限時看到這裡：條件最多和 3 比，再多都一樣。 */
const SAME = 5

export function randomAlone({ pick, n: roll, chance }: Rng): AloneSpec {
	const most = pick([1, 2, 3, undefined])
	const named = chance(0.3)
	const atom = (): Test => {
		const at = roll(3)
		switch (roll(named ? 5 : 4)) {
			case 0: return { json: yes(n('g')), holds: ({ f }) => f }
			case 1: return { json: not(yes(n('g'))), holds: ({ f }) => !f }
			case 2: return { json: cmp('lt', n('k'), int(at + 1)), holds: ({ k }) => k < at + 1 }
			case 3: return { json: cmp('eq', n('p'), int(at)), holds: ({ p }) => p === at }
			default: return { json: cmp('eq', n('acc'), lit('text', 'A')), holds: (_, name) => name === 'A' }
		}
	}
	const ops: Op[] = Array.from({ length: 2 + roll(3) }, (_, at) => ({
		key: `op${at}`, when: Array.from({ length: roll(3) }, atom), ...chance(0.6) ? { p: roll(3) } : {}, ...chance(0.4) ? { f: chance(0.6) } : {}, ...chance(0.5) ? { k: chance(0.8) ? 'more' : 'zero' } as const : {},
	}))
	// 寫了 `per` 的名詞都要有操作改到（17 §1.1）。
	ops.push({ key: 'rest', when: [{ json: cmp('eq', n('p'), int(2)), holds: ({ p }) => p === 2 }, { json: yes(n('g')), holds: ({ f }) => f }], p: 2, f: true, k: 'zero' })
	const OWN = { per: { nounId: 'tmp:acc' } }
	const operations = [
		noun('acc', TEXT), noun('p', { type: 'integer', min: '0', max: '2' }, { initial: '0', ...OWN }), flag('g', false, OWN), noun('k', { type: 'integer', min: '0', ...most === undefined ? {} : { max: String(most) } }, { initial: '0', ...OWN }),
		...ops.flatMap(({ key, when, p, f, k }) => does(key, { ...p === undefined ? {} : { p: int(p) }, ...f === undefined ? {} : { g: f ? TRUE : FALSE }, ...k === undefined ? {} : { k: k === 'zero' ? int(0) : cmp('add', n('k'), int(1)) } }, { params: ['acc'], ...when.length > 0 ? { when: all(...when.map(item => item.json)) } : {} })),
	]

	// ---- 窮舉 ----
	const step = (state: State, op: Op, name: string): State | 'lost' | undefined => {
		if (!op.when.every(item => item.holds(state, name))) return undefined
		const k = op.k === 'more' ? state.k + 1 : op.k === 'zero' ? 0 : state.k
		if (most !== undefined && k > most) return 'lost'
		return { p: op.p ?? state.p, f: op.f ?? state.f, k: Math.min(k, SAME) }
	}
	const walk = (from: State, name: string, used: readonly Op[]) => {
		const states = [from]
		let lost = false
		for (let at = 0; at < states.length; at++) for (const op of used) {
			const to = step(states[at]!, op, name)
			if (to === 'lost') lost = true
			else if (to && !states.some(item => item.p === to.p && item.f === to.f && item.k === to.k)) states.push(to)
		}
		return { states, lost }
	}
	const START: State = { p: 0, f: false, k: 0 }
	const own = (): Test => {
		const at = roll(3)
		return pick<Test>([{ json: cmp('eq', n('p'), int(at)), holds: ({ p }) => p === at }, { json: yes(n('g')), holds: ({ f }) => f }, { json: not(yes(n('g'))), holds: ({ f }) => !f }, { json: all(cmp('eq', n('p'), int(at)), yes(n('g'))), holds: ({ p, f }) => p === at && f }])
	}
	const claims = Array.from({ length: 4 }, () => {
		const [kind, goal, when] = [pick(['recoverability', 'recoverability', 'reachability']), own(), chance(0.7) ? own() : undefined]
		const json: Json = { kind, assert: goal.json, ...kind === 'recoverability' && when ? { when: when.json } : {} }
		const verdict = (relevant: readonly string[]): AloneVerdict => {
			const used = ops.filter(op => relevant.includes(op.key))
			const names = (named ? ['A', 'x'] : ['x']).map(name => ({ name, ...walk(START, name, used) }))
			const meets = (from: State, name: string) => walk(from, name, used).states.some(state => goal.holds(state, name))
			const wrong = names.some(({ name, states }) => kind === 'reachability' ? !meets(START, name) : states.some(state => (when?.holds(state, name) ?? true) && !meets(state, name)))
			return { wrong, lost: names.some(item => item.lost) }
		}
		return { kind, json, verdict }
	})
	return { operations, claims }
}
