import { randomBytes } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { isSignedSpecdeskCommit, signBackupMessage, signMergeMessage } from '../src/platform/change-sets/signature'
import { formatBackupMessage, formatBranchMergeMessage, formatMergeMessage, parseBackupMessage, parseMergeMessage, specdeskKindOf } from '../src/platform/change-sets/trailers'
import { SecretKeyring } from '../src/platform/secret-key'
import { branchMergeDirection } from '../src/platform/workspace/branch-model'

// 驗收依據（P0-14）：22 §4.1、D128 的分支合併和合併變更集的 trailer；23 §5.1〔推得：D128、D184〕合併變更集的備份帶來源；
// 23 §5.1〔推得：D180、D216〕「specdesk 產生」以 Kind 和簽章判斷；23 §5.1〔推得：D83、D166〕分支合併的方向。

const ID = '0193a1b2-0000-7000-8000-000000000001'
const TREE = 'a'.repeat(40)
const P1 = 'b'.repeat(40)
const P2 = 'c'.repeat(40)
const ME = { displayName: '林小美', accountId: 'a3', via: '' } as const

describe('branch merge and merge change set trailers (22 §4.1, D128)', () => {
	it('writes the branch-merge commit as documented: no authors, no approvals, no signature', () => {
		expect(formatBranchMergeMessage({ source: '2.0', target: 'main', mergedBy: ME })).toBe("Merge branch '2.0' into main\n\nSpecdesk-Format: 1\nSpecdesk-Kind: branch-merge\nSpecdesk-Source: 2.0\nSpecdesk-Target: main\nSpecdesk-Merged-By: 林小美 <account:a3>\n")
	})

	it('writes a merge change set as merge-change-set with its source, and reads it back with its kind', () => {
		const message = formatMergeMessage({ title: "Merge branch 'release/1.0' into main", changeSetId: ID, targetBranch: 'main', source: 'release/1.0', authors: [ME], approvedBy: [{ identity: ME, roleName: '專案設定', categories: ['config'] }], mergedBy: ME })
		expect(message).toContain(`\nSpecdesk-Kind: merge-change-set\nSpecdesk-Change-Set: ${ID}\nSpecdesk-Source: release/1.0\nSpecdesk-Target: main\nSpecdesk-Author: 林小美 <account:a3>\nSpecdesk-Approved-By: 林小美 <account:a3> as 專案設定 for config\n`)
		expect(parseMergeMessage(message)).toEqual({ changeSetId: ID, targetBranch: 'main', kind: 'merge-change-set' })
		expect(parseMergeMessage(formatMergeMessage({ title: 'x', changeSetId: ID, targetBranch: 'main', authors: [], approvedBy: [], mergedBy: ME }))).toEqual({ changeSetId: ID, targetBranch: 'main', kind: 'change-set' })
		expect(parseMergeMessage(formatBranchMergeMessage({ source: '2.0', target: 'main', mergedBy: ME }))).toBeUndefined()
	})

	it('backs up a merge change set with Source and Source-Commit, both or neither (22 §4.1〔推得：D128、D184〕)', () => {
		const metadata = { changeSetId: ID, targetBranch: 'main', baseCommit: P1, createdBy: ME, title: 't', authors: [], conflicts: [], sequence: 1, source: { branch: 'release/1.0', commit: P2 } }
		const message = formatBackupMessage(metadata)
		expect(message).toContain(`\nSpecdesk-Base: ${P1}\nSpecdesk-Source: release/1.0\nSpecdesk-Source-Commit: ${P2}\n`)
		expect(parseBackupMessage(message)).toEqual(metadata)
		expect(parseBackupMessage(message.replace(/Specdesk-Source-Commit: .*\n/u, ''))).toBeUndefined()
		expect(parseBackupMessage(message.replace(/Specdesk-Source-Commit: .*\n/u, 'Specdesk-Source-Commit: nope\n'))).toBeUndefined()
		const plain = { ...metadata, source: undefined }
		delete plain.source
		expect(parseBackupMessage(formatBackupMessage(plain))).toEqual(plain)
	})

	it('reads Specdesk-Kind only with Format 1 and exactly one Kind', () => {
		expect(specdeskKindOf('x\n\nSpecdesk-Format: 1\nSpecdesk-Kind: archive\n')).toBe('archive')
		expect(specdeskKindOf('x\n\nSpecdesk-Format: 2\nSpecdesk-Kind: archive\n')).toBeUndefined()
		expect(specdeskKindOf('x\n\nSpecdesk-Format: 1\nSpecdesk-Kind: archive\nSpecdesk-Kind: change-set\n')).toBeUndefined()
	})
})

describe('what counts as produced by specdesk in a branch merge (23 §5.1〔推得：D180、D216〕)', () => {
	const keyring = SecretKeyring.fromKeys(randomBytes(32))
	const other = SecretKeyring.fromKeys(randomBytes(32))
	const squash = formatMergeMessage({ title: 'x', changeSetId: ID, targetBranch: 'main', authors: [], approvedBy: [], mergedBy: ME })

	it('takes a change-set, merge-change-set or archive commit whose merge signature verifies', () => {
		expect(isSignedSpecdeskCommit({ signer: keyring.changeSetMerges, project: 'alpha' }, signMergeMessage({ signer: keyring.changeSetMerges, project: 'alpha' }, squash, TREE, [P1]), TREE, [P1])).toBe(true)
		const mergeChangeSet = formatMergeMessage({ title: 'x', changeSetId: ID, targetBranch: 'main', source: 'release/1.0', authors: [], approvedBy: [], mergedBy: ME })
		expect(isSignedSpecdeskCommit({ signer: keyring.changeSetMerges, project: 'alpha' }, signMergeMessage({ signer: keyring.changeSetMerges, project: 'alpha' }, mergeChangeSet, TREE, [P1, P2]), TREE, [P1, P2])).toBe(true)
		const archive = 'Archive reviews\n\nSpecdesk-Format: 1\nSpecdesk-Kind: archive\n'
		expect(isSignedSpecdeskCommit({ signer: keyring.changeSetMerges, project: 'alpha' }, signMergeMessage({ signer: keyring.changeSetMerges, project: 'alpha' }, archive, TREE, [P1]), TREE, [P1])).toBe(true)
	})

	it('treats trailers alone, another key, other parents, backups and branch-merge commits as external', () => {
		// 只有 trailer。
		expect(isSignedSpecdeskCommit({ signer: keyring.changeSetMerges, project: 'alpha' }, squash, TREE, [P1])).toBe(false)
		// 別的平台金鑰簽的。
		expect(isSignedSpecdeskCommit({ signer: keyring.changeSetMerges, project: 'alpha' }, signMergeMessage({ signer: other.changeSetMerges, project: 'alpha' }, squash, TREE, [P1]), TREE, [P1])).toBe(false)
		// 簽過章的 commit 換了 parent（cherry-pick 到別的分支）。
		expect(isSignedSpecdeskCommit({ signer: keyring.changeSetMerges, project: 'alpha' }, signMergeMessage({ signer: keyring.changeSetMerges, project: 'alpha' }, squash, TREE, [P1]), TREE, [P2])).toBe(false)
		// 備份：用另一把子金鑰簽，內容還沒核准。
		const backup = formatBackupMessage({ changeSetId: ID, targetBranch: 'main', baseCommit: P1, createdBy: ME, title: 't', authors: [], conflicts: [], sequence: 1 })
		expect(isSignedSpecdeskCommit({ signer: keyring.changeSetMerges, project: 'alpha' }, signBackupMessage({ signer: keyring.changeSetBackups, project: 'alpha' }, backup, TREE, [P1]), TREE, [P1])).toBe(false)
		// 備份的 Kind 就算用 merge 的金鑰簽也不算。
		expect(isSignedSpecdeskCommit({ signer: keyring.changeSetMerges, project: 'alpha' }, signMergeMessage({ signer: keyring.changeSetMerges, project: 'alpha' }, backup, TREE, [P1]), TREE, [P1])).toBe(false)
		// 分支合併的 commit 不帶簽章（它和每一個 parent 都不同的路徑另外照外部 commit 檢查）。
		const branchMerge = formatBranchMergeMessage({ source: '2.0', target: 'main', mergedBy: ME })
		expect(isSignedSpecdeskCommit({ signer: keyring.changeSetMerges, project: 'alpha' }, signMergeMessage({ signer: keyring.changeSetMerges, project: 'alpha' }, branchMerge, TREE, [P1, P2]), TREE, [P1, P2])).toBe(false)
	})
})

describe('branch merge directions (23 §5.1, D83, D166, D189)', () => {
	const gitFlow = { branchMerges: [{ from: 'release/*', to: 'main' }, { from: 'release/*', to: 'develop' }, { from: 'hotfix/*', to: 'main' }] }
	const longLived = ['main', 'develop', 'release/*', 'hotfix/*']
	const codes = (source: string, target: string, rules = gitFlow) => branchMergeDirection({ source, target, longLived, targetBranches: rules }).map(item => item.code)

	it('allows what a rule allows: any matching rule, patterns per D189', () => {
		expect(codes('release/1.0', 'main')).toEqual([])
		expect(codes('release/1.0', 'develop')).toEqual([])
		expect(codes('hotfix/2', 'main')).toEqual([])
		expect(codes('release/1.0', 'main', { branchMerges: [{ from: '**', to: 'main' }, { from: 'release/*', to: 'main' }] })).toEqual([])
	})

	it('refuses other directions, the same branch, branches that are not long-lived, and patterns that match nothing', () => {
		expect(codes('develop', 'main')).toEqual(['branch_merge.direction'])
		expect(codes('hotfix/2', 'develop')).toEqual(['branch_merge.direction'])
		expect(codes('release/1.0/rc', 'main')).toEqual(['branch_merge.not_long_lived', 'branch_merge.direction'])
		expect(codes('main', 'main', { branchMerges: [{ from: 'main', to: 'main' }] })).toEqual(['branch_merge.same_branch'])
		expect(codes('release/1.0', 'main', { branchMerges: [{ from: 'nothing/*', to: 'main' }] })).toEqual(['branch_merge.direction'])
		expect(codes('release/1.0', 'main', { branchMerges: [] })).toEqual(['branch_merge.direction'])
	})
})
