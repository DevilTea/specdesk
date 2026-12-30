import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { createBareRepository } from '../../../../tests/support/g0'
import { git } from '../../../../tests/support/git'
import type { Journey } from '../scripts/journey'
import { connectProject } from '../scripts/project-steps'

export default async function changeSet(journey: Journey): Promise<void> {
	const { accounts, browse, signIn, step, check } = journey
	const slug = `change-${randomBytes(3).toString('hex')}`
	const remote = await createBareRepository({ prepare: workTree => writeFile(join(workTree, 'README.md'), '# spec\n') })
	const tip = () => git(remote.path, 'rev-parse', 'refs/heads/main').trim()
	const before = tip()

	const owner = await browse('owner')
	await signIn(owner, accounts.admin)
	await connectProject(journey, owner, { slug, name: 'Change sets', remoteUrl: remote.path })
	await step('Add the reviewer as a member', owner, async () => {
		await owner.goto(`/projects/${slug}/members`)
		await owner.locator('[data-member-add]').click()
		await owner.locator('[data-member-add-username]').fill(accounts.reviewer.username)
		await owner.locator('[data-member-add-roles]').getByText('專案設定', { exact: true }).click()
		await owner.locator('[data-member-add-submit]').click()
		await owner.locator(`[data-member="${accounts.reviewer.username}"]`).waitFor()
	})
	const path = await step('Open the initialization change set', owner, async () => {
		await owner.goto(`/projects/${slug}`)
		await owner.locator('[data-project-initialize-submit]').click()
		await owner.waitForURL(/\/change-sets\/[0-9a-f-]{36}$/u)
		await owner.locator('[data-checklist-item="merge.draft"][data-checklist-status="blocked"]').waitFor()
		return new URL(owner.url()).pathname
	})
	check('a draft cannot be merged', await owner.locator('[data-change-set-merge]').isDisabled(), true)
	await step('Mark it ready', owner, async () => {
		await owner.locator('[data-change-set-ready]').click()
		await owner.locator('[data-change-set-state="ready"]').waitFor()
	})
	check('nothing reached the remote main before the merge', tip(), before)

	const reviewer = await browse('reviewer')
	await signIn(reviewer, accounts.reviewer)
	await step('The reviewer approves', reviewer, async () => {
		await reviewer.goto(path)
		await reviewer.locator('[data-approve]').click()
		await reviewer.locator(`[data-approval="${accounts.reviewer.id}"]`).waitFor()
		await reviewer.locator('[data-change-set-state="approvals-met"]').waitFor()
	})
	await step('The owner merges', owner, async () => {
		await owner.reload()
		await owner.locator('[data-change-set-state="approvals-met"]').waitFor()
		await owner.locator('[data-change-set-merge]').click()
		await owner.locator('[data-confirm-submit]').click()
		await owner.locator('[data-change-set-merged]').waitFor({ timeout: 60_000 })
	})
	const merged = await step('Author mode shows the merged commit', owner, async () => {
		await owner.locator('[data-spec-mode="author"]').click()
		return (await owner.locator('[data-change-set-merged-commit]').innerText()).trim()
	})
	check('the remote main is the merged commit', tip(), merged)
	check('its only parent is the previous main', git(remote.path, 'rev-parse', `${merged}^@`).trim(), before)
	check('it carries the Workspace manifest', git(remote.path, 'ls-tree', '--name-only', merged, '.specdesk/workspace.json').trim(), '.specdesk/workspace.json')
	check('its trailer names the approver', git(remote.path, 'show', '-s', '--format=%(trailers:key=Specdesk-Approved-By,valueonly)', merged).includes(accounts.reviewer.id), true)
}
