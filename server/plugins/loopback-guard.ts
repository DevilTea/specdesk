import { configureServerNetwork, createLoopbackGuardHandler } from '../../src/server/loopback-guard'
import { createAccessGuardHandler } from '../../src/server/access/http'
import { createServerInstanceHeaderHandler } from '../../src/server/instance-header'
import { setServerNetwork, startupDiagnostics } from '../../src/server/network-access'
import { resolveInternalServerOrigin } from '../../src/server/internal-origin'
import { peekServerRuntime, transitionalProject } from '../../src/server/runtime'
import { diagnostics } from '../../src/logging/diagnostics'
import { getPlatformConfig, recordEffectiveNetwork } from '../../src/platform/config'

/**
 * The bind and origin policy of the live server (Feature 01a12500-a0a0-74c0-b83b-3dbb628689e4).
 *
 * - Startup: Nitro plugins run before the node-server entry reads `NITRO_HOST`, so
 *   `configureServerNetwork` settles the bind address and the configured origins here: from the
 *   internal `specdesk dev` handoff only (then removed from the environment), never from
 *   `HOST`/`NITRO_HOST`. Without the handoff the server binds and accepts loopback only (Rule
 *   01a11485-ee85-7844-b82f-fd6a7cebb763), unless the platform configuration
 *   (`01-platform-config.ts`, `SPECDESK_LISTEN_HOST`/`SPECDESK_PUBLIC_URL`/`SPECDESK_ALLOWED_ORIGINS`)
 *   names a bind address or origins. The node-server entry reads `NITRO_SSL_CERT`/
 *   `NITRO_SSL_KEY` before plugins run, so they are refused rather than dropped (Rule
 *   01a12500-bbed-7aaa-a9bf-869e5e09bd45), on a Unix domain socket too.
 * - Requests: the gate is placed ahead of every h3 layer, including Nitro's static asset
 *   middleware, so `/projects/<slug>/mcp`, `/api/*` and SPA assets all pass the same Host/Origin gate.
 * - Authentication runs right after the baseline gates: every `/api/*` and `/projects/<slug>/mcp` request
 *   resolves to one principal or gets 401; every `/api/*` response carries `X-Specdesk-Server-Instance`
 *   (Clause 01a175ec-c8cb-7cf3-bc94-1168ed11e3a9), set just before authentication so a 401 has it too; `/.well-known/*` is a JSON 404.
 */
export default defineNitroPlugin((nitroApp) => {
	const unixSocket = Boolean(process.env.NITRO_UNIX_SOCKET)
	// The Nuxt development server proxies to a Nitro worker that listens on a Unix domain socket
	// without setting NITRO_UNIX_SOCKET, so its connections have no peer address either. Dev mode
	// already accepts any loopback port (anyPort); it treats such connections as local too.
	const localSocket = unixSocket || import.meta.dev
	if (!import.meta.dev) {
		const platform = import.meta.prerender ? undefined : getPlatformConfig()
		const network = configureServerNetwork(process.env, { localSocket: unixSocket, platform: platform?.network })
		if (!network.ok) {
			diagnostics.error(`specdesk: ${network.message}`)
			process.exit(2)
		}
		setServerNetwork(network.value)
		// 唯讀設定頁顯示實際生效的 bind 位址和 origin，包括 specdesk dev 的旗標和相容用的 HOST。
		if (platform) recordEffectiveNetwork(platform, { network: network.value, provenance: network.provenance })
		if (!unixSocket) {
			// 安全警告用 warn 等級輸出，SPECDESK_LOG_LEVEL=warn 時也看得到。
			const { notices, warnings } = startupDiagnostics(resolveInternalServerOrigin(), network.value)
			if (notices.length > 0) diagnostics.info(notices.join('\n'))
			for (const warning of warnings) diagnostics.warn(warning)
		}
	}

	nitroApp.h3App.stack.unshift(
		{
			route: '',
			handler: createLoopbackGuardHandler({ anyPort: import.meta.dev, localSocket }),
		},
		{
			route: '',
			handler: createServerInstanceHeaderHandler(() => peekServerRuntime()?.serverInstanceId),
		},
		{
			route: '',
			handler: createAccessGuardHandler(() => transitionalProject().then(project => project.access())),
		},
	)
})
