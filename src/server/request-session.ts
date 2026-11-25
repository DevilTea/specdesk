import type { H3Event } from 'h3'

import { createScopedWorkspaceSession, type ScopedWorkspaceSession } from '../application/access/scoped-session'
import { requestPrincipal, requestProjectState } from './access/http'
import { transitionalProject } from './runtime'

/**
 * 請求的專案的 application session，限定在請求已驗證的身分和專案目前的狀態（P0-06，29 §8）。路由還沒有依專案
 * 區分（P0-17），過渡期一律是選定的 Workspace（`runtime.ts` 的 `transitionalProject`）；專案的 runtime 開啟
 * （含復原）之後才回傳。
 */
export async function requestSession(event: H3Event): Promise<ScopedWorkspaceSession> {
	const project = await transitionalProject()
	const state = requestProjectState(event)
	return createScopedWorkspaceSession(project.app, requestPrincipal(event), { transport: 'http', leases: project.leases, ...(state !== undefined ? { project: state } : {}) })
}
