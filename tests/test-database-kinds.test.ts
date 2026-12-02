import { describe, expect, it } from 'vitest'

import { parseTestDatabaseKinds } from './support/database'

// 測試輔助的開關（tests/support/database.ts）：SPECDESK_TEST_DATABASE_KINDS 決定一次執行測哪幾種資料庫。CI 的
// PostgreSQL job 設成 postgres，只跑 PostgreSQL 的變體；拼錯或缺網址時必須直接失敗，不能默默少測一種。

const URL = 'postgres://specdesk:secret@127.0.0.1:5432/specdesk_test'

describe('SPECDESK_TEST_DATABASE_KINDS', () => {
	it('tests SQLite only without a database URL, and both kinds with one, when unset or empty', () => {
		expect(parseTestDatabaseKinds(undefined, undefined)).toEqual(['sqlite'])
		expect(parseTestDatabaseKinds(undefined, URL)).toEqual(['sqlite', 'postgres'])
		expect(parseTestDatabaseKinds(' , ', URL)).toEqual(['sqlite', 'postgres'])
	})

	it('narrows the run to the kinds it lists, in a fixed order and once each', () => {
		expect(parseTestDatabaseKinds('postgres', URL)).toEqual(['postgres'])
		expect(parseTestDatabaseKinds('sqlite', URL)).toEqual(['sqlite'])
		expect(parseTestDatabaseKinds(' postgres , sqlite,postgres ', URL)).toEqual(['sqlite', 'postgres'])
	})

	it('refuses an unknown kind, and postgres without a database URL', () => {
		expect(() => parseTestDatabaseKinds('postgresql', URL)).toThrow(/unknown database kinds: postgresql/u)
		expect(() => parseTestDatabaseKinds('postgres', undefined)).toThrow(/SPECDESK_TEST_DATABASE_URL is not set/u)
	})
})
