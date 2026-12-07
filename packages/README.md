# Independent npm packages

This directory holds npm packages that are developed in this repository and can be used independently of the SpecDesk app:

| Package | Directory | Notes |
| --- | --- | --- |
| [`@deviltea/merifold`](merifold/README.md) | `merifold/` | Finite behavioral specifications. SpecDesk consumes the workspace build through `workspace:*`. |
| [`@deviltea/verdifold`](verdifold/README.md) | `verdifold/` | Verifiable decision graphs. Not yet registered on npm. |

The packages were moved from [`DevilTea/deviltea-labs`](https://github.com/DevilTea/deviltea-labs) at `1cf5f8c9396902b2f22cf5549829fb602b46171c` with their Git history. The source-to-target map for every file and the release handoff are in [docs/packages/README.md](../docs/packages/README.md) (Traditional Chinese).

## Rules

- A package must never import SpecDesk app code (`app/`, `server/`, `src/`, `bin/`) or depend on the repository root configuration. Each package keeps its own English conventions.
- Do not change a package's name, version, exports, files, engines or peer dependencies outside a release.
- Every workspace project has its own `pnpm-lock.yaml` (`sharedWorkspaceLockfile: false` in `pnpm-workspace.yaml`), so package tooling never changes how the SpecDesk app resolves its dependencies.

## Layout

This directory is also a private workspace project, `specdesk-packages` (`package.json`), that replaces the deviltea-labs root for these packages:

- `package.json`: shared development tools (ESLint with `@deviltea/eslint-config`, `@deviltea/tsconfig`, Vitest coverage, StrykerJS, publint, release tooling) and the scripts below.
- `eslint.config.js`: lint rules for everything in this directory.
- `tsconfig.json`: fallback for files no package tsconfig includes; `tsconfig.scripts.json` type-checks `scripts/`.
- `scripts/`: packed-consumer checks (`ci-packages.mjs`, `verify-release-tarball.mjs`, `test-fsm-package.mjs` and its `fixtures/`), release tooling (`release.ts`, `release-package.ts`, `release-ci.ts`, `ci-gate.ts`) and Merifold benchmarks.
- `docs/release-cutover.md`: the deviltea-labs release procedure, kept as a reference.
- Package-specific configuration stays in each package: `vitest.config.ts` (coverage thresholds of 90%), `stryker.config.json` (mutation break threshold of 90).

Package scripts that need these tools (lint, mutation testing, packed-consumer checks) find them only when started through this project, because pnpm adds just the package's own and the repository root's `node_modules/.bin` to `PATH`.

## Commands

From the repository root:

```bash
pnpm packages:check                # build, lint, typecheck, test (coverage) and packed-consumer checks
pnpm packages:lint
pnpm packages:mutation:merifold    # full StrykerJS run
pnpm packages:mutation:verdifold
pnpm --filter @deviltea/merifold test
pnpm --filter @deviltea/verdifold typecheck
```

From this directory, `pnpm run <script>` runs the same `package.json` scripts (`build`, `lint`, `typecheck`, `test`, `test:scripts`, `test:packages`, `release`, `release:tag`).

Publishing to npm is paused for now (owner decision D308): the packages are only used by SpecDesk, but each must stay independently publishable, so keep its manifest, name, version and exports intact and keep the packed-consumer checks passing. When publishing resumes, `.github/workflows/publish-packages.yml` publishes from `merifold@<version>` and `verdifold@<version>` tags, and only after the repository variable `PACKAGES_PUBLISH_ENABLED` is `true`. See [docs/packages/README.md](../docs/packages/README.md) first.
