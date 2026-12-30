import { randomBytes } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { connectMcp, type Json } from '../../../../tests/support/acceptance-server'
import { createBareRepository } from '../../../../tests/support/g0'
import { writeCurrentWorkspace } from '../../../../tests/support/workspace-layout'
import type { Journey } from '../scripts/journey'
import { connectProject } from '../scripts/project-steps'

export default async function agentSpec(journey: Journey): Promise<void> {
	const { accounts, browse, signIn, step, check, origin } = journey
	const slug = `agent-${randomBytes(3).toString('hex')}`
	const remote = await createBareRepository({ prepare: async (workTree) => {
		await writeFile(join(workTree, 'README.md'), '# spec\n')
		await writeCurrentWorkspace(join(workTree, '.specdesk'))
	} })
	const page = await browse('owner')
	await signIn(page, accounts.admin)
	await connectProject(journey, page, { slug, name: 'Agent writes a spec', remoteUrl: remote.path })
	await step('Take the PM role', page, async () => {
		await page.goto(`/projects/${slug}/members`)
		const member = page.locator(`[data-member="${accounts.admin.username}"]`)
		await member.locator('[data-member-edit]').click()
		await page.locator('[data-member-edit-roles]').getByText('PM', { exact: true }).click()
		await page.locator('[data-member-edit-submit]').click()
		await member.getByText('PM', { exact: true }).waitFor()
	})
	const secret = await step('Create an Agent token', page, async () => {
		await page.goto(`/projects/${slug}/tokens`)
		await page.locator('[data-token-create]').click()
		await page.locator('[data-token-form] [data-permission="semantic.write"]').click()
		await page.locator('[data-token-name]').fill('Verify Agent')
		await page.locator('[data-token-submit]').click()
		return (await page.locator('[data-secret-value]').innerText()).trim()
	})
	await step('The token is shown once', page, async () => {
		await page.locator('[data-token-reveal-done]').click()
		await page.reload()
		await page.locator('[data-token="Verify Agent"] [data-token-display]').waitFor()
	})
	check('the reloaded page no longer has the secret', (await page.content()).includes(secret), false)

	const agent = await connectMcp(origin, slug, secret)
	const call = async (name: string, args: Json): Promise<Json> => {
		const result = await agent.call(name, args)
		check(`the Agent calls ${name}`, result.isError ? result.body : 'ok', 'ok')
		return result.body
	}
	const statement = '管理員才能開門，訪客不行。'
	let changeSetId: string
	let ids: Record<string, string>
	try {
		changeSetId = (await call('open_change_set', { title: 'Door rules' })).changeSet.id
		ids = (await call('write_semantic_nodes', { changeSetId, operations: [
			{ op: 'create', kind: 'noun', alias: 'tmp:role', data: { key: 'role', title: '角色', definition: '使用者的角色。', type: { type: 'enum', values: ['admin', 'guest'] } } },
			{ op: 'create', kind: 'feature', alias: 'tmp:feature', data: { title: '門禁', summary: '誰能開門。' } },
			{ op: 'create', kind: 'rule', alias: 'tmp:rule', data: { parent: 'tmp:feature', statement, decisionTable: { key: 'access', inputs: ['role'], outputs: [{ key: 'allowed', type: { type: 'enum', values: ['yes', 'no'] } }], hitPolicy: 'unique', rules: [
				{ key: 'admin', when: { role: 'admin' }, then: { allowed: 'yes' } },
				{ key: 'guest', when: { role: 'guest' }, then: { allowed: 'no' } },
			] } } },
		] })).aliases
	}
	finally {
		await agent.close()
	}

	await step('Open the change set the Agent wrote', page, async () => {
		await page.goto(`/projects/${slug}/change-sets`)
		await page.locator(`a[href$="/change-sets/${changeSetId}"]`).first().click()
		await page.locator('[data-change-set-spec-preview]').waitFor()
	})
	await step('Preview its spec', page, async () => {
		await page.locator('[data-change-set-spec-preview]').click()
		await page.locator(`[data-spec-outline-rule="${ids['tmp:rule']}"]`).waitFor()
	})
	const node = page.locator(`[data-spec-node][data-spec-node-id="${ids['tmp:rule']}"]`)
	await step('Open the Rule', page, async () => {
		await page.locator(`[data-spec-outline-node="${ids['tmp:rule']}"]`).first().click()
		await node.locator('[data-spec-reading-rule-example]').waitFor()
	})
	await step('Show the whole decision table', page, async () => {
		await node.locator('[data-spec-reading-full]').click()
		await node.locator('[data-spec-decision-table]').waitFor()
	})
	check('the Rule shows the statement the Agent wrote', (await node.locator('[data-spec-node-heading]').innerText()).includes(statement), true)
	check('the decision table shows both rows', await node.locator('[data-spec-table-row]').count(), 2)
}
