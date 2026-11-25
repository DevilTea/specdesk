import { getPlatformConfig } from '../platform/config'
import type { PlatformDatabase } from '../platform/database/connection'
import { getPlatformDatabase } from '../platform/database/runtime'
import { ProjectService } from '../platform/projects/service'

/**
 * 伺服器程序共用的專案服務（P0-06）：用平台設定的政策和平台資料庫建立。資料庫還在 migration 時會等它完成
 * （`getPlatformDatabase`）。同一個資料庫連線共用同一份；測試關掉再重新開啟資料庫時，會換成新連線的那一份
 * （專案服務沒有自己的狀態，只有變更的監聽者）。
 */
let cached: Readonly<{ database: PlatformDatabase; service: ProjectService }> | undefined

export async function getProjectService(): Promise<ProjectService> {
	const database = await getPlatformDatabase()
	if (cached?.database !== database) cached = { database, service: new ProjectService({ db: database.db, policy: getPlatformConfig().policy }) }
	return cached.service
}

/** 測試用：丟掉共用的實例（換了平台設定之後）。 */
export function resetProjectService(): void {
	cached = undefined
}
