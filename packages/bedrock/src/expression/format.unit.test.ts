import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import * as expression from './index'

const root = new URL('../../', import.meta.url)
const read = (path: string): string => readFileSync(new URL(path, root), 'utf8')
function files(directory: string, suffix: string): string[] {
	return readdirSync(new URL(directory, root))
		.filter(name => name.endsWith(suffix) && !name.endsWith('.unit.test.ts'))
		.map(name => `${directory}${name}`)
}

describe('format version and wire format document', () => {
	it('exports the format version that the wire format document describes (D366)', () => {
		expect(expression.EXPRESSION_FORMAT_VERSION)
			.toBe(1)
		expect(read('docs/expression/wire-format.md'))
			.toContain(`**格式版本 ${expression.EXPRESSION_FORMAT_VERSION}**（\`EXPRESSION_FORMAT_VERSION\`）`)
		expect(read('docs/expression/README.md'))
			.toContain(`格式版本 ${expression.EXPRESSION_FORMAT_VERSION}`)
	})

	it('documents every runtime export in the README', () => {
		const readme = read('docs/expression/README.md')
		for (const name of Object.keys(expression)) {
			expect(readme, name)
				.toContain(`\`${name}`)
		}
	})
})

describe('package boundary', () => {
	it('keeps core internal: there is no bedrock/core subpath (D311, D326)', () => {
		const manifest = JSON.parse(read('package.json')) as { exports: Record<string, unknown> }
		expect(Object.keys(manifest.exports)
			.filter(key => key.includes('core')))
			.toEqual([])
	})

	it('does not mention the application in the public API, the core or the documents of expression (D344)', () => {
		for (const path of [...files('src/expression/', '.ts'), ...files('src/core/', '.ts'), ...files('docs/expression/', '.md')])
			expect(read(path), path).not.toMatch(/spec-?desk/iu)
	})
})
