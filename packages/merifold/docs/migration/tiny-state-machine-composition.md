# Merifold: migration from Tiny State Machine 0.0.5

Merifold consolidates the two legacy packages and introduces a breaking API. Once published, replace the legacy dependencies with `@deviltea/merifold`; Vue consumers also install Vue 3.5 within the optional peer range. Use the root import for Core and `@deviltea/merifold/vue` for the adapter. Both entry points share the same Definition registry. Do not mix legacy definitions and runtimes with Merifold. No automatic data migration or legacy aliases are provided.

## Standalone models

Before (0.0.5):

```ts
import { assertValidDefinition, createMachine, defineMachine } from '@deviltea/tiny-state-machine'

const definition = defineMachine({
	initial: 'idle',
	states: { idle: { on: { finish: 'done' } }, done: { type: 'final' } },
})
assertValidDefinition(definition)
const machine = createMachine(definition)
machine.send('finish')
console.log(machine.currentState) // 'done'
```

After:

```ts
import { assertValidDefinition, createRuntime, define } from '@deviltea/merifold'

const definition = define({
	kind: 'fsm',
	id: 'task',
	initial: 'idle',
	states: { idle: { on: { finish: 'done' } }, done: { type: 'final' } },
})
assertValidDefinition(definition)
const runtime = createRuntime(definition)
runtime.send('finish')
console.log(runtime.currentState.task) // 'done'
```

Add a non-empty ID and the `kind` discriminator to saved Configs. Remove explicit undefined values, including nested metadata, before defining new models. Persist Config data, not branded Definition wrappers. Check diagnostics and statistics: warnings do not block execution, but incomplete verification and errors do.

## API mapping

| 0.0.5 | Composition API |
| --- | --- |
| `MachineConfig` | `FSMConfig`, `CompositionConfig`, or `Config` |
| `defineMachine(config)` | `define(config, options?)` |
| `Machine<C>` / `createMachine(definition)` | `Runtime<D>` / `createRuntime(definition)` |
| String currentState | Readonly root Snapshot; standalone FSM uses its ID, composition uses member keys |
| `can(event)` type predicate | Boolean availability check; a false result does not mean the event name is undeclared |
| `StateKeyOf`, `EventKeyOf`, transition types | `StateOf<T>`, `EventOf<T>`, `SignalOf<T>`, `TransitionOf<T>`, `TransitionResultOf<T>`; `StateKeyOf<T>` and `DeclaredTransitionOf<T>` for FSM declarations |
| `{ transition, machine, send }` | `{ transition, signals, trace, runtime, send }` |
| `{ source: 'idle', target: 'done' }` | `{ source: { task: 'idle' }, target: { task: 'done' } }` |
| `onBeforeDestroyed` / `onAfterDestroyed` | `onBeforeDestroy` / `onAfterDestroy` |
| `getEvents(definition, state)` | `getEnabledEvents(definition, snapshot)` |
| `transition(definition, state, event)` | `transition(definition, snapshot, event)` returns the full result or undefined |
| `getStates` / `getTransitions` | `getDeclaredStates` / `getDeclaredTransitions` for FSMs; `getReachableTransitions` for reachable macrosteps |
| `getReachableStates(definition, start?)` | `getReachableStates(definition)`, an iterable of snapshots from root initial |
| `getUnreachableStates(definition, start?)` | `getUnreachableStates(fsmDefinition)`, declared state keys from root initial |
| `getFinalStates` / `getDeadEndStates` | Iterables of reachable snapshots only |
| `useMachine` | `useRuntime` with new readonly `isFinal` |
| Core `schema.json` | `@deviltea/merifold/schema.json`, recursive Config schema |

## Composition and filters

Members reference raw definitions by key. A root composition with members `{ primary: 'task', secondary: 'task' }` has a snapshot such as `{ primary: 'idle', secondary: 'done' }`; these are independent instances, not nested runtime objects. See the [Core composition example](https://github.com/DevilTea/specdesk/tree/main/packages/merifold#composition).

A parent only sends declared public events and routes direct member public signals. Multi-step routing is verified and committed as one macrostep. Use deep partial snapshot filters on the root transition, not dot-separated paths or intermediate trace. A handler's typed send refers to the current runtime, not its historical target snapshot.

## Pure analysis

Use `getInitialState(definition)` for initial state and `getReachableStateCount(definition)` for the exact root graph cardinality (`bigint`, convert with `.toString()` for JSON). Only collect `[...getReachableStates(definition)]` when the graph is small enough. The unreleased composition statistics field `reachableSnapshots` was replaced by `materializedSnapshots`; it counts physical verification index entries and additional diagnostic snapshots across declarations, not logical root states. No compatibility alias is retained. Structural analysis still includes unreachable FSM declarations, but pure queries with an unreachable snapshot now throw `SnapshotError`. They also distinguish malformed snapshots and unknown state keys. Query results are immutable; do not mutate graph arrays or state.

## Vue

Import `useRuntime` from `@deviltea/merifold/vue` and pass a verified runtime. Replace comparisons like `currentState.value === 'done'` with `currentState.value.task === 'done'` or use `isFinal.value` when completion is intended. The default borrowed ownership and explicit `autoDestroy: true` option remain. Disposed bindings retain both the last state and final flag. The root and Vue subpath share one package version.

## Verification

Run `pnpm packages:check` and `pnpm packages:mutation:merifold` from the repository root. After building Merifold, `pnpm --filter specdesk-packages run test:packages` (through `packages/scripts/test-fsm-package.mjs`) packs and installs it in independent consumers with and without Vue, checks optional peer metadata, imports the schema and ESM exports, verifies strict positive/negative TypeScript contracts, tests shared Core identity and plan provenance, and bundles the root for a browser without Vue. Version bump, release tag and npm publication are separate from this migration.
