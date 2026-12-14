import type { FSMConfig } from './config'
import type { ValidLifecycleDefinition } from './model-definition'
import type { DeclaredTransitionOf, EventOf, ObservablesOf, StateKeyOf, StateOf, TransitionResultOf } from './model-types'
import * as graph from './model-graph'

export type { CompositionConfig, FSMConfig, FSMStateConfig, FSMTransitionFilter, LifecycleAssertion, LifecycleConfig, MemberEvent, MemberSignal, Route, SnapshotPredicate, TransitionPredicate } from './config'
export type { LifecycleAnalysisIncomplete, LifecycleAnalysisLimit, LifecycleAnalysisLimits, LifecycleAnalysisOptions, LifecycleEnabledEventRow, LifecycleEnabledEventTable, LifecycleEnabledTransition, LifecycleFinishQuery, LifecycleProjectionQuery, LifecycleReachableProjections, LifecycleStateChangeCheck, LifecycleStatesUnableToFinish } from './model-analysis'
export { findLifecycleStatesUnableToFinish, getLifecycleEnabledEventTable, getLifecycleReachableProjections, hasLifecycleStateChangingTransition } from './model-analysis'
export type { LifecycleAssertionLimits, LifecycleAssertionOptions, LifecycleAssertionReport, LifecycleAssertionResult, LifecycleAssertionStatistics, LifecycleAssertionWitness, LifecycleTransitionQuery } from './model-assertions'
export { verifyLifecycleAssertions } from './model-assertions'
export type { DeepReadonly } from './model-definition'
export type { DefineLifecycleOptions, InvalidLifecycleDefinition, LifecycleCounterexample, LifecycleDefinition, LifecycleValidationLimits, LifecycleValidationStatistics, ValidLifecycleDefinition } from './model-definition'
export { assertValidLifecycle, defineLifecycle } from './model-definition'
export type { LifecycleDiagnostic, LifecycleDiagnosticCode } from './model-diagnostics'
export type { AlignmentFailure, BehaviorAlignment, BehaviorDiff, BehaviorDiffOptions, BehaviorField, BehaviorObservation, BehaviorProjection, BehaviorWitness, InterfaceDelta, LifecycleAssertionDelta, LifecycleAssertionDiff, LifecycleDiffLimit, LifecycleDiffLimits, LifecycleDiffOptions, LifecycleDiffStatistics, NameDelta, TestCaseImpact, TestPlanImpact, TestPlanImpactOptions } from './model-diff'
export { analyzeTestPlanImpact, compareLifecycleAssertions, compareLifecycleBehavior } from './model-diff'
export type { EngineFailure, FailureFrame, LifecycleSnapshot, MicrostepTrace, PendingEvent, SkippedRoute } from './model-engine'
export type { LifecycleFoldEdge, LifecycleFoldNondeterminism, LifecycleFoldSpec, LifecycleFoldView } from './model-fold'
export { foldLifecycle } from './model-fold'
export { LifecycleSnapshotError, ObservableBudgetError } from './model-graph'
export type { Observables } from './model-predicates'
export type { Rename, RenameChange, RenameKind, RenameResult } from './model-rename'
export { renameLifecycleConfig } from './model-rename'
export type { LifecycleReplay } from './model-replay'
export { replayLifecycleEvents } from './model-replay'
export type { LifecycleRuntime, TransitionHandler, TransitionPayload } from './model-runtime'
export { createLifecycleRuntime } from './model-runtime'
export type { TestPlan, TestPlanCase, TestPlanCounts, TestPlanCoverage, TestPlanDenominators, TestPlanLimit, TestPlanLimits, TestPlanObservation, TestPlanOptions, TestPlanScope, TestPlanStatistics, TestPlanStep } from './model-test-plan'
export { generateTestPlan } from './model-test-plan'

export type { DeclaredTransitionOf, EventOf, ObservableOf, ObservablesOf, SignalOf, StateKeyOf, StateOf, TransitionFilter, TransitionOf, TransitionResultOf } from './model-types'

// 所有型別斷言都集中在這個有型別的門面。底層的圖
// 回傳資料之前會驗證 definition 的身分和快照的內容。
export const getInitialState = graph.getInitialState as <D extends ValidLifecycleDefinition>(definition: D) => StateOf<D>
export const getObservables = graph.getObservables as <D extends ValidLifecycleDefinition>(definition: D, snapshot: unknown) => ObservablesOf<D>
export const getEnabledEvents = graph.getEnabledEvents as <D extends ValidLifecycleDefinition>(definition: D, snapshot: unknown) => readonly EventOf<D>[]
export const isFinalState = graph.isFinalState
export const transition = graph.transition as <D extends ValidLifecycleDefinition>(definition: D, snapshot: unknown, event: string) => TransitionResultOf<D> | undefined
export const getReachableStateCount = graph.getReachableStateCount
export const getReachableStates = graph.getReachableStates as <D extends ValidLifecycleDefinition>(definition: D) => Iterable<StateOf<D>>
export const getReachableTransitions = graph.getReachableTransitions as <D extends ValidLifecycleDefinition>(definition: D) => Iterable<TransitionResultOf<D>>
export const getFinalStates = graph.getFinalStates as <D extends ValidLifecycleDefinition>(definition: D) => Iterable<StateOf<D>>
export const getDeadEndStates = graph.getDeadEndStates as <D extends ValidLifecycleDefinition>(definition: D) => Iterable<StateOf<D>>
export const getDeclaredStates = graph.getDeclaredStates as <D extends ValidLifecycleDefinition<FSMConfig>>(definition: D) => readonly StateKeyOf<D>[]
export const getDeclaredTransitions = graph.getDeclaredTransitions as <D extends ValidLifecycleDefinition<FSMConfig>>(definition: D) => readonly DeclaredTransitionOf<D>[]
export const getUnreachableStates = graph.getUnreachableStates as <D extends ValidLifecycleDefinition<FSMConfig>>(definition: D) => readonly StateKeyOf<D>[]
