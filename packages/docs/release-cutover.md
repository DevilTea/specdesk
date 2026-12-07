# Release cutover

The workspace uses independent package versioning, with a centralized release flow. Established packages publish only in GitHub Actions through npm Trusted
Publishing (OIDC); one-time registry bootstrap procedures are documented below. No npm credentials or long-lived npm token are stored in
this repository.

Version bumps are driven locally by `pnpm release`, because GitHub Actions
cannot open pull requests in this repository (the "Allow GitHub Actions to
create and approve pull requests" setting is disabled), and because branches,
tags, and pull requests created with `GITHUB_TOKEN` do not trigger further
workflow runs. Driving the bump from a workstation keeps the release pull
request under normal CI and keeps the publish workflow triggered by a real tag
push.

## Trusted Publishing

Trusted Publisher configuration uses owner `DevilTea`, repository
`deviltea-labs`, workflow `publish.yml`, and no GitHub environment. Configure the Spec Tool and Verdifold Trusted Publishers after their initial registry publishes:

| npm package | Release identifier | Tag example |
| --- | --- | --- |
| `@deviltea/eslint-config` | `eslint-config` | `eslint-config@9.0.1` |
| `@deviltea/tsconfig` | `tsconfig` | `tsconfig@1.0.1` |
| `@deviltea/vue-router-middleware` | `vue-router-middleware` | `vue-router-middleware@0.0.5` |
| `vue-temp-var` | `vue-temp-var` | `vue-temp-var@2.0.2` |
| `@deviltea/merifold` | `merifold` | `merifold@<version>` (after bootstrap) |
| `@deviltea/spec-tool` | `spec-tool` | `spec-tool@0.0.2` (first normal tagged release) |
| `@deviltea/verdifold` | `verdifold` | `verdifold@0.1.0` (first functional release) |

`@deviltea/widget-core` and `@deviltea/widget-vue` moved to [`DevilTea/widget`](https://github.com/DevilTea/widget) and are no longer released from this repository.

## First `@deviltea/spec-tool` publish

`@deviltea/spec-tool@0.0.1` is the bootstrap exception to the normal Trusted
Publishing-only flow because the npm package does not exist yet. Perform the
bootstrap only from a clean, up-to-date merged `main`, and build before packing:

```bash
pnpm check
destination="$(mktemp -d)"
pnpm --filter @deviltea/spec-tool build
pnpm --dir packages/spec-tool pack --pack-destination "$destination"
tarball="$(find "$destination" -maxdepth 1 -name '*.tgz' -print -quit)"
test -n "$tarball"
for path in \
  package/package.json \
  package/dist/cli.mjs \
  package/skills/maintain-spec-workspace/SKILL.md \
  package/skills/review-spec-workspace/SKILL.md
do
  tar -tf "$tarball" | grep -Fx "$path"
done
npm publish "$tarball" --access public
```

Publish **that exact verified tarball**. Do not run a plain `pnpm pack` from a
fresh checkout before the build: `dist/` is generated and contains the published
`spec` executable. This bootstrap publish cannot carry npm provenance because
provenance requires a supported cloud CI runner. Then configure `publish.yml` as
the Trusted Publisher; subsequent GitHub Actions publishes receive provenance
automatically. The manual `0.0.1` bootstrap is intentionally **not tagged**: a
`spec-tool@0.0.1` tag would trigger `publish.yml` and attempt to publish the
already-existing version again. The next Spec Tool version uses the normal
tag-driven release flow after Trusted Publishing is configured.

## Merifold migration and first publish

Merifold replaces the two Tiny State Machine packages with one package and an
optional Vue peer. Existing legacy tags and npm versions remain untouched.
The first version and publish require separate owner authorization. Before
using the normal tag workflow, establish the new npm package using an explicitly
authorized first-publish procedure, verify the installed registry artifact
(with and without Vue), and configure Trusted Publishing for the new name.
Do not deprecate either legacy package until the new registry artifact passes
verification. Do not create a tag for a version already manually published.

## Verdifold registration placeholder

The manual `@deviltea/verdifold@0.0.0` release registers the npm package name
for Trusted Publishing. It contains only a minimal package manifest, MIT
license and README identifying the package as a non-functional placeholder.
Pack it from an isolated temporary directory outside the workspace, inspect
the exact tarball, and publish it with public access using interactive npm
authentication. Do not change the workspace package version or tag the
placeholder. Verify the registry version and configure the Trusted Publisher
with the settings above.

The functional Verdifold package remains at `0.1.0` in the workspace.
Complete R0.5 before authorizing the first functional release via the
normal tag workflow and successful main CI. The registration placeholder
does not authorize a functional release.

## Release CI policy

A release-only change is a forward stable version bump in exactly one known package manifest. The classifier compares the actual Git trees and accepts only the version field replacement (including unchanged file mode, lockfile, dependencies and all other bytes). Prereleases, formatting changes, and any other edits take the full CI path on PRs. The base must have a successful CI workflow run for its exact SHA on a push to main. Missing, failed or unavailable evidence takes the full CI path; the branch name is not evidence. The same rule applies to PR merge trees and main pushes. Ordinary PRs and manual CI dispatch retain the complete Linux validation plan. A successful classification emits one explicit mode: `full`, `version-only`, or `verified-merge`.

On PRs from this repository targeting main, the classifier records the actual synthetic merge checkout, Git tree, PR head, run ID and run attempt in a GitHub Actions artifact. On a single main merge/squash push, CI may reuse the latest matching PR run only when the GitHub API identifies the merged PR for the exact main commit, the evidence belongs to that run and attempt, the tested Git tree equals the main tree, and the entire source workflow succeeds. This includes all automatic validation jobs but not separate optional workflows. If that PR run is still executing, the classifier waits for the same attempt for up to five minutes instead of starting duplicate suites. Missing/expired evidence, changed attempts, unmatched trees, forks, multi-commit pushes, failed CI or timeouts fall back to full Linux CI. This wait occupies a lightweight Linux runner; to avoid even that cost, merge only after PR CI finishes. The required `CI Gate` always evaluates the classifier and all validation job results. In full mode every validation job must succeed; in a verified reuse mode all three validation jobs must be skipped, and the event must be eligible for that mode. A failed classifier, unexpected skip, failure, cancellation, or unknown mode cannot pass the gate. The single required check is `CI Gate`; all other branch protections remain in force.

Node 24 runs `pnpm check`: workspace build (including Docs), lint, package/Docs/root-script typechecks, unit tests with coverage, exact packed-consumer checks for all registered publishable packages, Spec Tool compiled integration tests, and both baseline and latest supported ESLint/TypeScript consumer contracts. Each package is built and packed once in this job; the already-verified Spec Tool tarball is uploaded. Node 22 runs `pnpm check:runtime`: publishable-package builds, runtime unit tests without coverage/typecheck reporting, baseline packed-consumer contracts and Spec Tool compiled integration tests. Required typechecks internal to a package build are still performed. A separate Node 22 job installs and exercises the exact Spec Tool tarball produced by Node 24. The ordinary CI gate verifies all three jobs.

A successful fast-path main run may serve as evidence for a subsequent version-only change because it validated the preceding main CI. The release tag command and publish workflow independently require successful CI evidence for the exact main commit. Missing evidence blocks publishing; it does not trigger a duplicate workspace test run.

Publish builds only the target package (JSON-only packages need no build), packs once, checks the exact tarball manifest and exports, runs Publint on that tarball, and executes the target package packed consumer contract against the same bytes. Spec Tool, Merifold, Verdifold, ESLint config and tsconfig reuse their existing consumer contracts; the two Vue utilities install the packed artifact with their peers and check the public runtime entry. The verified tarball is then published through OIDC.

## Optional mutation testing

Mutation testing runs only through the independent manual `mutation.yml` workflow or the local `pnpm test:mutation` command. It is not part of automatic PR/main CI, manual ordinary CI dispatch, merge gates or release evidence. The Stryker configuration, 90% failure threshold, report upload and 40-minute job timeout remain unchanged. Run it for substantial behavioral-model changes, test strategy changes, and targeted reviews of surviving mutants. A successful ordinary CI run does not imply that mutation testing was performed.

## Platform compatibility

Linux is the required automatic CI platform. macOS and Windows packed-consumer CLI checks run only via the separate `compatibility.yml` workflow dispatch, with a choice of platform and Node 22/24 (or both). They are not branch-protection gates or release CI evidence. Run them when changing Spec Tool filesystem, path, symlink, process, CLI, packaging, or supported runtime contracts. The manual workflow builds the same Linux-produced Spec Tool tarball and exercises the existing installed-consumer smoke test on the selected platforms.

## Release procedure

The normal release commands require a local [GitHub CLI](https://cli.github.com)
installation authenticated with `gh auth login`.

1. From a clean, up-to-date `main`, run `pnpm release <package> <release>`,
   where `<release>` is a Bumpp release type (`patch`, `minor`, `major`,
   `prerelease`) or an exact version. The command bumps the package, commits it
   on `release/<package>/v<version>`, pushes that branch, opens its pull
   request, enables auto-merge (squash), and switches back to `main`.
2. Wait for the pull request. It triggers CI because it is created by a real account rather than
   `GITHUB_TOKEN`. Proven version-only changes take the fast path; otherwise
   full CI runs. Auto-merge squashes the PR into `main` when required checks pass. Disable auto-merge on the pull
   request if it needs manual review instead.
3. Run `pnpm release:tag <package>`. It fast-forwards local `main`, refuses to
   reuse an existing tag or tag a commit without successful main CI, and pushes the annotated package-prefixed tag, for
   example `eslint-config@9.0.1`.
4. **Publish package** (`publish.yml`) verifies that the tagged commit is on
   `main`, verifies the tag and package version match, checks successful main CI for the exact commit, builds the target package,
   verifies its exact packed consumer artifact, and publishes to npm with provenance.

Both commands accept `--yes` to skip their confirmation prompt. `pnpm release`
refuses to run when the working tree is dirty, when the current branch is not
`main`, when `main` is out of sync with `origin/main`, or when the target tag or
release branch already exists. Nothing is pushed until the confirmation is
accepted; a declined prompt restores all bumped manifests.

`scripts/release-package.ts` remains the single source of truth for the package
table and is also invoked as a CLI by `publish.yml`.

For established packages, the first automated release remains the final operational
check for Trusted Publisher configuration and npm provenance. For `@deviltea/spec-tool`,
the manual `0.0.1` bootstrap establishes the package first; the next GitHub Actions
release performs that Trusted Publisher/provenance check. Do not use an npm token as a
fallback if trusted publishing fails.
