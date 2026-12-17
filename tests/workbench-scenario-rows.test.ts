import { describe, expect, it } from 'vitest'

import { rowLabel, scenarioRows } from '../app/utils/scenario-rows'

describe('the example rows a Scenario holds, named on the change set page (D357, D449 (5))', () => {
	it('keeps each row’s ID and title and skips anything that is not a row', () => {
		expect(scenarioRows({ examples: { rows: [{ id: 'a', title: 'Over the limit' }, { id: 'b', title: '' }, { title: 'no id' }, null, 'x'] } })).toEqual([{ id: 'a', title: 'Over the limit' }, { id: 'b' }])
		expect(scenarioRows({ examples: null })).toEqual([])
		expect(scenarioRows({ examples: { rows: 'nope' } })).toEqual([])
		expect(scenarioRows(undefined)).toEqual([])
	})

	it('names a row by its title, or by its position when it has none, so rows of one Scenario differ', () => {
		const rows = scenarioRows({ examples: { rows: [{ id: 'a', title: 'Over the limit' }, { id: 'b' }] } })
		expect(rowLabel(rows, 'a')).toEqual({ title: 'Over the limit' })
		expect(rowLabel(rows, 'b')).toEqual({ position: 2 })
		expect(rowLabel(rows, 'c')).toBeUndefined()
	})
})
