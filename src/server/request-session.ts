import type { H3Event } from 'h3'

import { createScopedWorkspaceSession, type ScopedWorkspaceSession } from '../application/access/scoped-session'
import { requestPrincipal } from './access/http'
import { transitionalProject } from './runtime'

/**
 * 請求的專案的 application session，限定在請求已驗證的身分。路由還沒有依專案區分（P0-17），過渡期一律是
 * 選定的 Workspace（`runtime.ts` 的 `transitionalProject`）；專案的 runtime 開啟（含復原）之後才回傳。
 */
export async function requestSession(event: H3Event): Promise<ScopedWorkspaceSession> {
	const project = await transitionalProject()
	return createScopedWorkspaceSession(project.app, requestPrincipal(event), { transport: 'http', leases: project.leases })
}
