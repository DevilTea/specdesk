import { defineNuxtRouteMiddleware, navigateTo } from '#imports'
import { useAccess } from '../composables/useAccess'

/**
 * Every Workbench route needs a signed-in member (accepted identity decision 4, default D4: the
 * loopback browser is not implicitly the Owner). `/login`, `/setup-password` (the one-time
 * password setup link, P0-05) and the `/preview` document stay public; the Preview's data requests
 * ride the same-origin session cookie.
 */
export default defineNuxtRouteMiddleware(async (to) => {
	if (to.path === '/login' || to.path === '/setup-password' || to.path.startsWith('/preview')) return
	const access = useAccess()
	const session = await access.load().catch(() => undefined)
	if (!session) return navigateTo({ path: '/login', query: to.fullPath && to.fullPath !== '/' ? { next: to.fullPath } : {} })
	// The Members page needs `members.manage` (Rule 01a116f0-8caf-7e03-ba40-ef17e116aa22), whatever else the member holds.
	if (to.path === '/members' && !access.can('members.manage')) return navigateTo('/')
})
