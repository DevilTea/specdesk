/* eslint-disable import/no-duplicates -- separate negative imports verify missing legacy exports */
import type { BehaviorAlignment, BehaviorDiff, EventOf, LifecycleAssertion, LifecycleAssertionDiff, LifecycleAssertionReport, LifecycleConfig, LifecycleDiffOptions, ObservableOf, ObservablesOf, Rename, RenameResult, SignalOf, SnapshotPredicate, StateOf, TestPlan, TestPlanImpact, TestPlanImpactOptions, TestPlanOptions } from 'bedrock/lifecycle'
import { analyzeTestPlanImpact, assertValidLifecycle, compareLifecycleAssertions, compareLifecycleBehavior, createLifecycleRuntime, defineLifecycle, generateTestPlan, getDeclaredStates, getInitialState, getObservables, getReachableStateCount, renameLifecycleConfig, verifyLifecycleAssertions } from 'bedrock/lifecycle'
// @ts-expect-error legacy APIs are not exported
import { createMachine } from 'bedrock/lifecycle'
// @ts-expect-error D311 renamed define to defineLifecycle; the old name is not exported
import { define } from 'bedrock/lifecycle'
import { createLifecycleRuntime as createFromVue, defineLifecycle as defineFromVue, useLifecycleRuntime } from 'bedrock/lifecycle/vue'
// @ts-expect-error legacy adapter is not exported
import { useMachine } from 'bedrock/lifecycle/vue'
// @ts-expect-error D311 renamed useRuntime to useLifecycleRuntime; the old name is not exported
import { useRuntime } from 'bedrock/lifecycle/vue'

const leaf = {
	kind: 'fsm',
	id: 'task',
	initial: 'idle',
	states: { idle: { on: { run: 'done' } }, done: { type: 'final' } },
	emits: { finished: { target: 'done' } },
} as const satisfies LifecycleConfig

const config = {
	kind: 'composition',
	id: 'app',
	defs: {
		leaf,
		// 本地的 leaf 遮蔽外層的 leaf；shared 在它自己宣告的位置解析。
		shared: { kind: 'composition', id: 'shared', members: { task: 'leaf' } },
		inner: {
			kind: 'composition',
			id: 'inner',
			defs: { leaf: { kind: 'fsm', id: 'local', initial: 'ready', states: { ready: { on: { run: 'ready' } } } } },
			members: { local: 'leaf', shared: 'shared' },
			events: { run: [{ member: 'local', event: 'run' }] },
		},
	},
	members: { primary: 'inner' },
	events: { run: [{ member: 'primary', event: 'run' }] },
} as const satisfies LifecycleConfig
const definition = defineFromVue(config)
assertValidLifecycle(definition)
const runtime = createLifecycleRuntime(definition)
const binding = useLifecycleRuntime(runtime)
const state: { readonly primary: { readonly local: 'ready', readonly shared: { readonly task: 'idle' | 'done' } } } = binding.currentState.value
const snapshot: StateOf<typeof definition> = getInitialState(definition)
const event: EventOf<typeof definition> = 'run'
const signal: SignalOf<typeof leaf> = 'finished'
const final: boolean = binding.isFinal.value
binding.send(event)
runtime.onTransition({ event: 'run', target: { primary: { shared: { task: 'done' } } } }, ({ transition }) => {
	const narrowed: 'done' = transition.target.primary.shared.task
	const exact: 'run' = transition.event
	void [narrowed, exact]
})
const fsm = defineLifecycle(leaf)
assertValidLifecycle(fsm)
const fsmRuntime = createFromVue(fsm)
fsmRuntime.onTransition({ event: 'run' }, (payload) => {
	const before: 'idle' = payload.transition.source.task
	const after: 'done' = payload.transition.target.task
	const send: null = payload.send
	void [before, after, send]
})
getDeclaredStates(fsm)
const dynamicInput: unknown = JSON.parse('{}')
const dynamic = defineLifecycle(dynamicInput)
assertValidLifecycle(dynamic)
useLifecycleRuntime(createLifecycleRuntime(dynamic))
	.send('any-event')
void [state, snapshot, signal, final]

// @ts-expect-error unknown event
binding.send('missing')
// @ts-expect-error readonly ref
binding.currentState.value = snapshot
// @ts-expect-error readonly nested state
binding.currentState.value.primary.local = 'ready'
// @ts-expect-error readonly final ref
binding.isFinal.value = false
// @ts-expect-error composition cannot use declared FSM analysis
getDeclaredStates(definition)
// @ts-expect-error impossible FSM filter
fsmRuntime.onTransition({ source: { task: 'done' }, event: 'run' }, () => {})
// @ts-expect-error unknown nested state key
runtime.onTransition({ target: { primary: { shared: { typo: 'done' } } } }, () => {})
// @ts-expect-error raw configs cannot create runtimes
createLifecycleRuntime(config)
// @ts-expect-error invalid or unverified definitions cannot create runtimes
createLifecycleRuntime(defineLifecycle(config))
void [createMachine, useMachine, define, useRuntime]

const uncertainId: 'alpha' | 'beta' = Math.random() > 0.5 ? 'alpha' : 'beta'
const uncertain = defineLifecycle({ ...leaf, id: uncertainId })
assertValidLifecycle(uncertain)
const uncertainRuntime = createLifecycleRuntime(uncertain)
const either: { readonly alpha: 'idle' | 'done' } | { readonly beta: 'idle' | 'done' } = uncertainRuntime.currentState
// @ts-expect-error only one model ID is present at runtime
const both: { readonly alpha: 'idle' | 'done', readonly beta: 'idle' | 'done' } = uncertainRuntime.currentState
uncertainRuntime.onTransition({ event: 'run' }, ({ transition }) => {
	// @ts-expect-error the chosen root ID cannot be assumed to be alpha
	const alpha: 'done' = transition.target.alpha
	void alpha
})
void [either, both]

const exactCount: bigint = getReachableStateCount(definition)
const physicalCount: number = definition.statistics.materializedSnapshots
// @ts-expect-error superseded statistic is not part of the public contract
const oldCount = definition.statistics.reachableSnapshots
// @ts-expect-error count requires a genuine valid definition
getReachableStateCount(defineLifecycle(config))
// @ts-expect-error count is not a number
const unsafeCount: number = getReachableStateCount(definition)
void [exactCount, physicalCount, oldCount, unsafeCount]

const obligation = { kind: 'transition', event: 'run', assert: { kind: 'all', of: [{ kind: 'final' }, { kind: 'signal', signal: 'finished', count: 1 }] } } as const satisfies LifecycleAssertion
const checked = defineLifecycle({ ...leaf, assertions: { complete: obligation } } satisfies LifecycleConfig)
assertValidLifecycle(checked)
const report: LifecycleAssertionReport = verifyLifecycleAssertions(checked, { analysis: { maxSnapshots: 10 } })
void report
// @ts-expect-error edge-only predicates are not valid invariants
const invalidInvariant: LifecycleAssertion = { kind: 'invariant', assert: { kind: 'signal', signal: 'finished' } }
// @ts-expect-error transition source predicates cannot read edge signals
const invalidWhen: LifecycleAssertion = { kind: 'transition', when: { kind: 'signal', signal: 'finished' }, assert: { kind: 'final' } }
// @ts-expect-error reachability has no when clause
const invalidReach: LifecycleAssertion = { kind: 'reachability', when: { kind: 'state', is: 'idle' }, assert: { kind: 'final' } }
// @ts-expect-error analysis requires a genuine ValidLifecycleDefinition
verifyLifecycleAssertions(defineLifecycle(leaf))
void [invalidInvariant, invalidWhen, invalidReach]

const planOptions = { coverage: { kind: 'groups', pairs: [['primary', 'secondary']] }, compact: true, analysis: { maxCases: 100 } } as const satisfies TestPlanOptions
const generated: TestPlan = generateTestPlan(definition, planOptions)
const count: string | null = generated.denominators.transitions
void count
// @ts-expect-error generation requires a valid definition
generateTestPlan(defineLifecycle(config))
const effectsPlan: TestPlan = generateTestPlan(definition, { coverage: { kind: 'effects' }, includeDisabled: true, compact: true })
void effectsPlan
// @ts-expect-error effects coverage takes no pairs
generateTestPlan(definition, { coverage: { kind: 'effects', pairs: [] } })
// @ts-expect-error pair requires exactly two member keys
generateTestPlan(definition, { coverage: { kind: 'groups', pairs: [['primary']] } })
// @ts-expect-error immutable case paths
generated.scopes[0]!.cases[0]!.events.push('run')
// @ts-expect-error denominator is an exact decimal string or null
const unsafeDenominator: number = generated.denominators.states
void unsafeDenominator

const diffOptions = { analysis: { maxTransitions: 10 } } satisfies LifecycleDiffOptions
const behaviorDiff: BehaviorDiff = compareLifecycleBehavior(definition, definition, diffOptions)
const assertionDiff: LifecycleAssertionDiff = compareLifecycleAssertions(definition, definition)
const impact: TestPlanImpact = analyzeTestPlanImpact(definition, definition, generated)
if (behaviorDiff.status === 'different') {
	const events: readonly string[] = behaviorDiff.witness.events
	void events
	// @ts-expect-error immutable witnesses
	behaviorDiff.witness.events.push('run')
}
void [assertionDiff, impact]
// @ts-expect-error comparison requires genuine valid definitions
compareLifecycleBehavior(defineLifecycle(config), definition)
// @ts-expect-error a plan, not a definition, is the third argument
analyzeTestPlanImpact(definition, definition, definition)
const projected: BehaviorAlignment = compareLifecycleBehavior(definition, definition, { alignment: 'project' }).alignment
const impactOptions = { alignment: 'project', analysis: { maxWork: 10 } } satisfies TestPlanImpactOptions
const projectedImpact: BehaviorAlignment = analyzeTestPlanImpact(definition, definition, generated, impactOptions).alignment
void [projected, projectedImpact]
// @ts-expect-error alignment is exact or project
compareLifecycleBehavior(definition, definition, { alignment: 'loose' })

const renames = [{ kind: 'state', from: 'idle', to: 'waiting' }] as const satisfies readonly Rename[]
const renameResult: RenameResult = renameLifecycleConfig(config, renames, { validation: { maxWork: 1000 } })
if (renameResult.ok) {
	const renamedDefinition = defineLifecycle(renameResult.config)
	void renamedDefinition
	// @ts-expect-error renamed configs are immutable
	renameResult.config.id = 'other'
}
else {
	const codes: readonly string[] = renameResult.diagnostics.map(d => d.code)
	void codes
}
// @ts-expect-error definitions are not renameable kinds
renameLifecycleConfig(config, [{ kind: 'def', from: 'leaf', to: 'other' }])

const observableDefinition = defineLifecycle({ ...leaf, observables: { ready: { kind: 'state', is: 'done' }, 1: { kind: 'final' } }, assertions: { finishable: { kind: 'recoverability', assert: { kind: 'observable', name: 'ready' }, within: 1 }, response: { kind: 'response', assert: { kind: 'final' }, within: 1 } } })
assertValidLifecycle(observableDefinition)
const observed: ObservablesOf<typeof observableDefinition> = getObservables(observableDefinition, getInitialState(observableDefinition))
const ready: boolean = observed.ready
const numeric: boolean = observed['1']
const observableName: ObservableOf<typeof observableDefinition> = 'ready'
void [ready, numeric, observableName]
// @ts-expect-error observable keys are typed
void observed.missing
// @ts-expect-error observable results are immutable
observed.ready = false
// @ts-expect-error response requires within
const missingBound: LifecycleAssertion = { kind: 'response', assert: { kind: 'final' } }
// @ts-expect-error edge-only predicate is not a future goal
const edgeGoal: LifecycleAssertion = { kind: 'recoverability', assert: { kind: 'signal', signal: 'finished' } }
void [missingBound, edgeGoal]
const broad: LifecycleConfig = leaf
const broadDefinition = defineLifecycle(broad)
assertValidLifecycle(broadDefinition)
const unknownObservable: boolean | undefined = getObservables(broadDefinition, getInitialState(broadDefinition)).maybe
void unknownObservable
const projectionResult: BehaviorDiff = compareLifecycleBehavior(observableDefinition, observableDefinition, { projection: 'observables' })
void projectionResult

const optionalExports: { readonly ready?: SnapshotPredicate } = {}
const optionalDefinition = defineLifecycle({ ...leaf, observables: optionalExports })
assertValidLifecycle(optionalDefinition)
const maybeReady: boolean | undefined = getObservables(optionalDefinition, getInitialState(optionalDefinition)).ready
// @ts-expect-error optional export may be absent
const alwaysReady: boolean = getObservables(optionalDefinition, getInitialState(optionalDefinition)).ready
const broadExports: Record<string, SnapshotPredicate> = {}
const broadExportsDefinition = defineLifecycle({ ...leaf, observables: broadExports })
assertValidLifecycle(broadExportsDefinition)
// @ts-expect-error arbitrary name is not guaranteed present
const alwaysPresent: boolean = getObservables(broadExportsDefinition, getInitialState(broadExportsDefinition)).absent
void [maybeReady, alwaysReady, alwaysPresent]
