import { fileURLToPath } from 'node:url'
import { defineNuxtConfig } from 'nuxt/config'
import { bundleClaimWorker } from './src/server/checks/bundle-claim-worker.mjs'

export default defineNuxtConfig({
	ssr: false,
	app: {
		head: {
			// Edge-to-edge on notched phones (safe areas are padded by the shell), and the layout
			// viewport shrinks above the virtual keyboard so sheets and composers stay visible.
			viewport: 'width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content',
			link: [{
				rel: 'icon',
				type: 'image/svg+xml',
				href: 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 32 32%22%3E%3Crect width=%2232%22 height=%2232%22 rx=%227%22 fill=%22%23171717%22/%3E%3Cpath d=%22M8 10h16v4H8zm0 8h10v4H8z%22 fill=%22%23a78bfa%22/%3E%3C/svg%3E',
			}],
		},
	},
	modules: ['@nuxt/ui', '@nuxtjs/i18n'],
	ui: {
		theme: {
			// `annotation` is a first-class Nuxt UI color (Marker magenta, human comments only).
			colors: ['primary', 'secondary', 'annotation', 'success', 'info', 'warning', 'error'],
		},
		// Inter and JetBrains Mono ship as npm packages bundled by Vite (see `css` below), so
		// builds never fetch fonts from a network provider and a missing package fails the build
		// instead of silently falling back.
		fonts: false,
	},
	i18n: {
		// Workbench chrome catalogs only. Workspace locales live in the selected Workspace's i18n/*.json.
		restructureDir: 'app/i18n',
		langDir: 'locales',
		strategy: 'no_prefix',
		defaultLocale: 'en-US',
		detectBrowserLanguage: false,
		locales: [
			{ code: 'en-US', language: 'en-US', name: 'English', file: 'en-US.json' },
			{ code: 'zh-TW', language: 'zh-TW', name: '繁體中文', file: 'zh-TW.json' },
		],
	},
	icon: {
		// Icons never come from the public Iconify API: with `ssr: false` the module defaults to it, and a Workbench that
		// fetches icons from a third party is not local-first, does not work offline and, when that API is slow or
		// unreachable, never goes idle (#263). The scan bundles every icon the app names in its sources into the client;
		// an icon it does not find comes from this server's `/api/_nuxt_icon/:collection` (a public route, Clause
		// 01a11485-f958-7a99-9970-07cefeb5a51b). The listed icons are the ones the server-unreachable state needs while
		// that route is down with the server.
		provider: 'server',
		fallbackToApi: false,
		clientBundle: { scan: true, icons: ['lucide:unplug', 'lucide:refresh-cw', 'lucide:loader-circle', 'lucide:circle-alert'] },
	},
	css: [
		'@fontsource-variable/inter/wght.css',
		'@fontsource/jetbrains-mono/latin-400.css',
		'@fontsource/jetbrains-mono/latin-500.css',
		'@fontsource/jetbrains-mono/latin-ext-400.css',
		'@fontsource/jetbrains-mono/latin-ext-500.css',
		'~/assets/css/main.css',
	],
	hooks: {
		// `server/error.ts` answers `persistence.busy` as a retryable 503 and otherwise falls through
		// to Nuxt's own error handler, so it must run first in Nitro's error handler chain.
		'nitro:config'(config) {
			const existing = config.errorHandler ? [config.errorHandler].flat() : []
			config.errorHandler = [fileURLToPath(new URL('./server/error.ts', import.meta.url)), ...existing]
		},
	},
	nitro: {
		preset: 'node-server',
		// 靜態檔在建置時先壓好（25 §2）：執行時直接送壓好的檔案，不支援的用戶端照舊拿到原檔。
		compressPublicAssets: true,
		// 平台資料庫的 SQLite 用 Node.js 內建的 node:sqlite（P0-04）。unenv 的內建模組清單沒有它，不列出來的話
		// 建置會警告「could not be resolved」；它本來就是執行時由 Node.js 提供，不打包。
		unenv: { external: ['node:sqlite'] },
		// 證明和抽樣的 worker thread（D499）：打包成一段程式放進伺服器，`server/plugins/05-claim-worker.ts` 用它開 worker。
		virtual: { '#claim-worker': async () => `export default ${JSON.stringify(await bundleClaimWorker())}` },
	},
})
