import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import * as decision from './index'

// 決策表的格式版本和文件（D366，W-03c1 驗收第 1 點）。
const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8')

describe('decision format version and documents', () => {
	it('exports the format version that both format documents describe (D366)', () => {
		expect(decision.DECISION_FORMAT_VERSION)
			.toBe(1)
		for (const path of ['docs/decision/table-format.md', 'docs/decision/wire-format.md']) {
			expect(read(path), path)
				.toContain(`**格式版本 ${decision.DECISION_FORMAT_VERSION}**（\`DECISION_FORMAT_VERSION\`）`)
		}
	})

	it('documents every runtime export in the README', () => {
		const readme = read('docs/decision/README.md')
		for (const name of Object.keys(decision)) {
			expect(readme, name)
				.toContain(`\`${name}\``)
		}
	})

	it('gives the result the format document claims for its example', () => {
		const document = read('docs/decision/table-format.md')
		const example = /## 例子\n\n```json\n([\s\S]+?)\n```/u.exec(document)![1]!
		const defined = decision.defineDecisionTable(JSON.parse(example))
		if (!defined.valid)
			throw new Error(JSON.stringify(defined.diagnostics))
		expect(decision.matchDecisionTable(defined.data, {
			matches: { type: 'boolean', value: false },
			method: { type: 'enum', value: 'cashOnDelivery' },
			total: { type: 'money', currency: 'TWD', value: '20001' },
		}))
			.toEqual({
				success: true,
				status: 'decided',
				matched: ['mismatch', 'codLimit', 'accept'],
				deciding: ['mismatch'],
				infeasible: [],
				outputs: { allowed: { type: 'boolean', value: false }, reason: { type: 'enum', value: 'amountMismatch' } },
			})
	})

	it('gives the result the README claims for its decision table example', () => {
		const shipping = {
			inputs: { weight: { type: 'decimal', scale: 1, min: '0' } },
			outputs: { fee: { type: 'integer' } },
			hitPolicy: 'unique',
			rules: [
				{ id: 'light', when: { weight: { lte: '5' } }, then: { fee: '60' } },
				{ id: 'heavy', when: { weight: { gt: '5' } }, then: { fee: '120' } },
			],
		}
		expect(read('docs/decision/README.md'))
			.toContain(`rules: [\n\t\t{ id: 'light', when: { weight: { lte: '5' } }, then: { fee: '60' } },\n\t\t{ id: 'heavy', when: { weight: { gt: '5' } }, then: { fee: '120' } },\n\t],`)
		const defined = decision.defineDecisionTable(shipping)
		expect(defined.valid && decision.matchDecisionTable(defined.data, { weight: { type: 'decimal', value: '5.1' } }))
			.toEqual({ success: true, status: 'decided', matched: ['heavy'], deciding: ['heavy'], infeasible: [], outputs: { fee: { type: 'integer', value: '120' } } })
	})
})
