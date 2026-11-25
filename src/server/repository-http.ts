import type { H3Event } from 'h3'
import { z } from 'zod'

import { REMOTE_URL_MAX_LENGTH } from '../platform/git/remote-url'
import { PRIVATE_KEY_MAX_LENGTH } from '../platform/git/ssh-key'
import { TOKEN_MAX_LENGTH } from '../platform/repositories/store'
import { projectPayload, routeParam, runProjectRoute } from './projects-http'
import type { ProjectFetcher } from './projects/fetcher'
import type { ProjectSetup } from './projects/setup'
import { getServerRuntime } from './runtime'

/**
 * 專案 G0 的 HTTP 介面（P0-09；23 §2、§7，29 §6、§8）。P0-18 的精靈依序呼叫；和其他專案路由一樣只接受平台帳號
 * 的 cookie session（`/api/projects/*` 是 `platform` 類別），權限和狀態由 `setup.ts` 判斷：讀取給成員和平台
 * 管理員，改變給有 `project.admin` 的成員，封存中一律拒絕（D197）。
 *
 * - `GET /api/projects/:slug/repository`：專案、G0 設定（沒有機密：公鑰、指紋、到期日）和最近一次 fetch 的結果。
 * - `PUT /api/projects/:slug/repository`：`{ remoteUrl?, workspacePath?, knownHosts?, defaultBranchOverride? }`。
 * - `PUT /api/projects/:slug/repository/credential`：`{ kind: 'ssh_generate' }`、`{ kind: 'ssh_import', privateKey }`、
 *   `{ kind: 'https_token', token, username?, expiresAt? }` 或 `{ kind: 'none' }`（本機 repo）。回應只有公開的
 *   資訊（SSH 公鑰給人註冊成 deploy key），私鑰和 token 不會出現在任何回應或 log；匯入私鑰時帶 D27 的 `warning`。
 * - `POST /api/projects/:slug/repository/verify`：讀寫驗證、偵測預設分支、空 repo 拒絕（D175）；認證失效的專案
 *   通過時解除。
 * - `POST /api/projects/:slug/repository/clone`：clone，完成 G0（D181）。
 */

export type HttpRepositoryServices = Readonly<{ setup: () => ProjectSetup; fetcher: () => ProjectFetcher }>

const defaults: HttpRepositoryServices = { setup: () => getServerRuntime().setup, fetcher: () => getServerRuntime().fetcher }

const configureSchema = z.object({
	remoteUrl: z.string().max(REMOTE_URL_MAX_LENGTH * 2).optional(),
	workspacePath: z.string().max(1000).optional(),
	knownHosts: z.string().max(128 * 1024).nullable().optional(),
	defaultBranchOverride: z.string().max(1000).nullable().optional(),
}).strict()

const credentialSchema = z.discriminatedUnion('kind', [
	z.object({ kind: z.literal('ssh_generate') }).strict(),
	z.object({ kind: z.literal('ssh_import'), privateKey: z.string().max(PRIVATE_KEY_MAX_LENGTH * 2) }).strict(),
	z.object({ kind: z.literal('https_token'), token: z.string().max(TOKEN_MAX_LENGTH * 2), username: z.string().max(200).optional(), expiresAt: z.string().max(64).nullable().optional() }).strict(),
	z.object({ kind: z.literal('none') }).strict(),
])

export function getRepositoryForHttp(event: H3Event, services: HttpRepositoryServices = defaults) {
	return runProjectRoute(event, async (actor) => {
		const { project, repository } = await services.setup().view(routeParam(event, 'slug'), actor)
		return { project, repository, fetch: services.fetcher().status(project.id) ?? null }
	})
}

export async function configureRepositoryForHttp(event: H3Event, services: HttpRepositoryServices = defaults) {
	const body = await projectPayload(event, configureSchema)
	if (!body.ok) return body.response
	return runProjectRoute(event, async actor => ({ repository: await services.setup().configure(routeParam(event, 'slug'), body.data, actor) }))
}

export async function setRepositoryCredentialForHttp(event: H3Event, services: HttpRepositoryServices = defaults) {
	const body = await projectPayload(event, credentialSchema)
	if (!body.ok) return body.response
	return runProjectRoute(event, actor => services.setup().setCredential(routeParam(event, 'slug'), body.data, actor))
}

export function verifyRepositoryForHttp(event: H3Event, services: HttpRepositoryServices = defaults) {
	return runProjectRoute(event, actor => services.setup().verify(routeParam(event, 'slug'), actor))
}

export function cloneRepositoryForHttp(event: H3Event, services: HttpRepositoryServices = defaults) {
	return runProjectRoute(event, actor => services.setup().complete(routeParam(event, 'slug'), actor))
}
