# Merifold

> ESM-only package.

[![npm version][npm-version-src]][npm-version-href]
[![npm downloads][npm-downloads-src]][npm-downloads-href]
[![bundle][bundle-src]][bundle-href]
[![License][license-src]][license-href]

## Overview

A composable engine for modeling, verifying, and executing finite behavioral specifications. The ESM-only Core has no runtime dependencies. Define and verify the entire model before creating a runtime. Runtime instances share a private verified model, not mutable state.

> Merifold succeeds the legacy Tiny State Machine packages with a breaking API. See the migration guide before upgrading.

## Installation

```sh
pnpm add @deviltea/merifold
```

## Standalone FSM

```ts
import { assertValidDefinition, createRuntime, define } from '@deviltea/merifold'

const definition = define({
	kind: 'fsm',
	id: 'download',
	initial: 'idle',
	states: {
		idle: { on: { start: 'working' } },
		working: { on: { finish: 'done' } },
		done: { type: 'final' },
	},
	emits: { completed: { target: 'done' } },
})
assertValidDefinition(definition)

const runtime = createRuntime(definition)
const stop = runtime.onTransition({ event: 'finish' }, ({ transition, signals, send }) => {
	console.log(transition.target.download) // 'done'
	console.log(signals) // ['completed']
	console.log(send) // null
})

runtime.send('start')
runtime.send('finish')
console.log(runtime.currentState) // { download: 'done' }
console.log(runtime.isFinal) // true

stop()
runtime.destroy()
```

A model has a non-empty string `id` and a `kind` of `fsm` or `composition`. FSMs are flat: an initial state, a non-empty state map, and each state's event-to-target map. A state with `type: 'final'` has no outgoing edges. Events are strings, not payloads; signals are declared names emitted by actual matching transitions, including self-transitions. An FSM signal selector in `emits` has at least one of source/event/target, combined with AND.

## Composition

Compose models by reference to declarations in `defs`. Each member has independent state even when several members reference the same declaration. A composition's public events map to direct member events; its routes connect member signals to member events. Neither broadcast nor cross-layer member addressing is implicit.

```ts
import { assertValidDefinition, createRuntime, define } from '@deviltea/merifold'

const task = {
	kind: 'fsm',
	id: 'task',
	initial: 'idle',
	states: {
		idle: { on: { run: 'done' } },
		done: { type: 'final' },
	},
	emits: { completed: { target: 'done' } },
} as const

const definition = define({
	kind: 'composition',
	id: 'pipeline',
	defs: { task },
	members: { first: 'task', second: 'task' },
	events: { run: [{ member: 'first', event: 'run' }] },
	routes: [{
		from: { member: 'first', signal: 'completed' },
		to: [{ member: 'second', event: 'run' }],
	}],
	finalMembers: ['first', 'second'],
	emits: { completed: { final: true } },
})
assertValidDefinition(definition)
const runtime = createRuntime(definition)

runtime.onTransition(({ transition, signals, trace }) => {
	console.log(transition.target) // { first: 'done', second: 'done' }
	console.log(signals) // ['completed']
	console.log(trace.length) // 2 microsteps
})
runtime.send('run')
```

- `defs` contains raw FSM or Composition configs, not Definition wrappers. A member references a definition key by string. Definition IDs, declaration keys, and member keys are independent.
- Definition lookup is lexical: local declarations shadow outer ones, forward references are allowed, and a referenced composition resolves its own members at its declaration site. Dependency cycles are invalid; cycles of FSM states are legal.
- `events` maps each public event to a non-empty array of member destinations. All destinations must be enabled for the public event to be available.
- `routes` maps a direct member's public signal to a non-empty array of destinations. Required delivery is the default. An unavailable destination with `optional: true` is skipped, but optional delivery never suppresses invalid references, conflicts, or nontermination.
- `emits` forwards one named member signal or declares a completion signal with `{ final: true }`. Signals keep their multiplicity. Initial snapshots do not emit signals.
- `finalMembers`, when present, lists distinct direct members with completion contracts. A composition is final when all listed members are final, after the complete internal macrostep drains. Without this list there is no composition final contract.

A macrostep is the entire behavior caused by one root event. Its microsteps are synchronous batches: each batch evaluates availability on the same pre-batch snapshot, skips unavailable optional destinations, and rejects more than one remaining event for the same member. A child composition finishes its macrostep before its public signals reach the parent. Signals route into the next batch. There is no implicit priority or deduplication. Nonterminating chains, reachable required-delivery failures and reachable conflicts are rejected by definition validation, not hidden by `can()`.

The root FSM snapshot wraps its state under its model ID; a root composition snapshot uses its member keys, recursively. A child FSM's trace uses that FSM's own ID, while the surrounding composition snapshot uses the member key.

## Definitions, diagnostics, and validation

```ts
import { createRuntime, define } from '@deviltea/merifold'

const input: unknown = JSON.parse(jsonText)
const definition = define(input)
if (definition.valid) {
	const runtime = createRuntime(definition)
	console.log(runtime.currentState)
}
else {
	console.error(definition.diagnostics, definition.statistics)
}
```

`define(input, options?)` accepts a typed literal or unknown input and returns `Definition<C>`, a discriminated union. Only complete, successful verification produces a genuine `ValidDefinition<C>`. All declared models, even unused declarations, are validated independently; their reachable public-event paths are explored before validating parent collaboration. A valid definition contains immutable original config data, diagnostics, and statistics. An invalid definition retains the original input as unknown. Copies, deserialized wrappers, and wrappers from a different package instance cannot create runtimes; persist the config data and call `define` again.

Diagnostics expose `code`, `severity`, `message`, and a string-segment `path`. Behavioral errors include a model-local counterexample with the public event sequence and failure frames, including declaration/member paths, source/working snapshots, pending events and partial trace. Breadth-first exploration finds a shortest public-event counterexample in the explored model, not necessarily a shortest internal microstep sequence.

| Severity | Meaning |
| --- | --- |
| `error` | A known structural, reference, or behavioral contract violation |
| `incomplete` | Necessary verification could not finish within its limits; execution is not allowed |
| `warning` | A verified observation such as an unreachable state, unused declaration, unavailable event, non-final dead end or unused route; it does not prevent execution |

`DefineOptions.validation` accepts partial `ValidationLimits`: `maxWork`, `maxDataNodes`, `maxDepth`, `maxSnapshots`, `maxTransitions`, and `maxMacrostepWork`. The limits are shared across compilation and all declared models, with an additional cap for each complete macrostep. A retry with a larger appropriate budget may finish an incomplete definition; it cannot make an actual violation valid. Values must be non-negative safe integers; depth is capped at 128. Statistics report complete/partial status, data nodes, compiled/verified models, `materializedSnapshots` (retained reachable index entries plus additional eager diagnostic snapshots across all declared models), `exploredTransitions` (evaluated enabled macrosteps), work, and maximum observed macrostep work. Work units are implementation counters, not wall-time, heap, or sandbox guarantees. The calibrated defaults are 10,000,000 work units, 100,000 data nodes, depth 128, 50,000 snapshots, 250,000 transitions, and 250,000 work units per macrostep. The first exhausted limit stops verification. `maxSnapshots` and `maxTransitions` cap those physical verification counters, not logical graph cardinality. The engine automatically uses exact dependency-based factorization for larger independent products when safe, and otherwise uses explicit breadth-first exploration. Shared events and routes couple their participating members; a composition with a final gate falls back to explicit exploration. Both paths verify every declared model and the complete reachable behavior. Resource counters describe the actual algorithm, not a guaranteed lower bound on the logical graph. See the [verification report](https://github.com/DevilTea/specdesk/blob/main/packages/merifold/docs/verification/tiny-state-machine-composition.md) for measured trade-offs and reproducible benchmarks.

The published draft-07 JSON Schema at `@deviltea/merifold/schema.json` validates the recursive structural Config. It does not verify references, reachability, or behavior. Config data is JSON-compatible: plain/null-prototype objects, dense arrays, finite numbers, strings, booleans and null. Explicit undefined, accessors, non-enumerable own fields, symbols, cycles, and exotic objects are rejected. Config/state metadata is preserved; routing and selector shapes reject unknown fields. This is not a sandbox for untrusted JavaScript proxies.

## Pure graph API

All queries require a genuine valid definition. Snapshot-based queries require complete, known and reachable snapshots by value, not object identity. `SnapshotError.code` distinguishes `INVALID_SNAPSHOT`, `UNKNOWN_STATE`, and `UNREACHABLE_SNAPSHOT`.

| Function | Result |
| --- | --- |
| `getInitialState(definition)` | Initial snapshot |
| `getEnabledEvents(definition, state)` | Readonly array of available public events |
| `getObservables(definition, state)` | Readonly named Boolean observations |
| `isFinalState(definition, state)` | Completion flag |
| `transition(definition, state, event)` | Full macrostep result, or undefined if unavailable |
| `getReachableStateCount(definition)` | Exact root-reachable snapshot count as `bigint`, without enumeration |
| `getReachableStates(definition)` | Iterable of root-reachable snapshots, including initial |
| `getReachableTransitions(definition)` | Iterable of enabled root macrostep results |
| `getFinalStates(definition)` | Iterable of reachable final snapshots |
| `getDeadEndStates(definition)` | Iterable of reachable non-final snapshots without enabled events |
| `getDeclaredStates(fsmDefinition)` | Readonly declared FSM state keys, including unreachable ones |
| `getDeclaredTransitions(fsmDefinition)` | Readonly declared FSM source/event/target triples |
| `getUnreachableStates(fsmDefinition)` | Readonly unreachable declared FSM state keys |

Reachable queries operate on the verified index in breadth-first discovery order. Declared FSM analysis uses sorted keys; ordering is not execution priority. Large reachable results are lazy iterables. Factorized indices preserve exact reachability and breadth-first discovery order without retaining the whole Cartesian product. Enumeration remains output-sensitive and may require a large frontier; use the count query (convert to a decimal string for JSON transport) or bounded prefixes instead of materializing very large graphs. Snapshot equality is by value; do not rely on repeated query object identity. The model does not retain a full transition table and does not enumerate a composition's unreachable Cartesian product. Pure queries never modify a runtime or invoke observers.

## Declarative assertions

An optional `assertions` map on any FSM or Composition declares named verification obligations without changing transition semantics. For example:

```ts
import { assertValidDefinition, define, verifyAssertions } from '@deviltea/merifold'

const config = {
	kind: 'fsm',
	id: 'attempt',
	initial: 'running',
	states: {
		running: { on: { cancel: 'cancelled', finish: 'completed' } },
		cancelled: { on: { staleCompletion: 'cancelled' } },
		completed: { type: 'final' },
	},
	assertions: {
		preserveCancellation: {
			kind: 'transition',
			event: 'staleCompletion',
			when: { kind: 'state', is: 'cancelled' },
			assert: { kind: 'unchanged' },
		},
		canComplete: {
			kind: 'reachability',
			assert: { kind: 'final' },
		},
	},
} as const

const definition = define(config)
assertValidDefinition(definition)
const report = verifyAssertions(definition)
```

`define()` checks assertion structure and every reference (including short-circuited branches), with `INVALID_ASSERTION` diagnostics on invalid input. It does not prove the propositions. `verifyAssertions()` requires a genuine valid definition and verifies every declaration with assertions once, at its original lexical scope, including unused declarations. It does not mutate the definition, change event availability, or prevent creating a runtime if an obligation fails.

| Assertion kind | Quantification |
| --- | --- |
| `invariant` | All reachable committed snapshots, including initial, matching optional snapshot predicate `when`, must satisfy `assert`. |
| `transition` | All enabled macrosteps of the optional public `event` (all events if omitted) whose source satisfies optional `when` must satisfy `assert`. Snapshot predicates in `assert` observe the target. |
| `reachability` | At least one reachable committed snapshot must satisfy `assert`; no `when` field. |
| `recoverability` | From every reachable committed snapshot matching optional `when`, some legal finite continuation reaches `assert`, within optional `within` macrosteps. |
| `response` | From every matching reachable committed snapshot, every maximal legal continuation reaches `assert` within required `within` macrosteps. |

Predicate forms are exact JSON objects. The optional `member` selects one direct member; omitting it selects the declaration itself. It is a literal key, not a dotted path.

| Predicate | Fields and semantics |
| --- | --- |
| `state` | `is: string`, optional `member`; the selected model must be an FSM and the state must be declared. |
| `final` | Optional `member`; requires a completion contract on the selected model. |
| `enabled` | `event: string`, optional `member`; the selected model must declare that public event. Member availability is local to that member, not a promise the parent routes or exposes the event. |
| `deadEnd` | Optional `member`; selected model is non-final and has no enabled public events. |
| `observable` | `name: string`, optional `member`; a declared named Boolean export of the selected model. |
| `signal` | Transition assertion only; `signal: string` must be a public signal of this declaration. Optional non-negative safe integer `count` specifies exact multiplicity, including zero; otherwise requires at least one. |
| `unchanged` | Transition assertion only; optional `member`. Compares source and target snapshots by value. Internal transitions may occur even when the final snapshot is unchanged. |
| `all`, `any` | `of`: non-empty array of predicates. |
| `not` | `of`: one predicate. |
| `implies` | `if`, `then`: predicates, interpreted as material implication. |

A nested composition can expose named Boolean observations in addition to its final/availability/dead-end observations and net snapshot equality. A local assertion uses its declaration's entire standalone graph; a parent assertion observes its own actual reachable collaboration. There are no callbacks, context, microstep predicates, arbitrary history operators, wall-clock deadlines, or fairness assumptions. This verifies the finite model, not external UI, network, or business data implementations.

Future-state obligations evaluate `when` at the trigger only; it need not remain true. The goal may already hold (zero steps). A bound is a non-negative safe integer counting all committed public macrosteps, including self-transitions and unrelated independent events, not internal microsteps or seconds. For response, a maximal path ending before the goal (including final/non-final dead ends) fails; a cycle avoiding the goal can consume the entire bound. The model does not assume an available event will actually be dispatched.

`verifyAssertions(definition, { analysis: { maxWork, maxSnapshots, maxTransitions } })` accepts optional partial limits (10,000,000, 50,000, 250,000 by default). They are shared across all declarations, assertions, and independent analysis cases. Each evaluated macrostep uses the original verified engine and its measured cap. Counters count actual discovered analysis representatives and evaluated edges (including repeats across separate assertions), not logical coverage or wall time. Every result has a declaration-local assertion `path`, `kind`, and `status`:

- `pass`/ `fail` are conclusive. Invariant and transition failures include shortest public-event witnesses, with a violating snapshot or source/event/target and public signals. Successful reachability includes a shortest witness; failed reachability has no invented counterexample. Recoverability failure reports the shortest prefix to a violating snapshot and `minimumSteps` (exact shortest recovery distance, null if no path exists). Response failure reports the shortest trigger prefix, violating snapshot, deterministic legal `continuation`, end `target` and `reason: deadline | dead-end`; the combined trace need not be globally shortest. Future-state passes include `maximumSteps` (maximum shortest recovery or worst response length over matching sources, null for vacuity).
- Universal passes include `applicability: 'matched' | 'none'`; `none` means no qualifying snapshot or edge. An implication inside `assert` can also be vacuous; its antecedent coverage is not independently tracked.
- `incomplete` carries the exhausted limit. Once analysis exhausts a limit, remaining obligations are marked incomplete. No incomplete result is promoted to pass. Report status is fail if any result is fail, otherwise incomplete if any is incomplete, otherwise pass. Inspect individual results to distinguish partially analyzed reports.

Results are immutable and JSON-compatible. Equal-length witnesses use UTF-16 event-key order. An empty map yields a passing empty report. A projection may keep independent unobserved members at their initial states: exact dependency closure, not sampling. Ungated independent groups permit local analysis and per-event-group checks of large all-event obligations; root-wide dead-end queries and coupled/final-gated models may still require full exploration. The verifier reuses verified reachability membership and availability, while traversing relevant paths with a fresh analysis ledger. Future-state analysis uses reverse ranks on transient bounded graphs. Recoverability can omit independent irrelevant events; response instead includes their longest possible delays, infinite internally for cycles. Coupled or final-gated models conservatively explore the full relevant graph. Additional witness replay consumes budget. Cross-assertion caching, arbitrary temporal logic and unbounded liveness are deferred.

## Composable observables

A model may declare named Boolean values under `observables`. Each value is a snapshot predicate evaluated on a committed snapshot. They do not add state, change event availability, emit signals, or run during every runtime transition.

```ts
const config = {
	kind: 'fsm',
	id: 'task',
	initial: 'idle',
	states: {
		idle: { on: { finish: 'done' } },
		done: { type: 'final' },
	},
	observables: {
		completed: { kind: 'state', is: 'done' },
	},
	assertions: {
		canComplete: {
			kind: 'recoverability',
			assert: { kind: 'observable', name: 'completed' },
			within: 1,
		},
		mustComplete: {
			kind: 'response',
			assert: { kind: 'observable', name: 'completed' },
			within: 1,
		},
	},
} as const
```

A parent may read a direct member's named export with `{ kind: 'observable', member: 'task', name: 'completed' }`. Use this atom in a parent observable or assertion without exposing internal descendant paths. Observable declarations may reference direct child observables only; assertions may also refer to the declaration's own exports. All other snapshot predicate forms are supported. No edge predicates, local observable-reference cycles, callbacks or arbitrary computed business data. Child `enabled`/final observations retain the local semantics described above. Define validates every lexical observable declaration, including unused ones, with `INVALID_OBSERVABLE` diagnostics for invalid structure/reference. Initial exports are evaluated within the shared validation budget and retained; no general proof of observable values is implied.

`getObservables(definition, snapshot)` returns a frozen Boolean map of root exports (empty map when absent). It validates genuine definition identity and complete reachable snapshot values as other pure queries do. `ObservableOf<T>` derives literal names and `ObservablesOf<T>` derives readonly values, conservatively optional for a widened/optional declaration. Evaluation uses the definition's work/depth limits; an exceeded limit throws `ObservableBudgetError` with `reason` rather than inventing values. Query-local memoization reuses repeated child expressions; no cross-query/state cache. R1–R3 analyses charge evaluation to their own shared analysis budget and return incomplete where necessary. The runtime and Vue binding remain unchanged; a Vue consumer can compute `getObservables(definition, currentState.value)` on demand.

## Model-based test plans

`generateTestPlan(definition, options?)` derives immutable, JSON-compatible test material from a genuine verified definition. It does not execute an application or change Config, Runtime, or assertion semantics.

```ts
import { assertValidDefinition, define, generateTestPlan } from '@deviltea/merifold'

const definition = define(config)
assertValidDefinition(definition)

const plan = generateTestPlan(definition, {
	coverage: { kind: 'groups', pairs: [['payment', 'panel']] },
	includeDisabled: true,
	compact: true,
	analysis: { maxCases: 1_000 },
})
```

Coverage options:

- `{ kind: 'global' }` (default): every reachable committed root snapshot and enabled public macrostep edge, subject to limits.
- `{ kind: 'groups', pairs?: readonly (readonly [string, string])[] }`: every independent root dependency group, plus explicitly selected two-group representative subgraphs. Each pair selects two distinct groups by any direct member key belonging to them; the full routing closure of both groups is retained. Unknown members, same-group pairs, and duplicate pairs (including reversed aliases) are rejected. Other coordinates remain initial. If there is no independent partition, a groups request without pairs has one explicitly reported global scope; pairs are rejected. There is no automatic all-pairs expansion or silent global-to-groups fallback.
- `{ kind: 'effects' }`: one shortest case per distinct event effect over the global root graph. An effect is the public event together with the before/after state of each direct member that receives the event or whose state differs between the macrostep's source and target snapshots, for example after a route. A member that changes and reverts within one macrostep is not observable at step level and does not count. For an FSM root it is the event with the root state's source and target. Self-loops count. Paths are found by BFS in UTF-16 event order, so each case is the shortest path, with a lexical tie-break. There is no initial empty case. With `includeDisabled`, one terminal probe is added per disabled event and current state of its receiving members. `compact` drops a legal case whose path is a strict prefix of another retained case. The single scope is reported as `global` with the global denominators, and `planned` counts unique obligations over every step of the retained cases. On the SpecDesk change-set fixture this is 52 cases instead of 160.

Every scope starts at the root initial snapshot. The uncompacted plan contains an initial empty case and one shortest path to each reachable enabled edge (shortest source witness plus that edge, UTF-16 event order). `includeDisabled` additionally generates a terminal negative probe for every declared but unavailable event in that scope's alphabet. Negative probes are not legal transitions; expect rejection, unchanged snapshot, observables and enabled events, and no public signals. `compact` removes a legal case only if its path is a strict prefix of another retained case in that scope. This requires equivalent resets and observations of every prefix. Terminal negative probes are retained. Neither option defaults to true. Compaction preserves planned state/edge/negative-probe coverage, not repeated-run or arbitrary history coverage.

The report includes:

- `formatVersion: 2`, frozen exact `config`, normalized `coverage`, flags, and `limits`; the caller must pin the source revision and adapter identity when storing evidence.
- `initial: { snapshot, enabled, observables }`, and scope `cases`: each has legal `events`, optional terminal `disabled`, and expected `steps`. Each step has `event`, `accepted`, `source`, target `snapshot`, target `enabled` events, root `observables` and public `signals` (including multiplicity and order).
- `denominators: { states, transitions, disabled }`: exact decimal strings or null when the count is not established. Global state count comes from the verified index; global enabled and disabled state/event counts are exact when the global exploration or all factor explorations finish, even if subsequent pair exploration is incomplete. Local counts refer only to their scope and its event alphabet. Disabled counts are defined even when negative probes are not requested.
- `planned`: number of unique state/edge/negative-probe obligations represented by emitted cases, plus retained case count. Root counts are unique GLOBAL representatives across all selected scopes; scope counts are per representative graph. These are **not actual test coverage**. A successful grouped plan cannot claim full global coverage. The report has no test-pass status.
- Plan `status: 'complete' | 'incomplete'`, optional exhausted `reason`, scope status `complete | incomplete | not-started`, and statistics of discovered analysis snapshots, evaluated edges, generated cases before compaction, and work. If scope construction itself exhausts work, scopes are not yet established. Partial cases remain replayable. No resource exhaustion is promoted to complete.

Default analysis caps are maxWork 10,000,000, maxSnapshots 50,000, maxTransitions 250,000, maxCases 250,001; overrides are non-negative safe integers. The ledger is shared across scopes and charges emitted path steps, including candidates removed by compaction. Exact already-verified initial observation (including exports) and option normalization are outside the exploration ledger; subsequent exports are charged to it. Work is not a wall-clock, serialized-byte, or memory-size limit. Full JSON serialization repeats snapshots/steps and can be large. Keep generation caps appropriate for the external test runner.

The external runner must reset the real application to an equivalent initial condition, bind model events to UI/API/environment actions, await explicit application readiness, and compare actual observations at every step. Enabled events are a set (normalize order), public signals retain sequence and multiplicity. A disabled UI action may be tested by observing disabledness instead of forcing dispatch; only report the observation actually tested. Treat errors, cancellation, missing observations, and timeouts as incomplete or failed evidence. Store concrete replay paths and expected/actual results. Do not reuse expected data as actual observations. Only matched execution evidence counts toward actual coverage.

A complete edge plan cannot verify all histories, interleavings, hidden data, timing or concurrency. Additional explicit sequences, PBT, E2E and actual adapter integration remain complementary. Generation can be used for diagnosis even if assertions fail; spec approval workflows should separately require the appropriate assertion report. No runner, browser dependency, untrusted artifact parser or persistence mechanism is part of Core.

## Behavioral diff and impact analysis

The three analysis functions accept genuine verified definitions and do not mutate Config or Runtime:

```ts
import { analyzeTestPlanImpact, compareAssertions, compareBehavior, generateTestPlan } from '@deviltea/merifold'

const behavior = compareBehavior(before, after)
const assertions = compareAssertions(before, after)
const previousPlan = generateTestPlan(before, { includeDisabled: true })
const impact = analyzeTestPlanImpact(before, after, previousPlan)
```

**Behavioral comparison.** The default `projection: full` alignment requires the same root ID, root kind and recursive snapshot key/leaf shape. State labels, public event names and signal names are literal observations; no inferred renaming or custom mapping. Internal declaration IDs/keys may change without changing these observations. Compare the initial and reachable committed snapshots, root observable values, enabled event sets, final/dead-end status and ordered public signal sequences (including multiplicity). Object key order is immaterial; array order is preserved. Internal microstep traces, observer behavior, assertion expressions and external application behavior are outside this projection.

`compareBehavior` reports structural Config equality separately as `structuralChanged`, plus `interfaces` (added/removed declared event, signal and observable names, final contract change). Unreachable interface changes can coexist with status `same`. These metadata fields are null if not yet established. Its status is:

- `same`: complete equality under the specified observation projection, not general API compatibility or implementation equivalence.
- `different`: shortest common legal event sequence leading to an observed difference, with before/after observations, changed `fields`, and last macrostep public `signals` when applicable. An empty path means initial observations already differ. Availability differences stop at the source snapshot where available events differ.
- `unaligned`: root ID, kind, snapshot shape (full), or observable interface (observables) cannot be aligned. No guessed rename.
- `incomplete`: exhausted analysis limit; an optional `knownDifference` is a real witness but not certified globally shortest.

An explicit `compareBehavior(before, after, { projection: "observables" })` compares matching non-empty root export names, their Boolean values, enabled events, final/dead-end and ordered public signals. It requires the same root ID/kind but allows different internal snapshot shapes. Underlying snapshots are retained for diagnostic witnesses, excluded from the projected equality test. Pair-state BFS must track both full snapshots because equal observations alone cannot predict future behavior; this mode uses conservative bounded full pair exploration.

**Projected alignment.** Pass `alignment: "project"` (default `"exact"`) to `compareBehavior` or `analyzeTestPlanImpact` when the after revision extends the before revision, for example by adding members at any depth. It requires the same root ID and kind, and every before snapshot path must exist in the after snapshot with the same leaf or composition kind. Otherwise the result is `unaligned` with reason `snapshot-shape`.

The comparison then:

- projects after snapshots onto the before shape;
- restricts enabled events and public signals to the names the before root declares;
- compares before observable exports by name;
- defines a dead end as "no before-declared event is available".

Added events, signals and exports are hidden; the `interfaces` delta still reports them. Removed events, signals or exports are differences. Exploration uses only before public events over full pair states, so behavior that becomes reachable only through added events is outside this projection.

Witness `after` observations and impact `actual` steps are projected. Results carry `alignment`. With `projection: "observables"` it still requires the shape containment and a non-empty set of before exports, hides added exports, and reports removed exports as differences. It is not weak bisimulation, refinement or a folding view: hiding events inside paths and merging states belong to the integration layer.

Shortest witnesses use UTF-16 event order. Ungated independent compositions compare the union of both revisions' dependency partitions, including changed event ownership. Full comparison also joins dependencies of each named observable across both versions; root-wide dependencies fall back to full exploration. A newly coupled group must be analyzed together. Gated/inseparable graphs use full exploration. A witness is a first example, not an inventory of every changed edge.

**Explicit renames.** `renameConfig(config, renames, options?)` is a pure Config transform, not an analysis. Use it to declare which names changed. Each rename is `{ kind, path?, from, to }`:

- `kind` is `state`, `event`, `signal`, `observable` or `member`.
- `path` is the lexical declaration path, such as `["defs", "merge"]`. It defaults to the root.

The transform first compiles the input. It then rewrites the declared name and every lexical reference to it, including references in parent compositions whose members resolve to that declaration: `events`, `routes`, `emits`, `finalMembers`, and predicate `member`/`is`/`event`/`name`/`signal` fields. Same-named names in other declarations, or in other namespaces of the same declaration, are left alone. Unknown metadata fields are copied verbatim. Renames apply simultaneously, so swaps work. The result is all or nothing:

- On success it is `{ ok: true, config, changes }`. `config` is frozen and recompiled. `changes` lists each rewritten key or value by its path in the returned Config, so external anchors can be updated.
- On failure it is `{ ok: false, diagnostics }`, with compiler diagnostics, `INVALID_RENAME` at `["renames", index, field?]` (malformed entry, unknown path, a kind the declaration lacks, an unknown or duplicate `from`, or a collision after renaming), or `VALIDATION_BUDGET_EXCEEDED`.

Options use `define`'s `validation.maxWork`, `maxDataNodes` and `maxDepth`. Behavior is not verified; call `define` on the result. To compare across a rename, rename the old Config, then compare: `compareBehavior(define(renamed.config), after)`. For impact, regenerate the prior plan from the renamed old Config with the original options. JavaScript always orders integer-like object keys first, so a renamed key keeps its position only among non-integer keys.

**Assertion comparison.** `compareAssertions` matches literal declaration path plus assertion key, including unused and reused declarations at their original lexical scope. Each entry reports `expression` (added/removed/changed/same) and `outcome` (added/removed/changed/same/unknown), with the before/after R1 results or null. Outcome compares proof status and successful applicability; witness or measured maximumSteps changes alone do not change the outcome. Incomplete matched results produce unknown. Added/removed describe presence, not truth. The report contains both verification reports (null if not started), and status complete/incomplete; results may be a partial list. Both verification passes share remaining work/snapshot/transition limits, with additional work charged for matching and comparison.

**Test-plan expectation impact.** `analyzeTestPlanImpact` accepts only the genuine frozen plan returned by `generateTestPlan` for the supplied before definition, not a clone, reconstructed object, or JSON import. Keep the original definition and plan together. To analyze persisted material, regenerate the plan from the pinned old Config, generator version and options after verifying its provenance. No untrusted artifact import API is provided. Compare the original plan's initial observation and every retained case's expected steps against the after definition, stopping at the first changed observation per case. Removed declared events are reported even for a disabled probe. The report includes `unchanged`, `changed` entries with scope/case/step indices (-1 initial), reason, expected/actual, `notAnalyzed` and `priorPlanStatus`. Complete means all cases of the supplied plan were compared; a prior incomplete plan remains incomplete evidence. Unaligned and incomplete reports never classify unseen cases as unchanged. New-model coverage and actual test execution are not assessed. Unchanged expectations do not authorize skipping external tests or reusing old execution evidence.

Each API accepts optional `{ analysis: { maxWork, maxSnapshots, maxTransitions } }`, default 10,000,000 / 50,000 / 250,000, non-negative safe integers. Work charges the comparison and evaluator, not wall-clock time or serialized bytes. Behavioral counters count discovered paired representatives and compared enabled edges; assertion counters sum both proof passes; impact counts each case reset/step observation and attempted event comparison (including disabled probes). All results are immutable and JSON-compatible. Reverify parents when nested behavior changes. Revision pinning, feature mapping, adapter versioning, actual execution evidence and acceptance policy belong to the integration layer.

## Runtime and TypeScript

`Runtime<D>` exposes readonly `currentState`, `isFinal`, `isDestroyed`, `can(event: string): boolean`, typed `send(event)`, `onTransition(handler)`, `onTransition(filter, handler)`, `onBeforeDestroy(handler)`, `onAfterDestroy(handler)`, and `destroy()`. Methods are closure-backed and receiver-free.

- Each successful root macrostep commits its complete snapshot before notifying observers once. The immutable payload contains exactly `{ transition, signals, trace, runtime, send }`. Pure results omit runtime/send. The trace consists of microsteps with a member-keyed `transitions` map of recursive results and `skipped` optional-route records. FSM traces are empty.
- Filters match any combination of source, event, and target using deep partial snapshots and own keys. The filter is copied at registration. An empty filter matches every transition, and an actual self-transition still notifies observers.
- Final runtimes accept no events, but remain readable and can be subscribed to or destroyed. Payload send is null on final targets, otherwise the runtime's own send function. It acts on the current runtime, not a captured historical state.
- Nested sends queue FIFO; callbacks are synchronous and observe committed state. Removed listeners are skipped and new listeners start on the next transition. Synchronous errors do not prevent other observers or queued events; one exception is rethrown by identity and multiple are aggregated. Promise rejections are the caller's responsibility.
- Destroy requested during notification is deferred until that notification ends and discards queued work. Before-destroy callbacks can read state/final/can but cannot send, subscribe or destroy. After-destroy callbacks run after cleanup. Destroyed runtimes reject state access and operations except reading `isDestroyed` and calling unsubscribe functions. Other runtimes sharing the model are unaffected.

`StateOf<T>`, `EventOf<T>`, `SignalOf<T>`, `ObservableOf<T>`, `ObservablesOf<T>` accept a Config or Definition. Literal config inference preserves nested member state unions and public names, including lexical references. Deep partial filters narrow required fields; standalone FSM filters retain declared-edge and target-specific send inference. Composition types do not simulate scheduling or reachability. Broad JSON input and deeply recursive types fall back conservatively; use `as const` or `satisfies Config` as appropriate to retain literals. All models still require runtime verification.

Domain data and side effects belong in application-owned closures or stores; the core does not provide Context, guards, actions, actors, reset or direct child runtimes.

## Vue adapter

Install Vue 3.5 within the declared peer range when using the adapter. Core does not require Vue.

```sh
pnpm add @deviltea/merifold vue
```

```ts
import { assertValidDefinition, createRuntime, define, useRuntime } from '@deviltea/merifold/vue'

const definition = define({
	kind: 'fsm',
	id: 'download',
	initial: 'idle',
	states: {
		idle: { on: { start: 'working' } },
		working: { on: { finish: 'done' } },
		done: { type: 'final' },
	},
})
assertValidDefinition(definition)
const runtime = createRuntime(definition)

const { currentState, isFinal, isDisposed, send, can, dispose } = useRuntime(runtime)

send('start')
console.log(currentState.value.download) // working
console.log(can('finish')) // true
send('finish')
console.log(isFinal.value) // true
dispose()
```

The adapter directly re-exports Core and works with both standalone FSMs and recursive compositions. It observes only committed root macrosteps, not intermediate microsteps. State and completion are published from a single reactive record.

| Binding member | Meaning |
| --- | --- |
| `currentState` | Readonly computed snapshot, with nested member types |
| `isFinal` | Readonly computed completion flag |
| `isDisposed` | Readonly computed disposal flag |
| `send(event)` | Typed runtime event dispatch |
| `can(event)` | Reactive event availability, accepting arbitrary strings |
| `dispose()` | Idempotent unsubscription, with optional ownership cleanup |

### Ownership and disposal

By default, `useRuntime(runtime)` borrows an existing instance. An active Vue effect scope disposes the binding when stopped without destroying the runtime. Several bindings can observe the same runtime. Set `autoDestroy: true` only when the binding exclusively owns that runtime. Outside an active scope call `dispose()` manually.

External runtime destruction marks the binding disposed. Disposal retains the last observed snapshot and final flag, makes can return false, and rejects send. A disposed binding is not reusable. Errors from runtime destruction propagate; cleanup still takes place. Binding an already destroyed runtime is rejected.

Core queries, including `getObservables(definition, currentState.value)`, are also re-exported. Compute named Boolean observations on demand (for example with Vue computed); the binding does not eagerly evaluate them on each transition.

Vue is an optional external peer; the adapter does not implement its own transition, routing, or final-state logic.

See the [migration guide](https://github.com/DevilTea/specdesk/blob/main/packages/merifold/docs/migration/tiny-state-machine-composition.md) for the changes from `useMachine` and the 0.0.5 Core APIs.


## Migration and verification

See the [0.0.5 migration guide](https://github.com/DevilTea/specdesk/blob/main/packages/merifold/docs/migration/tiny-state-machine-composition.md). Merifold is a single package; Vue is an optional subpath. No legacy API aliases are retained. The formerly metadata-only `observables` key is now semantic; migrate unrelated metadata to another key. Test-plan formatVersion 2 requires root observable maps at initial and every step (empty when absent). Regenerate version 1 material from pinned original inputs; this does not establish reuse of old execution evidence.

Run `pnpm packages:check` and `pnpm packages:mutation:merifold` from the repository root. The test suite includes independent generated graph and routing oracles, schema parity, TypeScript contracts, Vue integration, and isolated packed-consumer installation. These are tests, not a formal proof of the library implementation.

## License

[MIT](https://github.com/DevilTea/specdesk/blob/main/packages/merifold/LICENSE) License © 2023-PRESENT [DevilTea](https://github.com/DevilTea)

<!-- Badges -->

[npm-version-src]: https://img.shields.io/npm/v/@deviltea/merifold?style=flat&colorA=080f12&colorB=1fa669
[npm-version-href]: https://npmjs.com/package/@deviltea/merifold
[npm-downloads-src]: https://img.shields.io/npm/dm/@deviltea/merifold?style=flat&colorA=080f12&colorB=1fa669
[npm-downloads-href]: https://npmjs.com/package/@deviltea/merifold
[bundle-src]: https://img.shields.io/bundlephobia/minzip/@deviltea/merifold?style=flat&colorA=080f12&colorB=1fa669&label=minzip
[bundle-href]: https://bundlephobia.com/result?p=@deviltea/merifold
[license-src]: https://img.shields.io/npm/l/@deviltea/merifold?style=flat&colorA=080f12&colorB=1fa669
[license-href]: https://github.com/DevilTea/specdesk/blob/main/packages/merifold/LICENSE
