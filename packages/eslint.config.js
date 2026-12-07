// @ts-check
import deviltea from '@deviltea/eslint-config'

export default deviltea({
	ignores: [
		'**/dist/**',
		'**/coverage/**',
		'**/reports/mutation/**',
		'**/.stryker-tmp/**',
		// Frozen third-party spike evidence; kept byte-for-byte as recorded.
		'merifold/research/specdesk-lifecycle-spike/**',
	],
}, {
	files: ['*/package.json'],
	rules: {
		'pnpm/json-enforce-catalog': 'off',
	},
})
