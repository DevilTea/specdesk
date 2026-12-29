import { rm } from 'node:fs/promises'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { type Chapter, chapterOperations } from './support/real-claims'
import { claimSpace } from './support/state-claim'

// 真實規格的六章裡，4a 要比的 31 條主張（docs/plan/state-model.md §3.3）。只比結論：照那裡寫的，成立 30、不成立 1（B2）。
// 沒有查完的寫出原因；現在只放一個主體，B2 還看不到反例。

vi.setConfig({ testTimeout: 120_000 })

const cleanup: string[] = []
afterEach(async () => { await Promise.all(cleanup.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
const { chapters, build } = await import('../docs/research/2026-12-23-state-model-spike/product/owners.mjs') as { chapters: readonly Chapter[]; build: (chapter: Chapter) => readonly Readonly<{ kind: string; data: Record<string, unknown> }>[] }

const OPEN: Readonly<Record<string, string>> = {
	// 說到「另一把 token」「另一個變更集」：要放好幾個主體。
	b2: 'subjects_too_few(token)',
	e2: 'subjects_too_few(changeSetId)',
	// 清單放再多，都有一步因為放滿被擋、做完會讓「核准數夠不夠」翻面（D571 (3)）。
	f1: 'threshold_not_reached(categories approvals assert#1)',
}

describe('真實規格的主張', () => {
	it.each(chapters.slice(0, 6).map(chapter => [chapter.name, chapter] as const))('%s', async (_, chapter) => {
		const { operations, claims } = chapterOperations(chapter, build)
		const space = await claimSpace(cleanup, operations, claims)
		expect(Object.keys(claims).length).toBeGreaterThan(2)
		for (const key of Object.keys(claims)) {
			const answer = space.ask(key, key === 'f1' ? { maxTime: 3_000 } : {})
			if (OPEN[key]) expect([key, answer]).toEqual([key, `undecided ${OPEN[key]}`])
			else expect([key, answer.split(' ')[0]]).toEqual([key, 'holds'])
		}
	})
})
