import { randomBytes } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { isSignedSpecdeskCommit, signBackupMessage, signMergeMessage, verifyBackupMessage, verifyMergeMessage } from '../src/platform/change-sets/signature'
import { formatBackupMessage, formatMergeMessage } from '../src/platform/change-sets/trailers'
import { SecretKeyring } from '../src/platform/secret-key'

// 驗收依據（D210、22 §4.1、29 §4）：變更集的遠端備份帶 HMAC 簽章，用 `SPECDESK_SECRET_KEY` 導出的子金鑰簽 tree、
// 照順序的 parents 和其他 `Specdesk-*` trailer，`Specdesk-Signature` 是最後一個 trailer；驗證時目前和舊的金鑰都接受。

const TREE = 'a'.repeat(40)
const HEAD = 'b'.repeat(40)
const OURS = 'c'.repeat(40)
const PREVIOUS = 'd'.repeat(40)
const MESSAGE = formatBackupMessage({
	changeSetId: '019a0000-0000-7000-8000-000000000001',
	targetBranch: 'main',
	baseCommit: 'e'.repeat(40),
	createdBy: { displayName: 'Alice', accountId: 'alice', via: '' },
	title: 'A title',
	authors: [{ displayName: 'Alice', accountId: 'alice', via: '' }],
	conflicts: [{ path: 'workspace.json', oursCommit: OURS }],
	sequence: 3,
})

describe('change set backup signatures (D210)', () => {
	const master = randomBytes(32)
	const keyring = SecretKeyring.fromKeys(master)
	const signer = keyring.changeSetBackups
	const signed = signBackupMessage({ signer, project: 'alpha' }, MESSAGE, TREE, [HEAD, OURS, PREVIOUS])

	it('appends the signature as the last trailer and verifies it with the same tree, parents and trailers', () => {
		const lines = signed.trim().split('\n')
		expect(lines.at(-1)).toMatch(new RegExp(`^Specdesk-Signature: v1\\.${keyring.currentKeyId}\\.[A-Za-z0-9_-]{43}$`, 'u'))
		expect(verifyBackupMessage({ signer, project: 'alpha' }, signed, TREE, [HEAD, OURS, PREVIOUS])).toBe(true)
	})

	it('rejects a changed tree, a changed or reordered parent list, and changed, added or removed trailers', () => {
		expect(verifyBackupMessage({ signer, project: 'alpha' }, signed, 'f'.repeat(40), [HEAD, OURS, PREVIOUS])).toBe(false)
		expect(verifyBackupMessage({ signer, project: 'alpha' }, signed, TREE, [HEAD, PREVIOUS, OURS])).toBe(false)
		expect(verifyBackupMessage({ signer, project: 'alpha' }, signed, TREE, [HEAD, OURS])).toBe(false)
		expect(verifyBackupMessage({ signer, project: 'alpha' }, signed, TREE, ['f'.repeat(40), OURS, PREVIOUS])).toBe(false)
		expect(signed).toContain('Specdesk-Sequence: 3\n')
		expect(verifyBackupMessage({ signer, project: 'alpha' }, signed.replace('Specdesk-Sequence: 3', 'Specdesk-Sequence: 4'), TREE, [HEAD, OURS, PREVIOUS])).toBe(false)
		expect(verifyBackupMessage({ signer, project: 'alpha' }, signed.replace('Specdesk-Title: A title', 'Specdesk-Title: Another'), TREE, [HEAD, OURS, PREVIOUS])).toBe(false)
		expect(verifyBackupMessage({ signer, project: 'alpha' }, signed.replace('Specdesk-Author: Alice <account:alice>\n', ''), TREE, [HEAD, OURS, PREVIOUS])).toBe(false)
		expect(verifyBackupMessage({ signer, project: 'alpha' }, signed.replace('Specdesk-Title: A title\n', 'Specdesk-Title: A title\nSpecdesk-Author: Mallory <account:mallory>\n'), TREE, [HEAD, OURS, PREVIOUS])).toBe(false)
	})

	it('rejects a missing, repeated or misplaced signature and a malformed one', () => {
		expect(verifyBackupMessage({ signer, project: 'alpha' }, MESSAGE, TREE, [HEAD, OURS, PREVIOUS])).toBe(false)
		const signature = signed.trim().split('\n').at(-1)!
		expect(verifyBackupMessage({ signer, project: 'alpha' }, `${signed}${signature}\n`, TREE, [HEAD, OURS, PREVIOUS])).toBe(false)
		expect(verifyBackupMessage({ signer, project: 'alpha' }, `${signed}Specdesk-Extra: x\n`, TREE, [HEAD, OURS, PREVIOUS])).toBe(false)
		expect(verifyBackupMessage({ signer, project: 'alpha' }, signed.replace(/\.([A-Za-z0-9_-]{43})\n$/u, '.$1=\n'), TREE, [HEAD, OURS, PREVIOUS])).toBe(false)
		expect(verifyBackupMessage({ signer, project: 'alpha' }, signed.replace(/v1\.[0-9a-f]{16}\./u, 'v1.0000000000000000.'), TREE, [HEAD, OURS, PREVIOUS])).toBe(false)
	})

	it('accepts a signature by a previous key and rejects one by an unknown key (D187 rotation)', () => {
		const rotated = SecretKeyring.fromKeys(randomBytes(32), [master])
		expect(verifyBackupMessage({ signer: rotated.changeSetBackups, project: 'alpha' }, signed, TREE, [HEAD, OURS, PREVIOUS])).toBe(true)
		expect(signBackupMessage({ signer: rotated.changeSetBackups, project: 'alpha' }, MESSAGE, TREE, [HEAD]).trim().split('\n').at(-1)).toContain(`v1.${rotated.currentKeyId}.`)
		const other = SecretKeyring.fromKeys(randomBytes(32))
		expect(verifyBackupMessage({ signer: other.changeSetBackups, project: 'alpha' }, signed, TREE, [HEAD, OURS, PREVIOUS])).toBe(false)
	})

	it('derives the backup key separately from the session key', () => {
		const sessionMac = keyring.sessions.sign('x')
		expect(signer.sign('x')).not.toContain(sessionMac)
		expect(JSON.stringify(signer)).toBe('"[redacted]"')
	})
})

describe('change set merge signatures (D216)', () => {
	const master = randomBytes(32)
	const keyring = SecretKeyring.fromKeys(master)
	const message = formatMergeMessage({ title: 'A title', changeSetId: '019a0000-0000-7000-8000-000000000001', targetBranch: 'main', authors: [], approvedBy: [], mergedBy: { displayName: 'Alice', accountId: 'alice', via: '' } })
	const signed = signMergeMessage({ signer: keyring.changeSetMerges, project: 'alpha' }, message, TREE, [HEAD])

	it('signs with a key of its own: a backup signature never verifies as a merge signature, and the reverse', () => {
		expect(signed.trim().split('\n').at(-1)).toMatch(/^Specdesk-Signature: v1\.[0-9a-f]{16}\.[\w-]{43}$/u)
		expect(verifyMergeMessage({ signer: keyring.changeSetMerges, project: 'alpha' }, signed, TREE, [HEAD])).toBe(true)
		expect(verifyMergeMessage({ signer: keyring.changeSetBackups, project: 'alpha' }, signed, TREE, [HEAD])).toBe(false)
		const asBackup = signBackupMessage({ signer: keyring.changeSetBackups, project: 'alpha' }, message, TREE, [HEAD])
		expect(verifyMergeMessage({ signer: keyring.changeSetMerges, project: 'alpha' }, asBackup, TREE, [HEAD])).toBe(false)
		expect(verifyMergeMessage({ signer: keyring.changeSetMerges, project: 'alpha' }, signed, TREE, [PREVIOUS])).toBe(false)
		expect(JSON.stringify(keyring.changeSetMerges)).toBe('"[redacted]"')
	})

	it('accepts a merge signed by a previous key (D187 rotation)', () => {
		const rotated = SecretKeyring.fromKeys(randomBytes(32), [master])
		expect(verifyMergeMessage({ signer: rotated.changeSetMerges, project: 'alpha' }, signed, TREE, [HEAD])).toBe(true)
		expect(verifyMergeMessage({ signer: SecretKeyring.fromKeys(randomBytes(32)).changeSetMerges, project: 'alpha' }, signed, TREE, [HEAD])).toBe(false)
	})
})

describe('signatures bound to the project (D224)', () => {
	const master = randomBytes(32)
	const keyring = SecretKeyring.fromKeys(master)
	const merge = formatMergeMessage({ title: 'A title', changeSetId: '019a0000-0000-7000-8000-000000000001', targetBranch: 'main', authors: [], approvedBy: [], mergedBy: { displayName: 'Alice', accountId: 'alice', via: '' } })

	it('does not verify a backup or a merge commit signed for another project on the same platform', () => {
		const backup = signBackupMessage({ signer: keyring.changeSetBackups, project: 'alpha' }, MESSAGE, TREE, [HEAD, OURS, PREVIOUS])
		expect(verifyBackupMessage({ signer: keyring.changeSetBackups, project: 'alpha' }, backup, TREE, [HEAD, OURS, PREVIOUS])).toBe(true)
		expect(verifyBackupMessage({ signer: keyring.changeSetBackups, project: 'beta' }, backup, TREE, [HEAD, OURS, PREVIOUS])).toBe(false)
		const signed = signMergeMessage({ signer: keyring.changeSetMerges, project: 'alpha' }, merge, TREE, [HEAD])
		expect(verifyMergeMessage({ signer: keyring.changeSetMerges, project: 'beta' }, signed, TREE, [HEAD])).toBe(false)
		expect(isSignedSpecdeskCommit({ signer: keyring.changeSetMerges, project: 'beta' }, signed, TREE, [HEAD])).toBe(false)
		expect(isSignedSpecdeskCommit({ signer: keyring.changeSetMerges, project: 'alpha' }, signed, TREE, [HEAD])).toBe(true)
	})

	it('still verifies for the same slug after the project is rebuilt (the slug, not the project ID, is signed)', () => {
		const signed = signMergeMessage({ signer: keyring.changeSetMerges, project: 'alpha' }, merge, TREE, [HEAD])
		// 重建之後的服務重新從同一把平台金鑰導出子金鑰。
		const rebuilt = SecretKeyring.fromKeys(master)
		expect(verifyMergeMessage({ signer: rebuilt.changeSetMerges, project: 'alpha' }, signed, TREE, [HEAD])).toBe(true)
	})
})
