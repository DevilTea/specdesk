import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it } from 'vitest'

// 規則（P0-04、D120：資料庫測試在 SQLite 和 PostgreSQL 兩邊都跑）：CI 的 PostgreSQL job 只跑 `pnpm test:postgres`
// 篩選到的測試檔，所以一個測試檔只要可能用到 PostgreSQL（引用 TEST_DATABASE_KINDS、TEST_DATABASE_URL，或用
// 字面值 'sqlite' 以外的參數呼叫 createTestDatabase），路徑就必須符合 `test:postgres` 的篩選條件。否則它在 CI
// 只會跑 SQLite，PostgreSQL 的覆蓋默默消失。
// 反過來，篩選條件也不收用不到 PostgreSQL 的測試檔：那些測試在 check job 已經跑過，PostgreSQL job 再跑一次只是重複。

const ROOT = join(import.meta.dirname, '..')

function testFiles(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name)
		if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : testFiles(path)
		return entry.name.endsWith('.test.ts') ? [relative(ROOT, path)] : []
	})
}

/** `test:postgres` 交給 `vitest run` 的路徑篩選條件（Vitest 以子字串比對路徑）。 */
function postgresFilters(): string[] {
	const script = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts['test:postgres'] ?? ''
	const run = /vitest run((?:\s+[^\s&|;]+)*)/u.exec(script)?.[1] ?? ''
	return run.trim().split(/\s+/u).filter(token => token !== '' && !token.startsWith('-'))
}

/** 這個測試檔是否引用資料庫的測試輔助（tests/support/database.ts），不論相對路徑怎麼寫（`./support/database`、`../support/database.ts`）。 */
function importsDatabaseSupport(source: string): boolean {
	return /from '(?:\.{1,2}\/)+(?:[\w.-]+\/)*support\/database(?:\.[cm]?[jt]s)?'/u.test(source)
}

/** 這個測試檔是否可能用到 PostgreSQL。 */
function usesPostgres(source: string): boolean {
	if (/\bTEST_DATABASE_(?:KINDS|URL)\b/u.test(source)) return true
	return [...source.matchAll(/createTestDatabase\(\s*([^)]*)\)/gu)].some(match => match[1]!.trim() !== '\'sqlite\'')
}

describe('PostgreSQL test coverage', () => {
	const filters = postgresFilters()
	const files = testFiles(join(ROOT, 'tests'))
	const databaseTests = files.filter(file => importsDatabaseSupport(readFileSync(join(ROOT, file), 'utf8')))

	it('reads the test:postgres filter and finds the database tests', () => {
		expect(filters.length).toBeGreaterThan(0)
		expect(databaseTests).toEqual(expect.arrayContaining(['tests/platform-database.test.ts', 'tests/platform-database-migrations.test.ts', 'tests/platform-database-queries.test.ts']))
	})

	it('runs every test file that can use PostgreSQL in test:postgres', () => {
		const missing = databaseTests.filter(file => usesPostgres(readFileSync(join(ROOT, file), 'utf8')) && !filters.some(filter => file.includes(filter)))
		expect(missing, 'Add these files to the test:postgres filter in package.json').toEqual([])
	})

	it('runs no test file in test:postgres that cannot use PostgreSQL', () => {
		const matched = files.filter(file => filters.some(filter => file.includes(filter)))
		const extra = matched.filter(file => !usesPostgres(readFileSync(join(ROOT, file), 'utf8')))
		expect(extra, 'These files only run on SQLite, which the check job already covers; narrow the test:postgres filter in package.json').toEqual([])
	})

	it('recognizes an import of the database test support through any relative path', () => {
		expect(importsDatabaseSupport('import { x } from \'./support/database\'')).toBe(true)
		expect(importsDatabaseSupport('import { x } from \'../support/database\'')).toBe(true)
		expect(importsDatabaseSupport('import { x } from \'../../tests/support/database.ts\'')).toBe(true)
		expect(importsDatabaseSupport('import { x } from \'./support/database-helpers\'')).toBe(false)
	})

	it('recognizes a test file that can use PostgreSQL', () => {
		expect(usesPostgres('describe.each(TEST_DATABASE_KINDS)(\'x\', () => {})')).toBe(true)
		expect(usesPostgres('await createTestDatabase(kind)')).toBe(true)
		expect(usesPostgres('await createTestDatabase(\'postgres\')')).toBe(true)
		expect(usesPostgres('await createTestDatabase(\'sqlite\')')).toBe(false)
	})
})
