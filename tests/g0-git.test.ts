import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { absoluteSearchPath, classifyGitFailure, gitTemporaryDirectory, inspectPrivateKey, redactGitOutput, withGitSession } from '../src/platform/git/isolated-git'
import { removeStartupLeftovers, transitionalLeftovers } from '../src/server/projects/leftovers'
import { parseLsRemote } from '../src/platform/git/operations'
import { parseRemoteUrl, RemoteUrlError } from '../src/platform/git/remote-url'
import { generateEd25519SshKey, normalizeImportedPrivateKey, sshPublicKeyFingerprint } from '../src/platform/git/ssh-key'
import { normalizeBranchName, normalizeKnownHosts, normalizeWorkspacePath, RepositoryError } from '../src/platform/repositories/store'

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
			'https://user@github.com:443/Org/Repo.git/',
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
		['https://github.com/org/repo?x=1', 'remote.invalid'],
		['--upload-pack=touch /tmp/pwned', 'remote.invalid'],
		['ssh://-oProxyCommand=touch/x/repo', 'remote.invalid'],
		['-oProxyCommand=x:repo', 'remote.invalid'],
		['relative/path', 'remote.invalid'],
		['https://github.com/', 'remote.invalid'],
		['git@github.com:org/repo with space', 'remote.invalid'],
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

	it('accepts http:// only with the test option', () => {
		expect(parseRemoteUrl('http://127.0.0.1:8080/remote.git', { allowInsecureHttp: true }).transport).toBe('http')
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
		const hostVariables = { SPECDESK_SECRET_KEY: 'platform-secret-key-value', SPECDESK_DATABASE_URL: 'postgres://u:db-password@h/d', SSH_AUTH_SOCK: '/tmp/agent', GIT_ASKPASS: '/bin/askpass', SSH_ASKPASS: '/bin/askpass', GIT_SSH: '/bin/ssh-wrapper', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.sshCommand', GIT_CONFIG_VALUE_0: 'injected-ssh-command', GIT_DIR: '/tmp/elsewhere', GIT_TRACE: '1' }
		// PATH 裡的相對路徑（L4）會讓 git 執行工作目錄裡的程式，只留絕對路徑。
		Object.assign(process.env, { ...hostVariables, PATH: `.:relative/bin:${shim}:${process.env.PATH}` })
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
		for (const line of recorded.split('\n').filter(item => item.startsWith('PATH='))) {
			for (const entry of line.slice(5).split(':')) expect(entry.startsWith('/'), line).toBe(true)
		}
		// token 只給遠端所在的 origin，不跟著轉址（L1）：helper 掛在 credential.<origin>，沒有不分主機的 helper。
		const httpsArgs = recorded.split('----')[1]!
		expect(httpsArgs).toContain('ARG credential.https://git.example.com.helper=!f()')
		expect(httpsArgs).not.toMatch(/ARG credential\.helper=!/u)
		expect(httpsArgs).toContain('ARG http.followRedirects=false')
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
		const startedAt = Date.now() + 1000
		expect(await removeStartupLeftovers(home, startedAt)).toEqual({ sessions: 1, partialClones: 1 })
		expect(existsSync(join(directory, 'specdesk-git-old'))).toBe(false)
		expect(existsSync(join(directory, 'unrelated'))).toBe(true)
		expect(existsSync(join(home, 'projects', 'p1', 'clone'))).toBe(true)
		// 這個程序啟動之後才建立的不動。
		await mkdir(join(directory, 'specdesk-git-new'))
		expect(await removeStartupLeftovers(home, Date.now() - 60_000)).toEqual({ sessions: 0, partialClones: 0 })
		expect(existsSync(join(directory, 'specdesk-git-new'))).toBe(true)
	})

	it('lists, without deleting, what the single-Workspace server of earlier versions left (L6)', async () => {
		const home = await temporary('specdesk-leftover-home-')
		await mkdir(join(home, 'projects', 'local-aaaaaaaaaaaaaaaaaaaaaaaa', 'storage'), { recursive: true })
		await mkdir(join(home, 'projects', '0193abcd-0000-7000-8000-000000000001', 'clone', '.specdesk'), { recursive: true })
		await mkdir(join(home, 'workspaces', 'old'), { recursive: true })
		await writeFile(join(home, 'workspaces', 'old', 'access.json'), JSON.stringify({ workspaceRoot: '/Users/someone/repo/.specdesk' }))
		await mkdir(join(home, 'workspaces', 'current'), { recursive: true })
		await writeFile(join(home, 'workspaces', 'current', 'access.json'), JSON.stringify({ workspaceRoot: join(realpathSync(home), 'projects', '0193abcd-0000-7000-8000-000000000001', 'clone', '.specdesk') }))
		expect([...await transitionalLeftovers(home)].sort()).toEqual([join(home, 'projects', 'local-aaaaaaaaaaaaaaaaaaaaaaaa'), join(home, 'workspaces', 'old')].sort())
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
