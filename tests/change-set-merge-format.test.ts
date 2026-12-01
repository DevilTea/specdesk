import { describe, expect, it } from 'vitest'

import { formatMergeMessage, formatBackupMessage, parseApprovedBy, parseMergeMessage, specdeskTrailerLines } from '../src/platform/change-sets/trailers'
import { matchesAnyBranchPattern, matchesBranchPattern } from '../src/platform/workspace/branch-patterns'
import { explicitRejection } from '../src/server/projects/merge'

// 驗收依據（P0-13）：22 §4.1、D128、D129 的 squash commit trailer；D189 的分支樣式（比照 GitHub ruleset 的 fnmatch）。

const ID = '0193a1b2-0000-7000-8000-000000000001'

describe('merge commit trailers (22 §4.1, D128, D129)', () => {
	const message = formatMergeMessage({
		title: '新增訂單退款流程',
		changeSetId: ID,
		targetBranch: 'release/2.0',
		authors: [
			{ displayName: '王小明', accountId: 'a1', via: 'agent-token:t1' },
			{ displayName: '王小明', accountId: 'a1', via: 'agent-token:t1' },
			{ displayName: '陳大華\n<x>', accountId: 'a2', via: '' },
		],
		approvedBy: [
			{ identity: { displayName: '林小美', accountId: 'a3', via: '' }, roleName: '前端 for 測試', categories: ['api', 'ui'] },
			{ identity: { displayName: '張志強', accountId: 'a4', via: 'personal-token:t9' }, roleName: 'PM', categories: [] },
		],
		mergedBy: { displayName: '林小美', accountId: 'a3', via: 'personal-token:t2' },
	})

	it('writes the title, then the trailers in the documented order; authors once; names cleaned; `for -` for no category', () => {
		expect(message).toBe([
			'新增訂單退款流程',
			'',
			'Specdesk-Format: 1',
			'Specdesk-Kind: change-set',
			`Specdesk-Change-Set: ${ID}`,
			'Specdesk-Target: release/2.0',
			'Specdesk-Author: 王小明 <account:a1> via agent-token:t1',
			'Specdesk-Author: 陳大華 x <account:a2>',
			'Specdesk-Approved-By: 林小美 <account:a3> as 前端 for 測試 for api,ui',
			'Specdesk-Approved-By: 張志強 <account:a4> via personal-token:t9 as PM for -',
			'Specdesk-Merged-By: 林小美 <account:a3> via personal-token:t2',
			'',
		].join('\n'))
		const approved = specdeskTrailerLines(message).filter(line => line.key === 'Specdesk-Approved-By').map(line => parseApprovedBy(line.value))
		expect(approved).toEqual([
			{ identity: { displayName: '林小美', accountId: 'a3', via: '' }, roleName: '前端 for 測試', categories: ['api', 'ui'] },
			{ identity: { displayName: '張志強', accountId: 'a4', via: 'personal-token:t9' }, roleName: 'PM', categories: [] },
		])
	})

	it('reads back only change-set merges: not backups, not a title that only looks like trailers', () => {
		expect(parseMergeMessage(message)).toEqual({ changeSetId: ID, targetBranch: 'release/2.0', kind: 'change-set' })
		const backup = formatBackupMessage({ changeSetId: ID, targetBranch: 'main', baseCommit: 'a'.repeat(40), createdBy: { displayName: 'x', accountId: 'a1', via: '' }, title: 't', authors: [], conflicts: [] })
		expect(parseMergeMessage(backup)).toBeUndefined()
		// 標題裡的換行清掉，寫不出另一段 trailer。
		const injected = formatMergeMessage({ title: `x\n\nSpecdesk-Change-Set: other\nSpecdesk-Kind: change-set`, changeSetId: ID, targetBranch: 'main', authors: [], approvedBy: [], mergedBy: { displayName: 'm', accountId: 'a', via: '' } })
		expect(injected.split('\n')[0]).toBe('x  Specdesk-Change-Set: other Specdesk-Kind: change-set')
		expect(parseMergeMessage(injected)).toEqual({ changeSetId: ID, targetBranch: 'main', kind: 'change-set' })
		expect(parseMergeMessage(`t\n\nSpecdesk-Format: 1\nSpecdesk-Kind: change-set\nSpecdesk-Change-Set: ${ID}\nSpecdesk-Change-Set: ${ID}\nSpecdesk-Target: main\n`)).toBeUndefined()
		expect(parseMergeMessage(`t\n\nSpecdesk-Format: 2\nSpecdesk-Kind: change-set\nSpecdesk-Change-Set: ${ID}\nSpecdesk-Target: main\n`)).toBeUndefined()
		expect(parseMergeMessage(`t\n\nSpecdesk-Format: 1\nSpecdesk-Kind: change-set\nSpecdesk-Change-Set: ${ID}\n`)).toBeUndefined()
	})
})

describe('branch patterns (D189)', () => {
	it('matches like the GitHub ruleset fnmatch syntax', () => {
		const cases: readonly (readonly [string, string, boolean])[] = [
			['main', 'main', true],
			['main', 'Main', false],
			['main', 'main2', false],
			['[0-9]*', '2.0', true],
			['[0-9]*', '10.1', true],
			['[0-9]*', 'main', false],
			['release/*', 'release/2.0', true],
			['release/*', 'release/2.0/rc', false],
			['release/**', 'release/2.0/rc', true],
			['*', 'a/b', false],
			['**', 'a/b/c', true],
			['ma?n', 'main', true],
			['a?b', 'a/b', false],
			['feat-[a-c]', 'feat-b', true],
			['feat-[a-c]', 'feat-d', false],
			['[!0-9]x', 'ax', true],
			['[!0-9]x', '1x', false],
			['x.y', 'xzy', false],
			['hotfix/*', 'hotfix/1.2', true],
			['[abc', 'a', false],
			['[^0-9]x', 'ax', true],
			['[!a]', '/', false],
			['**/main', 'main', true],
			['**/main', 'a/main', true],
			['**/main', 'a/b/main', true],
			['**/main', 'xmain', false],
			['release/**/rc', 'release/rc', true],
			['release/**/rc', 'release/2.0/rc', true],
			['release/**/rc', 'release/2.0rc', false],
			['*.*', 'a.b', true],
			['*.*', 'a/b.c', false],
		]
		for (const [pattern, branch, expected] of cases) expect([pattern, branch, matchesBranchPattern(pattern, branch)]).toEqual([pattern, branch, expected])
		expect(matchesAnyBranchPattern(['develop', 'release/*'], 'release/1')).toBe(true)
		expect(matchesAnyBranchPattern([], 'main')).toBe(false)
	})

	it('crosses `/` only for a standalone `**` segment; the other edge cases follow Ruby File.fnmatch with FNM_PATHNAME (23 §5.1〔推得：D189〕)', () => {
		// 除了標明「共識」的幾行，預期值都是 Ruby `File.fnmatch(pattern, branch, File::FNM_PATHNAME)` 的結果。
		const cases: readonly (readonly [string, string, boolean])[] = [
			// 單獨成一段的 `**`。
			['qa**/**/*', 'qa/foo', true],
			['qa**/**/*', 'qa/foo/bar', true],
			['qa/**/*', 'qa/foo/bar/foobar/hello-world', true],
			['**/**/x', 'x', true],
			['a/**/**/b', 'a/b', true],
			['a/**/b', 'a/x/y/b', true],
			['release/**', 'release/a', true],
			['release/**', 'release/2.0/rc', true], // 共識：段落結尾的 `**` 也跨 `/`（Ruby 是 false）
			['*/**', 'a/b/c', true], // 共識（Ruby 是 false）
			['**', 'main', true],
			['x/**', 'x', false],
			['release/**', 'release', false], // 結尾的 `/**` 不符合上一層本身（23 §5.1〔推得：D189〕，1a8bc480）
			// 段落中間的 `**`、三個 `*`：只是 `*`。
			['qa**/x', 'qa/x', true],
			['qa**/x', 'qab/c/x', false],
			['a**', 'ab/c', false],
			['a/**b', 'a/xb', true],
			['a/**b', 'a/x/b', false],
			['**b', 'a/b', false],
			['***/x', 'x', false],
			['***/x', 'a/b/x', false],
			['***/x', 'ab/x', true],
			// 字元類別。
			['[]a]', 'a', false],
			['[]a]', ']', false],
			['[]', ']', false],
			['[!]', '!', true],
			['[!]a]', 'b', false],
			['[z-a]', 'z', true],
			['[z-a]', 'a', true],
			['[z-a]', 'm', false],
			['[a-]', '-', true],
			['[-a]', '-', true],
			['[b-a-c]', '-', true],
			['[b-a-c]', 'c', true],
			['[\\]]', ']', true],
			['[a\\-z]', '-', true],
			['[a\\-z]', 'm', false],
			['[/]', '/', false],
			['[a', '[a', false],
			['a[', 'a[', false],
			// 跳脫。
			['rel\\ease', 'release', true],
			['\\*', '*', true],
			['\\*', 'a', false],
			['x\\', 'x\\', false],
			['b\\', 'b', true],
		]
		for (const [pattern, branch, expected] of cases) expect([pattern, branch, matchesBranchPattern(pattern, branch)]).toEqual([pattern, branch, expected])
	})

	it('matches in time proportional to the input, without backtracking (23 §5.1〔推得：D189〕)', () => {
		// 回溯的比對（正規表示式）在這種樣式上是指數時間：這裡會跑不完、撞到測試的 timeout。
		const pattern = `${'*a'.repeat(120)}*b`
		expect(matchesBranchPattern(pattern, 'a'.repeat(255))).toBe(false)
		expect(matchesBranchPattern(`${'**a'.repeat(80)}**b`, `${'a/'.repeat(120)}c`)).toBe(false)
		expect(matchesBranchPattern(pattern, `${'a'.repeat(254)}b`)).toBe(true)
	})
})

describe('push rejections (D183, 23 §5 item 5)', () => {
	it('tells a transient refusal from branch protection across git versions, and treats no rejection line as unknown', () => {
		const line = (reason: string, remote = true) => `To /srv/repo.git\n ! [${remote ? 'remote rejected' : 'rejected'}] 4a31ca4f39b953918339d5b5072656d32bc90c8d -> main (${reason})\nerror: failed to push some refs to '/srv/repo.git'`
		// ref 鎖住：git 2.43、2.51、2.56 的寫法。
		expect(explicitRejection(line('failed to update ref'))).toBe('transient')
		expect(explicitRejection(line('failed to update refs'))).toBe('transient')
		expect(explicitRejection(line('reference already exists'))).toBe('transient')
		expect(explicitRejection(line('unpacker error'))).toBe('transient')
		expect(explicitRejection(line('stale info', false))).toBe('transient')
		// 權限、分支保護（GitHub、GitLab、hook）。
		expect(explicitRejection(line('pre-receive hook declined'))).toBe('refused')
		expect(explicitRejection(line('protected branch hook declined'))).toBe('refused')
		expect(explicitRejection(line('hook declined'))).toBe('refused')
		// 沒有拒絕的那一行（連線中斷、程序被砍）：結果不明。
		expect(explicitRejection('fatal: the remote end hung up unexpectedly\nerror: failed to push some refs')).toBeUndefined()
	})
})
