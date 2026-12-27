import type { TransitionBudget, TransitionCheckOptions, TransitionClaim, TransitionReasons, TransitionResult, TransitionStep, TransitionTruth } from './types'
import { describe, expect, it, vi } from 'vitest'
import { checkTransitions } from './check'
import { createTransitionGraph } from './graph'

// 期待的答案照 docs/rfc/domains/17-state-model.md §2、§5.3 和 D570 手推，不是照實作抄的。

/** `a>b` 確定；`a>b?why` 可能；`a>?why` 不知道會變成什麼；`a>...?why` 還有沒列出來的走法。label 就是整段文字。 */
interface Drawn { readonly starts: readonly string[], readonly moves: readonly string[], readonly budget?: TransitionBudget }

function draw({ starts, moves, budget }: Drawn) {
	const why = (text: string | undefined): { doubts?: TransitionReasons } => text === undefined ? {} : { doubts: text.split('+') as unknown as TransitionReasons }
	const steps = new Map<string, TransitionStep<string, string>[]>()
	const omitted = new Map<string, TransitionReasons>()
	for (const label of moves) {
		const [from, rest] = label.split('>') as [string, string]
		const [to, doubt] = rest.split('?') as [string, string | undefined]
		if (to === '...')
			omitted.set(from, [doubt!])
		else
			steps.set(from, [...steps.get(from) ?? [], to === '' ? { label, lost: true, doubts: why(doubt).doubts! } : { label, to, ...why(doubt) }])
	}
	return createTransitionGraph<string, string>({
		starts: starts.map((start) => {
			const [state, doubt] = start.split('?') as [string, string | undefined]
			return { state, ...why(doubt) }
		}),
		next: state => ({ steps: steps.get(state) ?? [], ...(omitted.has(state) ? { omitted: omitted.get(state)! } : {}) }),
		key: state => state,
	}, budget)
}

/** 在列出的狀態成立；`x?why` 是不知道。其他都不成立。 */
function at(...states: string[]) {
	const truths = new Map<string, TransitionTruth>(states.map((state) => {
		const [name, why] = state.split('?') as [string, string | undefined]
		return [name, why === undefined ? true : { unknown: [why] }]
	}))
	return (state: string): TransitionTruth => truths.get(state) ?? false
}
function not(condition: (state: string) => TransitionTruth) {
	return (state: string): TransitionTruth => {
		const truth = condition(state)
		return typeof truth === 'boolean' ? !truth : truth
	}
}

function check(drawn: Drawn, claim: TransitionClaim<string>, options?: TransitionCheckOptions): TransitionResult<string, string> {
	return checkTransitions(draw(drawn), claim, options)
}
/** 走法寫成一行；`absence` 前面加開始看的時刻。 */
function path(result: TransitionResult<string, string>): string | undefined {
	const trace = result.status === 'undecided' ? result.possible?.trace : result.trace
	return trace && `${trace.watchedFrom === undefined ? '' : `@${trace.watchedFrom} `}${[trace.start.state, ...trace.steps.map(step => step.label)].join(' ')}`
}
function line(result: TransitionResult<string, string>): string {
	const parts: (string | undefined)[] = [
		result.status,
		result.status === 'undecided' ? `[${result.reasons.join()}]` : result.vacuous,
		result.status === 'undecided' ? result.exhausted && `(${result.exhausted})` : undefined,
		result.status === 'undecided' ? result.possible?.ends : undefined,
		path(result),
	]
	return parts.filter(Boolean)
		.join(' ')
}

const chain: Drawn = { starts: ['a'], moves: ['a>b', 'b>c', 'a>c', 'c>a'] }

describe('invariant', () => {
	it('holds when every reachable moment satisfies it', () => {
		const result = check(chain, { kind: 'invariant', assert: at('a', 'b', 'c') })
		expect(line(result))
			.toBe('holds')
		expect([result.states, result.edges, result.losses, result.omitted])
			.toEqual([3, 4, [], []])
	})

	it('gives the shortest certain counterexample, including the start itself', () => {
		expect(line(check(chain, { kind: 'invariant', assert: at('a', 'b') })))
			.toBe('fails a a>c')
		expect(line(check(chain, { kind: 'invariant', assert: at('b') })))
			.toBe('fails a')
	})

	it('prefers a longer certain counterexample over a possible one', () => {
		expect(line(check({ starts: ['a'], moves: ['a>x?maybe', 'a>b', 'b>x'] }, { kind: 'invariant', assert: not(at('x')) })))
			.toBe('fails a a>b b>x')
	})

	it('does not decide on a step, a start or a condition that is not certain', () => {
		const claim: TransitionClaim<string> = { kind: 'invariant', assert: not(at('x')) }
		expect(line(check({ starts: ['a'], moves: ['a>b?maybe', 'b>x'] }, claim)))
			.toBe('undecided [maybe] found a a>b?maybe b>x')
		expect(line(check({ starts: ['a', 'x?guess'], moves: [] }, claim)))
			.toBe('undecided [guess] found x')
		expect(line(check({ starts: ['a'], moves: ['a>b'] }, { kind: 'invariant', assert: at('a', 'b?external') })))
			.toBe('undecided [external] unknown a a>b')
	})

	it('still holds when the uncertain steps cannot break it', () => {
		expect(line(check({ starts: ['a', 'c?guess'], moves: ['a>b?maybe', 'b>a'] }, { kind: 'invariant', assert: at('a', 'b', 'c') })))
			.toBe('holds')
	})

	it('never holds once the state can be lost', () => {
		const result = check({ starts: ['a'], moves: ['a>b', 'b>?range', 'a>c?maybe', 'c>?impossible', 'c>?range'] }, { kind: 'invariant', assert: () => true })
		expect(line(result))
			.toBe('undecided [impossible,maybe,range] lost a a>b b>?range')
		expect(result.losses.map(loss => [loss.doubts, loss.reached, loss.trace.steps.map(step => step.label)]))
			.toEqual([[['range'], 'certainly', ['a>b', 'b>?range']], [['impossible'], 'possibly', ['a>c?maybe', 'c>?impossible']]])
		expect(result.losses[0]!.trace.steps.at(-1))
			.toEqual({ label: 'b>?range', lost: true, doubts: ['range'] })
	})

	it('still fails on a certain counterexample when the state can be lost', () => {
		expect(line(check({ starts: ['a'], moves: ['a>?range', 'a>x'] }, { kind: 'invariant', assert: not(at('x')) })))
			.toBe('fails a a>x')
	})

	it('keeps the first certain counterexample when several starts have one', () => {
		expect(line(check({ starts: ['x', 'y'], moves: [] }, { kind: 'invariant', assert: () => false })))
			.toBe('fails x')
	})

	it('names why an unknown condition was only possibly reached', () => {
		expect(line(check({ starts: ['a'], moves: ['a>b?maybe'] }, { kind: 'invariant', assert: at('a', 'b?external') })))
			.toBe('undecided [external,maybe] unknown a a>b?maybe')
	})

	it('asks only from the moment the subject exists', () => {
		const drawn: Drawn = { starts: ['a'], moves: ['a>b'] }
		expect(line(check(drawn, { kind: 'invariant', applies: state => state === 'b', assert: at('b') })))
			.toBe('holds')
		expect(line(check(drawn, { kind: 'invariant', applies: () => false, assert: () => false })))
			.toBe('holds subject')
	})

	it('reports the moves the scope left out without giving up', () => {
		const result = check({ starts: ['a'], moves: ['a>b', 'b>...?full'] }, { kind: 'invariant', assert: () => true }, { limits: ['few values'] })
		expect([line(result), result.omitted])
			.toEqual(['holds', ['full']])
		expect(check({ starts: ['a'], moves: ['a>b', 'a>...?rows', 'b>...?numbers'] }, { kind: 'invariant', assert: () => true }).omitted)
			.toEqual(['numbers', 'rows'])
	})
})

describe('reachability', () => {
	it('holds only with a certain path to a certain moment', () => {
		expect(line(check(chain, { kind: 'reachability', assert: at('c') })))
			.toBe('holds a a>c')
		expect(line(check({ starts: ['a'], moves: ['a>b?maybe'] }, { kind: 'reachability', assert: at('b') })))
			.toBe('undecided [maybe] found a a>b?maybe')
		expect(line(check({ starts: ['a'], moves: [] }, { kind: 'reachability', assert: at('a?external') })))
			.toBe('undecided [external] unknown a')
	})

	it('says unreachable only when everything was looked at', () => {
		const claim: TransitionClaim<string> = { kind: 'reachability', assert: at('x') }
		expect(line(check(chain, claim)))
			.toBe('fails')
		expect(line(check({ starts: ['a'], moves: ['a>...?full'] }, claim, { limits: ['few values'] })))
			.toBe('undecided [few values,full]')
		expect(line(check(chain, claim, { limits: ['few values'] })))
			.toBe('undecided [few values]')
		expect(line(check({ starts: ['a'], moves: ['a>?range'] }, claim)))
			.toBe('undecided [range] lost a a>?range')
		expect(line(check(chain, { ...claim, applies: () => false })))
			.toBe('fails subject')
	})
})

describe('recoverability', () => {
	const home: TransitionClaim<string> = { kind: 'recoverability', assert: at('a') }

	it('needs a certain way back from every moment', () => {
		expect(line(check(chain, home)))
			.toBe('holds')
		expect(line(check({ starts: ['a'], moves: ['a>b', 'b>c'] }, home)))
			.toBe('fails a a>b')
		expect(line(check({ starts: ['a'], moves: ['a>b', 'b>a?maybe'] }, home)))
			.toBe('undecided [maybe] unknown a a>b')
	})

	it('asks only when `when` holds', () => {
		const drawn: Drawn = { starts: ['a'], moves: ['a>b', 'b>c'] }
		expect(line(check(drawn, { ...home, when: at('a') })))
			.toBe('holds')
		expect(line(check(drawn, { ...home, when: at('c') })))
			.toBe('fails a a>b b>c')
		expect(line(check(drawn, { ...home, when: () => false })))
			.toBe('holds premise')
		expect(line(check(drawn, { ...home, applies: () => false })))
			.toBe('holds subject')
	})

	it('holds when `when` is unknown but there is always a way (D570 (4))', () => {
		expect(line(check(chain, { ...home, when: () => ({ unknown: ['external'] }) })))
			.toBe('holds unsure')
		expect(line(check(chain, { ...home, when: at('b', 'c?external') })))
			.toBe('holds')
		expect(line(check({ starts: ['a'], moves: ['a>b'] }, { ...home, when: at('b?external') })))
			.toBe('undecided [external] found a a>b')
	})

	it('does not say there is no way when a move was left out, or the way is unknown', () => {
		const drawn: Drawn = { starts: ['a'], moves: ['a>b'] }
		expect(line(check({ ...drawn, moves: ['a>b', 'b>...?full'] }, home)))
			.toBe('undecided [full] found a a>b')
		expect(line(check(drawn, home, { limits: ['few values'] })))
			.toBe('undecided [few values] found a a>b')
		expect(line(check(drawn, { kind: 'recoverability', assert: at('a', 'b?external') })))
			.toBe('undecided [external] unknown a a>b')
		expect(line(check({ ...drawn, moves: ['a>b', 'b>?range'] }, home)))
			.toBe('undecided [range] unknown a a>b')
	})

	it('does not fail on a dead end that is only possibly reached', () => {
		expect(line(check({ starts: ['a'], moves: ['a>b?maybe'] }, home)))
			.toBe('undecided [maybe] found a a>b?maybe')
	})

	it('is not decided when only the lost state has no way back', () => {
		expect(line(check({ starts: ['a'], moves: ['a>?range'] }, home)))
			.toBe('undecided [range] lost a a>?range')
	})

	it('follows a detour of several uncertain steps, and only names those that can lead there', () => {
		expect(line(check({ starts: ['a'], moves: ['a>b', 'b>c?one', 'c>a?two', 'b>d?elsewhere', 'd>d'] }, { ...home, when: at('b') })))
			.toBe('undecided [one,two] unknown a a>b')
		// `b` 已經有確定的路，後面還有什麼不確定的都不相干；`d` 不在路上，它的步驟也是。
		expect(line(check({ starts: ['a', 'd'], moves: ['a>b?zebra', 'a>c?apple', 'b>home', 'b>c?later', 'c>home', 'd>a?unrelated'] }, { kind: 'recoverability', when: at('a'), assert: at('home') })))
			.toBe('undecided [apple,zebra] unknown a')
	})
})

describe('absence', () => {
	it('starts watching after `after`, and counts the starting moment', () => {
		const drawn: Drawn = { starts: ['a'], moves: ['a>x', 'x>b', 'b>c'] }
		expect(line(check(drawn, { kind: 'absence', after: at('b'), never: at('x') })))
			.toBe('holds')
		expect(line(check(drawn, { kind: 'absence', after: at('b'), never: at('c') })))
			.toBe('fails @2 a a>x x>b b>c')
		expect(line(check(drawn, { kind: 'absence', after: at('b'), never: at('b') })))
			.toBe('fails @2 a a>x x>b')
		expect(line(check(drawn, { kind: 'absence', after: at('b'), never: at('b'), neverAtStart: () => false })))
			.toBe('holds')
	})

	it('stops at `until` before looking at `never` (D570 (5))', () => {
		const drawn: Drawn = { starts: ['a'], moves: ['a>b', 'b>c', 'c>d'] }
		expect(line(check(drawn, { kind: 'absence', after: at('b'), until: at('c'), never: at('c?external', 'd') })))
			.toBe('holds')
		expect(line(check(drawn, { kind: 'absence', after: at('b'), until: at('d'), never: at('c') })))
			.toBe('fails @1 a a>b b>c')
		expect(line(check(drawn, { kind: 'absence', after: at('b'), until: at('c?external'), never: at('d') })))
			.toBe('undecided [external] found @1 a a>b b>c c>d')
	})

	it('follows both ways when `after` is unknown, and does not hold', () => {
		const drawn: Drawn = { starts: ['a'], moves: ['a>b'] }
		const after = at('a?external', 'b?external')
		expect(line(check(drawn, { kind: 'absence', after, never: () => false })))
			.toBe('undecided [external] unknown a')
		expect(line(check(drawn, { kind: 'absence', after, never: at('b') })))
			.toBe('undecided [external] found @0 a a>b')
	})

	it('is vacuous when `after` never happens', () => {
		expect(line(check(chain, { kind: 'absence', after: () => false, never: () => true })))
			.toBe('holds premise')
		expect(line(check(chain, { kind: 'absence', after: () => true, never: () => true, applies: () => false })))
			.toBe('holds subject')
	})

	it('watches the same state separately before and after', () => {
		// `x` 先經過一次還沒開始看，`b` 之後再經過一次才算。
		expect(line(check({ starts: ['x'], moves: ['x>b', 'b>x'] }, { kind: 'absence', after: at('b'), never: at('x') })))
			.toBe('fails @1 x x>b b>x')
		// 兩種模式都走過同一個狀態，狀態和步驟只算一次。
		const { states, edges } = check({ starts: ['x'], moves: ['x>b', 'b>x'] }, { kind: 'absence', after: at('b'), never: () => false })
		expect([states, edges])
			.toEqual([2, 2])
	})

	it('says from which moment it was watching', () => {
		const drawn: Drawn = { starts: ['a'], moves: ['a>b', 'b>c'] }
		// 停過之後要重新開始。
		expect(line(check({ starts: ['a'], moves: ['a>b', 'b>c', 'c>d', 'd>e'] }, { kind: 'absence', after: at('a', 'c'), until: at('b'), never: at('e') })))
			.toBe('fails @2 a a>b b>c c>d d>e')
		// 最後一刻自己也是開始，但是反例是之前就在看的。
		expect(line(check(drawn, { kind: 'absence', after: at('a', 'c'), never: at('c'), neverAtStart: () => false })))
			.toBe('fails @0 a a>b b>c')
		// 之前只是可能在看，最後一刻才確定。
		expect(line(check(drawn, { kind: 'absence', after: at('a?external', 'c'), never: at('c') })))
			.toBe('fails @2 a a>b b>c')
		// 最後一刻可能剛開始，之前那一次看到的不是反例。
		expect(line(check(drawn, { kind: 'absence', after: at('a', 'c?external'), never: () => false, neverAtStart: at('c') })))
			.toBe('undecided [external] found @2 a a>b b>c')
		// 途中看過可能的反例，最後一刻自己開始、當下就成立。
		expect(line(check(drawn, { kind: 'absence', after: at('a?external', 'c'), never: at('b', 'c') })))
			.toBe('fails @2 a a>b b>c')
		// 主體還不存在的時刻不算開始。
		expect(line(check(drawn, { kind: 'absence', applies: state => state !== 'a', after: at('a', 'b'), never: at('c') })))
			.toBe('fails @1 a a>b b>c')
	})

	it('reports an unknown `never` while watching', () => {
		expect(line(check({ starts: ['a'], moves: ['a>b'] }, { kind: 'absence', after: at('a'), never: at('b?external') })))
			.toBe('undecided [external] unknown a a>b')
	})
})

describe('budget', () => {
	const endless = (budget: TransitionBudget) => createTransitionGraph<number, string>({ starts: [{ state: 0 }], next: state => ({ steps: [{ label: '+', to: state + 1 }, { label: '-', to: state - 1, doubts: ['minus'] }] }), key: String }, budget)

	it('is undecided when it runs out, for every claim', () => {
		for (const kind of ['invariant', 'reachability', 'recoverability'] as const) {
			const result = checkTransitions(endless({ maxStates: 10 }), { kind, assert: () => kind !== 'reachability' })
			expect([result.status, result.status === 'undecided' && result.exhausted])
				.toEqual(['undecided', 'states'])
		}
		const { status } = checkTransitions(endless({ maxStates: 10 }), { kind: 'absence', after: () => true, never: () => false })
		expect(status)
			.toBe('undecided')
	})

	it('still gives a certain answer found before that', () => {
		const graph = endless({ maxStates: 10 })
		expect(checkTransitions(graph, { kind: 'invariant', assert: state => state < 5 }))
			.toMatchObject({ status: 'fails', trace: { steps: { length: 5 } } })
		expect(checkTransitions(graph, { kind: 'reachability', assert: state => state === 50 }))
			.toMatchObject({ status: 'undecided', exhausted: 'states' })
		expect(checkTransitions(graph, { kind: 'reachability', assert: state => state === 5 }))
			.toMatchObject({ status: 'holds' })
	})

	it('allows exactly `maxStates` states', () => {
		expect(line(check({ ...chain, budget: { maxStates: 3 } }, { kind: 'invariant', assert: () => true })))
			.toBe('holds')
		expect(line(check({ ...chain, budget: { maxStates: 2 } }, { kind: 'invariant', assert: () => true })))
			.toBe('undecided [] (states)')
	})

	it('stops when the caller says so, and keeps what was lost before that', () => {
		let left = 2
		const drawn: Drawn = { starts: ['a'], moves: ['a>?range', 'a>?choice', 'a>b', 'b>c', 'c>d'], budget: { stop: () => left-- > 0 ? undefined : 'cpu' } }
		expect(line(check(drawn, { kind: 'recoverability', assert: at('a') })))
			.toBe('undecided [choice,range] (cpu) lost a a>?range')
	})
})

describe('graph', () => {
	it('asks for the steps of a state once, however many claims there are', () => {
		const next = vi.fn((state: number) => ({ steps: state < 3 ? [{ label: 'up', to: state + 1 }] : [] }))
		const graph = createTransitionGraph({ starts: [{ state: 0 }], next, key: String })
		checkTransitions(graph, { kind: 'invariant', assert: () => true })
		checkTransitions(graph, { kind: 'recoverability', assert: state => state === 3 })
		expect(next)
			.toHaveBeenCalledTimes(4)
	})

	it('merges states by key and steps that go to the same place for the same reasons', () => {
		const result = check({ starts: ['a', 'a'], moves: ['a>b', 'a>b', 'a>b?x+y', 'a>b?y+x+x'] }, { kind: 'invariant', assert: () => true })
		expect([result.states, result.edges])
			.toEqual([2, 2])
	})

	it('grows beyond its first arrays', () => {
		const graph = createTransitionGraph<number, number>({ starts: [{ state: 0 }], next: state => ({ steps: state < 5000 ? [{ label: state, to: state + 1 }] : [] }), key: String })
		expect(checkTransitions(graph, { kind: 'reachability', assert: state => state === 5000 }))
			.toMatchObject({ status: 'holds', states: 5001, trace: { steps: { length: 5000 } } })
	})

	it('rejects input it could only guess about', () => {
		const claim: TransitionClaim<string> = { kind: 'invariant', assert: () => true }
		expect(() => draw({ starts: [], moves: [] }))
			.toThrow(RangeError)
		expect(() => createTransitionGraph<string, string>({ starts: [{ state: 'a', doubts: [] as unknown as TransitionReasons }], next: () => ({ steps: [] }), key: String }))
			.toThrow('at least one reason')
		expect(() => checkTransitions(createTransitionGraph<string, string>({ starts: [{ state: 'a' }], next: () => ({ steps: [{ label: 'x', lost: true } as unknown as TransitionStep<string, string>] }), key: String }), claim))
			.toThrow('needs doubts')
	})

	it('notices a `next` that changes its answer', () => {
		let asked = 0
		const graph = createTransitionGraph<string, string>({ starts: [{ state: 'a' }], next: () => ({ steps: asked++ === 0 ? [{ label: 'x', to: 'b' }] : [] }), key: String })
		expect(() => checkTransitions(graph, { kind: 'invariant', assert: at('a') }))
			.toThrow('same steps')
	})

	it('lets an error of the caller through', () => {
		expect(() => checkTransitions(createTransitionGraph<string, string>({ starts: [{ state: 'a' }], next: () => {
			throw new Error('mine')
		}, key: String }), { kind: 'invariant', assert: () => true }))
			.toThrow('mine')
	})
})
