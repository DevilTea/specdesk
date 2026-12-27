import { describe, expect, it } from 'vitest'

import { specStateLayout } from '../app/utils/spec-state'

// 名詞和 Lifecycle 的狀態模型欄位在畫面上寫什麼（17 §9.4）。畫面本身在 workbench-spec-browser.test.ts。

describe('屬於誰、一開始、自己怎麼變', () => {
	it('沒有值、不知道、有值、由外面決定', () => {
		expect(specStateLayout({ initial: null, per: 'system' })).toEqual({ per: { kind: 'system' }, initial: { kind: 'none' } })
		expect(specStateLayout({}, true)).toEqual({ initial: { kind: 'unknown' } })
		expect(specStateLayout({ initial: '0', per: { nounId: { id: 'x', key: 'lampId' } } })).toEqual({ per: { kind: 'noun', id: 'x', key: 'lampId' }, initial: { kind: 'value', text: '0' } })
		expect(specStateLayout({ initial: [], per: { lifecycleId: 'y' } })).toEqual({ per: { kind: 'lifecycle', id: 'y', key: '' }, initial: { kind: 'value', text: '[]' } })
		expect(specStateLayout({ initial: [{ id: 'a' }] })).toEqual({ initial: { kind: 'value', text: '[{id: a}]' } })
		expect(specStateLayout({ outside: 'fixed' })).toEqual({ outside: 'fixed' })
		expect(specStateLayout({ key: 'x' })).toBeUndefined()
	})
})
