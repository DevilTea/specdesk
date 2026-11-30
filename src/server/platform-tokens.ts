import { isHumanOnlyKey } from '../application/access/keys'
import { memberLabel, type LabelPreset } from '../application/access/labels'
import type { MemberPrincipal } from '../application/access/principal'
import { transitionalKeysOf } from '../application/access/transitional-keys'
import { FailureRateLimiter, rateLimitAddressKey } from '../platform/accounts/rate-limit'
import { getPlatformConfig } from '../platform/config'
import type { PlatformDatabase } from '../platform/database/connection'
import { getPlatformDatabase } from '../platform/database/runtime'
import { isTokenGuess, TokenService, type TokenAuthResult, type TokenFailureReason, type TokenIdentity, type WorkspacePersonalTokenPolicy } from '../platform/projects/tokens'
import { getProjectService } from './platform-projects'

/**
 * 伺服器程序共用的 token 服務（P0-07）：用平台資料庫、專案服務和平台設定的政策建立。政策每次讀平台設定的當下值
 * （`getPlatformConfig()`）。
 *
 * Workspace 設定的個人 token 政策（D85、D166）由 P0-15 用 {@link setWorkspacePersonalTokenPolicy} 接上；在那之前
 * 只看平台設定。
 */
let cached: Readonly<{ database: PlatformDatabase; service: TokenService }> | undefined
let workspacePolicy: WorkspacePersonalTokenPolicy | undefined

export async function getTokenService(): Promise<TokenService> {
	const database = await getPlatformDatabase()
	if (cached?.database !== database) {
		cached = {
			database,
			service: new TokenService({
				db: database.db,
				projects: await getProjectService(),
				policy: () => getPlatformConfig().policy,
				workspacePersonalTokenPolicy: (projectId, options) => workspacePolicy ? workspacePolicy(projectId, options) : Promise.resolve('allow'),
			}),
		}
	}
	return cached.service
}

/**
 * P0-15 的接點：Workspace 設定的個人 token 政策，讀專案預設分支上的版本（D166）。回傳 `deny` 時，所有個人 token 上
 * 不能授予 Agent token 的權限在下一個請求就失效（22 §1.2「關掉之後，既有 token 上的這些權限立即失效」）。
 */
export function setWorkspacePersonalTokenPolicy(policy: WorkspacePersonalTokenPolicy | undefined): void {
	workspacePolicy = policy
}

/** 測試用：丟掉共用的實例。 */
export function resetTokenService(): void {
	cached = undefined
}

/**
 * token 驗證失敗的頻率限制（29 §3 的登入頻率限制，D192：預設每 60 秒 10 次），依連線來源（IPv6 以 /64 為單位）。
 *
 * - **先驗證再計數**（{@link verifyProjectToken}）：驗證只是一次 SHA-256 和一次查詢，所以每個請求都先驗證；有效的 token
 *   永遠不會被擋，同一個來源（例如共用一個 reverse proxy 的人）裡有人一直重試錯的 token，也擋不到別人的有效 token。
 * - 只有猜測（形狀不對、查不到、秘密不符）算一次失敗；拿著真的但已經過期、撤銷的 token 不算。
 * - 到上限之後，同一個來源的猜測回 `429 auth.rate_limited`，直到最早那次失敗離開視窗。token 的秘密有 256 bit，限制的
 *   用意是擋住大量的猜測請求，不是保護秘密本身。
 */
let limiter: FailureRateLimiter | undefined

export function tokenFailureLimiter(): FailureRateLimiter {
	limiter ??= new FailureRateLimiter(() => getPlatformConfig().policy.signInRateLimit)
	return limiter
}

export function tokenRateLimitKey(clientAddress: string): string {
	return `token:${rateLimitAddressKey(clientAddress)}`
}

/** 測試用：清掉頻率限制的狀態。 */
export function resetTokenFailureLimiter(): void {
	limiter = undefined
}

/**
 * token 在過渡期路由上的 principal（P0-07）。歸屬照 22 §1.2：Agent token 是「某人的 Agent（token 名稱）」，個人 token
 * 是「某人本人，透過 token 名稱」。名冊 key 從 token 這次請求有效的權限推出來（`transitional-keys.ts`）。
 */
export function tokenPrincipal(identity: TokenIdentity, presets: readonly LabelPreset[]): MemberPrincipal {
	const kind = identity.type === 'agent' ? 'agent' : 'human'
	// humanOnly 的過渡期 key 只在 cookie session 生效（`policy.ts` 的 `effectiveKeys`），這裡也不放進 token 的 key。
	const keys = transitionalKeysOf(identity.permissions).filter(key => !isHumanOnlyKey(key))
	return {
		type: 'member',
		memberId: tokenMemberId(identity.tokenId),
		nickname: identity.type === 'agent' ? `${identity.account.displayName}'s Agent (${identity.name})` : `${identity.account.displayName} via ${identity.name}`,
		kind,
		keys,
		label: memberLabel({ kind, keys }, presets),
		credential: 'token',
		credentialId: identity.tokenId,
		project: { id: identity.projectId, roleIds: identity.memberRoleIds, permissions: identity.permissions },
		token: { id: identity.tokenId, type: identity.type, accountId: identity.account.id, roleIds: identity.roleIds },
	}
}

/** token principal 的 `memberId`（編輯租約的持有者）：不會和名冊成員或 `account:` 撞在一起。 */
export function tokenMemberId(tokenId: string): string {
	return `token:${tokenId}`
}

/** {@link verifyProjectToken} 的結果：成功、驗證失敗的原因，或這個來源的猜測太多（`rate_limited`）。 */
export type TokenVerification
	= | Readonly<{ ok: true; identity: TokenIdentity }>
		| Readonly<{ ok: false; reason: TokenFailureReason; tokenId?: string }>
		| Readonly<{ ok: false; reason: 'rate_limited'; retryAfterSeconds: number }>

/**
 * 驗證 `presented` 能不能用在 `projectId`（空字串是形狀不對的 Authorization）。先驗證：有效的 token 一律通過；猜測才看
 * 這個來源是不是已經到上限，沒到的話記一次失敗。
 */
export async function verifyProjectToken(presented: string, projectId: string | undefined, clientAddress: string, services: Readonly<{ tokens?: () => Promise<TokenService>; limiter?: () => FailureRateLimiter }> = {}): Promise<TokenVerification> {
	const result: TokenAuthResult = presented === '' ? { ok: false, reason: 'malformed' } : await (await (services.tokens ?? getTokenService)()).authenticate(presented, projectId)
	if (result.ok || !isTokenGuess(result.reason)) return result
	const limit = (services.limiter ?? tokenFailureLimiter)()
	const key = tokenRateLimitKey(clientAddress)
	const wait = limit.blocked([key])
	if (wait !== undefined) return { ok: false, reason: 'rate_limited', retryAfterSeconds: wait }
	limit.fail([key])
	return result
}
