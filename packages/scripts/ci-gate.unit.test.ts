import type { CIGateInput } from './ci-gate'
import { describe, expect, it } from 'vitest'
import { assertCIGate } from './ci-gate'

const full: CIGateInput = {
	mode: 'full',
	classifier: 'success',
	quality: 'success',
	runtime: 'success',
	artifact: 'success',
	event: 'pull_request',
	ref: 'refs/pull/111/merge',
	baseRef: 'main',
}
const reused = { ...full, quality: 'skipped', runtime: 'skipped', artifact: 'skipped' }

describe('cI Gate', () => {
	it('requires every validation job to succeed in full mode', () => {
		expect(() => assertCIGate(full)).not.toThrow()
		for (const job of ['quality', 'runtime', 'artifact'] as const) {
			for (const result of ['failure', 'cancelled', 'skipped', '']) {
				expect(() => assertCIGate({ ...full, [job]: result }))
					.toThrow(job)
			}
		}
	})

	it('requires verified classification in all modes', () => {
		for (const classifier of ['failure', 'skipped', 'cancelled', '']) {
			expect(() => assertCIGate({ ...reused, mode: 'version-only', classifier }))
				.toThrow('classification')
		}
		expect(() => assertCIGate({ ...full, mode: '' }))
			.toThrow('Unknown')
	})

	it('accepts only an explicit version-only classification on a main PR or push', () => {
		const input = { ...reused, mode: 'version-only' }
		expect(() => assertCIGate(input)).not.toThrow()
		expect(() => assertCIGate({ ...input, event: 'push', ref: 'refs/heads/main' })).not.toThrow()
		expect(() => assertCIGate({ ...input, baseRef: 'other' }))
			.toThrow('event')
		expect(() => assertCIGate({ ...input, event: 'workflow_dispatch' }))
			.toThrow('event')
	})

	it('accepts verified-merge only on main pushes and only with all suites skipped', () => {
		const input = { ...reused, mode: 'verified-merge', event: 'push', ref: 'refs/heads/main' }
		expect(() => assertCIGate(input)).not.toThrow()
		expect(() => assertCIGate({ ...input, event: 'pull_request' }))
			.toThrow('main pushes')
		expect(() => assertCIGate({ ...input, ref: 'refs/heads/other' }))
			.toThrow('main pushes')
		for (const job of ['quality', 'runtime', 'artifact'] as const) {
			for (const result of ['failure', 'cancelled', 'success', '']) {
				expect(() => assertCIGate({ ...input, [job]: result }))
					.toThrow(job)
			}
		}
	})
})
