import { realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { domainToASCII } from 'node:url'

/**
 * 專案 G0 的遠端 URL（23 §2 第 1、2 點，D26、D136）：解析使用者填的遠端，決定傳輸方式，並算出「正規化後的遠端
 * URL」，用來檢查同一個 repo 沒有被兩個未刪除的專案綁定（29 §7）。
 *
 * 接受的寫法：
 * - SSH：`ssh://[user@]host[:port]/path`（`git+ssh://`、`ssh+git://` 視同），以及 scp 寫法 `[user@]host:path`；
 * - HTTPS：`https://[user@]host[:port]/path`，不能帶密碼（token 另外設定，不放進 URL）、query 或 fragment；
 * - 本機（D26）：`file:///絕對路徑`，或絕對路徑本身。只有平台設定 `SPECDESK_ALLOW_LOCAL_REMOTES=true` 時接受
 *   （23 §2〔推得：D26〕，給試用和自動化測試），而且不接受資料目錄底下的路徑（會讀到其他專案的 clone）。
 *
 * 拒絕的寫法：`http://`（token 會以明文送出；測試用 `allowInsecureHttp` 才接受）、`git://`（沒有認證、不能 push）、
 * `<transport>::<address>` 的 remote helper 寫法（例如 `ext::`，可以執行任意指令）、相對路徑，以及開頭是 `-` 的
 * URL 或主機（會被 git 或 ssh 當成選項）。拒絕本機路徑的訊息不帶路徑，也不說路徑存不存在。
 *
 * 正規化（23 §2〔推得：D136〕：寧可把不同的 repo 誤判成同一個而拒絕）：
 * - 遠端（SSH、HTTPS）：`<host>/<path>`。主機轉小寫、IDN 轉成 punycode、去掉結尾的 `.`，平台公布的替代主機對應回
 *   原本的主機（{@link HOST_ALIASES}）；路徑去掉開頭和結尾的 `/`、合併連續的 `/`、去掉一個結尾的 `.git`、
 *   percent-encoding 解碼後轉小寫。傳輸方式、使用者名稱和 port 都不算在內，所以 `git@github.com:Org/Repo.git`、
 *   `ssh://git@ssh.github.com:443/org/repo`、`https://github.com/org/repo/` 都是 `github.com/org/repo`。
 * - 本機：`file://` 加上實際路徑（解開 symlink；不存在時用絕對路徑），去掉結尾的 `/`；大小寫和 `.git` 照原樣。
 */

export type RemoteTransport = 'ssh' | 'https' | 'http' | 'file'

export type ParsedRemote = Readonly<{
	/** 去掉前後空白的輸入，也是交給 git 的 URL（已經驗證過，不含機密）。 */
	url: string
	transport: RemoteTransport
	/** 本機的 repo（D26）：不需要認證。 */
	local: boolean
	/** 連線的主機（小寫，沒有對應成替代主機）；本機時是 undefined。 */
	host?: string
	/** URL 裡寫明的 port。 */
	port?: number
	/** HTTPS 的 `<scheme>://<host>[:port]`，token 只回應給它。 */
	origin?: string
	/** URL 裡的使用者名稱（SSH 的 `git@`、HTTPS 的 `user@`）。 */
	username?: string
	/** 綁定檢查用的 key（見上面的規則）。 */
	normalized: string
}>

export type RemoteUrlErrorCode = 'remote.invalid' | 'remote.unsupported_scheme' | 'remote.insecure_http' | 'remote.credentials_in_url' | 'remote.local_not_allowed'

export class RemoteUrlError extends Error {
	readonly code: RemoteUrlErrorCode

	constructor(code: RemoteUrlErrorCode, message: string) {
		super(message)
		this.name = 'RemoteUrlError'
		this.code = code
	}
}

export type ParseRemoteOptions = Readonly<{
	/** 接受 `http://`（只給測試用的本機 HTTP 伺服器）。 */
	allowInsecureHttp?: boolean
	/** 接受本機路徑和 `file://`（`SPECDESK_ALLOW_LOCAL_REMOTES`）。 */
	allowLocal?: boolean
	/** 資料目錄（`SPECDESK_HOME`）：本機路徑不能在它底下。 */
	dataDirectory?: string
}>

/** 遠端 URL 最多幾個位元組（UTF-8）。正規化的值另外以雜湊建唯一索引，兩種資料庫都不會碰到索引的大小限制。 */
export const REMOTE_URL_MAX_BYTES = 2048

/** 平台公布的替代主機（例如企業網路擋 22 port 時改走 443，23 §7.1）對應回原本的主機。 */
export const HOST_ALIASES: Readonly<Record<string, string>> = Object.freeze({
	'ssh.github.com': 'github.com',
	'altssh.gitlab.com': 'gitlab.com',
})

const SCHEME = /^([a-z][a-z0-9+.-]*):\/\//iu
/** scp 寫法：冒號之前沒有 `/`。主機可以是 `[IPv6]`。 */
const SCP_LIKE = /^(?:([^@/:\s]+)@)?(\[[^\]/]+\]|[^@/:[\]\s]+):(.+)$/u
const HOST_NAME = /^[a-z0-9_](?:[a-z0-9._~-]*[a-z0-9_])?$/u
const USER_NAME = /^[\w.~+-]+$/u

function invalid(message: string): RemoteUrlError {
	return new RemoteUrlError('remote.invalid', message)
}

/** 主機轉成連線和比對用的寫法；不合法時丟出錯誤。 */
function normalizeHost(raw: string): string {
	if (raw.startsWith('[') && raw.endsWith(']')) {
		const inner = raw.slice(1, -1).toLowerCase()
		if (!/^[0-9a-f:.]+$/u.test(inner) || !inner.includes(':')) throw invalid(`The host ${JSON.stringify(raw)} is not an IPv6 address.`)
		return `[${inner}]`
	}
	if (raw.startsWith('-')) throw invalid('A remote host cannot start with "-".')
	const ascii = domainToASCII(raw.toLowerCase().replace(/\.$/u, ''))
	if (!ascii || !HOST_NAME.test(ascii)) throw invalid(`The host ${JSON.stringify(raw)} is not a host name.`)
	return ascii
}

const bindingHost = (host: string) => HOST_ALIASES[host] ?? host

function decodePath(raw: string): string {
	try {
		return decodeURIComponent(raw)
	}
	catch {
		throw invalid('The repository path has a malformed percent-encoding.')
	}
}

/** 遠端 repo 的路徑轉成比對用的寫法。 */
function normalizeRemotePath(raw: string): string {
	let path = decodePath(raw).replace(/\/{2,}/gu, '/').replace(/^\/+/u, '').replace(/\/+$/u, '')
	path = path.replace(/\.git$/iu, '').replace(/\/+$/u, '')
	if (path === '' || /[\0\n\r]/u.test(path)) throw invalid('The remote URL has no repository path.')
	return path.toLowerCase()
}

function realOrResolved(path: string): string {
	try { return realpathSync.native(path) }
	catch { return resolve(path) }
}

function isSameOrInside(directory: string, path: string): boolean {
	const rel = relative(directory, path)
	return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

/** 本機路徑：設定要打開，不能在資料目錄底下。拒絕的訊息不帶路徑。 */
function localRemote(url: string, path: string, options: ParseRemoteOptions): ParsedRemote {
	if (!options.allowLocal) throw new RemoteUrlError('remote.local_not_allowed', 'Local paths and file:// remotes are turned off on this platform (SPECDESK_ALLOW_LOCAL_REMOTES); use an ssh:// or https:// URL.')
	const real = realOrResolved(path)
	if (options.dataDirectory !== undefined && isSameOrInside(realOrResolved(options.dataDirectory), real))
		throw new RemoteUrlError('remote.local_not_allowed', 'A local remote cannot be inside the server\'s data directory.')
	return { url, transport: 'file', local: true, normalized: `file://${real.length > 1 ? real.replace(/\/+$/u, '') : real}` }
}

function checkUsername(raw: string | undefined): string | undefined {
	if (raw === undefined || raw === '') return undefined
	const decoded = decodePath(raw)
	if (!USER_NAME.test(decoded) || decoded.startsWith('-')) throw invalid('The user name in the remote URL is not valid.')
	return decoded
}

/** 解析 G0 填的遠端 URL；不接受的寫法丟出 {@link RemoteUrlError}（訊息不含 URL 裡可能的密碼）。 */
export function parseRemoteUrl(input: unknown, options: ParseRemoteOptions = {}): ParsedRemote {
	if (typeof input !== 'string') throw invalid('The remote URL is required.')
	const url = input.trim()
	if (url === '') throw invalid('The remote URL is required.')
	if (Buffer.byteLength(url, 'utf8') > REMOTE_URL_MAX_BYTES) throw invalid(`The remote URL is longer than ${REMOTE_URL_MAX_BYTES} bytes.`)
	if (/\s|\p{Cc}/u.test(url)) throw invalid('The remote URL cannot contain spaces or control characters.')
	if (url.startsWith('-')) throw invalid('The remote URL cannot start with "-".')

	const scheme = SCHEME.exec(url)?.[1]?.toLowerCase()
	if (scheme !== undefined) return parseSchemeUrl(url, scheme, options)
	if (url.includes('::')) throw new RemoteUrlError('remote.unsupported_scheme', 'Remote helper addresses (<transport>::<address>) are not accepted; use an ssh://, https:// or file:// URL.')
	if (isAbsolute(url)) return localRemote(url, url, options)
	const scp = SCP_LIKE.exec(url)
	if (scp) {
		const host = normalizeHost(scp[2]!)
		const username = checkUsername(scp[1])
		return { url, transport: 'ssh', local: false, host, ...(username ? { username } : {}), normalized: `${bindingHost(host)}/${normalizeRemotePath(scp[3]!)}` }
	}
	throw invalid('The remote URL must be an ssh:// or https:// URL, an scp-like address (git@host:org/repo.git), or, when the platform allows it, a local repository.')
}

function parseSchemeUrl(url: string, scheme: string, options: ParseRemoteOptions): ParsedRemote {
	if (scheme === 'git') throw new RemoteUrlError('remote.unsupported_scheme', 'git:// remotes have no authentication and cannot be pushed to; use an ssh:// or https:// URL.')
	if (scheme === 'http' && !options.allowInsecureHttp) throw new RemoteUrlError('remote.insecure_http', 'http:// would send the token in clear text; use an https:// or ssh:// URL.')
	const transport: RemoteTransport | undefined = scheme === 'ssh' || scheme === 'git+ssh' || scheme === 'ssh+git' ? 'ssh' : scheme === 'https' ? 'https' : scheme === 'http' ? 'http' : scheme === 'file' ? 'file' : undefined
	if (!transport) throw new RemoteUrlError('remote.unsupported_scheme', `${scheme}:// remotes are not supported; use an ssh:// or https:// URL.`)
	let parsed: URL
	try {
		parsed = new URL(transport === 'ssh' ? `ssh://${url.slice(url.indexOf('://') + 3)}` : url)
	}
	catch {
		throw invalid('The remote URL is not a valid URL.')
	}
	if (parsed.password !== '') throw new RemoteUrlError('remote.credentials_in_url', 'The remote URL cannot contain a password or token; set the credential separately.')
	if (parsed.search !== '' || parsed.hash !== '') throw invalid('The remote URL cannot have a query or a fragment.')
	if (transport === 'file') {
		if (parsed.host !== '' && parsed.hostname.toLowerCase() !== 'localhost') throw invalid('A file:// remote must be on this machine (file:///absolute/path).')
		const path = decodePath(parsed.pathname)
		if (!isAbsolute(path)) throw invalid('A file:// remote needs an absolute path.')
		return localRemote(url, path, options)
	}
	if (parsed.hostname === '') throw invalid('The remote URL has no host.')
	const host = normalizeHost(parsed.hostname)
	const username = checkUsername(parsed.username)
	const port = parsed.port === '' ? undefined : Number(parsed.port)
	const origin = transport === 'ssh' ? undefined : `${transport}://${host}${port === undefined ? '' : `:${port}`}`
	return {
		url,
		transport,
		local: false,
		host,
		...(port !== undefined ? { port } : {}),
		...(origin ? { origin } : {}),
		...(username ? { username } : {}),
		normalized: `${bindingHost(host)}/${normalizeRemotePath(parsed.pathname)}`,
	}
}
