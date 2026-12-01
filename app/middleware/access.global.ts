import { defineNuxtRouteMiddleware, navigateTo } from '#imports'
import { useAccess } from '../composables/useAccess'

/**
 * Every Workbench route needs a signed-in platform account (P0-05; accepted identity decision 4, default D4: the
 * loopback browser is not implicitly anyone). `/login` and `/setup-password` (the one-time password setup link) stay
 * public. The page to come back to travels as `next`; the sign-in page accepts only this Workbench's own paths
 * (`utils/safe-redirect.ts`).
 */
export default defineNuxtRouteMiddleware(async (to) => {
	if (to.path === '/login' || to.path === '/setup-password') return
	const access = useAccess()
	const session = await access.load().catch(() => undefined)
	if (!session) return navigateTo({ path: '/login', query: to.fullPath && to.fullPath !== '/' ? { next: to.fullPath } : {} })
})
