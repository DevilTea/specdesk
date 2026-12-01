/**
 * Network access (Feature 01a12500-a0a0-74c0-b83b-3dbb628689e4): the bind address, the origins an
 * operator configures, and the startup output that names them. Shared by `specdesk dev` (bundled on
 * demand, see `bin/specdesk.mjs`), the Nitro plugin and the request gate, so the CLI refuses exactly
 * what the server would refuse.
 *
 * - Clause 01a12500-a26d-744c-a5ef-4e05fea5c060: `--host` takes a loopback or a wildcard address.
 * - Clause 01a12500-a436-7368-8347-809e0176cfcc: the origin format and the ambiguous sets refused
 *   at startup.
 * - Rule 01a12500-a9c5-74e6-868a-2a6f4a5f3315: a wildcard bind needs at least one origin.
 */

/** Host names (as they appear in a `Host` header) that address this machine's loopback interface. */
export const LOOPBACK_HOSTNAMES: readonly string[] = Object.freeze(['127.0.0.1', 'localhost', '[::1]'])

/** Bind addresses `--host` accepts, normalized for `listen()` (`[::1]` becomes `::1`). */
const LOOPBACK_BIND_HOSTS: ReadonlyMap<string, string> = new Map([
	['127.0.0.1', '127.0.0.1'],
	['localhost', 'localhost'],
	['::1', '::1'],
	['[::1]', '::1'],
])
const WILDCARD_BIND_HOSTS: ReadonlyMap<string, string> = new Map([
	['0.0.0.0', '0.0.0.0'],
	['::', '::'],
])

export const DEFAULT_LOOPBACK_BIND_HOST = '127.0.0.1'

/**
 * Internal `specdesk dev` → server handoff. It is not configuration: a packaged server started
 * without it (run directly) binds and accepts loopback only and serves no configured origin
 * (Rule 01a11485-ee85-7844-b82f-fd6a7cebb763), whatever `HOST` or `NITRO_HOST` say.
 */
export const DEV_HANDOFF_VARIABLE = 'SPECDESK_INTERNAL_DEV_NETWORK'

/** One configured origin, as `--origin` gave it and normalized. */
export type ConfiguredOrigin = Readonly<{
	/** The serialized origin, as a browser sends it in `Origin` (`https://specdesk.corp.example`). */
	origin: string
	scheme: 'http' | 'https'
	/** The host as it appears in a `Host` header: lowercase, IPv6 literals bracketed. */
	hostname: string
	port: number
	/** The port is the scheme's default (80 or 443), so a port-less `Host` can match it. */
	defaultPort: boolean
	/** The host is one of {@link LOOPBACK_HOSTNAMES}. */
	loopback: boolean
}>

export type NetworkConfig = Readonly<{
	/** The address handed to `listen()`. */
	bindHost: string
	wildcard: boolean
	origins: readonly ConfiguredOrigin[]
}>

export const LOOPBACK_ONLY_NETWORK: NetworkConfig = Object.freeze({ bindHost: DEFAULT_LOOPBACK_BIND_HOST, wildcard: false, origins: Object.freeze([]) })

export type Resolution<T> = Readonly<{ ok: true; value: T }> | Readonly<{ ok: false; message: string }>

/**
 * 錯誤訊息裡怎麼稱呼設定的來源：`specdesk dev` 的旗標（預設），或平台設定的環境變數
 * （`src/platform/config.ts` 的 `SPECDESK_LISTEN_HOST`、`SPECDESK_PUBLIC_URL`、`SPECDESK_ALLOWED_ORIGINS`）。
 */
export type NetworkSettingLabels = Readonly<{ host: string; origin: string }>

export const CLI_NETWORK_LABELS: NetworkSettingLabels = Object.freeze({ host: '--host', origin: '--origin' })

const ACCEPTED_HOSTS = '127.0.0.1, ::1, [::1], localhost, 0.0.0.0 or ::'

/** Resolves a `--host` value: a loopback address or a wildcard address, nothing else. */
export function parseBindHost(raw: string, labels: NetworkSettingLabels = CLI_NETWORK_LABELS): Resolution<Readonly<{ host: string; wildcard: boolean }>> {
	const key = raw.trim().toLowerCase()
	const loopback = LOOPBACK_BIND_HOSTS.get(key)
	if (loopback) return { ok: true, value: { host: loopback, wildcard: false } }
	const wildcard = WILDCARD_BIND_HOSTS.get(key)
	if (wildcard) return { ok: true, value: { host: wildcard, wildcard: true } }
	return { ok: false, message: `${labels.host} ${JSON.stringify(raw)} is not accepted. Use a loopback address or a wildcard address (${ACCEPTED_HOSTS}); restrict who can reach the server with ${labels.origin} and the host firewall.` }
}

/** Whether `host` (a `Host`-header host, lowercase) is a loopback host name. */
export function isLoopbackHostname(host: string): boolean {
	return LOOPBACK_HOSTNAMES.includes(host)
}

const ORIGIN_SHAPE = /^(https?):\/\/([^/?#\s]+)\/?$/iu

/** Parses one `--origin` value (Clause 01a12500-a436-7368-8347-809e0176cfcc). */
export function parseConfiguredOrigin(raw: string, labels: NetworkSettingLabels = CLI_NETWORK_LABELS): Resolution<ConfiguredOrigin> {
	const refuse = (detail: string): Resolution<ConfiguredOrigin> => ({
		ok: false,
		message: `${labels.origin} ${JSON.stringify(raw)} is not an origin: ${detail} Use http:// or https:// followed by a host and an optional :<port>, such as https://specdesk.corp.example or http://10.0.0.5:3000.`,
	})
	const shape = ORIGIN_SHAPE.exec(raw.trim())
	if (!shape) return refuse('it must have no path, query or fragment.')
	if (shape[2]!.includes('@')) return refuse('it must have no user information.')
	let url: URL
	try { url = new URL(raw.trim()) }
	catch { return refuse('the host or port is invalid.') }
	if (url.username || url.password) return refuse('it must have no user information.')
	if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return refuse('it must have no path, query or fragment.')
	if (!url.hostname) return refuse('the host is missing.')
	const scheme = url.protocol === 'https:' ? 'https' : 'http'
	const defaultPortNumber = scheme === 'https' ? 443 : 80
	const port = url.port === '' ? defaultPortNumber : Number(url.port)
	if (!Number.isInteger(port) || port < 1 || port > 65535) return refuse('the port must be from 1 to 65535.')
	const hostname = url.hostname.toLowerCase()
	return {
		ok: true,
		value: Object.freeze({
			origin: url.origin,
			scheme,
			hostname,
			port,
			defaultPort: port === defaultPortNumber,
			loopback: isLoopbackHostname(hostname),
		}),
	}
}

/**
 * Validates a complete bind and origin set against the bound port. Refuses a wildcard bind
 * without an origin, and every ambiguous origin set (owner ruling 1 of Discussion #174).
 */
export function resolveNetworkConfig(input: Readonly<{ host?: string; origins: readonly string[]; port: number; labels?: NetworkSettingLabels }>): Resolution<NetworkConfig> {
	const labels = input.labels ?? CLI_NETWORK_LABELS
	let bindHost = DEFAULT_LOOPBACK_BIND_HOST
	let wildcard = false
	if (input.host !== undefined) {
		const bind = parseBindHost(input.host, labels)
		if (!bind.ok) return bind
		bindHost = bind.value.host
		wildcard = bind.value.wildcard
	}
	const origins: ConfiguredOrigin[] = []
	for (const raw of input.origins) {
		const parsed = parseConfiguredOrigin(raw, labels)
		if (!parsed.ok) return parsed
		const origin = parsed.value
		const sameHostAndPort = origins.find(other => other.hostname === origin.hostname && other.port === origin.port)
		if (sameHostAndPort)
			return { ok: false, message: `${labels.origin} ${origin.origin} and ${sameHostAndPort.origin} share the host and port ${origin.hostname}:${origin.port}; a request's Host could not tell them apart.` }
		const sameHostDefault = origin.defaultPort && origins.find(other => other.hostname === origin.hostname && other.defaultPort)
		if (sameHostDefault)
			return { ok: false, message: `${labels.origin} ${origin.origin} and ${sameHostDefault.origin} are on the same host and both use their scheme's default port; browsers send the same Host ${origin.hostname} for both.` }
		if (origin.loopback && origin.port === input.port)
			return { ok: false, message: `${labels.origin} ${origin.origin} is the loopback address ${origin.hostname}:${origin.port} that the server already serves; list only origins that reach it another way.` }
		origins.push(origin)
	}
	if (wildcard && origins.length === 0)
		return { ok: false, message: `${labels.host} ${bindHost} listens on every network interface, so it needs at least one ${labels.origin} naming how people reach the server (such as ${labels.origin === CLI_NETWORK_LABELS.origin ? '--origin ' : ''}http://10.0.0.5:${input.port}).` }
	return { ok: true, value: Object.freeze({ bindHost, wildcard, origins: Object.freeze(origins) }) }
}

/**
 * 網路設定實際的來源（P0-03），給唯讀設定頁顯示：平台設定的環境變數、`specdesk dev` 的旗標、
 * 相容用的 loopback `HOST`/`NITRO_HOST`、Unix domain socket，或預設值。
 */
export type NetworkSettingSource = 'environment' | 'command-line' | 'HOST' | 'NITRO_HOST' | 'NITRO_UNIX_SOCKET' | 'default'

export type NetworkProvenance = Readonly<{ host: NetworkSettingSource; origins: NetworkSettingSource }>

/** 平台設定裡的網路變數（`SPECDESK_LISTEN_HOST`、`SPECDESK_PUBLIC_URL`、`SPECDESK_ALLOWED_ORIGINS`）。 */
export type PlatformNetworkSettings = Readonly<{ listenHost: string | undefined; origins: readonly string[] }>

/**
 * `specdesk dev` 交給伺服器的 handoff：只帶命令列上給的值（和相容用的 loopback `HOST`），
 * `null` 表示沒有給，伺服器改用平台設定。
 */
export type DevHandoff = Readonly<{ host: string | null; hostSource: 'command-line' | 'HOST' | 'NITRO_HOST'; origins: readonly string[] | null }>

/** The handoff value `specdesk dev` passes to the server it spawns. */
export function encodeDevHandoff(input: Readonly<{ host?: string; hostSource?: DevHandoff['hostSource']; origins: readonly string[] | null }>): string {
	return JSON.stringify({ host: input.host ?? null, hostSource: input.hostSource ?? 'command-line', origins: input.origins })
}

/** 解析 handoff 的格式，不驗證內容。 */
export function parseDevHandoff(raw: string): Resolution<DevHandoff> {
	let value: unknown
	try { value = JSON.parse(raw) }
	catch { return { ok: false, message: `${DEV_HANDOFF_VARIABLE} is not valid JSON.` } }
	const record = value as { host?: unknown; hostSource?: unknown; origins?: unknown } | null
	if (typeof record !== 'object' || record === null || (record.host !== null && typeof record.host !== 'string')
		|| (record.origins !== null && (!Array.isArray(record.origins) || !record.origins.every(item => typeof item === 'string')))
		|| !['command-line', 'HOST', 'NITRO_HOST', undefined].includes(record.hostSource as string | undefined))
		return { ok: false, message: `${DEV_HANDOFF_VARIABLE} is malformed.` }
	return { ok: true, value: { host: record.host as string | null, hostSource: (record.hostSource as DevHandoff['hostSource'] | undefined) ?? 'command-line', origins: record.origins as string[] | null } }
}

/**
 * handoff 和平台設定合起來的網路設定和來源：命令列給的值優先，沒有給的部分用平台設定。
 */
export function resolveDevHandoff(handoff: DevHandoff, port: number, platform?: PlatformNetworkSettings): Resolution<Readonly<{ network: NetworkConfig; provenance: NetworkProvenance }>> {
	const host = handoff.host ?? platform?.listenHost
	const origins = handoff.origins ?? platform?.origins ?? []
	const resolved = resolveNetworkConfig({ ...(host === undefined ? {} : { host }), origins, port })
	if (!resolved.ok) return resolved
	const hostSource: NetworkSettingSource = handoff.host !== null ? handoff.hostSource : platform?.listenHost !== undefined ? 'environment' : 'default'
	const originsSource: NetworkSettingSource = handoff.origins !== null ? 'command-line' : (platform?.origins.length ?? 0) > 0 ? 'environment' : 'default'
	return { ok: true, value: { network: resolved.value, provenance: { host: hostSource, origins: originsSource } } }
}

/** Reads the handoff back (the server validates it again, against its own port). */
export function decodeDevHandoff(raw: string, port: number, platform?: PlatformNetworkSettings): Resolution<NetworkConfig> {
	const parsed = parseDevHandoff(raw)
	if (!parsed.ok) return parsed
	const resolved = resolveDevHandoff(parsed.value, port, platform)
	return resolved.ok ? { ok: true, value: resolved.value.network } : resolved
}

/** The port Nitro's node-server entry binds: `NITRO_PORT || PORT`, default 3000. */
export function resolveListenPort(env: Readonly<Record<string, string | undefined>>): number {
	const raw = env.NITRO_PORT || env.PORT
	const port = raw === undefined ? Number.NaN : Number(raw)
	return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 3000
}

/** An `http` configured origin that is not a loopback origin crosses the network in clear text. */
export function isPlaintextNetworkOrigin(origin: ConfiguredOrigin): boolean {
	return origin.scheme === 'http' && !origin.loopback
}

/**
 * Startup output (Rules 01a12500-b4af-7446-a66e-40de3db3dac2 and
 * 01a12500-b2db-7083-973d-1bf90a859a5b): the loopback URL, each configured origin, and a
 * plaintext warning for each `http` origin that is not a loopback origin.
 */
export function startupLines(loopbackUrl: string, network: NetworkConfig): readonly string[] {
	const lines = [`specdesk: loopback URL ${loopbackUrl}`]
	for (const origin of network.origins) lines.push(`specdesk: configured origin ${origin.origin}`)
	for (const origin of network.origins.filter(isPlaintextNetworkOrigin))
		lines.push(`specdesk: warning: ${origin.origin} is plain HTTP. Sign-in links, session cookies and Tokens cross the network in clear text there, and platform account administration is refused on it. Prefer an https origin served by a TLS-terminating proxy.`)
	if (exposesPlainPortBehindHttpsOnly(network)) {
		const port = new URL(loopbackUrl).port || '80'
		lines.push(`specdesk: warning: listening on ${network.bindHost} with only https origins, so the plain HTTP port ${port} is also reachable from the network. Keep the loopback bind behind the TLS-terminating proxy, or block port ${port} with a firewall.`)
	}
	return lines
}

/**
 * {@link startupLines} 分成一般訊息和安全警告：警告要用 warn 等級輸出，`SPECDESK_LOG_LEVEL=warn`
 * 或 `error` 時一般訊息不印，警告照樣看得到（P0-03）。
 */
export function startupDiagnostics(loopbackUrl: string, network: NetworkConfig): Readonly<{ notices: readonly string[]; warnings: readonly string[] }> {
	const lines = startupLines(loopbackUrl, network)
	return {
		notices: lines.filter(line => !line.startsWith('specdesk: warning:')),
		warnings: lines.filter(line => line.startsWith('specdesk: warning:')),
	}
}

/**
 * A wildcard bind whose configured origins are all `https`: the TLS front end is meant to be the
 * only way in, yet the plain port listens on every interface (Rule 01a1259f-747f-7986-bef8-ece6a3b0f078).
 */
export function exposesPlainPortBehindHttpsOnly(network: NetworkConfig): boolean {
	return network.wildcard && network.origins.length > 0 && network.origins.every(origin => origin.scheme === 'https')
}

/**
 * Whether `address` (a socket's `remoteAddress`) is a loopback peer. A connection without an IP
 * peer counts as local only when the server listens on a Unix domain socket (`localSocket`);
 * otherwise it fails closed.
 */
export function isLoopbackPeer(address: string | undefined, options: Readonly<{ localSocket?: boolean }> = {}): boolean {
	if (address === undefined || address === '') return options.localSocket === true
	const normalized = address.toLowerCase()
	if (normalized === '::1') return true
	const v4 = normalized.startsWith('::ffff:') ? normalized.slice(7) : normalized
	return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u.test(v4)
}

let serverNetwork: NetworkConfig = LOOPBACK_ONLY_NETWORK

/** Set once by the Nitro plugin at startup (and by tests). */
export function setServerNetwork(network: NetworkConfig): void {
	serverNetwork = network
}

export function getServerNetwork(): NetworkConfig {
	return serverNetwork
}
