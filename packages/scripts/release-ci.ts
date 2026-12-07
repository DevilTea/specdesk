import type { CIMode } from './ci-gate.ts'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { assertReleaseTagAllowed, packageEntry, packageIds, workspaceRoot } from './release-package.ts'

const stableVersion = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
const sha = /^[0-9a-f]{40}$/
const repository = 'DevilTea/specdesk'

function git(args: string[], cwd: string) {
	return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 15_000 })
}

export function isForwardStableVersion(before: string, after: string) {
	if (!stableVersion.test(before) || !stableVersion.test(after))
		return false
	const oldParts = before.split('.')
		.map(BigInt)
	const newParts = after.split('.')
		.map(BigInt)
	for (let i = 0; i < 3; i++) {
		if (oldParts[i] !== newParts[i])
			return newParts[i]! > oldParts[i]!
	}
	return false
}

// Compare actual bytes, not branch names, commit subjects or JSON values alone.
// A formatting, mode, dependency, lockfile or other edit invalidates reuse.
export function classifyVersionChange(before: string, after: string, cwd = workspaceRoot) {
	if (!sha.test(before) || !sha.test(after))
		return undefined
	git(['merge-base', '--is-ancestor', before, after], cwd)
	const raw = git(['diff', '--raw', '--no-renames', '--no-abbrev', before, after, '--'], cwd)
	const match = /^:100644 100644 [0-9a-f]{40} [0-9a-f]{40} M\t([^\n]+)\n$/.exec(raw)
	if (!match)
		return undefined
	const id = packageIds.find(id => `${packageEntry(id).directory}/package.json` === match[1])
	if (!id)
		return undefined
	const path = match[1]!
	const oldText = git(['show', `${before}:${path}`], cwd)
	const newText = git(['show', `${after}:${path}`], cwd)
	const oldManifest = JSON.parse(oldText)
	const newManifest = JSON.parse(newText)
	if (oldManifest.name !== packageEntry(id).name || newManifest.name !== oldManifest.name
		|| typeof oldManifest.version !== 'string' || typeof newManifest.version !== 'string'
		|| !isForwardStableVersion(oldManifest.version, newManifest.version)) {
		return undefined
	}
	assertReleaseTagAllowed(id, newManifest.version)
	const versionLine = /^(\s*"version"\s*:\s*)"([^"]+)"(,?[ \t]*)$/gm
	const lines = [...oldText.matchAll(versionLine)]
	if (lines.length !== 1 || lines[0]![2] !== oldManifest.version)
		return undefined
	const expected = oldText.replace(versionLine, (_, prefix, _value, suffix) => `${prefix}"${newManifest.version}"${suffix}`)
	if (expected !== newText)
		return undefined
	return { id, before: oldManifest.version as string, after: newManifest.version as string }
}

export interface WorkflowRun {
	id: number
	head_sha: string
	head_branch: string
	run_attempt?: number
	created_at?: string
	event: string
	status: string
	conclusion: string | null
	head_repository?: { full_name: string }
	path: string
}

export function findVerifiedMainRun(runs: WorkflowRun[], commit: string) {
	const latest = runs.filter(run => run.head_sha === commit
		&& run.head_branch === 'main'
		&& run.event === 'push'
		&& run.head_repository?.full_name.toLowerCase() === repository.toLowerCase()
		&& run.path === '.github/workflows/ci.yml')
		.sort((a, b) => b.id - a.id)[0]
	return latest?.status === 'completed' && latest.conclusion === 'success' ? latest.id : undefined
}

export function verifyMainCI(commit: string) {
	if (!sha.test(commit))
		throw new Error('Expected an exact commit SHA.')
	const result = execFileSync('gh', ['api', `repos/${repository}/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${commit}&per_page=100`], {
		encoding: 'utf8',
		timeout: 30_000,
	})
	const run = findVerifiedMainRun(JSON.parse(result).workflow_runs, commit)
	if (!run)
		throw new Error(`No successful main CI for ${commit}.`)
	return run
}

export interface MergedPullRequest {
	number: number
	merged_at: string | null
	merge_commit_sha: string | null
	base: { ref: string, repo: { full_name: string } }
	head: { ref: string, sha: string, repo: { full_name: string } | null }
}

export interface PullRequestEvidence {
	run: number
	attempt: number
	pr: number
	base: string
	head: string
	checkout: string
	tree: string
}

function github<T>(path: string): T {
	return JSON.parse(execFileSync('gh', ['api', `repos/${repository}/${path}`], {
		encoding: 'utf8',
		timeout: 30_000,
	}))
}

export function matchingMergedPullRequest(pulls: MergedPullRequest[], commit: string) {
	const matches = pulls.filter(pr => pr.merged_at
		&& pr.merge_commit_sha === commit
		&& pr.base.ref === 'main'
		&& pr.base.repo.full_name.toLowerCase() === repository.toLowerCase()
		&& pr.head.repo?.full_name.toLowerCase() === repository.toLowerCase()
		&& sha.test(pr.head.sha))
	return matches.length === 1 ? matches[0] : undefined
}

export function latestPullRequestRun(runs: WorkflowRun[], pr: MergedPullRequest) {
	return runs.filter(run => run.event === 'pull_request'
		&& run.head_sha === pr.head.sha
		&& run.head_branch === pr.head.ref
		&& run.head_repository?.full_name.toLowerCase() === repository.toLowerCase()
		&& run.path === '.github/workflows/ci.yml'
		&& run.created_at && pr.merged_at && Date.parse(run.created_at) <= Date.parse(pr.merged_at))
		.sort((a, b) => b.id - a.id)[0]
}

// A PR run's head_sha is not necessarily the synthetic merge commit
// checked out by its tests. Bind evidence to the actual checkout and run attempt.
export function matchesPullRequestEvidence(evidence: PullRequestEvidence, run: WorkflowRun, pr: MergedPullRequest, tree: string) {
	return Number.isSafeInteger(run.run_attempt) && run.run_attempt! > 0
		&& evidence.run === run.id
		&& evidence.attempt === run.run_attempt
		&& evidence.pr === pr.number
		&& evidence.head === pr.head.sha
		&& sha.test(evidence.base)
		&& sha.test(evidence.checkout)
		&& sha.test(evidence.tree)
		&& evidence.tree === tree
}

function gitTree(commit: string) {
	if (!sha.test(commit))
		throw new Error('Expected an exact commit SHA.')
	const tree = git(['rev-parse', `${commit}^{tree}`], workspaceRoot)
		.trim()
	if (!sha.test(tree))
		throw new Error('Expected an exact Git tree SHA.')
	return tree
}

function recordPullRequestEvidence(path: string) {
	const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH ?? '', 'utf8'))
	const pr = event.pull_request
	const checkout = git(['rev-parse', 'HEAD'], workspaceRoot)
		.trim()
	const base = pr?.base?.sha
	const head = pr?.head?.sha
	const run = Number(process.env.GITHUB_RUN_ID)
	const attempt = Number(process.env.GITHUB_RUN_ATTEMPT)
	if (process.env.GITHUB_EVENT_NAME !== 'pull_request' || pr?.base?.ref !== 'main'
		|| pr?.base?.repo?.full_name.toLowerCase() !== repository.toLowerCase()
		|| pr?.head?.repo?.full_name.toLowerCase() !== repository.toLowerCase()
		|| checkout !== process.env.GITHUB_SHA || !sha.test(base) || !sha.test(head)
		|| !Number.isSafeInteger(pr.number) || !Number.isSafeInteger(run) || run < 1
		|| !Number.isSafeInteger(attempt) || attempt < 1) {
		throw new Error('Invalid pull request checkout context.')
	}
	const parents = git(['show', '-s', '--format=%P', checkout], workspaceRoot)
		.trim()
		.split(' ')
	if (parents.length !== 2 || parents[0] !== base || parents[1] !== head)
		throw new Error('Checkout does not match the pull request merge commit.')
	const evidence: PullRequestEvidence = {
		run,
		attempt,
		pr: pr.number,
		base,
		head,
		checkout,
		tree: gitTree(checkout),
	}
	writeFileSync(path, `${JSON.stringify(evidence)}\n`)
}

function readPullRequestEvidence(run: WorkflowRun) {
	const directory = mkdtempSync(join(tmpdir(), 'ci-evidence-'))
	try {
		execFileSync('gh', ['run', 'download', String(run.id), '--repo', repository, '--name', `pr-ci-evidence-${run.run_attempt}`, '--dir', directory], {
			encoding: 'utf8',
			timeout: 30_000,
			stdio: ['ignore', 'pipe', 'pipe'],
		})
		return JSON.parse(readFileSync(join(directory, 'evidence.json'), 'utf8')) as PullRequestEvidence
	}
	finally {
		rmSync(directory, { recursive: true, force: true })
	}
}

export async function verifyMergedPullRequestCI(before: string, commit: string, waitMs = 0) {
	if (!sha.test(before) || !sha.test(commit))
		throw new Error('Expected exact push commit SHAs.')
	// A multi-commit push is not evidence of a single merged PR. A normal
	// merge or squash has the previous main tip as its first parent.
	const parent = git(['rev-parse', `${commit}^1`], workspaceRoot)
		.trim()
	if (parent !== before)
		throw new Error('Push is not a single main merge/squash commit.')
	const tree = gitTree(commit)
	const pulls = github<MergedPullRequest[]>(`commits/${commit}/pulls?per_page=100`)
	const pr = matchingMergedPullRequest(pulls, commit)
	if (!pr)
		throw new Error('No unambiguous same-repository merged PR for exact main commit.')
	const list = () => github<{ workflow_runs: WorkflowRun[] }>(
		`actions/workflows/ci.yml/runs?event=pull_request&head_sha=${pr.head.sha}&per_page=100`,
	).workflow_runs
	const initial = latestPullRequestRun(list(), pr)
	if (!initial)
		throw new Error('No matching PR CI run.')
	const evidence = readPullRequestEvidence(initial)
	if (!matchesPullRequestEvidence(evidence, initial, pr, tree))
		throw new Error('PR checkout evidence does not match main tree and run attempt.')
	await waitForSuccessfulPullRequestRun(initial, () => latestPullRequestRun(list(), pr), waitMs)
	return { run: initial.id, pr: pr.number, tree }
}

// Only wait for the exact matching run, never a newer or different attempt.
// This avoids starting duplicate automatic checks while the PR CI runs.
export async function waitForSuccessfulPullRequestRun(initial: WorkflowRun, readLatest: () => WorkflowRun | undefined, waitMs: number, pause: (ms: number) => Promise<void> = delay) {
	const deadline = Date.now() + waitMs
	let run = initial
	for (;;) {
		if (run.status === 'completed') {
			if (run.conclusion !== 'success')
				throw new Error(`Matching PR CI did not succeed: ${run.conclusion}`)
			return
		}
		if (Date.now() >= deadline)
			throw new Error('Matching PR CI has not completed within the evidence wait budget.')
		console.log(`Waiting for matching PR CI run ${run.id} (no duplicate tests).`)
		await pause(Math.min(30_000, Math.max(0, deadline - Date.now())))
		const updated = readLatest()
		if (!updated || updated.id !== initial.id || updated.run_attempt !== initial.run_attempt)
			throw new Error('PR CI run or attempt changed during evidence verification.')
		run = updated
	}
}

async function main() {
	const [command, before, after] = process.argv.slice(2)
	if (command === 'record-pr') {
		recordPullRequestEvidence(before ?? '')
		return
	}
	if (command === 'verify-main') {
		console.log(`Verified main CI run ${verifyMainCI(before ?? '')} for ${before}.`)
		return
	}
	if (command !== 'classify' || !process.env.GITHUB_OUTPUT)
		throw new Error('Usage: release-ci.ts classify <base> <head> | verify-main <commit> | record-pr <path>')
	let mode: CIMode = 'full'
	try {
		const change = classifyVersionChange(before ?? '', after ?? '')
		if (change) {
			const run = verifyMainCI(before!)
			console.log(`Verified version-only change: ${change.id} ${change.before} -> ${change.after}, base CI ${run}.`)
			mode = 'version-only'
		}
	}
	catch (error) {
		console.log('Version-only evidence unavailable:', error instanceof Error ? error.message : error)
	}
	if (mode === 'full' && process.env.GITHUB_EVENT_NAME === 'push' && process.env.GITHUB_REF === 'refs/heads/main') {
		try {
			const evidence = await verifyMergedPullRequestCI(before ?? '', after ?? '', 5 * 60_000)
			console.log(`Verified merged PR #${evidence.pr} CI run ${evidence.run} for exact main tree ${evidence.tree}.`)
			mode = 'verified-merge'
		}
		catch (error) {
			console.log('Full CI required:', error instanceof Error ? error.message : error)
		}
	}
	appendFileSync(process.env.GITHUB_OUTPUT, `mode=${mode}\n`)
}

const entrypoint = process.argv[1]
if (entrypoint != null && resolve(entrypoint) === fileURLToPath(import.meta.url))
	await main()
