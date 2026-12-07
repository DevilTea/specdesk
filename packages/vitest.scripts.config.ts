import { defineConfig } from 'vitest/config'

// Unit tests for the package release tooling in scripts/ (the deviltea-labs root
// vitest.config.ts included scripts/**/*.unit.test.ts next to the package tests).
export default defineConfig({
	test: {
		include: ['scripts/**/*.unit.test.ts'],
	},
})
