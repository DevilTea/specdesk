import type { FSMConfig } from './config'
import type { ValidDefinition } from './model-definition'
import type { DeclaredTransitionOf, EventOf, ObservablesOf, StateKeyOf, StateOf, TransitionResultOf } from './model-types'
import * as graph from './model-graph'

export type { Assertion, CompositionConfig, Config, FSMConfig, FSMStateConfig, FSMTransitionFilter, MemberEvent, MemberSignal, Route, SnapshotPredicate, TransitionPredicate } from './config'
export type { AssertionLimits, AssertionOptions, AssertionReport, AssertionResult, AssertionStatistics, AssertionWitness } from './model-assertions'
export { verifyAssertions } from './model-assertions'
export type { DeepReadonly } from './model-definition'
export type { Counterexample, DefineOptions, Definition, InvalidDefinition, ValidationLimits, ValidationStatistics, ValidDefinition } from './model-definition'
export { assertValidDefinition, define } from './model-definition'
export type { Diagnostic, DiagnosticCode } from './model-diagnostics'
export type { AlignmentFailure, AssertionDelta, AssertionDiff, BehaviorAlignment, BehaviorDiff, BehaviorDiffOptions, BehaviorField, BehaviorObservation, BehaviorProjection, BehaviorWitness, DiffLimit, DiffLimits, DiffOptions, DiffStatistics, InterfaceDelta, NameDelta, TestCaseImpact, TestPlanImpact, TestPlanImpactOptions } from './model-diff'
export { analyzeTestPlanImpact, compareAssertions, compareBehavior } from './model-diff'
export type { EngineFailure, FailureFrame, MicrostepTrace, PendingEvent, SkippedRoute, Snapshot } from './model-engine'
export { ObservableBudgetError, SnapshotError } from './model-graph'
export type { Observables } from './model-predicates'
export type { Rename, RenameChange, RenameKind, RenameResult } from './model-rename'
export { renameConfig } from './model-rename'
export type { Runtime, TransitionHandler, TransitionPayload } from './model-runtime'
export { createRuntime } from './model-runtime'
export type { TestPlan, TestPlanCase, TestPlanCounts, TestPlanCoverage, TestPlanDenominators, TestPlanLimit, TestPlanLimits, TestPlanObservation, TestPlanOptions, TestPlanScope, TestPlanStatistics, TestPlanStep } from './model-test-plan'
export { generateTestPlan } from './model-test-plan'

export type { DeclaredTransitionOf, EventOf, ObservableOf, ObservablesOf, SignalOf, StateKeyOf, StateOf, TransitionFilter, TransitionOf, TransitionResultOf } from './model-types'

// All assertions are at this single typed facade. The underlying graph
// validates definition identity and snapshot contents before returning data.
export const getInitialState = graph.getInitialState as <D extends ValidDefinition>(definition: D) => StateOf<D>
export const getObservables = graph.getObservables as <D extends ValidDefinition>(definition: D, snapshot: unknown) => ObservablesOf<D>
export const getEnabledEvents = graph.getEnabledEvents as <D extends ValidDefinition>(definition: D, snapshot: unknown) => readonly EventOf<D>[]
export const isFinalState = graph.isFinalState
export const transition = graph.transition as <D extends ValidDefinition>(definition: D, snapshot: unknown, event: string) => TransitionResultOf<D> | undefined
export const getReachableStateCount = graph.getReachableStateCount
export const getReachableStates = graph.getReachableStates as <D extends ValidDefinition>(definition: D) => Iterable<StateOf<D>>
export const getReachableTransitions = graph.getReachableTransitions as <D extends ValidDefinition>(definition: D) => Iterable<TransitionResultOf<D>>
export const getFinalStates = graph.getFinalStates as <D extends ValidDefinition>(definition: D) => Iterable<StateOf<D>>
export const getDeadEndStates = graph.getDeadEndStates as <D extends ValidDefinition>(definition: D) => Iterable<StateOf<D>>
export const getDeclaredStates = graph.getDeclaredStates as <D extends ValidDefinition<FSMConfig>>(definition: D) => readonly StateKeyOf<D>[]
export const getDeclaredTransitions = graph.getDeclaredTransitions as <D extends ValidDefinition<FSMConfig>>(definition: D) => readonly DeclaredTransitionOf<D>[]
export const getUnreachableStates = graph.getUnreachableStates as <D extends ValidDefinition<FSMConfig>>(definition: D) => readonly StateKeyOf<D>[]
