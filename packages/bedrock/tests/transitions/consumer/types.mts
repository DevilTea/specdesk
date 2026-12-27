import type { TransitionClaim, TransitionResult, TransitionStep, TransitionSystem } from 'bedrock/transitions'
import { checkTransitions, createTransitionGraph } from 'bedrock/transitions'

const system: TransitionSystem<number, string> = { starts: [{ state: 0 }], next: state => ({ steps: [{ label: 'up', to: state + 1 }] }), key: String }
const graph = createTransitionGraph(system, { maxStates: 10, stop: () => undefined })
const claim: TransitionClaim<number> = { kind: 'absence', after: state => state === 1, never: () => ({ unknown: ['external'] }), neverAtStart: () => false }
const result: TransitionResult<number, string> = checkTransitions(graph, claim, { limits: ['few values'] })
if (result.status === 'undecided')
	void [result.reasons, result.exhausted, result.possible?.trace.steps[0]?.label]
else
	void [result.vacuous, result.trace?.watchedFrom]
// @ts-expect-error A step that loses the state says why.
const lost: TransitionStep<number, string> = { label: 'x', lost: true }
void lost
// @ts-expect-error Doubts need at least one reason.
const doubtful: TransitionStep<number, string> = { label: 'x', to: 1, doubts: [] }
void doubtful
// @ts-expect-error `eventually` is not supported yet.
void checkTransitions(graph, { kind: 'eventually', assert: () => true })
// @ts-expect-error An absence claim says what must never happen.
void checkTransitions(graph, { kind: 'absence', after: () => true })
// @ts-expect-error What must never happen at the starting moment cannot be left out.
void checkTransitions(graph, { kind: 'absence', after: () => true, never: () => false })
