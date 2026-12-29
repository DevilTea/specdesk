import type { H3Event } from 'h3'
import { z } from 'zod'

import { REMOTE_URL_MAX_BYTES } from '../platform/git/remote-url'
import { PRIVATE_KEY_MAX_LENGTH } from '../platform/git/ssh-key'
import { TOKEN_MAX_LENGTH } from '../platform/repositories/store'
import { projectPayload, routeParam, runProjectRoute } from './projects-http'
import type { ProjectFetcher } from './projects/fetcher'
import type { ProjectSetup } from './projects/setup'
import { getServerRuntime } from './runtime'

/**
 * 專案 G0 的 HTTP 介面（P0-09；23 §2、§7，29 §6、§8）。Workbench 的 G0 精靈依序呼叫；和其他專案路由一樣接受平台帳號
 * 的 cookie session（或那個專案的 Bearer token，存取守衛），權限和狀態由 `setup.ts` 判斷：讀取給成員和平台
 * 管理員，改變給有 `project.admin` 的成員，封存中一律拒絕（D197）。
 *
 * - `GET /api/projects/:slug/repository`：專案、G0 設定和最近一次 fetch 的結果。認證的公開資訊（種類、公鑰、指紋、到期日）只給專案管理，其他人的回應沒有 `credential`。
 * - `PUT /api/projects/:slug/repository`：`{ remoteUrl?, workspacePath?, knownHosts?, defaultBranchOverride?, fetchIntervalSeconds?, changeSetBackups?, botIdentity? }`
 *   （fetch 間隔是秒，60–86400，null 改回預設的 5 分鐘，D204；clone 之後也可以改；`botIdentity` 是 `{ name, email }`，merge commit
 *   的 author 和 committer，null 用服務內部的身分，23 §2 第 4 點）。
 * - `PUT /api/projects/:slug/repository/credential`：`{ kind: 'ssh_generate' }`、`{ kind: 'ssh_import', privateKey }`、
 *   `{ kind: 'https_token', token, username?, expiresAt? }` 或 `{ kind: 'none' }`（本機 repo）。回應只有公開的
 *   資訊（SSH 公鑰給人註冊成 deploy key），私鑰和 token 不會出現在任何回應或 log；匯入私鑰時帶 D27 的 `warning`。
 * - `POST /api/projects/:slug/repository/verify`：讀寫驗證、偵測預設分支、空 repo 拒絕（D175）；認證失效的專案
 *   通過時解除。
 * - `POST /api/projects/:slug/repository/clone`：clone，完成 G0（D181）。
 * - `POST /api/projects/:slug/repository/host-keys/scan`、`…/host-keys/confirm`：SSH 主機金鑰的確認（D201）。
 */

export type HttpRepositoryServices = Readonly<{ setup: () => ProjectSetup; fetcher: () => ProjectFetcher }>

const defaults: HttpRepositoryServices = { setup: () => getServerRuntime().setup, fetcher: () => getServerRuntime().fetcher }

const configureSchema = z.object({
	remoteUrl: z.string().max(REMOTE_URL_MAX_BYTES * 2).optional(),
	workspacePath: z.string().max(1000).optional(),
	knownHosts: z.string().max(128 * 1024).nullable().optional(),
	defaultBranchOverride: z.string().max(1000).nullable().optional(),
	// 範圍（1 分鐘到 24 小時）由 `store.ts` 檢查，錯誤訊息和 CLI 一致。
	fetchIntervalSeconds: z.number().nullable().optional(),
	// 變更集的遠端備份開關（D87、D117，預設開啟；P0-11）。
	changeSetBackups: z.boolean().optional(),
	// bot 的 commit 身分（23 §2 第 4 點；P0-13 的 merge commit 用），null 改回服務內部的身分；格式由 `store.ts` 檢查。
	botIdentity: z.object({ name: z.string().max(1000), email: z.string().max(1000) }).strict().nullable().optional(),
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

const confirmHostKeysSchema = z.object({ fingerprints: z.array(z.string().max(200)).min(1).max(16) }).strict()

/** `POST /api/projects/:slug/repository/host-keys/scan`：連線取得主機金鑰，回傳指紋，不儲存（D201）。 */
export function scanHostKeysForHttp(event: H3Event, services: HttpRepositoryServices = defaults) {
	return runProjectRoute(event, actor => services.setup().scanHostKeys(routeParam(event, 'slug'), actor))
}

/** `POST /api/projects/:slug/repository/host-keys/confirm`：`{ fingerprints }`，再連線一次，只存相符的金鑰（D201）。 */
export async function confirmHostKeysForHttp(event: H3Event, services: HttpRepositoryServices = defaults) {
	const body = await projectPayload(event, confirmHostKeysSchema)
	if (!body.ok) return body.response
	return runProjectRoute(event, async actor => ({ repository: await services.setup().confirmHostKeys(routeParam(event, 'slug'), body.data, actor) }))
}
