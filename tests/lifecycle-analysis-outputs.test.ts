import { createHash } from 'node:crypto'

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { canonicalJsonStringify } from '../src/domain/canonical-json'
import { isRecord } from '../src/domain/validation'
import { clearEventPathReplayCache, replayEventPath } from '../src/platform/semantic/event-path'
import { checkLifecycle, defineLifecycleModel } from '../src/platform/semantic/lifecycle-check'
import type { LifecycleElements } from '../src/platform/semantic/lifecycle-elements'
import { lifecycleViews, lintLifecycle } from '../src/platform/semantic/lifecycle-lint'
import { lifecycleModelOf, type LifecycleModel } from '../src/platform/semantic/lifecycle-model'
import { legacyLifecycleArbitrary } from './support/lifecycle-arbitrary'
import { elementsOf, importCrossModel, importFixture, LEGACY_LIFECYCLE_FIXTURES } from './support/lifecycle-elements'

// 驗收依據（F-05 (3)，docs/plan/phase-1.md）：specdesk 的 lint 和檢視輸出（對回元素之後）在 bedrock 的能力歸屬（11 §7.4〔推得：D325〕）
// 前後相同。這份快照在改之前產生（四份 fixture、試作的 cross 模型、固定 seed 的隨機 Lifecycle），之後不改內容照樣通過才算相同。
// 比較的輸出：`checkLifecycle` 的結果（位置是存放格式的 JSON pointer，訊息用 `key`）、整合層 lint 的明細、三種檢視（狀態圖、折疊、
// 可用事件表）和 `eventPath` 的重放，名稱都換回元素的 `key`（和 `reads.ts` 的檢視相同的換法）。四份 fixture 和 cross 模型寫出完整的
// 輸出，只有狀態圖和可用事件表的列寫 SHA-256（cross 模型的可用事件表有 40 萬字元）；隨機 Lifecycle 只寫每一份的 SHA-256。不同時
// 重跑改之前的 commit 比對內容。

const RANDOM_SEED = 20_261_208
const RANDOM_RUNS = 400

/** 輸出裡的編譯名稱（`x` 加 32 位十六進位）換成元素的 `key`，物件的 key 也換。 */
function renamed(model: LifecycleModel, value: unknown): unknown {
	if (typeof value === 'string') return value.replaceAll(/x[0-9a-f]{32}/gu, name => model.displayName(name))
	if (Array.isArray(value)) return value.map(item => renamed(model, item))
	if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [renamed(model, key) as string, renamed(model, item)]))
	return value
}

/** 固定 seed 的事件序列：每份 Lifecycle 六條，長度 1–8，從公開事件裡挑（會有走不通的）。 */
function eventSequences(model: LifecycleModel): string[][] {
	const events = [...model.publicEvents.keys()].sort()
	if (events.length === 0) return []
	let state = events.length * 7919
	const next = () => {
		state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
		return state
	}
	return Array.from({ length: 6 }, () => Array.from({ length: 1 + (next() % 8) }, () => events[next() % events.length]!))
}

function outputs(doc: LifecycleElements) {
	const check = checkLifecycle(doc)
	const model = lifecycleModelOf(doc)
	if (!model) return { check }
	const definition = defineLifecycleModel(model.compiled.config)
	const lint = lintLifecycle(model.compiled.data, definition)
	const views = lifecycleViews(model.compiled.data, definition, ['diagrams', 'folded', 'enabled'])
	const lifecycleId = '019a0000-0000-7000-8000-0000000000aa'
	// 診斷的種類（`kind`，D276）是 W-03h1 加上的欄位，不在改之前的輸出裡：比較時拿掉，其他照原樣；種類本身由 tests/event-paths.test.ts 驗。
	const replays = eventSequences(model).map((events) => {
		const replay = replayEventPath({ lifecycleId, events }, { deleted: false, data: doc })
		return { ...replay, findings: replay.findings.map(finding => Object.fromEntries(Object.entries(finding).filter(([key]) => key !== 'kind'))) }
	})
	// 狀態圖上狀態的 title 和敘述（D437）、轉換的公開事件名稱（`titles`，D435 (5)）是之後加上的欄位，不在改之前的輸出裡：比較時拿掉；
	// 本身由 tests/lifecycle-lint.test.ts 驗。
	const diagrams = views.diagrams && { ...views.diagrams, members: views.diagrams.members.map(member => ({
		...member,
		states: member.states.map(state => Object.fromEntries(Object.entries(state).filter(([key]) => key !== 'title' && key !== 'narrative')) as typeof state),
		transitions: member.transitions.map(({ source, event, target }) => ({ source, event, target })),
	})) }
	return {
		check: { status: check.status, findings: check.findings },
		lint: renamed(model, { ...lint, findings: lint.findings.map(item => ({ ...item, path: model.compiled.locateDataPointer(item.path).pointer })) }),
		views: renamed(model, { ...views, ...(diagrams === undefined ? {} : { diagrams }) }) as typeof views,
		replays,
	}
}

/** 寫進快照的形狀：狀態圖和可用事件表的列換成 SHA-256，其他照原樣。 */
function readable(result: ReturnType<typeof outputs>) {
	if (!result.views) return result
	const { diagrams, enabled, folded } = result.views
	return {
		...result,
		views: {
			diagrams: digest(diagrams),
			folded,
			enabled: enabled?.status === 'unavailable' ? enabled : { status: enabled?.status, events: enabled?.events, total: enabled?.total, rowCount: enabled?.rows.length, rows: digest(enabled?.rows) },
		},
	}
}

const digest = (value: unknown) => `sha256:${createHash('sha256').update(canonicalJsonStringify(value as never), 'utf8').digest('hex')}`

describe('Lifecycle lint, views and replay outputs stay the same across the bedrock move (F-05 (3))', () => {
	it('on the four fixtures and the cross model', async () => {
		clearEventPathReplayCache()
		const cases = Object.fromEntries([...LEGACY_LIFECYCLE_FIXTURES.map(name => [name, importFixture(name)] as const), ['cross', importCrossModel()] as const].map(([name, doc]) => [name, readable(outputs(doc))]))
		await expect(`${JSON.stringify(cases, null, 1)}\n`).toMatchFileSnapshot('./__snapshots__/lifecycle-analysis-outputs.fixtures.json')
	})

	it('on random Lifecycles (fixed seed)', async () => {
		clearEventPathReplayCache()
		const samples = fc.sample(legacyLifecycleArbitrary, { seed: RANDOM_SEED, numRuns: RANDOM_RUNS })
		const digests: string[] = []
		for (const [index, legacy] of samples.entries()) {
			let doc: LifecycleElements
			try {
				doc = elementsOf(legacy, index)
			}
			catch {
				digests.push(`${index}: not importable`)
				continue
			}
			digests.push(`${index}: ${digest(outputs(doc))}`)
		}
		await expect(`${digests.join('\n')}\n`).toMatchFileSnapshot('./__snapshots__/lifecycle-analysis-outputs.random.txt')
	}, 120_000)
})
