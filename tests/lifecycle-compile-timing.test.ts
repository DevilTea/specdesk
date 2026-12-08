import { defineLifecycle, getReachableStateCount, verifyLifecycleAssertions } from 'bedrock/lifecycle'
import { describe, expect, it } from 'vitest'

import { clearDerivedPathsCache, deriveLifecyclePaths } from '../src/platform/semantic/derived-paths'
import { LIFECYCLE_ASSERTION_LIMITS } from '../src/platform/semantic/lifecycle-check'
import { compileLifecycle, type LifecycleNaming } from '../src/platform/semantic/lifecycle-compile'
import type { LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { lintLifecycle } from '../src/platform/semantic/lifecycle-lint'
import { importCrossModel, importFixture } from './support/lifecycle-elements'

// F-04a (6)：slice A 和試作最大的模型兩種名稱的時間比較（F-00 設計提案 §13「編譯名稱的成本沒量」）。只在
// `SPECDESK_LIFECYCLE_TIMING=1` 時執行（時間和機器有關，不當成 CI 的檢查），數字寫進 PR 說明：
//   SPECDESK_LIFECYCLE_TIMING=1 pnpm vitest run tests/lifecycle-compile-timing.test.ts --silent=false --reporter=verbose
// 每一項量中位數：編譯、`defineLifecycle()`、`verifyLifecycleAssertions`、依事件效果的衍生路徑、整合層 lint。

const RUNS = Number(process.env.SPECDESK_LIFECYCLE_TIMING_RUNS ?? 15)

function median(values: number[]): number {
	const sorted = [...values].sort((left, right) => left - right)
	return sorted[Math.floor(sorted.length / 2)]!
}

function time(action: () => void): number {
	const start = performance.now()
	action()
	return performance.now() - start
}

function measure(elements: LifecycleElements, naming: LifecycleNaming) {
	const samples = { compile: [] as number[], define: [] as number[], assertions: [] as number[], derive: [] as number[], lint: [] as number[] }
	let reachable = 0n
	for (let run = 0; run < RUNS; run++) {
		let compiled!: ReturnType<typeof compileLifecycle>
		samples.compile.push(time(() => { compiled = compileLifecycle(elements, naming) }))
		let definition!: ReturnType<typeof defineLifecycle>
		samples.define.push(time(() => { definition = defineLifecycle(compiled.config) }))
		if (!definition.valid) throw new Error('The model is not valid.')
		const valid = definition
		reachable = getReachableStateCount(valid)
		samples.assertions.push(time(() => { verifyLifecycleAssertions(valid, { analysis: LIFECYCLE_ASSERTION_LIMITS }) }))
		clearDerivedPathsCache()
		samples.derive.push(time(() => { deriveLifecyclePaths(compiled.config, { coverage: 'effects' }) }))
		samples.lint.push(time(() => { lintLifecycle(compiled.data, definition) }))
	}
	const result = Object.fromEntries(Object.entries(samples).map(([name, values]) => [name, median(values)])) as Record<keyof typeof samples, number>
	return { ...result, total: result.compile + result.define + result.assertions + result.derive + result.lint, reachable: Number(reachable), bytes: JSON.stringify(compileLifecycle(elements, naming).config).length }
}

describe.skipIf(process.env.SPECDESK_LIFECYCLE_TIMING !== '1')('兩種名稱的時間比較（F-04a (6)）', () => {
	it('slice A 最終模型和試作最大的模型', () => {
		const rows: string[] = ['| 模型 | 名稱 | 可達狀態 | Config 位元組 | 編譯 | define() | assertion | 衍生路徑 | lint | 合計 |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |']
		for (const [name, elements] of [['slice A 最終模型', importFixture('slice-a-final')], ['試作最大的模型（cross）', importCrossModel()]] as const) {
			// 先各跑一輪暖身（JIT），再量。
			measure(elements, 'key')
			measure(elements, 'id')
			for (const naming of ['key', 'id'] as const) {
				const result = measure(elements, naming)
				expect(result.reachable).toBeGreaterThan(0)
				const ms = (value: number) => `${value.toFixed(1)} ms`
				rows.push(`| ${name} | ${naming} | ${result.reachable} | ${result.bytes} | ${ms(result.compile)} | ${ms(result.define)} | ${ms(result.assertions)} | ${ms(result.derive)} | ${ms(result.lint)} | ${ms(result.total)} |`)
			}
		}
		console.log(`中位數，各 ${RUNS} 次（Node ${process.version}）\n${rows.join('\n')}`)
	})
})
