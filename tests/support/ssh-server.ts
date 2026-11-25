import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'

import { freePort } from './workbench-server'

/**
 * 測試用的本機 SSH 伺服器（P0-09）：以目前的使用者執行 `sshd`，只聽 loopback、只接受 `authorized_keys` 裡的
 * 公鑰。主機上沒有 `sshd`、或不能以一般使用者啟動（例如缺少 privilege separation 目錄）時回傳 undefined，
 * 測試跳過。
 */
export type SshServer = Readonly<{
	port: number
	/** `ssh://<user>@127.0.0.1:<port><path>` */
	urlFor(path: string): string
	/** 這台伺服器的主機金鑰，known_hosts 格式（`[127.0.0.1]:<port> ssh-ed25519 ...`）。 */
	knownHosts: string
	/** 主機金鑰的指紋（`ssh-keygen -l`）。 */
	hostFingerprint: string
	/** 另一把不相干的主機金鑰（測試主機金鑰不符）。 */
	wrongKnownHosts: string
	authorize(publicKey: string): Promise<void>
	close(): Promise<void>
}>

const SSHD = '/usr/sbin/sshd'

/** 這個 sshd 認不認得某個設定（`sshd -t -o`）。 */
function supportsOption(option: string): boolean {
	try {
		execFileSync(SSHD, ['-t', '-f', '/dev/null', '-o', option, '-o', 'HostKey=/nonexistent'], { stdio: 'pipe' })
		return true
	}
	catch (error) {
		return !String((error as { stderr?: unknown }).stderr ?? '').includes('Bad configuration option')
	}
}

export async function startSshServer(): Promise<SshServer | undefined> {
	if (!existsSync(SSHD)) return undefined
	const directory = await realpath(await mkdtemp(join(tmpdir(), 'specdesk-sshd-')))
	const port = await freePort()
	const keygen = (file: string) => execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(directory, file)], { stdio: 'ignore' })
	keygen('host_key')
	keygen('other_host_key')
	const authorized = join(directory, 'authorized_keys')
	await writeFile(authorized, '', { mode: 0o600 })
	await writeFile(join(directory, 'sshd_config'), [
		`Port ${port}`,
		'ListenAddress 127.0.0.1',
		`HostKey ${join(directory, 'host_key')}`,
		`AuthorizedKeysFile ${authorized}`,
		`PidFile ${join(directory, 'sshd.pid')}`,
		'StrictModes no',
		'PasswordAuthentication no',
		'KbdInteractiveAuthentication no',
		'UsePAM no',
		// OpenSSH 9.8 起，主機金鑰或認證失敗的來源會被暫時擋下；測試故意製造這些失敗，再用同一個位址連線。
		...(supportsOption('PerSourcePenalties no') ? ['PerSourcePenalties no'] : []),
		'',
	].join('\n'))
	const child: ChildProcess = spawn(SSHD, ['-D', '-e', '-f', join(directory, 'sshd_config')], { stdio: ['ignore', 'ignore', 'pipe'] })
	const started = await new Promise<boolean>((resolve) => {
		let output = ''
		const timer = setTimeout(() => resolve(false), 5000)
		child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
			output += chunk
			if (output.includes('Server listening')) {
				clearTimeout(timer)
				resolve(true)
			}
		})
		child.once('exit', () => {
			clearTimeout(timer)
			resolve(false)
		})
	})
	async function close(): Promise<void> {
		if (child.exitCode === null && child.signalCode === null) {
			const exited = new Promise(resolve => child.once('exit', resolve))
			child.kill('SIGTERM')
			await exited
		}
		await rm(directory, { recursive: true, force: true })
	}
	if (!started) {
		await close()
		return undefined
	}
	const hostLine = async (file: string) => `[127.0.0.1]:${port} ${(await readFile(join(directory, `${file}.pub`), 'utf8')).trim().split(/\s+/u).slice(0, 2).join(' ')}\n`
	return {
		port,
		urlFor: path => `ssh://${userInfo().username}@127.0.0.1:${port}${path}`,
		knownHosts: await hostLine('host_key'),
		hostFingerprint: execFileSync('ssh-keygen', ['-l', '-f', join(directory, 'host_key.pub')], { encoding: 'utf8' }).split(/\s+/u)[1]!,
		wrongKnownHosts: await hostLine('other_host_key'),
		authorize: async (publicKey: string) => { await writeFile(authorized, `${publicKey.trim()}\n`, { mode: 0o600 }) },
		close,
	}
}
