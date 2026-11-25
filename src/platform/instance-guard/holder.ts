import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'

import { isRecord } from '../../domain/validation'

/**
 * 實例守衛的持有者（D191、D194）：哪一個程序持有資料目錄和資料庫租約。只用來寫進拒絕訊息、資料庫租約
 * 的紀錄，以及讓 CLI 找到伺服器的 port（`specdesk account create|setup-link` 的預設 origin），不用來判斷守衛是否
 * 有效：資料目錄靠作業系統的檔案鎖，資料庫靠租約的到期時間。
 */
export type InstanceHolder = Readonly<{
	/** 每次啟動隨機產生。 */
	instanceId: string
	pid: number
	hostname: string
	/** ISO 8601 UTC。 */
	startedAt: string
	/** 這個實例的資料目錄（`SPECDESK_HOME`）。 */
	dataDirectory: string
	/** 伺服器內部的 loopback origin，給同一台主機上的 CLI 用。 */
	origin?: string
	/** 主機的開機識別（`boot-staleness.ts`），讓 CLI 不相信上一次開機留下、pid 剛好被重複使用的記錄。 */
	bootId?: string
}>

/** 資料目錄裡記錄目前持有者的檔案（`instance.lock` 旁邊）；只是說明，鎖本身在 `instance.lock`。 */
export const INSTANCE_HOLDER_FILE = 'instance.json'

export function createInstanceHolder(input: Readonly<{ dataDirectory: string; origin?: string; now?: () => Date }>): InstanceHolder {
	return Object.freeze({
		instanceId: randomUUID(),
		pid: process.pid,
		hostname: hostname(),
		startedAt: (input.now?.() ?? new Date()).toISOString(),
		dataDirectory: input.dataDirectory,
		...(input.origin ? { origin: input.origin } : {}),
	})
}

/** 讀回 JSON 形式的持有者；格式不對時回傳 undefined。 */
export function parseInstanceHolder(value: unknown): InstanceHolder | undefined {
	if (!isRecord(value)) return undefined
	const { instanceId, pid, hostname: host, startedAt, dataDirectory, origin, bootId } = value
	if (typeof instanceId !== 'string' || typeof pid !== 'number' || !Number.isInteger(pid) || typeof host !== 'string'
		|| typeof startedAt !== 'string' || typeof dataDirectory !== 'string')
		return undefined
	return Object.freeze({ instanceId, pid, hostname: host, startedAt, dataDirectory, ...(typeof origin === 'string' ? { origin } : {}), ...(typeof bootId === 'string' ? { bootId } : {}) })
}

/**
 * 資料目錄裡記錄的持有者；沒有檔案或讀不懂時回傳 undefined。這個檔案在崩潰後會留下來，所以它不代表持有者
 * 還在執行；拒絕訊息只在檔案鎖確實被持有時才引用它。
 */
export function readInstanceHolder(dataDirectory: string): InstanceHolder | undefined {
	try {
		return parseInstanceHolder(JSON.parse(readFileSync(join(dataDirectory, INSTANCE_HOLDER_FILE), 'utf8')) as unknown)
	}
	catch {
		return undefined
	}
}

/** 拒絕訊息裡描述持有者的文字。 */
export function describeInstanceHolder(holder: InstanceHolder | undefined): string {
	if (!holder) return 'an instance whose details were not recorded'
	return `instance ${holder.instanceId} (pid ${holder.pid} on host ${holder.hostname}, data directory ${holder.dataDirectory}, started ${holder.startedAt})`
}
