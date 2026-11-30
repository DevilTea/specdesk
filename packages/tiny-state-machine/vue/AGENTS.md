# @deviltea/tiny-state-machine-vue contributor guide

## Scope and layout

This ESM-only Vue adapter wraps Core without owning transition rules.

- `src/index.ts` directly re-exports Core and provides `useRuntime(runtime, options?)`.
- `src/index.unit.test.ts` contains colocated tests using actual Vue scopes and reactive effects.
- `tsdown.config.ts` emits ESM and declarations; keep Vue and exact matching Core as external peers. Do not edit generated `dist/`.

`useRuntime` returns readonly computed currentState, isFinal, and isDisposed, typed send, reactive can, and idempotent dispose. Observe only committed root macrosteps and publish snapshot/final coherently. Default ownership is borrowed; active scope disposal unsubscribes, explicit autoDestroy owns the runtime, and outside a scope the caller disposes manually. External destruction marks disposed. Retain the last observed state/final; can returns false and send rejects after disposal. Do not reimplement transition or final semantics. Preserve the exact Core peer version and direct re-exports so both packages share Definition identity.

## Commands

Run from this directory or with `pnpm --filter @deviltea/tiny-state-machine-vue` from the repository root:

```bash
pnpm test
pnpm typecheck
pnpm build
pnpm exec eslint src
```

`test` runs `vitest run`. `typecheck` checks package declarations and tests. The workspace dependency on `@deviltea/tiny-state-machine` must be built/type-correct for package-level integration work.

## Unit-test standard

Use Vitest and colocate unit tests beside source as `*.unit.test.ts`. Prefer real Vue effect scopes and reactive tests; use focused mocks for unsubscribe contracts. Test behavior rather than lines executed, and make each test reject semantically similar but wrong implementations:

- assert exact ref initial values, transition synchronization, export identity, calls, and error values;
- cover default/explicit/disabled `autoDestroy`, successful and failing disposal, and inverse paths;
- cover boundaries, negative conditions, error paths, and exact observable output for every changed behavior;
- treat coverage as a diagnostic only: coverage alone is not evidence of correctness.

Do not change the core state-machine behavior here; this package adapts it. Keep Vue and the exact matching Core as external peer dependencies. Core and Vue must always share a version and release together.
