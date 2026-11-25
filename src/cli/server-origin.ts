import { stat } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'

import { currentBootId, isFromEarlierBoot } from '../persistence/boot-staleness'
import { INSTANCE_HOLDER_FILE, readInstanceHolder } from '../platform/instance-guard/holder'
import { DEFAULT_LOOPBACK_BIND_HOST, isLoopbackHostname, resolveListenPort } from '../server/network-access'

/**
 * CLI 印出的連結預設指向哪裡：loopback 上伺服器的 port（Clause 01a1144e-568f-7f4b-9d37-0aa746286a3f，原本給
 * `specdesk invite create`，P0-05 起給 `specdesk account create|setup-link`）。
 *
 * 執行中的伺服器把內部 origin 記在資料目錄的 `instance.json`（實例守衛，P0-08）。這裡只讀那個檔案，不取得實例
 * 守衛（D193）；檔案是同一台主機、這次開機（`boot-staleness.ts`：記錄的開機識別相同，沒有識別時看修改時間是否
 * 在開機之後）、程序還在的伺服器寫的才採用，所以上一次開機留下、pid 剛好被重複使用的記錄不算數；否則用
 * `specdesk dev` 會用的 port（`NITRO_PORT`、`PORT`、3000）。
 */
export async function runningServerOrigin(home: string, env: Readonly<Record<string, string | undefined>>): Promise<string> {
	const holder = readInstanceHolder(home)
	const writtenAt = await stat(join(home, INSTANCE_HOLDER_FILE)).catch(() => undefined)
	if (holder?.origin && writtenAt && holder.hostname === hostname() && !isFromEarlierBoot(holder, writtenAt, await currentBootId()) && isProcessAlive(holder.pid)) {
		try {
			const recorded = new URL(holder.origin)
			if (recorded.protocol === 'http:' && isLoopbackHostname(recorded.hostname)) return recorded.origin
		}
		catch { /* fall back to the configured port */ }
	}
	return `http://${DEFAULT_LOOPBACK_BIND_HOST}:${resolveListenPort(env)}`
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	}
	catch (error) {
		return (error as NodeJS.ErrnoException)?.code === 'EPERM'
	}
}
