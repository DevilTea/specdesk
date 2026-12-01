# @deviltea/tiny-state-machine-vue

> ESM-only package.

[![npm version][npm-version-src]][npm-version-href]
[![npm downloads][npm-downloads-src]][npm-downloads-href]
[![bundle][bundle-src]][bundle-href]
[![License][license-src]][license-href]

## Overview

> ESM only. This branch documents the next breaking API, not the published 0.0.5 interface.

Install the same version of Core and Vue Adapter, plus Vue 3.5 or later within the declared peer range. The exact matching Core peer ensures a shared Definition registry.

```sh
pnpm add @deviltea/tiny-state-machine @deviltea/tiny-state-machine-vue vue
```

## Usage

```ts
import { assertValidDefinition, createRuntime, define, useRuntime } from '@deviltea/tiny-state-machine-vue'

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

## Ownership and disposal

By default, `useRuntime(runtime)` borrows an existing instance. An active Vue effect scope disposes the binding when stopped without destroying the runtime. Several bindings can observe the same runtime. Set `autoDestroy: true` only when the binding exclusively owns that runtime. Outside an active scope call `dispose()` manually.

External runtime destruction marks the binding disposed. Disposal retains the last observed snapshot and final flag, makes can return false, and rejects send. A disposed binding is not reusable. Errors from runtime destruction propagate; cleanup still takes place. Binding an already destroyed runtime is rejected.

Core queries, including `getObservables(definition, currentState.value)`, are also re-exported. Compute named Boolean observations on demand (for example with Vue computed); the binding does not eagerly evaluate them on each transition.

Vue and Core remain external peer dependencies; the adapter does not implement its own transition, routing, or final-state logic.

See the [migration guide](https://github.com/DevilTea/deviltea-labs/blob/main/docs/migration/tiny-state-machine-composition.md) for the changes from `useMachine` and the 0.0.5 Core APIs.

## License

[MIT](https://github.com/DevilTea/deviltea-labs/blob/main/packages/tiny-state-machine/vue/LICENSE) License © 2023-PRESENT [DevilTea](https://github.com/DevilTea)

<!-- Badges -->

[npm-version-src]: https://img.shields.io/npm/v/@deviltea/tiny-state-machine-vue?style=flat&colorA=080f12&colorB=1fa669
[npm-version-href]: https://npmjs.com/package/@deviltea/tiny-state-machine-vue
[npm-downloads-src]: https://img.shields.io/npm/dm/@deviltea/tiny-state-machine-vue?style=flat&colorA=080f12&colorB=1fa669
[npm-downloads-href]: https://npmjs.com/package/@deviltea/tiny-state-machine-vue
[bundle-src]: https://img.shields.io/bundlephobia/minzip/@deviltea/tiny-state-machine-vue?style=flat&colorA=080f12&colorB=1fa669&label=minzip
[bundle-href]: https://bundlephobia.com/result?p=@deviltea/tiny-state-machine-vue
[license-src]: https://img.shields.io/github/license/DevilTea/deviltea-labs.svg?style=flat&colorA=080f12&colorB=1fa669
[license-href]: https://github.com/DevilTea/deviltea-labs/blob/main/LICENSE
