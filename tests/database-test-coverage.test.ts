import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it } from 'vitest'

import { CI_SHARDS, POSTGRES_TEST_FILES, shardFiles } from '../scripts/test-plan.mjs'

// 規則（P0-04、D120：資料庫測試在 SQLite 和 PostgreSQL 兩邊都跑）：CI 的 PostgreSQL job 只跑測試組 postgres 的測試檔
// （scripts/test-plan.mjs 的 POSTGRES_TEST_FILES；`pnpm test:postgres` 和 CI 的各片都從這份清單分配），所以一個測試檔
// 只要可能用到 PostgreSQL（引用 TEST_DATABASE_KINDS、TEST_DATABASE_URL，或用字面值 'sqlite' 以外的參數呼叫
// createTestDatabase），就必須列在清單裡。否則它在 CI 只會跑 SQLite，PostgreSQL 的覆蓋默默消失。
// 反過來，清單也不收用不到 PostgreSQL 的測試檔：那些測試在 test job 已經跑過，PostgreSQL job 再跑一次只是重複。
// CI 把清單分成 CI_SHARDS.postgres 片，每個檔案剛好落在一片（下面最後一個測試；tests/test-plan.test.ts 檢查所有測試組）。

const ROOT = join(import.meta.dirname, '..')

function testFiles(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name)
		if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : testFiles(path)
		return entry.name.endsWith('.test.ts') ? [relative(ROOT, path)] : []
	})
}

/** `pnpm test:postgres` 是否跑測試組 postgres（scripts/test-run.mjs postgres），也就是 POSTGRES_TEST_FILES。 */
function testPostgresRunsTheSuite(): boolean {
	const script = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts['test:postgres'] ?? ''
	return /^node \.\/scripts\/test-run\.mjs postgres$/u.test(script)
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
	const listed = [...POSTGRES_TEST_FILES]
	const files = testFiles(join(ROOT, 'tests'))
	const databaseTests = files.filter(file => importsDatabaseSupport(readFileSync(join(ROOT, file), 'utf8')))

	it('reads the postgres suite and finds the database tests', () => {
		expect(testPostgresRunsTheSuite(), 'pnpm test:postgres must run node ./scripts/test-run.mjs postgres').toBe(true)
		expect(listed.length).toBeGreaterThan(0)
		expect(new Set(listed).size, 'POSTGRES_TEST_FILES lists a file twice').toBe(listed.length)
		expect(databaseTests).toEqual(expect.arrayContaining(['tests/platform-database.test.ts', 'tests/platform-database-migrations.test.ts', 'tests/platform-database-queries.test.ts']))
	})

	it('runs every test file that can use PostgreSQL in the postgres suite', () => {
		const missing = databaseTests.filter(file => usesPostgres(readFileSync(join(ROOT, file), 'utf8')) && !listed.includes(file))
		expect(missing, 'Add these files to POSTGRES_TEST_FILES in scripts/test-plan.mjs').toEqual([])
	})

	it('runs no test file in the postgres suite that cannot use PostgreSQL', () => {
		const unknown = listed.filter(file => !files.includes(file))
		expect(unknown, 'POSTGRES_TEST_FILES lists files that do not exist').toEqual([])
		const extra = listed.filter(file => !usesPostgres(readFileSync(join(ROOT, file), 'utf8')))
		expect(extra, 'These files only run on SQLite, which the test job already covers; remove them from POSTGRES_TEST_FILES in scripts/test-plan.mjs').toEqual([])
	})

	it('runs every file of the postgres suite in exactly one CI shard', () => {
		const shards = Array.from({ length: CI_SHARDS.postgres }, (_, index) => shardFiles('postgres', { index: index + 1, count: CI_SHARDS.postgres }))
		expect(shards.flat().sort()).toEqual([...listed].sort())
		expect(shards.every(shard => shard.length > 0)).toBe(true)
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
