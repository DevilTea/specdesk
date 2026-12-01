import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import nuxtConfig from '../nuxt.config'
import { healthResponse } from '../src/server/health'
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
		// `specdesk init` 移除了（D214），說明不再列出。
		expect(output).not.toMatch(/^\s+init\b/mu)
		expect(output).not.toContain('Initialize a Workspace in <dir>')
		expect(output).toContain('dev [--host <address>] [--origin <url>]...')
		// P0-18：名冊的指令和 dev --project 拿掉了。
		expect(output).not.toContain('--project <slug>')
		expect(output).not.toMatch(/^\s+member (add|set|list)/mu)
		expect(output).not.toContain('access copy')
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

	it('refuses the removed specdesk init, pointing to the initialization change set and writing nothing (D214)', () => {
		const parent = mkdtempSync(join(tmpdir(), 'specdesk-bootstrap-'))
		const workspace = join(parent, 'design')
		try {
			const result = spawnSync(process.execPath, [cliPath, 'init', '--workspace', workspace], { encoding: 'utf8' })
			expect(result.status).toBe(2)
			expect(result.stderr).toContain('initialization change set')
			expect(existsSync(manifestPath(workspace))).toBe(false)
			expect(readdirSync(parent)).toEqual([])
		}
		finally { rmSync(parent, { recursive: true, force: true }) }
	})

	it('rejects malformed dev arguments before side effects', () => {
		// Outside the repository, so a run that got past the usage check could discover nothing here.
		const cwd = mkdtempSync(join(tmpdir(), 'specdesk-bootstrap-usage-'))
		try {
			for (const args of [['dev', '--host'], ['dev', '--host', '::1', 'extra'], ['dev', '--other', '.'], ['dev', '--host', '::1', '--host', '127.0.0.1'], ['dev', '--origin']]) {
				const result = spawnSync(process.execPath, [cliPath, ...args], { cwd, encoding: 'utf8' })
				expect(result.status).toBe(2)
				expect(result.stderr).toContain('specdesk: dev accepts --host <address> and repeated --origin <url>.')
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
