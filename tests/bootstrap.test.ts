import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import nuxtConfig from '../nuxt.config'
import { healthResponse } from '../src/server/health'
import { CURRENT_WORKSPACE_SCHEMA_VERSION } from '../src/product/workspace-schema'
import { manifestPath } from './support/workspace-layout'

const rootDirectory = fileURLToPath(new URL('..', import.meta.url))
const cliPath = `${rootDirectory}/bin/specdesk.mjs`

describe('bootstrap', () => {
	it('declares the canonical public package and CLI binary', () => {
		const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

		expect(packageJson.name).toBe('specdesk')
		expect(packageJson.private).toBeUndefined()
		expect(packageJson.bin).toEqual({ specdesk: './bin/specdesk.mjs' })
	})

	it('prints useful CLI help and exposes the platform dev command', () => {
		const output = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' })

		expect(output).toContain('Usage: specdesk <command>')
		expect(output).toContain('init [--workspace <dir>]')
		expect(output).toContain('Initialize a Workspace in <dir>')
		expect(output).toContain('dev [--project <slug>] [--host <address>] [--origin <url>]...')
		expect(output).not.toMatch(/\bmigrate\b/u)
		expect(output).not.toMatch(/copy before/iu)
		expect(output).toContain('Start the specdesk platform server')
		expect(output).not.toContain('publish')
	})

	it('treats publish as an unknown command now that static publication is removed', () => {
		for (const args of [['publish'], ['publish', '--workspace', '.', '--out', 'site']]) {
			const result = spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' })
			expect(result.status).toBe(2)
			expect(result.stderr).toContain(`specdesk: unknown command or option: ${args.join(' ')}`)
			// Usage follows, with no removal notice.
			expect(result.stdout).toContain('Usage: specdesk <command>')
			expect(`${result.stdout}${result.stderr}`).not.toMatch(/removed|no longer/iu)
		}
	})

	it('treats migrate as an unknown command now that Workspace migration is removed (Discussion #231)', () => {
		for (const args of [['migrate'], ['migrate', '--workspace', '.'], ['migrate', '--workspace', '.', '--dry-run']]) {
			const result = spawnSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' })
			expect(result.status).toBe(2)
			expect(result.stderr).toContain(`specdesk: unknown command or option: ${args.join(' ')}`)
			// Usage follows, with no removal notice.
			expect(result.stdout).toContain('Usage: specdesk <command>')
			expect(`${result.stdout}${result.stderr}`).not.toMatch(/removed|no longer/iu)
		}
	})

	it('initializes a minimal current-schema Workspace without overwriting an existing manifest', () => {
		const parent = mkdtempSync(join(tmpdir(), 'specdesk-bootstrap-'))
		const workspace = join(parent, 'design')
		try {
			const output = execFileSync(process.execPath, [cliPath, 'init', '--workspace', workspace], { encoding: 'utf8' })
			expect(output).toContain('Initialized specdesk Workspace')
			const manifest = JSON.parse(readFileSync(manifestPath(workspace), 'utf8'))
			expect(manifest).toEqual({
				schemaVersion: CURRENT_WORKSPACE_SCHEMA_VERSION,
				i18n: { defaultLocale: 'en-US' },
				viewports: {},
				themes: {},
			})

			const repeated = spawnSync(process.execPath, [cliPath, 'init', '--workspace', workspace], { encoding: 'utf8' })
			expect(repeated.status).toBe(2)
			expect(repeated.stderr).toContain('Workspace is already initialized')
			expect(JSON.parse(readFileSync(manifestPath(workspace), 'utf8'))).toEqual(manifest)
		}
		finally { rmSync(parent, { recursive: true, force: true }) }
	})

	it('rejects malformed init and dev arguments before side effects', () => {
		// Outside the repository, so a run that got past the usage check could discover nothing here.
		const cwd = mkdtempSync(join(tmpdir(), 'specdesk-bootstrap-usage-'))
		try {
			for (const args of [['init', '--workspace'], ['init', '--workspace', '.', 'extra'], ['init', '--other', '.']]) {
				const result = spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: 'utf8' })
				expect(result.status).toBe(2)
				expect(result.stderr).toContain('specdesk: init accepts only --workspace <dir>.')
			}
			for (const args of [['dev', '--project'], ['dev', '--project', 'x', 'extra'], ['dev', '--other', '.'], ['dev', '--project', 'x', '--host', '::1', '--host', '127.0.0.1'], ['dev', '--project', 'x', '--origin']]) {
				const result = spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: 'utf8' })
				expect(result.status).toBe(2)
				expect(result.stderr).toContain('specdesk: dev accepts --project <slug>, --host <address> and repeated --origin <url>.')
			}
			// P0-09：dev 不再服務本機的 checkout（D25），--workspace 一律拒絕並說明改用專案和 G0。
			for (const args of [['dev', '--workspace', '.'], ['dev', '--host', '127.0.0.1', '--workspace', '.']]) {
				const result = spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: 'utf8', timeout: 20_000 })
				expect(result.status).toBe(2)
				expect(result.stderr).toContain('no longer serves a Workspace from a local checkout')
			}
			expect(readdirSync(cwd)).toEqual([])
		}
		finally { rmSync(cwd, { recursive: true, force: true }) }
	})

	it('refuses a dev --workspace instead of creating the directory', () => {
		const result = spawnSync(process.execPath, [cliPath, 'dev', '--workspace', './definitely-missing-specdesk-workspace'], { encoding: 'utf8' })
		expect(result.status).toBe(2)
		expect(existsSync('./definitely-missing-specdesk-workspace')).toBe(false)
	})

	it('prints the package version through the CLI', () => {
		const output = execFileSync(process.execPath, [cliPath, '--version'], { encoding: 'utf8' })

		expect(output.trim()).toBe('specdesk 0.1.0')
	})

	it('loads the Tailwind and Nuxt UI stylesheet entry for the Workbench', () => {
		expect(nuxtConfig.css).toContain('~/assets/css/main.css')
		const stylesheet = readFileSync(new URL('../app/assets/css/main.css', import.meta.url), 'utf8')
		expect(stylesheet).toContain('@import "tailwindcss";')
		expect(stylesheet).toContain('@import "@nuxt/ui";')
	})

	it('returns a stable, domain-free Nitro health response', () => {
		expect(healthResponse).toEqual({ status: 'ok' })
	})

	it('builds a client-rendered Nuxt app while retaining the Nitro node server', () => {
		expect(nuxtConfig.ssr).toBe(false)
		expect(nuxtConfig.nitro?.preset).toBe('node-server')
	})
})
