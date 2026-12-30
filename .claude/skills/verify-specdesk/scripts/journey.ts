import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { chromium, type BrowserContext, type Page } from 'playwright'

import type { InstanceAccount, InstanceState } from './instance'

export type Journey = Readonly<{
	origin: string
	dataDirectory: string
	accounts: InstanceState['accounts']
	/** A new browser profile, signed out. `label` names its trace file. */
	browse: (label: string) => Promise<Page>
	/** Signs in through the sign-in page, as a user does. */
	signIn: (page: Page, account: Pick<InstanceAccount, 'username' | 'password'>) => Promise<void>
	/** Runs one user action and waits for its result, then takes a numbered screenshot. */
	step: <T>(title: string, page: Page, run: () => Promise<T>) => Promise<T>
	/** Records an observed value; a mismatch fails the journey. */
	check: (claim: string, actual: unknown, expected: unknown) => void
}>

type Outcome = Readonly<{ passed: boolean; evidence: string; error?: string; browserProblems: readonly string[] }>

export async function runJourney(name: string, state: InstanceState, evidenceRoot: string, journey: (context: Journey) => Promise<void>): Promise<Outcome> {
	const evidence = join(evidenceRoot, `${name}-${new Date().toISOString().replace(/\D/gu, '').slice(0, 14)}`)
	mkdirSync(evidence, { recursive: true })
	const browser = await chromium.launch({ headless: true })
	const contexts: { label: string; context: BrowserContext }[] = []
	const browserProblems: string[] = []
	let steps = 0
	let failure: string | undefined
	const record = (entry: Record<string, unknown>) => appendFileSync(join(evidence, 'steps.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`)

	try {
		await journey({
			origin: state.origin,
			dataDirectory: state.dataDirectory,
			accounts: state.accounts,
			async browse(label) {
				const context = await browser.newContext({ baseURL: state.origin, viewport: { width: 1440, height: 900 }, colorScheme: 'light' })
				contexts.push({ label, context })
				context.setDefaultTimeout(15_000)
				await context.addInitScript(() => localStorage.setItem('specdesk.workbench.locale', 'en-US'))
				await context.tracing.start({ screenshots: true, snapshots: true })
				const page = await context.newPage()
				page.on('pageerror', error => browserProblems.push(`${label}: ${error.message}`))
				page.on('response', (response) => { if (response.status() >= 500) browserProblems.push(`${label}: ${response.status()} ${response.url()}`) })
				return page
			},
			async signIn(page, account) {
				await page.goto('/login')
				await page.locator('[data-login-identifier]').fill(account.username)
				await page.locator('[data-login-password]').fill(account.password)
				await page.getByRole('button', { name: 'Sign in' }).click()
				await page.waitForURL(url => url.pathname === '/')
			},
			async step(title, page, run) {
				const number = String(++steps).padStart(2, '0')
				const screenshot = `${number}-${title.toLowerCase().replace(/[^a-z0-9]+/gu, '-')}.png`
				try {
					const result = await run()
					await page.screenshot({ path: join(evidence, screenshot) })
					record({ step: title, ok: true, url: page.url(), screenshot })
					return result
				}
				catch (error) {
					await page.screenshot({ path: join(evidence, screenshot) }).catch(() => undefined)
					record({ step: title, ok: false, url: page.url(), screenshot })
					throw error
				}
			},
			check(claim, actual, expected) {
				const ok = isDeepStrictEqual(actual, expected)
				record({ check: claim, ok, actual, expected })
				if (!ok) throw new Error(`${claim}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
			},
		})
	}
	catch (error) {
		failure = error instanceof Error ? error.stack ?? error.message : String(error)
	}
	finally {
		for (const { label, context } of contexts) {
			await context.tracing.stop({ path: join(evidence, `trace-${label}.zip`) })
			await context.close()
		}
		await browser.close()
	}
	if (browserProblems.length > 0) failure ??= `The browser saw errors:\n${browserProblems.join('\n')}`
	const outcome: Outcome = { passed: failure === undefined, evidence, browserProblems, ...(failure === undefined ? {} : { error: failure }) }
	writeFileSync(join(evidence, 'result.json'), `${JSON.stringify({ journey: name, ...outcome }, null, '\t')}\n`)
	return outcome
}
