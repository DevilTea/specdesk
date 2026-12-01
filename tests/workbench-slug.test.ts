import { describe, expect, it } from 'vitest'
import { SLUG_SHAPE, suggestSlug } from '../app/utils/slug'

// 驗收依據：D196 的 slug 格式（1–40 個小寫英數字和 `-`，開頭和結尾是英數字）。建議的 slug 一定符合格式（或是空的）。
describe('the slug the Workbench suggests from a project name (D196)', () => {
	it('drops combining marks instead of splitting the word', () => {
		expect(suggestSlug('Résumé')).toBe('resume')
		expect(suggestSlug('Crème Brûlée Shop')).toBe('creme-brulee-shop')
	})

	it('keeps lowercase letters, digits and single hyphens, at most 40 characters', () => {
		expect(suggestSlug('  PR2 -- Alpha_Beta!! ')).toBe('pr2-alpha-beta')
		const long = suggestSlug('a'.repeat(39) + ' b')
		expect(long.length).toBeLessThanOrEqual(40)
		expect(SLUG_SHAPE.test(long)).toBe(true)
		expect(suggestSlug('規格平台')).toBe('')
	})
})
