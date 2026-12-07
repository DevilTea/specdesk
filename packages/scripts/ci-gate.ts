import { resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

export type CIMode = 'full' | 'version-only' | 'verified-merge'

export interface CIGateInput {
	mode: string
	classifier: string
	quality: string
	runtime: string
	artifact: string
	event: string
	ref: string
	baseRef: string
}

export function assertCIGate(input: CIGateInput) {
	if (input.classifier !== 'success')
		throw new Error('CI classification did not complete successfully.')
	const mainPush = input.event === 'push' && input.ref === 'refs/heads/main'
	const mainPR = input.event === 'pull_request' && input.baseRef === 'main'
	let expected: 'success' | 'skipped'
	switch (input.mode) {
		case 'full':
			expected = 'success'
			break
		case 'version-only':
			if (!mainPR && !mainPush)
				throw new Error('Version-only evidence is not allowed for this event.')
			expected = 'skipped'
			break
		case 'verified-merge':
			if (!mainPush)
				throw new Error('Verified merge evidence is only allowed for main pushes.')
			expected = 'skipped'
			break
		default:
			throw new Error('Unknown CI mode.')
	}
	for (const [job, result] of Object.entries({ quality: input.quality, runtime: input.runtime, artifact: input.artifact })) {
		if (result !== expected)
			throw new Error(`Unexpected ${job} result: ${result}; expected ${expected} in ${input.mode} mode.`)
	}
}

const entrypoint = process.argv[1]
if (entrypoint != null && resolve(entrypoint) === fileURLToPath(import.meta.url)) {
	const env = process.env
	const input = {
		mode: env.CI_MODE ?? '',
		classifier: env.CLASSIFIER_RESULT ?? '',
		quality: env.QUALITY_RESULT ?? '',
		runtime: env.RUNTIME_RESULT ?? '',
		artifact: env.ARTIFACT_RESULT ?? '',
		event: env.GITHUB_EVENT_NAME ?? '',
		ref: env.GITHUB_REF ?? '',
		baseRef: env.GITHUB_BASE_REF ?? '',
	}
	assertCIGate(input)
	console.log(`CI Gate passed: ${input.mode}`)
}
