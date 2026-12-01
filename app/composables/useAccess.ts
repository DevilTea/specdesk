import { computed, readonly, shallowRef } from 'vue'

/**
 * 這個 Workbench session 登入的平台帳號（`GET /api/session`，P0-05）。帳號在各專案的職責和權限由
 * `GET /api/projects/:slug` 回傳，不在這裡。伺服器才是權威：Workbench 只依這些資料隱藏或停用介面，每個請求伺服器都會
 * 重新檢查。
 */
export type SessionAccount = Readonly<{ id: string; username: string; displayName: string; admin: boolean }>

export type AccessSession = Readonly<{
	account: SessionAccount
	credential: 'session'
	/** 平台設定允許這個帳號建立專案（29 §2、D192）；建立時伺服器照樣重新檢查。 */
	capabilities: Readonly<{ createProjects: boolean }>
}>

const session = shallowRef<AccessSession>()
const loaded = shallowRef(false)
let loading: Promise<AccessSession | undefined> | undefined

/**
 * A per-browser marker that this browser held a Workbench session. It is not a credential and
 * grants nothing: it only spares the sign-in page a session probe that can only answer 401, which
 * the browser would log as a failed resource load. Cookie-only clients still probe from the route
 * middleware, so a session established elsewhere is found there.
 */
const SESSION_HINT_KEY = 'specdesk.workbench.signedIn'

function writeSessionHint(present: boolean): void {
	try {
		if (present) globalThis.localStorage?.setItem(SESSION_HINT_KEY, '1')
		else globalThis.localStorage?.removeItem(SESSION_HINT_KEY)
	}
	catch { /* storage unavailable: the sign-in page simply probes */ }
}

/** True unless this browser is known to have no session (storage unavailable counts as unknown). */
export function mayHaveSession(): boolean {
	try { return globalThis.localStorage?.getItem(SESSION_HINT_KEY) === '1' }
	catch { return true }
}

function statusOf(cause: unknown): number | undefined {
	const record = cause as { status?: number; statusCode?: number } | undefined
	return record?.status ?? record?.statusCode
}

async function loadSession(force = false): Promise<AccessSession | undefined> {
	if (loaded.value && !force) return session.value
	loading ??= $fetch<AccessSession>('/api/session', { cache: 'no-store' })
		.then((value) => {
			session.value = value
			writeSessionHint(true)
			return value
		})
		.catch((cause: unknown) => {
			// The expected signed-out answer, not a failure.
			if (statusOf(cause) === 401 || statusOf(cause) === 403) {
				session.value = undefined
				writeSessionHint(false)
				return undefined
			}
			throw cause
		})
		.finally(() => {
			loaded.value = true
			loading = undefined
		})
	return loading
}

/** The server answered 401 mid-session: forget the account without asking the server again. */
function expire(): void {
	session.value = undefined
	loaded.value = true
	writeSessionHint(false)
}

/**
 * Re-reads the session, so a change made elsewhere (an administrator flag, the project creation policy) applies to what
 * the Workbench offers: when the server refuses a request (`plugins/access.client.ts`).
 */
async function reloadSession(): Promise<AccessSession | undefined> {
	if (!loaded.value || !session.value) return session.value
	return loadSession(true).catch(() => session.value)
}

export function useAccess() {
	const account = computed(() => session.value?.account)
	const isAdmin = computed(() => session.value?.account.admin === true)

	/**
	 * 登出：伺服器作廢 session、清掉 HttpOnly 的 cookie 之後，才忘掉這裡的帳號。請求失敗時（例如連不到伺服器）session 和
	 * cookie 都還有效，所以丟出錯誤、什麼都不忘，讓畫面照實說沒有登出。伺服器回 401 代表 session 本來就已經結束，算登出了。
	 */
	async function signOut(): Promise<void> {
		try {
			await $fetch('/api/session', { method: 'DELETE' })
		}
		catch (cause) {
			if (statusOf(cause) !== 401) throw cause
		}
		expire()
	}

	return {
		session: readonly(session),
		loaded: readonly(loaded),
		account,
		isAdmin,
		load: loadSession,
		reload: reloadSession,
		expire,
		signOut,
	}
}
