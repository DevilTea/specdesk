import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { type Chapter, chapterOperations } from './support/real-claims'
import { claimSpace } from './support/state-claim'

// 真實規格的六章裡，4a 要比的 31 條主張（docs/plan/state-model.md §3.3）。只比結論：照那裡寫的，成立 30、不成立 1（B2）。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const { chapters, build } = await import('../docs/research/2026-12-23-state-model-spike/product/owners.mjs') as { chapters: readonly Chapter[]; build: (chapter: Chapter) => readonly Readonly<{ kind: string; data: Record<string, unknown> }>[] }

/** 不成立的那一條：另一把 token 太久、設定改短之後。 */
const FAILS = 'b2'
/** 說到別的變更集：真的放兩個才查得出來。 */
const CROWDED: Readonly<Record<string, string>> = { e2: 'changeSetId<=2' }

describe('真實規格的主張', () => {
	it.each(chapters.slice(0, 6).map(chapter => [chapter.name, chapter] as const))('%s', async (_, chapter) => {
		const { operations, claims } = chapterOperations(chapter, build)
		const space = await claimSpace(cleanup, operations, claims)
		expect(Object.keys(claims).length).toBeGreaterThan(2)
		for (const key of Object.keys(claims)) {
			expect([key, space.ask(key).split(' ')[0]]).toEqual([key, key === FAILS ? 'fails' : 'holds'])
			if (CROWDED[key]) expect(space.limits(key)).toEqual([CROWDED[key]])
		}
	})
})
