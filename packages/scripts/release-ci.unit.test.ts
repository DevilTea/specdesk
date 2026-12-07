import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it } from 'vitest'
import { classifyVersionChange, findVerifiedMainRun, isForwardStableVersion, latestPullRequestRun, matchesPullRequestEvidence, matchingMergedPullRequest, waitForSuccessfulPullRequestRun } from './release-ci'
import { workspaceRoot } from './release-package'

const directories: string[] = []
const manifest = (version: string) => `{\n\t"name": "@deviltea/merifold",\n\t"version": "${version}",\n\t"type": "module"\n}\n`

function repo() {
	const cwd = mkdtempSync(join(tmpdir(), 'release-ci-'))
	directories.push(cwd)
	const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
		.trim()
	git('init', '-q')
	git('config', 'user.name', 'Release Test')
	git('config', 'user.email', 'test@example.test')
	git('config', 'core.filemode', 'true')
	const path = join(cwd, 'packages/merifold/package.json')
	mkdirSync(join(cwd, 'packages/merifold'), { recursive: true })
	writeFileSync(path, manifest('0.0.5'))
	writeFileSync(join(cwd, 'pnpm-lock.yaml'), 'baseline\n')
	const commit = () => {
		git('add', '.')
		git('commit', '-qm', 'fixture')
		return git('rev-parse', 'HEAD')
	}
	const base = commit()
	return { cwd, path, base, commit, git }
}

afterEach(() => {
	for (const path of directories.splice(0))
		rmSync(path, { recursive: true, force: true })
})

describe('release change classification', () => {
	it('accepts an exact version-only change for a known package', () => {
		const r = repo()
		writeFileSync(r.path, manifest('0.1.0'))
		expect(classifyVersionChange(r.base, r.commit(), r.cwd))
			.toEqual({ id: 'merifold', before: '0.0.5', after: '0.1.0' })
	})

	it.each(['dependency', 'formatting', 'mode', 'lockfile', 'unknown', 'duplicate', 'source', 'downgrade', 'prerelease'])('requires full CI for %s changes', (kind) => {
		const r = repo()
		writeFileSync(r.path, manifest(kind === 'downgrade' ? '0.0.4' : kind === 'prerelease' ? '0.1.0-rc.1' : '0.1.0'))
		switch (kind) {
			case 'dependency':
				writeFileSync(r.path, manifest('0.1.0')
					.replace('"type": "module"', '"dependencies": {"vue":"3.5.0"}, "type": "module"'))
				break
			case 'formatting':
				writeFileSync(r.path, manifest('0.1.0')
					.replaceAll('\t', '  '))
				break
			case 'mode':
				chmodSync(r.path, 0o755)
				break
			case 'lockfile':
				writeFileSync(join(r.cwd, 'pnpm-lock.yaml'), 'changed\n')
				break
			case 'unknown':
				writeFileSync(r.path, manifest('0.1.0')
					.replace('@deviltea/merifold', '@deviltea/other'))
				break
			case 'duplicate':
				writeFileSync(r.path, manifest('0.1.0')
					.replace('"version": "0.1.0",', '"version": "0.0.5",\n\t"version": "0.1.0",'))
				break
			case 'source':
				writeFileSync(join(r.cwd, 'packages/merifold/index.ts'), 'export const changed = true\n')
				break
		}
		expect(classifyVersionChange(r.base, r.commit(), r.cwd))
			.toBeUndefined()
	})

	it('requires a forward stable version and exact commit IDs', () => {
		expect(isForwardStableVersion('1.9.9', '2.0.0'))
			.toBe(true)
		expect(isForwardStableVersion('1.0.0', '1.0.0'))
			.toBe(false)
		expect(isForwardStableVersion('1.0.0', '0.99.99'))
			.toBe(false)
		expect(isForwardStableVersion('1.0.0', '1.01.0'))
			.toBe(false)
		expect(classifyVersionChange('main', 'HEAD'))
			.toBeUndefined()
	})
})

describe('main CI evidence', () => {
	const commit = 'a'.repeat(40)
	const run = {
		id: 1,
		head_sha: commit,
		head_branch: 'main',
		event: 'push',
		status: 'completed',
		conclusion: 'success',
		head_repository: { full_name: 'DevilTea/specdesk' },
		path: '.github/workflows/ci.yml',
	}
	it('requires successful evidence for the exact main push commit and workflow', () => {
		expect(findVerifiedMainRun([run], commit))
			.toBe(1)
		for (const invalid of [
			{ head_sha: 'b'.repeat(40) },
			{ head_branch: 'release/example' },
			{ event: 'pull_request' },
			{ event: 'workflow_dispatch' },
			{ head_repository: { full_name: 'other/specdesk' } },
			{ path: '.github/workflows/publish.yml' },
			{ status: 'in_progress' },
			{ conclusion: 'failure' },
		]) {
			expect(findVerifiedMainRun([{ ...run, ...invalid }], commit))
				.toBeUndefined()
		}
		expect(findVerifiedMainRun([], commit))
			.toBeUndefined()
	})

	it('does not reuse an older success when the newest matching run failed', () => {
		expect(findVerifiedMainRun([run, { ...run, id: 2, conclusion: 'failure' }], commit))
			.toBeUndefined()
		expect(findVerifiedMainRun([run, { ...run, id: 2 }], commit))
			.toBe(2)
	})
})

describe('merged pull request CI evidence', () => {
	const base = 'a'.repeat(40)
	const head = 'b'.repeat(40)
	const merge = 'c'.repeat(40)
	const checkout = 'd'.repeat(40)
	const tree = 'e'.repeat(40)
	const repository = { full_name: 'DevilTea/specdesk' }
	const pr = {
		number: 109,
		merged_at: '2026-12-02T12:05:06Z',
		merge_commit_sha: merge,
		base: { ref: 'main', repo: repository },
		head: { ref: 'ci/example', sha: head, repo: repository },
	}
	const run = {
		id: 12,
		run_attempt: 1,
		created_at: '2026-12-02T12:02:55Z',
		head_sha: head,
		head_branch: pr.head.ref,
		head_repository: repository,
		event: 'pull_request',
		path: '.github/workflows/ci.yml',
		status: 'completed',
		conclusion: 'success',
	}
	const evidence = { run: run.id, attempt: 1, pr: pr.number, base, head, checkout, tree }

	it('requires a unique merged same-repository PR associated with the exact commit on main', () => {
		expect(matchingMergedPullRequest([pr], merge))
			.toEqual(pr)
		for (const invalid of [
			{ merged_at: null },
			{ merge_commit_sha: base },
			{ base: { ...pr.base, ref: 'other' } },
			{ base: { ...pr.base, repo: { full_name: 'other/specdesk' } } },
			{ head: { ...pr.head, repo: null } },
			{ head: { ...pr.head, repo: { full_name: 'other/specdesk' } } },
			{ head: { ...pr.head, sha: 'not-a-commit' } },
		]) {
			expect(matchingMergedPullRequest([{ ...pr, ...invalid }], merge))
				.toBeUndefined()
		}
		expect(matchingMergedPullRequest([pr, { ...pr, number: 110 }], merge))
			.toBeUndefined()
	})

	it('requires the latest matching PR CI, not a successful run from another event or PR branch', () => {
		expect(latestPullRequestRun([run], pr))
			.toEqual(run)
		for (const invalid of [
			{ event: 'push' },
			{ event: 'workflow_dispatch' },
			{ head_sha: merge },
			{ head_branch: 'other' },
			{ head_repository: { full_name: 'other/specdesk' } },
			{ path: '.github/workflows/compatibility.yml' },
			{ created_at: '2026-12-02T12:06:00Z' },
			{ created_at: 'invalid' },
		]) {
			expect(latestPullRequestRun([{ ...run, ...invalid }], pr))
				.toBeUndefined()
		}
		const newerFailure = { ...run, id: 13, conclusion: 'failure' }
		expect(latestPullRequestRun([run, newerFailure], pr))
			.toEqual(newerFailure)
	})

	it('binds the actual checked-out tree to the run, attempt, PR and head SHA', () => {
		expect(matchesPullRequestEvidence(evidence, run, pr, tree))
			.toBe(true)
		for (const invalid of [
			{ run: 13 },
			{ attempt: 2 },
			{ pr: 110 },
			{ head: merge },
			{ tree: base },
			{ checkout: 'bad-sha' },
			{ base: 'bad-sha' },
		]) {
			expect(matchesPullRequestEvidence({ ...evidence, ...invalid }, run, pr, tree))
				.toBe(false)
		}
		expect(matchesPullRequestEvidence(evidence, run, pr, merge))
			.toBe(false)
		expect(matchesPullRequestEvidence(evidence, { ...run, run_attempt: 2 }, pr, tree))
			.toBe(false)
	})

	it('accepts completed successful CI without polling', async () => {
		await expect(waitForSuccessfulPullRequestRun(run, () => {
			throw new Error('unexpected poll')
		}, 0)).resolves.toBeUndefined()
	})

	it.each(['failure', 'cancelled', 'timed_out', 'skipped'])('rejects terminal %s CI even when the tree matches', async (conclusion) => {
		await expect(waitForSuccessfulPullRequestRun({ ...run, conclusion }, () => run, 0)).rejects.toThrow('did not succeed')
	})

	it('waits for the existing attempt to finish rather than starting new checks', async () => {
		const pending = { ...run, status: 'in_progress', conclusion: null }
		let polls = 0
		await expect(waitForSuccessfulPullRequestRun(pending, () => {
			polls++
			return run
		}, 60_000, async () => {})).resolves.toBeUndefined()
		expect(polls)
			.toBe(1)
	})

	it('fails closed on a missing run, new attempt, new run or exhausted wait budget', async () => {
		const pending = { ...run, status: 'in_progress', conclusion: null }
		for (const latest of [undefined, { ...run, run_attempt: 2 }, { ...run, id: 13 }])
			await expect(waitForSuccessfulPullRequestRun(pending, () => latest, 60_000, async () => {})).rejects.toThrow('changed')
		await expect(waitForSuccessfulPullRequestRun(pending, () => run, 0)).rejects.toThrow('wait budget')
	})
})

describe('pR evidence CLI integration', () => {
	it('records a real merge checkout and reuses only the matching main tree', () => {
		const r = repo()
		const scripts = join(r.cwd, 'packages', 'scripts')
		mkdirSync(scripts, { recursive: true })
		for (const file of ['release-ci.ts', 'release-package.ts'])
			copyFileSync(join(workspaceRoot, 'packages', 'scripts', file), join(scripts, file))
		writeFileSync(join(r.cwd, 'package.json'), JSON.stringify({ type: 'module' }))
		const base = r.commit()
		r.git('branch', '-M', 'main')
		r.git('switch', '-c', 'feature')
		writeFileSync(join(r.cwd, 'feature.ts'), 'export const feature = true\n')
		const head = r.commit()
		r.git('switch', 'main')
		r.git('merge', '--no-ff', '-m', 'synthetic merge', head)
		const checkout = r.git('rev-parse', 'HEAD')
		const tree = r.git('rev-parse', 'HEAD^{tree}')
		const fixture = join(r.cwd, 'fixture')
		mkdirSync(fixture)
		const repository = { full_name: 'DevilTea/specdesk' }
		const event = {
			pull_request: {
				number: 123,
				base: { ref: 'main', sha: base, repo: repository },
				head: { ref: 'feature', sha: head, repo: repository },
			},
		}
		const eventPath = join(fixture, 'event.json')
		const evidencePath = join(fixture, 'evidence.json')
		const output = join(fixture, 'output')
		writeFileSync(eventPath, JSON.stringify(event))
		const run = (args: string[], env: NodeJS.ProcessEnv) => execFileSync(process.execPath, [join(scripts, 'release-ci.ts'), ...args], {
			cwd: r.cwd,
			env: { ...process.env, ...env },
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
		})
		const prEnv = {
			GITHUB_EVENT_NAME: 'pull_request',
			GITHUB_EVENT_PATH: eventPath,
			GITHUB_SHA: checkout,
			GITHUB_RUN_ID: '1234',
			GITHUB_RUN_ATTEMPT: '1',
		}
		run(['record-pr', evidencePath], prEnv)
		expect(JSON.parse(readFileSync(evidencePath, 'utf8')))
			.toEqual({
				run: 1234,
				attempt: 1,
				pr: 123,
				base,
				head,
				checkout,
				tree,
			})
		expect(() => run(['record-pr', evidencePath], { ...prEnv, GITHUB_SHA: head }))
			.toThrow('Invalid pull request checkout context')
		const merged = r.git('commit-tree', tree, '-p', base, '-m', 'actual squash')
		expect(merged).not.toBe(checkout)
		const mergedPR = {
			...event.pull_request,
			merged_at: '2026-12-02T12:00:00Z',
			merge_commit_sha: merged,
		}
		const sourceRun = {
			id: 1234,
			run_attempt: 1,
			head_sha: head,
			head_branch: 'feature',
			head_repository: repository,
			created_at: '2026-12-02T11:00:00Z',
			event: 'pull_request',
			path: '.github/workflows/ci.yml',
			status: 'completed',
			conclusion: 'success',
		}
		writeFileSync(join(fixture, 'pr.json'), JSON.stringify([mergedPR]))
		writeFileSync(join(fixture, 'runs.json'), JSON.stringify({ workflow_runs: [sourceRun] }))
		const gh = join(fixture, 'gh')
		writeFileSync(gh, `#!/bin/sh
set -eu
case "$1" in
  api)
    case "$2" in
      */pulls?*) cat "$CI_FIXTURE/pr.json" ;;
      */runs?*) cat "$CI_FIXTURE/runs.json" ;;
      *) exit 1 ;;
    esac ;;
  run)
    [ "$2" = download ] && [ "$3" = 1234 ] && [ "$4" = --repo ] && [ "$5" = DevilTea/specdesk ] && [ "$6" = --name ] && [ "$7" = pr-ci-evidence-1 ] && [ "$8" = --dir ]
    cp "$CI_FIXTURE/evidence.json" "$9/evidence.json" ;;
  *) exit 1 ;;
esac
`)
		chmodSync(gh, 0o755)
		const mainEnv = {
			PATH: `${fixture}:${process.env.PATH}`,
			CI_FIXTURE: fixture,
			GITHUB_EVENT_NAME: 'push',
			GITHUB_REF: 'refs/heads/main',
			GITHUB_OUTPUT: output,
		}
		run(['classify', base, merged], mainEnv)
		expect(readFileSync(output, 'utf8'))
			.toBe('mode=verified-merge\n')
		writeFileSync(join(fixture, 'runs.json'), JSON.stringify({ workflow_runs: [{ ...sourceRun, conclusion: 'failure' }] }))
		run(['classify', base, merged], mainEnv)
		expect(readFileSync(output, 'utf8'))
			.toBe('mode=verified-merge\nmode=full\n')
		writeFileSync(join(fixture, 'runs.json'), JSON.stringify({ workflow_runs: [sourceRun] }))
		writeFileSync(evidencePath, JSON.stringify({ run: 1234, attempt: 1, pr: 123, base, head, checkout, tree: base }))
		run(['classify', base, merged], mainEnv)
		expect(readFileSync(output, 'utf8'))
			.toBe('mode=verified-merge\nmode=full\nmode=full\n')
	})
})
