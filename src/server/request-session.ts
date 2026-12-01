import type { H3Event } from 'h3'

import { createScopedWorkspaceSession, type ScopedWorkspaceSession } from '../application/access/scoped-session'
import { requestPrincipal, requestProjectState } from './access/http'
import type { ProjectContext } from './projects/context'
import { getTokenService } from './platform-tokens'
import { guardProjectWrite, principalPermissions, scopedWriteGuard, type ProjectWriteGuard } from './projects/write-gate'
import { getServerRuntime, transitionalProject } from './runtime'

/**
 * 請求的專案的 application session，限定在請求已驗證的身分和專案目前的狀態（P0-06，29 §8）。這些過渡期路由還沒有依專案
 * 區分（P0-18），一律是選定的 Workspace（`runtime.ts` 的 `transitionalProject`）；專案的 runtime 開啟
 * （含復原）之後才回傳。
 *
 * 寫入在專案的寫入閘門裡、真正寫入之前重新檢查專案狀態和成員資格（`projects/write-gate.ts`），所以請求開始之後才
 * 封存的專案也不會被寫入。
 */
export async function requestSession(event: H3Event): Promise<ScopedWorkspaceSession> {
	const project = await transitionalProject()
	const state = requestProjectState(event)
	const guard = state === undefined ? undefined : requestWriteGuard(event, project)
	return createScopedWorkspaceSession(project.app, requestPrincipal(event), {
		transport: 'http',
		leases: project.leases,
		...(state !== undefined ? { project: state } : {}),
		...(guard ? { writeGuard: scopedWriteGuard(guard) } : {}),
	})
}

/** 請求的寫入閘門檢查（過渡期專案）：寫的人是 cookie session 的帳號，或專案 token（權限每次重新計算，P0-07）。 */
export function requestWriteGuard(event: H3Event, project: ProjectContext): ProjectWriteGuard {
	const runtime = getServerRuntime()
	return guardProjectWrite({
		gate: runtime.writeGate,
		projects: runtime.projectService,
		projectId: project.projectId,
		permissionsOf: principalPermissions(requestPrincipal(event), { projects: runtime.projectService, tokens: getTokenService, projectId: project.projectId }),
	})
}
