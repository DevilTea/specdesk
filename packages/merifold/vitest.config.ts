import { configDefaults, defineConfig } from 'vitest/config'

// Coverage and type-test settings moved from the deviltea-labs root vitest.config.ts
// (DevilTea/deviltea-labs@1cf5f8c), scoped to this package's published runtime source.
export default defineConfig({
	test: {
		// Package-local mutation sandboxes contain copied and instrumented tests.
		exclude: [...configDefaults.exclude, '**/.stryker-tmp/**'],
		include: ['src/**/*.unit.test.ts'],
		coverage: {
			enabled: true,
			provider: 'v8',
			include: ['src/**/*.ts'],
			exclude: [
				'**/*.unit.test.ts',
				'**/.stryker-tmp/**',
				'**/dist/**',
			],
			excludeAfterRemap: true,
			// CI/agent environments default the text reporter to skip complete files.
			// Keep them visible so this is a per-file report, not just a summary.
			reporter: [
				['text', { skipFull: false }],
				'html',
				'clover',
				'json',
			],
			thresholds: {
				branches: 90,
				functions: 90,
				lines: 90,
				statements: 90,
			},
		},
		typecheck: {
			enabled: true,
		},
	},
})
