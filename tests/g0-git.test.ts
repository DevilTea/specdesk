import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { afterAll, describe, expect, it, vi } from 'vitest'

import { porcelainRejections } from '../src/platform/git/branch-merge'
import { ChangeSetGitError, containedCommits, containsCommit, isAncestor, isSymbolicRef, objectSize, resolveCommit } from '../src/platform/git/change-sets'
import { absoluteSearchPath, classifyGitFailure, gitTemporaryDirectory, haltGit, inspectPrivateKey, isDubiousOwnership, isLocalConfigurationFailure, redactGitOutput, resumeGit, withGitSession, type GitSession } from '../src/platform/git/isolated-git'
import { removeStartupLeftovers, transitionalLeftovers } from '../src/server/projects/leftovers'
import { inspectClone, inspectWorkspaceInTree, listRemoteRefs, parseLsRemote } from '../src/platform/git/operations'
import { parseRemoteUrl, RemoteUrlError, resolveLocalGitDir } from '../src/platform/git/remote-url'
import { generateEd25519SshKey, normalizeImportedPrivateKey, sshPublicKeyFingerprint } from '../src/platform/git/ssh-key'
import { normalizeBranchName, normalizeKnownHosts, normalizeWorkspacePath, RepositoryError } from '../src/platform/repositories/store'
import { git } from './support/git'

/**
 * P0-09 的 git 基礎：遠端 URL 的正規化（D136 的綁定檢查用）、ed25519 金鑰（23 §7）、隔離的 git 環境（D171）和
 * 錯誤的分類、遮蔽。驗收條件來自 23 §2、§7 和 29 §7；正規化的細節 RFC 沒有寫，規則寫在 `remote-url.ts`。
 */

const scratch: string[] = []
afterAll(async () => {
	for (const directory of scratch) await rm(directory, { recursive: true, force: true })
})

async function temporary(prefix: string): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), prefix))
	scratch.push(directory)
	return directory
}

const normalized = (url: string) => parseRemoteUrl(url).normalized

describe('remote URL normalization (D136)', () => {
	it('treats the SSH, scp-like and HTTPS forms of one GitHub repository as the same repository', () => {
		const forms = [
			'git@github.com:Org/Repo.git',
			'git@github.com:org/repo',
			'ssh://git@github.com/org/repo.git',
			'ssh://git@github.com:22/org/repo',
			'ssh://git@GitHub.COM/org/repo/',
			'git+ssh://git@github.com/org/repo.git',
			'https://github.com/org/repo.git',
			'https://github.com/org/repo/',
			'https://github.com:443/Org/Repo.git/',
			'https://github.com//org//repo',
			'https://github.com/org/%72epo',
		]
		expect(new Set(forms.map(normalized))).toEqual(new Set(['github.com/org/repo']))
	})

	it('keeps different hosts, paths and nesting apart', () => {
		expect(normalized('git@github.com:org/repo.git')).not.toBe(normalized('git@gitlab.com:org/repo.git'))
		expect(normalized('https://gitlab.com/group/sub/repo.git')).toBe('gitlab.com/group/sub/repo')
		expect(normalized('https://gitlab.com/group/sub/repo.git')).not.toBe(normalized('https://gitlab.com/group/repo.git'))
		expect(normalized('git@github.com:org/repo-a.git')).not.toBe(normalized('git@github.com:org/repo-b.git'))
	})

	it('normalizes IDN hosts, a trailing dot and IPv6 literals', () => {
		expect(normalized('https://bücher.example/org/repo')).toBe('xn--bcher-kva.example/org/repo')
		expect(normalized('https://git.example.com./org/repo')).toBe('git.example.com/org/repo')
		expect(normalized('ssh://git@[::1]:2222/srv/repo.git')).toBe('[::1]/srv/repo')
		// scp 寫法的 IPv6 主機（git 也接受，D10）。
		expect(parseRemoteUrl('git@[::1]:srv/repo.git')).toMatchObject({ transport: 'ssh', host: '[::1]', username: 'git', normalized: '[::1]/srv/repo' })
	})

	it('resolves local repositories (D26) by real path, as file:// or a plain absolute path', async () => {
		const directory = await temporary('specdesk-url-')
		execFileSync('git', ['init', '-q', '--bare', join(directory, 'remote.git')])
		const viaPath = parseRemoteUrl(join(directory, 'remote.git'), { allowLocal: true })
		const viaFile = parseRemoteUrl(`file://${join(directory, 'remote.git')}/`, { allowLocal: true })
		expect(viaPath.local).toBe(true)
		expect(viaPath.transport).toBe('file')
		expect(viaFile.normalized).toBe(viaPath.normalized)
		expect(viaPath.normalized.startsWith('file:///')).toBe(true)
	})

	it.each([
		['http://github.com/org/repo', 'remote.insecure_http'],
		['git://github.com/org/repo', 'remote.unsupported_scheme'],
		['ext::sh%-c%touch%/tmp/pwned', 'remote.unsupported_scheme'],
		['fd::17/repo', 'remote.unsupported_scheme'],
		['ftp://example.com/repo', 'remote.unsupported_scheme'],
		['https://user:secret-token@github.com/org/repo', 'remote.credentials_in_url'],
		// HTTPS 的使用者名稱也不行：token 常被貼在這裡（D2）。
		['https://secret-token@github.com/org/repo', 'remote.credentials_in_url'],
		['https://ghp_secret-token@github.com/org/repo.git', 'remote.credentials_in_url'],
		['https://oauth2@gitlab.com/group/repo.git', 'remote.credentials_in_url'],
		// 任何寫法的路徑都不能有 . 或 ..（D9）。
		['git@git.example.com:org/x/../repo', 'remote.invalid'],
		['git@git.example.com:org/./repo', 'remote.invalid'],
		['ssh://git@git.example.com/org/x/../repo', 'remote.invalid'],
		['https://git.example.com/org/x/../repo', 'remote.invalid'],
		['https://git.example.com/org/%2e%2e/repo', 'remote.invalid'],
		['https://github.com/org/repo?x=1', 'remote.invalid'],
		['--upload-pack=touch /tmp/pwned', 'remote.invalid'],
		['ssh://-oProxyCommand=touch/x/repo', 'remote.invalid'],
		['-oProxyCommand=x:repo', 'remote.invalid'],
		['relative/path', 'remote.invalid'],
		['https://github.com/', 'remote.invalid'],
		['git@github.com:org/repo with space', 'remote.invalid'],
		// git 把 \ 之後的 @ 讀成帳號的結尾，主機變成 evil.example（F2）。
		['https://github.com\\@evil.example/org/repo', 'remote.invalid'],
		['ssh://git@github.com\\@evil.example/org/repo', 'remote.invalid'],
		['git@github.com:org\\repo', 'remote.invalid'],
		['', 'remote.invalid'],
	])('refuses %s (%s)', (url, code) => {
		let caught: unknown
		try { parseRemoteUrl(url) }
		catch (error) { caught = error }
		expect(caught).toBeInstanceOf(RemoteUrlError)
		expect((caught as RemoteUrlError).code).toBe(code)
		// 拒絕的訊息不帶 URL 裡的密碼。
		expect((caught as Error).message).not.toContain('secret-token')
	})

	it('maps the published alternative hosts back to the host (23 §2, derived from D136)', () => {
		expect(normalized('ssh://git@ssh.github.com:443/Org/Repo.git')).toBe('github.com/org/repo')
		expect(normalized('ssh://git@altssh.gitlab.com:443/group/repo.git')).toBe('gitlab.com/group/repo')
		// 連線仍然用填的主機。
		expect(parseRemoteUrl('ssh://git@ssh.github.com:443/org/repo.git')).toMatchObject({ host: 'ssh.github.com', port: 443 })
		expect(parseRemoteUrl('https://127.0.0.1:8443/x.git')).toMatchObject({ origin: 'https://127.0.0.1:8443' })
		expect(parseRemoteUrl('https://github.com/org/repo.git')).toMatchObject({ origin: 'https://github.com' })
	})

	it('caps the remote URL in bytes, not characters', () => {
		const multibyte = `https://git.example.com/${'倉'.repeat(700)}`
		expect(multibyte.length).toBeLessThan(2048)
		expect(() => parseRemoteUrl(multibyte)).toThrow(/2048 bytes/u)
	})

	it('refuses local paths unless the platform allows them, and paths inside the data directory even then, naming no path (D26)', async () => {
		const directory = await temporary('specdesk-local-')
		const repo = join(directory, 'remote.git')
		for (const url of [repo, `file://${repo}`]) {
			let caught: unknown
			try { parseRemoteUrl(url) }
			catch (error) { caught = error }
			expect(caught).toMatchObject({ code: 'remote.local_not_allowed' })
			expect((caught as Error).message).not.toContain(directory)
		}
		const home = join(directory, 'home')
		let inside: unknown
		try { parseRemoteUrl(join(home, 'projects', 'x', 'clone'), { allowLocal: true, dataDirectory: home }) }
		catch (error) { inside = error }
		expect(inside).toMatchObject({ code: 'remote.local_not_allowed' })
		expect((inside as Error).message).not.toContain(home)
		expect(parseRemoteUrl(repo, { allowLocal: true, dataDirectory: home }).local).toBe(true)
		// 用實際路徑比對（realpath）：資料目錄外面的符號連結指進資料目錄，或資料目錄本身經由符號連結指定，都一樣拒絕。
		const clone = join(home, 'projects', 'y', 'clone')
		await mkdir(clone, { recursive: true })
		await symlink(clone, join(directory, 'innocent.git'))
		await symlink(home, join(directory, 'home-link'))
		for (const [url, dataDirectory] of [[join(directory, 'innocent.git'), home], [`file://${join(directory, 'innocent.git')}`, home], [clone, join(directory, 'home-link')]] as const) {
			let linked: unknown
			try { parseRemoteUrl(url, { allowLocal: true, dataDirectory }) }
			catch (error) { linked = error }
			expect(linked, url).toMatchObject({ code: 'remote.local_not_allowed' })
			expect((linked as Error).message).not.toContain(directory)
		}
	})

	it('resolves a local remote to its Git directory the way git does, and refuses one that resolves into the data directory (F1)', async () => {
		const directory = realpathSync(await temporary('specdesk-gitdir-'))
		const home = join(directory, 'home')
		const clone = join(home, 'projects', 'a', 'clone')
		await mkdir(clone, { recursive: true })
		execFileSync('git', ['init', '-q', clone])
		const outside = join(directory, 'outside')
		await mkdir(join(outside, 'y'), { recursive: true })
		await mkdir(join(outside, 'z'), { recursive: true })
		// git 找 repo 時試 <p>/.git、<p>、<p>.git/.git、<p>.git，也跟著 gitdir: 檔案。
		await symlink(join(clone, '.git'), join(outside, 'x.git'))
		await symlink(join(clone, '.git'), join(outside, 'y', '.git'))
		await writeFile(join(outside, 'z', '.git'), `gitdir: ${join(clone, '.git')}\n`)
		// 還不存在的路徑，上層是指進資料目錄的符號連結。
		await symlink(join(home, 'projects'), join(outside, 'link'))
		for (const url of [join(outside, 'x'), `file://${join(outside, 'x')}`, join(outside, 'y'), join(outside, 'z'), join(outside, 'link', 'new.git')]) {
			let caught: unknown
			try { parseRemoteUrl(url, { allowLocal: true, dataDirectory: home }) }
			catch (error) { caught = error }
			expect(caught, url).toMatchObject({ code: 'remote.local_not_allowed' })
		}
		// 資料目錄外面的 repo：交給 git 的是解析出來的 Git 目錄，兩種寫法綁定時是同一個 repo。
		const bare = join(directory, 'repo.git')
		execFileSync('git', ['init', '-q', '--bare', bare])
		const short = parseRemoteUrl(join(directory, 'repo'), { allowLocal: true, dataDirectory: home })
		const full = parseRemoteUrl(bare, { allowLocal: true, dataDirectory: home })
		expect(short).toMatchObject({ url: join(directory, 'repo'), gitUrl: bare, local: true })
		expect(short.normalized).toBe(full.normalized)
		expect(resolveLocalGitDir(join(outside, 'z'))).toBe(realpathSync(join(clone, '.git')))
	})

	it('runs upload-pack with --strict for a local remote, so git does not search for the repository itself (F1)', async () => {
		const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
		const shim = await temporary('specdesk-strict-shim-')
		const log = join(shim, 'args.log')
		await writeFile(join(shim, 'git'), `#!/bin/sh\nfor a in "$@"; do echo "ARG $a" >> "${log}"; done\nexec "${realGit}" "$@"\n`, { mode: 0o755 })
		const bare = join(realpathSync(await temporary('specdesk-strict-')), 'repo.git')
		execFileSync('git', ['init', '-q', '--bare', bare])
		const saved = process.env.PATH
		process.env.PATH = `${shim}:${saved}`
		try {
			await withGitSession({ kind: 'none' }, async (session) => {
				expect((await listRemoteRefs(session, { url: bare, local: true })).ok).toBe(true)
			})
		}
		finally {
			process.env.PATH = saved
		}
		expect(await readFile(log, 'utf8')).toContain('ARG --upload-pack=git-upload-pack --strict')
	})

	it('reads a file:// path the way git does and refuses "." and ".." segments, so a symbolic link plus ".." cannot reach the data directory (D1)', async () => {
		const directory = realpathSync(await temporary('specdesk-dotdot-'))
		const home = join(directory, 'home')
		const clone = join(home, 'projects', 'a', 'clone')
		await mkdir(clone, { recursive: true })
		execFileSync('git', ['init', '-q', '--bare', clone])
		await mkdir(join(directory, 'outside'))
		await symlink(join(home, 'projects', 'a'), join(directory, 'outside', 'link'))
		// git 會經過符號連結打開 home/projects/a/clone；WHATWG 的正規化會先把 link/.. 消掉。
		for (const url of [`file://${directory}/outside/link/../a/clone`, `${directory}/outside/link/../a/clone`, `file://${directory}/outside/link/%2e%2e/a/clone`, `file://${directory}/outside/./link/clone`]) {
			let caught: unknown
			try { parseRemoteUrl(url, { allowLocal: true, dataDirectory: home }) }
			catch (error) { caught = error }
			expect(caught, url).toMatchObject({ code: 'remote.invalid' })
		}
		// git 會解開 file:// 的 percent-encoding：這裡也照解，才比對得到同一個路徑。
		let encoded: unknown
		try { parseRemoteUrl(`file://${home.replace(/home$/u, '%68ome')}/projects/a/clone`, { allowLocal: true, dataDirectory: home }) }
		catch (error) { encoded = error }
		expect(encoded).toMatchObject({ code: 'remote.local_not_allowed' })
	})

	it.skipIf(process.platform !== 'darwin' || !existsSync('/System/Volumes/Data'))('compares the data directory by device and inode, so the macOS firmlink /System/Volumes/Data/... is inside it too (D1)', async () => {
		const home = realpathSync(await temporary('specdesk-firmlink-'))
		const clone = join(home, 'projects', 'a', 'clone')
		await mkdir(clone, { recursive: true })
		const firm = `/System/Volumes/Data${clone}`
		expect(existsSync(firm)).toBe(true)
		for (const url of [firm, `file://${firm}`, `/System/Volumes/Data${home}/projects/new.git`]) {
			let caught: unknown
			try { parseRemoteUrl(url, { allowLocal: true, dataDirectory: home }) }
			catch (error) { caught = error }
			expect(caught, url).toMatchObject({ code: 'remote.local_not_allowed' })
		}
	})

	it('accepts http:// only with the test option', () => {
		expect(parseRemoteUrl('http://127.0.0.1:8080/remote.git', { allowInsecureHttp: true }).transport).toBe('http')
	})
})

describe('reading the Workspace from Git objects', () => {
	it('takes the Workspace path literally, never as pathspec magic (GIT_LITERAL_PATHSPECS, D6)', async () => {
		const work = await temporary('specdesk-pathspec-')
		execFileSync('git', ['init', '-q', '-b', 'main', work])
		await mkdir(join(work, ':ws'))
		await writeFile(join(work, ':ws', 'workspace.json'), '{"schemaVersion":7}\n')
		await mkdir(join(work, 'real'))
		await writeFile(join(work, 'real', 'workspace.json'), '{"schemaVersion":7}\n')
		await symlink('real', join(work, ':link'))
		execFileSync('git', ['-C', work, 'add', '-A'])
		execFileSync('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'x'])
		await withGitSession({ kind: 'none' }, async (session) => {
			const read = (workspacePath: string) => inspectWorkspaceInTree(session, { gitArgs: [`--git-dir=${join(work, '.git')}`], revision: 'HEAD', workspacePath })
			expect(await read(':ws')).toEqual({ state: 'present', schemaVersion: 7 })
			// `:link` 是符號連結，照字面讀到的就是它，不會變成別的路徑。
			expect(await read(':link')).toMatchObject({ state: 'invalid' })
			expect(await read(':(top)real')).toEqual({ state: 'absent' })
		})
	})
})

describe('git timeouts', () => {
	it('kills the whole process group on a timeout, so no helper keeps running and acts later (P0-13, 23 §5 item 5)', async () => {
		const work = await temporary('specdesk-timeout-')
		const marker = join(work, 'helper-ran')
		// alias 開的 sh 是 git 的子程序（像 git-remote-https、ssh）；只砍 git 本身的話它會繼續跑，稍後建立 marker。
		const result = await withGitSession({ kind: 'none' }, session => session.run(['-c', `alias.slow=!sh -c 'sleep 1; touch "${marker}"'`, 'slow'], { cwd: work, timeoutMs: 200 }))
		expect(result).toMatchObject({ ok: false, timedOut: true })
		await new Promise(resolve => setTimeout(resolve, 1800))
		expect(existsSync(marker)).toBe(false)
	})

	it.each(['a timeout', 'the shutdown'])('lets git remove its own lock file when %s stops it, kills what ignores that, and says git did not answer', async (reason) => {
		const work = await temporary('specdesk-stop-')
		git(work, 'init', '-q')
		await writeFile(join(work, '.gitattributes'), '* filter=slow\n')
		await writeFile(join(work, 'a.txt'), 'a')
		const marker = join(work, 'filter-ran')
		const lock = join(work, '.git', 'index.lock')
		// `git add` 拿著 index.lock 等 clean filter；filter 不理 SIGTERM。
		const args = ['-c', `filter.slow.clean=trap "" TERM; i=0; while [ $i -lt 30 ]; do sleep 0.1; i=$((i+1)); done; touch "${marker}"; cat`, 'add', 'a.txt']
		try {
			const adding = withGitSession({ kind: 'none' }, session => session.run(args, { cwd: work, ...(reason === 'a timeout' ? { timeoutMs: 1000 } : {}) }))
			await vi.waitFor(() => expect(existsSync(lock)).toBe(true), { timeout: 10_000, interval: 10 })
			if (reason === 'the shutdown') {
				await haltGit()
				expect(existsSync(lock)).toBe(false)
				// 之後的 git 不執行。
				expect(await withGitSession({ kind: 'none' }, session => session.run(['--version'])).catch((error: unknown) => String(error))).toMatch(/shutting down/u)
			}
			expect(await adding).toMatchObject({ ok: false, exitCode: null })
			expect(existsSync(lock)).toBe(false)
			await new Promise(resolve => setTimeout(resolve, 3500))
			expect(existsSync(marker)).toBe(false)
		}
		finally { resumeGit() }
	}, 30_000)

	it('never reads "git did not answer" as "it is not there" (D183, D215, D244)', async () => {
		const stopped = { run: async () => ({ ok: false, stdout: '', stderr: 'git timed out after 120 seconds', exitCode: null, timedOut: true }) } as unknown as GitSession
		const commit = 'a'.repeat(40)
		for (const asked of [resolveCommit(stopped, '/x', commit), isAncestor(stopped, '/x', commit, commit), isSymbolicRef(stopped, '/x', 'refs/heads/a'), objectSize(stopped, '/x', commit), containsCommit(stopped, '/x', commit, [commit]), containedCommits(stopped, '/x', [commit], [commit])])
			await expect(asked).rejects.toBeInstanceOf(ChangeSetGitError)
		// 不當成壞掉的 clone：那會刪掉它重新 clone。
		expect(await inspectClone(stopped, '/x')).toMatchObject({ ok: false, failure: 'network' })
		// 目錄不存在（worktree 或 clone 不見了）就是沒有，和 git 沒有執行不同。
		const missing = join(await temporary('specdesk-missing-'), 'gone')
		await withGitSession({ kind: 'none' }, async (session) => {
			expect(await session.run(['--version'], { cwd: missing })).toMatchObject({ ok: false, exitCode: null, missingDirectory: true })
			expect([await resolveCommit(session, missing, commit), await isAncestor(session, missing, commit, commit), await inspectClone(session, missing)]).toEqual([undefined, false, 'unusable'])
		})
		// 回答「沒有」的照舊。
		const no = { run: async () => ({ ok: false, stdout: '', stderr: '', exitCode: 1, timedOut: false }) } as unknown as GitSession
		expect([await resolveCommit(no, '/x', commit), await isAncestor(no, '/x', commit, commit), await inspectClone(no, '/x')]).toEqual([undefined, false, 'unusable'])
	})

	it('settles from git\'s own exit when a helper outside its process group keeps the pipes open, and never reports that as a timeout (P0-13)', async () => {
		const work = await temporary('specdesk-exit-')
		const started = Date.now()
		// alias 開的 perl 脫離 git 的程序群組（setsid），握著 stdout、stderr 3 秒；git 本身馬上以 0 結束。
		const result = await withGitSession({ kind: 'none' }, session => session.run(['-c', 'alias.bg=!perl -MPOSIX -e \'exit 0 if fork; POSIX::setsid(); sleep 3\'', 'bg'], { cwd: work, timeoutMs: 2000 }))
		expect(result).toMatchObject({ ok: true })
		expect(Date.now() - started).toBeLessThan(2000)
	})
})

describe('G0 settings validation', () => {
	it('defaults the Workspace path to .specdesk (D89) and refuses paths outside a folder of the repository', () => {
		expect(normalizeWorkspacePath(undefined)).toBe('.specdesk')
		expect(normalizeWorkspacePath('docs/spec/')).toBe('docs/spec')
		for (const bad of ['', '.', '/abs', '../up', 'a/../b', '.git', 'a/.GIT/b', 'a\\b', 'a//b'])
			expect(() => normalizeWorkspacePath(bad), bad).toThrow(RepositoryError)
	})

	it('checks branch names and known_hosts lines', () => {
		expect(normalizeBranchName('refs/heads/release/2.0')).toBe('release/2.0')
		expect(normalizeBranchName(null)).toBeNull()
		for (const bad of ['-x', 'a..b', 'a b', 'a~1', 'x.lock', '.hidden', 'a/'])
			expect(() => normalizeBranchName(bad), bad).toThrow(RepositoryError)
		expect(normalizeKnownHosts('# comment\ngithub.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n')).toBe('github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n')
		expect(() => normalizeKnownHosts('github.com not-a-key')).toThrow(RepositoryError)
	})
})

describe('SSH keys (23 §7, D27)', () => {
	it('generates an ed25519 key pair in OpenSSH format that ssh-keygen reads, with a matching public key and fingerprint', async () => {
		const key = generateEd25519SshKey('specdesk-demo project')
		expect(key.privateKey.startsWith('-----BEGIN OPENSSH PRIVATE KEY-----\n')).toBe(true)
		expect(key.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+={0,2} specdesk-demo-project$/u)
		const directory = await temporary('specdesk-key-test-')
		const file = join(directory, 'id')
		await writeFile(file, key.privateKey, { mode: 0o600 })
		const derived = execFileSync('ssh-keygen', ['-y', '-P', '', '-f', file], { encoding: 'utf8' }).trim().split(' ').slice(0, 2).join(' ')
		expect(derived).toBe(key.publicKey.split(' ').slice(0, 2).join(' '))
		const listed = execFileSync('ssh-keygen', ['-l', '-f', file], { encoding: 'utf8' })
		expect(listed).toContain(key.fingerprint)
		expect(sshPublicKeyFingerprint(key.publicKey)).toBe(key.fingerprint)
		// 每次產生的都不一樣。
		expect(generateEd25519SshKey('x').publicKey).not.toBe(generateEd25519SshKey('x').publicKey)
	})

	it('reads an imported key without a passphrase and refuses one with a passphrase', async () => {
		const directory = await temporary('specdesk-import-test-')
		execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'plain', '-f', join(directory, 'plain')])
		execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', 'a passphrase', '-f', join(directory, 'locked')])
		const plain = normalizeImportedPrivateKey(await readFile(join(directory, 'plain'), 'utf8'))!
		const inspected = await inspectPrivateKey(plain)
		expect(inspected?.publicKey.split(' ').slice(0, 2).join(' ')).toBe((await readFile(join(directory, 'plain.pub'), 'utf8')).trim().split(' ').slice(0, 2).join(' '))
		const locked = normalizeImportedPrivateKey(await readFile(join(directory, 'locked'), 'utf8'))!
		expect(await inspectPrivateKey(locked)).toBeUndefined()
		expect(normalizeImportedPrivateKey('ssh-ed25519 AAAA public key')).toBeUndefined()
		expect(normalizeImportedPrivateKey('x'.repeat(20_000))).toBeUndefined()
	})
})

describe('isolated git (D171)', () => {
	it('removes the session directory and the private key file after the operation, even when it fails', async () => {
		const key = generateEd25519SshKey('cleanup')
		let directory = ''
		await expect(withGitSession({ kind: 'ssh', privateKey: key.privateKey, knownHosts: '' }, async (session) => {
			directory = session.directory
			expect((await stat(join(session.directory, 'id_key'))).mode & 0o777).toBe(0o600)
			expect((await stat(session.directory)).mode & 0o777).toBe(0o700)
			throw new Error('boom')
		})).rejects.toThrow('boom')
		await expect(stat(directory)).rejects.toThrow()
	})

	it('runs git without the host environment: no SSH agent, askpass, config parameters or host credentials', async () => {
		const saved = { ...process.env }
		Object.assign(process.env, { SSH_AUTH_SOCK: '/tmp/host-agent.sock', GIT_ASKPASS: '/bin/host-askpass', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'url.file:///nowhere/.insteadOf', GIT_CONFIG_VALUE_0: 'file://', GIT_SSH_COMMAND: 'host-ssh', GIT_DIR: '/tmp/elsewhere' })
		try {
			const printed = await withGitSession({ kind: 'none' }, async (session) => {
				const result = await session.run(['config', '--list', '--show-origin'])
				return result.ok ? result.stdout : result.stderr
			})
			// 只有 `-c` 給的設定（command line），沒有主機、使用者或環境變數的設定。
			for (const line of printed.split('\n').filter(Boolean)) expect(line.startsWith('command line:')).toBe(true)
			expect(printed).not.toContain('insteadof')
		}
		finally {
			for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]
			Object.assign(process.env, saved)
		}
	})
})

describe('the environment of the isolated git', () => {
	it('gives git only PATH, an empty HOME and the session\'s own variables: never the platform secrets or the host\'s Git, SSH and askpass settings', async () => {
		// git 的替身：記下拿到的環境變數，再交給真的 git。
		const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
		const shim = await temporary('specdesk-git-shim-')
		const log = join(shim, 'env.log')
		await writeFile(join(shim, 'git'), `#!/bin/sh\nenv >> "${log}"\nfor a in "$@"; do echo "ARG $a" >> "${log}"; done\necho ---- >> "${log}"\nexec "${realGit}" "$@"\n`, { mode: 0o755 })
		const saved = { ...process.env }
		const hostVariables = { SPECDESK_SECRET_KEY: 'platform-secret-key-value', SPECDESK_DATABASE_URL: 'postgres://u:db-password@h/d', SSH_AUTH_SOCK: '/tmp/agent', GIT_ASKPASS: '/bin/askpass', SSH_ASKPASS: '/bin/askpass', GIT_SSH: '/bin/ssh-wrapper', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.sshCommand', GIT_CONFIG_VALUE_0: 'injected-ssh-command', GIT_DIR: '/tmp/elsewhere', GIT_TRACE: '1', GIT_SSL_NO_VERIFY: '1', GIT_PROXY_COMMAND: '/bin/proxy-wrapper' }
		// 部署的 proxy 和 CA 設定照樣交給 git（23 §2〔推得：D171〕）。
		const deployment = { HTTPS_PROXY: 'http://proxy.internal:3128', https_proxy: 'http://proxy.internal:3128', HTTP_PROXY: 'http://proxy.internal:3129', ALL_PROXY: 'socks5://proxy.internal:1080', NO_PROXY: 'localhost,.internal', no_proxy: 'localhost,.internal', SSL_CERT_FILE: '/etc/ssl/corp.pem', SSL_CERT_DIR: '/etc/ssl/corp', GIT_SSL_CAINFO: '/etc/ssl/git-ca.pem', GIT_SSL_CAPATH: '/etc/ssl/git-ca' }
		// PATH 裡的相對路徑（L4）會讓 git 執行工作目錄裡的程式，只留絕對路徑。
		Object.assign(process.env, { ...hostVariables, ...deployment, PATH: `.:relative/bin:${shim}:${process.env.PATH}` })
		try {
			await withGitSession({ kind: 'https', username: 'oauth2', token: 'tok-session-123456', origin: 'https://git.example.com' }, async session => session.run(['--version']))
			await withGitSession({ kind: 'ssh', privateKey: generateEd25519SshKey('env').privateKey, knownHosts: '' }, async session => session.run(['--version']))
		}
		finally {
			for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]
			Object.assign(process.env, saved)
		}
		const recorded = await readFile(log, 'utf8')
		for (const [name, value] of Object.entries(hostVariables)) {
			expect(recorded, name).not.toContain(`${name}=`)
			if (value.length > 3) expect(recorded, name).not.toContain(value)
		}
		expect(recorded).toContain('GIT_CONFIG_GLOBAL=/dev/null')
		expect(recorded).toContain('GIT_CONFIG_NOSYSTEM=1')
		expect(recorded).toContain('GIT_TERMINAL_PROMPT=0')
		expect(recorded).toMatch(/GIT_SSH_COMMAND=ssh -F \/dev\/null -i '[^']+id_key' .*'IdentityAgent=none'.*'StrictHostKeyChecking=yes'.*'GlobalKnownHostsFile=\/dev\/null'/u)
		expect(recorded).toContain('GIT_ALLOW_PROTOCOL=https\n')
		expect(recorded).toContain('GIT_LITERAL_PATHSPECS=1\n')
		for (const [name, value] of Object.entries(deployment)) expect(recorded, name).toContain(`\n${name}=${value}\n`)
		for (const line of recorded.split('\n').filter(item => item.startsWith('PATH='))) {
			for (const entry of line.slice(5).split(':')) expect(entry.startsWith('/'), line).toBe(true)
		}
		// token 只給遠端所在的 origin（L1）：helper 掛在 credential.<origin>，沒有不分主機的 helper；轉址只跟著第一個請求
		// （改名的 repo 照樣能用，23 §2〔推得：D171、D203〕）。
		const httpsArgs = recorded.split('----')[1]!
		expect(httpsArgs).toContain('ARG credential.https://git.example.com.helper=!f()')
		expect(httpsArgs).not.toMatch(/ARG credential\.helper=!/u)
		expect(httpsArgs).toContain('ARG http.followRedirects=initial')
		expect(recorded).toContain('GIT_ALLOW_PROTOCOL=ssh\n')
		// token 只在 HTTPS 那一次、給認證輔助程式的變數裡。
		expect(recorded.split('----')[0]).toContain('SPECDESK_GIT_PASSWORD=tok-session-123456')
		// 每個 session 先建立 scratch repo、再執行指令，所以各有兩筆；SSH 那一個 session 沒有 token。
		expect(recorded.split('----').slice(2).join('')).not.toContain('tok-session-123456')
	})
})

describe('the ssh command of the isolated git (item 19)', () => {
	it('runs ssh with -F /dev/null, only the session key, no agent and only the session known_hosts, whatever the host environment says', async () => {
		// ssh 的替身：記下 git 交給它的參數和環境變數，再交給真的 ssh（連不上也沒關係，要看的是 argv）。
		const realSsh = execFileSync('sh', ['-c', 'command -v ssh'], { encoding: 'utf8' }).trim()
		const shim = await temporary('specdesk-ssh-shim-')
		const log = join(shim, 'ssh.log')
		await writeFile(join(shim, 'ssh'), `#!/bin/sh\nfor a in "$@"; do echo "ARG $a" >> "${log}"; done\nenv | sed 's/^/ENV /' >> "${log}"\nexec "${realSsh}" "$@"\n`, { mode: 0o755 })
		const saved = { ...process.env }
		Object.assign(process.env, { PATH: `${shim}:${process.env.PATH}`, SSH_AUTH_SOCK: '/tmp/host-agent.sock', GIT_SSH_COMMAND: 'host-ssh-wrapper', GIT_SSH: '/bin/host-ssh' })
		let sessionDirectory = ''
		try {
			await withGitSession({ kind: 'ssh', privateKey: generateEd25519SshKey('argv').privateKey, knownHosts: 'example.invalid ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' }, async (session) => {
				sessionDirectory = session.directory
				await session.run([`--git-dir=${session.scratchGitDir}`, 'ls-remote', '--', 'ssh://git@127.0.0.1:1/repo.git'], { timeoutMs: 20_000 })
			})
		}
		finally {
			for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name]
			Object.assign(process.env, saved)
		}
		const recorded = await readFile(log, 'utf8')
		const args = recorded.split('\n').filter(line => line.startsWith('ARG ')).map(line => line.slice(4))
		// -F /dev/null：不讀使用者和系統的 ssh_config（ProxyCommand、IdentityFile、Host 別名都不會生效）。
		expect(args.slice(0, 2)).toEqual(['-F', '/dev/null'])
		expect(args[args.indexOf('-i') + 1]).toBe(join(sessionDirectory, 'id_key'))
		for (const option of ['IdentitiesOnly=yes', 'IdentityAgent=none', 'BatchMode=yes', 'StrictHostKeyChecking=yes', `UserKnownHostsFile=${join(sessionDirectory, 'known_hosts')}`, 'GlobalKnownHostsFile=/dev/null', 'UpdateHostKeys=no', 'PasswordAuthentication=no', 'ControlPath=none', 'ForwardAgent=no'])
			expect(args, option).toContain(option)
		const env = recorded.split('\n').filter(line => line.startsWith('ENV ')).map(line => line.slice(4))
		expect(env.some(line => line.startsWith('SSH_AUTH_SOCK='))).toBe(false)
		expect(env.some(line => line.startsWith('GIT_SSH='))).toBe(false)
	})
})

describe('the temporary files of the isolated git (L5)', () => {
	it('keeps sessions under the data directory and removes only leftovers from before the server started', async () => {
		const home = await temporary('specdesk-tmp-home-')
		const directory = await gitTemporaryDirectory(home)
		expect(directory).toBe(join(home, 'tmp'))
		expect((await stat(directory)).mode & 0o777).toBe(0o700)
		let inside = ''
		await withGitSession({ kind: 'none' }, async (session) => { inside = session.directory }, { temporaryDirectory: directory })
		expect(inside.startsWith(`${directory}/specdesk-git-`)).toBe(true)
		// 崩潰留下的 session 和沒完成的 clone。
		await mkdir(join(directory, 'specdesk-git-old'), { recursive: true })
		await writeFile(join(directory, 'specdesk-git-old', 'id_key'), 'secret', { mode: 0o600 })
		await mkdir(join(directory, 'unrelated'))
		await mkdir(join(home, 'projects', 'p1', 'clone.partial-abc'), { recursive: true })
		await mkdir(join(home, 'projects', 'p1', 'clone'), { recursive: true })
		// 被強制結束的 git 留下的鎖檔：主要 worktree、變更集的 worktree 和 ref 的。
		const dotGit = join(home, 'projects', 'p1', 'clone', '.git')
		const locks = [join(dotGit, 'index.lock'), join(dotGit, 'worktrees', 'x', 'index.lock'), join(dotGit, 'refs', 'specdesk', 'change-sets', 'x.lock')]
		for (const lock of locks) {
			await mkdir(dirname(lock), { recursive: true })
			await writeFile(lock, '')
		}
		await writeFile(join(dotGit, 'worktrees', 'x', 'index'), 'kept')
		const startedAt = Date.now() + 1000
		expect(await removeStartupLeftovers(home, startedAt)).toEqual({ sessions: 1, partialClones: 1, gitLocks: 3 })
		expect(locks.filter(lock => existsSync(lock))).toEqual([])
		expect(existsSync(join(dotGit, 'worktrees', 'x', 'index'))).toBe(true)
		expect(existsSync(join(directory, 'specdesk-git-old'))).toBe(false)
		expect(existsSync(join(directory, 'unrelated'))).toBe(true)
		expect(existsSync(join(home, 'projects', 'p1', 'clone'))).toBe(true)
		// 這個程序啟動之後才建立的不動。
		await mkdir(join(directory, 'specdesk-git-new'))
		await writeFile(locks[0]!, '')
		expect(await removeStartupLeftovers(home, Date.now() - 60_000)).toEqual({ sessions: 0, partialClones: 0, gitLocks: 0 })
		expect(existsSync(locks[0]!)).toBe(true)
		expect(existsSync(join(directory, 'specdesk-git-new'))).toBe(true)
	})

	// P0-18 拿掉了檔案名冊，伺服器不再讀寫任何 `workspaces/<雜湊>/access.json`：連屬於現在專案 clone 的名冊也是遺留下來的。
	it('lists, without deleting, what the single-Workspace server of earlier versions left (L6)', async () => {
		const home = await temporary('specdesk-leftover-home-')
		await mkdir(join(home, 'projects', 'local-aaaaaaaaaaaaaaaaaaaaaaaa', 'storage'), { recursive: true })
		await mkdir(join(home, 'projects', '0193abcd-0000-7000-8000-000000000001', 'clone', '.specdesk'), { recursive: true })
		await mkdir(join(home, 'workspaces', 'old'), { recursive: true })
		await writeFile(join(home, 'workspaces', 'old', 'access.json'), JSON.stringify({ workspaceRoot: '/Users/someone/repo/.specdesk' }))
		await mkdir(join(home, 'workspaces', 'current'), { recursive: true })
		await writeFile(join(home, 'workspaces', 'current', 'access.json'), JSON.stringify({ workspaceRoot: join(realpathSync(home), 'projects', '0193abcd-0000-7000-8000-000000000001', 'clone', '.specdesk') }))
		await mkdir(join(home, 'workspaces', 'not-a-roster'), { recursive: true })
		expect([...await transitionalLeftovers(home)].sort()).toEqual([join(home, 'projects', 'local-aaaaaaaaaaaaaaaaaaaaaaaa'), join(home, 'workspaces', 'current'), join(home, 'workspaces', 'old')].sort())
		expect(existsSync(join(home, 'projects', 'local-aaaaaaaaaaaaaaaaaaaaaaaa'))).toBe(true)
	})

	it('keeps only absolute PATH entries (L4)', () => {
		expect(absoluteSearchPath('.:bin:/usr/bin::/opt/x/bin')).toBe('/usr/bin:/opt/x/bin')
		expect(absoluteSearchPath('relative')).toBe('/usr/local/bin:/usr/bin:/bin')
	})
})

describe('git failures', () => {
	it('classifies the messages of git, ssh, GitHub and GitLab', () => {
		expect(classifyGitFailure({ stderr: 'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.' })).toBe('auth')
		expect(classifyGitFailure({ stderr: 'fatal: Authentication failed for \'https://github.com/org/repo.git/\'' })).toBe('auth')
		expect(classifyGitFailure({ stderr: 'remote: HTTP Basic: Access denied' })).toBe('auth')
		expect(classifyGitFailure({ stderr: 'ERROR: The key you are authenticating with has been marked as read only.' })).toBe('auth')
		expect(classifyGitFailure({ stderr: 'Host key verification failed.\nfatal: Could not read from remote repository.' })).toBe('host_key')
		expect(classifyGitFailure({ stderr: 'ERROR: Repository not found.\nfatal: Could not read from remote repository.' })).toBe('not_found')
		expect(classifyGitFailure({ stderr: 'ssh: Could not resolve hostname nowhere: nodename nor servname provided' })).toBe('network')
		expect(classifyGitFailure({ stderr: ' ! [remote rejected] HEAD -> refs/specdesk/setup-check (deny updating a hidden ref)' })).toBe('rejected')
		// 一般 Git 伺服器的 404（D202）。
		expect(classifyGitFailure({ stderr: 'fatal: repository \'https://git.example.com/org/repo/\' not found' })).toBe('not_found')
		expect(classifyGitFailure({ stderr: 'fatal: \'/srv/gone.git\' does not appear to be a git repository\nfatal: Could not read from remote repository.' })).toBe('not_found')
		// 本機的狀態不是遠端找不到 repo，不能算認證失效（D5）。
		expect(classifyGitFailure({ stderr: 'fatal: not a git repository (or any of the parent directories): .git' })).toBe('local')
		expect(classifyGitFailure({ stderr: 'error: cannot run ssh: No such file or directory\nfatal: unable to fork' })).toBe('local')
		expect(classifyGitFailure({ stderr: 'error: unable to create file x: No such file or directory' })).toBe('local')
		expect(classifyGitFailure({ stderr: 'fatal: \'origin\' does not appear to be a git repository\nfatal: Could not read from remote repository.' })).toBe('local')
		// Linux 的 dash 執行 GIT_SSH_COMMAND 時，argv0 是整段指令，所以訊息開頭帶空白（CI 上實際的格式）。
		expect(classifyGitFailure({ stderr: 'ssh -F /dev/null -o IdentityAgent=none: 1: ssh: not found\nfatal: Could not read from remote repository.' })).toBe('local')
		expect(classifyGitFailure({ stderr: 'sh: 1: ssh: not found' })).toBe('local')
		// 擁有者不符是本機的設定錯誤（D215），訊息裡的路徑像其他分類的字也一樣。
		const dubious = 'fatal: detected dubious ownership in repository at \'/srv/Repository not found\'\nTo add an exception for this directory, call:\n\n\tgit config --global --add safe.directory \'/srv/Repository not found\''
		expect(classifyGitFailure({ stderr: dubious })).toBe('local')
		expect(isDubiousOwnership(dubious)).toBe(true)
		expect(isDubiousOwnership('fatal: not a git repository (or any of the parent directories): .git')).toBe(false)
		// 本機檔案權限的錯誤也是本機設定錯誤（25 §2〔推得：D215〕）；SSH 和遠端的 Permission denied 仍是認證。
		const localPermission = [
			'fatal: unknown error occurred while reading the configuration files',
			'fatal: unable to access \'/data/projects/p/clone/.git/config\': Permission denied',
			'error: cannot open .git/FETCH_HEAD: Permission denied',
			'fatal: could not open \'.git/HEAD\' for reading: Permission denied',
		]
		for (const stderr of localPermission) {
			expect(isLocalConfigurationFailure(stderr), stderr).toBe(true)
			expect(classifyGitFailure({ stderr }), stderr).toBe('local')
		}
		for (const stderr of ['git@github.com: Permission denied (publickey).', 'Permission denied, please try again.', 'remote: Permission denied']) {
			expect(isLocalConfigurationFailure(stderr), stderr).toBe(false)
		}
		expect(classifyGitFailure({ stderr: 'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.' })).toBe('auth')
	})

	it('classifies a push that authenticated but cannot write as push_denied, not as failed credentials; reads and real authentication failures keep their class (D227, D119, D202)', () => {
		const push = { push: true }
		// HTTPS：git 2.50、2.51 對 info/refs 的 403 和送 pack 的 POST 的 403 實際印出的訊息（本機的測試伺服器擷取；2.43、2.56 的
		// 寫法相同，訊息來自 curl 的錯誤字串）。
		const denied = [
			'remote: Permission to team/spec.git denied to specdesk-bot.\nfatal: unable to access \'https://github.com/team/spec.git/\': The requested URL returned error: 403',
			'error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403\nsend-pack: unexpected disconnect while reading sideband packet\nfatal: the remote end hung up unexpectedly',
			'remote: You are not allowed to push code to this project.\nfatal: unable to access \'https://gitlab.example.com/team/spec.git/\': The requested URL returned error: 403',
			'remote: Write access to repository not granted.\nfatal: unable to access \'https://github.com/team/spec.git/\': The requested URL returned error: 403',
			// SSH：認證已經通過，平台在 receive-pack 之前拒絕（GitHub 的唯讀 deploy key、沒有寫入權限的帳號；GitLab 的唯讀 deploy key
			// 和權限不足的帳號）。
			'ERROR: The key you are authenticating with has been marked as read only.\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.',
			'ERROR: Permission to team/spec.git denied to deploy key\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.',
			'remote:\nremote: ========================================================================\nremote:\nremote: ERROR: This deploy key does not have write access to this project.\nremote:\nremote: ========================================================================\nremote:\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.',
			'remote: GitLab: You are not allowed to push code to this project.\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.',
		]
		for (const stderr of denied) {
			expect(classifyGitFailure({ stderr }, push), stderr).toBe('push_denied')
			// 不是 push（fetch、ls-remote）時讀不到這個 repo：仍是認證失敗（D119）。
			expect(classifyGitFailure({ stderr }), stderr).toBe('auth')
		}
		// 真正的認證失敗、找不到 repo、主機金鑰改變：push 時也一樣算認證失效（D119、D202）。
		expect(classifyGitFailure({ stderr: 'remote: Invalid username or token.\nfatal: Authentication failed for \'https://github.com/team/spec.git/\'' }, push)).toBe('auth')
		expect(classifyGitFailure({ stderr: 'remote: HTTP Basic: Access denied\nfatal: Authentication failed for \'https://gitlab.example.com/team/spec.git/\'' }, push)).toBe('auth')
		expect(classifyGitFailure({ stderr: 'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.' }, push)).toBe('auth')
		expect(classifyGitFailure({ stderr: 'remote: Repository not found.\nfatal: repository \'https://github.com/team/spec.git/\' not found' }, push)).toBe('not_found')
		expect(classifyGitFailure({ stderr: 'fatal: unable to access \'https://github.com/team/spec.git/\': The requested URL returned error: 404' }, push)).toBe('not_found')
		expect(classifyGitFailure({ stderr: '@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.' }, push)).toBe('host_key')
		// ref 層級的拒絕（GitLab 的保護分支、pre-receive hook）照舊是 `rejected`。
		expect(classifyGitFailure({ stderr: 'remote: GitLab: You are not allowed to push code to protected branches on this project.\n ! [remote rejected] main -> main (pre-receive hook declined)\nerror: failed to push some refs' }, push)).toBe('rejected')
		// GitLab 經過 SSH 的「找不到 repo」也是 gitlab-shell 用 `remote: ` 送回、連線一開始就被拒：push 時仍是找不到 repo（D202）。
		expect(classifyGitFailure({ stderr: 'remote:\nremote: ========================================================================\nremote:\nremote: The project you were looking for could not be found or you don\'t have permission to view it.\nremote:\nremote: ========================================================================\nremote:\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.' }, push)).toBe('not_found')
	})

	it('never lets text a remote hook prints, or a timed-out push, decide push_denied or failed credentials (D227, 23 §5 item 5)', () => {
		const push = { push: true }
		// 逾時：即使 git 自己的 403 那一行在，ref 仍可能在程序被砍掉之前更新，不算確定沒有落地。
		expect(classifyGitFailure({ stderr: 'fatal: unable to access \'https://github.com/team/spec.git/\': The requested URL returned error: 403', timedOut: true }, push)).not.toBe('push_denied')
		// receive-pack 開始之後（hook 在跑），連線中斷：hook 印的文字（經過 sideband，git 加上 `remote: `），例如把 commit 訊息印出來，
		// 不能讓它變成沒有寫入權限、認證失敗、找不到 repo 或主機金鑰改變，那樣會清掉結果不明的紀錄或標成認證失效。
		const forged = [
			'remote: error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403',
			'remote: fatal: unable to access \'https://example.invalid/x.git/\': The requested URL returned error: 403',
			'remote: ERROR: The key you are authenticating with has been marked as read only.',
			'remote: You are not allowed to push code to this project.',
			'remote: fatal: Authentication failed for \'https://example.invalid/x.git/\'',
			'remote: Permission denied (publickey).',
			'remote: ERROR: Repository not found.',
			'remote: Host key verification failed.',
			'remote: HTTP 403 Permission to team/spec.git denied to someone.',
		]
		for (const line of forged) {
			const stderr = `${line}\nfatal: the remote end hung up unexpectedly`
			expect(classifyGitFailure({ stderr }, push), stderr).not.toMatch(/^(?:push_denied|auth|not_found|host_key)$/u)
			expect(classifyGitFailure({ stderr, timedOut: true }, push), stderr).toBe('network')
		}
		// hook 印出本機設定錯誤的措辭（擁有者不符、讀不到設定檔）：push 的失敗不是本機的設定錯誤（#60）；git 自己印的照舊是。
		for (const line of ['remote: fatal: detected dubious ownership in repository at \'/srv/x.git\'', 'remote: fatal: unable to access \'/srv/x.git/config\': Permission denied', 'remote: fatal: unknown error occurred while reading the configuration files']) {
			const stderr = `${line}\n ! [remote rejected] main -> main (pre-receive hook declined)\nerror: failed to push some refs to '/srv/x.git'`
			expect(classifyGitFailure({ stderr }, push), stderr).toBe('rejected')
			expect(classifyGitFailure({ stderr: `${line}\nfatal: the remote end hung up unexpectedly`, timedOut: true }, push), stderr).toBe('network')
			expect(classifyGitFailure({ stderr: line.slice('remote: '.length) }, push), stderr).toBe('local')
		}
		// HTTPS 的 403 只認 git 自己那一行的開頭：連線一開始就被拒、`remote: ` 的行保留下來時，裡面像 git 的文字也不算。
		expect(classifyGitFailure({ stderr: 'remote: fatal: unable to access \'https://example.invalid/x.git/\': The requested URL returned error: 403\nremote: error: RPC failed; HTTP 403 curl 22\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.' }, push)).not.toBe('push_denied')
		// SSH 伺服器的訊息沒有換行結尾：git 的那句接在同一行後面，仍然認得出是連線一開始就被拒（review 的實測輸出）。
		const initial = 'fatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n'
		expect(classifyGitFailure({ stderr: `remote: ERROR: You are not allowed to push code to this project.${initial}` }, push)).toBe('push_denied')
		// hook 偽造的那幾行都帶 `remote: `，最後不是 git 自己的兩行：不算連線一開始就被拒。
		expect(classifyGitFailure({ stderr: `remote: You are not allowed to push code to this project.\n${initial.split('\n').map(line => `remote: ${line}`).join('\n')}\nfatal: the remote end hung up unexpectedly` }, push)).not.toBe('push_denied')
		// 舊版 curl 在狀態碼後面加原因（`403 Forbidden`）。
		expect(classifyGitFailure({ stderr: 'fatal: unable to access \'https://github.com/team/spec.git/\': The requested URL returned error: 403 Forbidden' }, push)).toBe('push_denied')
		// SSH 平台的訊息只在連線一開始就被拒時才算（git 印出 `Could not read from remote repository.`）。
		expect(classifyGitFailure({ stderr: 'ERROR: The key you are authenticating with has been marked as read only.\nfatal: the remote end hung up unexpectedly' }, push)).not.toBe('push_denied')
		// 不是 push 時照舊（fetch 沒有 hook）。
		expect(classifyGitFailure({ stderr: 'remote: HTTP Basic: Access denied\nfatal: the remote end hung up unexpectedly' })).toBe('auth')
	})

	it('turns the refused refs of git push --porcelain into the lines the classifier reads (P0-14)', () => {
		const stdout = 'To ../remote.git\n!\trefs/heads/release/2.0:refs/heads/release/2.0\t[remote rejected] (pre-receive hook declined)\n=\trefs/heads/a:refs/heads/a\t[up to date]\nDone\n'
		const lines = porcelainRejections(stdout)
		expect(lines).toBe(' ! [remote rejected] refs/heads/release/2.0 (pre-receive hook declined)')
		expect(classifyGitFailure({ stderr: `remote: GitLab: You are not allowed to push code to protected branches on this project.\nerror: failed to push some refs to '../remote.git'\n${lines}` }, { push: true })).toBe('rejected')
		expect(porcelainRejections('To ../remote.git\n*\trefs/heads/a:refs/heads/a\t[new branch]\nDone\n')).toBe('')
	})

	it('classifies a missing ssh, with the message the shell really prints, as a local problem (F5)', async () => {
		const onlyGit = await temporary('specdesk-only-git-')
		await symlink(execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim(), join(onlyGit, 'git'))
		const saved = process.env.PATH
		process.env.PATH = onlyGit
		let failure: unknown
		try {
			await withGitSession({ kind: 'ssh', privateKey: generateEd25519SshKey('no-ssh').privateKey, knownHosts: 'example.invalid ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl' }, async (session) => {
				failure = await listRemoteRefs(session, { url: 'ssh://git@127.0.0.1:1/repo.git', local: false })
			})
		}
		finally {
			process.env.PATH = saved
		}
		expect(failure).toMatchObject({ ok: false, failure: 'local' })
		expect((failure as { detail: string }).detail).toMatch(/command not found|not found/u)
	})

	it('redacts tokens, private keys and passwords in URLs', () => {
		const key = generateEd25519SshKey('redact').privateKey
		const text = `fatal: unable to access 'https://oauth2:tok-abcdef@host/repo': 401\n${key}\nused tok-abcdef`
		const redacted = redactGitOutput(text, ['tok-abcdef'])
		expect(redacted).not.toContain('tok-abcdef')
		expect(redacted).not.toContain('OPENSSH PRIVATE KEY-----\nb3Bl')
		expect(redacted).toContain('[redacted]')
	})

	it('redacts long output in linear time, so a remote cannot stall the server with a long message', () => {
		const long = `remote: ${'x'.repeat(2 * 1024 * 1024)} https://oauth2:tok-abcdef@host/repo ${'A'.repeat(100_000)}`
		const started = performance.now()
		const redacted = redactGitOutput(long, [])
		expect(performance.now() - started).toBeLessThan(2000)
		expect(redacted).not.toContain('tok-abcdef')
	})

	it('parses ls-remote with the HEAD symref', () => {
		const refs = parseLsRemote('ref: refs/heads/trunk\tHEAD\n' + `${'a'.repeat(40)}\tHEAD\n${'a'.repeat(40)}\trefs/heads/trunk\n${'b'.repeat(40)}\trefs/heads/release/2.0\n${'c'.repeat(40)}\trefs/tags/v1\n`)
		expect(refs.headBranch).toBe('trunk')
		expect([...refs.heads.keys()]).toEqual(['trunk', 'release/2.0'])
		expect(parseLsRemote('').heads.size).toBe(0)
	})
})
