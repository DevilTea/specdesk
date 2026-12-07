import { describe, expect, it } from 'vitest'
import { assertReleaseTagAllowed, packageEntry, packageIds, packageTag, verifyTag } from './release-package'

describe('verdifold releases', () => {
	it('registers the package for packed CI and keeps the first npm version untagged', () => {
		expect(packageIds)
			.toContain('verdifold')
		expect(packageEntry('verdifold'))
			.toEqual({ directory: 'packages/verdifold', name: '@deviltea/verdifold' })
		expect(() => assertReleaseTagAllowed('verdifold', '0.0.0'))
			.toThrow('verdifold@0.0.0 is the manual, untagged registration placeholder')
		expect(() => assertReleaseTagAllowed('verdifold', '0.1.0'))
			.not.toThrow()
		expect(() => assertReleaseTagAllowed('verdifold', '0.1.1'))
			.not.toThrow()
	})
})

describe('merifold releases', () => {
	it('keeps the registration placeholder untagged', () => {
		expect(() => assertReleaseTagAllowed('merifold', '0.0.1'))
			.toThrow('merifold@0.0.1 is the manual, untagged registration placeholder')
	})
	it('has one release identifier and rejects legacy names', () => {
		expect(packageIds)
			.toContain('merifold')
		expect(packageEntry('merifold'))
			.toEqual({ directory: 'packages/merifold', name: '@deviltea/merifold' })
		expect(() => packageEntry('tiny-state-machine'))
			.toThrow('Unknown release package')
		expect(() => packageEntry('tiny-state-machine-vue'))
			.toThrow('Unknown release package')
		expect(() => packageEntry('constructor'))
			.toThrow('Unknown release package')
	})
	it('checks the actual manifest and release tag', () => {
		expect(verifyTag(packageTag('merifold')))
			.toBe('merifold')
		expect(() => verifyTag('merifold@0.0.0'))
			.toThrow('does not match')
	})
})
