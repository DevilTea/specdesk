import type { Page } from 'playwright'

import type { Journey } from './journey'

/** Creates a project and connects it to `remoteUrl` through the Workbench; ends on the project overview. */
export async function connectProject({ step }: Journey, page: Page, project: Readonly<{ slug: string; name: string; remoteUrl: string }>): Promise<void> {
	await step('Create the project', page, async () => {
		await page.goto('/')
		await page.locator('[data-project-create]').click()
		await page.waitForURL('**/new-project')
		await page.locator('[data-new-project-name]').fill(project.name)
		await page.locator('[data-new-project-slug]').fill(project.slug)
		await page.locator('[data-new-project-submit]').click()
		await page.waitForURL(`**/projects/${project.slug}/setup`)
	})
	await step('Set the remote and its credential', page, async () => {
		await page.locator('[data-g0-remote-url]').fill(project.remoteUrl)
		await page.locator('[data-g0-remote-submit]').click()
		await page.locator('[data-g0-credential-form]').waitFor()
		await page.locator('[data-g0-credential-submit]').click()
		await page.locator('[data-g0-credential-current]').waitFor()
	})
	await step('Verify the connection', page, async () => {
		await page.locator('[data-g0-verify-submit]').click()
		await page.locator('[data-g0-default-branch]').waitFor()
	})
	await step('Clone', page, async () => {
		await page.locator('[data-g0-clone-submit]').click()
		await page.waitForURL(url => url.pathname === `/projects/${project.slug}`, { timeout: 60_000 })
		await page.locator('[data-project-state]').first().waitFor()
	})
}
