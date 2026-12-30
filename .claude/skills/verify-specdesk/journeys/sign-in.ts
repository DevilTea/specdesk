import { randomBytes } from 'node:crypto'

import type { Journey } from '../scripts/journey'

export default async function signIn({ accounts, browse, signIn, step, check, origin }: Journey): Promise<void> {
	const username = `mei-${randomBytes(3).toString('hex')}`
	const password = `${username} passphrase`
	const admin = await browse('admin')
	const link = await step('Administrator creates an account', admin, async () => {
		await signIn(admin, accounts.admin)
		await admin.goto('/admin/accounts')
		await admin.locator('[data-account-create]').click()
		await admin.locator('[data-account-username]').fill(username)
		await admin.locator('[data-account-display-name]').fill('Mei')
		await admin.locator('[data-account-create-submit]').click()
		return (await admin.locator('[data-secret-value]').innerText()).trim()
	})
	check('the setup link points at this instance', new URL(link).origin, origin)

	const person = await browse('new-account')
	await step('Open the one-time link', person, async () => {
		await person.goto(link)
		await person.locator('[data-setup-new-password]').waitFor()
	})
	check('the secret leaves the address bar', new URL(person.url()).hash, '')
	await step('Set the password', person, async () => {
		await person.locator('[data-setup-new-password]').fill(password)
		await person.locator('[data-setup-confirm-password]').fill(password)
		await person.getByRole('button', { name: 'Set password' }).click()
		await person.waitForURL(url => url.pathname === '/login')
	})
	await step('A wrong password is refused', person, async () => {
		await person.locator('[data-login-identifier]').fill(username)
		await person.locator('[data-login-password]').fill('not the password')
		await person.getByRole('button', { name: 'Sign in' }).click()
		await person.getByRole('alert').filter({ hasText: 'The username or password is incorrect.' }).waitFor()
	})
	await step('Sign in', person, async () => {
		await signIn(person, { username, password })
		await person.locator('[data-projects-empty]').waitFor()
	})
	const session = await person.request.get('/api/session')
	check('the server session belongs to the new account', (await session.json()).account.username, username)

	await step('The used link is refused', person, async () => {
		await person.goto(link)
		await person.locator('[data-setup-error]').waitFor()
	})
	await step('Sign out', person, async () => {
		await person.goto('/')
		await person.getByTestId('account-chip').click()
		await person.getByRole('menuitem', { name: 'Sign out' }).click()
		await person.waitForURL(url => url.pathname === '/login')
	})
	check('the server session ended', (await person.request.get('/api/session')).status(), 401)
}
