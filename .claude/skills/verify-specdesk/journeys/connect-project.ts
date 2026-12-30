import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { createBareRepository } from '../../../../tests/support/g0'
import { git } from '../../../../tests/support/git'
import type { Journey } from '../scripts/journey'
import { connectProject } from '../scripts/project-steps'

export default async function connect(journey: Journey): Promise<void> {
	const { accounts, browse, signIn, step, check, dataDirectory } = journey
	const slug = `connect-${randomBytes(3).toString('hex')}`
	const remote = await createBareRepository({ prepare: workTree => writeFile(join(workTree, 'README.md'), '# spec\n') })
	const page = await browse('admin')
	await signIn(page, accounts.admin)
	await connectProject(journey, page, { slug, name: 'Connect a repository', remoteUrl: remote.path })
	await step('The overview offers to initialize the Workspace', page, () => page.locator('[data-project-initialize-submit]').waitFor())
	const { project } = await (await page.request.get(`/api/projects/${slug}`)).json()
	const clone = join(dataDirectory, 'projects', project.id, 'clone')
	check('the server cloned the repository into its data directory', existsSync(join(clone, '.git')), true)
	check('the clone has the remote main', git(clone, 'rev-parse', 'refs/remotes/origin/main').trim(), git(remote.path, 'rev-parse', 'refs/heads/main').trim())
	await step('The project list shows the project', page, async () => {
		await page.goto('/')
		await page.locator(`[data-project-link="${slug}"] [data-project-state]`).waitFor()
	})
}
