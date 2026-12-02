import { rmSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { deleteRemoteRef, overwriteRemoteRef, pushRef } from '../src/platform/git/change-sets'
import { withGitSession, type GitSession } from '../src/platform/git/isolated-git'
import type { RemoteTarget } from '../src/platform/git/operations'
import { git, makeDirectoryOutsideGit } from './support/git'

// 驗收依據（#60，延續 D227 的 PR #56）：備份 push 的分歧判斷（`diverged`）和刪除成功的判斷只看 git 自己印的行。遠端 hook 的輸出
// 經過 sideband、git 加上 `remote: `，可能是任何文字（例如照抄 commit 訊息）；hook 印出 git 的措辭之後拒絕或中斷 push，結果不是
// 分歧、也不是刪除成功。真正的 non-fast-forward、fetch first、租約過時和 git 自己的「remote ref does not exist」照舊。

const REF = 'refs/specdesk/change-sets/019a0000-0000-7000-8000-000000000001'
/** hook 印出的、和 git 判斷分歧或刪除成功時一樣的措辭。 */
const DIVERGED_WORDING = [
	` ! [rejected]        ${REF} -> ${REF} (non-fast-forward)`,
	` ! [rejected]        (delete) -> ${REF} (stale info)`,
	'hint: Updates were rejected because the remote contains work that you do not have locally (fetch first)',
]
const DELETED_WORDING = [`error: unable to delete '${REF}': remote ref does not exist`, 'remote ref does not exist']

const cleanups: string[] = []
afterEach(() => {
	for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Fixture = Readonly<{
	work: string
	bare: string
	target: RemoteTarget
	/** 遠端的 ref 現在指到的 commit（`base`）。 */
	base: string
	/** `base` 的子孫：推上去是 fast-forward。 */
	ahead: string
	/** 和 `base` 分岔的 commit：推上去是 non-fast-forward。 */
	aside: string
}>

async function fixture(): Promise<Fixture> {
	const root = await makeDirectoryOutsideGit('specdesk-backup-push-')
	cleanups.push(root)
	const bare = join(root, 'remote.git')
	const work = join(root, 'work')
	git(root, 'init', '-q', '--bare', bare)
	git(root, 'init', '-q', '-b', 'main', work)
	git(work, 'commit', '-q', '--allow-empty', '-m', 'base')
	const base = git(work, 'rev-parse', 'HEAD').trim()
	git(work, 'commit', '-q', '--allow-empty', '-m', 'ahead')
	const ahead = git(work, 'rev-parse', 'HEAD').trim()
	const aside = git(work, 'commit-tree', `${base}^{tree}`, '-m', 'aside').trim()
	git(work, 'push', '-q', bare, `${base}:${REF}`)
	return { work, bare, target: { url: bare, local: true }, base, ahead, aside }
}

/** 遠端 ref 現在指到的 commit；不存在時是 undefined。 */
function remoteRef(f: Fixture, ref = REF): string | undefined {
	const out = git(f.bare, 'for-each-ref', '--format=%(objectname)', ref).trim()
	return out === '' ? undefined : out
}

/**
 * 在遠端裝 pre-receive hook：印出 `lines`（到錯誤輸出，經過 sideband）之後拒絕（`exit 1`），或等一下再砍掉 receive-pack
 * （連線中斷）。等一下是讓 sideband 先把文字送出去。
 */
async function hook(f: Fixture, lines: readonly string[], end: 'refuse' | 'kill'): Promise<void> {
	const quoted = lines.map(line => `printf '%s\\n' '${line.replaceAll('\'', '\'\\\'\'')}' >&2`)
	const finish = end === 'refuse' ? ['exit 1'] : ['sleep 1', 'kill -9 "$PPID"', 'exit 1']
	await writeFile(join(f.bare, 'hooks', 'pre-receive'), ['#!/bin/sh', ...quoted, ...finish, ''].join('\n'), { mode: 0o755 })
}

async function session<T>(work: (s: GitSession) => Promise<T>): Promise<T> {
	const dir = await makeDirectoryOutsideGit('specdesk-backup-push-session-')
	cleanups.push(dir)
	return await withGitSession({ kind: 'none' }, work, { temporaryDirectory: dir })
}

describe('backup pushes judge divergence only from git\'s own lines (#60)', () => {
	it('reports a real non-fast-forward and fetch first as diverged', async () => {
		const f = await fixture()
		await session(async (s) => {
			const nonFastForward = await pushRef(s, f.work, f.target, f.aside, REF)
			expect(nonFastForward).toMatchObject({ ok: false, diverged: true })
			// 遠端的 commit 本機沒有：git 回報 fetch first。
			const foreign = git(f.bare, 'commit-tree', `${f.base}^{tree}`, '-p', f.base, '-m', 'foreign').trim()
			git(f.bare, 'update-ref', REF, foreign)
			const fetchFirst = await pushRef(s, f.work, f.target, f.ahead, REF)
			expect(fetchFirst).toMatchObject({ ok: false, diverged: true })
			expect(fetchFirst.ok ? '' : fetchFirst.detail).toContain('(fetch first)')
		})
	})

	for (const end of ['refuse', 'kill'] as const) {
		it(`does not report diverged when a pre-receive hook prints git's divergence wording and then ${end === 'refuse' ? 'refuses' : 'breaks off'} the push`, async () => {
			const f = await fixture()
			await hook(f, DIVERGED_WORDING, end)
			await session(async (s) => {
				const pushed = await pushRef(s, f.work, f.target, f.ahead, REF)
				expect(pushed).toMatchObject({ ok: false, diverged: false })
				// hook 的文字確實送回來了（帶 `remote: `），判斷沒有被它影響。
				expect(pushed.ok ? '' : pushed.detail).toContain('remote:  ! [rejected]')
				const overwritten = await overwriteRemoteRef(s, f.work, f.target, f.aside, REF, f.base)
				expect(overwritten).toMatchObject({ ok: false, diverged: false })
				expect(overwritten.ok ? '' : overwritten.detail).toContain('(fetch first)')
			})
			expect(remoteRef(f)).toBe(f.base)
		}, 20_000)
	}

	it('reports a real stale lease on overwrite and delete as diverged', async () => {
		const f = await fixture()
		await session(async (s) => {
			expect(await overwriteRemoteRef(s, f.work, f.target, f.aside, REF, f.ahead)).toMatchObject({ ok: false, diverged: true })
			expect(await overwriteRemoteRef(s, f.work, f.target, f.aside, REF, null)).toMatchObject({ ok: false, diverged: true })
			expect(await deleteRemoteRef(s, f.work, f.target, REF, f.ahead)).toMatchObject({ ok: false, diverged: true })
			expect(remoteRef(f)).toBe(f.base)
			// 租約對了才覆蓋、才刪。
			expect(await overwriteRemoteRef(s, f.work, f.target, f.aside, REF, f.base)).toEqual({ ok: true })
			expect(await deleteRemoteRef(s, f.work, f.target, REF, f.aside)).toEqual({ ok: true })
			expect(remoteRef(f)).toBeUndefined()
		})
	})

	it('treats a missing remote ref the way git reports it: stale info for refs/ names, and git\'s own "remote ref does not exist" as deleted', async () => {
		const f = await fixture()
		await session(async (s) => {
			// `refs/` 開頭的名稱：git 不印「remote ref does not exist」，而是租約過時（2.50、2.51 實測）。
			const missing = await deleteRemoteRef(s, f.work, f.target, 'refs/specdesk/change-sets/missing', f.base)
			expect(missing).toMatchObject({ ok: false, diverged: true })
			expect(missing.ok ? '' : missing.detail).toContain('(stale info)')
			// 不是 `refs/` 開頭的名稱：git 自己印 `error: unable to delete '<名稱>': remote ref does not exist`，算成功。
			expect(await deleteRemoteRef(s, f.work, f.target, 'missing', f.base)).toEqual({ ok: true })
		})
	})

	for (const end of ['refuse', 'kill'] as const) {
		it(`does not treat a delete as done when a pre-receive hook prints "remote ref does not exist" and then ${end === 'refuse' ? 'refuses' : 'breaks off'} the push`, async () => {
			const f = await fixture()
			await hook(f, [...DIVERGED_WORDING, ...DELETED_WORDING], end)
			await session(async (s) => {
				const deleted = await deleteRemoteRef(s, f.work, f.target, REF, f.base)
				expect(deleted).toMatchObject({ ok: false, diverged: false })
				expect(deleted.ok ? '' : deleted.detail).toContain('remote: error: unable to delete')
			})
			expect(remoteRef(f)).toBe(f.base)
			// hook 拿掉之後照常刪得掉。
			await rm(join(f.bare, 'hooks', 'pre-receive'))
			await session(async (s) => {
				expect(await deleteRemoteRef(s, f.work, f.target, REF, f.base)).toEqual({ ok: true })
			})
			expect(remoteRef(f)).toBeUndefined()
		}, 20_000)
	}
})
