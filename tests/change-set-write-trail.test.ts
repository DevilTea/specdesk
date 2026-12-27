import { rmSync } from 'node:fs'

import { afterEach, describe, expect, it } from 'vitest'

import { formatWriteMessage, parseBackupMessage, parseMergeMessage, parseWriteAuthors, type WriteAuthor } from '../src/platform/change-sets/trailers'
import { readWriteTrail } from '../src/platform/change-sets/write-trail'
import { withGitSession } from '../src/platform/git/isolated-git'
import { git, makeDirectoryOutsideGit } from './support/git'

// 驗收依據（D543，22 §4.1）：內部 commit 寫帳號 ID、管道和分類，不寫名稱；讀的時候只到資料庫記得的 head 和 base 為止、有上限，
// 只認這個變更集的內部 commit。

const ID = '0193a1b2-0000-7000-8000-000000000001'
const OTHER = '0193a1b2-0000-7000-8000-000000000002'
const by = (accountId: string, category: string, via: WriteAuthor['via'] = ''): WriteAuthor => ({ accountId, via, category })

describe('the writers in the commits of a change set (D543, 22 §4.1)', () => {
	it('writes the account, how it was written and the categories, one line per person and way; reads the same back', () => {
		const authors = [by('a1', 'config', 'agent-token:t1'), by('a2', '*'), by('a1', 'ui', 'agent-token:t1'), by('a1', 'asset')]
		// 帶進名稱也不會寫出來。
		const message = formatWriteMessage('specdesk: write\nto a change set', ID, authors.map(author => ({ ...author, displayName: '王小明' })))
		expect(message).toBe([
			'specdesk: write to a change set',
			'',
			'Specdesk-Format: 1',
			'Specdesk-Kind: change-set-write',
			`Specdesk-Change-Set: ${ID}`,
			'Specdesk-Author: <account:a1> via agent-token:t1 for config,ui',
			'Specdesk-Author: <account:a2> for *',
			'Specdesk-Author: <account:a1> for asset',
			'',
		].join('\n'))
		expect(parseWriteAuthors(message, ID)).toEqual([authors[0], authors[2], authors[1], authors[3]])
		expect(parseWriteAuthors(formatWriteMessage('sync', ID, []), ID)).toEqual([])
		// 不會被當成 merge 或備份。
		expect(parseMergeMessage(message)).toBeUndefined()
		expect(parseBackupMessage(message)).toBeUndefined()
	})

	it.each([
		['an earlier version', 'specdesk: write to change set x (sequence 1)'],
		['another change set', formatWriteMessage('x', OTHER, [by('a1', 'ui')])],
		['a line without categories', formatWriteMessage('x', ID, [by('a1', 'ui')]).replace(' for ui', '')],
		['a broken category', formatWriteMessage('x', ID, [by('a1', 'ui,')])],
		['a broken way', formatWriteMessage('x', ID, [by('a1', 'ui')]).replace(' for', ' via someone for')],
		['another format', formatWriteMessage('x', ID, [by('a1', 'ui')]).replace('Format: 1', 'Format: 2')],
		['another kind', formatWriteMessage('x', ID, [by('a1', 'ui')]).replace('change-set-write', 'change-set')],
	])('does not take writers from %s', (_case, message) => {
		expect(parseWriteAuthors(message, ID)).toBeUndefined()
	})
})

describe('reading the writers back from a change set head (D543)', () => {
	const cleanups: string[] = []
	afterEach(() => {
		for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true })
	})

	/** 目標分支一個 commit、接著 `messages` 每則一個 commit。 */
	async function history(target: string, messages: readonly string[]) {
		const dir = await makeDirectoryOutsideGit('specdesk-write-trail-')
		cleanups.push(dir)
		git(dir, 'init', '-q', '-b', 'main')
		git(dir, 'config', 'user.name', 'test')
		git(dir, 'config', 'user.email', 'test@example.invalid')
		const commits = [target, ...messages].map((message) => {
			git(dir, 'commit', '-q', '--allow-empty', '-m', message)
			return git(dir, 'rev-parse', 'HEAD').trim()
		})
		const read = (known: readonly string[], limit?: number) => withGitSession({ kind: 'none' }, session => readWriteTrail(session, dir, { changeSetId: ID, head: commits.at(-1)!, known, ...(limit === undefined ? {} : { limit }) }))
		return { dir, base: commits[0]!, writes: commits.slice(1), read }
	}

	it('stops at the head the database knows and at the base, so a commit on the target branch never names a writer', async () => {
		const { base, writes, read } = await history(formatWriteMessage('forged', ID, [by('mallory', 'ui')]), ['a1', 'a2', 'a2'].map(account => formatWriteMessage('write', ID, [by(account, 'ui')])))
		expect(await read([base])).toEqual({ authors: [by('a2', 'ui'), by('a1', 'ui')], commits: [...writes].reverse().map(commit => ({ commit, named: true })), truncated: false, complete: true })
		expect(await read([writes[0]!, base])).toMatchObject({ authors: [by('a2', 'ui')], complete: true })
		expect(await read([writes[2]!, base])).toEqual({ authors: [], commits: [], truncated: false, complete: true })
	})

	it('only follows the first parent, so commits merged in from elsewhere never name a writer', async () => {
		const { dir, base } = await history('init', [])
		git(dir, 'checkout', '-q', '-b', 'side')
		git(dir, 'commit', '-q', '--allow-empty', '-m', formatWriteMessage('forged', ID, [by('mallory', 'ui')]))
		git(dir, 'checkout', '-q', 'main')
		git(dir, 'commit', '-q', '--allow-empty', '-m', formatWriteMessage('write', ID, [by('a1', 'ui')]))
		git(dir, 'merge', '-q', '--no-ff', '-m', formatWriteMessage('merge', ID, [by('a2', 'api')]), 'side')
		const head = git(dir, 'rev-parse', 'HEAD').trim()
		const trail = await withGitSession({ kind: 'none' }, session => readWriteTrail(session, dir, { changeSetId: ID, head, known: [base] }))
		expect(trail).toMatchObject({ authors: [by('a2', 'api'), by('a1', 'ui')], complete: true })
	})

	it('says so when a commit does not name its writers, or when there are more commits than the limit', async () => {
		const { base, writes, read } = await history('init', [formatWriteMessage('write', ID, [by('a1', 'ui')]), 'an earlier version', formatWriteMessage('write', ID, [by('a2', 'api')])])
		expect(await read([base], 3)).toMatchObject({ authors: [by('a2', 'api'), by('a1', 'ui')], commits: [{ named: true }, { commit: writes[1], named: false }, { named: true }], truncated: false, complete: false })
		expect(await read([base], 1)).toEqual({ authors: [by('a2', 'api')], commits: [{ commit: writes[2], named: true }], truncated: true, complete: false })
	})
})
