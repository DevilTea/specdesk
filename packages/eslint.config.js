// @ts-check
import deviltea from '@deviltea/eslint-config'

export default deviltea({
	ignores: [
		'**/dist/**',
		'**/coverage/**',
		'**/reports/mutation/**',
		'**/.stryker-tmp/**',
		// 凍結的第三方 spike 證據，照記錄時的樣子逐 byte 保留。
		'bedrock/research/lifecycle/specdesk-lifecycle-spike/**',
	],
}, {
	files: ['*/package.json'],
	rules: {
		'pnpm/json-enforce-catalog': 'off',
	},
})
