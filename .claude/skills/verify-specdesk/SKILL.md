---
name: verify-specdesk
description: Launch the real specdesk Workbench on an empty, private data directory, drive it in a browser the way a user does, keep screenshots, traces and Git-side proof, and tear everything down. Use to prove that a change to the Workbench, the HTTP API, the MCP tools or the change set and merge flow works in the running app, or when asked to run, screenshot or verify specdesk. Not a replacement for `pnpm check`.
---

# Verify specdesk

The surface is the Workbench (Nuxt SPA served by the built Nitro server), plus the MCP endpoint Agents use. Verification runs the production build, with accounts created by the real CLI and a local bare Git repository as each project's remote.

Run everything from the repository root (or the root of your worktree) after `pnpm install`. One helper does the mechanical parts:

```bash
V=.claude/skills/verify-specdesk/scripts/verify.mjs
```

It reuses the test harness (`tests/support/acceptance-server.ts`, `database.ts`, `global-setup.ts`, `g0.ts`). Change behavior there, not in a copy here.

## Launch

```bash
node $V launch
```

1. Runs `scripts/build.mjs --if-stale`: nothing when the build matches the sources, about a minute otherwise.
2. Starts `.output/server/index.mjs` in the background on a free loopback port, with a new, empty data directory and a throwaway `SPECDESK_SECRET_KEY`. Your own `SPECDESK_*` variables and `~/.specdesk` are not used.
3. Waits until the server listens and `/api/health` answers 200 (migrations done), then creates `verify-admin` (platform administrator) and `verify-reviewer` with `specdesk account create` and proves both can sign in.

It prints `ready` with the origin, the run id and the evidence directory only after step 3. There are no projects yet; journeys create their own. Credentials are in `node_modules/.cache/verify-specdesk/<run>/instance.json`.

Several runs can exist side by side, each with its own port and data. Then pass `--run <id>` to the other commands.

If launch fails it cleans up after itself and names `launch.log`. `Executable doesn't exist` from Playwright means `pnpm exec playwright install chromium`.

## Doctor

```bash
node $V doctor
```

Read-only. Exits non-zero unless the process is alive, the port is held by this run, health is 200, a signed-out session is refused, the build matches the sources, the instance runs that build, and its data directory is private. Run it first whenever something looks off. If it reports a build or source mismatch, clean up and launch again: the instance does not reload code.

## Drive

```bash
node $V drive change-set
```

Pick the journey from the [feature map](features/README.md) that covers what you changed. Journeys are independent of each other and can run in parallel against one instance.

For a change no journey covers, write one and pass its path. Keep a one-off in the session scratch directory and import by absolute path; if it is worth keeping, add it to `journeys/` with a feature file.

```ts
import type { Journey } from '<repo>/.claude/skills/verify-specdesk/scripts/journey'

export default async function inbox({ accounts, browse, signIn, step, check }: Journey): Promise<void> {
	const page = await browse('admin')
	await signIn(page, accounts.admin)
	await step('Open the project list', page, () => page.goto('/'))
	check('the list is empty', await page.locator('[data-projects-empty]').count(), 1)
}
```

- `browse(label)` opens a separate browser profile; use one per person.
- `step(title, page, run)` performs one user action, waits for its visible result, and takes a screenshot.
- `check(claim, actual, expected)` records an observation and fails on a mismatch.
- `connectProject` in `scripts/project-steps.ts` creates and connects a project through the UI.

Selectors: prefer the `data-*` hooks the app already has; `tests/workbench-*-browser.test.ts` shows most of them in use. Two traps when copying from those tests: they usually set Author mode, while a new user starts in Reading mode, which hides commits, met checklist items and full decision tables; and many fake API responses with `page.route`, which a journey must not do.

## Evidence

Everything lands in `test-results/verify-specdesk/<run>/` (ignored by Git):

- `launch.log`, and `server.log` once cleanup has stopped the server (missing if the instance process was killed)
- `<journey>-<time>/NN-<step>.png`: the screen after each step, and at the failure
- `<journey>-<time>/steps.jsonl`: each step with its URL, each check with actual and expected values
- `<journey>-<time>/trace-<label>.zip`: every action with before and after snapshots; open with `pnpm exec playwright show-trace <file>`
- `<journey>-<time>/result.json`: pass or fail, uncaught page errors and 5xx responses (either one fails the journey)

A proof needs all of these:

- The real user path: browser, CLI or MCP. Direct API calls and Git commands are for observing, not for performing the step being proved.
- The action and the resulting state, not only the last screen.
- The side effect as well as the screen: the commit on the remote, the clone on disk, the server session.
- Nothing mocked. The remote is a local bare repository (`SPECDESK_ALLOW_LOCAL_REMOTES`), so SSH, HTTPS credentials and Git host behavior are not covered; say so when they matter.

Look at the screenshots before claiming something looks right. The evidence contains credentials of the deleted instance only. It goes away with the worktree and `playwright test` may empty `test-results/`, so copy out what you need to keep.

## Cleanup

```bash
node $V cleanup
```

Always run it, also after a failed journey. It sends SIGTERM to the process this run started (SIGKILL to its process group only if that times out), then deletes the run's scratch directory (data directory, remotes) and its `node_modules/.cache/verify-specdesk/<run>`. It finds processes by the recorded process group, never by name. If something survives, it deletes nothing and says so. The evidence stays, and cleanup prints where.

The build output is kept for the next launch.

## Maintenance

When the app changes a mapped flow, update its journey and feature file in the same change. If a journey fails because the app is wrong, leave the journey alone and report it. ESLint ignores `.claude/`, so check edited scripts yourself:

```bash
pnpm exec eslint --no-ignore .claude/skills/verify-specdesk
```

Adapted from [create-verification-skill](https://github.com/cursor/plugins/blob/main/pstack/skills/create-verification-skill/SKILL.md) in pstack by Lauren Tan (MIT).
