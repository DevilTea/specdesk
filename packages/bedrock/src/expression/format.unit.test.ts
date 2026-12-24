import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import * as expression from './index'

const root = new URL('../../', import.meta.url)
const read = (path: string): string => readFileSync(new URL(path, root), 'utf8')
/** 目錄底下（遞迴）除了測試以外的檔案，路徑相對於套件根目錄。 */
function files(directory: string): string[] {
	return readdirSync(new URL(directory, root), { recursive: true, withFileTypes: true })
		.filter(entry => entry.isFile() && !entry.name.endsWith('.unit.test.ts'))
		.map(entry => `${entry.parentPath.slice(new URL(root).pathname.length)}/${entry.name}`)
}

// D344 之前寫的 SpecDesk 字樣（檔案 → 出現次數）。之後由清理的工作項目拿掉；這份清單只能變少，新的文字不能加進來。
// package.json 的 4 次裡有 3 次是 repository 的網址（github.com/DevilTea/specdesk），只有 description 是要清掉的。
const KNOWN_MENTIONS: Readonly<Record<string, number>> = {
	'README.md': 3,
	'docs/decision/README.md': 12,
	'docs/decision/m7-finite-verification.md': 5,
	'docs/decision/m8-comparison.md': 1,
	'docs/decision/m9-flattening-exploration.md': 3,
	'docs/decision/m9-flattening.md': 1,
	'docs/decision/maintainer-handoff.md': 8,
	'docs/decision/r0-spec.md': 1,
	'docs/decision/r0.5-proposal.md': 1,
	'docs/decision/specdesk-integration.md': 5,
	'docs/decision/specdesk-readiness.md': 6,
	'docs/lifecycle/README.md': 5,
	'docs/lifecycle/migration/tiny-state-machine-composition.md': 2,
	'docs/lifecycle/verification/merifold-effects-coverage.md': 5,
	'docs/lifecycle/verification/merifold-projected-alignment.md': 3,
	'docs/lifecycle/verification/merifold-rename.md': 4,
	'docs/lifecycle/verification/merifold-specdesk-lifecycle-evaluation.md': 12,
	'docs/lifecycle/verification/tiny-state-machine-assertions.md': 2,
	'docs/lifecycle/verification/tiny-state-machine-behavioral-diff.md': 2,
	'docs/lifecycle/verification/tiny-state-machine-factorization.md': 4,
	'docs/lifecycle/verification/tiny-state-machine-future-observables.md': 2,
	'docs/lifecycle/verification/tiny-state-machine-test-plans.md': 2,
	'fixtures/decision/specdesk/README.md': 1,
	'package.json': 4,
}

describe('format version and wire format document', () => {
	it('exports the format version that the wire format document describes (D366)', () => {
		expect(expression.EXPRESSION_FORMAT_VERSION)
			.toBe(14)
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

	it('does not mention the application in the public API, the code or the documents (D344)', () => {
		const paths = [...files('src'), ...files('docs'), ...files('fixtures'), 'README.md', 'package.json']
		for (const path of paths) {
			const count = read(path)
				.match(/spec-?desk/giu)?.length ?? 0
			expect(count, path)
				.toBeLessThanOrEqual(KNOWN_MENTIONS[path] ?? 0)
		}
		for (const path of ['src/expression/index.ts', 'src/decision/index.ts', 'docs/expression/README.md', 'docs/expression/wire-format.md', 'docs/decision/wire-format.md']) {
			expect(paths)
				.toContain(path)
		}
	})
})
