import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { domainToASCII } from 'node:url'

/**
 * 專案 G0 的遠端 URL（23 §2 第 1、2 點，D26、D136）：解析使用者填的遠端，決定傳輸方式，並算出「正規化後的遠端
 * URL」，用來檢查同一個 repo 沒有被兩個未刪除的專案綁定（29 §7）。
 *
 * 接受的寫法：
 * - SSH：`ssh://[user@]host[:port]/path`（`git+ssh://`、`ssh+git://` 視同），以及 scp 寫法 `[user@]host:path`
 *   （主機可以是 `[IPv6]`，例如 `git@[::1]:org/repo`）；
 * - HTTPS：`https://host[:port]/path`，不能帶使用者名稱或密碼（token 和它的使用者名稱在認證另外設定，所以 token
 *   不會出現在存下來的遠端 URL、回應、audit log 或 clone 的 `.git/config`）、query 或 fragment；
 * - 本機（D26）：`file:///絕對路徑`，或絕對路徑本身。只有平台設定 `SPECDESK_ALLOW_LOCAL_REMOTES=true` 時接受
 *   （23 §2〔推得：D26〕，給試用和自動化測試），而且不接受資料目錄底下的路徑（會讀到其他專案的 clone）：
 *   - `file://` 的路徑照 git 的讀法，取 URL 裡的原始路徑、解開 percent-encoding；不用 WHATWG 的正規化，它會在
 *     解開符號連結之前先消掉 `..`，和 git 實際打開的路徑不同；
 *   - 照 git 找 repo 的方式解析出實際的 Git 目錄（{@link resolveLocalGitDir}：`<p>/.git`、`<p>`、`<p>.git/.git`、
 *     `<p>.git` 四種寫法，加上 `gitdir:` 檔案），解開符號連結之後再檢查；交給 git 的是解析出來的目錄
 *     （{@link ParsedRemote.gitUrl}），git 這邊再用 `git-upload-pack --strict`，不會自己再找一次。路徑還不存在時，
 *     解開存在的那一段上層的符號連結再接上其餘的部分。
 *   - 在不在資料目錄底下，除了比對實際路徑，也用 (dev, inode) 比對每一層上層，所以 macOS 的 firmlink
 *     （`/System/Volumes/Data/...`）和 bind mount 都算在裡面。
 *   - 每次使用（驗證、clone、fetch）都重新解析，縮短檢查和使用之間的空檔。這道檢查只防誤用：本機遠端假設主機的
 *     檔案系統可信任，外部 repo 用 alternates 或符號連結的 ref 指進資料目錄這類情況擋不住，團隊伺服器不要打開
 *     這個設定（23 §2〔推得：D26〕）。
 *
 * 任何寫法的路徑都不能有 `.` 或 `..` 這一層：git、ssh 和平台對它們的解讀不一定和這裡相同，同一個 repo 的不同寫法
 * 也就不一定正規化成同一個值，乾脆拒絕。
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
	/** 去掉前後空白的輸入（已經驗證過，不含機密），存進資料庫、顯示給人看。 */
	url: string
	/** 交給 git 的位址：遠端就是 {@link url}；本機 repo 是解析出來的實際 Git 目錄（還不是 repo 時是原本的路徑）。 */
	gitUrl: string
	transport: RemoteTransport
	/** 本機的 repo（D26）：不需要認證。 */
	local: boolean
	/** 連線的主機（小寫，沒有對應成替代主機）；本機時是 undefined。 */
	host?: string
	/** URL 裡寫明的 port。 */
	port?: number
	/** HTTPS 的 `<scheme>://<host>[:port]`，token 只回應給它。 */
	origin?: string
	/** SSH URL 裡的使用者名稱（`git@`）。HTTPS 不接受使用者名稱。 */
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

/** 路徑（解開 percent-encoding 之後）有 `.` 或 `..` 這一層時丟出錯誤。 */
function rejectDotSegments(rawPath: string): void {
	if (decodePath(rawPath).split(/[/\\]/u).some(segment => segment === '.' || segment === '..'))
		throw invalid('The repository path cannot contain "." or ".." segments.')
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

/**
 * `path` 本身或它的某一層上層是不是 `directory`：比對 (dev, inode)，不比字串，所以 firmlink、bind mount 和符號連結
 * 指過去的路徑都算。不存在的層跳過，從存在的上層繼續比。
 */
function isSameOrInsideByIdentity(directory: string, path: string): boolean {
	let target: ReturnType<typeof statSync>
	try { target = statSync(directory) }
	catch { return false }
	let current = path
	for (;;) {
		try {
			const stats = statSync(current)
			if (stats.dev === target.dev && stats.ino === target.ino) return true
		}
		catch { /* 不存在：往上一層 */ }
		const parent = dirname(current)
		if (parent === current) return false
		current = parent
	}
}

/**
 * 還不存在的路徑：解開存在的那一段上層的符號連結，再接上其餘的部分（`/outside/link/new.git`，`link` 指進資料目錄
 * 時，結果在資料目錄裡）。
 */
function realFuturePath(path: string): string {
	let current = resolve(path)
	const rest: string[] = []
	for (;;) {
		try { return join(realpathSync.native(current), ...rest) }
		catch {
			const parent = dirname(current)
			if (parent === current) return resolve(path)
			rest.unshift(basename(current))
			current = parent
		}
	}
}

/** git 的 `is_git_directory`：有 `HEAD`、`objects/` 和 `refs/`。 */
function isGitDirectory(directory: string): boolean {
	try {
		return statSync(join(directory, 'HEAD')).isFile() && statSync(join(directory, 'objects')).isDirectory() && statSync(join(directory, 'refs')).isDirectory()
	}
	catch {
		return false
	}
}

/** `gitdir: <路徑>` 檔案指向的目錄（相對路徑以檔案所在的目錄為準）；不是這種檔案時是 undefined。 */
function gitfileTarget(file: string): string | undefined {
	let text: string
	try { text = readFileSync(file, 'utf8').slice(0, 4096) }
	catch { return undefined }
	const match = /^gitdir: (.+?)\r?\n?$/u.exec(text.split('\n')[0] ?? '')
	return match ? resolve(dirname(file), match[1]!) : undefined
}

/** git 找 repo 時依序試的寫法（`enter_repo`）。 */
const GIT_DIR_SUFFIXES = ['/.git', '', '.git/.git', '.git'] as const

/** 一步：照 git 的順序找 `path` 對應的 Git 目錄，回傳實際路徑；找不到時是 undefined。 */
function gitDirStep(path: string): string | undefined {
	for (const suffix of GIT_DIR_SUFFIXES) {
		const candidate = `${path}${suffix}`
		let stats
		try { stats = statSync(candidate) }
		catch { continue }
		if (stats.isFile()) {
			// git 讀到一般檔案就當成 gitdir 檔案，不再試下一種寫法。
			const target = gitfileTarget(candidate)
			return target !== undefined && isGitDirectory(target) ? realpathSync.native(target) : undefined
		}
		if (stats.isDirectory() && isGitDirectory(candidate)) return realpathSync.native(candidate)
	}
	return undefined
}

/**
 * 本機路徑實際的 Git 目錄（解開符號連結和 `gitdir:` 檔案），照 git 找 repo 的方式（23 §2〔推得：D26〕）。重複解析到
 * 結果不再改變為止，所以把結果交給 git，git 不論用哪一種寫法去找，找到的都是同一個目錄。還不是 repo 時是 undefined。
 */
export function resolveLocalGitDir(path: string): string | undefined {
	let current = gitDirStep(path)
	for (let round = 0; current !== undefined && round < 8; round++) {
		const next = gitDirStep(current)
		if (next === undefined || next === current) return current
		current = next
	}
	return undefined
}

/** 本機路徑：設定要打開，不能在資料目錄底下。拒絕的訊息不帶路徑。 */
function localRemote(url: string, path: string, options: ParseRemoteOptions): ParsedRemote {
	if (!options.allowLocal) throw new RemoteUrlError('remote.local_not_allowed', 'Local paths and file:// remotes are turned off on this platform (SPECDESK_ALLOW_LOCAL_REMOTES); use an ssh:// or https:// URL.')
	rejectDotSegments(path)
	const gitDir = resolveLocalGitDir(path)
	const target = gitDir ?? realFuturePath(path)
	const data = options.dataDirectory
	if (data !== undefined) {
		const realData = realOrResolved(data)
		const candidates = [target, realFuturePath(path), resolve(path)]
		if (candidates.some(candidate => isSameOrInside(realData, candidate) || isSameOrInsideByIdentity(data, candidate)))
			throw new RemoteUrlError('remote.local_not_allowed', 'A local remote cannot be inside the server\'s data directory.')
	}
	// 綁定用解析出來的 Git 目錄：`/srv/repo` 和 `/srv/repo.git` 指到同一個 repo 時是同一個值。
	return { url, gitUrl: gitDir ?? path, transport: 'file', local: true, normalized: `file://${target.length > 1 ? target.replace(/\/+$/u, '') : target}` }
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
	// `\` 只在本機路徑接受：git 把 `https://github.com\@evil.example/` 的主機讀成 evil.example。
	if (url.includes('\\') && !/^file:\/\//iu.test(url) && !isAbsolute(url)) throw invalid('The remote URL cannot contain a backslash.')

	const scheme = SCHEME.exec(url)?.[1]?.toLowerCase()
	if (scheme !== undefined) return parseSchemeUrl(url, scheme, options)
	// git 的判斷：開頭是英數字和 `+.-` 接著 `::` 才是 remote helper（`git@[::1]:repo` 不是）。
	if (/^[A-Za-z0-9+.-]*::/u.test(url)) throw new RemoteUrlError('remote.unsupported_scheme', 'Remote helper addresses (<transport>::<address>) are not accepted; use an ssh://, https:// or file:// URL.')
	// 絕對路徑本身：git 照字面讀，不解 percent-encoding。
	if (isAbsolute(url)) return localRemote(url, url, options)
	const scp = SCP_LIKE.exec(url)
	if (scp) {
		rejectDotSegments(scp[3]!)
		const host = normalizeHost(scp[2]!)
		const username = checkUsername(scp[1])
		return { url, gitUrl: url, transport: 'ssh', local: false, host, ...(username ? { username } : {}), normalized: `${bindingHost(host)}/${normalizeRemotePath(scp[3]!)}` }
	}
	throw invalid('The remote URL must be an ssh:// or https:// URL, an scp-like address (git@host:org/repo.git), or, when the platform allows it, a local repository.')
}

function parseSchemeUrl(url: string, scheme: string, options: ParseRemoteOptions): ParsedRemote {
	if (scheme === 'git') throw new RemoteUrlError('remote.unsupported_scheme', 'git:// remotes have no authentication and cannot be pushed to; use an ssh:// or https:// URL.')
	if (scheme === 'http' && !options.allowInsecureHttp) throw new RemoteUrlError('remote.insecure_http', 'http:// would send the token in clear text; use an https:// or ssh:// URL.')
	const transport: RemoteTransport | undefined = scheme === 'ssh' || scheme === 'git+ssh' || scheme === 'ssh+git' ? 'ssh' : scheme === 'https' ? 'https' : scheme === 'http' ? 'http' : scheme === 'file' ? 'file' : undefined
	if (!transport) throw new RemoteUrlError('remote.unsupported_scheme', `${scheme}:// remotes are not supported; use an ssh:// or https:// URL.`)
	const rest = url.slice(url.indexOf('://') + 3)
	if (transport === 'file') return parseFileUrl(rest, url, options)
	// WHATWG 的解析會消掉 `.`、`..`：先檢查原始的路徑。
	const slash = rest.indexOf('/')
	if (slash >= 0) rejectDotSegments(rest.slice(slash).replace(/[?#].*$/u, ''))
	let parsed: URL
	try {
		parsed = new URL(transport === 'ssh' ? `ssh://${rest}` : url)
	}
	catch {
		throw invalid('The remote URL is not a valid URL.')
	}
	if (parsed.password !== '') throw new RemoteUrlError('remote.credentials_in_url', 'The remote URL cannot contain a password or token; set the credential separately.')
	// HTTPS 的使用者名稱也不行：token 常被貼在這個位置，而遠端 URL 會被存下來、顯示出來、寫進 clone 的 .git/config。
	if (transport !== 'ssh' && parsed.username !== '') throw new RemoteUrlError('remote.credentials_in_url', 'An https:// remote URL cannot contain a user name, password or token; set the token and its user name with the credential.')
	if (parsed.search !== '' || parsed.hash !== '') throw invalid('The remote URL cannot have a query or a fragment.')
	if (parsed.hostname === '') throw invalid('The remote URL has no host.')
	const host = normalizeHost(parsed.hostname)
	const username = transport === 'ssh' ? checkUsername(parsed.username) : undefined
	const port = parsed.port === '' ? undefined : Number(parsed.port)
	const origin = transport === 'ssh' ? undefined : `${transport}://${host}${port === undefined ? '' : `:${port}`}`
	return {
		url,
		gitUrl: url,
		transport,
		local: false,
		host,
		...(port !== undefined ? { port } : {}),
		...(origin ? { origin } : {}),
		...(username ? { username } : {}),
		normalized: `${bindingHost(host)}/${normalizeRemotePath(parsed.pathname)}`,
	}
}

/**
 * `file://` URL：照 git 的讀法，取 `file://`（可以接 `localhost`）之後的原始路徑、解開 percent-encoding。不接受
 * query 和 fragment 的字元（git 會把它們當成路徑的一部分，容易誤會）。
 */
function parseFileUrl(rest: string, url: string, options: ParseRemoteOptions): ParsedRemote {
	const slash = rest.indexOf('/')
	const host = slash < 0 ? rest : rest.slice(0, slash)
	if (host !== '' && host.toLowerCase() !== 'localhost') throw invalid('A file:// remote must be on this machine (file:///absolute/path).')
	if (slash < 0) throw invalid('A file:// remote needs an absolute path.')
	const raw = rest.slice(slash)
	if (/[?#]/u.test(raw)) throw invalid('The remote URL cannot have a query or a fragment.')
	const path = decodePath(raw)
	if (!isAbsolute(path) || path.includes('\0')) throw invalid('A file:// remote needs an absolute path.')
	return localRemote(url, path, options)
}
